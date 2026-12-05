// Every message-row opener of the image viewer hands it the row's message
// id, and the viewer closes itself once that message is deleted
// (`viewerMessageGone.ts`, run for real in `viewerMessageGone.test.ts`).
// ImageViewer.tsx and the row components cannot load under Node (Solid JSX,
// the client context), so their wiring is read as text.
//
// Run: node --test --conditions=browser \
//   components/modal/modals/imageViewerOpeners.scan.test.ts
// Declared test count: 4.
// Named controls (absolute paths to other copies): M2_VIEWER_TSX
// (ImageViewer.tsx), M2_ATTACHMENT_TSX, M2_EMBED_TSX, M2_TEXT_EMBED_TSX, and
// M2_CLIENT_ROOT (a directory scanned instead of packages/client).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CLIENT_ROOT =
  process.env.M2_CLIENT_ROOT ||
  fileURLToPath(new URL("../../..", import.meta.url));

const ELEMENTS = "components/ui/components/features/messaging/elements/";

const read = (env: string | undefined, rel: string) =>
  readFileSync(env || new URL(rel, import.meta.url), "utf8");

const VIEWER = read(process.env.M2_VIEWER_TSX, "./ImageViewer.tsx");

/** The message-row openers, and how many viewer opens each has. */
const ROW_OPENERS: { rel: string; source: string; opens: number }[] = [
  {
    rel: ELEMENTS + "Attachment.tsx",
    source: read(
      process.env.M2_ATTACHMENT_TSX,
      "../../../" + ELEMENTS + "Attachment.tsx",
    ),
    opens: 1,
  },
  {
    rel: ELEMENTS + "Embed.tsx",
    source: read(
      process.env.M2_EMBED_TSX,
      "../../../" + ELEMENTS + "Embed.tsx",
    ),
    opens: 2,
  },
  {
    rel: ELEMENTS + "TextEmbed.tsx",
    source: read(
      process.env.M2_TEXT_EMBED_TSX,
      "../../../" + ELEMENTS + "TextEmbed.tsx",
    ),
    opens: 1,
  },
];

/**
 * Openers that are not a plain message row, with their open counts: a
 * profile's avatar and banner (no message), and the encrypted attachment
 * (closed by the bridge's listing, `viewerFileGone`, through
 * `encrypted.messageId`), and the protected attachment (protected channels
 * never carry a timer; it passes no message id and closes the viewer through
 * `encrypted.gone`, read from the message cache, checked below).
 */
const OTHER_OPENERS: Record<string, number> = {
  "components/modal/modals/UserProfile.tsx": 2,
  "components/app/interface/channels/text/EncryptedAttachment.tsx": 1,
  "components/app/interface/channels/text/ProtectedAttachment.tsx": 1,
};

const OPEN = /type:\s*"image_viewer"\s*,/g;

const squash = (s: string) =>
  s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, "");

/** Each viewer open in `source`: from its `type:` to the call's `})`. */
function opens(source: string): string[] {
  return [...source.matchAll(OPEN)].map((match) =>
    source.slice(match.index, source.indexOf("})", match.index)),
  );
}

/** Source files under `dir`, relative to the client root, `/`-separated. */
function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      [
        "node_modules",
        "dist",
        "catalogs",
        "styled-system",
        "android",
        "ios",
      ].includes(entry.name)
    ) {
      continue;
    }
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(relative(CLIENT_ROOT, path).split(sep).join("/"));
    }
  }
  return out;
}

test("every viewer open in the client is a known opener", () => {
  const found: Record<string, number> = {};
  for (const top of ["components", "src"]) {
    for (const rel of walk(join(CLIENT_ROOT, top))) {
      const count = opens(readFileSync(join(CLIENT_ROOT, rel), "utf8")).length;
      if (count) found[rel] = count;
    }
  }
  const expected: Record<string, number> = { ...OTHER_OPENERS };
  for (const row of ROW_OPENERS) expected[row.rel] = row.opens;
  // A new opener must be classified here: a message row passes its id
  assert.deepEqual(found, expected);
  // The protected attachment's open hands the viewer its `gone` check
  const protectedRel =
    "components/app/interface/channels/text/ProtectedAttachment.tsx";
  for (const open of opens(
    readFileSync(join(CLIENT_ROOT, protectedRel), "utf8"),
  )) {
    assert.ok(squash(open).includes("gone:"), protectedRel);
  }
});

test("every message-row opener passes the row's message id", () => {
  for (const row of ROW_OPENERS) {
    const found = opens(row.source);
    assert.equal(found.length, row.opens, row.rel);
    for (const open of found) {
      assert.ok(
        squash(open).includes("messageId:messageId(),"),
        `${row.rel}: ${open}`,
      );
    }
  }
});

test("the row's message id comes from the row", () => {
  const [attachment, embed, textEmbed] = ROW_OPENERS.map((row) =>
    squash(row.source),
  );
  // The message passed in (a forwarded snapshot's carrier, a row), else the
  // row context's (a text embed's media)
  assert.ok(
    attachment.includes("const{message:rowMessage,reactPicker}=useMessage();"),
  );
  assert.ok(
    attachment.includes(
      "constmessageId=()=>props.message?.id??rowMessage?.id;",
    ),
  );
  for (const [name, source] of [
    ["Embed.tsx", embed],
    ["TextEmbed.tsx", textEmbed],
  ]) {
    assert.ok(source.includes("const{message}=useMessage();"), name);
    assert.ok(source.includes("constmessageId=()=>message?.id;"), name);
    assert.ok(source.includes('import{useMessage}from"@revolt/app";'), name);
  }
});

test("the viewer closes itself when its message is deleted", () => {
  const viewer = squash(VIEWER);
  assert.ok(
    viewer.includes('import{wireViewerMessageGone}from"./viewerMessageGone";'),
    "the viewer imports the wiring",
  );
  // While shown, for the client of the moment, unwired on cleanup, closing
  // through the modal's own onClose
  assert.ok(
    viewer.includes(
      "createEffect(()=>{if(!props.show)return;" +
        "constcurrent=client();constopenedFor=props.messageId;" +
        "if(!current||!openedFor)return;" +
        "onCleanup(wireViewerMessageGone(current,openedFor,()=>" +
        "untrack(()=>props.onClose()),),);});",
    ),
    "the viewer's delete effect",
  );
  // The encrypted path: the bridge's listing, or a protected file's `gone`
  assert.ok(
    viewer.includes(
      "if(viewerFileGone(e2ee,props.encrypted)||" +
        "props.encrypted?.gone?.()===true)untrack(()=>props.onClose());",
    ),
    "the viewer's encrypted and protected close",
  );
});
