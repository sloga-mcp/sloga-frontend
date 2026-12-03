// Source-scan spec for disappearing messages in encrypted chats (Slice 1,
// lane fe_render). The components cannot load under Node (Solid JSX, the
// client context), so this reads them as text; the decisions they call are
// run for real in `disappearingRow.test.ts`.
//
//  R1  Message.tsx: a marker line is rendered INSTEAD of the ordinary row,
//      decided by `encryptedRowMarker`; the ordinary row (badges, menus,
//      toolbar, reactions, the "Silent" badge) is never built for it.
//  R2  Message.tsx: the caption is built from `rowExpiry` only (Slice 2:
//      encrypted rows from the store, plain DM rows from the server),
//      once, under the files as well as the text.
//  R3  E2EEMarkerRow.tsx: contentless and without actions; the row's time.
//  R4  DisappearsIn.tsx: the four strings, exact, with bare placeholders;
//      the second clock and the seconds tier.
//  R5  EncryptedAttachment.tsx: once the file is no longer listed, its
//      viewer closes and its media stops.
//  R6  no `styled(ImportedComponent, ...)` in any of them.
//
// Run: node --test --conditions=browser \
//   components/app/interface/channels/text/disappearingRow.scan.test.ts
// Named controls scan other copies: DISAPPEARING_MESSAGE_TSX,
// DISAPPEARING_MARKER_TSX, DISAPPEARING_CAPTION_TSX,
// DISAPPEARING_ATTACHMENT_TSX (absolute paths).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (env: string | undefined, rel: string) =>
  readFileSync(env || new URL(rel, import.meta.url), "utf8");

const MESSAGE = read(process.env.DISAPPEARING_MESSAGE_TSX, "./Message.tsx");
const MARKER = read(process.env.DISAPPEARING_MARKER_TSX, "./E2EEMarkerRow.tsx");
const CAPTION = read(
  process.env.DISAPPEARING_CAPTION_TSX,
  "../../../../ui/components/features/messaging/elements/DisappearsIn.tsx",
);
const ATTACHMENT = read(
  process.env.DISAPPEARING_ATTACHMENT_TSX,
  "./EncryptedAttachment.tsx",
);

function between(src: string, start: string, end: string, from = 0): string {
  const a = src.indexOf(start, from);
  assert.ok(a >= 0, `missing: ${start}`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b >= 0, `missing end ${end} after ${start}`);
  return src.slice(a, b + end.length);
}

/** Code without comments, so prose never counts. */
function code(s: string): string {
  return s
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

function count(src: string, needle: string): number {
  return src.split(needle).length - 1;
}

const flat = (s: string) => s.replace(/\s+/g, " ").trim();

/** The `Message` component, without comments. */
const MESSAGE_FN = code(between(MESSAGE, "export function Message(", "\n}\n"));

/** The ordinary row: everything the accessor builds. */
const ORDINARY = between(MESSAGE_FN, "const ordinaryRow = () => (", "\n  );\n");

/** What `Message` returns, after the ordinary row. */
const RETURNED = MESSAGE_FN.slice(
  MESSAGE_FN.indexOf(
    "return (",
    MESSAGE_FN.indexOf(ORDINARY) + ORDINARY.length,
  ),
);

// ---- R1 ---------------------------------------------------------------------

test("R1: a marker row renders the marker line instead of the ordinary row", () => {
  assert.match(
    MESSAGE_FN,
    /const e2eeMarker = \(\) => encryptedRowMarker\(e2ee, props\.message\.id\);/,
  );
  assert.equal(count(code(MESSAGE), "encryptedRowMarker("), 1);
  // No read of the bridge's marker around the helper.
  assert.equal(count(code(MESSAGE), "rowMarker("), 0, "no direct read");

  // The component's one return is the dispatch, and the ordinary row is
  // its fallback only.
  assert.equal(count(MESSAGE_FN, "\n  return ("), 1, "one return");
  assert.match(
    flat(RETURNED),
    /^return \( <Show when=\{e2eeMarker\(\)\} fallback=\{ordinaryRow\(\)\}> \{\(kind\) => \( <E2EEMarkerRow kind=\{kind\(\)\} id=\{props\.message\.id\} createdAt=\{props\.message\.createdAt\} highlight=\{props\.highlight\} isLink=\{props\.isLink\} \/> \)\} <\/Show> \); \}$/,
  );
  assert.equal(count(MESSAGE_FN, "ordinaryRow()"), 1);
  assert.equal(count(code(MESSAGE), "<E2EEMarkerRow"), 1);

  // Everything with an action or a badge lives in the ordinary row only.
  for (const needle of [
    "<MessageContainer",
    "<MessageContextMenu",
    "<Reactions",
    "<CompositionMediaPicker",
    "isSuppressed",
    "t`Silent`",
  ]) {
    assert.equal(count(MESSAGE_FN, needle), 1, `${needle} in Message`);
    assert.ok(ORDINARY.includes(needle), `${needle} outside the ordinary row`);
  }
  assert.ok(
    ORDINARY.startsWith("const ordinaryRow = () => (\n    <MessageContext"),
  );
});

