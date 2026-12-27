#!/usr/bin/env node
/**
 * Drives a real call in Chromium with its fake camera, makes the camera drop
 * out in the ways a real one does, and reads what reaches the call and what
 * the user is shown.
 *
 *   node scripts/leg/camera-drop/run.mjs                    the working tree
 *   node scripts/leg/camera-drop/run.mjs --base <commit>    the client as it
 *                                                           was at a commit
 *   ... --only device-loss,blur-device-loss   --headed   --out <dir>
 *   ... --build-only
 *
 * The background cases need a GPU: the segmenter takes seconds a frame
 * without one. Where the servers' machine has none (WSL), start them with
 * --serve and drive them from one that has, with --served.
 *
 *   ... --dist <dir>   keep the built client there, and use it again next time
 *
 * Needs docker with a LiveKit image and a Chromium (Playwright's, or the one
 * CHROME names). Everything
 * runs on localhost: a LiveKit dev server, and a stub in place of the backend
 * that also serves the client, built with vite.config.ts beside this file.
 *
 * What it cannot show: a real camera, a real unplug or a real driver. The
 * capture track is ended the way the browser ends it when a device goes away
 * (stopped, `ended` fired), and getUserMedia is made to answer as it does
 * while the device is missing.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const require = createRequire(path.join(root, "package.json"));
const { chromium } = require(process.env.PLAYWRIGHT ?? "@playwright/test");

const arg = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : (process.argv[at + 1] ?? "");
};
const BASE = arg("base");
const ONLY = arg("only")?.split(",");
const OUT = arg("out");
const DIST = path.resolve(
  arg("dist") ?? fs.mkdtempSync(path.join(os.tmpdir(), "camera-drop-")),
);
// Two runs side by side need two ports, and a client is built for its port.
const PORT = Number(process.env.CAMERA_DROP_PORT ?? (BASE ? 5562 : 5561));
// LiveKit takes three.
const LK = PORT + 2000 + (PORT % 100) * 10;
// Where a browser on another machine (--served) reaches the media ports.
const NODE_IP = process.env.CAMERA_DROP_NODE_IP ?? "127.0.0.1";
const LK_IMAGE =
  process.env.LIVEKIT_IMAGE ?? "ghcr.io/stoatchat/livekit-server:v1.9.13";
const APP = `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const SERVER = "01HZZCAMSERVER000000000001".replace(/[ILOU]/g, "0");
const CHANNEL = "01HZZCAMCHANNEL00000000001".replace(/[ILOU]/g, "0");
const SELF = "01HZZCAMSEAF00000000000001";

/* ---------------------------------------------------------------- stub --- */

