// Policy for temporary guest accounts: who counts as a guest, which social
// actions are hidden, how long a pass has left, and what stops a guest from
// sending a draft. Pure, with no imports, so every caller gets the same
// answer and `node --test` can load it (guestPolicy.test.ts).
//
// The send checks here only save a round trip. The server enforces the real
// limits and may refuse a draft this file lets through.

/** Length of a day in milliseconds. */
const DAY_MS = 86_400_000;

/** User mentions a guest may put in one message, reply pings included. */
export const GUEST_MAX_MENTIONS = 1;

/**
 * A user mention the way it is sent: `<@` + a 26 character id + `>`. The
 * composer inserts this form for a picked `@name` and sends the text as it
 * is. A role mention is `<%id>` and does not match.
 */
const USER_MENTION = /<@[0-9A-HJKMNP-TV-Z]{26}>/g;

/** `http://` or `https://` anywhere in the text. */
const SCHEME_LINK = /https?:\/\//i;

/**
 * A `www.` token: at the start of the text or right after a character that
 * is not a letter or digit, and followed by something other than a space.
 */
const WWW_LINK = /(?:^|[^a-z0-9])www\.[^\s]/i;

/**
 * True for a temporary guest account. Reads only `.guest === true`.
 *
 * @param user User, or nothing when there is none
 * @returns Whether the user is a guest
 */
export function isGuestUser(
  user: { guest?: boolean } | null | undefined,
): boolean {
  return user?.guest === true;
}

/**
 * Friend / Message / Call / Block entries are hidden when either side is a
 * guest.
 *
 * @param viewerGuest Whether the signed-in user is a guest
 * @param targetGuest Whether the user being looked at is a guest
 * @returns Whether to hide the entries
 */
export function socialActionsHidden(
  viewerGuest: boolean,
  targetGuest: boolean,
): boolean {
  return viewerGuest === true || targetGuest === true;
}

/**
 * How far this device's clock may run behind the server's before the days
 * left go up by one. A pass lasts exactly 7 days from the server's clock, so
 * a browser clock a second behind read 7 days and a second, and rounding up
 * showed "8 days left" on a brand-new pass (2026-12-09, seen live).
 */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Whole days left, rounded up, never below 0; undefined when the expiry is
 * unknown. Up to `CLOCK_SKEW_MS` past a whole day still counts as that day.
 * Any time left at all counts as at least one day, and a pass that ends
 * right now has 0.
 *
 * @param expiresAt When the guest pass ends
 * @param now Current time in milliseconds since the epoch
 * @returns Days left, or undefined for a missing or invalid date
 */
export function guestDaysLeft(
  expiresAt: Date | undefined,
  now: number,
): number | undefined {
  if (!expiresAt || typeof expiresAt.getTime !== "function") return undefined;

  const left = expiresAt.getTime() - now;
  if (!Number.isFinite(left)) return undefined;
  if (left <= 0) return 0;

  return Math.max(1, Math.ceil((left - CLOCK_SKEW_MS) / DAY_MS));
}

/**
 * User mentions in a draft (`<@ID>` and `@name` are both sent as `<@ID>`;
 * count `<@...>`), plus reply pings. Every occurrence counts, also when the
 * same user is mentioned twice. Role mentions and `@everyone` do not count.
 *
 * @param text Draft text as it would be sent
 * @param replyPings Replies in the draft that ping their author
 * @returns Number of mentions the message would carry
 */
export function guestMentionCount(text: string, replyPings: number): number {
  const inText = typeof text === "string" ? text.match(USER_MENTION) : null;
  const pings =
    Number.isFinite(replyPings) && replyPings > 0 ? Math.floor(replyPings) : 0;

  return (inText ? inText.length : 0) + pings;
}

/**
 * True when the text contains something the server will treat as a link
 * (http://, https://, www.). A plain word with a dot in it is not a link.
 *
 * @param text Draft text as it would be sent
 * @returns Whether the text has a link
 */
export function guestTextHasLink(text: string): boolean {
  if (typeof text !== "string") return false;
  return SCHEME_LINK.test(text) || WWW_LINK.test(text);
}

/**
 * What stops a guest from sending this draft, or null. Too many mentions is
 * reported before a link.
 *
 * @param text Draft text as it would be sent
 * @param replyPings Replies in the draft that ping their author
 * @returns `"mentions"`, `"link"`, or `null` when the draft may be sent
 */
export function guestSendBlock(
  text: string,
  replyPings: number,
): "mentions" | "link" | null {
  if (guestMentionCount(text, replyPings) > GUEST_MAX_MENTIONS) {
    return "mentions";
  }

  return guestTextHasLink(text) ? "link" : null;
}
