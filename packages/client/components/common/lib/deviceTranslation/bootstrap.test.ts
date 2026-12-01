// Specs for the module that puts the on-device translator together. Run with
// Node's built-in runner:
//   node --conditions=browser --test components/common/lib/deviceTranslation/bootstrap.test.ts
//
// Everything the module takes from the page is injected, so the real pack
// store and the real engine run here against a fake cache and a fake worker.
//
// BOOTSTRAP_UNDER_TEST points the specs at another copy of the module, so
// they can be shown to fail on a deliberately broken one.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createComputed, createRoot, createSignal } from "solid-js";

import { PACK_MANIFEST } from "./packManifest.ts";
import type { WorkerLike, WorkerRequest } from "./protocol.ts";

const MODULE_PATH =
  process.env.BOOTSTRAP_UNDER_TEST ??
  fileURLToPath(new URL("./bootstrap.ts", import.meta.url));

const bootstrap: typeof import("./bootstrap.ts") = await import(
  pathToFileURL(MODULE_PATH).href
);
const {
  RUNTIME_SHA256,
  clearPackHint,
  createDeviceTranslationRuntime,
  deviceTranslation,
  deviceTranslationAvailable,
  loadVerifiedRuntime,
  packHintNeeded,
  reportPackNeeded,
  shutdownDeviceTranslation,
} = bootstrap;

type Env = import("./bootstrap.ts").DeviceTranslationEnv;
type ShellWindow = import("./bootstrap.ts").ShellWindow;
type RuntimeResponse = import("./bootstrap.ts").RuntimeResponse;

const sha256Hex = (bytes: ArrayBuffer): string =>
  createHash("sha256").update(new Uint8Array(bytes)).digest("hex");

/** A stand-in for the runtime binary; each call returns a fresh buffer. */
const runtimeBytes = (): ArrayBuffer =>
  new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]).buffer;

const RUNTIME_BYTES_SHA256 = sha256Hex(runtimeBytes());

const TAURI: ShellWindow = {
  __TAURI__: {},
  location: { protocol: "http:", hostname: "tauri.localhost" },
};

const ELECTRON: ShellWindow = {
  slogaShell: {},
  location: { protocol: "app:", hostname: "bundle" },
};

function response(
  bytes: ArrayBuffer,
  status = 200,
  type: string | null = "application/wasm",
): RuntimeResponse {
  return {
    status,
    headers: {
      get: (name) => (name.toLowerCase() === "content-type" ? type : null),
    },
    arrayBuffer: async () => bytes,
  };
}

interface FakeWorker extends WorkerLike {
  posted: WorkerRequest[];
  terminated: boolean;
}

function fakeWorker(): FakeWorker {
  return {
    posted: [],
    terminated: false,
    onmessage: null,
    onerror: null,
    postMessage(message) {
      this.posted.push(message);
    },
    terminate() {
      this.terminated = true;
    },
  };
}

/** A cache that only lists what it was given and forgets what is deleted. */
function fakeCache(urls: readonly string[] = []): Cache {
  const stored = new Set(urls);
  return {
    keys: async () => [...stored].map((url) => ({ url })),
    match: async () => undefined,
    put: async () => undefined,
    delete: async (key: string | { url: string }) =>
      stored.delete(typeof key === "string" ? key : key.url),
  } as unknown as Cache;
}

interface Harness {
  env: Env;
  workers: FakeWorker[];
  registered: unknown[];
  signals: () => number;
  cacheOpens: () => number;
  capabilityCalls: () => number;
}

