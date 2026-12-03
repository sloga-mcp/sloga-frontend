/**
 * The composer's disappearing-message timer: where it is offered, where it
 * shows disabled with a reason, and when a picked timer is dropped. Pure (no
 * Solid, lingui or stoat.js), so `disappearTimer.test.ts` loads it under
 * Node; `Composition.tsx` turns the reasons into words.
 *
 * Two routes, never mixed:
 * - plain: the rule the composer had before, unchanged (Slice 1 keeps the
 *   tab scheduler for plain chats). Hidden wherever new plaintext is
 *   withheld and in every encrypted or ambiguous mode.
 * - encrypted: a 1:1 direct message the composer shows locked. The timer
 *   rides the draft into the send and the native core honors it or refuses
 *   the send; `timedSendAvailable` only decides whether it is offered.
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

  if (
    !i.plaintextBlocked &&
    i.mode !== "encrypt" &&
    i.mode !== "blocked" &&
    i.mode !== "peer_downgraded"
  ) {
    return { kind: "offered", route: "plain" };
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

/** How long the plain-chat timer waits for the sent message to come back */
export const PLAIN_DISAPPEAR_LISTEN_MS = 15_000;

/** The parts of a sent message the plain-chat timer reads */
export interface PlainDisappearMessage {
  id: string;
  channelId: string;
  authorId?: string;
  delete(): Promise<unknown>;
}

export interface PlainDisappearOptions<M extends PlainDisappearMessage> {
  /** Listen to every new message (`client().on("messageCreate", fn)`) */
  on(listener: (message: M) => void): void;
  /** Stop listening (`client().removeListener("messageCreate", fn)`) */
  off(listener: (message: M) => void): void;
  channelId: string;
  /** The signed-in user: only their own message is taken */
  userId: string;
  seconds: number;
  /**
   * `E2EEBridge.wasEncryptedMessage`: whether the id was ever an encrypted
   * row on this page. Asked when the message comes back and again before
   * the delete, so a send that turned encrypted on the way (or a row the
   * core has since removed) never reaches a server delete
   */
  wasEncrypted(id: string): boolean;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * The plain-chat disappearing timer (Slice 1 keeps it for plain chats until
 * Slice 2 moves it to the server): the next message of this user in this
 * channel within 15 s is deleted through the server after `seconds`. Never
 * a message that was ever encrypted: the encrypted core enforces its own
 * timer, and a server delete of an encrypted message's id must never go
 * out. Arm it only on the plain route.
 * @returns Disarm: stops listening and cancels a delete not yet sent. For
 * a send that failed or was refused, so the next message is not taken.
 */
export function armPlainDisappear<M extends PlainDisappearMessage>(
  o: PlainDisappearOptions<M>,
): () => void {
  const setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer =
    o.clearTimer ??
    ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let listening = true;
  let pending: unknown;

  const stop = () => {
    if (!listening) return;
    listening = false;
    o.off(onMessage);
    clearTimer(listenTimer);
  };

  function onMessage(message: M) {
    if (message.channelId !== o.channelId || message.authorId !== o.userId) {
      return;
    }
    stop();
    // The send turned encrypted on the way: the core has the timer
    if (o.wasEncrypted(message.id)) return;
    pending = setTimer(() => {
      pending = undefined;
      if (o.wasEncrypted(message.id)) return;
      try {
        void message.delete().catch(() => undefined);
      } catch {
        // Best-effort self-destruct: the message may already be gone.
      }
    }, o.seconds * 1000);
  }

  // The window first, then the listener: nothing can call `stop` before
  // both exist
  const listenTimer = setTimer(stop, PLAIN_DISAPPEAR_LISTEN_MS);
  o.on(onMessage);

  return () => {
    stop();
    if (pending !== undefined) {
      clearTimer(pending);
      pending = undefined;
    }
  };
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
