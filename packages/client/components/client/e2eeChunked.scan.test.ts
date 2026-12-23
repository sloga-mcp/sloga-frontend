// Source-scan spec for the chunked-file wiring in e2ee.ts (Phase 4 renderer
// R1). Run from packages/client:
//   node --conditions=browser --test components/client/e2eeChunked.scan.test.ts
// e2ee.ts does not load under Node (Solid, the native bridge, stoat.js), so
// the wiring is pinned by reading the source; the queue's behaviour is
// `e2eeChunkedQueue.test.ts`. Comments are stripped first, so a
// commented-out line never satisfies a rule. `E2EE_CHUNKED_E2EE_TS` and
// `E2EE_CHUNKED_QUEUE_SRC` point it at other copies (the known-bad controls).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const here = new URL(".", import.meta.url);
const e2eePath = process.env.E2EE_CHUNKED_E2EE_TS ?? new URL("e2ee.ts", here);
const queuePath =
  process.env.E2EE_CHUNKED_QUEUE_SRC ?? new URL("chunkedQueue.ts", here);

/** The source with comments blanked; strings and templates kept. */
function stripComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const code = stripComments(readFileSync(e2eePath, "utf8"));
const queue = stripComments(readFileSync(queuePath, "utf8"));

const bridgeStart = code.indexOf("\nexport class E2EEBridge ");
assert.notEqual(bridgeStart, -1, "class E2EEBridge not found");

/** A bridge member's whole text: its line at two spaces to its `  }`. */
function member(name: string): string {
  const re = new RegExp(
    String.raw`\n  (?:async )?${name.replace(/[#$]/g, "\\$&")}\s*\(`,
    "g",
  );
  re.lastIndex = bridgeStart;
  const m = re.exec(code);
  assert.ok(m, `${name} is not defined`);
  const start = m.index + 1;
  const end = code.indexOf("\n  }\n", start);
  assert.notEqual(end, -1, `${name} has no end`);
  return code.slice(start, end + 4);
}

/** Every async method of that name, in any class. */
function members(name: string): string[] {
  const out: string[] = [];
  const re = new RegExp(String.raw`\n  async ${name}\s*\(`, "g");
  for (const m of code.matchAll(re)) {
    const start = (m.index ?? 0) + 1;
    out.push(code.slice(start, code.indexOf("\n  }\n", start) + 4));
  }
  return out;
}

const before = (text: string, a: string, b: string, what: string) => {
  const i = text.indexOf(a);
  const j = text.indexOf(b);
  assert.notEqual(i, -1, `${what}: no ${a}`);
  assert.notEqual(j, -1, `${what}: no ${b}`);
  assert.ok(i < j, `${what}: ${a} must come before ${b}`);
};

const count = (text: string, needle: string) => text.split(needle).length - 1;

// ---- I1, I2: a chunked file never takes the one-shot path --------------------

test("I1/I2: #trackAttachments sends a chunked file to the queue, by size alone", () => {
  const body = member("#trackAttachments");
  const branch =
    /if \(isChunkedSize\(meta\.size\)\) \{\s*this\.#chunkedOffer\(row, meta\);\s*continue;\s*\}/;
  assert.match(body, branch);
  before(
    body,
    "isChunkedSize(meta.size)",
    "#fetchAttachment(",
    "#trackAttachments",
  );
  // The size alone: no state or blob id in the condition
  assert.doesNotMatch(body, /isChunkedSize\([^)]*\)\s*&&/);
});

test("I1: #fetchAttachment refuses a chunked file before any fetch", () => {
  const body = member("#fetchAttachment");
  const first =
    /^\s*async #fetchAttachment\([^)]*\): Promise<void> \{\s*if \(isChunkedSize\(meta\.size\)\) return;/;
  assert.match(body, first);
  before(body, "isChunkedSize(meta.size)", "fetchAndStore", "#fetchAttachment");
  before(body, "isChunkedSize(meta.size)", "await fetch(", "#fetchAttachment");
});

