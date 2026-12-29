// Spec for the review screen of an owner recovery, run with Node's built-in
// runner from packages/client:
//   node --conditions=browser --test components/modal/modals/protectedRecoveryReview.scan.test.ts
//
// ProtectedRecoveryReview.tsx imports Solid and the UI kit, so Node cannot
// load it. Its rules sit in one marked region without imports, which this
// spec cuts out and runs; the wiring is checked by scanning the rest with
// comments removed.
//
//  V1  everyone starts checked but the people the server says it removed;
//      this user is checked whatever the server says and can't be unchecked;
//  V2  the answer is exactly the checked people, in the list's order, always
//      with this user;
//  V3  every person is on the screen exactly once, whatever the device holds;
//  V4  a person without a name reads "Unknown user", never nothing; every row
//      shows name, username and the full id, and a name or username two rows
//      share is marked on each of them. What is shown and marked is worked
//      out in protectedRecoveryLabels.ts, which has a spec of its own;
//  V5  the run gets exactly one answer however the screen goes away, and
//      only the confirm button answers with people;
//  V6  an unknown signing device is an alert, on that condition alone;
//  V7  the screen signs, sends and fetches nothing;
//  V8  copy through protectedCopy only; string-tag styled only;
//  V9  people the server's list no longer has are a group of their own after
//      everyone who can be kept, with nothing to press, never in the answer,
//      and the total counts them;
//  V10 a device limit that goes down is shown with what it is lower than,
//      and then nothing says that everyone keeps access.
//
// `PROTECTED_RECOVERY_REVIEW_FILE` points at another copy (a known-bad
// control); it must fail.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type {
  RecoveryLowerThan,
  RecoveryPerson,
} from "../../client/protectedTextTypes.ts";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(
  process.env.PROTECTED_RECOVERY_REVIEW_FILE ||
    join(here, "ProtectedRecoveryReview.tsx"),
  "utf8",
);
const BEGIN = "// protected-pure:begin";
const END = "// protected-pure:end";

interface Section {
  kind: "added" | "known" | "all";
  people: readonly RecoveryPerson[];
}
interface Rules {
  recoveryInitialKept(p: readonly RecoveryPerson[]): ReadonlySet<string>;
  recoveryToggled(
    p: readonly RecoveryPerson[],
    kept: ReadonlySet<string>,
    id: string,
  ): ReadonlySet<string>;
  recoveryKeptList(
    p: readonly RecoveryPerson[],
    kept: ReadonlySet<string>,
  ): string[];
  recoverySections(p: readonly RecoveryPerson[], holds: boolean): Section[];
  recoveryLowerThan(review: {
    device_cap: number;
    held_device_cap?: number;
    served_device_cap?: number;
  }): RecoveryLowerThan | null;
}

async function loadRules(): Promise<Rules> {
  const from = source.indexOf(BEGIN);
  const to = source.indexOf(END);
  assert.ok(from !== -1 && to > from, "protected-pure region missing");
  const region = source.slice(from, to);
  assert.ok(!/^\s*import\s/m.test(region), "the region must not import");
  const out = join(
    mkdtempSync(join(tmpdir(), "recovery-review-")),
    "review.mjs",
  );
  writeFileSync(out, stripTypeScriptTypes(region, { mode: "strip" }));
  return (await import(pathToFileURL(out).href)) as Rules;
}
const rules = await loadRules();

/** Drop block, JSX-block and whole-line comments so prose never counts. */
const CODE = source
  .slice(0, source.indexOf(BEGIN))
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "");
const count = (needle: string) => CODE.split(needle).length - 1;

const person = (
  userId: string,
  over: Partial<RecoveryPerson> = {},
): RecoveryPerson => ({
  userId,
  name: userId.toLowerCase(),
  username: `${userId.toLowerCase()}#0001`,
  self: false,
  added: false,
  released: false,
  ...over,
});
const PEOPLE = [
  person("ME", { self: true, released: true, added: true }),
  person("A"),
  person("B", { added: true }),
  person("C", { released: true }),
  person("D", { released: true, added: true }),
];

