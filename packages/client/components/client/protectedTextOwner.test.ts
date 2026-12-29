// Unit spec for the Protected channels owner flows (W4 lane B2) — run with
// Node's built-in runner:
//   node --test --conditions=browser components/client/protectedTextOwner.test.ts
// Focus (plan 7 "protect/genesis flows", D7 / D7b / D7c / D21 / D24): the
// genesis publish, read-back, self-pin verify and generation-0 create; the
// seat publish loop (same bytes, 429 retryable), signing blocked while a
// publish is unresolved, verify always with the snapshot's as_of_*, the
// unseat Remove, and crash recovery from the D7c entry. The plan 7 named
// mutation controls in this module each have a test marked "control:".
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { TEXT_PROTOCOL } from "./protectedPlatform.ts";
import { reasonRefusal } from "./protectedRemovalReasonPolicy.ts";
import { AT } from "./protectedServerAnswers.testing.ts";
import { protectedNoticeForError } from "./protectedShield.ts";
import { textGroupId } from "./protectedTextIds.ts";
import {
  _resetOwnerFlowsForTest,
  cancelPendingSeats,
  discardRecovery,
  freeFirstGroup,
  moveOwnerKey,
  OWN_COMMIT_SETTLE_MS,
  OWN_COMMIT_WAIT_MAX_MS,
  OWN_COMMIT_WAIT_MS,
  ownerKeyMoveTargets,
  pendingSeats,
  proposedOwnerDevices,
  protect,
  publishStoreKey,
  recoverChannel,
  recoverOwnership,
  RECOVERY_END_DELAY_MS,
  RECOVERY_NAME_PACE_MS,
  RECOVERY_PASSING_TAGS,
  recoveryRunning,
  setHistory,
  setSeats,
  withBatchChannels,
  settleRecovery,
  settleStoredChange,
  signOwnerDevices,
  storedRecovery,
  unknownLeftReason,
  wipeHistory,
  WRONG_GROUP_ID_REFUSAL,
} from "./protectedTextOwner.ts";
import type {
  GroupOps,
  ManagerState,
  OwnerFlows,
  ProtectedRecoveryPort,
  ProtectedSeatsResponse,
  ProtectedTextPort,
  RecoveryPlan,
  RecoveryResult,
  RecoveryReviewRequest,
  SignedAuthority,
  SignedSeatList,
  TextApiResponse,
  TextChannelState,
  TextGroupState,
} from "./protectedTextTypes.ts";
import { NATIVE_ERROR_TAGS } from "./protectedTextTypes.ts";

// Compile-time: the exports are exactly what B5 wires as `deps.owner`.
const _ownerFlows: OwnerFlows = {
  protect,
  setSeats,
  signOwnerDevices,
  moveOwnerKey,
  pendingSeats,
  cancelPendingSeats,
  recoverOwnership,
  setHistory,
  wipeHistory,
};
void _ownerFlows;

const CH = "01CHANNE10000000000000000A";
const ME = "01USERME000000000000000000";
const MY_DEV = "aa".repeat(16);
const BOB = "01USERBOB00000000000000000";
const SERVER_OWNER = ME;

type Reply = TextApiResponse | "transport";
type Call = { method: string; path: string; body: unknown; headers?: unknown };
type Invoke = { cmd: string; args: Record<string, unknown> };

const res = (
  status: number,
  body: unknown = null,
  resetAfterMs: number | null = null,
): TextApiResponse => ({ status, body, resetAfterMs });

const genesis = (over: Partial<SignedSeatList> = {}): SignedSeatList => ({
  version: 1,
  body: "sloga-seat-list-v1\nv:1\nversion:1",
  signature: "SIG1",
  signer_user_id: ME,
  signer_device_id: MY_DEV,
  ...over,
});

const listOf = (s: SignedSeatList, handovers: unknown[] = []) => ({
  ...s,
  handovers,
});

/** The server's answer to a list that isn't the next one. */
const STALE_LIST = res(400, {
  type: "FailedValidation",
  error: "seat list version must be stored version + 1",
});

const seatsBody = (
  list: unknown,
  asOfEpoch: number | null = null,
  asOfGroupId: string | null = null,
) => ({
  list,
  as_of_epoch: asOfEpoch,
  as_of_group_id: asOfGroupId,
  ...(asOfEpoch === null ? {} : { as_of_generation: 0 }),
  entitlement_device_cap: 5,
  slot_cap: 10,
  device_cap: list === null ? null : 5,
  seats_used: 1,
  seats: [{ user_id: ME, seated_at: AT }],
  cooling: [],
});

const nativeState = (
  members: { user_id: string; device_id: string }[],
  over: Partial<TextChannelState> = {},
): TextChannelState => ({
  channel_id: CH,
  group_id: "g0",
  generation: 0,
  epoch: 3,
  state: "active",
  members: members.map((m) => ({
    ...m,
    user_verified: true,
    on_signed_list: true,
    removed_locally: false,
  })),
  seat_list: null,
  owner_pin: {
    channel_id: CH,
    status: "pinned",
    owner_user_id: ME,
    owner_device_id: MY_DEV,
    owner_verified: true,
    source: "protect",
    pending_signer: null,
  },
  self_seated: true,
  roster_matches_list: true,
  update_due: false,
  update_required: false,
  verdict: "ok",
  ...over,
});

interface Harness {
  port: ProtectedTextPort;
  ops: GroupOps;
  calls: Call[];
  invokes: Invoke[];
  sleeps: number[];
  store: Map<string, string>;
  opsLog: unknown[][];
  /** Store contents seen at each PUT. */
  storeAtPut: (string | null)[];
  /** Every request (`METHOD path`) and native command, in order. */
  trace: string[];
  /** Every `port.log` call. */
  logs: [string, string][];
  /** The data of each `port.log` call, in the same order. */
  logData: unknown[];
  /** How many times the store was written. */
  storeWrites: number;
}

function harness(opts: {
  routes: Record<string, Reply[] | ((c: Call) => Reply)>;
  invoke?: Partial<Record<string, (args: Record<string, unknown>) => unknown>>;
  state?: Partial<ManagerState> | null;
  storeSetFails?: boolean;
  sleepRejectsAfter?: number;
  /** The root advert's `formats_v2` as the port reports it (default off). */
  formatsV2?: boolean;
  /** S4: the root advert's `history_setting` (default off). */
  historySetting?: boolean;
}): Harness {
  const h = {
    calls: [] as Call[],
    invokes: [] as Invoke[],
    sleeps: [] as number[],
    store: new Map<string, string>(),
    opsLog: [] as unknown[][],
    storeAtPut: [] as (string | null)[],
    trace: [] as string[],
    logs: [] as [string, string][],
    logData: [] as unknown[],
    storeWrites: 0,
  };
  const key = publishStoreKey(ME, CH);
  const port: ProtectedTextPort & { historySetting(): boolean } = {
    formatsV2: () => opts.formatsV2 === true,
    historySetting: () => opts.historySetting === true,
    async invoke(cmd, args) {
      h.invokes.push({ cmd, args: args as Record<string, unknown> });
      h.trace.push(cmd);
      const fn = opts.invoke?.[cmd];
      if (fn) return fn(args as Record<string, unknown>) as never;
      throw { type: "invalid_argument", field: `unscripted ${cmd}` };
    },
    async pinCallIdentities(userId, targets) {
      h.opsLog.push(["pinCallIdentities", userId, targets]);
      return targets;
    },
    async ownDeviceListing() {
      return { hash: "h", listing: [{ device: MY_DEV }] };
    },
    async api(method, path, body, headers) {
      const c: Call =
        headers === undefined
          ? { method, path, body }
          : { method, path, body, headers };
      h.calls.push(c);
      h.trace.push(`${method} ${path}`);
      if (method === "PUT" || method === "POST") {
        h.storeAtPut.push(h.store.get(key) ?? null);
      }
      const route = opts.routes[`${method} ${path}`];
      let r: Reply | undefined;
      if (typeof route === "function") r = route(c);
      else if (route && route.length > 1) r = route.shift();
      else if (route) r = route[0];
      if (r === undefined) throw new Error(`unscripted ${method} ${path}`);
      if (r === "transport") throw new Error("network");
      return r;
    },
    async ack() {},
    now: () => 1_700_000_000_000,
    async sleep(ms) {
      h.sleeps.push(ms);
      if (
        opts.sleepRejectsAfter !== undefined &&
        h.sleeps.length > opts.sleepRejectsAfter
      ) {
        throw new Error("aborted");
      }
    },
    log(level, msg, data) {
      h.logs.push([level, msg]);
      h.logData.push(data);
    },
    selfUserId: ME,
    selfDeviceId: MY_DEV,
    channelInfo: (id) =>
      id === CH
        ? {
            channelId: CH,
            name: "secret",
            serverId: "01SERVER",
            serverOwnerId: SERVER_OWNER,
            serverProtected: false,
            locallyPinned: false,
          }
        : null,
    displayNames: (ids) => ids.map((user_id) => ({ user_id, name: user_id })),
    store: {
      get: (k) => h.store.get(k) ?? null,
      set: (k, v) => {
        if (opts.storeSetFails) return false;
        h.storeWrites++;
        h.store.set(k, v);
        return true;
      },
      delete: (k) => void h.store.delete(k),
    },
    notify() {},
  };
  const ops: GroupOps = {
    async ensureJoined(ch) {
      h.opsLog.push(["ensureJoined", ch]);
    },
    async createGroup(ch, supersedes) {
      h.opsLog.push(["createGroup", ch, supersedes]);
      return {
        group_id: "g0",
        generation: 0,
        payload: {} as never,
      };
    },
    async removeDevices(ch, targets, o) {
      h.opsLog.push(["removeDevices", ch, targets, o]);
    },
    async catchUp(ch, toEpoch, groupId) {
      h.opsLog.push(["catchUp", ch, toEpoch, groupId]);
    },
    async refresh(ch, reason) {
      h.opsLog.push(["refresh", ch, reason]);
    },
    async landHiddenHistory(ch, openGroupId) {
      h.opsLog.push(["landHiddenHistory", ch, openGroupId]);
      h.trace.push("landHiddenHistory");
    },
    async settleOlderStages(ch) {
      h.opsLog.push(["settleOlderStages", ch]);
      h.trace.push("settleOlderStages");
    },
    stateOf: () =>
      opts.state === null || opts.state === undefined
        ? null
        : {
            channelId: CH,
            native: null,
            seats: null,
            serverGroup: null,
            publishInFlight: false,
            ownerChangePending: false,
            ...opts.state,
          },
  };
  return { ...h, port, ops };
}

const verdict = (seats: string[], version = 1) => ({
  status: "accepted",
  version,
  seats,
  device_cap: 5,
  signer_user_id: ME,
  signer_device_id: MY_DEV,
  pinned_now: version === 1,
});

const cmds = (h: Harness, name: string) =>
  h.invokes.filter((i) => i.cmd === name);
const puts = (h: Harness) => h.calls.filter((c) => c.method === "PUT");

beforeEach(() => _resetOwnerFlowsForTest());

// ---------------------------------------------------------------------------
// Protect
// ---------------------------------------------------------------------------

/** Routes for a protect whose read-back shows `g` landed. */
function protectRoutes(
  g: SignedSeatList,
  putReplies: Reply[],
  asOf: [number | null, string | null] = [null, null],
) {
  let landed = false;
  return {
    [`PUT /channels/${CH}/protect`]: (() => {
      const queue = [...putReplies];
      return (): Reply => {
        const r = queue.length > 1 ? queue.shift()! : queue[0];
        if (r !== "transport" && r.status < 300) landed = true;
        if (r !== "transport" && r.status >= 400 && r.status !== 429) {
          landed = true; // a retry after an earlier landed attempt
        }
        return r;
      };
    })(),
    [`GET /channels/${CH}`]: () => res(200, { _id: CH, protected: landed }),
    [`GET /channels/${CH}/seats`]: () =>
      res(200, seatsBody(landed ? listOf(g) : null, ...asOf)),
  };
}

test("protect: genesis signed from list null, persisted before the PUT, read back, verified, g0 created", async () => {
  const g = genesis();
  const h = harness({
    routes: protectRoutes(g, [res(200, { _id: CH, protected: true })]),
    invoke: {
      e2ee_text_seat_list_sign: () => g,
      e2ee_text_seat_list_verify: () => verdict([ME, BOB]),
    },
  });
  await protect(h.ops, h.port, CH, [BOB], 5);

  const [sign] = cmds(h, "e2ee_text_seat_list_sign");
  assert.equal(sign.args.serverList, null);
  assert.deepEqual(sign.args.seats, [ME, BOB], "the owner is always seated");
  assert.equal(sign.args.deviceCap, 5);
  assert.equal(sign.args.channelName, "secret");
  const p = puts(h);
  assert.equal(p.length, 1);
  assert.deepEqual(p[0].body, {
    seat_list: {
      body: g.body,
      signature: g.signature,
      signer_device_id: MY_DEV,
    },
  });
  assert.ok(h.storeAtPut[0], "D7c entry exists while the PUT is in flight");
  assert.deepEqual(JSON.parse(h.storeAtPut[0]!).signed, g);

  const [verify] = cmds(h, "e2ee_text_seat_list_verify");
  assert.deepEqual(verify.args.list, {
    body: g.body,
    signature: g.signature,
    signer_user_id: ME,
    signer_device_id: MY_DEV,
  });
  assert.equal(verify.args.serverOwnerId, SERVER_OWNER);
  assert.equal(verify.args.asOfEpoch, null);
  assert.equal(verify.args.asOfGroupId, null);
  assert.deepEqual(
    h.opsLog.filter((o) => o[0] === "createGroup"),
    [["createGroup", CH, null]],
  );
  assert.equal(h.store.size, 0, "resolved publish leaves no D7c entry");
});

test("control: 429 is retryable, never a resolving 4xx (same bytes after the stated delay)", async () => {
  const g = genesis();
  const h = harness({
    routes: protectRoutes(g, [res(429, { retry_after: 900 }, 1200), res(200)]),
    invoke: {
      e2ee_text_seat_list_sign: () => g,
      e2ee_text_seat_list_verify: () => verdict([ME]),
    },
  });
  await protect(h.ops, h.port, CH, [], 0);
  const p = puts(h);
  assert.equal(p.length, 2, "the 429 is re-sent");
  assert.deepEqual(p[0].body, p[1].body, "SAME bytes");
  assert.equal(h.sleeps[0], 1200, "header ms wins");
  assert.equal(
    cmds(h, "e2ee_text_seat_list_sign").length,
    1,
    "never re-signed",
  );
  assert.equal(cmds(h, "e2ee_text_seat_list_verify").length, 1);
});

test("protect: transport error and 5xx resend the same bytes with backoff, no re-sign", async () => {
  const g = genesis();
  const h = harness({
    routes: protectRoutes(g, ["transport", res(503), res(200)]),
    invoke: {
      e2ee_text_seat_list_sign: () => g,
      e2ee_text_seat_list_verify: () => verdict([ME]),
    },
  });
  await protect(h.ops, h.port, CH, [], 0);
  const p = puts(h);
  assert.equal(p.length, 3);
  assert.ok(
    p.every((c) => JSON.stringify(c.body) === JSON.stringify(p[0].body)),
  );
  assert.deepEqual(h.sleeps.slice(0, 2), [250, 500]);
  assert.equal(cmds(h, "e2ee_text_seat_list_sign").length, 1);
});

test("control: a protect's non-429 4xx is never taken at face value (read-back finds our genesis → landed)", async () => {
  const g = genesis();
  const h = harness({
    routes: protectRoutes(g, [
      res(500),
      res(400, { type: "InvalidOperation" }),
    ]),
    invoke: {
      e2ee_text_seat_list_sign: () => g,
      e2ee_text_seat_list_verify: () => verdict([ME]),
    },
  });
  await protect(h.ops, h.port, CH, [], 0);
  assert.equal(
    cmds(h, "e2ee_text_seat_list_verify").length,
    1,
    "self-pin verify ran",
  );
  assert.equal(h.opsLog.filter((o) => o[0] === "createGroup").length, 1);
  assert.equal(h.store.size, 0);
});

test("protect: a 4xx whose read-back shows a different list is refused: no verify, no group, no second genesis", async () => {
  const g = genesis();
  const other = genesis({ signature: "OTHER" });
  const h = harness({
    routes: {
      [`PUT /channels/${CH}/protect`]: [res(400, { type: "InvalidOperation" })],
      [`GET /channels/${CH}`]: [res(200, { protected: true })],
      [`GET /channels/${CH}/seats`]: (() => {
        let n = 0;
        return () => res(200, seatsBody(n++ === 0 ? null : listOf(other)));
      })(),
    },
    invoke: { e2ee_text_seat_list_sign: () => g },
  });
  await assert.rejects(protect(h.ops, h.port, CH, [], 0), {
    source: "client",
    reason: "protect_failed",
  });
  assert.equal(cmds(h, "e2ee_text_seat_list_verify").length, 0);
  assert.equal(cmds(h, "e2ee_text_seat_list_sign").length, 1);
  assert.equal(h.opsLog.filter((o) => o[0] === "createGroup").length, 0);
  assert.equal(h.store.size, 0, "a refused publish is resolved");
});

test("protect: a transient read-back is retried, never guessed", async () => {
  const g = genesis();
  let seatsCalls = 0;
  const h = harness({
    routes: {
      [`PUT /channels/${CH}/protect`]: [res(200)],
      [`GET /channels/${CH}`]: [res(200, { protected: true })],
      [`GET /channels/${CH}/seats`]: () => {
        seatsCalls++;
        if (seatsCalls === 1) return res(200, seatsBody(null));
        if (seatsCalls === 2) return res(503);
        return res(200, seatsBody(listOf(g)));
      },
    },
    invoke: {
      e2ee_text_seat_list_sign: () => g,
      e2ee_text_seat_list_verify: () => verdict([ME]),
    },
  });
  await protect(h.ops, h.port, CH, [], 0);
  assert.equal(seatsCalls, 3);
  assert.equal(cmds(h, "e2ee_text_seat_list_verify").length, 1);
});

test("protect: landed read-back with a group passes its as_of_* to verify and creates nothing", async () => {
  const g = genesis();
  const h = harness({
    routes: protectRoutes(g, [res(200)], [4, "gX"]),
    invoke: {
      e2ee_text_seat_list_sign: () => g,
      e2ee_text_seat_list_verify: () => verdict([ME]),
    },
  });
  await protect(h.ops, h.port, CH, [], 0);
  const [v] = cmds(h, "e2ee_text_seat_list_verify");
  assert.equal(v.args.asOfEpoch, 4);
  assert.equal(v.args.asOfGroupId, "gX");
  assert.equal(h.opsLog.filter((o) => o[0] === "createGroup").length, 0);
});

test("protect: a declined growth dialog signs nothing, stores nothing, PUTs nothing", async () => {
  const h = harness({
    routes: { [`GET /channels/${CH}/seats`]: [res(200, seatsBody(null))] },
    invoke: {
      e2ee_text_seat_list_sign: () => {
        throw { type: "declined" };
      },
    },
  });
  await assert.rejects(protect(h.ops, h.port, CH, [BOB], 0), {
    source: "native",
    error: { type: "declined" },
  });
  assert.equal(puts(h).length, 0);
  assert.equal(h.store.size, 0);
});

test("protect: crash recovery (D7c/D21) — our v1 already on the server: verify + create, never re-sign", async () => {
  const g = genesis();
  const h = harness({
    routes: { [`GET /channels/${CH}/seats`]: [res(200, seatsBody(listOf(g)))] },
    invoke: { e2ee_text_seat_list_verify: () => verdict([ME]) },
  });
  await protect(h.ops, h.port, CH, [], 0);
  assert.equal(cmds(h, "e2ee_text_seat_list_sign").length, 0);
  assert.equal(cmds(h, "e2ee_text_seat_list_verify").length, 1);
  assert.equal(h.opsLog.filter((o) => o[0] === "createGroup").length, 1);
});

test("protect: a list signed by another device refuses (no genesis over an existing list)", async () => {
  const h = harness({
    routes: {
      [`GET /channels/${CH}/seats`]: [
        res(
          200,
          seatsBody(listOf(genesis({ signer_device_id: "bb".repeat(16) }))),
        ),
      ],
    },
  });
  await assert.rejects(protect(h.ops, h.port, CH, [], 0), {
    reason: "protect_failed",
  });
  assert.equal(cmds(h, "e2ee_text_seat_list_sign").length, 0);
});

test("protect: a stored genesis that has not landed is re-sent with the SAME bytes, not re-signed", async () => {
  const g = genesis();
  const h = harness({
    routes: protectRoutes(g, [res(200)]),
    invoke: {
      e2ee_text_seat_list_verify: () => verdict([ME]),
    },
  });
  h.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 1, op: "protect", signed: g }),
  );
  await protect(h.ops, h.port, CH, [], 0);
  assert.equal(cmds(h, "e2ee_text_seat_list_sign").length, 0);
  assert.equal(puts(h).length, 1);
  assert.equal(
    (puts(h)[0].body as { seat_list: { signature: string } }).seat_list
      .signature,
    "SIG1",
  );
  assert.equal(h.opsLog.filter((o) => o[0] === "createGroup").length, 1);
});

test("protect: an aborted loop keeps the D7c entry (also in memory when storage loses it)", async () => {
  const g = genesis();
  const h = harness({
    routes: protectRoutes(g, ["transport"]),
    invoke: { e2ee_text_seat_list_sign: () => g },
    sleepRejectsAfter: 2,
  });
  await assert.rejects(protect(h.ops, h.port, CH, [], 0), {
    reason: "aborted",
  });
  // Next flow, over an empty store: the in-memory entry still blocks a fresh
  // sign and is resumed.
  const h2 = harness({
    routes: protectRoutes(g, [res(200)]),
    invoke: { e2ee_text_seat_list_verify: () => verdict([ME]) },
  });
  await protect(h2.ops, h2.port, CH, [], 0);
  assert.equal(cmds(h2, "e2ee_text_seat_list_sign").length, 0);
  assert.equal(
    (puts(h2)[0].body as { seat_list: { signature: string } }).seat_list
      .signature,
    "SIG1",
  );
});

test("protect/setSeats: invalid arguments and an unknown channel are refused before any request", async () => {
  const h = harness({ routes: {} });
  await assert.rejects(protect(h.ops, h.port, CH, [""], 0), {
    reason: "invalid_argument",
  });
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME], -1), {
    reason: "invalid_argument",
  });
  await assert.rejects(protect(h.ops, h.port, "01OTHER", [], 0), {
    reason: "channel_unknown",
  });
  assert.equal(h.calls.length, 0);
});

// ---------------------------------------------------------------------------
// Seats
// ---------------------------------------------------------------------------

const v2 = genesis({ version: 2, body: "body-v2", signature: "SIG2" });
const v3 = genesis({ version: 3, body: "body-v3", signature: "SIG3" });

function seatsRoutes(putReplies: Reply[], asOf: [number, string] = [7, "g0"]) {
  let current = v2;
  const queue = [...putReplies];
  return {
    [`GET /channels/${CH}/seats`]: () =>
      res(200, seatsBody(listOf(current), ...asOf)),
    [`PUT /channels/${CH}/seats`]: (): Reply => {
      const r = queue.length > 1 ? queue.shift()! : queue[0];
      if (r !== "transport" && r.status < 300) current = v3;
      return r;
    },
  };
}

test("setSeats: verify current list (as_of), sign v+1 from it, persist, PUT, read back + verify", async () => {
  const h = harness({
    routes: seatsRoutes([res(200)]),
    invoke: {
      e2ee_text_seat_list_verify: (a) =>
        verdict(
          [ME, BOB],
          (a.list as { body: string }).body === "body-v3" ? 3 : 2,
        ),
      e2ee_text_seat_list_sign: () => v3,
      e2ee_text_state: () => nativeState([{ user_id: ME, device_id: MY_DEV }]),
    },
  });
  await setSeats(h.ops, h.port, CH, [ME, BOB], 5);
  const [sign] = cmds(h, "e2ee_text_seat_list_sign");
  assert.deepEqual(sign.args.serverList, { version: 2, body: "body-v2" });
  assert.deepEqual(puts(h)[0].body, {
    body: "body-v3",
    signature: "SIG3",
    signer_device_id: MY_DEV,
  });
  assert.ok(h.storeAtPut[0]);
  const verifies = cmds(h, "e2ee_text_seat_list_verify");
  assert.equal(verifies.length, 2);
  assert.equal((verifies[1].args.list as { body: string }).body, "body-v3");
  assert.equal(h.store.size, 0);
  assert.equal(h.opsLog.filter((o) => o[0] === "removeDevices").length, 0);
});

test("control: verify always carries the snapshot's as_of_* (D24)", async () => {
  const h = harness({
    routes: seatsRoutes([res(200)], [7, "g0"]),
    invoke: {
      e2ee_text_seat_list_verify: () => verdict([ME]),
      e2ee_text_seat_list_sign: () => v3,
      e2ee_text_state: () => nativeState([]),
    },
  });
  await setSeats(h.ops, h.port, CH, [ME], 5);
  const verifies = cmds(h, "e2ee_text_seat_list_verify");
  assert.equal(verifies.length, 2);
  for (const v of verifies) {
    assert.equal(v.args.asOfEpoch, 7);
    assert.equal(v.args.asOfGroupId, "g0");
  }
});

test("setSeats: mls_epoch_gap catches up to as_of and re-verifies ONCE; a second gap rejects", async () => {
  let n = 0;
  const h = harness({
    routes: seatsRoutes([res(200)]),
    invoke: {
      e2ee_text_seat_list_verify: () => {
        n++;
        if (n === 1)
          throw { type: "mls_epoch_gap", group_id: "g0", expected: 4, got: 7 };
        return verdict([ME]);
      },
      e2ee_text_seat_list_sign: () => v3,
      e2ee_text_state: () => nativeState([]),
    },
  });
  await setSeats(h.ops, h.port, CH, [ME], 5);
  assert.deepEqual(
    h.opsLog.filter((o) => o[0] === "catchUp"),
    [["catchUp", CH, 7, "g0"]],
  );

  const h2 = harness({
    routes: seatsRoutes([res(200)]),
    invoke: {
      e2ee_text_seat_list_verify: () => {
        throw { type: "mls_epoch_gap", group_id: "g0", expected: 4, got: 7 };
      },
    },
  });
  await assert.rejects(
    setSeats(h2.ops, h2.port, CH, [ME], 5),
    (e: { source: string; error: { type: string } }) =>
      e.source === "native" && e.error.type === "mls_epoch_gap",
  );
  assert.equal(cmds(h2, "e2ee_text_seat_list_verify").length, 2);
  assert.equal(cmds(h2, "e2ee_text_seat_list_sign").length, 0);
});

test("setSeats: a held group behind as_of catches up BEFORE verifying (design 4.4 step 0)", async () => {
  const h = harness({
    routes: seatsRoutes([res(200)]),
    state: { native: nativeState([], { epoch: 5 }) },
    invoke: {
      e2ee_text_seat_list_verify: () => verdict([ME]),
      e2ee_text_seat_list_sign: () => v3,
      e2ee_text_state: () => nativeState([]),
    },
  });
  await setSeats(h.ops, h.port, CH, [ME], 5);
  assert.equal(h.opsLog[0][0], "catchUp");
});

test("setSeats: identity_pin_required pins that user and retries ONCE", async () => {
  let n = 0;
  const h = harness({
    routes: seatsRoutes([res(200)]),
    invoke: {
      e2ee_text_seat_list_verify: () => {
        if (n++ === 0)
          throw {
            type: "identity_pin_required",
            user_id: BOB,
            device_id: "cc",
          };
        return verdict([ME]);
      },
      e2ee_text_seat_list_sign: () => v3,
      e2ee_text_state: () => nativeState([]),
    },
  });
  await setSeats(h.ops, h.port, CH, [ME], 5);
  assert.deepEqual(
    h.opsLog.filter((o) => o[0] === "pinCallIdentities"),
    [["pinCallIdentities", BOB, ["cc"]]],
  );
});

test("setSeats: own-device identity pin goes through e2ee_text_pin_own_devices", async () => {
  let n = 0;
  const h = harness({
    routes: seatsRoutes([res(200)]),
    invoke: {
      e2ee_text_seat_list_verify: () => {
        if (n++ === 0)
          throw {
            type: "identity_pin_required",
            user_id: ME,
            device_id: MY_DEV,
          };
        return verdict([ME]);
      },
      e2ee_text_pin_own_devices: () => null,
      e2ee_text_seat_list_sign: () => v3,
      e2ee_text_state: () => nativeState([]),
    },
  });
  await setSeats(h.ops, h.port, CH, [ME], 5);
  const [pin] = cmds(h, "e2ee_text_pin_own_devices");
  assert.deepEqual(pin.args, { userId: ME, devices: [{ device: MY_DEV }] });
});

test("setSeats: unseat removes every leaf of users off the verified list, never this device", async () => {
  const h = harness({
    routes: seatsRoutes([res(200)]),
    invoke: {
      e2ee_text_seat_list_verify: () => verdict([ME]),
      e2ee_text_seat_list_sign: () => v3,
      e2ee_text_state: () =>
        nativeState([
          { user_id: ME, device_id: MY_DEV },
          { user_id: ME, device_id: "dd" },
          { user_id: BOB, device_id: "b1" },
          { user_id: BOB, device_id: "b2" },
        ]),
    },
  });
  await setSeats(h.ops, h.port, CH, [ME], 5);
  assert.deepEqual(
    h.opsLog.filter((o) => o[0] === "removeDevices"),
    [
      [
        "removeDevices",
        CH,
        [
          { user_id: BOB, device_id: "b1" },
          { user_id: BOB, device_id: "b2" },
        ],
        { rejoinIntent: null },
      ],
    ],
  );
});

test("setSeats: a seat PUT non-429 4xx is a genuine refusal (resolved, no read-back)", async () => {
  const h = harness({
    routes: seatsRoutes([res(400, { type: "SeatCapReached", max: 10 })]),
    invoke: {
      e2ee_text_seat_list_verify: () => verdict([ME]),
      e2ee_text_seat_list_sign: () => v3,
    },
  });
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME, BOB], 5), {
    source: "server",
    status: 400,
    type: "SeatCapReached",
  });
  assert.equal(h.store.size, 0);
  assert.equal(cmds(h, "e2ee_text_seat_list_verify").length, 1);
});

// W2 C1 (cross-session note 10-25): the seat PUT answers 400
// `SeatListNamesRemovedUsers {users}` when the list still names users the
// server force-released. Control C-ERR2: the publish loop re-sending (or
// re-signing) after this refusal turns these red.
const CAROL = "01USERCAROL000000000000000";
const removedBody = { type: "SeatListNamesRemovedUsers", users: [CAROL] };
const refusedV3 = genesis({
  version: 3,
  body: "body-v3-carol",
  signature: "SIGC",
});

/**
 * Native model for D24: `_sign` persists nothing and refuses
 * `seat_list_behind` unless its `serverList` is the list this device last
 * verified. `signs` are returned in order.
 */
function d24Native(signs: SignedSeatList[]) {
  let verified: string | null = null;
  const queue = [...signs];
  return {
    e2ee_text_seat_list_verify: (a: Record<string, unknown>) => {
      const body = (a.list as { body: string }).body;
      verified = body;
      return verdict([ME, BOB], body === "body-v3" ? 3 : 2);
    },
    e2ee_text_seat_list_sign: (a: Record<string, unknown>) => {
      const server = a.serverList as { body: string } | null;
      if (server === null || server.body !== verified) {
        throw { type: "seat_list_behind", channel_id: CH, have: 0, need: 0 };
      }
      const next = queue.shift();
      if (next === undefined) throw new Error("unscripted sign");
      return next;
    },
    e2ee_text_state: () => nativeState([{ user_id: ME, device_id: MY_DEV }]),
  };
}

test("W2 C1: SeatListNamesRemovedUsers resolves as a typed refusal: never re-sent, never re-signed", async () => {
  const h = harness({
    routes: seatsRoutes([res(400, removedBody), res(200)]),
    invoke: d24Native([refusedV3, v3]),
  });
  let failure: unknown = null;
  await assert.rejects(
    setSeats(h.ops, h.port, CH, [ME, BOB, CAROL], 5),
    (e) => {
      failure = e;
      return true;
    },
  );
  assert.deepEqual(failure, {
    source: "server",
    status: 400,
    type: "SeatListNamesRemovedUsers",
    body: removedBody,
  });
  assert.equal(puts(h).length, 1, "the refused bytes are never re-sent");
  assert.equal(cmds(h, "e2ee_text_seat_list_sign").length, 1, "no re-sign");
  assert.equal(
    cmds(h, "e2ee_text_seat_list_verify").length,
    1,
    "a refused list is never read back and verified",
  );
  assert.deepEqual(h.sleeps, [], "no backoff: nothing is retried");
  assert.equal(h.store.size, 0, "the D7c entry is resolved");
  assert.equal(h.opsLog.filter((o) => o[0] === "removeDevices").length, 0);
  // The owner UI gets the typed notice with the ids (names are its job).
  const ui = protectedNoticeForError(failure, { op: "owner" });
  assert.equal(
    ui.kind === "notice" && ui.notice,
    "seat_list_names_removed_users",
  );
  assert.deepEqual(ui.kind === "notice" && ui.users, [CAROL]);
});

test("W2 C1 + D24: the next setSeats GETs and verifies the server's current list before signing (no SeatListBehind)", async () => {
  const h = harness({
    routes: seatsRoutes([res(400, removedBody), res(200)]),
    invoke: d24Native([refusedV3, v3]),
  });
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME, BOB, CAROL], 5), {
    type: "SeatListNamesRemovedUsers",
  });
  const order: string[] = [];
  const api = h.port.api;
  h.port.api = (async (method: never, path: never, body?: never) => {
    order.push(`${method} ${path}`);
    return body === undefined ? api(method, path) : api(method, path, body);
  }) as ProtectedTextPort["api"];
  const invoke = h.port.invoke;
  h.port.invoke = (async (cmd: never, args: never) => {
    order.push(cmd);
    return invoke(cmd, args);
  }) as ProtectedTextPort["invoke"];
  // The owner opens the picker again and saves without the removed user.
  await setSeats(h.ops, h.port, CH, [ME, BOB], 5);
  const seatsPath = `GET /channels/${CH}/seats`;
  assert.deepEqual(order.slice(0, 3), [
    seatsPath,
    "e2ee_text_seat_list_verify",
    "e2ee_text_seat_list_sign",
  ]);
  const signs = cmds(h, "e2ee_text_seat_list_sign");
  assert.equal(signs.length, 2);
  // signed from the server's CURRENT list (still v2: the refusal wrote nothing)
  assert.deepEqual(signs[1].args.serverList, { version: 2, body: "body-v2" });
  assert.deepEqual(signs[1].args.seats, [ME, BOB]);
  const p = puts(h);
  assert.equal(p.length, 2);
  assert.deepEqual(p[1].body, {
    body: "body-v3",
    signature: "SIG3",
    signer_device_id: MY_DEV,
  });
  assert.equal(h.store.size, 0);
});

test("W2 C1: a stored refused publish (crash window) is re-PUT once by the D7c rule, then resolves; nothing signed", async () => {
  const h = harness({
    routes: seatsRoutes([res(400, removedBody), res(200)]),
    invoke: d24Native([v3]),
  });
  const key = publishStoreKey(ME, CH);
  h.store.set(key, JSON.stringify({ v: 1, op: "seats", signed: refusedV3 }));
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME, BOB], 5), {
    type: "SeatListNamesRemovedUsers",
  });
  assert.equal(puts(h).length, 1);
  assert.equal((puts(h)[0].body as { body: string }).body, "body-v3-carol");
  assert.equal(cmds(h, "e2ee_text_seat_list_sign").length, 0);
  assert.equal(h.store.size, 0, "resolved: the next flow is not blocked");
  await setSeats(h.ops, h.port, CH, [ME, BOB], 5);
  assert.equal(puts(h).length, 2);
  assert.equal((puts(h)[1].body as { body: string }).body, "body-v3");
});

test("setSeats: 5xx then 429 re-PUT the same bytes until 2xx", async () => {
  const h = harness({
    routes: seatsRoutes([
      res(502),
      res(429, { retry_after: 3, type: "InSlowmode" }),
      res(200),
    ]),
    invoke: {
      e2ee_text_seat_list_verify: () => verdict([ME]),
      e2ee_text_seat_list_sign: () => v3,
      e2ee_text_state: () => nativeState([]),
    },
  });
  await setSeats(h.ops, h.port, CH, [ME], 5);
  assert.equal(puts(h).length, 3);
  assert.deepEqual(h.sleeps, [250, 3000]);
  assert.equal(cmds(h, "e2ee_text_seat_list_sign").length, 1);
});

