/**
 * Protected servers: the shapes the app side shares.
 *
 * - what the server says of a server's protection (`protected_state`), as the
 *   app keeps it (`ServerSnapshot`);
 * - the native commands for whole servers, field for field;
 * - what the owner's work on many channels answers.
 *
 * A snapshot is the server's word: it can lower what is shown or start work.
 * It never makes anything green, unpins a server or allows a plain write.
 *
 * Types and constants only: no Solid, SDK or bridge import at run time.
 */
import type {
  DisplayName,
  HistorySetting,
  OwnerSignerState,
  ProtectedJoinRequestInfo,
  ServerSeatList,
  SignedSeatList,
  SignerLostCause,
} from "./protectedTextTypes";

export type { OwnerSignerState };

// ---------------------------------------------------------------------------
// Snapshot (`GET /servers/:id/protected_state`)
// ---------------------------------------------------------------------------

export type ProtectedServerMode = "ordinary" | "protected";

export const PROTECTED_SERVER_GRANT_STATES = [
  "active",
  "grace",
  "frozen",
  "expired",
  "terminated",
  "ending",
] as const;

export type ProtectedServerGrantState =
  (typeof PROTECTED_SERVER_GRANT_STATES)[number];

export const PROTECTED_SERVER_MESSAGES = ["deleting", "deleted"] as const;

/** What became of the messages of a server that is over. */
export type ProtectedServerMessages =
  (typeof PROTECTED_SERVER_MESSAGES)[number];

/** One protected text channel as the server describes it to this person. */
export interface SnapshotChannel {
  channel_id: string;
  /** null: no open group, or the server did not say. */
  group_id: string | null;
  generation: number | null;
  epoch: number | null;
  /** null: no seat list is stored. */
  list_version: number | null;
  self_seated: boolean;
  /**
   * The next four are told only to someone seated in the channel. null: not
   * told, which is not the same as "none".
   */
  pending_removals: { user_id: string; created_at: string }[] | null;
  pending_device_removals:
    | { user_id: string; device_id: string; created_at: string }[]
    | null;
  signer_lost: {
    user_id: string;
    device_id: string;
    cause: SignerLostCause;
    at: string;
  } | null;
  join_requests: ProtectedJoinRequestInfo[] | null;
}

export interface ServerSnapshot {
  server_id: string;
  mode: ProtectedServerMode;
  /** null: nothing was ever granted, an ordinary server, or an unknown word. */
  state: ProtectedServerGrantState | null;
  /**
   * The server named a state this app does not know. `state` is null then,
   * and nothing may be read as fine.
   */
  unknown_state: boolean;
  /**
   * Only with `state` "expired" or "terminated". Absent: nothing is known
   * about that, not that they are kept.
   */
  messages?: ProtectedServerMessages;
  /** null: not told (an ordinary server). Never "no limit". */
  slot_cap: number | null;
  slots_used: number | null;
  device_cap: number | null;
  self_seated: boolean;
  /** Absent: the server can't tell. */
  owner_staff?: boolean;
  /** Channels with an entry. One that is not here has no entry, no more. */
  channels: ReadonlyMap<string, SnapshotChannel>;
  /**
   * Channels the server could not read. Nothing is known about them: neither
   * "no seat" nor "nothing pending". An entry in `channels` for one of them
   * is the last one that could be read.
   */
  unreadable: ReadonlySet<string>;
  /**
   * Channels this device can't count as the server's, by its own store: they
   * are held under another server or another owner, or as an ordinary
   * server's. Such a channel is never shown as checked, and a server with one
   * never as fine. This device's word, not the server's: a new snapshot
   * keeps it, and only a later answer of the store ends it.
   */
  conflicts: ReadonlyMap<string, ServerPinConflictReason>;
  /**
   * The server names another owner than the one this device's store holds for
   * it, for ever. Never fine, like a conflict. Absent: no.
   */
  owner_conflict?: true;
  /** Local clock, ms, when the request that brought it was SENT. */
  fetchedAt: number;
  /**
   * The connection dropped after this was fetched, or an event told of a
   * change since. It is kept for display and counts as stale until the next
   * one.
   */
  outdated: boolean;
}

/** Older than this, a snapshot shows nothing as checked. */
export const SNAPSHOT_STALE_MS = 12 * 60_000;