// ---- R2 ---------------------------------------------------------------------

// Re-pinned (Slice 2, item 5): the caption was `encryptedRowExpiry` only.
// Plain timed direct messages now get it from the server's deletion time,
// through `rowExpiry`, which reads the native store for an encrypted row
// and the server only for a plain row in a 1:1 DM that is not protected
// (its rule is run for real in disappearingRow.test.ts). Message.tsx feeds
// it the row's place from the channel type and the row's protected scope
// (`protectedRow()`, which counts the list's channel too), and reads
// neither deadline itself.
test("R2: the caption is for timed rows (encrypted, or a plain DM), under the files too", () => {
  assert.match(
    flat(MESSAGE_FN),
    /const disappearsAt = \(\) => rowExpiry\(e2ee, props\.message, \{ directMessage: props\.message\.channel\?\.type === "DirectMessage", protectedRow: protectedRow\(\), \}\);/,
  );
  assert.match(
    flat(MESSAGE_FN),
    /const protectedRow = \(\) => rowScope\(\) !== "open";/,
  );
  assert.equal(count(code(MESSAGE), "rowExpiry("), 1);
  assert.equal(count(code(MESSAGE), "encryptedRowExpiry("), 0, "via rowExpiry");
  assert.equal(count(code(MESSAGE), ".expiresAt("), 0, "no direct read");
  assert.equal(
    count(code(MESSAGE), "ephemeralExpiresAt"),
    0,
    "the server's time is read by rowExpiry only",
  );

  assert.equal(count(code(MESSAGE), "<DisappearsIn"), 1);
  assert.match(
    ORDINARY,
    /<Show when=\{disappearsAt\(\)\}>\s*\{\(at\) => <DisappearsIn expiresAt=\{at\(\)\} \/>\}\s*<\/Show>/,
  );

  // After every attachment kind (plain and encrypted) and embeds, so a
  // voice, video, camera or file row has it under its file.
  const caption = ORDINARY.indexOf("<Show when={disappearsAt()}>");
  for (const tag of ["<Attachment ", "<EncryptedAttachment", "<Embed "]) {
    const at = ORDINARY.indexOf(tag);
    assert.ok(at >= 0 && at < caption, `${tag} must come before the caption`);
  }
  // And not inside the editor or any body branch.
  const editor = ORDINARY.indexOf("<EditMessage");
  const bodyEnd = ORDINARY.indexOf("\n        </Switch>", editor);
  assert.ok(bodyEnd > 0 && caption > bodyEnd);
});

// ---- R3 ---------------------------------------------------------------------

