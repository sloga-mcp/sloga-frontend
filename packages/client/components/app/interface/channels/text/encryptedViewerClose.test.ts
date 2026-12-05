// The image viewer closes itself once an encrypted file's message goes away
// (deleted, or a timed one ran out), wherever it is drawn: in the window
// that opened it, in the main window after a chat window closed, after a
// chat switch unmounted the row that opened it (fe_fix, audit item 5).
//
// `viewerFileGone` (disappearingRow.ts) is run for real; ImageViewer.tsx and
// EncryptedAttachment.tsx cannot load under Node (Solid JSX, the client
// context), so their wiring is read as text.
//
// Run: node --test --conditions=browser \
//   components/app/interface/channels/text/encryptedViewerClose.test.ts
// Declared test count: 3.
// Named controls: VIEWER_ROW_TS (another disappearingRow.ts), VIEWER_TSX
// (another ImageViewer.tsx), VIEWER_ATTACHMENT_TSX (another
// EncryptedAttachment.tsx), absolute paths.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type * as Row from "./disappearingRow.ts";

const row = (await import(
  process.env.VIEWER_ROW_TS
    ? pathToFileURL(process.env.VIEWER_ROW_TS).href
    : "./disappearingRow.ts"
)) as typeof Row;

const read = (env: string | undefined, rel: string) =>
  readFileSync(env || new URL(rel, import.meta.url), "utf8");

const VIEWER = read(
  process.env.VIEWER_TSX,
  "../../../../modal/modals/ImageViewer.tsx",
);
const ATTACHMENT = read(
  process.env.VIEWER_ATTACHMENT_TSX,
  "./EncryptedAttachment.tsx",
);

const flat = (s: string) =>
  s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();

/** A bridge listing files per message, like `attachmentsFor`. */
function listing(files: Record<string, number[]>): Row.AttachmentListing {
  return {
    attachmentsFor: (id) => (files[id] ?? []).map((idx) => ({ idx })),
  };
}

test("a viewer closes once its file is no longer listed, and only then", () => {
  const shown = { messageId: "M1", idx: 1 };
  // Listed: stays open
  assert.equal(row.viewerFileGone(listing({ M1: [0, 1] }), shown), false);
  // The message went away (the bridge dropped its whole entry)
  assert.equal(row.viewerFileGone(listing({}), shown), true);
  // Relisted without this file
  assert.equal(row.viewerFileGone(listing({ M1: [0] }), shown), true);
  // idx defaults to 0, like the row's own `meta.idx ?? 0`
  const noIdx = { messageId: "M1" };
  assert.equal(row.viewerFileGone(listing({ M1: [0] }), noIdx), false);
  assert.equal(row.viewerFileGone(listing({ M1: [2] }), noIdx), true);
});

test("never for a viewer of anything else, or with no bridge", () => {
  const empty = listing({});
  assert.equal(row.viewerFileGone(empty, undefined), false, "a plain file");
  assert.equal(row.viewerFileGone(empty, null), false);
  assert.equal(row.viewerFileGone(empty, {}), false, "opened without the id");
  assert.equal(row.viewerFileGone(undefined, { messageId: "M1" }), false);
  assert.equal(row.viewerFileGone(null, { messageId: "M1", idx: 0 }), false);
});

test("the viewer watches the listing itself; the row hands it the ids", () => {
  const viewer = flat(VIEWER);
  // An effect in the viewer, reading the bridge's reactive listing, closing
  // through the modal's own onClose
  assert.ok(
    viewer.includes(
      "createEffect(() => { if (!props.show) return; " +
        "const e2ee = client()?.e2ee as E2EEBridge | undefined; " +
        "if ( viewerFileGone(e2ee, props.encrypted) || props.encrypted?.gone?.() === true ) " +
        "untrack(() => props.onClose()); });",
    ),
    "the viewer's close effect",
  );
  assert.match(viewer, /const client = useClient\(\);/);
  // The row that opens it passes the message and the file index
  const open = flat(
    ATTACHMENT.slice(
      ATTACHMENT.indexOf('type: "image_viewer",'),
      ATTACHMENT.indexOf("})", ATTACHMENT.indexOf('type: "image_viewer",')),
    ),
  );
  assert.ok(open.includes("messageId: props.messageId,"), open);
  assert.ok(open.includes("idx: props.meta.idx ?? 0,"), open);
  // The inline-media cleanup stays
  assert.match(
    flat(ATTACHMENT),
    /media\.pause\(\); media\.removeAttribute\("src"\); media\.load\(\);/,
  );
});
