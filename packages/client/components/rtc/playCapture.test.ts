/**
 * A restarted camera capture is played, or closed.
 *
 *   node --test components/rtc/playCapture.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { playCapture } from "./playCapture.ts";

function capture() {
  const state = { stopped: 0 };
  return { state, track: { stop: () => void state.stopped++ } };
}

test("a capture that plays is left alone", async () => {
  const { state, track } = capture();
  await playCapture({ play: async () => {} }, track, 5);
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(state.stopped, 0);
});

test("a capture that never delivers a frame is closed, and said so", async () => {
  const { state, track } = capture();
  const video = { play: () => new Promise<void>(() => {}) };
  await assert.rejects(playCapture(video, track, 5), /no frames/);
  assert.equal(state.stopped, 1);
});

test("a capture that cannot be played is closed, with the reason kept", async () => {
  const { state, track } = capture();
  const error = new Error("interrupted");
  const video = { play: () => Promise.reject(error) };
  await assert.rejects(playCapture(video, track, 5), error);
  assert.equal(state.stopped, 1);
});
