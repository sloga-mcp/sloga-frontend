/**
 * What the screens around a Protected server show: which words, which button.
 * Whether something is safe is never decided here: the shields do that, and
 * this only reads what they say.
 *
 * Pure: no clock (`nowMs` is an input), no copy, no Solid. The words are in
 * `protectedServerNoticeCopy.ts`.
 */
import { apiErrorType } from "./apiErrorType.ts";
import type { OwnerConfirmHold } from "./protectedServerPolicy.ts";
import type {
  ServerShieldReason,
  ServerShieldState,
} from "./protectedServerShield.ts";
import type { ServerSnapshot } from "./protectedServerTypes.ts";
import type {
  ProtectedShieldState,
  ShieldServerCause,
} from "./protectedShield.ts";

// ---------------------------------------------------------------------------
// The server's shield
// ---------------------------------------------------------------------------

/** What the shield's panel offers for a reason; `none`: the words say it. */
export type ServerShieldOffer =
  /** "Try again": this device's list and the server are read again. */
  | "retry_server"
  /** "Try again": the channels it is about are refreshed. */
  | "retry_channels"
  | "seat"
  | "none";

export function serverShieldOffer(
  reason: ServerShieldReason | null,
): ServerShieldOffer {
  switch (reason) {
    case null:
      return "none";
    case "no_seat":
      return "seat";
    case "channel_resecuring":
    // It does not go on by itself: a person may have to try, as for a join
    // that was stopped
    case "channel_stopped":
    // It does, but only after a long wait
    case "channel_rejoin_stopped":
    case "signer_unknown":
    case "channel_unverified":
      return "retry_channels";
    // Said by the server; another answer ends it
    case "server_says_ordinary":
    case "owner_conflict":
    case "channel_conflict":
    case "channel_not_protected":
    case "voice_not_protected":
    // Not known yet, or not any more
    case "not_pinned":
    case "list_checking":
    case "pin_not_stored":
    case "snapshot_stale":
    case "server_state_unknown":
    case "channel_loading":
    case "channel_unreadable":
    case "channel_not_compared":
    case "channel_not_bound":
      return "retry_server";
    // Nothing to try: the owner, another app or a new channel ends it
    case "channel_owner_conflict":
    case "server_terminated":
    case "server_expired":
    case "server_ending":
    case "server_state_newer":
    case "server_frozen":
    case "channel_frozen":
    case "server_grace":
    case "channel_grace":
    case "channel_waits_owner":
    case "app_outdated":
    case "channel_not_available":
    case "channel_full":
    case "no_text_channel":
      return "none";
    default: {
      const _exhaustive: never = reason;
      return "none";
    }
  }
}

/**
 * Sloga closed the server: its message lists come back empty from now on,
 * and one message is not found.
 */
export function readingEnded(
  snapshot: Pick<ServerSnapshot, "state"> | undefined,
): boolean {
  return snapshot?.state === "terminated";
}

/**
 * Whether people with a seat can still read what was written. Not in a server
 * Sloga closed, nor where the messages are deleted. Until the server's answer
 * is there they are taken for readable: too much said is the safer mistake.
 */
export function messagesReadable(
  snapshot: Pick<ServerSnapshot, "state" | "messages"> | undefined,
): boolean {
  return !readingEnded(snapshot) && snapshot?.messages !== "deleted";
}

/** The header icon. The same colour in every state: the label says it. */
export type ServerShieldGlyph =
  | "verified_user"
  | "gpp_bad"
  | "gpp_maybe"
  | "remove_moderator"
  | "shield";

export function serverShieldGlyph(state: ServerShieldState): ServerShieldGlyph {
  switch (state) {
    case "protected":
      return "verified_user";
    case "unverified":
      return "gpp_bad";
    case "not_available":
      return "remove_moderator";
    case "resecuring":
    case "grace":
    case "ending":
    case "state_unknown":
    case "checking":
      return "gpp_maybe";
    case "terminated":
    case "expired":
    case "frozen":
    case "not_seated":
    case "full":
      return "shield";
    default: {
      const _exhaustive: never = state;
      return "gpp_bad";
    }
  }
}

