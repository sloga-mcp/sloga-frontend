// Spec for the large-file queue (`chunkedQueue.ts`). Run from packages/client:
//   node --conditions=browser --test components/client/e2eeChunkedQueue.test.ts
// `E2EE_CHUNKED_QUEUE_TS` points it at another copy of the module (the
// known-bad controls). The port is a fake whose every call waits for the
// test to answer it, so ordering is observable.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type * as Module from "./chunkedQueue.ts";
import type {
  BudgetStorage,
  ChunkedRow,
  ChunkedTarget,
  ChunkedView,
} from "./chunkedQueue.ts";

const m = (await import(
  process.env.E2EE_CHUNKED_QUEUE_TS
    ? pathToFileURL(process.env.E2EE_CHUNKED_QUEUE_TS).href
    : "./chunkedQueue.ts"
)) as typeof Module;

const DESKTOP_MAX = 2_000_000_000;
const MOBILE_MAX = 500_000_000;
const MB = 1_000_000;

type Call = {
  fn: string;
  args: unknown[];
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
};

const flush = () => new Promise<void>((r) => setImmediate(r));

function harness(
  opts: {
    confirmMax?: number;
    metered?: () => Promise<unknown>;
    unavailable?: (t: ChunkedTarget) => "no_shell" | "main_window_only" | null;
    fetchAllowed?: (t: ChunkedTarget) => boolean;
  } = {},
) {
  const calls: Call[] = [];
  const make =
    (fn: string) =>
    (...args: unknown[]) =>
      new Promise<unknown>((resolve, reject) =>
        calls.push({ fn, args, resolve, reject }),
      );
  let onProgress: ((p: unknown) => void) | null = null;
  let unlistened = 0;
  let meteredAsks = 0;
  const port = {
    fetchDm: make("fetchDm"),
    fetchChannel: make("fetchChannel"),
    channelLocalId: make("channelLocalId"),
    cancel: make("cancel"),
    ackFlush: make("ackFlush"),
    saveDm: make("saveDm"),
    saveChannel: make("saveChannel"),
    metered: () => {
      meteredAsks++;
      return (opts.metered ?? (async () => false))();
    },
    listen: async (cb: (p: unknown) => void) => {
      onProgress = cb;
      return () => {
        unlistened++;
        onProgress = null;
      };
    },
  };
  const rows = new Map<string, ChunkedRow>();
  const views = new Map<string, ChunkedView>();
  const localIds = new Map<string, string>();
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const clock = { now: Date.UTC(2026, 11, 17, 12) };
  const disk = new Map<string, string>();
  const storage: BudgetStorage = {
    getItem: (k) => disk.get(k) ?? null,
    setItem: (k, v) => void disk.set(k, v),
    removeItem: (k) => void disk.delete(k),
  };
  const q = new m.ChunkedQueue({
    port,
    confirmMax: opts.confirmMax ?? DESKTOP_MAX,
    unavailable: opts.unavailable ?? (() => null),
    row: (t) => rows.get(m.chunkedTargetKey(t)),
    fetchAllowed: opts.fetchAllowed,
    views,
    localIds,
    now: () => clock.now,
    setTimer: (fn, ms) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { live: boolean }).live = false;
    },
    storage: () => storage,
  });
  const take = (fn: string): Call => {
    const i = calls.findIndex((c) => c.fn === fn);
    assert.notEqual(
      i,
      -1,
      `expected a ${fn} call; have [${calls.map((c) => c.fn)}]`,
    );
    return calls.splice(i, 1)[0];
  };
  const fire = () => {
    const live = timers.filter((t) => t.live);
    for (const t of live) {
      t.live = false;
      t.fn();
    }
    return live.map((t) => t.ms);
  };
  return {
    q,
    calls,
    take,
    rows,
    views,
    localIds,
    timers,
    fire,
    clock,
    disk,
    progress: (p: unknown) => onProgress?.(p),
    get listening() {
      return onProgress !== null;
    },
    get unlistened() {
      return unlistened;
    },
    get meteredAsks() {
      return meteredAsks;
    },
  };
}

const dm = (messageId: string, idx = 0): ChunkedTarget => ({
  kind: "dm",
  messageId,
  idx,
});
const ch = (messageId: string, idx = 0): ChunkedTarget => ({
  kind: "channel",
  channelId: "CH1",
  messageId,
  idx,
});

