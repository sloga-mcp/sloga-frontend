/**
 * Run with:
 *
 *     node --conditions=browser --test \
 *       components/app/interface/channels/text/chunkedFileCardView.test.ts
 *
 * Covers what `chunkedFileCardView.ts` decides for `ChunkedFileCard.tsx`:
 *
 *  V1  every `ChunkedView` status maps to its line, progress and buttons:
 *      idle offers Download (a busy give-up says so); queued and running
 *      show progress and Cancel (a busy wait is the shared busy line);
 *      paused names its reason and offers Retry only where a press can help
 *      (`confirm` says why and offers Download; `budget` only once its
 *      `retryAt` has passed, counted from the card's clock); ready offers
 *      Save, with the note of a save that did not happen; a waiting save
 *      and saving show progress and a Cancel that names the save; failed
 *      names its reason (digest = the tamper line, never a retry);
 *      unavailable names why and offers nothing. Pause, failure, busy and
 *      too-early lines are `protectedCopy.ts`'s shared transfer copy,
 *      called with the view's values;
 *  V2  `arrivedTooEarly` shows the D8 line only, with no button, whatever
 *      the view says;
 *  V3  the press handlers: Download says `confirmed: true` and nothing
 *      else; Cancel and Save never download;
 *  V4  a save that rejects gives a short note from the error's tag only,
 *      never its text; saved and dismissed give none;
 *  V5  every line has text, none carries a path, URL or token, and the
 *      clock a spent budget's wait is counted from reaches the copy.
 *
 * `@lingui/core/macro` only runs inside the build, so a module hook swaps it
 * for a stand-in `t` that fills in the values (as `protectedCopy.test.ts`
 * does). The asserted text is the source text, not a catalog lookup.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

import type { ChunkedTarget, ChunkedView } from "../../../../client/e2ee.ts";
import {
  TRANSFER_FAIL_REASONS,
  TRANSFER_PAUSE_REASONS,
} from "../../../../client/protectedTextTypes.ts";

const MACRO_STUB = "chunkedfilecardview-test:lingui-macro";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@lingui/core/macro") {
      return { url: MACRO_STUB, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === MACRO_STUB) {
      return {
        format: "module",
        shortCircuit: true,
        source: `export function t(first, ...values) {
  if (Array.isArray(first) && "raw" in first) {
    return first.reduce(
      (out, part, i) => out + part + (i < values.length ? String(values[i]) : ""),
      "",
    );
  }
  if (first !== null && typeof first === "object" && typeof first.message === "string") {
    return first.message;
  }
  throw new Error("unexpected t() call");
}`,
      };
    }
    return nextLoad(url, context);
  },
});

const VIEW_MODULE =
  process.env.CHUNKED_CARD_VIEW_TS ||
  new URL("./chunkedFileCardView.ts", import.meta.url).href;

const {
  chunkedCardModel,
  chunkedCardTaps,
  chunkedLineCopy,
  chunkedPercent,
  chunkedSaveNote,
  chunkedSaveNoteCopy,
  runChunkedSave,
} = (await import(VIEW_MODULE)) as typeof import("./chunkedFileCardView.ts");

const { transferBusyCopy, transferFailCopy, transferPauseCopy } = (await import(
  new URL("../../../../client/protectedCopy.ts", import.meta.url).href
)) as typeof import("../../../../client/protectedCopy.ts");

const D8 =
  "This file arrived before this app could open files this large. Ask the sender to send it again.";

const PAUSES = [
  "budget",
  "rate",
  "network",
  "frozen",
  "feature_off",
  "disk",
  "cancelled",
  "confirm",
  "sessions",
] as const;
const FAILS = [
  "auth",
  "bad_base",
  "gone",
  "digest",
  "too_large",
  "store_io",
  "protocol",
  "refused",
] as const;
const UNAVAILABLE = [
  "no_shell",
  "main_window_only",
  "bad_base",
  "not_on_device",
] as const;

const NOW = Date.UTC(2026, 11, 17, 18, 0, 0);

/** One view of every status and every reason. */
const EVERY_VIEW: ChunkedView[] = [
  { status: "idle", autoSkipped: null },
  { status: "idle", autoSkipped: "metered" },
  { status: "idle", autoSkipped: "over_confirm" },
  { status: "idle", autoSkipped: "budget" },
  { status: "idle", autoSkipped: "channel" },
  { status: "idle", autoSkipped: null, note: "busy" },
  { status: "queued" },
  { status: "queued", note: "busy" },
  { status: "running", phase: "rehash", done: 0, total: 200_000_000 },
  { status: "running", phase: "fetch", done: 50_000_000, total: 200_000_000 },
  { status: "running", phase: "verify", done: 200_000_000, total: 200_000_000 },
  ...PAUSES.map(
    (reason): ChunkedView => ({ status: "paused", reason, retryAfterSecs: 0 }),
  ),
  ...PAUSES.map(
    (reason): ChunkedView => ({
      status: "paused",
      reason,
      retryAfterSecs: 0,
      retryAt: NOW + 300_000,
    }),
  ),
  { status: "ready" },
  { status: "ready", saveNote: "busy" },
  { status: "ready", saveNote: "disk" },
  { status: "ready", saveNote: "failed" },
  { status: "save_queued" },
  { status: "saving", done: 0, total: 0 },
  { status: "saving", done: 1, total: 3 },
  ...FAILS.map((reason): ChunkedView => ({ status: "failed", reason })),
  ...UNAVAILABLE.map((why): ChunkedView => ({ status: "unavailable", why })),
];

