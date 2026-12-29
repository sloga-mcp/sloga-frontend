// Spec for `protectedAttachmentView.ts` (S3 lane F1i, design 7.7.14 / 9.2):
// what a received channel file shows and may do.
//
// Run: node --conditions=browser --test \
//   components/app/interface/channels/text/protectedAttachmentView.test.ts
// `PROTECTED_ATTACHMENT_VIEW_TS=<path>` runs another copy (named controls);
// `PROTECTED_ENV_TS=<path>` reads the size block of another env.ts.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { ProtectedAttachmentError } from "../../../../client/protectedAttachmentBridge.ts";
import { PROTECTED_FILE_STATES } from "../../../../client/protectedAttachmentPolicy.ts";
import { PROTECTED_SHIELD_STATES } from "../../../../client/protectedShield.ts";
import type { FileMeta } from "../../../../client/protectedTextTypes.ts";
import type {
  FileAttempt,
  FileHold,
  FileRefusal,
  FileWork,
} from "./protectedAttachmentView.ts";

const {
  AUTO_FETCHES_MAX,
  ProtectedFileAttempts,
  afterFetch,
  afterFetchError,
  autoFetchWanted,
  chunkedActive,
  chunkedShow,
  fetchHeldMs,
  fetchIsRetry,
  fetchOffered,
  fileAttemptKey,
  fileAttemptsOf,
  fileHold,
  fileTone,
  fileUsable,
  nextWakeMs,
  protectedFetchAllowed,
  protectedFileName,
  protectedFileRows,
  protectedFilesMode,
  protectedPreviewKind,
  recheckAfter,
  refusalTone,
  saveOffered,
  shownRefusal,
  shownState,
} = (await import(
  process.env.PROTECTED_ATTACHMENT_VIEW_TS
    ? pathToFileURL(process.env.PROTECTED_ATTACHMENT_VIEW_TS).href
    : new URL("./protectedAttachmentView.ts", import.meta.url).href
)) as typeof import("./protectedAttachmentView.ts");

/**
 * The component's size inputs, from the real `e2eeSizes.ts` (which env.ts
 * re-exports): its E2EE size block is lifted out of the source with its
 * types stripped, so `PROTECTED_ENV_TS` may name a copy of either file.
 */
function sizeBlock(src: string): string {
  const start = src.indexOf("export const E2EE_CHUNKED_THRESHOLD");
  assert.ok(start >= 0, "sizes: no E2EE_CHUNKED_THRESHOLD");
  const fn = src.indexOf("export function isChunkedSize(", start);
  assert.ok(fn > start, "sizes: no isChunkedSize after the constants");
  const end = src.indexOf("\n}\n", fn);
  assert.ok(end > fn, "sizes: isChunkedSize is not closed");
  return src.slice(start, end + 2);
}
const { E2EE_STREAMED_CEILING, isChunkedSize } = (await import(
  "data:text/javascript," +
    encodeURIComponent(
      stripTypeScriptTypes(
        sizeBlock(
          readFileSync(
            process.env.PROTECTED_ENV_TS ||
              new URL("../../../../common/lib/e2eeSizes.ts", import.meta.url),
            "utf8",
          ),
        ),
      ),
    )
)) as { E2EE_STREAMED_CEILING: number; isChunkedSize: (n: unknown) => boolean };
/** What the component passes for a file of this size. */
const sizeInputs = (size: number) => ({
  chunked: isChunkedSize(size),
  overCeiling: !(size <= E2EE_STREAMED_CEILING),
});

const meta = (over: Partial<FileMeta> = {}): FileMeta => ({
  idx: 0,
  name: "a.png",
  mime: "image/png",
  size: 10,
  state: "pending",
  ...over,
});
const UNSUPPORTED = { state: "failed", fail_reason: "unsupported" };
const IDLE: FileWork = { kind: "idle" };
const FRESH: FileAttempt = {
  work: IDLE,
  autos: 0,
  answered: false,
  limited: false,
  day: null,
};
const DAY = 86_400_000;
/** Noon of UTC day 100. */
const NOON = 100.5 * DAY;
const show = (
  file: FileMeta,
  work: FileWork = IDLE,
  mobileShell = false,
  hold: FileHold | null = null,
  over: Partial<FileAttempt> = {},
  now = NOON,
  chunked = false,
) =>
  shownState({
    file,
    attempt: { ...FRESH, work, ...over },
    mobileShell,
    hold,
    now,
    chunked,
  });
const unavailable = () => meta({ state: "failed", fail_reason: "unavailable" });
const bridgeError = (
  failure: ConstructorParameters<typeof ProtectedAttachmentError>[0],
) => new ProtectedAttachmentError(failure);