test("an unreadable stored publish blocks the sign and stays stored", async () => {
  // A stored v3 publish whose outcome cannot be read yet (the seats GET
  // keeps failing, then the manager goes away): nothing new is signed.
  const h = harness({
    routes: { [`GET /channels/${CH}/seats`]: [res(503)] },
    invoke: { e2ee_text_seat_list_sign: () => v3 },
    sleepRejectsAfter: 2,
  });
  const key = publishStoreKey(ME, CH);
  h.store.set(key, JSON.stringify({ v: 1, op: "seats", signed: v3 }));
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME], 5), {
    source: "client",
    reason: "aborted",
  });
  assert.equal(cmds(h, "e2ee_text_seat_list_sign").length, 0);
  assert.equal(puts(h).length, 0);
  assert.ok(h.store.get(key), "still unresolved: the entry stays");
});

test("the manager's own publishInFlight (raised around this call) does not block the sign", async () => {
  const h = harness({
    routes: seatsRoutes([res(200)]),
    state: { publishInFlight: true },
    invoke: {
      e2ee_text_seat_list_verify: () => verdict([ME]),
      e2ee_text_seat_list_sign: () => v3,
      e2ee_text_state: () => nativeState([]),
    },
  });
  await setSeats(h.ops, h.port, CH, [ME], 5);
  assert.equal(cmds(h, "e2ee_text_seat_list_sign").length, 1);
});

test("control: signing is refused while a publish is unresolved (a stored D7c publish resolves first by GET, then the new sign)", async () => {
  let current = v3; // the stored v3 already landed
  const v4 = genesis({ version: 4, body: "body-v4", signature: "SIG4" });
  const h = harness({
    routes: {
      [`GET /channels/${CH}/seats`]: () =>
        res(200, seatsBody(listOf(current), 7, "g0")),
      [`PUT /channels/${CH}/seats`]: () => {
        current = v4;
        return res(200);
      },
    },
    invoke: {
      e2ee_text_seat_list_verify: () => verdict([ME]),
      e2ee_text_seat_list_sign: () => v4,
      e2ee_text_state: () => nativeState([]),
    },
  });
  const key = publishStoreKey(ME, CH);
  h.store.set(key, JSON.stringify({ v: 1, op: "seats", signed: v3 }));
  let storedAtSign: string | null = "unset";
  const sign = h.port.invoke;
  h.port.invoke = (async (cmd: never, args: never) => {
    if (cmd === "e2ee_text_seat_list_sign")
      storedAtSign = h.store.get(key) ?? null;
    return sign(cmd, args);
  }) as ProtectedTextPort["invoke"];
  await setSeats(h.ops, h.port, CH, [ME], 5);
  assert.equal(
    storedAtSign,
    null,
    "sign only after the stored publish resolved",
  );
  assert.deepEqual(cmds(h, "e2ee_text_seat_list_sign")[0].args.serverList, {
    version: 3,
    body: "body-v3",
  });
  assert.equal(puts(h).length, 1, "the landed v3 is not re-PUT");
});

test("a stored seat publish that has not landed is re-PUT with the SAME bytes", async () => {
  const h = harness({
    routes: seatsRoutes([res(200)]),
    invoke: {
      e2ee_text_seat_list_verify: () => verdict([ME]),
      e2ee_text_seat_list_sign: () =>
        genesis({ version: 4, body: "b4", signature: "S4" }),
      e2ee_text_state: () => nativeState([]),
    },
  });
  h.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 1, op: "seats", signed: v3 }),
  );
  await setSeats(h.ops, h.port, CH, [ME], 5);
  assert.deepEqual(puts(h)[0].body, {
    body: "body-v3",
    signature: "SIG3",
    signer_device_id: MY_DEV,
  });
});

test("a corrupt D7c entry is dropped and the GET-first path runs", async () => {
  const h = harness({
    routes: seatsRoutes([res(200)]),
    invoke: {
      e2ee_text_seat_list_verify: () => verdict([ME]),
      e2ee_text_seat_list_sign: () => v3,
      e2ee_text_state: () => nativeState([]),
    },
  });
  h.store.set(publishStoreKey(ME, CH), "{not json");
  await setSeats(h.ops, h.port, CH, [ME], 5);
  assert.equal(cmds(h, "e2ee_text_seat_list_sign").length, 1);
});

test("concurrent owner flows on one channel: the second is refused", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const h = harness({
    routes: seatsRoutes([res(200)]),
    invoke: {
      e2ee_text_seat_list_verify: async () => {
        await gate;
        return verdict([ME]);
      },
      e2ee_text_seat_list_sign: () => v3,
      e2ee_text_state: () => nativeState([]),
    },
  });
  const first = setSeats(h.ops, h.port, CH, [ME], 5);
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME], 5), {
    reason: "publish_in_flight",
  });
  release();
  await first;
});

test("setSeats: a signed version that is not current+1 or not this device is refused before any PUT", async () => {
  const h = harness({
    routes: seatsRoutes([res(200)]),
    invoke: {
      e2ee_text_seat_list_verify: () => verdict([ME]),
      e2ee_text_seat_list_sign: () =>
        genesis({ version: 5, body: "x", signature: "y" }),
    },
  });
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME], 5), {
    reason: "publish_refused",
  });
  assert.equal(puts(h).length, 0);
  assert.equal(h.store.size, 0);
});

// ---------------------------------------------------------------------------
// S2 (W4 L2o): format rule (j), authority, signOwnerDevices, D40 reason
// ---------------------------------------------------------------------------

const OTHER_DEV = "bb".repeat(16);
const THIRD_DEV = "cc".repeat(16);
const AUTH: SignedAuthority = {
  body: `sloga-channel-authority-v1\nv:1\nowner_devices:${MY_DEV}.K1,${OTHER_DEV}.K2`,
  signature: "ASIG1",
};
const NEW_AUTH: SignedAuthority = {
  body: `sloga-channel-authority-v1\nv:1\nowner_devices:${MY_DEV}.K1`,
  signature: "ASIG2",
};
const heldV1 = genesis({
  version: 2,
  body: "sloga-seat-list-v1\nv:1\nversion:2",
  signature: "S2V1",
});
const heldV2 = genesis({
  version: 2,
  body: "sloga-seat-list-v2\nv:2\nversion:2",
  signature: "S2V2",
  authority: AUTH,
});
const nextV2 = genesis({
  version: 3,
  body: "sloga-seat-list-v2\nv:2\nversion:3",
  signature: "S3V2",
  authority: AUTH,
});
const nextV2NewAuth = genesis({
  version: 3,
  body: "sloga-seat-list-v2\nv:2\nversion:3\nnew-authority",
  signature: "S3NA",
  authority: NEW_AUTH,
});

/** GET .../seats serves `start` until a 2xx seat PUT, then `after`. */
function listRoutes(
  start: SignedSeatList,
  after: SignedSeatList,
  putReplies: Reply[],
  extra: Record<string, unknown> = {},
) {
  let current = start;
  const queue = [...putReplies];
  return {
    [`GET /channels/${CH}/seats`]: () =>
      res(200, { ...seatsBody(listOf(current), 7, "g0"), ...extra }),
    [`PUT /channels/${CH}/seats`]: (): Reply => {
      const r = queue.length > 1 ? queue.shift()! : queue[0];
      if (r !== "transport" && r.status < 300) current = after;
      return r;
    },
  };
}

/** Native fakes for a seat flow; verify answers v3 for `next`, else v2. */
const seatNative = (
  next: SignedSeatList,
  members = [{ user_id: ME, device_id: MY_DEV }],
) => ({
  e2ee_text_seat_list_verify: (a: Record<string, unknown>) =>
    verdict([ME, BOB], (a.list as { body: string }).body === next.body ? 3 : 2),
  e2ee_text_seat_list_sign: () => next,
  e2ee_text_authority_sign: () => NEW_AUTH,
  e2ee_text_state: () => nativeState(members),
});

const signArgs = (h: Harness) =>
  cmds(h, "e2ee_text_seat_list_sign").map((c) => c.args);

test("S2 format (rule j): a genesis asks for 2 only while formats_v2 is on; authority null, recovery false", async () => {
  for (const [flag, want] of [
    [true, 2],
    [false, null],
  ] as const) {
    _resetOwnerFlowsForTest();
    const g = genesis();
    const h = harness({
      routes: protectRoutes(g, [res(200)]),
      invoke: {
        e2ee_text_seat_list_sign: () => g,
        e2ee_text_seat_list_verify: () => verdict([ME]),
      },
      formatsV2: flag,
    });
    await protect(h.ops, h.port, CH, [], 0);
    const [a] = signArgs(h);
    assert.equal(a.format, want, `formats_v2 ${flag}`);
    assert.equal(a.authority, null);
    assert.equal(a.recovery, false);
  }
});

test("S2 format (rule j): a port without formatsV2 never asks for 2", async () => {
  const g = genesis();
  const h = harness({
    routes: protectRoutes(g, [res(200)]),
    invoke: {
      e2ee_text_seat_list_sign: () => g,
      e2ee_text_seat_list_verify: () => verdict([ME]),
    },
    formatsV2: true,
  });
  delete h.port.formatsV2;
  await protect(h.ops, h.port, CH, [], 0);
  assert.equal(signArgs(h)[0].format, null);
});

test("S2 format (rule j): the first list over a held v1 asks for 2 with formats_v2 on, null with it off", async () => {
  for (const [flag, want] of [
    [true, 2],
    [false, null],
  ] as const) {
    _resetOwnerFlowsForTest();
    const h = harness({
      routes: listRoutes(heldV1, nextV2, [res(200)]),
      invoke: seatNative(nextV2),
      formatsV2: flag,
    });
    await setSeats(h.ops, h.port, CH, [ME, BOB], 5);
    const [a] = signArgs(h);
    assert.equal(a.format, want, `formats_v2 ${flag}`);
    assert.equal(a.authority, null);
    assert.equal(a.recovery, false);
  }
});

test("S2 format (rule j): never 2 under a held v2 list, whatever formats_v2 says", async () => {
  for (const flag of [true, false]) {
    _resetOwnerFlowsForTest();
    const h = harness({
      routes: listRoutes(heldV2, nextV2, [res(200)]),
      invoke: seatNative(nextV2),
      formatsV2: flag,
    });
    await setSeats(h.ops, h.port, CH, [ME, BOB], 5);
    assert.equal(signArgs(h)[0].format, null, `formats_v2 ${flag}`);
  }
});

test("S2 authority: the served list's authority reaches verify; the signed list's authority rides on the PUT and the D7c entry", async () => {
  const h = harness({
    routes: listRoutes(heldV2, nextV2, [res(200)]),
    invoke: seatNative(nextV2),
    formatsV2: true,
  });
  await setSeats(h.ops, h.port, CH, [ME, BOB], 5);
  const [v] = cmds(h, "e2ee_text_seat_list_verify");
  assert.deepEqual(v.args.list, {
    body: heldV2.body,
    signature: heldV2.signature,
    signer_user_id: ME,
    signer_device_id: MY_DEV,
    authority: AUTH,
  });
  assert.deepEqual(puts(h)[0].body, {
    body: nextV2.body,
    signature: nextV2.signature,
    signer_device_id: MY_DEV,
    authority: AUTH,
  });
  assert.deepEqual(JSON.parse(h.storeAtPut[0]!).signed.authority, AUTH);
});

test("S2-D33: verify carries the snapshot's as_of_generation, null when absent or malformed", async () => {
  for (const [gen, want] of [
    [4, 4],
    [undefined, null],
    [-1, null],
    ["4", null],
  ] as const) {
    _resetOwnerFlowsForTest();
    const h = harness({
      routes: listRoutes(heldV2, nextV2, [res(200)], {
        as_of_generation: gen,
      }),
      invoke: seatNative(nextV2),
    });
    await setSeats(h.ops, h.port, CH, [ME, BOB], 5);
    const verifies = cmds(h, "e2ee_text_seat_list_verify");
    assert.equal(verifies.length, 2);
    for (const c of verifies) {
      assert.equal(c.args.asOfGeneration, want, String(gen));
    }
  }
});

test("S2 signOwnerDevices: verify, ONE authority dialog, the list signed with it over the same seats, persisted, PUT with authority", async () => {
  const h = harness({
    routes: listRoutes(heldV2, nextV2NewAuth, [res(503), res(200)]),
    invoke: seatNative(nextV2NewAuth),
    formatsV2: true,
  });
  await signOwnerDevices(h.ops, h.port, CH, [MY_DEV]);

  assert.deepEqual(h.trace.slice(0, 4), [
    `GET /channels/${CH}/seats`,
    "e2ee_text_seat_list_verify",
    "e2ee_text_authority_sign",
    "e2ee_text_seat_list_sign",
  ]);
  const auths = cmds(h, "e2ee_text_authority_sign");
  assert.equal(auths.length, 1, "the dialog runs exactly once");
  assert.deepEqual(auths[0].args.ownerDevices, [MY_DEV]);
  assert.equal(auths[0].args.userId, ME);
  assert.equal(auths[0].args.channelName, "secret");
  const [a] = signArgs(h);
  assert.deepEqual(a.authority, NEW_AUTH);
  assert.deepEqual(a.seats, [ME, BOB], "the verified list's seats");
  assert.equal(a.deviceCap, 5);
  assert.deepEqual(a.serverList, { version: 2, body: heldV2.body });
  assert.equal(a.format, null, "held v2: native's choice");
  assert.equal(a.recovery, false);

  const p = puts(h);
  assert.equal(p.length, 2, "the 503 is re-sent");
  assert.deepEqual(p[1].body, p[0].body, "SAME bytes");
  assert.deepEqual(p[0].body, {
    body: nextV2NewAuth.body,
    signature: nextV2NewAuth.signature,
    signer_device_id: MY_DEV,
    authority: NEW_AUTH,
  });
  assert.ok(h.storeAtPut[0], "persisted before the PUT");
  assert.equal(signArgs(h).length, 1);
  assert.equal(h.store.size, 0, "resolved");
});

test("S2 signOwnerDevices: a retry after an aborted publish re-sends the stored bytes; no dialog, no sign", async () => {
  const h = harness({
    routes: listRoutes(heldV2, nextV2NewAuth, ["transport"]),
    invoke: seatNative(nextV2NewAuth),
    sleepRejectsAfter: 0,
  });
  await assert.rejects(signOwnerDevices(h.ops, h.port, CH, [MY_DEV]), {
    reason: "aborted",
  });
  const key = publishStoreKey(ME, CH);
  const stored = h.store.get(key);
  assert.ok(stored, "the signed bytes stay stored");

  // A reload: memory is gone, the D7c entry is not.
  _resetOwnerFlowsForTest();
  const h2 = harness({
    routes: listRoutes(heldV2, nextV2NewAuth, [res(200)]),
    invoke: seatNative(nextV2NewAuth),
  });
  h2.store.set(key, stored);
  await signOwnerDevices(h2.ops, h2.port, CH, [MY_DEV]);
  assert.equal(cmds(h2, "e2ee_text_authority_sign").length, 0, "no dialog");
  assert.equal(signArgs(h2).length, 0, "no re-sign");
  assert.equal(puts(h2).length, 1);
  assert.deepEqual(puts(h2)[0].body, puts(h)[0].body, "SAME bytes");
  assert.equal(h2.store.size, 0);
});

test("S2 signOwnerDevices: no v2 list held and formats_v2 off is refused before any dialog; on, it upgrades", async () => {
  const h = harness({
    routes: listRoutes(heldV1, nextV2NewAuth, [res(200)]),
    invoke: seatNative(nextV2NewAuth),
  });
  await assert.rejects(signOwnerDevices(h.ops, h.port, CH, [MY_DEV]), {
    source: "client",
    reason: "authority_needs_v2",
  });
  assert.equal(cmds(h, "e2ee_text_authority_sign").length, 0);
  assert.equal(puts(h).length, 0);

  _resetOwnerFlowsForTest();
  const h2 = harness({
    routes: listRoutes(heldV1, nextV2NewAuth, [res(200)]),
    invoke: seatNative(nextV2NewAuth),
    formatsV2: true,
  });
  await signOwnerDevices(h2.ops, h2.port, CH, [MY_DEV]);
  assert.equal(signArgs(h2)[0].format, 2, "the upgrade list carries it");
  assert.equal(cmds(h2, "e2ee_text_authority_sign").length, 1);
});

test("S2 signOwnerDevices: a signed list that does not carry the new authority is never published", async () => {
  const h = harness({
    routes: listRoutes(heldV2, nextV2, [res(200)]),
    invoke: seatNative(nextV2),
  });
  await assert.rejects(signOwnerDevices(h.ops, h.port, CH, [MY_DEV]), {
    reason: "publish_refused",
  });
  assert.equal(puts(h).length, 0);
  assert.equal(h.store.size, 0);
});

test("S2 signOwnerDevices: empty or non-string device lists are refused before any request", async () => {
  const h = harness({ routes: {}, sleepRejectsAfter: 0 });
  for (const bad of [[], [""], [1], null]) {
    await assert.rejects(
      signOwnerDevices(h.ops, h.port, CH, bad as never),
      { reason: "invalid_argument" },
      JSON.stringify(bad),
    );
  }
  assert.equal(h.calls.length + h.invokes.length, 0);
});

const REASON_REQUIRED = { type: "RemovalReasonRequired" };
const TOO_LONG = { type: "FailedValidation", error: "AuditLogReasonTooLong" };
const REASON = "spam in general";
const WITH_BOB = [
  { user_id: ME, device_id: MY_DEV },
  { user_id: BOB, device_id: "b1" },
];

test("S2 D40: RemovalReasonRequired keeps the bytes; the retry with a reason re-sends them with the header, one sign in all", async () => {
  const h = harness({
    routes: listRoutes(heldV2, nextV2, [res(400, REASON_REQUIRED), res(200)]),
    invoke: {
      ...seatNative(nextV2, WITH_BOB),
      // the new list leaves Bob off
      e2ee_text_seat_list_verify: (a: Record<string, unknown>) =>
        (a.list as { body: string }).body === nextV2.body
          ? verdict([ME], 3)
          : verdict([ME, BOB], 2),
    },
  });
  let failure: unknown = null;
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME], 5), (e) => {
    failure = e;
    return true;
  });
  assert.deepEqual(failure, {
    source: "server",
    status: 400,
    type: "RemovalReasonRequired",
    body: REASON_REQUIRED,
  });
  const ui = protectedNoticeForError(failure, { op: "owner" });
  assert.equal(ui.kind === "notice" && ui.notice, "removal_reason_required");
  const kept = JSON.parse(h.store.get(publishStoreKey(ME, CH))!);
  assert.deepEqual(kept.signed, nextV2, "the signed bytes are kept");
  assert.equal(kept.reasonRequired, true);
  assert.equal(puts(h)[0].headers, undefined, "no reason yet");
  assert.equal(h.opsLog.filter((o) => o[0] === "removeDevices").length, 0);

  // The owner adds a reason in the UI; the caller retries with it.
  await setSeats(h.ops, h.port, CH, [ME], 5, REASON);
  const p = puts(h);
  assert.equal(p.length, 2);
  assert.deepEqual(p[1].body, p[0].body, "the SAME bytes");
  assert.deepEqual(p[1].headers, { "X-Audit-Log-Reason": REASON });
  assert.equal(signArgs(h).length, 1, "exactly one sign");
  assert.equal(h.store.size, 0, "resolved");
  assert.deepEqual(
    h.opsLog.filter((o) => o[0] === "removeDevices"),
    [
      [
        "removeDevices",
        CH,
        [{ user_id: BOB, device_id: "b1" }],
        { rejoinIntent: null },
      ],
    ],
  );
});

test("S2 D40: a reason given up front rides on every seat PUT attempt and never on a GET", async () => {
  const h = harness({
    routes: listRoutes(heldV2, nextV2, [res(503), res(200)]),
    invoke: seatNative(nextV2),
  });
  await setSeats(h.ops, h.port, CH, [ME], 5, REASON);
  const p = puts(h);
  assert.equal(p.length, 2);
  for (const c of p) {
    assert.deepEqual(c.headers, { "X-Audit-Log-Reason": REASON });
  }
  for (const c of h.calls.filter((c) => c.method === "GET")) {
    assert.equal(c.headers, undefined);
  }
});

test("S2 D40: without a reason the kept publish is re-sent bare, refused again, still kept; nothing signed", async () => {
  const h = harness({
    routes: listRoutes(heldV2, nextV2, [res(400, REASON_REQUIRED)]),
    invoke: seatNative(nextV2),
  });
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME], 5), {
    type: "RemovalReasonRequired",
  });
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME, BOB], 5), {
    type: "RemovalReasonRequired",
  });
  const p = puts(h);
  assert.equal(p.length, 2);
  assert.deepEqual(p[1].body, p[0].body);
  assert.equal(p[1].headers, undefined);
  assert.equal(signArgs(h).length, 1);
  assert.ok(h.store.get(publishStoreKey(ME, CH)), "still kept");
});

test("S2 D40: AuditLogReasonTooLong keeps the bytes and surfaces through reasonRefusal; a shorter reason re-sends them", async () => {
  const h = harness({
    routes: listRoutes(heldV2, nextV2, [res(400, TOO_LONG), res(200)]),
    invoke: seatNative(nextV2),
  });
  let failure: unknown = null;
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME], 5, "x"), (e) => {
    failure = e;
    return true;
  });
  assert.deepEqual(failure, {
    source: "server",
    status: 400,
    type: "FailedValidation",
    body: TOO_LONG,
  });
  assert.equal(reasonRefusal((failure as { body: unknown }).body), "too_long");
  assert.ok(h.store.get(publishStoreKey(ME, CH)), "the bytes are kept");
  await setSeats(h.ops, h.port, CH, [ME], 5, "y");
  const p = puts(h);
  assert.equal(p.length, 2);
  assert.deepEqual(p[1].body, p[0].body);
  assert.deepEqual(p[1].headers, { "X-Audit-Log-Reason": "y" });
  assert.equal(signArgs(h).length, 1);
  assert.equal(h.store.size, 0);
});

test("S2 D40: any other FailedValidation still resolves the publish (the bytes are used up)", async () => {
  const other = { type: "FailedValidation", error: "SomethingElse" };
  const h = harness({
    routes: listRoutes(heldV2, nextV2, [res(400, other)]),
    invoke: seatNative(nextV2),
  });
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME], 5, REASON), {
    type: "FailedValidation",
  });
  assert.equal(h.store.size, 0);
});

test("S2 D40: a blank reason is refused before any request or sign", async () => {
  // sleepRejectsAfter 0: a reason let through ends at the first backoff
  const h = harness({ routes: {}, sleepRejectsAfter: 0 });
  for (const bad of ["", "   ", " \n ", null, 7]) {
    await assert.rejects(
      setSeats(h.ops, h.port, CH, [ME], 5, bad as never),
      { source: "client", reason: "invalid_argument" },
      JSON.stringify(bad),
    );
  }
  assert.equal(h.calls.length + h.invokes.length, 0);
});

// ---------------------------------------------------------------------------
// S2 F3: pendingSeats / cancelPendingSeats
// ---------------------------------------------------------------------------

/** Requests and native calls so far (cancel must add neither). */
const traffic = (h: Harness) => h.calls.length + h.invokes.length;

const storedEntry = (h: Harness) => {
  const raw = h.store.get(publishStoreKey(ME, CH));
  return raw === undefined ? null : JSON.parse(raw);
};

test("S2 F3: a publish refused for its reason is discarded: pendingSeats then null, nothing signed or sent by the discard; the next setSeats signs afresh", async () => {
  const h = harness({
    routes: listRoutes(heldV2, nextV2, [res(400, REASON_REQUIRED), res(200)]),
    invoke: seatNative(nextV2),
  });
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME], 5), {
    type: "RemovalReasonRequired",
  });
  assert.deepEqual(pendingSeats(h.port, CH), {
    kind: "seats",
    reasonRequired: true,
    discardable: true,
  });
  assert.equal(storedEntry(h)?.answer, "refused");
  const before = traffic(h);
  assert.deepEqual(cancelPendingSeats(h.port, CH), { discarded: true });
  assert.equal(traffic(h), before, "the discard signs and sends nothing");
  assert.equal(pendingSeats(h.port, CH), null);
  assert.equal(h.store.size, 0);
  assert.deepEqual(cancelPendingSeats(h.port, CH), {
    discarded: false,
    why: "none",
  });

  // No longer blocked: the next change verifies, signs and publishes anew.
  await setSeats(h.ops, h.port, CH, [ME, BOB], 5);
  assert.equal(signArgs(h).length, 2);
  assert.equal(h.store.size, 0, "resolved");
});

test("S2 F3: a reason re-send that may have reached the server is never discarded; the next flow re-sends the SAME bytes", async () => {
  const h = harness({
    routes: listRoutes(heldV2, nextV2, [
      res(400, REASON_REQUIRED),
      "transport",
    ]),
    invoke: seatNative(nextV2),
    sleepRejectsAfter: 0,
  });
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME], 5), {
    type: "RemovalReasonRequired",
  });
  assert.equal(pendingSeats(h.port, CH)?.discardable, true);
  // The owner adds a reason; that PUT gets no answer, then the flow ends.
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME], 5, REASON), {
    reason: "aborted",
  });
  assert.deepEqual(pendingSeats(h.port, CH), {
    kind: "seats",
    reasonRequired: true,
    discardable: false,
  });
  const before = traffic(h);
  assert.deepEqual(cancelPendingSeats(h.port, CH), {
    discarded: false,
    why: "maybe_accepted",
  });
  assert.equal(traffic(h), before);
  const kept = storedEntry(h);
  assert.deepEqual(kept?.signed, nextV2, "the bytes stay");
  assert.equal(kept?.answer, "sent");

  // Resume after a reload: same bytes, no sign.
  _resetOwnerFlowsForTest();
  const h2 = harness({
    routes: listRoutes(heldV2, nextV2, [res(200)]),
    invoke: seatNative(nextV2),
  });
  h2.store.set(publishStoreKey(ME, CH), JSON.stringify(kept));
  await setSeats(h2.ops, h2.port, CH, [ME], 5, REASON);
  assert.equal(signArgs(h2).length, 0);
  assert.deepEqual(puts(h2)[0].body, puts(h)[0].body, "SAME bytes");
  assert.equal(h2.store.size, 0);
});

test("S2 F3: one maybe-accepted attempt is sticky: a transport error before the reason refusal keeps the publish", async () => {
  const h = harness({
    routes: listRoutes(heldV2, nextV2, [
      "transport",
      res(400, REASON_REQUIRED),
    ]),
    invoke: seatNative(nextV2),
  });
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME], 5), {
    type: "RemovalReasonRequired",
  });
  assert.equal(puts(h).length, 2);
  assert.deepEqual(pendingSeats(h.port, CH), {
    kind: "seats",
    reasonRequired: true,
    discardable: false,
  });
  assert.deepEqual(cancelPendingSeats(h.port, CH), {
    discarded: false,
    why: "maybe_accepted",
  });
  assert.ok(storedEntry(h), "kept");
});

test("S2 F3: an entry persisted before F3 (no answer recorded) is never discarded, not even after a fresh reason refusal", async () => {
  for (const old of [
    { v: 1, op: "seats", signed: nextV2, reasonRequired: true },
    { v: 1, op: "seats", signed: nextV2NewAuth, ownerDevices: true },
    { v: 1, op: "seats", signed: nextV2, reasonRequired: true, answer: "x" },
  ]) {
    _resetOwnerFlowsForTest();
    const h = harness({
      routes: listRoutes(heldV2, nextV2, [res(400, REASON_REQUIRED)]),
      invoke: seatNative(nextV2),
    });
    h.store.set(publishStoreKey(ME, CH), JSON.stringify(old));
    const label = JSON.stringify(Object.keys(old));
    assert.equal(pendingSeats(h.port, CH)?.discardable, false, label);
    assert.deepEqual(
      cancelPendingSeats(h.port, CH),
      { discarded: false, why: "maybe_accepted" },
      label,
    );
    // Resumed (same bytes) and refused for its reason again: still kept.
    await assert.rejects(setSeats(h.ops, h.port, CH, [ME], 5), {
      type: "RemovalReasonRequired",
    });
    assert.equal(signArgs(h).length, 0, label);
    assert.equal(pendingSeats(h.port, CH)?.reasonRequired, true, label);
    assert.deepEqual(
      cancelPendingSeats(h.port, CH),
      { discarded: false, why: "maybe_accepted" },
      label,
    );
    assert.deepEqual(storedEntry(h)?.signed, old.signed, label);
  }
});

test("S2 F3: an owner-devices publish only ever refused by the rate limiter (429) is discarded; after a 5xx it is kept; a plain seat publish is never abandoned this way", async () => {
  const h = harness({
    routes: listRoutes(heldV2, nextV2NewAuth, [res(429)]),
    invoke: seatNative(nextV2NewAuth),
    sleepRejectsAfter: 0,
  });
  await assert.rejects(signOwnerDevices(h.ops, h.port, CH, [MY_DEV]), {
    reason: "aborted",
  });
  assert.deepEqual(pendingSeats(h.port, CH), {
    kind: "owner_devices",
    reasonRequired: false,
    discardable: true,
  });
  const before = traffic(h);
  assert.deepEqual(cancelPendingSeats(h.port, CH), { discarded: true });
  assert.equal(traffic(h), before, "no dialog, no sign, no request");
  assert.equal(h.store.size, 0);

  _resetOwnerFlowsForTest();
  const h2 = harness({
    routes: listRoutes(heldV2, nextV2NewAuth, [res(429), res(503)]),
    invoke: seatNative(nextV2NewAuth),
    sleepRejectsAfter: 1,
  });
  await assert.rejects(signOwnerDevices(h2.ops, h2.port, CH, [MY_DEV]), {
    reason: "aborted",
  });
  assert.equal(puts(h2).length, 2);
  assert.deepEqual(pendingSeats(h2.port, CH), {
    kind: "owner_devices",
    reasonRequired: false,
    discardable: false,
  });
  assert.deepEqual(cancelPendingSeats(h2.port, CH), {
    discarded: false,
    why: "maybe_accepted",
  });

  _resetOwnerFlowsForTest();
  const h3 = harness({
    routes: listRoutes(heldV2, nextV2, [res(429)]),
    invoke: seatNative(nextV2),
    sleepRejectsAfter: 0,
  });
  await assert.rejects(setSeats(h3.ops, h3.port, CH, [ME], 5), {
    reason: "aborted",
  });
  assert.deepEqual(pendingSeats(h3.port, CH), {
    kind: "seats",
    reasonRequired: false,
    discardable: false,
  });
  assert.deepEqual(cancelPendingSeats(h3.port, CH), {
    discarded: false,
    why: "maybe_accepted",
  });
});

test("S2 F3: while an owner flow runs on the channel, cancel answers busy and keeps the entry", async () => {
  const h = harness({
    routes: listRoutes(heldV2, nextV2NewAuth, [res(429)]),
    invoke: seatNative(nextV2NewAuth),
  });
  let release: (e: Error) => void = () => undefined;
  h.port.sleep = () =>
    new Promise<void>((_ok, fail) => {
      release = fail;
    });
  const flow = signOwnerDevices(h.ops, h.port, CH, [MY_DEV]);
  for (let i = 0; i < 100 && storedEntry(h)?.answer !== "refused"; i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(storedEntry(h)?.answer, "refused", "parked after the 429");
  assert.equal(pendingSeats(h.port, CH)?.discardable, false);
  assert.deepEqual(cancelPendingSeats(h.port, CH), {
    discarded: false,
    why: "busy",
  });
  assert.ok(storedEntry(h));
  release(new Error("aborted"));
  await assert.rejects(flow, { reason: "aborted" });
  assert.deepEqual(cancelPendingSeats(h.port, CH), { discarded: true });
});

test("S2 F3: a re-send whose write-ahead cannot reach the store is not sent while the store still says refused", async () => {
  const h = harness({
    routes: listRoutes(heldV2, nextV2, [res(200)]),
    invoke: seatNative(nextV2),
    storeSetFails: true,
  });
  // A reason-refused entry from an earlier session (stored directly).
  h.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({
      v: 1,
      op: "seats",
      signed: nextV2,
      reasonRequired: true,
      answer: "refused",
    }),
  );
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME], 5, REASON), {
    source: "client",
    reason: "publish_not_persisted",
  });
  assert.equal(puts(h).length, 0, "nothing went out");
  assert.equal(signArgs(h).length, 0);
  // Still never accepted: the owner may discard it.
  assert.equal(pendingSeats(h.port, CH)?.discardable, true);
});

const seatsWith = (
  authority: SignedAuthority | undefined,
  revoked: unknown,
): ProtectedSeatsResponse =>
  ({
    ...seatsBody(listOf({ ...heldV2, authority }), 7, "g0"),
    revoked_owner_devices: revoked,
  }) as ProtectedSeatsResponse;

const authOf = (devices: string): SignedAuthority => ({
  body: `sloga-channel-authority-v1\nv:1\nowner_devices:${devices}\nprev:`,
  signature: "A",
});

test("S2 R27: proposedOwnerDevices drops the revoked devices of the served authority and keeps this device", () => {
  const three = authOf(`${THIRD_DEV}.K3,${MY_DEV}.K1,${OTHER_DEV}.K2`);
  assert.deepEqual(
    proposedOwnerDevices(seatsWith(three, [OTHER_DEV]), MY_DEV),
    [MY_DEV, THIRD_DEV],
  );
  // This device not listed yet: added (native needs the signer in the set).
  const others = authOf(`${OTHER_DEV}.K2,${THIRD_DEV}.K3`);
  assert.deepEqual(
    proposedOwnerDevices(seatsWith(others, [OTHER_DEV]), MY_DEV),
    [MY_DEV, THIRD_DEV],
  );
});

test("S2 R27: proposedOwnerDevices offers nothing when there is nothing safe to offer", () => {
  const cases: [string, ProtectedSeatsResponse | null][] = [
    ["no snapshot", null],
    ["absent", seatsWith(AUTH, undefined)],
    ["empty", seatsWith(AUTH, [])],
    ["not an array", seatsWith(AUTH, OTHER_DEV)],
    ["no authority", seatsWith(undefined, [OTHER_DEV])],
    ["not of this authority", seatsWith(AUTH, [THIRD_DEV])],
    ["this device revoked", seatsWith(AUTH, [MY_DEV])],
    ["unreadable entry", seatsWith(authOf("x"), [OTHER_DEV])],
    [
      "no owner_devices line",
      seatsWith({ body: "sloga-channel-authority-v1", signature: "A" }, [
        OTHER_DEV,
      ]),
    ],
  ];
  for (const [label, seats] of cases) {
    assert.equal(proposedOwnerDevices(seats, MY_DEV), null, label);
  }
});

// ---------------------------------------------------------------------------
// S2 F5 (S2-D42): moveOwnerKey, the same-user K0 -> K1 handover (design 4.6)
// ---------------------------------------------------------------------------

/** A handover statement as native signs it (design 4.6 line order). */
const handoverOf = (to = OTHER_DEV, over: Record<string, string> = {}) => {
  const fields: Record<string, string> = {
    channel_id: CH,
    from_user_id: ME,
    from_device_id: MY_DEV,
    from_identity_key: "K0KEY",
    to_user_id: ME,
    to_device_id: to,
    to_identity_key: "K1KEY",
    issued_at: "1700000000000",
    ...over,
  };
  const lines = Object.entries(fields).map(([k, v]) => `${k}:${v}`);
  return {
    body: ["sloga-owner-handover-v1", "v:1", ...lines].join("\n"),
    signature: `HSIG-${to}`,
  };
};

const HANDOVER = handoverOf();
const nextV1 = genesis({
  version: 3,
  body: "sloga-seat-list-v1\nv:1\nversion:3",
  signature: "S3V1",
});
const OWN_LISTING = [
  { device_id: MY_DEV, session_name: "this one" },
  { device_id: OTHER_DEV, session_name: "laptop" },
  { device: THIRD_DEV },
];

