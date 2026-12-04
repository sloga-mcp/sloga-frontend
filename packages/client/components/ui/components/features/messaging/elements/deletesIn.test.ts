/**
 * Run with:
 *
 *     node --conditions=browser --test components/ui/components/features/messaging/elements/deletesIn.test.ts
 *
 * (`--conditions=browser` is the house rule for this repo's tests. This file
 * is pure and unaffected by it.)
 *
 * `./deletesIn.ts` turns "the server deletes this file at T" into the
 * whole units the attachment's countdown label prints. It imports nothing, so
 * no client, DOM or clock is needed: every case passes its own `now`.
 *
 * The rule that matters most is **floor, never round up**. The server deletes
 * files over 20 MB after 24 hours or 7 days; a label that says "1 hour" with
 * 59 minutes 59 seconds left, or "7 days" with 6 days 23 hours left, promises
 * a file that will already be gone. Each boundary is therefore pinned on both
 * sides.
 *
 * Known-bad controls recorded in the lane report: `Math.round` or `Math.ceil`
 * in place of `Math.floor`, and `<=` in place of `<` at a boundary, must each
 * turn a spec here red.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type DeletesIn,
  type DeletesInShort,
  deletesIn,
  deletesInShort,
} from "./deletesIn.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// 2026-11-29T12:00:00Z. Arbitrary; only the difference matters.
const NOW = Date.UTC(2026, 10, 29, 12);

/** The result for a file with exactly `ms` left. */
function left(ms: number): DeletesIn {
  return deletesIn(new Date(NOW + ms), NOW);
}

describe("no usable expiry draws nothing", () => {
  it("is none for a file with no expiry", () => {
    assert.deepEqual(deletesIn(undefined, NOW), { kind: "none" });
  });

  it("is none for an invalid Date", () => {
    assert.deepEqual(deletesIn(new Date(NaN), NOW), { kind: "none" });
    assert.deepEqual(deletesIn(new Date("not a date"), NOW), { kind: "none" });
  });

  it("is none for a non-finite clock, never soon or Infinity days", () => {
    const expiresAt = new Date(NOW + HOUR);
    assert.deepEqual(deletesIn(expiresAt, NaN), { kind: "none" });
    assert.deepEqual(deletesIn(expiresAt, Infinity), { kind: "none" });
    assert.deepEqual(deletesIn(expiresAt, -Infinity), { kind: "none" });
  });

  it("is none with no expiry even when the clock is also bad", () => {
    assert.deepEqual(deletesIn(undefined, NaN), { kind: "none" });
  });
});

describe("under one full minute is soon", () => {
  it("is soon at exactly zero", () => {
    assert.deepEqual(left(0), { kind: "soon" });
  });

  it("is soon when already overdue", () => {
    assert.deepEqual(left(-1), { kind: "soon" });
    assert.deepEqual(left(-MINUTE), { kind: "soon" });
    assert.deepEqual(left(-7 * DAY), { kind: "soon" });
  });

  it("is soon with one millisecond left", () => {
    assert.deepEqual(left(1), { kind: "soon" });
  });

  it("is soon at 59 999 ms, one millisecond short of a minute", () => {
    assert.deepEqual(left(59_999), { kind: "soon" });
  });
});

describe("under an hour counts whole minutes", () => {
  it("is 1 minute at exactly 60 000 ms", () => {
    assert.deepEqual(left(60_000), { kind: "minutes", minutes: 1 });
  });

  it("stays 1 minute up to 1 min 59.999 s, never 2", () => {
    assert.deepEqual(left(2 * MINUTE - 1), { kind: "minutes", minutes: 1 });
  });

  it("is 2 minutes at exactly 2 minutes", () => {
    assert.deepEqual(left(2 * MINUTE), { kind: "minutes", minutes: 2 });
  });

  it("is 30 minutes at 30 min 30 s, the round-half case", () => {
    assert.deepEqual(left(30 * MINUTE + 30 * SECOND), {
      kind: "minutes",
      minutes: 30,
    });
  });

  it("is 59 minutes at 59 min 59 s, never an hour", () => {
    assert.deepEqual(left(59 * MINUTE + 59 * SECOND), {
      kind: "minutes",
      minutes: 59,
    });
  });

  it("is 59 minutes one millisecond short of an hour", () => {
    assert.deepEqual(left(HOUR - 1), { kind: "minutes", minutes: 59 });
  });
});