/** A pending DM row for `mid` with local id `L<mid>`. */
function pendingDm(
  h: ReturnType<typeof harness>,
  mid: string,
  state = "pending",
) {
  h.rows.set(m.chunkedTargetKey(dm(mid)), { state, localId: `L${mid}` });
  return dm(mid);
}

function offer(
  h: ReturnType<typeof harness>,
  mid: string,
  size = 100 * MB,
  peer = "P1",
) {
  const target = pendingDm(h, mid);
  h.q.offerAuto({ target, localId: `L${mid}`, size, peer });
  return target;
}

const paused = (reason: string, secs = 0) => ({
  type: "transfer_paused",
  reason,
  retry_after_secs: secs,
});

// ---- Stored row state (a row this page did not download) -------------------

test("a stored row starts from its state: ready, expired, failed, pending", () => {
  const h = harness();
  const cases: [ChunkedRow, ChunkedView][] = [
    [{ state: "ready", localId: "L1" }, { status: "ready" }],
    [
      { state: "expired", localId: "L1" },
      { status: "failed", reason: "gone" },
    ],
    // A DM digest failure is stored with no reason (the second mismatch)
    [
      { state: "failed", localId: "L1" },
      { status: "failed", reason: "digest" },
    ],
    [
      { state: "failed", failReason: null, localId: "L1" },
      { status: "failed", reason: "digest" },
    ],
    [
      { state: "failed", failReason: "digest", localId: "L1" },
      { status: "failed", reason: "digest" },
    ],
    [
      { state: "failed", failReason: "too_large", localId: "L1" },
      { status: "failed", reason: "too_large" },
    ],
    [
      { state: "failed", failReason: "store_io", localId: "L1" },
      { status: "failed", reason: "store_io" },
    ],
    [
      { state: "failed", failReason: "something_new", localId: "L1" },
      { status: "failed", reason: "protocol" },
    ],
    [
      { state: "pending", localId: "L1" },
      { status: "idle", autoSkipped: null },
    ],
  ];
  for (const [row, want] of cases) {
    h.rows.set(m.chunkedTargetKey(dm("M1")), row);
    assert.deepEqual(h.q.view(dm("M1")), want, JSON.stringify(row));
  }
  // Nothing of it is a Download button for an expired or tampered file
  for (const state of ["expired", "failed"]) {
    h.rows.set(m.chunkedTargetKey(dm("M1")), { state, localId: "L1" });
    assert.notEqual(h.q.view(dm("M1")).status, "idle", state);
  }
});

test("a stored channel row: re-fetch limit and unknown reasons are protocol, pending is never automatic", () => {
  const h = harness();
  const key = m.chunkedTargetKey(ch("M1"));
  h.rows.set(key, { state: "failed", failReason: "unavailable" });
  assert.deepEqual(h.q.view(ch("M1")), {
    status: "failed",
    reason: "protocol",
  });
  h.rows.set(key, { state: "failed" });
  assert.deepEqual(h.q.view(ch("M1")), {
    status: "failed",
    reason: "protocol",
  });
  h.rows.set(key, { state: "expired" });
  assert.deepEqual(h.q.view(ch("M1")), { status: "failed", reason: "gone" });
  h.rows.set(key, { state: "pending" });
  assert.deepEqual(h.q.view(ch("M1")), {
    status: "idle",
    autoSkipped: "channel",
  });
  h.rows.set(key, { state: "ready" });
  assert.deepEqual(h.q.view(ch("M1")), { status: "ready" });
});

test("this page's progress wins over the stored row", async () => {
  const h = harness();
  const t = pendingDm(h, "M1");
  h.q.download(t, { confirmed: true });
  assert.deepEqual(h.q.view(t), { status: "queued" });
  h.take("fetchDm").resolve("ready");
  await flush();
  // The meta still says pending; the store says ready
  assert.deepEqual(h.q.view(t), { status: "ready" });
});

// ---- Availability ----------------------------------------------------------

test("no shell, another window: unavailable, and nothing reaches native", async () => {
  for (const why of ["no_shell", "main_window_only"] as const) {
    const h = harness({ unavailable: () => why });
    const t = pendingDm(h, "M1");
    assert.deepEqual(h.q.view(t), { status: "unavailable", why });
    h.q.download(t, { confirmed: true });
    h.q.offerAuto({ target: t, localId: "LM1", size: MB * 100, peer: "P" });
    await assert.rejects(h.q.save(t), { type: "unavailable" });
    await flush();
    assert.equal(h.calls.length, 0, why);
    assert.equal(h.meteredAsks, 0, why);
  }
});