/** A refused fetch, as the component holds it. */
function refusalOf(error: unknown, now = 1000): FileRefusal {
  const work = afterFetchError(error, now);
  assert.equal(work.kind, "refused");
  return work as FileRefusal;
}

test("rows: at most five, a usable idx each, never one idx twice", () => {
  const five = [0, 1, 2, 3, 4].map((idx) => meta({ idx }));
  assert.deepEqual(
    protectedFileRows([...five, meta({ idx: 5 })]).map((f) => f.idx),
    [0, 1, 2, 3, 4],
  );
  assert.deepEqual(
    protectedFileRows([
      meta({ idx: 2 }),
      meta({ idx: 2, name: "second" }),
      meta({ idx: -1 }),
      meta({ idx: 1.5 }),
      { ...meta({ idx: 3 }), name: 7 },
      { ...meta({ idx: 3 }), state: undefined },
      null,
      "x",
      meta({ idx: 0 }),
    ]).map((f) => [f.idx, f.name]),
    [
      [2, "a.png"],
      [0, "a.png"],
    ],
  );
  for (const bad of [undefined, null, {}, "x", 5]) {
    assert.deepEqual(protectedFileRows(bad), []);
  }
});

test("mode: the note without the file plane and for S2-era unsupported files", () => {
  const files = [meta()];
  assert.equal(protectedFilesMode({ files }, true), "files");
  assert.equal(protectedFilesMode({ files }, null), "files");
  assert.equal(protectedFilesMode({ files }, false), "note");
  const s2 = [meta(UNSUPPORTED), meta({ idx: 1, ...UNSUPPORTED })];
  assert.equal(protectedFilesMode({ files: s2 }, true), "note");
  assert.equal(protectedFilesMode({ files: s2 }, null), "note");
  // One unsupported file among others is its own row.
  assert.equal(
    protectedFilesMode({ files: [...s2, meta({ idx: 2 })] }, true),
    "files",
  );
  assert.equal(protectedFilesMode({}, true), "note");
  assert.equal(protectedFilesMode({ files: [] }, true), "note");
});

test("names: text only, controls and bidi dropped, never empty", () => {
  const ch = (...codes: number[]) => String.fromCodePoint(...codes);
  const RLO = ch(0x202e);
  assert.equal(protectedFileName("photo.png"), "photo.png");
  assert.equal(protectedFileName(`song${RLO}3pm.exe`), "song3pm.exe");
  assert.equal(
    protectedFileName(`a${ch(0, 7, 0x9f)}b${ch(0x2066)}c${ch(0x200f, 0x061c)}`),
    "abc",
  );
  assert.equal(protectedFileName(ch(0x202e, 0x2069)), "attachment");
  assert.equal(protectedFileName(""), "attachment");
});

test("preview: exactly the types native serves as themselves", () => {
  for (const [mime, kind] of [
    ["image/png", "image"],
    ["image/gif", "image"],
    ["video/mp4", "video"],
    ["audio/ogg", "audio"],
    ["image/svg+xml", null],
    ["application/pdf", null],
    ["text/html", null],
    ["application/octet-stream", null],
    ["IMAGE/PNG", null],
    ["", null],
    ["imagex/png", null],
  ] as const) {
    assert.equal(protectedPreviewKind(mime), kind, mime);
  }
});

test("state: native's, with unknown states and reasons failed", () => {
  assert.equal(show(meta()), "pending");
  assert.equal(show(meta(), { kind: "busy" }), "downloading");
  assert.equal(show(meta({ state: "ready" })), "ready");
  // A fetch in flight never hides a verdict.
  assert.equal(show(meta({ state: "ready" }), { kind: "busy" }), "ready");
  assert.equal(show(meta({ state: "expired" })), "unavailable");
  for (const reason of [
    "unavailable",
    "unsupported",
    "too_large",
    "malformed",
    "conflict",
  ]) {
    assert.equal(
      show(meta({ state: "failed", fail_reason: reason })),
      reason,
      reason,
    );
  }
  assert.equal(show(meta({ state: "failed" })), "failed");
  assert.equal(
    show(meta({ state: "failed", fail_reason: "from_the_future" })),
    "failed",
  );
  assert.equal(show(meta({ state: "teleported" })), "failed");
});

