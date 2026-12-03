/**
 * Run with:
 *
 *     node --conditions=browser --test components/app/interface/channels/text/disappearingRow.test.ts
 *
 * `./disappearingRow.ts` decides, for one row, whether it is a "deleted" /
 * "expired" marker line and whether it gets a "Disappears in ..." caption,
 * and, for an encrypted file, whether it is gone and which image viewers
 * show it. `Message.tsx` and `EncryptedAttachment.tsx` call these (pinned by
 * `disappearingRow.scan.test.ts`).
 *
 * The rule that matters most: only a row the bridge vouches for as
 * encrypted gets either. A plain row, a row on the web (no bridge) and a
 * server object cached under an id the bridge does not trust render exactly
 * as before.
 *
 * Known-bad controls are in the lane report (`fer_ctl.out`).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type DisappearingRowBridge,
  type ModalLike,
  attachmentListed,
  encryptedRowExpiry,
  encryptedRowMarker,
  rowExpiry,
  viewersShowing,
} from "./disappearingRow.ts";

const AT = Date.UTC(2026, 11, 1, 12, 0, 0);

/** A bridge over fixed answers: `trusted` ids, their markers and deadlines. */
function bridge(
  rows: Record<
    string,
    { trusted?: boolean; marker?: unknown; expiresAt?: unknown }
  >,
): DisappearingRowBridge & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    isEncryptedMessage(id) {
      asked.push(`trusted:${id}`);
      return rows[id]?.trusted === true;
    },
    rowMarker(id) {
      asked.push(`marker:${id}`);
      return rows[id]?.marker;
    },
    expiresAt(id) {
      asked.push(`expires:${id}`);
      return rows[id]?.expiresAt;
    },
  };
}

describe("encryptedRowMarker", () => {
  it("is the marker of a trusted encrypted row", () => {
    const b = bridge({
      d: { trusted: true, marker: "deleted" },
      e: { trusted: true, marker: "expired" },
    });
    assert.equal(encryptedRowMarker(b, "d"), "deleted");
    assert.equal(encryptedRowMarker(b, "e"), "expired");
  });

  it("is nothing for an ordinary encrypted row", () => {
    const b = bridge({ x: { trusted: true, expiresAt: AT } });
    assert.equal(encryptedRowMarker(b, "x"), undefined);
  });

  it("is nothing for a row the bridge does not vouch for, marker or not", () => {
    const b = bridge({ x: { trusted: false, marker: "deleted" } });
    assert.equal(encryptedRowMarker(b, "x"), undefined);
    // The marker is not even asked for: trust comes first.
    assert.deepEqual(b.asked, ["trusted:x"]);
  });

  it("is nothing without a bridge (web, pop-out)", () => {
    assert.equal(encryptedRowMarker(undefined, "x"), undefined);
    assert.equal(encryptedRowMarker(null, "x"), undefined);
  });

  it("is nothing for a marker kind this build does not know", () => {
    for (const marker of ["", "Deleted", "removed", 1, true, {}, null]) {
      const b = bridge({ x: { trusted: true, marker } });
      assert.equal(encryptedRowMarker(b, "x"), undefined, String(marker));
    }
  });
});

describe("encryptedRowExpiry: the caption is for encrypted timed rows only", () => {
  it("is the deadline of a trusted encrypted timed row", () => {
    const b = bridge({ x: { trusted: true, expiresAt: AT } });
    assert.equal(encryptedRowExpiry(b, "x"), AT);
  });

  it("is nothing for a plain row, even one with a deadline", () => {
    const b = bridge({ x: { trusted: false, expiresAt: AT } });
    assert.equal(encryptedRowExpiry(b, "x"), undefined);
    assert.deepEqual(b.asked, ["trusted:x"]);
  });

  it("is nothing for an untimed encrypted row", () => {
    const b = bridge({ x: { trusted: true } });
    assert.equal(encryptedRowExpiry(b, "x"), undefined);
  });

  it("is nothing for a marker line, even one that still has a deadline", () => {
    const b = bridge({
      x: { trusted: true, marker: "expired", expiresAt: AT },
    });
    assert.equal(encryptedRowExpiry(b, "x"), undefined);
  });

  it("is nothing without a bridge", () => {
    assert.equal(encryptedRowExpiry(undefined, "x"), undefined);
    assert.equal(encryptedRowExpiry(null, "x"), undefined);
  });

  it("is nothing for a deadline that is not a finite number", () => {
    for (const expiresAt of [NaN, Infinity, -Infinity, "123", null, {}]) {
      const b = bridge({ x: { trusted: true, expiresAt } });
      assert.equal(encryptedRowExpiry(b, "x"), undefined, String(expiresAt));
    }
  });

  it("keeps a deadline that has already passed (the caption says now)", () => {
    const b = bridge({ x: { trusted: true, expiresAt: 1 } });
    assert.equal(encryptedRowExpiry(b, "x"), 1);
  });
});

