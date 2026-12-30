// Unit spec for the Protected channels message flows (W4 lane B4) — run
// with Node's built-in runner:
//   node --test --conditions=browser components/client/protectedTextMessages.test.ts
// Focus (plan 7 "messages"): never plaintext; same stored bytes on retry;
// unknown-outcome refetch before any re-encrypt; DuplicateNonce refetch;
// row without `encrypted` → marker; own send returns the server row for
// `getOrCreate` + `noteOwnMessage`; decrypt markers and the one catch-up;
// startup orphans confirmed, never re-sent. The plan 7 named mutation
// controls in this module each have a test marked "control:". W4d (lane
// L-MGR): a row is the own send only when it binds (X#4, C-X4);
// `not_member` is refused without a retry (X#5, C-X5b). S2-W4 (lane L2x):
// `files` is checked and counted, never shown (OR-20); a newer envelope is
// the grey `unsupported_version` marker (OR-19). S3 (lane F1d): the files of
// a send (blob ids stored and re-sent, the one retry, no repost after a lost
// answer) and of a view (the list and the shared file states). S4-W4 (lane L2x): a row
// without `encrypted` goes through the row policy with the manager's history
// ops; the ok view's three S4 keys; the history walk for a missing epoch.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { ulidTimeMs } from "./protectedRowPolicy.ts";
import { ProtectedSendError } from "./protectedSendError.ts";
import {
  type HistoryOps,
  type RowOps,
  type WalkAnswer,
  _resetMessageFlowsForTest,
  CONFIRM_PAGE_LIMIT,
  decidePlainRow,
  decryptRow,
  encryptAndSend,
  filesLeftOf,
  markerForError,
  newWalkBatch,
  okViewNotes,
  parseSendStoreKey,
  parseStoredBlobIds,
  plainRowInput,
  ProtectedFileStates,
  protectedFileStates,
  redecide,
  SEND_ATTEMPTS_PER_CALL,
  sendStoreKey,
  viewAskedAt,
  withFiles,
} from "./protectedTextMessages.ts";
import { confirmAfterId, RETRY_AFTER_MAX_MS } from "./protectedTextPolicy.ts";
import type {
  FileMeta,
  GroupOps,
  MessageFlows,
  ProtectedMessageRow,
  ProtectedSendFiles,
  ProtectedTextPort,
  TextApiResponse,
  TextChannelState,
  TextFlowFailure,
} from "./protectedTextTypes.ts";

// Compile-time: the exports are exactly what B5 wires as `deps.messages`.
const _messageFlows: MessageFlows = {
  encryptAndSend,
  decryptRow,
  markerForError,
};
void _messageFlows;

const CH = "01CHANNEL0000000000000000A";
const ME = "01USERME000000000000000000";
const MY_DEV = "aa".repeat(16);
const BOB = "01USERBOB00000000000000000";
const CID1 = "01JA0000000000000000000MSG";
const CID2 = "01JA0000000000000000001MSG";
const KEY = "01DRAFTKEY0000000000000000";
const SECRET = "attack at dawn";
const MSG_PATH = `/channels/${CH}/messages`;
const FILES: ProtectedSendFiles = {
  localIds: ["L2", "L1"],
  blobIds: ["01JB000000000000000000000B", "01JB000000000000000000000A"],
};
const NEW_BLOBS = ["01JC000000000000000000000B", "01JC000000000000000000000A"];

type Reply = TextApiResponse | "transport";
type Call = { method: string; path: string; body: unknown };

const res = (
  status: number,
  body: unknown = null,
  resetAfterMs: number | null = null,
): TextApiResponse => ({ status, body, resetAfterMs });

const payload = (cid: string) => ({
  v: 1,
  group_id: "g0",
  epoch: 3,
  sender_device_id: MY_DEV,
  nonce: `aead-${cid}`,
  ciphertext: `ct-${cid}`,
  sig: `sig-${cid}`,
});

const row = (id: string, cid: string, author = ME) => ({
  _id: id,
  channel: CH,
  author,
  nonce: cid,
  encrypted: payload(cid),
});

interface H {
  port: ProtectedTextPort;
  ops: GroupOps;
  calls: Call[];
  events: string[];
  store: Map<string, string>;
  logs: unknown[][];
  sleeps: number[];
  encrypts: Record<string, unknown>[];
  decrypts: Record<string, unknown>[];
  /** Cids the flow released, in order. */
  releases: string[];
}

function harness(o: {
  post?: Reply[];
  get?: Reply[] | ((path: string) => Reply);
  cids?: string[];
  encrypt?: (args: Record<string, unknown>, n: number) => unknown;
  decrypt?: (args: Record<string, unknown>, n: number) => unknown;
  catchUp?: () => Promise<void>;
  /** Native refuses `update_required` until `ensureJoined` commits it. */
  updateRequired?: boolean;
  /** S3: the bridge's file port; absent = none. */
  release?: (cid: string) => void;
  reupload?: (localIds: readonly string[]) => Promise<string[]>;
}): H {
  let updatePending = o.updateRequired === true;
  const h = {
    calls: [] as Call[],
    events: [] as string[],
    store: new Map<string, string>(),
    logs: [] as unknown[][],
    sleeps: [] as number[],
    encrypts: [] as Record<string, unknown>[],
    decrypts: [] as Record<string, unknown>[],
    releases: [] as string[],
  };
  const cids = [...(o.cids ?? [CID1, CID2])];
  const posts = [...(o.post ?? [])];
  const gets = Array.isArray(o.get) ? [...o.get] : null;
  const next = (q: Reply[]) => (q.length > 1 ? q.shift() : q[0]);
  const port: ProtectedTextPort = {
    async invoke(cmd, args) {
      const a = args as Record<string, unknown>;
      if (cmd === "e2ee_text_encrypt") {
        h.encrypts.push(a);
        h.events.push("encrypt");
        if (o.encrypt) return o.encrypt(a, h.encrypts.length) as never;
        if (updatePending) throw { type: "update_required", group_id: "g0" };
        const cid = cids.shift()!;
        return { nonce: cid, encrypted: payload(cid) } as never;
      }
      if (cmd === "e2ee_text_decrypt") {
        h.decrypts.push(a);
        if (o.decrypt) return (await o.decrypt(a, h.decrypts.length)) as never;
      }
      throw { type: "invalid_argument", field: cmd };
    },
    async pinCallIdentities() {
      return [];
    },
    async ownDeviceListing() {
      return { hash: "h", listing: [] };
    },
    async api(method, path, body) {
      h.calls.push({ method, path, body });
      h.events.push(`${method} ${path.split("?")[0]}`);
      let r: Reply | undefined;
      if (method === "POST") r = next(posts);
      else if (typeof o.get === "function") r = o.get(path);
      else if (gets) r = next(gets);
      if (r === undefined) throw new Error(`unscripted ${method} ${path}`);
      if (r === "transport") throw new Error("network");
      return r;
    },
    async ack() {},
    now: () => 0,
    async sleep(ms) {
      h.sleeps.push(ms);
    },
    log(level, msg, ids) {
      h.logs.push([level, msg, ids]);
    },
    selfUserId: ME,
    selfDeviceId: MY_DEV,
    channelInfo: () => null,
    displayNames: () => [],
    store: {
      get: (k) => h.store.get(k) ?? null,
      set: (k, v) => {
        h.store.set(k, v);
        h.events.push("store");
        return true;
      },
      delete: (k) => void h.store.delete(k),
    },
    notify() {},
    ...(o.release && {
      attachments: {
        blobIds: () => null,
        async release(ch: string, cid: string) {
          assert.equal(ch, CH);
          h.releases.push(cid);
          h.events.push(`release ${cid}`);
          o.release?.(cid);
          return 1;
        },
        async reupload(_ch: string, localIds: readonly string[]) {
          h.events.push(`reupload ${localIds.join(",")}`);
          return o.reupload ? o.reupload(localIds) : [...NEW_BLOBS];
        },
      },
    }),
  };
  const ops: GroupOps = {
    // B1 contract: resolves once the group is active and a due/required
    // `_update` commit has LANDED. `refresh` below commits nothing.
    async ensureJoined() {
      if (updatePending) {
        updatePending = false;
        h.events.push("ensureJoined (Update committed)");
      } else {
        h.events.push("ensureJoined");
      }
    },
    async createGroup() {
      throw new Error("unused");
    },
    async removeDevices() {},
    async catchUp(ch, toEpoch, groupId) {
      h.events.push(`catchUp ${ch} ${toEpoch} ${groupId}`);
      if (o.catchUp) await o.catchUp();
    },
    async refresh(ch, reason) {
      h.events.push(`refresh ${reason}`);
    },
    async landHiddenHistory() {
      throw new Error("unused");
    },
    async settleOlderStages() {
      throw new Error("unused");
    },
    stateOf: () => null,
  };
  return { ...h, port, ops };
}

const send = (h: H, silent = false) =>
  encryptAndSend(h.ops, h.port, CH, SECRET, ["01REPLY"], silent, KEY);
const posts = (h: H) => h.calls.filter((c) => c.method === "POST");
const gets = (h: H) => h.calls.filter((c) => c.method === "GET");
const STORE_KEY = sendStoreKey(ME, CH, KEY);

beforeEach(() => _resetMessageFlowsForTest());

// ---------------------------------------------------------------------------
// encryptAndSend
// ---------------------------------------------------------------------------

test("own send: encrypt, persist before the POST, allowlisted body, server row returned for getOrCreate + noteOwnMessage", async () => {
  const server = row("01MSG1", CID1);
  const h = harness({ post: [res(200, server)] });
  const out = await send(h);
  assert.deepEqual(out, { messageId: "01MSG1", cid: CID1, raw: server });
  assert.deepEqual(h.encrypts[0], {
    channelId: CH,
    userId: ME,
    text: SECRET,
    replies: ["01REPLY"],
    attachments: [],
  });
  assert.deepEqual(h.events.slice(0, 3), [
    "encrypt",
    "store",
    `POST ${MSG_PATH}`,
  ]);
  assert.deepEqual(posts(h)[0].body, { nonce: CID1, encrypted: payload(CID1) });
  assert.equal(h.store.size, 0, "delivered → stored entry deleted");
});

test("never plaintext: the text reaches only e2ee_text_encrypt (no request, store or log carries it)", async () => {
  const h = harness({
    post: ["transport", res(500), res(200, row("01MSG1", CID1))],
  });
  await send(h, true);
  const body = posts(h)[0].body as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), ["encrypted", "flags", "nonce"]);
  assert.equal(body.flags, 1, "silent is flags 1, nothing else");
  for (const c of h.calls) {
    assert.ok(!JSON.stringify(c).includes(SECRET), `request ${c.path}`);
    assert.ok(
      !JSON.stringify(c).includes("01REPLY"),
      "replies stay inside the ciphertext",
    );
  }
  assert.ok(!JSON.stringify(h.logs).includes(SECRET));
  assert.ok(![...h.store.values()].some((v) => v.includes(SECRET)));
});

test("never plaintext: an encrypt failure sends nothing at all", async () => {
  const h = harness({
    encrypt: () => {
      throw { type: "not_seated", channel_id: CH };
    },
  });
  await assert.rejects(
    send(h),
    (e: { source: string; error: { type: string } }) =>
      e.source === "native" && e.error.type === "not_seated",
  );
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.size, 0);
});

test("same stored bytes on retry: transport errors re-send identical bytes, never re-encrypt", async () => {
  const h = harness({
    post: ["transport", "transport", res(200, row("01MSG1", CID1))],
  });
  await send(h);
  const p = posts(h);
  assert.equal(p.length, 3);
  assert.ok(
    p.every((c) => JSON.stringify(c.body) === JSON.stringify(p[0].body)),
  );
  assert.equal(h.encrypts.length, 1);
  assert.deepEqual(h.sleeps, [250, 500]);
});

test("same stored bytes across calls: an exhausted call keeps the entry; the outbox retry reuses it and confirms first", async () => {
  const h = harness({ post: ["transport"] });
  await assert.rejects(send(h), { source: "transport" });
  assert.equal(posts(h).length, SEND_ATTEMPTS_PER_CALL);
  const stored = h.store.get(STORE_KEY);
  assert.ok(stored, "unknown outcome → entry kept");

  // Same key, next call: no encrypt; the answer DuplicateNonce confirms.
  const h2 = harness({
    post: [res(409, { type: "DuplicateNonce" })],
    get: [res(200, [row("01MSG1", CID1)])],
  });
  h2.store.set(STORE_KEY, stored!);
  const out = await send(h2);
  assert.equal(h2.encrypts.length, 0, "never re-encrypted");
  assert.deepEqual(posts(h2)[0].body, posts(h)[0].body, "SAME bytes");
  assert.equal(out.messageId, "01MSG1");
  assert.equal(h2.store.size, 0);
});

// S3 (design 9.2, #376): this used to end in the one re-encrypt retry.
test("control: a refusal after an unknown outcome confirms by refetch and is never sent again", async () => {
  // transport (unknown) → a refusal → confirm GET → absent → maybe_unsent.
  for (const refusal of [
    res(409, { type: "ProtectedChannelResecuring", reason: "stale_epoch" }),
    res(429, { type: "InSlowmode", retry_after: 5 }),
    res(403, { type: "MissingPermission", permission: "SendMessage" }),
  ]) {
    _resetMessageFlowsForTest();
    const h = harness({ post: ["transport", refusal], get: [res(200, [])] });
    await assert.rejects(send(h), { source: "client", reason: "maybe_unsent" });
    assert.deepEqual(
      h.events.filter((e) => e !== "store"),
      ["encrypt", `POST ${MSG_PATH}`, `POST ${MSG_PATH}`, `GET ${MSG_PATH}`],
    );
    assert.equal(h.store.size, 0);
  }
});

test("S3: possibly delivered and answered not_member last: the manager is told, nothing is sent again", async () => {
  const told: string[] = [];
  const h = harness({
    post: [
      "transport",
      res(409, { type: "ProtectedChannelResecuring", reason: "not_member" }),
    ],
    get: [res(200, [])],
  });
  Object.assign(h.ops, { sendNotMember: (ch: string) => told.push(ch) });
  await assert.rejects(send(h), { source: "client", reason: "maybe_unsent" });
  assert.deepEqual(told, [CH]);
  assert.equal(h.encrypts.length, 1);
});

test("unknown outcome then Resecuring, but the row exists: delivered, no re-encrypt", async () => {
  const h = harness({
    post: [
      "transport",
      res(409, { type: "ProtectedChannelResecuring", reason: "stale_epoch" }),
    ],
    get: [res(200, [row("01MSGX", CID2, ME), row("01MSG1", CID1, ME)])],
  });
  const out = await send(h);
  assert.equal(out.messageId, "01MSG1");
  assert.equal(h.encrypts.length, 1);
  assert.equal(posts(h).length, 2);
});

test("confirm query: after = cid time − 5 min, sort=Latest, limit = pageLimit; pages with before=", async () => {
  const full = Array.from({ length: CONFIRM_PAGE_LIMIT }, (_, i) =>
    row(`01MSGZ${String(i).padStart(20, "0")}`, CID2, BOB),
  );
  const h = harness({
    post: [res(409, { type: "DuplicateNonce" })],
    get: [res(200, full), res(200, [row("01MSG1", CID1)])],
  });
  await send(h);
  const g = gets(h);
  assert.equal(g.length, 2);
  const after = confirmAfterId(CID1);
  assert.equal(
    g[0].path,
    `${MSG_PATH}?after=${after}&sort=Latest&limit=${CONFIRM_PAGE_LIMIT}`,
  );
  assert.ok(g[1].path.endsWith(`&before=${full[0]._id}`));
});

