/**
 * Android chunked attachment download gate (Phase 4 slice 4).
 *
 * The native core downloads a file over the chunked floor itself and sends the
 * session token only to the autumn base the shell pinned. On Android the pin is
 * set in E2eeNative.engine(), with BuildConfig.AUTUMN_BASE, when the process
 * engine is built. This gate checks, in the source, what the webview must never
 * be able to change:
 *
 *  1. `pinAutumnBases` is called once, inside E2eeNative.engine()'s
 *     synchronized creation, on the engine just constructed: after the
 *     constructor and before the engine is stored or returned, so no caller
 *     ever gets an unpinned engine. E2eeNative is the only construction site
 *     of E2eeEngine, and no other app source names the pin (the generated
 *     uniffi binding excepted). Only the core's E2eeException is caught.
 *  2. The pin is never page-reachable: the plugin never names it, no
 *     `@PluginMethod` is named for it, `call()` has no arm that names the
 *     autumn base, and no app source declares a `@JavascriptInterface` or
 *     calls `addJavascriptInterface(`.
 *  3. Its value is `BuildConfig.AUTUMN_BASE` (an empty value pins an empty
 *     list), read once, there; build.gradle defines AUTUMN_BASE once, inside
 *     defaultConfig (so no flavor overrides it), as EXPECTED_AUTUMN_BASE.
 *  4. `allowDirect` is true only for a JSON `true`: the reader is
 *     `data.opt("allowDirect") == true`, the only place the key is named, and
 *     each chunked download reads it once through that reader. `confirmed`
 *     (renderer R1, the tap above the core's confirm maximum) has the same
 *     rule through `confirmedArg`.
 *  5. The progress sink returns at once and never reaches the engine: the
 *     relay class does nothing but hand the event to emitAttachmentProgress,
 *     which only builds the payload and posts it (to the last plugin loaded,
 *     `progressPlugin`, set only by load() and cleared only by
 *     handleOnDestroy). A sink that called the engine, wipe or restore would
 *     deadlock: the download or save that called the sink holds the core's
 *     transfer slot, and wipe and restore wait for it. A relay is built only
 *     by the two downloads and the two saves.
 *  6. The methods are `@PluginMethod`s off main: the two downloads and the
 *     ack flush on their own pool, the cancel, the channel local id and the
 *     two saves' lookups on the plugin executor, and every channel method
 *     refused on the legacy bridge.
 *  8. Streamed saves (renderer R1, plan F6): the page gives ids only
 *     (`messageId`, `idx`, `channelId`), never a descriptor, URI, path or
 *     type. Each save asks the core for the name and the local id before
 *     the picker; the picker is ACTION_CREATE_DOCUMENT with the core's name
 *     and the generic type. On the picker's answer, on the save pool: the
 *     URI is recorded (synchronously, a failed write refuses) before the
 *     document is opened truncated and its descriptor detached; the
 *     descriptor goes only to the core's `*SaveToFd`; any failure deletes
 *     the document (DocumentsContract.deleteDocument) before the record is
 *     dropped and the error is rethrown as it is. load() sweeps the record
 *     once per process, off main, skipping the saves in flight.
 *     One save at a time (Capacitor gives every activity result to the
 *     plugin's last started call): runSave takes `saveInFlight` with
 *     compareAndSet before the lookups and rejects `busy` when it is held;
 *     only endSave gives it back, and every way a save settles calls it
 *     before it answers; the lookups and the picker's start never do. A
 *     picker answer with no call, or with the call Capacitor rebuilds after
 *     process death (CALLBACK_ID_DANGLING), writes nothing: the document is
 *     discarded off main and the save ends unanswered. Dropping a finished
 *     save's record retries a failed write once.
 *  9. `networkMetered` answers the platform's reading, and unknown (no
 *     service, a failed query) is metered.
 *  7. Every AndroidManifest.xml and network security config under
 *     android/app/src, and the one-shot download's `openAutumn`, are
 *     byte-identical to BASELINE_COMMIT (origin/main when this slice began).
 *     Read with `git show <commit>:<path>` when that commit is in the
 *     checkout; a shallow checkout (CI) does not have it, and then the
 *     SHA-256 values pinned in BASELINE_SHA256 are used. When git can read the
 *     commit, the pinned values must equal it too (the test checks the same).
 *     The one-shot `attachmentFetch`, its ceiling MAX_ATTACHMENT_CIPHERTEXT
 *     and `readBounded` were changed on purpose by the Phase 4 send side
 *     (the DM one-shot raise to 90 MB, plan S8 / M4: ceiling 21 MiB ->
 *     90_001_388, the declared length allocated once, at most 2 fetches
 *     at once on their own pool; a body that may be above 20 MiB, or that
 *     declares no length, read on its own single thread, never two at
 *     once: readOneShotBody, isLargeOneShotBody, storeOneShotBody): they
 *     are pinned to their new text in REPINNED_SHA256 instead, in both
 *     modes.
 * 10. Large sends (Phase 4 send side): one `@PluginMethod` per desktop
 *     command (LARGE_SEND_METHODS), each leaving the plugin thread on its
 *     runner before it reads anything: the stream steps on `largeSends` and
 *     the uploads on `engineUploads` (one thread each, short bounded queues,
 *     a full queue refused `transfer_busy`), the discard, limits and flush on
 *     `uploadUpkeep`, the rest on the plugin executor; channel ones refused
 *     on the legacy bridge; no `call()` arm for any of them. A push's base64
 *     is measured (<= 1_398_104 characters) before it is decoded, through
 *     `pushBodyArg` only; the DM whole-buffer prepare is held for the bounded
 *     prepare pool and measured before it is decoded; an upload passes the
 *     literal `allowDirect = false` and never reads the page's value.
 *
 *   node check-android-e2ee-fetch.mjs [--root <client-root>] [--repo <repo-root>]
 *                                     [--no-git]
 *
 * The client root defaults to the folder above this script (packages/client).
 * The repo defaults to the git top level of the client root; `--repo` lets a
 * test check a copied client root against the real history. `--no-git` uses
 * the pinned values only (what a shallow checkout gets).
 * Exit 0 = every check passed; 1 = at least one check failed (each failure is
 * printed); 2 = bad arguments.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TAG = "[android-e2ee-fetch]";

export const PLUGIN_REL = "android/app/src/main/java/com/acutest/app/e2ee/E2eePlugin.kt";
export const NATIVE_REL = "android/app/src/main/java/com/acutest/app/e2ee/E2eeNative.kt";
/** The pin, exactly: the new engine, the BuildConfig value, empty -> empty list. */
export const PIN_CALL = "built.pinAutumnBases(listOf(BuildConfig.AUTUMN_BASE).filter { it.isNotEmpty() })";
export const GRADLE_REL = "android/app/build.gradle";
export const APP_SRC_REL = "android/app/src";
/** The generated uniffi binding declares the pin; it is not app code. */
export const UNIFFI_REL = "android/app/src/main/java/uniffi";
/** Source sets that never ship (the JVM and instrumented tests). */
export const TEST_SETS = ["test", "testPlay", "androidTest"];
/** Where the client root sits in the repo. */
export const CLIENT_PREFIX = "packages/client/";

export const EXPECTED_AUTUMN_BASE = "https://app.sloga.gg/media";
export const GRADLE_LINE = `buildConfigField "String", "AUTUMN_BASE", "\\"${EXPECTED_AUTUMN_BASE}\\""`;

export const BASELINE_COMMIT = "7eb2df0a2a653c95833e9d269360acc2e12752f7";

/**
 * SHA-256 of each baseline file (client-root relative) and of each extracted
 * one-shot piece (`piece:<name>`) at BASELINE_COMMIT.
 */
