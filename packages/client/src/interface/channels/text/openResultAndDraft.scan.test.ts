/**
 * Three things a phone user loses when these lines go:
 *
 * - Opening a search result or a pin must close the panel that covers the
 *   message, but only while the phone drawer exists. Next to the messages the
 *   panel stays.
 * - A jump that loads new rows must go to the message at once. A glide was cut
 *   short by the next page of older messages and stopped 20 rows away.
 * - A message box built later (rotation across the phone width, permission to
 *   send coming back) must start from the draft, not from what the draft was
 *   when the channel opened: the field showed empty and the next key pressed
 *   replaced the draft.
 *
 * Run: node --conditions=browser --test openResultAndDraft.scan.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8").replace(/\s+/g, " ");

const CHANNEL = read("./TextChannel.tsx");
const RESULTS = read("./TextSearchSidebar.tsx");
const LIST = read(
  "../../../../components/app/interface/channels/text/Messages.tsx",
);
const UI = "../../../../components/ui/components/features";
const BOX = read(`${UI}/messaging/composition/MessageBox.tsx`);
const EDITOR = read(`${UI}/texteditor/TextEditor2.tsx`);

test("both result lists close the panel, on a phone only", () => {
  assert.match(
    CHANNEL,
    /if \(state\.appDrawer\(\)\) setSidebarState\(\{ state: "default" \}\); if \(again\) jumpToMessageRef\?\.\(messageId\);/,
  );
  const lists = CHANNEL.match(/<TextSearchSidebar .*?\/>/g) ?? [];
  assert.equal(lists.length, 2, "search and pins");
  for (const list of lists) assert.match(list, /onOpenResult=\{openResult\}/);
});

test("only a tap on the result itself counts (resultTap.test.ts)", () => {
  assert.match(
    RESULTS,
    /if \(opensResult\(event, event\.currentTarget\)\) props\.onOpenResult\?\.\(message\.id\);/,
  );
});

test("a jump glides through loaded rows and is instant over new ones", () => {
  assert.match(
    LIST,
    /message\.id === messageId\)\) \{ scrollToNearestMessage\("smooth"\); return; \}/,
  );
  const calls = LIST.match(/scrollToNearestMessage\("\w+"\)/g) ?? [];
  assert.deepEqual(calls, [
    'scrollToNearestMessage("smooth")',
    'scrollToNearestMessage("instant")',
  ]);
});

test("a new message box starts from the draft", () => {
  assert.match(
    BOX,
    /initialValue=\{props\.initialValue\} createdWith=\{props\.content\}/,
  );
  assert.match(
    EDITOR,
    /doc: carriedDoc \?\? props\.initialValue\?\.\[0\], selection: carriedDoc \? \{ anchor: carriedDoc\.length \} : undefined,/,
  );
});
