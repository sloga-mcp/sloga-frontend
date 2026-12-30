/**
 * Owner flows for Protected channels (text plane), W4 lane B2.
 *
 * `protect` publishes the genesis seat list and creates the generation-0
 * text group; `setSeats` signs, publishes and verifies the next seat list
 * and removes every leaf whose user left the list. Plan D7 / D7b / D7c /
 * D21 (genesis), design 4.9 and 6.3.
 *
 * Rules held here:
 * - Signed bytes persist (D7c `protected-publish:<userId>:<channelId>`)
 *   BEFORE the PUT and are re-sent byte for byte until the publish resolves
 *   (`publishStep`): no attempt cap, a 429 is never resolving, and nothing
 *   new is signed while a publish is unresolved (`signAllowed`). A seat
 *   PUT's other 4xx (incl. `SeatListNamesRemovedUsers`) resolves it as
 *   refused: never re-sent, never re-signed automatically.
 * - A protect is never taken at face value on a non-429 4xx: it is resolved
 *   by read-back (`resolveProtectReadBack`). The genesis self-pin happens
 *   only through `_seat_list_verify` on the read-back list.
 * - Every verify passes `as_of_epoch` / `as_of_group_id` from the same
 *   `GET .../seats` snapshot (D24); `mls_epoch_gap` catches up and
 *   re-verifies once, `identity_pin_required` pins and retries once (D18).
 * - Failures reject with a `TextFlowFailure` (D17 maps it). Logs carry ids
 *   only (D16).
 *
 * S2 (W4 L2o):
 * - `format` (rule j): `2` only for a genesis or the first list over a held
 *   v1, and only while `formats_v2` is on; otherwise null (native's choice,
 *   which keeps a held v2). Never inferred from a server field.
 * - A list's `authority` rides on verify input and on the PUT body
 *   (`signOwnerDevices` signs a new one, design 4.10).
 * - D40: `RemovalReasonRequired` (or the header's `AuditLogReasonTooLong`)
 *   does NOT use up the bytes (4.9): they stay stored and are re-sent as
 *   they are, with `X-Audit-Log-Reason`, once the caller has a reason.
 *   Nothing is re-signed because a reason was added.
 * - F3: `cancelPendingSeats` drops a stored seat publish only when its
 *   recorded answers prove the server never took it (`answer`, written
 *   ahead of every PUT); resume is unchanged (the same bytes).
 * - F5 (S2-D42, design 4.6): `moveOwnerKey` hands the owner key from this
 *   signing device to another device of this user. The handover statement
 *   is stored with the list bytes it rides on and re-sent with them.
 * - FX-R (design 6.3 "Owner signing device lost", 4.9): `recoverOwnership`
 *   stores the recovery list (`recovery`) before its first PUT, like every
 *   other publish, and resumes the SAME bytes on every later call until it
 *   resolves; a re-send budget bounds one call, never the entry. A reason
 *   header rides only on a plain seat publish.
 * - FXO (FXL audit M1): so a recovery list refused for its reason header
 *   can never land: F3 may discard it, and the next `recoverOwnership`
 *   drops it and signs afresh instead of re-sending it.
 *
 * S4 (W4 L2o; design 4.9 "S4", R-W4-9 / 10 / 11):
 * - `protect` with `opts.withHistory` protects a channel that has messages:
 *   an OWNER-ONLY v2 genesis naming the newest message as the boundary,
 *   then the picked members through `setSeats`. Every genesis signed while
 *   the server answers `ProtectHistoryMoved` stays in the stored entry
 *   (`ProtectJournalV2`, written BEFORE its PUT) and a read-back equal to
 *   any of them has landed. At most `PROTECT_HISTORY_MAX_ATTEMPTS`.
 * - A wipe is asked for only when the caller passed `wipe: true` AND the
 *   signed bytes say `pre_history:wiped`; its one confirmation is the
 *   native dialog inside the sign call. A stored protect signed with a
 *   wipe is never re-sent by a later call: it is read back, and dropped
 *   when it did not land.
 * - `setHistory` signs the next list with the `history` line changed and
 *   publishes it as any seat list. `wipeHistory` signs the one-change wipe
 *   list and POSTs it. A stored wipe list is never sent again by a later
 *   call (R-W4-34): on the server it is finished, otherwise it is dropped,
 *   and a later `wipeHistory` signs afresh behind native's dialog.
 * - Fix round W4 (R-W4-35, audit B7): once the boundary genesis has landed,
 *   a failed member step rejects `protected_members_pending`, and a wipe
 *   the caller asked for that the landed list does not carry rejects
 *   `wipe_not_done`. Both mean "protected, with something left out".
 *   Second fix round (RB2, RB3): three more reasons of the same kind, see
 *   `protect`.
 * - All three are refused while `history_setting` is off. Without `opts`,
 *   `protect` is the S2 flow, request for request.
 *
 * Owner recovery (`recoverChannel`, `settleRecovery`, `discardRecovery`):
 * - Its stored entry carries `flow: "recover"`, the reason text and the id
 *   of the session that signed it. No other flow here sends, resolves or
 *   clears such an entry; they refuse until it is settled.
 * - The served list is verified BEFORE the entry is cleared, so a stop in
 *   between is read back again at the next start.
 * - Only `recoverChannel` (the owner's click) sends the list or creates the
 *   replacement group. `settleRecovery` only reads back.
 * - Native is asked to drop its record (`_abandon`) only over a list read
 *   for that call, and only for a list that was never sent, was refused,
 *   belongs to another session, or lost to a later one. One that went out
 *   without an answer is given up only after a second, later read.
 * - No commit is fetched for a group before native was asked about the
 *   served list: the group held may never have reached the server.
 *
 * Pure of Solid / livekit / lingui; driven through `GroupOps` and the port,
 * so `node --test --conditions=browser` loads it over fakes.
 */
import type { MlsMemberDevice } from "./e2ee";
import { accountUsername } from "./protectedAccountName.ts";
import { TEXT_PROTOCOL } from "./protectedPlatform.ts";
import { reasonRefusal } from "./protectedRemovalReasonPolicy.ts";
import { textGroupId } from "./protectedTextIds.ts";
import {
  type HistorySignOp,
  type ProtectJournalV2,
  type ProtectReadBack,
  type PublishAnswer,
  type PublishOp,
  type PublishStep,
  historySignArgs,
  protectBody,
  protectLanded,
  publishBackoffMs,
  publishStep,
  readProtectJournal,
  resolveProtectReadBack,
  retryAfterMs,
  signAllowed,
} from "./protectedTextPolicy.ts";
import type {
  CancelPendingSeatsResult,
  GroupOps,
  HistorySetting,
  NativeError,
  NativeErrorTag,
  PendingSeats,
  ProtectedRecoveryPort,
  ProtectedSeatsResponse,
  ProtectedTextPort,
  RecoverAbandonInput,
  RecoverChannelPlan,
  RecoverDevice,
  RecoveryFlows,
  RecoveryNamed,
  RecoveryOwnDevice,
  RecoveryPlan,
  RecoveryResult,
  RecoverySettled,
  RecoverPreview,
  RecoverReview,
  RecoverSigned,
  SeatListInput,
  SeatListServer,
  SeatListVerdict,
  ServerSeatList,
  SignedAuthority,
  SignedHandover,
  SignedSeatList,
  TextApiHeaders,
  TextApiMethod,
  TextApiResponse,
  TextChannelState,
  TextCreateGroupBody,
  TextFlowFailure,
  TextLeftReason,
} from "./protectedTextTypes";

// ---------------------------------------------------------------------------
// D7c storage
// ---------------------------------------------------------------------------

export const PUBLISH_STORE_PREFIX = "protected-publish:";

/** D7c key of the unresolved publish of one channel. */
export function publishStoreKey(userId: string, channelId: string): string {
  return `${PUBLISH_STORE_PREFIX}${userId}:${channelId}`;
}

/** What D7c stores: the op and the exact signed bytes being published. */
export interface StoredPublish {
  v: 1;
  op: PublishOp;
  signed: SignedSeatList;
  /**
   * S2: published by `signOwnerDevices`; a retry of that flow resumes these
   * bytes and never shows the authority dialog again (4.9).
   */
  ownerDevices?: true;
  /**
   * S2 D40: the server refused these bytes for their reason header only;
   * a `setSeats` with a reason re-sends them and signs nothing new.
   */
  reasonRequired?: true;
  /**
   * S2 F3: what the server has answered for these bytes (seat publishes
   * only); `cancelPendingSeats` decides on it alone.
   * - `"unsent"`: stored at sign time; no PUT of them has gone out.
   * - `"sent"`: written BEFORE every PUT (write-ahead) and left in place
   *   unless the answer proves nothing was written: a transport error, a
   *   5xx, no answer at all (aborted mid-PUT), a 2xx. The server MAY hold
   *   these bytes.
   * - `"refused"`: EVERY PUT of them so far was answered with a refusal
   *   that writes nothing: a 429 (the rate-limit fairing reroutes the
   *   request to `/ratelimit` before any route runs) or a reason refusal
   *   (`RemovalReasonRequired` / `AuditLogReasonTooLong`, decided before
   *   the write). Set only when the state before that PUT was `"unsent"`
   *   or `"refused"`: one maybe-accepted attempt keeps the entry `"sent"`
   *   for good, as a later refusal says nothing about an earlier attempt.
   * Absent (stored before F3) or unknown: read as `"sent"` (ambiguous).
   */
  answer?: PublishAnswerSeen;
  /**
   * S2 F5: the handover statement `moveOwnerKey` publishes on these bytes
   * (the PUT's `handover`). Stored with them and re-sent with them, never
   * signed again.
   */
  handover?: SignedHandover;
  /**
   * S2 FX-R: the recovery list `recoverOwnership` publishes (design 6.3).
   * Only that flow re-sends it (it creates the successor first); another
   * flow may resolve it by read-back, never PUT it. F3 discards it only
   * while `neverAccepted` (unsent, or refused for its reason header).
   */
  recovery?: true;
  /**
   * S4: published by `setHistory`, with the `history` line it asked for; a
   * retry of the same change resumes these bytes and shows no dialog again.
   */
  history?: HistorySetting;
  /**
   * Signed by the recovery commit. Only the recovery functions below touch
   * the entry. `recovery` is set beside it, so an older version of the app
   * never publishes it as an ordinary change.
   */
  flow?: "recover";
  /** With `flow`: the reason text every PUT carries; empty for none. */
  reason?: string;
  /**
   * With `flow`: the session that signed it. Another session, or one whose
   * id is unknown, never sends it.
   */
  sessionId?: string;
  /**
   * With `flow`: the server refused it for good, or the owner discarded it.
   * It is never sent again; it is read back once more and then abandoned.
   */
  ended?: true;
  /**
   * With `ended`, when it had gone out without an answer: the time it was
   * given up, or first read by another session. It is abandoned only
   * `RECOVERY_END_DELAY_MS` later.
   */
  endedAt?: number;
  /**
   * With `flow`: the open group its replacement group supersedes, written
   * before the group is created, so a repeated create names the same one.
   */
  group?: { supersedes: string; generation: number };
  /**
   * Signed with other channels of a Protected server in one approval. Its
   * PUTs say so (`X-Protected-Server`), and carry the reason the owner gave
   * for the people it leaves out, whichever flow or session sends them.
   */
  server?: { reason: string | null };
}

/**
 * S4: the wipe list `wipeHistory` POSTs (design 4.9 "S4"), under the same
 * D7c key. `sent` is written BEFORE the first POST (as F3's `"sent"`), so
 * `false` proves no request of these bytes ever went out.
 */
interface StoredWipe {
  v: 1;
  op: "wipe";
  signed: SignedSeatList;
  sent: boolean;
}

type PublishAnswerSeen = "unsent" | "sent" | "refused";

const ANSWERS_SEEN: readonly string[] = ["unsent", "sent", "refused"];

/**
 * In-memory copy of every stored publish, so a failed `localStorage` write
 * still blocks signing for the rest of the session.
 */
const memo = new Map<string, string>();

/** Channels with an owner flow running (one at a time per channel). */
const running = new Set<string>();

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function is2xx(status: number): boolean {
  return status >= 200 && status < 300;
}

const clientFailure = (reason: string): TextFlowFailure => ({
  source: "client",
  reason,
});

const FAILURE_SOURCES = ["native", "server", "transport", "client"];

/** Normalise any rejection to a `TextFlowFailure`. */
function toFailure(e: unknown): TextFlowFailure {
  if (isRecord(e) && FAILURE_SOURCES.includes(e.source as string)) {
    return e as unknown as TextFlowFailure;
  }
  if (isRecord(e) && typeof e.type === "string") {
    return { source: "native", error: e as unknown as NativeError };
  }
  return clientFailure("unexpected_error");
}

/** The native error inside a rejection (bare or wrapped), or null. */
function nativeErrorOf(e: unknown): Record<string, unknown> | null {
  if (!isRecord(e)) return null;
  if (e.source === "native") return isRecord(e.error) ? e.error : null;
  if (e.source !== undefined) return null;
  return typeof e.type === "string" ? e : null;
}

function serverFailure(r: TextApiResponse): TextFlowFailure {
  const type = isRecord(r.body) && typeof r.body.type === "string";
  return {
    source: "server",
    status: r.status,
    type: type ? ((r.body as Record<string, unknown>).type as string) : null,
    body: r.body,
  };
}

/** A list's `authority`: absent or null = none, undefined = malformed. */
function parseAuthority(v: unknown): SignedAuthority | null | undefined {
  if (v === undefined || v === null) return null;
  if (
    isRecord(v) &&
    typeof v.body === "string" &&
    typeof v.signature === "string"
  ) {
    return { body: v.body, signature: v.signature };
  }
  return undefined;
}

/** `{ authority }` when there is one, else nothing (S1 shapes unchanged). */
function withAuthority(a: SignedAuthority | undefined) {
  return a === undefined ? {} : { authority: a };
}

function parseSigned(v: unknown): SignedSeatList | null {
  if (
    !isRecord(v) ||
    typeof v.version !== "number" ||
    !Number.isSafeInteger(v.version) ||
    v.version < 1 ||
    typeof v.body !== "string" ||
    typeof v.signature !== "string" ||
    typeof v.signer_user_id !== "string" ||
    typeof v.signer_device_id !== "string"
  ) {
    return null;
  }
  const authority = parseAuthority(v.authority);
  if (authority === undefined) return null;
  return {
    version: v.version,
    body: v.body,
    signature: v.signature,
    signer_user_id: v.signer_user_id,
    signer_device_id: v.signer_device_id,
    ...withAuthority(authority ?? undefined),
  };
}

/** Per-flow context, resolved once. */
interface Ctx {
  ops: GroupOps;
  port: ProtectedTextPort;
  channelId: string;
  key: string;
  serverOwnerId: string;
  channelName: string | null;
  /** Never aborted by this module; a port may still reject `sleep`. */
  signal: AbortSignal;
  /**
   * FX-R: set by `recoverOwnership` only, for its recovery entry: the
   * successor step before a PUT and the re-send budget of one call.
   */
  recovery?: RecoveryPlan;
  /** Most transient answers of one recovery run (`overBudget`). */
  retryBudget?: number;
  /** A recovery run the owner started, which may do more than read back. */
  byOwner?: true;
  /**
   * R-W4-42: the boundary genesis a read-back found on the server while
   * its finish (verify, group create) has not gone through. Written by
   * `finishLanded` only, read by `protect` only.
   */
  landedUnfinished?: ServerList;
  /**
   * A stored change that shows history again was passed over
   * (`giveUpShowing`): the next list this flow stores takes its place, and
   * `persist` then says so.
   */
  passedOver?: true;
}

/**
 * FX-R: a recovery call, or a stored change settled for one, past its budget
 * of transient answers. Unbounded (as before) for every other flow.
 */
function overBudget(ctx: Ctx, failures: number): boolean {
  const budget = ctx.recovery?.retryBudget ?? ctx.retryBudget;
  return budget !== undefined && failures >= budget;
}

/** The two reads of a protect's read-back, once the budget is spent. */
function readBackFailure(ch: PublishAnswer, seats: PublishAnswer) {
  return transientFailure(
    ch.kind === "response" && is2xx(ch.response.status) ? seats : ch,
  );
}

/** The rejection for a transient answer once the budget is spent. */
function transientFailure(a: PublishAnswer): TextFlowFailure {
  return a.kind === "response"
    ? serverFailure(a.response)
    : { source: "transport" };
}

async function pause(ctx: Ctx, ms: number): Promise<void> {
  try {
    await ctx.port.sleep(ms, ctx.signal);
  } catch {
    // The manager is going away. The stored entry stays; the next owner
    // flow resumes it (D7c).
    throw clientFailure("aborted");
  }
}

async function request(
  ctx: Ctx,
  method: TextApiMethod,
  path: string,
  body?: unknown,
  headers?: TextApiHeaders,
): Promise<PublishAnswer> {
  try {
    const response =
      headers !== undefined
        ? await ctx.port.api(method, path, body, headers)
        : body === undefined
          ? await ctx.port.api(method, path)
          : await ctx.port.api(method, path, body);
    return { kind: "response", response };
  } catch {
    return { kind: "transport_error" };
  }
}

/**
 * D40: the seat PUT's reason header. The caller validated `reason`
 * (`validReason(s, "header")`); `textApi` encodes it. Never logged.
 */
function reasonHeader(reason: string | null): TextApiHeaders | undefined {
  return reason === null ? undefined : { "X-Audit-Log-Reason": reason };
}

/** The headers of a seat PUT; a server batch's own reason goes first. */
function seatHeaders(
  entry: StoredPublish,
  reason: string | null,
): TextApiHeaders | undefined {
  if (entry.server === undefined) return reasonHeader(reason);
  return {
    "X-Audit-Log-Reason": entry.server.reason ?? reason ?? "",
    "X-Protected-Server": "1",
  };
}

/** Where a stored publish lives: the flow context, or `{ port, key }`. */
type StoreAt = Pick<Ctx, "port" | "key">;

function readStored(ctx: StoreAt): StoredPublish | "corrupt" | null {
  const raw = ctx.port.store.get(ctx.key) ?? memo.get(ctx.key) ?? null;
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!isRecord(v) || v.v !== 1) return "corrupt";
    if (v.op !== "protect" && v.op !== "seats") return "corrupt";
    const signed = parseSigned(v.signed);
    if (signed === null) return "corrupt";
    const handover =
      v.handover === undefined ? null : parseHandover(v.handover);
    if (v.handover !== undefined && handover === null) return "corrupt";
    const answer =
      typeof v.answer === "string" && ANSWERS_SEEN.includes(v.answer)
        ? (v.answer as PublishAnswerSeen)
        : null;
    return {
      v: 1,
      op: v.op,
      signed,
      ...(v.ownerDevices === true ? { ownerDevices: true as const } : {}),
      ...(v.reasonRequired === true ? { reasonRequired: true as const } : {}),
      ...(answer !== null ? { answer } : {}),
      ...(handover !== null ? { handover } : {}),
      ...(v.recovery === true ? { recovery: true as const } : {}),
      ...(v.history === "visible" || v.history === "hidden"
        ? { history: v.history }
        : {}),
      ...(isRecord(v.server)
        ? {
            server: {
              reason:
                typeof v.server.reason === "string" ? v.server.reason : null,
            },
          }
        : {}),
      ...(v.flow === "recover" ? recoveryFields(v) : {}),
    };
  } catch {
    return "corrupt";
  }
}

/** The fields only a recovery entry carries, from the stored object. */
function recoveryFields(v: Record<string, unknown>): Partial<StoredPublish> {
  const g = v.group;
  return {
    flow: "recover",
    reason: typeof v.reason === "string" ? v.reason : "",
    ...(typeof v.sessionId === "string" && v.sessionId !== ""
      ? { sessionId: v.sessionId }
      : {}),
    ...(v.ended === true ? { ended: true as const } : {}),
    ...(nonNegativeInt(v.endedAt) !== null
      ? { endedAt: v.endedAt as number }
      : {}),
    ...(isRecord(g) &&
    typeof g.supersedes === "string" &&
    nonNegativeInt(g.generation) !== null
      ? {
          group: {
            supersedes: g.supersedes,
            generation: g.generation as number,
          },
        }
      : {}),
  };
}

