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
