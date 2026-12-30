// What a received channel file shows and may do (S3 lane F1i, design 7.7.14,
// 9.2), decided from the decrypted view and F1d's file state store.
// Pure, so `protectedAttachmentView.test.ts` can run it under Node;
// `ProtectedAttachment.tsx` only renders the answer.
//
// A file is fetched only while the bridge says the channel may fetch; on its
// own only while it is on screen and the view says `pending`, and only until
// it got one answer in this session (`ProtectedFileAttempts`, which outlives
// the row: a fetch the server answers with a 404 costs the file one of its
// few fetches of the day). Nothing here reads a server field of the row.
import {
  type ProtectedFileState,
  protectedFileState,
} from "../../../../client/protectedAttachmentPolicy.ts";
import {
  type ProtectedNoticeKind,
  type ShieldExplanation,
  protectedNoticeForError,
} from "../../../../client/protectedShield.ts";
import type {
  FileMeta,
  ProtectedMessageView,
} from "../../../../client/protectedTextTypes.ts";
import { audioEmbedFilename } from "../../../../ui/components/features/messaging/elements/audioEmbed.ts";

type ProtectedOkView = Extract<ProtectedMessageView, { status: "ok" }>;

/** Files one message shows (core `MAX_FILES_PER_PROTECTED_MESSAGE`). */
export const MAX_PROTECTED_FILE_ROWS = 5;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// ---- The message's files ----------------------------------------------------

/** The view's files: a usable `idx` each, no `idx` twice, at most five. */
export function protectedFileRows(files: unknown): FileMeta[] {
  if (!Array.isArray(files)) return [];
  const out: FileMeta[] = [];
  const seen = new Set<number>();
  for (const f of files as unknown[]) {
    if (!isRecord(f)) continue;
    const { idx, name, mime, size, state } = f;
    if (typeof idx !== "number" || !Number.isSafeInteger(idx) || idx < 0) {
      continue;
    }
    if (
      typeof name !== "string" ||
      typeof mime !== "string" ||
      typeof size !== "number" ||
      typeof state !== "string" ||
      seen.has(idx)
    ) {
      continue;
    }
    seen.add(idx);
    out.push(f as unknown as FileMeta);
    if (out.length === MAX_PROTECTED_FILE_ROWS) break;
  }
  return out;
}

/**
 * Whether a message shows its files or the one-line note. The note is for a
 * shell without the file plane and for a view whose files are all
 * `unsupported` (an S2 shell reports every file so). `available`: the
 * capability answer, null until it is known. The note has its own gate, so
 * `note` on a message without files renders nothing.
 */
export function protectedFilesMode(
  view: Pick<ProtectedOkView, "files">,
  available: boolean | null,
): "files" | "note" {
  if (available === false) return "note";
  return protectedFileRows(view.files).some(
    (f) => protectedFileState(f) !== "unsupported",
  )
    ? "files"
    : "note";
}

/**
 * The file name as text: controls and bidi characters dropped, the same set
 * as an audio link's name. The sender chose it. The caller isolates it.
 */
export function protectedFileName(name: string): string {
  return (
    audioEmbedFilename({ filename: name, url: "" } as never) || "attachment"
  );
}

/**
 * How a `ready` file previews: exactly the types native serves as themselves
 * (core `safe_render_mime`). SVG, PDF and the rest are a file row.
 */
export function protectedPreviewKind(
  mime: string,
): "image" | "video" | "audio" | null {
  if (mime === "image/svg+xml") return null;
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return null;
}

// ---- The channel ------------------------------------------------------------

/**
 * The bridge's own answer (shield `protected` or `grace`); a tracked read.
 * Anything but a literal true, a bridge without the method included, is no.
 */
export function protectedFetchAllowed(
  bridge: unknown,
  channelId: string,
): boolean {
  const b = bridge as
    | { protectedFetchAllowed?: (channelId: string) => unknown }
    | null
    | undefined;
  return (
    typeof b?.protectedFetchAllowed === "function" &&
    b.protectedFetchAllowed(channelId) === true
  );
}

/** Why no file of the channel may be downloaded now. */
export type FileHold =
  | "not_ready"
  | "downloads_frozen"
  | "deleted"
  | "deleting";

