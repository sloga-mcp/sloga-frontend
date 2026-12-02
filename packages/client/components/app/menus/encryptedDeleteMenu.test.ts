// The delete items of a message row (disappearing messages plan, Slice 1,
// owner decision "Delete for encrypted messages"). The menu and the
// toolbar cannot load under Node (Solid JSX, stoat.js, the client
// context), so their delete predicates are cut from the source, stripped
// of types and run against stub rows with the real helper:
//
//  D1  the matrix own/other x encrypted/plain/protected x capable/not x
//      marker, plus groups, other system lines and an old shell: plain and
//      protected rows keep the server delete only; an encrypted 1:1 row
//      offers "Delete for me", and "Delete for everyone" on one's own row
//      only while the other person's devices can honor it, even when the
//      bridge's hint says yes for someone else's row; a "deleted" /
//      "expired" line offers nothing (E2EEMarkerRow's house style);
//  D2  what the user is told after a delete for everyone, per result;
//  D3  the confirm dialog: the exact English, no promise of certainty, the
//      encrypted path never calls the server delete;
//  D4  waiting deletes that end badly reach the snackbar once.
//
// Run: node --test --conditions=browser \
//   components/app/menus/encryptedDeleteMenu.test.ts
// Named controls: ENCRYPTED_DELETE_MENU_TSX / _TOOLBAR_TSX / _HELPER_TS /
// _MODAL_TSX / _WORKER_TSX scan other copies.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

type Choices = { forMe: boolean; forEveryone: boolean };
type Helper = {
  encryptedDeleteChoices(row: Record<string, boolean>): Choices;
  deleteForEveryoneCopy(result: unknown): string;
};

const env = process.env;
const read = (override: string | undefined, rel: string) =>
  readFileSync(override || new URL(rel, import.meta.url), "utf8");

const MENU = read(env.ENCRYPTED_DELETE_MENU_TSX, "./MessageContextMenu.tsx");
const TOOLBAR = read(
  env.ENCRYPTED_DELETE_TOOLBAR_TSX,
  "../../ui/components/features/messaging/elements/MessageToolbar.tsx",
);
const MODAL = read(
  env.ENCRYPTED_DELETE_MODAL_TSX,
  "../../modal/modals/DeleteMessage.tsx",
);
const WORKER = read(
  env.ENCRYPTED_DELETE_WORKER_TSX,
  "../../client/E2EERetractNoticeWorker.tsx",
);
const helper = (await import(
  env.ENCRYPTED_DELETE_HELPER_TS
    ? pathToFileURL(env.ENCRYPTED_DELETE_HELPER_TS).href
    : "../../client/e2eeDeleteMenu.ts"
)) as Helper;

// ---- Source helpers ---------------------------------------------------------

function between(src: string, start: string, end: string): string {
  const a = src.indexOf(start);
  assert.ok(a >= 0, `missing: ${start}`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b >= 0, `missing end ${end} after ${start}`);
  return src.slice(a, b + end.length);
}

function count(src: string, needle: string): number {
  return src.split(needle).length - 1;
}

/** Compile `body` (TypeScript) as a function of `params`. */
function compile(params: string[], body: string) {
  const ts = `((${params.join(", ")}) => {\n${body}\n})`;
  return new Function(`return ${stripTypeScriptTypes(ts)};`)();
}

/** The expression inside the first `when={...}` after `start`. */
function whenOf(src: string, start: string): string {
  const tag = between(src, start, "\n");
  const block = src.slice(src.indexOf(tag));
  const m = /when=\{([\s\S]*?)\}\n\s*>/.exec(block);
  assert.ok(m, `no when after ${start}`);
  return m![1];
}

