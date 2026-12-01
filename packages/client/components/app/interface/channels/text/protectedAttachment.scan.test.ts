// Source-scan spec for `ProtectedAttachment.tsx` (S3 lane F1i, plan 2.7,
// design 7.7.8 / 9.2). The component imports Solid, Panda and the bridge, so
// Node cannot load it; its decisions are in `protectedAttachmentView.ts`,
// which has its own spec. This pins how the component is wired:
//
//  A1  lazy: one fetch call, reached from the on-screen effect and the
//      button only; nothing makes a file visible but the observer;
//  A2  bytes never enter JS: no fetch, buffer, blob, object URL or canvas,
//      and no clipboard copy;
//  A3  never the red marker: no error colors, red glyph or message marker,
//      and the tones are styled without them;
//  A4  Save only behind `canSave` (never on Android or iOS), every time, the
//      picture viewer's button included (F1m);
//  A5  fed from the decrypted view and F1d's store: no server field of the
//      row, never `_meta`, one store read;
//  A6  a preview that fails to load becomes the file row, for all three
//      players, and asks for a re-check at most once;
//  A7  files are keyed by their own index and capped by the pure module;
//  A8  names are text: the stripped name everywhere, isolated;
//  A9  no `styled()` over an imported component, `use:floating` on native
//      elements only, no barrel of this folder's own package.
//
// Run: node --conditions=browser --test \
//   components/app/interface/channels/text/protectedAttachment.scan.test.ts
// `PROTECTED_ATTACHMENT_TSX=<path>` / `PROTECTED_VIEWER_TSX=<path>` scan
// another copy (named controls).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const SRC = readFileSync(
  process.env.PROTECTED_ATTACHMENT_TSX ||
    new URL("./ProtectedAttachment.tsx", import.meta.url),
  "utf8",
);
const VIEW = readFileSync(
  new URL("./protectedAttachmentView.ts", import.meta.url),
  "utf8",
);
const VIEWER_SRC = readFileSync(
  process.env.PROTECTED_VIEWER_TSX ||
    new URL("../../../../modal/modals/ImageViewer.tsx", import.meta.url),
  "utf8",
);
const MODAL_TYPES_SRC = readFileSync(
  new URL("../../../../modal/types.ts", import.meta.url),
  "utf8",
);

/** Code without comments, so prose never counts. */
function code(s: string): string {
  return s
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1");
}

const CODE = code(SRC);
const VIEWER = code(VIEWER_SRC);
const MODAL_TYPES = code(MODAL_TYPES_SRC);

const count = (needle: string, src = CODE) => src.split(needle).length - 1;

