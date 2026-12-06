import { type Accessor, createSignal } from "solid-js";

/**
 * Message status on 1:1 direct messages: the pure parts of the "opened"
 * moment and of keeping an open conversation's status fresh. The views
 * (`TextChannel`, `ChatWindowView`) wire them up through
 * `useDirectMessageStatus`.
 */

/** What the opened moment is judged from. */
export type OpenedMomentInput = {
  /**
   * The conversation on screen. `unread` is part of the shape on purpose and
   * is never read: a muted direct message is never marked unread, so a
   * moment that waited for it would never mark one opened.
   */
  channel: { id: string; type: string; unread?: boolean } | undefined;
  /** The conversation is on screen (not behind the phone's navigation). */
  chatVisible: boolean;
  /** A side column (search, pins, threads) fills the phone screen. */
  sidePanelCovering: boolean;
  /** A modal is open (the image viewer included). */
  modalOpen: boolean;
  /**
   * The end of the conversation is LOADED in the list (`Messages` `atEnd`).
   * Not enough on its own: it stays true while the user reads history.
   */
  atEnd: boolean;
  /**
   * The channel whose newest message the list has on screen: its initial
   * load finished, scrolled to the bottom, nothing fullscreen over it
   * (`Messages` onNewestOnScreen). Must be THIS channel.
   */
  newestOnScreen: string | undefined;
  /** The window showing it has focus. */
  windowFocused: boolean;
  /** `document.visibilityState === "visible"` for that window. */
  documentVisible: boolean;
  /** The app lock is up. */
  appLocked: boolean;
};

/**
 * The opened moment: a 1:1 direct message is visible (not behind the phone
 * navigation, a phone side column or a modal), its end is loaded AND
 * scrolled into view in this channel's finished load, in a focused window
 * whose document is visible, with the app unlocked. It never depends on the
 * unread state.
 * @param input Current view state
 * @returns Whether the conversation counts as opened right now
 */
export function openedMomentHolds(input: OpenedMomentInput): boolean {
  const channel = input.channel;
  return (
    channel?.type === "DirectMessage" &&
    input.chatVisible &&
    !input.sidePanelCovering &&
    !input.modalOpen &&
    input.atEnd &&
    !!input.newestOnScreen &&
    input.newestOnScreen === channel.id &&
    input.windowFocused &&
    input.documentVisible &&
    !input.appLocked
  );
}

/**
 * The last word before an opened call is made: the moment still holds when
 * measured afresh (`holdsNow`), and the phone's own lock screen is known
 * to be down. `phoneLock` is what `deviceLocked()` answered: only exactly
 * `false` is unlocked. Anything else (locked, unknown, an error) means the
 * screen may be showing something else over the conversation, such as the
 * full-screen ring on a locked Android phone, so no call is made.
 * @param holdsNow The opened moment, measured again just now
 * @param phoneLock The lock screen answer
 * @returns Whether to make the opened call
 */
export function mayReportOpened(
  holdsNow: boolean,
  phoneLock: unknown,
): boolean {
  return holdsNow === true && phoneLock === false;
}

/**
 * How long an opened call waits after the moment begins or a message
 * arrives. The window starts at the first trigger and is not pushed back by
 * later ones, so a burst of messages is one call and a steady stream is at
 * most one call per window.
 */
export const OPENED_WINDOW_MS = 1000;

export type OpenedTrigger = {
  /**
   * Feed the current state. Call it whenever any input changes.
   * @param key The conversation id, or undefined when there is none
   * @param holds Whether the opened moment holds for it
   * @param arrivals A counter that moves when another person's message
   *   arrives in this conversation
   */
  update(key: string | undefined, holds: boolean, arrivals: number): void;
  /** Drop a waiting call. */
  dispose(): void;
};

type TimerHandle = unknown;

/**
 * Decide when to make the opened call: when the moment begins, and again
 * when a message arrives while it holds. Calls are merged over
 * `windowMs`; the moment ending, or the conversation changing, drops a
 * waiting call, so a call is only ever made while the moment still holds.
 * @param opts Window, the call, and (for specs) the timer functions
 * @returns The trigger
 */
