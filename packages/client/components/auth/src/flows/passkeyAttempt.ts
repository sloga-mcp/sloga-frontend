/**
 * Rules of one passkey sign-in attempt on the login page: which step it is
 * in, how long that step may take, what a press of the button does meanwhile,
 * and which results still count.
 *
 * One attempt is live at a time. An attempt that was given up is never live
 * again: what it was waiting for may still arrive, and is dropped. Before the
 * passkey's answer is sent, nothing is sent any more; after that, the sign-in
 * call asks `abandoned` when the reply comes and stores no session.
 *
 * Leaf module: no app, Solid or SDK imports, so `node --test` loads it
 * (`passkeyAttempt.test.ts`).
 */

/**
 * Step of an attempt:
 * - `starting`: asking the server for the sign-in options
 * - `prompt`: the passkey prompt is open
 * - `finishing`: the answer was sent; the reply signs in, so it is only given
 *   up for a press once it is slow, or when another way to sign in takes over
 */
export type PasskeyPhase = "starting" | "prompt" | "finishing";

/** What the page shows while an attempt is live */
export interface PasskeyAttemptView {
  phase: PasskeyPhase;
  /** The last step is over its limit; a press starts over */
  slow: boolean;
}

/** Longest wait for the sign-in options */
export const PASSKEY_START_LIMIT_MS = 20_000;

/**
 * Longest an open prompt is waited for: the lifetime of the server's
 * challenge (`CHALLENGE_TTL_SECS` in delta's util/passkey.rs, also the
 * `timeout` in the options). An answer after it is always refused. People
 * need time at the prompt, so nothing shorter. In the phone apps this only
 * ends the attempt: a sheet that is stuck on the screen stays, and has the
 * next attempt refused, until the app can close it.
 */
export const PASSKEY_PROMPT_LIMIT_MS = 300_000;

/** Wait for the last reply before the button offers to start over */
export const PASSKEY_FINISH_LIMIT_MS = 30_000;

/** A press this soon after a step began is part of a double tap */
export const PASSKEY_PRESS_GUARD_MS = 1_000;

const LIMITS: Record<PasskeyPhase, number> = {
  starting: PASSKEY_START_LIMIT_MS,
  prompt: PASSKEY_PROMPT_LIMIT_MS,
  finishing: PASSKEY_FINISH_LIMIT_MS,
};

/**
 * What a press of the button does: start an attempt (in place of the live
 * one), or nothing
 */
export type PasskeyPress = "begin" | "ignore";

/**
 * How an attempt ended:
 * - `done`: the sign-in call ran to its end
 * - `failed`: the sign-in call threw; the page explains the error
 * - `expired`: a step took too long and the attempt was given up
 * - `abandoned`: given up for a newer attempt or another way to sign in; the
 *   page shows nothing for it
 */
export type PasskeyOutcome =
  | { kind: "done" }
  | { kind: "failed"; error: unknown }
  | { kind: "expired"; phase: "starting" | "prompt" }
  | { kind: "abandoned" };

/** Thrown into the sign-in call of an attempt that is no longer live */
export class PasskeyAttemptAbandoned extends Error {
  constructor() {
    super("This passkey attempt was given up");
    this.name = "PasskeyAttemptAbandoned";
  }
}

/** Runs the passkey prompt for the server's options */
export type PasskeyCeremony = (
  options: Record<string, unknown>,
) => Promise<unknown>;

/**
 * Signs in, asking for the prompt through `ceremony`. Resolves with
 * `"abandoned"` when it stopped because `abandoned` said so.
 */
export type PasskeyLogin = (
  ceremony: PasskeyCeremony,
  abandoned: () => boolean,
) => Promise<unknown>;

/** What the attempts need from the page */
export interface PasskeyAttemptHost {
  /** Wall clock, ms: the server's challenge runs out by it */
  now(): number;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
  /**
   * Whether `cancelPrompt` closes the prompt on the screen. The phone apps
   * cannot close theirs, and refuse a second one while it is open.
   */
  promptCloses: boolean;
  /** Give up the open passkey prompt, if there is one */
  cancelPrompt(): void;
  /**
   * An attempt whose answer was sent was given up: keep the session its reply
   * may bring away from every later sign-in
   */
  releaseSession(): void;
  /** The live attempt changed; undefined when there is none */
  changed(view: PasskeyAttemptView | undefined): void;
}

interface LiveAttempt {
  phase: PasskeyPhase;
  since: number;
  slow: boolean;
  timer: unknown;
  settle(outcome: PasskeyOutcome): void;
}