describe("under a day counts whole hours and minutes", () => {
  it("is 1 hour 0 minutes at exactly 1 hour", () => {
    assert.deepEqual(left(HOUR), { kind: "hours", hours: 1, minutes: 0 });
  });

  it("is 1 hour 0 minutes at 1 h 0 min 59 s", () => {
    assert.deepEqual(left(HOUR + 59 * SECOND), {
      kind: "hours",
      hours: 1,
      minutes: 0,
    });
  });

  it("is 1 hour 59 minutes one millisecond short of 2 hours", () => {
    assert.deepEqual(left(2 * HOUR - 1), {
      kind: "hours",
      hours: 1,
      minutes: 59,
    });
  });

  it("is 2 hours 5 minutes at 2 h 5 min 30 s", () => {
    assert.deepEqual(left(2 * HOUR + 5 * MINUTE + 30 * SECOND), {
      kind: "hours",
      hours: 2,
      minutes: 5,
    });
  });

  it("is 23 hours 59 minutes at 23 h 59 min, never a day", () => {
    assert.deepEqual(left(23 * HOUR + 59 * MINUTE), {
      kind: "hours",
      hours: 23,
      minutes: 59,
    });
  });

  it("is 23 hours 59 minutes one millisecond short of a day", () => {
    assert.deepEqual(left(DAY - 1), { kind: "hours", hours: 23, minutes: 59 });
  });
});

describe("a day or more counts whole days and hours", () => {
  it("is 1 day 0 hours at exactly 24 hours", () => {
    assert.deepEqual(left(DAY), { kind: "days", days: 1, hours: 0 });
  });

  it("is 1 day 0 hours at 24 h 59 min, minutes are dropped", () => {
    assert.deepEqual(left(DAY + 59 * MINUTE), {
      kind: "days",
      days: 1,
      hours: 0,
    });
  });

  it("is 1 day 12 hours at 1 d 12 h 30 min, the round-half case", () => {
    assert.deepEqual(left(DAY + 12 * HOUR + 30 * MINUTE), {
      kind: "days",
      days: 1,
      hours: 12,
    });
  });

  it("is 1 day 23 hours one millisecond short of 2 days", () => {
    assert.deepEqual(left(2 * DAY - 1), { kind: "days", days: 1, hours: 23 });
  });

  it("is 6 days 23 hours at 6 d 23 h 59 min, never 7 days", () => {
    assert.deepEqual(left(6 * DAY + 23 * HOUR + 59 * MINUTE), {
      kind: "days",
      days: 6,
      hours: 23,
    });
  });

  it("is 7 days 0 hours at exactly 7 days", () => {
    assert.deepEqual(left(7 * DAY), { kind: "days", days: 7, hours: 0 });
  });

  it("is not capped at the server's 7 day maximum", () => {
    assert.deepEqual(left(30 * DAY + 5 * HOUR), {
      kind: "days",
      days: 30,
      hours: 5,
    });
  });
});

