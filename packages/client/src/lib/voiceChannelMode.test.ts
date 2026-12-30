// Unit spec for the voice channel encryption mode rules (guest access plan,
// slice G0b, client half).
//   node --test --conditions=browser src/lib/voiceChannelMode.test.ts
//
// Focus: a request never carries a key that did not change; the list lock is
// never green and knows nothing about a call; inside a call only this app's
// own verdict makes the lock green, and the "Not end-to-end encrypted" label
// of an Open channel never shows beside it; and a server that only says
// "enabled" does not light up a build that has the settings but not the
// in-call half.
//
// Every assertion calls the production function. The source scans at the
// bottom pin the same properties for the JSX, which cannot be imported here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  type VoiceE2eeMode,
  type VoiceModeEndOwed,
  type VoiceModeSettings,
  encryptedOnlyAllowed,
  guestToggleAvailable,
  isCallConnected,
  isVoiceCallActiveRefusal,
  isWeakeningEdit,
  parseVoiceModeChoice,
  showsEncryptedOnlyLock,
  showsOpenCallLabel,
  VOICE_CALL_ACTIVE_ERROR,
  VOICE_E2EE_MODES,
  VOICE_MODE_CLIENT_LEVEL,
  VOICE_MODE_FULL_LEVEL,
  VOICE_MODE_READ_FAILED,
  voiceModeCreateFields,
  voiceModeEdit,
  voiceModeEditNeedsCheck,
  voiceModeEndOwedAfterRead,
  voiceModeEndOwedAfterSave,
  voiceModeEndOwedInPlace,
  voiceModeEndOwedLeavesPlaintext,
  voiceModeEndOwedNext,
  voiceModeEndOwedRoster,
  voiceModeEndOwedSettle,
  voiceModeEndOwedView,
  voiceModeEndRetry,
  voiceModeEndRetryDecision,
  voiceModeFlags,
  voiceModeWeakening,
  voiceSettingsOfChannelBody,
} from "./voiceChannelMode.ts";

const ON = { mode: true, guests: true };
const MODE_ONLY = { mode: true, guests: false };
const OFF = { mode: false, guests: false };

function s(mode: VoiceE2eeMode, allowGuests = false): VoiceModeSettings {
  return { mode, allowGuests };
}

// --- Modes ------------------------------------------------------------------

test("the modes are exactly the three wire strings", () => {
  assert.deepEqual(
    [...VOICE_E2EE_MODES],
    ["Automatic", "Open", "EncryptedOnly"],
  );
});

test("a select value parses only when it is one of the three", () => {
  for (const mode of VOICE_E2EE_MODES) {
    assert.equal(parseVoiceModeChoice(mode), mode);
  }
  for (const bad of [
    "",
    "open",
    "Encrypted only",
    "encrypted_only",
    undefined,
    null,
    0,
    true,
    {},
  ]) {
    assert.equal(parseVoiceModeChoice(bad), undefined, JSON.stringify(bad));
  }
});

test("guests can be switched on only beside Open", () => {
  assert.equal(guestToggleAvailable("Open"), true);
  assert.equal(guestToggleAvailable("Automatic"), false);
  assert.equal(guestToggleAvailable("EncryptedOnly"), false);
});

test("Encrypted only is allowed everywhere but the AFK channel", () => {
  assert.equal(encryptedOnlyAllowed({ isAfk: false }), true);
  assert.equal(encryptedOnlyAllowed({ isAfk: true }), false);
});

// --- The server advert --------------------------------------------------------

test("this build is level 2, the full level a bare advert asks for", () => {
  // Level 2 = the in-call half is in: the join level is sent, the call's
  // mode is read from the join answer, and an Encrypted only call has no
  // way to send unencrypted media.
  assert.equal(VOICE_MODE_CLIENT_LEVEL, 2);
  assert.equal(VOICE_MODE_FULL_LEVEL, 2);
});

test("no advert, or a malformed one, shows nothing", () => {
  for (const root of [
    undefined,
    null,
    "",
    0,
    {},
    { features: null },
    { features: {} },
    { features: { voice_e2ee_mode: false } },
    { features: { voice_e2ee_mode: "true" } },
    { features: { voice_e2ee_mode: 1 } },
    { features: { voice_e2ee_mode: {} } },
    { features: { voice_e2ee_mode: { enabled: false, client_level: 1 } } },
    { features: { voice_e2ee_mode: { enabled: "true", client_level: 1 } } },
    { features: { voice_e2ee_mode: { enabled: 1, client_level: 1 } } },
    { features: { guests: { enabled: true } } },
  ]) {
    assert.deepEqual(voiceModeFlags(root), OFF, JSON.stringify(root));
  }
});

test("an advert that only says enabled lights up this build, as full level", () => {
  // A malformed level is not a level: the advert asks for the full level,
  // which this build is.
  for (const advert of [
    true,
    { enabled: true },
    { enabled: true, client_level: 2 },
    { enabled: true, client_level: 0 },
    { enabled: true, client_level: -1 },
    { enabled: true, client_level: 1.5 },
    { enabled: true, client_level: "1" },
    { enabled: true, client_level: null },
    { enabled: true, client_level: Number.NaN },
  ]) {
    assert.deepEqual(
      voiceModeFlags({
        features: { voice_e2ee_mode: advert, guests: { enabled: true } },
      }),
      ON,
      JSON.stringify(advert),
    );
  }
});

test("an advert that asks for more than this build's level shows nothing", () => {
  for (const level of [3, 4, 100])
    assert.deepEqual(
      voiceModeFlags({
        features: {
          voice_e2ee_mode: { enabled: true, client_level: level },
          guests: { enabled: true },
        },
      }),
      OFF,
      String(level),
    );
});

test("an advert that asks for level 1 shows the controls on this build", () => {
  assert.deepEqual(
    voiceModeFlags({
      features: { voice_e2ee_mode: { enabled: true, client_level: 1 } },
    }),
    MODE_ONLY,
  );
});

test("a build at the full level shows the controls for a bare advert", () => {
  for (const advert of [
    true,
    { enabled: true },
    { enabled: true, client_level: 2 },
  ]) {
    assert.deepEqual(
      voiceModeFlags({ features: { voice_e2ee_mode: advert } }, 2),
      MODE_ONLY,
      JSON.stringify(advert),
    );
  }
  assert.deepEqual(
    voiceModeFlags(
      { features: { voice_e2ee_mode: { enabled: true, client_level: 3 } } },
      2,
    ),
    OFF,
  );
});

test("the guest control needs the guest feature as well, exactly true", () => {
  const withGuests = (guests: unknown) =>
    voiceModeFlags({
      features: {
        voice_e2ee_mode: { enabled: true, client_level: 1 },
        guests,
      },
    });
  assert.deepEqual(withGuests({ enabled: true }), ON);
  for (const guests of [
    undefined,
    null,
    true,
    {},
    { enabled: false },
    { enabled: 1 },
  ]) {
    assert.deepEqual(withGuests(guests), MODE_ONLY, JSON.stringify(guests));
  }
});

// --- Edits ------------------------------------------------------------------

test("nothing changed sends nothing", () => {
  for (const mode of VOICE_E2EE_MODES) {
    assert.equal(
      voiceModeEdit({ current: s(mode), next: s(mode), isAfk: false }),
      undefined,
    );
  }
  assert.equal(
    voiceModeEdit({
      current: s("Open", true),
      next: s("Open", true),
      isAfk: false,
    }),
    undefined,
  );
});

test("a mode change sends the mode and no other key", () => {
  for (const from of VOICE_E2EE_MODES) {
    for (const to of VOICE_E2EE_MODES) {
      if (from === to) continue;
      assert.deepEqual(
        voiceModeEdit({ current: s(from), next: s(to), isAfk: false }),
        { voice: { e2ee_mode: to } },
        `${from} -> ${to}`,
      );
    }
  }
});

