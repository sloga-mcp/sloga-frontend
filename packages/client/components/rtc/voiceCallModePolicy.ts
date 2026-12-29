/**
 * The encryption mode of ONE call, as the server answered it for this
 * connection, and what that mode forbids. Pure and import-free so
 * `node --test` can load it.
 *
 * A server voice channel is Automatic, Open or Encrypted only
 * (`src/lib/voiceChannelMode.ts` is the settings side). Inside a call the
 * only trustworthy source for that is the `join_call` answer of the
 * connection the app is on: the channel object the app holds can be out of
 * date, and a wrong value here either leaves a way to send unencrypted
 * media into a call the server admitted as encrypted only, or takes the way
 * out of a call that never needed one.
 *
 * 🔴 Every unclear case resolves to the strict side. Encrypted only costs
 * the user the "stay unencrypted" choices and nothing else; they can always
 * leave. Automatic or Open by mistake costs the channel its promise.
 */

export type CallVoiceMode = "Automatic" | "Open" | "EncryptedOnly";

/**
 * Where a connection's mode came from.
 *
 * - `reply`: this connection's own `join_call` answer.
 * - `carried`: a member move handed the app a ready-made token. The server
 *   only does that between channels of one mode, so the mode is the one of
 *   the call the app was moved from.
 * - `fallback`: a ready-made token and no known mode to carry. Strict, and
 *   not a statement about the channel.
 * - `pinned`: this device holds the channel's server as Protected. Calls
 *   there are always Encrypted only, so nothing else was looked at.
 */
export type CallVoiceModeSource = "reply" | "carried" | "fallback" | "pinned";

export type ResolvedCallVoiceMode = {
  mode: CallVoiceMode;
  source: CallVoiceModeSource;
};

/**
 * The mode a `join_call` answer names.
 *
 * `e2ee_mode` absent (or `undefined`) is Automatic: the server leaves the
 * key out for it, and for every DM and group. `"Open"` and
 * `"EncryptedOnly"` are themselves. Anything else that is present (a string
 * this build does not know, `null`, a number) is treated as Encrypted only:
 * an answer the app cannot read is never a reason to allow unencrypted
 * media.
 */
export function callVoiceModeFromJoinReply(reply: unknown): CallVoiceMode {
  if (typeof reply !== "object" || reply === null) return "EncryptedOnly";
  if (!("e2ee_mode" in reply)) return "Automatic";
  const value = (reply as { e2ee_mode?: unknown }).e2ee_mode;
  if (value === undefined) return "Automatic";
  if (value === "Open") return "Open";
  return "EncryptedOnly";
}

/** A carried value counts only when it is exactly one of the three modes. */
function knownMode(value: unknown): CallVoiceMode | undefined {
  return value === "Automatic" || value === "Open" || value === "EncryptedOnly"
    ? value
    : undefined;
}

/**
 * The mode of the connection being set up.
 *
 * 🔴 `joined` is whether THIS attempt called `join_call` and has its answer.
 * It is not "the attempt started with a token": a token can be dropped on
 * the way, and the attempt then joins like any other. Whenever there is an
 * answer, the answer wins and nothing carried is looked at.
 *
 * Without an answer the connection is on a ready-made token and takes the
 * carried mode; with none to carry it is Encrypted only (`fallback`).
 *
 * 🔴 `pinnedServer` (`Channel.inPinnedServer`) comes before both: in a server
 * this device holds as Protected the call is Encrypted only, whatever the
 * answer or the token's old call says. The app always passes it; left out it
 * is `false`, and any other value than `false` counts as pinned.
 */
