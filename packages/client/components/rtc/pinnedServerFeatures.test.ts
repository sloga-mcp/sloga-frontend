// What a call in a Protected server never starts or sends: captions,
// watch-together, drawing and remote control. Run with Node's runner:
//   node --conditions=browser --test components/rtc/pinnedServerFeatures.test.ts
//
// The stores are the real ones. Their UI-package imports, the Capacitor
// bridge and the player are stand-ins; every request to the server, every
// native call and every recognizer start is counted. Each row runs the same
// steps with the refusal off as well, so the steps are shown to reach the
// send.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { type TestContext, test } from "node:test";

import { LiveAnnotations } from "./annotations/liveAnnotations.ts";
import { LiveCaptions } from "./captions/liveCaptions.ts";
import { WebSpeechCaptionEngine } from "./captions/speechCaptionEngine.ts";

// ---- Stand-ins ---------------------------------------------------------------

interface Shared {
  /** Every native speech call, by name. */
  speech: string[];
  /** Runs while the native speech plugin attaches its first listener. */
  onListen: (() => void) | undefined;
}
const shared: Shared = { speech: [], onListen: undefined };
(globalThis as unknown as { __pinned: Shared }).__pinned = shared;

const WATCH = "@revolt/ui/components/features/voice/watch/";
/** The words themselves are checked in `protectedServerNoticeCopy.test.ts`. */
const NO_REMOTE_CONTROL = "no remote control here";
const STUBS: Record<string, string> = {
  "@revolt/client/protectedServerNoticeCopy": `export const voiceCopy = {
    noRemoteControl: () => ${JSON.stringify(NO_REMOTE_CONTROL)} };`,
  "@revolt/common": `export const CONFIGURATION = {
    ENABLE_WATCH_TOGETHER: true, ENABLE_REMOTE_CONTROL: true };`,
  "@revolt/keybinds/suppress": `export function setKeybindSuppression() {}`,
  "@capacitor/core": `
    const shared = globalThis.__pinned;
    export const Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      isPluginAvailable: () => true,
    };
    export function registerPlugin() {
      return {
        start: async () => void shared.speech.push("start"),
        stop: async () => void shared.speech.push("stop"),
        addListener: async () => {
          const run = shared.onListen;
          shared.onListen = undefined;
          run?.();
          return { remove: async () => {} };
        },
      };
    }`,
  [`${WATCH}providers/jellyfin/api`]: `export class JellyfinApi {}`,
  [`${WATCH}providers/jellyfin/jellyfinProvider`]: `
    export class JellyfinProvider {}
    export async function loadHls() {}`,
  [`${WATCH}providers/jellyfin/jellyfinWire`]: `
    export function describeTranscode() {}`,
  [`${WATCH}providers/jellyfin/servers`]: `
    export function getQuality() {}
    export function getServer() {}
    export function listServers() { return []; }
    export function touchServer() {}`,
  [`${WATCH}providers/jellyfin/transport`]: `
    export async function registerServers() {}`,
  [`${WATCH}providers/youtubeProvider`]: `
    export class YouTubeProvider {
      element = {}; capabilities = { rateNudge: true, hardSeekMs: 700 };
      attach() {} load() {} play() {} pause() {} seek() {} seekTo() {}
      setRate() {} setVolume() {} setMuted() {} dispose() {} destroy() {}
      subscribe() { return () => {}; }
      onChange() { return () => {}; }
      status() {
        return { state: "playing", currentTimeMs: 1000, durationMs: 60000,
          ratePermille: 1000, error: null, title: null, videoId: "v",
          muted: false, volume: 100 };
      }
    }`,
};
/** Package paths whose real, dependency-free module is used. */
const REAL: Record<string, string> = {
  [`${WATCH}syncController`]:
    "../ui/components/features/voice/watch/syncController.ts",
  [`${WATCH}watchPolicy`]:
    "../ui/components/features/voice/watch/watchPolicy.ts",
  "@revolt/ui/components/features/voice/participantIdentity":
    "../ui/components/features/voice/participantIdentity.ts",
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUBS)
      return {
        url: `data:text/javascript,${encodeURIComponent(STUBS[specifier])}`,
        shortCircuit: true,
      };
    if (specifier in REAL)
      return nextResolve(new URL(REAL[specifier], import.meta.url).href);
    if (specifier.startsWith(".") && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      try {
        return nextResolve(`${specifier}.ts`, context);
      } catch {
        // Not a `.ts` sibling: the default resolution reports it
      }
    }
    return nextResolve(specifier, context);
  },
});