/**
 * Whether the button takes presses at all. Not while starting over could only
 * lose a sign-in: a prompt that stays on the screen, or a reply that is still
 * expected.
 * @param view The live attempt, if there is one
 * @param promptCloses Whether this device's prompt can be closed
 */
export function passkeyPressable(
  view: PasskeyAttemptView | undefined,
  promptCloses: boolean,
): boolean {
  switch (view?.phase) {
    case "prompt":
      return promptCloses;
    case "finishing":
      return view.slow;
    default:
      return true;
  }
}

/** Attempts of one login page */
export function createPasskeyAttempts(host: PasskeyAttemptHost) {
  let live: LiveAttempt | undefined;

  function publish() {
    host.changed(live && { phase: live.phase, slow: live.slow });
  }

  /** Make an attempt no longer live and report how it ended */
  function end(attempt: LiveAttempt, outcome: PasskeyOutcome) {
    if (live !== attempt) return;

    live = undefined;
    host.clearTimer(attempt.timer);
    publish();
    attempt.settle(outcome);
  }

  /** Give an attempt up: whatever it still waits for no longer counts */
  function giveUp(attempt: LiveAttempt, outcome: PasskeyOutcome) {
    if (live !== attempt) return;

    // Not live before the prompt is closed, so the rejection that causes
    // finds the attempt gone
    end(attempt, outcome);

    if (attempt.phase === "prompt") host.cancelPrompt();
    if (attempt.phase === "finishing") host.releaseSession();
  }

  /** The step of an attempt is over its limit */
  function expire(attempt: LiveAttempt) {
    if (live !== attempt) return;

    if (attempt.phase !== "finishing") {
      giveUp(attempt, { kind: "expired", phase: attempt.phase });
    } else if (!attempt.slow) {
      attempt.slow = true;
      publish();
    }
  }

  function enter(attempt: LiveAttempt, phase: PasskeyPhase) {
    host.clearTimer(attempt.timer);
    attempt.phase = phase;
    attempt.since = host.now();
    attempt.timer = host.setTimer(() => expire(attempt), LIMITS[phase]);
    publish();
  }

  /** Timers stop while a page is frozen, so the clock is asked as well */
  function checkLimit() {
    if (live && host.now() - live.since >= LIMITS[live.phase]) expire(live);
  }

  return {
    /**
     * Another way to sign in takes over, or the page goes away: give up the
     * live attempt, whatever step it is in
     */
    takeOver() {
      if (live) giveUp(live, { kind: "abandoned" });
    },

    /** The page is in the foreground again. Having been away is no reason. */
    returned: checkLimit,

    /** What a press does now */
    press(): PasskeyPress {
      if (!live) return "begin";
      if (!passkeyPressable(live, host.promptCloses)) return "ignore";

      // A clock that was set back must not turn presses away for good
      const age = host.now() - live.since;
      return age >= 0 && age < PASSKEY_PRESS_GUARD_MS ? "ignore" : "begin";
    },

    /**
     * Run an attempt, in place of the live one. Settles when this attempt is
     * given up, even if the call it made never does.
     * @param login The sign-in call
     * @param prompt Opens the passkey prompt
     */
    run(login: PasskeyLogin, prompt: PasskeyCeremony): Promise<PasskeyOutcome> {
      if (live) giveUp(live, { kind: "abandoned" });

      // Only one prompt can be open in the app: one that another page left
      // behind would have this one refused
      host.cancelPrompt();

      return new Promise((settle) => {
        const attempt: LiveAttempt = {
          phase: "starting",
          since: 0,
          slow: false,
          timer: undefined,
          settle,
        };

        live = attempt;
        enter(attempt, "starting");

        const ceremony: PasskeyCeremony = async (options) => {
          // Options that were on their way while the page was frozen
          if (live === attempt) checkLimit();
          if (live !== attempt) throw new PasskeyAttemptAbandoned();

          enter(attempt, "prompt");
          const credential = await prompt(options);

          // Nothing was sent yet: this is where a late answer stops
          if (live !== attempt) throw new PasskeyAttemptAbandoned();

          enter(attempt, "finishing");
          return credential;
        };

        void (async () => login(ceremony, () => live !== attempt))().then(
          (result) =>
            end(attempt, {
              kind: result === "abandoned" ? "abandoned" : "done",
            }),
          (error: unknown) => end(attempt, { kind: "failed", error }),
        );
      });
    },
  };
}
