/**
 * The camera recovery's rules, driven through fake timers and a fake camera.
 *
 *   node --test components/rtc/cameraRecovery.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type CameraAttemptResult,
  type CameraHealth,
  type CameraLoss,
  CAMERA_ATTEMPT_TIMEOUT_MS,
  CAMERA_RECOVERY_LIMIT_MS,
  CAMERA_RETRY_DELAYS_MS,
  CAMERA_STABLE_MS,
  CAMERA_WATCH_LIMITS,
  CAMERA_WATCH_MS,
  CameraRecovery,
} from "./cameraRecovery.ts";

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function rig(options: { mayRetry?: boolean } = {}) {
  let time = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const state = {
    health: "ok" as CameraHealth,
    results: [] as (CameraAttemptResult | Promise<CameraAttemptResult>)[],
    attemptsAt: [] as number[],
    turnedOff: [] as boolean[],
    syncs: 0,
    shown: [] as [CameraLoss | undefined, boolean][],
  };
  const recovery = new CameraRecovery({
    now: () => time,
    setTimeout: (fn, ms) => {
      timers.set(++nextId, { at: time + ms, fn });
      return nextId;
    },
    clearTimeout: (id) => void timers.delete(id as number),
    mayRetry: () => options.mayRetry ?? true,
    attempt: async () => {
      state.attemptsAt.push(time);
      return state.results.shift() ?? "failed";
    },
    turnOff: async (down) => void state.turnedOff.push(down),
    health: () => state.health,
    syncEffects: () => void state.syncs++,
    // Only what changes on screen; a call starts with nothing to show.
    onChange: (loss, on) => {
      const [wasLoss, wasOn] = state.shown.at(-1) ?? [undefined, true];
      if (loss !== wasLoss || on !== wasOn) state.shown.push([loss, on]);
    },
  });
  /** Run the clock forward, each timer at its own time. */
  const advance = async (ms: number) => {
    const end = time + ms;
    for (;;) {
      await flush();
      const due = [...timers]
        .filter(([, t]) => t.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      time = Math.max(time, due[1].at);
      due[1].fn();
    }
    time = end;
    await flush();
  };
  return { recovery, state, advance, timers };
}

test("a lost camera is retried after a second and is on again when that works", async () => {
  const { recovery, state, advance } = rig();
  recovery.turnedOn();
  recovery.muted(true);
  assert.deepEqual(state.shown, [["recovering", true]], "the button stays on");
  state.results = ["on"];
  await advance(999);
  assert.equal(state.attemptsAt.length, 0);
  await advance(1);
  assert.deepEqual(state.attemptsAt, [1_000]);
  assert.deepEqual(state.shown.at(-1), [undefined, true]);
  await advance(120_000);
  assert.equal(state.attemptsAt.length, 1, "nothing more to do");
});

test("the attempts are spaced out, bounded, and end with the camera off and said so", async () => {
  const { recovery, state, advance, timers } = rig();
  recovery.turnedOn();
  recovery.muted(true);
  await advance(10 * 60_000);
  let at = 0;
  assert.deepEqual(
    state.attemptsAt,
    CAMERA_RETRY_DELAYS_MS.map((delay) => (at += delay)),
  );
  assert.deepEqual(state.shown, [
    ["recovering", true],
    ["lost", false],
  ]);
  assert.equal(recovery.loss, "lost");
  assert.equal(timers.size, 0, "no timer outlives giving up");
});

test("turning the camera off ends the recovery between attempts", async () => {
  const { recovery, state, advance, timers } = rig();
  recovery.turnedOn();
  recovery.muted(true);
  await advance(1_000);
  assert.equal(state.attemptsAt.length, 1);
  recovery.turnedOff();
  assert.deepEqual(state.shown.at(-1), [undefined, false]);
  assert.equal(timers.size, 0);
  await advance(10 * 60_000);
  assert.equal(state.attemptsAt.length, 1);
});

test("an attempt overtaken by a camera-off changes nothing when it succeeds later", async () => {
  const { recovery, state, advance, timers } = rig();
  let open!: (result: CameraAttemptResult) => void;
  state.results = [new Promise((resolve) => (open = resolve))];
  recovery.turnedOn();
  recovery.muted(true);
  await advance(1_000);
  assert.equal(recovery.attempting, true, "the caller can tell it must end it");
  recovery.turnedOff();
  assert.equal(recovery.attempting, false);
  const shown = state.shown.length;
  open("on");
  await advance(10 * 60_000);
  assert.equal(state.shown.length, shown);
  assert.equal(recovery.loss, undefined);
  assert.equal(timers.size, 0, "and no watch was started");
});

