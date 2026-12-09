// Unit spec for the guest controls in server settings.
//   node --test --conditions=browser src/lib/guestServerSettings.test.ts
//
// The point of this file: a clear of the guest voice channel travels in the
// remove array. Written as `guest_voice_channel: null` it answers 200 and
// changes nothing, so clicking through the UI never shows the mistake.
//
// Every assertion calls the production function.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  GUEST_VOICE_NONE,
  allowGuestsPayload,
  guestVoiceChannelOptions,
  guestVoiceChannelPayload,
} from "./guestServerSettings.ts";

/** Values a select or a careless caller can hand over that are not an id. */
const NOT_AN_ID: unknown[] = [GUEST_VOICE_NONE, "", undefined, null, 0, 1, {}];

test("the none value is the string the picker uses", () => {
  assert.equal(GUEST_VOICE_NONE, "none");
});

test("allowGuestsPayload sends an explicit boolean both ways", () => {
  assert.deepEqual(allowGuestsPayload(true), { allow_guests: true });
  assert.deepEqual(allowGuestsPayload(false), { allow_guests: false });
});

test("allowGuestsPayload turns on only for a real true", () => {
  for (const value of [undefined, null, 1, "true", "on", {}]) {
    assert.deepEqual(allowGuestsPayload(value as boolean), {
      allow_guests: false,
    });
  }
});

test("picking a channel sets guest_voice_channel to that id", () => {
  assert.deepEqual(guestVoiceChannelPayload("01CHANNEL"), {
    guest_voice_channel: "01CHANNEL",
  });
});

test("none, empty and non-string choices clear with remove", () => {
  for (const choice of NOT_AN_ID) {
    assert.deepEqual(
      guestVoiceChannelPayload(choice as string),
      { remove: ["GuestVoiceChannel"] },
      `choice ${JSON.stringify(choice)} did not clear with remove`,
    );
  }
});

test("no choice ever produces a null or missing id", () => {
  for (const choice of [...NOT_AN_ID, "01CHANNEL"]) {
    const payload = guestVoiceChannelPayload(choice as string);
    if ("guest_voice_channel" in payload) {
      assert.equal(typeof payload.guest_voice_channel, "string");
      assert.notEqual(payload.guest_voice_channel, "");
    }
    assert.equal(
      JSON.stringify(payload).includes("null"),
      false,
      `choice ${JSON.stringify(choice)} put a null on the wire`,
    );
  }
});

test("the set and clear bodies never mix", () => {
  const set = guestVoiceChannelPayload("01CHANNEL");
  assert.deepEqual(Object.keys(set), ["guest_voice_channel"]);
  for (const choice of NOT_AN_ID) {
    const clear = guestVoiceChannelPayload(choice as string);
    assert.deepEqual(Object.keys(clear), ["remove"]);
  }
});

test("each clear body is its own object", () => {
  const first = guestVoiceChannelPayload(GUEST_VOICE_NONE);
  const second = guestVoiceChannelPayload(GUEST_VOICE_NONE);
  assert.notEqual(first, second);
  assert.ok("remove" in first && "remove" in second);
  assert.notEqual(first.remove, second.remove);
});

/** A voice channel set to Open with guests allowed. */
const OPEN = { voiceE2eeMode: "Open", voiceAllowGuests: true };

const CHANNELS = [
  { id: "text", isVoice: false, serverId: "S1", ...OPEN },
  { id: "voice-b", isVoice: true, serverId: "S1", ...OPEN },
  { id: "dm", isVoice: true, ...OPEN },
  { id: "other-server", isVoice: true, serverId: "S2", ...OPEN },
  { id: "voice-a", isVoice: true, serverId: "S1", ...OPEN },
  { id: "unknown-kind", serverId: "S1", ...OPEN },
];

test("the picker offers only this server's voice channels, in order", () => {
  assert.deepEqual(
    guestVoiceChannelOptions(CHANNELS, "S1").map((channel) => channel.id),
    ["voice-b", "voice-a"],
  );
  assert.deepEqual(
    guestVoiceChannelOptions(CHANNELS, "S2").map((channel) => channel.id),
    ["other-server"],
  );
});

test("a DM-like voice channel with no server id is never offered", () => {
  const dm = { id: "dm", isVoice: true };
  assert.deepEqual(guestVoiceChannelOptions([dm], "S1"), []);
  // An unknown server id must not match the DM's missing one.
  assert.deepEqual(
    guestVoiceChannelOptions([dm], undefined as unknown as string),
    [],
  );
  assert.deepEqual(guestVoiceChannelOptions(CHANNELS, ""), []);
});

test("the picker list is a new array of the same channel objects", () => {
  const options = guestVoiceChannelOptions(CHANNELS, "S1");
  assert.notEqual(options, CHANNELS);
  assert.equal(options[0], CHANNELS[1]);
  assert.equal(CHANNELS.length, 6);
});

// The 2026-12-09 report: every voice channel was offered, and picking one
// that is not Open with guests allowed answered `InvalidProperty`.
test("only a voice channel guests can join is offered", () => {
  const voice = (id: string, extra: Record<string, unknown>) => ({
    id,
    isVoice: true,
    serverId: "S1",
    ...OPEN,
    ...extra,
  });
  const channels = [
    voice("ok", {}),
    voice("automatic", { voiceE2eeMode: "Automatic" }),
    voice("encrypted-only", { voiceE2eeMode: "EncryptedOnly" }),
    voice("no-mode", { voiceE2eeMode: undefined }),
    voice("guests-off", { voiceAllowGuests: false }),
    voice("guests-unset", { voiceAllowGuests: undefined }),
    voice("mature", { mature: true }),
    voice("protected", { isProtected: true }),
    voice("afk", {}),
  ];
  assert.deepEqual(
    guestVoiceChannelOptions(channels, "S1", { afkChannelId: "afk" }).map(
      (channel) => channel.id,
    ),
    ["ok"],
  );
  // Control: without the AFK id the AFK channel is an ordinary Open one.
  assert.deepEqual(
    guestVoiceChannelOptions(channels, "S1").map((channel) => channel.id),
    ["ok", "afk"],
  );
});

test("a plain voice channel with no voice settings is not offered", () => {
  const plain = { id: "plain", isVoice: true, serverId: "S1" };
  assert.deepEqual(guestVoiceChannelOptions([plain], "S1"), []);
});

test("the stored guest voice channel stays listed so the picker can show it", () => {
  const stored = {
    id: "stored",
    isVoice: true,
    serverId: "S1",
    voiceE2eeMode: "Automatic",
  };
  assert.deepEqual(
    guestVoiceChannelOptions([stored], "S1", { current: "stored" }).map(
      (channel) => channel.id,
    ),
    ["stored"],
  );
  // Control: any other current id does not keep it.
  assert.deepEqual(
    guestVoiceChannelOptions([stored], "S1", { current: "other" }),
    [],
  );
  // Still never a channel of another server or a non-voice one.
  assert.deepEqual(
    guestVoiceChannelOptions(
      [
        { ...stored, serverId: "S2" },
        { ...stored, isVoice: false },
      ],
      "S1",
      { current: "stored" },
    ),
    [],
  );
});
