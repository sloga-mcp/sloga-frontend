import { type Accessor, createSignal, onCleanup } from "solid-js";

import { createSharedTicker } from "./minuteClock.ts";

/** How often the shared second clock ticks. */
export const SECOND_CLOCK_INTERVAL_MS = 1_000;

const [now, setNow] = createSignal(Date.now());

const sync = () => setNow(Date.now());

/**
 * Start the one interval and the visibility listener; returns the function
 * that removes both. The same shape as the minute clock's, at one second.
 */
function startClock(): () => void {
  // A caption mounted after the clock sat idle must not show the old time.
  sync();

  const interval = setInterval(sync, SECOND_CLOCK_INTERVAL_MS);

  // Timers are throttled or paused while the page is hidden; catch up as
  // soon as it is shown again. `document` is missing under node specs.
  const doc = typeof document === "undefined" ? undefined : document;
  const onVisibilityChange = () => {
    if (doc?.visibilityState === "visible") sync();
  };
  doc?.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    clearInterval(interval);
    doc?.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

const ticker = createSharedTicker(startClock);

/**
 * The current time in epoch ms, updated about once a second.
 *
 * For short timers only (the "Disappears in 42 s" caption on a timed
 * encrypted message). Every caller shares one signal and one interval, and
 * the interval runs only while at least one caller is mounted, so nothing
 * ticks once the last short timer is off the screen. Anything that counts
 * in minutes uses `useMinuteClock` instead.
 *
 * Must be called under a reactive owner (a component, or `createRoot`): the
 * caller's share is given back through `onCleanup`. Called without an owner
 * it would never be given back, and the interval would run for good.
 */
export function useSecondClock(): Accessor<number> {
  onCleanup(ticker.acquire());
  return now;
}
