/**
 * Which clicks on a search result or pin open it.
 *
 * Run: node --conditions=browser --test resultTap.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

// @ts-expect-error -- jsdom ships no types and @types/jsdom is not installed
import { JSDOM } from "jsdom";

import { opensResult } from "./resultTap.ts";

/**
 * The result is a div here: the HTML parser cannot nest links, the app can.
 *
 * Click `selector`; report as a handler on the document would see it
 */
function tap(selector: string, init: MouseEventInit = {}) {
  const { window } = new JSDOM(`<body>
    <div id="result">
      <div class="avatar"><img class="face"></div>
      <p class="text">hello <a class="site" href="https://example.com" target="_blank">site</a></p>
      <a class="file" href="/f" download><svg class="icon"></svg></a>
      <button class="react"><span class="plus">+</span></button>
      <div role="button" class="fake"></div>
      <video class="clip"></video>
    </div>
    <div id="floating"><input class="emoji"><div class="grid"></div></div>
  </body>`);
  const { document } = window;
  let result: boolean | undefined;
  document.addEventListener("click", (event: MouseEvent) => {
    result = opensResult(event, document.getElementById("result")!);
    event.preventDefault();
  });
  document.querySelector(selector)!.dispatchEvent(
    new window.MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      composed: true,
      ...init,
    }),
  );
  return result;
}

test("a tap on the message opens it", () => {
  assert.equal(tap(".text"), true);
  assert.equal(tap(".face"), true);
  assert.equal(tap("#result"), true);
});

test("links, downloads, buttons and players keep their click", () => {
  for (const inside of [
    ".site",
    ".file",
    ".icon",
    ".react",
    ".plus",
    ".fake",
    ".clip",
  ]) {
    assert.equal(tap(inside), false, inside);
  }
});

test("a tap in the emoji picker is not a tap on the result", () => {
  assert.equal(tap(".emoji"), false);
  assert.equal(tap(".grid"), false);
});

test("a click for a new tab or window is left alone", () => {
  for (const key of ["ctrlKey", "metaKey", "shiftKey"] as const)
    assert.equal(tap(".text", { [key]: true }), false, key);
});
