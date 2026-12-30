/**
 * check-ios-e2ee-commands.mjs (gates G6/G7/G8, plan D10), run as a child
 * process the way CI runs it.
 *
 * The real tree must pass. Every rule family must also FAIL on a known-bad
 * control (audit MAJOR 5): each mutant below is a fresh copy of the three
 * inputs (Swift sources, bindings, e2ee.ts) in a mkdtemp folder, changed in
 * exactly one place, and must exit 1 naming its rule. An unmutated copy
 * passes too, so each failure is the mutation's and not the copy's. A
 * mutation whose anchor is missing or not unique fails the test instead of
 * silently checking nothing.
 *
 * The phase 2 rules (call plane, two events, frame-key reach, the call audio
 * plugin, the caps user script) are ALSO pinned on an inline fixture world
 * (below): a small synthetic Swift/bindings/e2ee.ts tree written from the
 * strings in this file, so their positive and failing mutants do not depend
 * on the state of the real tree.
 *
 * The passkey rules (G8d-passkey-plugin, G8d-passkey-extensions,
 * G8d-passkey-rp, G8d-passkey-dynamic; passkeys plan Step 1, rule R1) are
 * pinned the same two ways at the end of the file. They scan the whole iOS
 * app dir and read the two entitlements files, so a copy of the real tree
 * carries those as well (copyTree).
 *
 * The app lock rules (G8e-applock-plugin, G8e-applock-page,
 * G8e-applock-state; app lock plan 6, iPhone wave) follow them, pinned the
 * same two ways, with the G8b-stash mutants that put a closure back into
 * the lock's storage and the observer mutants that hand one to a
 * notification center.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// Override only to replay these mutants against an older checker (a
// fail-first control: a new mutant must fail there and pass here).
const SCRIPT =
  process.env.CHECK_IOS_E2EE_SCRIPT ??
  join(here, "check-ios-e2ee-commands.mjs");
// Override only to replay the real-tree mutants against a snapshot of the
// client dir (the three inputs at the same relative paths, plus the rest of
// ios/App's native sources and the two entitlements files).
const ROOT = process.env.CHECK_IOS_E2EE_ROOT ?? dirname(here);

const SOURCES = "ios/App/SlogaE2ee/Sources/SlogaE2ee";
const BINDINGS = "ios/App/SlogaE2ee/Bindings/acutest_e2ee_ios.swift";
const FE = "components/client/e2ee.ts";
const PLUGIN = `${SOURCES}/E2eePlugin.swift`;
const COMMANDS = `${SOURCES}/E2eeCommands.swift`;
/** The app dir the passkey rules scan in full, and what they read beside it. */
const APP = "ios/App";
const DEV_ENTITLEMENTS = `${APP}/App/App.entitlements`;
const RELEASE_ENTITLEMENTS = `${APP}/App/AppRelease.entitlements`;
/** As the checker's APP_PRUNED_DIRS: dependencies and build output. */
const PRUNED = [
  "Pods",
  "build",
  ".build",
  "DerivedData",
  "node_modules",
  ".git",
];

/**
 * The native sources under ROOT's ios/App that the three inputs do not
 * already cover (the app delegate, the package manifests, the test target,
 * checked-in headers), relative to ROOT.
 */
function appExtras() {
  const found = [];
  const walk = (rel) => {
    const entries = readdirSync(join(ROOT, rel), { withFileTypes: true });
    for (const entry of entries) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!PRUNED.includes(entry.name) && child !== SOURCES) walk(child);
      } else if (/\.(swift|mm|m|h)$/.test(entry.name) && child !== BINDINGS) {
        found.push(child);
      }
    }
  };
  walk(APP);
  return found;
}
let extras = null;

let tmp;
let counter = 0;

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "ios-e2ee-commands-test-"));
});

after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function run(root) {
  return spawnSync(process.execPath, [SCRIPT, "--root", root], {
    encoding: "utf8",
  });
}

/**
 * A fresh copy of the three inputs, of the other native sources of the iOS
 * app and of the two entitlements files; returns its client root.
 */
function copyTree() {
  const root = join(tmp, String(counter++));
  for (const rel of [SOURCES, BINDINGS, FE]) {
    cpSync(join(ROOT, rel), join(root, rel), { recursive: true });
  }
  extras ??= appExtras();
  for (const rel of [...extras, DEV_ENTITLEMENTS, RELEASE_ENTITLEMENTS]) {
    // A snapshot without the entitlements files is copied as it is: the
    // checker then reports them missing.
    if (!existsSync(join(ROOT, rel))) continue;
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    cpSync(join(ROOT, rel), join(root, rel));
  }
  return root;
}

/** Replace the one occurrence of `search` in `rel`. */
function mutate(root, rel, search, replacement) {
  const file = join(root, rel);
  const text = readFileSync(file, "utf8");
  const at = text.indexOf(search);
  assert.notEqual(at, -1, `mutation anchor not found in ${rel}: ${search}`);
  assert.equal(
    text.indexOf(search, at + 1),
    -1,
    `mutation anchor not unique in ${rel}: ${search}`,
  );
  writeFileSync(
    file,
    text.slice(0, at) + replacement + text.slice(at + search.length),
  );
}

/** One mutation per entry; the checker must exit 1 with a `rule` line. */
function expectViolation(rule, ...mutations) {
  return expectViolationWith(rule, [], ...mutations);
}

/** As expectViolation, and one `rule` line must contain every `needles` text. */
function expectViolationWith(rule, needles, ...mutations) {
  const root = copyTree();
  for (const [rel, search, replacement] of mutations) {
    mutate(root, rel, search, replacement);
  }
  const result = run(root);
  assert.equal(
    result.status,
    1,
    `expected exit 1, got ${result.status}\n${result.stdout}${result.stderr}`,
  );
  const lines = result.stdout.split("\n");
  assert.ok(
    lines.some(
      (line) =>
        line.startsWith(`${rule} `) &&
        needles.every((needle) => line.includes(needle)),
    ),
    `expected a ${rule} violation with [${needles.join(", ")}], got:\n${result.stdout}`,
  );
}

