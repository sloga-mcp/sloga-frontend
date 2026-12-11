// Unit spec for the encrypted direct message marks store. Run with Node's
// built-in runner from packages/client:
//   node --test --conditions=browser components/client/dmMarks.test.ts
// Declared test count: 35 (the runner also exits 0 when it finds no tests
// at all, so compare this against its pass count).
// Focus: three states (unknown until a load answers, `off` only from the
// marks' own FeatureDisabled, `on` with exactly the listed set); any other
// failure keeps what is known, so a store that never loaded stays unknown;
// one request at a time; a TTL for `refreshIfStale`, which waits at most
// 3 s and never while `off`, and which only an answer starts (a failure or
// a give-up asks again after 5 s, 15 s, then the TTL); an `off` is fresh
// only from this session's answer within the TTL, and the send-side reads
// (`markedForSend`, `confirmOff`) treat any other `off` like `unknown`, and
// `confirmOff` asks nothing inside the retry delay; a server refusal while
// `off` marks the chat for the send, drops a pending request and asks
// again; notes applied by state; notes
// made while a request is pending survive its answer; `reset` drops
// everything, including a pending answer; the accessors are reactive.
// Wiring: the controller loads on every connect and resets for every new
// client, and opening a direct message loads (or, while a fresh `off`
// holds, only refreshes when stale).
//
// `DM_MARKS_TS=<path>` loads another copy of the module,
// `DM_MARKS_CONTROLLER_TS=<path>` reads another Controller.ts and
// `DM_MARKS_CHANNEL_PAGE_TSX=<path>` another ChannelPage.tsx (for failing
// controls).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createComputed, createMemo, createRoot } from "solid-js";
import type { Client } from "stoat.js";

import type * as Module from "./dmMarks.ts";

const mod: typeof Module = await import(
  process.env.DM_MARKS_TS
    ? pathToFileURL(process.env.DM_MARKS_TS).href
    : "./dmMarks.ts"
);
const {
  DM_MARKS_ATTEMPT_MS,
  DM_MARKS_RETRY_MS,
  DM_MARKS_TTL_MS,
  DM_MARKS_WAIT_MS,
  bindDmMarksSource,
  createDmMarks,
  dmMarks,
  isDmMarkFeatureDisabled,
} = mod;

// Compile-time: the real SDK client's request fits the loader.
export const _sdkFits: Module.DmMarksDeps["fetchMarks"] =
  null as unknown as Client["fetchEncryptedDmMarks"];

/** The parsed error body stoat.js rejects with while the marks are off */
const DISABLED = { type: "FeatureDisabled", feature: "e2ee_dm_mark" };

