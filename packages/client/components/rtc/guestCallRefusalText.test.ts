/**
 * What a guest is told when the server refuses their call with
 * `GuestCallEncrypted`. The server sends that for every channel that is not
 * Open with guests allowed, Automatic ones included. The real-app voice-mode
 * matrix (2026-12-10) saw a guest on an Automatic channel told "This call is
 * end-to-end encrypted, so guests can't join it." with no encrypted call
 * anywhere. The text may name encryption only where the channel's stored
 * mode backs it: Encrypted only, on a server that shows modes.
 *
 * node --conditions=browser --test components/rtc/guestCallRefusalText.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { showsEncryptedOnlyLock } from "../../src/lib/voiceChannelMode.ts";

const ENCRYPTED_CLAIM =
  "This call is end-to-end encrypted, so guests can't join it.";
const NEUTRAL =
  "Guests can't do that. Create your account to unlock everything.";

const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");

const STATE = read("./state.tsx");
const ERRORS = read("../i18n/errors.ts");
const CATALOG = read("../i18n/catalogs/en/messages.po");

const ON = { mode: true, guests: true };
const OFF = { mode: false, guests: false };

/** The `case "GuestCallEncrypted":` arm of `#joinRefusalText`, up to the next case. */
function guestCallEncryptedArm(): string {
  const start = STATE.indexOf('case "GuestCallEncrypted":');
  assert.ok(start >= 0, "state.tsx has a GuestCallEncrypted arm");
  const end = STATE.indexOf("case ", start + 10);
  assert.ok(end > start, "the arm is followed by another case");
  return STATE.slice(start, end);
}

test("the lock test names encryption for Encrypted only on a server that shows modes, and nowhere else", () => {
  assert.equal(
    showsEncryptedOnlyLock("EncryptedOnly", () => ON),
    true,
  );
  for (const mode of ["Automatic", "Open", undefined, null, "encryptedonly"]) {
    assert.equal(
      showsEncryptedOnlyLock(mode, () => ON),
      false,
      String(mode),
    );
  }
  assert.equal(
    showsEncryptedOnlyLock("EncryptedOnly", () => OFF),
    false,
  );
});

test("the call card's refusal claims encryption only behind the channel's Encrypted only lock", () => {
  const arm = guestCallEncryptedArm();
  const guard = arm.indexOf(
    "showsEncryptedOnlyLock(channel.voiceE2eeMode, voiceModeFlagsNow)",
  );
  const claim = arm.indexOf(ENCRYPTED_CLAIM);
  const neutral = arm.indexOf(NEUTRAL);
  assert.ok(guard >= 0, "the arm asks the channel's stored mode");
  assert.ok(claim > guard, "the encryption sentence comes after the guard");
  assert.ok(neutral > claim, "every other channel gets the neutral sentence");
  // A ternary on the guard, not a statement before it: the claim is its
  // true branch and the neutral text its false branch.
  assert.match(
    arm,
    /return showsEncryptedOnlyLock\(channel\.voiceE2eeMode, voiceModeFlagsNow\)\s*\?\s*t`This call is end-to-end encrypted, so guests can't join it\.`\s*:\s*t`Guests can't do that\. Create your account to unlock everything\.`;/,
  );
});

test("the encryption sentence is written once in state.tsx, inside that arm", () => {
  assert.equal(STATE.split(ENCRYPTED_CLAIM).length - 1, 1);
  assert.ok(guestCallEncryptedArm().includes(ENCRYPTED_CLAIM));
});

test("the app-wide error text for GuestCallEncrypted claims nothing about encryption", () => {
  // errors.ts has no channel to check, so it never says the call is encrypted.
  assert.equal(ERRORS.includes(ENCRYPTED_CLAIM), false);
  assert.match(
    ERRORS,
    /if \(errType === "GuestNotAllowed" \|\| errType === "GuestCallEncrypted"\)\s*return t`Guests can't do that\. Create your account to unlock everything\.`;/,
  );
  // No other arm for it that could come first.
  assert.equal(ERRORS.split('"GuestCallEncrypted"').length - 1, 1);
});

test("both sentences are existing catalog entries, so neither renders as a hash", () => {
  for (const text of [ENCRYPTED_CLAIM, NEUTRAL]) {
    assert.ok(
      CATALOG.includes(`msgid "${text}"`),
      `en catalog has msgid ${text}`,
    );
  }
});