test("bad_base is unavailable; a shell without the command is no_shell", async () => {
  const h = harness();
  const t = pendingDm(h, "M1");
  h.q.download(t, { confirmed: true });
  h.take("fetchDm").reject({ type: "transfer_failed", reason: "bad_base" });
  await flush();
  assert.deepEqual(h.q.view(t), { status: "unavailable", why: "bad_base" });

  const u = pendingDm(h, "M2");
  h.q.download(u, { confirmed: true });
  h.take("fetchDm").reject({ type: "unavailable" });
  await flush();
  assert.deepEqual(h.q.view(u), { status: "unavailable", why: "no_shell" });
});

// ---- A channel's fetch permission (the hold) ---------------------------------

test("a held channel: a press sends nothing, not even the id lookup, and stays idle", async () => {
  const h = harness({ fetchAllowed: (t) => t.kind !== "channel" });
  h.rows.set(m.chunkedTargetKey(ch("C")), { state: "pending" });
  h.q.download(ch("C"), { confirmed: true });
  await flush();
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.q.view(ch("C")), {
    status: "idle",
    autoSkipped: "channel",
  });
  // A direct message is not a channel: the check never holds it
  const a = pendingDm(h, "A");
  h.q.download(a, { confirmed: true });
  await flush();
  assert.equal(h.take("fetchDm").args[0], "LA");
});

test("a hold that began after the press stops the queued job before it starts", async () => {
  let allowed = true;
  const h = harness({ fetchAllowed: (t) => t.kind !== "channel" || allowed });
  const a = pendingDm(h, "A");
  h.localIds.set(m.chunkedTargetKey(ch("C")), "LC");
  h.localIds.set(m.chunkedTargetKey(ch("D")), "LD");
  h.q.download(a, { confirmed: true });
  h.q.download(ch("C"), { confirmed: true });
  await flush();
  assert.deepEqual(h.q.view(ch("C")), { status: "queued" });
  allowed = false;
  h.take("fetchDm").resolve("ready");
  await flush();
  assert.equal(h.calls.length, 0, "never sent, so never a counted fetch");
  assert.deepEqual(h.q.view(ch("C")), { status: "idle", autoSkipped: null });
  // Released: a new press goes through
  allowed = true;
  h.q.download(ch("D"), { confirmed: true });
  await flush();
  assert.deepEqual(h.take("fetchChannel").args, ["CH1", "LD", true]);
});

test("a check that throws counts as a hold", async () => {
  const h = harness({
    fetchAllowed: () => {
      throw new Error("no shield");
    },
  });
  h.localIds.set(m.chunkedTargetKey(ch("C")), "LC");
  h.q.download(ch("C"), { confirmed: true });
  await flush();
  assert.equal(h.calls.length, 0);
});

// ---- Single flight, busy, the ack flush --------------------------------------

test("one job at a time across direct messages and channels", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  const b = pendingDm(h, "B");
  h.localIds.set(m.chunkedTargetKey(ch("C")), "LC");
  h.q.download(a, { confirmed: true });
  h.q.download(b, { confirmed: true });
  h.q.download(ch("C"), { confirmed: true });
  await flush();
  assert.deepEqual(
    h.calls.map((c) => c.fn),
    ["fetchDm"],
  );
  assert.deepEqual(h.q.view(b), { status: "queued" });
  h.take("fetchDm").resolve("ready");
  await flush();
  assert.deepEqual(
    h.calls.map((c) => [c.fn, c.args[0]]),
    [["fetchDm", "LB"]],
  );
  h.take("fetchDm").resolve("ready");
  await flush();
  assert.deepEqual(
    h.calls.map((c) => [c.fn, ...c.args]),
    [["fetchChannel", "CH1", "LC", true]],
  );
});

