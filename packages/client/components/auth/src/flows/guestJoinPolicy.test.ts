// Unit spec for the "Join as guest" rules. Run it with Node's built-in runner
// from packages/client:
//   node --test --conditions=browser components/auth/src/flows/guestJoinPolicy.test.ts
// Declared test count: 44 (the runner also exits 0 when it finds no tests at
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
  guestBrowserUrl,
  guestEntryKind,
  guestsAvailable,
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
  assert.match(entry, /guestEntryKind\(\s+isAppShell\(\),\s+slim\(\),/);
});

/** The guest entry component, as source text. */
function guestEntrySource(): string {
  const source = readFileSync(
    new URL("./InviteLanding.tsx", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("export function PendingInviteGuestEntry(");
  assert.ok(start >= 0);
  const end = source.indexOf("\nexport function ", start + 1);
  return source.slice(start, end < 0 ? undefined : end);
}

test("source: the app link leaves through window.open, never a link or the router", () => {
  const entry = guestEntrySource();
  // The one call every shell hands to the system browser.
  assert.match(
    entry,
    /window\.open\(url\(\), "_blank", "noopener,noreferrer"\);/,
  );
  assert.equal(entry.split("window.open(").length, 2);
  // Nothing on this path may navigate the app itself.
  assert.equal(/<a[\s>]/.test(entry), false);
  assert.equal(entry.includes("href"), false);
  assert.equal(entry.includes("navigate("), false);
  assert.equal(entry.includes("location.assign"), false);
  assert.equal(entry.includes("location.href"), false);
  assert.equal(entry.includes("location.replace"), false);
  assert.match(entry, /<button\s+type="button"/);
  // The address is built by the policy from the public origin and the
  // page's own origin.
  assert.match(
    entry,
    /guestBrowserUrl\(appOrigin\(\), offer\.code, window\.location\.origin\)/,
  );
});

test("source: the join form is rendered for the web only", () => {
  const entry = guestEntrySource();
  // The lookup now runs inside the apps too, so this condition is the only
  // thing that keeps the guest form (and a guest session) out of them.
  assert.equal(entry.split("<GuestJoin").length, 2);
  const form = entry.indexOf('<Match when={kind() === "form" && entry()}>');
  const formEnd = entry.indexOf("</Match>", form);
  const join = entry.indexOf("<GuestJoin");
  assert.ok(form >= 0 && form < join && join < formEnd);
  // The link is the other branch, and only when there is an address.
  assert.ok(entry.includes("<Match when={browserUrl()}>"));
  assert.ok(entry.includes('offer && kind() === "browser"'));
});

test("source: the app link needs no request the web form does not make", () => {
  const entry = guestEntrySource();
  // Same gate as the form: the invite flag first, then the root document.
  assert.match(entry, /if \(guestsAllowed !== true\) return undefined;/);
  assert.match(entry, /guestsAvailable\(rootConfig, guestsAllowed\)/);
  assert.ok(
    entry.indexOf("guestsAllowed !== true") <
      entry.indexOf("fetchRootConfig()"),
  );
});

test("available: both signals must be exactly true", () => {
  assert.equal(guestsAvailable(ROOT_ON, true), true);
  for (const flag of [false, undefined, null, "true", 1, {}, [true]]) {
    assert.equal(guestsAvailable(ROOT_ON, flag), false, String(flag));
    const root = { features: { guests: { enabled: flag } } };
    assert.equal(guestsAvailable(root, true), false, String(flag));
  }
  assert.equal(guestsAvailable(undefined, true), false);
  assert.equal(guestsAvailable(null, true), false);
});

test("kind: the web shows the form, Slim or not", () => {
  assert.equal(guestEntryKind(false, false, ROOT_ON, true), "form");
  assert.equal(guestEntryKind(false, true, ROOT_ON, true), "form");
});

test("kind: an app shows the browser link, never the form", () => {
  assert.equal(guestEntryKind(true, false, ROOT_ON, true), "browser");
});

test("kind: an app in Slim view shows nothing", () => {
  assert.equal(guestEntryKind(true, true, ROOT_ON, true), "none");
});

test("kind: the link shows only where the form would", () => {
  const roots: unknown[] = [
    undefined,
    null,
    {},
    { features: {} },
    { features: { guests: {} } },
    { features: { guests: { enabled: false } } },
    { features: { guests: { enabled: "true" } } },
    { features: { guests: { enabled: 1 } } },
  ];
  const flags: unknown[] = [true, false, undefined, null, "true", 1, {}];
  for (const root of [...roots, ROOT_ON]) {
    for (const flag of flags) {
      for (const slim of [false, true]) {
        const web = guestEntryKind(false, slim, root, flag);
        const app = guestEntryKind(true, slim, root, flag);
        const label = JSON.stringify([root, flag, slim]);
        // Same answer as the button the web has always used.
        assert.equal(web === "form", guestsOffered(false, root, flag), label);
        // An app never shows the form, and shows the link only when the
        // web would show the form.
        assert.notEqual(app, "form", label);
        if (app === "browser") assert.equal(web, "form", label);
        if (web === "none") assert.equal(app, "none", label);
      }
    }
  }
});

/** The public web origin and the page origins of the four apps. */
const WEB = "https://app.sloga.gg";
const TAURI_PAGE = "https://tauri.localhost";
const ELECTRON_PAGE = "app://bundle";
const CAPACITOR_PAGE = "https://localhost";

test("url: every app page gets the web invite address", () => {
  for (const page of [
    TAURI_PAGE,
    "http://tauri.localhost",
    "tauri://localhost",
    ELECTRON_PAGE,
    CAPACITOR_PAGE,
    "capacitor://localhost",
  ]) {
    assert.equal(
      guestBrowserUrl(WEB, "Ab3dEf9h", page),
      "https://app.sloga.gg/invite/Ab3dEf9h",
      page,
    );
  }
  assert.equal(
    guestBrowserUrl("https://app.sloga.gg/", "Ab3dEf9h", TAURI_PAGE),
    "https://app.sloga.gg/invite/Ab3dEf9h",
  );
  assert.equal(
    guestBrowserUrl("http://localhost:5173", "a", TAURI_PAGE),
    "http://localhost:5173/invite/a",
  );
});

test("url: a page never opens its own origin", () => {
  // The loop case: the opened page would be the page that opened it. An
  // Electron-style app served over http (a dev build) lands here too.
  assert.equal(guestBrowserUrl(WEB, "Ab3dEf9h", WEB), undefined);
  assert.equal(guestBrowserUrl(WEB, "Ab3dEf9h", WEB + "/"), undefined);
  assert.equal(guestBrowserUrl(WEB, "Ab3dEf9h", WEB + ":443"), undefined);
  assert.equal(
    guestBrowserUrl(WEB, "Ab3dEf9h", "HTTPS://APP.SLOGA.GG"),
    undefined,
  );
  assert.equal(
    guestBrowserUrl("HTTPS://APP.SLOGA.GG:443", "Ab3dEf9h", WEB),
    undefined,
  );
  assert.equal(
    guestBrowserUrl(CAPACITOR_PAGE, "Ab3dEf9h", CAPACITOR_PAGE),
    undefined,
  );
  // A page origin that cannot be read is not the target's origin.
  assert.equal(
    guestBrowserUrl(WEB, "Ab3dEf9h", ""),
    "https://app.sloga.gg/invite/Ab3dEf9h",
  );
  assert.equal(
    guestBrowserUrl(WEB, "Ab3dEf9h", "null"),
    "https://app.sloga.gg/invite/Ab3dEf9h",
  );
});

test("url: only a plain http(s) origin is used", () => {
  const origins: unknown[] = [
    "",
    "app.sloga.gg",
    "//app.sloga.gg",
    "sloga://invite",
    "app://bundle",
    "tauri://localhost",
    "javascript:alert(1)",
    "data:text/html,x",
    "file:///C:/x",
    "ftp://app.sloga.gg",
    "https://app.sloga.gg/app",
    "https://app.sloga.gg/invite",
    "https://app.sloga.gg?x=1",
    "https://app.sloga.gg?",
    "https://app.sloga.gg#x",
    "https://app.sloga.gg#",
    "https://user@app.sloga.gg",
    "https://user:pass@app.sloga.gg",
    undefined,
    null,
    5,
    {},
  ];
  for (const origin of origins) {
    assert.equal(
      guestBrowserUrl(origin as string, "Ab3dEf9h", TAURI_PAGE),
      undefined,
      String(origin),
    );
  }
});

test("url: a code that is not letters and digits hides the link", () => {
  const codes: unknown[] = [
    "",
    " ",
    "a b",
    "a/b",
    "../app",
    "a?b=1",
    "a#b",
    "a%2Fb",
    "a\nb",
    "caf\u00e9",
    "a".repeat(65),
    undefined,
    null,
    5,
    ["a"],
  ];
  for (const code of codes) {
    assert.equal(
      guestBrowserUrl(WEB, code as string, TAURI_PAGE),
      undefined,
      String(code),
    );
  }
  assert.equal(
    guestBrowserUrl(WEB, "a".repeat(64), TAURI_PAGE),
    WEB + "/invite/" + "a".repeat(64),
  );
});

test("url: the address is always an invite path on the given origin", () => {
  const url = guestBrowserUrl(WEB, "Ab3dEf9h", ELECTRON_PAGE);
  assert.ok(url);
  const parsed = new URL(url);
  assert.equal(parsed.origin, WEB);
  assert.equal(parsed.pathname, "/invite/Ab3dEf9h");
  assert.equal(parsed.search, "");
  assert.equal(parsed.hash, "");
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