// The menu: the plain delete's gate, and the encrypted items' predicate
const MENU_PLAIN_WHEN = whenOf(
  MENU,
  "<Show\n          when={\n            !props.message!.isEphemeral &&\n            !isEncrypted() &&\n            (props.message!.author?.self",
);
assert.ok(
  between(MENU, MENU_PLAIN_WHEN, "<Trans>Delete message</Trans>").length < 400,
  "the plain gate is the one around Delete message",
);
const MENU_ENCRYPTED = between(MENU, "const encryptedDelete = () =>", ";\n");

// The toolbar: the plain trash icon's gate, and the encrypted one's
const TOOLBAR_PLAIN_WHEN = whenOf(
  TOOLBAR,
  "      <Show\n        when={\n          !encrypted() &&\n          (message?.author?.self",
);
const TOOLBAR_ENCRYPTED = between(
  TOOLBAR,
  "const deleteForMeOffered = () =>",
  ";\n",
);

// ---- The rows ---------------------------------------------------------------

type Kind = "encrypted" | "plain" | "protected";

type Case = {
  own: boolean;
  kind: Kind;
  /** The bridge's "delete for everyone" hint: every peer device capable. */
  capable: boolean;
  /** A "deleted" / "expired" line. */
  marker: boolean;
  /** The shell has the delete commands (`canDeleteForMe`). */
  shell?: boolean;
  group?: boolean;
  /** A system line that is no marker (an encryption event). */
  system?: boolean;
  manage?: boolean;
};

/**
 * A stub row and bridge. The bridge's hints are deliberately loose: the
 * "everyone" hint says yes for ANY row when `capable`, someone else's
 * included, and "for me" says yes for any row when the shell has the
 * commands. The menus must not lean on either for what they check
 * themselves (encrypted, 1:1, own).
 */
function stub(c: Case) {
  const encrypted = c.kind === "encrypted";
  const message = {
    id: "01MSG00000000000000000000A",
    isEphemeral: false,
    systemMessage: c.marker || c.system ? { type: "text" } : undefined,
    author: { self: c.own },
    channel: {
      type: c.group
        ? "Group"
        : c.kind === "protected"
          ? "TextChannel"
          : "DirectMessage",
      havePermission: (p: string) => p === "ManageMessages" && !!c.manage,
    },
  };
  const e2ee = {
    rowMarker: () => (encrypted && c.marker ? "deleted" : undefined),
    canDeleteForMe: () => c.shell !== false,
    canDeleteForEveryone: () => c.capable,
  };
  return { message, e2ee, encrypted };
}

type Offer = {
  plain: boolean;
  forMe: boolean;
  forEveryone: boolean;
  toolbarPlain: boolean;
  toolbarForMe: boolean;
};

/** What the menus render for a row, read from the real source. */
function offered(c: Case): Offer {
  const { message, e2ee, encrypted } = stub(c);
  const props = { message };
  const isEncrypted = () => encrypted;
  const plain = !!compile(
    ["props", "isEncrypted"],
    `return (${MENU_PLAIN_WHEN});`,
  )(props, isEncrypted);
  const menu: Choices = compile(
    ["props", "isEncrypted", "e2ee", "encryptedDeleteChoices"],
    `${MENU_ENCRYPTED}\nreturn encryptedDelete();`,
  )(props, isEncrypted, e2ee, helper.encryptedDeleteChoices);
  const toolbarPlain = !!compile(
    ["message", "encrypted"],
    `return (${TOOLBAR_PLAIN_WHEN});`,
  )(message, isEncrypted);
  const toolbarForMe = !!compile(
    ["message", "encrypted", "e2ee", "encryptedDeleteChoices"],
    `${TOOLBAR_ENCRYPTED}\nreturn deleteForMeOffered();`,
  )(message, isEncrypted, e2ee, helper.encryptedDeleteChoices);
  return {
    plain,
    forMe: menu.forMe,
    forEveryone: menu.forEveryone,
    toolbarPlain,
    toolbarForMe,
  };
}