/** A promise with its settlers exposed */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let pending promise callbacks run */
async function flush() {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

/**
 * A store whose loader answers with the next queued answer (a list, an
 * error to reject with, or a promise), on a clock the test moves.
 */
function harness() {
  const answers: (() => Promise<string[]>)[] = [];
  let calls = 0;
  let clock = 1_000_000;
  const store = createDmMarks({
    fetchMarks: () => {
      calls++;
      const next = answers.shift();
      if (!next) return Promise.reject(new Error("no answer queued"));
      return next();
    },
    isFeatureDisabled: isDmMarkFeatureDisabled,
    now: () => clock,
  });
  return {
    store,
    calls: () => calls,
    list(...ids: string[]) {
      answers.push(async () => ids);
    },
    fail(error: unknown) {
      answers.push(() => Promise.reject(error));
    },
    hang() {
      const gate = deferred<string[]>();
      answers.push(() => gate.promise);
      return gate;
    },
    advance(ms: number) {
      clock += ms;
    },
  };
}

// ---- states -----------------------------------------------------------------

test("unknown before any load: a DM is marked when it is likely encrypted", () => {
  const { store, calls } = harness();
  assert.equal(store.state(), "unknown");
  assert.equal(store.markedFor("dm1", true), true);
  assert.equal(store.markedFor("dm1", false), false);
  assert.equal(calls(), 0);
});

test("a list makes it on with exactly that set, whatever likelyEncrypted says", async () => {
  const h = harness();
  h.list("dm1", "dm2");
  await h.store.load();
  assert.equal(h.store.state(), "on");
  assert.equal(h.store.markedFor("dm1", false), true);
  assert.equal(h.store.markedFor("dm2", false), true);
  assert.equal(h.store.markedFor("dm3", true), false);
  // The next list replaces the set: dm1 is gone.
  h.list("dm2");
  await h.store.load();
  assert.equal(h.store.markedFor("dm1", true), false);
  assert.equal(h.store.markedFor("dm2", false), true);
});

test("FeatureDisabled for the marks makes it off, from unknown and from on", async () => {
  const h = harness();
  h.fail(DISABLED);
  await h.store.load();
  assert.equal(h.store.state(), "off");
  assert.equal(h.store.markedFor("dm1", true), false);

  h.list("dm1");
  await h.store.load();
  assert.equal(h.store.state(), "on");
  h.fail({ ...DISABLED, location: "somewhere" });
  await h.store.load();
  assert.equal(h.store.state(), "off");
  assert.equal(h.store.markedFor("dm1", true), false);
});

test("any other error keeps state and set; a store that never loaded stays unknown", async () => {
  const h = harness();
  const others: unknown[] = [
    new TypeError("Failed to fetch"),
    { type: "InternalError" },
    { type: "FeatureDisabled", feature: "e2ee" },
    { type: "IsBot" },
    "<html>502</html>",
    null,
    undefined,
  ];
  for (const error of others) {
    h.fail(error);
    await h.store.load();
    assert.equal(h.store.state(), "unknown", `never loaded, ${String(error)}`);
    assert.equal(h.store.markedFor("dm1", true), true);
  }

  h.list("dm1");
  await h.store.load();
  for (const error of others) {
    h.fail(error);
    await h.store.load();
    assert.equal(h.store.state(), "on", `on, ${String(error)}`);
    assert.equal(h.store.markedFor("dm1", false), true);
    assert.equal(h.store.markedFor("dm2", true), false);
  }

  h.fail(DISABLED);
  await h.store.load();
  h.fail(new TypeError("Failed to fetch"));
  await h.store.load();
  assert.equal(h.store.state(), "off");
});

test("a reply that is not a list of ids changes nothing", async () => {
  const store = createDmMarks({
    fetchMarks: async () => ({ channels: ["dm1"] }) as unknown as string[],
    isFeatureDisabled: isDmMarkFeatureDisabled,
  });
  await store.load();
  assert.equal(store.state(), "unknown");
  const mixed = createDmMarks({
    fetchMarks: async () => ["dm1", 2] as unknown as string[],
    isFeatureDisabled: isDmMarkFeatureDisabled,
  });
  await mixed.load();
  assert.equal(mixed.state(), "unknown");
  // A synchronous throw from the loader is an ordinary failure.
  const throwing = createDmMarks({
    fetchMarks: () => {
      throw new Error("sync");
    },
    isFeatureDisabled: isDmMarkFeatureDisabled,
  });
  await throwing.load();
  assert.equal(throwing.state(), "unknown");
});

test("isDmMarkFeatureDisabled accepts only the marks' own FeatureDisabled body", () => {
  assert.equal(isDmMarkFeatureDisabled(DISABLED), true);
  assert.equal(
    isDmMarkFeatureDisabled({ ...DISABLED, location: "dm_marks.rs:15" }),
    true,
  );
  for (const other of [
    { type: "FeatureDisabled", feature: "e2ee" },
    { type: "FeatureDisabled" },
    { type: "NotFound", feature: "e2ee_dm_mark" },
    "FeatureDisabled",
    new Error("FeatureDisabled"),
    null,
    undefined,
    42,
  ]) {
    assert.equal(isDmMarkFeatureDisabled(other), false, JSON.stringify(other));
  }
});

// ---- requests ---------------------------------------------------------------

test("one request at a time: a load while one is pending joins it", async () => {
  const h = harness();
  const gate = h.hang();
  const first = h.store.load();
  const second = h.store.load();
  const third = h.store.refreshIfStale();
  assert.equal(first, second);
  await flush();
  assert.equal(h.calls(), 1);
  gate.resolve(["dm1"]);
  await Promise.all([first, second, third]);
  assert.equal(h.calls(), 1);
  assert.equal(h.store.state(), "on");
  // Once settled, a forced load asks again even inside the TTL.
  h.list("dm2");
  await h.store.load();
  assert.equal(h.calls(), 2);
  assert.equal(h.store.markedFor("dm2", false), true);
});

test("refreshIfStale asks only once the last answer is older than the TTL", async () => {
  const h = harness();
  h.list("dm1");
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 1);
  assert.equal(h.store.state(), "on");

  h.advance(DM_MARKS_TTL_MS - 1);
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 1, "asked again inside the TTL");

  h.advance(1);
  h.list("dm2");
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 2, "did not ask once stale");
  assert.equal(h.store.markedFor("dm2", false), true);

  // A failure is no answer: the next ask waits for the retry delay (see
  // below); the state stays.
  h.advance(DM_MARKS_TTL_MS);
  h.fail(new TypeError("Failed to fetch"));
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 3);
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 3);
  assert.equal(h.store.markedFor("dm2", false), true);
});

