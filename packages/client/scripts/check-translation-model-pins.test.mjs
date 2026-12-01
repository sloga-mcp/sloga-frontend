/**
 * check-translation-model-pins.mjs against hosts that are right and hosts
 * that are wrong in exactly one way.
 *
 *   node --test scripts/check-translation-model-pins.test.mjs
 *
 * Nothing here leaves the machine. Most tests hand the gate a scripted fetch
 * and a small made-up manifest. The last group runs the script as a build
 * gate runs it, a child process whose exit status is the verdict, against an
 * http server on 127.0.0.1.
 *
 * The scripted host answers the way the real route does: a pinned file with
 * the pack headers, anything else under the base with a 404 and no-store, any
 * method but GET and HEAD with a 405. Each negative control changes one
 * answer and must fail for that reason alone.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ReadableStream } from "node:stream/web";
import { after, before, describe, test } from "node:test";
import { setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import {
  checkPins,
  collectFiles,
  DEFAULT_ORIGIN,
  loadManifest,
  MANIFEST_REL,
  NAME_PATTERN,
} from "./check-translation-model-pins.mjs";

// Node globals the shared lint config does not declare for scripts.
const { AbortSignal, Response, structuredClone } = globalThis;

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, "check-translation-model-pins.mjs");
const CLIENT = dirname(here);

const BASE = "https://packs.test/translate-models/";
const KINDS = ["model", "lex", "vocab"];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const PACK_HEADERS = {
  "access-control-allow-origin": "*",
  "cross-origin-resource-policy": "cross-origin",
  "content-type": "application/octet-stream",
  "x-content-type-options": "nosniff",
  "cache-control": "public, max-age=31536000, immutable",
};

/** One pack of two directions, with the bytes each name stands for. */
function makePack() {
  const contents = new Map();
  const direction = (from, to) => ({
    from,
    to,
    files: KINDS.map((kind) => {
      const bytes = Buffer.from(`${from} to ${to}, ${kind}. `.repeat(50));
      const hash = sha256(bytes);
      const name = `${from}${to}.${kind}.${hash.slice(0, 12)}.bin`;
      contents.set(name, bytes);
      return { kind, name, bytes: bytes.length, sha256: hash };
    }),
  });
  const manifest = {
    version: "v1",
    baseUrl: BASE,
    packs: [
      {
        lang: "es",
        directions: [direction("es", "en"), direction("en", "es")],
      },
    ],
  };
  return { manifest, contents };
}

const { manifest: MANIFEST, contents: CONTENTS } = makePack();
const TARGET = MANIFEST.packs[0].directions[0].files[0];
const HTML = Buffer.from("<!doctype html><html><body>app</body></html>");

/** What the real route answers for one request. */
function routeAnswer(method, name, contents) {
  if (method !== "GET" && method !== "HEAD") {
    return {
      status: 405,
      headers: { allow: "GET, HEAD", "cache-control": "no-store" },
      body: null,
    };
  }
  if (name !== null && contents.has(name)) {
    return {
      status: 200,
      headers: { ...PACK_HEADERS },
      body: method === "HEAD" ? null : contents.get(name),
    };
  }
  return { status: 404, headers: { "cache-control": "no-store" }, body: null };
}

/**
 * A fetch that answers like the route. `tweak` sees every answer before it
 * is sent, with the request it is for, and may change or replace it.
 */
function fakeHost(tweak = () => {}, { base = BASE, contents = CONTENTS } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url, method, init });
    const prefix = `${base}v1/`;
    const name = url.startsWith(prefix) ? url.slice(prefix.length) : null;
    const answer = routeAnswer(method, name, contents);
    const request = {
      method,
      name,
      accepted: init.headers?.["accept-encoding"],
      isUnknown:
        method === "GET" &&
        name !== null &&
        NAME_PATTERN.test(name) &&
        !contents.has(name),
      isDirectory: method === "GET" && name === "",
    };
    const sent = (await tweak(answer, request)) ?? answer;
    return new Response(sent.body, {
      status: sent.status,
      headers: sent.headers,
    });
  };
  return { fetchImpl, calls };
}

/**
 * Changes the answer to GET on the target file only, and only for the
 * request made with this Accept-Encoding: each file is asked for twice.
 */
const onTarget =
  (change, accepted = "gzip") =>
  (answer, request) => {
    if (
      request.method === "GET" &&
      request.name === TARGET.name &&
      request.accepted === accepted
    ) {
      return change(answer);
    }
  };

const check = (tweak, options = {}) =>
  checkPins({
    manifest: MANIFEST,
    fetchImpl: fakeHost(tweak).fetchImpl,
    ...options,
  });

