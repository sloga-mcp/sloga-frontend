// Unit spec for the plain-chat timed message advert (Slice 2). Run with
// Node's built-in runner from packages/client:
//   node --test --conditions=browser components/client/ephemeralDmFlag.test.ts
// Declared test count: 16 (the runner also exits 0 when it finds no tests
// at all, so compare this against its pass count).
// Focus: the value comes only from a raw `GET /` answer
// (`features.ephemeral_dm`, backend `routes/root.rs`), never from
// `client.configuration`, where the controller puts a local stub without the
// key. Three states: undefined until the server answers; `true` only for the
// boolean `true`; `false` for a root config that says anything else or
// nothing (an older server). Round 3 fix (re-review MAJOR): a failed, slow
// or throwing request, or a body that is not a root config, is no answer and
// keeps what was known (it used to turn a known "on" off, which dropped
// every open direct message's picked timer). The accessor is reactive, the
// composer's gate offers the timer once it turns on, and the controller asks
// on every connect. The backend shape is checked against the backend source
// when present (`SLOGA_BACKEND_DIR`, then `/home/mcp/be-peph`; it skips,
// loudly, when absent).
//
// `EPHEMERAL_DM_FLAG_TS=<path>` loads another copy of the module,
// `EPHEMERAL_DM_SCAN_EXTRA=<path>` adds one more file to the client-wide
// scan and `EPHEMERAL_DM_CONTROLLER_TS=<path>` reads another Controller.ts
// (for failing controls).
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createComputed, createRoot } from "solid-js";
import type { Client } from "stoat.js";

import { disappearGate } from "../../src/interface/channels/text/disappearTimer.ts";

import type * as Module from "./ephemeralDmFlag.ts";

const mod: typeof Module = await import(
  process.env.EPHEMERAL_DM_FLAG_TS
    ? pathToFileURL(process.env.EPHEMERAL_DM_FLAG_TS).href
    : "./ephemeralDmFlag.ts"
);
const {
  createEphemeralDmFlag,
  ephemeralDmAdvertised,
  loadEphemeralDmFlag,
  parseEphemeralDm,
} = mod;

// Compile-time: the real SDK client's `api` satisfies the narrow type.
export const _sdkApiFits: Module.RootConfigApi =
  null as unknown as Client["api"];

/** A root config as the server sends it, with `ephemeral_dm` set so. */
function root(ephemeralDm: unknown): unknown {
  return {
    revolt: "0.8.0",
    features: {
      email: false,
      ephemeral_dm: ephemeralDm,
      protected_channels: { enabled: false, default_device_cap: 0 },
    },
    ws: "wss://example.invalid/events",
  };
}

/** A fake `api` whose `GET /` runs `answer`; records every path asked. */
function fakeApi(answer: () => Promise<unknown>) {
  const paths: string[] = [];
  const api: Module.RootConfigApi = {
    get(path) {
      paths.push(path);
      return answer();
    },
  };
  return { api, paths };
}

/** A promise with its resolve exposed. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** Values of `ephemeral_dm` that are not the boolean `true` */
const NOT_TRUE: [string, unknown][] = [
  ["false", false],
  ["string true", "true"],
  ["number 1", 1],
  ["null", null],
  ["object", { enabled: true }],
  ["array", [true]],
];

// ---- parser -----------------------------------------------------------------

test("only features.ephemeral_dm === true is true", () => {
  assert.equal(parseEphemeralDm(root(true)), true);
  assert.equal(parseEphemeralDm({ features: { ephemeral_dm: true } }), true);
  for (const [name, value] of NOT_TRUE) {
    assert.equal(parseEphemeralDm(root(value)), false, name);
  }
});

/** Bodies that are not a root config: no answer, never "off" */
const NOT_A_ROOT: [string, unknown][] = [
  ["undefined", undefined],
  ["null", null],
  ["string", "ok"],
  ["true", true],
  ["array", [root(true)]],
  ["no features", { revolt: "0.8.0" }],
  ["features null", { features: null }],
  ["features array", { features: [{ ephemeral_dm: true }] }],
  ["features string", { features: "ephemeral_dm" }],
];

test("a root config without the key (an older server) is false; a body that is not one is no answer", () => {
  assert.equal(parseEphemeralDm({ features: { email: true } }), false);
  assert.equal(parseEphemeralDm(root(undefined)), false);
  for (const [name, body] of NOT_A_ROOT) {
    assert.equal(parseEphemeralDm(body), undefined, name);
  }
});

