/**
 * The call card's pre-join line against the channel's stored mode and the
 * call's roster (`prejoinForChannelMode`). Found by the real-app voice-mode
 * matrix on 2026-12-10, on every app:
 * - the card of an Open channel said "Will be end-to-end encrypted", though
 *   Open calls never are;
 * - the card said "End-to-end encrypted call" while a member without
 *   encryption was in the call.
 *
 * node --conditions=browser --test src/lib/voiceChannelModePrejoin.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { prejoinForChannelMode } from "./voiceChannelMode.ts";

const ON = { mode: true, guests: true };
const MODE_ONLY = { mode: true, guests: false };
const OFF = { mode: false, guests: false };

type Probe =
  | { mode: "e2ee-open"; memberCount: number; full: boolean }
  | { mode: "will-e2ee" }
  | { mode: "self-plain" }
  | { mode: "plain" };

const OPEN_GROUP_2: Probe = { mode: "e2ee-open", memberCount: 2, full: false };
const OPEN_GROUP_100: Probe = {
  mode: "e2ee-open",
  memberCount: 100,
  full: true,
};

const PROBES: (Probe | undefined)[] = [
  OPEN_GROUP_2,
  OPEN_GROUP_100,
  { mode: "will-e2ee" },
  { mode: "self-plain" },
  { mode: "plain" },
  undefined,
];

/** A roster no bigger than any open group above. */
const FITS = 2;

/** A roster the probe's answer still holds for: no one yet before a call that
 *  "will be" encrypted, otherwise one no bigger than the open group. */
const fits = (probe: Probe | undefined) =>
  probe?.mode === "will-e2ee" ? 0 : FITS;

test("an Open channel's card says not encrypted, whatever the probe said", () => {
  for (const probe of PROBES) {
    for (const participants of [0, FITS, 7]) {
      assert.deepEqual(
        prejoinForChannelMode(probe, "Open", () => MODE_ONLY, participants),
        { mode: "open" },
        JSON.stringify(probe),
      );
    }
  }
});

test("Encrypted only hides the false 'you'll join unencrypted' line", () => {
  assert.deepEqual(
    prejoinForChannelMode({ mode: "self-plain" }, "EncryptedOnly", () => ON, 1),
    { mode: "plain" },
  );
});

test("Encrypted only keeps every other probe answer while the roster fits", () => {
  for (const probe of PROBES.filter((p) => p?.mode !== "self-plain")) {
    assert.equal(
      prejoinForChannelMode(probe, "EncryptedOnly", () => ON, fits(probe)),
      probe,
      JSON.stringify(probe),
    );
  }
});

test("Automatic, no mode or an unknown value keeps the probe answer while the roster fits", () => {
  for (const mode of [
    "Automatic",
    undefined,
    null,
    "open",
    "encryptedonly",
    true,
  ]) {
    for (const probe of PROBES) {
      assert.equal(
        prejoinForChannelMode(probe, mode, () => ON, fits(probe)),
        probe,
        `${String(mode)} ${JSON.stringify(probe)}`,
      );
    }
  }
});

test("a build that does not show the mode feature keeps the probe answer", () => {
  for (const mode of ["Open", "EncryptedOnly"]) {
    for (const probe of PROBES) {
      assert.equal(
        prejoinForChannelMode(probe, mode, () => OFF, fits(probe)),
        probe,
        `${mode} ${JSON.stringify(probe)}`,
      );
    }
  }
});

test("an open group with someone in the call outside it shows no line", () => {
  for (const mode of ["Automatic", "EncryptedOnly", undefined]) {
    for (const flags of [ON, OFF]) {
      // Two devices in the group, three people in the call: one is not in it.
      assert.deepEqual(
        prejoinForChannelMode(OPEN_GROUP_2, mode, () => flags, 3),
        { mode: "plain" },
        String(mode),
      );
    }
  }
  // Exactly as many people as devices, or fewer: the lock passes through.
  assert.equal(
    prejoinForChannelMode(OPEN_GROUP_2, "Automatic", () => ON, 2),
    OPEN_GROUP_2,
  );
  assert.equal(
    prejoinForChannelMode(OPEN_GROUP_2, "Automatic", () => ON, 1),
    OPEN_GROUP_2,
  );
  // A group answer without a usable count claims nothing.
  for (const memberCount of [undefined, "2", Number.NaN, null]) {
    const probe = { mode: "e2ee-open", memberCount, full: false };
    assert.deepEqual(
      prejoinForChannelMode(probe, "Automatic", () => ON, 1),
      { mode: "plain" },
      String(memberCount),
    );
  }
});

