/**
 * Run with:
 *
 *     node --conditions=browser --test \
 *       components/markdown/plugins/inAppLinks.test.ts
 *
 * Links the client builds itself (`<#ID>` channel mentions and the message
 * and thread links in system messages) must render as chips in every shell.
 * They have no text of their own, so a link `RenderAnchor` refuses leaves
 * nothing on screen. It refuses every scheme but http(s), mailto and tel,
 * and the Electron and iOS pages run on `app://bundle` and
 * `capacitor://localhost`.
 *
 * `channels.tsx`, `anchors.tsx` and `SystemMessage.tsx` are compiled the way
 * the app compiles them and rendered with Solid in jsdom, once per page
 * address. `appOrigin.ts`, `inviteLinks.ts` and the route parser are the real
 * files; the client, state, modal and UI imports are stand-ins.
 *
 * Node reports the origin of a custom scheme as "null". Chromium (for a
 * scheme registered as standard, as the Electron shell does) and WebKit
 * report `scheme://host`, so `URL` is replaced by a version that does too.
 *
 * Known-bad controls: point `CHANNELS_UNDER_TEST` or `SYSTEM_UNDER_TEST` at a
 * copy that uses `location.origin` and the custom-scheme specs fail.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { Component } from "solid-js";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const SYSTEM_MESSAGE =
  "../../ui/components/features/messaging/elements/SystemMessage.tsx";

/** Sources compiled for the test, by the name their importers use. */
const COMPILED: Record<string, string> = {
  "@revolt/markdown/plugins/channels":
    process.env.CHANNELS_UNDER_TEST || file("./channels.tsx"),
  "@revolt/markdown/plugins/anchors": file("./anchors.tsx"),
  "@revolt/ui/SystemMessage":
    process.env.SYSTEM_UNDER_TEST || file(SYSTEM_MESSAGE),
  "@revolt/routing": file("../../routing/index.tsx"),
};

/** Real modules, by the name their importers use. */
const REAL: Record<string, string> = {
  "@revolt/common": "../../common/lib/appOrigin.ts",
  "@revolt/common/lib/appOrigin": "../../common/lib/appOrigin.ts",
  "@revolt/common/lib/inviteLinks": "../../common/lib/inviteLinks.ts",
};

const SERVER = "01HZZZZZZZZZZZZZZZZZZZSRVR";
const CHANNEL = "01HZZZZZZZZZZZZZZZZZZZCHAN";
const THREAD = "01HZZZZZZZZZZZZZZZZZZZTHRD";
const UNKNOWN = "01HZZZZZZZZZZZZZZZZZZZNPNE";
const MESSAGE = "01HZZZZZZZZZZZZZZZZZZZMSSG";

const CLIENT = {
  channels: new Map([
    [CHANNEL, { id: CHANNEL, serverId: SERVER, name: "general" }],
    [THREAD, { id: THREAD, serverId: SERVER, name: "a-thread" }],
  ]),
  servers: new Map(),
};
(globalThis as unknown as { __linkTest: unknown }).__linkTest = {
  client: CLIENT,
  params: { serverId: SERVER, channelId: CHANNEL },
};

const NOTHING = `() => null`;
const STUBS: Record<string, string> = {
  "@lingui-solid/solid/macro": `export const Trans = (props) => props.children;`,
  "styled-system/css": `
    export const css = () => "css";
    export const cva = () => () => "chip";`,
  "styled-system/jsx": `
    export const styled = () => (props) => props.children;`,
  "stoat.js": `export {};`,
  "@solidjs/router": `
    const none = ${NOTHING};
    export {
      none as Navigate, none as Route, none as Router, none as useBeforeLeave,
      none as useLocation, none as useNavigate, none as useParams,
    };`,
  "@revolt/app": `
    export const MessageContextMenu = ${NOTHING};
    export const useMessage = () => ({});`,
  "@revolt/client": `
    export const useClient = () => () => globalThis.__linkTest.client;`,
  "@revolt/modal": `export const useModals = () => ({ openModal() {} });`,
  "@revolt/state": `
    export const useState = () => ({ linkSafety: { isTrusted: () => true } });`,
  "@revolt/state/streamer": `export const streamerModeHides = () => false;`,
  "@revolt/ui": `
    export const Avatar = ${NOTHING};
    export const iconSize = () => ({});`,
  "@revolt/ui/components/features/messaging/elements/Invite": `
    export const Invite = ${NOTHING};`,
  "@revolt/ui/components/utils/Symbol": `export const Symbol = ${NOTHING};`,
  "@revolt/ui/components/utils": `
    export const formatTime = () => "";
    export const Time = ${NOTHING};`,
  "@revolt/i18n": `export const useTime = () => () => {};`,
  "@revolt/markdown/elements": `export const time = () => "";`,
  "@revolt/markdown/plugins/mentions": `export const UserMention = ${NOTHING};`,
};
const SMART_PARAMS = `
  export const useSmartParams = () => () => globalThis.__linkTest.params;`;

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

