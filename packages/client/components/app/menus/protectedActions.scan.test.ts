// Source-scan spec for the message actions on Protected channels (W4 lanes
// C8 + C9, plan D2 / D11, product choice 1): `MessageContextMenu.tsx` and
// `MessageToolbar.tsx` cannot load under Node (Solid JSX, stoat.js, the
// client context), so this reads them as text and runs the "Copy text"
// helper from a type-stripped copy:
//
//  A1  the trust predicate is channel-keyed (`client().isProtectedChannel`),
//      never `isEncryptedMessage`, and `hidden()` is A2's
//      `protectedActionsBlocked(protectedRow(), action)`;
//  A2  edit, forward, publish, create thread, polls, report and the server
//      file actions are gated by `hidden(<action>)` as the FIRST condition;
//  A3  "Copy text" copies the decrypted `view.text` of an ok view only;
//      with no ok view it is hidden and copies nothing; server `content` is
//      read only on non-protected rows (and by `canForward` after its gate);
//  A4  reply, react, pin, delete, mark unread, copy link and copy id carry
//      no protected gate (their blocks are byte-identical to main 7fde1662);
//  A5  toolbar: edit gated by `protectedActionsBlocked(protectedRow(),
//      "edit")`; reply, react and delete unchanged; no GIF/sticker button;
//  A6  with the protected additions removed, both files are byte-identical
//      to origin/main 7fde1662 (non-protected behaviour unchanged); the
//      menu's later "Copy selected text" item is undone the same way, and
//      so are the encrypted-DM delete items (disappearing messages plan,
//      Slice 1), byte for byte;
//  A7  A2's action lists keep/hide what these menus rely on;
//  A8  no `styled(ImportedComponent, ...)` (blank page at boot);
//  A9  the plain delete blocks are byte-identical to main; the encrypted
//      delete items sit in their own blocks directly after them (the plain
//      block's `</Show>` is followed by them, nothing between), carry no
//      protected gate, and never call the server delete;
//  A10 Slice 2: timed plain messages cannot be forwarded, pinned or
//      crossposted, so Forward, Pin and Publish ask `timedMessageRefuses`
//      (one helper, `timedMessageActions.ts`), each with its own action;
//      reply, copy, react, delete and report do not; the toolbar offers
//      none of the three itself (its "more" button opens this menu).
//
// Run: node --test --conditions=browser \
//   components/app/menus/protectedActions.scan.test.ts
// `PROTECTED_MENU_TSX=<path>` / `PROTECTED_TOOLBAR_TSX=<path>` scan other
// copies (named controls).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

import {
  PROTECTED_HIDDEN_ACTIONS,
  PROTECTED_KEPT_ACTIONS,
  protectedActionsBlocked,
} from "../../client/protectedShield.ts";

const MENU = readFileSync(
  process.env.PROTECTED_MENU_TSX ||
    new URL("./MessageContextMenu.tsx", import.meta.url),
  "utf8",
);
const TOOLBAR = readFileSync(
  process.env.PROTECTED_TOOLBAR_TSX ||
    new URL(
      "../../ui/components/features/messaging/elements/MessageToolbar.tsx",
      import.meta.url,
    ),
  "utf8",
);

/**
 * sha256 of the two files on origin/main 7fde1662 (v0.70.0), merged into
 * this branch. The menu is unchanged since the W4b checkpoint 7a1e03ca;
 * main's toolbar adds only a `_modern` style block to `Base` (was 7d3c377a).
 */
const MENU_BASE_SHA256 =
  "2cc93b651f818f7de53fdd8edccf6124a26ca92f3c7fd8b6ca59859fc9905946";
const TOOLBAR_BASE_SHA256 =
  "1c7f892829c3135122ef391af6606f919d57d79bce125d38a95330812abd68b0";

// ---- Source helpers ---------------------------------------------------------

function between(src: string, start: string, end: string, from = 0): string {
  const a = src.indexOf(start, from);
  assert.ok(a >= 0, `missing: ${start}`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b >= 0, `missing end ${end} after ${start}`);
  return src.slice(a, b + end.length);
}

function count(src: string, needle: string): number {
  return src.split(needle).length - 1;
}

/** The `<Show ...>` opening tag (its `when`) enclosing `anchor`. */
function showWhen(src: string, anchor: string): string {
  const at = src.indexOf(anchor);
  assert.ok(at >= 0, `missing: ${anchor}`);
  assert.equal(count(src, anchor), 1, `ambiguous: ${anchor}`);
  const open = src.lastIndexOf("<Show", at);
  assert.ok(open >= 0, `no <Show> before ${anchor}`);
  const tagEnd = src.indexOf("\n        >", open);
  const inline = src.indexOf(">\n", open);
  const end = tagEnd >= 0 && tagEnd < at ? tagEnd : inline;
  return src.slice(open, end);
}

