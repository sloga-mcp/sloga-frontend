/**
 * check-android-e2ee-libs.mjs (plan D11), run as android-compile-gate.sh runs
 * it: a child process whose exit status is the verdict.
 *
 * Every fixture is a client root in a mkdtemp folder under the OS temp dir:
 * a synthetic acutest_e2ee.kt, three synthetic ELF shared objects whose
 * .dynsym exports exactly the symbols a test chooses, and a PROVENANCE file in
 * regen-android.sh's format with the real hashes of those files. A good
 * fixture passes; each negative control breaks ONE thing and must fail for
 * that reason alone (the "FAILED: 1 check(s)" assertions).
 *
 * The stale-bindings control also runs on the real pre-S7 .kt, read from the
 * literal commit 5b61eef1 (the S7 frontend base, carrying the d12b6ed4 v0.69
 * regen), never from HEAD: a control against HEAD goes vacuous once the S7
 * regen lands. Likewise the S2 control reads the real S7 .kt (the 37497811
 * regen, no text_authority_sign) from the literal commit 68653961, and the S4
 * control reads the real S2 .kt (the 2872fb61 regen, no history commands) from
 * the literal commit b011e7c7. Slice 1's control reads the last .kt before
 * the six timed/delete methods from the literal commit 474800c1 (the Slice 1
 * frontend base); the three older real .kt files lack those six as well, so
 * each of them now fails two independent checks. Slice 3's control reads the
 * last .kt before the two message status methods from the literal commit
 * d7b3dbd4 (the protected S3 regen, whole text plane and Slice 1's six); every
 * older real .kt lacks those two as well, so each fails one more check.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ABIS,
  EPH_METHODS,
  exportedFunctions,
  KT_REL,
  ktChecksumCount,
  ktSymbols,
  parseProvenance,
  PROVENANCE_REL,
  readDynamicSymbols,
  RECEIPT_METHODS,
  snakeToCamel,
  TEXT_METHODS,
} from "./check-android-e2ee-libs.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, "check-android-e2ee-libs.mjs");
const CLIENT = dirname(here);
const REPO = dirname(dirname(CLIENT));

const PRE_S7_COMMIT = "5b61eef1";
const S7_COMMIT = "68653961";
const S2_COMMIT = "b011e7c7";
// The two history commands S4 added. Named here, not read from TEXT_METHODS:
// dropping one from the script's list must turn these tests red.
const S4_METHODS = ["text_history_link_build", "text_history_import"];
const S4_COMMIT = "b89f943b";
// The channel file methods S3 added, by hand for the same reason.
const S3_METHODS = [
  "text_attachment_capability",
  "text_attachment_prepare",
  "text_attachment_ciphertext",
  "text_attachment_attach",
  "text_attachment_release",
  "text_attachment_budget",
  "text_attachment_fetch_target",
  "text_attachment_expected_len",
  "text_attachment_store",
  "text_attachment_unavailable",
  "text_attachment_meta",
  "text_attachment_open_for_render",
];
// The owner recovery methods, by hand for the same reason, and the last regen
// before them: its .kt has everything else. A literal commit, never HEAD (the
// recovery regen changes HEAD's .kt).
const RECOVERY_METHODS = [
  "text_seat_list_recover_preview",
  "text_seat_list_recover_commit",
  "text_seat_list_recover_abandon",
  "text_seat_list_recover_cancel",
  "text_recovery_capability",
];
const PRE_RECOVERY_COMMIT = "ed91ca7d";
// The Protected server methods, by hand for the same reason, and the last regen
// before them: its .kt has everything else. A literal commit, never HEAD.
const SERVER_METHODS = [
  "text_server_pin",
  "text_server_map",
  "text_server_owner_confirm",
  "text_server_seats_sign",
  "text_server_capability",
];
const PRE_SERVER_COMMIT = "c859a92b";
// Methods one commit's bindings lack, in TEXT_METHODS order.
const RECOVERY_ON = [...RECOVERY_METHODS, ...SERVER_METHODS].join(" ");
const S3_ON = [...S3_METHODS, RECOVERY_ON].join(" ");
const S4_ON = [...S4_METHODS, S3_ON].join(" ");
const RECOVERY_STALE = new RegExp(
  `lacks 10 of 46 protected-text methods .*: ${RECOVERY_ON}$`,
  "m",
);
const SERVER_STALE = new RegExp(
  `lacks 5 of 46 protected-text methods .*: ${SERVER_METHODS.join(" ")}$`,
  "m",
);
// The frontend base of Slice 1 (474800c1), carrying the last regen before the
// six timed/delete methods: its .kt has the whole text plane and none of
// them. A literal commit, never HEAD (the Slice 1 regen changes HEAD's .kt).
const PRE_EPH_COMMIT = "474800c1";
// Slice 1's six methods, typed here by hand from regen-android.sh's
// EPH_METHODS: dropping one from the script's list must turn a test red.
const SLICE1_METHODS = [
  "encrypt_with",
  "encrypt_group_with",
  "delete_messages",
  "delete_for_everyone",
  "sweep",
  "newest_message",
];
const EPH_STALE =
  /acutest_e2ee\.kt lacks 6 of 6 timed\/delete methods \(stale bindings\?\): encrypt_with encrypt_group_with delete_messages delete_for_everyone sweep newest_message$/m;
// The protected S3 regen (d7b3dbd4), the last before Slice 3's two message
// status methods: its .kt has the whole text plane and Slice 1's six, and
// neither of them. A literal commit, never HEAD (the Slice 3 regen changes
// HEAD's .kt).
const PRE_RECEIPT_COMMIT = "d7b3dbd4";
// Slice 3's two methods, typed here by hand from the e2ee-android crate:
// dropping one from the script's list must turn a test red.
const SLICE3_METHODS = ["send_receipts", "confirm_receipts"];
const RECEIPT_STALE =
  /acutest_e2ee\.kt lacks 2 of 2 message status methods \(stale bindings\?\): send_receipts confirm_receipts$/m;
const COMMIT = "e8939a5bd0209e410e718fee8214d0fdff0559c7";
const OTHER_COMMIT = "0123456789abcdef0123456789abcdef01234567";

const STB_LOCAL = 0;
const STB_GLOBAL = 1;
const STT_OBJECT = 1;
const STT_FUNC = 2;
const STV_HIDDEN = 2;

// ---- synthetic ELF -------------------------------------------------------

/**
 * A minimal little-endian ELF: header, .dynstr, .dynsym and the section
 * header table ([0] null, [1] .dynsym linked to [2] .dynstr). `symbols` are
 * { name, bind = GLOBAL, type = FUNC, visibility = DEFAULT, defined = true }.
 */
