// Specs for the large file notice - run with Node's built-in runner:
//   node --conditions=browser --test components/common/lib/attachmentRetention.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { UserPerks } from "stoat.js";

import { KEPT_FILE_SIZE, largeFilesKeptFor } from "./attachmentRetention.ts";

const plain = { hasPerk: () => false };
const perk = { hasPerk: (perk: UserPerks) => perk === UserPerks.UploadPerk };

test("files up to 20 MB are kept, a larger one is not", () => {
  assert.equal(largeFilesKeptFor([], plain, "s"), undefined);
  assert.equal(largeFilesKeptFor([KEPT_FILE_SIZE], plain, "s"), undefined);
  assert.equal(largeFilesKeptFor([5, KEPT_FILE_SIZE + 1], plain, "s"), 1);
});

test("the upload perk keeps them for a week", () => {
  assert.equal(largeFilesKeptFor([KEPT_FILE_SIZE + 1], perk, "s"), 7);
});

test("a DM has no server and is not exempt, Sloga Official is", () => {
  const large = [KEPT_FILE_SIZE + 1];
  assert.equal(largeFilesKeptFor(large, plain, undefined), 1);
  assert.equal(
    largeFilesKeptFor(large, plain, "01KX3JTSZETQ5MQDGEJ3PVAZGJ"),
    undefined,
  );
});

test("the composer says it only for files sent without encryption", () => {
  const composer = readFileSync(
    new URL(
      "../../../src/interface/channels/text/Composition.tsx",
      import.meta.url,
    ),
    "utf8",
  );
  const start = composer.indexOf("function filesGoPlain()");
  const body = composer.slice(start, composer.indexOf("\n  }\n", start));
  assert.notEqual(start, -1);
  assert.match(
    body,
    /if \(protectedChannel\(\) \|\| !encryptedOnlyAllows\("upload"\)\)/,
  );
  assert.match(body, /mode === undefined && !e2eeModeUnloaded\(\)/);
  assert.match(composer, /if \(!filesGoPlain\(\)\) return undefined;/);
  assert.match(composer, /notice=\{largeFileNotice\(\)\}/);
});