/** A seat-flow harness whose own listing holds this device and K1. */
function moveHarness(
  over: {
    start?: SignedSeatList;
    putReplies?: Reply[];
    invoke?: Partial<
      Record<string, (args: Record<string, unknown>) => unknown>
    >;
    sleepRejectsAfter?: number;
    formatsV2?: boolean;
  } = {},
): Harness {
  const h = harness({
    routes: listRoutes(
      over.start ?? heldV1,
      nextV1,
      over.putReplies ?? [res(200)],
    ),
    invoke: {
      ...seatNative(nextV1),
      e2ee_text_owner_handover_sign: () => HANDOVER,
      e2ee_text_pin_own_devices: () => null,
      ...over.invoke,
    },
    sleepRejectsAfter: over.sleepRejectsAfter,
    formatsV2: over.formatsV2,
  });
  h.port.ownDeviceListing = async () => ({ hash: "h", listing: OWN_LISTING });
  return h;
}

test("S2 F5 moveOwnerKey: verify, ONE handover dialog for this user's target, the next list signed HERE over the same seats, PUT with the statement as handover", async () => {
  const h = moveHarness({ putReplies: [res(503), res(200)] });
  await moveOwnerKey(h.ops, h.port, CH, OTHER_DEV);

  assert.deepEqual(h.trace.slice(0, 5), [
    `GET /channels/${CH}/seats`,
    "e2ee_text_seat_list_verify",
    "e2ee_text_owner_handover_sign",
    "e2ee_text_seat_list_sign",
    `PUT /channels/${CH}/seats`,
  ]);
  const hs = cmds(h, "e2ee_text_owner_handover_sign");
  assert.equal(hs.length, 1, "the dialog runs exactly once");
  assert.deepEqual(hs[0].args, {
    channelId: CH,
    userId: ME,
    toUserId: ME,
    toDeviceId: OTHER_DEV,
    channelName: "secret",
    displayNames: [{ user_id: ME, name: ME }],
  });
  const [a] = signArgs(h);
  assert.deepEqual(a.seats, [ME, BOB], "the verified list's seats");
  assert.equal(a.deviceCap, 5);
  assert.deepEqual(a.serverList, { version: 2, body: heldV1.body });
  assert.equal(a.authority, null);
  assert.equal(a.recovery, false);
  assert.equal(a.format, null, "formats_v2 off: native's choice");

  const p = puts(h);
  assert.equal(p.length, 2, "the 503 is re-sent");
  assert.deepEqual(p[0].body, {
    body: nextV1.body,
    signature: nextV1.signature,
    signer_device_id: MY_DEV,
    handover: HANDOVER,
  });
  assert.deepEqual(p[1].body, p[0].body, "SAME bytes, SAME statement");
  const stored = JSON.parse(h.storeAtPut[0]!);
  assert.deepEqual(stored.handover, HANDOVER, "stored with the bytes");
  assert.deepEqual(stored.signed, nextV1);
  assert.equal(signArgs(h).length, 1);
  assert.equal(h.store.size, 0, "resolved");
  // Read back and verified (the chain is now served with the list).
  assert.equal(cmds(h, "e2ee_text_seat_list_verify").length, 2);
});

test("S2 F5 moveOwnerKey: the first list over a held v1 follows rule (j) like every other list", async () => {
  const h = moveHarness({ formatsV2: true });
  await moveOwnerKey(h.ops, h.port, CH, OTHER_DEV);
  assert.equal(signArgs(h)[0].format, 2);
  assert.deepEqual(
    (puts(h)[0].body as { handover?: unknown }).handover,
    HANDOVER,
  );
});

test("S2 F5 moveOwnerKey: a retry after an aborted publish re-sends the stored bytes WITH the stored statement; no dialog, no sign", async () => {
  const h = moveHarness({ putReplies: ["transport"], sleepRejectsAfter: 0 });
  await assert.rejects(moveOwnerKey(h.ops, h.port, CH, OTHER_DEV), {
    reason: "aborted",
  });
  const key = publishStoreKey(ME, CH);
  const stored = h.store.get(key);
  assert.ok(stored, "the signed bytes stay stored");
  assert.deepEqual(JSON.parse(stored).handover, HANDOVER);

  // A reload: memory is gone, the D7c entry is not.
  _resetOwnerFlowsForTest();
  const h2 = moveHarness();
  h2.store.set(key, stored);
  await moveOwnerKey(h2.ops, h2.port, CH, OTHER_DEV);
  assert.equal(
    cmds(h2, "e2ee_text_owner_handover_sign").length,
    0,
    "no dialog",
  );
  assert.equal(signArgs(h2).length, 0, "no re-sign");
  assert.equal(puts(h2).length, 1);
  assert.deepEqual(
    (puts(h2)[0].body as { handover?: unknown }).handover,
    HANDOVER,
    "the statement rides on the re-send",
  );
  assert.deepEqual(puts(h2)[0].body, puts(h)[0].body, "SAME bytes");
  assert.equal(h2.store.size, 0);
});

test("S2 F5 moveOwnerKey: another flow resuming a stored handover publish re-sends the statement too, and never puts it on its own list", async () => {
  const next4 = genesis({
    version: 4,
    body: "sloga-seat-list-v1\nv:1\nversion:4",
    signature: "S4V1",
  });
  const h = moveHarness({
    invoke: { e2ee_text_seat_list_sign: () => next4 },
  });
  h.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({
      v: 1,
      op: "seats",
      signed: nextV1,
      handover: HANDOVER,
      answer: "sent",
    }),
  );
  await setSeats(h.ops, h.port, CH, [ME, BOB], 5);
  const p = puts(h);
  assert.equal(p.length, 2);
  assert.deepEqual(p[0].body, {
    body: nextV1.body,
    signature: nextV1.signature,
    signer_device_id: MY_DEV,
    handover: HANDOVER,
  });
  assert.deepEqual(p[1].body, {
    body: next4.body,
    signature: next4.signature,
    signer_device_id: MY_DEV,
  });
});

test("S2 F5 moveOwnerKey: on a device that did not sign the served list it is refused before any dialog", async () => {
  const heldByK1 = genesis({
    version: 2,
    body: "sloga-seat-list-v1\nv:1\nversion:2\nby-k1",
    signature: "S2K1",
    signer_device_id: OTHER_DEV,
  });
  const h = moveHarness({
    start: heldByK1,
    invoke: {
      e2ee_text_seat_list_verify: (a) => ({
        ...verdict([ME, BOB], 2),
        signer_device_id: (a.list as { signer_device_id: string })
          .signer_device_id,
      }),
    },
  });
  h.port.ownDeviceListing = async () => ({
    hash: "h2",
    listing: [...OWN_LISTING, { device_id: THIRD_DEV }],
  });
  await assert.rejects(moveOwnerKey(h.ops, h.port, CH, THIRD_DEV), {
    source: "client",
    reason: "not_signing_device",
  });
  assert.equal(cmds(h, "e2ee_text_seat_list_verify").length, 1);
  assert.equal(cmds(h, "e2ee_text_owner_handover_sign").length, 0);
  assert.equal(signArgs(h).length, 0);
  assert.equal(puts(h).length, 0);
  assert.equal(h.store.size, 0);
});

test("S2 F5 moveOwnerKey: a device outside this user's listing (another user's, or unknown) is refused before any request or dialog", async () => {
  const h = moveHarness();
  for (const to of [THIRD_DEV, "dd".repeat(16)]) {
    await assert.rejects(
      moveOwnerKey(h.ops, h.port, CH, to),
      { source: "client", reason: "handover_target_not_own" },
      to,
    );
  }
  assert.equal(h.calls.length + h.invokes.length, 0);
});

test("S2 F5 moveOwnerKey: this device as the target is refused before anything", async () => {
  const h = moveHarness();
  await assert.rejects(moveOwnerKey(h.ops, h.port, CH, MY_DEV), {
    source: "client",
    reason: "handover_self_target",
  });
  for (const bad of ["", null, 7]) {
    await assert.rejects(
      moveOwnerKey(h.ops, h.port, CH, bad as never),
      { reason: "invalid_argument" },
      String(bad),
    );
  }
  assert.equal(h.calls.length + h.invokes.length, 0);
});

test("S2 F5 moveOwnerKey: under a served authority the chain would qualify no one: refused before any dialog", async () => {
  const h = moveHarness({ start: heldV2 });
  await assert.rejects(moveOwnerKey(h.ops, h.port, CH, OTHER_DEV), {
    source: "client",
    reason: "authority_held",
  });
  assert.equal(cmds(h, "e2ee_text_owner_handover_sign").length, 0);
  assert.equal(puts(h).length, 0);
});

test("S2 F5 moveOwnerKey: a statement that is not the one asked for is never published", async () => {
  const wrong = [
    handoverOf(THIRD_DEV),
    handoverOf(OTHER_DEV, { from_device_id: THIRD_DEV }),
    // FX-R LOW-6: each signed field is checked on its own.
    handoverOf(OTHER_DEV, { from_user_id: BOB }),
    handoverOf(OTHER_DEV, { to_user_id: BOB }),
    handoverOf(OTHER_DEV, { channel_id: "01OTHERCHANNEL00000000000A" }),
    { body: HANDOVER.body.replace("handover", "succession"), signature: "X" },
    { body: HANDOVER.body },
  ];
  for (const answer of wrong) {
    _resetOwnerFlowsForTest();
    const h = moveHarness({
      invoke: { e2ee_text_owner_handover_sign: () => answer },
    });
    await assert.rejects(moveOwnerKey(h.ops, h.port, CH, OTHER_DEV), {
      source: "client",
      reason: "publish_refused",
    });
    assert.equal(signArgs(h).length, 0);
    assert.equal(puts(h).length, 0);
    assert.equal(h.store.size, 0);
  }
});

test("F-R8: the own listing is asked for the device in question: the own pin native names (setSeats verify, handover sign) and the handover target", async () => {
  // setSeats: the verify's own-device pin (`pinIdentity`).
  let n = 0;
  const h = harness({
    routes: seatsRoutes([res(200)]),
    invoke: {
      e2ee_text_seat_list_verify: () => {
        if (n++ === 0) {
          throw {
            type: "identity_pin_required",
            user_id: ME,
            device_id: MY_DEV,
          };
        }
        return verdict([ME]);
      },
      e2ee_text_pin_own_devices: () => null,
      e2ee_text_seat_list_sign: () => v3,
      e2ee_text_state: () => nativeState([]),
    },
  });
  const asked: unknown[] = [];
  h.port.ownDeviceListing = async (request) => {
    asked.push(request);
    return { hash: "h", listing: [{ device: MY_DEV }] };
  };
  await setSeats(h.ops, h.port, CH, [ME], 5);
  assert.deepEqual(asked, [{ want: [MY_DEV] }], "setSeats pin");

  // moveOwnerKey: the target check, then the handover sign's own pin.
  _resetOwnerFlowsForTest();
  let signs = 0;
  const m = moveHarness({
    invoke: {
      e2ee_text_owner_handover_sign: () => {
        if (++signs === 1) {
          throw {
            type: "identity_pin_required",
            user_id: ME,
            device_id: OTHER_DEV,
          };
        }
        return HANDOVER;
      },
    },
  });
  const movedAsked: unknown[] = [];
  m.port.ownDeviceListing = async (request) => {
    movedAsked.push(request);
    return { hash: "h", listing: OWN_LISTING };
  };
  await moveOwnerKey(m.ops, m.port, CH, OTHER_DEV);
  assert.deepEqual(
    movedAsked,
    [{ want: [OTHER_DEV] }, { want: [OTHER_DEV] }],
    "handover target check, then its pin",
  );
});

test("S2 F5 moveOwnerKey: identity_pin_required pins the own devices from the listing and asks ONCE more; a decline publishes nothing", async () => {
  let asked = 0;
  const h = moveHarness({
    invoke: {
      e2ee_text_owner_handover_sign: () => {
        if (++asked === 1) {
          throw {
            type: "identity_pin_required",
            user_id: ME,
            device_id: OTHER_DEV,
          };
        }
        return HANDOVER;
      },
    },
  });
  await moveOwnerKey(h.ops, h.port, CH, OTHER_DEV);
  const pins = cmds(h, "e2ee_text_pin_own_devices");
  assert.equal(pins.length, 1);
  assert.deepEqual(pins[0].args, { userId: ME, devices: OWN_LISTING });
  assert.equal(asked, 2);
  assert.equal(puts(h).length, 1);

  _resetOwnerFlowsForTest();
  const h2 = moveHarness({
    invoke: {
      e2ee_text_owner_handover_sign: () => {
        throw { type: "declined" };
      },
    },
  });
  await assert.rejects(moveOwnerKey(h2.ops, h2.port, CH, OTHER_DEV), {
    source: "native",
    error: { type: "declined" },
  });
  assert.equal(signArgs(h2).length, 0);
  assert.equal(puts(h2).length, 0);
  assert.equal(h2.store.size, 0);
});

test("S2 F5 ownerKeyMoveTargets: this user's other devices, in order, once each, only while this device signed the served list and no authority is served", () => {
  const own = [MY_DEV, OTHER_DEV, "", OTHER_DEV, THIRD_DEV];
  const mine = seatsBody(listOf(heldV1)) as ProtectedSeatsResponse;
  assert.deepEqual(ownerKeyMoveTargets(mine, MY_DEV, own), [
    OTHER_DEV,
    THIRD_DEV,
  ]);
  const byK1 = seatsBody(
    listOf({ ...heldV1, signer_device_id: OTHER_DEV }),
  ) as ProtectedSeatsResponse;
  const cases: [string, ProtectedSeatsResponse | null, string | null][] = [
    ["no snapshot", null, MY_DEV],
    ["not protected", seatsBody(null) as ProtectedSeatsResponse, MY_DEV],
    ["this device unknown", mine, null],
    ["signed by another device", byK1, MY_DEV],
    ["authority served", seatsWith(AUTH, undefined), MY_DEV],
  ];
  for (const [label, seats, self] of cases) {
    assert.deepEqual(ownerKeyMoveTargets(seats, self, own), [], label);
  }
  assert.deepEqual(ownerKeyMoveTargets(mine, MY_DEV, [MY_DEV]), []);
});

// ---------------------------------------------------------------------------
// FX-R (audit MEDIUM-1): the recovery list is a stored publish (4.9, D7c);
// the reason header rides on plain seat publishes only (NIT)
// ---------------------------------------------------------------------------

const LOST_DEV = "dd".repeat(16);
/** The served list, signed by the lost signing device of this user. */
const lostV2 = genesis({
  version: 2,
  body: "sloga-seat-list-v1\nv:1\nversion:2\nby-lost",
  signature: "S2LOST",
  signer_device_id: LOST_DEV,
});
/** The recovery list this device signs over it. */
const recV3 = genesis({
  version: 3,
  body: "sloga-seat-list-v1\nv:1\nversion:3\nrecovery",
  signature: "S3REC",
});

/**
 * The manager's side of a recovery as a stub: `sign` answers `answer()`
 * over server version `serverVersion`; `ensureLeaf` records the D7c entry
 * it finds (the bytes must be stored before anything is created).
 */
function recoveryPlan(
  h: Harness,
  over: {
    answer?: () => unknown;
    serverVersion?: number;
    retryBudget?: number;
  } = {},
) {
  const seen = { signs: 0, leafs: 0, storedAtLeaf: [] as (string | null)[] };
  const plan: RecoveryPlan = {
    retryBudget: over.retryBudget ?? 8,
    async sign() {
      seen.signs++;
      h.trace.push("sign");
      return {
        signed: (over.answer ?? (() => recV3))(),
        serverVersion: over.serverVersion ?? 2,
      };
    },
    async ensureLeaf() {
      seen.leafs++;
      h.trace.push("ensureLeaf");
      seen.storedAtLeaf.push(h.store.get(publishStoreKey(ME, CH)) ?? null);
    },
  };
  return { plan, seen };
}

function recoveryHarness(putReplies: Reply[], sleepRejectsAfter?: number) {
  return harness({
    routes: listRoutes(lostV2, recV3, putReplies),
    invoke: seatNative(recV3),
    sleepRejectsAfter,
  });
}

test("FXR recovery: the signed list is stored BEFORE the successor step and the first PUT; a 2xx resolves through read-back and verify", async () => {
  const h = recoveryHarness([res(200)]);
  const { plan, seen } = recoveryPlan(h);
  await recoverOwnership(h.ops, h.port, CH, plan);
  assert.deepEqual(h.trace.slice(0, 3), [
    "sign",
    "ensureLeaf",
    `PUT /channels/${CH}/seats`,
  ]);
  assert.equal(seen.signs, 1);
  const atLeaf = JSON.parse(seen.storedAtLeaf[0] ?? "null");
  assert.ok(atLeaf, "persisted before the successor step");
  assert.equal(atLeaf.recovery, true);
  assert.equal(atLeaf.answer, "unsent");
  assert.deepEqual(atLeaf.signed, recV3);
  const atPut = JSON.parse(h.storeAtPut[0] ?? "null");
  assert.equal(atPut.recovery, true);
  assert.equal(atPut.answer, "sent", "write-ahead before the PUT (F3)");
  assert.deepEqual(puts(h)[0].body, {
    body: recV3.body,
    signature: recV3.signature,
    signer_device_id: MY_DEV,
  });
  assert.equal(puts(h)[0].headers, undefined, "a recovery never has a reason");
  assert.equal(h.store.size, 0, "resolved");
  assert.equal(cmds(h, "e2ee_text_seat_list_verify").length, 1, "read back");
});

test("FXR recovery: past the re-send budget the call rejects and the entry stays; the next call re-sends the SAME bytes with no second signature", async () => {
  // `sleepRejectsAfter`: a loop that ignored the budget ends as "aborted"
  // (this test fails) instead of spinning.
  const h = recoveryHarness([res(503)], 20);
  const first = recoveryPlan(h, { retryBudget: 2 });
  await assert.rejects(recoverOwnership(h.ops, h.port, CH, first.plan), {
    source: "server",
    status: 503,
  });
  assert.equal(puts(h).length, 3, "the budget bounds one call");
  const key = publishStoreKey(ME, CH);
  const kept = h.store.get(key);
  assert.ok(kept, "the signed bytes stay stored");
  assert.equal(JSON.parse(kept).recovery, true);
  assert.equal(pendingSeats(h.port, CH), null, "not a pending seat change");
  assert.deepEqual(cancelPendingSeats(h.port, CH), {
    discarded: false,
    why: "none",
  });
  assert.equal(h.store.get(key), kept, "F3 never discards it");

  // The next click: in the same session, then after a reload.
  for (const reload of [false, true]) {
    if (reload) _resetOwnerFlowsForTest();
    const h2 = recoveryHarness([res(200)]);
    h2.store.set(key, kept);
    const again = recoveryPlan(h2);
    await recoverOwnership(h2.ops, h2.port, CH, again.plan);
    assert.equal(again.seen.signs, 0, "no fresh signature");
    assert.equal(again.seen.leafs, 1, "the successor step before the PUT");
    assert.equal(puts(h2).length, 1);
    assert.deepEqual(puts(h2)[0].body, puts(h)[0].body, "SAME bytes");
    assert.equal(h2.store.size, 0, "resolved");
  }
});

test("FXR recovery: a stored list resolves by read-back first: already on the server = nothing re-sent; overtaken = dropped as refused", async () => {
  const key = publishStoreKey(ME, CH);
  const stored = JSON.stringify({
    v: 1,
    op: "seats",
    signed: recV3,
    recovery: true,
    answer: "sent",
  });
  const h = harness({
    routes: listRoutes(recV3, recV3, [res(200)]),
    invoke: seatNative(recV3),
  });
  h.store.set(key, stored);
  const landed = recoveryPlan(h);
  await recoverOwnership(h.ops, h.port, CH, landed.plan);
  assert.equal(puts(h).length, 0, "landed: never re-sent");
  assert.equal(landed.seen.signs + landed.seen.leafs, 0);
  assert.equal(cmds(h, "e2ee_text_seat_list_verify").length, 1);
  assert.equal(h.store.size, 0);

  _resetOwnerFlowsForTest();
  const other = genesis({ version: 3, body: "someone-else", signature: "X" });
  const h2 = harness({
    routes: listRoutes(other, other, [res(200)]),
    invoke: seatNative(recV3),
  });
  h2.store.set(key, stored);
  const gone = recoveryPlan(h2);
  await assert.rejects(recoverOwnership(h2.ops, h2.port, CH, gone.plan), {
    reason: "publish_refused",
  });
  assert.equal(puts(h2).length, 0);
  assert.equal(gone.seen.signs + gone.seen.leafs, 0);
  assert.equal(h2.store.size, 0);
});

test("FXR recovery: native's answer must be this device's list at the server version + 1, else nothing is stored, created or sent", async () => {
  const answers: [string, unknown, number][] = [
    ["version + 2", genesis({ version: 4, body: "b4", signature: "s4" }), 2],
    ["same version", genesis({ version: 2, body: "b2", signature: "s2" }), 2],
    ["another device", { ...recV3, signer_device_id: OTHER_DEV }, 2],
    ["another user", { ...recV3, signer_user_id: BOB }, 2],
    ["malformed", { ...recV3, signature: 7 }, 2],
    ["no answer", null, 2],
    ["unknown server version", recV3, Number.NaN],
  ];
  for (const [label, answer, serverVersion] of answers) {
    _resetOwnerFlowsForTest();
    const h = recoveryHarness([res(200)]);
    const { plan, seen } = recoveryPlan(h, {
      answer: () => answer,
      serverVersion,
    });
    await assert.rejects(
      recoverOwnership(h.ops, h.port, CH, plan),
      { reason: "publish_refused" },
      label,
    );
    assert.equal(seen.leafs, 0, label);
    assert.equal(puts(h).length, 0, label);
    assert.equal(h.store.size, 0, label);
  }
});

test("FXR recovery: another owner flow never PUTs a stored recovery list (no successor step there); it only resolves one already on the server", async () => {
  const key = publishStoreKey(ME, CH);
  const stored = JSON.stringify({
    v: 1,
    op: "seats",
    signed: recV3,
    recovery: true,
    answer: "unsent",
  });
  const h = recoveryHarness([res(200)]);
  h.store.set(key, stored);
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME, BOB], 5), {
    reason: "publish_in_flight",
  });
  assert.equal(puts(h).length, 0);
  assert.equal(h.store.get(key), stored, "kept for recoverOwnership");
  assert.equal(signArgs(h).length, 0);

  _resetOwnerFlowsForTest();
  const v4 = genesis({ version: 4, body: "body-v4", signature: "S4" });
  const h2 = harness({
    routes: listRoutes(recV3, v4, [res(200)]),
    invoke: { ...seatNative(recV3), e2ee_text_seat_list_sign: () => v4 },
  });
  h2.store.set(key, stored);
  await setSeats(h2.ops, h2.port, CH, [ME, BOB], 5);
  assert.equal(puts(h2).length, 1, "only its own list");
  assert.equal((puts(h2)[0].body as { body: string }).body, "body-v4");
  assert.equal(h2.store.size, 0);
});

test("FXR NIT: a resumed publish carries the caller's reason only when it is a plain seat publish, never an owner-devices or handover one", async () => {
  const key = publishStoreKey(ME, CH);
  const v4 = genesis({
    version: 4,
    body: "sloga-seat-list-v1\nv:1\nversion:4",
    signature: "S4V1",
  });
  const REASON = { "X-Audit-Log-Reason": "spam" };
  const cases: [string, SignedSeatList, SignedSeatList, object, boolean][] = [
    ["owner devices", heldV2, nextV2NewAuth, { ownerDevices: true }, false],
    ["handover", heldV1, nextV1, { handover: HANDOVER }, false],
    ["plain", heldV1, nextV1, {}, true],
  ];
  for (const [label, start, next, extra, carries] of cases) {
    _resetOwnerFlowsForTest();
    const h = harness({
      routes: listRoutes(start, next, [res(200)]),
      invoke: { ...seatNative(next), e2ee_text_seat_list_sign: () => v4 },
    });
    const entry = { v: 1, op: "seats", signed: next, answer: "sent" };
    h.store.set(key, JSON.stringify({ ...entry, ...extra }));
    await setSeats(h.ops, h.port, CH, [ME, BOB], 5, "spam");
    const p = puts(h);
    assert.equal(p.length, 2, label);
    assert.equal((p[0].body as { body: string }).body, next.body, label);
    assert.deepEqual(p[0].headers, carries ? REASON : undefined, label);
    assert.deepEqual(p[1].headers, REASON, `${label}: its own list`);
  }
});

// ---------------------------------------------------------------------------
// S2-W4 fix lane FX-J2 (re-review NEW-4): a stored recovery entry no PUT
// of which went out can be discarded (F3), so it never blocks this device's
// owner flows for good. Tests named "FXJ2 ..." are the targets of
// /home/mcp/pc-logs/s2/w4/ctl/FXJ2.
// ---------------------------------------------------------------------------

test("FXJ2 NEW-4: a recovery entry still unsent is offered for discard and discarded, signing and sending nothing, and the owner flows run again; one whose PUTs were all 429 or that may be on the server stays hidden and kept, and resumes the same bytes", async () => {
  const key = publishStoreKey(ME, CH);
  const entry = (answer: string) =>
    JSON.stringify({
      v: 1,
      op: "seats",
      signed: recV3,
      recovery: true,
      answer,
    });
  const v3 = genesis({ version: 3, body: "body-v3", signature: "S3" });

  // (a) Signed and stored, no PUT went out (the successor step failed).
  _resetOwnerFlowsForTest();
  const h = harness({
    routes: listRoutes(lostV2, v3, [res(200)]),
    invoke: seatNative(v3),
  });
  h.store.set(key, entry("unsent"));
  await assert.rejects(setSeats(h.ops, h.port, CH, [ME, BOB], 5), {
    reason: "publish_in_flight",
  });
  assert.deepEqual(pendingSeats(h.port, CH), {
    kind: "seats",
    reasonRequired: false,
    discardable: true,
  });
  assert.deepEqual(cancelPendingSeats(h.port, CH), { discarded: true });
  assert.equal(h.store.size, 0);
  assert.equal(signArgs(h).length, 0, "the discard signs nothing");
  assert.equal(puts(h).length, 0, "and sends nothing");
  assert.equal(pendingSeats(h.port, CH), null);
  await setSeats(h.ops, h.port, CH, [ME, BOB], 5);
  assert.equal(puts(h).length, 1, "the owner flows run again");
  assert.equal((puts(h)[0].body as { body: string }).body, "body-v3");

  // (b) Every PUT of it a 429 (planner ruling): maybe-accepted like a
  // 429-only plain publish. Hidden, kept, never discarded; the next
  // recovery re-sends the SAME bytes (no fresh signature for the version).
  // `sleepRejectsAfter` (here and in c): a loop that ignored the budget
  // ends as "aborted" (this test fails) instead of spinning.
  _resetOwnerFlowsForTest();
  const h2 = recoveryHarness([res(429)], 20);
  const first = recoveryPlan(h2, { retryBudget: 1 });
  await assert.rejects(recoverOwnership(h2.ops, h2.port, CH, first.plan));
  assert.equal(puts(h2).length, 2);
  const limited = h2.store.get(key);
  assert.equal(JSON.parse(limited ?? "null")?.answer, "refused");
  assert.equal(pendingSeats(h2.port, CH), null);
  assert.deepEqual(cancelPendingSeats(h2.port, CH), {
    discarded: false,
    why: "none",
  });
  assert.equal(h2.store.get(key), limited, "kept");
  _resetOwnerFlowsForTest();
  const h2b = recoveryHarness([res(200)]);
  h2b.store.set(key, limited ?? "");
  const again = recoveryPlan(h2b);
  await recoverOwnership(h2b.ops, h2b.port, CH, again.plan);
  assert.equal(again.seen.signs, 0, "no fresh signature");
  assert.deepEqual(puts(h2b)[0].body, puts(h2)[0].body, "SAME bytes");
  assert.equal(h2b.store.size, 0);

  // (c) A PUT that may have landed (503): hidden, kept for
  // `recoverOwnership`, never discarded.
  _resetOwnerFlowsForTest();
  const h3 = recoveryHarness([res(503)], 20);
  const third = recoveryPlan(h3, { retryBudget: 1 });
  await assert.rejects(recoverOwnership(h3.ops, h3.port, CH, third.plan));
  const kept = h3.store.get(key);
  assert.equal(JSON.parse(kept ?? "null")?.answer, "sent");
  assert.equal(pendingSeats(h3.port, CH), null);
  assert.deepEqual(cancelPendingSeats(h3.port, CH), {
    discarded: false,
    why: "none",
  });
  assert.equal(h3.store.get(key), kept);
  for (const answer of ["sent", "unknown"]) {
    h3.store.set(key, entry(answer));
    assert.equal(pendingSeats(h3.port, CH), null, answer);
    assert.equal(cancelPendingSeats(h3.port, CH).discarded, false, answer);
  }
});

// ---------------------------------------------------------------------------
// S2 live-leg fix lane FXO (FXL audit M1, second half): a recovery list the
// server refused for its reason header (`RemovalReasonRequired`, decided
// before any write) can never land, as no reason rides on a recovery; it no
// longer blocks the owner for good. Tests named "FXO ..." are the targets
// of /home/mcp/pc-logs/s2/w4/ctl/FXO.
// ---------------------------------------------------------------------------

/** A second recovery list over the same served version (a new decision). */
const recV3b = genesis({
  version: 3,
  body: "sloga-seat-list-v1\nv:1\nversion:3\nrecovery-again",
  signature: "S3REC2",
});

const putBodies = (h: Harness) =>
  puts(h).map((c) => (c.body as { body: string }).body);

test("FXO M1: a recovery refused for its reason header is offered for discard with no reason prompt; the discard signs and sends nothing, and the next Recover signs afresh and lands", async () => {
  const h = harness({
    routes: listRoutes(lostV2, recV3b, [res(400, REASON_REQUIRED), res(200)]),
    invoke: seatNative(recV3b),
  });
  const first = recoveryPlan(h, { answer: () => recV3 });
  await assert.rejects(recoverOwnership(h.ops, h.port, CH, first.plan), {
    source: "server",
    status: 400,
    type: "RemovalReasonRequired",
  });
  const refused = storedEntry(h);
  assert.equal(refused?.recovery, true);
  assert.equal(refused?.reasonRequired, true);
  assert.equal(refused?.answer, "refused", "its one PUT wrote nothing");
  assert.deepEqual(pendingSeats(h.port, CH), {
    kind: "seats",
    reasonRequired: false,
    discardable: true,
  });
  const before = traffic(h);
  assert.deepEqual(cancelPendingSeats(h.port, CH), { discarded: true });
  assert.equal(traffic(h), before, "the discard signs and sends nothing");
  assert.equal(h.store.size, 0);
  assert.equal(pendingSeats(h.port, CH), null);

  const again = recoveryPlan(h, { answer: () => recV3b });
  await recoverOwnership(h.ops, h.port, CH, again.plan);
  assert.equal(again.seen.signs, 1, "a new decision: the dialog again");
  assert.deepEqual(putBodies(h), [recV3.body, recV3b.body]);
  assert.equal(puts(h)[1].headers, undefined, "a recovery never has a reason");
  assert.equal(h.store.size, 0, "resolved");
});

test("FXO M1: the next Recover never re-sends a recovery list refused for its reason: it drops it, signs afresh behind the dialog and lands, in the same session and after a reload", async () => {
  const key = publishStoreKey(ME, CH);
  for (const [label, replies] of [
    ["reason", [res(400, REASON_REQUIRED)]],
    ["429 then reason", [res(429), res(400, REASON_REQUIRED)]],
  ] as [string, Reply[]][]) {
    _resetOwnerFlowsForTest();
    const h = recoveryHarness(replies, 20);
    await assert.rejects(
      recoverOwnership(h.ops, h.port, CH, recoveryPlan(h).plan),
      { type: "RemovalReasonRequired" },
      label,
    );
    const refused = h.store.get(key);
    assert.equal(JSON.parse(refused ?? "null")?.answer, "refused", label);
    for (const reload of [false, true]) {
      if (reload) _resetOwnerFlowsForTest();
      const h2 = harness({
        routes: listRoutes(lostV2, recV3b, [res(200)]),
        invoke: seatNative(recV3b),
      });
      h2.store.set(key, refused ?? "");
      const again = recoveryPlan(h2, { answer: () => recV3b });
      await recoverOwnership(h2.ops, h2.port, CH, again.plan);
      const at = `${label}, reload ${reload}`;
      assert.equal(again.seen.signs, 1, `${at}: signed afresh`);
      assert.deepEqual(putBodies(h2), [recV3b.body], `${at}: never re-sent`);
      assert.equal(h2.store.size, 0, `${at}: resolved`);
    }
  }
});

test("FXO M1 safety: a recovery list that may be on the server (a PUT without an answer before the reason refusal) or whose PUTs were all 429 is never discarded or dropped, and an unsent one is never dropped: the next Recover re-sends the SAME bytes", async () => {
  const key = publishStoreKey(ME, CH);
  const h = recoveryHarness(["transport", res(400, REASON_REQUIRED)]);
  await assert.rejects(
    recoverOwnership(h.ops, h.port, CH, recoveryPlan(h).plan),
    { type: "RemovalReasonRequired" },
  );
  assert.equal(puts(h).length, 2);
  const maybe = storedEntry(h);
  assert.equal(maybe?.answer, "sent", "one maybe-accepted attempt (F3)");
  assert.equal(maybe?.reasonRequired, true);
  const entry = { v: 1, op: "seats", signed: recV3, recovery: true };
  const cases: [string, string][] = [
    ["sent, then the reason refusal", JSON.stringify(maybe)],
    ["every PUT 429", JSON.stringify({ ...entry, answer: "refused" })],
    [
      "reason, no answer recorded",
      JSON.stringify({ ...entry, reasonRequired: true }),
    ],
    [
      "reason, unknown answer",
      JSON.stringify({ ...entry, reasonRequired: true, answer: "x" }),
    ],
  ];
  for (const [label, raw] of cases) {
    _resetOwnerFlowsForTest();
    const h2 = recoveryHarness([res(200)]);
    h2.store.set(key, raw);
    assert.equal(pendingSeats(h2.port, CH), null, label);
    assert.deepEqual(
      cancelPendingSeats(h2.port, CH),
      { discarded: false, why: "none" },
      label,
    );
    assert.equal(h2.store.get(key), raw, `${label}: kept`);
    const again = recoveryPlan(h2, { answer: () => recV3b });
    await recoverOwnership(h2.ops, h2.port, CH, again.plan);
    assert.equal(again.seen.signs, 0, `${label}: no fresh signature`);
    assert.deepEqual(putBodies(h2), [recV3.body], `${label}: SAME bytes`);
    assert.equal(h2.store.size, 0, `${label}: resolved`);
  }

  // Unsent (no PUT went out): F3 may discard it, but Recover sends the
  // bytes already signed (4.9) and never drops them.
  _resetOwnerFlowsForTest();
  const h3 = recoveryHarness([res(200)]);
  h3.store.set(key, JSON.stringify({ ...entry, answer: "unsent" }));
  const resumed = recoveryPlan(h3, { answer: () => recV3b });
  await recoverOwnership(h3.ops, h3.port, CH, resumed.plan);
  assert.equal(resumed.seen.signs, 0, "unsent: no fresh signature");
  assert.deepEqual(putBodies(h3), [recV3.body], "unsent: SAME bytes");
  assert.equal(h3.store.size, 0, "unsent: resolved");
});

// ---------------------------------------------------------------------------
// S4 (W4 L2o): protect with history, the history setting, the wipe
// (design 4.9 "S4"; R-W4-9 / 10 / 11). Fake ports only; the server answers
// are the shapes of backend 2efca34c.
// ---------------------------------------------------------------------------

const MSG1 = "01JA0000000000000000000001";
const MSG2 = "01JA0000000000000000000002";
const MSG3 = "01JA0000000000000000000003";
const MSG4 = "01JA0000000000000000000004";
const MSG5 = "01JA0000000000000000000005";
const MSG6 = "01JA0000000000000000000006";
const MSG_PATH = `GET /channels/${CH}/messages?limit=1&sort=Latest`;
const PROTECT_PUT = `PUT /channels/${CH}/protect`;
const SEATS_GET = `GET /channels/${CH}/seats`;
const SEATS_PUT = `PUT /channels/${CH}/seats`;
const CHANNEL_GET = `GET /channels/${CH}`;
const WIPE_POST = `POST /channels/${CH}/history_wipe`;
const SIGN = "e2ee_text_seat_list_sign";
const VERIFY = "e2ee_text_seat_list_verify";
const MOVED = res(409, { type: "ProtectHistoryMoved" });

