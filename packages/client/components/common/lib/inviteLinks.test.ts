// Run with:
//   node --conditions=browser --test components/common/lib/inviteLinks.test.ts
//
// The INVITE_CODE_RE table is shared, case for case, with the desktop
// shells' parsers (electron-shell/test/deep-link.test.mjs and
// src-tauri/src/deep_link.rs): a code the shells hand over must be one this
// page accepts, and the other way round.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  appInviteDeepLink,
  INVITE_CODE_RE,
  inviteCodeFromInput,
  isDesktopBrowser,
  isInAppLink,
  offerOpenInApp,
} from "./inviteLinks.ts";

test("INVITE_CODE_RE: 1-64 ASCII letters or digits, nothing else", () => {
  for (const code of [
    "Ab3dEf9h",
    "x",
    "a".repeat(64),
    "ABCDEFGH",
    "12345678",
  ]) {
    assert.ok(INVITE_CODE_RE.test(code), code);
  }
  for (const code of [
    "",
    "a".repeat(65),
    "Ab3d-Ef9h",
    "Ab3d_Ef9h",
    "Ab3dEf9h/",
    "Ab3dEf9h?x=1",
    "Ab3dEf9h#x",
    "a%2F..",
    "%41b3dEf9h",
    "Ab3dEf9h\n",
    "Ab3dEf9h ",
    " Ab3dEf9h",
    "Ab3dÉf9h",
    "../settings",
  ]) {
    assert.equal(INVITE_CODE_RE.test(code), false, JSON.stringify(code));
  }
  // Stateless: the same input answers the same way twice.
  assert.ok(INVITE_CODE_RE.test("Ab3dEf9h") && INVITE_CODE_RE.test("Ab3dEf9h"));
});

test("inviteCodeFromInput: full links, stt.gg links and bare codes", () => {
  assert.equal(
    inviteCodeFromInput("https://app.sloga.gg/invite/Ab3dEf9h"),
    "Ab3dEf9h",
  );
  assert.equal(
    inviteCodeFromInput("app.sloga.gg/invite/Ab3dEf9h/"),
    "Ab3dEf9h",
  );
  assert.equal(inviteCodeFromInput("https://stt.gg/Ab3dEf9h"), "Ab3dEf9h");
  assert.equal(inviteCodeFromInput("  Ab3dEf9h \n"), "Ab3dEf9h");
  assert.equal(inviteCodeFromInput("Ab3dEf9h"), "Ab3dEf9h");
});

test("inviteCodeFromInput: a second pasted link in the same session still matches", () => {
  // The old module-level /g regex carried lastIndex from the first exec
  // into the second, so the second link came back unmatched.
  const first = "https://app.sloga.gg/invite/Ab3dEf9h";
  const second = "https://app.sloga.gg/invite/Zz9yXw8v";
  assert.equal(inviteCodeFromInput(first), "Ab3dEf9h");
  assert.equal(inviteCodeFromInput(second), "Zz9yXw8v");
  assert.equal(inviteCodeFromInput(first), "Ab3dEf9h");
});

test("appInviteDeepLink: only for codes the shells accept", () => {
  assert.equal(appInviteDeepLink("Ab3dEf9h"), "sloga://invite/Ab3dEf9h");
  assert.equal(appInviteDeepLink("Ab3d-Ef9h"), undefined);
  assert.equal(appInviteDeepLink(""), undefined);
  assert.equal(appInviteDeepLink("a/../b"), undefined);
});

