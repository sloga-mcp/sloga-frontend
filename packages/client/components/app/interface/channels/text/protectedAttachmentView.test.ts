// Spec for `protectedAttachmentView.ts` (S3 lane F1i, design 7.7.14 / 9.2):
// what a received channel file shows and may do.
//
// Run: node --conditions=browser --test \
//   components/app/interface/channels/text/protectedAttachmentView.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";

import { ProtectedAttachmentError } from "../../../../client/protectedAttachmentBridge.ts";
import { PROTECTED_FILE_STATES } from "../../../../client/protectedAttachmentPolicy.ts";
import type { FileMeta } from "../../../../client/protectedTextTypes.ts";
import {
  type FileRefusal,
  type FileWork,
  afterFetch,
  afterFetchError,
  autoFetchWanted,
  fetchHeldMs,
  fetchOffered,
  fileTone,
  fileUsable,
  protectedFileName,
  protectedFileRows,
  protectedFilesMode,
  protectedPreviewKind,
  recheckAfter,
  refusalTone,
  saveOffered,
  shownRefusal,
  shownState,
} from "./protectedAttachmentView.ts";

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
const show = (file: FileMeta, work: FileWork = IDLE, mobileShell = false) =>
  shownState({ file, work, mobileShell });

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

test("state: a file Android could neither show nor save is not fetched", () => {
  const zip = { mime: "application/zip" };
  assert.equal(fileUsable("application/zip", true), false);
  assert.equal(fileUsable("application/zip", false), true);
  assert.equal(fileUsable("image/png", true), true);
  for (const state of ["pending", "ready"]) {
    assert.equal(
      show(meta({ ...zip, state }), IDLE, true),
      "device_not_ready",
      state,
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

test("lazy: only a pending file, on screen, with the file plane, once", () => {
  const yes = {
    state: "pending",
    available: true,
    visible: true,
    tried: false,
  } as const;
  assert.equal(autoFetchWanted(yes), true);
  assert.equal(autoFetchWanted({ ...yes, visible: false }), false);
  assert.equal(autoFetchWanted({ ...yes, tried: true }), false);
  assert.equal(autoFetchWanted({ ...yes, available: null }), false);
  assert.equal(autoFetchWanted({ ...yes, available: false }), false);
  for (const state of PROTECTED_FILE_STATES) {
    assert.equal(
      autoFetchWanted({ ...yes, state }),
      state === "pending",
      state,
    );
  }
});

test("fetch answer: a verdict for this file goes to the store, nothing else", () => {
  const ready = meta({ state: "ready" });
  assert.deepEqual(afterFetch(meta(), ready), { file: ready, work: IDLE });
  const gone = meta({ state: "failed", fail_reason: "unavailable" });
  assert.deepEqual(afterFetch(meta(), gone), { file: gone, work: IDLE });
  // Still pending (a 404 under the day's limit): told, and pressable again.
  const still = afterFetch(meta(), meta());
  assert.deepEqual(still.file, meta());
  assert.deepEqual(still.work, {
    kind: "refused",
    notice: "file_load_failed",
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
  const err = (
    failure: ConstructorParameters<typeof ProtectedAttachmentError>[0],
  ) => new ProtectedAttachmentError(failure);

  const limited = refusalOf(err({ code: "refetch_limit" }));
  assert.equal(limited.notice, "file_unavailable");
  assert.equal(limited.retry, false);

  const slow = refusalOf(err({ code: "rate_limited", retryAfterMs: 5000 }));
  assert.equal(slow.notice, "files_retry_later");
  assert.equal(slow.max, 5);
  assert.equal(slow.retryAt, 6000);
  assert.equal(slow.retry, true);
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
    fetchOffered({ state: "pending", available: true, refusal: null, ...over });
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
      state === "pending" ? refusal : null,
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
    uploading: "card",
    upload_stopped: "quiet",
    checking_delivery: "card",
    device_not_ready: "quiet",
    downloads_frozen: "quiet",
    deleted: "quiet",
  });
  assert.equal(fileTone("later" as never), "problem");
  assert.equal(refusalTone("file_load_failed"), "problem");
  for (const n of [
    "file_unavailable",
    "files_not_on_device",
    "downloads_frozen",
    "files_retry_later",
    "network_error",
  ] as const) {
    assert.equal(refusalTone(n), "quiet", n);
  }
});