test("only an answer starts the TTL: after requests with no answer it asks again in 5 s, then 15 s, then the TTL", async () => {
  const h = harness();
  h.list("dm1");
  await h.store.load();
  assert.deepEqual(DM_MARKS_RETRY_MS, [5_000, 15_000]);

  // Stale; the server answers 429
  h.advance(DM_MARKS_TTL_MS);
  h.fail({ type: "TooManyRequests", retry_after: 30_000 });
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 2);

  h.advance(DM_MARKS_RETRY_MS[0] - 1);
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 2, "asked again before the first delay");
  h.advance(1);
  h.fail(new TypeError("Failed to fetch"));
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 3, "a failure held the TTL: no ask after 5 s");

  h.advance(DM_MARKS_RETRY_MS[1] - 1);
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 3, "asked again before the second delay");
  h.advance(1);
  h.fail(new TypeError("Failed to fetch"));
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 4, "no ask after 15 s");

  h.advance(DM_MARKS_TTL_MS - 1);
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 4, "asked again before the TTL");
  h.advance(1);
  h.list("dm2");
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 5);
  assert.equal(h.store.markedFor("dm2", false), true);

  // An answer starts the TTL again, and the delays start over
  h.advance(DM_MARKS_TTL_MS - 1);
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 5);
  h.advance(1);
  h.fail(new TypeError("Failed to fetch"));
  await h.store.refreshIfStale();
  h.advance(DM_MARKS_RETRY_MS[0]);
  h.list("dm3");
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 7, "the delays did not start over");
});

test(
  "a request given up counts as no answer: the next ask comes after the first delay",
  { timeout: 5_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    h.hang();
    const hung = h.store.load();
    await flush();
    t.mock.timers.tick(DM_MARKS_ATTEMPT_MS);
    await flush();
    await hung;
    h.advance(DM_MARKS_RETRY_MS[0]);
    h.list("dm1");
    const waiting = h.store.refreshIfStale();
    await flush();
    await waiting;
    assert.equal(h.calls(), 2, "a give-up held the TTL");
    assert.equal(h.store.state(), "on");
  },
);

test("offFresh holds only for this session's own off, within the TTL", async () => {
  const h = harness();
  assert.equal(h.store.offFresh(), false, "unknown");
  h.list("dm1");
  await h.store.load();
  assert.equal(h.store.offFresh(), false, "on");
  h.fail(DISABLED);
  await h.store.load();
  assert.equal(h.store.offFresh(), true);
  h.advance(DM_MARKS_TTL_MS - 1);
  assert.equal(h.store.offFresh(), true);
  h.advance(1);
  assert.equal(h.store.offFresh(), false, "older than the TTL");
  h.fail(DISABLED);
  await h.store.load();
  assert.equal(h.store.offFresh(), true, "answered again");
  h.store.reset();
  assert.equal(h.store.offFresh(), false, "after a reset");
});

test("a failed request does not keep an off fresh: a 429 leaves an off older than the TTL stale", async () => {
  const h = harness();
  h.fail(DISABLED);
  await h.store.load();
  h.advance(DM_MARKS_TTL_MS);
  h.fail({ type: "TooManyRequests", retry_after: 30_000 });
  await h.store.refreshIfStale();
  await flush();
  assert.equal(h.calls(), 2);
  assert.equal(h.store.state(), "off");
  assert.equal(h.store.offFresh(), false, "the 429 made the off fresh");
  // The send decision reads it like unknown; the screens still read off
  assert.equal(h.store.markedForSend("dm1", true), true);
  assert.equal(h.store.markedForSend("dm1", false), false);
  assert.equal(h.store.markedFor("dm1", true), false);
});