const SRC = "link-test:src:";
const STUB = "link-test:stub:";
const ENV = "link-test:env";
const SYSTEM_URL = `${SRC}@revolt/ui/SystemMessage`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? "";
    const to = (url: string) => ({ url, shortCircuit: true });

    if (specifier === "./env" && parent.endsWith("/common/lib/appOrigin.ts")) {
      return to(ENV);
    }
    if (parent.startsWith(SRC) || specifier.startsWith(SRC)) {
      if (specifier.startsWith(SRC)) return to(specifier);
      if (specifier === "@revolt/routing" && parent === SYSTEM_URL) {
        return to(`${STUB}smart-params`);
      }
      if (specifier in COMPILED) return to(`${SRC}${specifier}`);
      if (specifier in REAL) {
        return to(new URL(REAL[specifier], import.meta.url).href);
      }
      if (specifier in STUBS) return to(`${STUB}${specifier}`);
      if (specifier.endsWith(".svg?component-solid")) return to(`${STUB}svg`);
      // Bare imports (solid-js, unist-util-visit) resolve from this folder.
      return nextResolve(specifier, { ...context, parentURL: import.meta.url });
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const module = (source: string) => ({
      format: "module" as const,
      shortCircuit: true,
      source,
    });

    if (url === ENV) {
      return module(`export default {
        DEFAULT_API_URL: "https://app.sloga.test/api",
        APP_URL: "",
        IS_STOAT: false,
      };`);
    }
    if (url === `${STUB}smart-params`) return module(SMART_PARAMS);
    if (url === `${STUB}svg`) return module(`export default ${NOTHING};`);
    if (url.startsWith(STUB)) return module(STUBS[url.slice(STUB.length)]);
    if (url.startsWith(SRC)) {
      return module(compileTsx(COMPILED[url.slice(SRC.length)]));
    }
    return nextLoad(url, context);
  },
});

/* jsdom ships no types here; this is the slice the spec uses. */
type JsdomModule = {
  JSDOM: new (html: string) => { window: Window & typeof globalThis };
};
const { JSDOM } = require("jsdom") as JsdomModule;
const dom = new JSDOM("<!doctype html><body></body>").window;

/** `URL` with the origin a browser gives the shells' page schemes. */
const NodeURL = URL;
class BrowserURL extends NodeURL {
  get origin() {
    return ["app:", "capacitor:", "tauri:"].includes(this.protocol)
      ? `${this.protocol}//${this.host}`
      : super.origin;
  }
}

const globals = globalThis as unknown as Record<string, unknown>;
Object.assign(globals, {
  window: { document: dom.document },
  document: dom.document,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  // `use:floating` compiles to a call on this name; the app provides it.
  floating: () => {},
});

const { createComponent } = await import("solid-js");
const { render } = await import("solid-js/web");
const { unified } = await import("unified");
const { default: remarkParse } = await import("remark-parse");
const { remarkChannels } = (await import(
  `${SRC}@revolt/markdown/plugins/channels`
)) as typeof import("./channels");
const { RenderAnchor } = (await import(
  `${SRC}@revolt/markdown/plugins/anchors`
)) as { RenderAnchor: Component<{ href?: string }> };
const { SystemMessage } = (await import(SYSTEM_URL)) as {
  SystemMessage: Component<Record<string, unknown>>;
};

/** Run `body` as if the page were loaded from `page`. */
function onPage<T>(page: Page, body: () => T): T {
  const { protocol, host, hostname, origin } = new BrowserURL(page.url);
  const location = { protocol, host, hostname, origin };
  globals.URL = BrowserURL;
  globals.location = location;
  globals.window = { document: dom.document, location, ...page.globals };
  try {
    return body();
  } finally {
    globals.URL = NodeURL;
    delete globals.location;
    globals.window = { document: dom.document };
  }
}

/** Render `component` and read back its text and the first link's target. */
function show(component: Component<never>, props: Record<string, unknown>) {
  const host = dom.document.createElement("div");
  const dispose = render(
    () => createComponent(component, props as never),
    host,
  );
  const result = {
    text: host.textContent,
    href: host.querySelector("a")?.getAttribute("href") ?? null,
  };
  dispose();
  return result;
}

