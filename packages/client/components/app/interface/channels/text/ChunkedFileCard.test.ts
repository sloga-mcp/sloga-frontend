/**
 * Run with:
 *
 *     node --conditions=browser --test \
 *       components/app/interface/channels/text/ChunkedFileCard.test.ts
 *
 * Renders the real `ChunkedFileCard.tsx` (Solid, in jsdom) on a bridge that
 * is the real large-file queue (`chunkedQueue.ts`, with Solid's
 * `ReactiveMap`s as in the app) over a fake native port whose every call
 * waits for the test. Checks what a user sees and presses:
 *
 *  R1  a save that native refuses puts Save back and shows its note; a
 *      dismissed picker shows nothing;
 *  R2  a save behind a running download shows it waits, with a Cancel
 *      that names the save; the Cancel ends it and Save comes back;
 *  R3  the progress bar's aria values: unmeasured while queued, the whole
 *      percent while running;
 *  R4  Download, Retry and Cancel presses reach native as they should;
 *  R5  `arrivedTooEarly` shows its line and no button;
 *  R6  every button's accessible name starts with its visible word;
 *  R7  a card mounted again through a `<For>` over fresh objects (as
 *      Message.tsx does on every re-inject) shows the same save state, and
 *      reads its line out (the press is remembered by file, not by card).
 *
 * The component is compiled the way the app compiles it (esbuild strips the
 * types, babel-preset-solid compiles the JSX). Its lingui, Panda and Symbol
 * imports are stand-ins; `chunkedFileCardView.ts`, `chunkedClock.ts`,
 * `protectedCopy.ts`, `chunkedQueue.ts` and `humanFileSize.ts` are the real
 * files. The asserted text is the source text, not a catalog lookup.
 *
 * Known-bad control: `CHUNKED_FILE_CARD_TSX=<absolute path>` renders another
 * copy of the component; a broken copy must fail.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { Component } from "solid-js";

import type * as Queue from "../../../../client/chunkedQueue.ts";
import type { ChunkedTarget } from "../../../../client/chunkedQueue.ts";

const HERE = new URL("./ChunkedFileCard.tsx", import.meta.url);
const SOURCE_PATH = process.env.CHUNKED_FILE_CARD_TSX || fileURLToPath(HERE);
const UNDER_TEST_URL = "cfc-test:ChunkedFileCard.jsx";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("vite"))("esbuild") as {
  transformSync(code: string, opts: Record<string, unknown>): { code: string };
};
const solidPlugin = createRequire(require.resolve("vite-plugin-solid"));
const babel = solidPlugin("@babel/core") as {
  transformSync(
    code: string,
    opts: Record<string, unknown>,
  ): { code: string } | null;
};
const solidPreset = solidPlugin.resolve("babel-preset-solid");

function compileTsx(path: string): string {
  const stripped = esbuild.transformSync(readFileSync(path, "utf8"), {
    loader: "tsx",
    jsx: "preserve",
    format: "esm",
    target: "es2022",
    sourcefile: path,
  }).code;
  const out = babel.transformSync(stripped, {
    babelrc: false,
    configFile: false,
    filename: path.replace(/\.tsx$/, ".jsx"),
    presets: [[solidPreset, { generate: "dom", hydratable: false }]],
  });
  assert.ok(out, "babel produced no output");
  return out.code;
}

/** A `t` that fills in the values, for both macro shapes. */
const T_SOURCE = `function t(first, ...values) {
  if (Array.isArray(first) && "raw" in first) {
    return first.reduce(
      (out, part, i) => out + part + (i < values.length ? String(values[i]) : ""),
      "",
    );
  }
  if (first !== null && typeof first === "object" && typeof first.message === "string") {
    return first.message;
  }
  throw new Error("unexpected t() call");
}`;

const STUBS: Record<string, string> = {
  "@lingui-solid/solid/macro": `${T_SOURCE}
    export const useLingui = () => ({ t });`,
  "@lingui/core/macro": `export ${T_SOURCE}`,
  "styled-system/css": `export const css = () => "css";`,
  "styled-system/jsx": `
    import { createComponent, mergeProps } from "solid-js";
    import { Dynamic } from "solid-js/web";
    export const styled = (tag) => (props) =>
      createComponent(Dynamic, mergeProps({ component: tag }, props));`,
  "@revolt/ui/components/utils/Symbol": `
    export function Symbol() {
      return document.createElement("i");
    }`,
};

