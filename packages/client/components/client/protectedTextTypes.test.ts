// Unit spec for the Protected channels shared types (W4 lane A1, S2 and S4
// lane L0T). Run with Node's built-in runner:
//   node --test --conditions=browser components/client/protectedTextTypes.test.ts
// Focus: the runtime tables every later lane trusts. `TEXT_COMMANDS` is the
// bridge's text-command allow-list, so it must be exactly the 23 native
// commands, and each command's `TextCommandArgs` keys must be exactly the
// native Tauri parameters (all of them, always sent); S3's two appended
// parameters and its 12 file commands (`TEXT_ATTACHMENT_COMMANDS`, a separate
// list) are pinned the same way. `NATIVE_ERROR_TAGS` /
// `TEXT_NATIVE_ERROR_TAGS` drive the total error mapping (plan D17), so a
// native variant missing here would reach the UI untyped. The S4 wire types
// are pinned key by key (names, and which keys may be absent) against the
// native structs. All are pinned ALWAYS against the in-repo fixtures in
// `__fixtures__/protected/`. The native keys are generated from desktop
// b688f121 by /home/mcp/pc-logs/s4/w4/ctl/L0T/gen_native_fixtures.py; the
// design keys come from the S1 notes. Two extra tests re-parse the sources
// when present (the S1 notes in `/home/mcp/w4-notes/`, override
// `W4_NOTES_DIR`; the pinned desktop commit through `git show` in the repo
// the fixture names, override `S2_NATIVE_REPO`) and skip, loudly, when they
// are absent.
//
// Phase 4 chunked transfers: `TRANSFER_NATIVE_ERROR_TAGS` and the two reason
// tables are pinned against the fixture's `transfer` block, and that block
// against `error.rs` at its own desktop commit (`git show` in the repo it
// names, override `TRANSFER_NATIVE_REPO`). That check never skips: an
// unreadable source fails it. `parseTransferError` is run on every tag and
// reason and on the shapes it must refuse.
//
// Phase 4 send side: `SEND_NATIVE_ERROR_TAGS`, the appended `sessions` /
// `refused` reasons and the `recipients_lack_large_files` fields are pinned
// against the fixture's `send` block, and that block against `error.rs` at
// desktop 115edeb (override `SEND_NATIVE_REPO`), never skipped the same way.
// `parseSendError` is run on its tag and on the shapes it must refuse.
//
// S2 D40 / OR-6 / design 7.5: `textApi`, `onEvent` and
// `joinIntentSignedFields` (e2ee.ts) are lifted out of the source with their
// types stripped and RUN against stubs (e2ee.ts cannot load under Node), to
// pin the audit-log reason header, the malformed join-intent drop and the
// `ProtectedChannelChanged` hand-off. `PROTECTED_TEXT_API_TS=<path>` lifts
// them from another copy of e2ee.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { test } from "node:test";

import type { Message } from "stoat.js";
import type { EncryptedPayload as SdkEncryptedPayload } from "stoat.js/lib/lib/protected";

import { PROTECTED_SERVER_HEADERS } from "../../../stoat.js/src/lib/protectedServer.ts";
import type { BackupBundle, RestoreReport } from "./e2ee.ts";
import {
  type ChannelPrepared,
  type EncryptedPayload,
  type FileMeta,
  type HistoryBuildRefusal,
  type HistoryEpochRef,
  type HistoryFloor,
  type HistoryImportStep,
  type HistoryImported,
  type HistoryLinkBuilt,
  type HistoryLinkInvalidReason,
  type HistoryLinkWire,
  type HistoryProbe,
  type HistoryRefusal,
  type HistorySetting,
  type HistoryStop,
  type PreHistorySetting,
  type SeatListRejection,
  type SendError,
  type TextApiHeaders,
  type TextApiResponse,
  type TextAttachmentCommand,
  type TextAttachmentCommandArgs,
  type _TextRecoveryArgsAlwaysSent,
  type _TextRecoveryArgsComplete,
  type _TextRecoveryDisjoint,
  type _TextRecoveryResultComplete,
  type TextChannelState,
  type TextCommand,
  type TextCommandArgs,
  type TextCommitInfo,
  type TextDecrypted,
  type TextProcessOutcome,
  type TransferFailReason,
  type TransferPauseReason,
  type _TextAttachmentArgsAlwaysSent,
  type _TextAttachmentArgsComplete,
  type _TextAttachmentDisjoint,
  type _TextAttachmentResultComplete,
  type _TextCommandArgsAlwaysSent,
  type _TextCommandArgsComplete,
  NATIVE_ERROR_TAGS,
  SEND_NATIVE_ERROR_TAGS,
  TEXT_ATTACHMENT_COMMANDS,
  TEXT_COMMANDS,
  TEXT_RECOVERY_COMMANDS,
  TEXT_LEFT_REASONS,
  TEXT_NATIVE_ERROR_TAGS,
  TRANSFER_FAIL_REASONS,
  TRANSFER_NATIVE_ERROR_TAGS,
  TRANSFER_PAUSE_REASONS,
  UPLOAD_ONLY_FAIL_REASONS,
  UPLOAD_ONLY_PAUSE_REASONS,
  parseSendError,
  parseTransferError,
} from "./protectedTextTypes.ts";

// ---------------------------------------------------------------------------
// Compile-time: A1's `EncryptedPayload` and the SDK's (stoat.js
// `src/lib/protected.ts`, and `Message.encrypted`) are mutually assignable.
// ---------------------------------------------------------------------------

type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export const _sdkPayloadMatches: Mutual<EncryptedPayload, SdkEncryptedPayload> =
  true;
export const _messageEncryptedMatches: Mutual<
  EncryptedPayload,
  NonNullable<Message["encrypted"]>
> = true;

// Compile-time: every command has args, and no arg is an optional key.
export const _argsComplete: _TextCommandArgsComplete = true;
export const _argsAlwaysSent: _TextCommandArgsAlwaysSent = true;
// S3: the same for the file commands, none of which is a text command.
export const _fileArgsComplete: _TextAttachmentArgsComplete = true;
export const _fileResultComplete: _TextAttachmentResultComplete = true;
export const _fileArgsAlwaysSent: _TextAttachmentArgsAlwaysSent = true;
export const _fileDisjoint: _TextAttachmentDisjoint = true;
// And for the owner recovery commands, in none of the other lists.
export const _recoveryArgsComplete: _TextRecoveryArgsComplete = true;
export const _recoveryResultComplete: _TextRecoveryResultComplete = true;
export const _recoveryArgsAlwaysSent: _TextRecoveryArgsAlwaysSent = true;
export const _recoveryDisjoint: _TextRecoveryDisjoint = true;

// ---------------------------------------------------------------------------
// Fixtures (always present) and the optional pinned sources
// ---------------------------------------------------------------------------

const fixture = <T>(name: string): T =>
  JSON.parse(
    readFileSync(
      new URL(`./__fixtures__/protected/${name}`, import.meta.url),
      "utf8",
    ),
  ) as T;

interface Source {
  file: string;
  sha256?: string;
  repo?: string;
  commit?: string;
}

const COMMANDS = fixture<{
  sources: Source[];
  design_8_3_table: string[];
  w3_additions: string[];
  s2_additions: string[];
  s4_additions: string[];
  named_in_native_sources: string[];
  tauri_commands: string[];
  tauri_args: Record<string, string[]>;
  s3_args: Record<string, string[]>;
  s3_attachment_args: Record<string, string[]>;
  s3_file_meta: string[];
  s4_enums: Record<string, string[]>;
  s4_structs: Record<string, string[]>;
  s4_omitted: Record<string, string[]>;
  s4_input_default: Record<string, string[]>;
  recovery_commands: string[];
  recovery_state_fields: string[];
  server_fields: Record<string, string[]>;
}>("native-text-commands.json");

const ERRORS = fixture<{
  sources: Source[];
  error_enum: string[];
  w3_section: string[];
  s2_appended: string[];
  s4_appended: string[];
  s3_appended: string[];
  recovery_appended: string[];
  server_appended: string[];
  s3_source: Required<Source>;
  design_8_4_rows: string[];
  design_8_4_existing: string[];
  text_left_reason: string[];
  text_left_reason_appended: string[];
  seat_list_rejection: string[];
  history_link_invalid_reason: string[];
  transfer: {
    source_file: string;
    source_repo: string;
    source_commit: string;
    source_sha256: string;
    tags: string[];
    pause_reasons: string[];
    fail_reasons: string[];
  };
  send: {
    source_file: string;
    source_repo: string;
    source_commit: string;
    source_sha256: string;
    tags: string[];
    recipients_lack_large_files_fields: [string, string][];
    pause_reasons_appended: string[];
    fail_reasons_appended: string[];
  };
}>("native-error-tags.json");

const ERROR_RS_PATH = "acutest-desktop/src-tauri/e2ee-core/src/error.rs";
const TEXT_RS_PATH = "acutest-desktop/src-tauri/src/e2ee_text.rs";
const TYPES_RS_PATH =
  "acutest-desktop/src-tauri/e2ee-core/src/mls/text/types.rs";
const WIRE_RS_PATH = "acutest-desktop/src-tauri/e2ee-core/src/wire.rs";
const BACKUP_RS_PATH = "acutest-desktop/src-tauri/e2ee-core/src/backup.rs";
/** The three sources of the S4 shapes, all in the commands fixture. */
const SHAPE_RS_PATHS = [TYPES_RS_PATH, WIRE_RS_PATH, BACKUP_RS_PATH];

/** The fixture's record of a pinned desktop source. */
function pinned(sources: Source[], file: string): Required<Source> {
  const s = sources.find((x) => x.file === file);
  assert.ok(s?.commit && s.sha256 && s.repo, `pinned source ${file}`);
  return s as Required<Source>;
}