export const BASELINE_SHA256 = {
  "android/app/src/debug/AndroidManifest.xml":
    "8a15509a22f281814acf010ef5fcfa33194969fc960736e33ec4a3ad40dc2fa1",
  "android/app/src/debug/res/xml/network_security_config.xml":
    "7909c439663d69eb590c3b4de84c4c966373b4a6bae11199e9c164be0404112b",
  "android/app/src/foss/AndroidManifest.xml":
    "6ff95c58c214e4df7b1bc2c2899a7999c3d728122489f59d0ac6fbe1b1d6bc90",
  "android/app/src/main/AndroidManifest.xml":
    "c4cbec1854a363d751e08879a426f9677e3832b085530d30c251559bcd842822",
  "android/app/src/play/AndroidManifest.xml":
    "f641137187d635483f4790d44361e0bb859c794a44d7818e8da33040187fb99f",
  "android/app/src/sideload/AndroidManifest.xml":
    "4e598375a228e50ae6ceabfa69f3befeffa7e0032c6fbbeacce9595c1a5ab781",
  "piece:openAutumn": "8bbd558e1d4741311d715f2f87a88d5302e0c3ce00b6ef11f5df3ef9694a0b11",
};

/** The baseline files: every manifest and network security config. */
export const BASELINE_FILES = Object.keys(BASELINE_SHA256).filter((k) => !k.startsWith("piece:"));

/** Each one-shot piece kept from the baseline: its declaration, and whether it has a body. */
export const PIECES = {
  openAutumn: { start: "    private fun openAutumn(url: String): HttpURLConnection {", body: true },
};

/**
 * The one-shot pieces the Phase 4 send side changed on purpose (rule 7), and
 * the SHA-256 of their new text. At BASELINE_COMMIT they were
 * attachmentFetch 231a080c…, MAX_ATTACHMENT_CIPHERTEXT 855665fd… (21 MiB) and
 * readBounded 2dbf13f2… (a member that grew its buffer); the three one-shot
 * body helpers did not exist.
 */
export const REPINNED = {
  attachmentFetch: { start: "    @PluginMethod\n    fun attachmentFetch(call: PluginCall) {", body: true },
  MAX_ATTACHMENT_CIPHERTEXT: { start: "private const val MAX_ATTACHMENT_CIPHERTEXT: Long =", body: false },
  readBounded: {
    start: "internal fun readBounded(input: InputStream, max: Long, length: Long = -1L): ByteArray {",
    body: true,
  },
  isLargeOneShotBody: { start: "internal fun isLargeOneShotBody(length: Long): Boolean =", body: false },
  readOneShotBody: { start: "internal fun readOneShotBody(length: Long, read: Runnable) {", body: true },
  storeOneShotBody: {
    start: "    private fun storeOneShotBody(localId: String, connection: HttpURLConnection, length: Long): String {",
    body: true,
  },
};
export const REPINNED_SHA256 = {
  attachmentFetch: "e7c30a6a640e0fa79da07de5f29b7e8e8e462549af56d12c1e8f86d3fd37ae32",
  MAX_ATTACHMENT_CIPHERTEXT: "f82a87afbc3badfb76f55cad2aabeda639708ef6a9036e0ae2d416f8f7536edf",
  readBounded: "4aec0ac8d22b390fe2bcfd4978db811f13b82282112d99af34c73619d54e25cf",
  isLargeOneShotBody: "aaf86dde9bdf9627ba2d239579cbe280e97f14d07c4a4f6b9e4a0c166d054fa1",
  readOneShotBody: "8a215a0698afd7c96224d6420cffa3adc827246fb5c8e65810bc829298335871",
  storeOneShotBody: "42624cce5d4fdf921ca091a36d799e77c8f39261378e9170e0cad8de949c12ab",
};

/** Each large-send method (rule 10), the runner it must use, and its desktop command. */
export const LARGE_SEND_METHODS = {
  attachmentStreamBegin: ["runBounded(call, largeSends) {", "e2ee_attachment_stream_begin"],
  attachmentStreamPush: ["runBounded(call, largeSends) {", "e2ee_attachment_stream_push"],
  attachmentStreamFinish: ["runBounded(call, largeSends) {", "e2ee_attachment_stream_finish"],
  attachmentStreamAbort: ["runBounded(call, largeSends) {", "e2ee_attachment_stream_abort"],
  textAttachmentStreamBegin: ["runBounded(call, largeSends) {", "e2ee_text_attachment_stream_begin"],
  textAttachmentStreamPush: ["runBounded(call, largeSends) {", "e2ee_text_attachment_stream_push"],
  textAttachmentStreamFinish: ["runBounded(call, largeSends) {", "e2ee_text_attachment_stream_finish"],
  textAttachmentStreamAbort: ["runBounded(call, largeSends) {", "e2ee_text_attachment_stream_abort"],
  attachmentUploadLarge: ["runBounded(call, engineUploads) {", "e2ee_attachment_upload"],
  textAttachmentUploadLarge: ["runBounded(call, engineUploads) {", "e2ee_text_attachment_upload"],
  attachmentUploadCancel: ["run(call) {", "e2ee_attachment_upload_cancel"],
  attachmentUploadDiscard: ["runTransfer(call, uploadUpkeep) {", "e2ee_attachment_upload_discard"],
  attachmentUploadLimits: ["runTransfer(call, uploadUpkeep) {", "e2ee_attachment_upload_limits"],
  attachmentOwedFlush: ["runTransfer(call, uploadUpkeep) {", "e2ee_attachment_owed_flush"],
  attachmentUploadsPending: ["run(call) {", "e2ee_attachment_uploads_pending"],
  attachmentSendCheck: ["run(call) {", "e2ee_attachment_send_check"],
  attachmentSendPrecheck: ["run(call) {", "e2ee_attachment_send_precheck"],
};

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/**
 * Kotlin source with comments blanked to spaces and, with `blankStrings`,
 * every string or char literal's contents blanked to '_'. Newlines are kept
 * and the length never changes, so an index into the result is an index into
 * `src`. The plugin has no raw strings or `${` templates
 * (E2eeGenericCallTest.lexerPreconditionsHold), which this needs.
 */
export function lex(src, blankStrings) {
  const out = src.split("");
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") out[i++] = " ";
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      while (i < stop) {
        if (src[i] !== "\n") out[i] = " ";
        i++;
      }
    } else if (c === '"' || c === "'") {
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === "\\") {
          if (blankStrings) out[i] = "_";
          i++;
        }
        if (i < src.length && blankStrings) out[i] = "_";
        i++;
      }
      i++;
    } else {
      i++;
    }
  }
  return out.join("");
}

const count = (text, needle) => text.split(needle).length - 1;