const model = (view: ChunkedView) => chunkedCardModel({ view, now: NOW });
const lineOf = (view: ChunkedView) => chunkedLineCopy(model(view).line, NOW);

test("V1: idle offers Download (size) and nothing else, whatever skipped it", () => {
  for (const autoSkipped of [
    null,
    "metered",
    "over_confirm",
    "budget",
    "channel",
  ] as const) {
    const m = model({ status: "idle", autoSkipped });
    assert.deepEqual(m.actions, ["download"]);
    assert.equal(m.progress, null);
    assert.equal(m.busy, false);
    assert.equal(m.line, null);
    assert.equal(m.cancels, null);
  }
});

test("V1: a download that gave up on a busy slot says so and offers Download", () => {
  const view: ChunkedView = { status: "idle", autoSkipped: null, note: "busy" };
  const m = model(view);
  assert.deepEqual(m.actions, ["download"]);
  assert.deepEqual(m.line, { kind: "busy_gave_up" });
  assert.equal(
    lineOf(view),
    "Another file is still downloading. Try again when it's done.",
  );
});

test("V1: queued and running show progress and Cancel", () => {
  const queued = model({ status: "queued" });
  assert.deepEqual(queued.actions, ["cancel"]);
  assert.equal(queued.cancels, "download");
  assert.deepEqual(queued.progress, { percent: null });
  assert.equal(queued.busy, true);
  assert.equal(lineOf({ status: "queued" }), "Waiting to download…");
  // Waiting on a busy slot: the shared busy line
  assert.equal(lineOf({ status: "queued", note: "busy" }), transferBusyCopy());
  assert.notEqual(transferBusyCopy(), "Waiting to download…");

  const phases = {
    rehash: "Checking what was already downloaded…",
    fetch: "Downloading…",
    verify: "Verifying…",
  } as const;
  for (const phase of ["rehash", "fetch", "verify"] as const) {
    const view: ChunkedView = {
      status: "running",
      phase,
      done: 50_000_000,
      total: 200_000_000,
    };
    const m = model(view);
    assert.deepEqual(m.actions, ["cancel"]);
    assert.deepEqual(m.progress, { percent: 25 });
    assert.equal(m.busy, true);
    assert.equal(lineOf(view), phases[phase]);
  }
});

