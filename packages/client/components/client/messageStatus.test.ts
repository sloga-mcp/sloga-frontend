// Spec for the plain DM status mark (`statusOf`). Run from packages/client:
//   node --conditions=browser --test components/client/messageStatus.test.ts
// Declared test count: 10. `MESSAGE_STATUS_TS` points it at another copy of
// the module (the known-bad controls).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type * as Module from "./messageStatus.ts";

const modulePath =
  process.env.MESSAGE_STATUS_TS ??
  fileURLToPath(new URL("./messageStatus.ts", import.meta.url));

const { statusOf } = (await import(
  pathToFileURL(modulePath).href
)) as typeof Module;

// Crockford base 32, in ascending string order
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A valid ULID; ids of one prefix sort by `n` (0..31). */
const id = (n: number) => "01JZ".padEnd(25, "0") + CROCKFORD[n];

test("the helper makes valid, ordered ids", () => {
  for (let n = 0; n < CROCKFORD.length; n++) {
    assert.match(id(n), /^[0-9A-HJKMNP-TV-Z]{26}$/);
    if (n > 0) assert.ok(id(n - 1) < id(n));
  }
});

test("no pointers: sent", () => {
  assert.equal(statusOf(id(5), undefined), "sent");
  assert.equal(statusOf(id(5), {}), "sent");
  assert.equal(
    statusOf(id(5), { deliveredTo: undefined, openedTo: undefined }),
    "sent",
  );
});

test("delivered: before and at the pointer, sent after it", () => {
  const s = { deliveredTo: id(10) };
  assert.equal(statusOf(id(9), s), "delivered");
  assert.equal(statusOf(id(10), s), "delivered");
  assert.equal(statusOf(id(11), s), "sent");
});

test("opened: before and at its pointer, then delivered, then sent", () => {
  const s = { deliveredTo: id(20), openedTo: id(10) };
  assert.equal(statusOf(id(0), s), "opened");
  assert.equal(statusOf(id(9), s), "opened");
  assert.equal(statusOf(id(10), s), "opened");
  assert.equal(statusOf(id(11), s), "delivered");
  assert.equal(statusOf(id(20), s), "delivered");
  assert.equal(statusOf(id(21), s), "sent");
});

test("opened with no delivered pointer", () => {
  const s = { openedTo: id(10) };
  assert.equal(statusOf(id(10), s), "opened");
  assert.equal(statusOf(id(11), s), "sent");
});

test("opened beyond delivered: opened wins up to its pointer", () => {
  const s = { deliveredTo: id(5), openedTo: id(10) };
  assert.equal(statusOf(id(3), s), "opened");
  assert.equal(statusOf(id(5), s), "opened");
  assert.equal(statusOf(id(7), s), "opened");
  assert.equal(statusOf(id(10), s), "opened");
  assert.equal(statusOf(id(11), s), "sent");
});

test("order is ULID order across a time change", () => {
  // The later time with the smallest random part still sorts after
  const earlier = "01JZ".padEnd(26, "Z");
  const later = "01K0".padEnd(26, "0");
  assert.ok(earlier < later);
  assert.equal(statusOf(earlier, { deliveredTo: earlier }), "delivered");
  assert.equal(statusOf(later, { deliveredTo: earlier }), "sent");
  assert.equal(statusOf(earlier, { openedTo: later }), "opened");
});

test("a pointer that is not ULID-shaped counts as absent", () => {
  const mine = id(1);
  // Every one sorts ABOVE `mine`, so a pointer used without the shape check
  // would mark it opened or delivered.
  const bad: unknown[] = [
    mine.toLowerCase(), // lower case
    "ZZZZ", // short
    id(31) + "Z", // 27 characters
    "U" + mine.slice(1), // a letter Crockford leaves out
    "I" + mine.slice(1),
    "~".repeat(26), // 26 characters, not base 32
    "01K".padEnd(25, "0") + " ", // 26 characters ending in a space
  ];
  for (const b of bad) assert.ok((b as string) > mine, String(b));
  // and values that are not strings at all
  bad.push(7, null, {}, ["01"]);

  for (const b of bad) {
    const p = b as string;
    assert.equal(statusOf(mine, { deliveredTo: p }), "sent", `d ${String(b)}`);
    assert.equal(statusOf(mine, { openedTo: p }), "sent", `o ${String(b)}`);
    assert.equal(
      statusOf(mine, { deliveredTo: id(10), openedTo: p }),
      "delivered",
      `od ${String(b)}`,
    );
    assert.equal(
      statusOf(mine, { deliveredTo: p, openedTo: id(10) }),
      "opened",
      `do ${String(b)}`,
    );
  }
});

test("a message id that is not ULID-shaped is never placed: sent", () => {
  const s = { deliveredTo: id(30), openedTo: id(20) };
  // Each of these sorts BELOW both pointers, so a bare string compare would
  // call it opened.
  const bad = [
    "01", // short
    id(1).slice(0, 25), // 25 characters
    "", // empty
    "01JYa".padEnd(26, "0"), // 26 characters, one lower case
  ];
  for (const b of bad) assert.ok(b < id(20), b);
  for (const b of bad) assert.equal(statusOf(b, s), "sent", b);
  // A lower-case whole id (sorts above, sent either way)
  assert.equal(statusOf(id(1).toLowerCase(), s), "sent");
});

test("pure: imports nothing from Solid, stoat.js or lingui", () => {
  const source = readFileSync(modulePath, "utf8");
  const specifiers = [...source.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(specifiers, ["./e2eeEphemeral.ts"]);
  assert.doesNotMatch(source, /\bimport\s*\(/);

  // The one import must stay pure too
  const helper = readFileSync(
    fileURLToPath(new URL("./e2eeEphemeral.ts", import.meta.url)),
    "utf8",
  );
  assert.doesNotMatch(helper, /from\s+["'][^"']*(solid|stoat|lingui)/i);
});
