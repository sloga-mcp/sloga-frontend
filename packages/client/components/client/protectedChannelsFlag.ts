/**
 * Protected channels: the server's feature advert (W4 lane A6, plan D13).
 *
 * The node advertises the feature in the root config route, `GET /`:
 *
 *   { features: { protected_channels: {
 *       enabled: bool, default_device_cap: u32, formats_v2: bool,
 *       history_setting: bool, owner_recovery: bool, ios: bool,
 *       attachments: bool,
 *       attachment_max_size?: u64, attachments_per_message?: usize,
 *       servers?: bool, server_max_text_channels?: u32,
 *       server_sizes?: [{ seats: u32, devices: u32 }] } } }
 *
 * (backend `crates/delta/src/routes/root.rs` `ProtectedChannelsFeature`;
 * `enabled` is already the effective value, i.e. false unless E2EE is on as
 * well; `default_device_cap` 0 means unlimited; `formats_v2` (S2) is the
 * configured value, advertised even with growth off, and absent on an S1
 * server; `history_setting` (S4) is the configured value too, not tied to
 * `enabled` or `formats_v2` by the server, and absent before S4;
 * `owner_recovery` says the server accepts the owner recovery flow, and is
 * absent on a server that does not have it; `ios` is
 * not read here; `attachments` (S3) is effective too, i.e. false unless E2EE
 * is on, and its two limits are sent only while it is true.)
 *
 * A request that failed says nothing: the caller's last good answer is kept
 * (`last`). Re-read on a reconnect and when a protected channel opens, at
 * most once per `PROTECTED_FLAG_REREAD_MS` (`FlagRereadGate`).
 *
 * Fetched raw through `client.api.get("/")`. **Never read it from
 * `client.configuration`:** the controller pre-assigns a local stub there, so
 * the SDK never fetches `GET /` and the key would be absent for good (plan
 * F13).
 *
 * Parsing fails closed: an absent or malformed advert, or no answer ever, is
 * `{ enabled: false, defaultDeviceCap: null, formatsV2: false,
 * historySetting: false, ownerRecovery: false, attachments: false }` with the
 * default limits.
 * Unknown extra keys are tolerated (additive server changes). The flag gates
 * growth UI (protect, adding seats), KeyPackage pre-publish (D12), through
 * `historySetting` the S4 history writes and controls (R-W4-9) and, through
 * `attachments`, attaching files (S3); it never gates the shield, markers,
 * refusals, decrypt, or text sends to an existing Protected channel, so
 * "off" is always the safe answer here.
 *
 * Pure: no Solid / SDK runtime imports, loadable by `node --test`.
 */
import { E2EE_STREAMED_CEILING } from "../common/lib/e2eeSizes.ts";
import type { ProtectedChannelsFlag } from "./protectedTextTypes";

/** Largest value the server's `u32` can carry. */
const U32_MAX = 4_294_967_295;

/**
 * The part of the SDK client this module uses. The stoat.js `Client`
 * satisfies it (the spec pins that at compile time).
 */
export interface ProtectedFlagClient {
  readonly api: {
    get(path: "/"): Promise<unknown>;
  };
}

/**
 * Plaintext bytes of one channel file when the advert names no limit: 20 MiB,
 * the native channel scope's cap. Not the plaintext upload limit, which is
 * smaller.
 */
export const PROTECTED_ATTACHMENT_DEFAULT_MAX_SIZE = 20_971_520;

/**
 * No advert raises `attachmentMaxSize` past this: it is the whole-file
 * path's limit. A larger advert is kept apart, in
 * `attachmentStreamedMaxSize`, for the streamed channel path.
 */
export const PROTECTED_ATTACHMENT_SIZE_CEILING = 20_971_520;

/** Most files of one message: the envelope's and the server's own cap. */
export const PROTECTED_ATTACHMENTS_PER_MESSAGE_MAX = 5;

/** The flag is re-read at most this often. */
export const PROTECTED_FLAG_REREAD_MS = 30_000;

/** The bound on flag reads; a clock that went backwards reads as due. */
export class FlagRereadGate {
  readonly #everyMs: number;
  readonly #now: () => number;
  #at: number | null = null;

  constructor(
    everyMs: number = PROTECTED_FLAG_REREAD_MS,
    now: () => number = () => Date.now(),
  ) {
    this.#everyMs = everyMs;
    this.#now = now;
  }

  /** A read starts now, whoever started it. */
  note(): void {
    this.#at = this.#now();
  }