/** The rule, written out on its own. */
function expected(c: Case): Offer {
  if (c.kind !== "encrypted") {
    const plain = c.own || !!c.manage;
    return {
      plain,
      forMe: false,
      forEveryone: false,
      toolbarPlain: plain,
      toolbarForMe: false,
    };
  }
  const none = {
    plain: false,
    forMe: false,
    forEveryone: false,
    toolbarPlain: false,
    toolbarForMe: false,
  };
  if (c.group) return none;
  // A "deleted" / "expired" line, like any system line, offers nothing
  if (c.marker || c.system) return none;
  const forMe = c.shell !== false;
  return {
    ...none,
    forMe,
    toolbarForMe: forMe,
    forEveryone: c.own && c.capable,
  };
}

const name = (c: Case) =>
  [
    c.own ? "own" : "other",
    c.kind,
    c.capable ? "capable" : "not-capable",
    c.marker ? "marker" : "message",
    c.shell === false ? "old-shell" : "",
    c.group ? "group" : "",
    c.system ? "system" : "",
    c.manage ? "manage" : "",
  ]
    .filter(Boolean)
    .join(" ");

// ---- D1 ---------------------------------------------------------------------

test("D1: the delete matrix, read from the menu and toolbar source", () => {
  const cases: Case[] = [];
  for (const own of [true, false]) {
    for (const kind of ["encrypted", "plain", "protected"] as Kind[]) {
      for (const capable of [true, false]) {
        // A marker line is an encrypted row's
        for (const marker of kind === "encrypted" ? [false, true] : [false]) {
          cases.push({ own, kind, capable, marker });
          if (kind === "encrypted") {
            cases.push({ own, kind, capable, marker, shell: false });
            cases.push({ own, kind, capable, marker, group: true });
          } else {
            cases.push({ own, kind, capable, marker, manage: true });
          }
        }
        if (kind === "encrypted") {
          cases.push({ own, kind, capable, marker: false, system: true });
        }
      }
    }
  }
  assert.equal(cases.length, 44);
  for (const c of cases) {
    assert.deepEqual(offered(c), expected(c), name(c));
  }
});

test("D1: the cells the owner decision names", () => {
  const enc = (own: boolean, capable: boolean, marker = false) =>
    offered({ own, kind: "encrypted", capable, marker });
  // Delete for me always; for everyone on own + capable only
  assert.deepEqual(
    [enc(true, true).forMe, enc(true, true).forEveryone],
    [true, true],
  );
  assert.deepEqual(
    [enc(true, false).forMe, enc(true, false).forEveryone],
    [true, false],
  );
  assert.deepEqual(
    [enc(false, true).forMe, enc(false, true).forEveryone],
    [true, false],
  );
  // A marker line: nothing (E2EEMarkerRow has no toolbar and no menu)
  assert.deepEqual(
    [enc(true, true, true).forMe, enc(true, true, true).forEveryone],
    [false, false],
  );
  assert.equal(enc(true, true, true).toolbarForMe, false);
  // Encrypted rows never get the server delete, on menu or toolbar
  assert.equal(enc(true, true).plain, false);
  assert.equal(enc(true, true).toolbarPlain, false);
  // Plain and protected rows: the server delete as before, nothing else
  for (const kind of ["plain", "protected"] as Kind[]) {
    const own = offered({ own: true, kind, capable: true, marker: false });
    assert.deepEqual(own, {
      plain: true,
      forMe: false,
      forEveryone: false,
      toolbarPlain: true,
      toolbarForMe: false,
    });
  }
});

