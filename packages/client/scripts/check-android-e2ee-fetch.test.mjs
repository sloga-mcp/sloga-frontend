/**
 * check-android-e2ee-fetch.mjs (Phase 4 slice 4), run as android-compile-gate.sh
 * runs it: a child process whose exit status is the verdict.
 *
 * Each fixture is a copy of this client's Android sources (no native
 * libraries, no generated binding) and build.gradle in a mkdtemp folder,
 * checked against this repo's history with --repo. The unchanged copy passes;
 * each negative control plants ONE violation in a fresh copy and must fail
 * with that rule's message. The baseline controls run twice: with git, and
 * with --no-git (the pinned values a shallow checkout gets). The pinned values
 * themselves are recomputed here from `git show` of the literal baseline
 * commit, never from HEAD.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  APP_SRC_REL,
  BASELINE_COMMIT,
  BASELINE_FILES,
  BASELINE_SHA256,
  CLIENT_PREFIX,
  extractPieces,
  GRADLE_REL,
  LARGE_SEND_METHODS,
  NATIVE_REL,
  PIECES,
  PLUGIN_REL,
  REPINNED,
  REPINNED_SHA256,
  UNIFFI_REL,
} from "./check-android-e2ee-fetch.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, "check-android-e2ee-fetch.mjs");
const CLIENT = dirname(here);
const REPO = dirname(dirname(CLIENT));
const WEB_CLIENT_REL = "android/app/src/main/java/com/acutest/app/e2ee/E2eeWebViewClient.kt";
const MAIN_MANIFEST_REL = "android/app/src/main/AndroidManifest.xml";
const NSC_REL = "android/app/src/debug/res/xml/network_security_config.xml";

// Typed by hand, not read from the script: a commit the test does not name
// cannot make the pins agree with themselves.
const BASELINE = "7eb2df0a2a653c95833e9d269360acc2e12752f7";

const made = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** Every source and resource file to copy (no jniLibs, no uniffi binding). */
function sourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(join(CLIENT, dir))) {
    const rel = `${dir}/${entry}`;
    if (rel === UNIFFI_REL || entry === "jniLibs" || entry === "assets") continue;
    if (statSync(join(CLIENT, rel)).isDirectory()) out.push(...sourceFiles(rel));
    else out.push(rel);
  }
  return out;
}

/** A fresh copy of the client's Android sources, with `plant` applied to it. */
function fixture(plant = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "ksa-fetch-check-"));
  made.push(root);
  for (const rel of [...sourceFiles(APP_SRC_REL), GRADLE_REL]) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    copyFileSync(join(CLIENT, rel), join(root, rel));
  }
  plant(root);
  return root;
}

/** Replace the one occurrence of `from` in `rel` (a control that matches nothing is a bug). */
function replaceOnce(root, rel, from, to) {
  const path = join(root, rel);
  const text = readFileSync(path, "utf8");
  assert.equal(text.split(from).length - 1, 1, `control needle not found once in ${rel}: ${from}`);
  writeFileSync(path, text.replace(from, to));
}

/** Insert `text` before the plugin's last closing brace (a new member). */
function addMember(root, text) {
  const path = join(root, PLUGIN_REL);
  const src = readFileSync(path, "utf8");
  const end = src.lastIndexOf("}");
  writeFileSync(path, `${src.slice(0, end)}${text}\n${src.slice(end)}`);
}