const NOTES = process.env.W4_NOTES_DIR ?? "/home/mcp/w4-notes";
// S1 sources: the Error enum at native ed207f1 (adds `protector_locked`,
// S1 F5), the S1 types and the design copy.
const ERROR_RS = join(NOTES, "w4_native_error.ed207f1.rs");
const TYPES_RS = join(NOTES, "w4_native_types.rs");
const DESIGN = join(NOTES, "w4_design.md");
const NOTES_PRESENT = [ERROR_RS, TYPES_RS, DESIGN].every((p) => existsSync(p));
const SKIP_NOTES = NOTES_PRESENT
  ? false
  : `pinned S1 notes not found in ${NOTES}`;

// Native sources: the pinned desktop commit, read with `git show` (never a
// working tree), so a moving desktop branch cannot change what is checked.
const NATIVE_REPO =
  process.env.S2_NATIVE_REPO ?? pinned(ERRORS.sources, ERROR_RS_PATH).repo;
const NATIVE_COMMIT = pinned(ERRORS.sources, ERROR_RS_PATH).commit;
function gitShow(path: string): Buffer | null {
  try {
    return execFileSync(
      "git",
      ["-C", NATIVE_REPO, "show", `${NATIVE_COMMIT}:${path}`],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    return null;
  }
}
const NATIVE_ERROR_SRC = gitShow(ERROR_RS_PATH);
const NATIVE_TEXT_SRC = gitShow(TEXT_RS_PATH);
const NATIVE_SHAPE_SRC = SHAPE_RS_PATHS.map(gitShow);
const SKIP_NATIVE =
  NATIVE_ERROR_SRC && NATIVE_TEXT_SRC && NATIVE_SHAPE_SRC.every((b) => b)
    ? false
    : `desktop ${NATIVE_COMMIT} not readable in ${NATIVE_REPO}`;

const read = (p: string) => readFileSync(p, "utf8");
const sorted = (xs: Iterable<string>) => [...xs].sort();
const has = (xs: readonly string[], x: string) => xs.includes(x);
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** serde `rename_all = "snake_case"` for a PascalCase variant name. */
const snake = (name: string) =>
  name.replace(/[A-Z]/g, (c, i: number) => (i ? "_" : "") + c.toLowerCase());

/** Tauri's argument mapping: snake_case parameter -> camelCase key. */
const camel = (name: string) =>
  name.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());

/** The body of `pub enum <name> {` up to its closing `}` at column 0. */
function enumBody(src: string, name: string): string {
  const start = src.indexOf(`pub enum ${name} {`);
  assert.ok(start >= 0, `enum ${name} not found`);
  const end = src.indexOf("\n}", start);
  assert.ok(end > start, `enum ${name} not closed`);
  return src.slice(start, end);
}

/** Variant names of an enum body: the 4-space-indented PascalCase lines. */
const variants = (body: string) =>
  [...body.matchAll(/^ {4}([A-Z][A-Za-z0-9]*)\b/gm)].map((m) => m[1]);

/** Text between two markers (both must exist). */
function between(src: string, from: string, to: string): string {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `marker not found: ${from}`);
  const b = src.indexOf(to, a + from.length);
  assert.ok(b > a, `marker not found: ${to}`);
  return src.slice(a, b);
}

// ---------------------------------------------------------------------------
// Always: tables against the fixtures
// ---------------------------------------------------------------------------

test("TEXT_COMMANDS: 23 unique names, all text-plane", () => {
  assert.equal(TEXT_COMMANDS.length, 23);
  assert.equal(new Set(TEXT_COMMANDS).size, 23);
  for (const c of TEXT_COMMANDS) {
    assert.match(c, /^(e2ee_text_[a-z_]+[a-z]|e2ee_mls_group_kind)$/, c);
  }
  // never a call-plane or DM command
  for (const c of TEXT_COMMANDS) assert.doesNotMatch(c, /call|e2ee_pin_/, c);
});

test("TEXT_COMMANDS equals the pinned native command list", () => {
  assert.equal(COMMANDS.design_8_3_table.length, 18, "design 8.3 rows");
  assert.deepEqual(COMMANDS.s2_additions, ["e2ee_text_authority_sign"]);
  assert.deepEqual(COMMANDS.s4_additions, [
    "e2ee_text_history_link_build",
    "e2ee_text_history_import",
  ]);
  assert.deepEqual(
    sorted(TEXT_COMMANDS),
    sorted(
      new Set([
        ...COMMANDS.design_8_3_table,
        ...COMMANDS.w3_additions,
        ...COMMANDS.s2_additions,
        ...COMMANDS.s4_additions,
      ]),
    ),
  );
  // R-W4-1: the S4 commands are APPENDED after `e2ee_mls_group_kind` (the
  // Android binding order), so every earlier position is unchanged.
  assert.deepEqual(TEXT_COMMANDS.slice(-3), [
    "e2ee_mls_group_kind",
    ...COMMANDS.s4_additions,
  ]);
  // Every Tauri command in the pinned e2ee_text.rs, and nothing else.
  assert.deepEqual(sorted(TEXT_COMMANDS), sorted(COMMANDS.tauri_commands));
  assert.ok(COMMANDS.named_in_native_sources.length >= 10);
  for (const c of COMMANDS.named_in_native_sources) {
    assert.ok(has(TEXT_COMMANDS, c), c);
  }
});

/**
 * The keys of every `TextCommandArgs[C]`, written out. tsc refuses a
 * missing or an extra key here, so the runtime check below compares the real
 * type's keys with the native parameter names.
 */
const ARG_KEYS: {
  [C in TextCommand]: { [K in keyof TextCommandArgs[C]]-?: true };
} = {
  e2ee_text_group_create: {
    channelId: true,
    userId: true,
    supersedes: true,
    recovery: true,
    supersedesGeneration: true,
  },
  e2ee_text_join: {
    groupId: true,
    channelId: true,
    generation: true,
    userId: true,
  },
  e2ee_text_admit: { request: true, claimed: true },
  e2ee_text_process: { envelope: true, userId: true, catchUpTip: true },
  e2ee_text_commit_won: {
    groupId: true,
    wonEpoch: true,
    storedCommitB64: true,
    rejoinIntents: true,
    removedReasons: true,
  },
  e2ee_text_commit_lost: { groupId: true },
  e2ee_text_pending_commit: { groupId: true },
  e2ee_text_encrypt: {
    channelId: true,
    userId: true,
    text: true,
    replies: true,
    attachments: true,
  },
  e2ee_text_decrypt: {
    channelId: true,
    messageId: true,
    authorUserId: true,
    nonce: true,
    encrypted: true,
    live: true,
    blobIds: true,
  },
  e2ee_text_seat_list_sign: {
    channelId: true,
    userId: true,
    seats: true,
    deviceCap: true,
    serverList: true,
    format: true,
    authority: true,
    recovery: true,
    history: true,
    historyBoundary: true,
    preHistory: true,
    wipeCount: true,
    channelName: true,
    displayNames: true,
  },
  e2ee_text_seat_list_verify: {
    channelId: true,
    list: true,
    handovers: true,
    serverOwnerId: true,
    asOfEpoch: true,
    asOfGroupId: true,
    asOfGeneration: true,
  },
  e2ee_text_owner_pin_state: { channelId: true },
  e2ee_text_owner_confirm_change: {
    channelId: true,
    channelName: true,
    displayNames: true,
  },
  e2ee_text_owner_handover_sign: {
    channelId: true,
    userId: true,
    toUserId: true,
    toDeviceId: true,
    channelName: true,
    displayNames: true,
  },
  e2ee_text_authority_sign: {
    channelId: true,
    userId: true,
    ownerDevices: true,
    channelName: true,
    displayNames: true,
  },
  e2ee_text_remove: {
    groupId: true,
    targets: true,
    rejoinIntent: true,
    pendingRemovalUsers: true,
    pendingDeviceTargets: true,
  },
  e2ee_text_update: { groupId: true },
  e2ee_text_state: { channelId: true },
  e2ee_text_mark_left: { groupId: true, reason: true },
  e2ee_text_pin_own_devices: { userId: true, devices: true },
  e2ee_mls_group_kind: { groupId: true },
  e2ee_text_history_link_build: {
    groupId: true,
    epoch: true,
    candidates: true,
  },
  e2ee_text_history_import: { groupId: true, session: true, steps: true },
};

test("TextCommandArgs keys equal the native Tauri parameters", () => {
  assert.deepEqual(sorted(Object.keys(ARG_KEYS)), sorted(TEXT_COMMANDS));
  assert.deepEqual(
    sorted(Object.keys(COMMANDS.tauri_args)),
    sorted(TEXT_COMMANDS),
  );
  for (const c of TEXT_COMMANDS) {
    assert.deepEqual(
      sorted(Object.keys(ARG_KEYS[c])),
      sorted([...COMMANDS.tauri_args[c], ...(COMMANDS.s3_args[c] ?? [])]),
      c,
    );
  }
  // S3 appends exactly these two, on commands the pin already has.
  assert.deepEqual(COMMANDS.s3_args, {
    e2ee_text_encrypt: ["attachments"],
    e2ee_text_decrypt: ["blobIds"],
  });
  for (const [c, added] of Object.entries(COMMANDS.s3_args)) {
    for (const a of added) assert.ok(!has(COMMANDS.tauri_args[c], a), a);
  }
  // The S2 parameters, by name (all always sent).
  assert.ok(has(COMMANDS.tauri_args.e2ee_text_commit_won, "removedReasons"));
  assert.ok(has(COMMANDS.tauri_args.e2ee_text_remove, "pendingDeviceTargets"));
  assert.ok(has(COMMANDS.tauri_args.e2ee_text_process, "catchUpTip"));
  assert.ok(
    has(COMMANDS.tauri_args.e2ee_text_seat_list_verify, "asOfGeneration"),
  );
  // The S4 parameters, by name and in native order (R-W4-2: always sent).
  const sign = COMMANDS.tauri_args.e2ee_text_seat_list_sign;
  assert.deepEqual(sign.slice(sign.indexOf("recovery")), [
    "recovery",
    "history",
    "historyBoundary",
    "preHistory",
    "wipeCount",
    "channelName",
    "displayNames",
  ]);
  assert.deepEqual(COMMANDS.tauri_args.e2ee_text_history_link_build, [
    "groupId",
    "epoch",
    "candidates",
  ]);
  assert.deepEqual(COMMANDS.tauri_args.e2ee_text_history_import, [
    "groupId",
    "session",
    "steps",
  ]);
});