test("the key is read at features.ephemeral_dm only", () => {
  // one level up, or inside another feature block, is not the advert
  assert.equal(parseEphemeralDm({ ephemeral_dm: true, features: {} }), false);
  assert.equal(
    parseEphemeralDm({ features: { e2ee: { ephemeral_dm: true } } }),
    false,
  );
  // the camel-case spelling is not the wire key
  assert.equal(parseEphemeralDm({ features: { ephemeralDm: true } }), false);
});

// ---- store ------------------------------------------------------------------

test("unknown (undefined) before any answer; an answer of true sets it from GET /", async () => {
  const store = createEphemeralDmFlag();
  assert.equal(store.advertised(), undefined);
  const { api, paths } = fakeApi(async () => root(true));
  await store.load(api);
  assert.equal(store.advertised(), true);
  assert.deepEqual(paths, ["/"]);
});

test("an answer without true is off, from unknown and from on", async () => {
  const answers: [string, unknown][] = [["absent", undefined], ...NOT_TRUE];
  for (const [name, value] of answers) {
    const fresh = createEphemeralDmFlag();
    await fresh.load(fakeApi(async () => root(value)).api);
    assert.equal(fresh.advertised(), false, `fresh: ${name}`);

    const known = createEphemeralDmFlag();
    await known.load(fakeApi(async () => root(true)).api);
    assert.equal(known.advertised(), true, `setup: ${name}`);
    await known.load(fakeApi(async () => root(value)).api);
    assert.equal(known.advertised(), false, name);
  }
});

/** Requests that fail: 5xx, 429, a network drop, a throw, no api */
const FAILURES: [string, () => Module.RootConfigApi][] = [
  ["503", () => fakeApi(() => Promise.reject(new Error("503"))).api],
  ["429", () => fakeApi(() => Promise.reject(new Error("429"))).api],
  ["rejects a string", () => fakeApi(() => Promise.reject("Not Found")).api],
  [
    "throws synchronously",
    () => ({
      get() {
        throw new TypeError("network");
      },
    }),
  ],
  ["no api", () => null as unknown as Module.RootConfigApi],
];

// Re-pinned (round 3, re-review MAJOR): this pinned "a failure is false,
// even after a true". That reset dropped the timer picked in every open
// direct message, and the next plain message went out permanent. A failure
// is no answer now: unknown stays unknown, on stays on, off stays off.
test("a failed request never rejects and keeps what was known", async () => {
  for (const [name, api] of FAILURES) {
    const fresh = createEphemeralDmFlag();
    await assert.doesNotReject(fresh.load(api()), name);
    assert.equal(fresh.advertised(), undefined, `unknown: ${name}`);

    for (const known of [true, false]) {
      const store = createEphemeralDmFlag();
      await store.load(fakeApi(async () => root(known)).api);
      assert.equal(store.advertised(), known, `setup ${known}: ${name}`);
      await assert.doesNotReject(store.load(api()), name);
      assert.equal(store.advertised(), known, `after ${known}: ${name}`);
    }
  }
});

test("a body that is not a root config, or whose parse throws, is no answer", async () => {
  const hostile = {
    get features(): unknown {
      throw new Error("hostile getter");
    },
  };
  const bodies: [string, unknown][] = [...NOT_A_ROOT, ["hostile", hostile]];
  for (const [name, body] of bodies) {
    const fresh = createEphemeralDmFlag();
    await assert.doesNotReject(fresh.load(fakeApi(async () => body).api));
    assert.equal(fresh.advertised(), undefined, `unknown: ${name}`);

    const store = createEphemeralDmFlag();
    await store.load(fakeApi(async () => root(true)).api);
    await assert.doesNotReject(store.load(fakeApi(async () => body).api));
    assert.equal(store.advertised(), true, `after true: ${name}`);
  }
});

test("one request at a time: a load while one is pending joins it", async () => {
  const store = createEphemeralDmFlag();
  const gate = deferred<unknown>();
  const { api, paths } = fakeApi(() => gate.promise);
  const first = store.load(api);
  const second = store.load(api);
  assert.equal(first, second);
  gate.resolve(root(true));
  await Promise.all([first, second]);
  assert.equal(paths.length, 1);
  assert.equal(store.advertised(), true);
  // Once settled, the next load asks again.
  await store.load(api);
  assert.equal(paths.length, 2);
});

