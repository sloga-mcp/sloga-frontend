/**
 * The calendar button opens a page in the content pane. On a phone the
 * channel list covers that pane until the drawer slides, so the button has to
 * slide it, as the channel buttons do. Without that the calendar only showed
 * after a swipe.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("the calendar button slides the phone drawer to the events page", () => {
  const source = readFileSync(
    new URL("./ServerSidebar.tsx", import.meta.url),
    "utf8",
  );
  const calls = source.match(/navigate\(`[^`]*\/events`\);?[^}]*\}/g) ?? [];
  assert.equal(calls.length, 1);
  assert.match(calls[0], /state\.appDrawer\(\)\?\.setShown\(true\);/);
});
