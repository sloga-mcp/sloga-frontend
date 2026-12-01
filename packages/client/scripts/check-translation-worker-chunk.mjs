/**
 * Built translation worker gate.
 *
 * The translation worker is handed decrypted message text. Its first import,
 * components/common/lib/deviceTranslation/workerLockdown.ts, removes every
 * network, code-loading and storage primitive from the worker scope before
 * the vendored WebAssembly glue evaluates. Specs pin that order in the
 * SOURCE. They say nothing about what the bundler emitted: a bundler may
 * reorder modules, drop a side-effect import, split the lockdown into another
 * chunk or inject code of its own. This script reads the BUILT chunk.
 *
 *   node check-translation-worker-chunk.mjs <distDir> [--no-sw]
 *                                           [--root <client-root>]
 *
 * It passes only when all of these hold:
 *  1. [chunk]     exactly one assets/bergamotWorker-*.js exists;
 *  2. [lockdown]  every name the lockdown removes is in the chunk as a string
 *                 literal, and so is its error code;
 *     [call-site] the lockdown is invoked on the global scope, by the function
 *                 that reads those lists (so it was not tree-shaken);
 *     [order]     all of that sits before the first byte of the glue, and no
 *                 primitive is named as code before the lockdown has run;
 *  3. [calls]     no dynamic import(), no static import, no importScripts(),
 *                 sendBeacon() or `new` of a network or worker constructor
 *                 beyond what the vendored glue itself contains;
 *  4. [counts]    no removed primitive is named more often than the vendored
 *                 glue names it (as code) plus the lockdown's own list (as a
 *                 string), and fetch( is not called more often than in the glue;
 *  5. [urls]      no http(s)/ws(s)/ftp URL literal outside the ones the
 *                 vendored glue carries;
 *  6. [wasm]      exactly one assets/bergamot-translator-worker-*.wasm exists
 *                 and has the sha256 pinned in vendor/vendor.test.ts;
 *  7. [precache]  no service worker precache manifest in the dist lists the
 *                 chunk or the runtime. The service worker is found by
 *                 content. A dist without one fails unless --no-sw is given.
 *
 * Nothing is pinned here. The removed names and the error code are read from
 * workerLockdown.ts, the allowed counts and URLs from the vendored glue, and
 * the runtime hash from vendor.test.ts, so this gate cannot drift from them.
 *
 * Limits. This is a text scan, not a parser: call syntax inside a string
 * literal counts as a call (it fails closed), and a primitive reached through
 * a computed name (self["fe" + "tch"]) is not seen. The second is what the
 * lockdown itself is for: at run time the property is gone.
 *
 * Exit 0 = every check passed; 1 = at least one check failed (each failure is
 * a `FAIL:` line on stderr); 2 = bad arguments. Judge it by exit status.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DT_REL = "components/common/lib/deviceTranslation";
export const LOCKDOWN_REL = `${DT_REL}/workerLockdown.ts`;
export const GLUE_REL = `${DT_REL}/vendor/bergamot-translator.js`;
export const VENDOR_SPEC_REL = `${DT_REL}/vendor/vendor.test.ts`;

export const CHUNK_PATTERN = /^bergamotWorker-[^/]*\.js$/;
export const WASM_PATTERN = /^bergamot-translator-worker-[^/]*\.wasm$/;

/**
 * String literals from the glue that locate it in the chunk. Literals, not
 * identifiers: a minifier renames every identifier and leaves these alone.
 *
 * The required ones are used by live code (the binary's file name and a
 * thrown message), so no tree-shaker can drop them. The early ones sit in the
 * first lines of the glue and pull the measured start closer to its first
 * byte, but one of them initialises a variable nothing reads, which a bundler
 * is free to remove, so their absence is not a failure.
 */
export const GLUE_MARKERS_REQUIRED = [
  "bergamot-translator-worker.wasm",
  "both async and sync fetching of the wasm failed",
];
export const GLUE_MARKERS_EARLY = ["v0.4.5+4917c11", "./this.program"];

/** Names that must be in the lockdown's lists, so a failed parse is not a pass. */
const SCOPE_FLOOR = [
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "importScripts",
  "Worker",
  "SharedWorker",
];
const NAVIGATOR_FLOOR = ["sendBeacon"];

