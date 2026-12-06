// Unit spec for newestOnScreen (which channel has its newest message on
// screen in a message list). Run from packages/client:
//   node --test --conditions=browser components/app/interface/channels/text/newestOnScreen.test.ts
// Declared test count: 5 (the runner also exits 0 when it finds no tests at
// all, so compare this against its pass count).
//
// `NEWEST_ON_SCREEN_TS=<path>` loads another copy of the module (known-bad
// controls).
import assert from "node:assert/strict";
import { test } from "node:test";

import type * as Module from "./newestOnScreen.ts";

const { newestOnScreen } = (await import(
  process.env.NEWEST_ON_SCREEN_TS || "./newestOnScreen.ts"
)) as typeof Module;

const A = "01AAAAAAAAAAAAAAAAAAAAAAAA";
const B = "01BBBBBBBBBBBBBBBBBBBBBBBB";

function input(over: Partial<Module.NewestOnScreenInput> = {}) {
  return {
    channelId: A,
    loadedFor: A,
    endLoaded: true,
    bottomVisible: true,
    ...over,
  };
}

test("loaded, end loaded and scrolled to the bottom names the channel", () => {
  assert.equal(newestOnScreen(input()), A);
});

test("scrolled up with the end loaded names nothing", () => {
  assert.equal(newestOnScreen(input({ bottomVisible: false })), undefined);
});

test("at the bottom of a list whose end is not loaded names nothing", () => {
  assert.equal(newestOnScreen(input({ endLoaded: false })), undefined);
});

test("while the initial load runs (nothing loaded yet) names nothing", () => {
  assert.equal(newestOnScreen(input({ loadedFor: undefined })), undefined);
});

test("a list reused for another channel names nothing until that one loads", () => {
  // A chat window swaps tabs without remounting: the end and the scroll
  // position carry over from the previous channel
  assert.equal(
    newestOnScreen(input({ channelId: B, loadedFor: A })),
    undefined,
  );
  assert.equal(newestOnScreen(input({ channelId: B, loadedFor: B })), B);
});
