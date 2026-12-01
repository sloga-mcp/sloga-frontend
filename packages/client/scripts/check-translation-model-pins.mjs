/**
 * Language pack release gate.
 *
 * The on-device translator downloads its language packs at runtime. The
 * committed manifest, components/common/lib/deviceTranslation/packManifest.ts,
 * pins the decoded size and SHA-256 of every file, and the pack store refuses
 * anything else. So a build whose manifest names a file the download host
 * does not serve with exactly those bytes ships a translator that can never
 * install a pack. This script asks the host for every pinned file, the way
 * the pack store does, before such a build goes out.
 *
 *   node check-translation-model-pins.mjs [--base <url>] [--origin <origin>]
 *                                         [--manifest <file>]
 *
 *   --base      where the packs are served from, ending in "/". Defaults to
 *               the manifest's own baseUrl; give it to check a staging or
 *               local server.
 *   --origin    sent as the Origin request header (default
 *               https://app.sloga.gg).
 *   --manifest  a module exporting PACK_MANIFEST (default: the committed
 *               manifest).
 *
 * It passes only when all of these hold:
 *  1. [manifest]      the manifest names at least one file and every field
 *                     is well formed: a versioned name whose parts agree
 *                     with its direction, kind and hash, a positive size and
 *                     a 64 digit lowercase hash;
 *  2. [file]          for each file, GET <base><version>/<name> answers 200
 *                     without a redirect, with a body whose DECODED length
 *                     and SHA-256 are the pinned ones, and with the headers
 *                     the client and the caches in front of it depend on:
 *                       Access-Control-Allow-Origin: *
 *                       Cross-Origin-Resource-Policy: cross-origin
 *                       X-Content-Type-Options: nosniff
 *                       Cache-Control containing immutable
 *                       Content-Type: application/octet-stream
 *  3. [identity]      the same GET with Accept-Encoding: identity answers
 *                     the same way, with no Content-Encoding;
 *  4. [unknown-name]  a well-formed name the manifest does not list answers
 *                     404 with Cache-Control: no-store and without
 *                     immutable. A host that answers it with a page and a
 *                     200 lets a cache keep that page under a pack URL.
 *  5. [directory]     <base><version>/ does not answer 2xx (no listing);
 *  6. [head]          HEAD on a pinned file answers 200;
 *  7. [post]          POST on a pinned file does not answer 2xx.
 *
 * A transfer may be compressed. Like the browser, fetch decodes it, and the
 * pins describe the decoded bytes, so that is what is counted and hashed.
 * The host keeps a compressed copy beside each file and sends whichever the
 * request allows, so each file is fetched both ways: a good compressed copy
 * says nothing about the plain file next to it.
 *
 * Files are fetched one at a time and hashed as they arrive; nothing is
 * buffered. A network error, a timeout, a redirect or an unreadable body
 * fails the check it happened in: a file that could not be checked is never
 * a pass. Response bodies are never printed.
 *
 * Exit 0 = every check passed; 1 = at least one check failed (each failure is
 * a `FAIL:` line on stderr); 2 = bad arguments. Judge it by exit status.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath, pathToFileURL } from "node:url";

// A node global the shared lint config does not declare for scripts.
const { AbortController } = globalThis;

export const MANIFEST_REL =
  "components/common/lib/deviceTranslation/packManifest.ts";

/** The file name the download host serves; it refuses any other shape. */
export const NAME_PATTERN = /^[a-z]{4}\.(model|lex|vocab)\.[0-9a-f]{12}\.bin$/;
const VERSION_PATTERN = /^v[0-9]+$/;
const LANGUAGE_PATTERN = /^[a-z]{2}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const ORIGIN_PATTERN = /^[a-z][a-z0-9+.-]*:\/\/[^\s/]+$/i;
const KINDS = "lex,model,vocab";

export const DEFAULT_ORIGIN = "https://app.sloga.gg";
/** Per request. The largest file is about 32 MB. */
export const DEFAULT_TIMEOUT_MS = 120_000;

