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

import {
  VOICE_MODE_APP_TOO_OLD,
  VOICE_MODE_NEEDS_DEVICE,
  callVoiceModeForConnection,
  callVoiceModeFromJoinReply,
  legAnswerStopsKeylessLeg,
  mayNameEncryptedOnly,
  mustAbandonUnencryptable,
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
