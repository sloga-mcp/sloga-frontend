// Spec for the actions the message menus hide on a timed message (Slice 2:
// timed plain messages cannot be forwarded, pinned or crossposted).
//
// Run: node --test --conditions=browser \
//   components/app/menus/timedMessageActions.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  TIMED_REFUSED_ACTIONS,
  isTimedMessage,
  timedMessageRefuses,
} from "./timedMessageActions.ts";

const AT = new Date(2_000_000_000_000);
const ACTIONS = ["forward", "pin", "publish"] as const;

test("the refused list is exactly forward, pin and publish", () => {
  assert.deepEqual([...TIMED_REFUSED_ACTIONS], [...ACTIONS]);
});

test("timed: forward, pin and publish are hidden", () => {
  for (const action of ACTIONS) {
    assert.equal(
      timedMessageRefuses({ ephemeralExpiresAt: AT }, action),
      true,
      action,
    );
    assert.equal(
      timedMessageRefuses({ ephemeralExpiresAt: AT, pinned: false }, action),
      true,
      action,
    );
  }
  // A deadline already in the past is still a timed message
  assert.equal(
    timedMessageRefuses({ ephemeralExpiresAt: new Date(1) }, "forward"),
    true,
  );
  assert.equal(isTimedMessage({ ephemeralExpiresAt: AT }), true);
});

test("timed and pinned: unpin stays, forward and publish stay hidden", () => {
  const row = { ephemeralExpiresAt: AT, pinned: true };
  assert.equal(timedMessageRefuses(row, "pin"), false);
  assert.equal(timedMessageRefuses(row, "forward"), true);
  assert.equal(timedMessageRefuses(row, "publish"), true);
});

test("untimed: every action is shown", () => {
  for (const action of ACTIONS) {
    for (const row of [
      {},
      { pinned: true },
      { pinned: false },
      { ephemeralExpiresAt: undefined },
    ]) {
      assert.equal(timedMessageRefuses(row, action), false, action);
    }
  }
});

test("no message, or an invalid deadline: shown", () => {
  const invalid = [
    new Date(Number.NaN),
    "2033-05-18T03:33:20.000Z",
    AT.getTime(),
    null,
    {},
  ];
  for (const action of ACTIONS) {
    assert.equal(timedMessageRefuses(undefined, action), false, action);
    assert.equal(timedMessageRefuses(null, action), false, action);
    for (const at of invalid) {
      const row = { ephemeralExpiresAt: at as unknown as Date };
      assert.equal(timedMessageRefuses(row, action), false, String(at));
      assert.equal(isTimedMessage(row), false, String(at));
    }
  }
  assert.equal(isTimedMessage(undefined), false);
  assert.equal(isTimedMessage(null), false);
});

test("an action outside the list is never refused", () => {
  for (const action of ["reply", "copy", "delete", "report", "react"]) {
    assert.equal(
      timedMessageRefuses({ ephemeralExpiresAt: AT }, action as never),
      false,
      action,
    );
  }
});