function buildElf({ elfClass, machine, type = 3, symbols }) {
  const is64 = elfClass === 64;
  const ehsize = is64 ? 64 : 52;
  const shentsize = is64 ? 64 : 40;
  const symSize = is64 ? 24 : 16;

  const names = [0];
  const nameOffsets = [];
  for (const s of symbols) {
    nameOffsets.push(names.length);
    names.push(...Buffer.from(s.name, "latin1"), 0);
  }
  const dynstr = Buffer.from(names);
  const dynstrOff = ehsize;
  const dynsymOff = Math.ceil((dynstrOff + dynstr.length) / 8) * 8;
  const dynsymSize = (symbols.length + 1) * symSize;
  const shoff = Math.ceil((dynsymOff + dynsymSize) / 8) * 8;
  const buf = Buffer.alloc(shoff + 3 * shentsize);

  buf.writeUInt32BE(0x7f454c46, 0);
  buf[4] = is64 ? 2 : 1;
  buf[5] = 1;
  buf[6] = 1;
  buf.writeUInt16LE(type, 16);
  buf.writeUInt16LE(machine, 18);
  buf.writeUInt32LE(1, 20);
  if (is64) {
    buf.writeBigUInt64LE(BigInt(shoff), 40);
    buf.writeUInt16LE(ehsize, 52);
    buf.writeUInt16LE(shentsize, 58);
    buf.writeUInt16LE(3, 60);
  } else {
    buf.writeUInt32LE(shoff, 32);
    buf.writeUInt16LE(ehsize, 40);
    buf.writeUInt16LE(shentsize, 46);
    buf.writeUInt16LE(3, 48);
  }

  dynstr.copy(buf, dynstrOff);
  symbols.forEach((s, i) => {
    const at = dynsymOff + (i + 1) * symSize;
    const info = ((s.bind ?? STB_GLOBAL) << 4) | (s.type ?? STT_FUNC);
    const shndx = s.defined === false ? 0 : 1;
    buf.writeUInt32LE(nameOffsets[i], at);
    buf[at + (is64 ? 4 : 12)] = info;
    buf[at + (is64 ? 5 : 13)] = s.visibility ?? 0;
    buf.writeUInt16LE(shndx, at + (is64 ? 6 : 14));
  });

  const section = (index, { type: shType, offset, size, link, entsize }) => {
    const at = shoff + index * shentsize;
    buf.writeUInt32LE(shType, at + 4);
    if (is64) {
      buf.writeBigUInt64LE(BigInt(offset), at + 24);
      buf.writeBigUInt64LE(BigInt(size), at + 32);
      buf.writeUInt32LE(link, at + 40);
      buf.writeBigUInt64LE(BigInt(entsize), at + 56);
    } else {
      buf.writeUInt32LE(offset, at + 16);
      buf.writeUInt32LE(size, at + 20);
      buf.writeUInt32LE(link, at + 24);
      buf.writeUInt32LE(entsize, at + 36);
    }
  };
  section(1, {
    type: 11,
    offset: dynsymOff,
    size: dynsymSize,
    link: 2,
    entsize: symSize,
  });
  section(2, {
    type: 3,
    offset: dynstrOff,
    size: dynstr.length,
    link: 0,
    entsize: 0,
  });
  return buf;
}

// ---- synthetic bindings --------------------------------------------------

/**
 * A .kt shaped like uniffi's output: the text plane, Slice 1's and Slice 3's
 * methods and a few others.
 */
function goodKt({
  methods = TEXT_METHODS,
  eph = EPH_METHODS,
  receipts = RECEIPT_METHODS,
} = {}) {
  const all = [
    "is_provisioned",
    "enable_group",
    ...methods,
    ...eph,
    ...receipts,
  ];
  const lines = [
    "package uniffi.acutest_e2ee",
    "",
    "internal interface IntegrityCheckingUniffiLib : Library {",
    "    fun ffi_acutest_e2ee_uniffi_contract_version(",
    "    ): Int",
  ];
  for (const m of all) {
    lines.push(
      `    fun uniffi_acutest_e2ee_checksum_method_e2eeengine_${m}(`,
      "    ): Short",
    );
  }
  lines.push(
    "    fun uniffi_acutest_e2ee_checksum_method_textconfirm_confirm(",
    "    ): Short",
    "}",
    "internal interface UniffiLib : Library {",
    "    fun uniffi_acutest_e2ee_fn_init_callback_vtable_textconfirm(vtable: UniffiVTableCallbackInterfaceTextConfirm,",
    "    ): Unit",
    "    fun ffi_acutest_e2ee_rustbuffer_free(`buf`: RustBuffer.ByValue,uniffi_out_err: UniffiRustCallStatus,",
    "    ): Unit",
  );
  for (const m of all) {
    lines.push(
      `    fun uniffi_acutest_e2ee_fn_method_e2eeengine_${m}(\`ptr\`: Pointer,uniffi_out_err: UniffiRustCallStatus,`,
      "    ): RustBuffer.ByValue",
    );
  }
  lines.push(
    "}",
    "private fun uniffiCheckContractApiVersion(lib: IntegrityCheckingUniffiLib) {",
    "    val scaffolding_contract_version = lib.ffi_acutest_e2ee_uniffi_contract_version()",
    "}",
    "private fun uniffiCheckApiChecksums(lib: IntegrityCheckingUniffiLib) {",
  );
  for (const m of all) {
    lines.push(
      `    if (lib.uniffi_acutest_e2ee_checksum_method_e2eeengine_${m}() != 1234.toShort()) {`,
      '        throw RuntimeException("UniFFI API checksum mismatch: try cleaning and rebuilding your project")',
      "    }",
    );
  }
  lines.push("}", "public interface E2eeEngineInterface {");
  for (const m of all) lines.push(`    fun \`${snakeToCamel(m)}\`(): String`);
  lines.push("}", "open class E2eeEngine : E2eeEngineInterface {");
  for (const m of all) {
    lines.push(`    override fun \`${snakeToCamel(m)}\`(): String { TODO() }`);
  }
  lines.push("}", "public interface TextConfirm {", "}", "");
  return lines.join("\n");
}