/** A v2 list body with native's line order (formats.rs at b688f121). */
const v2Body = (
  o: {
    version?: number;
    seats?: string[];
    history?: string;
    boundary?: string;
    pre?: string;
  } = {},
) =>
  [
    "sloga-seat-list-v2",
    "v:2",
    `channel_id:${CH}`,
    `version:${o.version ?? 1}`,
    "device_cap:5",
    "issued_at:1700000000000",
    `signer_user_id:${ME}`,
    `signer_device_id:${MY_DEV}`,
    `seats:${(o.seats ?? [ME]).join(",")}`,
    "authority:",
    `history:${o.history ?? "hidden"}`,
    `history_boundary:${o.boundary ?? ""}`,
    `pre_history:${o.pre ?? "kept"}`,
    "group_salt:00",
  ].join("\n");

const lineOf = (body: string, key: string) =>
  body
    .split("\n")
    .find((l) => l.startsWith(`${key}:`))
    ?.slice(key.length + 1);

/** What native would sign for these arguments (a later list keeps the held lines). */
function signedFor(a: Record<string, unknown>): SignedSeatList {
  const held = a.serverList as { version: number; body: string } | null;
  const version = held === null ? 1 : held.version + 1;
  const keep = (key: string) =>
    held === null ? undefined : lineOf(held.body, key);
  const history = (a.history as string | null) ?? keep("history");
  const boundary =
    (a.historyBoundary as string | null) ?? keep("history_boundary");
  const pre = (a.preHistory as string | null) ?? keep("pre_history");
  return genesis({
    version,
    body: v2Body({
      version,
      seats: a.seats as string[],
      history,
      boundary,
      pre,
    }),
    signature: `SIG-${version}-${boundary ?? ""}-${history ?? ""}-${pre ?? ""}`,
  });
}

/** Native fakes: `sign` may answer first (undefined = the default list). */
const historyNative = (
  sign?: (a: Record<string, unknown>, n: number) => unknown,
) => {
  let n = 0;
  return {
    [SIGN]: (a: Record<string, unknown>) => {
      const own = sign?.(a, n++);
      return own === undefined ? signedFor(a) : own;
    },
    [VERIFY]: (a: Record<string, unknown>) => {
      const body = (a.list as { body: string }).body;
      return verdict(
        (lineOf(body, "seats") ?? ME).split(","),
        Number(lineOf(body, "version") ?? 1),
      );
    },
    e2ee_text_state: () => nativeState([{ user_id: ME, device_id: MY_DEV }]),
  };
};

/** `{ land: r }`: the request's list becomes the server's, then `r` is answered. */
type Landing = Reply | { land: Reply };
const LAND: Landing = { land: res(200) };

/**
 * A server that holds one list. The last entry of each queue repeats.
 * `newest`: the answers of the newest-message read (null = no message).
 */
function historyServer(
  o: {
    list?: SignedSeatList | null;
    newest?: (string | null)[];
    protectPuts?: Landing[];
    seatPuts?: Landing[];
    wipePosts?: Landing[];
    /** The channel's open group, at epoch 3. */
    group?: string;
  } = {},
) {
  const s = { list: o.list ?? null };
  const take = <T>(q: T[]): T => (q.length > 1 ? q.shift()! : q[0]);
  const newest = [...(o.newest ?? [MSG1])];
  const protectPuts = [...(o.protectPuts ?? [LAND])];
  const seatPuts = [...(o.seatPuts ?? [LAND])];
  const wipePosts = [...(o.wipePosts ?? [LAND])];
  const hold = (sent: unknown, version: number) => {
    const l = sent as { body: string; signature: string };
    s.list = genesis({ version, body: l.body, signature: l.signature });
  };
  const answer = (r: Landing, land: () => void): Reply => {
    if (typeof r === "object" && "land" in r) {
      land();
      return r.land;
    }
    return r;
  };
  const routes: Record<string, (c: Call) => Reply> = {
    [MSG_PATH]: () => {
      const id = take(newest);
      return res(200, id === null ? [] : [{ _id: id, channel: CH }]);
    },
    [CHANNEL_GET]: () => res(200, { _id: CH, protected: s.list !== null }),
    [SEATS_GET]: () =>
      res(
        200,
        seatsBody(
          s.list === null ? null : listOf(s.list),
          o.group === undefined ? null : 3,
          o.group ?? null,
        ),
      ),
    [PROTECT_PUT]: (c) =>
      answer(take(protectPuts), () =>
        hold((c.body as { seat_list: unknown }).seat_list, 1),
      ),
    [SEATS_PUT]: (c) =>
      answer(take(seatPuts), () => hold(c.body, (s.list?.version ?? 0) + 1)),
    [WIPE_POST]: (c) =>
      answer(take(wipePosts), () => hold(c.body, (s.list?.version ?? 0) + 1)),
  };
  return { routes, state: s };
}

const historyHarness = (
  server: ReturnType<typeof historyServer>,
  over: {
    sign?: (a: Record<string, unknown>, n: number) => unknown;
    sleepRejectsAfter?: number;
    historySetting?: boolean;
    formatsV2?: boolean;
  } = {},
) =>
  harness({
    routes: server.routes,
    invoke: historyNative(over.sign),
    sleepRejectsAfter: over.sleepRejectsAfter,
    formatsV2: over.formatsV2 ?? true,
    historySetting: over.historySetting ?? true,
  });

/** The server's list now, read where an earlier assert narrowed it. */
const historyServerList = (
  server: ReturnType<typeof historyServer>,
): SignedSeatList | null => server.state.list;

const KEPT = { withHistory: true, wipe: false };
const WIPED = { withHistory: true, wipe: true };
const posts = (h: Harness) => h.calls.filter((c) => c.method === "POST");
const count = (h: Harness, entry: string) =>
  h.trace.filter((t) => t === entry).length;
const wireOf = (s: SignedSeatList) => ({
  body: s.body,
  signature: s.signature,
  signer_device_id: s.signer_device_id,
});
/** The genesis `signedFor` answers for a boundary. */
const boundaryGenesis = (boundary: string, pre = "kept") =>
  signedFor({
    serverList: null,
    seats: [ME],
    history: null,
    historyBoundary: boundary,
    preHistory: pre,
  });
const storedNow = (h: Harness) => {
  const raw = h.store.get(publishStoreKey(ME, CH));
  return raw === undefined ? null : JSON.parse(raw);
};
const createdGroups = (h: Harness) =>
  h.opsLog.filter((o) => o[0] === "createGroup").length;
const verifiedBody = (h: Harness, i = 0) =>
  (cmds(h, VERIFY)[i].args.list as { body: string }).body;

test("S4 protect: without opts or with withHistory false the S2 requests, sign arguments and stored entry are unchanged", async () => {
  for (const opts of [undefined, { withHistory: false, wipe: false }]) {
    _resetOwnerFlowsForTest();
    const g = genesis();
    const h = harness({
      routes: protectRoutes(g, [res(200)]),
      invoke: { [SIGN]: () => g, [VERIFY]: () => verdict([ME, BOB]) },
      formatsV2: true,
      historySetting: true,
    });
    if (opts === undefined) await protect(h.ops, h.port, CH, [BOB], 5);
    else await protect(h.ops, h.port, CH, [BOB], 5, opts);
    assert.deepEqual(h.trace, [
      SEATS_GET,
      SIGN,
      PROTECT_PUT,
      CHANNEL_GET,
      SEATS_GET,
      VERIFY,
    ]);
    const [a] = signArgs(h);
    assert.deepEqual(a, {
      channelId: CH,
      userId: ME,
      seats: [ME, BOB],
      deviceCap: 5,
      serverList: null,
      format: 2,
      authority: null,
      recovery: false,
      history: null,
      historyBoundary: null,
      preHistory: null,
      wipeCount: null,
      channelName: "secret",
      displayNames: [
        { user_id: ME, name: ME },
        { user_id: BOB, name: BOB },
      ],
    });
    assert.deepEqual(Object.keys(a), [
      "channelId",
      "userId",
      "seats",
      "deviceCap",
      "serverList",
      "format",
      "authority",
      "recovery",
      "history",
      "historyBoundary",
      "preHistory",
      "wipeCount",
      "channelName",
      "displayNames",
    ]);
    assert.deepEqual(puts(h)[0].body, { seat_list: wireOf(g) });
    assert.deepEqual(JSON.parse(h.storeAtPut[0]!), {
      v: 1,
      op: "protect",
      signed: g,
    });
  }
});

test("S4 sign sites: setSeats, signOwnerDevices and moveOwnerKey always send the four history arguments as null", async () => {
  const none = {
    history: null,
    historyBoundary: null,
    preHistory: null,
    wipeCount: null,
  };
  const pick = (a: Record<string, unknown>) => ({
    history: a.history,
    historyBoundary: a.historyBoundary,
    preHistory: a.preHistory,
    wipeCount: a.wipeCount,
  });
  const seats = harness({
    routes: listRoutes(heldV1, nextV2, [res(200)]),
    invoke: seatNative(nextV2),
    historySetting: true,
  });
  await setSeats(seats.ops, seats.port, CH, [ME, BOB], 5);
  assert.deepEqual(pick(signArgs(seats)[0]), none, "setSeats");

  _resetOwnerFlowsForTest();
  const devices = harness({
    routes: listRoutes(heldV2, nextV2NewAuth, [res(200)]),
    invoke: seatNative(nextV2NewAuth),
    historySetting: true,
  });
  await signOwnerDevices(devices.ops, devices.port, CH, [MY_DEV]);
  assert.deepEqual(pick(signArgs(devices)[0]), none, "signOwnerDevices");

  _resetOwnerFlowsForTest();
  const move = moveHarness();
  await moveOwnerKey(move.ops, move.port, CH, OTHER_DEV);
  assert.deepEqual(pick(signArgs(move)[0]), none, "moveOwnerKey");
});

test("S4 protect with history: an owner-only v2 genesis over the newest message, stored before the PUT, lands first try, then the members through setSeats", async () => {
  const server = historyServer();
  const h = historyHarness(server);
  await protect(h.ops, h.port, CH, [BOB], 5, KEPT);

  const g = boundaryGenesis(MSG1);
  assert.deepEqual(h.trace.slice(0, 7), [
    SEATS_GET,
    MSG_PATH,
    SIGN,
    PROTECT_PUT,
    CHANNEL_GET,
    SEATS_GET,
    VERIFY,
  ]);
  const [first, second] = signArgs(h);
  assert.deepEqual(first, {
    channelId: CH,
    userId: ME,
    seats: [ME],
    deviceCap: 5,
    serverList: null,
    format: 2,
    authority: null,
    recovery: false,
    history: null,
    historyBoundary: MSG1,
    preHistory: "kept",
    wipeCount: null,
    channelName: "secret",
    displayNames: [{ user_id: ME, name: ME }],
  });
  assert.deepEqual(JSON.parse(h.storeAtPut[0]!), {
    v: 2,
    op: "protect",
    geneses: [g],
    wipe: false,
  });
  assert.deepEqual(puts(h)[0].body, { seat_list: wireOf(g) });
  const [verify] = cmds(h, VERIFY);
  assert.deepEqual(verify.args.list, {
    body: g.body,
    signature: g.signature,
    signer_user_id: ME,
    signer_device_id: MY_DEV,
  });
  assert.deepEqual(
    h.opsLog.filter((o) => o[0] === "createGroup"),
    [["createGroup", CH, null]],
  );

  // The picked member: the ordinary seat flow over the landed genesis.
  assert.deepEqual(h.trace.slice(7), [
    SEATS_GET,
    VERIFY,
    SIGN,
    SEATS_PUT,
    SEATS_GET,
    VERIFY,
    "e2ee_text_state",
  ]);
  assert.deepEqual(second.seats, [ME, BOB]);
  assert.deepEqual(second.serverList, { version: 1, body: g.body });
  assert.deepEqual(
    [second.history, second.historyBoundary, second.preHistory],
    [null, null, null],
    "the member list says nothing about history",
  );
  assert.equal(server.state.list?.version, 2);
  assert.equal(h.store.size, 0);
});

test("S4 protect with history: no picked member means no second list", async () => {
  const h = historyHarness(historyServer());
  await protect(h.ops, h.port, CH, [ME], 5, KEPT);
  assert.equal(count(h, SIGN), 1);
  assert.equal(count(h, SEATS_PUT), 0);
});

test("S4 protect with history: ProtectHistoryMoved twice, then it lands: three stored geneses with rising boundaries, the landed one verified", async () => {
  const server = historyServer({
    newest: [MSG1, MSG2, MSG3],
    protectPuts: [MOVED, MOVED, LAND],
  });
  const h = historyHarness(server);
  await protect(h.ops, h.port, CH, [], 5, KEPT);

  assert.deepEqual(h.trace, [
    SEATS_GET,
    MSG_PATH,
    SIGN,
    PROTECT_PUT,
    MSG_PATH,
    SIGN,
    PROTECT_PUT,
    MSG_PATH,
    SIGN,
    PROTECT_PUT,
    CHANNEL_GET,
    SEATS_GET,
    VERIFY,
  ]);
  const all = [MSG1, MSG2, MSG3].map((b) => boundaryGenesis(b));
  assert.deepEqual(
    signArgs(h).map((a) => a.historyBoundary),
    [MSG1, MSG2, MSG3],
  );
  h.storeAtPut.forEach((raw, i) => {
    assert.deepEqual(
      JSON.parse(raw!),
      { v: 2, op: "protect", geneses: all.slice(0, i + 1), wipe: false },
      `the entry at PUT ${i + 1} holds every genesis signed so far`,
    );
  });
  assert.deepEqual(
    puts(h).map((p) => p.body),
    all.map((g) => ({ seat_list: wireOf(g) })),
  );
  assert.equal(verifiedBody(h), all[2].body);
  assert.equal(h.sleeps.length, 0, "a moved boundary is not a backoff");
  assert.equal(h.store.size, 0);
});

test("S4 protect with history: five ProtectHistoryMoved in a row is protect_busy after a read-back, with five geneses and no sixth", async () => {
  const server = historyServer({
    newest: [MSG1, MSG2, MSG3, MSG4, MSG5, MSG6],
    protectPuts: [MOVED],
  });
  const h = historyHarness(server);
  await assert.rejects(protect(h.ops, h.port, CH, [BOB], 5, KEPT), {
    source: "client",
    reason: "protect_busy",
  });
  assert.equal(count(h, SIGN), 5);
  assert.equal(count(h, PROTECT_PUT), 5);
  assert.equal(count(h, MSG_PATH), 5, "no sixth boundary is read");
  assert.deepEqual(
    h.trace.slice(-3),
    [PROTECT_PUT, CHANNEL_GET, SEATS_GET],
    "read back before the entry is dropped",
  );
  assert.equal(JSON.parse(h.storeAtPut[4]!).geneses.length, 5);
  assert.equal(count(h, VERIFY), 0);
  assert.equal(count(h, SEATS_PUT), 0, "no member list without a genesis");
  assert.equal(h.store.size, 0);
});

test("S4 protect with history: a boundary that did not move up stops at once, and an earlier genesis found on the server is finished instead", async () => {
  const stuck = historyHarness(
    historyServer({ newest: [MSG1, MSG1], protectPuts: [MOVED] }),
  );
  await assert.rejects(protect(stuck.ops, stuck.port, CH, [], 5, KEPT), {
    source: "client",
    reason: "protect_busy",
  });
  assert.equal(count(stuck, SIGN), 1, "the same boundary is never re-signed");
  assert.equal(stuck.store.size, 0);

  // The first genesis landed although the server answered "moved".
  _resetOwnerFlowsForTest();
  const server = historyServer({
    newest: [MSG1, MSG1],
    protectPuts: [{ land: MOVED }],
  });
  const h = historyHarness(server);
  await protect(h.ops, h.port, CH, [], 5, KEPT);
  assert.equal(verifiedBody(h), boundaryGenesis(MSG1).body);
  assert.equal(createdGroups(h), 1);
  assert.equal(h.store.size, 0);
});

test("S4 protect with history: a lost answer reads back; the second genesis is there, so it has landed and nothing is signed or sent again", async () => {
  const server = historyServer({
    newest: [MSG1, MSG2],
    protectPuts: [MOVED, { land: "transport" }],
  });
  const h = historyHarness(server);
  await protect(h.ops, h.port, CH, [], 5, KEPT);
  assert.deepEqual(h.trace, [
    SEATS_GET,
    MSG_PATH,
    SIGN,
    PROTECT_PUT,
    MSG_PATH,
    SIGN,
    PROTECT_PUT,
    CHANNEL_GET,
    SEATS_GET,
    VERIFY,
  ]);
  assert.equal(verifiedBody(h), boundaryGenesis(MSG2).body);
  assert.deepEqual(h.sleeps, [250]);
  assert.equal(h.store.size, 0);
});

test("S4 protect with history: a lost answer or a 5xx that did not land re-sends the SAME bytes, a 429 without a read-back", async () => {
  const server = historyServer({
    protectPuts: ["transport", res(503), res(429, null, 700), LAND],
  });
  const h = historyHarness(server);
  await protect(h.ops, h.port, CH, [], 5, KEPT);
  const p = puts(h);
  assert.equal(p.length, 4);
  assert.ok(
    p.every((c) => JSON.stringify(c.body) === JSON.stringify(p[0].body)),
  );
  assert.equal(count(h, SIGN), 1, "never re-signed");
  assert.equal(count(h, MSG_PATH), 1, "the boundary is not read again");
  assert.deepEqual(h.trace.slice(3, 12), [
    PROTECT_PUT,
    CHANNEL_GET,
    SEATS_GET,
    PROTECT_PUT,
    CHANNEL_GET,
    SEATS_GET,
    PROTECT_PUT,
    PROTECT_PUT,
    CHANNEL_GET,
  ]);
  assert.deepEqual(h.sleeps, [250, 500, 700]);
});

test("S4 protect with history: a declined dialog writes no entry and sends no request that changes anything", async () => {
  const h = historyHarness(historyServer(), {
    sign: () => {
      throw { type: "declined" };
    },
  });
  await assert.rejects(protect(h.ops, h.port, CH, [BOB], 5, WIPED), {
    source: "native",
    error: { type: "declined" },
  });
  assert.deepEqual(h.trace, [SEATS_GET, MSG_PATH, SIGN]);
  assert.equal(h.storeWrites, 0, "nothing was ever stored");
  assert.equal(h.store.size, 0);
});

test("S4 protect with history: a restart mid-protect resumes from the stored entry without signing", async () => {
  const g1 = boundaryGenesis(MSG1);
  const g2 = boundaryGenesis(MSG2);
  const entry = JSON.stringify({
    v: 2,
    op: "protect",
    geneses: [g1, g2],
    wipe: false,
  });

  // The EARLIER genesis is what the server holds: landed, verified.
  const landed = historyHarness(historyServer({ list: g1 }));
  landed.store.set(publishStoreKey(ME, CH), entry);
  await protect(landed.ops, landed.port, CH, [], 5);
  assert.deepEqual(landed.trace, [CHANNEL_GET, SEATS_GET, VERIFY]);
  assert.equal(verifiedBody(landed), g1.body);
  assert.equal(createdGroups(landed), 1);
  assert.equal(landed.store.size, 0);

  // Nothing landed: the newest genesis is re-sent with the SAME bytes.
  _resetOwnerFlowsForTest();
  const resent = historyHarness(historyServer());
  resent.store.set(publishStoreKey(ME, CH), entry);
  await protect(resent.ops, resent.port, CH, [], 5);
  assert.deepEqual(resent.trace, [
    CHANNEL_GET,
    SEATS_GET,
    PROTECT_PUT,
    CHANNEL_GET,
    SEATS_GET,
    VERIFY,
  ]);
  assert.deepEqual(puts(resent)[0].body, { seat_list: wireOf(g2) });
  assert.equal(count(resent, SIGN), 0);
  assert.equal(resent.store.size, 0);

  // A list that is none of the stored geneses: refused, the entry dropped.
  _resetOwnerFlowsForTest();
  const foreign = historyHarness(
    historyServer({ list: boundaryGenesis(MSG3) }),
  );
  foreign.store.set(publishStoreKey(ME, CH), entry);
  await assert.rejects(protect(foreign.ops, foreign.port, CH, [], 5), {
    source: "client",
    reason: "protect_failed",
  });
  assert.equal(count(foreign, VERIFY), 0);
  assert.equal(foreign.store.size, 0);
});

test("S4 protect with history: a resumed owner-only genesis still gets the picked members", async () => {
  const g1 = boundaryGenesis(MSG1);
  const h = historyHarness(historyServer({ list: g1 }));
  h.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 2, op: "protect", geneses: [g1], wipe: false }),
  );
  await protect(h.ops, h.port, CH, [BOB], 5);
  assert.equal(count(h, SIGN), 1, "only the member list is signed");
  assert.deepEqual(signArgs(h)[0].seats, [ME, BOB]);
  assert.equal(count(h, SEATS_PUT), 1);
});

test("S4 wipe: wipe_history rides only on a genesis signed wiped for a caller that asked for the wipe", async () => {
  const kept = historyHarness(historyServer());
  await protect(kept.ops, kept.port, CH, [], 5, KEPT);
  assert.equal(signArgs(kept)[0].preHistory, "kept");
  assert.deepEqual(Object.keys(puts(kept)[0].body as object), ["seat_list"]);

  _resetOwnerFlowsForTest();
  const wiped = historyHarness(
    historyServer({ newest: [MSG1, MSG2], protectPuts: [MOVED, LAND] }),
  );
  await protect(wiped.ops, wiped.port, CH, [], 5, WIPED);
  assert.deepEqual(
    signArgs(wiped).map((a) => [a.preHistory, a.wipeCount]),
    [
      ["wiped", null],
      ["wiped", null],
    ],
  );
  assert.deepEqual(
    puts(wiped).map((p) => p.body),
    [MSG1, MSG2].map((b) => ({
      seat_list: wireOf(boundaryGenesis(b, "wiped")),
      wipe_history: true,
    })),
  );
  assert.equal(JSON.parse(wiped.storeAtPut[0]!).wipe, true);

  // Native answers a list that is not the one asked for: never published.
  for (const [opts, answered] of [
    [WIPED, "kept"],
    [KEPT, "wiped"],
  ] as const) {
    _resetOwnerFlowsForTest();
    const h = historyHarness(historyServer(), {
      sign: () => boundaryGenesis(MSG1, answered),
    });
    await assert.rejects(protect(h.ops, h.port, CH, [], 5, opts), {
      source: "client",
      reason: "protect_failed",
    });
    assert.equal(count(h, PROTECT_PUT), 0, `${answered} answered`);
    assert.equal(h.storeWrites, 0);
  }
});

test("S4 wipe: a stored protect signed with a wipe is never re-sent by a later call, and an S2 entry is replayed without wipe_history", async () => {
  const w1 = boundaryGenesis(MSG1, "wiped");
  const entry = JSON.stringify({
    v: 2,
    op: "protect",
    geneses: [w1],
    wipe: true,
  });
  // Another flow: the entry is read back, dropped, and nothing is sent.
  const other = historyHarness(historyServer());
  other.store.set(publishStoreKey(ME, CH), entry);
  await assert.rejects(setSeats(other.ops, other.port, CH, [ME], 5), {
    source: "client",
    reason: "not_protected",
  });
  assert.equal(count(other, PROTECT_PUT), 0);
  assert.equal(other.store.size, 0);

  // The same protect again: a fresh genesis behind a fresh dialog.
  _resetOwnerFlowsForTest();
  const again = historyHarness(historyServer({ newest: [MSG2] }));
  again.store.set(publishStoreKey(ME, CH), entry);
  await protect(again.ops, again.port, CH, [], 5, WIPED);
  assert.equal(count(again, SIGN), 1);
  assert.deepEqual(
    puts(again).map((p) => p.body),
    [
      {
        seat_list: wireOf(boundaryGenesis(MSG2, "wiped")),
        wipe_history: true,
      },
    ],
    "the stored bytes never went out",
  );

  // It landed before the restart: finished like any landed genesis.
  _resetOwnerFlowsForTest();
  const landed = historyHarness(historyServer({ list: w1 }));
  landed.store.set(publishStoreKey(ME, CH), entry);
  await protect(landed.ops, landed.port, CH, [], 5);
  assert.deepEqual(landed.trace, [CHANNEL_GET, SEATS_GET, VERIFY]);

  // A journal that says "no wipe" over bytes signed wiped is not trusted.
  _resetOwnerFlowsForTest();
  const lying = historyHarness(historyServer());
  lying.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 2, op: "protect", geneses: [w1], wipe: false }),
  );
  await assert.rejects(setSeats(lying.ops, lying.port, CH, [ME], 5), {
    reason: "not_protected",
  });
  assert.equal(count(lying, PROTECT_PUT), 0);

  // The S2 entry: the same bytes, the S2 body, whatever this call asks.
  // The wipe this call asked for was not done, and the caller is told
  // (audit B7).
  _resetOwnerFlowsForTest();
  const g = genesis();
  const v1 = harness({
    routes: protectRoutes(g, [res(200)]),
    invoke: { [VERIFY]: () => verdict([ME]) },
    formatsV2: true,
    historySetting: true,
  });
  v1.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 1, op: "protect", signed: g }),
  );
  await assert.rejects(protect(v1.ops, v1.port, CH, [], 5, WIPED), {
    source: "client",
    reason: "wipe_not_done",
  });
  assert.deepEqual(puts(v1)[0].body, { seat_list: wireOf(g) });
  assert.equal(count(v1, SIGN), 0);
});

test("S4 protect with history: a channel without messages is protected the S2 way, with no boundary and no wipe", async () => {
  const server = historyServer({ newest: [null] });
  const h = historyHarness(server);
  await protect(h.ops, h.port, CH, [BOB], 5, WIPED);
  assert.deepEqual(h.trace, [
    SEATS_GET,
    MSG_PATH,
    SIGN,
    PROTECT_PUT,
    CHANNEL_GET,
    SEATS_GET,
    VERIFY,
  ]);
  const [a] = signArgs(h);
  assert.deepEqual(a.seats, [ME, BOB], "every picked member, as in S2");
  assert.deepEqual(
    [a.history, a.historyBoundary, a.preHistory, a.wipeCount],
    [null, null, null, null],
  );
  assert.deepEqual(Object.keys(puts(h)[0].body as object), ["seat_list"]);
  assert.equal(JSON.parse(h.storeAtPut[0]!).v, 1);
  assert.ok(
    h.logs.some(([level, msg]) => level === "info" && /no message/.test(msg)),
    "the fallback is logged",
  );
});

test("S4 protect with history R-W4-35: when seating the members fails, a declined dialog included, the channel stays protected with the owner alone and the flow rejects protected_members_pending", async () => {
  const pending = { source: "client", reason: "protected_members_pending" };
  // The growth dialog of the member list is declined.
  const server = historyServer();
  const h = historyHarness(server, {
    sign: (_a, n) => {
      if (n === 1) throw { type: "declined" };
      return undefined;
    },
  });
  await assert.rejects(protect(h.ops, h.port, CH, [BOB], 5, KEPT), pending);
  assert.equal(server.state.list?.body, boundaryGenesis(MSG1).body);
  assert.equal(createdGroups(h), 1);
  assert.equal(count(h, SEATS_PUT), 0);
  assert.equal(h.store.size, 0, "nothing left to resume, nothing rolled back");
  // RB2: "the owner alone" is read from the server after the failed step,
  // with one request.
  assert.deepEqual(h.trace.slice(h.trace.lastIndexOf(SIGN)), [SIGN, SEATS_GET]);
  // The cause is logged by its tag only.
  const at = h.logs.findIndex(([, msg]) => /members not added/.test(msg));
  assert.deepEqual(h.logs[at], [
    "warn",
    "[protected] protected, members not added",
  ]);
  assert.deepEqual(h.logData[at], {
    channelId: CH,
    source: "native",
    tag: "declined",
  });

  // The server refuses the member list.
  _resetOwnerFlowsForTest();
  const refusing = historyServer({
    seatPuts: [res(403, { type: "MissingPermission" })],
  });
  const r = historyHarness(refusing);
  await assert.rejects(protect(r.ops, r.port, CH, [BOB], 5, KEPT), pending);
  assert.equal(refusing.state.list?.body, boundaryGenesis(MSG1).body);
  assert.equal(count(r, SEATS_PUT), 1);

  // A resumed owner-only genesis whose member step fails: the same.
  _resetOwnerFlowsForTest();
  const g1 = boundaryGenesis(MSG1);
  const resumed = historyHarness(historyServer({ list: g1 }), {
    sign: () => {
      throw { type: "declined" };
    },
  });
  resumed.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 2, op: "protect", geneses: [g1], wipe: false }),
  );
  await assert.rejects(
    protect(resumed.ops, resumed.port, CH, [BOB], 5),
    pending,
  );

  // A protect that did NOT land keeps its own failure: the genesis dialog
  // declined is still native's `declined`, never "members pending".
  _resetOwnerFlowsForTest();
  const never = historyHarness(historyServer(), {
    sign: () => {
      throw { type: "declined" };
    },
  });
  await assert.rejects(protect(never.ops, never.port, CH, [BOB], 5, KEPT), {
    source: "native",
    error: { type: "declined" },
  });
  // And with no member picked there is no member step to fail.
  _resetOwnerFlowsForTest();
  const alone = historyHarness(historyServer());
  await protect(alone.ops, alone.port, CH, [], 5, KEPT);
});

test("S4 protect RB2: a member step that rejects after its list landed, or whose seats cannot be read afterwards, rejects protected_members_unconfirmed and never says the owner is alone", async () => {
  const unconfirmed = {
    source: "client",
    reason: "protected_members_unconfirmed",
  };
  // The member list lands, then its read-back does not verify: the step
  // rejects with the members on the server's list.
  const landedServer = historyServer();
  const landed = harness({
    routes: landedServer.routes,
    invoke: {
      ...historyNative(),
      [VERIFY]: (a: Record<string, unknown>) => {
        const body = (a.list as { body: string }).body;
        const seats = (lineOf(body, "seats") ?? ME).split(",");
        if (seats.length > 1) {
          throw { type: "seat_list_invalid", channel_id: CH, reason: "test" };
        }
        return verdict(seats, Number(lineOf(body, "version") ?? 1));
      },
    },
    formatsV2: true,
    historySetting: true,
  });
  await assert.rejects(
    protect(landed.ops, landed.port, CH, [BOB], 5, KEPT),
    unconfirmed,
  );
  assert.equal(count(landed, SEATS_PUT), 1);
  assert.equal(
    lineOf(landedServer.state.list!.body, "seats"),
    `${ME},${BOB}`,
    "the member list is on the server",
  );
  assert.equal(landed.trace[landed.trace.length - 1], SEATS_GET);
  assert.ok(
    landed.logs.some(([, msg]) => /members not added/.test(msg)),
    "the failed step is still logged",
  );

  // The member list is refused and the seats cannot be read afterwards:
  // one request, no retry, and nothing is claimed about who is seated.
  _resetOwnerFlowsForTest();
  const refusing = historyServer({
    seatPuts: [res(403, { type: "MissingPermission" })],
  });
  let down = false;
  const blind = harness({
    routes: {
      ...refusing.routes,
      [SEATS_PUT]: (c: Call) => {
        down = true;
        return refusing.routes[SEATS_PUT](c);
      },
      [SEATS_GET]: (c: Call) =>
        down ? "transport" : refusing.routes[SEATS_GET](c),
    },
    invoke: historyNative(),
    formatsV2: true,
    historySetting: true,
  });
  await assert.rejects(
    protect(blind.ops, blind.port, CH, [BOB], 5, KEPT),
    unconfirmed,
  );
  assert.deepEqual(
    blind.trace.slice(blind.trace.lastIndexOf(SEATS_PUT)),
    [SEATS_PUT, SEATS_GET],
    "one read, not retried",
  );
  assert.equal(blind.sleeps.length, 0);
  assert.equal(refusing.state.list?.body, boundaryGenesis(MSG1).body);

  // An answer that is not a seats snapshot reads the same way.
  _resetOwnerFlowsForTest();
  const odd = historyServer({
    seatPuts: [res(403, { type: "MissingPermission" })],
  });
  let refused = false;
  const unreadable = harness({
    routes: {
      ...odd.routes,
      [SEATS_PUT]: (c: Call) => {
        refused = true;
        return odd.routes[SEATS_PUT](c);
      },
      [SEATS_GET]: (c: Call) =>
        refused ? res(200, { list: "?" }) : odd.routes[SEATS_GET](c),
    },
    invoke: historyNative(),
    formatsV2: true,
    historySetting: true,
  });
  await assert.rejects(
    protect(unreadable.ops, unreadable.port, CH, [BOB], 5, KEPT),
    unconfirmed,
  );
});

test("S4 protect B7: a ticked wipe that was not performed rejects wipe_not_done after the member step; when that step failed too the rejection names both (RB3)", async () => {
  const missed = { source: "client", reason: "wipe_not_done" };
  const g1 = boundaryGenesis(MSG1);
  const keptEntry = JSON.stringify({
    v: 2,
    op: "protect",
    geneses: [g1],
    wipe: false,
  });

  // A stored KEPT genesis that had landed: finished, and the wipe this call
  // ticked is reported as not done. Nothing is signed, no body asks a wipe.
  const landed = historyHarness(historyServer({ list: g1 }));
  landed.store.set(publishStoreKey(ME, CH), keptEntry);
  await assert.rejects(
    protect(landed.ops, landed.port, CH, [], 5, WIPED),
    missed,
  );
  assert.equal(count(landed, SIGN), 0);
  assert.equal(puts(landed).length + posts(landed).length, 0);
  assert.equal(landed.store.size, 0);

  // A stored KEPT genesis not landed yet: the SAME bytes go out again, with
  // no wipe_history, and the call still says the wipe was not done.
  _resetOwnerFlowsForTest();
  const server = historyServer();
  const resent = historyHarness(server);
  resent.store.set(publishStoreKey(ME, CH), keptEntry);
  await assert.rejects(
    protect(resent.ops, resent.port, CH, [], 5, WIPED),
    missed,
  );
  assert.deepEqual(
    puts(resent).map((p) => p.body),
    [{ seat_list: wireOf(g1) }],
  );
  assert.equal(lineOf(server.state.list!.body, "pre_history"), "kept");

  // No stored entry, this device's kept genesis already on the server.
  _resetOwnerFlowsForTest();
  const found = historyHarness(historyServer({ list: g1 }));
  await assert.rejects(
    protect(found.ops, found.port, CH, [], 5, WIPED),
    missed,
  );
  assert.equal(count(found, SIGN), 0);
  assert.equal(puts(found).length + posts(found).length, 0);

  // With a member picked: the member step runs first, then the report.
  _resetOwnerFlowsForTest();
  const seated = historyServer({ list: g1 });
  const withMember = historyHarness(seated);
  withMember.store.set(publishStoreKey(ME, CH), keptEntry);
  await assert.rejects(
    protect(withMember.ops, withMember.port, CH, [BOB], 5, WIPED),
    missed,
  );
  assert.equal(count(withMember, SEATS_PUT), 1);
  assert.equal(lineOf(seated.state.list!.body, "seats"), `${ME},${BOB}`);
  assert.equal(lineOf(seated.state.list!.body, "pre_history"), "kept");

  // The member step fails too (RB3): the caller hears both, with the owner
  // alone on the list, and the log says the members are pending as well.
  _resetOwnerFlowsForTest();
  const both = historyHarness(historyServer({ list: g1 }), {
    sign: () => {
      throw { type: "declined" };
    },
  });
  both.store.set(publishStoreKey(ME, CH), keptEntry);
  await assert.rejects(protect(both.ops, both.port, CH, [BOB], 5, WIPED), {
    source: "client",
    reason: "wipe_not_done_members_pending",
  });
  const at = both.logs.findIndex(([, msg]) => /wipe asked for/.test(msg));
  assert.deepEqual(both.logData[at], { channelId: CH, membersPending: true });

  // Both, with the member list on the server (RB2 + RB3): the member list
  // landed and its read-back did not verify.
  _resetOwnerFlowsForTest();
  const bothServer = historyServer({ list: g1 });
  const bothLanded = harness({
    routes: bothServer.routes,
    invoke: {
      ...historyNative(),
      [VERIFY]: (a: Record<string, unknown>) => {
        const body = (a.list as { body: string }).body;
        const seats = (lineOf(body, "seats") ?? ME).split(",");
        if (seats.length > 1) {
          throw { type: "seat_list_invalid", channel_id: CH, reason: "test" };
        }
        return verdict(seats, Number(lineOf(body, "version") ?? 1));
      },
    },
    formatsV2: true,
    historySetting: true,
  });
  bothLanded.store.set(publishStoreKey(ME, CH), keptEntry);
  await assert.rejects(
    protect(bothLanded.ops, bothLanded.port, CH, [BOB], 5, WIPED),
    { source: "client", reason: "wipe_not_done_members_unconfirmed" },
  );
  assert.equal(lineOf(bothServer.state.list!.body, "seats"), `${ME},${BOB}`);
  assert.equal(lineOf(bothServer.state.list!.body, "pre_history"), "kept");

  // A genesis signed wiped that landed IS the wipe: no report.
  _resetOwnerFlowsForTest();
  const w1 = boundaryGenesis(MSG1, "wiped");
  const done = historyHarness(historyServer({ list: w1 }));
  done.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 2, op: "protect", geneses: [w1], wipe: true }),
  );
  await protect(done.ops, done.port, CH, [], 5, WIPED);
  // So is a fresh wiped protect, and a kept one that asked for no wipe.
  _resetOwnerFlowsForTest();
  const fresh = historyHarness(historyServer());
  await protect(fresh.ops, fresh.port, CH, [], 5, WIPED);
  _resetOwnerFlowsForTest();
  const kept = historyHarness(historyServer({ list: g1 }));
  kept.store.set(publishStoreKey(ME, CH), keptEntry);
  await protect(kept.ops, kept.port, CH, [], 5, KEPT);
});

