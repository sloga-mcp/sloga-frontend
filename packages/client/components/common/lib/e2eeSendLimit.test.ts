// Run from packages/client:
//   node --conditions=browser --test components/common/lib/e2eeSendLimit.test.ts
// Declared test count: 17, one of which reads the desktop engine and skips,
// naming E2EE_NATIVE_REPO, when that repository cannot show the pinned
// commit (the runner exits 0 when it finds no tests at all, so compare this
// against its pass and skip counts).
//
// Known-bad controls: set SEND_LIMIT_DIR to a folder holding changed copies
// of e2eeSendLimit.ts and e2eeSizes.ts (a `<=` turned into `<`, the
// fallback raised, the single flight dropped), or ENV_TS_UNDER_TEST to a
// changed copy of env.ts, and the matching specs fail.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

const DIR = process.env.SEND_LIMIT_DIR
  ? pathToFileURL(process.env.SEND_LIMIT_DIR.replace(/\/?$/, "/"))
  : new URL("./", import.meta.url);

type Limits = typeof import("./e2eeSendLimit.ts");
type Sizes = typeof import("./e2eeSizes.ts");

const L = (await import(new URL("e2eeSendLimit.ts", DIR).href)) as Limits;
const S = (await import(new URL("e2eeSizes.ts", DIR).href)) as Sizes;
const LIMIT_SOURCE = readFileSync(new URL("e2eeSendLimit.ts", DIR), "utf8");
const ENV_SOURCE = readFileSync(
  process.env.ENV_TS_UNDER_TEST || new URL("./env.ts", import.meta.url),
  "utf8",
);

const FALLBACK = 20_000_000;
const MIB20 = 20_971_520;
const ONE_SHOT = 90_000_000;
const CEILING = 256_000_000_000;
const T0 = 1_000_000_000;

/** A fetcher that counts its calls and answers `answer` */
function answering(answer: unknown) {
  const fetcher = () => {
    fetcher.calls++;
    return Promise.resolve(answer);
  };
  fetcher.calls = 0;
  return fetcher;
}

/** A fetcher whose answers the test settles by hand */
function manual() {
  const waiting: Array<(answer: unknown) => void> = [];
  const fetcher = () => {
    fetcher.calls++;
    return new Promise<unknown>((resolve) => waiting.push(resolve));
  };
  fetcher.calls = 0;
  fetcher.waiting = waiting;
  return fetcher;
}

/** Primes the cache with `answer` at T0 */
async function primed(answer: unknown): Promise<number> {
  return L.primeSendLimit(answering(answer), T0);
}

beforeEach(() => {
  L.resetSendLimit();
  L.setSendClamp(null);
});

describe("send sizes", () => {
  // Fails if: a size moves (the fallback must equal what a server answers
  // with large sends off; the 20 MiB and 90 MB marks are the engine's)
  it("have the pinned values, and the older names keep theirs", () => {
    assert.equal(S.E2EE_SEND_FALLBACK_MAX, FALLBACK);
    assert.equal(S.LEGACY_ONE_SHOT, MIB20);
    assert.equal(S.ONE_SHOT_MAX, ONE_SHOT);
    assert.equal(S.ENCRYPTED_CEILING, CEILING);
    assert.equal(S.E2EE_CHUNKED_THRESHOLD, ONE_SHOT);
    assert.equal(S.E2EE_STREAMED_CEILING, CEILING);
    assert.equal(S.E2EE_CONFIRM_MAX_DESKTOP, 2_000_000_000);
    assert.equal(S.E2EE_CONFIRM_MAX_MOBILE, 500_000_000);
  });
});