/** Fails for exactly one reason: one failure line, with this tag and text. */
function assertOnly(result, tag, line) {
  assert.equal(result.failures.length, 1, result.failures.join("\n"));
  assert.ok(
    result.failures[0].startsWith(`FAIL: [${tag}] `),
    result.failures[0],
  );
  assert.match(result.failures[0], line);
}

/** A copy of the manifest with one file changed. */
function manifestWith(change) {
  const copy = structuredClone(MANIFEST);
  change(copy.packs[0].directions[0].files[0], copy);
  return copy;
}

describe("a correct host", () => {
  test("passes, one ok line per check", async () => {
    const host = fakeHost();
    const lines = [];
    const result = await checkPins({
      manifest: MANIFEST,
      fetchImpl: host.fetchImpl,
      report: (line) => lines.push(line),
    });
    assert.deepEqual(result.failures, []);
    // The manifest, six files asked for twice each, and four probes.
    assert.equal(result.ok.length, 17);
    assert.deepEqual(lines, result.ok);
    for (const tag of ["file", "identity"]) {
      assert.equal(
        result.ok.filter((line) => line.startsWith(`ok: [${tag}] v1/`)).length,
        6,
        tag,
      );
    }
    for (const tag of [
      "manifest",
      "unknown-name",
      "directory",
      "head",
      "post",
    ]) {
      assert.equal(
        result.ok.filter((line) => line.startsWith(`ok: [${tag}] `)).length,
        1,
        tag,
      );
    }
  });

  test("is asked the way the pack store asks, one request at a time", async () => {
    const host = fakeHost();
    await checkPins({ manifest: MANIFEST, fetchImpl: host.fetchImpl });
    const names = [...CONTENTS.keys()];
    assert.deepEqual(
      host.calls.map(
        ({ method, url, init }) =>
          `${method} ${url} ${init.headers["accept-encoding"]}`,
      ),
      [
        ...names.flatMap((name) => [
          `GET ${BASE}v1/${name} gzip`,
          `GET ${BASE}v1/${name} identity`,
        ]),
        `GET ${BASE}v1/${TARGET.name.slice(0, 11)}000000000000.bin gzip`,
        `GET ${BASE}v1/ gzip`,
        `HEAD ${BASE}v1/${TARGET.name} gzip`,
        `POST ${BASE}v1/${TARGET.name} gzip`,
      ],
    );
    for (const { init } of host.calls) {
      assert.equal(init.credentials, "omit");
      assert.equal(init.cache, "no-store");
      assert.equal(init.redirect, "manual");
      assert.equal(init.headers.origin, DEFAULT_ORIGIN);
      assert.ok(init.signal instanceof AbortSignal);
    }
  });

  test("--base and --origin replace the manifest's base and the default origin", async () => {
    const base = "http://127.0.0.1:9/translate-models/";
    const host = fakeHost(() => {}, { base });
    const result = await checkPins({
      manifest: MANIFEST,
      base,
      origin: "tauri://localhost",
      fetchImpl: host.fetchImpl,
    });
    assert.deepEqual(result.failures, []);
    for (const call of host.calls) {
      assert.ok(call.url.startsWith(`${base}v1/`), call.url);
      assert.equal(call.init.headers.origin, "tauri://localhost");
    }
  });

  test("the output never holds a response body", async () => {
    const result = await check(
      onTarget((answer) => ({ ...answer, body: HTML })),
    );
    assert.equal(result.failures.length, 1);
    const printed = [...result.ok, ...result.failures].join("\n");
    assert.equal(printed.includes("doctype"), false);
    assert.equal(printed.includes("es to en, model"), false);
  });
});