test(
  "a request that hangs past the deadline keeps what was known; its late answer is dropped",
  { timeout: 5_000 },
  async () => {
    const store = createEphemeralDmFlag(20);
    await store.load(fakeApi(async () => root(true)).api);
    assert.equal(store.advertised(), true);
    const hung = deferred<unknown>();
    await store.load(fakeApi(() => hung.promise).api);
    assert.equal(store.advertised(), true);
    // The deadline freed the slot: a new load asks again.
    await store.load(fakeApi(async () => root(false)).api);
    assert.equal(store.advertised(), false);
    hung.resolve(root(true));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(store.advertised(), false);
  },
);

test("the accessor is reactive, and a failure moves nothing", async () => {
  const store = createEphemeralDmFlag();
  const seen: (boolean | undefined)[] = [];
  await createRoot(async (dispose) => {
    createComputed(() => seen.push(store.advertised()));
    await store.load(fakeApi(async () => root(true)).api);
    await store.load(fakeApi(() => Promise.reject(new Error("x"))).api);
    await store.load(fakeApi(async () => root(false)).api);
    dispose();
  });
  assert.deepEqual(seen, [undefined, true, false]);
});

test("the module's own accessor and loader share one store", async () => {
  assert.equal(ephemeralDmAdvertised(), undefined);
  await loadEphemeralDmFlag(fakeApi(async () => root(true)).api);
  assert.equal(ephemeralDmAdvertised(), true);
  await loadEphemeralDmFlag(fakeApi(() => Promise.reject(new Error("x"))).api);
  assert.equal(ephemeralDmAdvertised(), true);
  await loadEphemeralDmFlag(fakeApi(async () => root(false)).api);
  assert.equal(ephemeralDmAdvertised(), false);
});

// ---- the controller's stub configuration ------------------------------------

const CLIENT_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function source(relative: string): string {
  const controller = process.env.EPHEMERAL_DM_CONTROLLER_TS;
  if (controller && relative === "components/client/Controller.ts") {
    return readFileSync(controller, "utf8");
  }
  return readFileSync(join(CLIENT_ROOT, relative), "utf8");
}

/** Index just past the brace that closes the one opened at `open` */
function closeBrace(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    if (src[i] === "}" && --depth === 0) return i + 1;
  }
  assert.fail("unbalanced braces");
}

/** The controller's `this.client.configuration = { ... }` literal */
function controllerStub(): string {
  const src = source("components/client/Controller.ts");
  const head = "this.client.configuration = {";
  const at = src.indexOf(head);
  assert.ok(at >= 0, `no \`${head}\` in Controller.ts`);
  assert.equal(src.split(head).length - 1, 1, "one stub assignment");
  return src.slice(at, closeBrace(src, at + head.length - 1));
}

