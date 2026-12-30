// An outbox row with large encrypted files: its phase and percent while
// uploading with Cancel, and "Upload paused" with why, Resume and Discard,
// each wired to the outbox's own action. Failed rows as before.
// DraftMessage.tsx needs Solid and the client context, so it is read as
// text; the progress sum itself is spec'd in draftUploadView.test.ts.
//
// Run: node --test --conditions=browser \
//   components/app/interface/channels/text/draftMessageUpload.scan.test.ts
// Declared test count: 6.
// Named control: DRAFT_MESSAGE_UPLOAD_TSX (another DraftMessage.tsx, absolute).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const ROW = readFileSync(
  process.env.DRAFT_MESSAGE_UPLOAD_TSX ||
    new URL("./DraftMessage.tsx", import.meta.url),
  "utf8",
);

/** The row before large uploads, pinned (main a95b8d92) */
const BASE = execFileSync(
  "git",
  [
    "show",
    "a95b8d92:packages/client/components/app/interface/channels/text/DraftMessage.tsx",
  ],
  { cwd: new URL(".", import.meta.url), encoding: "utf8" },
);

const flat = (s: string) =>
  s
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();

/** Index just past the brace closing the one at `open` (strings skipped) */
function closeOf(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      i = src.indexOf("\n", i);
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i = src.indexOf("*/", i + 2) + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < src.length && src[i] !== c; i++) {
        if (src[i] === "\\") i++;
      }
      continue;
    }
    if (c === "{") depth++;
    if (c === "}" && --depth === 0) return i + 1;
  }
  assert.fail("unbalanced braces");
}

/** The `when` of every `<Show>` around `at`, innermost first */
function showsAround(src: string, at: number): string[] {
  const stack: string[] = [];
  const tags = /<Show\b|<\/Show>/g;
  for (let m = tags.exec(src); m && m.index < at; m = tags.exec(src)) {
    if (m[0] === "</Show>") {
      stack.pop();
      continue;
    }
    const when = src.indexOf("when={", m.index);
    const end = closeOf(src, when + 5);
    stack.push(flat(src.slice(when + 6, end - 1)));
    // A self-closing <Show ... /> opens nothing
    const close = src.indexOf(">", end);
    if (src[close - 1] === "/") stack.pop();
    tags.lastIndex = close;
  }
  return stack.reverse();
}

/** The one place `needle` is, or a failure naming it */
function onlyAt(src: string, needle: string): number {
  const at = src.indexOf(needle);
  assert.ok(at >= 0, `missing: ${needle}`);
  assert.equal(src.indexOf(needle, at + 1), -1, `twice: ${needle}`);
  return at;
}

/**
 * A function, or an arrow with a block body, from `header` to its closing
 * brace (the first brace after `header` opens it)
 */
function body(src: string, header: string): string {
  const at = onlyAt(src, header);
  return flat(src.slice(at, closeOf(src, src.indexOf("{", at))));
}

/** A statement (an expression-bodied arrow) from `header` to its `;` */
function statement(src: string, header: string): string {
  const at = onlyAt(src, header);
  return flat(src.slice(at, src.indexOf(";\n", at) + 1));
}

/** A `<Show>` block from its opener to its matching close */
function block(src: string, opener: string): string {
  return blockAt(src, onlyAt(src, opener));
}

/** The `<Show>` block opening at `at` */
function blockAt(src: string, at: number): string {
  let depth = 0;
  const tags = /<Show\b|<\/Show>/g;
  tags.lastIndex = at;
  for (let m = tags.exec(src); m; m = tags.exec(src)) {
    depth += m[0] === "</Show>" ? -1 : 1;
    if (depth === 0) return flat(src.slice(at, m.index + 7));
  }
  assert.fail(`unclosed Show at ${at}`);
}

test("the states are the outbox's own statuses", () => {
  const code = flat(ROW);
  assert.ok(
    code.includes(
      'const uploading = () => props.draft.status === "uploading";',
    ),
  );
  assert.ok(
    code.includes('const paused = () => props.draft.status === "paused";'),
  );
});

test("uploading: phase and percent from the summed native progress", () => {
  const items = body(ROW, "function largeItems(");
  assert.ok(items.includes("const id = largeIdsOf([ids[index]])[0];"));
  assert.ok(
    items.includes(
      "const native = id === undefined ? undefined : uploadProgressOf(id);",
    ),
  );
  // Before native has an id, or once it ended: the file's own figure
  assert.ok(items.includes("done: size * file.uploadProgress[0](),"));
  assert.ok(
    items.includes(
      "if (id === undefined && size <= LEGACY_ONE_SHOT) continue;",
    ),
    "small files take no part",
  );

  const words = body(ROW, "const uploadText = () =>");
  assert.ok(
    words.includes("const { phase, percent } = draftUploadView(largeItems());"),
  );
  for (const copy of [
    'if (phase === "uploading") { return percent === null ? t`Uploading…` : t`Uploading… ${percent}%`; }',
    "return percent === null ? t`Preparing…` : t`Preparing… ${percent}%`;",
  ]) {
    assert.ok(words.includes(copy), copy);
  }
  assert.deepEqual(showsAround(ROW, onlyAt(ROW, "{uploadText()}")), [
    "uploading()",
  ]);
});