test("a mute after our own camera-off, or on a camera that was never on, is not a loss", async () => {
  const { recovery, state, advance } = rig();
  recovery.muted(true);
  recovery.turnedOn();
  recovery.turnedOff();
  recovery.muted(true);
  recovery.muted(false);
  await advance(10 * 60_000);
  assert.deepEqual(state.shown, []);
  assert.equal(state.attemptsAt.length, 0);
});

test("a mute with no lost device behind it is shown and never undone", async () => {
  const { recovery, state, advance } = rig();
  recovery.turnedOn();
  recovery.muted(false);
  assert.deepEqual(state.shown, [["lost", false]]);
  await advance(10 * 60_000);
  assert.equal(state.attemptsAt.length, 0);
});

test("where a press is needed to reopen a camera, the loss is only shown", async () => {
  const { recovery, state, advance } = rig({ mayRetry: false });
  recovery.turnedOn();
  recovery.muted(true);
  assert.deepEqual(state.shown, [["lost", false]]);
  await advance(10 * 60_000);
  assert.equal(state.attemptsAt.length, 0);
});

test("'wait' costs no attempt but does not go on forever", async () => {
  const { recovery, state, advance } = rig();
  recovery.turnedOn();
  recovery.muted(true);
  state.results = Array.from({ length: 20 }, () => "wait" as const);
  await advance(20_000);
  assert.equal(recovery.loss, "recovering", "20 waits and still trying");
  state.results = ["on"];
  await advance(1_000);
  assert.equal(recovery.loss, undefined);

  const stuck = rig();
  stuck.recovery.turnedOn();
  stuck.recovery.muted(true);
  stuck.state.results = Array.from({ length: 500 }, () => "wait" as const);
  await stuck.advance(CAMERA_RECOVERY_LIMIT_MS + 1_000);
  assert.equal(stuck.recovery.loss, "lost");
  assert.ok(stuck.state.attemptsAt.at(-1)! <= CAMERA_RECOVERY_LIMIT_MS);
});

test("'stop' ends the recovery with a notice, 'refused' without one", async () => {
  for (const [result, shown] of [
    ["stop", ["lost", false]],
    ["refused", [undefined, false]],
  ] as const) {
    const { recovery, state, advance } = rig();
    recovery.turnedOn();
    recovery.muted(true);
    state.results = [result];
    await advance(10 * 60_000);
    assert.equal(state.attemptsAt.length, 1, result);
    assert.deepEqual(state.shown.at(-1), shown, result);
  }
});

test("an attempt that never settles is given up on and its camera taken down", async () => {
  const { recovery, state, advance } = rig();
  state.results = [new Promise(() => {})];
  recovery.turnedOn();
  recovery.muted(true);
  await advance(1_000 + CAMERA_ATTEMPT_TIMEOUT_MS - 1);
  assert.equal(recovery.loss, "recovering");
  await advance(1);
  assert.equal(recovery.loss, "lost");
  assert.deepEqual(state.turnedOff, [true]);
  await advance(10 * 60_000);
  assert.equal(state.attemptsAt.length, 1);
});

test("a camera that keeps dropping runs out of attempts; one that stayed on gets them back", async () => {
  const { recovery, state, advance } = rig();
  recovery.turnedOn();
  for (let i = 0; i < CAMERA_RETRY_DELAYS_MS.length; i++) {
    state.results = ["on"];
    recovery.muted(true);
    await advance(CAMERA_RETRY_DELAYS_MS[i]);
    assert.equal(recovery.loss, undefined, `recovered ${i + 1}`);
    await advance(3_000);
  }
  recovery.muted(true);
  assert.equal(recovery.loss, "lost");

  const stable = rig();
  stable.recovery.turnedOn();
  for (let i = 0; i < 8; i++) {
    stable.state.results = ["on"];
    stable.recovery.muted(true);
    await stable.advance(1_000);
    assert.equal(stable.recovery.loss, undefined, `recovered ${i + 1}`);
    await stable.advance(CAMERA_STABLE_MS);
  }
});

test("the unmute an attempt causes does not count as a camera-on of its own", async () => {
  const { recovery, state, advance } = rig();
  let open!: (result: CameraAttemptResult) => void;
  state.results = [new Promise((resolve) => (open = resolve))];
  recovery.turnedOn();
  recovery.muted(true);
  await advance(1_000);
  recovery.turnedOn();
  recovery.muted(false);
  assert.equal(recovery.loss, "recovering", "the attempt decides, not events");
  open("failed");
  await flush();
  assert.equal(recovery.loss, "recovering");
  await advance(2_000);
  assert.equal(state.attemptsAt.length, 2);
});