test("V1 who starts checked, and that this user can't be unchecked", () => {
  const kept = rules.recoveryInitialKept(PEOPLE);
  assert.deepEqual([...kept].sort(), ["A", "B", "ME"]);
  assert.equal(rules.recoveryToggled(PEOPLE, kept, "ME"), kept);
  assert.equal(rules.recoveryToggled(PEOPLE, kept, "NOBODY"), kept);
  const without = rules.recoveryToggled(PEOPLE, kept, "A");
  assert.deepEqual([...without].sort(), ["B", "ME"]);
  assert.ok(kept.has("A"), "the old set is not changed in place");
  assert.deepEqual(
    [...rules.recoveryToggled(PEOPLE, without, "A")].sort(),
    [...kept].sort(),
  );
  // A person the server removed can be checked again: the owner decides.
  assert.ok(rules.recoveryToggled(PEOPLE, kept, "C").has("C"));
});

test("V2 the answer: the checked people in the list's order, always this user", () => {
  assert.deepEqual(rules.recoveryKeptList(PEOPLE, new Set(["B", "A"])), [
    "ME",
    "A",
    "B",
  ]);
  assert.deepEqual(rules.recoveryKeptList(PEOPLE, new Set()), ["ME"]);
  // An id that is not on the list can't get into the answer.
  assert.deepEqual(rules.recoveryKeptList(PEOPLE, new Set(["X"])), ["ME"]);
});

test("V3 every person is on the screen exactly once", () => {
  for (const holds of [true, false]) {
    for (const people of [PEOPLE, PEOPLE.slice(0, 2), [PEOPLE[0]], []]) {
      const sections = rules.recoverySections(people, holds);
      const shown = sections.flatMap((s) => s.people.map((p) => p.userId));
      assert.deepEqual([...shown].sort(), people.map((p) => p.userId).sort());
    }
  }
  assert.deepEqual(
    rules
      .recoverySections(PEOPLE, true)
      .map((s) => [s.kind, s.people.map((p) => p.userId)]),
    [
      ["added", ["ME", "B", "D"]],
      ["known", ["A", "C"]],
    ],
  );
  // Nobody stands under a heading that is not true of them, this user
  // included, and no heading stands over nobody.
  const me = (added: boolean) => person("ME", { self: true, added });
  for (const people of [
    PEOPLE,
    [me(true), person("A")],
    [me(false), person("B", { added: true })],
    [me(true), person("B", { added: true })],
    [me(true)],
  ]) {
    for (const s of rules.recoverySections(people, true)) {
      assert.ok(s.people.length > 0, s.kind);
      if (s.kind === "all") {
        assert.ok(!people.some((p) => p.added));
      } else {
        for (const p of s.people) {
          assert.equal(p.added, s.kind === "added", p.userId);
        }
      }
    }
  }
  // Without a list of its own the device can tell nobody apart, so it must
  // not claim that anyone was added or was there before.
  assert.deepEqual(
    rules.recoverySections(PEOPLE, false).map((s) => s.kind),
    ["all"],
  );
  assert.match(
    CODE,
    /recoverySections\(people, review\.held_version !== undefined\)/,
  );
});