describe("every number is a whole number in range", () => {
  // Odd strides so the samples land between unit boundaries, not on them.
  const samples: number[] = [];
  for (let ms = -5 * MINUTE; ms < 2 * HOUR; ms += 7_919) samples.push(ms);
  for (let ms = 2 * HOUR; ms < 8 * DAY; ms += 1_234_567) samples.push(ms);

  it("has enough samples to mean something", () => {
    assert.ok(samples.length > 1_000, `only ${samples.length} samples`);
  });

  it("returns integers inside each unit's range, never overstating", () => {
    const seen = new Set<string>();

    for (const ms of samples) {
      const result = left(ms);
      seen.add(result.kind);

      // What the label claims, in milliseconds. It may fall short of the real
      // time left by less than its smallest unit, and may never exceed it.
      let claimed: number;
      let smallestUnit: number;

      switch (result.kind) {
        case "none":
          assert.fail(`none for a valid expiry at ${ms} ms`);
          break;
        case "soon":
          assert.ok(ms < MINUTE, `soon with ${ms} ms left`);
          continue;
        case "minutes":
          assert.ok(Number.isInteger(result.minutes), `minutes at ${ms}`);
          assert.ok(result.minutes >= 1 && result.minutes <= 59, `${ms}`);
          claimed = result.minutes * MINUTE;
          smallestUnit = MINUTE;
          break;
        case "hours":
          assert.ok(Number.isInteger(result.hours), `hours at ${ms}`);
          assert.ok(Number.isInteger(result.minutes), `minutes at ${ms}`);
          assert.ok(result.hours >= 1 && result.hours <= 23, `${ms}`);
          assert.ok(result.minutes >= 0 && result.minutes <= 59, `${ms}`);
          claimed = result.hours * HOUR + result.minutes * MINUTE;
          smallestUnit = MINUTE;
          break;
        case "days":
          assert.ok(Number.isInteger(result.days), `days at ${ms}`);
          assert.ok(Number.isInteger(result.hours), `hours at ${ms}`);
          assert.ok(result.days >= 1, `${ms}`);
          assert.ok(result.hours >= 0 && result.hours <= 23, `${ms}`);
          claimed = result.days * DAY + result.hours * HOUR;
          smallestUnit = HOUR;
          break;
      }

      assert.ok(claimed <= ms, `overstates at ${ms} ms: claims ${claimed}`);
      assert.ok(ms - claimed < smallestUnit, `understates at ${ms} ms`);
    }

    assert.deepEqual([...seen].sort(), ["days", "hours", "minutes", "soon"]);
  });
});

// ---- The seconds tier (`deletesInShort`) ------------------------------------
//
// The "Disappears in ..." caption on a timed encrypted message (5 s to 1 h).
// Same floor rule, one unit finer, and "soon" only once less than a whole
// second is left. Known-bad controls in the lane report: `Math.round` /
// `Math.ceil` for `Math.floor`, `<=` for `<` at a boundary, and `soon` at
// under a minute (the attachment rule) must each turn a case here red.

/** The seconds-tier result for a timer with exactly `ms` left. */
function short(ms: number): DeletesInShort {
  return deletesInShort(NOW + ms, NOW);
}

describe("seconds tier: no usable deadline draws nothing", () => {
  it("is none with no deadline", () => {
    assert.deepEqual(deletesInShort(undefined, NOW), { kind: "none" });
  });

  it("is none for a non-finite deadline or clock", () => {
    assert.deepEqual(deletesInShort(NaN, NOW), { kind: "none" });
    assert.deepEqual(deletesInShort(Infinity, NOW), { kind: "none" });
    assert.deepEqual(deletesInShort(NOW + HOUR, NaN), { kind: "none" });
    assert.deepEqual(deletesInShort(NOW + HOUR, -Infinity), { kind: "none" });
  });
});

describe("seconds tier: under one whole second is soon", () => {
  it("is soon at exactly zero and when overdue", () => {
    assert.deepEqual(short(0), { kind: "soon" });
    assert.deepEqual(short(-1), { kind: "soon" });
    assert.deepEqual(short(-HOUR), { kind: "soon" });
  });

  it("is soon at 999 ms, never 1 s", () => {
    assert.deepEqual(short(999), { kind: "soon" });
  });

  it("is 1 s at exactly 1000 ms", () => {
    assert.deepEqual(short(SECOND), { kind: "seconds", seconds: 1 });
  });
});

describe("seconds tier: under a minute counts whole seconds", () => {
  it("is 4 s at 4.999 s, never 5", () => {
    assert.deepEqual(short(5 * SECOND - 1), { kind: "seconds", seconds: 4 });
  });

  it("is 5 s at exactly 5 s, the shortest timer", () => {
    assert.deepEqual(short(5 * SECOND), { kind: "seconds", seconds: 5 });
  });

  it("is 30 s at 30.5 s, the round-half case", () => {
    assert.deepEqual(short(30_500), { kind: "seconds", seconds: 30 });
  });

  it("is 59 s one millisecond short of a minute", () => {
    assert.deepEqual(short(MINUTE - 1), { kind: "seconds", seconds: 59 });
  });
});

