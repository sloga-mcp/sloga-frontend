/**
 * Android E2EE bindings gate, for the release sweep: the committed uniffi
 * bindings acutest_e2ee.kt must be exactly what the libraries being packaged
 * generate.
 *
 * uniffi writes one checksum per method into the .kt and compares it with the
 * library when the library loads. A .kt from another build throws on the first
 * E2EE call, so every encrypted feature of the app stops, and neither kotlinc
 * nor check-android-e2ee-libs.mjs (which checks hashes and symbol names) sees
 * it. This gate generates the .kt again from each packaged library and
 * compares the bytes, so a changed checksum, a missing method or a hand edit
 * fails here.
 *
 * No rebuild is needed. uniffi-bindgen reads the interface from the entries of
 * the ELF .symtab, which the shipped libraries have had stripped, but the same
 * UNIFFI_META_* entries are exported, so they are still in .dynsym. The gate
 * gives bindgen a temporary copy in which the .dynsym section header is typed
 * SHT_SYMTAB; nothing else in the copy differs from the packaged file.
 *
 * bindgen also asks `cargo metadata` for a uniffi.toml. The crate has none,
 * so it is answered with an empty workspace: the result depends on the
 * library and the bindgen version only, and no desktop checkout is needed.
 *
 *   node check-android-e2ee-bindings.mjs --bindgen <uniffi-bindgen>
 *        [--root <client-root>] [--libs <folder of ABI folders>] [--kt <file>]
 *
 * --bindgen  the e2ee-android crate's own uniffi-bindgen binary (built with
 *            its `cli` feature); its version must be PROVENANCE's `uniffi`.
 *            UNIFFI_BINDGEN in the environment does the same.
 * --libs     the packaged libraries when they are not the committed ones,
 *            for example the lib/ folder of an unzipped APK. It must hold
 *            exactly the ABI folders of this script: a phone picks one by its
 *            own ABI, so a library in any other folder would run unchecked.
 * --kt       other bindings to judge (a known-bad copy).
 *
 * Prove it before trusting a pass: copy the .kt, change one checksum constant
 * in uniffiCheckApiChecksums and pass the copy with --kt; the gate must exit 1
 * and name that line. check-android-e2ee-bindings.test.mjs does this, against
 * the real libraries when UNIFFI_BINDGEN is set.
 *
 * Exit 0 = the .kt is what all three libraries generate; 1 = it is not, or a
 * library could not be read; 2 = bad arguments. Linux only (bindgen is run
 * with a small shell script standing in for cargo).
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ABIS,
  JNI_LIBS_REL,
  KT_REL,
  LIB_FILE,
  parseProvenance,
  PROVENANCE_REL,
  readDynamicSymbols,
} from "./check-android-e2ee-libs.mjs";

const TAG = "[android-e2ee-bindings]";
const SHT_SYMTAB = 2;
const SHT_DYNSYM = 11;
const BINDGEN_TIMEOUT_MS = 600_000;
/** Where bindgen writes the bindings, under its --out-dir. */
const OUT_KT = "uniffi/acutest_e2ee/acutest_e2ee.kt";
const META_PREFIX = "UNIFFI_META_";

/** What the stand-in for `cargo metadata` prints: a workspace of nothing. */
const EMPTY_WORKSPACE = JSON.stringify({
  packages: [],
  workspace_members: [],
  workspace_default_members: [],
  resolve: null,
  target_directory: "/nonexistent",
  workspace_root: "/nonexistent",
  metadata: null,
  version: 1,
});

/**
 * A copy of a stripped library whose .dynsym section header is typed
 * SHT_SYMTAB, so uniffi-bindgen finds the interface entries in it. Throws on
 * a file that is not such a library: one that still has a .symtab was not
 * stripped, so it is not what gets packaged, and one without the entries
 * would generate empty bindings.
 */
export function bindgenInput(bytes) {
  const { elfClass, symbols } = readDynamicSymbols(bytes);
  if (!symbols.some((s) => s.defined && s.name.startsWith(META_PREFIX))) {
    throw new Error(`exports no ${META_PREFIX}* entries`);
  }
  const copy = Buffer.from(bytes);
  const is64 = elfClass === 64;
  const shoff = is64 ? Number(copy.readBigUInt64LE(40)) : copy.readUInt32LE(32);
  const shentsize = copy.readUInt16LE(is64 ? 58 : 46);
  const shnum = copy.readUInt16LE(is64 ? 60 : 48);
  let dynsymAt = -1;
  for (let i = 0; i < shnum; i++) {
    const typeAt = shoff + i * shentsize + 4;
    const type = copy.readUInt32LE(typeAt);
    if (type === SHT_SYMTAB) {
      throw new Error("still has a .symtab: not the stripped library");
    }
    if (type === SHT_DYNSYM) dynsymAt = typeAt;
  }
  copy.writeUInt32LE(SHT_SYMTAB, dynsymAt);
  return copy;
}

/**
 * Null when `committed` is exactly `generated`, else where they first differ.
 */
export function firstDifference(committed, generated) {
  if (committed === generated) return null;
  const a = committed.split("\n");
  const b = generated.split("\n");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const show = (line) =>
    line === undefined ? "nothing" : JSON.stringify(line.trim().slice(0, 160));
  return `line ${i + 1}: the .kt has ${show(a[i])}, the library generates ${show(b[i])}`;
}

/**
 * What is wrong with the ABI folders of `dir`: one that is missing, and one
 * that is not known here. Other libraries in a known folder are not this
 * gate's business.
 */
