// Unit spec for dmOpenedMoment (message status on 1:1 DMs: the opened
// moment, when to make the opened call, when to read the status again, and
// the window presence it reads). Run from packages/client:
//   node --test --conditions=browser src/interface/channels/text/dmOpenedMoment.test.ts
// Declared test count: 31 (the runner also exits 0 when it finds no tests at
// all, so compare this against its pass count).
//
// `DM_OPENED_MOMENT_TS=<path>` loads another copy of the module (known-bad
// controls).
import assert from "node:assert/strict";
import { test } from "node:test";

import type * as Module from "./dmOpenedMoment.ts";

const {
  OPENED_WINDOW_MS,
  countsAsArrival,
  createOpenedTrigger,
  mayReportOpened,
  openedMomentHolds,
  ownSettingRefetchNeeded,
  statusRefetchNeeded,
  trackWindowPresence,
} = (await import(
  process.env.DM_OPENED_MOMENT_TS || "./dmOpenedMoment.ts"
)) as typeof Module;

type Input = Module.OpenedMomentInput;

const DM = "01DMAAAAAAAAAAAAAAAAAAAAAA";

/** Every condition of the moment met, in a DM nobody marked unread. */
function seen(over: Partial<Input> = {}): Input {
  return {
    channel: { id: DM, type: "DirectMessage", unread: false },
    chatVisible: true,
    sidePanelCovering: false,
    modalOpen: false,
    atEnd: true,
    newestOnScreen: DM,
    windowFocused: true,
    documentVisible: true,
    appLocked: false,
    ...over,
  };
}

// ---- The opened moment -----------------------------------------------------

test("holds for a DM that is visible, at the end, focused, shown and unlocked", () => {
  assert.equal(openedMomentHolds(seen()), true);
});

test("an unfocused window is not the moment", () => {
  assert.equal(openedMomentHolds(seen({ windowFocused: false })), false);
});

test("a hidden document is not the moment, even with focus", () => {
  assert.equal(openedMomentHolds(seen({ documentVisible: false })), false);
});

test("not at the end, not on screen, or locked is not the moment", () => {
  assert.equal(openedMomentHolds(seen({ atEnd: false })), false);
  assert.equal(openedMomentHolds(seen({ chatVisible: false })), false);
  assert.equal(openedMomentHolds(seen({ appLocked: true })), false);
});

test("the unread state is never read: muted and read DMs count", () => {
  // A muted DM is never marked unread, so `unread` is false or absent
  assert.equal(
    openedMomentHolds(seen({ channel: { id: DM, type: "DirectMessage" } })),
    true,
  );
  assert.equal(
    openedMomentHolds(
      seen({ channel: { id: DM, type: "DirectMessage", unread: false } }),
    ),
    true,
  );
  assert.equal(
    openedMomentHolds(
      seen({ channel: { id: DM, type: "DirectMessage", unread: true } }),
    ),
    true,
  );
});

test("only 1:1 DMs: groups, server channels, saved messages and none are not", () => {
  for (const type of ["Group", "TextChannel", "SavedMessages", "Thread"]) {
    assert.equal(
      openedMomentHolds(seen({ channel: { id: DM, type, unread: true } })),
      false,
      type,
    );
  }
  assert.equal(openedMomentHolds(seen({ channel: undefined })), false);
});

test("the end loaded but scrolled up reading history is not the moment", () => {
  // `atEnd` only says the end is LOADED; the list reports nothing on screen
  assert.equal(
    openedMomentHolds(seen({ atEnd: true, newestOnScreen: undefined })),
    false,
  );
});

test("scrolled to the bottom of a list whose end is not loaded is not the moment", () => {
  assert.equal(
    openedMomentHolds(seen({ atEnd: false, newestOnScreen: DM })),
    false,
  );
});

test("the list's answer for another channel (a tab swap) is not the moment", () => {
  assert.equal(
    openedMomentHolds(seen({ newestOnScreen: "01OTHERAAAAAAAAAAAAAAAAAAA" })),
    false,
  );
});

test("an open modal is not the moment", () => {
  assert.equal(openedMomentHolds(seen({ modalOpen: true })), false);
});