test("transfer_busy requeues at the front and waits, doubling, then gives up", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  const b = pendingDm(h, "B");
  h.q.download(a, { confirmed: true });
  h.q.download(b, { confirmed: true });
  h.take("fetchDm").reject({ type: "transfer_busy" });
  await flush();
  // Nothing runs while it waits, not even the next job
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.q.view(a), { status: "queued" });
  const waits: number[] = [];
  for (let i = 0; i < m.BUSY_TRIES_MAX; i++) {
    waits.push(...h.fire());
    await flush();
    const call = h.take("fetchDm");
    assert.equal(call.args[0], "LA", "the busy job runs first again");
    assert.equal(call.args[1], true, "the press is remembered");
    call.reject({ type: "transfer_busy" });
    await flush();
  }
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.deepEqual(h.q.view(a), { status: "idle", autoSkipped: null });
  // and the queue moves on
  assert.equal(h.take("fetchDm").args[0], "LB");
});

test("the ack flush is queued once, ahead of downloads, and single flight", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  h.q.download(a, { confirmed: true });
  h.q.ackFlushOnce();
  h.q.ackFlushOnce();
  await flush();
  assert.deepEqual(
    h.calls.map((c) => c.fn),
    ["fetchDm"],
  );
  h.take("fetchDm").resolve("ready");
  await flush();
  assert.deepEqual(
    h.calls.map((c) => c.fn),
    ["ackFlush"],
  );
  h.take("ackFlush").reject({ type: "transfer_busy" });
  await flush();
  h.fire();
  await flush();
  h.take("ackFlush").resolve(null);
  await flush();
  h.q.ackFlushOnce();
  await flush();
  assert.equal(h.calls.length, 0, "never a second flush on this page");

  const h2 = harness();
  const b = pendingDm(h2, "B");
  h2.q.ackFlushOnce();
  h2.q.download(b, { confirmed: true });
  await flush();
  assert.deepEqual(
    h2.calls.map((c) => c.fn),
    ["ackFlush"],
  );
});

// ---- Progress (I10, m9) ----------------------------------------------------

test("progress: only for a job of this page that has not answered", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  h.q.download(a, { confirmed: true });
  await flush();
  assert.ok(h.listening);
  // Foreign id: dropped
  h.progress({ local_id: "LX", done: 1, total: 9, phase: "fetch" });
  assert.equal(h.views.has("LX"), false);
  h.progress({ local_id: "LA", done: 5, total: 10, phase: "fetch" });
  assert.deepEqual(h.q.view(a), {
    status: "running",
    phase: "fetch",
    done: 5,
    total: 10,
  });
  // Malformed: dropped
  for (const bad of [
    { local_id: "LA", done: -1, total: 10, phase: "fetch" },
    { local_id: "LA", done: 1.5, total: 10, phase: "fetch" },
    { local_id: "LA", done: 1, total: 10, phase: "upload" },
    { local_id: "LA", done: 1, total: 10, phase: "save" },
    { local_id: 7, done: 1, total: 10, phase: "fetch" },
    "LA",
  ]) {
    h.progress(bad);
  }
  assert.deepEqual(h.q.view(a), {
    status: "running",
    phase: "fetch",
    done: 5,
    total: 10,
  });
  h.take("fetchDm").resolve("ready");
  await flush();
  // The throttle's last event arrives after the answer: dropped
  h.progress({ local_id: "LA", done: 10, total: 10, phase: "verify" });
  assert.deepEqual(h.q.view(a), { status: "ready" });
});

test("progress of a queued download is taken (a download a reloaded page left running)", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  const b = pendingDm(h, "B");
  h.q.download(a, { confirmed: true });
  h.q.download(b, { confirmed: true });
  await flush();
  h.progress({ local_id: "LB", done: 3, total: 9, phase: "rehash" });
  assert.deepEqual(h.q.view(b), {
    status: "running",
    phase: "rehash",
    done: 3,
    total: 9,
  });
});

test("after a cancel press, the running job's events are dropped", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  h.q.download(a, { confirmed: true });
  await flush();
  h.q.cancel(a);
  h.progress({ local_id: "LA", done: 5, total: 10, phase: "fetch" });
  assert.deepEqual(h.q.view(a), { status: "queued" });
});

// ---- Automatic downloads (D1, D5, m1, m2, M7) --------------------------------

test("automatic: a pending DM within every bound downloads, unconfirmed", async () => {
  const h = harness();
  const t = offer(h, "A", 100 * MB);
  await flush();
  const call = h.take("fetchDm");
  assert.deepEqual(call.args, ["LA", false]);
  assert.deepEqual(h.q.view(t), { status: "queued" });
});

