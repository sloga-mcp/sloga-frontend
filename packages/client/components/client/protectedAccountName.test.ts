// Run from packages/client:
//   node --conditions=browser --test components/client/protectedAccountName.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  accountName,
  dialogNames,
  shownLabels,
} from "./protectedAccountName.ts";

const ann = { displayName: "Ann", username: "ann", discriminator: "0042" };

// Control: leave the username out, or send it without its discriminator, and
// this fails.
test("a person is the account's name, the username with its discriminator, and the id", () => {
  assert.deepEqual(accountName("A", ann), {
    userId: "A",
    name: "Ann",
    username: "ann#0042",
  });
  // Without a display name the username stands in for it
  assert.equal(accountName("A", { ...ann, displayName: "" })?.name, "ann");
  // Not unique, so not shown as if it were
  assert.equal(accountName("A", { ...ann, discriminator: "" })?.username, null);
  assert.equal(accountName("A", undefined), null);
  assert.equal(accountName("A", {}), null);
});

test("two people of one name keep their own usernames, written as the window writes them", () => {
  const other = { ...ann, username: "ann.2", discriminator: "0777" };
  assert.deepEqual(shownLabels("Ann", ann), {
    name: "Ann",
    username: "ann#0042",
  });
  assert.deepEqual(shownLabels("Ann", other), {
    name: "Ann",
    username: "ann.2#0777",
  });
  // Nothing in a name can turn the line around or push the username away
  assert.equal(shownLabels("\u202eAnn\u2069\n(x)", ann).name, "Ann x");
  assert.equal(shownLabels("x".repeat(500), ann).name?.length, 48);
  // Not unique without its number, and no name is no name
  const half = { ...ann, discriminator: "" };
  assert.deepEqual(shownLabels("", half), { name: null, username: null });
  assert.deepEqual(shownLabels(undefined, undefined), {
    name: null,
    username: null,
  });
});

test("a dialog gets the same words, and no line for someone the app does not know", () => {
  const users: Record<string, object> = { A: ann, B: { username: "bob" } };
  assert.deepEqual(
    dialogNames(["A", "B", "C"], (id) => users[id]),
    [
      { user_id: "A", name: "Ann", username: "ann#0042" },
      { user_id: "B", name: "bob" },
    ],
  );
});
