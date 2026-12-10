// Unit spec for the join-refusal policy — run with Node's built-in runner:
//   node --test --conditions=browser components/rtc/joinRefusalPolicy.test.ts   (Node >=23.6 strips types)
// Focus: exactly the server answers a retry cannot change are terminal, a
// terminal answer keeps THAT channel inert until the channel changes or the
// hold runs out, and an attempt already in flight for a channel is not
// restarted by another press — while joins for other channels stay free.
import assert from "node:assert/strict";
import { test } from "node:test";

import { apiErrorType } from "../client/apiErrorType.ts";
import {
  type JoinRefusalLatch,
  type JoinRefusalReason,
  classifyJoinRefusal,
  JOIN_REFUSAL_HOLD_MS,
  joinBlockedReason,
  refusalHolds,
  refusalSuperseded,
} from "./joinRefusalPolicy.ts";

test("the join_call answers a retry cannot change are terminal", () => {
  // Owner opt-in (the 2026-09-06 storm), permissions, capacity, and the
  // request-shape answers the same request would get again.
  for (const type of [
    "NotAVoiceChannel",
    "MissingPermission",
    "CannotJoinCall",
    "IsBot",
    "FailedValidation",
    "UnknownNode",
  ]) {
    assert.equal(
      classifyJoinRefusal({ type, location: "voice_join.rs:82" }),
      type,
    );
  }
});

test("outages, transport failures and non-API rejections are not refusals", () => {
  // A server outage is not a verdict about the channel — a later press must
  // be allowed to find LiveKit back.
  assert.equal(classifyJoinRefusal({ type: "LiveKitUnavailable" }), undefined);
  assert.equal(classifyJoinRefusal({ type: "InternalError" }), undefined);
  // fetch failing, a LiveKit ConnectionError, or nothing thrown at all.
  assert.equal(
    classifyJoinRefusal(new TypeError("Failed to fetch")),
    undefined,
  );
  assert.equal(
    classifyJoinRefusal({ name: "ConnectionError", message: "timeout" }),
    undefined,
  );
  assert.equal(classifyJoinRefusal(undefined), undefined);
  assert.equal(classifyJoinRefusal(null), undefined);
  assert.equal(classifyJoinRefusal("NotAVoiceChannel"), undefined);
  // A type-shaped field that is not a string is not an API error body.
  assert.equal(classifyJoinRefusal({ type: 400 }), undefined);
});

const latch = (over: Partial<JoinRefusalLatch> = {}): JoinRefusalLatch => ({
  channelId: "group",
  reason: "NotAVoiceChannel",
  at: 1_000,
  channelVersion: 3,
  ...over,
});

test("a refusal holds for the same channel version inside the hold window", () => {
  assert.equal(refusalHolds(latch(), { now: 1_000, channelVersion: 3 }), true);
  assert.equal(
    refusalHolds(latch(), {
      now: 1_000 + JOIN_REFUSAL_HOLD_MS - 1,
      channelVersion: 3,
    }),
    true,
  );
});

test("the hold ends at exactly JOIN_REFUSAL_HOLD_MS", () => {
  // The store's release timer fires at this instant; the pure rule must agree
  // with it or the UI and connect() would disagree for one tick.
  assert.equal(
    refusalHolds(latch(), {
      now: 1_000 + JOIN_REFUSAL_HOLD_MS,
      channelVersion: 3,
    }),
    false,
  );
});

test("any later update to the channel releases the refusal at once", () => {
  // The owner turning calls on, a permission change, a seat freeing up: the
  // server's answer may now differ, so the latch must not outlive the event
  // even when the hold is still fresh.
  assert.equal(refusalHolds(latch(), { now: 1_001, channelVersion: 4 }), false);
});

test("nothing blocks a channel with no attempt and no latch", () => {
  assert.equal(
    joinBlockedReason({
      channelId: "group",
      now: 5_000,
      channelVersion: 0,
      inFlightChannelId: undefined,
      latch: undefined,
    }),
    undefined,
  );
});

test("an attempt already in flight for the channel blocks a second press", () => {
  assert.equal(
    joinBlockedReason({
      channelId: "group",
      now: 5_000,
      channelVersion: 0,
      inFlightChannelId: "group",
      latch: undefined,
    }),
    "in-flight",
  );
});