test("control: DuplicateNonce never re-encrypts (absent row → maybe_unsent)", async () => {
  const h = harness({
    post: [res(409, { type: "DuplicateNonce" })],
    get: [res(200, [row("01MSGB", CID1, BOB)])],
  });
  await assert.rejects(send(h), { source: "client", reason: "maybe_unsent" });
  assert.equal(h.encrypts.length, 1);
  assert.equal(posts(h).length, 1);
  assert.equal(gets(h).length, 1, "refetch-confirmed first");
  assert.equal(h.store.size, 0);
});

test("a failed confirm (403/5xx/transport) is never 'absent': the entry stays", async () => {
  const h = harness({
    post: [res(409, { type: "DuplicateNonce" })],
    get: [res(403), res(503), "transport"],
  });
  await assert.rejects(send(h), { source: "transport" });
  assert.equal(h.encrypts.length, 1);
  assert.ok(h.store.get(STORE_KEY), "outcome still unknown");
});

test("Resecuring with no earlier unknown outcome: refresh, ONE re-encrypt replacing the entry; a second one refuses", async () => {
  const resec = res(409, {
    type: "ProtectedChannelResecuring",
    reason: "pending_removal",
  });
  const h = harness({ post: [resec, resec] });
  let storedAtSecondPost: string | null = null;
  const api = h.port.api;
  h.port.api = async (m, p, b) => {
    if (m === "POST" && posts(h).length === 1) {
      storedAtSecondPost = h.store.get(STORE_KEY) ?? null;
    }
    return api(m, p, b);
  };
  await assert.rejects(send(h), {
    source: "server",
    status: 409,
    type: "ProtectedChannelResecuring",
  });
  assert.equal(h.encrypts.length, 2);
  assert.equal(gets(h).length, 0, "known failure: no confirm needed");
  assert.equal(JSON.parse(storedAtSecondPost!).nonce, CID2);
  assert.equal(h.store.size, 0);
});

test("ProtectedFieldRefused: refused, never retried, logged as a client defect", async () => {
  const h = harness({
    post: [res(400, { type: "ProtectedFieldRefused", field: "flags" })],
  });
  await assert.rejects(send(h), {
    source: "server",
    type: "ProtectedFieldRefused",
  });
  assert.equal(posts(h).length, 1);
  assert.ok(
    h.logs.some(
      (l) => l[0] === "error" && String(l[1]).startsWith("[protected]"),
    ),
  );
  assert.equal(h.store.size, 0);
});

test("FeatureDisabled{e2ee}: refused (draft stays with the caller), entry deleted", async () => {
  const h = harness({
    post: [res(400, { type: "FeatureDisabled", feature: "e2ee" })],
  });
  await assert.rejects(
    send(h),
    (e: { source: string; body: { feature: string } }) =>
      e.source === "server" && e.body.feature === "e2ee",
  );
  assert.equal(h.store.size, 0);
});

test("429: the same bytes after the stated delay", async () => {
  const h = harness({
    post: [res(429, { retry_after: 700 }, 700), res(200, row("01MSG1", CID1))],
  });
  await send(h);
  assert.equal(posts(h).length, 2);
  assert.deepEqual(posts(h)[0].body, posts(h)[1].body);
  assert.deepEqual(h.sleeps, [700]);
});

test("control: update_required awaits the Update commit (ensureJoined) before the ONE re-encrypt", async () => {
  // B1 contract: `ensureJoined` resolves only after the `_update` commit
  // landed; `refresh` merely schedules work. The fake models exactly that,
  // so retrying after `refresh` hits update_required again and fails.
  const h = harness({
    post: [res(200, row("01MSG1", CID1))],
    updateRequired: true,
  });
  const out = await send(h);
  assert.equal(out.cid, CID1);
  assert.deepEqual(h.events.slice(0, 4), [
    "encrypt",
    "ensureJoined (Update committed)",
    "encrypt",
    "store",
  ]);
  assert.ok(!h.events.some((e) => e.startsWith("refresh")));

  const h2 = harness({
    encrypt: () => {
      throw { type: "update_required", group_id: "g0" };
    },
  });
  await assert.rejects(send(h2));
  assert.equal(h2.encrypts.length, 2, "retried ONCE, then refused");
  assert.equal(h2.calls.length, 0);
});

test("a 2xx without a readable row is not adopted: confirmed through the same bytes", async () => {
  const h = harness({
    post: [res(200, "garbage"), res(409, { type: "DuplicateNonce" })],
    get: [res(200, [row("01MSG1", CID1)])],
  });
  const out = await send(h);
  assert.equal(out.messageId, "01MSG1");
  assert.equal(h.encrypts.length, 1);
});

test("W4d X#4 (C-X4): a 2xx or confirm row naming another message is never adopted as the own send", async () => {
  // The DS answers 2xx with someone else's payload under its id, then a
  // confirm page holds our nonce in another channel and under another
  // author: none of those is this send; the bound row is.
  const forged2xx = { ...row("01FORGED", CID1), encrypted: payload(CID2) };
  const h = harness({
    post: [res(200, forged2xx), res(409, { type: "DuplicateNonce" })],
    get: [
      res(200, [
        { ...row("01WRONGCH", CID1), channel: "01CHANNEL0000000000000000B" },
        row("01WRONGAU", CID1, BOB),
        row("01MSG1", CID1),
      ]),
    ],
  });
  const out = await send(h);
  assert.equal(out.messageId, "01MSG1");
  assert.equal(h.encrypts.length, 1, "never re-encrypted");
  assert.deepEqual(posts(h)[0].body, posts(h)[1].body, "SAME bytes");
  assert.equal(h.store.size, 0);

  // Only forged rows: never delivered; DuplicateNonce absent → maybe_unsent.
  const h2 = harness({
    post: [res(200, forged2xx), res(409, { type: "DuplicateNonce" })],
    get: [res(200, [forged2xx])],
  });
  await assert.rejects(send(h2), { source: "client", reason: "maybe_unsent" });
});

test("W4d X#5 (C-X5b): Resecuring not_member is refused at once: no refresh, no re-encrypt, the reason reaches the manager", async () => {
  const h = harness({
    post: [
      res(409, { type: "ProtectedChannelResecuring", reason: "not_member" }),
    ],
  });
  await assert.rejects(
    send(h),
    (e: { source: string; type: string; body: { reason: string } }) =>
      e.source === "server" &&
      e.type === "ProtectedChannelResecuring" &&
      e.body.reason === "not_member",
  );
  assert.equal(h.encrypts.length, 1);
  assert.equal(posts(h).length, 1);
  assert.ok(!h.events.some((e) => e.startsWith("refresh")));
  assert.equal(h.store.size, 0);
});

test("send store keys round-trip per user", () => {
  assert.equal(STORE_KEY, `protected-send:${ME}:${CH}:${KEY}`);
  assert.deepEqual(parseSendStoreKey(STORE_KEY, ME), {
    channelId: CH,
    key: KEY,
  });
  assert.equal(parseSendStoreKey(STORE_KEY, BOB), null);
  assert.equal(parseSendStoreKey(`protected-send:${ME}:${CH}`, ME), null);
});

// ---------------------------------------------------------------------------
// decryptRow / markerForError
// ---------------------------------------------------------------------------

const prow = (
  over: Partial<ProtectedMessageRow> = {},
): ProtectedMessageRow => ({
  id: "01MSG1",
  channelId: CH,
  authorId: BOB,
  nonce: CID1,
  encrypted: payload(CID1) as ProtectedMessageRow["encrypted"],
  ...over,
});

const decrypted = (over: Record<string, unknown> = {}) => ({
  message_id: "01MSG1",
  channel_id: CH,
  group_id: "g0",
  epoch: 3,
  author_user_id: BOB,
  sender_device_id: "bb",
  cid: CID1,
  ts: 1,
  text: "hello",
  replies: ["01R"],
  sender_verified: true,
  ts_skew: false,
  // Always serialized by native (876c034 `TextDecrypted.files`).
  files: [],
  ...over,
});

test("control: a row without `encrypted` is the unencrypted_row marker, never native, never content", async () => {
  const h = harness({ decrypt: () => decrypted() });
  const v = await decryptRow(h.ops, h.port, prow({ encrypted: null }), true);
  assert.deepEqual(v, { status: "marker", kind: "unencrypted_row" });
  assert.equal(h.decrypts.length, 0);
});

test("decrypt ok → view from native only; args carry the message-level nonce and live", async () => {
  const h = harness({ decrypt: () => decrypted() });
  const v = await decryptRow(h.ops, h.port, prow(), false);
  assert.deepEqual(v, {
    status: "ok",
    text: "hello",
    replies: ["01R"],
    senderVerified: true,
    tsSkew: false,
    cid: CID1,
    filesUnsupported: 0,
    timingUnverified: false,
    belowBoundary: false,
    historySender: false,
  });
  assert.deepEqual(h.decrypts[0], {
    channelId: CH,
    messageId: "01MSG1",
    authorUserId: BOB,
    nonce: CID1,
    encrypted: payload(CID1),
    live: false,
    blobIds: [],
  });
});

test("decrypt: a result for another message/cid/author fails closed", async () => {
  for (const over of [
    { message_id: "x" },
    { cid: CID2 },
    { author_user_id: ME },
  ]) {
    const h = harness({ decrypt: () => decrypted(over) });
    assert.deepEqual(await decryptRow(h.ops, h.port, prow(), true), {
      status: "marker",
      kind: "error",
    });
  }
});

test("decrypt: a row without a nonce is malformed, never native", async () => {
  const h = harness({ decrypt: () => decrypted() });
  const v = await decryptRow(h.ops, h.port, prow({ nonce: null }), true);
  assert.deepEqual(v, { status: "marker", kind: "malformed" });
  assert.equal(h.decrypts.length, 0);
});

test("UnknownEpoch ahead of current: catch up to that epoch, retry once; still unknown → decrypt_failed", async () => {
  const ahead = {
    type: "unknown_epoch",
    group_id: "g0",
    epoch: 9,
    oldest_held: 1,
    current: 5,
  };
  const h = harness({
    decrypt: (_a, n) => {
      if (n === 1) throw ahead;
      return decrypted();
    },
  });
  const v = await decryptRow(h.ops, h.port, prow(), true);
  assert.equal(v.status, "ok");
  assert.ok(h.events.includes(`catchUp ${CH} 9 g0`));

  const h2 = harness({
    decrypt: () => {
      throw ahead;
    },
  });
  assert.deepEqual(await decryptRow(h2.ops, h2.port, prow(), true), {
    status: "marker",
    kind: "decrypt_failed",
  });
  assert.equal(h2.decrypts.length, 2);

  const h3 = harness({
    decrypt: () => {
      throw ahead;
    },
    catchUp: async () => {
      throw { source: "transport" };
    },
  });
  assert.deepEqual(await decryptRow(h3.ops, h3.port, prow(), true), {
    status: "marker",
    kind: "decrypt_failed",
  });
});

test("UnknownEpoch before this device joined: gray marker, no catch-up", async () => {
  const h = harness({
    decrypt: () => {
      throw {
        type: "unknown_epoch",
        group_id: "g0",
        epoch: 1,
        oldest_held: 4,
        current: 6,
      };
    },
  });
  assert.deepEqual(await decryptRow(h.ops, h.port, prow(), false), {
    status: "marker",
    kind: "sent_before_join",
  });
  assert.ok(!h.events.some((e) => e.startsWith("catchUp")));
});

test("dedupe by id: the POST answer and the live event of the same row share one native decrypt", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const h = harness({
    decrypt: async () => {
      await gate;
      return decrypted();
    },
  });
  const a = decryptRow(h.ops, h.port, prow(), true);
  const b = decryptRow(h.ops, h.port, prow(), true);
  // A concurrent history decrypt is NOT merged into the live one: native's
  // live-only removed-sender rule must still run for the live call.
  const c = decryptRow(h.ops, h.port, prow(), false);
  release();
  assert.deepEqual(await a, await b);
  await c;
  assert.equal(h.decrypts.length, 2);
  assert.deepEqual(
    h.decrypts.map((d) => d.live),
    [true, false],
  );
  await decryptRow(h.ops, h.port, prow(), true);
  assert.equal(h.decrypts.length, 3, "a later decrypt runs again");
});

test("decryptRow never rejects; logs carry ids only", async () => {
  const h = harness({
    decrypt: () => {
      throw new Error("boom");
    },
  });
  assert.deepEqual(await decryptRow(h.ops, h.port, prow(), true), {
    status: "marker",
    kind: "error",
  });
  assert.ok(!JSON.stringify(h.logs).includes("ct-"));
});

test("markerForError: design 9.2 message rows, fail closed for anything else", () => {
  const n = (error: Record<string, unknown>) => ({ source: "native", error });
  assert.equal(
    markerForError(n({ type: "bad_sig", user_id: "u", device_id: "d" })),
    "unverified_sender",
  );
  assert.equal(
    markerForError({
      type: "unknown_sender",
      user_id: "u",
      device_id: "d",
      epoch: 1,
    }),
    "unverified_sender",
  );
  assert.equal(markerForError(n({ type: "removed_sender" })), "removed_sender");
  assert.equal(
    markerForError(n({ type: "replay", cid: CID1, first_message_id: "x" })),
    "replay",
  );
  assert.equal(
    markerForError(n({ type: "malformed_text_payload", reason: "structure" })),
    "malformed",
  );
  assert.equal(
    markerForError(n({ type: "mls_group_not_found", group_id: "g" })),
    "unknown_key",
  );
  assert.equal(
    markerForError(
      n({
        type: "unknown_epoch",
        group_id: "g",
        epoch: 9,
        oldest_held: 1,
        current: 5,
      }),
    ),
    "decrypt_failed",
  );
  assert.equal(markerForError(n({ type: "busy" })), "error");
  assert.equal(markerForError({ source: "transport" }), "error");
  assert.equal(markerForError("nonsense"), "error");
  assert.equal(markerForError(null), "error");
});

// ---------------------------------------------------------------------------
// S2-W4 L2x: v2 files (OR-20) and the S3-N0 grey marker (OR-19)
// ---------------------------------------------------------------------------

const FILE_NAME = "quarterly-plan.pdf";
const FILE_MIME = "application/x-plan";

/** Native S2's `FileMeta` (876c034 `unsupported_files`). */
const fileMeta = (idx: number, over: Record<string, unknown> = {}) => ({
  idx,
  name: `${idx}-${FILE_NAME}`,
  mime: FILE_MIME,
  size: 12_345 + idx,
  state: "failed",
  fail_reason: "unsupported",
  ...over,
});

/** `fileMeta(0)` without one key. */
const without = (key: string) => {
  const f: Record<string, unknown> = fileMeta(0);
  delete f[key];
  return f;
};

/** A file in another native state: no `fail_reason`, as native omits it. */
const inState = (idx: number, state: string) => {
  const f: Record<string, unknown> = fileMeta(idx, { state });
  delete f.fail_reason;
  return f;
};