// Slice 2, item 5: plain 1:1 direct messages get the caption from the
// server's deletion time; a server can never caption an encrypted or a
// protected row, or a row outside a direct message.
describe("rowExpiry: encrypted rows from the store, plain DM rows from the server", () => {
  const SERVER_AT = new Date(AT + 60_000);
  const DM = { directMessage: true, protectedRow: false };

  /** `bridge` with `wasEncryptedMessage` for ids in `was` */
  function bridgeWas(
    rows: Parameters<typeof bridge>[0],
    was: string[],
  ): ReturnType<typeof bridge> {
    const b = bridge(rows);
    return {
      ...b,
      wasEncryptedMessage(id: string) {
        b.asked.push(`was:${id}`);
        return was.includes(id);
      },
    };
  }

  it("a plain row in a 1:1 DM: the server's deletion time", () => {
    const b = bridgeWas({ p: { trusted: false } }, []);
    assert.equal(
      rowExpiry(b, { id: "p", ephemeralExpiresAt: SERVER_AT }, DM),
      SERVER_AT.getTime(),
    );
    // On the web (no bridge) the same
    for (const none of [undefined, null]) {
      assert.equal(
        rowExpiry(none, { id: "p", ephemeralExpiresAt: SERVER_AT }, DM),
        SERVER_AT.getTime(),
      );
    }
    // Untimed, or a date that is no date: nothing
    assert.equal(rowExpiry(b, { id: "p" }, DM), undefined);
    assert.equal(
      rowExpiry(b, { id: "p", ephemeralExpiresAt: new Date(NaN) }, DM),
      undefined,
    );
    assert.equal(
      rowExpiry(b, { id: "p", ephemeralExpiresAt: AT as unknown as Date }, DM),
      undefined,
      "a number is not the parsed date",
    );
  });

  it("an encrypted row: the store's deadline only, never the server's", () => {
    const b = bridgeWas({ x: { trusted: true, expiresAt: AT } }, ["x"]);
    assert.equal(
      rowExpiry(b, { id: "x", ephemeralExpiresAt: SERVER_AT }, DM),
      AT,
    );
    // An untimed encrypted row the server says is timed: no caption
    const u = bridgeWas({ y: { trusted: true } }, ["y"]);
    assert.equal(
      rowExpiry(u, { id: "y", ephemeralExpiresAt: SERVER_AT }, DM),
      undefined,
    );
  });

  it("a row that was encrypted and is no longer trusted: nothing", () => {
    const b = bridgeWas({ x: { trusted: false } }, ["x"]);
    assert.equal(
      rowExpiry(b, { id: "x", ephemeralExpiresAt: SERVER_AT }, DM),
      undefined,
    );
    assert.deepEqual(b.asked, ["trusted:x", "was:x"]);
  });

  it("a protected row, or any row outside a 1:1 DM: nothing, whatever the server says", () => {
    const b = bridgeWas({ p: { trusted: false } }, []);
    for (const place of [
      { directMessage: true, protectedRow: true },
      { directMessage: false, protectedRow: true },
      { directMessage: false, protectedRow: false },
    ]) {
      assert.equal(
        rowExpiry(b, { id: "p", ephemeralExpiresAt: SERVER_AT }, place),
        undefined,
        JSON.stringify(place),
      );
      assert.equal(
        rowExpiry(null, { id: "p", ephemeralExpiresAt: SERVER_AT }, place),
        undefined,
        `web ${JSON.stringify(place)}`,
      );
    }
  });
});

describe("attachmentListed", () => {
  it("finds the file by its index; a missing index is 0", () => {
    assert.equal(attachmentListed([{ idx: 0 }, { idx: 1 }], 1), true);
    assert.equal(attachmentListed([{}], 0), true);
    assert.equal(attachmentListed([{ idx: null }], 0), true);
  });

  it("is false once the entry is gone or holds other files only", () => {
    assert.equal(attachmentListed([], 0), false);
    assert.equal(attachmentListed([{ idx: 1 }], 0), false);
    assert.equal(attachmentListed([{}], 2), false);
  });
});

describe("viewersShowing", () => {
  const URL_A = "https://e2ee-att.localhost/01AAAAAAAAAAAAAAAAAAAAAAAA/0";
  const URL_B = "https://e2ee-att.localhost/01AAAAAAAAAAAAAAAAAAAAAAAA/1";

  const modal = (
    id: string,
    props: ModalLike["props"],
    show = true,
  ): ModalLike => ({ id, show, props });

  it("names every open viewer of that file and nothing else", () => {
    const modals = [
      modal("1", { type: "image_viewer", encrypted: { url: URL_A } }),
      modal("2", { type: "image_viewer", encrypted: { url: URL_B } }),
      modal("3", { type: "image_viewer" }),
      modal("4", { type: "error2" }),
      modal("5", { type: "image_viewer", encrypted: { url: URL_A } }),
      modal("6", { type: "image_viewer", encrypted: { url: URL_A } }, false),
      modal("7", { type: "other", encrypted: { url: URL_A } }),
    ];
    assert.deepEqual(viewersShowing(modals, URL_A), ["1", "5"]);
    assert.deepEqual(viewersShowing(modals, URL_B), ["2"]);
  });

  it("names nothing when no viewer is open", () => {
    assert.deepEqual(viewersShowing([], URL_A), []);
  });
});