test("automatic: offered once per local id, whatever the reloads", async () => {
  const h = harness();
  offer(h, "A");
  offer(h, "A");
  await flush();
  h.take("fetchDm").resolve("pending");
  await flush();
  h.take("fetchDm").resolve("pending");
  await flush();
  offer(h, "A");
  await flush();
  assert.equal(h.calls.length, 0);
});

test("automatic: never a channel file", async () => {
  const h = harness();
  h.localIds.set(m.chunkedTargetKey(ch("C")), "LC");
  h.rows.set(m.chunkedTargetKey(ch("C")), { state: "pending" });
  h.q.offerAuto({ target: ch("C"), localId: "LC", size: MB * 100, peer: "P" });
  await flush();
  assert.equal(h.calls.length, 0);
  assert.equal(h.meteredAsks, 0);
  assert.deepEqual(h.q.view(ch("C")), {
    status: "idle",
    autoSkipped: "channel",
  });
});

test("automatic: never above the platform's confirm maximum", async () => {
  const h = harness({ confirmMax: MOBILE_MAX });
  const over = offer(h, "A", MOBILE_MAX + 1);
  const at = offer(h, "B", MOBILE_MAX, "P2");
  await flush();
  assert.deepEqual(h.q.view(over), {
    status: "idle",
    autoSkipped: "over_confirm",
  });
  assert.deepEqual(
    h.calls.map((c) => c.args[0]),
    ["LB"],
  );
  assert.deepEqual(h.q.view(at), { status: "queued" });
});

test("automatic: not on a metered or unknown network", async () => {
  for (const answer of [
    async () => true,
    async () => "false",
    async () => null,
    async () => ({ json: "false" }),
    async () => {
      throw { type: "invalid_argument", field: "command" };
    },
  ]) {
    const h = harness({ metered: answer });
    const t = offer(h, "A");
    await flush();
    assert.equal(h.calls.length, 0, String(answer));
    assert.deepEqual(h.q.view(t), { status: "idle", autoSkipped: "metered" });
  }
});

test("automatic: the metered answer is cached briefly", async () => {
  const h = harness();
  offer(h, "A", MB * 100, "P1");
  offer(h, "B", MB * 100, "P2");
  await flush();
  assert.equal(h.meteredAsks, 1);
  h.clock.now += m.METERED_TTL_MS;
  offer(h, "C", MB * 100, "P3");
  await flush();
  assert.equal(h.meteredAsks, 2);
});

test("automatic: a sender's daily budget is the confirm maximum", async () => {
  const h = harness({ confirmMax: MOBILE_MAX });
  offer(h, "A", 300 * MB, "P1");
  await flush();
  const b = offer(h, "B", 300 * MB, "P1");
  const c = offer(h, "C", 300 * MB, "P2");
  await flush();
  assert.deepEqual(h.q.view(b), { status: "idle", autoSkipped: "budget" });
  assert.deepEqual(h.q.view(c), { status: "queued" });
  // It is kept across a reload of the page (same day)
  const stored = JSON.parse(h.disk.get(m.BUDGET_KEY) ?? "null");
  assert.deepEqual(stored, {
    day: "2026-12-17",
    spent: { P1: 300 * MB, P2: 300 * MB },
  });
  // The next UTC day starts empty
  h.clock.now = Date.UTC(2026, 11, 18, 0, 0, 1);
  h.clock.now += m.METERED_TTL_MS;
  offer(h, "D", 300 * MB, "P1");
  await flush();
  assert.notEqual(h.q.view(dm("D")).status, "idle");
});

test("a press is never confirmed unless it says so, and an automatic download never is", async () => {
  const h = harness();
  const cases: [string, unknown, boolean][] = [
    ["A", false, false],
    // Anything but a literal true
    ["B", "true", false],
    ["C", 1, false],
    ["D", true, true],
  ];
  for (const [mid, confirmed, want] of cases) {
    const t = pendingDm(h, mid);
    h.q.download(t, { confirmed: confirmed as boolean });
    await flush();
    const call = h.take("fetchDm");
    assert.deepEqual(call.args, [`L${mid}`, want], String(confirmed));
    call.resolve("ready");
    await flush();
  }
  offer(h, "E", 100 * MB, "P9");
  await flush();
  assert.deepEqual(h.take("fetchDm").args, ["LE", false]);
});