function harness(overrides: Partial<Env> = {}, stored: string[] = []): Harness {
  const workers: FakeWorker[] = [];
  const registered: unknown[] = [];
  let signals = 0;
  let cacheOpens = 0;
  let capabilityCalls = 0;
  const cache = fakeCache(stored);
  const env: Env = {
    window: TAURI,
    isPopout: false,
    isOverlay: false,
    capability: () => {
      capabilityCalls++;
      return true;
    },
    createWorker: () => {
      const worker = fakeWorker();
      workers.push(worker);
      return worker;
    },
    fetchRuntime: async () => response(runtimeBytes()),
    fetchPack: async () => {
      throw new Error("no network in specs");
    },
    openCache: async () => {
      cacheOpens++;
      return cache;
    },
    sha256: async (bytes) => sha256Hex(bytes),
    isHidden: () => false,
    registerEngine: (engine) => {
      registered.push(engine);
    },
    createSignal: (value) => {
      signals++;
      const [read, write] = createSignal(value);
      return [read, (next) => void write(() => next)];
    },
    runtimeSha256: RUNTIME_BYTES_SHA256,
    ...overrides,
  };
  return {
    env,
    workers,
    registered,
    signals: () => signals,
    cacheOpens: () => cacheOpens,
    capabilityCalls: () => capabilityCalls,
  };
}

/** Lets pending promise work run until `done` holds. */
async function until(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 200; turn++) {
    if (done()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail("condition never held");
}

const available = (overrides: Partial<Env>): boolean =>
  createDeviceTranslationRuntime(harness(overrides).env).available();

// --- where the translator exists ---------------------------------------

test("the Tauri desktop app has the translator", () => {
  assert.equal(available({ window: TAURI }), true);
  assert.equal(
    available({
      window: { location: { protocol: "tauri:", hostname: "localhost" } },
    }),
    true,
  );
  assert.equal(
    available({
      window: { location: { protocol: "http:", hostname: "tauri.localhost" } },
    }),
    true,
  );
});

test("the Electron desktop app has the translator", () => {
  assert.equal(available({ window: ELECTRON }), true);
});

test("the phone apps do not", () => {
  const native = { isNativePlatform: () => true };
  assert.equal(
    available({
      window: {
        Capacitor: native,
        location: { protocol: "https:", hostname: "localhost" },
      },
    }),
    false,
  );
  // Not even when a desktop global is present next to the phone bridge.
  assert.equal(available({ window: { ...TAURI, Capacitor: native } }), false);
  assert.equal(
    available({ window: { ...ELECTRON, Capacitor: native } }),
    false,
  );
});

test("the website does not", () => {
  const location = { protocol: "https:", hostname: "app.sloga.gg" };
  assert.equal(available({ window: { location } }), false);
  assert.equal(
    available({
      window: { Capacitor: { isNativePlatform: () => false }, location },
    }),
    false,
  );
  assert.equal(available({ window: {} }), false);
});

test("a desktop app with the web build's Capacitor global still does", () => {
  assert.equal(
    available({
      window: { ...TAURI, Capacitor: { isNativePlatform: () => false } },
    }),
    true,
  );
});

test("a popout window does not", () => {
  assert.equal(available({ window: TAURI, isPopout: true }), false);
  assert.equal(available({ window: ELECTRON, isPopout: true }), false);
});

test("an overlay window does not", () => {
  assert.equal(available({ window: TAURI, isOverlay: true }), false);
  assert.equal(available({ window: ELECTRON, isOverlay: true }), false);
});

test("a device that cannot run the runtime does not", () => {
  assert.equal(available({ capability: () => false }), false);
  assert.equal(
    available({ capability: () => "yes" as unknown as boolean }),
    false,
  );
});

test("outside a browser there is no translator", () => {
  assert.equal(available({ window: undefined }), false);
});

test("a probe that throws reads as unavailable", () => {
  assert.equal(
    available({
      capability: () => {
        throw new Error("probe");
      },
    }),
    false,
  );
  const hostile = {
    get __TAURI__(): unknown {
      throw new Error("getter");
    },
  };
  assert.equal(available({ window: hostile }), false);
});

test("availability is worked out once", () => {
  const h = harness();
  const runtime = createDeviceTranslationRuntime(h.env);
  assert.equal(runtime.available(), true);
  assert.equal(runtime.available(), true);
  assert.equal(runtime.available(), true);
  assert.equal(h.capabilityCalls(), 1);
});

test("an unavailable window builds nothing", () => {
  const h = harness({ window: { location: { protocol: "https:" } } });
  const runtime = createDeviceTranslationRuntime(h.env);
  assert.equal(runtime.handle(), null);
  assert.equal(runtime.handle(), null);
  runtime.shutdown();
  assert.equal(h.registered.length, 0);
  assert.equal(h.workers.length, 0);
  assert.equal(h.cacheOpens(), 0);
  assert.equal(h.signals(), 0);
});

// --- the handle ---------------------------------------------------------

test("the handle is built once and the engine registered once", async () => {
  const h = harness();
  const runtime = createDeviceTranslationRuntime(h.env);
  const first = runtime.handle();
  assert.ok(first);
  assert.equal(runtime.handle(), first);
  assert.equal(runtime.handle(), first);
  assert.equal(h.registered.length, 1);
  assert.equal(h.registered[0], first.engine);
  // Building it starts no worker; only a translation does.
  assert.equal(h.workers.length, 0);
  await until(() => h.cacheOpens() > 0);
});

test("the default wiring registers with the real router", () => {
  const source = readFileSync(MODULE_PATH, "utf8");
  assert.match(
    source,
    /import \{[^}]*\bregisterDeviceEngine\b[^}]*\} from "[^"]*\/translation\.ts";/,
  );
  assert.match(source, /registerEngine: registerDeviceEngine,/);
  assert.equal(source.split("registerDeviceEngine").length - 1, 2);
});

