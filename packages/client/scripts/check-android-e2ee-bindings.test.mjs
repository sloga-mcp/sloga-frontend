/**
 * check-android-e2ee-bindings.mjs, run as the release sweep runs it: a child
 * process whose exit status is the verdict.
 *
 *   node --test scripts/check-android-e2ee-bindings.test.mjs
 *   UNIFFI_BINDGEN=<path> node --test scripts/check-android-e2ee-bindings.test.mjs
 *
 * The second form also runs the real uniffi-bindgen on this tree's committed
 * libraries, and shows that a .kt with one checksum constant changed is
 * refused. Without a bindgen those tests are skipped, and the rest use a
 * script in its place that prints a fixed .kt, but only for a library whose
 * interface entries it could have read.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  abiFolderFailures,
  bindgenInput,
  firstDifference,
} from "./check-android-e2ee-bindings.mjs";
import {
  ABIS,
  JNI_LIBS_REL,
  KT_REL,
  LIB_FILE,
  PROVENANCE_REL,
} from "./check-android-e2ee-libs.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, "check-android-e2ee-bindings.mjs");
const CLIENT = dirname(here);
const work = mkdtempSync(join(tmpdir(), "e2ee-bindings-test-"));
after(() => rmSync(work, { recursive: true, force: true }));

const library = (abi) =>
  readFileSync(join(CLIENT, JNI_LIBS_REL, abi, LIB_FILE));
const GOOD_KT = readFileSync(join(CLIENT, KT_REL), "utf8");
const UNIFFI = /^uniffi: (\S+)$/m.exec(
  readFileSync(join(CLIENT, PROVENANCE_REL), "utf8"),
)[1];

/** One checksum constant changed by one, the smallest possible bad .kt. */
function oneChecksumChanged(kt) {
  const re =
    /(lib\.uniffi_acutest_e2ee_checksum_\w+\(\) != )(\d+)(\.toShort\(\))/;
  const bad = kt.replace(re, (_, a, n, b) => `${a}${Number(n) ^ 1}${b}`);
  assert.notEqual(bad, kt);
  return bad;
}

let files = 0;
function write(content, { executable = false } = {}) {
  const path = join(work, `file-${files++}`);
  writeFileSync(path, content);
  if (executable) chmodSync(path, 0o755);
  return path;
}

/**
 * A script in bindgen's place: prints `version`, and for `generate` writes
 * `kt` when the library it was given has a section typed SHT_SYMTAB.
 */
