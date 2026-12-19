// What an outbox row says about the upload of its large encrypted files.
// Pure, so it is spec'd in node; `DraftMessage.tsx` turns it into words.
import {
  type TransferPauseReason,
  TRANSFER_PAUSE_REASONS,
} from "../../../../client/protectedTextTypes.ts";

/**
 * One large file's figures. `phase` is native's while its upload reports
 * (`uploadProgressOf`); null for a figure read from the file itself (not
 * started, or ended).
 */
export type LargeItemProgress = {
  done: number;
  total: number;
  phase: "hash" | "upload" | null;
};

/** The row's upload line: which phase, and how far (null: not known). */
export type DraftUploadView = {
  phase: "preparing" | "uploading";
  percent: number | null;
};

/**
 * Sum the figures of every large file of a message into one line. A
 * running upload names the phase; with none reporting, any bytes done mean
 * uploading. No percent until something has reported, rather than 0%.
 * @param items By large file; undefined for one with nothing to read
 */
export function draftUploadView(
  items: readonly (LargeItemProgress | undefined)[],
): DraftUploadView {
  let done = 0;
  let total = 0;
  let live = false;
  let uploading = false;

  for (const item of items) {
    if (
      !item ||
      !Number.isFinite(item.done) ||
      !Number.isFinite(item.total) ||
      item.total <= 0 ||
      item.done < 0
    ) {
      continue;
    }
    total += item.total;
    done += Math.min(item.done, item.total);
    if (item.phase !== null) live = true;
    if (item.phase === "upload") uploading = true;
  }

  const phase = uploading || (!live && done > 0) ? "uploading" : "preparing";
  const percent =
    total > 0 && (live || done > 0)
      ? Math.min(100, Math.floor((done * 100) / total))
      : null;
  return { phase, percent };
}

/**
 * The native local ids an entry's large files have, in order.
 * @param ids The entry's `largeLocalIds`
 */
export function largeIdsOf(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  return ids.filter((id): id is string => typeof id === "string" && id !== "");
}

/**
 * A stored pause reason native gave, or undefined for none (an entry
 * restored after a reload has none) or one this build does not know.
 * @param reason The entry's `pauseReason`
 */
export function pauseReasonOf(
  reason: unknown,
): TransferPauseReason | undefined {
  return TRANSFER_PAUSE_REASONS.find((known) => known === reason);
}