function persist(
  ctx: Ctx,
  entry: StoredPublish | ProtectJournalV2 | StoredWipe,
): void {
  const raw = JSON.stringify(entry);
  memo.set(ctx.key, raw);
  if (!ctx.port.store.set(ctx.key, raw)) {
    ctx.port.log("warn", "[protected] publish not persisted", {
      channelId: ctx.channelId,
      op: entry.op,
    });
  }
  // The change passed over is gone once this one is in its place, not before:
  // a declined dialog keeps it, and so does a write that failed.
  if (!ctx.passedOver || ctx.port.store.get(ctx.key) !== raw) return;
  ctx.passedOver = undefined;
  ctx.port.log("warn", "[protected] stored history change dropped", {
    channelId: ctx.channelId,
  });
  // An owner who sets the history again has just seen how it stands.
  if (entry.op !== "seats" || entry.history === undefined) {
    ctx.port.notify("history_still_hidden");
  }
}

/**
 * Stores what is about to be sent, and refuses unless the store, read back,
 * holds exactly that. A write can fail (storage full), and whatever the store
 * holds instead is what a later call would send: a second list of the same
 * version. Every request with a signed list comes after this. Refused, nothing
 * has left, and memory goes back to `before`: what an earlier request may have
 * carried, or null, and then only the store counts.
 */
function storeBeforeSending(
  ctx: Ctx,
  entry: StoredPublish | ProtectJournalV2 | StoredWipe,
  before: StoredPublish | ProtectJournalV2 | null,
): void {
  persist(ctx, entry);
  if (ctx.port.store.get(ctx.key) === JSON.stringify(entry)) return;
  if (before === null) memo.delete(ctx.key);
  else memo.set(ctx.key, JSON.stringify(before));
  throw clientFailure("publish_not_persisted");
}

function clearStored(ctx: StoreAt): void {
  memo.delete(ctx.key);
  ctx.port.store.delete(ctx.key);
}

function isOwn(
  ctx: Ctx,
  l: { signer_user_id: string; signer_device_id: string },
) {
  return (
    l.signer_user_id === ctx.port.selfUserId &&
    l.signer_device_id === ctx.port.selfDeviceId
  );
}

/**
 * The `DataSeatList` body of a PUT. S2: `authority` whenever the signed
 * list carries one (design 4.3 step 3b); F5: `handover`, the ONE statement
 * the server appends to its stored chain (4.3 step 8), only on a
 * `moveOwnerKey` publish.
 */
function dataSeatList(s: SignedSeatList, handover?: SignedHandover) {
  return {
    body: s.body,
    signature: s.signature,
    signer_device_id: s.signer_device_id,
    ...withAuthority(s.authority),
    ...(handover === undefined ? {} : { handover }),
  };
}

/** One signed handover statement, or null when it is not one. */
function parseHandover(v: unknown): SignedHandover | null {
  if (
    !isRecord(v) ||
    typeof v.body !== "string" ||
    typeof v.signature !== "string"
  ) {
    return null;
  }
  return { body: v.body, signature: v.signature };
}

const HANDOVER_CONTEXT = "sloga-owner-handover-v1";

/**
 * The `key:value` lines of a handover body (design 4.6), or null when the
 * first line is not the handover context. Read for local checks only;
 * native and the server parse it strictly.
 */
function handoverFields(body: string): Map<string, string> | null {
  const [context, ...lines] = body.split("\n");
  if (context !== HANDOVER_CONTEXT) return null;
  const fields = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon > 0) fields.set(line.slice(0, colon), line.slice(colon + 1));
  }
  return fields;
}

/** The device a handover statement names as `to`, or null. */
function handoverTarget(h: SignedHandover): string | null {
  return handoverFields(h.body)?.get("to_device_id") ?? null;
}

// ---------------------------------------------------------------------------
// GET .../seats
// ---------------------------------------------------------------------------

type ServerList = SeatListInput & {
  version: number;
  handovers: SignedHandover[];
};

interface SeatsSnapshot {
  list: ServerList | null;
  asOfEpoch: number | null;
  asOfGroupId: string | null;
  /** S2-D33: the open group's generation; null when absent. */
  asOfGeneration: number | null;
  /** The answer itself (who the server released, the device limit). */
  body: Record<string, unknown>;
}

