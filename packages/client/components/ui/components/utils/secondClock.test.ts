// Unit spec for the shared second clock. Run with Node's built-in runner:
//   node --conditions=browser --test components/ui/components/utils/secondClock.test.ts
// `--conditions=browser` is required: without it Node resolves solid-js's
// server build, where signals do not notify and `onCleanup` does not run the
// same way, so these cases would pass or fail for the wrong reason.
//
// The reference counting itself (`createSharedTicker`) is pinned in
// `minuteClock.test.ts`; this pins that the second clock uses it: one
// interval for any number of captions, started by the first and stopped by
// the last.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { createComputed, createRoot } from "solid-js";

import { SECOND_CLOCK_INTERVAL_MS, useSecondClock } from "./secondClock.ts";

describe("useSecondClock", () => {
  const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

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

  /** Mount one caption's worth of clock, recording every value it sees. */
  function mountUser() {
    const seen: number[] = [];
    const dispose = createRoot((dispose) => {
      const now = useSecondClock();
      createComputed(() => seen.push(now()));
      return dispose;
    });
    return { seen, dispose };
  }

  it("does not run with nobody subscribed", () => {
    assert.equal(intervals.set, 0);
    assert.equal(doc.listeners, 0);
  });

  it("the first subscriber starts it, at one second", () => {
    const a = mountUser();
    assert.equal(intervals.set, 1);
    assert.deepEqual(intervals.delays, [SECOND_CLOCK_INTERVAL_MS]);
    assert.equal(SECOND_CLOCK_INTERVAL_MS, 1_000);
    assert.equal(doc.listeners, 1);
    a.dispose();
  });

  it("three subscribers share one interval; only the last one stops it", () => {
    const a = mountUser();
    const b = mountUser();
    const c = mountUser();
    assert.equal(intervals.set, 1);

    a.dispose();
    b.dispose();
    assert.equal(intervals.cleared, 0);
    assert.equal(doc.listeners, 1);

    c.dispose();
    assert.equal(intervals.set, 1);
    assert.equal(intervals.cleared, 1);
    assert.equal(doc.listeners, 0);
  });

  it("every subscriber sees the same tick, once a second", () => {
    const a = mountUser();
    const b = mountUser();
    assert.equal(a.seen.at(-1), T0);

    mock.timers.tick(SECOND_CLOCK_INTERVAL_MS - 1);
    assert.equal(a.seen.at(-1), T0);

    mock.timers.tick(1);
    assert.equal(a.seen.at(-1), T0 + SECOND_CLOCK_INTERVAL_MS);
    assert.equal(b.seen.at(-1), T0 + SECOND_CLOCK_INTERVAL_MS);

    mock.timers.tick(5 * SECOND_CLOCK_INTERVAL_MS);
    assert.equal(a.seen.at(-1), T0 + 6 * SECOND_CLOCK_INTERVAL_MS);

    a.dispose();
    b.dispose();
  });

  it("stops ticking once the last subscriber is gone", () => {
    const a = mountUser();
    a.dispose();

    const before = a.seen.length;
    mock.timers.tick(60 * SECOND_CLOCK_INTERVAL_MS);
    assert.equal(a.seen.length, before);
  });

  it("starts again for a later subscriber, from the current time", () => {
    mountUser().dispose();

    const later = T0 + 3_600_000 + 123;
    mock.timers.setTime(later);

    const b = mountUser();
    assert.deepEqual(b.seen, [later]);
    assert.equal(intervals.set, 2);

    b.dispose();
    assert.equal(intervals.cleared, 2);
  });

  it("catches up when the page is shown again, not when it is hidden", () => {
    const a = mountUser();

    const hiddenAt = T0 + 4_321;
    mock.timers.setTime(hiddenAt);
    doc.hide();
    assert.equal(a.seen.at(-1), T0);

    const shownAt = hiddenAt + 90_000;
    mock.timers.setTime(shownAt);
    doc.show();
    assert.equal(a.seen.at(-1), shownAt);

    a.dispose();
  });

  it("works where there is no document", () => {
    delete scope.document;

    const a = mountUser();
    assert.equal(intervals.set, 1);
    mock.timers.tick(SECOND_CLOCK_INTERVAL_MS);
    assert.equal(a.seen.at(-1), T0 + SECOND_CLOCK_INTERVAL_MS);

    a.dispose();
    assert.equal(intervals.cleared, 1);
  });
});