test("a join in flight for another channel does not block — switching is supersession", () => {
  assert.equal(
    joinBlockedReason({
      channelId: "group",
      now: 5_000,
      channelVersion: 0,
      inFlightChannelId: "other",
      latch: undefined,
    }),
    undefined,
  );
});

test("a holding refusal blocks the channel it was given for, and only that one", () => {
  assert.equal(
    joinBlockedReason({
      channelId: "group",
      now: 1_500,
      channelVersion: 3,
      inFlightChannelId: undefined,
      latch: latch(),
    }),
    "refused",
  );
  // A latch keyed to a different channel never leaks onto this one.
  assert.equal(
    joinBlockedReason({
      channelId: "dm",
      now: 1_500,
      channelVersion: 3,
      inFlightChannelId: undefined,
      latch: latch({ channelId: "group" }),
    }),
    undefined,
  );
});

test("a released refusal no longer blocks", () => {
  // Expired by time …
  assert.equal(
    joinBlockedReason({
      channelId: "group",
      now: 1_000 + JOIN_REFUSAL_HOLD_MS,
      channelVersion: 3,
      inFlightChannelId: undefined,
      latch: latch(),
    }),
    undefined,
  );
  // … or by the channel changing.
  assert.equal(
    joinBlockedReason({
      channelId: "group",
      now: 1_500,
      channelVersion: 4,
      inFlightChannelId: undefined,
      latch: latch(),
    }),
    undefined,
  );
});

test("in flight wins over refused when both would apply", () => {
  // Only reachable if a caller bypassed the latch; the affordance should then
  // read as "joining", not flip to the refusal text mid-attempt.
  assert.equal(
    joinBlockedReason({
      channelId: "group",
      now: 1_500,
      channelVersion: 3,
      inFlightChannelId: "group",
      latch: latch(),
    }),
    "in-flight",
  );
});

test("🔴 the device-not-registered refusal is named, and is still TERMINAL", () => {
  // An account switch on an enrolled desktop hits this, and the generic
  // `FailedValidation` copy ("The call couldn't be started right now") never
  // mentions encryption — so the user loses voice with no way to learn why.
  // Naming it changes NOTHING about what the client does: the join stays
  // refused, because delta builds that message with a catch-all `map_err` and
  // a database error says it too.
  assert.equal(
    classifyJoinRefusal({
      type: "FailedValidation",
      error: "joining device is not registered",
    }),
    "DeviceNotRegistered",
  );
  // Any other FailedValidation keeps the generic name.
  assert.equal(
    classifyJoinRefusal({
      type: "FailedValidation",
      error: "invalid bundle encoding",
    }),
    "FailedValidation",
  );
  // And it must still block a press-storm exactly as before.
  assert.equal(
    joinBlockedReason({
      channelId: "c",
      now: 1_000,
      channelVersion: 3,
      inFlightChannelId: undefined,
      latch: {
        channelId: "c",
        reason: "DeviceNotRegistered",
        at: 0,
        channelVersion: 3,
      },
    }),
    "refused",
  );
});

test("🔴 a corroborated device verdict supersedes its own refusal latch", () => {
  // The claim that proves the device is refused lands a beat after the join
  // that was refused for it, and the next attempt withholds the device id the
  // server rejected — so the server's answer WILL differ. Holding the user for
  // the rest of the 30 s punishes them for a race that a cold start into a
  // call loses every time (media-e2ee-reviewer round 3, finding 4).
  const latch = {
    channelId: "c",
    reason: "DeviceNotRegistered" as const,
    at: 0,
    channelVersion: 3,
  };
  assert.equal(refusalHolds(latch, { now: 1_000, channelVersion: 3 }), true);
  assert.equal(
    refusalHolds(latch, { now: 1_000, channelVersion: 3, superseded: true }),
    false,
  );
  assert.equal(
    joinBlockedReason({
      channelId: "c",
      now: 1_000,
      channelVersion: 3,
      inFlightChannelId: undefined,
      latch,
      superseded: true,
    }),
    undefined,
  );
});