test("V4 a row: the name with the username under it, the id, and what it shares", () => {
  // One place writes the lines, and every row uses it. The username has a
  // direction of its own, so the "@" stays before it.
  assert.match(
    CODE,
    /const names = recoveryLabels\(person\);\s*return \(\s*<>\s*<PersonName dir="auto">\s*\{names\.name \?\? recoveryReviewCopy\.unknownUser\(\)\}\s*<\/PersonName>\s*<Show when=\{names\.username\}>\s*\{\(username\) => \(\s*<PersonNote>\s*@<bdi>\{username\(\)\}<\/bdi>\s*<\/PersonNote>\s*\)\}\s*<\/Show>\s*<PersonId>\{person\.userId\}<\/PersonId>/,
  );
  assert.equal(count("<PersonId>{person.userId}</PersonId>"), 1);
  assert.equal(count("{lines(person)}"), 2);
  assert.match(
    CODE,
    /<Show when=\{person\.released\}>\s*<PersonNote>\s*\{recoveryReviewCopy\.released\(\)\}/,
  );
  // Compared over every group.
  assert.match(
    CODE,
    /const shared = recoverySharedLabels\(\[\.\.\.people, \.\.\.missing\]\);/,
  );
  assert.match(
    CODE,
    /<Show when=\{shared\.get\(person\.userId\)\}>\s*\{\(same\) => \(\s*<PersonNote data-same=\{same\(\)\}>\s*\{recoveryReviewCopy\.same\(same\(\)\)\}\s*<\/PersonNote>/,
  );
  assert.match(
    CODE,
    /<Text>\{recoveryReviewCopy\.namesNote\(\)\}<\/Text>\s*<Rows>/,
  );
});

test("V4 no label reaches the screen as it was sent, and nobody unknown has a picture", () => {
  assert.doesNotMatch(CODE, /(?:person|p)\.(?:name|username)\b/);
  assert.match(
    CODE,
    /const \{ name, username \} = recoveryLabels\(person\);\s*return \(\s*<Avatar\s+src=\{\(name \?\? username\) \? avatarOf\(person\.userId\) : undefined\}\s+fallback=\{name \?\? recoveryReviewCopy\.unknownUser\(\)\}/,
  );
  assert.equal(count("avatarOf(person.userId)"), 1);
  // The signing device's name is a label as well.
  assert.match(CODE, /const signerName = recoveryDeviceLabel\(/);
});

test("V5 one answer, and only the confirm button answers with people", () => {
  assert.match(
    CODE,
    /let answered = false;\s*function answer\(ids: readonly string\[\] \| null\) \{\s*if \(answered\) return;\s*answered = true;\s*answerRun\(ids\);\s*\}/,
  );
  assert.equal(count("answerRun("), 1);
  assert.match(
    CODE,
    /createEffect\(\(\) => \{\s*if \(!props\.show\) answer\(null\);\s*\}\);/,
  );
  assert.match(CODE, /onCleanup\(\(\) => answer\(null\)\);/);
  assert.match(
    CODE,
    /text: recoveryReviewCopy\.cancel\(\),\s*onClick: \(\) => answer\(null\),/,
  );
  assert.match(
    CODE,
    /text: recoveryReviewCopy\.confirm\(\),\s*onClick: \(\) => answer\(recoveryKeptList\(people, kept\(\)\)\),/,
  );
  // Three nulls (hidden, gone, canceled) and the one list.
  assert.equal(CODE.match(/(?<!function )\banswer\(/g)?.length, 4);
  assert.equal(count("answer(null)"), 3);
});

test("V6 an unknown signing device is an alert, on that condition alone", () => {
  assert.match(
    CODE,
    /<Show when=\{!review\.signer_known\}>\s*<Warning role="alert" data-unknown-signer>\s*\{recoveryReviewCopy\.unknownSigner\(signerName\)\}\s*<\/Warning>\s*<\/Show>/,
  );
  assert.match(
    CODE,
    /<Show when=\{restarted\}>\s*<Info role="status">\{recoveryReviewCopy\.restarted\(\)\}<\/Info>/,
  );
});

test("V7 the screen signs, sends and fetches nothing", () => {
  for (const banned of [
    "e2ee",
    "protectedUiOf",
    "recoverChannel",
    "textApi",
    "fetch(",
    ".api.",
    "invoke",
    "setTimeout",
  ]) {
    assert.ok(!CODE.includes(banned), `the screen must not use ${banned}`);
  }
});

test("V8 copy through protectedCopy, string-tag styled, a native checkbox row", () => {
  assert.ok(!/lingui/.test(source), "no string of its own");
  assert.match(
    CODE,
    /<PersonButton\s+type="button"\s+role="checkbox"\s+aria-checked=\{checked\(\)\}\s+aria-disabled=\{person\.self\}/,
  );
  const styledCalls = [...source.matchAll(/\bstyled\(([^,]+),/g)];
  assert.ok(styledCalls.length > 5);
  for (const [, tag] of styledCalls) assert.match(tag, /^"[a-z]+"$/);
});

test("V9 people the server's list no longer has: their own group, nothing to press, counted", () => {
  const rows = CODE.slice(CODE.indexOf("<Rows>"), CODE.indexOf("</Rows>"));
  const at = rows.indexOf("<Show when={missing.length > 0}>");
  assert.ok(at > rows.indexOf("<For each={sections}>"), "after the others");
  const group = rows.slice(at);
  assert.match(
    group,
    /<Heading data-section="missing">\s*\{recoveryReviewCopy\.missing\(\)\}\s*<\/Heading>\s*<GroupNote>\{recoveryReviewCopy\.missingNote\(\)\}<\/GroupNote>\s*<For each=\{missing\}>/,
  );
  assert.match(group, /<MissingRow data-missing>/);
  assert.doesNotMatch(
    group,
    /button|checkbox|check_box|onClick|role=|aria-checked|tabIndex/i,
  );
  assert.match(source, /const MissingRow = styled\("div",/);
  // The answer, who starts checked and the clicks know only the others.
  for (const call of ["recoveryInitialKept(", "recoverySections(people,"]) {
    assert.equal(count(call), 1, call);
  }
  assert.equal(count("recoveryKeptList(people, kept())"), 1);
  assert.equal(count("recoveryToggled(people, kept(), person.userId)"), 1);
  // While somebody is missing the only total is the one that counts them.
  assert.match(
    CODE,
    /\{missing\.length > 0\s*\? recoveryReviewCopy\.notStaying\(losing\(\), missing\.length\)\s*: losing\(\) > 0\s*\? recoveryReviewCopy\.losing\(losing\(\)\)\s*: lowerThan !== null\s*\? recoveryReviewCopy\.nobodyRemoved\(\)\s*: recoveryReviewCopy\.everyoneStays\(\)\}/,
  );
  assert.equal(count("recoveryReviewCopy.everyoneStays()"), 1);
  assert.equal(count("recoveryReviewCopy.losing("), 1);
});

test("V10 a lower device limit is shown with what it is lower than, and nobody is told that everyone keeps access", () => {
  const than = (next: number, served: number, held?: number) =>
    rules.recoveryLowerThan({
      device_cap: next,
      served_device_cap: served,
      held_device_cap: held,
    });
  // Lower than the held list alone, than the server's alone, than both.
  assert.deepEqual(than(2, 2, 5), { held: 5, served: null });
  assert.deepEqual(than(2, 5, 2), { held: null, served: 5 });
  assert.deepEqual(than(2, 3, 5), { held: 5, served: 3 });
  assert.deepEqual(than(2, 5, 5), { held: 5, served: null });
  // A device without a list has only the server's to compare with.
  assert.deepEqual(than(2, 5), { held: null, served: 5 });
  // 0 is no limit: from none to one is a fall, from one to none is not.
  assert.deepEqual(than(3, 3, 0), { held: 0, served: null });
  assert.deepEqual(than(3, 0, 3), { held: null, served: 0 });
  assert.deepEqual(than(3, 0, 0), { held: 0, served: null });
  assert.deepEqual(than(3, 0, 5), { held: 5, served: 0 });
  for (const [next, served, held] of [
    [2, 2, 2],
    [0, 0, 0],
    [0, 5, 5],
    [2, 2],
    [0, 0],
  ]) {
    assert.equal(than(next, served, held), null);
  }
  assert.match(CODE, /const lowerThan = recoveryLowerThan\(review\);/);
  // Whoever is unchecked or missing, the limit is said.
  assert.match(
    CODE,
    /<Show when=\{lowerThan\}>\s*\{\(than\) => \(\s*<Text data-lower-limit>\s*\{recoveryReviewCopy\.lowerLimit\(review\.device_cap, than\(\)\)\}\s*<\/Text>\s*\)\}\s*<\/Show>/,
  );
});

test("an id is never cut, and leaves no single letter on a line of its own", () => {
  // Control: drop `textWrap: "balance"`, or cut it with an ellipsis
  const at = source.indexOf('const PersonId = styled("span", {');
  assert.ok(at >= 0);
  const style = source.slice(at, source.indexOf("});", at));
  assert.match(style, /letterSpacing: "normal"/);
  assert.match(style, /textWrap: "balance"/);
  assert.match(style, /overflowWrap: "anywhere"/);
  assert.doesNotMatch(style, /ellipsis|overflow: "hidden"|nowrap/);
});