function nonNegativeInt(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function parseHandovers(v: unknown): SignedHandover[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter(
      (h): h is SignedHandover =>
        isRecord(h) &&
        typeof h.body === "string" &&
        typeof h.signature === "string",
    )
    .map((h) => ({ body: h.body, signature: h.signature }));
}

/** null: malformed (treated as transient). */
function parseSeats(body: unknown): SeatsSnapshot | null {
  if (!isRecord(body)) return null;
  let list: ServerList | null = null;
  if (body.list !== null) {
    const l = body.list;
    const signed = parseSigned(l);
    if (signed === null || !isRecord(l)) return null;
    list = {
      version: signed.version,
      body: signed.body,
      signature: signed.signature,
      signer_user_id: signed.signer_user_id,
      signer_device_id: signed.signer_device_id,
      ...withAuthority(signed.authority),
      handovers: parseHandovers(l.handovers),
    };
  }
  return {
    list,
    asOfEpoch: nonNegativeInt(body.as_of_epoch),
    asOfGroupId:
      typeof body.as_of_group_id === "string" ? body.as_of_group_id : null,
    asOfGeneration: nonNegativeInt(body.as_of_generation),
    body,
  };
}

/**
 * Read the seats snapshot. Transport, 5xx, 429 and malformed answers are
 * retried with backoff (a read never guesses); a definitive 4xx rejects.
 */
async function readSeats(ctx: Ctx): Promise<SeatsSnapshot> {
  for (let failures = 0; ; failures++) {
    const a = await request(ctx, "GET", `/channels/${ctx.channelId}/seats`);
    if (a.kind === "response") {
      const { status } = a.response;
      if (is2xx(status)) {
        const snap = parseSeats(a.response.body);
        if (snap !== null) return snap;
      } else if (status >= 400 && status < 500 && status !== 429) {
        throw serverFailure(a.response);
      }
    }
    if (overBudget(ctx, failures)) throw transientFailure(a);
    await pause(ctx, publishBackoffMs(failures));
  }
}

// ---------------------------------------------------------------------------
// Verify (D24, D18)
// ---------------------------------------------------------------------------

async function pinIdentity(ctx: Ctx, userId: string, deviceId: string) {
  if (userId === ctx.port.selfUserId) {
    // F-R8: a cached listing without the device native named is refetched.
    const { listing } = await ctx.port.ownDeviceListing({ want: [deviceId] });
    await ctx.port.invoke("e2ee_text_pin_own_devices", {
      userId,
      devices: listing,
    });
  } else {
    await ctx.port.pinCallIdentities(userId, [deviceId]);
  }
}

/** How long an owner's action waits to learn a first list's server. */
const SERVER_KNOWN_WAITS = 20;
const SERVER_KNOWN_WAIT_MS = 500;

/**
 * `seatListServer` for a verify now. A FIRST list is not verified while the
 * server is not known; the action then fails, and the manager's own refresh
 * verifies the list once it is.
 */
async function listServer(ctx: Ctx): Promise<SeatListServer | null> {
  for (let i = 0; ; i++) {
    if (ctx.port.serverConflict?.(ctx.channelId) === true) {
      throw clientFailure("server_conflict");
    }
    const server = ctx.port.seatListServer?.(ctx.channelId) ?? null;
    if (server !== "not_yet") return server;
    const held = ctx.ops.stateOf(ctx.channelId)?.native?.seat_list ?? null;
    if (held !== null) return null;
    if (i >= SERVER_KNOWN_WAITS) throw clientFailure("server_not_known");
    await pause(ctx, SERVER_KNOWN_WAIT_MS);
  }
}

/**
 * `_seat_list_verify` with the snapshot's `as_of_*` (never dropped). Catch
 * up first when the held group is behind the snapshot (design 4.4 step 0);
 * `mls_epoch_gap` catches up and re-verifies ONCE; `identity_pin_required`
 * pins and retries ONCE.
 *
 * `catchUp` for a list read under a pending recovery, where the group held
 * may be one this device made and the server never took: `asked` only once
 * native answers with a gap, `never` not even then.
 */
async function verifyList(
  ctx: Ctx,
  list: ServerList,
  asOfEpoch: number | null,
  asOfGroupId: string | null,
  asOfGeneration: number | null,
  catchUp: "first" | "asked" | "never" = "first",
): Promise<SeatListVerdict> {
  const args = {
    channelId: ctx.channelId,
    list: {
      body: list.body,
      signature: list.signature,
      signer_user_id: list.signer_user_id,
      signer_device_id: list.signer_device_id,
      ...withAuthority(list.authority),
    },
    handovers: list.handovers,
    serverOwnerId: ctx.serverOwnerId,
    asOfEpoch,
    asOfGroupId,
    asOfGeneration,
    ...(await listServer(ctx)),
  };
  let caughtUp = catchUp === "never";
  let pinned = false;
  const held = ctx.ops.stateOf(ctx.channelId)?.native ?? null;
  if (
    catchUp === "first" &&
    asOfEpoch !== null &&
    asOfGroupId !== null &&
    held !== null &&
    held.group_id === asOfGroupId &&
    held.epoch !== null &&
    held.epoch < asOfEpoch
  ) {
    caughtUp = true;
    await ctx.ops.catchUp(ctx.channelId, asOfEpoch, asOfGroupId);
  }
  for (;;) {
    try {
      return await ctx.port.invoke("e2ee_text_seat_list_verify", args);
    } catch (e) {
      const err = nativeErrorOf(e);
      if (
        err?.type === "mls_epoch_gap" &&
        !caughtUp &&
        asOfEpoch !== null &&
        asOfGroupId !== null
      ) {
        caughtUp = true;
        await ctx.ops.catchUp(ctx.channelId, asOfEpoch, asOfGroupId);
        continue;
      }
      if (
        err?.type === "identity_pin_required" &&
        !pinned &&
        typeof err.user_id === "string" &&
        typeof err.device_id === "string"
      ) {
        pinned = true;
        await pinIdentity(ctx, err.user_id, err.device_id);
        continue;
      }
      throw toFailure(e);
    }
  }
}

// ---------------------------------------------------------------------------
// Protect (genesis)
// ---------------------------------------------------------------------------

/** D7b read-back, retried while transient. */
async function protectReadBack(
  ctx: Ctx,
  genesis: SignedSeatList,
): Promise<Exclude<ProtectReadBack, { kind: "retry" }>> {
  for (let failures = 0; ; failures++) {
    const ch = await request(ctx, "GET", `/channels/${ctx.channelId}`);
    const seats = await request(ctx, "GET", `/channels/${ctx.channelId}/seats`);
    const rb = resolveProtectReadBack({
      channel: ch.kind === "response" ? ch.response : null,
      seats: seats.kind === "response" ? seats.response : null,
      genesis,
    });
    if (rb.kind !== "retry") return rb;
    if (overBudget(ctx, failures)) throw readBackFailure(ch, seats);
    await pause(ctx, publishBackoffMs(failures));
  }
}

/** Verify the landed genesis (the self-pin) and create generation 0. */
async function finishGenesis(
  ctx: Ctx,
  list: ServerList,
  asOfEpoch: number | null,
  asOfGroupId: string | null,
  asOfGeneration: number | null,
): Promise<void> {
  await verifyList(ctx, list, asOfEpoch, asOfGroupId, asOfGeneration);
  // D21: no open Text group yet (as_of is null) → this device creates it.
  if (asOfGroupId === null) await ctx.ops.createGroup(ctx.channelId, null);
}

/**
 * PUT the SAME genesis bytes until the answer is not a resend, then resolve
 * by read-back (2xx included: the self-pin needs the read-back verify).
 * `resuming` as in `resolveProtect`.
 */
async function publishProtect(
  ctx: Ctx,
  genesis: SignedSeatList,
  resuming: boolean,
) {
  const entry: StoredPublish = { v: 1, op: "protect", signed: genesis };
  storeBeforeSending(ctx, entry, resuming ? entry : null);
  for (let failures = 0; ; failures++) {
    const answer = await request(
      ctx,
      "PUT",
      `/channels/${ctx.channelId}/protect`,
      { seat_list: dataSeatList(genesis) },
    );
    const step = publishStep(answer, { op: "protect", failures });
    if (step.kind === "resend") {
      if (overBudget(ctx, failures)) throw transientFailure(answer);
      await pause(ctx, step.delayMs);
      continue;
    }
    break;
  }
  await resolveProtect(ctx, genesis, false);
}

/**
 * Resolve a protect through read-back. `resuming`: no attempt has been
 * answered in this session, so "not protected / no list" means "not
 * landed yet" and the SAME bytes are re-sent.
 */
async function resolveProtect(
  ctx: Ctx,
  genesis: SignedSeatList,
  resuming: boolean,
): Promise<void> {
  const rb = await protectReadBack(ctx, genesis);
  if (
    rb.kind === "refused" &&
    resuming &&
    (rb.reason === "not_protected" || rb.reason === "no_list")
  ) {
    await publishProtect(ctx, genesis, true);
    return;
  }
  clearStored(ctx);
  if (rb.kind === "refused") {
    ctx.port.log("warn", "[protected] protect refused", {
      channelId: ctx.channelId,
      reason: rb.reason,
    });
    throw clientFailure("protect_failed");
  }
  // The policy's read-back carries no generation (S1 shape): null.
  await finishGenesis(
    ctx,
    { ...rb.list, version: 1, handovers: rb.handovers },
    rb.asOfEpoch,
    rb.asOfGroupId,
    null,
  );
}

// ---------------------------------------------------------------------------
// Seats
// ---------------------------------------------------------------------------

/** Read back, verify, then remove every leaf whose user left the list. */
async function finishSeats(ctx: Ctx): Promise<void> {
  const snap = await readSeats(ctx);
  if (snap.list === null) throw clientFailure("not_protected");
  const verdict = await verifyList(
    ctx,
    snap.list,
    snap.asOfEpoch,
    snap.asOfGroupId,
    snap.asOfGeneration,
  );
  const state = await ctx.port.invoke("e2ee_text_state", {
    channelId: ctx.channelId,
  });
  if (state.state !== "active" || state.group_id === null) return;
  const keep = new Set(verdict.seats);
  const targets: MlsMemberDevice[] = state.members
    .filter(
      (m) =>
        !keep.has(m.user_id) &&
        !(
          m.user_id === ctx.port.selfUserId &&
          m.device_id === ctx.port.selfDeviceId
        ),
    )
    .map((m) => ({ user_id: m.user_id, device_id: m.device_id }));
  // D19: an owner unseat commits right after its own verified PUT.
  if (targets.length > 0) {
    await ctx.ops.removeDevices(ctx.channelId, targets, {
      rejoinIntent: null,
    });
  }
}

/**
 * D40 / design 4.9: a refusal about the reason header only
 * (`RemovalReasonRequired`, or `AuditLogReasonTooLong` as `reasonRefusal`
 * names it). The reason is not part of the signed body, so the bytes are
 * not used up.
 */
function refusedForReason(step: PublishStep, answer: PublishAnswer): boolean {
  if (step.kind !== "resolved_refused" || answer.kind !== "response") {
    return false;
  }
  return (
    step.type === "RemovalReasonRequired" ||
    reasonRefusal(answer.response.body) === "too_long"
  );
}

/**
 * F3 write-ahead: record `"sent"` BEFORE a PUT goes out, so a crash or an
 * abort mid-PUT leaves the entry "maybe accepted". If the store does not hold
 * that (`storeBeforeSending`), nothing is sent: an entry that still says
 * `"unsent"` / `"refused"` would let `cancelPendingSeats` drop bytes the
 * server may hold, and another list would go out beside this one.
 */
function writeAhead(ctx: Ctx, entry: StoredPublish): StoredPublish {
  const sent: StoredPublish = { ...entry, answer: "sent" };
  storeBeforeSending(ctx, sent, mayHaveLeft(entry));
  return sent;
}

/**
 * The entry where memory has to keep it although it could not be stored: one
 * that may have been sent, or a recovery native has a record of. Null for a
 * list that never left: the next call signs a new one.
 */
function mayHaveLeft(entry: StoredPublish): StoredPublish | null {
  return entry.answer === "unsent" && entry.flow === undefined ? null : entry;
}

/**
 * PUT the SAME list bytes until resolved (design 4.9), then finish. With a
 * `reason`, every attempt carries it as `X-Audit-Log-Reason`.
 *
 * FX-R: a recovery entry is PUT only by `recoverOwnership` (`ctx.recovery`),
 * which first makes sure this device holds a leaf in the open group (the
 * server's 4.3 step 5b checks it, #213); any other flow refuses rather than
 * send it without the successor. Past `retryBudget` transient answers the
 * call rejects and the entry stays (the next call resumes it).
 */
async function publishSeats(
  ctx: Ctx,
  entry: StoredPublish,
  reason: string | null,
) {
  const { signed } = entry;
  if (entry.recovery === true) {
    if (ctx.recovery === undefined) throw clientFailure("publish_in_flight");
    // Before the successor is created for a list that then can't be sent
    storeBeforeSending(ctx, entry, mayHaveLeft(entry));
    await ctx.recovery.ensureLeaf();
  }
  let current = entry;
  for (let failures = 0; ; failures++) {
    // F3: no PUT of these bytes so far was possibly accepted.
    const clean = current.answer === "unsent" || current.answer === "refused";
    current = writeAhead(ctx, current);
    const answer = await request(
      ctx,
      "PUT",
      `/channels/${ctx.channelId}/seats`,
      dataSeatList(signed, entry.handover),
      seatHeaders(entry, reason),
    );
    const step = publishStep(answer, { op: "seats", failures });
    if (step.kind === "resend") {
      if (clean && step.cause === "rate_limited") {
        // A 429 never reached the route: still never accepted.
        current = { ...current, answer: "refused" };
        persist(ctx, current);
      }
      if (overBudget(ctx, failures)) throw transientFailure(answer);
      await pause(ctx, step.delayMs);
      continue;
    }
    if (refusedForReason(step, answer) && answer.kind === "response") {
      // Still unresolved: keep the bytes (nothing new may be signed) and
      // let the caller come back with a reason. Ids only (D16).
      current = {
        ...current,
        reasonRequired: true,
        answer: clean ? "refused" : "sent",
      };
      persist(ctx, current);
      ctx.port.log("warn", "[protected] seat list needs a removal reason", {
        channelId: ctx.channelId,
      });
      throw serverFailure(answer.response);
    }
    clearStored(ctx);
    if (step.kind === "resolved_ok") break;
    // `resolved_refused` (a seat PUT 4xx is a genuine refusal); a
    // `read_back` never comes for op "seats", refuse it the same way.
    // W2 C1 `SeatListNamesRemovedUsers` resolves like any other: these
    // bytes are never re-sent and nothing is re-signed here. `_sign`
    // persisted nothing and the D7c entry is gone, so the owner's next
    // `setSeats` GETs and verifies the server's current list before it
    // signs (no SeatListBehind); re-adding a removed user is a new growth.
    if (
      step.kind === "resolved_refused" &&
      step.type === "SeatListNamesRemovedUsers" &&
      answer.kind === "response"
    ) {
      const body = answer.response.body;
      const users = isRecord(body) ? body.users : null;
      // ids and a count only (D16)
      ctx.port.log("warn", "[protected] seat list names removed users", {
        channelId: ctx.channelId,
        count: Array.isArray(users) ? users.length : 0,
      });
    }
    throw answer.kind === "response"
      ? serverFailure(answer.response)
      : clientFailure("publish_refused");
  }
  await finishSeats(ctx);
}

/**
 * D7c crash rule for a stored seat publish: GET first. False: it was passed
 * over (`giveUpShowing`), and the caller's own change may go on. `showing`:
 * the caller asks for the very change it holds.
 */
async function resolveStoredSeats(
  ctx: Ctx,
  entry: StoredPublish,
  reason: string | null,
  showing = false,
): Promise<boolean> {
  const { signed } = entry;
  const snap = await readSeats(ctx);
  const l = snap.list;
  if (holdsSigned(l, signed)) {
    clearStored(ctx);
    await finishSeats(ctx);
    return true;
  }
  if (l !== null && l.version === signed.version - 1) {
    // Shown again only over an epoch that began hidden, as in `setHistory`:
    // the bytes may be older than that rule, and native tells.
    if (entry.history === "visible" && snap.asOfGroupId !== null) {
      try {
        await ctx.ops.landHiddenHistory(ctx.channelId, snap.asOfGroupId);
      } catch (e) {
        if (showing || !hidePending(e)) throw e;
        return giveUpShowing(ctx, entry);
      }
    }
    // not landed: re-send the SAME bytes (with the reason, if given now)
    await publishSeats(ctx, entry, reason);
    return true;
  }
  clearStored(ctx);
  throw clientFailure("publish_refused");
}

/** The server's list is the signed one, byte for byte. */
function holdsSigned(
  list: ProtectedSeatsResponse["list"],
  signed: SignedSeatList,
): boolean {
  return (
    list !== null &&
    list.version === signed.version &&
    list.body === signed.body &&
    list.signature === signed.signature
  );
}

/** `landHiddenHistory` gave up. */
function hidePending(e: unknown): boolean {
  return (
    isRecord(e) && e.source === "client" && e.reason === "history_hide_pending"
  );
}

/**
 * A stored list that shows history again, which can't be sent yet and stands
 * in the way of another change: a removal must not wait for it. Bytes that
 * went out are passed over as a recovery's are: only once a second read, a
 * full `RECOVERY_END_DELAY_MS` after the first, says that the server does not
 * have them. The wait is a timer of its own, never a difference of clock
 * readings: a clock can be set. History stays hidden, and the list stays
 * stored until the caller's own takes its place (`persist`), so a dialog the
 * owner declines loses nothing. True: it had landed after all.
 *
 * What the wait can't rule out: a request that is held up on its way for even
 * longer may still land, since the app can't take back one that has left. Then
 * the server keeps whichever of the two lists of this version came first and
 * refuses the other, and history is shown only if the owner's earlier list won.
 */
async function giveUpShowing(ctx: Ctx, entry: StoredPublish): Promise<boolean> {
  if (maybeSent(entry)) {
    await pause(ctx, RECOVERY_END_DELAY_MS);
    const { list } = await readSeats(ctx);
    if (holdsSigned(list, entry.signed)) {
      clearStored(ctx);
      await finishSeats(ctx);
      return true;
    }
    if (list === null || list.version !== entry.signed.version - 1) {
      clearStored(ctx);
      throw clientFailure("publish_refused");
    }
  }
  ctx.passedOver = true;
  return false;
}

// ---------------------------------------------------------------------------
// Shared entry
// ---------------------------------------------------------------------------

/**
 * FX-R: whether a stored publish takes the caller's reason header on its
 * re-PUT. Only a plain seat publish can unseat anyone; an owner-devices,
 * handover or recovery publish keeps the seats it was signed over and
 * never carries another flow's reason; nor does an S4 history publish.
 */
function carriesReason(e: StoredPublish): boolean {
  return (
    e.ownerDevices !== true &&
    e.handover === undefined &&
    e.recovery !== true &&
    e.history === undefined
  );
}

/**
 * Resolve a stored (unresolved) publish first; returns the entry it
 * resolved, or null. `reason` rides on a stored plain seat publish's
 * re-PUT only (`carriesReason`). S4: a stored boundary protect that landed
 * answers as a protect entry; a stored wipe list is finished or dropped
 * (`settleStoredWipe`), never sent, and never answers as an entry. Nor does
 * a history list that was passed over (`resolveStoredSeats`, also `showing`).
 */
async function resumeStored(
  ctx: Ctx,
  reason: string | null,
  showing = false,
): Promise<StoredPublish | null> {
  // S4: the two history shapes first (`readStored` calls both corrupt).
  const history = readHistoryEntry(ctx);
  if (history !== null && history.op === "protect") {
    const landed = await resumeJournal(ctx, history);
    return landed === null ? null : { v: 1, op: "protect", signed: landed };
  }
  if (history !== null) {
    await settleStoredWipe(ctx, history);
    return null;
  }
  const stored = readStored(ctx);
  if (stored === null) return null;
  // A recovery is settled by its own functions only.
  if (stored !== "corrupt" && stored.flow !== undefined) {
    throw clientFailure("publish_in_flight");
  }
  if (stored === "corrupt") {
    // The bytes are lost: the caller's GET-first path applies (D7c).
    clearStored(ctx);
    ctx.port.log("warn", "[protected] corrupt stored publish dropped", {
      channelId: ctx.channelId,
    });
    return null;
  }
  const resentReason = carriesReason(stored) ? reason : null;
  if (stored.op === "protect") await resolveProtect(ctx, stored.signed, true);
  else if (!(await resolveStoredSeats(ctx, stored, resentReason, showing))) {
    return null;
  }
  return stored;
}

// ---------------------------------------------------------------------------
// S2 list format (rule j)
// ---------------------------------------------------------------------------

/**
 * `formats_v2` as the bridge reads it (root advert, never a per-channel
 * server field), read at sign time (ruling D6). An absent method or any
 * answer but `true` is off: every list stays on native's choice (S1).
 */
function formatsV2On(port: ProtectedTextPort): boolean {
  return port.formatsV2?.() === true;
}

/**
 * The format of the list this device holds, from the body it has just
 * verified (verify adopts it, so it IS the held list). null: neither
 * context line, so nothing is asked of native.
 */
function heldFormat(list: { body: string }): 1 | 2 | null {
  const context = list.body.split("\n", 1)[0];
  if (context === "sloga-seat-list-v1") return 1;
  if (context === "sloga-seat-list-v2") return 2;
  return null;
}

/**
 * Rule (j): `2` only for a genesis (`"genesis"`: no list) or the first
 * list over a held v1, and only while `formats_v2` is on; else null (a
 * held v2 stays v2 natively, and native refuses `1` under v2).
 */
function nextFormat(
  port: ProtectedTextPort,
  held: { body: string } | "genesis",
): 2 | null {
  if (!formatsV2On(port)) return null;
  return held === "genesis" || heldFormat(held) === 1 ? 2 : null;
}

/**
 * `signAllowed` from THIS module's records: `memo` holds every publish
 * persisted in this session and not yet resolved, and the store holds one
 * from an earlier session. `ManagerState.publishInFlight` is NOT read: the
 * manager raises it around its own call into these flows, so reading it
 * here would refuse every sign. Concurrent flows are refused by `run`. A
 * change this flow has just passed over is in no one's way: it is resolved,
 * and only stays stored until the list signed now replaces it.
 */
function assertSignAllowed(ctx: Ctx): void {
  if (ctx.passedOver) return;
  const ok = signAllowed({
    publishInFlight: memo.has(ctx.key),
    storedPublish: ctx.port.store.get(ctx.key),
  });
  if (!ok) throw clientFailure("publish_in_flight");
}

function validSeatsArgs(seats: unknown, deviceCap: unknown): boolean {
  return (
    Array.isArray(seats) &&
    seats.every((s) => typeof s === "string" && s.length > 0) &&
    typeof deviceCap === "number" &&
    Number.isSafeInteger(deviceCap) &&
    deviceCap >= 0
  );
}

/**
 * `setSeats`' `reason`: the caller already ran `validReason(s, "header")`
 * and passes its `.reason`. Not re-validated here; only a blank one is
 * refused, which `textApi` would otherwise send as no header at all.
 */
function validReasonArg(reason: unknown): boolean {
  return (
    reason === undefined || (typeof reason === "string" && reason.trim() !== "")
  );
}

function validDeviceIds(ids: unknown): ids is string[] {
  return (
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.every((d) => typeof d === "string" && d.length > 0)
  );
}

async function run<T = void>(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
  fn: (ctx: Ctx) => Promise<T>,
): Promise<T> {
  const key = publishStoreKey(port.selfUserId, channelId);
  if (running.has(key)) throw clientFailure("publish_in_flight");
  const info = port.channelInfo(channelId);
  if (info === null || info.serverOwnerId === null) {
    throw clientFailure("channel_unknown");
  }
  running.add(key);
  try {
    return await fn({
      ops,
      port,
      channelId,
      key,
      serverOwnerId: info.serverOwnerId,
      channelName: info.name,
      signal: new AbortController().signal,
    });
  } catch (e) {
    throw toFailure(e);
  } finally {
    running.delete(key);
  }
}

// ---------------------------------------------------------------------------
// S4: history (design 4.9 "S4")
// ---------------------------------------------------------------------------

/**
 * `history_setting` as the bridge reads it (root advert, R-W4-9), read at
 * call time. An absent method or any answer but `true` is off. A boundary,
 * a `history` line and a wipe all need a v2 list, so `formats_v2` has to be
 * on as well.
 */
function historySettingOn(port: ProtectedTextPort): boolean {
  return port.historySetting?.() === true && formatsV2On(port);
}

/**
 * Refuse an S4 owner call while the setting is off. The UI offers none of
 * them then, so this is a caller defect: loud, and before any request.
 */
function assertHistorySetting(port: ProtectedTextPort, channelId: string) {
  if (historySettingOn(port)) return;
  port.log("error", "[protected] history call with history_setting off", {
    channelId,
  });
  throw clientFailure("history_setting_off");
}

/** `protect`'s `opts`: absent, or both members booleans; a wipe needs history. */
function validProtectOpts(opts: unknown): boolean {
  if (opts === undefined) return true;
  if (!isRecord(opts)) return false;
  if (typeof opts.withHistory !== "boolean") return false;
  if (typeof opts.wipe !== "boolean") return false;
  return opts.withHistory || !opts.wipe;
}

/**
 * The value of a signed body's `key:` line, or null unless there is exactly
 * one. Read for local checks only (is the answer the list that was asked
 * for); native and the server parse the body strictly.
 */
function bodyLine(body: string, key: string): string | null {
  const lines = body.split("\n").filter((l) => l.startsWith(`${key}:`));
  return lines.length === 1 ? lines[0].slice(key.length + 1) : null;
}

/** The people a signed list names, by its own body; null: not readable. */
export function signedSeats(list: { body: string }): string[] | null {
  const line = bodyLine(list.body, "seats");
  return line === null || line === "" ? null : line.split(",");
}

/** Whether a signed body seats `userId` and nobody else. */
function seatsOnly(list: { body: string }, userId: string): boolean {
  return bodyLine(list.body, "seats") === userId;
}

/** A message id (a ULID), as `publishStep` and native accept one. */
const MESSAGE_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/**
 * The id of the channel's newest message (the boundary B), or null for a
 * channel without messages. Read like the seats: a transient or unreadable
 * answer is retried with backoff, a definitive 4xx rejects.
 */
async function newestMessageId(ctx: Ctx): Promise<string | null> {
  const path = `/channels/${ctx.channelId}/messages?limit=1&sort=Latest`;
  for (let failures = 0; ; failures++) {
    const a = await request(ctx, "GET", path);
    if (a.kind === "response") {
      const { status, body } = a.response;
      if (is2xx(status)) {
        let rows: unknown[] | null = null;
        if (Array.isArray(body)) rows = body;
        else if (isRecord(body) && Array.isArray(body.messages)) {
          rows = body.messages;
        }
        if (rows !== null && rows.length === 0) return null;
        const first: unknown = rows === null ? null : rows[0];
        const id = isRecord(first) ? first._id : null;
        if (typeof id === "string" && MESSAGE_ID.test(id)) return id;
      } else if (status >= 400 && status < 500 && status !== 429) {
        throw serverFailure(a.response);
      }
    }
    await pause(ctx, publishBackoffMs(failures));
  }
}

const HISTORY_SIGN_FIELDS: readonly unknown[] = [
  "history",
  "history_boundary",
  "pre_history",
  "seats",
];

/**
 * `_seat_list_sign` for a list that says something about history; any
 * dialog (growth, wipe) is native's, inside this call. Two refusals are
 * named here: a boundary ahead of this device's clock is `clock_behind`,
 * and an S4 argument native calls invalid is a defect in this module,
 * logged loudly. `declined` and everything else pass through unchanged.
 */
async function signHistoryList(
  ctx: Ctx,
  list: {
    seats: string[];
    deviceCap: number;
    serverList: ServerSeatList | null;
    format: number | null;
  },
  op: HistorySignOp,
): Promise<unknown> {
  const history = historySignArgs(op);
  try {
    return await ctx.port.invoke("e2ee_text_seat_list_sign", {
      channelId: ctx.channelId,
      userId: ctx.port.selfUserId,
      seats: list.seats,
      deviceCap: list.deviceCap,
      serverList: list.serverList,
      format: list.format,
      authority: null,
      recovery: false,
      ...history,
      channelName: ctx.channelName,
      displayNames: ctx.port.displayNames(list.seats),
    });
  } catch (e) {
    const err = nativeErrorOf(e);
    if (err?.type === "seat_list_invalid" && err.reason === "future_boundary") {
      throw clientFailure("clock_behind");
    }
    if (
      err?.type === "invalid_argument" &&
      HISTORY_SIGN_FIELDS.includes(err.field)
    ) {
      ctx.port.log("error", "[protected] history sign arguments refused", {
        channelId: ctx.channelId,
        op: op.kind,
      });
    }
    throw toFailure(e);
  }
}

/**
 * Sign the owner-only v2 genesis over `boundary` (native refuses any other
 * seat on a boundary genesis). The answer must be the list asked for: this
 * device's version 1, v2, seating the signer alone, with that boundary and
 * the `pre_history` the caller chose; else nothing is stored or sent.
 */
async function signBoundaryGenesis(
  ctx: Ctx,
  boundary: string,
  deviceCap: number,
  wipe: boolean,
): Promise<SignedSeatList> {
  const self = ctx.port.selfUserId;
  const raw = await signHistoryList(
    ctx,
    {
      seats: [self],
      deviceCap,
      serverList: null,
      format: nextFormat(ctx.port, "genesis"),
    },
    wipe
      ? { kind: "genesis_wiped", boundary }
      : { kind: "genesis_kept", boundary },
  );
  const signed = parseSigned(raw);
  if (
    signed === null ||
    signed.version !== 1 ||
    !isOwn(ctx, signed) ||
    heldFormat(signed) !== 2 ||
    !seatsOnly(signed, self) ||
    bodyLine(signed.body, "history_boundary") !== boundary ||
    bodyLine(signed.body, "pre_history") !== (wipe ? "wiped" : "kept")
  ) {
    throw clientFailure("protect_failed");
  }
  return signed;
}

/** The two S4 shapes of a stored entry; null for anything else. */
function readHistoryEntry(ctx: StoreAt): ProtectJournalV2 | StoredWipe | null {
  const raw = ctx.port.store.get(ctx.key) ?? memo.get(ctx.key) ?? null;
  if (raw === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(v)) return null;
  if (v.op === "protect" && v.v === 2) return readProtectJournal(v);
  if (v.op === "wipe" && v.v === 1) {
    const signed = parseSigned(v.signed);
    // Anything but a stored `false` reads as "may have been sent".
    return signed === null
      ? null
      : { v: 1, op: "wipe", signed, sent: v.sent !== false };
  }
  return null;
}

type JournalReadBack =
  | { kind: "landed"; list: ServerList; snap: SeatsSnapshot }
  | { kind: "none" }
  | { kind: "other" };

/**
 * Read back a boundary protect (S4-RR-5), retried while transient. `none`:
 * the channel is not protected or holds no list. `landed`: the server's
 * list is one of `geneses`; the caller verifies THAT list (the read-back
 * one), since this does not say which genesis it was. `other`: anything
 * else a definitive answer can be.
 */
async function journalReadBack(
  ctx: Ctx,
  geneses: readonly SignedSeatList[],
): Promise<JournalReadBack> {
  for (let failures = 0; ; failures++) {
    const ch = await request(ctx, "GET", `/channels/${ctx.channelId}`);
    const seats = await request(ctx, "GET", `/channels/${ctx.channelId}/seats`);
    // The policy's read-back says whether both reads are definitive and
    // whether a list is there at all; which genesis is `protectLanded`'s.
    const rb = resolveProtectReadBack({
      channel: ch.kind === "response" ? ch.response : null,
      seats: seats.kind === "response" ? seats.response : null,
      genesis: geneses[0],
    });
    if (rb.kind !== "retry") {
      if (rb.kind === "refused") {
        if (rb.reason === "not_protected" || rb.reason === "no_list") {
          return { kind: "none" };
        }
        if (rb.reason !== "different_list") return { kind: "other" };
      }
      const snap =
        seats.kind === "response" ? parseSeats(seats.response.body) : null;
      const list = snap?.list ?? null;
      if (snap === null || list === null) return { kind: "other" };
      return protectLanded(list, geneses) === "landed"
        ? { kind: "landed", list, snap }
        : { kind: "other" };
    }
    if (overBudget(ctx, failures)) throw readBackFailure(ch, seats);
    await pause(ctx, publishBackoffMs(failures));
  }
}

/**
 * The landed read-back list: verify it (the self-pin), then generation 0.
 * The channel is protected from here on, whatever this does (R-W4-42): the
 * list stays on `ctx.landedUnfinished` until the finish went through, so
 * `protect` can tell a rejection from here apart from a protect that
 * failed. The rejection itself is unchanged for every other flow.
 */
async function finishLanded(
  ctx: Ctx,
  rb: Extract<JournalReadBack, { kind: "landed" }>,
): Promise<void> {
  ctx.landedUnfinished = rb.list;
  await finishGenesis(
    ctx,
    rb.list,
    rb.snap.asOfEpoch,
    rb.snap.asOfGroupId,
    rb.snap.asOfGeneration,
  );
  ctx.landedUnfinished = undefined;
}

function protectRefused(ctx: Ctx, reason: string): TextFlowFailure {
  ctx.port.log("warn", "[protected] protect refused", {
    channelId: ctx.channelId,
    reason,
  });
  return clientFailure("protect_failed");
}

function isAborted(e: unknown): boolean {
  return isRecord(e) && e.source === "client" && e.reason === "aborted";
}

/**
 * A boundary protect stops signing: `protect_busy`, or the re-sign or the
 * boundary read failed (`cause`). That is not a resolution: an earlier
 * genesis may be what the server holds, so read back before the stored
 * entry goes. Landed: finish it (the protect succeeded). Else reject with
 * `cause`. An abort keeps the entry for the next flow.
 */
async function giveUp(
  ctx: Ctx,
  geneses: readonly SignedSeatList[],
  cause: unknown,
): Promise<void> {
  if (isAborted(cause)) throw cause;
  const rb = await journalReadBack(ctx, geneses);
  clearStored(ctx);
  if (rb.kind !== "landed") throw cause;
  await finishLanded(ctx, rb);
}

/**
 * Protect a channel that has messages (R-W4-11): sign the owner-only
 * genesis over `boundary`, store it, PUT it. `publishStep` decides each
 * answer:
 * - a 429 re-sends the SAME bytes; a 5xx or a lost answer reads back first
 *   (landed = done) and then re-sends the SAME bytes;
 * - `ProtectHistoryMoved`: read the newest message id again and sign a new
 *   genesis over it, appended to the stored entry BEFORE its PUT. This
 *   re-sign does not pass `assertSignAllowed`: the entry it would refuse is
 *   this protect's own. A wiped re-sign is covered by native's short wipe
 *   consent, or native asks again;
 * - anything else resolves by read-back against EVERY genesis signed here.
 * `wipe_history` rides only on bytes signed `pre_history:wiped` for a
 * caller that asked for the wipe (`protectBody` throws on a mismatch).
 */
async function protectFromBoundary(
  ctx: Ctx,
  first: string,
  deviceCap: number,
  wipe: boolean,
): Promise<void> {
  let boundary = first;
  let geneses = [await signBoundaryGenesis(ctx, boundary, deviceCap, wipe)];
  storeBeforeSending(ctx, { v: 2, op: "protect", geneses, wipe }, null);
  for (let failures = 0; ; failures++) {
    const signed = geneses[geneses.length - 1];
    const answer = await request(
      ctx,
      "PUT",
      `/channels/${ctx.channelId}/protect`,
      { ...protectBody(signed, wipe), seat_list: dataSeatList(signed) },
    );
    const history = { attempt: geneses.length, boundary };
    const step = publishStep(answer, { op: "protect", failures, history });
    if (step.kind === "resend") {
      await pause(ctx, step.delayMs);
      if (step.cause === "rate_limited") continue;
      const rb = await journalReadBack(ctx, geneses);
      if (rb.kind === "none") continue;
      clearStored(ctx);
      if (rb.kind === "other") throw protectRefused(ctx, "different_list");
      await finishLanded(ctx, rb);
      return;
    }
    if (step.kind === "failed") {
      await giveUp(ctx, geneses, clientFailure("protect_busy"));
      return;
    }
    if (step.kind !== "resign") break;
    let signedAll: SignedSeatList[];
    let next: string | null;
    try {
      next = await newestMessageId(ctx);
      const again = publishStep(
        { kind: "reread", boundary: next },
        { op: "protect", failures, history },
      );
      if (again.kind !== "resign" || next === null) {
        throw clientFailure("protect_busy");
      }
      const fresh = await signBoundaryGenesis(ctx, next, deviceCap, wipe);
      signedAll = [...geneses, fresh];
      storeBeforeSending(
        ctx,
        { v: 2, op: "protect", geneses: signedAll, wipe },
        { v: 2, op: "protect", geneses, wipe },
      );
    } catch (e) {
      await giveUp(ctx, geneses, e);
      return;
    }
    boundary = next;
    geneses = signedAll;
    failures = -1;
  }
  const rb = await journalReadBack(ctx, geneses);
  clearStored(ctx);
  if (rb.kind !== "landed") throw protectRefused(ctx, rb.kind);
  await finishLanded(ctx, rb);
}

/**
 * A stored boundary protect from an earlier call (a restart, an abort).
 * Nothing is signed here. Read back first: landed = verify and finish
 * (the list is returned); a foreign list = refused. Not landed: a `kept`
 * genesis is re-sent with the SAME bytes, as the S2 entry is (the newest
 * one; its answer resolves by read-back, and a moved boundary is then a
 * refusal). An entry signed with a wipe is NEVER re-sent from here: a wipe
 * goes out only in the call that asked for it. It is dropped (null), and
 * the caller's GET-first path runs.
 */
async function resumeJournal(
  ctx: Ctx,
  journal: ProtectJournalV2,
): Promise<SignedSeatList | null> {
  const { geneses } = journal;
  const last = geneses[geneses.length - 1];
  const wiped =
    journal.wipe ||
    geneses.some((g) => bodyLine(g.body, "pre_history") !== "kept");
  for (let failures = 0; ; failures++) {
    const rb = await journalReadBack(ctx, geneses);
    if (rb.kind === "landed") {
      clearStored(ctx);
      await finishLanded(ctx, rb);
      return rb.list;
    }
    if (rb.kind === "other") {
      clearStored(ctx);
      throw protectRefused(ctx, "different_list");
    }
    if (wiped) {
      clearStored(ctx);
      ctx.port.log("warn", "[protected] unfinished wipe protect dropped", {
        channelId: ctx.channelId,
      });
      return null;
    }
    storeBeforeSending(ctx, journal, journal);
    const answer = await request(
      ctx,
      "PUT",
      `/channels/${ctx.channelId}/protect`,
      { seat_list: dataSeatList(last) },
    );
    const step = publishStep(answer, { op: "protect", failures });
    if (step.kind !== "resend") break;
    if (overBudget(ctx, failures)) throw transientFailure(answer);
    await pause(ctx, step.delayMs);
  }
  const rb = await journalReadBack(ctx, geneses);
  clearStored(ctx);
  if (rb.kind !== "landed") throw protectRefused(ctx, rb.kind);
  await finishLanded(ctx, rb);
  return rb.list;
}

/**
 * F3's write-ahead for the wipe list: `sent` is stored BEFORE the POST, or
 * nothing is sent (`storeBeforeSending`): a later flow would drop bytes the
 * server may hold, or send what the store holds instead.
 */
function wipeWriteAhead(ctx: Ctx, entry: StoredWipe): StoredWipe {
  const sent: StoredWipe = { ...entry, sent: true };
  storeBeforeSending(ctx, sent, null);
  return sent;
}

/**
 * POST the SAME wipe-list bytes until resolved, then read back and verify
 * as after any seat list. A 429, a 5xx or a lost answer re-sends them (the
 * server answers a byte-identical retry without writing again). A 4xx is a
 * refusal and uses the bytes up: a plain `InvalidOperation` (a legal hold,
 * no boundary) is `wipe_refused`, any other keeps its server type.
 */
async function postWipe(ctx: Ctx, entry: StoredWipe): Promise<void> {
  const sent = wipeWriteAhead(ctx, entry);
  for (let failures = 0; ; failures++) {
    const answer = await request(
      ctx,
      "POST",
      `/channels/${ctx.channelId}/history_wipe`,
      dataSeatList(sent.signed),
    );
    const step = publishStep(answer, { op: "seats", failures });
    if (step.kind === "resend") {
      await pause(ctx, step.delayMs);
      continue;
    }
    clearStored(ctx);
    if (step.kind === "resolved_ok") break;
    if (answer.kind !== "response") throw clientFailure("publish_refused");
    if (step.kind === "resolved_refused" && step.type === "InvalidOperation") {
      ctx.port.log("warn", "[protected] history wipe refused", {
        channelId: ctx.channelId,
      });
      throw clientFailure("wipe_refused");
    }
    throw serverFailure(answer.response);
  }
  await finishSeats(ctx);
}

/**
 * A stored wipe list from an earlier call, GET first (D7c). Nothing is
 * signed or sent here, whoever calls (R-W4-34): a wipe request goes out
 * only in the call that showed native's dialog for it.
 * - On the server already: finish it (verify, removals). Returns true.
 * - Anything else (not landed yet, or overtaken by another list): the bytes
 *   are dropped and the caller carries on over what the server holds.
 *   Returns false. No flow is held up by one (R-W4-28: an unseat must not
 *   wait behind a wipe whose answer was lost), and an overtaken one fails
 *   nothing: the caller reads the server's list itself.
 * Dropping is a clean continue because native keeps nothing from a sign (a
 * list is held only once verify accepts the read-back), so the next sign
 * builds on the server's list. Re-sending instead is not an option: the
 * seat route refuses a list that moves `kept` to `wiped`, and the wipe
 * route would start a wipe nobody confirmed in this call. The cost, unlike
 * a plain seat publish (F3): if the lost request still arrives, two lists
 * of this device exist at one version. Arriving after the new list it is
 * refused as stale; arriving before it, the wipe the owner confirmed lands,
 * the new list is refused once, and the next flow builds on the wiped list.
 */
async function settleStoredWipe(ctx: Ctx, entry: StoredWipe): Promise<boolean> {
  const { signed } = entry;
  const l = (await readSeats(ctx)).list;
  if (
    l !== null &&
    l.version === signed.version &&
    l.body === signed.body &&
    l.signature === signed.signature
  ) {
    clearStored(ctx);
    await finishSeats(ctx);
    return true;
  }
  clearStored(ctx);
  ctx.port.log(
    entry.sent ? "warn" : "info",
    "[protected] history wipe not on the server: dropped",
    { channelId: ctx.channelId, sent: entry.sent },
  );
  return false;
}

/** Whether a signed body says the earlier messages are wiped. */
function signedWiped(list: { body: string }): boolean {
  return bodyLine(list.body, "pre_history") === "wiped";
}

/** What a rejection was, for a log line: its source and tag (D16). */
function failureTag(e: unknown): { source: string; tag: string | null } {
  const f = toFailure(e);
  switch (f.source) {
    case "client":
      return { source: f.source, tag: f.reason };
    case "native":
      return { source: f.source, tag: f.error.type };
    case "server":
      return { source: f.source, tag: f.type };
    default:
      return { source: f.source, tag: null };
  }
}

// ---------------------------------------------------------------------------
// Public flows (A1 `OwnerFlows`)
// ---------------------------------------------------------------------------

/**
 * Protect a channel (design 6.3 "Protect"): genesis list signed with
 * `server_list: null` (the owner is always seated), persisted, PUT until
 * resolved, read back, verified (the self-pin), then the generation-0 group.
 *
 * `opts` (S4, R-W4-11). Absent, or `withHistory: false`: exactly the flow
 * above. `withHistory: true` protects a channel that already has messages
 * (refused while `history_setting` is off): an owner-only genesis over the
 * newest message (`protectFromBoundary`), then `seats` through `setSeats`
 * with its own growth dialog. If that second step fails for any reason (a
 * declined dialog included) the channel stays protected and nothing is
 * rolled back (R-W4-35). The seats are then read once more: with the owner
 * alone on the list this rejects `protected_members_pending`; with anyone
 * else on it (the member list landed before the step failed), or when that
 * read gives no list, it rejects `protected_members_unconfirmed` (RB2).
 * A channel that turns out to have no message is protected by
 * the flow above (no boundary, and no wipe: there is nothing to delete).
 * `wipe: true` signs the genesis `pre_history: "wiped"` behind native's
 * dialog and is valid only with `withHistory`.
 *
 * `wipe_not_done` (audit B7): the caller asked for the wipe, but the list
 * that protects the channel was signed by an earlier call (a stored entry
 * that resumed, or this device's genesis found on the server) and does not
 * say `wiped`. Nothing is signed to change that here: the channel is
 * protected, the earlier messages are still there, and the caller is told.
 * It is reported after the member step. When that step failed as well the
 * caller hears both (RB3): `wipe_not_done_members_pending` or
 * `wipe_not_done_members_unconfirmed`, split as above.
 *
 * R-W4-40, the one exception to R-W4-34: with `wipe: true` every call signs
 * its genesis through native and never re-sends stored bytes, but whether
 * that sign shows a dialog is native's decision. Native keeps the owner's
 * confirmation for the channel in memory for 60 s, so a second call inside
 * that window, on a channel that is still unprotected, can sign and send
 * `wipe_history` without a dialog of its own.
 *
 * R-W4-42: once a read-back shows the boundary genesis on the server, a
 * rejection of what follows (the verify with its pin, the group create) is
 * not a failed protect either. The member step is skipped, the cause is
 * logged by its tag, and the call rejects `protected_members_unconfirmed`,
 * or `wipe_not_done_members_unconfirmed` when a wipe was asked for and the
 * landed list does not say `wiped`.
 */
export async function protect(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
  seats: string[],
  deviceCap: number,
  opts?: { withHistory: boolean; wipe: boolean },
): Promise<void> {
  if (!validSeatsArgs(seats, deviceCap) || !validProtectOpts(opts)) {
    throw clientFailure("invalid_argument");
  }
  const withHistory = opts?.withHistory === true;
  const wipe = withHistory && opts?.wipe === true;
  if (withHistory) assertHistorySetting(port, channelId);
  const self = port.selfUserId;
  const genesisSeats = [self, ...seats.filter((s) => s !== self)];
  const unique = [...new Set(genesisSeats)];
  // S4: the genesis that landed seats the owner alone, so the picked
  // members still need a seat list of their own.
  let ownerOnly = false;
  // B7: the list that landed is one an earlier call signed, without the
  // wipe this call asked for.
  let wipeMissed = false;
  // R-W4-42: this call's context, and the landed list whose finish failed.
  const flow: { ctx: Ctx | null } = { ctx: null };
  const unfinished: { list: ServerList | null } = { list: null };
  await run(ops, port, channelId, async (ctx) => {
    flow.ctx = ctx;
    const boundaryEntry = readHistoryEntry(ctx)?.op === "protect";
    const resumed = await resumeStored(ctx, null);
    if (resumed?.op === "protect") {
      ownerOnly =
        (withHistory || boundaryEntry) && seatsOnly(resumed.signed, self);
      wipeMissed = wipe && !signedWiped(resumed.signed);
      return;
    }
    assertSignAllowed(ctx);
    const snap = await readSeats(ctx);
    if (snap.list !== null) {
      // Already protected. Crash recovery (D7c, D21): this device's own
      // genesis landed but was never verified / its group never created.
      if (snap.list.version === 1 && isOwn(ctx, snap.list)) {
        await finishGenesis(
          ctx,
          snap.list,
          snap.asOfEpoch,
          snap.asOfGroupId,
          snap.asOfGeneration,
        );
        ownerOnly = withHistory && seatsOnly(snap.list, self);
        wipeMissed = wipe && !signedWiped(snap.list);
        return;
      }
      throw clientFailure("protect_failed");
    }
    if (withHistory) {
      const boundary = await newestMessageId(ctx);
      if (boundary !== null) {
        await protectFromBoundary(ctx, boundary, deviceCap, wipe);
        ownerOnly = true;
        return;
      }
      ctx.port.log("info", "[protected] no message yet: plain protect", {
        channelId,
      });
    }
    const raw = await port.invoke("e2ee_text_seat_list_sign", {
      channelId,
      userId: self,
      seats: unique,
      deviceCap,
      serverList: null,
      format: nextFormat(port, "genesis"),
      authority: null,
      recovery: false,
      ...historySignArgs({ kind: "plain" }),
      channelName: ctx.channelName,
      displayNames: port.displayNames(unique),
    });
    const signed = parseSigned(raw);
    if (signed === null || signed.version !== 1 || !isOwn(ctx, signed)) {
      throw clientFailure("protect_failed");
    }
    await publishProtect(ctx, signed, false);
  }).catch((e: unknown) => {
    const list = flow.ctx?.landedUnfinished;
    if (list === undefined) throw e;
    // The read-back showed this device's genesis on the server: the channel
    // is protected, and only the steps after that failed.
    unfinished.list = list;
    port.log("error", "[protected] protected, the landed list not finished", {
      channelId,
      ...failureTag(e),
    });
  });
  if (unfinished.list !== null) {
    // No member step: it needs the list verified and the group created.
    // Who is seated is not known here, so the reason is the one that
    // claims less. A ticked wipe counts as done only when the landed list
    // itself says `wiped`.
    throw clientFailure(
      wipe && !signedWiped(unfinished.list)
        ? "wipe_not_done_members_unconfirmed"
        : "protected_members_unconfirmed",
    );
  }
  let membersPending = false;
  let seated: SeatedNow = "unknown";
  if (ownerOnly && unique.length > 1) {
    try {
      await setSeats(ops, port, channelId, unique, deviceCap);
    } catch (e) {
      // R-W4-35: the protect itself went through. Whatever stopped the
      // member list (a declined dialog included), the caller hears that the
      // members are still to be added, not that protecting failed.
      membersPending = true;
      port.log("warn", "[protected] protected, members not added", {
        channelId,
        ...failureTag(e),
      });
      // RB2: the rejection can come after the member list landed (its
      // read-back, verify or removals failed), so who is seated is read
      // again rather than assumed.
      seated = await seatedAfterMemberStep(ops, port, channelId, self);
    }
  }
  const ownerAlone = seated === "owner";
  if (wipeMissed) {
    port.log("warn", "[protected] protected, the wipe asked for was not done", {
      channelId,
      membersPending,
    });
    // RB3: when the member step failed as well, the caller hears both.
    if (!membersPending) throw clientFailure("wipe_not_done");
    throw clientFailure(
      ownerAlone
        ? "wipe_not_done_members_pending"
        : "wipe_not_done_members_unconfirmed",
    );
  }
  if (membersPending) {
    throw clientFailure(
      ownerAlone
        ? "protected_members_pending"
        : "protected_members_unconfirmed",
    );
  }
}

/** Who the server's seat list names after a failed member step. */
type SeatedNow = "owner" | "more" | "unknown";

/**
 * One read of the seats after `protect`'s member step rejected (RB2).
 * `owner`: the list seats the owner alone. `more`: it names someone else
 * too. `unknown`: no answer, an unreadable one, or no list. One request and
 * no retry: this only picks which of two reasons the caller hears, and
 * anything but a readable owner-only list picks the one that claims less.
 * The list is the server's word, not verified here; the seat list the page
 * shows under the line is the verified one.
 */
async function seatedAfterMemberStep(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
  self: string,
): Promise<SeatedNow> {
  let seated: SeatedNow = "unknown";
  try {
    await run(ops, port, channelId, async (ctx) => {
      const a = await request(ctx, "GET", `/channels/${channelId}/seats`);
      if (a.kind !== "response" || !is2xx(a.response.status)) return;
      const list = parseSeats(a.response.body)?.list ?? null;
      if (list !== null) seated = seatsOnly(list, self) ? "owner" : "more";
    });
  } catch (e) {
    port.log("warn", "[protected] seats not read after the member step", {
      channelId,
      ...failureTag(e),
    });
  }
  return seated;
}

/**
 * Change the seat list (design 6.3 "Seat a member" / "Owner unseat"):
 * verify the server's current list, sign the next version from it,
 * persist, PUT until resolved, read back + verify, then Remove every leaf
 * whose user is off the new list.
 *
 * `reason` (S2 D40): the caller's already validated
 * `validReason(s, "header").reason`, sent as `X-Audit-Log-Reason` on every
 * seat PUT of this flow. When the stored publish is one the server refused
 * for its reason, that publish IS this change: it is re-sent byte for byte
 * with the reason, and nothing is signed.
 */
export async function setSeats(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
  seats: string[],
  deviceCap: number,
  reason?: string,
): Promise<void> {
  if (!validSeatsArgs(seats, deviceCap) || !validReasonArg(reason)) {
    throw clientFailure("invalid_argument");
  }
  const sentReason = reason ?? null;
  await run(ops, port, channelId, async (ctx) => {
    const resumed = await resumeStored(ctx, sentReason);
    if (resumed?.reasonRequired === true) return;
    assertSignAllowed(ctx);
    const snap = await readSeats(ctx);
    if (snap.list === null) throw clientFailure("not_protected");
    // `_sign` refuses `seat_list_behind` unless the server's list is the
    // one this device verified: verify it first (design 9.2).
    await verifyList(
      ctx,
      snap.list,
      snap.asOfEpoch,
      snap.asOfGroupId,
      snap.asOfGeneration,
    );
    await signSeats(ctx, snap.list, seats, deviceCap, sentReason);
  });
}

/** Sign the next list over the verified `list`, store it and publish it. */
async function signSeats(
  ctx: Ctx,
  list: ServerList,
  seats: string[],
  deviceCap: number,
  reason: string | null,
): Promise<void> {
  const { port, channelId } = ctx;
  const unique = [...new Set(seats)];
  const raw = await port.invoke("e2ee_text_seat_list_sign", {
    channelId,
    userId: port.selfUserId,
    seats: unique,
    deviceCap,
    serverList: { version: list.version, body: list.body },
    format: nextFormat(port, list),
    authority: null,
    recovery: false,
    ...historySignArgs({ kind: "plain" }),
    channelName: ctx.channelName,
    displayNames: port.displayNames(unique),
  });
  const signed = parseSigned(raw);
  if (
    signed === null ||
    signed.version !== list.version + 1 ||
    !isOwn(ctx, signed)
  ) {
    throw clientFailure("publish_refused");
  }
  const entry: StoredPublish = {
    v: 1,
    op: "seats",
    signed,
    answer: "unsent",
  };
  persist(ctx, entry);
  await publishSeats(ctx, entry, reason);
}

// ---------------------------------------------------------------------------
// Many channels of a Protected server in one approval
// ---------------------------------------------------------------------------

/** What the next list of a channel is signed over. */
export interface BatchBase {
  /** Exactly the list the server serves, verified and held here. */
  list: { version: number; body: string };
  seats: string[];
  /** The served snapshot: whom the server released. */
  snapshot: Record<string, unknown>;
}

/**
 * One channel while a batch holds it: no other owner flow can sign for it
 * between the reading and the storing, dialogs included.
 */
export interface BatchChannel {
  readonly channelId: string;
  /**
   * Settles what is stored for the channel, then reads and verifies.
   * `reason`: see `giveReason`.
   */
  base(reason?: string | null): Promise<BatchBase>;
  /** A list that only leaves people out: signed without a dialog. */
  leaveOut(seats: string[]): Promise<void>;
  /** Stores a signed list. Throws, and nothing may be sent, if it can't. */
  store(signed: SignedSeatList, over: BatchBase, opts: BatchStore): void;
  /**
   * Sends the stored list and follows it; rejects while unanswered.
   * `reason`: see `giveReason`.
   */
  sendStored(reason?: string | null): Promise<void>;
}

export interface BatchStore {
  ownerDevices: boolean;
  reason: string | null;
}

/** Transient answers one call waits out; then the list stays stored. */
export const BATCH_RETRY_BUDGET = 4;

/**
 * Runs `fn` with every one of the channels held that no other owner flow
 * has; `busy` names the others.
 */
export async function withBatchChannels<T>(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelIds: readonly string[],
  fn: (held: BatchChannel[], busy: string[]) => Promise<T>,
): Promise<T> {
  const mine: string[] = [];
  const held: BatchChannel[] = [];
  const busy: string[] = [];
  try {
    for (const channelId of new Set(channelIds)) {
      const key = publishStoreKey(port.selfUserId, channelId);
      const info = port.channelInfo(channelId);
      if (running.has(key) || !info || info.serverOwnerId === null) {
        busy.push(channelId);
        continue;
      }
      running.add(key);
      mine.push(key);
      held.push(
        batchChannel({
          ops,
          port,
          channelId,
          key,
          serverOwnerId: info.serverOwnerId,
          channelName: info.name,
          signal: new AbortController().signal,
          retryBudget: BATCH_RETRY_BUDGET,
        }),
      );
    }
    return await fn(held, busy);
  } finally {
    for (const key of mine) running.delete(key);
  }
}

/**
 * A stored list the server wants a reason for takes the one given now. One of
 * a server batch keeps it, whatever the list was signed for: nobody else can
 * give it a reason, and a restart must not lose it. Any other gets it for this
 * time only, as `carriesReason` allows. Answers what to send along.
 */
function giveReason(ctx: Ctx, reason: string | null): string | null {
  const stored = reason === null ? null : readStored(ctx);
  if (
    stored === null ||
    stored === "corrupt" ||
    stored.reasonRequired !== true
  ) {
    return null;
  }
  if (stored.server !== undefined) {
    persist(ctx, { ...stored, server: { reason } });
  }
  return carriesReason(stored) ? reason : null;
}

function batchChannel(ctx: Ctx): BatchChannel {
  const read = async (): Promise<
    BatchBase & { full: ServerList; cap: number }
  > => {
    const snap = await readSeats(ctx);
    if (snap.list === null) throw clientFailure("not_protected");
    const verdict = await verifyList(
      ctx,
      snap.list,
      snap.asOfEpoch,
      snap.asOfGroupId,
      snap.asOfGeneration,
    );
    return {
      list: { version: snap.list.version, body: snap.list.body },
      seats: verdict.seats,
      snapshot: snap.body,
      full: snap.list,
      cap: verdict.device_cap,
    };
  };
  const failing = <T>(run: () => Promise<T>): Promise<T> =>
    run().catch((e: unknown) => {
      throw toFailure(e);
    });
  return {
    channelId: ctx.channelId,
    base: (reason = null) =>
      failing(async () => {
        await resumeStored(ctx, giveReason(ctx, reason));
        assertSignAllowed(ctx);
        return read();
      }),
    leaveOut: (seats) =>
      failing(async () => {
        assertSignAllowed(ctx);
        const now = await read();
        const keep = new Set(seats);
        await signSeats(
          ctx,
          now.full,
          now.seats.filter((id) => keep.has(id)),
          now.cap,
          null,
        );
      }),
    store: (raw, over, opts) => {
      const signed = parseSigned(raw);
      if (
        signed === null ||
        signed.version !== over.list.version + 1 ||
        !isOwn(ctx, signed)
      ) {
        throw clientFailure("publish_refused");
      }
      storeBeforeSending(
        ctx,
        {
          v: 1,
          op: "seats",
          signed,
          ...(opts.ownerDevices ? { ownerDevices: true as const } : {}),
          server: { reason: opts.reason },
          answer: "unsent",
        },
        null,
      );
    },
    sendStored: (reason = null) =>
      failing(async () => {
        const given = giveReason(ctx, reason);
        const entry = readStored(ctx);
        if (entry === null || entry === "corrupt") return;
        await resolveStoredSeats(ctx, entry, given);
      }),
  };
}

/** Whether a list a batch signed for the channel is still on its way. */
export function batchListStored(
  port: ProtectedTextPort,
  channelId: string,
): boolean {
  const e = readStored({
    port,
    key: publishStoreKey(port.selfUserId, channelId),
  });
  return e !== null && e !== "corrupt" && e.server !== undefined;
}

/**
 * S2 (design 4.10, 8.3): re-sign the channel authority naming
 * `ownerDevices`, then the next seat list carrying it. Verifies the
 * server's current list first (as `setSeats`), then `_authority_sign`
 * (ALWAYS a native dialog), then `_seat_list_sign` with that authority
 * over the same seats and device cap, persists, and PUTs until resolved.
 * A retry of this flow re-sends the stored bytes (4.9): it never shows the
 * dialog again and never re-signs.
 */
export async function signOwnerDevices(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
  ownerDevices: string[],
): Promise<void> {
  if (!validDeviceIds(ownerDevices)) {
    throw clientFailure("invalid_argument");
  }
  await run(ops, port, channelId, async (ctx) => {
    const resumed = await resumeStored(ctx, null);
    if (resumed?.ownerDevices === true) return;
    assertSignAllowed(ctx);
    const snap = await readSeats(ctx);
    if (snap.list === null) throw clientFailure("not_protected");
    const verdict = await verifyList(
      ctx,
      snap.list,
      snap.asOfEpoch,
      snap.asOfGroupId,
      snap.asOfGeneration,
    );
    // An authority rides on a v2 list only (native refuses it on v1): with
    // no v2 list held and no upgrade allowed, refuse before any dialog.
    const format = nextFormat(port, snap.list);
    if (heldFormat(snap.list) !== 2 && format !== 2) {
      throw clientFailure("authority_needs_v2");
    }
    const self = port.selfUserId;
    const authority = parseAuthority(
      await port.invoke("e2ee_text_authority_sign", {
        channelId,
        userId: self,
        ownerDevices: [...ownerDevices],
        channelName: ctx.channelName,
        displayNames: port.displayNames([self]),
      }),
    );
    if (authority === null || authority === undefined) {
      throw clientFailure("publish_refused");
    }
    const raw = await port.invoke("e2ee_text_seat_list_sign", {
      channelId,
      userId: self,
      seats: verdict.seats,
      deviceCap: verdict.device_cap,
      serverList: { version: snap.list.version, body: snap.list.body },
      format,
      authority,
      recovery: false,
      ...historySignArgs({ kind: "plain" }),
      channelName: ctx.channelName,
      displayNames: port.displayNames(verdict.seats),
    });
    const signed = parseSigned(raw);
    if (
      signed === null ||
      signed.version !== snap.list.version + 1 ||
      !isOwn(ctx, signed) ||
      signed.authority?.body !== authority.body ||
      signed.authority.signature !== authority.signature
    ) {
      throw clientFailure("publish_refused");
    }
    const entry: StoredPublish = {
      v: 1,
      op: "seats",
      signed,
      ownerDevices: true,
      answer: "unsent",
    };
    persist(ctx, entry);
    await publishSeats(ctx, entry, null);
  });
}

/** Device ids of this user's listing (`GET /e2ee/devices/{self}` rows). */
function ownDeviceIds(listing: unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const row of listing) {
    if (isRecord(row) && typeof row.device_id === "string") {
      if (row.device_id !== "") ids.add(row.device_id);
    }
  }
  return ids;
}

