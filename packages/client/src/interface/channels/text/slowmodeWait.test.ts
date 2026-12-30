import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { slowmodeEndsAt } from "./slowmodeWait.ts";

const HOUR = 3600;
const T0 = 1_700_000_000_000;

/** Six hours of slowmode, reported when the message was sent */
const sixHours = {
  duration: 6 * HOUR,
  retry_after: 6 * HOUR,
  receivedAt: T0,
};

const at = (seconds: number) => T0 + seconds * 1000;

test("a running wait ends when the server said", () => {
  assert.equal(slowmodeEndsAt(sixHours, 6 * HOUR, false, at(60)), at(6 * HOUR));
});

test("nothing to wait for without a report, or once it has run out", () => {
  assert.equal(slowmodeEndsAt(undefined, 60, false, T0), undefined);
  assert.equal(
    slowmodeEndsAt(sixHours, 6 * HOUR, false, at(6 * HOUR)),
    undefined,
  );
});

test("turning slowmode off opens sending at once", () => {
  assert.equal(slowmodeEndsAt(sixHours, 0, false, at(60)), undefined);
});

test("a member who bypasses slowmode is not held", () => {
  assert.equal(slowmodeEndsAt(sixHours, 6 * HOUR, true, at(60)), undefined);
});

test("a shorter slowmode counts from the message", () => {
  assert.equal(slowmodeEndsAt(sixHours, 600, false, at(300)), at(600));
  assert.equal(slowmodeEndsAt(sixHours, 600, false, at(601)), undefined);
});

test("a longer slowmode does not extend the wait", () => {
  const entry = { duration: 60, retry_after: 60, receivedAt: T0 };
  assert.equal(slowmodeEndsAt(entry, 6 * HOUR, false, at(10)), at(60));
});

test("a report made part way through keeps the time already waited", () => {
  // Sent five minutes before the report, as after a reconnect
  const entry = {
    duration: 6 * HOUR,
    retry_after: 6 * HOUR - 300,
    receivedAt: T0,
  };
  assert.equal(slowmodeEndsAt(entry, 600, false, at(1)), at(300));
});

test("a report without the full length is capped at the new slowmode", () => {
  // An older server reports the seconds left as the length too
  const entry = { duration: 5 * HOUR, retry_after: 5 * HOUR, receivedAt: T0 };
  assert.equal(slowmodeEndsAt(entry, 600, false, at(1)), at(600));
});

test("the composer reads the wait only through slowmodeEndsAt", () => {
  const source = readFileSync(
    new URL("./Composition.tsx", import.meta.url),
    "utf8",
  );
  assert.equal(source.split("userSlowmodes").length - 1, 1);
  // Declared before the memos that read it while being created
  const declared = source.indexOf("const currentSlowmode = createMemo(");
  assert.ok(declared > 0);
  assert.ok(declared < source.indexOf("const pollAllowed = createMemo("));
});
