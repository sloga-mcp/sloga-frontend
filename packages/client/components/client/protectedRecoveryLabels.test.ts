// Spec for the names and usernames of the recovery review screen, run with
// Node's built-in runner from packages/client:
//   node --conditions=browser --test components/client/protectedRecoveryLabels.test.ts
//
// The table holds the examples of the native tests for the pages that follow
// the screen (`growth_names_*` in shell.rs, `recover_labels_*`,
// `recover_lines_*` and `recover_people_*` in shell/text.rs): the same label
// has to come out here and there.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  EAST_ASIAN,
  SCRIPTS,
  STYLED_LETTERS,
  WIDE_LETTERS,
  labelColumns,
  recoveryDeviceLabel,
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

// The same names as in the native spec for these marks.
// Control: leave `others` out, compare with the own username too, keep the
// number after "#", look for a short username anywhere, or stop at the first
// place it stands.
test("a name with another person's username in it is marked, and only that one", () => {
  const mark = (name: string, username: string) =>
    marks([name, "mallory#6666"], ["Tom", username]);
  for (const [name, username] of [
    ["Mara @mara", "mara#0001"],
    ["mara#0001", "mara#0001"],
    ["The real M\u00c1RA!", "mara"],
    ["Al, really", "al#0001"],
    ["ann_backup", "ann"],
    ["Team m.k", "m.k"],
    // Six characters count anywhere
    ["Rosemarian", "marian"],
    // A later place, and one that overlaps
    ["Joanna or Ann", "ann"],
    ["xa.a.a", "a.a"],
    // Also in the part that is cut off
    [`${HAN.repeat(26)} mara`, "mara"],
  ]) {
    assert.deepEqual(mark(name, username), ["borrowed", ""], name);
  }
  for (const [name, username] of [
    ["Mallory", "mara#0001"],
    ["Alice", "al#0001"],
    ["Joanna", "ann"],
    ["Jordan", "dan"],
    ["Tamara", "mara"],
    ["Rosemarie", "marie"],
    ["Tom.kay", "m.k"],
    ["Mara1", "mara"],
    // Five characters, though ten units, beside a letter of two units
    ["\u{20000}".repeat(7), "\u{20000}".repeat(5)],
    ["\u{20000}mara", "mara"],
    ["mara\u{20000}", "mara"],
    ["Mara", "#0001"],
    ["Mara", ACCENT],
  ]) {
    assert.deepEqual(mark(name, username), ["", ""], name);
  }
  // The same name says more, and one mark is enough
  assert.deepEqual(marks(["Mara", "mallory#6666"], ["Mara", "mara#0001"]), [
    "name",
    "name",
  ]);
  // It says more than the same username
  assert.deepEqual(marks(["The real Mara", "mara"], ["Tom", "mara"]), [
    "borrowed",
    "username",
  ]);
  assert.deepEqual(marks([null, "mallory"], ["Tom", "mara"]), ["", ""]);
});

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
  // A name that is somebody's username is not the same name, and nothing is
  // not a username
  assert.deepEqual(marks(["kim", null], ["Lee", "kim"], ["Max", null]), [
    "borrowed",
    "",
    "",
  ]);
});

// Control: take one character out of `COLON` or `GAP`.
test("a colon and a character that only leaves a gap count as a space", () => {
  for (const gap of "\u070f\u2800\ufffc\u{13441}\u{13442}\u{1d159}\u3164\u2003\u3000\u1680") {
    const code = gap.codePointAt(0)!.toString(16);
    assert.equal(recoveryLabel(gap.repeat(30)), null, code);
  }
  assert.equal(recoveryLabel("Bob\u2800\u2800\u{1d159}Lee"), "Bob Lee");
  for (const colon of ":\u02d0\u02f8\u0589\u05c3\u0703\u0704\u205a\u2236\ua789\ufe13\ufe30\ufe55\uff1a") {
    assert.equal(
      recoveryLabel(`In this channel${colon} x`),
      "In this channel x",
      colon.codePointAt(0)!.toString(16),
    );
  }
});

// Control: compare only the whole word "you", or drop the look-alikes, the
// small capitals or the styled letters.
test('a name whose letters read "you" is no name', () => {
  for (const you of [
    ..."you, You ,Y\u00f3u,y.o.u,YOU!,Yo\u0308u,Y o u,you 2".split(","),
    // Cyrillic, then Greek letters
    "Y\u043eu",
    "\u0423\u043eu",
    "\u04afou",
    "Y\u03bfu",
    "\u03a5\u03bf\u03c5",
    "\u03d2ou",
    // Small capitals; full width, mathematical, circled
    "\u028f\u1d0f\u1d1c",
    "\uff39\uff4f\uff55",
    "\u{1d418}\u{1d428}\u{1d42e}",
    "\u24ce\u24de\u24e4",
    // Three styled letters, whatever they say
    "\uff22\uff4f\uff42",
  ]) {
    assert.equal(recoveryLabel(you), null, JSON.stringify(you));
    assert.equal(
      recoveryLabels({ name: "Mara", username: you }).username,
      null,
    );
  }
  for (const name of [
    "Yousef",
    "Not you",
    "Bob",
    "Yan",
    "\u041e\u043b\u044f",
    "\uff34om",
    "\u{1d418}\u{1d428}\u{1d42e}\u{1d42b}",
  ]) {
    assert.equal(recoveryLabel(name), name);
  }
});

