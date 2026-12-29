// Unit spec for the per-call encryption mode, run with Node's built-in runner:
//   node --conditions=browser --test components/rtc/voiceCallModePolicy.test.ts
//
// What it pins: the mode of a call comes from that connection's `join_call`
// answer (or, for a member move on a ready-made token, from the call being
// left), every unclear case is Encrypted only, and only Automatic and Open
// allow unencrypted media. Also the two Encrypted only join refusals, matched
// by exact text.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Client, ProtectedServerPins } from "stoat.js";

import {
  VOICE_MODE_APP_TOO_OLD,
  VOICE_MODE_NEEDS_DEVICE,
  callVoiceModeForConnection,
  callVoiceModeFromJoinReply,
  joinWaitsForServerList,
  legAnswerStopsKeylessLeg,
  mayNameEncryptedOnly,
  mustAbandonUnencryptable,
  openCallMayReleaseSetupHold,
  pinEndsCall,
  plaintextForbidden,
  voiceModeJoinRefusal,
} from "./voiceCallModePolicy.ts";

const AUTH = { url: "wss://sfu", token: "t" };

test("an answer without e2ee_mode is Automatic", () => {
  assert.equal(callVoiceModeFromJoinReply(AUTH), "Automatic");
  assert.equal(
    callVoiceModeFromJoinReply({ ...AUTH, e2ee_mode: undefined }),
    "Automatic",
  );
});

test("Open and EncryptedOnly read as themselves", () => {
  assert.equal(
    callVoiceModeFromJoinReply({ ...AUTH, e2ee_mode: "Open" }),
    "Open",
  );
  assert.equal(
    callVoiceModeFromJoinReply({ ...AUTH, e2ee_mode: "EncryptedOnly" }),
    "EncryptedOnly",
  );
});

test("🔴 any other e2ee_mode value is Encrypted only, never Automatic or Open", () => {
  for (const value of [
    "Automatic",
    "open",
    "OPEN",
    "Open ",
    "encryptedonly",
    "SomethingNewer",
    "",
    null,
    0,
    1,
    true,
    false,
    {},
    [],
  ])
    assert.equal(
      callVoiceModeFromJoinReply({ ...AUTH, e2ee_mode: value }),
      "EncryptedOnly",
      JSON.stringify(value),
    );
});

test("🔴 an answer that is not an object is Encrypted only", () => {
  for (const reply of [undefined, null, "", "Open", 0, true])
    assert.equal(
      callVoiceModeFromJoinReply(reply),
      "EncryptedOnly",
      String(reply),
    );
});

test("🔴 a connection that called join_call takes the answer and ignores anything carried", () => {
  for (const carried of [undefined, "Automatic", "Open", "EncryptedOnly"]) {
    assert.deepEqual(
      callVoiceModeForConnection({ joined: true, reply: AUTH, carried }),
      { mode: "Automatic", source: "reply" },
      String(carried),
    );
    assert.deepEqual(
      callVoiceModeForConnection({
        joined: true,
        reply: { ...AUTH, e2ee_mode: "Open" },
        carried,
      }),
      { mode: "Open", source: "reply" },
    );
    assert.deepEqual(
      callVoiceModeForConnection({
        joined: true,
        reply: { ...AUTH, e2ee_mode: "EncryptedOnly" },
        carried,
      }),
      { mode: "EncryptedOnly", source: "reply" },
    );
  }
});

test("a connection on a ready-made token takes the carried mode", () => {
  for (const carried of ["Automatic", "Open", "EncryptedOnly"] as const)
    assert.deepEqual(
      callVoiceModeForConnection({ joined: false, reply: AUTH, carried }),
      { mode: carried, source: "carried" },
    );
});

test("🔴 a token connection with nothing known to carry is Encrypted only (fallback)", () => {
  for (const carried of [undefined, null, "", "open", "Other", 2, {}])
    assert.deepEqual(
      callVoiceModeForConnection({
        joined: false,
        // A token connection has no answer; whatever is passed is not read.
        reply: { ...AUTH, e2ee_mode: "Open" },
        carried,
      }),
      { mode: "EncryptedOnly", source: "fallback" },
      String(carried),
    );
});

test("🔴 only an explicit true counts as joined", () => {
  for (const joined of [undefined, null, 1, "true"])
    assert.equal(
      callVoiceModeForConnection({
        joined: joined as never,
        reply: AUTH,
        carried: "Open",
      }).source,
      "carried",
      String(joined),
    );
});