/**
 * `_owner_handover_sign` (ALWAYS a native dialog) to `toDeviceId` of this
 * user. `identity_pin_required` for this user pins the own devices from
 * the complete listing and asks ONCE more (D18); native shows the dialog
 * only after its own checks pass. The answer must be the statement asked
 * for (this channel, from this device, to the target of this user), else
 * nothing is published.
 */
async function signHandover(
  ctx: Ctx,
  toDeviceId: string,
): Promise<SignedHandover> {
  const self = ctx.port.selfUserId;
  const args = {
    channelId: ctx.channelId,
    userId: self,
    toUserId: self,
    toDeviceId,
    channelName: ctx.channelName,
    displayNames: ctx.port.displayNames([self]),
  };
  let pinned = false;
  for (;;) {
    let raw: unknown;
    try {
      raw = await ctx.port.invoke("e2ee_text_owner_handover_sign", args);
    } catch (e) {
      const err = nativeErrorOf(e);
      if (
        err?.type === "identity_pin_required" &&
        !pinned &&
        err.user_id === self &&
        typeof err.device_id === "string"
      ) {
        pinned = true;
        await pinIdentity(ctx, self, err.device_id);
        continue;
      }
      throw toFailure(e);
    }
    const h = parseHandover(raw);
    const f = h === null ? null : handoverFields(h.body);
    if (
      h === null ||
      f === null ||
      f.get("channel_id") !== ctx.channelId ||
      f.get("from_user_id") !== self ||
      f.get("from_device_id") !== ctx.port.selfDeviceId ||
      f.get("to_user_id") !== self ||
      f.get("to_device_id") !== toDeviceId
    ) {
      throw clientFailure("publish_refused");
    }
    return h;
  }
}