test("I1: attachmentUrl and protectedAttachmentUrl serve no chunked file", () => {
  const url = member("attachmentUrl");
  assert.match(
    url,
    /if \(meta && isChunkedSize\(meta\.size\)\) return "about:blank";/,
  );
  before(
    url,
    "isChunkedSize",
    "this.#transport.attachmentUrl(",
    "attachmentUrl",
  );
  const pUrl = member("protectedAttachmentUrl");
  assert.match(
    pUrl,
    /if \(\s*isChunkedSize\(protectedFileStates\.get\(channelId, messageId, idx\)\?\.size\)\s*\) \{\s*return undefined;/,
  );
  before(pUrl, "isChunkedSize", "protectedFileUrl(", "protectedAttachmentUrl");
});

test("I1: #protectedFetch refuses a chunked channel file before any transfer", () => {
  const body = member("#protectedFetch");
  assert.match(
    body,
    /^\s*async #protectedFetch\([^)]*\): Promise<FileMeta> \{\s*if \(\s*isChunkedSize\(protectedFileStates\.get\(channelId, messageId, idx\)\?\.size\)\s*\) \{\s*throw new ProtectedAttachmentError\(\{ code: "not_available" \}\);/,
  );
  before(body, "isChunkedSize", "native.call(", "#protectedFetch");
  before(body, "isChunkedSize", "fetch(`", "#protectedFetch");
});

test("the channel export saves a chunked file streamed, by coordinates", () => {
  const body = member("exportProtectedAttachment");
  assert.match(
    body,
    /if \(isChunkedSize\(size\)\) \{\s*const answer = await this\.chunkedSave\(\{\s*kind: "channel",\s*channelId,\s*messageId,\s*idx,\s*\}\);\s*return answer === "saved";\s*\}/,
  );
  before(
    body,
    "isChunkedSize(size)",
    '"e2ee_text_attachment_export"',
    "export",
  );
  before(body, "isChunkedSize(size)", "nativeBlobTransfer", "export");
});

test("I2: the receive code never reads the overridable upload threshold", () => {
  assert.equal(count(code, "CHUNKED_UPLOAD_THRESHOLD"), 0);
  assert.equal(count(queue, "CHUNKED_UPLOAD_THRESHOLD"), 0);
  // P4 send (R-B) adds the send-side names to the same pure import: the
  // fallback and legacy one-shot sizes and the clamp parser. Still no
  // upload threshold (counted 0 above).
  assert.match(
    code,
    /import \{\s*E2EE_CONFIRM_MAX_DESKTOP,\s*E2EE_CONFIRM_MAX_MOBILE,\s*E2EE_SEND_FALLBACK_MAX,\s*isChunkedSize,\s*LEGACY_ONE_SHOT,\s*parseSendClamp,\s*\} from "\.\.\/common\/lib\/e2eeSizes\.ts";/,
  );
  // The pure module only: env.ts reads `import.meta.env` at load, which a
  // bundle of e2ee.ts outside Vite does not fill
  assert.doesNotMatch(code, /from "\.\.\/common\/lib\/env(\.ts)?"/);
  assert.doesNotMatch(queue, /from "[^"]*\/env(\.ts)?"/);
});

// ---- I11: cancel on delete, expiry, wipe; never on a scroll -------------------

test("I11: #dropRow stops the row's jobs, reading local ids before the delete", () => {
  const body = member("#dropRow");
  assert.match(
    body,
    /this\.#chunked\.forget\(\s*\(this\.attachmentMeta\.get\(id\) \?\? \[\]\)\.map\(\(meta\) => meta\.local_id\),\s*\[id\],\s*\);/,
  );
  before(
    body,
    "this.#chunked.forget(",
    "this.attachmentMeta.delete(id)",
    "#dropRow",
  );
});

test("I11: deleted channel messages, a wipe and a dispose stop the jobs", () => {
  assert.match(
    member("#protectedForget"),
    /this\.#chunked\.forget\(\[\], ids\);/,
  );
  // A wipe also ends the account's daily budget; nothing else does
  assert.match(member("#forgetEphemeral"), /this\.#chunked\.wipe\(userId\);/);
  assert.equal(count(code, "this.#chunked.wipe("), 1);
  assert.equal(count(code, "this.#chunked.clear("), 0);
  assert.match(member("#stopEphemeral"), /this\.#chunked\.stop\(\);/);
});

test("a reset of the channel file plane, or a foreign store, stops channel jobs", () => {
  assert.match(
    member("#protectedFilesReset"),
    /this\.#ptFiles\.clear\(\);\s*this\.#chunked\.forgetKind\("channel"\);\s*\}/,
  );
  assert.match(
    member("#raiseStoreOwnedByAnotherAccount"),
    /this\.#protectedDispose\(\);\s*this\.#chunked\.forgetKind\("channel"\);/,
  );
  assert.equal(count(code, 'this.#chunked.forgetKind("channel")'), 2);
  assert.equal(count(code, ".forgetKind("), 2);
});

test("channel downloads and saves need the file plane, like the one-shot calls", () => {
  for (const name of ["#chunkedFetchChannel", "#chunkedSaveChannel"]) {
    assert.match(
      member(name),
      new RegExp(
        String.raw`^\s*async ${name}\([^)]*\): Promise<unknown> \{\s*await this\.#protectedRequireFiles\(\);`,
      ),
      name,
    );
  }
});

test("a channel file's base view is read through the tracked file state", () => {
  const body = member("#chunkedRow");
  assert.match(
    body,
    /const file = trackedFileState\(\s*protectedFileStates,\s*target\.channelId,\s*target\.messageId,\s*target\.idx,\s*\);/,
  );
  assert.doesNotMatch(body, /protectedFileStates\.get\(/);
  assert.match(
    code,
    /import \{ trackedFileState \} from "\.\/chunkedTracked\.ts";/,
  );
});

test("the queue keeps card state by target, and the budget by account", () => {
  const deps = code.slice(
    code.indexOf("readonly #chunked = new ChunkedQueue({"),
    code.indexOf(
      "\n  });\n",
      code.indexOf("readonly #chunked = new ChunkedQueue({"),
    ),
  );
  assert.match(deps, /targetViews: new ReactiveMap<string, ChunkedView>\(\),/);
  assert.match(deps, /asked: new ReactiveMap<string, true>\(\),/);
  assert.match(deps, /account: \(\) => this\.#client\.user\?\.id \?\? null,/);
  assert.match(
    member("chunkedAsked"),
    /chunkedAsked\(target: ChunkedTarget\): boolean \{\s*return this\.#chunked\.asked\(target\);\s*\}/,
  );
});

test("the progress unsubscribe on Capacitor swallows a failed remove", () => {
  const capacitor = members("subscribeAttachmentProgress").filter((b) =>
    b.includes("this.#plugin.addListener("),
  );
  assert.equal(capacitor.length, 1);
  assert.match(capacitor[0], /void handle\.remove\(\)\.catch\(\(\) => \{\}\);/);
});

test("a scroll-off is not a cancel: only a press cancels, and nothing takes a signal", () => {
  assert.equal(count(code, "this.#chunked.cancel("), 1);
  assert.match(
    member("chunkedCancel"),
    /chunkedCancel\(target: ChunkedTarget\): void \{\s*this\.#chunked\.cancel\(target\);\s*\}/,
  );
  for (const name of [
    "chunkedView",
    "chunkedDownload",
    "chunkedCancel",
    "chunkedSave",
  ]) {
    assert.doesNotMatch(member(name), /AbortSignal|signal/, name);
  }
});

// ---- The API pinned in the contract ------------------------------------------

test("the four bridge methods have the pinned signatures", () => {
  assert.match(
    code,
    /\n {2}chunkedView\(target: ChunkedTarget\): ChunkedView \{/,
  );
  assert.match(
    code,
    /\n {2}chunkedDownload\(target: ChunkedTarget, opts: \{ confirmed: boolean \}\): void \{/,
  );
  assert.match(code, /\n {2}chunkedCancel\(target: ChunkedTarget\): void \{/);
  assert.match(code, /\n {2}chunkedAsked\(target: ChunkedTarget\): boolean \{/);
  assert.match(
    code,
    /\n {2}chunkedSave\(target: ChunkedTarget\): Promise<"saved" \| "dismissed"> \{/,
  );
  assert.match(code, /export type \{ ChunkedTarget, ChunkedView \};/);
});

// ---- D4, confirmed, ack flush, availability -----------------------------------

test("allowDirect is a literal true in the DM upload and the two downloads, and nowhere else", () => {
  // The whole value up to its comma: a variable, a condition, a shorthand or
  // a quoted key is not `true`
  const all = [...code.matchAll(/allowDirect(: ([^,\n]+),\n)?/g)];
  assert.equal(all.length, 3, "the upload and the two downloads name it");
  for (const m of all) assert.equal(m[2], "true", m[0]);
  for (const name of [
    "#largeUploadNow",
    "#chunkedFetchDm",
    "#chunkedFetchChannel",
  ]) {
    assert.equal(count(member(name), "allowDirect: true,\n"), 1, name);
  }
  assert.match(
    member("#largeUploadNow"),
    /"e2ee_attachment_upload",\s*\{[^}]*allowDirect: true,\s*\}/,
    "the upload's own argument",
  );
  // Nothing after it in a download's arguments can replace it
  for (const name of ["#chunkedFetchDm", "#chunkedFetchChannel"]) {
    assert.match(
      member(name),
      /allowDirect: true,\n\s*confirmed,\n\s*\};/,
      name,
    );
  }
});

test("no other client source names allowDirect", () => {
  const client = new URL("../../", here);
  const named: string[] = [];
  let read = 0;
  for (const root of ["components", "src"]) {
    const files = readdirSync(new URL(root, client), { recursive: true });
    for (const file of files.map((f) => String(f).replaceAll("\\", "/"))) {
      if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
      if (file.startsWith("i18n/catalogs/")) continue;
      read++;
      const text = readFileSync(new URL(`${root}/${file}`, client), "utf8");
      if (text.includes("allowDirect")) named.push(`${root}/${file}`);
    }
  }
  assert.ok(read > 500, `only ${read} files read`);
  assert.deepEqual(named, ["components/client/e2ee.ts"]);
});

test("P4 send: every file is routed by its size before any byte is read", () => {
  const body = member("prepareDraftAttachments");
  const route = body.indexOf(
    'items.map(({ file }) => routeFor(file.size, "dm"))',
  );
  assert.notEqual(route, -1, "routed by size");
  const firstRead = body.search(/\.arrayBuffer\(\)/);
  assert.ok(route < firstRead, "the route comes before every read");
  // The whole read only below the large branch, which always continues
  assert.equal(count(body, ".arrayBuffer()"), 1, "one whole read");
  assert.match(
    body,
    /if \(routes\[index\] !== "whole"\) \{[^]*?\n {8}continue;\n {6}\}\n\n {6}const plaintext = new Uint8Array\(await file\.arrayBuffer\(\)\);/,
  );
  // A large file is read a slice at a time, never whole
  const stream = member("#largeStream");
  assert.doesNotMatch(stream, /file\.arrayBuffer\(\)/);
  assert.match(stream, /await file\.slice\(offset, end\)\.arrayBuffer\(\)/);
  // The webview sends ids only: no recipients or address to the upload
  assert.doesNotMatch(member("#largeUploadNow"), /recipients|url\s*:/i);
  // A protected channel stays at the whole-file ceiling on this page
  assert.match(
    member("#protectedRequireAttach"),
    /channelStreams: false,\s*encryptedLimit: encryptedLimit\(\),/,
  );
  assert.match(member("channelStreamsAvailable"), /\{\s*return false;\s*\}/);
});

test("confirmed: only the queue's press record decides; e2ee.ts never says true", () => {
  assert.doesNotMatch(code, /confirmed\s*:\s*true/);
  assert.match(
    member("chunkedDownload"),
    /this\.#chunked\.download\(target, opts\);/,
  );
  // The automatic offer carries no confirmed at all
  assert.doesNotMatch(member("#chunkedOffer"), /confirmed/);
});

test("the automatic offer: received pending direct-message rows only", () => {
  const body = member("#chunkedOffer");
  assert.match(
    body,
    /if \(row\.direction !== "in" \|\| meta\.state !== "pending"\) return;/,
  );
  assert.match(
    body,
    /target: \{ kind: "dm", messageId: row\.id, idx: meta\.idx \}/,
  );
});

test("the ack flush: once after an accepted claim, main window with a shell", () => {
  assert.match(
    member("#onClaimResult"),
    /this\.#settleClaim\(accepted\);\s*if \(accepted\) this\.#chunkedAckFlushOnce\(\);/,
  );
  assert.equal(count(code, "this.#chunked.ackFlushOnce("), 1);
  assert.match(
    member("#chunkedAckFlushOnce"),
    /if \(!IS_MAIN_WINDOW \|\| !nativeE2EEAvailable\(\)\) return;\s*this\.#chunked\.ackFlushOnce\(\);/,
  );
});

test("availability: the web (every window), other windows, and iOS channel files", () => {
  const body = member("#chunkedUnavailable");
  // The web build first: a web popout is no_shell too, never main_window_only
  assert.match(
    body,
    /if \(!nativeE2EEAvailable\(\)\) return "no_shell";\s*if \(!IS_MAIN_WINDOW\) return "main_window_only";/,
  );
  // In the app, on a device that cannot: not "use the app"
  assert.match(
    body,
    /if \(target\.kind === "channel" && Capacitor\.getPlatform\(\) === "ios"\) \{\s*return "not_on_device";/,
  );
});

test("a channel download re-checks the channel's fetch permission", () => {
  assert.match(
    code,
    /fetchAllowed: \(target\) =>\s*target\.kind !== "channel" \|\| this\.protectedFetchAllowed\(target\.channelId\),/,
  );
});

// ---- Transport per shell ------------------------------------------------------

const COMMANDS: [string, string][] = [
  ["e2ee_attachment_fetch_chunked", "attachmentFetchChunked"],
  ["e2ee_text_attachment_fetch_chunked", "textAttachmentFetchChunked"],
  ["e2ee_text_attachment_local_id", "textAttachmentLocalId"],
  ["e2ee_attachment_fetch_cancel", "attachmentFetchCancel"],
  ["e2ee_attachment_ack_flush", "attachmentAckFlush"],
  ["e2ee_attachment_save_chunked", "attachmentSaveChunked"],
  ["e2ee_text_attachment_save_chunked", "textAttachmentSaveChunked"],
  ["e2ee_network_metered", "networkMetered"],
];

test("each chunked command: one literal #invoke, or Android's dedicated method", () => {
  for (const [command, method] of COMMANDS) {
    const sends = code.match(
      new RegExp(String.raw`this\.#invoke<unknown>\(\s*"${command}"`, "g"),
    );
    assert.equal(sends?.length, 1, `${command} is sent once, by literal`);
    const call = new RegExp(
      String.raw`this\.#chunkedAndroid\(\)\s*\?\s*this\.#transport\.${method}!\(`,
    );
    assert.match(code, call, `${method} only behind #chunkedAndroid()`);
    assert.equal(count(code, `this.#plugin.${method}(`), 1, method);
  }
  assert.match(
    member("#chunkedAndroid"),
    /this\.#transport\.nativeBlobTransfer &&\s*Capacitor\.getPlatform\(\) === "android"/,
  );
});

test("each Android wrapper refuses off Android before the plugin is named", () => {
  for (const [, method] of COMMANDS) {
    const bodies = members(method).filter((b) => b.includes("this.#plugin."));
    assert.equal(bodies.length, 1, method);
    assert.match(
      bodies[0],
      new RegExp(
        String.raw`^\s*async ${method}\(\s*request: Record<string, unknown>,?\s*\): Promise<unknown> \{\s*if \(Capacitor\.getPlatform\(\) !== "android"\) throw \{ type: "unavailable" \};\s*try \{\s*const \{ json \} = await this\.#plugin\.${method}\(request\);\s*return JSON\.parse\(json\) as unknown;\s*\} catch \(error\) \{\s*this\.#rethrow\(error\);\s*\}\s*\}`,
      ),
      method,
    );
  }
});

test("progress: every transport listens to e2ee-attachment-progress", () => {
  const subs = members("subscribeAttachmentProgress");
  assert.equal(subs.length, 3, "Tauri, Electron, Capacitor");
  for (const body of subs) {
    assert.match(body, /\(\s*ATTACHMENT_PROGRESS_EVENT,/);
  }
  // Outside the transport classes: no string there may name `e2ee-att` (G5)
  assert.match(
    code,
    /\nconst ATTACHMENT_PROGRESS_EVENT = "e2ee-attachment-progress";\n/,
  );
});

test("the token and the base go to native only, and nothing is logged", () => {
  const auth = member("#chunkedAuth");
  assert.match(auth, /header !== "X-Session-Token"/);
  const chunkedMembers = [
    ...code.matchAll(/\n {2}(?:async )?(#?chunked\w*)\s*\(/g),
  ].map((m) => m[1]);
  assert.ok(chunkedMembers.length >= 15, String(chunkedMembers.length));
  for (const name of chunkedMembers) {
    const body = member(name);
    assert.doesNotMatch(body, /console\.|fetch\(|captureException/, name);
  }
  assert.doesNotMatch(queue, /console\.|fetch\(|captureException|\blog\(/);
});