test("🔴 plaintext is allowed only for exactly Automatic or Open", () => {
  assert.equal(plaintextForbidden("Automatic"), false);
  assert.equal(plaintextForbidden("Open"), false);
  for (const mode of [
    "EncryptedOnly",
    undefined,
    null,
    "",
    "open",
    "automatic",
    0,
  ])
    assert.equal(plaintextForbidden(mode), true, String(mode));
});

test("an app that cannot encrypt is turned back only where plaintext is forbidden", () => {
  for (const mode of ["Automatic", "Open", "EncryptedOnly", undefined])
    for (const e2eeCapable of [false, true])
      assert.equal(
        mustAbandonUnencryptable({ mode, e2eeCapable }),
        plaintextForbidden(mode) && !e2eeCapable,
        `${String(mode)} ${e2eeCapable}`,
      );
  assert.equal(
    mustAbandonUnencryptable({
      mode: "EncryptedOnly",
      e2eeCapable: 1 as never,
    }),
    true,
  );
});

test("the banner names the channel as encrypted only for reply or carried, never fallback", () => {
  assert.equal(
    mayNameEncryptedOnly({ mode: "EncryptedOnly", source: "reply" }),
    true,
  );
  assert.equal(
    mayNameEncryptedOnly({ mode: "EncryptedOnly", source: "carried" }),
    true,
  );
  assert.equal(
    mayNameEncryptedOnly({ mode: "EncryptedOnly", source: "fallback" }),
    false,
  );
  assert.equal(mayNameEncryptedOnly(undefined), false);
  for (const mode of ["Automatic", "Open"])
    for (const source of ["reply", "carried", "fallback"])
      assert.equal(mayNameEncryptedOnly({ mode, source }), false);
});

test("a screen leg's answer only ever stops a keyless leg, and only in the strict direction", () => {
  const strict = [
    { ...AUTH, e2ee_mode: "EncryptedOnly" },
    { ...AUTH, e2ee_mode: "SomethingNewer" },
    undefined,
  ];
  for (const legReply of strict) {
    assert.equal(legAnswerStopsKeylessLeg({ legReply, hasKey: false }), true);
    assert.equal(legAnswerStopsKeylessLeg({ legReply, hasKey: true }), false);
  }
  for (const legReply of [AUTH, { ...AUTH, e2ee_mode: "Open" }])
    for (const hasKey of [false, true])
      assert.equal(legAnswerStopsKeylessLeg({ legReply, hasKey }), false);
});

test("the two Encrypted only refusals match the server's exact text", () => {
  assert.equal(VOICE_MODE_APP_TOO_OLD, "voice channel requires a newer app");
  assert.equal(
    VOICE_MODE_NEEDS_DEVICE,
    "voice channel requires an encryption device",
  );
  assert.equal(
    voiceModeJoinRefusal({
      type: "FailedValidation",
      error: VOICE_MODE_APP_TOO_OLD,
    }),
    "VoiceModeAppTooOld",
  );
  assert.equal(
    voiceModeJoinRefusal({
      type: "FailedValidation",
      error: VOICE_MODE_NEEDS_DEVICE,
    }),
    "VoiceModeNeedsDevice",
  );
});

test("anything else is not one of the two refusals", () => {
  for (const error of [
    undefined,
    null,
    "",
    "string body",
    "{not json",
    JSON.stringify({ type: "FailedValidation", error: "other" }),
    JSON.stringify("voice channel requires a newer app"),
    { type: "FailedValidation" },
    { type: "FailedValidation", error: "joining device is not registered" },
    { type: "FailedValidation", error: `${VOICE_MODE_APP_TOO_OLD}.` },
    { type: "InvalidOperation", error: VOICE_MODE_NEEDS_DEVICE },
  ])
    assert.equal(voiceModeJoinRefusal(error), undefined, JSON.stringify(error));
});

test("the two refusals are also read from the response text, the shape stoat.js throws", () => {
  assert.equal(
    voiceModeJoinRefusal(
      JSON.stringify({
        type: "FailedValidation",
        error: VOICE_MODE_APP_TOO_OLD,
      }),
    ),
    "VoiceModeAppTooOld",
  );
  assert.equal(
    voiceModeJoinRefusal(
      JSON.stringify({
        type: "FailedValidation",
        error: VOICE_MODE_NEEDS_DEVICE,
        location: "voice_join.rs:1",
      }),
    ),
    "VoiceModeNeedsDevice",
  );
});