  /** Whether a read may start now; if so it counts as started. */
  take(): boolean {
    const now = this.#now();
    const at = this.#at;
    if (at !== null && now >= at && now - at < this.#everyMs) return false;
    this.#at = now;
    return true;
  }
}

/** The S3 part of the advert (design 7.1 "S3"). */
export interface ProtectedAttachmentsFlag {
  /** Only a literal true; never tied to `enabled`. */
  attachments: boolean;
  /** Plaintext bytes; always usable, 20 MiB when not advertised. */
  attachmentMaxSize: number;
  /** 1 to 5; 5 when not advertised. */
  attachmentsPerMessage: number;
  /**
   * The advertised size when it is above `PROTECTED_ATTACHMENT_SIZE_CEILING`,
   * at most the streamed ceiling; absent otherwise, so an advert of 20 MiB
   * or less parses exactly as before. It raises nothing by itself: only
   * `protectedSendCeiling` reads it, and only with the native probe.
   */
  attachmentStreamedMaxSize?: number;
}

/**
 * The Protected servers part. It gates offers only: starting a Protected
 * server, a new channel in one. What such a server is on this device, and
 * what is refused there, never depends on it.
 */
export interface ProtectedServersFlag {
  /**
   * Absent: off, or an advert with anything malformed in it. A server that
   * does not know Protected servers is parsed exactly as before.
   */
  servers?: {
    /** Most text channels a Protected server can have. */
    maxTextChannels: number;
    /** The sizes on offer. */
    sizes: readonly ProtectedServerSize[];
  };
}

export interface ProtectedServerSize {
  /** People who can read. */
  seats: number;
  /** Devices per person; 0 is no limit. */
  devices: number;
}

/** What the parser answers: the W4 flag plus the S3 and server fields. */
export type ProtectedChannelsAdvert = ProtectedChannelsFlag &
  ProtectedAttachmentsFlag &
  ProtectedServersFlag;

function isU32(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= U32_MAX;
}

/** One malformed field turns the whole group off, and nothing else. */
function serversFlag(raw: Record<string, unknown>): ProtectedServersFlag {
  const max = raw.server_max_text_channels;
  const sizes = raw.server_sizes;
  if (raw.servers !== true || !isU32(max) || max < 1 || !Array.isArray(sizes)) {
    return {};
  }
  const out: ProtectedServerSize[] = [];
  for (const s of sizes) {
    if (!isRecord(s) || !isU32(s.seats) || s.seats < 1 || !isU32(s.devices)) {
      return {};
    }
    out.push({ seats: s.seats, devices: s.devices });
  }
  return { servers: { maxTextChannels: max, sizes: out } };
}

/**
 * The size limit from an untrusted value. Malformed is the default; a limit
 * never turns anything on.
 */
function attachmentMaxSize(v: unknown): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0
    ? Math.min(v, PROTECTED_ATTACHMENT_SIZE_CEILING)
    : PROTECTED_ATTACHMENT_DEFAULT_MAX_SIZE;
}

/**
 * The advertised size above the one-shot ceiling, from an untrusted value:
 * a safe integer above 20 MiB, capped at the streamed ceiling. Anything else
 * is no key at all.
 */
function attachmentStreamedMaxSize(v: unknown): {
  attachmentStreamedMaxSize?: number;
} {
  return typeof v === "number" &&
    Number.isSafeInteger(v) &&
    v > PROTECTED_ATTACHMENT_SIZE_CEILING
    ? { attachmentStreamedMaxSize: Math.min(v, E2EE_STREAMED_CEILING) }
    : {};
}

/** The count limit from an untrusted value; out of 1 to 5 is 5. */
function attachmentsPerMessage(v: unknown): number {
  return typeof v === "number" &&
    Number.isInteger(v) &&
    v >= 1 &&
    v <= PROTECTED_ATTACHMENTS_PER_MESSAGE_MAX
    ? v
    : PROTECTED_ATTACHMENTS_PER_MESSAGE_MAX;
}

/**
 * The S3 fields of a flag object as it was stored (`protectedFlag()`), read
 * as strictly as the advert: a flag without them, or none at all, is off.
 */
export function protectedAttachmentsFlagOf(
  flag: object | null | undefined,
): ProtectedAttachmentsFlag {
  const f: Record<string, unknown> = isRecord(flag) ? flag : {};
  return {
    attachments: f.attachments === true,
    attachmentMaxSize: attachmentMaxSize(f.attachmentMaxSize),
    attachmentsPerMessage: attachmentsPerMessage(f.attachmentsPerMessage),
    ...attachmentStreamedMaxSize(f.attachmentStreamedMaxSize),
  };
}