test("V1: percent is whole, clamped, and 0 without a usable total", () => {
  assert.equal(chunkedPercent(1, 3), 33);
  assert.equal(chunkedPercent(3, 3), 100);
  assert.equal(chunkedPercent(5, 3), 100);
  assert.equal(chunkedPercent(-1, 3), 0);
  assert.equal(chunkedPercent(1, 0), 0);
  assert.equal(chunkedPercent(1, Number.NaN), 0);
  assert.equal(chunkedPercent("1", 3), 0);
});

test("V1: paused names its reason; Retry only where a press can help", () => {
  // frozen and feature_off too: native refuses again if they still hold;
  // sessions: the server's upload cap frees as other uploads finish
  const retry = new Set([
    "rate",
    "network",
    "disk",
    "cancelled",
    "frozen",
    "feature_off",
    "sessions",
  ]);
  for (const reason of PAUSES) {
    const view: ChunkedView = { status: "paused", reason, retryAfterSecs: 0 };
    const m = model(view);
    assert.equal(m.progress, null, reason);
    assert.equal(m.busy, false, reason);
    assert.equal(lineOf(view), transferPauseCopy(reason, 0, NOW), reason);
    if (reason === "confirm") {
      // native wanted a press: it says why and offers Download
      assert.deepEqual(m.actions, ["download"], reason);
      assert.equal(m.tone, "card", reason);
      continue;
    }
    assert.deepEqual(m.actions, retry.has(reason) ? ["retry"] : [], reason);
    assert.equal(m.tone, "quiet", reason);
  }
  // native's wait reaches the copy
  assert.equal(
    lineOf({ status: "paused", reason: "budget", retryAfterSecs: 600 }),
    transferPauseCopy("budget", 600, NOW),
  );
});

test("V1: a spent budget offers Retry only once its retryAt has passed", () => {
  const at = NOW + 2 * 3_600_000;
  const budget: ChunkedView = {
    status: "paused",
    reason: "budget",
    retryAfterSecs: 0,
    retryAt: at,
  };
  const before = chunkedCardModel({ view: budget, now: at - 1 });
  assert.deepEqual(before.actions, []);
  const after = chunkedCardModel({ view: budget, now: at });
  assert.deepEqual(after.actions, ["retry"]);
  assert.deepEqual(
    chunkedCardModel({ view: budget, now: at + 60_000 }).actions,
    ["retry"],
  );
  // No retryAt: never a Retry for a budget
  assert.deepEqual(
    chunkedCardModel({
      view: { status: "paused", reason: "budget", retryAfterSecs: 0 },
      now: at + 86_400_000,
    }).actions,
    [],
  );
});

test("V1: the wait counts down from retryAt on the card's clock", () => {
  const at = NOW + 2 * 3_600_000;
  const view: ChunkedView = {
    status: "paused",
    reason: "budget",
    retryAfterSecs: 7200,
    retryAt: at,
  };
  const lineAt = (now: number) =>
    chunkedLineCopy(chunkedCardModel({ view, now }).line, now);
  assert.equal(lineAt(NOW), transferPauseCopy("budget", 7200, NOW));
  // An hour later the copy says an hour less, without a new view
  assert.equal(
    lineAt(NOW + 3_600_000),
    transferPauseCopy("budget", 3600, NOW + 3_600_000),
  );
  assert.notEqual(lineAt(NOW), lineAt(NOW + 3_600_000));
  // Past it: the shortest wait, never a negative one
  assert.equal(lineAt(at + 5_000), transferPauseCopy("budget", 1, at + 5_000));
});

test("V1: ready offers Save, with the note of a save that did not happen", () => {
  const ready = model({ status: "ready" });
  assert.deepEqual(ready.actions, ["save"]);
  assert.equal(ready.progress, null);
  assert.equal(ready.line, null);
  for (const note of ["busy", "disk", "failed"] as const) {
    const view: ChunkedView = { status: "ready", saveNote: note };
    assert.deepEqual(model(view).actions, ["save"], note);
    assert.equal(lineOf(view), chunkedSaveNoteCopy(note), note);
  }
});

