/** The last slowmode wait the server reported for a channel */
export interface SlowmodeEntry {
  /** Length of the wait when it started, in seconds */
  duration: number;
  /** Seconds left of it when the report arrived */
  retry_after: number;
  /** When the report arrived, in epoch ms */
  receivedAt?: number;
}

/**
 * When this member may send in a channel again. The server reports the wait
 * once, at the length slowmode had then, so a wait that was shortened or
 * turned off since is worked out here from the channel as it is now. A longer
 * slowmode does not extend a wait already running.
 * @param entry Last wait the server reported, if any
 * @param slowmode The channel's current slowmode in seconds, 0 when off
 * @param exempt Whether this member bypasses slowmode
 * @param now Current time in epoch ms
 * @returns End of the wait in epoch ms, or undefined when sending is open
 */
export function slowmodeEndsAt(
  entry: SlowmodeEntry | undefined,
  slowmode: number,
  exempt: boolean,
  now: number,
): number | undefined {
  if (!entry || exempt || slowmode <= 0) return undefined;

  const reported = (entry.receivedAt ?? now) + entry.retry_after * 1000;
  const sentAt = reported - Math.max(entry.duration, entry.retry_after) * 1000;
  const end = Math.min(reported, sentAt + slowmode * 1000);

  return end > now ? end : undefined;
}