/** One recognizer the page made. */
class FakeRecognition {
  static made: FakeRecognition[] = [];
  static starts = 0;
  lang = "";
  continuous = false;
  interimResults = false;
  maxAlternatives = 1;
  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  constructor() {
    FakeRecognition.made.push(this);
  }
  start() {
    FakeRecognition.starts += 1;
  }
  stop() {}
  abort() {}
}

const page: Record<string, unknown> = { SpeechRecognition: FakeRecognition };
(globalThis as Record<string, unknown>).window = page;
(globalThis as Record<string, unknown>).document = {
  createElement: () => ({
    style: {},
    appendChild() {},
    replaceChildren() {},
    remove() {},
  }),
  addEventListener() {},
  removeEventListener() {},
  hidden: false,
  visibilityState: "visible",
};

const { CapacitorSpeechCaptionEngine } =
  await import("./captions/capacitorSpeechCaptionEngine.ts");
const { WatchTogether } = await import("./watchTogether.ts");
const { RemoteControl } = await import("./remoteControl.ts");

/** Nothing was sent. The list is named when something was. */
const none = (seen: string[]) => assert.equal(seen.join(), "");

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

// ---- Captions ------------------------------------------------------------------

/** The app's own chain: the store over the page's recognizer. */
function captionsOver(refused: () => boolean) {
  FakeRecognition.made = [];
  FakeRecognition.starts = 0;
  const sent: string[] = [];
  const captions = new LiveCaptions(
    () => new WebSpeechCaptionEngine(() => !refused()),
    refused,
  );
  captions.attach("me:device", (text) => sent.push(text));
  return { captions, sent };
}

test("🔴 captions: the recognizer is never started, not by the switch, a language change, or a reconnect", () => {
  // Control: drop the check in the store and in the engine.
  const { captions, sent } = captionsOver(() => true);
  captions.setLocalPublishing(true, "en-US");
  captions.setLocalPublishing(true, "de-DE");
  captions.attach("me:device", (text) => sent.push(text));
  captions.setLocalPublishing(true, "en-US");
  assert.equal(FakeRecognition.starts, 0);
  assert.equal(FakeRecognition.made.length, 0);

  // The same steps in an ordinary call start it
  const plain = captionsOver(() => false);
  plain.captions.setLocalPublishing(true, "en-US");
  assert.equal(FakeRecognition.starts, 1);
});

test("🔴 captions: the store by itself never starts an engine, nor makes one", () => {
  let made = 0;
  let starts = 0;
  const make = () => {
    made += 1;
    return { supported: true, start: () => void (starts += 1), stop() {} };
  };
  const captions = new LiveCaptions(make, () => true);
  captions.attach("me:device", () => {});
  captions.setLocalPublishing(true, "en-US");
  assert.deepEqual([made, starts], [0, 0]);
  new LiveCaptions(make).setLocalPublishing(true, "en-US");
  assert.deepEqual([made, starts], [1, 1]);
});

test("🔴 captions: the engine by itself refuses the start as well", () => {
  FakeRecognition.starts = 0;
  new WebSpeechCaptionEngine(() => false).start("en-US", () => {});
  assert.equal(FakeRecognition.starts, 0);
  new WebSpeechCaptionEngine(() => true).start("en-US", () => {});
  assert.equal(FakeRecognition.starts, 1);
});

test("🔴 captions: the recognizer's own restart asks again", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let refused = false;
  const { captions } = captionsOver(() => refused);
  captions.setLocalPublishing(true, "en-US");
  FakeRecognition.made[0].onend!();
  t.mock.timers.tick(300);
  assert.equal(FakeRecognition.starts, 2, "an ordinary call restarts");

  refused = true;
  FakeRecognition.made[1].onend!();
  t.mock.timers.tick(60_000);
  assert.equal(FakeRecognition.starts, 2);
});