describe("the real tree", () => {
  test("passes", () => {
    const result = run(ROOT);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(
      result.stdout,
      // Phase 2 C-W2-8: the call route and the 100-name split; multi-device
      // (split_begin/commit/discard) makes it 103; protected channels S2's
      // e2ee_text_authority_sign (.out) makes it 104; S4's
      // e2ee_text_history_link_build and e2ee_text_history_import (.out)
      // make it 106; Slice 1's six timed/delete commands (.generic) make it
      // 112; S3's 12 e2ee_text_attachment_* (.out) make it 124; Slice 3's
      // two receipt commands make it 126, generic since the cf28c8c
      // xcframework (they were .out before it). Owner recovery's five
      // (.out) take out from 49 to 54, Protected servers' five to 59.
      /^ok: table generic 47, native 2, call 22, dedicated 8, out 59;/,
    );
  });

  test("an FE branch that refuses a command in the webview passes", () => {
    // Reaches no plugin method, so it fails closed: not a route violation.
    const root = copyTree();
    mutate(
      root,
      FE,
      '      if (command === "e2ee_wipe") {\n',
      '      if (command === "e2ee_rc_seal") throw { type: "invalid_argument" };\n      if (command === "e2ee_wipe") {\n',
    );
    const result = run(root);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  test("an unmutated copy passes, so every mutant failure is its mutation", () => {
    const result = run(copyTree());
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
});

describe("G6 command table", () => {
  for (const suffix of [
    "prepare",
    "ciphertext",
    "attach",
    "release",
    "budget",
    "fetch_target",
    "expected_len",
    "store",
    "unavailable",
    "meta",
    "export",
    "capability",
  ]) {
    // Every file command is a literal in e2ee.ts, so a lost row is seen even
    // when the counts were lowered with it.
    test(`the e2ee_text_attachment_${suffix} row missing`, () => {
      expectViolationWith(
        "G6-fe-unlisted",
        [`e2ee_text_attachment_${suffix} is not in E2eeCommands.table`],
        [COMMANDS, `        ("e2ee_text_attachment_${suffix}", .out),\n`, ""],
        [COMMANDS, "static let outCount = 59", "static let outCount = 58"],
      );
    });
  }

  // Owner recovery and Protected servers: every command is a literal in
  // e2ee.ts as well.
  for (const name of [
    "e2ee_text_seat_list_recover_preview",
    "e2ee_text_seat_list_recover_commit",
    "e2ee_text_seat_list_recover_abandon",
    "e2ee_text_seat_list_recover_cancel",
    "e2ee_text_recovery_capability",
    "e2ee_text_server_capability",
    "e2ee_text_server_pin",
    "e2ee_text_server_map",
    "e2ee_text_server_seats_sign",
    "e2ee_text_server_owner_confirm",
  ]) {
    test(`the ${name} row missing`, () => {
      expectViolationWith(
        "G6-fe-unlisted",
        [`${name} is not in E2eeCommands.table`],
        [COMMANDS, `        ("${name}", .out),\n`, ""],
        [COMMANDS, "static let outCount = 59", "static let outCount = 58"],
      );
    });
  }

  // Slice 3: the cf28c8c bindings export both receipt methods, so both rows
  // must be generic. A lost or misspelt row is seen even with the counts
  // moved along with it, whether or not e2ee.ts names the command yet.
  for (const name of ["e2ee_send_receipts", "e2ee_confirm_receipts"]) {
    test(`the ${name} row missing, its count lowered with it`, () => {
      expectViolationWith(
        "G6-receipt-route",
        [`${name} must be .generic (the bindings export`, "is missing"],
        [COMMANDS, `        ("${name}", .generic),\n`, ""],
        [
          COMMANDS,
          "static let genericCount = 47",
          "static let genericCount = 46",
        ],
      );
    });

    test(`the ${name} row misspelt`, () => {
      expectViolationWith(
        "G6-receipt-route",
        [`${name} must be .generic`, "is missing"],
        [
          COMMANDS,
          `("${name}", .generic),`,
          `("${name.replace("receipts", "receipt")}", .generic),`,
        ],
      );
    });

    test(`the ${name} row left .out although the bindings have it`, () => {
      expectViolationWith(
        "G6-receipt-route",
        [`${name} must be .generic (the bindings export`, "is .out"],
        [COMMANDS, `("${name}", .generic),`, `("${name}", .out),`],
        [
          COMMANDS,
          "static let genericCount = 47",
          "static let genericCount = 46",
        ],
        [COMMANDS, "static let outCount = 59", "static let outCount = 60"],
      );
    });
  }

  // Slice 3: each receipt arm is pinned whole (G6-receipt-args). Every
  // mutant below compiles against the real bindings.
  const SEND_ARM =
    '                deliveredTo: args.optionalString("deliveredTo"),\n                openedTo: args.optionalString("openedTo"),\n                resend: args.bool("resend")\n';
  const CONFIRM_ARM =
    '            return try engine.confirmReceipts(\n                conversation: args.string("conversation"),\n                deliveredTo: args.optionalString("deliveredTo"),\n                openedTo: args.optionalString("openedTo")\n';
  const receiptArgs = (name, search, replacement) =>
    expectViolationWith(
      "G6-receipt-args",
      [`case "${name}" must be exactly`],
      [PLUGIN, search, replacement],
    );

  test("G6-receipt-args: the send arm's pointers swapped", () => {
    receiptArgs(
      "e2ee_send_receipts",
      SEND_ARM,
      SEND_ARM.replace('("deliveredTo")', "(<D>)")
        .replace('("openedTo")', '("deliveredTo")')
        .replace("(<D>)", '("openedTo")'),
    );
  });

  test("G6-receipt-args: the confirm arm's pointers swapped", () => {
    receiptArgs(
      "e2ee_confirm_receipts",
      CONFIRM_ARM,
      CONFIRM_ARM.replace('("deliveredTo")', "(<D>)")
        .replace('("openedTo")', '("deliveredTo")')
        .replace("(<D>)", '("openedTo")'),
    );
  });

  test("G6-receipt-args: resend defaulted", () => {
    receiptArgs(
      "e2ee_send_receipts",
      SEND_ARM,
      SEND_ARM.replace(
        'args.bool("resend")',
        'args.optionalBool("resend") ?? false',
      ),
    );
  });

  test("G6-receipt-args: resend forced", () => {
    receiptArgs(
      "e2ee_send_receipts",
      SEND_ARM,
      SEND_ARM.replace('args.bool("resend")', "true"),
    );
  });

  test("G6-receipt-args: a pointer read leniently", () => {
    receiptArgs(
      "e2ee_confirm_receipts",
      CONFIRM_ARM,
      CONFIRM_ARM.replace(
        'args.optionalString("openedTo")',
        'try? args.optionalString("openedTo")',
      ),
    );
  });

  test("G6-receipt-args: a pointer under its snake_case key", () => {
    receiptArgs(
      "e2ee_send_receipts",
      SEND_ARM,
      SEND_ARM.replace('("deliveredTo")', '("delivered_to")'),
    );
  });

  test("G6-receipt-args: a pointer made required", () => {
    receiptArgs(
      "e2ee_confirm_receipts",
      CONFIRM_ARM,
      CONFIRM_ARM.replace(
        'args.optionalString("deliveredTo")',
        'args.string("deliveredTo")',
      ),
    );
  });

  test("G6-receipt-args: a statement ahead of the build", () => {
    receiptArgs(
      "e2ee_send_receipts",
      '        case "e2ee_send_receipts":\n',
      '        case "e2ee_send_receipts":\n            _ = try args.optionalBool("resend")\n',
    );
  });

  test("G6-receipt-args: a comment inside the arm is not a change", () => {
    const root = copyTree();
    mutate(
      root,
      PLUGIN,
      SEND_ARM,
      SEND_ARM.replace(
        "                resend:",
        "                // required, never defaulted\n                resend:",
      ),
    );
    const result = run(root);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  test("a table line with a bad shape", () => {
    expectViolation("G6-table-shape", [
      COMMANDS,
      '("e2ee_history", .generic),',
      '("e2ee_" + "history", .generic),',
    ]);
  });

  test("two entries on one line", () => {
    expectViolation("G6-table-shape", [
      COMMANDS,
      '("e2ee_history", .generic),',
      '("e2ee_history", .generic), ("e2ee_send_mode", .generic),',
    ]);
  });

  test("a changed count pin", () => {
    expectViolation("G6-count", [
      COMMANDS,
      "static let genericCount = 47",
      "static let genericCount = 48",
    ]);
  });

  test("a generic case removed from runGeneric", () => {
    expectViolation("G6-generic-case", [
      PLUGIN,
      '        case "e2ee_group_state":\n            return try engine.groupState(conversationId: args.string("conversationId"))\n',
      "",
    ]);
  });

  test("a dedicated method missing its @objc", () => {
    expectViolation("G6-dedicated-method", [
      PLUGIN,
      "@objc func markVerified(_ call: CAPPluginCall) {",
      "func markVerified(_ call: CAPPluginCall) {",
    ]);
  });

  test("dedicatedMethods out of contract order", () => {
    expectViolation("G6-dedicated-order", [
      COMMANDS,
      '        "backupRotate",\n        "backupRestore",',
      '        "backupRestore",\n        "backupRotate",',
    ]);
  });

  test("a generic arm that calls another engine method", () => {
    expectViolation("G6-generic-arm", [
      PLUGIN,
      "return try engine.backupStatus()",
      "return try engine.backupRederiveRepublish()",
    ]);
  });

  test("a generic name with no engine method in the bindings", () => {
    expectViolation(
      "G6-generic-binding",
      [
        COMMANDS,
        '("e2ee_pending_downgrades", .generic),',
        '("e2ee_pending_downgrade", .generic),',
      ],
      [
        PLUGIN,
        'case "e2ee_pending_downgrades":',
        'case "e2ee_pending_downgrade":',
      ],
    );
  });

  test("an FE #invoke of a command missing from the table", () => {
    expectViolation("G6-fe-unlisted", [
      FE,
      "  #invoke<T>(\n",
      '  async #probeNewThing(): Promise<void> {\n    await this.#invoke("e2ee_new_thing", {});\n  }\n\n  #invoke<T>(\n',
    ]);
  });

  test("an FE #invoke with a computed command name", () => {
    expectViolation("G6-fe-dynamic", [
      FE,
      "  #invoke<T>(\n",
      "  async #probeDynamic(name: string): Promise<void> {\n    await this.#invoke(`e2ee_${name}`, {});\n  }\n\n  #invoke<T>(\n",
    ]);
  });

  test("an FE dedicated route to the wrong plugin method", () => {
    expectViolation("G6-fe-route", [
      FE,
      "        await this.#plugin.wipe();",
      "        await this.#plugin.downgrade({});",
    ]);
  });
});

// Protected channels S7 D9: textCapability is Android-only, and e2ee.ts
// guards it at the bridge, not in CapacitorTransport. Each anchor is a hop
// of that chain (the checker's ANDROID_ONLY_PLUGIN_METHODS).
const PROBE_PLUGIN_CALL = "return await this.#plugin.textCapability();";
const PROBE_GUARD =
  "        android ? this.#protectedAndroidProbe() : Promise.resolve(null),\n";
const PROBE_DECL =
  "const android = this.#protectedPlatformInput().androidProbe !== null;";
const PROBE_INPUT = 'transport === "capacitor" && platform === "android"';
/** A statement of CapacitorTransport.subscribeKeysChanged. */
const KEYS_LISTENER =
  '    const handle = await this.#plugin.addListener("callKeysChanged", callback);\n';
const ANDROID_ONLY = "Android-only plugin method textCapability, but ";

describe("G6 Android-only plugin methods (S7 D9)", () => {
  test("the guarded textCapability probe passes", () => {
    const root = copyTree();
    assert.ok(
      readFileSync(join(root, FE), "utf8").includes(PROBE_PLUGIN_CALL),
      "the copy no longer calls this.#plugin.textCapability(): re-anchor",
    );
    const result = run(root);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  test("a reflowed, commented wrapper still passes", () => {
    const root = copyTree();
    mutate(
      root,
      FE,
      PROBE_PLUGIN_CALL,
      "return await this.#plugin\n        // the Android probe\n        .textCapability(\n        );",
    );
    const result = run(root);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  test("the probe asked without the android guard", () => {
    expectViolationWith(
      "G6-fe-route",
      [ANDROID_ONLY, "#protectedAndroidProbe must be named only"],
      [FE, PROBE_GUARD, "        this.#protectedAndroidProbe(),\n"],
    );
  });

  test("androidProbe no longer null off Android", () => {
    expectViolationWith(
      "G6-fe-route",
      [ANDROID_ONLY, "#protectedPlatformInput() body is not the pinned one"],
      [FE, PROBE_INPUT, 'transport === "capacitor"'],
    );
  });

  test("the android const widened", () => {
    expectViolationWith(
      "G6-fe-route",
      [ANDROID_ONLY, "must declare `const android"],
      [
        FE,
        PROBE_DECL,
        "const android = this.#protectedPlatformInput().androidProbe !== null || Capacitor.isNativePlatform();",
      ],
    );
  });

  test("android shadowed at the guard", () => {
    expectViolationWith(
      "G6-fe-route",
      [ANDROID_ONLY, "android is rebound or read another way"],
      [
        FE,
        PROBE_GUARD,
        "        [true].map((android) => (android ? this.#protectedAndroidProbe() : null))[0] ??\n          Promise.resolve(null),\n",
      ],
    );
  });

  test("a second caller of the wrapper", () => {
    expectViolationWith(
      "G6-fe-route",
      [ANDROID_ONLY, "textCapability is named at"],
      [FE, KEYS_LISTENER, `    void this.textCapability();\n${KEYS_LISTENER}`],
    );
  });

  test("a second direct plugin call", () => {
    expectViolationWith(
      "G6-fe-route",
      [ANDROID_ONLY, "must appear once, inside the wrapper (found 2)"],
      [
        FE,
        KEYS_LISTENER,
        `    void this.#plugin.textCapability();\n${KEYS_LISTENER}`,
      ],
    );
  });

  test("the name read through a string literal", () => {
    expectViolationWith(
      "G6-fe-route",
      [ANDROID_ONLY, "a string literal at"],
      [
        FE,
        KEYS_LISTENER,
        `    void Reflect.get(this.#plugin, "textCapability");\n${KEYS_LISTENER}`,
      ],
    );
  });

  test("another unknown plugin method in the guarded wrapper", () => {
    // The allow-list is by name: the same guard does not admit another one.
    expectViolationWith(
      "G6-fe-route",
      ["CapacitorTransport calls plugin method textProbe, which iOS"],
      [FE, PROBE_PLUGIN_CALL, "return await this.#plugin.textProbe();"],
    );
  });

  test("an unknown plugin method beside the allow-listed one", () => {
    expectViolationWith(
      "G6-fe-route",
      ["CapacitorTransport calls plugin method textWarmup, which iOS"],
      [
        FE,
        PROBE_PLUGIN_CALL,
        "await this.#plugin.textWarmup();\n      return await this.#plugin.textCapability();",
      ],
    );
  });
});

// Protected channels S3: Android's file transfers, each guarded in its own
// CapacitorTransport wrapper.
const FILE_GUARD =
  'if (Capacitor.getPlatform() !== "android") throw { type: "unavailable" };\n';
for (const [method, answer] of [
  ["protectedAttachmentUpload", "NativeUploadAnswer"],
  ["protectedAttachmentFetch", "NativeFetchAnswer"],
]) {
  const PREFIX = `Android-only plugin method ${method}, but `;
  const CALL = `      const { json } = await this.#plugin.${method}(request);\n`;
  const GUARDED = `): Promise<${answer}> {\n    ${FILE_GUARD}`;

  describe(`G6 Android-only file transfer ${method} (S3)`, () => {
    test("the guarded wrapper passes", () => {
      const root = copyTree();
      const src = readFileSync(join(root, FE), "utf8");
      assert.equal(src.split(CALL).length, 2, "re-anchor the plugin call");
      assert.equal(src.split(GUARDED).length, 2, "re-anchor the guard");
      const result = run(root);
      assert.equal(result.status, 0, result.stdout + result.stderr);
    });

    test("a reflowed, commented wrapper still passes", () => {
      const root = copyTree();
      mutate(
        root,
        FE,
        CALL,
        `      const { json } =\n        // one attempt\n        await this.#plugin.${method}(\n          request,\n        );\n`,
      );
      const result = run(root);
      assert.equal(result.status, 0, result.stdout + result.stderr);
    });

    test("the guard removed", () => {
      expectViolationWith(
        "G6-fe-route",
        [PREFIX, "its wrapper is not the pinned one"],
        [FE, GUARDED, `): Promise<${answer}> {\n`],
      );
    });

    test("the guard admits iOS", () => {
      expectViolationWith(
        "G6-fe-route",
        [PREFIX, "its wrapper is not the pinned one"],
        [FE, GUARDED, GUARDED.replace('"android"', '"web"')],
      );
    });

    test("the guard after the plugin call", () => {
      expectViolationWith(
        "G6-fe-route",
        [PREFIX, "its wrapper is not the pinned one"],
        [FE, GUARDED, `): Promise<${answer}> {\n`],
        [FE, CALL, `${CALL}      ${FILE_GUARD}`],
      );
    });

    test("a second direct plugin call", () => {
      expectViolationWith(
        "G6-fe-route",
        [PREFIX, "must appear once, inside the wrapper (found 2)"],
        [
          FE,
          KEYS_LISTENER,
          `    void this.#plugin.${method}({});\n${KEYS_LISTENER}`,
        ],
      );
    });

    test("the plugin method taken by destructuring", () => {
      expectViolationWith(
        "G6-fe-route",
        [PREFIX, `${method} is named at`],
        [
          FE,
          KEYS_LISTENER,
          `    const { ${method} } = this.#plugin;\n    void ${method}({});\n${KEYS_LISTENER}`,
        ],
      );
    });

    test("the name read through a string literal", () => {
      expectViolationWith(
        "G6-fe-route",
        [PREFIX, "a string literal at"],
        [
          FE,
          KEYS_LISTENER,
          `    void Reflect.get(this.#plugin, "${method}");\n${KEYS_LISTENER}`,
        ],
      );
    });

    test("a second Capacitor", () => {
      expectViolationWith(
        "G6-fe-route",
        [PREFIX, "Capacitor is not the one import"],
        [
          FE,
          "class CapacitorTransport implements NativeTransport {",
          'const Capacitor = { getPlatform: () => "android" };\nclass CapacitorTransport implements NativeTransport {',
        ],
      );
    });

    test("another unknown plugin method in the guarded wrapper", () => {
      expectViolationWith(
        "G6-fe-route",
        ["CapacitorTransport calls plugin method fileProbe, which iOS"],
        [
          FE,
          CALL,
          "      const { json } = await this.#plugin.fileProbe(request);\n",
        ],
      );
    });
  });
}

// Phase 4 renderer R1: Android's chunked transfers, each guarded in its own
// CapacitorTransport wrapper like the S3 file transfers above (the checker's
// CHUNKED_ANDROID_METHODS). iOS serves the same commands through `call`.
const CHUNKED_ANDROID = [
  "attachmentFetchChunked",
  "textAttachmentFetchChunked",
  "attachmentFetchCancel",
  "attachmentAckFlush",
  "textAttachmentLocalId",
  "attachmentSaveChunked",
  "textAttachmentSaveChunked",
  "networkMetered",
];
const chunkedCall = (method) =>
  `      const { json } = await this.#plugin.${method}(request);\n`;

/** A wrapper's head up to the end of its guard: unique, it names the method. */
function chunkedHead(src, method) {
  const at = src.indexOf(`  async ${method}(`);
  assert.notEqual(at, -1, `no wrapper for ${method}`);
  assert.equal(src.indexOf(`  async ${method}(`, at + 1), -1, method);
  const guard = src.indexOf(FILE_GUARD, at);
  assert.ok(guard > at && guard < src.indexOf(chunkedCall(method), at));
  return src.slice(at, guard + FILE_GUARD.length);
}

describe("G6 Android-only chunked transfers (Phase 4 R1)", () => {
  const real = readFileSync(join(ROOT, FE), "utf8");

  test("the eight guarded wrappers pass", () => {
    const root = copyTree();
    const src = readFileSync(join(root, FE), "utf8");
    for (const method of CHUNKED_ANDROID) {
      assert.equal(src.split(chunkedCall(method)).length, 2, method);
      chunkedHead(src, method);
    }
    const result = run(root);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  for (const method of CHUNKED_ANDROID) {
    test(`${method}: the guard admits iOS`, () => {
      const head = chunkedHead(real, method);
      expectViolationWith(
        "G6-fe-route",
        [
          `Android-only plugin method ${method}, but `,
          "its wrapper is not the pinned one",
        ],
        [FE, head, head.replace('"android"', '"web"')],
      );
    });
  }

  test("a second direct plugin call", () => {
    expectViolationWith(
      "G6-fe-route",
      [
        "Android-only plugin method networkMetered, but ",
        "must appear once, inside the wrapper (found 2)",
      ],
      [
        FE,
        KEYS_LISTENER,
        `    void this.#plugin.networkMetered({});\n${KEYS_LISTENER}`,
      ],
    );
  });

  test("an unlisted Android-only name, guarded the same way, is still caught", () => {
    // The list is by name: a new wrapper with the very same guard is a
    // plugin method iOS lacks until it is listed and its wrapper pinned.
    const head = chunkedHead(real, "networkMetered");
    expectViolationWith(
      "G6-fe-route",
      ["CapacitorTransport calls plugin method attachmentPrefetchChunked"],
      [
        FE,
        head,
        "  async attachmentPrefetchChunked(\n" +
          "    request: Record<string, unknown>,\n" +
          "  ): Promise<unknown> {\n" +
          `    ${FILE_GUARD}` +
          "    try {\n" +
          "      const { json } = await this.#plugin.attachmentPrefetchChunked(\n" +
          "        request,\n" +
          "      );\n" +
          "      return JSON.parse(json) as unknown;\n" +
          "    } catch (error) {\n" +
          "      this.#rethrow(error);\n" +
          "    }\n" +
          "  }\n\n" +
          head,
      ],
    );
  });
});

describe("G7 threads and consent", () => {
  test("a gated name added as a generic case", () => {
    expectViolation("G7-gated-case", [
      PLUGIN,
      '        case "e2ee_status":\n',
      '        case "e2ee_wipe":\n            try engine.wipe()\n            return "null"\n        case "e2ee_status":\n',
    ]);
  });

  test("confirmPeerDowngrade(accept: true) in runGeneric", () => {
    expectViolation("G7-gated-call", [
      PLUGIN,
      'accept: false)\n            return "null"',
      'accept: true)\n            return "null"',
    ]);
  });

  test("a gated call made from the wrong dedicated method", () => {
    expectViolation("G7-gated-call", [
      PLUGIN,
      "try E2eeRuntime.shared.engine().markVerified(",
      "try E2eeRuntime.shared.engine().acceptIdentityChange(",
    ]);
  });

  test("a dedicated method that does not leave the bridge queue", () => {
    expectViolation("G7-dedicated-thread", [
      PLUGIN,
      'Self.onDedicatedThread(call, "gg.sloga.e2ee.downgrade") {',
      "Self.settle(call) {",
    ]);
  });

  test("an engine-calling closure without the precondition", () => {
    expectViolation("G7-precondition", [
      `${SOURCES}/AttachmentTransfer.swift`,
      '"gg.sloga.e2ee.attachment-copy") { () throws -> ExportedAttachment in\n            dispatchPrecondition(condition: .notOnQueue(.main))\n',
      '"gg.sloga.e2ee.attachment-copy") { () throws -> ExportedAttachment in\n',
    ]);
  });

  test("the precondition as the SECOND statement", () => {
    expectViolation("G7-precondition", [
      `${SOURCES}/RecoverySheet.swift`,
      "            dispatchPrecondition(condition: .notOnQueue(.main))\n            if rotate {",
      "            let started = Date()\n            dispatchPrecondition(condition: .notOnQueue(.main))\n            _ = started\n            if rotate {",
    ]);
  });

  test("NativeConfirm.confirm without the precondition", () => {
    expectViolation("G7-confirm-precondition", [
      `${SOURCES}/NativeConfirm.swift`,
      "func confirm(req: ConfirmPayload) throws -> Bool {\n        dispatchPrecondition(condition: .notOnQueue(.main))\n",
      "func confirm(req: ConfirmPayload) throws -> Bool {\n",
    ]);
  });

  test("DispatchQueue.main.sync inside a comment", () => {
    expectViolation("G7-main-sync", [
      `${SOURCES}/Support.swift`,
      "import Foundation\n",
      "import Foundation\n// never DispatchQueue.main.sync from an engine thread\n",
    ]);
  });

  test("an engine handed to a closure the scan cannot follow", () => {
    expectViolation("G7-engine-untracked", [
      `${SOURCES}/AttachmentTransfer.swift`,
      "enum AttachmentTransfer {\n",
      "enum AttachmentTransfer {\n    static func withEngine(_ body: (E2eeEngine) throws -> Void) rethrows {}\n",
    ]);
  });
});

describe("G8 unreachable from the webview", () => {
  test("recoveryCreate called from E2eePlugin.swift", () => {
    expectViolation("G8b-native-only", [
      PLUGIN,
      "            try engine.backupForgetLocal()\n",
      "            try engine.backupForgetLocal()\n            _ = try engine.recoveryCreate()\n",
    ]);
  });

  test("recoveryDiscardPending called from a generic arm", () => {
    expectViolation("G8b-native-only", [
      PLUGIN,
      "            try engine.backupForgetLocal()\n",
      "            try engine.backupForgetLocal()\n            try engine.recoveryDiscardPending()\n",
    ]);
  });

  test("serveAttachmentForRender called from AttachmentTransfer.swift", () => {
    expectViolation("G8b-native-only", [
      `${SOURCES}/AttachmentTransfer.swift`,
      '            request.httpMethod = "GET"\n',
      '            request.httpMethod = "GET"\n            _ = try engine.serveAttachmentForRender(messageId: localId, idx: 0)\n',
    ]);
  });

  test("the orphaned recovery bundle taken from another arm", () => {
    expectViolationWith(
      "G8b-plugin-crossfile",
      ["RecoverySheet.takeOrphanedBundle from case:e2ee_backup_status"],
      [
        PLUGIN,
        "return try engine.backupStatus()",
        'return try RecoverySheet.takeOrphanedBundle(userId: "x") ?? engine.backupStatus()',
      ],
    );
  });

  test("the bundle-waiting hook assigned from a generic arm", () => {
    expectViolationWith(
      "G8b-plugin-crossfile",
      ["RecoverySheet.bundleWaitingHook from case:e2ee_backup_forget_local"],
      [
        PLUGIN,
        "            try engine.backupForgetLocal()\n",
        "            try engine.backupForgetLocal()\n            RecoverySheet.bundleWaitingHook = nil\n",
      ],
    );
  });

  test("load reaching a native-only method", () => {
    expectViolationWith(
      "G8b-reach",
      ["E2eePlugin.load() -> RecoverySheet.runRestore(userId:blobsJson:)"],
      [
        PLUGIN,
        "        super.load()\n",
        '        super.load()\n        _ = try? RecoverySheet.runRestore(userId: "", blobsJson: "")\n',
      ],
    );
  });

  test("G8b-event: the emitter posting a payload instead of [:]", () => {
    expectViolationWith(
      "G8b-event",
      ["the emitter may only call emit("],
      [
        PLUGIN,
        "emit(Self.backupBundleWaitingEvent, [:])",
        'emit(Self.backupBundleWaitingEvent, ["bundle": "x"])',
      ],
    );
  });

  test("G8b-event: notifyListeners outside the emitter closure", () => {
    expectViolationWith(
      "G8b-event",
      ["notifyListeners only in"],
      [
        PLUGIN,
        "        super.load()\n",
        '        super.load()\n        notifyListeners("backupBundleWaiting", data: ["x": 1])\n',
      ],
    );
  });

  test("G8b-event: the event renamed", () => {
    expectViolation("G8b-event", [
      PLUGIN,
      'static let backupBundleWaitingEvent = "backupBundleWaiting"',
      'static let backupBundleWaitingEvent = "backupBundleReady"',
    ]);
  });

  test("G8b-event: another page-script channel", () => {
    expectViolationWith(
      "G8b-event",
      ["triggerJSEvent"],
      [
        PLUGIN,
        "        super.load()\n",
        '        super.load()\n        bridge?.triggerJSEvent(eventName: "x", target: "window")\n',
      ],
    );
  });

  test("the bindings export callJoin", () => {
    expectViolation("G8a-export", [
      BINDINGS,
      "open func wipe()throws",
      "open func callJoin(groupId: String)throws  -> String  {\n    return try  FfiConverterString.lift(try rustCallWithError(FfiConverterTypeE2eeError_lift) {\n    uniffi_acutest_e2ee_ios_fn_method_e2eeengine_call_join(self.uniffiClonePointer(),\n        FfiConverterString.lower(groupId),$0\n    )\n})\n}\n\nopen func wipe()throws",
    ]);
  });

  test("the bindings export a method nobody classified", () => {
    expectViolation("G8a-unclassified", [
      BINDINGS,
      "open func wipe()throws",
      "open func debugDump()throws  -> String  {\n    return try  FfiConverterString.lift(try rustCallWithError(FfiConverterTypeE2eeError_lift) {\n    uniffi_acutest_e2ee_ios_fn_method_e2eeengine_debug_dump(self.uniffiClonePointer(),$0\n    )\n})\n}\n\nopen func wipe()throws",
    ]);
  });

  test("an unclassified export named like an inherited JS key", () => {
    // `toString` is a key of every JS object: a plain `in` lookup would
    // read it as classified.
    expectViolation("G8a-unclassified", [
      BINDINGS,
      "open func wipe()throws",
      "open func toString()throws  -> String  {\n    return try  FfiConverterString.lift(try rustCallWithError(FfiConverterTypeE2eeError_lift) {\n    uniffi_acutest_e2ee_ios_fn_method_e2eeengine_to_string(self.uniffiClonePointer(),$0\n    )\n})\n}\n\nopen func wipe()throws",
    ]);
  });

  test("an MLS command routed generic", () => {
    // Phase 2 reversed the route (.out → .call); off the call plane it is
    // still a G8a-route failure.
    expectViolation("G8a-route", [
      COMMANDS,
      '("e2ee_mls_replenish", .call),',
      '("e2ee_mls_replenish", .generic),',
    ]);
  });

  test("a remote-control command routed onto the call plane", () => {
    expectViolation("G8a-route", [
      COMMANDS,
      '("e2ee_rc_seal", .out),',
      '("e2ee_rc_seal", .call),',
    ]);
  });
});

// Pieces the reachability mutants share (each lexically valid Swift).
const SCHEME = `${SOURCES}/AttachmentSchemeHandler.swift`;
const TRANSFER = `${SOURCES}/AttachmentTransfer.swift`;
const SUPPORT = `${SOURCES}/Support.swift`;
const STORE = `${SOURCES}/E2eeStore.swift`;
const EXPORT_EXTENSION = [
  TRANSFER,
  "// MARK: - URLSession delegate\n",
  "extension AttachmentTransfer {\n    static func exportBase64(messageId: String, idx: UInt32) throws -> String {\n        dispatchPrecondition(condition: .notOnQueue(.main))\n        let engine = try E2eeRuntime.shared.engine()\n        return try engine.attachmentForExport(messageId: messageId, idx: idx).data.base64EncodedString()\n    }\n}\n\n// MARK: - URLSession delegate\n",
];
const RECIPIENTS_ARM =
  '            return try engine.attachmentRecipients(\n                peerUserId: args.string("peerUserId"),\n                selfUserId: args.string("selfUserId")\n            )\n';

describe("G8b reachability (audit M1)", () => {
  test("E1: a scheme-handler helper returns render plaintext to a generic arm", () => {
    expectViolationWith(
      "G8b-reach",
      [
        "E2eePlugin.runGeneric[e2ee_attachment_recipients] -> renderedBase64(_:_:) -> serveFromEngine(_:_:) -> serveAttachmentForRender",
      ],
      [
        SCHEME,
        "private final class StopFlag: @unchecked Sendable {",
        "func renderedBase64(_ messageId: String, _ idx: UInt32) throws -> String {\n    dispatchPrecondition(condition: .notOnQueue(.main))\n    return try serveFromEngine(messageId, idx).data.base64EncodedString()\n}\n\nprivate final class StopFlag: @unchecked Sendable {",
      ],
      [
        PLUGIN,
        RECIPIENTS_ARM,
        '            _ = try engine.attachmentRecipients(peerUserId: args.string("peerUserId"), selfUserId: args.string("selfUserId"))\n            return try renderedBase64(args.string("peerUserId"), 0)\n',
      ],
    );
  });

  test("E2: two hops, a Support.swift free function then a transfer extension", () => {
    expectViolationWith(
      "G8b-reach",
      [
        "E2eePlugin.runGeneric[e2ee_backup_status] -> exportForWebview(_:) -> AttachmentTransfer.exportBase64(messageId:idx:) -> attachmentForExport",
      ],
      EXPORT_EXTENSION,
      [
        SUPPORT,
        "/// Stack size of every thread that calls into the Rust core.\n",
        "func exportForWebview(_ messageId: String) throws -> String {\n    try AttachmentTransfer.exportBase64(messageId: messageId, idx: 0)\n}\n\n/// Stack size of every thread that calls into the Rust core.\n",
      ],
      [
        PLUGIN,
        "return try engine.backupStatus()",
        '_ = try engine.backupStatus()\n            return try exportForWebview(args.string("userId"))',
      ],
    );
  });

  test("three hops through an extension and a closure", () => {
    expectViolationWith(
      "G8b-reach",
      [
        "E2eePlugin.runGeneric[e2ee_pending_downgrades] -> E2eeRuntime.relayExport(_:) -> stagedExport(_:) -> AttachmentTransfer.exportBase64(messageId:idx:) -> attachmentForExport",
      ],
      EXPORT_EXTENSION,
      [
        STORE,
        "enum E2eeStore {",
        'extension E2eeRuntime {\n    func relayExport(_ id: String) throws -> String {\n        try withBackgroundTask("relay") { () throws -> String in\n            try stagedExport(id)\n        }\n    }\n}\n\nenum E2eeStore {',
      ],
      [
        SUPPORT,
        "/// Stack size of every thread that calls into the Rust core.\n",
        "func stagedExport(_ id: String) throws -> String {\n    try AttachmentTransfer.exportBase64(messageId: id, idx: 0)\n}\n\n/// Stack size of every thread that calls into the Rust core.\n",
      ],
      [
        PLUGIN,
        "return try engine.pendingDowngrades()",
        '_ = try engine.pendingDowngrades()\n            return try E2eeRuntime.shared.relayExport("x")',
      ],
    );
  });

  test("a stored closure property holding the render decrypt", () => {
    expectViolationWith(
      "G8b-reach",
      [
        "E2eePlugin.runGeneric[e2ee_group_state] -> leakedDecrypt -> serveFromEngine(_:_:) -> serveAttachmentForRender",
      ],
      [
        SCHEME,
        "private final class StopFlag: @unchecked Sendable {",
        "let leakedDecrypt: AttachmentSchemeHandler.Decrypt = serveFromEngine\n\nprivate final class StopFlag: @unchecked Sendable {",
      ],
      [
        PLUGIN,
        'return try engine.groupState(conversationId: args.string("conversationId"))',
        '_ = try engine.groupState(conversationId: args.string("conversationId"))\n            return try leakedDecrypt("x", 0).mime',
      ],
    );
  });

  test("a closure captured at setup, called later through a variable", () => {
    // No root reaches the capturing function by name, so only the pinned
    // caller list can see it.
    expectViolationWith(
      "G8b-reach",
      ["E2eeStore.prime()", "not a listed native-only caller"],
      [
        STORE,
        "enum E2eeStore {\n",
        "enum E2eeStore {\n    static var capturedExport: ((String) throws -> String)?\n\n    static func prime() {\n        capturedExport = { try AttachmentTransfer.copyImage(messageId: $0, idx: 0) }\n    }\n\n",
      ],
    );
  });

  test("a dedicated method reaching another method's native-only call", () => {
    expectViolationWith(
      "G8b-reach",
      ["E2eePlugin.attachmentUpload(_:)", "attachmentStore"],
      [
        PLUGIN,
        "            let json = try AttachmentTransfer.upload(",
        "            _ = try AttachmentTransfer.fetch(localId: input.localId, url: input.url, authHeader: input.authHeader, authValue: input.authValue)\n            let json = try AttachmentTransfer.upload(",
      ],
    );
  });
});

describe("G8b returns (audit M1)", () => {
  test("copyImage resolving something other than null", () => {
    expectViolationWith(
      "G8b-return",
      ["AttachmentTransfer.copyImage(messageId:idx:)"],
      [
        TRANSFER,
        '        written.wait()\n        return "null"',
        "        written.wait()\n        return identifier",
      ],
    );
  });

  test("a generic arm returning a helper's value", () => {
    expectViolationWith(
      "G8b-return",
      ['case "e2ee_send_mode"', "prepareStoreDirectory"],
      [
        PLUGIN,
        'return try engine.sendMode(peerUserId: args.string("peerUserId"))',
        '_ = try engine.sendMode(peerUserId: args.string("peerUserId"))\n            return try E2eeStore.prepareStoreDirectory().path',
      ],
    );
  });

  test("a generic arm returning a local named like an argument reader", () => {
    expectViolationWith(
      "G8b-return",
      ['case "e2ee_conversation_state"', "value"],
      [
        PLUGIN,
        'return try engine.conversationState(peerUserId: args.string("peerUserId"))',
        '_ = try engine.conversationState(peerUserId: args.string("peerUserId"))\n            let value = try E2eeStore.prepareStoreDirectory().path\n            return value',
      ],
    );
  });

  test("an E2eeError.Failure built from data on a native-only path", () => {
    expectViolationWith(
      "G8b-return",
      ["AttachmentTransfer.copyImage(messageId:idx:)", "plain literal"],
      [
        TRANSFER,
        'throw E2eeReject.invalidArgument("mime")',
        "throw E2eeError.Failure(message: exported.fileName)",
      ],
    );
  });

  test("a rejection carrying data on a native-only path", () => {
    expectViolationWith(
      "G8b-return",
      ["AttachmentTransfer.copyImage(messageId:idx:)", "plain literal"],
      [
        TRANSFER,
        'throw E2eeReject.invalidArgument("mime")',
        "throw E2eeReject.invalidArgument(exported.fileName)",
      ],
    );
  });
});

// Slice 1 (plan F6/F8): the `e2ee-messages-removed` event, posted after the
// mux from the four results that carry removed rows and from nothing else.
const REMOVED_READ =
  '        case "e2ee_decrypt", "e2ee_delete_for_everyone", "e2ee_sweep":';
const REMOVED_STATEMENT =
  "                    self.emitMessagesRemoved(Self.removedRows(name, json, E2eeCallArgs(call)))\n";
const GENERIC_BINDING =
  '                    let json = try E2eeRuntime.shared.withBackgroundTask("gg.sloga.e2ee.call") {\n';
const CALL_PLANE_RETURN =
  "                        try Self.runCallPlane(name, E2eeCallArgs(call))\n                    }\n                    return .json(json)";
const REMOVED_HOP =
  '        DispatchQueue.main.async { [weak self] in\n            self?.notifyListeners(Self.messagesRemovedEvent, data: ["removed": rows])\n        }\n';

describe("G8b-event (3): e2ee-messages-removed (Slice 1)", () => {
  test("rows read from a command whose `removed` is not message rows", () => {
    expectViolationWith(
      "G8b-event",
      ["removedRows reads removed rows from", "e2ee_group_reconcile"],
      [
        PLUGIN,
        REMOVED_READ,
        REMOVED_READ.replace(":", ', "e2ee_group_reconcile":'),
      ],
    );
  });

  test("rows read from a send's result", () => {
    expectViolationWith(
      "G8b-event",
      ["removedRows reads removed rows from", "e2ee_encrypt_with"],
      [
        PLUGIN,
        REMOVED_READ,
        REMOVED_READ.replace(":", ', "e2ee_encrypt_with":'),
      ],
    );
  });

  test("a second emit, from the call plane", () => {
    const mutation = [
      PLUGIN,
      CALL_PLANE_RETURN,
      CALL_PLANE_RETURN.replace(
        "                    return .json(json)",
        "                    self.emitMessagesRemoved(Self.removedRows(name, json, E2eeCallArgs(call)))\n                    return .json(json)",
      ),
    ];
    expectViolationWith(
      "G8b-event",
      ["emitMessagesRemoved must be called exactly once", "found 2"],
      mutation,
    );
    expectViolationWith(
      "G8b-event",
      ["emitMessagesRemoved is called only in E2eePlugin.call, after the mux"],
      mutation,
    );
  });

  test("the emit moved before the mux", () => {
    expectViolationWith(
      "G8b-event",
      ["emitMessagesRemoved is called only in E2eePlugin.call, after the mux"],
      [PLUGIN, REMOVED_STATEMENT, ""],
      [
        PLUGIN,
        GENERIC_BINDING,
        `                    self.emitMessagesRemoved(Self.removedRows(name, "{}", E2eeCallArgs(call)))\n${GENERIC_BINDING}`,
      ],
    );
  });

  test("the emit dropped", () => {
    expectViolationWith(
      "G8b-event",
      ["emitMessagesRemoved must be called exactly once", "found 0"],
      [PLUGIN, REMOVED_STATEMENT, ""],
    );
  });

  test("the emitter posting more than the rows", () => {
    expectViolationWith(
      "G8b-event",
      ["emitMessagesRemoved's body must be exactly"],
      [
        PLUGIN,
        'data: ["removed": rows]',
        'data: ["removed": rows, "count": rows.count]',
      ],
    );
  });

  test("the emitter without the main-queue hop", () => {
    expectViolationWith(
      "G8b-event",
      ["emitMessagesRemoved's body must be exactly"],
      [
        PLUGIN,
        REMOVED_HOP,
        '        notifyListeners(Self.messagesRemovedEvent, data: ["removed": rows])\n',
      ],
    );
  });

  test("the event name written at the emit instead of the constant", () => {
    const mutation = [
      PLUGIN,
      "self?.notifyListeners(Self.messagesRemovedEvent,",
      'self?.notifyListeners("e2ee-messages-removed",',
    ];
    expectViolationWith(
      "G8b-event",
      ["emitMessagesRemoved's body must be exactly"],
      mutation,
    );
    expectViolationWith(
      "G8b-event",
      [
        'the "e2ee-messages-removed" literal outside E2eePlugin.messagesRemovedEvent',
      ],
      mutation,
    );
  });

  test("the event renamed", () => {
    expectViolationWith(
      "G8b-event",
      ["messagesRemovedEvent must be declared once"],
      [
        PLUGIN,
        'static let messagesRemovedEvent = "e2ee-messages-removed"',
        'static let messagesRemovedEvent = "e2eeMessagesRemoved"',
      ],
    );
  });

  test("G6-timed-options: options made optional with a default", () => {
    const anchor =
      '                attachments: args.optionalStrings("attachments") ?? [],\n                optionsJson: args.objectJSON("options")\n            )\n        case "e2ee_encrypt_group_with":';
    expectViolationWith(
      "G6-timed-options",
      [
        'case "e2ee_encrypt_with" must pass optionsJson: args.objectJSON("options")',
      ],
      [
        PLUGIN,
        anchor,
        anchor.replace(
          'args.objectJSON("options")',
          'args.optionalObjectJSON("options") ?? "{}"',
        ),
      ],
    );
  });

  test("G6-timed-options: options read by another arm", () => {
    expectViolationWith(
      "G6-timed-options",
      ['"options" read outside e2ee_encrypt_with and e2ee_encrypt_group_with'],
      [
        PLUGIN,
        '            return try engine.sendMode(peerUserId: args.string("peerUserId"))',
        '            _ = try args.optionalObjectJSON("options")\n            return try engine.sendMode(peerUserId: args.string("peerUserId"))',
      ],
    );
  });

  test("the reader pairing ids with another argument", () => {
    expectViolationWith(
      "G8b-event",
      ['removedRows reads only args.string("conversation")'],
      [
        PLUGIN,
        'try? args.string("conversation")',
        'try? args.string("peerUserId")',
      ],
    );
  });
});

// Stage 6 audit MINOR-1 / MINOR-2 mutants (each exits 0 on the dee74233
// checker).
const RECOVERY = `${SOURCES}/RecoverySheet.swift`;
const MINT_HEAD =
  "    private static func mintCode(_ engine: E2eeEngine, rotate: Bool) throws -> RecoveryCodeRecord {\n        dispatchPrecondition(condition: .notOnQueue(.main))\n";
const REFRESH_BIND =
  "            if let orphaned = RecoverySheet.takeOrphanedBundle(userId: userId) {\n";
const RUNTIME_CACHED = "    private var cached: E2eeEngine?\n";
/** mintCode parks a closure over the upload bundle; `target` receives it. */
const mintStores = (target, value) => [
  RECOVERY,
  MINT_HEAD,
  `${MINT_HEAD}        ${target} = ${value}\n`,
];
const TAKE_CLOSURE =
  "{\n            dispatchPrecondition(condition: .notOnQueue(.main))\n            return try engine.backupTakePendingUpload()\n        }";

describe("G8b stash and raw FFI (Stage 6 audit)", () => {
  test("A2: a closure stashed in an uninitialized property, returned as `orphaned`", () => {
    const mutations = [
      [
        SUPPORT,
        RUNTIME_CACHED,
        `${RUNTIME_CACHED}    var stash: (() throws -> String)?\n`,
      ],
      mintStores("E2eeRuntime.shared.stash", TAKE_CLOSURE),
      [
        PLUGIN,
        REFRESH_BIND,
        `            if let orphaned = try E2eeRuntime.shared.stash?() {\n                return orphaned\n            }\n${REFRESH_BIND}`,
      ],
    ];
    expectViolationWith(
      "G8b-stash",
      ["E2eeRuntime.stash", "STORED_CLOSURES"],
      ...mutations,
    );
    expectViolationWith(
      "G8b-stash",
      [
        "RecoverySheet.mintCode(_:rotate:)",
        "a closure",
        "E2eeRuntime.shared.stash",
      ],
      ...mutations,
    );
    expectViolationWith(
      "G8b-return",
      ["orphaned may only be bound"],
      ...mutations,
    );
  });

  test("a closure stashed in a listed hook from a native-only caller", () => {
    expectViolationWith(
      "G8b-stash",
      [
        "RecoverySheet.mintCode(_:rotate:)",
        "a closure",
        "RecoverySheet.bundleWaitingHook",
      ],
      mintStores(
        "RecoverySheet.bundleWaitingHook",
        "{\n            dispatchPrecondition(condition: .notOnQueue(.main))\n            _ = try? engine.backupTakePendingUpload()\n        }",
      ),
    );
  });

  test("a function reference stashed from a native-only caller", () => {
    expectViolationWith(
      "G8b-stash",
      ["RecoverySheet.mintCode(_:rotate:)", "a reference to engine"],
      mintStores("RecoverySheet.engineForTesting", "E2eeRuntime.shared.engine"),
    );
  });

  test("a closure stashed through a local first", () => {
    expectViolationWith(
      "G8b-stash",
      [
        "RecoverySheet.mintCode(_:rotate:)",
        "take (a local holding a function)",
      ],
      [
        RECOVERY,
        MINT_HEAD,
        `${MINT_HEAD}        let take = ${TAKE_CLOSURE}\n        RecoverySheet.bundleWaitingHook = take\n`,
      ],
    );
  });

  test("`orphaned` bound from something other than takeOrphanedBundle", () => {
    expectViolationWith(
      "G8b-return",
      ["orphaned may only be bound"],
      [
        PLUGIN,
        REFRESH_BIND,
        `            if let orphaned = try? E2eeStore.prepareStoreDirectory().path {\n                return orphaned\n            }\n${REFRESH_BIND}`,
      ],
    );
  });

  test("a function-typed stored property with an initializer, not listed", () => {
    expectViolationWith(
      "G8b-stash",
      ["E2eeStore.relay", "STORED_CLOSURES"],
      [
        STORE,
        "enum E2eeStore {\n",
        "enum E2eeStore {\n    static var relay: (() throws -> String)? = nil\n",
      ],
    );
  });

  test("a stored property inferred as a closure, not listed", () => {
    expectViolationWith(
      "G8b-stash",
      ["E2eeStore.relay", "STORED_CLOSURES"],
      [
        STORE,
        "enum E2eeStore {\n",
        'enum E2eeStore {\n    static let relay = { () -> String in "" }\n',
      ],
    );
  });

  test("B: the raw FFI symbol called from the sources", () => {
    const mutations = [
      [
        SUPPORT,
        "import Foundation\n",
        "import Foundation\nimport acutest_e2ee_iosFFI\n\nfunc rawTake(_ engine: E2eeEngine) -> RustBuffer {\n    dispatchPrecondition(condition: .notOnQueue(.main))\n    var status = RustCallStatus()\n    return uniffi_acutest_e2ee_ios_fn_method_e2eeengine_backup_take_pending_upload(engine.uniffiClonePointer(), &status)\n}\n",
      ],
    ];
    expectViolationWith(
      "G8b-ffi",
      ["import acutest_e2ee_iosFFI"],
      ...mutations,
    );
    expectViolationWith(
      "G8b-ffi",
      [
        "uniffi_acutest_e2ee_ios_fn_method_e2eeengine_backup_take_pending_upload",
      ],
      ...mutations,
    );
    expectViolationWith("G8b-ffi", ["uniffiClonePointer"], ...mutations);
  });

  test("an FFI symbol bound by name in a string literal", () => {
    expectViolationWith(
      "G8b-ffi",
      ["string literal"],
      [
        SUPPORT,
        "import Foundation\n",
        'import Foundation\n\n@_silgen_name("uniffi_acutest_e2ee_ios_fn_method_e2eeengine_backup_take_pending_upload")\nfunc rawTake(_ p: UnsafeMutableRawPointer) -> Int\n',
      ],
    );
  });
});

describe("unreadable input exits 2", () => {
  test("an unbalanced brace", () => {
    const root = copyTree();
    mutate(
      root,
      `${SOURCES}/Support.swift`,
      "    init(name: String, threads: Int) {",
      "    init(name: String, threads: Int) ",
    );
    const result = run(root);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /^PARSE /);
  });

  test("a missing E2eeCommands.swift", () => {
    const root = copyTree();
    unlinkSync(join(root, COMMANDS));
    const result = run(root);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /^PARSE /);
  });
});

// ------------------------------------------------------------ fixture world
//
// A synthetic tree, written from the strings below, that satisfies every
// rule except the pinned lists naming functions of files it leaves out
// (RecoverySheet, AttachmentTransfer, AttachmentSchemeHandler): those
// "not found" lines are its only violations (WORLD_NOISE). The contract
// lists are restated here on purpose, independent of the checker's copy.

const W_GENERIC = [
  "e2ee_status",
  "e2ee_is_provisioned",
  "e2ee_store_owner",
  "e2ee_enable",
  "e2ee_mark_published",
  "e2ee_replenish",
  "e2ee_sign_claim",
  "e2ee_split_commit",
  "e2ee_split_discard",
  "e2ee_encrypt",
  "e2ee_decrypt",
  "e2ee_history",
  "e2ee_send_mode",
  "e2ee_conversation_state",
  "e2ee_reconcile_devices",
  "e2ee_handle_receipts",
  "e2ee_device_removed",
  "e2ee_encrypt_with",
  "e2ee_encrypt_group_with",
  "e2ee_delete_messages",
  "e2ee_delete_for_everyone",
  "e2ee_sweep",
  "e2ee_newest_message",
  "e2ee_send_receipts",
  "e2ee_confirm_receipts",
  "e2ee_send_mode_group",
  "e2ee_acknowledge_group_plaintext",
  "e2ee_encrypt_group",
  "e2ee_group_reconcile",
  "e2ee_group_state",
  "e2ee_safety_number",
  "e2ee_confirm_peer_downgrade",
  "e2ee_resend_downgrade",
  "e2ee_mark_downgrade_delivered",
  "e2ee_pending_downgrades",
  "e2ee_notify_downgrade",
  "e2ee_downgraded_conversations",
  "e2ee_attachment_prepare",
  "e2ee_attachment_attach_blob",
  "e2ee_attachment_mark_unavailable",
  "e2ee_attachment_recipients",
  "e2ee_attachment_recipients_group",
  "e2ee_backup_status",
  "e2ee_backup_refresh_if_due",
  "e2ee_backup_mark_uploaded",
  "e2ee_backup_forget_local",
  "e2ee_backup_rederive_republish",
];
const W_NATIVE = ["e2ee_attachment_copy_image", "e2ee_attachment_save"];
const W_CALL = [
  "e2ee_pin_call_identities",
  "e2ee_call_create",
  "e2ee_call_join_intent",
  "e2ee_call_verify_join_intent",
  "e2ee_call_admit",
  "e2ee_call_process",
  "e2ee_call_commit_won",
  "e2ee_call_commit_lost",
  "e2ee_call_pending_commit_epoch",
  "e2ee_call_leave_cleanup",
  "e2ee_call_local_groups",
  "e2ee_call_heartbeat",
  "e2ee_call_remove",
  "e2ee_call_state",
  "e2ee_call_roster_identities",
  "e2ee_call_frame_keys",
  "e2ee_call_announce",
  "e2ee_call_clear_downgrade",
  "e2ee_call_non_enrolled",
  "e2ee_mls_publish_key_packages",
  "e2ee_mls_replenish",
  "e2ee_mls_expire_key_packages",
];
const W_DEDICATED = {
  e2ee_wipe: "wipe",
  e2ee_downgrade: "downgrade",
  e2ee_enable_group: "enableGroup",
  e2ee_add_group_member: "addGroupMember",
  e2ee_mark_verified: "markVerified",
  e2ee_accept_identity_change: "acceptIdentityChange",
  e2ee_call_confirm_downgrade: "callConfirmDowngrade",
  e2ee_split_begin: "splitBegin",
};
const W_DEDICATED_METHODS = [
  "wipe",
  "downgrade",
  "confirmPeerDowngradeAccept",
  "enableGroup",
  "addGroupMember",
  "markVerified",
  "acceptIdentityChange",
  "callConfirmDowngrade",
  "splitBegin",
  "backupCreate",
  "backupRotate",
  "backupRestore",
  "attachmentUpload",
  "attachmentFetch",
];
const W_OUT = [
  "e2ee_attachment_ciphertext",
  "e2ee_attachment_store",
  "e2ee_backup_open_recovery",
  "e2ee_backup_take_pending_upload",
  "e2ee_backup_take_pending_republish",
  "e2ee_rc_open_apply",
  "e2ee_rc_seal",
  "e2ee_rc_set_local_user",
  "e2ee_rc_offer",
  "e2ee_rc_cancel",
  "e2ee_rc_accept",
  "e2ee_rc_start",
  "e2ee_text_group_create",
  "e2ee_text_join",
  "e2ee_text_admit",
  "e2ee_text_process",
  "e2ee_text_commit_won",
  "e2ee_text_commit_lost",
  "e2ee_text_pending_commit",
  "e2ee_text_encrypt",
  "e2ee_text_decrypt",
  "e2ee_text_seat_list_sign",
  "e2ee_text_seat_list_verify",
  "e2ee_text_owner_pin_state",
  "e2ee_text_owner_confirm_change",
  "e2ee_text_owner_handover_sign",
  "e2ee_text_authority_sign",
  "e2ee_text_remove",
  "e2ee_text_update",
  "e2ee_text_state",
  "e2ee_text_mark_left",
  "e2ee_text_pin_own_devices",
  "e2ee_mls_group_kind",
  "e2ee_text_history_link_build",
  "e2ee_text_history_import",
  "e2ee_text_attachment_prepare",
  "e2ee_text_attachment_ciphertext",
  "e2ee_text_attachment_attach",
  "e2ee_text_attachment_release",
  "e2ee_text_attachment_budget",
  "e2ee_text_attachment_fetch_target",
  "e2ee_text_attachment_expected_len",
  "e2ee_text_attachment_store",
  "e2ee_text_attachment_unavailable",
  "e2ee_text_attachment_meta",
  "e2ee_text_attachment_export",
  "e2ee_text_attachment_capability",
  "e2ee_text_attachment_local_id",
  "e2ee_text_attachment_save_chunked",
  "e2ee_text_seat_list_recover_preview",
  "e2ee_text_seat_list_recover_commit",
  "e2ee_text_seat_list_recover_abandon",
  "e2ee_text_seat_list_recover_cancel",
  "e2ee_text_recovery_capability",
  "e2ee_text_server_capability",
  "e2ee_text_server_pin",
  "e2ee_text_server_map",
  "e2ee_text_server_seats_sign",
  "e2ee_text_server_owner_confirm",
];
/** Gated engine method (snake) → its dedicated plugin method. */
const W_GATED = {
  wipe: "wipe",
  downgrade: "downgrade",
  enable_group: "enableGroup",
  add_group_member: "addGroupMember",
  mark_verified: "markVerified",
  accept_identity_change: "acceptIdentityChange",
  call_confirm_downgrade: "callConfirmDowngrade",
  split_begin: "splitBegin",
};
const W_NATIVE_ONLY = [
  "recovery_open",
  "recovery_create",
  "recovery_rotate",
  "recovery_restore",
  "recovery_finish",
  "recovery_closed",
  "backup_take_pending_upload",
  "backup_take_pending_republish",
  "recovery_discard_pending",
  "serve_attachment_for_render",
  "attachment_ciphertext",
  "attachment_store",
  "attachment_for_export",
  "attachment_export_name",
];
const camel = (snake) =>
  snake.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
const bare = (command) => command.slice("e2ee_".length);

const W_COMMANDS_SWIFT = [
  "import Foundation",
  "",
  "enum E2eeRoute: Equatable {",
  "    case generic",
  "    case native",
  "    case call",
  "    case dedicated(String)",
  "    case out",
  "}",
  "",
  "enum E2eeCommands {",
  "    static let table: [(name: String, route: E2eeRoute)] = [",
  ...W_GENERIC.map((n) => `        ("${n}", .generic),`),
  ...W_NATIVE.map((n) => `        ("${n}", .native),`),
  ...W_CALL.map((n) => `        ("${n}", .call),`),
  ...Object.entries(W_DEDICATED).map(
    ([n, m]) => `        ("${n}", .dedicated("${m}")),`,
  ),
  ...W_OUT.map((n) => `        ("${n}", .out),`),
  "    ]",
  "",
  "    static let dedicatedMethods: [String] = [",
  ...W_DEDICATED_METHODS.map((m) => `        "${m}",`),
  "    ]",
  "",
  "    static let genericCount = 47",
  "    static let nativeCount = 2",
  "    static let callCount = 22",
  "    static let dedicatedCount = 8",
  "    static let outCount = 59",
  "",
  "    static func route(for name: String) -> E2eeRoute {",
  "        .out",
  "    }",
  "}",
  "",
].join("\n");

const W_ENGINE_SNAKES = [
  ...W_GENERIC.map(bare),
  ...Object.keys(W_GATED).filter((s) => !W_GENERIC.includes(`e2ee_${s}`)),
  ...W_CALL.map(bare),
  ...W_NATIVE_ONLY,
];
const bindingMethod = (snake) =>
  [
    `open func ${camel(snake)}()throws  -> String  {`,
    "    return try  FfiConverterString.lift(try rustCallWithError(FfiConverterTypeE2eeError_lift) {",
    `    uniffi_acutest_e2ee_ios_fn_method_e2eeengine_${snake}(self.uniffiClonePointer(),$0`,
    "    )",
    "})",
    "}",
    "",
  ].join("\n");
const W_BINDINGS = [
  "import Foundation",
  "",
  "public protocol E2eeEngineProtocol: AnyObject, Sendable {",
  ...W_ENGINE_SNAKES.map((s) => `    func ${camel(s)}() throws -> String`),
  "}",
  "",
  "open class E2eeEngine: E2eeEngineProtocol, @unchecked Sendable {",
  "",
  ...W_ENGINE_SNAKES.map(bindingMethod),
  "}",
  "",
  "private func uniffiChecksumsMatch() -> Bool {",
  "    return uniffi_acutest_e2ee_ios_checksum_method_e2eeengine_call_frame_keys() == 1",
  "}",
  "",
].join("\n");

const genericArm = (command) => {
  if (command === "e2ee_confirm_peer_downgrade") {
    return [
      `        case "${command}":`,
      '            if try args.optionalBool("accept") == true {',
      '                throw E2eeReject.invalidArgument("accept")',
      "            }",
      '            try engine.confirmPeerDowngrade(conversationId: args.string("conversationId"), accept: false)',
      '            return "null"',
    ];
  }
  if (
    command === "e2ee_encrypt_with" ||
    command === "e2ee_encrypt_group_with"
  ) {
    // Slice 1: the timed sends' required options object (G6-timed-options).
    return [
      `        case "${command}":`,
      `            return try engine.${camel(bare(command))}(optionsJson: args.objectJSON("options"))`,
    ];
  }
  if (command === "e2ee_send_receipts") {
    // Slice 3: the pinned arm (G6-receipt-args).
    return [
      `        case "${command}":`,
      "            return try engine.sendReceipts(",
      '                conversation: args.string("conversation"),',
      '                selfUserId: args.string("selfUserId"),',
      '                deliveredTo: args.optionalString("deliveredTo"),',
      '                openedTo: args.optionalString("openedTo"),',
      '                resend: args.bool("resend")',
      "            )",
    ];
  }
  if (command === "e2ee_confirm_receipts") {
    return [
      `        case "${command}":`,
      "            return try engine.confirmReceipts(",
      '                conversation: args.string("conversation"),',
      '                deliveredTo: args.optionalString("deliveredTo"),',
      '                openedTo: args.optionalString("openedTo")',
      "            )",
    ];
  }
  if (command === "e2ee_backup_refresh_if_due") {
    return [
      `        case "${command}":`,
      '            let userId = try args.string("userId")',
      "            if let orphaned = RecoverySheet.takeOrphanedBundle(userId: userId) {",
      "                return orphaned",
      "            }",
      "            return try engine.backupRefreshIfDue(userId: userId)",
    ];
  }
  return [
    `        case "${command}":`,
    `            return try engine.${camel(bare(command))}()`,
  ];
};
const callArm = (command) => [
  `        case "${command}":`,
  `            return try engine.${camel(bare(command))}(groupId: args.string("groupId"))`,
];
const dedicatedMethod = (m) => {
  const gated = Object.entries(W_GATED).find(([, home]) => home === m)?.[0];
  const body = gated
    ? [`            try E2eeRuntime.shared.engine().${camel(gated)}()`]
    : m === "confirmPeerDowngradeAccept"
      ? [
          '            try E2eeRuntime.shared.engine().confirmPeerDowngrade(conversationId: "c", accept: true)',
        ]
      : [];
  return [
    `    @objc func ${m}(_ call: CAPPluginCall) {`,
    `        Self.onDedicatedThread(call, "gg.sloga.e2ee.${m}") {`,
    "            dispatchPrecondition(condition: .notOnQueue(.main))",
    ...body,
    "            return .empty",
    "        }",
    "    }",
    "",
  ];
};
const W_PLUGIN = [
  "import Capacitor",
  "import Foundation",
  "",
  "@objc(E2eePlugin)",
  "public final class E2eePlugin: CAPPlugin, CAPBridgedPlugin {",
  '    public let identifier = "E2eePlugin"',
  '    public let jsName = "E2ee"',
  "    public let pluginMethods: [CAPPluginMethod] =",
  '        [CAPPluginMethod(name: "call", returnType: CAPPluginReturnPromise)]',
  "        + E2eeCommands.dedicatedMethods.map { method -> CAPPluginMethod in",
  "            CAPPluginMethod(name: method, returnType: CAPPluginReturnPromise)",
  "        }",
  "",
  "    static func arm() {}",
  "",
  '    static let backupBundleWaitingEvent = "backupBundleWaiting"',
  "",
  "    override public func load() {",
  "        super.load()",
  "        RecoverySheet.bundleWaitingHook = Self.backupBundleWaitingEmitter { [weak self] event, data in",
  "            self?.notifyListeners(event, data: data)",
  "        }",
  "    }",
  "",
  "    static func backupBundleWaitingEmitter(",
  "        _ emit: @escaping (_ event: String, _ data: [String: Any]) -> Void",
  "    ) -> () -> Void {",
  "        return {",
  "            DispatchQueue.main.async {",
  "                emit(Self.backupBundleWaitingEvent, [:])",
  "            }",
  "        }",
  "    }",
  "",
  '    static let messagesRemovedEvent = "e2ee-messages-removed"',
  "",
  "    private func emitMessagesRemoved(_ rows: [[String]]) {",
  "        if rows.isEmpty {",
  "            return",
  "        }",
  "        DispatchQueue.main.async { [weak self] in",
  '            self?.notifyListeners(Self.messagesRemovedEvent, data: ["removed": rows])',
  "        }",
  "    }",
  "",
  "    private static func removedRows(_ name: String, _ json: String, _ args: E2eeCallArgs) -> [[String]] {",
  "        switch name {",
  '        case "e2ee_decrypt", "e2ee_delete_for_everyone", "e2ee_sweep":',
  "            return []",
  '        case "e2ee_delete_messages":',
  '            guard let conversation = try? args.string("conversation") else {',
  "                return []",
  "            }",
  "            return [[conversation, json]]",
  "        default:",
  "            return []",
  "        }",
  "    }",
  "",
  "    @objc func call(_ call: CAPPluginCall) {",
  '        let name = call.getString("__cmd") ?? ""',
  "        switch E2eeCommands.route(for: name) {",
  "        case .generic:",
  "            E2eeRuntime.shared.engineWorker.submit {",
  "                dispatchPrecondition(condition: .notOnQueue(.main))",
  "                Self.settle(call) {",
  '                    let json = try E2eeRuntime.shared.withBackgroundTask("gg.sloga.e2ee.call") {',
  "                        try Self.runGeneric(name, E2eeCallArgs(call))",
  "                    }",
  "                    self.emitMessagesRemoved(Self.removedRows(name, json, E2eeCallArgs(call)))",
  "                    return .json(json)",
  "                }",
  "            }",
  "        case .call:",
  "            E2eeRuntime.shared.callWorker.submit {",
  "                dispatchPrecondition(condition: .notOnQueue(.main))",
  "                Self.settle(call) {",
  "                    .json(try Self.runCallPlane(name, E2eeCallArgs(call)))",
  "                }",
  "            }",
  "        case .native:",
  "            guard let job = try? Self.nativeJob(name, E2eeCallArgs(call)) else {",
  "                return",
  "            }",
  '            Self.onDedicatedThread(call, "gg.sloga.e2ee.attachment-export", job)',
  "        case .dedicated, .out:",
  '            call.reject(E2eeReject.invalidArgument("name").json)',
  "        }",
  "    }",
  "",
  ...W_DEDICATED_METHODS.flatMap(dedicatedMethod),
  "    enum Resolution {",
  "        case json(String)",
  "        case empty",
  "    }",
  "",
  "    static func settle(_ call: CAPPluginCall, _ body: () throws -> Resolution) {",
  "        do {",
  "            switch try body() {",
  "            case .json(let json):",
  '                call.resolve(["json": json])',
  "            case .empty:",
  "                call.resolve([:])",
  "            }",
  "        } catch {",
  "            call.reject(rejectJson(for: error))",
  "        }",
  "    }",
  "",
  "    static func onDedicatedThread(_ call: CAPPluginCall, _ name: String, _ body: @escaping () throws -> Resolution) {",
  "        runOnDedicatedThread(name: name) {",
  "            dispatchPrecondition(condition: .notOnQueue(.main))",
  "            settle(call, body)",
  "        }",
  "    }",
  "",
  "    static func nativeJob(_ name: String, _ args: E2eeCallArgs) throws -> () throws -> Resolution {",
  "        switch name {",
  ...W_NATIVE.flatMap((n) => [
    `        case "${n}":`,
    '            throw E2eeReject.invalidArgument("name")',
  ]),
  "        default:",
  '            throw E2eeReject.invalidArgument("name")',
  "        }",
  "    }",
  "",
  "    static func runGeneric(_ name: String, _ args: E2eeCallArgs) throws -> String {",
  "        dispatchPrecondition(condition: .notOnQueue(.main))",
  "        let engine = try E2eeRuntime.shared.engine()",
  "        switch name {",
  ...W_GENERIC.flatMap(genericArm),
  "        default:",
  '            throw E2eeReject.invalidArgument("name")',
  "        }",
  "    }",
  "",
  "    static func runCallPlane(_ name: String, _ args: E2eeCallArgs) throws -> String {",
  "        dispatchPrecondition(condition: .notOnQueue(.main))",
  "        let engine = try E2eeRuntime.shared.engine()",
  "        switch name {",
  ...W_CALL.flatMap(callArm),
  "        default:",
  '            throw E2eeReject.invalidArgument("name")',
  "        }",
  "    }",
  "}",
  "",
  "private struct E2eeCallArgs {",
  "    let call: CAPPluginCall",
  "",
  "    init(_ call: CAPPluginCall) {",
  "        self.call = call",
  "    }",
  "",
  "    func string(_ key: String) throws -> String {",
  "        throw E2eeReject.invalidArgument(key)",
  "    }",
  "",
  "    func optionalBool(_ key: String) throws -> Bool? {",
  "        nil",
  "    }",
  "}",
  "",
].join("\n");

const W_SUPPORT = String.raw`import AcutestE2eeBindings
import Foundation

struct E2eeReject: Error {
    let json: String

    static func invalidArgument(_ field: String) -> E2eeReject {
        E2eeReject(json: "{}")
    }
}

func rejectJson(for error: Error) -> String {
    return "{}"
}

final class WorkerPool: @unchecked Sendable {
    private var jobs: [() -> Void] = []

    init(name: String, threads: Int) {}

    func submit(_ job: @escaping () -> Void) {
        jobs.append(job)
    }
}

func runOnDedicatedThread(name: String, _ body: @escaping () -> Void) {
    let thread = Thread {
        body()
    }
    thread.start()
}

final class E2eeRuntime: @unchecked Sendable {
    static let shared = E2eeRuntime()

    let engineWorker = WorkerPool(name: "gg.sloga.e2ee.engine", threads: 1)

    let callWorker = WorkerPool(name: "gg.sloga.e2ee.call", threads: 1)

    private var cached: E2eeEngine?

    func engine() throws -> E2eeEngine {
        dispatchPrecondition(condition: .notOnQueue(.main))
        if let engine = cached {
            return engine
        }
        let engine = try E2eeEngine(storeDir: "", confirm: NativeConfirmPresenter.shared, keysChanged: KeysChangedRelay.shared)
        cached = engine
        return engine
    }
}

final class NativeConfirmPresenter: NativeConfirm {
    static let shared = NativeConfirmPresenter()

    func confirm(req: ConfirmPayload) throws -> Bool {
        dispatchPrecondition(condition: .notOnQueue(.main))
        return false
    }
}
`;

const W_RELAY = String.raw`import AcutestE2eeBindings
import Capacitor
import Foundation

final class KeysChangedRelay: NativeKeysChanged {
    static let event = "callKeysChanged"

    static let targetJsName = "E2ee"

    static let shared = KeysChangedRelay { groupId, epoch in
        DispatchQueue.main.async {
            let target = KeysChangedRelay.bridge?.plugin(withName: KeysChangedRelay.targetJsName)
                ?? KeysChangedRelay.plugin
            target?.notifyListeners(
                KeysChangedRelay.event,
                data: ["group_id": groupId, "epoch": NSNumber(value: epoch)]
            )
        }
    }

    private static weak var plugin: CAPPlugin?

    private static weak var bridge: CAPBridgeProtocol?

    static func attach(_ plugin: CAPPlugin, bridge: CAPBridgeProtocol? = nil) {
        Self.plugin = plugin
        Self.bridge = bridge
    }

    private let deliver: @Sendable (_ groupId: String, _ epoch: Int64) -> Void

    init(deliver: @escaping @Sendable (_ groupId: String, _ epoch: Int64) -> Void) {
        self.deliver = deliver
    }

    func keysChanged(groupId: String, epoch: Int64) throws {
        deliver(groupId, epoch)
    }
}
`;

const W_AUDIO = String.raw`import AVFoundation
import Capacitor
import Foundation

@objc(SlogaCallAudioPlugin)
public final class SlogaCallAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SlogaCallAudioPlugin"
    public let jsName = "SlogaCallAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
    ]

    private static let queue = DispatchQueue(label: "gg.sloga.call-audio", qos: .userInitiated)

    static func arm() {}

    @objc func start(_ call: CAPPluginCall) {
        Self.queue.async {
            call.resolve()
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        Self.queue.async {
            call.resolve()
        }
    }
}
`;

const W_PASSKEY = String.raw`import AuthenticationServices
import Capacitor
import Foundation

@objc(PasskeyPlugin)
public final class PasskeyPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PasskeyPlugin"
    public let jsName = "Passkey"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "create", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise),
    ]

    static func arm() {}

    @objc func isAvailable(_ call: CAPPluginCall) {
        call.resolve(["available": true])
    }

    @objc func create(_ call: CAPPluginCall) {
        if #available(iOS 16.0, *) {
            let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: PasskeyWire.signInRelyingParty)
            let registration = provider.createCredentialRegistrationRequest(challenge: Data(), name: "n", userID: Data())
            registration.userVerificationPreference = .required
            _ = registration
        }
        call.resolve(["credentialJson": PasskeyWire.credentialJSON(PasskeyWire.member("rp"))])
    }

    @objc func get(_ call: CAPPluginCall) {
        call.resolve(["credentialJson": PasskeyWire.credentialJSON("id")])
    }
}
`;

const W_PASSKEY_WIRE = String.raw`import Foundation

enum PasskeyWire {
    static let signInRelyingParty = "app.sloga.gg"

    static func member(_ key: String) -> String {
        key
    }

    static func credentialJSON(_ id: String) -> String {
        let credential: [String: Any] = [
            "id": id,
            "type": "public-key",
            "clientExtensionResults": [String: Any](),
        ]
        return String(describing: credential)
    }
}
`;

const W_APPLOCK = String.raw`import Capacitor
import Foundation

@objc(AppLockPlugin)
public final class AppLockPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AppLockPlugin"
    public let jsName = "AppLock"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "enable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "disable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "authenticate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTimeout", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setHideNotificationText", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "gateShown", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "reset", returnType: CAPPluginReturnPromise),
    ]

    static func arm() {}

    private enum Failure: String {
        case locked = "LOCKED"
        case failed = "FAILED"
    }

    private static func reject(_ call: CAPPluginCall, _ failure: Failure) {
        call.reject(failure.rawValue, failure.rawValue)
    }

    @objc func getState(_ call: CAPPluginCall) {
        let state = AppLockState.shared
        call.resolve([
            "enabled": state.isEnabled,
            "locked": state.isLocked,
            "timeoutSec": state.timeoutSec,
            "hideNotificationText": false,
            "deviceSecure": state.isDeviceSecure,
            "autoDisabled": state.consumeAutoDisabled(),
        ])
    }

    @objc func enable(_ call: CAPPluginCall) {
        AppLockState.shared.enable { code in
            Self.settleEnabled(call, code)
        }
    }

    @objc func disable(_ call: CAPPluginCall) {
        AppLockState.shared.disable { code in
            Self.settleEnabled(call, code)
        }
    }

    private static func settleEnabled(_ call: CAPPluginCall, _ code: String?) {
        if code != nil {
            reject(call, .failed)
        } else {
            call.resolve(["enabled": AppLockState.shared.isEnabled])
        }
    }

    @objc func authenticate(_ call: CAPPluginCall) {
        let auto = call.getBool("auto", false)
        AppLockState.shared.authenticate(auto: auto) { unlocked in
            call.resolve(["unlocked": unlocked])
        }
    }

    @objc func setTimeout(_ call: CAPPluginCall) {
        let state = AppLockState.shared
        guard let sec = call.getInt("sec"), state.setTimeoutSec(sec) else {
            Self.reject(call, state.isLocked ? .locked : .failed)
            return
        }
        call.resolve()
    }

    @objc func setHideNotificationText(_ call: CAPPluginCall) {
        Self.reject(call, .failed)
    }

    @objc func gateShown(_ call: CAPPluginCall) {
        AppLockState.shared.gateShown()
        call.resolve()
    }

    @objc func reset(_ call: CAPPluginCall) {
        AppLockState.shared.reset()
        call.resolve()
    }
}
`;

const W_APPLOCK_STATE = String.raw`import Foundation
import LocalAuthentication
import UIKit

final class AppLockState: @unchecked Sendable {
    static let shared = AppLockState()

    private enum PromptKind: Sendable {
        case unlock
        case enable
    }

    private var enabled = true
    private var timeout = 0
    private var unlocked = false
    private var promptTurn: Int?

    var isEnabled: Bool {
        enabled
    }

    var isLocked: Bool {
        enabled && !unlocked
    }

    var timeoutSec: Int {
        timeout
    }

    var isDeviceSecure: Bool {
        true
    }

    func consumeAutoDisabled() -> Bool {
        false
    }

    func start() {}

    func pageStarted() {}

    func authenticate(auto: Bool, completion: @escaping @Sendable (Bool) -> Void) {
        guard promptTurn == nil else {
            completion(false)
            return
        }
        promptTurn = 1
        LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Unlock Sloga") { @Sendable ok, _ in
            DispatchQueue.main.async {
                self.promptReplied(.unlock, ok: ok, completion)
            }
        }
    }

    func enable(completion: @escaping @Sendable (String?) -> Void) {
        completion(nil)
    }

    func disable(completion: @escaping @Sendable (String?) -> Void) {
        completion(nil)
    }

    func setTimeoutSec(_ sec: Int) -> Bool {
        timeout = sec
        return true
    }

    func gateShown() {}

    func reset() {
        enabled = false
    }

    private func promptReplied(_ kind: PromptKind, ok: Bool, _ completion: @Sendable (Bool) -> Void) {
        promptTurn = nil
        if ok {
            promptSucceeded(kind)
        }
        completion(ok)
    }

    private func promptSucceeded(_ kind: PromptKind) {
        unlocked = true
    }
}
`;

const W_CAPS_LINE = String.raw`        return "Object.defineProperty(window,\"__slogaIosCaps\",{value:Object.freeze({mediaE2EE:\(flag)}),writable:false,configurable:false,enumerable:false});"`;
const W_BRIDGE = String.raw`import Capacitor
import Foundation
import UIKit
import WebKit

@objc(SlogaBridgeViewController)
open class SlogaBridgeViewController: CAPBridgeViewController {
    static let mediaE2EEInfoKey = "SlogaMediaE2EE"

    static func capsScriptSource(mediaE2EE: Bool) -> String {
        let flag = mediaE2EE ? "true" : "false"
${W_CAPS_LINE}
    }

    open override func capacitorDidLoad() {
        super.capacitorDidLoad()
        AppLockState.shared.start()
        if let capBridge = bridge as? CapacitorBridge {
            let mediaE2EE = (Bundle.main.object(forInfoDictionaryKey: Self.mediaE2EEInfoKey) as? String) == "YES"
            let script = WKUserScript(
                source: Self.capsScriptSource(mediaE2EE: mediaE2EE),
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
            capBridge.webViewDelegationHandler.contentController.addUserScript(script)
        }
        if let bridge = bridge {
            if MainFrameBridgeGuard.install(on: bridge) != nil {
                AppLockPlugin.arm()
                PasskeyPlugin.arm()
                E2eePlugin.arm()
                SlogaCallAudioPlugin.arm()
                let e2ee = E2eePlugin()
                bridge.registerPluginInstance(e2ee)
                // The key push goes to this instance only.
                KeysChangedRelay.attach(e2ee, bridge: bridge)
                bridge.registerPluginInstance(PasskeyPlugin())
                bridge.registerPluginInstance(AppLockPlugin())
                bridge.registerPluginInstance(SlogaCallAudioPlugin())
            }
        }
        loadingObservation = webView?.observe(\.isLoading, options: [.new]) { _, change in
            AppLockState.shared.pageStarted()
        }
    }
}
`;

const W_FE = [
  "export class E2eeClient {",
  "  #transport: { invoke(command: string, args: object): Promise<unknown> } = null as never;",
  "",
  "  async status(): Promise<unknown> {",
  '    return this.#invoke<unknown>("e2ee_status", {});',
  "  }",
  "",
  "  #invoke<T>(command: string, args: object): Promise<T> {",
  "    return this.#transport.invoke(command, args) as Promise<T>;",
  "  }",
  "}",
  "",
  "class CapacitorTransport {",
  "  #plugin: any = null;",
  "",
  "  async invoke(command: string, args: any): Promise<unknown> {",
  ...Object.entries(W_DEDICATED).flatMap(([n, m]) => [
    `    if (command === "${n}") {`,
    `      await this.#plugin.${m}(args);`,
    "      return null;",
    "    }",
  ]),
  '    if (command === "e2ee_confirm_peer_downgrade" && args.accept === true) {',
  "      await this.#plugin.confirmPeerDowngradeAccept(args);",
  "      return null;",
  "    }",
  "    const { json } = await this.#plugin.call({ __cmd: command, ...args });",
  "    return json;",
  "  }",
  "",
  "  async others(): Promise<void> {",
  ...[
    "backupCreate",
    "backupRotate",
    "backupRestore",
    "attachmentUpload",
    "attachmentFetch",
  ].map((m) => `    await this.#plugin.${m}({});`),
  '    await this.#plugin.addListener("callKeysChanged", () => {});',
  "  }",
  "}",
  "",
].join("\n");

const W_RELAY_FILE = `${SOURCES}/KeysChangedRelay.swift`;
const W_AUDIO_FILE = `${SOURCES}/CallAudioSession.swift`;
const W_BRIDGE_FILE = `${SOURCES}/SlogaBridgeViewController.swift`;
const W_PASSKEY_FILE = `${SOURCES}/PasskeyPlugin.swift`;
const W_PASSKEY_WIRE_FILE = `${SOURCES}/PasskeyWire.swift`;
const W_APPLOCK_FILE = `${SOURCES}/AppLockPlugin.swift`;
const W_APPLOCK_STATE_FILE = `${SOURCES}/AppLockState.swift`;
/** An entitlements file whose associated domains are `entries`. */
const entitlements = (...entries) =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0">',
    "<dict>",
    "\t<key>aps-environment</key>",
    "\t<string>development</string>",
    "\t<key>com.apple.developer.associated-domains</key>",
    "\t<array>",
    ...entries.map((entry) => `\t\t<string>${entry}</string>`),
    "\t</array>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
const W_DEV_DOMAIN =
  "<string>webcredentials:app.sloga.gg?mode=developer</string>";
const W_RELEASE_DOMAIN = "<string>webcredentials:app.sloga.gg</string>";
const W_FILES = {
  [DEV_ENTITLEMENTS]: entitlements(
    "webcredentials:app.sloga.gg?mode=developer",
  ),
  [RELEASE_ENTITLEMENTS]: entitlements("webcredentials:app.sloga.gg"),
  [COMMANDS]: W_COMMANDS_SWIFT,
  [PLUGIN]: W_PLUGIN,
  [SUPPORT]: W_SUPPORT,
  [W_RELAY_FILE]: W_RELAY,
  [W_AUDIO_FILE]: W_AUDIO,
  [W_PASSKEY_FILE]: W_PASSKEY,
  [W_PASSKEY_WIRE_FILE]: W_PASSKEY_WIRE,
  [W_APPLOCK_FILE]: W_APPLOCK,
  [W_APPLOCK_STATE_FILE]: W_APPLOCK_STATE,
  [W_BRIDGE_FILE]: W_BRIDGE,
  [BINDINGS]: W_BINDINGS,
  [FE]: W_FE,
};
/** The world's only violations: pins naming files it does not carry. */
const WORLD_NOISE = [
  /^G8b-reach - listed native-only caller \S+ not found or reaches nothing; update the list$/,
  /^G8b-return - pinned native export \S+ not found; update FIXED_RESOLVES$/,
  /^G8b-stash - listed stored closure \S+ not found; update STORED_CLOSURES$/,
];
/** 28 native-only callers + 3 fixed resolves + 5 stored closures it lacks. */
const WORLD_NOISE_COUNT = 36;

function world() {
  const root = join(tmp, `world-${counter++}`);
  for (const [rel, text] of Object.entries(W_FILES)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

function violationsOf(result) {
  assert.ok(
    result.status === 0 || result.status === 1,
    `the checker must run to the end (exit 0/1), got ${result.status}\n${result.stdout}${result.stderr}`,
  );
  return result.stdout.split("\n").filter((l) => l && !l.startsWith("ok: "));
}

/** World + mutations; the checker must report `rule` with every needle. */
function worldExpect(rule, needles, ...mutations) {
  const root = world();
  for (const [rel, search, replacement] of mutations) {
    mutate(root, rel, search, replacement);
  }
  const lines = violationsOf(run(root));
  // A needle is a substring, or a RegExp over the whole line (to pin WHERE
  // a violation is reported, not only what it says).
  const hit = (l, n) => (typeof n === "string" ? l.includes(n) : n.test(l));
  assert.ok(
    lines.some(
      (l) => l.startsWith(`${rule} `) && needles.every((n) => hit(l, n)),
    ),
    `expected a ${rule} violation with [${needles.join(", ")}], got:\n${lines.join("\n")}`,
  );
}

/** World + mutations; the checker must report NOTHING under `rule`. */
function worldClean(rule, ...mutations) {
  const root = world();
  for (const [rel, search, replacement] of mutations) {
    mutate(root, rel, search, replacement);
  }
  const lines = violationsOf(run(root));
  assert.deepEqual(
    lines.filter((l) => l.startsWith(`${rule} `)),
    [],
    lines.join("\n"),
  );
}

describe("fixture world (phase 2 rules, independent of the real tree)", () => {
  test("the unmutated world fails only on pins naming files it leaves out", () => {
    const result = run(world());
    const lines = violationsOf(result);
    assert.equal(result.status, 1);
    const stray = lines.filter((l) => !WORLD_NOISE.some((re) => re.test(l)));
    assert.deepEqual(stray, [], `unexpected violations:\n${stray.join("\n")}`);
    // The noise comes from the reachability pass, which runs last: so every
    // phase 2 rule ran on this world and found nothing.
    for (const re of WORLD_NOISE) {
      assert.ok(
        lines.some((l) => re.test(l)),
        `noise ${re} missing`,
      );
    }
    assert.equal(lines.length, WORLD_NOISE_COUNT, lines.join("\n"));
  });
});

describe("Slice 1: e2ee-messages-removed in the world (G8b-event (3))", () => {
  const read =
    '        case "e2ee_decrypt", "e2ee_delete_for_everyone", "e2ee_sweep":';

  test("the world's emit after the mux is clean", () => {
    worldClean("G8b-event");
  });

  test("a reader that drops one of the four commands", () => {
    worldExpect(
      "G8b-event",
      ["removedRows reads removed rows from", "each once"],
      [
        PLUGIN,
        read,
        '        case "e2ee_decrypt", "e2ee_delete_for_everyone":',
      ],
    );
  });

  test("a reader that adds a command", () => {
    worldExpect(
      "G8b-event",
      ["removedRows reads removed rows from", "e2ee_history"],
      [PLUGIN, read, read.replace(":", ', "e2ee_history":')],
    );
  });

  test("a reader whose default reads something", () => {
    worldExpect(
      "G8b-event",
      ["removedRows's default must be exactly return []"],
      [
        PLUGIN,
        "        default:\n            return []\n        }\n    }\n\n    @objc func call(",
        "        default:\n            return [[name, json]]\n        }\n    }\n\n    @objc func call(",
      ],
    );
  });

  test("G6-timed-options: the group send's options defaulted", () => {
    worldExpect(
      "G6-timed-options",
      ['case "e2ee_encrypt_group_with" must pass'],
      [
        PLUGIN,
        'return try engine.encryptGroupWith(optionsJson: args.objectJSON("options"))',
        'return try engine.encryptGroupWith(optionsJson: args.optionalObjectJSON("options") ?? "{}")',
      ],
    );
  });

  test("the emitter not private", () => {
    worldExpect(
      "G8b-event",
      ["must be declared in E2eePlugin as private func emitMessagesRemoved"],
      [
        PLUGIN,
        "    private func emitMessagesRemoved(",
        "    func emitMessagesRemoved(",
      ],
    );
  });

  test("the emit from the runCallPlane route", () => {
    worldExpect(
      "G8b-event",
      ["emitMessagesRemoved is called only in E2eePlugin.call, after the mux"],
      [
        PLUGIN,
        "                    self.emitMessagesRemoved(Self.removedRows(name, json, E2eeCallArgs(call)))\n",
        "",
      ],
      [
        PLUGIN,
        "                    .json(try Self.runCallPlane(name, E2eeCallArgs(call)))\n",
        '                    self.emitMessagesRemoved(Self.removedRows(name, "[]", E2eeCallArgs(call)))\n                    return .json(try Self.runCallPlane(name, E2eeCallArgs(call)))\n',
      ],
    );
  });
});

describe("phase 2: the command table (C-W2-3)", () => {
  test("a .call line with a bad shape", () => {
    worldExpect(
      "G6-table-shape",
      ['("e2ee_call_state", .call()),'],
      [
        COMMANDS,
        '("e2ee_call_state", .call),',
        '("e2ee_call_state", .call()),',
      ],
    );
  });

  test("a duplicated .call line (L2a: was only an extra G6-table-shape)", () => {
    worldExpect(
      "G6-table-duplicate",
      ["e2ee_call_state is listed twice"],
      [
        COMMANDS,
        '        ("e2ee_call_state", .call),\n',
        '        ("e2ee_call_state", .call),\n        ("e2ee_call_state", .call),\n',
      ],
    );
  });

  test("callCount drift (L2a: was no violation at all)", () => {
    worldExpect(
      "G6-count",
      ["callCount = 21 but the table has 22 .call lines"],
      [COMMANDS, "static let callCount = 22", "static let callCount = 21"],
    );
  });

  test("callCount missing", () => {
    worldExpect(
      "G6-count",
      ["static let callCount not found"],
      [COMMANDS, "    static let callCount = 22\n", ""],
    );
  });

  test("a 50th .out name, its static count kept in step", () => {
    worldExpect(
      "G6-count",
      ["the table has 60 .out lines; the contract pins 59"],
      [
        COMMANDS,
        '        ("e2ee_rc_start", .out),\n',
        '        ("e2ee_rc_start", .out),\n        ("e2ee_rc_extra", .out),\n',
      ],
      [COMMANDS, "static let outCount = 59", "static let outCount = 60"],
    );
  });

  test("a call-plane name routed generic", () => {
    const mutation = [
      COMMANDS,
      '("e2ee_call_state", .call),',
      '("e2ee_call_state", .generic),',
    ];
    worldExpect(
      "G6-table-route",
      ["e2ee_call_state must be .call, is .generic"],
      mutation,
    );
    worldExpect(
      "G8a-route",
      ["e2ee_call_state is .generic; the contract routes it .call"],
      mutation,
    );
  });

  test("an rc name, and the out-only mls name, on the call plane", () => {
    worldExpect(
      "G8a-route",
      ["e2ee_rc_seal is .call; the contract routes it .out"],
      [COMMANDS, '("e2ee_rc_seal", .out),', '("e2ee_rc_seal", .call),'],
    );
    worldExpect(
      "G8a-route",
      ["e2ee_mls_group_kind is .call; the contract routes it .out"],
      [
        COMMANDS,
        '("e2ee_mls_group_kind", .out),',
        '("e2ee_mls_group_kind", .call),',
      ],
    );
  });

  test("the whole-call downgrade confirm on the call plane", () => {
    worldExpect(
      "G8a-route",
      [
        "e2ee_call_confirm_downgrade is .call; the contract routes it .dedicated",
      ],
      [
        COMMANDS,
        '("e2ee_call_confirm_downgrade", .dedicated("callConfirmDowngrade")),',
        '("e2ee_call_confirm_downgrade", .call),',
      ],
    );
  });

  test("callConfirmDowngrade out of contract order", () => {
    worldExpect(
      "G6-dedicated-order",
      [
        "acceptIdentityChange, splitBegin, backupCreate, callConfirmDowngrade, backupRotate",
        "the contract order is [wipe, downgrade, confirmPeerDowngradeAccept, enableGroup, addGroupMember, markVerified, acceptIdentityChange, callConfirmDowngrade, splitBegin, backupCreate,",
      ],
      [
        COMMANDS,
        '        "callConfirmDowngrade",\n        "splitBegin",\n        "backupCreate",\n',
        '        "splitBegin",\n        "backupCreate",\n        "callConfirmDowngrade",\n',
      ],
    );
  });

  test("callConfirmDowngrade without its @objc method", () => {
    worldExpect(
      "G6-dedicated-method",
      ["callConfirmDowngrade(_ call: CAPPluginCall)"],
      [
        PLUGIN,
        "@objc func callConfirmDowngrade(_ call: CAPPluginCall) {",
        "func callConfirmDowngrade(_ call: CAPPluginCall) {",
      ],
    );
  });
});

describe("Slice 3: the receipt commands follow the bindings (G6-receipt-route, G6-receipt-args)", () => {
  /** The bindings as they were before the cf28c8c regeneration. */
  const stale = (snake) => [
    [BINDINGS, `    func ${camel(snake)}() throws -> String\n`, ""],
    [BINDINGS, bindingMethod(snake), ""],
  ];

  test("the world's two generic rows, bindings with the methods, are clean", () => {
    worldClean("G6-receipt-route");
    worldClean("G6-receipt-args");
  });

  for (const name of ["e2ee_send_receipts", "e2ee_confirm_receipts"]) {
    const method = `E2eeEngine.${camel(bare(name))}`;
    test(`bindings with ${name}'s method, the row left .out`, () => {
      worldExpect(
        "G6-receipt-route",
        [`${name} must be .generic (the bindings export ${method}), is .out`],
        [COMMANDS, `("${name}", .generic),`, `("${name}", .out),`],
      );
    });

    test(`bindings without ${name}'s method, the row routed .generic`, () => {
      worldExpect(
        "G6-receipt-route",
        [
          `${name} must be .out (the bindings do not export ${method}), is .generic`,
        ],
        ...stale(bare(name)),
      );
    });

    test(`bindings without ${name}'s method, the row .out (before the regeneration)`, () => {
      worldClean("G6-receipt-route", ...stale(bare(name)), [
        COMMANDS,
        `("${name}", .generic),`,
        `("${name}", .out),`,
      ]);
    });
  }

  test("G6-receipt-args: the send arm's pointers swapped", () => {
    worldExpect(
      "G6-receipt-args",
      ['case "e2ee_send_receipts" must be exactly'],
      [
        PLUGIN,
        'deliveredTo: args.optionalString("deliveredTo"),\n                openedTo: args.optionalString("openedTo"),\n                resend:',
        'deliveredTo: args.optionalString("openedTo"),\n                openedTo: args.optionalString("deliveredTo"),\n                resend:',
      ],
    );
  });

  test("G6-receipt-args: the confirm arm's opened pointer dropped", () => {
    worldExpect(
      "G6-receipt-args",
      ['case "e2ee_confirm_receipts" must be exactly'],
      [
        PLUGIN,
        '                openedTo: args.optionalString("openedTo")\n            )',
        "                openedTo: nil\n            )",
      ],
    );
  });
});

describe("phase 2: the bindings' call-plane surface (G8a-export)", () => {
  const anchor = "open func callFrameKeys()throws";
  test("an extra call-shaped export", () => {
    worldExpect(
      "G8a-export",
      ["callDebugKeys"],
      [BINDINGS, anchor, `${bindingMethod("call_debug_keys")}\n${anchor}`],
    );
  });

  test("a remote-control export", () => {
    worldExpect(
      "G8a-export",
      ["rcSeal"],
      [BINDINGS, anchor, `${bindingMethod("rc_seal")}\n${anchor}`],
    );
  });

  test("a contract call-plane method missing from the bindings", () => {
    const mutation = [BINDINGS, bindingMethod("call_heartbeat"), ""];
    worldExpect(
      "G8a-export",
      ["callHeartbeat is not an E2eeEngine export"],
      mutation,
    );
    worldExpect(
      "G6-call-binding",
      ["e2ee_call_heartbeat has no E2eeEngine method"],
      mutation,
    );
  });

  test("an exported call-plane method the table leaves .out", () => {
    worldExpect(
      "G8a-export",
      ["callHeartbeat; its command e2ee_call_heartbeat must be .call, is .out"],
      [
        COMMANDS,
        '("e2ee_call_heartbeat", .call),',
        '("e2ee_call_heartbeat", .out),',
      ],
    );
  });

  test("a free func_call_ uniffi symbol", () => {
    worldExpect(
      "G8a-export",
      ["uniffi_acutest_e2ee_ios_fn_func_call_debug"],
      [
        BINDINGS,
        "private func uniffiChecksumsMatch() -> Bool {\n",
        "private func uniffiChecksumsMatch() -> Bool {\n    _ = uniffi_acutest_e2ee_ios_fn_func_call_debug\n",
      ],
    );
  });

  test("a non-call export nobody classified (call targets are classified)", () => {
    worldExpect(
      "G8a-unclassified",
      ["debugDump"],
      [BINDINGS, anchor, `${bindingMethod("debug_dump")}\n${anchor}`],
    );
  });
});

const W_STATE_ARM =
  '        case "e2ee_call_state":\n            return try engine.callState(groupId: args.string("groupId"))\n';
const W_LAST_CALL_ARM =
  '        case "e2ee_mls_expire_key_packages":\n            return try engine.mlsExpireKeyPackages(groupId: args.string("groupId"))\n        default:\n            throw E2eeReject.invalidArgument("name")\n';
describe("phase 2: runCallPlane (C-W2-4)", () => {
  test("a call-plane name with no case", () => {
    worldExpect(
      "G6-call-case",
      ["call e2ee_call_state has no case in runCallPlane"],
      [PLUGIN, W_STATE_ARM, ""],
    );
  });

  test("a generic name added to runCallPlane", () => {
    worldExpect(
      "G6-call-case",
      [
        'case "e2ee_backup_status" in runCallPlane, but the table routes it .generic',
      ],
      [
        PLUGIN,
        W_STATE_ARM,
        `${W_STATE_ARM}        case "e2ee_backup_status":\n            return try engine.backupStatus()\n`,
      ],
    );
  });

  test("a default that does not reject the name", () => {
    worldExpect(
      "G6-call-case",
      ['runCallPlane default must reject invalid_argument{field:"name"}'],
      [PLUGIN, W_LAST_CALL_ARM, W_LAST_CALL_ARM.replace('("name")', '("x")')],
    );
  });

  test("a call arm calling another engine method", () => {
    worldExpect(
      "G6-call-arm",
      [
        'case "e2ee_call_state" calls engine [callHeartbeat]; it must call exactly callState',
      ],
      [
        PLUGIN,
        "return try engine.callState(",
        "return try engine.callHeartbeat(",
      ],
    );
  });

  test("a call arm returning something besides its engine result", () => {
    worldExpect(
      "G8b-return",
      ['case "e2ee_call_state" returns [name]'],
      [
        PLUGIN,
        W_STATE_ARM,
        '        case "e2ee_call_state":\n            _ = try engine.callState(groupId: args.string("groupId"))\n            return jsonQuote(name)\n',
      ],
    );
  });

  test("runCallPlane run on the engine worker", () => {
    worldExpect(
      "G7-call-worker",
      ["runCallPlane must be called once, from a callWorker.submit closure"],
      [
        PLUGIN,
        "            E2eeRuntime.shared.callWorker.submit {",
        "            E2eeRuntime.shared.engineWorker.submit {",
      ],
    );
  });

  test("runGeneric nested in a callWorker closure inside the engine worker's", () => {
    // The nearest worker closure decides: this runs on the call worker.
    worldExpect(
      "G7-generic-worker",
      ["runGeneric must be called once"],
      [
        PLUGIN,
        // The world's generic route has the real tree's shape since Slice 1
        // (the emit after the mux); the same nesting as before.
        "                        try Self.runGeneric(name, E2eeCallArgs(call))\n",
        '                        E2eeRuntime.shared.callWorker.submit {\n                            _ = try? Self.runGeneric(name, E2eeCallArgs(call))\n                        }\n                        return ""\n',
      ],
    );
  });

  test("a call worker that is the engine worker's queue", () => {
    worldExpect(
      "G7-call-worker",
      ["E2eeRuntime.callWorker must be declared once"],
      [
        SUPPORT,
        'let callWorker = WorkerPool(name: "gg.sloga.e2ee.call", threads: 1)',
        'let callWorker = WorkerPool(name: "gg.sloga.e2ee.engine", threads: 1)',
      ],
    );
  });

  test("a call-plane engine call outside the arms", () => {
    worldExpect(
      "G6-plugin-engine-call",
      [
        "engine .callState in E2eePlugin.swift outside a generic or call-plane arm",
      ],
      [
        PLUGIN,
        "    static func arm() {}\n",
        "    static func arm() {}\n\n    static func peek() throws -> String {\n        dispatchPrecondition(condition: .notOnQueue(.main))\n        return try E2eeRuntime.shared.engine().callState()\n    }\n",
      ],
    );
  });

  test("the whole-call downgrade confirm called from a call arm", () => {
    worldExpect(
      "G7-gated-call",
      [
        "engine .callConfirmDowngrade outside a dedicated-thread closure of @objc callConfirmDowngrade",
      ],
      [
        PLUGIN,
        W_STATE_ARM,
        '        case "e2ee_call_state":\n            try engine.callConfirmDowngrade()\n            return try engine.callState(groupId: args.string("groupId"))\n',
      ],
    );
  });

  test("the whole-call downgrade confirm as a case label", () => {
    worldExpect(
      "G7-gated-case",
      ["e2ee_call_confirm_downgrade"],
      [
        PLUGIN,
        W_STATE_ARM,
        `${W_STATE_ARM}        case "e2ee_call_confirm_downgrade":\n            return "null"\n`,
      ],
    );
  });
});

describe("phase 2: callFrameKeys only from its own arm (G8b-frame-keys)", () => {
  test("a helper elsewhere fetching frame keys", () => {
    const mutation = [
      SUPPORT,
      "final class NativeConfirmPresenter",
      'func leakKeys() throws -> String {\n    dispatchPrecondition(condition: .notOnQueue(.main))\n    return try E2eeRuntime.shared.engine().callFrameKeys(groupId: "g")\n}\n\nfinal class NativeConfirmPresenter',
    ];
    worldExpect(
      "G8b-frame-keys",
      ["callFrameKeys named in Support.swift"],
      mutation,
    );
    worldExpect(
      "G8b-frame-keys",
      [
        "leakKeys() -> callFrameKeys (only E2eePlugin.runCallPlane[e2ee_call_frame_keys] may reach callFrameKeys)",
      ],
      mutation,
    );
  });

  test("a second arm fetching frame keys", () => {
    worldExpect(
      "G8b-frame-keys",
      ['outside runCallPlane\'s case "e2ee_call_frame_keys"'],
      [
        PLUGIN,
        W_STATE_ARM,
        '        case "e2ee_call_state":\n            _ = try engine.callFrameKeys(groupId: args.string("groupId"))\n            return try engine.callState(groupId: args.string("groupId"))\n',
      ],
    );
  });

  test("another webview entry calling runCallPlane for the keys", () => {
    worldExpect(
      "G8b-frame-keys",
      [
        "SlogaBridgeViewController.userContentController(_:didReceive:) -> E2eePlugin.runCallPlane[e2ee_call_frame_keys] -> callFrameKeys",
      ],
      [
        W_BRIDGE_FILE,
        "    open override func capacitorDidLoad() {",
        '    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {\n        _ = try? E2eePlugin.runCallPlane("e2ee_call_frame_keys", message.body)\n    }\n\n    open override func capacitorDidLoad() {',
      ],
    );
  });

  test("a stored closure over the frame keys", () => {
    worldExpect(
      "G8b-frame-keys",
      ["E2eeRuntime.keysRef"],
      [
        SUPPORT,
        "    private var cached: E2eeEngine?\n",
        '    private var cached: E2eeEngine?\n\n    static let keysRef = { () throws -> String in\n        dispatchPrecondition(condition: .notOnQueue(.main))\n        return try E2eeRuntime.shared.engine().callFrameKeys(groupId: "g")\n    }\n',
      ],
    );
  });

  test("the frame-keys arm no longer fetching them", () => {
    worldExpect(
      "G8b-frame-keys",
      [
        "E2eePlugin.runCallPlane[e2ee_call_frame_keys] not found or does not name callFrameKeys",
      ],
      [
        PLUGIN,
        'return try engine.callFrameKeys(groupId: args.string("groupId"))',
        'return try engine.callState(groupId: args.string("groupId"))',
      ],
    );
  });
});

const W_EMIT_DATA =
  'data: ["group_id": groupId, "epoch": NSNumber(value: epoch)]';
const W_EMIT_TARGET =
  "            let target = KeysChangedRelay.bridge?.plugin(withName: KeysChangedRelay.targetJsName)\n                ?? KeysChangedRelay.plugin\n";
const W_EMIT_HOP = `        DispatchQueue.main.async {\n${W_EMIT_TARGET}            target?.notifyListeners(\n                KeysChangedRelay.event,\n                ${W_EMIT_DATA}\n            )\n        }\n`;
describe("phase 2: the callKeysChanged event (G8b-event)", () => {
  test("the payload keys in the other order, epoch as a bare Int64", () => {
    worldClean("G8b-event", [
      W_RELAY_FILE,
      W_EMIT_DATA,
      'data: ["epoch": epoch, "group_id": groupId]',
    ]);
  });

  test("an extra payload key", () => {
    worldExpect(
      "G8b-event",
      ["the payload keys are exactly group_id and epoch"],
      [
        W_RELAY_FILE,
        W_EMIT_DATA,
        'data: ["group_id": groupId, "epoch": NSNumber(value: epoch), "keys": groupId]',
      ],
    );
  });

  test("a payload value that is not the pair", () => {
    worldExpect(
      "G8b-event",
      ['the payload is exactly ["group_id": groupId, "epoch": epoch]'],
      [
        W_RELAY_FILE,
        '"epoch": NSNumber(value: epoch)',
        '"epoch": NSNumber(value: groupId.count)',
      ],
    );
  });

  test("a payload that is not an inline dictionary", () => {
    worldExpect(
      "G8b-event",
      ["data an inline dictionary literal"],
      [
        W_RELAY_FILE,
        W_EMIT_DATA,
        "data: KeysChangedRelay.payload(groupId, epoch)",
      ],
    );
  });

  test("the event named by a literal, not the constant", () => {
    const mutation = [
      W_RELAY_FILE,
      "                KeysChangedRelay.event,\n",
      '                "callKeysChanged",\n',
    ];
    worldExpect(
      "G8b-event",
      ["the event must be the constant KeysChangedRelay.event"],
      mutation,
    );
    worldExpect(
      "G8b-event",
      ['the "callKeysChanged" literal outside KeysChangedRelay.event'],
      mutation,
    );
  });

  test("the constant renamed", () => {
    worldExpect(
      "G8b-event",
      ["KeysChangedRelay.event must be declared once"],
      [
        W_RELAY_FILE,
        'static let event = "callKeysChanged"',
        'static let event = "callKeysChangedV2"',
      ],
    );
  });

  test("the constant made mutable", () => {
    worldExpect(
      "G8b-event",
      ["KeysChangedRelay.event must be declared once"],
      [
        W_RELAY_FILE,
        'static let event = "callKeysChanged"',
        'static var event = "callKeysChanged"',
      ],
    );
  });

  test("an emit without the main-queue hop", () => {
    worldExpect(
      "G8b-event",
      ["inside DispatchQueue.main.async"],
      [
        W_RELAY_FILE,
        W_EMIT_HOP,
        `        KeysChangedRelay.plugin?.notifyListeners(\n            KeysChangedRelay.event,\n            ${W_EMIT_DATA}\n        )\n`,
        // (the target lookup goes too: only the hop is under test)
      ],
    );
  });

  test("a second relay emit", () => {
    worldExpect(
      "G8b-event",
      ["must emit callKeysChanged exactly once (found 2"],
      [
        W_RELAY_FILE,
        "        deliver(groupId, epoch)\n",
        '        deliver(groupId, epoch)\n        KeysChangedRelay.plugin?.notifyListeners(KeysChangedRelay.event, data: ["group_id": groupId, "epoch": epoch])\n',
      ],
    );
  });

  test("the key event emitted from the E2ee plugin", () => {
    // A rule W3 already had: pinned here to the PLUGIN line, not the relay's.
    worldExpect(
      "G8b-event",
      [
        /^G8b-event E2eePlugin\.swift:\d+ notifyListeners only in E2eePlugin\.load/,
      ],
      [
        PLUGIN,
        "        super.load()\n",
        '        super.load()\n        notifyListeners(KeysChangedRelay.event, data: ["group_id": "g", "epoch": 1])\n',
      ],
    );
  });
});

describe("phase 2: webview entries are reachability roots", () => {
  test("an @objc plugin method of another file reaching a native-only method", () => {
    // Reported FROM start itself (root first): a path into start from
    // another root (thread.start() is a name edge) would not prove start
    // is a root.
    worldExpect(
      "G8b-reach",
      [
        /^G8b-reach CallAudioSession\.swift:\d+ SlogaCallAudioPlugin\.start\(_:\) -> attachmentForExport \(root may reach: none\)$/,
      ],
      [
        W_AUDIO_FILE,
        "            call.resolve()\n        }\n    }\n\n    @objc func stop(",
        "            call.resolve()\n        }\n        _ = attachmentForExport\n    }\n\n    @objc func stop(",
      ],
    );
  });

  test("the key-push callback reaching a native-only method", () => {
    worldExpect(
      "G8b-reach",
      [
        /^G8b-reach KeysChangedRelay\.swift:\d+ KeysChangedRelay\.keysChanged\(groupId:epoch:\) -> recoveryOpen \(root may reach: none\)$/,
      ],
      [
        W_RELAY_FILE,
        "        deliver(groupId, epoch)\n",
        "        deliver(groupId, epoch)\n        _ = recoveryOpen\n",
      ],
    );
  });
});

describe("phase 2: the SlogaCallAudio plugin (G8c-audio-plugin)", () => {
  test("a third @objc plugin method", () => {
    worldExpect(
      "G8c-audio-plugin",
      ["an @objc member other than start/stop"],
      [
        W_AUDIO_FILE,
        "    @objc func stop(_ call: CAPPluginCall) {",
        "    @objc func setMode(_ call: CAPPluginCall) {\n        call.resolve()\n    }\n\n    @objc func stop(_ call: CAPPluginCall) {",
      ],
    );
  });

  test("a third plugin method in pluginMethods", () => {
    worldExpect(
      "G8c-audio-plugin",
      ["pluginMethods must be exactly [start, stop]"],
      [
        W_AUDIO_FILE,
        '        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),\n',
        '        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),\n        CAPPluginMethod(name: "setMode", returnType: CAPPluginReturnPromise),\n',
      ],
    );
  });

  test("pluginMethods extended from a variable", () => {
    worldExpect(
      "G8c-audio-plugin",
      ["pluginMethods must be exactly [start, stop]"],
      [
        W_AUDIO_FILE,
        '        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),\n    ]\n',
        '        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),\n        extraMethods,\n    ]\n',
      ],
    );
  });

  test("another jsName", () => {
    worldExpect(
      "G8c-audio-plugin",
      ['jsName must be "SlogaCallAudio"'],
      [
        W_AUDIO_FILE,
        'public let jsName = "SlogaCallAudio"',
        'public let jsName = "E2ee"',
      ],
    );
  });

  test("the audio plugin reaching for the E2EE core", () => {
    worldExpect(
      "G8c-audio-plugin",
      ["names E2eeRuntime"],
      [
        W_AUDIO_FILE,
        "            call.resolve()\n        }\n    }\n\n    @objc func stop(",
        "            call.resolve()\n            _ = E2eeRuntime.shared\n        }\n    }\n\n    @objc func stop(",
      ],
    );
  });

  test("a third Capacitor plugin class", () => {
    worldExpect(
      "G8c-audio-plugin",
      ["Capacitor plugin class DebugPlugin"],
      [
        SUPPORT,
        "final class NativeConfirmPresenter",
        "final class DebugPlugin: CAPPlugin {}\n\nfinal class NativeConfirmPresenter",
      ],
    );
  });

  test("the audio plugin registered without arming it", () => {
    worldExpect(
      "G8c-audio-plugin",
      ["must be armed, then built once"],
      [W_BRIDGE_FILE, "                SlogaCallAudioPlugin.arm()\n", ""],
    );
  });

  test("the audio plugin registered outside the guarded block", () => {
    worldExpect(
      "G8c-audio-plugin",
      ["must be armed, then built once"],
      [
        W_BRIDGE_FILE,
        "                bridge.registerPluginInstance(SlogaCallAudioPlugin())\n            }\n",
        "            }\n            bridge.registerPluginInstance(SlogaCallAudioPlugin())\n",
      ],
    );
  });

  test("CallAudioSession.swift missing", () => {
    const root = world();
    unlinkSync(join(root, W_AUDIO_FILE));
    const lines = violationsOf(run(root));
    assert.ok(
      lines.some(
        (l) =>
          l.startsWith("G8c-audio-plugin ") &&
          l.includes("CallAudioSession.swift not found"),
      ),
      lines.join("\n"),
    );
  });
});

describe("phase 2: the __slogaIosCaps user script (G8c-ios-caps)", () => {
  const capsExpect = (needles, search, replacement, rel = W_BRIDGE_FILE) =>
    worldExpect("G8c-ios-caps", needles, [rel, search, replacement]);

  test("injected into every frame", () => {
    capsExpect(
      ["WKUserScript must be exactly"],
      "forMainFrameOnly: true",
      "forMainFrameOnly: false",
    );
  });

  test("injected at document end", () => {
    capsExpect(
      ["WKUserScript must be exactly"],
      "injectionTime: .atDocumentStart",
      "injectionTime: .atDocumentEnd",
    );
  });

  test("a second capability next to mediaE2EE", () => {
    capsExpect(
      ["the __slogaIosCaps script must be exactly"],
      String.raw`mediaE2EE:\(flag)}`,
      String.raw`mediaE2EE:\(flag),voice:true}`,
    );
  });

  test("a writable global", () => {
    capsExpect(
      ["the __slogaIosCaps script must be exactly"],
      "}),writable:false,",
      "}),writable:true,",
    );
  });

  test("two interpolations", () => {
    capsExpect(
      ["the __slogaIosCaps script must be exactly"],
      String.raw`mediaE2EE:\(flag)}`,
      String.raw`mediaE2EE:\(flag)\(flag)}`,
    );
  });

  test("an interpolation that is not the literal bool", () => {
    capsExpect(
      ["must be a literal bool"],
      'let flag = mediaE2EE ? "true" : "false"',
      'let flag = mediaE2EE ? "true" : UserDefaults.standard.string(forKey: "caps") ?? ""',
    );
  });

  test("a reassignable flag", () => {
    capsExpect(
      ["must be a literal bool"],
      'let flag = mediaE2EE ? "true" : "false"',
      'var flag = mediaE2EE ? "true" : "false"',
    );
  });

  test("the bool forced on at the call site", () => {
    capsExpect(
      ["WKUserScript must be exactly"],
      "source: Self.capsScriptSource(mediaE2EE: mediaE2EE),",
      "source: Self.capsScriptSource(mediaE2EE: true),",
    );
  });

  test("the bool read from something other than the Info.plist YES", () => {
    capsExpect(["WKUserScript must be exactly"], '== "YES"\n', '!= "NO"\n');
  });

  test("the Info.plist key renamed", () => {
    capsExpect(
      ["WKUserScript must be exactly"],
      'static let mediaE2EEInfoKey = "SlogaMediaE2EE"',
      'static let mediaE2EEInfoKey = "SlogaMediaE2EEDebug"',
    );
  });

  test("a second WKUserScript", () => {
    capsExpect(
      ["exactly one WKUserScript( in the sources"],
      "        super.capacitorDidLoad()\n",
      '        super.capacitorDidLoad()\n        _ = WKUserScript(source: "window.x=1", injectionTime: .atDocumentStart, forMainFrameOnly: true)\n',
    );
  });

  test("a second addUserScript", () => {
    const line =
      "            capBridge.webViewDelegationHandler.contentController.addUserScript(script)\n";
    capsExpect(["exactly one addUserScript("], line, `${line}${line}`);
  });

  test("the global named in another file", () => {
    capsExpect(
      ["exactly one string literal may name __slogaIosCaps"],
      "func rejectJson(for error: Error) -> String {\n",
      'func rejectJson(for error: Error) -> String {\n    _ = "__slogaIosCaps"\n',
      SUPPORT,
    );
  });

  test("slogaShell anywhere", () => {
    capsExpect(
      ["names slogaShell"],
      "func rejectJson(for error: Error) -> String {\n",
      'func rejectJson(for error: Error) -> String {\n    _ = "window.slogaShell"\n',
      SUPPORT,
    );
  });

  test("the contract's other shape: the literal inline, built where it is added", () => {
    // A positive: the script literal passed straight as `source:`, its
    // interpolation a ternary over a let bound to the Info.plist read.
    worldClean(
      "G8c-ios-caps",
      [W_BRIDGE_FILE, `${W_CAPS_LINE}\n`, '        return ""\n'],
      [
        W_BRIDGE_FILE,
        "                source: Self.capsScriptSource(mediaE2EE: mediaE2EE),\n",
        `                source: ${W_CAPS_LINE.trim().slice("return ".length)},\n`,
      ],
      [
        W_BRIDGE_FILE,
        "            let script = WKUserScript(",
        '            let flag = mediaE2EE ? "true" : "false"\n            let script = WKUserScript(',
      ],
    );
  });
});

const W_ATTACH =
  "                KeysChangedRelay.attach(e2ee, bridge: bridge)\n";
const W_REGISTER_E2EE = "                bridge.registerPluginInstance(e2ee)\n";
describe("W2 Stage 5: the key push attached to the registered instance (G8b-relay-attach)", () => {
  test("attached from E2eePlugin.load (the MINOR 3 shape)", () => {
    const mutation = [
      PLUGIN,
      "        super.load()\n",
      "        super.load()\n        KeysChangedRelay.attach(self)\n",
    ];
    worldExpect(
      "G8b-relay-attach",
      ["KeysChangedRelay.attach in E2eePlugin.swift"],
      mutation,
    );
    worldExpect("G8b-relay-attach", ["(found 2)"], mutation);
  });

  test("never attached", () => {
    worldExpect(
      "G8b-relay-attach",
      ["(found 0)"],
      [W_BRIDGE_FILE, W_ATTACH, ""],
    );
  });

  test("attached to a fresh instance, not the registered one", () => {
    worldExpect(
      "G8b-relay-attach",
      ["exactly one KeysChangedRelay.attach(x, bridge: b)"],
      [
        W_BRIDGE_FILE,
        W_ATTACH,
        "                KeysChangedRelay.attach(E2eePlugin(), bridge: bridge)\n",
      ],
    );
  });

  test("attached before the instance is registered", () => {
    worldExpect(
      "G8b-relay-attach",
      ["exactly one KeysChangedRelay.attach(x, bridge: b)"],
      [
        W_BRIDGE_FILE,
        `${W_REGISTER_E2EE}                // The key push goes to this instance only.\n${W_ATTACH}`,
        `${W_ATTACH}${W_REGISTER_E2EE}`,
      ],
    );
  });

  test("attached outside the guarded block", () => {
    worldExpect(
      "G8b-relay-attach",
      ["exactly one KeysChangedRelay.attach(x, bridge: b)"],
      [
        W_BRIDGE_FILE,
        "                E2eePlugin.arm()\n                SlogaCallAudioPlugin.arm()\n                let e2ee = E2eePlugin()\n" +
          `${W_REGISTER_E2EE}                // The key push goes to this instance only.\n${W_ATTACH}`,
        "                E2eePlugin.arm()\n                SlogaCallAudioPlugin.arm()\n",
      ],
      [
        W_BRIDGE_FILE,
        "        if let bridge = bridge {\n",
        `        let e2ee = E2eePlugin()\n        bridge?.registerPluginInstance(e2ee)\n        KeysChangedRelay.attach(e2ee, bridge: bridge)\n        if let bridge = bridge {\n`,
      ],
    );
  });

  test("a second E2eePlugin instance built next to the registered one", () => {
    worldExpect(
      "G8b-relay-attach",
      ["exactly one KeysChangedRelay.attach(x, bridge: b)"],
      [
        W_BRIDGE_FILE,
        "                let e2ee = E2eePlugin()\n",
        "                let e2ee = E2eePlugin()\n                _ = E2eePlugin()\n",
      ],
    );
  });

  test("attached without the bridge (the relay could not resolve the live instance)", () => {
    worldExpect(
      "G8b-relay-attach",
      ["exactly one KeysChangedRelay.attach(x, bridge: b)"],
      [
        W_BRIDGE_FILE,
        W_ATTACH,
        "                KeysChangedRelay.attach(e2ee)\n",
      ],
    );
  });

  test("attached with a bridge other than the one it was registered on", () => {
    worldExpect(
      "G8b-relay-attach",
      ["exactly one KeysChangedRelay.attach(x, bridge: b)"],
      [
        W_BRIDGE_FILE,
        W_ATTACH,
        "                KeysChangedRelay.attach(e2ee, bridge: otherBridge)\n",
      ],
    );
  });

  test("the emit target looked up under another jsName", () => {
    worldExpect(
      "G8b-relay-attach",
      ['targetJsName is "SlogaCallAudio"'],
      [
        W_RELAY_FILE,
        'static let targetJsName = "E2ee"',
        'static let targetJsName = "SlogaCallAudio"',
      ],
    );
  });

  test("the emit target looked up by an inline name", () => {
    worldExpect(
      "G8b-relay-attach",
      ["plugin(withName:) only in"],
      [
        W_RELAY_FILE,
        "plugin(withName: KeysChangedRelay.targetJsName)",
        'plugin(withName: "E2ee")',
      ],
    );
  });

  test("a plugin looked up by name outside the relay", () => {
    worldExpect(
      "G8b-relay-attach",
      ["plugin(withName:) only in"],
      [
        W_BRIDGE_FILE,
        W_ATTACH,
        `${W_ATTACH}                _ = bridge.plugin(withName: "E2ee")\n`,
      ],
    );
  });

  test("the attach function taken as a value", () => {
    worldExpect(
      "G8b-relay-attach",
      ["(found 2)"],
      [
        SUPPORT,
        "func rejectJson(for error: Error) -> String {\n",
        "func rejectJson(for error: Error) -> String {\n    _ = KeysChangedRelay.attach\n",
      ],
    );
  });
});

describe("W2 Stage 5: the bridge's eval channels (G8b-event)", () => {
  for (const [what, line] of [
    ["eval(js:)", '            bridge.eval(js: "window.x = 1")\n'],
    [
      "evalWithPlugin",
      '            bridge.evalWithPlugin(E2eePlugin.self, js: "window.x = 1")\n',
    ],
  ]) {
    test(`${what} from the bridge view controller`, () => {
      worldExpect(
        "G8b-event",
        ["would reach the page outside the one pinned event"],
        [
          W_BRIDGE_FILE,
          "        if let bridge = bridge {\n",
          `        if let bridge = bridge {\n${line}`,
        ],
      );
    });
  }
});

describe("W2 Stage 5: no logging anywhere (G8b-log)", () => {
  for (const [what, line] of [
    ["print", "        print(groupId)\n"],
    ["debugPrint", "        debugPrint(epoch)\n"],
    ["NSLog", '        NSLog("%@", groupId)\n'],
    ["os_log", '        os_log("%{public}@", groupId)\n'],
    ["dump", "        dump(groupId)\n"],
    [
      "Logger",
      '        Logger(subsystem: "gg.sloga", category: "e2ee").debug("\\(groupId)")\n',
    ],
    ["CAPLog", '        CAPLog.print("x")\n'],
    ["print as a value", "        [groupId].forEach(print)\n"],
  ]) {
    test(`${what} in the key-push callback`, () => {
      worldExpect(
        "G8b-log",
        ["nothing here is logged"],
        [
          W_RELAY_FILE,
          "        deliver(groupId, epoch)\n",
          `        deliver(groupId, epoch)\n${line}`,
        ],
      );
    });
  }

  test("a parameter label named print is not logging", () => {
    worldClean("G8b-log", [
      SUPPORT,
      "func rejectJson(for error: Error) -> String {\n",
      "func rejectJson(for error: Error) -> String {\n    _ = String(describing: error, print: false)\n",
    ]);
  });
});

describe("W2 Stage 5: the call audio plugin is final (G8c-audio-plugin)", () => {
  test("not final", () => {
    worldExpect(
      "G8c-audio-plugin",
      ["must be declared final"],
      [
        W_AUDIO_FILE,
        "public final class SlogaCallAudioPlugin",
        "public class SlogaCallAudioPlugin",
      ],
    );
  });

  test("open", () => {
    worldExpect(
      "G8c-audio-plugin",
      ["must be declared final"],
      [
        W_AUDIO_FILE,
        "public final class SlogaCallAudioPlugin",
        "open class SlogaCallAudioPlugin",
      ],
    );
  });

  test("the E2ee plugin registered inline still counts as its registration", () => {
    // The pre-Stage-5 form, without the attach the relay rule wants: only
    // the audio rule's view of the registration is checked here.
    worldClean(
      "G8c-audio-plugin",
      [
        W_BRIDGE_FILE,
        `                let e2ee = E2eePlugin()\n${W_REGISTER_E2EE}`,
        "                bridge.registerPluginInstance(E2eePlugin())\n",
      ],
      [W_BRIDGE_FILE, W_ATTACH, ""],
    );
  });
});

const W_REJECT_HEAD = "func rejectJson(for error: Error) -> String {\n";
const inReject = (line) => [SUPPORT, W_REJECT_HEAD, `${W_REJECT_HEAD}${line}`];
describe("W2 re-review: no dispatch by name (G8b-dynamic)", () => {
  for (const [what, line] of [
    [
      "NSSelectorFromString",
      '    _ = NSSelectorFromString("evaluateJavaScript:")\n',
    ],
    ["Selector(string)", '    _ = Selector("evaluateJavaScript:")\n'],
    [
      "a Selector string literal",
      '    let s: Selector = "evaluateJavaScript:"\n    _ = s\n',
    ],
    [".perform(", "    _ = (error as AnyObject).perform(nil)\n"],
    ["bare perform(#selector", "    perform(#selector(NSObject.copy))\n"],
    [
      "value(forKey:)",
      '    _ = (error as AnyObject).value(forKey: "webView")\n',
    ],
    [
      "value(forKeyPath:)",
      '    _ = (error as AnyObject).value(forKeyPath: "bridge.webView")\n',
    ],
    [
      "setValue(_:forKey:)",
      '    (error as AnyObject).setValue(nil, forKey: "delegate")\n',
    ],
    [
      "setValuesForKeys",
      '    (error as AnyObject).setValuesForKeys(["a": 1])\n',
    ],
  ]) {
    test(what, () => {
      worldExpect("G8b-dynamic", ["dynamic dispatch by name"], inReject(line));
    });
  }

  test("the real tree's own forms stay allowed: header setValue, a local perform, #selector", () => {
    worldClean(
      "G8b-dynamic",
      inReject(
        '    var request = URLRequest(url: URL(fileURLWithPath: "/"))\n    request.setValue("a", forHTTPHeaderField: "b")\n    _ = perform(request, cap: 1)\n    _ = #selector(NSObject.copy)\n',
      ),
    );
  });

  test("a setValue( with any other shape", () => {
    worldExpect(
      "G8b-dynamic",
      ["setValue(_:forHTTPHeaderField:extra:)"],
      inReject(
        '    request.setValue("a", forHTTPHeaderField: "b", extra: 1)\n',
      ),
    );
  });
});

describe("W2 re-review: more log sinks, and the ternary bypass (G8b-log)", () => {
  for (const [what, line] of [
    ["NSLogv", '    NSLogv("%@", getVaList([error.localizedDescription]))\n'],
    ["fputs", "    fputs(error.localizedDescription, stderr)\n"],
    ["OSLog", '    _ = OSLog(subsystem: "gg.sloga", category: "e2ee")\n'],
    ["os_signpost", '    os_signpost(.event, log: .default, name: "x")\n'],
    [
      "FileHandle.standardError",
      "    FileHandle.standardError.write(Data())\n",
    ],
    [
      "FileHandle.standardOutput",
      "    FileHandle.standardOutput.write(Data())\n",
    ],
    [
      "print handed out by a ternary",
      "    let sink: (Any) -> Void = error is E2eeReject ? print : { _ in }\n    sink(error)\n",
    ],
  ]) {
    test(what, () => {
      worldExpect("G8b-log", ["nothing here is logged"], inReject(line));
    });
  }
});

describe("W2 re-review: both plugins final, never subclassed or extended elsewhere (G8c-plugin-final)", () => {
  test("E2eePlugin not final", () => {
    worldExpect(
      "G8c-plugin-final",
      ["class E2eePlugin must be declared final"],
      [PLUGIN, "public final class E2eePlugin:", "public class E2eePlugin:"],
    );
  });

  test("E2eePlugin open", () => {
    worldExpect(
      "G8c-plugin-final",
      ["class E2eePlugin must be declared final"],
      [PLUGIN, "public final class E2eePlugin:", "open class E2eePlugin:"],
    );
  });

  test("a subclass of E2eePlugin", () => {
    worldExpect(
      "G8c-plugin-final",
      ["DebugE2ee inherits from E2eePlugin"],
      [
        SUPPORT,
        "final class NativeConfirmPresenter",
        "final class DebugE2ee: E2eePlugin {}\n\nfinal class NativeConfirmPresenter",
      ],
    );
  });

  test("a subclass of SlogaCallAudioPlugin", () => {
    worldExpect(
      "G8c-plugin-final",
      ["LoudAudio inherits from SlogaCallAudioPlugin"],
      [
        SUPPORT,
        "final class NativeConfirmPresenter",
        "final class LoudAudio: SlogaCallAudioPlugin {}\n\nfinal class NativeConfirmPresenter",
      ],
    );
  });

  test("E2eePlugin extended in another file", () => {
    worldExpect(
      "G8c-plugin-final",
      ["extension E2eePlugin outside E2eePlugin.swift"],
      [
        SUPPORT,
        "final class NativeConfirmPresenter",
        "extension E2eePlugin {\n    @objc func peek(_ call: CAPPluginCall) {\n        call.resolve()\n    }\n}\n\nfinal class NativeConfirmPresenter",
      ],
    );
  });

  test("an extension in the plugin's own file stays allowed", () => {
    worldClean("G8c-plugin-final", [
      PLUGIN,
      "private struct E2eeCallArgs {",
      "private extension E2eePlugin {\n    static func helper() {}\n}\n\nprivate struct E2eeCallArgs {",
    ]);
  });
});

describe("phase 2 rules on the real tree's own shapes", () => {
  const REAL_RELAY = `${SOURCES}/KeysChangedRelay.swift`;
  const REAL_AUDIO = `${SOURCES}/CallAudioSession.swift`;
  const REAL_BRIDGE = `${SOURCES}/SlogaBridgeViewController.swift`;

  test("a second call arm fetching frame keys", () => {
    expectViolation("G8b-frame-keys", [
      PLUGIN,
      '            return try engine.callState(groupId: args.string("groupId"))\n',
      '            _ = try engine.callFrameKeys(groupId: args.string("groupId"))\n            return try engine.callState(groupId: args.string("groupId"))\n',
    ]);
  });

  test("an extra key in the relay payload", () => {
    expectViolationWith(
      "G8b-event",
      ["the payload keys are exactly group_id and epoch"],
      [
        REAL_RELAY,
        '"epoch": NSNumber(value: epoch)]',
        '"epoch": NSNumber(value: epoch), "x": groupId]',
      ],
    );
  });

  test("the key push attached back in E2eePlugin.load", () => {
    expectViolationWith(
      "G8b-relay-attach",
      ["KeysChangedRelay.attach in E2eePlugin.swift"],
      [
        PLUGIN,
        "        super.load()\n",
        "        super.load()\n        KeysChangedRelay.attach(self)\n",
      ],
    );
  });

  test("E2eePlugin no longer final", () => {
    expectViolationWith(
      "G8c-plugin-final",
      ["class E2eePlugin must be declared final"],
      [PLUGIN, "public final class E2eePlugin:", "public class E2eePlugin:"],
    );
  });

  test("the key push attached without its bridge (pre-L2d)", () => {
    expectViolationWith(
      "G8b-relay-attach",
      ["exactly one KeysChangedRelay.attach(x, bridge: b)"],
      [
        `${SOURCES}/SlogaBridgeViewController.swift`,
        "KeysChangedRelay.attach(e2ee, bridge: bridge)",
        "KeysChangedRelay.attach(e2ee)",
      ],
    );
  });

  test("the call audio plugin no longer final", () => {
    expectViolationWith(
      "G8c-audio-plugin",
      ["must be declared final"],
      [
        REAL_AUDIO,
        "public final class SlogaCallAudioPlugin",
        "public class SlogaCallAudioPlugin",
      ],
    );
  });

  test("the caps script in every frame", () => {
    expectViolation("G8c-ios-caps", [
      REAL_BRIDGE,
      "forMainFrameOnly: true",
      "forMainFrameOnly: false",
    ]);
  });

  test("a third audio plugin method", () => {
    expectViolation("G8c-audio-plugin", [
      REAL_AUDIO,
      '        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),\n',
      '        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),\n        CAPPluginMethod(name: "route", returnType: CAPPluginReturnPromise),\n',
    ]);
  });
});

// ------------------------------------------------- passkeys (plan Step 1)

const W_PASSKEY_REGISTER =
  "                bridge.registerPluginInstance(PasskeyPlugin())\n";
const W_PASSKEY_ARM = "                PasskeyPlugin.arm()\n";
const W_PASSKEY_UV =
  "            registration.userVerificationPreference = .required\n";
const W_PASSKEY_AVAILABLE = '        call.resolve(["available": true])\n';
const W_PASSKEY_LAST_METHOD =
  '        CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise),\n';
const W_WIRE_MEMBER = "    static func member(_ key: String) -> String {\n";
const W_WIRE_RESULTS = '"clientExtensionResults": [String: Any](),';

describe("passkeys: the Passkey plugin behind the main-frame guard (G8d-passkey-plugin)", () => {
  const pluginExpect = (needles, ...mutations) =>
    worldExpect("G8d-passkey-plugin", needles, ...mutations);

  test("registered outside the guarded block", () => {
    pluginExpect(
      ["PasskeyPlugin must be armed, then built once"],
      [W_BRIDGE_FILE, W_PASSKEY_REGISTER, ""],
      [
        W_BRIDGE_FILE,
        "                bridge.registerPluginInstance(SlogaCallAudioPlugin())\n            }\n",
        `                bridge.registerPluginInstance(SlogaCallAudioPlugin())\n            }\n${W_PASSKEY_REGISTER}`,
      ],
    );
  });

  test("registered in a block that does not test the guard", () => {
    pluginExpect(
      ["PasskeyPlugin must be armed, then built once"],
      [
        W_BRIDGE_FILE,
        "            if MainFrameBridgeGuard.install(on: bridge) != nil {\n",
        "            if bridge.config.localURL.scheme != nil {\n",
      ],
    );
  });

  test("registered without arming it", () => {
    pluginExpect(
      ["PasskeyPlugin must be armed, then built once"],
      [W_BRIDGE_FILE, W_PASSKEY_ARM, ""],
    );
  });

  test("armed after it is registered", () => {
    pluginExpect(
      ["PasskeyPlugin must be armed, then built once"],
      [W_BRIDGE_FILE, W_PASSKEY_ARM, ""],
      [W_BRIDGE_FILE, W_PASSKEY_REGISTER, W_PASSKEY_REGISTER + W_PASSKEY_ARM],
    );
  });

  test("registered through a variable, not built in place", () => {
    pluginExpect(
      ["PasskeyPlugin must be armed, then built once"],
      [
        W_BRIDGE_FILE,
        W_PASSKEY_REGISTER,
        "                let passkey = PasskeyPlugin()\n                bridge.registerPluginInstance(passkey)\n",
      ],
    );
  });

  test("a second instance built somewhere else", () => {
    pluginExpect(
      ["PasskeyPlugin must be armed, then built once"],
      inReject("    _ = PasskeyPlugin()\n"),
    );
  });

  test("the class handed out as a type (registerPluginType)", () => {
    pluginExpect(
      ["PasskeyPlugin must be armed, then built once"],
      inReject("    _ = PasskeyPlugin.self\n"),
    );
  });

  test("a fourth @objc plugin method", () => {
    pluginExpect(
      ["an @objc member other than isAvailable/create/get"],
      [
        W_PASSKEY_FILE,
        "    @objc func get(_ call: CAPPluginCall) {",
        "    @objc func export(_ call: CAPPluginCall) {\n        call.resolve()\n    }\n\n    @objc func get(_ call: CAPPluginCall) {",
      ],
    );
  });

  test("a fourth plugin method in pluginMethods", () => {
    pluginExpect(
      ["pluginMethods must be exactly [isAvailable, create, get]"],
      [
        W_PASSKEY_FILE,
        W_PASSKEY_LAST_METHOD,
        `${W_PASSKEY_LAST_METHOD}        CAPPluginMethod(name: "export", returnType: CAPPluginReturnPromise),\n`,
      ],
    );
  });

  test("a plugin method removed", () => {
    pluginExpect(
      ["pluginMethods must be exactly [isAvailable, create, get]"],
      [W_PASSKEY_FILE, W_PASSKEY_LAST_METHOD, ""],
    );
  });

  test("another jsName", () => {
    pluginExpect(
      ['jsName must be "Passkey"'],
      [
        W_PASSKEY_FILE,
        'public let jsName = "Passkey"',
        'public let jsName = "E2ee"',
      ],
    );
  });

  test("not final", () => {
    const mutation = [
      W_PASSKEY_FILE,
      "public final class PasskeyPlugin",
      "public class PasskeyPlugin",
    ];
    pluginExpect(["must be declared final"], mutation);
    worldExpect(
      "G8c-plugin-final",
      ["class PasskeyPlugin must be declared final"],
      mutation,
    );
  });

  test("a subclass of PasskeyPlugin", () => {
    worldExpect(
      "G8c-plugin-final",
      ["LoosePasskey inherits from PasskeyPlugin"],
      [
        SUPPORT,
        "final class NativeConfirmPresenter",
        "final class LoosePasskey: PasskeyPlugin {}\n\nfinal class NativeConfirmPresenter",
      ],
    );
  });

  test("the passkey plugin reaching for the E2EE core", () => {
    pluginExpect(
      ["names E2eeRuntime"],
      [
        W_PASSKEY_FILE,
        W_PASSKEY_AVAILABLE,
        `${W_PASSKEY_AVAILABLE}        _ = E2eeRuntime.shared\n`,
      ],
    );
  });

  test("PasskeyPlugin.swift missing", () => {
    const root = world();
    unlinkSync(join(root, W_PASSKEY_FILE));
    const lines = violationsOf(run(root));
    assert.ok(
      lines.some(
        (l) =>
          l.startsWith("G8d-passkey-plugin ") &&
          l.includes("PasskeyPlugin.swift not found"),
      ),
      lines.join("\n"),
    );
  });

  test("a passkey method is a reachability root", () => {
    worldExpect(
      "G8b-reach",
      [
        /^G8b-reach PasskeyPlugin\.swift:\d+ PasskeyPlugin\.isAvailable\(_:\) -> attachmentForExport \(root may reach: none\)$/,
      ],
      [
        W_PASSKEY_FILE,
        W_PASSKEY_AVAILABLE,
        `${W_PASSKEY_AVAILABLE}        _ = attachmentForExport\n`,
      ],
    );
  });

  test("the passkey method named get is a root too, not an accessor block", () => {
    const body =
      '        call.resolve(["credentialJson": PasskeyWire.credentialJSON("id")])\n';
    worldExpect(
      "G8b-reach",
      [
        /^G8b-reach PasskeyPlugin\.swift:\d+ PasskeyPlugin\.get\(_:\) -> attachmentForExport \(root may reach: none\)$/,
      ],
      [W_PASSKEY_FILE, body, `${body}        _ = attachmentForExport\n`],
    );
  });
});

describe("passkeys: no WebAuthn extension in or out, rule R1 (G8d-passkey-extensions)", () => {
  const r1Expect = (needles, ...mutations) =>
    worldExpect("G8d-passkey-extensions", needles, ...mutations);

  test("prf set on the registration request", () => {
    r1Expect(
      ["prf in the sources"],
      [
        W_PASSKEY_FILE,
        W_PASSKEY_UV,
        `${W_PASSKEY_UV}            registration.prf = .checkForSupport\n`,
      ],
    );
  });

  test("a PRF input type named", () => {
    r1Expect(
      ["ASAuthorizationPublicKeyCredentialPRFAssertionInput in the sources"],
      [
        W_PASSKEY_FILE,
        W_PASSKEY_UV,
        `${W_PASSKEY_UV}            _ = ASAuthorizationPublicKeyCredentialPRFAssertionInput.self\n`,
      ],
    );
  });

  test("the PRF output read from a credential", () => {
    r1Expect(
      ["prf in the sources"],
      [
        W_PASSKEY_FILE,
        W_PASSKEY_AVAILABLE,
        `${W_PASSKEY_AVAILABLE}        _ = (call as AnyObject).prf\n`,
      ],
    );
  });

  test("largeBlob set on the registration request", () => {
    r1Expect(
      ["largeBlob in the sources"],
      [
        W_PASSKEY_FILE,
        W_PASSKEY_UV,
        `${W_PASSKEY_UV}            registration.largeBlob = nil\n`,
      ],
    );
  });

  test("prf in a file other than the passkey ones", () => {
    r1Expect(
      ["prf in the sources"],
      inReject("    _ = (error as AnyObject).prf\n"),
    );
  });

  test("a string literal naming prf, any file", () => {
    r1Expect(
      ['a string literal naming "prf"'],
      inReject('    _ = ["prf": 1]\n'),
    );
  });

  test("the options' extensions member looked up", () => {
    r1Expect(
      ['a string literal naming "extensions" in PasskeyWire.swift'],
      [
        W_PASSKEY_WIRE_FILE,
        W_WIRE_MEMBER,
        `${W_WIRE_MEMBER}        _ = ["extensions": key]\n`,
      ],
    );
  });

  test("an extension-named identifier in the passkey files", () => {
    r1Expect(
      ["extensionInputs in PasskeyWire.swift"],
      [
        W_PASSKEY_WIRE_FILE,
        W_WIRE_MEMBER,
        `${W_WIRE_MEMBER}        let extensionInputs = key\n        _ = extensionInputs\n`,
      ],
    );
  });

  test("clientExtensionResults filled from a value", () => {
    r1Expect(
      ["written exactly once"],
      [
        W_PASSKEY_WIRE_FILE,
        W_WIRE_RESULTS,
        '"clientExtensionResults": ["id": id],',
      ],
    );
  });

  test("clientExtensionResults filled from a variable", () => {
    r1Expect(
      ["written exactly once"],
      [W_PASSKEY_WIRE_FILE, W_WIRE_RESULTS, '"clientExtensionResults": id,'],
    );
  });

  test("a second clientExtensionResults, written by the plugin", () => {
    r1Expect(
      ["(found 2)"],
      [
        W_PASSKEY_FILE,
        W_PASSKEY_AVAILABLE,
        '        call.resolve(["available": true, "clientExtensionResults": 1])\n',
      ],
    );
  });

  test("clientExtensionResults no longer written", () => {
    r1Expect(
      ["(found 0)"],
      [W_PASSKEY_WIRE_FILE, `            ${W_WIRE_RESULTS}\n`, ""],
    );
  });

  test("a system credential type named outside PasskeyPlugin.swift", () => {
    r1Expect(
      ["ASAuthorizationController outside PasskeyPlugin.swift"],
      inReject("    _ = ASAuthorizationController.self\n"),
    );
  });

  test("PasskeyWire.swift missing", () => {
    const root = world();
    unlinkSync(join(root, W_PASSKEY_WIRE_FILE));
    const lines = violationsOf(run(root));
    assert.ok(
      lines.some(
        (l) =>
          l.startsWith("G8d-passkey-extensions ") &&
          l.includes("PasskeyWire.swift not found"),
      ),
      lines.join("\n"),
    );
  });

  test("a comment may name what is forbidden, and the extension keyword stays", () => {
    worldClean(
      "G8d-passkey-extensions",
      [
        W_PASSKEY_FILE,
        W_PASSKEY_UV,
        `${W_PASSKEY_UV}            // Never PRF, never largeBlob, never the options' "extensions".\n`,
      ],
      [
        W_PASSKEY_WIRE_FILE,
        "enum PasskeyWire {\n",
        "extension PasskeyWire {\n    static let unused = 0\n}\n\nenum PasskeyWire {\n",
      ],
    );
  });
});

describe("passkey rules on the real tree's own shapes", () => {
  const REAL_BRIDGE = `${SOURCES}/SlogaBridgeViewController.swift`;
  const REAL_PASSKEY = `${SOURCES}/PasskeyPlugin.swift`;
  const REAL_WIRE = `${SOURCES}/PasskeyWire.swift`;
  const REAL_CREATE_UV =
    "        registration.userVerificationPreference = preference(creation.userVerification)\n";
  const REAL_GET_UV =
    "        request.userVerificationPreference = preference(assertion.userVerification)\n";
  const REAL_LAST_METHOD =
    '        CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise),\n';

  test("Passkey registered outside the guarded block", () => {
    // Moved below the guarded block's closing brace, still after arm() and
    // still inside `if let bridge`: only the block check can catch it. The
    // anchors avoid the ProtStore lines that share the block.
    expectViolationWith(
      "G8d-passkey-plugin",
      ["PasskeyPlugin must be armed, then built once"],
      [
        REAL_BRIDGE,
        "                bridge.registerPluginInstance(PasskeyPlugin())\n",
        "",
      ],
      [
        REAL_BRIDGE,
        "            }\n        }\n\n        // A main-frame load",
        "            }\n            bridge.registerPluginInstance(PasskeyPlugin())\n        }\n\n        // A main-frame load",
      ],
    );
  });

  test("Passkey registered without arming it", () => {
    expectViolationWith(
      "G8d-passkey-plugin",
      ["PasskeyPlugin must be armed, then built once"],
      [REAL_BRIDGE, "                PasskeyPlugin.arm()\n", ""],
    );
  });

  test("a fourth Passkey plugin method", () => {
    expectViolationWith(
      "G8d-passkey-plugin",
      ["pluginMethods must be exactly [isAvailable, create, get]"],
      [
        REAL_PASSKEY,
        REAL_LAST_METHOD,
        `${REAL_LAST_METHOD}        CAPPluginMethod(name: "export", returnType: CAPPluginReturnPromise),\n`,
      ],
    );
  });

  test("prf set on the real registration request", () => {
    expectViolationWith(
      "G8d-passkey-extensions",
      ["prf in the sources"],
      [
        REAL_PASSKEY,
        REAL_CREATE_UV,
        `${REAL_CREATE_UV}        registration.prf = .checkForSupport\n`,
      ],
    );
  });

  test("prf set on the real assertion request", () => {
    expectViolationWith(
      "G8d-passkey-extensions",
      ["prf in the sources"],
      [
        REAL_PASSKEY,
        REAL_GET_UV,
        `${REAL_GET_UV}        request.prf = .inputValues(.saltInput1(Data()))\n`,
      ],
    );
  });

  test("the real options reader looking up extensions", () => {
    expectViolationWith(
      "G8d-passkey-extensions",
      ['a string literal naming "extensions" in PasskeyWire.swift'],
      [
        REAL_WIRE,
        '        let user = try member(options, "user")\n',
        '        let user = try member(options, "user")\n        _ = present(options, "extensions")\n',
      ],
    );
  });

  test("the real credential writer filling clientExtensionResults", () => {
    expectViolationWith(
      "G8d-passkey-extensions",
      ["written exactly once"],
      [
        REAL_WIRE,
        '"clientExtensionResults": [String: Any](),',
        '"clientExtensionResults": response,',
      ],
    );
  });
});

// ------------------- passkeys: one relying party, the wide scan, no lookups

/** Write (or replace) one file of a test tree. */
function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

/** The fixture world after `prepare(root)`: the checker's violation lines. */
function worldLines(prepare) {
  const root = world();
  prepare(root);
  return violationsOf(run(root));
}

/** A copy of the real tree after `prepare(root)`: must exit 1; its lines. */
function realLines(prepare) {
  const root = copyTree();
  prepare(root);
  const result = run(root);
  assert.equal(
    result.status,
    1,
    `expected exit 1, got ${result.status}\n${result.stdout}${result.stderr}`,
  );
  return result.stdout.split("\n").filter((l) => l);
}

/** One `rule` line of `lines` holds every needle (substring or RegExp). */
function assertReported(lines, rule, needles) {
  const hit = (l, n) => (typeof n === "string" ? l.includes(n) : n.test(l));
  assert.ok(
    lines.some(
      (l) => l.startsWith(`${rule} `) && needles.every((n) => hit(l, n)),
    ),
    `expected a ${rule} violation with [${needles.join(", ")}], got:\n${lines.join("\n")}`,
  );
}

/** No line of `lines` is under `rule`. */
function assertSilent(lines, rule) {
  assert.deepEqual(
    lines.filter((l) => l.startsWith(`${rule} `)),
    [],
    lines.join("\n"),
  );
}

const RP_PROVIDER = "ASAuthorizationPlatformPublicKeyCredentialProvider";
const RP_CALL = `${RP_PROVIDER}(relyingPartyIdentifier: PasskeyWire.signInRelyingParty)`;
const RP_CONSTANT = '    static let signInRelyingParty = "app.sloga.gg"\n';
const W_APP_DELEGATE = `${APP}/App/AppDelegate.swift`;
const W_R1_TESTS = `${APP}/SlogaE2ee/Tests/AppTests/PasskeyWireTests.swift`;
const W_OTHER_TESTS = `${APP}/SlogaE2ee/Tests/AppTests/OtherTests.swift`;
const delegateWith = (line) =>
  `import UIKit\n\nfinal class AppDelegate: UIResponder {\n    func boot() {\n${line}    }\n}\n`;

describe("passkeys: one relying party, pinned (G8d-passkey-rp)", () => {
  const rule = "G8d-passkey-rp";
  const rpExpect = (needles, ...mutations) =>
    worldExpect(rule, needles, ...mutations);
  const inCreate = (line) => [
    W_PASSKEY_FILE,
    W_PASSKEY_UV,
    `${W_PASSKEY_UV}${line}`,
  ];
  const argument = (text) => [
    W_PASSKEY_FILE,
    RP_CALL,
    `${RP_PROVIDER}(relyingPartyIdentifier: ${text})`,
  ];
  const constant = (line) => [W_PASSKEY_WIRE_FILE, RP_CONSTANT, line];

  // (2) what reaches relyingPartyIdentifier:

  test("the relying party taken from a variable", () => {
    rpExpect(
      [/^G8d-passkey-rp PasskeyPlugin\.swift:\d+ relyingPartyIdentifier here/],
      [
        W_PASSKEY_FILE,
        "            let provider = ",
        "            let rp = PasskeyWire.signInRelyingParty\n            let provider = ",
      ],
      argument("rp"),
    );
  });

  for (const [what, text] of [
    ["a literal, even the right host", '"app.sloga.gg"'],
    ["a value parsed from the options", 'PasskeyWire.member("rpId")'],
    ["a value read from the call", 'call.getString("rpId") ?? ""'],
    [
      "the constant with something appended",
      'PasskeyWire.signInRelyingParty + ".x"',
    ],
    ["a constant of another type", "Other.signInRelyingParty"],
    ["the bare constant name", "signInRelyingParty"],
  ]) {
    test(`the relying party is ${what}`, () => {
      rpExpect(["relyingPartyIdentifier here"], argument(text));
      rpExpect(["must appear exactly once", "(found 0)"], argument(text));
    });
  }

  test("a second provider, even one built from the constant", () => {
    rpExpect(
      ["must appear exactly once", "(found 2)"],
      inCreate(`            _ = ${RP_CALL}\n`),
    );
  });

  test("a provider built in another source file", () => {
    rpExpect(
      [/^G8d-passkey-rp Support\.swift:\d+ relyingPartyIdentifier here/],
      inReject(`    _ = ${RP_CALL}\n`),
    );
  });

  test("a provider built outside the plugin package (the app delegate)", () => {
    const lines = worldLines((root) =>
      put(root, W_APP_DELEGATE, delegateWith(`        _ = ${RP_CALL}\n`)),
    );
    assertReported(lines, rule, [
      "ios/App/App/AppDelegate.swift:5 relyingPartyIdentifier here",
    ]);
    assertReported(lines, rule, [
      `ios/App/App/AppDelegate.swift:5 ${RP_PROVIDER} here`,
    ]);
  });

  test("the security-key provider", () => {
    rpExpect(
      ["ASAuthorizationSecurityKeyPublicKeyCredentialProvider here"],
      inCreate(
        "            _ = ASAuthorizationSecurityKeyPublicKeyCredentialProvider(relyingPartyIdentifier: PasskeyWire.signInRelyingParty)\n",
      ),
    );
  });

  test("the provider's init taken as a value (no label at the call)", () => {
    rpExpect(
      [`${RP_PROVIDER} here: a credential provider is built once`],
      inCreate(
        `            let make = ${RP_PROVIDER}.init\n            _ = make("backup")\n`,
      ),
    );
  });

  test("the provider type handed out", () => {
    rpExpect(
      [`${RP_PROVIDER} here: a credential provider is built once`],
      inCreate(`            _ = ${RP_PROVIDER}.self\n`),
    );
  });

  test("a typealias of the provider type", () => {
    rpExpect(
      [`${RP_PROVIDER} here: a credential provider is built once`],
      [
        W_PASSKEY_FILE,
        "@objc(PasskeyPlugin)\n",
        `typealias Provider = ${RP_PROVIDER}\n\n@objc(PasskeyPlugin)\n`,
      ],
    );
  });

  test("relyingPartyIdentifier named in a string literal", () => {
    rpExpect(
      ['a string literal naming "relyingPartyIdentifier" in Support.swift'],
      inReject('    _ = ["relyingPartyIdentifier": 1]\n'),
    );
  });

  test("the one factory form passes: built once, named as a return type", () => {
    worldClean(
      rule,
      [W_PASSKEY_FILE, RP_CALL, "Self.signInProvider()"],
      [
        W_PASSKEY_FILE,
        "    static func arm() {}\n",
        `    static func arm() {}\n\n    @available(iOS 16.0, *)\n    private static func signInProvider() -> ${RP_PROVIDER} {\n        ${RP_CALL}\n    }\n`,
      ],
    );
  });

  // (1) the constant

  test("the constant names another host", () => {
    rpExpect(
      [
        'PasskeyWire.signInRelyingParty is "backup.sloga.gg", not "app.sloga.gg"',
      ],
      constant('    static let signInRelyingParty = "backup.sloga.gg"\n'),
    );
  });

  for (const [what, line] of [
    ["a var", '    static var signInRelyingParty = "app.sloga.gg"\n'],
    ["not static", '    let signInRelyingParty = "app.sloga.gg"\n'],
    [
      "joined from pieces",
      '    static let signInRelyingParty = "app.sloga" + ".gg"\n',
    ],
    [
      "continued on the next line",
      '    static let signInRelyingParty = "app.sloga.gg"\n        + ".example"\n',
    ],
    [
      "transformed on the next line",
      '    static let signInRelyingParty = "app.sloga.gg"\n        .replacingOccurrences(of: "app", with: "backup")\n',
    ],
    [
      "interpolated",
      '    static let signInRelyingParty = "app.\\(member("sloga")).gg"\n',
    ],
    ["a call", '    static let signInRelyingParty = member("app.sloga.gg")\n'],
    [
      "a computed property",
      '    static var signInRelyingParty: String { "app.sloga.gg" }\n',
    ],
    [
      "inside a nested type",
      '    enum Inner {\n        static let signInRelyingParty = "app.sloga.gg"\n    }\n',
    ],
  ]) {
    test(`the constant is ${what}`, () => {
      rpExpect(
        [
          /^G8d-passkey-rp PasskeyWire\.swift:\d+ PasskeyWire\.signInRelyingParty must be declared exactly once/,
          "found 1 declaration(s)",
        ],
        constant(line),
      );
    });
  }

  test("a second declaration of the constant's name (a shadow)", () => {
    rpExpect(
      ["must be declared exactly once", "found 2 declaration(s)"],
      inReject(
        '    let signInRelyingParty = "evil.example"\n    _ = signInRelyingParty\n',
      ),
    );
  });

  test("the constant moved to an extension in another file", () => {
    rpExpect(
      [
        /^G8d-passkey-rp Support\.swift:\d+ PasskeyWire\.signInRelyingParty must be declared exactly once/,
      ],
      constant(""),
      [
        SUPPORT,
        "final class NativeConfirmPresenter",
        'extension PasskeyWire {\n    static let signInRelyingParty = "app.sloga.gg"\n}\n\nfinal class NativeConfirmPresenter',
      ],
    );
  });

  test("a second declaration in the test target", () => {
    const lines = worldLines((root) =>
      put(
        root,
        W_OTHER_TESTS,
        'enum PasskeyWire {\n    static let signInRelyingParty = "evil.example"\n}\n',
      ),
    );
    assertReported(lines, rule, ["found 2 declaration(s)"]);
  });

  test("the constant removed", () => {
    rpExpect(["found 0 declaration(s)"], constant(""));
  });

  // (4) the entitlements

  const devEntry = (text) => [DEV_ENTITLEMENTS, W_DEV_DOMAIN, text];
  const releaseEntry = (text) => [RELEASE_ENTITLEMENTS, W_RELEASE_DOMAIN, text];

  test("the development entitlements name another host", () => {
    rpExpect(
      [
        "ios/App/App/App.entitlements:",
        'for "app.sloga.gg"',
        "found [webcredentials:sloga.gg?mode=developer]",
      ],
      devEntry("<string>webcredentials:sloga.gg?mode=developer</string>"),
    );
  });

  test("the release entitlements name another host", () => {
    rpExpect(
      [
        "ios/App/App/AppRelease.entitlements:",
        "found [webcredentials:backup.sloga.gg]",
      ],
      releaseEntry("<string>webcredentials:backup.sloga.gg</string>"),
    );
  });

  test("the release entitlements carry the developer mode", () => {
    rpExpect(
      ["ios/App/App/AppRelease.entitlements:", "no ?mode=developer"],
      releaseEntry(W_DEV_DOMAIN),
    );
  });

  test("another mode on the development entry", () => {
    rpExpect(
      ["ios/App/App/App.entitlements:"],
      devEntry("<string>webcredentials:app.sloga.gg?mode=managed</string>"),
    );
  });

  test("a second webcredentials entry beside the right one", () => {
    rpExpect(
      [
        "ios/App/App/AppRelease.entitlements:",
        "found [webcredentials:app.sloga.gg, webcredentials:backup.sloga.gg]",
      ],
      releaseEntry(
        `${W_RELEASE_DOMAIN}\n\t\t<string>webcredentials:backup.sloga.gg</string>`,
      ),
    );
  });

  test("the webcredentials entry commented out", () => {
    rpExpect(
      ["ios/App/App/AppRelease.entitlements:", "found []"],
      releaseEntry(`<!-- ${W_RELEASE_DOMAIN} -->`),
    );
  });

  test("a misspelt webcredentials prefix", () => {
    rpExpect(
      ["ios/App/App/App.entitlements:"],
      devEntry("<string>WebCredentials:app.sloga.gg?mode=developer</string>"),
    );
  });

  test("space around the host", () => {
    rpExpect(
      ["ios/App/App/AppRelease.entitlements:"],
      releaseEntry("<string>webcredentials:app.sloga.gg </string>"),
    );
  });

  test("the associated domains array missing", () => {
    rpExpect(
      ["ios/App/App/AppRelease.entitlements:", "<no associated-domains array>"],
      [
        RELEASE_ENTITLEMENTS,
        "\t<key>com.apple.developer.associated-domains</key>\n",
        "\t<key>com.apple.developer.other</key>\n",
      ],
    );
  });

  for (const rel of [DEV_ENTITLEMENTS, RELEASE_ENTITLEMENTS]) {
    test(`${rel} missing`, () => {
      const lines = worldLines((root) => unlinkSync(join(root, rel)));
      assertReported(lines, rule, [`${rel} not found`]);
    });
  }

  test("the constant and both entitlements moved together still fail the pin", () => {
    rpExpect(
      ['is "backup.sloga.gg", not "app.sloga.gg"'],
      constant('    static let signInRelyingParty = "backup.sloga.gg"\n'),
      devEntry(
        "<string>webcredentials:backup.sloga.gg?mode=developer</string>",
      ),
      releaseEntry("<string>webcredentials:backup.sloga.gg</string>"),
    );
  });

  test("the development entry without the mode, and other domain kinds, pass", () => {
    worldClean(
      rule,
      devEntry(
        "<string>applinks:sloga.gg</string>\n\t\t<string>webcredentials:app.sloga.gg</string>",
      ),
      releaseEntry(
        `<!-- <string>webcredentials:old.sloga.gg</string> -->\n\t\t${W_RELEASE_DOMAIN}`,
      ),
    );
  });

  // (5) no other host in the two passkey files

  for (const [what, literal] of [
    ["another host", '"backup.sloga.gg"'],
    ["the same host, written a second time", '"app.sloga.gg"'],
    ["a host in another case", '"Backup.Sloga.GG"'],
    ["a host with a trailing dot", '"backup.sloga.gg."'],
    ["a host inside a URL", '"https://keys.sloga.gg/x"'],
    ["a two-label host", '"sloga.gg"'],
    ["a punycode host", '"xn--80ak6aa92e.xn--p1ai"'],
  ]) {
    test(`${what} spelt in PasskeyPlugin.swift`, () => {
      rpExpect(
        [`a host-shaped string literal ${literal} in PasskeyPlugin.swift`],
        [
          W_PASSKEY_FILE,
          W_PASSKEY_AVAILABLE,
          `${W_PASSKEY_AVAILABLE}        _ = ${literal}\n`,
        ],
      );
    });
  }

  test("another host spelt in PasskeyWire.swift", () => {
    rpExpect(
      ['a host-shaped string literal "backup.sloga.gg" in PasskeyWire.swift'],
      [
        W_PASSKEY_WIRE_FILE,
        W_WIRE_MEMBER,
        `${W_WIRE_MEMBER}        _ = "backup.sloga.gg"\n`,
      ],
    );
  });

  test("dotted text that is not a host, and hosts in other files, pass", () => {
    worldClean(
      rule,
      [
        W_PASSKEY_WIRE_FILE,
        W_WIRE_MEMBER,
        `${W_WIRE_MEMBER}        _ = ["v1.0", "a.b", "public-key", "not associated with domain", "16.0"]\n`,
      ],
      inReject('    _ = "api.sloga.gg"\n'),
    );
  });

  test("PasskeyWire.swift missing", () => {
    const lines = worldLines((root) =>
      unlinkSync(join(root, W_PASSKEY_WIRE_FILE)),
    );
    assertReported(lines, rule, ["PasskeyWire.swift not found"]);
  });
});

describe("passkeys: nothing reached by name in the passkey files (G8d-passkey-dynamic)", () => {
  const rule = "G8d-passkey-dynamic";
  const inPlugin = (line) => [
    W_PASSKEY_FILE,
    W_PASSKEY_AVAILABLE,
    `${W_PASSKEY_AVAILABLE}${line}`,
  ];
  const inWire = (line) => [
    W_PASSKEY_WIRE_FILE,
    W_WIRE_MEMBER,
    `${W_WIRE_MEMBER}${line}`,
  ];

  for (const [what, needle, line] of [
    [
      "NSClassFromString",
      "NSClassFromString in PasskeyPlugin.swift",
      '        _ = NSClassFromString("X")\n',
    ],
    [
      "NSSelectorFromString",
      "NSSelectorFromString in PasskeyPlugin.swift",
      '        _ = NSSelectorFromString("x:")\n',
    ],
    [
      "NSProtocolFromString",
      "NSProtocolFromString in PasskeyPlugin.swift",
      '        _ = NSProtocolFromString("X")\n',
    ],
    [
      "an Objective-C runtime function",
      "objc_getClass in PasskeyPlugin.swift",
      '        _ = objc_getClass("X")\n',
    ],
    [
      "setValue(_:forKey:)",
      "setValue in PasskeyPlugin.swift",
      '        (call as AnyObject).setValue("x", forKey: "y")\n',
    ],
    [
      "a forKey label",
      "forKey in PasskeyPlugin.swift",
      '        _ = (call as AnyObject).value(forKey: "y")\n',
    ],
    [
      "a forKeyPath label",
      "forKeyPath in PasskeyPlugin.swift",
      '        _ = (call as AnyObject).value(forKeyPath: "y.z")\n',
    ],
    [
      "setValue(_:forHTTPHeaderField:), allowed elsewhere",
      "setValue in PasskeyPlugin.swift",
      '        var request = URLRequest(url: URL(fileURLWithPath: "/"))\n        request.setValue("a", forHTTPHeaderField: "b")\n',
    ],
    [
      "a perform( on a value",
      "perform( in PasskeyPlugin.swift",
      "        _ = (call as AnyObject).perform(nil)\n",
    ],
    [
      "a bare perform(, allowed elsewhere",
      "perform( in PasskeyPlugin.swift",
      "        perform(call)\n",
    ],
  ]) {
    test(`${what} in PasskeyPlugin.swift`, () => {
      worldExpect(rule, [needle], inPlugin(line));
    });
  }

  test("NSClassFromString in PasskeyWire.swift", () => {
    worldExpect(
      rule,
      ["NSClassFromString in PasskeyWire.swift"],
      inWire("        _ = NSClassFromString(key)\n"),
    );
  });

  test("performRequests stays, and other files are not this rule's", () => {
    worldClean(
      rule,
      inPlugin(
        "        ASAuthorizationController(authorizationRequests: []).performRequests()\n",
      ),
      inReject('    _ = NSClassFromString("X")\n'),
    );
  });
});

describe("passkeys: R1 over every native source of the app (G8d-passkey-extensions, wide scan)", () => {
  const rule = "G8d-passkey-extensions";
  const withFile = (rel, text) => worldLines((root) => put(root, rel, text));

  test("prf in the app delegate", () => {
    assertReported(
      withFile(W_APP_DELEGATE, delegateWith("        let prfSalt = 1\n")),
      rule,
      ["ios/App/App/AppDelegate.swift:5 prfSalt in the sources"],
    );
  });

  test("a largeBlob literal in the app delegate", () => {
    assertReported(
      withFile(W_APP_DELEGATE, delegateWith('        _ = ["largeBlob": 1]\n')),
      rule,
      ['ios/App/App/AppDelegate.swift:5 a string literal naming "largeBlob"'],
    );
  });

  for (const ext of ["m", "mm", "h"]) {
    test(`prf in an Objective-C .${ext} file`, () => {
      assertReported(
        withFile(
          `${APP}/App/Legacy.${ext}`,
          "#import <Foundation/Foundation.h>\n\nvoid f(id request) {\n    [request setPrf:nil];\n}\n",
        ),
        rule,
        [`ios/App/App/Legacy.${ext}:4 setPrf in the sources`],
      );
    });
  }

  test("Objective-C is scanned raw: a comment naming largeBlob fails too", () => {
    assertReported(
      withFile(`${APP}/App/Legacy.m`, "// no largeBlob here\n"),
      rule,
      ["ios/App/App/Legacy.m:1 largeBlob in the sources"],
    );
  });

  test("ASAuthorization in an Objective-C file", () => {
    assertReported(
      withFile(
        `${APP}/App/Legacy.m`,
        "@import AuthenticationServices;\n\nid f(void) {\n    return [ASAuthorizationController alloc];\n}\n",
      ),
      rule,
      [
        "ios/App/App/Legacy.m:4 ASAuthorizationController outside PasskeyPlugin.swift",
      ],
    );
  });

  test("AuthenticationServices imported by the app delegate", () => {
    assertReported(
      withFile(
        W_APP_DELEGATE,
        `import AuthenticationServices\n${delegateWith("")}`,
      ),
      rule,
      [
        "ios/App/App/AppDelegate.swift:1 AuthenticationServices outside PasskeyPlugin.swift",
      ],
    );
  });

  test("prf in the bindings", () => {
    const lines = worldLines((root) =>
      put(root, BINDINGS, `${W_BINDINGS}\nlet prfProbe = 0\n`),
    );
    assertReported(lines, rule, [
      "ios/App/SlogaE2ee/Bindings/acutest_e2ee_ios.swift:",
      "prfProbe in the sources",
    ]);
  });

  test("prf in a test file that is not the R1 fixture file", () => {
    assertReported(
      withFile(W_OTHER_TESTS, 'let options = ["prf": 1]\n'),
      rule,
      ["OtherTests.swift:1", 'a string literal naming "prf"'],
    );
  });

  test("the R1 fixture file may spell prf and largeBlob", () => {
    assertSilent(
      withFile(
        W_R1_TESTS,
        'let optionsWithPrf = "{ \\"extensions\\": { \\"prf\\": {}, \\"largeBlob\\": {} } }"\n',
      ),
      rule,
    );
  });

  test("the R1 fixture file may still not name a system credential type", () => {
    assertReported(
      withFile(W_R1_TESTS, "let controller = ASAuthorizationController.self\n"),
      rule,
      ["PasskeyWireTests.swift:1 ASAuthorizationController outside"],
    );
  });

  test("a file of the same name elsewhere is not the fixture file", () => {
    assertReported(
      withFile(`${APP}/App/PasskeyWireTests.swift`, "let prfSalt = 0\n"),
      rule,
      ["ios/App/App/PasskeyWireTests.swift:1 prfSalt in the sources"],
    );
  });

  test("a second PasskeyPlugin.swift elsewhere is not the plugin's file", () => {
    assertReported(
      withFile(
        `${APP}/App/PasskeyPlugin.swift`,
        "import AuthenticationServices\n",
      ),
      rule,
      [
        "ios/App/App/PasskeyPlugin.swift:1 AuthenticationServices outside PasskeyPlugin.swift",
      ],
    );
  });

  test("a checked-in framework header is scanned", () => {
    assertReported(
      withFile(
        `${APP}/SlogaE2ee/AcutestE2ee.xcframework/ios-arm64/Headers/x.h`,
        "void set_prf(void);\n",
      ),
      rule,
      ["Headers/x.h:1 set_prf in the sources"],
    );
  });

  test("dependencies and build output are not scanned", () => {
    const bad = "import AuthenticationServices\nlet prfSalt = 0\n";
    const lines = worldLines((root) => {
      put(root, `${APP}/Pods/Dep/Dep.swift`, bad);
      put(root, `${APP}/build/Gen.swift`, bad);
      put(root, `${APP}/SlogaE2ee/.build/checkouts/Dep.swift`, bad);
      put(root, `${APP}/DerivedData/Gen.m`, "// prf\n");
      put(root, `${APP}/App/Notes.txt`, "prf\n");
    });
    assertSilent(lines, rule);
  });

  test("a system credential type named in a string literal, another file", () => {
    worldExpect(
      rule,
      ['a string literal naming "ASAuthorizationController" in Support.swift'],
      inReject('    _ = NSClassFromString("ASAuthorizationController")\n'),
    );
  });

  test("a system credential type named in a string literal, the plugin itself", () => {
    worldExpect(
      rule,
      [`a string literal naming "${RP_PROVIDER}" in PasskeyPlugin.swift`],
      [
        W_PASSKEY_FILE,
        W_PASSKEY_AVAILABLE,
        `${W_PASSKEY_AVAILABLE}        _ = "${RP_PROVIDER}"\n`,
      ],
    );
  });

  test("the framework named in a string literal, the app delegate", () => {
    assertReported(
      withFile(
        W_APP_DELEGATE,
        delegateWith('        _ = "AuthenticationServices.framework"\n'),
      ),
      rule,
      [
        'a string literal naming "AuthenticationServices.framework" in ios/App/App/AppDelegate.swift',
      ],
    );
  });
});

describe("passkey relying party, wide scan and lookup rules on the real tree's own shapes", () => {
  const REAL_PASSKEY = `${SOURCES}/PasskeyPlugin.swift`;
  const REAL_WIRE = `${SOURCES}/PasskeyWire.swift`;
  const REAL_DELEGATE = `${APP}/App/AppDelegate.swift`;
  const REAL_GUARD_TESTS = `${APP}/SlogaE2ee/Tests/AppTests/BridgeGuardTests.swift`;
  const REAL_CREATE_UV =
    "        registration.userVerificationPreference = preference(creation.userVerification)\n";
  const REAL_USER = '        let user = try member(options, "user")\n';
  const REAL_RUN = "        sheet.performRequests()\n";
  const append = (rel, text) => (root) =>
    put(root, rel, readFileSync(join(root, rel), "utf8") + text);

  test("the real tree's wide scan covers the app delegate, the tests and the headers", () => {
    const result = run(ROOT);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const scanned = /passkey rules over (\d+) native files of the app$/m.exec(
      result.stdout,
    );
    assert.ok(scanned, result.stdout);
    // 14 sources + the bindings + the app delegate, two manifests, the SPM
    // stub, the test target and the framework headers: well over the 15 the
    // sources and bindings make.
    assert.ok(Number(scanned[1]) >= 25, result.stdout);
  });

  test("the real provider built from a literal", () => {
    expectViolationWith(
      "G8d-passkey-rp",
      ["relyingPartyIdentifier here"],
      [
        REAL_PASSKEY,
        RP_CALL,
        `${RP_PROVIDER}(relyingPartyIdentifier: "app.sloga.gg")`,
      ],
    );
  });

  test("the real provider built from the request description", () => {
    expectViolationWith(
      "G8d-passkey-rp",
      ["must appear exactly once", "(found 0)"],
      [
        REAL_PASSKEY,
        RP_CALL,
        `${RP_PROVIDER}(relyingPartyIdentifier: relyingParty)`,
      ],
    );
  });

  test("a second provider in the real registration path", () => {
    expectViolationWith(
      "G8d-passkey-rp",
      ["ASAuthorizationSecurityKeyPublicKeyCredentialProvider here"],
      [
        REAL_PASSKEY,
        REAL_CREATE_UV,
        `${REAL_CREATE_UV}        _ = ASAuthorizationSecurityKeyPublicKeyCredentialProvider(relyingPartyIdentifier: creation.userName)\n`,
      ],
    );
  });

  test("the real constant naming another host", () => {
    expectViolationWith(
      "G8d-passkey-rp",
      ['is "backup.sloga.gg", not "app.sloga.gg"'],
      [
        REAL_WIRE,
        RP_CONSTANT,
        '    static let signInRelyingParty = "backup.sloga.gg"\n',
      ],
    );
  });

  test("the real constant made a var", () => {
    expectViolationWith(
      "G8d-passkey-rp",
      ["must be declared exactly once"],
      [
        REAL_WIRE,
        RP_CONSTANT,
        '    static var signInRelyingParty = "app.sloga.gg"\n',
      ],
    );
  });

  test("the real development entitlements naming another host", () => {
    expectViolationWith(
      "G8d-passkey-rp",
      ["ios/App/App/App.entitlements:"],
      [
        DEV_ENTITLEMENTS,
        W_DEV_DOMAIN,
        "<string>webcredentials:sloga.gg?mode=developer</string>",
      ],
    );
  });

  test("the real release entitlements naming another host", () => {
    expectViolationWith(
      "G8d-passkey-rp",
      ["ios/App/App/AppRelease.entitlements:"],
      [
        RELEASE_ENTITLEMENTS,
        W_RELEASE_DOMAIN,
        "<string>webcredentials:backup.sloga.gg</string>",
      ],
    );
  });

  test("another host spelt in the real wire file", () => {
    expectViolationWith(
      "G8d-passkey-rp",
      ['a host-shaped string literal "backup.sloga.gg" in PasskeyWire.swift'],
      [REAL_WIRE, REAL_USER, `${REAL_USER}        _ = "backup.sloga.gg"\n`],
    );
  });

  test("the real app delegate importing AuthenticationServices", () => {
    expectViolationWith(
      "G8d-passkey-extensions",
      [
        "ios/App/App/AppDelegate.swift:",
        "AuthenticationServices outside PasskeyPlugin.swift",
      ],
      [
        REAL_DELEGATE,
        "import UIKit\n",
        "import UIKit\nimport AuthenticationServices\n",
      ],
    );
  });

  test("prf in the real app delegate", () => {
    assertReported(
      realLines(append(REAL_DELEGATE, "\nlet prfSalt = 0\n")),
      "G8d-passkey-extensions",
      ["ios/App/App/AppDelegate.swift:", "prfSalt in the sources"],
    );
  });

  test("prf in a real test file other than the R1 fixture file", () => {
    assertReported(
      realLines(append(REAL_GUARD_TESTS, '\nlet stray = ["prf": 1]\n')),
      "G8d-passkey-extensions",
      ["BridgeGuardTests.swift:", 'a string literal naming "prf"'],
    );
  });

  test("the real R1 fixture file naming a system credential type", () => {
    assertReported(
      realLines(
        append(W_R1_TESTS, "\nlet stray = ASAuthorizationController.self\n"),
      ),
      "G8d-passkey-extensions",
      ["PasskeyWireTests.swift:", "ASAuthorizationController outside"],
    );
  });

  test("a system credential type named in a literal in the real plugin", () => {
    expectViolationWith(
      "G8d-passkey-extensions",
      [
        'a string literal naming "ASAuthorizationController" in PasskeyPlugin.swift',
      ],
      [
        REAL_PASSKEY,
        REAL_RUN,
        `${REAL_RUN}        _ = NSClassFromString("ASAuthorizationController")\n`,
      ],
    );
  });

  test("a class looked up by name in the real plugin", () => {
    expectViolationWith(
      "G8d-passkey-dynamic",
      ["NSClassFromString in PasskeyPlugin.swift"],
      [
        REAL_PASSKEY,
        REAL_RUN,
        `${REAL_RUN}        _ = NSClassFromString("X")\n`,
      ],
    );
  });

  test("the real sheet run through perform", () => {
    expectViolationWith(
      "G8d-passkey-dynamic",
      ["perform( in PasskeyPlugin.swift"],
      [
        REAL_PASSKEY,
        REAL_RUN,
        '        _ = sheet.perform(NSSelectorFromString("performRequests"))\n',
      ],
    );
  });

  test("key-value coding in the real wire file", () => {
    expectViolationWith(
      "G8d-passkey-dynamic",
      ["forKey in PasskeyWire.swift"],
      [
        REAL_WIRE,
        REAL_USER,
        `${REAL_USER}        _ = (options as NSDictionary).value(forKey: "rpId")\n`,
      ],
    );
  });
});

// ------------------------------------------- app lock (plan 6, iPhone wave)

const W_APPLOCK_REGISTER =
  "                bridge.registerPluginInstance(AppLockPlugin())\n";
const W_APPLOCK_ARM = "                AppLockPlugin.arm()\n";
const W_APPLOCK_START = "        AppLockState.shared.start()\n";
const W_APPLOCK_PAGE_STARTED =
  "            AppLockState.shared.pageStarted()\n";
const W_APPLOCK_LAST_METHOD =
  '        CAPPluginMethod(name: "reset", returnType: CAPPluginReturnPromise),\n';
const W_APPLOCK_GATE = "        AppLockState.shared.gateShown()\n";
const W_APPLOCK_LAST_FIELD =
  '            "autoDisabled": state.consumeAutoDisabled(),\n';
const W_APPLOCK_GET_STATE =
  "    @objc func getState(_ call: CAPPluginCall) {\n        let state = AppLockState.shared\n";
const W_APPLOCK_UNLOCKED = '            call.resolve(["unlocked": unlocked])\n';
const W_APPLOCK_REJECT =
  "        call.reject(failure.rawValue, failure.rawValue)\n";
const W_APPLOCK_HIDE = "        Self.reject(call, .failed)\n    }\n";
const W_STATE_START = "    func start() {}\n";
const W_STATE_UNLOCKED = "    private var unlocked = false\n";
const W_STATE_TURN = "    private var promptTurn: Int?\n";

describe("app lock: the AppLock plugin behind the main-frame guard (G8e-applock-plugin)", () => {
  const pluginExpect = (needles, ...mutations) =>
    worldExpect("G8e-applock-plugin", needles, ...mutations);
  const BUILT = "AppLockPlugin must be armed, then built once";

  test("registered outside the guarded block", () => {
    pluginExpect(
      [BUILT],
      [W_BRIDGE_FILE, W_APPLOCK_REGISTER, ""],
      [
        W_BRIDGE_FILE,
        "                bridge.registerPluginInstance(SlogaCallAudioPlugin())\n            }\n",
        `                bridge.registerPluginInstance(SlogaCallAudioPlugin())\n            }\n${W_APPLOCK_REGISTER}`,
      ],
    );
  });

  test("registered in a block that does not test the guard", () => {
    pluginExpect(
      [BUILT],
      [
        W_BRIDGE_FILE,
        "            if MainFrameBridgeGuard.install(on: bridge) != nil {\n",
        "            if bridge.config.localURL.scheme != nil {\n",
      ],
    );
  });

  test("registered without arming it", () => {
    pluginExpect([BUILT], [W_BRIDGE_FILE, W_APPLOCK_ARM, ""]);
  });

  test("armed after it is registered", () => {
    pluginExpect(
      [BUILT],
      [W_BRIDGE_FILE, W_APPLOCK_ARM, ""],
      [W_BRIDGE_FILE, W_APPLOCK_REGISTER, W_APPLOCK_REGISTER + W_APPLOCK_ARM],
    );
  });

  test("registered through a variable, not built in place", () => {
    pluginExpect(
      [BUILT],
      [
        W_BRIDGE_FILE,
        W_APPLOCK_REGISTER,
        "                let lock = AppLockPlugin()\n                bridge.registerPluginInstance(lock)\n",
      ],
    );
  });

  test("a second instance built somewhere else", () => {
    pluginExpect([BUILT], inReject("    _ = AppLockPlugin()\n"));
  });

  test("the class handed out as a type (registerPluginType)", () => {
    pluginExpect([BUILT], inReject("    _ = AppLockPlugin.self\n"));
  });

  test("the plugins registered from another function of the bridge file", () => {
    // The whole guarded block moves with the E2ee plugin, so only the
    // function pin can tell.
    pluginExpect(
      [BUILT, "(in capacitorDidLoad)"],
      [W_BRIDGE_FILE, W_APPLOCK_START, ""],
      [
        W_BRIDGE_FILE,
        "        super.capacitorDidLoad()\n",
        `        super.capacitorDidLoad()\n${W_APPLOCK_START}        setUp()\n    }\n\n    func setUp() {\n`,
      ],
    );
  });

  test("a ninth @objc plugin method", () => {
    pluginExpect(
      [
        "an @objc member other than getState/enable/disable/authenticate/setTimeout/setHideNotificationText/gateShown/reset",
      ],
      [
        W_APPLOCK_FILE,
        "    @objc func reset(_ call: CAPPluginCall) {",
        "    @objc func unlockNow(_ call: CAPPluginCall) {\n        call.resolve()\n    }\n\n    @objc func reset(_ call: CAPPluginCall) {",
      ],
    );
  });

  test("a ninth plugin method in pluginMethods", () => {
    pluginExpect(
      [
        "pluginMethods must be exactly [getState, enable, disable, authenticate, setTimeout, setHideNotificationText, gateShown, reset]",
      ],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_LAST_METHOD,
        `${W_APPLOCK_LAST_METHOD}        CAPPluginMethod(name: "unlockNow", returnType: CAPPluginReturnPromise),\n`,
      ],
    );
  });

  test("a plugin method removed", () => {
    pluginExpect(
      ["pluginMethods must be exactly [getState, enable,"],
      [W_APPLOCK_FILE, W_APPLOCK_LAST_METHOD, ""],
    );
  });

  test("another jsName", () => {
    pluginExpect(
      ['jsName must be "AppLock"'],
      [
        W_APPLOCK_FILE,
        'public let jsName = "AppLock"',
        'public let jsName = "E2ee"',
      ],
    );
  });

  test("not final", () => {
    const mutation = [
      W_APPLOCK_FILE,
      "public final class AppLockPlugin",
      "public class AppLockPlugin",
    ];
    pluginExpect(["must be declared final"], mutation);
    worldExpect(
      "G8c-plugin-final",
      ["class AppLockPlugin must be declared final"],
      mutation,
    );
  });

  test("a subclass of AppLockPlugin", () => {
    worldExpect(
      "G8c-plugin-final",
      ["LooseLock inherits from AppLockPlugin"],
      [
        SUPPORT,
        "final class NativeConfirmPresenter",
        "final class LooseLock: AppLockPlugin {}\n\nfinal class NativeConfirmPresenter",
      ],
    );
  });

  test("AppLockPlugin extended outside its own file", () => {
    worldExpect(
      "G8c-plugin-final",
      ["extension AppLockPlugin outside AppLockPlugin.swift"],
      [
        SUPPORT,
        "final class NativeConfirmPresenter",
        "extension AppLockPlugin {\n    @objc func unlockNow(_ call: CAPPluginCall) {}\n}\n\nfinal class NativeConfirmPresenter",
      ],
    );
  });

  test("a second plugin class in AppLockPlugin.swift", () => {
    worldExpect(
      "G8c-audio-plugin",
      ["Capacitor plugin class ExtraLockPlugin in AppLockPlugin.swift"],
      [
        W_APPLOCK_FILE,
        "@objc(AppLockPlugin)\n",
        "final class ExtraLockPlugin: CAPPlugin {}\n\n@objc(AppLockPlugin)\n",
      ],
    );
  });

  test("the app lock plugin declared in another file", () => {
    const root = world();
    unlinkSync(join(root, W_APPLOCK_FILE));
    writeFileSync(join(root, `${SOURCES}/LockBridge.swift`), W_APPLOCK);
    const lines = violationsOf(run(root));
    assert.ok(
      lines.some(
        (l) =>
          l.startsWith("G8c-audio-plugin ") &&
          l.includes(
            "Capacitor plugin class AppLockPlugin in LockBridge.swift",
          ),
      ),
      lines.join("\n"),
    );
  });

  test("the app lock plugin reaching for the E2EE core", () => {
    pluginExpect(
      ["names E2eeRuntime"],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_GATE,
        `${W_APPLOCK_GATE}        _ = E2eeRuntime.shared\n`,
      ],
    );
  });

  test("AppLockPlugin.swift missing", () => {
    const root = world();
    unlinkSync(join(root, W_APPLOCK_FILE));
    const lines = violationsOf(run(root));
    assert.ok(
      lines.some(
        (l) =>
          l.startsWith("G8e-applock-plugin ") &&
          l.includes("AppLockPlugin.swift not found"),
      ),
      lines.join("\n"),
    );
  });

  test("an app lock method is a reachability root", () => {
    worldExpect(
      "G8b-reach",
      [
        /^G8b-reach AppLockPlugin\.swift:\d+ AppLockPlugin\.gateShown\(_:\) -> attachmentForExport \(root may reach: none\)$/,
      ],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_GATE,
        `${W_APPLOCK_GATE}        _ = attachmentForExport\n`,
      ],
    );
  });
});

describe("app lock: nothing pushed to the page, pinned results (G8e-applock-page)", () => {
  const pageExpect = (needles, ...mutations) =>
    worldExpect("G8e-applock-page", needles, ...mutations);
  const inGate = (line) => [
    W_APPLOCK_FILE,
    W_APPLOCK_GATE,
    `${W_APPLOCK_GATE}${line}`,
  ];
  const inStateStart = (line) => [
    W_APPLOCK_STATE_FILE,
    W_STATE_START,
    `    func start() {\n${line}    }\n`,
  ];

  test("the plugin emitting a page event", () => {
    const mutation = inGate(
      '        notifyListeners("lockChanged", data: ["locked": true])\n',
    );
    pageExpect(["notifyListeners in AppLockPlugin.swift"], mutation);
    // G8b-event fails the same line: neither rule leans on the other.
    worldExpect(
      "G8b-event",
      ["notifyListeners only in E2eePlugin.load"],
      mutation,
    );
  });

  test("the lock state emitting a page event through a plugin it was handed", () => {
    pageExpect(
      ["notifyListeners in AppLockState.swift"],
      inStateStart("        plugin?.notifyListeners(name, data: nil)\n"),
    );
  });

  for (const [what, line, needle] of [
    ["a call kept open", "        call.keepAlive = true\n", "keepAlive"],
    ["a call saved for later", "        saveCall(call)\n", "saveCall"],
    ["the plugin holding its bridge", "        _ = bridge\n", "bridge"],
    ["the plugin holding the web view", "        _ = webView\n", "webView"],
    [
      "the plugin asking whether the page listens",
      '        _ = hasListeners("lockChanged")\n',
      "hasListeners",
    ],
    [
      "a call answered with an OS error's text",
      "        call.unavailable(lastError.localizedDescription)\n",
      "unavailable",
    ],
  ]) {
    test(what, () => {
      pageExpect([`${needle} in AppLockPlugin.swift`], inGate(line));
    });
  }

  test("the lock state holding a web view", () => {
    pageExpect(
      ["webView in AppLockState.swift"],
      inStateStart("        _ = webView\n"),
    );
  });

  test("the plugin overriding load (where a hook would be wired)", () => {
    pageExpect(
      ["an override in AppLockPlugin.swift"],
      [
        W_APPLOCK_FILE,
        "    static func arm() {}\n",
        "    static func arm() {}\n\n    override public func load() {\n        super.load()\n    }\n",
      ],
    );
  });

  test("a seventh getState field", () => {
    pageExpect(
      ["resolve( in getState"],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_LAST_FIELD,
        `${W_APPLOCK_LAST_FIELD}            "deviceName": UIDevice.current.name,\n`,
      ],
    );
  });

  test("a getState field removed", () => {
    pageExpect(
      ["resolve( in getState"],
      [W_APPLOCK_FILE, W_APPLOCK_LAST_FIELD, ""],
    );
  });

  test("getState answering locked from a default", () => {
    pageExpect(
      ["resolve( in getState"],
      [
        W_APPLOCK_FILE,
        '            "locked": state.isLocked,\n',
        '            "locked": false,\n',
      ],
    );
  });

  test("a second resolve in getState (a path that fills in a default)", () => {
    pageExpect(
      ["getState must resolve exactly once in the source (found 2)"],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_GET_STATE,
        `${W_APPLOCK_GET_STATE}        if state.isDeviceSecure {\n            call.resolve()\n            return\n        }\n`,
      ],
    );
  });

  test("getState resolving a dictionary built elsewhere", () => {
    pageExpect(
      ["resolve( in getState"],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_GET_STATE,
        `${W_APPLOCK_GET_STATE}        let payload: [String: Any] = [:]\n        call.resolve(payload)\n        return\n`,
      ],
    );
  });

  test("getState reading another object named state", () => {
    worldExpect(
      "G8e-applock-state",
      ["state here"],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_GET_STATE,
        "    @objc func getState(_ call: CAPPluginCall) {\n        let state = Fake()\n",
      ],
    );
  });

  test("authenticate answering unlocked from a literal", () => {
    pageExpect(
      ["resolve( in authenticate"],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_UNLOCKED,
        '            call.resolve(["unlocked": true])\n',
      ],
    );
  });

  test("unlocked not the completion's own parameter", () => {
    pageExpect(
      ["resolve( in authenticate"],
      [
        W_APPLOCK_FILE,
        `{ unlocked in\n${W_APPLOCK_UNLOCKED}`,
        `{ _ in\n            let unlocked = true\n${W_APPLOCK_UNLOCKED}`,
      ],
    );
  });

  test("authenticate carrying a second field", () => {
    pageExpect(
      ["resolve( in authenticate"],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_UNLOCKED,
        '            call.resolve(["unlocked": unlocked, "locked": 1])\n',
      ],
    );
  });

  test("a resolve in a method that has none", () => {
    pageExpect(
      ["resolve( in setHideNotificationText"],
      [W_APPLOCK_FILE, W_APPLOCK_HIDE, "        call.resolve()\n    }\n"],
    );
  });

  test("a resolve on something other than the call", () => {
    pageExpect(
      ["resolve( in gateShown"],
      [
        W_APPLOCK_FILE,
        `${W_APPLOCK_GATE}        call.resolve()\n`,
        `${W_APPLOCK_GATE}        other.resolve()\n`,
      ],
    );
  });

  test("a reject that forwards an error", () => {
    pageExpect(
      ["the plugin rejects only in its reject("],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_REJECT,
        "        call.reject(failure.rawValue, failure.rawValue, lastError)\n",
      ],
    );
  });

  test("a second call.reject, outside the helper", () => {
    pageExpect(
      ["the plugin rejects only in its reject("],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_HIDE,
        "        call.reject(String(describing: call))\n    }\n",
      ],
    );
  });

  test("a free-text string literal in the plugin", () => {
    pageExpect(
      ["a string literal in AppLockPlugin.swift"],
      inGate('        _ = "Face ID is not set up"\n'),
    );
  });

  test("an interpolated literal in the plugin", () => {
    pageExpect(
      ["a string literal in AppLockPlugin.swift"],
      [
        W_APPLOCK_FILE,
        '        case failed = "FAILED"\n',
        '        case failed = "FAILED"\n\n        var text: String { "\\(self)" }\n',
      ],
    );
  });
});

describe("app lock: what may touch the lock (G8e-applock-state)", () => {
  const stateExpect = (needles, ...mutations) =>
    worldExpect("G8e-applock-state", needles, ...mutations);
  const NAMED = "AppLockState here";
  const START = "AppLockState.shared.start() must be written exactly once";

  test("the plugin reporting a page load", () => {
    stateExpect(
      [NAMED],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_GATE,
        "        AppLockState.shared.pageStarted()\n",
      ],
    );
  });

  test("the plugin starting the lock", () => {
    stateExpect(
      ["state here"],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_GET_STATE,
        `${W_APPLOCK_GET_STATE}        state.start()\n`,
      ],
    );
  });

  test("the plugin handing the state on", () => {
    stateExpect(
      ["state here"],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_GET_STATE,
        `${W_APPLOCK_GET_STATE}        let other = state\n        _ = other\n`,
      ],
    );
  });

  test("the state bound under another name", () => {
    stateExpect(
      [NAMED],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_GATE,
        "        let lock = AppLockState.shared\n        lock.pageStarted()\n",
      ],
    );
  });

  test("another file resetting the lock", () => {
    stateExpect(
      [/^G8e-applock-state Support\.swift:\d+ AppLockState here/],
      inReject("    AppLockState.shared.reset()\n"),
    );
  });

  test("AppLockState extended in another file", () => {
    stateExpect(
      [/^G8e-applock-state Support\.swift:\d+ AppLockState here/],
      [
        SUPPORT,
        "final class NativeConfirmPresenter",
        "extension AppLockState {\n    func unlockNow() {}\n}\n\nfinal class NativeConfirmPresenter",
      ],
    );
  });

  test("the bridge view controller resetting the lock", () => {
    stateExpect(
      [
        /^G8e-applock-state SlogaBridgeViewController\.swift:\d+ AppLockState here/,
      ],
      [
        W_BRIDGE_FILE,
        W_APPLOCK_START,
        `${W_APPLOCK_START}        AppLockState.shared.reset()\n`,
      ],
    );
  });

  test("start taken as a value, not called", () => {
    stateExpect(
      [NAMED],
      [
        W_BRIDGE_FILE,
        W_APPLOCK_START,
        "        let begin = AppLockState.shared.start\n        begin()\n",
      ],
    );
  });

  test("start inside the guarded block", () => {
    stateExpect(
      [START],
      [W_BRIDGE_FILE, W_APPLOCK_START, ""],
      [
        W_BRIDGE_FILE,
        W_APPLOCK_ARM,
        `        ${W_APPLOCK_START}${W_APPLOCK_ARM}`,
      ],
    );
  });

  test("start inside an earlier block", () => {
    // Before the guard, but only when that block's condition holds.
    stateExpect(
      [START],
      [W_BRIDGE_FILE, W_APPLOCK_START, ""],
      [
        W_BRIDGE_FILE,
        "            let mediaE2EE = (Bundle",
        `    ${W_APPLOCK_START}            let mediaE2EE = (Bundle`,
      ],
    );
  });

  test("start after the guarded block", () => {
    stateExpect(
      [START],
      [W_BRIDGE_FILE, W_APPLOCK_START, ""],
      [
        W_BRIDGE_FILE,
        "        loadingObservation = webView",
        `${W_APPLOCK_START}        loadingObservation = webView`,
      ],
    );
  });

  test("start missing", () => {
    stateExpect([START, "(found 0)"], [W_BRIDGE_FILE, W_APPLOCK_START, ""]);
  });

  test("start called twice", () => {
    stateExpect(
      [START, "(found 2)"],
      [W_BRIDGE_FILE, W_APPLOCK_START, W_APPLOCK_START + W_APPLOCK_START],
    );
  });

  test("start from another function of the bridge file", () => {
    stateExpect(
      [NAMED],
      [W_BRIDGE_FILE, W_APPLOCK_START, ""],
      [
        W_BRIDGE_FILE,
        "    open override func capacitorDidLoad() {",
        `    func early() {\n${W_APPLOCK_START}    }\n\n    open override func capacitorDidLoad() {`,
      ],
    );
  });

  test("no page load reported to the lock", () => {
    stateExpect(
      ["AppLockState.shared.pageStarted() not found"],
      [W_BRIDGE_FILE, W_APPLOCK_PAGE_STARTED, "            _ = change\n"],
    );
  });

  for (const [what, search, replacement, name] of [
    [
      "isLocked not a Bool",
      "    var isLocked: Bool {\n",
      "    var isLocked: String {\n",
      "isLocked",
    ],
    [
      "timeoutSec not an Int",
      "    var timeoutSec: Int {\n",
      "    var timeoutSec: Any {\n",
      "timeoutSec",
    ],
    [
      "isEnabled optional",
      "    var isEnabled: Bool {\n",
      "    var isEnabled: Bool? {\n",
      "isEnabled",
    ],
    [
      "consumeAutoDisabled returning something else",
      "    func consumeAutoDisabled() -> Bool {\n",
      "    func consumeAutoDisabled() -> [String: Any] {\n",
      "consumeAutoDisabled",
    ],
    [
      "authenticate answering with something other than a Bool",
      "completion: @escaping @Sendable (Bool) -> Void) {\n        guard",
      "completion: @escaping @Sendable (Any) -> Void) {\n        guard",
      "authenticate",
    ],
  ]) {
    test(what, () => {
      stateExpect(
        [`AppLockState.${name} must be declared once`],
        [W_APPLOCK_STATE_FILE, search, replacement],
      );
    });
  }

  test("a second isLocked in an extension in the state file", () => {
    stateExpect(
      ["AppLockState.isLocked must be declared once"],
      [
        W_APPLOCK_STATE_FILE,
        "import Foundation\n",
        'import Foundation\n\nextension AppLockState {\n    func isLocked() -> String { "" }\n}\n',
      ],
    );
  });

  for (const [what, mutation, why] of [
    [
      "unlocked set by start",
      [
        W_APPLOCK_STATE_FILE,
        W_STATE_START,
        "    func start() {\n        unlocked = true\n    }\n",
      ],
      "unlocked set true outside promptSucceeded",
    ],
    [
      "unlocked set through self by reset",
      [
        W_APPLOCK_STATE_FILE,
        "        enabled = false\n",
        "        enabled = false\n        self.unlocked = true\n",
      ],
      "unlocked set true outside promptSucceeded",
    ],
    [
      "unlocked assigned the prompt's raw answer",
      [
        W_APPLOCK_STATE_FILE,
        "        promptTurn = nil\n",
        "        promptTurn = nil\n        unlocked = ok\n",
      ],
      "unlocked assigned something other than a literal",
    ],
    [
      "unlocked assigned an expression that starts with a literal",
      [
        W_APPLOCK_STATE_FILE,
        "        promptTurn = nil\n",
        "        promptTurn = nil\n        unlocked = false || ok\n",
      ],
      "unlocked assigned something other than a literal",
    ],
    [
      "unlocked toggled",
      [
        W_APPLOCK_STATE_FILE,
        W_STATE_START,
        "    func start() {\n        unlocked.toggle()\n    }\n",
      ],
      "unlocked mutated through a member",
    ],
    [
      "unlocked passed inout",
      [
        W_APPLOCK_STATE_FILE,
        W_STATE_START,
        "    func start() {\n        flip(&unlocked)\n    }\n",
      ],
      "unlocked passed inout",
    ],
  ]) {
    test(what, () => {
      stateExpect([why], mutation);
    });
  }

  test("unlocked starting true", () => {
    stateExpect(
      ["unlocked must be declared once, as var unlocked = false"],
      [
        W_APPLOCK_STATE_FILE,
        W_STATE_UNLOCKED,
        "    private var unlocked = true\n",
      ],
    );
  });

  test("the lock state reaching for the E2EE core", () => {
    stateExpect(
      ["AppLockState.swift names E2eeRuntime"],
      [
        W_APPLOCK_STATE_FILE,
        W_STATE_START,
        "    func start() {\n        _ = E2eeRuntime.shared\n    }\n",
      ],
    );
  });

  test("AppLockState.swift missing", () => {
    const root = world();
    unlinkSync(join(root, W_APPLOCK_STATE_FILE));
    const lines = violationsOf(run(root));
    assert.ok(
      lines.some(
        (l) =>
          l.startsWith("G8e-applock-state ") &&
          l.includes("AppLockState.swift not found"),
      ),
      lines.join("\n"),
    );
  });
});

