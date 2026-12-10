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
import { codeOf, countWired } from "./sourcePins.harness.ts";

const ENCRYPTED_CLAIM =
  "This call is end-to-end encrypted, so guests can't join it.";
const NEUTRAL =
  "Guests can't do that. Create your account to unlock everything.";

/** A backtick, for the template literals the pins spell out. */
const BT = "`";

const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8");

// Read through `codeOf` (sourcePins.harness.ts): comments and whitespace are
// gone, so a commented-out line never satisfies a pin.
const STATE = codeOf(read("./state.tsx"));
const ERRORS = codeOf(read("../i18n/errors.ts"));
const CATALOG = read("../i18n/catalogs/en/messages.po");

const ON = { mode: true, guests: true };
const OFF = { mode: false, guests: false };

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
  // A ternary on the guard: the claim is its true branch and the neutral text
  // its false branch, straight after the case label.
  assert.equal(
    countWired(
      STATE,
      `case "GuestCallEncrypted":
        return showsEncryptedOnlyLock(channel.voiceE2eeMode, voiceModeFlagsNow)
          ? t${BT}${ENCRYPTED_CLAIM}${BT}
          : t${BT}${NEUTRAL}${BT};`,
    ),
    1,
  );
});

test("the encryption sentence is written once in state.tsx", () => {
  assert.equal(STATE.split(ENCRYPTED_CLAIM).length - 1, 1);
});

test("the app-wide error text for GuestCallEncrypted claims nothing about encryption", () => {
  // errors.ts has no channel to check, so it never says the call is encrypted.
  assert.equal(ERRORS.includes(ENCRYPTED_CLAIM), false);
  assert.equal(
    countWired(
      ERRORS,
      `if (errType === "GuestNotAllowed" || errType === "GuestCallEncrypted")
        return t${BT}${NEUTRAL}${BT};`,
    ),
    1,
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
