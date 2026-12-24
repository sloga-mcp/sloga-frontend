import { createEffect, createSignal, onCleanup, untrack } from "solid-js";

/**
 * Hold one send until it is known whether its text is a slash command.
 *
 * Belongs to the component that creates it: when that goes, so does a send
 * being held. A send is let go once, and only as it was when it was pressed:
 * a change of channel or text drops it, leaving the text in the composer.
 * @param options What to watch and what to do
 * @returns The send button's side of it
 */
export function createSlashHold(options: {
  /** Channel being shown, undefined while there is none */
  channelId: () => string | undefined;
  /** Text in the composer */
  text: () => string;
  /** Whether the commands of the channel are known */
  settled: () => boolean;
  /** Longest wait */
  ms: number;
  /** A send starts being held */
  onHold: () => void;
  /** Send again: the commands are known now */
  send: () => void;
  /** The wait is over and they still are not */
  giveUp: () => void;
}) {
  const [held, setHeld] = createSignal<{ channelId: string; text: string }>();

  createEffect(() => {
    if (!held()) return;
    const timer = setTimeout(() => {
      setHeld(undefined);
      options.giveUp();
    }, options.ms);
    onCleanup(() => clearTimeout(timer));
  });

  createEffect(() => {
    const send = held();
    if (!send) return;
    // The channel first: without one there is no text to ask for
    if (
      options.channelId() !== send.channelId ||
      options.text() !== send.text
    ) {
      setHeld(undefined);
    } else if (options.settled()) {
      setHeld(undefined);
      untrack(options.send);
    }
  });

  return {
    /** Hold a send of what is in the composer; no-op while one is held */
    hold() {
      if (untrack(held)) return;
      const channelId = untrack(options.channelId);
      if (!channelId) return;
      untrack(options.onHold);
      setHeld({ channelId, text: untrack(options.text) });
    },
  };
}

/**
 * Whether a failed request says nothing about what was asked for: it never
 * reached the server, was turned away by the rate limit, or broke on the
 * way, which a gateway reports in a page of its own. Only the server's own
 * typed errors are an answer, and an older server's untyped 404.
 * @param error What the request threw: an `Error`, or the response body
 */
export function commandsUnanswered(error: unknown): boolean {
  if (typeof error === "string") return !/\b404\b/.test(error);
  if (error instanceof Error || typeof error !== "object" || error === null)
    return true;
  const { type, error: untyped } = error as {
    type?: unknown;
    error?: { code?: unknown };
  };
  if (typeof type === "string")
    return type === "InternalError" || type === "DatabaseError";
  return untyped?.code !== 404;
}