/** Every key of every file command, written out (tsc refuses a difference). */
const FILE_ARG_KEYS: {
  [C in TextAttachmentCommand]: {
    [K in keyof TextAttachmentCommandArgs[C]]-?: true;
  };
} = {
  e2ee_text_attachment_prepare: {
    channelId: true,
    name: true,
    mime: true,
    body: true,
  },
  e2ee_text_attachment_ciphertext: { channelId: true, localId: true },
  e2ee_text_attachment_attach: {
    channelId: true,
    localId: true,
    blobId: true,
  },
  e2ee_text_attachment_release: { channelId: true, cid: true },
  e2ee_text_attachment_budget: {
    channelId: true,
    localIds: true,
    text: true,
    replies: true,
  },
  e2ee_text_attachment_fetch_target: {
    channelId: true,
    messageId: true,
    idx: true,
  },
  e2ee_text_attachment_expected_len: {
    channelId: true,
    messageId: true,
    idx: true,
  },
  e2ee_text_attachment_store: {
    channelId: true,
    messageId: true,
    idx: true,
    body: true,
  },
  e2ee_text_attachment_unavailable: {
    channelId: true,
    messageId: true,
    idx: true,
  },
  e2ee_text_attachment_meta: { channelId: true, messageId: true },
  e2ee_text_attachment_export: { channelId: true, messageId: true, idx: true },
  e2ee_text_attachment_capability: {},
};

test("S3: TEXT_ATTACHMENT_COMMANDS is exactly the 12 file commands, none of them a text command", () => {
  assert.equal(TEXT_ATTACHMENT_COMMANDS.length, 12);
  assert.deepEqual(
    [...TEXT_ATTACHMENT_COMMANDS],
    Object.keys(COMMANDS.s3_attachment_args),
  );
  assert.equal(new Set(TEXT_ATTACHMENT_COMMANDS).size, 12);
  for (const c of TEXT_ATTACHMENT_COMMANDS) {
    assert.match(c, /^e2ee_text_attachment_[a-z_]+[a-z]$/, c);
    assert.equal(has(TEXT_COMMANDS, c), false, c);
    assert.equal(has(COMMANDS.tauri_commands, c), false, c);
  }
  // never a command: decrypted bytes and names stay in the shell
  for (const c of ["render", "export_name", "save_to_path"]) {
    assert.equal(
      has(TEXT_ATTACHMENT_COMMANDS, `e2ee_text_attachment_${c}`),
      false,
    );
  }
});

test("S3: the file command keys equal the native parameters; no key, ref or digest crosses", () => {
  for (const c of TEXT_ATTACHMENT_COMMANDS) {
    assert.deepEqual(
      sorted(Object.keys(FILE_ARG_KEYS[c])),
      sorted(COMMANDS.s3_attachment_args[c]),
      c,
    );
    for (const k of Object.keys(FILE_ARG_KEYS[c])) {
      assert.doesNotMatch(k, /key|digest|sha|ref$/i, `${c}.${k}`);
    }
  }
  // `_prepare` is camelCase, FileMeta snake_case.
  const prepared: Members<keyof ChannelPrepared & string> = {
    localId: true,
    size: true,
    ciphertextSize: true,
  };
  assert.equal(Object.keys(prepared).length, 3);
  const meta: Members<keyof FileMeta & string> = {
    idx: true,
    name: true,
    mime: true,
    size: true,
    state: true,
    fail_reason: true,
  };
  assert.deepEqual(sorted(Object.keys(meta)), sorted(COMMANDS.s3_file_meta));
});

test("NATIVE_ERROR_TAGS equals the native Error enum, in order", () => {
  assert.ok(ERRORS.error_enum.length >= 60);
  assert.equal(new Set(ERRORS.error_enum).size, ERRORS.error_enum.length);
  // The pinned enum, then what S3, owner recovery and then the Protected
  // servers appended to it (the transfer and send tags are tables of their
  // own).
  assert.deepEqual(
    [...NATIVE_ERROR_TAGS],
    [
      ...ERRORS.error_enum,
      ...ERRORS.s3_appended,
      ...ERRORS.recovery_appended,
      ...ERRORS.server_appended,
    ],
  );
});

// Control: name either tag in TEXT_NATIVE_ERROR_TAGS and this fails.
test("Protected servers: two appended tags, neither a text-plane tag", () => {
  assert.deepEqual(ERRORS.server_appended, [
    "server_owner_mismatch",
    "server_binding_conflict",
  ]);
  // No list outside a Protected server raises them, so every mapping keeps
  // its closed default for them.
  for (const t of ERRORS.server_appended) {
    assert.ok(has(NATIVE_ERROR_TAGS, t), t);
    assert.equal(has(TEXT_NATIVE_ERROR_TAGS, t), false, t);
  }
});

test("owner recovery: nine appended tags, each a text-plane tag; five commands in the shells' order", () => {
  assert.deepEqual(ERRORS.recovery_appended, [
    "signer_gone",
    "recovery_pending",
    "recovery_not_needed",
    "recovery_blocked_by_device",
    "recovery_refused_rollback",
    "recovery_refused_changed",
    "recovery_list_invalid",
    "recovery_superseded",
    "recovery_refused_bounds",
  ]);
  for (const t of ERRORS.recovery_appended) {
    assert.ok(has(TEXT_NATIVE_ERROR_TAGS, t), t);
    assert.ok(!has(ERRORS.error_enum, t), t);
  }
  assert.deepEqual([...TEXT_RECOVERY_COMMANDS], COMMANDS.recovery_commands);
  for (const c of TEXT_RECOVERY_COMMANDS) {
    assert.ok(!has(TEXT_COMMANDS, c), `${c} is not a text command`);
  }
});

test("S3: the four appended file tags are native tags but not text-plane tags", () => {
  assert.deepEqual(ERRORS.s3_appended, [
    "attachment_budget_exceeded",
    "attachment_scope_mismatch",
    "attachment_busy",
    "attachment_refetch_limit",
  ]);
  // They concern one file or one send, never the channel's state.
  for (const t of ERRORS.s3_appended) {
    assert.ok(has(NATIVE_ERROR_TAGS, t), t);
    assert.equal(has(TEXT_NATIVE_ERROR_TAGS, t), false, t);
  }
});

