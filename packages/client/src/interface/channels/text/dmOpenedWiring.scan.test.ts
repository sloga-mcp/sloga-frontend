// Source-scan spec for the wiring of the message status "opened" moment
// (Slice 3, D5, W3 audit fixes). The pure decisions are spec'd in
// dmOpenedMoment.test.ts, listBottom.test.ts and newestOnScreen.test.ts;
// this pins that the views and the list actually feed them. The files
// cannot load under Node (Solid JSX, the client context), so they are read
// as text:
//
//  W1  useDirectMessageStatus.ts builds the moment from every live input
//      (modal store, the list's answer, the side column, the end, focus,
//      visibility, the app lock), re-measures the list and asks the phone's
//      lock screen when the trigger fires, and only then reports, bounding
//      the encrypted receipt by the newest message shown at the FINAL
//      re-measure; it listens for messages in DMs only.
//  W2  TextChannel.tsx hands the hook the list's own answer (not a guess),
//      its fresh re-check, the phone drawer and side column, and lets only
//      a 1:1 DM list measure.
//  W3  ChatWindowView.tsx does the same for a chat window.
//  W4  Messages.tsx clears its "loaded for" before the load awaits and sets
//      it only after the load finished, reports the per-channel answer, and
//      passes the list's measurement in both directions.
//  W5  ListView2.tsx measures through measureListBottom (hit-test included)
//      on scroll, resize, fullscreen/visibility changes, focus and a timer,
//      and answers a fresh check.
//
// Run: node --test --conditions=browser \
//   src/interface/channels/text/dmOpenedWiring.scan.test.ts
// Declared test count: 5 (the runner also exits 0 when it finds no tests at
// all, so compare this against its pass count).
// `DM_WIRING_HOOK`, `DM_WIRING_TEXTCHANNEL`, `DM_WIRING_CHATWINDOW`,
// `DM_WIRING_MESSAGES`, `DM_WIRING_LISTVIEW` scan other copies (controls).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const CLIENT_ROOT = resolve(HERE, "../../../..");

function read(env: string | undefined, path: string): string {
  return readFileSync(env || path, "utf8");
}

const HOOK = read(
  process.env.DM_WIRING_HOOK,
  resolve(HERE, "useDirectMessageStatus.ts"),
);
const TEXT_CHANNEL = read(
  process.env.DM_WIRING_TEXTCHANNEL,
  resolve(HERE, "TextChannel.tsx"),
);
const CHAT_WINDOW = read(
  process.env.DM_WIRING_CHATWINDOW,
  resolve(CLIENT_ROOT, "components/chatWindows/ChatWindowView.tsx"),
);
const MESSAGES = read(
  process.env.DM_WIRING_MESSAGES,
  resolve(CLIENT_ROOT, "components/app/interface/channels/text/Messages.tsx"),
);
const LIST_VIEW = read(
  process.env.DM_WIRING_LISTVIEW,
  resolve(CLIENT_ROOT, "components/ui/components/utils/ListView2.tsx"),
);

// ---- Source helpers ---------------------------------------------------------

/** Drop comments (block and whole-line) so prose never counts as code. */
function code(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function count(s: string, needle: string): number {
  return s.split(needle).length - 1;
}

/**
 * Index just past the closer matching the opener at `open`, skipping
 * strings, template literals and comments (good enough for these files).
 */
function matchPair(src: string, open: number): number {
  assert.equal(src[open], "{", "matchPair: not at {");
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      i = src.indexOf("\n", i);
      if (i < 0) return src.length;
      continue;
    }
    if (c === "/" && n === "*") {
      i = src.indexOf("*/", i + 2) + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < src.length && src[i] !== c; i++) {
        if (src[i] === "\\") i++;
      }
      continue;
    }
    if (c === "{") depth++;
    if (c === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  assert.fail("matchPair: unbalanced {}");
}

/** The body of the first function whose header matches `header`. */
function bodyOf(src: string, header: RegExp): string {
  const at = src.search(header);
  assert.ok(at >= 0, `missing ${header}`);
  const open = src.indexOf("{", at);
  return src.slice(open, matchPair(src, open));
}

// ---- W1 ---------------------------------------------------------------------

