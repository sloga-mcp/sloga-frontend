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
 *     each chunked download reads it once through that reader.
 *  5. The progress sink returns at once and never reaches the engine: the
 *     relay class does nothing but hand the event to emitAttachmentProgress,
 *     which only builds the payload and posts it. A sink that called the
 *     engine, wipe or restore would deadlock: the download that called the
 *     sink holds the core's transfer slot, and wipe and restore wait for it.
 *  6. The four methods are `@PluginMethod`s off main: the two downloads and
 *     the ack flush on their own pool, the cancel on the plugin executor, and
 *     the channel download refused on the legacy bridge.
 *  7. Every AndroidManifest.xml and network security config under
 *     android/app/src, and the one-shot `attachmentFetch` with the helpers it
 *     runs on (MAX_ATTACHMENT_CIPHERTEXT, openAutumn, readBounded), are
 *     byte-identical to BASELINE_COMMIT (origin/main when this slice began).
 *     Read with `git show <commit>:<path>` when that commit is in the
 *     checkout; a shallow checkout (CI) does not have it, and then the
 *     SHA-256 values pinned in BASELINE_SHA256 are used. When git can read the
 *     commit, the pinned values must equal it too (the test checks the same).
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
  "piece:attachmentFetch": "231a080c5e3c377cdadae1ebfb29e89e753ab03a711c0f5a0db68daf43f08c93",
  "piece:MAX_ATTACHMENT_CIPHERTEXT": "855665fd2b8655191fc941d4079107e9f08a71d8484584af5f74ff6aab0d318f",
  "piece:openAutumn": "8bbd558e1d4741311d715f2f87a88d5302e0c3ce00b6ef11f5df3ef9694a0b11",
  "piece:readBounded": "2dbf13f26c5a05bcf9e346ff9d09a94b31f80e4501546c2e091b63a99b84ab4c",
};

/** The baseline files: every manifest and network security config. */
export const BASELINE_FILES = Object.keys(BASELINE_SHA256).filter((k) => !k.startsWith("piece:"));

/** Each one-shot piece: the declaration it starts at, and whether it has a body. */
export const PIECES = {
  attachmentFetch: { start: "    @PluginMethod\n    fun attachmentFetch(call: PluginCall) {", body: true },
  MAX_ATTACHMENT_CIPHERTEXT: { start: "private const val MAX_ATTACHMENT_CIPHERTEXT: Long =", body: false },
  openAutumn: { start: "    private fun openAutumn(url: String): HttpURLConnection {", body: true },
  readBounded: { start: "    private fun readBounded(input: java.io.InputStream, max: Long): ByteArray {", body: true },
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
export function extractPieces(source) {
  const masked = lex(source, true);
  const pieces = {};
  for (const [name, { start, body }] of Object.entries(PIECES)) {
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

  // ---- 5. the progress sink returns at once and never reaches the engine ----
  checkSink(plugin, fail);

  // ---- 6. the four methods: plugin methods, off main ----
  checkMethods(plugin, fail);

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
  if (count(code, "AttachmentProgressRelay()") !== 2) {
    fail("sink", "AttachmentProgressRelay is built somewhere other than the two downloads");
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
      "notifyListeners(ATTACHMENT_PROGRESS_EVENT, payload)",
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
    if (runner !== "run(call) {" && (/\brun\(call\)/.test(m.text) || m.text.includes("executor"))) {
      fail("threads", `${name} uses the plugin executor`);
    }
  }
  const channel = plugin.body("fun textAttachmentFetchChunked(call: PluginCall)");
  if (!channel.error) {
    const guard = "if (!MessageHandler.usingWebMessageListener) {";
    const g = channel.text.indexOf(guard);
    if (g < 0 || channel.text.slice(1, g).trim() !== "") {
      fail("threads", "textAttachmentFetchChunked does not open with the legacy-bridge refusal");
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
  console.log(`${TAG} OK: pin, allowDirect, progress sink, threads and baseline files`);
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
