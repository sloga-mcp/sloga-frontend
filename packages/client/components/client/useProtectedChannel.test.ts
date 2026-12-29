// Spec for the pure decisions in `useProtectedChannel.ts` (W4 lane B6), run
// with Node's built-in runner:
//   node --conditions=browser --test components/client/useProtectedChannel.test.ts
//
// The hooks module imports the client context (`index.tsx`), so Node cannot
// import it directly. This spec loads a COPY: Node's own type stripper
// removes the types, the `"."` import is replaced by a stub, and every other
// import is pointed at the real module (A2's shield, A3's policy,
// `windowCtx.ts`, Solid). The pure functions under test are therefore the
// real source, evaluated against the real A2 shield. The snapshot store of
// the servers is loaded the same way, so the hooks at the end run with it.
//
// S7 D9 (FE-F9): the notice split is the bridge's `structuralShell()`, so
// it is checked per transport against C4's real `structuralState`, through
// both this module and the settings page's pure `protectAvailability`
// (loaded from its `protected-pure` region), plus a scan of both call
// sites.
//
// Point `PROTECTED_HOOK_FILE` (or `PROTECTED_SETTINGS_FILE`, the settings
// page; `PROTECTED_STORE_FILE`, `PROTECTED_SNAPSHOTS_FILE`, the snapshot
// store; `PROTECTED_SERVER_SHIELD_FILE`) at another copy (a known-bad control) to load that instead; it
// must fail.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ReactiveMap } from "@solid-primitives/map";
import { createEffect, createRoot } from "solid-js";
import { Client } from "stoat.js";

import {
  type StructuralInput,
  TEXT_PROTOCOL,
  structuralState,
} from "./protectedPlatform.ts";
import {
  channelAnswer,
  stateAnswer,
} from "./protectedServerAnswers.testing.ts";
import { SNAPSHOT_STALE_MS } from "./protectedServerTypes.ts";
import {
  explainShield,
  shieldInputsFromView,
  shieldPresentation,
} from "./protectedShield.ts";
import type { ProtectedChannelView } from "./protectedTextTypes";

const here = dirname(fileURLToPath(import.meta.url));
const sourcePath =
  process.env.PROTECTED_HOOK_FILE ?? join(here, "useProtectedChannel.ts");
const source = readFileSync(sourcePath, "utf8");
const settingsPath =
  process.env.PROTECTED_SETTINGS_FILE ??
  join(
    here,
    "../app/interface/settings/channel/protected/ProtectedChannelSettings.tsx",
  );
const settingsSource = readFileSync(settingsPath, "utf8");

