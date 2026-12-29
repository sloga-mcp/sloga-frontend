/**
 * What happens when the camera goes off in a call and nobody turned it off.
 *
 * Why this exists. When the camera's capture ends (a USB dropout, a driver
 * or PipeWire hiccup), livekit restarts it ONCE and mutes the camera when
 * that fails; the store was never told, so the camera button stayed on, the
 * others saw no picture and the user saw no reason. A camera can also stop
 * without an event at all: the capture stays open but delivers no frames, or
 * the background's drawing context is lost and it draws nothing from then on.
 *
 * This file holds the decisions: which camera-offs are a loss, how a lost
 * camera is retried, and when to stop. It reads no browser, call or livekit
 * state (every fact comes in through {@link CameraRecoveryDeps}), so
 * `node --test` loads it directly. The livekit wiring is in `state.tsx`.
 *
 * The rules:
 *  - Only a camera that was ON is ever turned back on. `turnedOff()` is
 *    called before every camera-off this app issues, and from then on no
 *    timer, retry or late result of this file does anything until the camera
 *    is on again.
 *  - A retry is asked for, never forced: `attempt` applies the same checks
 *    as a press on the camera button, and "wait" (the publish gate is held,
 *    the call is reconnecting) spends no retry.
 *  - Bounded twice: {@link CAMERA_RETRY_DELAYS_MS} attempts, and
 *    {@link CAMERA_RECOVERY_LIMIT_MS} for the whole recovery, waits included.
 *    A camera that keeps dropping does not get a fresh set of attempts until
 *    it has stayed on for {@link CAMERA_STABLE_MS}.
 *  - A background that died is not retried here. It fails closed through
 *    the effects sync, as any other background failure does.
 */

/** The wait before each attempt to turn a lost camera back on. */
export const CAMERA_RETRY_DELAYS_MS: readonly number[] = Object.freeze([
  1_000, 2_000, 4_000, 8_000, 15_000,
]);
/** How soon to ask again after an attempt that answered "wait". */
export const CAMERA_WAIT_RETRY_MS = 1_000;
/** One recovery, first loss to giving up, however it was spent. */
export const CAMERA_RECOVERY_LIMIT_MS = 60_000;
/** One attempt. A camera open that hangs must not hold the camera forever. */
export const CAMERA_ATTEMPT_TIMEOUT_MS = 15_000;
/** A camera back on for this long has earned a full set of attempts again. */
export const CAMERA_STABLE_MS = 60_000;

/** How often the health of a camera that is on is read. */
export const CAMERA_WATCH_MS = 2_000;
/**
 * How many reads in a row a bad state has to last before it counts. Reads
 * and not a clock: after the computer slept, the first read must not see a
 * state that has "lasted" for hours.
 */
export const CAMERA_WATCH_LIMITS = Object.freeze({
  /** livekit is still restarting it, or its restart hangs (10 s). */
  ended: 5,
  /** Open but no frames. livekit itself stops sending after 5 s (8 s). */
  stalled: 4,
  /** Longer than a background's own start timeout of 12 s (16 s). */
  "effect-dead": 8,
  /** The publication is gone and nothing is republishing it. */
  gone: 6,
  /** Gone, and a camera is not allowed here any more (AFK, permission). */
  refused: 1,
});

/** One read of a camera that is supposed to be on. */
export type CameraHealth = "ok" | keyof typeof CAMERA_WATCH_LIMITS;

/** What an attempt to turn the camera back on came to. */
export type CameraAttemptResult =
  /** The camera is on again. */
  | "on"
  /** It could not be opened; worth another attempt. */
  | "failed"
  /** Not now (the gate is held, the call is reconnecting); costs nothing. */
  | "wait"
  /** No further attempt can work without the user. */
  | "stop"
  /** The camera is not allowed here (AFK, no permission). Said elsewhere. */
  | "refused";

/**
 * What the call surfaces show. `recovering`: the camera stopped and is being
 * retried. `lost`: it stopped and stays off until the user turns it on.
 */
export type CameraLoss = "recovering" | "lost";

