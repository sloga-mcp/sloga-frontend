/**
 * Protected servers: the owner's work on many channels at once.
 *
 * - One approval signs the next seat list of every channel it names. The
 *   lists are stored first, each under its channel, then sent one by one and
 *   read back. A channel that can't take part is named and holds nothing up.
 * - What was signed goes out sooner or later: `resume` sends it again after
 *   a restart, byte for byte, without another dialog. The record of a batch
 *   (who is done, who is waiting, who was not approved) is kept per account.
 * - A channel ends as done only if its list has everyone who was asked for.
 *   Who native or the server keeps out is named.
 * - Before a batch, people the server released are taken off, with lists
 *   that only leave out and so need no dialog.
 * - A channel whose list an owner device signed that was removed since takes
 *   no part in any of that until the owner repaired it (`setOwnerDevices`).
 *   It is named and never tried again by itself. People to take off go into
 *   the repair, and who the server releases meanwhile is taken off after it.
 *   Where this device can't sign the repair, the answer is
 *   `needs_recovery`.
 * - A new channel is one signed request, kept until the server's answer is
 *   known.
 *
 * Pure: no Solid, SDK or bridge import, loadable by `node --test`.
 */
import type { MemberList } from "./protectedServerMembers.ts";
import {
  type OwnerConfirmHold,
  type UnknownOwner,
  authorityLeftOut,
  batchRefusal,
  changedSeats,
  nativeErrorIn,
  ownerConfirmHold,
  ownerConfirmUnchecked,
  repairRefusal,
  seatsLeftOut,
} from "./protectedServerPolicy.ts";
import {
  type ChannelName,
  type DeviceName,
  type ServerBatchKind,
  type ServerBatchProgress,
  type ServerDialogNames,
  type ServerLeftOut,
  type ServerLeftOutReason,
  type ServerRemovalOwed,
  type ServerRemovalsOwed,
  type ServerSeatChange,
  type ServerSignRequest,
  type ServerSigned,
  type ServerSnapshot,
  type SnapshotChannel,
  type TextServerCommand,
  type TextServerCommandArgs,
  type TextServerCommandResult,
  SERVER_BATCH_MAX_CHANNELS,
  SERVER_LEFT_OUT_REASONS,
  snapshotFresh,
} from "./protectedServerTypes.ts";
import {
  type BatchBase,
  type BatchChannel,
  RECOVERY_END_DELAY_MS,
  batchListStored,
  signedSeats,
  withBatchChannels,
} from "./protectedTextOwner.ts";
import type {
  GroupOps,
  HistorySetting,
  ProtectedSeatsResponse,
  ProtectedTextPort,
  SignedSeatList,
  TextChannelState,
  TextFlowFailure,
} from "./protectedTextTypes.ts";

/** What is held of one channel's list, and what the server says beside it. */
export interface ChannelLists {
  channelId: string;
  /** The signed list this device checked; null: none yet. */
  list: { version: number; seats: string[] } | null;
  /** The last answer about its seats; null: not asked yet. */
  seats: ProtectedSeatsResponse | null;
  /** The channel in the server's snapshot. */
  told: SnapshotChannel | undefined;
}

/** What the bridge gives the owner's work beside the manager's own port. */
export interface ProtectedServerPort {
  invoke<C extends TextServerCommand>(
    cmd: C,
    args: TextServerCommandArgs[C],
  ): Promise<TextServerCommandResult[C]>;
  /** The shell and the server offer it, and this account owns the server. */
  offered(serverId: string): boolean;
  serverName(serverId: string): string | null;
  /** Every channel this device holds as one of the server. */
  channelIds(serverId: string): string[];
  channelName(channelId: string): string | null;
  deviceNames(): DeviceName[];
  snapshotOf(serverId: string): ServerSnapshot | undefined;
  /** What is held of each channel of a server. Reactive. */
  listsOf(serverId: string): ChannelLists[];
  /** The server's members; null: not known. Reactive. */
  members(serverId: string): MemberList | null;
  /** Has them read; `members` changes once that is through. */
  readMembers(serverId: string): void;
  /** Reads channels again, a few at a time. */
  readAgain(channelIds: readonly string[]): void;
  /** Since when each channel of a server can't be read there. */
  unreadableSince(serverId: string): ReadonlyMap<string, number>;
  /** Tells native of a channel of the server; before it is first judged. */
  tellNative(serverId: string, channelId?: string): Promise<void>;
  /** People to take off a held list, by the server's word: who stays. */
  keptSeats(
    held: readonly string[],
    snapshot: Record<string, unknown>,
    refused: readonly string[],
  ): string[] | null;
}

export const SERVER_BATCH_KEY_PREFIX = "protected-server-batch:";
export const SERVER_CREATE_KEY_PREFIX = "protected-server-create:";
export const SERVER_REMOVED_KEY_PREFIX = "protected-server-removed:";

/** Lists of one batch on their way at the same time. */
const PUBLISH_WIDTH = 4;

/** How long a new channel waits for this device to catch up everywhere. */
const CAUGHT_UP_WAITS = 20;
const CAUGHT_UP_WAIT_MS = 500;

const failure = (reason: string): TextFlowFailure => ({
  source: "client",
  reason,
});

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The kept record of a batch. No name and no reason is in it. */
interface StoredBatch {
  v: 1;
  kind: ServerBatchKind;
  done: string[];
  waiting: string[];
  /** The version of each list signed here, to tell whose it became. */
  versions: Record<string, number>;
  /** People asked for whom the list signed here does not have, per channel. */
  missing: Record<string, string[]>;
  /** People the list signed here takes off, per channel. */
  removed: Record<string, string[]>;
  leftOut: ServerLeftOut[];
  /** Taken off after the repair, once it is through. */
  settleAfter: string[];
}

/** One channel's part of a change of who can read. */
export interface SeatsChange {
  channelId: string;
  add: string[];
  remove: string[];
}

export interface BatchOutcome {
  progress: ServerBatchProgress;
  /** Nothing had to change there. */
  unchanged: string[];
  /**
   * Why no further approval was asked for (declined, busy, a fault). What
   * was approved before that is on its way all the same.
   */
  stopped: unknown;
  /**
   * What is different now. "some": a list approved for this change is in place
   * or on its way; what still waits of an earlier change doesn't count.
   * "released": only people the server had let go were taken off.
   */
  changed: "some" | "released" | "nothing";
}