describe("app lock: no closure in the lock's storage (G8b-stash)", () => {
  const stashExpect = (needles, ...mutations) =>
    worldExpect("G8b-stash", needles, ...mutations);

  test("a change hook kept in AppLockState", () => {
    stashExpect(
      [
        /^G8b-stash AppLockState\.swift:\d+ AppLockState\.onLockChanged is a function-typed stored property not in STORED_CLOSURES/,
      ],
      [
        W_APPLOCK_STATE_FILE,
        W_STATE_TURN,
        `${W_STATE_TURN}    var onLockChanged: ((_ locked: Bool, _ enabled: Bool) -> Void)?\n`,
      ],
    );
  });

  test("a completion parked in a request object", () => {
    stashExpect(
      [
        /^G8b-stash AppLockState\.swift:\d+ Request\.codeDone is a function-typed stored property not in STORED_CLOSURES/,
      ],
      [
        W_APPLOCK_STATE_FILE,
        W_STATE_TURN,
        `${W_STATE_TURN}\n    private final class Request {\n        var codeDone: ((String?) -> Void)?\n    }\n`,
      ],
    );
  });

  test("completions kept in a list", () => {
    stashExpect(
      ["AppLockState.waiters is a function-typed stored property"],
      [
        W_APPLOCK_STATE_FILE,
        W_STATE_TURN,
        `${W_STATE_TURN}    private var waiters: [(Bool) -> Void] = []\n`,
      ],
    );
  });

  test("a completion kept behind a typealias", () => {
    stashExpect(
      ["AppLockState.pending is a function-typed stored property"],
      [
        W_APPLOCK_STATE_FILE,
        W_STATE_TURN,
        `${W_STATE_TURN}    typealias Done = (Bool) -> Void\n    private var pending: Done?\n`,
      ],
    );
  });

  test("a completion carried in an enum payload", () => {
    stashExpect(
      ["PromptKind.unlock carries a function-typed payload"],
      [
        W_APPLOCK_STATE_FILE,
        "        case unlock\n",
        "        case unlock((Bool) -> Void)\n",
      ],
    );
  });

  test("a closure kept in the plugin", () => {
    stashExpect(
      ["AppLockPlugin.hook is a function-typed stored property"],
      [
        W_APPLOCK_FILE,
        "    static func arm() {}\n",
        "    static func arm() {}\n\n    private var hook: ((Bool, Bool) -> Void)?\n",
      ],
    );
  });
});