/** The links `remarkChannels` makes of `markdown`. */
function mentionLinks(markdown: string): { url: string }[] {
  const pipeline = unified().use(remarkParse).use(remarkChannels);
  const links: { url: string }[] = [];
  const walk = (node: { type: string; url?: string; children?: [] }) => {
    if (node.type === "link") links.push({ url: node.url! });
    node.children?.forEach(walk);
  };
  walk(pipeline.runSync(pipeline.parse(markdown)) as never);
  return links;
}

type Page = { name: string; url: string; globals?: Record<string, unknown> };

const PAGES: Page[] = [
  { name: "the web app", url: "https://app.sloga.test/" },
  { name: "a self-hosted web app", url: "https://chat.example.test/" },
  {
    name: "Electron (Linux, macOS)",
    url: "app://bundle/",
    globals: { native: {} },
  },
  {
    name: "Tauri (Windows)",
    url: "https://tauri.localhost/",
    globals: { __TAURI__: {} },
  },
  {
    name: "Tauri on its custom scheme",
    url: "tauri://localhost/",
    globals: { __TAURI__: {} },
  },
  {
    name: "Capacitor iOS",
    url: "capacitor://localhost/",
    globals: { Capacitor: { isNativePlatform: () => true } },
  },
  {
    name: "Capacitor Android",
    url: "https://localhost/",
    globals: { Capacitor: { isNativePlatform: () => true } },
  },
];

for (const page of PAGES) {
  const origin = page.url.replace(/\/$/, "");
  const channelUrl = `${origin}/server/${SERVER}/channel/${CHANNEL}`;

  describe(`links the client builds, on ${page.name}`, () => {
    it("a channel mention is a chip that opens the channel", () => {
      const shown = onPage(page, () =>
        mentionLinks(`see <#${CHANNEL}> please`).map(({ url }) =>
          show(RenderAnchor, { href: url }),
        ),
      );
      assert.deepEqual(shown, [{ text: "general", href: channelUrl }]);
    });

    it("a mention of a channel you cannot see says so", () => {
      const shown = onPage(page, () =>
        mentionLinks(`<#${UNKNOWN}>`).map(({ url }) =>
          show(RenderAnchor, { href: url }),
        ),
      );
      assert.deepEqual(shown, [{ text: "Private Channel", href: null }]);
    });

    for (const type of ["message_pinned", "message_unpinned"]) {
      it(`a ${type} notice links to the message`, () => {
        const shown = onPage(page, () =>
          show(SystemMessage, {
            isServer: true,
            systemMessage: { type, byId: "U", messageId: MESSAGE },
          }),
        );
        assert.match(shown.text!, /pinned general$/);
        assert.equal(shown.href, `${channelUrl}/${MESSAGE}`);
      });
    }

    it("a thread_created notice links to the thread", () => {
      const shown = onPage(page, () =>
        show(SystemMessage, {
          isServer: true,
          systemMessage: {
            type: "thread_created",
            byId: "U",
            threadId: THREAD,
          },
        }),
      );
      assert.match(shown.text!, /started a thread: a-thread$/);
      assert.equal(shown.href, `${origin}/server/${SERVER}/channel/${THREAD}`);
    });

    it("a shared message link still becomes a chip", () => {
      const shown = onPage(page, () => {
        const shared = page.globals ? "https://app.sloga.test" : origin;
        return show(RenderAnchor, {
          href: `${shared}/server/${SERVER}/channel/${CHANNEL}/${MESSAGE}`,
        });
      });
      assert.deepEqual(shown, {
        text: "general",
        href: `${channelUrl}/${MESSAGE}`,
      });
    });

    it("a script link is still refused", () => {
      const shown = onPage(page, () =>
        show(RenderAnchor, { href: "javascript:alert(1)", children: "x" }),
      );
      assert.deepEqual(shown, { text: "x", href: null });
    });
  });
}

describe("links meant for other people", () => {
  // The page address only means something inside the shell that is showing it.
  for (const path of [
    "../../app/menus/ChannelContextMenu.tsx",
    "../../app/menus/MessageContextMenu.tsx",
  ]) {
    it(`${path.split("/").pop()} copies links on the public origin`, () => {
      const source = readFileSync(file(path), "utf8");
      assert.doesNotMatch(source, /location\.origin/);
      assert.match(source, /writeText\(\s*`\$\{appOrigin\(\)\}\$\{/);
    });
  }
});