export function createOpenedTrigger(opts: {
  windowMs: number;
  fire: (key: string) => void;
  setTimer?: (run: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
}): OpenedTrigger {
  const setTimer =
    opts.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const clearTimer =
    opts.clearTimer ??
    ((handle: TimerHandle) =>
      clearTimeout(handle as ReturnType<typeof setTimeout>));

  let key: string | undefined;
  let holding = false;
  let seenArrivals: number | undefined;
  let timer: TimerHandle | undefined;

  function cancel() {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  }

  function schedule() {
    if (timer !== undefined) return;
    const target = key!;
    timer = setTimer(() => {
      timer = undefined;
      opts.fire(target);
    }, opts.windowMs);
  }

  return {
    update(nextKey, holds, arrivals) {
      if (nextKey !== key) {
        cancel();
        key = nextKey;
        holding = false;
      }

      if (!key || !holds) {
        cancel();
        holding = false;
        seenArrivals = arrivals;
        return;
      }

      const begins = !holding;
      const arrived = arrivals !== seenArrivals;
      holding = true;
      seenArrivals = arrivals;
      if (begins || arrived) schedule();
    },
    dispose() {
      cancel();
      key = undefined;
      holding = false;
    },
  };
}

/** The part of a stored conversation status that decides a refetch. */
export type StatusEntry = { enabled: boolean } | undefined;

/**
 * Whether an open conversation's status must be read again after its stored
 * entry changed from `prev` to `next`:
 * - it turned back on: the event carries no pointers, so the marks would
 *   stay blank until the next pointer move;
 * - it disappeared: a block or unblock (or a reconnect forgetting a stored
 *   "off") clears it and no event follows.
 * @param prev Entry before the change
 * @param next Entry after it
 * @returns Whether to read the status again
 */
export function statusRefetchNeeded(
  prev: StatusEntry,
  next: StatusEntry,
): boolean {
  if (prev !== undefined && next === undefined) return true;
  return prev?.enabled === false && next?.enabled === true;
}

/**
 * Whether the open conversation's status must be read again after the
 * user's OWN message status setting changed from `prev` to `next`. Only a
 * real flip of a known setting: the first value arriving (sign-in) is
 * covered by the read when the conversation opens.
 * @param prev Setting before
 * @param next Setting after
 * @returns Whether to read the status again
 */
export function ownSettingRefetchNeeded(
  prev: boolean | undefined,
  next: boolean | undefined,
): boolean {
  return prev !== undefined && next !== undefined && prev !== next;
}

/**
 * Whether a created message counts as an arrival for the opened moment:
 * another person's message in this conversation, and only when the
 * conversation is a 1:1 direct message.
 * @param message The created message
 * @param view The conversation shown and the session user
 * @returns Whether to count it
 */
export function countsAsArrival(
  message: { channelId: string; authorId?: string },
  view: { channelId: string; channelType: string; selfId: string | undefined },
): boolean {
  return (
    view.channelType === "DirectMessage" &&
    message.channelId === view.channelId &&
    message.authorId !== view.selfId
  );
}

/** The part of `Window` the presence tracker listens to. */
export type PresenceWindow = {
  addEventListener(type: "focus" | "blur", listener: () => void): void;
  removeEventListener(type: "focus" | "blur", listener: () => void): void;
};

/** The part of `Document` the presence tracker reads and listens to. */
export type PresenceDocument = {
  hasFocus(): boolean;
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
};

/**
 * Reactive focus and visibility of one window. `document.hasFocus()` and
 * `visibilityState` are not signals, so read once they would never change.
 * @param win The window
 * @param doc Its document
 * @returns Accessors and a function that removes the listeners
 */
export function trackWindowPresence(
  win: PresenceWindow,
  doc: PresenceDocument,
): {
  focused: Accessor<boolean>;
  visible: Accessor<boolean>;
  dispose: () => void;
} {
  const read = () => ({
    focused: doc.hasFocus(),
    visible: doc.visibilityState === "visible",
  });
  const first = read();
  const [focused, setFocused] = createSignal(first.focused);
  const [visible, setVisible] = createSignal(first.visible);

  const onFocus = () => setFocused(true);
  const onBlur = () => setFocused(false);
  const onVisibility = () => {
    const now = read();
    setVisible(now.visible);
    setFocused(now.focused);
  };

  win.addEventListener("focus", onFocus);
  win.addEventListener("blur", onBlur);
  doc.addEventListener("visibilitychange", onVisibility);

  return {
    focused,
    visible,
    dispose() {
      try {
        win.removeEventListener("focus", onFocus);
        win.removeEventListener("blur", onBlur);
        doc.removeEventListener("visibilitychange", onVisibility);
      } catch {
        // A closed chat window's listeners die with it
      }
    },
  };
}