/** R-W4-42: a history harness whose verify always rejects. */
const verifyFails = (server: ReturnType<typeof historyServer>) =>
  harness({
    routes: server.routes,
    invoke: {
      ...historyNative(),
      [VERIFY]: () => {
        throw { type: "seat_list_invalid", channel_id: CH, reason: "test" };
      },
    },
    formatsV2: true,
    historySetting: true,
  });

test("S4 protect R-W4-42 unticked: once the read-back shows the genesis landed, a failed verify or group create rejects protected_members_unconfirmed and no member step runs", async () => {
  const unconfirmed = {
    source: "client",
    reason: "protected_members_unconfirmed",
  };
  // A fresh protect: the genesis lands, then its verify rejects.
  const server = historyServer();
  const h = verifyFails(server);
  await assert.rejects(protect(h.ops, h.port, CH, [BOB], 5, KEPT), unconfirmed);
  assert.equal(server.state.list?.body, boundaryGenesis(MSG1).body);
  assert.equal(h.trace[h.trace.length - 1], VERIFY);
  assert.equal(count(h, SIGN), 1, "only the genesis was signed");
  assert.equal(count(h, SEATS_PUT), 0);
  assert.equal(createdGroups(h), 0);
  assert.equal(h.store.size, 0);
  // The cause is logged as an error, by its tag only.
  const at = h.logs.findIndex(([, msg]) => /not finished/.test(msg));
  assert.deepEqual(h.logs[at], [
    "error",
    "[protected] protected, the landed list not finished",
  ]);
  assert.deepEqual(h.logData[at], {
    channelId: CH,
    source: "native",
    tag: "seat_list_invalid",
  });

  // The verify passes and the group create rejects.
  _resetOwnerFlowsForTest();
  const g = historyHarness(historyServer());
  const noGroup: GroupOps = {
    ...g.ops,
    async createGroup() {
      throw { type: "mls_error" };
    },
  };
  await assert.rejects(
    protect(noGroup, g.port, CH, [BOB], 5, KEPT),
    unconfirmed,
  );
  assert.equal(count(g, VERIFY), 1);
  assert.equal(count(g, SEATS_PUT), 0);

  // A lost answer: the read-back after the re-send wait finds it landed.
  _resetOwnerFlowsForTest();
  const lost = verifyFails(
    historyServer({ protectPuts: [{ land: res(500) }] }),
  );
  await assert.rejects(
    protect(lost.ops, lost.port, CH, [BOB], 5, KEPT),
    unconfirmed,
  );
  assert.equal(count(lost, PROTECT_PUT), 1);

  // A stored genesis from an earlier call that had landed, with no opts.
  _resetOwnerFlowsForTest();
  const g1 = boundaryGenesis(MSG1);
  const resumed = verifyFails(historyServer({ list: g1 }));
  resumed.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 2, op: "protect", geneses: [g1], wipe: false }),
  );
  await assert.rejects(
    protect(resumed.ops, resumed.port, CH, [BOB], 5),
    unconfirmed,
  );
  assert.equal(count(resumed, SIGN), 0);
  assert.equal(resumed.store.size, 0);

  // Not landed: the rejection stays what it was. The server refuses the
  // PUT and holds no list: a failed protect.
  _resetOwnerFlowsForTest();
  const foreign = historyServer({
    protectPuts: [res(400, { type: "InvalidOperation" })],
  });
  const f = verifyFails(foreign);
  await assert.rejects(protect(f.ops, f.port, CH, [BOB], 5, KEPT), {
    source: "client",
    reason: "protect_failed",
  });
  assert.equal(count(f, VERIFY), 0);
  // And the S2 flow (no opts, no boundary) keeps its own rejection.
  _resetOwnerFlowsForTest();
  const s2 = genesis();
  const plain = harness({
    routes: protectRoutes(s2, [res(200)]),
    invoke: {
      [SIGN]: () => s2,
      [VERIFY]: () => {
        throw { type: "seat_list_invalid", channel_id: CH, reason: "test" };
      },
    },
    formatsV2: true,
    historySetting: true,
  });
  await assert.rejects(protect(plain.ops, plain.port, CH, [BOB], 5), {
    source: "native",
    error: { type: "seat_list_invalid", channel_id: CH, reason: "test" },
  });
  // Another flow that finds the stored genesis landed keeps its rejection.
  _resetOwnerFlowsForTest();
  const other = verifyFails(historyServer({ list: g1 }));
  other.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 2, op: "protect", geneses: [g1], wipe: false }),
  );
  await assert.rejects(setSeats(other.ops, other.port, CH, [ME, BOB], 5), {
    source: "native",
    error: { type: "seat_list_invalid", channel_id: CH, reason: "test" },
  });
});

test("S4 protect R-W4-42 ticked: a landed genesis whose finish fails rejects protected_members_unconfirmed when it says wiped, and wipe_not_done_members_unconfirmed when it does not", async () => {
  // This call's wiped genesis landed: the wipe is on the list.
  const server = historyServer();
  const h = verifyFails(server);
  await assert.rejects(protect(h.ops, h.port, CH, [BOB], 5, WIPED), {
    source: "client",
    reason: "protected_members_unconfirmed",
  });
  assert.equal(lineOf(server.state.list!.body, "pre_history"), "wiped");
  assert.deepEqual(
    puts(h).map((p) => (p.body as { wipe_history?: unknown }).wipe_history),
    [true],
  );
  assert.equal(count(h, SEATS_PUT), 0);
  assert.equal(h.store.size, 0);

  // A stored KEPT genesis that had landed, and this call ticked the wipe:
  // the wipe is not on the list, and the caller hears both.
  _resetOwnerFlowsForTest();
  const g1 = boundaryGenesis(MSG1);
  const keptServer = historyServer({ list: g1 });
  const resumed = verifyFails(keptServer);
  resumed.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 2, op: "protect", geneses: [g1], wipe: false }),
  );
  await assert.rejects(
    protect(resumed.ops, resumed.port, CH, [BOB], 5, WIPED),
    { source: "client", reason: "wipe_not_done_members_unconfirmed" },
  );
  assert.equal(lineOf(keptServer.state.list!.body, "pre_history"), "kept");
  assert.equal(count(resumed, SIGN), 0);
  assert.equal(puts(resumed).length + posts(resumed).length, 0);
  const at = resumed.logs.findIndex(([, msg]) => /not finished/.test(msg));
  assert.deepEqual(resumed.logData[at], {
    channelId: CH,
    source: "native",
    tag: "seat_list_invalid",
  });

  // The same with nobody picked: still not an ordinary failure.
  _resetOwnerFlowsForTest();
  const alone = verifyFails(historyServer());
  await assert.rejects(protect(alone.ops, alone.port, CH, [], 5, WIPED), {
    source: "client",
    reason: "protected_members_unconfirmed",
  });
});

test("S4 sign errors: a boundary ahead of the clock is clock_behind; an S4 argument native calls invalid is logged as an error and passed on", async () => {
  const future = historyHarness(historyServer(), {
    sign: () => {
      throw {
        type: "seat_list_invalid",
        channel_id: CH,
        reason: "future_boundary",
      };
    },
  });
  await assert.rejects(protect(future.ops, future.port, CH, [], 5, KEPT), {
    source: "client",
    reason: "clock_behind",
  });
  assert.equal(count(future, PROTECT_PUT), 0);

  for (const field of ["history", "history_boundary", "pre_history", "seats"]) {
    _resetOwnerFlowsForTest();
    const h = historyHarness(historyServer(), {
      sign: () => {
        throw { type: "invalid_argument", field };
      },
    });
    await assert.rejects(protect(h.ops, h.port, CH, [], 5, KEPT), {
      source: "native",
      error: { type: "invalid_argument", field },
    });
    assert.ok(
      h.logs.some(([level]) => level === "error"),
      `${field} is logged loudly`,
    );
    assert.equal(h.store.size, 0);
  }
});

test("S4 protect: opts that are not two booleans, or a wipe without history, are refused before any request", async () => {
  const h = historyHarness(historyServer());
  for (const opts of [
    { withHistory: false, wipe: true },
    { withHistory: true },
    { wipe: true },
    { withHistory: "yes", wipe: false },
    null,
  ]) {
    await assert.rejects(
      protect(h.ops, h.port, CH, [], 5, opts as never),
      { source: "client", reason: "invalid_argument" },
      JSON.stringify(opts),
    );
  }
  assert.equal(h.trace.length, 0);
});

const heldHistory = (o: { history?: string; pre?: string } = {}) =>
  genesis({
    version: 2,
    body: v2Body({ version: 2, seats: [ME, BOB], boundary: MSG1, ...o }),
    signature: "HELD2",
  });

/** The wipe list `signedFor` answers over `held`. */
const wipeListOver = (held: SignedSeatList) =>
  signedFor({
    serverList: { version: held.version, body: held.body },
    seats: [ME, BOB],
    history: null,
    historyBoundary: null,
    preHistory: "wiped",
  });

test("S4 setHistory: both directions sign the next list with the history line changed and publish it as a seat list", async () => {
  for (const [visible, from, to] of [
    [true, "hidden", "visible"],
    [false, "visible", "hidden"],
  ] as const) {
    _resetOwnerFlowsForTest();
    const held = heldHistory({ history: from });
    const server = historyServer({ list: held });
    const h = historyHarness(server);
    await setHistory(h.ops, h.port, CH, visible);

    assert.deepEqual(h.trace, [
      SEATS_GET,
      VERIFY,
      SIGN,
      SEATS_PUT,
      SEATS_GET,
      VERIFY,
      "e2ee_text_state",
    ]);
    const [a] = signArgs(h);
    assert.deepEqual(a, {
      channelId: CH,
      userId: ME,
      seats: [ME, BOB],
      deviceCap: 5,
      serverList: { version: 2, body: held.body },
      format: null,
      authority: null,
      recovery: false,
      history: to,
      historyBoundary: null,
      preHistory: null,
      wipeCount: null,
      channelName: "secret",
      displayNames: [
        { user_id: ME, name: ME },
        { user_id: BOB, name: BOB },
      ],
    });
    const next = signedFor(a);
    assert.deepEqual(puts(h)[0].body, wireOf(next));
    assert.deepEqual(JSON.parse(h.storeAtPut[0]!), {
      v: 1,
      op: "seats",
      signed: next,
      history: to,
      answer: "sent",
    });
    assert.equal(lineOf(server.state.list!.body, "history"), to);
    assert.equal(h.store.size, 0);
  }
});

/** The channel's open group in the tests of `landHiddenHistory`. */
const G_OPEN = "cd".repeat(32);

/** A `landHiddenHistory` of its own in place of the harness's. */
const landing = (
  h: Harness,
  land: GroupOps["landHiddenHistory"],
): GroupOps => ({
  ...h.ops,
  landHiddenHistory: async (ch, id) => {
    h.trace.push("landHiddenHistory");
    await land(ch, id);
  },
});

test("setHistory: history is shown again only over an epoch that began hidden; what can't be landed signs nothing", async () => {
  const pending = { source: "client", reason: "history_hide_pending" };
  const hidden = () =>
    historyServer({ list: heldHistory({ history: "hidden" }), group: G_OPEN });
  const stuck = historyHarness(hidden());
  const ops = landing(stuck, async () => {
    throw pending;
  });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(setHistory(ops, stuck.port, CH, true), pending);
  }
  assert.equal(count(stuck, SIGN), 0);
  assert.equal(count(stuck, SEATS_PUT), 0);
  assert.equal(stuck.storeWrites, 0);
  // Hiding asks for nothing of the kind.
  await setHistory(ops, stuck.port, CH, false);
  assert.equal(count(stuck, "landHiddenHistory"), 2);

  // Landed: the list is read again, and signed over.
  _resetOwnerFlowsForTest();
  const done = historyHarness(hidden());
  await setHistory(done.ops, done.port, CH, true);
  const at = done.trace.indexOf("landHiddenHistory");
  assert.ok(done.trace.indexOf(VERIFY) < at, "over a list just read");
  assert.ok(done.trace.indexOf(SEATS_GET, at) < done.trace.indexOf(SIGN));
  assert.ok(done.trace.indexOf(SEATS_GET, at) > at);
  assert.equal(count(done, "landHiddenHistory"), 1);

  // Another device changed the list meanwhile: the new one is looked at too.
  _resetOwnerFlowsForTest();
  const server = hidden();
  const h = historyHarness(server);
  let moves = 1;
  const asked: string[] = [];
  const moving = landing(h, async (_ch, id) => {
    asked.push(id);
    if (moves-- <= 0) return;
    server.state.list = genesis({
      version: 3,
      body: v2Body({
        version: 3,
        seats: [ME, BOB],
        boundary: MSG1,
        history: "hidden",
      }),
      signature: "HELD3",
    });
  });
  await setHistory(moving, h.port, CH, true);
  assert.equal(count(h, "landHiddenHistory"), 2);
  assert.deepEqual(asked, [G_OPEN, G_OPEN]);
  assert.equal(
    (signArgs(h)[0].serverList as { version: number }).version,
    3,
  );
  assert.equal(count(h, SIGN), 1);

  // One that never stands still is given up.
  _resetOwnerFlowsForTest();
  const restless = hidden();
  const r = historyHarness(restless);
  let version = 2;
  const running = landing(r, async () => {
    version += 1;
    restless.state.list = genesis({
      version,
      body: v2Body({
        version,
        seats: [ME, BOB],
        boundary: MSG1,
        history: "hidden",
      }),
      signature: `HELD${version}`,
    });
  });
  await assert.rejects(setHistory(running, r.port, CH, true), pending);
  assert.equal(count(r, SIGN), 0);
});

test("setHistory: nothing is landed where nothing can be in the open: no open group, a list without the setting, history already shown", async () => {
  const quiet: [string, SignedSeatList, string | undefined][] = [
    ["no open group", heldHistory({ history: "hidden" }), undefined],
    ["already shown", heldHistory({ history: "visible" }), G_OPEN],
    [
      "a list from before the setting",
      genesis({
        version: 2,
        body: "sloga-seat-list-v1\nversion:2",
        signature: "OLD",
      }),
      G_OPEN,
    ],
  ];
  for (const [name, list, group] of quiet) {
    _resetOwnerFlowsForTest();
    const h = historyHarness(historyServer({ list, group }));
    await setHistory(h.ops, h.port, CH, true).catch(() => undefined);
    assert.equal(count(h, "landHiddenHistory"), 0, name);
    assert.equal(count(h, SIGN), 1, name);
  }
});

/** A list over hidden history that shows it, stored by an earlier session. */
function storedShowing(answer: "sent" | "unsent" | undefined = "sent") {
  _resetOwnerFlowsForTest();
  const server = historyServer({
    list: heldHistory({ history: "hidden" }),
    group: G_OPEN,
  });
  const h = historyHarness(server);
  const signed = signedFor({
    serverList: { version: 2, body: server.state.list!.body },
    seats: [ME, BOB],
    history: "visible",
  });
  h.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 1, op: "seats", signed, history: "visible", answer }),
  );
  const stuck = landing(h, async () => {
    throw { source: "client", reason: "history_hide_pending" };
  });
  const told: string[] = [];
  h.port.notify = (kind) => void told.push(kind);
  return { server, h, signed, stuck, told };
}

test("a stored list that shows history again: the hiding is landed before it goes out, whichever change resumes it", async () => {
  const { server, h, signed, told } = storedShowing();
  await setSeats(h.ops, h.port, CH, [ME], 5);
  assert.deepEqual(told, [], "it went out, so nothing was dropped");
  const at = h.trace.indexOf("landHiddenHistory");
  assert.ok(at >= 0 && at < h.trace.indexOf(SEATS_PUT));
  assert.deepEqual(puts(h)[0].body, wireOf(signed), "the SAME bytes");
  assert.equal(count(h, SIGN), 1, "the removal's own");
  assert.equal(server.state.list!.version, 4);
  assert.equal(h.store.size, 0);
  // One that has landed already needs nothing.
  const there = storedShowing();
  there.server.state.list = there.signed;
  await setHistory(there.h.ops, there.h.port, CH, true);
  assert.equal(count(there.h, "landHiddenHistory"), 0);
  assert.equal(count(there.h, SIGN), 0);
});

test("a stored list that shows history again, where the hiding can't be landed: a removal goes through without it and history stays hidden", async () => {
  for (const answer of ["sent", undefined, "unsent"] as const) {
    const { server, h, stuck, told } = storedShowing(answer);
    await setSeats(stuck, h.port, CH, [ME], 5);
    assert.deepEqual(told, ["history_still_hidden"], "said once");
    // Only bytes that may be on their way are waited for.
    const waits = answer === "unsent" ? [] : [RECOVERY_END_DELAY_MS];
    assert.deepEqual(h.sleeps, waits, answer);
    assert.equal(puts(h).length, 1, answer);
    const list = server.state.list!;
    assert.equal(list.version, 3);
    assert.equal(lineOf(list.body, "history"), "hidden");
    assert.equal(lineOf(list.body, "seats"), ME);
    assert.equal(h.store.size, 0);
  }
});

test("a stored list that shows history again: a declined dialog keeps it, and the wait is not shortened by the clock", async () => {
  const { h, stuck, signed, told } = storedShowing();
  // The clock moves on by an hour with every reading, and is set back once.
  let at = h.port.now();
  let reads = 0;
  h.port.now = () => (at += ++reads === 3 ? -86_400_000 : 3_600_000);
  const invoke = h.port.invoke;
  let decline = true;
  h.port.invoke = (async (command: string, args: never) => {
    if (decline && command === SIGN) throw { type: "declined" };
    return invoke(command as never, args);
  }) as typeof invoke;
  for (let i = 1; i <= 2; i++) {
    await assert.rejects(setSeats(stuck, h.port, CH, [ME], 5), {
      error: { type: "declined" },
    });
    assert.deepEqual(h.sleeps, Array(i).fill(RECOVERY_END_DELAY_MS));
    assert.deepEqual(storedNow(h).signed, signed, "still to be sent");
    assert.deepEqual(told, []);
  }
  decline = false;
  await setSeats(stuck, h.port, CH, [ME], 5);
  assert.deepEqual(told, ["history_still_hidden"]);
  assert.equal(h.store.size, 0);
  // The next change has nothing to say of it.
  await setSeats(h.ops, h.port, CH, [ME, BOB], 5);
  assert.equal(told.length, 1);

  // An owner who hides the history is not told that it is hidden.
  const hides = storedShowing();
  await setHistory(hides.stuck, hides.h.port, CH, false);
  assert.equal(count(hides.h, SIGN), 1);
  assert.deepEqual(hides.told, []);
  assert.equal(hides.h.store.size, 0);
});

test("a stored list that shows history again is never replaced by another one of its version while the server may have it", async () => {
  // It lands during the wait.
  const late = storedShowing();
  late.h.port.sleep = async (ms) => {
    late.h.sleeps.push(ms);
    late.server.state.list = late.signed;
  };
  await setSeats(late.stuck, late.h.port, CH, [ME], 5);
  assert.deepEqual(late.h.sleeps, [RECOVERY_END_DELAY_MS]);
  assert.equal(late.server.state.list!.version, 4);
  const [args] = signArgs(late.h);
  assert.equal((args.serverList as { version: number }).version, 3);
  // Another list won meanwhile: the change is told so.
  const other = storedShowing();
  other.h.port.sleep = async () => {
    other.server.state.list = genesis({
      ...other.signed,
      signature: "ANOTHER",
    });
  };
  await assert.rejects(setSeats(other.stuck, other.h.port, CH, [ME], 5), {
    reason: "publish_refused",
  });
  assert.equal(count(other.h, SIGN), 0);
  assert.equal(other.h.store.size, 0);
  // Stopped during the wait: the bytes stay, and the next call begins again.
  const cut = storedShowing();
  cut.h.port.sleep = async () => {
    throw new Error("stopped");
  };
  await assert.rejects(setSeats(cut.stuck, cut.h.port, CH, [ME], 5), {
    reason: "aborted",
  });
  assert.deepEqual(storedNow(cut.h).signed, cut.signed);
  assert.equal(count(cut.h, SIGN), 0);
});

test("a stored list that shows history again stays for the owner who asks for just that, and for any other reason it can't be landed", async () => {
  const pending = { source: "client", reason: "history_hide_pending" };
  const { h, stuck, signed } = storedShowing();
  await assert.rejects(setHistory(stuck, h.port, CH, true), pending);
  assert.deepEqual(storedNow(h).signed, signed);
  assert.equal(count(h, "landHiddenHistory"), 1);
  const held = storedShowing();
  const busy = { source: "native", error: { type: "recovery_pending" } };
  const recovering = landing(held.h, async () => {
    throw busy;
  });
  await assert.rejects(setSeats(recovering, held.h.port, CH, [ME], 5), busy);
  assert.deepEqual(storedNow(held.h).signed, held.signed);
  for (const at of [h, held.h]) {
    assert.deepEqual(at.sleeps, []);
    assert.equal(count(at, SIGN), 0);
    assert.equal(count(at, SEATS_PUT), 0);
  }
});

/** Nothing can be written from here on; answers how to let it work again. */
function breakStore(h: Harness): () => void {
  const { set } = h.port.store;
  h.port.store.set = () => false;
  return () => void (h.port.store.set = set);
}
const NOT_STORED = { source: "client", reason: "publish_not_persisted" };
const sentAny = (h: Harness) => puts(h).length + posts(h).length;

test("a stored list that shows history again: while its replacement can't be stored nothing is sent and nothing is said, and later only the replacement goes out", async () => {
  type Change = (ops: GroupOps, h: Harness) => Promise<unknown>;
  const changes: [string, Change, string[]][] = [
    [
      "a removal",
      (ops, h) => setSeats(ops, h.port, CH, [ME], 5),
      ["history_still_hidden"],
    ],
    [
      "a wipe",
      (ops, h) => wipeHistory(ops, h.port, CH),
      ["history_still_hidden"],
    ],
    ["hiding it", (ops, h) => setHistory(ops, h.port, CH, false), []],
    [
      "a recovery",
      (ops, h) =>
        recoverOwnership(
          ops,
          h.port,
          CH,
          recoveryPlan(h, {
            answer: () =>
              signedFor({
                serverList: { version: 2, body: heldHistory().body },
                seats: [ME, BOB],
                history: null,
              }),
          }).plan,
        ),
      ["history_still_hidden"],
    ],
  ];
  for (const [name, change, says] of changes) {
    for (const answer of ["sent", "unsent"] as const) {
      const { h, signed, stuck, told } = storedShowing(answer);
      const mend = breakStore(h);
      for (let i = 0; i < 2; i++) {
        await assert.rejects(change(stuck, h), NOT_STORED, name);
        assert.equal(sentAny(h), 0, name);
        assert.deepEqual(storedNow(h).signed, signed, name);
        assert.deepEqual(told, [], name);
        assert.equal(h.trace.includes("ensureLeaf"), false, name);
      }
      mend();
      await change(stuck, h);
      assert.equal(sentAny(h), 1, name);
      const [out] = [...puts(h), ...posts(h)];
      assert.notEqual((out.body as { body: string }).body, signed.body, name);
      assert.deepEqual(told, says, name);
      assert.equal(h.store.size, 0, name);
    }
  }
});

test("a store that takes the replacement only at the second try: a recovery still says that the old change is gone", async () => {
  const { h, stuck, told } = storedShowing("unsent");
  const { set } = h.port.store;
  let writes = 0;
  h.port.store.set = (k, v) => ++writes > 1 && set(k, v);
  const { plan } = recoveryPlan(h, {
    answer: () =>
      signedFor({
        serverList: { version: 2, body: heldHistory().body },
        seats: [ME, BOB],
        history: null,
      }),
  });
  await recoverOwnership(stuck, h.port, CH, plan);
  assert.deepEqual(told, ["history_still_hidden"]);
});

test("every signed list is stored before it goes out: with a store that takes nothing, or keeps something else, none does, and the next call signs again", async () => {
  type Flow = (h: Harness) => Promise<unknown>;
  const flows: [string, SignedSeatList | null, Flow][] = [
    ["protect", null, (h) => protect(h.ops, h.port, CH, [BOB], 5)],
    [
      "protect over messages",
      null,
      (h) => protect(h.ops, h.port, CH, [], 5, KEPT),
    ],
    ["setSeats", heldHistory(), (h) => setSeats(h.ops, h.port, CH, [ME], 5)],
    ["wipe", heldHistory(), (h) => wipeHistory(h.ops, h.port, CH)],
  ];
  for (const [name, list, flow] of flows) {
    for (const how of ["fails", "keeps something else"] as const) {
      _resetOwnerFlowsForTest();
      const server = historyServer({ list });
      const h = historyHarness(server);
      const mend = breakStore(h);
      if (how !== "fails") {
        h.port.store.set = (k, v) => {
          h.store.set(k, v.slice(1));
          return true;
        };
      }
      await assert.rejects(flow(h), NOT_STORED, name);
      assert.equal(sentAny(h), 0, name);
      assert.equal(count(h, SIGN), 1, name);
      mend();
      await flow(h);
      assert.equal(count(h, SIGN), 2, `${name}: signed again`);
      assert.equal(sentAny(h), 1, name);
      assert.equal(h.store.size, 0, name);
    }
  }
});

test("a list that may have been sent stays in memory when the store loses it and takes nothing: not sent again, and nothing else is signed", async () => {
  const flows: [
    string,
    Parameters<typeof historyServer>[0],
    (h: Harness) => Promise<unknown>,
  ][] = [
    [
      "setSeats",
      { list: heldHistory(), seatPuts: [res(503), LAND] },
      (h) => setSeats(h.ops, h.port, CH, [ME], 5),
    ],
    [
      "protect",
      { protectPuts: [res(503), LAND] },
      (h) => protect(h.ops, h.port, CH, [], 5),
    ],
    [
      "protect over messages",
      { protectPuts: [res(503), LAND] },
      (h) => protect(h.ops, h.port, CH, [], 5, KEPT),
    ],
  ];
  for (const [name, server, flow] of flows) {
    _resetOwnerFlowsForTest();
    const h = historyHarness(historyServer(server), { sleepRejectsAfter: 0 });
    await assert.rejects(flow(h), { reason: "aborted" }, name);
    assert.equal(sentAny(h), 1, name);
    h.store.clear();
    const mend = breakStore(h);
    await assert.rejects(flow(h), NOT_STORED, name);
    assert.equal(sentAny(h), 1, name);
    assert.equal(count(h, SIGN), 1, name);
    mend();
    await flow(h);
    // Resumed; only a seat change then goes on to the one asked for now.
    assert.equal(count(h, SIGN), name === "setSeats" ? 2 : 1, name);
    assert.deepEqual(puts(h)[1].body, puts(h)[0].body, `${name}: SAME bytes`);
  }
});

test("protect over messages: a new genesis that can't be stored is not sent, and an earlier one that landed counts", async () => {
  for (const landed of [false, true]) {
    _resetOwnerFlowsForTest();
    const moved = res(409, { type: "ProtectHistoryMoved" });
    const server = historyServer({
      newest: [MSG1, MSG2],
      protectPuts: [landed ? { land: moved } : moved, LAND],
    });
    const h = historyHarness(server, {
      sign: (_a, n) => {
        if (n === 1) breakStore(h);
        return undefined;
      },
    });
    const run = protect(h.ops, h.port, CH, [], 5, KEPT);
    if (landed) await run;
    else await assert.rejects(run, NOT_STORED);
    assert.equal(count(h, SIGN), 2);
    assert.equal(puts(h).length, 1, "only the first went out");
    assert.equal(h.store.size, 0);
  }
});

test("S4 setHistory: a declined dialog changes nothing; an answer without the asked history line is never published; a retry resumes the stored bytes", async () => {
  const declined = historyHarness(historyServer({ list: heldHistory() }), {
    sign: () => {
      throw { type: "declined" };
    },
  });
  await assert.rejects(setHistory(declined.ops, declined.port, CH, true), {
    source: "native",
    error: { type: "declined" },
  });
  assert.equal(count(declined, SEATS_PUT), 0);
  assert.equal(declined.storeWrites, 0);

  _resetOwnerFlowsForTest();
  const wrong = historyHarness(historyServer({ list: heldHistory() }), {
    sign: (a) => signedFor({ ...a, history: "hidden" }),
  });
  await assert.rejects(setHistory(wrong.ops, wrong.port, CH, true), {
    source: "client",
    reason: "publish_refused",
  });
  assert.equal(count(wrong, SEATS_PUT), 0);
  assert.equal(wrong.storeWrites, 0);

  // Aborted after a 503: the entry stays, the retry signs nothing.
  _resetOwnerFlowsForTest();
  const server = historyServer({
    list: heldHistory(),
    seatPuts: [res(503), LAND],
  });
  const h = historyHarness(server, { sleepRejectsAfter: 0 });
  await assert.rejects(setHistory(h.ops, h.port, CH, true), {
    reason: "aborted",
  });
  assert.equal(storedNow(h).history, "visible");
  await setHistory(h.ops, h.port, CH, true);
  assert.equal(count(h, SIGN), 1, "one dialog in all");
  assert.deepEqual(puts(h)[1].body, puts(h)[0].body, "SAME bytes");
  assert.equal(lineOf(server.state.list!.body, "history"), "visible");
  assert.equal(h.store.size, 0);
});

test("S4 setHistory: a stored history publish never carries another flow's removal reason", async () => {
  const server = historyServer({
    list: heldHistory(),
    seatPuts: [res(503), LAND],
  });
  const h = historyHarness(server, { sleepRejectsAfter: 0 });
  await assert.rejects(setHistory(h.ops, h.port, CH, true), {
    reason: "aborted",
  });
  await setSeats(h.ops, h.port, CH, [ME], 5, "left the team").catch(() => {});
  const [first, resent] = puts(h);
  assert.deepEqual(resent.body, first.body, "the stored history list");
  assert.equal(resent.headers, undefined, "and it goes out bare");
});

test("S4 wipeHistory R-W4-34: the wipe list is stored before the POST and re-sent byte for byte inside the call; a later call never POSTs the stored list, it drops it and signs afresh behind the dialog", async () => {
  const held = heldHistory();
  const server = historyServer({
    list: held,
    wipePosts: [res(503), "transport", LAND],
  });
  // The second dialog signs bytes that differ from the stored ones.
  const h = historyHarness(server, {
    sleepRejectsAfter: 1,
    sign: (a, n) =>
      n === 0 ? undefined : { ...signedFor(a), signature: `FRESH-${n}` },
  });
  await assert.rejects(wipeHistory(h.ops, h.port, CH), { reason: "aborted" });

  const [a] = signArgs(h);
  assert.deepEqual(a, {
    channelId: CH,
    userId: ME,
    seats: [ME, BOB],
    deviceCap: 5,
    serverList: { version: 2, body: held.body },
    format: null,
    authority: null,
    recovery: false,
    history: null,
    historyBoundary: null,
    preHistory: "wiped",
    wipeCount: null,
    channelName: "secret",
    displayNames: [
      { user_id: ME, name: ME },
      { user_id: BOB, name: BOB },
    ],
  });
  const wipeList = signedFor(a);
  assert.deepEqual(JSON.parse(h.storeAtPut[0]!), {
    v: 1,
    op: "wipe",
    signed: wipeList,
    sent: true,
  });
  // Inside the call that showed the dialog: the SAME bytes, twice.
  assert.equal(posts(h).length, 2);
  assert.ok(
    posts(h).every(
      (c) => JSON.stringify(c.body) === JSON.stringify(wireOf(wipeList)),
    ),
    "the SAME bytes, in the DataSeatList shape",
  );
  assert.deepEqual(storedNow(h).signed, wipeList, "still stored");

  // A later call: the stored list is read back, is not on the server, and
  // is dropped. The POST that follows comes after a new sign (the dialog)
  // and carries the new bytes, never the stored ones.
  const before = h.trace.length;
  await wipeHistory(h.ops, h.port, CH);
  assert.deepEqual(h.trace.slice(before), [
    SEATS_GET,
    SEATS_GET,
    VERIFY,
    SIGN,
    WIPE_POST,
    SEATS_GET,
    VERIFY,
    "e2ee_text_state",
  ]);
  const p = posts(h);
  assert.equal(p.length, 3);
  assert.ok(p.every((c) => c.path === `/channels/${CH}/history_wipe`));
  assert.deepEqual(p[2].body, wireOf({ ...wipeList, signature: "FRESH-1" }));
  assert.notDeepEqual(p[2].body, wireOf(wipeList));
  assert.equal(count(h, SIGN), 2, "one dialog per call that sends a wipe");
  assert.deepEqual(
    h.logs.filter(([, msg]) => /history wipe not on the server/.test(msg)),
    [["warn", "[protected] history wipe not on the server: dropped"]],
  );
  assert.equal(lineOf(server.state.list!.body, "pre_history"), "wiped");
  assert.equal(h.store.size, 0);
});

// What the next test proves and what it does not: `wipeHistory` never sends
// a stored wipe list, and sends nothing when its own sign is declined. It
// does not prove "a dialog in every call": the dialog is inside native's
// sign, and native's 60 s consent can answer a later `protect` sign without
// one (R-W4-40, spec'd after it).
test("S4 wipeHistory R-W4-34: a stored wipe list plus a declined sign in a later wipeHistory call sends nothing, whatever the entry says about being sent", async () => {
  const held = heldHistory();
  const wipeList = wipeListOver(held);
  for (const sent of [true, false, undefined]) {
    _resetOwnerFlowsForTest();
    const server = historyServer({ list: held });
    const h = historyHarness(server, {
      sign: () => {
        throw { type: "declined" };
      },
    });
    h.store.set(
      publishStoreKey(ME, CH),
      JSON.stringify({ v: 1, op: "wipe", signed: wipeList, sent }),
    );
    await assert.rejects(
      wipeHistory(h.ops, h.port, CH),
      { source: "native", error: { type: "declined" } },
      `sent ${sent}`,
    );
    assert.deepEqual(
      h.trace,
      [SEATS_GET, SEATS_GET, VERIFY, SIGN],
      `sent ${sent}`,
    );
    assert.equal(posts(h).length, 0, "the stored wipe never goes out");
    assert.equal(puts(h).length, 0);
    assert.equal(h.store.size, 0, "and it is gone");
    assert.equal(lineOf(server.state.list!.body, "pre_history"), "kept");
  }
});

