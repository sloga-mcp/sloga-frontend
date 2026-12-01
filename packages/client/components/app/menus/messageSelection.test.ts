// Spec for the "Copy selected text" lookup in the message context menu.
//
// Run: node --test --conditions=browser \
//   components/app/menus/messageSelection.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";

import { selectedTextInMessage } from "./messageSelection.ts";

const ID = "01JDEXAMPLEMESSAGEID000000";

type Row = { name: string };

/**
 * A document with the given rows for `ID` and a selection touching `touched`.
 */
function fakeDocument(options: {
  text?: string;
  collapsed?: boolean;
  rows?: Row[];
  touched?: Row[];
  noSelection?: boolean;
}) {
  const selectors: string[] = [];
  const doc = {
    getSelection: () =>
      options.noSelection
        ? null
        : {
            isCollapsed: options.collapsed ?? false,
            toString: () => options.text ?? "",
            containsNode: (node: unknown, partial?: boolean) => {
              assert.equal(partial, true, "partial containment");
              return (options.touched ?? []).includes(node as Row);
            },
          },
    querySelectorAll: (selector: string) => {
      selectors.push(selector);
      return options.rows ?? [];
    },
  };
  return { doc: doc as never, selectors };
}

test("returns the highlighted text when it touches the message row", () => {
  const row = { name: "row" };
  const { doc, selectors } = fakeDocument({
    text: "some words",
    rows: [row],
    touched: [row],
  });
  assert.equal(selectedTextInMessage(ID, doc), "some words");
  assert.deepEqual(selectors, [`[id="${ID}"]`]);
});

test("ignores a highlight that sits in another message", () => {
  const row = { name: "row" };
  const other = { name: "other" };
  const { doc } = fakeDocument({
    text: "some words",
    rows: [row],
    touched: [other],
  });
  assert.equal(selectedTextInMessage(ID, doc), "");
});

test("finds the touched row when the message is rendered twice", () => {
  const first = { name: "first" };
  const second = { name: "second" };
  const { doc } = fakeDocument({
    text: "picked",
    rows: [first, second],
    touched: [second],
  });
  assert.equal(selectedTextInMessage(ID, doc), "picked");
});

test("nothing to copy: no selection, a caret, or only whitespace", () => {
  const row = { name: "row" };
  for (const options of [
    { noSelection: true },
    { collapsed: true, text: "stale" },
    { text: "" },
    { text: " \n\t " },
  ]) {
    const { doc, selectors } = fakeDocument({
      ...options,
      rows: [row],
      touched: [row],
    });
    assert.equal(selectedTextInMessage(ID, doc), "");
    assert.deepEqual(selectors, [], "no DOM lookup without a selection");
  }
});

test("no row on screen for this message", () => {
  const { doc } = fakeDocument({ text: "some words", rows: [] });
  assert.equal(selectedTextInMessage(ID, doc), "");
});

test("the ID is quoted, never spliced raw into the selector", () => {
  const { doc, selectors } = fakeDocument({ text: "x", rows: [] });
  selectedTextInMessage('a"] , [id', doc);
  assert.deepEqual(selectors, ['[id="a\\"] , [id"]']);
});