test("markedForSend: on and unknown as markedFor, a fresh off marks nothing, a stale off reads like unknown", async () => {
  const h = harness();
  assert.equal(h.store.markedForSend("dm1", true), true, "unknown, likely");
  assert.equal(h.store.markedForSend("dm1", false), false, "unknown");
  h.list("dm1");
  await h.store.load();
  assert.equal(h.store.markedForSend("dm1", false), true, "on, listed");
  assert.equal(h.store.markedForSend("dm2", true), false, "on, not listed");
  h.fail(DISABLED);
  await h.store.load();
  assert.equal(h.store.markedForSend("dm1", true), false, "fresh off");
  h.advance(DM_MARKS_TTL_MS);
  assert.equal(h.store.markedForSend("dm1", true), true, "stale off, likely");
  assert.equal(h.store.markedForSend("dm1", false), false, "stale off");
});

test(
  "confirmOff waits up to 3 s for an answer while the off is not fresh, and not at all otherwise",
  { timeout: 5_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    // Unknown, or a fresh off: at once, and nothing asked
    await h.store.confirmOff();
    assert.equal(h.calls(), 0);
    h.fail(DISABLED);
    await h.store.load();
    await h.store.confirmOff();
    assert.equal(h.calls(), 1);

    // A stale off and a request that hangs: waits, at most 3 s
    h.advance(DM_MARKS_TTL_MS);
    const gate = h.hang();
    let resolved = false;
    const waiting = h.store.confirmOff().then(() => {
      resolved = true;
    });
    await flush();
    assert.equal(h.calls(), 2, "a stale off was not asked again");
    t.mock.timers.tick(DM_MARKS_WAIT_MS - 1);
    await flush();
    assert.equal(resolved, false, "resolved before the bound");
    t.mock.timers.tick(1);
    await flush();
    assert.equal(resolved, true, "still waiting after the bound");
    await waiting;
    // No answer in time: the send reads it like unknown
    assert.equal(h.store.markedForSend("dm1", true), true);

    // The answer lands later: a list
    gate.resolve(["dm1"]);
    await flush();
    assert.equal(h.store.state(), "on");
    assert.equal(h.store.markedForSend("dm2", true), false);

    // A stale off that the server confirms: off and fresh again
    h.fail(DISABLED);
    await h.store.load();
    h.advance(DM_MARKS_TTL_MS);
    h.fail(DISABLED);
    await h.store.confirmOff();
    assert.equal(h.calls(), 4);
    assert.equal(h.store.offFresh(), true);
    assert.equal(h.store.markedForSend("dm1", true), false);
  },
);

test("a server refusal while this session's answer is off makes that off stale and asks again", async () => {
  const h = harness();
  h.fail(DISABLED);
  await h.store.load();
  assert.equal(h.store.offFresh(), true);
  h.list("dm1");
  h.store.noteServerRefusedDm("dm1");
  assert.equal(h.store.offFresh(), false, "the refusal left the off fresh");
  assert.equal(h.store.markedForSend("dm1", true), true);
  await flush();
  assert.equal(h.calls(), 2, "the refusal did not ask again");
  assert.equal(h.store.state(), "on");
  assert.equal(h.store.markedFor("dm1", false), true);
});

test("confirmOff asks nothing inside the retry delay after a request without an answer, and the send still reads the stale off like unknown", async () => {
  const h = harness();
  h.fail(DISABLED);
  await h.store.load();
  h.advance(DM_MARKS_TTL_MS);
  h.fail({ type: "TooManyRequests", retry_after: 30_000 });
  await h.store.confirmOff();
  await flush();
  assert.equal(h.calls(), 2);

  // Every send inside the delay: no request, decided at once
  for (let i = 0; i < 3; i++) {
    h.advance(1_000);
    await h.store.confirmOff();
  }
  await flush();
  assert.equal(h.calls(), 2, "a send asked inside the retry delay");
  assert.equal(h.store.offFresh(), false);
  assert.equal(h.store.markedForSend("dm1", true), true, "the send went out");

  // The delay over: the next send asks again, and its answer decides
  h.advance(DM_MARKS_RETRY_MS[0]);
  h.fail(DISABLED);
  await h.store.confirmOff();
  assert.equal(h.calls(), 3);
  assert.equal(h.store.offFresh(), true);
});