export function callVoiceModeForConnection(input: {
  joined: boolean;
  reply: unknown;
  carried: unknown;
  pinnedServer?: boolean;
}): ResolvedCallVoiceMode {
  if (input.pinnedServer !== undefined && input.pinnedServer !== false) {
    return { mode: "EncryptedOnly", source: "pinned" };
  }
  if (input.joined === true) {
    return { mode: callVoiceModeFromJoinReply(input.reply), source: "reply" };
  }
  const carried = knownMode(input.carried);
  return carried !== undefined
    ? { mode: carried, source: "carried" }
    : { mode: "EncryptedOnly", source: "fallback" };
}

/**
 * Whether a join has to wait because this device's own list of Protected
 * servers isn't read yet (`ProtectedServerPins.gate`). Until it is, no server
 * is known to be an ordinary one, and the join answer is only the server's
 * word. This rule has no time limit of its own: whoever reads the list opens
 * the gate after a few seconds when it can't be read (`NativeServerList`).
 *
 * Direct messages and groups never wait, unless the device remembers a server
 * for the channel. A shell with no such list has its gate open from the start.
 */
export function joinWaitsForServerList(input: {
  gate: unknown;
  channelType: unknown;
  serverId: string | undefined;
  rememberedServerId: string | undefined;
}): boolean {
  if (input.gate === "open") return false;
  const privateCall =
    (input.channelType === "DirectMessage" || input.channelType === "Group") &&
    !input.serverId &&
    !input.rememberedServerId;
  return !privateCall;
}

/**
 * Whether a call that is up or being set up must end because its server
 * turned out to be a Protected one after the call's mode was decided. The
 * mode is fixed for a connection, so only a new join can take the pin in.
 */
export function pinEndsCall(input: {
  resolved: { source: unknown } | undefined;
  pinnedServer: boolean;
}): boolean {
  return (
    input.resolved !== undefined &&
    input.resolved.source !== "pinned" &&
    input.pinnedServer !== false
  );
}

/**
 * Whether this call may never send unencrypted media from this app.
 *
 * True for Encrypted only, and for anything that is not exactly Automatic
 * or Open, `undefined` included: a call whose mode is not known yet has no
 * "stay unencrypted".
 */
export function plaintextForbidden(mode: unknown): boolean {
  return mode !== "Automatic" && mode !== "Open";
}

/**
 * Whether this device's encryption setup has anything to say about this call.
 *
 * Not in an Open call. The server refuses to open an encrypted group for an
 * Open channel, so nobody in its calls encrypts, and a device that was never
 * set up, or whose encryption the server will not accept, is not the reason
 * the call is unencrypted. Every other value, `undefined` included, keeps the
 * device's say (the strict side).
 */
export function deviceSetupMattersInCall(mode: unknown): boolean {
  return mode !== "Open";
}

/**
 * Whether an app that can encrypt, but whose call encryption cannot be set up
 * (`sessionSetupDecision` answered `hold_loud`), may release its publish gate
 * as a plain call instead of holding it loud, once the Delivery Service
 * confirms there is no encrypted group (`openCallProbeReleases`).
 *
 * Only in an Open call: the server answered this connection as Open (or the
 * move carried Open from a call it answered so; a `fallback` is never Open),
 * and an Open call is never encrypted, so there is no encryption to wait for
 * and the hold could only pause the user's audio and video behind a red
 * banner. Seen on Windows 2026-12-10 with an app whose encryption the server
 * no longer accepts (`owned_elsewhere`).
 *
 * 🔴 Every other term only narrows it:
 * - a server channel only. DMs and groups are never Open, so an "Open" answer
 *   for one is a server mistake, not a reason to send unencrypted media;
 * - only while nothing is latched. A latch written before the decision (the
 *   call server minting an identity that does not name this device) keeps
 *   today's loud hold, so this never resumes media under a red chip that says
 *   the pause holds.
 * Anything but an explicit `true` / `false` counts as the strict side.
 */
export function openCallMayReleaseSetupHold(input: {
  mode: unknown;
  serverChannel: boolean;
  setup: { action: unknown };
  latched: boolean;
}): boolean {
  return (
    input.mode === "Open" &&
    input.serverChannel === true &&
    input.setup.action === "hold_loud" &&
    input.latched === false
  );
}