/** Drop comments (block and whole-line) so prose never counts. */
function code(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** The client `useClient` answers with. */
const held = globalThis as { protectedSpecClient?: unknown };

async function loadCopy(): Promise<Record<string, unknown>[]> {
  const dir = mkdtempSync(join(tmpdir(), "w4b-B6-"));
  const stub = join(dir, "client-stub.mjs");
  writeFileSync(
    stub,
    "export const useClient = () => () => globalThis.protectedSpecClient;\n" +
      "export const useE2EE = () => undefined;\n",
  );
  const map: Record<string, string> = {
    ".": pathToFileURL(stub).href,
    "solid-js": import.meta.resolve("solid-js"),
  };
  const copy = (text: string, name: string): string => {
    const js = stripTypeScriptTypes(text, { mode: "strip" }).replace(
      /(from\s+)(["'])([^"']+)\2/g,
      (_m, kw: string, q: string, spec: string) => {
        const file = spec.endsWith(".ts") ? spec : `${spec}.ts`;
        const target =
          map[spec] ??
          (spec.startsWith("./") ? pathToFileURL(join(here, file)).href : spec);
        return `${kw}${q}${target}${q}`;
      },
    );
    const out = join(dir, name);
    writeFileSync(out, js);
    return pathToFileURL(out).href;
  };
  const read = (env: string | undefined, name: string) =>
    readFileSync(env ?? join(here, name), "utf8");
  if (process.env.PROTECTED_SERVER_SHIELD_FILE) {
    map["./protectedServerShield.ts"] = copy(
      read(process.env.PROTECTED_SERVER_SHIELD_FILE, ""),
      "protectedServerShield.mjs",
    );
  }
  map["./protectedServers.ts"] = copy(
    read(process.env.PROTECTED_SNAPSHOTS_FILE, "protectedServers.ts"),
    "protectedServers.mjs",
  );
  const store = copy(
    read(process.env.PROTECTED_STORE_FILE, "protectedServerStore.ts"),
    "protectedServerStore.mjs",
  );
  map["./protectedServerStore.ts"] = store;
  const hooks = copy(source, "useProtectedChannel.mjs");
  return [await import(hooks), await import(store)];
}

const [mod, storeMod] = await loadCopy();
const fn = <T>(name: string) => {
  assert.equal(typeof mod[name], "function", `export ${name} missing`);
  return mod[name] as T;
};

/** The settings page's `protected-pure` region (no imports), as a module. */
async function loadSettingsRules(): Promise<Record<string, unknown>> {
  const from = settingsSource.indexOf("// protected-pure:begin");
  const to = settingsSource.indexOf("// protected-pure:end");
  assert.ok(from !== -1 && to > from, "settings: protected-pure region");
  const region = settingsSource.slice(from, to);
  assert.ok(!/^\s*import\s/m.test(region), "settings: the region imports");
  const dir = mkdtempSync(join(tmpdir(), "s7b-C5-"));
  const out = join(dir, "settingsRules.mjs");
  writeFileSync(out, stripTypeScriptTypes(region, { mode: "strip" }));
  return import(pathToFileURL(out).href);
}

const settingsRules = await loadSettingsRules();
const protectAvailability = settingsRules.protectAvailability as (
  i: Record<string, unknown>,
) => { ok: true } | { ok: false; block: string };
assert.equal(typeof protectAvailability, "function", "protectAvailability");

const protectedUiOf = fn<(b: unknown) => unknown>("protectedUiOf");
const structuralShellOf = fn<(ui: unknown) => boolean>("structuralShellOf");
const serverProtectedOf =
  fn<(p: boolean, s: boolean) => boolean>("serverProtectedOf");
const tauriE2eeOffOf =
  fn<
    (i: {
      tauri: boolean;
      bridgePresent: boolean;
      capable: boolean;
      status: { enabled: boolean; published: boolean } | undefined;
    }) => boolean
  >("tauriE2eeOffOf");
const shieldRecheckInMs =
  fn<(v: Partial<ProtectedChannelView> | null, now: number) => number | null>(
    "shieldRecheckInMs",
  );
const shouldRunOpenLifecycle = fn<
  (i: {
    windowCtxId: string;
    channelType: string | undefined;
    protectedOrPinned: boolean;
  }) => boolean
>("shouldRunOpenLifecycle");
const rawProtectedRead =
  fn<(id: string, body: unknown) => { apply: boolean; value?: unknown }>(
    "rawProtectedRead",
  );
const readChannelProtectedFlag = fn<
  (client: unknown, id: string) => Promise<void>
>("readChannelProtectedFlag");

const ID = "01J000000000000000000000AB";

function fakeClient(answer: () => Promise<unknown>) {
  const applied: [string, unknown, boolean][] = [];
  const gets: string[] = [];
  return {
    applied,
    gets,
    client: {
      api: {
        get: (path: string) => {
          gets.push(path);
          return answer();
        },
      },
      applyProtectedFlag: (id: string, value: unknown, full: boolean) => {
        applied.push([id, value, full]);
      },
    },
  };
}

describe("protectedUiOf", () => {
  const full = () => ({
    protectedTextCapable: () => true,
    protectedOpen: () => {},
    protectedClose: () => {},
    protectedChannels: new Map(),
    protectedViews: new Map(),
    protectedTimelineMarkers: new Map(),
  });
  it("accepts a bridge with the whole surface", () => {
    const b = full();
    assert.equal(protectedUiOf(b), b);
  });
  it("rejects an absent bridge or a missing member", () => {
    assert.equal(protectedUiOf(undefined), null);
    assert.equal(protectedUiOf(null), null);
    for (const key of Object.keys(full())) {
      const b: Record<string, unknown> = full();
      delete b[key];
      assert.equal(protectedUiOf(b), null, key);
    }
  });
});

describe("serverProtected uses the strip latch (W4a audit HIGH 1)", () => {
  it("is true only for protected and not stripped", () => {
    assert.equal(serverProtectedOf(true, false), true);
    assert.equal(serverProtectedOf(true, true), false);
    assert.equal(serverProtectedOf(false, false), false);
    assert.equal(serverProtectedOf(false, true), false);
  });
  it("a stripped pinned channel reaches A2 step 1 (unverified)", () => {
    const e = explainShield(
      shieldInputsFromView(
        null,
        {
          serverProtected: serverProtectedOf(true, true),
          locallyPinned: true,
          capable: true,
        },
        0,
      ),
    );
    assert.deepEqual(e, {
      state: "unverified",
      step: "1",
      notice: "flag_stripped",
    });
  });
});

describe("tauriE2eeOffOf (notice only)", () => {
  const base = {
    tauri: true,
    bridgePresent: true,
    capable: false,
    status: { enabled: false, published: false },
  };
  it("Tauri, incapable, E2EE off or unpublished → true", () => {
    assert.equal(tauriE2eeOffOf(base), true);
    assert.equal(
      tauriE2eeOffOf({ ...base, status: { enabled: true, published: false } }),
      true,
    );
  });
  it("anything else → false", () => {
    assert.equal(tauriE2eeOffOf({ ...base, tauri: false }), false);
    assert.equal(tauriE2eeOffOf({ ...base, bridgePresent: false }), false);
    assert.equal(tauriE2eeOffOf({ ...base, capable: true }), false);
    assert.equal(tauriE2eeOffOf({ ...base, status: undefined }), false);
    assert.equal(
      tauriE2eeOffOf({ ...base, status: { enabled: true, published: true } }),
      false,
    );
  });
});

describe("structuralShellOf (S7 D9)", () => {
  it("is the bridge's structuralShell(), true only for a literal true", () => {
    assert.equal(structuralShellOf({ structuralShell: () => true }), true);
    for (const answer of [false, undefined, null, 1, "true"]) {
      assert.equal(
        structuralShellOf({ structuralShell: () => answer }),
        false,
        String(answer),
      );
    }
  });
  it("no bridge surface, or no method → false", () => {
    assert.equal(structuralShellOf(null), false);
    assert.equal(structuralShellOf({}), false);
    assert.equal(structuralShellOf({ structuralShell: true }), false);
  });
});

// ---------------------------------------------------------------------------
// S7 D9 notice split per transport (FE-F9)
// ---------------------------------------------------------------------------

type Notice = "enable_e2ee" | "not_available";

const OK_PROBE = {
  state: "ok",
  value: { protocol: TEXT_PROTOCOL, listenerBridge: true },
} as const;

const DEFAULT_INPUT: StructuralInput = {
  transport: "web",
  platform: "",
  electronProtocol: undefined,
  androidProbe: null,
  popout: false,
  overlay: false,
  flag: "on",
};

/**
 * The window globals each transport really has, so a Tauri-only probe (the
 * W4 check this replaced) reads its real answer in these cases too.
 */
function windowFor(i: StructuralInput): Record<string, unknown> {
  switch (i.transport) {
    case "tauri":
      return { __TAURI__: { core: { invoke: () => undefined } } };
    case "electron":
      return { slogaShell: { e2ee: { protectedText: i.electronProtocol } } };
    case "capacitor":
      return { Capacitor: { getPlatform: () => i.platform } };
    case "web":
      return {};
  }
}

/** Runs `f` with `globalThis.window` set for this transport. */
function inWindowOf<T>(i: StructuralInput, f: () => T): T {
  const g = globalThis as { window?: unknown };
  const had = "window" in g;
  const prev = g.window;
  g.window = windowFor(i);
  try {
    return f();
  } finally {
    if (had) g.window = prev;
    else delete g.window;
  }
}

const TRANSPORT_CASES: {
  name: string;
  input: Partial<StructuralInput>;
  notice: Notice;
}[] = [
  {
    name: "tauri main window",
    input: { transport: "tauri" },
    notice: "enable_e2ee",
  },
  {
    name: "tauri main window, flag unknown (not consulted)",
    input: { transport: "tauri", flag: "unknown" },
    notice: "enable_e2ee",
  },
  {
    name: "electron capable (protocol 2, flag on)",
    input: { transport: "electron", electronProtocol: TEXT_PROTOCOL },
    notice: "enable_e2ee",
  },
  {
    name: "electron capable, flag unknown (hold)",
    input: {
      transport: "electron",
      electronProtocol: TEXT_PROTOCOL,
      flag: "unknown",
    },
    notice: "enable_e2ee",
  },
  {
    name: "electron not capable (no protectedText)",
    input: { transport: "electron" },
    notice: "not_available",
  },
  {
    name: "electron not capable (protocol 1, an S1 shell)",
    input: { transport: "electron", electronProtocol: 1 },
    notice: "not_available",
  },
  {
    name: "electron, server flag off",
    input: {
      transport: "electron",
      electronProtocol: TEXT_PROTOCOL,
      flag: "off",
    },
    notice: "not_available",
  },
  {
    name: "android capable (probe ok, flag on)",
    input: {
      transport: "capacitor",
      platform: "android",
      androidProbe: OK_PROBE,
    },
    notice: "enable_e2ee",
  },
  {
    name: "android probe pending (hold)",
    input: {
      transport: "capacitor",
      platform: "android",
      androidProbe: { state: "pending" },
    },
    notice: "enable_e2ee",
  },
  {
    name: "android legacy bridge",
    input: {
      transport: "capacitor",
      platform: "android",
      androidProbe: {
        state: "ok",
        value: { protocol: TEXT_PROTOCOL, listenerBridge: false },
      },
    },
    notice: "not_available",
  },
  {
    name: "android probe failed",
    input: {
      transport: "capacitor",
      platform: "android",
      androidProbe: { state: "failed" },
    },
    notice: "not_available",
  },
  {
    name: "android, server flag off",
    input: {
      transport: "capacitor",
      platform: "android",
      androidProbe: OK_PROBE,
      flag: "off",
    },
    notice: "not_available",
  },
  {
    name: "ios",
    input: { transport: "capacitor", platform: "ios" },
    notice: "not_available",
  },
  { name: "web", input: { transport: "web" }, notice: "not_available" },
  {
    name: "tauri popout",
    input: { transport: "tauri", popout: true },
    notice: "not_available",
  },
  {
    name: "electron popout (capable shell)",
    input: {
      transport: "electron",
      electronProtocol: TEXT_PROTOCOL,
      popout: true,
    },
    notice: "not_available",
  },
  {
    name: "tauri overlay",
    input: { transport: "tauri", overlay: true },
    notice: "not_available",
  },
];

/**
 * A bridge whose `structuralShell()` is `structuralState(...).structural`
 * (C3's wiring) and which is not capable, then the hooks' and the settings
 * page's notice for it.
 */
function noticesFor(
  input: StructuralInput,
  status: { enabled: boolean; published: boolean },
): { shell: boolean; shield: unknown; page: unknown } {
  const ui = {
    protectedTextCapable: () => false,
    structuralShell: () => structuralState(input).structural,
  };
  return inWindowOf(input, () => {
    const shell = structuralShellOf(ui);
    const off = tauriE2eeOffOf({
      tauri: shell,
      bridgePresent: true,
      capable: false,
      status,
    });
    const shield = explainShield(
      shieldInputsFromView(
        null,
        {
          serverProtected: true,
          locallyPinned: false,
          capable: false,
          tauriE2eeOff: off,
        },
        0,
      ),
    )?.notice;
    const a = protectAvailability({
      flagEnabled: true,
      capable: false,
      tauriE2eeOff: off,
      selfPrivileged: false,
      hasMessages: false,
      seats: null,
      defaultDeviceCap: 3,
    });
    return { shell, shield, page: a.ok ? "offered" : a.block };
  });
}

describe("notice split per transport (S7 D9, FE-F9)", () => {
  for (const c of TRANSPORT_CASES) {
    const input = { ...DEFAULT_INPUT, ...c.input };
    it(`${c.name}, E2EE off or unprovisioned → ${c.notice}`, () => {
      for (const status of [
        { enabled: false, published: false },
        { enabled: true, published: false },
      ]) {
        const n = noticesFor(input, status);
        assert.equal(n.shell, c.notice === "enable_e2ee", "structural shell");
        assert.equal(n.shield, c.notice, "shield notice");
        assert.equal(n.page, c.notice, "settings block");
      }
    });
  }
  it("E2EE on but not capable is never enable_e2ee, on any transport", () => {
    for (const c of TRANSPORT_CASES) {
      const n = noticesFor(
        { ...DEFAULT_INPUT, ...c.input },
        { enabled: true, published: true },
      );
      assert.equal(n.shield, "not_available", c.name);
      assert.equal(n.page, "not_available", c.name);
    }
  });
});

describe("shieldRecheckInMs", () => {
  it("times the step 6 grace from rosterMismatchSinceMs", () => {
    assert.equal(
      shieldRecheckInMs({ rosterMismatchSinceMs: 1_000 }, 11_000),
      50_000,
    );
    assert.equal(
      shieldRecheckInMs({ rosterMismatchSinceMs: 1_000 }, 61_000),
      null,
    );
    assert.equal(shieldRecheckInMs({ rosterMismatchSinceMs: null }, 0), null);
    assert.equal(shieldRecheckInMs(null, 0), null);
  });
});

describe("shouldRunOpenLifecycle (D27, choice 7)", () => {
  const main = {
    windowCtxId: "main",
    channelType: "TextChannel",
    protectedOrPinned: true,
  };
  it("runs in the main window for a protected text channel", () => {
    assert.equal(shouldRunOpenLifecycle(main), true);
  });
  it("never in a chat window", () => {
    assert.equal(
      shouldRunOpenLifecycle({ ...main, windowCtxId: "chat-1" }),
      false,
    );
  });
  it("never for an unprotected or non-text channel", () => {
    assert.equal(
      shouldRunOpenLifecycle({ ...main, protectedOrPinned: false }),
      false,
    );
    for (const t of ["DirectMessage", "Group", "Thread", "Forum", undefined]) {
      assert.equal(shouldRunOpenLifecycle({ ...main, channelType: t }), false);
    }
  });
});

describe("rawProtectedRead", () => {
  it("only a body for this id applies", () => {
    assert.deepEqual(rawProtectedRead(ID, { _id: ID, protected: true }), {
      apply: true,
      value: true,
    });
    assert.deepEqual(rawProtectedRead(ID, { _id: ID }), {
      apply: true,
      value: undefined,
    });
    for (const b of [null, undefined, "x", [], { _id: "OTHER" }, {}]) {
      assert.deepEqual(rawProtectedRead(ID, b), { apply: false });
    }
  });
});

describe("readChannelProtectedFlag: applyProtectedFlag after EVERY raw GET", () => {
  it("protected: true → apply(id, true, full)", async () => {
    const f = fakeClient(async () => ({ _id: ID, protected: true }));
    await readChannelProtectedFlag(f.client, ID);
    assert.deepEqual(f.gets, [`/channels/${ID}`]);
    assert.deepEqual(f.applied, [[ID, true, true]]);
  });
  it("a full object without the flag → apply(id, undefined, full) (strip)", async () => {
    const f = fakeClient(async () => ({ _id: ID, name: "x" }));
    await readChannelProtectedFlag(f.client, ID);
    assert.deepEqual(f.applied, [[ID, undefined, true]]);
  });
  it("protected: false → apply(id, false, full)", async () => {
    const f = fakeClient(async () => ({ _id: ID, protected: false }));
    await readChannelProtectedFlag(f.client, ID);
    assert.deepEqual(f.applied, [[ID, false, true]]);
  });
  it("a failed or foreign read never applies and never rejects", async () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      for (const answer of [
        () => Promise.reject(new Error("404")),
        async () => ({ _id: "OTHER", protected: false }),
        async () => null,
      ]) {
        const f = fakeClient(answer);
        await readChannelProtectedFlag(f.client, ID);
        assert.deepEqual(f.applied, []);
      }
    } finally {
      console.warn = warn;
    }
  });
});

// ---------------------------------------------------------------------------
// Source scan of the hooks themselves (they cannot run under Node)
// ---------------------------------------------------------------------------

/** The body of `export function <name>(` up to the next top-level export. */
function bodyOf(name: string): string {
  const decl = new RegExp(`export (async )?function ${name}\\(`, "g");
  const all = [...source.matchAll(decl)];
  assert.equal(all.length, 1, `${name}: ${all.length} definitions`);
  const start = all[0].index;
  const next = source
    .slice(start + 1)
    .search(/\n(\/\*\*|export |const |function |type )/);
  return next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);
}