test("'will be encrypted' with people already in the call shows no line", () => {
  for (const mode of ["Automatic", "EncryptedOnly", undefined]) {
    for (const flags of [ON, OFF]) {
      for (const participants of [1, 2, 200, Number.NaN, -1]) {
        assert.deepEqual(
          prejoinForChannelMode(
            { mode: "will-e2ee" },
            mode,
            () => flags,
            participants,
          ),
          { mode: "plain" },
          `${String(mode)} ${participants}`,
        );
      }
    }
  }
  // An empty call: the line passes through.
  const willE2ee: Probe = { mode: "will-e2ee" };
  assert.equal(
    prejoinForChannelMode(willE2ee, "Automatic", () => ON, 0),
    willE2ee,
  );
});

test("the roster changes nothing but an open group or 'will be encrypted'", () => {
  for (const probe of PROBES.filter(
    (p) => p?.mode !== "e2ee-open" && p?.mode !== "will-e2ee",
  )) {
    assert.equal(
      prejoinForChannelMode(probe, "Automatic", () => ON, 50),
      probe,
      JSON.stringify(probe),
    );
  }
});

test("🔴 no stored mode and no roster ever turns into a lock", () => {
  const locks = new Set(["e2ee-open", "will-e2ee"]);
  for (const mode of ["Open", "EncryptedOnly", "Automatic", undefined]) {
    for (const flags of [ON, MODE_ONLY, OFF]) {
      for (const probe of PROBES) {
        for (const participants of [0, 1, 2, 3, 200]) {
          const out = prejoinForChannelMode(
            probe,
            mode,
            () => flags,
            participants,
          );
          if (out && locks.has(out.mode)) {
            assert.equal(
              out,
              probe,
              "a lock only ever passes through unchanged",
            );
          }
        }
      }
    }
  }
});

test("the flags are read only for Open, or for self-plain on Encrypted only", () => {
  let reads = 0;
  const flags = () => {
    reads += 1;
    return ON;
  };
  for (const mode of ["Automatic", undefined]) {
    for (const probe of PROBES) prejoinForChannelMode(probe, mode, flags, 3);
  }
  for (const probe of PROBES.filter((p) => p?.mode !== "self-plain")) {
    prejoinForChannelMode(probe, "EncryptedOnly", flags, 3);
  }
  assert.equal(reads, 0);
  prejoinForChannelMode({ mode: "self-plain" }, "EncryptedOnly", flags, 1);
  assert.equal(reads, 1);
  prejoinForChannelMode(undefined, "Open", flags, 0);
  assert.equal(reads, 2);
});

// --- Source scan -------------------------------------------------------------
//
// The card's JSX cannot be imported here. This pins that it draws its line from
// the corrected answer, never from the raw probe.

const PREVIEW = readFileSync(
  new URL(
    "../../components/ui/components/features/voice/callCard/VoiceCallCardPreview.tsx",
    import.meta.url,
  ),
  "utf8",
);

function count(source: string, needle: string): number {
  return source.split(needle).length - 1;
}

test("the call card draws its line from prejoinForChannelMode, once", () => {
  assert.equal(
    count(
      PREVIEW,
      "  const badge = () =>\n" +
        "    prejoinForChannelMode(\n" +
        "      prejoin(),\n" +
        "      props.channel.voiceE2eeMode,\n" +
        "      voiceModeFlagsNow,\n" +
        "      props.channel.voiceParticipants.size,\n" +
        "    );\n",
    ),
    1,
  );
  assert.equal(count(PREVIEW, "prejoinForChannelMode("), 1);
  assert.equal(count(PREVIEW, "<Show when={badge()}>"), 1);
  assert.equal(count(PREVIEW, "<Show when={prejoin()}>"), 0);
  assert.equal(count(PREVIEW, "prejoin()"), 1);
});

test("the Open line is the quiet 'Not end-to-end encrypted', never green", () => {
  assert.equal(
    count(
      PREVIEW,
      '              <Match when={mode().mode === "open"}>\n' +
        "                <Trans>Not end-to-end encrypted</Trans>\n" +
        "              </Match>\n",
    ),
    1,
  );
  assert.equal(
    count(
      PREVIEW,
      '      open: { color: "var(--md-sys-color-on-surface-variant)" },\n',
    ),
    1,
  );
  assert.equal(
    count(
      PREVIEW,
      ': mode().mode === "self-plain" || mode().mode === "open"\n',
    ),
    1,
  );
  for (const banned of ["--brand-success", "presence-online"]) {
    assert.equal(PREVIEW.includes(banned), false, banned);
  }
});