/**
 * Whether a snapshot still counts: not outdated and at most
 * `SNAPSHOT_STALE_MS` old. A clock that went backwards reads as stale.
 */
export function snapshotFresh(
  snapshot: Pick<ServerSnapshot, "fetchedAt" | "outdated"> | undefined,
  now: number,
): boolean {
  if (snapshot === undefined || snapshot.outdated) return false;
  const age = now - snapshot.fetchedAt;
  return age >= 0 && age < SNAPSHOT_STALE_MS;
}

/** Why a server's snapshot could not be read. */
export type SnapshotProblem =
  /** 404: the server is gone, the person left it, or the route is missing. */
  | "not_found"
  /** The answer is not one this app can read. */
  | "malformed"
  /** No answer, a rate limit or a server fault. Asked again. */
  | "failed";

/** What the shields and the screens read. */
export interface ServerSnapshotReader {
  snapshotOf(serverId: string): ServerSnapshot | undefined;
  /** Why the last read failed; undefined after a good one. */
  problemOf(serverId: string): SnapshotProblem | undefined;
  /**
   * The clock the shields are computed with. It moves on its own, so green
   * ends by time also while every poll fails.
   */
  now(): number;
}

// ---------------------------------------------------------------------------
// Native: capability, pin and map
// ---------------------------------------------------------------------------

/** `e2ee_text_server_capability` bits. */
export const SERVER_CAP_BINDING = 1;
export const SERVER_CAP_PIN = 2;
export const SERVER_CAP_OWNER = 4;

export const TEXT_SERVER_COMMANDS = [
  "e2ee_text_server_capability",
  "e2ee_text_server_pin",
  "e2ee_text_server_map",
  "e2ee_text_server_seats_sign",
  "e2ee_text_server_owner_confirm",
] as const;

export type TextServerCommand = (typeof TEXT_SERVER_COMMANDS)[number];

/** `e2ee_text_server_pin`'s input (snake_case inside, as native reads it). */
export interface ServerPinInput {
  server_id: string;
  owner_user_id: string;
  /** Every channel the server lists and every one the app remembers. */
  channel_ids: string[];
  user_id: string;
}

export type ServerPinConflictReason =
  | "other_server"
  | "other_owner"
  | "ordinary";

export interface ServerPinned {
  server_id: string;
  conflicts: { channel_id: string; reason: ServerPinConflictReason }[];
  /** Owner devices changed: every held channel of it is read again. */
  server_changed?: string;
}

/** `none`: this device has no store. `other`: another account's. */
export type ServerMapAccount = "this" | "other" | "none";

export interface ServerMapEntry {
  server_id: string;
  pinned: boolean;
  owner_user_id?: string;
  channel_ids: string[];
}

export interface ServerMapAnswer {
  account: ServerMapAccount;
  servers: ServerMapEntry[];
}

// ---------------------------------------------------------------------------
// Native: the owner's batch and the confirmation of an owner device
// ---------------------------------------------------------------------------

export interface ServerSeatChange {
  channel_id: string;
  seats: string[];
  server_list: ServerSeatList;
}

export type ServerSignRequest =
  | { kind: "seats"; changes: ServerSeatChange[] }
  | { kind: "authority"; changes: ServerSeatChange[]; owner_devices: string[] }
  | {
      kind: "genesis";
      channel_id: string;
      seats: string[];
      device_cap: number;
      owner_devices: string[];
      history: HistorySetting;
      first_channel: boolean;
    };

/** Most channels native takes in one request. */
export const SERVER_BATCH_MAX_CHANNELS = 25;

export interface ServerSigned {
  channel_id: string;
  signed: SignedSeatList;
}

export interface ChannelName {
  channel_id: string;
  name: string;
}

export interface DeviceName {
  device_id: string;
  name: string;
}

/** Labels for a native dialog. Native shows them as "not verified". */
export interface ServerDialogNames {
  serverName: string | null;
  channelNames: ChannelName[];
  displayNames: DisplayName[];
  deviceNames: DeviceName[];
}

export interface ServerOwnerConfirmed {
  settled: string[];
  waiting: string[];
  server_changed?: string;
  /**
   * The person wants to compare safety codes first. Nothing was accepted:
   * the app opens the compare screen for this device.
   */
  compare_first?: { user_id: string; device_id: string };
}

