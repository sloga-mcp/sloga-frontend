/**
 * Run with:
 *
 *     node --conditions=browser --test \
 *       components/app/interface/channels/text/EncryptedAttachment.chunked.test.ts
 *
 * Renders `EncryptedAttachment.tsx` for real (Solid, in jsdom) and checks
 * which way a row goes. A file above the chunked threshold is the file card,
 * whatever its type and state: no `<img>`, `<video>` or `<audio>`, no
 * one-shot save, and the bridge's `attachmentUrl` is never called, not even
 * by the cleanup when the row goes away. A file at the threshold renders as
 * before. A `too_large` row gets the card with the "arrived too early" copy
 * only above the threshold and up to the streamed ceiling.
 *
 * The component is compiled the way the app compiles it (esbuild strips the
 * types, babel-preset-solid compiles the JSX). Its UI, modal, message and
 * lingui imports are swapped for recording stand-ins through
 * `module.registerHooks`; `env.ts` (with the `e2eeSizes.ts` it re-exports)
 * and `disappearingRow.ts` are the real files. Only imports whose parent is
 * the component, or env.ts's one re-export, are substituted.
 *
 * Known-bad control: point `EA_UNDER_TEST` at an absolute path to a broken
 * copy of `EncryptedAttachment.tsx` and the matching specs fail.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { Component } from "solid-js";

type Meta = {
  local_id: string;
  idx: number | null;
  name: string;
  mime: string;
  size: number;
  state: "pending" | "ready" | "failed" | "expired";
  fail_reason?: string | null;
  blob_id: string | null;
};

type CardProps = {
  e2ee: unknown;
  target: { kind: string; messageId: string; idx: number };
  name: string;
  size: number;
  arrivedTooEarly?: boolean;
};

type Recorder = {
  cards: CardProps[];
  modals: {
    modals: unknown[];
    openModal: () => void;
    showError: () => void;
    remove: () => void;
  };
};

const recorder: Recorder = {
  cards: [],
  modals: {
    modals: [],
    openModal: () => {},
    showError: () => {},
    remove: () => {},
  },
};
(globalThis as unknown as { __eaTest: Recorder }).__eaTest = recorder;

const THRESHOLD = 90_000_000;
const CEILING = 256_000_000_000;

const HERE = new URL("./EncryptedAttachment.tsx", import.meta.url);
const SOURCE_PATH = process.env.EA_UNDER_TEST || fileURLToPath(HERE);
const UNDER_TEST_URL = "ea-test:EncryptedAttachment.jsx";
const ENV_URL = new URL("../../../../common/lib/env.ts", import.meta.url);
const SIZES_URL = new URL(
  "../../../../common/lib/e2eeSizes.ts",
  import.meta.url,
);

/* The build tools, reached through the packages that depend on them. */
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

/** `env.ts` reads `import.meta.env` at load; Vite fills it, Node does not. */
function compileEnv(): string {
  const source = readFileSync(ENV_URL, "utf8").replaceAll(
    "import.meta.env",
    "({})",
  );
  return esbuild.transformSync(source, {
    loader: "ts",
    format: "esm",
    target: "es2022",
  }).code;
}

