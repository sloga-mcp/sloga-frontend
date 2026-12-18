// Source-scan spec for `ChunkedFileCard.tsx`. Its decisions are in
// `chunkedFileCardView.ts` (own spec), and `ChunkedFileCard.test.ts` renders
// it for real; this pins the wiring a render cannot show:
//
//  C1  only a press downloads: the card never names `chunkedDownload` or
//      `confirmed` itself; the view module says `confirmed: true` once, in
//      its press handler; the card reaches that handler from the Download
//      and Retry buttons' `onClick` and nowhere else, and runs no effect,
//      mount hook or timer that could press for the user;
//  C2  every button is behind the model's `offers(...)`, so `arrivedTooEarly`
//      (no actions) shows none; the prop reaches the model;
//  C3  accessible: each button has a type and a label; the bar is a
//      `progressbar` with its min, max and value;
//  C4  no path, URL or token: the card renders the name, the size and the
//      module's copy, never an error's text, and fetches nothing;
//  C5  Panda landmines: string-tag `styled` only, no `use:floating`;
//  C6  no state of its own: what a save shows and whether the user pressed
//      are the bridge's, so a remounted card shows the same; the time a
//      wait is counted from is the shared minute clock, never `Date.now`.
//
// Run: node --conditions=browser --test \
//   components/app/interface/channels/text/ChunkedFileCard.scan.test.ts
// `CHUNKED_FILE_CARD_TSX=<path>` / `CHUNKED_CARD_VIEW_TS=<path>` scan another
// copy (named controls).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const SRC = readFileSync(
  process.env.CHUNKED_FILE_CARD_TSX ||
    new URL("./ChunkedFileCard.tsx", import.meta.url),
  "utf8",
);
const VIEW_SRC = readFileSync(
  process.env.CHUNKED_CARD_VIEW_TS ||
    new URL("./chunkedFileCardView.ts", import.meta.url),
  "utf8",
);

/** Code without comments, so prose never counts. */
function code(s: string): string {
  return s
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1");
}

const CODE = code(SRC);
const VIEW = code(VIEW_SRC);

const count = (needle: string | RegExp, src = CODE) =>
  typeof needle === "string"
    ? src.split(needle).length - 1
    : (src.match(new RegExp(needle.source, needle.flags + "g")) ?? []).length;

function between(src: string, start: string, end: string): string {
  const a = src.indexOf(start);
  assert.ok(a >= 0, `missing: ${start}`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b >= 0, `missing end ${end} after ${start}`);
  return src.slice(a, b + end.length);
}

/** Each `<button ...>...</button>` of the card. */
const buttons = () => CODE.match(/<button\b[\s\S]*?<\/button>/g) ?? [];

test("C1: the view module says confirmed: true once, in the Download press", () => {
  assert.equal(count("confirmed", VIEW), 1);
  assert.equal(count("chunkedDownload(", VIEW), 1);
  assert.match(
    VIEW,
    /download: \(\) => e2ee\.chunkedDownload\(target, \{ confirmed: true \}\)/,
  );
});

test("C1: the card never downloads by itself", () => {
  assert.equal(count("chunkedDownload"), 0);
  assert.equal(count("confirmed"), 0);
  // the one place the press handler is called
  assert.equal(count(".download()"), 1);
  const handler = between(CODE, "function download() {", "\n  }");
  assert.match(handler, /taps\(\)\.download\(\)/);
  // reached from the Download and Retry buttons only: every use of the
  // handler as a value (not a call, a word in copy, a string, a glyph or a
  // field) is one of their onClick
  assert.equal(
    count(/(?<![."\w> ])download(?![\w"(< ])/),
    count("onClick={download}"),
  );
  assert.equal(count("onClick={download}"), 2);
  for (const hook of [
    "createEffect",
    "createRenderEffect",
    "createComputed",
    "onMount",
    "untrack",
    "setTimeout",
    "setInterval",
    "queueMicrotask",
  ]) {
    assert.equal(count(hook), 0, hook);
  }
});

test("C1: Cancel and Save call their own handlers, from their own buttons", () => {
  assert.equal(count("taps().cancel()"), 1);
  assert.equal(count("runChunkedSave(taps().save)"), 1);
  assert.equal(count("onClick={cancel}"), 1);
  assert.equal(count("onClick={save}"), 1);
});

test("C2: every button sits behind offers(), and arrivedTooEarly reaches the model", () => {
  const all = buttons();
  assert.equal(all.length, 4);
  for (const action of ["download", "retry", "cancel", "save"]) {
    assert.equal(count(`<Show when={offers("${action}")}>`), 1, action);
  }
  // nothing between a Show and its button but whitespace
  assert.equal(count(/<Show when=\{offers\("\w+"\)\}>\s*<button\b/), 4);
  assert.match(CODE, /arrivedTooEarly: props\.arrivedTooEarly/);
  assert.match(CODE, /props\.e2ee\.chunkedView\(props\.target\)/);
});

test("C3: buttons have a type and a label; the bar has its aria values", () => {
  for (const b of buttons()) {
    assert.match(b, /type="button"/);
    assert.match(b, /aria-label=\{\w+\(\)\}/);
  }
  const bar = between(CODE, 'role="progressbar"', ">");
  for (const attr of [
    "aria-label=",
    "aria-valuemin=",
    "aria-valuemax=",
    "aria-valuenow=",
  ]) {
    assert.ok(bar.includes(attr), attr);
  }
});

test("C4: no error text, path, URL or fetch reaches the card", () => {
  for (const needle of [
    ".message",
    "String(",
    "JSON.stringify",
    "fetch(",
    "attachmentUrl",
    "protectedAttachmentUrl",
    "src=",
    "href=",
    "innerHTML",
    "console.",
  ]) {
    assert.equal(count(needle), 0, needle);
  }
  // the save's outcome is a note kind, never the rejection itself
  assert.match(CODE, /void runChunkedSave\(taps\(\)\.save\);/);
  assert.equal(count("catch"), 0);
});

test("C6: no state of its own; the bridge keeps it, the shared clock dates it", () => {
  for (const local of ["createSignal", "createStore", "let ", "Date.now"]) {
    assert.equal(count(local), 0, local);
  }
  assert.match(
    CODE,
    /const asked = \(\) => props\.e2ee\.chunkedAsked\(props\.target\);/,
  );
  assert.match(CODE, /<Hint role=\{asked\(\) \? "status" : undefined\}>/);
  assert.match(CODE, /const now = useChunkedClock\(\);/);
  assert.match(CODE, /now: now\(\),/);
  assert.match(CODE, /chunkedLineCopy\(model\(\)\.line, now\(\)\)/);
});

test("C5: string-tag styled only, no use:floating", () => {
  const styledCalls = CODE.match(/\bstyled\(\s*[^\s,)]+/g) ?? [];
  assert.ok(styledCalls.length > 0);
  for (const call of styledCalls) {
    assert.match(call, /styled\(\s*"[a-z]+"$/, call);
  }
  assert.equal(count("use:floating"), 0);
});
