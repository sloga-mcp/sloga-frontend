// Unit spec for the system-swipe back policy: run with Node's built-in runner:
//   node --conditions=browser --test components/ui/components/navigation/systemSwipePolicy.test.ts
// Focus: a back press that comes from an edge swipe toward the channel list
// opens the list instead of going back a page (which landed on the channel
// before the one just tapped), and nothing else is read as such a swipe.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  SYSTEM_SWIPE_MAX_MS,
  backPressIsTakenSwipe,
  swipeWasOpeningNav,
} from "./systemSwipePolicy.ts";

test("a rightward swipe from the content pane was opening the navigation", () => {
  assert.equal(swipeWasOpeningNav(true, 1), true);
  assert.equal(swipeWasOpeningNav(true, 40), true);
  assert.equal(swipeWasOpeningNav(true, 500), true);
});

test("a swipe that did not move right was not opening the navigation", () => {
  // A right-edge back swipe moves left: that one is a plain Back
  assert.equal(swipeWasOpeningNav(true, -40), false);
  assert.equal(swipeWasOpeningNav(true, 0), false);
  assert.equal(swipeWasOpeningNav(true, Number.NaN), false);
});

test("with the navigation already showing, no swipe is read as opening it", () => {
  assert.equal(swipeWasOpeningNav(false, 40), false);
  assert.equal(swipeWasOpeningNav(false, -40), false);
});

test("the back press right after the taken swipe belongs to it", () => {
  assert.equal(backPressIsTakenSwipe(1000, 1000), true);
  assert.equal(backPressIsTakenSwipe(1000, 1200), true);
  assert.equal(backPressIsTakenSwipe(1000, 1000 + SYSTEM_SWIPE_MAX_MS), true);
});

test("no pending swipe, or one that is too old, leaves Back alone", () => {
  assert.equal(backPressIsTakenSwipe(undefined, 1000), false);
  assert.equal(
    backPressIsTakenSwipe(1000, 1000 + SYSTEM_SWIPE_MAX_MS + 1),
    false,
  );
});

test("a press timed before the swipe never matches it", () => {
  assert.equal(backPressIsTakenSwipe(1000, 999), false);
});

test("the window covers a held predictive back swipe but not a later press", () => {
  assert.ok(SYSTEM_SWIPE_MAX_MS >= 2000);
  assert.ok(SYSTEM_SWIPE_MAX_MS <= 10000);
});
