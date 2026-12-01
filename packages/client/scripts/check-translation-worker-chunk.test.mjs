/**
 * check-translation-worker-chunk.mjs, run the way a build gate runs it: a
 * child process whose exit status is the verdict.
 *
 *   node --conditions=browser --test scripts/check-translation-worker-chunk.test.mjs
 *
 * Every fixture is a dist directory in a mkdtemp folder under the OS temp
 * dir. The worker chunks in them are not hand-written: each is the real
 * workerLockdown.ts and the real vendored glue, bundled and minified into an
 * IIFE by the esbuild that Vite itself depends on. So the markers the script
 * relies on are proven against real minified output, and a marker that stops
 * surviving minification turns the good fixture red.
 *
 * The good fixture passes. Each negative control breaks one thing and must
 * exit 1 with the matching `FAIL: [tag]` line. Controls made by editing the
 * good chunk's text must fail for that reason ALONE; controls made by
 * bundling a different entry may trip a neighbouring check as well (a new
 * importScripts() call is both a call and one more mention of the name), so
 * those assert that the expected tag is among the failures.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  GLUE_MARKERS_EARLY,
  GLUE_MARKERS_REQUIRED,
  GLUE_REL,
  LOCKDOWN_REL,
  occurrences,
  parseLockdown,
  parseVendorPins,
  precacheUrls,
  VENDOR_SPEC_REL,
} from "./check-translation-worker-chunk.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, "check-translation-worker-chunk.mjs");
const CLIENT = dirname(here);
const REPO = dirname(dirname(CLIENT));

const LOCKDOWN = join(CLIENT, LOCKDOWN_REL);
const GLUE = join(CLIENT, GLUE_REL);
const DT = dirname(LOCKDOWN);
const WORKER_ENTRY = join(DT, "bergamotWorker.ts");
const WASM = join(DT, "vendor/bergamot-translator-worker.wasm");

const CHUNK_NAME = "bergamotWorker-Bq3xK9aZ.js";
const WASM_NAME = "bergamot-translator-worker-D4f1c0de.wasm";

/**
 * esbuild is not a dependency of the client package, so it is taken from
 * where Vite takes it: that is the minifier the real build runs. The pnpm
 * store is the fallback for a tree whose Vite cannot be resolved.
 */
function loadEsbuild() {
  try {
    const fromClient = createRequire(join(CLIENT, "package.json"));
    return createRequire(fromClient.resolve("vite"))("esbuild");
  } catch {
    const store = join(REPO, "node_modules/.pnpm");
    const found = existsSync(store)
      ? readdirSync(store)
          .filter((name) => /^esbuild@\d/.test(name))
          .sort()
          .reverse()
      : [];
    for (const name of found) {
      const path = join(store, name, "node_modules/esbuild");
      if (existsSync(path)) return createRequire(join(path, "x.js"))(path);
    }
    throw new Error("esbuild not found through vite or in node_modules/.pnpm");
  }
}

let esbuild;
let scratch;
let good;
let fixtureCount = 0;

/** Bundles an entry the way Vite builds a worker: one minified IIFE. */
function bundle(entrySource) {
  const result = esbuild.buildSync({
    stdin: {
      contents: entrySource,
      resolveDir: DT,
      loader: "ts",
      sourcefile: "entry.ts",
    },
    bundle: true,
    minify: true,
    format: "iife",
    target: "esnext",
    write: false,
    legalComments: "none",
    logLevel: "silent",
  });
  assert.equal(result.outputFiles.length, 1);
  return result.outputFiles[0].text;
}

const entry = ({ lockdown = LOCKDOWN, glueFirst = false, body = "" } = {}) => {
  const imports = [
    `import ${JSON.stringify(lockdown)};`,
    `import createBergamotModule from ${JSON.stringify(GLUE)};`,
  ];
  if (glueFirst) imports.reverse();
  return `${imports.join("\n")}
self.onmessage = (event) => {
  ${body}
  createBergamotModule(event.data);
};
`;
};

const serviceWorker = (urls) =>
  `(()=>{"use strict";const e=${JSON.stringify(
    urls.map((url, i) => ({ revision: i % 2 ? `r${i}` : null, url })),
  )}.filter(t=>!t.url.endsWith(".map"));self.addEventListener("install",()=>e)})();`;