test("state: a file Android could neither show nor save says so, and is not fetched", () => {
  const zip = { mime: "application/zip" };
  assert.equal(fileUsable("application/zip", true), false);
  assert.equal(fileUsable("application/zip", false), true);
  assert.equal(fileUsable("image/png", true), true);
  // known undecodable there, whatever the case or the parameters
  for (const mime of ["image/heic", "IMAGE/HEIC", "image/tiff; a=b"]) {
    assert.equal(fileUsable(mime, true), false, mime);
    assert.equal(fileUsable(mime, false), true, mime);
  }
  // played by sniffing, so not known
  assert.equal(fileUsable("video/quicktime", true), true);
  for (const state of ["pending", "ready"]) {
    assert.equal(
      show(meta({ ...zip, state }), IDLE, true),
      "type_unsupported",
      state,
    );
    assert.equal(
      show(meta({ mime: "image/heic", state }), IDLE, true, "not_ready"),
      "type_unsupported",
    );
    assert.equal(show(meta({ ...zip, state }), IDLE, false), state);
  }
  assert.equal(
    show(
      meta({ ...zip, state: "failed", fail_reason: "conflict" }),
      IDLE,
      true,
    ),
    "conflict",
  );
});

test("lazy: only a pending file, on screen, with the file plane, in a channel that may fetch", () => {
  const yes = {
    state: "pending",
    available: true,
    allowed: true,
    visible: true,
    attempt: FRESH,
    chunked: false,
  } as const;
  assert.equal(autoFetchWanted(yes), true);
  assert.equal(autoFetchWanted({ ...yes, visible: false }), false);
  assert.equal(autoFetchWanted({ ...yes, available: null }), false);
  assert.equal(autoFetchWanted({ ...yes, available: false }), false);
  for (const allowed of [false, undefined, null, 1]) {
    assert.equal(
      autoFetchWanted({ ...yes, allowed: allowed as boolean }),
      false,
    );
  }
  for (const state of PROTECTED_FILE_STATES) {
    assert.equal(
      autoFetchWanted({ ...yes, state }),
      state === "pending",
      state,
    );
  }
  // answered once in this session, or started often enough
  assert.equal(
    autoFetchWanted({ ...yes, attempt: { ...FRESH, answered: true } }),
    false,
  );
  for (const [autos, want] of [
    [0, true],
    [AUTO_FETCHES_MAX - 1, true],
    [AUTO_FETCHES_MAX, false],
  ] as const) {
    assert.equal(
      autoFetchWanted({ ...yes, attempt: { ...FRESH, autos } }),
      want,
    );
  }
});

test("M7: a file above the chunked floor is never fetched on its own", () => {
  const yes = {
    state: "pending",
    available: true,
    allowed: true,
    visible: true,
    attempt: FRESH,
  } as const;
  // the floor itself is a one-shot file: unchanged
  assert.equal(
    autoFetchWanted({ ...yes, chunked: isChunkedSize(90_000_000) }),
    true,
  );
  assert.equal(
    autoFetchWanted({ ...yes, chunked: isChunkedSize(90_000_001) }),
    false,
  );
  for (const state of PROTECTED_FILE_STATES) {
    assert.equal(autoFetchWanted({ ...yes, state, chunked: true }), false);
  }
  // anything but a literal false is chunked
  for (const chunked of [undefined, null, 1, "false"]) {
    assert.equal(
      autoFetchWanted({ ...yes, chunked: chunked as unknown as boolean }),
      false,
      String(chunked),
    );
  }
});

test("chunked: size alone sends a file to the card, never its type", () => {
  const big = 90_000_001;
  const at = (
    file: FileMeta,
    over: Partial<Parameters<typeof chunkedShow>[0]> = {},
  ) =>
    chunkedShow({
      ...sizeInputs(file.size),
      file,
      available: true,
      hold: null,
      ...over,
    });
  const tooLarge = (size: number) =>
    meta({ size, state: "failed", fail_reason: "too_large" });

  // at or under the floor: not this path, whatever the state
  for (const size of [10, 90_000_000]) {
    for (const state of ["pending", "ready"]) {
      assert.equal(at(meta({ size, state })), null, `${size} ${state}`);
    }
    assert.equal(at(tooLarge(size)), null, `${size} too_large`);
  }
  // above it: the card, for any type
  for (const mime of ["image/png", "video/mp4", "application/zip", ""]) {
    for (const state of ["pending", "ready"]) {
      assert.equal(at(meta({ size: big, mime, state })), "card", mime);
    }
  }
  // what is on the device opens in a hold; nothing is fetched in one
  for (const hold of [
    "not_ready",
    "downloads_frozen",
    "deleted",
    "deleting",
  ] as const) {
    assert.equal(at(meta({ size: big, state: "ready" }), { hold }), "card");
    assert.equal(at(meta({ size: big }), { hold }), "row", hold);
  }
  // no buttons until the shell says it has the file plane
  for (const available of [null, false]) {
    for (const state of ["pending", "ready"]) {
      assert.equal(at(meta({ size: big, state }), { available }), "row");
    }
  }
  // a verdict from a build that could not take it, up to the ceiling only
  for (const size of [big, 10_000_000_000, E2EE_STREAMED_CEILING]) {
    assert.equal(at(tooLarge(size)), "arrived_too_early", String(size));
    assert.equal(at(tooLarge(size), { available: null }), "arrived_too_early");
  }
  assert.equal(at(tooLarge(E2EE_STREAMED_CEILING + 1)), "row");
  assert.equal(
    at(meta({ size: E2EE_STREAMED_CEILING + 1, state: "pending" })),
    "row",
  );
  // every other verdict keeps its own line and no button
  for (const file of [
    meta({ size: big, state: "failed", fail_reason: "unavailable" }),
    meta({ size: big, state: "failed", fail_reason: "malformed" }),
    meta({ size: big, state: "failed", fail_reason: "conflict" }),
    meta({ size: big, state: "failed", fail_reason: "unsupported" }),
    meta({ size: big, state: "failed" }),
    meta({ size: big, state: "expired" }),
    meta({ size: big, state: "teleported" }),
  ]) {
    assert.equal(at(file), "row", JSON.stringify(file));
  }
  // anything but a literal false is chunked
  assert.equal(
    at(meta({ size: 10 }), { chunked: undefined as unknown as boolean }),
    "card",
  );
});