describe("a pinned file that is wrong", () => {
  test("wrong hash", async () => {
    const bytes = Buffer.from(CONTENTS.get(TARGET.name));
    bytes[bytes.length - 1] ^= 1;
    const result = await check(
      onTarget((answer) => ({ ...answer, body: bytes })),
    );
    assertOnly(
      result,
      "file",
      new RegExp(
        `v1/${TARGET.name}: sha256 ${sha256(bytes)}, pinned ${TARGET.sha256}`,
      ),
    );
    // Everything else still passed, the plain copy of this file included.
    assert.equal(result.ok.length, 16);
  });

  test("truncated body", async () => {
    const short = CONTENTS.get(TARGET.name).subarray(0, TARGET.bytes - 7);
    assertOnly(
      await check(onTarget((answer) => ({ ...answer, body: short }))),
      "file",
      new RegExp(
        `v1/${TARGET.name}: the decoded body is ${TARGET.bytes - 7} bytes, pinned ${TARGET.bytes}`,
      ),
    );
  });

  test("body with bytes after the pinned length", async () => {
    const long = Buffer.concat([CONTENTS.get(TARGET.name), Buffer.from("x")]);
    assertOnly(
      await check(onTarget((answer) => ({ ...answer, body: long }))),
      "file",
      /the decoded body is longer than the pinned \d+ bytes/,
    );
  });

  test("HTML body with a 200: the app's fallback page under a pack URL", async () => {
    const result = await check(
      onTarget(() => ({
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: HTML,
      })),
    );
    const text = result.failures.join("\n");
    assert.ok(result.failures.length >= 2, text);
    for (const line of result.failures) {
      assert.ok(line.startsWith(`FAIL: [file] v1/${TARGET.name}: `), line);
    }
    assert.match(text, /content-type is "text\/html; charset=utf-8"/);
    assert.match(text, new RegExp(`the decoded body is ${HTML.length} bytes`));
    assert.match(text, /cache-control is missing, expected immutable/);
  });

  test("HTML body with a 200 behind the pack headers", async () => {
    assertOnly(
      await check(onTarget((answer) => ({ ...answer, body: HTML }))),
      "file",
      new RegExp(`the decoded body is ${HTML.length} bytes, pinned`),
    );
  });

  test("HTML of the pinned length still fails, on its hash", async () => {
    const page = Buffer.alloc(TARGET.bytes, "<p>app</p>");
    assertOnly(
      await check(onTarget((answer) => ({ ...answer, body: page }))),
      "file",
      /sha256 [0-9a-f]{64}, pinned [0-9a-f]{64}/,
    );
  });

  const withoutHeader = (name) =>
    onTarget((answer) => {
      delete answer.headers[name];
    });
  const withHeader = (name, value) =>
    onTarget((answer) => {
      answer.headers[name] = value;
    });

  test("missing Access-Control-Allow-Origin", async () => {
    assertOnly(
      await check(withoutHeader("access-control-allow-origin")),
      "file",
      new RegExp(
        `v1/${TARGET.name}: access-control-allow-origin is missing, expected \\*`,
      ),
    );
  });

  test("Access-Control-Allow-Origin that is not *", async () => {
    assertOnly(
      await check(withHeader("access-control-allow-origin", DEFAULT_ORIGIN)),
      "file",
      /access-control-allow-origin is "https:\/\/app\.sloga\.gg", expected \*/,
    );
  });

  test("missing X-Content-Type-Options: nosniff", async () => {
    assertOnly(
      await check(withoutHeader("x-content-type-options")),
      "file",
      /x-content-type-options is missing, expected nosniff/,
    );
  });

  test("missing immutable", async () => {
    assertOnly(
      await check(withHeader("cache-control", "public, max-age=31536000")),
      "file",
      /cache-control is "public, max-age=31536000", expected immutable/,
    );
  });

  test("no Cache-Control at all", async () => {
    assertOnly(
      await check(withoutHeader("cache-control")),
      "file",
      /cache-control is missing, expected immutable/,
    );
  });

  test("wrong content-type", async () => {
    assertOnly(
      await check(withHeader("content-type", "application/wasm")),
      "file",
      /content-type is "application\/wasm", expected application\/octet-stream/,
    );
  });

  test("missing Cross-Origin-Resource-Policy", async () => {
    assertOnly(
      await check(withoutHeader("cross-origin-resource-policy")),
      "file",
      /cross-origin-resource-policy is missing, expected cross-origin/,
    );
  });

  test("Cross-Origin-Resource-Policy: same-origin", async () => {
    assertOnly(
      await check(withHeader("cross-origin-resource-policy", "same-origin")),
      "file",
      /cross-origin-resource-policy is "same-origin", expected cross-origin/,
    );
  });

  test("404 on a pinned file", async () => {
    assertOnly(
      await check(
        onTarget(() => ({
          status: 404,
          headers: { "cache-control": "no-store" },
          body: null,
        })),
      ),
      "file",
      new RegExp(`v1/${TARGET.name}: status 404, expected 200`),
    );
  });

  test("a redirect, even to the right bytes", async () => {
    assertOnly(
      await check(
        onTarget(() => ({
          status: 302,
          headers: { location: "https://elsewhere.test/model.bin" },
          body: null,
        })),
      ),
      "file",
      /status 302, expected 200 \(it redirects to "https:\/\/elsewhere\.test\/model\.bin"\)/,
    );
  });

  test("a partial answer", async () => {
    assertOnly(
      await check(onTarget((answer) => ({ ...answer, status: 206 }))),
      "file",
      /status 206, expected 200/,
    );
  });

  test("fetch throwing", async () => {
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
    });
    assertOnly(
      await check(
        onTarget(() => {
          throw refused;
        }),
      ),
      "file",
      new RegExp(
        `v1/${TARGET.name}: not checked: fetch failed \\(ECONNREFUSED\\)`,
      ),
    );
  });

  test("a 200 with no body", async () => {
    assertOnly(
      await check(onTarget((answer) => ({ ...answer, body: null }))),
      "file",
      /the response has no readable body/,
    );
  });

  test("a request that never answers", async () => {
    assertOnly(
      await check(
        onTarget(() => new Promise(() => {})),
        { timeoutMs: 40 },
      ),
      "file",
      new RegExp(`v1/${TARGET.name}: not checked: timed out after 40 ms`),
    );
  });

  test("a body that stalls part way", async () => {
    const stalled = new ReadableStream({
      start(controller) {
        controller.enqueue(CONTENTS.get(TARGET.name).subarray(0, 10));
      },
    });
    assertOnly(
      await check(
        onTarget((answer) => ({ ...answer, body: stalled })),
        { timeoutMs: 40 },
      ),
      "file",
      /not checked: timed out after 40 ms/,
    );
  });

  test("a body that breaks part way", async () => {
    const broken = new ReadableStream({
      pull(controller) {
        controller.error(new Error("terminated"));
      },
    });
    assertOnly(
      await check(onTarget((answer) => ({ ...answer, body: broken }))),
      "file",
      /not checked: terminated/,
    );
  });

  test("every file down: every file and every probe fails", async () => {
    const result = await check(() => {
      throw new Error("offline");
    });
    assert.equal(result.failures.length, 16, result.failures.join("\n"));
    assert.equal(result.ok.length, 1);
    assert.match(result.ok[0], /^ok: \[manifest\] /);
  });
});