/**
 * Why files are not downloaded in a channel now, or null. A stopped tank has
 * its own lines (design 7.7.8); every other state is one calm line, whatever
 * it is: the channel's own banner says what is wrong. In a Protected server
 * (only there the shield has a cause) the state comes before the files go.
 */
export function fileHold(i: {
  allowed: boolean;
  shield: Pick<ShieldExplanation, "state" | "notice" | "cause"> | null;
}): FileHold | null {
  if (i.shield?.state === "frozen") {
    if (i.shield.cause === "server_terminated") return "deleting";
    if (i.shield.notice !== "tank_deleted") return "downloads_frozen";
    return i.shield.cause === undefined ? "deleted" : "deleting";
  }
  return i.allowed === true ? null : "not_ready";
}

// ---- One file ---------------------------------------------------------------

/** What is being done with the file. */
export type FileWork =
  | { kind: "idle" }
  | { kind: "busy" }
  /** The bridge said "not ready"; nothing was asked and nothing counted. */
  | { kind: "waiting" }
  /** The last fetch was refused; the file is still `pending`. */
  | {
      kind: "refused";
      notice: ProtectedNoticeKind;
      max: number | null;
      /** Whether pressing again can help. */
      retry: boolean;
      /** A 429's end (ms since epoch); never retried before it. */
      retryAt: number | null;
    };

export type FileRefusal = Extract<FileWork, { kind: "refused" }>;

const IDLE: FileWork = { kind: "idle" };
const BUSY: FileWork = { kind: "busy" };

function refused(
  notice: ProtectedNoticeKind,
  retry: boolean,
  max: number | null = null,
  retryAt: number | null = null,
): FileWork {
  return { kind: "refused", notice, max, retry, retryAt };
}

/**
 * A fetch that resolved: whether the answer is this file's (then it goes to
 * the file state store), and what the component shows. Native's `pending`
 * means the server did not have it.
 */
export function afterFetch(
  meta: FileMeta,
  answer: unknown,
): { file: FileMeta | null; work: FileWork } {
  const a = isRecord(answer) ? answer : {};
  if (a.idx !== meta.idx || typeof a.state !== "string") {
    return { file: null, work: refused("file_load_failed", true) };
  }
  return {
    file: answer as FileMeta,
    // Still pending: the server has no such file (404, 410 or another body).
    work: a.state === "pending" ? refused("file_unavailable", true) : IDLE,
  };
}

/** Failures another press cannot help with. */
const FINAL_CODES: readonly unknown[] = [
  // native's per-day answer
  "refetch_limit",
  "not_available",
  "feature_disabled",
  "missing_permission",
  "not_authenticated",
  "refused",
];

const failureOf = (error: unknown): Record<string, unknown> =>
  isRecord(error) && isRecord(error.failure) ? error.failure : {};

/** A fetch that rejected. */
export function afterFetchError(error: unknown, now: number): FileWork {
  const { code, retryAfterMs } = failureOf(error);
  if (code === "aborted") return IDLE;
  if (code === "not_ready") return { kind: "waiting" };
  const ui = protectedNoticeForError(error, { op: "download" });
  if (ui.kind !== "notice") return refused("file_load_failed", true);
  const wait = code === "rate_limited" ? retryAfterMs : 0;
  const waits = typeof wait === "number" && Number.isFinite(wait) && wait > 0;
  return refused(
    ui.notice,
    !FINAL_CODES.includes(code),
    ui.max,
    waits ? now + wait : null,
  );
}

/** The server's own answer to a fetch: it has no such file. */
const serverLacks = (work: FileWork): boolean =>
  work.kind === "refused" && work.notice === "file_unavailable";

/** Whether the row moved under the call, so its state is worth a re-check. */
export function recheckAfter(error: unknown): boolean {
  const { code } = failureOf(error);
  return code === "wrong_state" || code === "digest_mismatch";
}

/**
 * Types that preview by their first half but that Android's WebView has no
 * decoder for. Not the ones it plays by sniffing (`video/quicktime`).
 */
const MOBILE_UNDECODABLE: ReadonlySet<string> = new Set([
  "image/heic",
  "image/heic-sequence",
  "image/heif",
  "image/heif-sequence",
  "image/tiff",
  "image/vnd.adobe.photoshop",
  "image/x-adobe-dng",
  "video/x-msvideo",
  "video/x-ms-wmv",
  "video/x-flv",
  "audio/midi",
  "audio/x-ms-wma",
  "audio/aiff",
  "audio/x-aiff",
]);