test("a media-E2EE-off deployment refuses terminally instead of throwing at the caller", () => {
  // `require_media_e2ee_enabled` runs BEFORE the device check in
  // `voice_join.rs`, so any enrolled client that sends a device id on such a
  // deployment used to get an unhandled rejection and no dialog at all.
  assert.equal(
    classifyJoinRefusal({ type: "FeatureDisabled", feature: "media_e2ee" }),
    "MediaE2EEDisabled",
  );
  // 🔴 The discriminant, never the bare type: delta uses `FeatureDisabled`
  // right across the product (Android screen share, the /mls routes), and
  // classifying all of them would put unrelated refusals behind copy that
  // names encryption — and would newly latch channels for 30 s on them.
  assert.equal(
    classifyJoinRefusal({ type: "FeatureDisabled", feature: "screen_share" }),
    undefined,
  );
  assert.equal(classifyJoinRefusal({ type: "FeatureDisabled" }), undefined);
});

test("🔴 supersession covers the latch the verdict PRECEDED, and no other", () => {
  // Unscoped, "the verdict is up" is also true of the next refusal and the one
  // after — so a server that raises the verdict and then keeps answering
  // `FailedValidation` re-arms the affordance on every press, which is the
  // press-storm the latch exists to stop (media-e2ee-reviewer round 4).
  const at = (t: number) => ({
    channelId: "c",
    reason: "DeviceNotRegistered" as const,
    at: t,
    channelVersion: 3,
  });
  assert.equal(refusalSuperseded(at(100), 200), true); // verdict landed after
  assert.equal(refusalSuperseded(at(300), 200), false); // refused since
  assert.equal(refusalSuperseded(at(200), 200), false); // same instant holds
  assert.equal(refusalSuperseded(at(100), undefined), false); // no verdict
  assert.equal(refusalSuperseded(undefined, 200), false);
  // Only this reason: every other refusal is the server's own verdict about
  // the channel, which nothing the client corroborated can overtake.
  assert.equal(
    refusalSuperseded({ ...at(100), reason: "CannotJoinCall" }, 200),
    false,
  );
});

// The response text of a refused join, which is what `Channel.joinCall`
// rejects with: stoat-api throws the body of a failed request as a string.
const asText = (body: object): string => JSON.stringify(body);

// Every reason the module can name, with a body that earns it. The type
// makes a reason added to the union need a row here.
const REFUSAL_BODIES: Record<
  JoinRefusalReason,
  { type: string; feature?: string; error?: string }
> = {
  NotAVoiceChannel: { type: "NotAVoiceChannel" },
  MissingPermission: { type: "MissingPermission" },
  CannotJoinCall: { type: "CannotJoinCall" },
  IsBot: { type: "IsBot" },
  FailedValidation: { type: "FailedValidation" },
  UnknownNode: { type: "UnknownNode" },
  MediaE2EEDisabled: { type: "FeatureDisabled", feature: "media_e2ee" },
  DeviceNotRegistered: {
    type: "FailedValidation",
    error: "joining device is not registered",
  },
  VoiceModeAppTooOld: {
    type: "FailedValidation",
    error: "voice channel requires a newer app",
  },
  VoiceModeNeedsDevice: {
    type: "FailedValidation",
    error: "voice channel requires an encryption device",
  },
  GuestCallEncrypted: { type: "GuestCallEncrypted" },
  GuestNotAllowed: { type: "GuestNotAllowed" },
  GuestsDisabled: { type: "GuestsDisabled" },
};

test("the two Encrypted only refusals are named by their exact text", () => {
  assert.equal(
    classifyJoinRefusal(REFUSAL_BODIES.VoiceModeAppTooOld),
    "VoiceModeAppTooOld",
  );
  assert.equal(
    classifyJoinRefusal(REFUSAL_BODIES.VoiceModeNeedsDevice),
    "VoiceModeNeedsDevice",
  );
  // Anything near them stays the plain terminal `FailedValidation`.
  for (const error of [
    "Voice channel requires a newer app",
    "voice channel requires a newer app ",
    "voice channel requires an encryption device.",
    "voice channel requires",
    "",
  ])
    assert.equal(
      classifyJoinRefusal({ type: "FailedValidation", error }),
      "FailedValidation",
      error,
    );
  // The text under another type is not one of them.
  assert.equal(
    classifyJoinRefusal({
      type: "InvalidOperation",
      error: "voice channel requires a newer app",
    }),
    undefined,
  );
});

