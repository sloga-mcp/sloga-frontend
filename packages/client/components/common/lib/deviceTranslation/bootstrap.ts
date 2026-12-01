/**
 * The one place the on-device translator is put together: the pack store,
 * the engine in front of the worker, and the registration with the
 * translation router. No other module constructs any of the three.
 *
 * The engine exists only in the main window of the desktop apps. A phone
 * cannot spare the memory a loaded model needs, the website is not offered
 * it, and a popout or overlay window must not start a second runtime next
 * to the main window's.
 *
 * The runtime binary is part of the app bundle, but it is still fetched at
 * run time and then handed text that is often a decrypted message. So the
 * bytes are hashed on every load and only the build this file pins is ever
 * given to the worker: a fallback page, a stale copy or a swapped file all
 * end as a failed translation, never as a running worker.
 *
 * Message text only passes through the engine's own methods. Nothing here
 * reads it, and nothing here logs.
 */
import { type Accessor, createSignal } from "solid-js";

import { IS_OVERLAY_WINDOW, IS_POPOUT_WINDOW } from "../../../client/popout.ts";
import { type DeviceEngine, registerDeviceEngine } from "../translation.ts";
import { deviceTranslationSupported } from "./capability.ts";
import {
  type DeviceTranslationEngine,
  createDeviceEngine,
} from "./deviceEngine.ts";
import { PACK_MANIFEST } from "./packManifest.ts";
import {
  type PackStatus,
  type PackStore,
  createPackStore,
} from "./packStore.ts";
import { type WorkerLike, PACK_CACHE_NAME } from "./protocol.ts";

/**
 * SHA-256 of `vendor/bergamot-translator-worker.wasm`, lowercase hex. The
 * vendored-file spec pins the same value; the two must change together.
 */
export const RUNTIME_SHA256 =
  "95a2b58dd6773bf1b3f345d71f9149928b9f75f4ec9c9064c0b3e42c298671b2";

/** Directions the worker keeps loaded: enough for one pair through English. */
const MAX_LOADED = 2;

/** The parts of `window` that say which shell the app is running in. */
export interface ShellWindow {
  /** Injected by the Tauri desktop shell before any app code runs */
  __TAURI__?: unknown;
  /** The Electron desktop shell's preload bridge */
  slogaShell?: unknown;
  /** Present in the phone apps, and in a browser that loaded the web build */
  Capacitor?: { isNativePlatform?: () => boolean };
  location?: { protocol?: string; hostname?: string };
}

/** The response a runtime fetch produced, as far as it is looked at. */
export interface RuntimeResponse {
  status: number;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}

type SignalFactory = <T>(value: T) => [Accessor<T>, (next: T) => void];

/** Everything the translator takes from the page, so a spec can supply it. */
export interface DeviceTranslationEnv {
  /** `undefined` outside a browser */
  window: ShellWindow | undefined;
  isPopout: boolean;
  isOverlay: boolean;
  /** Whether the device can run the runtime at all */
  capability: () => boolean;
  createWorker: () => WorkerLike;
  /** Requests the bundled runtime binary */
  fetchRuntime: () => Promise<RuntimeResponse>;
  /** Used for language pack downloads */
  fetchPack: typeof fetch;
  openCache: () => Promise<Cache>;
  /** SHA-256 of `bytes` as lowercase hex */
  sha256: (bytes: ArrayBuffer) => Promise<string>;
  isHidden: () => boolean;
  registerEngine: (engine: DeviceEngine) => void;
  createSignal: SignalFactory;
  /** The hash the runtime must have. Default: {@link RUNTIME_SHA256} */
  runtimeSha256?: string;
}

export interface DeviceTranslationHandle {
  engine: DeviceTranslationEngine;
  store: PackStore;
  /** One entry per language pack on offer */
  statuses: Accessor<readonly PackStatus[]>;
  /** Languages with an installed pack, without English */
  installed: Accessor<readonly string[]>;
}