/** Constructors whose `new` opens a channel or starts an unrestricted scope. */
const CONSTRUCTORS = [
  "Worker",
  "SharedWorker",
  "WebSocket",
  "WebSocketStream",
  "EventSource",
  "WebTransport",
  "RTCPeerConnection",
  "BroadcastChannel",
];

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const countMatches = (text, pattern) => [...text.matchAll(pattern)].length;

/**
 * The call syntax this gate looks for. Each is allowed as often as it occurs
 * in the vendored glue file, which today is never.
 */
export function callPatterns() {
  const patterns = [
    ["dynamic import(", /(?<![\w$.])import\s*\(/g],
    [
      "static import",
      /(?<![\w$.])import\s*(?:["'`{*]|[\w$]+\s*,|[\w$]+\s+from\s*["'`])/g,
    ],
    ["re-export from", /(?<![\w$.])export\s*(?:\{[^}]*\}|\*)\s*from\s*["'`]/g],
    ["importScripts(", /(?<![\w$])importScripts\s*\(/g],
    ["sendBeacon(", /(?<![\w$])sendBeacon\s*\(/g],
  ];
  for (const name of CONSTRUCTORS) {
    patterns.push([
      `new ${name}`,
      new RegExp(
        `(?<![\\w$])new\\s+(?:[\\w$]+\\s*\\.\\s*)*${escapeRegExp(name)}(?![\\w$])`,
        "g",
      ),
    ]);
  }
  return patterns;
}

const FETCH_CALL = /(?<![\w$])fetch\s*\(/g;
const URL_LITERAL = /\b(?:https?|wss?|ftp):\/\/[^\s"'`)<>\\]*/gi;

/** Reads the removed names and the error code out of workerLockdown.ts. */
export function parseLockdown(source) {
  // The lists carry explanatory line comments between their entries.
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  const list = (name) => {
    const found = new RegExp(
      `const ${name}\\b[^=]*=\\s*\\[([\\s\\S]*?)\\];`,
    ).exec(code);
    if (!found) return [];
    return [...found[1].matchAll(/"([^"\\]+)"/g)].map((entry) => entry[1]);
  };
  const errorCode = /export const LOCKDOWN_INCOMPLETE\s*=\s*"([^"\\]+)"/.exec(
    code,
  );
  return {
    scopeNames: list("SCOPE_NAMES"),
    navigatorNames: list("NAVIGATOR_NAMES"),
    errorCode: errorCode ? errorCode[1] : null,
  };
}

/** Reads the pinned runtime hash and primitive counts out of vendor.test.ts. */
export function parseVendorPins(source) {
  const hash = /const WASM_SHA256\s*=\s*"([0-9a-f]{64})"/.exec(source);
  const block = /const PRIMITIVE_COUNTS[^=]*=\s*\{([\s\S]*?)\};/.exec(source);
  const counts = {};
  if (block) {
    for (const entry of block[1].matchAll(
      /^\s*(?:"([^"]+)"|([\w$]+))\s*:\s*(\d+)\s*,?\s*$/gm,
    )) {
      counts[entry[1] ?? entry[2]] = Number(entry[3]);
    }
  }
  return { wasmSha256: hash ? hash[1] : null, primitiveCounts: counts };
}

/**
 * Where `name` occurs as a whole word, split into string literals holding
 * exactly the name ("fetch") and everything else (fetch(...), typeof fetch,
 * self.fetch). Only the second kind can reach the primitive.
 */
export function occurrences(text, name) {
  const pattern = new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`, "g");
  const quoted = [];
  const bare = [];
  for (const found of text.matchAll(pattern)) {
    const before = text[found.index - 1];
    const after = text[found.index + name.length];
    const isQuote = before === '"' || before === "'" || before === "`";
    (isQuote && after === before ? quoted : bare).push(found.index);
  }
  return { quoted, bare };
}

/** Offset of `value` as a complete string literal, or -1. */
function literalIndex(text, value) {
  for (const quote of ['"', "'", "`"]) {
    const index = text.indexOf(`${quote}${value}${quote}`);
    if (index >= 0) return index;
  }
  return -1;
}

/** Offset of the definition of a (minified) function name before `limit`. */
function definitionIndex(text, name, limit) {
  const pattern = new RegExp(
    `(?<![\\w$.])(?:function\\s+${escapeRegExp(name)}\\s*\\(|${escapeRegExp(
      name,
    )}\\s*=\\s*(?:function\\b|\\(|[\\w$]+\\s*=>))`,
    "g",
  );
  let last = -1;
  for (const found of text.matchAll(pattern)) {
    if (found.index < limit) last = found.index;
  }
  return last;
}

/**
 * The text of the function defined at `start`: up to the next function
 * declaration or to `limit`, whichever comes first. Neither lockdown function
 * holds a nested declaration, and stopping there keeps a function defined
 * earlier in the chunk from borrowing the literals of the ones after it.
 */
function functionText(text, start, limit) {
  const next = text.indexOf("function", start + "function".length);
  return text.slice(start, next < 0 ? limit : Math.min(next, limit));
}

/**
 * The module-level statement `if (isWorkerGlobal(globalThis))
 * lockDownWorkerScope(globalThis);` as a minifier writes it. Both calls take
 * the global object by name, which no minifier renames.
 */
const CALL_SITE =
  /(?<![\w$.])([\w$]+)\(globalThis\)\s*&&\s*([\w$]+)\(globalThis\)|(?<![\w$])if\s*\(\s*([\w$]+)\(globalThis\)\s*\)\s*\{?\s*([\w$]+)\(globalThis\)/g;

/** Every .js/.mjs file under `dir`, as paths relative to it. */
function listScripts(dir, base = dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) listScripts(path, base, found);
    else if (/\.m?js$/.test(entry.name)) {
      found.push(relative(base, path).split("\\").join("/"));
    }
  }
  return found;
}

/** URLs of the precache manifest entries in a service worker's text. */
export function precacheUrls(text) {
  const value = `(?:null|"[^"]*"|'[^']*')`;
  const url = `(?:"([^"]*)"|'([^']*)')`;
  const key = (name) => `["']?${name}["']?\\s*:\\s*`;
  const pattern = new RegExp(
    `\\{\\s*(?:${key("revision")}${value}\\s*,\\s*${key("url")}${url}|${key(
      "url",
    )}${url}\\s*,\\s*${key("revision")}${value})\\s*\\}`,
    "g",
  );
  return [...text.matchAll(pattern)].map(
    (entry) => entry[1] ?? entry[2] ?? entry[3] ?? entry[4],
  );
}

/**
 * Runs every check. Returns the lines to print and the failures; reads
 * nothing but the dist directory and the three source files named above.
 */
export function checkDist(distDir, { clientRoot, noSw = false }) {
  const ok = [];
  const failures = [];
  const pass = (tag, text) => ok.push(`ok: [${tag}] ${text}`);
  const fail = (tag, text) => failures.push(`FAIL: [${tag}] ${text}`);

  // ---- the sources this gate derives its expectations from ----------------
  const read = (rel) => {
    try {
      return readFileSync(join(clientRoot, rel), "utf8");
    } catch {
      fail("sources", `cannot read ${rel} under ${clientRoot}`);
      return null;
    }
  };
  const lockdownSource = read(LOCKDOWN_REL);
  const glueSource = read(GLUE_REL);
  const vendorSpec = read(VENDOR_SPEC_REL);

  const lockdown =
    lockdownSource === null ? null : parseLockdown(lockdownSource);
  if (lockdown) {
    for (const name of SCOPE_FLOOR) {
      if (!lockdown.scopeNames.includes(name)) {
        fail("sources", `${LOCKDOWN_REL}: SCOPE_NAMES does not list "${name}"`);
      }
    }
    for (const name of NAVIGATOR_FLOOR) {
      if (!lockdown.navigatorNames.includes(name)) {
        fail(
          "sources",
          `${LOCKDOWN_REL}: NAVIGATOR_NAMES does not list "${name}"`,
        );
      }
    }
    if (lockdown.errorCode === null) {
      fail("sources", `${LOCKDOWN_REL}: LOCKDOWN_INCOMPLETE not found`);
    }
  }

  const pins = vendorSpec === null ? null : parseVendorPins(vendorSpec);
  if (pins && pins.wasmSha256 === null) {
    fail("sources", `${VENDOR_SPEC_REL}: WASM_SHA256 not found`);
  }
  if (glueSource !== null) {
    for (const marker of [...GLUE_MARKERS_REQUIRED, ...GLUE_MARKERS_EARLY]) {
      if (literalIndex(glueSource, marker) < 0) {
        fail(
          "sources",
          `${GLUE_REL} no longer contains the marker string "${marker}"`,
        );
      }
    }
    // The vendor spec pins how often the glue file names each primitive.
    // Counting here the way it counts ties the two together: a glue file
    // that spec would reject is not a baseline.
    if (pins) {
      for (const name of ["fetch", "XMLHttpRequest", "importScripts"]) {
        const pinned = pins.primitiveCounts[name];
        const actual = glueSource.split(name).length - 1;
        if (pinned === undefined) {
          fail("sources", `${VENDOR_SPEC_REL}: no pinned count for ${name}`);
        } else if (pinned !== actual) {
          fail(
            "sources",
            `${GLUE_REL} names ${name} ${actual} time(s), ${VENDOR_SPEC_REL} pins ${pinned}`,
          );
        }
      }
    }
  }
  const sourcesOk = failures.length === 0;
  if (sourcesOk) {
    pass(
      "sources",
      `${lockdown.scopeNames.length} scope names, ${lockdown.navigatorNames.length} navigator names, error code "${lockdown.errorCode}", runtime sha256 ${pins.wasmSha256}`,
    );
  }

  // ---- 1. exactly one worker chunk ------------------------------------------
  const assetsDir = join(distDir, "assets");
  const assets = existsSync(assetsDir) ? readdirSync(assetsDir).sort() : [];
  const chunks = assets.filter((name) => CHUNK_PATTERN.test(name));
  const wasms = assets.filter((name) => WASM_PATTERN.test(name));

  let chunk = null;
  if (chunks.length === 1) {
    chunk = readFileSync(join(assetsDir, chunks[0]), "utf8");
    pass("chunk", `assets/${chunks[0]} (${chunk.length} chars)`);
  } else {
    fail(
      "chunk",
      `expected exactly one assets/bergamotWorker-*.js, found ${chunks.length}${
        chunks.length ? `: ${chunks.join(", ")}` : ""
      }`,
    );
  }

  if (chunk !== null && sourcesOk) {
    const names = [...lockdown.scopeNames, ...lockdown.navigatorNames];
    const before = failures.length;

    // ---- 2. the lockdown is there, is invoked, and comes first -------------
    let lockdownEnd = -1;
    for (const name of names) {
      const index = literalIndex(chunk, name);
      if (index < 0) {
        fail(
          "lockdown",
          `the removed name "${name}" is not in the chunk as a string literal`,
        );
      }
      lockdownEnd = Math.max(lockdownEnd, index);
    }
    const codeIndex = literalIndex(chunk, lockdown.errorCode);
    if (codeIndex < 0) {
      fail(
        "lockdown",
        `the error code "${lockdown.errorCode}" is not in the chunk as a string literal`,
      );
    }
    lockdownEnd = Math.max(lockdownEnd, codeIndex);
    if (failures.length === before) {
      pass(
        "lockdown",
        `all ${names.length} removed names and "${lockdown.errorCode}" are string literals in the chunk`,
      );
    }

    // The call must be made by the function that reads the navigator and by
    // way of the worker-scope test, so an unrelated f(globalThis)&&g(globalThis)
    // elsewhere in the worker cannot stand in for it.
    let callIndex = -1;
    let callEnd = -1;
    for (const found of chunk.matchAll(CALL_SITE)) {
      const guard = found[1] ?? found[3];
      const action = found[2] ?? found[4];
      const guardAt = definitionIndex(chunk, guard, found.index);
      const actionAt = definitionIndex(chunk, action, found.index);
      if (guardAt < 0 || actionAt < 0) continue;
      const guardBody = functionText(chunk, guardAt, found.index);
      const actionBody = functionText(chunk, actionAt, found.index);
      if (literalIndex(guardBody, "WorkerGlobalScope") < 0) continue;
      if (literalIndex(actionBody, "navigator") < 0) continue;
      callIndex = found.index;
      callEnd = found.index + found[0].length;
      break;
    }
    if (callIndex < 0) {
      const near = chunk.indexOf("WorkerGlobalScope");
      fail(
        "call-site",
        `no lockdown invocation on globalThis found (expected guard(globalThis)&&lockdown(globalThis))${
          near < 0
            ? "; the chunk does not mention WorkerGlobalScope at all"
            : `; text near WorkerGlobalScope: ${JSON.stringify(
                chunk.slice(Math.max(0, near - 60), near + 140),
              )}`
        }`,
      );
    } else {
      pass(
        "call-site",
        `lockdown invoked on globalThis at offset ${callIndex}: ${chunk.slice(
          callIndex,
          callEnd,
        )}`,
      );
      lockdownEnd = Math.max(lockdownEnd, callIndex);
    }

    let glueStart = -1;
    const orderBefore = failures.length;
    for (const marker of GLUE_MARKERS_REQUIRED) {
      if (literalIndex(chunk, marker) < 0) {
        fail("order", `the glue marker "${marker}" is not in the chunk`);
      }
    }
    for (const marker of [...GLUE_MARKERS_REQUIRED, ...GLUE_MARKERS_EARLY]) {
      const index = literalIndex(chunk, marker);
      if (index >= 0 && (glueStart < 0 || index < glueStart)) glueStart = index;
    }
    if (glueStart >= 0 && lockdownEnd >= glueStart) {
      fail(
        "order",
        `the glue starts at offset ${glueStart}, before the end of the lockdown at offset ${lockdownEnd}`,
      );
    }
    if (callIndex >= 0) {
      for (const name of names) {
        const first = occurrences(chunk, name).bare[0];
        if (first !== undefined && first < callEnd) {
          fail(
            "order",
            `${name} is named as code at offset ${first}, before the lockdown has run (offset ${callIndex})`,
          );
        }
      }
    }
    if (failures.length === orderBefore && callIndex >= 0) {
      pass(
        "order",
        `lockdown ends at offset ${lockdownEnd}, glue starts at offset ${glueStart}, no primitive is named as code before the lockdown call`,
      );
    }

    // ---- 3. call syntax ----------------------------------------------------
    const callsBefore = failures.length;
    for (const [label, pattern] of callPatterns()) {
      const allowed = countMatches(glueSource, pattern);
      const actual = countMatches(chunk, pattern);
      if (actual > allowed) {
        fail(
          "calls",
          `${label}: ${actual} in the chunk, ${allowed} in the vendored glue`,
        );
      }
    }
    if (failures.length === callsBefore) {
      pass(
        "calls",
        `no dynamic or static import, importScripts(), sendBeacon() or new ${CONSTRUCTORS.join(
          "/",
        )} beyond the vendored glue`,
      );
    }

    // ---- 4. primitive counts ----------------------------------------------
    const countsBefore = failures.length;
    const summary = [];
    for (const name of names) {
      const inGlue = occurrences(glueSource, name);
      const inChunk = occurrences(chunk, name);
      // The lockdown lists each name once, as a string.
      const quotedAllowed = inGlue.quoted.length + 1;
      if (inChunk.bare.length > inGlue.bare.length) {
        fail(
          "counts",
          `${name} is named as code ${inChunk.bare.length} time(s), the vendored glue names it ${inGlue.bare.length} time(s)`,
        );
      }
      if (inChunk.quoted.length > quotedAllowed) {
        fail(
          "counts",
          `"${name}" is a string literal ${inChunk.quoted.length} time(s), allowed ${quotedAllowed} (glue ${inGlue.quoted.length} + lockdown 1)`,
        );
      }
      if (inGlue.bare.length > 0 || inChunk.bare.length > 0) {
        summary.push(`${name} ${inChunk.bare.length}/${inGlue.bare.length}`);
      }
    }
    const fetchAllowed = countMatches(glueSource, FETCH_CALL);
    const fetchActual = countMatches(chunk, FETCH_CALL);
    if (fetchActual > fetchAllowed) {
      fail(
        "counts",
        `fetch( is called ${fetchActual} time(s), the vendored glue calls it ${fetchAllowed} time(s)`,
      );
    }
    summary.push(`fetch( ${fetchActual}/${fetchAllowed}`);
    if (failures.length === countsBefore) {
      pass(
        "counts",
        `as code, chunk/glue: ${summary.join(", ")}; every other removed name appears only in the lockdown's list`,
      );
    }

    // ---- 5. URL literals ---------------------------------------------------
    const allowedUrls = [...new Set(glueSource.match(URL_LITERAL) ?? [])];
    const strangers = [...new Set(chunk.match(URL_LITERAL) ?? [])].filter(
      (url) => !allowedUrls.includes(url),
    );
    for (const url of strangers) {
      fail("urls", `URL literal not carried by the vendored glue: ${url}`);
    }
    if (strangers.length === 0) {
      pass(
        "urls",
        `no URL literal outside the vendored glue's own (allowlist: ${
          allowedUrls.length ? allowedUrls.join(" ") : "empty"
        })`,
      );
    }
  } else if (chunk !== null) {
    fail("sources", "the chunk was not checked: nothing to check it against");
  }

  // ---- 6. the runtime binary -----------------------------------------------
  if (wasms.length !== 1) {
    fail(
      "wasm",
      `expected exactly one assets/bergamot-translator-worker-*.wasm, found ${wasms.length}${
        wasms.length ? `: ${wasms.join(", ")}` : ""
      }`,
    );
  } else if (pins && pins.wasmSha256 !== null) {
    const actual = sha256(readFileSync(join(assetsDir, wasms[0])));
    if (actual === pins.wasmSha256) {
      pass("wasm", `assets/${wasms[0]} sha256 ${actual}`);
    } else {
      fail(
        "wasm",
        `assets/${wasms[0]} sha256 ${actual}, pinned ${pins.wasmSha256}`,
      );
    }
  }

  // ---- 7. the service worker precache --------------------------------------
  const forbidden = [...chunks, ...wasms];
  const workers = [];
  let uninjected = null;
  for (const rel of listScripts(distDir)) {
    if (chunks.some((name) => rel === `assets/${name}`)) continue;
    const text = readFileSync(join(distDir, rel), "utf8");
    const urls = precacheUrls(text);
    if (urls.length > 0) workers.push({ rel, text, urls });
    else if (text.includes("__WB_MANIFEST")) uninjected = rel;
  }
  if (workers.length === 0) {
    if (uninjected !== null) {
      fail(
        "precache",
        `${uninjected} still holds __WB_MANIFEST: the precache manifest was never injected`,
      );
    } else if (noSw) {
      pass("precache", "no service worker in the dist (--no-sw)");
    } else {
      fail(
        "precache",
        "no service worker with a precache manifest found in the dist (pass --no-sw for a build without one)",
      );
    }
  }
  for (const worker of workers) {
    const listed = worker.urls.filter((url) => {
      const file = url.split(/[?#]/)[0].split("/").pop();
      return CHUNK_PATTERN.test(file) || WASM_PATTERN.test(file);
    });
    // A manifest in a shape the pattern above does not know would still
    // carry the hashed file name somewhere in the service worker.
    const named = forbidden.filter((name) => worker.text.includes(name));
    for (const url of listed) {
      fail("precache", `${worker.rel} precaches ${url}`);
    }
    for (const name of named) {
      if (!listed.some((url) => url.includes(name))) {
        fail("precache", `${worker.rel} names ${name}`);
      }
    }
    if (listed.length === 0 && named.length === 0) {
      pass(
        "precache",
        `${worker.rel}: ${worker.urls.length} precache entries, none is the worker chunk or the runtime`,
      );
    }
  }

  return { ok, failures };
}

function main(argv) {
  const usage =
    "usage: node check-translation-worker-chunk.mjs <distDir> [--no-sw] [--root <client-root>]";
  let distDir = null;
  let noSw = false;
  let clientRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-sw") noSw = true;
    else if (arg === "--root" && i + 1 < argv.length) clientRoot = argv[++i];
    else if (!arg.startsWith("--") && distDir === null) distDir = arg;
    else {
      console.error(`unknown argument: ${arg}\n${usage}`);
      return 2;
    }
  }
  if (distDir === null) {
    console.error(usage);
    return 2;
  }
  distDir = resolve(distDir);
  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
    console.error(`not a directory: ${distDir}\n${usage}`);
    return 2;
  }

  const { ok, failures } = checkDist(distDir, {
    clientRoot: resolve(clientRoot),
    noSw,
  });
  for (const line of ok) console.log(line);
  for (const line of failures) console.error(line);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.length} check(s) on ${distDir}`);
    return 1;
  }
  console.log(`PASSED: ${ok.length} check(s) on ${distDir}`);
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  process.exitCode = main(process.argv.slice(2));
}
