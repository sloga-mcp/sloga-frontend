/**
 * Loads inside the chat must not block a page change or unmount the chat.
 *
 * The first half runs Solid itself: it shows what a boundary around the
 * whole chat does to a load that never answers, and that neither no boundary
 * nor one that is new for each channel does it. The second half pins the
 * real components to those two shapes.
 *
 * Run: node --conditions=browser --test chatLoading.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  type Accessor,
  type JSX,
  Show,
  Suspense,
  createComponent,
  createMemo,
  createResource,
  createRoot,
  createSignal,
  startTransition,
} from "solid-js";

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

type Boundary = "shared" | "none" | "per-channel";

/** A chat whose first load answers and whose later ones never do. */
function mountChat(boundary: Boundary) {
  return createRoot((dispose) => {
    const [channel, setChannel] = createSignal("a");
    const [other, setOther] = createSignal(0);
    let loads = 0;

    const Chat = () => {
      const [commands] = createResource(
        () => [channel(), other()] as const,
        () =>
          loads++ === 0
            ? Promise.resolve(["roll"])
            : new Promise<never>(() => {}),
      );
      return createMemo(() => {
        void commands();
        return `chat ${channel()}`;
      }) as unknown as JSX.Element;
    };
    const bounded = () =>
      createComponent(Suspense, {
        fallback: "spinner",
        get children() {
          return createComponent(Chat, {});
        },
      });

    const tree =
      boundary === "none"
        ? createComponent(Chat, {})
        : boundary === "shared"
          ? bounded()
          : createComponent(Show, {
              get when() {
                return channel();
              },
              keyed: true,
              get children() {
                return bounded();
              },
            });

    // Follow nested accessors to the text on screen, like the DOM renderer
    const shown = createMemo(() => {
      let value: unknown = tree;
      while (typeof value === "function")
        value = (value as Accessor<unknown>)();
      return value;
    });

    return {
      shown,
      channel,
      dispose,
      // What the router does for every navigation
      navigate: (id: string) => void startTransition(() => setChannel(id)),
      touchOther: () => setOther((n) => n + 1),
    };
  });
}

test("a boundary around the whole chat keeps the old channel on screen", async () => {
  const chat = mountChat("shared");
  await settle();
  assert.equal(chat.shown(), "chat a");

  chat.navigate("b");
  await settle();
  assert.equal(chat.channel(), "a");
  assert.equal(chat.shown(), "chat a");
  chat.dispose();
});

test("without one the page changes while the load is still out", async () => {
  const chat = mountChat("none");
  await settle();
  chat.navigate("b");
  await settle();
  assert.equal(chat.channel(), "b");
  assert.equal(chat.shown(), "chat b");
  chat.dispose();
});

test("a boundary that is new for each channel lets the page change too", async () => {
  const chat = mountChat("per-channel");
  await settle();
  chat.navigate("b");
  await settle();
  assert.equal(chat.channel(), "b");
  chat.dispose();
});

test("a reload without a navigation unmounts the chat only under a boundary", async () => {
  const shared = mountChat("shared");
  await settle();
  shared.touchOther();
  await settle();
  assert.equal(shared.shown(), "spinner");
  shared.dispose();

  const none = mountChat("none");
  await settle();
  none.touchOther();
  await settle();
  assert.equal(none.shown(), "chat a");
  none.dispose();
});

const source = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ");

test("nothing around the whole chat is a boundary", () => {
  for (const path of [
    "./AgeGate.tsx",
    "./PasswordGate.tsx",
    "./SpoilerGate.tsx",
    "./ChannelPage.tsx",
    "./text/TextChannel.tsx",
    "./text/Composition.tsx",
    "./forum/ForumChannel.tsx",
  ])
    assert.doesNotMatch(source(path), /<Suspense|\bSuspense,/, path);
});

test("side panel boundaries are new for each channel", () => {
  for (const path of [
    "./text/ThreadsListSidebar.tsx",
    "./text/TextSearchSidebar.tsx",
  ]) {
    const text = source(path);
    assert.equal(text.split("<Suspense").length, 2, path);
    assert.match(
      text,
      /<Show when=\{props\.channel\.id\} keyed> <Suspense /,
      path,
    );
  }
});

test("commands of another channel are never offered or run", () => {
  const text = source("./text/Composition.tsx");
  assert.match(
    text,
    /return loaded\?\.channelId === props\.channel\.id \? loaded\.commands : \[\];/,
  );
  // The raw resource is read there and in `commandsSettled` only
  assert.equal(text.split("availableCommands()").length, 3);
  assert.match(text, /commands: commandsHere\(\),/);
  assert.match(text, /const command = commandsHere\(\)\.find\(/);
});

test("a /word that is no known command is held while that is unknown", () => {
  const text = source("./text/Composition.tsx");
  const slash = text.slice(text.indexOf("if (slash) {"));
  assert.match(
    slash,
    /^if \(slash\) \{ const command = commandsHere\(\)\.find\([^;]*\); if \(command\) \{ await sendInteraction\([^;]*\); return; \}[^{]*if \(typeof useContent !== "string" && !commandsSettled\(\)\) \{ slashHold\.hold\(\); return; \}/,
  );
  // Loading, another channel's list and a failed load are all "unknown"
  assert.match(
    text,
    /const commandsSettled = \(\) => \{ if \(commandsWithheld\(\)\) return true; const loaded = availableCommands\(\); return \( !availableCommands\.loading && loaded\?\.channelId === props\.channel\.id && !loaded\.failed \); \};/,
  );
});

test("Discover on a phone: opens the page, and leaves no empty column", () => {
  const rail = source("../navigation/servers/ServerList.tsx");
  const link = rail.slice(rail.indexOf("getLastActiveDiscoverPath()"));
  assert.match(
    link.slice(0, link.indexOf("</a>")),
    /onClick=\{\(\) => state\.appDrawer\(\)\?\.setShown\(true\)\}/,
  );
  const sidebar = source("../Sidebar.tsx");
  assert.match(sidebar, /startsWith\("\/discover"\) && !state\.appDrawer\(\);/);
  assert.equal(sidebar.split("!discoverHidesNav()").length, 3);
});

test("the message list reads no prop from its cleanup", () => {
  const text = source(
    "../../../components/app/interface/channels/text/Messages.tsx",
  );
  assert.match(text, /onCleanup\(\(\) => reportNewest\?\.\(undefined\)\);/);
  assert.match(
    text,
    /createEffect\(\(\) => \{ reportNewest = props\.onNewestOnScreen;/,
  );
  assert.doesNotMatch(text, /onCleanup\(\(\) => props\./);
});