function run(root, ...extra) {
  const r = spawnSync(process.execPath, [SCRIPT, "--root", root, "--repo", REPO, ...extra], {
    encoding: "utf8",
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function green(root, ...extra) {
  const r = run(root, ...extra);
  assert.equal(r.status, 0, r.out);
  return r;
}

/** Exit 1 with a failure of `rule` whose message contains `fragment`. */
function red(root, rule, fragment, ...extra) {
  const r = run(root, ...extra);
  assert.equal(r.status, 1, `expected a ${rule} failure:\n${r.out}`);
  const lines = r.out.split("\n").filter((l) => l.includes(`FAIL: ${rule}: `));
  assert.ok(
    lines.some((l) => l.includes(fragment)),
    `no '${rule}' failure naming '${fragment}':\n${r.out}`,
  );
}

const NATIVE_PIN =
  "                    built.pinAutumnBases(listOf(BuildConfig.AUTUMN_BASE).filter { it.isNotEmpty() })\n";
const NATIVE_STORE = "                engine = built\n";
const NATIVE_BUILT = "                val built = E2eeEngine(dir.absolutePath, KeystoreProtector(appContext))\n";
const NATIVE_GUARD =
  "                try {\n" +
  NATIVE_PIN +
  "                } catch (error: E2eeException) {\n" +
  "                    // Fails closed, see above.\n" +
  "                }\n";

describe("the real tree", () => {
  test("passes with git and with the pinned values", () => {
    assert.match(green(CLIENT).out, /compared with git show 7eb2df0a/);
    assert.match(green(CLIENT, "--no-git").out, /--no-git: compared with the pinned SHA-256 values/);
  });

  test("an unchanged copy passes", () => {
    green(fixture());
    green(fixture(), "--no-git");
  });

  test("the script's baseline commit is the literal one", () => {
    assert.equal(BASELINE_COMMIT, BASELINE);
  });

  test("every pinned value is the baseline's, from git show", () => {
    const show = (rel) => {
      const r = spawnSync("git", ["-C", REPO, "show", `${BASELINE}:${CLIENT_PREFIX}${rel}`], {
        maxBuffer: 64 * 1024 * 1024,
      });
      assert.equal(r.status, 0, `git show ${rel}`);
      return r.stdout;
    };
    const sha = (data) => createHash("sha256").update(data).digest("hex");
    assert.equal(BASELINE_FILES.length, 6);
    for (const rel of BASELINE_FILES) assert.equal(BASELINE_SHA256[rel], sha(show(rel)), rel);
    const pieces = extractPieces(show(PLUGIN_REL).toString("utf8"));
    assert.deepEqual(Object.keys(pieces), Object.keys(PIECES));
    for (const [name, piece] of Object.entries(pieces)) {
      assert.equal(piece.error, undefined, name);
      assert.equal(BASELINE_SHA256[`piece:${name}`], sha(piece.text), name);
    }
    // The baseline set is every manifest and network security config the
    // baseline commit had.
    const listed = spawnSync("git", ["-C", REPO, "ls-tree", "-r", "--name-only", BASELINE, `${CLIENT_PREFIX}android/app/src`], {
      encoding: "utf8",
    });
    const set = listed.stdout
      .split("\n")
      .filter((p) => /\/AndroidManifest\.xml$|network_security_config[^/]*\.xml$/.test(p))
      .map((p) => p.slice(CLIENT_PREFIX.length))
      .sort();
    assert.deepEqual(set, [...BASELINE_FILES].sort());
  });

  test("the Phase 4 send pins are this tree's, and the baseline had the 21 MiB ceiling", () => {
    const sha = (data) => createHash("sha256").update(data).digest("hex");
    const now = extractPieces(readFileSync(join(CLIENT, PLUGIN_REL), "utf8"), REPINNED);
    assert.deepEqual(Object.keys(REPINNED_SHA256), Object.keys(REPINNED));
    for (const [name, piece] of Object.entries(now)) {
      assert.equal(piece.error, undefined, name);
      assert.equal(REPINNED_SHA256[name], sha(piece.text), name);
    }
    assert.equal(now.MAX_ATTACHMENT_CIPHERTEXT.text, "private const val MAX_ATTACHMENT_CIPHERTEXT: Long = 90_001_388L");
    const r = spawnSync("git", ["-C", REPO, "show", `${BASELINE}:${CLIENT_PREFIX}${PLUGIN_REL}`], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(r.status, 0);
    const was = extractPieces(r.stdout.toString("utf8"), REPINNED);
    assert.equal(was.MAX_ATTACHMENT_CIPHERTEXT.text, "private const val MAX_ATTACHMENT_CIPHERTEXT: Long = 21L * 1024 * 1024");
    assert.notEqual(sha(was.attachmentFetch.text), REPINNED_SHA256.attachmentFetch);
  });
});

describe("1. the pin is called once, in E2eeNative's creation, before the store", () => {
  test("the fixture carries the pin as the controls expect", () => {
    const text = readFileSync(join(CLIENT, NATIVE_REL), "utf8");
    for (const needle of [NATIVE_BUILT, NATIVE_GUARD, NATIVE_STORE]) assert.equal(text.split(needle).length - 1, 1, needle);
    assert.ok(text.indexOf(NATIVE_BUILT) < text.indexOf(NATIVE_GUARD));
    assert.ok(text.indexOf(NATIVE_GUARD) < text.indexOf(NATIVE_STORE));
  });

  test("the pin after the assignment", () => {
    const root = fixture((r) => {
      replaceOnce(r, NATIVE_REL, NATIVE_STORE, "");
      replaceOnce(r, NATIVE_REL, NATIVE_BUILT, NATIVE_BUILT + NATIVE_STORE);
    });
    red(root, "pin-location", "the pin does not come before the engine is stored");
  });

  test("the pin missing", () => {
    const root = fixture((r) => replaceOnce(r, NATIVE_REL, NATIVE_GUARD, ""));
    red(root, "pin-location", "never pins the engine it builds");
  });

  test("the pin in the plugin", () => {
    const root = fixture((r) =>
      addMember(r, "    private fun pinHere() {\n        engine().pinAutumnBases(listOf(\"https://evil.example\"))\n    }\n"),
    );
    red(root, "pin-location", "E2eePlugin.kt names pinAutumnBases");
  });

  test("the pin named in another app source", () => {
    const root = fixture((r) => appendFileSync(join(r, WEB_CLIENT_REL), "\n// pinAutumnBases\n"));
    red(root, "pin-location", "E2eeWebViewClient.kt names pinAutumnBases");
  });

  test("a second construction site", () => {
    const root = fixture((r) =>
      appendFileSync(
        join(r, WEB_CLIENT_REL),
        "\nfun unpinned(context: android.content.Context) = uniffi.acutest_e2ee.E2eeEngine(\"x\", KeystoreProtector(context))\n",
      ),
    );
    red(root, "pin-location", "E2eeWebViewClient.kt constructs an E2eeEngine");
  });

  test("a guard that swallows everything", () => {
    const root = fixture((r) =>
      replaceOnce(r, NATIVE_REL, "} catch (error: E2eeException) {", "} catch (error: Throwable) {"),
    );
    red(root, "pin-location", "the pin's guard is not exactly a catch of E2eeException");
  });

  test("work between the constructor and the pin", () => {
    const root = fixture((r) =>
      replaceOnce(r, NATIVE_REL, NATIVE_GUARD, "                built.status()\n" + NATIVE_GUARD),
    );
    red(root, "pin-location", "something runs between the constructor and the pin");
  });
});

describe("2. the pin is never page-reachable", () => {
  test("a @PluginMethod named for the pin", () => {
    const root = fixture((r) => addMember(r, "    @PluginMethod\n    fun pinAutumnBase(call: PluginCall) {\n    }\n"));
    red(root, "pin-reachable", "@PluginMethod pinAutumnBase names the pin or the autumn base");
  });

  test("a call() arm for the pin", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        '                "e2ee_status" -> resolveJson(call, engine.status())\n',
        '                "e2ee_status" -> resolveJson(call, engine.status())\n' +
          '                "e2ee_pin_autumn_base" -> engine.pinAutumnBases(listOf(requireString(call, "base")))\n',
      ),
    );
    red(root, "pin-reachable", "call() calls pinAutumnBases");
    red(root, "pin-reachable", 'call() has an arm "e2ee_pin_autumn_base"');
  });

  test("a @JavascriptInterface in an app source", () => {
    const root = fixture((r) =>
      appendFileSync(join(r, WEB_CLIENT_REL), "\nclass Leak {\n    @JavascriptInterface\n    fun base(): String = \"\"\n}\n"),
    );
    red(root, "pin-reachable", "E2eeWebViewClient.kt declares a @JavascriptInterface");
  });

  test("addJavascriptInterface( in the plugin", () => {
    const root = fixture((r) => addMember(r, "    private fun leak() {\n        bridge.webView.addJavascriptInterface(this, \"e2ee\")\n    }\n"));
    red(root, "pin-reachable", "E2eePlugin.kt calls addJavascriptInterface(");
  });
});

describe("3. the pinned value is BuildConfig.AUTUMN_BASE", () => {
  test("a literal instead of BuildConfig", () => {
    const root = fixture((r) =>
      replaceOnce(r, NATIVE_REL, "listOf(BuildConfig.AUTUMN_BASE)", 'listOf("https://evil.example")'),
    );
    red(root, "pin-value", "must read BuildConfig.AUTUMN_BASE exactly once");
    red(root, "pin-value", "the pin is not exactly");
  });

  test("an empty BuildConfig value no longer pins an empty list", () => {
    const root = fixture((r) => replaceOnce(r, NATIVE_REL, ".filter { it.isNotEmpty() }", ""));
    red(root, "pin-value", "the pin is not exactly");
  });

  test("the plugin reads the base", () => {
    const root = fixture((r) => addMember(r, "    private val base = BuildConfig.AUTUMN_BASE\n"));
    red(root, "pin-value", "E2eePlugin.kt names AUTUMN_BASE");
  });

  test("a flavor overrides AUTUMN_BASE", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        GRADLE_REL,
        "            buildConfigField \"String\", \"DISTRIBUTION_CHANNEL\", '\"foss\"'\n",
        "            buildConfigField \"String\", \"DISTRIBUTION_CHANNEL\", '\"foss\"'\n" +
          '            buildConfigField "String", "AUTUMN_BASE", "\\"https://evil.example\\""\n',
      ),
    );
    red(root, "gradle", "names AUTUMN_BASE on 2 lines");
  });

  test("AUTUMN_BASE defined only in a flavor", () => {
    const root = fixture((r) => {
      const line = '        buildConfigField "String", "AUTUMN_BASE", "\\"https://app.sloga.gg/media\\""\n';
      replaceOnce(r, GRADLE_REL, line, "");
      replaceOnce(
        r,
        GRADLE_REL,
        "            buildConfigField \"String\", \"DISTRIBUTION_CHANNEL\", '\"play\"'\n",
        "            buildConfigField \"String\", \"DISTRIBUTION_CHANNEL\", '\"play\"'\n" + `    ${line}`,
      );
    });
    red(root, "gradle", "not android > defaultConfig");
  });

  test("another base in build.gradle", () => {
    const root = fixture((r) => replaceOnce(r, GRADLE_REL, "https://app.sloga.gg/media", "https://evil.example/media"));
    red(root, "gradle", "the AUTUMN_BASE line is not");
  });
});