/** Whether this shell can do anything with a file of this type. */
export function fileUsable(mime: string, mobileShell: boolean): boolean {
  if (mobileShell === false) return true;
  return (
    protectedPreviewKind(mime) !== null &&
    !MOBILE_UNDECODABLE.has(mime.split(";")[0].trim().toLowerCase())
  );
}

/** The UTC day of `now`, as native counts them. */
export const utcDay = (now: number): number => Math.floor(now / 86_400_000);

/** The day a file could not be had on is over (a clock set back is not). */
export function laterDay(
  attempt: Pick<FileAttempt, "day">,
  now: number,
): boolean {
  return attempt.day !== null && utcDay(now) > attempt.day;
}

/**
 * The state a file shows, from its current verdict (F1d's store, else the
 * view's) and what this session knows of it. A file this shell could neither
 * show nor save (Android has no save yet) is `type_unsupported`. One that hit
 * the day's limit is `limited` for that day and `pending` after it; nothing
 * else turns a verdict back, and only a press fetches it then.
 */
export function shownState(i: {
  file: FileMeta;
  attempt: FileAttempt;
  mobileShell: boolean;
  hold: FileHold | null;
  now: number;
  /** Above the chunked floor: never previewed, so its type is not read. */
  chunked: boolean;
}): ProtectedFileState {
  const { attempt, hold } = i;
  const state = protectedFileState(i.file);
  if (
    (state === "pending" || state === "ready") &&
    i.chunked !== true &&
    !fileUsable(i.file.mime, i.mobileShell)
  ) {
    return "type_unsupported";
  }
  if (state !== "pending" && state !== "unavailable") return state;
  if (attempt.work.kind === "busy") return "downloading";
  if (hold === "deleted") return hold;
  // The server has already said that it lacks this very file
  if (hold === "deleting") return serverLacks(attempt.work) ? "deleted" : hold;
  if (attempt.limited && !laterDay(attempt, i.now)) return "limited";
  if (state === "unavailable" && !attempt.limited) return state;
  if (hold !== null) return hold;
  return attempt.work.kind === "waiting" ? "not_ready" : "pending";
}

/** The refusal a file shows, or null. */
export function shownRefusal(
  state: ProtectedFileState,
  work: FileWork,
): FileRefusal | null {
  return (state === "pending" || state === "unavailable") &&
    work.kind === "refused"
    ? work
    : null;
}

/** Fetches a file may start on its own in one session. */
export const AUTO_FETCHES_MAX = 2;

/**
 * Whether to fetch without being asked: `pending`, on screen, the shell has
 * the file plane, the channel may fetch, and no answer for the file yet in
 * this session. Never off screen, and never a file above the chunked floor:
 * a channel's large files are downloaded only when asked.
 */
export function autoFetchWanted(i: {
  state: ProtectedFileState;
  available: boolean | null;
  allowed: boolean;
  visible: boolean;
  attempt: FileAttempt;
  /** `isChunkedSize` of the file's size. */
  chunked: boolean;
}): boolean {
  return (
    i.chunked === false &&
    i.state === "pending" &&
    i.available === true &&
    i.allowed === true &&
    i.visible === true &&
    i.attempt.answered === false &&
    i.attempt.autos < AUTO_FETCHES_MAX
  );
}

/**
 * How a file above the chunked floor shows; null for any other file. Such a
 * file is never fetched whole, previewed or exported here: it is the chunked
 * card (`card`), the card's note that it came before this build could take
 * it (`arrived_too_early`, a `too_large` verdict up to the streamed
 * ceiling), or the plain row with its state line and no button (`row`). The
 * card's buttons only with the file plane, for a file that is on the device
 * or that may be fetched now. A card whose download or save waits or runs
 * stays a card whatever else changes, so its Cancel stays reachable. Size
 * decides, never the type.
 */
export type ChunkedShow = "card" | "arrived_too_early" | "row";

export function chunkedShow(i: {
  /** `isChunkedSize` of the file's size. */
  chunked: boolean;
  /** The size is above the streamed ceiling. */
  overCeiling: boolean;
  file: FileMeta;
  available: boolean | null;
  hold: FileHold | null;
  /**
   * The card's download or save is queued, running or saving
   * (`chunkedActive`). Only `true` counts.
   */
  active?: boolean;
}): ChunkedShow | null {
  if (i.chunked === false) return null;
  if (i.overCeiling !== false) return "row";
  const state = protectedFileState(i.file);
  if (state === "too_large") return "arrived_too_early";
  if (i.active === true) return "card";
  if (i.available !== true) return "row";
  if (state === "ready") return "card";
  return state === "pending" && i.hold === null ? "card" : "row";
}

