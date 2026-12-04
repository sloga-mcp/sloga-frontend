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

const CHANNELS = [
  { id: "text", isVoice: false, serverId: "S1" },
  { id: "voice-b", isVoice: true, serverId: "S1" },
  { id: "dm", isVoice: true },
  { id: "other-server", isVoice: true, serverId: "S2" },
  { id: "voice-a", isVoice: true, serverId: "S1" },
  { id: "unknown-kind", serverId: "S1" },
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