export interface CameraRecoveryDeps {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** Whether a lost camera may be reopened without a press on this device. */
  mayRetry(): boolean;
  /** One attempt, with every check a press makes. Never rejects. */
  attempt(): Promise<CameraAttemptResult>;
  /**
   * End a camera that is still on as far as livekit knows, or (`down`) take
   * down the publication of an attempt that hangs, so that nothing is sent
   * whenever that attempt settles. Never rejects.
   */
  turnOff(down: boolean): Promise<void>;
  /** Read the camera that is supposed to be on. */
  health(): CameraHealth;
  /** Decide a background that shows nothing again (it fails closed). */
  syncEffects(): void;
  /** The loss changed, or ended (`undefined`). `on`: is the camera on now. */
  onChange(loss: CameraLoss | undefined, on: boolean): void;
}

export class CameraRecovery {
  #deps: CameraRecoveryDeps;
  /** The camera is supposed to be on: it was, and nobody turned it off. */
  #wanted = false;
  #loss: CameraLoss | undefined;
  /** Bumped by everything that overtakes a timer or an attempt in flight. */
  #run = 0;
  #timer: unknown;
  #watch: unknown;
  /** The bad state the watch last read, and how many times in a row. */
  #bad: { health: CameraHealth; reads: number } | undefined;
  /** Attempts used since the camera was last on for {@link CAMERA_STABLE_MS}. */
  #spent = 0;
  #recoveredAt: number | undefined;
  #startedAt = 0;
  #attempting = false;

  constructor(deps: CameraRecoveryDeps) {
    this.#deps = deps;
  }

  get loss(): CameraLoss | undefined {
    return this.#loss;
  }

  /** The camera is supposed to be on, whether or not it is on the call. */
  get wanted(): boolean {
    return this.#wanted;
  }

  /** An attempt is opening the camera right now. */
  get attempting(): boolean {
    return this.#attempting;
  }