/**
 * S2-D42 "Move ownership key" (design 4.6, 6.3 K0 to K1; W3 plan D19):
 * hand the owner key from THIS device to `toDeviceId`, another device of
 * this user. Same user only (S2-D4 cross-user handover is [b]).
 *
 * What native and the server require, and how it is met:
 * - Only the signing device hands over: native `_owner_handover_sign`
 *   wants this device to be the pinned owner device (`not_owner`), and the
 *   server's 4.3 step 8 wants the statement `from` the list's signer
 *   device. So the server's list must verify as signed by this device,
 *   else `not_signing_device` before any dialog.
 * - The statement rides on the NEXT list, signed by THIS device: the same
 *   seats and device cap as the verified list (no growth, so no list
 *   dialog), `serverList` = that list, no authority passed, format by rule
 *   (j). The PUT carries it as `handover`; the server appends it to the
 *   stored chain. The pin stays here until the target publishes a list it
 *   signed (it qualifies through the held chain; members walk to it).
 * - Under a served authority the chain qualifies no one (native
 *   `require_owner_device`): the target could never sign, so it is refused
 *   (`authority_held`); the owner devices change through `authoritySign`.
 * - The target must be in this user's listing (`handover_target_not_own`)
 *   and is never this device (`handover_self_target`). Native also wants
 *   it pinned and holding a leaf in the active group.
 * - Persisted with the list bytes (D7c) and PUT until resolved. A retry
 *   of the same move resumes the stored bytes and the stored statement and
 *   signs nothing (4.9).
 */
export async function moveOwnerKey(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
  toDeviceId: string,
): Promise<void> {
  if (typeof toDeviceId !== "string" || toDeviceId === "") {
    throw clientFailure("invalid_argument");
  }
  if (toDeviceId === port.selfDeviceId) {
    throw clientFailure("handover_self_target");
  }
  await run(ops, port, channelId, async (ctx) => {
    const settled = await resumeStored(ctx, null);
    if (
      settled?.handover !== undefined &&
      handoverTarget(settled.handover) === toDeviceId
    ) {
      return;
    }
    assertSignAllowed(ctx);
    const self = port.selfUserId;
    // F-R8: a target registered since the bridge cached its listing.
    const { listing } = await port.ownDeviceListing({ want: [toDeviceId] });
    if (!ownDeviceIds(listing).has(toDeviceId)) {
      throw clientFailure("handover_target_not_own");
    }
    const snap = await readSeats(ctx);
    if (snap.list === null) throw clientFailure("not_protected");
    const verdict = await verifyList(
      ctx,
      snap.list,
      snap.asOfEpoch,
      snap.asOfGroupId,
      snap.asOfGeneration,
    );
    if (
      verdict.signer_user_id !== self ||
      verdict.signer_device_id !== port.selfDeviceId
    ) {
      throw clientFailure("not_signing_device");
    }
    if (snap.list.authority !== undefined) {
      throw clientFailure("authority_held");
    }
    const handover = await signHandover(ctx, toDeviceId);
    const raw = await port.invoke("e2ee_text_seat_list_sign", {
      channelId,
      userId: self,
      seats: verdict.seats,
      deviceCap: verdict.device_cap,
      serverList: { version: snap.list.version, body: snap.list.body },
      format: nextFormat(port, snap.list),
      authority: null,
      recovery: false,
      ...historySignArgs({ kind: "plain" }),
      channelName: ctx.channelName,
      displayNames: port.displayNames(verdict.seats),
    });
    const signed = parseSigned(raw);
    if (
      signed === null ||
      signed.version !== snap.list.version + 1 ||
      !isOwn(ctx, signed) ||
      signed.authority !== undefined
    ) {
      throw clientFailure("publish_refused");
    }
    const entry: StoredPublish = {
      v: 1,
      op: "seats",
      signed,
      handover,
      answer: "unsent",
    };
    persist(ctx, entry);
    await publishSeats(ctx, entry, null);
  });
}

/**
 * S2 (d) FX-R, design 6.3 "Owner signing device lost" (S2-D17d, S2-D22,
 * #213) with 4.9 and D7c: the recovery list is a stored publish like any
 * other list this device signs.
 * - A stored recovery publish is resumed FIRST: read back
 *   (`resolveStoredSeats`: landed = finish, server one behind = the SAME
 *   bytes re-sent, anything else = dropped as refused). No dialog, nothing
 *   signed, whatever the manager's checks would say now.
 * - Otherwise another flow's stored publish resolves first (D7c), then
 *   `plan.sign` (the dialog, after the manager's checks). Its result must
 *   be a signed list of this device at the server version + 1; it is
 *   persisted BEFORE anything is created or sent, then `plan.ensureLeaf`
 *   (the successor, #213) and the PUT loop.
 * - One call gives up after `plan.retryBudget` transient answers; the
 *   entry stays, so the next call re-sends the same bytes (never a fresh
 *   signature). The manager refreshes after every call.
 * - FXO (FXL audit M1): except a stored recovery publish refused for its
 *   reason header (`dropRefusedRecovery`): no reason rides on a recovery,
 *   so it is dropped and this call signs afresh behind the dialog.
 */
export async function recoverOwnership(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
  plan: RecoveryPlan,
): Promise<void> {
  await run(ops, port, channelId, async (base) => {
    const ctx: Ctx = { ...base, recovery: plan };
    dropRefusedRecovery(base);
    const stored = readStored(base);
    if (
      stored !== null &&
      stored !== "corrupt" &&
      stored.recovery === true &&
      stored.flow === undefined
    ) {
      await resolveStoredSeats(ctx, stored, null);
      return;
    }
    await resumeStored(base, null);
    assertSignAllowed(base);
    const { signed: raw, serverVersion } = await plan.sign();
    const signed = parseSigned(raw);
    if (
      signed === null ||
      !Number.isSafeInteger(serverVersion) ||
      signed.version !== serverVersion + 1 ||
      !isOwn(base, signed)
    ) {
      throw clientFailure("publish_refused");
    }
    const entry: StoredPublish = {
      v: 1,
      op: "seats",
      signed,
      recovery: true,
      answer: "unsent",
    };
    persist(base, entry);
    // From `base` as it is now, with what it passed over
    await publishSeats({ ...base, recovery: plan }, entry, null);
  });
}

/** Lists `listToFollow` reads before it gives up on one that stays. */
const HISTORY_LIST_READS = 4;

/**
 * The served list, verified, that a new history list follows. Before
 * history is shown again (`visible`), the epoch in use has to have begun
 * under a list that hides it: what was sent since it was hidden would
 * otherwise be handed to new members with the rest. Decided over the list
 * just read, so it does not matter who hid it, or when. That takes a moment,
 * so the list is read again after it.
 */
async function listToFollow(ctx: Ctx, visible: boolean) {
  let landed: number | null = null;
  for (let n = 0; n < HISTORY_LIST_READS; n++) {
    const { list, asOfEpoch, asOfGroupId, asOfGeneration } =
      await readSeats(ctx);
    if (list === null) throw clientFailure("not_protected");
    const verdict = await verifyList(
      ctx,
      list,
      asOfEpoch,
      asOfGroupId,
      asOfGeneration,
    );
    if (
      !visible ||
      list.version === landed ||
      asOfGroupId === null ||
      heldFormat(list) !== 2 ||
      bodyLine(list.body, "history") === "visible"
    ) {
      return { list, verdict };
    }
    await ctx.ops.landHiddenHistory(ctx.channelId, asOfGroupId);
    landed = list.version;
  }
  throw clientFailure("history_hide_pending");
}

/**
 * S4 (design 6.3 "History setting"): sign the next list with its `history`
 * line set to `visible` / `hidden` over the same seats and device cap,
 * then publish it as any seat list (`publishSeats`: same bytes until
 * resolved, read back, verify). hidden -> visible is growth, so native
 * shows its dialog inside the sign call; `declined` changes nothing.
 * Refused while `history_setting` is off. Never signed as a recovery list,
 * and an unresolved recovery publish refuses this flow like every other
 * (FX-R). A retry of the same change resumes the stored bytes: no dialog,
 * nothing signed.
 */
export async function setHistory(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
  visible: boolean,
): Promise<void> {
  if (typeof visible !== "boolean") throw clientFailure("invalid_argument");
  assertHistorySetting(port, channelId);
  const history: HistorySetting = visible ? "visible" : "hidden";
  await run(ops, port, channelId, async (ctx) => {
    const resumed = await resumeStored(ctx, null, visible);
    if (resumed?.history === history) return;
    assertSignAllowed(ctx);
    const { list, verdict } = await listToFollow(ctx, visible);
    const raw = await signHistoryList(
      ctx,
      {
        seats: verdict.seats,
        deviceCap: verdict.device_cap,
        serverList: { version: list.version, body: list.body },
        format: nextFormat(port, list),
      },
      { kind: "set_history", history, recovery: false },
    );
    const signed = parseSigned(raw);
    if (
      signed === null ||
      signed.version !== list.version + 1 ||
      !isOwn(ctx, signed) ||
      bodyLine(signed.body, "history") !== history
    ) {
      throw clientFailure("publish_refused");
    }
    const entry: StoredPublish = {
      v: 1,
      op: "seats",
      signed,
      history,
      answer: "unsent",
    };
    persist(ctx, entry);
    await publishSeats(ctx, entry, null);
  });
}

/**
 * S4 (design 4.9 "S4", S4-D20): delete the messages from before the channel
 * was protected. Signs the one-change wipe list (the held list with
 * `pre_history: "wiped"`; native's dialog is the only confirmation and
 * `declined` signs nothing), stores it, then
 * `POST /channels/:id/history_wipe`.
 * - A stored wipe list is settled FIRST (R-W4-34): on the server = done,
 *   nothing signed or sent. Otherwise it is dropped, however old, and this
 *   call signs a new list behind native's dialog: stored wipe bytes are
 *   never POSTed by a later call.
 * - Already wiped (the verified list says so, or native answers
 *   `seat_list_rollback`): done, nothing signed or sent.
 * - Refused while `history_setting` is off.
 */
export async function wipeHistory(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
): Promise<void> {
  assertHistorySetting(port, channelId);
  await run(ops, port, channelId, async (ctx) => {
    const stored = readHistoryEntry(ctx);
    if (stored !== null && stored.op === "wipe") {
      if (await settleStoredWipe(ctx, stored)) return;
    } else {
      await resumeStored(ctx, null);
    }
    assertSignAllowed(ctx);
    const snap = await readSeats(ctx);
    if (snap.list === null) throw clientFailure("not_protected");
    const verdict = await verifyList(
      ctx,
      snap.list,
      snap.asOfEpoch,
      snap.asOfGroupId,
      snap.asOfGeneration,
    );
    if (signedWiped(snap.list)) return;
    let raw: unknown;
    try {
      raw = await signHistoryList(
        ctx,
        {
          seats: verdict.seats,
          deviceCap: verdict.device_cap,
          serverList: { version: snap.list.version, body: snap.list.body },
          format: nextFormat(port, snap.list),
        },
        { kind: "wipe" },
      );
    } catch (e) {
      // Native says the wipe is already held: nothing left to do.
      if (nativeErrorOf(e)?.type === "seat_list_rollback") return;
      throw e;
    }
    const signed = parseSigned(raw);
    if (
      signed === null ||
      signed.version !== snap.list.version + 1 ||
      !isOwn(ctx, signed) ||
      !signedWiped(signed)
    ) {
      throw clientFailure("publish_refused");
    }
    const entry: StoredWipe = { v: 1, op: "wipe", signed, sent: false };
    persist(ctx, entry);
    await postWipe(ctx, entry);
  });
}