function livekitToken(room) {
  const part = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${part({ alg: "HS256", typ: "JWT" })}.${part({
    iss: "devkey",
    sub: SELF,
    nbf: now - 10,
    exp: now + 3600,
    video: {
      roomJoin: true,
      room,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    },
  })}`;
  const sign = crypto.createHmac("sha256", "secret").update(body);
  return `${body}.${sign.digest("base64url")}`;
}

function startStub() {
  const limits = {
    video: true,
    video_resolution: [1280, 720],
    video_aspect_ratio: [0.3, 2.5],
    voice_quality: 16000,
    message_length: 2000,
    message_attachments: 5,
    servers: 100,
    bots: 5,
    outgoing_friend_requests: 5,
    file_upload_size_limit: {},
  };
  const config = {
    revolt: "0.8.8",
    features: {
      captcha: { enabled: false, key: "" },
      email: false,
      invite_only: false,
      autumn: { enabled: false, url: `http://localhost:${PORT}/none` },
      january: { enabled: false, url: `http://localhost:${PORT}/none` },
      livekit: { enabled: true, nodes: [] },
      limits: { global: {}, new_user: limits, default: limits },
    },
    ws: `ws://localhost:${PORT}/ws`,
    app: APP,
    vapid: "",
    build: {},
  };
  const ready = {
    type: "Ready",
    users: [
      {
        _id: SELF,
        username: "camera",
        discriminator: "0001",
        relationship: "User",
        online: true,
      },
    ],
    servers: [
      {
        _id: SERVER,
        owner: SELF,
        name: "Camera",
        channels: [CHANNEL],
        default_permissions: 2 ** 40,
      },
    ],
    channels: [
      {
        channel_type: "TextChannel",
        _id: CHANNEL,
        server: SERVER,
        name: "voice",
        voice: { max_users: null },
      },
    ],
    members: [
      {
        _id: { server: SERVER, user: SELF },
        joined_at: new Date().toISOString(),
      },
    ],
    emojis: [],
    voice_states: [],
    user_settings: {},
    channel_unreads: [],
    policy_changes: [],
  };
  const answer = (p, body) => {
    if (p === "/") return config;
    if (p === "/auth/session/login")
      return {
        result: "Success",
        _id: "01HZZCAMSESS00000000000001",
        user_id: SELF,
        token: "stub",
        name: "rig",
      };
    if (p === "/onboard/hello") return { onboarding: false };
    if (p === "/users/@me") return ready.users[0];
    if (p === "/sync/unreads") return [];
    if (p.endsWith("/messages"))
      return { messages: [], users: [], members: [] };
    if (p.endsWith("/join_call"))
      return {
        url: `ws://localhost:${LK}`,
        token: livekitToken(JSON.parse(body).room ?? CHANNEL + Date.now()),
      };
    if (p.endsWith("/members"))
      return { members: ready.members, users: ready.users };
    if (p === "/sync/settings/fetch") return {};
    return undefined;
  };

  const types = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".wasm": "application/wasm",
  };
  const serve = (pathname, res) => {
    let file = path.join(DIST, path.normalize(decodeURIComponent(pathname)));
    const missing = !fs.statSync(file, { throwIfNoEntry: false })?.isFile();
    if (missing && path.extname(file)) return void res.writeHead(404).end();
    if (missing) file = path.join(DIST, "index.html");
    const type = types[path.extname(file)] ?? "application/octet-stream";
    res.writeHead(200, { "Content-Type": type });
    fs.createReadStream(file).pipe(res);
  };

  const server = http.createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", req.headers.origin ?? "*");
    res.setHeader("Access-Control-Allow-Methods", "*");
    res.setHeader(
      "Access-Control-Allow-Headers",
      req.headers["access-control-request-headers"] ?? "*",
    );
    if (req.method === "OPTIONS") return void res.writeHead(204).end();
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const { pathname } = new URL(req.url, APP);
      if (!pathname.startsWith("/api")) return serve(pathname, res);
      const p = pathname.slice(4) || "/";
      const reply = answer(p, Buffer.concat(chunks).toString());
      // Reading something the stub has no answer for fails; writing succeeds.
      if (reply === undefined)
        return void res.writeHead(req.method === "GET" ? 404 : 204).end();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });

  // Just enough of a WebSocket: greet, and answer pings.
  const frame = (value) => {
    const data = Buffer.from(JSON.stringify(value));
    const head =
      data.length < 126
        ? Buffer.from([0x81, data.length])
        : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]);
    return Buffer.concat([head, data]);
  };
  server.on("upgrade", (req, socket) => {
    const accept = crypto
      .createHash("sha1")
      .update(
        `${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`,
      )
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let greeted = false;
    const greet = () => {
      if (greeted) return;
      greeted = true;
      socket.write(frame({ type: "Authenticated" }));
      socket.write(frame(ready));
    };
    if (new URL(req.url, APP).searchParams.get("token")) greet();
    let held = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      held = Buffer.concat([held, chunk]);
      while (held.length >= 6) {
        const long = (held[1] & 127) === 126;
        const start = long ? 4 : 2;
        const size = long ? held.readUInt16BE(2) : held[1] & 127;
        if (held.length < start + 4 + size) return;
        const mask = held.subarray(start, start + 4);
        const text = Buffer.from(
          held
            .subarray(start + 4, start + 4 + size)
            .map((b, i) => b ^ mask[i & 3]),
        ).toString();
        held = held.subarray(start + 4 + size);
        if (text.includes('"Authenticate"')) greet();
        if (text.includes('"Ping"'))
          socket.write(frame({ type: "Pong", data: JSON.parse(text).data }));
      }
    });
  });
  return new Promise((done) =>
    server.listen(PORT, "127.0.0.1", () => done(server)),
  );
}

/* ------------------------------------------------------------- the page --- */

