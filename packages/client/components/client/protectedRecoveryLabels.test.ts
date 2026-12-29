// Spec for the names and usernames of the recovery review screen, run with
// Node's built-in runner from packages/client:
//   node --conditions=browser --test components/client/protectedRecoveryLabels.test.ts
//
// The table holds the examples of the native tests for the pages that follow
// the screen (`growth_names_*` in shell.rs, `recover_labels_*`,
// `recover_lines_*` and `recover_people_*` in shell/text.rs): the same label
// has to come out here and there.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  recoveryLabel,
  recoveryLabels,
  recoverySharedLabels,
} from "./protectedRecoveryLabels.ts";

const ID = "01JZKQWERTYPSNMGHV2T8X5R7W";
const DEVICE = "00fa00000000000000000000000000ff";
const ACCENT = "\u0301";
const each = (text: string, after: string) =>
  [...text].map((c) => c + after).join("");

/** A label as sent, and as shown; null: nothing is left of it. */
const EXAMPLES: [string, string | null][] = [
  ["Bob", "Bob"],
  ["Jean-Luc", "Jean-Luc"],
  ["  sam   LEE ", "sam LEE"],
  ["Bob\nLee\u0085x", "Bob Lee x"],
  ["alice#1234", "alice#1234"],
  // Brackets, dashes and bullets, which a line uses around a name
  [`B (${ID}) \u2014 verified by you`, "B verified by you"],
  ["Bob \uff08x\uff09 \u2013 \u2014 \u2212 [y] {z}", "Bob x y z"],
  ...[
    "\u201a\u201e",
    "\u2045\u2046",
    "\u2768\u2769",
    "\u27e8\u27e9",
    "\u3008\u3009",
    "\u300c\u300d",
    "\u3010\u3011",
    "\ufe35\ufe36",
    "\uff5b\uff5d",
    "\uff5f\uff60",
    "\u2022\u2023",
    "\u2219\u25e6",
    "\u25cf\u29bf",
  ].map(([open, close]): [string, string] => [
    `Bob ${open}x${close} y`,
    "Bob x y",
  ]),
  // An id: bare, split, inside a longer run, with a lookalike, marked
  [`Bob ${ID}`, "Bob"],
  [`Bob ${ID.slice(0, 10)}\u200b${ID.slice(10)}`, "Bob"],
  [`Bob X${ID}Y`, "Bob"],
  [`Bob ${ID.replace("0", "O")}`, "Bob"],
  [`Bob ${each(ID, "\u0323")}`, "Bob"],
  [`Bob ${ID.slice(0, 10)}${ACCENT}${ID.slice(10)}`, "Bob"],
  // A device id, whole or half, in either case
  [`Old laptop ${DEVICE}`, "Old laptop"],
  [`Old laptop ${DEVICE.toUpperCase()}`, "Old laptop"],
  [`Old laptop ${DEVICE.slice(0, 16)}`, "Old laptop"],
  [`Old laptop ${DEVICE.slice(0, 12)}\u200b${DEVICE.slice(12)}`, "Old laptop"],
  [`Old laptop ${each(DEVICE, "\u0323")}`, "Old laptop"],
  [`Old laptop x${DEVICE}y`, "Old laptop x y"],
  [
    "Laptop abcdef012345678 Schifffahrtsgesellschaft",
    "Laptop abcdef012345678 Schifffahrtsgesellschaft",
  ],
  // An id cut by dots or with small letters in it
  ["Bob 01JZKQWER.TYPSNMGHV.2T8X5R7W", "Bob 01JZKQWER.TYPSNM…"],
  ["Bob 01JZKqweRTYPSnmgHV2T8X5R7W", "Bob 01JZKqweRTYPSnmg…"],
  [
    `Bob AB${ACCENT}CD.EFGH.IJKL.MNOP.QRST.UVWX`,
    `Bob AB${ACCENT}CD.EFGH.IJKL.M…`,
  ],
  ["JEAN-LUC PICARD", "JEAN-LUC PICARD"],
  ["MAXIMILIANE-SOFI", "MAXIMILIANE-SOFI"],
  ["MAXIMILIANE-SOFIE", "MAXIMILIANE-SOFI…"],
  ["Bob abcdefghij0123456789", "Bob abcdefghij0123456789"],
  // Nothing left, or the word the owner's own row uses
  ["", null],
  [ID, null],
  [DEVICE, null],
  ["() \u2014 []", null],
  ["\u200b\u2060", null],
  [" You ", null],
  ["y\u200bou", null],
  ["You two", "You two"],
  // Marks: six in a row stay, whatever is dropped between them
  [`Bo${ACCENT.repeat(30)}b`, `Bo${ACCENT.repeat(6)}b`],
  [`Bo${`${ACCENT}\u200d`.repeat(30)}b`, `Bo${ACCENT.repeat(6)}b`],
  [
    "Bo\u0301\u20dd\u0e49\ufe20\u1ab0\u0489\u{e0100}\u0301b",
    "Bo\u0301\u20dd\u0e49\ufe20\u1ab0\u0489b",
  ],
  [
    `B${ACCENT.repeat(30)}o${ACCENT.repeat(30)}b`,
    `B${ACCENT.repeat(6)}o${ACCENT.repeat(6)}b`,
  ],
  // Names as people write them keep every mark
  ...[
    "Nguye\u0302\u0303n",
    "\u0e19\u0e49\u0e33",
    "\u1000\u103d\u103e\u102f\u1036\u1037",
    "\u0915\u094d\u0937\u0924\u094d\u0930\u093f\u092f",
    "\u0645\u064f\u062d\u064e\u0645\u0651\u064e\u062f",
    "Zoe\u0308",
    "\u05e9\u05dc\u05d5\u05dd",
  ].map((name): [string, string] => [name, name]),
  // Direction characters
  ["\u2069\u202eMara\u2068", "Mara"],
  ["\u200eMa\u200fra\u061c", "Mara"],
  // Length
  ["x".repeat(48), "x".repeat(48)],
  ["x".repeat(49), `${"x".repeat(47)}…`],
];

