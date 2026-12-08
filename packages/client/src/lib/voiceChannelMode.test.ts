// Unit spec for the voice channel encryption mode rules (guest access plan,
// slice G0b, client half).
//   node --test --conditions=browser src/lib/voiceChannelMode.test.ts
//
// Focus: a request never carries a key that did not change; nothing but this
// app's own verdict about its own connected call makes the list lock green;
// and a server that only says "enabled" does not light up a build that has
// the settings but not the in-call half.
//
// Every assertion calls the production function. The source scans at the
// bottom pin the same properties for the JSX, which cannot be imported here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { bodyFrom } from "../../components/rtc/sourcePins.harness.ts";
import {
  type VoiceE2eeMode,
  type VoiceModeSettings,
  encryptedOnlyAllowed,
  guestToggleAvailable,
  isCallConnected,
  isVoiceCallActiveRefusal,
  isWeakeningEdit,
  lockIsVerified,
  lockState,
  parseVoiceModeChoice,
  showsEncryptedOnlyLock,
  VOICE_CALL_ACTIVE_ERROR,
  VOICE_E2EE_MODES,
  VOICE_MODE_CLIENT_LEVEL,
  VOICE_MODE_FULL_LEVEL,
  voiceModeCreateFields,
  voiceModeEdit,
  voiceModeFlags,
  voiceModeWeakening,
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

test("this build is level 1 and a bare advert asks for level 2", () => {
  // Level 1 = settings and icon only. Raising it belongs to the change that
  // adds the in-call behavior, and to no other.
  assert.equal(VOICE_MODE_CLIENT_LEVEL, 1);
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

test("an advert that only says enabled does not light up this build", () => {
  // The server flag going on must never be enough for a build without the
  // in-call half.
  for (const advert of [
    true,
    { enabled: true },
    { enabled: true, client_level: 2 },
    { enabled: true, client_level: 3 },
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
      OFF,
      JSON.stringify(advert),
    );
  }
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

test("the lock is verified only in a connected call whose chip is exactly e2ee", () => {
  const input = { inThisCall: true, connected: true, chip: () => "e2ee" };
  assert.equal(lockState(input), "verified");
  assert.equal(lockIsVerified(input), true);
});

test("every other chip value in a connected call is unconfirmed, never verified", () => {
  for (const chip of [
    "none",
    "e2ee_unverified",
    "resecuring",
    "cannot_verify",
    "NOT_ENCRYPTED",
    "E2EE",
    "",
    undefined,
    null,
    true,
    1,
  ]) {
    const input = { inThisCall: true, connected: true, chip: () => chip };
    assert.equal(lockState(input), "unconfirmed", String(chip));
    assert.equal(lockIsVerified(input), false, String(chip));
  }
});

test("a call this app knows is not encrypted is its own state, never verified", () => {
  const input = {
    inThisCall: true,
    connected: true,
    chip: () => "not_encrypted",
  };
  assert.equal(lockState(input), "not_encrypted");
  assert.equal(lockIsVerified(input), false);
  // Outside the connected call the same chip says nothing about this row.
  assert.equal(lockState({ ...input, connected: false }), "neutral");
  assert.equal(lockState({ ...input, inThisCall: false }), "neutral");
});

test("the chip is read exactly once per verdict", () => {
  for (const value of ["e2ee", "not_encrypted", "resecuring"]) {
    let reads = 0;
    lockState({
      inThisCall: true,
      connected: true,
      chip: () => {
        reads += 1;
        return value;
      },
    });
    assert.equal(reads, 1, value);
  }
});

test("outside a connected call of this channel the lock is neutral, whatever the chip says", () => {
  for (const [inThisCall, connected] of [
    [false, false],
    [false, true],
    [true, false],
  ]) {
    const input = { inThisCall, connected, chip: () => "e2ee" };
    assert.equal(lockState(input), "neutral");
    assert.equal(lockIsVerified(input), false);
  }
  // Only literal `true` counts for the two switches.
  for (const truthy of [1, "yes", {}]) {
    assert.equal(
      lockState({
        inThisCall: truthy as never,
        connected: true,
        chip: () => "e2ee",
      }),
      "neutral",
    );
    assert.equal(
      lockState({
        inThisCall: true,
        connected: truthy as never,
        chip: () => "e2ee",
      }),
      "neutral",
    );
  }
});

test("the chip is not read unless the user is connected to this call", () => {
  let reads = 0;
  const chip = () => {
    reads += 1;
    return "e2ee";
  };
  lockState({ inThisCall: false, connected: false, chip });
  lockState({ inThisCall: false, connected: true, chip });
  lockState({ inThisCall: true, connected: false, chip });
  lockIsVerified({ inThisCall: false, connected: true, chip });
  assert.equal(reads, 0);
  lockState({ inThisCall: true, connected: true, chip });
  assert.equal(reads, 1);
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

/** The wire keys. Only the mapper module may spell them. */
const WIRE_KEYS = ["e2ee_mode", "allow_guests", "end_call"];

test("the sidebar derives the lock from the two rules and nothing else", () => {
  const memo = bodyFrom(
    "ServerSidebar.tsx",
    SERVER_SIDEBAR,
    "const voiceLock = createMemo(",
  );
  assert.ok(
    memo.includes(
      "showsEncryptedOnlyLock(props.channel.voiceE2eeMode,voiceModeFlagsNow)?lockState({",
    ),
    memo,
  );
  assert.ok(memo.includes("inThisCall:inCall()"), memo);
  // Through the tested helper: the row itself compares nothing.
  assert.ok(memo.includes("connected:isCallConnected(voice.state())"), memo);
  // Handed over uncalled, so only the row the user is in ever reads it.
  assert.ok(memo.includes("chip:()=>voice.callEncryptionChip()"), memo);
  assert.ok(memo.replace(/,$/, "").endsWith("}):undefined"), memo);
  for (const banned of ["e2eeEnabled", "capableAndEnabled", "callMode"]) {
    assert.equal(memo.includes(banned), false, banned);
  }
});

test("the sidebar reads the chip in that one place and passes the result straight on", () => {
  assert.equal(count(SERVER_SIDEBAR, "callEncryptionChip"), 1);
  assert.equal(count(SERVER_SIDEBAR, "lockState("), 1);
  assert.equal(count(SERVER_SIDEBAR, "voiceLock()"), 1);
  assert.equal(count(SERVER_SIDEBAR, "lock={voiceLock()}"), 1);
  assert.equal(count(SERVER_SIDEBAR, "<VoiceChannelIcon"), 1);
  // "In this call" is this row's own channel against the voice store's.
  assert.equal(
    count(
      SERVER_SIDEBAR,
      "  const inCall = () => props.channel.id === voice.channel()?.id;\n",
    ),
    1,
  );
});

test("the icon's titles claim only what each state knows", () => {
  const titles = Object.fromEntries(
    [
      ...VOICE_CHANNEL_ICON.matchAll(
        /case "([a-z_]+)":\n\s+return t`([^`]*)`;/g,
      ),
    ].map((match) => [match[1], match[2]]),
  );
  assert.deepEqual(titles, {
    neutral: "Encrypted only. Only apps that support call encryption can join.",
    verified: "Encrypted only. This call is end-to-end encrypted.",
    unconfirmed: "Encrypted only. Encryption is not confirmed for this call.",
    not_encrypted: "Encrypted only. This call is not end-to-end encrypted.",
  });
});

test("only the neutral and verified states draw a closed lock", () => {
  assert.equal(
    count(
      VOICE_CHANNEL_ICON,
      'function closedLock(lock: VoiceLockState): boolean {\n  return lock === "neutral" || lock === "verified";\n}\n',
    ),
    1,
  );
  assert.equal(
    count(VOICE_CHANNEL_ICON, '{closedLock(lock()) ? "lock" : "lock_open"}'),
    1,
  );
  assert.equal(
    count(
      VOICE_CHANNEL_ICON,
      '<Symbol size={10} fill={lock() === "verified"}>',
    ),
    1,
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

test("the icon is green in exactly one place, behind the verified state", () => {
  assert.equal(count(VOICE_CHANNEL_ICON, "--brand-presence-online"), 1);
  const variants = bodyFrom(
    "VoiceChannelIcon.tsx",
    VOICE_CHANNEL_ICON,
    "  variants: {",
  ).replace(/,(?=[}\]])/g, "");
  assert.equal(
    variants,
    'verified:{true:{color:"var(--brand-presence-online)"}}',
  );
  assert.equal(
    count(VOICE_CHANNEL_ICON, '<LockBadge verified={lock() === "verified"}>'),
    1,
  );
  assert.equal(count(VOICE_CHANNEL_ICON, "<LockBadge"), 1);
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
