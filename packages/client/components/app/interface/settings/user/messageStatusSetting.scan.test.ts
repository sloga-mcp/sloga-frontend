// Spec for the "Message status" switch on the Privacy page (Slice 3, lane
// F5), run with Node's built-in runner from packages/client:
//   node --conditions=browser --test \
//     components/app/interface/settings/user/messageStatusSetting.scan.test.ts
//
// Privacy.tsx imports Solid, lingui and the UI kit, so Node cannot load it.
// This spec scans the source with comments removed.
//
//  M1  the switch is rendered once, and only inside a <Show> gated on
//      `client().messageStatusSupported()` (hidden when the server does not
//      offer message status);
//  M2  it reads `messageStatusSetting`, a missing value reads as on;
//  M3  it saves through `user.edit({ privacy: { message_status } })`, the
//      stoat.js call, never a raw request;
//  M4  optimistic: the new value shows while saving and is dropped when the
//      save settles, so a failure goes back to the stored value; a failure
//      shows the page's snackbar; no second save while one runs;
//  M5  copy through lingui, no nested JSX inside <Trans>;
//  M6  the E2EE bridge hears this device's choice: off BEFORE the request
//      and kept off when it fails, on only AFTER a successful request; the
//      bridge is read from the client when used, never captured at mount.
//
// Point `PRIVACY_PAGE_FILE` at another copy (a known-bad control) to check
// that instead; it must fail.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(
  process.env.PRIVACY_PAGE_FILE || join(here, "Privacy.tsx"),
  "utf8",
);

/** Drop comments (block, JSX block and whole-line) so prose never counts. */
function code(s: string): string {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s\/\/ .*$/gm, "");
}

/** Whitespace-insensitive: every run of whitespace is one space. */
function flat(s: string): string {
  return s.replace(/\s+/g, " ");
}

function count(hay: string, needle: string): number {
  return hay.split(needle).length - 1;
}

/** A top-level function: from its declaration to the next closing brace. */
function body(name: string): string {
  const from = source.indexOf(`function ${name}(`);
  assert.ok(from !== -1, `${name} missing`);
  const to = source.indexOf("\n}\n", from);
  assert.ok(to > from, `${name} has no end`);
  return code(source.slice(from, to + 2));
}

const CODE = code(source);

/** Read per test, so a copy missing the component fails every test. */
function scan() {
  const SETTING = body("MessageStatusSetting");
  return {
    PAGE: flat(body("PrivacySettings")),
    SETTING,
    FLAT_SETTING: flat(SETTING),
  };
}

test("M1 the switch renders once, only when the server offers message status", () => {
  assert.equal(count(CODE, "<MessageStatusSetting"), 1, "rendered once");
  const { PAGE } = scan();
  assert.match(PAGE, /const client = useClient\(\);/);
  assert.match(
    PAGE,
    /<Show when=\{client\(\)\.messageStatusSupported\(\)\}> <MessageStatusSetting \/> <\/Show>/,
  );
  // the gate is the whole condition: nothing ORed in that could show it anyway
  const shows = [...PAGE.matchAll(/<Show when=\{([^}]*)\}> <MessageStatus/g)];
  assert.equal(shows.length, 1);
  assert.equal(shows[0][1], "client().messageStatusSupported()");
});

test("M2 reads the account setting, missing means on", () => {
  const { SETTING, FLAT_SETTING } = scan();
  assert.match(
    FLAT_SETTING,
    /const enabled = \(\) => pending\(\) \?\? client\(\)\.user\?\.messageStatusSetting !== false;/,
  );
  assert.match(FLAT_SETTING, /<Checkbox checked=\{enabled\(\)\}/);
  assert.doesNotMatch(SETTING, /messageStatusSetting === true/);
});

test("M3 saves through user.edit with the pinned privacy body", () => {
  const { SETTING, FLAT_SETTING } = scan();
  assert.match(
    FLAT_SETTING,
    /await user\.edit\(\{ privacy: \{ message_status: next \} \}\);/,
  );
  assert.equal(count(SETTING, ".edit("), 1);
  assert.doesNotMatch(
    SETTING,
    /\bfetch\(|\.api\.|\.patch\(|XMLHttpRequest|profile_visibility/,
  );
  // the acting user is the session user
  assert.match(
    FLAT_SETTING,
    /const user = client\(\)\.user; if \(!user \|\| saving\(\)\) return;/,
  );
});

test("M4 optimistic, reverts by dropping the pending value, failure surfaces", () => {
  const { FLAT_SETTING } = scan();
  assert.match(
    FLAT_SETTING,
    /const next = !enabled\(\); setSaving\(true\); setPending\(next\); if \(!next\) e2ee\(\)\?\.noteOwnMessageStatusSetting\(false\); try \{/,
  );
  assert.match(
    FLAT_SETTING,
    /\} catch \{ snackbar\.show\(\{ message: t`Could not update message status, try again\.`, \}\); \} finally \{ setPending\(undefined\); setSaving\(false\); \}/,
  );
  // a save in flight disables the row and the box
  assert.match(
    FLAT_SETTING,
    /<Checkbox checked=\{enabled\(\)\} disabled=\{saving\(\)\} \/>\} disabled=\{saving\(\)\} onClick=\{\(\) => void toggle\(\)\}/,
  );
});

test("M5 copy through lingui, plain text inside Trans", () => {
  const { SETTING, FLAT_SETTING } = scan();
  assert.match(
    FLAT_SETTING,
    /<Trans> Show when messages are delivered and opened in direct messages\. If either of you turns this off, neither of you sees it\. <\/Trans>/,
  );
  assert.match(FLAT_SETTING, /<Trans>Message status<\/Trans>/);
  for (const m of SETTING.matchAll(/<Trans>([\s\S]*?)<\/Trans>/g)) {
    assert.doesNotMatch(m[1], /[<{]/, `nested JSX in <Trans>${m[1]}`);
  }
  assert.match(FLAT_SETTING, /const \{ t \} = useLingui\(\);/);
});

test("M6 the bridge hears off before the request, on only after success", () => {
  const { SETTING, FLAT_SETTING } = scan();
  const toggle = flat(SETTING.slice(SETTING.indexOf("async function toggle(")));
  const off = toggle.indexOf(
    "if (!next) e2ee()?.noteOwnMessageStatusSetting(false);",
  );
  const request = toggle.indexOf("await user.edit(");
  const on = toggle.indexOf(
    "if (next) e2ee()?.noteOwnMessageStatusSetting(true);",
  );
  const caught = toggle.indexOf("} catch {");
  const settled = toggle.indexOf("} finally {");
  assert.ok(off !== -1, "off is told to the bridge");
  assert.ok(on !== -1, "on is told to the bridge");
  // off: before the request, outside the try, so a failure cannot skip it
  assert.ok(off < toggle.indexOf("try {") && off < request, "off first");
  // on: after the awaited request, inside the try, before catch/finally
  assert.ok(request < on && on < caught && caught < settled, "on after");
  // exactly those two calls; nothing in catch or finally undoes off
  assert.equal(count(SETTING, "noteOwnMessageStatusSetting("), 2);
  assert.doesNotMatch(
    toggle.slice(caught),
    /noteOwnMessageStatusSetting|e2ee\(\)/,
  );
  // read from the client when used, type-only import
  assert.match(
    FLAT_SETTING,
    /const e2ee = \(\) => client\(\)\.e2ee as E2EEBridge \| undefined;/,
  );
  assert.doesNotMatch(SETTING, /useE2EE\(\)/);
  assert.match(
    CODE,
    /import type \{ E2EEBridge \} from "@revolt\/client\/e2ee";/,
  );
});