const isObject = (value) => typeof value === "object" && value !== null;
const isOk = (status) => status >= 200 && status <= 299;
const show = (value) => {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 100 ? `${text.slice(0, 100)}...` : text;
};
const directives = (value) =>
  (value ?? "").split(",").map((part) => part.trim().toLowerCase());

/** What is wrong with a base URL, or null. */
export function baseProblem(value, { httpsOnly = false } = {}) {
  if (typeof value !== "string") return "is not a string";
  let url;
  try {
    url = new URL(value);
  } catch {
    return "is not a URL";
  }
  if (url.protocol !== "https:" && (httpsOnly || url.protocol !== "http:")) {
    return httpsOnly ? "is not an https URL" : "is not an http(s) URL";
  }
  if (url.username || url.password) return "carries credentials";
  if (!value.endsWith("/") || url.search || url.hash) {
    return 'must end with "/" and carry no query or fragment';
  }
  return null;
}

/**
 * Every file the manifest names, once per name, with everything that is
 * wrong with the manifest. A file with a problem is left out of the list, so
 * the list is only meaningful when `problems` is empty.
 */
export function collectFiles(manifest) {
  const files = [];
  const problems = [];
  if (!isObject(manifest)) {
    problems.push("the manifest is not an object");
    return { version: null, baseUrl: null, packs: 0, files, problems };
  }

  const { version, baseUrl } = manifest;
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
    problems.push(`version ${show(version)} is not "v" and a number`);
  }
  const baseUrlProblem = baseProblem(baseUrl, { httpsOnly: true });
  if (baseUrlProblem) {
    problems.push(`baseUrl ${show(baseUrl)} ${baseUrlProblem}`);
  }

  const packs = Array.isArray(manifest.packs) ? manifest.packs : [];
  if (packs.length === 0) problems.push("the manifest has no packs");

  const byName = new Map();
  for (const pack of packs) {
    const lang = isObject(pack) ? pack.lang : undefined;
    if (typeof lang !== "string" || !LANGUAGE_PATTERN.test(lang)) {
      problems.push(`pack ${show(lang)}: lang is not a two letter code`);
    }
    const directions =
      isObject(pack) && Array.isArray(pack.directions) ? pack.directions : [];
    if (directions.length === 0) {
      problems.push(`pack ${show(lang)}: no directions`);
    }

    for (const direction of directions) {
      const from = isObject(direction) ? direction.from : undefined;
      const to = isObject(direction) ? direction.to : undefined;
      const where = `${show(from)} to ${show(to)}`;
      const pair =
        typeof from === "string" &&
        typeof to === "string" &&
        LANGUAGE_PATTERN.test(from) &&
        LANGUAGE_PATTERN.test(to)
          ? `${from}${to}`
          : null;
      if (pair === null) {
        problems.push(`${where}: from and to are not two letter codes`);
      }
      const list =
        isObject(direction) && Array.isArray(direction.files)
          ? direction.files
          : [];
      const kinds = list.map((file) => String(file?.kind)).sort();
      if (kinds.join(",") !== KINDS) {
        problems.push(
          `${where}: expected one model, one lex and one vocab file, found ${
            kinds.length ? kinds.join(", ") : "none"
          }`,
        );
      }

      for (const file of list) {
        const name = isObject(file) ? file.name : undefined;
        const bytes = isObject(file) ? file.bytes : undefined;
        const sha256 = isObject(file) ? file.sha256 : undefined;
        const label = `${where}: file ${show(name)}`;
        const before = problems.length;

        const hashOk = typeof sha256 === "string" && HASH_PATTERN.test(sha256);
        if (!hashOk) {
          problems.push(
            `${label}: sha256 ${show(sha256)} is not 64 lowercase hex digits`,
          );
        }
        if (!Number.isSafeInteger(bytes) || bytes <= 0) {
          problems.push(
            `${label}: bytes ${show(bytes)} is not a positive integer`,
          );
        }
        if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
          problems.push(`${label}: the name does not match ${NAME_PATTERN}`);
        } else {
          const [namePair, nameKind, nameHash] = name.split(".");
          if (pair !== null && namePair !== pair) {
            problems.push(`${label}: the name does not start with ${pair}`);
          }
          if (nameKind !== file.kind) {
            problems.push(
              `${label}: the name is not of kind ${show(file.kind)}`,
            );
          }
          if (hashOk && nameHash !== sha256.slice(0, 12)) {
            problems.push(
              `${label}: the name does not carry the first 12 digits of its sha256`,
            );
          }
        }
        if (problems.length !== before) continue;

        // The pack store fetches a URL once however often it is listed.
        const known = byName.get(name);
        if (!known) {
          const entry = { name, bytes, sha256 };
          byName.set(name, entry);
          files.push(entry);
        } else if (known.bytes !== bytes || known.sha256 !== sha256) {
          problems.push(`${label}: listed twice with different pins`);
        }
      }
    }
  }

  if (files.length === 0) problems.push("the manifest names no files");
  return { version, baseUrl, packs: packs.length, files, problems };
}