test("a translator that cannot be built is not tried again", () => {
  let attempts = 0;
  const h = harness({
    registerEngine: () => {
      attempts++;
      throw new Error("router");
    },
  });
  const runtime = createDeviceTranslationRuntime(h.env);
  assert.equal(runtime.handle(), null);
  assert.equal(runtime.handle(), null);
  assert.equal(runtime.handle(), null);
  assert.equal(attempts, 1);
  assert.equal(h.signals(), 2);
  runtime.shutdown();
});

test("a pack listing that fails is swallowed", async () => {
  let opens = 0;
  const h = harness({
    openCache: () => {
      opens++;
      throw new Error("storage");
    },
  });
  const runtime = createDeviceTranslationRuntime(h.env);
  const handle = runtime.handle();
  assert.ok(handle);
  await until(() => opens > 0);
  assert.deepEqual(handle.installed(), []);
  assert.equal(
    handle.statuses().every((status) => status.state === "absent"),
    true,
  );
});

test("the signals follow the pack store", async () => {
  const spanish = PACK_MANIFEST.packs.find((pack) => pack.lang === "es");
  assert.ok(spanish);
  const urls = spanish.directions.flatMap((direction) =>
    direction.files.map(
      (file) => `${PACK_MANIFEST.baseUrl}${PACK_MANIFEST.version}/${file.name}`,
    ),
  );
  const h = harness({}, urls);
  const runtime = createDeviceTranslationRuntime(h.env);
  const handle = runtime.handle();
  assert.ok(handle);

  // Before the listing comes back every pack on offer is "not downloaded".
  assert.deepEqual(
    handle.statuses().map((status) => status.lang),
    PACK_MANIFEST.packs.map((pack) => pack.lang),
  );
  assert.equal(
    handle.statuses().every((status) => status.state === "absent"),
    true,
  );
  assert.deepEqual(handle.installed(), []);

  const seen: string[] = [];
  const dispose = createRoot((disposeRoot) => {
    createComputed(() => {
      const state = handle
        .statuses()
        .find((status) => status.lang === "es")?.state;
      seen.push(`${state}:${handle.installed().join(",")}`);
    });
    return disposeRoot;
  });

  await until(() => handle.installed().length > 0);
  assert.deepEqual(handle.installed(), ["es"]);
  assert.equal(
    handle.statuses().find((status) => status.lang === "es")?.state,
    "installed",
  );
  assert.equal(handle.store.installedLanguages().join(","), "es");

  await handle.store.remove("es");
  assert.deepEqual(handle.installed(), []);
  assert.equal(
    handle.statuses().find((status) => status.lang === "es")?.state,
    "absent",
  );

  assert.equal(seen[0], "absent:");
  assert.equal(seen.includes("installed:es"), true);
  assert.equal(seen.at(-1), "absent:");
  dispose();
});

