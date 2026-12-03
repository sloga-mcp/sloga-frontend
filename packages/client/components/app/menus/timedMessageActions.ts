/**
 * Message actions the server refuses on a timed message (Slice 2: a plain
 * 1:1 DM message sent with a timer, which the server deletes at
 * `ephemeral.expires_at`). Forwarding, pinning or publishing (crossposting)
 * would copy it somewhere the timer does not reach, so the server answers
 * FailedValidation and the menus do not offer them.
 */
export const TIMED_REFUSED_ACTIONS = ["forward", "pin", "publish"] as const;

/** One of the actions the server refuses on a timed message */
export type TimedRefusedAction = (typeof TIMED_REFUSED_ACTIONS)[number];

/** The parts of a message `timedMessageRefuses` reads */
export interface TimedActionRow {
  /**
   * When the server will delete it (stoat.js `Message.ephemeralExpiresAt`,
   * from the wire `ephemeral.expires_at`)
   */
  ephemeralExpiresAt?: Date;
  /** Whether it is pinned */
  pinned?: boolean;
}

/**
 * Whether `row` carries a real server deletion time. A missing value, a
 * non-Date or an invalid Date is not a timer.
 * @param row The message, if any
 */
export function isTimedMessage(row: TimedActionRow | null | undefined) {
  const at = row?.ephemeralExpiresAt;
  return at instanceof Date && Number.isFinite(at.getTime());
}

/**
 * Whether the server refuses `action` on `row`, so the menus hide it.
 * Unpinning is never refused: the pin item turns into "Unpin message" on a
 * pinned row, and taking a pin off copies nothing anywhere.
 * @param row The message, if any
 * @param action The action the menu is about to offer
 */
export function timedMessageRefuses(
  row: TimedActionRow | null | undefined,
  action: TimedRefusedAction,
): boolean {
  if (!isTimedMessage(row)) return false;
  if (action === "pin" && row!.pinned) return false;
  return (TIMED_REFUSED_ACTIONS as readonly string[]).includes(action);
}