test("V1: a waiting save and saving show progress and a Cancel for the save", () => {
  const waiting = model({ status: "save_queued" });
  assert.deepEqual(waiting.actions, ["cancel"]);
  assert.equal(waiting.cancels, "save");
  assert.deepEqual(waiting.progress, { percent: null });
  assert.equal(waiting.busy, true);
  assert.equal(lineOf({ status: "save_queued" }), "Waiting to save…");

  const saving = model({ status: "saving", done: 1, total: 4 });
  assert.deepEqual(saving.actions, ["cancel"]);
  assert.equal(saving.cancels, "save");
  assert.deepEqual(saving.progress, { percent: 25 });
  assert.equal(saving.busy, true);
  assert.equal(lineOf({ status: "saving", done: 1, total: 4 }), "Saving…");
  // The picker is open: no total yet, an unmeasured bar
  assert.deepEqual(model({ status: "saving", done: 0, total: 0 }).progress, {
    percent: null,
  });
});

test("V1: failed names its reason; digest is the tamper line and never retried", () => {
  const retry = new Set(["auth", "store_io", "protocol"]);
  for (const reason of FAILS) {
    const view: ChunkedView = { status: "failed", reason };
    const m = model(view);
    assert.equal(m.progress, null, reason);
    assert.deepEqual(m.actions, retry.has(reason) ? ["retry"] : [], reason);
    assert.equal(m.tone, reason === "digest" ? "error" : "problem", reason);
    assert.equal(lineOf(view), transferFailCopy(reason), reason);
  }
});

test("V1: the reason lists are native's; sessions is retried, refused never", () => {
  // A word native adds must be decided here, not fall to a default.
  assert.deepEqual([...PAUSES], [...TRANSFER_PAUSE_REASONS]);
  assert.deepEqual([...FAILS], [...TRANSFER_FAIL_REASONS]);
  const paused = model({
    status: "paused",
    reason: "sessions",
    retryAfterSecs: 30,
  });
  assert.deepEqual(paused.actions, ["retry"]);
  assert.equal(paused.tone, "quiet");
  // The server turned this sender or these recipients away: no press helps.
  const refused = model({ status: "failed", reason: "refused" });
  assert.deepEqual(refused.actions, []);
  assert.equal(refused.tone, "problem");
});

test("V1: unavailable names why and offers nothing", () => {
  const copy = {
    main_window_only: "Open in the main window to download this file.",
    bad_base: transferFailCopy("bad_base"),
    no_shell: "Download this file in the Sloga app.",
    // in the app, on a device that cannot (iOS channel files, an old bridge)
    not_on_device: "This file can't be downloaded on this device yet.",
  };
  for (const why of UNAVAILABLE) {
    const view: ChunkedView = { status: "unavailable", why };
    const m = model(view);
    assert.deepEqual(m.actions, [], why);
    assert.equal(m.progress, null, why);
    assert.equal(lineOf(view), copy[why], why);
  }
});

test("V2: arrivedTooEarly shows the D8 line only, never a button or a bar", () => {
  for (const view of EVERY_VIEW) {
    const m = chunkedCardModel({ view, arrivedTooEarly: true, now: NOW });
    assert.deepEqual(m.actions, [], JSON.stringify(view));
    assert.equal(m.progress, null, JSON.stringify(view));
    assert.equal(chunkedLineCopy(m.line, NOW), D8, JSON.stringify(view));
  }
  // only `true` counts
  const idle: ChunkedView = { status: "idle", autoSkipped: null };
  assert.deepEqual(
    chunkedCardModel({ view: idle, arrivedTooEarly: false }).actions,
    ["download"],
  );
  assert.equal(chunkedLineCopy(model(idle).line, NOW), null);
});