// --- the runtime binary --------------------------------------------------

test("the pinned hash is the vendored runtime's", async () => {
  const file = readFileSync(
    new URL("./vendor/bergamot-translator-worker.wasm", import.meta.url),
  );
  const bytes = (): ArrayBuffer => new Uint8Array(file).buffer;
  assert.match(RUNTIME_SHA256, /^[0-9a-f]{64}$/);
  assert.equal(sha256Hex(bytes()), RUNTIME_SHA256);

  // With no hash supplied, the pinned one is what the bytes are held to.
  const sha256 = async (data: ArrayBuffer) => sha256Hex(data);
  const loaded = await loadVerifiedRuntime({
    fetchRuntime: async () => response(bytes()),
    sha256,
  });
  assert.equal(loaded.byteLength, file.byteLength);

  const tampered = new Uint8Array(file);
  tampered[tampered.length - 1] ^= 1;
  await assert.rejects(
    loadVerifiedRuntime({
      fetchRuntime: async () => response(tampered.buffer),
      sha256,
    }),
  );
});

test("runtime bytes with another hash are refused", async () => {
  const sha256 = async (data: ArrayBuffer) => sha256Hex(data);
  const other = new Uint8Array([1, 2, 3]).buffer;
  await assert.rejects(
    loadVerifiedRuntime({
      fetchRuntime: async () => response(other),
      sha256,
      runtimeSha256: RUNTIME_BYTES_SHA256,
    }),
  );
  // The same bytes pass once they are the pinned ones.
  const loaded = await loadVerifiedRuntime({
    fetchRuntime: async () => response(runtimeBytes()),
    sha256,
    runtimeSha256: RUNTIME_BYTES_SHA256,
  });
  assert.equal(sha256Hex(loaded), RUNTIME_BYTES_SHA256);
});

test("an HTML answer is refused even with the right bytes", async () => {
  const sha256 = async (data: ArrayBuffer) => sha256Hex(data);
  for (const type of ["text/html", "Text/HTML; charset=utf-8", " text/html"]) {
    await assert.rejects(
      loadVerifiedRuntime({
        fetchRuntime: async () => response(runtimeBytes(), 200, type),
        sha256,
        runtimeSha256: RUNTIME_BYTES_SHA256,
      }),
    );
  }
  // A missing content type is not HTML.
  await loadVerifiedRuntime({
    fetchRuntime: async () => response(runtimeBytes(), 200, null),
    sha256,
    runtimeSha256: RUNTIME_BYTES_SHA256,
  });
});

test("anything but a 200 is refused even with the right bytes", async () => {
  const sha256 = async (data: ArrayBuffer) => sha256Hex(data);
  for (const status of [0, 204, 206, 304, 404, 500]) {
    await assert.rejects(
      loadVerifiedRuntime({
        fetchRuntime: async () => response(runtimeBytes(), status),
        sha256,
        runtimeSha256: RUNTIME_BYTES_SHA256,
      }),
    );
  }
});

test("a refused runtime fails the translation and starts no worker", async () => {
  const cases: Partial<Env>[] = [
    { fetchRuntime: async () => response(new Uint8Array([9]).buffer) },
    { fetchRuntime: async () => response(runtimeBytes(), 200, "text/html") },
    { fetchRuntime: async () => response(runtimeBytes(), 404) },
    {
      fetchRuntime: async () => {
        throw new Error("offline");
      },
    },
    // The real pin: the stand-in bytes are not the vendored runtime.
    { runtimeSha256: undefined },
  ];
  for (const overrides of cases) {
    const h = harness(overrides);
    const handle = createDeviceTranslationRuntime(h.env).handle();
    assert.ok(handle);
    assert.deepEqual(await handle.engine.translate("hola mundo", "en"), {
      reason: "failed",
    });
    assert.equal(h.workers.length, 0);
  }
});