test("chunked: a card whose download or save waits or runs stays a card", () => {
  const big = 90_000_001;
  const at = (
    file: FileMeta,
    over: Partial<Parameters<typeof chunkedShow>[0]> = {},
  ) =>
    chunkedShow({
      ...sizeInputs(file.size),
      file,
      available: true,
      hold: null,
      ...over,
    });
  const pending = meta({ size: big, state: "pending" });
  // A hold starts, or the file plane goes, mid-download: Cancel stays
  for (const hold of ["not_ready", "downloads_frozen", "deleted"] as const) {
    assert.equal(at(pending, { hold }), "row", `idle ${hold}`);
    assert.equal(at(pending, { hold, active: true }), "card", hold);
  }
  for (const available of [null, false]) {
    assert.equal(at(pending, { available }), "row");
    assert.equal(at(pending, { available, active: true }), "card");
  }
  // Only a literal true, and never past what decides first
  for (const active of [false, undefined, 1, "true"]) {
    assert.equal(
      at(pending, { hold: "not_ready", active: active as boolean }),
      "row",
      String(active),
    );
  }
  assert.equal(at(meta({ size: 10 }), { active: true }), null);
  const huge = meta({ size: E2EE_STREAMED_CEILING + 1, state: "pending" });
  assert.equal(at(huge, { active: true }), "row");
  const early = meta({ size: big, state: "failed", fail_reason: "too_large" });
  assert.equal(at(early, { active: true }), "arrived_too_early");
});

test("chunkedActive: queued, running, a waiting save and saving", () => {
  for (const status of ["queued", "running", "save_queued", "saving"]) {
    assert.equal(chunkedActive(status), true, status);
  }
  for (const status of [
    "idle",
    "paused",
    "ready",
    "failed",
    "unavailable",
    undefined,
    "",
  ]) {
    assert.equal(chunkedActive(status), false, String(status));
  }
});

test("chunked: the row of a large file reads no type, on any shell", () => {
  const zip = meta({ size: 90_000_001, mime: "application/zip" });
  const big = (hold: FileHold | null) =>
    show(zip, IDLE, true, hold, {}, NOON, true);
  assert.equal(big(null), "pending");
  assert.equal(big("not_ready"), "not_ready");
  assert.equal(
    show({ ...zip, state: "ready" }, IDLE, true, null, {}, NOON, true),
    "ready",
  );
  // unchanged under the floor
  assert.equal(show(zip, IDLE, true), "type_unsupported");
});

test("H1: the channel's answer is the bridge's literal true; without one nothing may fetch", () => {
  const asked: string[] = [];
  const bridge = (answer: unknown) => ({
    yes: answer,
    // reads `this`, as the bridge does
    protectedFetchAllowed(id: string) {
      asked.push(id);
      return this.yes;
    },
  });
  assert.equal(protectedFetchAllowed(bridge(true), "C"), true);
  assert.deepEqual(asked, ["C"]);
  for (const answer of [false, undefined, null, 1, "true", {}]) {
    assert.equal(protectedFetchAllowed(bridge(answer), "C"), false);
  }
  for (const none of [undefined, null, {}, { protectedFetchAllowed: true }]) {
    assert.equal(protectedFetchAllowed(none, "C"), false);
  }
});

