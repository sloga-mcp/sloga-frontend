// Unit spec for the shared minute clock. Run with Node's built-in runner:
//   node --conditions=browser --test components/ui/components/utils/minuteClock.test.ts
// `--conditions=browser` is required: without it Node resolves solid-js's
// server build, where signals do not notify and `onCleanup` does not run the
// same way, so the `useMinuteClock` cases would pass or fail for the wrong
// reason.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { createComputed, createRoot } from "solid-js";

import {
  MINUTE_CLOCK_INTERVAL_MS,
  createSharedTicker,
  useMinuteClock,
} from "./minuteClock.ts";

/**
 * A ticker over a recording `start`, so each case can count starts and stops.
 */
function recordingTicker() {
  const calls = { start: 0, stop: 0 };
  const ticker = createSharedTicker(() => {
    calls.start++;
    return () => {
      calls.stop++;
    };
  });
  return { calls, ticker };
}

describe("createSharedTicker", () => {
  it("does not start until someone acquires", () => {
    const { calls } = recordingTicker();
    assert.deepEqual(calls, { start: 0, stop: 0 });
  });

  it("starts once for any number of holders", () => {
    const { calls, ticker } = recordingTicker();
    ticker.acquire();
    ticker.acquire();
    ticker.acquire();
    assert.deepEqual(calls, { start: 1, stop: 0 });
  });

  it("stops only after the last release", () => {
    const { calls, ticker } = recordingTicker();
    const a = ticker.acquire();
    const b = ticker.acquire();
    const c = ticker.acquire();

    a();
    assert.deepEqual(calls, { start: 1, stop: 0 });
    b();
    assert.deepEqual(calls, { start: 1, stop: 0 });
    c();
    assert.deepEqual(calls, { start: 1, stop: 1 });
  });

  it("ignores a second release from the same holder", () => {
    const { calls, ticker } = recordingTicker();
    const a = ticker.acquire();
    const b = ticker.acquire();

    a();
    a();
    a();
    // Had the repeats counted, the ticker would have stopped under `b`.
    assert.deepEqual(calls, { start: 1, stop: 0 });

    b();
    assert.deepEqual(calls, { start: 1, stop: 1 });

    b();
    a();
    assert.deepEqual(calls, { start: 1, stop: 1 });
  });

  it("a stale release does not take a share from a later holder", () => {
    const { calls, ticker } = recordingTicker();
    const a = ticker.acquire();
    a();
    assert.deepEqual(calls, { start: 1, stop: 1 });

    const b = ticker.acquire();
    assert.deepEqual(calls, { start: 2, stop: 1 });

    a();
    assert.deepEqual(calls, { start: 2, stop: 1 });

    b();
    assert.deepEqual(calls, { start: 2, stop: 2 });
  });

  it("starts again after everyone has left", () => {
    const { calls, ticker } = recordingTicker();
    ticker.acquire()();
    ticker.acquire()();
    const last = ticker.acquire();
    assert.deepEqual(calls, { start: 3, stop: 2 });
    last();
    assert.deepEqual(calls, { start: 3, stop: 3 });
  });

  it("keeps running while holders overlap in any order", () => {
    const { calls, ticker } = recordingTicker();
    const a = ticker.acquire();
    const b = ticker.acquire();
    a();
    const c = ticker.acquire();
    b();
    const d = ticker.acquire();
    c();
    assert.deepEqual(calls, { start: 1, stop: 0 });
    d();
    assert.deepEqual(calls, { start: 1, stop: 1 });
  });

  it("calls the stop function that belongs to the current run", () => {
    const stopped: number[] = [];
    let run = 0;
    const ticker = createSharedTicker(() => {
      const mine = ++run;
      return () => {
        stopped.push(mine);
      };
    });

    ticker.acquire()();
    ticker.acquire()();
    assert.deepEqual(stopped, [1, 2]);
  });

  it("a holder that arrives while stopping starts a fresh run", () => {
    const calls = { start: 0, stop: 0 };
    let again: (() => void) | undefined;
    const ticker = createSharedTicker(() => {
      calls.start++;
      return () => {
        calls.stop++;
        if (calls.stop === 1) again = ticker.acquire();
      };
    });

    ticker.acquire()();
    assert.deepEqual(calls, { start: 2, stop: 1 });

    again?.();
    assert.deepEqual(calls, { start: 2, stop: 2 });
  });

  it("matches a plain counter over a seeded random walk", () => {
    let seed = 0x2f6e2b1;
    const random = () => {
      // xorshift32
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };

    const { calls, ticker } = recordingTicker();
    const held: (() => void)[] = [];
    const spent: (() => void)[] = [];
    let expectedStarts = 0;
    let expectedStops = 0;
    let repeats = 0;

    for (let step = 0; step < 5000; step++) {
      const roll = random();
      if (roll < 0.4) {
        if (held.length === 0) expectedStarts++;
        held.push(ticker.acquire());
      } else if (roll < 0.8 && held.length > 0) {
        const [release] = held.splice(Math.floor(random() * held.length), 1);
        if (held.length === 0) expectedStops++;
        release();
        spent.push(release);
      } else if (spent.length > 0) {
        // A release that was already used: must change nothing.
        spent[Math.floor(random() * spent.length)]();
        repeats++;
      }

      assert.deepEqual(
        calls,
        { start: expectedStarts, stop: expectedStops },
        `step ${step}`,
      );
      assert.equal(
        calls.start - calls.stop,
        held.length > 0 ? 1 : 0,
        `step ${step}`,
      );
    }

    // The walk is only worth something if it reached each case often.
    assert.ok(expectedStops > 20, `stops: ${expectedStops}`);
    assert.ok(repeats > 50, `repeats: ${repeats}`);
  });
});