export interface NewChannel {
  name: string;
  description?: string;
  nsfw?: boolean;
  seats: string[];
  deviceCap: number;
  ownerDevices: string[];
  history: HistorySetting;
  firstChannel: boolean;
}

interface StoredCreate {
  v: 1;
  channelId: string;
  /** It may have reached the server: a refusal of a repeat proves little. */
  sent?: true;
  body: Record<string, unknown>;
}

export type OwnerConfirmResult =
  | {
      kind: "confirmed";
      settled: string[];
      waiting: string[];
      /** Channels the server can't read: nothing was compared with them. */
      unchecked: string[];
    }
  /** The person compares safety codes first; nothing was accepted. */
  | { kind: "compare_first"; userId: string; deviceId: string };

/** What a channel failure outside native's batch command means. */
function leftOutBy(err: unknown): ServerLeftOutReason {
  const r = batchRefusal(err);
  if (r.kind === "leave_out") return r.why;
  if (isRecord(err) && err.source === "client") {
    if (err.reason === "publish_in_flight") return "busy";
    if (err.reason === "publish_refused") return "moved";
    if (err.reason === "server_conflict") return "not_bound";
  }
  if (isRecord(err) && err.source === "server") return "refused";
  return "cant_check";
}

/** The users of a `SeatListNamesRemovedUsers` refusal, else none. */
function removedUsers(err: unknown): string[] {
  if (!isRecord(err) || err.source !== "server") return [];
  if (err.type !== "SeatListNamesRemovedUsers" || !isRecord(err.body)) {
    return [];
  }
  const { users } = err.body;
  return Array.isArray(users) && users.every((u) => typeof u === "string")
    ? (users as string[])
    : [];
}

export class ProtectedServerOwner {
  readonly #ops: GroupOps;
  readonly #port: ProtectedTextPort;
  readonly #server: ProtectedServerPort;
  readonly #onProgress: (p: ServerBatchProgress) => void;
  /** Servers whose work is running: one at a time each. */
  readonly #running = new Set<string>();
  /** People a server refused in a list, per channel, this session. */
  readonly #refused = new Map<string, Set<string>>();

  constructor(
    ops: GroupOps,
    port: ProtectedTextPort,
    server: ProtectedServerPort,
    onProgress: (p: ServerBatchProgress) => void = () => undefined,
  ) {
    this.#ops = ops;
    this.#port = port;
    this.#server = server;
    this.#onProgress = onProgress;
  }

  // -------------------------------------------------------------------------
  // Batches
  // -------------------------------------------------------------------------