test("H1: not allowed is one calm line; a stopped tank has its own; nothing is offered", () => {
  const shield = (state: string, notice: string | null = null) =>
    ({ state, notice }) as never;
  const hold = (allowed: boolean, s: never | null = null) =>
    fileHold({ allowed, shield: s });
  assert.equal(hold(true), null);
  assert.equal(hold(true, shield("protected")), null);
  assert.equal(hold(false), "not_ready");
  for (const state of PROTECTED_SHIELD_STATES) {
    const want = state === "frozen" ? "downloads_frozen" : "not_ready";
    assert.equal(hold(false, shield(state, state)), want, state);
  }
  const frozen = shield("frozen", "tank_frozen");
  const deleted = shield("frozen", "tank_deleted");
  for (const allowed of [true, false]) {
    assert.equal(hold(allowed, frozen), "downloads_frozen");
    assert.equal(hold(allowed, deleted), "deleted");
    // A Protected server that is over: its files go later than its state
    for (const cause of [
      "server_expired",
      "server_terminated",
      "server_stopped",
    ]) {
      const over = { state: "frozen", notice: "tank_deleted", cause } as never;
      assert.equal(hold(allowed, over), "deleting", cause);
    }
    // Closed by Sloga: the files go, whatever the notice is called
    const closed = {
      state: "frozen",
      notice: "tank_frozen",
      cause: "server_terminated",
    } as never;
    assert.equal(hold(allowed, closed), "deleting");
    const paused = {
      state: "frozen",
      notice: "tank_frozen",
      cause: "server_frozen",
    } as never;
    assert.equal(hold(allowed, paused), "downloads_frozen");
  }

  for (const h of [
    "not_ready",
    "downloads_frozen",
    "deleted",
    "deleting",
  ] as const) {
    assert.equal(show(meta(), IDLE, false, h), h);
    assert.equal(fileTone(h), "quiet");
    // what is on the device already still opens (D-8)
    assert.equal(show(meta({ state: "ready" }), IDLE, false, h), "ready");
    assert.equal(
      show(meta({ state: "failed", fail_reason: "conflict" }), IDLE, false, h),
      "conflict",
    );
    for (const allowed of [true, false]) {
      assert.equal(
        fetchOffered({
          state: h,
          available: true,
          allowed,
          refusal: null,
          attempt: FRESH,
          now: NOON,
        }),
        false,
        h,
      );
    }
  }
  // purged files say so, whatever native last said of them
  assert.equal(show(unavailable(), IDLE, false, "deleted"), "deleted");
  // Native's verdict is not the server's word that this file is gone; its
  // own answer to a fetch is
  assert.equal(show(unavailable(), IDLE, false, "deleting"), "deleting");
  const lacks = afterFetch(meta(), meta({ state: "pending" })).work;
  assert.equal(show(meta(), lacks, false, "deleting"), "deleted");
  const failed = afterFetch(meta(), null).work;
  assert.equal(show(meta(), failed, false, "deleting"), "deleting");
  assert.equal(show(unavailable(), IDLE, false, "not_ready"), "unavailable");
  // a refusal from before is not the line then
  assert.equal(shownRefusal("not_ready", refusalOf({})), null);
});

test("H1: the bridge's own not_ready asks nothing, uses nothing up, and never loops", () => {
  const tries = new ProtectedFileAttempts();
  const notReady = bridgeError({ code: "not_ready" } as never);
  tries.started("k", false);
  assert.equal(tries.get("k").autos, 1);
  tries.rejected("k", notReady, false, false, NOON);
  assert.deepEqual(tries.get("k"), { ...FRESH, work: { kind: "waiting" } });
  // shown as waiting; no auto fetch while it is, a press still may
  assert.equal(show(meta(), { kind: "waiting" }), "not_ready");
  const at = {
    state: "not_ready",
    available: true,
    allowed: true,
    attempt: tries.get("k"),
  } as const;
  assert.equal(
    autoFetchWanted({ ...at, visible: true, chunked: false }),
    false,
  );
  assert.equal(fetchOffered({ ...at, refusal: null, now: NOON }), true);
  assert.equal(
    fetchOffered({ ...at, allowed: false, refusal: null, now: NOON }),
    false,
  );
  // the channel is ready again
  tries.ready("k");
  assert.deepEqual(tries.get("k"), FRESH);
  // a pressed one gives back nothing it did not take
  tries.started("k", false);
  tries.rejected("k", bridgeError({ code: "aborted" }), false, false, NOON);
  tries.started("k", true);
  tries.rejected("k", notReady, true, false, NOON);
  assert.equal(tries.get("k").autos, 1);
  // ready() leaves any other work alone
  tries.rejected("k", bridgeError({ code: "network" }), true, false, NOON);
  const before = tries.get("k");
  tries.ready("k");
  assert.equal(tries.get("k"), before);
});