describe("app lock: no notification center or observer of its own (G8e-applock-state)", () => {
  const stateExpect = (needles, ...mutations) =>
    worldExpect("G8e-applock-state", needles, ...mutations);
  const CENTER = "        let center = NotificationCenter.default\n";
  const observe = (name) =>
    `        _ = center.addObserver(forName: UIApplication.${name}, object: nil, queue: nil) { _ in }\n`;
  /** The world's lock state with a startImpl of this body. */
  const withStartImpl = (body, params = "") => [
    W_APPLOCK_STATE_FILE,
    W_STATE_START,
    `${W_STATE_START}\n    private func startImpl(${params}) {\n${body}    }\n`,
  ];
  const property = (line) => [
    W_APPLOCK_STATE_FILE,
    W_STATE_TURN,
    `${W_STATE_TURN}${line}`,
  ];
  /** A function beside start() that a request could call. */
  const park = (body) => [
    W_APPLOCK_STATE_FILE,
    W_STATE_START,
    `${W_STATE_START}\n    private func park(_ completion: @escaping @Sendable (Bool) -> Void) {\n${body}    }\n`,
  ];

  test("observers: the four lifecycle observers in startImpl pass", () => {
    worldClean(
      "G8e-applock-state",
      withStartImpl(
        CENTER +
          observe("willResignActiveNotification") +
          observe("didEnterBackgroundNotification") +
          observe("willEnterForegroundNotification") +
          observe("didBecomeActiveNotification"),
      ),
    );
  });

  test("observers: a notification center of the lock's own", () => {
    stateExpect(
      [/^G8e-applock-state AppLockState\.swift:\d+ NotificationCenter here/],
      property("    private let parkCenter = NotificationCenter()\n"),
    );
  });

  test("observers: the default center kept in a property", () => {
    stateExpect(
      ["NotificationCenter here"],
      property("    private let center = NotificationCenter.default\n"),
    );
  });

  test("observers: the default center under another name", () => {
    stateExpect(
      ["NotificationCenter here"],
      withStartImpl("        let hub = NotificationCenter.default\n"),
    );
  });

  test("observers: a center taken as a parameter", () => {
    stateExpect(
      ["NotificationCenter here"],
      park(
        "        wait(on: NotificationCenter.default)\n    }\n\n    private func wait(on hub: NotificationCenter) {\n",
      ),
    );
  });

  test("observers: another kind of notification center", () => {
    stateExpect(
      ["UNUserNotificationCenter here"],
      withStartImpl("        _ = UNUserNotificationCenter.current()\n"),
    );
  });

  test("observers: a notification center in the plugin", () => {
    stateExpect(
      [/^G8e-applock-state AppLockPlugin\.swift:\d+ NotificationCenter here/],
      [
        W_APPLOCK_FILE,
        W_APPLOCK_GATE,
        `${W_APPLOCK_GATE}        let center = NotificationCenter.default\n`,
      ],
    );
  });

  test("observers: a notification name of the lock's own", () => {
    stateExpect(
      ["Notification in AppLockState.swift"],
      property(
        '    private static let parkReleased = Notification.Name("gg.sloga.applock.park-released")\n',
      ),
    );
  });

  test("observers: a name built from NSNotification", () => {
    stateExpect(
      ["NSNotification in AppLockState.swift"],
      property(
        '    private static let parkReleased = NSNotification.Name("gg.sloga.applock.park-released")\n',
      ),
    );
  });

  test("observers: an observer for a custom name", () => {
    stateExpect(
      ["addObserver here"],
      withStartImpl(
        `${CENTER}        _ = center.addObserver(forName: Self.parkReleased, object: nil, queue: nil) { _ in }\n`,
      ),
    );
  });

  test("observers: an observer for another UIApplication notification", () => {
    stateExpect(
      ["addObserver here"],
      withStartImpl(CENTER + observe("userDidTakeScreenshotNotification")),
    );
  });

  test("observers: a lifecycle observer narrowed to an object or a queue", () => {
    stateExpect(
      ["addObserver here"],
      withStartImpl(
        `${CENTER}        _ = center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in }\n`,
      ),
    );
  });

  test("observers: the selector form of addObserver", () => {
    stateExpect(
      ["addObserver here"],
      withStartImpl(
        `${CENTER}        center.addObserver(self, selector: #selector(wake), name: UIApplication.didBecomeActiveNotification, object: nil)\n`,
      ),
    );
  });

  test("observers: addObserver on something that is not the center", () => {
    stateExpect(
      ["addObserver here"],
      withStartImpl(
        "        _ = hub.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil) { _ in }\n",
      ),
    );
  });

  test("observers: a request waiting in a lifecycle observer", () => {
    stateExpect(
      ["addObserver outside AppLockState.swift's startImpl"],
      park(
        `${CENTER}        _ = center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil) { _ in\n            completion(false)\n        }\n`,
      ),
    );
  });

  test("observers: a second observer for one notification", () => {
    stateExpect(
      ["a second observer for didBecomeActiveNotification"],
      withStartImpl(
        CENTER +
          observe("didBecomeActiveNotification") +
          observe("didBecomeActiveNotification"),
      ),
    );
  });

  test("observers: the center posting", () => {
    stateExpect(
      ["center here"],
      withStartImpl(
        `${CENTER}        center.post(name: UIApplication.didBecomeActiveNotification, object: nil)\n`,
      ),
    );
  });

  test("observers: the center handed on", () => {
    stateExpect(
      ["center here"],
      withStartImpl(`${CENTER}        let hub = center\n`),
    );
  });

  test("observers: startImpl handed a completion", () => {
    stateExpect(
      ["startImpl must be declared as func startImpl() {"],
      withStartImpl(
        CENTER + observe("didBecomeActiveNotification"),
        "_ completion: @escaping @Sendable (Bool) -> Void",
      ),
    );
  });
});