test("a server refusal while off drops a pending request: its late off does not make the off fresh again, and the chat stays marked for the send", async () => {
  const h = harness();
  h.fail(DISABLED);
  await h.store.load();
  h.advance(DM_MARKS_TTL_MS);
  // A stale off asks in the background; that request is still pending
  const early = h.hang();
  await h.store.refreshIfStale();
  await flush();
  assert.equal(h.calls(), 2);

  const fresh = h.hang();
  h.store.noteServerRefusedDm("dm1");
  await flush();
  assert.equal(h.calls(), 3, "the refusal joined the pending request");
  assert.equal(h.store.markedForSend("dm1", false), true, "not recorded");
  assert.equal(h.store.markedForSend("dm2", false), false);
  assert.equal(h.store.markedFor("dm1", true), false, "the screens read off");

  // The request sent before the refusal answers off: dropped
  early.reject(DISABLED);
  await flush();
  assert.equal(h.store.offFresh(), false, "the dropped answer counted");
  assert.equal(h.store.markedForSend("dm1", false), true);

  // The new request's answer counts, with the refusal applied over it
  fresh.resolve([]);
  await flush();
  assert.equal(h.store.state(), "on");
  assert.equal(h.store.markedFor("dm1", false), true);
});

test(
  "refreshIfStale resolves after 3 s while the request hangs; the request keeps going and its answer lands",
  { timeout: 5_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    const gate = h.hang();
    let resolved = false;
    const waiting = h.store.refreshIfStale().then(() => {
      resolved = true;
    });
    await flush();
    t.mock.timers.tick(DM_MARKS_WAIT_MS - 1);
    await flush();
    assert.equal(resolved, false, "resolved before the bound");
    t.mock.timers.tick(1);
    await flush();
    assert.equal(resolved, true, "still waiting after the bound");
    await waiting;
    assert.equal(h.store.state(), "unknown");

    // The request was not cancelled: its answer, inside the give-up time,
    // still lands.
    gate.resolve(["dm1"]);
    await flush();
    assert.equal(h.store.state(), "on");
    assert.equal(h.store.markedFor("dm1", false), true);
    assert.equal(h.calls(), 1);
  },
);

test(
  "a request still pending after the give-up time frees the slot; its late answer is dropped",
  { timeout: 5_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness();
    h.list("dm1");
    await h.store.load();
    const gate = h.hang();
    const hung = h.store.load();
    await flush();
    t.mock.timers.tick(DM_MARKS_ATTEMPT_MS);
    await flush();
    await hung;
    // A new load asks again.
    h.list("dm2");
    await h.store.load();
    assert.equal(h.calls(), 3);
    assert.equal(h.store.markedFor("dm2", false), true);
    // The given-up request answers late: dropped.
    gate.resolve(["dm1"]);
    await flush();
    assert.equal(h.store.markedFor("dm1", false), false);
    assert.equal(h.store.markedFor("dm2", false), true);
  },
);

test(
  "while off, refreshIfStale never waits; a stale off still asks, in the background",
  { timeout: 5_000 },
  async (t) => {
    const h = harness();
    h.fail(DISABLED);
    await h.store.load();
    assert.equal(h.store.state(), "off");

    // Fresh: no request.
    await h.store.refreshIfStale();
    assert.equal(h.calls(), 1);

    // Stale, and the request hangs: resolves at once, without any timer.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    h.advance(DM_MARKS_TTL_MS);
    const gate = h.hang();
    let resolved = false;
    const waiting = h.store.refreshIfStale().then(() => {
      resolved = true;
    });
    await flush();
    assert.equal(resolved, true, "a send waited while the marks are off");
    await waiting;
    assert.equal(h.calls(), 2, "a stale off did not ask again");

    // The background answer still lands: the node switched the marks on.
    gate.resolve(["dm1"]);
    await flush();
    assert.equal(h.store.state(), "on");
    assert.equal(h.store.markedFor("dm1", false), true);
  },
);

// ---- notes ------------------------------------------------------------------

test("noteSendMarked adds only while on", async () => {
  const h = harness();
  h.store.noteSendMarked("dm1");
  assert.equal(h.store.state(), "unknown");
  assert.equal(h.store.markedFor("dm1", false), false, "added while unknown");

  h.fail(DISABLED);
  await h.store.load();
  h.store.noteSendMarked("dm1");
  assert.equal(h.store.state(), "off");
  assert.equal(h.store.markedFor("dm1", false), false, "added while off");

  h.list();
  await h.store.load();
  h.store.noteSendMarked("dm1");
  assert.equal(h.store.state(), "on");
  assert.equal(h.store.markedFor("dm1", false), true);
});

