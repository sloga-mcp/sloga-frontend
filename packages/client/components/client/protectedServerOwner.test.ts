// Spec for the owner's work on many channels of a Protected server, run with
// Node's built-in runner from packages/client:
//   node --conditions=browser --test components/client/protectedServerOwner.test.ts
//
// The seat list flow of each channel is the real one (protectedTextOwner.ts).
// The server and native are fakes that refuse what the real ones refuse.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import {
  AT,
  channelAnswer,
  checkAnswer,
  refusalAnswer,
  seatsAnswer,
  stateAnswer,
} from "./protectedServerAnswers.testing.ts";
import type { MemberList } from "./protectedServerMembers.ts";
import {
  type ChannelLists,
  type ProtectedServerPort,
  ProtectedServerOwner,
  SERVER_BATCH_KEY_PREFIX,
} from "./protectedServerOwner.ts";
import type {
  ServerBatchProgress,
  ServerSignRequest,
  ServerSnapshot,
  TextServerCommandArgs,
} from "./protectedServerTypes.ts";
import { recoverySeats } from "./protectedText.ts";
import {
  RECOVERY_END_DELAY_MS,
  _resetOwnerFlowsForTest,
  publishStoreKey,
} from "./protectedTextOwner.ts";
import type {
  GroupOps,
  ManagerState,
  ProtectedTextPort,
  TextApiResponse,
} from "./protectedTextTypes.ts";

const ME = "01ME";
const DEV = "a".repeat(32);
const S = "01SERVER";
const REASON = "The person left the team";

beforeEach(() => _resetOwnerFlowsForTest());

interface Channel {
  /** The served list. */
  version: number;
  seats: string[];
  signer: string;
  /** Seated on the server; what is not is released and cooling. */
  active: string[];
  ownerSigner: "known" | "removed" | "unknown";
  bound: string | undefined;
  /** Native's refusal of an owner-device change here. */
  authorityRefusal?: Record<string, unknown>;
}

const listBody = (id: string, version: number, seats: string[]) =>
  `channel_id:${id}\nversion:${version}\nseats:${seats.join(",")}`;

const parseList = (body: string) => {
  const line = (key: string) =>
    body.split("\n").find((l) => l.startsWith(`${key}:`))?.slice(key.length + 1);
  return {
    version: Number(line("version")),
    seats: (line("seats") ?? "").split(","),
  };
};

const res = (status: number, body: unknown = null): TextApiResponse => ({
  status,
  resetAfterMs: null,
  body,
});

/** The server's own refusal. */
const refused = (type: string, more?: Record<string, unknown>) => {
  const { status, body } = refusalAnswer(type, more);
  return res(status, body);
};

/** One app run; `store` and `channels` outlive it. */
function world(ids: string[]) {
  const w = {
    channels: new Map<string, Channel>(
      ids.map((id) => [
        id,
        {
          version: 2,
          seats: [ME, "ann", "bob"],
          signer: DEV,
          active: [ME, "ann", "bob"],
          ownerSigner: "known" as const,
          bound: S,
        },
      ]),
    ),
    store: new Map<string, string>(),
    self: ME,
    /** Every PUT and POST that reached the server. */
    puts: [] as {
      path: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }[],
    /** Each approval asked of the owner. */
    dialogs: [] as TextServerCommandArgs["e2ee_text_server_seats_sign"][],
    /** Lists native was asked for without a dialog, refused ones included. */
    quiet: [] as string[],
    /** Most channels one dialog can show. */
    fits: 25,
    dialog: null as null | (() => unknown),
    put: null as null | ((id: string) => TextApiResponse | "transport" | null),
    get: null as null | (() => TextApiResponse | null),
    /** Channels whose servers disagree about whose they are. */
    disputed: new Set<string>(),
    post: null as null | (() => TextApiResponse | "transport" | null),
    state: null as null | (() => TextApiResponse),
    progress: [] as ServerBatchProgress[],
    snapshot: undefined as ServerSnapshot | undefined,
    unreadableSince: new Map<string, number>(),
    /** Released, and no longer named by the server at all. */
    forgotten: new Set<string>(),
    /** What native signs of the people it is asked for. */
    signs: (_: string, seats: string[]) => seats,
    slept: [] as number[],
    onSleep: null as null | (() => void),
    held: new Map<string, ManagerState>(),
    confirm: { settled: [], waiting: [] } as Record<string, unknown>,
    refreshed: [] as string[],
    /** What the app holds of the lists, by itself: see `shown`. */
    lists: [] as ChannelLists[],
    /** Complete, or null: not known. */
    members: null as MemberList | null,
    membersAsked: 0,
    readAgain: [] as string[],
    created: [] as string[],
    told: [] as string[],
    now: 1_000_000,
  };
  return w;
}
type World = ReturnType<typeof world>;

const signedList = (id: string, version: number, seats: string[]) => ({
  body: listBody(id, version, seats),
  signature: `sig-${id}-${version}`,
  version,
  seats,
  device_cap: 2,
  signer_user_id: ME,
  signer_device_id: DEV,
  added_users: [],
  cap_raised: false,
});