const OK_VIEW = {
  status: "ok",
  text: "hello",
  replies: ["01R"],
  senderVerified: true,
  tsSkew: false,
  cid: CID1,
  // S4: false without the history ops and without native's timing flag
  timingUnverified: false,
  belowBoundary: false,
  historySender: false,
};

const ERROR_VIEW = { status: "marker", kind: "error" };

const MISMATCH_LOG = [
  "error",
  "[protected] decrypt result mismatch",
  { messageId: "01MSG1", channelId: CH },
];

async function decryptFiles(files: unknown, omit = false) {
  const d: Record<string, unknown> = decrypted({ files });
  if (omit) delete d.files;
  const h = harness({ decrypt: () => d });
  const v = await decryptRow(h.ops, h.port, prow(), true);
  return { h, v };
}

test("S2 files: an empty files array gives filesUnsupported 0", async () => {
  const { h, v } = await decryptFiles([]);
  assert.deepEqual(v, { ...OK_VIEW, filesUnsupported: 0 });
  assert.deepEqual(h.logs, []);
});

// S3 replaces the S2 pins "no name on the view" and "every file counts": the
// view now carries the list, and only `failed`/`unsupported` files count.
test("S2 files: failed/unsupported files are listed and counted (grey); nothing of them is logged", async () => {
  const { h, v } = await decryptFiles([fileMeta(0), fileMeta(1)]);
  assert.deepEqual(v, {
    ...OK_VIEW,
    filesUnsupported: 2,
    files: [fileMeta(0), fileMeta(1)],
  });
  assert.deepEqual(h.logs, []);
});

test("S3 files: the list is native's, in order, known fields only; only unsupported files count", async () => {
  const files = [
    inState(0, "ready"),
    inState(1, "pending"),
    inState(2, "expired"),
    fileMeta(3, { fail_reason: "too_large" }),
    fileMeta(4),
  ];
  const { v } = await decryptFiles(
    files.map((f) => ({ ...f, key: "k", blob_id: "b", digest: "d" })),
  );
  assert.deepEqual(v, { ...OK_VIEW, filesUnsupported: 1, files });
});

test("S3 files: one position named twice is the red error marker", async () => {
  const twice = [inState(0, "ready"), inState(0, "ready")];
  const { h, v } = await decryptFiles(twice);
  assert.deepEqual(v, ERROR_VIEW);
  assert.deepEqual(h.logs, [MISMATCH_LOG]);
});

test("S3 decrypt: the row's blob list goes to native as it is, a copy, [] when none", async () => {
  const blobIds = [...FILES.blobIds];
  const h = harness({ decrypt: () => decrypted() });
  await decryptRow(h.ops, h.port, prow({ blobIds }), true);
  assert.deepEqual(h.decrypts[0].blobIds, blobIds);
  assert.notEqual(h.decrypts[0].blobIds, blobIds);
  await decryptRow(h.ops, h.port, prow({ blobIds: [] }), true);
  assert.deepEqual(h.decrypts[1].blobIds, []);
});

test("S3 decrypt: rows of one id with different blob lists never share a decrypt", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const h = harness({
    decrypt: async () => {
      await gate;
      return decrypted();
    },
  });
  const a = decryptRow(h.ops, h.port, prow(), false);
  const b = decryptRow(h.ops, h.port, prow({ blobIds: ["01JB"] }), false);
  const c = decryptRow(h.ops, h.port, prow({ blobIds: ["01JB"] }), false);
  release();
  await Promise.all([a, b, c]);
  assert.deepEqual(
    h.decrypts.map((d) => d.blobIds),
    [[], ["01JB"]],
  );
});

test("S2 files: a file element that is not FileMeta-shaped is the red error marker, never dropped or counted", async () => {
  const bad: unknown[] = [
    without("idx"),
    without("name"),
    without("mime"),
    without("size"),
    without("state"),
    fileMeta(0, { idx: "0" }),
    fileMeta(0, { idx: -1 }),
    fileMeta(0, { idx: 1.5 }),
    fileMeta(0, { idx: null }),
    fileMeta(0, { name: 7 }),
    fileMeta(0, { mime: null }),
    fileMeta(0, { size: "12345" }),
    fileMeta(0, { size: -1 }),
    fileMeta(0, { size: 2 ** 53 }),
    fileMeta(0, { state: 1 }),
    fileMeta(0, { state: null }),
    fileMeta(0, { fail_reason: null }),
    fileMeta(0, { fail_reason: 3 }),
    null,
    "file",
    0,
    [fileMeta(0)],
  ];
  for (const b of bad) {
    _resetMessageFlowsForTest();
    const { h, v } = await decryptFiles([fileMeta(1), b]);
    assert.deepEqual(v, ERROR_VIEW, JSON.stringify(b));
    assert.deepEqual(h.logs, [MISMATCH_LOG], JSON.stringify(b));
  }
});

test("S2 files: files absent or not an array is the red error marker (native 876c034 always serializes it)", async () => {
  const absent = await decryptFiles(undefined, true);
  assert.deepEqual(absent.v, ERROR_VIEW);
  assert.deepEqual(absent.h.logs, [MISMATCH_LOG]);
  for (const files of [null, {}, "files", 0, { 0: fileMeta(0), length: 1 }]) {
    _resetMessageFlowsForTest();
    const { h, v } = await decryptFiles(files);
    assert.deepEqual(v, ERROR_VIEW, JSON.stringify(files));
    assert.deepEqual(h.logs, [MISMATCH_LOG], JSON.stringify(files));
  }
});

test("S3-N0 (OR-19): a newer envelope version is the grey unsupported_version marker end to end, never error or malformed, v never shown", async () => {
  const tagOnly = {
    messageId: "01MSG1",
    channelId: CH,
    tag: "unsupported_envelope_version",
  };
  for (const ver of [3, 255]) {
    _resetMessageFlowsForTest();
    const h = harness({
      decrypt: () => {
        throw { type: "unsupported_envelope_version", v: ver };
      },
    });
    const view = await decryptRow(h.ops, h.port, prow(), true);
    assert.deepEqual(view, { status: "marker", kind: "unsupported_version" });
    assert.equal(h.decrypts.length, 1, "no retry");
    assert.ok(!h.events.some((e) => e.startsWith("catchUp")));
    assert.deepEqual(h.logs, [["warn", "[protected] decrypt failed", tagOnly]]);
  }
  // The same answer after the one catch-up.
  _resetMessageFlowsForTest();
  const h2 = harness({
    decrypt: (_a, n) => {
      if (n === 1) {
        throw {
          type: "unknown_epoch",
          group_id: "g0",
          epoch: 9,
          oldest_held: 1,
          current: 5,
        };
      }
      throw { type: "unsupported_envelope_version", v: 3 };
    },
  });
  assert.deepEqual(await decryptRow(h2.ops, h2.port, prow(), true), {
    status: "marker",
    kind: "unsupported_version",
  });
  // Both shapes the manager hands `markerForError`.
  const v3 = { type: "unsupported_envelope_version", v: 3 };
  assert.equal(markerForError(v3), "unsupported_version");
  assert.equal(
    markerForError({ source: "native", error: v3 }),
    "unsupported_version",
  );
});

// ---------------------------------------------------------------------------
// S4-W4 L2x: the row policy in the decrypt path, the ok notes, the walk
// ---------------------------------------------------------------------------

const ulid = (tail: string) => `01JA${"0".repeat(19)}${tail}`;
const BOUNDARY = ulid("BND");
const BELOW = ulid("AAA");
const ABOVE = ulid("CCC");
/** The three ids share their time part, so one limit fits them all. */
const LIMIT = ulidTimeMs(BOUNDARY)!;

/** A verified `e2ee_text_state` whose list keeps the pre-protect history. */
const nativeState = (over: Record<string, unknown> = {}) =>
  ({
    channel_id: CH,
    group_id: "g0",
    generation: 1,
    epoch: 6,
    state: "active",
    members: [],
    seat_list: {
      version: 2,
      signer_user_id: ME,
      signer_device_id: MY_DEV,
      seats: [ME, BOB],
      device_cap: 0,
      issued_at: LIMIT,
    },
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
    history_boundary: BOUNDARY,
    pre_history: "kept",
    history_time_limit: LIMIT,
    ...over,
  }) as unknown as TextChannelState;

interface S4Script {
  state?: TextChannelState | null;
  pin?: { boundary: string; wiped: boolean } | null;
  seatListError?: string | null;
  pre?: { conflicted: boolean; wiped: boolean };
  fromWalk?: (groupId: string, epoch: number) => unknown;
  predecessor?: (groupId: string) => unknown;
  walk?: (n: number) => unknown;
}

/** `h.ops` plus every S4 member, as the manager passes them. */
function s4(h: H, o: S4Script = {}) {
  const walks: string[] = [];
  const ops: RowOps & HistoryOps = {
    ...h.ops,
    pinHistory: () =>
      o.pin === undefined ? { boundary: BOUNDARY, wiped: false } : o.pin,
    nativeState: () => (o.state === undefined ? nativeState() : o.state),
    seatListError: () => o.seatListError ?? null,
    preHistoryState: () => o.pre ?? { conflicted: false, wiped: false },
    epochFromWalk: (g, e) => (o.fromWalk?.(g, e) ?? false) as boolean,
    knownPredecessor: (_ch, g) => (o.predecessor?.(g) ?? false) as boolean,
    async requestWalk(ch, g, e) {
      walks.push(`${ch} ${g} ${e}`);
      h.events.push(`walk ${g} ${e}`);
      if (!o.walk) throw new Error("unscripted walk");
      return (await o.walk(walks.length)) as WalkAnswer;
    },
  };
  return { ops, walks };
}

const PLAIN = { status: "plain" };
const CHECKING = { status: "checking" };
const RED = { status: "marker", kind: "unencrypted_row" };
const PENDING = { status: "pending" };
const mark = (kind: string) => ({ status: "marker", kind });

/** A row without `encrypted`, as a pre-protect message arrives. */
const plainRow = (id = BELOW) => prow({ id, nonce: null, encrypted: null });

const unknownEpoch = (
  epoch: number,
  oldest: number | null,
  current: number,
  over: Record<string, unknown> = {},
) => ({
  type: "unknown_epoch",
  group_id: "g0",
  epoch,
  oldest_held: oldest,
  current,
  removed_self: false,
  ...over,
});

/** Native refuses the first `times` decrypts of each message, then opens it. */
function failFirst(err: unknown, times = 1) {
  const seen = new Map<string, number>();
  return (a: Record<string, unknown>) => {
    const id = a.messageId as string;
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    if (n <= times) throw err;
    return decrypted({ message_id: id });
  };
}

const refuse = (err: unknown) => () => {
  throw err;
};

const catchUps = (h: H) => h.events.filter((e) => e.startsWith("catchUp"));

async function plainView(o: S4Script, id = BELOW) {
  _resetMessageFlowsForTest();
  const h = harness({ decrypt: () => decrypted() });
  const { ops } = s4(h, o);
  const v = await decryptRow(ops, h.port, plainRow(id), false);
  assert.equal(h.decrypts.length, 0, "a row without encrypted is never native");
  return v;
}

test("S4 plain row: a verified pre-boundary row is plain, with no native call", async () => {
  assert.deepEqual(await plainView({}), PLAIN);
  assert.deepEqual(await plainView({ pin: null }), PLAIN);
  assert.deepEqual(await plainView({}, BOUNDARY), PLAIN);
  // Live or fetched makes no difference to the arm (R-W4-17: the SDK keeps
  // a live row stripped; plain only allows the ordinary rendering).
  const h = harness({ decrypt: () => decrypted() });
  assert.deepEqual(
    await decryptRow(s4(h).ops, h.port, plainRow(), true),
    PLAIN,
  );
  assert.equal(h.decrypts.length, 0);
  assert.deepEqual(h.logs, []);
});

test("S4 plain row: a missing, throwing or unreadable lookup is the red marker", async () => {
  const lookups = [
    "pinHistory",
    "nativeState",
    "seatListError",
    "preHistoryState",
  ] as const;
  const run = async (change: (ops: Record<string, unknown>) => void) => {
    _resetMessageFlowsForTest();
    const h = harness({ decrypt: () => decrypted() });
    const ops = s4(h).ops as unknown as Record<string, unknown>;
    change(ops);
    const v = await decryptRow(
      ops as unknown as RowOps,
      h.port,
      plainRow(),
      false,
    );
    assert.equal(h.decrypts.length, 0);
    return v;
  };
  // Nothing changed: the same row is plain, so each red below is the change.
  assert.deepEqual(await run(() => undefined), PLAIN);
  for (const name of lookups) {
    assert.deepEqual(await run((ops) => delete ops[name]), RED, name);
    assert.deepEqual(
      await run((ops) => {
        ops[name] = refuse(new Error("lookup"));
      }),
      RED,
      `${name} throws`,
    );
  }
  const unreadable: [string, unknown][] = [
    ["pinHistory", undefined],
    ["pinHistory", "pin"],
    ["pinHistory", { boundary: 1, wiped: false }],
    ["pinHistory", { boundary: BOUNDARY }],
    ["pinHistory", { boundary: BOUNDARY, wiped: "false" }],
    ["nativeState", undefined],
    ["nativeState", "state"],
    ["nativeState", [nativeState()]],
    ["seatListError", undefined],
    ["seatListError", 0],
    ["seatListError", false],
    ["preHistoryState", undefined],
    ["preHistoryState", null],
    ["preHistoryState", {}],
    ["preHistoryState", { conflicted: false }],
    ["preHistoryState", { conflicted: "no", wiped: false }],
    ["preHistoryState", { conflicted: false, wiped: 0 }],
  ];
  for (const [name, answer] of unreadable) {
    assert.deepEqual(
      await run((ops) => (ops[name] = () => answer)),
      RED,
      `${name} ${JSON.stringify(answer)}`,
    );
  }
  // No S4 member at all (the manager before S4).
  const h = harness({ decrypt: () => decrypted() });
  assert.deepEqual(await decryptRow(h.ops, h.port, plainRow(), false), RED);
  assert.equal(plainRowInput(h.ops, CH, BELOW), null);
  assert.equal(decidePlainRow(null), "red");
});

test("S4 plain row: no native state is checking, and redecide asks again once it is verified", async () => {
  const v = await plainView({ state: null });
  assert.deepEqual(v, CHECKING);
  const h = harness({});
  const loading = plainRowInput(s4(h, { state: null }).ops, CH, BELOW);
  const verified = plainRowInput(s4(h).ops, CH, BELOW);
  assert.equal(redecide(v, loading), false, "nothing changed yet");
  assert.equal(redecide(v, verified), true);
  assert.deepEqual(await plainView({}), PLAIN);
  // Verified, but the row is above the boundary: asked again, and red.
  const above = plainRowInput(s4(h).ops, CH, ABOVE);
  assert.equal(redecide(v, above), true);
  assert.deepEqual(await plainView({}, ABOVE), RED);
});

