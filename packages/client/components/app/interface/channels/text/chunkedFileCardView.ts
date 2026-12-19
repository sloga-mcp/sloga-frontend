// What a large encrypted file's card shows and may do, decided from the
// bridge's `chunkedView`. Pure, so `chunkedFileCardView.test.ts` can run it
// under Node; `ChunkedFileCard.tsx` only renders the answer.
//
// The bytes never come near this realm: the native side downloads, verifies
// and saves. The card shows a name, a size, a state line and buttons, and
// never a path, a URL, a token or an error's own text.
//
// A download above the device's confirm maximum needs a tap. The only call
// that says `confirmed: true` is the handler from `chunkedCardTaps`; the
// card calls its handlers from button presses and nowhere else.
import { t } from "@lingui/core/macro";

import {
  type ChunkedSaveNote,
  chunkedSaveNote,
} from "../../../../client/chunkedQueue.ts";
import type {
  ChunkedTarget,
  ChunkedView,
  E2EEBridge,
} from "../../../../client/e2ee.ts";
import {
  arrivedTooEarlyCopy,
  transferBusyCopy,
  transferFailCopy,
  transferPauseCopy,
} from "../../../../client/protectedCopy.ts";

export { type ChunkedSaveNote, chunkedSaveNote };

type PauseReason = Extract<ChunkedView, { status: "paused" }>["reason"];
type FailReason = Extract<ChunkedView, { status: "failed" }>["reason"];
type UnavailableWhy = Extract<ChunkedView, { status: "unavailable" }>["why"];
type RunningPhase = Extract<ChunkedView, { status: "running" }>["phase"];

/** A button on the card. `retry` downloads again, like `download`. */
export type ChunkedCardAction = "download" | "retry" | "cancel" | "save";

/** The card's state line. */
export type ChunkedCardLine =
  | { kind: "too_early" }
  /** A download gave up on native's busy slot. */
  | { kind: "busy_gave_up" }
  /** `busy`: waiting on native's busy slot. */
  | { kind: "queued"; busy: boolean }
  | { kind: "running"; phase: RunningPhase }
  | { kind: "save_queued" }
  | { kind: "saving" }
  | { kind: "save_note"; note: ChunkedSaveNote }
  | { kind: "paused"; reason: PauseReason; retryAfterSecs: number }
  | { kind: "failed"; reason: FailReason }
  | { kind: "unavailable"; why: UnavailableWhy };

/** `card` is a plain file; `error` only for bytes that failed the digest. */
export type ChunkedCardTone = "card" | "quiet" | "problem" | "error";

export interface ChunkedCardModel {
  tone: ChunkedCardTone;
  /** Something is moving: a spinner glyph and `aria-busy`. */
  busy: boolean;
  line: ChunkedCardLine | null;
  /** Whole percent 0-100, null while it can't be measured; no bar if absent. */
  progress: { percent: number | null } | null;
  actions: ChunkedCardAction[];
  /** What Cancel stops: a download or a save; null without Cancel. */
  cancels: "download" | "save" | null;
}

/** Whole percent of `done` in `total`, clamped; 0 without a usable total. */
export function chunkedPercent(done: unknown, total: unknown): number {
  if (typeof done !== "number" || typeof total !== "number") return 0;
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.floor((done / total) * 100)));
}

/**
 * Pauses a press can end: the cause may have gone away by then. `frozen`
 * and `feature_off` too: native refuses again if they still hold, and
 * `sessions` (the server's open upload cap, which frees as others finish).
 * A spent `budget` only once its wait is over.
 */
const RETRYABLE_PAUSES: ReadonlySet<string> = new Set([
  "rate",
  "network",
  "disk",
  "cancelled",
  "frozen",
  "feature_off",
  "sessions",
]);

/**
 * Failures a press may get past. Never `digest` (the one automatic retry
 * has run; the same bytes would fail the same way), `gone`, `too_large`,
 * `bad_base` or `refused` (the server turned this sender or these
 * recipients away), which no press changes.
 */
const RETRYABLE_FAILS: ReadonlySet<string> = new Set([
  "auth",
  "store_io",
  "protocol",
]);

const still = (
  tone: ChunkedCardTone,
  line: ChunkedCardLine | null,
  actions: ChunkedCardAction[],
): ChunkedCardModel => ({
  tone,
  busy: false,
  line,
  progress: null,
  actions,
  cancels: null,
});

/**
 * What the card shows for a view. `arrivedTooEarly` (a row this build
 * refused before it could open large files) wins over any view and offers
 * nothing to press: the file has to be sent again. `now` is the card's
 * clock, which a pause's wait is counted from.
 */
