// Unit spec for the "Join as guest" rules. Run it with Node's built-in runner
// from packages/client:
//   node --test --conditions=browser components/auth/src/flows/guestJoinPolicy.test.ts
// Declared test count: 31 (the runner also exits 0 when it finds no tests at
// all, so compare this against its pass count).
// Focus: the button stays hidden on a native shell and whenever the server or
// the invite does not say exactly `true`, names are counted in code points
// after trimming and collapsing whitespace, invisible characters and line
// breaks are refused, and a failed join is classified from the status and a body
// that may be an object, JSON text or junk.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  GUEST_NAME_MAX,
  GUEST_NAME_MIN,
  classifyGuestFailure,
  guestsOffered,
  normalizeGuestName,
  validateGuestName,
} from "./guestJoinPolicy.ts";

/** Root API response with guests turned on. */
const ROOT_ON = { features: { guests: { enabled: true } } };

/** One code point, two UTF-16 units. */
const ASTRAL = "\u{1F600}";

test("offered: web, server on, invite allows guests", () => {
  assert.equal(guestsOffered(false, ROOT_ON, true), true);
});

test("offered: never on a native shell", () => {
  assert.equal(guestsOffered(true, ROOT_ON, true), false);
});

test("offered: the invite flag must be exactly true", () => {
  for (const flag of [false, undefined, null, "true", 1, {}, [], [true]]) {
    assert.equal(guestsOffered(false, ROOT_ON, flag), false, String(flag));
  }
});

test("offered: the server flag must be exactly true", () => {
  for (const enabled of [false, undefined, null, "true", 1, {}, [true]]) {
    const root = { features: { guests: { enabled } } };
    assert.equal(guestsOffered(false, root, true), false, String(enabled));
  }
});

test("offered: a server that does not report guests keeps it hidden", () => {
  const roots: unknown[] = [
    undefined,
    null,
    "",
    "true",
    5,
    true,
    [],
    {},
    { features: null },
    { features: {} },
    { features: { guests: null } },
    { features: { guests: true } },
    { features: { guests: {} } },
    { features: { oauth_google: true } },
    { guests: { enabled: true } },
    { features: { guest: { enabled: true } } },
  ];
  for (const root of roots) {
    assert.equal(guestsOffered(false, root, true), false, JSON.stringify(root));
  }
});

test("name: the bounds are 2 and 32", () => {
  assert.equal(GUEST_NAME_MIN, 2);
  assert.equal(GUEST_NAME_MAX, 32);
});

test("name: an ordinary name is ok", () => {
  assert.equal(validateGuestName("Sam"), "ok");
  assert.equal(validateGuestName("Sam the guest"), "ok");
});

test("name: nothing, or only whitespace, is empty", () => {
  assert.equal(validateGuestName(""), "empty");
  assert.equal(validateGuestName("   "), "empty");
  assert.equal(validateGuestName("\t\n "), "empty");
});

test("name: one character is too short, also after trimming", () => {
  assert.equal(validateGuestName("a"), "too_short");
  assert.equal(validateGuestName("  a  "), "too_short");
});

test("name: 2 and 32 are kept, 33 is too long", () => {
  assert.equal(validateGuestName("ab"), "ok");
  assert.equal(validateGuestName("a".repeat(32)), "ok");
  assert.equal(validateGuestName("a".repeat(33)), "too_long");
});

test("name: padding does not count toward the length", () => {
  assert.equal(validateGuestName("  " + "a".repeat(32) + "  "), "ok");
  assert.equal(validateGuestName("  " + "a".repeat(33) + "  "), "too_long");
});

test("name: length is counted in code points, not UTF-16 units", () => {
  assert.equal(ASTRAL.length, 2);
  assert.equal(validateGuestName(ASTRAL), "too_short");
  assert.equal(validateGuestName(ASTRAL.repeat(2)), "ok");
  assert.equal(validateGuestName(ASTRAL.repeat(32)), "ok");
  assert.equal(validateGuestName(ASTRAL.repeat(33)), "too_long");
});

test("name: a value that is not a string is empty", () => {
  for (const value of [undefined, null, 42, {}, ["ab"]]) {
    assert.equal(validateGuestName(value as unknown as string), "empty");
  }
});

test("normalize: trims and collapses inner whitespace runs", () => {
  assert.equal(normalizeGuestName("  Sam  "), "Sam");
  assert.equal(normalizeGuestName("Sam   the \t guest"), "Sam the guest");
  assert.equal(normalizeGuestName("a  b"), "a b");
  assert.equal(normalizeGuestName("\t Sam  the   guest \t"), "Sam the guest");
  // Doing it twice changes nothing.
  const once = normalizeGuestName("  Sam \t  the  guest ");
  assert.equal(normalizeGuestName(once), once);
});