test("S4 plain row: an unverified native state is checking, never plain", async () => {
  const unverified: S4Script[] = [
    { state: nativeState({ verdict: "owner_changed" }) },
    { state: nativeState({ verdict: "a_newer_verdict" }) },
    { state: nativeState({ seat_list: null }) },
    { seatListError: "bad_sig" },
    { seatListError: "" },
  ];
  for (const o of unverified) {
    assert.deepEqual(await plainView(o), CHECKING, JSON.stringify(o));
    const h = harness({});
    assert.equal(
      decidePlainRow(plainRowInput(s4(h, o).ops, CH, BELOW)),
      "checking",
    );
  }
});

test("S4 plain row: each clause of the policy that fails is the red marker", async () => {
  const state = (over: Record<string, unknown>) => ({
    state: nativeState(over),
  });
  const cases: [string, S4Script, string][] = [
    ["above the boundary", {}, ABOVE],
    ["a malformed id", {}, "01MSG1"],
    ["natively wiped", state({ pre_history: "wiped" }), BELOW],
    ["no pre_history", state({ pre_history: undefined }), BELOW],
    ["no boundary", state({ history_boundary: undefined }), BELOW],
    ["pin wiped", { pin: { boundary: BOUNDARY, wiped: true } }, BELOW],
    ["pin mismatch", { pin: { boundary: ABOVE, wiped: false } }, BELOW],
    ["after the limit", state({ history_time_limit: LIMIT - 1 }), BELOW],
    ["no limit", state({ history_time_limit: undefined }), BELOW],
  ];
  for (const [name, o, id] of cases) {
    assert.deepEqual(await plainView(o, id), RED, name);
  }
});

test("S4 plain row: a conflicted channel is red, also while the state is loading", async () => {
  const pre = { conflicted: true, wiped: false };
  assert.deepEqual(await plainView({ pre }), RED);
  assert.deepEqual(await plainView({ pre, state: null }), RED);
  assert.deepEqual(await plainView({ pre, pin: null }), RED);
});

test("S4 plain row: a channel the server says was wiped is red, also while the state is loading", async () => {
  const pre = { conflicted: false, wiped: true };
  assert.deepEqual(await plainView({ pre }), RED);
  assert.deepEqual(await plainView({ pre, state: null }), RED);
  assert.deepEqual(await plainView({ pre, pin: null }), RED);
});

test("S4 encrypted row: decrypts whatever the policy inputs are, flagged at or below the boundary", async () => {
  const run = async (o: S4Script | null, id: string) => {
    _resetMessageFlowsForTest();
    const h = harness({ decrypt: () => decrypted({ message_id: id }) });
    const ops = o === null ? h.ops : s4(h, o).ops;
    const v = await decryptRow(ops, h.port, prow({ id }), false);
    assert.equal(v.status, "ok", JSON.stringify(o));
    assert.equal(h.decrypts.length, 1);
    return (v as { belowBoundary: boolean }).belowBoundary;
  };
  assert.equal(await run({}, BELOW), true);
  assert.equal(await run({}, BOUNDARY), true);
  assert.equal(await run({}, ABOVE), false);
  assert.equal(await run({}, "01MSG1"), false, "a malformed id is not below");
  // The flag needs the verified boundary; the decrypt needs nothing.
  const never: (S4Script | null)[] = [
    null,
    { state: null },
    { state: nativeState({ verdict: "owner_changed" }) },
    { state: nativeState({ seat_list: null }) },
    { seatListError: "bad_sig" },
    { state: nativeState({ history_boundary: undefined }) },
  ];
  for (const o of never) assert.equal(await run(o, BELOW), false);
  // What turns a row without encrypted red leaves an encrypted one alone.
  const still: S4Script[] = [
    { pre: { conflicted: true, wiped: false } },
    { pre: { conflicted: false, wiped: true } },
    { pin: { boundary: BOUNDARY, wiped: true } },
    { state: nativeState({ pre_history: "wiped" }) },
  ];
  for (const o of still) assert.equal(await run(o, BELOW), true);
});

test("S4 ok view: timingUnverified and historySender, a literal true only", async () => {
  const run = async (over: Record<string, unknown>, o: S4Script | null) => {
    _resetMessageFlowsForTest();
    const h = harness({ decrypt: () => decrypted(over) });
    const ops = o === null ? h.ops : s4(h, o).ops;
    const v = await decryptRow(ops, h.port, prow(), false);
    assert.equal(v.status, "ok");
    const ok = v as { timingUnverified: boolean; historySender: boolean };
    return [ok.timingUnverified, ok.historySender];
  };
  assert.deepEqual(await run({}, {}), [false, false]);
  assert.deepEqual(await run({ timing_unverified: true }, {}), [true, true]);
  assert.deepEqual(await run({ timing_unverified: true }, null), [true, true]);
  for (const junk of [false, "true", 1, null, {}]) {
    assert.deepEqual(await run({ timing_unverified: junk }, {}), [
      false,
      false,
    ]);
  }
  // The epoch native decrypted under came from this session's walk.
  const asked: unknown[][] = [];
  const fromWalk = (g: string, e: number) => {
    asked.push([g, e]);
    return g === "g0" && e === 3;
  };
  assert.deepEqual(await run({}, { fromWalk }), [false, true]);
  assert.deepEqual(asked, [["g0", 3]]);
  assert.deepEqual(await run({ epoch: 4 }, { fromWalk }), [false, false]);
  assert.deepEqual(await run({}, { fromWalk: () => "yes" }), [false, false]);
  assert.deepEqual(await run({}, { fromWalk: refuse(new Error("lookup")) }), [
    false,
    false,
  ]);
  asked.length = 0;
  assert.deepEqual(await run({ group_id: 7 }, { fromWalk }), [false, false]);
  assert.deepEqual(await run({ epoch: -1 }, { fromWalk }), [false, false]);
  assert.deepEqual(asked, [], "an unreadable group or epoch is never asked");
});

test("S4 okViewNotes: the notes of an ok view through the shield", () => {
  const view = (over: Record<string, boolean>) =>
    ({
      status: "ok",
      text: "",
      replies: [],
      senderVerified: true,
      tsSkew: false,
      cid: CID1,
      filesUnsupported: 0,
      timingUnverified: false,
      belowBoundary: false,
      historySender: false,
      ...over,
    }) as Parameters<typeof okViewNotes>[0];
  assert.deepEqual(okViewNotes(view({})), []);
  assert.deepEqual(okViewNotes(view({ senderVerified: false })), [
    "sender_unverified",
  ]);
  assert.deepEqual(
    okViewNotes(view({ senderVerified: false, historySender: true })),
    ["sender_unverified_history"],
  );
  assert.deepEqual(okViewNotes(view({ historySender: true })), []);
  assert.deepEqual(
    okViewNotes(
      view({
        timingUnverified: true,
        historySender: true,
        belowBoundary: true,
      }),
    ),
    ["timing_unverified", "below_boundary"],
  );
  assert.deepEqual(okViewNotes(view({ belowBoundary: true })), [
    "below_boundary",
  ]);
});

test("S4 redecide: checking and plain follow the decision, red only ever turns plain, ok only gains the note", async () => {
  const h = harness({});
  const at = (o: S4Script, id = BELOW) => plainRowInput(s4(h, o).ops, CH, id);
  const verified = at({});
  const loading = at({ state: null });
  const unverified = at({ seatListError: "bad_sig" });
  const pinWiped = at({ pin: { boundary: BOUNDARY, wiped: true } });
  const serverWiped = at({ pre: { conflicted: false, wiped: true } });
  const conflicted = at({ pre: { conflicted: true, wiped: false } });
  const above = at({}, ABOVE);
  const view = (v: unknown) => v as Parameters<typeof redecide>[0];

  assert.equal(redecide(view(CHECKING), verified), true);
  assert.equal(redecide(view(CHECKING), above), true);
  assert.equal(redecide(view(CHECKING), null), true);
  assert.equal(redecide(view(CHECKING), loading), false);
  assert.equal(redecide(view(CHECKING), unverified), false);

  assert.equal(redecide(view(PLAIN), verified), false);
  const noLongerPlain = [
    pinWiped,
    serverWiped,
    conflicted,
    loading,
    unverified,
    above,
    null,
  ];
  for (const i of noLongerPlain) {
    assert.equal(redecide(view(PLAIN), i), true);
  }

  assert.equal(redecide(view(RED), verified), true);
  for (const i of [loading, unverified, above, pinWiped, conflicted, null]) {
    assert.equal(redecide(view(RED), i), false, "red never leaves unverified");
  }
  // A wipe turns a plain view red when it is computed again.
  assert.deepEqual(
    await plainView({ pre: { conflicted: false, wiped: true } }),
    RED,
  );
  assert.deepEqual(
    await plainView({ pin: { boundary: BOUNDARY, wiped: true } }),
    RED,
  );

  for (const v of [PENDING, mark("decrypt_failed"), mark("sent_before_join")]) {
    for (const i of [verified, loading, null]) {
      assert.equal(redecide(view(v), i), false);
    }
  }

  const ok = (belowBoundary: boolean) =>
    view({ ...OK_VIEW, filesUnsupported: 0, belowBoundary });
  assert.equal(redecide(ok(false), verified), true);
  assert.equal(redecide(ok(true), verified), false);
  assert.equal(redecide(ok(false), above), false);
  for (const i of [loading, unverified, null]) {
    assert.equal(redecide(ok(false), i), false);
    assert.equal(redecide(ok(true), i), false, "the note is never taken back");
  }
});

test("S4 removed_self: the gray marker with no walk, no catch-up and no retry", async () => {
  const errors = [
    unknownEpoch(2, 4, 6, { removed_self: true }),
    unknownEpoch(5, 4, 6, { removed_self: true }),
    // the shape that would otherwise catch up
    unknownEpoch(9, 4, 6, { removed_self: true }),
    unknownEpoch(9, null, -1, { removed_self: true }),
  ];
  for (const err of errors) {
    for (const withS4 of [true, false]) {
      _resetMessageFlowsForTest();
      const h = harness({ decrypt: refuse(err) });
      const x = s4(h, { walk: () => "imported" });
      const v = await decryptRow(withS4 ? x.ops : h.ops, h.port, prow(), false);
      assert.deepEqual(v, mark("removed_self"), JSON.stringify(err));
      assert.deepEqual(x.walks, [], "never a walk");
      assert.deepEqual(catchUps(h), [], "never a catch-up");
      assert.equal(h.decrypts.length, 1, "never a retry");
    }
  }
});

const batchRows = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    prow({ id: ulid(String(i).padStart(3, "0")) }),
  );

test("S4 walk: 20 rows of one epoch in one batch share one walk request", async () => {
  const h = harness({ decrypt: failFirst(unknownEpoch(2, 4, 6)) });
  const x = s4(h, { walk: () => "imported" });
  const batch = newWalkBatch();
  for (const row of batchRows(20)) {
    // one after the other, as the manager's decryptHistory runs them
    const v = await decryptRow(x.ops, h.port, row, false, { batch });
    assert.equal(v.status, "ok");
  }
  assert.deepEqual(x.walks, [`${CH} g0 2`]);
  assert.equal(h.decrypts.length, 40, "each row: one refusal, one retry");
  assert.deepEqual(catchUps(h), []);
  // Another epoch of the same batch is its own request.
  const h2 = harness({ decrypt: failFirst(unknownEpoch(3, 4, 6)) });
  const other = prow({ id: ulid("ZZZ") });
  await decryptRow(x.ops, h2.port, other, false, { batch });
  assert.deepEqual(x.walks, [`${CH} g0 2`, `${CH} g0 3`]);
});

test("S4 walk: rows decrypted at the same time share the request in flight; later ones ask again", async () => {
  let release!: (a: string) => void;
  const gate = new Promise<string>((r) => (release = r));
  const h = harness({ decrypt: failFirst(unknownEpoch(2, 4, 6)) });
  const x = s4(h, { walk: (n) => (n === 1 ? gate : "imported") });
  const all = Promise.all(
    batchRows(20).map((row) => decryptRow(x.ops, h.port, row, false)),
  );
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(x.walks.length, 1, "one request while it is in flight");
  release("imported");
  assert.ok((await all).every((v) => v.status === "ok"));
  assert.equal(x.walks.length, 1);
  // Outside a batch nothing is remembered once the request settled.
  const late = prow({ id: ulid("ZZZ") });
  await decryptRow(x.ops, h.port, late, false);
  assert.equal(x.walks.length, 2);
});

test("S4 walk: imported retries the decrypt exactly once", async () => {
  // The key came: the retry opens the row, and its sender note is the
  // history one because the epoch is from the walk.
  const h = harness({ decrypt: failFirst(unknownEpoch(2, 4, 6)) });
  const x = s4(h, { walk: () => "imported", fromWalk: () => true });
  const v = await decryptRow(x.ops, h.port, prow(), false);
  assert.deepEqual(v, {
    ...OK_VIEW,
    filesUnsupported: 0,
    historySender: true,
  });
  assert.equal(h.decrypts.length, 2);
  assert.deepEqual(x.walks, [`${CH} g0 2`]);
  assert.deepEqual(catchUps(h), []);

  // Imported, yet this epoch is still missing: one retry, one walk, and the
  // final marker. Native would open the row on the sixth try.
  _resetMessageFlowsForTest();
  const h2 = harness({ decrypt: failFirst(unknownEpoch(2, 4, 6), 5) });
  const x2 = s4(h2, { walk: () => "imported" });
  assert.deepEqual(
    await decryptRow(x2.ops, h2.port, prow(), false),
    mark("sent_before_join"),
  );
  assert.equal(h2.decrypts.length, 2, "exactly one retry");
  assert.equal(x2.walks.length, 1, "exactly one walk request");

  // The retry fails for another reason: that reason's marker.
  _resetMessageFlowsForTest();
  const h3 = harness({
    decrypt: (_a, n) => {
      if (n === 1) throw unknownEpoch(2, 4, 6);
      throw { type: "bad_sig", user_id: BOB, device_id: "bb" };
    },
  });
  const x3 = s4(h3, { walk: () => "imported" });
  assert.deepEqual(
    await decryptRow(x3.ops, h3.port, prow(), false),
    mark("unverified_sender"),
  );
  assert.equal(h3.decrypts.length, 2);
});

test("S4 walk: retry_later is pending, never a marker", async () => {
  const h = harness({ decrypt: failFirst(unknownEpoch(2, 4, 6)) });
  const x = s4(h, { walk: () => "retry_later" });
  const batch = newWalkBatch();
  for (const row of batchRows(3)) {
    const v = await decryptRow(x.ops, h.port, row, false, { batch });
    assert.deepEqual(v, PENDING);
  }
  assert.equal(x.walks.length, 1);
  assert.equal(h.decrypts.length, 3, "no retry before the walk has a result");
  assert.deepEqual(catchUps(h), []);
  // Inside the held run it is pending as well, not red and not gray.
  _resetMessageFlowsForTest();
  const h2 = harness({ decrypt: failFirst(unknownEpoch(5, 4, 6)) });
  const x2 = s4(h2, { walk: () => "retry_later" });
  assert.deepEqual(await decryptRow(x2.ops, h2.port, prow(), true), PENDING);
});

const NOT_FOUND = { type: "mls_group_not_found", group_id: "gOld" };
const FLOOR_OLD = { group_id: "gOld", epoch: 7, stopped: null };