describe("seconds tier: under an hour counts minutes and seconds", () => {
  it("is 1 min 0 s at exactly a minute", () => {
    assert.deepEqual(short(MINUTE), {
      kind: "minutes",
      minutes: 1,
      seconds: 0,
    });
  });

  it("is 1 min 59 s one millisecond short of 2 minutes", () => {
    assert.deepEqual(short(2 * MINUTE - 1), {
      kind: "minutes",
      minutes: 1,
      seconds: 59,
    });
  });

  it("is 59 min 59 s one millisecond short of an hour", () => {
    assert.deepEqual(short(HOUR - 1), {
      kind: "minutes",
      minutes: 59,
      seconds: 59,
    });
  });
});

describe("seconds tier: an hour or more counts hours and minutes", () => {
  it("is 1 h 0 min at exactly an hour, the longest timer", () => {
    assert.deepEqual(short(HOUR), { kind: "hours", hours: 1, minutes: 0 });
  });

  it("is 1 h 0 min at 1 h 0 min 59 s, seconds are dropped", () => {
    assert.deepEqual(short(HOUR + 59 * SECOND), {
      kind: "hours",
      hours: 1,
      minutes: 0,
    });
  });

  it("has no days tier: 2 days read as 48 h", () => {
    assert.deepEqual(short(2 * DAY + 5 * MINUTE), {
      kind: "hours",
      hours: 48,
      minutes: 5,
    });
  });
});

describe("seconds tier: never overstates, over a sampled walk", () => {
  const samples: number[] = [];
  for (let ms = -5 * SECOND; ms < 3 * MINUTE; ms += 137) samples.push(ms);
  for (let ms = 3 * MINUTE; ms < 2 * HOUR; ms += 7_919) samples.push(ms);

  it("has enough samples to mean something", () => {
    assert.ok(samples.length > 1_000, `only ${samples.length} samples`);
  });

  it("returns whole numbers in range, under by less than the smallest unit", () => {
    const seen = new Set<string>();

    for (const ms of samples) {
      const result = short(ms);
      seen.add(result.kind);

      let claimed: number;
      let smallestUnit: number;

      switch (result.kind) {
        case "none":
          assert.fail(`none for a valid deadline at ${ms} ms`);
          break;
        case "soon":
          assert.ok(ms < SECOND, `soon with ${ms} ms left`);
          continue;
        case "seconds":
          assert.ok(Number.isInteger(result.seconds), `seconds at ${ms}`);
          assert.ok(result.seconds >= 1 && result.seconds <= 59, `${ms}`);
          claimed = result.seconds * SECOND;
          smallestUnit = SECOND;
          break;
        case "minutes":
          assert.ok(Number.isInteger(result.minutes), `minutes at ${ms}`);
          assert.ok(Number.isInteger(result.seconds), `seconds at ${ms}`);
          assert.ok(result.minutes >= 1 && result.minutes <= 59, `${ms}`);
          assert.ok(result.seconds >= 0 && result.seconds <= 59, `${ms}`);
          claimed = result.minutes * MINUTE + result.seconds * SECOND;
          smallestUnit = SECOND;
          break;
        case "hours":
          assert.ok(Number.isInteger(result.hours), `hours at ${ms}`);
          assert.ok(Number.isInteger(result.minutes), `minutes at ${ms}`);
          assert.ok(result.hours >= 1, `${ms}`);
          assert.ok(result.minutes >= 0 && result.minutes <= 59, `${ms}`);
          claimed = result.hours * HOUR + result.minutes * MINUTE;
          smallestUnit = MINUTE;
          break;
      }

      assert.ok(claimed <= ms, `overstates at ${ms} ms: claims ${claimed}`);
      assert.ok(ms - claimed < smallestUnit, `understates at ${ms} ms`);
    }

    assert.deepEqual([...seen].sort(), ["hours", "minutes", "seconds", "soon"]);
  });
});

describe("the seconds tier leaves the attachment tiers as they were", () => {
  // The attachment caption still says "soon" for anything under a minute and
  // never counts seconds, whatever the seconds tier does.
  it("deletesIn keeps soon under a minute and whole minutes above it", () => {
    assert.deepEqual(left(30 * SECOND), { kind: "soon" });
    assert.deepEqual(left(MINUTE + 30 * SECOND), {
      kind: "minutes",
      minutes: 1,
    });
    assert.deepEqual(left(HOUR + 30 * SECOND), {
      kind: "hours",
      hours: 1,
      minutes: 0,
    });
  });
});