function between(src: string, start: string, end: string): string {
  const a = src.indexOf(start);
  assert.ok(a >= 0, `missing: ${start}`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b >= 0, `missing end ${end} after ${start}`);
  return src.slice(a, b + end.length);
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

test("A1: a file is fetched on screen once, or when asked, and no other way", () => {
  assert.equal(count("fetchProtectedAttachment("), 1);
  const download = between(CODE, "async function download() {", "\n  }\n");
  assert.ok(download.includes("bridge.fetchProtectedAttachment("));
  assert.match(
    download,
    /if \(!bridge \|\| held\(\) \|\| !canFetch\(\)\) return;/,
  );
  assert.match(download, /setTried\(true\);\s+setWork\(\{ kind: "busy" \}\);/);

  // Its callers: the effect and the button; the other two are the icon.
  assert.equal((CODE.match(/\bdownload\b(?!")/g) ?? []).length, 5);
  assert.equal(count("void untrack(download)"), 1);
  assert.equal(count("onClick={() => void download()}"), 1);
  assert.equal(count("async function download()"), 1);
  assert.equal(count("<Symbol>download</Symbol>"), 2);

  const effect = between(CODE, "const wanted = autoFetchWanted({", "});");
  assert.equal(
    squash(effect),
    "const wanted = autoFetchWanted({ state: state(), available: props.available, visible: visible(), tried: tried(), });",
  );
  assert.match(CODE, /if \(wanted\) void untrack\(download\);/);

  // Visible only from an observer entry that intersects.
  assert.match(CODE, /const \[visible, setVisible\] = createSignal\(false\);/);
  assert.equal(count("setVisible("), 1);
  assert.match(
    CODE,
    /if \(entries\.some\(\(e\) => e\.isIntersecting\)\) setVisible\(true\);/,
  );
  // The owning window's observer (chat windows); without one, not visible.
  assert.match(CODE, /const view = el\.ownerDocument\.defaultView;/);
  assert.match(CODE, /new view\.IntersectionObserver\(/);
  assert.doesNotMatch(CODE, /onMount\(|createResource\(/);
});

test("A2: bytes never enter JS", () => {
  for (const [file, src] of [
    ["ProtectedAttachment.tsx", CODE],
    ["protectedAttachmentView.ts", code(VIEW)],
  ]) {
    for (const re of [
      /\barrayBuffer\b/i,
      /\bblob\b/i,
      /\bfetch\s*\(/,
      /XMLHttpRequest/,
      /FileReader/,
      /Uint8Array/,
      /ReadableStream/,
      /ObjectURL/,
      /\bcanvas\b|drawImage|toDataURL|ImageBitmap/i,
      /base64|atob|btoa/i,
      /captureStream|AudioContext/,
      /navigator\.clipboard|ClipboardItem|copyImageToClipboard/,
      /\.invoke\(|e2ee_text_/,
      /\bdownload=/,
    ]) {
      assert.doesNotMatch(src, re, `${file}: ${re}`);
    }
  }
  // The viewer gets the shell's URL and no copy action; the menu's copy slot
  // is off.
  assert.doesNotMatch(CODE, /onCopyImage/);
  assert.equal(count("copyImage"), 1);
  assert.match(CODE, /isImage: false,\s+copyImage: \(\) => undefined,/);
  // Every src is the bridge's render URL.
  const srcs = [...CODE.matchAll(/\bsrc=\{([^}]*)\}/g)].map((m) => m[1]);
  assert.deepEqual(srcs, ["src()", "src()", "src()"]);
  assert.equal(count("protectedAttachmentUrl("), 1);
});

test("A3: a failed file is never the red marker", () => {
  assert.doesNotMatch(CODE, /ProtectedMessageMarker|markerCopy|markerTone/);
  assert.doesNotMatch(CODE, /data-error|gpp_bad|gpp_maybe/);
  assert.doesNotMatch(CODE, /error-container|sys-color-error|protected-alert/);
  assert.doesNotMatch(CODE, /\bred\b|crimson|tomato|#f{1,2}0{2,4}\b/i);
  const tones = between(CODE, "tone: {", "\n    },\n");
  assert.deepEqual(
    [...tones.matchAll(/^ {6}(\w+): \{/gm)].map((m) => m[1]),
    ["card", "quiet", "problem"],
  );
  // What is shown is the refusal's copy or the state's copy, nothing else.
  const hint = between(CODE, "const hint = () => {", "\n  };\n");
  assert.equal(
    squash(hint),
    'const hint = () => { const refused = refusal(); if (refused && (refused.retryAt === null || held())) { return noticeCopy(refused.notice, refused.max); } if (broken() && state() === "ready" && !canSave()) { return fileStateCopy("failed"); } return fileStateCopy(state()); };',
  );
});

test("A4: Save shows behind canSave only", () => {
  const canSave = between(CODE, "const canSave = () =>", "});");
  assert.equal(
    squash(canSave),
    "const canSave = () => saveOffered({ state: state(), available: props.available, mobileShell, });",
  );
  assert.match(CODE, /const mobileShell = Capacitor\.isNativePlatform\(\);/);
  const save = between(CODE, "async function save() {", "\n  }\n");
  assert.match(save, /if \(!bridge \|\| saving \|\| !canSave\(\)\) return;/);
  assert.equal(count("exportProtectedAttachment("), 1);

  // Each control that saves sits directly in its own canSave() Show.
  const shows = [...CODE.matchAll(/<Show when=\{canSave\(\)\}>\s*<(\w+)/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(shows, [
    "CardAction",
    "MediaSaveButton",
    "MediaSaveButton",
    "CardAction",
  ]);
  assert.equal(count("<MediaSaveButton"), 2);
  assert.equal(count("<CardAction"), 3, "two saves and the download");
  assert.equal(count("aria-label={t`Save`}"), 2);
  // `void save()`: those four, the viewer's and the menu's.
  assert.equal(count("void save()"), 6);
  // F1m: the viewer opens on every shell, with a save only with a save.
  assert.match(
    squash(CODE),
    /onClick=\{\(\) => \{ openModal\(\{ type: "image_viewer", encrypted: \{ url: src\(\), filename: name\(\), humanReadableSize: humanSize\(\), onSave: canSave\(\) \? \(\) => void save\(\) : undefined, \}, \}\); \}\}/,
  );
  // ...and it has no save button without one: the download glyph of an
  // encrypted picture is in exactly the Show over its onSave.
  const viewer = squash(VIEWER);
  assert.equal(viewer.split("onSave").length - 1, 2);
  assert.ok(
    viewer.includes(
      "<Show when={props.encrypted?.onSave}> " +
        "<IconButton onPress={() => props.encrypted?.onSave?.()}> " +
        "<Symbol>download</Symbol> </IconButton> </Show>",
    ),
  );
  assert.equal(viewer.split("<Symbol>download</Symbol>").length - 1, 2);
  assert.match(
    squash(MODAL_TYPES),
    /encrypted\?: \{ url: string; filename: string; humanReadableSize: string; onSave\?: \(\) => void;/,
  );
  // The menu offers a save only with a save.
  assert.match(
    squash(CODE),
    /encryptedFile=\{ canSave\(\) \? \{ isImage: false, copyImage: \(\) => undefined, save: \(\) => void save\(\), \} : undefined \}/,
  );
});

test("A5: fed from the decrypted view and the file state store only", () => {
  assert.doesNotMatch(
    CODE,
    /\.(attachments|embeds|content|encrypted|blobIds|systemMessage)\b/,
  );
  assert.doesNotMatch(CODE, /attachmentsFor|attachmentUrl\(|attachmentSave/);
  assert.doesNotMatch(CODE, /_meta\b|protectedAttachmentMeta/);
  // The row itself only goes to the context menu.
  const uses = [...CODE.matchAll(/props\.message\b(?!I)/g)];
  assert.equal(uses.length, 2, "the list's pass-through and the menu");
  assert.match(
    squash(CODE),
    /protectedFileStates\.get\( props\.channelId, props\.messageId, props\.meta\.idx, \) \?\? props\.meta/,
  );
  assert.equal(count("protectedFileStates.get("), 1);
  assert.equal(count("protectedFileStates.fetched("), 1);
  assert.equal(count("protectedFileStates.subscribe("), 1);
  assert.equal(count("protectedFileStates.recheck("), 1);
  assert.match(
    squash(CODE),
    /const state = createMemo\(\(\) => shownState\(\{ file: file\(\), work: work\(\), mobileShell \}\), \);/,
  );
  assert.match(
    CODE,
    /const rows = createMemo\(\(\) => protectedFileRows\(props\.view\.files\)\);/,
  );
  assert.equal(count("props.view"), 2, "the rows and the mode");
});

test("A6: a preview that fails to load is the file row, and one re-check", () => {
  for (const tag of ["img", "video", "audio"]) {
    const el = between(CODE, `<${tag}\n`, "/>");
    assert.match(el, /onError=\{previewFailed\}/, tag);
    assert.match(el, /src=\{src\(\)\}/, tag);
    assert.equal(count(`<${tag}\n`), 1, tag);
  }
  assert.equal(count("onError="), 3);
  const failed = between(CODE, "function previewFailed() {", "\n  }\n");
  assert.equal(
    squash(failed),
    "function previewFailed() { setBroken(true); if (rechecked) return; rechecked = true; recheck(); }",
  );
  // A broken preview is no preview; the fallback of the Switch is the row.
  assert.match(
    squash(CODE),
    /return src !== undefined && kind !== null && !broken\(\) \? \{ src, kind \} : undefined;/,
  );
  assert.match(squash(CODE), /<Switch fallback=\{ <FileCard tone=\{tone\(\)\}/);
  const urls = between(CODE, "const url = createMemo(() =>", "\n  );\n");
  assert.match(
    squash(urls),
    /state\(\) === "ready" && props\.available === true \?/,
  );
});

test("A7: one row per file, keyed by its index", () => {
  assert.match(
    CODE,
    /const indexes = createMemo\(\(\) => rows\(\)\.map\(\(f\) => f\.idx\)\);/,
  );
  assert.match(CODE, /<For each=\{indexes\(\)\}>/);
  assert.equal(count("<For "), 1);
  assert.equal(count("<ProtectedAttachment\n"), 1);
  assert.match(code(VIEW), /const MAX_PROTECTED_FILE_ROWS = 5;/);
  assert.match(
    code(VIEW),
    /if \(out\.length === MAX_PROTECTED_FILE_ROWS\) break;/,
  );
  // Where nothing can be listed, the caller's note.
  assert.match(
    squash(CODE),
    /<Show when=\{protectedFilesMode\(props\.view, available\(\)\) === "files"\} fallback=\{props\.fallback\} >/,
  );
  // Unknown until the bridge answers; a refusal to answer is "no".
  assert.match(CODE, /createSignal<boolean \| null>\(null\)/);
  assert.match(CODE, /\(ok\) => live && setAvailable\(ok === true\),/);
  assert.match(CODE, /\(\) => live && setAvailable\(false\),/);
});

test("A8: names are text, stripped and isolated", () => {
  assert.equal(count("props.meta.name"), 1);
  assert.match(
    CODE,
    /const name = \(\) => protectedFileName\(props\.meta\.name\);/,
  );
  assert.equal(count('<FileName dir="auto">{name()}</FileName>'), 2);
  assert.equal(count("name()"), 4, "two rows, the alt text, the viewer");
  assert.match(CODE, /unicodeBidi: "isolate"/);
  assert.doesNotMatch(CODE, /innerHTML|Markdown|href=/);
});

test("A9: string tags, native elements for use:floating, no own barrel", () => {
  for (const m of SRC.matchAll(/\bstyled\(\s*([^\s,)]+)/g)) {
    assert.match(m[1], /^"[a-z0-9]+"$/, `styled(${m[1]})`);
  }
  const floats = [
    ...CODE.matchAll(/<([A-Za-z]+)\n(?:(?!\/>)[\s\S])*?use:floating/g),
  ];
  assert.equal(count("use:floating"), 3);
  for (const m of floats) {
    const tags = [...m[0].matchAll(/<([A-Za-z]+)\s/g)].map((t) => t[1]);
    assert.match(tags[tags.length - 1], /^(img|video|audio)$/);
  }
  assert.doesNotMatch(SRC, /from "@revolt\/(app|ui)"/);
});
