// Unit spec for the App Store filter on the patch notes — run with Node's
// built-in runner:
//   node --conditions=browser --test components/modal/modals/changelogStore.test.ts
// Focus: App Review guideline 2.3.10. Nothing the App Store build shows as
// patch notes may name Android, and no other build's notes may change.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { CHANGELOGS } from "./changelogData.ts";
import { changelogForChannel, changelogsForChannel } from "./changelogStore.ts";

const entry = (markdown_content: string) => ({
  id: "t",
  title: "Patch Notes",
  published_at: "2026-12-01T00:00:00.000Z",
  markdown_content,
});

const store = (markdown: string) =>
  changelogForChannel(entry(markdown), "appstore")?.markdown_content;

const OTHER_PLATFORM =
  /android|google[ -]?play|play store|\bapks?\b|google-free|f-droid/i;

test("every other channel gets the very same notes", () => {
  for (const channel of ["web", "sideload", "play", "foss"] as const) {
    const all = changelogsForChannel(CHANGELOGS, channel);
    assert.equal(all.length, CHANGELOGS.length);
    all.forEach((e, i) => assert.equal(e, CHANGELOGS[i]));
  }
});

test("no shipped entry names Android in the App Store build", () => {
  const all = changelogsForChannel(CHANGELOGS, "appstore");
  for (const e of all) {
    assert.doesNotMatch(e.markdown_content, OTHER_PLATFORM, e.id);
    assert.doesNotMatch(e.title, OTHER_PLATFORM, e.id);
  }
  // The filter trims entries; it must not empty the history
  assert.ok(all.length >= CHANGELOGS.length - 5, `${all.length} entries left`);
});

test("the source notes are not modified", () => {
  const before = JSON.stringify(CHANGELOGS);
  changelogsForChannel(CHANGELOGS, "appstore");
  assert.equal(JSON.stringify(CHANGELOGS), before);
});

test("an Android bullet goes, its neighbours stay", () => {
  assert.equal(
    store("## v1.0.0: A\n\n### Fixes\n- One\n- **Android:** two\n- Three\n"),
    "## v1.0.0: A\n\n### Fixes\n- One\n- Three\n",
  );
});

test("a bullet takes its wrapped lines and nested bullets with it", () => {
  assert.equal(
    store("## v1.0.0\n\n- One\n- Two\n  on Android\n  - nested\n- Three\n"),
    "## v1.0.0\n\n- One\n- Three\n",
  );
});

test("a section headed for Android goes whole, up to the next heading", () => {
  assert.equal(
    store("## v1.0.0\n\n### Slim (Android app)\n- A\n\n### Chat\n- B\n"),
    "## v1.0.0\n\n### Chat\n- B\n",
  );
});

test("a section headed for Android and iPhone stays, without the list", () => {
  assert.equal(
    store("## v1.0.0\n\n### Lock (Android and iPhone apps)\n- A\n"),
    "## v1.0.0\n\n### Lock\n- A\n",
  );
});

test("a heading left with nothing under it goes", () => {
  assert.equal(
    store("## v1.0.0\n\n### Fixes\n- Android only\n\n### Chat\n- B\n"),
    "## v1.0.0\n\n### Chat\n- B\n",
  );
});

test("a release title naming Android keeps its version only", () => {
  assert.equal(
    store("## v0.67.0 — Android Screen Share Audio and More\n\n- B\n"),
    "## v0.67.0\n\n- B\n",
  );
});

test("an entry with nothing left is dropped", () => {
  assert.equal(store("## v1.0.0: Android\n\n- The Android app\n"), undefined);
});

test("store names and APKs count as Android", () => {
  for (const word of ["Google Play", "the Play Store", "an APK", "F-Droid"]) {
    assert.equal(
      store(`## v1.0.0\n\n- A\n- Get ${word}\n`),
      "## v1.0.0\n\n- A\n",
    );
  }
});

test("the popup, the history and the Home card all use the filter", () => {
  const read = (path: string) =>
    readFileSync(new URL(path, import.meta.url), "utf8");
  const modal = read("./Changelog.tsx");
  assert.match(
    modal,
    /changelogForChannel\(CHANGELOGS\[0\], distributionChannel\(\)\)/,
  );
  assert.match(
    modal,
    /changelogsForChannel\(CHANGELOGS, distributionChannel\(\)\)/,
  );
  // The Home card's own highlight copy is not in the notes
  const card = read("../../../src/interface/home/WhatsNewCard.tsx");
  const named = card
    .split("\n")
    .filter((l) => /android/i.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l));
  for (const line of named) {
    const at = card.indexOf(line);
    assert.match(
      card.slice(Math.max(0, at - 200), at),
      /distributionChannel\(\) !== "appstore"/,
      line,
    );
  }
});