test("the edit never carries max_users, disabled or anything else", () => {
  const edit = voiceModeEdit({
    current: s("Automatic"),
    next: s("Open", true),
    isAfk: false,
    endCall: true,
  });
  assert.deepEqual(Object.keys(edit!).sort(), ["end_call", "voice"]);
  assert.deepEqual(Object.keys(edit!.voice).sort(), [
    "allow_guests",
    "e2ee_mode",
  ]);
});

test("the guest toggle on an Open channel sends only allow_guests", () => {
  assert.deepEqual(
    voiceModeEdit({ current: s("Open"), next: s("Open", true), isAfk: false }),
    { voice: { allow_guests: true } },
  );
  assert.deepEqual(
    voiceModeEdit({ current: s("Open", true), next: s("Open"), isAfk: false }),
    { voice: { allow_guests: false } },
  );
});

test("moving to Open with guests ticked sends both", () => {
  for (const from of ["Automatic", "EncryptedOnly"] as const) {
    assert.deepEqual(
      voiceModeEdit({ current: s(from), next: s("Open", true), isAfk: false }),
      { voice: { e2ee_mode: "Open", allow_guests: true } },
    );
  }
});

test("leaving Open sends the mode alone, whatever the tick says", () => {
  for (const to of ["Automatic", "EncryptedOnly"] as const) {
    for (const tick of [true, false]) {
      assert.deepEqual(
        voiceModeEdit({
          current: s("Open", true),
          next: s(to, tick),
          isAfk: false,
        }),
        { voice: { e2ee_mode: to } },
        `${to} tick=${tick}`,
      );
    }
  }
});

test("allow_guests true is never sent beside a mode that is not Open", () => {
  for (const from of VOICE_E2EE_MODES) {
    for (const to of ["Automatic", "EncryptedOnly"] as const) {
      for (const had of [true, false]) {
        const edit = voiceModeEdit({
          current: s(from, had),
          next: s(to, true),
          isAfk: false,
        });
        assert.notEqual(edit?.voice.allow_guests, true, `${from} -> ${to}`);
      }
    }
  }
});

test("a tick beside a non-Open mode is not a change", () => {
  assert.equal(
    voiceModeEdit({
      current: s("Automatic"),
      next: s("Automatic", true),
      isAfk: false,
    }),
    undefined,
  );
  assert.equal(
    voiceModeEdit({
      current: s("EncryptedOnly"),
      next: s("EncryptedOnly", true),
      isAfk: false,
    }),
    undefined,
  );
});

test("end_call rides only on a change of mode, and only when asked", () => {
  assert.deepEqual(
    voiceModeEdit({
      current: s("EncryptedOnly"),
      next: s("Open"),
      isAfk: false,
      endCall: true,
    }),
    { voice: { e2ee_mode: "Open" }, end_call: true },
  );
  // Not asked: absent, not false.
  const plain = voiceModeEdit({
    current: s("EncryptedOnly"),
    next: s("Open"),
    isAfk: false,
  });
  assert.equal("end_call" in plain!, false);
  const refused = voiceModeEdit({
    current: s("EncryptedOnly"),
    next: s("Open"),
    isAfk: false,
    endCall: false,
  });
  assert.equal("end_call" in refused!, false);
  // A guest toggle alone ends no call.
  assert.deepEqual(
    voiceModeEdit({
      current: s("Open"),
      next: s("Open", true),
      isAfk: false,
      endCall: true,
    }),
    { voice: { allow_guests: true } },
  );
});

test("Encrypted only on the AFK channel is never sent", () => {
  for (const from of VOICE_E2EE_MODES) {
    assert.equal(
      voiceModeEdit({
        current: s(from),
        next: s("EncryptedOnly"),
        isAfk: true,
        endCall: true,
      }),
      undefined,
      from,
    );
  }
  // Every other change on the AFK channel still goes through.
  assert.deepEqual(
    voiceModeEdit({ current: s("Automatic"), next: s("Open"), isAfk: true }),
    { voice: { e2ee_mode: "Open" } },
  );
  assert.deepEqual(
    voiceModeEdit({
      current: s("EncryptedOnly"),
      next: s("Automatic"),
      isAfk: true,
    }),
    { voice: { e2ee_mode: "Automatic" } },
  );
});

// --- Weakening --------------------------------------------------------------

test("which edits make a channel less protected", () => {
  const cases: [
    VoiceModeSettings,
    VoiceModeSettings,
    "open" | "automatic" | null,
    boolean,
  ][] = [
    [s("Automatic"), s("Open"), "open", false],
    [s("EncryptedOnly"), s("Open"), "open", false],
    [s("EncryptedOnly"), s("Automatic"), "automatic", false],
    [s("Automatic"), s("Open", true), "open", true],
    [s("Open"), s("Open", true), null, true],
    // Stronger or equal: never asked about.
    [s("Automatic"), s("EncryptedOnly"), null, false],
    [s("Open"), s("Automatic"), null, false],
    [s("Open", true), s("EncryptedOnly"), null, false],
    [s("Open", true), s("Open"), null, false],
    [s("Open", true), s("Open", true), null, false],
    [s("Automatic"), s("Automatic"), null, false],
    // A tick that cannot be saved is not guests coming on.
    [s("Automatic"), s("Automatic", true), null, false],
    [s("Automatic"), s("EncryptedOnly", true), null, false],
  ];
  for (const [current, next, encryption, guestsOn] of cases) {
    const label = `${JSON.stringify(current)} -> ${JSON.stringify(next)}`;
    assert.deepEqual(
      voiceModeWeakening({ current, next }),
      { encryption, guestsOn },
      label,
    );
    assert.equal(
      isWeakeningEdit({ current, next }),
      encryption !== null || guestsOn,
      label,
    );
  }
});

// --- Create -----------------------------------------------------------------

test("create adds nothing for the defaults, another type, or the feature off", () => {
  const base = {
    channelType: "Voice",
    flags: ON,
    mode: "Automatic" as VoiceE2eeMode,
    allowGuests: false,
    afk: false,
  };
  assert.deepEqual(voiceModeCreateFields(base), {});
  assert.deepEqual(voiceModeCreateFields({ ...base, allowGuests: true }), {});
  for (const channelType of ["Text", "Forum", "", "voice"]) {
    assert.deepEqual(
      voiceModeCreateFields({
        ...base,
        channelType,
        mode: "Open",
        allowGuests: true,
      }),
      {},
      channelType,
    );
  }
  assert.deepEqual(
    voiceModeCreateFields({ ...base, flags: OFF, mode: "EncryptedOnly" }),
    {},
  );
});

test("create sends the chosen mode, and guests only beside Open with the guest feature", () => {
  const base = { channelType: "Voice", flags: ON, afk: false };
  assert.deepEqual(
    voiceModeCreateFields({ ...base, mode: "Open", allowGuests: false }),
    { voice: { e2ee_mode: "Open" } },
  );
  assert.deepEqual(
    voiceModeCreateFields({ ...base, mode: "Open", allowGuests: true }),
    { voice: { e2ee_mode: "Open", allow_guests: true } },
  );
  assert.deepEqual(
    voiceModeCreateFields({
      ...base,
      mode: "EncryptedOnly",
      allowGuests: true,
    }),
    { voice: { e2ee_mode: "EncryptedOnly" } },
  );
  assert.deepEqual(
    voiceModeCreateFields({
      ...base,
      flags: MODE_ONLY,
      mode: "Open",
      allowGuests: true,
    }),
    { voice: { e2ee_mode: "Open" } },
  );
});

test("an AFK channel is never created Encrypted only", () => {
  const base = {
    channelType: "Voice",
    flags: ON,
    allowGuests: false,
    afk: true,
  };
  assert.deepEqual(
    voiceModeCreateFields({ ...base, mode: "EncryptedOnly" }),
    {},
  );
  assert.deepEqual(voiceModeCreateFields({ ...base, mode: "Open" }), {
    voice: { e2ee_mode: "Open" },
  });
});

// --- The refusal ------------------------------------------------------------

