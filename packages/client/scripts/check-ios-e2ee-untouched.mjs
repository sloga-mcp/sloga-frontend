#!/usr/bin/env node
/**
 * Phase 4 slice 4, gate `no_csp_or_allowlist_change` (iOS half): the files
 * the chunked download work must leave alone are byte-identical to the
 * slice's frontend base. The engine pins the autumn base and compares every
 * page-sent base with it, so neither the app's transport policy (Info.plist,
 * whose ATS keys and SlogaAutumnOrigin live there) nor the one-shot
 * transfer's own origin pin (AttachmentTransfer.swift) may move with it.
 *
 * One line is the exception (Phase 4 send side): the one-shot
 * fetch's ciphertext cap in AttachmentTransfer.swift, line 252, goes from
 * 21 MiB to 90_001_388 bytes, AE2A(90_000_000). A DM file of up to 90 MB now
 * travels on the one-shot route, and a phone that advertises it can receive
 * one must be able to fetch it; the cap stays a fixed ceiling, the core
 * checks the exact length. That line is pinned by its content on both
 * sides: the file must equal the base with exactly that one line replaced,
 * so any other change to the file, its upload or its origin pin, still
 * fails, and Info.plist must not move at all.
 *
 * The base is a literal commit, never HEAD: a check against HEAD would pass
 * on any change once it is committed.
 *
 * Usage, from packages/client:
 *   node scripts/check-ios-e2ee-untouched.mjs [--root <client dir>]
 *     [--repo <git checkout>] [--prefix <client dir in the repo>]
 * --root (default: the client dir this script is in) is where the files are
 * read; --repo (default: --root) is the checkout `git show` reads the base
 * from; --prefix (default packages/client/) is the client dir's path inside
 * that repo. So a test can point --root at a changed copy.
 * Exit 0 = every file as pinned. 1 = a file differs, one line each:
 * `G8-untouched <file> <what>`. 2 = a file or the base could not be read, or
 * the base does not hold the line the one allowed change replaces.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** origin/main when slice 4's frontend branch was cut. */
const BASE = "7eb2df0a2a653c95833e9d269360acc2e12752f7";

/** Relative to the client dir. */
const FILES = [
  // ATS (NSAppTransportSecurity) and SlogaAutumnOrigin.
  "ios/App/App/Info.plist",
  // The one-shot upload/fetch and its own pinned origin.
  "ios/App/SlogaE2ee/Sources/SlogaE2ee/AttachmentTransfer.swift",
];

/**
 * The one allowed change per file (none for a file not listed): the base's
 * line `line` must be exactly `from`, found nowhere else in the base, and
 * the file must be the base with that line replaced by `to`.
 */
const EDITS = {
  "ios/App/SlogaE2ee/Sources/SlogaE2ee/AttachmentTransfer.swift": {
    line: 252,
    from: "    private static let fetchCiphertextCap = 21 * 1024 * 1024",
    to: "    private static let fetchCiphertextCap = 90_001_388",
  },
};

class InputError extends Error {}

function parseArgs(argv) {
  const opts = {
    root: dirname(dirname(fileURLToPath(import.meta.url))),
    repo: null,
    prefix: "packages/client/",
  };
  const keys = { "--root": "root", "--repo": "repo", "--prefix": "prefix" };
  for (let i = 0; i < argv.length; i++) {
    const key = keys[argv[i]];
    if (!key || i + 1 >= argv.length) {
      throw new InputError(`bad argument: ${argv[i]}`);
    }
    opts[key] = argv[++i];
  }
  opts.repo ??= opts.root;
  if (opts.prefix && !opts.prefix.endsWith("/")) opts.prefix += "/";
  return opts;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function baseBytes(opts, rel) {
  const shown = spawnSync(
    "git",
    ["-C", opts.repo, "show", `${BASE}:${opts.prefix}${rel}`],
    { maxBuffer: 64 << 20 },
  );
  if (shown.status !== 0) {
    throw new InputError(`git show ${BASE.slice(0, 8)}:${opts.prefix}${rel} failed`);
  }
  return shown.stdout;
}

/** The bytes `rel` must have: the base, with its one allowed edit if any. */
function expectedBytes(rel, base) {
  const edit = EDITS[rel];
  if (!edit) return base;
  const lines = base.toString("latin1").split("\n");
  const at = lines.flatMap((text, i) => (text === edit.from ? [i + 1] : []));
  if (at.length !== 1 || at[0] !== edit.line) {
    throw new InputError(
      `${rel} at ${BASE.slice(0, 8)}: expected \`${edit.from.trim()}\` once, at line ${edit.line} (found at [${at.join(", ")}])`,
    );
  }
  lines[edit.line - 1] = edit.to;
  return Buffer.from(lines.join("\n"), "latin1");
}

/** 1-based numbers of the lines where `got` and `want` differ (first few). */
function differingLines(got, want, most = 5) {
  const a = got.toString("latin1").split("\n");
  const b = want.toString("latin1").split("\n");
  const out = [];
  for (let i = 0; i < Math.max(a.length, b.length) && out.length < most; i++) {
    if (a[i] !== b[i]) out.push(i + 1);
  }
  return out;
}

function main() {
  const violations = [];
  try {
    const opts = parseArgs(process.argv.slice(2));
    for (const rel of FILES) {
      const base = baseBytes(opts, rel);
      const want = expectedBytes(rel, base);
      let got;
      try {
        got = readFileSync(join(opts.root, rel));
      } catch {
        throw new InputError(`cannot read ${rel} under ${opts.root}`);
      }
      if (!got.equals(want)) {
        const edit = EDITS[rel];
        violations.push(
          edit
            ? `G8-untouched ${rel} differs from ${BASE.slice(0, 8)} other than by its one allowed line (line ${edit.line} \`${edit.to.trim()}\`); differing lines [${differingLines(got, want).join(", ")}] (sha256 ${sha256(got)}, expected ${sha256(want)})`
            : `G8-untouched ${rel} differs from ${BASE.slice(0, 8)} (sha256 ${sha256(got)}, base ${sha256(want)})`,
        );
      }
    }
  } catch (error) {
    console.error(
      error instanceof InputError ? `PARSE ${error.message}` : `INTERNAL ${error?.stack ?? error}`,
    );
    process.exit(2);
  }
  if (violations.length) {
    for (const v of violations) console.log(v);
    console.error(`${violations.length} violation(s)`);
    process.exit(1);
  }
  const edited = FILES.filter((rel) => EDITS[rel]).length;
  console.log(
    `ok: ${FILES.length - edited} file(s) identical to ${BASE.slice(0, 8)}, ${edited} identical but for its one allowed line`,
  );
}

main();