test("noteServerRefusedDm adds and keeps the state; while off only the send reads the mark", async () => {
  const h = harness();
  h.store.noteServerRefusedDm("dm1");
  assert.equal(h.store.state(), "unknown");
  assert.equal(h.store.markedFor("dm1", false), true, "unknown ignored it");
  assert.equal(h.store.markedFor("dm2", false), false);

  h.list();
  await h.store.load();
  h.store.noteServerRefusedDm("dm2");
  assert.equal(h.store.state(), "on");
  assert.equal(h.store.markedFor("dm2", false), true, "on ignored it");

  h.fail(DISABLED);
  await h.store.load();
  h.store.noteServerRefusedDm("dm3");
  assert.equal(h.store.state(), "off");
  // The screens read off; the send reads the refusal
  assert.equal(h.store.markedFor("dm3", true), false);
  assert.equal(h.store.markedForSend("dm3", false), true);
  assert.equal(h.store.markedForSend("dm4", false), false);
  await flush();

  // A request pending at the refusal is dropped; the one the refusal
  // started answers, and the refusal is applied over it.
  const gate = h.hang();
  const pending = h.store.load();
  h.list();
  h.store.noteServerRefusedDm("dm4");
  gate.resolve(["dm9"]);
  await pending;
  await flush();
  assert.equal(h.store.state(), "on");
  assert.equal(h.store.markedFor("dm4", false), true, "the refusal was lost");
  assert.equal(h.store.markedFor("dm9", false), false, "a dropped answer");
});

test("noteCleared removes the mark", async () => {
  const h = harness();
  h.list("dm1", "dm2");
  await h.store.load();
  h.store.noteCleared("dm1");
  assert.equal(h.store.markedFor("dm1", true), false);
  assert.equal(h.store.markedFor("dm2", false), true);
  // Clearing a DM that is not marked changes nothing.
  h.store.noteCleared("dm9");
  assert.equal(h.store.markedFor("dm2", false), true);
});

test("a chat the server refused stays marked for the send through an answer that the marks are off, until a list answer, a clear or a reset", async () => {
  const h = harness();
  // Refused while unknown, then the marks answer off
  h.store.noteServerRefusedDm("dm1");
  h.fail(DISABLED);
  await h.store.load();
  assert.equal(h.store.offFresh(), true);
  assert.equal(h.store.markedForSend("dm1", false), true, "dropped by off");
  assert.equal(h.store.markedForSend("dm2", true), false, "another chat");
  assert.equal(h.store.markedFor("dm1", true), false, "the screens read off");

  // Refused while on, then off
  h.list();
  await h.store.load();
  assert.equal(h.store.markedForSend("dm1", false), false, "the list decides");
  h.store.noteServerRefusedDm("dm2");
  h.fail(DISABLED);
  await h.store.load();
  assert.equal(h.store.markedForSend("dm2", false), true, "dropped by off");

  // Refused while off: the request that refusal starts answers off again
  h.fail(DISABLED);
  h.store.noteServerRefusedDm("dm3");
  await flush();
  assert.equal(h.store.offFresh(), true);
  assert.equal(h.store.markedForSend("dm3", false), true, "dropped by off");
  assert.equal(h.store.markedForSend("dm2", false), true);

  // A clear takes one back; a failed request changes nothing
  h.store.noteCleared("dm2");
  assert.equal(h.store.markedForSend("dm2", false), false, "not cleared");
  h.fail(new Error("network"));
  await h.store.load();
  assert.equal(
    h.store.markedForSend("dm3", false),
    true,
    "dropped by a failure",
  );

  // A reset drops the rest
  h.store.reset();
  assert.equal(h.store.markedForSend("dm3", false), false, "kept over reset");
});

test("what is noted while a request is pending is applied over its answer", async () => {
  const h = harness();
  h.list("dm1", "dm2");
  await h.store.load();
  // The answer left the server before dm3 was marked and dm2 cleared.
  const gate = h.hang();
  const pending = h.store.load();
  h.store.noteSendMarked("dm3");
  h.store.noteCleared("dm2");
  h.store.noteServerRefusedDm("dm4");
  gate.resolve(["dm1", "dm2"]);
  await pending;
  assert.equal(h.store.markedFor("dm1", false), true);
  assert.equal(h.store.markedFor("dm2", true), false, "a clear was undone");
  assert.equal(h.store.markedFor("dm3", false), true, "a send mark was lost");
  assert.equal(h.store.markedFor("dm4", false), true, "a refusal was lost");

  // Notes belong to the request they overlapped: the next answer is the
  // server's own.
  h.list("dm1");
  await h.store.load();
  assert.equal(h.store.markedFor("dm3", false), false);
  assert.equal(h.store.markedFor("dm4", false), false);
});

