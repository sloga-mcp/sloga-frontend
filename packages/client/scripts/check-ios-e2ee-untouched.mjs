#!/usr/bin/env node
/**
 * Phase 4 slice 4, gate `no_csp_or_allowlist_change` (iOS half): the files
 * the chunked download work must leave alone are byte-identical to the
 * slice's frontend base. The engine pins the autumn base and compares every
 * page-sent base with it, so neither the app's transport policy (Info.plist,
 * whose ATS keys and SlogaAutumnOrigin live there) nor the one-shot
 * transfer's own origin pin (AttachmentTransfer.swift) may move with it.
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
 * Exit 0 = every file identical. 1 = a file differs, one line each:
 * `G8-untouched <file> <what>`. 2 = a file or the base could not be read.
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

function main() {
  const violations = [];
  try {
    const opts = parseArgs(process.argv.slice(2));
    for (const rel of FILES) {
      const want = baseBytes(opts, rel);
      let got;
      try {
        got = readFileSync(join(opts.root, rel));
      } catch {
        throw new InputError(`cannot read ${rel} under ${opts.root}`);
      }
      if (!got.equals(want)) {
        violations.push(
          `G8-untouched ${rel} differs from ${BASE.slice(0, 8)} (sha256 ${sha256(got)}, base ${sha256(want)})`,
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
  console.log(`ok: ${FILES.length} files identical to ${BASE.slice(0, 8)}`);
}

main();