/** What a correct .so exports for `kt`: every bound symbol, as functions. */
function exportsFor(kt) {
  const names = new Set(ktSymbols(kt));
  for (const m of [...TEXT_METHODS, ...EPH_METHODS, ...RECEIPT_METHODS]) {
    names.add(`uniffi_acutest_e2ee_fn_method_e2eeengine_${m}`);
    names.add(`uniffi_acutest_e2ee_checksum_method_e2eeengine_${m}`);
  }
  return [...names].sort().map((name) => ({ name }));
}

// Data and imported symbols a real .so also carries; never required.
const BACKGROUND_SYMBOLS = [
  { name: "UNIFFI_META_ACUTEST_E2EE_INTERFACE_E2EEENGINE", type: STT_OBJECT },
  { name: "malloc", defined: false },
  { name: "__cxa_finalize", defined: false },
];

// ---- fixture trees -------------------------------------------------------

let tmp;
let counter = 0;

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "check-android-e2ee-libs-test-"));
});

after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const soRel = (abi) => `android/app/src/main/jniLibs/${abi}/libacutest_e2ee.so`;

function writeAt(root, rel, bytes) {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

/** Writes `abi`'s .so under `root`, exporting `symbols`. */
function writeSo(root, abi, symbols) {
  writeAt(root, soRel(abi), buildElf({ ...ABIS[abi], symbols }));
}

/**
 * Writes PROVENANCE in regen-android.sh's layout with the hashes of the files
 * now under `root`. `overrides` replaces values; `null` drops the key;
 * `extra` appends raw lines.
 */
function writeProvenance(root, { overrides = {}, extra = [] } = {}) {
  const kt = readFileSync(join(root, KT_REL));
  const abis = Object.keys(ABIS);
  const entries = [
    ["format", "regen-android/1"],
    [
      "generator",
      "acutest-desktop/src-tauri/e2ee-android/scripts/regen-android.sh",
    ],
    ["generated_utc", "2026-10-27T07:00:00Z"],
    ["desktop_commit", COMMIT],
    ["desktop_branch", "feat/protected-channels-s7"],
    ["dirty", "false"],
    ["uniffi", "0.29.5"],
    ["kt_checksums", String(ktChecksumCount(kt.toString("utf8")))],
    ["regen_rule", "Regenerate whenever ...: cargo-ndk release builds"],
    ...abis.map((abi) => [`sha256.unstripped.${abi}`, sha256(abi)]),
    ...abis.map((abi) => [
      `sha256.shipped.${abi}`,
      sha256(readFileSync(join(root, soRel(abi)))),
    ]),
    ["sha256.kt", sha256(kt)],
  ];
  const lines = [
    "# libacutest_e2ee.so + acutest_e2ee.kt provenance. Written by regen-android.sh; do not edit.",
  ];
  for (const [key, value] of entries) {
    const v = key in overrides ? overrides[key] : value;
    if (v !== null) lines.push(`${key}: ${v}`);
  }
  writeAt(root, PROVENANCE_REL, [...lines, ...extra, ""].join("\n"));
}

/**
 * A complete, consistent client root. `exports(abi, symbols)` may edit an
 * ABI's export list before it is written.
 */
function makeTree({ kt = goodKt(), exports = (_abi, s) => s, root } = {}) {
  root ??= join(tmp, String(counter++));
  writeAt(root, KT_REL, kt);
  for (const abi of Object.keys(ABIS)) {
    writeSo(
      root,
      abi,
      exports(abi, [...exportsFor(kt), ...BACKGROUND_SYMBOLS]),
    );
  }
  writeProvenance(root);
  return root;
}

function run(args, { cwd = CLIENT, script = SCRIPT } = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: "utf8",
  });
}

const check = (root, ...args) => run(["--root", root, ...args]);

function assertPass(result) {
  assert.equal(
    result.status,
    0,
    `exit 0 expected; stderr: ${result.stderr}\nstdout: ${result.stdout}`,
  );
  assert.match(result.stdout, /\[android-e2ee-libs\] OK: /);
  assert.equal(result.stderr, "");
}

/** Exit 1, `failures` FAIL lines, and one of them matching `re`. */
function assertFails(result, re, failures = 1) {
  assert.equal(result.status, 1, `exit 1 expected; stdout: ${result.stdout}`);
  assert.match(result.stderr, re);
  assert.match(result.stderr, new RegExp(`FAILED: ${failures} check\\(s\\)`));
  assert.doesNotMatch(result.stdout, /OK: /);
}

// ---- tests ---------------------------------------------------------------

