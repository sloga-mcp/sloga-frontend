/**
 * Resizing the call over a video embed stuck: the embed is a frame of another
 * site, and it took the pointer events once the pointer was over it. The
 * handle captures the pointer, so they keep coming to the call.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(
  new URL("./VoiceCallCard.tsx", import.meta.url),
  "utf8",
);

test("the resize handle captures the pointer and ends on a cancel", () => {
  const down = source.match(/function resizeDown\([\s\S]*?\n {2}\}/)?.[0];
  assert.ok(down);
  assert.match(down, /\.setPointerCapture\(e\.pointerId\)/);
  for (const [event, handler] of [
    ["pointermove", "resizeMove"],
    ["pointerup", "resizeUp"],
    ["pointercancel", "resizeUp"],
  ])
    assert.ok(
      down.includes(`document.addEventListener("${event}", ${handler}, opt)`),
      event,
    );
});