/** Runs in the page before anything else. */
function instrument() {
  const rig = (window.__rig = {
    raws: [], // every camera track getUserMedia handed out
    calls: [], // when it was asked for a camera, and the answer
    fail: undefined, // the error a camera request gets, while set
    hang: false,
    rawSent: false, // a live plain capture track ever reached a sender
    senders: [],
    contexts: [],
  });
  const devices = navigator.mediaDevices;
  const open = devices.getUserMedia.bind(devices);
  devices.getUserMedia = async (constraints) => {
    if (!constraints?.video) return open(constraints);
    const call = { at: performance.now(), result: "pending" };
    rig.calls.push(call);
    if (rig.hang) {
      await new Promise((done) => (rig.release = done));
      rig.hang = false;
    }
    if (rig.fail) {
      call.result = rig.fail;
      throw new DOMException("rig", rig.fail);
    }
    // Small and slow, for a segmenter that runs without a GPU here.
    const video = { width: 320, height: 180, frameRate: 5 };
    const stream = await open({ ...constraints, video });
    for (const track of stream.getVideoTracks()) {
      track.applyConstraints = async () => {};
      rig.raws.push(track);
    }
    call.result = "ok";
    return stream;
  };
  const note = (track) => {
    if (!track || !rig.raws.includes(track)) return;
    console.warn(`rig: a plain track went to a sender, ${track.readyState}`);
    // One that was stopped first has no picture left to send.
    if (track.readyState === "live") rig.rawSent = true;
  };
  const { RTCPeerConnection: PC, RTCRtpSender: Sender } = window;
  for (const name of ["addTrack", "addTransceiver"]) {
    const original = PC.prototype[name];
    PC.prototype[name] = function (track, ...rest) {
      const made = original.call(this, track, ...rest);
      if (track?.kind === "video") {
        note(track);
        rig.senders.push(made.sender ?? made);
      }
      return made;
    };
  }
  const replace = Sender.prototype.replaceTrack;
  Sender.prototype.replaceTrack = function (track) {
    note(track);
    return replace.call(this, track);
  };
  for (const Canvas of [window.OffscreenCanvas, window.HTMLCanvasElement]) {
    const get = Canvas.prototype.getContext;
    Canvas.prototype.getContext = function (kind, ...rest) {
      const context = get.call(this, kind, ...rest);
      if (kind === "webgl2" && context && !rig.contexts.includes(context))
        rig.contexts.push(context);
      return context;
    };
  }
  rig.live = () => rig.raws.filter((track) => track.readyState === "live");
  /** What the browser does to a capture track whose device went away. */
  rig.unplug = (error) => {
    if (error) rig.fail = error;
    for (const track of rig.live()) {
      track.stop();
      track.dispatchEvent(new Event("ended"));
    }
  };
  /** What it does to one whose device is open and sends no frames. */
  rig.stall = () => {
    for (const track of rig.live()) {
      Object.defineProperty(track, "muted", {
        configurable: true,
        get: () => true,
      });
      track.dispatchEvent(new Event("mute"));
    }
  };
  rig.loseContexts = () => {
    for (const context of rig.contexts)
      context.getExtension("WEBGL_lose_context")?.loseContext();
  };
  /** Why nothing is sent, for the message of a case that fails. */
  rig.senderState = async () => {
    const said = [];
    for (const sender of new Set(rig.senders)) {
      const { track, transport } = sender;
      const line = [track?.readyState, track?.muted, transport?.state];
      for (const stat of (await sender.getStats()).values()) {
        if (stat.type === "media-source") line.push(`source ${stat.frames}`);
        if (stat.type === "outbound-rtp")
          line.push(`encoded ${stat.framesEncoded} active ${stat.active}`);
      }
      said.push(line.join(" "));
    }
    return said.join("; ");
  };
  // Frames that reached a sender. What is encoded says nothing here: with
  // nobody else in the call the server has livekit stop encoding.
  const sent = new Map(); // kept: a sender without a track has no count
  rig.framesSent = async () => {
    let frames = 0;
    for (const sender of new Set(rig.senders))
      for (const stat of (await sender.getStats()).values())
        if (stat.type === "media-source")
          sent.set(sender, Math.max(sent.get(sender) ?? 0, stat.frames ?? 0));
    for (const count of sent.values()) frames += count;
    return frames;
  };
}

const CASES = {};
const scenario = (name, run) => (CASES[name] = run);