/**
 * Loads PACK_MANIFEST from a module. The committed manifest is TypeScript
 * that is plain data once its types are stripped, which node does itself. A
 * manifest that imports or loads anything at run time is refused unread:
 * this gate runs a data file, not a program.
 */
export async function loadManifest(file) {
  const source = readFileSync(file, "utf8");
  if (
    /^\s*import\b(?!\s+type\s)/m.test(source) ||
    /^\s*export\s*(?:\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\b/m.test(source) ||
    /(?<![\w$.])(?:import|require)\s*\(/.test(source)
  ) {
    throw new Error("it imports or loads other code at run time");
  }
  const loaded = await import(pathToFileURL(file).href);
  if (!isObject(loaded.PACK_MANIFEST)) {
    throw new Error("it does not export PACK_MANIFEST");
  }
  return loaded.PACK_MANIFEST;
}

/** An error as one line: its message and, for a socket error, the code. */
function describe(error) {
  const text = error instanceof Error ? error.message : String(error);
  const code = error?.cause?.code ?? error?.code;
  return code ? `${text} (${code})` : text;
}

/**
 * Runs `run(signal)` under a deadline. The signal aborts when the deadline
 * passes and again when `run` settles, which closes a transfer whose body
 * was not read to the end.
 */
async function timed(timeoutMs, run) {
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`timed out after ${timeoutMs} ms`));
      controller.abort();
    }, timeoutMs);
  });
  const running = Promise.resolve().then(() => run(controller.signal));
  // Losing the race must not leave an unhandled rejection behind.
  running.catch(() => {});
  try {
    return await Promise.race([running, expired]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** The response headers a pack must carry: name, expected value, test. */
const PACK_HEADERS = [
  ["access-control-allow-origin", "*", (value) => value === "*"],
  [
    "cross-origin-resource-policy",
    "cross-origin",
    (value) => value.toLowerCase() === "cross-origin",
  ],
  [
    "x-content-type-options",
    "nosniff",
    (value) => value.toLowerCase() === "nosniff",
  ],
  [
    "cache-control",
    "immutable",
    (value) => directives(value).includes("immutable"),
  ],
  [
    "content-type",
    "application/octet-stream",
    (value) => value.trim().toLowerCase() === "application/octet-stream",
  ],
];

/** How each file is asked for: the check's tag and the Accept-Encoding. */
const PASSES = [
  ["file", "gzip"],
  ["identity", "identity"],
];

/**
 * Checks one pack response against its pins. Returns what is wrong with it;
 * the body is hashed as it arrives and never kept.
 */
async function inspectPack(response, file, accepted) {
  if (response.status !== 200) {
    const location = response.headers.get("location");
    return {
      problems: [
        `status ${response.status}, expected 200${
          location ? ` (it redirects to ${show(location)})` : ""
        }`,
      ],
    };
  }

  const problems = [];
  if (response.redirected) problems.push("the answer came after a redirect");
  for (const [name, expected, matches] of PACK_HEADERS) {
    const value = response.headers.get(name);
    if (value === null) {
      problems.push(`${name} is missing, expected ${expected}`);
    } else if (!matches(value)) {
      problems.push(`${name} is ${show(value)}, expected ${expected}`);
    }
  }
  // Asked for the plain file, the host must not send the compressed one.
  const encoding = response.headers.get("content-encoding");
  if (
    accepted === "identity" &&
    encoding !== null &&
    encoding.trim().toLowerCase() !== "identity"
  ) {
    problems.push(`content-encoding is ${show(encoding)}, expected none`);
  }

  if (!response.body) {
    problems.push("the response has no readable body");
    return { problems };
  }
  const hash = createHash("sha256");
  const reader = response.body.getReader();
  let length = 0;
  let tooLong = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      // Like the pack store: stop at the first byte too many.
      if (length > file.bytes) {
        tooLong = true;
        break;
      }
      hash.update(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }

  if (tooLong) {
    problems.push(
      `the decoded body is longer than the pinned ${file.bytes} bytes`,
    );
  } else if (length !== file.bytes) {
    problems.push(`the decoded body is ${length} bytes, pinned ${file.bytes}`);
  } else {
    const actual = hash.digest("hex");
    if (actual !== file.sha256) {
      problems.push(`sha256 ${actual}, pinned ${file.sha256}`);
    }
  }
  return { problems, encoding: encoding ?? "none" };
}

/**
 * Runs every check against `base`, one request at a time. Returns the lines
 * to print and the failures; `report` is called with each line as it is
 * produced.
 */
export async function checkPins({
  manifest,
  base,
  origin = DEFAULT_ORIGIN,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  report = () => {},
} = {}) {
  const ok = [];
  const failures = [];
  const pass = (tag, text) => {
    ok.push(`ok: [${tag}] ${text}`);
    report(ok.at(-1));
  };
  const fail = (tag, text) => {
    failures.push(`FAIL: [${tag}] ${text}`);
    report(failures.at(-1));
  };

  // ---- 1. the manifest ------------------------------------------------------
  const { version, baseUrl, packs, files, problems } = collectFiles(manifest);
  for (const problem of problems) fail("manifest", problem);

  const root = base ?? baseUrl;
  const rootProblem = baseProblem(root);
  // Already reported above when the base is the manifest's own.
  if (rootProblem && base !== undefined) {
    fail("base", `${show(root)} ${rootProblem}`);
  }
  if (typeof origin !== "string" || !ORIGIN_PATTERN.test(origin)) {
    fail("origin", `${show(origin)} is not an origin`);
  }
  if (typeof fetchImpl !== "function") fail("fetch", "no fetch to call");
  // Without a trusted list there is nothing to ask the host for.
  if (failures.length > 0) return { ok, failures };
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  pass(
    "manifest",
    `${files.length} file(s) in ${packs} pack(s), version ${version}, ${total} bytes decoded, served from ${root}`,
  );

  // The requests the pack store makes, plus the Origin a browser would add.
  const send = (url, method, read, accepted = "gzip") =>
    timed(timeoutMs, async (signal) => {
      const response = await fetchImpl(url, {
        method,
        headers: { "accept-encoding": accepted, origin },
        credentials: "omit",
        cache: "no-store",
        redirect: "manual",
        signal,
      });
      return read(response);
    });
  const statusOnly = (response) => ({
    status: response.status,
    cacheControl: response.headers.get("cache-control"),
  });
  const urlOf = (name) => `${root}${version}/${name}`;

  // ---- 2. and 3. every pinned file, compressed and plain ---------------------
  for (const file of files) {
    const label = `${version}/${file.name}`;
    for (const [tag, accepted] of PASSES) {
      try {
        const result = await send(
          urlOf(file.name),
          "GET",
          (response) => inspectPack(response, file, accepted),
          accepted,
        );
        for (const problem of result.problems) {
          fail(tag, `${label}: ${problem}`);
        }
        if (result.problems.length === 0) {
          pass(
            tag,
            `${label}: 200, ${file.bytes} bytes decoded, sha256 ${file.sha256}, content-encoding ${result.encoding}`,
          );
        }
      } catch (error) {
        fail(tag, `${label}: not checked: ${describe(error)}`);
      }
    }
  }

  // ---- 4. a name the manifest does not list ---------------------------------
  const [prefix, kind] = files[0].name.split(".");
  const unknown = ["0", "f", "1"]
    .map((digit) => `${prefix}.${kind}.${digit.repeat(12)}.bin`)
    .find((name) => !files.some((file) => file.name === name));
  try {
    const { status, cacheControl } = await send(
      urlOf(unknown),
      "GET",
      statusOnly,
    );
    const label = `${version}/${unknown}`;
    const found = directives(cacheControl);
    const before = failures.length;
    if (status !== 404) {
      fail("unknown-name", `${label}: status ${status}, expected 404`);
    }
    if (found.includes("immutable")) {
      fail(
        "unknown-name",
        `${label}: Cache-Control ${show(cacheControl)} marks a miss immutable`,
      );
    }
    if (!found.includes("no-store")) {
      fail(
        "unknown-name",
        `${label}: Cache-Control ${show(cacheControl)}, expected no-store`,
      );
    }
    if (failures.length === before) {
      pass("unknown-name", `${label}: 404, Cache-Control ${cacheControl}`);
    }
  } catch (error) {
    fail("unknown-name", `not checked: ${describe(error)}`);
  }

  // ---- 5. to 7. the directory, HEAD and POST --------------------------------
  const first = `${version}/${files[0].name}`;
  const probes = [
    ["directory", "GET", urlOf(""), `${version}/`, (status) => !isOk(status)],
    ["head", "HEAD", urlOf(files[0].name), first, (status) => status === 200],
    ["post", "POST", urlOf(files[0].name), first, (status) => !isOk(status)],
  ];
  const expected = { directory: "not 2xx", head: "200", post: "not 2xx" };
  for (const [tag, method, url, label, holds] of probes) {
    try {
      const { status } = await send(url, method, statusOnly);
      if (holds(status)) pass(tag, `${method} ${label}: status ${status}`);
      else {
        fail(
          tag,
          `${method} ${label}: status ${status}, expected ${expected[tag]}`,
        );
      }
    } catch (error) {
      fail(tag, `${method} ${label}: not checked: ${describe(error)}`);
    }
  }

  return { ok, failures };
}

async function main(argv) {
  const usage =
    "usage: node check-translation-model-pins.mjs [--base <url>] [--origin <origin>] [--manifest <file>]";
  const clientRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  let base;
  let origin = DEFAULT_ORIGIN;
  let manifestFile = join(clientRoot, MANIFEST_REL);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base" && i + 1 < argv.length) base = argv[++i];
    else if (arg === "--origin" && i + 1 < argv.length) origin = argv[++i];
    else if (arg === "--manifest" && i + 1 < argv.length) {
      manifestFile = resolve(argv[++i]);
    } else {
      console.error(`unknown argument: ${arg}\n${usage}`);
      return 2;
    }
  }
  if (base !== undefined && baseProblem(base)) {
    console.error(`--base ${base} ${baseProblem(base)}\n${usage}`);
    return 2;
  }
  if (!ORIGIN_PATTERN.test(origin)) {
    console.error(`--origin ${origin} is not an origin\n${usage}`);
    return 2;
  }

  let manifest;
  try {
    manifest = await loadManifest(manifestFile);
  } catch (error) {
    console.error(
      `FAIL: [manifest] cannot load ${manifestFile}: ${describe(error)}`,
    );
    console.error("FAILED: 1 check(s), nothing was fetched");
    return 1;
  }

  const { ok, failures } = await checkPins({
    manifest,
    base,
    origin,
    report: (line) =>
      line.startsWith("FAIL:") ? console.error(line) : console.log(line),
  });
  const target = base ?? manifest.baseUrl;
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.length} check(s) against ${target}`);
    return 1;
  }
  console.log(`PASSED: ${ok.length} check(s) against ${target}`);
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  process.exitCode = await main(process.argv.slice(2));
}