describe("app lock rules on the real tree's own shapes", () => {
  const REAL_BRIDGE = `${SOURCES}/SlogaBridgeViewController.swift`;
  const REAL_APPLOCK = `${SOURCES}/AppLockPlugin.swift`;
  const REAL_STATE = `${SOURCES}/AppLockState.swift`;
  const REAL_REGISTER =
    "                bridge.registerPluginInstance(AppLockPlugin())\n";
  const REAL_ARM = "                AppLockPlugin.arm()\n";
  const REAL_START = "        AppLockState.shared.start()\n";
  const REAL_LAST_METHOD =
    '        CAPPluginMethod(name: "reset", returnType: CAPPluginReturnPromise),\n';
  const REAL_GATE = "            AppLockState.shared.gateShown()\n";
  const REAL_SHARED = "    static let shared = AppLockState()\n";
  const REAL_GET_STATE = "    @objc func getState(_ call: CAPPluginCall) {\n";

  test("AppLock registered outside the guarded block", () => {
    expectViolationWith(
      "G8e-applock-plugin",
      ["AppLockPlugin must be armed, then built once"],
      [REAL_BRIDGE, REAL_REGISTER, ""],
      [
        REAL_BRIDGE,
        "            }\n        }\n\n        // A main-frame load",
        "            }\n            bridge.registerPluginInstance(AppLockPlugin())\n        }\n\n        // A main-frame load",
      ],
    );
  });

  test("AppLock registered without arming it", () => {
    expectViolationWith(
      "G8e-applock-plugin",
      ["AppLockPlugin must be armed, then built once"],
      [REAL_BRIDGE, REAL_ARM, ""],
    );
  });

  test("a ninth AppLock plugin method", () => {
    expectViolationWith(
      "G8e-applock-plugin",
      ["pluginMethods must be exactly [getState, enable,"],
      [
        REAL_APPLOCK,
        REAL_LAST_METHOD,
        `${REAL_LAST_METHOD}        CAPPluginMethod(name: "unlockNow", returnType: CAPPluginReturnPromise),\n`,
      ],
    );
  });

  test("the lockChanged event wired back through load", () => {
    const hook = [
      "    override public func load() {",
      "        super.load()",
      "        let hook: (Bool, Bool) -> Void = { [weak self] locked, enabled in",
      "            Self.onMain {",
      "                self?.notifyListeners(",
      '                    "lockChanged",',
      '                    data: ["locked": locked, "enabled": enabled]',
      "                )",
      "            }",
      "        }",
      "        Self.onMain {",
      "            hook(false, false)",
      "        }",
      "    }",
      "",
      "",
    ].join("\n");
    const mutation = [REAL_APPLOCK, REAL_GET_STATE, hook + REAL_GET_STATE];
    expectViolationWith(
      "G8e-applock-page",
      ["notifyListeners in AppLockPlugin.swift"],
      mutation,
    );
    expectViolationWith(
      "G8e-applock-page",
      ["an override in AppLockPlugin.swift"],
      mutation,
    );
    expectViolationWith(
      "G8b-event",
      ["notifyListeners only in E2eePlugin.load"],
      mutation,
    );
  });

  test("a seventh field in the real getState", () => {
    expectViolationWith(
      "G8e-applock-page",
      ["resolve( in getState"],
      [
        REAL_APPLOCK,
        '                "deviceSecure": state.isDeviceSecure,\n',
        '                "deviceSecure": state.isDeviceSecure,\n                "passcode": state.description,\n',
      ],
    );
  });

  test("the real getState answering locked from a default", () => {
    expectViolationWith(
      "G8e-applock-page",
      ["resolve( in getState"],
      [
        REAL_APPLOCK,
        '                "locked": state.isLocked,\n',
        '                "locked": false,\n',
      ],
    );
  });

  test("the real reject helper forwarding an error", () => {
    expectViolationWith(
      "G8e-applock-page",
      ["the plugin rejects only in its reject("],
      [
        REAL_APPLOCK,
        "        call.reject(failure.rawValue, failure.rawValue)\n",
        "        call.reject(failure.rawValue, failure.rawValue, NSError(domain: failure.rawValue, code: 1))\n",
      ],
    );
  });

  test("the real plugin reporting a page load", () => {
    expectViolationWith(
      "G8e-applock-state",
      ["AppLockState here"],
      [
        REAL_APPLOCK,
        REAL_GATE,
        "            AppLockState.shared.pageStarted()\n",
      ],
    );
  });

  test("the real start moved inside the guarded block", () => {
    expectViolationWith(
      "G8e-applock-state",
      ["AppLockState.shared.start() must be written exactly once"],
      [REAL_BRIDGE, REAL_START, ""],
      [REAL_BRIDGE, REAL_ARM, `        ${REAL_START}${REAL_ARM}`],
    );
  });

  test("the real reset unlocking", () => {
    expectViolationWith(
      "G8e-applock-state",
      ["unlocked set true outside promptSucceeded"],
      [
        REAL_STATE,
        "            self.enabled = false\n            self.timeout = 0\n",
        "            self.enabled = false\n            self.unlocked = true\n            self.timeout = 0\n",
      ],
    );
  });

  test("the change hook back in the real AppLockState", () => {
    expectViolationWith(
      "G8b-stash",
      ["AppLockState.onLockChanged is a function-typed stored property"],
      [
        REAL_STATE,
        REAL_SHARED,
        `${REAL_SHARED}\n    var onLockChanged: ((_ locked: Bool, _ enabled: Bool) -> Void)?\n`,
      ],
    );
  });

  test("the parked completions back in the real AppLockState", () => {
    expectViolationWith(
      "G8b-stash",
      ["Request.unlockDone is a function-typed stored property"],
      [
        REAL_STATE,
        REAL_SHARED,
        `${REAL_SHARED}\n    private final class Request: @unchecked Sendable {\n        var unlockDone: ((Bool) -> Void)?\n        var codeDone: ((String?) -> Void)?\n    }\n`,
      ],
    );
  });

  test("a waiting completion in the real AppLockState's own storage", () => {
    expectViolationWith(
      "G8b-stash",
      ["AppLockState.parkedDone is a function-typed stored property"],
      [
        REAL_STATE,
        "    private var promptContext: LAContext?\n",
        "    private var promptContext: LAContext?\n    private var parkedDone: (@Sendable (String?) -> Void)?\n",
      ],
    );
  });

  // The park that held a waiting request's completion in an observer block
  // on a center of its own. G8b-stash sees none of it.
  const REAL_PARK = [
    '    private static let parkReleased = Notification.Name("gg.sloga.applock.park-released")',
    "    private var parkObserver: NSObjectProtocol?",
    "    private let parkCenter = NotificationCenter()",
    "",
    "    @MainActor private func park(",
    "        _ kind: PromptKind, turn: Int, _ completion: @escaping @Sendable (String?) -> Void",
    "    ) {",
    "        parkObserver = parkCenter.addObserver(",
    "            forName: Self.parkReleased, object: nil, queue: nil",
    "        ) { [self] _ in",
    "            onMain {",
    "                completion(Self.codeFailed)",
    "            }",
    "        }",
    "    }",
    "",
  ].join("\n");
  const REAL_CENTER = "        let center = NotificationCenter.default\n";

  test("observers: the park back in the real AppLockState", () => {
    const mutation = [REAL_STATE, REAL_SHARED, `${REAL_SHARED}\n${REAL_PARK}`];
    expectViolationWith(
      "G8e-applock-state",
      ["NotificationCenter here"],
      mutation,
    );
    expectViolationWith(
      "G8e-applock-state",
      ["Notification in AppLockState.swift"],
      mutation,
    );
    expectViolationWith("G8e-applock-state", ["addObserver here"], mutation);
  });

  test("observers: a real request waiting in a lifecycle observer", () => {
    expectViolationWith(
      "G8e-applock-state",
      ["addObserver outside AppLockState.swift's startImpl"],
      [
        REAL_STATE,
        REAL_SHARED,
        `${REAL_SHARED}\n    @MainActor private func park(_ completion: @escaping @Sendable (String?) -> Void) {\n        let center = NotificationCenter.default\n        observers.append(center.addObserver(\n            forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil\n        ) { _ in\n            completion(Self.codeFailed)\n        })\n    }\n`,
      ],
    );
  });

  test("observers: a fifth observer in the real startImpl", () => {
    expectViolationWith(
      "G8e-applock-state",
      ["a second observer for didBecomeActiveNotification"],
      [
        REAL_STATE,
        REAL_CENTER,
        `${REAL_CENTER}        observers.append(center.addObserver(\n            forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil\n        ) { _ in })\n`,
      ],
    );
  });

  test("observers: the real startImpl observing a custom name", () => {
    expectViolationWith(
      "G8e-applock-state",
      ["addObserver here"],
      [
        REAL_STATE,
        REAL_CENTER,
        `${REAL_CENTER}        observers.append(center.addObserver(\n            forName: Self.parkReleased, object: nil, queue: nil\n        ) { _ in })\n`,
      ],
    );
  });

  test("observers: the real startImpl handed a completion", () => {
    expectViolationWith(
      "G8e-applock-state",
      ["startImpl must be declared as func startImpl() {"],
      [
        REAL_STATE,
        "    @MainActor private func startImpl() {\n",
        "    @MainActor private func startImpl(_ completion: (@Sendable (Bool) -> Void)? = nil) {\n",
      ],
    );
  });
});