// --- A server this device holds as Protected ----------------------------------

/** Every answer and every carried mode a server could send a call through. */
const REPLIES = [
  AUTH,
  { ...AUTH, e2ee_mode: "Automatic" },
  { ...AUTH, e2ee_mode: "Open" },
  { ...AUTH, e2ee_mode: "EncryptedOnly" },
  { ...AUTH, e2ee_mode: null },
  undefined,
  null,
];
const CARRIED = [undefined, null, "Automatic", "Open", "EncryptedOnly", "x"];

test("🔴 pinned server: Encrypted only whatever the answer, the token or the old call says", () => {
  // Control: drop the pin from `callVoiceModeForConnection`.
  for (const joined of [true, false])
    for (const reply of REPLIES)
      for (const carried of CARRIED) {
        const resolved = callVoiceModeForConnection({
          joined,
          reply,
          carried,
          pinnedServer: true,
        });
        const row = `${joined} ${JSON.stringify(reply)} ${String(carried)}`;
        assert.deepEqual(
          resolved,
          { mode: "EncryptedOnly", source: "pinned" },
          row,
        );
        assert.equal(plaintextForbidden(resolved.mode), true, row);
        // A device that can't encrypt is turned back, not let in unencrypted
        assert.equal(
          mustAbandonUnencryptable({ mode: resolved.mode, e2eeCapable: false }),
          true,
          row,
        );
        // Nor does an encryption setup that never finishes release the gate
        assert.equal(
          openCallMayReleaseSetupHold({
            mode: resolved.mode,
            serverChannel: true,
            setup: { action: "hold_loud" },
            latched: false,
          }),
          false,
          row,
        );
      }
});

test("🔴 pinned server: a value that is neither true nor false counts as pinned", () => {
  for (const pinnedServer of [null, 0, "", "false"])
    assert.equal(
      callVoiceModeForConnection({
        joined: true,
        reply: { ...AUTH, e2ee_mode: "Open" },
        carried: undefined,
        pinnedServer: pinnedServer as never,
      }).source,
      "pinned",
      JSON.stringify(pinnedServer),
    );
});

test("not pinned: every answer and every carried mode reads as before", () => {
  for (const joined of [true, false])
    for (const reply of REPLIES)
      for (const carried of CARRIED)
        assert.deepEqual(
          callVoiceModeForConnection({
            joined,
            reply,
            carried,
            pinnedServer: false,
          }),
          callVoiceModeForConnection({ joined, reply, carried }),
        );
  // And ordinary calls keep their two modes
  assert.deepEqual(
    callVoiceModeForConnection({
      joined: true,
      reply: AUTH,
      carried: undefined,
      pinnedServer: false,
    }),
    { mode: "Automatic", source: "reply" },
  );
  assert.deepEqual(
    callVoiceModeForConnection({
      joined: true,
      reply: { ...AUTH, e2ee_mode: "Open" },
      carried: undefined,
      pinnedServer: false,
    }),
    { mode: "Open", source: "reply" },
  );
});

test("the banner may name the channel as Encrypted only for a pinned server", () => {
  assert.equal(
    mayNameEncryptedOnly({ mode: "EncryptedOnly", source: "pinned" }),
    true,
  );
});

test("🔴 a pin that comes after the mode was decided ends the call, once", () => {
  for (const source of ["reply", "carried", "fallback"]) {
    assert.equal(
      pinEndsCall({ resolved: { source }, pinnedServer: true }),
      true,
      source,
    );
    assert.equal(
      pinEndsCall({ resolved: { source }, pinnedServer: false }),
      false,
      source,
    );
  }
  // The call that took the pin in, and no call at all
  assert.equal(
    pinEndsCall({ resolved: { source: "pinned" }, pinnedServer: true }),
    false,
  );
  assert.equal(pinEndsCall({ resolved: undefined, pinnedServer: true }), false);
});

// --- The same rules over the SDK's own list of Protected servers -----------------

const SERVER = "01SERVERAAAAAAAAAAAAAAAAAA";
const OTHER = "01OTHERAAAAAAAAAAAAAAAAAAA";
const VOICE = "01VOICEAAAAAAAAAAAAAAAAAAA";
const DM = "01DMAAAAAAAAAAAAAAAAAAAAAA";
const GROUP = "01GROUPAAAAAAAAAAAAAAAAAAA";