const UA = {
  windows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  linux:
    "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
  android:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  androidTablet:
    "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  iphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  chromebook:
    "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

test("isDesktopBrowser: Windows, macOS and Linux only", () => {
  assert.equal(isDesktopBrowser(UA.windows, 0), true);
  assert.equal(isDesktopBrowser(UA.windows, 10), true); // touch laptop
  assert.equal(isDesktopBrowser(UA.mac, 0), true);
  assert.equal(isDesktopBrowser(UA.linux, 0), true);
  assert.equal(isDesktopBrowser(UA.android, 5), false);
  assert.equal(isDesktopBrowser(UA.androidTablet, 5), false);
  assert.equal(isDesktopBrowser(UA.iphone, 5), false);
  assert.equal(isDesktopBrowser(UA.mac, 5), false); // iPadOS
  assert.equal(isDesktopBrowser(UA.chromebook, 0), false);
  assert.equal(isDesktopBrowser("", 0), false);
});

test("offerOpenInApp: desktop web pages only, never inside a Sloga app", () => {
  const web = {
    inSlogaApp: false,
    protocol: "https:",
    userAgent: UA.windows,
    maxTouchPoints: 0,
    isStoat: false,
  };
  assert.equal(offerOpenInApp(web), true);
  assert.equal(offerOpenInApp({ ...web, userAgent: UA.mac }), true);
  assert.equal(offerOpenInApp({ ...web, userAgent: UA.linux }), true);
  // Inside an app: Tauri / Capacitor (isNativeShell) or the Electron preload
  assert.equal(offerOpenInApp({ ...web, inSlogaApp: true }), false);
  // A shell page on its own scheme, even if detection missed it
  assert.equal(offerOpenInApp({ ...web, protocol: "app:" }), false);
  assert.equal(offerOpenInApp({ ...web, protocol: "tauri:" }), false);
  assert.equal(offerOpenInApp({ ...web, protocol: "file:" }), false);
  // Phones and tablets: no handler yet
  assert.equal(
    offerOpenInApp({ ...web, userAgent: UA.android, maxTouchPoints: 5 }),
    false,
  );
  assert.equal(
    offerOpenInApp({ ...web, userAgent: UA.iphone, maxTouchPoints: 5 }),
    false,
  );
  assert.equal(
    offerOpenInApp({ ...web, userAgent: UA.mac, maxTouchPoints: 5 }),
    false,
  );
  // A Stoat build has no Sloga app to open
  assert.equal(offerOpenInApp({ ...web, isStoat: true }), false);
});

test("isInAppLink: the public app origin counts as in-app in the shells", () => {
  const shell = ["app://bundle", "https://app.sloga.gg"];
  const link = (href: string) => new URL(href);
  assert.equal(
    isInAppLink(link("https://app.sloga.gg/invite/Ab3dEf9h"), shell),
    true,
  );
  assert.equal(
    isInAppLink(
      link("https://app.sloga.gg/server/01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      shell,
    ),
    true,
  );
  // Electron registers app: as a standard scheme, so the renderer's URL
  // gives it a real origin; node's URL does not ("null"), hence the literal.
  assert.equal(
    isInAppLink(
      { origin: "app://bundle", pathname: "/invite/Ab3dEf9h" },
      shell,
    ),
    true,
  );
  assert.equal(isInAppLink(link("https://app.sloga.gg/friends"), shell), true);
  assert.equal(
    isInAppLink(
      link("https://app.sloga.gg/discover/server/01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      shell,
    ),
    true,
  );
  // Same host, not an app route: stays a normal link (a file, the API, an
  // update feed...), even when an app word appears later in the path.
  for (const path of [
    "/updates/latest.json",
    "/updates/desktop/latest.json",
    "/autumn/attachments/abc/channel_notes.pdf",
    "/autumn/icons/x/server.png",
    "/api/servers/01ARZ3NDEKTSV4RRFFQ69G5FAV",
    "/api/invites/Ab3dEf9h",
    "/january/embed?url=https://x/invite/y",
    "/translate-models/en-de/model.bin",
    "/.well-known/apple-app-site-association",
    "/blog/invite-guide",
    "/invitefoo",
    "/friends-popout",
  ]) {
    assert.equal(
      isInAppLink(link(`https://app.sloga.gg${path}`), shell),
      false,
      path,
    );
  }
  // Other hosts never count, look-alikes included.
  assert.equal(
    isInAppLink(link("https://evil.example/invite/Ab3dEf9h"), shell),
    false,
  );
  assert.equal(
    isInAppLink(link("https://app.sloga.gg.evil.example/invite/x"), shell),
    false,
  );
  assert.equal(
    isInAppLink(link("http://app.sloga.gg/invite/Ab3dEf9h"), shell),
    false,
  );
  // Web: only the page's own origin was passed, unchanged behavior.
  assert.equal(
    isInAppLink(link("https://app.sloga.gg/invite/Ab3dEf9h"), [
      "https://app.sloga.gg",
    ]),
    true,
  );
  assert.equal(
    isInAppLink(link("https://app.sloga.gg/invite/Ab3dEf9h"), ["app://bundle"]),
    false,
  );
});