function start(w: World): ProtectedServerOwner {
  const native = (id: string) => {
    const c = w.channels.get(id);
    return c === undefined
      ? null
      : {
          channel_id: id,
          state: "active",
          group_id: `g-${id}`,
          generation: 0,
          epoch: 4,
          members: [],
          owner_pin: null,
          server_bound: c.bound,
          owner_signer: c.ownerSigner,
          seat_list: {
            version: c.version,
            seats: c.seats,
            device_cap: 2,
            signer_user_id: ME,
            signer_device_id: c.signer,
          },
        };
  };
  const invoke = async (cmd: string, a: Record<string, unknown>) => {
    const id = a.channelId as string;
    if (cmd === "e2ee_text_state") return native(id);
    if (cmd === "e2ee_text_seat_list_verify") {
      const l = parseList((a.list as { body: string }).body);
      return {
        status: "accepted",
        version: l.version,
        seats: l.seats,
        device_cap: 2,
        signer_user_id: ME,
        signer_device_id: DEV,
        pinned_now: false,
      };
    }
    if (cmd === "e2ee_text_seat_list_sign") {
      const c = w.channels.get(id);
      w.quiet.push(id);
      // Native refuses every single-channel list there, removals included
      if (c?.ownerSigner === "removed") {
        throw {
          type: "server_owner_mismatch",
          server_id: S,
          channel_id: id,
          removed: true,
        };
      }
      return signedList(id, (c?.version ?? 0) + 1, a.seats as string[]);
    }
    throw { type: "invalid_argument", field: `unscripted ${cmd}` };
  };
  const api: ProtectedTextPort["api"] = async (method, path, body, headers) => {
    const seats = /^\/channels\/(.+)\/seats$/.exec(path)?.[1];
    if (seats !== undefined) {
      const c = w.channels.get(seats);
      if (c === undefined) return res(404);
      if (method === "GET") {
        const scripted = w.get?.() ?? null;
        if (scripted !== null) return scripted;
        const active = c.active.map((user_id) => ({ user_id, seated_at: AT }));
        const cooling = c.seats
          .filter((u) => !c.active.includes(u) && !w.forgotten.has(u))
          .map((user_id) => ({
            user_id,
            released_at: AT,
            cooldown_until: AT,
          }));
        const answer = seatsAnswer({
          list: {
            version: c.version,
            body: listBody(seats, c.version, c.seats),
            signature: `sig-${seats}-${c.version}`,
            signer_user_id: ME,
            signer_device_id: c.signer,
            handovers: [],
          },
          as_of_epoch: 4,
          as_of_group_id: `g-${seats}`,
          as_of_generation: 0,
          entitlement_device_cap: 2,
          slot_cap: 25,
          device_cap: 2,
          seats_used: active.length + cooling.length,
          seats: active,
          cooling,
          entitlement_source: "AdminGrant",
        });
        return res(200, answer);
      }
      const data = body as Record<string, unknown>;
      const next = parseList(data.body as string);
      w.puts.push({
        path,
        headers: { ...(headers ?? {}) } as Record<string, string>,
        body: data,
      });
      const scripted = w.put?.(seats) ?? null;
      if (scripted === "transport") throw new Error("network");
      if (scripted !== null) return scripted;
      const gone = c.active.filter((u) => !next.seats.includes(u));
      if (gone.length > 0 && !headers?.["X-Audit-Log-Reason"]) {
        return refused("RemovalReasonRequired");
      }
      if (next.version !== c.version + 1) {
        return refused("FailedValidation", {
          error: "seat list version must be stored version + 1",
        });
      }
      c.version = next.version;
      c.seats = next.seats;
      c.active = [...new Set([...c.active, ...next.seats])].filter((u) =>
        next.seats.includes(u),
      );
      if (c.ownerSigner === "removed") c.ownerSigner = "known";
      c.signer = DEV;
      return res(200);
    }
    if (path === `/servers/${S}/protected_channels/reserve`) {
      const answer = { channel_id: "NEW", expires_at: AT };
      checkAnswer("ResponseChannelReservation", answer);
      return res(200, answer);
    }
    if (path === `/servers/${S}/protected_channels`) {
      w.puts.push({ path, headers: {}, body: body as Record<string, unknown> });
      const scripted = w.post?.() ?? null;
      if (scripted === "transport") throw new Error("network");
      if (scripted !== null) return scripted;
      w.created.push("NEW");
      // The channel, as every other creation answers it
      return res(200, {
        channel_type: "TextChannel",
        _id: "NEW",
        server: S,
        name: (body as { name: string }).name,
        protected: true,
      });
    }
    if (path === `/servers/${S}/protected_state`) {
      const there = [...w.channels.keys(), ...w.created];
      return (
        w.state?.() ??
        res(
          200,
          stateAnswer(
            S,
            there.map((id) => channelAnswer(id)),
          ),
        )
      );
    }
    throw new Error(`unscripted ${method} ${path}`);
  };
  const port = {
    selfUserId: w.self,
    selfDeviceId: DEV,
    formatsV2: () => true,
    historySetting: () => true,
    invoke,
    api,
    pinCallIdentities: async (_: string, t: string[]) => t,
    ownDeviceListing: async () => ({ hash: "h", listing: [] }),
    ack: async () => undefined,
    now: () => w.now,
    sleep: async (ms: number, signal: AbortSignal) => {
      // As in the app, which reads it at once
      assert.equal(signal.aborted, false);
      w.slept.push(ms);
      w.onSleep?.();
    },
    log: () => undefined,
    channelInfo: (channelId: string) =>
      w.channels.has(channelId) || w.created.includes(channelId)
        ? {
            channelId,
            name: channelId,
            serverId: S,
            serverOwnerId: ME,
            serverProtected: true,
            locallyPinned: true,
          }
        : null,
    displayNames: (ids: string[]) =>
      ids.map((user_id) => ({ user_id, name: user_id })),
    store: {
      get: (k: string) => w.store.get(k) ?? null,
      set: (k: string, v: string) => {
        w.store.set(k, v);
        return true;
      },
      delete: (k: string) => void w.store.delete(k),
    },
    notify: () => undefined,
    serverConflict: (id: string) => w.disputed.has(id),
  } as unknown as ProtectedTextPort;
  const ops = {
    ensureJoined: async () => undefined,
    createGroup: async () => ({}),
    removeDevices: async () => undefined,
    catchUp: async () => undefined,
    refresh: async (id: string) => void w.refreshed.push(id),
    landHiddenHistory: async () => undefined,
    settleOlderStages: async () => undefined,
    stateOf: (id: string) => w.held.get(id) ?? null,
  } as unknown as GroupOps;
  const server: ProtectedServerPort = {
    invoke: (async (cmd: string, args: never) => {
      if (cmd === "e2ee_text_server_owner_confirm") return w.confirm;
      const a = args as TextServerCommandArgs["e2ee_text_server_seats_sign"];
      const r: ServerSignRequest = a.request;
      if (r.kind === "genesis") {
        w.dialogs.push(a);
        return [
          { channel_id: r.channel_id, signed: signedList(r.channel_id, 1, r.seats) },
        ];
      }
      for (const c of r.changes) {
        const held = w.channels.get(c.channel_id);
        if (r.kind === "authority" && held?.authorityRefusal) {
          throw { ...held.authorityRefusal, channel_id: c.channel_id };
        }
        if (r.kind === "seats" && held?.ownerSigner === "removed") {
          throw {
            type: "server_owner_mismatch",
            server_id: S,
            channel_id: c.channel_id,
            removed: true,
          };
        }
        assert.equal(c.server_list.version, held?.version, "over the held list");
      }
      if (r.changes.length > w.fits) {
        throw { type: "invalid_argument", field: "changes" };
      }
      w.dialogs.push(a);
      const refused = w.dialog?.();
      if (refused) throw refused;
      return r.changes.map((c) => ({
        channel_id: c.channel_id,
        signed: signedList(
          c.channel_id,
          c.server_list.version + 1,
          w.signs(c.channel_id, c.seats),
        ),
      }));
    }) as ProtectedServerPort["invoke"],
    offered: () => true,
    serverName: () => "Team",
    channelIds: () => [...w.channels.keys()],
    channelName: (id) => id,
    deviceNames: () => [],
    snapshotOf: () => w.snapshot,
    listsOf: () => w.lists,
    members: () => w.members,
    readMembers: () => void w.membersAsked++,
    readAgain: (ids) => void w.readAgain.push(...ids),
    unreadableSince: () => w.unreadableSince,
    tellNative: async (_, id) => void w.told.push(id ?? "-"),
    keptSeats: (held, snapshot, refused) =>
      recoverySeats(held, snapshot, w.self, refused),
  };
  return new ProtectedServerOwner(ops, port, server, (p) =>
    w.progress.push(p),
  );
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => `C${i}`);
const addCat = (channels: string[]) =>
  channels.map((channelId) => ({ channelId, add: ["cat"], remove: [] }));
const seatsOf = (w: World, id: string) => w.channels.get(id)?.seats;

test("one approval changes 8 channels; every PUT says it is a server's", async () => {
  const w = world(ids(8));
  const out = await start(w).changeSeats(S, addCat(ids(8)));
  assert.equal(w.dialogs.length, 1);
  assert.equal(out.stopped, null);
  assert.deepEqual(out.progress.done.sort(), ids(8));
  assert.equal(out.progress.total, 8);
  assert.equal(w.puts.length, 8);
  for (const p of w.puts) assert.equal(p.headers["X-Protected-Server"], "1");
  for (const id of ids(8)) assert.deepEqual(seatsOf(w, id), [ME, "ann", "bob", "cat"]);
  // "3 of 8 done" on the way
  assert.ok(w.progress.some((p) => p.done.length === 3 && p.total === 8));
  assert.ok([...w.store.keys()].every((k) => k.startsWith(SERVER_BATCH_KEY_PREFIX)));
});

// Control: send the first list before the others are stored, and this fails.
test("every list is stored before the first is sent; a restart sends the same bytes and asks nobody", async () => {
  const w = world(ids(3));
  let stored: number | null = null;
  w.put = () => {
    // At the first one
    stored ??= ids(3).filter((id) =>
      w.store.has(publishStoreKey(ME, id)),
    ).length;
    return "transport";
  };
  const out = await start(w).changeSeats(S, addCat(ids(3)));
  assert.equal(stored, 3);
  assert.deepEqual(out.progress.waiting.sort(), ids(3));
  const first = new Map(w.puts.map((p) => [p.path, p.body.body]));

  _resetOwnerFlowsForTest();
  w.puts = [];
  w.put = null;
  const again = start(w);
  assert.deepEqual(again.progress(S)?.waiting.sort(), ids(3));
  await again.resume(S);
  assert.equal(w.dialogs.length, 1, "no second approval");
  assert.deepEqual(new Map(w.puts.map((p) => [p.path, p.body.body])), first);
  assert.equal(w.puts[0].headers["X-Protected-Server"], "1");
  assert.deepEqual(again.progress(S)?.done.sort(), ids(3));
  assert.equal(again.dismiss(S), true);
  assert.equal(w.store.size, 0);
});

// Control: leave the account out of the key, and this fails.
test("another account on this device neither sees nor sends the batch", async () => {
  const w = world(ids(2));
  w.put = () => "transport";
  await start(w).changeSeats(S, addCat(ids(2)));
  _resetOwnerFlowsForTest();
  w.puts = [];
  w.put = null;
  w.self = "01OTHER";
  const other = start(w);
  assert.equal(other.progress(S), null);
  await other.resume(S);
  assert.equal(w.puts.length, 0);
});

test("one channel without an answer holds nothing up, and goes out later", async () => {
  const w = world(ids(4));
  w.put = (id) => (id === "C1" ? res(503) : null);
  const o = start(w);
  const out = await o.changeSeats(S, addCat(ids(4)));
  assert.deepEqual(out.progress.done.sort(), ["C0", "C2", "C3"]);
  assert.deepEqual(out.progress.waiting, ["C1"]);
  assert.equal(o.dismiss(S), false, "not over yet");
  w.put = null;
  await o.resume(S);
  assert.deepEqual(o.progress(S)?.waiting, []);
  assert.deepEqual(seatsOf(w, "C1"), [ME, "ann", "bob", "cat"]);
});

