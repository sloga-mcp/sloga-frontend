import { type Accessor, createSignal, onCleanup } from "solid-js";

/** How often the shared clock ticks. */
export const MINUTE_CLOCK_INTERVAL_MS = 60_000;

/**
 * Reference counting for one shared resource: `start` runs when the first
 * holder arrives and returns the stop function, which runs when the last
 * holder leaves. A later holder starts it again.
 *
 * Each `acquire()` returns its own release function. Releasing twice is
 * harmless: only the first call counts.
 *
 * No Solid in here, so `minuteClock.test.ts` can pin the counting on its own.
 */
export function createSharedTicker(start: () => () => void): {
  acquire(): () => void;
} {
  let holders = 0;
  let stop: (() => void) | undefined;

  return {
    acquire() {
      if (holders === 0) stop = start();
      holders++;

      let released = false;
      return () => {
        if (released) return;
        released = true;

        holders--;
        if (holders === 0) {
          const stopNow = stop;
          stop = undefined;
          stopNow?.();
        }
      };
    },
  };
}

const [now, setNow] = createSignal(Date.now());

const sync = () => setNow(Date.now());

/**
 * Start the one interval and the visibility listener; returns the function
 * that removes both.
 */
function startClock(): () => void {
  // A label mounted after the clock sat idle must not show the old time.
  sync();

  const interval = setInterval(sync, MINUTE_CLOCK_INTERVAL_MS);

  // Timers are throttled or paused while the page is hidden, so catch up as
  // soon as it is shown again. Chat windows are separate documents that the
  // main app renders into from this same realm (see `client/childWindow.ts`),
  // so the timer and this listener both belong to the main document.
  // `document` is missing under node specs.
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
 * The current time in epoch ms, updated about once a minute.
 *
 * Every caller shares one signal and one interval, so a screen full of
 * "Deletes in 3 h 12 min" labels costs one timer rather than one each. The
 * interval runs only while at least one caller is mounted.
 *
 * Must be called under a reactive owner (a component, or `createRoot`): the
 * caller's share is given back through `onCleanup`. Called without an owner
 * it would never be given back, and the interval would run for good.
 */
export function useMinuteClock(): Accessor<number> {
  onCleanup(ticker.acquire());
  return now;
}