test("D1: the helper on its own, every combination", () => {
  const keys = [
    "encrypted",
    "directMessage",
    "own",
    "system",
    "marker",
    "canDeleteForMe",
    "canDeleteForEveryone",
  ];
  for (let bits = 0; bits < 1 << keys.length; bits++) {
    const row = Object.fromEntries(
      keys.map((k, i) => [k, (bits & (1 << i)) !== 0]),
    ) as Record<string, boolean>;
    const got = helper.encryptedDeleteChoices(row);
    const live = row.encrypted && row.directMessage;
    const want: Choices =
      !live || row.marker || row.system
        ? { forMe: false, forEveryone: false }
        : {
            forMe: row.canDeleteForMe,
            forEveryone: row.own && row.canDeleteForEveryone,
          };
    assert.deepEqual(got, want, JSON.stringify(row));
    // Never for everyone on someone else's row, whatever the hints say
    if (!row.own) assert.equal(got.forEveryone, false);
  }
});

// ---- D2 ---------------------------------------------------------------------

test("D2: what a delete for everyone tells the user", () => {
  const copy = helper.deleteForEveryoneCopy;
  assert.equal(copy({ ok: true }), "none");
  // Kept and sent again by itself; a later failure is a retract notice.
  // Re-pinned (fe_fix, audit item 4): was "none" (silent); the user is now
  // told it reaches their devices once they are online
  assert.equal(copy({ ok: false, reason: "pending" }), "pending");
  assert.equal(
    copy({ ok: false, reason: "cannot_retract", ids: ["a"] }),
    "cannot_retract",
  );
  assert.equal(
    copy({ ok: false, reason: "peer_lacks", deviceIds: ["d"] }),
    "peer_lacks",
  );
  for (const reason of [
    "downgrade",
    "unsupported",
    "not_allowed",
    "not_saved",
  ]) {
    assert.equal(copy({ ok: false, reason }), "nothing_deleted", reason);
  }
});

// ---- D3 ---------------------------------------------------------------------

/** Text with the JSX line breaks folded, as lingui stores a msgid. */
const flat = (s: string) => s.replace(/\s+/g, " ");