// Control: count every channel nothing is stored for as done, and this fails.
test("a list settled elsewhere counts as done only if it is the one signed here", async () => {
  const w = world(ids(2));
  w.put = () => "transport";
  await start(w).changeSeats(S, addCat(ids(2)));
  _resetOwnerFlowsForTest();
  for (const id of ids(2)) w.store.delete(publishStoreKey(ME, id));
  // C0 landed; C1 went to another device of the owner
  Object.assign(w.channels.get("C0") ?? {}, { version: 3 });
  Object.assign(w.channels.get("C1") ?? {}, { version: 3, signer: "b".repeat(32) });
  const o = start(w);
  await o.resume(S);
  assert.deepEqual(o.progress(S)?.done, ["C0"]);
  assert.deepEqual(o.progress(S)?.leftOut, [{ channelId: "C1", why: "moved" }]);
});

// Control: end the batch at the first refusal, and this fails.
test("what one dialog can't show is asked in halves; a refused half keeps the first", async () => {
  const w = world(ids(8));
  w.fits = 2;
  const out = await start(w).changeSeats(S, addCat(ids(8)));
  assert.deepEqual(
    w.dialogs.map((d) => (d.request as { changes: unknown[] }).changes.length),
    [2, 2, 2, 2],
  );
  assert.equal(out.progress.done.length, 8);

  _resetOwnerFlowsForTest();
  const no = world(ids(4));
  no.fits = 2;
  no.dialog = () => (no.dialogs.length === 2 ? { type: "declined" } : null);
  const part = await start(no).changeSeats(S, addCat(ids(4)));
  assert.deepEqual(part.stopped, { type: "declined" });
  assert.deepEqual(part.progress.done, ["C0", "C1"]);
  assert.equal(part.changed, "some");
  assert.equal(no.puts.length, 2);
});

// Control: end the batch where the engine says it is too much, and the first
// part fails; ask for the second half after a no to the first, and the third.
test("devices of the owner are asked in halves too; a no names the channels that are left", async () => {
  const changes = (w: World) =>
    w.dialogs.map((d) => (d.request as { changes: unknown[] }).changes.length);
  const w = world(ids(8));
  w.fits = 2;
  const out = await start(w).setOwnerDevices(S, [DEV]);
  assert.deepEqual(changes(w), [2, 2, 2, 2]);
  for (const d of w.dialogs) {
    assert.equal(d.request.kind, "authority");
    assert.deepEqual((d.request as { owner_devices: string[] }).owner_devices, [
      DEV,
    ]);
  }
  assert.equal(out.stopped, null);
  assert.deepEqual(out.progress.done.sort(), ids(8));

  // What was signed goes out and stays, the rest is named and not asked for
  const said = async (n: number) => {
    _resetOwnerFlowsForTest();
    const no = world(ids(8));
    no.fits = 2;
    no.dialog = () => (no.dialogs.length === n ? { type: "declined" } : null);
    const o = start(no);
    const part = await o.setOwnerDevices(S, [DEV]);
    assert.deepEqual(part.stopped, { type: "declined" });
    assert.equal(no.dialogs.length, n, "nothing is asked after a no");
    assert.deepEqual(o.progress(S), part.progress, "kept for a restart");
    assert.equal(no.puts.length, part.progress.done.length);
    return part;
  };
  const left = (from: number) =>
    ids(8)
      .slice(from)
      .map((channelId) => ({ channelId, why: "not_approved" }));
  const third = await said(3);
  assert.deepEqual(third.progress.done.sort(), ids(4));
  assert.deepEqual(third.progress.leftOut, left(4));
  assert.equal(third.changed, "some");
  const first = await said(1);
  assert.deepEqual(first.progress.done, []);
  assert.deepEqual(first.progress.leftOut, left(0));
  assert.equal(first.changed, "nothing");
});

// Control: go by `done` and `waiting` alone, and the second part fails; leave
// out `releasing()`, and the third does.
test("a change that stopped tells what is different now, and an earlier one doesn't count", async () => {
  const stop = { type: "invalid_argument", field: "server_state" };
  const w = world(ids(2));
  w.put = () => "transport";
  const o = start(w);
  const first = await o.changeSeats(S, addCat(["C0"]));
  assert.deepEqual([first.stopped, first.changed], [null, "some"]);

  w.dialog = () => stop;
  const next = await o.changeSeats(S, addCat(["C1"]));
  assert.deepEqual(next.stopped, stop);
  assert.deepEqual(next.progress.waiting, ["C0"], "of the change before");
  assert.equal(next.changed, "nothing");

  _resetOwnerFlowsForTest();
  const v = world(ids(1));
  Object.assign(v.channels.get("C0") ?? {}, { active: [ME, "ann"] });
  v.dialog = () => stop;
  const out = await start(v).changeSeats(S, addCat(["C0"]));
  assert.deepEqual(out.stopped, stop);
  assert.deepEqual(v.quiet, ["C0"], "someone was taken off all the same");
  assert.deepEqual(out.progress.done, []);
  assert.equal(out.changed, "released");

  // In place without someone: left out, but changed all the same
  _resetOwnerFlowsForTest();
  const x = world(ids(2));
  x.fits = 1;
  x.signs = (_, seats) => seats.filter((u) => u !== "cat");
  x.dialog = () => (x.dialogs.length === 2 ? stop : null);
  const part = await start(x).changeSeats(S, addCat(ids(2)));
  assert.deepEqual(part.stopped, stop);
  assert.deepEqual(part.progress.done, []);
  assert.deepEqual(
    part.progress.leftOut.map((l) => [l.channelId, l.why]).sort(),
    [
      ["C0", "incomplete"],
      // Asked, and it ended without a no
      ["C1", "not_made"],
    ],
  );
  assert.equal(part.changed, "some");
});

// Controls: mark every channel as not approved from the start, as it was;
// mark them after any stop; mark nothing after a no.
test("not approved is said only after a no", async () => {
  const run = async (stop: unknown, over: Partial<Channel> = {}) => {
    _resetOwnerFlowsForTest();
    const w = world(ids(2));
    Object.assign(w.channels.get("C0") ?? {}, over);
    let before: string[] = [];
    w.dialog = () => {
      const raw = w.store.get(`${SERVER_BATCH_KEY_PREFIX}${ME}:${S}`);
      const { leftOut } = JSON.parse(raw ?? "{}") as ServerBatchProgress;
      before = leftOut.map((l) => l.why);
      return stop;
    };
    const o = start(w);
    const out = await o.changeSeats(S, addCat(ids(2)));
    assert.deepEqual(before, ["not_made", "not_made"], "nobody has said no");
    assert.deepEqual(o.progress(S)?.leftOut, out.progress.leftOut, "kept");
    return [out.changed, ...out.progress.leftOut.map((l) => l.why)];
  };
  const no = { type: "declined" };
  assert.deepEqual(await run(no), ["nothing", "not_approved", "not_approved"]);
  for (const stop of [
    { type: "invalid_argument", field: "server_state" },
    { type: "busy" },
    new Error("x"),
  ]) {
    assert.deepEqual(await run(stop), ["nothing", "not_made", "not_made"]);
  }
  // Someone the server let go was taken off before the question
  assert.deepEqual(await run(no, { active: [ME, "ann"] }), [
    "released",
    "not_approved",
    "not_approved",
  ]);
});

// Control: keep only what was signed in the record, and this fails: it says
// 4 of 4.
test("a declined second dialog leaves 4 of 8, the others named as not approved, also after a restart", async () => {
  const w = world(ids(8));
  w.fits = 4;
  let kept = 0;
  w.dialog = () => {
    // Known before the first dialog is answered
    if (w.dialogs.length === 1) {
      const raw = w.store.get(`${SERVER_BATCH_KEY_PREFIX}${ME}:${S}`);
      kept = JSON.parse(raw ?? "{}").leftOut?.length ?? 0;
    }
    return w.dialogs.length === 2 ? { type: "declined" } : null;
  };
  const out = await start(w).changeSeats(S, addCat(ids(8)));
  assert.equal(kept, 8);
  const open = ["C4", "C5", "C6", "C7"].map((channelId) => ({
    channelId,
    why: "not_approved",
  }));
  const check = (p: ServerBatchProgress | null) => {
    assert.deepEqual([...(p?.done ?? [])].sort(), ["C0", "C1", "C2", "C3"]);
    assert.deepEqual(p?.leftOut, open);
    assert.equal(p?.total, 8);
  };
  check(out.progress);
  _resetOwnerFlowsForTest();
  const again = start(w);
  check(again.progress(S));
  await again.resume(S);
  check(again.progress(S));
  assert.equal(w.dialogs.length, 2, "nobody is asked by itself");
  assert.equal(again.dismiss(S), true);
});