const HAN = "\u6f22";

// Control: return the label uncut, or count every character as one column.
test("a label is cut by how wide it is drawn", () => {
  for (const [text, columns] of [
    ["x\u0301\u200b", 1],
    ["\u05d0\u0627\u0416\u2026", 4],
    [HAN, 2],
    ["\u{1f600}", 2],
    ["\u0bb9\u2031", 8],
    ["\ufdfd\u{12000}\u2e3b", 24],
  ] as [string, number][]) {
    assert.equal(labelColumns(text), columns, JSON.stringify(text));
  }
  assert.equal(recoveryLabel("x".repeat(48)), "x".repeat(48));
  assert.equal(recoveryLabel(HAN.repeat(24)), HAN.repeat(24));
  assert.equal(recoveryLabel(HAN.repeat(25)), `${HAN.repeat(23)}…`);
  // No space before the ellipsis
  assert.equal(
    recoveryLabel(`${HAN.repeat(23)} ${HAN.repeat(3)}`),
    `${HAN.repeat(23)}…`,
  );
  assert.equal(
    recoveryLabels({ name: "Mara", username: `@${HAN.repeat(48)}` }).username,
    `${HAN.repeat(23)}…`,
  );
});

// Control: compare only the whole labels, or only the cut ones.
test("labels that differ only in what is cut off are marked", () => {
  const start = HAN.repeat(30);
  assert.deepEqual(
    marks([`${start}\u5b57`, null], [`${start}\u5c0f`, null], ["Bob", null]),
    ["name", "name", ""],
  );
  assert.deepEqual(marks(["Ann", `${start}a`], ["Bob", `${start}b`]), [
    "username",
    "username",
  ]);
  // The Kelvin sign is a wide "k": cut elsewhere, and still the same name
  assert.deepEqual(marks(["\u212a".repeat(30), null], ["k".repeat(30), null]), [
    "name",
    "name",
  ]);
});

// Control: take out the words, the styled letters, the plain ones, the check
// of the scripts or the cut, or give U+02BC the Latin script.
test("a device name that could mislead is none, and a long one is cut", () => {
  for (const name of [
    "L\u0430ptop",
    "Ph\u03bfne",
    "Work l\u0430ptop",
    "\uff30\uff48\uff4f\uff4e\uff45",
    "\u{1d40f}\u{1d421}\u{1d428}\u{1d427}\u{1d41e}",
    "\u24c5hone",
    "th\u0131s dev\u0131ce",
    "\u1d1b\u029c\u026a\ua731 \u1d05\u1d07\u1d20\u026a\u1d04\u1d07",
    "Ver\u0131f\u0131ed",
    "This device",
    "Laptop (compared)",
    "re-moved",
    "",
    null,
  ]) {
    assert.equal(recoveryDeviceLabel(name), null, JSON.stringify(name));
  }
  for (const name of [
    "Work laptop 2",
    "T\u00e9l\u00e9phone",
    "Komp\u02bcyuter",
    "\u041a\u043e\u043c\u043f\u02bc\u044e\u0442\u0435\u0440",
    "K\u0131z\u0131n iPhone",
    "\u041c\u043e\u0439 iPhone",
    "iPhone-\u0418\u0432\u0430\u043d",
    "\u5c0f\u660e\u7684iPhone",
    "\u0e42\u0e17\u0e23\u0e28\u0e31\u0e1e",
    "PC\u30d1\u30bd\u30b3\u30f3",
  ]) {
    assert.equal(recoveryDeviceLabel(name), name);
  }
  assert.equal(recoveryDeviceLabel(HAN.repeat(48)), `${HAN.repeat(11)}…`);
  assert.equal(recoveryDeviceLabel("x".repeat(24)), "x".repeat(24));
  assert.equal(recoveryDeviceLabel("x".repeat(25)), `${"x".repeat(23)}…`);
});

// The tables are copies of the ones in shell/text_server.rs (WIDE_LETTERS)
// and shell/text.rs (the others). A change there changes these hashes: the
// SHA-256 of the numbers, in decimal, with commas.
// Control: change one number of any table.
test("the tables are the ones of the native pages", () => {
  const hash = (table: readonly number[]) =>
    createHash("sha256").update(table.join(",")).digest("hex").slice(0, 16);
  assert.deepEqual(
    [WIDE_LETTERS, SCRIPTS, EAST_ASIAN, STYLED_LETTERS].map((t) => [
      t.length,
      hash(t),
    ]),
    [
      [92, "60c35aee7f3fbfca"],
      [120, "4023a871be8a5232"],
      [16, "c67471f88a1bde41"],
      [10, "b2538a61731ebc80"],
    ],
  );
});