const R = "globalThis.__eaTest";
const STUBS: Record<string, string> = {
  "@lingui-solid/solid/macro": `
    export const useLingui = () => ({
      t: (s, ...v) => typeof s === "string" ? s
        : s.reduce((a, p, i) => a + p + (i < v.length ? String(v[i]) : ""), ""),
    });`,
  "stoat.js": `export class Message {}`,
  "styled-system/css": `export const css = () => "css";`,
  "styled-system/jsx": `
    import { createComponent, mergeProps } from "solid-js";
    import { Dynamic } from "solid-js/web";
    export const styled = (tag) => (props) =>
      createComponent(Dynamic, mergeProps({ component: tag }, props));`,
  "@revolt/modal": `export const useModals = () => ${R}.modals;`,
  "@revolt/ui": `
    export const canCopyImageToClipboard = () => false;
    export const copyImageToClipboard = async () => {};`,
  "@revolt/ui/components/features/messaging/elements/MediaSaveButton": `
    export function MediaSaveButton() {
      const el = document.createElement("button");
      el.setAttribute("data-media-save", "");
      return el;
    }`,
  "@revolt/ui/components/utils/Symbol": `
    export function Symbol() {
      return document.createElement("i");
    }`,
  "../../../menus/MessageContextMenu": `
    export const MessageContextMenu = () => null;`,
  "./Message": `export const useMessage = () => ({ reactPicker: undefined });`,
  "./ChunkedFileCard": `
    export function ChunkedFileCard(props) {
      ${R}.cards.push(props);
      const el = document.createElement("div");
      el.setAttribute("data-chunked-card", "");
      return el;
    }`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? "";
    if (parent === UNDER_TEST_URL) {
      if (specifier === "@revolt/common/lib/env") {
        return { url: "ea-test:env.js", shortCircuit: true };
      }
      if (specifier === "./disappearingRow") {
        return {
          url: new URL("./disappearingRow.ts", import.meta.url).href,
          shortCircuit: true,
        };
      }
      if (specifier in STUBS) {
        return { url: `ea-test:stub:${specifier}`, shortCircuit: true };
      }
    }
    if (parent === "ea-test:env.js" && specifier === "./e2eeSizes.ts") {
      // env.ts re-exports the sizes from the real module beside it
      return { url: SIZES_URL.href, shortCircuit: true };
    }
    if (parent.startsWith("ea-test:")) {
      // Bare imports (solid-js) resolve from the component's own folder.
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
    if (url === "ea-test:env.js") {
      return { format: "module", shortCircuit: true, source: compileEnv() };
    }
    if (url.startsWith("ea-test:stub:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: STUBS[url.slice("ea-test:stub:".length)],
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
// jsdom has no media playback; the one-shot cleanup calls these.
dom.window.HTMLMediaElement.prototype.pause = () => {};
dom.window.HTMLMediaElement.prototype.load = () => {};
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  Node: dom.window.Node,
  HTMLElement: dom.window.HTMLElement,
  // `use:floating` compiles to a call on this name; the app provides it.
  floating: () => {},
});

const { createComponent, createSignal, For } = await import("solid-js");
const { render } = await import("solid-js/web");
const { EncryptedAttachment } = (await import(UNDER_TEST_URL)) as {
  EncryptedAttachment: Component<Record<string, unknown>>;
};

/** One-shot bridge members a chunked row must never touch. */
const ONE_SHOT = [
  "attachmentUrl",
  "attachmentSave",
  "attachmentCopyImage",
  "attachmentCopyImageIsNative",
];

/**
 * A bridge that records every member read and every `attachmentUrl` call.
 * `listed` is what `attachmentsFor` answers, so a dispose with `false` runs
 * the cleanup the way a deleted message does.
 */
function fakeBridge() {
  const touched: string[] = [];
  const urlCalls: [string, number][] = [];
  let listed = true;
  const members: Record<string, unknown> = {
    attachmentUrl: (messageId: string, idx: number) => {
      urlCalls.push([messageId, idx]);
      return `https://e2ee-att.localhost/${messageId}/${idx}`;
    },
    attachmentsFor: () => (listed ? [{ idx: 0 }] : []),
    attachmentSave: async () => {},
    attachmentCopyImage: async () => {},
    attachmentCopyImageIsNative: () => false,
  };
  const e2ee = new Proxy(members, {
    get(target, key) {
      if (typeof key === "string") touched.push(key);
      return target[key as string];
    },
  });
  return {
    e2ee,
    touched,
    urlCalls,
    unlist: () => (listed = false),
  };
}

function meta(over: Partial<Meta>): Meta {
  return {
    local_id: "L1",
    idx: 0,
    name: "file.bin",
    mime: "image/png",
    size: 1_000,
    state: "ready",
    fail_reason: null,
    blob_id: "blob-1",
    ...over,
  };
}

function mount(m: Meta) {
  recorder.cards = [];
  const host = document.createElement("div");
  document.body.append(host);
  const bridge = fakeBridge();
  const dispose = render(
    () =>
      createComponent(EncryptedAttachment, {
        meta: m,
        messageId: "M1",
        e2ee: bridge.e2ee,
      }),
    host,
  );
  /** Unmount as a deleted message does: the file is no longer listed. */
  const remove = () => {
    bridge.unlist();
    dispose();
    host.remove();
  };
  return { host, bridge, remove };
}

const media = (host: Element) => host.querySelectorAll("img, video, audio");

const TOO_LARGE_COPY =
  "This attachment is larger than this version of the app can open.";

describe("a chunked row is the file card, and nothing of the one-shot path", () => {
  const states: Meta["state"][] = ["pending", "ready", "expired", "failed"];
  const mimes = [
    "image/png",
    "video/mp4",
    "audio/ogg",
    "application/zip",
    "text/plain",
  ];
  for (const state of states) {
    for (const mime of mimes) {
      it(`${state} ${mime} at 90_000_001 bytes`, () => {
        const { host, bridge, remove } = mount(
          meta({ size: THRESHOLD + 1, state, mime, name: "big.file" }),
        );
        assert.equal(host.querySelectorAll("[data-chunked-card]").length, 1);
        assert.equal(media(host).length, 0, "no media element");
        assert.equal(host.querySelectorAll("[data-media-save]").length, 0);
        assert.equal(host.querySelectorAll("button").length, 0);
        assert.equal(recorder.cards.length, 1);

        const card = recorder.cards[0];
        assert.equal(card.e2ee, bridge.e2ee);
        assert.deepEqual(card.target, { kind: "dm", messageId: "M1", idx: 0 });
        assert.equal(card.name, "big.file");
        assert.equal(card.size, THRESHOLD + 1);
        assert.equal(card.arrivedTooEarly, false);

        remove();
        assert.deepEqual(bridge.urlCalls, [], "attachmentUrl never called");
        for (const name of ONE_SHOT) {
          assert.ok(!bridge.touched.includes(name), `${name} was read`);
        }
      });
    }
  }

  it("the size alone decides: a blob id does not matter", () => {
    for (const blob_id of [null, "blob-1"]) {
      const { host, bridge, remove } = mount(
        meta({ size: THRESHOLD + 1, state: "pending", blob_id }),
      );
      assert.equal(host.querySelectorAll("[data-chunked-card]").length, 1);
      remove();
      assert.deepEqual(bridge.urlCalls, []);
    }
  });

  it("the target carries the file index, 0 when the meta has none", () => {
    let view = mount(meta({ size: THRESHOLD + 1, idx: 3 }));
    assert.deepEqual(recorder.cards[0].target, {
      kind: "dm",
      messageId: "M1",
      idx: 3,
    });
    view.remove();
    view = mount(meta({ size: THRESHOLD + 1, idx: null }));
    assert.equal(recorder.cards[0].target.idx, 0);
    view.remove();
  });

  it("fresh metas through a <For> (as Message.tsx renders them) remount the card for the same file", () => {
    // Message.tsx renders `<For each={e2ee.attachmentsFor(id)}>`, and every
    // re-inject sets fresh meta objects, so <For> mounts a new card each
    // time. The card keeps no state of its own (ChunkedFileCard.test.ts
    // R7): each mount names the same file, by value.
    recorder.cards = [];
    const host = document.createElement("div");
    const bridge = fakeBridge();
    const first = meta({ size: THRESHOLD + 1, state: "pending" });
    const [metas, setMetas] = createSignal<Meta[]>([first]);
    const dispose = render(
      () =>
        createComponent(For, {
          get each() {
            return metas();
          },
          children: (m: Meta) =>
            createComponent(EncryptedAttachment, {
              meta: m,
              messageId: "M1",
              e2ee: bridge.e2ee,
            }),
        }),
      host,
    );
    setMetas([{ ...first }]);
    setMetas([{ ...first, state: "ready" }]);
    assert.equal(recorder.cards.length, 3, "a new card per fresh meta");
    for (const card of recorder.cards) {
      assert.deepEqual(card.target, { kind: "dm", messageId: "M1", idx: 0 });
      assert.equal(card.e2ee, bridge.e2ee);
      assert.equal(card.name, "file.bin");
    }
    assert.equal(host.querySelectorAll("[data-chunked-card]").length, 1);
    dispose();
    assert.deepEqual(bridge.urlCalls, []);
  });
});

describe("a row at the threshold renders as before", () => {
  it("90_000_000 image: inline picture and the one-shot save", () => {
    const { host, bridge, remove } = mount(
      meta({ size: THRESHOLD, mime: "image/png", name: "pic.png" }),
    );
    assert.equal(host.querySelectorAll("[data-chunked-card]").length, 0);
    assert.equal(recorder.cards.length, 0);
    const img = host.querySelector("img");
    assert.ok(img, "an <img>");
    assert.equal(img.getAttribute("src"), "https://e2ee-att.localhost/M1/0");
    assert.equal(host.querySelectorAll("[data-media-save]").length, 1);
    assert.ok(bridge.urlCalls.length > 0, "attachmentUrl called");
    remove();
  });

  it("90_000_000 video and audio: inline players", () => {
    for (const [mime, tag] of [
      ["video/mp4", "video"],
      ["audio/ogg", "audio"],
    ]) {
      const { host, remove } = mount(meta({ size: THRESHOLD, mime }));
      assert.equal(host.querySelectorAll(tag).length, 1, tag);
      assert.equal(recorder.cards.length, 0);
      remove();
    }
  });

  it("90_000_000 pending and other files: today's rows", () => {
    let view = mount(meta({ size: THRESHOLD, state: "pending" }));
    assert.match(view.host.textContent ?? "", /Fetching encrypted attachment/);
    assert.equal(recorder.cards.length, 0);
    view.remove();
    view = mount(meta({ size: THRESHOLD, mime: "application/zip" }));
    assert.equal(view.host.querySelectorAll("button").length, 1, "Save");
    assert.equal(recorder.cards.length, 0);
    view.remove();
  });
});

describe("too_large rows: the card only above the threshold, up to the ceiling", () => {
  const cases: [number, boolean][] = [
    [THRESHOLD - 1, false],
    [THRESHOLD, false],
    [THRESHOLD + 1, true],
    [CEILING, true],
    [CEILING + 1, false],
  ];
  for (const [size, card] of cases) {
    it(`${size} bytes: ${card ? "card, arrived too early" : "today's copy"}`, () => {
      const { host, bridge, remove } = mount(
        meta({ size, state: "failed", fail_reason: "too_large" }),
      );
      if (card) {
        assert.equal(recorder.cards.length, 1);
        assert.equal(recorder.cards[0].arrivedTooEarly, true);
        assert.equal(recorder.cards[0].size, size);
        assert.ok(!(host.textContent ?? "").includes(TOO_LARGE_COPY));
      } else {
        assert.equal(recorder.cards.length, 0);
        assert.ok((host.textContent ?? "").includes(TOO_LARGE_COPY));
      }
      assert.equal(media(host).length, 0);
      remove();
      if (card) assert.deepEqual(bridge.urlCalls, []);
    });
  }

  it("another failure above the threshold is the card, not too early", () => {
    const { remove } = mount(
      meta({ size: THRESHOLD + 1, state: "failed", fail_reason: null }),
    );
    assert.equal(recorder.cards.length, 1);
    assert.equal(recorder.cards[0].arrivedTooEarly, false);
    remove();
  });
});