// Control: begin the new record empty, and this fails: nobody sends C0 again.
test("a new batch carries on with the lists of the one before that have no answer", async () => {
  const w = world(ids(3));
  const o = start(w);
  w.put = (id) => (id === "C0" ? "transport" : null);
  await o.changeSeats(
    S,
    [{ channelId: "C0", add: [], remove: ["bob"] }],
    REASON,
  );
  const bytes = w.puts[0].body.body;
  // The same channel and another one: the earlier list still has no answer
  const out = await o.changeSeats(S, addCat(["C0", "C1"]), REASON);
  assert.deepEqual(out.progress.waiting, ["C0"]);
  assert.deepEqual(out.progress.done, ["C1"]);
  // Nobody was asked about it
  assert.deepEqual(out.progress.leftOut, [
    { channelId: "C0", why: "not_made" },
  ]);
  assert.equal(out.progress.total, 2, "C0 counts once");
  assert.equal(o.dismiss(S), false);

  _resetOwnerFlowsForTest();
  w.puts = [];
  w.put = null;
  const again = start(w);
  await again.resume(S);
  assert.deepEqual(w.puts.map((p) => p.body.body), [bytes]);
  assert.deepEqual(seatsOf(w, "C0"), [ME, "ann"], "the removal is not lost");
  assert.deepEqual(again.progress(S)?.waiting, []);
});

test("an earlier list that lands while the new batch runs makes room for the new change", async () => {
  const w = world(ids(1));
  const o = start(w);
  let tries = Infinity;
  w.put = () => (tries-- > 0 ? "transport" : null);
  await o.changeSeats(
    S,
    [{ channelId: "C0", add: [], remove: ["bob"] }],
    REASON,
  );
  // No answer when it is sent again first; one when the channel is read
  tries = w.puts.length;
  w.puts = [];
  await o.changeSeats(S, addCat(["C0"]), REASON);
  assert.equal(w.dialogs.length, 2);
  assert.deepEqual(seatsOf(w, "C0"), [ME, "ann", "cat"]);
  assert.deepEqual(o.progress(S)?.done, ["C0"]);
  assert.deepEqual(o.progress(S)?.leftOut, []);
});

// Control: count whatever native signed as what was asked for, and this
// fails.
test("who native leaves out is named, and a list with anyone else is never sent", async () => {
  const w = world(ids(3));
  w.signs = (id, seats) =>
    id === "C0"
      ? seats.filter((u) => u !== "cat")
      : id === "C1"
        ? [...seats, "eve"]
        : seats;
  w.put = () => "transport";
  await start(w).changeSeats(S, addCat(ids(3)), REASON);
  _resetOwnerFlowsForTest();
  w.puts = [];
  w.put = null;
  const o = start(w);
  await o.resume(S);
  assert.deepEqual(o.progress(S)?.done, ["C2"]);
  assert.deepEqual(
    [...(o.progress(S)?.leftOut ?? [])].sort((a, b) =>
      a.channelId.localeCompare(b.channelId),
    ),
    [
      { channelId: "C0", why: "incomplete", userIds: ["cat"] },
      { channelId: "C1", why: "cant_check", userIds: ["eve"] },
    ],
  );
  assert.ok(!w.puts.some((p) => p.path.includes("C1")));
});

test("a dialog that can't show even one channel ends, and signs nothing", async () => {
  const w = world(ids(1));
  w.fits = 0;
  const out = await start(w).changeSeats(S, addCat(ids(1)));
  assert.deepEqual(out.stopped, { type: "invalid_argument", field: "changes" });
  assert.equal(w.puts.length, 0);
});

// ---- Removals ----

// Control: drop the reason check before signing, and this fails.
test("taking a seated person off needs a reason before anything is signed; it goes with the PUT", async () => {
  const w = world(ids(3));
  const o = start(w);
  const off = [
    { channelId: "C0", add: [], remove: ["bob"] },
    { channelId: "C1", add: ["cat"], remove: [] },
  ];
  await assert.rejects(o.changeSeats(S, off), {
    source: "client",
    reason: "reason_required",
  });
  assert.equal(w.dialogs.length, 0);
  await o.changeSeats(S, off, REASON);
  const reasons = Object.fromEntries(
    w.puts.map((p) => [p.path, p.headers["X-Audit-Log-Reason"]]),
  );
  assert.deepEqual(reasons, {
    "/channels/C0/seats": REASON,
    // Also where nobody seems to be taken off: if the server sees it
    // otherwise by the time the list arrives, the reason is with it
    "/channels/C1/seats": REASON,
  });
  assert.deepEqual(seatsOf(w, "C0"), [ME, "ann"]);
});

test("the reason of a removal survives a restart", async () => {
  const w = world(ids(1));
  w.put = () => "transport";
  await start(w).changeSeats(
    S,
    [{ channelId: "C0", add: [], remove: ["bob"] }],
    REASON,
  );
  _resetOwnerFlowsForTest();
  w.puts = [];
  w.put = null;
  await start(w).resume(S);
  assert.equal(w.puts[0].headers["X-Audit-Log-Reason"], REASON);
  assert.deepEqual(seatsOf(w, "C0"), [ME, "ann"]);
});

// Control: give the new reason to the lists of other channels too, or to
// none, and this fails.
test("a list the server wants a reason for takes the one of the next batch there", async () => {
  for (const [label, first, next] of [
    [
      "owner devices",
      (o: ProtectedServerOwner) => o.setOwnerDevices(S, [DEV]),
      (o: ProtectedServerOwner) => o.setOwnerDevices(S, [DEV], [], REASON),
    ],
    [
      "seats",
      (o: ProtectedServerOwner) => o.changeSeats(S, addCat(["C0", "C1"])),
      (o: ProtectedServerOwner) =>
        o.changeSeats(S, [{ channelId: "C0", add: ["dan"], remove: [] }], REASON),
    ],
  ] as const) {
    const w = world(ids(2));
    // Seated on the server, and not on the list this device holds
    for (const c of w.channels.values()) c.active.push("eve");
    const o = start(w);
    const refused = await first(o);
    assert.deepEqual(refused.progress.waiting.sort(), ids(2), label);
    const bytes = new Map(w.puts.map((p) => [p.path, p.body.body]));
    w.puts = [];
    await o.resume(S);
    assert.deepEqual(o.progress(S)?.waiting.sort(), ids(2), "no reason yet");
    // Also after a restart
    _resetOwnerFlowsForTest();
    w.puts = [];
    const again = start(w);
    const out = await next(again);
    const c0 = w.puts.find((p) => p.path.includes("C0"));
    assert.equal(c0?.headers["X-Audit-Log-Reason"], REASON, label);
    assert.equal(c0?.body.body, bytes.get("/channels/C0/seats"), label);
    assert.ok(out.progress.done.includes("C0"), label);
    // The reason is for the channels of that batch only
    const c1 = w.puts.find((p) => p.path.includes("C1"));
    assert.equal(
      c1?.headers["X-Audit-Log-Reason"],
      label === "seats" ? "" : REASON,
      label,
    );
    _resetOwnerFlowsForTest();
  }
});

const OTHER_DEVICE = "b".repeat(32);
const offBob = (id: string) => [{ channelId: id, add: [], remove: ["bob"] }];

/** C0's removal of bob is approved, and then has no answer. */
async function bobWaits(w: World) {
  w.put = (id) => (id === "C0" ? "transport" : null);
  await start(w).changeSeats(S, offBob("C0"), REASON);
  assert.ok(w.store.has(publishStoreKey(ME, "C0")));
  _resetOwnerFlowsForTest();
}

/** Another device of the owner was first with the next list of C0. */
const otherWasFirst = (w: World, seats: string[]) =>
  void Object.assign(w.channels.get("C0") ?? {}, {
    version: 3,
    signer: OTHER_DEVICE,
    seats,
    active: seats,
  });