describe("a plain copy that is wrong beside a good compressed one", () => {
  const plain = (change) => check(onTarget(change, "identity"));

  test("identity body with the wrong hash", async () => {
    const bytes = Buffer.from(CONTENTS.get(TARGET.name));
    bytes[0] ^= 1;
    const result = await plain((answer) => ({ ...answer, body: bytes }));
    assertOnly(
      result,
      "identity",
      new RegExp(
        `v1/${TARGET.name}: sha256 ${sha256(bytes)}, pinned ${TARGET.sha256}`,
      ),
    );
    // The compressed request for the same file passed.
    assert.ok(
      result.ok.some((line) => line.startsWith(`ok: [file] v1/${TARGET.name}`)),
    );
  });

  test("identity body cut short", async () => {
    const short = CONTENTS.get(TARGET.name).subarray(0, TARGET.bytes - 1);
    assertOnly(
      await plain((answer) => ({ ...answer, body: short })),
      "identity",
      new RegExp(`the decoded body is ${TARGET.bytes - 1} bytes, pinned`),
    );
  });

  test("identity answer that still carries Content-Encoding: gzip", async () => {
    assertOnly(
      await plain((answer) => {
        answer.headers["content-encoding"] = "gzip";
      }),
      "identity",
      new RegExp(
        `v1/${TARGET.name}: content-encoding is "gzip", expected none`,
      ),
    );
  });

  test("Content-Encoding: identity is no encoding", async () => {
    const result = await plain((answer) => {
      answer.headers["content-encoding"] = "identity";
    });
    assert.deepEqual(result.failures, []);
    assert.equal(result.ok.length, 17);
  });

  test("a compressed answer is allowed when gzip was accepted", async () => {
    // The scripted fetch does not decode, so only the header is on trial.
    const result = await check(
      onTarget((answer) => {
        answer.headers["content-encoding"] = "gzip";
      }),
    );
    assert.deepEqual(result.failures, []);
  });

  test("identity answer that is a 404", async () => {
    assertOnly(
      await plain(() => ({
        status: 404,
        headers: { "cache-control": "no-store" },
        body: null,
      })),
      "identity",
      new RegExp(`v1/${TARGET.name}: status 404, expected 200`),
    );
  });

  test("identity answer without the pack headers", async () => {
    assertOnly(
      await plain((answer) => {
        delete answer.headers["access-control-allow-origin"];
      }),
      "identity",
      /access-control-allow-origin is missing, expected \*/,
    );
  });

  test("identity request that throws", async () => {
    assertOnly(
      await plain(() => {
        throw new Error("offline");
      }),
      "identity",
      new RegExp(`v1/${TARGET.name}: not checked: offline`),
    );
  });
});

