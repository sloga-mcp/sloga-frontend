/**
 * Android app only: make a call play as CALL sound instead of MEDIA sound,
 * for people who turned on "Separate call volume".
 *
 * The call is played by the WebView. Chromium picks "voice call" or "media"
 * for an audio output once, when it creates the output, and it picks "voice
 * call" only while a microphone capture with processing is open
 * (`media/audio/android/audio_manager_android.cc`: `communication_mode_is_on_`
 * is set when an input stream is made, and `MakeLowLatencyOutputStream` reads
 * it). The call's shared `AudioContext` is built before the microphone is
 * opened, so without this the whole call is a media output and follows the
 * phone's media volume.
 *
 * The warm-up opens the microphone for a moment BEFORE that context is built
 * and holds it until the call's own microphone is live, so the phone does not
 * drop out of call mode in between. The capture is never published and never
 * leaves this module: its only job is to exist.
 *
 * It runs only when the app already holds the microphone permission (it
 * never raises the prompt itself) and the person is joining with the
 * microphone on. Someone who
 * joins muted gets no capture (it would light the phone's microphone
 * indicator for a muted person) and the call stays a media output, as before.
 *
 * Nothing here rejects. Every failure reads as "no warm-up" and the join goes
 * on exactly as it did before this file existed.
 */
import { afkJoinPlan } from "./afkPolicy.ts";

/** What decides whether a join gets the warm-up. */
export type CallAudioWarmupWants = {
  /** `Capacitor.getPlatform()`. */
  platform: string;
  /** The "Separate call volume" setting. */
  enabled: boolean;
  /** The call's audio goes through the shared `AudioContext`. */
  webAudioMix: boolean;
  /** The join will open the microphone (`afkJoinPlan(...).wantMic`). */
  wantMic: boolean;
};

/**
 * Whether a join to this channel will open the microphone, by the same rule
 * the join itself uses (`afkJoinPlan`). Asked before the call's channel is
 * set on the Voice instance, so it takes the channel being joined.
 */
export function joinWillOpenMic(input: {
  /** The channel being joined is its server's AFK channel. */
  afk: boolean;
  deafened: boolean;
  micOn: boolean;
}): boolean {
  return afkJoinPlan({
    isAfkChannel: input.afk,
    deafened: input.deafened,
    micOn: input.micOn,
  }).wantMic;
}

/** Whether this join opens the warm-up capture at all. */
export function wantsCallAudioWarmup(wants: CallAudioWarmupWants): boolean {
  return (
    wants.platform === "android" &&
    wants.enabled &&
    wants.webAudioMix &&
    wants.wantMic
  );
}

/** The part of a `MediaStream` the warm-up uses. */
export type WarmupStream = {
  getTracks(): { stop(): void }[];
};

/**
 * The call's own microphone settings, exactly as the Room's
 * `audioCaptureDefaults` has them. The warm-up must ask for the same ones:
 * Chromium shares one capture source per device, and a second capture is
 * held to the processing the first one configured, so a warm-up with other
 * settings would change what the call's microphone sends for the whole call.
 */
export type CallCaptureSettings = {
  deviceId?: ConstrainDOMString;
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
};

export type CallAudioWarmupDeps = {
  /**
   * Whether the app already holds the microphone permission. The warm-up
   * never asks for it: a prompt raised here would still be open when the
   * call's own microphone request arrives, and the two would collide.
   * Any doubt (an older app without the check, a failed call) is `false`.
   */
  micPermissionHeld(): Promise<boolean>;
  getUserMedia(constraints: MediaStreamConstraints): Promise<WarmupStream>;
  capture: CallCaptureSettings;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

/** A held warm-up capture. `release` is safe to call more than once. */
export type CallAudioWarmup = {
  release(): void;
};

/**
 * The longest the join waits for the capture to open. A first-run permission
 * prompt can sit open far longer than this; the join then goes on without the
 * warm-up, and a capture that opens late is stopped at once.
 */
export const CALL_AUDIO_WARMUP_OPEN_BOUND_MS = 1_500;

/**
 * How long the join waits after the capture opens before the caller builds
 * the `AudioContext`. `getUserMedia` can resolve a moment before the audio
 * service has made the input stream, and the output must be made after it.
 */
export const CALL_AUDIO_WARMUP_SETTLE_MS = 200;

/**
 * The longest a capture is held when nothing releases it (a join that never
 * connects and never reaches teardown). Past this it is stopped anyway, so a
 * stray warm-up can never keep the microphone open.
 */
export const CALL_AUDIO_WARMUP_HOLD_BOUND_MS = 20_000;

/**
 * The warm-up capture's constraints: the call's own, with nothing added and
 * nothing left to a browser default (see `CallCaptureSettings`). A person
 * who turned every kind of processing off may get no call mode from it;
 * their call then stays a media output, as it was.
 */
export function callAudioWarmupConstraints(
  capture: CallCaptureSettings,
): MediaStreamConstraints {
  return {
    audio: {
      ...(capture.deviceId === undefined ? {} : { deviceId: capture.deviceId }),
      echoCancellation: capture.echoCancellation === true,
      noiseSuppression: capture.noiseSuppression === true,
      autoGainControl: capture.autoGainControl === true,
    },
    video: false,
  };
}

function stopAll(stream: WarmupStream) {
  try {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // A track that will not stop is already gone.
      }
    }
  } catch {
    // Same: nothing left to stop.
  }
}

/**
 * Open the warm-up capture. Resolves with the held capture once it is open
 * and settled, or with `undefined` when it did not open in time or failed.
 * Never rejects.
 */
export function openCallAudioWarmup(
  deps: CallAudioWarmupDeps,
): Promise<CallAudioWarmup | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value: CallAudioWarmup | undefined) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const openTimer = deps.setTimeout(
      () => settle(undefined),
      CALL_AUDIO_WARMUP_OPEN_BOUND_MS,
    );

    let capture: Promise<WarmupStream>;
    try {
      capture = deps.micPermissionHeld().then((held) => {
        // Not held, or the join already stopped waiting: open nothing.
        if (!held || settled) throw new Error("no warm-up");
        return deps.getUserMedia(callAudioWarmupConstraints(deps.capture));
      });
    } catch {
      deps.clearTimeout(openTimer);
      settle(undefined);
      return;
    }

    capture.then(
      (stream) => {
        deps.clearTimeout(openTimer);
        if (settled) {
          // The join stopped waiting. Nobody holds this capture, so it must
          // not stay open.
          stopAll(stream);
          return;
        }

        let released = false;
        const stop = () => {
          if (released) return;
          released = true;
          stopAll(stream);
        };
        const holdTimer = deps.setTimeout(
          stop,
          CALL_AUDIO_WARMUP_HOLD_BOUND_MS,
        );
        const release = () => {
          deps.clearTimeout(holdTimer);
          stop();
        };

        deps.setTimeout(() => settle({ release }), CALL_AUDIO_WARMUP_SETTLE_MS);
      },
      () => {
        deps.clearTimeout(openTimer);
        settle(undefined);
      },
    );
  });
}