// Control: only drop the list that lost, or begin the new record without what
// has just ended, and this fails.
test("an approved removal that lost to another device's list is named, and the new change waits for the owner", async () => {
  // Lost before the new batch, and while it runs
  for (const during of [false, true]) {
    const w = world(ids(2));
    await bobWaits(w);
    const lose = () => otherWasFirst(w, [ME, "ann", "bob", "dan"]);
    let tries = w.puts.length;
    if (during) {
      w.put = (id) => {
        if (id !== "C0") return null;
        if (--tries === 0) lose();
        return "transport";
      };
    } else {
      w.put = null;
      lose();
    }
    const o = start(w);
    const out = await o.changeSeats(S, addCat(ids(2)), REASON);
    assert.deepEqual(
      out.progress.leftOut,
      [{ channelId: "C0", why: "moved", stillReading: ["bob"] }],
      `during: ${during}`,
    );
    assert.deepEqual(out.progress.done, ["C1"]);
    assert.equal(out.progress.total, 2);
    assert.deepEqual(seatsOf(w, "C0"), [ME, "ann", "bob", "dan"]);
    // Kept, and the owner can do it again
    assert.deepEqual(start(w).progress(S)?.leftOut, out.progress.leftOut);
    w.put = null;
    const redo = await o.changeSeats(S, offBob("C0"), REASON);
    assert.deepEqual(redo.progress.done, ["C0"]);
    assert.deepEqual(redo.progress.leftOut, []);
    assert.deepEqual(seatsOf(w, "C0"), [ME, "ann", "dan"]);
    _resetOwnerFlowsForTest();
  }
});

// Control: name everyone the lost list took off without looking, and this
// fails.
test("where the other device took the same person off nothing is lost, and the new change goes on", async () => {
  for (const during of [false, true]) {
    const w = world(ids(1));
    await bobWaits(w);
    let tries = during ? w.puts.length : 0;
    if (!during) otherWasFirst(w, [ME, "ann"]);
    w.put = () => {
      if (tries <= 0) return null;
      if (--tries === 0) otherWasFirst(w, [ME, "ann"]);
      return "transport";
    };
    const out = await start(w).changeSeats(S, addCat(["C0"]), REASON);
    assert.deepEqual(out.progress.done, ["C0"], `during: ${during}`);
    assert.deepEqual(out.progress.leftOut, []);
    assert.deepEqual(seatsOf(w, "C0"), [ME, "ann", "cat"]);
    _resetOwnerFlowsForTest();
  }
});

// Control: tell it only of the channels of the new batch, and this fails.
test("a removal lost in a channel the new batch is not about is told all the same", async () => {
  const w = world(ids(2));
  await bobWaits(w);
  w.put = null;
  otherWasFirst(w, [ME, "ann", "bob"]);
  const out = await start(w).changeSeats(S, addCat(["C1"]), REASON);
  assert.deepEqual(out.progress.done, ["C1"]);
  assert.deepEqual(out.progress.leftOut, [
    { channelId: "C0", why: "moved", stillReading: ["bob"] },
  ]);
  assert.equal(out.progress.total, 2);

  // The same for a list that took nobody off
  _resetOwnerFlowsForTest();
  const a = world(ids(2));
  a.put = (id) => (id === "C0" ? "transport" : null);
  await start(a).changeSeats(S, addCat(["C0"]));
  _resetOwnerFlowsForTest();
  a.put = null;
  otherWasFirst(a, [ME, "ann", "bob"]);
  const added = await start(a).changeSeats(S, addCat(["C1"]));
  assert.deepEqual(added.progress.done, ["C1"]);
  assert.deepEqual(added.progress.leftOut, [{ channelId: "C0", why: "moved" }]);
});

// Control: count a list that can't be read as one without the person, and
// this fails.
test("a lost removal is named by a plain resume too, also where the list can't be read", async () => {
  for (const unreadable of [false, true]) {
    const w = world(ids(1));
    await bobWaits(w);
    w.store.delete(publishStoreKey(ME, "C0"));
    otherWasFirst(w, [ME, "ann", "bob"]);
    if (unreadable) w.get = () => res(403);
    const o = start(w);
    await o.resume(S);
    assert.deepEqual(o.progress(S)?.leftOut, [
      { channelId: "C0", why: "moved", stillReading: ["bob"] },
    ]);
  }
});

// Control: go on after a refusal as if nothing had been approved, and this
// fails.
test("a removal in a list the server refuses later is named as well", async () => {
  const w = world(ids(1));
  await bobWaits(w);
  w.put = () => res(403, { type: "MissingPermission" });
  const o = start(w);
  const out = await o.changeSeats(S, addCat(["C0"]), REASON);
  assert.deepEqual(out.progress.leftOut, [
    { channelId: "C0", why: "refused", stillReading: ["bob"] },
  ]);
  assert.equal(w.dialogs.length, 1, "nothing new was asked");
});

// Control: put both into one list, and this fails: a person the server let go
// would be shown as one who can still read.
test("whom the server refuses and who was not removed are told apart", async () => {
  const w = world(ids(1));
  w.put = () => "transport";
  await start(w).changeSeats(
    S,
    [{ channelId: "C0", add: ["cat"], remove: ["bob"] }],
    REASON,
  );
  _resetOwnerFlowsForTest();
  w.put = () =>
    res(400, { type: "SeatListNamesRemovedUsers", users: ["cat"] });
  const o = start(w);
  await o.resume(S);
  assert.deepEqual(o.progress(S)?.leftOut, [
    {
      channelId: "C0",
      why: "refused",
      userIds: ["cat"],
      stillReading: ["bob"],
    },
  ]);
});

// Control: drop the conflict check of `listServer`, and this fails.
test("a channel whose servers disagree is named, never read or signed for", async () => {
  const w = world(ids(2));
  w.disputed.add("C0");
  const out = await start(w).changeSeats(S, addCat(ids(2)));
  assert.deepEqual(out.progress.leftOut, [{ channelId: "C0", why: "not_bound" }]);
  assert.deepEqual(out.progress.done, ["C1"]);
  assert.deepEqual(w.puts.map((p) => p.path), ["/channels/C1/seats"]);
});

// Control: skip the settling before the dialog, and this fails.
test("people the server released are taken off first, without a dialog", async () => {
  const w = world(ids(2));
  Object.assign(w.channels.get("C0") ?? {}, { active: [ME, "ann"] });
  const out = await start(w).changeSeats(S, addCat(ids(2)));
  assert.deepEqual(w.quiet, ["C0"]);
  assert.equal(w.dialogs.length, 1);
  const { changes } = w.dialogs[0].request as {
    changes: { channel_id: string; seats: string[] }[];
  };
  assert.deepEqual(changes[0].seats, [ME, "ann", "cat"]);
  assert.deepEqual(out.progress.done.sort(), ids(2));
});

// Control: go by the people of the held list instead of those with a seat,
// and this fails: taking him off would count as the owner's removal.
test("a list the server refuses for a released person is asked once more without them", async () => {
  const w = world(ids(2));
  let refused = 0;
  w.put = (id) => {
    if (id !== "C1" || refused++ > 0) return null;
    // The server let him go meanwhile
    Object.assign(w.channels.get("C1") ?? {}, { active: [ME, "ann"] });
    w.forgotten.add("bob");
    return res(400, { type: "SeatListNamesRemovedUsers", users: ["bob"] });
  };
  const o = start(w);
  // No reason: nobody is taken off by the owner
  const out = await o.changeSeats(S, [
    { channelId: "C0", add: ["cat"], remove: [] },
    { channelId: "C1", add: ["cat"], remove: [] },
  ]);
  assert.equal(w.dialogs.length, 2);
  assert.equal(out.stopped, null);
  assert.deepEqual(w.quiet, ["C1"], "taken off first, without a dialog");
  assert.deepEqual(seatsOf(w, "C1"), [ME, "ann", "cat"]);
  assert.deepEqual(out.progress.done.sort(), ids(2));
  assert.deepEqual(out.progress.leftOut, []);

  // Control: keep the refusal for the whole session, and this fails.
  // He is back in the channel, and stays there in the next list
  Object.assign(w.channels.get("C1") ?? {}, {
    seats: [ME, "ann", "cat", "bob"],
    active: [ME, "ann", "cat", "bob"],
  });
  await o.changeSeats(S, [{ channelId: "C1", add: ["dan"], remove: [] }]);
  assert.deepEqual(seatsOf(w, "C1"), [ME, "ann", "cat", "bob", "dan"]);
});