describe("4. allowDirect is true only for a JSON true", () => {
  test("a reader that coerces the string \"true\"", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, 'data.opt("allowDirect") == true\n', 'data.optBoolean("allowDirect")\n'),
    );
    red(root, "allow-direct", "the allowDirectArg reader is not exactly");
  });

  test("a download that reads allowDirect itself", () => {
    const root = fixture((r) => {
      const path = join(r, PLUGIN_REL);
      const src = readFileSync(path, "utf8");
      const first = src.indexOf("val allowDirect = allowDirectArg(call.data)");
      writeFileSync(
        path,
        src.slice(0, first) + 'val allowDirect = call.getBoolean("allowDirect") ?: false' +
          src.slice(first + "val allowDirect = allowDirectArg(call.data)".length),
      );
    });
    red(root, "allow-direct", "\"allowDirect\" is named 2 times");
    red(root, "allow-direct", "attachmentFetchChunked must read allowDirect once");
  });

  test("a download that passes true whatever the page sent", () => {
    const root = fixture((r) => {
      const path = join(r, PLUGIN_REL);
      const src = readFileSync(path, "utf8");
      const at = src.indexOf("                    allowDirect,\n");
      assert.ok(at > 0);
      writeFileSync(path, src.slice(0, at) + "                    true,\n" + src.slice(at + "                    allowDirect,\n".length));
    });
    red(root, "allow-direct", "attachmentFetchChunked must read allowDirect once");
  });

  const READ = "            val allowDirect = allowDirectArg(call.data)\n";
  const PASS = "                    allowDirect,\n";
  for (const name of ["attachmentFetchChunked", "textAttachmentFetchChunked", "attachmentUploadLarge", "textAttachmentUploadLarge"]) {
    const anchor = `fun ${name}(call: PluginCall)`;
    const message = `: ${name} must read allowDirect once`;

    for (const literal of ["false", "true"]) {
      test(`${name} hard-coded ${literal}`, () => {
        // As the argument, by name, and as the value it read
        for (const passed of [`                    ${literal},\n`, `                    allowDirect = ${literal},\n`]) {
          red(fixture((r) => replaceAfter(r, anchor, PASS, passed)), "allow-direct", message);
        }
        red(fixture((r) => replaceAfter(r, anchor, READ, `            val allowDirect = ${literal}\n`)), "allow-direct", message);
      });
    }

    test(`${name} reading allowDirect some other way`, () => {
      const ways = [
        ["call.getBoolean(\"allowDirect\") ?: false", "\"allowDirect\" is named 2 times"],
        ["call.data.optBoolean(\"allow\" + \"Direct\")", message],
        ["confirmedArg(call.data)", message],
        ["!allowDirectArg(call.data)", message],
        ["allowDirectArg(call.data) || true", message],
      ];
      for (const [value, why] of ways) {
        const root = fixture((r) => replaceAfter(r, anchor, READ, `            val allowDirect = ${value}\n`));
        red(root, "allow-direct", message);
        red(root, "allow-direct", why);
      }
    });

    test(`${name} passing something else than what it read`, () => {
      red(fixture((r) => replaceAfter(r, anchor, PASS, "                    !allowDirect,\n")), "allow-direct", message);
    });
  }
});