/** [name, native error, script, walk request, marker once the walk ended] */
const WALK_ENDS: [string, unknown, S4Script, string, string][] = [
  ["below the held run", unknownEpoch(2, 4, 6), {}, "g0 2", "sent_before_join"],
  ["inside the held run", unknownEpoch(5, 4, 6), {}, "g0 5", "decrypt_failed"],
  ["at its oldest epoch", unknownEpoch(4, 4, 6), {}, "g0 4", "decrypt_failed"],
  ["nothing held", unknownEpoch(5, null, 6), {}, "g0 5", "decrypt_failed"],
  [
    "a predecessor never held",
    unknownEpoch(3, null, -1, { group_id: "gOld" }),
    { state: nativeState({ history_floor: FLOOR_OLD }) },
    "gOld 3",
    "sent_before_join",
  ],
  [
    "a left group above its last epoch",
    unknownEpoch(9, 4, 6),
    { state: nativeState({ state: "left" }) },
    "g0 9",
    "decrypt_failed",
  ],
  [
    "a predecessor native has no group for",
    NOT_FOUND,
    { predecessor: (g) => g === "gOld" },
    "gOld 3",
    "unknown_key",
  ],
];

test("S4 walk: floor keeps the before-join line only below the held run", async () => {
  for (const [name, err, o, request, kind] of WALK_ENDS) {
    for (const answer of ["floor", "imported"]) {
      _resetMessageFlowsForTest();
      const h = harness({ decrypt: refuse(err) });
      const x = s4(h, { ...o, walk: () => answer });
      const v = await decryptRow(x.ops, h.port, prow(), false);
      assert.deepEqual(v, mark(kind), `${name} (${answer})`);
      assert.deepEqual(x.walks, [`${CH} ${request}`], name);
      assert.deepEqual(catchUps(h), [], name);
      // floor: nothing to retry; imported: the one retry
      assert.equal(h.decrypts.length, answer === "floor" ? 1 : 2, name);
    }
  }
});

test("S4 walk not started: a key missing inside the held run is red, never the before-join line", async () => {
  const cases: [unknown, string][] = [
    [unknownEpoch(2, 4, 6), "sent_before_join"],
    [unknownEpoch(5, 4, 6), "decrypt_failed"],
    [unknownEpoch(4, 4, 6), "decrypt_failed"],
    [unknownEpoch(5, null, 6), "decrypt_failed"],
    [unknownEpoch(5, undefined as never, 6), "decrypt_failed"],
    [unknownEpoch(6, 4, 6), "decrypt_failed"],
  ];
  for (const [err, kind] of cases) {
    assert.equal(markerForError(err), kind, JSON.stringify(err));
    assert.equal(markerForError({ source: "native", error: err }), kind);
    for (const withS4 of [true, false]) {
      _resetMessageFlowsForTest();
      const h = harness({ decrypt: refuse(err) });
      // every S4 member but the walk itself
      const ops: RowOps = { ...s4(h).ops, requestWalk: undefined };
      const v = await decryptRow(withS4 ? ops : h.ops, h.port, prow(), false);
      assert.deepEqual(v, mark(kind), JSON.stringify(err));
      assert.equal(h.decrypts.length, 1);
      assert.deepEqual(catchUps(h), []);
    }
  }
});

test("S4 walk: a rejected or unreadable walk answer is the red error marker", async () => {
  const answers: (() => unknown)[] = [
    refuse(new Error("walk")),
    () => Promise.reject({ source: "transport" }),
    () => "done",
    () => undefined,
    () => true,
  ];
  for (const walk of answers) {
    _resetMessageFlowsForTest();
    const h = harness({ decrypt: failFirst(unknownEpoch(2, 4, 6)) });
    const x = s4(h, { walk });
    const v = await decryptRow(x.ops, h.port, prow(), false);
    assert.deepEqual(v, mark("error"));
    assert.equal(h.decrypts.length, 1, "no retry on an answer nobody gave");
    assert.equal(x.walks.length, 1);
    assert.deepEqual(h.logs[0], [
      "error",
      "[protected] history walk request failed",
      { channelId: CH },
    ]);
  }
});

test("S4 catch-up: the S1 path is unchanged with the history ops present (snapshot of calls)", async () => {
  const ahead = unknownEpoch(9, 1, 5);
  const transport = async () => {
    throw { source: "transport" };
  };
  const caughtUp = `catchUp ${CH} 9 g0`;
  /** [name, harness script, view, native decrypts] */
  const scripts: [
    string,
    () => Parameters<typeof harness>[0],
    unknown,
    number,
  ][] = [
    [
      "caught up",
      () => ({ decrypt: failFirst(ahead) }),
      { ...OK_VIEW, filesUnsupported: 0 },
      2,
    ],
    [
      "still unknown",
      () => ({ decrypt: refuse(ahead) }),
      mark("decrypt_failed"),
      2,
    ],
    [
      "catch-up fails",
      () => ({ decrypt: refuse(ahead), catchUp: transport }),
      mark("decrypt_failed"),
      1,
    ],
  ];
  // The channel's own active group, a state that is not loaded, and no S4
  // member at all: the same calls, logs and view each time.
  const variants: (S4Script | null)[] = [
    { state: nativeState({ epoch: 5 }) },
    { state: null },
    null,
  ];
  for (const [name, script, view, decrypts] of scripts) {
    const snapshots: unknown[] = [];
    for (const o of variants) {
      _resetMessageFlowsForTest();
      const h = harness(script());
      const x = s4(h, { ...(o ?? {}), walk: () => "imported" });
      const ops = o === null ? h.ops : x.ops;
      const v = await decryptRow(ops, h.port, prow(), true);
      assert.deepEqual(x.walks, [], name);
      assert.deepEqual(v, view, name);
      assert.equal(h.decrypts.length, decrypts, name);
      assert.deepEqual(h.events, [caughtUp], name);
      snapshots.push([v, h.events, h.decrypts, h.logs]);
    }
    assert.deepEqual(snapshots[0], snapshots[2], name);
    assert.deepEqual(snapshots[1], snapshots[2], name);
  }
});

test("S4 walk: a closed or left group above its last held epoch walks; a group nobody vouches for never does", async () => {
  const above = unknownEpoch(9, 4, 6);
  const foreign = unknownEpoch(3, null, -1, { group_id: "gX" });
  const run = async (err: unknown, o: S4Script) => {
    _resetMessageFlowsForTest();
    const h = harness({ decrypt: refuse(err) });
    const x = s4(h, { ...o, walk: () => "floor" });
    await decryptRow(x.ops, h.port, prow(), false);
    return { walks: x.walks, catchUps: catchUps(h) };
  };
  for (const state of [
    nativeState({ state: "left" }),
    nativeState({ verdict: "no_group" }),
  ]) {
    assert.deepEqual(await run(above, { state }), {
      walks: [`${CH} g0 9`],
      catchUps: [],
    });
  }
  // A group named by the row alone: the S1 catch-up, never a walk.
  const s1 = { walks: [], catchUps: [`catchUp ${CH} 3 gX`] };
  assert.deepEqual(await run(foreign, {}), s1);
  assert.deepEqual(await run(foreign, { predecessor: () => "yes" }), s1);
  assert.deepEqual(
    await run(foreign, { state: nativeState({ history_floor: FLOOR_OLD }) }),
    s1,
  );
  assert.deepEqual(
    await run(foreign, { predecessor: refuse(new Error("lookup")) }),
    s1,
  );
  // The manager vouches for it, or native's floor sits in it: a walk.
  const walked = { walks: [`${CH} gX 3`], catchUps: [] };
  assert.deepEqual(
    await run(foreign, { predecessor: (g) => g === "gX" }),
    walked,
  );
  const floor = { group_id: "gX", epoch: 7, stopped: null };
  assert.deepEqual(
    await run(foreign, { state: nativeState({ history_floor: floor }) }),
    walked,
  );
  // The channel's own group is never its own predecessor.
  const ownFloor = { group_id: "g0", epoch: 2, stopped: null };
  assert.deepEqual(
    await run(above, {
      state: nativeState({ history_floor: ownFloor }),
      predecessor: () => true,
    }),
    { walks: [], catchUps: [`catchUp ${CH} 9 g0`] },
  );
});

// ---------------------------------------------------------------------------
// S3: the files of a send (design 9.2, 3.10, 7.7.14; addendum F1 decisions)
// ---------------------------------------------------------------------------

/** `files: null` = the bridge passes none. */
const sendFiles = (
  h: H,
  o: {
    text?: string;
    files?: ProtectedSendFiles | null;
    silent?: boolean;
    signal?: AbortSignal;
    key?: string;
  } = {},
) => {
  const files = o.files === null ? undefined : (o.files ?? FILES);
  const text = o.text ?? SECRET;
  const silent = o.silent === true;
  const opts = o.signal && { signal: o.signal };
  const key = o.key ?? KEY;
  return encryptAndSend(h.ops, h.port, CH, text, [], silent, key, files, opts);
};

const filed = (id: string, cid: string, blob_ids: unknown = FILES.blobIds) => ({
  ...row(id, cid),
  blob_ids,
});
const bodies = (h: H) => posts(h).map((c) => c.body as Record<string, unknown>);
const flowOrder = (h: H) => h.events.filter((e) => e !== "store");
/** How often the message was encrypted and posted. */
const work = (h: H) => [h.encrypts.length, posts(h).length];
const BLOB_INVALID = res(400, { type: "ProtectedBlobInvalid" });
const DUPLICATE = res(409, { type: "DuplicateNonce" });
const RESECURING = res(409, {
  type: "ProtectedChannelResecuring",
  reason: "pending_removal",
});
const FILES_REFUSED = { source: "server", type: "ProtectedBlobInvalid" };
const STORED = JSON.stringify({
  nonce: CID1,
  blobIds: FILES.blobIds,
  encrypted: payload(CID1),
});
const released = () => undefined;
/** The bridge's error for native's `invalid_argument{cid}`. */
const bound = () => {
  throw Object.assign(new Error("ProtectedAttachmentError"), {
    name: "ProtectedAttachmentError",
    failure: { code: "native", type: "invalid_argument", field: "cid" },
    flow: {
      source: "native",
      error: { type: "invalid_argument", field: "cid" },
    },
  });
};
const refuseWith = (e: unknown) => () => {
  throw e;
};

test("S3 send: local ids go to native only, blob ids to the POST and the stored entry, in the same order", async () => {
  const h = harness({ post: [res(200, filed("01MSG1", CID1))] });
  let stored: string | undefined;
  const api = h.port.api;
  h.port.api = async (m, p, b) => {
    stored = h.store.get(STORE_KEY);
    return api(m, p, b);
  };
  const out = await sendFiles(h, { silent: true });
  assert.equal(out.messageId, "01MSG1");
  assert.deepEqual(h.encrypts[0].attachments, ["L2", "L1"]);
  assert.deepEqual(bodies(h)[0], {
    nonce: CID1,
    encrypted: payload(CID1),
    flags: 1,
    blob_ids: FILES.blobIds,
  });
  assert.deepEqual(JSON.parse(stored!), JSON.parse(STORED));
  assert.ok(!JSON.stringify([h.calls, h.logs, stored]).includes("L1"));
  assert.equal(h.store.size, 0);
});

test("S3 send: files alone are a message; nothing at all is not", async () => {
  const h = harness({ post: [res(200, filed("01MSG1", CID1))] });
  await sendFiles(h, { text: "" });
  assert.equal(h.encrypts[0].text, "");
  assert.deepEqual(bodies(h)[0].blob_ids, FILES.blobIds);

  for (const text of ["", "  "]) {
    const h2 = harness({ post: [res(200, row("01MSG1", CID1))] });
    await assert.rejects(sendFiles(h2, { text, files: null }), {
      source: "client",
      reason: "empty_message",
    });
    assert.deepEqual(work(h2), [0, 0]);
  }
});

test("S3 send: malformed files are refused before the encrypt", async () => {
  const bad: [ProtectedSendFiles, string][] = [
    // F1-FR: no local ids = files the bridge does not know (pinned reason;
    // was files_not_uploaded, which now says "known, not uploaded").
    [{ localIds: [], blobIds: [] }, "files_unknown"],
    [{ localIds: ["L1"], blobIds: [] }, "invalid_files"],
    [{ localIds: ["L1"], blobIds: ["a", "b"] }, "invalid_files"],
    [{ localIds: ["L1", "L2"], blobIds: ["a", "a"] }, "invalid_files"],
    [{ localIds: ["L1"], blobIds: ["../x"] }, "invalid_files"],
  ];
  for (const [files, reason] of bad) {
    const h = harness({ post: [res(200, row("01MSG1", CID1))] });
    await assert.rejects(sendFiles(h, { files }), { source: "client", reason });
    assert.deepEqual(work(h), [0, 0]);
  }
});

test("control: every same-bytes re-send posts the blob ids, in this call and from the stored entry", async () => {
  const h = harness({ post: ["transport", res(502), "transport"] });
  await assert.rejects(sendFiles(h, { text: "" }), { source: "transport" });
  assert.equal(posts(h).length, SEND_ATTEMPTS_PER_CALL);
  for (const b of bodies(h)) assert.deepEqual(b, bodies(h)[0]);
  assert.deepEqual(bodies(h)[0].blob_ids, FILES.blobIds);
  const stored = h.store.get(STORE_KEY)!;

  // A reload: the local ids are gone and the content is "" (a file-only
  // send): the stored ciphertext goes with the stored blob ids.
  for (const files of [null, { localIds: [], blobIds: [] }]) {
    _resetMessageFlowsForTest();
    const h2 = harness({ post: [res(200, filed("01MSG1", CID1))] });
    h2.store.set(STORE_KEY, stored);
    const out = await sendFiles(h2, { text: "", files });
    assert.equal(out.messageId, "01MSG1");
    assert.deepEqual(work(h2), [0, 1]);
    assert.deepEqual(bodies(h2)[0], bodies(h)[0]);
    assert.equal(h2.store.size, 0);
  }
  assert.deepEqual(h.releases, [], "never released after a lost answer");
});

test("S3 stored entry: without `blobIds` it has no files; a malformed list drops it, and the text never goes alone", async () => {
  const old = JSON.stringify({ nonce: CID1, encrypted: payload(CID1) });
  const h = harness({ post: [res(200, row("01MSG1", CID1))] });
  h.store.set(STORE_KEY, old);
  await send(h);
  assert.deepEqual(bodies(h)[0], { nonce: CID1, encrypted: payload(CID1) });

  for (const blobIds of [
    null,
    "x",
    {},
    [1],
    [""],
    ["a", "a"],
    ["a/b"],
    ["a", "b", "c", "d", "e", "f"],
  ]) {
    assert.equal(parseStoredBlobIds(blobIds), null, JSON.stringify(blobIds));
    const raw = JSON.stringify({ ...JSON.parse(old), blobIds });
    _resetMessageFlowsForTest();
    const h2 = harness({ post: [res(200, row("01MSG1", CID1))] });
    h2.store.set(STORE_KEY, raw);
    // F1-FR: files the bridge does not know (was files_not_uploaded).
    await assert.rejects(send(h2), {
      source: "client",
      reason: "files_unknown",
    });
    assert.deepEqual(work(h2), [0, 0]);
    assert.equal(h2.store.size, 0, "dropped, as any corrupt entry");
    // With the files at hand the dropped entry is encrypted again, with them.
    _resetMessageFlowsForTest();
    const h3 = harness({ post: [res(200, filed("01MSG1", CID1))] });
    h3.store.set(STORE_KEY, raw);
    await sendFiles(h3);
    assert.deepEqual(h3.encrypts[0].attachments, FILES.localIds);
  }
  assert.deepEqual(parseStoredBlobIds(undefined), []);
  assert.deepEqual(parseStoredBlobIds(["a", "b"]), ["a", "b"]);
  // A corrupt entry of a text send is encrypted again, as before.
  const h4 = harness({ post: [res(200, row("01MSG1", CID1))] });
  h4.store.set(STORE_KEY, "{");
  await send(h4);
  assert.deepEqual(work(h4), [1, 1]);
});

