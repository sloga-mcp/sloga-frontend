// The requests the app makes itself, outside stoat.js, are not covered by
// the checks inside the SDK's methods. This lists every file that sends one
// with a writing method, with the reason it needs no check of its own, and
// holds the two that carry a person's words to asking
// `client.plainWriteGuard` first. A new such file fails here until somebody
// decided about it.
//
// The sources are parsed, not searched, so comments don't count.
//
// Run with Node's built-in runner from packages/client:
//   node --test --conditions=browser components/client/plainWriteOutside.scan.test.ts
// Declared test count: 5. `PLAIN_WRITE_ROOT=<packages/client>` scans another
// copy (for failing controls).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT =
  process.env.PLAIN_WRITE_ROOT ||
  fileURLToPath(new URL("../../", import.meta.url));

const ACCOUNT = "the person's own account, sign-in or payments";
const STAFF = "staff tools, no channel";
const PICTURE = "an icon, emoji, sticker or sound of the server itself";
const ENCRYPTED = "what it sends is encrypted before, or holds no content";
const IDS = "ids and keys only";
const REPORT = "a report, which its writer hands to the moderators to read";
const DRAFT = "called only by Draft.ts, after its check";
const NEW_CHANNEL = "a new protected channel's name and its seat list";
const JELLYFIN = "the person's own media server, not this one";
const TRANSLATE = "no channel; encrypted text never takes this path";

/** Files that write without asking, and why that is right. */
const UNCHECKED: Record<string, string> = {
  "components/app/interface/channels/text/PollMessage.tsx": IDS,
  "components/app/interface/channels/text/SoftResMessage.tsx": IDS,
  "components/app/interface/settings/channel/Overview.tsx": PICTURE,
  "components/app/interface/settings/channel/webhooks/ViewWebhook.tsx": PICTURE,
  "components/app/interface/settings/server/apps/AppsList.tsx": IDS,
  "components/app/interface/settings/server/emojis/EmojiList.tsx": PICTURE,
  "components/app/interface/settings/server/soundboard/SoundboardList.tsx":
    PICTURE,
  "components/app/interface/settings/server/stickers/StickerList.tsx": PICTURE,
  "components/app/interface/settings/user/ProtSettings.tsx": ACCOUNT,
  "components/app/interface/settings/user/Supporter.tsx": ACCOUNT,
  "components/app/interface/settings/user/cipherCheckout.ts": ACCOUNT,
  "components/app/interface/settings/user/deleteAccountRequest.ts": ACCOUNT,
  "components/app/interface/settings/user/protWallet.ts": ACCOUNT,
  "components/app/menus/UserContextMenu.tsx": IDS,
  "components/auth/src/flows/FlowConfirmReset.tsx": ACCOUNT,
  "components/auth/src/flows/FlowCreate.tsx": ACCOUNT,
  "components/auth/src/flows/FlowDelete.tsx": ACCOUNT,
  "components/auth/src/flows/FlowResend.tsx": ACCOUNT,
  "components/auth/src/flows/FlowReset.tsx": ACCOUNT,
  "components/auth/src/flows/FlowVerify.tsx": ACCOUNT,
  "components/auth/src/flows/GuestJoin.tsx": ACCOUNT,
  "components/client/Controller.ts": ACCOUNT,
  "components/client/NotificationsController.ts": ACCOUNT,
  "components/client/ProtStoreWorker.tsx": ACCOUNT,
  "components/client/e2ee.ts": ENCRYPTED,
  "components/client/protectedAttachmentBridge.ts": ENCRYPTED,
  "components/client/protectedServerOwner.ts": NEW_CHANNEL,
  "components/client/protectedStaffGrant.ts": STAFF,
  "components/client/protectedText.ts": ENCRYPTED,
  "components/client/protectedTextMessages.ts": ENCRYPTED,
  "components/client/streamConnections.ts": ACCOUNT,
  "components/common/lib/translation.ts": TRANSLATE,
  "components/modal/modals/AddFriend.tsx": IDS,
  "components/modal/modals/DiscoveryQueue.tsx": STAFF,
  "components/modal/modals/GuestUpgrade.tsx": ACCOUNT,
  "components/modal/modals/JoinServer.tsx": IDS,
  "components/modal/modals/ReportContent.tsx": REPORT,
  "components/modal/modals/ReportQueue.tsx": STAFF,
  "components/modal/modals/SupportSloga.tsx": ACCOUNT,
  "components/modal/modals/SuspendUser.tsx": STAFF,
  "components/modal/modals/TakedownQueue.tsx": STAFF,
  "components/rtc/remoteControl.ts": IDS,
  "components/state/stores/Sync.ts": ACCOUNT,
  "components/state/stores/chunkedUpload.ts": DRAFT,
  "components/ui/components/features/voice/watch/providers/jellyfin/api.ts":
    JELLYFIN,
};

/** Files whose writes carry a person's words or files: they ask first. */
const CHECKED = [
  "components/state/stores/Draft.ts",
  "src/interface/channels/text/Composition.tsx",
];