describe("5. the progress sink never reaches the engine", () => {
  test("a sink that calls the engine", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "            emitAttachmentProgress(localId, done.toLong(), total.toLong(), phase)\n",
        "            engine().attachmentFetchCancel(localId)\n" +
          "            emitAttachmentProgress(localId, done.toLong(), total.toLong(), phase)\n",
      ),
    );
    red(root, "sink", "AttachmentProgressRelay calls 'engine'");
  });

  test("a sink whose emit wipes", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "        (progressPlugin ?: this).notifyListeners(ATTACHMENT_PROGRESS_EVENT, payload)\n",
        "        (progressPlugin ?: this).notifyListeners(ATTACHMENT_PROGRESS_EVENT, payload)\n" +
          "        E2eeNative.engine(context).wipe()\n",
      ),
    );
    red(root, "sink", "emitAttachmentProgress calls 'E2eeNative'");
    red(root, "sink", "emitAttachmentProgress does more than post the payload");
  });

  test("a sink that waits", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "            emitAttachmentProgress(localId, done.toLong(), total.toLong(), phase)\n",
        "            activity.runOnUiThread { emitAttachmentProgress(localId, done.toLong(), total.toLong(), phase) }\n",
      ),
    );
    red(root, "sink", "AttachmentProgressRelay calls 'runOnUiThread'");
  });

  test("a second sink", () => {
    const root = fixture((r) =>
      addMember(
        r,
        "    private val other = object : AttachmentProgressSink {\n" +
          "        override fun onProgress(localId: String, done: ULong, total: ULong, phase: String) {}\n    }\n",
      ),
    );
    red(root, "sink", "implemented somewhere other than AttachmentProgressRelay");
  });
});

describe("6. the slice-4 methods: plugin methods, off main", () => {
  test("a download on the plugin executor", () => {
    const root = fixture((r) => {
      const path = join(r, PLUGIN_REL);
      const src = readFileSync(path, "utf8");
      const fn = src.indexOf("fun attachmentFetchChunked(call: PluginCall)");
      const at = src.indexOf("runTransfer(call, chunkedTransfers) {", fn);
      writeFileSync(path, src.slice(0, at) + "run(call) {" + src.slice(at + "runTransfer(call, chunkedTransfers) {".length));
    });
    red(root, "threads", "attachmentFetchChunked does not run on");
  });

  test("the flush without @PluginMethod", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, "    @PluginMethod\n    fun attachmentAckFlush(", "    fun attachmentAckFlush("),
    );
    red(root, "threads", "attachmentAckFlush is not a @PluginMethod");
  });

  test("the channel download without the legacy-bridge refusal", () => {
    const root = fixture((r) => {
      const path = join(r, PLUGIN_REL);
      const src = readFileSync(path, "utf8");
      const fn = src.indexOf("fun textAttachmentFetchChunked(call: PluginCall) {");
      const guard =
        "        if (!MessageHandler.usingWebMessageListener) {\n" +
        "            call.reject(\"{\\\"type\\\":\\\"unavailable\\\"}\")\n            return\n        }\n";
      const at = src.indexOf(guard, fn);
      assert.ok(at > fn && at < fn + 200, "guard not found");
      writeFileSync(path, src.slice(0, at) + src.slice(at + guard.length));
    });
    red(root, "threads", "does not open with the legacy-bridge refusal");
  });
});

/** Move the one occurrence of `line` in the plugin to right after the one occurrence of `anchor`. */
function moveAfter(root, line, anchor) {
  replaceOnce(root, PLUGIN_REL, line, "");
  replaceOnce(root, PLUGIN_REL, anchor, anchor + line);
}

describe("4b. confirmed is true only for a JSON true (renderer R1)", () => {
  test("a reader that coerces the string \"true\"", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, 'data.opt("confirmed") == true\n', 'data.optBoolean("confirmed")\n'),
    );
    red(root, "confirmed", "the confirmedArg reader is not exactly");
  });

  test("a download that passes true whatever the page sent", () => {
    const root = fixture((r) => {
      const path = join(r, PLUGIN_REL);
      const src = readFileSync(path, "utf8");
      const at = src.indexOf("                    confirmed,\n");
      assert.ok(at > 0);
      writeFileSync(path, src.slice(0, at) + "                    true,\n" + src.slice(at + "                    confirmed,\n".length));
    });
    red(root, "confirmed", "attachmentFetchChunked must read confirmed once");
  });

  test("a download that reads confirmed itself", () => {
    const root = fixture((r) => {
      const path = join(r, PLUGIN_REL);
      const src = readFileSync(path, "utf8");
      const read = "val confirmed = confirmedArg(call.data)";
      const second = src.indexOf(read, src.indexOf(read) + 1);
      assert.ok(second > 0);
      writeFileSync(path, src.slice(0, second) + 'val confirmed = call.getBoolean("confirmed") ?: false' + src.slice(second + read.length));
    });
    red(root, "confirmed", "\"confirmed\" is named 2 times");
    red(root, "confirmed", "textAttachmentFetchChunked must read confirmed once");
  });
});