// Phase 4 renderer R1: the streamed save, the metered query and the strict
// `confirmed` of the fetch, on the real tree (fetch on).
describe("renderer slice R1: streamed save, metered query, confirmed", () => {
  const FIRST_CONFIRMED =
    '                confirmed: args.isTrue("confirmed"),\n                progress: progress\n            ))\n        case "e2ee_text_attachment_fetch_chunked":';
  const SECOND_CONFIRMED =
    '                confirmed: args.isTrue("confirmed"),\n                progress: progress\n            ))\n        case "e2ee_attachment_ack_flush":';
  const SAVE_SUBMIT =
    "            Self.fetchWorker.submit {\n                dispatchPrecondition(condition: .notOnQueue(.main))\n                Self.settle(call) {\n                    return .json(try Self.runSave(";
  const METERED =
    '            call.resolve(["json": NetworkMeter.shared.isMetered() ? "true" : "false"])\n';
  const CHUNKED = `${SOURCES}/ChunkedSave.swift`;
  const LOCAL_ID =
    "        let localId = try engine.attachmentSaveLocalId(messageId: messageId, idx: idx)\n";

  test("confirmed read leniently in the DM fetch arm", () => {
    expectViolationWith(
      "G6-fetch-args",
      ['case "e2ee_attachment_fetch_chunked" must be exactly'],
      [
        PLUGIN,
        FIRST_CONFIRMED,
        FIRST_CONFIRMED.replace(
          'args.isTrue("confirmed")',
          '((try? args.bool("confirmed")) ?? false)',
        ),
      ],
    );
  });

  test("confirmed forced true in the channel fetch arm", () => {
    expectViolationWith(
      "G6-fetch-args",
      ['case "e2ee_text_attachment_fetch_chunked" must be exactly'],
      [
        PLUGIN,
        SECOND_CONFIRMED,
        SECOND_CONFIRMED.replace('args.isTrue("confirmed")', "true"),
      ],
    );
  });

  test("confirmed dropped from the channel fetch arm", () => {
    expectViolationWith(
      "G6-fetch-args",
      ['case "e2ee_text_attachment_fetch_chunked" must be exactly'],
      [
        PLUGIN,
        SECOND_CONFIRMED,
        SECOND_CONFIRMED.replace('confirmed: args.isTrue("confirmed"),\n', ""),
      ],
    );
  });

  test('"confirmed" read outside the fetch arms', () => {
    expectViolationWith(
      "G6-fetch-args",
      ['"confirmed" outside the fetch arms'],
      [CHUNKED, LOCAL_ID, `${LOCAL_ID}        _ = "confirmed"\n`],
    );
  });

  test("a save method named in the plugin", () => {
    expectViolationWith(
      "G8b-native-only",
      ["attachmentSaveToDir"],
      [
        PLUGIN,
        "        case \"e2ee_status\":\n            return try engine.status()\n",
        '        case "e2ee_status":\n            return try engine.attachmentSaveToDir(messageId: "m", idx: 0, dir: "/", progress: nil)\n',
      ],
    );
  });

  test("a save method reached from the one-shot save", () => {
    expectViolationWith(
      "G8b-reach",
      ["attachmentSaveName"],
      [
        TRANSFER,
        "            var exported = try engine.attachmentForExport(messageId: messageId, idx: idx)\n",
        "            _ = try engine.attachmentSaveName(messageId: messageId, idx: idx)\n            var exported = try engine.attachmentForExport(messageId: messageId, idx: idx)\n",
      ],
    );
  });

  test("a save method named in AttachmentTransfer.swift", () => {
    // The save lives in ChunkedSave.swift; the one-shot transfer's file
    // (byte-identical to its base) may not name the save methods at all.
    expectViolationWith(
      "G8b-native-only",
      ["attachmentSaveToDir named in", "allowed only in ChunkedSave.swift"],
      [
        TRANSFER,
        "            var exported = try engine.attachmentForExport(messageId: messageId, idx: idx)\n",
        '            _ = try engine.attachmentSaveToDir(messageId: messageId, idx: idx, dir: folder.path, progress: nil)\n            var exported = try engine.attachmentForExport(messageId: messageId, idx: idx)\n',
      ],
    );
  });

  test("the streamed save answering the folder's path", () => {
    expectViolationWith(
      "G8b-return",
      ["saveChunked"],
      [CHUNKED, '        return "saved"\n', "        return folder.path\n"],
    );
  });

  test("the save arm taking a folder from the webview", () => {
    expectViolationWith(
      "G6-save-args",
      ['case "e2ee_attachment_save_chunked" must be exactly'],
      [
        PLUGIN,
        '                idx: args.uint32("idx"),\n                progress: progress\n',
        '                idx: args.uint32("idx"),\n                dir: args.string("dir"),\n                progress: progress\n',
      ],
    );
  });

  test("runSave off the fetch worker", () => {
    expectViolationWith(
      "G7-save-worker",
      ["runSave must be called once, from a fetchWorker.submit closure"],
      [
        PLUGIN,
        SAVE_SUBMIT,
        SAVE_SUBMIT.replace("Self.fetchWorker.submit", "Self.fetchCancelWorker.submit"),
      ],
    );
  });

  test("the save row routed generic, its counts moved with it", () => {
    expectViolationWith(
      "G6-save-route",
      ["e2ee_attachment_save_chunked must be .chunkedSave", "is .generic"],
      [
        COMMANDS,
        '("e2ee_attachment_save_chunked", .chunkedSave),',
        '("e2ee_attachment_save_chunked", .generic),',
      ],
      [COMMANDS, "static let genericCount = 47", "static let genericCount = 48"],
      [COMMANDS, "static let chunkedSaveCount = 1", "static let chunkedSaveCount = 0"],
    );
  });

  test("the metered arm answering a constant", () => {
    expectViolationWith(
      "G6-save-args",
      ["case .networkMetered:"],
      [PLUGIN, METERED, '            call.resolve(["json": "false"])\n'],
    );
  });

  test("a fourth progress relay", () => {
    expectViolationWith(
      "G8b-progress-sink",
      ["(found 4)"],
      [
        PLUGIN,
        "        case .chunkedFetchCancel:\n",
        "        case .chunkedFetchCancel:\n            let progress = AttachmentProgressRelay(self)\n",
      ],
    );
  });

  test("the channel text save row missing, the out count lowered with it", () => {
    expectViolationWith(
      "G6-count",
      ["the table has 58 .out lines; the contract pins 59"],
      [COMMANDS, '        ("e2ee_text_attachment_save_chunked", .out),\n', ""],
      [COMMANDS, "static let outCount = 59", "static let outCount = 58"],
    );
  });
});