test("Cancel only while uploading, wired to cancelUpload", () => {
  const at = onlyAt(ROW, "onClick={cancelUpload}");
  assert.deepEqual(showsAround(ROW, at), ["props.draft.mid", "uploading()"]);
  assert.ok(
    statement(ROW, "const cancelUpload = () =>").includes(
      "(mid) => state.draft.cancelUpload(mid),",
    ),
  );
  // Nothing else on the row reaches it
  assert.equal(flat(ROW).split("state.draft.cancelUpload(").length, 2);
});

test("paused: label, reason, resumable, then Resume and Discard", () => {
  const paused = block(ROW, "<Show when={paused()}>");
  const order = [
    '<Text class="label">{uploadPausedCopy()}</Text>',
    '<Show when={pauseReasonOf(props.draft.pauseReason)}> {(reason) => <Text class="label">{uploadPauseCopy(reason())}</Text>} </Show>',
    '<Text class="label">{uploadResumableCopy()}</Text>',
    "onClick={resumeUpload} > <Trans>Resume</Trans> </button>",
    "onClick={discardUpload} > <Trans>Discard</Trans> </button>",
  ];
  let last = -1;
  for (const part of order) {
    const at = paused.indexOf(part);
    assert.ok(at > last, `in order: ${part}`);
    last = at;
  }
  for (const click of ["onClick={resumeUpload}", "onClick={discardUpload}"]) {
    assert.deepEqual(showsAround(ROW, onlyAt(ROW, click)), [
      "props.draft.mid",
      "paused()",
    ]);
  }
  assert.ok(
    body(ROW, "function resumeUpload(").includes(
      "state.draft.resumeUpload(mid).catch(",
    ),
  );
  assert.ok(
    statement(ROW, "const discardUpload = () =>").includes(
      "(mid) => state.draft.discardUpload(mid),",
    ),
  );
  assert.equal(flat(ROW).split("state.draft.resumeUpload(").length, 2);
  assert.equal(flat(ROW).split("state.draft.discardUpload(").length, 2);
});

test("native buttons with class names, never a styled component", () => {
  const buttons = ROW.match(/<button\b[^>]*>/g) ?? [];
  // Cancel, Resume, Discard, the way to a channel's recovery, and Retry on a
  // message that waited for one.
  assert.equal(buttons.length, 5);
  for (const button of buttons) {
    assert.ok(button.includes('type="button"'), button);
    assert.ok(button.includes("class={uploadButton}"), button);
    assert.ok(button.includes("disabled={busy()}"), button);
  }
  assert.doesNotMatch(ROW, /styled\(\s*[^"'\s]/, "styled(Component) blanks");
  assert.doesNotMatch(ROW, /use:floating/);
});

test("failed rows say what they said before", () => {
  assert.equal(
    block(
      ROW,
      '<Show when={props.draft.status === "failed" && props.draft.error}>',
    ),
    block(
      BASE,
      '<Show when={props.draft.status === "failed" && props.draft.error}>',
    ),
  );
  const notice = (src: string) =>
    blockAt(
      src,
      src.lastIndexOf(
        "<Show",
        onlyAt(
          src,
          'when={props.draft.status === "failed" && props.draft.protectedNotice}',
        ),
      ),
    );
  // Two things were added: which storage is full depends on the server, and
  // the owner has words of their own
  const before = "noticeCopy(kind(), props.draft.protectedNoticeMax ?? null)";
  assert.equal(notice(BASE).split(before).length, 2);
  assert.equal(
    notice(ROW),
    notice(BASE).replace(
      before,
      "noticeCopy( kind(), props.draft.protectedNoticeMax ?? null, null, null, " +
        "{ sharedPool: props.channel.inPinnedServer, ownerUser: ownerUser(), }, )",
    ),
  );
  // Its stamp and colour
  const code = flat(ROW);
  assert.ok(
    code.includes(
      ') : props.draft.status === "failed" ? ( <Trans>Failed to send</Trans> ) : (',
    ),
  );
  assert.ok(
    code.includes(
      'sendStatus={ props.draft.status === "sending" || uploading() || paused() || waiting() ? "sending" : "failed" }',
    ),
  );
  // Its stored errors: the base mapping with one line added, a large file
  // the engine lost, in R-G's words, matched by the constant
  const lost =
    'if (stored === LARGE_UPLOAD_LOST_SEND_ERROR) return uploadFailCopy("gone"); ';
  const after = body(ROW, "function sendErrorText(");
  assert.equal(after.split(lost).length, 2, "mapped once");
  assert.equal(after.replace(lost, ""), body(BASE, "function sendErrorText("));
});