test("S4 protect R-W4-40, the one exception to R-W4-34: a second protect with the wipe ticked signs through native again with the same arguments and sends only what that sign returned, never the stored bytes; whether that sign shows a dialog is native's 60 s consent and is not decided here", async () => {
  // The first call's PUTs never land; the channel stays unprotected.
  const server = historyServer({
    protectPuts: [res(503), "transport", LAND],
  });
  const h = historyHarness(server, {
    sleepRejectsAfter: 1,
    // The second sign returns bytes that differ from the stored ones.
    sign: (a, n) =>
      n === 0 ? undefined : { ...signedFor(a), signature: `FRESH-${n}` },
  });
  await assert.rejects(protect(h.ops, h.port, CH, [], 5, WIPED), {
    reason: "aborted",
  });
  const first = boundaryGenesis(MSG1, "wiped");
  assert.equal(count(h, SIGN), 1);
  assert.equal(server.state.list, null, "still unprotected");
  const storedBytes = JSON.stringify(h.store.get(publishStoreKey(ME, CH)));
  assert.match(storedBytes, /wiped/, "the first wipe genesis is stored");

  // The owner ticks and submits again. This code cannot know whether the
  // owner sees a dialog: it calls native's sign, with nothing in the
  // arguments that says "already confirmed", and native decides.
  const before = h.trace.length;
  await protect(h.ops, h.port, CH, [], 5, WIPED);
  const second = h.trace.slice(before);
  assert.equal(
    second.filter((t) => t === SIGN).length,
    1,
    "the second call signs through native",
  );
  assert.ok(
    second.indexOf(SIGN) < second.indexOf(PROTECT_PUT),
    "and only then sends",
  );
  assert.equal(second.filter((t) => t === PROTECT_PUT).length, 1);
  assert.deepEqual(signArgs(h)[1], signArgs(h)[0]);
  assert.equal(signArgs(h)[1].preHistory, "wiped");

  const bodies = puts(h).map((p) => p.body);
  assert.equal(bodies.length, 3);
  const firstBody = { seat_list: wireOf(first), wipe_history: true };
  assert.deepEqual(bodies.slice(0, 2), [firstBody, firstBody]);
  // The request that asks for the wipe carries the second sign's bytes.
  assert.deepEqual(bodies[2], {
    seat_list: wireOf({ ...first, signature: "FRESH-1" }),
    wipe_history: true,
  });
  assert.notDeepEqual(bodies[2], firstBody, "the stored bytes never went out");
  const landedNow: SignedSeatList | null = historyServerList(server);
  assert.equal(landedNow?.signature, "FRESH-1");
  assert.equal(h.store.size, 0);

  // And with that sign declined, the second call sends nothing at all.
  _resetOwnerFlowsForTest();
  const quiet = historyServer({ protectPuts: [res(503), "transport", LAND] });
  const d = historyHarness(quiet, {
    sleepRejectsAfter: 1,
    sign: (_a, n) => {
      if (n > 0) throw { type: "declined" };
      return undefined;
    },
  });
  await assert.rejects(protect(d.ops, d.port, CH, [], 5, WIPED), {
    reason: "aborted",
  });
  const sent = puts(d).length;
  await assert.rejects(protect(d.ops, d.port, CH, [], 5, WIPED), {
    source: "native",
    error: { type: "declined" },
  });
  assert.equal(puts(d).length, sent, "nothing after the declined sign");
  assert.equal(quiet.state.list, null);
});

test("S4 wipeHistory: a stored wipe list already on the server is finished without a request; an overtaken one is dropped and the call carries on over the server's list", async () => {
  const wipeList = wipeListOver(heldHistory());
  const entry = JSON.stringify({
    v: 1,
    op: "wipe",
    signed: wipeList,
    sent: true,
  });
  const landed = historyHarness(historyServer({ list: wipeList }));
  landed.store.set(publishStoreKey(ME, CH), entry);
  await wipeHistory(landed.ops, landed.port, CH);
  assert.equal(posts(landed).length, 0);
  assert.equal(count(landed, SIGN), 0);
  assert.equal(landed.store.size, 0);

  // Overtaken by a list that already says wiped: nothing left to do.
  _resetOwnerFlowsForTest();
  const overtaken = historyHarness(
    historyServer({ list: genesis({ ...wipeList, version: 5 }) }),
  );
  overtaken.store.set(publishStoreKey(ME, CH), entry);
  await wipeHistory(overtaken.ops, overtaken.port, CH);
  assert.deepEqual(overtaken.trace, [SEATS_GET, SEATS_GET, VERIFY]);
  assert.equal(posts(overtaken).length, 0);
  assert.equal(overtaken.store.size, 0);

  // Overtaken by a list that still says kept: the stored bytes are dropped
  // and this call signs its own wipe list over THAT list, behind the dialog.
  _resetOwnerFlowsForTest();
  const newer = genesis({
    version: 5,
    body: v2Body({ version: 5, seats: [ME, BOB], boundary: MSG1 }),
    signature: "HELD5",
  });
  const server = historyServer({ list: newer });
  const again = historyHarness(server);
  again.store.set(publishStoreKey(ME, CH), entry);
  await wipeHistory(again.ops, again.port, CH);
  assert.equal(count(again, SIGN), 1);
  assert.deepEqual(signArgs(again)[0].serverList, {
    version: 5,
    body: newer.body,
  });
  assert.equal(posts(again).length, 1);
  assert.notDeepEqual(posts(again)[0].body, wireOf(wipeList));
  assert.equal(server.state.list?.version, 6);
  assert.equal(lineOf(server.state.list!.body, "pre_history"), "wiped");
  assert.equal(again.store.size, 0);
});

test("S4 wipeHistory R-W4-28 (B9): an overtaken stored wipe list is cleared and the unrelated flow continues over the server's list", async () => {
  const wipeList = wipeListOver(heldHistory());
  const newer = genesis({
    version: 5,
    body: v2Body({ version: 5, seats: [ME, BOB], boundary: MSG1 }),
    signature: "HELD5",
  });
  for (const sent of [true, false]) {
    _resetOwnerFlowsForTest();
    const server = historyServer({ list: newer });
    const h = historyHarness(server);
    h.store.set(
      publishStoreKey(ME, CH),
      JSON.stringify({ v: 1, op: "wipe", signed: wipeList, sent }),
    );
    // An unseat that has nothing to do with the wipe: it goes through.
    await setSeats(h.ops, h.port, CH, [ME], 5, "left the team");
    assert.deepEqual(
      h.trace,
      [
        SEATS_GET,
        SEATS_GET,
        VERIFY,
        SIGN,
        SEATS_PUT,
        SEATS_GET,
        VERIFY,
        "e2ee_text_state",
      ],
      `sent ${sent}`,
    );
    assert.equal(posts(h).length, 0, "the wipe never goes out");
    assert.deepEqual(signArgs(h)[0].serverList, {
      version: 5,
      body: newer.body,
    });
    assert.equal(server.state.list?.version, 6);
    assert.equal(lineOf(server.state.list!.body, "seats"), ME);
    assert.equal(lineOf(server.state.list!.body, "pre_history"), "kept");
    assert.equal(h.store.size, 0);
  }
  // The channel is gone from under it (no list): cleared, and the flow
  // answers what it answers without a stored entry.
  _resetOwnerFlowsForTest();
  const none = historyHarness(historyServer());
  none.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 1, op: "wipe", signed: wipeList, sent: true }),
  );
  await assert.rejects(setSeats(none.ops, none.port, CH, [ME], 5), {
    source: "client",
    reason: "not_protected",
  });
  assert.equal(none.store.size, 0);
});

test("S4 wipeHistory R-W4-28: a stored wipe list never blocks or rides on another owner flow: not on the server it is dropped and the flow signs over the server's list", async () => {
  const held = heldHistory();
  const wipeList = wipeListOver(held);
  for (const sent of [true, undefined, false]) {
    _resetOwnerFlowsForTest();
    const server = historyServer({ list: held });
    const h = historyHarness(server);
    h.store.set(
      publishStoreKey(ME, CH),
      JSON.stringify({ v: 1, op: "wipe", signed: wipeList, sent }),
    );
    // An unseat, with its reason.
    await setSeats(h.ops, h.port, CH, [ME], 5, "left the team");
    assert.deepEqual(
      h.trace,
      [
        SEATS_GET,
        SEATS_GET,
        VERIFY,
        SIGN,
        SEATS_PUT,
        SEATS_GET,
        VERIFY,
        "e2ee_text_state",
      ],
      `sent ${sent}`,
    );
    assert.equal(posts(h).length, 0, "the wipe never goes out");
    const [a] = signArgs(h);
    assert.deepEqual(a.seats, [ME]);
    assert.deepEqual(
      a.serverList,
      { version: 2, body: held.body },
      "signed over the list the server holds",
    );
    assert.equal(a.preHistory, null);
    assert.deepEqual(puts(h)[0].headers, {
      "X-Audit-Log-Reason": "left the team",
    });
    assert.notDeepEqual(puts(h)[0].body, wireOf(wipeList));
    assert.equal(server.state.list?.version, 3);
    assert.equal(lineOf(server.state.list!.body, "pre_history"), "kept");
    assert.equal(lineOf(server.state.list!.body, "seats"), ME);
    assert.equal(h.store.size, 0);
    // One that may have been sent is dropped loudly.
    assert.deepEqual(
      h.logs.filter(([, msg]) => /history wipe not on the server/.test(msg)),
      [
        [
          sent === false ? "info" : "warn",
          "[protected] history wipe not on the server: dropped",
        ],
      ],
      `sent ${sent}`,
    );
  }
});

test("S4 wipeHistory R-W4-28: another owner flow that finds its stored wipe list on the server finishes it and carries on over the wiped list", async () => {
  const held = heldHistory();
  const wipeList = wipeListOver(held);
  const server = historyServer({ list: wipeList });
  const h = historyHarness(server);
  h.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 1, op: "wipe", signed: wipeList, sent: true }),
  );
  await setSeats(h.ops, h.port, CH, [ME], 5, "left the team");
  assert.deepEqual(h.trace, [
    // the stored wipe list: read back, landed, verified
    SEATS_GET,
    SEATS_GET,
    VERIFY,
    "e2ee_text_state",
    // the unseat, on top of it
    SEATS_GET,
    VERIFY,
    SIGN,
    SEATS_PUT,
    SEATS_GET,
    VERIFY,
    "e2ee_text_state",
  ]);
  assert.equal(posts(h).length, 0);
  assert.equal(verifiedBody(h), wipeList.body);
  assert.deepEqual(signArgs(h)[0].serverList, {
    version: 3,
    body: wipeList.body,
  });
  assert.equal(server.state.list?.version, 4);
  assert.equal(lineOf(server.state.list!.body, "pre_history"), "wiped");
  assert.equal(h.store.size, 0);
});

test("S4 wipeHistory: a plain InvalidOperation is wipe_refused, any other refusal keeps its type, and the bytes are used up", async () => {
  const refused = historyHarness(
    historyServer({
      list: heldHistory(),
      wipePosts: [res(400, { type: "InvalidOperation" })],
    }),
  );
  await assert.rejects(wipeHistory(refused.ops, refused.port, CH), {
    source: "client",
    reason: "wipe_refused",
  });
  assert.equal(posts(refused).length, 1);
  assert.equal(refused.store.size, 0);

  _resetOwnerFlowsForTest();
  const other = historyHarness(
    historyServer({
      list: heldHistory(),
      wipePosts: [res(403, { type: "NotOwner" })],
    }),
  );
  await assert.rejects(wipeHistory(other.ops, other.port, CH), {
    source: "server",
    status: 403,
    type: "NotOwner",
  });
  assert.equal(other.store.size, 0);
});

test("S4 wipeHistory: already wiped is done with nothing signed or sent; a declined dialog or a list not signed wiped stores nothing", async () => {
  const done = historyHarness(
    historyServer({ list: heldHistory({ pre: "wiped" }) }),
  );
  await wipeHistory(done.ops, done.port, CH);
  assert.deepEqual(done.trace, [SEATS_GET, VERIFY]);

  _resetOwnerFlowsForTest();
  const rollback = historyHarness(historyServer({ list: heldHistory() }), {
    sign: () => {
      throw { type: "seat_list_rollback", channel_id: CH };
    },
  });
  await wipeHistory(rollback.ops, rollback.port, CH);
  assert.equal(posts(rollback).length, 0);
  assert.equal(rollback.storeWrites, 0);

  _resetOwnerFlowsForTest();
  const declined = historyHarness(historyServer({ list: heldHistory() }), {
    sign: () => {
      throw { type: "declined" };
    },
  });
  await assert.rejects(wipeHistory(declined.ops, declined.port, CH), {
    source: "native",
    error: { type: "declined" },
  });
  assert.equal(posts(declined).length, 0);
  assert.equal(declined.storeWrites, 0);

  _resetOwnerFlowsForTest();
  const kept = historyHarness(historyServer({ list: heldHistory() }), {
    sign: (a) => signedFor({ ...a, preHistory: "kept" }),
  });
  await assert.rejects(wipeHistory(kept.ops, kept.port, CH), {
    source: "client",
    reason: "publish_refused",
  });
  assert.equal(posts(kept).length, 0, "a list not signed wiped is never sent");
  assert.equal(kept.storeWrites, 0);
});

test("S4 flag: with history_setting off, absent, or without formats_v2, protect with history, setHistory and wipeHistory are refused before any request", async () => {
  for (const over of [
    { historySetting: false, formatsV2: true },
    { historySetting: true, formatsV2: false },
    "absent",
  ] as const) {
    _resetOwnerFlowsForTest();
    const h = historyHarness(
      historyServer({ list: heldHistory() }),
      over === "absent" ? {} : over,
    );
    if (over === "absent") {
      delete (h.port as { historySetting?: unknown }).historySetting;
    }
    const refused = { source: "client", reason: "history_setting_off" };
    const label = JSON.stringify(over);
    await assert.rejects(
      protect(h.ops, h.port, CH, [BOB], 5, KEPT),
      refused,
      label,
    );
    await assert.rejects(
      protect(h.ops, h.port, CH, [BOB], 5, WIPED),
      refused,
      label,
    );
    await assert.rejects(setHistory(h.ops, h.port, CH, true), refused, label);
    await assert.rejects(setHistory(h.ops, h.port, CH, false), refused, label);
    await assert.rejects(wipeHistory(h.ops, h.port, CH), refused, label);
    assert.equal(h.trace.length, 0, `${label}: no request, no native call`);
    assert.equal(h.storeWrites, 0);
    assert.ok(h.logs.some(([level]) => level === "error"));
  }
});

// ---------------------------------------------------------------------------
// Owner recovery
// ---------------------------------------------------------------------------

const GONE_DEV = "bb".repeat(16);
/** The lost device's group (generation 2) and the one that replaces it. */
const G_LOST = await textGroupId(CH, 2);
const G_NEXT = await textGroupId(CH, 3);
/** The id of the channel's first group under a list without a salt. */
const G_FIRST = await textGroupId(CH, 0);
/** The two answers of shells that do not know `id_refused`. */
const UNKNOWN_REASON = {
  tauri:
    "invalid args `reason` for command `e2ee_text_mark_left`: unknown variant `id_refused`, expected one of `not_member`, `not_found`, `catch_up_failed`",
  electron: { type: "invalid_argument", field: "args" },
} as const;

const marks = (w: { h: Harness }) =>
  cmds(w.h, "e2ee_text_mark_left").map((c) => c.args);
const posts2 = (w: { h: Harness }) =>
  w.h.calls.filter((c) => c.method === "POST").length;
const wrongIdReply = () =>
  res(400, {
    type: "FailedValidation",
    error: "group id does not derive from the channel and generation",
  });
const SEATS_URL = `/channels/${CH}/seats`;
const GROUP_URL = `/mls/channels/${CH}/text_group`;

const RECOVER = {
  preview: "e2ee_text_seat_list_recover_preview",
  commit: "e2ee_text_seat_list_recover_commit",
  abandon: "e2ee_text_seat_list_recover_abandon",
} as const;

/** The list the lost device left, at version 4. */
const lostList = (over: Partial<SignedSeatList> = {}): SignedSeatList =>
  genesis({
    version: 4,
    body: "sloga-seat-list-v2\nversion:4",
    signature: "LOST",
    signer_device_id: GONE_DEV,
    ...over,
  });

/**
 * A server and an engine that answer as the real ones do for one channel:
 * the engine keeps a record from the commit until a verify or an abandon.
 */
interface World {
  h: Harness;
  /**
   * The group this device holds. `landed`: the server took its create; the
   * id is the same either way, whichever device's create arrived.
   */
  leaf: {
    group_id: string;
    generation: number;
    epoch: number;
    landed: boolean;
  } | null;
  /** Commits of the server's group that were fed to another one. */
  broken: number;
  clock: number;
  /** What the server serves. */
  list: SignedSeatList;
  handovers: unknown[];
  group: Record<string, unknown> | null;
  /** The engine's pending recovery. */
  record: SignedSeatList | null;
  /** The engine's own list. */
  held: SignedSeatList | null;
  sessionId: string | null;
  offered: boolean;
  /** Fails the next verifies with these, before they do anything. */
  verifyFails: unknown[];
  /** Overrides, by command or `METHOD path`. */
  over: Record<string, ((n: number) => unknown) | undefined>;
  /** Refuses (or drops) the PUT; `landed` keeps the list first. */
  put: { landed: boolean; reply: Reply }[];
  members: unknown[];
  users: Record<string, Reply>;
  listing: { listing: unknown[]; stale?: boolean } | Error;
  seats: string[];
  /** The people native says the server's list no longer has. */
  missing: string[] | null;
  /** What native says of the list it holds, over the default. */
  review: Record<string, unknown>;
  /** The names the app still knows of people it asked nobody about. */
  cached: Record<string, string>;
  created: [string, number][];
  createFails: unknown[];
  reviews: RecoveryReviewRequest[];
  keep: ((r: RecoveryReviewRequest) => readonly string[] | null) | null;
  signing: boolean[];
  noted: [number, readonly string[]][];
  released: string[];
  cancels: number;
  signs: number;
  abort: AbortController;
  /** Store state seen at each verify: whether the entry was still there. */
  entryAtVerify: boolean[];
  run(): Promise<RecoveryResult>;
  settle(body?: unknown): ReturnType<typeof settleRecovery>;
  entry(): Record<string, unknown> | null;
}

const PENDING_COMMIT = "e2ee_text_pending_commit";

const deviceRow = (id: string, name: string | null = null) => ({
  device_id: id,
  ed25519_key: `K-${id.slice(0, 2)}`,
  ...(name === null ? {} : { session_name: name }),
});

function world(over: Partial<World> = {}): World {
  const held = (): TextChannelState =>
    nativeState(
      w.leaf === null ? [] : [{ user_id: ME, device_id: MY_DEV }],
      w.leaf === null
        ? { group_id: null, generation: null, epoch: null, state: "none" }
        : {
            group_id: w.leaf.group_id,
            generation: w.leaf.generation,
            epoch: w.leaf.epoch,
          },
    );
  const counts = new Map<string, number>();
  const nth = (k: string) => {
    counts.set(k, (counts.get(k) ?? 0) + 1);
    return counts.get(k)!;
  };
  const same = (a: SignedSeatList | null, b: { body: unknown } | null) =>
    a !== null && b !== null && a.body === b.body;
  const w: World = {
    leaf:
      over.group === null
        ? null
        : { group_id: G_LOST, generation: 2, epoch: 1, landed: true },
    broken: 0,
    clock: 1_700_000_000_000,
    h: null as unknown as Harness,
    list: lostList(),
    handovers: [],
    group: {
      group_id: G_LOST,
      generation: 2,
      current_epoch: 1,
      signer_lost: { user_id: ME, device_id: GONE_DEV, cause: "device_revoked" },
    },
    record: null,
    held: null,
    sessionId: "S1",
    offered: true,
    verifyFails: [],
    over: {},
    put: [],
    members: [
      { _id: ME, username: "me", discriminator: "0001", display_name: "Me" },
      { _id: BOB, username: "bob", discriminator: "0002" },
    ],
    users: {},
    listing: { listing: [deviceRow(MY_DEV, "This PC")] },
    seats: [ME, BOB],
    missing: null,
    review: {},
    cached: {},
    created: [],
    createFails: [],
    reviews: [],
    keep: null,
    signing: [],
    noted: [],
    released: [],
    cancels: 0,
    signs: 0,
    abort: new AbortController(),
    entryAtVerify: [],
    run: async () =>
      recoverChannel(w.h.ops, port, CH, {
        signal: w.abort.signal,
        retryBudget: 2,
        review: async (r) => {
          w.reviews.push(r);
          w.h.trace.push("review");
          return w.keep === null ? r.review.seats : w.keep(r);
        },
        released: () => w.released,
        noteReleased: (v, users) => void w.noted.push([v, users]),
        createGroup: async (supersedes, generation) => {
          w.h.trace.push("createGroup");
          w.created.push([supersedes, generation]);
          // Native makes it first, so a create that fails leaves it behind.
          const fail = w.createFails.shift();
          const made = { group_id: G_NEXT, generation: generation + 1 };
          w.leaf = { ...made, epoch: 0, landed: fail === undefined };
          if (fail !== undefined) throw fail;
          w.group = { ...made, current_epoch: 0 };
        },
        signing: (on) => void w.signing.push(on),
      }),
    settle: (body) => settleRecovery(w.h.ops, port, CH, body),
    entry: () => {
      const s = w.h.store.get(publishStoreKey(ME, CH));
      return s === undefined ? null : (JSON.parse(s) as Record<string, unknown>);
    },
    ...over,
  };
  const answer = (key: string, real: () => unknown): unknown => {
    const f = w.over[key];
    const o = f?.(nth(key));
    return o === undefined ? real() : o;
  };
  const verify = (args: Record<string, unknown>): unknown => {
    const l = args.list as SignedSeatList;
    w.entryAtVerify.push(w.entry() !== null);
    if (w.verifyFails.length > 0) throw w.verifyFails.shift();
    answer("verify", () => null);
    // Another list at or past the record's, before any group is looked at.
    if (
      w.record !== null &&
      !same(w.record, l) &&
      w.list.version >= w.record.version
    ) {
      w.record = null;
      rollBack();
      throw { type: "recovery_superseded", channel_id: CH };
    }
    if (w.leaf !== null) {
      if (args.asOfGroupId === null) {
        throw { type: "malformed_text_payload", reason: "structure" };
      }
      if (args.asOfGroupId !== w.leaf.group_id) {
        throw (args.asOfGeneration as number) > w.leaf.generation
          ? { type: "mls_group_not_found", group_id: args.asOfGroupId }
          : { type: "seat_list_behind", channel_id: CH, have: 0, need: 0 };
      }
      if (w.leaf.epoch < (args.asOfEpoch as number)) {
        throw {
          type: "mls_epoch_gap",
          group_id: w.leaf.group_id,
          expected: w.leaf.epoch + 1,
          got: args.asOfEpoch,
        };
      }
    }
    if (same(w.record, l)) {
      w.held = w.record;
      w.record = null;
    }
    return verdict(w.seats, w.list.version);
  };
  const rollBack = () => {
    if (w.leaf !== null && !w.leaf.landed && w.leaf.epoch === 0) w.leaf = null;
  };
  w.h = harness({
    routes: {
      [`GET ${SEATS_URL}`]: () =>
        answer("GET seats", () =>
          res(200, {
            ...seatsBody(
              listOf(w.list, w.handovers),
              (w.group?.current_epoch as number | undefined) ?? null,
              (w.group?.group_id as string | undefined) ?? null,
            ),
            as_of_generation: w.group?.generation,
          }),
        ) as Reply,
      [`GET ${GROUP_URL}`]: () =>
        answer("GET group", () =>
          w.group === null
            ? res(404, { type: "NotFound" })
            : res(200, w.group),
        ) as Reply,
      "GET /servers/01SERVER/members": () =>
        answer("GET members", () =>
          res(200, { members: [], users: w.members }),
        ) as Reply,
      ...Object.fromEntries(
        [ME, BOB, "01USERCAT00000000000000000", "01USERDAN00000000000000000"].map(
          (id) => [`GET /users/${id}`, () => w.users[id] ?? res(404)],
        ),
      ),
      [`PUT ${SEATS_URL}`]: (c) => {
        const step = w.put.shift() ?? { landed: true, reply: res(200) };
        const sent = c.body as Record<string, string>;
        if (step.landed) {
          w.list = {
            version: w.list.version + 1,
            body: sent.body,
            signature: sent.signature,
            signer_user_id: ME,
            signer_device_id: sent.signer_device_id,
          };
          if (w.group !== null) delete w.group.signer_lost;
        }
        return step.reply;
      },
      "POST /mls/groups": (c) =>
        answer("POST group", () => {
          const b = c.body as { group_id: string; generation: number };
          w.group = {
            group_id: b.group_id,
            generation: b.generation,
            current_epoch: 0,
          };
          if (w.leaf !== null) w.leaf.landed = true;
          return res(200, { result: "Created" });
        }) as Reply,
    },
    invoke: {
      e2ee_text_state: () =>
        answer("state", () => ({
          ...held(),
          ...(w.record === null ? {} : { recovery_pending: true }),
        })),
      e2ee_text_seat_list_verify: verify,
      [PENDING_COMMIT]: () => answer(PENDING_COMMIT, () => null),
      e2ee_text_mark_left: () =>
        answer("mark_left", () => {
          w.leaf = null;
          return null;
        }),
    },
    state: {},
  });
  const recovery: ProtectedRecoveryPort = {
    invoke: (async (cmd: string, args: Record<string, unknown>) => {
      w.h.invokes.push({ cmd, args });
      w.h.trace.push(cmd);
      return answer(cmd, () => {
        if (cmd === RECOVER.preview) {
          if (w.record !== null) {
            return { outcome: "pending", signed: w.record, reason: "R" };
          }
          return {
            outcome: "review",
            token: `T${nth("token")}`,
            row: 5,
            signer_known: true,
            signer_user_id: ME,
            signer_device_id: GONE_DEV,
            base_version: w.list.version,
            version: w.list.version + 1,
            seats: w.seats,
            added: [],
            ...(w.missing === null
              ? {}
              : {
                  row: 8,
                  held_version: 1,
                  held_device_cap: 5,
                  missing: w.missing,
                }),
            this_device_id: MY_DEV,
            device_cap: 5,
            served_device_cap: 5,
            history_hidden: false,
            format: 2,
            ...w.review,
          };
        }
        if (cmd === RECOVER.commit) {
          w.signs++;
          w.record = genesis({
            version: w.list.version + 1,
            body: `sloga-seat-list-v2\nversion:${w.list.version + 1}\nn:${w.signs}`,
            signature: `OWN${w.signs}`,
          });
          return { signed: w.record, reason: "Removed while recovering" };
        }
        const l = (args.input as { list: SignedSeatList }).list;
        if (w.record === null) return { outcome: "none" };
        if (same(w.record, l)) {
          w.held = w.record;
          w.record = null;
          return { outcome: "adopted", verdict: verdict(w.seats) };
        }
        w.record = null;
        rollBack();
        return { outcome: "abandoned", group: "kept" };
      });
    }) as ProtectedRecoveryPort["invoke"],
    cancel: () => void w.cancels++,
    offered: () => w.offered && w.sessionId !== null,
    ask: async () => w.offered && w.sessionId !== null,
    advertised: () => w.offered,
    sessionId: () => w.sessionId,
    publishKeys: async () => undefined,
  };
  const port: ProtectedTextPort = Object.assign(w.h.port, {
    recovery,
    ownDeviceListing: async () => {
      if (w.listing instanceof Error) throw w.listing;
      return { hash: "h", ...w.listing };
    },
    displayNames: (ids: string[]) =>
      ids.flatMap((user_id) =>
        user_id in w.cached ? [{ user_id, name: w.cached[user_id] }] : [],
      ),
    now: () => w.clock,
    sleep: async (ms: number) => {
      w.h.sleeps.push(ms);
      w.clock += ms;
    },
  });
  w.h.ops.stateOf = () => ({
    channelId: CH,
    native: held(),
    seats: null,
    serverGroup: null,
    publishInFlight: false,
    ownerChangePending: false,
  });
  w.h.ops.catchUp = async (ch, toEpoch, groupId) => {
    w.h.opsLog.push(["catchUp", ch, toEpoch, groupId]);
    if (w.leaf?.landed !== true || w.leaf.group_id !== groupId) {
      w.broken++;
      throw { source: "client", reason: "catch_up_incomplete" };
    }
    w.leaf.epoch = toEpoch;
  };
  return w;
}

/** Another session's first read of a sent list, and the wait after it. */
async function firstRead(w: World): Promise<void> {
  assert.deepEqual(await w.settle(), { kind: "waiting" });
  w.clock += RECOVERY_END_DELAY_MS;
}

test("recovery: a list that can't be stored makes no group and is not sent; it goes out once it can be", async () => {
  for (const group of [undefined, null]) {
    const w = world(group === null ? { group } : {});
    const mend = breakStore(w.h);
    await assert.rejects(w.run(), NOT_STORED);
    assert.deepEqual(w.created, []);
    assert.equal(puts(w.h).length, 0);
    mend();
    assert.deepEqual(await w.run(), { kind: "done" });
    assert.equal(w.signs, 1, "the same list");
    assert.equal(puts(w.h).length, 1);
  }
});

/** This device made its replacement group and the server never got it. */
async function groupNotSent(): Promise<World> {
  const w = world({ createFails: [{ source: "transport" }] });
  assert.deepEqual(await w.run(), { kind: "pending", why: "network" });
  assert.equal(w.leaf?.landed, false);
  assert.equal(w.leaf?.group_id, G_NEXT);
  return w;
}

test("recovery: another device recovered in a group with the id of the one this device never sent: ended, and no commit of it is fetched", async () => {
  for (const [name, fails] of [
    ["superseded", []],
    [
      "owner_changed",
      [{ type: "owner_changed", same_user: true, signer_device_id: "cc" }],
    ],
  ] as [string, unknown[]][]) {
    for (const how of ["settle", "resume", "discard"] as const) {
      const w = await groupNotSent();
      // The same channel, generation and salt: the same id, now at epoch 1.
      w.group = { group_id: G_NEXT, generation: 3, current_epoch: 1 };
      w.list = lostList({
        version: 5,
        body: "other",
        signature: "OTHER",
        signer_device_id: "cc".repeat(16),
      });
      w.verifyFails = [...fails];
      if (how === "settle") {
        assert.notEqual((await w.settle()).kind, "retry", name);
      } else if (how === "resume") {
        assert.deepEqual(await w.run(), { kind: "superseded" });
        assert.equal(w.signs, 1, "nothing is signed over the other list");
      } else {
        assert.deepEqual(await discardRecovery(w.h.ops, w.h.port, CH), {
          discarded: true,
        });
      }
      assert.equal(w.broken, 0, `${name} ${how}`);
      assert.equal(w.record, null, `${name} ${how}`);
      assert.equal(w.entry(), null, `${name} ${how}`);
      assert.equal(w.leaf, null, "native took its own group back");
      _resetOwnerFlowsForTest();
    }
  }
});

test("recovery read-back: this device's own list in its own group that moved on is caught up once native asks", async () => {
  const w = await sentUnanswered(true);
  w.group = { ...w.group, current_epoch: 3 };
  assert.deepEqual(await w.settle(), { kind: "landed" });
  assert.deepEqual(
    w.h.trace.filter((t) => t === "e2ee_text_seat_list_verify").length,
    2,
  );
  assert.deepEqual(
    w.h.opsLog.filter(([name]) => name !== "settleOlderStages"),
    [["catchUp", CH, 3, G_NEXT]],
  );
  assert.equal(w.broken, 0);
});

test("recovery read-back: every native answer is either passing or definite, and only the listed ones pass", async () => {
  assert.deepEqual(
    [...RECOVERY_PASSING_TAGS].sort(),
    [
      "busy",
      "mls_epoch_gap",
      "not_enabled",
      "protector",
      "protector_locked",
      "storage",
    ],
  );
  for (const type of [...NATIVE_ERROR_TAGS, "not_known_here"]) {
    const over = {
      verify: () => {
        throw { type };
      },
    };
    const passes = (RECOVERY_PASSING_TAGS as string[]).includes(type);
    const w = await sentUnanswered(true);
    w.over = over;
    const s = await w.settle();
    const want =
      type === "seat_list_equivocation"
        ? { kind: "retry", why: "handovers_changed" }
        : passes
          ? { kind: "retry", why: "unanswered" }
          : { kind: "refused", error: { source: "native", error: { type } } };
    assert.deepEqual(s, want, type);
    assert.notEqual(w.record, null, type);
    assert.notEqual(w.entry(), null, "a list on the server is never dropped");
    // The owner's click says it too, instead of "still checking".
    if (s.kind === "refused") {
      await assert.rejects(w.run(), { source: "native" }, type);
    }
    // The same through the call that gives a record up.
    const b = await sentUnanswered(false);
    b.sessionId = "S2";
    await firstRead(b);
    b.over = {
      [RECOVER.abandon]: () => {
        throw { type };
      },
    };
    assert.equal((await b.settle()).kind, passes ? "retry" : "refused", type);
    _resetOwnerFlowsForTest();
  }
  // A shell without the command has none tomorrow either.
  const off = await sentUnanswered(false);
  off.sessionId = "S2";
  await firstRead(off);
  off.over = {
    [RECOVER.abandon]: () => {
      throw { source: "client", reason: "recovery_unavailable" };
    },
  };
  assert.equal((await off.settle()).kind, "refused");
});

test("recovery: no open group while this device holds the first one it made: the owner's run sends it, a read-back never does", async () => {
  const w = await heldFirst();
  assert.equal((await w.settle()).kind, "refused");
  const posts = () => w.h.calls.filter((c) => c.method === "POST");
  assert.equal(posts().length, 0);
  assert.deepEqual(await w.run(), { kind: "done" });
  assert.deepEqual(posts().map((c) => c.body), [
    {
      group_id: G_FIRST,
      channel_id: CH,
      device_id: MY_DEV,
      supersedes: null,
      kind: "Text",
      generation: 0,
      protocol: TEXT_PROTOCOL,
    },
  ]);
  assert.equal(w.record, null);
  assert.equal(w.entry(), null);
  assert.equal(cmds(w.h, "e2ee_text_mark_left").length, 0);
  _resetOwnerFlowsForTest();
  // Refused by the server: said, nothing changed.
  const no = await heldFirst();
  for (const [status, type, error] of [
    [403, "FeatureDisabled", undefined],
    [401, "InvalidSession", undefined],
    [429, "InSlowmode", undefined],
    [400, "InvalidOperation", undefined],
    [400, "FailedValidation", "device_id must be 128 bits of lowercase hex"],
    [500, "InternalError", undefined],
  ] as const) {
    no.over["POST group"] = () => res(status, { type, error });
    await assert.rejects(no.run(), { source: "server", type }, type);
    assert.notEqual(no.record, null, type);
    assert.equal(no.leaf?.group_id, G_FIRST, type);
  }
  assert.equal(cmds(no.h, "e2ee_text_mark_left").length, 0);
  _resetOwnerFlowsForTest();
  // No group of that id can be made there. Native follows the list first,
  // measured from the held group's own beginning, and then removes the group.
  const now = await wrongId();
  assert.deepEqual(await now.run(), { kind: "done" });
  assert.deepEqual(marks(now), [{ groupId: G_FIRST, reason: "id_refused" }]);
  assert.equal(now.left(), false);
  assert.equal(now.record, null);
  assert.equal(now.entry(), null);
  const verified = cmds(now.h, "e2ee_text_seat_list_verify").at(-1)!.args;
  assert.deepEqual(
    [verified.asOfEpoch, verified.asOfGroupId, verified.asOfGeneration],
    [0, G_FIRST, 0],
  );
  assert.equal(
    now.h.trace.lastIndexOf("e2ee_text_seat_list_verify") <
      now.h.trace.indexOf("e2ee_text_mark_left"),
    true,
    "never while the recovery is pending",
  );
  // A shell that does not know the reason: the older one, and only then.
  // Native makes no first group after that, so the run does not say done.
  for (const shell of ["tauri", "electron"] as const) {
    const old = await wrongId(shell);
    assert.deepEqual(await old.run(), { kind: "no_group" }, shell);
    assert.deepEqual(
      marks(old),
      [
        { groupId: G_FIRST, reason: "id_refused" },
        { groupId: G_FIRST, reason: "not_found" },
      ],
      shell,
    );
    assert.equal(old.record, null);
    assert.equal(old.entry(), null);
  }
  // Any other answer: nothing else is tried, and the group stays as it is.
  for (const answer of [
    { type: "storage", code: "x" },
    { type: "busy" },
    { type: "invalid_argument", field: "group_id" },
    { type: "mls_group_not_found", group_id: G_FIRST },
    "database is locked",
  ]) {
    const kept = await wrongId(answer);
    assert.deepEqual(await kept.run(), { kind: "done" });
    assert.deepEqual(marks(kept), [
      { groupId: G_FIRST, reason: "id_refused" },
    ]);
    assert.equal(kept.leaf?.group_id, G_FIRST);
  }
  // The read after it was lost: nothing was told, the next run does it all.
  const cut = await wrongId();
  cut.over["GET seats"] = () =>
    posts2(cut) > 0 ? "transport" : undefined;
  assert.deepEqual(await cut.run(), { kind: "pending", why: "network" });
  assert.deepEqual(marks(cut), []);
  assert.equal(cut.leaf?.group_id, G_FIRST);
  assert.notEqual(cut.record, null);
  delete cut.over["GET seats"];
  assert.deepEqual(await cut.run(), { kind: "done" });
  assert.deepEqual(marks(cut), [{ groupId: G_FIRST, reason: "id_refused" }]);
  // A group was opened meanwhile: the server's own position counts, never
  // the held group's.
  const met = await wrongId();
  const other = await textGroupId(CH, 5);
  met.over["GET seats"] = () =>
    posts2(met) > 0
      ? res(200, {
          ...seatsBody(listOf(met.list), 2, other),
          as_of_generation: 5,
        })
      : undefined;
  await assert.rejects(met.run(), { source: "native" });
  assert.equal(
    cmds(met.h, "e2ee_text_seat_list_verify").at(-1)!.args.asOfGroupId,
    other,
  );
  assert.deepEqual(marks(met), []);
  // Another list won in between: said, and the group is still named.
  const lost = await wrongId();
  lost.over["GET seats"] = () => {
    if (posts2(lost) > 0 && lost.list.signature !== "OTHER") {
      lost.list = lostList({
        version: 6,
        body: "other",
        signature: "OTHER",
        signer_device_id: "cc".repeat(16),
      });
    }
    return undefined;
  };
  assert.deepEqual(await lost.run(), { kind: "superseded" });
  assert.deepEqual(marks(lost).at(-1), {
    groupId: G_FIRST,
    reason: "id_refused",
  });
  // An open group is there to join, or was not read: no such claim, and a
  // read that failed is no failure of a recovery that landed.
  const open = await wrongId("tauri");
  open.over["GET group"] = () =>
    open.leaf === null
      ? res(200, { group_id: G_NEXT, generation: 1, current_epoch: 0 })
      : undefined;
  assert.deepEqual(await open.run(), { kind: "done" });
  for (const reply of [res(503), res(403), "transport"] as Reply[]) {
    const unread = await wrongId("tauri");
    unread.over["GET group"] = () => (unread.leaf === null ? reply : undefined);
    assert.deepEqual(await unread.run(), { kind: "done" });
    assert.equal(unread.record, null);
    assert.equal(unread.entry(), null);
  }
  const noState = await wrongId("tauri");
  const state = noState.over.state!;
  noState.over.state = (n) => {
    if (noState.leaf === null && noState.record === null) {
      throw { type: "storage", code: "x" };
    }
    return state(n);
  };
  assert.deepEqual(await noState.run(), { kind: "done" });
});