test("only the VoiceCallActive error type is the live-call refusal", () => {
  assert.equal(VOICE_CALL_ACTIVE_ERROR, "VoiceCallActive");
  // The shape the API client really rejects with: the body as text.
  assert.equal(isVoiceCallActiveRefusal('{"type":"VoiceCallActive"}'), true);
  assert.equal(isVoiceCallActiveRefusal({ type: "VoiceCallActive" }), true);
  for (const other of [
    undefined,
    null,
    "VoiceCallActive",
    '"VoiceCallActive"',
    '{"type":"VoiceCallActive"',
    '{"type":"InvalidOperation"}',
    "null",
    {},
    { type: "InvalidOperation" },
    { type: "voicecallactive" },
    { message: "VoiceCallActive" },
    new Error("VoiceCallActive"),
  ]) {
    assert.equal(isVoiceCallActiveRefusal(other), false, String(other));
  }
});

// --- A change stored while its call end failed -------------------------------

const RAW = '{"type":"InternalError","location":"voice/mod.rs:1"}';
const ACTIVE = '{"type":"VoiceCallActive"}';
const body = (voice: unknown) => ({
  _id: "c",
  channel_type: "TextChannel",
  voice,
});
const stored = (mode: VoiceE2eeMode, allowGuests = false, unknown = false) => ({
  mode,
  allowGuests,
  unknown,
});
const owedRecord = (
  over: Partial<VoiceModeEndOwed> = {},
): VoiceModeEndOwed => ({
  mode: "EncryptedOnly",
  reason: "mode",
  from: "Open",
  confirmed: true,
  seen: false,
  retryFailed: false,
  rosterSeen: false,
  callGone: false,
  ...over,
});

test("a raw GET body reads as the two settings, an unknown mode as nothing", () => {
  assert.deepEqual(voiceSettingsOfChannelBody(body({})), {
    mode: "Automatic",
    allowGuests: false,
  });
  assert.deepEqual(
    voiceSettingsOfChannelBody(body({ e2ee_mode: "Open", allow_guests: true })),
    { mode: "Open", allowGuests: true },
  );
  // Guests are only ever on beside Open.
  assert.deepEqual(
    voiceSettingsOfChannelBody(
      body({ e2ee_mode: "EncryptedOnly", allow_guests: true }),
    ),
    { mode: "EncryptedOnly", allowGuests: false },
  );
  for (const junk of [
    undefined,
    null,
    "{}",
    {},
    body(null),
    body("Open"),
    body({ e2ee_mode: "Quantum" }),
    body({ e2ee_mode: "open" }),
    body({ e2ee_mode: null }),
  ]) {
    assert.equal(
      voiceSettingsOfChannelBody(junk),
      undefined,
      JSON.stringify(junk),
    );
  }
});

test("only a non-VoiceCallActive failure of an edit that ends calls is checked", () => {
  const mode = { voice: { e2ee_mode: "EncryptedOnly" } };
  const guestsOff = { voice: { allow_guests: false } };
  for (const error of [
    RAW,
    { type: "InternalError" },
    new Error("network"),
    undefined,
  ]) {
    assert.equal(
      voiceModeEditNeedsCheck({ payload: mode, from: "Open", error }),
      true,
      String(error),
    );
    assert.equal(
      voiceModeEditNeedsCheck({ payload: guestsOff, from: "Open", error }),
      true,
    );
  }
  for (const error of [ACTIVE, { type: "VoiceCallActive" }]) {
    assert.equal(
      voiceModeEditNeedsCheck({ payload: mode, from: "Open", error }),
      false,
    );
  }
  // Guests on ends nothing; guests off is only a thing on Open.
  for (const [payload, from] of [
    [{ voice: { allow_guests: true } }, "Open"],
    [guestsOff, "Automatic"],
    [{ voice: {} }, "Open"],
    [{ voice: { e2ee_mode: "Quantum" } }, "Open"],
    [{}, "Open"],
    [undefined, "Open"],
  ] as const) {
    assert.equal(
      voiceModeEditNeedsCheck({ payload, from, error: RAW }),
      false,
      JSON.stringify(payload),
    );
  }
});

test("🔴 a record is made only when a fresh read shows the change stored", () => {
  const payload = { voice: { e2ee_mode: "EncryptedOnly" }, end_call: true };
  assert.deepEqual(
    voiceModeEndOwedAfterRead({
      payload,
      from: "Open",
      read: body({ e2ee_mode: "EncryptedOnly" }),
    }),
    owedRecord(),
  );
  // Still the old mode, a third mode, a mode this build does not know: no record.
  for (const voice of [{ e2ee_mode: "Open" }, {}, { e2ee_mode: "Quantum" }]) {
    assert.equal(
      voiceModeEndOwedAfterRead({ payload, from: "Open", read: body(voice) }),
      null,
      JSON.stringify(voice),
    );
  }
  // No answer: owed, but not confirmed.
  assert.deepEqual(
    voiceModeEndOwedAfterRead({
      payload,
      from: "Open",
      read: VOICE_MODE_READ_FAILED,
    }),
    owedRecord({ confirmed: false }),
  );
  // Leaving Open for Automatic: stored means no mode at all.
  assert.deepEqual(
    voiceModeEndOwedAfterRead({
      payload: { voice: { e2ee_mode: "Automatic" } },
      from: "Open",
      read: body({}),
    }),
    owedRecord({ mode: "Automatic" }),
  );
  // An edit that ends nothing never makes a record, whatever the read says.
  assert.equal(
    voiceModeEndOwedAfterRead({
      payload: { voice: { allow_guests: true } },
      from: "Open",
      read: body({ e2ee_mode: "Open", allow_guests: true }),
    }),
    null,
  );
});

test("🔴 a failed guests-off change is owed too, and its retry names Open", () => {
  const payload = { voice: { allow_guests: false } };
  const record = voiceModeEndOwedAfterRead({
    payload,
    from: "Open",
    read: body({ e2ee_mode: "Open" }),
  });
  assert.deepEqual(
    record,
    owedRecord({ mode: "Open", reason: "guests_off", from: "Open" }),
  );
  // Guests still on: the change was not stored.
  assert.equal(
    voiceModeEndOwedAfterRead({
      payload,
      from: "Open",
      read: body({ e2ee_mode: "Open", allow_guests: true }),
    }),
    null,
  );
  assert.deepEqual(voiceModeEndRetry(record!.mode), {
    voice: { e2ee_mode: "Open" },
    end_call: true,
  });
  assert.equal(
    voiceModeEndOwedInPlace(record!, { mode: "Open", allowGuests: true }),
    false,
  );
  assert.equal(
    voiceModeEndOwedInPlace(record!, { mode: "Open", allowGuests: false }),
    true,
  );
});

test("🔴 a record never outlives its change", () => {
  const unseen = owedRecord({ from: "Open" });
  // Seen in place: kept, marked seen (once; the same object after that).
  const seen = voiceModeEndOwedNext(unseen, stored("EncryptedOnly"));
  assert.deepEqual(seen, { ...unseen, seen: true });
  assert.equal(voiceModeEndOwedNext(seen, stored("EncryptedOnly")), seen);
  // The update has not arrived yet: still the old mode, kept unseen.
  assert.equal(voiceModeEndOwedNext(unseen, stored("Open")), unseen);
  // Reverted after it landed, or changed again: dropped.
  assert.equal(voiceModeEndOwedNext(seen, stored("Open")), null);
  assert.equal(voiceModeEndOwedNext(seen, stored("Automatic")), null);
  // A third mode before it was seen: dropped.
  assert.equal(voiceModeEndOwedNext(unseen, stored("Automatic")), null);
  // A mode this build does not know: dropped, never acted on.
  assert.equal(
    voiceModeEndOwedNext(seen, stored("Automatic", false, true)),
    null,
  );
  assert.equal(voiceModeEndOwedNext(unseen, stored("Open", false, true)), null);
  // Guests on again after a guests-off change landed: dropped.
  const guests = owedRecord({
    mode: "Open",
    reason: "guests_off",
    from: "Open",
    seen: true,
  });
  assert.equal(voiceModeEndOwedNext(guests, stored("Open", false)), guests);
  assert.equal(voiceModeEndOwedNext(guests, stored("Open", true)), null);
  assert.equal(voiceModeEndOwedNext(null, stored("Open")), null);
  assert.equal(voiceModeEndOwedNext(undefined, stored("Open")), null);
});