/**
 * How long a "Try again" stays busy at most. A read of this device's store
 * can wait for a password for as long as it likes; the button can't.
 */
export const RETRY_BUSY_MAX_MS = 5_000;

/** One "Try again" refreshes at most this many channels. */
export const RETRY_CHANNELS_MAX = 10;

// ---------------------------------------------------------------------------
// Seats
// ---------------------------------------------------------------------------

/** `grace`: it still works for those who are in. */
export type SeatsClosed = "grace" | "stopped";

export type SeatNotice =
  | { kind: "none" }
  /** No seat in any text channel. `closed`: why nobody new is taken in. */
  | { kind: "no_seat"; closed: SeatsClosed | null }
  /** A seat in some of the channels shown. Ids, for their names only. */
  | { kind: "some"; seated: string[]; unseated: string[] };

export interface SeatNoticeInput {
  /** `client.protectedServers.has(serverId)`. */
  pinned: boolean;
  ownerId: string | null | undefined;
  selfId: string | null | undefined;
  snapshot:
    | Pick<
        ServerSnapshot,
        | "mode"
        | "state"
        | "unknown_state"
        | "self_seated"
        | "channels"
        | "unreadable"
      >
    | undefined;
  /** The text channels in the channel list, in its order. */
  textChannelIds: readonly string[];
}

/** Only what the server clearly said: not told is never "no seat". */
export function seatNotice(i: SeatNoticeInput): SeatNotice {
  const { snapshot } = i;
  if (!i.pinned || snapshot === undefined) return { kind: "none" };
  if (!i.selfId || i.ownerId === i.selfId) return { kind: "none" };
  if (snapshot.self_seated !== true) {
    if (snapshot.unreadable.size > 0) return { kind: "none" };
    return { kind: "no_seat", closed: seatsClosed(snapshot) };
  }
  const seated: string[] = [];
  const unseated: string[] = [];
  for (const id of i.textChannelIds) {
    const c = snapshot.channels.get(id);
    if (c === undefined || snapshot.unreadable.has(id)) continue;
    (c.self_seated ? seated : unseated).push(id);
  }
  return unseated.length === 0
    ? { kind: "none" }
    : { kind: "some", seated, unseated };
}

function seatsClosed(
  s: Pick<ServerSnapshot, "mode" | "state" | "unknown_state">,
): SeatsClosed | null {
  switch (s.state) {
    case "grace":
      return "grace";
    case "frozen":
    case "expired":
    case "terminated":
    case "ending":
      return "stopped";
    // Without a size the server refuses every request. An answer always came
    // here: a word this app doesn't know, or "ordinary", is not that.
    case null:
      return s.mode === "protected" && !s.unknown_state ? "stopped" : null;
    case "active":
      return null;
    default: {
      const _exhaustive: never = s.state;
      return null;
    }
  }
}

/** One person may ask in one server once in this time; the server decides. */
export const SEAT_ASK_EVERY_MS = 24 * 60 * 60_000;

/** What is remembered of a request on this device. */
export interface SeatAsked {
  /** When it was sent from here; null when the server said "asked already". */
  sentAtMs: number | null;
  /** When asking again is worth it. */
  againAtMs: number;
}

/** A record from the past or from a clock that was set back says nothing. */
export function seatAskedNow(
  asked: SeatAsked | null,
  nowMs: number,
): SeatAsked | null {
  if (asked === null) return null;
  if (!(asked.againAtMs > nowMs)) return null;
  if (asked.againAtMs - nowMs > SEAT_ASK_EVERY_MS) return null;
  if (asked.sentAtMs !== null && !(asked.sentAtMs <= nowMs)) return null;
  return asked;
}

export function seatAskSent(nowMs: number): SeatAsked {
  return { sentAtMs: nowMs, againAtMs: nowMs + SEAT_ASK_EVERY_MS };
}

/** What a refused request means. */
export type SeatAskFailure =
  /** Asked too soon: `asked` says when it can be asked again. */
  | { kind: "wait"; asked: SeatAsked }
  /** The server says there is nothing to ask for. */
  | { kind: "refused" }
  /** Not a member (any more), or the server is gone. */
  | { kind: "gone" }
  /** Nothing definite: it may be tried again. */
  | { kind: "failed" };