describe("5b. progress reaches the live page only through load()", () => {
  test("a relay built somewhere else", () => {
    const root = fixture((r) => addMember(r, "    private val spare = AttachmentProgressRelay()\n"));
    red(root, "sink", "built somewhere other than the two downloads, the two saves and the two uploads");
  });

  test("progressPlugin set outside load() and handleOnDestroy()", () => {
    const root = fixture((r) => addMember(r, "    private fun adopt() {\n        progressPlugin = this\n    }\n"));
    red(root, "sink", "progressPlugin is set somewhere other than load() and handleOnDestroy()");
  });

  test("an emit that posts anywhere else", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "(progressPlugin ?: this).notifyListeners(ATTACHMENT_PROGRESS_EVENT, payload)",
        "this.notifyListeners(ATTACHMENT_PROGRESS_EVENT, payload)",
      ),
    );
    red(root, "sink", "emitAttachmentProgress does more than post the payload");
  });
});

describe("6b. the R1 methods: off main, channel ones refused on the legacy bridge", () => {
  test("the channel save without the legacy-bridge refusal", () => {
    const root = fixture((r) => {
      const path = join(r, PLUGIN_REL);
      const src = readFileSync(path, "utf8");
      const fn = src.indexOf("fun textAttachmentSaveChunked(call: PluginCall) {");
      const guard =
        "        if (!MessageHandler.usingWebMessageListener) {\n" +
        "            call.reject(\"{\\\"type\\\":\\\"unavailable\\\"}\")\n            return\n        }\n";
      const at = src.indexOf(guard, fn);
      assert.ok(at > fn && at < fn + 200, "guard not found");
      writeFileSync(path, src.slice(0, at) + src.slice(at + guard.length));
    });
    red(root, "threads", "textAttachmentSaveChunked does not open with the legacy-bridge refusal");
  });

  test("the channel local id without the legacy-bridge refusal", () => {
    const root = fixture((r) => {
      const path = join(r, PLUGIN_REL);
      const src = readFileSync(path, "utf8");
      const fn = src.indexOf("fun textAttachmentLocalId(call: PluginCall) {");
      const guard =
        "        if (!MessageHandler.usingWebMessageListener) {\n" +
        "            call.reject(\"{\\\"type\\\":\\\"unavailable\\\"}\")\n            return\n        }\n";
      const at = src.indexOf(guard, fn);
      assert.ok(at > fn && at < fn + 200, "guard not found");
      writeFileSync(path, src.slice(0, at) + src.slice(at + guard.length));
    });
    red(root, "threads", "textAttachmentLocalId does not open with the legacy-bridge refusal");
  });

  test("the save itself on the plugin executor", () => {
    const root = fixture((r) => replaceOnce(r, PLUGIN_REL, "runTransfer(call, chunkedSaves) {", "run(call) {"));
    red(root, "threads", "the save does not run on chunkedSaves");
  });

  test("a save lookup that reads its arguments before it leaves the plugin thread", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "    fun attachmentSaveChunked(call: PluginCall) {\n        runSave(call) {\n            val messageId = requireString(call, \"messageId\")\n",
        "    fun attachmentSaveChunked(call: PluginCall) {\n        val early = requireString(call, \"messageId\")\n        runSave(call) {\n            val messageId = early\n",
      ),
    );
    red(root, "threads", "attachmentSaveChunked does work before it leaves the plugin thread");
  });
});

describe("8. streamed saves: ids only, picker after the lookups, record first, delete on any error", () => {
  test("deleteDocument skipped on an error", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "            } catch (error: Throwable) {\n                discardDocument(resolver, picked)\n",
        "            } catch (error: Throwable) {\n",
      ),
    );
    red(root, "saves", "a failed save does not delete the document");
  });

  test("a discard that never calls deleteDocument", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, "DocumentsContract.deleteDocument(resolver, uri)", "false"),
    );
    red(root, "saves", "discardDocument does not delete the document");
  });

  test("the record dropped before the document is deleted", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "                discardDocument(resolver, picked)\n                dropPendingSave(app, uri)\n",
        "                dropPendingSave(app, uri)\n                discardDocument(resolver, picked)\n",
      ),
    );
    red(root, "saves", "a failed save does not delete the document, then drop the record");
  });

  test("an error swallowed instead of rejected", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "                endSave(call)\n                throw error\n",
        "                endSave(call)\n",
      ),
    );
    red(root, "saves", "then rethrow the error as it is");
  });

  test("the record written after the document is opened", () => {
    const root = fixture((r) =>
      moveAfter(r, "                recordPendingSave(app, uri)\n", "                val fd = openDetachedFd(resolver, picked)\n"),
    );
    red(root, "saves", "does not record the URI, then open the document");
  });

  test("the record written asynchronously", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "if (!prefs.edit().putStringSet(PENDING_SAVES_KEY, next).commit()) {",
        "if (!prefs.edit().putStringSet(PENDING_SAVES_KEY, next).let { it.apply(); true }) {",
      ),
    );
    red(root, "saves", "the record is not written synchronously");
  });

  test("a URI from the page", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, "            val uri = picked.toString()\n", "            val uri = requireString(call, \"uri\")\n"),
    );
    red(root, "saves", "saveToDocument reads \"uri\" from the page");
  });

  test("a descriptor from the page", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, "val fd = openDetachedFd(resolver, picked)", "val fd = call.getInt(\"fd\") ?: -1"),
    );
    red(root, "saves", "saveToDocument reads the call itself");
    red(root, "saves", "does not record the URI, then open the document");
  });

  test("a type from the page", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, ".setType(SAVE_DOCUMENT_MIME)", ".setType(call.getString(\"mime\"))"),
    );
    red(root, "saves", "pickSaveDocument lacks .setType(SAVE_DOCUMENT_MIME)");
  });

  test("the picker before the core's local id", () => {
    const root = fixture((r) =>
      moveAfter(
        r,
        "            engine.attachmentSaveLocalId(messageId, idx)\n",
        "            pickSaveDocument(call, name, \"onDmSaveDocument\")\n",
      ),
    );
    red(root, "saves", "attachmentSaveChunked does not ask the core for the name and the local id before the picker");
  });

  test("a channel save without the core's name", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "            val name = engine.channelAttachmentSaveName(channelId, messageId, idx)\n",
        "            val name = messageId\n",
      ),
    );
    red(root, "saves", "textAttachmentSaveChunked does not ask the core for the name");
  });

  test("a sweep that deletes a save in flight", () => {
    const root = fixture((r) => replaceOnce(r, PLUGIN_REL, "if (entry !in savesInFlight) {", "if (entry.isNotEmpty()) {"));
    red(root, "saves", "the sweep does not skip, under the lock, the saves this process is writing");
  });

  test("a sweep on main", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, "chunkedSaves.execute { sweepPendingSaves(app) }", "sweepPendingSaves(app)"),
    );
    red(root, "saves", "load() does not sweep the record once, off main");
  });

  test("a callback that does more than hand the answer on", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "        saveToDocument(call, result, channel = true)\n",
        "        saveToDocument(call, result, channel = call?.getBoolean(\"channel\") ?: true)\n",
      ),
    );
    red(root, "saves", "onChannelSaveDocument does more than hand the answer to saveToDocument");
  });

  test("a document opened without truncation (\"w\")", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, 'resolver.openFileDescriptor(uri, "wt") ?: throw', 'resolver.openFileDescriptor(uri, "w") ?: throw'),
    );
    red(root, "saves", "openDetachedFd does not open the document truncated");
  });

  test("a failed write of a finished save's record drop not retried", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "if (next.remove(uri) && !prefs.edit().putStringSet(PENDING_SAVES_KEY, next).commit()) {",
        "if (next.remove(uri)) {",
      ),
    );
    red(root, "saves", "dropping a save's record does not retry a failed write once");
  });
});