test("what settings show for a record", () => {
  assert.equal(voiceModeEndOwedView(null, stored("Open")), "none");
  // Confirmed: owed even before the update reaches the cache.
  assert.equal(voiceModeEndOwedView(owedRecord(), stored("Open")), "end_owed");
  assert.equal(
    voiceModeEndOwedView(owedRecord(), stored("EncryptedOnly")),
    "end_owed",
  );
  // 🔴 Unconfirmed: "may not have been saved", even once the cache shows the
  // change (a later save may have stored it AND ended the call properly).
  const unconfirmed = owedRecord({ confirmed: false });
  for (const mode of ["EncryptedOnly", "Open", "Automatic"] as const) {
    assert.equal(
      voiceModeEndOwedView(unconfirmed, stored(mode)),
      "maybe_not_saved",
      mode,
    );
    assert.equal(
      voiceModeEndOwedView({ ...unconfirmed, seen: true }, stored(mode)),
      "maybe_not_saved",
      mode,
    );
  }
  // Never over a mode this build does not know.
  assert.equal(
    voiceModeEndOwedView(owedRecord(), stored("Automatic", false, true)),
    "none",
  );
  // The call seen over: no warning, no button (any live call is newer).
  assert.equal(
    voiceModeEndOwedView(owedRecord({ callGone: true }), stored("Open")),
    "call_gone",
  );
  assert.equal(
    voiceModeEndOwedView(
      owedRecord({ confirmed: false, callGone: true }),
      stored("Open"),
    ),
    "maybe_not_saved",
  );
});

test("🔴 only a roster that showed someone and then emptied marks the call gone", () => {
  const fresh = owedRecord();
  // Empty from the start (the roster can miss people): proves nothing.
  assert.equal(voiceModeEndOwedRoster(fresh, 0), fresh);
  // Someone shown: noted once, the same object after that.
  const shown = voiceModeEndOwedRoster(fresh, 2);
  assert.deepEqual(shown, { ...fresh, rosterSeen: true });
  assert.equal(voiceModeEndOwedRoster(shown, 1), shown);
  // Then empty: gone, and it stays gone when a newer call starts.
  const gone = voiceModeEndOwedRoster(shown, 0);
  assert.deepEqual(gone, { ...shown, callGone: true });
  assert.equal(voiceModeEndOwedRoster(gone, 3), gone);
  assert.equal(voiceModeEndOwedRoster(gone, 0), gone);
});

test("🔴 only a fresh read settles a record", () => {
  const unconfirmed = owedRecord({ confirmed: false });
  assert.deepEqual(
    voiceModeEndOwedSettle(unconfirmed, body({ e2ee_mode: "EncryptedOnly" })),
    { ...unconfirmed, confirmed: true },
  );
  const confirmed = owedRecord();
  assert.equal(
    voiceModeEndOwedSettle(confirmed, body({ e2ee_mode: "EncryptedOnly" })),
    confirmed,
  );
  for (const record of [unconfirmed, confirmed]) {
    for (const voice of [{ e2ee_mode: "Open" }, {}, { e2ee_mode: "Quantum" }]) {
      assert.equal(voiceModeEndOwedSettle(record, body(voice)), null);
    }
    assert.equal(
      voiceModeEndOwedSettle(record, VOICE_MODE_READ_FAILED),
      record,
    );
  }
});

test("🔴 a later save's answer clears a record only when it proves the call ended or the change unstored", () => {
  const record = owedRecord({ confirmed: false });
  // The retry's own body answered 200: ended.
  assert.equal(
    voiceModeEndOwedAfterSave({
      record,
      payload: voiceModeEndRetry("EncryptedOnly"),
      outcome: "ok",
    }),
    null,
  );
  // VoiceCallActive for a change TO that mode: it was never stored.
  for (const payload of [
    { voice: { e2ee_mode: "EncryptedOnly" } },
    { voice: { e2ee_mode: "EncryptedOnly" }, end_call: true },
  ]) {
    assert.equal(
      voiceModeEndOwedAfterSave({ record, payload, outcome: "call_active" }),
      null,
    );
  }
  // A plain 200 proves no end; another mode, guests only: kept.
  for (const [payload, outcome] of [
    [{ voice: { e2ee_mode: "EncryptedOnly" } }, "ok"],
    [{ voice: { e2ee_mode: "Automatic" }, end_call: true }, "ok"],
    [{ voice: { e2ee_mode: "Automatic" } }, "call_active"],
    [{ voice: { allow_guests: false } }, "ok"],
    [{ voice: { allow_guests: true } }, "ok"],
    [undefined, "ok"],
  ] as const) {
    assert.equal(
      voiceModeEndOwedAfterSave({ record, payload, outcome }),
      record,
      JSON.stringify(payload),
    );
  }
  assert.equal(
    voiceModeEndOwedAfterSave({
      record: undefined,
      payload: voiceModeEndRetry("Open"),
      outcome: "ok",
    }),
    null,
  );
});

test("🔴 the retry sends only while the server still has exactly that change", () => {
  const record = owedRecord();
  assert.equal(
    voiceModeEndRetryDecision(record, body({ e2ee_mode: "EncryptedOnly" })),
    "send",
  );
  // Another moderator moved it, or set a mode this build does not know:
  // sending would undo their edit. Dropped instead.
  for (const voice of [{ e2ee_mode: "Open" }, {}, { e2ee_mode: "Quantum" }]) {
    assert.equal(voiceModeEndRetryDecision(record, body(voice)), "drop");
  }
  assert.equal(voiceModeEndRetryDecision(record, null), "drop");
  assert.equal(
    voiceModeEndRetryDecision(record, VOICE_MODE_READ_FAILED),
    "read_failed",
  );
});

test("🔴 the retry is the stored mode with end_call, never end_call alone", () => {
  for (const mode of VOICE_E2EE_MODES) {
    assert.deepEqual(voiceModeEndRetry(mode), {
      voice: { e2ee_mode: mode },
      end_call: true,
    });
  }
});

test("the loud line is for a change to Encrypted only from a mode that allows plaintext", () => {
  assert.equal(
    voiceModeEndOwedLeavesPlaintext({ mode: "EncryptedOnly", from: "Open" }),
    true,
  );
  assert.equal(
    voiceModeEndOwedLeavesPlaintext({
      mode: "EncryptedOnly",
      from: "Automatic",
    }),
    true,
  );
  for (const [mode, from] of [
    ["Open", "EncryptedOnly"],
    ["Automatic", "EncryptedOnly"],
    ["Open", "Automatic"],
    ["Open", "Open"],
    ["EncryptedOnly", "EncryptedOnly"],
  ] as const) {
    assert.equal(
      voiceModeEndOwedLeavesPlaintext({ mode, from }),
      false,
      `${from}->${mode}`,
    );
  }
});

// --- The list lock ----------------------------------------------------------

test("the lock shows only for Encrypted only, and only when the feature shows", () => {
  assert.equal(
    showsEncryptedOnlyLock("EncryptedOnly", () => MODE_ONLY),
    true,
  );
  assert.equal(
    showsEncryptedOnlyLock("EncryptedOnly", () => OFF),
    false,
  );
  for (const mode of [
    "Automatic",
    "Open",
    undefined,
    null,
    "encryptedonly",
    true,
  ]) {
    assert.equal(
      showsEncryptedOnlyLock(mode, () => ON),
      false,
      String(mode),
    );
  }
});

test("the flags are not read for a channel that is not Encrypted only", () => {
  let reads = 0;
  const flags = () => {
    reads += 1;
    return ON;
  };
  for (const mode of ["Automatic", "Open", undefined]) {
    showsEncryptedOnlyLock(mode, flags);
  }
  assert.equal(reads, 0);
  showsEncryptedOnlyLock("EncryptedOnly", flags);
  assert.equal(reads, 1);
});

