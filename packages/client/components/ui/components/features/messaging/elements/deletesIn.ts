/**
 * How long until the server deletes an attachment, as whole units a label can
 * print ("Deletes in 2 hours 5 minutes").
 *
 * Pure on purpose: no imports, so `./deletesIn.test.ts` can load it
 * with the plain node runner. The caller owns the clock (`now`, in epoch
 * milliseconds) and the wording.
 *
 * Every unit is FLOORED, never rounded up. A label that overstates the time
 * left tells someone a file is still there after it has gone; one that
 * understates it by under a minute costs nothing.
 */

export type DeletesIn =
  | { kind: "none" }
  | { kind: "soon" }
  | { kind: "minutes"; minutes: number }
  | { kind: "hours"; hours: number; minutes: number }
  | { kind: "days"; days: number; hours: number };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * @param expiresAt When the server deletes the file; undefined for a file that is kept
 * @param now Current time in epoch milliseconds
 * @returns `none` when there is no usable expiry (undefined, an invalid Date,
 * or a non-finite `now`), `soon` under one full minute left (zero and overdue
 * included), otherwise the two largest whole units
 */
export function deletesIn(expiresAt: Date | undefined, now: number): DeletesIn {
  if (!expiresAt) return { kind: "none" };

  const remaining = expiresAt.getTime() - now;

  // NaN from an invalid Date or a NaN clock, +/-Infinity from an infinite
  // clock. None of them is a countdown, so draw nothing instead of "soon" or
  // "Infinity days".
  if (!Number.isFinite(remaining)) return { kind: "none" };

  if (remaining < MINUTE) return { kind: "soon" };

  if (remaining < HOUR) {
    return { kind: "minutes", minutes: Math.floor(remaining / MINUTE) };
  }

  if (remaining < DAY) {
    return {
      kind: "hours",
      hours: Math.floor(remaining / HOUR),
      minutes: Math.floor((remaining % HOUR) / MINUTE),
    };
  }

  return {
    kind: "days",
    days: Math.floor(remaining / DAY),
    hours: Math.floor((remaining % DAY) / HOUR),
  };
}

/**
 * The seconds tier: time left on a short timer (a disappearing message,
 * 5 s to 1 h), for a caption that counts seconds.
 *
 * A sibling of `deletesIn` rather than a flag on it, so `DeletesIn` and every
 * caller of it keep exactly the output they had.
 */
export type DeletesInShort =
  | { kind: "none" }
  | { kind: "soon" }
  | { kind: "seconds"; seconds: number }
  | { kind: "minutes"; minutes: number; seconds: number }
  | { kind: "hours"; hours: number; minutes: number };

const SECOND = 1_000;

/**
 * Same rules as `deletesIn` (floored, never overstated), one unit finer.
 *
 * There is no days tier: a short timer is an hour at most, and a deadline
 * further off than a day (a clock that was set back) still reads truthfully
 * as a large number of hours.
 *
 * @param expiresAt When it disappears, epoch milliseconds; undefined when it does not
 * @param now Current time in epoch milliseconds
 * @returns `none` when there is no usable deadline (undefined, or a
 * non-finite value on either side), `soon` under one full second left (zero
 * and overdue included), otherwise the two largest whole units
 */
export function deletesInShort(
  expiresAt: number | undefined,
  now: number,
): DeletesInShort {
  if (expiresAt === undefined) return { kind: "none" };

  const remaining = expiresAt - now;
  if (!Number.isFinite(remaining)) return { kind: "none" };

  if (remaining < SECOND) return { kind: "soon" };

  if (remaining < MINUTE) {
    return { kind: "seconds", seconds: Math.floor(remaining / SECOND) };
  }

  if (remaining < HOUR) {
    return {
      kind: "minutes",
      minutes: Math.floor(remaining / MINUTE),
      seconds: Math.floor((remaining % MINUTE) / SECOND),
    };
  }

  return {
    kind: "hours",
    hours: Math.floor(remaining / HOUR),
    minutes: Math.floor((remaining % HOUR) / MINUTE),
  };
}