describe("ELF dynamic symbol reader", () => {
  for (const abi of Object.keys(ABIS)) {
    test(`${abi}: class, machine and every symbol round-trip`, () => {
      const symbols = [
        { name: "uniffi_acutest_e2ee_fn_a" },
        { name: "data_symbol", type: STT_OBJECT },
        { name: "imported", defined: false },
      ];
      const elf = readDynamicSymbols(buildElf({ ...ABIS[abi], symbols }));
      assert.equal(elf.elfClass, ABIS[abi].elfClass);
      assert.equal(elf.machine, ABIS[abi].machine);
      assert.equal(elf.type, 3);
      assert.deepEqual(
        elf.symbols.map((s) => [s.name, s.defined, s.type]),
        [
          ["uniffi_acutest_e2ee_fn_a", true, STT_FUNC],
          ["data_symbol", true, STT_OBJECT],
          ["imported", false, STT_FUNC],
        ],
      );
    });
  }

  test("only defined, global, visible functions count as exported", () => {
    const elf = readDynamicSymbols(
      buildElf({
        ...ABIS["arm64-v8a"],
        symbols: [
          { name: "exported" },
          { name: "undefined_import", defined: false },
          { name: "local", bind: STB_LOCAL },
          { name: "hidden", visibility: STV_HIDDEN },
          { name: "object", type: STT_OBJECT },
        ],
      }),
    );
    assert.deepEqual([...exportedFunctions(elf.symbols)], ["exported"]);
  });

  test("malformed input throws instead of guessing", () => {
    assert.throws(() => readDynamicSymbols(Buffer.alloc(100)), /not an ELF/);
    const good = buildElf({ ...ABIS.x86_64, symbols: [{ name: "a" }] });
    const bigEndian = Buffer.from(good);
    bigEndian[5] = 2;
    assert.throws(() => readDynamicSymbols(bigEndian), /little-endian/);
    assert.throws(
      () => readDynamicSymbols(good.subarray(0, good.length - 8)),
      /out of bounds/,
    );
    const noDynsym = Buffer.from(good);
    // section [1]'s type: 11 (SHT_DYNSYM) -> 1 (SHT_PROGBITS)
    noDynsym.writeUInt32LE(1, noDynsym.length - 2 * 64 + 4);
    assert.throws(() => readDynamicSymbols(noDynsym), /one \.dynsym/);
  });
});

describe("PROVENANCE parser", () => {
  test("key: value lines, comments and blanks skipped", () => {
    const map = parseProvenance(
      "# comment\n\nformat: regen-android/1\nregen_rule: a: b: c\n",
    );
    assert.deepEqual(
      [...map],
      [
        ["format", "regen-android/1"],
        ["regen_rule", "a: b: c"],
      ],
    );
  });

  test("a repeated key or a malformed line throws; dirty_path may repeat", () => {
    assert.throws(
      () => parseProvenance("dirty: false\ndirty: false\n"),
      /more than once/,
    );
    assert.throws(() => parseProvenance("dirty false\n"), /not "key: value"/);
    assert.deepEqual(
      parseProvenance("dirty_path: a\ndirty_path: b\n").get("dirty_path"),
      ["a", "b"],
    );
  });
});

describe("a consistent tree passes", () => {
  test("the synthetic good tree (exit 0)", () => {
    const result = check(makeTree());
    assertPass(result);
    for (const abi of Object.keys(ABIS)) {
      assert.match(
        result.stdout,
        new RegExp(`${abi}: exports all \\d+ required symbols`),
      );
    }
  });

  test("--expect-desktop-commit with the recorded commit", () => {
    assertPass(check(makeTree(), "--expect-desktop-commit", COMMIT));
  });

  test("the default root is the script's client root, from any cwd", () => {
    const repo = join(tmp, String(counter++), "repo");
    const client = join(repo, "packages", "client");
    const script = join(client, "scripts", "check-android-e2ee-libs.mjs");
    mkdirSync(dirname(script), { recursive: true });
    copyFileSync(SCRIPT, script);
    makeTree({ root: client });
    for (const cwd of [repo, client, tmp]) {
      const result = run([], { cwd, script });
      assertPass(result);
      assert.ok(
        result.stdout.startsWith(`[android-e2ee-libs] client root ${client}\n`),
        result.stdout,
      );
    }
  });
});