function fakeBridge() {
  const calls: { method: string; args: unknown[] }[] = [];
  return {
    calls,
    bridge: {
      chunkedDownload: (...args: unknown[]) => {
        calls.push({ method: "chunkedDownload", args });
      },
      chunkedCancel: (...args: unknown[]) => {
        calls.push({ method: "chunkedCancel", args });
      },
      chunkedSave: (...args: unknown[]) => {
        calls.push({ method: "chunkedSave", args });
        return Promise.resolve("saved" as const);
      },
    },
  };
}

test("V3: the Download press says confirmed: true; nothing else downloads", async () => {
  const target: ChunkedTarget = {
    kind: "channel",
    channelId: "C",
    messageId: "M",
    idx: 2,
  };
  const { calls, bridge } = fakeBridge();
  const taps = chunkedCardTaps(bridge as never, target);
  assert.equal(calls.length, 0, "building the handlers calls nothing");

  taps.download();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "chunkedDownload");
  assert.equal(calls[0].args.length, 2);
  assert.equal(calls[0].args[0], target);
  assert.deepEqual(calls[0].args[1], { confirmed: true });
  assert.deepEqual(Object.keys(calls[0].args[1] as object), ["confirmed"]);

  taps.cancel();
  assert.deepEqual(calls[1], { method: "chunkedCancel", args: [target] });
  assert.equal(await taps.save(), "saved");
  assert.deepEqual(calls[2], { method: "chunkedSave", args: [target] });
  assert.equal(
    calls.filter((c) => c.method === "chunkedDownload").length,
    1,
    "only the Download press downloads",
  );
});

test("V4: a rejected save gives a note from its tag only", async () => {
  assert.equal(await runChunkedSave(() => Promise.resolve("saved")), null);
  assert.equal(await runChunkedSave(() => Promise.resolve("dismissed")), null);
  assert.equal(
    await runChunkedSave(() => Promise.reject({ type: "busy" })),
    "busy",
  );
  assert.equal(chunkedSaveNote({ type: "transfer_busy" }), "busy");
  assert.equal(chunkedSaveNote('{"type":"busy"}'), "busy");
  assert.equal(
    chunkedSaveNote({
      type: "transfer_paused",
      reason: "disk",
      retry_after_secs: 0,
    }),
    "disk",
  );
  assert.equal(
    chunkedSaveNote({ type: "transfer_paused", reason: "network" }),
    "failed",
  );
  const leaky = new Error("open /home/u/Downloads/x.bin?token=abc failed");
  assert.equal(await runChunkedSave(() => Promise.reject(leaky)), "failed");
  assert.equal(chunkedSaveNote("not json /tmp/x"), "failed");
  assert.equal(chunkedSaveNote(null), "failed");
  for (const note of ["busy", "disk", "failed"] as const) {
    const text = chunkedSaveNoteCopy(note);
    assert.ok(text.length > 0);
    assert.ok(!text.includes("/home") && !text.includes("token="), note);
  }
});

test("V5: every line has text and carries no path, URL or token", () => {
  for (const view of EVERY_VIEW) {
    const text = lineOf(view);
    if (model(view).line === null) {
      assert.equal(text, null, JSON.stringify(view));
      continue;
    }
    assert.ok(text && text.trim().length > 0, JSON.stringify(view));
    assert.doesNotMatch(text, /https?:|\/\/|token|[A-Za-z]:\\|\/home\//i);
  }
});

test("V5: a spent budget's wait is counted from the clock the card gives", () => {
  // 18:00 and 23:00 UTC with no wait from native: the next UTC day is six
  // hours, then one hour away, and the line follows the clock it is given
  const budget: ChunkedView = {
    status: "paused",
    reason: "budget",
    retryAfterSecs: 0,
  };
  const later = Date.UTC(2026, 11, 17, 23, 0, 0);
  const at6 = chunkedLineCopy(model(budget).line, NOW);
  const at1 = chunkedLineCopy(model(budget).line, later);
  assert.equal(at6, transferPauseCopy("budget", 0, NOW));
  assert.equal(at1, transferPauseCopy("budget", 0, later));
  assert.notEqual(at6, at1);
});