async function openCall(browser, { effect }) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    locale: "en-US",
    permissions: ["camera", "microphone"],
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    /^(https?|wss?):\/\/(localhost|127\.0\.0\.1)[:/]|^(data|blob):/.test(
      route.request().url(),
    )
      ? route.continue()
      : route.abort(),
  );
  const page = await context.newPage();
  page.setDefaultTimeout(90_000);
  const log = [];
  const began = Date.now();
  page.on("console", (m) =>
    log.push(`${Date.now() - began} ${m.type()} ${m.text().slice(0, 300)}`),
  );
  page.on("pageerror", (e) =>
    log.push(`pageerror ${String(e.stack ?? e).slice(0, 500)}`),
  );
  // The patch notes open by themselves two seconds after a login.
  await page.addLocatorHandler(page.locator("#floating li").first(), () =>
    page.keyboard.press("Escape"),
  );
  await page.addInitScript(instrument);
  const call = {
    page,
    log,
    close: () => context.close(),
    button: page
      .getByRole("button")
      .filter({ hasText: /^camera_video$/ })
      .first(),
    press: () => call.button.click({ timeout: 45_000 }),
    rig: (fn, value) => page.evaluate(fn, value),
    read: () =>
      page.evaluate(async () => {
        const voice = window.__voice;
        const publication = [
          ...voice.room().localParticipant.videoTrackPublications.values(),
        ].find((p) => p.source === "camera");
        const before = await window.__rig.framesSent();
        await new Promise((done) => setTimeout(done, 1_000));
        const text = document.body.innerText;
        return {
          button: voice.video(),
          published: !!publication,
          muted: publication?.isMuted,
          frames: (await window.__rig.framesSent()) - before,
          background: voice.cameraBackgroundStatus(),
          capturing: window.__rig.live().length,
          rawSent: window.__rig.rawSent,
          requests: window.__rig.calls.length,
          notice:
            text.match(
              /Your camera stopped[^\n]*|Your background effect[^\n]*|Background effect could not[^\n]*/,
            )?.[0] ?? null,
        };
      }),
    until: async (what, test, ms = 30_000) => {
      const end = Date.now() + ms;
      for (;;) {
        const now = await call.read();
        if (test(now)) return now;
        if (Date.now() > end)
          throw new Error(
            `never ${what}: ${JSON.stringify(now)} ${await call.rig(() => window.__rig.senderState())}`,
          );
      }
    },
  };
  try {
    await page.goto(APP, { waitUntil: "load" });
    await page.getByRole("button", { name: "Log In" }).first().click();
    await page.locator('input[name="email"]').fill("rig@example.test");
    await page.locator('input[name="password"]').fill("rig-password");
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (id) => window.__voice?.getClient?.()?.channels?.get(id),
      CHANNEL,
    );
    await page.evaluate(
      async ([id, effect]) => {
        window.__state.voice.cameraBackgroundMode = effect;
        const channel = window.__voice.getClient().channels.get(id);
        await window.__voice.connect(channel);
        // The full reconnects the cases ask for do not come through here.
        window.__voice
          .room()
          .on("signalReconnecting", () => console.warn("rig: signal lost"));
      },
      [CHANNEL, effect ? "blur" : "none"],
    );
    await page.waitForFunction(() => window.__voice.state() === "CONNECTED");
    await page.evaluate(
      ([server, channel]) => {
        history.pushState({}, "", `/server/${server}/channel/${channel}`);
        dispatchEvent(new PopStateEvent("popstate"));
      },
      [SERVER, CHANNEL],
    );
    await call.button.waitFor();
    await sleep(3_000);
    await call.press();
    const on = await call.until("on", (now) => now.frames > 0, 60_000);
    if (effect) {
      assert.equal(on.background, "active");
      assert.equal(on.rawSent, false);
    }
    return call;
  } catch (error) {
    if (OUT)
      await page.screenshot({ path: `${OUT}/open-failed.png` }).catch(() => {});
    console.error(log.slice(-40).join("\n"));
    await context.close();
    throw error;
  }
}

/* ------------------------------------------------------------ the cases --- */

const BACK = "Your camera stopped. Trying to turn it back on.";
const LOST = "Your camera stopped and is now off.";