describe("negative controls (each must fail)", () => {
  test("hash mismatch: a shipped .so differs from PROVENANCE", () => {
    const root = makeTree();
    const path = join(root, soRel("x86_64"));
    writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from([0])]));
    assertFails(
      check(root),
      /FAIL: android\/app\/src\/main\/jniLibs\/x86_64\/libacutest_e2ee\.so sha256 [0-9a-f]{64} != PROVENANCE/,
    );
  });

  test("hash mismatch: the .kt differs from PROVENANCE", () => {
    const root = makeTree();
    writeFileSync(join(root, KT_REL), goodKt() + "// edited\n");
    assertFails(
      check(root),
      /FAIL: .*acutest_e2ee\.kt sha256 .* != PROVENANCE/,
    );
  });

  test("dirty: true (with its dirty_path lines)", () => {
    const root = makeTree();
    writeProvenance(root, {
      overrides: { dirty: "true" },
      extra: [
        "dirty_path:  M e2ee-core/src/lib.rs",
        "dirty_path: ?? scratch.rs",
      ],
    });
    assertFails(check(root), /FAIL: PROVENANCE dirty is "true"/);
  });

  test("missing symbol: one ABI lacks a checksum the .kt binds", () => {
    const gone =
      "uniffi_acutest_e2ee_checksum_method_e2eeengine_is_provisioned";
    const root = makeTree({
      exports: (abi, s) =>
        abi === "armeabi-v7a" ? s.filter((x) => x.name !== gone) : s,
    });
    const result = check(root);
    assertFails(
      result,
      new RegExp(
        `FAIL: .*armeabi-v7a/libacutest_e2ee\\.so does not export 1 symbol\\(s\\) the bindings need: ${gone}$`,
        "m",
      ),
    );
  });

  test("missing symbol: the contract version", () => {
    const root = makeTree({
      exports: (abi, s) =>
        abi === "arm64-v8a"
          ? s.filter(
              (x) => x.name !== "ffi_acutest_e2ee_uniffi_contract_version",
            )
          : s,
    });
    assertFails(
      check(root),
      /arm64-v8a.*does not export 1 symbol.*: ffi_acutest_e2ee_uniffi_contract_version$/m,
    );
  });

  test("missing symbol: a text method's function, though the .kt omits it", () => {
    // A .kt that never names the fn symbol must not shrink the requirement.
    const kt = goodKt().replace(
      /^ {4}fun uniffi_acutest_e2ee_fn_method_e2eeengine_text_encrypt\(.*\n.*\n/m,
      "",
    );
    assert.doesNotMatch(
      kt,
      /uniffi_acutest_e2ee_fn_method_e2eeengine_text_encrypt\b/,
    );
    const root = makeTree({
      kt,
      exports: (abi, s) =>
        abi === "x86_64"
          ? s.filter(
              (x) =>
                x.name !==
                "uniffi_acutest_e2ee_fn_method_e2eeengine_text_encrypt",
            )
          : s,
    });
    assertFails(
      check(root),
      /x86_64.*: uniffi_acutest_e2ee_fn_method_e2eeengine_text_encrypt$/m,
    );
  });

  for (const [label, edit] of [
    ["undefined (imported, not exported)", { defined: false }],
    ["LOCAL binding", { bind: STB_LOCAL }],
    ["HIDDEN visibility", { visibility: STV_HIDDEN }],
    ["a data object, not a function", { type: STT_OBJECT }],
  ]) {
    test(`missing symbol: present but ${label}`, () => {
      const name = "uniffi_acutest_e2ee_checksum_method_e2eeengine_text_join";
      const root = makeTree({
        exports: (abi, s) =>
          abi === "arm64-v8a"
            ? s.map((x) => (x.name === name ? { ...x, ...edit } : x))
            : s,
      });
      assertFails(
        check(root),
        new RegExp(`arm64-v8a.*does not export 1 symbol.*: ${name}$`, "m"),
      );
    });
  }

  test("stale .kt: synthetic pre-S7 bindings (no text plane)", () => {
    const root = makeTree({ kt: goodKt({ methods: [] }) });
    assertFails(
      check(root),
      /FAIL: .*acutest_e2ee\.kt lacks 46 of 46 protected-text methods \(stale bindings\?\)/,
    );
  });

  test(`stale .kt: the real pre-S7 bindings at ${PRE_S7_COMMIT}`, () => {
    const show = spawnSync(
      "git",
      ["-C", REPO, "show", `${PRE_S7_COMMIT}:packages/client/${KT_REL}`],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    assert.equal(show.status, 0, `git show failed: ${show.stderr}`);
    const kt = show.stdout;
    assert.ok(kt.includes("package uniffi.acutest_e2ee"), "a uniffi .kt");
    assert.ok(ktSymbols(kt).length > 100, "it binds the pre-S7 symbol set");
    // Libraries that export everything this .kt binds, and a PROVENANCE that
    // agrees with every file: only the missing text plane, (Slice 1) the
    // missing timed/delete methods and (Slice 3) the missing message status
    // methods can fail it, each its own check.
    const root = makeTree({ kt });
    const result = check(root);
    assertFails(
      result,
      /acutest_e2ee\.kt lacks 46 of 46 protected-text methods/,
      3,
    );
    assert.match(result.stderr, EPH_STALE);
    assert.match(result.stderr, RECEIPT_STALE);
  });

  test(`stale .kt: the real S7 bindings at ${S7_COMMIT} (no text_authority_sign)`, () => {
    const show = spawnSync(
      "git",
      ["-C", REPO, "show", `${S7_COMMIT}:packages/client/${KT_REL}`],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    assert.equal(show.status, 0, `git show failed: ${show.stderr}`);
    const kt = show.stdout;
    assert.ok(kt.includes("package uniffi.acutest_e2ee"), "a uniffi .kt");
    assert.ok(
      kt.includes(
        "lib.uniffi_acutest_e2ee_checksum_method_e2eeengine_text_owner_handover_sign()",
      ),
      "it carries the S7 text plane",
    );
    // As above: only the methods S2 and S4 added, and Slice 1's and Slice
    // 3's, can fail it.
    const root = makeTree({ kt });
    const result = check(root);
    assertFails(
      result,
      new RegExp(
        `lacks 25 of 46 protected-text methods .*: text_authority_sign ${S4_ON}$`,
        "m",
      ),
      3,
    );
    assert.match(result.stderr, EPH_STALE);
    assert.match(result.stderr, RECEIPT_STALE);
  });

  test(`stale .kt: the real S2 bindings at ${S2_COMMIT} (no history commands)`, () => {
    const show = spawnSync(
      "git",
      ["-C", REPO, "show", `${S2_COMMIT}:packages/client/${KT_REL}`],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    assert.equal(show.status, 0, `git show failed: ${show.stderr}`);
    const kt = show.stdout;
    assert.ok(kt.includes("package uniffi.acutest_e2ee"), "a uniffi .kt");
    assert.ok(
      kt.includes(
        "lib.uniffi_acutest_e2ee_checksum_method_e2eeengine_text_authority_sign()",
      ),
      "it carries the S2 text plane",
    );
    // As above: only the methods S4 and S3 added, and Slice 1's and Slice
    // 3's, can fail it.
    const root = makeTree({ kt });
    const result = check(root);
    assertFails(
      result,
      new RegExp(`lacks 24 of 46 protected-text methods .*: ${S4_ON}$`, "m"),
      3,
    );
    assert.match(result.stderr, EPH_STALE);
    assert.match(result.stderr, RECEIPT_STALE);
  });

  test(`stale .kt: the real S4 bindings at ${S4_COMMIT} (no channel files)`, () => {
    const show = spawnSync(
      "git",
      ["-C", REPO, "show", `${S4_COMMIT}:packages/client/${KT_REL}`],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    assert.equal(show.status, 0, `git show failed: ${show.stderr}`);
    const kt = show.stdout;
    assert.ok(kt.includes("package uniffi.acutest_e2ee"), "a uniffi .kt");
    assert.ok(
      kt.includes(
        "lib.uniffi_acutest_e2ee_checksum_method_e2eeengine_text_history_import()",
      ),
      "it carries the S4 history commands",
    );
    // As above: only the 12 methods S3 added, and Slice 1's and Slice 3's,
    // can fail it.
    const root = makeTree({ kt });
    const result = check(root);
    assertFails(
      result,
      new RegExp(`lacks 22 of 46 protected-text methods .*: ${S3_ON}$`, "m"),
      3,
    );
    assert.match(result.stderr, EPH_STALE);
    assert.match(result.stderr, RECEIPT_STALE);
  });

  test(`stale .kt: the real pre-Slice-1 bindings at ${PRE_EPH_COMMIT} (no timed/delete methods)`, () => {
    const show = spawnSync(
      "git",
      ["-C", REPO, "show", `${PRE_EPH_COMMIT}:packages/client/${KT_REL}`],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    assert.equal(show.status, 0, `git show failed: ${show.stderr}`);
    const kt = show.stdout;
    assert.ok(kt.includes("package uniffi.acutest_e2ee"), "a uniffi .kt");
    assert.ok(
      kt.includes(
        "lib.uniffi_acutest_e2ee_checksum_method_e2eeengine_text_history_import()",
      ),
      "it carries the whole S4 text plane",
    );
    // The S4 text plane is complete, so only S3's 12 channel file methods,
    // Slice 1's six and Slice 3's two can fail it, each its own check.
    const root = makeTree({ kt });
    const result = check(root);
    assertFails(
      result,
      new RegExp(`lacks 22 of 46 protected-text methods .*: ${S3_ON}$`, "m"),
      3,
    );
    assert.match(result.stderr, EPH_STALE);
    assert.match(result.stderr, RECEIPT_STALE);
  });

  test("stale .kt: synthetic bindings without the timed/delete methods", () => {
    assertFails(check(makeTree({ kt: goodKt({ eph: [] }) })), EPH_STALE);
  });

  test("EPH_METHODS is regen-android.sh's six", () => {
    assert.deepEqual(EPH_METHODS, SLICE1_METHODS);
  });

  for (const m of SLICE1_METHODS) {
    test(`stale .kt: Slice 1's ${m} missing`, () => {
      const root = makeTree({
        kt: goodKt({ eph: SLICE1_METHODS.filter((x) => x !== m) }),
      });
      assertFails(
        check(root),
        new RegExp(`lacks 1 of 6 timed/delete methods .*: ${m}$`, "m"),
      );
    });

    test(`missing symbol: a lib without Slice 1's ${m} function`, () => {
      // The .kt does not name the fn symbol, so only the script's own list
      // can require it of the library.
      const fn = `uniffi_acutest_e2ee_fn_method_e2eeengine_${m}`;
      const kt = goodKt({ eph: SLICE1_METHODS })
        .split("\n")
        .filter((line, i, all) => {
          const decl = (l) => l.startsWith(`    fun ${fn}(`);
          return !decl(line) && !(i > 0 && decl(all[i - 1]));
        })
        .join("\n");
      assert.ok(!kt.includes(fn), "the .kt no longer binds the function");
      const root = makeTree({
        kt,
        exports: (abi, s) =>
          abi === "x86_64" ? s.filter((x) => x.name !== fn) : s,
      });
      assertFails(
        check(root),
        new RegExp(`x86_64.*does not export 1 symbol.*: ${fn}$`, "m"),
      );
    });

    test(`missing symbol: a lib without Slice 1's ${m} checksum`, () => {
      const sum = `uniffi_acutest_e2ee_checksum_method_e2eeengine_${m}`;
      const root = makeTree({
        kt: goodKt({ eph: SLICE1_METHODS }),
        exports: (abi, s) =>
          abi === "arm64-v8a" ? s.filter((x) => x.name !== sum) : s,
      });
      assertFails(
        check(root),
        new RegExp(`arm64-v8a.*does not export 1 symbol.*: ${sum}$`, "m"),
      );
    });
  }

  test(`stale .kt: the real pre-Slice-3 bindings at ${PRE_RECEIPT_COMMIT} (no message status methods)`, () => {
    const show = spawnSync(
      "git",
      ["-C", REPO, "show", `${PRE_RECEIPT_COMMIT}:packages/client/${KT_REL}`],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    assert.equal(show.status, 0, `git show failed: ${show.stderr}`);
    const kt = show.stdout;
    assert.ok(kt.includes("package uniffi.acutest_e2ee"), "a uniffi .kt");
    assert.ok(
      kt.includes(
        "lib.uniffi_acutest_e2ee_checksum_method_e2eeengine_text_attachment_open_for_render()",
      ),
      "it carries the whole S3 text plane",
    );
    assert.ok(
      kt.includes(
        "lib.uniffi_acutest_e2ee_checksum_method_e2eeengine_newest_message()",
      ),
      "it carries Slice 1's methods",
    );
    // Slice 1's six are complete, so only Slice 3's two and the recovery
    // methods can fail it, each its own check.
    const root = makeTree({ kt });
    const result = check(root);
    assertFails(result, RECEIPT_STALE, 2);
    assert.match(result.stderr, RECOVERY_STALE);
  });

  test(`stale .kt: the real pre-recovery bindings at ${PRE_RECOVERY_COMMIT} (no recovery methods)`, () => {
    const show = spawnSync(
      "git",
      ["-C", REPO, "show", `${PRE_RECOVERY_COMMIT}:packages/client/${KT_REL}`],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    assert.equal(show.status, 0, `git show failed: ${show.stderr}`);
    const kt = show.stdout;
    assert.ok(kt.includes("package uniffi.acutest_e2ee"), "a uniffi .kt");
    // The rest is there: only the recovery and server methods can fail it.
    assertFails(check(makeTree({ kt })), RECOVERY_STALE);
  });
  test(`stale .kt: the real pre-server bindings at ${PRE_SERVER_COMMIT} (no server methods)`, () => {
    const show = spawnSync(
      "git",
      ["-C", REPO, "show", `${PRE_SERVER_COMMIT}:packages/client/${KT_REL}`],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    assert.equal(show.status, 0, `git show failed: ${show.stderr}`);
    const kt = show.stdout;
    assert.ok(kt.includes("package uniffi.acutest_e2ee"), "a uniffi .kt");
    // Everything else is there, so only the server methods can fail it.
    assertFails(check(makeTree({ kt })), SERVER_STALE);
  });

  test("stale .kt: synthetic bindings without the message status methods", () => {
    assertFails(
      check(makeTree({ kt: goodKt({ receipts: [] }) })),
      RECEIPT_STALE,
    );
  });

  test("RECEIPT_METHODS is the e2ee-android crate's two", () => {
    assert.deepEqual(RECEIPT_METHODS, SLICE3_METHODS);
  });

  for (const m of SLICE3_METHODS) {
    test(`stale .kt: Slice 3's ${m} missing`, () => {
      const root = makeTree({
        kt: goodKt({ receipts: SLICE3_METHODS.filter((x) => x !== m) }),
      });
      assertFails(
        check(root),
        new RegExp(`lacks 1 of 2 message status methods .*: ${m}$`, "m"),
      );
    });

    test(`stale .kt: Slice 3's ${m} declared but never checksummed`, () => {
      // The method and the checksum symbol are still bound (and exported),
      // so only the .kt check can see that the load never verifies it.
      const call = `lib.uniffi_acutest_e2ee_checksum_method_e2eeengine_${m}()`;
      const kt = goodKt({ receipts: SLICE3_METHODS })
        .split("\n")
        .filter((_line, i, all) => {
          // the `if`, its `throw` and its closing brace
          const opens = (j) => j >= 0 && all[j].includes(`if (${call} != `);
          return !opens(i) && !opens(i - 1) && !opens(i - 2);
        })
        .join("\n");
      assert.ok(!kt.includes(call), "the .kt no longer checks the checksum");
      assert.ok(
        kt.includes(`uniffi_acutest_e2ee_checksum_method_e2eeengine_${m}(`),
        "the .kt still binds the checksum function",
      );
      assertFails(
        check(makeTree({ kt })),
        new RegExp(`lacks 1 of 2 message status methods .*: ${m}$`, "m"),
      );
    });

    test(`missing symbol: a lib without Slice 3's ${m} function`, () => {
      // The .kt does not name the fn symbol, so only the script's own list
      // can require it of the library.
      const fn = `uniffi_acutest_e2ee_fn_method_e2eeengine_${m}`;
      const kt = goodKt({ receipts: SLICE3_METHODS })
        .split("\n")
        .filter((line, i, all) => {
          const decl = (l) => l.startsWith(`    fun ${fn}(`);
          return !decl(line) && !(i > 0 && decl(all[i - 1]));
        })
        .join("\n");
      assert.ok(!kt.includes(fn), "the .kt no longer binds the function");
      const root = makeTree({
        kt,
        exports: (abi, s) =>
          abi === "armeabi-v7a" ? s.filter((x) => x.name !== fn) : s,
      });
      assertFails(
        check(root),
        new RegExp(`armeabi-v7a.*does not export 1 symbol.*: ${fn}$`, "m"),
      );
    });

    test(`missing symbol: a lib without Slice 3's ${m} checksum`, () => {
      const sum = `uniffi_acutest_e2ee_checksum_method_e2eeengine_${m}`;
      const root = makeTree({
        kt: goodKt({ receipts: SLICE3_METHODS }),
        exports: (abi, s) =>
          abi === "x86_64" ? s.filter((x) => x.name !== sum) : s,
      });
      assertFails(
        check(root),
        new RegExp(`x86_64.*does not export 1 symbol.*: ${sum}$`, "m"),
      );
    });
  }

  test("stale .kt: one text method missing", () => {
    const root = makeTree({
      kt: goodKt({
        methods: TEXT_METHODS.filter((m) => m !== "text_capability"),
      }),
    });
    assertFails(
      check(root),
      /lacks 1 of 46 protected-text methods .*: text_capability$/m,
    );
  });

  // Each slice's own methods, in TEXT_METHODS order
  const added = [
    ...S4_METHODS,
    ...S3_METHODS,
    ...RECOVERY_METHODS,
    ...SERVER_METHODS,
  ];

  test("TEXT_METHODS is 46 names and ends with S4's, S3's, recovery's and the server's", () => {
    assert.equal(TEXT_METHODS.length, 46);
    assert.equal(new Set(TEXT_METHODS).size, 46);
    assert.equal(S3_METHODS.length, 12);
    assert.equal(RECOVERY_METHODS.length, 5);
    assert.equal(SERVER_METHODS.length, 5);
    assert.deepEqual(TEXT_METHODS.slice(-24), added);
  });

  for (const m of added) {
    const all = [...new Set([...TEXT_METHODS, ...added])];

    test(`stale .kt: ${m} missing`, () => {
      const root = makeTree({
        kt: goodKt({ methods: all.filter((x) => x !== m) }),
      });
      assertFails(
        check(root),
        new RegExp(`lacks 1 of 46 protected-text methods .*: ${m}$`, "m"),
      );
    });

    test(`missing symbol: a lib without the ${m} function`, () => {
      // The .kt does not name the fn symbol, so only the script's own list
      // can require it of the library.
      const fn = `uniffi_acutest_e2ee_fn_method_e2eeengine_${m}`;
      const kt = goodKt({ methods: all })
        .split("\n")
        .filter((line, i, lines) => {
          const decl = (l) => l.startsWith(`    fun ${fn}(`);
          return !decl(line) && !(i > 0 && decl(lines[i - 1]));
        })
        .join("\n");
      assert.ok(!kt.includes(fn), "the .kt no longer binds the function");
      const root = makeTree({
        kt,
        exports: (abi, s) =>
          abi === "arm64-v8a" ? s.filter((x) => x.name !== fn) : s,
      });
      assertFails(
        check(root),
        new RegExp(`arm64-v8a.*does not export 1 symbol.*: ${fn}$`, "m"),
      );
    });

    test(`missing symbol: a lib without the ${m} checksum`, () => {
      const sum = `uniffi_acutest_e2ee_checksum_method_e2eeengine_${m}`;
      const root = makeTree({
        kt: goodKt({ methods: all }),
        exports: (abi, s) =>
          abi === "armeabi-v7a" ? s.filter((x) => x.name !== sum) : s,
      });
      assertFails(
        check(root),
        new RegExp(`armeabi-v7a.*does not export 1 symbol.*: ${sum}$`, "m"),
      );
    });
  }

  test("PROVENANCE inside jniLibs (the old build-android.ps1 location)", () => {
    for (const rel of [
      "android/app/src/main/jniLibs/PROVENANCE.txt",
      "android/app/src/main/jniLibs/arm64-v8a/e2ee-native-PROVENANCE.txt",
    ]) {
      const root = makeTree();
      writeAt(root, rel, "format: regen-android/1\n");
      assertFails(
        check(root),
        new RegExp(`FAIL: ${rel.replaceAll(".", "\\.")} must not exist`),
      );
    }
  });
});

describe("more refusals", () => {
  test("wrong format", () => {
    const root = makeTree();
    writeProvenance(root, { overrides: { format: "build-android/0" } });
    assertFails(
      check(root),
      /PROVENANCE format is "build-android\/0", not regen-android\/1/,
    );
  });

  test("desktop_commit not a 40-hex sha", () => {
    for (const value of ["e8939a5", COMMIT.toUpperCase(), `${COMMIT}0`]) {
      const root = makeTree();
      writeProvenance(root, { overrides: { desktop_commit: value } });
      assertFails(check(root), /PROVENANCE desktop_commit is malformed/);
    }
  });

  test("--expect-desktop-commit mismatch", () => {
    assertFails(
      check(makeTree(), "--expect-desktop-commit", OTHER_COMMIT),
      new RegExp(`desktop_commit is ${COMMIT}, expected ${OTHER_COMMIT}`),
    );
  });

  test("a required key missing or malformed", () => {
    for (const key of [
      "format",
      "dirty",
      "desktop_commit",
      "sha256.kt",
      "kt_checksums",
      ...Object.keys(ABIS).map((abi) => `sha256.shipped.${abi}`),
      ...Object.keys(ABIS).map((abi) => `sha256.unstripped.${abi}`),
    ]) {
      const root = makeTree();
      writeProvenance(root, { overrides: { [key]: null } });
      assertFails(
        check(root),
        new RegExp(`PROVENANCE has no ${key.replaceAll(".", "\\.")}$`, "m"),
      );
    }
    const root = makeTree();
    writeProvenance(root, { overrides: { "sha256.unstripped.x86_64": "abc" } });
    assertFails(check(root), /sha256\.unstripped\.x86_64 is malformed/);
  });

  test("kt_checksums disagrees with the .kt", () => {
    const root = makeTree();
    writeProvenance(root, { overrides: { kt_checksums: "999" } });
    assertFails(
      check(root),
      /PROVENANCE kt_checksums 999 != \d+ checksum symbols/,
    );
  });

  test("a repeated key or a malformed line", () => {
    const repeated = makeTree();
    writeProvenance(repeated, { extra: ["dirty: false"] });
    assertFails(check(repeated), /malformed: key dirty appears more than once/);
    const malformed = makeTree();
    writeProvenance(malformed, { extra: ["not a key value line"] });
    assertFails(check(malformed), /malformed: line \d+ is not "key: value"/);
  });

  test("PROVENANCE, the .kt or a .so missing", () => {
    const noProv = makeTree();
    rmSync(join(noProv, PROVENANCE_REL));
    assertFails(check(noProv), /e2ee-native-PROVENANCE\.txt is missing/);
    const noKt = makeTree();
    rmSync(join(noKt, KT_REL));
    // the .kt and the symbols it would have required
    assertFails(check(noKt), /acutest_e2ee\.kt is missing/, 1);
    const noSo = makeTree();
    rmSync(join(noSo, soRel("armeabi-v7a")));
    assertFails(check(noSo), /armeabi-v7a\/libacutest_e2ee\.so is missing/);
  });

  test("a .so of the wrong ABI, hashes and exports otherwise right", () => {
    const root = makeTree();
    const symbols = [...exportsFor(goodKt()), ...BACKGROUND_SYMBOLS];
    writeAt(root, soRel("x86_64"), buildElf({ ...ABIS["arm64-v8a"], symbols }));
    writeProvenance(root);
    assertFails(
      check(root),
      /x86_64\/libacutest_e2ee\.so is ELF64 machine 183, expected ELF64 machine 62/,
    );
  });

  test("a .so that is not an ELF shared object", () => {
    const notElf = makeTree();
    writeAt(notElf, soRel("arm64-v8a"), "not a library");
    writeProvenance(notElf);
    assertFails(
      check(notElf),
      /arm64-v8a\/libacutest_e2ee\.so: not an ELF file/,
    );
    const exec = makeTree();
    const symbols = [...exportsFor(goodKt()), ...BACKGROUND_SYMBOLS];
    writeAt(
      exec,
      soRel("arm64-v8a"),
      buildElf({ ...ABIS["arm64-v8a"], type: 2, symbols }),
    );
    writeProvenance(exec);
    assertFails(
      check(exec),
      /arm64-v8a\/libacutest_e2ee\.so is not a shared object/,
    );
  });

  test("bad arguments exit 2", () => {
    for (const args of [
      ["--bogus"],
      ["--root"],
      ["--expect-desktop-commit"],
      ["--expect-desktop-commit", "e8939a5"],
      ["--expect-desktop-commit", COMMIT.toUpperCase()],
    ]) {
      const result = run(args);
      assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
      assert.match(result.stderr, /usage: /);
    }
  });
});