  /** The camera is on: published or unmuted, by the user or by an attempt. */
  turnedOn(): void {
    this.#wanted = true;
    // An attempt reports its own result; livekit's unmute gets here first.
    if (this.#attempting) return;
    this.#settle(undefined);
    // Said even with no loss on show: after a dismissed notice the server may
    // still undo its own mute.
    this.#deps.onChange(undefined, true);
    this.#startWatch();
  }

  /**
   * This app is turning the camera off (the user, a failed background, the
   * end of the call), or a press is about to decide anew. Everything pending
   * is dropped, and an attempt in flight reports to nobody: the caller ends
   * it when `attempting` says there is one.
   */
  turnedOff(): void {
    this.#wanted = false;
    this.#spent = 0;
    this.#recoveredAt = undefined;
    this.#settle(undefined);
  }

  /**
   * This app is turning the camera off because its background failed. A loss
   * the user has been told about stays on show, without further attempts: it
   * is still why the camera went off.
   */
  failedClosed(): void {
    if (this.#loss) this.#giveUp();
    else this.turnedOff();
  }

  /**
   * The camera was muted. Ignored unless it was supposed to be on.
   * `captureEnded`: the device stopped delivering and livekit could not
   * reopen it. Without that the mute came from the server, and undoing the
   * server's decision is not this file's to do.
   */
  muted(captureEnded: boolean): void {
    if (!this.#wanted || this.#attempting) return;
    if (this.#loss === "recovering") return;
    if (captureEnded) this.#lose();
    else this.#giveUp();
  }

  /** The user has read that the camera is off. */
  dismiss(): void {
    if (this.#loss === "lost") this.turnedOff();
  }

  /** Drop timers and attempts, then say where things stand. */
  #settle(loss: CameraLoss | undefined) {
    this.#run++;
    this.#attempting = false;
    if (this.#timer !== undefined) this.#deps.clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#stopWatch();
    const was = this.#loss;
    this.#loss = loss;
    if (was !== loss)
      this.#deps.onChange(loss, this.#wanted && loss !== "lost");
  }

  #giveUp() {
    this.#wanted = false;
    this.#settle("lost");
  }

  /** Off, and the call already says why: no notice of this file's own. */
  #refused() {
    this.turnedOff();
    this.#deps.onChange(undefined, false);
  }

  #lose() {
    if (!this.#deps.mayRetry()) return this.#giveUp();
    const now = this.#deps.now();
    if (
      this.#recoveredAt !== undefined &&
      now - this.#recoveredAt >= CAMERA_STABLE_MS
    )
      this.#spent = 0;
    this.#recoveredAt = undefined;
    this.#startedAt = now;
    if (this.#spent >= CAMERA_RETRY_DELAYS_MS.length) return this.#giveUp();
    this.#settle("recovering");
    this.#schedule(CAMERA_RETRY_DELAYS_MS[this.#spent]);
  }

  #schedule(ms: number) {
    const run = this.#run;
    this.#timer = this.#deps.setTimeout(() => {
      this.#timer = undefined;
      if (run === this.#run) void this.#try(run);
    }, ms);
  }

  async #try(run: number): Promise<void> {
    this.#attempting = true;
    let timer: unknown;
    const hung = new Promise<"hung">((resolve) => {
      timer = this.#deps.setTimeout(
        () => resolve("hung"),
        CAMERA_ATTEMPT_TIMEOUT_MS,
      );
    });
    const result = await Promise.race([
      this.#deps.attempt().catch((): CameraAttemptResult => "failed"),
      hung,
    ]);
    this.#deps.clearTimeout(timer);
    // Overtaken: turned off, or the call ended. Whoever did that also ended
    // what the attempt was opening.
    if (run !== this.#run) return;
    this.#attempting = false;

    switch (result) {
      case "on":
        this.#spent++;
        this.#recoveredAt = this.#deps.now();
        this.#settle(undefined);
        this.#startWatch();
        return;
      case "refused":
        this.#refused();
        return;
      case "stop":
        this.#giveUp();
        return;
      case "hung":
        // The open may still succeed later, and livekit's locks are held
        // until it settles, so this publication cannot be used again.
        this.#giveUp();
        await this.#deps.turnOff(true);
        return;
      case "failed":
        this.#spent++;
        break;
      case "wait":
        break;
    }

    const delay =
      result === "wait"
        ? CAMERA_WAIT_RETRY_MS
        : CAMERA_RETRY_DELAYS_MS[this.#spent];
    if (
      delay === undefined ||
      this.#deps.now() - this.#startedAt + delay > CAMERA_RECOVERY_LIMIT_MS
    )
      return this.#giveUp();
    this.#schedule(delay);
  }

  #startWatch() {
    this.#stopWatch();
    const tick = () => {
      this.#watch = this.#deps.setTimeout(tick, CAMERA_WATCH_MS);
      this.#read();
    };
    this.#watch = this.#deps.setTimeout(tick, CAMERA_WATCH_MS);
  }

  #stopWatch() {
    if (this.#watch !== undefined) this.#deps.clearTimeout(this.#watch);
    this.#watch = undefined;
    this.#bad = undefined;
  }

  #read() {
    const health = this.#deps.health();
    if (health === "ok") {
      this.#bad = undefined;
      return;
    }
    // A phone stops the camera's frames whenever the app is in the
    // background and brings them back itself.
    if (health === "stalled" && !this.#deps.mayRetry()) return;
    const reads = this.#bad?.health === health ? this.#bad.reads + 1 : 1;
    this.#bad = { health, reads };
    if (reads < CAMERA_WATCH_LIMITS[health]) return;
    this.#bad = undefined;
    if (health === "effect-dead") return this.#deps.syncEffects();
    if (health === "gone" || health === "refused") {
      if (health === "gone") this.#giveUp();
      else this.#refused();
      // Not on the call is not the same as closed: livekit may have reopened
      // the device before the publish failed, or still be at it.
      void this.#deps.turnOff(true);
      return;
    }
    // Still on as far as livekit knows. Off first, so the state is the same
    // one every other recovery starts from; `#lose` has already taken over
    // when livekit reports the mute.
    this.#lose();
    void this.#deps.turnOff(false);
  }
}
