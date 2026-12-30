// Source-scan spec for the Protected channel composer (W4 lane C4, plan D9c,
// D11, D17; design 9.1). `Composition.tsx` and `MessageBox.tsx` cannot load
// under Node (Solid, lingui, stoat.js), so this reads them as text and pins:
//
//  P1  the protected guard is the FIRST statement of `sendMessage` and only
//      hands off to `sendProtectedMessage` (before `/roll`, game lookups,
//      `/softres` and bot slash commands);
//  P2  `sendProtectedMessage` sends the draft through `sendDraft` only, needs
//      the `enabled` composer, and shows refusals through
//      `protectedNoticeForError` / `errorUiCopy`, never `.message`;
//  P3  the paste and drop collectors are inactive on a protected channel,
//      unless its file policy says yes (S3 F1g: `protectedHides` asks
//      `canAttach` through `attachOpen`, and nothing else opens them);
//  P4  every forbidden action (attach, camera, voice message, dice, GIF,
//      stickers, polls, soft-reserve, timelock, schedule, disappearing
//      timer, slash commands) is gated by the protected predicate;
//  P5  the predicate is declared before the eagerly evaluated memos (TDZ);
//      the composer is disabled while the shield loads (fail closed);
//  P6  MessageBox has a `protected` tone in BOTH variant records and keeps
//      its `never` exhaustiveness check.
//  F1g (S3) the file policy: one `canAttach` behind the control, the paste,
//      the drop, the pickers, the adding and the sending; the advert's limit,
//      never the plaintext one; the functions themselves are cut out,
//      type-stripped and RUN against the real `canAttach`.
//  F1m (S3) the storage reading behind that policy: when it is asked for, that
//      it refuses, that no failure of it does; the carousel's divider.
//  FR-C (S3 fix round): the capability effect is RUN over the real solid-js;
//      the failed row's menu (Retry asks the file policy first; Cancel while
//      the files upload) is cut out and RUN the same way as the composer.
//  F4  (W4d) the D10 `maybeUnsent` view flag renders a dismissible notice,
//      in every shield state, dismissed per channel for the session.
//  U4  (S2 W4-3) the composer rule in Composition.tsx's
//      `// protected-pure:begin` .. `// protected-pure:end` region (no
//      runtime imports) is cut out, type-stripped with Node's own stripper
//      and RUN against the real `explainShield` / `shieldPresentation`:
//      capacity (D35) and client_outdated (OR-4) hide the composer behind
//      their notice; the input exists only in `protected`; Review is
//      offered only on F1 `reviewOffered === true` (OR-10); Review opens
//      the D41 owner-review modal and the composer never calls
//      `confirmOwnerChange` itself.
//  R2  the encrypted send limit: `attachmentSizeLimit` per send mode (the
//      engine's limit for encrypt/blocked, the smaller of the two for the
//      modes that may go either way and an unread mode on an opted-in
//      device); `sendLimit` follows `subscribeSendLimit`; a picker open asks
//      again only when stale, only through the bridge's `fetchUploadLimits`;
//      a timed message carries no file above 90 MB; a protected file in the
//      band with no channel route is refused in its own words.
//
// Run: node --test --conditions=browser \
//   src/interface/channels/text/protectedComposer.scan.test.ts
// `PROTECTED_COMPOSER_TSX=<path>` / `PROTECTED_MESSAGEBOX_TSX=<path>` /
// `PROTECTED_CAROUSEL_TSX=<path>` / `PROTECTED_MENU_TSX=<path>` scan
// another copy (named controls C-C4a/b/c, W4d C-F4, S2 W4-3 ctl/U4).

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  createEffect,
  createRoot,
  createSignal,
  from,
  onCleanup,
  untrack,
} from "solid-js";

import {
  canAttach,
  protectedSendSizeRefusal,
} from "../../../../components/client/protectedAttachmentPolicy.ts";
import {
  type ProtectedComposerMode,
  type ProtectedNoticeKind,
  type ProtectedShieldState,
  type ShieldInputs,
  explainShield,
  PROTECTED_SHIELD_STATES,
  protectedActionsBlocked,
  shieldPresentation,
} from "../../../../components/client/protectedShield.ts";
import {
  isStorageRefusal,
  ProtectedStorageReadings,
} from "../../../../components/client/protectedStorageMeter.ts";
import type {
  ProtectedChannelView,
  TextChannelState,
} from "../../../../components/client/protectedTextTypes.ts";
import {
  encryptedLimit,
  primeSendLimit,
  refreshSendLimitIfStale,
  resetSendLimit,
  SEND_LIMIT_MAX_AGE_MS,
  subscribeSendLimit,
} from "../../../../components/common/lib/e2eeSendLimit.ts";
import {
  E2EE_CHUNKED_THRESHOLD,
  isChunkedSize,
  LEGACY_ONE_SHOT,
} from "../../../../components/common/lib/e2eeSizes.ts";

const COMPOSITION = readFileSync(
  process.env.PROTECTED_COMPOSER_TSX ||
    new URL("./Composition.tsx", import.meta.url),
  "utf8",
);
const MESSAGE_BOX = readFileSync(
  process.env.PROTECTED_MESSAGEBOX_TSX ||
    new URL(
      "../../../../components/ui/components/features/messaging/composition/MessageBox.tsx",
      import.meta.url,
    ),
  "utf8",
);

const CAROUSEL = readFileSync(
  process.env.PROTECTED_CAROUSEL_TSX ||
    new URL(
      "../../../../components/ui/components/features/messaging/composition/FileCarousel.tsx",
      import.meta.url,
    ),
  "utf8",
);

const MENU = readFileSync(
  process.env.PROTECTED_MENU_TSX ||
    new URL(
      "../../../../components/app/menus/DraftMessageContextMenu.tsx",
      import.meta.url,
    ),
  "utf8",
);

// ---- Source helpers ---------------------------------------------------------

/**
 * Index just past the closer matching the opener at `open`, skipping
 * strings, template literals and comments (good enough for these files).
 */
function matchPair(src: string, open: number, a = "{", b = "}"): number {
  assert.equal(src[open], a, `matchPair: not at ${a}`);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      i = src.indexOf("\n", i);
      if (i < 0) return src.length;
      continue;
    }
    if (c === "/" && n === "*") {
      i = src.indexOf("*/", i + 2) + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < src.length && src[i] !== c; i++) {
        if (src[i] === "\\") i++;
      }
      continue;
    }
    if (c === a) depth++;
    if (c === b) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  assert.fail(`matchPair: unbalanced ${a}${b}`);
}

/**
 * Body (between the braces) of the function whose header starts with
 * `header`: past its parameter list, so a typed `props: { … }` is skipped.
 */
function functionBody(src: string, header: string): string {
  const at = src.indexOf(header);
  assert.ok(at >= 0, `missing ${header}`);
  const params = src.indexOf("(", at);
  const open = src.indexOf("{", matchPair(src, params, "(", ")"));
  return src.slice(open + 1, matchPair(src, open) - 1);
}

/** Argument list of the first `createMemo(` after `const <name> =`. */
function memoBody(src: string, name: string): string {
  const at = src.indexOf(`const ${name} = createMemo`);
  assert.ok(at >= 0, `missing memo ${name}`);
  const open = src.indexOf("(", at);
  return src.slice(open + 1, matchPair(src, open, "(", ")") - 1);
}

/** Drop comments and collapse whitespace. */
function code(s: string): string {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The `when={...}` conditions of every `<Show>` / `<Match>` enclosing
 * `at`, nearest first.
 */
function enclosingConditions(src: string, at: number): string[] {
  const tag = /<\/?(Show|Match)\b/g;
  const tags: { index: number; close: boolean }[] = [];
  for (const m of src.slice(0, at).matchAll(tag)) {
    tags.push({ index: m.index!, close: m[0].startsWith("</") });
  }
  const out: string[] = [];
  let depth = 0;
  for (let k = tags.length - 1; k >= 0; k--) {
    if (tags[k].close) {
      depth++;
      continue;
    }
    if (depth > 0) {
      depth--;
      continue;
    }
    const when = src.indexOf("when={", tags[k].index);
    const open = when + "when=".length;
    out.push(code(src.slice(open + 1, matchPair(src, open) - 1)));
  }
  return out;
}

/** Assert the UI at `marker` sits under a condition matching `gate`. */
function assertGated(marker: string, gate: RegExp) {
  const at = COMPOSITION.indexOf(marker);
  assert.ok(at >= 0, `missing marker ${marker}`);
  const conditions = enclosingConditions(COMPOSITION, at);
  assert.ok(
    conditions.some((c) => gate.test(c)),
    `${marker} is not gated by ${gate}; enclosing: ${JSON.stringify(conditions)}`,
  );
}

const SEND_MESSAGE = functionBody(
  COMPOSITION,
  "async function sendMessage(useContent?: unknown) {",
);
const SEND_PROTECTED = functionBody(
  COMPOSITION,
  "async function sendProtectedMessage(useContent: unknown) {",
);
const ERROR_TEXT = functionBody(
  COMPOSITION,
  "function protectedSendErrorText(",
);
const ERROR_UI = functionBody(COMPOSITION, "function protectedSendErrorUi(");

// ---- P1 ---------------------------------------------------------------------

test("P1 the protected guard is the first statement of sendMessage", () => {
  const body = code(SEND_MESSAGE);
  const guard = "if (client().isProtectedChannel(props.channel.id)) {";
  assert.ok(
    body.startsWith(guard),
    `first statement is not the guard: ${body.slice(0, 120)}`,
  );
  const guardAt = SEND_MESSAGE.indexOf(guard);
  const blockOpen = guardAt + guard.length - 1;
  const block = SEND_MESSAGE.slice(
    blockOpen,
    matchPair(SEND_MESSAGE, blockOpen),
  );
  assert.equal(
    code(block),
    "{ return sendProtectedMessage(useContent); }",
    "the guard must only hand off to sendProtectedMessage",
  );
  // Re-pinned (Slice 2, lane s2_fe): "disappearAllowed()" named the send
  // path's only timer read, the tab scheduler's arming line. The scheduler
  // is deleted (the server deletes a plain timed message), and the timer is
  // now read in the send path as the draft's pick; that read, and the stop
  // for a pick that cannot be carried, come after the guard. The memo's own
  // pins (P4, P5) are unchanged.
  for (const later of [
    "/^\\/roll(\\s|$)/i",
    "parseGameCommand(",
    "/^\\/softres(\\s|$)/i",
    "sendInteraction(",
    "stopForBlockedTimer()",
    "const chosenTimer = state.draft.draftTimer(props.channel.id);",
    "state.draft.sendDraft(",
  ]) {
    const at = SEND_MESSAGE.indexOf(later);
    assert.ok(at > guardAt, `${later} must come after the guard`);
  }
});

// ---- P2 ---------------------------------------------------------------------

test("P2 the protected path sends the draft only, through sendDraft", () => {
  const body = code(SEND_PROTECTED);
  assert.ok(
    body.startsWith('if (protectedComposer() !== "enabled") return;'),
    "sendProtectedMessage must first require the enabled composer",
  );
  assert.ok(
    body.includes(
      "const channel = props.channel; const notice = protectedNotice(); " +
        "try { await state.draft.sendDraft(client(), channel); }",
    ),
    "FE-L7: the channel and its notice are taken before the send",
  );
  for (const forbidden of [
    "sendRoll(",
    "runGameCommand(",
    "parseGameCommand(",
    "sendInteraction(",
    "create_softres",
    "disappear",
    ".sendMessage(",
    "sendModeNow",
    "addFile(",
  ]) {
    assert.ok(!body.includes(forbidden), `protected path calls ${forbidden}`);
  }
  // a picker string is refused, never sent
  assert.match(
    body,
    /if \(typeof useContent === "string"\) \{ openModal\(\{[^}]*\}\); return; \}/,
  );
});