const REAL: Record<string, URL> = {
  "./chunkedFileCardView": new URL("./chunkedFileCardView.ts", import.meta.url),
  "./chunkedClock": new URL("./chunkedClock.ts", import.meta.url),
  "@revolt/ui/components/utils/files/humanFileSize": new URL(
    "../../../../ui/components/utils/files/humanFileSize.ts",
    import.meta.url,
  ),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? "";
    if (specifier === "@lingui/core/macro") {
      return { url: "cfc-test:stub:@lingui/core/macro", shortCircuit: true };
    }
    if (parent === UNDER_TEST_URL) {
      if (specifier in REAL) {
        return { url: REAL[specifier].href, shortCircuit: true };
      }
      if (specifier in STUBS) {
        return { url: `cfc-test:stub:${specifier}`, shortCircuit: true };
      }
    }
    if (parent.startsWith("cfc-test:")) {
      // Bare imports (solid-js) resolve from the component's own folder
      return nextResolve(specifier, { ...context, parentURL: HERE.href });
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === UNDER_TEST_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: compileTsx(SOURCE_PATH),
      };
    }
    if (url.startsWith("cfc-test:stub:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: STUBS[url.slice("cfc-test:stub:".length)],
      };
    }
    return nextLoad(url, context);
  },
});

/* jsdom ships no types here; this is the slice the spec uses. */
type JsdomModule = {
  JSDOM: new (
    html: string,
    opts: { url: string },
  ) => {
    window: Window & typeof globalThis;
  };
};
const { JSDOM } = require("jsdom") as JsdomModule;
const dom = new JSDOM("<!doctype html><body></body>", {
  url: "https://app.test/",
});
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  Node: dom.window.Node,
  HTMLElement: dom.window.HTMLElement,
});

const { createComponent, createSignal, For } = await import("solid-js");
const { render } = await import("solid-js/web");
const { ReactiveMap } = await import("@solid-primitives/map");
const queueModule = (await import(
  new URL("../../../../client/chunkedQueue.ts", import.meta.url).href
)) as typeof Queue;
const { ChunkedFileCard } = (await import(UNDER_TEST_URL)) as {
  ChunkedFileCard: Component<Record<string, unknown>>;
};

const MB = 1_000_000;
const D8 =
  "This file arrived before this app could open files this large. Ask the sender to send it again.";

type Call = {
  fn: string;
  args: unknown[];
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
};

const flush = () => new Promise<void>((r) => setImmediate(r));

/** The real queue on a fake port, as the bridge the card reads. */
function fakeBridge() {
  const calls: Call[] = [];
  const make =
    (fn: string) =>
    (...args: unknown[]) =>
      new Promise<unknown>((resolve, reject) =>
        calls.push({ fn, args, resolve, reject }),
      );
  let onProgress: ((p: unknown) => void) | null = null;
  const rows = new Map<string, Queue.ChunkedRow>();
  const q = new queueModule.ChunkedQueue({
    port: {
      fetchDm: make("fetchDm"),
      fetchChannel: make("fetchChannel"),
      channelLocalId: make("channelLocalId"),
      cancel: make("cancel"),
      ackFlush: make("ackFlush"),
      saveDm: make("saveDm"),
      saveChannel: make("saveChannel"),
      metered: async () => false,
      listen: async (cb) => {
        onProgress = cb;
        return () => {
          onProgress = null;
        };
      },
    },
    confirmMax: 2_000 * MB,
    unavailable: () => null,
    row: (t) => rows.get(queueModule.chunkedTargetKey(t)),
    views: new ReactiveMap(),
    localIds: new ReactiveMap(),
    targetViews: new ReactiveMap(),
    asked: new ReactiveMap(),
    account: () => "U1",
    storage: () => null,
  });
  const e2ee = {
    chunkedView: (t: ChunkedTarget) => q.view(t),
    chunkedDownload: (t: ChunkedTarget, o: { confirmed: boolean }) =>
      q.download(t, o),
    chunkedCancel: (t: ChunkedTarget) => q.cancel(t),
    chunkedSave: (t: ChunkedTarget) => q.save(t),
    chunkedAsked: (t: ChunkedTarget) => q.asked(t),
  };
  const take = (fn: string): Call => {
    const i = calls.findIndex((c) => c.fn === fn);
    assert.notEqual(i, -1, `expected ${fn}; have [${calls.map((c) => c.fn)}]`);
    return calls.splice(i, 1)[0];
  };
  /** A DM row `mid` with local id `L<mid>`. */
  const dmRow = (mid: string, state: string): ChunkedTarget => {
    const target: ChunkedTarget = { kind: "dm", messageId: mid, idx: 0 };
    rows.set(queueModule.chunkedTargetKey(target), {
      state,
      localId: `L${mid}`,
    });
    return target;
  };
  return {
    q,
    e2ee,
    calls,
    take,
    dmRow,
    progress: (p: unknown) => onProgress?.(p),
  };
}

function mount(
  e2ee: unknown,
  target: ChunkedTarget,
  extra: Record<string, unknown> = {},
) {
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () =>
      createComponent(ChunkedFileCard, {
        e2ee,
        target,
        name: "big.bin",
        size: 100 * MB,
        ...extra,
      }),
    host,
  );
  return {
    host,
    remove: () => {
      dispose();
      host.remove();
    },
  };
}

