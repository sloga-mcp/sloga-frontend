/**
 * Status mark of my own message in a plain 1:1 DM: Sent, Delivered or
 * Opened, read from the partner's two pointers (`client.channelStatus`).
 * Pure, and free of Solid, stoat.js and lingui so `node --test` can load it.
 *
 * Never used for encrypted rows: those take their mark from the native
 * status only.
 */
import { isMid } from "./e2eeEphemeral.ts";

/** The partner's pointers: the newest of my messages they received / read. */
export type MessageStatusPointers = { deliveredTo?: string; openedTo?: string };

export type MessageStatusState = "sent" | "delivered" | "opened";

/**
 * Where `messageId` stands against the pointers. Ids and pointers are ULIDs
 * (26 upper-case Crockford characters), so plain string order is message
 * order. A pointer of any other shape counts as absent, and so does an id
 * of any other shape: it can never be placed, so it stays "sent".
 *
 * Opened is checked first, so a message at or below `openedTo` is opened
 * even if `deliveredTo` lags behind it (the server keeps delivered at or
 * above opened; this does not rely on it).
 */
export function statusOf(
  messageId: string,
  s: MessageStatusPointers | undefined,
): MessageStatusState {
  if (!s || !isMid(messageId)) return "sent";
  if (isMid(s.openedTo) && messageId <= s.openedTo) return "opened";
  if (isMid(s.deliveredTo) && messageId <= s.deliveredTo) return "delivered";
  return "sent";
}
