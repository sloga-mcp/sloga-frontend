/**
 * Run with:
 *
 *     node --conditions=browser --test components/state/stores/sentTextEcho.test.ts
 *
 * Covers the guard that keeps a sent message out of the composer. Reported
 * on Android: after sending "Says this video is private" in a DM, the
 * composer showed "Says this video is private." as if ready to send again.
 * The keyboard committed its stale copy of the text (plus the period it was
 * about to add) into the field the send had just emptied.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SENT_TEXT_ECHO_WINDOW_MS, isSentTextEcho } from "./sentTextEcho.ts";

const SENT = { content: "Says this video is private", at: 10_000 };

describe("isSentTextEcho", () => {
  it("drops the reported case: the sent text back with a period", () => {
    assert.equal(
      isSentTextEcho(SENT, "", "Says this video is private.", 10_050),
      true,
    );
  });

  it("drops the sent text back exactly, or with trailing space", () => {
    assert.equal(isSentTextEcho(SENT, "", SENT.content, 10_001), true);
    assert.equal(isSentTextEcho(SENT, "", `${SENT.content} `, 10_001), true);
    assert.equal(isSentTextEcho(SENT, "", `${SENT.content}?!`, 10_001), true);
  });

  it("drops it until the window closes, then lets it through", () => {
    const edge = SENT.at + SENT_TEXT_ECHO_WINDOW_MS;
    assert.equal(isSentTextEcho(SENT, "", SENT.content, edge), true);
    assert.equal(isSentTextEcho(SENT, "", SENT.content, edge + 1), false);
  });

  it("ignores a clock that went backwards", () => {
    assert.equal(isSentTextEcho(SENT, "", SENT.content, SENT.at - 1), false);
  });

  it("keeps text added to what the user has typed since", () => {
    assert.equal(isSentTextEcho(SENT, "S", SENT.content, 10_050), false);
    assert.equal(isSentTextEcho(SENT, "ok ", SENT.content, 10_050), false);
  });

  it("keeps typing that only starts like the sent text", () => {
    assert.equal(isSentTextEcho(SENT, "", "Says", 10_050), false);
    assert.equal(
      isSentTextEcho(SENT, "", "Says this video is private now", 10_050),
      false,
    );
    assert.equal(isSentTextEcho(SENT, "", `${SENT.content}...`, 10_050), false);
  });

  it("keeps different text", () => {
    assert.equal(isSentTextEcho(SENT, "", "Never mind", 10_050), false);
  });

  it("never drops after a one-character message", () => {
    const one = { content: "k", at: 10_000 };
    assert.equal(isSentTextEcho(one, "", "k", 10_010), false);
  });

  it("does nothing without a send", () => {
    assert.equal(isSentTextEcho(undefined, "", SENT.content, 10_050), false);
  });

  it("compares trimmed text, as the editor reports it", () => {
    const padded = { content: "  hello there \n", at: 10_000 };
    assert.equal(isSentTextEcho(padded, " ", "hello there.", 10_010), true);
  });
});