// Control: call the second round's list done, and this fails.
test("a person the server does not let in is named: the channel is not done", async () => {
  const w = world(ids(1));
  w.put = (id) => {
    const put = w.puts.at(-1)?.body.body as string;
    return id === "C0" && parseList(put).seats.includes("cat")
      ? res(400, { type: "SeatListNamesRemovedUsers", users: ["cat"] })
      : null;
  };
  const o = start(w);
  const both = await o.changeSeats(S, [
    { channelId: "C0", add: ["cat", "dan"], remove: [] },
  ]);
  assert.deepEqual(seatsOf(w, "C0"), [ME, "ann", "bob", "dan"]);
  assert.deepEqual(both.progress.done, []);
  assert.deepEqual(both.progress.leftOut, [
    { channelId: "C0", why: "incomplete", userIds: ["cat"] },
  ]);
  const dialogs = w.dialogs.length;
  const only = await o.changeSeats(S, addCat(ids(1)));
  assert.equal(w.dialogs.length, dialogs + 1, "nothing left to sign after it");
  assert.deepEqual(only.progress.leftOut, [
    { channelId: "C0", why: "incomplete", userIds: ["cat"] },
  ]);
  // Asked for again by the owner, the server is asked again
  w.put = null;
  assert.deepEqual(
    (await o.changeSeats(S, addCat(ids(1)))).progress.done,
    ["C0"],
  );
});

// ---- A channel whose owner device was removed ----

// Control: take the removed signer's channels into the batch (or its
// removals into the settling), and this fails.
test("signed by a removed device: named as needing a repair, never signed or tried again", async () => {
  const w = world(ids(3));
  Object.assign(w.channels.get("C1") ?? {}, {
    ownerSigner: "removed",
    active: [ME, "ann"],
  });
  const o = start(w);
  const out = await o.changeSeats(S, addCat(ids(3)));
  assert.deepEqual(out.progress.leftOut, [
    { channelId: "C1", why: "needs_repair" },
  ]);
  assert.deepEqual(out.progress.done.sort(), ["C0", "C2"]);
  assert.deepEqual(await o.settleRemovals(S), [
    { channelId: "C1", why: "needs_repair" },
  ]);
  await o.resume(S);
  await o.resume(S);
  assert.deepEqual(w.quiet, [], "native is not even asked");
  assert.deepEqual(
    w.dialogs.map((d) =>
      d.request.kind === "seats"
        ? d.request.changes.map((c) => c.channel_id)
        : null,
    ),
    [["C0", "C2"]],
  );
  assert.ok(!w.puts.some((p) => p.path.includes("C1")));
});

/** As the app holds a channel after reading it, or before (`read: false`). */
function shown(w: World, id: string, over: Partial<ChannelLists> = {}) {
  const c = w.channels.get(id);
  assert.ok(c);
  return {
    channelId: id,
    list: { version: c.version, seats: c.seats },
    seats: {
      list: { version: c.version },
      seats: c.active.map((user_id) => ({ user_id })),
      cooling: c.seats
        .filter((u) => !c.active.includes(u) && !w.forgotten.has(u))
        .map((user_id) => ({ user_id })),
    } as unknown as ChannelLists["seats"],
    told: undefined,
    ...over,
  };
}
const told = (version: number | null, pending: string[] = []) =>
  ({
    list_version: version,
    pending_removals: pending.map((user_id) => ({ user_id, created_at: "" })),
  }) as unknown as ChannelLists["told"];

// Control: go by a note of what was tried, take an answer about another list
// for one about this, or call a channel nobody looked at fine, and this fails.
test("who was removed and is still on a signed list is told after a restart too, and the retry takes off exactly those", async () => {
  const w = world(ids(6));
  const c = (id: string) => w.channels.get(id) as Channel;
  c("C1").active = [ME, "ann"];
  c("C2").active = [ME, "bob"];
  w.forgotten.add("ann");
  w.lists = [
    shown(w, "C0"),
    shown(w, "C1"),
    shown(w, "C2"),
    // Read before the person was removed; the snapshot knows
    shown(w, "C3", { told: told(2, ["bob", "cat", ME]) }),
    // Someone was just added, or taken off: the answer is about another list
    shown(w, "C4", {
      list: { version: 3, seats: [ME, "ann", "bob", "new"] },
      told: told(2, ["ann"]),
    }),
    // Not read since the start
    shown(w, "C5", { seats: null, told: told(2, ["bob"]) }),
    { channelId: "C6", list: null, seats: null, told: undefined },
    { channelId: "C7", list: null, seats: null, told: told(null) },
  ];
  // Another app run, nothing in the store
  const owed = start(w).removalsOwed(S);
  assert.deepEqual(owed, {
    channels: [
      { channelId: "C1", userIds: ["bob"], byDialog: [] },
      { channelId: "C2", userIds: [], byDialog: ["ann"] },
      { channelId: "C3", userIds: ["bob"], byDialog: [] },
      { channelId: "C5", userIds: ["bob"], byDialog: [] },
    ],
    unread: ["C4", "C5", "C6"],
  });

  const o = start(w);
  o.readRemovals(S);
  assert.deepEqual(w.readAgain, ["C4", "C5", "C6"]);
  assert.equal(w.membersAsked, 1);

  assert.deepEqual(await o.settleRemovals(S, ["C1"]), []);
  assert.deepEqual(c("C1").seats, [ME, "ann"]);
  assert.equal(w.dialogs.length, 0);
  assert.deepEqual(w.puts.length, 1, "only there");
  w.lists = [shown(w, "C1")];
  assert.deepEqual(o.removalsOwed(S), { channels: [], unread: [] });
});

const membersOf = (...rows: [string, number | null][]): MemberList =>
  new Map<string, number | null>([[ME, 1], ...rows]);

// Control: believe the server's seat, leave the list unread after the work, or
// keep no note of the removal, and this fails.
test("a removed person the server goes on naming with a seat is told, now and after a restart, until off the list", async () => {
  const w = world(ids(2));
  // C1 is freed as it should be; in C0 the server still shows the seat
  (w.channels.get("C1") as Channel).active = [ME, "ann"];
  const both = () => {
    w.lists = [shown(w, "C0"), shown(w, "C1")];
  };
  // It even goes on naming them as a member, as before
  w.members = membersOf(["ann", 5], ["bob", 7]);
  const left = await start(w).settleRemovals(S, ids(2), ["bob"]);
  assert.deepEqual(left, [
    { channelId: "C0", why: "still_listed", stillReading: ["bob"] },
  ]);
  assert.deepEqual(seatsOf(w, "C1"), [ME, "ann"]);
  both();
  const owed = {
    channels: [{ channelId: "C0", userIds: [], byDialog: ["bob"] }],
    unread: [],
  };
  assert.deepEqual(start(w).removalsOwed(S), owed, "in another run");
  w.members = null;
  assert.deepEqual(start(w).removalsOwed(S), owed, "with no list of members");
  // Also where the seats were not read yet
  w.lists = [shown(w, "C0", { seats: null })];
  assert.deepEqual(start(w).removalsOwed(S), { ...owed, unread: ["C0"] });

  // The owner takes them off, with a yes
  const o = start(w);
  await o.changeSeats(
    S,
    [{ channelId: "C0", add: [], remove: ["bob"] }],
    REASON,
  );
  assert.equal(w.dialogs.length, 1);
  both();
  assert.deepEqual(o.removalsOwed(S), { channels: [], unread: [] });

  // Another account on this device has none of it
  w.lists = [
    shown(w, "C0", { list: { version: 3, seats: [ME, "bob"] }, seats: null }),
  ];
  assert.equal(start(w).removalsOwed(S).channels.length, 1);
  w.self = "01OTHER";
  assert.equal(
    start(w)
      .removalsOwed(S)
      .channels.some((c) => c.byDialog.includes("bob")),
    false,
  );
});

// Control: take a list of members that isn't there for an empty one, or never
// let go of someone who came back, and this fails.
test("no member and still on a list: owed; members not known, or someone who came back: not", async () => {
  const w = world(ids(1));
  w.lists = [shown(w, "C0")];
  const named = () =>
    start(w)
      .removalsOwed(S)
      .channels.flatMap((c) => c.byDialog);
  assert.deepEqual(named(), [], "not known");
  // Nobody was removed here; the server names a seat all the same
  w.members = membersOf(["ann", 5]);
  assert.deepEqual(named(), ["bob"]);
  assert.deepEqual(await start(w).settleRemovals(S), [
    { channelId: "C0", why: "still_listed", stillReading: ["bob"] },
  ]);
  w.members = membersOf(["ann", 5], ["bob", null]);
  assert.deepEqual(named(), []);

  // Removed here, and back with a new time
  w.members = membersOf(["ann", 5], ["bob", 7]);
  await start(w).settleRemovals(S, ["C0"], ["bob"]);
  assert.deepEqual(named(), ["bob"]);
  w.members = membersOf(["ann", 5], ["bob", 8]);
  assert.deepEqual(named(), []);

  // Or given a seat again by the owner
  await start(w).settleRemovals(S, ["C0"], ["cat"]);
  await start(w).changeSeats(S, addCat(["C0"]));
  w.members = null;
  w.lists = [shown(w, "C0")];
  assert.ok(seatsOf(w, "C0")?.includes("cat"));
  assert.ok(!named().includes("cat"));
});