export function abiFolderFailures(dir) {
  let entries;
  try {
    entries = readdirSync(dir).sort();
  } catch (err) {
    return [`${dir} can't be read: ${err.message}`];
  }
  const known = Object.keys(ABIS);
  return [
    ...known
      .filter((abi) => !entries.includes(abi))
      .map((abi) => `${join(dir, abi)} is missing`),
    ...entries
      .filter((name) => !known.includes(name))
      .map(
        (name) =>
          `${join(dir, name)} is not one of ${known.join(", ")}: nothing here checks it`,
      ),
  ];
}

/** Runs bindgen on one packaged library; returns the .kt it generates. */
function generate(bindgen, library, work) {
  mkdirSync(work, { recursive: true });
  const input = join(work, LIB_FILE);
  writeFileSync(input, bindgenInput(library));
  const answer = join(work, "metadata.json");
  writeFileSync(answer, EMPTY_WORKSPACE);
  const cargo = join(work, "cargo");
  writeFileSync(cargo, '#!/bin/sh\nexec cat "$(dirname "$0")/metadata.json"\n');
  chmodSync(cargo, 0o755);
  const outDir = join(work, "out");
  const run = spawnSync(
    bindgen,
    [
      "generate",
      "--library",
      input,
      "--language",
      "kotlin",
      "--no-format",
      "--out-dir",
      outDir,
    ],
    {
      cwd: work,
      env: { ...process.env, CARGO: cargo },
      encoding: "utf8",
      timeout: BINDGEN_TIMEOUT_MS,
    },
  );
  if (run.error) throw new Error(`bindgen did not run: ${run.error.message}`);
  if (run.status !== 0) {
    throw new Error(`bindgen exited ${run.status}: ${run.stderr.trim()}`);
  }
  // bindgen can exit 0 having found nothing, so the file is what counts.
  const out = join(outDir, OUT_KT);
  if (!existsSync(out)) throw new Error(`bindgen wrote no ${OUT_KT}`);
  return readFileSync(out, "utf8");
}

/** The version `uniffi-bindgen --version` prints, or null. */
function bindgenVersion(bindgen) {
  const run = spawnSync(bindgen, ["--version"], {
    encoding: "utf8",
    timeout: BINDGEN_TIMEOUT_MS,
  });
  if (run.error || run.status !== 0) return null;
  return /^uniffi-bindgen (\S+)$/.exec(run.stdout.trim())?.[1] ?? null;
}

/**
 * Every check. Returns { failures: string[], notes: string[] }; an empty
 * `failures` is a pass.
 */
export function checkAndroidE2eeBindings({ root, bindgen, libs, kt }) {
  const failures = [];
  const notes = [];
  const libsDir = libs ?? join(root, JNI_LIBS_REL);
  const ktPath = kt ?? join(root, KT_REL);

  let pinned;
  try {
    pinned = parseProvenance(
      readFileSync(join(root, PROVENANCE_REL), "utf8"),
    ).get("uniffi");
  } catch (err) {
    failures.push(`${PROVENANCE_REL}: ${err.message}`);
  }
  const version = bindgenVersion(bindgen);
  if (version === null) {
    failures.push(`${bindgen} is not a uniffi-bindgen that runs here`);
  } else if (pinned === undefined || version !== pinned) {
    failures.push(
      `${bindgen} is version ${version}, PROVENANCE says uniffi ${pinned}`,
    );
  }
  if (!existsSync(ktPath)) failures.push(`${ktPath} is missing`);
  failures.push(...abiFolderFailures(libsDir));
  if (failures.length > 0) return { failures, notes };

  const committed = readFileSync(ktPath, "utf8");
  const work = mkdtempSync(join(tmpdir(), "e2ee-bindings-"));
  try {
    for (const abi of Object.keys(ABIS)) {
      const path = join(libsDir, abi, LIB_FILE);
      if (!existsSync(path)) {
        failures.push(`${path} is missing`);
        continue;
      }
      let generated;
      try {
        generated = generate(bindgen, readFileSync(path), join(work, abi));
      } catch (err) {
        failures.push(`${abi}: ${err.message}`);
        continue;
      }
      const difference = firstDifference(committed, generated);
      if (difference === null) {
        notes.push(`${abi}: the library generates exactly this .kt`);
      } else {
        failures.push(`${abi}: ${difference}`);
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return { failures, notes };
}

function usage(message) {
  if (message) console.error(`${TAG} ${message}`);
  console.error(
    "usage: node check-android-e2ee-bindings.mjs --bindgen <uniffi-bindgen> [--root <client-root>] [--libs <folder of ABI folders>] [--kt <file>]",
  );
  process.exit(2);
}

function main(argv) {
  const options = {
    root: dirname(dirname(fileURLToPath(import.meta.url))),
    bindgen: process.env.UNIFFI_BINDGEN || undefined,
    libs: undefined,
    kt: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const match = /^--(root|bindgen|libs|kt)$/.exec(argv[i]);
    if (!match) usage(`unknown argument ${JSON.stringify(argv[i])}`);
    const value = argv[++i];
    if (value === undefined) usage(`${match[0]} needs a value`);
    options[match[1]] = resolve(value);
  }
  // Never a skip: a gate that can't run has not passed.
  if (!options.bindgen) usage("--bindgen is required");

  const { failures, notes } = checkAndroidE2eeBindings(options);
  for (const note of notes) console.log(`${TAG} ${note}`);
  if (failures.length > 0) {
    for (const failure of failures) console.error(`${TAG} FAIL: ${failure}`);
    console.error(`${TAG} FAILED: ${failures.length} check(s)`);
    process.exit(1);
  }
  console.log(`${TAG} OK: ${options.kt ?? KT_REL} matches every library`);
}

// Run only as a CLI; the test imports the checks.
function invokedDirectly() {
  try {
    return (
      realpathSync(resolve(process.argv[1] ?? "")) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (invokedDirectly()) main(process.argv.slice(2));
