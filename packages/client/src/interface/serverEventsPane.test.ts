// Unit spec for the phone pane of the Server Events page — run with Node's
// built-in runner:
//   node --conditions=browser --test src/interface/serverEventsPane.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  type EventsPaneState,
  eventsPaneBackStep,
  eventsPaneOpen,
} from "./serverEventsPane.ts";

const CLOSED: EventsPaneState = {
  importing: false,
  creating: false,
  editing: false,
  detail: false,
  day: false,
};

test("nothing open: the phone shows the calendar and Back is not taken", () => {
  assert.equal(eventsPaneBackStep(CLOSED), "none");
  assert.equal(eventsPaneOpen(CLOSED), false);
});

test("each view on its own opens the panel and is what Back closes", () => {
  const cases: [keyof EventsPaneState, string][] = [
    ["importing", "import"],
    ["creating", "create"],
    ["editing", "edit"],
    ["detail", "detail"],
    ["day", "day"],
  ];
  for (const [key, step] of cases) {
    const state = { ...CLOSED, [key]: true };
    assert.equal(eventsPaneBackStep(state), step, key);
    assert.equal(eventsPaneOpen(state), true, key);
  }
});

test("Back closes the view on screen first, one step per press", () => {
  // Tap a date, open an event, edit it: Back goes edit, detail, day, calendar.
  let state: EventsPaneState = {
    ...CLOSED,
    day: true,
    detail: true,
    editing: true,
  };
  const walked: string[] = [];
  for (let i = 0; i < 5; i++) {
    const step = eventsPaneBackStep(state);
    walked.push(step);
    if (step === "none") break;
    state = {
      ...state,
      editing: step === "edit" ? false : state.editing,
      detail: step === "detail" ? false : state.detail,
      day: step === "day" ? false : state.day,
    };
  }
  assert.deepEqual(walked, ["edit", "detail", "day", "none"]);
});

test("import and create win over everything behind them", () => {
  const all: EventsPaneState = {
    importing: true,
    creating: true,
    editing: true,
    detail: true,
    day: true,
  };
  assert.equal(eventsPaneBackStep(all), "import");
  assert.equal(eventsPaneBackStep({ ...all, importing: false }), "create");
});

test("the step order matches the page's <Switch> order", () => {
  // If the page reorders its Match arms, Back would close a view hidden
  // behind the one on screen. Pin the arm order in the page source.
  const src = readFileSync(
    new URL("./ServerEvents.tsx", import.meta.url),
    "utf8",
  );
  const arms = [
    "<Match when={showImport() && server()}>",
    "<Match when={showCreate() && server()}>",
    "<Match when={editEvent() && server()}>",
    "<Match when={openEvent()}>",
  ].map((arm) => {
    const at = src.indexOf(arm);
    assert.notEqual(at, -1, `missing arm ${arm}`);
    return at;
  });
  assert.deepEqual(
    arms,
    [...arms].sort((a, b) => a - b),
  );
});

test("the page wires the pane to the phone layout and to Back", () => {
  const src = readFileSync(
    new URL("./ServerEvents.tsx", import.meta.url),
    "utf8",
  );
  // The Android back key reaches the page through the Escape ladder.
  assert.match(src, /keybind=\{KeybindAction\.CLOSE_SIDEBAR\}/);
  // Only the phone layout hides a pane.
  assert.match(src, /layout\(\) === "phone"/);
});