export function chunkedCardModel(input: {
  view: ChunkedView;
  arrivedTooEarly?: boolean;
  now?: number;
}): ChunkedCardModel {
  if (input.arrivedTooEarly === true) {
    return still("problem", { kind: "too_early" }, []);
  }
  const now = input.now ?? Date.now();
  const view = input.view;
  switch (view.status) {
    case "idle":
      return still(
        "card",
        view.note === "busy" ? { kind: "busy_gave_up" } : null,
        ["download"],
      );
    case "queued":
      return {
        tone: "card",
        busy: true,
        line: { kind: "queued", busy: view.note === "busy" },
        progress: { percent: null },
        actions: ["cancel"],
        cancels: "download",
      };
    case "running":
      return {
        tone: "card",
        busy: true,
        line: { kind: "running", phase: view.phase },
        progress: { percent: chunkedPercent(view.done, view.total) },
        actions: ["cancel"],
        cancels: "download",
      };
    case "paused": {
      const retryAt =
        typeof view.retryAt === "number" && Number.isFinite(view.retryAt)
          ? view.retryAt
          : null;
      const left = retryAt === null ? null : Math.ceil((retryAt - now) / 1000);
      const line: ChunkedCardLine = {
        kind: "paused",
        reason: view.reason,
        retryAfterSecs: left === null ? view.retryAfterSecs : Math.max(1, left),
      };
      // Native refused a download above the confirm maximum without a
      // press: it says why, and offers the press.
      if (view.reason === "confirm") return still("card", line, ["download"]);
      const retry =
        view.reason === "budget"
          ? left !== null && left <= 0
          : RETRYABLE_PAUSES.has(view.reason);
      return still("quiet", line, retry ? ["retry"] : []);
    }
    case "ready":
      return still(
        "card",
        view.saveNote ? { kind: "save_note", note: view.saveNote } : null,
        ["save"],
      );
    case "save_queued":
      return {
        tone: "card",
        busy: true,
        line: { kind: "save_queued" },
        progress: { percent: null },
        actions: ["cancel"],
        cancels: "save",
      };
    case "saving":
      return {
        tone: "card",
        busy: true,
        line: { kind: "saving" },
        // No total yet: the picker is open
        progress: {
          percent:
            view.total > 0 ? chunkedPercent(view.done, view.total) : null,
        },
        actions: ["cancel"],
        cancels: "save",
      };
    case "failed":
      return still(
        view.reason === "digest" ? "error" : "problem",
        { kind: "failed", reason: view.reason },
        RETRYABLE_FAILS.has(view.reason) ? ["retry"] : [],
      );
    case "unavailable":
      return still("quiet", { kind: "unavailable", why: view.why }, []);
    default: {
      const _exhaustive: never = view;
      // An answer this build does not know: nothing to press.
      return still("problem", null, []);
    }
  }
}

/**
 * The card's button handlers. `download` (a retry is the same press) is the
 * one call that says `confirmed: true`: only a press may confirm a download
 * above the device's maximum.
 */
export function chunkedCardTaps(
  e2ee: Pick<E2EEBridge, "chunkedDownload" | "chunkedCancel" | "chunkedSave">,
  target: ChunkedTarget,
) {
  return {
    download: () => e2ee.chunkedDownload(target, { confirmed: true }),
    cancel: () => e2ee.chunkedCancel(target),
    save: () => e2ee.chunkedSave(target),
  };
}

/**
 * Runs a save: null when it saved or the picker was dismissed (no note),
 * else the note the bridge now shows. Never throws.
 */
export async function runChunkedSave(
  save: () => Promise<"saved" | "dismissed">,
): Promise<ChunkedSaveNote | null> {
  try {
    await save();
    return null;
  } catch (error) {
    return chunkedSaveNote(error);
  }
}

// ---- Copy -------------------------------------------------------------------
// Call when rendering, never at module scope: the macro reads the active
// locale at call time. Pause, failure, busy and too-early lines are the
// shared transfer copy in `protectedCopy.ts`; only the card's own lines are
// here.

function fallbackCopy(): string {
  return t`This file couldn't be loaded.`;
}

function unavailableCopy(why: UnavailableWhy): string {
  switch (why) {
    case "main_window_only":
      return t`Open in the main window to download this file.`;
    case "bad_base":
      return transferFailCopy("bad_base");
    case "no_shell":
      return t`Download this file in the Sloga app.`;
    case "not_on_device":
      return t`This file can't be downloaded on this device yet.`;
    default: {
      const _exhaustive: never = why;
      return fallbackCopy();
    }
  }
}

function runningCopy(phase: RunningPhase): string {
  switch (phase) {
    case "rehash":
      return t`Checking what was already downloaded…`;
    case "fetch":
      return t`Downloading…`;
    case "verify":
      return t`Verifying…`;
    default: {
      const _exhaustive: never = phase;
      return t`Downloading…`;
    }
  }
}

/** The state line's text; null when there is none. `now` dates a budget's wait. */
export function chunkedLineCopy(
  line: ChunkedCardLine | null,
  now: number,
): string | null {
  if (line === null) return null;
  switch (line.kind) {
    case "too_early":
      return arrivedTooEarlyCopy();
    case "busy_gave_up":
      return t`Another file is still downloading. Try again when it's done.`;
    case "queued":
      return line.busy ? transferBusyCopy() : t`Waiting to download…`;
    case "running":
      return runningCopy(line.phase);
    case "save_queued":
      return t`Waiting to save…`;
    case "saving":
      return t`Saving…`;
    case "save_note":
      return chunkedSaveNoteCopy(line.note);
    case "paused":
      return transferPauseCopy(line.reason, line.retryAfterSecs, now);
    case "failed":
      return transferFailCopy(line.reason);
    case "unavailable":
      return unavailableCopy(line.why);
    default: {
      const _exhaustive: never = line;
      return fallbackCopy();
    }
  }
}

/** The note on the card after a save that did not happen. */
export function chunkedSaveNoteCopy(note: ChunkedSaveNote): string {
  switch (note) {
    case "busy":
      return t`Another file is being saved. Try again when it's done.`;
    case "disk":
      return t`There isn't enough free space on this device to save this file.`;
    case "failed":
      return t`Couldn't save this file.`;
    default: {
      const _exhaustive: never = note;
      return t`Couldn't save this file.`;
    }
  }
}