export function seatAskFailure(error: unknown, nowMs: number): SeatAskFailure {
  switch (apiErrorType(error)) {
    case "InSlowmode": {
      const left = secondsLeft(error);
      if (left === null) return { kind: "failed" };
      return {
        kind: "wait",
        asked: {
          sentAtMs: null,
          againAtMs: nowMs + Math.min(left * 1000, SEAT_ASK_EVERY_MS),
        },
      };
    }
    case "InvalidOperation":
    case "IsBot":
      return { kind: "refused" };
    case "NotFound":
      return { kind: "gone" };
    default:
      return { kind: "failed" };
  }
}

function secondsLeft(error: unknown): number | null {
  let body = error;
  if (typeof error === "string") {
    try {
      body = JSON.parse(error);
    } catch {
      return null;
    }
  }
  const left = (body as { retry_after?: unknown } | null)?.retry_after;
  return typeof left === "number" && Number.isFinite(left) && left > 0
    ? left
    : null;
}

export interface SeatAskStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Where requests are remembered; a page may be denied it. */
export function seatAskStorage(): SeatAskStorage | undefined {
  try {
    return localStorage;
  } catch {
    return undefined;
  }
}

const askKey = (userId: string, serverId: string) =>
  `protected-seat-asked:${userId}:${serverId}`;

/**
 * The last request from this device; anything unreadable is none. Nor does
 * one count from before this person joined (`joinedAtMs`, undefined when not
 * known): the server forgets a request when they leave, so they can ask again.
 */
export function readSeatAsked(
  storage: SeatAskStorage | undefined,
  userId: string,
  serverId: string,
  joinedAtMs: number | undefined,
): SeatAsked | null {
  try {
    const raw = storage?.getItem(askKey(userId, serverId)) ?? null;
    if (raw === null) return null;
    const v = JSON.parse(raw) as
      | (Partial<SeatAsked> & { writtenAtMs?: unknown })
      | null;
    if (typeof v?.againAtMs !== "number") return null;
    if (v.sentAtMs !== null && typeof v.sentAtMs !== "number") return null;
    if (typeof v.writtenAtMs !== "number") return null;
    if (joinedAtMs !== undefined && v.writtenAtMs < joinedAtMs) return null;
    return { sentAtMs: v.sentAtMs, againAtMs: v.againAtMs };
  } catch {
    return null;
  }
}

/**
 * Kept for the words only; a full store loses nothing else. Dated now, but
 * never before `joinedAtMs`: that is the server's time, and a request made on
 * a device whose clock is slow would be forgotten at once.
 */
export function writeSeatAsked(
  storage: SeatAskStorage | undefined,
  userId: string,
  serverId: string,
  asked: SeatAsked,
  at: { nowMs: number; joinedAtMs: number | undefined },
): void {
  const joined = Number.isFinite(at.joinedAtMs) ? at.joinedAtMs! : 0;
  const writtenAtMs = Math.max(at.nowMs, joined);
  try {
    storage?.setItem(
      askKey(userId, serverId),
      JSON.stringify({ ...asked, writtenAtMs }),
    );
  } catch {
    // The server still says no to a second one
  }
}

/** This person got a seat there, or left: the next request is a new one. */
export function forgetSeatAsked(
  storage: SeatAskStorage | undefined,
  userId: string,
  serverId: string,
): void {
  try {
    storage?.removeItem(askKey(userId, serverId));
  } catch {
    // It ends by itself after a day
  }
}

// ---------------------------------------------------------------------------
// The channel's pill
// ---------------------------------------------------------------------------

/** What a channel of a Protected server says beside its shield's state. */
export type ChannelCauseNote =
  | ShieldServerCause
  /** Signed by an owner device this device does not know. */
  | "owner_unknown";