test("W1 the hook builds the moment from every live input and re-checks before reporting", () => {
  const hook = code(HOOK);

  // The moment's inputs: none of them may be a constant
  assert.match(
    hook,
    /openedMomentHolds\(\{\s*channel: opts\.channel\(\),\s*chatVisible: opts\.chatVisible\(\),\s*sidePanelCovering: opts\.sidePanelCovering\(\),\s*modalOpen: modals\.isOpen\(\),\s*atEnd: opts\.atEnd\(\),\s*newestOnScreen: newest,\s*windowFocused: presence\.focused\(\),\s*documentVisible: presence\.visible\(\),\s*appLocked: appLocked\(\),\s*\}\) && supported\(\)/,
  );
  assert.equal(count(hook, "openedMomentHolds("), 1);
  assert.match(hook, /const modals = useModals\(\);/);

  // Scheduling reads the list's live answer; firing measures it again
  assert.match(
    hook,
    /trigger\.update\(\s*opts\.channel\(\)\.id,\s*momentHolds\(opts\.newestOnScreen\(\)\),\s*arrivals\(\),\s*\)/,
  );
  // Every re-check measures afresh and reads the shown bound from that same
  // measurement, overwriting any earlier one
  assert.match(
    hook,
    /const check = opts\.recheckNewestOnScreen\(\);\s*shownUpTo = check\?\.shownUpTo;\s*return \(?\s*opts\.channel\(\)\.id === channelId && momentHolds\(check\?\.channelId\)\s*\)?;/,
  );
  assert.equal(count(hook, "shownUpTo = "), 1);

  // The trigger fires through the re-check, never straight to a report
  assert.match(hook, /fire: \(channelId\) => void fireOpened\(channelId\),/);
  const fire = bodyOf(hook, /async function fireOpened\(/);
  const first = fire.indexOf("if (!holdsNow()) return;");
  const lock = fire.indexOf("phoneLock = await deviceLocked();");
  const last = fire.search(
    /if \(!mayReportOpened\(holdsNow\(\), phoneLock\)\) return;\s*noteOpened\(channelId, shownUpTo\);/,
  );
  assert.ok(first >= 0, "no re-check before asking the lock screen");
  assert.ok(lock > first, "the lock screen is not asked after the re-check");
  assert.ok(last > lock, "no re-check with the lock answer before reporting");
  assert.equal(count(hook, "noteOpened(channelId"), 2); // declaration + call
  assert.equal(count(hook, "noteOpened(channelId, shownUpTo);"), 1);

  // Neither side is called without a bound (no argument would report the
  // last message, or the newest cached row, which may not be on screen):
  // the early return comes before both calls
  const report = bodyOf(hook, /function noteOpened\(channelId: string/);
  const noBound = report.indexOf("if (shownUpTo === undefined) return;");
  assert.ok(noBound >= 0, "no early return without a bound");
  assert.ok(
    noBound < report.indexOf("channel.noteOpened(shownUpTo);") &&
      noBound < report.indexOf("e2ee.noteOpened(conversation, shownUpTo);"),
    "a side is called before the bound is checked",
  );
  assert.equal(count(hook, "channel.noteOpened("), 1);

  // The encrypted side gets the bound from the final measurement
  assert.match(hook, /e2ee\.noteOpened\(conversation, shownUpTo\);/);
  assert.equal(count(hook, "e2ee.noteOpened("), 1);
  assert.match(
    HOOK,
    /^import \{ deviceLocked \} from "@revolt\/rtc\/deviceLock";$/m,
  );

  // Messages are listened for in DMs only
  const listen = hook.indexOf('c.addListener("messageCreate", onMessage);');
  const guard = hook.lastIndexOf("if (!isDm()) return;", listen);
  assert.ok(listen > 0 && guard > 0, "messageCreate listened for outside DMs");
});

// ---- W2 ---------------------------------------------------------------------

test("W2 TextChannel feeds the hook the list's own answer, the drawer and the side column", () => {
  const src = code(TEXT_CHANNEL);
  const call = bodyOf(src, /useDirectMessageStatus\(/);
  assert.match(
    call,
    /^\{\s*channel: \(\) => props\.channel,\s*atEnd,\s*newestOnScreen,\s*recheckNewestOnScreen: \(\) => recheckNewest\?\.\(\),/,
  );
  assert.match(
    call,
    /chatVisible: \(\) => \{\s*const drawer = state\.appDrawer\(\);\s*return !drawer \|\| drawer\.state === SlideState\.SHOWN;\s*\},/,
  );
  assert.match(
    call,
    /sidePanelCovering: \(\) =>\s*!!state\.appDrawer\(\) && sidebarState\(\)\.state !== "default",/,
  );
  assert.match(call, /win: window,\s*doc: document,/);

  assert.match(
    src,
    /const \[newestOnScreen, setNewestOnScreen\] = createSignal<string>\(\);/,
  );
  // Never throws with the channel gone: the message list reads it from its
  // cleanup after a guest's server has dropped out of the client, and a
  // throw there froze the page (a guest who left, 2026-12-09).
  assert.match(
    src,
    /const statusList = \(\) => \{\s*const channel = props\.channel as Channel \| undefined;\s*return \(\s*channel !== undefined &&\s*client\(\)\.channels\.has\(channel\.id\) &&\s*channel\.type === "DirectMessage" &&\s*client\(\)\.messageStatusSupported\(\)\s*\);\s*\};/,
  );
  assert.match(
    src,
    /onNewestOnScreen=\{\s*statusList\(\) \? \(id\) => setNewestOnScreen\(id\) : undefined\s*\}/,
  );
  assert.match(
    src,
    /newestOnScreenCheckRef=\{\(check\) => \(recheckNewest = check\)\}/,
  );
  assert.equal(count(src, "setNewestOnScreen("), 2);
});

// ---- W3 ---------------------------------------------------------------------

test("W3 ChatWindowView feeds the hook the list's own answer and this window", () => {
  const src = code(CHAT_WINDOW);
  const call = bodyOf(src, /useDirectMessageStatus\(/);
  assert.match(
    call,
    /^\{\s*channel: \(\) => props\.channel,\s*atEnd,\s*newestOnScreen,\s*recheckNewestOnScreen: \(\) => recheckNewest\?\.\(\),\s*chatVisible: \(\) => true,\s*sidePanelCovering: \(\) => false,\s*win,\s*doc: ctx\.doc,\s*\}$/,
  );
  assert.match(
    src,
    /const \[newestOnScreen, setNewestOnScreen\] = createSignal<string>\(\);/,
  );
  assert.match(
    src,
    /const statusList = \(\) =>\s*props\.channel\.type === "DirectMessage" &&\s*client\(\)\.messageStatusSupported\(\);/,
  );
  assert.match(
    src,
    /onNewestOnScreen=\{\s*statusList\(\) \? \(id\) => setNewestOnScreen\(id\) : undefined\s*\}/,
  );
  assert.match(
    src,
    /newestOnScreenCheckRef=\{\(check\) => \(recheckNewest = check\)\}/,
  );
  assert.equal(count(src, "setNewestOnScreen("), 2);
});

// ---- W4 ---------------------------------------------------------------------

test("W4 Messages clears 'loaded for' before the load awaits and sets it only once it finished", () => {
  const src = code(MESSAGES);
  const load = bodyOf(src, /async function caseInitialLoad\(/);

  const firstAwait = load.indexOf("await ");
  const lastAwait = load.lastIndexOf("await ");
  const clear = load.indexOf("setLoadedFor(undefined);");
  const capture = load.indexOf("const loadingFor = props.channel.id;");
  const preempted = load.indexOf("if (preempted())");
  assert.ok(firstAwait > 0, "the load no longer awaits");
  assert.ok(clear >= 0 && clear < firstAwait, "not cleared before the await");
  assert.ok(capture >= 0 && capture < firstAwait, "id not captured first");

  const set = load.search(/setFetching\(\);\s*setLoadedFor\(loadingFor\);/);
  assert.ok(set > lastAwait, "set before the load finished");
  assert.ok(set > preempted, "set before the pre-emption check");
  // Only these two writes, anywhere in the file
  assert.equal(count(src, "setLoadedFor("), 2);
  assert.equal(count(load, "setLoadedFor("), 2);

  // The per-channel answer, live and fresh
  assert.match(
    src,
    /props\.onNewestOnScreen\?\.\(\s*newestOnScreen\(\{\s*channelId: props\.channel\.id,\s*loadedFor: loadedFor\(\),\s*endLoaded: atEnd\(\),\s*bottomVisible: bottomVisible\(\),\s*\}\),\s*\)/,
  );
  // One fresh measurement answers both: on screen, and the newest row shown
  assert.match(
    src,
    /function checkNewestOnScreen\(\): NewestOnScreenCheck \{\s*const bottom = checkBottom\?\.\(\);\s*const channelId = newestOnScreen\(\{\s*channelId: props\.channel\.id,\s*loadedFor: loadedFor\(\),\s*endLoaded: atEnd\(\),\s*bottomVisible: bottom\?\.visible \?\? false,\s*\}\);\s*return \{\s*channelId,\s*shownUpTo:\s*channelId && bottom\s*\? bottom\.newestShown\(messages\(\)\.map\(\(message\) => message\.id\)\)\s*: undefined,\s*\};\s*\}/,
  );
  assert.equal(count(src, "checkBottom?.()"), 1);
  assert.match(
    src,
    /props\.newestOnScreenCheckRef\?\.\(checkNewestOnScreen\);/,
  );

  // The list's measurement, in both directions, on the ListView2 element
  const tagAt = src.indexOf("<ListView2\n");
  assert.ok(tagAt > 0, "no <ListView2 element");
  const list = src.slice(tagAt);
  const tagEnd = list.indexOf(">\n");
  const tag = list.slice(0, tagEnd);
  assert.match(
    tag,
    /onBottomVisible=\{\s*props\.onNewestOnScreen \? \(v\) => setBottomVisible\(v\) : undefined\s*\}/,
  );
  assert.match(tag, /bottomCheckRef=\{\(check\) => \(checkBottom = check\)\}/);
  assert.equal(count(src, "setBottomVisible("), 1);
});

// ---- W5 ---------------------------------------------------------------------

test("W5 ListView2 measures through measureListBottom on every trigger and answers a fresh check", () => {
  const src = code(LIST_VIEW);
  assert.match(
    LIST_VIEW,
    /^import \{\s*type ListBottomCheck,\s*measureListBottom,\s*measureNewestShown,\s*\} from "\.\/listBottom";$/m,
  );
  assert.match(
    src,
    /return measureListBottom\(\{\s*scroller: ref,\s*content,\s*doc: ref\.ownerDocument,\s*\}\);/,
  );
  assert.match(src, /<div ref=\{content\} class=\{container\(\)\}>/);

  // Scroll (after the Chromium cap), resize, fullscreen, visibility, focus
  assert.match(
    src,
    /if \(e\.target\.scrollTop > 0\) \{\s*e\.target\.scrollTop = 0;\s*\}\s*measureBottom\(props\.onBottomVisible\);/,
  );
  const setup = bodyOf(
    src,
    /createEffect\(\(\) => \{\s*const report = props\.onBottomVisible;/,
  );
  for (const needle of [
    "new view.ResizeObserver(measure)",
    "observer.observe(ref);",
    "observer.observe(content);",
    'doc.addEventListener("fullscreenchange", measure);',
    'doc.addEventListener("visibilitychange", measure);',
    'view.addEventListener("focus", measure);',
    "view.setInterval(",
    "report(false);",
  ]) {
    assert.ok(setup.includes(needle), `missing: ${needle}`);
  }

  // The fresh check measures and reports
  assert.match(
    src,
    /function checkBottomNow\(\): ListBottomCheck \{\s*const visible = bottomVisibleNow\(\);\s*props\.onBottomVisible\?\.\(visible\);\s*return \{\s*visible,\s*newestShown: \(idsNewestFirst\) =>\s*ref && ref\.isConnected\s*\? measureNewestShown\(\s*\{ scroller: ref, doc: ref\.ownerDocument \},\s*idsNewestFirst,\s*\)\s*: undefined,\s*\};\s*\}/,
  );
  assert.match(src, /props\.bottomCheckRef\?\.\(checkBottomNow\);/);
});