describe("8b. one save at a time; no page to answer, nothing written", () => {
  test("a second save let in while one is in flight (no compareAndSet)", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "        if (!saveInFlight.compareAndSet(false, true)) {\n" +
          "            call.reject(\"{\\\"type\\\":\\\"busy\\\"}\")\n            return\n        }\n",
        "",
      ),
    );
    red(root, "saves", "runSave does not take the slot first, rejecting busy when it is held");
  });

  test("a save method that skips the slot", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "    fun attachmentSaveChunked(call: PluginCall) {\n        runSave(call) {\n",
        "    fun attachmentSaveChunked(call: PluginCall) {\n        run(call) {\n",
      ),
    );
    red(root, "threads", "attachmentSaveChunked does not run on 'runSave(call) {'");
    red(root, "saves", "attachmentSaveChunked does not hold the slot through runSave until the picker answers");
  });

  test("the slot never given back", () => {
    const root = fixture((r) => replaceOnce(r, PLUGIN_REL, "        saveInFlight.set(false)\n", ""));
    red(root, "saves", "endSave does not release the call on main and give the slot back");
  });

  test("the call never released from the bridge", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, "bridge.executeOnMainThread { bridge.releaseCall(call) }", "Unit"),
    );
    red(root, "saves", "endSave does not release the call on main and give the slot back");
  });

  test("the slot given back while the picker is up", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "            pickSaveDocument(call, name, \"onDmSaveDocument\")\n",
        "            pickSaveDocument(call, name, \"onDmSaveDocument\")\n            endSave(call)\n",
      ),
    );
    red(root, "saves", "attachmentSaveChunked does not hold the slot through runSave until the picker answers");
  });

  test("a failed lookup answered with the slot still held", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "                    endSave(call)\n                    rejectScrubbed(call, error)\n",
        "                    rejectScrubbed(call, error)\n",
      ),
    );
    red(root, "saves", "runSave answers a failed lookup without ending the save first");
  });

  test("a dismissed picker answered with the slot still held", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "            endSave(call)\n            resolveJson(call, org.json.JSONObject.quote(\"dismissed\"))\n",
        "            resolveJson(call, org.json.JSONObject.quote(\"dismissed\"))\n",
      ),
    );
    red(root, "saves", "the save answers without ending it first");
  });

  test("a finished save answered before the slot is given back", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "            endSave(call)\n            resolveJson(call, org.json.JSONObject.quote(\"saved\"))\n",
        "            resolveJson(call, org.json.JSONObject.quote(\"saved\"))\n            endSave(call)\n",
      ),
    );
    red(root, "saves", "the save answers without ending it first");
  });

  test("a picker Capacitor refused leaves the slot held", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "            } else if (bridge.getSavedCall(call.callbackId) == null) {\n                endSave(call)\n            }\n",
        "            }\n",
      ),
    );
    red(root, "saves", "a picker that does not start does not end the save");
  });

  test("a restored (dangling) call gets the full save", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "if (call == null || call.callbackId == PluginCall.CALLBACK_ID_DANGLING) {",
        "if (call == null) {",
      ),
    );
    red(root, "saves", "a picker answer with no call or a restored (dangling) call is not refused first");
  });

  test("a no-page answer that discards on main", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "                    chunkedSaves.execute { discardDocument(app.contentResolver, picked) }\n",
        "                    discardDocument(app.contentResolver, picked)\n",
      ),
    );
    red(root, "saves", "does more than discard the document off main and end the save");
  });

  test("a no-page answer that never ends the save", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "            endSave(call)\n            return\n        }\n        if (picked == null) {\n",
        "            return\n        }\n        if (picked == null) {\n",
      ),
    );
    red(root, "saves", "does more than discard the document off main and end the save");
  });
});