test("R3: the marker line is contentless, without actions, at the row's time", () => {
  const src = code(MARKER);
  const fn = between(src, "export function E2EEMarkerRow(", "\n}\n");

  for (const re of [
    /MessageContext/,
    /contextMenu/,
    /MessageToolbar/,
    /Reactions/,
    /use:floating/,
    /isSuppressed|Silent/,
    /\.content\b|systemMessage|\.author\b|avatarURL|username\s*\?\?/,
    /props\.message\b/,
    /onClick|onPress/,
  ]) {
    assert.doesNotMatch(fn, re, `marker row must not ${re}`);
  }

  assert.match(fn, /timestamp=\{props\.createdAt\}/);
  assert.match(fn, /<Time format="calendar" value=\{props\.createdAt\} \/>/);
  assert.match(fn, /<div id=\{props\.id\} data-e2ee-marker=\{props\.kind\}>/);
  assert.match(fn, /\bcompact\b/);

  // The two lines, exact English sources, one per kind.
  assert.match(
    flat(fn),
    /props\.kind === "deleted" \? t`This message was deleted\.` : t`A message expired before it was shown\.`/,
  );
});

// ---- R4 ---------------------------------------------------------------------

test("R4: the caption strings are exact, with bare placeholders", () => {
  const src = code(CAPTION);
  const strings = [...src.matchAll(/\bt`([^`]*)`/g)].map((m) => m[1]);
  assert.deepEqual(strings, [
    "Disappears in ${hours} h ${minutes} min",
    "Disappears in ${minutes} min ${seconds} s",
    "Disappears in ${seconds} s",
    "Disappearing now",
  ]);

  assert.match(src, /const now = useSecondClock\(\);/);
  assert.doesNotMatch(src, /useMinuteClock/);
  assert.match(
    src,
    /createMemo\(\(\) => deletesInShort\(props\.expiresAt, now\(\)\)\)/,
  );
  assert.match(src, /title=\{exact\(\)\}/);
  assert.match(src, /dayjs\(props\.expiresAt\)\.format\("LL LTS"\)/);
  // Every kind of the seconds tier has a case.
  for (const kind of ["hours", "minutes", "seconds", "soon", "none"]) {
    assert.match(src, new RegExp(`case "${kind}":`), kind);
  }
});

// ---- R5 ---------------------------------------------------------------------

test("R5: a file that is no longer listed closes its viewer and stops playing", () => {
  const src = code(ATTACHMENT);
  const cleanup = between(src, "onCleanup(() => {", "\n  });\n");

  assert.match(
    cleanup,
    /if \(attachmentListed\(props\.e2ee\.attachmentsFor\(props\.messageId\), idx\)\) \{\s*return;\s*\}/,
  );
  assert.match(
    cleanup,
    /for \(const id of viewersShowing\(modals\.modals, url\(\)\)\) modals\.remove\(id\);/,
  );
  assert.match(
    cleanup,
    /media\.pause\(\);\s*media\.removeAttribute\("src"\);\s*media\.load\(\);/,
  );
  // The early return comes before anything is closed.
  assert.ok(cleanup.indexOf("return;") < cleanup.indexOf("media.pause()"));
  assert.ok(cleanup.indexOf("return;") < cleanup.indexOf("modals.remove("));

  // Both inline players hand their element over; the viewer it closes is
  // the one this component opens, keyed by the same URL.
  assert.equal(count(src, "ref={(element) => (media = element)}"), 2);
  assert.match(
    between(src, "<video", "/>"),
    /ref=\{\(element\) => \(media = element\)\}/,
  );
  assert.match(
    between(src, "<audio", "/>"),
    /ref=\{\(element\) => \(media = element\)\}/,
  );
  assert.match(between(src, 'type: "image_viewer",', "},"), /url: url\(\),/);
});

// ---- R6 ---------------------------------------------------------------------

test("R6: no styled() over an imported component", () => {
  for (const [name, src] of [
    ["Message.tsx", MESSAGE],
    ["E2EEMarkerRow.tsx", MARKER],
    ["DisappearsIn.tsx", CAPTION],
    ["EncryptedAttachment.tsx", ATTACHMENT],
  ] as const) {
    for (const m of src.matchAll(/\bstyled\(\s*([^\s,)]+)/g)) {
      assert.match(m[1], /^"[a-z0-9]+"$/, `${name}: styled(${m[1]})`);
    }
  }
});