describe("the negative probes", () => {
  const onUnknown = (change) => (answer, request) => {
    if (request.isUnknown) return change(answer);
  };

  test("an unknown name answered with a 200", async () => {
    assertOnly(
      await check(
        onUnknown(() => ({
          status: 200,
          headers: { "content-type": "text/html", "cache-control": "no-store" },
          body: HTML,
        })),
      ),
      "unknown-name",
      /000000000000\.bin: status 200, expected 404/,
    );
  });

  test("an unknown name answered with a 404 that is immutable", async () => {
    assertOnly(
      await check(
        onUnknown((answer) => {
          answer.headers["cache-control"] = "no-store, immutable";
        }),
      ),
      "unknown-name",
      /Cache-Control "no-store, immutable" marks a miss immutable/,
    );
  });

  test("an unknown name answered with the pack's cache header", async () => {
    const result = await check(
      onUnknown((answer) => {
        answer.headers["cache-control"] = PACK_HEADERS["cache-control"];
      }),
    );
    assert.equal(result.failures.length, 2, result.failures.join("\n"));
    assert.match(
      result.failures[0],
      /^FAIL: \[unknown-name\] .*marks a miss immutable/,
    );
    assert.match(
      result.failures[1],
      /^FAIL: \[unknown-name\] .*expected no-store/,
    );
  });

  test("an unknown name answered with a 404 a cache may keep", async () => {
    assertOnly(
      await check(
        onUnknown((answer) => {
          delete answer.headers["cache-control"];
        }),
      ),
      "unknown-name",
      /Cache-Control null, expected no-store/,
    );
  });

  test("an unknown-name probe that could not be made", async () => {
    assertOnly(
      await check(
        onUnknown(() => {
          throw new Error("offline");
        }),
      ),
      "unknown-name",
      /not checked: offline/,
    );
  });

  test("the unknown name is not one the manifest lists", async () => {
    const taken = `${TARGET.name.slice(0, 11)}000000000000.bin`;
    const contents = new Map(CONTENTS);
    const manifest = manifestWith((file) => {
      contents.delete(file.name);
      const bytes = Buffer.from("zero");
      contents.set(taken, bytes);
      file.name = taken;
      file.bytes = bytes.length;
      file.sha256 = `000000000000${sha256(bytes).slice(12)}`;
    });
    const host = fakeHost(() => {}, { contents });
    const result = await checkPins({ manifest, fetchImpl: host.fetchImpl });
    const probe = result.ok.find((line) =>
      line.startsWith("ok: [unknown-name]"),
    );
    assert.match(probe, /ffffffffffff\.bin: 404/);
    // No real bytes hash to twelve zeros, so the listed file itself fails,
    // once for each way it is asked for.
    assert.equal(result.failures.length, 2, result.failures.join("\n"));
    assert.match(
      result.failures[0],
      new RegExp(`\\[file\\] v1/${taken}: sha256 `),
    );
    assert.match(
      result.failures[1],
      new RegExp(`\\[identity\\] v1/${taken}: sha256 `),
    );
  });

  test("a directory listing", async () => {
    assertOnly(
      await check((answer, request) => {
        if (request.isDirectory) {
          return { status: 200, headers: {}, body: "listing" };
        }
      }),
      "directory",
      /GET v1\/: status 200, expected not 2xx/,
    );
  });

  test("HEAD refused on a pinned file", async () => {
    assertOnly(
      await check((answer, request) => {
        if (request.method === "HEAD") {
          return { status: 405, headers: {}, body: null };
        }
      }),
      "head",
      new RegExp(`HEAD v1/${TARGET.name}: status 405, expected 200`),
    );
  });

  test("POST accepted on a pinned file", async () => {
    assertOnly(
      await check((answer, request) => {
        if (request.method === "POST") {
          return { status: 204, headers: {}, body: null };
        }
      }),
      "post",
      new RegExp(`POST v1/${TARGET.name}: status 204, expected not 2xx`),
    );
  });
});