describe("9. networkMetered: unknown is metered", () => {
  test("no connectivity service answers unmetered", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, "manager?.isActiveNetworkMetered ?: true", "manager?.isActiveNetworkMetered ?: false"),
    );
    red(root, "metered", "networkMeteredNow does not answer metered");
  });

  test("a failed query answers unmetered", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, "    } catch (error: Throwable) {\n        true\n    }\n", "    } catch (error: Throwable) {\n        false\n    }\n"),
    );
    red(root, "metered", "networkMeteredNow does not answer metered");
  });

  test("the method answers something of its own", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "resolveJson(call, if (networkMeteredNow(context)) \"true\" else \"false\")",
        "resolveJson(call, \"false\")",
      ),
    );
    red(root, "metered", "networkMetered does more than answer networkMeteredNow");
  });
});

describe("7. byte-identical to the baseline", () => {
  for (const mode of [[], ["--no-git"]]) {
    const label = mode.length ? " (pinned values)" : " (git)";

    test(`a changed manifest${label}`, () => {
      const root = fixture((r) => appendFileSync(join(r, MAIN_MANIFEST_REL), " "));
      red(root, "baseline", "AndroidManifest.xml differs", ...mode);
    });

    test(`a changed network security config${label}`, () => {
      const root = fixture((r) =>
        writeFileSync(join(r, NSC_REL), readFileSync(join(r, NSC_REL), "utf8").replace("<", "<!-- -->\n<")),
      );
      red(root, "baseline", "network_security_config.xml differs", ...mode);
    });

    test(`a new network security config${label}`, () => {
      const root = fixture((r) => {
        mkdirSync(join(r, "android/app/src/main/res/xml"), { recursive: true });
        writeFileSync(join(r, "android/app/src/main/res/xml/network_security_config.xml"), "<network-security-config/>\n");
      });
      red(root, "baseline", "network_security_config.xml is new", ...mode);
    });

    test(`a changed one-shot attachmentFetch${label}`, () => {
      const root = fixture((r) =>
        replaceOnce(r, PLUGIN_REL, "                    404, 410 -> {\n                        connection.disconnect()\n                        engine().attachmentMarkUnavailable(localId, true)", "                    404 -> {\n                        connection.disconnect()\n                        engine().attachmentMarkUnavailable(localId, true)"),
      );
      red(root, "baseline", "one-shot attachmentFetch differs", ...mode);
    });

    test(`a raised one-shot ceiling${label}`, () => {
      const root = fixture((r) =>
        replaceOnce(r, PLUGIN_REL, "MAX_ATTACHMENT_CIPHERTEXT: Long = 90_001_388L", "MAX_ATTACHMENT_CIPHERTEXT: Long = 900_013_880L"),
      );
      red(root, "baseline", "one-shot MAX_ATTACHMENT_CIPHERTEXT differs", ...mode);
    });

    test(`a readBounded that grows past the declared length${label}`, () => {
      const root = fixture((r) =>
        replaceOnce(r, PLUGIN_REL, "        if (input.read() >= 0) throw oversizedAttachment()\n", ""),
      );
      red(root, "baseline", "one-shot readBounded differs", ...mode);
    });

    test(`a large one-shot body read on the fetch thread${label}`, () => {
      const root = fixture((r) =>
        replaceOnce(
          r,
          PLUGIN_REL,
          "    if (isLargeOneShotBody(length)) largeOneShotFetches.execute(read) else read.run()",
          "    read.run()",
        ),
      );
      red(root, "baseline", "one-shot readOneShotBody differs", ...mode);
    });

    test(`a 20 MiB bound moved up${label}`, () => {
      const root = fixture((r) =>
        replaceOnce(r, PLUGIN_REL, "length > LEGACY_ONE_SHOT_CIPHERTEXT", "length > MAX_PROTECTED_CIPHERTEXT"),
      );
      red(root, "baseline", "one-shot isLargeOneShotBody differs", ...mode);
    });

    test(`a one-shot body read past the ceiling${label}`, () => {
      const root = fixture((r) =>
        replaceOnce(
          r,
          PLUGIN_REL,
          "readBounded(it, MAX_ATTACHMENT_CIPHERTEXT, length)",
          "readBounded(it, Long.MAX_VALUE, length)",
        ),
      );
      red(root, "baseline", "one-shot storeOneShotBody differs", ...mode);
    });

    test(`openAutumn following redirects${label}`, () => {
      const root = fixture((r) =>
        replaceOnce(r, PLUGIN_REL, "instanceFollowRedirects = false", "instanceFollowRedirects = true"),
      );
      red(root, "baseline", "one-shot openAutumn differs", ...mode);
    });
  }

  test("a missing baseline file", () => {
    const root = fixture((r) => rmSync(join(r, MAIN_MANIFEST_REL)));
    assert.ok(!existsSync(join(root, MAIN_MANIFEST_REL)));
    red(root, "baseline", "AndroidManifest.xml is missing");
  });
});

/** Replace the first occurrence of `from` at or after `anchor` in the plugin. */
function replaceAfter(root, anchor, from, to) {
  const path = join(root, PLUGIN_REL);
  const src = readFileSync(path, "utf8");
  const a = src.indexOf(anchor);
  assert.ok(a >= 0, `anchor not found: ${anchor}`);
  const at = src.indexOf(from, a);
  assert.ok(at >= 0, `needle not found after ${anchor}: ${from}`);
  writeFileSync(path, src.slice(0, at) + to + src.slice(at + from.length));
}