/** The whole `<Show>...</Show>` block enclosing `anchor`. */
function showBlock(src: string, anchor: string): string {
  const at = src.indexOf(anchor);
  assert.ok(at >= 0, `missing: ${anchor}`);
  const open = src.lastIndexOf("<Show", at);
  const close = src.indexOf("</Show>", at);
  assert.ok(open >= 0 && close >= 0, `no <Show> around ${anchor}`);
  return src.slice(open, close + "</Show>".length);
}

/** The first condition of a `when={ a && b }` / `if ( a || b )` list. */
function firstCondition(when: string): string {
  const m = /(?:when=\{\s*|if \(\s*|=>\s*)([^\n]+)/.exec(when);
  assert.ok(m, `no condition in ${when}`);
  return m![1].trim();
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const HELPERS = between(
  MENU,
  "  /**\n   * Whether this message is in a Protected channel",
  "\n  };\n",
);
const MENU_PROTECTED_ROW = between(MENU, "const protectedRow = () =>", ";\n");
const MENU_HIDDEN = between(MENU, "const hidden = (", ";\n");
const COPYABLE = between(MENU, "const copyableText = ", "\n  };\n");
const COPY_TEXT_FN = between(MENU, "function copyText() {", "\n  }\n");
const CAN_FORWARD = between(MENU, "const canForward = () =>", ";\n");
const CAN_PUBLISH = between(MENU, "const canPublish = () => {", "\n  };\n");

const TOOLBAR_PROTECTED_ROW = between(
  TOOLBAR,
  "const protectedRow = () =>",
  ";\n",
);

// ---- A1 ---------------------------------------------------------------------

test("A1: the predicate is channel-keyed, never isEncryptedMessage", () => {
  for (const def of [MENU_PROTECTED_ROW, TOOLBAR_PROTECTED_ROW]) {
    assert.match(def, /client\(\)\.isProtectedChannel\(/);
    assert.match(def, /\.channelId\)/);
    assert.doesNotMatch(def, /isEncrypted|serverActionsBlocked|e2ee/);
  }
  assert.match(
    MENU_HIDDEN,
    /protectedActionsBlocked\(protectedRow\(\), action\)/,
  );
  assert.match(
    MENU,
    /import \{\s*type ProtectedAction,\s*protectedActionsBlocked,\s*\} from "@revolt\/client\/protectedShield";/,
  );
  assert.match(
    TOOLBAR,
    /import \{ protectedActionsBlocked \} from "@revolt\/client\/protectedShield";/,
  );
  // The DM/group gates are untouched: no protected term leaks into them.
  for (const gate of [
    between(MENU, "const isEncrypted = () =>", ";\n"),
    between(MENU, "const actionsBlocked = () =>", ";\n"),
    between(TOOLBAR, "const encrypted = () =>", ";\n"),
    between(TOOLBAR, "const contentActionsBlocked = () =>", ";\n"),
  ]) {
    assert.doesNotMatch(gate, /protected|hidden\(/i);
  }
});

// ---- A2 ---------------------------------------------------------------------

test("A2: every hidden action is gated by hidden(<action>) first", () => {
  const gated: Array<[string, string]> = [
    ["<Trans>Edit message</Trans>", '!hidden("edit") &&'],
    ["<Trans>Create thread</Trans>", '!hidden("create_thread") &&'],
    ["<Trans>End poll now</Trans>", '!hidden("poll") &&'],
    ["<Trans>Report message</Trans>", '!hidden("report") &&'],
  ];
  for (const [anchor, gate] of gated) {
    assert.equal(firstCondition(showWhen(MENU, anchor)), gate, anchor);
  }
  assert.equal(firstCondition(CAN_FORWARD), '!hidden("forward") &&');
  assert.equal(
    firstCondition(CAN_PUBLISH.slice(CAN_PUBLISH.indexOf("if ("))),
    'hidden("publish") ||',
  );
  assert.match(
    showWhen(MENU, "<Trans>Open file</Trans>"),
    /<Show when=\{props\.file && !hidden\("attachments"\)\}/,
  );
  // Forward / Publish render only through their predicates.
  assert.match(
    showWhen(MENU, "<Trans>Forward</Trans>"),
    /when=\{canForward\(\)\}/,
  );
  assert.match(
    showWhen(MENU, "<Trans>Publish</Trans>"),
    /when=\{canPublish\(\)\}/,
  );
  // Choice 1: report hidden; the modal is opened from one place only.
  assert.equal(count(MENU, 'type: "report_content"'), 1);
  assert.equal(count(MENU, "onClick={report}"), 1);
});

// ---- A3 ---------------------------------------------------------------------

function loadCopyable(
  protectedRow: boolean,
  view: unknown,
  content: string,
): string | null {
  const ts = [
    "((protectedRow, protectedView, props) => {",
    COPYABLE.trim(),
    "return copyableText;",
    "})",
  ].join("\n");
  const make = new Function(`return ${stripTypeScriptTypes(ts)};`)();
  return make(
    () => protectedRow,
    () => view,
    { message: { content, id: "01M", channelId: "01C" } },
  )();
}

const OK = {
  status: "ok",
  text: "decrypted",
  replies: [],
  senderVerified: true,
  tsSkew: false,
  cid: "c",
};

test("A3: Copy text copies the decrypted view.text only", () => {
  assert.equal(loadCopyable(true, OK, "SERVER"), "decrypted");
  for (const view of [
    null,
    undefined,
    { status: "pending" },
    { status: "marker", kind: "replay" },
    { status: "bogus", text: "x" },
    // files only: there is no text to copy
    { ...OK, text: "" },
    { ...OK, text: "  " },
  ]) {
    assert.equal(loadCopyable(true, view, "SERVER"), null);
  }
  assert.equal(loadCopyable(false, OK, "plain"), "plain");
  assert.equal(loadCopyable(false, null, ""), "");

  assert.match(
    showWhen(MENU, "<Trans>Copy text</Trans>"),
    /<Show when=\{copyableText\(\) !== null\}/,
  );
  assert.match(COPY_TEXT_FN, /const text = copyableText\(\);/);
  assert.match(COPY_TEXT_FN, /if \(text === null\) return;/);
  assert.match(COPY_TEXT_FN, /navigator\.clipboard\.writeText\(text\);/);
  assert.doesNotMatch(COPY_TEXT_FN, /content/);

  // Server content is read in exactly two places: the non-protected branch
  // of copyableText, and canForward behind its hidden("forward") gate.
  const reads = MENU.match(/props\.message!?\.content\b/g) ?? [];
  assert.equal(reads.length, 2, "props.message.content reads");
  assert.match(
    COPYABLE,
    /if \(!protectedRow\(\)\) return props\.message!\.content;/,
  );
  assert.ok(
    CAN_FORWARD.indexOf('!hidden("forward")') < CAN_FORWARD.indexOf(".content"),
  );
  // The view is only asked for on a protected row.
  assert.match(
    HELPERS,
    /useProtectedMessage\(\(\) =>\s*protectedRow\(\) \? props\.message!\.id : undefined,?\s*\)/,
  );
});

// ---- A4 ---------------------------------------------------------------------

test("A4: kept actions carry no protected gate", () => {
  for (const anchor of [
    "<Trans>Reply</Trans>",
    "<Trans>React</Trans>",
    "<Trans>Unpin message</Trans>",
    "<Trans>Delete message</Trans>",
    "<Trans>Delete for me</Trans>",
    "<Trans>Delete for everyone</Trans>",
    "<Trans>Mark as unread</Trans>",
    "<Trans>Copy message ID</Trans>",
    "<Trans>Remove all reactions</Trans>",
    "<UnicodeEmoji emoji={emoji} />",
  ]) {
    assert.doesNotMatch(
      showBlock(MENU, anchor),
      /hidden\(|protectedRow|protectedView|isProtected/,
      anchor,
    );
  }
  // Copy message link sits outside any protected Show.
  const link = MENU.indexOf("<Trans>Copy message link</Trans>");
  const last = MENU.lastIndexOf("</Show>", link);
  const lastOpen = MENU.lastIndexOf("<Show", link);
  assert.ok(lastOpen < last, "Copy message link is not wrapped");
});

// ---- A5 ---------------------------------------------------------------------

/** The toolbar `<Show>` source up to the `<icon ` it wraps. */
function toolbarShow(icon: string): string {
  const at = TOOLBAR.indexOf(`<${icon} `);
  assert.ok(at >= 0, `missing <${icon}`);
  const open = TOOLBAR.lastIndexOf("<Show", at);
  assert.ok(open >= 0, `no <Show> before <${icon}`);
  return TOOLBAR.slice(open, at);
}

test("A5: toolbar hides edit only; no GIF/sticker button", () => {
  const edit = toolbarShow("MdEdit");
  assert.match(edit, /author\?\.self/);
  assert.equal(
    firstCondition(edit),
    '!protectedActionsBlocked(protectedRow(), "edit") &&',
  );
  assert.equal(count(TOOLBAR, "protectedActionsBlocked(protectedRow()"), 1);
  assert.equal(count(TOOLBAR, "protectedRow()"), 1);
  for (const icon of ["MdReply", "MdEmojiEmotions", "MdDelete"]) {
    assert.doesNotMatch(toolbarShow(icon), /protected/i, icon);
  }
  // The second trash icon is the encrypted-DM "Delete for me" (A9)
  assert.equal(count(TOOLBAR, "<MdDelete "), 2);
  assert.doesNotMatch(
    between(TOOLBAR, "<Show when={deleteForMeOffered()}>", "</Show>"),
    /protected/i,
  );
  assert.doesNotMatch(
    TOOLBAR,
    /onClickGif|onClickSticker|MdGif|MdSticker|gif_box|"gif"|"stickers"/,
  );
});

// ---- A6 ---------------------------------------------------------------------

/** Undo exactly the protected additions; each must occur exactly once. */
function normalise(
  src: string,
  edits: Array<[string, string]>,
  cuts: Array<[string, string]>,
): string {
  let out = src;
  for (const [start, end] of cuts) {
    const block = between(out, start, end);
    out = out.replace(block, "");
  }
  for (const [now, base] of edits) {
    assert.equal(count(out, now), 1, `expected once: ${JSON.stringify(now)}`);
    out = out.replace(now, base);
  }
  return out;
}

// Re-pinned for the encrypted-DM delete items (disappearing messages plan,
// Slice 1). Not a protected addition: an encrypted 1:1 DM row had no
// delete at all (it has no server copy) and now offers "Delete for me"
// and, on one's own row, "Delete for everyone". The plain delete blocks
// stay as they were (A9). These additions are undone byte for byte below,
// so the base hashes still pin main 7fde1662 and any other edit, or any
// edit to these blocks, still fails A6.
const MENU_DELETE_IMPORT =
  'import { encryptedDeleteChoices } from "@revolt/client/e2eeDeleteMenu";\n';
const MENU_DELETE_HELPERS = `
  /**
   * The delete items of an encrypted 1:1 DM row (plan Slice 1). It has no
   * server copy, so the delete above never applies to it. "Delete for
   * everyone" needs one's own row and every device of the other person
   * able to honor it; the hints are reactive and the bridge checks again.
   */
  const encryptedDelete = () =>
    encryptedDeleteChoices({
      encrypted: isEncrypted(),
      directMessage: props.message!.channel?.type === "DirectMessage",
      own: !!props.message!.author?.self,
      system: !!props.message!.systemMessage,
      marker: !!e2ee?.rowMarker(props.message!.id),
      canDeleteForMe: !!e2ee?.canDeleteForMe(props.message!),
      canDeleteForEveryone: !!e2ee?.canDeleteForEveryone(props.message!),
    });

  /**
   * Ask before an encrypted delete. Neither can be undone, so the plain
   * delete's shift-click shortcut does not apply.
   */
  function deleteEncrypted(scope: "me" | "everyone") {
    openModal({
      type: "delete_message",
      message: props.message!,
      scope,
    });
  }
`;
const MENU_DELETE_ITEMS = `        <Show when={encryptedDelete().forMe}>
          <ContextMenuButton
            icon={MdDelete}
            onClick={() => deleteEncrypted("me")}
            destructive
          >
            <Trans>Delete for me</Trans>
          </ContextMenuButton>
        </Show>
        <Show when={encryptedDelete().forEveryone}>
          <ContextMenuButton
            icon={MdDelete}
            onClick={() => deleteEncrypted("everyone")}
            destructive
          >
            <Trans>Delete for everyone</Trans>
          </ContextMenuButton>
        </Show>
`;
const TOOLBAR_DELETE_HELPERS = `
  /**
   * An encrypted 1:1 DM row has no server copy, so the delete above never
   * applies to it. The toolbar offers "Delete for me", always behind its
   * confirm; "Delete for everyone" is in the message menu.
   */
  const deleteForMeOffered = () =>
    !!message &&
    encryptedDeleteChoices({
      encrypted: encrypted(),
      directMessage: message.channel?.type === "DirectMessage",
      own: !!message.author?.self,
      system: !!message.systemMessage,
      marker: !!e2ee?.rowMarker(message.id),
      canDeleteForMe: !!e2ee?.canDeleteForMe(message),
      canDeleteForEveryone: !!e2ee?.canDeleteForEveryone(message),
    }).forMe;

  /**
   * Ask before deleting this device's copy; there is no shift-click skip
   */
  function deleteForMe() {
    if (!message || !deleteForMeOffered()) return;
    openModal({ type: "delete_message", message, scope: "me" });
  }
`;
const TOOLBAR_DELETE_ITEM = `      <Show when={deleteForMeOffered()}>
        <div class={tool()} onClick={deleteForMe}>
          <Ripple />
          <MdDelete {...iconSize(20)} />
        </div>
      </Show>
`;

// Re-pinned for Slice 2: timed plain messages cannot be forwarded/pinned/
// crossposted (the server refuses all three with FailedValidation), so the
// menu hides them on a row whose `ephemeralExpiresAt` is set. One import
// and one line per gate; nothing else in the menu moved, the toolbar did
// not change (it has none of the three).
const MENU_TIMED_IMPORT =
  'import { timedMessageRefuses } from "./timedMessageActions";\n';
const MENU_TIMED_GATES = {
  forward: '    !timedMessageRefuses(props.message!, "forward") &&\n',
  publish: '      timedMessageRefuses(message, "publish") ||\n',
  pin: '            !timedMessageRefuses(props.message!, "pin") &&\n',
} as const;

// A reaction or a pin that its channel refuses closes that channel's box and
// says why (`useActionRefusal`; actionRefusal.test.ts runs it). Any other
// failure ends as it did: shown where it was shown, thrown on where nothing
// caught it. Undone byte for byte, so the base hash stays.
const MENU_REFUSAL: Array<[string, string]> = [
  ['import { useActionRefusal } from "./useActionRefusal";\n', ""],
  ["  const actionRefusal = useActionRefusal();\n", ""],
  [
    `  /** A reaction or a pin that failed */
  function actionFailed(error: unknown) {
    showError(actionRefusal(props.message!.channelId, error) ?? error);
  }

  /** Only what the channel refuses is said; the rest stays as it was */
  function actionFailedQuietly(error: unknown) {
    const said = actionRefusal(props.message!.channelId, error);
    if (said === null) throw error;
    showError(said);
  }

`,
    "",
  ],
  ["    ).catch(actionFailed);\n", "    ).catch(showError);\n"],
  [".unpin().catch(actionFailed)", ".unpin().catch(showError)"],
  [".pin().catch(actionFailed)", ".pin().catch(showError)"],
  [
    `            onClick={() =>
              props.message!.clearReactions().catch(actionFailedQuietly)
            }
            destructive
            buttonContent=`,
    `            onClick={() => props.message!.clearReactions()}
            destructive
            buttonContent=`,
  ],
  [
    `                  onClick={() =>
                    props.message!.unreact(key, true).catch(actionFailedQuietly)
                  }
`,
    `                  onClick={() => props.message!.unreact(key, true)}
`,
  ],
  [
    `            onClick={() =>
              props.message!.clearReactions().catch(actionFailedQuietly)
            }
            destructive
          >
`,
    `            onClick={() => props.message!.clearReactions()}
            destructive
          >
`,
  ],
];

test("A6: non-protected source is byte-identical to main 7fde1662", () => {
  const menu = normalise(
    MENU,
    [
      ...MENU_REFUSAL,
      // The encrypted-DM delete items (see MENU_DELETE_HELPERS)
      [MENU_DELETE_IMPORT, ""],
      [MENU_DELETE_HELPERS, ""],
      [MENU_DELETE_ITEMS, ""],
      [
        'import {\n  type ProtectedAction,\n  protectedActionsBlocked,\n} from "@revolt/client/protectedShield";\nimport { useProtectedMessage } from "@revolt/client/useProtectedChannel";\n',
        "",
      ],
      // Not a protected addition (Slice 2: timed plain messages cannot be
      // forwarded/pinned/crossposted). Undone byte for byte so the pin
      // stays on 7fde1662; A10 checks where these three gates sit.
      [MENU_TIMED_IMPORT, ""],
      [MENU_TIMED_GATES.forward, ""],
      [MENU_TIMED_GATES.publish, ""],
      [MENU_TIMED_GATES.pin, ""],
      // Not a protected addition: "Copy link" writes the app's public address
      // instead of the page's, which nobody else can open from a native app.
      ['import { appOrigin } from "@revolt/common/lib/appOrigin";\n', ""],
      ["`${appOrigin()}${", "`${location.origin}${"],
      // Not a protected addition: a temporary guest gets no Forward, Publish,
      // Create thread or Pin. These six entries undo the guest import, the
      // `guest()` helper and its four gates, so the pin stays on main's
      // bytes. Each guest gate sits after the protected gate and, on
      // Forward, Publish and Pin, after the timed gate, which the entries
      // above undo first (A2 still reads the first condition, A10 the timed
      // gate's place). Each entry carries the line beside its gate, so a
      // guest gate anywhere else fails A6.
      ['import { isGuestUser } from "@revolt/client/guestPolicy";\n', ""],
      [
        "\n  /**\n   * Whether the viewer is a temporary guest. A guest gets no Forward,\n   * Publish, Create thread or Pin.\n   */\n  const guest = () => isGuestUser(client().user);\n",
        "",
      ],
      [
        '    !hidden("forward") &&\n    !guest() &&\n',
        '    !hidden("forward") &&\n',
      ],
      [
        '      hidden("publish") ||\n      guest() ||\n',
        '      hidden("publish") ||\n',
      ],
      [
        '            !hidden("create_thread") &&\n            !guest() &&\n',
        '            !hidden("create_thread") &&\n',
      ],
      [
        '            !guest() &&\n            !props.message!.isEphemeral &&\n            !isEncrypted() &&\n            (props.message!.channel?.type === "DirectMessage" ||\n',
        '            !props.message!.isEphemeral &&\n            !isEncrypted() &&\n            (props.message!.channel?.type === "DirectMessage" ||\n',
      ],
      ['    !hidden("forward") &&\n', ""],
      ['      hidden("publish") ||\n', ""],
      [' && !hidden("attachments")', ""],
      ['            !hidden("create_thread") &&\n', ""],
      ['            !hidden("edit") &&\n', ""],
      ['            !hidden("poll") &&\n', ""],
      ['            !hidden("report") &&\n', ""],
      [
        "    const text = copyableText();\n    if (text === null) return;\n    navigator.clipboard.writeText(text);\n",
        "    navigator.clipboard.writeText(props.message!.content);\n",
      ],
      [
        "        <Show when={copyableText() !== null}>\n          <ContextMenuButton icon={MdContentCopy} onClick={copyText}>\n            <Trans>Copy text</Trans>\n          </ContextMenuButton>\n        </Show>\n",
        "        <ContextMenuButton icon={MdContentCopy} onClick={copyText}>\n          <Trans>Copy text</Trans>\n        </ContextMenuButton>\n",
      ],
      // Not a protected addition: "Copy selected text" landed on main after
      // 7fde1662. It is undone here so the pin stays on that commit's bytes;
      // it reads the on-screen selection only, never `content` (A3 counts).
      [
        'import { Accessor, For, Match, Show, Switch, untrack } from "solid-js";\n',
        'import { Accessor, For, Match, Show, Switch } from "solid-js";\n',
      ],
      ['import { selectedTextInMessage } from "./messageSelection";\n', ""],
      [
        '  /**\n   * The highlighted text, when the highlight touches this message. Read\n   * once: this component is created as the menu opens, and the menu offers\n   * what was selected at that moment.\n   */\n  const selectedText = untrack(() =>\n    props.message ? selectedTextInMessage(props.message.id) : "",\n  );\n\n  /**\n   * Copy the highlighted text to clipboard\n   */\n  function copySelectedText() {\n    navigator.clipboard.writeText(selectedText);\n  }\n\n',
        "",
      ],
      [
        "        <Show when={selectedText}>\n          <ContextMenuButton icon={MdContentCopy} onClick={copySelectedText}>\n            <Trans>Copy selected text</Trans>\n          </ContextMenuButton>\n        </Show>\n",
        "",
      ],
    ],
    [
      [
        "\n  /**\n   * Whether this message is in a Protected channel",
        "\n  };\n",
      ],
    ],
  );
  assert.equal(sha256(menu), MENU_BASE_SHA256, "MessageContextMenu.tsx");

  const toolbar = normalise(
    TOOLBAR,
    [
      // The encrypted-DM delete item, first: its import sits inside the
      // two-line import the protected edit below undoes
      [MENU_DELETE_IMPORT, ""],
      [TOOLBAR_DELETE_HELPERS, ""],
      [TOOLBAR_DELETE_ITEM, ""],
      [
        'import { useClient, useE2EE, useUser } from "@revolt/client";\nimport { protectedActionsBlocked } from "@revolt/client/protectedShield";\n',
        'import { useE2EE, useUser } from "@revolt/client";\n',
      ],
      ["  const client = useClient();\n", ""],
      [
        '      <Show\n        when={\n          !protectedActionsBlocked(protectedRow(), "edit") &&\n          !contentActionsBlocked() &&\n          message?.author?.self\n        }\n      >\n',
        "      <Show when={!contentActionsBlocked() && message?.author?.self}>\n",
      ],
    ],
    [
      [
        "\n  /**\n   * Whether this message is in a Protected channel",
        "channelId);\n",
      ],
    ],
  );
  assert.equal(sha256(toolbar), TOOLBAR_BASE_SHA256, "MessageToolbar.tsx");
});

// ---- A7 ---------------------------------------------------------------------

test("A7: A2 keeps and hides what these menus rely on", () => {
  for (const a of ["reply", "react", "pin", "delete", "copy", "mark_unread"]) {
    assert.ok((PROTECTED_KEPT_ACTIONS as readonly string[]).includes(a), a);
    assert.equal(protectedActionsBlocked(true, a as never), false, a);
  }
  for (const a of [
    "edit",
    "forward",
    "publish",
    "create_thread",
    "report",
    "poll",
    "attachments",
    "gif",
    "stickers",
  ]) {
    assert.ok((PROTECTED_HIDDEN_ACTIONS as readonly string[]).includes(a), a);
    assert.equal(protectedActionsBlocked(true, a as never), true, a);
    assert.equal(protectedActionsBlocked(false, a as never), false, a);
  }
  // Every action string the menus pass is a real ProtectedAction.
  const used = [
    ...(MENU.match(/hidden\("([a-z_]+)"\)/g) ?? []),
    ...(TOOLBAR.match(/protectedRow\(\), "([a-z_]+)"\)/g) ?? []),
  ].map((m) => /"([a-z_]+)"/.exec(m)![1]);
  assert.ok(used.length >= 8, "gates found");
  for (const a of used) {
    assert.ok(
      (PROTECTED_HIDDEN_ACTIONS as readonly string[]).includes(a),
      `${a} is not a hidden action`,
    );
  }
});

// ---- A8 ---------------------------------------------------------------------

test("A8: no styled(ImportedComponent, ...)", () => {
  for (const src of [MENU, TOOLBAR]) {
    for (const m of src.matchAll(/\bstyled\(\s*([^,\s)]+)/g)) {
      assert.match(m[1], /^["']/, `styled(${m[1]}, ...)`);
    }
  }
});

// ---- A9 ---------------------------------------------------------------------

test("A9: plain delete unchanged; encrypted delete beside it", () => {
  // The plain (server) delete: the same gate and handler as main
  assert.equal(
    showBlock(MENU, "<Trans>Delete message</Trans>"),
    `<Show
          when={
            !props.message!.isEphemeral &&
            !isEncrypted() &&
            (props.message!.author?.self ||
              props.message!.channel?.havePermission("ManageMessages"))
          }
        >
          <ContextMenuButton
            icon={MdDelete}
            onClick={deleteMessage}
            destructive
          >
            <Trans>Delete message</Trans>
          </ContextMenuButton>
        </Show>`,
  );
  assert.equal(count(MENU, "onClick={deleteMessage}"), 1);
  assert.match(
    between(TOOLBAR, "function deleteMessage(ev: MouseEvent) {", "\n  }\n"),
    /^function deleteMessage\(ev: MouseEvent\) \{\n {4}if \(encrypted\(\)\) return;\n/,
  );
  assert.equal(
    between(
      TOOLBAR,
      "      <Show\n        when={\n          !encrypted() &&",
      "</Show>",
    ),
    `      <Show
        when={
          !encrypted() &&
          (message?.author?.self ||
            message?.channel?.havePermission("ManageMessages"))
        }
      >
        <div class={tool()} onClick={deleteMessage}>
          <Ripple />
          <MdDelete {...iconSize(20)} />
        </div>
      </Show>`,
  );
  // The encrypted items open the confirm with their scope, never the
  // server delete, and are reachable only through their own predicate
  for (const fn of [
    between(MENU, "function deleteEncrypted(", "\n  }\n"),
    between(TOOLBAR, "function deleteForMe() {", "\n  }\n"),
  ]) {
    assert.match(fn, /type: "delete_message"/);
    assert.match(fn, /scope/);
    assert.doesNotMatch(fn, /\.delete\(|shiftKey/);
  }
  assert.equal(count(MENU, 'deleteEncrypted("me")'), 1);
  assert.equal(count(MENU, 'deleteEncrypted("everyone")'), 1);
  assert.match(
    showBlock(MENU, "<Trans>Delete for me</Trans>"),
    /^<Show when=\{encryptedDelete\(\)\.forMe\}>[\s\S]*deleteEncrypted\("me"\)/,
  );
  assert.match(
    showBlock(MENU, "<Trans>Delete for everyone</Trans>"),
    /^<Show when=\{encryptedDelete\(\)\.forEveryone\}>[\s\S]*deleteEncrypted\("everyone"\)/,
  );
  assert.equal(count(TOOLBAR, "onClick={deleteForMe}"), 1);

  // Right beside the plain delete, nothing between: A6 undoes these blocks
  // wherever they are, so without this they could move into another
  // section (or under another gate) with every hash still green
  const plainMenu = showBlock(MENU, "<Trans>Delete message</Trans>");
  const menuEnd = MENU.indexOf(plainMenu) + plainMenu.length;
  assert.equal(
    MENU.slice(menuEnd, menuEnd + 1 + MENU_DELETE_ITEMS.length),
    "\n" + MENU_DELETE_ITEMS,
    "the encrypted menu items follow the plain delete's </Show> directly",
  );
  const plainTool = between(
    TOOLBAR,
    "      <Show\n        when={\n          !encrypted() &&",
    "</Show>",
  );
  const toolEnd = TOOLBAR.indexOf(plainTool) + plainTool.length;
  assert.equal(
    TOOLBAR.slice(toolEnd, toolEnd + 1 + TOOLBAR_DELETE_ITEM.length),
    "\n" + TOOLBAR_DELETE_ITEM,
    "the encrypted toolbar item follows the plain trash icon's </Show>",
  );
});

// ---- A10 --------------------------------------------------------------------

test("A10: Forward, Pin and Publish are hidden on a timed message", () => {
  // One import, from the one helper, and exactly three calls
  assert.equal(count(MENU, MENU_TIMED_IMPORT), 1);
  assert.equal(count(MENU, "timedMessageActions"), 1);
  assert.equal(count(MENU, "timedMessageRefuses("), 3);
  for (const gate of Object.values(MENU_TIMED_GATES)) {
    assert.equal(count(MENU, gate), 1, gate);
  }

  // Forward: in canForward, right after the protected gate
  assert.match(
    CAN_FORWARD,
    /^const canForward = \(\) =>\n {4}!hidden\("forward"\) &&\n {4}!timedMessageRefuses\(props\.message!, "forward"\) &&\n/,
  );
  // Publish: in canPublish's refusal list, right after the protected gate
  assert.match(
    CAN_PUBLISH,
    /\n {6}hidden\("publish"\) \|\|\n {6}timedMessageRefuses\(message, "publish"\) \|\|\n/,
  );
  assert.match(CAN_PUBLISH, /const message = props\.message!;/);
  // Pin: the first condition of the pin item's Show. The helper keeps
  // "Unpin message" on a pinned row; the click still does both.
  const pin = showWhen(MENU, "<Trans>Pin message</Trans>");
  assert.equal(firstCondition(pin), MENU_TIMED_GATES.pin.trim());
  assert.equal(
    pin,
    showWhen(MENU, "<Trans>Unpin message</Trans>"),
    "Pin and Unpin are one item",
  );
  const pinBlock = showBlock(MENU, "<Trans>Pin message</Trans>");
  assert.match(pinBlock, /props\.message!\.unpin\(\)\.catch\(actionFailed\)/);
  assert.match(pinBlock, /props\.message!\.pin\(\)\.catch\(actionFailed\)/);

  // Forward / Publish / Pin open or call nothing outside those gates
  assert.equal(count(MENU, 'type: "forward_message"'), 1);
  assert.equal(count(MENU, "<Trans>Forward</Trans>"), 1);
  assert.equal(count(MENU, ".publish()"), 1);
  assert.equal(count(MENU, "onClick={publish}"), 1);
  assert.equal(count(MENU, ".pin()"), 1);

  // Reply, copy, react, delete and report never ask the helper
  for (const anchor of [
    "<Trans>Reply</Trans>",
    "<Trans>Copy text</Trans>",
    "<Trans>Copy selected text</Trans>",
    "<Trans>React</Trans>",
    "<Trans>Delete message</Trans>",
    "<Trans>Delete for me</Trans>",
    "<Trans>Delete for everyone</Trans>",
    "<Trans>Report message</Trans>",
    "<UnicodeEmoji emoji={emoji} />",
  ]) {
    assert.doesNotMatch(showBlock(MENU, anchor), /timed/i, anchor);
  }
  assert.doesNotMatch(between(MENU, "const canReact = () =>", ";\n"), /timed/i);

  // The toolbar offers none of the three itself; its "more" button opens
  // this same menu for the same message, so the gates above cover it
  assert.doesNotMatch(
    TOOLBAR,
    /MdForward|MdPin|MdCampaign|forward_message|\.pin\(|\.unpin\(|\.publish\(/,
  );
  assert.match(
    TOOLBAR,
    /contextMenu: \(\) => \(\n\s+<MessageContextMenu message=\{message!\} reactPicker=\{reactPicker\} \/>/,
  );
});