export interface DeviceTranslationRuntime {
  available(): boolean;
  handle(): DeviceTranslationHandle | null;
  shutdown(): void;
  packHintNeeded: Accessor<boolean>;
  reportPackNeeded(): void;
  clearPackHint(): void;
}

/**
 * Whether this window is the main window of a desktop app.
 *
 * The phone apps are ruled out by name and not only by the absence of a
 * desktop global: a desktop global showing up there one day must not be
 * enough to start a runtime the device cannot hold.
 */
function isDesktopMainWindow(env: DeviceTranslationEnv): boolean {
  const shell = env.window;
  if (!shell) return false;
  if (env.isPopout || env.isOverlay) return false;
  if (shell.Capacitor?.isNativePlatform?.() === true) return false;

  // Tauri serves the app from `tauri://localhost` or `http://tauri.localhost`
  // depending on the platform.
  if (shell.__TAURI__) return true;
  if (shell.location?.protocol === "tauri:") return true;
  if (shell.location?.hostname === "tauri.localhost") return true;

  return Boolean(shell.slogaShell);
}

/**
 * Fetches the runtime binary and resolves to its bytes only when they are
 * the pinned build. Rejects for anything else; the rejection carries
 * nothing, and the engine turns it into a failed translation.
 */
export async function loadVerifiedRuntime(
  env: Pick<DeviceTranslationEnv, "fetchRuntime" | "sha256" | "runtimeSha256">,
): Promise<ArrayBuffer> {
  const response = await env.fetchRuntime();
  const type = response.headers.get("content-type") ?? "";
  // Exactly 200: a 206 is a fragment and a 304 has no body. An HTML body is
  // the host's fallback page for a missing file, whatever its status says.
  if (response.status !== 200 || /^\s*text\/html\b/i.test(type)) {
    throw new Error("runtime unavailable");
  }
  const bytes = await response.arrayBuffer();
  const expected = env.runtimeSha256 ?? RUNTIME_SHA256;
  if ((await env.sha256(bytes)) !== expected) {
    throw new Error("runtime mismatch");
  }
  return bytes;
}

export function createDeviceTranslationRuntime(
  env: DeviceTranslationEnv,
): DeviceTranslationRuntime {
  let availability: boolean | undefined;
  let current: DeviceTranslationHandle | null = null;
  /** Set on the first attempt, successful or not: there is no second one. */
  let attempted = false;
  let hint: [Accessor<boolean>, (next: boolean) => void] | undefined;

  function available(): boolean {
    if (availability === undefined) {
      try {
        availability = isDesktopMainWindow(env) && env.capability() === true;
      } catch {
        availability = false;
      }
    }
    return availability;
  }

  function build(): DeviceTranslationHandle {
    const [statuses, setStatuses] = env.createSignal<readonly PackStatus[]>([]);
    const [installed, setInstalled] = env.createSignal<readonly string[]>([]);

    const store = createPackStore({
      manifest: PACK_MANIFEST,
      fetchFn: env.fetchPack,
      openCache: env.openCache,
      sha256: env.sha256,
      onChange: () => {
        setStatuses(store.statuses());
        setInstalled(store.installedLanguages());
      },
    });
    setStatuses(store.statuses());
    setInstalled(store.installedLanguages());

    // Finds the packs an earlier session installed. A cache that cannot be
    // read leaves every pack "not downloaded", which is the honest state.
    void Promise.resolve()
      .then(() => store.refresh())
      .catch(() => undefined);

    const engine = createDeviceEngine({
      createWorker: env.createWorker,
      loadRuntime: () => loadVerifiedRuntime(env),
      packs: store,
      isHidden: env.isHidden,
      maxLoaded: MAX_LOADED,
    });
    try {
      env.registerEngine(engine);
    } catch (error) {
      engine.terminate();
      throw error;
    }
    return { engine, store, statuses, installed };
  }

  function handle(): DeviceTranslationHandle | null {
    if (attempted) return current;
    if (!available()) return null;
    // A translator that could not be put together is left alone for the
    // rest of the session: every message row asks for it, and each of them
    // retrying would repeat the same failure once per row.
    attempted = true;
    try {
      current = build();
    } catch {
      current = null;
    }
    return current;
  }

  function hintSignal(): [Accessor<boolean>, (next: boolean) => void] {
    hint ??= env.createSignal(false);
    return hint;
  }

  return {
    available,
    handle,
    shutdown() {
      try {
        current?.engine.terminate();
      } catch {
        // Nothing left to stop.
      }
    },
    packHintNeeded() {
      try {
        return hintSignal()[0]();
      } catch {
        return false;
      }
    },
    reportPackNeeded() {
      // Only a window that has the translator has a pack to offer.
      if (!available()) return;
      try {
        hintSignal()[1](true);
      } catch {
        // The hint is a courtesy; a row must not fail over it.
      }
    },
    clearPackHint() {
      try {
        hintSignal()[1](false);
      } catch {
        // See above.
      }
    },
  };
}