/**
 * S2 F3: whether the server NEVER took a stored seat publish, from the
 * entry alone: `answer` is `"refused"` (every PUT of these bytes was
 * refused without a write, see `StoredPublish.answer`) and the entry is one
 * the owner may abandon: refused for its reason header (`reasonRequired`)
 * or an owner-devices publish. FX-J2 NEW-4 (planner ruling): a recovery
 * publish only while `"unsent"` (no PUT of it went out: the write-ahead
 * records `"sent"` before every PUT); one whose PUTs were all answered 429
 * stays maybe-accepted, so a later recovery never signs fresh bytes for
 * that version. FXO (FXL audit M1): and a recovery publish refused for its
 * reason header (`refusedForItsReason`): no reason ever rides on one
 * (FX-R), so it can never land, and nothing else releases it. Anything
 * else, a pre-F3 entry without `answer` included, may be on the server and
 * is never dropped.
 */
function neverAccepted(e: StoredPublish): boolean {
  if (e.op !== "seats") return false;
  // Native holds a record of it, so only `discardRecovery` may drop it.
  if (e.flow !== undefined) return false;
  if (e.recovery === true && refusedForItsReason(e)) return true;
  if (e.recovery === true) return e.answer === "unsent";
  return (
    e.answer === "refused" &&
    (e.reasonRequired === true || e.ownerDevices === true)
  );
}

/**
 * FXO (FXL audit M1): every PUT of these bytes so far was refused without
 * a write (`"refused"`), at least one for its reason header. The server
 * decides 4.3 step 4d (`RemovalReasonRequired`) inside the write
 * transaction, before anything is written and after the step-4 return of
 * a byte-identical list it already holds, so it does not hold these bytes.
 */
function refusedForItsReason(e: StoredPublish): boolean {
  return e.answer === "refused" && e.reasonRequired === true;
}

/**
 * FXO (FXL audit M1): drop a stored recovery publish the server never
 * accepted and has already answered (`neverAccepted`, not `"unsent"`).
 * Re-sending it could only be refused again (no reason rides on a
 * recovery), and a re-send without an answer would leave it maybe-accepted
 * for good. `recoverOwnership` then signs afresh behind the dialog, as
 * after any other refused recovery PUT. Signs and sends nothing.
 */
function dropRefusedRecovery(ctx: Ctx): void {
  const e = readStored(ctx);
  if (e === null || e === "corrupt" || e.recovery !== true) return;
  if (e.answer === "unsent" || !neverAccepted(e)) return;
  clearStored(ctx);
  ctx.port.log("info", "[protected] refused recovery list dropped", {
    channelId: ctx.channelId,
  });
}

/**
 * The stored seat publish of a channel, or null (none, protect, corrupt).
 * FX-R: a recovery publish is not a pending seat change: only
 * `recoverOwnership` resumes it. FX-J2 NEW-4: except while no PUT of it
 * went out (`neverAccepted`: still `"unsent"`), or (FXO) every PUT of it
 * was refused without a write, one for its reason header: then F3 may
 * discard it, so a recovery entry no other owner flow may send never
 * blocks this device for good. Discarding signs nothing; a later recovery
 * is a new decision.
 */
function storedSeats(at: StoreAt): StoredPublish | null {
  const e = readStored(at);
  if (e === null || e === "corrupt" || e.op !== "seats") return null;
  return e.recovery === true && !neverAccepted(e) ? null : e;
}

/**
 * S2 F3: the stored (unresolved) seat-list publish of `channelId`, for U8's
 * "Discard this change"; null when there is none. A stored protect or an
 * unreadable entry is not a pending seat change (the next flow resolves or
 * drops it). `discardable`: `cancelPendingSeats` would discard it now.
 * Reads the D7c store only; no request, no native call.
 */
export function pendingSeats(
  port: ProtectedTextPort,
  channelId: string,
): PendingSeats | null {
  const key = publishStoreKey(port.selfUserId, channelId);
  // A stored recovery is offered for discard only, as the older one is.
  const flow = readFlow({ port, key });
  if (flow !== null) {
    return discardableFlow(flow)
      ? { kind: "seats", reasonRequired: false, discardable: !running.has(key) }
      : null;
  }
  const e = storedSeats({ port, key });
  if (e === null) return null;
  // FXO (FXL audit M1): no reason rides on a recovery publish (FX-R), so
  // none is asked for: one would release a user the recovery dialog never
  // named. Offered for discard only.
  if (e.recovery === true) {
    return {
      kind: "seats",
      reasonRequired: false,
      discardable: neverAccepted(e) && !running.has(key),
    };
  }
  return {
    kind: e.ownerDevices === true ? "owner_devices" : "seats",
    reasonRequired: e.reasonRequired === true,
    discardable: neverAccepted(e) && !running.has(key),
  };
}

/**
 * S2 F3: discard the stored seat publish of `channelId` ONLY if the server
 * never accepted it (`neverAccepted`: the stored entry plus its recorded
 * answers, see `StoredPublish.answer`). `busy`: an owner flow on the
 * channel is running (a PUT may be in flight); `maybe_accepted`: the bytes
 * stay and the next owner flow resumes them as before (same bytes, D7c).
 * Signs nothing, sends nothing; ids only in the log (D16).
 */
export function cancelPendingSeats(
  port: ProtectedTextPort,
  channelId: string,
): CancelPendingSeatsResult {
  const key = publishStoreKey(port.selfUserId, channelId);
  const at = { port, key };
  const e = storedSeats(at);
  if (e === null) return { discarded: false, why: "none" };
  if (running.has(key)) return { discarded: false, why: "busy" };
  if (!neverAccepted(e)) {
    port.log("info", "[protected] pending seat list kept (maybe accepted)", {
      channelId,
    });
    return { discarded: false, why: "maybe_accepted" };
  }
  clearStored(at);
  port.log("info", "[protected] pending seat list discarded", { channelId });
  return { discarded: true };
}

// ---------------------------------------------------------------------------
// Owner recovery
// ---------------------------------------------------------------------------

/** Between two reads of a single user, under the route's 20 per 10 s. */
export const RECOVERY_NAME_PACE_MS = 600;
/** Times one run starts over from the preview before it gives up. */
const RECOVERY_RESTARTS = 3;
/** Read-backs right after an accepted write before the manager takes over. */
const RECOVERY_READ_BACKS = 4;
/** Between two looks at a commit of this device a recovery waits for. */
export const OWN_COMMIT_WAIT_MS = 400;
/**
 * How long one run waits like that in all. Each look can take a refresh and
 * reads of its own, so it is time that counts, not looks; the look under way
 * then is finished.
 */
export const OWN_COMMIT_WAIT_MAX_MS = 10_000;
/** Such looks at most, also where the clock is set back meanwhile. */
const OWN_COMMIT_WAITS = 25;
/** Between two rounds of settling older groups' commits while it waits. */
export const OWN_COMMIT_SETTLE_MS = 2_000;
/**
 * How long a list that went out without an answer is waited for once it is
 * given up: the server retries one write for up to 10 s, so a read after
 * this shows it.
 */
export const RECOVERY_END_DELAY_MS = 30_000;

/** The server's words for "this device has no place in the open group". */
const NO_LEAF_REFUSAL = "seat list signer device holds no leaf";
/**
 * The server's words for a group id that is not the one of this channel and
 * generation under the stored list. The same bytes as in the backend's
 * `crates/delta/src/routes/mls/groups_create.rs` (`create`): change both
 * together, or a first group that is in the way stays there. Kept here only.
 */
export const WRONG_GROUP_ID_REFUSAL =
  "group id does not derive from the channel and generation";

/** The stored recovery of a channel, or null (none, or another change). */
function readFlow(at: StoreAt): StoredPublish | null {
  const e = readStored(at);
  return e !== null && e !== "corrupt" && e.flow === "recover" ? e : null;
}

/**
 * The server cannot hold it: no PUT went out, every PUT was refused without
 * a write, or a later answer refused it for good.
 */
function discardableFlow(e: StoredPublish): boolean {
  return e.ended === true || !maybeSent(e);
}

/** It went out and no answer says the server did not take it. */
function maybeSent(e: StoredPublish): boolean {
  return e.answer !== "unsent" && e.answer !== "refused";
}

/** This very session signed it. An unknown id is another session. */
function sameSession(port: ProtectedTextPort, e: StoredPublish): boolean {
  const id = port.recovery?.sessionId() ?? null;
  return id !== null && id !== "" && e.sessionId === id;
}

function sameList(
  l: { version: number; body: string; signature: string },
  s: SignedSeatList,
): boolean {
  return (
    l.version === s.version &&
    l.body === s.body &&
    l.signature === s.signature
  );
}

/**
 * `port` whose waits end with `signal`, so a run never outlives the manager:
 * its marker would otherwise keep every owner flow of the channel closed.
 */
