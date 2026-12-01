// Specs for the generated translation pack manifest. Run with Node's
// built-in runner:
//   node --conditions=browser --test components/common/lib/deviceTranslation/packManifest.test.ts
//
// The manifest is the only thing that tells the pack store which bytes to
// trust, and it is generated, so nobody reads it line by line. These specs
// hold it to the shape the store and the host rely on: a damaged regeneration
// or a hand edit should fail here rather than as a download that can never
// verify.
import assert from "node:assert/strict";
import { test } from "node:test";

import { PACK_MANIFEST } from "./packManifest.ts";

const PIVOT = "en";
const KINDS = ["lex", "model", "vocab"];
const SHA256 = /^[0-9a-f]{64}$/;

/** Every file in the manifest, with the direction it belongs to. */
function allFiles() {
  return PACK_MANIFEST.packs.flatMap((pack) =>
    pack.directions.flatMap((direction) =>
      direction.files.map((file) => ({ direction, file })),
    ),
  );
}

test("the version and host are the pinned ones", () => {
  assert.equal(PACK_MANIFEST.version, "v1");
  assert.equal(PACK_MANIFEST.baseUrl, "https://app.sloga.gg/translate-models/");
  // File URLs are built by plain concatenation, so the slash is load-bearing.
  assert.ok(PACK_MANIFEST.baseUrl.endsWith("/"));
});

test("there is one pack each for Spanish and Portuguese", () => {
  assert.deepEqual(
    PACK_MANIFEST.packs.map((pack) => pack.lang),
    ["es", "pt"],
  );
});

test("each pack holds the direction into English and the one back", () => {
  for (const pack of PACK_MANIFEST.packs) {
    assert.deepEqual(
      pack.directions.map((direction) => [direction.from, direction.to]),
      [
        [pack.lang, PIVOT],
        [PIVOT, pack.lang],
      ],
      `pack ${pack.lang}`,
    );
  }
});

test("each direction has exactly one file of each kind", () => {
  for (const pack of PACK_MANIFEST.packs) {
    for (const direction of pack.directions) {
      assert.deepEqual(
        direction.files.map((file) => file.kind).sort(),
        KINDS,
        `${direction.from}-${direction.to}`,
      );
    }
  }
});

test("every hash is 64 lowercase hex digits", () => {
  const files = allFiles();
  assert.equal(files.length, 12);
  for (const { file } of files) {
    assert.match(file.sha256, SHA256, file.name);
  }
});

test("every size is a positive whole number of bytes", () => {
  for (const { file } of allFiles()) {
    assert.ok(Number.isSafeInteger(file.bytes), file.name);
    assert.ok(file.bytes > 0, file.name);
  }
});

test("every name is built from its direction, kind and own hash", () => {
  for (const { direction, file } of allFiles()) {
    // Spelled out rather than matched loosely: the name must carry the first
    // 12 digits of this file's hash, not merely 12 digits of some hash.
    assert.equal(
      file.name,
      `${direction.from}${direction.to}.${file.kind}.${file.sha256.slice(0, 12)}.bin`,
    );
    assert.match(file.name, /^[a-z]{4}\.(model|lex|vocab)\.[0-9a-f]{12}\.bin$/);
  }
});

test("no two files share a name", () => {
  const names = allFiles().map(({ file }) => file.name);
  assert.equal(new Set(names).size, names.length);
});

test("no two directions share a model", () => {
  // Two directions pinned to the same model would mean one of them
  // translates the wrong way. Only the model is held to this: the two
  // directions of a language legitimately share one vocabulary file.
  const hashes = allFiles()
    .filter(({ file }) => file.kind === "model")
    .map(({ file }) => file.sha256);
  assert.equal(hashes.length, 4);
  assert.equal(new Set(hashes).size, hashes.length);
});