function toHex(digest: ArrayBuffer): string {
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/** The real page. Nothing in it is touched before a function is called. */
function pageEnv(): DeviceTranslationEnv {
  return {
    window: typeof window === "undefined" ? undefined : (window as ShellWindow),
    isPopout: IS_POPOUT_WINDOW,
    isOverlay: IS_OVERLAY_WINDOW,
    capability: () => deviceTranslationSupported(),
    // Written out in full, with literal strings: the bundler only turns the
    // worker into its own chunk when it can read the call as it stands.
    createWorker: () =>
      new Worker(new URL("./bergamotWorker.ts", import.meta.url), {
        type: "module",
        name: "translate",
      }) as unknown as WorkerLike,
    // The same goes for the binary's address. It is the app's own file, so
    // the request has no use for cookies.
    fetchRuntime: () =>
      fetch(
        new URL("./vendor/bergamot-translator-worker.wasm", import.meta.url),
        { credentials: "omit" },
      ),
    // Called without a receiver; the browser's `fetch` refuses any other.
    fetchPack: (input, init) => fetch(input, init),
    openCache: () => caches.open(PACK_CACHE_NAME),
    sha256: async (bytes) =>
      toHex(await crypto.subtle.digest("SHA-256", bytes)),
    isHidden: () => document.visibilityState === "hidden",
    registerEngine: registerDeviceEngine,
    createSignal: (value) => {
      const [read, write] = createSignal(value);
      // Wrapped in a function so a value is never mistaken for an updater.
      return [read, (next) => void write(() => next)];
    },
  };
}

let shared: DeviceTranslationRuntime | undefined;

function runtime(): DeviceTranslationRuntime {
  shared ??= createDeviceTranslationRuntime(pageEnv());
  return shared;
}

/**
 * Whether this window translates on the device: the main window of a
 * desktop app, on a device that can run the runtime. Worked out once.
 * Never throws, and is false outside a browser.
 */
export function deviceTranslationAvailable(): boolean {
  try {
    return runtime().available();
  } catch {
    return false;
  }
}

/**
 * The translator, or null where there is none. The first call builds it
 * and registers the engine with the translation router; later calls return
 * the same handle. Never throws.
 */
export function deviceTranslation(): DeviceTranslationHandle | null {
  try {
    return runtime().handle();
  } catch {
    return null;
  }
}

/**
 * Stops the worker and answers every waiting call. The handle stays usable:
 * the next translation starts a new worker.
 */
export function shutdownDeviceTranslation(): void {
  try {
    runtime().shutdown();
  } catch {
    // Nothing was running.
  }
}

/** Whether a message could have been translated had a pack been installed. */
export const packHintNeeded: Accessor<boolean> = () => {
  try {
    return runtime().packHintNeeded();
  } catch {
    return false;
  }
};

/** A row was skipped because the pack for its language is not installed. */
export function reportPackNeeded(): void {
  try {
    runtime().reportPackNeeded();
  } catch {
    // The hint is a courtesy.
  }
}

/** The hint was acted on, or a pack finished installing. */
export function clearPackHint(): void {
  try {
    runtime().clearPackHint();
  } catch {
    // The hint is a courtesy.
  }
}