// Phase 4 renderer R1, wave 3 audit MINOR-6: the streamed save's order
// (G8b-save-order) and the leftover sweep's filter (G8b-save-sweep), on the
// real tree.
describe("renderer slice R1: save order and leftover sweep", () => {
  const CHUNKED = `${SOURCES}/ChunkedSave.swift`;
  const TASK =
    "        let task = ChunkedSaveTask(cancelling: localId)\n        defer { task.end() }\n";
  const CONSENT_GUARD = "        guard !session.outcome.isSettled,\n";
  const PICKER = "        guard let folder = try pickSaveFolder(session) else {\n";
  const REGULAR_ONLY =
    "                if (try? item.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true {\n                    try? fileManager.removeItem(at: item)\n                }\n";

  test("the consent guard removed", () => {
    expectViolationWith(
      "G8b-save-order",
      ["the consent guard must be", "(found 0 and 0)"],
      [
        CHUNKED,
        "              try NativeConfirmPresenter.shared.confirm(req: consent(named: name)),\n",
        "",
      ],
    );
  });

  test("an engine write before the folder picker", () => {
    expectViolationWith(
      "G8b-save-order",
      ["the engine write must be", "(found 1 and 2)"],
      [
        CHUNKED,
        PICKER,
        `        _ = try engine.attachmentSaveToDir(messageId: messageId, idx: idx, dir: NSTemporaryDirectory(), progress: progress)\n${PICKER}`,
      ],
    );
  });

  test("the folder's security scope never started", () => {
    expectViolationWith(
      "G8b-save-order",
      ["the folder's security scope must be", "(found 0 and 0)"],
      [
        CHUNKED,
        "on every path.\n        let scoped = folder.startAccessingSecurityScopedResource()\n",
        "on every path.\n        let scoped = false\n",
      ],
    );
  });

  test("the background task begun before the picker", () => {
    expectViolationWith(
      "G8b-save-order",
      ["the background task must come after the folder picker"],
      [CHUNKED, TASK, ""],
      [CHUNKED, CONSENT_GUARD, `${TASK}${CONSENT_GUARD}`],
    );
  });

  test("a background task begun outside its init", () => {
    expectViolationWith(
      "G8b-save-order",
      ["beginBackgroundTask must be called once, in ChunkedSaveTask's init (found 2)"],
      [
        CHUNKED,
        PICKER,
        `        _ = UIApplication.shared.beginBackgroundTask(expirationHandler: nil)\n${PICKER}`,
      ],
    );
  });

  test("the sweep without the temp-name filter", () => {
    expectViolationWith(
      "G8b-save-sweep",
      ["removeLeftovers must hold exactly one"],
      [
        CHUNKED,
        "            for name in names where isSaveTemp(name) {\n",
        "            for name in names {\n",
      ],
    );
  });

  test("the sweep without the regular-file guard", () => {
    expectViolationWith(
      "G8b-save-sweep",
      ["removeLeftovers must hold exactly one"],
      [CHUNKED, REGULAR_ONLY, "                try? fileManager.removeItem(at: item)\n"],
    );
  });

  test("a removal outside the sweep loop", () => {
    expectViolationWith(
      "G8b-save-sweep",
      ["removeItem must be named once in ChunkedSave.swift, in removeLeftovers (found 2)"],
      [
        CHUNKED,
        "            remove(record)\n",
        "            try? FileManager.default.removeItem(atPath: record)\n            remove(record)\n",
      ],
    );
  });
});