/**
 * This device's recovery, with no open group and the first group it made
 * still held (`at`).
 */
async function heldFirst(): Promise<World> {
  const w = world({
    group: null,
    put: [true, false, false].map((landed) => ({
      landed,
      reply: "transport",
    })),
  });
  assert.deepEqual(await w.run(), { kind: "pending", why: "network" });
  w.leaf = { group_id: G_FIRST, generation: 0, epoch: 0, landed: false };
  w.over = {
    state: () => ({
      ...nativeState([{ user_id: ME, device_id: MY_DEV }]),
      group_id: w.leaf!.group_id,
      generation: 0,
      epoch: 0,
      ...(w.record === null ? {} : { recovery_pending: true }),
    }),
  };
  w.h.calls.length = 0;
  return w;
}

/**
 * The same on a server that makes no group of that id. Native removes the
 * group for `id_refused` only while no recovery is pending; it moves it to
 * `left` otherwise, and keeps such a one for good. `shell`: what a shell
 * that can't do it answers.
 */
async function wrongId(
  shell: keyof typeof UNKNOWN_REASON | "new" | object | (string & {}) = "new",
): Promise<World & { left(): boolean }> {
  _resetOwnerFlowsForTest();
  const w = await heldFirst();
  let left = false;
  w.over["POST group"] = wrongIdReply;
  const active = w.over.state!;
  w.over.state = (n) =>
    w.leaf !== null
      ? active(n)
      : {
          ...nativeState(
            [],
            left
              ? { group_id: G_FIRST, epoch: 0, state: "left" }
              : { group_id: null, generation: null, epoch: null, state: "none" },
          ),
          ...(w.record === null ? {} : { recovery_pending: true }),
        };
  w.over.mark_left = () => {
    const { reason } = cmds(w.h, "e2ee_text_mark_left").at(-1)!.args;
    if (reason === "id_refused" && shell !== "new") {
      throw UNKNOWN_REASON[shell as "tauri"] ?? shell;
    }
    left ||= reason !== "id_refused" || w.record !== null;
    w.leaf = null;
    return null;
  };
  return Object.assign(w, { left: () => left });
}

test("unknownLeftReason: the two answers of an older shell, and nothing near them", () => {
  assert.equal(unknownLeftReason(UNKNOWN_REASON.tauri), true);
  assert.equal(unknownLeftReason(UNKNOWN_REASON.electron), true);
  assert.equal(
    unknownLeftReason({ source: "native", error: UNKNOWN_REASON.electron }),
    true,
  );
  for (const e of [
    "invalid args `groupId` for command `e2ee_text_mark_left`: missing",
    "Command e2ee_text_mark_left not found",
    "unknown variant `id_refused`",
    "",
    null,
    undefined,
    new Error("invalid args `reason`: unknown variant"),
    { type: "invalid_argument", field: "group_id" },
    { type: "invalid_argument", field: "name" },
    { type: "invalid_argument" },
    { type: "busy" },
    { source: "transport" },
    { source: "client", reason: "not_allowed" },
  ]) {
    assert.equal(unknownLeftReason(e), false, JSON.stringify(e));
  }
});

/** This device's own list with a salt, held and served, and no open group. */
async function staleFirst(
  state: "active" | "left" = "active",
): Promise<World & { row: "active" | "left" | null; pending: boolean }> {
  _resetOwnerFlowsForTest();
  const w = Object.assign(world({ group: null }), {
    row: state as "active" | "left" | null,
    pending: false,
  });
  w.list = genesis({
    version: 5,
    body: "sloga-seat-list-v2\nversion:5",
    signature: "OWN",
  });
  w.over = {
    "POST group": wrongIdReply,
    state: () => ({
      ...nativeState(
        w.row === "active" ? [{ user_id: ME, device_id: MY_DEV }] : [],
        w.row === null
          ? { group_id: null, generation: null, epoch: null, state: "none" }
          : { group_id: G_FIRST, generation: 0, epoch: 0, state: w.row },
      ),
      seat_list: {
        version: 5,
        signer_user_id: ME,
        signer_device_id: MY_DEV,
        seats: [ME, BOB],
        device_cap: 5,
        issued_at: 0,
      },
      ...(w.pending ? { recovery_pending: true } : {}),
    }),
    mark_left: () => {
      const { reason } = cmds(w.h, "e2ee_text_mark_left").at(-1)!.args;
      w.row = reason === "id_refused" ? null : "left";
      return null;
    },
  };
  return w;
}

test("freeFirstGroup: a first group the server makes under no circumstances is removed, active or left before", async () => {
  for (const state of ["active", "left"] as const) {
    const w = await staleFirst(state);
    assert.equal(await freeFirstGroup(w.h.ops, w.h.port, CH), "freed");
    assert.deepEqual(marks(w), [{ groupId: G_FIRST, reason: "id_refused" }]);
    assert.deepEqual(
      w.h.calls.map((c) => c.method),
      ["GET", "GET", "POST"],
      "the server was asked first",
    );
    assert.equal(
      (w.h.calls.at(-1)!.body as { group_id: string }).group_id,
      G_FIRST,
    );
  }
  // An older shell: the group is left, and the answer says so.
  const old = await staleFirst();
  const mark = old.over.mark_left!;
  old.over.mark_left = (n) => {
    const { reason } = cmds(old.h, "e2ee_text_mark_left").at(-1)!.args;
    if (reason === "id_refused") throw UNKNOWN_REASON.electron;
    return mark(n);
  };
  assert.equal(await freeFirstGroup(old.h.ops, old.h.port, CH), "kept");
  assert.equal(old.row, "left");
});

test("the server's refusal of a group id: the bytes the backend's groups_create.rs sends", () => {
  assert.equal(
    WRONG_GROUP_ID_REFUSAL,
    "group id does not derive from the channel and generation",
  );
});

test("freeFirstGroup: nothing is asked or told for any other group, list or answer", async () => {
  const stateWith = (over: Record<string, unknown>) => (w: World) => {
    const real = w.over.state!;
    w.over.state = (n) => ({ ...(real(n) as object), ...over });
  };
  // `kept` only where nothing that is still on its way can change it.
  const cases: [string, "kept" | "retry", boolean, (w: World) => void][] = [
    ["a recovery is pending", "retry", false, stateWith({ recovery_pending: true })],
    ["no group", "retry", false, stateWith({ group_id: null })],
    ["a later generation", "kept", false, stateWith({ generation: 1 })],
    ["it moved on", "kept", false, stateWith({ epoch: 1 })],
    ["poisoned", "kept", false, stateWith({ state: "poisoned" })],
    ["somebody else is in it", "kept", false, stateWith({
      members: nativeState([
        { user_id: ME, device_id: MY_DEV },
        { user_id: BOB, device_id: "b" },
      ]).members,
    })],
    ["an id with a salt", "kept", false, stateWith({ group_id: G_NEXT })],
    ["no list held", "retry", false, stateWith({ seat_list: null })],
    ["another version is held", "retry", false, stateWith({
      seat_list: { version: 4, signer_user_id: ME, signer_device_id: MY_DEV },
    })],
    ["a list of another device is held", "retry", false, stateWith({
      seat_list: { version: 5, signer_user_id: ME, signer_device_id: GONE_DEV },
    })],
    ["a list without a salt is served", "kept", false, (w) => {
      w.list = { ...w.list, body: "sloga-seat-list-v1\nversion:5" };
    }],
    ["another device's list is served", "retry", false, (w) => {
      w.list = { ...w.list, signer_device_id: GONE_DEV };
    }],
    ["there is an open group", "retry", false, (w) => {
      w.group = { group_id: G_NEXT, generation: 3, current_epoch: 0 };
    }],
    ["the group read is newer than the list read", "retry", false, (w) => {
      w.over["GET group"] = () =>
        res(200, { group_id: G_NEXT, generation: 3, current_epoch: 0 });
    }],
    ["the state can't be read", "retry", false, (w) => {
      w.over.state = () => {
        throw { type: "storage", code: "x" };
      };
    }],
    ["the seats can't be read", "retry", false, (w) => {
      w.over["GET seats"] = () => "transport";
    }],
    ["the group can't be read", "retry", false, (w) => {
      w.over["GET group"] = () => res(503);
    }],
    ["a 404 that is not the server's own answer", "retry", false, (w) => {
      w.over["GET group"] = () => res(404);
    }],
    ["the server took it after all", "retry", true, (w) => {
      w.over["POST group"] = undefined;
    }],
    ["another refusal", "retry", true, (w) => {
      w.over["POST group"] = () =>
        res(400, { type: "FailedValidation", error: "device_id" });
    }],
    ["no answer", "retry", true, (w) => {
      w.over["POST group"] = () => "transport";
    }],
  ];
  for (const [name, want, asked, change] of cases) {
    const w = await staleFirst();
    change(w);
    assert.equal(await freeFirstGroup(w.h.ops, w.h.port, CH), want, name);
    assert.equal(posts2(w) > 0, asked, name);
    assert.deepEqual(marks(w), [], name);
  }
  // Native could not do it: asked again another time, also about a group
  // that had been left before.
  for (const state of ["active", "left"] as const) {
    for (const error of [{ type: "busy" }, { type: "storage", code: "x" }]) {
      const busy = await staleFirst(state);
      busy.over.mark_left = () => {
        throw error;
      };
      assert.equal(
        await freeFirstGroup(busy.h.ops, busy.h.port, CH),
        "retry",
        `${state}, ${error.type}`,
      );
      assert.equal(marks(busy).length, 1);
    }
  }
});

test("recovery read-back: a newer group in place of the one held is left for, once", async () => {
  const w = await sentUnanswered(true);
  w.group = {
    group_id: await textGroupId(CH, 4),
    generation: 4,
    current_epoch: 2,
  };
  assert.deepEqual(await w.settle(), { kind: "landed" });
  assert.deepEqual(
    cmds(w.h, "e2ee_text_mark_left").map((c) => c.args),
    [{ groupId: G_NEXT, reason: "not_found" }],
  );
  assert.equal(w.broken, 0);
});

test("recovery resume: a list sent without an answer is given up only on a second read, long after the first", async () => {
  const notHeld = {
    [RECOVER.preview]: () => ({
      outcome: "pending",
      signed: genesis({ version: 5, signature: "NOT IT" }),
      reason: "",
    }),
  };
  const w = await sentUnanswered(false);
  w.over = notHeld;
  const t0 = w.clock;
  let abandonedAt = 0;
  w.over[RECOVER.abandon] = () => {
    abandonedAt = w.clock;
    return undefined;
  };
  assert.deepEqual(await w.run(), { kind: "changed" });
  assert.ok(abandonedAt - t0 >= RECOVERY_END_DELAY_MS);
  assert.equal(RECOVERY_END_DELAY_MS, 30_000);
  _resetOwnerFlowsForTest();
  // The write was still on its way in: it lands during the wait.
  const late = await sentUnanswered(false);
  late.over = {
    ...notHeld,
    "GET seats": () => {
      if (late.clock > t0 + 1_000 && late.record !== null) {
        if (late.entry()?.ended === true && late.h.sleeps.at(-1) === 30_000) {
          late.list = late.record;
        }
      }
      return undefined;
    },
  };
  assert.deepEqual(await late.run(), { kind: "done" });
  assert.equal(cmds(late.h, RECOVER.abandon).length, 0);
  _resetOwnerFlowsForTest();
  // Stopped during the wait: a read-back in the meantime gives nothing up.
  const cut = await sentUnanswered(false);
  cut.over = { ...notHeld };
  const sleep = cut.h.port.sleep;
  cut.h.port.sleep = async (ms, s) => {
    if (ms === RECOVERY_END_DELAY_MS) throw new Error("stopped");
    return sleep(ms, s);
  };
  await assert.rejects(cut.run(), { reason: "aborted" });
  assert.equal(cut.entry()?.ended, true);
  assert.deepEqual(await cut.settle(), { kind: "waiting" });
  assert.equal(cmds(cut.h, RECOVER.abandon).length, 0);
  cut.clock += RECOVERY_END_DELAY_MS;
  assert.deepEqual(await cut.settle(), { kind: "abandoned" });
});

/** A recovery that was signed and stored, and whose PUT got no answer. */
async function sentUnanswered(landed: boolean): Promise<World> {
  const w = world();
  w.put = [
    { landed, reply: "transport" },
    { landed: false, reply: "transport" },
    { landed: false, reply: "transport" },
  ];
  assert.deepEqual(await w.run(), { kind: "pending", why: "network" });
  assert.equal(w.entry()?.answer, "sent");
  assert.notEqual(w.record, null);
  w.h.calls.length = 0;
  w.h.invokes.length = 0;
  w.h.trace.length = 0;
  w.reviews.length = 0;
  return w;
}

test("recovery: preview, names, review, the pages, the group, then the list, the read-back and only then the entry goes", async () => {
  const w = world();
  assert.deepEqual(await w.run(), { kind: "done" });
  const order = [
    RECOVER.preview,
    "GET /servers/01SERVER/members",
    "review",
    RECOVER.commit,
    "createGroup",
    `PUT ${SEATS_URL}`,
    "e2ee_text_seat_list_verify",
  ].map((s) => w.h.trace.indexOf(s));
  assert.ok(
    order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])),
    w.h.trace.join("\n"),
  );
  assert.deepEqual(w.created, [[G_LOST, 2]]);
  assert.deepEqual(w.signing, [true, false]);
  assert.deepEqual(w.entryAtVerify, [true], "the entry outlives the verify");
  assert.equal(w.entry(), null);
  assert.equal(w.record, null);
  const [preview] = cmds(w.h, RECOVER.preview);
  assert.deepEqual(preview.args, {
    channelId: CH,
    userId: ME,
    input: {
      list: {
        body: lostList().body,
        signature: "LOST",
        signer_user_id: ME,
        signer_device_id: GONE_DEV,
      },
      handovers: [],
      lost: { lost_device_id: GONE_DEV },
      devices: [{ device_id: MY_DEV, identity_key: "K-aa" }],
      device_ceiling: 5,
    },
  });
  const [commit] = cmds(w.h, RECOVER.commit);
  assert.deepEqual(commit.args, {
    userId: ME,
    input: {
      token: "T1",
      seats: [ME, BOB],
      display_names: [
        { user_id: ME, name: "Me", username: "me#0001" },
        { user_id: BOB, name: "bob", username: "bob#0002" },
      ],
      device_names: [{ device_id: MY_DEV, name: "This PC" }],
      channel_name: "secret",
    },
  });
  const [p] = puts(w.h);
  assert.deepEqual(p.headers, {
    "X-Audit-Log-Reason": "Removed while recovering",
  });
  const stored = JSON.parse(w.h.storeAtPut.at(-1)!) as Record<string, unknown>;
  assert.equal(stored.flow, "recover");
  assert.equal(stored.sessionId, "S1");
  assert.equal(stored.answer, "sent", "written before the request");
});

test("recovery: with no open group no group is created", async () => {
  const w = world({ group: null });
  assert.deepEqual(await w.run(), { kind: "done" });
  assert.deepEqual(w.created, []);
  assert.deepEqual(
    (cmds(w.h, RECOVER.preview)[0].args.input as { lost: unknown }).lost,
    {},
  );
});

test("control: the stored entry is cleared only after a verify that answered", async () => {
  const w = await sentUnanswered(true);
  w.verifyFails = [{ type: "storage", code: "x" }];
  assert.deepEqual(await w.settle(), { kind: "retry", why: "unanswered" });
  assert.notEqual(w.entry(), null, "a failed verify clears nothing");
  assert.notEqual(w.record, null);
  assert.deepEqual(await w.settle(), { kind: "landed" });
  assert.deepEqual(w.entryAtVerify, [true, true]);
  assert.equal(w.entry(), null);
  assert.equal(puts(w.h).length, 0, "a read-back sends nothing");
});

test("recovery read-back: a failed read or an unread state changes nothing; it never sends, creates or abandons", async () => {
  for (const [name, over] of [
    ["seats 503", { "GET seats": () => res(503) }],
    ["seats lost", { "GET seats": () => "transport" }],
    ["no list", { "GET seats": () => res(200, seatsBody(null)) }],
    [
      "state unread",
      {
        state: () => {
          throw { type: "busy" };
        },
      },
    ],
  ] as [string, World["over"]][]) {
    const w = await sentUnanswered(false);
    w.sessionId = "S2";
    w.over = over;
    assert.deepEqual(
      await w.settle(),
      { kind: "retry", why: "unanswered" },
      name,
    );
    assert.notEqual(w.entry(), null, name);
    assert.notEqual(w.record, null, name);
    assert.equal(cmds(w.h, RECOVER.abandon).length, 0, name);
    _resetOwnerFlowsForTest();
  }
});

test("control: a publish that may have landed is not abandoned while its own session lives; another session's is, after a fresh read", async () => {
  const w = await sentUnanswered(false);
  assert.deepEqual(await w.settle(), { kind: "waiting" });
  assert.notEqual(w.record, null);
  assert.equal(cmds(w.h, RECOVER.abandon).length, 0);
  // Restarted into another sign-in: the first read gives nothing up, for the
  // write may still be on its way in; the second one, later, does.
  w.sessionId = "S2";
  assert.deepEqual(await w.settle(), { kind: "waiting" });
  assert.equal(w.entry()?.endedAt, w.clock);
  assert.equal(w.entry()?.ended, true, "nobody sends it from here");
  w.clock += RECOVERY_END_DELAY_MS - 1;
  assert.deepEqual(await w.settle(), { kind: "waiting" });
  assert.equal(cmds(w.h, RECOVER.abandon).length, 0);
  w.clock += 1;
  w.h.trace.length = 0;
  assert.deepEqual(await w.settle(), { kind: "abandoned" });
  assert.ok(
    w.h.trace.indexOf(`GET ${SEATS_URL}`) >= 0 &&
      w.h.trace.indexOf(`GET ${SEATS_URL}`) <
        w.h.trace.indexOf(RECOVER.abandon),
  );
  assert.equal(w.entry(), null);
  assert.equal(puts(w.h).length, 0);
  _resetOwnerFlowsForTest();
  // The clock was moved back, by a little and by years: the wait starts over
  // from there, once, and ends after its usual length.
  for (const back of [1, RECOVERY_END_DELAY_MS, 5 * 365 * 86_400_000]) {
    const moved = await sentUnanswered(false);
    moved.sessionId = "S2";
    await firstRead(moved);
    moved.clock -= RECOVERY_END_DELAY_MS + back;
    assert.deepEqual(await moved.settle(), { kind: "waiting" }, `${back}`);
    assert.equal(moved.entry()?.endedAt, moved.clock);
    moved.clock += RECOVERY_END_DELAY_MS - 1;
    assert.deepEqual(await moved.settle(), { kind: "waiting" }, `${back}`);
    assert.equal(cmds(moved.h, RECOVER.abandon).length, 0, `${back}`);
    moved.clock += 1;
    assert.deepEqual(await moved.settle(), { kind: "abandoned" }, `${back}`);
    assert.equal(moved.entry(), null);
    _resetOwnerFlowsForTest();
  }
  // It lands between the two reads: followed, not given up.
  const late = await sentUnanswered(false);
  late.sessionId = "S2";
  await firstRead(late);
  late.list = late.record!;
  assert.deepEqual(await late.settle(), { kind: "landed" });
  assert.equal(cmds(late.h, RECOVER.abandon).length, 0);
});

test("control: another or an unknown session never sends the stored list", async () => {
  for (const id of ["S2", null, ""]) {
    const w = await sentUnanswered(false);
    w.sessionId = id;
    w.offered = false;
    await w.run().catch(() => undefined);
    assert.equal(puts(w.h).length, 0, String(id));
    assert.equal(w.created.length, 1, "nor creates a group");
    _resetOwnerFlowsForTest();
  }
});

test("recovery: a record with nothing stored was never sent and is dropped after a fresh read", async () => {
  const w = world({ record: genesis({ version: 5, signature: "OWN" }) });
  assert.deepEqual(await w.settle(), { kind: "abandoned" });
  assert.deepEqual(w.h.trace, [
    "e2ee_text_state",
    `GET ${SEATS_URL}`,
    RECOVER.abandon,
  ]);
  assert.equal(w.record, null);
  // Neither a record nor an entry: nothing is asked of the server.
  w.h.trace.length = 0;
  assert.deepEqual(await w.settle(), { kind: "none" });
  assert.deepEqual(w.h.trace, ["e2ee_text_state"]);
});

test("recovery: an entry whose record is gone is dropped once a read shows it did not land", async () => {
  const w = await sentUnanswered(false);
  w.record = null;
  assert.deepEqual(await w.settle(), { kind: "abandoned" });
  assert.equal(w.entry(), null);
  assert.equal(cmds(w.h, RECOVER.abandon).length, 0, "nothing to abandon");
});

test("recovery: handovers_changed keeps the record and the entry for a later read", async () => {
  const w = await sentUnanswered(true);
  w.verifyFails = [{ type: "seat_list_equivocation" }];
  assert.deepEqual(await w.settle(), {
    kind: "retry",
    why: "handovers_changed",
  });
  assert.notEqual(w.record, null);
  assert.notEqual(w.entry(), null);
  const b = await sentUnanswered(false);
  b.sessionId = "S2";
  await firstRead(b);
  b.over = { [RECOVER.abandon]: () => ({ outcome: "handovers_changed" }) };
  assert.deepEqual(await b.settle(), {
    kind: "retry",
    why: "handovers_changed",
  });
  assert.notEqual(b.record, null);
  assert.notEqual(b.entry(), null);
});

test("recovery: another device's list at that version ends it, and the change is then an ordinary one", async () => {
  for (const [name, fails] of [
    ["superseded", []],
    // Native waits to be told: abandoned, then confirmed as any owner change.
    [
      "owner_changed",
      [{ type: "owner_changed", same_user: true, signer_device_id: "cc" }],
    ],
  ] as [string, unknown[]][]) {
    const w = await sentUnanswered(false);
    w.list = lostList({ version: 5, body: "other", signature: "OTHER" });
    w.verifyFails = [...fails];
    const s = await w.settle();
    assert.notEqual(s.kind, "retry", name);
    assert.equal(w.record, null, name);
    assert.equal(w.entry(), null, name);
    assert.equal(cmds(w.h, RECOVER.abandon).length, fails.length, name);
    assert.equal(puts(w.h).length, 0);
    _resetOwnerFlowsForTest();
  }
});

test("recovery resume: the same bytes and reason go out again, in this session, with the mark gone too", async () => {
  const w = await sentUnanswered(false);
  const bytes = w.entry()!.signed;
  delete w.group!.signer_lost;
  assert.deepEqual(await w.run(), { kind: "done" });
  assert.equal(w.reviews.length, 0, "nothing is signed again");
  assert.equal(w.signs, 1);
  const [p] = puts(w.h);
  assert.equal(
    (p.body as { signature: string }).signature,
    (bytes as SignedSeatList).signature,
  );
  assert.deepEqual(p.headers, {
    "X-Audit-Log-Reason": "Removed while recovering",
  });
  assert.equal(w.created.length, 1, "this device's group is not made twice");
});

test("recovery resume: a publish that landed meanwhile is read back, not sent", async () => {
  const w = await sentUnanswered(true);
  assert.deepEqual(await w.run(), { kind: "done" });
  assert.equal(puts(w.h).length, 0);
  assert.deepEqual(w.entryAtVerify, [true]);
});

test("recovery resume: a record that is not the stored list, or a shell switched off, ends in a read-back", async () => {
  const other = await sentUnanswered(false);
  other.over = {
    [RECOVER.preview]: () => ({
      outcome: "pending",
      signed: genesis({ version: 5, signature: "NOT IT" }),
      reason: "",
    }),
  };
  assert.deepEqual(await other.run(), { kind: "changed" });
  assert.equal(puts(other.h).length, 0);
  assert.equal(other.entry(), null);
  assert.equal(other.record, null);
  const off = await sentUnanswered(false);
  off.over = {
    [RECOVER.preview]: () => {
      throw { source: "client", reason: "recovery_unavailable" };
    },
  };
  assert.deepEqual(await off.run(), { kind: "changed" });
  assert.equal(cmds(off.h, RECOVER.abandon).length, 1, "it can still end");
  assert.equal(puts(off.h).length, 0);
});

test("recovery: a list an earlier version of the app stored is read back and never sent", async () => {
  const old = genesis({ version: 5, signature: "OLDBUILD", body: "old" });
  const entry = JSON.stringify({
    v: 1,
    op: "seats",
    signed: old,
    recovery: true,
    answer: "sent",
  });
  const w = world();
  w.h.store.set(publishStoreKey(ME, CH), entry);
  assert.equal(storedRecovery(w.h.port, CH).kind, "none");
  assert.deepEqual(await w.run(), { kind: "done" });
  assert.equal(
    puts(w.h).some(
      (p) =>
        (p.body as { signature: string }).signature ===
        "OLDBUILD",
    ),
    false,
  );
  // It had landed: nothing is left to recover here.
  const l = world({ list: old });
  l.h.store.set(publishStoreKey(ME, CH), entry);
  assert.deepEqual(await l.run(), { kind: "not_needed" });
  assert.equal(l.signs, 0);
  assert.equal(l.entry(), null);
});

test("control: no recovery is started while an ordinary publish of the channel is stored", async () => {
  const w = world();
  w.h.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 1, op: "seats", signed: genesis({ version: 5 }) }),
  );
  assert.equal(storedRecovery(w.h.port, CH).kind, "other");
  await assert.rejects(w.run(), {
    source: "client",
    reason: "publish_in_flight",
  });
  assert.equal(w.h.invokes.length, 0);
  assert.notEqual(w.entry(), null);
});

test("recovery: every other owner flow leaves a stored recovery alone", async () => {
  const w = await sentUnanswered(false);
  const before = w.h.store.get(publishStoreKey(ME, CH));
  await assert.rejects(setSeats(w.h.ops, w.h.port, CH, [ME, BOB], 5));
  await assert.rejects(
    recoverOwnership(w.h.ops, w.h.port, CH, {
      retryBudget: 1,
      sign: async () => assert.fail("never signs"),
      ensureLeaf: async () => undefined,
    } as unknown as RecoveryPlan),
  );
  assert.equal(w.h.store.get(publishStoreKey(ME, CH)), before);
  assert.equal(puts(w.h).length, 0);
  assert.deepEqual(cancelPendingSeats(w.h.port, CH), {
    discarded: false,
    why: "none",
  });
  assert.equal(pendingSeats(w.h.port, CH), null, "not discardable: no offer");
});

test("recovery: nothing starts without the shell's yes and a known session", async () => {
  for (const over of [{ offered: false }, { sessionId: null }, { sessionId: "" }]) {
    const w = world(over);
    await assert.rejects(
      w.run(),
      { source: "client", reason: "recovery_unavailable" },
      JSON.stringify(over),
    );
    assert.equal(cmds(w.h, RECOVER.preview).length, 0);
    assert.equal(w.signs, 0);
  }
});

test("recovery: a stale or failed device listing stops the flow; it never makes a device look gone", async () => {
  for (const listing of [
    { listing: [deviceRow(MY_DEV)], stale: true },
    new Error("offline"),
  ]) {
    const w = world({ listing });
    await assert.rejects(w.run(), { source: "transport" });
    assert.equal(cmds(w.h, RECOVER.preview).length, 0);
  }
  const w = world({ listing: { listing: [{ device_id: MY_DEV }] } });
  await assert.rejects(w.run(), { reason: "device_listing_unreadable" });
});

test("recovery names: a short member read unticks nobody, an unknown person has no name, reads are paced", async () => {
  const CAT = "01USERCAT00000000000000000";
  const DAN = "01USERDAN00000000000000000";
  const w = world({
    seats: [ME, BOB, CAT, DAN],
    members: [{ _id: ME, username: "me", discriminator: "" }],
    users: {
      [BOB]: res(200, {
        _id: BOB,
        username: "bob",
        discriminator: "4321",
        display_name: "Bob",
      }),
      [DAN]: res(403),
    },
  });
  assert.deepEqual(await w.run(), { kind: "done" });
  const [r] = w.reviews;
  assert.deepEqual(
    r.people.map((p) => [p.userId, p.name, p.username, p.released]),
    [
      // Without its discriminator a username is not unique: no username.
      [ME, "me", null, false],
      [BOB, "Bob", "bob#4321", false],
      [CAT, null, null, false],
      [DAN, null, null, false],
    ],
  );
  assert.deepEqual(w.h.sleeps, [RECOVERY_NAME_PACE_MS, RECOVERY_NAME_PACE_MS]);
  assert.deepEqual(
    (cmds(w.h, RECOVER.commit)[0].args.input as { display_names: unknown })
      .display_names,
    [
      { user_id: ME, name: "me" },
      { user_id: BOB, name: "Bob", username: "bob#4321" },
    ],
  );
});

test("recovery: people only the device's own list has are named and shown, and can't be kept", async () => {
  const CAT = "01USERCAT00000000000000000";
  const DAN = "01USERDAN00000000000000000";
  const over = {
    seats: [ME],
    missing: [BOB, CAT, DAN],
    users: {
      [CAT]: res(200, { _id: CAT, username: "cat", discriminator: "0003" }),
    },
  };
  const w = world(over);
  assert.deepEqual(await w.run(), { kind: "done" });
  const [r] = w.reviews;
  assert.deepEqual(
    r.people.map((p) => p.userId),
    [ME],
  );
  assert.deepEqual(r.missing, [
    { userId: BOB, name: "bob", username: "bob#0002" },
    { userId: CAT, name: "cat", username: "cat#0003" },
    { userId: DAN, name: null, username: null },
  ]);
  const input = cmds(w.h, RECOVER.commit)[0].args.input as {
    seats: string[];
    display_names: unknown;
  };
  assert.deepEqual(input.seats, [ME], "none of them is signed for");
  assert.deepEqual(input.display_names, [
    { user_id: ME, name: "Me", username: "me#0001" },
    { user_id: BOB, name: "bob", username: "bob#0002" },
    { user_id: CAT, name: "cat", username: "cat#0003" },
  ]);
  // A screen that hands one of them back is refused before native is asked.
  const back = world({ ...over, keep: () => [ME, BOB] });
  await assert.rejects(back.run(), { reason: "invalid_argument" });
  assert.equal(back.signs, 0);
  assert.equal(back.cancels, 1);
  // A shell that does not say: nobody, not an error.
  const old = world();
  await old.run();
  assert.deepEqual(old.reviews[0].missing, []);
});

test("recovery: a missing person the server says nothing about has the name the app still knows, and no username", async () => {
  const CAT = "01USERCAT00000000000000000";
  const DAN = "01USERDAN00000000000000000";
  const labels = (w: World) =>
    (cmds(w.h, RECOVER.commit)[0].args.input as { display_names: unknown })
      .display_names;
  const me = { user_id: ME, name: "Me", username: "me#0001" };
  const w = world({
    seats: [ME],
    missing: [BOB, CAT, DAN],
    users: { [CAT]: res(403), [DAN]: res(404) },
    // The server's own answer wins over what the app remembers of Bob.
    cached: { [BOB]: "Bob before", [CAT]: "Cat before", [DAN]: "" },
  });
  assert.deepEqual(await w.run(), { kind: "done" });
  assert.deepEqual(w.reviews[0].missing, [
    { userId: BOB, name: "bob", username: "bob#0002" },
    { userId: CAT, name: "Cat before", username: null },
    { userId: DAN, name: null, username: null },
  ]);
  assert.deepEqual(labels(w), [
    me,
    { user_id: BOB, name: "bob", username: "bob#0002" },
    { user_id: CAT, name: "Cat before" },
  ]);
  // A person on the server's list is named by the server or not at all.
  const seat = world({ seats: [ME, CAT], cached: { [CAT]: "Cat before" } });
  await seat.run();
  assert.equal(seat.reviews[0].people[1].name, null);
  assert.deepEqual(labels(seat), [me]);
});