test("control: ProtectedBlobInvalid on the first answer: release, the same bytes uploaded again, ONE new envelope under a new cid", async () => {
  const h = harness({
    release: released,
    post: [BLOB_INVALID, res(200, filed("01MSG2", CID2, NEW_BLOBS))],
  });
  let atUpload: string | undefined = "unset";
  const reupload = h.port.attachments!.reupload;
  h.port.attachments!.reupload = async (ch, ids) => {
    atUpload = h.store.get(STORE_KEY);
    return reupload(ch, ids);
  };
  const out = await sendFiles(h);
  assert.equal(out.cid, CID2);
  assert.deepEqual(flowOrder(h), [
    "encrypt",
    `POST ${MSG_PATH}`,
    `release ${CID1}`,
    "reupload L2,L1",
    "encrypt",
    `POST ${MSG_PATH}`,
  ]);
  assert.equal(atUpload, undefined, "the used-up cid is never stored on");
  assert.deepEqual(h.encrypts[1].attachments, FILES.localIds);
  assert.deepEqual(bodies(h)[1].blob_ids, NEW_BLOBS);
  assert.equal(bodies(h)[1].nonce, CID2);
  assert.equal(h.store.size, 0);
});

test("control: a second ProtectedBlobInvalid is refused: no second automatic retry, files released", async () => {
  const h = harness({
    release: released,
    cids: [CID1, CID2, "01JA0000000000000000002MSG"],
    post: [BLOB_INVALID, BLOB_INVALID, res(200, {})],
  });
  await assert.rejects(sendFiles(h), FILES_REFUSED);
  assert.deepEqual(work(h), [2, 2]);
  assert.deepEqual(h.releases, [CID1, CID2], "the user's own retry can go");
  assert.equal(gets(h).length, 0);
  assert.equal(h.store.size, 0);
});

test("control: no retry without the release; a cid bound to a message is delivered and only confirmed", async () => {
  // Any other release failure: refused, nothing is encrypted again.
  for (const release of [
    refuseWith({ type: "storage" }),
    refuseWith({ type: "invalid_argument", field: "channel_id" }),
  ]) {
    _resetMessageFlowsForTest();
    const h = harness({ release, post: [BLOB_INVALID] });
    await assert.rejects(sendFiles(h), FILES_REFUSED);
    assert.deepEqual(work(h), [1, 1]);
    assert.equal(h.store.size, 0);
  }
  // No file port at all: the same.
  const none = harness({ post: [BLOB_INVALID] });
  await assert.rejects(sendFiles(none), FILES_REFUSED);
  assert.deepEqual(work(none), [1, 1]);

  // Bound: found by refetch, or maybe_unsent; never posted again.
  for (const answer of [
    BLOB_INVALID,
    RESECURING,
    res(403, { type: "NotSeated" }),
  ]) {
    const run = (get: Reply[]) => {
      _resetMessageFlowsForTest();
      return harness({ release: bound, post: [answer], get });
    };
    const h = run([res(200, [filed("01MSG1", CID1)])]);
    assert.equal((await sendFiles(h)).messageId, "01MSG1");
    assert.deepEqual(work(h), [1, 1]);
    assert.equal(h.store.size, 0);

    const h2 = run([res(200, [])]);
    await assert.rejects(sendFiles(h2), { reason: "maybe_unsent" });
    assert.deepEqual(work(h2), [1, 1]);

    // The refetch fails: the entry is back, so nothing is encrypted anew.
    const h3 = run(["transport"]);
    await assert.rejects(sendFiles(h3), { source: "transport" });
    assert.equal(h3.store.get(STORE_KEY), STORED);
    assert.deepEqual(work(h3), [1, 1]);
  }
});

const RECOVERING = {
  source: "native",
  error: { type: "recovery_pending", channel_id: CH },
};

test("S3: a refused upload of the retry is the send's refusal; anything else says the files couldn't be sent", async () => {
  const full = {
    source: "server",
    status: 409,
    type: "ProtectedStorageFull",
    body: { type: "ProtectedStorageFull", used: 1, allowance: 1 },
  };
  const network = { flow: { source: "transport" } };
  const cases: [unknown, Record<string, unknown>][] = [
    [Object.assign(new Error("x"), { failure: {}, flow: full }), full],
    [Object.assign(new Error("x"), network), FILES_REFUSED],
    [{ source: "client", reason: "files_not_uploaded" }, FILES_REFUSED],
    [new Error("x"), FILES_REFUSED],
    // The bridge's own answer to the send stays what it is: this one waits.
    [new ProtectedSendError(RECOVERING), RECOVERING],
    [new ProtectedSendError(null), FILES_REFUSED],
  ];
  for (const [error, expected] of cases) {
    _resetMessageFlowsForTest();
    const reupload = async () => refuseWith(error)();
    const h = harness({ release: released, reupload, post: [BLOB_INVALID] });
    await assert.rejects(sendFiles(h), expected);
    assert.deepEqual(work(h), [1, 1]);
    assert.equal(h.store.size, 0);
  }
  for (const ids of [[], ["a"], ["a", "a"], ["a", "b", "c"]]) {
    _resetMessageFlowsForTest();
    const reupload = async () => ids;
    const h = harness({ release: released, reupload, post: [BLOB_INVALID] });
    await assert.rejects(sendFiles(h), FILES_REFUSED);
    assert.deepEqual(work(h), [1, 1]);
  }
});

test("control: the Resecuring retry releases the files first and sends them under the new cid", async () => {
  const h = harness({
    release: released,
    post: [RESECURING, res(200, filed("01MSG2", CID2))],
  });
  const out = await sendFiles(h);
  assert.equal(out.cid, CID2);
  assert.deepEqual(flowOrder(h), [
    "encrypt",
    `POST ${MSG_PATH}`,
    `release ${CID1}`,
    "refresh resecuring",
    "encrypt",
    `POST ${MSG_PATH}`,
  ]);
  assert.deepEqual(h.encrypts[1].attachments, FILES.localIds);
  assert.deepEqual(bodies(h)[1].blob_ids, FILES.blobIds, "no new upload");

  // Not released: no re-encrypt, the Resecuring refusal.
  _resetMessageFlowsForTest();
  const h2 = harness({
    release: refuseWith({ type: "storage" }),
    post: [RESECURING],
  });
  await assert.rejects(sendFiles(h2), { type: "ProtectedChannelResecuring" });
  assert.deepEqual(work(h2), [1, 1]);
  assert.equal(h2.store.size, 0);

  // A text send has nothing to release.
  _resetMessageFlowsForTest();
  const h3 = harness({
    release: released,
    post: [RESECURING, res(200, row("01MSG2", CID2))],
  });
  await send(h3);
  assert.deepEqual(h3.releases, []);
});

test("S3: any other refusal of a first answer releases the files for the user's own retry", async () => {
  for (const answer of [
    res(403, { type: "MissingPermission", permission: "UploadFiles" }),
    res(400, { type: "FeatureDisabled", feature: "attachments" }),
  ]) {
    _resetMessageFlowsForTest();
    const h = harness({ release: released, post: [answer] });
    await assert.rejects(sendFiles(h), { source: "server" });
    assert.deepEqual(h.releases, [CID1]);
    assert.deepEqual(work(h), [1, 1]);
  }
});

// F1-FR L1: this used to be a server refusal that deleted the entry, for text
// and files, although such an answer (a proxy's) proves nothing; the files
// stayed bound to a cid nobody could re-send.
test("control: an untyped 4xx other than 429 is unknown: confirmed, the entry and the files stay, never released or re-posted", async () => {
  for (const files of [FILES, null]) {
    for (const answer of [res(408), res(413, "<html>"), res(404)]) {
      const run = (post: Reply[], get: Reply[]) => {
        _resetMessageFlowsForTest();
        return harness({ release: released, post, get });
      };
      // Found: delivered.
      const blobs = files === null ? [] : files.blobIds;
      const h = run([answer], [res(200, [filed("01MSG1", CID1, blobs)])]);
      assert.equal((await sendFiles(h, { files })).messageId, "01MSG1");
      assert.deepEqual(work(h), [1, 1]);
      assert.equal(h.store.size, 0);

      // Absent, or the refetch fails: unknown, with the stored bytes kept.
      for (const get of [[res(200, [])], ["transport" as const]]) {
        const h2 = run([answer], get);
        await assert.rejects(sendFiles(h2, { files }), { source: "transport" });
        assert.deepEqual(work(h2), [1, 1]);
        assert.equal(JSON.parse(h2.store.get(STORE_KEY)!).nonce, CID1);
        assert.deepEqual(h2.releases, []);

        // The user's retry re-sends those bytes.
        const stored = h2.store.get(STORE_KEY)!;
        const h3 = run([res(200, filed("01MSG1", CID1, blobs))], []);
        h3.store.set(STORE_KEY, stored);
        assert.equal((await sendFiles(h3, { files })).messageId, "01MSG1");
        assert.deepEqual(work(h3), [0, 1]);
        assert.deepEqual(bodies(h3)[0], bodies(h2)[0]);
      }
    }
  }
});

test("L1: a retry answered untyped again stays unresolved; a typed refusal then is maybe_unsent", async () => {
  const h = harness({
    release: released,
    post: [res(413)],
    get: [res(200, [])],
  });
  h.store.set(STORE_KEY, STORED);
  await assert.rejects(sendFiles(h), { source: "transport" });
  assert.equal(h.store.get(STORE_KEY), STORED);
  _resetMessageFlowsForTest();
  const h2 = harness({
    release: released,
    post: [res(403, { type: "NotSeated" })],
    get: [res(200, [])],
  });
  h2.store.set(STORE_KEY, STORED);
  await assert.rejects(sendFiles(h2), { reason: "maybe_unsent" });
  assert.equal(h2.store.size, 0);
  assert.deepEqual([...h.releases, ...h2.releases], []);
});

test("control: after a lost answer every refusal is confirmed only: no release, no upload, no repost", async () => {
  for (const refusal of [
    BLOB_INVALID,
    DUPLICATE,
    RESECURING,
    res(429, { type: "InSlowmode", retry_after: 5 }),
    res(403, { type: "MissingPermission", permission: "UploadFiles" }),
  ]) {
    _resetMessageFlowsForTest();
    const h = harness({
      release: released,
      post: ["transport", refusal],
      get: [res(200, [])],
    });
    await assert.rejects(sendFiles(h), { reason: "maybe_unsent" });
    assert.deepEqual(flowOrder(h), [
      "encrypt",
      `POST ${MSG_PATH}`,
      `POST ${MSG_PATH}`,
      `GET ${MSG_PATH}`,
    ]);

    // From a stored entry too (its earlier answers are unknown).
    _resetMessageFlowsForTest();
    const h2 = harness({
      release: released,
      post: [refusal],
      get: [res(200, [filed("01MSG1", CID1)])],
    });
    h2.store.set(STORE_KEY, STORED);
    assert.equal((await sendFiles(h2)).messageId, "01MSG1");
    assert.deepEqual(flowOrder(h2), [`POST ${MSG_PATH}`, `GET ${MSG_PATH}`]);
  }
  // The retry under the new cid loses its answer: the same rule.
  _resetMessageFlowsForTest();
  const h3 = harness({
    release: released,
    post: [BLOB_INVALID, "transport", BLOB_INVALID],
    get: [res(200, [])],
  });
  await assert.rejects(sendFiles(h3), { reason: "maybe_unsent" });
  assert.deepEqual(work(h3), [2, 3]);
  assert.deepEqual(h3.releases, [CID1]);
});

test("control: a row with this send's nonce and another blob list is never adopted", async () => {
  const swapped = filed("01MSG1", CID1, [...FILES.blobIds].reverse());
  const h = harness({
    post: [res(200, swapped), DUPLICATE],
    get: [res(200, [swapped, filed("01M", CID1, [])])],
  });
  await assert.rejects(sendFiles(h), { reason: "maybe_unsent" });
  assert.deepEqual(h.encrypts.length, 1);
  const h2 = harness({
    post: [res(200, swapped), DUPLICATE],
    get: [res(200, [filed("01MSG1", CID1)])],
  });
  assert.equal((await sendFiles(h2)).messageId, "01MSG1");
});

test("S3: a 429 on the first answer keeps the bytes and the blob ids, and its delay", async () => {
  const h = harness({
    post: [res(429, { retry_after: 700 }, 700), res(200, filed("01M", CID1))],
  });
  await sendFiles(h);
  assert.deepEqual(h.sleeps, [700]);
  assert.deepEqual(bodies(h)[0], bodies(h)[1]);
  assert.deepEqual(work(h), [1, 2]);
});

// ---------------------------------------------------------------------------
// F1-FR: 429, the partial re-upload, abort
// ---------------------------------------------------------------------------

const HOUR_MS = 3_600_000;
const SLOWMODE_1H = res(429, { type: "InSlowmode", retry_after: 3600 });
const CID3 = "01JA0000000000000000002MSG";
const STOPPED = { source: "client", reason: "send_stopped" };

/** A clock the sleeps move. */
function withClock(h: H): { now: number } {
  const clock = { now: 1_000_000 };
  h.port.now = () => clock.now;
  const sleep = h.port.sleep;
  h.port.sleep = async (ms, signal) => {
    await sleep(ms, signal);
    clock.now += ms;
  };
  return clock;
}

test("control: L3a: a 429 longer than 15 min is refused with its wait; nothing is posted before it is over, by any send of the channel", async () => {
  for (const files of [FILES, null]) {
    _resetMessageFlowsForTest();
    const blobs = files === null ? [] : files.blobIds;
    const h = harness({
      release: released,
      cids: [CID1, CID2, CID3],
      post: [SLOWMODE_1H, res(200, filed("01MSG2", CID2, blobs))],
    });
    const clock = withClock(h);
    await assert.rejects(sendFiles(h, { files }), {
      source: "server",
      status: 429,
      type: "InSlowmode",
      body: { type: "InSlowmode", retry_after: 3600 },
    });
    assert.deepEqual(h.sleeps, []);
    assert.deepEqual(h.releases, files === null ? [] : [CID1]);
    assert.equal(h.store.size, 0, "known not stored");

    // The user's own retry: refused before the encrypt, with what is left.
    clock.now += HOUR_MS / 2;
    await assert.rejects(sendFiles(h, { files, key: "K2" }), {
      status: 429,
      type: "InSlowmode",
      body: { type: "InSlowmode", retry_after: 1800 },
    });
    assert.deepEqual(work(h), [1, 1]);

    // 10 min left: waited for, then posted.
    clock.now += 20 * 60_000;
    await sendFiles(h, { files, key: "K2" });
    assert.deepEqual(h.sleeps, [10 * 60_000]);
    assert.deepEqual(work(h), [2, 2]);
  }
});