/** Whether a chunked card's view has a download or save waiting or running. */
export function chunkedActive(status: string | undefined): boolean {
  return (
    status === "queued" ||
    status === "running" ||
    status === "save_queued" ||
    status === "saving"
  );
}

/**
 * Whether the download button shows; `downloading` has none. An `unavailable`
 * file offers it on a later UTC day than it was seen on: native may have
 * reopened it, and asks nothing of the server if it has not.
 */
export function fetchOffered(i: {
  state: ProtectedFileState;
  available: boolean | null;
  allowed: boolean;
  refusal: FileRefusal | null;
  attempt: FileAttempt;
  now: number;
}): boolean {
  if (i.available !== true || i.allowed !== true) return false;
  switch (i.state) {
    case "pending":
      return i.refusal === null || i.refusal.retry === true;
    case "not_ready":
      return i.attempt.work.kind === "waiting";
    case "unavailable":
      return laterDay(i.attempt, i.now);
    default:
      return false;
  }
}

/** Whether the button reads "try again": refused before, or a day is over. */
export function fetchIsRetry(
  refusal: FileRefusal | null,
  attempt: FileAttempt,
): boolean {
  return refusal !== null || attempt.day !== null;
}

// ---- A session's attempts ---------------------------------------------------

/** What this session did about one file. */
export interface FileAttempt {
  readonly work: FileWork;
  /** Fetches it started on its own. */
  readonly autos: number;
  /**
   * A fetch came back without the file, and not "aborted" or "not ready". A
   * file that arrived may be fetched again once native evicted it.
   */
  readonly answered: boolean;
  /** Native said the day's limit is reached. */
  readonly limited: boolean;
  /** The UTC day it was last known not to be had on. */
  readonly day: number | null;
}

const FRESH: FileAttempt = {
  work: IDLE,
  autos: 0,
  answered: false,
  limited: false,
  day: null,
};

/** Files remembered; the oldest is forgotten first. */
const ATTEMPTS_MAX = 5_000;

/**
 * What a session did about each file, kept apart from the rows that show
 * them: a row that leaves and comes back, or a second window, never starts
 * over. Holds ids and codes only.
 */
export class ProtectedFileAttempts {
  readonly #files = new Map<string, FileAttempt>();
  readonly #listeners = new Map<string, Set<() => void>>();

  get(key: string): FileAttempt {
    return this.#files.get(key) ?? FRESH;
  }

  /** A fetch begins; `asked`: the user pressed for it. */
  started(key: string, asked: boolean): void {
    const { autos } = this.get(key);
    this.#set(key, { work: BUSY, autos: asked ? autos : autos + 1 });
  }