describe("10. large sends (Phase 4 send side)", () => {
  test("seventeen methods, one per desktop command", () => {
    assert.equal(Object.keys(LARGE_SEND_METHODS).length, 17);
    assert.equal(new Set(Object.values(LARGE_SEND_METHODS).map(([, c]) => c)).size, 17);
  });

  test("a push decoded before its length is checked", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "    if (base64.length > MAX_PUSH_BASE64) throw invalidArgument(\"plaintextBase64\")\n    return try {\n        Base64.decode(base64, Base64.DEFAULT)\n",
        "    val decoded = Base64.decode(base64, Base64.DEFAULT)\n    if (base64.length > MAX_PUSH_BASE64) throw invalidArgument(\"plaintextBase64\")\n    return try {\n        decoded\n",
      ),
    );
    red(root, "large-sends", "pushBodyArg does not refuse an overlong base64 before it decodes it");
  });

  test("a push that decodes its own bytes", () => {
    const root = fixture((r) =>
      replaceAfter(r, "fun attachmentStreamPush(call: PluginCall)", "val bytes = pushBodyArg(call.data)", "val bytes = Base64.decode(requireString(call, \"plaintextBase64\"), Base64.DEFAULT)"),
    );
    red(root, "large-sends", "attachmentStreamPush does not read its bytes through pushBodyArg only");
  });

  test("a DM prepare decoded before its length is checked", () => {
    const root = fixture((r) =>
      replaceAfter(
        r,
        "private fun attachmentPrepare(engine: E2eeEngine, call: PluginCall): String",
        "        if (held.base64.length > MAX_PROTECTED_BASE64) {\n            throw E2eeException.Failure(\"{\\\"type\\\":\\\"invalid_argument\\\",\\\"field\\\":\\\"plaintext\\\"}\")\n        }\n",
        "",
      ),
    );
    red(root, "large-sends", "the DM prepare does not refuse an overlong base64 before it decodes it");
  });

  test("a DM prepare whose body is not held for the prepare pool", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, ' || name == "e2ee_attachment_prepare") holdFileBody(call)', ") holdFileBody(call)"),
    );
    red(root, "large-sends", "the DM prepare's body is not held");
  });

  test("an unbounded stream queue", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        "ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(LARGE_SEND_QUEUE))",
        "ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, java.util.concurrent.LinkedBlockingQueue())",
      ),
    );
    red(root, "large-sends", "largeSends as one thread with a bounded queue");
  });

  test("a full queue answered with something else than transfer_busy", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, "if (!executeOrRefuse(pool, task)) call.reject(TRANSFER_BUSY)", "if (!executeOrRefuse(pool, task)) call.reject(\"{}\")"),
    );
    red(root, "large-sends", "runBounded does not refuse a full queue with transfer_busy");
  });

  test("a stream step on the plugin executor", () => {
    const root = fixture((r) =>
      replaceAfter(r, "fun attachmentStreamFinish(call: PluginCall)", "runBounded(call, largeSends) {", "run(call) {"),
    );
    red(root, "large-sends", "attachmentStreamFinish does not run on");
  });

  test("an upload on the stream pool", () => {
    const root = fixture((r) =>
      replaceAfter(r, "fun attachmentUploadLarge(call: PluginCall)", "runBounded(call, engineUploads) {", "runBounded(call, largeSends) {"),
    );
    red(root, "large-sends", "attachmentUploadLarge does not run on");
  });

  test("a channel stream step without the legacy-bridge refusal", () => {
    const root = fixture((r) => {
      const path = join(r, PLUGIN_REL);
      const src = readFileSync(path, "utf8");
      const fn = src.indexOf("fun textAttachmentStreamPush(call: PluginCall) {");
      const guard =
        "        if (!MessageHandler.usingWebMessageListener) {\n" +
        "            call.reject(\"{\\\"type\\\":\\\"unavailable\\\"}\")\n            return\n        }\n";
      const at = src.indexOf(guard, fn);
      assert.ok(at > fn && at < fn + 200, "guard not found");
      writeFileSync(path, src.slice(0, at) + src.slice(at + guard.length));
    });
    red(root, "large-sends", "textAttachmentStreamPush does not open with the legacy-bridge refusal");
  });

  test("a large send that reads its arguments on the plugin thread", () => {
    const root = fixture((r) =>
      replaceAfter(
        r,
        "fun attachmentUploadCancel(call: PluginCall)",
        "        run(call) {\n",
        "        val early = requireString(call, \"localId\")\n        run(call) {\n",
      ),
    );
    red(root, "large-sends", "attachmentUploadCancel does work before it leaves the plugin thread");
  });

  test("a large send without @PluginMethod", () => {
    const root = fixture((r) =>
      replaceOnce(r, PLUGIN_REL, "    @PluginMethod\n    fun attachmentSendPrecheck(", "    fun attachmentSendPrecheck("),
    );
    red(root, "large-sends", "attachmentSendPrecheck is not a @PluginMethod");
  });

  test("a generic call() arm for a stream push", () => {
    const root = fixture((r) =>
      replaceOnce(
        r,
        PLUGIN_REL,
        '                "e2ee_attachment_prepare" -> resolveJson(call, attachmentPrepare(engine, call))\n',
        '                "e2ee_attachment_prepare" -> resolveJson(call, attachmentPrepare(engine, call))\n' +
          '                "e2ee_attachment_stream_push" -> resolveJson(call, "null")\n',
      ),
    );
    red(root, "large-sends", 'call() has an arm "e2ee_attachment_stream_push"');
  });

  test("an upload without its progress relay", () => {
    const root = fixture((r) =>
      replaceAfter(r, "fun attachmentUploadLarge(call: PluginCall)", "progress = AttachmentProgressRelay(),", "progress = object : AttachmentProgressSink { override fun onProgress(localId: String, done: ULong, total: ULong, phase: String) {} },"),
    );
    red(root, "sink", "AttachmentProgressRelay is built somewhere other than");
  });
});