  /**
   * Changes who can read in many channels. `reason` is needed as soon as
   * someone who is seated is taken off; the server asks for it.
   */
  changeSeats(
    serverId: string,
    changes: readonly SeatsChange[],
    reason?: string,
  ): Promise<BatchOutcome> {
    // Asked for by name: the server is asked again, whatever it said before
    for (const { channelId, add } of changes) {
      for (const id of add) this.#refused.get(channelId)?.delete(id);
    }
    const done = this.#batch(serverId, "seats", reason ?? null, {
      channelIds: changes.map((c) => c.channelId),
      leftOut: seatsLeftOut,
      settleFirst: true,
      next: (channelId, held) => {
        const change = changes.find((c) => c.channelId === channelId);
        return change === undefined ? null : changedSeats(held, change);
      },
      request: (parts) => ({ kind: "seats", changes: parts }),
    });
    return done.then((outcome) => {
      // Given a seat again: no longer someone who has to go
      const { done: ok, waiting } = outcome.progress;
      this.#wantedAgain(
        serverId,
        changes
          .filter((c) => [...ok, ...waiting].includes(c.channelId))
          .flatMap((c) => c.add),
      );
      return outcome;
    });
  }

  /**
   * Names the owner devices in every channel of the server: the repair after
   * one was removed, and the way to add one. Nobody is added to a list.
   * People the server released are left out, and `remove` where the owner
   * said so.
   */
  setOwnerDevices(
    serverId: string,
    ownerDevices: readonly string[],
    remove: readonly { channelId: string; userIds: string[] }[] = [],
    reason?: string,
  ): Promise<BatchOutcome> {
    if (ownerDevices.length === 0) {
      return Promise.reject(failure("invalid_argument"));
    }
    return this.#batch(serverId, "authority", reason ?? null, {
      channelIds: this.#server.channelIds(serverId),
      leftOut: authorityLeftOut,
      settleFirst: false,
      next: (channelId, held) => {
        const gone = new Set(
          remove.find((r) => r.channelId === channelId)?.userIds,
        );
        return held.filter((id) => !gone.has(id));
      },
      request: (parts) => ({
        kind: "authority",
        changes: parts,
        owner_devices: [...ownerDevices],
      }),
    });
  }

  /** The stored progress of a server's batch, or null. */
  progress(serverId: string): ServerBatchProgress | null {
    const b = this.#stored(serverId);
    return b === null ? null : toProgress(serverId, b);
  }

  /**
   * Sends again what a batch signed and could not finish, and a new channel
   * whose creation has no answer. No dialog. Called on every connect, on
   * every snapshot and by a person's "Retry".
   */
  async resume(serverId: string): Promise<void> {
    if (this.#running.has(serverId)) return;
    this.#running.add(serverId);
    try {
      await this.#resumeStored(serverId);
    } finally {
      this.#running.delete(serverId);
    }
  }

  /** `reasonFor`: what a new batch gives for a channel, see `giveReason`. */
  async #resumeStored(
    serverId: string,
    reasonFor: (channelId: string) => string | null = () => null,
  ): Promise<void> {
    const create = this.#storedCreate(serverId);
    // Told by `#sendCreate`; the lists go out whatever became of it
    if (create !== null) {
      await this.#sendCreate(serverId, create).catch(() => undefined);
    }
    const batch = this.#stored(serverId);
    if (batch !== null) await this.#publish(serverId, batch, reasonFor);
  }

  /** The owner has seen the end of a finished batch. */
  dismiss(serverId: string): boolean {
    const b = this.#stored(serverId);
    if (b === null || b.waiting.length > 0) return false;
    this.#port.store.delete(this.#key(SERVER_BATCH_KEY_PREFIX, serverId));
    return true;
  }

  async #batch(
    serverId: string,
    kind: "seats" | "authority",
    reason: string | null,
    work: {
      channelIds: readonly string[];
      leftOut: (
        n: TextChannelState | null,
        serverId: string,
      ) => ServerLeftOutReason | null;
      settleFirst: boolean;
      next: (channelId: string, held: readonly string[]) => string[] | null;
      request: (parts: ServerSeatChange[]) => ServerSignRequest;
    },
  ): Promise<BatchOutcome> {
    if (!this.#server.offered(serverId)) throw failure("not_offered");
    if (this.#running.has(serverId)) throw failure("batch_running");
    this.#running.add(serverId);
    try {
      // What an earlier batch signed is sent first: a second list of the same
      // number must never exist beside it
      const earlier = this.#stored(serverId);
      const wanted = new Set(work.channelIds);
      await this.#resumeStored(serverId, (id) =>
        wanted.has(id) ? reason : null,
      );
      // A list that still has no answer goes on in the new record: without
      // it nobody would send it again or say what became of it
      const before = this.#stored(serverId);
      const waiting = before?.waiting ?? [];
      // What has just ended elsewhere is told in the new record: nobody has
      // seen it yet. Where a removal was lost the new change does not go on
      const ended = (before?.leftOut ?? []).filter(
        (l) =>
          earlier?.waiting.includes(l.channelId) &&
          (!wanted.has(l.channelId) || (l.stillReading?.length ?? 0) > 0),
      );
      for (const l of ended) wanted.delete(l.channelId);
      const batch: StoredBatch = {
        v: 1,
        kind,
        done: [],
        waiting: [...waiting],
        versions: only(before?.versions ?? {}, waiting),
        missing: only(before?.missing ?? {}, waiting),
        removed: only(before?.removed ?? {}, waiting),
        leftOut: [
          ...ended,
          ...[...wanted].map((channelId) =>
            leftOutEntry(channelId, "not_made"),
          ),
        ],
        settleAfter: (before?.settleAfter ?? []).filter((id) =>
          waiting.includes(id),
        ),
      };
      const unchanged: string[] = [];
      const approved = new Set<string>();
      let released = false;
      let stopped: unknown = null;
      // Twice at most: once more without the people the server refused
      for (let round = 0; round < 2 && wanted.size > 0; round++) {
        const again = new Set<string>();
        await withBatchChannels(
          this.#ops,
          this.#port,
          [...wanted],
          async (held, busy) => {
            for (const id of busy) {
              // Held by another change, or not loaded in the app at all
              leaveOut(
                batch,
                id,
                this.#port.channelInfo(id) ? "busy" : "cant_check",
              );
            }
            const ready: Ready[] = [];
            for (const channel of held) {
              const one = await this.#prepare(
                serverId,
                channel,
                batch,
                work,
                reason,
                () => (released = true),
              );
              if (one === "unchanged") {
                unchanged.push(channel.channelId);
                if (whyLeftOut(batch, channel.channelId) === "not_made") {
                  takeIn(batch, channel.channelId);
                }
              } else if (one !== null) ready.push(one);
            }
            if (reason === null && ready.some((r) => r.removes)) {
              const needed = failure("reason_required");
              // Later on the first round's lists are out already
              if (round === 0) throw needed;
              stopped = needed;
            }
            // From the first dialog on it is known who was asked about
            for (const r of ready) {
              leaveOut(batch, r.channel.channelId, "not_made");
            }
            this.#keep(serverId, batch);
            const signed: BatchChannel[] = [];
            for (
              let i = 0;
              i < ready.length && stopped === null;
              i += SERVER_BATCH_MAX_CHANNELS
            ) {
              stopped = await this.#sign(
                serverId,
                ready.slice(i, i + SERVER_BATCH_MAX_CHANNELS),
                work.request,
                batch,
                (r, list) => {
                  const id = r.channel.channelId;
                  const names = signedSeats(list);
                  const extra = names?.filter((u) => !r.seats.includes(u));
                  if (names === null || (extra && extra.length > 0)) {
                    // Not what was asked for: never stored, never sent
                    leaveOut(batch, id, "cant_check", extra);
                    return;
                  }
                  // The reason always: whether the server wants one is known
                  // only once the list is there
                  r.channel.store(list, r.base, {
                    ownerDevices: kind === "authority",
                    reason,
                  });
                  signed.push(r.channel);
                  approved.add(id);
                  takeIn(batch, id);
                  batch.done = batch.done.filter((d) => d !== id);
                  if (!batch.waiting.includes(id)) batch.waiting.push(id);
                  batch.versions[id] = list.version;
                  batch.missing[id] = [
                    ...r.missing,
                    ...r.seats.filter((u) => !names.includes(u)),
                  ];
                  batch.removed[id] = r.base.seats.filter(
                    (u) => !names.includes(u),
                  );
                  this.#keep(serverId, batch);
                },
              );
            }
            if (nativeErrorIn(stopped)?.type === "declined") {
              for (const { channel } of ready) {
                if (whyLeftOut(batch, channel.channelId) === "not_made") {
                  leaveOut(batch, channel.channelId, "not_approved");
                }
              }
              this.#keep(serverId, batch);
            }
            await this.#send(serverId, batch, signed, (channelId) => {
              if (round === 0) again.add(channelId);
            });
          },
        );
        if (stopped !== null) break;
        wanted.clear();
        for (const id of again) {
          wanted.add(id);
          leaveOut(batch, id, "not_made");
        }
      }
      await this.#settleAfter(serverId, batch);
      this.#keep(serverId, batch);
      // One the server refused is not a change; one without some people is
      const some = [...approved].some(
        (id) =>
          batch.done.includes(id) ||
          batch.waiting.includes(id) ||
          whyLeftOut(batch, id) === "incomplete",
      );
      return {
        progress: toProgress(serverId, batch),
        unchanged,
        stopped,
        changed: some ? "some" : released ? "released" : "nothing",
      };
    } finally {
      this.#running.delete(serverId);
    }
  }

  /** Reads one channel and works out its next list; null: left out. */
  async #prepare(
    serverId: string,
    channel: BatchChannel,
    batch: StoredBatch,
    work: {
      leftOut: (
        n: TextChannelState | null,
        serverId: string,
      ) => ServerLeftOutReason | null;
      settleFirst: boolean;
      next: (channelId: string, held: readonly string[]) => string[] | null;
    },
    reason: string | null,
    /** People the server let go are taken off, before the owner is asked. */
    releasing: () => void,
  ): Promise<Ready | "unchanged" | null> {
    const { channelId } = channel;
    try {
      if (
        batch.waiting.includes(channelId) &&
        !(await this.#settleEarlier(channel, batch, reason))
      ) {
        return null;
      }
      const n = await this.#port.invoke("e2ee_text_state", { channelId });
      const why = work.leftOut(n, serverId);
      if (why !== null) {
        leaveOut(batch, channelId, why);
        return null;
      }
      if (n.owner_signer === "removed") batch.settleAfter.push(channelId);
      let base = await channel.base(reason);
      const kept = this.#kept(channelId, base);
      if (kept === null) {
        leaveOut(batch, channelId, "cant_check");
        return null;
      }
      let held = base.seats;
      if (kept.length < held.length) {
        if (work.settleFirst) {
          releasing();
          await channel.leaveOut(kept);
          base = await channel.base();
        }
        held = base.seats.filter((id) => kept.includes(id));
      }
      const seats = work.next(channelId, held);
      if (seats === null) return "unchanged";
      const refused = this.#refusedNow(channelId, base);
      const next = seats.filter((id) => !refused.includes(id));
      const missing = seats.filter((id) => refused.includes(id));
      if (work.settleFirst && changedSeats(held, delta(held, next)) === null) {
        if (missing.length === 0) return "unchanged";
        leaveOut(batch, channelId, "incomplete", missing);
        return null;
      }
      return {
        channel,
        base,
        seats: next,
        missing,
        signerRemoved: n.owner_signer === "removed",
        removes: held.some((id) => !next.includes(id)),
      };
    } catch (err) {
      leaveOut(batch, channelId, leftOutBy(err));
      return null;
    }
  }

  /**
   * A channel whose list of an earlier batch still waits: asked about once
   * more. False: the new change does not go on there. Either there is still no
   * answer, that list goes on, and the change stays "not made"; or another
   * list was first and someone the owner had taken off still has a seat.
   */
  async #settleEarlier(
    channel: BatchChannel,
    batch: StoredBatch,
    reason: string | null,
  ): Promise<boolean> {
    const { channelId } = channel;
    try {
      await channel.base(reason);
    } catch {
      if (batchListStored(this.#port, channelId)) return false;
    }
    if (await this.#isOurs(channelId, batch.versions[channelId])) {
      landed(batch, channelId);
      return true;
    }
    const lost = await this.#lost(channel, batch);
    drop(batch, channelId);
    if (lost.length === 0) return true;
    leaveOut(batch, channelId, "moved", [], lost);
    return false;
  }

  /**
   * Where the list signed here did not come in: whom the owner had taken off
   * with it and who is still named there. Where that can't be read, all of them:
   * better looked at once more than taken for done.
   */
  async #lost(channel: BatchChannel, batch: StoredBatch): Promise<string[]> {
    const removed = batch.removed[channel.channelId] ?? [];
    if (removed.length === 0) return [];
    try {
      const { seats } = await channel.base();
      return removed.filter((id) => seats.includes(id));
    } catch {
      return removed;
    }
  }

  #kept(channelId: string, base: BatchBase): string[] | null {
    return this.#server.keptSeats(
      base.seats,
      base.snapshot,
      this.#refusedNow(channelId, base),
    );
  }

  /**
   * People the server refused in the channel's list, as long as they have no
   * seat there. With one the refusal is over; that they are still named by
   * the list held here says nothing.
   */
  #refusedNow(channelId: string, base: BatchBase): string[] {
    const refused = this.#refused.get(channelId);
    if (refused === undefined) return [];
    const { seats } = base.snapshot;
    for (const seat of Array.isArray(seats) ? (seats as unknown[]) : []) {
      if (isRecord(seat) && typeof seat.user_id === "string") {
        refused.delete(seat.user_id);
      }
    }
    return [...refused];
  }

  /**
   * Has native sign `ready`, leaving out what it refuses by name and halving
   * what the dialog can't show at once (one more dialog each). Answers why it
   * ended early, or null.
   */
  async #sign(
    serverId: string,
    ready: Ready[],
    request: (parts: ServerSeatChange[]) => ServerSignRequest,
    batch: StoredBatch,
    store: (r: Ready, list: SignedSeatList) => void,
  ): Promise<unknown> {
    let left = ready;
    while (left.length > 0) {
      let signed: ServerSigned[];
      try {
        signed = await this.#server.invoke("e2ee_text_server_seats_sign", {
          serverId,
          request: request(
            left.map((r) => ({
              channel_id: r.channel.channelId,
              seats: r.seats,
              server_list: r.base.list,
            })),
          ),
          ...this.#names(
            serverId,
            left.map((r) => r.channel.channelId),
            left.flatMap((r) => [...r.seats, ...r.base.seats]),
          ),
        });
      } catch (err) {
        const why = batchRefusal(err);
        if (why.kind === "leave_out") {
          const next = left.filter(
            (r) => r.channel.channelId !== why.channelId,
          );
          // Named a channel that was not asked about: no progress that way
          if (next.length === left.length) return err;
          const signerRemoved = left.some(
            (r) => r.channel.channelId === why.channelId && r.signerRemoved,
          );
          leaveOut(
            batch,
            why.channelId,
            repairRefusal(err, why.why, signerRemoved),
          );
          left = next;
          continue;
        }
        if (why.kind === "split" && left.length > 1) {
          const half = Math.ceil(left.length / 2);
          return (
            (await this.#sign(
              serverId,
              left.slice(0, half),
              request,
              batch,
              store,
            )) ?? this.#sign(serverId, left.slice(half), request, batch, store)
          );
        }
        return err;
      }
      let broken: unknown = null;
      for (const r of left) {
        const list = signed.find(
          (s) => s.channel_id === r.channel.channelId,
        )?.signed;
        try {
          if (list === undefined) throw failure("publish_refused");
          store(r, list);
        } catch (err) {
          // Not stored, so never sent: the list is as if not signed
          leaveOut(batch, r.channel.channelId, "cant_check");
          broken = err;
        }
      }
      return broken;
    }
    return null;
  }

  /** Sends the stored lists, a few at a time; each by itself. */
  async #send(
    serverId: string,
    batch: StoredBatch,
    channels: readonly BatchChannel[],
    refusedPeople: (channelId: string) => void,
    reasonFor: (channelId: string) => string | null = () => null,
  ): Promise<void> {
    const queue = [...channels];
    const worker = async () => {
      for (let c = queue.shift(); c !== undefined; c = queue.shift()) {
        const id = c.channelId;
        try {
          await c.sendStored(reasonFor(id));
          landed(batch, id);
        } catch (err) {
          // Still stored: no answer yet, sent again by `resume`. Else it is
          // over: landed and not followed here, or refused.
          if (!batchListStored(this.#port, id)) {
            const users = removedUsers(err);
            const lost = await this.#lost(c, batch);
            drop(batch, id);
            leaveOut(batch, id, leftOutBy(err), users, lost);
            if (users.length > 0) {
              const known = this.#refused.get(id) ?? new Set();
              for (const u of users) known.add(u);
              this.#refused.set(id, known);
              refusedPeople(id);
            }
          }
        }
        this.#keep(serverId, batch);
      }
    };
    await Promise.all(Array.from({ length: PUBLISH_WIDTH }, worker));
  }

  /** `resume`'s half of `#batch`. */
  async #publish(
    serverId: string,
    batch: StoredBatch,
    reasonFor: (channelId: string) => string | null,
  ): Promise<void> {
    if (batch.waiting.length > 0) {
      await withBatchChannels(
        this.#ops,
        this.#port,
        batch.waiting,
        async (held) => {
          const waiting: BatchChannel[] = [];
          for (const c of held) {
            const id = c.channelId;
            if (batchListStored(this.#port, id)) waiting.push(c);
            // Another flow of the channel has settled it meanwhile
            else if (await this.#isOurs(id, batch.versions[id])) {
              landed(batch, id);
            } else {
              const lost = await this.#lost(c, batch);
              drop(batch, id);
              leaveOut(batch, id, "moved", [], lost);
            }
          }
          await this.#send(
            serverId,
            batch,
            waiting,
            () => undefined,
            reasonFor,
          );
        },
      );
    }
    await this.#settleAfter(serverId, batch);
    this.#keep(serverId, batch);
  }

  /** Whether the list held for a channel is the one signed here. */
  async #isOurs(channelId: string, version: number | undefined) {
    try {
      const n = await this.#port.invoke("e2ee_text_state", { channelId });
      return (
        n?.seat_list?.version === version &&
        n?.seat_list?.signer_device_id === this.#port.selfDeviceId
      );
    } catch {
      return false;
    }
  }

  /** After a repair: who the server released there is taken off now. */
  async #settleAfter(serverId: string, batch: StoredBatch): Promise<void> {
    const due = batch.settleAfter.filter((id) => !batch.waiting.includes(id));
    if (due.length === 0) return;
    batch.settleAfter = batch.settleAfter.filter((id) => !due.includes(id));
    await this.#settle(serverId, due, false);
  }

  /**
   * Takes people the server released off the lists, without a dialog. A
   * channel that needs its repair first is passed over. Never rejects.
   *
   * `removed`: whom the owner has just removed from the server. That is kept,
   * so they are named until they are off every list, whatever the server says.
   * Each list is looked at once more afterwards: a channel that still names
   * someone who is out is in the answer (`stillReading`). So is, without
   * `removed`, a channel asked for by name where nobody was taken off.
   */
  settleRemovals(
    serverId: string,
    channelIds?: readonly string[],
    removed: readonly string[] = [],
  ): Promise<ServerLeftOut[]> {
    if (removed.length > 0) {
      this.#noteRemoved(serverId, removed);
      this.#server.readMembers(serverId);
    }
    return this.#settle(
      serverId,
      channelIds ?? this.#server.channelIds(serverId),
      channelIds !== undefined && removed.length === 0,
    );
  }

  async #settle(
    serverId: string,
    channelIds: readonly string[],
    expected: boolean,
  ): Promise<ServerLeftOut[]> {
    const out: ServerLeftOut[] = [];
    await withBatchChannels(
      this.#ops,
      this.#port,
      channelIds,
      async (held, busy) => {
        for (const channelId of busy) out.push({ channelId, why: "busy" });
        for (const channel of held) {
          const { channelId } = channel;
          try {
            const n = await this.#port.invoke("e2ee_text_state", { channelId });
            const why = seatsLeftOut(n, serverId);
            if (why !== null) {
              out.push({ channelId, why });
              continue;
            }
            const base = await channel.base();
            const kept = this.#kept(channelId, base);
            if (kept === null) {
              out.push({ channelId, why: "cant_check" });
              continue;
            }
            const some = kept.length < base.seats.length;
            if (some) await channel.leaveOut(kept);
            // By the list held now, not by what the server said
            const now = some
              ? await this.#port.invoke("e2ee_text_state", { channelId })
              : n;
            const names = now?.seat_list?.seats ?? base.seats;
            const still = names.filter(this.#isOut(serverId));
            if (still.length > 0 || (expected && !some)) {
              out.push(leftOutEntry(channelId, "still_listed", [], still));
            }
          } catch (err) {
            out.push({ channelId, why: leftOutBy(err) });
          }
        }
      },
    );
    return out;
  }

  /**
   * Whether someone is out of the server: no member by a complete list, or
   * removed by this device's owner and not seen to join again. The server's
   * word about their seats has no part in it. Never this account.
   */
  #isOut(serverId: string): (userId: string) => boolean {
    const members = this.#server.members(serverId);
    const removed = this.#removed(serverId);
    return (userId) => {
      if (userId === this.#port.selfUserId) return false;
      if (members !== null && !members.has(userId)) return true;
      const then = removed[userId];
      if (then === undefined) return false;
      const joined = members?.get(userId) ?? null;
      return joined === null || joined <= then;
    };
  }

  /** People the owner removed from the server here, and up to when they had joined. */
  #removed(serverId: string): Record<string, number> {
    const raw = this.#port.store.get(
      this.#key(SERVER_REMOVED_KEY_PREFIX, serverId),
    );
    try {
      const v: unknown = JSON.parse(raw ?? "{}");
      return Object.fromEntries(
        Object.entries(isRecord(v) ? v : {}).filter(
          (e): e is [string, number] => typeof e[1] === "number",
        ),
      );
    } catch {
      return {};
    }
  }

  #keepRemoved(serverId: string, removed: Record<string, number>): void {
    const key = this.#key(SERVER_REMOVED_KEY_PREFIX, serverId);
    if (Object.keys(removed).length === 0) this.#port.store.delete(key);
    else if (!this.#port.store.set(key, JSON.stringify(removed))) {
      this.#port.log("warn", "[protected] removal record not stored", {
        count: Object.keys(removed).length,
      });
    }
  }

  #noteRemoved(serverId: string, userIds: readonly string[]): void {
    const members = this.#server.members(serverId);
    const removed = this.#removed(serverId);
    for (const id of userIds) {
      // The server's own time where it is known: two clocks may differ
      const joined = members?.get(id);
      removed[id] =
        typeof joined === "number" && Number.isFinite(joined)
          ? joined
          : this.#port.now();
    }
    this.#keepRemoved(serverId, removed);
  }

  #wantedAgain(serverId: string, userIds: readonly string[]): void {
    const removed = this.#removed(serverId);
    const known = userIds.filter((id) => id in removed);
    if (known.length === 0) return;
    for (const id of known) delete removed[id];
    this.#keepRemoved(serverId, removed);
  }

  /**
   * Whom the signed lists still name though they have no seat any more or are
   * out of the server. Read from the lists themselves, so it is there after a
   * restart too. Reactive. The retry is `settleRemovals` with the channels
   * that have `userIds`.
   *
   * It only shows: what is taken off is decided by a new reading.
   */
  removalsOwed(serverId: string): ServerRemovalsOwed {
    const self = this.#port.selfUserId;
    const out = this.#isOut(serverId);
    const channels: ServerRemovalOwed[] = [];
    const unread: string[] = [];
    for (const { channelId, list, seats, told } of this.#server.listsOf(
      serverId,
    )) {
      if (list === null) {
        // Where no list was ever stored nobody can be left on one
        if (told?.list_version !== null) unread.push(channelId);
        continue;
      }
      // An answer about another list would name people just added or gone
      const same = seats?.list?.version === list.version ? seats : null;
      const seated = new Set(same?.seats.map((s) => s.user_id));
      const kept =
        same &&
        this.#server.keptSeats(
          list.seats,
          { ...same },
          [...(this.#refused.get(channelId) ?? [])].filter(
            (id) => !seated.has(id),
          ),
        );
      if (kept === null) unread.push(channelId);
      // The snapshot may be newer than the answer about the seats
      const removals =
        told?.list_version === list.version ? told.pending_removals : null;
      const pending = new Set(removals?.map((r) => r.user_id));
      const gone = (id: string) =>
        kept === null || seated.has(id) ? pending.has(id) : !kept.includes(id);
      const others = list.seats.filter((id) => id !== self);
      const userIds = others.filter(gone);
      const byDialog = others.filter(
        (id) => !gone(id) && (out(id) || (kept !== null && !seated.has(id))),
      );
      if (userIds.length + byDialog.length > 0) {
        channels.push({ channelId, userIds, byDialog });
      }
    }
    return { channels, unread };
  }

  /** Has what `removalsOwed` goes by read; for a page that opens. */
  readRemovals(serverId: string): void {
    this.#server.readMembers(serverId);
    const { unread } = this.removalsOwed(serverId);
    if (unread.length > 0) this.#server.readAgain(unread);
  }

  // -------------------------------------------------------------------------
  // A new channel
  // -------------------------------------------------------------------------

  /**
   * Creates a protected text channel with its first list. The list and the
   * whole request are stored before they are sent; a repeat sends the same.
   * Resolves with the channel's id once the server has it.
   */
  async createChannel(serverId: string, channel: NewChannel): Promise<string> {
    if (!this.#server.offered(serverId)) throw failure("not_offered");
    if (this.#running.has(serverId)) throw failure("batch_running");
    this.#running.add(serverId);
    try {
      await this.#resumeStored(serverId);
      if (this.#storedCreate(serverId) !== null) {
        throw failure("create_waiting");
      }
      // A device that has not heard that it was removed would sign a channel
      // nobody accepts
      for (const id of this.#server.channelIds(serverId)) {
        await this.#ops.refresh(id, "commit");
      }
      await this.#untilCaughtUp(serverId);
      const reserved = await this.#port.api(
        "POST",
        `/servers/${serverId}/protected_channels/reserve`,
      );
      const channelId = isRecord(reserved.body)
        ? reserved.body.channel_id
        : null;
      if (reserved.status !== 200 || typeof channelId !== "string") {
        throw serverFailure(reserved);
      }
      const seats = [...new Set([this.#port.selfUserId, ...channel.seats])];
      const names = this.#names(serverId, [], seats);
      const [first] = await this.#server.invoke("e2ee_text_server_seats_sign", {
        serverId,
        request: {
          kind: "genesis",
          channel_id: channelId,
          seats,
          device_cap: channel.deviceCap,
          owner_devices: [...channel.ownerDevices],
          history: channel.history,
          first_channel: channel.firstChannel,
        },
        ...names,
        channelNames: [{ channel_id: channelId, name: channel.name }],
      });
      const signed = first?.channel_id === channelId ? first.signed : null;
      if (
        !signed ||
        signed.version !== 1 ||
        signed.signer_user_id !== this.#port.selfUserId ||
        signed.signer_device_id !== this.#port.selfDeviceId
      ) {
        throw failure("protect_failed");
      }
      const entry: StoredCreate = {
        v: 1,
        channelId,
        body: {
          channel_id: channelId,
          name: channel.name,
          ...(channel.description !== undefined
            ? { description: channel.description }
            : {}),
          ...(channel.nsfw === true ? { nsfw: true } : {}),
          protect: {
            seat_list: {
              body: signed.body,
              signature: signed.signature,
              signer_device_id: signed.signer_device_id,
              ...(signed.authority ? { authority: signed.authority } : {}),
            },
          },
        },
      };
      const key = this.#key(SERVER_CREATE_KEY_PREFIX, serverId);
      const raw = JSON.stringify(entry);
      this.#port.store.set(key, raw);
      if (this.#port.store.get(key) !== raw) {
        throw failure("publish_not_persisted");
      }
      await this.#sendCreate(serverId, entry);
      return channelId;
    } finally {
      this.#running.delete(serverId);
    }
  }

  /** Rejects unless this device is up to date in the whole server. */
  async #untilCaughtUp(serverId: string): Promise<void> {
    for (let i = 0; ; i++) {
      const snapshot = this.#server.snapshotOf(serverId);
      const now = this.#port.now();
      // What stays unreadable there can't be compared, and holds nothing up
      const unchecked = this.#unchecked(serverId, snapshot, now);
      const caughtUp =
        snapshot !== undefined &&
        snapshotFresh(snapshot, now) &&
        snapshot.unreadable.size === unchecked.length &&
        [...snapshot.channels.values()].every(
          (c) =>
            !c.self_seated ||
            unchecked.includes(c.channel_id) ||
            this.#caughtUp(c.channel_id, snapshot),
        );
      if (caughtUp) return;
      if (i >= CAUGHT_UP_WAITS) throw failure("not_caught_up");
      await this.#pause(CAUGHT_UP_WAIT_MS);
    }
  }

  #unchecked(
    serverId: string,
    snapshot: ServerSnapshot | undefined,
    now: number,
  ): string[] {
    const unreadableSince = this.#server.unreadableSince(serverId);
    return ownerConfirmUnchecked({ snapshot, unreadableSince }, now);
  }

  /** Whether the creation of a channel has no answer yet. */
  createWaiting(serverId: string): string | null {
    return this.#storedCreate(serverId)?.channelId ?? null;
  }

  /** Sends the stored creation once and settles what the answer says. */
  async #sendCreate(serverId: string, entry: StoredCreate): Promise<void> {
    const over = (created: boolean) => {
      this.#port.store.delete(this.#key(SERVER_CREATE_KEY_PREFIX, serverId));
      this.#onProgress({
        serverId,
        kind: "genesis",
        done: created ? [entry.channelId] : [],
        waiting: [],
        leftOut: created
          ? []
          : [{ channelId: entry.channelId, why: "refused" }],
        total: 1,
      });
    };
    const repeat = entry.sent === true;
    if (!repeat) {
      this.#port.store.set(
        this.#key(SERVER_CREATE_KEY_PREFIX, serverId),
        JSON.stringify({ ...entry, sent: true } satisfies StoredCreate),
      );
    }
    let answer;
    try {
      answer = await this.#port.api(
        "POST",
        `/servers/${serverId}/protected_channels`,
        entry.body,
      );
    } catch {
      throw { source: "transport" } satisfies TextFlowFailure;
    }
    if (answer.status >= 200 && answer.status < 300) {
      over(true);
    } else if (answer.status === 429 || answer.status >= 500) {
      throw serverFailure(answer);
    } else {
      // A refusal of a repeat may hide that the first one landed
      let there = await this.#createdAnyway(serverId, entry.channelId);
      if (there === false && repeat) {
        // The first one may still be on its way in the server
        await this.#pause(RECOVERY_END_DELAY_MS);
        there = await this.#createdAnyway(serverId, entry.channelId);
      }
      if (there === null) throw serverFailure(answer);
      over(there);
      if (!there) throw serverFailure(answer);
    }
    // Known to native as this server's before its first list is judged; the
    // refresh then verifies that list and makes the group
    await this.#server.tellNative(serverId, entry.channelId);
    this.#ops.refresh(entry.channelId, "background").catch(() => undefined);
  }

  /** Whether the server has the channel; null: not known. */
  async #createdAnyway(
    serverId: string,
    channelId: string,
  ): Promise<boolean | null> {
    try {
      const r = await this.#port.api(
        "GET",
        `/servers/${serverId}/protected_state`,
      );
      if (r.status !== 200 || !isRecord(r.body)) return null;
      const { channels, unreadable_channels: unreadable } = r.body;
      if (Array.isArray(unreadable) && unreadable.includes(channelId)) {
        return true;
      }
      if (Array.isArray(channels)) {
        return channels.some((c) => isRecord(c) && c.channel_id === channelId);
      }
      // Left out for someone without any seat there, as an owner is before
      // the first channel. Creating one seats them in the same step, so
      // without a seat it isn't there. A seat that can't be read is an error.
      const unseated =
        channels === undefined &&
        r.body.mode === "protected" &&
        r.body.self_seated === false;
      return unseated ? false : null;
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Accepting an owner device in the whole server
  // -------------------------------------------------------------------------

  /**
   * Whether the confirmation can be offered, and the channels the server
   * can't read, for the person to be told of before.
   */
  confirmState(
    serverId: string,
    unknown: readonly UnknownOwner[],
  ): { hold: OwnerConfirmHold | null; unchecked: string[] } {
    const now = this.#port.now();
    const snapshot = this.#server.snapshotOf(serverId);
    return {
      hold: ownerConfirmHold(
        {
          snapshot,
          fresh: snapshotFresh(snapshot, now),
          unknown,
          caughtUp: (id) => this.#caughtUp(id, snapshot),
          unreadableSince: this.#server.unreadableSince(serverId),
        },
        now,
      ),
      unchecked: this.#unchecked(serverId, snapshot, now),
    };
  }

  /**
   * The one confirmation for a server. Refused with `owner_confirm_<why>`
   * until everything `ownerConfirmHold` asks for is so.
   */
  async confirmOwner(
    serverId: string,
    unknown: readonly UnknownOwner[],
  ): Promise<OwnerConfirmResult> {
    const { hold, unchecked } = this.confirmState(serverId, unknown);
    if (hold !== null) throw failure(`owner_confirm_${hold}`);
    const answer = await this.#server.invoke("e2ee_text_server_owner_confirm", {
      serverId,
      ...this.#names(
        serverId,
        unknown.map((u) => u.channelId),
        [],
      ),
    });
    if (answer.compare_first) {
      return {
        kind: "compare_first",
        userId: answer.compare_first.user_id,
        deviceId: answer.compare_first.device_id,
      };
    }
    await Promise.allSettled(
      answer.settled.map((id) => this.#ops.refresh(id, "owner_confirmed")),
    );
    return {
      kind: "confirmed",
      settled: answer.settled,
      waiting: answer.waiting,
      unchecked,
    };
  }

  #caughtUp(channelId: string, snapshot: ServerSnapshot | undefined): boolean {
    const n = this.#ops.stateOf(channelId)?.native;
    const c = snapshot?.channels.get(channelId);
    if (!n || !c || n.state !== "active") return false;
    return (
      n.group_id === c.group_id &&
      c.epoch !== null &&
      n.epoch !== null &&
      n.epoch >= c.epoch &&
      c.list_version !== null &&
      n.seat_list !== null &&
      n.seat_list.version >= c.list_version
    );
  }

  // -------------------------------------------------------------------------
  // Small helpers
  // -------------------------------------------------------------------------

  #pause(ms: number): Promise<void> {
    return this.#port.sleep(ms, new AbortController().signal);
  }

  #names(
    serverId: string,
    channelIds: readonly string[],
    userIds: readonly string[],
  ): ServerDialogNames {
    const channelNames: ChannelName[] = channelIds.flatMap((id) => {
      const name = this.#server.channelName(id);
      return name === null ? [] : [{ channel_id: id, name }];
    });
    return {
      serverName: this.#server.serverName(serverId),
      channelNames,
      displayNames: this.#port.displayNames([
        ...new Set([this.#port.selfUserId, ...userIds]),
      ]),
      deviceNames: this.#server.deviceNames(),
    };
  }

  #key(prefix: string, serverId: string): string {
    return `${prefix}${this.#port.selfUserId}:${serverId}`;
  }

  #keep(serverId: string, batch: StoredBatch): void {
    const key = this.#key(SERVER_BATCH_KEY_PREFIX, serverId);
    if (!this.#port.store.set(key, JSON.stringify(batch))) {
      // Each list is stored under its channel; only the count is lost
      this.#port.log("warn", "[protected] batch record not stored", {
        count: batch.waiting.length,
      });
    }
    this.#onProgress(toProgress(serverId, batch));
  }

  #stored(serverId: string): StoredBatch | null {
    const raw = this.#port.store.get(
      this.#key(SERVER_BATCH_KEY_PREFIX, serverId),
    );
    if (raw === null) return null;
    try {
      const v: unknown = JSON.parse(raw);
      const ids = (x: unknown): string[] =>
        Array.isArray(x) ? x.filter((i) => typeof i === "string") : [];
      if (!isRecord(v) || (v.kind !== "seats" && v.kind !== "authority")) {
        return null;
      }
      return {
        v: 1,
        kind: v.kind,
        done: ids(v.done),
        waiting: ids(v.waiting),
        versions: Object.fromEntries(
          Object.entries(isRecord(v.versions) ? v.versions : {}).filter(
            (e): e is [string, number] => typeof e[1] === "number",
          ),
        ),
        missing: Object.fromEntries(
          Object.entries(isRecord(v.missing) ? v.missing : {}).map(
            ([id, users]) => [id, ids(users)],
          ),
        ),
        removed: Object.fromEntries(
          Object.entries(isRecord(v.removed) ? v.removed : {}).map(
            ([id, users]) => [id, ids(users)],
          ),
        ),
        leftOut: (Array.isArray(v.leftOut) ? v.leftOut : []).flatMap(
          (l: unknown) =>
            isRecord(l) &&
            typeof l.channelId === "string" &&
            (SERVER_LEFT_OUT_REASONS as readonly unknown[]).includes(l.why)
              ? [
                  leftOutEntry(
                    l.channelId,
                    l.why as ServerLeftOutReason,
                    ids(l.userIds),
                    ids(l.stillReading),
                  ),
                ]
              : [],
        ),
        settleAfter: ids(v.settleAfter),
      };
    } catch {
      return null;
    }
  }

  #storedCreate(serverId: string): StoredCreate | null {
    const raw = this.#port.store.get(
      this.#key(SERVER_CREATE_KEY_PREFIX, serverId),
    );
    if (raw === null) return null;
    try {
      const v: unknown = JSON.parse(raw);
      return isRecord(v) && typeof v.channelId === "string" && isRecord(v.body)
        ? {
            v: 1,
            channelId: v.channelId,
            body: v.body,
            ...(v.sent === true ? { sent: true as const } : {}),
          }
        : null;
    } catch {
      return null;
    }
  }
}

