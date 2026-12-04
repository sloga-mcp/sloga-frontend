/**
 * Which held notifications to take down when a message goes away (deleted
 * for everyone, deleted here, or a timed one that ran out), so its text
 * does not stay on screen in a toast after it is gone from the chat.
 *
 * The shells take toasts down per conversation only (`toast_clear`, and on
 * Windows `clear_channel_notifications` for Action Center), so a removal
 * clears the whole conversation's notifications when one of them shows the
 * removed message:
 * - a Sloga toast card whose own message it is (`ToastEntry.messageId`);
 * - an OS notification only when the removed message was the newest one
 *   this page notified for that conversation: an OS entry carries no
 *   message id here, and the newest is the one the user sees.
 *
 * Pure, so `toastRemoval.test.ts` loads it under Node.
 */

/** The parts of a held Sloga toast this reads */
export interface HeldToast {
  channelId: string;
  messageId: string;
}

/**
 * The conversations whose notifications to clear for a removed message
 * @param toasts Every Sloga toast this page holds
 * @param newestNotified Per conversation, the newest message this page
 * notified about (Sloga toast or OS notification)
 * @param messageId The removed message
 * @param channelId Its conversation, when the removal said
 * @returns Conversation ids, each once
 */
export function channelsToClearFor(
  toasts: Iterable<HeldToast>,
  newestNotified: ReadonlyMap<string, string>,
  messageId: string,
  channelId: string | undefined,
): string[] {
  const out = new Set<string>();
  for (const toast of toasts) {
    if (toast.messageId === messageId) out.add(toast.channelId);
  }
  if (channelId !== undefined) {
    if (newestNotified.get(channelId) === messageId) out.add(channelId);
  } else {
    for (const [channel, newest] of newestNotified) {
      if (newest === messageId) out.add(channel);
    }
  }
  return [...out];
}
