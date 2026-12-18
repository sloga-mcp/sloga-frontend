// Spec for the shared minute clock of the large-file cards (`chunkedClock.ts`).
// Run from packages/client:
//   node --conditions=browser --test \
//     components/app/interface/channels/text/chunkedClock.test.ts
// `CHUNKED_CLOCK_TS=<path>` loads another copy (the known-bad controls).
//
//  K1  one timer for every reader, moving the signal once a minute, so a
//      computation reading it re-runs;
//  K2  the last reader to go stops the timer; a new one starts it again and
//      reads the time at once;
//  K3  read outside an owner it is the time, and starts nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const { createMemo, createRoot } = await import("solid-js");
const clock = (await import(
  process.env.CHUNKED_CLOCK_TS
    ? pathToFileURL(process.env.CHUNKED_CLOCK_TS).href
    : "./chunkedClock.ts"
)) as typeof import("./chunkedClock.ts");

function fakeTime() {
  const t = {
    now: 1_000_000,
    timers: [] as { fn: () => void; ms: number; live: boolean }[],
  };
  const deps = {
    now: () => t.now,
    setInterval: (fn: () => void, ms: number) => {
      const timer = { fn, ms, live: true };
      t.timers.push(timer);
      return timer;
    },
    clearInterval: (h: unknown) => {
      (h as { live: boolean }).live = false;
    },
  };
  const live = () => t.timers.filter((x) => x.live);
  const tick = (ms: number) => {
    t.now += ms;
    for (const x of live()) x.fn();
  };
  return { t, deps, live, tick };
}

test("K1: one timer for every reader; a reading memo moves each minute", () => {
  const f = fakeTime();
  const c = clock.createMinuteClock(f.deps);
  const runs: number[] = [];
  const disposers: (() => void)[] = [];
  for (let i = 0; i < 3; i++) {
    createRoot((dispose) => {
      disposers.push(dispose);
      const now = c.use();
      const seen = createMemo(() => now());
      if (i === 0) createMemo(() => runs.push(seen()));
    });
  }
  assert.equal(f.live().length, 1, "one timer for three cards");
  assert.equal(f.live()[0].ms, clock.CHUNKED_CLOCK_TICK_MS);
  assert.equal(c.readers(), 3);
  f.tick(clock.CHUNKED_CLOCK_TICK_MS);
  f.tick(clock.CHUNKED_CLOCK_TICK_MS);
  assert.deepEqual(runs, [1_000_000, 1_060_000, 1_120_000]);
  for (const d of disposers) d();
});

test("K2: the last reader stops the timer; the next starts it and reads now", () => {
  const f = fakeTime();
  const c = clock.createMinuteClock(f.deps);
  let a!: () => void;
  let b!: () => void;
  createRoot((d) => {
    a = d;
    c.use();
  });
  createRoot((d) => {
    b = d;
    c.use();
  });
  a();
  assert.equal(f.live().length, 1, "one reader left");
  b();
  assert.equal(f.live().length, 0, "stopped with the last reader");
  assert.equal(c.readers(), 0);
  f.t.now += 5 * 60_000;
  let read = 0;
  createRoot((d) => {
    read = c.use()();
    d();
  });
  assert.equal(read, f.t.now, "the time at once, not the stale minute");
  assert.equal(f.live().length, 0);
});

test("K3: outside an owner it is only the time", () => {
  const f = fakeTime();
  const c = clock.createMinuteClock(f.deps);
  assert.equal(c.use()(), 1_000_000);
  assert.equal(f.live().length, 0);
  assert.equal(c.readers(), 0);
  // the app's shared one too
  assert.equal(typeof clock.useChunkedClock()(), "number");
});