describe("a manifest that cannot be trusted", () => {
  /** Fails on the manifest alone, before anything is asked of the host. */
  async function assertRefused(manifest, line) {
    const host = fakeHost();
    const result = await checkPins({ manifest, fetchImpl: host.fetchImpl });
    assert.ok(result.failures.length > 0);
    for (const failure of result.failures) {
      assert.ok(failure.startsWith("FAIL: [manifest] "), failure);
    }
    assert.match(result.failures.join("\n"), line);
    assert.deepEqual(result.ok, []);
    assert.equal(host.calls.length, 0);
  }

  test("empty manifest", async () => {
    await assertRefused(
      { version: "v1", baseUrl: BASE, packs: [] },
      /the manifest names no files/,
    );
  });

  test("a pack with no directions, a direction with no files", async () => {
    await assertRefused(
      { version: "v1", baseUrl: BASE, packs: [{ lang: "es", directions: [] }] },
      /pack "es": no directions/,
    );
    await assertRefused(
      {
        version: "v1",
        baseUrl: BASE,
        packs: [
          { lang: "es", directions: [{ from: "es", to: "en", files: [] }] },
        ],
      },
      /expected one model, one lex and one vocab file, found none/,
    );
  });

  test("no manifest at all", async () => {
    await assertRefused(undefined, /the manifest is not an object/);
    await assertRefused({}, /the manifest has no packs/);
  });

  test("malformed hash", async () => {
    await assertRefused(
      manifestWith((file) => {
        file.sha256 = file.sha256.slice(0, 63);
      }),
      /sha256 "[0-9a-f]{63}" is not 64 lowercase hex digits/,
    );
    await assertRefused(
      manifestWith((file) => {
        file.sha256 = file.sha256.toUpperCase();
      }),
      /is not 64 lowercase hex digits/,
    );
    await assertRefused(
      manifestWith((file) => {
        delete file.sha256;
      }),
      /sha256 undefined is not 64 lowercase hex digits/,
    );
  });

  test("malformed name", async () => {
    for (const name of [
      "esen.model.bin",
      "esen.model.4AED7734152A.bin",
      "esen.weights.4aed7734152a.bin",
      "../esen.model.4aed7734152a.bin",
      "esen.model.4aed7734152a.bin.gz",
      "",
      undefined,
    ]) {
      await assertRefused(
        manifestWith((file) => {
          file.name = name;
        }),
        /the name does not match/,
      );
    }
  });

  test("a name that disagrees with its direction, kind or hash", async () => {
    await assertRefused(
      manifestWith((file) => {
        file.name = `pten${file.name.slice(4)}`;
      }),
      /the name does not start with esen/,
    );
    await assertRefused(
      manifestWith((file) => {
        file.name = file.name.replace(".model.", ".vocab.");
      }),
      /the name is not of kind "model"/,
    );
    await assertRefused(
      manifestWith((file) => {
        file.name = "esen.model.000000000000.bin";
      }),
      /does not carry the first 12 digits of its sha256/,
    );
  });

  test("malformed size", async () => {
    for (const bytes of [0, -1, 1.5, "31561787", undefined, Number.NaN]) {
      await assertRefused(
        manifestWith((file) => {
          file.bytes = bytes;
        }),
        /is not a positive integer/,
      );
    }
  });

  test("a version or base URL the route does not serve", async () => {
    await assertRefused(
      manifestWith((file, manifest) => {
        manifest.version = "../v1";
      }),
      /version "\.\.\/v1" is not "v" and a number/,
    );
    await assertRefused(
      manifestWith((file, manifest) => {
        manifest.baseUrl = "https://packs.test/translate-models";
      }),
      /baseUrl .* must end with "\/"/,
    );
    await assertRefused(
      manifestWith((file, manifest) => {
        manifest.baseUrl = "http://packs.test/translate-models/";
      }),
      /baseUrl .* is not an https URL/,
    );
  });

  test("one name listed twice with different pins", async () => {
    await assertRefused(
      manifestWith((file, manifest) => {
        const copy = structuredClone(manifest.packs[0].directions[0]);
        copy.files[0].bytes += 1;
        manifest.packs[0].directions.push(copy);
      }),
      /listed twice with different pins/,
    );
  });

  test("a base or origin that is not one", async () => {
    const host = fakeHost();
    const options = { manifest: MANIFEST, fetchImpl: host.fetchImpl };
    assertOnly(
      await checkPins({ ...options, base: "ftp://packs.test/models/" }),
      "base",
      /is not an http\(s\) URL/,
    );
    assertOnly(
      await checkPins({ ...options, origin: "app.sloga.gg" }),
      "origin",
      /is not an origin/,
    );
    assert.equal(host.calls.length, 0);
  });
});

