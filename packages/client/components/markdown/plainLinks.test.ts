// Specs for links in plain text - run with Node's built-in runner:
//   node --conditions=browser --test components/markdown/plainLinks.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { splitLinks } from "./plainLinks.ts";

test("text without a link stays one part", () => {
  assert.deepEqual(splitLinks("Raid at 8"), [{ text: "Raid at 8" }]);
  assert.deepEqual(splitLinks(""), []);
});

test("a link is cut out of the text around it", () => {
  assert.deepEqual(splitLinks("Watch https://youtu.be/abc?t=1, then vote."), [
    { text: "Watch " },
    { text: "https://youtu.be/abc?t=1", url: "https://youtu.be/abc?t=1" },
    { text: ", then vote." },
  ]);
});

test("several links, line breaks and a link at both ends", () => {
  const content = "https://a.example/1\nand\nhttps://b.example/2";
  const parts = splitLinks(content);
  assert.deepEqual(
    parts.map((part) => part.url),
    ["https://a.example/1", undefined, "https://b.example/2"],
  );
  assert.equal(parts.map((part) => part.text).join(""), content);
});

test("a name with a dot and a script address are not links", () => {
  for (const content of ["see notes.txt", "javascript:alert(1)"]) {
    assert.ok(splitLinks(content).every((part) => part.url === undefined));
  }
});

test("event descriptions and locations are drawn with their links", () => {
  const events = readFileSync(
    new URL("../../src/interface/ServerEvents.tsx", import.meta.url),
    "utf8",
  );
  for (const field of ["location", "description"]) {
    for (const event of ["event()", "props.event"]) {
      assert.ok(
        events.includes(`<TextWithLinks content={${event}.${field}!} />`),
        `${event}.${field}`,
      );
      assert.ok(!events.includes(`{${event}.${field}}\n          </Text>`));
    }
  }
});