test("reset goes back to unknown, empty, and drops a pending answer", async () => {
  const h = harness();
  h.list("dm1");
  await h.store.load();
  h.store.noteSendMarked("dm2");
  const gate = h.hang();
  const pending = h.store.load();
  h.store.reset();
  assert.equal(h.store.state(), "unknown");
  assert.equal(h.store.markedFor("dm1", false), false);
  assert.equal(h.store.markedFor("dm2", false), false);
  assert.equal(h.store.markedFor("dm1", true), true);

  // The old account's answer lands after the reset: dropped.
  gate.resolve(["dm1"]);
  await pending;
  await flush();
  assert.equal(h.store.state(), "unknown");
  assert.equal(h.store.markedFor("dm1", false), false);

  // The next load asks again (nothing pending, nothing fresh).
  h.list("dm5");
  await h.store.refreshIfStale();
  assert.equal(h.calls(), 3);
  assert.equal(h.store.state(), "on");
  assert.equal(h.store.markedFor("dm5", false), true);
});

test("reset after off: the next send waits for an answer again", async () => {
  const h = harness();
  h.fail(DISABLED);
  await h.store.load();
  h.store.reset();
  const gate = h.hang();
  let resolved = false;
  const waiting = h.store.refreshIfStale().then(() => {
    resolved = true;
  });
  await flush();
  assert.equal(resolved, false, "did not wait after the reset");
  gate.resolve(["dm1"]);
  await waiting;
  assert.equal(h.store.markedFor("dm1", false), true);
});

// ---- reactivity -------------------------------------------------------------

test("a late load changes markedFor read inside a memo; a clear changes it back", async () => {
  const h = harness();
  const gate = h.hang();
  const seen: boolean[] = [];
  const states: string[] = [];
  await createRoot(async (dispose) => {
    const marked = createMemo(() => h.store.markedFor("dm1", false));
    createComputed(() => seen.push(marked()));
    createComputed(() => states.push(h.store.state()));
    const pending = h.store.load();
    gate.resolve(["dm1"]);
    await pending;
    h.store.noteCleared("dm1");
    h.store.noteServerRefusedDm("dm1");
    h.store.reset();
    dispose();
  });
  assert.deepEqual(seen, [false, true, false, true, false]);
  assert.deepEqual(states, ["unknown", "on", "unknown"]);
});

test("a memo on a likely encrypted DM follows unknown -> on -> off", async () => {
  const h = harness();
  const seen: boolean[] = [];
  await createRoot(async (dispose) => {
    const marked = createMemo(() => h.store.markedFor("dm1", true));
    createComputed(() => seen.push(marked()));
    h.list("dm2");
    await h.store.load();
    h.list("dm1");
    await h.store.load();
    h.fail(DISABLED);
    await h.store.load();
    dispose();
  });
  assert.deepEqual(seen, [true, false, true, false]);
});

test("version changes with every answer, an off over an off included, and with a refusal and a reset; never with a failure", async () => {
  const h = harness();
  const seen: number[] = [];
  await createRoot(async (dispose) => {
    createComputed(() => seen.push(h.store.version()));
    h.fail(DISABLED);
    await h.store.load();
    h.fail(DISABLED);
    await h.store.load();
    h.fail(new Error("network"));
    await h.store.load();
    h.list("dm1");
    await h.store.load();
    h.list("dm1");
    await h.store.load();
    h.store.noteServerRefusedDm("dm1");
    h.store.reset();
    dispose();
  });
  // The first read, two offs, two lists, the refusal, the reset
  assert.equal(seen.length, 7, `versions seen: ${seen.join(", ")}`);
  assert.equal(new Set(seen).size, 7);
});

// ---- the app's store --------------------------------------------------------

test("the app's store is one instance and loads through the bound client", async () => {
  const store = dmMarks();
  assert.equal(dmMarks(), store);
  assert.equal(store.state(), "unknown");

  // No client bound: an ordinary failure, still unknown.
  bindDmMarksSource(undefined);
  await store.load();
  assert.equal(store.state(), "unknown");

  let asked = 0;
  bindDmMarksSource(async () => {
    asked++;
    return ["dm1"];
  });
  await store.load();
  assert.equal(asked, 1);
  assert.equal(store.markedFor("dm1", false), true);

  // The app's store knows the marks' FeatureDisabled.
  bindDmMarksSource(() => Promise.reject(DISABLED));
  await store.load();
  assert.equal(store.state(), "off");

  store.reset();
  bindDmMarksSource(undefined);
  assert.equal(store.state(), "unknown");
});

