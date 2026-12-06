/**
 * Scheduler for encrypted Delivered / Opened receipts on 1:1 DMs. Pure and
 * dependency-free (no e2ee.ts, solid or stoat.js) so `node --test` can load
 * it; `e2ee.ts` owns everything it calls into through `send`.
 *
 * It decides only WHEN a receipt is asked for, never whether one may be
 * sent: the privacy setting, the combined server answer and the D5 opened
 * moment are the caller's checks, made before `noteIncoming` / `noteOpened`
 * and again inside `send`.
 *
 * Semantics:
 * - delivered: trailing. Each `noteIncoming` for a conversation (re)starts
 *   that conversation's `delayMs` timer, and the row id of the MOST RECENT
 *   call wins. Row ids are local and ordered by arrival, so they are never
 *   compared as strings. One `send(…, "delivered", …)` per quiet period.
 * - opened: SYNCHRONOUS. `noteOpened` drops the conversation's pending
 *   delivered (the core lifts delivered to opened) and then calls
 *   `send(…, "opened", …)` before it returns. No timer, no microtask.
 * - cancel: drops the conversation's pending delivered. Nothing is sent.
 * - dispose: drops every pending delivered; every later call is a no-op.
 *
 * `send` never throws out of this module: a throw from it is caught and
 * dropped, both in the delivered timer and in `noteOpened` (which runs in a
 * UI effect). Nothing is logged here, so no id or error reaches a log.
 *
 * A conversation or row id that is not a non-empty string is ignored (the
 * core would answer invalid_argument for it anyway).
 *
 * `now` is accepted for contract compatibility and is not read: trailing
 * scheduling needs only relative timers, and mixing a second clock with
 * `setTimeout` could re-arm a timer forever if the two ever disagreed.
 */

export type ReceiptKind = "delivered" | "opened";

export interface ReceiptSchedulerOptions {
  /** Quiet period before a delivered receipt; a finite number >= 0. */
  delayMs: number;
  /** Builds and posts the receipt. A throw is caught and dropped. */
  send: (conversation: string, kind: ReceiptKind, rowId: string) => void;
  /** Accepted for contract compatibility; not read (see the module doc). */
  now?: () => number;
}

export interface ReceiptScheduler {
  noteIncoming(conversation: string, rowId: string): void;
  noteOpened(conversation: string, rowId: string): void;
  cancel(conversation: string): void;
  dispose(): void;
}

interface Pending {
  timer: ReturnType<typeof setTimeout>;
  rowId: string;
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function createReceiptScheduler(
  opts: ReceiptSchedulerOptions,
): ReceiptScheduler {
  const { delayMs, send } = opts;
  if (typeof delayMs !== "number" || !Number.isFinite(delayMs) || delayMs < 0) {
    throw new RangeError("delayMs must be a finite number >= 0");
  }
  if (typeof send !== "function") {
    throw new TypeError("send must be a function");
  }

  const pending = new Map<string, Pending>();
  let disposed = false;

  function safeSend(conversation: string, kind: ReceiptKind, rowId: string) {
    try {
      send(conversation, kind, rowId);
    } catch {
      // dropped: never confirmed, so the next incoming row or opened covers it
    }
  }

  function drop(conversation: string) {
    const entry = pending.get(conversation);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(conversation);
  }

  function fire(conversation: string, timer: Pending["timer"]) {
    // Only the timer still registered for this conversation may send; a
    // superseded or dropped one is stale.
    const entry = pending.get(conversation);
    if (disposed || !entry || entry.timer !== timer) return;
    // Removed BEFORE send, so a noteIncoming from inside send arms afresh.
    pending.delete(conversation);
    safeSend(conversation, "delivered", entry.rowId);
  }

  return {
    noteIncoming(conversation, rowId) {
      if (disposed || !isId(conversation) || !isId(rowId)) return;
      drop(conversation);
      const timer = setTimeout(() => fire(conversation, timer), delayMs);
      pending.set(conversation, { timer, rowId });
    },

    noteOpened(conversation, rowId) {
      if (disposed || !isId(conversation) || !isId(rowId)) return;
      drop(conversation);
      safeSend(conversation, "opened", rowId);
    },

    cancel(conversation) {
      if (disposed || !isId(conversation)) return;
      drop(conversation);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
    },
  };
}