const GOOD_PRECACHE = ["index.html", "assets/index-Ck2pQ7.js"];

/**
 * Writes one dist directory. `chunks` maps file names under assets/ to
 * their text; `wasm` is "real" (the vendored runtime), bytes, or null.
 */
function makeDist({
  chunks,
  wasm = "real",
  wasmNames = [WASM_NAME],
  sw = serviceWorker(GOOD_PRECACHE),
} = {}) {
  const dist = join(scratch, `dist-${++fixtureCount}`);
  const assets = join(dist, "assets");
  mkdirSync(assets, { recursive: true });
  for (const [name, text] of Object.entries(chunks ?? { [CHUNK_NAME]: good })) {
    writeFileSync(join(assets, name), text);
  }
  if (wasm !== null) {
    for (const name of wasmNames) {
      const target = join(assets, name);
      if (wasm !== "real") writeFileSync(target, wasm);
      else {
        // The runtime is 5 MB and nearly every fixture carries it.
        try {
          linkSync(WASM, target);
        } catch {
          copyFileSync(WASM, target);
        }
      }
    }
  }
  writeFileSync(join(assets, "index-Ck2pQ7.js"), "console.log(1);");
  if (sw !== null) writeFileSync(join(dist, "serviceWorker.js"), sw);
  return dist;
}

function run(dist, ...args) {
  const result = spawnSync(process.execPath, [SCRIPT, dist, ...args], {
    encoding: "utf8",
  });
  const tags = new Set(
    [...result.stderr.matchAll(/^FAIL: \[([\w-]+)\]/gm)].map((m) => m[1]),
  );
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    tags,
  };
}

/** A text edit that must actually change something, or the control is vacuous. */
function edit(text, from, to) {
  const changed = text.replace(from, to);
  assert.notEqual(changed, text, `edit did not apply: ${from}`);
  return changed;
}

/** Fails for exactly one reason. */
function assertOnly(result, tag, line) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.deepEqual([...result.tags], [tag], result.stderr);
  assert.match(result.stderr, line);
}

/** Fails, and the expected reason is among the failures. */
function assertIncludes(result, tag, line) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.tags.has(tag), result.stderr);
  assert.match(result.stderr, line);
}

const CALL_SITE = /([\w$]+)\(globalThis\)&&([\w$]+)\(globalThis\);/;

before(() => {
  esbuild = loadEsbuild();
  scratch = mkdtempSync(join(tmpdir(), "translation-worker-chunk-"));
  good = bundle(entry());
});