test("a phone side column over the conversation is not the moment", () => {
  assert.equal(openedMomentHolds(seen({ sidePanelCovering: true })), false);
});

test("the last word: reported only when it still holds and the phone is known unlocked", () => {
  assert.equal(mayReportOpened(true, false), true);
});

test("a locked, unknown or failed phone lock answer reports nothing (the ring over a locked phone)", () => {
  for (const answer of [true, undefined, null, "false", 0, new Error("x")]) {
    assert.equal(mayReportOpened(true, answer), false, String(answer));
  }
  assert.equal(mayReportOpened(false, false), false);
});

// ---- When to make the opened call ------------------------------------------

/** Manual clock for the trigger. */
function clock() {
  let now = 0;
  let next = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    setTimer(run: () => void, ms: number) {
      const id = next++;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimer(id: unknown) {
      timers.delete(id as number);
    },
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= until)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
      }
      now = until;
    },
    pending: () => timers.size,
  };
}

function rig(windowMs = 1000) {
  const c = clock();
  const calls: string[] = [];
  const trigger = createOpenedTrigger({
    windowMs,
    fire: (key) => calls.push(key),
    setTimer: c.setTimer,
    clearTimer: c.clearTimer,
  });
  return { c, calls, trigger };
}

test("the moment beginning makes one call, after the window", () => {
  const { c, calls, trigger } = rig();
  trigger.update("dm", true, 0);
  c.advance(999);
  assert.deepEqual(calls, []);
  c.advance(1);
  assert.deepEqual(calls, ["dm"]);
  // Staying in the moment with nothing new makes no further call
  trigger.update("dm", true, 0);
  trigger.update("dm", true, 0);
  c.advance(10_000);
  assert.deepEqual(calls, ["dm"]);
});

test("a burst of arrivals while it holds is one call", () => {
  const { c, calls, trigger } = rig();
  trigger.update("dm", true, 0);
  c.advance(1000);
  assert.deepEqual(calls, ["dm"]);
  for (let n = 1; n <= 6; n++) {
    trigger.update("dm", true, n);
    c.advance(100);
  }
  c.advance(1000);
  assert.deepEqual(calls, ["dm", "dm"]);
});

test("the window is not pushed back by later arrivals", () => {
  const { c, calls, trigger } = rig();
  trigger.update("dm", true, 0);
  c.advance(1000);
  trigger.update("dm", true, 1);
  c.advance(600);
  trigger.update("dm", true, 2);
  c.advance(400);
  // 1000 ms after the FIRST arrival, not after the last
  assert.deepEqual(calls, ["dm", "dm"]);
});

test("the moment ending drops a waiting call", () => {
  const { c, calls, trigger } = rig();
  trigger.update("dm", true, 0);
  c.advance(500);
  trigger.update("dm", false, 0);
  c.advance(5000);
  assert.deepEqual(calls, []);
  assert.equal(c.pending(), 0);
});

test("arrivals while it does not hold wait for the moment, then one call", () => {
  const { c, calls, trigger } = rig();
  trigger.update("dm", false, 0);
  trigger.update("dm", false, 1);
  trigger.update("dm", false, 2);
  c.advance(5000);
  assert.deepEqual(calls, []);
  trigger.update("dm", true, 2);
  c.advance(1000);
  assert.deepEqual(calls, ["dm"]);
});

test("the moment beginning again makes another call", () => {
  const { c, calls, trigger } = rig();
  trigger.update("dm", true, 0);
  c.advance(1000);
  trigger.update("dm", false, 0); // window blurred
  trigger.update("dm", true, 0); // and focused again
  c.advance(1000);
  assert.deepEqual(calls, ["dm", "dm"]);
});

test("switching conversation drops the old call and starts the new one", () => {
  const { c, calls, trigger } = rig();
  trigger.update("a", true, 0);
  c.advance(500);
  trigger.update("b", true, 0);
  c.advance(999);
  assert.deepEqual(calls, []);
  c.advance(1);
  assert.deepEqual(calls, ["b"]);
});

test("no conversation, and dispose, make no call", () => {
  const { c, calls, trigger } = rig();
  trigger.update(undefined, true, 0);
  c.advance(5000);
  trigger.update("dm", true, 0);
  trigger.dispose();
  c.advance(5000);
  assert.deepEqual(calls, []);
});