test("🔴 captions: a line heard after the refusal is not sent, and none is shown", () => {
  let refused = false;
  const { captions, sent } = captionsOver(() => refused);
  captions.setLocalPublishing(true, "en-US");
  const say = (text: string) =>
    FakeRecognition.made[0].onresult?.({
      resultIndex: 0,
      results: [Object.assign([{ transcript: text }], { isFinal: true })],
    });
  say("one");
  assert.deepEqual(sent, ["one"]);
  captions.handleRemoteCaption({ identity: "a:d", text: "hi", lang: "en" });
  assert.equal(captions.entries.get("a:d")?.text, "hi");

  refused = true;
  say("two");
  assert.deepEqual(sent, ["one"]);
  captions.handleRemoteCaption({ identity: "b:d", text: "hi", lang: "en" });
  assert.equal(captions.entries.has("b:d"), false);
  // An empty line still clears
  captions.handleRemoteCaption({ identity: "a:d", text: "", lang: "en" });
  assert.equal(captions.entries.has("a:d"), false);
});

test("🔴 captions on the phone: the native recognizer is never started, nor when the refusal comes while it attaches", async () => {
  shared.speech = [];
  const refusedEngine = new CapacitorSpeechCaptionEngine(() => false);
  refusedEngine.start("en-US", () => {});
  await settle();
  none(shared.speech);

  let may = true;
  shared.onListen = () => (may = false);
  const late = new CapacitorSpeechCaptionEngine(() => may);
  late.start("en-US", () => {});
  await settle();
  assert.equal(shared.speech.includes("start"), false);

  // Re-targeting the language is a start too
  may = true;
  shared.speech = [];
  const running = new CapacitorSpeechCaptionEngine(() => may);
  running.start("en-US", () => {});
  await settle();
  assert.deepEqual(shared.speech, ["start"]);
  may = false;
  running.start("de-DE", () => {});
  await settle();
  assert.deepEqual(shared.speech, ["start", "stop"]);
});

// ---- Drawing -------------------------------------------------------------------

const STROKE = { points: [1000, 1000, 5000, 5000], color: 0, width: 1 };

test("🔴 drawing: nobody may draw, and a relayed grant or stroke is dropped", () => {
  // Control: drop the check in `mayDraw`, or in the consent and the seed.
  let refused = false;
  const store = new LiveAnnotations(
    () => 1,
    () => refused,
  );
  store.attach("me:device", "me");
  store.handleConsent({ sharerId: "sharer", allowed: ["me", "helper"] });
  assert.equal(store.mayDraw("sharer", "me"), true);
  const batch = (seq: number) => ({
    annotatorIdentity: "helper:device",
    annotatorId: "helper",
    targetIdentity: "sharer:device",
    targetId: "sharer",
    strokes: [STROKE],
    seq,
  });

  refused = true;
  assert.equal(store.refused, true);
  assert.equal(store.mayDraw("sharer", "me"), false);
  const shown = store.batches.size;
  store.handleRemoteAnnotation(batch(1));
  assert.equal(store.batches.size, shown);
  store.handleConsent({ sharerId: "other", allowed: ["me"] });
  store.seedConsent([{ sharer_id: "third", allowed: ["me"] }]);
  assert.equal(store.consent.has("other"), false);
  assert.equal(store.consent.has("third"), false);
  // A revoke still clears
  store.handleConsent({ sharerId: "sharer", allowed: [] });
  assert.equal(store.consent.has("sharer"), false);
});

// ---- Watch together --------------------------------------------------------------

const MEDIA = { type: "YouTube", video_id: "v" };
const session = (over: Record<string, unknown> = {}) => ({
  id: "s1",
  host_id: "me",
  seq: 1,
  playing: true,
  position_ms: 0,
  rate_permille: 1000,
  updated_at: 0,
  media: MEDIA,
  ...over,
});

/** A watch store in a call, every request recorded by name. */
function watchIn(t: TestContext, refused: () => boolean) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const sent: string[] = [];
  let seq = 1;
  const answer = (name: string) => async () => {
    sent.push(name);
    return {
      ok: true,
      status: 200,
      sentAt: 0,
      receivedAt: 0,
      body: { server_now: 0, session: session({ seq: ++seq }) },
    };
  };
  const channel = {
    id: "ch",
    fetchWatch: answer("fetch"),
    startWatch: answer("start"),
    updateWatch: answer("update"),
    watchHost: answer("host"),
    endWatch: answer("end"),
    setWatching: async (value: boolean) => void sent.push(`watching:${value}`),
  };
  const watch = new WatchTogether();
  watch.setContext({
    channel: () => channel as never,
    connected: () => true,
    localUserId: () => "me",
    refused,
  });
  t.after(() => {
    watch.detach();
    t.mock.timers.reset();
  });
  return { watch, sent };
}