// ---- wiring -----------------------------------------------------------------

const CLIENT_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function source(relative: string, override: string | undefined): string {
  return readFileSync(override ?? join(CLIENT_ROOT, relative), "utf8");
}

/** Index just past the brace that closes the one opened at `open` */
function closeBrace(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    if (src[i] === "}" && --depth === 0) return i + 1;
  }
  assert.fail("unbalanced braces");
}

/** Drop comments, so a mention in prose is not a call */
function stripComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

test("module: no signal is made while the module loads", () => {
  const src = stripComments(
    source("components/client/dmMarks.ts", process.env.DM_MARKS_TS),
  );
  const open = src.indexOf("export function createDmMarks(");
  assert.ok(open >= 0, "no createDmMarks");
  const body = src.slice(open, closeBrace(src, src.indexOf("{", open)));
  const outside = src.replace(body, "");
  assert.equal(
    outside.includes("createSignal("),
    false,
    "createSignal is called outside createDmMarks",
  );
  assert.match(outside, /store \?\?= createDmMarks\(/);
});

test("controller: loads on every connect, without awaiting", () => {
  const src = stripComments(
    source(
      "components/client/Controller.ts",
      process.env.DM_MARKS_CONTROLLER_TS,
    ),
  );
  const start = src.indexOf("case State.Connected:");
  assert.ok(start >= 0, "no `case State.Connected:` in Controller.ts");
  const arm = src.slice(start, src.indexOf("break;", start));
  assert.ok(
    arm.includes("void dmMarks().load();"),
    "the State.Connected arm does not load the marks",
  );
  assert.equal(src.split("dmMarks().load(").length - 1, 1);
});

test("controller: every new client rebinds the source and resets the store", () => {
  const src = stripComments(
    source(
      "components/client/Controller.ts",
      process.env.DM_MARKS_CONTROLLER_TS,
    ),
  );
  const open = src.indexOf("private dispose() {");
  assert.ok(open >= 0, "no dispose() in Controller.ts");
  const body = src.slice(open, closeBrace(src, src.indexOf("{", open)));
  const made = body.indexOf("this.client = new Client(");
  assert.ok(made >= 0, "dispose() no longer makes the client");
  const after = body.slice(made);
  assert.match(
    after,
    /bindDmMarksSource\(\(\) => (\w+)\.fetchEncryptedDmMarks\(\)\);/,
    "the new client is not bound as the marks' source",
  );
  const bound = /const (\w+) = this\.client;\s*bindDmMarksSource\(\(\) => \1\./;
  assert.match(after, bound, "the source does not capture the new client");
  assert.ok(
    after.includes("dmMarks().reset();"),
    "a new client does not reset the marks",
  );
  // dispose() runs for sign-out (State.Dispose) and every new client.
  const disposeArm = src.slice(
    src.indexOf("case State.Dispose: {"),
    src.indexOf("break;", src.indexOf("case State.Dispose: {")),
  );
  assert.ok(disposeArm.includes("this.dispose();"));
});

test("opening a direct message loads the marks once per DM, without awaiting", () => {
  const src = stripComments(
    source(
      "src/interface/channels/ChannelPage.tsx",
      process.env.DM_MARKS_CHANNEL_PAGE_TSX,
    ),
  );
  assert.ok(
    src.includes('import { dmMarks } from "@revolt/client/dmMarks";'),
    "ChannelPage does not import the marks",
  );
  const open = src.indexOf("createEffect(\n    on(");
  assert.ok(open >= 0, "no keyed effect in ChannelPage");
  const effect = src.slice(open, src.indexOf("\n  );", open));
  assert.match(
    effect,
    /current\?\.type === "DirectMessage" \? current\.id : undefined/,
    "the effect is not keyed on the open DM's id",
  );
  assert.ok(
    effect.includes("if (!dmId) return;"),
    "the effect does not stop when no DM is open",
  );
  assert.ok(
    effect.includes(
      "void (marks.offFresh() ? marks.refreshIfStale() : marks.load());",
    ),
    "opening a DM does not load the marks, or loads while a fresh off holds",
  );
});