test("P2 refusals go through protectedNoticeForError, never .message", () => {
  for (const [name, body] of [
    ["sendProtectedMessage", SEND_PROTECTED],
    ["protectedSendErrorText", ERROR_TEXT],
    ["protectedSendErrorUi", ERROR_UI],
  ] as const) {
    assert.ok(!/\.message\b/.test(code(body)), `${name} reads .message`);
  }
  const send = code(SEND_PROTECTED);
  assert.match(
    send,
    /catch \(error\) \{ storageCalledFull\(channel\.id, error\); noteProtTankRefusal\(client\(\), channel\.id, error\); if \(waitsForRecovery\(error\)\) return; openModal\(\{ type: "error2", error: new Error\( protectedSendErrorText\(error, notice, files\.length > 0, channel\), \), \}\); \}/,
  );
  assert.equal(
    (send.match(/protectedNotice\(\)/g) ?? []).length,
    1,
    "FE-L7: never read again after the send",
  );
  assert.ok(
    !code(ERROR_TEXT).includes("protectedNotice()"),
    "nor for its copy",
  );
  const text = code(ERROR_TEXT);
  assert.ok(
    text.includes("isProtectedSendError(error) ? error.failure : error"),
  );
  // C5's bare files refusal gets the files copy, before the mapping
  assert.ok(
    text.includes(
      "if (isFilesRefusal(cause)) return composerCopy.filesRefused();",
    ),
  );
  const files = code(functionBody(COMPOSITION, "function isFilesRefusal("));
  for (const field of ["attachments", "e2eeAttachments", "protectedFiles"]) {
    assert.ok(files.includes(`field === "${field}"`), field);
  }
  assert.ok(!/\.message\b/.test(files), "isFilesRefusal reads .message");
  // The words that depend on the channel's server first, then the general ones
  assert.ok(
    text.includes(
      "const ui = protectedSendErrorUi(cause, notice, files); " +
        "const snapshot = serverSnapshot(channel); return ( " +
        "channelFailureCopy( cause, ui, channel.inPinnedServer, " +
        "serverStateKey(snapshot), snapshot?.messages, ) ?? " +
        'errorUiCopy(ui) ?? noticeCopy("send_refused") );',
    ),
    text,
  );
  const ui = code(ERROR_UI);
  assert.ok(ui.includes("ProtectedChannelUnavailable"));
  assert.ok(ui.includes("ProtectedFieldRefusedClient"));
  // S3: the op is the file's where a file failed, the send's otherwise
  assert.ok(
    ui.includes(
      "protectedNoticeForError(cause, protectedSendContext(cause, files))",
    ),
  );
  const context = functionBody(COMPOSITION, "function protectedSendContext(");
  assert.equal(
    code(context),
    "const { name } = (cause ?? {}) as { name?: unknown }; " +
      'return name === "ProtectedAttachmentError" || ' +
      'name === "ProtectedAttachmentRefused" ' +
      '? { op: "upload" } : { op: "send", files };',
  );
});

// ---- P3 ---------------------------------------------------------------------

test("P3 paste and drop collectors are inactive on a protected channel", () => {
  for (const tag of ["<FilePasteCollector", "<FileDropAnywhereCollector"]) {
    const at = COMPOSITION.indexOf(tag);
    assert.ok(at >= 0, `missing ${tag}`);
    const element = code(COMPOSITION.slice(at, COMPOSITION.indexOf("/>", at)));
    assert.ok(
      element.includes('active={() => !protectedHides("attachments")}'),
      `${tag} is not inactive on protected: ${element}`,
    );
  }
  assert.ok(!COMPOSITION.includes("active={() => true}"));
  // onFiles and addFile refuse as a second key. onFiles passes the target
  // of a drop/paste/pick so files bound for another channel are judged by
  // that channel's gesture, not by the one on screen when they arrive.
  for (const [header, first] of [
    [
      "function onFiles(files: File[], target?: ZipTarget) {",
      "if (refuseProtectedFiles(target)) return;",
    ],
    ["function addFile() {", "if (refuseProtectedFiles()) return;"],
    ["function addFolder() {", "if (refuseProtectedFiles()) return;"],
  ]) {
    assert.ok(
      code(functionBody(COMPOSITION, header)).startsWith(first),
      `${header} must refuse first`,
    );
  }
  // ...and the only pass refuseProtectedFiles gives is for files whose
  // channel is not the one on screen
  assert.ok(
    code(
      functionBody(
        COMPOSITION,
        "function refuseProtectedFiles(target?: ZipTarget) {",
      ),
    ).startsWith(
      "if (target && zipChannels.get(target.owner) !== props.channel.id) {",
    ),
  );
});

// ---- P4 ---------------------------------------------------------------------

