// A failed outbox row says why in the user's language (fe_fix, audit item
// 6): the outbox stores English constants and refusal reasons (stores can't
// translate), and `DraftMessage.sendErrorText` swaps each for a `t` string.
// Matched by the exported constants and by reason, never by the English.
// DraftMessage.tsx needs Solid and the client context, so it is read as
// text; the constants are the real ones.
//
// Run: node --test --conditions=browser \
//   components/app/interface/channels/text/draftMessageWords.scan.test.ts
// Declared test count: 3.
// Named control: DRAFT_MESSAGE_TSX (another DraftMessage.tsx, absolute).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  E2EE_REFUSED_SEND_ERROR_PREFIX,
  refusedReasonOf,
} from "../../../../client/e2eeEphemeral.ts";

const ROW = readFileSync(
  process.env.DRAFT_MESSAGE_TSX ||
    new URL("./DraftMessage.tsx", import.meta.url),
  "utf8",
);
const DRAFT = readFileSync(
  new URL("../../../../state/stores/Draft.ts", import.meta.url),
  "utf8",
);

const flat = (s: string) =>
  s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();

function between(src: string, start: string, end: string): string {
  const a = src.indexOf(start);
  assert.ok(a >= 0, `missing: ${start}`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b >= 0, `missing end ${end} after ${start}`);
  return src.slice(a, b + end.length);
}

test("the outbox's English constants get translated words, by constant", () => {
  const words = flat(between(ROW, "function sendErrorText(", "\n  }\n"));
  for (const [constant, msg] of [
    [
      "TIMED_DRAFT_EXPIRED_SEND_ERROR",
      "The timer on this disappearing message ran out before it could be sent, so it was removed.",
    ],
    [
      "DRAFT_DELETED_SEND_ERROR",
      "This message was deleted before it could be sent, so it was removed.",
    ],
    [
      "DRAFT_NOT_RETRYABLE_SEND_ERROR",
      "This message can't be sent again as it is.",
    ],
    // Slice 2: a timed message the server sent without its timer. The same
    // msgids as the composer's modal (Composition's isTimerNotHonored branch)
    [
      "TIMER_NOT_HONORED_SEND_ERROR",
      "This server cannot send disappearing messages yet. The message was deleted.",
    ],
    [
      "TIMER_NOT_HONORED_UNDELETED_SEND_ERROR",
      "This server cannot send disappearing messages yet, and the message could not be deleted. Delete it yourself.",
    ],
  ]) {
    assert.ok(
      words.includes(`if (stored === ${constant}) { return t\`${msg}\`; }`),
      constant,
    );
    // The constant is the same English, so the words match what it says
    assert.ok(
      flat(DRAFT).includes(`export const ${constant} = "${msg}";`),
      `${constant} in Draft.ts`,
    );
  }
  // Never matched by the English itself
  assert.doesNotMatch(words, /stored === "/);
});

test("any other stored error is shown as it is", () => {
  const words = flat(between(ROW, "function sendErrorText(", "\n  }\n"));
  // Every mapping returns early; what none of them matched falls through
  // unchanged as the function's last statement
  assert.ok(words.endsWith("} return stored; }"), words.slice(-80));
  assert.equal(words.match(/return stored;/g)?.length, 1);
});

test("a refusal gets words by its reason", () => {
  const words = flat(between(ROW, "function sendErrorText(", "\n  }\n"));
  assert.ok(
    words.includes(
      "const refused = refusedReasonOf(stored); if (refused !== undefined) return refusedText(refused);",
    ),
  );
  const byReason = flat(between(ROW, "function refusedText(", "\n  }\n"));
  assert.ok(
    byReason.includes(
      "case \"peer_lacks\": return t`This person's app can't receive disappearing messages yet. Nothing was sent.`;",
    ),
  );
  assert.ok(
    byReason.includes(
      'case "shell_lacks": return t`Update Sloga to send disappearing messages in encrypted chats. Nothing was sent.`;',
    ),
  );
  assert.ok(
    byReason.includes(
      "default: return t`The message could not be encrypted as asked. Nothing was sent.`;",
    ),
  );
  // The marker the outbox stores is the one read back here
  assert.equal(
    refusedReasonOf(`${E2EE_REFUSED_SEND_ERROR_PREFIX}peer_lacks`),
    "peer_lacks",
  );
  // Re-pinned (Slice 2, lane s2_fe): a timed message the server sent
  // without its timer (deleted at once) stores its own English constant
  // (`TIMER_NOT_HONORED_*`, the error's message) between the refusal and
  // the generic description. A refusal is still stored by its reason first.
  assert.ok(
    flat(DRAFT).includes(
      "error: refusal ? refusedSendError(refusal.reason) : notHonored ? error.message : describeSendError(error),",
    ),
  );
});