// The deliberate exception (G0b level 2, 2026-12-08): the two Encrypted only
// refusals ARE read from the response text, because that is the only shape
// a refused join reaches the app in, and without it a web user or guest
// pressing Join on such a channel would be told nothing.
// The two guest refusals joined them on 2026-12-09, for the same reason: a
// guest pressing Join heard the leave sound and was told nothing.
// GuestsDisabled joined on 2026-12-10: the guest guard answers it to the call
// join while guest access is off, and the guest was told nothing either.
const READ_FROM_TEXT = new Set([
  "VoiceModeAppTooOld",
  "VoiceModeNeedsDevice",
  "GuestCallEncrypted",
  "GuestNotAllowed",
  "GuestsDisabled",
]);

test("response text is not read, except for the two Encrypted only refusals", () => {
  // This pins what the classifier does today. Reading the text would turn on
  // the refusal dialog and the hold for every refused join the server really
  // sends, so it has to arrive as a deliberate change to this test and never
  // as a side effect of another edit.
  let checked = 0;
  for (const [reason, body] of Object.entries(REFUSAL_BODIES)) {
    for (const full of [body, { ...body, location: "voice_join.rs:82" }]) {
      const text = asText(full);
      // The text is a body `apiErrorType` reads, so the undefined below is
      // this function not reading text and not a malformed sample.
      assert.equal(apiErrorType(text), body.type, text);
      assert.equal(
        classifyJoinRefusal(text),
        READ_FROM_TEXT.has(reason) ? reason : undefined,
        text,
      );
      // The same body as an object is classified.
      assert.equal(classifyJoinRefusal(full), reason, text);
      assert.equal(classifyJoinRefusal(JSON.parse(text)), reason, text);
      checked++;
    }
  }
  // Thirteen reasons, each with and without a location.
  assert.equal(checked, 26);
});

test("a guest's refused join is named, from the text or the object", () => {
  // The exact text delta sends a guest on a channel that does not take
  // guests (the 2026-12-09 report, captured live).
  assert.equal(
    classifyJoinRefusal('{"type":"GuestCallEncrypted"}'),
    "GuestCallEncrypted",
  );
  assert.equal(
    classifyJoinRefusal({ type: "GuestNotAllowed" }),
    "GuestNotAllowed",
  );
  // The guard's answer while guest access is off (guest_guard.rs, 403).
  assert.equal(
    classifyJoinRefusal('{"type":"GuestsDisabled"}'),
    "GuestsDisabled",
  );
  // Only those three guest types: the other guest errors are not join_call
  // answers, and a near miss is no refusal.
  for (const text of [
    '{"type":"GuestLimitReached"}',
    '{"type":"guestsdisabled"}',
    '{"type":"guestcallencrypted"}',
    '{"type":"GuestCallEncrypted "}',
    "GuestCallEncrypted",
    "",
  ])
    assert.equal(classifyJoinRefusal(text), undefined, text);
  // Control: the other terminal types are still not read from text.
  assert.equal(classifyJoinRefusal('{"type":"MissingPermission"}'), undefined);
});

test("an Answer that finds the ring over is not a terminal refusal", () => {
  // The server gives `CallEnded` to a join sent as an Answer that found
  // nobody else in the call. The next press is "Call back", which must not
  // find the channel held.
  assert.equal(classifyJoinRefusal({ type: "CallEnded" }), undefined);
  assert.equal(
    classifyJoinRefusal({ type: "CallEnded", location: "voice_join.rs:82" }),
    undefined,
  );
  // The fields the two named refusals are read from do not turn it into one.
  assert.equal(
    classifyJoinRefusal({ type: "CallEnded", feature: "media_e2ee" }),
    undefined,
  );
  assert.equal(
    classifyJoinRefusal({
      type: "CallEnded",
      error: "joining device is not registered",
    }),
    undefined,
  );
  // The reason a latch carries is typed, and the type has no member for this
  // answer. The type checker reads the directive below: if "CallEnded" were
  // added to the union the line would compile, and an unused directive is an
  // error. Node does not check it when it runs this file.
  // @ts-expect-error -- "CallEnded" is not a JoinRefusalReason
  const reason: JoinRefusalReason = "CallEnded";
  void reason;
});

test("the ring being over is not a terminal refusal as response text either", () => {
  for (const text of [
    '{"type":"CallEnded"}',
    asText({ type: "CallEnded", location: "voice_join.rs:82" }),
  ]) {
    // The text is a body `apiErrorType` reads as the ring being over.
    assert.equal(apiErrorType(text), "CallEnded", text);
    assert.equal(classifyJoinRefusal(text), undefined, text);
  }
});