/** The plugin, lexed, with the structure helpers the rules use. */
function pluginModel(source) {
  const code = lex(source, false);
  const masked = lex(source, true);
  /** [start, end] (inclusive braces) of the body of the one declaration `signature`, or a reason. */
  const body = (signature) => {
    const at = code.indexOf(signature);
    if (at < 0) return { error: `'${signature}' is not declared` };
    if (code.indexOf(signature, at + signature.length) >= 0) {
      return { error: `'${signature}' is declared more than once` };
    }
    const open = masked.indexOf("{", at);
    let depth = 0;
    for (let i = open; i < masked.length; i++) {
      if (masked[i] === "{") depth++;
      else if (masked[i] === "}" && --depth === 0) {
        return { at, start: open, end: i, text: code.slice(open, i + 1) };
      }
    }
    return { error: `unbalanced braces after '${signature}'` };
  };
  /** Whether the declaration at `fnIndex` carries `@PluginMethod` right above it. */
  const annotated = (fnIndex) => {
    const a = code.lastIndexOf("@PluginMethod", fnIndex);
    return a >= 0 && code.slice(a + "@PluginMethod".length, fnIndex).trim() === "";
  };
  /** Every `@PluginMethod` and the function it annotates: { name, at }. */
  const pluginMethods = () => {
    const found = [];
    const re = /@PluginMethod\s+fun\s+([A-Za-z0-9_]+)\s*\(/g;
    let m;
    while ((m = re.exec(code)) !== null) found.push({ name: m[1], at: m.index });
    return found;
  };
  return { source, code, masked, body, annotated, pluginMethods };
}

/** Each one-shot piece's exact text in `source`, or a reason it is missing. */
export function extractPieces(source, table = PIECES) {
  const masked = lex(source, true);
  const pieces = {};
  for (const [name, { start, body }] of Object.entries(table)) {
    const at = source.indexOf(start);
    if (at < 0 || source.indexOf(start, at + 1) >= 0) {
      pieces[name] = { error: `${name}: its declaration is missing or not unique` };
      continue;
    }
    let end;
    if (body) {
      const open = masked.indexOf("{", at + start.length - 1);
      let depth = 0;
      for (let i = open; i < masked.length; i++) {
        if (masked[i] === "{") depth++;
        else if (masked[i] === "}" && --depth === 0) {
          end = i + 1;
          break;
        }
      }
    } else {
      end = source.indexOf("\n", at);
    }
    pieces[name] = end ? { text: source.slice(at, end) } : { error: `${name}: unbalanced braces` };
  }
  return pieces;
}

/** Every file under `dir`, client-root relative with '/' separators. */
function walk(root, dir) {
  const out = [];
  const abs = join(root, dir);
  if (!existsSync(abs)) return out;
  for (const entry of readdirSync(abs)) {
    const rel = `${dir}/${entry}`;
    if (statSync(join(root, rel)).isDirectory()) out.push(...walk(root, rel));
    else out.push(rel);
  }
  return out;
}

/** The app's own shipped Kotlin and Java (no tests, no generated binding). */
function appSources(root) {
  return walk(root, APP_SRC_REL).filter((rel) => {
    if (!/\.(kt|java)$/.test(rel)) return false;
    if (rel.startsWith(`${UNIFFI_REL}/`)) return false;
    const set = rel.slice(APP_SRC_REL.length + 1).split("/")[0];
    return !TEST_SETS.includes(set);
  });
}

/** `git show <BASELINE_COMMIT>:<path>` as a Buffer, or null when git cannot read it. */
function gitShow(repo, repoPath) {
  const r = spawnSync("git", ["-C", repo, "show", `${BASELINE_COMMIT}:${repoPath}`], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return r.status === 0 ? r.stdout : null;
}

export function checkAndroidE2eeFetch(root, { repo = null, useGit = true } = {}) {
  const failures = [];
  const notes = [];
  const fail = (rule, message) => failures.push(`${rule}: ${message}`);

  const pluginPath = join(root, PLUGIN_REL);
  if (!existsSync(pluginPath)) {
    return { failures: [`setup: ${PLUGIN_REL} is missing`], notes };
  }
  const plugin = pluginModel(readFileSync(pluginPath, "utf8"));
  const { code } = plugin;

  // ---- 1 and 3. the pin: once, in E2eeNative's creation, BuildConfig value ----
  checkNativePin(root, fail);
  // Every other app source, the plugin included, comments too.
  for (const rel of appSources(root)) {
    if (rel === NATIVE_REL) continue;
    const text = readFileSync(join(root, rel), "utf8");
    if (text.includes("pinAutumnBases")) fail("pin-location", `${rel} names pinAutumnBases`);
    if (text.includes("AUTUMN_BASE")) fail("pin-value", `${rel} names AUTUMN_BASE`);
    // Another construction site would build an engine without the pin.
    if (/\bE2eeEngine\s*\(/.test(lex(text, false))) fail("pin-location", `${rel} constructs an E2eeEngine`);
  }

  // ---- 2. never page-reachable ----
  for (const { name } of plugin.pluginMethods()) {
    if (/autumn|^pin/i.test(name)) fail("pin-reachable", `@PluginMethod ${name} names the pin or the autumn base`);
  }
  const call = plugin.body("fun call(call: PluginCall)");
  if (call.error) fail("pin-reachable", call.error);
  else {
    if (call.text.includes("pinAutumnBases")) fail("pin-reachable", "call() calls pinAutumnBases");
    const arms = [...call.text.matchAll(/\n\s*"([a-z0-9_]+)"\s*(->|,)/g)].map((m) => m[1]);
    for (const arm of arms) {
      if (/autumn|pin_autumn/.test(arm)) fail("pin-reachable", `call() has an arm "${arm}"`);
    }
  }
  for (const rel of appSources(root)) {
    const text = readFileSync(join(root, rel), "utf8");
    if (/@JavascriptInterface\b/.test(text)) fail("pin-reachable", `${rel} declares a @JavascriptInterface`);
    if (/\baddJavascriptInterface\s*\(/.test(text)) fail("pin-reachable", `${rel} calls addJavascriptInterface(`);
  }

  // ---- 3. the value is defined once, in defaultConfig ----
  checkGradle(root, fail);

  // ---- 4. allowDirect: a JSON true only ----
  const reader = 'internal fun allowDirectArg(data: JSObject): Boolean = data.opt("allowDirect") == true\n';
  if (count(code, reader) !== 1) fail("allow-direct", "the allowDirectArg reader is not exactly `data.opt(\"allowDirect\") == true`");
  if (count(code, '"allowDirect"') !== 1) {
    fail("allow-direct", `"allowDirect" is named ${count(code, '"allowDirect"')} times (must be 1, in the reader)`);
  }
  for (const name of ["attachmentFetchChunked", "textAttachmentFetchChunked"]) {
    const m = plugin.body(`fun ${name}(call: PluginCall)`);
    if (m.error) {
      fail("allow-direct", m.error);
      continue;
    }
    // `val allowDirect` and the one argument that passes it: nothing else.
    const uses = (m.text.match(/\ballowDirect\b/g) ?? []).length;
    if (count(m.text, "val allowDirect = allowDirectArg(call.data)") !== 1 || uses !== 2 || count(m.text, "allowDirect,") !== 1) {
      fail("allow-direct", `${name} must read allowDirect once, through allowDirectArg, and pass that value`);
    }
  }
  checkConfirmed(plugin, fail);

  // ---- 5. the progress sink returns at once and never reaches the engine ----
  checkSink(plugin, fail);

  // ---- 6. the methods: plugin methods, off main ----
  checkMethods(plugin, fail);

  // ---- 8. streamed saves ----
  checkSaves(plugin, fail);

  // ---- 9. metered: unknown is metered ----
  checkMetered(plugin, fail);

  // ---- 10. large sends ----
  checkLargeSends(plugin, fail);

  // ---- 7. byte-identical to the baseline ----
  checkBaseline(root, plugin.source, { repo, useGit }, fail, notes);

  return { failures, notes };
}

/**
 * E2eeNative.engine(): inside `synchronized(this) {`, the engine is built as
 * `val built = E2eeEngine(`, then PIN_CALL in a try that catches only
 * E2eeException, then `engine = built`, then `built` is returned. One
 * construction, one pin, one store, one BuildConfig read, all in that order.
 */
function checkNativePin(root, fail) {
  const path = join(root, NATIVE_REL);
  if (!existsSync(path)) {
    fail("pin-location", `${NATIVE_REL} is missing`);
    return;
  }
  const native = pluginModel(readFileSync(path, "utf8"));
  const { code } = native;
  const fn = native.body("fun engine(context: Context): E2eeEngine");
  if (fn.error) {
    fail("pin-location", `E2eeNative: ${fn.error}`);
    return;
  }
  const pins = count(code, "pinAutumnBases");
  if (pins !== 1) fail("pin-location", `E2eeNative.kt names pinAutumnBases ${pins} times (must be 1)`);
  if (count(code, "BuildConfig.AUTUMN_BASE") !== 1) {
    fail("pin-value", "E2eeNative.kt must read BuildConfig.AUTUMN_BASE exactly once, in the pin");
  }
  if (count(code, "E2eeEngine(") !== 1) fail("pin-location", "E2eeNative.kt must construct the engine exactly once");
  if (count(code, "engine = ") !== 1) fail("pin-location", "E2eeNative.kt must store the engine exactly once");

  const body = fn.text;
  const locked = body.indexOf("synchronized(this) {");
  const built = body.indexOf("val built = E2eeEngine(");
  const pin = body.indexOf(PIN_CALL);
  const stored = body.indexOf("engine = built\n");
  const returned = stored < 0 ? -1 : body.indexOf("built\n", stored + "engine = built\n".length);
  if (pin < 0) {
    if (pins >= 1) fail("pin-value", `the pin is not exactly ${PIN_CALL}`);
    else fail("pin-location", "E2eeNative.engine() never pins the engine it builds");
    return;
  }
  if (locked < 0 || built < locked) fail("pin-location", "the engine is not built inside synchronized(this)");
  if (!(pin > built && built >= 0)) fail("pin-location", "the pin does not come after the constructor");
  if (!(stored > pin)) fail("pin-location", "the pin does not come before the engine is stored");
  if (!(returned > stored)) fail("pin-location", "the engine is not returned after it is stored");
  // Between the constructor and the pin: only the opening of its try.
  const lead = body.slice(body.indexOf("\n", built) + 1, pin).trim();
  if (lead !== "try {") fail("pin-location", `something runs between the constructor and the pin: '${lead}'`);
  // Between the pin and the store: only a catch of the core's exception.
  const tail = body.slice(pin + PIN_CALL.length, stored).replace(/\s+/g, " ").trim();
  if (tail !== "} catch (error: E2eeException) { }") {
    fail("pin-location", `the pin's guard is not exactly a catch of E2eeException: '${tail}'`);
  }
}

function checkGradle(root, fail) {
  const path = join(root, GRADLE_REL);
  if (!existsSync(path)) {
    fail("gradle", `${GRADLE_REL} is missing`);
    return;
  }
  const lines = readFileSync(path, "utf8").split("\n");
  // Comments are dropped line by line; none of the lines read here quote "//".
  const live = lines.map((l) => (l.trim().startsWith("//") ? "" : l));
  const hits = live.map((l, i) => [l, i]).filter(([l]) => l.includes("AUTUMN_BASE"));
  if (hits.length !== 1) {
    fail("gradle", `build.gradle names AUTUMN_BASE on ${hits.length} lines (must be 1)`);
    return;
  }
  const [line, index] = hits[0];
  if (line.trim() !== GRADLE_LINE) fail("gradle", `the AUTUMN_BASE line is not ${GRADLE_LINE}`);
  // The block the line sits in: the innermost unclosed `name {` above it.
  const stack = [];
  for (let i = 0; i < index; i++) {
    for (const m of live[i].matchAll(/([A-Za-z0-9_]+)?\s*\{|\}/g)) {
      if (m[0] === "}") stack.pop();
      else stack.push(m[1] ?? "");
    }
  }
  const block = stack.join(" > ");
  if (block !== "android > defaultConfig") {
    fail("gradle", `AUTUMN_BASE is defined in '${block}', not android > defaultConfig`);
  }
}

function checkSink(plugin, fail) {
  const { code } = plugin;
  const decl = "private inner class AttachmentProgressRelay : AttachmentProgressSink {";
  if (count(code, decl) !== 1) fail("sink", "AttachmentProgressRelay is not declared once");
  if (count(code, "AttachmentProgressSink") !== 2) {
    fail("sink", "AttachmentProgressSink is implemented somewhere other than AttachmentProgressRelay");
  }
  // Built only as the sink of the two downloads, the two saves and the two
  // large-file uploads.
  const builders = [
    "fun attachmentFetchChunked(call: PluginCall)",
    "fun textAttachmentFetchChunked(call: PluginCall)",
    "private fun saveToDocument(",
    "fun attachmentUploadLarge(call: PluginCall)",
    "fun textAttachmentUploadLarge(call: PluginCall)",
  ].map((s) => plugin.body(s));
  const inBuilders = builders.reduce((n, b) => n + (b.error ? 0 : count(b.text, "AttachmentProgressRelay()")), 0);
  if (count(code, "AttachmentProgressRelay()") !== 6 || inBuilders !== 6) {
    fail("sink", "AttachmentProgressRelay is built somewhere other than the two downloads, the two saves and the two uploads");
  }
  // The page that gets the events: set by load(), cleared by handleOnDestroy.
  const assigned = [...code.matchAll(/\bprogressPlugin\s*=[^=]/g)].length;
  const load = plugin.body("override fun load()");
  const destroy = plugin.body("override fun handleOnDestroy()");
  if (
    assigned !== 2 ||
    count(code, "@Volatile private var progressPlugin: E2eePlugin? = null\n") !== 1 ||
    load.error ||
    count(load.text, "progressPlugin = this\n") !== 1 ||
    destroy.error ||
    count(destroy.text, "if (progressPlugin === this) progressPlugin = null\n") !== 1
  ) {
    fail("sink", "progressPlugin is set somewhere other than load() and handleOnDestroy()");
  }
  const relay = plugin.body("private inner class AttachmentProgressRelay");
  const emit = plugin.body("private fun emitAttachmentProgress(");
  // The calls a sink must never make: the engine (and so wipe and restore),
  // anything that waits, and any other thread.
  const forbidden =
    /\bengine\b|E2eeNative|E2eeEngine|\bwipe|[Rr]estore|[Rr]ecovery|executor|\.execute\b|runOnUiThread|\bThread\b|synchronized|\.lock\b|\.await|\bsleep\b|\.wait\(|\.join\(|\.get\(/;
  for (const [label, part] of [
    ["AttachmentProgressRelay", relay],
    ["emitAttachmentProgress", emit],
  ]) {
    if (part.error) {
      fail("sink", part.error);
      continue;
    }
    const m = part.text.match(forbidden);
    if (m) fail("sink", `${label} calls '${m[0]}': a progress sink must never reach the engine, wipe or restore`);
  }
  if (!relay.error) {
    const flat = relay.text.replace(/\s+/g, "");
    const want =
      "{overridefunonProgress(localId:String,done:ULong,total:ULong,phase:String){" +
      "emitAttachmentProgress(localId,done.toLong(),total.toLong(),phase)}}";
    if (flat !== want) fail("sink", "AttachmentProgressRelay does more than hand the event to emitAttachmentProgress");
  }
  if (!emit.error) {
    const allowed = new Set([
      "{",
      "}",
      "val payload = JSObject()",
      'payload.put("local_id", localId)',
      'payload.put("done", done)',
      'payload.put("total", total)',
      'payload.put("phase", phase)',
      "(progressPlugin ?: this).notifyListeners(ATTACHMENT_PROGRESS_EVENT, payload)",
    ]);
    const extra = emit.text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "" && !allowed.has(l));
    if (extra.length > 0) fail("sink", `emitAttachmentProgress does more than post the payload: '${extra[0]}'`);
  }
  if (count(code, '"e2ee-attachment-progress"') !== 1 || count(code, "notifyListeners(ATTACHMENT_PROGRESS_EVENT") !== 1) {
    fail("sink", "the progress event is not posted from exactly one place under its constant");
  }
}

function checkMethods(plugin, fail) {
  const { code } = plugin;
  const pool = "private val chunkedTransfers: ExecutorService = Executors.newFixedThreadPool(2)";
  if (count(code, pool) !== 1) fail("threads", "chunkedTransfers is not one fixed pool of 2");
  if (count(code, "chunkedTransfers") !== 4) {
    fail("threads", "chunkedTransfers serves something other than the two downloads and the flush");
  }
  const methods = {
    attachmentFetchChunked: "runTransfer(call, chunkedTransfers) {",
    textAttachmentFetchChunked: "runTransfer(call, chunkedTransfers) {",
    attachmentAckFlush: "runTransfer(call, chunkedTransfers) {",
    attachmentFetchCancel: "run(call) {",
    textAttachmentLocalId: "run(call) {",
    attachmentSaveChunked: "runSave(call) {",
    textAttachmentSaveChunked: "runSave(call) {",
  };
  for (const [name, runner] of Object.entries(methods)) {
    const signature = `fun ${name}(call: PluginCall)`;
    const m = plugin.body(signature);
    if (m.error) {
      fail("threads", m.error);
      continue;
    }
    if (!plugin.annotated(m.at)) fail("threads", `${name} is not a @PluginMethod`);
    if (count(m.text, runner) !== 1) fail("threads", `${name} does not run on '${runner}'`);
    const before = m.text.slice(0, m.text.indexOf(runner));
    if (/engine\(\)|requireString/.test(before)) fail("threads", `${name} does work before it leaves the plugin thread`);
    if (runner.startsWith("runTransfer(") && (/\brun\(call\)/.test(m.text) || m.text.includes("executor"))) {
      fail("threads", `${name} uses the plugin executor`);
    }
  }
  for (const name of ["textAttachmentFetchChunked", "textAttachmentLocalId", "textAttachmentSaveChunked"]) {
    const channel = plugin.body(`fun ${name}(call: PluginCall)`);
    if (channel.error) continue;
    const guard = "if (!MessageHandler.usingWebMessageListener) {";
    const g = channel.text.indexOf(guard);
    if (g < 0 || channel.text.slice(1, g).trim() !== "") {
      fail("threads", `${name} does not open with the legacy-bridge refusal`);
    }
  }
  // The save pool: one fixed pool of 2, used by the save itself, the
  // no-call discard and the load() sweep, and nothing else.
  const saves = "private val chunkedSaves: ExecutorService = Executors.newFixedThreadPool(2)";
  if (count(code, saves) !== 1) fail("threads", "chunkedSaves is not one fixed pool of 2");
  if (count(code, "chunkedSaves") !== 4 || count(code, "runTransfer(call, chunkedSaves) {") !== 1) {
    fail("threads", "chunkedSaves serves something other than the save, its discard and the sweep");
  }
  const save = plugin.body("private fun saveToDocument(");
  if (!save.error && count(save.text, "runTransfer(call, chunkedSaves) {") !== 1) {
    fail("threads", "the save does not run on chunkedSaves");
  }
}

/** 4b. `confirmed`: a JSON true only, read once per download through its reader. */
function checkConfirmed(plugin, fail) {
  const { code } = plugin;
  const reader = 'internal fun confirmedArg(data: JSObject): Boolean = data.opt("confirmed") == true\n';
  if (count(code, reader) !== 1) fail("confirmed", "the confirmedArg reader is not exactly `data.opt(\"confirmed\") == true`");
  if (count(code, '"confirmed"') !== 1) {
    fail("confirmed", `"confirmed" is named ${count(code, '"confirmed"')} times (must be 1, in the reader)`);
  }
  for (const name of ["attachmentFetchChunked", "textAttachmentFetchChunked"]) {
    const m = plugin.body(`fun ${name}(call: PluginCall)`);
    if (m.error) {
      fail("confirmed", m.error);
      continue;
    }
    const uses = (m.text.match(/\bconfirmed\b/g) ?? []).length;
    // Right after allowDirect, the order of the core's arguments.
    const order = /\n\s*allowDirect,\n\s*confirmed,\n\s*AttachmentProgressRelay\(\),\n/.test(m.text);
    if (count(m.text, "val confirmed = confirmedArg(call.data)") !== 1 || uses !== 2 || count(m.text, "confirmed,") !== 1 || !order) {
      fail("confirmed", `${name} must read confirmed once, through confirmedArg, and pass that value after allowDirect`);
    }
  }
}

/** The text of an expression-bodied declaration: from `signature` to the next blank line. */
function declText(code, signature) {
  const at = code.indexOf(signature);
  if (at < 0 || code.indexOf(signature, at + 1) >= 0) return null;
  const end = code.indexOf("\n\n", at);
  return code.slice(at, end < 0 ? code.length : end);
}

/** Indexes of `needles` in `text`, in order; -1 for a missing one. */
const positions = (text, needles) => needles.map((n) => text.indexOf(n));
const ascending = (list) => list.every((v, i) => v >= 0 && (i === 0 || v > list[i - 1]));

function checkSaves(plugin, fail) {
  const { code } = plugin;
  const part = (signature) => {
    const b = plugin.body(signature);
    if (b.error) fail("saves", b.error);
    return b.error ? null : b.text;
  };
  const dm = part("fun attachmentSaveChunked(call: PluginCall)");
  const channel = part("fun textAttachmentSaveChunked(call: PluginCall)");
  const save = part("private fun saveToDocument(");
  const pick = part("private fun pickSaveDocument(");
  const idx = part("private fun requireIdx(call: PluginCall): UInt");
  const open = part("private fun openDetachedFd(");
  const discard = part("private fun discardDocument(");
  const record = part("private fun recordPendingSave(");
  const load = part("override fun load()");
  const sweep = part("private fun sweepPendingSaves(");

  // The page gives ids only: these bodies read nothing else from the call.
  for (const [label, text] of [
    ["attachmentSaveChunked", dm],
    ["textAttachmentSaveChunked", channel],
    ["saveToDocument", save],
  ]) {
    if (text === null) continue;
    for (const m of text.matchAll(/requireString\(call, "([^"]*)"\)/g)) {
      if (m[1] !== "messageId" && m[1] !== "channelId") fail("saves", `${label} reads "${m[1]}" from the page`);
    }
    const other = text.match(/\bcall\s*\.\s*(data|get[A-Za-z]*|opt[A-Za-z]*)\b/);
    if (other) fail("saves", `${label} reads the call itself ('${other[0]}'): ids only, through the readers`);
  }
  if (
    idx !== null &&
    (count(idx, 'val idx = call.data.opt("idx")\n') !== 1 ||
      count(idx, "call.") !== 1 ||
      !idx.includes("if (idx !is Int || idx < 0) {"))
  ) {
    fail("saves", "requireIdx does not read exactly `idx` as a non-negative Int");
  }

  // Name and local id from the core before the picker, for each save.
  const lookups = [
    [dm, "attachmentSaveChunked", "engine.attachmentSaveName(messageId, idx)", "engine.attachmentSaveLocalId(messageId, idx)", '"onDmSaveDocument"'],
    [
      channel,
      "textAttachmentSaveChunked",
      "engine.channelAttachmentSaveName(channelId, messageId, idx)",
      "engine.channelAttachmentSaveLocalId(channelId, messageId, idx)",
      '"onChannelSaveDocument"',
    ],
  ];
  for (const [text, label, name, localId, callback] of lookups) {
    if (text === null) continue;
    const at = positions(text, [`val name = ${name}`, localId, `pickSaveDocument(call, name, ${callback})`]);
    if (!ascending(at) || count(text, "pickSaveDocument(") !== 1) {
      fail("saves", `${label} does not ask the core for the name and the local id before the picker`);
    }
  }
  if (count(code, "pickSaveDocument(") !== 3) fail("saves", "the picker is opened from somewhere other than the two saves");
  if (count(code, "@ActivityCallback") !== 2) fail("saves", "the plugin has activity callbacks other than the two saves'");
  for (const [cb, channelFlag] of [
    ["onDmSaveDocument", "false"],
    ["onChannelSaveDocument", "true"],
  ]) {
    const b = plugin.body(`private fun ${cb}(call: PluginCall?, result: ActivityResult)`);
    if (b.error) fail("saves", b.error);
    else if (b.text.replace(/\s+/g, "") !== `{saveToDocument(call,result,channel=${channelFlag})}`) {
      fail("saves", `${cb} does more than hand the answer to saveToDocument`);
    }
  }

  // The picker: a new document, the core's name, the generic type.
  if (pick !== null) {
    for (const need of [
      "Intent(Intent.ACTION_CREATE_DOCUMENT)",
      ".addCategory(Intent.CATEGORY_OPENABLE)",
      ".setType(SAVE_DOCUMENT_MIME)",
      ".putExtra(Intent.EXTRA_TITLE, name)",
      "startActivityForResult(call, intent, callback)",
    ]) {
      if (count(pick, need) !== 1) fail("saves", `pickSaveDocument lacks ${need}`);
    }
  }
  if (count(code, 'private const val SAVE_DOCUMENT_MIME = "application/octet-stream"\n') !== 1 || count(code, "SAVE_DOCUMENT_MIME") !== 2) {
    fail("saves", "the picker's type is not the generic application/octet-stream constant");
  }

  // The save: dismissed answers, the record before the open, the descriptor
  // only to the core, any failure deletes the document first.
  if (save !== null) {
    if (count(save, 'resolveJson(call, org.json.JSONObject.quote("dismissed"))') !== 1) {
      fail("saves", "a dismissed picker does not answer \"dismissed\"");
    }
    // The try of the Throwable catch (the nearest try before it; none is nested in it).
    const catchAt = save.indexOf("} catch (error: Throwable) {");
    const tryAt = catchAt >= 0 ? save.lastIndexOf("try {\n", catchAt) : -1;
    const body = tryAt >= 0 && catchAt > tryAt ? save.slice(tryAt, catchAt) : "";
    const steps = positions(body, [
      "recordPendingSave(app, uri)",
      "val fd = openDetachedFd(resolver, picked)",
      "engine.attachmentSaveToFd(messageId, idx, fd, AttachmentProgressRelay())",
      "engine.channelAttachmentSaveToFd(channelId, messageId, idx, fd, AttachmentProgressRelay())",
    ]);
    if (!ascending(steps)) {
      fail("saves", "the save does not record the URI, then open the document, then hand the descriptor to the core, all in its try");
    }
    if (save.indexOf("keepGrant(resolver, picked, granted)") < 0 || save.indexOf("keepGrant(") > tryAt) {
      fail("saves", "the grant is not kept before the save's try");
    }
    const handler = catchAt >= 0 ? save.slice(catchAt) : "";
    // The catch block, up to its closing brace (no string in it holds a brace).
    let depth = 0;
    let end = -1;
    for (let i = handler.indexOf("{"); i >= 0 && i < handler.length; i++) {
      if (handler[i] === "{") depth++;
      else if (handler[i] === "}" && --depth === 0) {
        end = i;
        break;
      }
    }
    const caught = end > 0 ? handler.slice(0, end) : "";
    const cleanup = positions(caught, ["discardDocument(resolver, picked)", "dropPendingSave(app, uri)", "throw error"]);
    if (!ascending(cleanup)) {
      fail("saves", "a failed save does not delete the document, then drop the record, then rethrow the error as it is");
    }
    const after = end > 0 ? handler.slice(end) : "";
    if (!ascending(positions(after, ["dropPendingSave(app, uri)", 'resolveJson(call, org.json.JSONObject.quote("saved"))']))) {
      fail("saves", "a finished save does not drop the record before it answers \"saved\"");
    }
  }
  for (const fn of ["attachmentSaveToFd(", "channelAttachmentSaveToFd(", "detachFd()", "openDetachedFd(", "recordPendingSave("]) {
    const want = fn === "openDetachedFd(" || fn === "recordPendingSave(" ? 2 : 1;
    if (count(code, fn) !== want) fail("saves", `${fn} appears ${count(code, fn)} times (must be ${want})`);
  }
  if (open !== null && (count(open, 'resolver.openFileDescriptor(uri, "wt")') !== 1 || count(open, "document.use { it.detachFd() }") !== 1)) {
    fail("saves", "openDetachedFd does not open the document truncated and detach its descriptor");
  }
  if (discard !== null && count(discard, "DocumentsContract.deleteDocument(resolver, uri)") !== 1) {
    fail("saves", "discardDocument does not delete the document");
  }
  if (record !== null) {
    if (record.includes(".apply()") || count(record, ".commit()") !== 1 || !/if \(!prefs\.edit\(\)[^\n]*\.commit\(\)\) \{\n\s*throw /.test(record)) {
      fail("saves", "the record is not written synchronously, refusing when the write fails");
    }
    if (record.indexOf("savesInFlight.add(uri)") < record.indexOf(".commit()")) {
      fail("saves", "a save is marked in flight before it is recorded");
    }
  }
  if (load !== null && (count(load, "if (pendingSavesSwept.compareAndSet(false, true)) {") !== 1 || count(load, "chunkedSaves.execute { sweepPendingSaves(app) }") !== 1)) {
    fail("saves", "load() does not sweep the record once, off main");
  }
  if (sweep !== null) {
    const skip = sweep.indexOf("if (entry !in savesInFlight) {");
    const del = sweep.indexOf("discardDocument(resolver, uri)");
    if (skip < 0 || del < skip || count(sweep, "synchronized(pendingSavesLock) {") !== 2) {
      fail("saves", "the sweep does not skip, under the lock, the saves this process is writing");
    }
  }
  if (count(code, "sweepPendingSaves(") !== 2) fail("saves", "the sweep runs from somewhere other than load()");
  const drop = part("private fun dropPendingSave(");
  if (
    drop !== null &&
    (count(drop, ".commit()") !== 2 ||
      !/if \(next\.remove\(uri\) && !prefs\.edit\(\)\.putStringSet\(PENDING_SAVES_KEY, next\)\.commit\(\)\) \{\n\s*prefs\.edit\(\)\.putStringSet\(PENDING_SAVES_KEY, next\)\.commit\(\)\n\s*\}/.test(drop))
  ) {
    fail("saves", "dropping a save's record does not retry a failed write once");
  }
  checkSaveSlot(plugin, part, dm, channel, save, pick, fail);
}

/** The lines of `text` that answer the page or rethrow to an answer, trimmed, each with the line before it. */
function answers(text) {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^(call\.reject\(|resolveJson\(call,|rejectScrubbed\(call,|throw error$)/.test(lines[i])) {
      out.push({ line: lines[i], before: i > 0 ? lines[i - 1] : "" });
    }
  }
  return out;
}

/**
 * 8b. One save at a time. Capacitor gives every activity result to the call
 * that started the plugin's last activity, so a second picker would take the
 * first save's document. The slot is taken once, by runSave, before the
 * lookups; given back once, by endSave; every settle path ends the save
 * before it answers, and nothing between the lookups and the picker's answer
 * ends it. A result with no page to answer (no call, or Capacitor's rebuilt
 * CALLBACK_ID_DANGLING call) writes nothing.
 */
function checkSaveSlot(plugin, part, dm, channel, save, pick, fail) {
  const { code } = plugin;
  const runSave = part("private fun runSave(call: PluginCall, body: () -> Unit)");
  const end = part("private fun endSave(call: PluginCall?)");
  if (count(code, "private val saveInFlight = AtomicBoolean(false)\n") !== 1) {
    fail("saves", "saveInFlight is not one process-wide AtomicBoolean(false)");
  }
  if (
    (code.match(/\bsaveInFlight\b/g) ?? []).length !== 3 ||
    count(code, "saveInFlight.compareAndSet(false, true)") !== 1 ||
    count(code, "saveInFlight.set(false)") !== 1
  ) {
    fail("saves", "saveInFlight is taken or given back somewhere other than runSave and endSave");
  }
  if (runSave !== null) {
    const opens =
      /^\{\s*if \(!saveInFlight\.compareAndSet\(false, true\)\) \{\n\s*call\.reject\("\{\\"type\\":\\"busy\\"\}"\)\n\s*return\n\s*\}\n/.test(runSave);
    if (!opens || !ascending(positions(runSave, ["return\n", "executor.execute {", "body()"]))) {
      fail("saves", "runSave does not take the slot first, rejecting busy when it is held, then run on the plugin executor");
    }
    const held = answers(runSave).filter((a) => a.line !== 'call.reject("{\\"type\\":\\"busy\\"}")');
    if (held.length !== 2 || held.some((a) => a.before !== "endSave(call)")) {
      fail("saves", "runSave answers a failed lookup without ending the save first");
    }
  }
  if (end !== null) {
    const flat = end.replace(/\s+/g, " ").trim();
    const want =
      "{ if (call != null && call.callbackId != PluginCall.CALLBACK_ID_DANGLING) { " +
      "bridge.executeOnMainThread { bridge.releaseCall(call) } } saveInFlight.set(false) }";
    if (flat !== want) fail("saves", "endSave does not release the call on main and give the slot back");
  }
  for (const [text, label] of [
    [dm, "attachmentSaveChunked"],
    [channel, "textAttachmentSaveChunked"],
  ]) {
    if (text !== null && (count(text, "runSave(call) {") !== 1 || text.includes("endSave("))) {
      fail("saves", `${label} does not hold the slot through runSave until the picker answers`);
    }
  }
  if (count(code, "runSave(") !== 3) fail("saves", "runSave serves something other than the two saves");
  // runSave 2, the picker's start 2, the answer 4 (no page, dismissed, failed, saved), and the declaration.
  if (count(code, "endSave(") !== 9) fail("saves", `endSave( appears ${count(code, "endSave(")} times (must be 9)`);
  if (pick !== null) {
    const unended = answers(pick).filter((a) => a.before !== "endSave(call)");
    const refused = plugin.body("else if (bridge.getSavedCall(call.callbackId) == null) {");
    if (
      unended.length > 0 ||
      answers(pick).length !== 1 ||
      refused.error ||
      refused.text.replace(/\s+/g, "") !== "{endSave(call)}"
    ) {
      fail("saves", "a picker that does not start does not end the save");
    }
  }
  if (save !== null) {
    const unended = answers(save).filter((a) => a.before !== "endSave(call)");
    if (unended.length > 0) fail("saves", `the save answers without ending it first ('${unended[0].line}')`);
    const head = "if (call == null || call.callbackId == PluginCall.CALLBACK_ID_DANGLING) {";
    const branch = plugin.body(head);
    // The first statement-level `if` (`val picked = if (...)` is an expression).
    const first = save.search(/\n\s*if \(/);
    const firstIsHead = first >= 0 && save.slice(first).trimStart().startsWith(head);
    if (branch.error || !firstIsHead || count(save, "call == null") !== 1) {
      fail("saves", "a picker answer with no call or a restored (dangling) call is not refused first");
    } else {
      const b = branch.text;
      if (
        count(b, "chunkedSaves.execute { discardDocument(app.contentResolver, picked) }") !== 1 ||
        count(b, "endSave(call)") !== 1 ||
        !/endSave\(call\)\n\s*return\n\s*\}$/.test(b) ||
        answers(b).length !== 0 ||
        /runTransfer|requireString|engine/.test(b)
      ) {
        fail("saves", "a picker answer with no page to answer does more than discard the document off main and end the save");
      }
    }
  }
}

function checkMetered(plugin, fail) {
  const { code } = plugin;
  const method = plugin.body("fun networkMetered(call: PluginCall)");
  if (method.error) {
    fail("metered", method.error);
    return;
  }
  if (!plugin.annotated(method.at)) fail("metered", "networkMetered is not a @PluginMethod");
  const flat = method.text.replace(/\s+/g, " ").trim();
  if (flat !== '{ resolveJson(call, if (networkMeteredNow(context)) "true" else "false") }') {
    fail("metered", "networkMetered does more than answer networkMeteredNow");
  }
  const reader = declText(code, "internal fun networkMeteredNow(context: Context): Boolean =");
  if (reader === null) {
    fail("metered", "networkMeteredNow is not declared once");
    return;
  }
  const want =
    "internal fun networkMeteredNow(context: Context): Boolean = try { " +
    "val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager " +
    "manager?.isActiveNetworkMetered ?: true } catch (error: Throwable) { true }";
  if (reader.replace(/\s+/g, " ").trim() !== want) {
    fail("metered", "networkMeteredNow does not answer metered for no service and for a failed query");
  }
}

/** 10. Large sends: the methods, their threads, the push and prepare bounds, allowDirect. */
function checkLargeSends(plugin, fail) {
  const { code } = plugin;
  const need = (text, label) => {
    if (count(code, text) !== 1) fail("large-sends", `${label} is not exactly once: ${JSON.stringify(text.trim())}`);
  };
  // The pools: one thread each and a short bounded queue for the stream
  // steps and the uploads; the upkeep pool of 2.
  need(
    "private val largeSends: ExecutorService =\n    ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(LARGE_SEND_QUEUE))\n",
    "largeSends as one thread with a bounded queue",
  );
  need(
    "private val engineUploads: ExecutorService =\n    ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(ENGINE_UPLOAD_QUEUE))\n",
    "engineUploads as one thread with a bounded queue",
  );
  need("internal const val LARGE_SEND_QUEUE: Int = 4\n", "the stream queue of 4");
  need("internal const val ENGINE_UPLOAD_QUEUE: Int = 2\n", "the upload queue of 2");
  need("private val uploadUpkeep: ExecutorService = Executors.newFixedThreadPool(2)\n", "uploadUpkeep as a pool of 2");
  need('internal const val TRANSFER_BUSY = "{\\"type\\":\\"transfer_busy\\"}"\n', "TRANSFER_BUSY as the core's transfer_busy");
  need("internal const val MAX_PUSH_BASE64: Int = 1_398_104\n", "MAX_PUSH_BASE64 of 1_398_104");
  for (const [pool, uses] of [
    ["largeSends", 9],
    ["engineUploads", 3],
    ["uploadUpkeep", 4],
  ]) {
    const n = (code.match(new RegExp(`\\b${pool}\\b`, "g")) ?? []).length;
    if (n !== uses) fail("large-sends", `${pool} is named ${n} times (must be ${uses}: its declaration and its methods)`);
  }
  const bounded = plugin.body("private fun runBounded(call: PluginCall, pool: ExecutorService, body: () -> Unit)");
  if (bounded.error) fail("large-sends", bounded.error);
  else if (count(bounded.text, "if (!executeOrRefuse(pool, task)) call.reject(TRANSFER_BUSY)") !== 1) {
    fail("large-sends", "runBounded does not refuse a full queue with transfer_busy");
  }
  const refuse = declText(code, "internal fun executeOrRefuse(pool: ExecutorService, task: Runnable): Boolean =");
  if (
    refuse === null ||
    refuse.replace(/\s+/g, " ").trim() !==
      "internal fun executeOrRefuse(pool: ExecutorService, task: Runnable): Boolean = try { pool.execute(task) true } catch (error: RejectedExecutionException) { false }"
  ) {
    fail("large-sends", "executeOrRefuse does more than hand the task over and answer whether the pool took it");
  }

  // Each method: a @PluginMethod that leaves the plugin thread on its runner
  // before it reads anything; channel ones refused on the legacy bridge.
  const guard = "if (!MessageHandler.usingWebMessageListener) {";
  for (const [name, [runner]] of Object.entries(LARGE_SEND_METHODS)) {
    const m = plugin.body(`fun ${name}(call: PluginCall)`);
    if (m.error) {
      fail("large-sends", m.error);
      continue;
    }
    if (!plugin.annotated(m.at)) fail("large-sends", `${name} is not a @PluginMethod`);
    if (count(m.text, runner) !== 1) {
      fail("large-sends", `${name} does not run on '${runner}'`);
      continue;
    }
    const before = m.text.slice(0, m.text.indexOf(runner));
    if (/engine\(\)|requireString|call\.data|call\.get/.test(before)) {
      fail("large-sends", `${name} does work before it leaves the plugin thread`);
    }
    if (/runOnUiThread|executeOnMainThread/.test(m.text)) fail("large-sends", `${name} runs something on main`);
    if (name.startsWith("text")) {
      const g = m.text.indexOf(guard);
      if (g < 0 || m.text.slice(1, g).trim() !== "") fail("large-sends", `${name} does not open with the legacy-bridge refusal`);
    }
  }
  const call = plugin.body("fun call(call: PluginCall)");
  if (!call.error) {
    const arms = new Set([...call.text.matchAll(/\n\s*"([a-z0-9_]+)"\s*(->|,)/g)].map((m) => m[1]));
    for (const [, command] of Object.values(LARGE_SEND_METHODS)) {
      if (arms.has(command)) fail("large-sends", `call() has an arm "${command}"`);
    }
  }

  // Pushes: through pushBodyArg only, measured before the decode.
  const reader = plugin.body("internal fun pushBodyArg(data: JSObject): ByteArray");
  if (reader.error) fail("large-sends", reader.error);
  else {
    const at = positions(reader.text, ["if (base64.length > MAX_PUSH_BASE64) throw invalidArgument(", "Base64.decode("]);
    if (!ascending(at) || count(reader.text, "Base64.decode(") !== 1) {
      fail("large-sends", "pushBodyArg does not refuse an overlong base64 before it decodes it");
    }
  }
  for (const name of ["attachmentStreamPush", "textAttachmentStreamPush"]) {
    const m = plugin.body(`fun ${name}(call: PluginCall)`);
    if (m.error) continue;
    if (count(m.text, "val bytes = pushBodyArg(call.data)") !== 1 || m.text.includes("Base64")) {
      fail("large-sends", `${name} does not read its bytes through pushBodyArg only`);
    }
  }
  // The DM whole-buffer prepare: held (bounded pool), measured, then decoded.
  const callText = call.error ? "" : call.text;
  if (count(callText, 'if (name == "e2ee_text_attachment_prepare" || name == "e2ee_attachment_prepare") holdFileBody(call)') !== 1) {
    fail("large-sends", "the DM prepare's body is not held for the bounded prepare pool");
  }
  const prepare = plugin.body("private fun attachmentPrepare(engine: E2eeEngine, call: PluginCall): String");
  if (prepare.error) fail("large-sends", prepare.error);
  else if (!ascending(positions(prepare.text, ["if (held.base64.length > MAX_PROTECTED_BASE64) {", "Base64.decode(", "engine.attachmentPrepare("]))) {
    fail("large-sends", "the DM prepare does not refuse an overlong base64 before it decodes it");
  }
  if (count(code, "Base64.decode(") !== 3) fail("large-sends", "something other than the two prepares and the push decodes base64");

  // Uploads: the literal false, never the page's value.
  for (const name of ["attachmentUploadLarge", "textAttachmentUploadLarge"]) {
    const m = plugin.body(`fun ${name}(call: PluginCall)`);
    if (m.error) continue;
    if (count(m.text, "allowDirect = false,") !== 1 || (m.text.match(/\ballowDirect/g) ?? []).length !== 1) {
      fail("large-sends", `${name} must pass the literal allowDirect = false and nothing else`);
    }
  }
}

function checkBaseline(root, pluginSource, { repo, useGit }, fail, notes) {
  let gitRoot = repo;
  if (useGit && !gitRoot) {
    const r = spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
    gitRoot = r.status === 0 ? r.stdout.trim() : null;
  }
  const base = useGit && gitRoot ? (p) => gitShow(gitRoot, `${CLIENT_PREFIX}${p}`) : () => null;
  const basePlugin = base(PLUGIN_REL);
  if (useGit && basePlugin === null) {
    notes.push(`${BASELINE_COMMIT.slice(0, 8)} is not readable here (shallow checkout?): compared with the pinned SHA-256 values`);
  } else if (useGit) {
    notes.push(`compared with git show ${BASELINE_COMMIT.slice(0, 8)} and the pinned SHA-256 values`);
  } else {
    notes.push("--no-git: compared with the pinned SHA-256 values");
  }

  // The set of manifests and network security configs is the baseline's.
  const now = walk(root, APP_SRC_REL).filter((rel) => /\/AndroidManifest\.xml$|network_security_config[^/]*\.xml$/.test(rel));
  for (const rel of now) {
    if (!BASELINE_FILES.includes(rel)) fail("baseline", `${rel} is new (not in ${BASELINE_COMMIT.slice(0, 8)})`);
  }
  for (const rel of BASELINE_FILES) {
    const path = join(root, rel);
    if (!existsSync(path)) {
      fail("baseline", `${rel} is missing`);
      continue;
    }
    const bytes = readFileSync(path);
    const was = basePlugin === null ? null : base(rel);
    if (was !== null) {
      if (!bytes.equals(was)) fail("baseline", `${rel} differs from ${BASELINE_COMMIT.slice(0, 8)}`);
      if (sha256(was) !== BASELINE_SHA256[rel]) fail("baseline", `the pinned SHA-256 of ${rel} is not the baseline's`);
    } else if (sha256(bytes) !== BASELINE_SHA256[rel]) {
      fail("baseline", `${rel} differs from its pinned SHA-256`);
    }
  }

  // The pieces the Phase 4 send side changed: their new text, in both modes.
  const repinned = extractPieces(pluginSource, REPINNED);
  for (const name of Object.keys(REPINNED)) {
    const piece = repinned[name];
    if (piece.error) fail("baseline", `one-shot ${piece.error}`);
    else if (sha256(piece.text) !== REPINNED_SHA256[name]) {
      fail("baseline", `one-shot ${name} differs from its Phase 4 send pin (REPINNED_SHA256)`);
    }
  }

  const pieces = extractPieces(pluginSource);
  const basePieces = basePlugin === null ? null : extractPieces(basePlugin.toString("utf8"));
  for (const name of Object.keys(PIECES)) {
    const piece = pieces[name];
    if (piece.error) {
      fail("baseline", `one-shot ${piece.error}`);
      continue;
    }
    const key = `piece:${name}`;
    if (basePieces !== null) {
      const was = basePieces[name];
      if (was.error) fail("baseline", `the baseline's ${was.error}`);
      else {
        if (piece.text !== was.text) fail("baseline", `one-shot ${name} differs from ${BASELINE_COMMIT.slice(0, 8)}`);
        if (sha256(was.text) !== BASELINE_SHA256[key]) fail("baseline", `the pinned SHA-256 of ${name} is not the baseline's`);
      }
    } else if (sha256(piece.text) !== BASELINE_SHA256[key]) {
      fail("baseline", `one-shot ${name} differs from its pinned SHA-256`);
    }
  }
}

function usage(message) {
  if (message) console.error(`${TAG} ${message}`);
  console.error("usage: node check-android-e2ee-fetch.mjs [--root <client-root>] [--repo <repo-root>] [--no-git]");
  process.exit(2);
}

function main(argv) {
  let root = dirname(dirname(fileURLToPath(import.meta.url)));
  let repo = null;
  let useGit = true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--root" || arg === "--repo") {
      const value = argv[++i];
      if (!value) usage(`${arg} needs a value`);
      if (arg === "--root") root = resolve(value);
      else repo = resolve(value);
    } else if (arg === "--no-git") {
      useGit = false;
    } else if (arg === "-h" || arg === "--help") {
      usage();
    } else {
      usage(`unknown argument ${JSON.stringify(arg)}`);
    }
  }
  console.log(`${TAG} client root ${root}`);
  const { failures, notes } = checkAndroidE2eeFetch(root, { repo, useGit });
  for (const note of notes) console.log(`${TAG} ${note}`);
  if (failures.length > 0) {
    for (const failure of failures) console.error(`${TAG} FAIL: ${failure}`);
    console.error(`${TAG} FAILED: ${failures.length} check(s)`);
    process.exit(1);
  }
  console.log(`${TAG} OK: pin, allowDirect, confirmed, progress sink, threads, saves, metered, large sends and baseline files`);
}

// Run only as a CLI; the test imports the checks.
function invokedDirectly() {
  try {
    return realpathSync(resolve(process.argv[1] ?? "")) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (invokedDirectly()) main(process.argv.slice(2));
