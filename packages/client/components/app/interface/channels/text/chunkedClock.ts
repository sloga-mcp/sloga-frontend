// One clock for every large-file card: a signal that moves once a minute
// while at least one card reads it, so a countdown ("Try again in 5
// minutes") stays true without a timer per card. `chunkedClock.test.ts`
// runs it under Node with Solid.
import { type Accessor, createSignal, getOwner, onCleanup } from "solid-js";

/** How often the shared clock moves. */
export const CHUNKED_CLOCK_TICK_MS = 60_000;

export interface MinuteClockDeps {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

/**
 * A clock whose reader `use()` returns the time, moved every
 * `CHUNKED_CLOCK_TICK_MS` while some owner that called `use()` is alive.
 * The first reader starts the timer, the last one to go stops it.
 */
export function createMinuteClock(deps: MinuteClockDeps) {
  const [now, setNow] = createSignal(deps.now());
  let readers = 0;
  let timer: unknown = null;
  let ticking = false;
  function use(): Accessor<number> {
    if (getOwner()) {
      readers++;
      if (!ticking) {
        ticking = true;
        setNow(deps.now());
        timer = deps.setInterval(
          () => setNow(deps.now()),
          CHUNKED_CLOCK_TICK_MS,
        );
      }
      onCleanup(() => {
        readers--;
        if (readers === 0 && ticking) {
          ticking = false;
          deps.clearInterval(timer);
          timer = null;
        }
      });
    }
    return now;
  }
  return { use, readers: () => readers };
}

const shared = createMinuteClock({
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) =>
    clearInterval(handle as ReturnType<typeof setInterval>),
});

/** The shared minute clock, for a card. Call inside the component. */
export function useChunkedClock(): Accessor<number> {
  return shared.use();
}