describe("parseSendClamp", () => {
  // Fails if: a malformed build setting reads as no cap, as NaN (which
  // admits every size), or as anything larger than the fallback
  it("is null only when unset, the value when valid, else the fallback", () => {
    const { parseSendClamp } = S;
    assert.equal(parseSendClamp(undefined), null);
    assert.equal(parseSendClamp(null), null);
    for (const [raw, want] of [
      [1, 1],
      [5_000_000_000, 5_000_000_000],
      ["50000000", 50_000_000],
      ["1", 1],
      [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
    ] as const) {
      assert.equal(parseSendClamp(raw), want, String(raw));
    }
    for (const raw of [
      "",
      " ",
      "0",
      0,
      -0,
      -1,
      "-1",
      "+5",
      "1e9",
      1e300,
      "20_000_000",
      "20,000,000",
      " 5000",
      "5000 ",
      "0x10",
      "007",
      "5.0",
      1.5,
      NaN,
      Infinity,
      -Infinity,
      2 ** 53,
      "9007199254740993",
      "99999999999999999999",
      true,
      false,
      {},
      [],
      [5],
      50_000_000n,
      { valueOf: () => 50_000_000 },
      "undefined",
      "null",
    ]) {
      assert.equal(parseSendClamp(raw), FALLBACK, String(raw));
    }
  });
});

describe("env.ts", () => {
  // Fails if: the build setting is read without the strict parser (a cast
  // `as number` admits a string or NaN), the new cap gets a default (it is
  // opt-in), or the older field loses its 20_000_000 default
  it("reads the cap only through parseSendClamp", () => {
    const VAR = "import.meta.env.VITE_CFG_E2EE_MAX_ATTACHMENT_SIZE";
    assert.equal(ENV_SOURCE.split(VAR).length - 1, 2, "two reads");
    assert.match(
      ENV_SOURCE,
      /^ {2}E2EE_SEND_CLAMP: parseSendClamp\(\s*import\.meta\.env\.VITE_CFG_E2EE_MAX_ATTACHMENT_SIZE,?\s*\),$/m,
    );
    assert.match(
      ENV_SOURCE,
      /^ {2}E2EE_MAX_ATTACHMENT_SIZE:\s*parseSendClamp\(import\.meta\.env\.VITE_CFG_E2EE_MAX_ATTACHMENT_SIZE\) \?\?\s*E2EE_SEND_FALLBACK_MAX,$/m,
    );
    assert.match(
      ENV_SOURCE,
      /^import \{ E2EE_SEND_FALLBACK_MAX, parseSendClamp \} from "\.\/e2eeSizes\.ts";$/m,
    );
    assert.doesNotMatch(ENV_SOURCE, /VITE_CFG_E2EE_MAX_ATTACHMENT_SIZE as/);
  });
});

describe("encryptedLimit", () => {
  // Fails if: anything but a positive whole number from the engine is
  // taken as a limit, the fallback is anything but 20_000_000, or a failure
  // keeps an earlier, larger answer
  it("is the fallback before an answer and after any bad one", async () => {
    assert.equal(L.encryptedLimit(), FALLBACK);
    const bad: Array<() => Promise<unknown>> = [
      () => Promise.reject(new Error("network")),
      () =>
        Promise.reject(
          new Error("Command e2ee_attachment_upload_limits not found"),
        ),
      () => Promise.reject("UNIMPLEMENTED"),
      () => {
        throw new TypeError("no bridge");
      },
      ...[
        NaN,
        -1,
        0,
        -0,
        1.5,
        Infinity,
        -Infinity,
        "5000000000",
        "",
        5_000_000_000n,
        null,
        undefined,
        true,
        { maxBytes: 5_000_000_000 },
        { max_bytes: 5_000_000_000 },
        { error: "unknown_command" },
        { type: "unavailable" },
        [5_000_000_000],
      ].map((answer) => () => Promise.resolve(answer)),
    ];
    for (const [i, fetcher] of bad.entries()) {
      assert.equal(await primed(1_000_000_000), 1_000_000_000);
      const got = await L.primeSendLimit(fetcher, T0 + i);
      assert.equal(got, FALLBACK, `answer ${i}`);
      assert.equal(L.encryptedLimit(), FALLBACK, `answer ${i}`);
    }
  });

  // Fails if: an engine answer above the compiled ceiling is used as is
  it("takes a valid answer, at most the ceiling", async () => {
    for (const [answer, want] of [
      [5_000_000_000, 5_000_000_000],
      [FALLBACK, FALLBACK],
      [1_000, 1_000],
      [CEILING, CEILING],
      [CEILING + 1, CEILING],
      [Number.MAX_SAFE_INTEGER, CEILING],
      [2 ** 64, CEILING],
    ] as const) {
      assert.equal(await primed(answer), want, String(answer));
      assert.equal(L.encryptedLimit(), want, String(answer));
    }
  });

  // Fails if: the build cap is ignored, lifts the limit, or skips the
  // fallback
  it("is at most the build cap", async () => {
    L.setSendClamp(5_000_000);
    assert.equal(L.encryptedLimit(), 5_000_000);
    await primed(1_000_000_000);
    assert.equal(L.encryptedLimit(), 5_000_000);
    L.setSendClamp(2_000_000_000);
    assert.equal(L.encryptedLimit(), 1_000_000_000);
    L.setSendClamp(CEILING * 2);
    await primed(CEILING * 4);
    assert.equal(L.encryptedLimit(), CEILING);
    for (const bad of [NaN, -1, 0, 1.5, Infinity]) {
      L.setSendClamp(bad);
      assert.equal(L.encryptedLimit(), FALLBACK, String(bad));
    }
    L.setSendClamp(null);
    assert.equal(L.encryptedLimit(), CEILING);
  });

  // Fails if: the module reads a plaintext upload limit or the build
  // environment, or imports anything but the sizes
  it("never reads the plaintext limits", () => {
    const imports = [
      ...LIMIT_SOURCE.matchAll(
        /^\s*(?:import|export)\b[^;]*?from\s+"([^"]+)"/gms,
      ),
    ].map((m) => m[1]);
    assert.deepEqual(imports, ["./e2eeSizes.ts"]);
    assert.doesNotMatch(LIMIT_SOURCE, /\bimport\s*\(|\brequire\s*\(/);
    for (const banned of [
      "CONFIGURATION",
      "MAX_FILE_SIZE",
      "pickUploadLimit",
      "uploadLimit",
      "file_upload_size_limits",
      "serverLimit",
      "import.meta",
      "globalThis",
      "solid-js",
    ]) {
      assert.equal(LIMIT_SOURCE.includes(banned), false, banned);
    }
  });
});

describe("the cache", () => {
  // Fails if: two callers each send a request, or a settled request is
  // reused for a later prime
  it("sends one request at a time", async () => {
    const fetcher = manual();
    const a = L.primeSendLimit(fetcher, T0);
    const b = L.primeSendLimit(fetcher, T0 + 10);
    const c = L.refreshSendLimitIfStale(fetcher, T0 + 20);
    assert.equal(fetcher.calls, 1);
    assert.equal(a, b);
    assert.equal(a, c);
    fetcher.waiting[0](3_000_000_000);
    assert.deepEqual(
      await Promise.all([a, b, c]),
      [3_000_000_000, 3_000_000_000, 3_000_000_000],
    );
    const d = L.primeSendLimit(fetcher, T0 + 30);
    assert.notEqual(d, a);
    assert.equal(fetcher.calls, 2);
    fetcher.waiting[1](4_000_000_000);
    assert.equal(await d, 4_000_000_000);
  });

  // Fails if: an answer is reused at 5 minutes or later, a fresh one is
  // asked again, a failure waits out the age, or a clock that went back
  // keeps the answer
  it("asks again only when the answer is 5 minutes old or missing", async () => {
    const fetcher = answering(4_000_000_000);
    await L.refreshSendLimitIfStale(fetcher, T0);
    assert.equal(fetcher.calls, 1);
    assert.equal(
      await L.refreshSendLimitIfStale(fetcher, T0 + 299_999),
      4_000_000_000,
    );
    assert.equal(fetcher.calls, 1);
    await L.refreshSendLimitIfStale(fetcher, T0 + 300_000);
    assert.equal(fetcher.calls, 2);
    await L.refreshSendLimitIfStale(fetcher, T0 + 299_999);
    assert.equal(fetcher.calls, 3, "clock went back");

    const failing = answering("no");
    await L.refreshSendLimitIfStale(failing, T0 + 700_000);
    await L.refreshSendLimitIfStale(failing, T0 + 700_001);
    assert.equal(failing.calls, 2, "a failure is retried at once");
    assert.equal(L.encryptedLimit(), FALLBACK);
  });

  // Fails if: a request that never settles blocks every later one, or its
  // late answer overwrites a newer one
  it("gives up on a request waiting 5 minutes", async () => {
    const stuck = manual();
    void L.primeSendLimit(stuck, T0);
    const next = answering(2_000_000_000);
    assert.equal(stuck.calls, 1);
    void L.refreshSendLimitIfStale(next, T0 + 299_999);
    assert.equal(next.calls, 0);
    assert.equal(
      await L.refreshSendLimitIfStale(next, T0 + 300_000),
      2_000_000_000,
    );
    assert.equal(next.calls, 1);
    stuck.waiting[0](9_000_000_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(L.encryptedLimit(), 2_000_000_000);
  });

  // Fails if: a reset keeps the answer, or a request from before the reset
  // writes after it
  it("forgets on reset", async () => {
    await primed(7_000_000_000);
    const late = manual();
    const pending = L.primeSendLimit(late, T0 + 400_000);
    L.resetSendLimit();
    assert.equal(L.encryptedLimit(), FALLBACK);
    late.waiting[0](9_000_000_000);
    assert.equal(await pending, FALLBACK);
    assert.equal(L.encryptedLimit(), FALLBACK);
  });

  // Fails if: listeners miss a change, hear a non-change, or keep hearing
  // after they stop
  it("tells subscribers about changes", async () => {
    const heard: number[] = [];
    const stop = L.subscribeSendLimit((limit) => heard.push(limit));
    await primed(6_000_000_000);
    await primed(6_000_000_000);
    L.setSendClamp(1_000_000);
    stop();
    L.setSendClamp(null);
    assert.deepEqual(heard, [FALLBACK, 6_000_000_000, 1_000_000]);
  });
});

describe("routeFor", () => {
  // Fails if: a boundary moves or `<=` becomes `<`, a DM mid-size file is
  // chunked, or a file above the limit gets a route
  it("routes a DM file at each boundary", async () => {
    const limit = 5_000_000_000;
    await primed(limit);
    for (const [size, want] of [
      [0, "whole"],
      [1, "whole"],
      [FALLBACK, "whole"],
      [MIB20, "whole"],
      [MIB20 + 1, "one_shot_stream"],
      [ONE_SHOT, "one_shot_stream"],
      [ONE_SHOT + 1, "chunked"],
      [limit, "chunked"],
      [limit + 1, "refuse"],
      [CEILING, "refuse"],
    ] as const) {
      assert.equal(L.routeFor(size, "dm"), want, String(size));
    }
  });

  // Fails if: a channel file between 20 MiB and 90 MB gets a route (the
  // engine has none there), or a channel boundary moves
  it("routes a channel file at each boundary", async () => {
    const limit = 5_000_000_000;
    await primed(limit);
    for (const [size, want] of [
      [0, "whole"],
      [MIB20, "whole"],
      [MIB20 + 1, "refuse"],
      [ONE_SHOT, "refuse"],
      [ONE_SHOT + 1, "chunked"],
      [limit, "chunked"],
      [limit + 1, "refuse"],
    ] as const) {
      assert.equal(L.routeFor(size, "channel"), want, String(size));
    }
  });

  // Fails if: with no answer, or with large sends off, anything above
  // 20_000_000 is sent; or a limit between the marks is not the edge
  it("holds to the fallback and to a small limit", async () => {
    for (const scope of ["dm", "channel"] as const) {
      L.resetSendLimit();
      assert.equal(L.routeFor(FALLBACK, scope), "whole");
      assert.equal(L.routeFor(FALLBACK + 1, scope), "refuse");
      assert.equal(L.routeFor(ONE_SHOT + 1, scope), "refuse");
      await primed(FALLBACK);
      assert.equal(L.routeFor(FALLBACK + 1, scope), "refuse");
    }
    await primed(50_000_000);
    assert.equal(L.routeFor(50_000_000, "dm"), "one_shot_stream");
    assert.equal(L.routeFor(50_000_001, "dm"), "refuse");
    assert.equal(L.routeFor(50_000_000, "channel"), "refuse");
    await primed(MIB20);
    assert.equal(L.routeFor(MIB20, "dm"), "whole");
    assert.equal(L.routeFor(MIB20 + 1, "dm"), "refuse");
  });

  // Fails if: a cap lifts the limit, is ignored, or a bad cap, size or
  // scope gets a route
  it("only lowers the limit with a cap, and refuses what is not a size", async () => {
    await primed(5_000_000_000);
    assert.equal(L.routeFor(30_000_000, "dm", 30_000_000), "one_shot_stream");
    assert.equal(L.routeFor(30_000_001, "dm", 30_000_000), "refuse");
    assert.equal(L.routeFor(MIB20, "channel", MIB20), "whole");
    assert.equal(L.routeFor(MIB20, "channel", FALLBACK), "refuse");
    assert.equal(L.routeFor(5_000_000_001, "dm", 9_000_000_000), "refuse");
    assert.equal(L.routeFor(0, "dm", 0), "whole");
    for (const cap of [NaN, -1, 1.5, Infinity, "100" as unknown as number]) {
      assert.equal(L.routeFor(1, "dm", cap), "refuse", String(cap));
    }
    for (const size of [
      NaN,
      -1,
      1.5,
      Infinity,
      2 ** 53,
      "100",
      100n,
      null,
      undefined,
      { valueOf: () => 100 },
    ]) {
      assert.equal(L.routeFor(size as number, "dm"), "refuse", String(size));
    }
    for (const scope of ["group", "DM", "", undefined, null]) {
      assert.equal(
        L.routeFor(1, scope as unknown as "dm"),
        "refuse",
        String(scope),
      );
    }
  });
});

// The engine's send marks at the pinned desktop commit, read with `git
// show` (never a working tree), so a moving desktop branch cannot change
// what is checked. Skips with the variable's name when that is missing.
const NATIVE_REPO = process.env.E2EE_NATIVE_REPO || "/home/mcp/sloga-desktop";
const NATIVE_COMMIT = "115edebf543f3ac849b5818cabb658ed0403a45f";
const CORE = "acutest-desktop/src-tauri/e2ee-core/src";

function nativeSource(path: string): string | null {
  try {
    return execFileSync(
      "git",
      ["-C", NATIVE_REPO, "show", `${NATIVE_COMMIT}:${CORE}/${path}`],
      { stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 },
    ).toString("utf8");
  } catch {
    return null;
  }
}

const ATTACHMENTS = nativeSource("attachments.rs");
const UPLOAD = nativeSource("transfer/upload.rs");

describe("send sizes against the engine", () => {
  // Fails if: a mark here differs from the engine's, or the engine starts
  // sending channel files between 20 MiB and 90 MB (then `routeFor` must
  // give them a route)
  it(
    "equal LEGACY_DM_ONE_SHOT, MAX_RENDER_PLAINTEXT and the ceiling, with no channel one-shot",
    {
      skip:
        ATTACHMENTS && UPLOAD
          ? false
          : `E2EE_NATIVE_REPO: desktop ${NATIVE_COMMIT} not readable in ${NATIVE_REPO}`,
    },
    () => {
      const src = ATTACHMENTS as string;
      const one = (name: string) => {
        const m = new RegExp(`^pub const ${name}: u64 = (.+);$`, "m").exec(src);
        assert.ok(m, `${name} not found`);
        const expr = m[1].replaceAll("_", "");
        assert.match(expr, /^[0-9]+( \* [0-9]+)*$/, `${name} = ${m[1]}`);
        return expr.split(" * ").reduce((a, b) => a * Number(b), 1);
      };
      assert.equal(one("LEGACY_DM_ONE_SHOT"), S.LEGACY_ONE_SHOT);
      assert.equal(one("MAX_RENDER_PLAINTEXT"), S.ONE_SHOT_MAX);
      assert.equal(one("MAX_STREAMED_PLAINTEXT_CEILING"), S.ENCRYPTED_CEILING);
      assert.match(
        UPLOAD as string,
        /^\s*if scope == AttachmentScope::Channel \|\| t\.size <= LEGACY_DM_ONE_SHOT \{\s*return None;\s*\}\s*Some\(Plan::OneShot\)/m,
      );
    },
  );
});