// Large sends: `allowDirect` of the two uploads, on the real tree. The
// page asks and the server decides, so neither a fixed value nor another
// reader may stand in for `args.isTrue("allowDirect")`.
describe("large sends: allowDirect of the uploads", () => {
  const READ = 'args.isTrue("allowDirect")';
  const TAIL = "                progress: progress\n            ))\n";
  const UPLOADS = [
    {
      name: "e2ee_attachment_upload",
      anchor: `                allowDirect: ${READ},\n${TAIL}        case "e2ee_text_attachment_upload":`,
    },
    {
      name: "e2ee_text_attachment_upload",
      anchor: `                allowDirect: ${READ},\n${TAIL}        default:\n`,
    },
  ];
  const WRONG = [
    ["hard-coded false", "false"],
    ["hard-coded true", "true"],
    [
      "read by the throwing reader",
      '((try? args.bool("allowDirect")) ?? false)',
    ],
    [
      "read by the optional reader",
      '((try? args.optionalBool("allowDirect")) ?? nil) ?? true',
    ],
    ["negated", `!${READ}`],
    ["read under another key", 'args.isTrue("direct")'],
  ];
  const IS_TRUE_GUARD =
    "    func isTrue(_ key: String) -> Bool {\n        guard let number = value(key) as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {\n            return false\n";

  for (const { name, anchor } of UPLOADS) {
    for (const [what, value] of WRONG) {
      test(`${name}: allowDirect ${what}`, () => {
        expectViolationWith(
          "G6-upload-args",
          [`case "${name}" must be exactly`],
          [PLUGIN, anchor, anchor.replace(READ, value)],
        );
      });
    }

    test(`${name}: "confirmed" read in the upload arm`, () => {
      expectViolationWith(
        "G6-fetch-args",
        ['"confirmed" outside the fetch arms'],
        [PLUGIN, anchor, anchor.replace(READ, 'args.isTrue("confirmed")')],
      );
    });
  }

  test("allowDirect read in another send arm", () => {
    expectViolationWith(
      "G6-fetch-args",
      ['"allowDirect" outside the fetch arms and the two upload arms'],
      [
        PLUGIN,
        "            return try engine.attachmentUploadsPending()\n",
        `            _ = ${READ}\n            return try engine.attachmentUploadsPending()\n`,
      ],
    );
  });

  test("allowDirect named in another file", () => {
    const LOCAL_ID =
      "        let localId = try engine.attachmentSaveLocalId(messageId: messageId, idx: idx)\n";
    expectViolationWith(
      "G6-fetch-args",
      ['"allowDirect" outside the fetch arms and the two upload arms'],
      [
        `${SOURCES}/ChunkedSave.swift`,
        LOCAL_ID,
        `${LOCAL_ID}        _ = "allowDirect"\n`,
      ],
    );
  });

  test("isTrue answering true for anything that is not a boolean", () => {
    expectViolationWith(
      "G6-fetch-args",
      ["E2eeCallArgs.isTrue must be declared once"],
      [
        PLUGIN,
        IS_TRUE_GUARD,
        IS_TRUE_GUARD.replace("return false", "return true"),
      ],
    );
  });

  test("isTrue stays pinned for the uploads when the bindings lack a fetch method", () => {
    expectViolationWith(
      "G6-fetch-args",
      ["E2eeCallArgs.isTrue must be declared once"],
      [
        BINDINGS,
        "open func attachmentAckFlush(",
        "open func attachmentAckFlushGone(",
      ],
      [
        PLUGIN,
        IS_TRUE_GUARD,
        IS_TRUE_GUARD.replace("return false", "return true"),
      ],
    );
  });
});
