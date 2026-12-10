/**
 * An Open call never waits for encryption. Found by the real-app voice-mode
 * matrix on 2026-12-10 (Windows, `win-open-20261210T181725Z`): an app whose
 * encryption the server no longer accepted (`owned_elsewhere`) joined an Open
 * channel, held its publish gate loud, sent silence, kept camera and screen
 * unpublished and showed the red "This device's encryption isn't registered
 * to your account" banner, in a call the server never encrypts.
 *
 * node --conditions=browser --test components/rtc/openCallSetupHold.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { showsOpenCallLabel } from "../../src/lib/voiceChannelMode.ts";
import { type ChipInputs, callBanner, chipState } from "./mlsCallModePolicy.ts";
import { sessionSetupDecision } from "./mlsSessionSetupPolicy.ts";
import {
  bodiesAfter,
  closerOf,
  codeOf,
  countWired,
} from "./sourcePins.harness.ts";
import {
  deviceSetupMattersInCall,
  openCallMayReleaseSetupHold,
  openCallProbeReleases,
} from "./voiceCallModePolicy.ts";

const MODES = ["Open", "Automatic", "EncryptedOnly", undefined, null, "open"];
const NOT_BOOLEANS = [undefined, null, 0, 1, "true", "false"];

test("a device's setup has no say in an Open call, and keeps it everywhere else", () => {
  for (const mode of MODES) {
    assert.equal(deviceSetupMattersInCall(mode), mode !== "Open", String(mode));
  }
});

test("only an Open server-channel call with a hold_loud setup and nothing latched may release", () => {
  const setups = [
    { action: "hold_loud", reason: "x" },
    { action: "session" },
    { action: "plain" },
  ];
  for (const mode of MODES) {
    for (const serverChannel of [true, false]) {
      for (const setup of setups) {
        for (const latched of [false, true]) {
          assert.equal(
            openCallMayReleaseSetupHold({
              mode,
              serverChannel,
              setup,
              latched,
            }),
            mode === "Open" &&
              serverChannel &&
              setup.action === "hold_loud" &&
              !latched,
            `${String(mode)} server=${serverChannel} ${setup.action} latched=${latched}`,
          );
        }
      }
    }
  }
  // Anything but an explicit boolean is the strict side.
  for (const value of NOT_BOOLEANS) {
    const odd = value as unknown as boolean;
    const base = {
      mode: "Open",
      serverChannel: true,
      setup: { action: "hold_loud" },
      latched: false,
    };
    assert.equal(
      openCallMayReleaseSetupHold({ ...base, latched: odd }),
      false,
      `latched=${String(value)}`,
    );
    assert.equal(
      openCallMayReleaseSetupHold({ ...base, serverChannel: odd }),
      false,
      `serverChannel=${String(value)}`,
    );
  }
});

test("the release then needs the probe's 'no group' and still nothing latched", () => {
  assert.equal(
    openCallProbeReleases({ groupAbsent: true, latched: false }),
    true,
  );
  assert.equal(
    openCallProbeReleases({ groupAbsent: false, latched: false }),
    false,
  );
  assert.equal(
    openCallProbeReleases({ groupAbsent: true, latched: true }),
    false,
  );
  for (const value of NOT_BOOLEANS) {
    const odd = value as unknown as boolean;
    assert.equal(
      openCallProbeReleases({ groupAbsent: odd, latched: false }),
      false,
      `groupAbsent=${String(value)}`,
    );
    assert.equal(
      openCallProbeReleases({ groupAbsent: true, latched: odd }),
      false,
      `latched=${String(value)}`,
    );
  }
});

test("the refused device is a hold_loud, which may release in an Open server channel only", () => {
  const setup = sessionSetupDecision({
    e2eeCapable: true,
    bridge: true,
    keyProvider: true,
    userId: true,
    deviceId: false,
    identityOk: false,
    keysListenerBound: true,
    deviceOwnedElsewhere: true,
  });
  assert.equal(setup.action, "hold_loud");
  const may = (mode: unknown, serverChannel: boolean) =>
    openCallMayReleaseSetupHold({
      mode,
      serverChannel,
      setup,
      latched: false,
    });
  assert.equal(may("Open", true), true);
  assert.equal(may("Open", false), false);
  for (const mode of ["Automatic", "EncryptedOnly", undefined]) {
    assert.equal(may(mode, true), false, String(mode));
  }
});

// The released call as the UI reads it: no session, no latch, not capable, a
// peer that could encrypt in the call, and the device-setup term switched off
// by the mode.
const released = (over: Partial<ChipInputs> = {}): ChipInputs => ({
  hasSession: false,
  sessionState: undefined,
  mode: undefined,
  e2eeEnabled: false,
  hasLocalKey: false,
  resecuring: false,
  latch: undefined,
  publishingIdentities: [],
  observedEncrypted: new Map(),
  localPublicationsEncrypted: false,
  rosterVerified: [],
  channelHasOpenGroup: false,
  deviceNeedsSetup: deviceSetupMattersInCall("Open"),
  peerCouldEncrypt: true,
  decodeWitness: { available: true, dropping: [], live: [] },
  pausedByServer: false,
  presentIdentities: ["self", "peer:d1"],
  ...over,
});

test("the released Open call shows no chip, no banner, and the quiet label", () => {
  const chip = chipState(released());
  assert.equal(chip, "none");
  const banner = callBanner({
    chip,
    mode: undefined,
    latchedError: false,
    readiness: "owned_elsewhere",
    hasSession: false,
    pauseDisproved: false,
    pauseDisproofConfirmed: false,
  });
  assert.equal(banner.kind, "none");
  assert.equal(banner.pause, "none");
  assert.equal(
    showsOpenCallLabel({
      mode: "Open",
      callState: "CONNECTED",
      sessionState: () => undefined,
      capable: () => false,
      chip: () => chip,
    }),
    true,
  );
  // The control: with the device-setup term on (any mode but Open) the same
  // call is red, which is what the Open call used to show.
  assert.equal(
    chipState(released({ deviceNeedsSetup: true })),
    "not_encrypted",
  );
  // And a leftover open group is red whatever the mode says. That is why the
  // release waits for the probe's 404: it never releases into that call.
  assert.equal(
    chipState(released({ channelHasOpenGroup: true })),
    "not_encrypted",
  );
});

// --- Source scan -------------------------------------------------------------
//
// `connect()` and the chip sources live in state.tsx, which cannot be imported
// here. These pin that they use the rules above, in the right place. Read
// through `codeOf` (sourcePins.harness.ts): comments and whitespace are gone,
// so a commented-out line never satisfies a pin.

const CODE = codeOf(
  readFileSync(new URL("./state.tsx", import.meta.url), "utf8"),
);

test("the chip's device-setup term asks the call's own mode first", () => {
  assert.equal(
    countWired(
      CODE,
      `deviceNeedsSetup: () =>
        deviceSetupMattersInCall(this.callVoiceMode()) &&
        encryptionSetupAvailable(this.callEncryptionReadiness()),`,
    ),
    1,
  );
});

test("the probe's 'no group' is a 404 and nothing else, and defaults to false", () => {
  for (const pin of [
    "let openGroupAbsent: Promise<boolean> = Promise.resolve(false);",
    "probeStatus = response.status;",
    `openGroupAbsent = probed.then(
      (verdict) => verdict === "none" && probeStatus === 404,
      () => false,
    );`,
  ]) {
    assert.equal(countWired(CODE, pin), 1, pin);
  }
});

const ARM_HEAD = `} else if (
  !IOS_WEBKIT &&
  e2eeCapable &&
  openCallMayReleaseSetupHold({
    mode: voiceMode.mode,
    serverChannel: !!channel.serverId,
    setup,
    latched: this.callEncryptionLatch() !== undefined,
  })
) {`;

test("connect() releases an Open call's setup hold only on the probe's answer, before the hold arm", () => {
  const head = codeOf(ARM_HEAD);
  const at = CODE.indexOf(head);
  assert.ok(at >= 0, "the release arm, guarded by !IOS_WEBKIT and e2eeCapable");
  assert.equal(CODE.split(head).length - 1, 1);
  // It is the arm directly before the capable hold arm.
  const close = closerOf(CODE, at + head.length - 1);
  assert.ok(CODE.startsWith(codeOf("else if (e2eeCapable) {"), close + 1));

  const [arm] = bodiesAfter(CODE, ARM_HEAD);
  const inner = bodiesAfter(
    arm,
    "void openGroupAbsent.then((groupAbsent) => {",
  );
  assert.equal(inner.length, 1, "the arm waits for the probe, once");
  assert.ok(
    inner[0].startsWith(
      codeOf("if (gen !== this.#connectGen || this.room() !== room) return;"),
    ),
    "a stale call does nothing",
  );
  const release = bodiesAfter(
    inner[0],
    `if (
      openCallProbeReleases({
        groupAbsent,
        latched: this.callEncryptionLatch() !== undefined,
      })
    ) {`,
  );
  assert.equal(release.length, 1);
  assert.equal(
    countWired(
      release[0],
      `this.#setCallE2EECapable(false);
      void this.#resumeGate(room, "negotiating");
      return;`,
    ),
    1,
  );
  assert.equal(release[0].includes("#setCallEncryptionLatch"), false);
  // Any other answer: the same loud hold as the arm below.
  assert.equal(
    countWired(
      inner[0],
      `this.#setCallEncryptionLatch(
        (prev) => prev ?? { error: new Error(reason) },
      );
      void this.#applyPublishGate(room);`,
    ),
    1,
  );
  // One release site, one probe check.
  assert.equal(CODE.split("openCallMayReleaseSetupHold(").length - 1, 1);
  assert.equal(CODE.split("openCallProbeReleases(").length - 1, 1);
});