after(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

describe("what the gate derives from the sources", () => {
  test("the lockdown's lists and error code are read from workerLockdown.ts", () => {
    const parsed = parseLockdown(readFileSync(LOCKDOWN, "utf8"));
    assert.equal(parsed.errorCode, "lockdown-incomplete");
    assert.equal(parsed.scopeNames.length, 21);
    assert.deepEqual(parsed.navigatorNames, [
      "sendBeacon",
      "serviceWorker",
      "storage",
      "locks",
    ]);
    assert.equal(parsed.scopeNames[0], "fetch");
    assert.equal(
      parsed.scopeNames.at(-1),
      "webkitResolveLocalFileSystemSyncURL",
    );
  });

  test("the runtime pin is read from vendor.test.ts and matches the vendored file", () => {
    const pins = parseVendorPins(
      readFileSync(join(CLIENT, VENDOR_SPEC_REL), "utf8"),
    );
    assert.match(pins.wasmSha256, /^[0-9a-f]{64}$/);
    assert.equal(
      createHash("sha256").update(readFileSync(WASM)).digest("hex"),
      pins.wasmSha256,
    );
    assert.equal(pins.primitiveCounts.fetch, 5);
    assert.equal(pins.primitiveCounts.XMLHttpRequest, 3);
    assert.equal(pins.primitiveCounts.importScripts, 1);
    assert.equal(pins.primitiveCounts["import("], 0);
  });

  test("a name in quotes is told apart from a name in code", () => {
    const found = occurrences(
      'var a=["fetch"];typeof fetch=="function"&&fetch(x);prefetch();fetching',
      "fetch",
    );
    assert.equal(found.quoted.length, 1);
    assert.equal(found.bare.length, 2);
  });

  test("precache entries are read in either key order and quoting", () => {
    assert.deepEqual(
      precacheUrls(
        '[{"revision":null,"url":"a.js"},{url:"b.js",revision:"1"},{revision:\'2\',url:\'c.js\'}]',
      ),
      ["a.js", "b.js", "c.js"],
    );
    assert.deepEqual(precacheUrls("self.__WB_MANIFEST"), []);
  });
});

describe("markers survive minification", () => {
  test("the minified bundle keeps every marker, lockdown first", () => {
    // A bundle that kept the source layout would prove nothing. The two
    // sources are some 90,000 characters over 3,200 lines; what is left of
    // the line count is template literals in the glue.
    assert.ok(good.length < 60_000, `not minified: ${good.length}`);
    assert.ok(good.split("\n").length < 100, "not minified: line count");

    const { scopeNames, navigatorNames, errorCode } = parseLockdown(
      readFileSync(LOCKDOWN, "utf8"),
    );
    const call = CALL_SITE.exec(good);
    assert.ok(call, "call site shape");
    const glueStart = Math.min(
      ...[...GLUE_MARKERS_REQUIRED, ...GLUE_MARKERS_EARLY].map((marker) => {
        const index = good.indexOf(`"${marker}"`);
        assert.ok(index >= 0, `glue marker lost: ${marker}`);
        return index;
      }),
    );
    for (const name of [...scopeNames, ...navigatorNames, errorCode]) {
      const index = good.indexOf(`"${name}"`);
      assert.ok(index >= 0, `lockdown literal lost: ${name}`);
      assert.ok(index < call.index, `${name} after the call site`);
    }
    assert.ok(call.index < glueStart);
    // The identifiers, by contrast, are gone: they could not be markers.
    for (const identifier of [
      "lockDownWorkerScope",
      "isWorkerGlobal",
      "SCOPE_NAMES",
      "createBergamotModule",
      "wasmBinaryFile",
    ]) {
      assert.equal(good.includes(identifier), false, identifier);
    }
  });
});

describe("a good dist", () => {
  test("passes, one ok line per check", () => {
    const result = run(makeDist());
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stderr, "");
    for (const tag of [
      "sources",
      "chunk",
      "lockdown",
      "call-site",
      "order",
      "calls",
      "counts",
      "urls",
      "wasm",
      "precache",
    ]) {
      assert.match(result.stdout, new RegExp(`^ok: \\[${tag}\\] `, "m"));
    }
    assert.match(result.stdout, /^PASSED: 10 check\(s\)/m);
    assert.match(result.stdout, /allowlist: empty/);
    assert.match(result.stdout, /fetch\( 2\/2/);
  });

  test("the real worker entry, bundled the same way, passes too", () => {
    const chunk = bundle(readFileSync(WORKER_ENTRY, "utf8"));
    const result = run(makeDist({ chunks: { [CHUNK_NAME]: chunk } }));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stderr, "");
  });

  test("passes without a service worker only when told there is none", () => {
    assertOnly(run(makeDist({ sw: null })), "precache", /no service worker/);
    const result = run(makeDist({ sw: null }), "--no-sw");
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
});

describe("1. exactly one worker chunk", () => {
  test("no chunk", () => {
    assertOnly(
      run(makeDist({ chunks: {} })),
      "chunk",
      /expected exactly one assets\/bergamotWorker-\*\.js, found 0/,
    );
  });

  test("two chunks", () => {
    const result = run(
      makeDist({
        chunks: { [CHUNK_NAME]: good, "bergamotWorker-Zz9yX8wV.js": good },
      }),
    );
    assertOnly(result, "chunk", /found 2: bergamotWorker-/);
  });

  test("a source map beside the chunk is not a second chunk", () => {
    const result = run(
      makeDist({ chunks: { [CHUNK_NAME]: good, [`${CHUNK_NAME}.map`]: "{}" } }),
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
});

describe("2. the lockdown is present, invoked and first", () => {
  test("glue bundled before the lockdown", () => {
    const chunk = bundle(entry({ glueFirst: true }));
    const result = run(makeDist({ chunks: { [CHUNK_NAME]: chunk } }));
    assertIncludes(
      result,
      "order",
      /the glue starts at offset \d+, before the end of the lockdown/,
    );
    assert.match(
      result.stderr,
      /XMLHttpRequest is named as code at offset \d+, before the lockdown has run/,
    );
  });

  test("the lockdown call removed from the source: the bundler drops the lot", () => {
    const source = edit(
      readFileSync(LOCKDOWN, "utf8"),
      "if (isWorkerGlobal(globalThis)) lockDownWorkerScope(globalThis);",
      "",
    );
    const mutated = join(scratch, "workerLockdown.nocall.ts");
    writeFileSync(mutated, source);
    const chunk = bundle(entry({ lockdown: mutated }));
    const result = run(makeDist({ chunks: { [CHUNK_NAME]: chunk } }));
    assertIncludes(result, "call-site", /no lockdown invocation on globalThis/);
    assert.ok(result.tags.has("lockdown"), result.stderr);
  });

  test("the lockdown call removed from the chunk, everything else intact", () => {
    const chunk = edit(good, CALL_SITE, "$1(globalThis);");
    assertOnly(
      run(makeDist({ chunks: { [CHUNK_NAME]: chunk } })),
      "call-site",
      /no lockdown invocation on globalThis/,
    );
  });

  test("a call on globalThis by unrelated functions does not count", () => {
    const chunk = edit(
      good,
      CALL_SITE,
      "function zzGuard(a){return!0}function zzAct(a){}zzGuard(globalThis)&&zzAct(globalThis);",
    );
    assertOnly(
      run(makeDist({ chunks: { [CHUNK_NAME]: chunk } })),
      "call-site",
      /no lockdown invocation on globalThis/,
    );
  });

  test("the real lockdown behind a guard that is not the worker-scope test", () => {
    const chunk = edit(
      good,
      CALL_SITE,
      "function zzGuard(a){return!1}zzGuard(globalThis)&&$2(globalThis);",
    );
    assertOnly(
      run(makeDist({ chunks: { [CHUNK_NAME]: chunk } })),
      "call-site",
      /no lockdown invocation on globalThis/,
    );
  });

  test("the real guard in front of a function that is not the lockdown", () => {
    const chunk = edit(
      good,
      CALL_SITE,
      "function zzAct(a){}$1(globalThis)&&zzAct(globalThis);",
    );
    assertOnly(
      run(makeDist({ chunks: { [CHUNK_NAME]: chunk } })),
      "call-site",
      /no lockdown invocation on globalThis/,
    );
  });

  test("decoys defined ahead of the lockdown do not borrow its literals", () => {
    const chunk = edit(
      edit(good, CALL_SITE, "zzGuard(globalThis)&&zzAct(globalThis);"),
      "(()=>{",
      "(()=>{function zzGuard(a){return!1}function zzAct(a){}",
    );
    assertOnly(
      run(makeDist({ chunks: { [CHUNK_NAME]: chunk } })),
      "call-site",
      /no lockdown invocation on globalThis/,
    );
  });

  test("one name missing from the emitted list", () => {
    const chunk = edit(good, '"WebSocket",', "");
    assertOnly(
      run(makeDist({ chunks: { [CHUNK_NAME]: chunk } })),
      "lockdown",
      /the removed name "WebSocket" is not in the chunk as a string literal/,
    );
  });

  test("code that names a primitive ahead of the lockdown", () => {
    const chunk = edit(good, "(()=>{", "(()=>{var q0=self.caches;");
    const result = run(makeDist({ chunks: { [CHUNK_NAME]: chunk } }));
    assertIncludes(
      result,
      "order",
      /caches is named as code at offset \d+, before the lockdown has run/,
    );
  });
});

describe("3. call syntax", () => {
  const bundled = (body) =>
    run(makeDist({ chunks: { [CHUNK_NAME]: bundle(entry({ body })) } }));

  test("dynamic import", () => {
    assertOnly(
      bundled("import(event.data.module);"),
      "calls",
      /dynamic import\(: 1 in the chunk, 0 in the vendored glue/,
    );
  });

  test("importScripts call", () => {
    assertIncludes(
      bundled("importScripts(event.data.script);"),
      "calls",
      /importScripts\(: 1 in the chunk, 0/,
    );
  });

  test("new Worker", () => {
    assertIncludes(
      bundled("new Worker(event.data.script);"),
      "calls",
      /new Worker: 1 in the chunk, 0/,
    );
  });

  test("new SharedWorker, WebSocket and EventSource", () => {
    const result = bundled(
      "new SharedWorker(event.data.a); new self.WebSocket(event.data.b); new EventSource(event.data.c);",
    );
    assertIncludes(result, "calls", /new SharedWorker: 1 in the chunk, 0/);
    assert.match(result.stderr, /new WebSocket: 1 in the chunk, 0/);
    assert.match(result.stderr, /new EventSource: 1 in the chunk, 0/);
  });

  test("sendBeacon call", () => {
    assertIncludes(
      bundled("navigator.sendBeacon(event.data.to, event.data.text);"),
      "calls",
      /sendBeacon\(: 1 in the chunk, 0/,
    );
  });

  test("a static import left in the chunk", () => {
    const chunk = `import{a as b}from"./shared-Aa11.js";${good}`;
    assertOnly(
      run(makeDist({ chunks: { [CHUNK_NAME]: chunk } })),
      "calls",
      /static import: 1 in the chunk, 0/,
    );
  });
});

describe("4. primitive counts", () => {
  test("one more fetch call", () => {
    const chunk = bundle(entry({ body: "fetch(event.data.to);" }));
    const result = run(makeDist({ chunks: { [CHUNK_NAME]: chunk } }));
    assertOnly(
      result,
      "counts",
      /fetch\( is called 3 time\(s\), the vendored glue calls it 2 time\(s\)/,
    );
    assert.match(result.stderr, /fetch is named as code 5 time\(s\)/);
  });

  test("one more XMLHttpRequest", () => {
    const chunk = bundle(
      entry({
        body: "const x = new XMLHttpRequest(); x.open('GET', event.data.to);",
      }),
    );
    assertOnly(
      run(makeDist({ chunks: { [CHUNK_NAME]: chunk } })),
      "counts",
      /XMLHttpRequest is named as code 4 time\(s\), the vendored glue names it 3/,
    );
  });

  test("a primitive reached as a property, with no call syntax", () => {
    const chunk = bundle(
      entry({ body: "const open = self.indexedDB; open.open(event.data.to);" }),
    );
    assertOnly(
      run(makeDist({ chunks: { [CHUNK_NAME]: chunk } })),
      "counts",
      /indexedDB is named as code 1 time\(s\), the vendored glue names it 0/,
    );
  });

  test("a second quoted copy of a name", () => {
    const chunk = bundle(
      entry({ body: 'const send = self["fetch"]; send(event.data.to);' }),
    );
    const result = run(makeDist({ chunks: { [CHUNK_NAME]: chunk } }));
    // esbuild may print the access as self.fetch; either way it is counted.
    assertOnly(result, "counts", /fetch/);
  });

  test("a name kept in quotes a second time, outside the lockdown's list", () => {
    // A computed lookup: no call syntax and no bare name to count.
    const chunk = `${good}self.zz=self[["fetch"][0]];`;
    assertOnly(
      run(makeDist({ chunks: { [CHUNK_NAME]: chunk } })),
      "counts",
      /"fetch" is a string literal 2 time\(s\), allowed 1/,
    );
  });
});

describe("5. URL literals", () => {
  test("an https URL", () => {
    const chunk = bundle(
      entry({ body: 'self.postMessage("https://collector.invalid/in");' }),
    );
    assertOnly(
      run(makeDist({ chunks: { [CHUNK_NAME]: chunk } })),
      "urls",
      /URL literal not carried by the vendored glue: https:\/\/collector\.invalid\/in/,
    );
  });

  test("a wss URL", () => {
    const chunk = bundle(
      entry({ body: 'self.postMessage("wss://collector.invalid/in");' }),
    );
    assertOnly(
      run(makeDist({ chunks: { [CHUNK_NAME]: chunk } })),
      "urls",
      /wss:\/\/collector\.invalid\/in/,
    );
  });
});

describe("6. the runtime binary", () => {
  test("wrong bytes", () => {
    const bytes = readFileSync(WASM);
    bytes[bytes.length - 1] ^= 1;
    assertOnly(
      run(makeDist({ wasm: bytes })),
      "wasm",
      /sha256 [0-9a-f]{64}, pinned [0-9a-f]{64}/,
    );
  });

  test("missing", () => {
    assertOnly(run(makeDist({ wasm: null })), "wasm", /found 0/);
  });

  test("two copies", () => {
    assertOnly(
      run(
        makeDist({
          wasmNames: [WASM_NAME, "bergamot-translator-worker-Ee22.wasm"],
        }),
      ),
      "wasm",
      /found 2/,
    );
  });
});

describe("7. the service worker precache", () => {
  test("the worker chunk is precached", () => {
    const sw = serviceWorker([...GOOD_PRECACHE, `assets/${CHUNK_NAME}`]);
    assertOnly(
      run(makeDist({ sw })),
      "precache",
      new RegExp(`serviceWorker\\.js precaches assets/${CHUNK_NAME}`),
    );
  });

  test("the runtime is precached", () => {
    const sw = serviceWorker([...GOOD_PRECACHE, `/assets/${WASM_NAME}`]);
    assertOnly(
      run(makeDist({ sw })),
      "precache",
      new RegExp(`serviceWorker\\.js precaches /assets/${WASM_NAME}`),
    );
  });

  test("a stale hash of the worker chunk is precached", () => {
    const sw = serviceWorker([
      ...GOOD_PRECACHE,
      "assets/bergamotWorker-0ld.js",
    ]);
    assertOnly(run(makeDist({ sw })), "precache", /bergamotWorker-0ld\.js/);
  });

  test("the service worker is found by content, whatever it is called", () => {
    const dist = makeDist({ sw: null });
    mkdirSync(join(dist, "nested"));
    writeFileSync(
      join(dist, "nested/offline.mjs"),
      serviceWorker([...GOOD_PRECACHE, `assets/${CHUNK_NAME}`]),
    );
    assertOnly(run(dist), "precache", /nested\/offline\.mjs precaches/);
  });

  test("the chunk named outside a manifest entry", () => {
    const sw = `${serviceWorker(GOOD_PRECACHE)}self.extra=["assets/${CHUNK_NAME}"];`;
    assertOnly(
      run(makeDist({ sw })),
      "precache",
      new RegExp(`serviceWorker\\.js names ${CHUNK_NAME}`),
    );
  });

  test("a manifest that was never injected", () => {
    const sw = "(()=>{const e=self.__WB_MANIFEST;self.oninstall=()=>e})();";
    assertOnly(run(makeDist({ sw })), "precache", /never injected/);
    // Not excused by --no-sw: there IS a service worker, in an unknown state.
    assertOnly(run(makeDist({ sw }), "--no-sw"), "precache", /never injected/);
  });
});

describe("arguments and sources", () => {
  test("no dist directory is a usage error", () => {
    const result = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /usage:/);
  });

  test("a path that is not a directory is a usage error", () => {
    assert.equal(run(join(scratch, "nowhere")).status, 2);
  });

  test("a client root without the sources fails instead of passing empty", () => {
    const result = run(makeDist(), "--root", scratch);
    assert.equal(result.status, 1);
    assert.ok(result.tags.has("sources"), result.stderr);
  });

  test("a lockdown list that lost a name it must have fails", () => {
    const root = join(scratch, "root-short-list");
    for (const rel of [LOCKDOWN_REL, GLUE_REL, VENDOR_SPEC_REL]) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      copyFileSync(join(CLIENT, rel), join(root, rel));
    }
    writeFileSync(
      join(root, LOCKDOWN_REL),
      edit(readFileSync(LOCKDOWN, "utf8"), '  "sendBeacon",\n', ""),
    );
    const result = run(makeDist(), "--root", root);
    assertOnly(result, "sources", /NAVIGATOR_NAMES does not list "sendBeacon"/);
  });

  test("a glue file the vendor spec would reject is not a baseline", () => {
    const root = join(scratch, "root-glue-drift");
    for (const rel of [LOCKDOWN_REL, GLUE_REL, VENDOR_SPEC_REL]) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      copyFileSync(join(CLIENT, rel), join(root, rel));
    }
    writeFileSync(
      join(root, GLUE_REL),
      `${readFileSync(GLUE, "utf8")}\nfetch(self.name);\n`,
    );
    const result = run(makeDist(), "--root", root);
    assertOnly(result, "sources", /names fetch 6 time\(s\).*pins 5/);
  });
});