test("L3a: the limiter's own 429 (no type, ms) is refused the same way; its body keeps its unit", async () => {
  const wait = RETRY_AFTER_MAX_MS + 1;
  for (const answer of [
    res(429, { retry_after: wait }),
    res(429, null, wait),
    res(429, { type: "SomethingNew" }, wait),
  ]) {
    _resetMessageFlowsForTest();
    const h = harness({ release: released, post: [answer] });
    await assert.rejects(sendFiles(h), (e: TextFlowFailure) => {
      assert.deepEqual(e, {
        source: "server",
        status: 429,
        type: null,
        body: { retry_after: wait },
      });
      return true;
    });
    assert.deepEqual(h.releases, [CID1]);
    assert.deepEqual(work(h), [1, 1]);
  }
});

test("L3a: a wait another send was told holds this one's next post: kept when its outcome is unknown, refused when known not stored", async () => {
  // Unknown outcome, then another send's slowmode: not re-sent, kept.
  const h = harness({ release: released, post: ["transport", SLOWMODE_1H] });
  withClock(h);
  const sleep = h.port.sleep;
  h.port.sleep = async (ms, signal) => {
    await sleep(ms, signal);
    h.port.sleep = sleep;
    await assert.rejects(sendFiles(h, { files: null, key: "K2" }), {
      status: 429,
    });
  };
  await assert.rejects(sendFiles(h), { source: "transport" });
  assert.equal(posts(h).length, 2, "one each");
  assert.equal(h.store.get(STORE_KEY), STORED);
  assert.deepEqual(h.releases, []);
  // Its retry under the same hold: not posted, kept.
  await assert.rejects(sendFiles(h), { source: "transport" });
  assert.equal(posts(h).length, 2);
  assert.equal(h.store.get(STORE_KEY), STORED);

  // Waiting out its own short 429 meanwhile: refused, released.
  _resetMessageFlowsForTest();
  const h2 = harness({
    release: released,
    post: [res(429, { retry_after: 700 }), SLOWMODE_1H],
  });
  withClock(h2);
  const sleep2 = h2.port.sleep;
  h2.port.sleep = async (ms, signal) => {
    h2.port.sleep = sleep2;
    await sleep2(ms, signal);
    await assert.rejects(sendFiles(h2, { files: null, key: "K2" }), {
      status: 429,
    });
  };
  await assert.rejects(sendFiles(h2), { status: 429, type: "InSlowmode" });
  assert.equal(posts(h2).length, 2);
  assert.deepEqual(h2.releases, [CID1]);
  assert.equal(h2.store.size, 0);
});

test("L3a: another channel is not held", async () => {
  const h = harness({ post: [SLOWMODE_1H, "transport"] });
  await assert.rejects(send(h), { status: 429 });
  const other = "01CHANNEL0000000000000000B";
  await assert.rejects(
    encryptAndSend(h.ops, h.port, other, "x", [], false, "K2"),
    { source: "transport" },
  );
  assert.ok(posts(h).length > 1);
});

/** A bridge with a tracker: `reupload` takes the ids one by one, in order. */
function tracked(h: H, uploads: Record<string, unknown>) {
  const ids = new Map<string, string | null>(
    FILES.localIds.map((id, i) => [id, FILES.blobIds[i]]),
  );
  const signals: (AbortSignal | undefined)[] = [];
  const bridge = h.port.attachments!;
  bridge.blobIds = (ch, locals) => {
    assert.equal(ch, CH);
    const out = locals.map((id) => ids.get(id) ?? null);
    return out.some((b) => b === null) ? null : (out as string[]);
  };
  bridge.reupload = async (
    _ch: string,
    locals: readonly string[],
    signal?: AbortSignal,
  ) => {
    signals.push(signal);
    const out: string[] = [];
    for (const id of locals) {
      ids.set(id, null);
      h.events.push(`upload ${id}`);
      const next = uploads[id];
      if (typeof next !== "string") throw next;
      ids.set(id, next);
      out.push(next);
    }
    return out;
  };
  return { ids, signals };
}

const STORAGE_FULL = {
  source: "server",
  status: 409,
  type: "ProtectedStorageFull",
  body: { type: "ProtectedStorageFull", used: 1, allowance: 1 },
};

test("control: M1: a re-upload refused mid-way says which files are uploaded and which only known; they are sent without a second encrypt", async () => {
  const unknown = { source: "client", reason: "files_unknown" };
  const cases: {
    uploads: Record<string, unknown>;
    failure: Record<string, unknown>;
    left: Record<string, string[]>;
  }[] = [
    {
      uploads: { L2: NEW_BLOBS[0], L1: { flow: STORAGE_FULL } },
      failure: STORAGE_FULL,
      left: { uploaded: ["L2"], uploadAgain: ["L1"], prepareAgain: [] },
    },
    {
      // The first is refused: the second still has its OLD blob id.
      uploads: { L2: { flow: STORAGE_FULL }, L1: NEW_BLOBS[1] },
      failure: STORAGE_FULL,
      left: { uploaded: [], uploadAgain: ["L2", "L1"], prepareAgain: [] },
    },
    {
      uploads: { L2: NEW_BLOBS[0], L1: { flow: { source: "transport" } } },
      failure: FILES_REFUSED,
      left: { uploaded: ["L2"], uploadAgain: ["L1"], prepareAgain: [] },
    },
    {
      uploads: { L2: NEW_BLOBS[0], L1: { ...unknown, localIds: ["L1"] } },
      failure: unknown,
      left: { uploaded: ["L2"], uploadAgain: [], prepareAgain: ["L1"] },
    },
    {
      // The bridge names none: a file with a blob id is known all the same.
      uploads: { L2: unknown },
      failure: unknown,
      left: { uploaded: [], uploadAgain: ["L1"], prepareAgain: ["L2"] },
    },
    {
      uploads: {
        L2: NEW_BLOBS[0],
        L1: { source: "client", reason: "files_not_uploaded" },
      },
      failure: FILES_REFUSED,
      left: { uploaded: ["L2"], uploadAgain: ["L1"], prepareAgain: [] },
    },
  ];
  for (const c of cases) {
    _resetMessageFlowsForTest();
    const h = harness({ release: released, post: [BLOB_INVALID] });
    const { ids } = tracked(h, c.uploads);
    const error = await sendFiles(h).then(
      () => assert.fail("sent"),
      (e: unknown) => e as Record<string, unknown>,
    );
    const { files: left, ...failure } = error;
    assert.deepEqual(left, c.left);
    assert.deepEqual(filesLeftOf(error), c.left);
    for (const [k, v] of Object.entries(c.failure)) {
      assert.deepEqual(failure[k], v);
    }
    assert.deepEqual(work(h), [1, 1]);
    assert.deepEqual(h.releases, [CID1]);
    assert.equal(h.store.size, 0);

    // What the Draft does with it: upload what is to be uploaded, send.
    if (c.left.prepareAgain.length > 0) continue;
    for (const id of c.left.uploadAgain) {
      ids.set(id, NEW_BLOBS[FILES.localIds.indexOf(id)]);
    }
    const blobIds = h.port.attachments!.blobIds(CH, FILES.localIds)!;
    assert.deepEqual(blobIds, NEW_BLOBS);
    const h2 = harness({
      cids: [CID2],
      post: [res(200, filed("01MSG2", CID2, NEW_BLOBS))],
    });
    const files = { localIds: FILES.localIds, blobIds };
    await sendFiles(h2, { files, key: "K2" });
    assert.deepEqual(h2.encrypts[0].attachments, FILES.localIds);
  }
});

test("M1: filesLeftOf reads a ProtectedSendError too and nothing malformed; a failure without files is null", () => {
  const files = { uploaded: ["a"], uploadAgain: [], prepareAgain: ["b"] };
  const failure = { ...STORAGE_FULL, files };
  assert.deepEqual(filesLeftOf(failure), files);
  const error = Object.assign(new Error("ProtectedSendError"), { failure });
  assert.deepEqual(filesLeftOf(error), files);
  for (const bad of [
    null,
    "x",
    STORAGE_FULL,
    { files: null },
    { files: { uploaded: [], uploadAgain: [] } },
    { files: { uploaded: [1], uploadAgain: [], prepareAgain: [] } },
  ]) {
    assert.equal(filesLeftOf(bad), null);
  }
});

/** Runs `then` once the `nth` event of `h` starting with `name` is there. */
function atEvent(h: H, name: string, then: () => void, nth = 1) {
  const push = h.events.push.bind(h.events);
  let seen = 0;
  h.events.push = (...items: string[]) => {
    const n = push(...items);
    for (const e of items) if (e.startsWith(name) && ++seen === nth) then();
    return n;
  };
}

test("control: L4: an abort before the first post: nothing posted, nothing kept, at every step", async () => {
  // Before the call.
  const h = harness({ post: [res(200, row("01MSG1", CID1))] });
  await assert.rejects(sendFiles(h, { signal: AbortSignal.abort() }), STOPPED);
  assert.deepEqual(h.events, []);

  // While encrypting, also when the encrypt then fails.
  for (const encrypt of [
    undefined,
    () => {
      throw { type: "not_seated" };
    },
  ]) {
    _resetMessageFlowsForTest();
    const c = new AbortController();
    const h2 = harness({ encrypt, post: [res(200, row("01MSG1", CID1))] });
    atEvent(h2, "encrypt", () => c.abort());
    await assert.rejects(sendFiles(h2, { signal: c.signal }), STOPPED);
    assert.deepEqual(work(h2), [1, 0]);
    assert.equal(h2.store.size, 0);
    assert.ok(!h2.events.includes("store"));
  }
  // Before the encrypt is asked a second time.
  _resetMessageFlowsForTest();
  const c3 = new AbortController();
  const h3 = harness({ updateRequired: true, post: [res(200)] });
  atEvent(h3, "ensureJoined", () => c3.abort());
  await assert.rejects(sendFiles(h3, { signal: c3.signal }), STOPPED);
  assert.deepEqual(work(h3), [1, 0]);

  // Waiting for a 429 another send was told, before the first post.
  _resetMessageFlowsForTest();
  const c4 = new AbortController();
  const h4 = harness({
    release: released,
    cids: [CID2, CID1],
    post: [res(429, { retry_after: 700 })],
  });
  await assert.rejects(sendFiles(h4, { files: null, key: "K2" }), {
    source: "transport",
  });
  const before = posts(h4).length;
  h4.port.sleep = async () => {
    assert.ok(h4.store.get(STORE_KEY), "stored before the post");
    c4.abort();
    throw new Error("aborted");
  };
  await assert.rejects(sendFiles(h4, { signal: c4.signal }), STOPPED);
  assert.equal(posts(h4).length, before);
  assert.equal(h4.store.get(STORE_KEY), undefined);
  assert.deepEqual(h4.releases, []);
});

test("control: L4: an abort while a post runs is judged by its answer: delivered, nothing stored, or confirmed only", async () => {
  const run = (post: Reply[], get: Reply[], stored = false) => {
    _resetMessageFlowsForTest();
    const c = new AbortController();
    const h = harness({ release: released, post, get });
    if (stored) h.store.set(STORE_KEY, STORED);
    atEvent(h, "POST", () => c.abort());
    return { h, sent: sendFiles(h, { signal: c.signal }) };
  };
  // Delivered: too late.
  const ok = run([res(200, filed("01MSG1", CID1))], []);
  assert.equal((await ok.sent).messageId, "01MSG1");
  assert.equal(ok.h.store.size, 0);

  // Nothing stored: stopped, no release, no retry, no entry.
  for (const answer of [
    res(403, { type: "MissingPermission", permission: "UploadFiles" }),
    BLOB_INVALID,
    RESECURING,
    res(429, { retry_after: 700 }),
    SLOWMODE_1H,
  ]) {
    const { h, sent } = run([answer, res(200, filed("01M", CID1))], []);
    await assert.rejects(sent, STOPPED);
    assert.deepEqual(flowOrder(h), ["encrypt", `POST ${MSG_PATH}`]);
    assert.equal(h.store.size, 0);
  }

  // Unknown: no re-send, the normal confirm.
  for (const stored of [false, true]) {
    for (const answer of [
      "transport" as const,
      res(502),
      res(200, "garbage"),
      DUPLICATE,
      res(413),
    ]) {
      const found = run([answer], [res(200, [filed("01MSG1", CID1)])], stored);
      assert.equal((await found.sent).messageId, "01MSG1");
      assert.deepEqual(work(found.h), [stored ? 0 : 1, 1]);
      assert.equal(found.h.store.size, 0);

      const absent = run([answer], [res(200, [])], stored);
      const untyped = typeof answer === "object" && answer.status === 413;
      await assert.rejects(
        absent.sent,
        untyped ? { source: "transport" } : { reason: "maybe_unsent" },
      );
      assert.equal(absent.h.store.size, untyped ? 1 : 0);

      const failed = run([answer], ["transport"], stored);
      await assert.rejects(failed.sent, { source: "transport" });
      assert.equal(failed.h.store.get(STORE_KEY), STORED);
      for (const { h } of [found, absent, failed]) {
        assert.equal(posts(h).length, 1, "never posted again");
        assert.deepEqual(h.releases, []);
      }
    }
  }
});

test("L4: an abort answered not_member still tells the manager", async () => {
  const told: string[] = [];
  const c = new AbortController();
  const h = harness({
    post: [
      res(409, { type: "ProtectedChannelResecuring", reason: "not_member" }),
    ],
  });
  Object.assign(h.ops, { sendNotMember: (ch: string) => told.push(ch) });
  atEvent(h, "POST", () => c.abort());
  await assert.rejects(sendFiles(h, { signal: c.signal }), STOPPED);
  assert.deepEqual(told, [CH]);
});

test("L4: an abort while waiting to re-send: stopped after a 429, confirmed after a lost answer", async () => {
  for (const first of [res(429, { retry_after: 700 }), "transport" as const]) {
    _resetMessageFlowsForTest();
    const c = new AbortController();
    const h = harness({
      release: released,
      post: [first, res(200, filed("01MSG1", CID1))],
      get: [res(200, [filed("01MSG1", CID1)])],
    });
    let signalled = false;
    h.port.sleep = async (_ms, signal) => {
      signalled = signal === c.signal;
      c.abort();
      throw new Error("aborted");
    };
    const sent = sendFiles(h, { signal: c.signal });
    if (first === "transport") {
      assert.equal((await sent).messageId, "01MSG1");
    } else {
      await assert.rejects(sent, STOPPED);
    }
    assert.ok(signalled, "the wait ends with the abort");
    assert.equal(posts(h).length, 1);
    assert.equal(h.store.size, 0);
    assert.deepEqual(h.releases, []);
  }
});

test("L4: a wait that ends because the manager is gone is not an abort: the entry stays", async () => {
  const c = new AbortController();
  const h = harness({ post: ["transport"] });
  h.port.sleep = async () => {
    throw new Error("disposed");
  };
  await assert.rejects(sendFiles(h, { signal: c.signal }), {
    source: "transport",
  });
  assert.equal(h.store.get(STORE_KEY), STORED);
  assert.equal(posts(h).length, 1);
});