test("the default window is one second", () => {
  assert.equal(OPENED_WINDOW_MS, 1000);
});

// ---- When to read the status again -----------------------------------------

test("a status turning back on is read again", () => {
  assert.equal(
    statusRefetchNeeded({ enabled: false }, { enabled: true }),
    true,
  );
});

test("a status that disappears is read again (block, unblock, reconnect)", () => {
  assert.equal(statusRefetchNeeded({ enabled: true }, undefined), true);
  assert.equal(statusRefetchNeeded({ enabled: false }, undefined), true);
});

test("other changes are not read again (no loop on a read's own reply)", () => {
  assert.equal(statusRefetchNeeded(undefined, undefined), false);
  assert.equal(statusRefetchNeeded(undefined, { enabled: true }), false);
  assert.equal(statusRefetchNeeded(undefined, { enabled: false }), false);
  assert.equal(
    statusRefetchNeeded({ enabled: true }, { enabled: true }),
    false,
  );
  assert.equal(
    statusRefetchNeeded({ enabled: true }, { enabled: false }),
    false,
  );
  assert.equal(
    statusRefetchNeeded({ enabled: false }, { enabled: false }),
    false,
  );
});

test("the user's own setting flipping is read again, its first value is not", () => {
  assert.equal(ownSettingRefetchNeeded(true, false), true);
  assert.equal(ownSettingRefetchNeeded(false, true), true);
  assert.equal(ownSettingRefetchNeeded(true, true), false);
  assert.equal(ownSettingRefetchNeeded(false, false), false);
  assert.equal(ownSettingRefetchNeeded(undefined, true), false);
  assert.equal(ownSettingRefetchNeeded(true, undefined), false);
});

// ---- Arrivals --------------------------------------------------------------

const SELF = "01SELFAAAAAAAAAAAAAAAAAAAA";
const PEER = "01PEERAAAAAAAAAAAAAAAAAAAA";

test("another person's message in this DM is an arrival; mine is not", () => {
  const view = { channelId: DM, channelType: "DirectMessage", selfId: SELF };
  assert.equal(countsAsArrival({ channelId: DM, authorId: PEER }, view), true);
  assert.equal(countsAsArrival({ channelId: DM, authorId: SELF }, view), false);
  assert.equal(
    countsAsArrival(
      { channelId: "01OTHERAAAAAAAAAAAAAAAAAAA", authorId: PEER },
      view,
    ),
    false,
  );
});

test("nothing is an arrival outside a 1:1 DM", () => {
  for (const channelType of ["Group", "TextChannel", "SavedMessages"]) {
    assert.equal(
      countsAsArrival(
        { channelId: DM, authorId: PEER },
        { channelId: DM, channelType, selfId: SELF },
      ),
      false,
      channelType,
    );
  }
});

// ---- Window presence -------------------------------------------------------

function fakeWindow(focused: boolean, visibility: string) {
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), {
    focused,
    visibilityState: visibility,
    hasFocus() {
      return doc.focused;
    },
  });
  return { win, doc };
}

test("presence starts from the document and follows focus and blur", () => {
  const { win, doc } = fakeWindow(false, "visible");
  const p = trackWindowPresence(win, doc);
  assert.equal(p.focused(), false);
  assert.equal(p.visible(), true);
  win.dispatchEvent(new Event("focus"));
  assert.equal(p.focused(), true);
  win.dispatchEvent(new Event("blur"));
  assert.equal(p.focused(), false);
  p.dispose();
});

test("presence follows the document's visibility", () => {
  const { win, doc } = fakeWindow(true, "visible");
  const p = trackWindowPresence(win, doc);
  doc.visibilityState = "hidden";
  doc.focused = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(p.visible(), false);
  assert.equal(p.focused(), false);
  doc.visibilityState = "visible";
  doc.focused = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(p.visible(), true);
  assert.equal(p.focused(), true);
  p.dispose();
});

test("presence stops listening once disposed", () => {
  const { win, doc } = fakeWindow(true, "visible");
  const p = trackWindowPresence(win, doc);
  p.dispose();
  win.dispatchEvent(new Event("blur"));
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(p.focused(), true);
  assert.equal(p.visible(), true);
});