const VERBS = new Set(["post", "put", "patch", "delete"]);
const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function parse(name: string, text: string): ts.SourceFile {
  return ts.createSourceFile(
    name,
    text,
    ts.ScriptTarget.Latest,
    true,
    name.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

/** What is called, without parentheses, casts and `!`. */
function calleeOf(call: ts.CallExpression): ts.Expression {
  let callee: ts.Expression = call.expression;
  while (
    ts.isParenthesizedExpression(callee) ||
    ts.isAsExpression(callee) ||
    ts.isNonNullExpression(callee)
  ) {
    callee = callee.expression;
  }
  return callee;
}

/** The position of every request with a writing method. */
function writesOf(source: ts.SourceFile): number[] {
  const found: number[] = [];
  const visit = (node: ts.Node): void => {
    // `{ method: "POST" }` anywhere: handed to fetch, or to a helper
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText() === "method" &&
      ts.isStringLiteral(node.initializer) &&
      WRITES.has(node.initializer.text)
    ) {
      found.push(node.getStart());
    }
    if (ts.isCallExpression(node)) {
      const callee = calleeOf(node);
      const first = node.arguments[0];
      const literal = first && ts.isStringLiteral(first) ? first.text : "";
      if (ts.isPropertyAccessExpression(callee)) {
        const name = callee.name.text;
        const on = callee.expression.getText();
        if (VERBS.has(name) && /(^|\.|\s)api$/.test(on)) {
          found.push(node.getStart());
        }
        // `xhr.open("POST", ...)`, `apiReq("POST", ...)`
        if (WRITES.has(literal)) found.push(node.getStart());
      } else if (WRITES.has(literal)) {
        found.push(node.getStart());
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Where `plainWriteGuard` is called with a kind. */
function checksOf(source: ts.SourceFile, kind: string): number[] {
  const found: number[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "plainWriteGuard" &&
      node.arguments[1]?.getText() === `"${kind}"`
    ) {
      found.push(node.getStart());
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The whole text of the function a position is in, and where it starts. */
function functionAround(source: ts.SourceFile, at: number): ts.Node {
  let best: ts.Node = source;
  const visit = (node: ts.Node): void => {
    if (at < node.getStart() || at >= node.getEnd()) return;
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
      best = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return best;
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.name === "node_modules") return [];
    if (entry.isDirectory()) return files(path);
    if (!/\.tsx?$/.test(entry.name)) return [];
    return /\.(test|harness|d)\.tsx?$/.test(entry.name) ? [] : [path];
  });
}

function read(name: string): ts.SourceFile {
  return parse(name, readFileSync(join(ROOT, name), "utf8"));
}

const FOUND = ["components", "src"]
  .flatMap((dir) => files(join(ROOT, dir)))
  .map((path) => relative(ROOT, path).split(sep).join("/"))
  .filter((name) => writesOf(read(name)).length > 0)
  .sort();

test("every file that writes past the SDK is known", () => {
  assert.deepEqual(
    FOUND.filter((name) => !(name in UNCHECKED) && !CHECKED.includes(name)),
    [],
    "files that write to a server and nobody decided about",
  );
  assert.deepEqual(
    [...Object.keys(UNCHECKED), ...CHECKED].filter(
      (name) => !FOUND.includes(name),
    ),
    [],
    "listed files that write nothing any more",
  );
});

test("a dice roll asks before its request", () => {
  const source = read("src/interface/channels/text/Composition.tsx");
  const roll = source.text.indexOf("/roll`,");
  assert.ok(roll > 0, "the roll request is gone");
  const checks = checksOf(source, "roll");
  assert.equal(checks.length, 1);
  const around = functionAround(source, roll);
  assert.ok(around.getStart() < checks[0] && checks[0] < roll);
});

test("a plain upload asks before any file leaves", () => {
  const source = read("components/state/stores/Draft.ts");
  const checks = checksOf(source, "upload");
  assert.equal(checks.length, 1);
  const around = functionAround(source, checks[0]);
  for (const sink of ["uploadFileChunked(", "new XMLHttpRequest("]) {
    const at = source.text.indexOf(sink, around.getStart());
    assert.ok(at > checks[0] && at < around.getEnd(), sink);
  }
});

/** The arguments of every `uploadFile(...)` call of a file. */
function uploadsOf(source: ts.SourceFile): string[][] {
  const found: string[][] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = calleeOf(node);
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === "uploadFile"
      ) {
        found.push(
          node.arguments.map((arg) => arg.getText().replace(/\s+/g, " ")),
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("an upload through the SDK is a picture that stays readable, or names where it goes", () => {
  // Without a server or a channel, an attachment is refused everywhere
  // while this device holds a Protected server
  const PICTURES = ['"icons"', '"banners"', '"avatars"', '"backgrounds"'];
  const attachments: string[] = [];
  let pictures = 0;
  for (const dir of ["components", "src"]) {
    for (const path of files(join(ROOT, dir))) {
      const name = relative(ROOT, path).split(sep).join("/");
      for (const [tag, , , target] of uploadsOf(read(name))) {
        if (PICTURES.includes(tag)) pictures++;
        else attachments.push(`${name} ${tag} ${target}`);
      }
    }
  }
  assert.ok(pictures >= 6);
  assert.deepEqual(attachments, [
    'src/interface/ServerEvents.tsx "attachments" { serverId: props.server.id, }',
  ]);
});

test("the scan sees each shape of a write, and no read or comment", () => {
  const seen = (text: string) => writesOf(parse("x.ts", text)).length;
  assert.equal(seen(`fetch(url, { method: "POST" })`), 1);
  assert.equal(seen(`client().api.post("/x")`), 1);
  assert.equal(seen(`(props.client.api.post as any)("/x")`), 1);
  assert.equal(seen(`xhr.open("PUT", url)`), 1);
  assert.equal(seen(`c.channels.apiReq("PATCH", "/x")`), 1);
  assert.equal(seen(`fetch(url); fetch(url, { method: "GET" })`), 0);
  assert.equal(seen(`// fetch(url, { method: "POST" })`), 0);
  const guarded = parse("x.ts", `c().plainWriteGuard?.(a, "roll")`);
  assert.equal(checksOf(guarded, "roll").length, 1);
  assert.equal(checksOf(guarded, "upload").length, 0);
});
