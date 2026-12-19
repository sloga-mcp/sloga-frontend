// Run from packages/client:
//   node --test --conditions=browser components/common/lib/envChunked.test.ts
// Declared test count: 5, one of which reads the desktop engine and skips,
// naming E2EE_NATIVE_REPO, when that repository cannot show the pinned
// commit (the runner exits 0 when it finds no tests at all, so compare this
// against its pass and skip counts).
//
// The E2EE sizes live in `e2eeSizes.ts`, a module that imports nothing and
// reads no build setting, so it loads under Node (and in specs that bundle
// e2ee.ts) where `env.ts` cannot (`import.meta.env` is undefined there).
// `env.ts` only re-exports them. This reads the module as text (the
// literal checks) and runs it with its types stripped (the behaviour).
//
// Known-bad controls: set ENV_CHUNKED_UNDER_TEST to the path of a changed
// copy of e2eeSizes.ts (for example one whose threshold reads
// `import.meta.env`, or whose `isChunkedSize` uses `>=`), or ENV_TS_UNDER_TEST
// to a copy of env.ts that defines a size of its own instead of re-exporting
// it, and the specs fail.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { describe, it } from "node:test";

const SOURCE = readFileSync(
  process.env.ENV_CHUNKED_UNDER_TEST ||
    new URL("./e2eeSizes.ts", import.meta.url),
  "utf8",
);
const ENV_SOURCE = readFileSync(
  process.env.ENV_TS_UNDER_TEST || new URL("./env.ts", import.meta.url),
  "utf8",
);

const FIRST = "export const E2EE_CHUNKED_THRESHOLD";
const LAST = "export function isChunkedSize(";
const NAMES = [
  "E2EE_CHUNKED_THRESHOLD",
  "E2EE_CONFIRM_MAX_DESKTOP",
  "E2EE_CONFIRM_MAX_MOBILE",
  "E2EE_STREAMED_CEILING",
  "isChunkedSize",
] as const;

/** The E2EE size block: the four constants and `isChunkedSize`. */
function sizeBlock(src: string): string {
  const start = src.indexOf(FIRST);
  assert.ok(start >= 0, `not found: ${FIRST}`);
  const fn = src.indexOf(LAST, start);
  assert.ok(fn > start, `not found after the constants: ${LAST}`);
  const end = src.indexOf("\n}\n", fn);
  assert.ok(end > fn, "isChunkedSize is not closed");
  return src.slice(start, end + 2);
}

const BLOCK = sizeBlock(SOURCE);

type SizeModule = {
  E2EE_CHUNKED_THRESHOLD: number;
  E2EE_STREAMED_CEILING: number;
  E2EE_CONFIRM_MAX_DESKTOP: number;
  E2EE_CONFIRM_MAX_MOBILE: number;
  isChunkedSize: (size: unknown) => boolean;
};

// The whole module, as the app loads it. A copy that reads the build
// environment throws here; the literal checks below still run and name it.
let loadError: unknown = null;
const sizes = (await import(
  "data:text/javascript," + encodeURIComponent(stripTypeScriptTypes(SOURCE))
).catch((error: unknown) => {
  loadError = error;
  return null;
})) as SizeModule;

/** The values the engine compiles in, at desktop 1f90d4f */
const PINNED = {
  E2EE_CHUNKED_THRESHOLD: 90_000_000,
  E2EE_STREAMED_CEILING: 256_000_000_000,
  E2EE_CONFIRM_MAX_DESKTOP: 2_000_000_000,
  E2EE_CONFIRM_MAX_MOBILE: 500_000_000,
} as const;

describe("isChunkedSize", () => {
  // Fails if: the boundary moves, or `>` becomes `>=`: a 90 MB file is the
  // largest the one-shot path serves
  it("is true only above 90_000_000", () => {
    assert.equal(loadError, null, String(loadError));
    const { isChunkedSize } = sizes;
    assert.equal(isChunkedSize(90_000_000), false);
    assert.equal(isChunkedSize(90_000_001), true);
    assert.equal(isChunkedSize(0), false);
    assert.equal(isChunkedSize(20_000_000), false);
    assert.equal(isChunkedSize(256_000_000_000), true);
  });

  // Fails if: a size that is not a finite number (a string from a meta, a
  // NaN from a failed parse, an Infinity) is read as chunked
  it("is false for anything that is not a finite number", () => {
    assert.equal(loadError, null, String(loadError));
    const { isChunkedSize } = sizes;
    for (const size of [
      NaN,
      Infinity,
      -Infinity,
      -1,
      -90_000_001,
      "90000001",
      "1e12",
      90_000_001n,
      null,
      undefined,
      true,
      {},
      [90_000_001],
      { valueOf: () => 90_000_001 },
    ]) {
      assert.equal(isChunkedSize(size), false, String(size));
    }
  });
});