/** An empty `localStorage`: what a device whose site data was cleared has. */
function clearedStorage(entries: Record<string, string> = {}) {
  const held = new Map(Object.entries(entries));
  return {
    get length() {
      return held.size;
    },
    key: (index: number) => [...held.keys()][index] ?? null,
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => void held.set(key, value),
  };
}

/** Whether a join waits by what the device's own list says of the channel. */
function waits(
  pins: ProtectedServerPins | undefined,
  channel: { id: string; type: string; serverId?: string },
): boolean {
  return joinWaitsForServerList({
    gate: pins?.gate,
    channelType: channel.type,
    serverId: channel.serverId,
    rememberedServerId: pins?.serverOf(channel.id),
  });
}

const IN_SERVER = { id: VOICE, type: "TextChannel", serverId: SERVER };
const IN_OTHER = { id: "c", type: "TextChannel", serverId: OTHER };
const PRIVATE = [
  { id: DM, type: "DirectMessage" },
  { id: GROUP, type: "Group" },
];

test("🔴 until the device's own list is read, no join starts in any server, and a hung read never ends the wait", async (t) => {
  // Control: let a join start while the gate is "checking".
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const pins = new ProtectedServerPins({
    storage: clearedStorage(),
    native: true,
  });
  for (let hours = 0; hours < 5; hours++) {
    assert.equal(waits(pins, IN_SERVER), true);
    assert.equal(waits(pins, IN_OTHER), true);
    for (const channel of PRIVATE)
      assert.equal(waits(pins, channel), false, channel.type);
    t.mock.timers.tick(3_600_000);
    await Promise.resolve();
  }
  // An answer that is no answer changes nothing
  pins.setNative(undefined as never);
  pins.setNative({} as never);
  assert.equal(waits(pins, IN_SERVER), true);
});

test("a typed error, an older app and a phone without the list let joins start", () => {
  const pins = new ProtectedServerPins({
    storage: clearedStorage(),
    native: true,
  });
  pins.setNative("unavailable");
  assert.equal(waits(pins, IN_SERVER), false);
  assert.equal(waits(pins, IN_OTHER), false);
});

test("a browser never waits", () => {
  const pins = new ProtectedServerPins({
    storage: clearedStorage(),
    native: false,
  });
  assert.equal(waits(pins, IN_SERVER), false);
});

test("🔴 the list's answer pins a server the page forgot, and only that one", () => {
  const pins = new ProtectedServerPins({
    storage: clearedStorage(),
    native: true,
  });
  pins.setNative({ serverIds: [SERVER], channels: [[VOICE, SERVER]] });
  assert.equal(waits(pins, IN_SERVER), false);
  assert.equal(pins.has(SERVER), true);
  assert.equal(pins.has(OTHER), false);
  assert.equal(pins.serverOf(VOICE), SERVER);
});

test("🔴 a private call waits only when the device remembers a server for the channel", () => {
  for (const type of ["DirectMessage", "Group"]) {
    const base = { gate: "checking", channelType: type };
    assert.equal(
      joinWaitsForServerList({
        ...base,
        serverId: undefined,
        rememberedServerId: undefined,
      }),
      false,
    );
    assert.equal(
      joinWaitsForServerList({
        ...base,
        serverId: undefined,
        rememberedServerId: SERVER,
      }),
      true,
    );
    assert.equal(
      joinWaitsForServerList({
        ...base,
        serverId: SERVER,
        rememberedServerId: undefined,
      }),
      true,
    );
  }
  // Asked the way `state.tsx` asks it: a call that is named a private one now
  // but was seen in any server waits, also where only a server lists it.
  // Control: ask only the device's memory of Protected servers.
  const client = sdk();
  const asked = (id: string) => {
    const channel = client.channels.get(id)!;
    return joinWaitsForServerList({
      gate: "checking",
      channelType: channel.type,
      serverId: channel.serverId,
      rememberedServerId: client.seenInServer(id) ? "seen" : undefined,
    });
  };
  for (const id of [DM, GROUP])
    client.channels.getOrCreate(id, {
      _id: id,
      channel_type: id === DM ? "DirectMessage" : "Group",
      recipients: [],
    } as never);
  assert.deepEqual([asked(DM), asked(GROUP)], [false, false]);
  client.servers.getOrCreate(OTHER, {
    _id: OTHER,
    owner: "u",
    name: "o",
    channels: [GROUP],
    default_permissions: 0,
  } as never);
  assert.deepEqual([asked(DM), asked(GROUP)], [false, true]);
  // An unknown gate or type waits
  for (const gate of [undefined, null, "", "checking", "OPEN"])
    assert.equal(
      joinWaitsForServerList({
        gate,
        channelType: "TextChannel",
        serverId: SERVER,
        rememberedServerId: undefined,
      }),
      true,
    );
  assert.equal(
    joinWaitsForServerList({
      gate: "checking",
      channelType: undefined,
      serverId: undefined,
      rememberedServerId: undefined,
    }),
    true,
  );
});