test("P4 forbidden actions are gated by the protected predicate", () => {
  // S3: the buttons exist twice (beside the shield, and as before); the one
  // on a protected channel is under both conditions
  for (const marker of [
    "<IconButton onPress={addFile}>",
    "<IconButton onPress={addFolder}>",
  ]) {
    const conditions = [...COMPOSITION.matchAll(new RegExp(marker, "g"))].map(
      (m) => enclosingConditions(COMPOSITION, m.index!),
    );
    assert.equal(conditions.length, 2, marker);
    const [onProtected, before] = conditions;
    assert.ok(onProtected.includes('!protectedHides("attachments")'), marker);
    assert.ok(onProtected.includes("protectedChannel()"), marker);
    assert.ok(
      before.includes(
        'props.channel.havePermission("UploadFiles") && ' +
          '!protectedHides("attachments")',
      ),
      marker,
    );
  }
  assertGated("<CameraMessageButton", /protectedHides\("camera"\)/);
  assertGated("<VoiceMessageButton", /protectedHides\("voice_message"\)/);
  assertGated("<Symbol>casino</Symbol>", /protectedHides\("dice"\)/);
  assertGated("triggerProps.onClickSticker", /protectedHides\("stickers"\)/);
  assertGated("triggerProps.onClickGif", /protectedHides\("gif"\)/);
  // v0.70.0 moved the more-options toggle to the end of the bar
  assertGated("setShowMoreActions((v) => !v)", /!protectedChannel\(\)/);
  assert.equal(
    (COMPOSITION.match(/setShowMoreActions\(\(v\) => !v\)/g) ?? []).length,
    1,
    "exactly one more-options toggle",
  );

  const memoGates: [string, string, string][] = [
    ['type: "create_poll"', "pollAllowed", "poll"],
    ["t`Create soft-reserve sheet`", "softresAllowed", "softres"],
    ['type: "timelock_compose"', "timelockAllowed", "timelock"],
    ['type: "schedule_message"', "scheduleAllowed", "schedule"],
    ["onPress={toggleDisappearMenu}", "disappearAllowed", "disappearing_timer"],
  ];
  for (const [marker, memo, action] of memoGates) {
    assertGated(marker, new RegExp(`\\b${memo}\\(\\)`));
    assert.ok(
      memoBody(COMPOSITION, memo).includes(`!protectedHides("${action}")`),
      `${memo} does not hide on protected`,
    );
  }

  // The emoji picker drops its GIF and sticker tabs
  const picker = code(
    COMPOSITION.slice(
      COMPOSITION.indexOf("<CompositionMediaPicker"),
      COMPOSITION.indexOf("{(triggerProps) =>"),
    ),
  );
  assert.ok(
    picker.includes(
      'emojiOnly={protectedHides("gif") || protectedHides("stickers")}',
    ),
    `picker keeps its GIF / sticker tabs: ${picker}`,
  );
  // Slash commands: not offered, not fetched
  const resource = code(
    COMPOSITION.slice(
      COMPOSITION.indexOf("const [availableCommands, {"),
      COMPOSITION.indexOf("const searchSpace = createMemo"),
    ),
  );
  assert.ok(resource.includes('protectedHides("slash_commands"),'));
  assert.ok(resource.includes("if ( protectedHidden ||"));
  // ArrowUp edit
  assert.match(
    code(COMPOSITION),
    /onEditLastMessage=\{\(\) => \{ if \(protectedHides\("edit"\)\) return;/,
  );
  // /roll from the dice popover
  assert.ok(
    code(
      functionBody(COMPOSITION, "async function sendRoll(notation: string) {"),
    ).startsWith('if (protectedHides("roll")) {'),
  );
});

// ---- P5 ---------------------------------------------------------------------

test("P5 predicate before the eager memos; fail closed while loading", () => {
  const predicate = COMPOSITION.indexOf("const protectedChannel = createMemo(");
  const hides = COMPOSITION.indexOf("const protectedHides = (");
  const composer = COMPOSITION.indexOf("const protectedComposer = createMemo");
  assert.ok(predicate > 0 && hides > predicate && composer > hides);
  for (const memo of [
    "plaintextFeaturesBlocked",
    "pollAllowed",
    "softresAllowed",
    "scheduleAllowed",
    "disappearAllowed",
    "timelockAllowed",
  ]) {
    assert.ok(
      COMPOSITION.indexOf(`const ${memo} = createMemo(`) > composer,
      `${memo} is declared before the protected predicate (TDZ)`,
    );
  }
  assert.match(
    code(memoBody(COMPOSITION, "protectedChannel")),
    /client\(\)\.isProtectedChannel\(props\.channel\.id\)/,
  );
  const composerBody = code(
    COMPOSITION.slice(composer, COMPOSITION.indexOf("const protectedNotice")),
  );
  assert.ok(
    composerBody.includes(
      'return shield ? shieldPresentation(shield.state).composer : "disabled";',
    ),
    "a loading shield must disable the composer",
  );
  const allowed = code(
    COMPOSITION.slice(
      COMPOSITION.indexOf("const sendingAllowed = () => {"),
      COMPOSITION.indexOf("const protectedBlockedText"),
    ),
  );
  assert.ok(
    allowed.includes(
      'if (protectedMode !== undefined && protectedMode !== "enabled") { return false; }',
    ),
  );
});

// ---- P6 ---------------------------------------------------------------------

test("P6 MessageBox: protected tone in both records, exhaustive", () => {
  for (const component of [
    "const Base = styled(",
    "const ActionBar = styled(",
  ]) {
    const at = MESSAGE_BOX.indexOf(component);
    assert.ok(at >= 0, `missing ${component}`);
    const open = MESSAGE_BOX.indexOf("{", at);
    const record = MESSAGE_BOX.slice(at, matchPair(MESSAGE_BOX, open));
    const toneAt = record.indexOf("tone: {");
    assert.ok(toneAt >= 0, `${component} has no tone record`);
    const tone = record.slice(
      toneAt,
      matchPair(record, toneAt + "tone: ".length),
    );
    for (const key of ["plain:", "encrypted:", "protected:"]) {
      assert.ok(tone.includes(key), `${component} tone lacks ${key}`);
    }
  }
  assert.match(MESSAGE_BOX, /const _exhaustive: never = tone;/);
  assert.equal(
    (MESSAGE_BOX.match(/tone=\{toneOf\(props\.tone\)\}/g) ?? []).length,
    3,
  );
});

// ---- P7 (follow-up) ---------------------------------------------------------

test("P7 protected reply preview shows the decrypted view, never server text", () => {
  // FR-C (FE-M3): the one line for a message that is files alone, dropped
  // before the scan below looks for the row's own attachments
  const filesLine =
    "const filesLine = (count: number) => " +
    "count > 1 ? t`Sent multiple attachments` : t`Sent an attachment`;";
  const whole = code(
    functionBody(COMPOSITION, "function ProtectedReplyPreview("),
  );
  assert.equal(whole.split(filesLine).length, 2);
  const body = whole.replace(filesLine, "");
  assert.ok(body.includes("useProtectedMessage(() => props.messageId)"));
  assert.ok(body.includes("<ProtectedReplyText>{text()}</ProtectedReplyText>"));
  assert.ok(
    body.includes(
      'if (!v || v.status === "pending") return messageCopy.pending();',
    ),
  );
  assert.ok(
    body.includes('if (v.status === "marker") return markerCopy(v.kind);'),
  );
  for (const forbidden of [
    ".content",
    "MessageReply",
    "renderSimpleMarkdown",
    "forwarded",
    "attachments",
    "embeds",
  ]) {
    assert.ok(!body.includes(forbidden), `reply preview reads ${forbidden}`);
  }
  const forEach = code(
    COMPOSITION.slice(
      COMPOSITION.indexOf("<For each={draft().replies ?? []}>"),
      COMPOSITION.indexOf("<Show when={lookupPending() || lookupNotice()}>"),
    ),
  );
  assert.match(
    forEach,
    /<Show when=\{protectedChannel\(\)\} fallback=\{ <MessageReplyPreview [^]*?\/> \} > <ProtectedReplyPreview messageId=\{reply\.id\}/,
  );
});

test("FE-M3 a reply to files alone has a line, a hostile blank one too", () => {
  const fn = COMPOSITION.slice(
    COMPOSITION.indexOf("const filesLine = (count: number) =>"),
    COMPOSITION.indexOf("return (\n    <ProtectedReplyBase"),
  );
  const run = (view: unknown) =>
    new Function(
      "view",
      "messageCopy",
      "markerCopy",
      "rowStateCopy",
      "t",
      `${stripTypeScriptTypes(fn)}; return text();`,
    )(
      () => view,
      { pending: () => "<pending>" },
      String,
      String,
      (parts: TemplateStringsArray) => parts.join(""),
    ) as string;
  const ok = (text: string, count?: number) => ({
    status: "ok",
    text,
    ...(count !== undefined && { files: Array(count).fill({}) }),
  });
  assert.equal(run(ok("", 1)), "Sent an attachment");
  assert.equal(run(ok(" \n ", 3)), "Sent multiple attachments");
  assert.equal(run(ok("")), "Sent an attachment");
  assert.equal(run(ok("hi", 2)), "hi");
  assert.equal(run({ status: "plain" }), "");
  assert.equal(run(null), "<pending>");
});

// ---- P8 (follow-up) ---------------------------------------------------------

// S2 W4-3 (U4): the gate is `composerReviewOffered` (D15 precondition AND
// F1 `reviewOffered`), and the click opens the D41 modal instead of calling
// `confirmOwnerChange` here (the modal owns the native dialog, its failure
// copy and "Still locked."). The old pins on `confirmOwnerChange` and
// `protectedOwnerErrorUi` moved with that call into ProtectedOwnerReview.tsx.
test("P8 'Review owner change' only for a same-user owner change, on click", () => {
  assertGated(
    "{panelCopy.reviewOwnerChange()}",
    /^composerReviewOffered\( protectedShield\(\)\?\.view, protectedShield\(\)\?\.reviewOffered, \)$/,
  );
  assertGated("{panelCopy.reviewOwnerChange()}", /state === "unverified"/);
  const reviewable = code(
    functionBody(COMPOSITION, "function ownerChangeReviewable("),
  );
  // Same condition as the C3 header pill: same_user === true AND pending
  assert.equal(
    reviewable,
    "const pin = view?.native?.owner_pin ?? null; " +
      "if (!pin || pin.pending_signer?.same_user !== true) return false; " +
      'return view?.ownerChangePending === true || pin.status === "changed";',
  );
  // The modal opens only from the button's click
  const calls = [...COMPOSITION.matchAll(/[^.\w]reviewOwnerChange\(\)/g)].map(
    (m) => m[0].trim(),
  );
  assert.deepEqual(calls.sort(), [
    "reviewOwnerChange()",
    "reviewOwnerChange()",
  ]);
  assert.ok(COMPOSITION.includes("onClick={() => reviewOwnerChange()}"));
  assert.ok(COMPOSITION.includes("function reviewOwnerChange() {"));
});

// ---- F1g (S3): the file policy ----------------------------------------------

/** Source of `const <name> = ...;` up to the `;` at depth 0. */
function constSource(name: string): string {
  const at = COMPOSITION.indexOf(`const ${name} = `);
  assert.ok(at >= 0, `missing ${name}`);
  let depth = 0;
  for (let i = at; i < COMPOSITION.length; i++) {
    const c = COMPOSITION[i];
    if ("({[".includes(c)) depth++;
    if (")}]".includes(c)) depth--;
    if (c === ";" && depth === 0) return COMPOSITION.slice(at, i + 1);
  }
  assert.fail(`no end of ${name}`);
}

/** Source of `function <header>...`, header to closing brace. */
function functionSource(header: string, src = COMPOSITION): string {
  const at = src.indexOf(header);
  assert.ok(at >= 0, `missing ${header}`);
  const body = functionBody(src, header);
  const end = src.indexOf(body, at) + body.length + 1;
  return src.slice(at, end);
}

interface Policy {
  attachmentSizeLimit(): number;
  attachOpen(): boolean;
  attachRefusal(files?: readonly { size: number }[]): string | undefined;
  protectedHides(action: string): boolean;
  zipTarget(): { owner: object; maxBytes?: number };
  onFiles(files: File[], target?: object): void;
  storageCalledFull(channelId: string, refusal: unknown): void;
  timedFileRefusal(files: readonly { size: number }[]): string | undefined;
  refreshSendLimit(): void;
}

/** The composer's own functions over stand-ins, with the real policy. */
function policyOver(env: {
  channel?: { id: string; permitted?: boolean };
  protectedIds?: string[];
  state?: ProtectedShieldState | null;
  capability?: boolean | null;
  flag?: object;
  stripped?: boolean;
  channelStreams?: boolean | null;
  sendLimit?: number;
}) {
  const world = {
    channel: { id: "P", permitted: true, ...env.channel },
    protectedIds: env.protectedIds ?? ["P"],
    state: env.state === undefined ? ("protected" as const) : env.state,
    capability: env.capability === undefined ? true : env.capability,
    flag: env.flag ?? { attachments: true },
    stripped: env.stripped ?? false,
    /** The channel stream probe's answer; null = not read */
    channelStreams: env.channelStreams ?? null,
    /** `sendLimit()`, the encrypted send limit */
    sendLimit: env.sendLimit ?? 20_000_000,
    /** The account's plaintext upload limit */
    plainLimit: PLAIN_LIMIT,
    /** `e2eeMode()` */
    mode: undefined as string | undefined,
    /** The DM or group on screen; undefined for a server channel */
    conv: undefined as string | undefined,
    /** The native send modes read so far, by conversation */
    sendModes: new Map<string, string>(),
    /** This device's E2EE status; undefined = not read yet */
    status: { enabled: true, published: true } as object | undefined,
    selfEnabled: false,
    /** The bridge's `fetchUploadLimits`, when it has one */
    fetchUploadLimits: undefined as (() => Promise<number>) | undefined,
    /** The disappearing timer picked, by channel */
    timers: new Map<string, number>(),
    held: [] as number[],
    /** Still being read into P's draft. */
    attaching: [] as number[],
    /** Whether the draft's files were prepared by an earlier try. */
    prepared: false,
    /** What the storage route answers; undefined = 404. */
    storage: undefined as unknown,
    now: 0,
  };
  const asked: string[] = [];
  const readings = new ProtectedStorageReadings(
    async (path) => {
      asked.push(path);
      if (world.storage === undefined) throw { type: "NotFound" };
      return world.storage;
    },
    () => world.now,
  );
  const added: { channelId: string; name: string; admitted: unknown }[] = [];
  const modals: string[] = [];
  const js = stripTypeScriptTypes(
    [
      ...[
        "zipOwners",
        "zipChannels",
        "protectedGestures",
        "zipTarget",
        "protectedHides",
        "attachDecision",
        "attachOpen",
        "e2eeModeUnloaded",
      ].map(constSource),
      ...[
        "function zipOwnerFor(",
        "function storageAllowance(",
        "function storageCalledFull(",
        "function attachRefusal(",
        "function protectedRefusalText(",
        "function attachmentSizeLimit(",
        "function onFiles(",
        "function heldFiles(",
        "function admitProtectedFiles(",
        "function timedFileRefusal(",
        "function refuseProtectedFiles(",
        "function refreshSendLimit(",
      ].map((header) => functionSource(header)),
    ].join("\n"),
    { mode: "strip" },
  );
  const deps: Record<string, unknown> = {
    createMemo: (fn: unknown) => fn,
    canAttach,
    protectedSendSizeRefusal,
    LEGACY_ONE_SHOT,
    E2EE_CHUNKED_THRESHOLD,
    isChunkedSize,
    refreshSendLimitIfStale,
    sendLimit: () => world.sendLimit,
    channelStreams: () => world.channelStreams,
    conversationId: () => world.conv,
    selfE2EEEnabled: () => world.selfEnabled,
    isStorageRefusal,
    storageReadingsOf: () => readings,
    protectedActionsBlocked,
    attachRefusalCopy: (r: { reason: string }) => `refused:${r.reason}`,
    noticeCopy: (kind: string) => `notice:${kind}`,
    composerCopy: { filesRefused: () => "filesRefused" },
    props: {
      get channel() {
        return {
          id: world.channel.id,
          havePermission: () => world.channel.permitted,
        };
      },
    },
    client: () => ({
      configured: () => true,
      configuration: {},
      user: {},
      isProtectedChannel: (id: string) => world.protectedIds.includes(id),
      isProtectedFlagStripped: () => world.stripped,
    }),
    protectedChannel: () => world.protectedIds.includes(world.channel.id),
    protectedShield: () =>
      world.protectedIds.includes(world.channel.id) && world.state
        ? { state: world.state }
        : null,
    attachCapability: () =>
      world.protectedIds.includes(world.channel.id) ? world.capability : null,
    // `fetchUploadLimits` is there only while the world has one, for `in`
    e2ee: new Proxy(
      {
        protectedFlag: () => world.flag,
        sendModes: { get: (conv: string) => world.sendModes.get(conv) },
        status: {
          get: (key: string) => (key === "state" ? world.status : undefined),
        },
      } as Record<string | symbol, unknown>,
      {
        has: (bridge, key) =>
          key === "fetchUploadLimits"
            ? world.fetchUploadLimits !== undefined
            : key in bridge,
        get: (bridge, key) =>
          key === "fetchUploadLimits" ? world.fetchUploadLimits : bridge[key],
      },
    ),
    e2eeMode: () => world.mode,
    pickUploadLimit: () => world.plainLimit,
    CONFIGURATION: { MAX_FILE_SIZE: 1, E2EE_MAX_ATTACHMENT_SIZE: 2 },
    humanFileSize: String,
    openModal: (m: { error: Error }) => modals.push(m.error.message),
    t: (parts: TemplateStringsArray) => parts.join("_"),
    state: {
      draft: {
        getDraft: (id: string) => ({
          files: id === "P" ? world.held.map((_, i) => String(i)) : [],
        }),
        getFile: (id: string) => ({
          file: { size: world.held[Number(id)] },
          protectedFile: world.prepared ? {} : undefined,
        }),
        attachingFiles: (id: string) =>
          id === "P" ? world.attaching.map((size) => ({ size })) : [],
        addFile: (channelId: string, file: File, admitted: unknown) =>
          added.push({ channelId, name: file.name, admitted }),
        draftTimer: (id: string) => world.timers.get(id) ?? null,
      },
    },
    console: { log: () => {} },
  };
  const make = new Function(
    ...Object.keys(deps),
    `${js}\nreturn { attachmentSizeLimit, attachOpen, attachRefusal, ` +
      "protectedHides, zipTarget, onFiles, storageCalledFull, " +
      "timedFileRefusal, refreshSendLimit };",
  );
  const policy = make(...Object.values(deps)) as Policy;
  return { policy, world, added, modals, asked, readings };
}

/** The plaintext limit of these stand-ins; must never reach a protected one. */
const PLAIN_LIMIT = 9_000_000_000;
const DEFAULT_MAX = 20_971_520;

const fileOf = (name: string, size = 1) => ({ name, size }) as unknown as File;

test("F1g only canAttach opens the file plane; everything else stays hidden", () => {
  const open = policyOver({});
  assert.equal(open.policy.attachOpen(), true);
  assert.equal(open.policy.protectedHides("attachments"), false);
  for (const action of [
    "camera",
    "voice_message",
    "gif",
    "stickers",
    "poll",
    "schedule",
    "edit",
    "slash_commands",
  ]) {
    assert.equal(open.policy.protectedHides(action), true, action);
  }
  const shut: [string, Parameters<typeof policyOver>[0], string][] = [
    ["frozen", { state: "frozen" }, "refused:frozen"],
    ["unverified", { state: "unverified" }, "refused:unverified"],
    ["loading", { state: null }, "refused:resecuring"],
    ["no capability", { capability: false }, "refused:capability_missing"],
    ["not read yet", { capability: null }, "refused:capability_unknown"],
    ["flag off", { flag: {} }, "refused:flag_off"],
    ["stripped", { stripped: true }, "refused:flag_stripped"],
    [
      "no UploadFiles",
      { channel: { id: "P", permitted: false } },
      "notice:files_not_permitted",
    ],
  ];
  for (const [name, env, copy] of shut) {
    const { policy, added, modals } = policyOver(env);
    assert.equal(policy.attachOpen(), false, name);
    assert.equal(policy.protectedHides("attachments"), true, name);
    assert.equal(policy.attachRefusal(), copy, name);
    policy.onFiles([fileOf("a")]);
    assert.deepEqual(added, [], name);
    assert.deepEqual(modals, [copy], name);
  }
});

test("F1g the limit is the advert's, for the picker and for a captured drop", () => {
  const { policy, world } = policyOver({
    flag: { attachments: true, attachmentMaxSize: 1_000 },
  });
  assert.equal(policy.attachmentSizeLimit(), 1_000);
  assert.equal(policy.zipTarget().maxBytes, 1_000);
  world.flag = { attachments: true };
  assert.equal(policy.zipTarget().maxBytes, DEFAULT_MAX);
  // any other channel as before
  world.channel.id = "plain";
  assert.equal(policy.attachmentSizeLimit(), PLAIN_LIMIT);
  assert.equal(policy.zipTarget().maxBytes, PLAIN_LIMIT);
});

test("F1g adding asks for the whole list: all of it or none", () => {
  const { policy, world, added, modals } = policyOver({});
  world.held = [1, 1, 1, 1];
  policy.onFiles([fileOf("a"), fileOf("b")]);
  assert.deepEqual(added, []);
  assert.deepEqual(modals, ["refused:too_many"]);
  policy.onFiles([fileOf("empty", 0)]);
  assert.deepEqual(modals.at(-1), "refused:empty");
  assert.deepEqual(added, []);
  policy.onFiles([fileOf("ok")]);
  assert.deepEqual(added, [{ channelId: "P", name: "ok", admitted: true }]);
  // FE-L9: files still being read count, for the count and for the sizes
  added.length = 0;
  world.held = [1, 1];
  world.attaching = [1, 1];
  policy.onFiles([fileOf("a"), fileOf("b")]);
  assert.deepEqual(modals.at(-1), "refused:too_many");
  assert.deepEqual(added, []);
  policy.onFiles([fileOf("c")]);
  assert.equal(added.length, 1);
  world.attaching = [];
  // over the limit: the existing text, and it is not added
  world.held = [];
  policy.onFiles([fileOf("big", DEFAULT_MAX + 1)]);
  assert.equal(added.length, 1);
});

test("F1g files of a gesture stay that channel's; one not made there is refused", () => {
  // dropped on P, arrives while a plain channel is on screen
  const moved = policyOver({});
  const target = moved.policy.zipTarget();
  moved.world.channel.id = "plain";
  moved.policy.onFiles([fileOf("zip")], target);
  assert.deepEqual(moved.added, [
    { channelId: "P", name: "zip", admitted: true },
  ]);
  // even if P stops reading as protected meanwhile: still marked
  moved.world.protectedIds = [];
  moved.policy.onFiles([fileOf("zip2")], target);
  assert.equal(moved.added[1].admitted, true);
  // a drop on P while it refuses
  const frozen = policyOver({ state: "frozen" });
  const refused = frozen.policy.zipTarget();
  frozen.world.channel.id = "plain";
  frozen.policy.onFiles([fileOf("zip")], refused);
  assert.deepEqual(frozen.added, []);
  // dropped on a plain channel that is protected by the time it arrives
  const late = policyOver({ channel: { id: "X" } });
  const plainTarget = late.policy.zipTarget();
  late.world.protectedIds = ["P", "X"];
  late.world.channel.id = "plain";
  late.policy.onFiles([fileOf("zip")], plainTarget);
  assert.deepEqual(late.added, []);
  // plain to plain, as before
  const plain = policyOver({ channel: { id: "plain" } });
  plain.policy.onFiles([fileOf("f")], plain.policy.zipTarget());
  plain.policy.onFiles([fileOf("g")]);
  assert.deepEqual(plain.added, [
    { channelId: "plain", name: "f", admitted: false },
    { channelId: "plain", name: "g", admitted: false },
  ]);
});

test("F1g sending asks for the whole list first; the capability is asked once the channel is usable", () => {
  const send = code(SEND_PROTECTED);
  const ask =
    "const files = heldFiles(props.channel.id); " +
    "const refused = files.length > 0 ? attachRefusal(files) : undefined; " +
    "if (refused !== undefined) { " +
    'openModal({ type: "error2", error: new Error(refused) }); return; }';
  assert.ok(send.includes(ask), send);
  assert.ok(send.indexOf(ask) < send.indexOf("state.draft.sendDraft("));
  assert.equal(
    (send.match(/\bawait\b/g) ?? []).length,
    1,
    "nothing is awaited before sendDraft takes the draft",
  );
  const all = code(COMPOSITION);
  assert.ok(
    all.includes(
      "createEffect(() => { if (!protectedCapable() || !e2ee) return; " +
        "let current = true; onCleanup(() => (current = false)); " +
        "untrack(() => e2ee.protectedAttachmentsAvailable()).then( " +
        "(available) => current && setAttachCapability(available === true), " +
        "() => current && setAttachCapability(false), ); });",
    ),
    "any error, and any answer but true, is no capability",
  );
  assert.equal(
    (all.match(/\bsetAttachCapability\(/g) ?? []).length,
    2,
    "FE-L2: an answer is only ever replaced by another",
  );
  assert.ok(
    all.includes(
      "const protectedCapable = createMemo( () => protectedChannel() && " +
        "protectedShield()?.capable === true, );",
    ),
  );
  // The file picker of a protected channel keeps that channel
  const pick = code(functionBody(COMPOSITION, "function addFile() {"));
  assert.ok(
    pick.includes(
      "const target = protectedChannel() ? zipTarget() : undefined;",
    ),
  );
  assert.ok(pick.includes("onFiles([...files], target);"));
  // No other way into the draft, and no bridge file call from the composer
  assert.equal((all.match(/state\.draft\.addFile\(/g) ?? []).length, 1);
  for (const call of [
    "prepareProtectedAttachments",
    "uploadProtectedAttachment",
    "checkProtectedBudget",
  ]) {
    assert.ok(!all.includes(call), call);
  }
});

test("FE-L2 the capability answer outlives status ticks; it is asked untracked and once per channel use", async () => {
  // The effect itself, over the real reactive core
  const at = COMPOSITION.indexOf(
    "const [attachCapability, setAttachCapability]",
  );
  const open = COMPOSITION.indexOf("createEffect(", at) + "createEffect".length;
  const effect = COMPOSITION.slice(at, matchPair(COMPOSITION, open, "(", ")"));
  const js = stripTypeScriptTypes(`${effect};`);
  const [status, setStatus] = createSignal(0);
  const [capable, setCapable] = createSignal(false);
  const asked: ((answer: unknown) => void)[] = [];
  const e2ee = {
    protectedAttachmentsAvailable: () => {
      status(); // the bridge reads its status
      return new Promise((resolve) => asked.push(resolve));
    },
  };
  const seen: unknown[] = [];
  await createRoot(async (dispose) => {
    const capability = new Function(
      "createSignal",
      "createEffect",
      "onCleanup",
      "untrack",
      "protectedCapable",
      "e2ee",
      `${js}\nreturn attachCapability;`,
    )(createSignal, createEffect, onCleanup, untrack, capable, e2ee);
    createEffect(() => seen.push(capability()));
    await answered();
    assert.equal(asked.length, 0, "not asked before the channel is usable");
    setCapable(true);
    assert.equal(asked.length, 1);
    asked[0](true);
    await answered();
    for (let i = 0; i < 3; i++) setStatus((n) => n + 1);
    await answered();
    assert.equal(asked.length, 1, "a status tick asks nothing");
    // the shield blinks: the answer stays, and is read again
    setCapable(false);
    setCapable(true);
    await answered();
    assert.equal(asked.length, 2);
    assert.deepEqual(seen, [null, true], "never null again");
    // a new answer replaces it; one from before the blink does not
    setCapable(false);
    asked[1](false);
    await answered();
    assert.deepEqual(seen, [null, true]);
    setCapable(true);
    asked[2](1);
    await answered();
    assert.deepEqual(seen, [null, true, false], "only true is yes");
    dispose();
  });
});

/** Let the stand-in storage route answer. */
const answered = () => new Promise((ok) => setTimeout(ok, 0));

test("F1m storage: asked on an attach attempt, then the policy has it", async () => {
  const { policy, world, added, modals, asked, readings } = policyOver({});
  world.storage = { used: 90, reserved: 0, allowance: 100, share_limit: 50 };
  // looking at the composer asks nothing
  policy.attachOpen();
  policy.attachmentSizeLimit();
  policy.protectedHides("attachments");
  policy.zipTarget();
  policy.attachRefusal([fileOf("a", 20)]);
  assert.deepEqual(asked, []);
  // first attempt: unknown is allowed, and asked for
  policy.onFiles([fileOf("first", 20)]);
  assert.deepEqual(asked, ["/channels/P/protected_storage"]);
  assert.equal(added.length, 1);
  await answered();
  // second: known not to fit, refused in words, and read again
  policy.onFiles([fileOf("second", 20)]);
  assert.equal(added.length, 1, "refused before the draft has it");
  assert.deepEqual(modals, ["refused:storage_full"]);
  assert.equal(asked.length, 2);
  await answered();
  // the send asks the same policy
  assert.equal(policy.attachRefusal([fileOf("a", 20)]), "refused:storage_full");
  // what fits still goes
  assert.equal(policy.attachRefusal([fileOf("a", 10)]), undefined);
  // a full channel keeps its control, which is where it is asked again
  world.storage = { used: 100, reserved: 0, allowance: 100, share_limit: 50 };
  await readings.refresh("P");
  assert.equal(policy.attachOpen(), true);
  assert.equal(policy.protectedHides("attachments"), false);
  assert.equal(policy.attachRefusal([fileOf("a", 1)]), "refused:storage_full");
  // space freed: the refusal above made it read again
  world.storage = { used: 0, reserved: 0, allowance: 100, share_limit: 50 };
  await answered();
  await readings.refresh("P");
  policy.onFiles([fileOf("third", 20)]);
  assert.equal(added.length, 2);
  // the share
  policy.onFiles([fileOf("fourth", 60)]);
  assert.equal(modals.at(-1), "refused:share_full");
  // an old reading is unknown again
  world.now += 60_000;
  assert.equal(policy.attachRefusal([fileOf("a", 60)]), undefined);
});

test("F1m storage: a channel that answers 404 attaches as if never asked", async () => {
  const { policy, added, modals, asked } = policyOver({});
  for (let i = 0; i < 3; i++) {
    policy.onFiles([fileOf(`f${i}`)]);
    await answered();
  }
  assert.equal(added.length, 3);
  assert.deepEqual(modals, []);
  assert.equal(asked.length, 1, "a failure is not asked again at once");
});

test("F1m storage: not asked where the policy already says no, or elsewhere", async () => {
  for (const env of [
    { state: "frozen" },
    { state: "not_seated" },
    { capability: false },
    { flag: {} },
    { channel: { id: "plain" } },
  ] as Parameters<typeof policyOver>[0][]) {
    const { policy, asked } = policyOver(env);
    policy.onFiles([fileOf("a")]);
    policy.onFiles([fileOf("b")], policy.zipTarget());
    await answered();
    assert.deepEqual(asked, [], JSON.stringify(env));
  }
  // dropped on P while it refuses, and judged with another channel on screen
  const moved = policyOver({ state: "frozen" });
  const target = moved.policy.zipTarget();
  moved.world.channel.id = "plain";
  moved.policy.onFiles([fileOf("zip")], target);
  await answered();
  assert.deepEqual(moved.modals, ["refused:frozen"]);
  assert.deepEqual(moved.asked, []);
});

test("F1m storage: files of an earlier try are the server's to judge", async () => {
  const { policy, world, readings } = policyOver({});
  world.storage = { used: 0, reserved: 90, allowance: 100, share_limit: 100 };
  await readings.refresh("P");
  world.held = [90];
  assert.equal(policy.attachRefusal([fileOf("a", 90)]), "refused:storage_full");
  // the reserved 90 are this draft's own
  world.prepared = true;
  assert.equal(policy.attachRefusal([fileOf("a", 90)]), undefined);
});

test("F1m storage: read again after the server called it full, and only then", async () => {
  const { policy, asked } = policyOver({});
  policy.storageCalledFull("P", { failure: { code: "too_large" } });
  policy.storageCalledFull("P", new Error("x"));
  assert.deepEqual(asked, []);
  policy.storageCalledFull("P", { failure: { code: "storage_full" } });
  await answered();
  policy.storageCalledFull("P", { failure: { type: "ProtectedStorageFull" } });
  assert.equal(asked.length, 2);
  // the channel the message was for, taken before the send
  const send = code(SEND_PROTECTED);
  assert.ok(
    send.includes(
      "const channel = props.channel; const notice = protectedNotice(); " +
        "try { await state.draft.sendDraft(client(), channel); } " +
        "catch (error) { storageCalledFull(channel.id, error);",
    ),
  );
  const all = code(COMPOSITION);
  assert.equal((all.match(/\.refresh\(/g) ?? []).length, 1);
  assert.equal((all.match(/\bstorageReadingsOf\(/g) ?? []).length, 4);
  assert.doesNotMatch(all, /setInterval\([^)]*storage/i);
  // the attach button asks once it was not refused
  assert.ok(
    code(functionBody(COMPOSITION, "function addFile() {")).startsWith(
      "if (refuseProtectedFiles()) return; " +
        "const target = protectedChannel() ? zipTarget() : undefined; " +
        "if (target) void storageReadingsOf(client()).load(props.channel.id);",
    ),
  );
});

test("F1m the carousel's divider is the advert's count on a protected channel", () => {
  const all = code(COMPOSITION);
  assert.ok(
    all.includes(
      "maxFiles={protectedChannel() ? attachDecision().maxCount : undefined}",
    ),
  );
  const carousel = code(CAROUSEL);
  assert.ok(
    carousel.includes(
      "const limit = () => props.maxFiles ?? CONFIGURATION.MAX_ATTACHMENTS;",
    ),
  );
  assert.equal((carousel.match(/MAX_ATTACHMENTS/g) ?? []).length, 1);
  assert.ok(
    carousel.includes("<Show when={index() === limit()}> <Divider /> </Show>"),
  );
  assert.ok(carousel.includes("<Entry ignored={index() >= limit()}>"));
});

// ---- R2: the encrypted send limit in the composer ---------------------------

/** A DM on screen, not a protected channel, with these stand-ins. */
function dmOver(env: { sendLimit?: number; plainLimit?: number } = {}) {
  const over = policyOver({
    channel: { id: "D" },
    protectedIds: [],
    sendLimit: env.sendLimit,
  });
  over.world.conv = "D";
  over.world.plainLimit = env.plainLimit ?? PLAIN_LIMIT;
  return over;
}

test("R2 the limit per mode: encrypted takes the engine's limit, never the plaintext one", () => {
  type Row = [
    name: string,
    mode: string | undefined,
    read: string | undefined,
    self: boolean,
    status: boolean,
    small: number,
    large: number,
  ];
  // small: engine 20 MB, plaintext 9 GB; large: engine 5 GB, plaintext 100 MB
  const E = 20_000_000;
  const P = PLAIN_LIMIT;
  const rows: Row[] = [
    ["encrypt", "encrypt", "encrypt", true, true, E, 5e9],
    ["blocked", "blocked", "blocked", true, true, E, 5e9],
    ["pending", "pending", "plaintext", true, true, E, 1e8],
    ["downgraded", "peer_downgraded", "peer_downgraded", true, true, E, 1e8],
    ["unconfirmed", "unconfirmed", "unconfirmed", true, true, E, 1e8],
    ["unencrypted", "unencrypted", "plaintext", true, true, P, 1e8],
    ["plaintext, self off", undefined, "plaintext", false, true, P, 1e8],
    ["unloaded, opted in", undefined, undefined, true, true, E, 1e8],
    ["unloaded, status unread", undefined, undefined, false, false, E, 1e8],
    ["unloaded, opted out", undefined, undefined, false, true, P, 1e8],
    ["a mode not known yet", "future", "future", true, true, E, 1e8],
  ];
  for (const [name, mode, read, self, status, small, large] of rows) {
    for (const [sendLimit, plainLimit, want] of [
      [E, PLAIN_LIMIT, small],
      [5e9, 1e8, large],
    ]) {
      const { policy, world } = dmOver({ sendLimit, plainLimit });
      world.mode = mode;
      if (read !== undefined) world.sendModes.set("D", read);
      world.selfEnabled = self;
      world.status = status ? { enabled: self, published: self } : undefined;
      assert.equal(policy.attachmentSizeLimit(), want, `${name} @${sendLimit}`);
      assert.equal(policy.zipTarget().maxBytes, want, `${name} zip`);
    }
  }
  // a server channel is plaintext whatever this device is
  const server = policyOver({ channel: { id: "S" }, protectedIds: [] });
  server.world.selfEnabled = true;
  server.world.status = undefined;
  assert.equal(server.policy.attachmentSizeLimit(), PLAIN_LIMIT);
  // the picker holds an encrypted DM to it
  const { policy, world, added, modals } = dmOver();
  world.mode = "encrypt";
  world.sendModes.set("D", "encrypt");
  policy.onFiles([fileOf("over", E + 1), fileOf("at", E)]);
  assert.deepEqual(
    added.map((a) => a.name),
    ["at"],
  );
  assert.equal(modals.length, 1);
  // the old build-time cap is not read
  const limit = code(
    functionBody(COMPOSITION, "function attachmentSizeLimit("),
  );
  assert.doesNotMatch(limit, /E2EE_MAX_ATTACHMENT_SIZE|CONFIGURATION\.E2EE/);
  assert.doesNotMatch(code(COMPOSITION), /E2EE_MAX_ATTACHMENT_SIZE/);
});

test("R2 the limit follows the engine's answers (subscribeSendLimit through from)", async () => {
  const all = code(COMPOSITION);
  const line = "const sendLimit = from(subscribeSendLimit, encryptedLimit());";
  assert.ok(all.includes(line), "sendLimit is fed by subscribeSendLimit");
  assert.equal((all.match(/\bencryptedLimit\(\)/g) ?? []).length, 1);
  // run the line over the real solid-js and the real limit module
  resetSendLimit();
  await createRoot(async (dispose) => {
    const sendLimit = new Function(
      "from",
      "subscribeSendLimit",
      "encryptedLimit",
      `${line}\nreturn sendLimit;`,
    )(from, subscribeSendLimit, encryptedLimit) as () => number;
    assert.equal(sendLimit(), 20_000_000);
    await primeSendLimit(async () => 5_000_000_000);
    assert.equal(sendLimit(), 5_000_000_000);
    await primeSendLimit(async () => "nonsense");
    assert.equal(sendLimit(), 20_000_000, "a bad answer falls back");
    dispose();
  });
  resetSendLimit();
});

test("R2 a picker open asks again only when the answer is old, only through fetchUploadLimits", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  resetSendLimit();
  const { policy, world } = dmOver();
  let asked = 0;
  const fetchUploadLimits = async () => {
    asked++;
    return 5_000_000_000;
  };
  // no method, or something that is not one: nothing asked, nothing thrown
  policy.refreshSendLimit();
  world.fetchUploadLimits = 5 as never;
  policy.refreshSendLimit();
  assert.equal(asked, 0);
  world.fetchUploadLimits = fetchUploadLimits;
  policy.refreshSendLimit();
  assert.equal(asked, 1);
  await answered();
  policy.refreshSendLimit();
  assert.equal(asked, 1, "a fresh answer is not asked again");
  t.mock.timers.tick(SEND_LIMIT_MAX_AGE_MS);
  policy.refreshSendLimit();
  assert.equal(asked, 2, "an old one is");
  await answered();
  // a server channel sends no file encrypted: not asked
  resetSendLimit();
  const server = policyOver({ channel: { id: "S" }, protectedIds: [] });
  server.world.fetchUploadLimits = fetchUploadLimits;
  server.policy.refreshSendLimit();
  assert.equal(asked, 2);
  // a protected channel is asked
  const prot = policyOver({});
  prot.world.fetchUploadLimits = fetchUploadLimits;
  prot.policy.refreshSendLimit();
  assert.equal(asked, 3);
  await answered();
  resetSendLimit();
  // both pickers ask, after their refusal; nothing else in the composer does
  const all = code(COMPOSITION);
  for (const header of ["function addFile() {", "function addFolder() {"]) {
    const body = code(functionBody(COMPOSITION, header));
    assert.ok(body.startsWith("if (refuseProtectedFiles()) return;"), header);
    assert.equal((body.match(/\brefreshSendLimit\(\);/g) ?? []).length, 1);
  }
  assert.equal((all.match(/\brefreshSendLimit\(\)/g) ?? []).length, 3);
  const refresh = code(functionBody(COMPOSITION, "function refreshSendLimit("));
  for (const name of [
    /\brefreshSendLimitIfStale\(/g,
    /\bfetchUploadLimits\b/g,
  ]) {
    const inside = (refresh.match(name) ?? []).length;
    assert.ok(inside > 0, String(name));
    assert.equal((all.match(name) ?? []).length, inside, `${name} elsewhere`);
  }
  assert.doesNotMatch(all, /\bprimeSendLimit\(/);
});

test("R2 a disappearing message carries no file above 90 MB", () => {
  const { policy, world, added, modals } = dmOver({ sendLimit: 5e9 });
  world.mode = "encrypt";
  world.sendModes.set("D", "encrypt");
  assert.equal(policy.timedFileRefusal([fileOf("a", 90_000_000)]), undefined);
  assert.equal(policy.timedFileRefusal([]), undefined);
  const refused =
    "Disappearing messages can't include files larger than _. " +
    "Turn off the timer or remove the file.";
  assert.equal(policy.timedFileRefusal([fileOf("b", 90_000_001)]), refused);
  assert.equal(
    policy.timedFileRefusal([fileOf("a", 1), fileOf("b", 90_000_001)]),
    refused,
  );
  // picked with a timer on: the large one is refused, the rest go
  world.timers.set("D", 3600);
  policy.onFiles([fileOf("big", 90_000_001), fileOf("small", 90_000_000)]);
  assert.deepEqual(
    added.map((a) => a.name),
    ["small"],
  );
  assert.deepEqual(modals, [refused]);
  // without one both go
  world.timers.clear();
  policy.onFiles([fileOf("big", 90_000_001)]);
  assert.deepEqual(
    added.map((a) => a.name),
    ["small", "big"],
  );
  // sending: the timer may come after the file, so the send asks again,
  // over every file of the draft, before anything is taken from it
  const send = code(functionBody(COMPOSITION, "async function sendMessage("));
  const ask =
    "if (chosenTimer !== null) { const refused = timedFileRefusal([ " +
    "...heldFiles(props.channel.id), " +
    "...state.draft.attachingFiles(props.channel.id), ]); " +
    "if (refused !== undefined) { " +
    'openModal({ type: "error2", error: new Error(refused) }); return; } }';
  const at = send.indexOf(ask);
  assert.ok(at >= 0, "the send asks");
  assert.ok(
    at > send.indexOf("const chosenTimer = state.draft.draftTimer("),
    "after the timer is read",
  );
  assert.ok(at < send.indexOf("stopTyping();"), "before the send starts");
  assert.ok(at < send.indexOf("state.draft.sendDraft("));
});

test("R2 protected: a file in the band without a channel route is refused in its own words", () => {
  const raised = {
    attachments: true,
    attachmentStreamedMaxSize: 1_000_000_000,
  };
  const band = "Files larger than _ and up to _ can't be sent in this channel.";
  const { policy, added, modals } = policyOver({
    flag: raised,
    channelStreams: true,
    sendLimit: 5e9,
  });
  assert.equal(policy.attachmentSizeLimit(), 1_000_000_000);
  policy.onFiles([fileOf("band", 50_000_000)]);
  assert.equal(added.length, 0);
  assert.deepEqual(modals, [band]);
  assert.equal(policy.attachRefusal([fileOf("band", 50_000_000)]), band);
  // the first refused file decides, as in the policy
  assert.equal(
    policy.attachRefusal([fileOf("big", 2e9), fileOf("band", 50_000_000)]),
    "refused:too_big",
  );
  assert.equal(
    policy.attachRefusal([fileOf("a", 1), fileOf("band", 50_000_000)]),
    band,
  );
  policy.onFiles([fileOf("chunked", 100_000_000)]);
  assert.deepEqual(
    added.map((a) => a.name),
    ["chunked"],
  );
  // not raised without the probe's yes or an engine answer: 20 MiB, and the
  // band is simply over it
  for (const env of [
    { channelStreams: null, sendLimit: 5e9 },
    { channelStreams: false, sendLimit: 5e9 },
    { channelStreams: true, sendLimit: 20_000_000 },
  ]) {
    const flat = policyOver({ flag: raised, ...env });
    assert.equal(flat.policy.attachmentSizeLimit(), DEFAULT_MAX);
    flat.policy.onFiles([fileOf("band", 50_000_000)]);
    assert.deepEqual(flat.added, []);
    assert.notEqual(flat.modals[0], band);
  }
  // both policy calls carry the probe and the limit
  const all = code(COMPOSITION);
  assert.equal(
    (
      all.match(
        /channelStreams: channelStreams\(\), encryptedLimit: sendLimit\(\), \}\)/g,
      ) ?? []
    ).length,
    2,
  );
});

test("R2 the channel stream probe: only a literal true is yes; a bridge without it is never asked", async () => {
  const at = COMPOSITION.indexOf("const [channelStreams, setChannelStreams]");
  assert.ok(at >= 0);
  const open = COMPOSITION.indexOf("createEffect(", at) + "createEffect".length;
  const effect = COMPOSITION.slice(at, matchPair(COMPOSITION, open, "(", ")"));
  const js = stripTypeScriptTypes(`${effect};`);
  const run = async (bridge: object | undefined) => {
    const [capable, setCapable] = createSignal(false);
    return createRoot(async (dispose) => {
      const probe = new Function(
        "createSignal",
        "createEffect",
        "onCleanup",
        "untrack",
        "protectedCapable",
        "e2ee",
        `${js}\nreturn channelStreams;`,
      )(createSignal, createEffect, onCleanup, untrack, capable, bridge);
      await answered();
      const before = probe();
      setCapable(true);
      await answered();
      await answered();
      const after = probe();
      dispose();
      return [before, after];
    });
  };
  const answering = (answer: () => Promise<unknown>) => {
    let asked = 0;
    return {
      bridge: {
        channelStreamsAvailable: () => {
          asked++;
          return answer();
        },
      },
      asked: () => asked,
    };
  };
  const yes = answering(async () => true);
  assert.deepEqual(await run(yes.bridge), [null, true]);
  assert.equal(yes.asked(), 1);
  for (const answer of [async () => 1, async () => "true", async () => false]) {
    assert.deepEqual(await run(answering(answer).bridge), [null, false]);
  }
  const thrown = answering(async () => {
    throw new Error("unavailable");
  });
  assert.deepEqual(await run(thrown.bridge), [null, false]);
  const sync = {
    channelStreamsAvailable: () => {
      throw new Error("unavailable");
    },
  };
  assert.deepEqual(await run(sync), [null, false]);
  assert.deepEqual(await run({}), [null, null]);
  assert.deepEqual(await run({ channelStreamsAvailable: true }), [null, null]);
  assert.deepEqual(await run(undefined), [null, null]);
});

// ---- FR-C: the menu of a failed or uploading message ------------------------

/** The menu's own functions over stand-ins, with the real policy. */
function menuOver(env: {
  state?: ProtectedShieldState | null;
  capability?: boolean | Error;
  bridge?: false;
  flag?: object;
  stripped?: boolean;
  permitted?: boolean;
  sizes?: number[];
  prepared?: boolean;
  storage?: object | null;
  status?: string;
  uploading?: boolean;
}) {
  const log: string[] = [];
  const modals: string[] = [];
  const js = stripTypeScriptTypes(
    [
      functionSource("async function uploadRefusal(", MENU),
      functionSource("async function channelStreamsAvailable(", MENU),
      functionSource("function refusalText(", MENU),
      functionSource("function retrySend(", MENU),
      functionSource("function sendAgain(", MENU),
      functionSource("function deleteMessage(", MENU),
      MENU.slice(
        MENU.indexOf("const uploading = () =>"),
        MENU.indexOf("\n\n  return ("),
      ),
    ].join("\n"),
    { mode: "strip" },
  );
  const sizes = env.sizes ?? [1];
  const deps: Record<string, unknown> = {
    canAttach,
    protectedSendSizeRefusal,
    encryptedLimit: () => 20_000_000,
    humanFileSize: (n: number) => `${n}`,
    LEGACY_ONE_SHOT,
    E2EE_CHUNKED_THRESHOLD,
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((all, part, i) => all + values[i - 1] + part),
    largeIdsOf: () => [],
    attachRefusalCopy: (r: { reason: string }) => `refused:${r.reason}`,
    noticeCopy: (kind: string) => `notice:${kind}`,
    storageReadingsOf: () => ({ fresh: () => env.storage ?? null }),
    protectedShield: () =>
      env.state === null ? null : { state: env.state ?? "protected" },
    client: () => ({ isProtectedFlagStripped: () => env.stripped ?? false }),
    e2ee:
      env.bridge === false
        ? undefined
        : {
            protectedFlag: () => env.flag ?? { attachments: true },
            protectedAttachmentsAvailable: async () => {
              log.push("capability");
              if (env.capability instanceof Error) throw env.capability;
              return env.capability ?? true;
            },
          },
    openModal: (m: { error: Error }) => modals.push(m.error.message),
    E2EESendError: class {},
    props: {
      draft: { idempotencyKey: "k", status: env.status ?? "failed" },
      channel: { id: "P", havePermission: () => env.permitted ?? true },
    },
    state: {
      draft: {
        filesToUpload: (id: string, key: string) =>
          id === "P" && key === "k" ? sizes.map((_, i) => String(i)) : [],
        getFile: (id: string) => ({
          file: { size: sizes[Number(id)] },
          protectedFile: env.prepared ? {} : undefined,
        }),
        isUploading: () => env.uploading ?? false,
        retrySend: (...args: unknown[]) => log.push(`retry ${args[2]}`),
        cancelSend: (_channel: unknown, key: string) =>
          log.push(`cancel ${key}`),
      },
    },
  };
  const menu = new Function(
    ...Object.keys(deps),
    `${js}\nreturn { retrySend, deleteMessage, uploading };`,
  )(...Object.values(deps)) as {
    retrySend(): void;
    deleteMessage(): void;
    uploading(): boolean;
  };
  return { menu, log, modals };
}

test("FE-M2 Retry asks the file policy before anything is uploaded, in the composer's words", async () => {
  const open = menuOver({});
  open.menu.retrySend();
  await answered();
  assert.deepEqual(open.log, ["capability", "retry k"]);
  assert.deepEqual(open.modals, []);

  const refused: [Parameters<typeof menuOver>[0], string][] = [
    [{ state: "frozen" }, "refused:frozen"],
    [{ state: "unverified" }, "refused:unverified"],
    [{ state: "not_seated" }, "refused:not_seated"],
    [{ state: null }, "refused:resecuring"],
    [{ flag: {} }, "refused:flag_off"],
    [{ stripped: true }, "refused:flag_stripped"],
    [{ capability: false }, "refused:capability_missing"],
    [{ capability: new Error("x") }, "refused:capability_missing"],
    [{ bridge: false }, "refused:flag_off"],
    [{ permitted: false }, "notice:files_not_permitted"],
    [{ sizes: [1, 1, 1, 1, 1, 1] }, "refused:too_many"],
    [{ sizes: [DEFAULT_MAX + 1] }, "refused:too_big"],
    [
      { storage: { used: 9, reserved: 0, allowance: 9 } },
      "refused:storage_full",
    ],
  ];
  for (const [env, copy] of refused) {
    const { menu, log, modals } = menuOver(env);
    menu.retrySend();
    await answered();
    assert.deepEqual(modals, [copy]);
    assert.ok(!log.includes("retry k"), copy);
  }

  // An earlier try may hold the space: the server's to judge
  const tried = menuOver({
    prepared: true,
    storage: { used: 9, reserved: 0, allowance: 9 },
  });
  tried.menu.retrySend();
  await answered();
  assert.deepEqual(tried.log, ["capability", "retry k"]);

  // Nothing it would upload (text, plain channels, a message that may be on
  // the server already): no question, at once
  const text = menuOver({ sizes: [], state: "frozen" });
  text.menu.retrySend();
  assert.deepEqual(text.log, ["retry k"]);
  assert.equal(
    (code(MENU).match(/state\.draft\.retrySend\(/g) ?? []).length,
    1,
    "no other way to retry",
  );
});

test("FE-L6 Cancel while its files upload, wired to cancelSend; no Retry where nothing is left to send", () => {
  for (const [status, uploading, offered] of [
    ["sending", true, true],
    ["sending", false, false],
    ["failed", true, false],
  ] as const) {
    const { menu } = menuOver({ status, uploading });
    assert.equal(menu.uploading(), offered);
  }
  const { menu, log } = menuOver({ status: "sending", uploading: true });
  menu.deleteMessage();
  assert.deepEqual(log, ["cancel k"]);
  const all = code(MENU);
  assert.ok(
    all.includes(
      '<Show when={props.draft.status !== "sending" || uploading()}> ' +
        "<ContextMenu> <Show when={uploading()}> " +
        "<ContextMenuButton icon={MdClose} onClick={deleteMessage} destructive> " +
        "<Trans>Cancel message</Trans> </ContextMenuButton> </Show>",
    ),
    all,
  );
  assert.deepEqual(
    enclosingConditions(MENU, MENU.indexOf("onClick={retrySend}")).slice(0, 2),
    ['resend() === "retry"', "!props.draft.filesLost"],
  );
});

// ---- F4 (W4d final audit) ---------------------------------------------------

test("F4 the D10 maybe-unsent notice renders, dismissible per channel", () => {
  // Rendered from the view flag alone: no shield-state condition around it
  const marker = '{noticeCopy("maybe_unsent")}';
  const at = COMPOSITION.indexOf(marker);
  assert.ok(at >= 0, `missing marker ${marker}`);
  assert.deepEqual(enclosingConditions(COMPOSITION, at), [
    "maybeUnsentShown()",
  ]);
  const shownAt = COMPOSITION.indexOf("const maybeUnsentShown = () =>");
  assert.ok(shownAt >= 0, "missing maybeUnsentShown");
  assert.equal(
    code(COMPOSITION.slice(shownAt, COMPOSITION.indexOf(";\n", shownAt) + 1)),
    "const maybeUnsentShown = () => protectedChannel() && " +
      "protectedShield()?.view?.maybeUnsent === true && " +
      "!maybeUnsentDismissed().has(props.channel.id);",
  );

  // The notice carries a dismiss button with an existing msgid
  const notice = code(
    COMPOSITION.slice(
      COMPOSITION.lastIndexOf("<Show when={maybeUnsentShown()}>", at),
      COMPOSITION.indexOf("</Show>", at),
    ),
  );
  assert.ok(
    notice.includes(
      '<ProtectedBannerAction type="button" onClick={dismissMaybeUnsent}> ' +
        "{t`Dismiss`} </ProtectedBannerAction>",
    ),
    `no dismiss button: ${notice}`,
  );
  assert.ok(!/may not have been sent/i.test(COMPOSITION), "bare copy literal");

  // Dismissal: this channel only, session only (module scope, not stored)
  assert.equal(
    code(functionBody(COMPOSITION, "function dismissMaybeUnsent() {")),
    "const id = props.channel.id; " +
      "setMaybeUnsentDismissed((prev) => new Set(prev).add(id));",
  );
  const declared = COMPOSITION.indexOf(
    "const [maybeUnsentDismissed, setMaybeUnsentDismissed] = createSignal<",
  );
  assert.ok(
    declared >= 0 &&
      declared < COMPOSITION.indexOf("export function MessageComposition("),
    "the dismissed set must live at module scope",
  );
  assert.equal(
    (COMPOSITION.match(/setMaybeUnsentDismissed\b/g) ?? []).length,
    2,
    "the dismissed set is written only by dismissMaybeUnsent",
  );
});

// ---- U4 (S2 W4-3): capacity, client_outdated, Review -----------------------

type ComposerLine =
  | { kind: "input" }
  | { kind: "notice"; notice: ProtectedNoticeKind; draftKept: boolean }
  | { kind: "recovery"; draftKept: boolean }
  | { kind: "sending_blocked" };
interface ComposerRules {
  protectedComposerLine(i: {
    mode: ProtectedComposerMode;
    state: ProtectedShieldState | null;
    notice: ProtectedNoticeKind;
    hasDraft: boolean;
    recoveryStands?: boolean;
  }): ComposerLine;
  composerReviewOffered(
    view: ProtectedChannelView | null | undefined,
    reviewOffered: unknown,
  ): boolean;
}
const PURE_BEGIN = "// protected-pure:begin";
const PURE_END = "// protected-pure:end";
const RULE_NAMES = ["protectedComposerLine", "composerReviewOffered"] as const;

let rulesPromise: Promise<ComposerRules> | null = null;
/** The real region of Composition.tsx (or the env copy), types stripped. */
function loadRules(): Promise<ComposerRules> {
  rulesPromise ??= (async () => {
    const from = COMPOSITION.indexOf(PURE_BEGIN);
    const to = COMPOSITION.indexOf(PURE_END);
    assert.ok(from !== -1 && to > from, "protected-pure region missing");
    assert.equal(
      COMPOSITION.indexOf(PURE_BEGIN, from + 1),
      -1,
      "exactly one protected-pure region",
    );
    const region = COMPOSITION.slice(from, to);
    assert.ok(!/^\s*import\s/m.test(region), "the region must not import");
    const js =
      stripTypeScriptTypes(region.replace(/^export /gm, ""), {
        mode: "strip",
      }) + `\nexport { ${RULE_NAMES.join(", ")} };\n`;
    const out = join(
      mkdtempSync(join(tmpdir(), "s2w43-U4-")),
      "protectedComposerPure.mjs",
    );
    writeFileSync(out, js);
    const mod = (await import(pathToFileURL(out).href)) as Record<
      string,
      unknown
    >;
    for (const name of RULE_NAMES) {
      assert.equal(typeof mod[name], "function", `${name} missing`);
    }
    return mod as unknown as ComposerRules;
  })();
  return rulesPromise;
}

/** Shield inputs past steps 1-3b; `native` stands in for a seated device. */
function inputs(over: Partial<ShieldInputs>): ShieldInputs {
  return {
    serverProtected: true,
    locallyPinned: true,
    capable: true,
    seatListError: null,
    groupError: null,
    native: { verdict: "ok" } as unknown as TextChannelState,
    serverGroup: null,
    rosterMismatchAgeMs: 0,
    signerLeafMissingRetries: 0,
    welcomeRetriesExhausted: false,
    capacity: null,
    clientOutdated: null,
    ...over,
  };
}

/** The composer line exactly as Composition.tsx feeds it. */
async function lineFor(i: ShieldInputs, hasDraft: boolean) {
  const { protectedComposerLine } = await loadRules();
  const ex = explainShield(i);
  assert.ok(ex, "no shield");
  const presentation = shieldPresentation(ex.state);
  return {
    ex,
    line: protectedComposerLine({
      mode: presentation.composer,
      state: ex.state,
      notice: ex.notice ?? presentation.notice ?? "unverified",
      hasDraft,
    }),
  };
}

test("U4 capacity hides the composer behind its D35 notice", async () => {
  for (const [reason, notice] of [
    ["device_cap", "capacity_device_cap"],
    ["group_full", "capacity_group_full"],
  ] as const) {
    const { ex, line } = await lineFor(inputs({ capacity: { reason } }), true);
    assert.equal(ex.state, "capacity");
    assert.deepEqual(line, { kind: "notice", notice, draftKept: false });
  }
});

test("U4 client_outdated hides the composer behind the update notice", async () => {
  for (const native of [
    null,
    { verdict: "ok" } as unknown as TextChannelState,
  ]) {
    const { ex, line } = await lineFor(
      inputs({ clientOutdated: 2, native }),
      true,
    );
    assert.deepEqual(
      [ex.state, ex.notice],
      ["not_available", "client_outdated"],
    );
    assert.deepEqual(line, {
      kind: "notice",
      notice: "client_outdated",
      draftKept: false,
    });
  }
});

test("U4 the input exists only in the protected or grace state; loading fails closed", async () => {
  const { protectedComposerLine } = await loadRules();
  for (const state of PROTECTED_SHIELD_STATES) {
    const mode = shieldPresentation(state).composer;
    for (const hasDraft of [false, true]) {
      const line = protectedComposerLine({
        mode,
        state,
        notice: "not_available",
        hasDraft,
      });
      // S5b D14 (merge with S2): `grace` is the step 8 green with a tank in
      // Grace, so it sends like `protected`. No other state has the input.
      assert.equal(
        line.kind === "input",
        state === "protected" || state === "grace",
        state,
      );
      // a hidden composer is never the input, whatever the state
      assert.notEqual(
        protectedComposerLine({
          mode: "hidden",
          state,
          notice: "not_available",
          hasDraft,
        }).kind,
        "input",
        `hidden ${state}`,
      );
    }
  }
  assert.deepEqual(
    protectedComposerLine({
      mode: shieldPresentation("unverified").composer,
      state: "unverified",
      notice: "off_list_member",
      hasDraft: true,
    }),
    { kind: "sending_blocked" },
  );
  // re-securing keeps the draft; a loading shield is `disabled`, state null
  assert.deepEqual(
    protectedComposerLine({
      mode: shieldPresentation("resecuring").composer,
      state: "resecuring",
      notice: "resecuring",
      hasDraft: true,
    }),
    { kind: "notice", notice: "resecuring", draftKept: true },
  );
  assert.deepEqual(
    protectedComposerLine({
      mode: "disabled",
      state: null,
      notice: "resecuring",
      hasDraft: false,
    }),
    { kind: "notice", notice: "resecuring", draftKept: false },
  );
});

test("a recovery that stands still is what the composer says, whatever else the shield does", async () => {
  const { protectedComposerLine } = await loadRules();
  for (const state of PROTECTED_SHIELD_STATES) {
    const { composer: mode, notice } = shieldPresentation(state);
    for (const hasDraft of [false, true]) {
      const line = protectedComposerLine({
        mode,
        state,
        notice: notice ?? "recovering",
        hasDraft,
        recoveryStands: true,
      });
      assert.deepEqual(
        line,
        mode === "enabled"
          ? { kind: "input" }
          : { kind: "recovery", draftKept: hasDraft },
        state,
      );
    }
  }
  // The device that managed the channel is gone: a red state, and still this.
  const gone = explainShield(
    inputs({ seatListError: "signer_gone", recoveryOpen: true }),
  );
  assert.equal(gone?.state, "unverified");
  const all = code(COMPOSITION);
  assert.ok(
    all.includes(
      "const recoveryStands = useRecoveryStands(() => " +
        "protectedChannel() ? props.channel.id : undefined, );",
    ),
  );
  assert.ok(
    all.includes(
      "const protectedBlockedAction = () => recoveryStands() && protectedBlockedText() " +
        "? { label: recoveryCopy.openSettings(), onClick: () => openModal({ " +
        'type: "settings", config: "channel", context: props.channel, page: "protected", }), } ' +
        ": undefined;",
    ),
  );
  assert.ok(
    all.includes(
      'case "recovery": return line.draftKept ' +
        "? `${recoveryCopy.unfinished()} ${composerCopy.draftKept()}` " +
        ": recoveryCopy.unfinished();",
    ),
  );
});

test("a send that met the start of a recovery opens no error dialog", () => {
  assert.ok(
    code(COMPOSITION).includes(
      "catch (error) { storageCalledFull(channel.id, error); " +
        // It shows nothing itself: it only closes the box on a refusal
        "noteProtTankRefusal(client(), channel.id, error); " +
        "if (waitsForRecovery(error)) return; openModal({",
    ),
  );
});

test("U4 the composer reads the line, with the channel's name for the notice", () => {
  const blocked = code(
    COMPOSITION.slice(
      COMPOSITION.indexOf(
        "const protectedBlockedText = (): string | undefined => {",
      ),
      COMPOSITION.indexOf("const blockedText = () => {"),
    ),
  );
  assert.ok(
    blocked.includes(
      "const line = protectedComposerLine({ mode, " +
        "state: protectedShield()?.state ?? null, " +
        "notice: protectedNotice(), " +
        'hasDraft: mode === "disabled" && !!draft().content?.trim(), ' +
        "recoveryStands: recoveryStands(), });",
    ),
    `protectedBlockedText does not read the line: ${blocked}`,
  );
  // (FXU: the 5th arg is the signing-device ctx, pinned by its own test)
  assert.ok(
    blocked.includes(
      "noticeCopy( line.notice, null, null, props.channel.name ?? null, {",
    ),
    "the notice must carry the channel's display name",
  );
  assert.ok(blocked.includes('case "input": return undefined;'));
  assert.ok(
    blocked.includes(
      'case "sending_blocked": return composerCopy.sendingBlocked();',
    ),
  );
  assert.match(blocked, /const _exhaustive: never = line;/);
  assert.ok(!/channel\.id/.test(blocked), "an id reaches the copy");
});

test("U4 Review is offered only when the shield's reviewOffered is true (F1)", async () => {
  const { composerReviewOffered } = await loadRules();
  const view = (status: string, sameUser: boolean, pending: boolean) =>
    ({
      native: {
        owner_pin: { status, pending_signer: { same_user: sameUser } },
      },
      ownerChangePending: pending,
    }) as unknown as ProtectedChannelView;
  for (const v of [view("changed", true, false), view("pinned", true, true)]) {
    assert.equal(composerReviewOffered(v, true), true);
    for (const offered of [false, undefined, null, "true", 1]) {
      assert.equal(
        composerReviewOffered(v, offered),
        false,
        `offered ${String(offered)}`,
      );
    }
  }
  for (const v of [
    view("changed", false, true),
    view("pinned", true, false),
    null,
    undefined,
  ]) {
    assert.equal(composerReviewOffered(v, true), false);
  }
});

test("U4 Review opens the owner-review modal; the composer never confirms itself", () => {
  const body = code(
    functionBody(COMPOSITION, "function reviewOwnerChange() {"),
  );
  assert.equal(
    body,
    "const request: ProtectedOwnerReviewProps = { " +
      'type: "protected_owner_review", channel: props.channel, }; ' +
      "openModal(request);",
  );
  const all = code(COMPOSITION);
  assert.ok(!all.includes("confirmOwnerChange"), "the composer confirms");
  assert.ok(!all.includes("protectedUiOf"), "the composer reaches the bridge");
  // the modal is a union member (L9): no cast to the request type
  assert.equal((all.match(/\bModalRequest\b/g) ?? []).length, 0);
  assert.ok(
    COMPOSITION.includes(
      'import type { ProtectedOwnerReviewProps } from "@revolt/modal/modals/ProtectedOwnerReview";',
    ),
  );
});

// ---- FXU: the poisoned-group notice's signing-device ctx --------------------
// FXT2's `noticeCopy` says "Re-securing with a new group..." for a poisoned
// group only with `ctx.signingDevice: true`; the rule is `signingDeviceOf`
// (components/client/protectedSigningDevice.ts, spec'd there). Both places
// the composer renders the shield's notice pass it, un-negated.

test("FXU both composer shield notices pass signingDevice from signingDeviceOf", () => {
  const all = code(COMPOSITION);
  assert.ok(
    all.includes(
      "import { protectedSelfIds, signingDeviceOf, } from " +
        '"@revolt/client/protectedSigningDevice";',
    ),
    "the rule is imported from its module",
  );
  assert.ok(
    all.includes(
      "const protectedSigningDevice = () => " +
        "signingDeviceOf(protectedShield(), protectedSelfIds(client()));",
    ),
    "the rule reads the shield and the session's ids",
  );
  assert.equal((all.match(/\bsigningDeviceOf\(/g) ?? []).length, 1);
  // The composer line (not-protected states) ...
  const blocked = code(
    COMPOSITION.slice(
      COMPOSITION.indexOf(
        "const protectedBlockedText = (): string | undefined => {",
      ),
      COMPOSITION.indexOf("const blockedText = () => {"),
    ),
  );
  assert.ok(
    blocked.includes(
      "noticeCopy( line.notice, null, null, props.channel.name ?? null, " +
        "{ signingDevice: protectedSigningDevice(), " +
        "ownerUser: protectedOwnerUser(), }, );",
    ),
    `the composer line drops the ctx: ${blocked}`,
  );
  // The owner's own channel, and nobody's without a server or an account
  assert.ok(
    code(COMPOSITION).includes(
      "return self !== undefined && props.channel.server?.ownerId === self;",
    ),
  );
  // ... and the unverified banner.
  const marker = "{noticeCopy(protectedNotice(),";
  const at = COMPOSITION.indexOf(marker);
  assert.ok(at >= 0, `missing marker ${marker}`);
  assert.deepEqual(enclosingConditions(COMPOSITION, at), [
    'protectedChannel() && protectedShield()?.state === "unverified"',
  ]);
  const banner = code(
    COMPOSITION.slice(at, COMPOSITION.indexOf("</span>", at)),
  );
  assert.equal(
    banner,
    "{noticeCopy(protectedNotice(), null, null, null, { " +
      "signingDevice: protectedSigningDevice(), })}",
  );
  // Every ctx is the rule, un-negated; no other shield-notice render.
  assert.equal((all.match(/\bsigningDevice: /g) ?? []).length, 2);
  assert.equal(
    (all.match(/signingDevice: protectedSigningDevice\(\)/g) ?? []).length,
    2,
  );
  assert.ok(!all.includes("noticeCopy(protectedNotice())"));
});