/** The card's buttons by their visible word. */
function buttons(host: Element): Map<string, HTMLButtonElement> {
  const out = new Map<string, HTMLButtonElement>();
  for (const b of host.querySelectorAll("button")) {
    const word = (b.querySelector("span")?.textContent ?? "").split(" ")[0];
    out.set(word, b as HTMLButtonElement);
  }
  return out;
}

const words = (host: Element) => [...buttons(host).keys()].sort();
const text = (host: Element) => host.textContent ?? "";
const statusLines = (host: Element) =>
  [...host.querySelectorAll('[role="status"]')].map((e) => e.textContent);

test("R1: a refused save puts Save back with its note; dismissed shows nothing", async () => {
  const b = fakeBridge();
  const t = b.dmRow("A", "ready");
  const card = mount(b.e2ee, t);
  try {
    assert.deepEqual(words(card.host), ["Save"]);
    buttons(card.host).get("Save")!.click();
    // Saving: no Save to press twice, a Cancel for the save
    assert.deepEqual(words(card.host), ["Cancel"]);
    assert.match(text(card.host), /Saving…/);
    await flush();
    b.take("saveDm").reject({
      type: "transfer_paused",
      reason: "disk",
      retry_after_secs: 0,
      path: "/home/u/secret.bin",
    });
    await flush();
    assert.deepEqual(words(card.host), ["Save"]);
    const save = buttons(card.host).get("Save")!;
    assert.equal(save.disabled, false);
    assert.deepEqual(statusLines(card.host), [
      "There isn't enough free space on this device to save this file.",
    ]);
    assert.doesNotMatch(text(card.host), /secret|\/home/);

    // Again, and the picker is dismissed: no note at all
    save.click();
    await flush();
    b.take("saveDm").resolve("dismissed");
    await flush();
    assert.deepEqual(words(card.host), ["Save"]);
    assert.deepEqual(statusLines(card.host), []);
    assert.doesNotMatch(text(card.host), /space|Couldn't|Another/);
  } finally {
    card.remove();
  }
});

test("R2: a save behind a download waits, says so, and its Cancel ends it", async () => {
  const b = fakeBridge();
  const t = b.dmRow("A", "ready");
  const other = b.dmRow("B", "pending");
  b.q.download(other, { confirmed: true });
  await flush();
  const card = mount(b.e2ee, t);
  try {
    buttons(card.host).get("Save")!.click();
    await flush();
    assert.match(text(card.host), /Waiting to save…/);
    assert.deepEqual(words(card.host), ["Cancel"]);
    const cancel = buttons(card.host).get("Cancel")!;
    assert.equal(cancel.getAttribute("aria-label"), "Cancel saving big.bin");
    cancel.click();
    await flush();
    assert.deepEqual(words(card.host), ["Save"]);
    assert.doesNotMatch(text(card.host), /Waiting/);
    // Never sent, and the download it waited behind goes on
    assert.deepEqual(
      b.calls.map((c) => c.fn),
      ["fetchDm"],
    );
  } finally {
    card.remove();
  }
});

test("R3: the progress bar's aria values", async () => {
  const b = fakeBridge();
  const t = b.dmRow("A", "pending");
  const card = mount(b.e2ee, t);
  try {
    assert.equal(card.host.querySelector('[role="progressbar"]'), null);
    buttons(card.host).get("Download")!.click();
    let bar = card.host.querySelector('[role="progressbar"]');
    assert.ok(bar, "a bar once queued");
    assert.equal(bar.getAttribute("aria-valuemin"), "0");
    assert.equal(bar.getAttribute("aria-valuemax"), "100");
    assert.equal(bar.hasAttribute("aria-valuenow"), false, "unmeasured");
    await flush();
    b.progress({
      local_id: "LA",
      done: 50 * MB,
      total: 200 * MB,
      phase: "fetch",
    });
    bar = card.host.querySelector('[role="progressbar"]');
    assert.ok(bar);
    assert.equal(bar.getAttribute("aria-valuenow"), "25");
    assert.equal(bar.getAttribute("aria-label"), "Downloading…");
    b.take("fetchDm").resolve("ready");
    await flush();
    assert.equal(card.host.querySelector('[role="progressbar"]'), null);
    assert.deepEqual(words(card.host), ["Save"]);
  } finally {
    card.remove();
  }
});

test("R4: Download, Cancel and Retry presses", async () => {
  const b = fakeBridge();
  const t = b.dmRow("A", "pending");
  const card = mount(b.e2ee, t);
  try {
    assert.deepEqual(words(card.host), ["Download"]);
    buttons(card.host).get("Download")!.click();
    await flush();
    assert.deepEqual(b.calls[0].args, ["LA", true], "a press confirms");
    const first = b.take("fetchDm");
    assert.deepEqual(words(card.host), ["Cancel"]);
    const cancel = buttons(card.host).get("Cancel")!;
    assert.equal(
      cancel.getAttribute("aria-label"),
      "Cancel downloading big.bin",
    );
    cancel.click();
    assert.deepEqual(b.take("cancel").args, ["LA"]);
    first.reject({
      type: "transfer_paused",
      reason: "cancelled",
      retry_after_secs: 0,
    });
    await flush();
    assert.deepEqual(words(card.host), ["Download"]);

    buttons(card.host).get("Download")!.click();
    await flush();
    b.take("fetchDm").reject({ type: "storage", code: "io:Other" });
    await flush();
    // Never a bare idle: the error line and a Retry
    assert.match(text(card.host), /This file couldn't be loaded\./);
    assert.deepEqual(words(card.host), ["Retry"]);
    buttons(card.host).get("Retry")!.click();
    await flush();
    assert.deepEqual(b.take("fetchDm").args, ["LA", true]);
    assert.deepEqual(b.calls, []);
  } finally {
    card.remove();
  }
});

test("R5: arrivedTooEarly shows its line and no button", () => {
  for (const state of ["pending", "ready", "failed"]) {
    const b = fakeBridge();
    const t = b.dmRow("A", state);
    const card = mount(b.e2ee, t, { arrivedTooEarly: true });
    try {
      assert.equal(card.host.querySelectorAll("button").length, 0, state);
      assert.match(text(card.host), new RegExp(D8.replace(/\./g, "\\.")));
      assert.equal(card.host.querySelector('[role="progressbar"]'), null);
    } finally {
      card.remove();
    }
  }
});

test("R6: each button's accessible name starts with its visible word", async () => {
  const b = fakeBridge();
  const seen = new Set<string>();
  const check = (host: Element) => {
    for (const [word, button] of buttons(host)) {
      const label = button.getAttribute("aria-label") ?? "";
      assert.ok(label.startsWith(`${word} `), `${word}: "${label}"`);
      assert.ok(label.includes("big.bin"), label);
      assert.equal(button.getAttribute("title"), label);
      seen.add(word);
    }
  };
  const pending = b.dmRow("A", "pending");
  const card = mount(b.e2ee, pending);
  try {
    check(card.host);
    buttons(card.host).get("Download")!.click();
    await flush();
    check(card.host);
    b.take("fetchDm").reject({ type: "transfer_failed", reason: "auth" });
    await flush();
    check(card.host);
  } finally {
    card.remove();
  }
  const ready = mount(b.e2ee, b.dmRow("B", "ready"));
  try {
    check(ready.host);
    buttons(ready.host).get("Save")!.click();
    check(ready.host);
  } finally {
    ready.remove();
  }
  assert.deepEqual([...seen].sort(), ["Cancel", "Download", "Retry", "Save"]);
});

test("R7: a card mounted again through a <For> keeps the save and reads it out", async () => {
  const b = fakeBridge();
  b.dmRow("A", "ready");
  const other = b.dmRow("B", "pending");
  b.q.download(other, { confirmed: true });
  await flush();
  type Meta = { messageId: string; idx: number };
  const [metas, setMetas] = createSignal<Meta[]>([{ messageId: "A", idx: 0 }]);
  let mounts = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () =>
      createComponent(For, {
        get each() {
          return metas();
        },
        children: (meta: Meta) => {
          mounts++;
          return createComponent(ChunkedFileCard, {
            e2ee: b.e2ee,
            target: { kind: "dm", messageId: meta.messageId, idx: meta.idx },
            name: "big.bin",
            size: 100 * MB,
          });
        },
      }),
    host,
  );
  try {
    assert.equal(mounts, 1);
    buttons(host).get("Save")!.click();
    await flush();
    assert.deepEqual(statusLines(host), ["Waiting to save…"]);
    // A re-inject: fresh objects, so <For> mounts a new card
    setMetas([{ messageId: "A", idx: 0 }]);
    assert.equal(mounts, 2, "remounted");
    assert.deepEqual(words(host), ["Cancel"]);
    assert.deepEqual(statusLines(host), ["Waiting to save…"]);
    // The save it waits for runs once the download ends, and the new card
    // shows it to the end
    b.take("fetchDm").resolve("ready");
    await flush();
    b.take("saveDm").reject({ type: "busy" });
    await flush();
    setMetas([{ messageId: "A", idx: 0 }]);
    assert.equal(mounts, 3);
    assert.deepEqual(words(host), ["Save"]);
    assert.deepEqual(statusLines(host), [
      "Another file is being saved. Try again when it's done.",
    ]);
  } finally {
    dispose();
    host.remove();
  }
});
