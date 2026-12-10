/**
 * Join-refusal policy for `Voice.connect()` (a sibling of `outgoingRingPolicy`
 * — PURE so it is unit-testable in isolation).
 *
 * WHY THIS EXISTS. 2026-09-06, Windows shell 0.57.0: a fresh group DM whose
 * owner had not turned calling on answered every
 * `POST /channels/<id>/join_call` with 400 `NotAVoiceChannel`. The join path
 * had no notion of a refusal that a retry cannot change — the rejection
 * reached the caller as an unhandled promise (no dialog), the header call
 * buttons vanished for the ~200 ms the attempt lived (CONNECTING hides them
 * behind the call card) and came straight back, so every press looked like
 * nothing had happened, and the console filled with dozens of identical
 * attempts, one per press. No code path re-drives a failed join (every
 * caller is a user action); the amplifier was the silent failure plus an
 * affordance that re-rendered as if untouched. The first attempt also tore
 * down the call the user was already in, because `connect()` leaves the
 * current call before it asks the server anything.
 *
 * This module is the decision shared by every join affordance and by
 * `connect()` itself:
 *
 *  - `classifyJoinRefusal` — which `join_call` answers are TERMINAL: the
 *    server's verdict for this user + channel is fixed until the channel's
 *    configuration or roster changes (owner opt-in, permissions, capacity).
 *    Everything else (network, the SFU token expiring, LiveKit unreachable)
 *    is left alone: a fresh press is the retry, as before.
 *  - `joinBlockedReason` — whether a new attempt for a channel should even
 *    start: not while one is already in flight for it, and not while a
 *    terminal refusal for it still holds.
 *  - `refusalHolds` — a latch releases on any update to the channel (the
 *    version bumps on `channelUpdate` / `voiceChannelLeave`, the events that
 *    can change the server's answer) or after `JOIN_REFUSAL_HOLD_MS`, the
 *    safety net for a missed event — a stale latch must never brick calling
 *    for a channel.
 */

import { apiErrorType } from "../client/apiErrorType.ts";

import { isDeviceNotRegisteredRefusal } from "./e2eeDeviceReadiness.ts";
import { voiceModeJoinRefusal } from "./voiceCallModePolicy.ts";

/**
 * `join_call` error types (delta `routes/channels/voice_join.rs`) whose answer
 * a retry cannot change. NOT here on purpose: `LiveKitUnavailable` (a server
 * outage, not a verdict about this channel) and everything the route does not
 * produce itself — session/device errors, the SFU's own connect failures.
 *
 * `CallEnded` is left out on purpose too. The server gives it only to a join
 * sent as an Answer that finds nobody else in the call, which means the ring
 * is over. That says nothing about the next call in the channel: the user's
 * next action is "Call back", an ordinary join the server lets through, and a
 * latch would hold that button inert for up to `JOIN_REFUSAL_HOLD_MS`. It
 * must never be added to this union or to the set below, so it is not a
 * refusal as an object body or as response text.
 */
export type JoinRefusalReason =
  | "NotAVoiceChannel"
  | "MissingPermission"
  | "CannotJoinCall"
  | "IsBot"
  | "FailedValidation"
  | "UnknownNode"
  /**
   * SYNTHETIC, like the one above: `require_media_e2ee_enabled` refused the
   * device-qualified join because the deployment has media E2EE off.
   * Previously not classified at all, so an enrolled client on such a
   * deployment got an unhandled rejection and no dialog.
   *
   * Matched on the `feature` discriminant, never the bare type: delta uses
   * `FeatureDisabled` right across the product, and classifying all of them
   * would put unrelated refusals behind copy that names encryption.
   */
  | "MediaE2EEDisabled"
  /**
   * SYNTHETIC, not a server type: the `FailedValidation` whose message is
   * delta's `joining device is not registered`. Split out only so the user
   * gets told what actually happened — an account switch on an enrolled
   * desktop otherwise loses voice entirely behind "The call couldn't be
   * started right now", which never mentions encryption. It is deliberately
   * NOT used to change what the client DOES: the route builds that message
   * with a catch-all `map_err` over `fetch_e2ee_identity`, so a database blip
   * says the same thing, and no client behaviour may turn on it.
   */
  | "DeviceNotRegistered"
  /**
   * SYNTHETIC, two more `FailedValidation` texts: an Encrypted only voice
   * channel refused the join because this build is too old for it, or
   * because the app has no encryption device (`voiceCallModePolicy.ts`).
   * Split out so the user is told which. Nothing may depend on which of the
   * two arrives when both apply.
   */
  | "VoiceModeAppTooOld"
  | "VoiceModeNeedsDevice"
  /**
   * A guest refused a call: `GuestCallEncrypted` (the channel is not Open
   * with guests allowed, which is every channel until an owner sets one) and
   * `GuestNotAllowed` (the guest is being removed or upgraded). Read from the
   * response text as well, like the two above: that is the shape a refused
   * join reaches the app in, and without it a guest pressing Join heard the
   * leave sound and was told nothing (owner report, 2026-12-09).
   * `GuestsDisabled` (guest access is switched off on the server) joined them
   * on 2026-12-10: the session guard answers it to every guest request while
   * the switch is off, the call join included, and a guest was told nothing.
   */
  | "GuestCallEncrypted"
  | "GuestNotAllowed"
  | "GuestsDisabled";

/** The guest refusals, read from an object body or the response text. */
const GUEST_JOIN_REFUSALS: ReadonlySet<string> = new Set<JoinRefusalReason>([
  "GuestCallEncrypted",
  "GuestNotAllowed",
  "GuestsDisabled",
]);