for (const effect of [false, true]) {
  const prefix = effect ? "blur-" : "";
  const never = (now) =>
    effect && assert.equal(now.rawSent, false, "the plain picture was sent");

  scenario(`${prefix}device-loss`, async (open) => {
    const call = await open({ effect });
    await call.rig(() => window.__rig.unplug("NotFoundError"));
    const during = await call.until("noticed", (now) => now.notice === BACK);
    assert.equal(during.button, true);
    assert.equal(during.frames, 0);
    await sleep(2_000);
    await call.rig(() => (window.__rig.fail = undefined));
    const after = await call.until("back", (now) => now.frames > 0);
    assert.deepEqual(
      [after.button, after.notice, after.capturing],
      [true, null, 1],
    );
    if (effect) assert.equal(after.background, "active");
    never(after);
    return after;
  });

  scenario(`${prefix}device-gone`, async (open) => {
    const call = await open({ effect });
    await call.rig(() => window.__rig.unplug("NotReadableError"));
    const lost = await call.until("lost", (now) => now.notice === LOST, 50_000);
    assert.deepEqual([lost.button, lost.frames, lost.capturing], [false, 0, 0]);
    await sleep(5_000);
    assert.equal((await call.read()).requests, lost.requests, "still trying");
    await call.rig(() => (window.__rig.fail = undefined));
    await call.press();
    const after = await call.until(
      "back by one press",
      (now) => now.frames > 0,
    );
    assert.deepEqual([after.button, after.notice], [true, null]);
    if (effect) assert.equal(after.background, "active");
    never(after);
    return after;
  });

  scenario(`${prefix}press-during-recovery`, async (open) => {
    const call = await open({ effect });
    await call.rig(() => window.__rig.unplug("NotFoundError"));
    await call.until("noticed", (now) => now.notice === BACK);
    await call.press();
    await call.rig(() => (window.__rig.fail = undefined));
    const off = await call.until("off", (now) => !now.button);
    await sleep(17_000);
    const after = await call.read();
    assert.deepEqual(
      [after.button, after.frames, after.capturing, after.notice],
      [false, 0, 0, null],
    );
    assert.equal(after.requests, off.requests, "asked for the camera again");
    never(after);
    return after;
  });

  scenario(`${prefix}press-during-attempt`, async (open) => {
    const call = await open({ effect });
    await call.rig(() => window.__rig.unplug("NotFoundError"));
    await call.until("noticed", (now) => now.notice === BACK);
    await call.rig(() => {
      window.__rig.fail = undefined;
      window.__rig.hang = true;
    });
    await call.page.waitForFunction(
      () => window.__rig.calls.at(-1).result === "pending",
    );
    await call.press();
    await call.until("off", (now) => !now.button);
    await call.rig(() => window.__rig.release());
    await sleep(3_000);
    const after = await call.read();
    assert.deepEqual(
      [after.button, after.frames, after.capturing, after.notice],
      [false, 0, 0, null],
    );
    never(after);
    // And the camera still works afterwards.
    await call.press();
    const again = await call.until("on again", (now) => now.frames > 0);
    never(again);
    return again;
  });

  scenario(`${prefix}no-frames`, async (open) => {
    const call = await open({ effect });
    await call.rig(() => window.__rig.stall());
    await call.until("noticed", (now) => now.notice === BACK);
    const after = await call.until("back", (now) => now.frames > 0);
    assert.deepEqual([after.button, after.notice], [true, null]);
    never(after);
    return after;
  });

  // The camera goes during a full reconnect (a laptop waking up): livekit
  // takes it off the call to put it back, and cannot reopen it.
  scenario(`${prefix}lost-in-reconnect`, async (open) => {
    const call = await open({ effect });
    await call.rig(() => {
      window.__rig.fail = "NotReadableError";
      void window.__voice.room().simulateScenario("full-reconnect");
    });
    const lost = await call.until("lost", (now) => now.notice === LOST, 60_000);
    assert.deepEqual([lost.button, lost.frames, lost.capturing], [false, 0, 0]);
    await call.rig(() => (window.__rig.fail = undefined));
    await call.press();
    const after = await call.until(
      "back by one press",
      (now) => now.frames > 0,
    );
    assert.deepEqual([after.button, after.notice], [true, null]);
    never(after);
    return after;
  });

  // Turned off while an attempt is opening it and livekit has it off the
  // call: the camera must neither stay open nor come back with the call.
  scenario(`${prefix}press-during-attempt-in-reconnect`, async (open) => {
    const call = await open({ effect });
    await call.rig(() => window.__rig.unplug("NotFoundError"));
    await call.until("noticed", (now) => now.notice === BACK);
    await call.rig(() => {
      window.__rig.fail = undefined;
      window.__rig.hang = true;
    });
    await call.page.waitForFunction(
      () => window.__rig.calls.at(-1).result === "pending",
    );
    await call.rig(() => {
      const room = window.__voice.room();
      const off = new Promise((done) =>
        room.once("localTrackUnpublished", done),
      );
      void room.simulateScenario("full-reconnect");
      return off.then(() => {});
    });
    await call.press();
    await call.page.waitForFunction(() => !window.__voice.video());
    await call.rig(() => window.__rig.release());
    await call.page.waitForFunction(
      () => window.__voice.room().state === "connected",
    );
    await sleep(8_000);
    const after = await call.read();
    assert.deepEqual(
      [after.button, after.frames, after.capturing, after.notice],
      [false, 0, 0, null],
    );
    never(after);
    return after;
  });

  // Turned off in the moment a reconnect has a working camera off the call:
  // that is an "off" too, whether or not livekit can reopen it.
  for (const fail of [undefined, "NotReadableError"])
    scenario(
      `${prefix}press-in-reconnect${fail ? "-that-fails" : ""}`,
      async (open) => {
        const call = await open({ effect });
        await call.rig((fail) => {
          window.__rig.fail = fail;
          const room = window.__voice.room();
          const off = new Promise((done) =>
            room.on("localTrackUnpublished", (pub) => {
              if (pub.source !== "camera" || window.__rig.pressed) return;
              window.__rig.pressed = true;
              [...document.querySelectorAll("button")]
                .find((one) => one.textContent.trim() === "camera_video")
                .click();
              done();
            }),
          );
          void room.simulateScenario("full-reconnect");
          return off;
        }, fail);
        await call.page.waitForFunction(
          () => window.__voice.room().state === "connected",
        );
        await sleep(8_000);
        const after = await call.read();
        assert.deepEqual(
          [after.button, after.frames, after.capturing, after.notice],
          [false, 0, 0, null],
        );
        never(after);
        // One press still turns it on again.
        await call.rig(() => (window.__rig.fail = undefined));
        await call.press();
        const again = await call.until("on again", (now) => now.frames > 0);
        never(again);
        return again;
      },
    );

  scenario(`${prefix}leave-during-recovery`, async (open) => {
    const call = await open({ effect });
    await call.rig(() => window.__rig.unplug("NotFoundError"));
    await call.until("noticed", (now) => now.notice === BACK);
    const at = await call.rig(() => {
      window.__voice.disconnect();
      window.__rig.fail = undefined;
      return window.__rig.calls.length;
    });
    await sleep(17_000);
    const end = await call.rig(() => ({
      requests: window.__rig.calls.length,
      capturing: window.__rig.live().length,
      loss: window.__voice.cameraLoss(),
    }));
    assert.deepEqual(end, { requests: at, capturing: 0, loss: undefined });
    return end;
  });
}