test("H1: the day's limit is its own state that day, and a press the next", () => {
  for (const reach of [
    (t: InstanceType<typeof ProtectedFileAttempts>) =>
      t.resolved("k", afterFetch(meta(), unavailable()), NOON),
    (t: InstanceType<typeof ProtectedFileAttempts>) =>
      t.rejected("k", bridgeError({ code: "refetch_limit" }), true, true, NOON),
  ]) {
    const tries = new ProtectedFileAttempts();
    tries.started("k", true);
    reach(tries);
    const attempt = tries.get("k");
    assert.equal(attempt.limited, true);
    assert.equal(attempt.day, 100);
    const at = (now: number, hold: FileHold | null = null) =>
      shownState({
        file: unavailable(),
        attempt,
        mobileShell: false,
        hold,
        now,
        chunked: false,
      });
    const offered = (now: number, allowed = true) =>
      fetchOffered({
        state: at(now),
        available: true,
        allowed,
        refusal: shownRefusal(at(now), attempt.work),
        attempt,
        now,
      });
    for (const now of [NOON, 101 * DAY - 1, 50 * DAY]) {
      assert.equal(at(now), "limited", String(now));
      assert.equal(offered(now), false, String(now));
    }
    // a store still holding it as pending does not start it over
    assert.equal(show(meta(), IDLE, false, null, attempt), "limited");
    for (const now of [101 * DAY, 130 * DAY]) {
      assert.equal(at(now), "pending");
      assert.equal(offered(now), true);
      assert.equal(offered(now, false), false, "never unless allowed");
      assert.equal(at(now, "not_ready"), "not_ready");
      // only a press: never on its own
      assert.equal(
        autoFetchWanted({
          state: at(now),
          available: true,
          allowed: true,
          visible: true,
          attempt,
          chunked: false,
        }),
        false,
      );
      assert.equal(fetchIsRetry(null, attempt), true);
    }
    // native had not reopened it: nothing more today, and no red line
    tries.started("k", true);
    tries.rejected(
      "k",
      bridgeError({ code: "wrong_state", state: "failed" }),
      true,
      true,
      101 * DAY,
    );
    assert.deepEqual(tries.get("k").work, IDLE);
    assert.equal(tries.get("k").day, 101);
    assert.equal(
      show(unavailable(), IDLE, false, null, tries.get("k"), 101.5 * DAY),
      "limited",
    );
    // it was: the file is here
    tries.started("k", true);
    assert.equal(
      show(unavailable(), IDLE, false, null, tries.get("k"), 103 * DAY),
      "downloading",
    );
    tries.resolved(
      "k",
      afterFetch(meta(), meta({ state: "ready" })),
      103 * DAY,
    );
    assert.equal(tries.get("k").limited, false);
    assert.equal(tries.get("k").day, null);
  }
});

test("H1: a file native calls unavailable keeps that line, and may be asked for on a later day", () => {
  const tries = new ProtectedFileAttempts();
  tries.sawUnavailable("k", NOON);
  tries.sawUnavailable("k", NOON + 5 * DAY);
  const attempt = tries.get("k");
  assert.equal(attempt.day, 100, "the first day it was seen on");
  const offered = (now: number) =>
    fetchOffered({
      state: "unavailable",
      available: true,
      allowed: true,
      refusal: null,
      attempt,
      now,
    });
  for (const now of [NOON, 101 * DAY, 130 * DAY]) {
    assert.equal(
      show(unavailable(), IDLE, false, null, attempt, now),
      "unavailable",
    );
    assert.equal(offered(now), now >= 101 * DAY);
  }
  // outer-list failure: native refuses without the server; asked again later
  tries.started("k", true);
  tries.rejected(
    "k",
    bridgeError({ code: "wrong_state", state: "failed" }),
    true,
    true,
    102 * DAY,
  );
  assert.equal(tries.get("k").day, 102);
  assert.equal(tries.get("k").limited, false);
  // a pending file that moved under the call is an ordinary failure
  tries.rejected(
    "m",
    bridgeError({ code: "wrong_state", state: "ready" }),
    true,
    false,
    NOON,
  );
  assert.equal(tries.get("m").work.kind, "refused");
});

test("H1: no limit copy and no limit notice ever says the server lost the file", () => {
  const limited = refusalOf(bridgeError({ code: "refetch_limit" }));
  assert.equal(limited.notice, "file_limit_today");
  assert.equal(limited.retry, false);
  assert.equal(refusalTone("file_limit_today"), "quiet");
  assert.equal(fileTone("limited"), "quiet");
});