test("only the exact CONNECTED state counts as connected", () => {
  assert.equal(isCallConnected("CONNECTED"), true);
  for (const other of [
    "CONNECTING",
    "RECONNECTING",
    "DISCONNECTED",
    "READY",
    "connected",
    "",
    undefined,
    null,
    true,
  ]) {
    assert.equal(isCallConnected(other), false, String(other));
  }
});

// --- The Open call label ------------------------------------------------------

/**
 * An app that cannot encrypt (the web app, a guest) in a call the server
 * answered as Open.
 */
function labelInput(over: Record<string, unknown> = {}) {
  return {
    mode: "Open" as unknown,
    callState: "CONNECTED" as unknown,
    sessionState: () => undefined as unknown,
    capable: () => false as unknown,
    chip: () => "none" as unknown,
    ...over,
  };
}

test("an Open call, connected and plain, shows the label", () => {
  assert.equal(showsOpenCallLabel(labelInput()), true);
});

test("a session the server answered 'not encrypted' shows the label, capable app or not", () => {
  for (const capable of [true, false]) {
    assert.equal(
      showsOpenCallLabel(
        labelInput({ sessionState: () => "plaintext", capable: () => capable }),
      ),
      true,
      String(capable),
    );
  }
});

test("an app that can encrypt and has no session yet never shows the label", () => {
  // Just after connecting, an app that can encrypt has no session for a
  // moment. The chip is `none` then too, and the call may be about to be
  // encrypted.
  for (const capable of [true, undefined, null, 0, "false"]) {
    assert.equal(
      showsOpenCallLabel(labelInput({ capable: () => capable })),
      false,
      String(capable),
    );
  }
});

test("no other session state shows the label, though the chip is none", () => {
  for (const session of [
    "starting",
    "active",
    "resecuring",
    "failed",
    "closed",
    "PLAINTEXT",
    "",
    null,
    false,
  ]) {
    for (const capable of [true, false]) {
      assert.equal(
        showsOpenCallLabel(
          labelInput({ sessionState: () => session, capable: () => capable }),
        ),
        false,
        `${String(session)} ${capable}`,
      );
    }
  }
});

test("the label never shows beside a chip: every chip value but none hides it", () => {
  for (const chip of [
    "e2ee",
    "e2ee_unverified",
    "resecuring",
    "cannot_verify",
    "not_encrypted",
    "NONE",
    "",
    undefined,
    null,
    false,
    0,
  ]) {
    for (const session of [undefined, "plaintext"]) {
      assert.equal(
        showsOpenCallLabel(
          labelInput({ chip: () => chip, sessionState: () => session }),
        ),
        false,
        String(chip),
      );
    }
  }
});

test("only a call answered as Open is labeled", () => {
  for (const mode of [
    "Automatic",
    "EncryptedOnly",
    "open",
    "OPEN",
    "",
    undefined,
    null,
    true,
  ]) {
    assert.equal(showsOpenCallLabel(labelInput({ mode })), false, String(mode));
  }
});

test("the label does not ask the feature advert: an Open answer is reason enough", () => {
  // The label is the visible trace of an Open call wherever the server
  // answers one, so the rule takes no flags at all.
  let asked = false;
  const input = {
    ...labelInput(),
    flags: () => {
      asked = true;
      return OFF;
    },
  };
  assert.equal(showsOpenCallLabel(input as never), true);
  assert.equal(asked, false);
});

test("the label needs a fully connected call", () => {
  for (const callState of [
    "CONNECTING",
    "RECONNECTING",
    "DISCONNECTED",
    "READY",
    undefined,
  ]) {
    assert.equal(
      showsOpenCallLabel(labelInput({ callState })),
      false,
      String(callState),
    );
  }
});

test("the label's inputs are read in order and only as far as needed", () => {
  const reads: string[] = [];
  const probe = (over: Record<string, unknown> = {}) =>
    labelInput({
      sessionState: () => {
        reads.push("session");
        return undefined;
      },
      capable: () => {
        reads.push("capable");
        return false;
      },
      chip: () => {
        reads.push("chip");
        return "none";
      },
      ...over,
    });
  const session = (value: unknown) => () => {
    reads.push("session");
    return value;
  };

  // Not Open: nothing is read.
  showsOpenCallLabel(probe({ mode: "Automatic" }));
  showsOpenCallLabel(probe({ mode: "EncryptedOnly" }));
  assert.deepEqual([...reads], []);

  // Open but not connected: nothing is read either.
  showsOpenCallLabel(probe({ callState: "CONNECTING" }));
  assert.deepEqual([...reads], []);

  // Starting: neither the capability nor the chip is read.
  reads.length = 0;
  showsOpenCallLabel(probe({ sessionState: session("starting") }));
  assert.deepEqual([...reads], ["session"]);

  // Settled plain by the server: the capability is not asked.
  reads.length = 0;
  assert.equal(
    showsOpenCallLabel(probe({ sessionState: session("plaintext") })),
    true,
  );
  assert.deepEqual([...reads], ["session", "chip"]);

  // No session: the capability decides, then the chip.
  reads.length = 0;
  assert.equal(showsOpenCallLabel(probe()), true);
  assert.deepEqual([...reads], ["session", "capable", "chip"]);
});

// --- Source scans -----------------------------------------------------------
//
// The JSX cannot be imported here. These scans pin that the surfaces call the
// functions above instead of re-deriving their rules. They are textual and
// blunt; the built page loaded against a stub server is what shows the
// controls render at all.

function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

function count(source: string, needle: string): number {
  return source.split(needle).length - 1;
}

const SERVER_SIDEBAR = read(
  "../interface/navigation/channels/ServerSidebar.tsx",
);
const VOICE_CHANNEL_ICON = read(
  "../interface/navigation/channels/VoiceChannelIcon.tsx",
);
const CHANNEL_OVERVIEW = read(
  "../../components/app/interface/settings/channel/Overview.tsx",
);
const CREATE_CHANNEL = read("../../components/modal/modals/CreateChannel.tsx");
const VOICE_MODE_FIELDS = read(
  "../../components/ui/components/features/voice/VoiceModeFields.tsx",
);

const VOICE_MODE_FLAGS = read("../../components/client/voiceModeFlags.ts");

/**
 * Source without comments, so a scan is answered by code and never by a
 * sentence about the code.
 */
function code(source: string): string {
  return source
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*\n/gm, "");
}

const SERVER_SIDEBAR_CODE = code(SERVER_SIDEBAR);
const VOICE_CHANNEL_ICON_CODE = code(VOICE_CHANNEL_ICON);
const CALL_CHIP_CODE = code(
  read(
    "../../components/ui/components/features/voice/callCard/VoiceCallCardStatus.tsx",
  ),
);

/** The wire keys. Only the mapper module may spell them. */
const WIRE_KEYS = ["e2ee_mode", "allow_guests", "end_call"];

test("the sidebar's lock is the channel's setting and nothing about a call", () => {
  assert.equal(
    count(
      SERVER_SIDEBAR_CODE,
      "  const voiceLocked = createMemo(() =>\n" +
        "    showsEncryptedOnlyLock(props.channel.voiceE2eeMode, voiceModeFlagsNow),\n" +
        "  );\n",
    ),
    1,
  );
  assert.equal(count(SERVER_SIDEBAR_CODE, "showsEncryptedOnlyLock("), 1);
  assert.equal(count(SERVER_SIDEBAR_CODE, "voiceLocked()"), 1);
  assert.equal(count(SERVER_SIDEBAR_CODE, "locked={voiceLocked()}"), 1);
  assert.equal(count(SERVER_SIDEBAR_CODE, "<VoiceChannelIcon"), 1);
});