test("D3: the confirm dialog says what happens and promises nothing", () => {
  const text = flat(MODAL);
  for (const msgid of [
    "<Trans>Delete for me</Trans>",
    "<Trans>Delete for everyone</Trans>",
    // Round 3: it stays on one's own other devices too
    "<Trans> Delete this message from this device? It stays on the other person's devices and on your other devices. </Trans>",
    // Re-pinned (fe_fix, audit item 4): "It is removed from your devices
    // and theirs" promised a certainty the app cannot give
    // Round 2: "will try to", the app cannot promise it
    "<Trans> Delete this message for everyone? Sloga will try to remove it from their devices when they next open the app. They may already have seen or saved it. </Trans>",
    "t`Some of these messages can no longer be deleted for everyone.`",
    // Round 3: a peer_lacks delete is kept and goes when they update
    "t`${name} needs to update Sloga. The message will be deleted for them once they do.`",
    "t`The other person needs to update Sloga. The message will be deleted for them once they do.`",
    "t`One of ${name}'s devices needs to update Sloga. The message will be deleted for them once it does.`",
    "t`One of their devices needs to update Sloga. The message will be deleted for them once it does.`",
    "t`Sloga will try to remove it from their devices when they are online.`",
  ]) {
    assert.ok(text.includes(msgid), msgid);
  }
  assert.ok(!text.includes("It is removed from your devices and theirs"));
  // The plain dialog is as it was
  assert.ok(text.includes("<Trans>Delete message</Trans>"));
  assert.ok(
    text.includes("<Trans>Are you sure you want to delete this?</Trans>"),
  );
  // No promise of certainty in any user-facing line of the dialog
  const copy = [
    ...MODAL.matchAll(/<Trans>([\s\S]*?)<\/Trans>|\bt`([^`]*)`/g),
  ].map((m) => flat(m[1] ?? m[2]));
  assert.ok(copy.length >= 10, `only ${copy.length} strings found`);
  for (const line of copy) {
    assert.doesNotMatch(
      line,
      /permanent|for good|guarantee|forever|cannot be recovered|can't be recovered|everywhere|every device|all (of )?(their|your) devices/i,
      line,
    );
  }

  // The encrypted path goes through the bridge only
  const encrypted = between(
    MODAL,
    "async function deleteEncrypted(",
    "\n  }\n",
  );
  assert.doesNotMatch(encrypted, /\.delete\(|fetch\(|api\./);
  assert.match(
    encrypted,
    /e2ee\.deleteForMe\(message\.channelId, \[message\.id\]\)/,
  );
  assert.match(
    encrypted,
    /e2ee\.deleteForEveryone\(message\.channelId, \[\s*message\.id,?\s*\]\)/,
  );
  assert.match(encrypted, /switch \(deleteForEveryoneCopy\(result\)\)/);
  // Final or already-queued outcomes close the dialog with the sentence
  // (a second click would queue a second copy); a refusal keeps it open
  assert.match(encrypted, /case "cannot_retract":\s*showError\(/);
  assert.match(
    encrypted,
    /case "peer_lacks": \{[^}]*?showError\([\s\S]*?\);\s*return;\s*\}/,
  );
  assert.match(
    encrypted,
    /case "nothing_deleted":\s*throw new Error\(t`Nothing was deleted`\);/,
  );
  // Kept to be sent again: closes, and says when it reaches them (the
  // snackbar is optional, so a missing provider cannot fail the delete)
  assert.match(
    encrypted,
    /case "pending":[^}]*?snackbar\?\.show\(\{\s*message: t`Sloga will try to remove it from their devices when they are online\.`,[\s\S]*?\}\);\s*return;/,
  );
  assert.match(MODAL, /const snackbar = useContext\(SnackbarContext\);/);
  // No name: the nameless words, never " needs to update Sloga...". One
  // device of several named by the result: "one of their devices"
  assert.match(
    encrypted,
    /const name = recipient\?\.displayName \|\| recipient\?\.username;/,
  );
  assert.match(
    flat(encrypted),
    /const oneDevice = !result\.ok && result\.reason === "peer_lacks" && oneDeviceLacks\( result\.deviceIds, recipient \? e2ee\.peerDeviceCount\(recipient\.id\) : undefined, \);/,
  );
  assert.match(
    flat(encrypted),
    /showError\( new Error\( oneDevice \? name \? t`One of \$\{name\}'s devices needs to update Sloga\. The message will be deleted for them once it does\.` : t`One of their devices needs to update Sloga\. The message will be deleted for them once it does\.` : name \? t`\$\{name\} needs to update Sloga\. The message will be deleted for them once they do\.` : t`The other person needs to update Sloga\. The message will be deleted for them once they do\.`, \), \);/,
  );
  assert.ok(!text.includes("before messages can be deleted for everyone"));
  assert.doesNotMatch(encrypted, /\?\? ""/);
  // Nothing removed is a failure, not a quiet success
  assert.match(
    encrypted,
    /if \(!removed\.length\) throw new Error\(t`Nothing was deleted`\);/,
  );
  // Only an absent scope reaches the server delete
  assert.match(
    MODAL,
    /mutationFn: \(\) =>\s*props\.scope \? deleteEncrypted\(props\.scope\) : props\.message\.delete\(\),/,
  );
  assert.equal(count(MODAL, ".delete()"), 1);
});

// ---- D4 ---------------------------------------------------------------------

test("D4: waiting deletes that end badly are shown once", () => {
  assert.match(WORKER, /e2ee\?\.retractNotices/);
  assert.match(
    flat(WORKER),
    /snackbar\.show\(\{ message: t`Some of these messages can no longer be deleted for everyone\.`,/,
  );
  assert.match(
    WORKER,
    /for \(const key of keys\) e2ee\.dismissRetractNotice\(key\);/,
  );
  // Shown and dismissed outside tracking, so the dismiss cannot loop it
  assert.ok(WORKER.indexOf("untrack(") < WORKER.indexOf("snackbar.show("));
  assert.doesNotMatch(WORKER, /\bstyled\(/);
});
