// What a received channel file shows and may do (S3 lane F1i, design 7.7.14,
// 9.2), decided from the decrypted view and F1d's file state store.
// Pure, so `protectedAttachmentView.test.ts` can run it under Node;
// `ProtectedAttachment.tsx` only renders the answer.
//
// A file is fetched on its own only once, while it is on screen, and only
// when the view says `pending`. Nothing here reads a server field of the row.
import {
  type ProtectedFileState,
  protectedFileState,
} from "../../../../client/protectedAttachmentPolicy.ts";
import {
  type ProtectedNoticeKind,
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

// ---- One file ---------------------------------------------------------------

/** What this component is doing with the file. */
export type FileWork =
  | { kind: "idle" }
  | { kind: "busy" }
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
 * means it got nothing.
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
    work: a.state === "pending" ? refused("file_load_failed", true) : IDLE,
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

/** Whether the row moved under the call, so its state is worth a re-check. */
export function recheckAfter(error: unknown): boolean {
  const { code } = failureOf(error);
  return code === "wrong_state" || code === "digest_mismatch";
}

/** Whether this shell can do anything with a file of this type. */
export function fileUsable(mime: string, mobileShell: boolean): boolean {
  return mobileShell === false || protectedPreviewKind(mime) !== null;
}

/**
 * The state a file shows, from its current verdict (F1d's store, else the
 * view's). A file this shell could neither show nor save (Android has no
 * save yet) is `device_not_ready` and never fetched.
 */
export function shownState(i: {
  file: FileMeta;
  work: FileWork;
  mobileShell: boolean;
}): ProtectedFileState {
  const state = protectedFileState(i.file);
  if (
    (state === "pending" || state === "ready") &&
    !fileUsable(i.file.mime, i.mobileShell)
  ) {
    return "device_not_ready";
  }
  return state === "pending" && i.work.kind === "busy" ? "downloading" : state;
}

/** The refusal a `pending` file shows, or null. */
export function shownRefusal(
  state: ProtectedFileState,
  work: FileWork,
): FileRefusal | null {
  return state === "pending" && work.kind === "refused" ? work : null;
}

/**
 * Whether to fetch without being asked: `pending`, on screen, the shell has
 * the file plane, and not tried here before. Never off screen.
 */
export function autoFetchWanted(i: {
  state: ProtectedFileState;
  available: boolean | null;
  visible: boolean;
  tried: boolean;
}): boolean {
  return (
    i.state === "pending" &&
    i.available === true &&
    i.visible === true &&
    i.tried === false
  );
}

/** Whether the download button shows; `downloading` has none. */
export function fetchOffered(i: {
  state: ProtectedFileState;
  available: boolean | null;
  refusal: FileRefusal | null;
}): boolean {
  return (
    i.state === "pending" &&
    i.available === true &&
    (i.refusal === null || i.refusal.retry === true)
  );
}

/** How long until the button may be pressed; 0 is now. */
export function fetchHeldMs(refusal: FileRefusal | null, now: number): number {
  if (refusal === null || refusal.retryAt === null) return 0;
  return Math.max(0, refusal.retryAt - now);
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
    case "uploading":
    case "checking_delivery":
      return "card";
    case "unavailable":
    case "unsupported":
    case "too_large":
    case "upload_stopped":
    case "device_not_ready":
    case "downloads_frozen":
    case "deleted":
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