describe("hook structure (scan)", () => {
  it("read-only hooks send nothing and run no lifecycle", () => {
    for (const name of [
      "useProtectedShield",
      "useProtectedMessage",
      "useProtectedTimeline",
    ]) {
      const b = bodyOf(name);
      for (const bad of [
        "api.get",
        "readChannelProtectedFlag",
        "protectedOpen",
        "protectedClose",
        "setInterval",
      ]) {
        assert.ok(!b.includes(bad), `${name} contains ${bad}`);
      }
    }
  });
  it("the shield is A2's, fed by serverProtectedOf with the strip latch", () => {
    const b = bodyOf("useProtectedShield");
    assert.match(b, /explainShield\(\s*shieldInputsFromView\(/);
    assert.match(
      b,
      /serverProtectedOf\(\s*[^;]*isProtected[^;]*isProtectedFlagStripped\(id\)/,
    );
    assert.ok(!/verdict/.test(source), "shield logic reimplemented here");
  });
  it("the lifecycle is gated, reads now + every 60 s, and closes", () => {
    const b = bodyOf("useProtectedChannelOpen");
    assert.match(b, /shouldRunOpenLifecycle\(/);
    assert.match(b, /useWindowCtx\(\)\.id/);
    assert.match(b, /protectedOpen\(id\)/);
    assert.match(b, /protectedClose\(id\)/);
    assert.match(b, /setInterval\(read, REFRESH_INTERVAL_MS\)/);
    assert.match(b, /readChannelProtectedFlag\(c, id\)/);
  });
  it("the only raw channel GET is readChannelProtectedFlag's", () => {
    const hits = source.match(/api\.get\(/g) ?? [];
    assert.equal(hits.length, 1);
    assert.ok(bodyOf("readChannelProtectedFlag").includes("api.get("));
  });
});

describe("S7 D9 notice split wiring (scan)", () => {
  const HOOK = code(source);
  const PAGE = code(settingsSource);

  it("no Tauri-only probe is left in either file", () => {
    for (const [tag, src] of [
      ["hooks", HOOK],
      ["settings", PAGE],
    ] as const) {
      assert.doesNotMatch(src, /__TAURI__/, `${tag}: __TAURI__ probe`);
      assert.doesNotMatch(src, /\bisTauriShell\b/, `${tag}: isTauriShell`);
    }
  });
  it("the shield reads structuralShellOf(api) inside its memo", () => {
    const b = code(bodyOf("useProtectedShield"));
    assert.doesNotMatch(b, /\bconst tauri\b/, "a one-shot shell read");
    const api = b.indexOf("const api = ui();");
    const shell = b.search(/\btauri: structuralShellOf\(api\),/);
    assert.ok(api !== -1, "const api = ui(); missing");
    assert.ok(shell > api, "tauri: structuralShellOf(api) missing or early");
    assert.ok(
      b.lastIndexOf("createMemo(", shell) > b.indexOf("createEffect("),
      "the shell read is not in the shield memo",
    );
  });
  it("the settings page reads structuralShellOf(ui()) for every notice", () => {
    assert.match(
      PAGE,
      /import \{\s*protectedUiOf,\s*structuralShellOf,\s*tauriE2eeOffOf,\s*useProtectedShield,\s*\} from "@revolt\/client\/useProtectedChannel";/,
    );
    assert.match(
      PAGE,
      /const tauriE2eeOff = \(\) =>\s*tauriE2eeOffOf\(\{\s*tauri: structuralShellOf\(ui\(\)\),/,
    );
    for (const site of [
      'notice: tauriE2eeOff() ? "enable_e2ee" : "not_available",',
      "tauriE2eeOff: tauriE2eeOff(),",
      'noticeCopy(tauriE2eeOff() ? "enable_e2ee" : "not_available")',
    ]) {
      assert.ok(PAGE.includes(site), `settings: ${site}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Protected servers: the hooks run, with the real snapshot store
// ---------------------------------------------------------------------------

type ShieldRead = Record<string, unknown> & { state: string; cause?: string };
type HookView = {
  shield: () => { state: string; reason: string; channelIds: string[] } | null;
  protectedServerCheck: () => unknown;
  protectedServerBatch: () => unknown;
  retryNow(id: string): void;
  retryProtectedServerList(): Promise<void>;
};
const useProtectedShield =
  fn<(id: string) => () => ShieldRead | null>("useProtectedShield");
const useProtectedServer = fn<(id: string) => HookView>("useProtectedServer");
type StoreModule = typeof import("./protectedServerStore");
const { installServerSnapshots, protectedShieldServer, serverSnapshotsOf } =
  storeMod as unknown as StoreModule;

const T0 = 1_700_000_000_000;
const TICK_MS = 30_000;

const greenView = (id: string, native: Record<string, unknown> = {}) =>
  ({
    channelId: id,
    seatListError: null,
    groupError: null,
    native: {
      channel_id: id,
      group_id: "G",
      epoch: 7,
      state: "active",
      members: [{ on_signed_list: true, removed_locally: false }],
      seat_list: { version: 3 },
      owner_pin: { status: "pinned" },
      self_seated: true,
      roster_matches_list: true,
      verdict: "ok",
      server_bound: "S",
      owner_signer: "known",
      ...native,
    },
    serverGroup: null,
    rosterMismatchSinceMs: null,
    signerLeafMissingRetries: 0,
    welcomeRetriesExhausted: false,
  }) as unknown as ProtectedChannelView;

const answerFor = (ids: string[], over = {}) =>
  stateAnswer(
    "S",
    ids.map((id) => channelAnswer(id, { group_id: "G" })),
    over,
  );

/**
 * Server S (Protected) with the channels A and B, server O (ordinary) with
 * the protected channel X. All of them in order.
 */
function world(
  over: { bridge?: boolean; canBind?: boolean; listOwed?: boolean } = {},
) {
  const listeners = new Map<string, (...a: unknown[]) => void>();
  const channel = (id: string, serverId: string) => ({
    id,
    serverId,
    type: "TextChannel",
    isVoice: false,
    isAnnouncement: false,
    noText: false,
    isProtected: true,
  });
  const channels = new Map(
    [channel("A", "S"), channel("B", "S"), channel("X", "O")].map((c) => [
      c.id,
      c,
    ]),
  );
  const servers = new Map(
    ["S", "O"].map((id) => [
      id,
      {
        id,
        channels: [...channels.values()].filter((c) => c.serverId === id),
        mislabelledChannels: [],
        unlistedChannels: [],
      },
    ]),
  );
  const pins = { gate: "open", storeFailed: false };
  const calls: string[] = [];
  /** This device's store: whether it is usable, and answers the pin call. */
  const native = { capable: true, answers: true, told: 0, state: "active" };
  /** The stored batch of S, as the owner's part of the bridge has it. */
  const stored: { batch: unknown } = { batch: null };
  const bridge = {
    protectedServerOwner: () => ({
      progress: () => stored.batch,
      dismiss: (id: string) => {
        calls.push(`dismiss ${id}`);
        stored.batch = null;
        return true;
      },
    }),
    protectedTextCapable: () => native.capable,
    protectedOpen: () => assert.fail("opened"),
    protectedClose: () => assert.fail("closed"),
    structuralShell: () => true,
    protectedChannels: new ReactiveMap(
      ["A", "B", "X"].map((id) => [
        id,
        // X belongs to no Protected server, so it is tied to none
        greenView(id, id === "X" ? { server_bound: undefined } : {}),
      ]),
    ),
    protectedViews: new Map(),
    protectedTimelineMarkers: new Map(),
    status: new Map(),
    protectedServerCanBind: () => over.canBind !== false,
    protectedServerListOwed: () => over.listOwed === true,
    protectedServerBoundOwner: () => undefined,
    protectedServerCheck: new ReactiveMap<string, string>(),
    protectedServerBatches: new ReactiveMap<string, unknown>(),
    retryNow: (id: string) => void calls.push(`now ${id}`),
    retryProtectedServerList: async () => void calls.push("list"),
  };
  const client = {
    e2ee: over.bridge === false ? undefined : bridge,
    protectedServers: {
      has: (id: string) => id === "S",
      serverOf: () => undefined,
      get gate() {
        return pins.gate;
      },
      get storeFailed() {
        return pins.storeFailed;
      },
    },
    protectedPins: new Set(["A", "B", "X"]),
    protTanks: new Map(),
    channels: {
      get: (id: string) => channels.get(id),
      toList: () => [...channels.values()],
    },
    servers: {
      get: (id: string) => servers.get(id),
      has: (id: string) => servers.has(id),
      toList: () => [...servers.values()],
    },
    isProtectedFlagStripped: () => false,
    isProtectedChannel: () => true,
    authenticationHeader: ["X-Session-Token", "t"],
    options: { baseURL: "http://api" },
    on: (event: string, f: () => void) => listeners.set(event, f),
    events: { on: () => {} },
  };
  return {
    client,
    bridge,
    pins,
    calls,
    native,
    stored,
    ready: () => listeners.get("ready")!(),
  };
}
type World = Pick<
  ReturnType<typeof world>,
  "bridge" | "calls" | "native" | "stored" | "ready"
> & { client: unknown };

/** Runs `f` with the hooks alive, a clock that stands still and no network. */
async function inWorld(
  w: World,
  f: (at: {
    settle(): Promise<void>;
    /** Time goes by, in the steps of the snapshot store's own clock. */
    pass(ms: number): Promise<void>;
    fail(): void;
    connect(): Promise<void>;
    /** The bridge tells this device's store about S. */
    tell(): void;
    /** How often the server was asked about S. */
    asked(): number;
    run<T>(hook: () => T): T;
  }) => Promise<void>,
): Promise<void> {
  const realFetch = globalThis.fetch;
  let failing = false;
  let asked = 0;
  globalThis.fetch = (async (url: string) => {
    // O is asked about as well: it has a protected channel
    if (url !== "http://api/servers/S/protected_state") {
      return { status: 404, json: async () => null };
    }
    asked += 1;
    if (failing) throw new Error("offline");
    const { state } = w.native;
    return {
      status: 200,
      json: async () => answerFor(["A", "B"], { state }),
    };
  }) as unknown as typeof fetch;
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
  const warn = mock.method(console, "warn", () => {});
  held.protectedSpecClient = w.client;
  const c = w.client as never;
  const end = installServerSnapshots(c);
  const { store } = serverSnapshotsOf(c)!;
  const tell = () => {
    if (!w.native.capable) return;
    w.native.told += 1;
    if (!w.native.answers) return;
    store.setPinFacts("S", { conflicts: new Map(), ownerConflict: false });
  };
  // As the bridge does it: once with every new snapshot
  let seen: number | undefined;
  store.subscribe((id) => {
    const at = store.snapshotOf("S")?.fetchedAt;
    if (id !== "S" || at === undefined || at === seen) return;
    seen = at;
    tell();
  });
  const roots: (() => void)[] = [];
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= TICK_MS) {
      mock.timers.tick(Math.min(left, TICK_MS));
      await settle();
    }
  };
  try {
    await f({
      settle,
      pass,
      fail: () => void (failing = true),
      connect: async () => {
        store.opened("S");
        w.ready();
        await pass(1);
      },
      tell,
      asked: () => asked,
      run: (hook) =>
        createRoot((dispose) => {
          roots.push(dispose);
          return hook();
        }),
    });
  } finally {
    for (const dispose of roots) dispose();
    end();
    warn.mock.restore();
    mock.timers.reset();
    globalThis.fetch = realFetch;
    held.protectedSpecClient = undefined;
  }
}

const composerOf = (s: ShieldRead | null) =>
  shieldPresentation(s!.state as never).composer;

describe("useProtectedShield in a Protected server", () => {
  // Control: hand no `server` to the shield, or don't read the clock anew.
  it("the box closes when the snapshot is 12 minutes old, with no event", async () => {
    const w = world();
    await inWorld(w, async (t) => {
      const shield = t.run(() => useProtectedShield("A"));
      assert.equal(shield()?.cause, "snapshot_stale");
      await t.connect();
      assert.equal(shield()?.state, "protected");
      assert.equal(composerOf(shield()), "enabled");
      t.fail();
      await t.pass(SNAPSHOT_STALE_MS - TICK_MS);
      assert.equal(shield()?.state, "protected");
      await t.pass(2 * TICK_MS);
      assert.equal(shield()?.cause, "snapshot_stale");
      assert.equal(composerOf(shield()), "disabled");
    });
  });

  // Control: give every channel a `server`.
  it("a channel of any other server gets what it always got", async () => {
    const w = world();
    await inWorld(w, async (t) => {
      const shield = t.run(() => useProtectedShield("X"));
      const before = shield();
      assert.deepEqual(before, {
        state: "protected",
        step: "8",
        notice: null,
        view: w.bridge.protectedChannels.get("X"),
        serverProtected: true,
        locallyPinned: true,
        capable: true,
      });
      await t.connect();
      await t.pass(2 * SNAPSHOT_STALE_MS);
      assert.equal(shield(), before, "not even computed again");
    });
  });

  // Control: drop the rule for a bound channel without a server in step 8.
  it("a channel this device ties to a server the list doesn't have is not green", async () => {
    const w = world();
    w.bridge.protectedChannels.set("X", greenView("X", { server_bound: "Z" }));
    await inWorld(w, async (t) => {
      const shield = t.run(() => useProtectedShield("X"));
      await t.connect();
      assert.deepEqual(
        [shield()?.state, shield()?.cause],
        ["resecuring", "not_compared"],
      );
      assert.equal(composerOf(shield()), "disabled");
    });
  });

  // Control: drop `canBind` in `protectedShieldServer`.
  it("a channel not tied to the server yet is not green, where the app can tell", async () => {
    for (const [canBind, state] of [
      [true, "resecuring"],
      [false, "protected"],
    ] as const) {
      const w = world({ canBind });
      w.bridge.protectedChannels.set(
        "A",
        greenView("A", { server_bound: undefined }),
      );
      await inWorld(w, async (t) => {
        const shield = t.run(() => useProtectedShield("A"));
        await t.connect();
        assert.equal(shield()?.state, state, String(canBind));
      });
    }
  });

  // Control: drop the `owner_conflict` line of `serverConflict`.
  it("another owner than the one held here: every channel is red", async () => {
    const w = world();
    await inWorld(w, async (t) => {
      const all = ["A", "B"].map((id) => t.run(() => useProtectedShield(id)));
      const x = t.run(() => useProtectedShield("X"));
      await t.connect();
      assert.deepEqual(
        all.map((s) => s()?.state),
        ["protected", "protected"],
      );
      serverSnapshotsOf(w.client as never)!.store.setPinFacts("S", {
        conflicts: new Map(),
        ownerConflict: true,
      });
      for (const s of all) {
        assert.deepEqual([s()?.state, s()?.cause], ["unverified", "conflict"]);
      }
      assert.equal(x()?.state, "protected");
    });
  });
});

describe("useProtectedServer", () => {
  const read = (v: HookView) => [v.shield()?.state, v.shield()?.reason];

  // Control: feed a fixed clock, or leave the snapshot out.
  it("follows the snapshot, and ends green by time alone", async () => {
    await inWorld(world(), async (t) => {
      const v = t.run(() => useProtectedServer("S"));
      assert.deepEqual(read(v), ["checking", "list_checking"]);
      await t.connect();
      assert.deepEqual(read(v), ["protected", null]);
      t.fail();
      await t.pass(SNAPSHOT_STALE_MS - TICK_MS);
      assert.deepEqual(read(v), ["protected", null]);
      await t.pass(2 * TICK_MS);
      assert.deepEqual(read(v), ["checking", "snapshot_stale"]);
    });
  });

  // Control: answer for a server that is not held as Protected.
  it("has no shield for any other server", async () => {
    await inWorld(world(), async (t) => {
      await t.connect();
      assert.equal(t.run(() => useProtectedServer("O")).shield(), null);
      assert.equal(t.run(() => useProtectedServer("")).shield(), null);
    });
  });

  // Control: fix each of the four inputs at its good value.
  it("passes on what the pins, the shell and the store say", async () => {
    const rows: [
      string,
      (w: ReturnType<typeof world>) => void,
      { canBind?: boolean; listOwed?: boolean },
    ][] = [
      ["list_checking", (w) => void (w.pins.gate = "checking"), {}],
      // The wait was too long: nothing here turns green by that
      ["list_checking", () => {}, { listOwed: true }],
      ["pin_not_stored", (w) => void (w.pins.storeFailed = true), {}],
      ["app_outdated", () => {}, { canBind: false }],
      ["channel_not_bound", (w) => unbind(w), {}],
    ];
    const unbind = (w: ReturnType<typeof world>) =>
      w.bridge.protectedChannels.set(
        "B",
        greenView("B", { server_bound: undefined }),
      );
    for (const [reason, change, over] of rows) {
      const w = world(over);
      change(w);
      await inWorld(w, async (t) => {
        const v = t.run(() => useProtectedServer("S"));
        await t.connect();
        assert.equal(v.shield()?.reason, reason);
        assert.notEqual(v.shield()?.state, "protected");
      });
    }
  });

  // Control: drop the timer effect.
  it("a wrong member list turns the server red after its minute", async () => {
    const w = world();
    await inWorld(w, async (t) => {
      const v = t.run(() => useProtectedServer("S"));
      await t.connect();
      // Between two ticks of the store, so only the hook's own timer is left
      await t.pass(10_000);
      w.bridge.protectedChannels.set("B", {
        ...greenView("B", { verdict: "roster_mismatch" }),
        rosterMismatchSinceMs: Date.now(),
      } as ProtectedChannelView);
      assert.deepEqual(read(v), ["resecuring", "channel_resecuring"]);
      serverSnapshotsOf(w.client as never)!.store.dispose();
      mock.timers.tick(60_002);
      await t.settle();
      assert.deepEqual(read(v), ["unverified", "channel_unverified"]);
      assert.deepEqual(v.shield()?.channelIds, ["B"]);
    });
  });

  // Control: read another key, or call nothing.
  it("hands on what the screens need of the bridge", async () => {
    const w = world();
    await inWorld(w, async (t) => {
      const v = t.run(() => useProtectedServer("S"));
      assert.equal(v.protectedServerCheck(), undefined);
      assert.equal(v.protectedServerBatch(), undefined);
      w.bridge.protectedServerCheck.set("state", "failed");
      const batch = {
        serverId: "S",
        done: ["A"],
        waiting: ["B"],
        leftOut: [],
        total: 2,
      };
      w.bridge.protectedServerBatches.set("S", batch);
      w.bridge.protectedServerBatches.set("O", { serverId: "O", total: 1 });
      assert.equal(v.protectedServerCheck(), "failed");
      assert.equal(v.protectedServerBatch(), batch);
      assert.deepEqual(w.calls, [], "nothing by itself");
      v.retryNow("A");
      await v.retryProtectedServerList();
      assert.deepEqual(w.calls, ["now A", "list"]);
    });
  });

  // Control: read the bridge without asking whether there is one.
  it("without a bridge: never green, and every call is harmless", async () => {
    await inWorld(world({ bridge: false }), async (t) => {
      const v = t.run(() => useProtectedServer("S"));
      await t.connect();
      assert.equal(v.shield()?.state, "not_available");
      assert.equal(v.protectedServerCheck(), undefined);
      assert.equal(v.protectedServerBatch(), undefined);
      v.retryNow("A");
      await v.retryProtectedServerList();
    });
  });
});

describe("until this device's store has answered for the server", () => {
  const both = (t: { run<T>(hook: () => T): T }) => {
    const shield = t.run(() => useProtectedShield("A"));
    const { shield: server } = t.run(() => useProtectedServer("S"));
    return () => [shield()?.cause ?? shield()?.state, server()?.reason ?? null];
  };
  const CHECKING = ["list_checking", "list_checking"];
  const GREEN = ["protected", null];

  // Control: let `pinAnswered` be true from the start.
  it("nothing is green, also after a failed answer, and the box is closed", async () => {
    const w = world();
    w.native.answers = false;
    await inWorld(w, async (t) => {
      const read = both(t);
      await t.connect();
      assert.equal(w.native.told, 1);
      assert.deepEqual(read(), CHECKING);
      await t.pass(5 * TICK_MS);
      assert.deepEqual(read(), CHECKING);
      // Its account is known since the first key packages: told right then
      w.native.answers = true;
      t.tell();
      assert.deepEqual(read(), GREEN);
    });
  });

  // Control: don't read again on the tick, or read although it answered.
  it("a call that failed is made again within the minute, and only then", async () => {
    const w = world();
    w.native.answers = false;
    await inWorld(w, async (t) => {
      const read = both(t);
      await t.connect();
      await t.pass(2 * TICK_MS);
      assert.ok(w.native.told >= 2, `told ${w.native.told} times`);
      w.native.answers = true;
      await t.pass(2 * TICK_MS);
      assert.deepEqual(read(), GREEN);
      const asked = t.asked();
      await t.pass(6 * TICK_MS);
      assert.equal(t.asked(), asked);
    });
  });

  // Control: don't ask whether the last reading failed.
  it("a server that doesn't answer is not asked more often for it", async () => {
    const w = world();
    w.native.answers = false;
    await inWorld(w, async (t) => {
      await t.connect();
      t.fail();
      const asked = t.asked();
      await t.pass(10 * TICK_MS);
      assert.ok(t.asked() - asked <= 5, `${t.asked() - asked} more`);
    });
  });

  // Control: wait for an answer in every app.
  it("an older app and a browser never wait for one", async () => {
    for (const over of [{ canBind: false }, { bridge: false }]) {
      const w = world(over);
      w.native.answers = false;
      await inWorld(w, async (t) => {
        const shield = t.run(() => useProtectedShield("A"));
        const v = t.run(() => useProtectedServer("S"));
        await t.connect();
        const asked = t.asked();
        await t.pass(4 * TICK_MS);
        assert.equal(t.asked(), asked);
        assert.equal(
          shield()?.state,
          (over.bridge ?? true) ? "protected" : "not_available",
        );
        assert.notEqual(v.shield()?.reason, "list_checking");
      });
    }
  });

  // Control: ask although the store can't be used.
  it("a locked store or another account's: 'not available', then green soon after", async () => {
    const w = world();
    w.native.capable = false;
    await inWorld(w, async (t) => {
      const shield = t.run(() => useProtectedShield("A"));
      await t.connect();
      const asked = t.asked();
      await t.pass(4 * TICK_MS);
      assert.equal(shield()?.state, "not_available");
      assert.equal(t.asked(), asked, "nothing to ask for meanwhile");
      w.native.capable = true;
      await t.pass(2 * TICK_MS);
      assert.equal(shield()?.state, "protected");
    });
  });

  // Control: keep the answers when the client ends, or take a late one.
  it("a sign-out ends it: a late answer and the next client start anew", async () => {
    const w = world();
    let old: ReturnType<typeof serverSnapshotsOf>;
    await inWorld(w, async (t) => {
      const read = both(t);
      await t.connect();
      assert.deepEqual(read(), GREEN);
      old = serverSnapshotsOf(w.client as never);
      assert.equal(old!.store.pinAnswered("S"), true);
    });
    assert.equal(old!.store.pinAnswered("S"), false);
    old!.store.setPinFacts("S", { conflicts: new Map(), ownerConflict: false });
    assert.equal(old!.store.pinAnswered("S"), false);
    const next = world();
    next.native.answers = false;
    await inWorld(next, async (t) => {
      const read = both(t);
      await t.connect();
      assert.deepEqual(read(), CHECKING);
    });
  });

  // Control: leave the snapshot out of the "Retry".
  it("'Retry' asks the store again at once", async () => {
    const w = world();
    w.native.answers = false;
    await inWorld(w, async (t) => {
      const v = t.run(() => useProtectedServer("S"));
      await t.connect();
      w.native.answers = true;
      await v.retryProtectedServerList();
      await t.pass(1);
      assert.deepEqual(v.shield()?.state, "protected");
    });
  });

  // Control: any difference between the helper and the hook.
  it("the send check is told what the box is told", async () => {
    const w = world();
    await inWorld(w, async (t) => {
      const shield = t.run(() => useProtectedShield("A"));
      await t.connect();
      const sent = (id: string) =>
        explainShield(
          shieldInputsFromView(
            w.bridge.protectedChannels.get(id),
            {
              serverProtected: true,
              locallyPinned: true,
              capable: true,
              server: protectedShieldServer(w.client as never, id),
            },
            Date.now(),
          ),
        );
      assert.equal(protectedShieldServer(w.client as never, "X"), undefined);
      assert.equal(sent("A")?.state, "protected");
      w.bridge.protectedChannels.set(
        "A",
        greenView("A", { server_bound: undefined }),
      );
      assert.equal(sent("A")?.cause, "not_compared");
      assert.equal(shield()?.cause, "not_compared");
    });
  });
});

describe("a finished batch", () => {
  const MINUTE = 60_000;
  const batch = (over: Record<string, unknown> = {}) => ({
    serverId: "S",
    kind: "seats",
    done: ["A", "B"],
    waiting: [],
    leftOut: [],
    total: 2,
    ...over,
  });

  // Control: never end it, or don't take it out of the storage.
  it("goes a minute after it was first shown, for good", async () => {
    const w = world();
    await inWorld(w, async (t) => {
      const p = batch();
      w.stored.batch = p;
      w.bridge.protectedServerBatches.set("S", p);
      const v = t.run(() => useProtectedServer("S"));
      await t.pass(MINUTE - 1);
      assert.equal(v.protectedServerBatch(), p);
      await t.pass(1);
      assert.equal(v.protectedServerBatch(), undefined);
      assert.deepEqual(w.calls, ["dismiss S"]);
    });
  });

  // Control: count only the waiting ones, or only those left out.
  it("one that is not finished stays", async () => {
    const leftOut = [{ channelId: "B", why: "refused" }];
    for (const over of [{ leftOut }, { waiting: ["B"] }, { done: [] }]) {
      const w = world();
      await inWorld(w, async (t) => {
        const p = batch(over);
        w.bridge.protectedServerBatches.set("S", p);
        const v = t.run(() => useProtectedServer("S"));
        await t.pass(5 * MINUTE);
        assert.equal(v.protectedServerBatch(), p);
        assert.deepEqual(w.calls, []);
      });
    }
  });

  // Control: end whatever is shown by then, or don't look at the stored one.
  it("never takes another batch with it", async () => {
    const w = world();
    await inWorld(w, async (t) => {
      const v = t.run(() => useProtectedServer("S"));
      w.bridge.protectedServerBatches.set("S", batch());
      await t.pass(MINUTE / 2);
      const next = batch({ waiting: ["B"] });
      w.bridge.protectedServerBatches.set("S", next);
      await t.pass(MINUTE);
      assert.equal(v.protectedServerBatch(), next);

      // A new channel's result, in front of a batch with one left out
      const failed = batch({ leftOut: [{ channelId: "B", why: "refused" }] });
      w.stored.batch = failed;
      w.bridge.protectedServerBatches.set("S", batch({ kind: "genesis" }));
      await t.pass(MINUTE);
      assert.equal(v.protectedServerBatch(), failed);
      assert.deepEqual(w.calls, []);
    });
  });
});

// ---------------------------------------------------------------------------
// The same with the real SDK client, which is told of channels by events
// ---------------------------------------------------------------------------

type Row = Record<string, unknown> & { _id: string };

const row = (id: string, over: Record<string, unknown> = {}): Row => ({
  _id: id,
  channel_type: "TextChannel",
  server: "S",
  name: id,
  ...over,
});
const TEXT = { protected: true };
const VOICE = { voice: { e2ee_mode: "EncryptedOnly" }, no_text: true };

/** A in S is encrypted, V a voice channel in order; `more` comes on top. */
function sdkWorld(more: Row[] = [], listed: string[] = ["A", "V"]) {
  const held = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    get length() {
      return held.size;
    },
    key: (i: number) => [...held.keys()][i] ?? null,
    getItem: (k: string) => held.get(k) ?? null,
    setItem: (k: string, v: string) => void held.set(k, v),
  };
  const client = new Client(
    { autoReconnect: false, baseURL: "http://api" } as never,
    { features: { autumn: {}, january: {} } } as never,
  );
  const fire = (event: Record<string, unknown>) =>
    void client.events.emit("event", event as never);
  const server = (id: string, channels: string[], over = {}) => ({
    _id: id,
    owner: "U",
    name: id,
    channels,
    default_permissions: 0,
    ...over,
  });
  fire({
    type: "Ready",
    users: [
      {
        _id: "ME",
        username: "me",
        discriminator: "0001",
        relationship: "User",
        online: true,
      },
    ],
    servers: [server("S", listed, { protected_mode: true }), server("O", [])],
    channels: [row("A", TEXT), row("V", VOICE), ...more],
    members: [],
    emojis: [],
  });
  const { bridge, calls, native, stored } = world();
  client.e2ee = bridge as never;
  const list = (channels: string[]) =>
    fire({ type: "ServerUpdate", id: "S", data: { channels } });
  return {
    client,
    bridge,
    calls,
    native,
    stored,
    fire,
    list,
    ready: () => void client.emit("ready"),
  };
}

/** The server's shield, once its answer is there. */
async function sdkShield(
  w: ReturnType<typeof sdkWorld>,
  act: () => void = () => {},
) {
  let got: ReturnType<HookView["shield"]> = null;
  await inWorld(w, async (t) => {
    const v = t.run(() => useProtectedServer("S"));
    await t.connect();
    act();
    got = v.shield();
  });
  return got as ReturnType<HookView["shield"]>;
}

describe("useProtectedServer with the real channels of the client", () => {
  const GREEN = { state: "protected", reason: null, channelIds: [] };
  const red = (reason: string, id: string) => ({
    state: "unverified",
    reason,
    channelIds: [id],
  });

  it("a server in order is green", async () => {
    assert.deepEqual(await sdkShield(sdkWorld()), GREEN);
  });

  // Control: leave out `mislabelledChannels`, or the look at `serverId`.
  it("a listed channel that names another server, or none, is red and named", async () => {
    for (const channel of [
      row("X", { ...VOICE, server: "O" }),
      row("X", { ...TEXT, server: "O" }),
      row("X", { ...VOICE, server: undefined }),
      row("X", { channel_type: "Group", server: undefined, recipients: [] }),
    ]) {
      const listed = ["A", "V", "X"];
      assert.deepEqual(
        await sdkShield(sdkWorld([channel], listed)),
        red("channel_conflict", "X"),
        JSON.stringify(channel),
      );
      // Taken off the list again, or remembered by this device alone
      const w = sdkWorld([channel], listed);
      assert.deepEqual(
        await sdkShield(w, () => w.list(["A", "V"])),
        red("channel_conflict", "X"),
      );
      const known = sdkWorld([channel]);
      known.client.protectedServers.setNative({
        serverIds: ["S"],
        channels: [["X", "S"]],
      });
      assert.deepEqual(await sdkShield(known), red("channel_conflict", "X"));
    }
    // Another server's channel is its own business
    const other = row("X", { server: "O" });
    assert.deepEqual(await sdkShield(sdkWorld([other])), GREEN);
  });

  // Control: leave out the channels the snapshot names.
  it("the same when only the server's snapshot names it", async () => {
    const w = sdkWorld([row("B", { ...TEXT, server: "O" })]);
    assert.deepEqual(await sdkShield(w), red("channel_conflict", "B"));
  });

  // Control: leave out `unlistedChannels`.
  it("a thread, a forum post, a forum or an announcement is red, listed or not", async () => {
    const thread = { channel_type: "Thread", creator: "U" };
    for (const channel of [
      row("T", { ...thread, parent_channel: "A" }),
      row("T", { ...thread, parent_channel: "F" }),
      row("T", { channel_type: "Forum" }),
      row("T", { ...TEXT, announcement: true }),
      row("T"),
    ]) {
      assert.deepEqual(
        await sdkShield(sdkWorld([channel])),
        red("channel_not_protected", "T"),
        JSON.stringify(channel),
      );
    }
    const voice = row("T", { ...VOICE, voice: { e2ee_mode: "Open" } });
    assert.deepEqual(
      await sdkShield(sdkWorld([voice])),
      red("voice_not_protected", "T"),
    );
  });

  // Control: count every text channel, listed or not.
  it("an unlisted channel in order changes nothing and is not enough", async () => {
    const more = [row("B", TEXT), row("W", VOICE)];
    assert.deepEqual(await sdkShield(sdkWorld(more)), GREEN);
    const got = await sdkShield(sdkWorld([], ["V"]));
    assert.deepEqual(
      [got?.state, got?.reason],
      ["checking", "no_text_channel"],
    );
  });

  // Control: call every id that has no object yet a conflict.
  it("a channel made or deleted never flashes red, in either order", async () => {
    const all = ["A", "V", "N"];
    const without = ["A", "V"];
    for (const over of [TEXT, VOICE]) {
      const w = sdkWorld();
      const create = () => w.fire({ type: "ChannelCreate", ...row("N", over) });
      const remove = () => w.fire({ type: "ChannelDelete", id: "N" });
      const orders = [
        [() => w.list(all), create, remove, () => w.list(without)],
        [create, () => w.list(all), () => w.list(without), remove],
      ];
      await inWorld(w, async (t) => {
        const v = t.run(() => useProtectedServer("S"));
        await t.connect();
        const seen: unknown[] = [];
        t.run(() => createEffect(() => void seen.push(v.shield()?.state)));
        for (const step of orders.flat()) {
          step();
          await t.settle();
        }
        assert.deepEqual(v.shield(), GREEN);
        assert.ok(!seen.includes("unverified"), seen.join());
        assert.ok(over === VOICE || seen.includes("checking"), seen.join());
      });
    }
  });

  // Control: call it a conflict.
  it("a channel of which only the id is held is not known yet, not red", async () => {
    const w = sdkWorld([], ["A", "V", "N"]);
    w.client.options.partials = true;
    assert.ok(w.client.channels.getOrPartial("N"));
    assert.deepEqual(await sdkShield(w), {
      state: "checking",
      reason: "channel_loading",
      channelIds: ["N"],
    });
  });
});

// Last: a refusal is remembered by the channel's id for five minutes
describe("the state of a Protected server in its channels", () => {
  const note = fn<(c: unknown, id: string, error: unknown) => boolean>(
    "noteProtTankRefusal",
  );
  const REFUSED = { source: "server", type: "ProtTankFrozen" };

  // Control: leave the server's state out of `explainShield`.
  it("the box is closed and the channel is not green where nothing is taken", async () => {
    for (const [state, box, cause] of [
      ["grace", "enabled", "server_grace"],
      ["ending", "enabled", "server_ending"],
      ["frozen", "hidden", "server_frozen"],
      ["expired", "hidden", "server_expired"],
      ["terminated", "hidden", "server_terminated"],
      ["later", "hidden", "server_unknown"],
    ]) {
      const w = world();
      w.native.state = state;
      await inWorld(w, async (t) => {
        const a = t.run(() => useProtectedShield("A"));
        const x = t.run(() => useProtectedShield("X"));
        await t.connect();
        assert.equal(a()?.cause, cause, state);
        assert.equal(composerOf(a()), box, state);
        assert.notEqual(a()?.state, "protected", state);
        // Another server's channel is as it was
        assert.equal(x()?.state, "protected", state);
      });
    }
  });

  // Control: don't ask for the server's state after a refusal.
  it("a refused message closes the box, and the server is asked why", async () => {
    const w = world();
    await inWorld(w, async (t) => {
      const a = t.run(() => useProtectedShield("A"));
      await t.connect();
      const before = t.asked();
      w.native.state = "terminated";
      assert.equal(note(w.client, "A", { type: "NotFound" }), false);
      assert.equal(composerOf(a()), "enabled");
      assert.equal(note(w.client, "A", REFUSED), true);
      assert.equal(a()?.cause, "server_stopped");
      assert.equal(composerOf(a()), "hidden");
      await t.pass(TICK_MS);
      assert.equal(a()?.cause, "server_terminated");
      assert.equal(t.asked(), before + 1);
      // A channel elsewhere: as before, and nobody is asked
      assert.equal(note(w.client, "X", REFUSED), true);
      await t.pass(TICK_MS);
      assert.equal(t.asked(), before + 1);
    });
  });
});