test("L4: a stored send aborted before its re-send is too late: confirmed, never posted", async () => {
  const run = (get: Reply[]) => {
    _resetMessageFlowsForTest();
    const h = harness({ release: released, get });
    h.store.set(STORE_KEY, STORED);
    return { h, sent: sendFiles(h, { signal: AbortSignal.abort() }) };
  };
  const found = run([res(200, [filed("01MSG1", CID1)])]);
  assert.equal((await found.sent).messageId, "01MSG1");
  assert.equal(found.h.store.size, 0);
  const absent = run([res(200, [])]);
  await assert.rejects(absent.sent, { reason: "maybe_unsent" });
  assert.equal(absent.h.store.size, 0);
  const failed = run(["transport"]);
  await assert.rejects(failed.sent, { source: "transport" });
  assert.equal(failed.h.store.get(STORE_KEY), STORED);
  for (const { h } of [found, absent, failed]) {
    assert.deepEqual(work(h), [0, 0]);
  }
});

test("L4: an abort while confirming changes nothing: the confirm runs on, its waits included", async () => {
  const c = new AbortController();
  const h = harness({
    post: [DUPLICATE],
    get: [res(503), res(200, [filed("01MSG1", CID1)])],
  });
  atEvent(h, "GET", () => c.abort());
  h.port.sleep = async (ms, signal) => {
    assert.equal(signal.aborted, false);
    h.sleeps.push(ms);
  };
  const out = await sendFiles(h, { signal: c.signal });
  assert.equal(out.messageId, "01MSG1");
  assert.equal(h.sleeps.length, 1);
  assert.equal(posts(h).length, 1);
});

test("control: L4: an abort during files_retry stops it at every step: no later encrypt or post, no entry", async () => {
  const E = "encrypt";
  const P = `POST ${MSG_PATH}`;
  const R = `release ${CID1}`;
  const phases: [string, number, string[]][] = [
    [R, 1, [E, P, R]],
    ["upload L2", 1, [E, P, R, "upload L2", "upload L1"]],
    ["upload L1", 1, [E, P, R, "upload L2", "upload L1"]],
    [E, 2, [E, P, R, "upload L2", "upload L1", E]],
  ];
  for (const [name, nth, order] of phases) {
    _resetMessageFlowsForTest();
    const c = new AbortController();
    const h = harness({
      release: released,
      post: [BLOB_INVALID, res(200, filed("01MSG2", CID2, NEW_BLOBS))],
    });
    const { signals } = tracked(h, { L2: NEW_BLOBS[0], L1: NEW_BLOBS[1] });
    atEvent(h, name, () => c.abort(), nth);
    await assert.rejects(sendFiles(h, { signal: c.signal }), STOPPED);
    assert.deepEqual(flowOrder(h), order, name);
    assert.equal(h.store.size, 0);
    // The bridge gets the signal, so it can stop between two files.
    for (const s of signals) assert.equal(s, c.signal);
  }
  // The upload is refused after the abort (the bridge heard it).
  _resetMessageFlowsForTest();
  const c = new AbortController();
  const h = harness({ release: released, post: [BLOB_INVALID] });
  tracked(h, { L2: { flow: STORAGE_FULL } });
  atEvent(h, "upload L2", () => c.abort());
  await assert.rejects(sendFiles(h, { signal: c.signal }), STOPPED);
  assert.deepEqual(work(h), [1, 1]);

  // Once the new envelope is posted it is judged as any post.
  _resetMessageFlowsForTest();
  const c2 = new AbortController();
  const h2 = harness({
    release: released,
    post: [BLOB_INVALID, "transport"],
    get: [res(200, [filed("01MSG2", CID2, NEW_BLOBS)])],
  });
  atEvent(h2, "POST", () => c2.abort(), 2);
  const out = await sendFiles(h2, { signal: c2.signal });
  assert.equal(out.messageId, "01MSG2");
  assert.deepEqual(work(h2), [2, 2]);

  // Bound natively: delivered after all, so the abort is too late.
  _resetMessageFlowsForTest();
  const c3 = new AbortController();
  const h3 = harness({
    release: () => {
      c3.abort();
      bound();
    },
    post: [BLOB_INVALID],
    get: [res(200, [filed("01MSG1", CID1)])],
  });
  const late = await sendFiles(h3, { signal: c3.signal });
  assert.equal(late.messageId, "01MSG1");
  assert.deepEqual(work(h3), [1, 1]);
});

test("L4: an abort during the Resecuring retry stops it: no refresh, encrypt or post after it", async () => {
  const E = "encrypt";
  const P = `POST ${MSG_PATH}`;
  const R = `release ${CID1}`;
  const F = "refresh resecuring";
  const phases: [string, number, string[]][] = [
    [R, 1, [E, P, R]],
    [F, 1, [E, P, R, F]],
    [E, 2, [E, P, R, F, E]],
  ];
  for (const [name, nth, order] of phases) {
    _resetMessageFlowsForTest();
    const c = new AbortController();
    const h = harness({
      release: released,
      post: [RESECURING, res(200, filed("01MSG2", CID2))],
    });
    atEvent(h, name, () => c.abort(), nth);
    await assert.rejects(sendFiles(h, { signal: c.signal }), STOPPED);
    assert.deepEqual(flowOrder(h), order, name);
    assert.equal(h.store.size, 0);
  }
});

// ---------------------------------------------------------------------------
// S3: file states
// ---------------------------------------------------------------------------

const meta = (idx: number, state: string, fail_reason?: string): FileMeta => ({
  idx,
  name: `f${idx}.png`,
  mime: "image/png",
  size: 10 + idx,
  state,
  ...(fail_reason !== undefined && { fail_reason }),
});
const M = "01MSG1";
const LIST = ["01JB000000000000000000000A"];

test("S3 states: a decrypt sets every file, a fetch replaces one; readers are told; unknown slots are ignored", () => {
  const st = new ProtectedFileStates();
  let told = 0;
  let other = 0;
  const stop = st.subscribe(CH, M, () => told++);
  st.subscribe(CH, "01OTHER", () => other++);
  st.fetched(CH, M, meta(0, "ready"));
  assert.equal(st.get(CH, M, 0), undefined, "no decrypt reported it");
  const two = [meta(0, "pending"), meta(1, "pending")];
  st.decrypted(CH, M, two, LIST, st.mark());
  assert.equal(told, 1);
  st.fetched(CH, M, { ...meta(1, "ready"), name: "evil", size: 1 });
  assert.deepEqual(
    st.get(CH, M, 1),
    meta(1, "ready"),
    "only the state is taken",
  );
  assert.deepEqual(st.get(CH, M, 0), meta(0, "pending"));
  assert.equal(told, 2);
  st.fetched(CH, M, meta(7, "ready"));
  st.fetched(CH, M, { ...meta(0, "ready"), state: 1 } as never);
  st.fetched("01C", M, meta(0, "ready"));
  assert.equal(st.get(CH, M, 0)?.state, "pending");
  st.fetched(CH, M, meta(0, "failed", "unavailable"));
  assert.deepEqual(st.get(CH, M, 0), meta(0, "failed", "unavailable"));
  st.fetched(CH, M, meta(0, "pending"));
  assert.deepEqual(st.get(CH, M, 0), meta(0, "pending"), "no stale reason");
  assert.equal(told, 4);
  stop();
  st.fetched(CH, M, meta(0, "ready"));
  assert.deepEqual([told, other], [4, 0]);
});

test("S3 states: a decrypt asked before a fetch ended never undoes it; a later one is the truth", () => {
  const st = new ProtectedFileStates();
  st.decrypted(CH, M, [meta(0, "pending")], LIST, st.mark());
  const early = st.mark();
  st.fetched(CH, M, meta(0, "ready"));
  assert.deepEqual(st.decrypted(CH, M, [meta(0, "pending")], LIST, early), [
    meta(0, "ready"),
  ]);
  // Evicted since: the same list, asked later.
  st.decrypted(CH, M, [meta(0, "pending")], LIST, st.mark());
  assert.equal(st.get(CH, M, 0)?.state, "pending");
});

test("control: a decrypt with another blob list never downgrades a ready file or duplicates one", () => {
  const st = new ProtectedFileStates();
  const held = [meta(0, "ready"), meta(1, "pending")];
  const gone = [meta(0, "failed", "unavailable"), meta(1, "pending")];
  st.decrypted(CH, M, held, LIST, st.mark());
  assert.deepEqual(st.decrypted(CH, M, gone, [], st.mark()), held);
  st.decrypted(CH, M, gone, [], st.mark());
  assert.equal(st.get(CH, M, 0)?.state, "ready");
  // The same list is the truth, also when it says unavailable.
  st.decrypted(CH, M, gone, LIST, st.mark());
  assert.deepEqual(st.get(CH, M, 0), gone[0]);
  // Another file in the slot, or any other failure, is never hidden.
  for (const f of [
    meta(0, "failed", "conflict"),
    { ...meta(0, "failed", "unavailable"), name: "other.png" },
    meta(0, "pending"),
  ]) {
    st.decrypted(CH, M, [meta(0, "ready")], LIST, st.mark());
    st.decrypted(CH, M, [f], [], st.mark());
    assert.deepEqual(st.get(CH, M, 0), f);
  }
  assert.equal(st.get(CH, M, 1), undefined, "a file not reported is gone");
});

test("S3 states: forget, clear and recheck", () => {
  const st = new ProtectedFileStates();
  st.decrypted(CH, M, [meta(0, "ready")], LIST, st.mark());
  st.decrypted(CH, "01MSG2", [meta(0, "ready")], LIST, st.mark());
  st.forget(M);
  assert.equal(st.get(CH, M, 0), undefined);
  assert.equal(st.get(CH, "01MSG2", 0)?.state, "ready");
  st.clear();
  assert.equal(st.get(CH, "01MSG2", 0), undefined);
  const asked: string[] = [];
  st.recheck(CH, M); // nobody bound
  const first = st.bindRecheck((c, m) => asked.push(`a ${c} ${m}`));
  const second = st.bindRecheck((c, m) => asked.push(`b ${c} ${m}`));
  first(); // an earlier manager going away keeps the newer one bound
  st.recheck(CH, M);
  second();
  st.recheck(CH, M);
  assert.deepEqual(asked, [`b ${CH} ${M}`]);
});

test("S3 states: an ok view remembers when its decrypt was asked; withFiles swaps the list and the count", async () => {
  const before = protectedFileStates.mark();
  const h = harness({
    decrypt: () => {
      protectedFileStates.mark(); // anything that happens meanwhile
      return decrypted({ files: [inState(0, "pending")] });
    },
  });
  const v = await decryptRow(h.ops, h.port, prow(), true);
  assert.equal(viewAskedAt(v), before + 1);
  assert.equal(viewAskedAt({ status: "pending" }), Infinity);
  if (v.status !== "ok") return assert.fail("not ok");
  assert.deepEqual(withFiles(v, [fileMeta(0) as never]), {
    ...OK_VIEW,
    filesUnsupported: 1,
    files: [fileMeta(0)],
  });
  assert.deepEqual(withFiles(v, []), { ...OK_VIEW, filesUnsupported: 0 });
  const plain = { status: "plain" } as const;
  assert.equal(withFiles(plain, [meta(0, "ready")]), plain);
});

test("an unchecked date is a caption on the plain row, asked again when it changes, and turns no row red", async () => {
  const unchecked = nativeState({ boundary_unchecked: true });
  const v = await plainView({ state: unchecked });
  assert.deepEqual(v, { status: "plain", dateUnchecked: true });
  assert.deepEqual(await plainView({ state: unchecked }, ABOVE), RED);
  const h = harness({});
  const on = plainRowInput(s4(h, { state: unchecked }).ops, CH, BELOW);
  const off = plainRowInput(s4(h).ops, CH, BELOW);
  const plain = { status: "plain" } as const;
  assert.equal(redecide(v, on), false);
  assert.equal(redecide(v, off), true, "the date was checked since");
  assert.equal(redecide(plain, on), true);
  assert.equal(redecide(plain, off), false);
});

// Control: ask once per send, before the pause; or take a refused POST for a
// lost one: each fails.
test("the manager is asked before every POST and after the last wait; a refusal changes nothing of what is known", async () => {
  const refusal = { source: "client", reason: "signer_removed" };
  const h = harness({
    post: [res(429, { type: "InSlowmode", retry_after: 5 }), "transport"],
    release: released,
  });
  let asked = 0;
  Object.assign(h.ops, {
    postRefusal: async () => {
      h.events.push("ask");
      return ++asked > 2 ? refusal : null;
    },
  });
  const sleep = h.port.sleep;
  h.port.sleep = async (ms, signal) => {
    h.events.push("wait");
    await sleep(ms, signal);
  };
  // 429 (not stored), lost, refused: it may have been delivered
  await assert.rejects(sendFiles(h), { ...refusal, inDoubt: true });
  const post = `POST /channels/${CH}/messages`;
  assert.deepEqual(
    h.events.filter((e) => ["ask", "wait", post].includes(e)),
    ["ask", post, "wait", "ask", post, "wait", "ask"],
  );
  assert.ok(h.store.has(STORE_KEY));
  assert.deepEqual(h.releases, []);

  // Refused with nothing posted, or only refusals before it
  for (const at of [1, 2]) {
    _resetMessageFlowsForTest();
    const n = harness({
      post: [res(429, { type: "InSlowmode", retry_after: 5 })],
      release: released,
    });
    let count = 0;
    Object.assign(n.ops, {
      postRefusal: async () => (++count >= at ? refusal : null),
    });
    await assert.rejects(sendFiles(n), (e) => {
      assert.deepEqual(e, refusal);
      return true;
    });
    assert.equal(posts(n).length, at - 1);
    assert.equal(n.store.size, 0);
    assert.deepEqual(n.releases, [CID1]);
  }
});

// Control: keep the answer over the wait, and this fails.
test("another message's 429 comes while the manager is asked: asked again after that wait", async () => {
  const h = harness({ post: [res(200, null)], cids: [CID1, CID2] });
  let answerFirst: () => void = () => undefined;
  const first = new Promise<void>((r) => (answerFirst = r));
  const sent: string[] = [];
  h.port.api = async (_method, _path, body) => {
    const { nonce } = body as { nonce: string };
    sent.push(nonce);
    if (sent.length > 1) return res(201, row("01MSG", nonce));
    await first;
    return res(429, { type: "InSlowmode", retry_after: 5 });
  };
  let asked = 0;
  Object.assign(h.ops, {
    postRefusal: async () => {
      if (++asked === 2) {
        answerFirst();
        await new Promise((r) => setTimeout(r, 0));
      }
      return null;
    },
  });
  const a = encryptAndSend(h.ops, h.port, CH, "a", [], false, "A");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(sent, [CID1]);
  await encryptAndSend(h.ops, h.port, CH, "b", [], false, "B");
  await a;
  assert.deepEqual([...sent].sort(), [CID1, CID1, CID2].sort());
  assert.equal(asked, 4, "twice for each");
});

// Control: look at the signal only before the question, and this fails.
test("stopped while the manager is asked: not posted", async () => {
  const h = harness({ post: ["transport"], release: released });
  const stop = new AbortController();
  Object.assign(h.ops, {
    postRefusal: async () => {
      stop.abort();
      return null;
    },
  });
  await assert.rejects(sendFiles(h, { signal: stop.signal }), {
    reason: "send_stopped",
  });
  assert.equal(posts(h).length, 0);
  assert.equal(h.store.size, 0);
});