export interface ChannelCauseInput {
  state: ProtectedShieldState;
  cause: ShieldServerCause | undefined;
  /** `ProtectedChannelView.seatListError`. */
  seatListError: string | null | undefined;
  /** `ProtectedChannelView.signerRemoved`. */
  signerRemoved: boolean | undefined;
}

/**
 * Why a channel of a Protected server is not shown as checked; null when the
 * shield's own notice says it all. An owner device that isn't known has its
 * own error and no cause, so it is read from the view; the state stays what
 * the shield says.
 */
export function channelCauseNote(
  i: ChannelCauseInput,
): ChannelCauseNote | null {
  if (i.cause !== undefined) return i.cause;
  if (i.seatListError !== "server_owner_mismatch") return null;
  // Another alarm on top of it speaks first
  if (i.state !== "unverified") return null;
  return i.signerRemoved === true ? "signer_removed" : "owner_unknown";
}

/**
 * An owner device that can't be accepted because the owner removed it is one
 * to wait for, also where only the whole server's answer says so.
 */
export function causeWithHold(
  note: ChannelCauseNote | null,
  hold: OwnerConfirmHold | null | undefined,
): ChannelCauseNote | null {
  return note === "owner_unknown" && hold === "removed"
    ? "signer_removed"
    : note;
}

/**
 * Whether the pill's panel may say how the owner's device was verified: not
 * beside words that say the channel was approved from another one.
 */
export function ownerLineFits(note: ChannelCauseNote | null): boolean {
  return (
    note !== "signer_unknown" &&
    note !== "owner_unknown" &&
    note !== "signer_removed" &&
    note !== "signer_lost" &&
    note !== "conflict"
  );
}

/** Nothing is wrong that anyone knows of: it is still being looked at. */
export function isCheckingCause(note: ChannelCauseNote | null): boolean {
  switch (note) {
    case "snapshot_stale":
    case "not_compared":
    case "unreadable":
    case "list_checking":
      return true;
    case null:
    case "server_terminated":
    case "server_expired":
    case "server_frozen":
    case "server_unknown":
    case "server_stopped":
    case "server_ending":
    case "server_grace":
    case "conflict":
    case "signer_removed":
    case "signer_lost":
    case "pending_device_removal":
    case "pending_removal":
    case "rejoin_stopped":
    case "rejoin_waiting":
    case "seat_unconfirmed":
    case "behind":
    case "signer_unknown":
    case "owner_unknown":
      return false;
    default: {
      const _exhaustive: never = note;
      return false;
    }
  }
}

/** A channel whose list an unknown owner device signed, while it is shown. */
export interface SignerWatch {
  channelId: string;
  seats: object | null;
  native: object | null;
  /** It was read again since, and the device is still not known. */
  stays: boolean;
}

/**
 * Follows `signer_unknown`: usually the next refresh ends it. One that worked
 * brought a new answer of the server and a new state of this device, and the
 * list was in order.
 */
export function watchSigner(
  last: SignerWatch | null | undefined,
  now: {
    channelId: string;
    note: ChannelCauseNote | null;
    seatListError: string | null | undefined;
    seats: object | null;
    native: object | null;
  },
): SignerWatch | null {
  if (now.note !== "signer_unknown") return null;
  const { channelId, seats, native } = now;
  if (!last || last.channelId !== channelId) {
    return { channelId, seats, native, stays: false };
  }
  const readAgain =
    seats !== null &&
    seats !== last.seats &&
    native !== last.native &&
    (now.seatListError ?? null) === null;
  return readAgain && !last.stays ? { ...last, stays: true } : last;
}

/** The one button of a cause. */
export type ChannelCauseOffer =
  /** "Try again": one refresh of this channel. */
  | "retry_channel"
  /** "Try again": this device's list and the server are read again. */
  | "retry_server"
  /** Compare the owner's safety code, then accept their new device. */
  | "confirm_owner"
  | "none";