test("a verified runtime is handed to a new worker", async () => {
  const h = harness();
  const runtime = createDeviceTranslationRuntime(h.env);
  const handle = runtime.handle();
  assert.ok(handle);
  const pending = handle.engine.translate("hola mundo", "en");
  await until(() => h.workers.length === 1 && h.workers[0].posted.length > 0);
  const first = h.workers[0].posted[0];
  assert.equal(first.type, "init");
  assert.equal(
    first.type === "init" && sha256Hex(first.wasm),
    RUNTIME_BYTES_SHA256,
  );
  runtime.shutdown();
  assert.deepEqual(await pending, { reason: "aborted" });
});

// --- shutting down --------------------------------------------------------

test("shutdown stops the worker and the handle keeps working", async () => {
  const h = harness();
  const runtime = createDeviceTranslationRuntime(h.env);
  // Before anything was built there is nothing to stop.
  runtime.shutdown();
  assert.equal(h.registered.length, 0);

  const handle = runtime.handle();
  assert.ok(handle);
  const first = handle.engine.translate("hola mundo", "en");
  await until(() => h.workers.length === 1);
  assert.equal(h.workers[0].terminated, false);

  runtime.shutdown();
  assert.equal(h.workers[0].terminated, true);
  assert.deepEqual(await first, { reason: "aborted" });

  // Same handle, same registration, and the next call gets a new worker.
  assert.equal(runtime.handle(), handle);
  assert.equal(h.registered.length, 1);
  const second = handle.engine.translate("hola mundo", "en");
  await until(() => h.workers.length === 2);
  assert.equal(h.workers[1].terminated, false);

  runtime.shutdown();
  assert.equal(h.workers[1].terminated, true);
  assert.deepEqual(await second, { reason: "aborted" });
});

// --- the "download a pack" hint -------------------------------------------

test("the hint is raised by a report and lowered by a clear", () => {
  const runtime = createDeviceTranslationRuntime(harness().env);
  const seen: boolean[] = [];
  const dispose = createRoot((disposeRoot) => {
    createComputed(() => seen.push(runtime.packHintNeeded()));
    return disposeRoot;
  });
  assert.equal(runtime.packHintNeeded(), false);
  runtime.reportPackNeeded();
  assert.equal(runtime.packHintNeeded(), true);
  runtime.reportPackNeeded();
  assert.equal(runtime.packHintNeeded(), true);
  runtime.clearPackHint();
  assert.equal(runtime.packHintNeeded(), false);
  assert.deepEqual(seen, [false, true, false]);
  dispose();
});

test("the hint builds no translator", () => {
  const h = harness();
  const runtime = createDeviceTranslationRuntime(h.env);
  runtime.reportPackNeeded();
  runtime.clearPackHint();
  assert.equal(h.registered.length, 0);
  assert.equal(h.cacheOpens(), 0);
});

test("a window without the translator never raises the hint", () => {
  const runtime = createDeviceTranslationRuntime(
    harness({ window: { location: { protocol: "https:" } } }).env,
  );
  runtime.reportPackNeeded();
  assert.equal(runtime.packHintNeeded(), false);
});

// --- the module's own functions, outside a browser -------------------------

test("under node every export is safe and reports no translator", () => {
  assert.equal(typeof window, "undefined");
  assert.equal(packHintNeeded(), false);
  assert.equal(deviceTranslationAvailable(), false);
  assert.equal(deviceTranslationAvailable(), false);
  assert.equal(deviceTranslation(), null);
  assert.equal(deviceTranslation(), null);
  shutdownDeviceTranslation();
  reportPackNeeded();
  assert.equal(packHintNeeded(), false);
  clearPackHint();
  assert.equal(packHintNeeded(), false);
});