test("a label is shown as the native pages show it", () => {
  for (const [sent, shown] of EXAMPLES) {
    assert.equal(recoveryLabel(sent), shown, JSON.stringify(sent));
  }
  assert.equal(recoveryLabel(null), null);
});

test("no character that draws nothing hides an id or makes a name", () => {
  for (const code of [
    0xad, 0x34f, 0x61c, 0x115f, 0x17b4, 0x180b, 0x180e, 0x200b, 0x200d, 0x200e,
    0x200f, 0x202e, 0x2060, 0x2065, 0x2068, 0x206a, 0x206f, 0x3164, 0xfe00,
    0xfe0f, 0xfeff, 0xffa0, 0xfff0, 0xfff9, 0x13430, 0x1bca0, 0x1d173, 0xe0000,
    0xe0001, 0xe007f, 0xe0100, 0xe01ef, 0xe0fff,
  ]) {
    const unseen = String.fromCodePoint(code);
    const halves = `${ID.slice(0, 10)}${unseen}${ID.slice(10)}`;
    for (const name of [`Bob ${halves}`, `Bob ${each(ID, unseen)}`]) {
      assert.equal(recoveryLabel(name), "Bob", code.toString(16));
    }
    assert.equal(recoveryLabel(unseen), null, code.toString(16));
  }
});

test("a row: a name with nothing to read is none, and its username still stands", () => {
  const labels = (name: string | null, username: string | null) =>
    recoveryLabels({ name, username });
  assert.deepEqual(labels("Mara", "mara#0001"), {
    name: "Mara",
    username: "mara#0001",
  });
  for (const name of [null, "", "\u200b\u2060", "\u202e", "You"]) {
    assert.deepEqual(labels(name, "mara#0001"), {
      name: null,
      username: "mara#0001",
    });
  }
  // The row writes the "@"; a username is filtered like a name.
  assert.equal(labels("Olga", "@olga").username, "olga");
  assert.equal(labels("Mara", "\u2069mara\u200f").username, "mara");
  for (const sent of [ID, DEVICE, `) (${ID}`]) {
    assert.equal(labels("Mara", `mara ${sent}`).username, "mara", sent);
  }
  for (const nothing of [null, "", "\u200b", "@", "@ @"]) {
    assert.equal(labels("Mara", nothing).username, null);
  }
});

/** The marks for rows of [name, username]. */
const marks = (...rows: [string | null, string | null][]) => {
  const shared = recoverySharedLabels(
    rows.map(([name, username], i) => ({ userId: `U${i}`, name, username })),
  );
  return rows.map((_, i) => shared.get(`U${i}`) ?? "");
};

test("a name two rows share is marked on each of them", () => {
  const names = (...all: (string | null)[]) =>
    marks(...all.map((n): [string | null, null] => [n, null]));
  assert.deepEqual(names("Ann", "Bob", "Cat"), ["", "", ""]);
  assert.deepEqual(names("Sam Lee", "Mara", "sam  LEE", "SAM LEE\u200b"), [
    "name",
    "",
    "name",
    "name",
  ]);
  // One name however its accents are written, or left out
  assert.deepEqual(names("Zo\u00eb", "ZOE\u0308", "Zoe"), [
    "name",
    "name",
    "name",
  ]);
  assert.deepEqual(names("\u03a3\u0391\u03a3", "\u03c3\u03b1\u03c3"), [
    "name",
    "name",
  ]);
  // Compared as shown: what the filter takes away tells nobody apart
  assert.deepEqual(names("Bob", `Bob ${ID}`, "Bob\u200f"), [
    "name",
    "name",
    "name",
  ]);
  // Another letter that only looks the same is another letter
  assert.deepEqual(names("Bob", "B\u043eb"), ["", ""]);
  // "Unknown user" is not a name
  assert.deepEqual(names(null, null, "", "\u200b", "You"), [
    "",
    "",
    "",
    "",
    "",
  ]);
});

test("a username two rows share is marked, alone or with the name", () => {
  assert.deepEqual(
    marks(["Olga", "twin"], ["Mara", "TWIN\u200b"], ["Nina", "nina#0003"]),
    ["username", "username", ""],
  );
  assert.deepEqual(marks(["Kim", "twin"], ["kim", "@Twin"]), ["both", "both"]);
  // Each row says what is true of it: here the third has a name of its own
  assert.deepEqual(marks(["Kim", "twin"], ["Kim", "kim#1"], ["Lee", "twin"]), [
    "both",
    "name",
    "username",
  ]);
  // A name is not compared with a username, and nothing is not a username
  assert.deepEqual(marks(["kim", null], ["Lee", "kim"], ["Max", null]), [
    "",
    "",
    "",
  ]);
});