scenario("blur-context-lost", async (open) => {
  const call = await open({ effect: true });
  await call.rig(() => window.__rig.loseContexts());
  const after = await call.until(
    "said so",
    (now) => /background effect/i.test(now.notice ?? ""),
    40_000,
  );
  assert.deepEqual(
    [after.button, after.frames, after.capturing, after.rawSent],
    [false, 0, 0, false],
  );
  return after;
});

/* ------------------------------------------------------------------ run --- */

const picked = Object.entries(CASES).filter(
  ([name]) => !ONLY || ONLY.includes(name),
);
if (picked.length === 0) throw new Error(`no such case: ${ONLY}`);

function build() {
  const built = fs.existsSync(path.join(DIST, "index.html"));
  if (built && !process.argv.includes("--build-only")) return;
  console.log(`building the client${BASE ? ` as of ${BASE}` : ""} (minutes)`);
  const vite = path.join(root, "node_modules/vite/bin/vite.js");
  const config = path.join(here, "vite.config.ts");
  execFileSync(
    process.execPath,
    [vite, "build", "--config", config, "--outDir", DIST, "--emptyOutDir"],
    {
      cwd: root,
      stdio: ["ignore", "ignore", "inherit"],
      env: {
        ...process.env,
        CAMERA_DROP_BASE: BASE ?? "",
        VITE_API_URL: `${APP}/api`,
        VITE_WS_URL: `ws://localhost:${PORT}/ws`,
        VITE_MEDIA_URL: `${APP}/none`,
        VITE_PROXY_URL: `${APP}/none`,
        VITE_CFG_ENABLE_VIDEO: "true",
      },
    },
  );
}

