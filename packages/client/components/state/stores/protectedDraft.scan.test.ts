/**
 * Run with:
 *
 *     node --conditions=browser --test components/state/stores/protectedDraft.scan.test.ts
 *
 * Protected channels (W4 lane C5, plan D9d/D9e/D10, W4b audit M2/M4; S3 lane
 * F1f, channel files): the never-plaintext rules of `./Draft.ts`. Source scans (S*) pin the order of
 * the guards in the text; behaviour specs (B*) load the file through the
 * `module.registerHooks` substitution `./draftUpload.test.ts` documents
 * (every import of the module under test is a stand-in, except the draft
 * guard, which is the real module shared with this spec).
 *
 * Known-bad control: set `PROTECTED_DRAFT_UNDER_TEST` to an absolute path of
 * another copy of `Draft.ts` (the one at 7a1e03ca, or a mutant of this one)
 * and the specs it breaks fail. The copy may live anywhere: all of its
 * relative imports are substituted. `PROTECTED_DRAFT_VIEW_TSX` does the same
 * for `DraftMessage.tsx` (S11).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  type ProtectedAttachmentFailure,
  ProtectedAttachmentError,
} from "../../client/protectedAttachmentBridge.ts";
import { ProtectedSendError } from "../../client/protectedSendError.ts";
import {
  PROTECTED_SHIELD_STATES,
  protectedNoticeForError,
  shieldPresentation,
} from "../../client/protectedShield.ts";
import {
  isProtectedForDraft,
  setProtectedChannelResolver,
} from "./protectedDraftGuard.ts";

const UNDER_TEST = process.env.PROTECTED_DRAFT_UNDER_TEST
  ? pathToFileURL(process.env.PROTECTED_DRAFT_UNDER_TEST).href
  : new URL("./Draft.ts", import.meta.url).href;

const RAW = readFileSync(fileURLToPath(UNDER_TEST), "utf8");

// ---- source helpers --------------------------------------------------------

/** Drop block and line comments (no `//` inside strings in this file) */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

const SRC = stripComments(RAW);

/**
 * Body of the class member whose signature matches `re`, braces included
 * @param src Source
 * @param re Signature pattern
 * @returns Body text
 */
function member(src: string, re: RegExp): string {
  const m = re.exec(src);
  assert.ok(m, `member ${re} not found`);
  const start = src.indexOf("{", m.index + m[0].length);
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  assert.fail(`member ${re} has no closing brace`);
}

const count = (src: string, needle: string) => src.split(needle).length - 1;

/** The client reasons `Draft.ts` takes for "not delivered" */
const UNDELIVERED = [
  ...(/const UNDELIVERED_CLIENT_REASONS = new Set\(\[([\s\S]*?)\]\);/
    .exec(SRC)?.[1]
    .matchAll(/"([a-z_]+)"/g) ?? []),
].map((m) => m[1]);

/** Index of `needle` in `src`, failing when absent */
function at(src: string, needle: string): number {
  const i = src.indexOf(needle);
  assert.ok(i >= 0, `${JSON.stringify(needle)} not found`);
  return i;
}

