/**
 * Timed (disappearing) and deletable encrypted messages: the webview's pure
 * half (`e2ee.ts` wires it to the native shell). Free of Solid, stoat.js and
 * the bridge so `node --test` can load it.
 *
 * The native core is the authority on everything here: who may receive a
 * timed message, when a row expires, what a delete removes. This module only
 * decides how to ASK (which command, which options), when to ask again (the
 * sweep scheduler), and how to read the answers.
 */
import { ulid } from "ulid";

import { ONE_SHOT_MAX } from "../common/lib/e2eeSizes.ts";

/** Shortest and longest timer the core takes, in seconds. */
export const EPH_TTL_MIN_S = 5;
export const EPH_TTL_MAX_S = 3600;

/** Capability bit 0, "ephemeral v1": delete, timed messages, receipts. */
export const FEATURE_EPHEMERAL_V1 = 1;

// ---- Send options -----------------------------------------------------------

/**
 * What one outbox entry sends with: its message id, made ONCE per entry
 * (`newMid`) so a retry names the same message, and the timer in whole
 * seconds when the message is a timed one.
 */
export type E2EESendOptions = { mid: string; ttlS?: number };

/** A message id for one outbox entry. Make it once and keep it. */
export function newMid(): string {
  return ulid();
}

/** Whether `value` has the shape the core takes as a message id. */
export function isMid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value);
}

/** Whether `value` is a timer the core takes. */
export function isTtl(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= EPH_TTL_MIN_S &&
    value <= EPH_TTL_MAX_S
  );
}

/**
 * Where the options ride on the `sendMessage` data object. A symbol, and
 * never enumerable: `Channel.sendMessage` hands the adapter the object
 * itself, but copies the rest of it into the plain request when the adapter
 * did not send it. Nothing about a timer may reach that request.
 */
const SEND_OPTIONS = Symbol.for("sloga.e2ee.sendOptions");