/**
 * The second half of the release: the channel's open-group probe answered
 * that no encrypted group exists (a 404 from the Delivery Service, never an
 * error, a rate limit or a timeout), and still nothing is latched.
 *
 * An Open channel cannot get a new group (the server refuses to create one),
 * so a 404 there stays true. A group left over from before the channel became
 * Open would otherwise put this device's unencrypted media beside peers who
 * encrypt, under a banner that says its media is paused: that keeps the loud
 * hold. Anything but an explicit `true` / `false` counts as the strict side.
 */
export function openCallProbeReleases(input: {
  groupAbsent: boolean;
  latched: boolean;
}): boolean {
  return input.groupAbsent === true && input.latched === false;
}

/**
 * Whether a connection must be abandoned before it reaches the call: the
 * call forbids unencrypted media and this app joined unable to encrypt.
 * The server refuses such a join itself; the app does not rely on that.
 */
export function mustAbandonUnencryptable(input: {
  mode: unknown;
  e2eeCapable: boolean;
}): boolean {
  return plaintextForbidden(input.mode) && input.e2eeCapable !== true;
}

/**
 * Whether the loud banner may say "This channel only allows encrypted
 * calls." Only when the server said so for this call (`reply`, `carried`) or
 * this device knows it (`pinned`); a `fallback` is the app being careful, not
 * a fact about the channel.
 */
export function mayNameEncryptedOnly(
  resolved: { mode: unknown; source: unknown } | undefined,
): boolean {
  return (
    resolved?.mode === "EncryptedOnly" &&
    (resolved.source === "reply" ||
      resolved.source === "carried" ||
      resolved.source === "pinned")
  );
}

/**
 * Whether a native screen-share leg must be stopped because of the mode ITS
 * join answered: that answer forbids unencrypted media and the leg would
 * connect without a key. Only ever tightens: a leg answer never loosens
 * what the call's own mode forbids.
 */
export function legAnswerStopsKeylessLeg(input: {
  legReply: unknown;
  hasKey: boolean;
}): boolean {
  return (
    plaintextForbidden(callVoiceModeFromJoinReply(input.legReply)) &&
    input.hasKey !== true
  );
}

/** `join_call` refusal: this build is too old for an Encrypted only channel. */
export const VOICE_MODE_APP_TOO_OLD = "voice channel requires a newer app";
/** `join_call` refusal: an Encrypted only channel and no encryption device. */
export const VOICE_MODE_NEEDS_DEVICE =
  "voice channel requires an encryption device";

/**
 * Which of the two Encrypted only refusals an error body is, if either.
 * Both are `FailedValidation` with an exact `error` text.
 *
 * 🔴 Unlike the rest of the join refusal rules, this one also reads the
 * response TEXT, which is how stoat.js actually hands a refused join over
 * (it throws the body as a string). Without that, once a server turns the
 * mode on, every web user and guest pressing Join on an Encrypted only
 * channel would get no message at all. Deliberately narrow: only these two
 * exact texts are read from a string; every other refusal is unchanged.
 */
export function voiceModeJoinRefusal(
  error: unknown,
): "VoiceModeAppTooOld" | "VoiceModeNeedsDevice" | undefined {
  let parsed: unknown = error;
  if (typeof error === "string") {
    try {
      parsed = JSON.parse(error);
    } catch {
      return undefined;
    }
  }
  const body = parsed as { type?: unknown; error?: unknown } | null | undefined;
  if (typeof body !== "object" || body === null) return undefined;
  if (body.type !== "FailedValidation") return undefined;
  if (body.error === VOICE_MODE_APP_TOO_OLD) return "VoiceModeAppTooOld";
  if (body.error === VOICE_MODE_NEEDS_DEVICE) return "VoiceModeNeedsDevice";
  return undefined;
}