describe("useMinuteClock", () => {
  const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

  /** Stand-in for the page's `document`: only what the clock reaches. */
  class FakeDocument extends EventTarget {
    visibilityState: "visible" | "hidden" = "visible";
    listeners = 0;

    override addEventListener(
      ...args: Parameters<EventTarget["addEventListener"]>
    ) {
      this.listeners++;
      super.addEventListener(...args);
    }

    override removeEventListener(
      ...args: Parameters<EventTarget["removeEventListener"]>
    ) {
      this.listeners--;
      super.removeEventListener(...args);
    }

    show() {
      this.visibilityState = "visible";
      this.dispatchEvent(new Event("visibilitychange"));
    }

    hide() {
      this.visibilityState = "hidden";
      this.dispatchEvent(new Event("visibilitychange"));
    }
  }

  const scope = globalThis as { document?: unknown };
  let doc: FakeDocument;
  let intervals: { set: number; cleared: number; delays: unknown[] };

  beforeEach(() => {
    mock.timers.enable({ apis: ["setInterval", "Date"], now: T0 });

    // Count calls on top of the mocked timers.
    intervals = { set: 0, cleared: 0, delays: [] };
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    mock.method(globalThis, "setInterval", ((
      ...args: Parameters<typeof setInterval>
    ) => {
      intervals.set++;
      intervals.delays.push(args[1]);
      return realSet(...args);
    }) as typeof setInterval);
    mock.method(globalThis, "clearInterval", ((
      ...args: Parameters<typeof clearInterval>
    ) => {
      intervals.cleared++;
      return realClear(...args);
    }) as typeof clearInterval);

    doc = new FakeDocument();
    scope.document = doc;
  });

  afterEach(() => {
    delete scope.document;
    mock.restoreAll();
    mock.timers.reset();
  });

  /**
   * Mount one user of the clock under its own root, recording every value it
   * sees the way a label would.
   */
  function mountUser() {
    const seen: number[] = [];
    const dispose = createRoot((dispose) => {
      const now = useMinuteClock();
      createComputed(() => seen.push(now()));
      return dispose;
    });
    return { seen, dispose };
  }

  it("two users share one interval, and disposing both clears it", () => {
    const a = mountUser();
    const b = mountUser();
    assert.equal(intervals.set, 1);
    assert.deepEqual(intervals.delays, [MINUTE_CLOCK_INTERVAL_MS]);
    assert.equal(MINUTE_CLOCK_INTERVAL_MS, 60_000);
    assert.equal(doc.listeners, 1);

    a.dispose();
    assert.equal(intervals.cleared, 0);
    assert.equal(doc.listeners, 1);

    b.dispose();
    assert.equal(intervals.set, 1);
    assert.equal(intervals.cleared, 1);
    assert.equal(doc.listeners, 0);
  });

  it("both users see the same tick, once a minute", () => {
    const a = mountUser();
    const b = mountUser();
    assert.equal(a.seen.at(-1), T0);
    assert.equal(b.seen.at(-1), T0);

    mock.timers.tick(MINUTE_CLOCK_INTERVAL_MS - 1);
    assert.equal(a.seen.at(-1), T0);

    mock.timers.tick(1);
    assert.equal(a.seen.at(-1), T0 + MINUTE_CLOCK_INTERVAL_MS);
    assert.equal(b.seen.at(-1), T0 + MINUTE_CLOCK_INTERVAL_MS);

    mock.timers.tick(MINUTE_CLOCK_INTERVAL_MS);
    assert.equal(a.seen.at(-1), T0 + 2 * MINUTE_CLOCK_INTERVAL_MS);
    assert.equal(b.seen.at(-1), T0 + 2 * MINUTE_CLOCK_INTERVAL_MS);

    a.dispose();
    b.dispose();
  });

  it("stops ticking once the last user is gone", () => {
    const a = mountUser();
    a.dispose();

    const before = a.seen.length;
    mock.timers.tick(10 * MINUTE_CLOCK_INTERVAL_MS);
    assert.equal(a.seen.length, before);
  });

  it("a user mounted after a long idle starts from the current time", () => {
    mountUser().dispose();

    // Nobody is subscribed, so nothing moves the signal for three hours.
    const later = T0 + 3 * 60 * MINUTE_CLOCK_INTERVAL_MS + 1234;
    mock.timers.setTime(later);

    const b = mountUser();
    assert.deepEqual(b.seen, [later]);
    assert.equal(intervals.set, 2);

    b.dispose();
    assert.equal(intervals.cleared, 2);
  });

  it("catches up when the page is shown again, not when it is hidden", () => {
    const a = mountUser();

    // Move the wall clock without firing the interval, as a paused timer in a
    // hidden page would.
    const hiddenAt = T0 + 5 * MINUTE_CLOCK_INTERVAL_MS + 17;
    mock.timers.setTime(hiddenAt);
    doc.hide();
    assert.equal(a.seen.at(-1), T0);

    const shownAt = hiddenAt + 40 * MINUTE_CLOCK_INTERVAL_MS;
    mock.timers.setTime(shownAt);
    doc.show();
    assert.equal(a.seen.at(-1), shownAt);

    a.dispose();

    // The listener is gone with the last user.
    mock.timers.setTime(shownAt + 999);
    doc.show();
    assert.equal(a.seen.at(-1), shownAt);
  });

  it("works where there is no document", () => {
    delete scope.document;

    const a = mountUser();
    assert.equal(intervals.set, 1);
    mock.timers.tick(MINUTE_CLOCK_INTERVAL_MS);
    assert.equal(a.seen.at(-1), T0 + MINUTE_CLOCK_INTERVAL_MS);

    a.dispose();
    assert.equal(intervals.cleared, 1);
  });
});
