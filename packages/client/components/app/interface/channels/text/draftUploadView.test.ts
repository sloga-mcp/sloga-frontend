// The outbox row's large-upload line: one phase and one percent for every
// large file of a message, summed by bytes (`DraftMessage.tsx` words it).
//
// Run: node --test --conditions=browser \
//   components/app/interface/channels/text/draftUploadView.test.ts
// Declared test count: 6.
// Named control: DRAFT_UPLOAD_VIEW_TS (another draftUploadView.ts, absolute).
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type * as View from "./draftUploadView.ts";

const { draftUploadView, largeIdsOf, pauseReasonOf } = (await import(
  process.env.DRAFT_UPLOAD_VIEW_TS
    ? pathToFileURL(process.env.DRAFT_UPLOAD_VIEW_TS).href
    : "./draftUploadView.ts"
)) as typeof View;

test("several large files: one percent from the summed bytes", () => {
  // 30 of 100 and 10 of 300: 40 of 400, not the mean of 30% and 3%
  assert.deepEqual(
    draftUploadView([
      { done: 30, total: 100, phase: "upload" },
      { done: 10, total: 300, phase: "hash" },
    ]),
    { phase: "uploading", percent: 10 },
  );
  // An ended file read from itself counts as done
  assert.deepEqual(
    draftUploadView([
      { done: 200, total: 200, phase: null },
      { done: 50, total: 200, phase: "upload" },
    ]),
    { phase: "uploading", percent: 62 },
  );
  // Rounded down: 100% only once every byte is done
  assert.deepEqual(
    draftUploadView([{ done: 999, total: 1000, phase: "upload" }]),
    { phase: "uploading", percent: 99 },
  );
  assert.deepEqual(
    draftUploadView([{ done: 1000, total: 1000, phase: "upload" }]),
    { phase: "uploading", percent: 100 },
  );
});

test("the phase: hashing alone is preparing, any upload is uploading", () => {
  assert.equal(
    draftUploadView([{ done: 5, total: 10, phase: "hash" }]).phase,
    "preparing",
  );
  assert.deepEqual(draftUploadView([{ done: 5, total: 10, phase: "hash" }]), {
    phase: "preparing",
    percent: 50,
  });
  assert.equal(
    draftUploadView([
      { done: 5, total: 10, phase: "hash" },
      { done: 0, total: 10, phase: "upload" },
    ]).phase,
    "uploading",
  );
  // Nothing reporting: bytes already done mean uploading
  assert.equal(
    draftUploadView([{ done: 4, total: 10, phase: null }]).phase,
    "uploading",
  );
});

test("nothing reported yet: preparing, and no percent rather than 0%", () => {
  assert.deepEqual(draftUploadView([]), { phase: "preparing", percent: null });
  assert.deepEqual(draftUploadView([undefined, undefined]), {
    phase: "preparing",
    percent: null,
  });
  assert.deepEqual(draftUploadView([{ done: 0, total: 10, phase: null }]), {
    phase: "preparing",
    percent: null,
  });
  // A live report at 0 is a real 0%
  assert.deepEqual(draftUploadView([{ done: 0, total: 10, phase: "hash" }]), {
    phase: "preparing",
    percent: 0,
  });
});

test("bad figures are skipped, and done never passes total", () => {
  assert.deepEqual(
    draftUploadView([
      { done: Number.NaN, total: 10, phase: "upload" },
      { done: 1, total: 0, phase: "upload" },
      { done: -1, total: 10, phase: "upload" },
      { done: 5, total: Number.POSITIVE_INFINITY, phase: "upload" },
    ]),
    { phase: "preparing", percent: null },
  );
  assert.deepEqual(
    draftUploadView([
      { done: 50, total: 10, phase: "upload" },
      { done: 0, total: 10, phase: "upload" },
    ]),
    { phase: "uploading", percent: 50 },
  );
});

test("an entry's local ids: strings only, in order", () => {
  assert.deepEqual(largeIdsOf(["A", null, "", "B", 3, undefined]), ["A", "B"]);
  assert.deepEqual(largeIdsOf(undefined), []);
  assert.deepEqual(largeIdsOf("A"), []);
});

test("a stored pause reason: native's words only, none after a reload", () => {
  for (const reason of [
    "budget",
    "rate",
    "network",
    "frozen",
    "feature_off",
    "disk",
    "cancelled",
    "confirm",
    "sessions",
  ]) {
    assert.equal(pauseReasonOf(reason), reason);
  }
  for (const other of [undefined, null, "", "paused", "refused", 1]) {
    assert.equal(pauseReasonOf(other), undefined);
  }
});
