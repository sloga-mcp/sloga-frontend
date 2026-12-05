// Spec for the Android call-sound warm-up ("Separate call volume").
//   node --test --conditions=browser components/rtc/androidCallAudioWarmup.test.ts
//
// Two halves. The first calls the production helper with a fake clock and a
// fake getUserMedia. The second scans state.tsx (Node cannot load it) for the
// wiring: the warm-up is awaited BEFORE the call's AudioContext is built, a
// superseded join releases it, and it is released where the context is closed
// and once the join's own microphone step has settled.
//
// Point `CALL_AUDIO_WARMUP_STATE_FILE` at another copy of state.tsx (a
// known-bad control) to check that instead; the scan tests must fail.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  type CallAudioWarmup,
  type WarmupStream,
  CALL_AUDIO_WARMUP_HOLD_BOUND_MS,
  CALL_AUDIO_WARMUP_OPEN_BOUND_MS,
  CALL_AUDIO_WARMUP_SETTLE_MS,
  callAudioWarmupConstraints,
  joinWillOpenMic,
  openCallAudioWarmup,
  wantsCallAudioWarmup,
} from "./androidCallAudioWarmup.ts";

/** A clock the test moves by hand. */
function fakeClock() {
  let now = 0;
  let next = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    setTimeout(run: () => void, ms: number): unknown {
      const id = next++;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimeout(handle: unknown) {
      timers.delete(handle as number);
    },
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now && timers.delete(id)) timer.run();
      }
    },
    pending: () => timers.size,
  };
}

function fakeStream() {
  let stops = 0;
  const stream: WarmupStream = {
    getTracks: () => [{ stop: () => void stops++ }],
  };
  return { stream, stops: () => stops };
}