describe("the committed manifest", () => {
  test("parses to 12 well-formed files: 2 packs, 2 directions each, 3 files each", async () => {
    const manifest = await loadManifest(join(CLIENT, MANIFEST_REL));
    assert.equal(manifest.version, "v1");
    assert.equal(manifest.baseUrl, "https://app.sloga.gg/translate-models/");
    assert.deepEqual(
      manifest.packs.map((pack) => pack.lang),
      ["es", "pt"],
    );
    for (const pack of manifest.packs) {
      assert.equal(pack.directions.length, 2);
      for (const direction of pack.directions) {
        assert.deepEqual(
          direction.files.map((file) => file.kind),
          KINDS,
        );
      }
    }

    const { files, problems, packs, version } = collectFiles(manifest);
    assert.deepEqual(problems, []);
    assert.equal(packs, 2);
    assert.equal(version, "v1");
    assert.equal(files.length, 12);
    assert.equal(new Set(files.map((file) => file.name)).size, 12);
    for (const file of files) {
      assert.match(file.name, NAME_PATTERN);
      assert.match(file.sha256, /^[0-9a-f]{64}$/);
      assert.equal(file.name.split(".")[2], file.sha256.slice(0, 12));
      assert.ok(Number.isSafeInteger(file.bytes) && file.bytes > 0);
    }
  });

  test("is checked at its own base URL when no other is given", async () => {
    const manifest = await loadManifest(join(CLIENT, MANIFEST_REL));
    // Answers every request with a miss; nothing is sent anywhere.
    const host = fakeHost(() => {}, { contents: new Map() });
    const result = await checkPins({ manifest, fetchImpl: host.fetchImpl });
    assert.equal(host.calls.length, 28);
    for (const call of host.calls) {
      assert.ok(
        call.url.startsWith("https://app.sloga.gg/translate-models/v1/"),
        call.url,
      );
    }
    // Twelve files, asked for twice each, and the HEAD are missing; the
    // three other probes hold.
    assert.equal(result.failures.length, 25, result.failures.join("\n"));
    assert.equal(result.ok.length, 4);
  });

  test("a manifest that loads other code is refused unread", async () => {
    const dir = mkdtempSync(join(tmpdir(), "translation-model-pins-"));
    try {
      const data = `export const PACK_MANIFEST = ${JSON.stringify(MANIFEST)};\n`;
      const cases = {
        "static.mjs": `import { readFileSync } from "node:fs";\n${data}`,
        "dynamic.mjs": `${data}await import("node:fs");\n`,
        "reexport.mjs": 'export { PACK_MANIFEST } from "./plain.mjs";\n',
      };
      writeFileSync(join(dir, "plain.mjs"), data);
      assert.deepEqual(await loadManifest(join(dir, "plain.mjs")), MANIFEST);
      for (const [name, source] of Object.entries(cases)) {
        writeFileSync(join(dir, name), source);
        await assert.rejects(
          loadManifest(join(dir, name)),
          /imports or loads other code/,
          name,
        );
      }
      writeFileSync(join(dir, "empty.mjs"), "export const OTHER = 1;\n");
      await assert.rejects(
        loadManifest(join(dir, "empty.mjs")),
        /does not export PACK_MANIFEST/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("run as a gate, against a server on this machine", () => {
  let scratch;
  let server;
  let base;
  let manifestFile;
  let seen;
  /** How the server answers GET for a pinned file; replaced per test. */
  let serve;

  const asPinned = (request, response, bytes) => {
    const gzip = /\bgzip\b/.test(request.headers["accept-encoding"] ?? "");
    response.writeHead(200, {
      ...PACK_HEADERS,
      ...(gzip ? { "content-encoding": "gzip" } : {}),
    });
    response.end(gzip ? gzipSync(bytes) : bytes);
  };

  /** Exit status and output. Not spawnSync: the server runs in this process. */
  const run = (...args) =>
    new Promise((done) => {
      execFile(
        process.execPath,
        [SCRIPT, ...args],
        { encoding: "utf8" },
        (error, stdout, stderr) =>
          done({ status: error ? error.code : 0, stdout, stderr }),
      );
    });

  before(async () => {
    scratch = mkdtempSync(join(tmpdir(), "translation-model-pins-"));
    manifestFile = join(scratch, "manifest.mjs");
    writeFileSync(
      manifestFile,
      `export const PACK_MANIFEST = ${JSON.stringify(MANIFEST)};\n`,
    );
    server = createServer((request, response) => {
      seen.push({ method: request.method, headers: request.headers });
      const prefix = "/translate-models/v1/";
      const name = request.url.startsWith(prefix)
        ? request.url.slice(prefix.length)
        : null;
      const answer = routeAnswer(request.method, name, CONTENTS);
      if (answer.status === 200 && request.method === "GET") {
        serve(request, response, CONTENTS.get(name), name);
      } else {
        response.writeHead(answer.status, answer.headers);
        response.end();
      }
    });
    await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
    base = `http://127.0.0.1:${server.address().port}/translate-models/`;
  });

  after(async () => {
    if (server?.listening) await new Promise((closed) => server.close(closed));
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  const reset = (handler = asPinned) => {
    seen = [];
    serve = handler;
  };

  test("passes on gzip transfers: the pins are of the decoded bytes", async () => {
    reset();
    const result = await run("--base", base, "--manifest", manifestFile);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /^PASSED: 17 check\(s\) against http:\/\/127/m);
    assert.equal(
      [...result.stdout.matchAll(/^ok: \[file\] .* content-encoding gzip$/gm)]
        .length,
      6,
    );
    assert.equal(
      [
        ...result.stdout.matchAll(
          /^ok: \[identity\] .* content-encoding none$/gm,
        ),
      ].length,
      6,
    );
    assert.equal(seen.length, 16);
    for (const { headers } of seen) {
      assert.equal(headers.origin, DEFAULT_ORIGIN);
      assert.equal(headers.cookie, undefined);
    }
    // What was asked for is what went out: fetch did not add encodings.
    assert.equal(
      seen.filter(({ headers }) => headers["accept-encoding"] === "identity")
        .length,
      6,
    );
    assert.equal(
      seen.filter(({ headers }) => headers["accept-encoding"] === "gzip")
        .length,
      10,
    );
  });

  test("fails on a plain file that differs from its compressed copy", async () => {
    reset((request, response, bytes, name) => {
      const plain = request.headers["accept-encoding"] === "identity";
      const sent = Buffer.from(bytes);
      if (plain && name === TARGET.name) sent[3] ^= 0x20;
      asPinned(request, response, sent);
    });
    const result = await run("--base", base, "--manifest", manifestFile);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(
      result.stderr,
      new RegExp(`^FAIL: \\[identity\\] v1/${TARGET.name}: sha256 `, "m"),
    );
    assert.match(result.stderr, /^FAILED: 1 check\(s\) against http:\/\/127/m);
  });

  test("fails on a host that compresses what was asked for plain", async () => {
    reset((request, response, bytes) => {
      response.writeHead(200, { ...PACK_HEADERS, "content-encoding": "gzip" });
      response.end(gzipSync(bytes));
    });
    const result = await run("--base", base, "--manifest", manifestFile);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(
      [
        ...result.stderr.matchAll(
          /^FAIL: \[identity\] .*: content-encoding is "gzip", expected none$/gm,
        ),
      ].length,
      6,
    );
    assert.match(result.stderr, /^FAILED: 6 check\(s\)/m);
  });

  test("--origin is what the host sees", async () => {
    reset();
    const result = await run(
      "--manifest",
      manifestFile,
      "--origin",
      "tauri://localhost",
      "--base",
      base,
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    for (const { headers } of seen) {
      assert.equal(headers.origin, "tauri://localhost");
    }
  });

  test("fails on one flipped byte, naming the file", async () => {
    reset((request, response, bytes, name) => {
      const sent = Buffer.from(bytes);
      if (name === TARGET.name) sent[3] ^= 0x20;
      asPinned(request, response, sent);
    });
    const result = await run("--base", base, "--manifest", manifestFile);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(
      result.stderr,
      new RegExp(`^FAIL: \\[file\\] v1/${TARGET.name}: sha256 `, "m"),
    );
    assert.match(
      result.stderr,
      new RegExp(`^FAIL: \\[identity\\] v1/${TARGET.name}: sha256 `, "m"),
    );
    assert.match(result.stderr, /^FAILED: 2 check\(s\) against http:\/\/127/m);
    assert.equal(result.stdout.includes("PASSED"), false);
  });

  test("fails on a compressed file sent without Content-Encoding", async () => {
    reset((request, response, bytes) => {
      response.writeHead(200, PACK_HEADERS);
      response.end(gzipSync(bytes));
    });
    const result = await run("--base", base, "--manifest", manifestFile);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal([...result.stderr.matchAll(/^FAIL: \[file\] /gm)].length, 6);
    assert.match(result.stderr, /the decoded body is \d+ bytes, pinned \d+/);
  });

  test("fails on a transfer cut short", async () => {
    reset((request, response, bytes, name) => {
      if (name !== TARGET.name) return asPinned(request, response, bytes);
      response.writeHead(200, {
        ...PACK_HEADERS,
        "content-length": String(bytes.length),
      });
      response.write(bytes.subarray(0, 100));
      setTimeout(() => response.destroy(), 20);
    });
    const result = await run("--base", base, "--manifest", manifestFile);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(
      result.stderr,
      new RegExp(`^FAIL: \\[file\\] v1/${TARGET.name}: not checked: `, "m"),
    );
  });

  test("a manifest that loads other code fails before any request", async () => {
    reset();
    const file = join(scratch, "loads.mjs");
    writeFileSync(
      file,
      `import "node:os";\nexport const PACK_MANIFEST = ${JSON.stringify(MANIFEST)};\n`,
    );
    const result = await run("--base", base, "--manifest", file);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(
      result.stderr,
      /^FAIL: \[manifest\] cannot load .*loads\.mjs/m,
    );
    assert.equal(seen.length, 0);
  });

  test("a manifest file that is not there fails", async () => {
    reset();
    const result = await run("--base", base, "--manifest", join(scratch, "no"));
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /^FAIL: \[manifest\] cannot load /m);
  });

  test("bad arguments are a usage error", async () => {
    reset();
    for (const args of [
      ["--nope"],
      ["--base"],
      ["--base", "ftp://127.0.0.1/translate-models/"],
      ["--base", base.slice(0, -1)],
      ["--base", `${base}?x=1`],
      ["--origin", "app.sloga.gg"],
      ["--origin", "https://app.sloga.gg/"],
      [base],
    ]) {
      const result = await run(...args, "--manifest", manifestFile);
      assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
      assert.match(result.stderr, /usage:/);
    }
    assert.equal(seen.length, 0);
  });

  test("a host that is not listening fails every check", async () => {
    await new Promise((closed) => server.close(closed));
    const result = await run("--base", base, "--manifest", manifestFile);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal([...result.stderr.matchAll(/^FAIL: \[file\] /gm)].length, 6);
    assert.match(result.stderr, /^FAILED: 16 check\(s\)/m);
    assert.match(result.stderr, /not checked: fetch failed/);
  });
});