test("normalize: refused characters are kept, a non-string is empty", () => {
  for (const name of ["a\nb", "a\rb", "a \r\n b", "a\uFEFFb", "a\u200Bb"]) {
    assert.equal(normalizeGuestName(name), name, JSON.stringify(name));
  }
  for (const value of [undefined, null, 42, {}, ["ab"]]) {
    assert.equal(normalizeGuestName(value as unknown as string), "");
  }
});

test("name: length is counted after collapsing whitespace", () => {
  assert.equal(validateGuestName("a" + " ".repeat(40) + "b"), "ok");
  // 16 + one space + 15 is 32; 17 + one space + 15 is 33.
  assert.equal(
    validateGuestName("a".repeat(16) + "   " + "a".repeat(15)),
    "ok",
  );
  assert.equal(
    validateGuestName("a".repeat(17) + " \t " + "a".repeat(15)),
    "too_long",
  );
});

test("name: zero width characters and a byte order mark are bad_chars", () => {
  for (const char of ["\u200B", "\u200C", "\u200D", "\uFEFF"]) {
    const label = char.codePointAt(0)!.toString(16);
    assert.equal(validateGuestName("Sa" + char + "m"), "bad_chars", label);
    assert.equal(validateGuestName("Sam the" + char + " guest"), "bad_chars");
  }
  // They are reported as such, not as a length problem.
  assert.equal(validateGuestName("\u200B"), "bad_chars");
  assert.equal(validateGuestName("\u200B\u200C\u200D"), "bad_chars");
  assert.equal(validateGuestName("a\u200B"), "bad_chars");
  assert.equal(validateGuestName("\u200D".repeat(40)), "bad_chars");
});

test("name: a line break inside the name is bad_chars", () => {
  for (const name of ["Sam\nGuest", "Sam\rGuest", "Sam\r\nGuest", "Sam \n G"]) {
    assert.equal(validateGuestName(name), "bad_chars", JSON.stringify(name));
  }
});

test("name: the check runs after trimming", () => {
  // Trimming removes line breaks and a byte order mark at the ends.
  assert.equal(validateGuestName("Sam\n"), "ok");
  assert.equal(validateGuestName("\r\n Sam \r\n"), "ok");
  assert.equal(validateGuestName("\uFEFFSam"), "ok");
  // It does not remove zero width characters.
  assert.equal(validateGuestName("\u200BSam"), "bad_chars");
  assert.equal(validateGuestName("Sam\u200D"), "bad_chars");
});

test("source: the refused characters are written as escapes", () => {
  const source = readFileSync(
    new URL("./guestJoinPolicy.ts", import.meta.url),
    "utf8",
  );
  assert.equal(/[\u200B-\u200D\uFEFF]/.test(source), false);
  assert.ok(source.includes("/[\\u200B-\\u200D\\uFEFF\\n\\r]/"));
});