test("a press is remembered: a paused download resumes confirmed without another", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  h.q.download(a, { confirmed: true });
  await flush();
  h.take("fetchDm").reject(paused("network"));
  await flush();
  assert.deepEqual(h.q.view(a), {
    status: "paused",
    reason: "network",
    retryAfterSecs: 0,
  });
  h.q.download(a, { confirmed: false });
  await flush();
  assert.deepEqual(h.take("fetchDm").args, ["LA", true]);
});

test("a press moves an automatic download ahead and confirms it", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  h.q.download(a, { confirmed: true });
  offer(h, "B", MB * 100, "P1");
  offer(h, "C", MB * 100, "P2");
  await flush();
  h.q.download(dm("C"), { confirmed: true });
  h.take("fetchDm").resolve("ready");
  await flush();
  assert.deepEqual(h.take("fetchDm").args, ["LC", true]);
});

// ---- Answers (D9, paused, failed) --------------------------------------------

test("D9: a DM answered pending is tried once more, then left for a press", async () => {
  const h = harness();
  const t = offer(h, "A");
  await flush();
  h.take("fetchDm").resolve("pending");
  await flush();
  assert.deepEqual(h.q.view(t), { status: "queued" });
  h.take("fetchDm").resolve("pending");
  await flush();
  assert.equal(h.calls.length, 0, "never a third");
  assert.deepEqual(h.q.view(t), { status: "idle", autoSkipped: null });
});

test("D9: the retry's failed answer is the digest failure", async () => {
  const h = harness();
  const t = offer(h, "A");
  await flush();
  h.take("fetchDm").resolve("pending");
  await flush();
  h.take("fetchDm").resolve("failed");
  await flush();
  assert.deepEqual(h.q.view(t), { status: "failed", reason: "digest" });
});

test("a channel file answered pending is never retried by itself", async () => {
  const h = harness();
  h.localIds.set(m.chunkedTargetKey(ch("C")), "LC");
  h.q.download(ch("C"), { confirmed: true });
  await flush();
  h.take("fetchChannel").resolve("pending");
  await flush();
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.q.view(ch("C")), { status: "idle", autoSkipped: null });
});

test("answers map to views", async () => {
  const cases: [boolean, unknown, ChunkedView][] = [
    [true, "expired", { status: "failed", reason: "gone" }],
    [true, "failed", { status: "failed", reason: "digest" }],
    [
      false,
      paused("budget", 3600),
      { status: "paused", reason: "budget", retryAfterSecs: 3600 },
    ],
    [
      false,
      paused("confirm"),
      { status: "paused", reason: "confirm", retryAfterSecs: 0 },
    ],
    [
      false,
      paused("disk"),
      { status: "paused", reason: "disk", retryAfterSecs: 0 },
    ],
    [
      false,
      paused("cancelled"),
      { status: "paused", reason: "cancelled", retryAfterSecs: 0 },
    ],
    [
      false,
      { type: "transfer_failed", reason: "gone" },
      { status: "failed", reason: "gone" },
    ],
    [
      false,
      { type: "transfer_failed", reason: "auth" },
      { status: "failed", reason: "auth" },
    ],
    [
      false,
      { type: "attachment_unavailable", state: "ready" },
      { status: "ready" },
    ],
    [
      false,
      { type: "attachment_unavailable", state: "expired" },
      { status: "failed", reason: "gone" },
    ],
    [
      false,
      { type: "attachment_unavailable", state: "unprovisioned" },
      { status: "idle", autoSkipped: null },
    ],
    [
      false,
      { type: "storage", code: "io:NotFound" },
      { status: "idle", autoSkipped: null },
    ],
    [
      false,
      new Error("e2ee native task failed"),
      { status: "idle", autoSkipped: null },
    ],
  ];
  for (const [ok, value, want] of cases) {
    const h = harness();
    const t = pendingDm(h, "A");
    h.q.download(t, { confirmed: true });
    const call = h.take("fetchDm");
    if (ok) call.resolve(value);
    else call.reject(value);
    await flush();
    assert.deepEqual(h.q.view(t), want, JSON.stringify(value));
  }
});

// ---- Cancel (a press) and forget (I11) -----------------------------------------