/** Attach `options` to the data object given to `channel.sendMessage`. */
export function attachE2EESendOptions<T extends object>(
  data: T,
  options: E2EESendOptions,
): T {
  Object.defineProperty(data, SEND_OPTIONS, {
    value: Object.freeze({ ...options }),
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return data;
}

/**
 * The options attached to `data`. `"invalid"` is anything attached that is
 * not exactly usable: a caller that lost its timer must never get an
 * ordinary send. With nothing attached there is no timer.
 */
export function readE2EESendOptions(
  data: unknown,
): E2EESendOptions | "none" | "invalid" {
  if (typeof data !== "object" || data === null) return "none";
  const raw = (data as Record<symbol, unknown>)[SEND_OPTIONS];
  if (raw === undefined) return "none";
  if (typeof raw !== "object" || raw === null) return "invalid";
  const { mid, ttlS } = raw as { mid?: unknown; ttlS?: unknown };
  if (!isMid(mid)) return "invalid";
  if (ttlS === undefined) return { mid };
  return isTtl(ttlS) ? { mid, ttlS } : "invalid";
}

/** The core's strict `options` argument: both keys always present. */
export function nativeSendOptions(options: E2EESendOptions): {
  mid: string;
  eph: { ttl_s: number } | null;
} {
  return {
    mid: options.mid,
    eph: options.ttlS === undefined ? null : { ttl_s: options.ttlS },
  };
}

// ---- What this shell can do --------------------------------------------------

/**
 * Whether this native shell has the ephemeral commands. They ship together,
 * so one answer holds for all of them, and it cannot change under a page.
 */
export type EphemeralShell = "present" | "missing" | "unknown";

/**
 * A shell built before the command. Every shell says it differently: Tauri
 * rejects with a string ("Command e2ee_x not found", or an ACL "not
 * allowed"), Electron with `invalid_argument{command}` (or a TypeError from
 * a native module without the method), Android and iOS with
 * `invalid_argument{name}`, a Capacitor plugin with `UNIMPLEMENTED`. None of
 * the ephemeral commands takes an argument called `name` or `command`.
 */
export function isUnknownCommand(command: string, error: unknown): boolean {
  if (typeof error === "string") return unknownText(command, error);
  if (typeof error !== "object" || error === null) return false;
  const shape = error as {
    type?: unknown;
    field?: unknown;
    code?: unknown;
    message?: unknown;
  };
  if (shape.type === "invalid_argument") {
    return shape.field === "command" || shape.field === "name";
  }
  if (typeof shape.type === "string") return false;
  if (shape.code === "UNIMPLEMENTED") return true;
  return (
    typeof shape.message === "string" && unknownText(command, shape.message)
  );
}

function unknownText(command: string, text: string): boolean {
  if (/is not a function/i.test(text)) return true;
  if (/not implemented|unimplemented/i.test(text)) return true;
  return text.includes(command) && /not found|not allowed/i.test(text);
}

/** Whether a native rejection is the core's own typed error. */
export function isTypedError(
  error: unknown,
): error is { type: string; field?: unknown; device_ids?: unknown } {
  return (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { type?: unknown }).type === "string"
  );
}

// ---- Sweeping ----------------------------------------------------------------

/**
 * Commands after which the core may hold rows it removed and nobody has
 * reported yet (or a deadline nobody knows): every send, history read,
 * reconcile, pinned bundle, accepted identity change and decrypt, whether or
 * not it succeeded. The bridge's one native entry asks for a sweep after
 * each of them, so no call site can forget.
 */
export const SWEEP_AFTER: ReadonlySet<string> = new Set([
  "e2ee_accept_identity_change",
  "e2ee_add_group_member",
  "e2ee_decrypt",
  "e2ee_delete_for_everyone",
  "e2ee_delete_messages",
  "e2ee_device_removed",
  "e2ee_downgrade",
  "e2ee_enable_group",
  "e2ee_encrypt",
  "e2ee_encrypt_group",
  "e2ee_encrypt_group_with",
  "e2ee_encrypt_with",
  "e2ee_group_reconcile",
  "e2ee_history",
  "e2ee_notify_downgrade",
  "e2ee_pin_call_identities",
  "e2ee_reconcile_devices",
  "e2ee_resend_downgrade",
]);

/**
 * What one sweep said. `failed` is retried; `missing` ends the sweeping;
 * `skipped` was not asked (no encryption here yet) and counts as never tried.
 */
export type SweepAnswer =
  | { kind: "ok"; nextDeadlineMs: number | null }
  | { kind: "skipped" }
  | { kind: "missing" }
  | { kind: "failed" };

/** Requests inside this long make one sweep. */
export const SWEEP_COALESCE_MS = 100;
/** The scheduler never waits less than this between timer sweeps. */
export const SWEEP_FLOOR_MS = 1_000;
/** Longest floor, for a deadline in the past the core keeps repeating. */
export const SWEEP_FLOOR_MAX_MS = 30_000;
/**
 * Longest single wait. `setTimeout` fires at once past 2^31-1 ms, and a
 * suspended machine does not count the time away, so a far deadline is
 * walked up to in steps.
 */
export const SWEEP_MAX_WAIT_MS = 10 * 60_000;
/** Wait after a failed sweep, doubled up to the second value. */
export const SWEEP_RETRY_MS = 5_000;
export const SWEEP_RETRY_MAX_MS = 5 * 60_000;

export interface SchedulerPorts {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** One `e2ee_sweep`. Never rejects. */
  sweep(): Promise<SweepAnswer>;
  /**
   * Just before a sweep: the one moment a sender's own expired file may be
   * released (`OwnBlobs.takeDue`).
   */
  beforeSweep(now: number): void;
  /** Noted rows whose time had come when a sweep succeeded. */
  expired(ids: string[]): void;
}

/**
 * The app's one expiry timer (main window only; chat windows are drawn by
 * main). It waits for the earliest of the core's next deadline and every
 * `expires_at` seen, and sweeps on request, coalesced.
 *
 * Nothing here decides that a row expired: a timer that fires early, late or
 * after a clock step only asks the core again.
 */
export class ExpiryScheduler {
  #ports: SchedulerPorts;
  #seen = new Map<string, number>();
  #nativeDeadline: number | null = null;
  #timer: unknown = null;
  #pending: unknown = null;
  #running: Promise<void> | null = null;
  #again = false;
  #failures = 0;
  #stuck = 0;
  #attempted = false;
  #off = false;

  constructor(ports: SchedulerPorts) {
    this.#ports = ports;
  }

  /** A row with a timer came into view. */
  note(id: string, expiresAt: number): void {
    if (this.#off || !Number.isFinite(expiresAt) || expiresAt <= 0) return;
    if (this.#seen.get(id) === expiresAt) return;
    this.#seen.set(id, expiresAt);
    if (!this.#running && this.#failures === 0) this.#arm();
  }

  /** The row is gone, or is no longer timed. */
  forget(id: string): void {
    this.#seen.delete(id);
  }

  /** Ask for a sweep soon. A burst of requests makes one. */
  request(): void {
    if (this.#off) return;
    if (this.#running) {
      this.#again = true;
      return;
    }
    if (this.#pending !== null) return;
    this.#pending = this.#ports.setTimer(() => {
      this.#pending = null;
      void this.runNow();
    }, SWEEP_COALESCE_MS);
  }

  /** Request the first sweep if none was ever tried. */
  ensureAttempted(): void {
    if (!this.#attempted) this.request();
  }

  /** Sweep now, or join the one running. Resolves when it has settled. */
  runNow(): Promise<void> {
    if (this.#off) return Promise.resolve();
    this.#running ??= this.#run().finally(() => {
      this.#running = null;
      if (!this.#again) return;
      this.#again = false;
      this.request();
    });
    return this.#running;
  }

  async #run(): Promise<void> {
    this.#clear();
    const now = this.#ports.now();
    try {
      this.#ports.beforeSweep(now);
    } catch {
      // Releasing a file is best effort; the sweep is not.
    }

    let answer: SweepAnswer;
    try {
      answer = await this.#ports.sweep();
    } catch {
      answer = { kind: "failed" };
    }
    if (this.#off || answer.kind === "skipped") return;
    this.#attempted = true;

    if (answer.kind === "missing") {
      this.stop();
      return;
    }
    if (answer.kind === "failed") {
      this.#failures++;
      this.#wait(
        Math.min(
          SWEEP_RETRY_MS * 2 ** Math.min(this.#failures - 1, 16),
          SWEEP_RETRY_MAX_MS,
        ),
      );
      return;
    }

    this.#failures = 0;
    this.#nativeDeadline =
      typeof answer.nextDeadlineMs === "number" &&
      Number.isFinite(answer.nextDeadlineMs) &&
      answer.nextDeadlineMs > 0
        ? answer.nextDeadlineMs
        : null;
    const due: string[] = [];
    for (const [id, at] of this.#seen) {
      if (at <= now) due.push(id);
    }
    for (const id of due) this.#seen.delete(id);
    this.#stuck =
      this.#nativeDeadline !== null && this.#nativeDeadline <= now
        ? this.#stuck + 1
        : 0;
    this.#arm();
    if (due.length) {
      try {
        this.#ports.expired(due);
      } catch {
        // A cache hint; the timer must survive it.
      }
    }
  }

  /** The window came back (visible, resumed): the clock may have moved. */
  resync(): void {
    if (this.#attempted) this.request();
  }

  /** Forget every row and deadline, e.g. after a wipe. Keeps working. */
  reset(): void {
    this.#seen.clear();
    this.#nativeDeadline = null;
    this.#stuck = 0;
    this.#clear();
  }

  /** Stop for good. */
  stop(): void {
    this.#off = true;
    this.reset();
  }

  #clear(): void {
    if (this.#timer !== null) this.#ports.clearTimer(this.#timer);
    if (this.#pending !== null) this.#ports.clearTimer(this.#pending);
    this.#timer = null;
    this.#pending = null;
  }

  #arm(): void {
    let deadline = this.#nativeDeadline;
    for (const at of this.#seen.values()) {
      if (deadline === null || at < deadline) deadline = at;
    }
    if (deadline === null) {
      if (this.#timer !== null) this.#ports.clearTimer(this.#timer);
      this.#timer = null;
      return;
    }
    const floor = Math.min(
      SWEEP_FLOOR_MS * 2 ** Math.min(this.#stuck, 16),
      SWEEP_FLOOR_MAX_MS,
    );
    this.#wait(
      Math.min(
        Math.max(deadline - this.#ports.now(), floor),
        SWEEP_MAX_WAIT_MS,
      ),
    );
  }

  #wait(ms: number): void {
    if (this.#timer !== null) this.#ports.clearTimer(this.#timer);
    this.#timer = this.#ports.setTimer(() => {
      this.#timer = null;
      void this.runNow();
    }, ms);
  }
}

// ---- Rows --------------------------------------------------------------------

/** A content-free line the core left in a message's place. */
export type E2EERowMarker = "deleted" | "expired";

/**
 * What the app may know about an encrypted row besides its text. Read from
 * the native store only, never from a server field.
 */
export type E2EEMessageMeta = {
  /** The other person's id (1:1), or the group's channel id. */
  conversation: string;
  direction: "in" | "out";
  /** Sent from this very device (a copy from another own device is false). */
  thisDevice: boolean;
  /** A timed message (or one of its two marker lines). */
  eph: boolean;
  /** When it disappears, Unix ms. Timed text rows only. */
  expiresAt?: number;
  /** The sender-made id a delete names it by. Unique per sender + chat. */
  mid?: string;
  /** The sender's clock at send time, Unix ms. */
  senderTs?: number;
  /** When this device stored it, Unix SECONDS. */
  createdAt: number;
  /** Set on a marker line: render it instead of any text. */
  marker?: E2EERowMarker;
};

/** The native row fields `messageMetaOf` reads. */
export type MetaRow = {
  conversation: string;
  direction: "in" | "out";
  kind: string;
  sender_device_id: string | null;
  created_at: number;
  client_mid?: string | null;
  sender_ts?: number | null;
  eph?: boolean;
  expires_at?: number | null;
};

export function rowMarkerOf(kind: string): E2EERowMarker | undefined {
  return kind === "deleted" || kind === "expired" ? kind : undefined;
}

/** The meta of a text row or of a marker line; nothing for other rows. */
export function messageMetaOf(row: MetaRow): E2EEMessageMeta | undefined {
  const marker = rowMarkerOf(row.kind);
  if (row.kind !== "text" && !marker) return undefined;
  return {
    conversation: row.conversation,
    direction: row.direction,
    thisDevice: row.direction === "out" && row.sender_device_id === null,
    eph: row.eph === true,
    ...(!marker && row.eph === true && typeof row.expires_at === "number"
      ? { expiresAt: row.expires_at }
      : {}),
    ...(!marker && isMid(row.client_mid) ? { mid: row.client_mid } : {}),
    ...(typeof row.sender_ts === "number" ? { senderTs: row.sender_ts } : {}),
    createdAt: row.created_at,
    ...(marker ? { marker } : {}),
  };
}

export function sameMeta(
  a: E2EEMessageMeta | undefined,
  b: E2EEMessageMeta,
): boolean {
  return (
    a !== undefined &&
    a.conversation === b.conversation &&
    a.direction === b.direction &&
    a.thisDevice === b.thisDevice &&
    a.eph === b.eph &&
    a.expiresAt === b.expiresAt &&
    a.mid === b.mid &&
    a.senderTs === b.senderTs &&
    a.createdAt === b.createdAt &&
    a.marker === b.marker
  );
}

/** Most removed pairs read from one event. The rest are found by a re-read. */
const REMOVED_MAX = 5_000;

/**
 * The `[conversation, id]` pairs of an `e2ee-messages-removed` payload (or of
 * a result's `removed`). A hint from a channel other windows can write to on
 * Tauri, so anything odd is dropped and nothing here is believed: the bridge
 * re-reads each id from the store before it removes anything.
 */
export function parseRemoved(payload: unknown): [string, string][] {
  const list = Array.isArray(payload)
    ? payload
    : (payload as { removed?: unknown } | null | undefined)?.removed;
  if (!Array.isArray(list)) return [];
  const pairs: [string, string][] = [];
  const seen = new Set<string>();
  for (const pair of list.slice(0, REMOVED_MAX)) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [conversation, id] = pair as [unknown, unknown];
    if (typeof conversation !== "string" || typeof id !== "string") continue;
    if (!conversation || !id || id.length > 64 || conversation.length > 64) {
      continue;
    }
    const key = `${conversation}/${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push([conversation, id]);
  }
  return pairs;
}

/**
 * The `before` cursor that makes a history page start AT `id`: the cursor is
 * exclusive and ids sort as text, so nothing sorts between `id` and this.
 */
export function cursorAt(id: string): string {
  return `${id}0`;
}

/** Whether message `id` is past the read pointer, so counted as unread. */
export function pastPointer(pointer: string | undefined, id: string): boolean {
  return (pointer ?? "0").localeCompare(id) === -1;
}

/**
 * The unread state of a chat after rows went away. The count only goes
 * down, by the removed rows that were incoming and unread (`removedUnread`):
 * a chat can hold plain messages the encrypted store never sees, so a
 * recount from the store alone would zero those. `rows` (the newest stored
 * rows) only decide whether what is left has files: the encrypted unread
 * rows among them, and the plain rest as it was before.
 */
export function unreadAfterRemoval(
  current: { count: number; hasAttachments: boolean },
  removedUnread: number,
  pointer: string | undefined,
  rows: {
    id: string;
    kind: string;
    direction: string;
    attachments?: unknown[];
  }[],
): { count: number; hasAttachments: boolean } {
  const count = Math.max(0, current.count - Math.max(0, removedUnread));
  let encrypted = 0;
  let encryptedFiles = false;
  for (const row of rows) {
    if (row.kind !== "text" || row.direction !== "in") continue;
    if (!pastPointer(pointer, row.id)) continue;
    encrypted++;
    if (row.attachments?.length) encryptedFiles = true;
  }
  const plainLeft = count > encrypted;
  return {
    count,
    hasAttachments:
      count > 0 && (encryptedFiles || (plainLeft && current.hasAttachments)),
  };
}

// ---- Composer hint -----------------------------------------------------------

export type TimedSendAvailability =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "not_native"
        | "not_encrypted_dm"
        | "peer_lacks"
        | "own_old"
        | "loading";
    };

/**
 * Whether the composer may offer a timer. A hint: the core refuses a timed
 * send it cannot honor whatever this said.
 */
export function timedSendDecision(input: {
  isDm: boolean;
  statusLoaded: boolean;
  selfReady: boolean;
  mode: string | undefined;
  shell: EphemeralShell;
  peer: "ok" | "lacks" | "unknown";
}): TimedSendAvailability {
  const no = (
    reason: Exclude<TimedSendAvailability, { ok: true }>["reason"],
  ): TimedSendAvailability => ({ ok: false, reason });
  if (!input.isDm) return no("not_encrypted_dm");
  if (!input.statusLoaded) return no("loading");
  if (!input.selfReady) return no("not_encrypted_dm");
  if (input.mode === undefined) return no("loading");
  if (input.mode !== "encrypt") return no("not_encrypted_dm");
  if (input.shell === "missing") return no("own_old");
  if (input.shell === "unknown" || input.peer === "unknown") {
    return no("loading");
  }
  return input.peer === "ok" ? { ok: true } : no("peer_lacks");
}

/**
 * Whether every active device of the other person said it honors ephemeral
 * messages. No active device is "lacks".
 */
export function peerSupport(state: unknown): "ok" | "lacks" | "unknown" {
  const devices = (state as { devices?: unknown } | null | undefined)?.devices;
  if (!Array.isArray(devices)) return "unknown";
  const active = devices.filter(
    (d) => (d as { status?: unknown } | null)?.status === "active",
  );
  if (!active.length) return "lacks";
  return active.every((d) => {
    const features = (d as { features?: unknown }).features;
    return (
      typeof features === "number" &&
      Number.isInteger(features) &&
      (features & FEATURE_EPHEMERAL_V1) !== 0
    );
  })
    ? "ok"
    : "lacks";
}

/** How many active devices a conversation state lists, if it is readable. */
export function activeDevicesIn(state: unknown): number | undefined {
  const devices = (state as { devices?: unknown } | null | undefined)?.devices;
  if (!Array.isArray(devices)) return undefined;
  return devices.filter(
    (d) => (d as { status?: unknown } | null)?.status === "active",
  ).length;
}

/**
 * Whether a `peer_lacks` refusal is about one device of several: it names
 * exactly one device and the other person has more than one active device.
 * Then the words say "one of their devices"; otherwise they stay general.
 * @param deviceIds The devices the refusal names
 * @param activeDevices The other person's active devices, if known
 */
export function oneDeviceLacks(
  deviceIds: readonly unknown[] | undefined,
  activeDevices: number | undefined,
): boolean {
  return (
    Array.isArray(deviceIds) &&
    deviceIds.length === 1 &&
    typeof activeDevices === "number" &&
    activeDevices > 1
  );
}

/**
 * `timedSendAvailable` for a caller that may have no bridge (the website, a
 * pop-out): no native layer means no timer in an encrypted chat.
 */
export function timedSendAvailableOn<C>(
  bridge:
    | { timedSendAvailable(channel: C): TimedSendAvailability }
    | null
    | undefined,
  channel: C,
): TimedSendAvailability {
  return (
    bridge?.timedSendAvailable(channel) ?? { ok: false, reason: "not_native" }
  );
}

// ---- Decrypt outcomes ---------------------------------------------------------

/**
 * What to do about a decrypt that showed nothing. None of them counts as
 * unread, notifies or moves the chat in the list. A value this build does
 * not know is `none`.
 */
export type SilentAction =
  | { kind: "none" }
  /** A delete from a device not yet proved: read its owner's listing. */
  | { kind: "reconcile_sender" }
  /** The chat's one "expired" line was written or renewed in place. */
  | { kind: "expired_line"; conversation: string; rowId: string | null };

export function silentAction(outcome: {
  silent?: unknown;
  conversation?: unknown;
  row_id?: unknown;
}): SilentAction {
  switch (outcome.silent) {
    case "delete_parked":
      return { kind: "reconcile_sender" };
    case "expired":
      return typeof outcome.conversation === "string" && outcome.conversation
        ? {
            kind: "expired_line",
            conversation: outcome.conversation,
            rowId:
              typeof outcome.row_id === "string" && outcome.row_id
                ? outcome.row_id
                : null,
          }
        : { kind: "none" };
    default:
      return { kind: "none" };
  }
}

// ---- Refusals -----------------------------------------------------------------

export type SendRefusal =
  /** This app is too old to send what was asked. */
  | "shell_lacks"
  /** This app could not be asked yet. The only one worth retrying as is. */
  | "shell_unknown"
  /** A device of the other person cannot honor it. */
  | "peer_lacks"
  /** A timer outside a 1:1 encrypted chat. */
  | "not_encrypted_dm"
  /** The options on the outbox entry were unusable. */
  | "invalid_options"
  /** The message was deleted, or its time ran out, before it was sent. */
  | "mid_deleted"
  | "mid_expired"
  /** The same message id was used for a different text. */
  | "mid_conflict"
  /** As above: a retry must name the files the first try prepared. */
  | "attachments_changed"
  /** A retry asked for a longer timer than the message has left. */
  | "ttl_changed"
  /**
   * A file above 20 MiB, and a device in the chat (the other person's, or
   * another of this account's) that has not shown it can receive one. Not
   * `peer_lacks`: that is about timers.
   */
  | "recipients_lack_large_files"
  /** A timed message with a file above 90 MB (`timedFileRefusal`). */
  | "timed_file_too_large"
  /** Anything else the core refused for good. */
  | "rejected";

/**
 * `invalid_argument` fields that are about the moment, not the message: a
 * bundle the server handed over that the core would not pin, or a
 * downgrade the user still has to answer. The old `e2ee_encrypt` path
 * showed these as an ordinary failure that a retry may fix, and so do the
 * new commands: never a refusal for good. Matched up to a dot, so
 * `peer_bundle.user_id` counts.
 */
const TRANSIENT_ARGUMENTS: readonly string[] = [
  "peer_bundle",
  "self_bundle",
  "bundles",
  "downgrade_pending",
];

/**
 * `attachment_unavailable` states that mean the message itself is gone:
 * the files of a timed message that ran out or was deleted before a retry
 * sent it. The same as the core's `mid_expired` / `mid_deleted`.
 */
const GONE_ATTACHMENT_STATES: Readonly<Record<string, SendRefusal>> = {
  message_expired: "mid_expired",
  message_deleted: "mid_deleted",
};

/** The refusal in a rejected ephemeral send, or null for other errors. */
export function sendRefusalOf(
  command: string,
  error: unknown,
): SendRefusal | null {
  if (isUnknownCommand(command, error)) return "shell_lacks";
  if (typeof error === "string") return "rejected";
  if (!isTypedError(error)) return null;
  if (error.type === "recipients_lack_large_files") {
    return "recipients_lack_large_files";
  }
  if (error.type === "peer_lacks_capability") return "peer_lacks";
  if (error.type === "attachment_unavailable") {
    const state = (error as { state?: unknown }).state;
    return typeof state === "string" &&
      Object.hasOwn(GONE_ATTACHMENT_STATES, state)
      ? GONE_ATTACHMENT_STATES[state]
      : null;
  }
  if (error.type !== "invalid_argument") return null;
  if (
    typeof error.field === "string" &&
    TRANSIENT_ARGUMENTS.includes(error.field.split(".")[0])
  ) {
    return null;
  }
  switch (error.field) {
    case "mid_deleted":
    case "mid_expired":
      return error.field;
    case "mid":
      return "mid_conflict";
    case "attachment_ids":
      return "attachments_changed";
    case "ttl_s":
      return "ttl_changed";
    case "eph":
      return "not_encrypted_dm";
    case "options":
      return "invalid_options";
    default:
      return "rejected";
  }
}

/**
 * Whether a send must be refused for carrying a file a timed message may
 * not carry: with a timer, a file above 90 MB (`ONE_SHOT_MAX`), or one
 * whose size is not a number, is refused. Without a timer, never.
 * @param ttlS The send's timer in seconds; undefined for none
 * @param sizes The plaintext sizes of the files it carries, where known
 */
export function timedFileRefusal(
  ttlS: number | undefined,
  sizes: readonly number[],
): SendRefusal | null {
  if (ttlS === undefined) return null;
  return sizes.every(
    (size) => typeof size === "number" && size >= 0 && size <= ONE_SHOT_MAX,
  )
    ? null
    : "timed_file_too_large";
}

/**
 * Start of the outbox entry `error` of a send the encrypted path refused
 * (`E2EESendRefusedError`); its reason follows, as in
 * `E2EESendRefused:peer_lacks`. Stores can't translate, so this machine
 * marker is stored instead of the error's English, and the failed row
 * (`DraftMessage`) puts words to it by reason.
 */
export const E2EE_REFUSED_SEND_ERROR_PREFIX = "E2EESendRefused:";

/** The outbox entry `error` for a refusal with `reason`. */
export function refusedSendError(reason: string): string {
  return E2EE_REFUSED_SEND_ERROR_PREFIX + reason;
}

/**
 * The refusal reason in an outbox entry's `error`, or undefined for any
 * other stored reason
 */
export function refusedReasonOf(
  stored: string | undefined,
): string | undefined {
  return stored?.startsWith(E2EE_REFUSED_SEND_ERROR_PREFIX)
    ? stored.slice(E2EE_REFUSED_SEND_ERROR_PREFIX.length)
    : undefined;
}

/** The string entries of a typed error's list field. */
export function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}