// Control: answer with the failures alone, and this fails: the page would
// take the removal for done.
test("a channel asked for by name where nobody was taken off is reported; the whole server's are not", async () => {
  const w = world(ids(2));
  (w.channels.get("C1") as Channel).active = [ME, "ann"];
  assert.deepEqual(await start(w).settleRemovals(S, ids(2)), [
    { channelId: "C0", why: "still_listed" },
  ]);
  assert.deepEqual(await start(w).settleRemovals(S), []);
});

// Control: leave the released people in the repair's list, and this fails.
test("the repair takes the removals along, and settles those that came meanwhile", async () => {
  const w = world(ids(2));
  Object.assign(w.channels.get("C1") ?? {}, {
    ownerSigner: "removed",
    active: [ME, "ann"],
  });
  let once = true;
  w.put = (id) => {
    // Ann is released while the repair is on its way
    const c = w.channels.get(id);
    if (id === "C1" && once && c) {
      once = false;
      queueMicrotask(() => {
        c.active = c.active.filter((u) => u !== "ann");
      });
    }
    return null;
  };
  const o = start(w);
  const out = await o.setOwnerDevices(S, [DEV], [], REASON);
  const { changes, kind } = w.dialogs[0].request as {
    kind: string;
    changes: { channel_id: string; seats: string[] }[];
  };
  assert.equal(kind, "authority");
  assert.deepEqual(changes.find((c) => c.channel_id === "C1")?.seats, [ME, "ann"]);
  assert.deepEqual(out.progress.done.sort(), ids(2));
  assert.equal(w.channels.get("C1")?.ownerSigner, "known");
  assert.deepEqual(seatsOf(w, "C1"), [ME], "settled after the repair");
  assert.deepEqual(w.quiet, ["C1"]);
});

test("the owner takes people off in the same repair, with the reason", async () => {
  const w = world(ids(2));
  Object.assign(w.channels.get("C0") ?? {}, { ownerSigner: "removed" });
  const o = start(w);
  const remove = [{ channelId: "C0", userIds: ["bob"] }];
  await assert.rejects(o.setOwnerDevices(S, [DEV], remove), {
    reason: "reason_required",
  });
  await o.setOwnerDevices(S, [DEV], remove, REASON);
  assert.equal(w.dialogs.length, 1);
  assert.deepEqual(seatsOf(w, "C0"), [ME, "ann"]);
  assert.equal(w.puts.find((p) => p.path.includes("C0"))?.headers["X-Audit-Log-Reason"], REASON);
});

// Control: answer native's own reason there, and this fails.
test("where this device can't sign the repair, the answer is recovery, and the rest goes on", async () => {
  const w = world(ids(4));
  const set = (id: string, over: Partial<Channel>) =>
    Object.assign(w.channels.get(id) ?? {}, over);
  const oldFormat = { type: "seat_list_invalid", reason: "authority_invalid" };
  set("C0", { ownerSigner: "removed", authorityRefusal: { type: "not_owner" } });
  set("C1", { ownerSigner: "removed", authorityRefusal: oldFormat });
  set("C2", { authorityRefusal: { type: "not_owner" } });
  const out = await start(w).setOwnerDevices(S, [DEV]);
  assert.deepEqual(out.progress.leftOut, [
    { channelId: "C0", why: "needs_recovery" },
    { channelId: "C1", why: "needs_recovery" },
    { channelId: "C2", why: "not_named" },
  ]);
  assert.deepEqual(out.progress.done, ["C3"]);
});

test("channels that can't take part are named; an unknown one is not called busy", async () => {
  const w = world(ids(3));
  Object.assign(w.channels.get("C0") ?? {}, { bound: "01ELSE" });
  const out = await start(w).changeSeats(S, addCat(["C0", "C1", "GONE"]));
  assert.deepEqual(out.progress.leftOut, [
    { channelId: "GONE", why: "cant_check" },
    { channelId: "C0", why: "not_bound" },
  ]);
  assert.deepEqual(out.progress.done, ["C1"]);
});

test("one batch per server at a time", async () => {
  const w = world(ids(1));
  const o = start(w);
  const first = o.changeSeats(S, addCat(ids(1)));
  await assert.rejects(
    Promise.all([o.changeSeats(S, addCat(ids(1))), o.changeSeats(S, addCat(ids(1)))]),
    { reason: "batch_running" },
  );
  await first;
});

// ---- A new channel ----

const newChannel = {
  name: "plans",
  seats: ["ann"],
  deviceCap: 2,
  ownerDevices: [DEV],
  history: "hidden" as const,
  firstChannel: false,
};

// Control: reserve again after a lost answer, and this fails.
test("a new channel: caught up first, one approval, and a lost answer sends the same request", async () => {
  const w = caughtUpWorld(2);
  w.post = () => "transport";
  const o = start(w);
  await assert.rejects(o.createChannel(S, newChannel), { source: "transport" });
  assert.deepEqual(w.refreshed, ids(2), "a removal of this device is heard first");
  assert.equal(o.createWaiting(S), "NEW");
  const first = w.puts[0].body;
  assert.deepEqual(Object.keys(first).sort(), ["channel_id", "name", "protect"]);

  _resetOwnerFlowsForTest();
  w.post = null;
  const again = start(w);
  await again.resume(S);
  assert.equal(w.dialogs.length, 1);
  assert.deepEqual(w.puts[1].body, first);
  assert.equal(again.createWaiting(S), null);
  assert.deepEqual(w.told, ["NEW"], "native knows whose it is before its list is judged");
  assert.deepEqual(w.progress.at(-1)?.done, ["NEW"]);
});

// Control: sign after the refresh whatever it brought, and this fails.
test("a new channel waits until this device is up to date everywhere, and is refused otherwise", async () => {
  const refused = async (change: (w: World) => void) => {
    _resetOwnerFlowsForTest();
    const w = caughtUpWorld(2);
    change(w);
    await assert.rejects(start(w).createChannel(S, newChannel), {
      reason: "not_caught_up",
    });
    assert.equal(w.dialogs.length, 0);
    assert.equal(w.puts.length, 0);
  };
  await refused((w) => (w.snapshot = undefined));
  await refused((w) => (w.snapshot = { ...snapshotOf(w), outdated: true }));
  await refused((w) => (w.snapshot = snapshotOf(w, ["C1"])));
  await refused((w) => w.held.delete("C0"));
  const unreadable = (w: World) => {
    w.snapshot = { ...snapshotOf(w), unreadable: new Set(["C9"]) };
  };
  await refused(unreadable);
  // Unreadable for more than 10 minutes, or caught up a moment later
  _resetOwnerFlowsForTest();
  const w = caughtUpWorld(2);
  unreadable(w);
  w.unreadableSince.set("C9", w.now - 11 * 60_000);
  assert.equal(await start(w).createChannel(S, newChannel), "NEW");
  _resetOwnerFlowsForTest();
  const soon = caughtUpWorld(2);
  soon.held.clear();
  soon.onSleep = () => holds(soon);
  assert.equal(await start(soon).createChannel(S, newChannel), "NEW");
  // A channel this account is not in is none it could be behind in
  _resetOwnerFlowsForTest();
  const out = caughtUpWorld(2);
  const c1 = out.snapshot?.channels.get("C1");
  out.held.delete("C1");
  if (c1) c1.self_seated = false;
  assert.equal(await start(out).createChannel(S, newChannel), "NEW");
});