interface Ready {
  channel: BatchChannel;
  base: BatchBase;
  seats: string[];
  /** Asked for, and refused by the server before. */
  missing: string[];
  /** The held list's signer is an owner device that was removed. */
  signerRemoved: boolean;
  /** Someone still seated is taken off: the server wants a reason. */
  removes: boolean;
}

function delta(held: readonly string[], next: readonly string[]) {
  return {
    add: next.filter((id) => !held.includes(id)),
    remove: held.filter((id) => !next.includes(id)),
  };
}

/** The entries of `record` for these channels. */
function only<T>(
  record: Record<string, T>,
  channelIds: readonly string[],
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).filter(([id]) => channelIds.includes(id)),
  );
}

/** The list signed here is not on its way any more. */
function drop(batch: StoredBatch, channelId: string): void {
  batch.waiting = batch.waiting.filter((id) => id !== channelId);
  delete batch.versions[channelId];
  delete batch.missing[channelId];
  delete batch.removed[channelId];
}

/** The list signed here is in place: done, if everyone asked for is in it. */
function landed(batch: StoredBatch, channelId: string): void {
  const missing = batch.missing[channelId] ?? [];
  drop(batch, channelId);
  if (missing.length > 0) leaveOut(batch, channelId, "incomplete", missing);
  else if (!batch.done.includes(channelId)) batch.done.push(channelId);
}