test("L4: attempts outlive the row, per file and per session", () => {
  const session = {};
  const first = fileAttemptsOf(session);
  const key = fileAttemptKey("C", "M", 0);
  first.started(key, false);
  first.resolved(key, afterFetch(meta(), meta()), NOON);
  // a second mount of the same row, in this window or another
  const again = fileAttemptsOf(session).get(key);
  assert.equal(again.answered, true);
  assert.equal(
    autoFetchWanted({
      state: "pending",
      available: true,
      allowed: true,
      visible: true,
      attempt: again,
      chunked: false,
    }),
    false,
  );
  assert.equal(shownRefusal("pending", again.work)?.notice, "file_unavailable");
  // a file that arrived and was evicted later may be fetched again, no more
  // often on its own than any other
  const gone = fileAttemptKey("C", "E", 0);
  for (let i = 1; i <= AUTO_FETCHES_MAX; i++) {
    first.started(gone, false);
    first.resolved(gone, afterFetch(meta(), meta({ state: "ready" })), NOON);
    assert.equal(
      autoFetchWanted({
        state: "pending",
        available: true,
        allowed: true,
        visible: true,
        attempt: first.get(gone),
        chunked: false,
      }),
      i < AUTO_FETCHES_MAX,
    );
  }
  // another file, another session
  for (const other of [
    fileAttemptKey("C", "M", 1),
    fileAttemptKey("C", "N", 0),
    fileAttemptKey("D", "M", 0),
  ]) {
    assert.deepEqual(fileAttemptsOf(session).get(other), FRESH, other);
  }
  assert.deepEqual(fileAttemptsOf({}).get(key), FRESH);
  assert.deepEqual(fileAttemptsOf(undefined).get(key), FRESH);
  // told on each change, not after leaving
  let told = 0;
  const off = first.subscribe(key, () => told++);
  first.started(key, true);
  assert.equal(told, 1);
  assert.equal(first.get(key).work.kind, "busy");
  off();
  first.rejected(key, bridgeError({ code: "network" }), true, false, NOON);
  assert.equal(told, 1);
});

test("L14: leaving is not an answer, but not a way to fetch without end either", () => {
  const tries = new ProtectedFileAttempts();
  const aborted = bridgeError({ code: "aborted" });
  const wanted = () =>
    autoFetchWanted({
      state: "pending",
      available: true,
      allowed: true,
      visible: true,
      attempt: tries.get("k"),
      chunked: false,
    });
  let fetches = 0;
  while (wanted() && fetches < 10) {
    fetches++;
    tries.started("k", false);
    assert.equal(wanted() && tries.get("k").work.kind === "idle", false);
    tries.rejected("k", aborted, false, false, NOON);
    assert.deepEqual(tries.get("k").work, IDLE);
    assert.equal(tries.get("k").answered, false);
  }
  assert.equal(fetches, AUTO_FETCHES_MAX);
});

test("the next change of a row's clock: a short wait's second, a long one's minute, midnight", () => {
  const wake = (heldMs: number, day: number | null = null, now = NOON) =>
    nextWakeMs({ heldMs, day, now });
  assert.equal(wake(0), null);
  assert.equal(wake(400), 400);
  assert.equal(wake(45_000), 1_000);
  assert.equal(wake(3_600_000), 60_000);
  assert.equal(wake(0, 100), DAY / 2);
  assert.equal(wake(5_000, 100), 1_000);
  assert.equal(wake(0, 99), null, "that day is over");
  // a clock set back never asks for more than a timer can hold
  assert.equal(wake(0, 500), 2_147_483_647);
});

test("fetch answer: a verdict for this file goes to the store, nothing else", () => {
  const ready = meta({ state: "ready" });
  assert.deepEqual(afterFetch(meta(), ready), { file: ready, work: IDLE });
  const gone = meta({ state: "failed", fail_reason: "unavailable" });
  assert.deepEqual(afterFetch(meta(), gone), { file: gone, work: IDLE });
  // Still pending (a 404 under the day's limit): its own line, not a load
  // failure, and pressable again.
  const still = afterFetch(meta(), meta());
  assert.deepEqual(still.file, meta());
  assert.deepEqual(still.work, {
    kind: "refused",
    notice: "file_unavailable",
    max: null,
    retry: true,
    retryAt: null,
  });
  // Another file's answer, or none, never reaches the store.
  for (const bad of [meta({ idx: 1, state: "ready" }), null, {}, "ready"]) {
    const out = afterFetch(meta(), bad);
    assert.equal(out.file, null);
    assert.equal(out.work.kind, "refused");
  }
});