const container = `camera-drop-${PORT}`;
const docker = (...args) =>
  execFileSync("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
const stops = [];
let failed = 0;
async function startServers() {
  build();
  if (process.argv.includes("--build-only")) process.exit(0);
  const stub = await startStub();
  stops.push(() => stub.close());
  docker(
    "run",
    "-d",
    "--rm",
    "-p",
    `127.0.0.1:${LK}:${LK}`,
    "-p",
    `${NODE_IP}:${LK + 1}:${LK + 1}`,
    "-p",
    `${NODE_IP}:${LK + 2}:${LK + 2}/udp`,
    "--name",
    container,
    "-e",
    `LIVEKIT_CONFIG=${JSON.stringify({
      port: LK,
      rtc: {
        tcp_port: LK + 1,
        udp_port: LK + 2,
        node_ip: NODE_IP,
        use_external_ip: false,
      },
      keys: { devkey: "secret" },
    })}`,
    LK_IMAGE,
    "--dev",
    "--bind",
    "0.0.0.0",
    "--node-ip",
    NODE_IP,
  );
  stops.push(() => docker("rm", "-f", container));

  for (let i = 0; ; i++) {
    const up = fetch(`http://localhost:${LK}`);
    if (
      await up.then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    if (i > 60) throw new Error(`livekit: ${docker("logs", container)}`);
    await sleep(250);
  }
}

try {
  if (!process.argv.includes("--served")) await startServers();
  if (process.argv.includes("--serve")) {
    console.log("serving");
    await new Promise((done) => process.once("SIGTERM", done));
    throw new Error("stopped");
  }

  const browser = await chromium.launch({
    executablePath: process.env.CHROME,
    headless: !process.argv.includes("--headed"),
    args: [
      "--no-sandbox",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      ...(process.argv.includes("--served")
        ? []
        : ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]),
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-features=WebRtcHideLocalIpsWithMdns",
    ],
  });
  stops.push(() => browser.close());

  const queue = picked.map((one) => [...one, 1]);
  const lanes = Number(process.env.CAMERA_DROP_LANES ?? 3);
  const lane = async () => {
    for (let next; (next = queue.shift()); ) {
      const [name, run, attempt] = next;
      const calls = [];
      const began = Date.now();
      let outcome;
      try {
        const end = await run(async (options) => {
          const call = await openCall(browser, options);
          calls.push(call);
          return call;
        });
        outcome = `ok   ${name} ${JSON.stringify(end)}`;
      } catch (error) {
        // A call that lost its server says nothing about the camera.
        const offline =
          /could not establish|signal lost|ping timeout triggered|peerconnection failed/;
        if (
          attempt < 3 &&
          offline.test(
            [error.message, ...calls.flatMap((c) => c.log)].join("\n"),
          )
        ) {
          console.log(`again ${name}: the call lost its connection`);
          queue.push([name, run, attempt + 1]);
          for (const call of calls) await call.close();
          continue;
        }
        failed++;
        outcome = `FAIL ${name}: ${error.message.split("\n").slice(0, 12).join(" ")}`;
      }
      if (OUT) {
        fs.mkdirSync(OUT, { recursive: true });
        for (const call of calls) {
          await call.page
            .screenshot({ path: `${OUT}/${name}.png` })
            .catch(() => {});
          fs.writeFileSync(`${OUT}/${name}.log`, call.log.join("\n"));
        }
      }
      for (const call of calls) await call.close();
      console.log(`${outcome} (${Math.round((Date.now() - began) / 1000)} s)`);
    }
  };
  await Promise.all(Array.from({ length: lanes }, lane));
} catch (error) {
  failed++;
  console.error(error);
} finally {
  for (const stop of stops.reverse()) {
    try {
      await stop();
    } catch {
      // Already gone.
    }
  }
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