const leftOutEntry = (
  channelId: string,
  why: ServerLeftOutReason,
  userIds: readonly string[] = [],
  stillReading: readonly string[] = [],
): ServerLeftOut => ({
  channelId,
  why,
  ...(userIds.length > 0 ? { userIds: [...userIds] } : {}),
  ...(stillReading.length > 0 ? { stillReading: [...stillReading] } : {}),
});

/** An earlier list of the channel that still waits is not touched by it. */
function leaveOut(
  batch: StoredBatch,
  channelId: string,
  why: ServerLeftOutReason,
  userIds: readonly string[] = [],
  stillReading: readonly string[] = [],
): void {
  takeIn(batch, channelId);
  batch.done = batch.done.filter((id) => id !== channelId);
  batch.leftOut.push(leftOutEntry(channelId, why, userIds, stillReading));
}

function takeIn(batch: StoredBatch, channelId: string): void {
  batch.leftOut = batch.leftOut.filter((l) => l.channelId !== channelId);
}

function whyLeftOut(batch: StoredBatch, channelId: string) {
  return batch.leftOut.find((l) => l.channelId === channelId)?.why;
}

function toProgress(serverId: string, b: StoredBatch): ServerBatchProgress {
  const all = [...b.done, ...b.waiting, ...b.leftOut.map((l) => l.channelId)];
  return {
    serverId,
    kind: b.kind,
    done: [...b.done],
    waiting: [...b.waiting],
    leftOut: [...b.leftOut],
    total: new Set(all).size,
  };
}

function serverFailure(r: { status: number; body: unknown }): TextFlowFailure {
  return {
    source: "server",
    status: r.status,
    type:
      isRecord(r.body) && typeof r.body.type === "string" ? r.body.type : null,
    body: r.body,
  };
}

/** The native error type of a stop, for a screen that maps it to words. */
export function stoppedBy(outcome: BatchOutcome): string | null {
  const type = nativeErrorIn(outcome.stopped)?.type;
  return typeof type === "string" ? type : null;
}