test("recovery: a shell that does not name the device limits is too old, whether this device holds a list or not", async () => {
  for (const review of [
    { row: 7, served_device_cap: undefined },
    { row: 9, served_device_cap: undefined, signer_known: false },
    {
      row: 5,
      served_device_cap: undefined,
      held_version: 1,
      held_device_cap: 5,
    },
    { row: 5, held_version: 1 },
    { row: 8, held_version: 1, missing: [BOB] },
  ]) {
    const w = world({ review });
    await assert.rejects(w.run(), {
      source: "client",
      reason: "client_outdated",
    });
    assert.equal(w.reviews.length, 0, "no screen");
    assert.equal(cmds(w.h, RECOVER.commit).length, 0, "nothing signed");
    assert.equal(w.cancels, 1);
    assert.equal(w.entry(), null);
    assert.ok(
      !w.h.calls.some((c) => /\/members$|\/users\//.test(c.path)),
      "and nobody looked up",
    );
  }
  // No limit is a limit it names, and a device without a list has none.
  for (const review of [
    { row: 5, held_version: 1, held_device_cap: 0, served_device_cap: 0 },
    { row: 7 },
  ]) {
    const w = world({ review });
    assert.deepEqual(await w.run(), { kind: "done" });
    assert.equal(w.reviews.length, 1);
  }
});

test("recovery: a read of a missing person that says nothing stops the run like a seat's", async () => {
  const CAT = "01USERCAT00000000000000000";
  const w = world({ missing: [CAT], users: { [CAT]: res(503) } });
  await assert.rejects(w.run());
  assert.equal(w.reviews.length, 0);
  assert.equal(w.signs, 0);
});

test("recovery: after a decline, and in the pause another channel's decline began, the run ends and asks no more", async () => {
  const asks = async (error: object) => {
    const w = world({
      over: {
        [RECOVER.commit]: () => {
          throw error;
        },
      },
    });
    const result = await w.run();
    assert.deepEqual(w.h.sleeps, [], "it does not wait to ask again");
    assert.equal(w.entry(), null);
    return {
      result,
      reviews: w.reviews.length,
      asked: cmds(w.h, RECOVER.commit).length,
    };
  };
  assert.deepEqual(await asks({ type: "declined" }), {
    result: { kind: "cancelled" },
    reviews: 1,
    asked: 1,
  });
  // The second time at once, for a commit of this device that has just ended.
  assert.deepEqual(await asks({ type: "busy" }), {
    result: { kind: "busy" },
    reviews: 1,
    asked: 2,
  });
});

test("recovery names: no answer, a server error or a rate limit that outlasts its retries stop the flow", async () => {
  for (const reply of ["transport", res(503), res(429, null, 50)] as Reply[]) {
    const w = world({ over: { "GET members": () => reply } });
    await assert.rejects(w.run());
    assert.equal(w.reviews.length, 0);
    assert.equal(w.signs, 0);
    const u = world({ members: [], users: { [ME]: reply } });
    await assert.rejects(u.run());
    assert.equal(u.reviews.length, 0);
  }
  // One that passes does not.
  const w = world({
    over: { "GET members": (n) => (n === 1 ? res(503) : undefined) },
  });
  assert.deepEqual(await w.run(), { kind: "done" });
});

test("recovery review: a closed screen signs nothing; a made-up seat or a missing self is refused", async () => {
  const w = world({ keep: () => null });
  assert.deepEqual(await w.run(), { kind: "cancelled" });
  assert.equal(w.cancels, 1);
  assert.equal(w.signs, 0);
  assert.equal(w.entry(), null);
  for (const keep of [() => [BOB], () => [ME, "01STRANGER"]]) {
    const b = world({ keep });
    await assert.rejects(b.run(), { reason: "invalid_argument" });
    assert.equal(b.cancels, 1);
    assert.equal(b.signs, 0);
  }
  // Someone unticked is left out of what is signed.
  const k = world({ keep: () => [ME] });
  assert.deepEqual(await k.run(), { kind: "done" });
  assert.deepEqual(
    (cmds(k.h, RECOVER.commit)[0].args.input as { seats: unknown }).seats,
    [ME],
  );
});

test("recovery: people the server says it removed start released; the reviewer is told the signer's devices", async () => {
  const w = world({
    released: [BOB, ME],
    listing: { listing: [deviceRow(MY_DEV, "This PC"), deviceRow(GONE_DEV, "Phone")] },
  });
  await w.run();
  assert.deepEqual(
    w.reviews[0].people.map((p) => [p.self, p.released]),
    [
      [true, false],
      [false, true],
    ],
    "never this user",
  );
  assert.deepEqual(w.reviews[0].devices, [
    { deviceId: MY_DEV, name: "This PC" },
    { deviceId: GONE_DEV, name: "Phone" },
  ]);
  assert.equal(w.reviews[0].restarted, false);
});

test("recovery: declined, busy and a dropped token leave nothing behind", async () => {
  for (const [error, want] of [
    [{ type: "declined" }, { kind: "cancelled" }],
    [{ type: "busy" }, { kind: "busy" }],
  ] as const) {
    const w = world({
      over: {
        [RECOVER.commit]: () => {
          throw error;
        },
      },
    });
    assert.deepEqual(await w.run(), want);
    assert.equal(w.entry(), null);
    assert.deepEqual(w.signing, [true, false]);
    assert.equal(w.created.length, 0);
  }
  const w = world({
    over: {
      [RECOVER.commit]: (n) => {
        if (n === 1) throw { type: "invalid_argument", field: "token" };
        return undefined;
      },
    },
  });
  assert.deepEqual(await w.run(), { kind: "done" });
  assert.equal(w.reviews.length, 2);
  assert.equal(w.reviews[1].restarted, false, "the list is the same one");
});

test("recovery: a review shown again says that the list changed where it did, and only there", async () => {
  for (const [error, moved, said] of [
    [{ type: "seat_list_behind", channel_id: CH, have: 4, need: 3 }, 1, true],
    [{ type: "recovery_refused_rollback" }, 1, true],
    [{ type: "recovery_refused_changed" }, 1, true],
    [{ type: "invalid_argument", field: "token" }, 1, true],
    // The store moved otherwise, or the token was dropped.
    [{ type: "seat_list_behind", channel_id: CH, have: 3, need: 3 }, 0, false],
    [{ type: "invalid_argument", field: "token" }, 0, false],
  ] as const) {
    const name = `${JSON.stringify(error)} ${moved}`;
    const w: World = world({
      over: {
        [RECOVER.commit]: (n) => {
          if (n > 1) return undefined;
          w.list = {
            ...w.list,
            version: w.list.version + moved,
            body: moved === 0 ? w.list.body : `${w.list.body}\nmoved`,
          };
          throw error;
        },
      },
    });
    assert.deepEqual(await w.run(), { kind: "done" }, name);
    assert.deepEqual(
      w.reviews.map((r) => r.restarted),
      [false, said],
      name,
    );
  }
  // Said once: the review after that one is over the same list.
  const w: World = world({
    over: {
      [RECOVER.commit]: (n) => {
        if (n > 2) return undefined;
        if (n === 1) {
          w.list = {
            ...w.list,
            version: w.list.version + 1,
            body: `${w.list.body}\nmoved`,
          };
        }
        throw { type: "invalid_argument", field: "token" };
      },
    },
  });
  assert.deepEqual(await w.run(), { kind: "done" });
  assert.deepEqual(
    w.reviews.map((r) => r.restarted),
    [false, true, false],
  );
});

test("recovery: a commit of this device that is still on its way is waited for, then the pages are asked for again", async () => {
  // Named by the engine, in any group; or by a shell that names none, read
  // from the newest one.
  for (const named of [true, false]) {
    let looks = 0;
    const w: World = world({
      over: {
        [RECOVER.commit]: () => {
          if (looks < 4) throw { type: "busy" };
          return undefined;
        },
        state: () => {
          if (!named || cmds(w.h, RECOVER.commit).length === 0) {
            return undefined;
          }
          return ++looks < 4 ? stagedState(G_FIRST) : undefined;
        },
        [PENDING_COMMIT]: () => {
          if (named) return null;
          assert.deepEqual(w.h.invokes.at(-1)!.args, { groupId: G_LOST });
          return ++looks < 4 ? { epoch: 2, commit_b64: "C" } : null;
        },
      },
    });
    assert.deepEqual(await w.run(), { kind: "done" });
    assert.equal(cmds(w.h, RECOVER.commit).length, 2);
    assert.equal(
      w.h.sleeps.filter((ms) => ms === OWN_COMMIT_WAIT_MS).length,
      3,
    );
    assert.equal(w.reviews.length, 1, "the owner reviews once");
    assert.equal(w.signs, 1);
    // Nobody is let in while it waits.
    assert.deepEqual(w.signing, [true, false]);
  }
});

/** The engine's state naming `groupId` as holding a staged commit. */
const stagedState = (groupId: string, state: TextGroupState = "active") => ({
  ...nativeState([{ user_id: ME, device_id: MY_DEV }]),
  group_id: G_LOST,
  generation: 2,
  state,
  staged_groups: [{ group_id: groupId, generation: 0, epoch: 5 }],
});

test("recovery: a commit staged in an older group is settled before the engine is asked, and while the run waits for it", async () => {
  // Before the preview: it is settled there and the pages come once.
  const w: World = world({
    over: {
      state: () => (open ? stagedState(G_FIRST) : undefined),
      [RECOVER.commit]: () => {
        if (open) throw { type: "busy" };
        return undefined;
      },
    },
  });
  let open = true;
  w.h.ops.settleOlderStages = async (ch) => {
    assert.equal(ch, CH);
    w.h.trace.push("settleOlderStages");
    open = false;
  };
  assert.deepEqual(await w.run(), { kind: "done" });
  assert.equal(cmds(w.h, RECOVER.commit).length, 1);
  assert.equal(count(w.h, "settleOlderStages"), 1);
  assert.ok(
    w.h.trace.indexOf("settleOlderStages") < w.h.trace.indexOf(RECOVER.preview),
  );
  assert.equal(w.h.sleeps.includes(OWN_COMMIT_WAIT_MS), false);

  // The server did not answer at first: asked again while it waits.
  let tries = 0;
  const late: World = world({
    over: {
      state: () => (tries < 3 ? stagedState(G_FIRST) : undefined),
      [RECOVER.commit]: () => {
        if (tries < 3) throw { type: "busy" };
        return undefined;
      },
    },
  });
  late.h.ops.settleOlderStages = async () => {
    tries += 1;
  };
  assert.deepEqual(await late.run(), { kind: "done" });
  assert.equal(tries, 3);
  assert.equal(cmds(late.h, RECOVER.commit).length, 2);
  assert.equal(late.reviews.length, 1);

  // Never settled: the wait ends as for any commit on its way.
  const never = world({
    over: {
      state: () => stagedState(G_FIRST),
      [RECOVER.commit]: () => {
        throw { type: "busy" };
      },
    },
  });
  assert.deepEqual(await never.run(), { kind: "busy", settling: true });
  // Before the preview, at the start of the wait, then not in every look.
  assert.equal(
    count(never.h, "settleOlderStages"),
    2 + OWN_COMMIT_WAIT_MAX_MS / OWN_COMMIT_SETTLE_MS - 1,
  );
});

test("recovery: the wait for a commit of this device is ten seconds of the clock, however long each look takes", async () => {
  // How long a read of the engine's state takes, and a round of settling.
  for (const [read, settle] of [
    [0, 0],
    [900, 0],
    [0, 3_000],
    [700, 1_500],
  ]) {
    let first: number | null = null;
    const settled: number[] = [];
    const w: World = world({
      over: {
        state: () => {
          if (first !== null) w.clock += read;
          return stagedState(G_FIRST);
        },
        [RECOVER.commit]: () => {
          first ??= w.clock;
          throw { type: "busy" };
        },
      },
    });
    w.h.ops.settleOlderStages = async () => {
      if (first === null) return;
      settled.push(w.clock);
      w.clock += settle;
    };
    assert.deepEqual(await w.run(), { kind: "busy", settling: true });
    const took = w.clock - first!;
    const look = read + settle + OWN_COMMIT_WAIT_MS;
    const name = `${read} ${settle}: ${took}`;
    assert.ok(took >= OWN_COMMIT_WAIT_MAX_MS, name);
    assert.ok(took <= OWN_COMMIT_WAIT_MAX_MS + look + read, name);
    assert.ok(settled.length >= 2, name);
    for (let i = 1; i < settled.length; i++) {
      assert.ok(
        settled[i] - settled[i - 1] >= settle + OWN_COMMIT_SETTLE_MS,
        name,
      );
    }
  }
  // The owner's time over the pages is none of it.
  let open = false;
  const slow: World = world({
    over: {
      state: () => (open ? stagedState(G_FIRST) : undefined),
      [RECOVER.commit]: (n) => {
        if (n > 3) return undefined;
        w0();
        open = true;
        throw { type: "busy" };
      },
    },
  });
  const w0 = () => void (slow.clock += 60_000);
  const { sleep } = slow.h.port;
  slow.h.port.sleep = async (ms, signal) => {
    open = false;
    await sleep(ms, signal);
  };
  assert.deepEqual(await slow.run(), { kind: "done" });
  assert.equal(cmds(slow.h, RECOVER.commit).length, 4);
  // One commit after another: the ten seconds are for all of them.
  let from: number | null = null;
  let seen = 0;
  const many: World = world({
    over: {
      state: () => {
        if (from === null) return undefined;
        many.clock += 500;
        return ++seen % 3 === 0 ? undefined : stagedState(G_FIRST);
      },
      [RECOVER.commit]: () => {
        from ??= many.clock;
        throw { type: "busy" };
      },
    },
  });
  assert.deepEqual(await many.run(), { kind: "busy", settling: true });
  assert.ok(many.clock - from! <= OWN_COMMIT_WAIT_MAX_MS + 2_000);
  // A clock that is set back does not make it endless.
  let looks = 0;
  const back: World = world({
    over: {
      state: () => {
        back.clock -= 1_000;
        if (++looks > 100) back.abort.abort();
        return stagedState(G_FIRST);
      },
      [RECOVER.commit]: () => {
        throw { type: "busy" };
      },
    },
  });
  assert.deepEqual(await back.run(), { kind: "busy", settling: true });
});

test("recovery: a commit left staged in a poisoned group is not waited for", async () => {
  const w = world({
    over: {
      state: () => {
        const { staged_groups: _, ...poisoned } = stagedState(
          G_LOST,
          "poisoned",
        );
        return poisoned;
      },
      [PENDING_COMMIT]: () => ({ epoch: 2, commit_b64: "C" }),
      [RECOVER.commit]: () => {
        throw { type: "busy" };
      },
    },
  });
  assert.deepEqual(await w.run(), { kind: "busy" }, "a dialog, not a commit");
  assert.equal(w.h.sleeps.includes(OWN_COMMIT_WAIT_MS), false);
});

test("recovery: a commit that stays on its way ends the wait, and the owner is told that, not of a dialog", async () => {
  const w = world({
    over: {
      [RECOVER.commit]: () => {
        throw { type: "busy" };
      },
      [PENDING_COMMIT]: () => ({ epoch: 2, commit_b64: "C" }),
    },
  });
  assert.deepEqual(await w.run(), { kind: "busy", settling: true });
  assert.equal(
    w.h.sleeps.filter((ms) => ms === OWN_COMMIT_WAIT_MS).length,
    OWN_COMMIT_WAIT_MAX_MS / OWN_COMMIT_WAIT_MS,
  );
  assert.equal(cmds(w.h, RECOVER.commit).length, 1);
  assert.equal(w.entry(), null);
  assert.deepEqual(w.signing, [true, false]);
  // Stopped while it waits: nothing is asked for any more.
  const s = world({ over: w.over });
  const look = s.over[PENDING_COMMIT]!;
  s.over[PENDING_COMMIT] = (n) => {
    if (n === 2) s.abort.abort();
    return look(n);
  };
  await assert.rejects(s.run(), { source: "client", reason: "aborted" });
  assert.equal(cmds(s.h, RECOVER.commit).length, 1);
});

test("recovery: busy with no commit on its way is an open or declined dialog: asked once more, without a wait", async () => {
  for (const over of [
    {},
    // What can't be read is no commit on its way.
    {
      [PENDING_COMMIT]: () => {
        throw { type: "storage", code: "x" };
      },
    },
  ]) {
    const w = world({
      over: {
        ...over,
        [RECOVER.commit]: () => {
          throw { type: "busy" };
        },
      },
    });
    assert.deepEqual(await w.run(), { kind: "busy" });
    assert.equal(cmds(w.h, RECOVER.commit).length, 2);
    assert.equal(w.h.sleeps.includes(OWN_COMMIT_WAIT_MS), false);
  }
  // The commit ended just before it was looked for.
  const ended = world({
    over: {
      [RECOVER.commit]: (n) => {
        if (n === 1) throw { type: "busy" };
        return undefined;
      },
    },
  });
  assert.deepEqual(await ended.run(), { kind: "done" });
  assert.equal(ended.reviews.length, 1);
});

test("recovery: overtaken after the review, the owner is told that another device manages the channel; a list of this device is still nothing to recover", async () => {
  const notNeeded = (n: number) => {
    if (n > 1) throw { type: "recovery_not_needed" };
    return undefined;
  };
  // The other device has not let this one into its group yet.
  const noPlace = (n: number) => (n > 1 ? { outcome: "ask_admit" } : undefined);
  for (const own of [false, true]) {
    const other = lostList({
      version: 5,
      body: "other",
      signature: "OTHER",
      signer_device_id: own ? MY_DEV : "cc".repeat(16),
    });
    const want = own
      ? { kind: "not_needed" }
      : { kind: "other_device", deviceIds: [] };
    // Refused by the server because the other list was there first.
    const refused = world({
      put: [{ landed: false, reply: STALE_LIST }],
      over: { [RECOVER.preview]: notNeeded },
    });
    refused.over["GET seats"] = () => {
      if (puts(refused.h).length > 0) refused.list = other;
      return undefined;
    };
    assert.deepEqual(await refused.run(), want);
    assert.equal(refused.signs, 1);
    assert.equal(refused.entry(), null);
    // Followed here while the review or the native pages were open, or the
    // token is gone.
    for (const error of [
      { type: "recovery_refused_rollback", channel_id: CH },
      { type: "recovery_refused_changed", channel_id: CH },
      { type: "seat_list_behind", channel_id: CH, have: 4, need: 5 },
      { type: "invalid_argument", field: "token" },
    ]) {
      const during = world({
        over: {
          [RECOVER.preview]: notNeeded,
          [RECOVER.commit]: () => {
            during.list = other;
            throw error;
          },
        },
      });
      assert.deepEqual(await during.run(), want, error.type);
      assert.equal(during.reviews.length, 1);
      assert.equal(during.entry(), null);
      assert.equal(puts(during.h).length, 0);
    }
    const outside = world({
      over: {
        [RECOVER.preview]: noPlace,
        [RECOVER.commit]: () => {
          outside.list = other;
          throw { type: "recovery_refused_rollback", channel_id: CH };
        },
      },
    });
    assert.deepEqual(
      await outside.run(),
      own ? { kind: "asked_to_join" } : want,
    );
    // Signed in an earlier run, and refused when this one sent it again.
    const resumed = world({
      createFails: [{ source: "transport" }],
      put: [{ landed: false, reply: STALE_LIST }],
    });
    assert.deepEqual(await resumed.run(), { kind: "pending", why: "network" });
    resumed.over["GET seats"] = () => {
      if (puts(resumed.h).length > 0) resumed.list = other;
      return undefined;
    };
    resumed.over[RECOVER.preview] = () => {
      if (resumed.record === null) throw { type: "recovery_not_needed" };
      return undefined;
    };
    assert.deepEqual(await resumed.run(), want);
    assert.equal(resumed.signs, 1);
  }
  // Nobody was asked anything: there was nothing to recover.
  const first = world({
    list: lostList({ signer_device_id: "cc".repeat(16) }),
    over: {
      [RECOVER.preview]: () => {
        throw { type: "recovery_not_needed" };
      },
    },
  });
  assert.deepEqual(await first.run(), { kind: "not_needed" });
});

test("recovery: a refusal of the reviewed list starts over once; an old list that is really served is refused with its own reason", async () => {
  for (const type of [
    "recovery_refused_rollback",
    "recovery_refused_changed",
  ]) {
    const refused = { type, channel_id: CH };
    const said = { source: "native", error: refused };
    // The fresh preview refuses what the server serves: no second review.
    const served = world({
      over: {
        [RECOVER.preview]: (n) => {
          if (n > 1) throw refused;
          return undefined;
        },
        [RECOVER.commit]: () => {
          throw refused;
        },
      },
    });
    await assert.rejects(served.run(), said);
    assert.equal(served.reviews.length, 1);
    // Refused after a second review too: said, not asked without end.
    const again = world({
      over: {
        [RECOVER.commit]: () => {
          throw refused;
        },
      },
    });
    await assert.rejects(again.run(), said);
    assert.equal(again.reviews.length, 2);
    // The list changed and can still be recovered here.
    const once = world({
      over: {
        [RECOVER.commit]: (n) => {
          if (n === 1) throw refused;
          return undefined;
        },
      },
    });
    assert.deepEqual(await once.run(), { kind: "done" });
    assert.equal(once.reviews.length, 2);
    for (const w of [served, again]) {
      assert.equal(puts(w.h).length, 0);
      assert.equal(w.entry(), null);
    }
  }
});

test("recovery: what the engine answers instead of a review", async () => {
  const at = (r: unknown, thrown = false) =>
    world({
      over: {
        [RECOVER.preview]: (n) => {
          if (n > 1) return undefined;
          if (thrown) throw r;
          return r;
        },
      },
    });
  assert.deepEqual(await at({ outcome: "ask_admit" }).run(), {
    kind: "asked_to_join",
  });
  assert.deepEqual(await at({ type: "recovery_not_needed" }, true).run(), {
    kind: "not_needed",
  });
  assert.deepEqual(
    await at(
      { type: "recovery_blocked_by_device", device_ids: ["cc", 7] },
      true,
    ).run(),
    { kind: "other_device", deviceIds: ["cc"] },
  );
  assert.deepEqual(await at({ type: "busy" }, true).run(), { kind: "busy" });
  await assert.rejects(at({ type: "recovery_refused_rollback" }, true).run());
  const adopt = at({ outcome: "adopt_first" });
  assert.deepEqual(await adopt.run(), { kind: "done" });
  assert.equal(cmds(adopt.h, "e2ee_text_seat_list_verify").length, 2);
});

/** A refusal of the list itself, then of what it needs. */
const refusal = (type: string, extra: Record<string, unknown> = {}) =>
  res(400, { type, ...extra });

test("recovery refused: NotOwner or no place at the write means another device manages it; the record is ended", async () => {
  for (const reply of [
    refusal("NotOwner"),
    refusal("FailedValidation", {
      error: "seat list signer device holds no leaf",
    }),
  ]) {
    const w = world({ put: [{ landed: false, reply }] });
    assert.deepEqual(await w.run(), { kind: "other_device", deviceIds: [] });
    assert.equal(cmds(w.h, RECOVER.abandon).length, 1);
    assert.equal(w.record, null);
    assert.equal(w.entry(), null);
    assert.equal(w.signs, 1, "never signed again");
  }
});

test("recovery refused: NotOwner at the group is the same, and the list is never sent", async () => {
  const w = world({
    createFails: [
      { source: "server", status: 403, type: "NotOwner", body: {} },
    ],
  });
  assert.deepEqual(await w.run(), { kind: "other_device", deviceIds: [] });
  assert.equal(puts(w.h).length, 0);
  assert.equal(w.record, null);
});

test("recovery refused: a list that needs other bytes is ended, then reviewed again with who was removed", async () => {
  const w = world({
    put: [
      {
        landed: false,
        reply: refusal("SeatListNamesRemovedUsers", { users: [BOB, 3] }),
      },
    ],
  });
  assert.deepEqual(await w.run(), { kind: "done" });
  assert.deepEqual(w.noted, [[4, [BOB]]]);
  assert.equal(cmds(w.h, RECOVER.abandon).length, 1);
  assert.equal(w.signs, 2);
  assert.deepEqual(
    w.reviews.map((r) => r.restarted),
    [false, true],
  );
  assert.equal(w.created.length, 2, "a second group for the second list");
  const sent = puts(w.h).map(
    (p) => (p.body as { signature: string }).signature,
  );
  assert.deepEqual(sent, ["OWN1", "OWN2"]);
});

test("control: a refusal after an unanswered send is read back before anything is dropped", async () => {
  // The first PUT landed without an answer; its repeat is refused.
  const w = world({
    put: [
      { landed: true, reply: "transport" },
      { landed: false, reply: refusal("NotOwner") },
    ],
  });
  assert.deepEqual(await w.run(), { kind: "done" });
  assert.equal(cmds(w.h, RECOVER.abandon).length, 0);
  // The read-back fails: nothing is dropped, the app keeps checking.
  const b = world({
    put: [
      { landed: true, reply: "transport" },
      { landed: false, reply: refusal("NotOwner") },
    ],
    over: { "GET seats": (n) => (n > 1 ? res(503) : undefined) },
  });
  assert.deepEqual(await b.run(), { kind: "pending", why: "read_back" });
  assert.notEqual(b.record, null);
  assert.equal(b.entry()?.ended, true, "it is never sent again");
  b.over = {};
  assert.deepEqual(await b.settle(), { kind: "landed" });
});

test("recovery: the daily limit of groups says when; the signed list stays for the resume", async () => {
  const w = world({
    createFails: [
      {
        source: "server",
        status: 429,
        type: "InSlowmode",
        body: { retry_after: 7200 },
      },
    ],
  });
  assert.deepEqual(await w.run(), {
    kind: "wait_until_tomorrow",
    retryAfterMs: 7_200_000,
  });
  assert.equal(puts(w.h).length, 0);
  assert.deepEqual(storedRecovery(w.h.port, CH), {
    kind: "recovery",
    sameSession: true,
    discardable: true,
  });
  assert.deepEqual(await w.run(), { kind: "done" });
  assert.equal(w.signs, 1);
});

test("recovery discard: ended first, then read, then abandoned; one that may have landed is kept", async () => {
  const w = world({ createFails: [{ source: "transport" }] });
  assert.deepEqual(await w.run(), { kind: "pending", why: "network" });
  assert.deepEqual(pendingSeats(w.h.port, CH), {
    kind: "seats",
    reasonRequired: false,
    discardable: true,
  });
  assert.deepEqual(await discardRecovery(w.h.ops, w.h.port, CH), {
    discarded: true,
  });
  assert.equal(w.record, null);
  assert.equal(w.entry(), null);
  const s = await sentUnanswered(false);
  assert.equal(storedRecovery(s.h.port, CH).discardable, false);
  assert.deepEqual(await discardRecovery(s.h.ops, s.h.port, CH), {
    discarded: false,
    why: "maybe_accepted",
  });
  assert.notEqual(s.record, null);
});

test("recovery: rate limits alone never make the publish maybe-accepted", async () => {
  const w = world({
    put: [1, 2, 3].map(() => ({ landed: false, reply: res(429, null, 10) })),
  });
  assert.deepEqual(await w.run(), { kind: "pending", why: "network" });
  assert.equal(w.entry()?.answer, "refused");
  assert.equal(storedRecovery(w.h.port, CH).discardable, true);
});

test("recovery: a read-back and a discard stand back from any owner change, not only from a recovery", async () => {
  const seen: unknown[] = [];
  const h = harness({
    routes: seatsRoutes([res(200)]),
    invoke: {
      e2ee_text_seat_list_verify: () => verdict([ME, BOB]),
      e2ee_text_seat_list_sign: async () => {
        seen.push(
          recoveryRunning(h.port, CH),
          await settleRecovery(h.ops, h.port, CH),
          await discardRecovery(h.ops, h.port, CH),
        );
        return v3;
      },
      e2ee_text_state: () => nativeState([{ user_id: ME, device_id: MY_DEV }]),
    },
  });
  await setSeats(h.ops, h.port, CH, [ME, BOB], 5);
  assert.deepEqual(seen, [
    true,
    { kind: "running" },
    { discarded: false, why: "busy" },
  ]);
  assert.equal(recoveryRunning(h.port, CH), false);
});

test("recovery: a run ends with its manager: no page is answered for nobody and the channel is free again", async () => {
  const w = world();
  let ask!: () => void;
  const asked = new Promise<void>((r) => (ask = r));
  const p = recoverChannel(w.h.ops, w.h.port, CH, {
    signal: w.abort.signal,
    retryBudget: 1,
    review: () => {
      ask();
      return new Promise(() => undefined);
    },
    released: () => [],
    noteReleased: () => undefined,
    createGroup: async () => undefined,
    signing: () => undefined,
  });
  await asked;
  assert.equal(recoveryRunning(w.h.port, CH), true);
  assert.deepEqual(await w.settle(), { kind: "running" });
  w.abort.abort();
  await assert.rejects(p, { reason: "aborted" });
  assert.equal(w.cancels, 1);
  assert.equal(w.signs, 0);
  assert.equal(recoveryRunning(w.h.port, CH), false);
});

test("a stored protect or wipe is settled from the owner's click: nothing is signed, no wipe goes out", async () => {
  const held = heldHistory();
  const wipeList = wipeListOver(held);
  const wipe = JSON.stringify({
    v: 1,
    op: "wipe",
    signed: wipeList,
    sent: true,
  });
  const settle = (h: Harness) => settleStoredChange(h.ops, h.port, CH, 2);
  const at = (server: ReturnType<typeof historyServer>, entry: string) => {
    _resetOwnerFlowsForTest();
    const h = historyHarness(server);
    h.store.set(publishStoreKey(ME, CH), entry);
    return h;
  };
  const quiet = (h: Harness, name: string) => {
    assert.equal(count(h, SIGN), 0, name);
    assert.equal(posts(h).length, 0, name);
    assert.equal(h.store.size, 0, name);
  };
  // A wipe that landed is followed, one that did not is dropped.
  const landed = at(historyServer({ list: wipeList }), wipe);
  await settle(landed);
  assert.equal(verifiedBody(landed), wipeList.body);
  quiet(landed, "landed");
  const dropped = at(historyServer({ list: held }), wipe);
  await settle(dropped);
  assert.equal(count(dropped, VERIFY), 0);
  quiet(dropped, "dropped");
  // A protect: followed where it landed, else sent again as it was signed.
  const g1 = boundaryGenesis(MSG1);
  const protectEntry = (wiped: boolean) =>
    JSON.stringify({ v: 2, op: "protect", geneses: [g1], wipe: wiped });
  const done = at(historyServer({ list: g1 }), protectEntry(false));
  await settle(done);
  assert.equal(count(done, VERIFY), 1);
  assert.equal(puts(done).length, 0);
  quiet(done, "protect landed");
  const again = at(historyServer(), protectEntry(false));
  await settle(again);
  assert.deepEqual(
    puts(again).map((p) => p.body),
    [{ seat_list: wireOf(g1) }],
  );
  quiet(again, "protect sent again");
  const never = at(historyServer(), protectEntry(true));
  await settle(never);
  assert.equal(puts(never).length, 0, "a wipe is not sent again");
  quiet(never, "protect with a wipe");
  // Another device's list is there: the stored one is out of the way, which
  // is all that was asked for.
  const foreign = at(historyServer({ list: held }), protectEntry(false));
  await settle(foreign);
  quiet(foreign, "protect overtaken");
  // Nothing stored: nothing to do.
  _resetOwnerFlowsForTest();
  const none = historyHarness(historyServer({ list: held }));
  await settle(none);
  assert.deepEqual(none.trace, []);
});

test("a stored change that can't be checked now stays stored, and the click ends", async () => {
  const g1 = boundaryGenesis(MSG1);
  const wipe = { v: 1, op: "wipe", signed: wipeListOver(heldHistory()) };
  const plain = { v: 1, op: "protect", signed: genesis() };
  const journal = { v: 2, op: "protect", geneses: [g1], wipe: false };
  const lost = {
    [`GET /channels/${CH}/seats`]: () => "transport" as const,
    [`GET /channels/${CH}`]: () => "transport" as const,
  };
  const unsent = {
    [`GET /channels/${CH}/seats`]: () => res(200, seatsBody(null)),
    [`GET /channels/${CH}`]: () => res(200, { _id: CH, protected: false }),
    [`PUT /channels/${CH}/protect`]: () => "transport" as const,
  };
  for (const [name, entry, routes] of [
    ["wipe", { ...wipe, sent: true }, lost],
    ["protect", plain, lost],
    ["protect with history", journal, lost],
    ["protect, not sent", plain, unsent],
    ["protect with history, not sent", journal, unsent],
  ] as [string, object, Parameters<typeof harness>[0]["routes"]][]) {
    _resetOwnerFlowsForTest();
    const h = harness({ routes });
    const raw = JSON.stringify(entry);
    h.store.set(publishStoreKey(ME, CH), raw);
    await assert.rejects(
      settleStoredChange(h.ops, h.port, CH, 2),
      { source: "transport" },
      name,
    );
    assert.equal(h.store.get(publishStoreKey(ME, CH)), raw, name);
    assert.ok(h.sleeps.length >= 2, name);
  }
  // A change of the seats may need a reason: its own screen finishes it.
  _resetOwnerFlowsForTest();
  const seats = harness({ routes: lost });
  seats.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({ v: 1, op: "seats", signed: genesis({ version: 2 }) }),
  );
  await assert.rejects(settleStoredChange(seats.ops, seats.port, CH, 2), {
    source: "client",
    reason: "publish_in_flight",
  });
  assert.equal(seats.calls.length, 0);
  assert.equal(seats.store.size, 1);
});

// ---- Whose list it is, before an owner's action verifies one ----

type AskedPort = ProtectedTextPort & {
  seatListServer?: NonNullable<ProtectedTextPort["seatListServer"]>;
};

/** `setSeats` over a held v1, with what the port says of its server. */
function askingHarness(
  server: AskedPort["seatListServer"],
  over: Partial<Parameters<typeof harness>[0]> = {},
) {
  const h = harness({
    routes: listRoutes(heldV1, nextV2, [res(200)]),
    invoke: seatNative(nextV2),
    ...over,
  });
  (h.port as AskedPort).seatListServer = server;
  return h;
}
const verified = (h: Harness) =>
  cmds(h, "e2ee_text_seat_list_verify").map((c) => {
    const { serverId, ordinary } = c.args as Record<string, unknown>;
    return { serverId, ordinary };
  });

// Control: verify at once with neither key, or never end the wait, and this
// fails.
test("an owner's action verifies a first list once its server is known, and fails if that never comes", async () => {
  let asked = 0;
  const h = askingHarness(() => (++asked <= 3 ? "not_yet" : { serverId: "P" }));
  await setSeats(h.ops, h.port, CH, [ME, BOB], 5);
  assert.deepEqual(h.sleeps, [500, 500, 500]);
  assert.ok(verified(h).length > 0);
  for (const v of verified(h)) {
    assert.deepEqual(v, { serverId: "P", ordinary: undefined });
  }
  assert.equal(puts(h).length, 1);

  _resetOwnerFlowsForTest();
  // The harness ends a wait without a limit
  const never = askingHarness(() => "not_yet", { sleepRejectsAfter: 50 });
  await assert.rejects(setSeats(never.ops, never.port, CH, [ME, BOB], 5), {
    source: "client",
    reason: "server_not_known",
  });
  assert.equal(never.sleeps.length, 20);
  assert.deepEqual(verified(never), []);
  assert.equal(signArgs(never).length, 0);
  assert.equal(puts(never).length, 0);
});

// Control: wait for the server of a list that is held already, and this
// fails.
test("a list already held is verified without waiting, for no server by name", async () => {
  const h = askingHarness(() => "not_yet", {
    state: {
      native: {
        ...nativeState([{ user_id: ME, device_id: MY_DEV }]),
        seat_list: { version: 1 },
      } as unknown as ManagerState["native"],
    },
  });
  await setSeats(h.ops, h.port, CH, [ME, BOB], 5);
  assert.deepEqual(h.sleeps, []);
  assert.deepEqual(verified(h)[0], { serverId: undefined, ordinary: undefined });
  assert.equal(puts(h).length, 1);
});

// Control: drop the conflict check of `listServer`, or ask it only once
// before the wait, and this fails.
test("while servers disagree about a channel an owner's action verifies and signs nothing", async () => {
  for (const after of [0, 2]) {
    _resetOwnerFlowsForTest();
    let asked = 0;
    const h = askingHarness(() => "not_yet");
    h.port.serverConflict = () => asked++ >= after;
    await assert.rejects(setSeats(h.ops, h.port, CH, [ME, BOB], 5), {
      source: "client",
      reason: "server_conflict",
    });
    assert.equal(h.sleeps.length, after);
    assert.deepEqual(verified(h), []);
    assert.equal(signArgs(h).length, 0);
    assert.equal(puts(h).length, 0);
  }
});

// ---- A reason for a stored list the server wants one for ----

// Control: pass no reason, or leave the lists of owner devices out, and this
// fails.
test("a batch's reason goes with a stored list that needs one, by either call, and stays with it", async () => {
  const server = { reason: null };
  for (const [label, entry, want] of [
    ["seats of a batch", { server }, "why"],
    ["owner devices of a batch", { server, ownerDevices: true }, "why"],
    ["a reason that was refused", { server: { reason: "too long" } }, "why"],
    ["one channel's seats", {}, "why"],
    // Never another flow's reason
    ["one channel's owner devices", { ownerDevices: true }, undefined],
  ] as const) {
    for (const call of ["base", "sendStored"] as const) {
      _resetOwnerFlowsForTest();
      const h = harness({
        routes: listRoutes(heldV1, nextV2, [res(200)]),
        invoke: seatNative(nextV2),
      });
      const key = publishStoreKey(ME, CH);
      h.store.set(
        key,
        JSON.stringify({
          v: 1,
          op: "seats",
          signed: nextV2,
          answer: "refused",
          reasonRequired: true,
          ...entry,
        }),
      );
      await withBatchChannels(h.ops, h.port, [CH], async ([c]) => {
        await c[call]("why");
      });
      const where = `${label}, ${call}`;
      assert.equal(puts(h).length, 1, where);
      const { headers } = puts(h)[0] as { headers?: Record<string, string> };
      assert.equal(headers?.["X-Audit-Log-Reason"], want, where);
      if ("server" in entry) {
        const kept = JSON.parse(h.storeAtPut[0] ?? "null");
        assert.equal(kept.server.reason, "why", where);
      }
    }
  }
  // One that was not refused for its reason keeps its own
  _resetOwnerFlowsForTest();
  const h = harness({
    routes: listRoutes(heldV1, nextV2, [res(200)]),
    invoke: seatNative(nextV2),
  });
  h.store.set(
    publishStoreKey(ME, CH),
    JSON.stringify({
      v: 1,
      op: "seats",
      signed: nextV2,
      answer: "sent",
      server: { reason: "first" },
    }),
  );
  await withBatchChannels(h.ops, h.port, [CH], async ([c]) => {
    await c.base("why");
  });
  const [put] = puts(h) as { headers?: Record<string, string> }[];
  assert.equal(put.headers?.["X-Audit-Log-Reason"], "first");
});