// Control: believe the first reading after a refused repeat, and this fails:
// the channel that lands a moment later is reported as not created.
test("a refused repeat waits for the first request to end before it says \"not created\"", async () => {
  const w = caughtUpWorld(1);
  w.post = () => "transport";
  await assert.rejects(start(w).createChannel(S, newChannel));
  _resetOwnerFlowsForTest();
  w.slept = [];
  w.post = () => res(400, { type: "InvalidOperation" });
  // The first one is still being written
  w.onSleep = () => w.created.push("NEW");
  const again = start(w);
  await again.resume(S);
  assert.deepEqual(w.slept, [RECOVERY_END_DELAY_MS]);
  assert.deepEqual(w.progress.at(-1)?.done, ["NEW"]);
  assert.equal(again.createWaiting(S), null);

  // A refusal of the only request there was needs no wait
  _resetOwnerFlowsForTest();
  const once = caughtUpWorld(1);
  once.post = w.post;
  await assert.rejects(start(once).createChannel(S, newChannel));
  assert.deepEqual(once.slept, []);
});

// Control: take a missing `channels` for "not known", and this fails: the
// creation is asked for on every connect, for good.
test("the first channel, refused: settled at once, though the server names no channels", async () => {
  const first = { ...newChannel, firstChannel: true };
  // Too late for the reservation, or stopped; the switch is off; full
  for (const [type, more] of [
    ["InvalidOperation", {}],
    ["FeatureDisabled", { feature: "protected_servers" }],
    ["TooManyChannels", { max: 200 }],
  ] as const) {
    _resetOwnerFlowsForTest();
    const w = caughtUpWorld(0);
    w.post = () => refused(type, more);
    const o = start(w);
    await assert.rejects(o.createChannel(S, first), { type });
    assert.equal(o.createWaiting(S), null, type);
    assert.deepEqual(w.progress.at(-1)?.leftOut, [
      { channelId: "NEW", why: "refused" },
    ]);
    await o.resume(S);
    assert.equal(w.puts.length, 1, "not asked for again");
    w.post = null;
    assert.equal(await o.createChannel(S, first), "NEW");
  }
  // The answer got lost: the repeat is refused, and the first one lands
  // while it is asked about, or never does
  for (const lands of [true, false]) {
    _resetOwnerFlowsForTest();
    const w = caughtUpWorld(0);
    w.post = () => "transport";
    await assert.rejects(start(w).createChannel(S, first));
    _resetOwnerFlowsForTest();
    w.slept = [];
    w.post = () => refused("InvalidOperation");
    w.onSleep = () => void (lands && w.created.push("NEW"));
    const again = start(w);
    await again.resume(S);
    assert.deepEqual(w.slept, [RECOVERY_END_DELAY_MS]);
    assert.equal(again.createWaiting(S), null);
    assert.deepEqual(w.progress.at(-1)?.done, lands ? ["NEW"] : []);
  }
});

test("an answer that doesn't say whether the channel is there settles nothing", async () => {
  const unseated = stateAnswer(S, []);
  for (const odd of [
    { ...unseated, mode: "ordinary" },
    { ...unseated, mode: undefined },
    { ...unseated, self_seated: true },
    { ...unseated, self_seated: undefined },
    { ...unseated, channels: null },
    [],
    null,
  ]) {
    _resetOwnerFlowsForTest();
    const w = caughtUpWorld(0);
    w.post = () => refused("InvalidOperation");
    w.state = () => res(200, odd);
    const o = start(w);
    await assert.rejects(o.createChannel(S, newChannel), { status: 400 });
    assert.equal(o.createWaiting(S), "NEW", JSON.stringify(odd));
  }
});

test("a refused repeat: created after all, not created, or not known", async () => {
  const refuse = () => refused("InvalidOperation");
  const there = caughtUpWorld(1);
  there.post = refuse;
  there.state = () =>
    res(
      200,
      stateAnswer(S, [channelAnswer("C0")], { unreadable_channels: ["NEW"] }),
    );
  assert.equal(await start(there).createChannel(S, newChannel), "NEW");

  _resetOwnerFlowsForTest();
  const not = caughtUpWorld(1);
  not.post = refuse;
  const o = start(not);
  await assert.rejects(o.createChannel(S, newChannel), { status: 400 });
  assert.equal(o.createWaiting(S), null);
  assert.deepEqual(not.progress.at(-1)?.leftOut, [
    { channelId: "NEW", why: "refused" },
  ]);

  _resetOwnerFlowsForTest();
  const unknown = caughtUpWorld(1);
  unknown.post = refuse;
  unknown.state = () => res(502);
  const u = start(unknown);
  await assert.rejects(u.createChannel(S, newChannel), { status: 400 });
  assert.equal(u.createWaiting(S), "NEW", "asked again later");
  await assert.rejects(u.createChannel(S, newChannel), {
    reason: "create_waiting",
  });
});

// Control: await the creation without a catch in `resume`, and this fails.
test("a creation without an answer does not hold back a batch", async () => {
  const w = caughtUpWorld(1);
  w.post = () => "transport";
  const o = start(w);
  await assert.rejects(o.createChannel(S, newChannel));
  const out = await o.changeSeats(S, addCat(ids(1)));
  assert.deepEqual(out.progress.done, ["C0"]);
});

// ---- Accepting an owner device ----

const snapshotOf = (w: World, behind: string[] = []): ServerSnapshot => ({
  server_id: S,
  mode: "protected",
  state: "active",
  unknown_state: false,
  slot_cap: 25,
  slots_used: 1,
  device_cap: 2,
  // Before the first channel the owner has no seat either
  self_seated: w.channels.size > 0,
  channels: new Map(
    [...w.channels].map(([id, c]) => [
      id,
      {
        channel_id: id,
        group_id: `g-${id}`,
        generation: 0,
        epoch: behind.includes(id) ? 5 : 4,
        list_version: c.version,
        self_seated: true,
        pending_removals: [],
        pending_device_removals: [],
        signer_lost: null,
        join_requests: [],
      },
    ]),
  ),
  unreadable: new Set(),
  conflicts: new Map(),
  fetchedAt: w.now,
  outdated: false,
});

const holds = (w: World) => {
  for (const [id, c] of w.channels) {
    w.held.set(id, {
      native: {
        state: "active",
        group_id: `g-${id}`,
        epoch: 4,
        seat_list: { version: c.version },
      },
    } as unknown as ManagerState);
  }
};

/** This device is up to date in every channel, and the snapshot says so. */
function caughtUpWorld(n: number): World {
  const w = world(ids(n));
  holds(w);
  w.snapshot = snapshotOf(w);
  return w;
}

test("the server's confirmation: refused with its reason, else settled channels are read again", async () => {
  const w = world(ids(3));
  holds(w);
  const o = start(w);
  const unknown = (age: number) => [
    { channelId: "C0", sinceMs: w.now - age, removed: false, held: true },
  ];
  const TEN = 10 * 60_000;
  w.snapshot = snapshotOf(w);
  await assert.rejects(o.confirmOwner(S, unknown(TEN - 1)), {
    reason: "owner_confirm_too_early",
  });
  w.snapshot = snapshotOf(w, ["C2"]);
  await assert.rejects(o.confirmOwner(S, unknown(TEN)), {
    reason: "owner_confirm_others_behind",
  });
  w.snapshot = { ...snapshotOf(w), outdated: true };
  await assert.rejects(o.confirmOwner(S, unknown(TEN)), {
    reason: "owner_confirm_not_known",
  });
  w.snapshot = snapshotOf(w);
  w.confirm = { settled: ["C0"], waiting: ["C1"] };
  assert.deepEqual(await o.confirmOwner(S, unknown(TEN)), {
    kind: "confirmed",
    settled: ["C0"],
    waiting: ["C1"],
    unchecked: [],
  });
  assert.deepEqual(w.refreshed, ["C0"]);
  // One that stays unreadable is named before and after
  w.snapshot = { ...snapshotOf(w), unreadable: new Set(["C9"]) };
  assert.equal(o.confirmState(S, unknown(TEN)).hold, "not_known");
  w.unreadableSince.set("C9", w.now - TEN);
  assert.deepEqual(o.confirmState(S, unknown(TEN)), {
    hold: null,
    unchecked: ["C9"],
  });
  const named = await o.confirmOwner(S, unknown(TEN));
  assert.deepEqual(named.kind === "confirmed" && named.unchecked, ["C9"]);
});

// Control: read it as confirmed, and this fails.
test("\"compare first\" is handed to the caller, and nothing counts as accepted", async () => {
  const w = world(ids(1));
  holds(w);
  w.snapshot = snapshotOf(w);
  w.confirm = {
    settled: [],
    waiting: ["C0"],
    compare_first: { user_id: "O", device_id: "D" },
  };
  assert.deepEqual(
    await start(w).confirmOwner(S, [
      { channelId: "C0", sinceMs: 0, removed: false, held: true },
    ]),
    { kind: "compare_first", userId: "O", deviceId: "D" },
  );
  assert.deepEqual(w.refreshed, []);
});