export interface TextServerCommandArgs {
  e2ee_text_server_capability: Record<never, never>;
  e2ee_text_server_pin: { input: ServerPinInput };
  e2ee_text_server_map: { userId: string; serverIds: string[] };
  e2ee_text_server_seats_sign: {
    serverId: string;
    request: ServerSignRequest;
  } & ServerDialogNames;
  e2ee_text_server_owner_confirm: { serverId: string } & ServerDialogNames;
}

export interface TextServerCommandResult {
  e2ee_text_server_capability: number;
  e2ee_text_server_pin: ServerPinned;
  e2ee_text_server_map: ServerMapAnswer;
  e2ee_text_server_seats_sign: ServerSigned[];
  e2ee_text_server_owner_confirm: ServerOwnerConfirmed;
}

// ---------------------------------------------------------------------------
// Owner work on many channels
// ---------------------------------------------------------------------------

/** Why a channel is left out of a batch. Every one is named to the owner. */
export const SERVER_LEFT_OUT_REASONS = [
  /** The owner was asked and said no. Nothing was signed. */
  "not_approved",
  /**
   * Asked for, and nothing was signed: the owner was not asked, or it ended
   * for another reason than a no.
   */
  "not_made",
  /**
   * Its new list is in place, without everyone who was asked for
   * (`userIds`): the server or this device keeps them out.
   */
  "incomplete",
  /**
   * Its list was signed by an owner device that was removed since. Only an
   * owner-device change (or a recovery) may be signed there: repair first.
   */
  "needs_repair",
  /**
   * The same, and this device can't sign the repair: it is not named there,
   * or the list has the old format. The way on is the owner recovery of that
   * channel, which a device that is still registered allows only after the
   * owner marked it as lost.
   */
  "needs_recovery",
  /** This device is not named as an owner device there. */
  "not_named",
  /** This device has no place in the channel's group. */
  "no_place",
  /** The newest list is not the one this device holds. */
  "not_caught_up",
  /** A key that can't be checked now, or a list that does not verify. */
  "cant_check",
  /** With the change it would have more people than a channel can have. */
  "too_many_seats",
  /** A recovery of the channel is not finished. */
  "recovery_pending",
  /**
   * Someone who is out of the server is still on the list, and the server
   * does not say that their seat ended: only the owner takes them off.
   */
  "still_listed",
  /** It does not belong to this server on this device. */
  "not_bound",
  /** It moved on after the owner said yes: a new approval is needed. */
  "moved",
  /** Another change of this channel is not finished. */
  "busy",
  /** The server refused its list. */
  "refused",
] as const;

export type ServerLeftOutReason = (typeof SERVER_LEFT_OUT_REASONS)[number];

export interface ServerLeftOut {
  channelId: string;
  why: ServerLeftOutReason;
  /** The people the reason is about, where it is about people. */
  userIds?: string[];
  /**
   * People an approved list took off that did not come in, or who are out of
   * the server: they are on the list still, or may be, and can read the
   * channel.
   */
  stillReading?: string[];
}

/** Who is still on a channel's signed list, though out or without a seat. */
export interface ServerRemovalOwed {
  channelId: string;
  /** The server released them: `settleRemovals` takes them off, no dialog. */
  userIds: string[];
  /**
   * They are no member any more, or have no seat, and the server does not say
   * that it released them; it may even name a seat of theirs. Only a change
   * the owner approves (`changeSeats`) takes them off.
   */
  byDialog: string[];
}

export interface ServerRemovalsOwed {
  channels: ServerRemovalOwed[];
  /**
   * Channels not looked at yet, or where the list held here is not the one
   * the server names. Nothing is known there, least of all "nobody".
   */
  unread: string[];
}

export type ServerBatchKind = ServerSignRequest["kind"];

/** The header's "3 of 8 channels done". */
export interface ServerBatchProgress {
  serverId: string;
  kind: ServerBatchKind;
  done: string[];
  /** Signed and still on its way; sent again after a restart. */
  waiting: string[];
  leftOut: ServerLeftOut[];
  /**
   * How many channels that is. One can be in `waiting` for an earlier change
   * and in `leftOut` for a new one; it counts once.
   */
  total: number;
}