test("a cancel press stops the running download natively and goes idle", async () => {
  const h = harness();
  const t = pendingDm(h, "A");
  h.q.download(t, { confirmed: true });
  await flush();
  const fetch = h.take("fetchDm");
  h.q.cancel(t);
  assert.deepEqual(h.take("cancel").args, ["LA"]);
  fetch.reject(paused("cancelled"));
  await flush();
  assert.deepEqual(h.q.view(t), { status: "idle", autoSkipped: null });
});

test("a cancel press on a queued download drops it without native", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  const b = pendingDm(h, "B");
  h.q.download(a, { confirmed: true });
  h.q.download(b, { confirmed: true });
  await flush();
  h.q.cancel(b);
  assert.deepEqual(h.q.view(b), { status: "idle", autoSkipped: null });
  h.take("fetchDm").resolve("ready");
  await flush();
  assert.equal(h.calls.length, 0);
});

test("a cancel nobody pressed (a wipe, the liveness probe) is paused, not idle", async () => {
  const h = harness();
  const t = pendingDm(h, "A");
  h.q.download(t, { confirmed: true });
  h.take("fetchDm").reject(paused("cancelled"));
  await flush();
  assert.deepEqual(h.q.view(t), {
    status: "paused",
    reason: "cancelled",
    retryAfterSecs: 0,
  });
});

test("nobody watching is not a cancel: the download goes on", async () => {
  const h = harness();
  const t = offer(h, "A");
  await flush();
  const call = h.take("fetchDm");
  // No reads at all while it runs (every card scrolled away)
  call.resolve("ready");
  await flush();
  assert.equal(h.calls.length, 0, "no cancel was sent");
  assert.deepEqual(h.q.view(t), { status: "ready" });
});

test("forget: a deleted row's running job is cancelled and writes nothing", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  const b = pendingDm(h, "B");
  h.q.download(a, { confirmed: true });
  h.q.download(b, { confirmed: true });
  await flush();
  const fetch = h.take("fetchDm");
  h.q.forget(["LA", "LB"], []);
  assert.deepEqual(h.take("cancel").args, ["LA"]);
  assert.equal(h.views.has("LA"), false);
  assert.equal(h.views.has("LB"), false);
  fetch.reject(paused("cancelled"));
  await flush();
  assert.equal(h.views.has("LA"), false, "the late answer writes nothing");
  h.progress({ local_id: "LA", done: 1, total: 2, phase: "fetch" });
  assert.equal(h.views.has("LA"), false);
  assert.equal(h.calls.length, 0, "the queued one never ran");
  // and nothing starts it again
  h.q.download(a, { confirmed: true });
  h.q.offerAuto({ target: a, localId: "LA", size: MB, peer: "P" });
  await flush();
  assert.equal(h.calls.length, 0);
});

test("forget by message id reaches channel files and queued saves", async () => {
  const h = harness();
  h.localIds.set(m.chunkedTargetKey(ch("C")), "LC");
  h.rows.set(m.chunkedTargetKey(dm("A")), { state: "ready", localId: "LA" });
  h.q.download(ch("C"), { confirmed: true });
  await flush();
  const fetch = h.take("fetchChannel");
  const save = h.q.save(dm("A"));
  h.q.forget([], ["C", "A"]);
  assert.deepEqual(h.take("cancel").args, ["LC"]);
  await assert.rejects(save, {
    type: "attachment_unavailable",
    state: "deleted",
  });
  assert.equal(h.localIds.size, 0);
  fetch.resolve("ready");
  await flush();
  assert.equal(h.views.has("LC"), false);
});

test("clear (a wipe): the running job is cancelled, the queue and progress go", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  const b = pendingDm(h, "B");
  h.q.download(a, { confirmed: true });
  h.q.download(b, { confirmed: true });
  await flush();
  const fetch = h.take("fetchDm");
  h.q.clear();
  assert.deepEqual(h.take("cancel").args, ["LA"]);
  fetch.resolve("ready");
  await flush();
  assert.equal(h.views.size, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.disk.has(m.BUDGET_KEY), false);
});

test("stop: cancels, unsubscribes, and nothing starts after", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  h.q.download(a, { confirmed: true });
  await flush();
  h.take("fetchDm");
  h.q.stop();
  await flush();
  assert.deepEqual(h.take("cancel").args, ["LA"]);
  assert.equal(h.unlistened, 1);
  h.q.download(a, { confirmed: true });
  h.q.ackFlushOnce();
  await assert.rejects(h.q.save(a), { type: "unavailable" });
  await flush();
  assert.equal(h.calls.length, 0);
});