test("🔴 watch together: nothing is fetched, started, handed over or claimed", async (t) => {
  // Control: drop the check in `refetch`, `start`, `handoff` or `onUpdate`.
  const { watch, sent } = watchIn(t, () => true);
  await watch.attach();
  await watch.refetch(true);
  assert.equal(await watch.start(MEDIA as never), false);
  assert.equal(watch.error(), "EncryptionRequired");
  assert.equal(await watch.handoff("peer"), false);
  watch.onUpdate({ channelId: "ch", session: session() as never });
  await settle();
  none(sent);
  assert.equal(watch.session(), undefined);
  assert.equal(watch.busy(), false);
});

test("watch together: the same steps in an ordinary call reach the server", async (t) => {
  const { watch, sent } = watchIn(t, () => false);
  await watch.attach();
  assert.equal(await watch.start(MEDIA as never), true);
  assert.equal(await watch.handoff("peer"), true);
  await settle();
  for (const name of ["fetch", "start", "host", "watching:true"])
    assert.ok(sent.includes(name), `${name}: ${sent.join()}`);
});

test("🔴 watch together: a host's writes stop the moment the call refuses them, and it can still end the session", async (t) => {
  let refused = false;
  const { watch, sent } = watchIn(t, () => refused);
  await watch.start(MEDIA as never);
  watch.hostPause();
  await settle();
  assert.ok(sent.includes("update"), `no write at all: ${sent.join()}`);

  refused = true;
  sent.length = 0;
  watch.hostPlay();
  watch.hostSeek(5000);
  watch.hostSwap(MEDIA as never);
  t.mock.timers.tick(20_000);
  await settle();
  none(sent);
  await watch.end();
  assert.ok(sent.includes("end"));
});

// ---- Remote control ---------------------------------------------------------------

const CTX = {
  apiBase: "https://api.test",
  authHeader: ["x-session-token", "t"] as [string, string],
};
const OFFER_ARGS = {
  ...CTX,
  channelId: "ch",
  sharerId: "me",
  controllerId: "peer",
  controllerIdentity: "peer:device",
  controllerName: "Peer",
  display: "1",
  remember: false,
};
const OFFER = {
  channelId: "ch",
  offerId: "o1",
  sharerId: "peer",
  targetId: "me",
  sharerEphemeralPub: "p",
  rcSessionId: "rc1",
};

/** A remote control store over a recorded shell, server and room. */
function controlIn(t: TestContext, refused: () => boolean) {
  const seen: string[] = [];
  let hook: ((name: string) => void) | undefined;
  page.__TAURI__ = {
    core: {
      invoke: async (name: string) => {
        seen.push(name);
        hook?.(name);
        return {
          rcSessionId: "rc1",
          sharerEphemeralPub: "p",
          controllerEphemeralPub: "c",
          sas: "s",
          calibrated: true,
          supported: true,
        };
      },
    },
  };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    seen.push(`${init.method} ${url.replace(CTX.apiBase, "")}`);
    return new Response(JSON.stringify({ offer_id: "o1", grant_id: "g1" }));
  });
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const frames: (() => void)[] = [];
  const globals = globalThis as Record<string, unknown>;
  globals.requestAnimationFrame = (run: () => void) => frames.push(run);
  globals.cancelAnimationFrame = () => {};
  let onData: ((...args: unknown[]) => void) | undefined;
  const room = {
    on: (_name: string, handler: typeof onData) => (onData = handler),
    off: () => (onData = undefined),
    localParticipant: {
      publishData: async () => void seen.push("publish"),
    },
  };
  const rc = new RemoteControl(refused);
  rc.setApiContext(CTX);
  rc.attach(room as never, "me:device");
  t.after(() => {
    delete page.__TAURI__;
    t.mock.timers.reset();
  });
  return {
    rc,
    seen,
    during: (run: (name: string) => void) => (hook = run),
    /** One frame of the capture loop. */
    frame: async () => {
      frames.splice(0).forEach((run) => run());
      await settle();
    },
    data: () =>
      onData?.(new Uint8Array(4), { identity: "peer:device" }, 0, "rc"),
  };
}