describe("E2EE size constants", () => {
  // Fails if: a constant reads the build environment (`import.meta.env`),
  // the default export or `CHUNKED_UPLOAD_THRESHOLD`, which a `.env` can
  // move, instead of being a bare number; or a value changes; or the
  // module imports anything (an import is a way back to the environment)
  it("are bare numeric literals with the engine's values, in a module that imports nothing", () => {
    for (const [name, value] of Object.entries(PINNED)) {
      const decl = new RegExp(`^export const ${name} = (.+);$`, "m").exec(
        BLOCK,
      );
      assert.ok(decl, `${name} is not a one-line constant`);
      assert.match(decl[1], /^[0-9][0-9_]*$/, `${name} = ${decl[1]}`);
      assert.equal(Number(decl[1].replaceAll("_", "")), value, name);
    }
    for (const banned of [
      "import.meta",
      "CHUNKED_UPLOAD_THRESHOLD",
      "CONFIGURATION",
      "VITE_",
      "process.env",
      "globalThis",
    ]) {
      // The module's own comments name none of these either
      assert.equal(SOURCE.includes(banned), false, banned);
    }
    assert.doesNotMatch(SOURCE, /^\s*(import|export\s+\*|export\s*\{)/m);
    assert.doesNotMatch(SOURCE, /\bimport\s*\(|\brequire\s*\(/);
    // `isChunkedSize` compares against the constant, not another number
    assert.match(BLOCK, /size > E2EE_CHUNKED_THRESHOLD\b/);
    assert.equal(loadError, null, String(loadError));
    for (const [name, value] of Object.entries(PINNED)) {
      assert.equal(sizes[name as keyof typeof PINNED], value, name);
    }
  });

  // Fails if: env.ts stops re-exporting a size (an older import breaks) or
  // defines one of its own beside the module's (two values that can drift,
  // one of them in a file that reads the build environment)
  it("are re-exported by env.ts, which defines none of them", () => {
    const reexport =
      /^export \{\s*E2EE_CHUNKED_THRESHOLD,\s*E2EE_CONFIRM_MAX_DESKTOP,\s*E2EE_CONFIRM_MAX_MOBILE,\s*E2EE_STREAMED_CEILING,\s*isChunkedSize,\s*\} from "\.\/e2eeSizes\.ts";$/gm;
    assert.equal([...ENV_SOURCE.matchAll(reexport)].length, 1, "re-export");
    // The comment, the re-export, and the one import of the send cap's
    // parser (checked in e2eeSendLimit.test.ts)
    assert.equal(ENV_SOURCE.split("e2eeSizes").length - 1, 3, "one source");
    assert.match(
      ENV_SOURCE,
      /^import \{ E2EE_SEND_FALLBACK_MAX, parseSendClamp \} from "\.\/e2eeSizes\.ts";$/m,
    );
    for (const name of NAMES) {
      assert.doesNotMatch(
        ENV_SOURCE,
        new RegExp(String.raw`\b(const|let|var|function|class)\s+${name}\b`),
        name,
      );
      assert.equal(
        ENV_SOURCE.split(name).length - 1,
        1,
        `${name}: named only in the re-export`,
      );
    }
  });
});

// The engine's constants at the pinned desktop commit, read with `git show`
// (never a working tree), so a moving desktop branch cannot change what is
// checked. Opt-in in the sense that it needs the desktop repository; it
// skips with the variable's name when that is missing.
const NATIVE_REPO = process.env.E2EE_NATIVE_REPO || "/home/mcp/sloga-desktop";
const NATIVE_COMMIT = "1f90d4f123d1e2596a502cf33b80a876218ab5e1";
const ATTACHMENTS_RS = "acutest-desktop/src-tauri/e2ee-core/src/attachments.rs";

function nativeSource(): string | null {
  try {
    return execFileSync(
      "git",
      ["-C", NATIVE_REPO, "show", `${NATIVE_COMMIT}:${ATTACHMENTS_RS}`],
      { stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 },
    ).toString("utf8");
  } catch {
    return null;
  }
}

const NATIVE = nativeSource();

describe("E2EE size constants against the engine", () => {
  // Fails if: a value here differs from what e2ee-core compiles in at the
  // pinned commit (the renderer would then call a file chunked, or offer a
  // fetch without a tap, where the engine disagrees)
  it(
    "equal MAX_RENDER_PLAINTEXT, MAX_STREAMED_PLAINTEXT_CEILING and CONFIRM_FETCH_MAX",
    {
      skip: NATIVE
        ? false
        : `E2EE_NATIVE_REPO: desktop ${NATIVE_COMMIT} not readable in ${NATIVE_REPO}`,
    },
    () => {
      assert.equal(loadError, null, String(loadError));
      const src = NATIVE as string;
      const num = (s: string) => Number(s.replaceAll("_", ""));
      const one = (name: string) => {
        const m = new RegExp(`^pub const ${name}: u64 = ([0-9_]+);$`, "m").exec(
          src,
        );
        assert.ok(m, `${name} not found`);
        return num(m[1]);
      };
      assert.equal(one("MAX_RENDER_PLAINTEXT"), sizes.E2EE_CHUNKED_THRESHOLD);
      assert.equal(
        one("MAX_STREAMED_PLAINTEXT_CEILING"),
        sizes.E2EE_STREAMED_CEILING,
      );

      const confirm =
        /^pub const CONFIRM_FETCH_MAX: u64 = if cfg!\(any\(target_os = "android", target_os = "ios"\)\) \{\s*([0-9_]+)\s*\} else \{\s*([0-9_]+)\s*\};$/m.exec(
          src,
        );
      assert.ok(confirm, "CONFIRM_FETCH_MAX not found in its pinned shape");
      assert.equal(num(confirm[1]), sizes.E2EE_CONFIRM_MAX_MOBILE);
      assert.equal(num(confirm[2]), sizes.E2EE_CONFIRM_MAX_DESKTOP);
    },
  );
});