/** A fresh "off" flag (never a shared object a caller could mutate). */
function flagOff(): ProtectedChannelsAdvert {
  return {
    enabled: false,
    defaultDeviceCap: null,
    formatsV2: false,
    historySetting: false,
    ownerRecovery: false,
    ...protectedAttachmentsFlagOf(null),
  };
}

/** Set once the unusable history advert was logged (one line per load). */
let historyWithoutV2Logged = false;

/** A non-null, non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse `features.protected_channels` from the root config.
 *
 * Well-formed means: a plain object whose `enabled` is a boolean and whose
 * `default_device_cap` is an integer in `0..=u32::MAX`. Anything else turns
 * the whole flag off; a valid `enabled: true` with a broken cap is still off.
 *
 * `formats_v2` is read on its own (OR-12): only the boolean `true` is true.
 * Absent (an S1 server) or malformed is `false`, and it never turns the
 * flag off or changes `enabled` / `defaultDeviceCap`. A malformed advert
 * stays fully off whatever `formats_v2` says.
 *
 * `history_setting` (S4) is read the same strict way and moves none of the
 * other three fields. `historySetting` is true only when the server says
 * `true` AND `enabled` AND `formatsV2` are both true: a history setting is
 * a v2 list field, so without v2 the client could not sign one, and with
 * growth off nothing is offered. The server advertises the three keys
 * independently, so `history_setting` without `formats_v2` can really
 * arrive; that case is logged once.
 *
 * `owner_recovery` is strict too and is not combined with `enabled`: an
 * owner recovers a channel that exists, and that stays possible with growth
 * off. Absent or malformed is off; a malformed advert is off whatever it
 * says.
 *
 * `attachments` (S3) is strict too and is NOT combined with `enabled`: a
 * channel that is already protected keeps its files with growth off (design
 * 7.1). A malformed advert is off whatever it says. The two limits fall back
 * to their defaults and never move `attachments`.
 * @param raw The `features.protected_channels` value, as received
 * @returns The flag; all off when malformed
 */
export function parseProtectedChannelsFeature(
  raw: unknown,
): ProtectedChannelsAdvert {
  if (!isRecord(raw)) return flagOff();

  const enabled = raw.enabled;
  if (typeof enabled !== "boolean") return flagOff();

  const cap = raw.default_device_cap;
  if (
    typeof cap !== "number" ||
    !Number.isInteger(cap) ||
    cap < 0 ||
    cap > U32_MAX
  ) {
    return flagOff();
  }

  // Strict: "true", 1 or an object is not `true`; never a reason to go off.
  const formatsV2 = raw.formats_v2 === true;

  // Strict again; malformed or absent is false and nothing else moves.
  const advertised = raw.history_setting === true;
  const historySetting = advertised && enabled && formatsV2;
  if (advertised && !formatsV2 && !historyWithoutV2Logged) {
    historyWithoutV2Logged = true;
    console.warn(
      "[protected] the server advertises history_setting without formats_v2: the history setting stays off",
    );
  }

  return {
    enabled,
    defaultDeviceCap: cap,
    formatsV2,
    historySetting,
    ownerRecovery: raw.owner_recovery === true,
    attachments: raw.attachments === true,
    attachmentMaxSize: attachmentMaxSize(raw.attachment_max_size),
    attachmentsPerMessage: attachmentsPerMessage(raw.attachments_per_message),
    ...attachmentStreamedMaxSize(raw.attachment_max_size),
    ...serversFlag(raw),
  };
}

/**
 * Fetch `GET /` and parse the protected channels advert. Never rejects. An
 * answer that is not an object or has no key is the "off" flag; a failed
 * request is the last good answer, unchanged, or "off" without one.
 * @param client Anything with the SDK's `api.get("/")`
 * @param last The last good answer, asked when the request has failed (a
 * newer answer may have landed meanwhile)
 * @returns The parsed flag
 */
export async function fetchProtectedChannelsFlag<
  L extends ProtectedChannelsFlag = never,
>(
  client: ProtectedFlagClient,
  last?: () => L | undefined,
): Promise<ProtectedChannelsAdvert | L> {
  let body: unknown;
  try {
    body = await client.api.get("/");
  } catch {
    return last?.() ?? flagOff();
  }

  if (!isRecord(body)) return flagOff();
  const features = body.features;
  if (!isRecord(features)) return flagOff();
  return parseProtectedChannelsFeature(features.protected_channels);
}