test("source: the invite page treats the Electron app as an app", () => {
  const source = readFileSync(
    new URL("./InviteLanding.tsx", import.meta.url),
    "utf8",
  );
  // isNativeShell() misses Electron, whose preload only sets slogaShell.
  assert.match(
    source,
    /function isAppShell\(\): boolean \{\s+return isNativeShell\(\) \|\| "slogaShell" in window;\s+\}/,
  );
  const start = source.indexOf("export function PendingInviteGuestEntry(");
  assert.ok(start >= 0);
  const end = source.indexOf("\nexport function ", start + 1);
  const entry = source.slice(start, end < 0 ? undefined : end);
  assert.equal(entry.includes("isNativeShell()"), false);
  assert.match(entry, /isAppShell\(\)\s+\? undefined/);
  assert.match(entry, /guestsOffered\(\s+isAppShell\(\),/);
});

test("failure: a 429 is a rate limit whatever the body says", () => {
  assert.equal(
    classifyGuestFailure(429, { retry_after: 5000 }),
    "rate_limited",
  );
  assert.equal(classifyGuestFailure(429, undefined), "rate_limited");
  assert.equal(
    classifyGuestFailure(429, "<html>slow down</html>"),
    "rate_limited",
  );
  assert.equal(
    classifyGuestFailure(429, { type: "GuestsDisabled" }),
    "rate_limited",
  );
});

test("failure: numeric retry_after without a type is a rate limit", () => {
  assert.equal(
    classifyGuestFailure(400, { retry_after: 5000 }),
    "rate_limited",
  );
  assert.equal(classifyGuestFailure(0, '{"retry_after":0}'), "rate_limited");
  // Not a number, or a typed error that happens to carry one.
  assert.equal(classifyGuestFailure(400, { retry_after: "5000" }), "unknown");
  assert.equal(classifyGuestFailure(400, { retry_after: null }), "unknown");
  assert.equal(classifyGuestFailure(400, { retry_after: NaN }), "unknown");
  assert.equal(
    classifyGuestFailure(403, { type: "GuestsDisabled", retry_after: 5000 }),
    "guests_disabled",
  );
  assert.equal(
    classifyGuestFailure(400, { type: "Whatever", retry_after: 5000 }),
    "unknown",
  );
});

test("failure: GuestsDisabled", () => {
  assert.equal(
    classifyGuestFailure(403, { type: "GuestsDisabled" }),
    "guests_disabled",
  );
});

test("failure: GuestNotAllowed", () => {
  assert.equal(
    classifyGuestFailure(403, { type: "GuestNotAllowed" }),
    "not_allowed",
  );
});

test("failure: CaptchaFailed", () => {
  assert.equal(classifyGuestFailure(400, { type: "CaptchaFailed" }), "captcha");
});

test("failure: a refused name", () => {
  assert.equal(
    classifyGuestFailure(400, { type: "DisallowedName" }),
    "name_refused",
  );
  assert.equal(
    classifyGuestFailure(400, { type: "InvalidUsername" }),
    "name_refused",
  );
  assert.equal(
    classifyGuestFailure(400, { type: "FailedValidation" }),
    "name_refused",
  );
  assert.equal(
    classifyGuestFailure(400, { type: "FailedValidation", error: "name" }),
    "name_refused",
  );
  assert.equal(
    classifyGuestFailure(400, '{"type":"FailedValidation"}'),
    "name_refused",
  );
});

test("failure: an invite that is gone or wrong", () => {
  assert.equal(
    classifyGuestFailure(400, { type: "InvalidInvite" }),
    "invalid_invite",
  );
  assert.equal(
    classifyGuestFailure(404, { type: "NotFound" }),
    "invalid_invite",
  );
  assert.equal(
    classifyGuestFailure(400, { type: "NotFound" }),
    "invalid_invite",
  );
  // A bare 404, with no usable body.
  assert.equal(classifyGuestFailure(404, undefined), "invalid_invite");
  assert.equal(classifyGuestFailure(404, "Not Found"), "invalid_invite");
  assert.equal(
    classifyGuestFailure(404, { type: "Whatever" }),
    "invalid_invite",
  );
  // A known type wins over the status.
  assert.equal(
    classifyGuestFailure(404, { type: "GuestsDisabled" }),
    "guests_disabled",
  );
});

test("failure: a JSON text body is read like an object", () => {
  assert.equal(
    classifyGuestFailure(403, '{"type":"GuestsDisabled"}'),
    "guests_disabled",
  );
  assert.equal(
    classifyGuestFailure(403, '{"type":"GuestNotAllowed"}'),
    "not_allowed",
  );
  assert.equal(
    classifyGuestFailure(400, '{"type":"CaptchaFailed"}'),
    "captcha",
  );
  assert.equal(
    classifyGuestFailure(400, ' {"type":"DisallowedName"} '),
    "name_refused",
  );
});

test("failure: hostile bodies are unknown", () => {
  const bodies: unknown[] = [
    null,
    undefined,
    0,
    42,
    true,
    "",
    "GuestsDisabled",
    "not json {",
    '{"type":"GuestsDisabled"',
    "null",
    "5",
    '"GuestsDisabled"',
    '[{"type":"GuestsDisabled"}]',
    [],
    ["GuestsDisabled"],
    [{ type: "GuestsDisabled" }],
    [{ retry_after: 5 }],
    {},
    { type: null },
    { type: 7 },
    { type: ["GuestsDisabled"] },
    { type: { type: "GuestsDisabled" } },
    { type: "guestsdisabled" },
    { type: "GuestsDisabled " },
    { type: "constructor" },
    { type: "__proto__" },
    { error: { type: "GuestsDisabled" } },
    () => ({ type: "GuestsDisabled" }),
    Symbol("GuestsDisabled"),
  ];
  for (const body of bodies) {
    assert.equal(classifyGuestFailure(400, body), "unknown", String(body));
  }
});

test("failure: other types and statuses are unknown", () => {
  assert.equal(
    classifyGuestFailure(403, { type: "GuestCallEncrypted" }),
    "unknown",
  );
  assert.equal(classifyGuestFailure(403, { type: "Banned" }), "unknown");
  assert.equal(classifyGuestFailure(500, { type: "InternalError" }), "unknown");
  assert.equal(classifyGuestFailure(500, undefined), "unknown");
  assert.equal(classifyGuestFailure(0, undefined), "unknown");
  assert.equal(classifyGuestFailure(NaN, undefined), "unknown");
});