const SEND_DRAFT = () => member(SRC, /\n {2}async sendDraft\(/);
const SEND_PROTECTED = () =>
  member(SRC, /\n {2}private async sendProtectedDraft\(/);
const ADD_FILE = () =>
  member(
    SRC,
    /\n {2}addFile\(channelId: string, file: File, admitted = false\)/,
  );
const FILE_IDS = () =>
  member(
    SRC,
    /\n {2}private async protectedFileIds\([\s\S]*?Promise<string\[\]>/,
  );
const CANCEL = () => member(SRC, /\n {2}cancelSend\(/);
const UPLOAD_LARGE = () =>
  member(
    SRC,
    /\n {2}private async uploadLarge\([\s\S]*?Promise<\{ ids: string\[\] \| null \} \| null>/,
  );
const RESET = () => member(SRC, /\n {2}private resetProtectedFiles\(/);
const BIND = () => member(SRC, /\n {2}bindClient\(client: Client\)/);

// ---- S: source scans -------------------------------------------------------

describe("protected Draft source scans", () => {
  it("S1 (C-C5a): sendDraft's protected check is its first statement, before pop/upload/prepare", () => {
    assert.match(
      SEND_DRAFT(),
      /^\{\s*if \(client\.isProtectedChannel\(channel\.id\)\) \{\s*return this\.sendProtectedDraft\(\s*client,\s*channel,\s*existingDraft,\s*retryOf,?\s*\);\s*\}/,
      "first statement routes protected channels away",
    );
    const guard = at(SEND_DRAFT(), "client.isProtectedChannel(channel.id)");
    for (const later of [
      "this.popDraft(",
      "prepareDraftAttachments",
      "uploadFileChunked(",
      "new XMLHttpRequest()",
      "channel.sendMessage(",
    ]) {
      assert.ok(guard < at(SEND_DRAFT(), later), `guard precedes ${later}`);
    }
    assert.equal(count(SEND_DRAFT(), "isProtectedChannel"), 1);
  });

  // S3 (F1f): files go through the bridge's own file calls, so the refusal
  // before the pop is now "no such calls in this shell", no longer "any
  // file". Both bodies of the path stay free of every plaintext upload.
  it("S2: the protected path never uploads in the clear, and refuses files before the pop where there is no bridge for them", () => {
    for (const body of [SEND_PROTECTED(), FILE_IDS()]) {
      for (const forbidden of [
        "prepareDraftAttachments",
        "uploadFileChunked",
        "XMLHttpRequest",
        "fetch(",
        "FormData",
        "autumn",
        "attachments:",
        "e2eeAttachments",
        "plainWriteGuard",
        "sendDraft(",
      ]) {
        assert.equal(count(body, forbidden), 0, `no ${forbidden}`);
      }
    }
    const plane = at(
      SEND_PROTECTED(),
      "const plane = protectedFilePlaneOf(client.e2ee);",
    );
    const files = at(SEND_PROTECTED(), "if (draft.files?.length && !plane) {");
    const refuse = at(
      SEND_PROTECTED(),
      'new StoatSdk.ProtectedFieldRefusedClient("attachments")',
    );
    const many = at(
      SEND_PROTECTED(),
      "if ((draft.files?.length ?? 0) > CONFIGURATION.MAX_ATTACHMENTS) {",
    );
    const outbox = at(SEND_PROTECTED(), 'this.set("outbox", channel.id, [');
    const pop = at(SEND_PROTECTED(), "this.popDraft(channel.id)");
    const ids = at(SEND_PROTECTED(), "await this.protectedFileIds(");
    const send = at(SEND_PROTECTED(), "channel.sendMessage(");
    assert.ok(plane < files && files < refuse, "refused without a bridge");
    assert.ok(refuse < many && many < outbox, "refused before anything");
    assert.ok(outbox < pop, "outbox entry exists before the pop");
    assert.ok(pop < ids && ids < send, "popped, then the files, then the send");
    assert.equal(
      count(SEND_PROTECTED().slice(0, pop), "await "),
      0,
      "nothing is awaited before the pop: a second click finds no draft",
    );
    assert.match(
      SEND_PROTECTED(),
      /const draft = existingDraft \?\? this\.getDraft\(channel\.id\);/,
      "read, not popped",
    );
    assert.match(
      SEND_PROTECTED(),
      /await channel\.sendMessage\(\{ content, replies \}, idempotencyKey\);/,
      "a text send: text and replies only",
    );
    assert.match(
      SEND_PROTECTED(),
      /await channel\.sendMessage\(\s*\{ content: content \?\? "", replies, protectedFiles \},\s*idempotencyKey,\s*\);/,
      "a send with files: text, replies and native local ids",
    );
    assert.equal(count(SEND_PROTECTED(), "channel.sendMessage("), 2);
  });

  it("S13 (S3): each file is encrypted once, the budget is checked before any upload, and only the bridge is called", () => {
    const ids = FILE_IDS();
    const prepare = at(ids, "if (!entry.protectedFile) {");
    const budget = at(ids, "await plane.checkProtectedBudget(");
    const upload = at(ids, "await plane.uploadProtectedAttachment(");
    assert.ok(
      prepare < at(ids, "plane.prepareProtectedAttachments("),
      "only a file that was not prepared before",
    );
    assert.ok(at(ids, "plane.prepareProtectedAttachments(") < budget);
    assert.ok(budget < upload, "budget before upload");
    for (const call of [
      "prepareProtectedAttachments(",
      "checkProtectedBudget(",
      "uploadProtectedAttachment(",
    ]) {
      assert.equal(count(ids, call), 1, call);
      assert.equal(count(SRC, `plane.${call}`), 1, `${call} nowhere else`);
    }
    assert.match(ids, /if \(file\.uploaded\) return setProgress\(1\);/);
  });

  it("S14 (S3): the plaintext path refuses a file picked for a protected channel before anything is uploaded", () => {
    const guard = at(
      SEND_DRAFT(),
      "if (draft.files?.some((id) => this.fileCache[id]?.protectedFor)) {",
    );
    for (const later of [
      "willSplitFirstSend",
      "prepareDraftAttachments",
      "uploadFileChunked(",
      "new XMLHttpRequest()",
      "channel.sendMessage(",
    ]) {
      assert.ok(guard < at(SEND_DRAFT(), later), `guard precedes ${later}`);
    }
    assert.match(
      SEND_DRAFT().slice(guard),
      /^[^{]*\{\s*const error = new StoatSdk\.ProtectedFieldRefusedClient\("protectedFiles"\);\s*if \(retryOf\) \{\s*this\.markProtectedFailed\([^;]*\);\s*throw error;\s*\}\s*return this\.refuseUnqueued\(channel\.id, draft, error, existingDraft\);\s*\}/,
    );
    // Encrypting a file marks it as well, and an edited file keeps the mark
    assert.match(
      FILE_IDS(),
      /entry\.protectedFor = channelId;\s*entry\.protectedFile = \{ prepared, uploaded: false \};/,
    );
    assert.match(
      member(SRC, /\n {2}async replaceFile\(/),
      /if \(protectedFor\) this\.fileCache\[id\]\.protectedFor = protectedFor;/,
    );
  });

  // S3 (F1f): `admitted` is the composer's `canAttach` answer; without it
  // (the default, every other caller) a protected channel takes no file.
  it("S3 (C-C5b): addFile refuses protected channels before queueing and again before admitting, but for files the policy admitted", () => {
    assert.match(
      ADD_FILE(),
      /^\{\s*if \(isProtectedForDraft\(channelId\) && !admitted\) \{\s*console\.warn\([^;]*\);\s*return Promise\.resolve\(\);\s*\}/,
      "first statement refuses",
    );
    const check = "isProtectedForDraft(channelId) && !admitted";
    assert.ok(at(ADD_FILE(), check) < at(ADD_FILE(), "this.attachQueue.then("));
    const recheck = ADD_FILE().lastIndexOf(check);
    assert.ok(
      at(ADD_FILE(), "await this.cacheFile(") < recheck &&
        recheck < at(ADD_FILE(), "this.setDraft(channelId"),
      "re-checked after the read, before the draft takes the file",
    );
    assert.equal(count(ADD_FILE(), check), 2);
    assert.equal(count(ADD_FILE(), "isProtectedForDraft("), 2, "no bare check");
    assert.match(
      ADD_FILE(),
      /if \(admitted\) this\.fileCache\[id\]\.protectedFor = channelId;\s*this\.setDraft\(/,
      "marked before the draft takes it",
    );
  });

  it("S4: the resolver is installed once per client, from both send paths", () => {
    assert.match(
      BIND(),
      /if \(this\.boundClient === client\) return;\s*this\.boundClient = client;/,
    );
    assert.match(
      BIND(),
      /setProtectedChannelResolver\(\(channelId\) =>\s*client\.isProtectedChannel\(channelId\),?\s*\);/,
    );
    assert.equal(count(SRC, "setProtectedChannelResolver("), 1, "one site");
    assert.equal(count(SRC, "setProtectedChannelResolver(null"), 0);
    assert.match(SEND_DRAFT(), /this\.bindClient\(client\);/);
    assert.match(SEND_PROTECTED(), /^\{\s*this\.bindClient\(client\);/);
  });

  it("S5 (C-C5c): a protected retry reuses retryOf as the key, never a fresh ulid", () => {
    assert.match(
      SEND_PROTECTED(),
      /const idempotencyKey = retryOf \?\? ulid\(\);/,
    );
    assert.equal(count(SEND_PROTECTED(), "ulid()"), 1);
    assert.equal(count(SEND_PROTECTED(), "idempotencyKey = "), 1);
  });

  it("S6 (C-C5d/e/f): one copy per rejection: undelivered → composer, else failed entry; always rethrown", () => {
    // S3 (F1f): the files go back with the text; a file phase that failed
    // (`!posted`) is a send never posted; two early ends are new: the user
    // deleted the entry (FR-C: at any point, not only during its uploads),
    // and an entry with nothing in it
    const m = /\n {4}\} catch \(error\) \{([\s\S]*?)\n {4}\}/.exec(
      SEND_PROTECTED(),
    );
    assert.ok(m, "the send has a catch");
    const body = m[1];
    assert.match(
      body,
      /const undelivered =\s*!retryOf && \(!posted \|\| protectedSendUndelivered\(error\)\);/,
      "only a fresh key can be known undelivered",
    );
    assert.match(
      body,
      /if \(\s*undelivered &&\s*!existingDraft &&\s*this\.restoreProtectedText\(channel\.id, content \?\? "", replies, files\)\s*\) \{\s*this\.cancelSend\(channel, idempotencyKey\);\s*\} else \{\s*this\.markProtectedFailed\(\s*channel\.id,\s*idempotencyKey,\s*error,\s*!inDoubt,\s*\{[^}]*\},?\s*\);\s*\}/,
      "restore + delete, or failed entry under the same key",
    );
    assert.equal(count(body, "restoreProtectedText("), 1);
    assert.equal(count(body, "cancelSend("), 2);
    assert.match(
      body,
      /^\s*if \(!this\.isPending\(channel\.id, idempotencyKey\)\) \{\s*files\?\.forEach\(\(id\) => this\.deleteFile\(id\)\);\s*return;\s*\}/,
      "a send the user deleted ends quietly, and nothing comes back",
    );
    assert.match(
      body,
      /if \(\s*retryOf &&\s*!content &&\s*!hadFiles &&\s*\(protectedFailureOf\(error\) as \{ reason\?: unknown \} \| null\)\?\.reason ===\s*"empty_message"\s*\) \{\s*this\.cancelSend\(channel, idempotencyKey\);\s*return;\s*\}/,
      "only an entry with no text and no files, that the bridge called empty, is dropped",
    );
    assert.equal(count(body, "return;"), 2);
    const sends = SEND_PROTECTED().match(
      /posted = true;\s*await channel\.sendMessage\(/g,
    );
    assert.equal(sends?.length, 2, "set right before each send");
    assert.equal(count(SEND_PROTECTED(), "posted = true;"), 2, "only there");
    assert.match(body, /throw error;\s*$/, "rethrow is the last statement");
    const restore = member(SRC, /\n {2}private restoreProtectedText\(/);
    assert.match(restore, /if \(current\.content\) return false;/);
    assert.match(
      restore,
      /if \(files && current\.files\?\.length\) return false;/,
    );
    assert.match(restore, /this\.setDraft\(channelId, \{/);
    assert.match(restore, /\.\.\.\(files && \{ files: \[\.\.\.files\] \}\),/);
    assert.match(restore, /this\.replaceNode\(channelId, \[content\]\);/);
    assert.match(restore, /return true;\s*\}$/);
  });

  it("S15 (FR-C, sec-M1/NIT): only a refusal before the encrypt is tried again by itself, once, and only its uploads", () => {
    const inner = /\n {10}\} catch \(error\) \{([\s\S]*?)\n {10}\}/.exec(
      SEND_PROTECTED(),
    );
    assert.ok(inner, "the send with files has its own catch");
    assert.match(
      inner[1],
      /^\s*if \(\s*!first \|\|\s*resend \|\|\s*lost \|\|\s*stop\.signal\.aborted \|\|\s*filesRefusalOf\(error\) !== "files_not_uploaded"\s*\) \{\s*throw error;\s*\}\s*posted = false;\s*this\.resetProtectedFiles\(files \?\? \[\], error\);\s*$/,
    );
    assert.match(
      SEND_PROTECTED(),
      /for \(let first = true; ; first = false\) \{/,
      "bounded",
    );
    // "prepared" (a second encrypt) only where the bytes are gone
    const spent = member(SRC, /\nfunction spentProtectedFiles\(/);
    assert.match(
      spent,
      /if \(refusal\) return refusal === "files_unknown" \? "prepared" : "uploaded";/,
    );
    assert.match(
      RESET(),
      /\(left\.get\(entry\.protectedFile\.prepared\.localId\) \?\? "uploaded"\)/,
      "a file the bridge's list does not name is uploaded again",
    );
    assert.match(
      RESET(),
      /else if \(spent === "prepared"\) entry\.protectedFile = undefined;/,
    );
    assert.equal(count(SRC, "protectedFile = undefined"), 2, "and bindClient");
  });

  it("S16 (FR-C, sec-L4): one signal per protected send, aborted by cancelSend, which also stops the bridge's send", () => {
    const send = SEND_PROTECTED();
    assert.match(
      send,
      /const stop = new AbortController\(\);\s*this\.protectedSends\.set\(idempotencyKey, stop\);/,
    );
    assert.match(
      send,
      /\} finally \{\s*this\.protectedSends\.delete\(idempotencyKey\);\s*\}/,
    );
    assert.match(
      CANCEL(),
      /^\{\s*const running = this\.protectedSends\.get\(idempotencyKey\);\s*running\?\.abort\(\);\s*const mid = this\.getPendingMessages\(channel\.id\)\.find\(\s*\(entry\) => entry\.idempotencyKey === idempotencyKey,\s*\)\?\.mid;\s*if \(mid\) this\.preparedFiles\.delete\(mid\);\s*this\.set\(/,
    );
    assert.match(
      CANCEL(),
      /if \(running\) \{[\s\S]*?e2ee\?\.cancelProtectedSend\?\.\(channel\.id, idempotencyKey\);\s*\}\s*\}$/,
    );
    // One per protected send, made in that send; the only other one in the
    // file is each large upload's own stop, made in `uploadLarge`
    assert.equal(count(send, "new AbortController()"), 1);
    assert.equal(count(SRC, "new AbortController()"), 2);
    assert.equal(count(UPLOAD_LARGE(), "stop: new AbortController()"), 1);
    assert.match(FILE_IDS(), /signal: stop,/);
  });

  it("S17 (FR-C, sec-L6): the plaintext path refuses a protected entry that has files before anything else of it", () => {
    const guard = at(
      SEND_DRAFT(),
      "if (leftover?.hadFiles || leftover?.filesPosted) {",
    );
    for (const later of [
      "this.popDraft(",
      "this.cancelSend(",
      "willSplitFirstSend",
      "prepareDraftAttachments",
      "uploadFileChunked(",
      "new XMLHttpRequest()",
      "channel.sendMessage(",
    ]) {
      assert.ok(guard < at(SEND_DRAFT(), later), `guard precedes ${later}`);
    }
    assert.match(
      SEND_DRAFT().slice(guard),
      /^[^{]*\{\s*const error = new StoatSdk\.ProtectedFieldRefusedClient\("protectedFiles"\);\s*const posted = leftover\.filesPosted === true;\s*if \(retryOf\) \{\s*this\.markProtectedFailed\([^;]*\);\s*\}\s*throw error;\s*\}/,
    );
  });

  it("S9: undelivered is decided from the failure cause, unknown by default", () => {
    const fn = member(SRC, /\nfunction protectedSendUndelivered\(/);
    assert.match(
      fn,
      /const failure = protectedFailureOf\(error\);\s*if \(!failure\) return false;/,
    );
    assert.match(
      fn,
      /if \(source === "server" \|\| source === "native"\) return true;/,
    );
    assert.match(fn, /UNDELIVERED_CLIENT_REASONS\.has\(reason\)/);
    assert.equal(count(fn, '"transport"'), 0, "transport is never undelivered");
    const reasons =
      /const UNDELIVERED_CLIENT_REASONS = new Set\(\[([\s\S]*?)\]\);/.exec(SRC);
    assert.ok(reasons);
    // `send_stopped` (FR-B): the user deleted it, so it goes nowhere
    for (const unknown of [
      "maybe_unsent",
      "unexpected_error",
      "unexpected",
      "send_stopped",
    ]) {
      assert.equal(
        count(reasons[1], `"${unknown}"`),
        0,
        `${unknown} is unknown`,
      );
    }
    const of = member(SRC, /\nfunction protectedFailureOf\(/);
    assert.match(of, /if \(isProtectedSendError\(error\)\) \{/);
  });

  it("S9b: every reason a send can be refused with before it goes out is known, and nothing else is", () => {
    const read = (name: string) =>
      stripComments(
        readFileSync(
          fileURLToPath(new URL(`../../client/${name}`, import.meta.url)),
          "utf8",
        ),
      );
    const manager = read("protectedText.ts");
    const flow = read("protectedTextMessages.ts");
    const bodies = [
      ...[
        /\n {2}async send\(/,
        /\n {2}async ensureJoined\(/,
        /\n {2}async postRefusal\(/,
        /\n {2}async #runJoin\(/,
        /\n {2}async #joinRecheck\(/,
        /\n {2}async #recreateUnaccepted\(/,
        /\n {2}async #createGroup\(/,
        /\n {2}#endUnsettleableJoin\(/,
        /\n {2}#refuseWhileRecovering\(/,
        /\n {2}#refuseSignerRemoved\(/,
        /\n {2}#refuseAfterWait\(/,
      ].map((re) => member(manager, re)),
      ...[
        /\nfunction checkEncrypted\(/,
        /\nasync function encrypt\(/,
        /\nfunction checkSend\(/,
        /\nasync function uploadFilesAgain\(/,
      ].map((re) => member(flow, re)),
      member(read("e2ee.ts"), /\n {2}async handleProtectedSend\(/),
    ];
    const thrown = new Set(
      bodies.flatMap((body) =>
        [
          ...body.matchAll(
            /(?:throw|return|:) (?:failure\(\s*)?(?:clientFailure\(\s*|\{ source: "client", reason: )"([a-z_]+)"/g,
          ),
        ].map((m) => m[1]),
      ),
    );
    for (const sure of ["signer_removed", "rejoin_held", "invalid_reply"]) {
      assert.ok(thrown.has(sure), `the scan sees ${sure}`);
    }
    assert.deepEqual(
      [...thrown].filter((reason) => !UNDELIVERED.includes(reason)),
      [],
    );
  });

  it("S10: the bridge contract S9 relies on (B4 encryptAndSend, B5 handleProtectedSend)", () => {
    // After the first POST, encryptAndSend only throws TRANSPORT (bytes kept,
    // unknown), or a refusal / maybe_unsent / re-secure failure after deleting
    // the stored bytes. A new throw there must be re-classified here first.
    // FR-B: a long 429 is a server refusal (stored bytes deleted); an abort
    // (`send_stopped`) only follows a deleted entry, which Draft checks first.
    const B4 = stripComments(
      readFileSync(
        fileURLToPath(
          new URL("../../client/protectedTextMessages.ts", import.meta.url),
        ),
        "utf8",
      ),
    );
    const send = member(B4, /\nexport async function encryptAndSend\(/);
    const afterPost = send.slice(at(send, "let answer = await post();"));
    const throws = afterPost.match(/throw [^;]+;/g) ?? [];
    const flat = throws.map((t) => t.replace(/\s+/g, " "));
    assert.deepEqual([...new Set(flat)].sort(), [
      "throw TRANSPORT;",
      'throw action.kind === "rate_limited" ? rateLimitedFailure(action.type, action.waitMs) : serverFailure(action.status, action.type, lastBody);',
      'throw clientFailure("maybe_unsent");',
      "throw toFailure(aborted() ? SEND_STOPPED : e);",
    ]);
    assert.match(
      afterPost,
      /deleteEntry\(port, k\);\s*throw toFailure\(aborted\(\) \? SEND_STOPPED : e\);/,
    );
    assert.match(
      afterPost,
      /deleteEntry\(port, k\);\s*if \(aborted\(\)\) \{[^}]*\}\s*if \(await foundBound\(port, channelId, current\(\)\)\) \{[^}]*\}\s*throw action\.kind === "rate_limited"/,
    );
    for (const [helper, thrown] of [
      [/\n {2}const pause = async/, "throw TRANSPORT;"],
      [/\n {2}const post = async/, "throw TRANSPORT;"],
      [/\n {2}const resend = async/, "throw TRANSPORT;"],
      [/\n {2}const stop = async/, "throw SEND_STOPPED;"],
    ] as const) {
      const h = member(send, helper);
      assert.deepEqual([...new Set(h.match(/throw [^;]+;/g))], [thrown]);
    }
    assert.match(
      B4,
      /const SEND_STOPPED: TextFlowFailure = clientFailure\("send_stopped"\);/,
    );
    assert.match(
      send,
      /\n {2}const stop = async \(\): Promise<SendAnswer> => \{\s*if \(priorUnknown\) return confirmNow\(\);/,
      "a stop after a post of unknown outcome confirms",
    );
    assert.match(
      member(send, /\n {2}const heldBack = async/),
      /^\{\s*if \(priorUnknown\) \{\s*throw \{ \.\.\.refusal, inDoubt: true \}/,
      "a refusal after a post of unknown outcome says so",
    );
    // B5 wraps every rejection, including anything thrown after delivery,
    // whose cause then is not a TextFlowFailure (counted unknown above).
    const B5 = stripComments(
      readFileSync(
        fileURLToPath(new URL("../../client/e2ee.ts", import.meta.url)),
        "utf8",
      ),
    );
    const hps = member(B5, /\n {2}async handleProtectedSend\(/);
    assert.match(
      hps,
      /\} catch \(error\) \{\s*throw toProtectedSendError\(error\);\s*\}\s*\}$/,
    );
    // FR-A: what cancelSend reaches
    assert.match(
      member(B5, /\n {2}cancelProtectedSend\(/),
      /^\{\s*this\.#ptSends\.get\(`\$\{channelId\}\/\$\{idempotencyKey\}`\)\?\.abort\(\);\s*\}$/,
    );
  });

  it("S7: setProtectedOutboxKeys is registered; the accessor throws until hydrate", () => {
    assert.match(
      BIND(),
      /e2ee\?\.setProtectedOutboxKeys\?\.\(\(\) => this\.outboxKeys\(\)\);/,
    );
    assert.equal(count(SRC, "setProtectedOutboxKeys?.("), 1, "one site");
    const keys = member(
      SRC,
      /\n {2}private outboxKeys\(\): ReadonlySet<string>/,
    );
    assert.match(
      keys,
      /^\{\s*if \(!this\.outboxLoaded\) \{\s*throw new Error\(/,
    );
    assert.match(
      member(SRC, /\n {2}hydrate\(\): void/),
      /this\.outboxLoaded = true;/,
    );
    assert.match(SRC, /private outboxLoaded = false;/);
  });

  it("S11: failed protected entries show their notice kind; retry reuses the entry's key", () => {
    const text = (rel: string) =>
      stripComments(
        readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8"),
      );
    const view = process.env.PROTECTED_DRAFT_VIEW_TSX
      ? stripComments(
          readFileSync(process.env.PROTECTED_DRAFT_VIEW_TSX, "utf8"),
        )
      : text("../../app/interface/channels/text/DraftMessage.tsx");
    assert.match(
      view,
      /import \{[^}]*\bnoticeCopy\b[^}]*\} from "@revolt\/client\/protectedCopy";/,
    );
    assert.match(
      view,
      /<Show\s+when=\{props\.draft\.status === "failed" && props\.draft\.protectedNotice\}\s*>\s*\{\(kind\) => \(\s*<SendError>\s*\{props\.draft\.filesLost && kind\(\) !== "maybe_unsent"\s*\? t`This message can't be sent\. Its files are no longer on this device\.`\s*: noticeCopy\(\s*kind\(\),\s*props\.draft\.protectedNoticeMax \?\? null,\s*null,\s*null,\s*\{\s*sharedPool: props\.channel\.inPinnedServer,\s*ownerUser: ownerUser\(\),\s*\},\s*\)\}/,
      "FE-L8: never 'Try again' where nothing can be tried",
    );
    // One that waits for a recovery is no error, and says so only as long as
    // the channel does
    assert.match(
      view,
      /const waiting = \(\) =>\s*props\.draft\.status === "unsent" &&\s*props\.draft\.protectedNotice === "recovering";/,
    );
    assert.match(
      view,
      /const waitingShield = useProtectedShield\(\(\) =>\s*waiting\(\) \? props\.channel\.id : undefined,\s*\);/,
    );
    assert.match(
      view,
      /<Show when=\{waiting\(\)\}>\s*<Text class="label">\{waitingText\(\)\}<\/Text>\s*<Show when=\{recoveryStands\(\)\}>\s*<div class=\{uploadRow\}>\s*<button\s*type="button"\s*class=\{uploadButton\}\s*disabled=\{busy\(\)\}\s*onClick=\{openRecovery\}\s*>\s*\{recoveryCopy\.openSettings\(\)\}/,
    );
    // Beside "you can send it again now", a button that does it: the menu's
    // own retry, which asks about its files first
    assert.match(
      view,
      /<Show when=\{sendable\(\)\}>\s*<div class=\{uploadRow\}>\s*<RetryButton\s*draft=\{props\.draft\}\s*channel=\{props\.channel\}\s*busy=\{busy\(\)\}\s*\/>\s*<\/div>\s*<\/Show>\s*<\/Show>/,
    );
    assert.match(
      view,
      /const retrySend = useDraftRetry\(props\);\s*const busy = \(\) => props\.busy;\s*return \(\s*<button\s*type="button"\s*class=\{uploadButton\}\s*disabled=\{busy\(\)\}\s*onClick=\{\(\) => retrySend\(\)\}\s*>\s*<Trans>Retry sending<\/Trans>/,
    );
    // "Send it again now" only where the composer takes a message as well;
    // a recovery that stands still is said first, with the way to it
    assert.match(
      view,
      /const sendable = \(\) => \{\s*const state = waitingShield\(\)\?\.state;\s*return !recoveryStands\(\) && \(state === "protected" \|\| state === "grace"\);\s*\};/,
    );
    assert.match(
      view,
      /function waitingText\(\) \{\s*if \(recoveryStands\(\)\) return recoveryCopy\.unfinished\(\);\s*if \(sendable\(\)\) \{\s*return t`This message is still waiting\. You can send it again now\.`;\s*\}\s*return waitingShield\(\)\?\.notice === "recovering"\s*\? noticeCopy\("recovering"\)\s*: t`This message is waiting until you can send in this channel again\.`;\s*\}/,
    );
    assert.equal(view.split("You can send it again now").length, 2);
    for (const state of PROTECTED_SHIELD_STATES) {
      assert.equal(
        shieldPresentation(state).composer === "enabled",
        state === "protected" || state === "grace",
        state,
      );
    }
    assert.match(
      view,
      /const recoveryStands = useRecoveryStands\(\(\) =>\s*waiting\(\) \? props\.channel\.id : undefined,\s*\);/,
    );
    assert.match(
      view,
      /function openRecovery\(\) \{\s*openModal\(\{\s*type: "settings",\s*config: "channel",\s*context: props\.channel,\s*page: "protected",\s*\}\);\s*\}/,
    );
    // What an earlier try may have done is said beside all of that
    assert.match(
      view,
      /<Show\s*when=\{\s*props\.draft\.maybeSent &&\s*props\.draft\.status !== "sending" &&\s*props\.draft\.protectedNotice !== "maybe_unsent"\s*\}\s*>\s*<SendError>\s*\{t`This message may already have been sent\. Check the channel before you write it again\.`\}\s*<\/SendError>/,
    );
    assert.match(view, /paused\(\) \|\|\s*waiting\(\)\s*\? "sending"/);
    // F1m: a file picked for a protected channel reads its own upload flag
    // (never `autumnId`), and a row whose files a reload lost says so
    const squashed = view.replace(/\s+/g, " ");
    assert.ok(
      squashed.includes(
        "return file.protectedFile?.uploaded ? t`${name} was uploaded` " +
          ": t`${name} was not uploaded`;",
      ),
    );
    assert.ok(
      squashed.includes(
        '{props.draft.status !== "sending" ? file.protectedFor ' +
          "? protectedText() : file.autumnId ?",
      ),
    );
    assert.ok(
      squashed.includes(
        "<Show when={props.draft.hadFiles && !props.draft.files?.length}> " +
          '<Text class="label"> ' +
          "{t`This message has files that can no longer be shown here.`} " +
          "</Text> </Show>",
      ),
    );
    // FE-L6: a protected upload without a percentage (Android) shows none
    assert.ok(
      squashed.includes(
        "return file.protectedFor && progress === 0 " +
          "? `Uploading file \\`${file.file.name}\\`...` " +
          ": `Uploading file \\`${file.file.name}\\`... ${( progress * 100 ).toFixed()}%`;",
      ),
    );
    const menu = text("../../app/menus/DraftMessageContextMenu.tsx");
    assert.match(
      menu,
      /state\.draft\.retrySend\(\s*client\(\),\s*channel,\s*props\.draft\.idempotencyKey,/,
    );
    assert.match(menu, /const retrySend = useDraftRetry\(props\);/);
    const failed = member(SRC, /\n {2}private markProtectedFailed\(/);
    assert.match(
      failed,
      /error: undefined,\s*protectedNotice: notice,\s*protectedNoticeMax: max,\s*\.\.\.\(files\?\.filesPosted && \{ filesPosted: true as const \}\),\s*\.\.\.\(files\?\.filesLost && \{ filesLost: true as const \}\),/,
    );
  });

  it("S12 (C-C5g): a protected id that is not a TextChannel is refused before anything else", () => {
    const send = SEND_PROTECTED();
    assert.match(
      send,
      /^\{\s*this\.bindClient\(client\);\s*if \(channel\.type !== "TextChannel"\) \{\s*const error = new StoatSdk\.ProtectedChannelUnavailable\(\);\s*if \(retryOf\) this\.markProtectedFailed\(channel\.id, retryOf, error, true\);\s*throw error;\s*\}/,
      "first check after binding, throws the SDK refusal",
    );
    const backstop = at(send, 'if (channel.type !== "TextChannel")');
    for (const later of [
      "this.getDraft(",
      'this.set("outbox"',
      "this.popDraft(",
      "channel.sendMessage(",
    ]) {
      assert.ok(backstop < at(send, later), `backstop precedes ${later}`);
    }
  });

  it("S8: clean() keeps a text entry's key across a reload", () => {
    const clean = member(SRC, /\n {2}clean\(input: Partial<TypeDraft>\)/);
    assert.match(clean, /idempotencyKey: message\.idempotencyKey,/);
    assert.match(clean, /content: message\.content,/);
    // S3: that it had files, never the files or their local ids
    assert.match(
      clean,
      /if \(message\.hadFiles === true\) msg\.hadFiles = true;\s*if \(message\.filesPosted === true\) msg\.filesPosted = true;/,
    );
    assert.equal(count(clean, "msg.files ="), 0);
    assert.equal(count(clean, "protectedFile"), 0, "no local ids on disk");
    assert.equal(count(clean, "filesLost"), 0, "asked again after a reload");
  });
});

// ---- B: behaviour ----------------------------------------------------------

const GUARD_URL = new URL("./protectedDraftGuard.ts", import.meta.url).href;

const STUBS: Record<string, string> = {
  "solid-js": `export const Accessor = undefined;
    export const Setter = undefined;
    export const batch = (fn) => fn();
    export function createSignal(value) {
      return [() => value, (next) => (value = next)];
    }`,
  ".": `export class AbstractStore {
    constructor(state, key) { this.state = state; this.key = key; }
    get() { return this.state.get(this.key); }
    set(...args) { this.state.set(this.key, ...args); }
  }`,
  "..": `export class State {}`,
  "@revolt/common": `
    export const CONFIGURATION = {
      CHUNKED_UPLOAD_THRESHOLD: 90_000_000,
      MAX_ATTACHMENTS: 2,
      MAX_REPLIES: 5,
    };
    let n = 0;
    export const insecureUniqueId = () => "file-" + ++n;`,
  "stoat.js": `export class Message {} export const API = {};
    export class Channel {} export class Client {}
    export class ProtectedFieldRefusedClient extends Error {
      constructor(field) {
        super("ProtectedFieldRefusedClient: " + field);
        this.name = "ProtectedFieldRefusedClient";
        this.field = field;
      }
    }
    export class ProtectedChannelUnavailable extends Error {
      constructor() {
        super("ProtectedChannelUnavailable");
        this.name = "ProtectedChannelUnavailable";
      }
    }`,
  ulid: `let n = 0; export const ulid = () => "key-" + ++n;`,
  "./Layout": `export const LAYOUT_SECTIONS = {};`,
  "./chunkedUpload": `export async function uploadFileChunked() {
    globalThis.__protectedDraftUploads = (globalThis.__protectedDraftUploads ?? 0) + 1;
    throw new Error("chunked path not under test");
  }`,
  // Draft.ts also names the two refusal readers, taken from the real module
  "./draftSendError.ts": `export const describeSendError = (e) =>
    "described:" + (e && e.message);
    export { canRetrySendAsIs, encryptionRequiredSendError } from ${JSON.stringify(
      new URL("./draftSendError.ts", import.meta.url).href,
    )};`,
  "../../client/protectedAttachmentBridge.ts": `export * from ${JSON.stringify(
    new URL("../../client/protectedAttachmentBridge.ts", import.meta.url).href,
  )};`,
  "../../client/protectedSendError.ts": `export * from ${JSON.stringify(
    new URL("../../client/protectedSendError.ts", import.meta.url).href,
  )};`,
  "../../client/protectedShield.ts": `export * from ${JSON.stringify(
    new URL("../../client/protectedShield.ts", import.meta.url).href,
  )};`,
  "./protectedDraftGuard.ts": `export * from ${JSON.stringify(GUARD_URL)};`,
  "./sentTextEcho.ts": `export * from ${JSON.stringify(
    new URL("./sentTextEcho.ts", import.meta.url).href,
  )};`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUBS && context.parentURL === UNDER_TEST) {
      return { url: `protected-draft-test:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("protected-draft-test:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: STUBS[url.slice("protected-draft-test:".length)],
      };
    }
    return nextLoad(url, context);
  },
});

/** Every XMLHttpRequest the module under test constructs */
let xhrs = 0;
(globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = class {
  constructor() {
    xhrs++;
    throw new Error("no upload may start");
  }
};
Object.defineProperty(globalThis, "navigator", {
  value: { userAgent: "node" },
  configurable: true,
});
(globalThis as unknown as { Image: unknown }).Image = class {};
URL.createObjectURL = () => "blob:test";
URL.revokeObjectURL = () => {};

const { Draft } = await import(UNDER_TEST);

type Outbox = Record<string, Record<string, unknown>[]>;
type Data = { drafts: Record<string, Record<string, unknown>>; outbox: Outbox };

/** A real Draft over a fake path-setting state */
function makeDraft(hydrated = true) {
  const data: Data = { drafts: {}, outbox: {} };
  const state = {
    get: () => data,
    set: (_key: string, ...path: unknown[]) => {
      const value = path.pop();
      let target = data as unknown as Record<string, unknown>;
      for (const segment of path.slice(0, -1)) {
        target = (target[segment as string] ??= {}) as Record<string, unknown>;
      }
      target[path[path.length - 1] as string] = value;
    },
    layout: { getSectionState: () => false },
  };
  const draft = new Draft(state as never);
  if (hydrated) draft.hydrate();
  return { draft, data };
}

/** A fake client: `protectedIds` decides `isProtectedChannel` */
function makeClient(protectedIds: string[]) {
  const registered: (() => ReadonlySet<string>)[] = [];
  let prepared = 0;
  const client = {
    isProtectedChannel: (id: string) => protectedIds.includes(id),
    configuration: { features: { autumn: { url: "https://autumn.test" } } },
    authenticationHeader: ["X-Session-Token", "test"],
    e2ee: {
      setProtectedOutboxKeys: (accessor: () => ReadonlySet<string>) => {
        registered.push(accessor);
      },
      prepareDraftAttachments: async () => {
        prepared++;
        return null;
      },
    },
  };
  return { client, registered, prepared: () => prepared };
}

type Sent = { data: Record<string, unknown>; key: string; outbox: unknown };

/** A channel whose send records its arguments and the outbox at that moment */
function makeChannel(
  id: string,
  data: Data,
  outcome: () => Promise<unknown> = async () => ({}),
) {
  const sent: Sent[] = [];
  return {
    sent,
    channel: {
      id,
      type: "TextChannel" as string | undefined,
      sendMessage: (body: Record<string, unknown>, key: string) => {
        sent.push({
          data: body,
          key,
          outbox: structuredClone(data.outbox[id] ?? []),
        });
        return outcome();
      },
    },
  };
}

/** An Error with the given name (the SDK's refusal classes) */
function named(name: string) {
  return Object.assign(new Error(name), { name });
}

/** The notice the real mapping gives a send failure */
function noticeOf(failure: unknown) {
  const ui = protectedNoticeForError(failure, { op: "send" });
  assert.equal(ui.kind, "notice");
  return ui.kind === "notice" ? ui.notice : null;
}

const P = "protected-1";
const PLAIN = "plain-1";

afterEach(() => setProtectedChannelResolver(null));

describe("protected Draft behaviour", () => {
  it("B1 (C-C5a): files in a protected draft are refused with nothing popped, uploaded or prepared", async () => {
    const { draft, data } = makeDraft();
    const { client, prepared } = makeClient([P]);
    const { channel, sent } = makeChannel(P, data);
    data.drafts[P] = { content: "hello", files: ["file-x"] };
    const before = { xhrs, uploads: uploads() };

    await assert.rejects(
      draft.sendDraft(client as never, channel as never),
      (error: Error & { field?: string }) =>
        error.name === "ProtectedFieldRefusedClient" &&
        error.field === "attachments",
    );
    assert.deepEqual(data.drafts[P], { content: "hello", files: ["file-x"] });
    assert.equal(sent.length, 0);
    assert.equal(prepared(), 0, "prepareDraftAttachments never ran");
    assert.equal(xhrs, before.xhrs, "no Autumn upload");
    assert.equal(uploads(), before.uploads, "no chunked upload");
    assert.deepEqual(data.outbox[P] ?? [], []);
  });

  it("B2: protected text creates the outbox entry before the pop and keeps one key", async () => {
    const { draft, data } = makeDraft();
    const { client } = makeClient([P]);
    const { channel, sent } = makeChannel(P, data);
    data.drafts[P] = { content: "hello", replies: [] };

    await draft.sendDraft(client as never, channel as never);

    assert.equal(sent.length, 1);
    const [{ data: body, key, outbox }] = sent;
    assert.deepEqual(Object.keys(body).sort(), ["content", "replies"]);
    assert.equal(body.content, "hello");
    assert.deepEqual(outbox, [
      {
        idempotencyKey: key,
        content: "hello",
        replies: [],
        status: "sending",
        protectedSend: "posting",
      },
    ]);
    assert.equal(data.drafts[P].content, "", "popped");
    assert.deepEqual(data.outbox[P], [], "delivered entry removed");
  });

  it("B3 (C-C5d, C-C5f): known undelivered: text back in the composer, entry deleted, rethrown", async () => {
    for (const make of [
      () =>
        new ProtectedSendError({
          source: "server",
          status: 403,
          type: "NotSeated",
          body: null,
        }),
      () =>
        new ProtectedSendError({
          source: "native",
          error: { type: "not_seated" },
        }),
      () =>
        new ProtectedSendError({ source: "client", reason: "flag_stripped" }),
      () => new ProtectedSendError(named("ProtectedChannelUnavailable")),
      () => named("ProtectedChannelUnavailable"), // the SDK, web shell
    ]) {
      const { draft, data } = makeDraft();
      const { client } = makeClient([P]);
      const error = make();
      const { channel } = makeChannel(P, data, () => Promise.reject(error));
      const replies = [{ id: "m1", mention: false }];
      data.drafts[P] = { content: "secret", replies };

      await assert.rejects(
        draft.sendDraft(client as never, channel as never),
        (thrown: unknown) => thrown === error,
      );
      assert.equal(data.drafts[P].content, "secret", "text restored");
      assert.deepEqual(data.drafts[P].replies, replies, "replies restored");
      assert.deepEqual(data.outbox[P], [], "exactly one copy: no entry");
    }
  });

  it("B10 (C-C5e): unknown outcome: failed entry under the same key, composer NOT refilled", async () => {
    for (const [make, notice] of [
      [() => new ProtectedSendError({ source: "transport" }), "network_error"],
      [
        () =>
          new ProtectedSendError({ source: "client", reason: "maybe_unsent" }),
        "maybe_unsent",
      ],
      [
        () =>
          new ProtectedSendError({
            source: "client",
            reason: "unexpected_error",
          }),
        "maybe_unsent",
      ],
      // thrown after delivery (the row was stored, the SDK cache failed)
      [() => new ProtectedSendError(new TypeError("x")), "maybe_unsent"],
      [() => ({ some: "record" }), "maybe_unsent"],
    ] as const) {
      const { draft, data } = makeDraft();
      const { client } = makeClient([P]);
      const error = make();
      const { channel, sent } = makeChannel(P, data, () =>
        Promise.reject(error),
      );
      data.drafts[P] = { content: "maybe sent", replies: [] };

      await assert.rejects(
        draft.sendDraft(client as never, channel as never),
        (thrown: unknown) => thrown === error,
      );
      assert.equal(data.drafts[P].content, "", "not put back in the composer");
      assert.equal(data.outbox[P].length, 1);
      const [entry] = data.outbox[P];
      assert.equal(entry.idempotencyKey, sent[0].key, "same key kept");
      assert.equal(entry.content, "maybe sent");
      assert.equal(entry.status, "failed");
      assert.equal(entry.error, undefined, "no error text stored");
      assert.equal(entry.protectedNotice, notice);
    }
  });

  it("B4: an undelivered send never overwrites text typed meanwhile; the entry keeps it", async () => {
    const { draft, data } = makeDraft();
    const { client } = makeClient([P]);
    const failure = { source: "native", error: { type: "not_seated" } };
    const { channel } = makeChannel(P, data, async () => {
      data.drafts[P] = { content: "typed meanwhile" };
      throw new ProtectedSendError(failure);
    });
    data.drafts[P] = { content: "first" };

    await assert.rejects(draft.sendDraft(client as never, channel as never));
    assert.equal(data.drafts[P].content, "typed meanwhile");
    const [entry] = data.outbox[P];
    assert.equal(entry.content, "first", "text kept in the outbox");
    assert.equal(entry.status, "failed");
    assert.equal(entry.protectedNotice, noticeOf(failure));
  });

  it("B12: a send refused during this device's own recovery waits: nothing typed is lost, nothing reads as failed", async () => {
    const waits = () =>
      new ProtectedSendError({
        source: "native",
        error: { type: "recovery_pending", channel_id: P },
      });
    // A fresh send: text and replies are back in the composer.
    const fresh = makeDraft();
    const { client } = makeClient([P]);
    const replies = [{ id: "m1", mention: false }];
    fresh.data.drafts[P] = { content: "typed", replies };
    const one = makeChannel(P, fresh.data, () => Promise.reject(waits()));
    await assert.rejects(
      fresh.draft.sendDraft(client as never, one.channel as never),
    );
    assert.equal(fresh.data.drafts[P].content, "typed");
    assert.deepEqual(fresh.data.drafts[P].replies, replies);
    assert.deepEqual(fresh.data.outbox[P], []);

    // Something was typed meanwhile: the message keeps its place and waits.
    const { draft, data } = makeDraft();
    let answer: () => Promise<unknown> = async () => {
      data.drafts[P] = { content: "typed meanwhile" };
      throw waits();
    };
    const { channel, sent } = makeChannel(P, data, () => answer());
    data.drafts[P] = { content: "first" };
    await assert.rejects(draft.sendDraft(client as never, channel as never));
    assert.equal(data.drafts[P].content, "typed meanwhile");
    const waiting = (what: string) => {
      assert.equal(data.outbox[P].length, 1, what);
      const [entry] = data.outbox[P];
      assert.equal(entry.content, "first", what);
      assert.equal(entry.idempotencyKey, sent[0].key, what);
      assert.equal(entry.status, "unsent", what);
      assert.equal(entry.error, undefined, what);
      assert.equal(entry.protectedNotice, "recovering", what);
    };
    waiting("queued");

    // A retry while it still runs waits as well; one afterwards goes out.
    const retry = async () => {
      draft.retrySend(client as never, channel as never, sent[0].key, () => {});
      await new Promise((resolve) => setImmediate(resolve));
    };
    answer = () => Promise.reject(waits());
    await retry();
    waiting("retried");
    answer = async () => ({});
    await retry();
    assert.equal(sent.at(-1)!.key, sent[0].key);
    assert.deepEqual(data.outbox[P], []);
  });

  it("B5 (C-C5c): a protected retry sends under the same key; its failure stays on the entry", async () => {
    const { draft, data } = makeDraft();
    const { client } = makeClient([P]);
    let next: unknown = new ProtectedSendError({ source: "transport" });
    const { channel, sent } = makeChannel(P, data, async () => {
      if (next) throw next;
      return {};
    });
    data.drafts[P] = { content: "again" };

    await assert.rejects(draft.sendDraft(client as never, channel as never));
    const key = sent[0].key;
    assert.equal(data.drafts[P].content, "", "unknown: not restored");

    // A retried key is never "known undelivered": an earlier attempt under
    // it may still be pending in the bridge, so even a refusal keeps it
    const refusal = {
      source: "server",
      status: 403,
      type: "NotSeated",
      body: null,
    };
    next = new ProtectedSendError(refusal);
    const errors: unknown[] = [];
    draft.retrySend(client as never, channel as never, key, (e: unknown) =>
      errors.push(e),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sent[1].key, key, "same key on retry");
    assert.equal(errors.length, 1, "retry failure surfaced");
    assert.equal(data.outbox[P].length, 1);
    assert.equal(data.outbox[P][0].idempotencyKey, key);
    assert.equal(data.outbox[P][0].status, "failed");
    assert.equal(data.outbox[P][0].protectedNotice, noticeOf(refusal));
    assert.equal(data.drafts[P].content, "", "retry never refills composer");

    next = null;
    draft.retrySend(client as never, channel as never, key);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sent[2].key, key);
    assert.deepEqual(data.outbox[P], [], "delivered on the same key");
  });

  it("B11 (C-C5g): a protected id relabelled away from TextChannel never sends, Retry included", async () => {
    for (const type of [
      "Thread",
      "Group",
      "DirectMessage",
      "SavedMessages",
      undefined,
    ]) {
      const { draft, data } = makeDraft();
      const { client, prepared } = makeClient([P]);
      const { channel, sent } = makeChannel(P, data);
      channel.type = type; // undefined too: not hydrated yet
      data.drafts[P] = { content: "secret", replies: [] };
      const before = { xhrs, uploads: uploads() };

      await assert.rejects(
        draft.sendDraft(client as never, channel as never),
        (error: Error) => error.name === "ProtectedChannelUnavailable",
      );
      assert.equal(sent.length, 0, `${type}: nothing sent`);
      assert.equal(data.drafts[P].content, "secret", "the composer keeps it");
      assert.deepEqual(data.outbox[P] ?? [], [], "no outbox entry");
      assert.equal(prepared(), 0);
      assert.equal(xhrs, before.xhrs);
      assert.equal(uploads(), before.uploads);
    }

    // Retry: an entry from an unknown-outcome send, then the server
    // relabels the channel
    const { draft, data } = makeDraft();
    const { client } = makeClient([P]);
    const made = makeChannel(P, data, () =>
      Promise.reject(new ProtectedSendError({ source: "transport" })),
    );
    data.drafts[P] = { content: "secret" };
    await assert.rejects(
      draft.sendDraft(client as never, made.channel as never),
    );
    const key = made.sent[0].key;
    made.channel.type = "Thread";
    const errors: unknown[] = [];
    draft.retrySend(client as never, made.channel as never, key, (e: unknown) =>
      errors.push(e),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(made.sent.length, 1, "the retry sent nothing");
    assert.equal(errors.length, 1);
    assert.equal((errors[0] as Error).name, "ProtectedChannelUnavailable");
    const [entry] = data.outbox[P];
    assert.equal(entry.idempotencyKey, key, "entry kept under its key");
    assert.equal(entry.status, "failed");
    assert.equal(entry.protectedNotice, "not_available");
  });

  it("B6: non-protected sends keep today's path (fresh key, upload path, swallow)", async () => {
    const { draft, data } = makeDraft();
    const { client, prepared } = makeClient([P]);
    const failing = makeChannel(PLAIN, data, () =>
      Promise.reject(new Error("boom")),
    );
    data.drafts[PLAIN] = { content: "plain" };

    await draft.sendDraft(client as never, failing.channel as never);
    assert.equal(prepared(), 1, "the shared E2EE gate still runs");
    assert.equal(data.drafts[PLAIN].content, "", "popped, not restored");
    const [entry] = data.outbox[PLAIN];
    assert.equal(entry.status, "failed");
    assert.equal(entry.error, "described:boom");
    assert.notEqual(entry.idempotencyKey, undefined);
  });

  it("B7: the resolver is installed by the first send and answers from the client", async () => {
    const { draft, data } = makeDraft();
    const { client } = makeClient([P]);
    assert.equal(isProtectedForDraft(P), false, "nothing installed yet");
    const { channel } = makeChannel(PLAIN, data);
    data.drafts[PLAIN] = { content: "hi" };
    await draft.sendDraft(client as never, channel as never);
    assert.equal(isProtectedForDraft(P), true);
    assert.equal(isProtectedForDraft(PLAIN), false);
  });

  it("B8 (C-C5b): addFile admits nothing to a protected channel", async () => {
    const { draft, data } = makeDraft();
    const { client } = makeClient([P]);
    draft.bindClient(client as never);

    await draft.addFile(P, new File(["x"], "x.txt"));
    assert.equal(data.drafts[P]?.files, undefined);

    await draft.addFile(PLAIN, new File(["y"], "y.txt"));
    assert.equal(
      (data.drafts[PLAIN].files as string[]).length,
      1,
      "plain still attaches",
    );
  });

  it("B9: outbox keys are registered once per client and throw until hydrate", () => {
    const { draft, data } = makeDraft(false);
    const first = makeClient([P]);
    draft.bindClient(first.client as never);
    draft.bindClient(first.client as never);
    assert.equal(first.registered.length, 1, "once per client");

    const [accessor] = first.registered;
    assert.throws(() => accessor(), /outbox not loaded/);

    data.outbox[P] = [{ idempotencyKey: "k1", content: "a", status: "unsent" }];
    data.outbox[PLAIN] = [
      { idempotencyKey: "k2", content: "b", status: "failed" },
    ];
    draft.hydrate();
    assert.deepEqual([...accessor()].sort(), ["k1", "k2"]);

    const second = makeClient([]);
    draft.bindClient(second.client as never);
    assert.equal(second.registered.length, 1, "a new client re-registers");
    assert.equal(isProtectedForDraft(P), false, "resolver follows the client");
  });
});

// ---- B (S3): files of a protected channel ----------------------------------

type Upload = { localId: string; signal: AbortSignal; done(): void };

/**
 * A client whose bridge has the file calls; `log` is their order. `failing`
 * answers an upload by its local id.
 */
function makeFileClient(protectedIds: string[]) {
  const made = makeClient(protectedIds);
  const log: string[] = [];
  const texts: unknown[] = [];
  const failing = new Map<string, () => unknown>();
  const hold = { uploads: false, held: [] as Upload[] };
  const refuse: { budget?: () => unknown; prepare?: () => unknown } = {};
  let n = 0;
  Object.assign(made.client.e2ee, {
    prepareProtectedAttachments: async (channelId: string, files: File[]) => {
      assert.ok(protectedIds.includes(channelId));
      return files.map((file) => {
        const localId = `local-${file.name}-${++n}`;
        log.push(`prepare ${localId}`);
        if (refuse.prepare) throw refuse.prepare();
        return {
          localId,
          size: file.size,
          ciphertextSize: file.size + 32,
          name: file.name,
          mime: file.type,
        };
      });
    },
    checkProtectedBudget: async (
      _channelId: string,
      localIds: string[],
      text: string,
      replies: string[],
    ) => {
      log.push(`budget ${localIds.join("+")}`);
      texts.push([text, replies]);
      if (refuse.budget) throw refuse.budget();
    },
    uploadProtectedAttachment: async (
      _channelId: string,
      prepared: { localId: string },
      opts: { signal: AbortSignal; onProgress(f: number): void },
    ) => {
      const { localId } = prepared;
      log.push(`upload ${localId}`);
      opts.onProgress(0.5);
      await Promise.resolve();
      if (hold.uploads) {
        await new Promise<void>((resolve, reject) => {
          hold.held.push({ localId, signal: opts.signal, done: resolve });
          opts.signal.addEventListener("abort", () =>
            reject(new ProtectedAttachmentError({ code: "aborted" })),
          );
        });
      }
      const answer = failing.get(localId)?.();
      if (answer) throw answer;
      opts.onProgress(1);
      log.push(`uploaded ${localId}`);
      return `blob-${localId}`;
    },
  });
  return { ...made, log, texts, failing, hold, refuse };
}

const fileError = (code: string) =>
  new ProtectedAttachmentError({ code } as ProtectedAttachmentFailure);

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A protected draft with admitted files `names`, and text */
async function withFiles(
  made: ReturnType<typeof makeDraft>,
  client: unknown,
  names: string[],
  content: string,
) {
  made.draft.bindClient(client as never);
  for (const name of names) {
    const file = new File([name], name, { type: "text/plain" });
    await made.draft.addFile(P, file, true);
  }
  made.data.drafts[P] = { ...made.data.drafts[P], content };
  return [...(made.data.drafts[P].files as string[])];
}

const step = (log: string[], verb: string) =>
  log.filter((line) => line.startsWith(`${verb} `));

describe("protected Draft files (S3)", () => {
  it("B12: prepared, budget, uploaded, then one send with the local ids in order; nothing else is called", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, log, texts, prepared } = makeFileClient([P]);
    const ids = await withFiles(made, client, ["a", "b"], "hello");
    const replies = [{ id: "m1", mention: true }];
    data.drafts[P].replies = replies;
    const { channel, sent } = makeChannel(P, data);
    const before = { xhrs, uploads: uploads() };

    await draft.sendDraft(client as never, channel as never);

    assert.deepEqual(log, [
      "prepare local-a-1",
      "prepare local-b-2",
      "budget local-a-1+local-b-2",
      "upload local-a-1",
      "upload local-b-2",
      "uploaded local-a-1",
      "uploaded local-b-2",
    ]);
    assert.deepEqual(texts, [["hello", ["m1"]]]);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].data, {
      content: "hello",
      replies,
      protectedFiles: ["local-a-1", "local-b-2"],
    });
    assert.deepEqual(sent[0].outbox, [
      {
        idempotencyKey: sent[0].key,
        content: "hello",
        replies,
        status: "sending",
        protectedSend: "posting",
        files: ids,
        hadFiles: true,
      },
    ]);
    assert.equal(prepared(), 0, "never the DM preparation");
    assert.equal(xhrs, before.xhrs, "no plaintext upload");
    assert.equal(uploads(), before.uploads, "no chunked upload");
    assert.deepEqual(data.outbox[P], []);
    assert.deepEqual(data.drafts[P].files, []);
    for (const id of ids) assert.equal(draft.getFile(id), undefined, "freed");
  });

  it("B13: files alone are a message", async () => {
    const made = makeDraft();
    const { client } = makeFileClient([P]);
    await withFiles(made, client, ["a"], "");
    const { channel, sent } = makeChannel(P, made.data);
    await made.draft.sendDraft(client as never, channel as never);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].data.content, "");
    assert.deepEqual(sent[0].data.protectedFiles, ["local-a-1"]);
    assert.equal(
      (sent[0].outbox as { content: unknown }[])[0].content,
      "",
      "a string, or clean() would drop the entry on a reload",
    );
  });

  it("B14: over budget: nothing is uploaded or sent; text and files are back, and a later try encrypts nothing again", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, log, refuse } = makeFileClient([P]);
    const ids = await withFiles(made, client, ["a", "b"], "too long");
    const { channel, sent } = makeChannel(P, data);
    const error = fileError("budget_exceeded");
    refuse.budget = () => error;

    await assert.rejects(
      draft.sendDraft(client as never, channel as never),
      (thrown: unknown) => thrown === error,
    );
    assert.deepEqual(step(log, "upload"), []);
    assert.equal(sent.length, 0);
    assert.equal(data.drafts[P].content, "too long");
    assert.deepEqual(data.drafts[P].files, ids);
    assert.deepEqual(data.outbox[P], [], "exactly one copy");

    refuse.budget = undefined;
    draft.removeFile(P, ids[1]);
    data.drafts[P] = { content: "shorter", files: [ids[0]] };
    await draft.sendDraft(client as never, channel as never);
    assert.equal(step(log, "prepare").length, 2, "each file encrypted once");
    assert.deepEqual(sent[0].data.protectedFiles, ["local-a-1"]);
  });

  it("B15: a failed upload lets the others finish and keeps the files; the next try uploads only what is missing", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, log, failing, hold } = makeFileClient([P]);
    const ids = await withFiles(made, client, ["a", "b"], "hi");
    const { channel, sent } = makeChannel(P, data);
    const error = fileError("storage_full");
    failing.set("local-b-2", () => error);

    await assert.rejects(
      draft.sendDraft(client as never, channel as never),
      (thrown: unknown) => thrown === error,
    );
    assert.equal(sent.length, 0);
    assert.deepEqual(data.drafts[P].files, ids);
    assert.equal(data.drafts[P].content, "hi");
    assert.deepEqual(data.outbox[P], []);

    failing.clear();
    log.length = 0;
    await draft.sendDraft(client as never, channel as never);
    assert.deepEqual(log, [
      "budget local-a-1+local-b-2",
      "upload local-b-2",
      "uploaded local-b-2",
    ]);
    assert.deepEqual(sent[0].data.protectedFiles, ["local-a-1", "local-b-2"]);

    // While one is still going, the other's failure never stops it: it is
    // done when the draft comes back
    log.length = 0;
    await withFiles(made, client, ["c", "d"], "again");
    hold.uploads = true;
    const failed = draft.sendDraft(client as never, channel as never);
    for (let i = 0; i < 3; i++) await tick();
    assert.equal(hold.held.length, 2);
    failing.set(hold.held[0].localId, () => fileError("network"));
    hold.held[0].done();
    await tick();
    assert.equal(hold.held[1].signal.aborted, false);
    assert.equal(data.outbox[P].length, 1, "still sending");
    hold.held[1].done();
    await assert.rejects(
      failed,
      (e: ProtectedAttachmentError) => e.failure.code === "network",
    );
    assert.equal(sent.length, 1);
    failing.clear();
    hold.uploads = false;
    log.length = 0;
    await draft.sendDraft(client as never, channel as never);
    assert.deepEqual(step(log, "upload"), ["upload local-c-3"]);
    assert.equal(sent.length, 2);
  });

  it("B37: files refused during this device's own recovery go back with their text; afterwards only what is missing is done", async () => {
    const waits = () =>
      new ProtectedSendError({
        source: "native",
        error: { type: "recovery_pending", channel_id: P },
      });
    for (const at of ["prepare", "upload", "send"] as const) {
      const made = makeDraft();
      const { draft, data } = made;
      const { client, log, failing, refuse } = makeFileClient([P]);
      const ids = await withFiles(made, client, ["a", "b"], "hi");
      let refused = at === "send";
      const { channel, sent } = makeChannel(P, data, async () => {
        if (refused) throw waits();
        return {};
      });
      if (at === "prepare") refuse.prepare = waits;
      if (at === "upload") {
        failing.set("local-a-1", waits);
        failing.set("local-b-2", waits);
      }
      await assert.rejects(
        draft.sendDraft(client as never, channel as never),
        (e: ProtectedSendError) => e.name === "ProtectedSendError",
      );
      assert.equal(sent.length, at === "send" ? 1 : 0, at);
      assert.deepEqual(data.drafts[P].files, ids, at);
      assert.equal(data.drafts[P].content, "hi", at);
      assert.deepEqual(data.outbox[P], [], at);

      refused = false;
      refuse.prepare = undefined;
      failing.clear();
      log.length = 0;
      await draft.sendDraft(client as never, channel as never);
      assert.equal(step(log, "prepare").length, at === "prepare" ? 2 : 0, at);
      assert.equal(step(log, "upload").length, at === "send" ? 0 : 2, at);
      assert.equal(sent.length, at === "send" ? 2 : 1, at);
      assert.deepEqual(data.outbox[P], [], at);
    }
  });

  it("B38: a message that may be on the server already waits for a recovery too, and what is known of it stays", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, log } = makeFileClient([P]);
    await withFiles(made, client, ["a"], "hi");
    let next: unknown = new ProtectedSendError({ source: "transport" });
    const { channel, sent } = makeChannel(P, data, async () => {
      if (next) throw next;
      return {};
    });
    await assert.rejects(draft.sendDraft(client as never, channel as never));
    const { key } = sent[0];
    assert.equal(data.outbox[P][0].filesPosted, true);
    log.length = 0;
    next = new ProtectedSendError({
      source: "native",
      error: { type: "recovery_pending", channel_id: P },
    });
    draft.retrySend(client as never, channel as never, key, () => {});
    await tick();
    const [entry] = data.outbox[P];
    assert.equal(entry.status, "unsent");
    assert.equal(entry.protectedNotice, "recovering");
    assert.equal(entry.filesPosted, true);
    assert.equal(entry.filesLost, undefined);
    next = null;
    draft.retrySend(client as never, channel as never, key);
    await tick();
    assert.equal(sent.at(-1)!.key, key);
    assert.deepEqual(data.outbox[P], []);
    assert.deepEqual(log, [], "nothing prepared or uploaded again");
  });

  it("B39: that a message may have been sent already is kept while it waits, over a reload and after another failure", async () => {
    const { draft, data } = makeDraft();
    const { client } = makeClient([P]);
    const fail = (failure: unknown) => () =>
      Promise.reject(new ProtectedSendError(failure));
    const waits = fail({
      source: "native",
      error: { type: "recovery_pending", channel_id: P },
    });
    const refused = fail({
      source: "server",
      status: 403,
      type: "NotSeated",
      body: { type: "NotSeated" },
    });
    let answer = fail({ source: "client", reason: "maybe_unsent" });
    const { channel, sent } = makeChannel(P, data, () => answer());
    data.drafts[P] = { content: "once" };
    await assert.rejects(draft.sendDraft(client as never, channel as never));
    const entry = () => data.outbox[P][0];
    assert.equal(entry().protectedNotice, "maybe_unsent");
    // From the first time on: a reload may come before any retry, and an
    // entry stored before there was a mark has only the notice.
    assert.equal(entry().maybeSent, true);
    const { maybeSent: _mark, ...older } = structuredClone(entry());
    for (const stored of [structuredClone(entry()), older]) {
      const loaded = draft.clean({ outbox: { [P]: [stored] } } as never);
      assert.equal(loaded.outbox[P][0].status, "unsent");
      assert.equal(loaded.outbox[P][0].maybeSent, true);
    }
    const retry = async () => {
      const { key } = sent[0];
      draft.retrySend(client as never, channel as never, key, () => {});
      await tick();
      assert.equal(sent.at(-1)!.key, key);
    };
    answer = waits;
    for (let i = 0; i < 2; i++) {
      await retry();
      assert.equal(entry().protectedNotice, "recovering");
      assert.equal(entry().maybeSent, true);
    }
    const kept = draft.clean(structuredClone(data) as never);
    assert.equal(kept.outbox[P][0].maybeSent, true);
    answer = refused;
    await retry();
    assert.equal(entry().status, "failed");
    assert.notEqual(entry().protectedNotice, "recovering");
    assert.equal(entry().maybeSent, true);
    // A failure without a text of its own never says that it was not sent.
    answer = fail({ source: "native", error: { type: "something_new" } });
    await retry();
    assert.equal(entry().protectedNotice, "maybe_unsent");

    // One that never got further than the refusal says nothing of the kind.
    const fresh = makeDraft();
    let first = true;
    const other = makeChannel(P, fresh.data, () => {
      if (first) fresh.data.drafts[P] = { content: "typed meanwhile" };
      first = false;
      return waits();
    });
    fresh.data.drafts[P] = { content: "new" };
    await assert.rejects(
      fresh.draft.sendDraft(client as never, other.channel as never),
    );
    assert.equal(fresh.data.outbox[P][0].protectedNotice, "recovering");
    assert.equal(fresh.data.outbox[P][0].maybeSent, undefined);
  });

  it("B40: a message is said to be possibly sent only where a try may have sent it", async () => {
    const refusal = {
      source: "server",
      status: 403,
      type: "NotSeated",
      body: { type: "NotSeated" },
    };
    /** One send, its text kept from going back, then a retry of it */
    async function twice(first: unknown, second: unknown) {
      const { draft, data } = makeDraft();
      const { client } = makeClient([P]);
      let error = first;
      const { channel } = makeChannel(P, data, () => {
        data.drafts[P] = { content: "typed meanwhile" };
        return Promise.reject(error);
      });
      data.drafts[P] = { content: "once" };
      await assert.rejects(draft.sendDraft(client as never, channel as never));
      const [before] = structuredClone(data.outbox[P]);
      error = second;
      draft.retrySend(
        client as never,
        channel as never,
        before.idempotencyKey,
        () => {},
      );
      await tick();
      return [before, data.outbox[P][0]];
    }
    const failed = (failure: unknown) => new ProtectedSendError(failure);
    const unheard = [
      { source: "transport" },
      { source: "client", reason: "unexpected_error" },
    ];
    const refusals = [
      refusal,
      { source: "server", status: 418, type: "NewRefusal", body: {} },
      { source: "client", reason: "no_group" },
    ];

    // Refused each time: nothing says that it was sent.
    for (const first of refusals) {
      for (const second of refusals) {
        for (const entry of await twice(failed(first), failed(second))) {
          assert.equal(entry.status, "failed");
          assert.equal(entry.maybeSent, undefined, JSON.stringify(first));
          assert.notEqual(entry.protectedNotice, "maybe_unsent");
        }
      }
    }
    // No answer: it may have been, and a refusal of the next try doesn't
    // take that back.
    for (const first of unheard) {
      for (const entry of await twice(failed(first), failed(refusal))) {
        assert.equal(entry.maybeSent, true, JSON.stringify(first));
      }
      const [before, after] = await twice(failed(refusal), failed(first));
      assert.equal(before.maybeSent, undefined);
      assert.equal(after.maybeSent, true);
    }
  });

  it("B41: a retry that fails before anything goes out leaves a refused message refused", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, refuse } = makeFileClient([P]);
    await withFiles(made, client, ["a"], "once");
    const { channel, sent } = makeChannel(P, data, () => {
      data.drafts[P] = { content: "typed meanwhile" };
      return Promise.reject(
        new ProtectedSendError({
          source: "server",
          status: 403,
          type: "NotSeated",
          body: { type: "NotSeated" },
        }),
      );
    });
    await assert.rejects(draft.sendDraft(client as never, channel as never));
    const entry = () => data.outbox[P][0];
    assert.equal(entry().maybeSent, undefined);
    // Its files can't be made ready this time, and nothing says why.
    refuse.budget = () => new TypeError("unexpected");
    draft.retrySend(
      client as never,
      channel as never,
      entry().idempotencyKey,
      () => {},
    );
    await tick();
    assert.equal(sent.length, 1, "nothing was posted");
    assert.equal(entry().status, "failed");
    assert.notEqual(entry().protectedNotice, "maybe_unsent");
    assert.equal(entry().maybeSent, undefined);
  });

  it("B42: a message the app was still sending when it closed may have been sent", async () => {
    const { draft, data } = makeDraft();
    const { client } = makeClient([P]);
    let during: { outbox: Record<string, unknown[]> } | undefined;
    const { channel } = makeChannel(P, data, async () => {
      during = structuredClone(data) as never;
      return {};
    });
    data.drafts[P] = { content: "once" };
    await draft.sendDraft(client as never, channel as never);
    const [stored] = during!.outbox[P] as Record<string, unknown>[];
    assert.equal(stored.status, "sending");
    const load = (entry: object) =>
      draft.clean({ outbox: { [P]: [entry] } } as never).outbox[P][0];
    assert.equal(load(stored).status, "unsent");
    assert.equal(load(stored).maybeSent, true);
    // Not one that had ended, nor one of any other chat.
    assert.equal(load({ ...stored, status: "failed" }).maybeSent, undefined);
    const { protectedSend: _mark, ...elsewhere } = stored;
    assert.equal(load(elsewhere).maybeSent, undefined);
  });

  it("B44: a refusal that surely came first gives the message back; the same one with an earlier try in doubt says that it may be there", async () => {
    const notSent = [
      ...UNDELIVERED.map((reason) => ({ source: "client", reason })),
      { source: "server", status: 403, type: "NotSeated", body: null },
      { source: "native", error: { type: "not_seated" } },
    ];
    assert.ok(notSent.length > 25);
    /** One send that ends with `failure`, and the entry after a reload */
    async function once(failure: unknown, meanwhile: boolean) {
      const { draft, data } = makeDraft();
      const { client } = makeClient([P]);
      const { channel } = makeChannel(P, data, () => {
        if (meanwhile) data.drafts[P] = { content: "typed meanwhile" };
        return Promise.reject(new ProtectedSendError(failure));
      });
      data.drafts[P] = { content: "once" };
      await assert.rejects(draft.sendDraft(client as never, channel as never));
      const kept = draft.clean(structuredClone(data) as never).outbox[P] ?? [];
      return { text: data.drafts[P].content, now: data.outbox[P], kept };
    }
    for (const failure of notSent) {
      const at = JSON.stringify(failure);
      // Not sent: the text is back, and no copy of it is left behind.
      const back = await once(failure, false);
      assert.equal(back.text, "once", at);
      assert.deepEqual(back.now, [], at);
      // Or on its row, when something else was typed.
      const row = await once(failure, true);
      assert.equal(row.now[0].status, "failed", at);
      assert.equal(row.now[0].maybeSent, undefined, at);
      assert.notEqual(row.now[0].protectedNotice, "maybe_unsent", at);
      assert.equal(row.kept[0].maybeSent, undefined, at);

      const doubt = await once({ ...failure, inDoubt: true }, false);
      assert.equal(doubt.text, "", `${at}: never written twice`);
      assert.equal(doubt.now.length, 1, at);
      assert.equal(doubt.now[0].status, "failed", at);
      assert.equal(doubt.now[0].maybeSent, true, at);
      assert.notEqual(doubt.now[0].protectedNotice, "send_refused", at);
      assert.equal(doubt.kept[0].maybeSent, true, at);
    }
  });

  it("B45: a removed owner device: the files of a message that may be there stay with it, and a retry takes no doubt back", async () => {
    const removed = { source: "client", reason: "signer_removed" };
    for (const inDoubt of [false, true]) {
      const made = makeDraft();
      const { draft, data } = made;
      const { client } = makeFileClient([P]);
      await withFiles(made, client, ["a"], "once");
      let failure: object = inDoubt ? { ...removed, inDoubt } : removed;
      const { channel } = makeChannel(P, data, () => {
        data.drafts[P] = { content: "typed meanwhile" };
        return Promise.reject(new ProtectedSendError(failure));
      });
      await assert.rejects(draft.sendDraft(client as never, channel as never));
      const entry = () => data.outbox[P][0];
      const mark = inDoubt ? true : undefined;
      assert.equal(entry().protectedNotice, noticeOf(removed));
      assert.equal(entry().filesPosted, mark);
      assert.equal(entry().maybeSent, mark);
      // The next try is refused before it looks at what is stored.
      failure = removed;
      draft.retrySend(
        client as never,
        channel as never,
        entry().idempotencyKey as string,
        () => {},
      );
      for (let i = 0; i < 4; i++) await tick();
      assert.equal(entry().status, "failed");
      assert.equal(entry().filesPosted, mark);
      assert.equal(entry().maybeSent, mark);
      if (!inDoubt) assert.notEqual(entry().protectedNotice, "maybe_unsent");
    }
  });

  it("B43: a message whose files were still uploading when the app closed was not sent, unless that could not be noted", async () => {
    const notes = new Map<string, string>();
    let full = false;
    const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => notes.get(key) ?? null,
        setItem: (key: string, value: string) => {
          if (full) throw new Error("QuotaExceededError");
          notes.set(key, value);
        },
        removeItem: (key: string) => void notes.delete(key),
      },
    });
    try {
      /** What a reload makes of the entry and the notes as they are now */
      const reload = (data: Data) => {
        const { draft } = makeDraft();
        return draft.clean(structuredClone(data) as never).outbox[P][0]
          .maybeSent;
      };
      const start = async () => {
        const made = makeDraft();
        const plane = makeFileClient([P]);
        await withFiles(made, plane.client, ["a"], "once");
        return { ...made, ...plane };
      };

      // Uploading, then posting. The note is gone before the request is
      // made; the entry's own word may reach the disk later.
      const { draft, data, client, hold } = await start();
      hold.uploads = true;
      let during: { marked: unknown; late: unknown; notes: number } | undefined;
      const stored: { early?: Data } = {};
      const { channel, sent } = makeChannel(P, data, async () => {
        during = {
          marked: reload(data),
          late: reload(stored.early!),
          notes: notes.size,
        };
        return {};
      });
      const done = draft.sendDraft(client as never, channel as never);
      await tick();
      const early = structuredClone(data);
      stored.early = early;
      assert.equal(sent.length, 0);
      assert.equal(data.outbox[P][0].status, "sending");
      assert.equal(reload(data), undefined, "not sent");
      hold.held.forEach((upload) => upload.done());
      await done;
      assert.deepEqual(during, { marked: true, late: true, notes: 0 });
      assert.equal(notes.size, 0);

      // Nothing could be noted: it counts as possibly sent.
      full = true;
      const other = await start();
      other.hold.uploads = true;
      const unnoted = other.draft.sendDraft(
        other.client as never,
        makeChannel(P, other.data).channel as never,
      );
      await tick();
      assert.equal(reload(other.data), true);
      other.hold.held.forEach((upload) => upload.done());
      await unnoted;

      // Refused before anything went out and uploading again: not sent. One
      // that may have been sent before that stays so.
      full = false;
      for (const earlier of [false, true]) {
        const again = await start();
        let answer: unknown = earlier
          ? new ProtectedSendError({ source: "transport" })
          : null;
        const target = makeChannel(P, again.data, async () => {
          if (answer) throw answer;
          return {};
        });
        if (earlier) {
          await assert.rejects(
            again.draft.sendDraft(
              again.client as never,
              target.channel as never,
            ),
          );
          const { idempotencyKey } = again.data.outbox[P][0];
          answer = null;
          let retried: unknown;
          const { sendMessage } = target.channel;
          target.channel.sendMessage = (body, key) => {
            retried = again.data.outbox[P][0].maybeSent;
            return sendMessage(body, key);
          };
          again.draft.retrySend(
            again.client as never,
            target.channel as never,
            idempotencyKey as string,
          );
          await tick();
          assert.equal(retried, true);
        } else {
          answer = clientRefusal("files_not_uploaded");
          const sending = again.draft.sendDraft(
            again.client as never,
            target.channel as never,
          );
          again.hold.uploads = false;
          for (let i = 0; i < 50 && target.sent.length === 0; i++) {
            await Promise.resolve();
          }
          again.hold.uploads = true;
          answer = null;
          await tick();
          assert.equal(target.sent.length, 1);
          assert.equal(reload(again.data), undefined, "uploading again");
          again.hold.held.forEach((upload) => upload.done());
          await sending;
          assert.equal(target.sent.length, 2);
        }
        assert.equal(notes.size, 0);
      }

      // Deleted while it uploads, or failed there: nothing is left behind.
      const gone = await start();
      gone.hold.uploads = true;
      const target = makeChannel(P, gone.data);
      const stopped = gone.draft.sendDraft(
        gone.client as never,
        target.channel as never,
      );
      await tick();
      assert.equal(notes.size, 1);
      const [{ idempotencyKey }] = gone.data.outbox[P];
      gone.draft.cancelSend(target.channel as never, idempotencyKey as string);
      assert.equal(notes.size, 0);
      gone.hold.held.forEach((upload) => upload.done());
      await stopped;

      const failed = await start();
      failed.hold.uploads = true;
      failed.failing.set("local-a-1", () => new Error("offline"));
      const failing = failed.draft.sendDraft(
        failed.client as never,
        makeChannel(P, failed.data).channel as never,
      );
      await tick();
      failed.data.drafts[P] = { content: "typed meanwhile" };
      failed.hold.held.forEach((upload) => upload.done());
      await assert.rejects(failing);
      assert.equal(failed.data.outbox[P][0].status, "failed");
      assert.equal(failed.data.outbox[P][0].maybeSent, undefined);
      assert.equal(notes.size, 0);

      // The next start uses the note up.
      const late = makeDraft(false);
      late.data.outbox = structuredClone(early).outbox;
      notes.set(`protected-upload:${early.outbox[P][0].idempotencyKey}`, "1");
      late.draft.hydrate();
      assert.equal(notes.size, 0);
    } finally {
      if (before) Object.defineProperty(globalThis, "localStorage", before);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  it("B16: one send for a double click, and one for a double retry", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, log } = makeFileClient([P]);
    await withFiles(made, client, ["a"], "once");
    let outcome: () => Promise<unknown> = async () => ({});
    const { channel, sent } = makeChannel(P, data, () => outcome());
    await Promise.all([
      draft.sendDraft(client as never, channel as never),
      draft.sendDraft(client as never, channel as never),
    ]);
    assert.equal(sent.length, 1);
    assert.equal(step(log, "prepare").length, 1);
    assert.equal(step(log, "upload").length, 1);

    await withFiles(made, client, ["b"], "twice");
    outcome = () =>
      Promise.reject(new ProtectedSendError({ source: "transport" }));
    await assert.rejects(draft.sendDraft(client as never, channel as never));
    const key = sent[1].key;
    outcome = async () => ({});
    draft.retrySend(client as never, channel as never, key);
    draft.retrySend(client as never, channel as never, key);
    for (let i = 0; i < 4; i++) await tick();
    assert.equal(sent.length, 3, "one retry went out");
    assert.equal(sent[2].key, key);
    assert.deepEqual(data.outbox[P], []);
  });

  it("B17: after a reload an entry with files is re-sent under its key, its files named as lost; never dropped, never the text alone", async () => {
    for (const content of ["", "with text"]) {
      const first = makeDraft();
      const { client } = makeFileClient([P]);
      await withFiles(first, client, ["a"], content);
      const failing = makeChannel(P, first.data, () =>
        Promise.reject(new ProtectedSendError({ source: "transport" })),
      );
      await assert.rejects(
        first.draft.sendDraft(client as never, failing.channel as never),
      );
      const key = failing.sent[0].key;
      const disk = JSON.parse(JSON.stringify(first.data));

      const { draft, data } = makeDraft();
      data.outbox = draft.clean(disk).outbox;
      assert.deepEqual(data.outbox[P], [
        {
          idempotencyKey: key,
          content,
          status: "unsent",
          hadFiles: true,
          filesPosted: true,
          maybeSent: true, // the server never answered
        },
      ]);
      const again = makeFileClient([P]);
      const { channel, sent } = makeChannel(P, data);
      draft.retrySend(again.client as never, channel as never, key);
      await tick();
      assert.equal(sent.length, 1, "asked, not dropped");
      assert.equal(sent[0].key, key);
      assert.equal(sent[0].data.content, content);
      assert.equal((sent[0].data.protectedFiles as string[]).length, 1);
      assert.deepEqual(again.log, [], "nothing prepared or uploaded");
      assert.deepEqual(data.outbox[P], []);
    }
  });

  it("B18: a file-only entry with nothing stored stays, failed; an entry with nothing at all is dropped as before", async () => {
    const refused = (reason: string) => () =>
      Promise.reject(new ProtectedSendError({ source: "client", reason }));
    const { draft, data } = makeDraft();
    const { client } = makeFileClient([P]);
    data.outbox[P] = [
      { idempotencyKey: "k1", content: "", status: "unsent", hadFiles: true },
    ];
    const lost = makeChannel(P, data, refused("files_not_uploaded"));
    draft.retrySend(client as never, lost.channel as never, "k1");
    await tick();
    assert.equal(lost.sent.length, 1);
    assert.equal(data.outbox[P].length, 1);
    assert.equal(data.outbox[P][0].status, "failed");
    assert.equal(data.outbox[P][0].protectedNotice, "files_send_failed");
    assert.equal(data.outbox[P][0].filesLost, true);

    // No marker, no text: the bridge is asked first (it may hold bytes)
    data.outbox[P] = [{ idempotencyKey: "k2", content: "", status: "unsent" }];
    const empty = makeChannel(P, data, refused("empty_message"));
    const errors: unknown[] = [];
    draft.retrySend(
      client as never,
      empty.channel as never,
      "k2",
      (e: unknown) => errors.push(e),
    );
    await tick();
    assert.equal(empty.sent.length, 1);
    assert.deepEqual(empty.sent[0].data, { content: "", replies: undefined });
    assert.deepEqual(data.outbox[P], []);
    assert.deepEqual(errors, []);
  });

  it("B19: an unknown outcome keeps one failed entry; a retry names the same files and prepares, checks and uploads nothing", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, log } = makeFileClient([P]);
    const ids = await withFiles(made, client, ["a"], "maybe");
    let failure: unknown = new ProtectedSendError({
      source: "client",
      reason: "maybe_unsent",
    });
    const { channel, sent } = makeChannel(P, data, async () => {
      if (failure) throw failure;
      return {};
    });
    await assert.rejects(draft.sendDraft(client as never, channel as never));
    assert.equal(data.drafts[P].content, "", "not back in the composer");
    assert.deepEqual(data.drafts[P].files, []);
    const [entry] = data.outbox[P];
    assert.equal(entry.filesPosted, true);
    assert.deepEqual(entry.files, ids);
    assert.ok(draft.getFile(ids[0]), "the row can still show the file");

    // Native holds the files with the first try: refused, still "maybe"
    log.length = 0;
    failure = new ProtectedSendError({
      source: "native",
      error: { type: "attachment_unavailable" },
    });
    draft.retrySend(client as never, channel as never, sent[0].key);
    await tick();
    assert.equal(data.outbox[P][0].protectedNotice, "maybe_unsent");
    failure = null;
    draft.retrySend(client as never, channel as never, sent[0].key);
    await tick();
    assert.deepEqual(log, []);
    assert.deepEqual(sent[2].data.protectedFiles, ["local-a-1"]);
    assert.equal(sent[2].key, sent[0].key);
  });

  it("B20: a refused send puts text and files back; an invalid blob is uploaded again, not encrypted again", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, log } = makeFileClient([P]);
    const ids = await withFiles(made, client, ["a"], "");
    let failure: unknown = new ProtectedSendError({
      source: "server",
      status: 400,
      type: "ProtectedBlobInvalid",
      body: { type: "ProtectedBlobInvalid" },
    });
    const { channel, sent } = makeChannel(P, data, async () => {
      if (failure) throw failure;
      return {};
    });
    await assert.rejects(draft.sendDraft(client as never, channel as never));
    assert.deepEqual(data.drafts[P].files, ids, "file-only restored");
    assert.deepEqual(data.outbox[P], []);

    failure = null;
    await draft.sendDraft(client as never, channel as never);
    assert.equal(step(log, "prepare").length, 1);
    assert.equal(step(log, "upload").length, 2);
    assert.deepEqual(sent[1].data.protectedFiles, ["local-a-1"]);
    assert.notEqual(sent[1].key, sent[0].key);
  });

  it("B21: a refusal never mixes with what was started since; the failed entry keeps its files and can be retried", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, log, failing } = makeFileClient([P]);
    const ids = await withFiles(made, client, ["a"], "");
    const { channel, sent } = makeChannel(P, data);
    failing.set("local-a-1", () => {
      data.drafts[P] = { content: "", files: ["newer"] };
      return fileError("network");
    });
    await assert.rejects(draft.sendDraft(client as never, channel as never));
    assert.deepEqual(data.drafts[P].files, ["newer"]);
    const [entry] = data.outbox[P];
    assert.deepEqual(entry.files, ids);
    assert.equal(entry.status, "failed");
    assert.equal(entry.protectedNotice, "network_error");
    assert.equal(entry.filesPosted, undefined);

    failing.clear();
    draft.retrySend(
      client as never,
      channel as never,
      entry.idempotencyKey as string,
    );
    for (let i = 0; i < 4; i++) await tick();
    assert.equal(step(log, "prepare").length, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].key, entry.idempotencyKey);
    assert.deepEqual(data.outbox[P], []);
  });

  it("B22: an entry deleted while its files upload stops them and sends nothing", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, hold } = makeFileClient([P]);
    const ids = await withFiles(made, client, ["a"], "gone");
    hold.uploads = true;
    const { channel, sent } = makeChannel(P, data);
    const done = draft.sendDraft(client as never, channel as never);
    for (let i = 0; i < 3; i++) await tick();
    assert.equal(data.outbox[P].length, 1);
    const key = data.outbox[P][0].idempotencyKey as string;
    draft.cancelSend(channel as never, key);
    await done;
    assert.equal(hold.held[0].signal.aborted, true);
    assert.equal(sent.length, 0);
    assert.deepEqual(data.outbox[P], []);
    assert.equal(data.drafts[P].content, "", "deleted, not restored");
    assert.equal(draft.getFile(ids[0]), undefined);
  });

  it("B23: a file picked for a protected channel never takes the plaintext path, an edited one neither", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const protectedIds = [P];
    const { client, log, prepared } = makeFileClient(protectedIds);
    const [id] = await withFiles(made, client, ["a"], "secret");
    const changed = new File(["edited"], "a2", { type: "text/plain" });
    await draft.replaceFile(P, id, changed);
    data.drafts[P] = { ...data.drafts[P], content: "secret" };
    const [edited] = data.drafts[P].files as string[];
    assert.notEqual(edited, id);

    // The SDK's predicate stops answering for it
    protectedIds.length = 0;
    const { channel, sent } = makeChannel(P, data);
    const before = { xhrs, uploads: uploads() };
    await assert.rejects(
      draft.sendDraft(client as never, channel as never),
      (e: Error & { field?: string }) =>
        e.name === "ProtectedFieldRefusedClient" &&
        e.field === "protectedFiles",
    );
    assert.equal(sent.length, 0);
    assert.equal(prepared(), 0);
    assert.equal(xhrs, before.xhrs);
    assert.equal(uploads(), before.uploads);
    assert.deepEqual(log, []);
    assert.equal(data.drafts[P].content, "secret", "kept");
    assert.deepEqual(data.drafts[P].files, [edited]);
  });

  it("B24: more files than one message takes are refused before the pop, none left behind", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, log } = makeFileClient([P]);
    const ids = await withFiles(made, client, ["a", "b", "c"], "three");
    const { channel, sent } = makeChannel(P, data);
    await assert.rejects(
      draft.sendDraft(client as never, channel as never),
      (e: Error & { reason?: string }) =>
        e.name === "ProtectedAttachmentRefused" && e.reason === "too_many",
    );
    assert.deepEqual(data.drafts[P], { content: "three", files: ids });
    assert.deepEqual(data.outbox[P] ?? [], []);
    assert.deepEqual(log, []);
    assert.equal(sent.length, 0);
  });

  it("B25: files another session prepared, or native no longer takes, are prepared again; no other failure does that", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, log, failing, refuse } = makeFileClient([P]);
    await withFiles(made, client, ["a"], "x");
    const { channel } = makeChannel(P, data);
    const attempt = () =>
      assert.rejects(draft.sendDraft(client as never, channel as never));

    for (const code of ["network", "rate_limited", "aborted", "server"]) {
      failing.set("local-a-1", () => fileError(code));
      await attempt();
      assert.equal(step(log, "prepare").length, 1, code);
    }
    failing.set("local-a-1", () => fileError("wrong_state"));
    await attempt();
    refuse.budget = () => fileError("budget_exceeded");
    await attempt();
    assert.equal(step(log, "prepare").length, 2, "wrong_state");

    const other = makeFileClient([P]);
    other.refuse.budget = refuse.budget;
    await assert.rejects(
      draft.sendDraft(other.client as never, channel as never),
    );
    assert.equal(step(other.log, "prepare").length, 1, "a new session");
  });

  it("B26: addFile takes an admitted file on a protected channel, and nothing else there", async () => {
    const { draft, data } = makeDraft();
    const { client } = makeFileClient([P]);
    draft.bindClient(client as never);
    await draft.addFile(P, new File(["x"], "x.txt"));
    await draft.addFile(P, new File(["x"], "x.txt"), false);
    assert.deepEqual(data.drafts[P]?.files ?? [], []);
    await draft.addFile(P, new File(["x"], "x.txt"), true);
    const [id] = data.drafts[P].files as string[];
    assert.equal(draft.getFile(id).protectedFor, P);
    await draft.addFile(PLAIN, new File(["y"], "y.txt"));
    const [plain] = data.drafts[PLAIN].files as string[];
    assert.equal(draft.getFile(plain).protectedFor, undefined);
  });

  it("B27: upload progress reaches the row's file", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, hold } = makeFileClient([P]);
    const [id] = await withFiles(made, client, ["a"], "");
    hold.uploads = true;
    const { channel } = makeChannel(P, data);
    const done = draft.sendDraft(client as never, channel as never);
    for (let i = 0; i < 3; i++) await tick();
    const entry = draft.getFile(id);
    assert.equal(entry.uploadProgress[0](), 0.5);
    assert.equal(entry.uploadProcessing[0](), false);
    hold.held[0].done();
    await done;
    assert.equal(entry.uploadProgress[0](), 1);
    assert.equal(entry.uploadProcessing[0](), false);
  });

  const clientRefusal = (reason: string, more: object = {}) =>
    new ProtectedSendError({ source: "client", reason, ...more });

  it("B29 (FR-C, sec-M1/NIT): files_not_uploaded uploads the same bytes again within the send: one send for the user, no error, nothing encrypted again", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, log } = makeFileClient([P]);
    await withFiles(made, client, ["a", "b"], "hi");
    const answers: unknown[] = [clientRefusal("files_not_uploaded"), null];
    const { channel, sent } = makeChannel(P, data, async () => {
      const answer = answers.shift();
      if (answer) throw answer;
      return {};
    });
    await draft.sendDraft(client as never, channel as never);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].key, sent[1].key);
    assert.deepEqual(sent[1].data, sent[0].data);
    assert.equal(step(log, "prepare").length, 2);
    assert.equal(step(log, "upload").length, 4);
    assert.deepEqual(data.outbox[P], []);

    // Refused again: reported, and still nothing is encrypted again
    log.length = 0;
    await withFiles(made, client, ["c"], "again");
    const error = clientRefusal("files_not_uploaded");
    answers.push(error, error);
    await assert.rejects(
      draft.sendDraft(client as never, channel as never),
      (thrown: unknown) => thrown === error,
    );
    assert.equal(sent.length, 4, "once, not a loop");
    await draft.sendDraft(client as never, channel as never);
    assert.equal(step(log, "prepare").length, 1);
    assert.equal(step(log, "upload").length, 3);
  });

  it("B30 (FR-C, sec-M1): files_unknown prepares again, on the next try only", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, log } = makeFileClient([P]);
    const ids = await withFiles(made, client, ["a"], "hi");
    let error: unknown = clientRefusal("files_unknown");
    const { channel, sent } = makeChannel(P, data, async () => {
      if (error) throw error;
      return {};
    });
    await assert.rejects(draft.sendDraft(client as never, channel as never));
    assert.equal(sent.length, 1, "a file is never encrypted twice for a send");
    assert.equal(step(log, "prepare").length, 1);
    assert.deepEqual(data.drafts[P].files, ids, "known undelivered: back");
    assert.deepEqual(data.outbox[P], []);

    error = null;
    await draft.sendDraft(client as never, channel as never);
    assert.equal(step(log, "prepare").length, 2);
    assert.deepEqual(sent[1].data.protectedFiles, ["local-a-2"]);
  });

  it("B31 (FR-C, sec-M1): a refused re-upload keeps every prepared file; the bridge's list decides file by file", async () => {
    const full = {
      source: "server",
      status: 409,
      type: "ProtectedStorageFull",
    };
    for (const [files, uploads, prepares] of [
      // no list: unchanged, the next answer says which
      [undefined, [], []],
      [
        {
          uploaded: ["local-a-1"],
          uploadAgain: ["local-b-2"],
          prepareAgain: [],
        },
        ["upload local-b-2"],
        [],
      ],
      // not named at all: uploaded again, not encrypted again
      [
        { uploaded: [], uploadAgain: ["local-b-2"], prepareAgain: [] },
        ["upload local-a-1", "upload local-b-2"],
        [],
      ],
      [
        {
          uploaded: ["local-a-1"],
          uploadAgain: [],
          prepareAgain: ["local-b-2"],
        },
        ["upload local-b-3"],
        ["prepare local-b-3"],
      ],
      // not a list: the failure's type decides (a full store spends nothing)
      [{ uploaded: "local-a-1" }, [], []],
    ] as const) {
      const made = makeDraft();
      const { draft, data } = made;
      const { client, log } = makeFileClient([P]);
      const ids = await withFiles(made, client, ["a", "b"], "hi");
      let failure: unknown = new ProtectedSendError({ ...full, files });
      const { channel, sent } = makeChannel(P, data, async () => {
        if (failure) throw failure;
        return {};
      });
      await assert.rejects(draft.sendDraft(client as never, channel as never));
      assert.deepEqual(data.drafts[P].files, ids);
      log.length = 0;
      failure = null;
      await draft.sendDraft(client as never, channel as never);
      assert.deepEqual(step(log, "prepare"), prepares);
      assert.deepEqual(step(log, "upload"), uploads);
      assert.equal(sent.length, 2);
    }

    // The list wins over the type: ProtectedBlobInvalid alone is "all again"
    const made = makeDraft();
    const { client, log } = makeFileClient([P]);
    await withFiles(made, client, ["a", "b"], "hi");
    let failure: unknown = new ProtectedSendError({
      source: "server",
      status: 400,
      type: "ProtectedBlobInvalid",
      files: {
        uploaded: ["local-a-1"],
        uploadAgain: ["local-b-2"],
        prepareAgain: [],
      },
    });
    const { channel } = makeChannel(P, made.data, async () => {
      if (failure) throw failure;
      return {};
    });
    await assert.rejects(
      made.draft.sendDraft(client as never, channel as never),
    );
    log.length = 0;
    failure = null;
    await made.draft.sendDraft(client as never, channel as never);
    assert.deepEqual(step(log, "upload"), ["upload local-b-2"]);
  });

  it("B32 (FR-C, sec-L4): an entry deleted while its send waits or retries stops the bridge and never comes back, whatever the answer", async () => {
    const answers = [
      null,
      clientRefusal("send_stopped"),
      clientRefusal("maybe_unsent"),
      clientRefusal("files_not_uploaded"),
      new ProtectedSendError({ source: "transport" }),
      new ProtectedSendError({
        source: "server",
        status: 403,
        type: "NotSeated",
        body: null,
      }),
    ];
    for (const names of [["a"], []]) {
      for (const answer of answers) {
        const made = makeDraft();
        const { draft, data } = made;
        const { client, log } = makeFileClient([P]);
        const cancelled: unknown[] = [];
        Object.assign(client.e2ee, {
          cancelProtectedSend: (...args: unknown[]) => cancelled.push(args),
        });
        const ids = names.length
          ? await withFiles(made, client, names, "secret")
          : [];
        data.drafts[P] = { ...data.drafts[P], content: "secret" };
        let answerNow = () => {};
        const { channel, sent } = makeChannel(
          P,
          data,
          () =>
            new Promise((resolve, reject) => {
              answerNow = () => (answer ? reject(answer) : resolve({}));
            }),
        );
        const done = draft.sendDraft(client as never, channel as never);
        for (let i = 0; i < 5; i++) await tick();
        assert.equal(sent.length, 1);
        draft.cancelSend(channel as never, sent[0].key);
        assert.deepEqual(cancelled, [[P, sent[0].key]]);
        answerNow();
        await done;
        assert.equal(sent.length, 1, "never sent again");
        assert.equal(step(log, "prepare").length, names.length);
        assert.equal(step(log, "upload").length, names.length);
        assert.deepEqual(data.outbox[P], []);
        assert.equal(data.drafts[P].content, "", "deleted, not restored");
        assert.deepEqual(data.drafts[P].files ?? [], []);
        for (const id of ids) assert.equal(draft.getFile(id), undefined);

        // Nothing runs under the key any more: only a running send is stopped
        draft.cancelSend(channel as never, sent[0].key);
        assert.equal(cancelled.length, 1);
      }
    }
  });

  it("B33 (FR-C, sec-L6): a protected entry that has files never goes out in plaintext, its text alone neither", async () => {
    for (const marks of [
      { hadFiles: true },
      { filesPosted: true },
      { hadFiles: true, filesPosted: true },
    ]) {
      for (const content of ["secret", ""]) {
        const { draft, data } = makeDraft();
        const { client, prepared } = makeClient([]); // reads as plain now
        data.outbox[P] = [
          { idempotencyKey: "k", content, status: "unsent", ...marks },
        ];
        const { channel, sent } = makeChannel(P, data);
        const before = { xhrs, uploads: uploads() };
        const errors: { name?: string; field?: string }[] = [];
        draft.retrySend(
          client as never,
          channel as never,
          "k",
          (e: { name?: string }) => errors.push(e),
        );
        await tick();
        assert.equal(sent.length, 0);
        assert.equal(prepared(), 0);
        assert.equal(xhrs, before.xhrs);
        assert.equal(uploads(), before.uploads);
        assert.equal(errors[0].name, "ProtectedFieldRefusedClient");
        assert.equal(errors[0].field, "protectedFiles");
        const [entry] = data.outbox[P];
        assert.equal(entry.content, content, "kept");
        assert.equal(entry.status, "failed");
        assert.equal(entry.hadFiles ?? entry.filesPosted, true);
        assert.equal(
          entry.protectedNotice,
          "filesPosted" in marks ? "maybe_unsent" : "send_refused",
        );
        assert.equal(entry.error, undefined);
      }
    }
  });

  it("B34 (FR-C, FE-L8): files nothing can send any more mark the entry; a later answer, a reload and any other refusal don't", async () => {
    const entryOf = async (
      marks: object,
      error: unknown,
      held: string[] = [],
    ) => {
      const made = makeDraft();
      const { client } = makeFileClient([P]);
      const files = held.length
        ? await withFiles(made, client, held, "")
        : undefined;
      made.data.outbox[P] = [
        {
          idempotencyKey: "k",
          content: "",
          status: "unsent",
          hadFiles: true,
          ...(files && { files }),
          ...marks,
        },
      ];
      const { channel } = makeChannel(P, made.data, () =>
        Promise.reject(error),
      );
      made.draft.retrySend(client as never, channel as never, "k");
      for (let i = 0; i < 6; i++) await tick();
      return { ...made, entry: made.data.outbox[P][0] };
    };
    for (const reason of ["files_not_uploaded", "files_unknown"]) {
      const lost = await entryOf({}, clientRefusal(reason));
      assert.equal(lost.entry.filesLost, true, reason);
      assert.equal(lost.entry.filesPosted, undefined);
      // not kept across a reload
      const disk = JSON.parse(JSON.stringify(lost.data));
      assert.equal(lost.draft.clean(disk).outbox[P][0].filesLost, undefined);
      // it may have been sent: that line stays
      const posted = await entryOf(
        { filesPosted: true },
        clientRefusal(reason),
      );
      assert.equal(posted.entry.filesLost, true);
      assert.equal(posted.entry.protectedNotice, "maybe_unsent");
      // files still held: not lost
      const held = await entryOf({}, clientRefusal(reason), ["a"]);
      assert.equal(held.entry.filesLost, undefined, reason);
    }
    for (const error of [
      new ProtectedSendError({ source: "transport" }),
      clientRefusal("maybe_unsent"),
      clientRefusal("no_group"),
      new ProtectedSendError({
        source: "native",
        error: { type: "attachment_unavailable" },
      }),
    ]) {
      assert.equal((await entryOf({}, error)).entry.filesLost, undefined);
    }
  });

  it("B35 (FR-C, FE-L6/M2): uploading is known while the files are encrypted and uploaded; a retry's files are named only while it would upload them", async () => {
    const made = makeDraft();
    const { draft, data } = made;
    const { client, hold } = makeFileClient([P]);
    const ids = await withFiles(made, client, ["a"], "x");
    hold.uploads = true;
    let answerNow = () => {};
    const { channel, sent } = makeChannel(
      P,
      data,
      () =>
        new Promise((_resolve, reject) => {
          answerNow = () =>
            reject(new ProtectedSendError({ source: "transport" }));
        }),
    );
    const done = draft.sendDraft(client as never, channel as never);
    const key = data.outbox[P][0].idempotencyKey as string;
    assert.equal(draft.isUploading(key), true, "from the start");
    for (let i = 0; i < 3; i++) await tick();
    assert.equal(draft.isUploading(key), true);
    assert.equal(draft.isUploading("other"), false);
    hold.held[0].done();
    for (let i = 0; i < 3; i++) await tick();
    assert.equal(sent.length, 1);
    assert.equal(draft.isUploading(key), false, "not while it is posted");
    assert.deepEqual(draft.filesToUpload(P, key), ids);
    answerNow();
    await assert.rejects(done);
    assert.equal(data.outbox[P][0].filesPosted, true);
    assert.deepEqual(draft.filesToUpload(P, key), [], "only asked after");
    assert.deepEqual(draft.filesToUpload(P, "none"), []);
    data.outbox[P] = [
      { idempotencyKey: "p", content: "", status: "failed", files: ids },
      { idempotencyKey: "l", content: "", status: "unsent", hadFiles: true },
    ];
    assert.deepEqual(draft.filesToUpload(P, "p"), [], "not a protected entry");
    assert.deepEqual(draft.filesToUpload(P, "l"), [], "nothing held");

    // Also after a failed upload and a stopped one
    await withFiles(made, client, ["b"], "y");
    const second = draft.sendDraft(client as never, channel as never);
    const key2 = data.outbox[P].at(-1)!.idempotencyKey as string;
    for (let i = 0; i < 3; i++) await tick();
    draft.cancelSend(channel as never, key2);
    await second;
    assert.equal(draft.isUploading(key2), false);
  });

  it("B36 (FR-C, FE-L9): a file counts from the moment it is added, once, until it is in the draft", async () => {
    const { draft, data } = makeDraft();
    const { client } = makeFileClient([P]);
    draft.bindClient(client as never);
    const a = new File(["a"], "a");
    const b = new File(["b"], "b");
    const total = () =>
      draft.attachingFiles(P).length +
      ((data.drafts[P]?.files as string[] | undefined)?.length ?? 0);
    const added = [
      draft.addFile(P, a, true),
      draft.addFile(P, b, true),
      draft.addFile(P, a, true),
    ];
    assert.deepEqual(draft.attachingFiles(P), [a, b, a]);
    assert.deepEqual(draft.attachingFiles(PLAIN), []);
    for (const one of added) {
      await one;
      assert.equal(total(), 3);
    }
    assert.deepEqual(draft.attachingFiles(P), []);

    // refused at once, or after the read: not counted
    await draft.addFile(P, a);
    assert.deepEqual(draft.attachingFiles(P), []);
    const turned = draft.addFile(PLAIN, a);
    assert.equal(draft.attachingFiles(PLAIN).length, 1);
    setProtectedChannelResolver(() => true);
    await turned;
    assert.deepEqual(draft.attachingFiles(PLAIN), []);
  });
});

/** Chunked uploads attempted so far (the stand-in counts them) */
function uploads(): number {
  return (
    (globalThis as unknown as { __protectedDraftUploads?: number })
      .__protectedDraftUploads ?? 0
  );
}