test("the controller's stub configuration never carries ephemeral_dm", () => {
  const stub = controllerStub();
  // The premise of this module: the stub stops the SDK fetching `GET /`, and
  // it has a `features` block without the key, so a configuration read is
  // always false. Should the controller ever fetch the real config or add
  // the key, this module and this test are worth a second look.
  assert.match(stub, /\n\s*features: \{/);
  assert.doesNotMatch(stub, /ephemeral/);
});

test("with the stub in place, the gate reads the fetched flag and offers the timer", async () => {
  // A client as the controller builds it: the stub's feature keys (taken
  // from Controller.ts) as its configuration, and a server whose `GET /`
  // says it takes the timer
  const stub = controllerStub();
  const features = stub.slice(stub.indexOf("features: {"));
  const keys = [...features.matchAll(/\n {8}(\w+):/g)].map((m) => m[1]);
  assert.ok(keys.includes("autumn") && keys.includes("livekit"), `${keys}`);
  let configurationReads = 0;
  const configuration = {
    features: Object.fromEntries(keys.map((k) => [k, {}])) as Record<
      string,
      unknown
    >,
  };
  const client = {
    get configuration() {
      configurationReads++;
      return configuration;
    },
    api: fakeApi(async () => root(true)).api,
  };

  // What the gate was fed before: the configuration read, always false
  const viaConfiguration = client.configuration.features.ephemeral_dm === true;
  assert.equal(viaConfiguration, false);
  configurationReads = 0;

  const store = createEphemeralDmFlag();
  const plainDm = (ephemeralDm: boolean | undefined) =>
    disappearGate({
      protectedHidden: false,
      dm: true,
      mode: undefined,
      modeKnown: true,
      plaintextBlocked: false,
      ephemeralDm,
      timed: () => {
        throw new Error("asked outside an encrypted DM");
      },
    });
  // Before the answer: not offered, and a pick would stay
  assert.deepEqual(plainDm(store.advertised()), {
    kind: "hidden",
    keepChoice: true,
  });
  await store.load(client.api);
  assert.equal(store.advertised(), true);
  assert.deepEqual(plainDm(store.advertised()), {
    kind: "offered",
    route: "plain",
  });
  assert.equal(configurationReads, 0, "the flag read client.configuration");
});

// ---- wiring -----------------------------------------------------------------

test("the controller asks on every connect, without awaiting", () => {
  const src = source("components/client/Controller.ts");
  const start = src.indexOf("case State.Connected:");
  assert.ok(start >= 0, "no `case State.Connected:` in Controller.ts");
  const arm = src.slice(start, src.indexOf("break;", start));
  assert.ok(
    arm.includes("void loadEphemeralDmFlag(this.client.api);"),
    "the State.Connected arm does not call loadEphemeralDmFlag",
  );
  assert.equal(src.split("loadEphemeralDmFlag(").length - 1, 1);
  assert.ok(
    src.includes('import { loadEphemeralDmFlag } from "./ephemeralDmFlag";'),
  );
});

/** Drop comments, so a mention in prose is not a read */
function stripComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

test("never read ephemeral_dm from client.configuration: only this module names it", () => {
  const skip = new Set(["node_modules", "dist", "styled-system", "android"]);
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name) || entry.name === "catalogs") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (
        /\.tsx?$/.test(entry.name) &&
        !/\.test\.tsx?$/.test(entry.name) &&
        entry.name !== "ephemeralDmFlag.ts"
      ) {
        files.push(path);
      }
    }
  };
  for (const top of ["components", "src"]) walk(join(CLIENT_ROOT, top));
  assert.ok(files.length > 500, `walked only ${files.length} files`);
  if (process.env.EPHEMERAL_DM_SCAN_EXTRA) {
    files.push(process.env.EPHEMERAL_DM_SCAN_EXTRA);
  }
  const hits: string[] = [];
  for (const path of files) {
    const src = stripComments(readFileSync(path, "utf8"));
    // The wire key, by any spelling a configuration read would use, and the
    // stoat.js helper that reads it from `client.configuration`
    if (/ephemeral_dm|ephemeralDmSupported/.test(src)) {
      hits.push(
        path.startsWith(CLIENT_ROOT) ? path.slice(CLIENT_ROOT.length) : path,
      );
    }
  }
  assert.deepEqual(
    hits,
    [],
    "read the advert as ephemeralDmAdvertised() (ephemeralDmFlag.ts) instead",
  );
});

test("backend: root.rs sends features.ephemeral_dm as a plain bool", (t) => {
  const dir = process.env.SLOGA_BACKEND_DIR || "/home/mcp/be-peph";
  const file = join(dir, "crates/delta/src/routes/root.rs");
  if (!existsSync(file)) {
    t.skip(`backend source not found at ${file}; shape NOT checked`);
    return;
  }
  const src = readFileSync(file, "utf8");
  const features = src.match(
    /((?:#\[[^\n]*\]\n)*)pub struct RevoltFeatures \{([\s\S]*?)\n\}/,
  );
  assert.ok(features, "no `pub struct RevoltFeatures` in root.rs");
  assert.doesNotMatch(features[1], /rename/, "no renaming on the struct");
  // The field itself, with no serde attribute between it and its doc
  const field = features[2].match(
    /((?:\n\s*(?:\/\/\/|#\[)[^\n]*)*)\n\s*pub ephemeral_dm: bool,/,
  );
  assert.ok(field, "no `pub ephemeral_dm: bool,` in RevoltFeatures");
  assert.doesNotMatch(field[1], /#\[serde/);
  const config = src.match(/pub struct RevoltConfig \{([\s\S]*?)\n\}/);
  assert.ok(config, "no `pub struct RevoltConfig` in root.rs");
  assert.match(config[1], /\n\s*pub features: RevoltFeatures,/);
  // advertised as configured
  assert.match(src, /\n\s*ephemeral_dm: config\.features\.ephemeral_dm,/);
});