export function channelCauseOffer(
  note: ChannelCauseNote | null,
  viewer: { isOwner: boolean; capable: boolean },
): ChannelCauseOffer {
  if (isCheckingCause(note)) return "retry_server";
  // The server hasn't said why it takes no messages: it can be asked again
  if (note === "server_stopped") return "retry_server";
  // The channel's next list may be signed by a device this one knows
  if (note === "rejoin_stopped" || note === "signer_unknown") {
    return "retry_channel";
  }
  // The logic decides at the press whether it may be asked at all; the owner
  // manages devices on their own page
  if (note === "owner_unknown" && viewer.capable && !viewer.isOwner) {
    return "confirm_owner";
  }
  return "none";
}

// ---------------------------------------------------------------------------
// Invites, and what this app can do there
// ---------------------------------------------------------------------------

export type AppKind = "browser" | "mac" | "ios" | "other";

/** Which kind of app this page runs in, as far as calls and text go. */
export function appKind(page: {
  /** Inside any Sloga app rather than a browser. */
  inApp: boolean;
  userAgent: string;
  maxTouchPoints: number;
}): AppKind {
  if (!page.inApp) return "browser";
  if (/iPhone|iPad|iPod/.test(page.userAgent)) return "ios";
  if (/Macintosh/.test(page.userAgent)) {
    // An iPad says it is a Mac
    return page.maxTouchPoints > 1 ? "ios" : "mac";
  }
  return "other";
}

/** What this kind of app can't do in a Protected server yet. */
export function appLimits(kind: AppKind): { calls: boolean; text: boolean } {
  switch (kind) {
    case "browser":
      return { calls: true, text: true };
    // The Mac app has the encryption, but not the part for text channels
    case "mac":
      return { calls: true, text: true };
    case "ios":
      return { calls: false, text: true };
    case "other":
      return { calls: false, text: false };
    default: {
      const _exhaustive: never = kind;
      return { calls: true, text: true };
    }
  }
}

// ---------------------------------------------------------------------------
// Voice channels and message boxes
// ---------------------------------------------------------------------------

/**
 * Whether a voice channel is shown without its chat: the server says it has
 * none, or this device holds its server as Protected. One this device knows
 * as an encrypted text channel keeps its messages.
 */
export function voiceWithoutChat(channel: {
  isVoice: boolean;
  noText: boolean;
  inPinnedServer: boolean;
  isProtected: boolean;
}): boolean {
  return (
    channel.isVoice &&
    !channel.isProtected &&
    (channel.noText || channel.inPinnedServer)
  );
}

/**
 * `Client.plainWriteRefusal`, and a channel whose server this device's store
 * was not asked about yet (`protectedChannelUnasked`): that one waits, no
 * other does.
 */
export function plainRefusal(
  refusal: string | undefined,
  unasked: boolean,
): string | undefined {
  return refusal ?? (unasked ? "server-checking" : undefined);
}

export type PlainBlock = "protected_server" | "checking" | "checking_failed";

/**
 * What stands in place of the message box of a channel that is no known
 * protected one, from `Client.plainWriteRefusal`. `problem`: the list of this
 * device could not be read, so waiting alone may not end it.
 */
export function plainBlock(
  refusal: string | undefined,
  problem: string | undefined,
): PlainBlock | null {
  if (refusal === undefined) return null;
  if (refusal !== "server-checking") return "protected_server";
  return problem === undefined || problem === "needs_servers"
    ? "checking"
    : "checking_failed";
}

// ---------------------------------------------------------------------------
// Accepting a new owner device
// ---------------------------------------------------------------------------

const OWNER_CONFIRM_HOLDS: Record<OwnerConfirmHold, true> = {
  others_behind: true,
  not_known: true,
  removal_pending: true,
  too_early: true,
  removed: true,
};

/**
 * Why the owner's new device may not be accepted now; null for any other
 * failure. Nothing was asked and nothing changed then.
 */
export function ownerConfirmHoldOf(error: unknown): OwnerConfirmHold | null {
  const e = error as { source?: unknown; reason?: unknown } | null | undefined;
  if (e?.source !== "client" || typeof e.reason !== "string") return null;
  const hold = e.reason.replace(/^owner_confirm_/, "");
  return hold !== e.reason && Object.hasOwn(OWNER_CONFIRM_HOLDS, hold)
    ? (hold as OwnerConfirmHold)
    : null;
}
