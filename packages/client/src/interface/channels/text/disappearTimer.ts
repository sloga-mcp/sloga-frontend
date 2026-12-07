/**
 * The composer's disappearing-message timer: where it is offered, where it
 * shows disabled with a reason, and when a picked timer is dropped. Pure (no
 * Solid, lingui or stoat.js), so `disappearTimer.test.ts` loads it under
 * Node; `Composition.tsx` turns the reasons into words.
 *
 * Two routes, never mixed:
 * - plain: a 1:1 direct message on a server that takes the timer
 *   (`ephemeral` on the send, Slice 2) and deletes the message itself.
 *   Nothing on this device deletes a plain message, so a group, a server
 *   channel or an older server never gets the picker. Hidden wherever new
 *   plaintext is withheld and in every encrypted or ambiguous mode.
 * - encrypted: a 1:1 direct message the composer shows locked. The timer
 *   rides the draft into the send and the native core honors it or refuses
 *   the send; `timedSendAvailable` only decides whether it is offered, and
 *   only while the server's `ephemeral_dm` switch is on.
 * Protected channels never get either.
 */

/** `TimedSendAvailability` from `e2eeEphemeral.ts`, by shape */
export type TimedAvailability = { ok: true } | { ok: false; reason: string };

/** Why the timer is shown disabled in an encrypted direct message */
export type DisappearBlock = "peer_lacks" | "own_old";

export type DisappearGate =
  /** The picker works; `route` is who enforces the timer */
  | { kind: "offered"; route: "plain" | "encrypted" }
  /** Shown, disabled, with the reason as its tooltip */
  | { kind: "disabled"; reason: DisappearBlock }
  /**
   * Not shown. `keepChoice`: the answer is not known yet, so a timer
   * already picked for this chat stays on its draft instead of being reset
   */
  | { kind: "hidden"; keepChoice: boolean };

export type DisappearGateInput = {
  /** `protectedHides("disappearing_timer")` */
  protectedHidden: boolean;
  /** A 1:1 direct message */
  dm: boolean;
  /** The composer's E2EE indicator mode (`e2eeMode()`) */
  mode: string | undefined;
  /**
   * Whether this device knows the chat's send mode: no native layer, or
   * its status loaded and (for a direct message) the mode cached
   */
  modeKnown: boolean;
  /** `plaintextFeaturesBlocked()` */
  plaintextBlocked: boolean;
  /**
   * `ephemeralDmAdvertised()` (`ephemeralDmFlag.ts`, a raw `GET /`): the
   * server takes a timer on a plain 1:1 direct message and deletes the
   * message when it runs out. `undefined` while the server has not answered
   * yet: the plain timer is not offered, and a pick already made stays.
   * The encrypted timer is offered only while this is true as well (the
   * core enforces it, but it ships behind the same switch)
   */
  ephemeralDm: boolean | undefined;
  /**
   * `timedSendAvailableOn(e2ee, channel)`, asked only for an encrypted
   * direct message (it may start a capability read)
   */
  timed: () => TimedAvailability;
};

/**
 * The timer for one conversation
 * @param i Composer facts
 * @returns Gate
 */
export function disappearGate(i: DisappearGateInput): DisappearGate {
  if (i.protectedHidden) return { kind: "hidden", keepChoice: false };

  if (i.dm && i.mode === "encrypt") {
    // The encrypted timer waits for the same server switch as the plain one,
    // so one flag turns timed messages on everywhere. Not asked while off.
    if (i.ephemeralDm !== true) {
      return { kind: "hidden", keepChoice: i.ephemeralDm === undefined };
    }
    const timed = i.timed();
    if (timed.ok) return { kind: "offered", route: "encrypted" };
    switch (timed.reason) {
      case "peer_lacks":
        return { kind: "disabled", reason: "peer_lacks" };
      case "own_old":
      case "not_native":
        return { kind: "disabled", reason: "own_old" };
      case "loading":
        return { kind: "hidden", keepChoice: true };
      default:
        return { kind: "hidden", keepChoice: false };
    }
  }

  // Plain: the server enforces the timer, and only in a 1:1 direct message
  // (it refuses `ephemeral` anywhere else, and an older server ignores it)
  if (
    i.dm &&
    !i.plaintextBlocked &&
    i.mode !== "encrypt" &&
    i.mode !== "blocked" &&
    i.mode !== "peer_downgraded"
  ) {
    if (i.ephemeralDm === true) return { kind: "offered", route: "plain" };
    // The server has not answered yet: not offered, and a pick stays
    if (i.ephemeralDm === undefined) {
      return { kind: "hidden", keepChoice: true };
    }
  }

  return { kind: "hidden", keepChoice: i.dm && !i.modeKnown };
}

/**
 * Whether a timer picked for this chat is reset: where it is hidden,
 * except while the answer is still loading. Never where it shows disabled:
 * that state follows a change in the background (the other person's app
 * turned out too old), and dropping the pick there would send the next
 * message without the timer the user chose. The pick stays on the draft,
 * the send carries it, and the encryption bridge refuses it with the
 * reason; the disabled button says why and can turn it off.
 * @param gate Gate
 */
export function dropsChoice(gate: DisappearGate): boolean {
  if (gate.kind === "offered" || gate.kind === "disabled") return false;
  return !gate.keepChoice;
}

/** Which words a refused timed send gets */
export type TimedRefusalCopy = "peer_update" | "device" | "timer";

/**
 * The words for a send the encryption bridge refused as asked
 * (`E2EESendRefusedError`), or null when it is not one of those or it is
 * about something other than a timer. `peer_lacks` and `shell_lacks` only
 * ever come from a timed send; every other refusal is put as a timer
 * problem only when this send carried a timer.
 * @param error What the send threw
 * @param timed Whether the send carried a timer
 */
export function timedRefusalCopy(
  error: unknown,
  timed: boolean,
): TimedRefusalCopy | null {
  if (typeof error !== "object" || error === null) return null;
  const { name, kind, reason } = error as {
    name?: unknown;
    kind?: unknown;
    reason?: unknown;
  };
  if (name !== "E2EESendError" || kind !== "refused") return null;
  if (reason === "peer_lacks") return "peer_update";
  if (reason === "shell_lacks") return "device";
  return timed && typeof reason === "string" ? "timer" : null;
}