// ---- Saves --------------------------------------------------------------------

test("save: through the queue, with save progress, back to ready", async () => {
  const h = harness();
  h.rows.set(m.chunkedTargetKey(dm("A")), { state: "ready", localId: "LA" });
  const saved = h.q.save(dm("A"));
  await flush();
  const call = h.take("saveDm");
  assert.deepEqual(call.args, ["A", 0]);
  h.progress({ local_id: "LA", done: 4, total: 8, phase: "save" });
  assert.deepEqual(h.q.view(dm("A")), { status: "saving", done: 4, total: 8 });
  h.progress({ local_id: "LA", done: 4, total: 8, phase: "fetch" });
  assert.deepEqual(h.q.view(dm("A")), { status: "saving", done: 4, total: 8 });
  call.resolve("saved");
  assert.equal(await saved, "saved");
  assert.deepEqual(h.q.view(dm("A")), { status: "ready" });
});

test(
  "save: a dismissed picker, a second save is busy, a running fetch goes first",
  { timeout: 5_000 },
  async () => {
    const h = harness();
    h.rows.set(m.chunkedTargetKey(dm("A")), { state: "ready", localId: "LA" });
    const b = pendingDm(h, "B");
    h.q.download(b, { confirmed: true });
    await flush();
    const first = h.q.save(dm("A"));
    await assert.rejects(h.q.save(dm("A")), { type: "busy" });
    await flush();
    assert.deepEqual(
      h.calls.map((c) => c.fn),
      ["fetchDm"],
    );
    h.take("fetchDm").resolve("ready");
    await flush();
    h.take("saveDm").resolve("dismissed");
    assert.equal(await first, "dismissed");
  },
);

test("save: a channel file is named by its coordinates; its id keys the progress", async () => {
  const h = harness();
  h.rows.set(m.chunkedTargetKey(ch("C", 2)), { state: "ready" });
  const saved = h.q.save(ch("C", 2));
  await flush();
  h.take("channelLocalId").resolve("LC2");
  await flush();
  const call = h.take("saveChannel");
  assert.deepEqual(call.args, ["CH1", "C", 2]);
  h.progress({ local_id: "LC2", done: 1, total: 2, phase: "save" });
  assert.deepEqual(h.q.view(ch("C", 2)), {
    status: "saving",
    done: 1,
    total: 2,
  });
  call.resolve("saved");
  assert.equal(await saved, "saved");
});

test("save: rejects with the scrubbed error only, never retried", async () => {
  const h = harness();
  h.rows.set(m.chunkedTargetKey(dm("A")), { state: "ready", localId: "LA" });
  const saved = h.q.save(dm("A"));
  await flush();
  h.take("saveDm").reject({
    type: "transfer_paused",
    reason: "disk",
    retry_after_secs: 0,
    path: "/home/user/Downloads/secret.bin",
    url: "https://store.example/blob?token=abc",
    message: "Bearer tok-123",
  });
  await assert.rejects(saved, (error: unknown) => {
    assert.deepEqual(error, {
      type: "transfer_paused",
      reason: "disk",
      retry_after_secs: 0,
    });
    return true;
  });
  await flush();
  assert.equal(h.calls.length, 0, "not retried");
  // busy from a phone shell
  const again = h.q.save(dm("A"));
  await flush();
  h.take("saveDm").reject({ type: "busy" });
  await assert.rejects(again, { type: "busy" });
});

test("scrubError keeps closed words and one count only", () => {
  assert.deepEqual(m.scrubError({ type: "storage", code: "io:NotFound" }), {
    type: "storage",
  });
  assert.deepEqual(m.scrubError('{"type":"busy"}'), { type: "busy" });
  assert.deepEqual(m.scrubError("https://x/?t=1"), { type: "unavailable" });
  assert.deepEqual(m.scrubError(new Error("tok")), { type: "unavailable" });
  assert.deepEqual(m.scrubError({ type: "Bad Type" }), { type: "unavailable" });
  assert.deepEqual(
    m.scrubError({ type: "invalid_argument", field: "idx", extra: "x" }),
    { type: "invalid_argument", field: "idx" },
  );
});