test("a camera with no frames is turned off and recovered, after enough reads in a row", async () => {
  for (const health of ["stalled", "ended"] as const) {
    const { recovery, state, advance } = rig();
    recovery.turnedOn();
    const reads = CAMERA_WATCH_LIMITS[health];
    state.health = health;
    await advance(CAMERA_WATCH_MS * (reads - 1));
    state.health = "ok";
    await advance(CAMERA_WATCH_MS);
    state.health = health;
    await advance(CAMERA_WATCH_MS * (reads - 1));
    assert.deepEqual(state.shown, [], `${health}: not in a row`);
    state.results = ["on"];
    await advance(CAMERA_WATCH_MS);
    assert.deepEqual(state.shown, [["recovering", true]], health);
    assert.deepEqual(state.turnedOff, [false], health);
    recovery.muted(false); // our own mute landing
    state.health = "ok";
    await advance(1_000);
    assert.deepEqual(state.shown.at(-1), [undefined, true], health);
  }
});

test("a phone's paused camera is left alone", async () => {
  const { recovery, state, advance } = rig({ mayRetry: false });
  recovery.turnedOn();
  state.health = "stalled";
  await advance(10 * 60_000);
  assert.deepEqual(state.shown, []);
  assert.deepEqual(state.turnedOff, []);
});

test("a dead background is handed to the effects sync, never retried here", async () => {
  const { recovery, state, advance } = rig();
  recovery.turnedOn();
  state.health = "effect-dead";
  const limit = CAMERA_WATCH_MS * CAMERA_WATCH_LIMITS["effect-dead"];
  await advance(limit - 1);
  assert.equal(state.syncs, 0);
  await advance(1);
  assert.equal(state.syncs, 1);
  assert.equal(state.attemptsAt.length, 0);
  // The sync fails closed and turns the camera off itself.
  recovery.failedClosed();
  await advance(10 * 60_000);
  assert.equal(state.syncs, 1);
  assert.deepEqual(state.shown, []);
});

test("a camera that is gone from the call is lost, or just off where none is allowed", async () => {
  const gone = rig();
  gone.recovery.turnedOn();
  gone.state.health = "gone";
  await gone.advance(CAMERA_WATCH_MS * CAMERA_WATCH_LIMITS.gone);
  assert.deepEqual(gone.state.shown, [["lost", false]]);
  assert.deepEqual(gone.state.turnedOff, [true], "it may still be open");

  const refused = rig();
  refused.recovery.turnedOn();
  refused.state.health = "refused";
  await refused.advance(CAMERA_WATCH_MS);
  assert.deepEqual(refused.state.shown, [[undefined, false]]);
  assert.deepEqual(refused.state.turnedOff, [true]);
});

test("a background failure during a recovery keeps the notice and stops the attempts", async () => {
  const { recovery, state, advance } = rig();
  recovery.turnedOn();
  recovery.muted(true);
  recovery.failedClosed();
  assert.equal(recovery.loss, "lost");
  await advance(10 * 60_000);
  assert.equal(state.attemptsAt.length, 0);
});

test("a camera that is sending always shows as on", () => {
  const { recovery, state } = rig();
  recovery.turnedOn();
  recovery.muted(false);
  recovery.dismiss();
  assert.deepEqual(state.shown.at(-1), [undefined, false]);
  recovery.turnedOn();
  assert.deepEqual(state.shown.at(-1), [undefined, true]);
});

test("the camera counts as wanted until it is turned off or given up on", async () => {
  const { recovery, advance } = rig();
  assert.equal(recovery.wanted, false);
  recovery.turnedOn();
  assert.equal(recovery.wanted, true);
  recovery.muted(true);
  assert.equal(recovery.wanted, true, "while it is being retried");
  await advance(CAMERA_RECOVERY_LIMIT_MS * 2);
  assert.deepEqual([recovery.loss, recovery.wanted], ["lost", false]);
  recovery.turnedOn();
  recovery.turnedOff();
  assert.equal(recovery.wanted, false);
});

test("dismiss clears a lost camera's notice and nothing else", () => {
  const { recovery, state } = rig();
  recovery.turnedOn();
  recovery.muted(true);
  recovery.dismiss();
  assert.equal(recovery.loss, "recovering");
  recovery.muted(true);
  recovery.failedClosed();
  recovery.dismiss();
  assert.equal(recovery.loss, undefined);
  assert.deepEqual(state.shown.at(-1), [undefined, false]);
});