test("the sidebar never reads the call's encryption verdict", () => {
  // The list lock is never green. The simplest way to hold that is for the
  // list not to know the verdict at all.
  for (const banned of [
    "callEncryptionChip",
    "callSessionState",
    "lockState",
    "showsOpenCallLabel",
    "e2eeEnabled",
    "capableAndEnabled",
  ]) {
    assert.equal(SERVER_SIDEBAR_CODE.includes(banned), false, banned);
  }
});

test("the list lock has one title, one glyph and one grey", () => {
  const titles = [...VOICE_CHANNEL_ICON_CODE.matchAll(/t`([^`]*)`/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(titles, [
    "Encrypted only. Only apps that support call encryption can join.",
  ]);
  assert.equal(
    count(VOICE_CHANNEL_ICON_CODE, "<Symbol size={10}>lock</Symbol>"),
    1,
  );
  assert.equal(count(VOICE_CHANNEL_ICON_CODE, "<Symbol"), 2);
  assert.equal(
    count(
      VOICE_CHANNEL_ICON_CODE,
      'data-voice-lock={props.locked ? "neutral" : undefined}',
    ),
    1,
  );
  assert.equal(count(VOICE_CHANNEL_ICON_CODE, "<LockBadge>"), 1);
  assert.equal(
    count(VOICE_CHANNEL_ICON_CODE, 'color: "var(--md-sys-color-'),
    1,
  );
  assert.ok(
    VOICE_CHANNEL_ICON_CODE.includes(
      '    color: "var(--md-sys-color-on-surface-variant)",\n',
    ),
  );
});

test("the flag probe starts off and takes its answer from the level-gated rule alone", () => {
  assert.equal(
    count(
      VOICE_MODE_FLAGS,
      "const OFF: VoiceModeFlags = { mode: false, guests: false };\n",
    ),
    1,
  );
  assert.equal(
    count(
      VOICE_MODE_FLAGS,
      "const [flags, setFlags] = createSignal<VoiceModeFlags>(OFF);\n",
    ),
    1,
  );
  // One writer, and it passes no level of its own: the build's level is the
  // default inside `voiceModeFlags`.
  assert.equal(count(VOICE_MODE_FLAGS, "setFlags("), 1);
  assert.equal(
    count(
      VOICE_MODE_FLAGS,
      "      setFlags(voiceModeFlags(await response.json()));\n",
    ),
    1,
  );
  assert.equal(count(VOICE_MODE_FLAGS, "voiceModeFlags("), 1);
  assert.ok(VOICE_MODE_FLAGS.includes("if (!response.ok) return;"));
});

test("channel settings offer the section only behind every condition", () => {
  assert.equal(
    count(
      CHANNEL_OVERVIEW,
      "  const canConfigureVoiceMode = () =>\n" +
        "    !typeTogglesHidden() &&\n" +
        // Fixed in a Protected server, whose voice channels have one mode
        "    !inProtectedServer() &&\n" +
        "    props.channel.isVoice &&\n" +
        '    props.channel.type === "TextChannel" &&\n' +
        "    !!props.channel.serverId &&\n" +
        "    canManageChannel() &&\n" +
        "    voiceModeFlagsNow().mode;\n",
    ),
    1,
  );
  assert.equal(
    count(CHANNEL_OVERVIEW, "      <Show when={canConfigureVoiceMode()}>\n"),
    1,
  );
  assert.equal(count(CHANNEL_OVERVIEW, "canConfigureVoiceMode()"), 1);
  // A mode this build does not know gets no controls and no write.
  assert.equal(
    count(
      CHANNEL_OVERVIEW,
      "            when={!props.channel.voiceE2eeModeUnknown}\n",
    ),
    1,
  );
  assert.equal(
    count(
      CHANNEL_OVERVIEW,
      "    if (props.channel.voiceE2eeModeUnknown) return;\n",
    ),
    1,
  );
});

test("channel settings ask before a weakening save, and each button says what was agreed", () => {
  const save = CHANNEL_OVERVIEW.slice(
    CHANNEL_OVERVIEW.indexOf("  async function saveVoiceMode("),
    CHANNEL_OVERVIEW.indexOf("      setVoiceModeSaving(false);\n"),
  );
  const ask = save.indexOf(
    '    if (\n      !go.confirmed &&\n      isWeakeningEdit({ current: storedVoiceMode(), next: shownVoiceMode() })\n    ) {\n      setVoiceModeAsk("weaken");\n      return;\n    }\n',
  );
  const send = save.indexOf("      await props.channel.edit(payload);\n");
  assert.ok(ask > 0, "the weakening question");
  assert.ok(send > ask, "the question comes before the request");
  assert.equal(count(save, "props.channel.edit("), 1);
  // Plain Save agrees to nothing; the two confirm buttons say what they are.
  assert.equal(count(CHANNEL_OVERVIEW, "onPress={() => saveVoiceMode({})}"), 1);
  assert.equal(
    count(
      CHANNEL_OVERVIEW,
      "onPress={() => saveVoiceMode({ confirmed: true })}",
    ),
    1,
  );
  assert.equal(
    count(
      CHANNEL_OVERVIEW,
      "saveVoiceMode({ confirmed: true, endCall: true })",
    ),
    1,
  );
  assert.equal(count(CHANNEL_OVERVIEW, "saveVoiceMode("), 4);
  assert.equal(count(CHANNEL_OVERVIEW, "endCall: true"), 1);
  // A question applies only to the stored settings it was asked about.
  assert.ok(
    CHANNEL_OVERVIEW.includes(
      "    return asked && asked.about === storedVoiceKey() ? asked.kind : null;\n",
    ),
  );
});

test("the create dialog shows and sends the mode only behind the flags, and refuses on Enter too", () => {
  assert.equal(
    count(CREATE_CHANNEL, "          flags: voiceModeFlagsNow(),\n"),
    1,
  );
  assert.equal(
    count(
      CREATE_CHANNEL,
      '              group.controls.type.value === "Voice" && voiceModeFlagsNow().mode\n',
    ),
    1,
  );
  assert.equal(count(CREATE_CHANNEL, "<VoiceModeFields"), 1);
  assert.ok(
    CREATE_CHANNEL.includes(
      "  async function onSubmit() {\n    // The Create button is disabled for this; Enter in the name field is not.\n    if (voiceModeRefused()) return;\n",
    ),
  );
  assert.ok(
    CREATE_CHANNEL.includes(
      "isDisabled: !Form2.canSubmit(group) || voiceModeRefused(),",
    ),
  );
});

test("the icon knows nothing about the call, the channel or the server", () => {
  for (const banned of [
    "@revolt/rtc",
    "useVoice",
    "useClient",
    "callEncryptionChip",
    "voiceE2eeMode",
    "stoat.js",
    "e2eeEnabled",
  ]) {
    assert.equal(VOICE_CHANNEL_ICON.includes(banned), false, banned);
  }
});

test("the list lock is never green, filled, open or state-dependent", () => {
  for (const banned of [
    "presence-online",
    "color-primary",
    "fill",
    "lock_open",
    "variants",
    "verified",
    "switch (",
  ]) {
    assert.equal(VOICE_CHANNEL_ICON_CODE.includes(banned), false, banned);
  }
});

test("the call chip is green for the app's own e2ee verdict and for nothing else", () => {
  // Every color of every chip state, byte for byte: green belongs to `e2ee`.
  assert.equal(
    count(
      CALL_CHIP_CODE,
      "    chip: {\n" +
        "      none: {},\n" +
        "      e2ee: {\n" +
        '        color: "var(--brand-on-success)",\n' +
        '        background: "var(--brand-success)",\n' +
        "      },\n" +
        '      e2ee_unverified: { color: "var(--md-sys-color-on-surface-variant)" },\n' +
        '      resecuring: { color: "var(--md-sys-color-on-surface-variant)" },\n' +
        "      cannot_verify: {\n" +
        '        color: "var(--md-sys-color-on-error-container)",\n' +
        '        background: "var(--md-sys-color-error-container)",\n' +
        "      },\n" +
        "      not_encrypted: {\n" +
        '        color: "var(--md-sys-color-on-error-container)",\n' +
        '        background: "var(--md-sys-color-error-container)",\n' +
        "      },\n" +
        "    } satisfies Record<ChipState, SystemStyleObject>,\n",
    ),
    1,
  );
  assert.equal(count(CALL_CHIP_CODE, "--brand-success"), 1);
  assert.equal(count(CALL_CHIP_CODE, "--brand-on-success"), 1);
  assert.equal(count(CALL_CHIP_CODE, "presence-online"), 0);
  // The chip is drawn from the verdict alone, as before.
  assert.equal(
    count(
      CALL_CHIP_CODE,
      '      <Show when={chip() !== "none"}>\n' +
        "        <EncryptionChip\n" +
        "          chip={chip()}\n" +
        "          title={label()}\n" +
        "          onClick={() => voice.toggleCallRosterPanel()}\n" +
        "        >\n" +
        "          <Symbol size={16}>{symbol()}</Symbol>\n" +
        "          <span>{label()}</span>\n" +
        "        </EncryptionChip>\n" +
        "      </Show>\n",
    ),
    1,
  );
  assert.equal(
    count(CALL_CHIP_CODE, "  const chip = () => voice.callEncryptionChip();\n"),
    1,
  );
  assert.equal(count(CALL_CHIP_CODE, "callEncryptionChip"), 1);
  for (const banned of ["e2eeEnabled", "capableAndEnabled", "callMode"]) {
    assert.equal(CALL_CHIP_CODE.includes(banned), false, banned);
  }
});

test("the call's own mode reaches the call chip in one place, never the cached channel", () => {
  assert.equal(
    count(
      CALL_CHIP_CODE,
      "  const openCallLabel = () =>\n" +
        "    showsOpenCallLabel({\n" +
        "      mode: voice.callVoiceMode(),\n" +
        "      callState: voice.state(),\n" +
        "      sessionState: () => voice.callSessionState(),\n" +
        "      capable: () => voice.callE2EECapable(),\n" +
        "      chip,\n" +
        "    });\n",
    ),
    1,
  );
  assert.equal(count(CALL_CHIP_CODE, "callVoiceMode()"), 1);
  assert.equal(count(CALL_CHIP_CODE, "voiceE2eeMode"), 0);
  // The Rejoin row reads `voice.channel()` to name the channel to rejoin;
  // nothing reads a property off it.
  assert.equal(count(CALL_CHIP_CODE, "voice.channel()?."), 0);
  assert.equal(count(CALL_CHIP_CODE, "showsOpenCallLabel("), 1);
  assert.equal(count(CALL_CHIP_CODE, "voiceModeFlagsNow"), 0);
  assert.equal(count(CALL_CHIP_CODE, "openCallLabel()"), 1);
  assert.equal(
    count(CALL_CHIP_CODE, "      <Show when={openCallLabel()}>\n"),
    1,
  );
});

test("the Open label is a quiet sibling of the chip, with no wrapper around the two", () => {
  // The rows holding this component hide themselves when it renders nothing
  // (`:empty`), so the two `<Show>`s sit in a bare fragment.
  assert.equal(
    count(
      CALL_CHIP_CODE,
      '  return (\n    <>\n      <Show when={chip() !== "none"}>\n',
    ),
    1,
  );
  assert.equal(
    count(
      CALL_CHIP_CODE,
      "      <Show when={openCallLabel()}>\n" +
        "        <OpenCallLabel data-open-call-label>\n" +
        "          <Symbol size={16}>no_encryption</Symbol>\n" +
        "          <span>{t`Not end-to-end encrypted`}</span>\n" +
        "        </OpenCallLabel>\n" +
        "      </Show>\n" +
        "    </>\n" +
        "  );\n",
    ),
    1,
  );
  const style = CALL_CHIP_CODE.slice(
    CALL_CHIP_CODE.indexOf('const OpenCallLabel = styled("span", {'),
    CALL_CHIP_CODE.indexOf('const EncryptionChip = styled("button", {'),
  );
  assert.ok(style.length > 0, "a string-tag span, declared before the chip");
  assert.ok(
    style.includes('    color: "var(--md-sys-color-on-surface-variant)",\n'),
  );
  assert.ok(style.includes('    whiteSpace: "nowrap",\n'));
  assert.ok(style.includes("    flexShrink: 0,\n"));
  for (const banned of [
    "success",
    "presence",
    "primary",
    "error",
    "background",
  ]) {
    assert.equal(style.includes(banned), false, banned);
  }
});

test("channel settings build the edit through the mapper and ask before weakening", () => {
  assert.equal(count(CHANNEL_OVERVIEW, "voiceModeEdit("), 1);
  assert.ok(CHANNEL_OVERVIEW.includes("isWeakeningEdit("));
  assert.ok(CHANNEL_OVERVIEW.includes("isVoiceCallActiveRefusal(error)"));
  assert.ok(CHANNEL_OVERVIEW.includes("await props.channel.edit(payload);"));
  for (const key of WIRE_KEYS) {
    assert.equal(CHANNEL_OVERVIEW.includes(key), false, key);
  }
});

const END_OWED_PANEL = read(
  "../../components/app/interface/settings/channel/VoiceModeEndOwed.tsx",
);
const END_OWED_PANEL_CODE = code(END_OWED_PANEL);

test("🔴 every text of the end-owed panel is in the English catalog", () => {
  // A <Trans> text missing from the catalog renders as its hash.
  const po = read("../../components/i18n/catalogs/en/messages.po");
  const texts = [...END_OWED_PANEL.matchAll(/<Trans>([^<]*)<\/Trans>/g)].map(
    (match) => match[1].replace(/\s+/g, " ").trim(),
  );
  assert.equal(texts.length, 8);
  for (const text of texts) {
    assert.ok(po.includes(`\nmsgid "${text}"\n`), text);
  }
});

const CHANNEL_OVERVIEW_CODE = code(CHANNEL_OVERVIEW);

test("🔴 a failed save asks the server before saying the change was lost", () => {
  const overview = CHANNEL_OVERVIEW_CODE;
  const saveAt = overview.indexOf("  async function saveVoiceMode(");
  assert.ok(saveAt > 0, "saveVoiceMode");
  const save = overview.slice(
    saveAt,
    overview.indexOf("      setVoiceModeSaving(false);\n", saveAt),
  );
  const at = (needle: string) => {
    const i = save.indexOf(needle);
    assert.ok(i >= 0, needle);
    return i;
  };
  // Never beside a retry; channel and stored mode taken before the request.
  const busyAt = at("    if (voiceModeBusy()) return;\n");
  const fromAt = at("    const from = storedVoiceMode().mode;\n");
  at("    const channelId = props.channel.id;\n");
  at(
    '    const read = () => client().api.get(`/channels/${channelId as ""}`);\n',
  );
  // A maybe-not-saved change is settled before anything is sent; a stored
  // one is not sent again (that would not end its call).
  const settleAt = at(
    "      const settled = await settleBeforeVoiceModeSave(channelId, read);\n",
  );
  const stopAt = at(
    "        settled?.confirmed &&\n        voiceModeEndOwedInPlace(settled, shownVoiceMode())\n      ) {\n        setVoiceModeDraft(null);\n        return;\n      }\n",
  );
  const sendAt = at("      await props.channel.edit(payload);\n");
  const okAt = at(
    '      noteVoiceModeSaveAnswered(channelId, payload, "ok");\n',
  );
  assert.ok(
    busyAt < fromAt &&
      fromAt < settleAt &&
      settleAt < stopAt &&
      stopAt < sendAt &&
      sendAt < okAt,
  );
  // VoiceCallActive clears a record naming that mode, then asks as before.
  const activeAt = at(
    '        noteVoiceModeSaveAnswered(channelId, payload, "call_active");\n',
  );
  const askAt = at('        setVoiceModeAsk("call_active");\n');
  const failureAt = at("      } else {\n        showError(error);\n");
  assert.ok(activeAt < askAt && askAt < failureAt);
  const failure = save.slice(failureAt);
  assert.equal(count(failure, "await recordFailedVoiceModeEdit({"), 1);
  // "Not saved" only when the read found nothing owed.
  assert.ok(
    failure.includes(
      "        if (owed === null) {\n          setVoiceModeFailed(true);\n        } else if (owed.confirmed) {\n          setVoiceModeDraft(null);\n        }\n",
    ),
  );
  assert.equal(count(overview, "setVoiceModeFailed(true)"), 1);
  assert.ok(
    overview.includes(
      "                voiceModeFailed() && !voiceModeEndOwedPending(props.channel.id)\n",
    ),
  );
  assert.equal(overview.includes("channels.fetch"), false);
  // One lock for saving and the retry; every control of the section obeys it.
  assert.ok(
    overview.includes(
      "  const voiceModeBusy = () =>\n    voiceModeSaving() || voiceModeEndWorking(props.channel.id);\n",
    ),
  );
  // Case-sensitive: "disabled=" (one native control) is not "isDisabled=".
  assert.equal(count(overview, "disabled={voiceModeSaving()}"), 0);
  assert.equal(count(overview, "isDisabled={voiceModeSaving()}"), 0);
  assert.equal(count(overview, "isDisabled={voiceModeBusy()}"), 4);
  assert.equal(count(overview, " disabled={voiceModeBusy()}"), 1);
  assert.equal(
    count(overview, "isDisabled={voiceModeBusy() || !voiceModeChange()}"),
    1,
  );
  // The panel is in the section, its button out of the way of a question.
  assert.equal(count(overview, "<VoiceModeEndOwedPanel\n"), 1);
  assert.ok(
    overview.includes(
      "              questionOpen={voiceModeAsk() !== null}\n              busy={voiceModeSaving()}\n              onConfirmed={() => setVoiceModeDraft(null)}\n",
    ),
  );
});

test("🔴 the end-the-call retry reads the server first and sends only the mapper's body", () => {
  for (const key of WIRE_KEYS) {
    assert.equal(END_OWED_PANEL.includes(key), false, key);
  }
  const panel = END_OWED_PANEL_CODE;
  // Records live at module scope, so closing settings does not lose them.
  assert.ok(
    panel.indexOf(
      "const endsOwed = new ReactiveMap<string, VoiceModeEndOwed>();",
    ) >= 0 &&
      panel.indexOf("const endsOwed = new ReactiveMap") <
        panel.indexOf("export function VoiceModeEndOwedPanel("),
  );
  // A record is stored at all (without this line the feature is dark), and
  // followed from then on, settings open or not.
  assert.ok(
    panel.includes(
      "    endsOwed.set(channelId, record);\n    followChannel(input.channel);\n",
    ),
  );
  const followAt = panel.indexOf("function followChannel(channel: Channel) {");
  assert.ok(
    followAt > 0 &&
      followAt < panel.indexOf("export function VoiceModeEndOwedPanel("),
  );
  // The panel itself holds no latch: it must not be the only one.
  const panelBody = panel.slice(
    panel.indexOf("export function VoiceModeEndOwedPanel("),
  );
  assert.equal(panelBody.includes("createEffect"), false);
  assert.equal(count(panel, "createEffect("), 1);
  // One in-flight lock per channel, shared with channel settings.
  assert.ok(panel.includes("const working = new ReactiveMap<string, true>();"));
  assert.ok(
    panel.includes(
      "export function voiceModeEndWorking(channelId: string): boolean {\n  return working.has(channelId);\n}\n",
    ),
  );
  // The latch reacts to every stored field it reads, and to the roster.
  assert.ok(
    panel.includes(
      "            endsOwed.get(id),\n            channel.voiceE2eeMode,\n            channel.voiceAllowGuests,\n            channel.voiceE2eeModeUnknown,\n            channel.voiceParticipants.size,\n",
    ),
  );
  assert.ok(
    panel.includes(
      "          const next = voiceModeEndOwedNext(\n            voiceModeEndOwedRoster(current, size),\n",
    ),
  );
  // Opening settings settles a record left unconfirmed.
  assert.ok(
    panel.includes(
      "    if (record()?.confirmed === false) void checkAgain();\n",
    ),
  );
  const retryAt = panel.indexOf("  async function endCall() {");
  assert.ok(retryAt > 0, "the retry");
  const retry = panel.slice(
    retryAt,
    panel.indexOf("      working.delete(id);", retryAt),
  );
  assert.ok(
    retry.includes(
      "    if (!current || current.callGone || props.channel.voiceE2eeModeUnknown) {\n      return;\n    }\n    if (working.has(id) || props.busy) return;\n    working.set(id, true);\n",
    ),
  );
  assert.ok(
    retry.includes(
      "      if (latest) endsOwed.set(id, { ...latest, retryFailed: true });\n",
    ),
  );
  const readAt = retry.indexOf("await readNow(readChannel(id));");
  const decideAt = retry.indexOf("voiceModeEndRetryDecision(current, read);");
  const sendAt = retry.indexOf(
    "await props.channel.edit(voiceModeEndRetry(current.mode));",
  );
  assert.ok(
    readAt > 0 && decideAt > readAt && sendAt > decideAt,
    JSON.stringify({ readAt, decideAt, sendAt }),
  );
  assert.ok(retry.includes('      if (decision === "send") {\n'));
  assert.equal(count(panel, "props.channel.edit("), 1);
  assert.equal(count(panel, "voiceModeEndRetry("), 1);
  assert.equal(panel.includes("channels.fetch"), false);
  assert.ok(
    panel.includes(
      '  const readChannel = (id: string) => () =>\n    client().api.get(`/channels/${id as ""}`);\n',
    ),
  );
  // A record is removed only by: a settling read or answer, the latch, a
  // click-time read showing it moved, the retry's 200.
  assert.equal(count(panel, "endsOwed.delete("), 4);
  assert.ok(
    panel.includes(
      "  if (next === null) endsOwed.delete(channelId);\n  else if (next !== was) endsOwed.set(channelId, next);\n",
    ),
  );
  assert.ok(
    panel.includes(
      "          if (next === null) endsOwed.delete(id);\n          else if (next !== current) endsOwed.set(id, next);\n",
    ),
  );
  // What is shown comes from the view. The roster is read once, by the
  // follower, and only through `voiceModeEndOwedRoster` (it can miss people).
  assert.equal(count(panel, "voiceParticipants"), 1);
  assert.equal(panelBody.includes("voiceParticipants"), false);
  assert.equal(count(panel, 'view() === "end_owed"'), 1);
  assert.equal(count(panel, 'view() === "maybe_not_saved"'), 1);
  assert.equal(count(panel, 'view() === "call_gone"'), 1);
  assert.ok(panel.includes("<Show when={!props.questionOpen}>"));
});

test("the create dialog builds its fields through the mapper", () => {
  assert.equal(count(CREATE_CHANNEL, "...voiceModeCreateFields("), 1);
  for (const key of WIRE_KEYS) {
    assert.equal(CREATE_CHANNEL.includes(key), false, key);
  }
});

test("the shared fields offer exactly the three modes and hold no wire key", () => {
  const values = [
    ...VOICE_MODE_FIELDS.matchAll(/<MenuItem value="([^"]*)">/g),
  ].map((match) => match[1]);
  assert.deepEqual(values, [...VOICE_E2EE_MODES]);
  assert.ok(VOICE_MODE_FIELDS.includes("parseVoiceModeChoice("));
  assert.ok(
    VOICE_MODE_FIELDS.includes(
      "To enable, turn off encryption in this channel.",
    ),
  );
  for (const key of WIRE_KEYS) {
    assert.equal(VOICE_MODE_FIELDS.includes(key), false, key);
  }
});

test("no surface reads the mode flags from client.configuration", () => {
  for (const [name, source] of [
    ["Overview.tsx", CHANNEL_OVERVIEW],
    ["CreateChannel.tsx", CREATE_CHANNEL],
  ] as const) {
    assert.ok(source.includes("voiceModeFlagsNow()"), name);
    assert.equal(source.includes("voice_e2ee_mode"), false, name);
  }
});