function fakeBindgen({ kt = GOOD_KT, version = UNIFFI, status = 0 } = {}) {
  const source = write(kt ?? "");
  return write(
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  console.log("uniffi-bindgen ${version}");
  process.exit(0);
}
const b = fs.readFileSync(argv[argv.indexOf("--library") + 1]);
const is64 = b[4] === 2;
const shoff = is64 ? Number(b.readBigUInt64LE(40)) : b.readUInt32LE(32);
const size = b.readUInt16LE(is64 ? 58 : 46);
const n = b.readUInt16LE(is64 ? 60 : 48);
let found = false;
for (let i = 0; i < n; i++) found ||= b.readUInt32LE(shoff + i * size + 4) === 2;
if (found && ${kt !== null}) {
  const out = path.join(argv[argv.indexOf("--out-dir") + 1], "uniffi/acutest_e2ee/acutest_e2ee.kt");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.copyFileSync(${JSON.stringify(source)}, out);
}
process.exit(${status});
`,
    { executable: true },
  );
}

function run(args, env = {}) {
  const { UNIFFI_BINDGEN: _, ...rest } = process.env;
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...rest, ...env },
  });
}

describe("the copy bindgen reads", () => {
  for (const abi of Object.keys(ABIS)) {
    test(`${abi}: only the type of one section header changes`, () => {
      const original = library(abi);
      const copy = bindgenInput(original);
      assert.equal(copy.length, original.length);
      const changed = [];
      for (let i = 0; i < copy.length; i++) {
        if (copy[i] !== original[i]) changed.push([original[i], copy[i]]);
      }
      assert.deepEqual(changed, [[11, 2]]);
    });
  }

  test("a library that still has a .symtab is refused", () => {
    assert.throws(
      () => bindgenInput(bindgenInput(library("x86_64"))),
      /expected one \.dynsym section|still has a \.symtab/,
    );
  });

  test("a file that is not a library is refused", () => {
    assert.throws(() => bindgenInput(Buffer.alloc(100)), /not an ELF file/);
  });
});

describe("firstDifference", () => {
  test("null only for the same text", () => {
    assert.equal(firstDifference("a\nb\n", "a\nb\n"), null);
    assert.match(firstDifference("a\nb\n", "a\nc\n"), /^line 2: /);
    assert.match(firstDifference("a\nb", "a\nb\n"), /^line 3: .*nothing/);
    assert.match(firstDifference("a\nb\nc", "a\nb"), /^line 3: /);
  });
});

describe("the gate, with a script in bindgen's place", () => {
  test("the committed .kt passes when the libraries generate it", () => {
    const r = run(["--bindgen", fakeBindgen()]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stdout.match(/generates exactly this \.kt/g).length, 3);
  });

  test("one checksum constant changed is refused, for every library", () => {
    const kt = write(oneChecksumChanged(GOOD_KT));
    const r = run(["--bindgen", fakeBindgen(), "--kt", kt]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(
      r.stderr.match(/line \d+: the \.kt has .*_checksum_/g).length,
      3,
    );
  });

  test("a library whose interface changed is refused", () => {
    const r = run([
      "--bindgen",
      fakeBindgen({ kt: oneChecksumChanged(GOOD_KT) }),
    ]);
    assert.equal(r.status, 1);
  });

  for (const [name, options, message] of [
    [
      "another bindgen version",
      { version: "0.29.4" },
      /PROVENANCE says uniffi/,
    ],
    ["a bindgen that fails", { status: 3 }, /bindgen exited 3/],
    ["a bindgen that writes nothing", { kt: null }, /bindgen wrote no/],
  ]) {
    test(`${name} is refused`, () => {
      const r = run(["--bindgen", fakeBindgen(options)]);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, message);
    });
  }

  test("a missing library, .kt or bindgen is refused", () => {
    const empty = join(work, "empty");
    mkdirSync(empty, { recursive: true });
    const bindgen = fakeBindgen();
    assert.equal(run(["--bindgen", bindgen, "--libs", empty]).status, 1);
    assert.equal(
      run(["--bindgen", bindgen, "--kt", join(empty, "x")]).status,
      1,
    );
    assert.equal(run(["--bindgen", join(empty, "none")]).status, 1);
  });

  test("a folder of libraries with one ABI more or one less is refused", () => {
    const bindgen = fakeBindgen();
    const libs = join(work, "abis");
    cpSync(join(CLIENT, JNI_LIBS_REL), libs, { recursive: true });
    const gate = () => run(["--bindgen", bindgen, "--libs", libs]);
    assert.deepEqual(abiFolderFailures(libs), []);
    assert.equal(gate().status, 0, "the committed folders, copied");

    // An emulator build with a library of its own, which no check here reads.
    cpSync(join(libs, "x86_64"), join(libs, "x86"), { recursive: true });
    const more = gate();
    assert.equal(more.status, 1, more.stdout + more.stderr);
    assert.match(more.stderr, /abis.x86 is not one of /);
    rmSync(join(libs, "x86"), { recursive: true });

    rmSync(join(libs, "x86_64"), { recursive: true });
    const less = gate();
    assert.equal(less.status, 1, less.stdout + less.stderr);
    assert.match(less.stderr, /abis.x86_64 is missing/);
  });

  test("no bindgen named is an error, not a pass", () => {
    assert.equal(run([]).status, 2);
    assert.equal(run(["--bindgen"]).status, 2);
    assert.equal(run(["--nonsense", "x"]).status, 2);
  });
});

const REAL = process.env.UNIFFI_BINDGEN;
describe(
  "the gate, with the real uniffi-bindgen",
  { skip: REAL ? false : "UNIFFI_BINDGEN is not set" },
  () => {
    test("the committed libraries generate the committed .kt", () => {
      const r = run([], { UNIFFI_BINDGEN: REAL });
      assert.equal(r.status, 0, r.stdout + r.stderr);
    });

    test("one checksum constant changed is refused", () => {
      const kt = write(oneChecksumChanged(GOOD_KT));
      const r = run(["--kt", kt], { UNIFFI_BINDGEN: REAL });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /line \d+: the \.kt has .*_checksum_/);
    });
  },
);