function abortablePort(
  port: ProtectedTextPort,
  signal: AbortSignal,
): ProtectedTextPort {
  const race = <T>(start: () => Promise<T>) => untilAborted(signal, start);
  const recovery = port.recovery;
  const over: Partial<ProtectedTextPort> = {
    invoke: (cmd, args) => race(() => port.invoke(cmd, args)),
    api: (method, path, body, headers) =>
      race(() =>
        headers !== undefined
          ? port.api(method, path, body, headers)
          : body === undefined
            ? port.api(method, path)
            : port.api(method, path, body),
      ),
    sleep: (ms, s) => race(() => port.sleep(ms, s)),
    ownDeviceListing: (request) => race(() => port.ownDeviceListing(request)),
    pinCallIdentities: (userId, targets) =>
      race(() => port.pinCallIdentities(userId, targets)),
    ...(recovery === undefined
      ? {}
      : {
          recovery: {
            invoke: (cmd, args) => race(() => recovery.invoke(cmd, args)),
            cancel: () => recovery.cancel(),
            offered: () => recovery.offered(),
            ask: () => race(() => recovery.ask()),
            advertised: () => recovery.advertised(),
            sessionId: () => recovery.sessionId(),
            publishKeys: () => race(() => recovery.publishKeys()),
          },
        }),
  };
  return new Proxy(port, {
    get(target, prop) {
      if (Object.prototype.hasOwnProperty.call(over, prop)) {
        return Reflect.get(over, prop);
      }
      const v: unknown = Reflect.get(target, prop);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

function untilAborted<T>(
  signal: AbortSignal,
  start: () => Promise<T>,
): Promise<T> {
  if (signal.aborted) return Promise.reject(clientFailure("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(clientFailure("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    start()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Whether native holds a pending recovery; undefined when it did not say. */
async function recordPending(ctx: Ctx): Promise<boolean | undefined> {
  try {
    const n = await ctx.port.invoke("e2ee_text_state", {
      channelId: ctx.channelId,
    });
    return n.recovery_pending === true;
  } catch {
    return undefined;
  }
}

/**
 * One read-back of what is signed and not confirmed, and a second one where
 * something could be put right in between (`clearWay`).
 */
async function settleOnce(
  ctx: Ctx,
  body: unknown = undefined,
): Promise<RecoverySettled> {
  const s = await readBack(ctx, body);
  if (s.kind !== "refused") return s;
  const way = await clearWay(ctx, s.error);
  if (way === "unchanged") return s;
  if (way === "cleared") return readBack(ctx, undefined);
  // Native removes the group only once it follows the new list, and not
  // every build looks at it again once it is `left`: the list first, then
  // the group.
  const again = await readBack(ctx, undefined, way.refused);
  if (again.kind === "landed" || again.kind === "superseded") {
    await leaveRefused(ctx, way.refused);
  }
  return again;
}

/**
 * This device's list is on the server and native refuses it for the group it
 * holds. `cleared` once that has changed; `refused` names a first group the
 * server makes under no circumstances, still held.
 *
 * - `mls_group_not_found`: the open group is a newer one (native derived its
 *   id itself), so the held one is over. It is left here: a join of the newer
 *   group does not do that, the held one would stay `active` beside it.
 * - `malformed_text_payload` without an open group: the server never got the
 *   first group this device made (text groups are only ever replaced, never
 *   closed). It is sent now, by the owner's own run only. The server may
 *   answer that no group of that id can be made: the list has changed its
 *   format since, and the id follows from it.
 */
async function clearWay(
  ctx: Ctx,
  error: TextFlowFailure,
): Promise<"unchanged" | "cleared" | { refused: string }> {
  const tag = nativeTag(error);
  const orphan = tag === "malformed_text_payload" && ctx.byOwner === true;
  if (tag !== "mls_group_not_found" && !orphan) return "unchanged";
  let n: TextChannelState;
  try {
    n = await ctx.port.invoke("e2ee_text_state", { channelId: ctx.channelId });
  } catch {
    return "unchanged";
  }
  const groupId = n.group_id;
  if (n.state !== "active" || groupId === null) return "unchanged";
  if (!orphan) {
    try {
      await ctx.port.invoke("e2ee_text_mark_left", {
        groupId,
        reason: "not_found",
      });
      return "cleared";
    } catch {
      return "unchanged";
    }
  }
  if (!untouchedFirst(ctx, n) || (await readOpenGroup(ctx)) !== null) {
    return "unchanged";
  }
  return (await sendFirstGroup(ctx, groupId))
    ? "cleared"
    : { refused: groupId };
}

/** The held group is a first one with this device alone in it. */
function untouchedFirst(ctx: Ctx, n: TextChannelState): boolean {
  const [leaf] = n.members;
  return (
    n.state === "active" &&
    n.generation === 0 &&
    n.epoch === 0 &&
    n.members.length === 1 &&
    leaf.user_id === ctx.port.selfUserId &&
    leaf.device_id === ctx.port.selfDeviceId
  );
}

/**
 * Sends the channel's first group again. False only when the server says no
 * group of that id can be made; any other failure rejects.
 */
async function sendFirstGroup(ctx: Ctx, groupId: string): Promise<boolean> {
  const group: TextCreateGroupBody = {
    group_id: groupId,
    channel_id: ctx.channelId,
    device_id: ctx.port.selfDeviceId,
    supersedes: null,
    kind: "Text",
    generation: 0,
    protocol: TEXT_PROTOCOL,
  };
  const a = await request(ctx, "POST", "/mls/groups", group);
  if (
    a.kind === "response" &&
    a.response.status === 400 &&
    isRecord(a.response.body) &&
    a.response.body.type === "FailedValidation" &&
    a.response.body.error === WRONG_GROUP_ID_REFUSAL
  ) {
    return false;
  }
  // A conflict names an open group: the next read says what it is.
  if (
    a.kind !== "response" ||
    (!is2xx(a.response.status) && a.response.status !== 409)
  ) {
    throw transientFailure(a);
  }
  return true;
}

/**
 * The server makes no group of that id and has none for the channel. Native
 * removes the group for this reason if it is one nobody else was ever in,
 * and else moves it to `left`. False when native took neither: the group
 * stays as it is, which says nothing about it, and `freeFirstGroup` asks
 * again.
 *
 * A shell that does not know the reason has changed nothing when it says so
 * and is told `not_found` then. Never after any other answer, and never
 * first: not every build takes this reason for a group that is `left`.
 */
async function leaveRefused(ctx: Ctx, groupId: string): Promise<boolean> {
  // Two shells give one answer for an unknown reason and for a missing id.
  if (typeof groupId !== "string" || groupId === "") return false;
  const leave = (reason: TextLeftReason) =>
    ctx.port.invoke("e2ee_text_mark_left", { groupId, reason });
  try {
    try {
      await leave("id_refused");
    } catch (e) {
      if (!unknownLeftReason(e)) throw e;
      await leave("not_found");
    }
    return true;
  } catch (e) {
    ctx.port.log("warn", "[protected] refused group not left", {
      channelId: ctx.channelId,
      groupId,
      ...failureTag(e),
    });
    return false;
  }
}

/**
 * The answer of a shell whose `e2ee_text_mark_left` does not know the reason
 * it was given: Electron and Android name the arguments as a whole, Tauri
 * rejects with a text that names the one it could not read.
 */
export function unknownLeftReason(e: unknown): boolean {
  if (typeof e === "string") {
    return e.includes("invalid args `reason`") && e.includes("unknown variant");
  }
  const n = nativeErrorOf(e);
  return n?.type === "invalid_argument" && n.field === "args";
}

/**
 * `RecoveryFlows.freeFirstGroup`: a first group whose id followed from a
 * list without a salt, on a channel whose list has one now. Without a pending
 * recovery the app gets here when it stopped after `readBack` and before
 * `leaveRefused`, or when the shell of that day did not know the reason.
 *
 * The server is asked for that very id before native is told anything. The
 * question can't make a group: under the served list, which is this device's
 * own and the held one, the server derives another id.
 */
export async function freeFirstGroup(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
): Promise<"freed" | "kept" | "retry"> {
  if (recoveryRunning(port, channelId)) return "retry";
  return run(ops, port, channelId, async (ctx) => {
    const stateNow = () => port.invoke("e2ee_text_state", { channelId });
    try {
      const n = await stateNow();
      const held = n.seat_list;
      if (n.recovery_pending === true || n.group_id === null || held === null) {
        return "retry";
      }
      if (
        n.generation !== 0 ||
        !(n.state === "left" || untouchedFirst(ctx, n)) ||
        n.group_id !== (await textGroupId(channelId, 0))
      ) {
        return "kept";
      }
      const a = await request(ctx, "GET", `/channels/${channelId}/seats`);
      const snap =
        a.kind === "response" && is2xx(a.response.status)
          ? parseSeats(a.response.body)
          : null;
      if (snap === null) return "retry";
      const { list } = snap;
      if (list !== null && heldFormat(list) !== 2) return "kept";
      // A list or a group that is newer than what is held here: the next
      // refresh follows it, and none of it says the group is kept.
      if (
        list === null ||
        !isOwn(ctx, list) ||
        list.version !== held.version ||
        held.signer_user_id !== port.selfUserId ||
        held.signer_device_id !== port.selfDeviceId ||
        snap.asOfGroupId !== null ||
        (await readOpenGroup({ ...ctx, retryBudget: 0 })) !== null ||
        (await sendFirstGroup(ctx, n.group_id))
      ) {
        return "retry";
      }
      if (!(await leaveRefused(ctx, n.group_id))) return "retry";
      const after = await stateNow();
      if (after.group_id === null) return "freed";
      return after.state === "left" ? "kept" : "retry";
    } catch (e) {
      port.log("info", "[protected] first group not freed", {
        channelId,
        ...failureTag(e),
      });
      return "retry";
    }
  });
}

/**
 * The order is the point: the served list is verified (native adopts its own
 * list there, or drops its record) and only then is the stored entry
 * cleared. Anything short of a definite answer changes nothing.
 *
 * `refusedGroup`: the first group native holds and the server has just
 * refused to make. Native reads no list without a place to measure it from,
 * and the server names none, having no group: the held group's own beginning
 * stands in, for this device's own list only. Everything native checks about
 * the list itself is unchanged.
 */
async function readBack(
  ctx: Ctx,
  body: unknown,
  refusedGroup?: string,
): Promise<RecoverySettled> {
  const retry: RecoverySettled = { kind: "retry", why: "unanswered" };
  const e = readFlow(ctx);
  const pending = await recordPending(ctx);
  if (pending === undefined) return retry;
  if (e === null && !pending) return { kind: "none" };
  let raw = body;
  if (raw === undefined) {
    const a = await request(ctx, "GET", `/channels/${ctx.channelId}/seats`);
    if (a.kind !== "response" || !is2xx(a.response.status)) return retry;
    raw = a.response.body;
  }
  const snap = parseSeats(raw);
  if (snap === null || snap.list === null) return retry;
  const { list } = snap;
  const cleared = (kind: "landed" | "superseded" | "abandoned") => {
    clearStored(ctx);
    ctx.port.log("info", `[protected] recovery ${kind}`, {
      channelId: ctx.channelId,
    });
    return { kind } as const;
  };

  if (e !== null && sameList(list, e.signed)) {
    const alone = refusedGroup !== undefined && snap.asOfGroupId === null;
    try {
      await verifyList(
        ctx,
        list,
        alone ? 0 : snap.asOfEpoch,
        alone ? refusedGroup : snap.asOfGroupId,
        alone ? 0 : snap.asOfGeneration,
        "asked",
      );
      return cleared("landed");
    } catch (err) {
      const still = await recordPending(ctx);
      if (still === undefined) return retry;
      if (still) {
        if (nativeErrorOf(err)?.type === "seat_list_equivocation") {
          return { kind: "retry", why: "handovers_changed" };
        }
        return passing(err) ? retry : { kind: "refused", error: toFailure(err) };
      }
      // The record is gone and native does not take the list as its own any
      // more: from here it is a served list like any other.
      return passing(err) ? retry : cleared("superseded");
    }
  }

  if (e !== null && list.version >= e.signed.version) {
    // Native judges this list before it looks at any group: the one held may
    // be this device's own that never reached the server, with the very id
    // of the other device's group, and commits of that one must not get
    // near it.
    try {
      await verifyList(
        ctx,
        list,
        snap.asOfEpoch,
        snap.asOfGroupId,
        snap.asOfGeneration,
        pending ? "never" : "asked",
      );
      return cleared("superseded");
    } catch (err) {
      if (passing(err)) return retry;
      const still = await recordPending(ctx);
      if (still === undefined) return retry;
      // Another device's list won and native waits to be told: the owner
      // confirms that list afterwards, as any owner change.
      if (still) {
        const s = await abandon(ctx, snap, cleared);
        return s.kind === "abandoned" ? { kind: "superseded" } : s;
      }
      return cleared("superseded");
    }
  }

  // The served list is older than ours, or nothing was stored to compare.
  if (e !== null && !pending) return cleared("abandoned");
  if (e !== null && e.ended !== true && sameSession(ctx.port, e)) {
    return { kind: "waiting" };
  }
  if (e !== null && maybeSent(e)) {
    if (e.endedAt === undefined) {
      // Another session's, seen for the first time: its write may still be
      // on its way in. From here nobody sends it any more.
      persist(ctx, { ...e, ended: true, endedAt: ctx.port.now() });
      return { kind: "waiting" };
    }
    const now = ctx.port.now();
    // The clock was moved back: nobody knows how long ago that was, so the
    // wait starts over at the clock's new time and never lasts longer.
    if (now < e.endedAt) persist(ctx, { ...e, endedAt: now });
    if (now - e.endedAt < RECOVERY_END_DELAY_MS) return { kind: "waiting" };
  }
  return abandon(ctx, snap, cleared);
}

/**
 * The native answers that say nothing about the list and pass by themselves:
 * ask again later. Every other native answer is definite, one this file does
 * not know included, so no refusal is asked for again without end.
 */
export const RECOVERY_PASSING_TAGS: readonly NativeErrorTag[] = [
  "busy",
  "storage",
  "protector",
  "protector_locked",
  "mls_epoch_gap",
  "not_enabled",
];

/**
 * An answer that passes. Beside the tags above that is every failure that is
 * not native's (no network, a server error, a catch-up cut short), but not a
 * shell without the command: it has none tomorrow either.
 */
function passing(err: unknown): boolean {
  const n = nativeErrorOf(err);
  if (n === null) return !isUnavailable(err);
  return (RECOVERY_PASSING_TAGS as readonly unknown[]).includes(n.type);
}

/**
 * Asks native to drop its record over the list just read. Native compares
 * first: a list of its own that did land is adopted instead.
 */
async function abandon(
  ctx: Ctx,
  snap: SeatsSnapshot,
  cleared: (kind: "landed" | "abandoned") => RecoverySettled,
): Promise<RecoverySettled> {
  const { list } = snap;
  const port = ctx.port.recovery;
  if (list === null || port === undefined) {
    return { kind: "retry", why: "unanswered" };
  }
  const input: RecoverAbandonInput = {
    list: {
      body: list.body,
      signature: list.signature,
      signer_user_id: list.signer_user_id,
      signer_device_id: list.signer_device_id,
      ...withAuthority(list.authority),
    },
    handovers: list.handovers,
    server_owner_id: ctx.serverOwnerId,
    ...(snap.asOfEpoch !== null ? { as_of_epoch: snap.asOfEpoch } : {}),
    ...(snap.asOfGroupId !== null ? { as_of_group_id: snap.asOfGroupId } : {}),
    ...(snap.asOfGeneration !== null
      ? { as_of_generation: snap.asOfGeneration }
      : {}),
  };
  let caughtUp = false;
  let pinned = false;
  for (;;) {
    try {
      const r = await port.invoke("e2ee_text_seat_list_recover_abandon", {
        channelId: ctx.channelId,
        userId: ctx.port.selfUserId,
        input,
      });
      switch (r.outcome) {
        case "adopted":
          return cleared("landed");
        case "none":
        case "abandoned":
          return cleared("abandoned");
        case "handovers_changed":
          return { kind: "retry", why: "handovers_changed" };
        default:
          return { kind: "retry", why: "unanswered" };
      }
    } catch (e) {
      const err = nativeErrorOf(e);
      let last: unknown = e;
      try {
        // Only this device's own list gets this far with a gap: another one
        // is not measured against a group.
        if (
          err?.type === "mls_epoch_gap" &&
          !caughtUp &&
          snap.asOfEpoch !== null &&
          snap.asOfGroupId !== null
        ) {
          caughtUp = true;
          await ctx.ops.catchUp(
            ctx.channelId,
            snap.asOfEpoch,
            snap.asOfGroupId,
          );
          continue;
        }
        if (
          err?.type === "identity_pin_required" &&
          !pinned &&
          typeof err.user_id === "string" &&
          typeof err.device_id === "string"
        ) {
          pinned = true;
          await pinIdentity(ctx, err.user_id, err.device_id);
          continue;
        }
      } catch (failed) {
        // the record stays, and the next read-back asks again
        last = failed;
      }
      ctx.port.log("warn", "[protected] recovery not abandoned", {
        channelId: ctx.channelId,
        type: typeof err?.type === "string" ? err.type : "unknown",
      });
      return passing(last)
        ? { kind: "retry", why: "unanswered" }
        : { kind: "refused", error: toFailure(last) };
    }
  }
}

/** `RecoveryFlows.stored`. */
export function storedRecovery(
  port: ProtectedTextPort,
  channelId: string,
): ReturnType<RecoveryFlows["stored"]> {
  const key = publishStoreKey(port.selfUserId, channelId);
  const at = { port, key };
  const e = readFlow(at);
  if (e !== null) {
    return {
      kind: "recovery",
      sameSession: e.ended !== true && sameSession(port, e),
      discardable: discardableFlow(e) && !running.has(key),
    };
  }
  const none = { kind: "none", sameSession: false, discardable: false } as const;
  if (readHistoryEntry(at) !== null) return { ...none, kind: "other" };
  const other = readStored(at);
  if (other === null || other === "corrupt" || other.recovery === true) {
    return none;
  }
  return { ...none, kind: "other" };
}

/**
 * Any owner flow of the channel is running, a recovery or not: a read-back
 * and a discard of a recovery stand back from all of them.
 */
export function recoveryRunning(
  port: ProtectedTextPort,
  channelId: string,
): boolean {
  return running.has(publishStoreKey(port.selfUserId, channelId));
}

/** `RecoveryFlows.settle`: never beside a run, which settles by itself. */
export async function settleRecovery(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
  body?: unknown,
): Promise<RecoverySettled> {
  if (recoveryRunning(port, channelId)) return { kind: "running" };
  return run(ops, port, channelId, (ctx) => settleOnce(ctx, body));
}

/** `RecoveryFlows.discard`: the owner's "Discard" on a stored recovery. */
export async function discardRecovery(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
): Promise<CancelPendingSeatsResult> {
  if (recoveryRunning(port, channelId)) {
    return { discarded: false, why: "busy" };
  }
  return run<CancelPendingSeatsResult>(ops, port, channelId, async (ctx) => {
    const e = readFlow(ctx);
    if (e === null) return { discarded: false, why: "none" };
    if (!discardableFlow(e)) return { discarded: false, why: "maybe_accepted" };
    persist(ctx, { ...e, ended: true });
    const s = await settleOnce(ctx);
    return s.kind === "abandoned" || s.kind === "superseded"
      ? { discarded: true }
      : { discarded: false, why: "maybe_accepted" };
  });
}

/** What a step of a run asks for next: a result, or the preview again. */
type RecoveryStep =
  | RecoveryResult
  /**
   * `refused`: a list that was already signed was refused by the server.
   * `overtaken`: the channel changed after the owner had reviewed it, over
   * the list of version `reviewed`.
   * `refusal`: native's answer that said so, for when it says it again.
   */
  | {
      kind: "restart";
      refused?: true;
      overtaken?: true;
      reviewed?: number;
      refusal?: unknown;
    };

/**
 * `RecoveryFlows.run`: owner recovery on this device, or the resume of one
 * this session signed. See the file header; the manager refreshes the
 * channel after every call, whatever it answers.
 */
export async function recoverChannel(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
  plan: RecoverChannelPlan,
): Promise<RecoveryResult> {
  const alive = abortablePort(port, plan.signal);
  return run<RecoveryResult>(ops, alive, channelId, async (base) => {
    const ctx: Ctx = {
      ...base,
      signal: plan.signal,
      retryBudget: plan.retryBudget,
      byOwner: true,
    };
    const result = await recoverySteps(ctx, plan);
    return result.kind === "done" && (await firstGroupBlocked(ctx))
      ? { kind: "no_group" }
      : result;
  });
}

async function recoverySteps(
  ctx: Ctx,
  plan: RecoverChannelPlan,
): Promise<RecoveryResult> {
  if (ctx.port.recovery === undefined) {
    throw clientFailure("recovery_unavailable");
  }
  if (storedRecovery(ctx.port, ctx.channelId).kind === "other") {
    // Native cannot see a list this device signed and has not published,
    // so it could sign a second one at that version.
    throw clientFailure("publish_in_flight");
  }
  const older = await dropOlderRecovery(ctx);
  if (older !== null) return older;

  let restarted = false;
  let overtaken = false;
  let reviewed: number | null = null;
  const before = await settleOnce(ctx);
  switch (before.kind) {
    case "landed":
      return { kind: "done" };
    case "superseded":
      return { kind: "superseded" };
    case "refused":
      throw before.error;
    case "retry":
      return {
        kind: "pending",
        why:
          before.why === "handovers_changed" ? "handovers_changed" : "network",
      };
    case "waiting": {
      const step = await resumeRecovery(ctx, plan);
      if (step.kind !== "restart") return step;
      restarted = step.refused === true;
      overtaken = restarted;
      break;
    }
    default:
      break;
  }

  let outdated = false;
  for (let n = 0; n < RECOVERY_RESTARTS; n++) {
    const step = await signAndPublish(
      ctx,
      plan,
      restarted,
      overtaken,
      reviewed,
    );
    if (step.kind !== "restart") return step;
    if (step.refusal !== undefined) {
      if (outdated) throw step.refusal;
      outdated = true;
    }
    restarted ||= step.refused === true;
    overtaken ||= restarted || step.overtaken === true;
    reviewed = step.reviewed ?? reviewed;
  }
  return { kind: "changed" };
}

/**
 * This device manages the channel and can't make its first group: native
 * kept an earlier one as `left` (`leaveRefused`), and makes no first group
 * for a channel it holds one of. Only the device that signed the list may make it on the
 * server, and the ownership key moves only to a device in the open group, so
 * the way on is a recovery on another device once this one is removed.
 *
 * Only for this run's own answer. The list has landed whatever these reads
 * say, so one that fails is no failure of the run: the channel's view says
 * it as soon as both are known.
 */
async function firstGroupBlocked(ctx: Ctx): Promise<boolean> {
  try {
    const n = await ctx.port.invoke("e2ee_text_state", {
      channelId: ctx.channelId,
    });
    return n.state === "left" && (await readOpenGroup(ctx)) === null;
  } catch (e) {
    ctx.port.log("info", "[protected] open group not read after a recovery", {
      channelId: ctx.channelId,
      ...failureTag(e),
    });
    return false;
  }
}

/**
 * `RecoveryFlows.settleOther`: `resumeStored` from the owner's click. It
 * rejects only while the change is still stored: one that was dropped, or is
 * on the server and could not be followed here, no longer holds anything up,
 * and the channel's own state says the rest.
 */
export async function settleStoredChange(
  ops: GroupOps,
  port: ProtectedTextPort,
  channelId: string,
  retryBudget: number,
): Promise<void> {
  await run(ops, port, channelId, async (base) => {
    if (storedSeats(base) !== null) throw clientFailure("publish_in_flight");
    try {
      await resumeStored({ ...base, retryBudget }, null);
    } catch (e) {
      if (readStored(base) !== null) throw e;
      port.log("info", "[protected] stored change settled", {
        channelId,
        ...failureTag(e),
      });
    }
  });
}

/**
 * A recovery list an earlier version of the app stored: read back, never
 * sent. Landed: verified like any served list, and nothing is left to
 * recover here. Not landed: dropped. Null to go on.
 */
async function dropOlderRecovery(ctx: Ctx): Promise<RecoveryResult | null> {
  const e = readStored(ctx);
  if (e === null) return null;
  if (e === "corrupt") {
    clearStored(ctx);
    return null;
  }
  if (e.recovery !== true || e.flow !== undefined) return null;
  const snap = await readSeats(ctx);
  if (snap.list === null || !sameList(snap.list, e.signed)) {
    clearStored(ctx);
    ctx.port.log("info", "[protected] older recovery list dropped", {
      channelId: ctx.channelId,
    });
    return null;
  }
  try {
    await verifyList(
      ctx,
      snap.list,
      snap.asOfEpoch,
      snap.asOfGroupId,
      snap.asOfGeneration,
    );
  } catch (err) {
    if (passing(err)) return { kind: "pending", why: "read_back" };
    // This device's own key is then confirmed in the ordinary review.
  }
  clearStored(ctx);
  return { kind: "not_needed" };
}

/** The native error tag, or null. */
function nativeTag(e: unknown): string | null {
  const t = nativeErrorOf(e)?.type;
  return typeof t === "string" ? t : null;
}

/** This account's registered devices, never from a cache. */
async function freshOwnDevices(
  ctx: Ctx,
): Promise<{ devices: RecoverDevice[]; names: Map<string, string> }> {
  const own = await ctx.port.ownDeviceListing({ force: true }).catch(() => {
    if (ctx.signal.aborted) throw clientFailure("aborted");
    throw { source: "transport" } satisfies TextFlowFailure;
  });
  if ((own as { stale?: unknown }).stale === true) {
    // An old list would make a device that is still registered look gone.
    throw { source: "transport" } satisfies TextFlowFailure;
  }
  const devices: RecoverDevice[] = [];
  const names = new Map<string, string>();
  for (const row of own.listing) {
    if (
      !isRecord(row) ||
      typeof row.device_id !== "string" ||
      typeof row.ed25519_key !== "string"
    ) {
      throw clientFailure("device_listing_unreadable");
    }
    devices.push({ device_id: row.device_id, identity_key: row.ed25519_key });
    if (typeof row.session_name === "string" && row.session_name !== "") {
      names.set(row.device_id, row.session_name);
    }
  }
  return { devices, names };
}

interface OpenGroup {
  groupId: string;
  generation: number;
  lostDeviceId: string | null;
}

/** The channel's open group; null when the server says there is none. */
async function readOpenGroup(ctx: Ctx): Promise<OpenGroup | null> {
  for (let failures = 0; ; failures++) {
    const a = await request(
      ctx,
      "GET",
      `/mls/channels/${ctx.channelId}/text_group`,
    );
    if (a.kind === "response") {
      const { status, body } = a.response;
      // Only the server's own answer: a 404 from anything on the way to it
      // says nothing about the group.
      if (status === 404 && isRecord(body) && body.type === "NotFound") {
        return null;
      }
      if (is2xx(status)) {
        const generation = isRecord(body)
          ? nonNegativeInt(body.generation)
          : null;
        if (
          isRecord(body) &&
          typeof body.group_id === "string" &&
          generation !== null
        ) {
          const lost = body.signer_lost;
          return {
            groupId: body.group_id,
            generation,
            lostDeviceId:
              isRecord(lost) &&
              lost.user_id === ctx.port.selfUserId &&
              typeof lost.device_id === "string"
                ? lost.device_id
                : null,
          };
        }
      } else if (
        status >= 400 &&
        status < 500 &&
        status !== 404 &&
        status !== 429
      ) {
        throw serverFailure(a.response);
      }
    }
    if (overBudget(ctx, failures)) throw transientFailure(a);
    await pause(ctx, publishBackoffMs(failures));
  }
}

type PreviewAnswer =
  | { kind: "review"; review: RecoverReview }
  | { kind: "signed"; signed: SignedSeatList }
  | RecoveryStep;

/** Asks native what this device may do, over fresh reads. Shows nothing. */
async function preview(
  ctx: Ctx,
  recovery: ProtectedRecoveryPort,
  snap: SeatsSnapshot,
  group: OpenGroup | null,
  devices: RecoverDevice[],
): Promise<PreviewAnswer> {
  const { list } = snap;
  if (list === null) throw clientFailure("not_protected");
  let r: RecoverPreview;
  try {
    r = await recovery.invoke("e2ee_text_seat_list_recover_preview", {
      channelId: ctx.channelId,
      userId: ctx.port.selfUserId,
      input: {
        list: {
          body: list.body,
          signature: list.signature,
          signer_user_id: list.signer_user_id,
          signer_device_id: list.signer_device_id,
          ...withAuthority(list.authority),
        },
        handovers: list.handovers,
        lost:
          group === null || group.lostDeviceId === null
            ? {}
            : { lost_device_id: group.lostDeviceId },
        devices,
        // 0 is "no limit" on both sides; a wrong one is refused there.
        device_ceiling: nonNegativeInt(snap.body.entitlement_device_cap) ?? 0,
      },
    });
  } catch (e) {
    const err = nativeErrorOf(e);
    switch (err?.type) {
      case "recovery_not_needed":
        return { kind: "not_needed" };
      case "recovery_blocked_by_device":
        return {
          kind: "other_device",
          deviceIds: Array.isArray(err.device_ids)
            ? err.device_ids.filter((d): d is string => typeof d === "string")
            : [],
        };
      case "busy":
        return { kind: "busy" };
      default:
        throw e;
    }
  }
  switch (r.outcome) {
    case "ask_admit":
      return { kind: "asked_to_join" };
    case "adopt_first":
      await verifyList(
        ctx,
        list,
        snap.asOfEpoch,
        snap.asOfGroupId,
        snap.asOfGeneration,
      );
      return { kind: "restart" };
    case "pending": {
      const signed = parseSigned(r.signed);
      return signed === null
        ? { kind: "restart" }
        : { kind: "signed", signed };
    }
    case "review":
      return { kind: "review", review: r };
    default:
      throw clientFailure("unexpected_error");
  }
}

/**
 * The names of `userIds`: the server's member list once, then one read per
 * person missing from it (someone who left is expected to be). "Not found"
 * and "no access" are answers: that person has no name. A failure that says
 * nothing stops the flow instead of showing a real member as unknown.
 */
async function readPeople(
  ctx: Ctx,
  userIds: readonly string[],
): Promise<Map<string, { name: string; username: string | null }>> {
  const names = new Map<string, { name: string; username: string | null }>();
  const note = (v: unknown) => {
    if (!isRecord(v) || typeof v._id !== "string") return;
    if (typeof v.username !== "string" || !userIds.includes(v._id)) return;
    names.set(v._id, {
      name:
        typeof v.display_name === "string" && v.display_name !== ""
          ? v.display_name
          : v.username,
      username: accountUsername(v.username, v.discriminator),
    });
  };
  const read = async (path: string): Promise<unknown> => {
    for (let failures = 0; ; failures++) {
      const a = await request(ctx, "GET", path);
      let wait = publishBackoffMs(failures);
      if (a.kind === "response") {
        const { status, body } = a.response;
        if (is2xx(status)) return body;
        if (status === 403 || status === 404) return null;
        if (status === 429) wait = retryAfterMs(a.response) ?? wait;
        else if (status < 500) throw serverFailure(a.response);
      }
      if (overBudget(ctx, failures)) throw transientFailure(a);
      await pause(ctx, wait);
    }
  };
  const serverId = ctx.port.channelInfo(ctx.channelId)?.serverId ?? null;
  if (serverId !== null) {
    const members = await read(`/servers/${serverId}/members`);
    if (isRecord(members) && Array.isArray(members.users)) {
      members.users.forEach(note);
    }
  }
  let paced = false;
  for (const id of userIds) {
    if (names.has(id)) continue;
    if (paced) await pause(ctx, RECOVERY_NAME_PACE_MS);
    paced = true;
    note(await read(`/users/${id}`));
  }
  return names;
}

/**
 * A group of the channel holds a commit of this device with no answer yet:
 * native names those groups. A shell that names none may not know the field,
 * so the newest group is looked at too, while it is `active`: in a
 * `poisoned` one such a commit never ends and holds nothing up.
 */
async function ownCommitOpen(ctx: Ctx): Promise<boolean> {
  try {
    const n = await ctx.port.invoke("e2ee_text_state", {
      channelId: ctx.channelId,
    });
    if (n.staged_groups !== undefined) return n.staged_groups.length > 0;
    if (n.group_id === null || n.state !== "active") return false;
    const staged = await ctx.port.invoke("e2ee_text_pending_commit", {
      groupId: n.group_id,
    });
    return staged !== null;
  } catch {
    // Not known: native is asked again and says what it says
  }
  return false;
}

/**
 * Asks native to sign, once no commit of this device is on its way. Native
 * says `busy` to three things alike: such a commit, another open dialog, and
 * the pause after a declined one, on whichever channel that was. It keeps only the first where the app can
 * read it, and that one ends by itself, so it is waited for. The token stays
 * good. Native looks for such a commit before its first page and again after
 * the last one: said then, the owner sees the pages a second time.
 *
 * One in the newest group ends with the app's own work on that group. One in
 * an older group has no such work left, so it is settled from here.
 */
async function signWhenFree(
  ctx: Ctx,
  sign: () => Promise<RecoverSigned>,
): Promise<{ out: RecoverSigned } | { busy: RecoveryResult }> {
  const { port } = ctx;
  let waits = 0;
  let waitedMs = 0;
  let settledAt: number | null = null;
  for (let askAgain = true; ; ) {
    try {
      return { out: await sign() };
    } catch (e) {
      if (nativeTag(e) !== "busy") throw e;
    }
    let waited = false;
    // The time the owner takes over the pages is none of it.
    const from = port.now();
    while (await ownCommitOpen(ctx)) {
      const now = port.now();
      if (
        waits === OWN_COMMIT_WAITS ||
        waitedMs + now - from >= OWN_COMMIT_WAIT_MAX_MS
      ) {
        return { busy: { kind: "busy", settling: true } };
      }
      waits += 1;
      waited = true;
      if (settledAt === null || now - settledAt >= OWN_COMMIT_SETTLE_MS) {
        await ctx.ops.settleOlderStages(ctx.channelId);
        settledAt = port.now();
      }
      await pause(ctx, OWN_COMMIT_WAIT_MS);
    }
    waitedMs += port.now() - from;
    if (waited) continue;
    // It may have ended between native's answer and the look at it.
    if (!askAgain) return { busy: { kind: "busy" } };
    askAgain = false;
  }
}

/**
 * Preview, review, the native pages, then store and publish. `overtaken`:
 * the owner went through a review in this run and the channel changed since.
 * `reviewed`: the version of the list that review was over. The next one says
 * that the list changed only where it did: a token can be dropped without.
 */
async function signAndPublish(
  ctx: Ctx,
  plan: RecoverChannelPlan,
  restarted: boolean,
  overtaken: boolean,
  reviewed: number | null,
): Promise<RecoveryStep> {
  const { port } = ctx;
  const recovery = port.recovery;
  if (recovery === undefined || !(await recovery.ask())) {
    throw clientFailure("recovery_unavailable");
  }
  // Nothing is signed that no session could send.
  const sessionId = recovery.sessionId();
  if (sessionId === null || sessionId === "") {
    throw clientFailure("recovery_unavailable");
  }
  await ctx.ops.settleOlderStages(ctx.channelId);
  const own = await freshOwnDevices(ctx);
  const group = await readOpenGroup(ctx);
  const snap = await readSeats(ctx);
  const answer = await preview(ctx, recovery, snap, group, own.devices);
  if (answer.kind === "signed") {
    // A record nothing here signed: read back or abandoned, then again.
    const s = await settleOnce(ctx);
    if (s.kind === "refused") throw s.error;
    return { kind: "restart" };
  }
  if (
    (answer.kind === "not_needed" || answer.kind === "asked_to_join") &&
    overtaken &&
    snap.list !== null &&
    !isOwn(ctx, snap.list)
  ) {
    // Another device of this account got there first: that is what the owner
    // is told, not that there was nothing to do, nor that this device has no
    // place yet in the group of the other one, which lets it in by itself.
    return { kind: "other_device", deviceIds: [] };
  }
  if (answer.kind !== "review") return answer;
  const { review } = answer;
  // This shell's own pages say less than the owner has to know.
  if (
    review.served_device_cap === undefined ||
    (review.held_version !== undefined && review.held_device_cap === undefined)
  ) {
    recovery.cancel();
    throw clientFailure("client_outdated");
  }

  let kept: readonly string[] | null;
  // People this device knew on the list and the server's list no longer has.
  // They are named like the others, and nothing here can keep them.
  const missing = review.missing ?? [];
  const everyone = [...review.seats, ...missing];
  const names = await readPeople(ctx, everyone);
  // The server says nothing about someone who left; the app may still have
  // the name. Not the username: nothing says that it still is theirs.
  const gone = missing.filter((id) => !names.has(id));
  for (const { user_id, name } of port.displayNames(gone)) {
    if (name !== "") names.set(user_id, { name, username: null });
  }
  const named = (userId: string): RecoveryNamed => ({
    userId,
    name: names.get(userId)?.name ?? null,
    username: names.get(userId)?.username ?? null,
  });
  const device = (deviceId: string): RecoveryOwnDevice => ({
    deviceId,
    name: own.names.get(deviceId) ?? null,
  });
  try {
    const released = plan.released(
      review.seats,
      snap.body,
      review.base_version,
    );
    kept = await untilAborted(plan.signal, () =>
      plan.review({
        review,
        people: review.seats.map((userId) => ({
          ...named(userId),
          self: userId === port.selfUserId,
          added: review.added.includes(userId),
          released: userId !== port.selfUserId && released.includes(userId),
        })),
        missing: missing.map(named),
        devices: [
          ...new Set([
            review.this_device_id,
            review.signer_device_id,
            ...(review.held_signer_device_id === undefined
              ? []
              : [review.held_signer_device_id]),
          ]),
        ].map(device),
        restarted:
          restarted || (reviewed !== null && review.base_version !== reviewed),
      }),
    );
  } catch (e) {
    recovery.cancel();
    throw e;
  }
  if (kept === null) {
    recovery.cancel();
    return { kind: "cancelled" };
  }
  const keep = new Set(kept);
  if (
    !keep.has(port.selfUserId) ||
    [...keep].some((id) => !review.seats.includes(id))
  ) {
    recovery.cancel();
    throw clientFailure("invalid_argument");
  }

  // From here no commit is built for the channel, so the pages are answered
  // over the state they show.
  plan.signing(true);
  try {
    let out: RecoverSigned;
    try {
      const signed = await signWhenFree(ctx, () =>
        recovery.invoke("e2ee_text_seat_list_recover_commit", {
          userId: port.selfUserId,
          input: {
            token: review.token,
            seats: review.seats.filter((id) => keep.has(id)),
            display_names: everyone.flatMap((id) => {
              const p = names.get(id);
              if (p === undefined) return [];
              return [
                {
                  user_id: id,
                  name: p.name,
                  ...(p.username === null ? {} : { username: p.username }),
                },
              ];
            }),
            device_names: own.devices.flatMap((d) => {
              const name = own.names.get(d.device_id);
              return name === undefined
                ? []
                : [{ device_id: d.device_id, name }];
            }),
            ...(ctx.channelName ? { channel_name: ctx.channelName } : {}),
          },
        }),
      );
      if ("busy" in signed) return signed.busy;
      out = signed.out;
    } catch (e) {
      const err = nativeErrorOf(e);
      if (err?.type === "declined") return { kind: "cancelled" };
      // The store moved during the pages, or the token was dropped.
      if (
        err?.type === "seat_list_behind" ||
        (err?.type === "invalid_argument" && err.field === "token")
      ) {
        return {
          kind: "restart",
          overtaken: true,
          reviewed: review.base_version,
        };
      }
      // This device followed a newer list since the review, so the one that
      // was reviewed looks like an old one to native. The next preview is made
      // over a fresh read: a server that does serve an old list is refused
      // there, and the owner is told that.
      if (
        err?.type === "recovery_refused_rollback" ||
        err?.type === "recovery_refused_changed"
      ) {
        return {
          kind: "restart",
          overtaken: true,
          reviewed: review.base_version,
          refusal: e,
        };
      }
      throw e;
    }
    const signed = parseSigned(out?.signed);
    if (
      signed === null ||
      signed.version !== review.version ||
      !isOwn(ctx, signed)
    ) {
      throw clientFailure("publish_refused");
    }
    persist(ctx, {
      v: 1,
      op: "seats",
      signed,
      recovery: true,
      flow: "recover",
      reason: typeof out.reason === "string" ? out.reason : "",
      sessionId,
      answer: "unsent",
    });
  } finally {
    plan.signing(false);
  }
  return publishRecovery(ctx, plan);
}

/**
 * Sends a stored recovery of this session again, once native shows that it
 * still holds the very same list.
 */
async function resumeRecovery(
  ctx: Ctx,
  plan: RecoverChannelPlan,
): Promise<RecoveryStep> {
  const e = readFlow(ctx);
  const recovery = ctx.port.recovery;
  if (e === null || recovery === undefined) return { kind: "restart" };
  if (e.ended === true) return (await endRecovery(ctx)) ?? { kind: "changed" };
  const snap = await readSeats(ctx);
  const group = await readOpenGroup(ctx);
  const own = await freshOwnDevices(ctx);
  let answer: PreviewAnswer | null = null;
  try {
    answer = await preview(ctx, recovery, snap, group, own.devices);
  } catch (err) {
    // This shell stopped offering recovery: what it holds can still end.
    if (!isUnavailable(err)) throw err;
  }
  if (answer?.kind === "busy") return answer;
  if (
    answer?.kind === "signed" &&
    sameList(answer.signed, e.signed) &&
    isOwn(ctx, e.signed)
  ) {
    return publishRecovery(ctx, plan);
  }
  const ended = await endRecovery(ctx);
  return ended ?? { kind: "changed" };
}

function isUnavailable(e: unknown): boolean {
  return (
    isRecord(e) && e.source === "client" && e.reason === "recovery_unavailable"
  );
}

/**
 * The stored recovery is over: it is never sent again. One more read-back
 * decides whether it landed after all, and otherwise native drops its
 * record. A list that went out without an answer may still be on its way in:
 * it is dropped only on a second read, `RECOVERY_END_DELAY_MS` later. Null
 * once it is gone; a result when it is not.
 */
async function endRecovery(ctx: Ctx): Promise<RecoveryResult | null> {
  const e = readFlow(ctx);
  if (e !== null) {
    persist(ctx, {
      ...e,
      ended: true,
      ...(maybeSent(e) ? { endedAt: e.endedAt ?? ctx.port.now() } : {}),
    });
  }
  let s = await settleOnce(ctx);
  if (s.kind === "waiting") {
    await pause(ctx, RECOVERY_END_DELAY_MS);
    s = await settleOnce(ctx);
  }
  if (s.kind === "landed") return { kind: "done" };
  if (s.kind === "superseded") return { kind: "superseded" };
  if (s.kind === "refused") throw s.error;
  if (s.kind !== "retry" && s.kind !== "waiting") return null;
  return {
    kind: "pending",
    why:
      s.kind === "retry" && s.why === "handovers_changed"
        ? "handovers_changed"
        : "read_back",
  };
}

/** The server's answer in a failure, or null for any other failure. */
function serverAnswer(
  e: unknown,
): { status: number; type: string | null; body: Record<string, unknown> } | null {
  if (!isRecord(e) || e.source !== "server") return null;
  return {
    status: typeof e.status === "number" ? e.status : 0,
    type: typeof e.type === "string" ? e.type : null,
    body: isRecord(e.body) ? e.body : {},
  };
}

/** `InSlowmode` counts in seconds; null when it names no wait. */
function slowmodeMs(body: Record<string, unknown>): number | null {
  const s = body.retry_after;
  return typeof s === "number" && Number.isFinite(s) && s >= 0
    ? Math.ceil(s * 1000)
    : null;
}

/** The stored list may go out: this session still is the one that signed. */
function assertOwnSession(ctx: Ctx, e: StoredPublish): void {
  if (!sameSession(ctx.port, e) || e.ended === true) {
    throw clientFailure("publish_in_flight");
  }
}

/** The replacement group (when one is open), the list, then the read-back. */
async function publishRecovery(
  ctx: Ctx,
  plan: RecoverChannelPlan,
): Promise<RecoveryStep> {
  const stored = readFlow(ctx);
  if (stored === null) return { kind: "restart" };
  const replaced = await replaceGroup(ctx, plan, stored);
  if (replaced !== null) return replaced;
  let current = readFlow(ctx) ?? stored;
  const { signed } = current;
  for (let failures = 0; ; failures++) {
    assertOwnSession(ctx, current);
    const clean = current.answer === "unsent" || current.answer === "refused";
    current = writeAhead(ctx, current);
    const answer = await request(
      ctx,
      "PUT",
      `/channels/${ctx.channelId}/seats`,
      dataSeatList(signed),
      reasonHeader(current.reason ? current.reason : null),
    );
    const step = publishStep(answer, { op: "seats", failures });
    if (step.kind === "resolved_ok") break;
    if (step.kind === "resend") {
      if (clean && step.cause === "rate_limited") {
        current = { ...current, answer: "refused" };
        persist(ctx, current);
      }
      // No answer says nothing about the list: it stays for the resume.
      if (overBudget(ctx, failures)) return { kind: "pending", why: "network" };
      await pause(ctx, step.delayMs);
      continue;
    }
    if (clean) persist(ctx, { ...current, answer: "refused" });
    return refusedRecovery(
      ctx,
      plan,
      signed,
      answer.kind === "response"
        ? serverFailure(answer.response)
        : clientFailure("publish_refused"),
    );
  }
  for (let failures = 0; ; failures++) {
    const s = await settleOnce(ctx);
    switch (s.kind) {
      case "landed":
        return { kind: "done" };
      case "superseded":
        return { kind: "superseded" };
      case "abandoned":
      case "none":
        return { kind: "changed" };
      case "refused":
        throw s.error;
      default:
        break;
    }
    if (s.kind === "retry" && s.why === "handovers_changed") {
      return { kind: "pending", why: "handovers_changed" };
    }
    if (failures >= RECOVERY_READ_BACKS) {
      return { kind: "pending", why: "read_back" };
    }
    await pause(ctx, publishBackoffMs(failures));
  }
}

/**
 * Creates the replacement group when one is open and it is not this
 * device's own already. Null to go on to the write.
 */
async function replaceGroup(
  ctx: Ctx,
  plan: RecoverChannelPlan,
  e: StoredPublish,
): Promise<RecoveryStep | null> {
  const g = await readOpenGroup(ctx);
  if (g === null) return null;
  // Created before, and the open group has moved on: it is this device's, or
  // another device's, and then the write itself is refused.
  if (e.group !== undefined && e.group.supersedes !== g.groupId) return null;
  assertOwnSession(ctx, e);
  // Before a group is created for a list that then can't be sent
  storeBeforeSending(
    ctx,
    { ...e, group: { supersedes: g.groupId, generation: g.generation } },
    e,
  );
  try {
    await plan.createGroup(g.groupId, g.generation);
    return null;
  } catch (err) {
    const answer = serverAnswer(err);
    if (answer === null) {
      const tag = nativeTag(err);
      if (tag !== null && !passing(err)) throw err;
      if (isRecord(err) && err.source === "client") throw err;
      return { kind: "pending", why: "network" };
    }
    if (answer.type === "InSlowmode") {
      return {
        kind: "wait_until_tomorrow",
        retryAfterMs: slowmodeMs(answer.body),
      };
    }
    if (answer.status === 429 || answer.status >= 500) {
      return { kind: "pending", why: "network" };
    }
    return refusedRecovery(ctx, plan, e.signed, err);
  }
}

/**
 * A definite refusal of the group or of the list. The bytes are finished
 * with; what the owner is told depends on the reason.
 */
async function refusedRecovery(
  ctx: Ctx,
  plan: RecoverChannelPlan,
  signed: SignedSeatList,
  failure: unknown,
): Promise<RecoveryStep> {
  const { status, type, body } = serverAnswer(failure) ?? {
    status: 0,
    type: null,
    body: {} as Record<string, unknown>,
  };
  ctx.port.log("warn", "[protected] recovery refused", {
    channelId: ctx.channelId,
    type: type ?? "unknown",
  });
  if (type === "SeatListNamesRemovedUsers" && Array.isArray(body.users)) {
    plan.noteReleased(
      signed.version - 1,
      body.users.filter((u): u is string => typeof u === "string"),
    );
  }
  const ended = await endRecovery(ctx);
  // Overtaken: the answer below says why, or the change is signed again over
  // the list that won.
  if (ended !== null && ended.kind !== "superseded") return ended;
  if (
    type === "NotOwner" ||
    (type === "FailedValidation" && body.error === NO_LEAF_REFUSAL)
  ) {
    return { kind: "other_device", deviceIds: [] };
  }
  // The same change signed over what the server holds now can still land.
  if (
    type === "SeatListNamesRemovedUsers" ||
    type === "RemovalReasonRequired" ||
    (type === "FailedValidation" &&
      typeof body.error === "string" &&
      body.error.includes("stored version")) ||
    status === 409
  ) {
    return { kind: "restart", refused: true };
  }
  if (ended !== null) return ended;
  throw failure;
}

/** The recovery flow the bridge hands the manager. */
export const recoveryFlows: RecoveryFlows = {
  stored: storedRecovery,
  settle: settleRecovery,
  run: recoverChannel,
  discard: discardRecovery,
  settleOther: settleStoredChange,
  freeFirstGroup,
};

/**
 * S2 (R27): the owner devices to offer when the server reports
 * `revoked_owner_devices` (owner callers only): the served authority's
 * `owner_devices` without the revoked ones, plus this device (native
 * requires the signer in the set), sorted. null when there is nothing to
 * offer: no revoked device of that authority, no authority, an unreadable
 * `owner_devices` line, this device among the revoked, or more than 5
 * devices. A proposal only: the `_authority_sign` dialog names every device
 * kept and dropped, and native checks every entry. The UI shows the banner
 * and calls `authoritySign`.
 */
export function proposedOwnerDevices(
  seats: ProtectedSeatsResponse | null,
  selfDeviceId: string,
): string[] | null {
  const revoked = seats?.revoked_owner_devices;
  const authority = seats?.list?.authority;
  if (!Array.isArray(revoked) || revoked.length === 0 || !authority) {
    return null;
  }
  if (typeof authority.body !== "string") return null;
  const line = authority.body
    .split("\n")
    .find((l) => l.startsWith("owner_devices:"));
  if (line === undefined) return null;
  const entries = line.slice("owner_devices:".length).split(",");
  const listed: string[] = [];
  for (const e of entries) {
    const dot = e.indexOf(".");
    if (dot <= 0) return null;
    listed.push(e.slice(0, dot));
  }
  const gone = new Set(revoked.filter((d) => typeof d === "string"));
  // This device reported revoked cannot sign the fix: offer nothing.
  if (gone.has(selfDeviceId)) return null;
  const kept = listed.filter((d) => !gone.has(d));
  if (kept.length === listed.length) return null;
  const next = [...new Set([...kept, selfDeviceId])].sort();
  return next.length <= 5 ? next : null;
}

/**
 * S2-D42: the devices "Move ownership key" may offer as targets: this
 * user's OTHER devices from `ownDevices` (the own listing's device ids),
 * in their order, without repeats. Empty unless the served list was signed
 * by this device and carries no authority (`moveOwnerKey` refuses
 * otherwise). Native still checks each target (pinned, holding a leaf in
 * the active group). Ids are for comparisons only: the UI shows the
 * matching session names, never an id.
 */
export function ownerKeyMoveTargets(
  seats: ProtectedSeatsResponse | null,
  selfDeviceId: string | null,
  ownDevices: readonly string[],
): string[] {
  const list = seats?.list ?? null;
  if (selfDeviceId === null || selfDeviceId === "" || list === null) {
    return [];
  }
  if (list.signer_device_id !== selfDeviceId || list.authority) return [];
  const targets: string[] = [];
  for (const d of ownDevices) {
    if (typeof d !== "string" || d === "" || d === selfDeviceId) continue;
    if (!targets.includes(d)) targets.push(d);
  }
  return targets;
}

/** Test hook: forget in-memory state (never called by the app). */
export function _resetOwnerFlowsForTest(): void {
  memo.clear();
  running.clear();
}