/** A real client holding one voice channel in SERVER and one in OTHER. */
function sdk(): Client {
  const client = new Client(
    { autoReconnect: false } as never,
    { features: { autumn: {}, january: {} } } as never,
  );
  for (const channel of [IN_SERVER, IN_OTHER])
    client.channels.getOrCreate(channel.id, {
      _id: channel.id,
      channel_type: "TextChannel",
      server: channel.serverId,
      voice: {},
    } as never);
  return client;
}

test("🔴 a server pinned during a call there ends that call; a rejoin is Encrypted only", () => {
  const client = sdk();
  const channel = client.channels.get(VOICE)!;
  const other = client.channels.get(IN_OTHER.id)!;
  const join = (at: typeof channel) =>
    callVoiceModeForConnection({
      joined: true,
      reply: { ...AUTH, e2ee_mode: "Open" },
      carried: undefined,
      pinnedServer: at.inPinnedServer,
    });

  const resolved = join(channel);
  assert.deepEqual(resolved, { mode: "Open", source: "reply" });
  assert.equal(
    pinEndsCall({ resolved, pinnedServer: channel.inPinnedServer }),
    false,
  );

  // What a restore or an unlock brings: the native list, late
  client.protectedServers.setNative({
    serverIds: [SERVER],
    channels: [[VOICE, SERVER]],
  });
  assert.equal(
    pinEndsCall({ resolved, pinnedServer: channel.inPinnedServer }),
    true,
  );
  const again = join(channel);
  assert.deepEqual(again, { mode: "EncryptedOnly", source: "pinned" });
  assert.equal(
    pinEndsCall({ resolved: again, pinnedServer: channel.inPinnedServer }),
    false,
  );

  // The call in the ordinary server goes on
  assert.equal(
    pinEndsCall({ resolved: join(other), pinnedServer: other.inPinnedServer }),
    false,
  );
});

test("🔴 a pinned channel stays Encrypted only when the server calls it a group or moves it", () => {
  const client = sdk();
  client.protectedServers.add(SERVER);
  const channel = client.channels.get(VOICE)!;
  assert.equal(channel.inPinnedServer, true);
  client.channels.updateUnderlyingObject(VOICE, "channelType", "Group");
  client.channels.updateUnderlyingObject(VOICE, "serverId", undefined as never);
  assert.equal(channel.inPinnedServer, true);
  client.channels.updateUnderlyingObject(VOICE, "serverId", OTHER);
  assert.equal(channel.inPinnedServer, true);

  // One of another server that only the Protected server's list names: never
  // held as its channel before, and Encrypted only whatever the answer says.
  // Control: ask the pin for the object's own server alone.
  const listing = sdk();
  listing.protectedServers.add(SERVER);
  const foreign = listing.channels.get(IN_OTHER.id)!;
  const mode = (reply: unknown) =>
    callVoiceModeForConnection({
      joined: true,
      reply,
      carried: undefined,
      pinnedServer: foreign.inPinnedServer,
    });
  assert.equal(mode({ ...AUTH, e2ee_mode: "Open" }).mode, "Open");
  listing.servers.getOrCreate(SERVER, {
    _id: SERVER,
    owner: "u",
    name: "s",
    channels: [foreign.id],
    default_permissions: 0,
  } as never);
  assert.equal(foreign.serverId, OTHER);
  for (const e2ee_mode of ["Open", "Automatic", "EncryptedOnly", undefined, 7])
    assert.deepEqual(mode({ ...AUTH, e2ee_mode }), {
      mode: "EncryptedOnly",
      source: "pinned",
    });
});
