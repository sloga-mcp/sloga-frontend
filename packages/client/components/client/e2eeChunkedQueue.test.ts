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
    unavailable?: (
      t: ChunkedTarget,
    ) => "no_shell" | "main_window_only" | "not_on_device" | null;
    fetchAllowed?: (t: ChunkedTarget) => boolean;
    /** Another page of the same app: shares the storage and the clock. */
    disk?: Map<string, string>;
    account?: () => string | null;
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
  const targetViews = new Map<string, ChunkedView>();
  const asked = new Map<string, true>();
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const clock = { now: Date.UTC(2026, 11, 17, 12) };
  const disk = opts.disk ?? new Map<string, string>();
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
    targetViews,
    asked,
    account: opts.account ?? (() => "U1"),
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
  /** Live timers' waits, unfired. */
  const armed = () => timers.filter((t) => t.live).map((t) => t.ms);
  return {
    q,
    calls,
    take,
    rows,
    views,
    localIds,
    targetViews,
    asked,
    armed,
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

test("bad_base is unavailable; a shell without the command is not_on_device", async () => {
  const h = harness();
  const t = pendingDm(h, "M1");
  h.q.download(t, { confirmed: true });
  h.take("fetchDm").reject({ type: "transfer_failed", reason: "bad_base" });
  await flush();
  assert.deepEqual(h.q.view(t), { status: "unavailable", why: "bad_base" });

  // The app is there, only this command is not: never "use the app"
  const u = pendingDm(h, "M2");
  h.q.download(u, { confirmed: true });
  h.take("fetchDm").reject({ type: "unavailable" });
  await flush();
  assert.deepEqual(h.q.view(u), {
    status: "unavailable",
    why: "not_on_device",
  });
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
  // Nothing runs while it waits, not even the next job; the file says why
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.q.view(a), { status: "queued", note: "busy" });
  assert.deepEqual(h.q.view(b), { status: "queued" });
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
  // The give-up is never a bare idle: the card says another file holds
  // the slot, and offers the press again
  assert.deepEqual(h.q.view(a), {
    status: "idle",
    autoSkipped: null,
    note: "busy",
  });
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
  // It is kept across a reload of the page (same day), for this account
  const stored = JSON.parse(h.disk.get(`${m.BUDGET_KEY}:U1`) ?? "null");
  assert.deepEqual(stored, {
    day: "2026-12-17",
    spent: { P1: 300 * MB, P2: 300 * MB },
    ids: ["LA", "LC"],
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

test("m1: a pressed download that paused resumes by itself, confirmed, at its retryAt", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  h.q.download(a, { confirmed: true });
  await flush();
  const t0 = h.clock.now;
  h.take("fetchDm").reject(paused("network"));
  await flush();
  // No wait from native: the default one, as an absolute time
  const at = t0 + m.RESUME_DEFAULT_SECS * 1000;
  assert.deepEqual(h.q.view(a), {
    status: "paused",
    reason: "network",
    retryAfterSecs: 0,
    retryAt: at,
  });
  assert.deepEqual(h.armed(), [m.RESUME_DEFAULT_SECS * 1000], "one timer");
  // No second press: the timer queues it again, with the first press
  h.clock.now = at;
  h.fire();
  await flush();
  assert.deepEqual(h.take("fetchDm").args, ["LA", true]);
  assert.deepEqual(h.q.view(a), { status: "queued" });

  // native's own wait wins (rate)
  const h2 = harness();
  const b = pendingDm(h2, "B");
  h2.q.download(b, { confirmed: true });
  h2.take("fetchDm").reject(paused("rate", 90));
  await flush();
  assert.deepEqual(h2.armed(), [90_000]);
  h2.clock.now += 90_000;
  h2.fire();
  await flush();
  assert.deepEqual(h2.take("fetchDm").args, ["LB", true]);
});

test("m1: only a pressed download resumes, and at most RESUMES_MAX times a press", async () => {
  // An automatic download that paused waits for a press
  const auto = harness();
  const t = offer(auto, "A");
  await flush();
  auto.take("fetchDm").reject(paused("network"));
  await flush();
  assert.equal(auto.q.view(t).status, "paused");
  assert.deepEqual(auto.armed(), [], "no timer for a download nobody pressed");

  const h = harness();
  const a = pendingDm(h, "A");
  h.q.download(a, { confirmed: true });
  for (let i = 0; i < m.RESUMES_MAX; i++) {
    await flush();
    h.take("fetchDm").reject(paused("network"));
    await flush();
    h.clock.now += m.RESUME_DEFAULT_SECS * 1000;
    h.fire();
  }
  await flush();
  h.take("fetchDm").reject(paused("network"));
  await flush();
  assert.deepEqual(h.armed(), [], "never a loop");
  assert.equal(h.q.view(a).status, "paused");
  // A press starts the count again
  h.q.download(a, { confirmed: true });
  await flush();
  h.take("fetchDm").reject(paused("network"));
  await flush();
  assert.equal(h.armed().length, 1);
});

test("a spent server budget waits to the next UTC day, then is idle again", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  h.clock.now = Date.UTC(2026, 11, 17, 18, 0, 0);
  h.q.download(a, { confirmed: true });
  h.take("fetchDm").reject(paused("budget"));
  await flush();
  const midnight = Date.UTC(2026, 11, 18);
  assert.deepEqual(h.q.view(a), {
    status: "paused",
    reason: "budget",
    retryAfterSecs: 0,
    retryAt: midnight,
  });
  assert.deepEqual(h.armed(), [6 * 3_600_000]);
  h.clock.now = midnight;
  h.fire();
  await flush();
  // Back to the press, never started by itself
  assert.deepEqual(h.q.view(a), { status: "idle", autoSkipped: null });
  assert.equal(h.calls.length, 0);
  // native's wait, when it names one
  const b = pendingDm(h, "B");
  h.q.download(b, { confirmed: true });
  h.take("fetchDm").reject(paused("budget", 600));
  await flush();
  assert.equal(
    (h.q.view(b) as { retryAt: number }).retryAt,
    h.clock.now + 600_000,
  );
});

test("the resume timer goes with clear, and a cancel press ends the pause", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  h.q.download(a, { confirmed: true });
  h.take("fetchDm").reject(paused("network"));
  await flush();
  assert.equal(h.armed().length, 1);
  h.q.cancel(a);
  assert.deepEqual(h.armed(), [], "cancel disarms");
  assert.deepEqual(h.q.view(a), { status: "idle", autoSkipped: null });

  h.q.download(a, { confirmed: true });
  await flush();
  h.take("fetchDm").reject(paused("network"));
  await flush();
  assert.equal(h.armed().length, 1);
  h.q.clear();
  assert.deepEqual(h.armed(), [], "clear disarms");
  h.clock.now += 3_600_000;
  h.fire();
  await flush();
  assert.equal(h.calls.length, 0);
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
  const NOW = Date.UTC(2026, 11, 17, 12);
  const cases: [boolean, unknown, ChunkedView][] = [
    [true, "expired", { status: "failed", reason: "gone" }],
    [true, "failed", { status: "failed", reason: "digest" }],
    [
      false,
      paused("budget", 3600),
      {
        status: "paused",
        reason: "budget",
        retryAfterSecs: 3600,
        retryAt: NOW + 3_600_000,
      },
    ],
    [
      false,
      paused("confirm"),
      { status: "paused", reason: "confirm", retryAfterSecs: 0, retryAt: null },
    ],
    [
      false,
      paused("disk"),
      { status: "paused", reason: "disk", retryAfterSecs: 0, retryAt: null },
    ],
    [
      false,
      paused("cancelled"),
      {
        status: "paused",
        reason: "cancelled",
        retryAfterSecs: 0,
        retryAt: null,
      },
    ],
    [
      false,
      paused("frozen"),
      { status: "paused", reason: "frozen", retryAfterSecs: 0, retryAt: null },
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
    // Never a bare idle for a refusal: an error a press may try again
    [
      false,
      { type: "attachment_unavailable", state: "unprovisioned" },
      { status: "failed", reason: "protocol" },
    ],
    [
      false,
      { type: "storage", code: "io:NotFound" },
      { status: "failed", reason: "protocol" },
    ],
    [
      false,
      new Error("e2ee native task failed"),
      { status: "failed", reason: "protocol" },
    ],
    [
      false,
      { source: "client", reason: "not_capable" },
      { status: "failed", reason: "protocol" },
    ],
    [false, null, { status: "failed", reason: "protocol" }],
    // An answer this build does not know
    [true, "teleported", { status: "failed", reason: "protocol" }],
    [true, { json: "ready" }, { status: "failed", reason: "protocol" }],
    [true, undefined, { status: "failed", reason: "protocol" }],
  ];
  for (const [ok, value, want] of cases) {
    const h = harness();
    h.clock.now = NOW;
    const t = pendingDm(h, "A");
    h.q.download(t, { confirmed: true });
    const call = h.take("fetchDm");
    if (ok) call.resolve(value);
    else call.reject(value);
    await flush();
    assert.deepEqual(h.q.view(t), want, JSON.stringify(value));
  }
});

test("a refused channel id lookup says why, never a bare idle", async () => {
  const cases: [unknown, ChunkedView][] = [
    // Android's legacy bridge has no channel commands
    [{ type: "unavailable" }, { status: "unavailable", why: "not_on_device" }],
    ['{"type":"unavailable"}', { status: "failed", reason: "protocol" }],
    [
      { source: "client", reason: "not_capable" },
      { status: "failed", reason: "protocol" },
    ],
    [
      { type: "invalid_argument", field: "message_id" },
      { status: "failed", reason: "protocol" },
    ],
    [new Error("x"), { status: "failed", reason: "protocol" }],
  ];
  for (const [error, want] of cases) {
    const h = harness();
    h.rows.set(m.chunkedTargetKey(ch("C")), { state: "pending" });
    h.q.download(ch("C"), { confirmed: true });
    h.take("channelLocalId").reject(error);
    await flush();
    assert.deepEqual(h.q.view(ch("C")), want, JSON.stringify(error));
    assert.equal(h.calls.length, 0, "nothing fetched");
  }
  // An answer that is not an id is an error too
  const h = harness();
  h.q.download(ch("C"), { confirmed: true });
  h.take("channelLocalId").resolve(42);
  await flush();
  assert.deepEqual(h.q.view(ch("C")), { status: "failed", reason: "protocol" });
  // A new press tries again, and its answer replaces the refusal
  h.q.download(ch("C"), { confirmed: true });
  assert.deepEqual(h.q.view(ch("C")), {
    status: "idle",
    autoSkipped: "channel",
  });
  h.take("channelLocalId").resolve("LC");
  await flush();
  assert.deepEqual(h.take("fetchChannel").args, ["CH1", "LC", true]);
  assert.deepEqual(h.q.view(ch("C")), { status: "queued" });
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
    retryAt: null,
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

test("clear: the running job is cancelled, the queue and progress go, the budget stays", async () => {
  const h = harness();
  offer(h, "Z", 100 * MB, "P1");
  await flush();
  h.take("fetchDm").resolve("ready");
  await flush();
  const a = pendingDm(h, "A");
  const b = pendingDm(h, "B");
  h.q.download(a, { confirmed: true });
  h.q.download(b, { confirmed: true });
  await flush();
  const fetch = h.take("fetchDm");
  const key = `${m.BUDGET_KEY}:U1`;
  assert.ok(h.disk.has(key));
  h.q.clear();
  assert.deepEqual(h.take("cancel").args, ["LA"]);
  fetch.resolve("ready");
  await flush();
  assert.equal(h.views.size, 0);
  assert.equal(h.calls.length, 0);
  assert.ok(h.disk.has(key), "only a wipe clears the budget");
  h.q.stop();
  assert.ok(h.disk.has(key), "a stop keeps it too");
});

test("wipe: clear, and the account's daily budget goes", async () => {
  const disk = new Map<string, string>();
  const h = harness({ disk });
  offer(h, "A", 100 * MB, "P1");
  await flush();
  disk.set(`${m.BUDGET_KEY}:U2`, "{}");
  h.q.wipe("U1");
  assert.equal(disk.has(`${m.BUDGET_KEY}:U1`), false);
  assert.ok(disk.has(`${m.BUDGET_KEY}:U2`), "another account's stays");
  assert.equal(h.views.size, 0);
  // Without a named account: the signed-in one
  const h2 = harness({ disk, account: () => "U2" });
  h2.q.wipe();
  assert.equal(disk.has(`${m.BUDGET_KEY}:U2`), false);
});

test("the budget charges each file once a day: a reload never charges it again", async () => {
  const disk = new Map<string, string>();
  const first = harness({ disk, confirmMax: MOBILE_MAX });
  offer(first, "A", 400 * MB, "P1");
  await flush();
  first.take("fetchDm").resolve("pending");
  await flush();
  first.q.stop();
  // A reloaded page, same day: the same file is offered again and goes on
  const page = harness({ disk, confirmMax: MOBILE_MAX });
  const a = offer(page, "A", 400 * MB, "P1");
  await flush();
  assert.deepEqual(page.take("fetchDm").args, ["LA", false]);
  assert.equal(page.q.view(a).status, "queued");
  const stored = JSON.parse(disk.get(`${m.BUDGET_KEY}:U1`) ?? "null");
  assert.deepEqual(stored.spent, { P1: 400 * MB }, "charged once");
  // Another file of that sender does not fit
  const b = offer(page, "B", 200 * MB, "P1");
  await flush();
  assert.deepEqual(page.q.view(b), { status: "idle", autoSkipped: "budget" });
});

test("the budget is kept per account, and without an account nothing is automatic", async () => {
  const disk = new Map<string, string>();
  const one = harness({ disk, confirmMax: MOBILE_MAX });
  offer(one, "A", 400 * MB, "P1");
  await flush();
  // Another account on this device, same sender: its own budget
  const two = harness({ disk, confirmMax: MOBILE_MAX, account: () => "U2" });
  const b = offer(two, "B", 400 * MB, "P1");
  await flush();
  assert.deepEqual(two.take("fetchDm").args, ["LB", false]);
  assert.equal(two.q.view(b).status, "queued");
  const none = harness({ disk, account: () => null });
  const c = offer(none, "C", 10 * MB, "P1");
  await flush();
  assert.equal(none.calls.length, 0);
  assert.deepEqual(none.q.view(c), { status: "idle", autoSkipped: "budget" });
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
  // The picker is open: saving, no total yet
  assert.deepEqual(h.q.view(dm("A")), { status: "saving", done: 0, total: 0 });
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
    // It waits for native's one slot, and says so
    assert.deepEqual(h.q.view(dm("A")), { status: "save_queued" });
    await assert.rejects(h.q.save(dm("A")), { type: "busy" });
    assert.deepEqual(h.q.view(dm("A")), { status: "save_queued" });
    await flush();
    assert.deepEqual(
      h.calls.map((c) => c.fn),
      ["fetchDm"],
    );
    h.take("fetchDm").resolve("ready");
    await flush();
    h.take("saveDm").resolve("dismissed");
    assert.equal(await first, "dismissed");
    // Dismissed is silent: ready, no note
    assert.deepEqual(h.q.view(dm("A")), { status: "ready" });
  },
);

test("a waiting save can be cancelled: dismissed, ready again, never sent", async () => {
  const h = harness();
  h.rows.set(m.chunkedTargetKey(dm("A")), { state: "ready", localId: "LA" });
  const b = pendingDm(h, "B");
  h.q.download(b, { confirmed: true });
  await flush();
  const fetch = h.take("fetchDm");
  const saved = h.q.save(dm("A"));
  assert.deepEqual(h.q.view(dm("A")), { status: "save_queued" });
  h.q.cancel(dm("A"));
  assert.equal(await saved, "dismissed");
  assert.deepEqual(h.q.view(dm("A")), { status: "ready" });
  assert.equal(h.calls.length, 0, "no native cancel for a save never sent");
  // The download it waited behind goes on
  assert.deepEqual(h.q.view(b), { status: "queued" });
  fetch.resolve("ready");
  await flush();
  assert.equal(h.calls.length, 0, "the save is gone from the queue");
});

test("Cancel while saving stops native; the save ends dismissed and the file is ready", async () => {
  const h = harness();
  h.rows.set(m.chunkedTargetKey(dm("A")), { state: "ready", localId: "LA" });
  const saved = h.q.save(dm("A"));
  await flush();
  const call = h.take("saveDm");
  h.progress({ local_id: "LA", done: 2, total: 8, phase: "save" });
  h.q.cancel(dm("A"));
  assert.deepEqual(h.take("cancel").args, ["LA"]);
  call.reject(paused("cancelled"));
  assert.equal(await saved, "dismissed");
  assert.deepEqual(h.q.view(dm("A")), { status: "ready" });
});

test("a channel save while its id is looked up waits by target, then by id", async () => {
  const h = harness();
  h.rows.set(m.chunkedTargetKey(ch("C")), { state: "ready" });
  const saved = h.q.save(ch("C"));
  assert.deepEqual(h.q.view(ch("C")), { status: "save_queued" });
  // Cancel reaches it before the id is known
  h.q.cancel(ch("C"));
  assert.equal(await saved, "dismissed");
  assert.deepEqual(h.q.view(ch("C")), { status: "ready" });
  h.take("channelLocalId").resolve("LC");
  await flush();
  assert.equal(h.calls.length, 0, "a cancelled save is never sent");

  // The id is known now: the next save is kept by it, not by target
  const again = h.q.save(ch("C"));
  assert.deepEqual(h.views.get("LC"), { status: "save_queued" });
  await flush();
  const call = h.take("saveChannel");
  assert.deepEqual(call.args, ["CH1", "C", 0]);
  assert.deepEqual(h.views.get("LC"), { status: "saving", done: 0, total: 0 });
  assert.equal(h.targetViews.size, 0);
  call.resolve("saved");
  assert.equal(await again, "saved");
  assert.deepEqual(h.q.view(ch("C")), { status: "ready" });
});

test("a rejected save leaves its note on the file; a busy save elsewhere notes that file", async () => {
  const h = harness();
  h.rows.set(m.chunkedTargetKey(dm("A")), { state: "ready", localId: "LA" });
  h.rows.set(m.chunkedTargetKey(dm("B")), { state: "ready", localId: "LB" });
  const a = h.q.save(dm("A"));
  await flush();
  // A second file while A saves: busy, and B says so
  await assert.rejects(h.q.save(dm("B")), { type: "busy" });
  assert.deepEqual(h.q.view(dm("B")), { status: "ready", saveNote: "busy" });
  h.take("saveDm").reject(paused("disk"));
  await assert.rejects(a, { type: "transfer_paused", reason: "disk" });
  assert.deepEqual(h.q.view(dm("A")), { status: "ready", saveNote: "disk" });
  // A new save clears the note; an answer that is not saved/dismissed fails
  const again = h.q.save(dm("A"));
  await flush();
  assert.deepEqual(h.q.view(dm("A")), { status: "saving", done: 0, total: 0 });
  h.take("saveDm").resolve("path/that/should/never/come");
  await assert.rejects(again, { type: "unavailable" });
  assert.deepEqual(h.q.view(dm("A")), { status: "ready", saveNote: "failed" });
  // Saved: ready, no note
  const ok = h.q.save(dm("A"));
  await flush();
  h.take("saveDm").resolve("saved");
  assert.equal(await ok, "saved");
  assert.deepEqual(h.q.view(dm("A")), { status: "ready" });
});

test("a refused channel save lookup leaves a note by target", async () => {
  const h = harness();
  h.rows.set(m.chunkedTargetKey(ch("C")), { state: "ready" });
  const saved = h.q.save(ch("C"));
  h.take("channelLocalId").reject({ source: "client", reason: "not_capable" });
  await assert.rejects(saved, { type: "unavailable" });
  assert.deepEqual(h.q.view(ch("C")), { status: "ready", saveNote: "failed" });
});

test("what a card shows lives in the queue, by file: asked and the save survive a remount", async () => {
  const h = harness();
  h.rows.set(m.chunkedTargetKey(dm("A")), { state: "ready", localId: "LA" });
  const b = pendingDm(h, "B");
  assert.equal(h.q.asked(dm("A")), false);
  h.q.download(b, { confirmed: true });
  assert.equal(h.q.asked(b), true);
  await flush();
  void h.q.save(dm("A")).catch(() => {});
  assert.equal(h.q.asked(dm("A")), true);
  // A fresh target object (a remounted card) reads the same
  assert.deepEqual(h.q.view({ kind: "dm", messageId: "A", idx: 0 }), {
    status: "save_queued",
  });
  assert.equal(h.q.asked({ kind: "dm", messageId: "A", idx: 0 }), true);
  assert.ok(h.asked.has("dm/A/0"));
  // Cancel is a press too
  h.q.cancel(ch("X"));
  assert.equal(h.q.asked(ch("X")), true);
  // and they go with the row
  h.q.forget(["LA"], ["A"]);
  assert.equal(h.q.asked(dm("A")), false);
});

test("forgetKind(channel): channel jobs stop, their ids and views go, DMs go on", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  h.localIds.set(m.chunkedTargetKey(ch("C")), "LC");
  h.rows.set(m.chunkedTargetKey(ch("S")), { state: "ready" });
  h.q.download(ch("C"), { confirmed: true });
  await flush();
  h.q.download(a, { confirmed: true });
  await flush();
  const fetch = h.take("fetchChannel");
  const saved = h.q.save(ch("S"));
  // a lookup on its way
  h.q.download(ch("D"), { confirmed: true });
  await flush();
  const lookups = h.calls.filter((c) => c.fn === "channelLocalId");
  assert.equal(lookups.length, 2);
  h.q.forgetKind("channel");
  assert.deepEqual(h.take("cancel").args, ["LC"]);
  await assert.rejects(saved, { type: "attachment_unavailable" });
  assert.equal(h.localIds.size, 0);
  assert.equal(h.views.has("LC"), false);
  assert.equal(h.targetViews.size, 0);
  // The late answers write nothing
  fetch.resolve("ready");
  for (const call of lookups) {
    h.take("channelLocalId").resolve(`L${call.args[1]}`);
  }
  await flush();
  assert.equal(h.views.has("LC"), false);
  assert.equal(h.localIds.size, 0);
  // The DM download was not touched
  assert.deepEqual(h.take("fetchDm").args, ["LA", true]);
  assert.equal(h.calls.length, 0);
  // Not gone: the next file plane may offer the file again
  h.q.download(ch("C"), { confirmed: true });
  h.take("channelLocalId").resolve("LC");
  await flush();
  assert.equal(h.views.get("LC")?.status, "queued");
});

test("forgetKind(dm) leaves channel files alone", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  h.localIds.set(m.chunkedTargetKey(ch("C")), "LC");
  h.q.download(ch("C"), { confirmed: true });
  await flush();
  h.q.download(a, { confirmed: true });
  await flush();
  h.q.forgetKind("dm");
  assert.equal(h.views.has("LA"), false);
  assert.equal(h.calls.filter((c) => c.fn === "cancel").length, 0);
  h.take("fetchChannel").resolve("ready");
  await flush();
  assert.deepEqual(h.q.view(ch("C")), { status: "ready" });
  assert.equal(h.calls.length, 0, "the dropped DM download never ran");
});

test("stop: an unsubscribe that throws is swallowed", async () => {
  const h = harness();
  const a = pendingDm(h, "A");
  h.q.download(a, { confirmed: true });
  await flush();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    // A port whose unsubscribe throws
    const throwing = new m.ChunkedQueue({
      port: {
        ...Object.fromEntries(
          [
            "fetchDm",
            "fetchChannel",
            "channelLocalId",
            "cancel",
            "ackFlush",
            "saveDm",
            "saveChannel",
            "metered",
          ].map((fn) => [fn, () => new Promise(() => {})]),
        ),
        listen: async () => () => {
          throw new Error("gone");
        },
      } as never,
      confirmMax: DESKTOP_MAX,
      unavailable: () => null,
      row: () => ({ state: "pending", localId: "LZ" }),
      views: new Map(),
      localIds: new Map(),
    });
    throwing.download(dm("Z"), { confirmed: true });
    await flush();
    throwing.stop();
    await flush();
    await flush();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, []);
  h.q.stop();
});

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