test("🔴 remote control: nothing is offered, passed on, shown or answered", async (t) => {
  // Control: drop the check in any one of the four.
  const { rc, seen } = controlIn(t, () => true);
  assert.equal(await rc.offerControl(OFFER_ARGS), false);
  assert.equal(rc.error(), NO_REMOTE_CONTROL);
  assert.equal(await rc.passControlTo(OFFER_ARGS), false);
  rc.presentOffer(OFFER as never);
  assert.equal(rc.offer(), undefined);
  for (const accept of [true, false])
    assert.equal(
      await rc.respondToOffer({
        ...CTX,
        offer: OFFER as never,
        localUserId: "me",
        sharerName: "Peer",
        accept,
      }),
      false,
    );
  await settle();
  none(seen);
});

test("remote control: the same offer and answer in an ordinary call go out", async (t) => {
  const { rc, seen } = controlIn(t, () => false);
  assert.equal(await rc.offerControl(OFFER_ARGS), true);
  assert.deepEqual(seen, ["e2ee_rc_offer", "POST /channels/ch/control/offer"]);
  rc.presentOffer(OFFER as never);
  assert.equal(rc.offer()?.offerId, "o1");
  seen.length = 0;
  await rc.respondToOffer({
    ...CTX,
    offer: OFFER as never,
    localUserId: "me",
    sharerName: "Peer",
    accept: true,
  });
  assert.deepEqual(seen, [
    "e2ee_rc_accept",
    "PUT /channels/ch/control/offers/o1/respond",
  ]);
});

test("🔴 remote control: a refusal that comes while the native dialog is open stops the offer and the answer", async (t) => {
  let refused = false;
  const { rc, seen, during } = controlIn(t, () => refused);
  during((name) => {
    if (name === "e2ee_rc_offer" || name === "e2ee_rc_accept") refused = true;
  });
  assert.equal(await rc.offerControl(OFFER_ARGS), false);
  assert.deepEqual(seen, ["e2ee_rc_offer", "e2ee_rc_cancel"]);
  assert.equal(rc.sharing(), undefined);

  refused = false;
  seen.length = 0;
  await rc.respondToOffer({
    ...CTX,
    offer: OFFER as never,
    localUserId: "me",
    sharerName: "Peer",
    accept: true,
  });
  assert.deepEqual(seen, ["e2ee_rc_accept", "rc_end"]);
  assert.equal(rc.controlling(), undefined);
});

test("🔴 remote control: an accepted offer is not armed, and its grant is given back", async (t) => {
  let refused = false;
  const { rc, seen } = controlIn(t, () => refused);
  await rc.offerControl(OFFER_ARGS);
  refused = true;
  seen.length = 0;
  assert.equal(
    await rc.armSession({
      grantId: "g1",
      controllerEphemeralPub: "c",
      durationMs: 0,
    }),
    false,
  );
  assert.equal(seen.includes("e2ee_rc_start"), false);
  assert.ok(
    seen.some((line) => line.startsWith("DELETE ")),
    seen.join(),
  );
  assert.equal(rc.sharing(), undefined);
});

test("🔴 remote control: a running session sends no more input, applies none, and stops its heartbeat", async (t) => {
  let refused = false;
  const { rc, seen, frame, data } = controlIn(t, () => refused);

  // As the controller
  await rc.respondToOffer({
    ...CTX,
    offer: OFFER as never,
    localUserId: "me",
    sharerName: "Peer",
    accept: true,
  });
  rc.startCapture("peer:device");
  rc.queue({ kind: "key", code: "KeyA", down: true } as never);
  await frame();
  assert.ok(seen.includes("publish"), seen.join());
  refused = true;
  seen.length = 0;
  rc.queue({ kind: "key", code: "KeyB", down: true } as never);
  rc.queue({ kind: "move", x: 0.5, y: 0.5 } as never);
  await frame();
  await frame();
  none(seen);

  // As the sharer
  refused = false;
  await rc.offerControl(OFFER_ARGS);
  await rc.armSession({
    grantId: "g1",
    controllerEphemeralPub: "c",
    durationMs: 0,
  });
  data();
  await settle();
  assert.ok(seen.includes("e2ee_rc_open_apply"), seen.join());
  refused = true;
  seen.length = 0;
  data();
  t.mock.timers.tick(30_000);
  await settle();
  none(seen);
});
