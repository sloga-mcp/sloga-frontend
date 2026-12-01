/**
 * Member list search.
 *
 *     node --conditions=browser --test src/interface/channels/text/memberSearch.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  foldName,
  memberQueryWords,
  memberSearchEntry,
  searchMembers,
} from "./memberSearch.ts";

const entry = (
  id: string,
  shown: string | undefined,
  others: (string | undefined)[] = [],
  online = false,
  tag?: string,
) => memberSearchEntry(id, { shown, others, online, tag });

const search = (entries: ReturnType<typeof entry>[], query: string) =>
  searchMembers(entries, memberQueryWords(query));

test("folds case, accents and styled letters", () => {
  assert.equal(foldName("ÉLODIE"), "elodie");
  assert.equal(foldName("élodie"), "elodie");
  assert.equal(foldName("Ｆｏｘ"), "fox");
  assert.equal(foldName("\u{1D4D0}da"), "ada");
});

test("an empty query has no words and no results", () => {
  for (const query of ["", "   ", "@", " @ "]) {
    assert.deepEqual(memberQueryWords(query), []);
    assert.deepEqual(search([entry("a", "Ada")], query), []);
  }
});

test("finds by nickname, display name, username and tag", () => {
  const member = entry(
    "a",
    "Captain",
    ["Ada Lovelace", "ada99"],
    false,
    "ada99#0042",
  );
  for (const query of ["capt", "LOVE", "ada99", "@ada99", "ada99#0042"]) {
    assert.deepEqual(search([member], query), ["a"], query);
  }
  assert.deepEqual(search([member], "grace"), []);
});

test("the number in a tag only counts when the # is typed", () => {
  const entries = [
    entry("ten", "Person 10", ["user10"], false, "user10#7777"),
    entry("twelve", "Person 12", ["user12"], false, "user12#1012"),
  ];
  assert.deepEqual(search(entries, "person 10"), ["ten"]);
  assert.deepEqual(search(entries, "1012"), []);
  assert.deepEqual(search(entries, "#1012"), ["twelve"]);
});

test("every word has to match, in any order", () => {
  const member = entry("a", "Ada Lovelace", ["ada99"]);
  assert.deepEqual(search([member], "love ada"), ["a"]);
  assert.deepEqual(search([member], "ada grace"), []);
});

test("a match never spans two names", () => {
  assert.deepEqual(search([entry("a", "Ada", ["Moon"])], "adamoon"), []);
});

test("the shown name's start beats another name's, then words, then inside", () => {
  const entries = [
    entry("inside", "Broadax"),
    entry("word", "The Ada Fan"),
    entry("username", "Zed", ["adam"]),
    entry("start", "Ada"),
  ];
  assert.deepEqual(search(entries, "ad"), [
    "start",
    "username",
    "word",
    "inside",
  ]);
});

test("a later word start counts when an earlier hit is inside a word", () => {
  const entries = [entry("inside", "Broadaxe"), entry("word", "Nomad Ada")];
  assert.deepEqual(search(entries, "ad"), ["word", "inside"]);
});

test("a whole name wins, even offline, then names starting with the query", () => {
  const entries = [
    entry("later", "Person Big 10", ["p1"], true),
    entry("longer", "Person 102", ["p2"], true),
    entry("exact", "Person 10", ["p3"]),
  ];
  assert.deepEqual(search(entries, "person 10"), ["exact", "longer", "later"]);
  assert.deepEqual(
    search(
      [entry("a", "Adam", ["x"], true), entry("b", "Zed", ["ada"])],
      "@ada",
    ),
    ["b", "a"],
  );
});

test("online first, then by name, within equal matches", () => {
  const entries = [
    entry("off", "Ada A"),
    entry("onC", "Ada C", [], true),
    entry("onB", "Ada B", [], true),
  ];
  assert.deepEqual(search(entries, "ada"), ["onB", "onC", "off"]);
});

test("a member with no names at all is never found and never throws", () => {
  assert.deepEqual(search([entry("a", undefined, [undefined])], "a"), []);
});

test("regex characters are plain text", () => {
  const entries = [entry("a", "a.b(c"), entry("b", "axbxc")];
  assert.deepEqual(search(entries, "a.b("), ["a"]);
});