  /** It resolved (`afterFetch`). Only the day's limit fails a file so. */
  resolved(
    key: string,
    after: ReturnType<typeof afterFetch>,
    now: number,
  ): void {
    const limited =
      after.file !== null && protectedFileState(after.file) === "unavailable";
    this.#set(key, {
      work: after.work,
      answered: after.file?.state !== "ready",
      limited,
      day: limited ? utcDay(now) : null,
    });
  }

  /**
   * It rejected. `unavailable`: the file's verdict when it was asked for.
   * Native refusing such a file (`wrong_state`) did not reopen it today.
   */
  rejected(
    key: string,
    error: unknown,
    asked: boolean,
    unavailable: boolean,
    now: number,
  ): void {
    const work = afterFetchError(error, now);
    const { code } = failureOf(error);
    if (code === "aborted") {
      this.#set(key, { work });
    } else if (code === "not_ready") {
      // nothing was asked, so nothing is used up
      const autos = this.get(key).autos - (asked ? 0 : 1);
      this.#set(key, { work, autos: Math.max(0, autos) });
    } else if (code === "refetch_limit") {
      const day = utcDay(now);
      this.#set(key, { work: IDLE, answered: true, limited: true, day });
    } else if (code === "wrong_state" && unavailable) {
      this.#set(key, { work: IDLE, answered: true, day: utcDay(now) });
    } else {
      this.#set(key, { work, answered: true });
    }
  }

  /** The channel may fetch (again): a file that waited for it may go. */
  ready(key: string): void {
    if (this.get(key).work.kind === "waiting") this.#set(key, { work: IDLE });
  }

  /** A row shows the file `unavailable`; only the first day is kept. */
  sawUnavailable(key: string, now: number): void {
    if (this.get(key).day === null) this.#set(key, { day: utcDay(now) });
  }

  /** `fn` after each change of the file; returns the unsubscribe. */
  subscribe(key: string, fn: () => void): () => void {
    const set = this.#listeners.get(key) ?? new Set();
    this.#listeners.set(key, set);
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0 && this.#listeners.get(key) === set) {
        this.#listeners.delete(key);
      }
    };
  }

  #set(key: string, change: Partial<FileAttempt>): void {
    const next = { ...this.get(key), ...change };
    this.#files.delete(key);
    this.#files.set(key, next);
    if (this.#files.size > ATTEMPTS_MAX) {
      const oldest = this.#files.keys().next().value;
      if (oldest !== undefined) this.#files.delete(oldest);
    }
    for (const fn of [...(this.#listeners.get(key) ?? [])]) fn();
  }
}

export const fileAttemptKey = (
  channelId: string,
  messageId: string,
  idx: number,
): string => `${channelId}/${messageId}/${idx}`;

const bySession = new WeakMap<object, ProtectedFileAttempts>();
const noSession = {};

/** The attempts of the bridge's session; another account has its own. */
export function fileAttemptsOf(
  bridge: object | null | undefined,
): ProtectedFileAttempts {
  const session = bridge ?? noSession;
  let attempts = bySession.get(session);
  if (!attempts) {
    attempts = new ProtectedFileAttempts();
    bySession.set(session, attempts);
  }
  return attempts;
}

// ---- Waits ------------------------------------------------------------------

/** How long until the button may be pressed; 0 is now. */
export function fetchHeldMs(refusal: FileRefusal | null, now: number): number {
  if (refusal === null || refusal.retryAt === null) return 0;
  return Math.max(0, refusal.retryAt - now);
}

/** `setTimeout`'s own ceiling. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * When a row's time-dependent parts change next, in ms, or null: each second
 * of a short 429 wait, each minute of a long one, and the next UTC midnight
 * for a file that could not be had today.
 */
export function nextWakeMs(i: {
  heldMs: number;
  day: number | null;
  now: number;
}): number | null {
  const waits: number[] = [];
  if (i.heldMs > 0) {
    waits.push(Math.min(i.heldMs, i.heldMs > 121_000 ? 60_000 : 1_000));
  }
  if (i.day !== null && utcDay(i.now) <= i.day) {
    waits.push((i.day + 1) * 86_400_000 - i.now);
  }
  return waits.length === 0
    ? null
    : Math.max(1, Math.min(...waits, MAX_TIMER_MS));
}

/** Whether Save shows: the shells with a native save dialog only. */
export function saveOffered(i: {
  state: ProtectedFileState;
  available: boolean | null;
  /** `Capacitor.isNativePlatform()`: Android and iOS have no save. */
  mobileShell: boolean;
}): boolean {
  return i.state === "ready" && i.available === true && i.mobileShell === false;
}

/**
 * How a file's card looks: `card` (nothing wrong), `quiet` (grey: not here,
 * not on this device or not now) or `problem` (the file itself failed).
 * Never the red message marker: the message around it is verified.
 */
export type FileTone = "card" | "quiet" | "problem";

export function fileTone(state: ProtectedFileState): FileTone {
  switch (state) {
    case "ready":
    case "pending":
    case "downloading":
      return "card";
    case "unavailable":
    case "unsupported":
    case "too_large":
    case "limited":
    case "type_unsupported":
    case "not_ready":
    case "downloads_frozen":
    case "deleted":
    case "deleting":
      return "quiet";
    case "malformed":
    case "conflict":
    case "failed":
      return "problem";
    default: {
      const _exhaustive: never = state;
      return "problem";
    }
  }
}

/** The tone of a refused fetch: only a file that failed is a problem. */
export function refusalTone(notice: ProtectedNoticeKind): FileTone {
  return notice === "file_load_failed" ? "problem" : "quiet";
}
