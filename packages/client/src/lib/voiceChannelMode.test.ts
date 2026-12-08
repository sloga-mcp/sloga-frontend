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