const S3_ERROR_SRC = (() => {
  const { repo, commit, file } = ERRORS.s3_source;
  try {
    return execFileSync("git", ["-C", repo, "show", `${commit}:${file}`], {
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
})();
test(
  "S3: the appended tags match the pinned S3 desktop commit",
  {
    skip: S3_ERROR_SRC
      ? false
      : `desktop ${ERRORS.s3_source.commit} not readable`,
  },
  () => {
    const src = S3_ERROR_SRC as Buffer;
    assert.equal(sha256(src), ERRORS.s3_source.sha256);
    const body = enumBody(src.toString("utf8"), "Error");
    assert.deepEqual(variants(body).map(snake), [
      ...ERRORS.error_enum,
      ...ERRORS.s3_appended,
    ]);
  },
);

// ---------------------------------------------------------------------------
// Phase 4 chunked transfers
// ---------------------------------------------------------------------------

const TRANSFER = ERRORS.transfer;

test("transfer: the tags are a table of their own, in no other error table", () => {
  assert.deepEqual(TRANSFER.tags, [
    "transfer_paused",
    "transfer_failed",
    "transfer_busy",
  ]);
  assert.deepEqual([...TRANSFER_NATIVE_ERROR_TAGS], TRANSFER.tags);
  for (const t of TRANSFER_NATIVE_ERROR_TAGS) {
    assert.equal(has(TEXT_NATIVE_ERROR_TAGS, t), false, t);
    assert.equal(has(NATIVE_ERROR_TAGS, t), false, t);
  }
});

/** Every reason, written out (tsc refuses a missing or an extra one). */
const PAUSE_REASONS: Record<TransferPauseReason, true> = {
  budget: true,
  rate: true,
  network: true,
  frozen: true,
  feature_off: true,
  disk: true,
  cancelled: true,
  confirm: true,
  sessions: true,
};
const FAIL_REASONS: Record<TransferFailReason, true> = {
  auth: true,
  bad_base: true,
  gone: true,
  digest: true,
  too_large: true,
  store_io: true,
  protocol: true,
  refused: true,
};

const SEND = ERRORS.send;
/** Native's reason enums now: the transfer block's, then the send side's. */
const ALL_PAUSE_REASONS = [
  ...TRANSFER.pause_reasons,
  ...SEND.pause_reasons_appended,
];
const ALL_FAIL_REASONS = [
  ...TRANSFER.fail_reasons,
  ...SEND.fail_reasons_appended,
];

// The tables follow native's enums, which the send side (desktop 115edeb)
// appended to; the transfer block stays pinned to 1f90d4f, so the tables
// equal its lists followed by the send block's appended words.
test("transfer: the reason tables equal the fixture, in native order", () => {
  assert.deepEqual([...TRANSFER_PAUSE_REASONS], ALL_PAUSE_REASONS);
  assert.deepEqual([...TRANSFER_FAIL_REASONS], ALL_FAIL_REASONS);
  assert.deepEqual(
    sorted(Object.keys(PAUSE_REASONS)),
    sorted(ALL_PAUSE_REASONS),
  );
  assert.deepEqual(sorted(Object.keys(FAIL_REASONS)), sorted(ALL_FAIL_REASONS));
  // The pause word is `confirm`, never the argument's name `confirmed`.
  assert.equal(TRANSFER.pause_reasons.at(-1), "confirm");
  assert.equal(
    TRANSFER.source_commit,
    "1f90d4f123d1e2596a502cf33b80a876218ab5e1",
    "desktop 1f90d4f (P4 renderer R1)",
  );
  assert.match(TRANSFER.source_sha256, /^[0-9a-f]{64}$/);
  assert.equal(TRANSFER.source_file, ERROR_RS_PATH);
});

const TRANSFER_REPO = process.env.TRANSFER_NATIVE_REPO ?? TRANSFER.source_repo;
const TRANSFER_ERROR_SRC = (() => {
  try {
    return execFileSync(
      "git",
      [
        "-C",
        TRANSFER_REPO,
        "show",
        `${TRANSFER.source_commit}:${TRANSFER.source_file}`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    return null;
  }
})();

/** The text of one braced variant of `Error`, up to its `},` line. */
function variantBody(body: string, name: string): string {
  return between(body, `\n    ${name} {`, "\n    },");
}

// No `skip`: a missing source is a failure here, never a pass.
test("transfer: the fixture block matches error.rs at its pinned commit", () => {
  assert.ok(
    TRANSFER_ERROR_SRC,
    `desktop ${TRANSFER.source_commit} not readable in ${TRANSFER_REPO} ` +
      "(set TRANSFER_NATIVE_REPO to a clone that has it)",
  );
  const src = TRANSFER_ERROR_SRC;
  assert.equal(sha256(src), TRANSFER.source_sha256);
  const text = src.toString("utf8").replace(/\r\n/g, "\n");

  // The serde shape: a `type` tag and snake_case words everywhere.
  assert.match(
    text,
    /#\[serde\(tag = "type", rename_all = "snake_case"\)\]\npub enum Error \{/,
  );
  for (const name of ["TransferPause", "TransferFail"]) {
    assert.match(
      text,
      new RegExp(
        `#\\[serde\\(rename_all = "snake_case"\\)\\]\\npub enum ${name} \\{`,
      ),
      name,
    );
  }

  // The three close the enum, after everything S3 appended.
  const body = enumBody(text, "Error");
  const all = variants(body).map(snake);
  assert.deepEqual(all.slice(-3), TRANSFER.tags);
  assert.deepEqual(
    all.slice(-3 - ERRORS.s3_appended.length, -3),
    ERRORS.s3_appended,
  );

  // Their fields, as they cross IPC.
  const paused = variantBody(body, "TransferPaused");
  assert.deepEqual(
    [...paused.matchAll(/^ {8}([a-z_]+): ([A-Za-z0-9]+),$/gm)].map((m) => [
      m[1],
      m[2],
    ]),
    [
      ["reason", "TransferPause"],
      ["retry_after_secs", "u64"],
    ],
  );
  assert.match(body, /^ {4}TransferFailed \{ reason: TransferFail \},$/m);
  assert.match(body, /^ {4}TransferBusy,$/m);

  // The reason enums, in order.
  const pause = variants(enumBody(text, "TransferPause")).map(snake);
  assert.deepEqual(pause, TRANSFER.pause_reasons);
  const fail = variants(enumBody(text, "TransferFail")).map(snake);
  assert.deepEqual(fail, TRANSFER.fail_reasons);
});

test("parseTransferError: every tag, every reason, both ends of the wait", () => {
  // u64::MAX as JSON.parse reads it off the wire
  const u64Max = JSON.parse("18446744073709551615") as number;
  for (const reason of TRANSFER.pause_reasons) {
    for (const secs of [0, 3600, u64Max]) {
      assert.deepEqual(
        parseTransferError({
          type: "transfer_paused",
          reason,
          retry_after_secs: secs,
        }),
        { tag: "transfer_paused", reason, retryAfterSecs: secs },
        `${reason}/${secs}`,
      );
    }
  }
  for (const reason of TRANSFER.fail_reasons) {
    assert.deepEqual(parseTransferError({ type: "transfer_failed", reason }), {
      tag: "transfer_failed",
      reason,
    });
  }
  assert.deepEqual(parseTransferError({ type: "transfer_busy" }), {
    tag: "transfer_busy",
  });
  // Every wire tag parses; nothing else of the wire is read.
  for (const type of TRANSFER_NATIVE_ERROR_TAGS) {
    const raw =
      type === "transfer_paused"
        ? { type, reason: "network", retry_after_secs: 0 }
        : type === "transfer_failed"
          ? { type, reason: "gone" }
          : { type };
    assert.equal(parseTransferError(raw)?.tag, type, type);
  }
});

test("parseTransferError: an unknown tag, reason or wait is null, never a guess", () => {
  const paused = (reason: unknown, secs: unknown) => ({
    type: "transfer_paused",
    reason,
    retry_after_secs: secs,
  });
  const failed = (reason: unknown) => ({ type: "transfer_failed", reason });
  // Native's own closed-set refusals, plus the other set's words.
  for (const bad of [
    "FeatureOff",
    "featureOff",
    "auth",
    "wrong_thread",
    "confirmed",
    "",
    "toString",
    "__proto__",
    null,
    undefined,
    0,
  ]) {
    assert.equal(
      parseTransferError(paused(bad, 0)),
      null,
      `pause ${String(bad)}`,
    );
  }
  for (const bad of [
    "BadBase",
    "badBase",
    "budget",
    "wrong_thread",
    "",
    "toString",
    null,
    undefined,
    1,
  ]) {
    assert.equal(parseTransferError(failed(bad)), null, `fail ${String(bad)}`);
  }
  for (const secs of [-1, 1.5, "3600", null, undefined, NaN, Infinity]) {
    assert.equal(
      parseTransferError(paused("budget", secs)),
      null,
      `wait ${String(secs)}`,
    );
  }
  assert.equal(
    parseTransferError({ type: "transfer_paused", reason: "budget" }),
    null,
    "no wait",
  );
  for (const raw of [
    null,
    undefined,
    "transfer_busy",
    '{"type":"transfer_busy"}',
    ["transfer_busy"],
    42,
    {},
    { type: "Transfer_busy" },
    { type: "transferBusy" },
    { type: "attachment_busy" },
    { type: "busy" },
    { type: "transfer_cancelled" },
    { reason: "budget", retry_after_secs: 0 },
  ]) {
    assert.equal(parseTransferError(raw), null, JSON.stringify(raw));
  }
});

// ---------------------------------------------------------------------------
// Phase 4 send side (desktop 115edeb)
// ---------------------------------------------------------------------------

test("send: the tag is a table of its own; the upload-only words are the appended ones", () => {
  assert.deepEqual(SEND.tags, ["recipients_lack_large_files"]);
  assert.deepEqual([...SEND_NATIVE_ERROR_TAGS], SEND.tags);
  for (const t of SEND_NATIVE_ERROR_TAGS) {
    assert.equal(has(NATIVE_ERROR_TAGS, t), false, t);
    assert.equal(has(TEXT_NATIVE_ERROR_TAGS, t), false, t);
    assert.equal(has(TRANSFER_NATIVE_ERROR_TAGS, t), false, t);
  }
  // Its own refusal, never the timed-message capability error.
  assert.equal(has(SEND.tags, "peer_lacks_capability"), false);
  assert.deepEqual(SEND.pause_reasons_appended, ["sessions"]);
  assert.deepEqual(SEND.fail_reasons_appended, ["refused"]);
  assert.deepEqual([...UPLOAD_ONLY_PAUSE_REASONS], SEND.pause_reasons_appended);
  assert.deepEqual([...UPLOAD_ONLY_FAIL_REASONS], SEND.fail_reasons_appended);
  // Appended, never inserted: the transfer block's words keep their places.
  assert.deepEqual(
    TRANSFER_PAUSE_REASONS.slice(0, TRANSFER.pause_reasons.length),
    TRANSFER.pause_reasons,
  );
  assert.deepEqual(
    TRANSFER_FAIL_REASONS.slice(0, TRANSFER.fail_reasons.length),
    TRANSFER.fail_reasons,
  );
  assert.equal(
    SEND.source_commit,
    "115edebf543f3ac849b5818cabb658ed0403a45f",
    "desktop 115edeb (P4 send side)",
  );
  assert.match(SEND.source_sha256, /^[0-9a-f]{64}$/);
  assert.equal(SEND.source_file, ERROR_RS_PATH);
});

const SEND_REPO = process.env.SEND_NATIVE_REPO ?? SEND.source_repo;
const SEND_ERROR_SRC = (() => {
  try {
    return execFileSync(
      "git",
      ["-C", SEND_REPO, "show", `${SEND.source_commit}:${SEND.source_file}`],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    return null;
  }
})();

// No `skip`: a missing source is a failure here, never a pass.
test("send: the fixture block matches error.rs at its pinned commit", () => {
  assert.ok(
    SEND_ERROR_SRC,
    `desktop ${SEND.source_commit} not readable in ${SEND_REPO} ` +
      "(set SEND_NATIVE_REPO to a clone that has it)",
  );
  const src = SEND_ERROR_SRC;
  assert.equal(sha256(src), SEND.source_sha256);
  const text = src.toString("utf8").replace(/\r\n/g, "\n");
  assert.match(
    text,
    /#\[serde\(tag = "type", rename_all = "snake_case"\)\]\npub enum Error \{/,
  );

  // The new tag closes the enum, after the three transfer errors and S3's.
  const body = enumBody(text, "Error");
  const all = variants(body).map(snake);
  const n = SEND.tags.length;
  assert.deepEqual(all.slice(-n), SEND.tags);
  assert.deepEqual(all.slice(-n - 3, -n), TRANSFER.tags);
  assert.deepEqual(
    all.slice(-n - 3 - ERRORS.s3_appended.length, -n - 3),
    ERRORS.s3_appended,
  );

  // Its fields, as they cross IPC.
  const lacking = variantBody(body, "RecipientsLackLargeFiles");
  assert.deepEqual(
    [...lacking.matchAll(/^ {8}([a-z_]+): ([A-Za-z0-9<>]+),$/gm)].map((m) => [
      m[1],
      m[2],
    ]),
    SEND.recipients_lack_large_files_fields,
  );
  assert.deepEqual(SEND.recipients_lack_large_files_fields, [
    ["peer_device_ids", "Vec<String>"],
    ["own_device_ids", "Vec<String>"],
  ]);

  // The reason enums: the transfer block's words, then the appended ones.
  const pause = variants(enumBody(text, "TransferPause")).map(snake);
  assert.deepEqual(pause, ALL_PAUSE_REASONS);
  const fail = variants(enumBody(text, "TransferFail")).map(snake);
  assert.deepEqual(fail, ALL_FAIL_REASONS);
});

test("parseTransferError: the send side's reasons parse; neither crosses into the other set", () => {
  for (const reason of SEND.pause_reasons_appended) {
    assert.deepEqual(
      parseTransferError({
        type: "transfer_paused",
        reason,
        retry_after_secs: 30,
      }),
      { tag: "transfer_paused", reason, retryAfterSecs: 30 },
      reason,
    );
    assert.equal(
      parseTransferError({ type: "transfer_failed", reason }),
      null,
      `fail ${reason}`,
    );
  }
  for (const reason of SEND.fail_reasons_appended) {
    assert.deepEqual(parseTransferError({ type: "transfer_failed", reason }), {
      tag: "transfer_failed",
      reason,
    });
    assert.equal(
      parseTransferError({
        type: "transfer_paused",
        reason,
        retry_after_secs: 0,
      }),
      null,
      `pause ${reason}`,
    );
  }
  // Near misses are still unknown words.
  for (const bad of ["Sessions", "session", "Refused", "refuse"]) {
    assert.equal(
      parseTransferError({
        type: "transfer_paused",
        reason: bad,
        retry_after_secs: 0,
      }),
      null,
      bad,
    );
    assert.equal(
      parseTransferError({ type: "transfer_failed", reason: bad }),
      null,
      bad,
    );
  }
});

test("parseSendError: the tag with both device lists, copied", () => {
  const peer = ["PD1", "PD2"];
  const own = ["OD1"];
  const raw = {
    type: "recipients_lack_large_files",
    peer_device_ids: peer,
    own_device_ids: own,
  };
  const parsed = parseSendError(raw);
  const want: SendError = {
    tag: "recipients_lack_large_files",
    peerDeviceIds: ["PD1", "PD2"],
    ownDeviceIds: ["OD1"],
  };
  assert.deepEqual(parsed, want);
  // A later change to the wire object does not reach the parsed one.
  peer.push("PD3");
  own.length = 0;
  assert.deepEqual(parsed, want);
  // Either list may be empty: own devices only, or peers only.
  for (const [p, o] of [
    [[], ["OD1"]],
    [["PD1"], []],
    [[], []],
  ]) {
    assert.deepEqual(
      parseSendError({
        type: "recipients_lack_large_files",
        peer_device_ids: p,
        own_device_ids: o,
      }),
      {
        tag: "recipients_lack_large_files",
        peerDeviceIds: p,
        ownDeviceIds: o,
      },
    );
  }
  // The other parser does not take it, nor this one a transfer error.
  assert.equal(parseTransferError(raw), null);
  assert.equal(
    parseSendError({ type: "transfer_failed", reason: "refused" }),
    null,
  );
});

test("parseSendError: another tag or a malformed list is null, never a guess", () => {
  const ok = { peer_device_ids: ["PD1"], own_device_ids: ["OD1"] };
  for (const raw of [
    null,
    undefined,
    "recipients_lack_large_files",
    ["recipients_lack_large_files"],
    42,
    {},
    { ...ok },
    { ...ok, type: "peer_lacks_capability" },
    { ...ok, type: "RecipientsLackLargeFiles" },
    { ...ok, type: "recipientsLackLargeFiles" },
    { ...ok, type: "recipients_lack_large_file" },
    { type: "peer_lacks_capability", device_ids: ["PD1"] },
    { type: "recipients_lack_large_files" },
    { type: "recipients_lack_large_files", peer_device_ids: ["PD1"] },
    { type: "recipients_lack_large_files", own_device_ids: ["OD1"] },
  ]) {
    assert.equal(parseSendError(raw), null, JSON.stringify(raw));
  }
  for (const bad of [
    null,
    "PD1",
    { 0: "PD1" },
    [1],
    ["PD1", null],
    [["PD1"]],
  ]) {
    assert.equal(
      parseSendError({
        type: "recipients_lack_large_files",
        peer_device_ids: bad,
        own_device_ids: ["OD1"],
      }),
      null,
      `peer ${JSON.stringify(bad)}`,
    );
    assert.equal(
      parseSendError({
        type: "recipients_lack_large_files",
        peer_device_ids: ["PD1"],
        own_device_ids: bad,
      }),
      null,
      `own ${JSON.stringify(bad)}`,
    );
  }
});

test("S2 + S4: the three appended tags close the pinned enum, in native order", () => {
  assert.deepEqual(ERRORS.s2_appended, [
    "catch_up_leaf_unresolvable",
    "unsupported_envelope_version",
  ]);
  assert.deepEqual(ERRORS.s4_appended, ["history_link_invalid"]);
  const appended = [...ERRORS.s2_appended, ...ERRORS.s4_appended];
  assert.deepEqual(ERRORS.error_enum.slice(-3), appended);
  // S3's four follow them, then owner recovery's nine and the Protected
  // servers' two.
  assert.equal(ERRORS.s3_appended.length, 4);
  const after =
    ERRORS.s3_appended.length +
    ERRORS.recovery_appended.length +
    ERRORS.server_appended.length;
  assert.deepEqual(NATIVE_ERROR_TAGS.slice(-3 - after, -after), appended);
  assert.equal(
    NATIVE_ERROR_TAGS[NATIVE_ERROR_TAGS.length - 4 - after],
    "handover_target_invalid",
  );
  // S4 added exactly one variant to the S2 enum (72 tags at desktop 876c034).
  assert.equal(ERRORS.error_enum.length, 73);
  // Both S2 tags are text-plane tags (the total mapping must name them).
  for (const t of ERRORS.s2_appended) {
    assert.ok(has(TEXT_NATIVE_ERROR_TAGS, t), t);
  }
});

test("S4: history_link_invalid is a native tag but not a text-plane tag", () => {
  // Native never rejects a command with it: it is only an entry of
  // `HistoryImported.refused`. A thrown one is unknown, so it goes to the
  // fail-closed catch-all instead of getting a mapping of its own.
  assert.ok(has(NATIVE_ERROR_TAGS, "history_link_invalid"));
  assert.equal(has(TEXT_NATIVE_ERROR_TAGS, "history_link_invalid"), false);
  assert.deepEqual(COMMANDS.s4_enums.HistoryRefusal, ["history_link_invalid"]);
});

test("protector_locked: right after protector, not a text-plane tag", () => {
  const i = NATIVE_ERROR_TAGS.indexOf("protector_locked");
  assert.ok(i > 0, "present");
  assert.equal(NATIVE_ERROR_TAGS[i - 1], "protector");
  // A locked device is not a group state: the fail-closed catch-all owns it.
  assert.equal(has(TEXT_NATIVE_ERROR_TAGS, "protector_locked"), false);
});

test("TEXT_NATIVE_ERROR_TAGS = W3 variants + design 8.4 existing", () => {
  const tags: readonly string[] = TEXT_NATIVE_ERROR_TAGS;
  assert.equal(new Set(tags).size, tags.length);
  for (const t of tags) assert.ok(has(NATIVE_ERROR_TAGS, t), t);
  assert.equal(ERRORS.w3_section.length, 30, "W3 variants + S2, S4 appended");
  assert.equal(ERRORS.design_8_4_rows.length, 25, "design 8.4 rows");
  assert.equal(ERRORS.design_8_4_existing.length, 6, "8.4 existing");
  for (const r of ERRORS.design_8_4_rows) {
    assert.ok(ERRORS.w3_section.includes(r), `design row ${r} not in W3`);
  }
  // Every variant of the W3 section except the S4 one that is never thrown
  // (see the test above).
  const thrown = ERRORS.w3_section.filter(
    (t) => !ERRORS.s4_appended.includes(t),
  );
  assert.equal(thrown.length, 29);
  assert.deepEqual(
    sorted(tags),
    sorted(
      new Set([
        ...thrown,
        ...ERRORS.design_8_4_existing,
        ...ERRORS.recovery_appended,
      ]),
    ),
  );
});

test("TEXT_LEFT_REASONS equals the native TextLeftReason enum", () => {
  assert.deepEqual(
    [...TEXT_LEFT_REASONS],
    [...ERRORS.text_left_reason, ...ERRORS.text_left_reason_appended],
  );
  assert.deepEqual(ERRORS.text_left_reason_appended, ["id_refused"]);
});

/** Every `SeatListRejection`, written out (tsc refuses a missing or extra). */
const SEAT_LIST_REJECTIONS: Record<SeatListRejection, true> = {
  malformed: true,
  wrong_channel: true,
  unsorted: true,
  duplicate: true,
  signer_not_seated: true,
  signer_mismatch: true,
  too_many_seats: true,
  immutable_changed: true,
  authority_invalid: true,
  future_boundary: true,
};

test("SeatListRejection equals the native SeatListRejection enum", () => {
  assert.deepEqual(
    sorted(Object.keys(SEAT_LIST_REJECTIONS)),
    sorted(ERRORS.seat_list_rejection),
  );
  assert.equal(ERRORS.seat_list_rejection.at(-1), "future_boundary");
});

// ---------------------------------------------------------------------------
// S4: the history enums and wire structs, key by key
// ---------------------------------------------------------------------------

/** Every member of a string union, written out (tsc refuses a difference). */
type Members<U extends string> = Record<U, true>;

const S4_ENUMS: {
  HistorySetting: Members<HistorySetting>;
  PreHistorySetting: Members<PreHistorySetting>;
  HistoryStop: Members<HistoryStop>;
  HistoryBuildRefusal: Members<HistoryBuildRefusal>;
  HistoryRefusal: Members<HistoryRefusal["type"]>;
} = {
  HistorySetting: { visible: true, hidden: true },
  PreHistorySetting: { kept: true, wiped: true },
  HistoryStop: {
    hidden: true,
    missing: true,
    invalid: true,
    anchor_mismatch: true,
    conflict: true,
    unanchored: true,
    genesis: true,
  },
  HistoryBuildRefusal: { hidden: true, not_derived: true, too_large: true },
  HistoryRefusal: { history_link_invalid: true },
};

const HISTORY_LINK_INVALID_REASONS: Members<HistoryLinkInvalidReason> = {
  aead: true,
  malformed: true,
  writer_not_member: true,
  bad_writer_sig: true,
  roster_identity_mismatch: true,
  roster_diff_mismatch: true,
  anchor_mismatch: true,
};

test("S4: the history enums equal the native enums", () => {
  assert.deepEqual(
    sorted(Object.keys(S4_ENUMS)),
    sorted(Object.keys(COMMANDS.s4_enums)),
  );
  for (const [name, members] of Object.entries(S4_ENUMS)) {
    assert.deepEqual(
      sorted(Object.keys(members)),
      sorted(COMMANDS.s4_enums[name]),
      name,
    );
  }
  assert.deepEqual(
    sorted(Object.keys(HISTORY_LINK_INVALID_REASONS)),
    sorted(ERRORS.history_link_invalid_reason),
  );
});

/** Every key of `T`, written out (tsc refuses a missing or an extra key). */
type Keys<T> = { [K in keyof T]-?: true };
/** The keys of `T` that may be absent. */
type OptionalKeys<T> = {
  [K in keyof T]-?: object extends Pick<T, K> ? K : never;
}[keyof T];
/** The optional keys of `T`, written out (tsc refuses a difference). */
type Absent<T> = Record<OptionalKeys<T>, true>;

/**
 * Each S4 wire type's keys, and beside them the keys this side types as
 * optional. `MlsCommitInfo` is checked as `TextCommitInfo` (the text plane's
 * stored commit: `MlsCommitInfo` plus `rejoin_intents`).
 */
const S4_STRUCTS: {
  TextProcessOutcome: [Keys<TextProcessOutcome>, Absent<TextProcessOutcome>];
  TextDecrypted: [Keys<TextDecrypted>, Absent<TextDecrypted>];
  TextChannelState: [Keys<TextChannelState>, Absent<TextChannelState>];
  HistoryFloor: [Keys<HistoryFloor>, Absent<HistoryFloor>];
  HistoryEpochRef: [Keys<HistoryEpochRef>, Absent<HistoryEpochRef>];
  HistoryLinkBuilt: [Keys<HistoryLinkBuilt>, Absent<HistoryLinkBuilt>];
  HistoryProbe: [Keys<HistoryProbe>, Absent<HistoryProbe>];
  HistoryImportStep: [Keys<HistoryImportStep>, Absent<HistoryImportStep>];
  HistoryImported: [Keys<HistoryImported>, Absent<HistoryImported>];
  HistoryLinkWire: [Keys<HistoryLinkWire>, Absent<HistoryLinkWire>];
  MlsCommitInfo: [Keys<TextCommitInfo>, Absent<TextCommitInfo>];
  BackupBundle: [Keys<BackupBundle>, Absent<BackupBundle>];
  RestoreReport: [Keys<RestoreReport>, Absent<RestoreReport>];
} = {
  TextProcessOutcome: [
    {
      group_id: true,
      channel_id: true,
      kind: true,
      epoch: true,
      removed_self: true,
      added: true,
      removed: true,
      new_devices: true,
      off_list: true,
      seat_list_adopted: true,
      owner_notice: true,
      history_link: true,
      server_changed: true,
    },
    { owner_notice: true, history_link: true, server_changed: true },
  ],
  TextDecrypted: [
    {
      message_id: true,
      channel_id: true,
      group_id: true,
      epoch: true,
      author_user_id: true,
      sender_device_id: true,
      cid: true,
      ts: true,
      text: true,
      replies: true,
      sender_verified: true,
      ts_skew: true,
      files: true,
      timing_unverified: true,
    },
    {},
  ],
  TextChannelState: [
    {
      channel_id: true,
      group_id: true,
      generation: true,
      epoch: true,
      state: true,
      members: true,
      seat_list: true,
      owner_pin: true,
      self_seated: true,
      roster_matches_list: true,
      update_due: true,
      update_required: true,
      verdict: true,
      owner_alert: true,
      history_floor: true,
      history_setting: true,
      history_boundary: true,
      pre_history: true,
      history_time_limit: true,
      recovery_pending: true,
      boundary_unchecked: true,
      staged_groups: true,
      server_bound: true,
      server_ordinary: true,
      owner_signer: true,
    },
    {
      owner_alert: true,
      history_floor: true,
      history_setting: true,
      history_boundary: true,
      pre_history: true,
      history_time_limit: true,
      recovery_pending: true,
      boundary_unchecked: true,
      staged_groups: true,
      server_bound: true,
      server_ordinary: true,
      owner_signer: true,
    },
  ],
  HistoryFloor: [{ group_id: true, epoch: true, stopped: true }, {}],
  HistoryEpochRef: [{ group_id: true, epoch: true }, {}],
  HistoryLinkBuilt: [
    { link: true, contest: true, mismatched_writers: true, refused: true },
    {},
  ],
  HistoryProbe: [
    { message_id: true, author_user_id: true, nonce: true, encrypted: true },
    {},
  ],
  HistoryImportStep: [
    {
      holder_group_id: true,
      holder_epoch: true,
      candidates: true,
      commit: true,
      prev_commit: true,
      probes: true,
    },
    { commit: true, prev_commit: true, probes: true },
  ],
  HistoryImported: [
    {
      session: true,
      need_more: true,
      imported: true,
      floor: true,
      stopped: true,
      refused: true,
    },
    {},
  ],
  HistoryLinkWire: [
    {
      group_id: true,
      epoch: true,
      prev_group_id: true,
      prev_epoch: true,
      nonce: true,
      ciphertext: true,
      writer_user_id: true,
      writer_device_id: true,
      signature: true,
    },
    {},
  ],
  MlsCommitInfo: [
    {
      group_id: true,
      epoch: true,
      committer: true,
      commit: true,
      added: true,
      removed: true,
      rejoin_intents: true,
      removed_reasons: true,
      created_at: true,
    },
    { rejoin_intents: true, removed_reasons: true, created_at: true },
  ],
  BackupBundle: [
    {
      header: true,
      ciphertext: true,
      generation: true,
      truncated: true,
      text_truncated: true,
    },
    { text_truncated: true },
  ],
  RestoreReport: [
    {
      device_id: true,
      new_device_id: true,
      messages: true,
      conversations: true,
      peers: true,
      truncated: true,
      generation: true,
      created_at: true,
      text_epochs: true,
      text_truncated: true,
      text_skipped: true,
    },
    { text_epochs: true, text_truncated: true, text_skipped: true },
  ],
};

/**
 * The optional fields appended to the pinned shapes since: owner recovery's to
 * the channel state, the Protected servers' to it and to the outcome.
 */
const addedByRecovery = (name: string): string[] => [
  ...(name === "TextChannelState" ? COMMANDS.recovery_state_fields : []),
  ...(COMMANDS.server_fields[name] ?? []),
];

/** The argument structs: a caller may leave out what native defaults. */
const S4_INPUT_STRUCTS = ["HistoryProbe", "HistoryImportStep"];

test("S4: the wire types carry exactly the native struct fields", () => {
  assert.deepEqual(
    sorted(Object.keys(S4_STRUCTS)),
    sorted(Object.keys(COMMANDS.s4_structs)),
  );
  for (const [name, [keys]] of Object.entries(S4_STRUCTS)) {
    assert.deepEqual(
      sorted(Object.keys(keys)),
      sorted([...COMMANDS.s4_structs[name], ...addedByRecovery(name)]),
      name,
    );
  }
  // The S4 fields, by name.
  assert.ok(has(COMMANDS.s4_structs.TextProcessOutcome, "history_link"));
  assert.ok(has(COMMANDS.s4_structs.TextDecrypted, "timing_unverified"));
  assert.ok(has(COMMANDS.s4_structs.MlsCommitInfo, "created_at"));
  assert.ok(has(COMMANDS.s4_structs.BackupBundle, "text_truncated"));
  assert.ok(has(COMMANDS.s4_structs.RestoreReport, "text_skipped"));
});

test("S4: a key is optional exactly where native may leave it out", () => {
  assert.deepEqual(
    sorted(Object.keys(COMMANDS.s4_input_default)),
    sorted(S4_INPUT_STRUCTS),
  );
  for (const [name, [, absent]] of Object.entries(S4_STRUCTS)) {
    // A result: `skip_serializing_if`. An argument: `serde(default)`.
    const native = S4_INPUT_STRUCTS.includes(name)
      ? COMMANDS.s4_input_default[name]
      : [...COMMANDS.s4_omitted[name], ...addedByRecovery(name)];
    assert.deepEqual(sorted(Object.keys(absent)), sorted(native), name);
  }
  // An argument struct is never an output with omitted keys.
  for (const name of S4_INPUT_STRUCTS) {
    assert.deepEqual(COMMANDS.s4_omitted[name], [], name);
  }
});

test("the native keys are pinned to one full desktop commit with sha256s", () => {
  const e = pinned(ERRORS.sources, ERROR_RS_PATH);
  const rest = [TEXT_RS_PATH, ...SHAPE_RS_PATHS].map((p) =>
    pinned(COMMANDS.sources, p),
  );
  for (const s of [e, ...rest]) {
    assert.match(s.commit, /^[0-9a-f]{40}$/, s.file);
    assert.match(s.sha256, /^[0-9a-f]{64}$/, s.file);
    assert.equal(s.commit, e.commit, s.file);
  }
  assert.equal(
    e.commit,
    "b688f1219845c2a37cb3235649a7ba7f5969c4a1",
    "desktop b688f121 (S4-W3 final)",
  );
});

// ---------------------------------------------------------------------------
// Extra: the fixtures still match the pinned sources (skip when absent)
// ---------------------------------------------------------------------------

test("fixtures match the pinned S1 design notes", { skip: SKIP_NOTES }, () => {
  const design = read(DESIGN);
  const errorSrc = read(ERROR_RS);

  // commands: design 8.3 table, mentions in the S1 .rs files
  const s83 = between(design, "### 8.3 Commands", "### 8.4");
  const table = [...s83.matchAll(/^\| `(e2ee_[a-z_]+)` /gm)].map((m) => m[1]);
  assert.deepEqual(table, COMMANDS.design_8_3_table);
  // `_mark_left` is named by the native error source (its reason enum);
  // `_pin_own_devices` is W3 plan D7 / 3a (no pinned file names it).
  assert.match(errorSrc, /`e2ee_text_mark_left`/);
  const COMMAND_TOKEN =
    /\b(e2ee_text_[a-z][a-z_]*[a-z]|e2ee_mls_group_kind)\b/g;
  const mentioned = new Set(
    [errorSrc, read(TYPES_RS)].flatMap((s) =>
      [...s.matchAll(COMMAND_TOKEN)].map((m) => m[1]),
    ),
  );
  assert.deepEqual(sorted(mentioned), COMMANDS.named_in_native_sources);

  // design 8.4 rows and the existing set
  const s84 = between(design, "### 8.4 Typed errors", "## 9.");
  const ROW = /^\| `([A-Z][A-Za-z]+)` \|/gm;
  const rows = [...s84.matchAll(ROW)].map((m) => snake(m[1]));
  assert.deepEqual(rows, ERRORS.design_8_4_rows);
  const para = between(s84, "Existing ", "apply to text groups");
  const existing = [...para.matchAll(/`([A-Z][A-Za-z]+)`/g)].map((m) =>
    snake(m[1]),
  );
  assert.deepEqual(existing, ERRORS.design_8_4_existing);
});

test("fixtures match the pinned desktop commit", { skip: SKIP_NATIVE }, () => {
  const errB = NATIVE_ERROR_SRC as Buffer;
  const txtB = NATIVE_TEXT_SRC as Buffer;
  assert.equal(sha256(errB), pinned(ERRORS.sources, ERROR_RS_PATH).sha256);
  assert.equal(sha256(txtB), pinned(COMMANDS.sources, TEXT_RS_PATH).sha256);
  const errorSrc = errB.toString("utf8");
  const textSrc = txtB.toString("utf8");

  // errors: the whole enum, its W3 section, the S2 appended block
  const body = enumBody(errorSrc, "Error");
  assert.deepEqual(variants(body).map(snake), ERRORS.error_enum);
  const w3 = body.indexOf("// ---- protected-channel text MLS (W3");
  assert.ok(w3 > 0, "W3 section marker");
  assert.deepEqual(variants(body.slice(w3)).map(snake), ERRORS.w3_section);
  const s2 = body.indexOf("// Appended in slice order");
  assert.ok(s2 > w3, "appended marker");
  assert.deepEqual(variants(body.slice(s2)).map(snake), [
    ...ERRORS.s2_appended,
    ...ERRORS.s4_appended,
  ]);
  const left = variants(enumBody(errorSrc, "TextLeftReason")).map(snake);
  assert.deepEqual(left, ERRORS.text_left_reason);
  const seat = variants(enumBody(errorSrc, "SeatListRejection")).map(snake);
  assert.deepEqual(seat, ERRORS.seat_list_rejection);
  const reason = variants(enumBody(errorSrc, "HistoryLinkInvalidReason"));
  assert.deepEqual(reason.map(snake), ERRORS.history_link_invalid_reason);

  // commands: every #[tauri::command], its parameters minus the carriers
  const COMMAND =
    /#\[tauri::command\]\npub (?:async )?fn (\w+)\(\n([\s\S]*?)\n\) ->/g;
  const args: Record<string, string[]> = {};
  for (const m of textSrc.matchAll(COMMAND)) {
    args[m[1]] = [...m[2].matchAll(/^ {4}(\w+): /gm)]
      .map((p) => p[1])
      .filter((p) => p !== "shell" && p !== "app")
      .map(camel);
  }
  assert.deepEqual(Object.keys(args), COMMANDS.tauri_commands);
  assert.deepEqual(args, COMMANDS.tauri_args);

  // S4 shapes: each enum and struct, from the source that declares it.
  const shapeSrc = NATIVE_SHAPE_SRC.map((b, i) => {
    const buf = b as Buffer;
    assert.equal(
      sha256(buf),
      pinned(COMMANDS.sources, SHAPE_RS_PATHS[i]).sha256,
      SHAPE_RS_PATHS[i],
    );
    return buf.toString("utf8");
  });
  const declaring = (head: string) => {
    const found = shapeSrc.filter((s) => s.includes(head));
    assert.equal(found.length, 1, `one source declares ${head}`);
    return found[0];
  };
  for (const [name, members] of Object.entries(COMMANDS.s4_enums)) {
    const src = declaring(`pub enum ${name} {`);
    assert.deepEqual(variants(enumBody(src, name)).map(snake), members, name);
  }
  for (const [name, fields] of Object.entries(COMMANDS.s4_structs)) {
    const head = `pub struct ${name} {`;
    const src = declaring(head);
    const start = src.indexOf(head);
    const lines = src.slice(start, src.indexOf("\n}", start)).split("\n");
    const names: string[] = [];
    const omitted: string[] = [];
    const defaulted: string[] = [];
    // A field's own attributes are the non-comment lines since the last one.
    let attrs = "";
    for (const line of lines.slice(1)) {
      const m = /^ {4}pub (\w+): /.exec(line);
      if (m) {
        names.push(m[1]);
        if (attrs.includes("skip_serializing_if")) omitted.push(m[1]);
        if (attrs.includes("default")) defaulted.push(m[1]);
        attrs = "";
      } else if (!line.trim().startsWith("//")) {
        attrs += line;
      }
    }
    assert.deepEqual(names, fields, name);
    assert.deepEqual(omitted, COMMANDS.s4_omitted[name], name);
    if (name in COMMANDS.s4_input_default) {
      assert.deepEqual(defaulted, COMMANDS.s4_input_default[name], name);
    }
  }
});

// ---------------------------------------------------------------------------
// S2 D40: textApi, lifted from e2ee.ts and run against a stub fetch
// ---------------------------------------------------------------------------

const E2EE_FILE =
  process.env.PROTECTED_TEXT_API_TS || new URL("./e2ee.ts", import.meta.url);

/**
 * Index just past the `}` matching the `{` at `open`, skipping strings,
 * template literals and comments (the protectedSeam.scan.test.ts helper).
 */
function matchBrace(src: string, open: number): number {
  assert.equal(src[open], "{", "matchBrace: not at a brace");
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      i = src.indexOf("\n", i);
      if (i < 0) return src.length;
      continue;
    }
    if (c === "/" && n === "*") {
      i = src.indexOf("*/", i + 2) + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < src.length && src[i] !== c; i++) {
        if (src[i] === "\\") i++;
      }
      continue;
    }
    if (c === "{") depth++;
    if (c === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  throw new Error("matchBrace: unbalanced");
}

/**
 * The declaration `head` matches in e2ee.ts (from its first non-space, up
 * to its body's closing brace). `head` must end at the parameter list's
 * opening parenthesis.
 */
function declOf(head: RegExp): string {
  const src = readFileSync(E2EE_FILE, "utf8");
  const m = head.exec(src);
  assert.ok(m, `not found in e2ee.ts: ${head}`);
  // The body brace: the first "{" after the parameter list closes.
  let i = m.index + m[0].length;
  let parens = 1;
  for (; i < src.length; i++) {
    if (src[i] === "(") parens++;
    if (src[i] === ")") parens--;
    if (src[i] === "{" && parens === 0) break;
  }
  const start = m.index + m[0].length - m[0].trimStart().length;
  return src.slice(start, matchBrace(src, i));
}

/** `async textApi(...) { ... }` as written in e2ee.ts. */
const textApiDecl = () => declOf(/\n {2}async textApi\(/);

interface FetchCall {
  url: string;
  init: {
    method: string;
    headers: Record<string, string>;
    body: string | undefined;
    signal: AbortSignal | undefined;
  };
}

type TextApi = (
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  headers?: TextApiHeaders,
) => Promise<TextApiResponse>;

const AUTH = ["X-Session-Token", "session-token"] as const;
const BASE = "https://api.sloga.test";

/** A bridge holding only the real `textApi`, and the fetches it made. */
function liftTextApi(status = 200, text = "{}") {
  const calls: FetchCall[] = [];
  const fakeFetch = async (url: string, init: FetchCall["init"]) => {
    calls.push({ url, init });
    return {
      status,
      headers: { get: () => null },
      text: async () => text,
    };
  };
  const client = {
    authenticationHeader: AUTH,
    options: { baseURL: BASE },
  };
  const ts = `class Bridge {
  #client;
  constructor(client) {
    this.#client = client;
  }
  ${textApiDecl()}
}`;
  const bridge = new Function(
    "client",
    "fetch",
    "PROTECTED_SERVER_HEADERS",
    `${stripTypeScriptTypes(ts)}\nreturn new Bridge(client);`,
  )(client, fakeFetch, PROTECTED_SERVER_HEADERS) as { textApi: TextApi };
  return { textApi: bridge.textApi.bind(bridge), calls };
}

const REASON = "X-Audit-Log-Reason";

test("textApi: the audit-log reason is trimmed and percent-encoded, as stoat.js sends it", async () => {
  const accents = String.fromCodePoint(0xdc, 0x6e, 0xef, 0x20, 0x2713);
  const cases: [string, string][] = [
    ["  Spam & abuse  ", "Spam%20%26%20abuse"],
    ["line\nbreak", "line%0Abreak"],
    ["100%", "100%25"],
    ["a/b?c#d", "a%2Fb%3Fc%23d"],
    [accents, encodeURIComponent(accents)],
    ["\t plain \n", "plain"],
  ];
  for (const [raw, sent] of cases) {
    const { textApi, calls } = liftTextApi();
    await textApi("PUT", "/channels/C1/seats", { body: "b" }, undefined, {
      [REASON]: raw,
    });
    assert.equal(calls.length, 1);
    // stoat.js `Server.kickUser`: `encodeURIComponent(reason.trim())`.
    assert.equal(calls[0].init.headers[REASON], sent, JSON.stringify(raw));
    assert.equal(sent, encodeURIComponent(raw.trim()));
  }
});

test("textApi: a blank, absent or non-string reason sends no audit-log header", async () => {
  const none: (TextApiHeaders | undefined)[] = [
    undefined,
    { [REASON]: "" },
    { [REASON]: "   \t\n " },
    { [REASON]: 5 as unknown as string },
    { [REASON]: null as unknown as string },
    {} as TextApiHeaders,
  ];
  for (const headers of none) {
    const { textApi, calls } = liftTextApi();
    await textApi(
      "PUT",
      "/channels/C1/seats",
      { body: "b" },
      undefined,
      headers,
    );
    assert.ok(
      !Object.hasOwn(calls[0].init.headers, REASON),
      JSON.stringify(headers),
    );
  }
});

test("textApi: only the audit-log header is added; the request is otherwise unchanged", async () => {
  const signal = new AbortController().signal;
  const { textApi, calls } = liftTextApi(409, '{"type":"Conflict"}');
  const extra = {
    [REASON]: "reason",
    "Idempotency-Key": "k",
  } as unknown as TextApiHeaders;
  const res = await textApi(
    "PUT",
    "/channels/C1/seats",
    { x: 1 },
    signal,
    extra,
  );
  assert.equal(calls[0].url, `${BASE}/channels/C1/seats`);
  assert.equal(calls[0].init.method, "PUT");
  assert.equal(calls[0].init.body, '{"x":1}');
  assert.equal(calls[0].init.signal, signal);
  assert.deepEqual(calls[0].init.headers, {
    [AUTH[0]]: AUTH[1],
    "Content-Type": "application/json",
    [REASON]: "reason",
  });
  // A non-2xx still resolves with the parsed body (never thrown).
  assert.deepEqual(res, {
    status: 409,
    resetAfterMs: null,
    body: { type: "Conflict" },
  });

  // A list for a channel of a Protected server says so
  const server = liftTextApi();
  await server.textApi("PUT", "/channels/C1/seats", { x: 1 }, undefined, {
    [REASON]: "",
    "X-Protected-Server": "1",
  });
  assert.deepEqual(server.calls[0].init.headers, {
    [AUTH[0]]: AUTH[1],
    "Content-Type": "application/json",
    "X-Protected-Server": "1",
  });

  // Without headers: exactly the S1 request.
  const plain = liftTextApi();
  await plain.textApi("GET", "/channels/C1/seats");
  assert.deepEqual(plain.calls[0].init.headers, { [AUTH[0]]: AUTH[1] });
  assert.equal(plain.calls[0].init.body, undefined);
});

// ---------------------------------------------------------------------------
// S2 OR-6 and design 7.5: onEvent, lifted from e2ee.ts and run. Every
// private member it names is declared; the ones these arms use are stubs,
// any other throws if reached.
// ---------------------------------------------------------------------------

/** `joinIntentSignedFields` as written in e2ee.ts (plain JS). */
const signedFieldsDecl = () =>
  declOf(/\nexport function joinIntentSignedFields\(/).replace(/^export /, "");

type SignedFields = (event: Record<string, unknown>) => {
  generation?: number;
  issued_at?: number;
} | null;

function liftSignedFields(): SignedFields {
  return new Function(
    `${stripTypeScriptTypes(signedFieldsDecl())}\nreturn joinIntentSignedFields;`,
  )() as SignedFields;
}

interface EventRig {
  onEvent(event: Record<string, unknown>): void;
  routed: { request: Record<string, unknown>; rejoin: boolean }[];
  sunk: unknown[];
  warned: unknown[][];
}

function liftOnEvent(
  opts: { route?: "call" | "handled"; manager?: unknown } = {},
): EventRig {
  const onEvent = declOf(
    /\n {2}onEvent\((?=event: E2EEServerEvent\): void \{)/,
  );
  const privates = [
    ...new Set([...onEvent.matchAll(/this\.#(\w+)/g)].map((m) => m[1])),
  ];
  const r: EventRig = {
    onEvent: () => undefined,
    routed: [],
    sunk: [],
    warned: [],
  };
  const stubs: Record<string, unknown> = {
    protectedRouteJoinRequest: (
      request: Record<string, unknown>,
      rejoin: boolean,
    ) => {
      r.routed.push({ request, rejoin });
      return opts.route ?? "call";
    },
    mlsSink: (e: unknown) => r.sunk.push(e),
    ptManager: opts.manager ?? null,
  };
  const missing = (name: string) => () => {
    throw new Error(`onEvent reached the unstubbed #${name}`);
  };
  const ts = `${signedFieldsDecl()}
class Bridge {
  ${privates.map((p) => `#${p};`).join("\n  ")}
  constructor(stubs) {
    ${privates
      .map((p) => {
        const k = JSON.stringify(p);
        return `this.#${p} = ${k} in stubs ? stubs[${k}] : missing(${k});`;
      })
      .join("\n    ")}
  }
  ${onEvent}
}`;
  const fakeConsole = {
    warn: (...a: unknown[]) => r.warned.push(a),
    error: (...a: unknown[]) => r.warned.push(a),
  };
  const bridge = new Function(
    "stubs",
    "console",
    "missing",
    `${stripTypeScriptTypes(ts)}\nreturn new Bridge(stubs);`,
  )(stubs, fakeConsole, missing) as { onEvent(e: unknown): void };
  r.onEvent = (e) => bridge.onEvent(e);
  return r;
}

const S1_INTENT = {
  type: "MlsJoinRequested",
  group_id: "a".repeat(64),
  channel_id: "01CHANNEL",
  user_id: "01PEER",
  device_id: "DEVPEER",
  key_package_ref: "KPR-SECRETLESS",
  signature: "SIG-BYTES",
};
const S1_FIELDS = (({ type: _type, ...rest }) => rest)(S1_INTENT);

test("joinIntentSignedFields: absent stays S1; present must be a safe non-negative integer", () => {
  const f = liftSignedFields();
  assert.deepEqual(f({}), {});
  assert.deepEqual(f({ generation: undefined, issued_at: undefined }), {});
  assert.deepEqual(f({ generation: 0, issued_at: 0 }), {
    generation: 0,
    issued_at: 0,
  });
  assert.deepEqual(f({ generation: 3 }), { generation: 3 });
  assert.deepEqual(f({ issued_at: Number.MAX_SAFE_INTEGER }), {
    issued_at: Number.MAX_SAFE_INTEGER,
  });
  for (const bad of [1.5, -1, "3", null, NaN, Infinity, 2 ** 53, {}, true]) {
    for (const key of ["generation", "issued_at"]) {
      assert.equal(f({ [key]: bad }), null, `${key}=${String(bad)}`);
      // One malformed field spoils a valid other one: never half an intent.
      const other = key === "generation" ? "issued_at" : "generation";
      assert.equal(f({ [key]: bad, [other]: 1 }), null, `${key} + ${other}`);
    }
  }
});

test("onEvent MlsJoinRequested (OR-6): an S1 intent keeps its six fields; v2 fields ride along", () => {
  const s1 = liftOnEvent();
  s1.onEvent(S1_INTENT);
  assert.deepEqual(s1.routed, [{ request: S1_FIELDS, rejoin: false }]);
  assert.deepEqual(s1.sunk, [
    { kind: "join_request", request: S1_FIELDS, rejoin: false },
  ]);
  assert.deepEqual(s1.warned, []);

  const v2 = liftOnEvent({ route: "handled" });
  v2.onEvent({
    ...S1_INTENT,
    generation: 3,
    issued_at: 1_731_400_000_000,
    rejoin: true,
  });
  assert.deepEqual(v2.routed, [
    {
      request: { ...S1_FIELDS, generation: 3, issued_at: 1_731_400_000_000 },
      rejoin: true,
    },
  ]);
  assert.deepEqual(v2.sunk, [], "a text intent never reaches the call sink");
});

test("onEvent MlsJoinRequested (OR-6): a present but malformed generation or issued_at drops the whole intent, ids only in the log", () => {
  for (const bad of [1.5, -1, "3", null, NaN, 2 ** 53, {}]) {
    for (const key of ["generation", "issued_at"]) {
      const r = liftOnEvent();
      r.onEvent({ ...S1_INTENT, [key]: bad });
      const why = `${key}=${String(bad)}`;
      assert.deepEqual(r.routed, [], `${why}: not handed to the manager`);
      assert.deepEqual(r.sunk, [], `${why}: not the call path either`);
      assert.equal(r.warned.length, 1, why);
      assert.deepEqual(r.warned[0], [
        "[protected] malformed join request dropped",
        { groupId: "a".repeat(64), userId: "01PEER", deviceId: "DEVPEER" },
      ]);
      const logged = JSON.stringify(r.warned);
      assert.ok(!logged.includes("SIG-BYTES"), "no signature in the log");
      assert.ok(!logged.includes("KPR-SECRETLESS"), "no key package ref");
    }
  }
});

test("onEvent ProtectedChannelChanged: id and scope to the manager's hook only, never the call path", () => {
  const seen: unknown[][] = [];
  const scope = ["seats", "text_group", "from_the_future"];
  const r = liftOnEvent({
    manager: { onChannelChanged: (...a: unknown[]) => seen.push(a) },
  });
  r.onEvent({ type: "ProtectedChannelChanged", id: "01CHANNEL", scope });
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], "01CHANNEL");
  assert.equal(seen[0][1], scope, "scope as received (the manager filters)");
  assert.deepEqual(r.routed, []);
  assert.deepEqual(r.sunk, []);
  // Malformed: nothing reaches the hook.
  for (const bad of [
    { id: 7, scope },
    { id: "01CHANNEL", scope: "seats" },
    { id: "01CHANNEL" },
  ]) {
    r.onEvent({ type: "ProtectedChannelChanged", ...bad });
  }
  assert.equal(seen.length, 1, "malformed events are dropped");
  // No hook yet (the W4-0 manager), or no manager: a no-op, never a throw.
  liftOnEvent({ manager: {} }).onEvent({
    type: "ProtectedChannelChanged",
    id: "01CHANNEL",
    scope,
  });
  liftOnEvent().onEvent({
    type: "ProtectedChannelChanged",
    id: "01CHANNEL",
    scope,
  });
});
