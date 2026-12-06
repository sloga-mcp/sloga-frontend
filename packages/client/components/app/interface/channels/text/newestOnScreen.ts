/**
 * Which conversation, if any, has its newest message on screen in a message
 * list. Pure; `Messages` feeds it and reports the answer to its view.
 */

/** A fresh answer for the moment a view acts on it. */
export type NewestOnScreenCheck = {
  /** As {@link newestOnScreen}, from a fresh measurement of the list. */
  channelId: string | undefined;
  /**
   * The newest message the list shows, measured in the same call; only
   * when `channelId` names the channel.
   */
  shownUpTo: string | undefined;
};

export type NewestOnScreenInput = {
  /** The channel the list shows now. */
  channelId: string;
  /** The channel whose initial load last FINISHED in this list. */
  loadedFor: string | undefined;
  /** The end of the conversation is loaded (`atEnd`). */
  endLoaded: boolean;
  /** The list is scrolled to its bottom and not covered (`ListView2`). */
  bottomVisible: boolean;
};

/**
 * The channel id when its newest message is on screen: its initial load has
 * finished (a list reused for another channel, or reloading, answers no),
 * the end of the conversation is loaded, and the list is scrolled to the
 * bottom. Otherwise undefined.
 * @param input List state
 * @returns The channel id, or undefined
 */
export function newestOnScreen(input: NewestOnScreenInput): string | undefined {
  return input.loadedFor === input.channelId &&
    input.endLoaded &&
    input.bottomVisible
    ? input.channelId
    : undefined;
}
