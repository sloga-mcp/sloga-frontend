import assert from "node:assert/strict";
import { test } from "node:test";

import { everyoneSuggestions } from "./everyoneSuggestions.ts";

test("nothing is offered without the permission", () => {
  assert.deepEqual(everyoneSuggestions(false), []);
  assert.deepEqual(everyoneSuggestions(undefined), []);
});

test("both are offered as plain text, below the people that match", () => {
  const rows = everyoneSuggestions(true);
  assert.deepEqual(
    rows.map((row) => row.apply),
    ["@everyone ", "@online "],
  );
  // A loose match of a name costs it up to about 1,100 points
  for (const row of rows) assert.ok((row.boost ?? 0) <= -5000);
});