const TERMINAL_JOIN_REFUSALS: ReadonlySet<string> = new Set<JoinRefusalReason>([
  "NotAVoiceChannel",
  "MissingPermission",
  "CannotJoinCall",
  "IsBot",
  "FailedValidation",
  "UnknownNode",
]);

/**
 * Classify a rejection from `Channel.joinCall` that is an API error body
 * object (`{ type, ... }`). Anything else, such as a network `TypeError`, a
 * LiveKit error or nothing at all, is not a refusal.
 *
 * A refused join arrives from stoat.js as the response text, a string such
 * as `{"type":"NotAVoiceChannel"}`. This function does not read that shape,
 * except for the two Encrypted only texts and the three guest refusals: any
 * other string answers `undefined`, whatever it holds. A reader that must
 * understand the text uses `apiErrorType` from
 * `components/client/apiErrorType.ts`.
 */
export function classifyJoinRefusal(
  error: unknown,
): JoinRefusalReason | undefined {
  // Same terminal verdict, a name the user can be told something about.
  if (isDeviceNotRegisteredRefusal(error)) return "DeviceNotRegistered";
  const voiceMode = voiceModeJoinRefusal(error);
  if (voiceMode !== undefined) return voiceMode;
  const guest = apiErrorType(error);
  if (guest !== undefined && GUEST_JOIN_REFUSALS.has(guest)) {
    return guest as JoinRefusalReason;
  }
  const body = error as
    | { type?: unknown; feature?: unknown }
    | null
    | undefined;
  if (body?.type === "FeatureDisabled" && body.feature === "media_e2ee") {
    return "MediaE2EEDisabled";
  }
  const type = (error as { type?: unknown } | null | undefined)?.type;
  return typeof type === "string" && TERMINAL_JOIN_REFUSALS.has(type)
    ? (type as JoinRefusalReason)
    : undefined;
}

/**
 * Whether a corroborated device verdict has overtaken this latch.
 *
 * The claim that proves the device is refused lands a beat after the join that
 * was refused for it, and the next attempt withholds the very device id the
 * server rejected — so the server's answer WILL differ, and holding the user
 * for the rest of the hold punishes them for a race a cold start into a call
 * loses every time.
 *
 * 🔴 Only a latch the verdict PRECEDED. "The verdict is up" is also true of
 * the next refusal and the one after, so an unscoped release re-arms the
 * affordance on every press — the press-storm the latch exists to stop, back
 * under server control for one reason code, since a server can raise the
 * verdict and then keep answering `FailedValidation`. Nothing here trusts the
 * refusal itself: `verdictAt` is state the CLIENT corroborated.
 */
export function refusalSuperseded(
  latch: JoinRefusalLatch | undefined,
  verdictAt: number | undefined,
): boolean {
  if (latch?.reason !== "DeviceNotRegistered") return false;
  return verdictAt !== undefined && latch.at < verdictAt;
}

/**
 * How long a terminal refusal keeps a channel's join affordances inert when
 * no channel event releases it first. Long enough that no storm is possible,
 * short enough that a missed `channelUpdate` costs the user one wait.
 */
export const JOIN_REFUSAL_HOLD_MS = 30_000;

/** A terminal refusal the server gave for one channel. */
export interface JoinRefusalLatch {
  channelId: string;
  reason: JoinRefusalReason;
  /** `Date.now()` when the server answered. */
  at: number;
  /**
   * The channel's update version when it answered — any later update to the
   * channel (config, roster) releases the latch, see `refusalHolds`.
   */
  channelVersion: number;
}

/**
 * Whether a latch still applies: same channel version and inside the hold.
 * `now - at >= JOIN_REFUSAL_HOLD_MS` releases, so a hold of exactly the
 * constant is over (the store's release timer fires at that instant).
 */
export function refusalHolds(
  latch: JoinRefusalLatch,
  current: { now: number; channelVersion: number; superseded?: boolean },
): boolean {
  // Something the CLIENT learned since has made the server's answer stale —
  // today only the corroborated device verdict landing after a
  // `DeviceNotRegistered` refusal, which is exactly the state that makes the
  // next attempt succeed (it withholds the device id the server rejected).
  // Without this the user waits out the full hold for an answer we already
  // know has changed, and a cold start straight into a call — a push
  // notification's Answer button — loses its first 30 s every time.
  if (current.superseded) return false;
  if (current.channelVersion !== latch.channelVersion) return false;
  return current.now - latch.at < JOIN_REFUSAL_HOLD_MS;
}

/**
 * Why a new join attempt for a channel must not start right now.
 *  - "in-flight": a `connect()` for THIS channel has started and not settled.
 *    A second press must not restart it (the restart is what made every
 *    press look like a retry). A join in flight for ANOTHER channel does not
 *    block: switching channels mid-join is supersession by design.
 *  - "refused": the server's last answer for this channel was terminal and
 *    still holds.
 */
export type JoinBlockedReason = "in-flight" | "refused";

export function joinBlockedReason(input: {
  channelId: string;
  now: number;
  channelVersion: number;
  /** Channel id of a `connect()` that has started and not settled, if any. */
  inFlightChannelId: string | undefined;
  /** The latch recorded for THIS channel, if any. */
  latch: JoinRefusalLatch | undefined;
  /** The client has since learned the answer would differ — see `refusalHolds`. */
  superseded?: boolean;
}): JoinBlockedReason | undefined {
  if (input.inFlightChannelId === input.channelId) return "in-flight";
  if (
    input.latch &&
    input.latch.channelId === input.channelId &&
    refusalHolds(input.latch, input)
  )
    return "refused";
  return undefined;
}