test("fetch refusals: the notice, whether to offer it again, and a 429's wait", () => {
  const err = bridgeError;

  const missing = refusalOf(err({ code: "not_found" }));
  assert.equal(missing.notice, "file_unavailable");
  assert.equal(missing.retry, true);
  assert.equal(refusalTone(missing.notice), "quiet");

  const slow = refusalOf(err({ code: "rate_limited", retryAfterMs: 5000 }));
  assert.equal(slow.notice, "files_retry_later");
  assert.equal(slow.max, 5);
  assert.equal(slow.retryAt, 6000);
  assert.equal(slow.retry, true);
  const day = refusalOf(
    err({ code: "rate_limited", retryAfterMs: 7_200_000, daily: true }),
  );
  assert.equal(day.notice, "downloads_used_up");
  assert.equal(day.max, 7200);
  assert.equal(day.retryAt, 7_201_000);
  assert.equal(fetchHeldMs(slow, 1000), 5000);
  assert.equal(fetchHeldMs(slow, 5999), 1);
  assert.equal(fetchHeldMs(slow, 6000), 0);
  assert.equal(fetchHeldMs(null, 0), 0);

  const frozen = refusalOf(err({ code: "frozen" }));
  assert.equal(frozen.notice, "downloads_frozen");
  assert.equal(frozen.retry, true);
  assert.equal(refusalOf(err({ code: "network" })).notice, "network_error");
  assert.equal(
    refusalOf(err({ code: "not_available" })).notice,
    "files_not_on_device",
  );
  for (const code of ["not_available", "not_authenticated"] as const) {
    assert.equal(refusalOf(err({ code })).retry, false, code);
  }
  assert.equal(
    refusalOf(err({ code: "refused", status: 418, type: null })).retry,
    false,
  );
  assert.equal(
    refusalOf(err({ code: "server", status: 500 })).notice,
    "file_load_failed",
  );
  // Anything that is not the bridge's error is a plain failure, never a throw.
  for (const bad of [undefined, null, "x", new Error("x"), {}]) {
    assert.equal(refusalOf(bad).notice, "file_load_failed");
  }
  // Leaving is not a failure.
  assert.deepEqual(afterFetchError(err({ code: "aborted" }), 0), IDLE);
});

test("a moved row is re-checked by a decrypt; nothing else is", () => {
  const err = (code: string) => ({ failure: { code } });
  for (const code of ["wrong_state", "digest_mismatch"]) {
    assert.equal(recheckAfter(err(code)), true, code);
  }
  for (const code of ["refetch_limit", "rate_limited", "network", "frozen"]) {
    assert.equal(recheckAfter(err(code)), false, code);
  }
  assert.equal(recheckAfter(null), false);
});

test("buttons: download while pending and not refused for good; save on ready desktop only", () => {
  const refusal = refusalOf({});
  const offered = (over: object) =>
    fetchOffered({
      state: "pending",
      available: true,
      allowed: true,
      refusal: null,
      attempt: FRESH,
      now: NOON,
      ...over,
    });
  for (const allowed of [false, undefined, null, 1]) {
    assert.equal(offered({ allowed }), false);
  }
  assert.equal(offered({}), true);
  assert.equal(offered({ refusal }), true);
  assert.equal(offered({ refusal: { ...refusal, retry: false } }), false);
  assert.equal(offered({ available: null }), false);
  assert.equal(offered({ available: false }), false);
  const save = { available: true, mobileShell: false } as const;
  for (const state of PROTECTED_FILE_STATES) {
    assert.equal(offered({ state }), state === "pending", state);
    assert.equal(saveOffered({ ...save, state }), state === "ready", state);
    assert.equal(saveOffered({ ...save, state, mobileShell: true }), false);
    assert.equal(saveOffered({ ...save, state, available: false }), false);
    assert.equal(saveOffered({ ...save, state, available: null }), false);
    assert.equal(
      shownRefusal(state, refusal),
      state === "pending" || state === "unavailable" ? refusal : null,
      state,
    );
  }
  assert.equal(shownRefusal("pending", IDLE), null);
});

test("tone: grey for a file that is not here, a plain card for a failed one, no alarm", () => {
  const tones = Object.fromEntries(
    PROTECTED_FILE_STATES.map((s) => [s, fileTone(s)]),
  );
  assert.deepEqual(tones, {
    ready: "card",
    pending: "card",
    unavailable: "quiet",
    unsupported: "quiet",
    too_large: "quiet",
    malformed: "problem",
    conflict: "problem",
    failed: "problem",
    downloading: "card",
    limited: "quiet",
    type_unsupported: "quiet",
    not_ready: "quiet",
    downloads_frozen: "quiet",
    deleted: "quiet",
    deleting: "quiet",
  });
  assert.equal(fileTone("later" as never), "problem");
  assert.equal(refusalTone("file_load_failed"), "problem");
  for (const n of [
    "file_unavailable",
    "file_limit_today",
    "files_not_on_device",
    "downloads_frozen",
    "files_retry_later",
    "downloads_used_up",
    "network_error",
  ] as const) {
    assert.equal(refusalTone(n), "quiet", n);
  }
});