/** Let promise callbacks run. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

const HELD = () => Promise.resolve(true);

const ON = {
  platform: "android",
  enabled: true,
  webAudioMix: true,
  wantMic: true,
};

test("the warm-up is wanted only on Android, opted in, on the mix, mic on", () => {
  assert.equal(wantsCallAudioWarmup(ON), true);
  assert.equal(wantsCallAudioWarmup({ ...ON, platform: "ios" }), false);
  assert.equal(wantsCallAudioWarmup({ ...ON, platform: "web" }), false);
  assert.equal(wantsCallAudioWarmup({ ...ON, enabled: false }), false);
  assert.equal(wantsCallAudioWarmup({ ...ON, webAudioMix: false }), false);
  // Joining muted must never open the microphone.
  assert.equal(wantsCallAudioWarmup({ ...ON, wantMic: false }), false);
});

test("a join opens the microphone only unmuted, undeafened, outside AFK", () => {
  const open = { afk: false, deafened: false, micOn: true };
  assert.equal(joinWillOpenMic(open), true);
  assert.equal(joinWillOpenMic({ ...open, micOn: false }), false);
  assert.equal(joinWillOpenMic({ ...open, deafened: true }), false);
  assert.equal(joinWillOpenMic({ ...open, afk: true }), false);
});

test("the capture asks for exactly the call's own microphone settings", () => {
  // Every processing flag is stated, never left to a browser default: the
  // call's microphone shares this capture's source and inherits its setup.
  assert.deepEqual(callAudioWarmupConstraints({}), {
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
    video: false,
  });
  assert.deepEqual(
    callAudioWarmupConstraints({
      deviceId: { exact: "mic-1" },
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: true,
    }),
    {
      audio: {
        deviceId: { exact: "mic-1" },
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: true,
      },
      video: false,
    },
  );
});

test("without the microphone permission nothing is opened", async () => {
  const clock = fakeClock();
  let asked = 0;
  for (const held of [
    () => Promise.resolve(false),
    () => Promise.reject(new Error("not implemented")),
  ]) {
    const result = await openCallAudioWarmup({
      micPermissionHeld: held,
      getUserMedia: async () => {
        asked++;
        return fakeStream().stream;
      },
      capture: {},
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    assert.equal(result, undefined);
  }
  assert.equal(asked, 0, "getUserMedia would raise the permission prompt");
  assert.equal(clock.pending(), 0);
});

test("an opened capture is handed over only after the settle wait", async () => {
  const clock = fakeClock();
  const { stream, stops } = fakeStream();
  let result: CallAudioWarmup | undefined | "pending" = "pending";
  void openCallAudioWarmup({
    getUserMedia: async () => stream,
    micPermissionHeld: HELD,
    capture: {},
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  }).then((value) => (result = value));

  await tick();
  assert.equal(result, "pending");
  clock.advance(CALL_AUDIO_WARMUP_SETTLE_MS - 1);
  await tick();
  assert.equal(result, "pending");
  clock.advance(1);
  await tick();
  assert.notEqual(result, "pending");
  assert.notEqual(result, undefined);
  assert.equal(stops(), 0, "held, not stopped, until released");

  (result as unknown as CallAudioWarmup).release();
  (result as unknown as CallAudioWarmup).release();
  assert.equal(stops(), 1, "release stops the capture exactly once");
  assert.equal(clock.pending(), 0, "no timer outlives a release");
});

test("a capture nobody releases is stopped at the hold bound", async () => {
  const clock = fakeClock();
  const { stream, stops } = fakeStream();
  const opened = openCallAudioWarmup({
    getUserMedia: async () => stream,
    micPermissionHeld: HELD,
    capture: {},
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  await tick();
  clock.advance(CALL_AUDIO_WARMUP_SETTLE_MS);
  assert.notEqual(await opened, undefined);
  clock.advance(
    CALL_AUDIO_WARMUP_HOLD_BOUND_MS - CALL_AUDIO_WARMUP_SETTLE_MS - 1,
  );
  assert.equal(stops(), 0, "held right up to the bound");
  clock.advance(1);
  assert.equal(stops(), 1);
});

test("a capture that opens too late is given up on, then stopped", async () => {
  const clock = fakeClock();
  const { stream, stops } = fakeStream();
  let open!: (stream: WarmupStream) => void;
  const opened = openCallAudioWarmup({
    getUserMedia: () => new Promise((resolve) => (open = resolve)),
    micPermissionHeld: HELD,
    capture: {},
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  await tick(); // the permission answer, then getUserMedia is asked
  clock.advance(CALL_AUDIO_WARMUP_OPEN_BOUND_MS);
  assert.equal(
    await opened,
    undefined,
    "the join does not wait past the bound",
  );

  open(stream);
  await tick();
  assert.equal(stops(), 1, "the late capture is not left open");
  assert.equal(clock.pending(), 0);
});

test("a refused or throwing capture reads as no warm-up", async () => {
  const clock = fakeClock();
  const rejected = await openCallAudioWarmup({
    getUserMedia: () => Promise.reject(new Error("NotAllowedError")),
    micPermissionHeld: HELD,
    capture: {},
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  assert.equal(rejected, undefined);

  const thrown = await openCallAudioWarmup({
    getUserMedia: () => {
      throw new Error("no mediaDevices");
    },
    micPermissionHeld: HELD,
    capture: {},
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  assert.equal(thrown, undefined);
  assert.equal(clock.pending(), 0);
});

// ---- wiring scan -----------------------------------------------------------

const STATE_FILE =
  process.env.CALL_AUDIO_WARMUP_STATE_FILE ??
  join(dirname(fileURLToPath(import.meta.url)), "state.tsx");
const STATE = readFileSync(STATE_FILE, "utf8");

test("W1 the warm-up is awaited before the call's AudioContext is built", () => {
  const open = STATE.indexOf("await openCallAudioWarmup(");
  const context = STATE.indexOf(
    "const callAudioContext = webAudioMix ? new AudioContext() : undefined;",
  );
  assert.notEqual(open, -1, "state.tsx must await openCallAudioWarmup");
  assert.notEqual(context, -1, "the call AudioContext line moved or changed");
  assert.ok(open < context, "the capture must be open before the context");

  // Gated by the pure predicate, fed the setting and the join's mic plan.
  const gate = STATE.lastIndexOf("wantsCallAudioWarmup({", open);
  assert.notEqual(gate, -1);
  const gateBlock = STATE.slice(gate, open);
  assert.match(gateBlock, /platform: Capacitor\.getPlatform\(\)/);
  assert.match(gateBlock, /enabled: this\.#settings\.separateCallVolume/);
  assert.match(gateBlock, /webAudioMix,/);

  // The capture is opened with the call's own settings and only when the
  // native shell says the microphone permission is already held.
  const call = STATE.slice(open, context);
  assert.match(call, /VoiceCallServiceNative\.holdsMicrophone\(\)\.then\(/);
  assert.match(
    call,
    /\(answer\) => answer\?\.granted === true,\s*\(\) => false,/,
  );
  assert.match(
    call,
    /capture: \{\s*deviceId: audioInputDevice,\s*echoCancellation: this\.#settings\.echoCancellation,\s*noiseSuppression: this\.#settings\.noiseSupression === "browser",\s*autoGainControl: this\.#settings\.autoGainControl,\s*\},/,
  );
  assert.match(
    gateBlock,
    /wantMic: joinWillOpenMic\(\{\s*afk: isAfkChannel\(channel\.server\?\.afkChannelId, channel\.id\),\s*deafened: this\.#settings\.deafen,\s*micOn: this\.#settings\.micOn,\s*\}\),/,
  );
});

test("W2 a join superseded during the warm-up releases it and stops", () => {
  const open = STATE.indexOf("await openCallAudioWarmup(");
  const context = STATE.indexOf(
    "const callAudioContext = webAudioMix ? new AudioContext() : undefined;",
  );
  const between = STATE.slice(open, context);
  assert.match(
    between,
    /if \(gen !== this\.#connectGen\) \{\s*warmup\?\.release\(\);\s*return false;\s*\}/,
  );
  // Kept on the instance right after the context, so teardown can find it.
  assert.match(
    STATE.slice(context, context + 200),
    /this\.#callAudioContext = callAudioContext;\s*this\.#callAudioWarmup = warmup;/,
  );
});

test("W3 the warm-up is released wherever the call context is closed", () => {
  const closes = [
    ...STATE.matchAll(
      /void this\.#callAudioContext\?\.close\(\)\.catch\(\(\) => undefined\);/g,
    ),
  ];
  assert.equal(closes.length, 2, "predecessor close + teardown close");
  for (const close of closes) {
    const before = STATE.slice(Math.max(0, close.index - 200), close.index);
    assert.match(
      before,
      /this\.#releaseCallAudioWarmup\(\);\s*$/,
      "each context close is preceded by the warm-up release",
    );
  }
});

test("W4 the warm-up is let go once the join's microphone step settles", () => {
  const plan = STATE.indexOf(
    "const { wantMic, attachMicPipeline, forceCameraOff } = afkJoinPlan({",
  );
  assert.notEqual(plan, -1);
  const after = STATE.slice(plan, plan + 6000);
  // This attempt's own capture (the local), never the field: by the time an
  // old join's microphone step settles the field may hold a newer join's.
  assert.match(after, /\.finally\(\(\) => warmup\?\.release\(\)\);/);
  assert.match(after, /else warmup\?\.release\(\);/);
});
