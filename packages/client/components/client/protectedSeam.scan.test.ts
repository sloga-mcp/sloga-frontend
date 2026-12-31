// Source-scan spec for the Protected channels seam in `e2ee.ts` (W4 lane B5,
// plan 4.3 / §7). `e2ee.ts` cannot load under Node (Solid, the native
// bridge, stoat.js), so this reads it as text and pins the wiring rules:
//
//  S1  placement: every seam member sits in the BEGIN/END block right after
//      `mlsClaimKeyPackage` and before `mlsCreateGroup` (PA#10);
//  S2  `routeMls` runs BEFORE `#deliverMlsEnvelope` / `#mlsSink` in all three
//      MLS event arms, and a ctl never reaches the text manager;
//  S3  the pre-index buffer is cleared at every `#mlsBuffer.clear()` site;
//  S4  protected ids never enter `#encryptedIds`;
//  S5  `textInvoke` is the only text-command path and refuses unless
//      `protectedTextCapable()` (and outside `TEXT_COMMANDS`). S7 D9 / PA-7
//      amendment: the ONLY other text-command literals are the 3 dialog
//      routes in `CapacitorTransport.invoke` (each to its own plugin
//      method). Capability is `structuralState` (lane C4) over the bridge's
//      facts, ANDed with every W4 term plus C4's hold and `storeOwnerAllows`;
//      S3 amendment: the file commands (`TEXT_ATTACHMENT_COMMANDS`) are a
//      second list with a second dispatch, pinned by S14; S5 reads every
//      OTHER `e2ee_text_` literal, unchanged;
//  S6  no edit to `NativeTransport` or any transport class beyond the S7, S3
//      and Phase 4 R1 additions (the region is byte-identical to the pinned
//      region);
//  S7  `markReady()` runs on EVERY `#onReady`, capable or not (W4a audit);
//  S8  the manager is built only once `status.device_id` is known; seeding
//      uses `Promise.allSettled`; `port.sleep` rejects after dispose;
//      dispose on the wipe and ownership paths; the D12 gate; no
//      `Idempotency-Key` and no draft-guard resolver in the seam.
//  S10 (W4c#2) decrypt requests that arrive before a manager exists are
//      held (Tauri main window only), bounded, deduped by id (live wins),
//      replayed in arrival order once `start()` settles, and cleared on
//      dispose. The hold logic is lifted out of the source and RUN.
//  S11 (W4d F#3) a strip the manager was handed is undone: a later
//      `onChannelProtected` (SDK latch clear) hands the channel over again,
//      once; forwarding stays deduped otherwise. The two hooks and
//      `#protectedForward` are lifted out of the source and RUN.
//  S14 (S3) the channel files: the exact file command list, its own
//      dispatch and guard, every literal site, the raw-body routes, the
//      Android-only transfers, the send's `protectedFiles`. The file members
//      are lifted out of the source and RUN over the real
//      `protectedAttachmentBridge.ts`, its fetch gate over the real shield
//      and its attach gate over the real `canAttach`. Phase 4 R1: the
//      chunked channel-file commands (`TEXT_CHUNKED_COMMANDS`) reach native
//      by the same rule through `#protectedChunkedInvoke`, its own
//      allow-list and dispatch inside the block; lifted and RUN too.
//  S15 (FE-M1) the advert: a failed read keeps the last good one; re-read on
//      a connect and an open, bounded. Lifted and RUN.
//  S16 owner recovery: its own command list, guard and dispatch, the two
//      Android routes, every literal site, and what each shell's "off", an
//      ended session and a low key count do. Lifted and RUN.
//
// Run: node --test --conditions=browser components/client/protectedSeam.scan.test.ts
// `PROTECTED_SEAM_TS=<path>` scans another copy (named controls; the
// 4363b406 e2ee.ts is the known-bad baseline and fails S1-S8; the W4 tip
// 5b61eef1 e2ee.ts fails the S7 S5 capability tests and S6).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

import { encryptedLimit } from "../common/lib/e2eeSendLimit.ts";
import { isChunkedSize } from "../common/lib/e2eeSizes.ts";
import { isUnknownCommand } from "./e2eeEphemeral.ts";
import { capacitorNativeE2EE } from "./e2eePlatform.ts";
import { plainCopy } from "./plainArgs.ts";
import * as Bridge from "./protectedAttachmentBridge.ts";
import { canAttach } from "./protectedAttachmentPolicy.ts";
import {
  fetchProtectedChannelsFlag,
  FlagRereadGate,
} from "./protectedChannelsFlag.ts";
import {
  type ShellTransportKind,
  type StructuralInput,
  mapRecoveryInvokeError,
  storeOwnerAllows,
  structuralState,
  TEXT_PROTOCOL,
} from "./protectedPlatform.ts";
import {
  isProtectedSendError,
  ProtectedSendError,
  toProtectedSendError,
  waitsForRecovery,
} from "./protectedSendError.ts";
import { seatListServerFor } from "./protectedServerNative.ts";
import { TEXT_SERVER_COMMANDS } from "./protectedServerTypes.ts";
import {
  type ShieldServerFlags,
  computeShieldState,
  shieldInputsFromView,
} from "./protectedShield.ts";
import {
  TEXT_ATTACHMENT_COMMANDS,
  TEXT_CHUNKED_COMMANDS,
  TEXT_COMMANDS,
  TEXT_RECOVERY_COMMANDS,
} from "./protectedTextTypes.ts";

const FILE =
  process.env.PROTECTED_SEAM_TS || new URL("./e2ee.ts", import.meta.url);
const SRC = readFileSync(FILE, "utf8");

/**
 * sha256 of the transport region (`interface NativeTransport` up to
 * `function resumeRecordStorage`).
 *
 * W4 pinned it to origin/main 1dcdd1b4 (f1d615df...; before that the W4a
 * checkpoint 4363b406 value f34aa475...) and never edited it. S7 (plan D9,
 * PA-7) edits it ON PURPOSE, and this is the S7 lane C3 region (e2ee.ts
 * sha256 3b5b1b3c...). Against f1d615df... it only ADDS lines:
 * - `SlogaShellGlobal.e2ee.protectedText?: number` (the Electron D8 flag);
 * - the `E2eeCapacitorPlugin` entries `textSeatListSign`,
 *   `textOwnerConfirmChange`, `textOwnerHandoverSign` and `textCapability`;
 * - the 3 dialog routes in `CapacitorTransport.invoke` (S5 below);
 * - `CapacitorTransport.textCapability()` (the Android probe).
 * Any other change to the region is still a defect. Re-pin it only from a
 * reviewed change that states its reason here, or from main once S7 lands.
 *
 * Re-verified on the S7 x W4-final merge (S7 checkpoint 2c1b064c + W4
 * 19b5a693, which carries main v0.70.0): the value is unchanged, because
 * neither W4's S1-final fixes (0cdb58ce, 19b5a693) nor main touch the
 * region (W4's own region is still f1d615df...), so the merged region is
 * exactly the S7 one.
 *
 * Re-pinned on the S7 re-land over main v0.71.0 (S7 665b1ee8 + main
 * 4b9de141): main's add-device changed the region on its own
 * (e8145d68...: the `splitBegin` plugin entry and its `CapacitorTransport`
 * route, the restore-dialog `RestoreReport` docs, `SPLIT_COMMIT_ATTEMPTS`
 * and `isMissingCommandError`). The merged region is exactly the union of
 * that and the S7 additions above, nothing else.
 *
 * Re-pinned for protected channels S2 (lane L0T, W4-0; was 88e76b2a...):
 * the region gains exactly the `textAuthoritySign` plugin entry, its
 * `CapacitorTransport.invoke` dialog route (the S5 pattern above) and one
 * comment line beside each (S2 value 2817d5fc...).
 *
 * iOS call E2EE phase 2 (feat/ios-call-e2ee) edits the region on purpose
 * too: `CapacitorTransport.keyPushAvailable` answers for iOS (plan D6) and
 * `#rethrow` maps a call-plane `protector_locked` to a typed error (D10)
 * (main be9c013c value 8814ad34...).
 *
 * Re-pinned on the S2 re-merge over main be9c013c (2026-11-21): the merged
 * region is byte-identical to `git merge-file` of (S2 43d293c3, base
 * 68653961, main be9c013c), i.e. the union of the two changes above and
 * nothing else.
 *
 * Re-pinned for the desktop backup refresh, which edits the region on
 * purpose: `NativeTransport.refreshesBackup` and one
 * `readonly refreshesBackup = shellRefreshesBackup({...})` member in each of
 * TauriTransport, ElectronTransport and CapacitorTransport. Against the
 * 099e8c89 region (8814ad34...) it only ADDS those lines.
 *
 * Re-pinned when Tauri was taken out of the backup refresh (M3 final audit
 * B: its backup commands are sync and block the main thread): only the
 * `NativeTransport.refreshesBackup` doc comment changed, to say so.
 * (main 6b7ad149 value dd95a025...).
 *
 * Re-pinned on the S2 re-merge over main 6b7ad149 (2026-11-23): the merged
 * region is byte-identical to `git merge-file` of (S2 merge 2876a0db, base
 * fb158977, main 6b7ad149), i.e. the S2 value above (c38661cf...) plus the
 * backup refresh lines, nothing else.
 *
 * Re-pinned on the v0.73 batch merge of feat/e2ee-only-tauri-refresh (Tauri
 * back in the backup refresh, sloga-desktop feat/tauri-backup-async): the
 * region is the value above plus only that branch's
 * `NativeTransport.refreshesBackup` doc comment change.
 *
 * Re-pinned for timed and deletable encrypted messages
 * (feat/e2ee-ephemeral, lane fe1; was 26d574ea...): the region gains exactly
 * the `NativeTransport.subscribeMessagesRemoved` member, its one method in
 * each of TauriTransport, ElectronTransport and CapacitorTransport, and the
 * `E2eeCapacitorPlugin.addListener("e2ee-messages-removed")` overload. Only
 * added lines (`diff` against main 474800c1 removes none).
 *
 * Re-pinned for protected channels S3 (lane F1e), on purpose, for the
 * channel files. On top of that the region gains exactly:
 * - `NativeTransport.protectedAttachmentUpload?` / `...Fetch?` (Android);
 * - two raw-body arms in `ElectronTransport.invoke` (`_prepare`, `_store`);
 * - the same two plugin entries in `E2eeCapacitorPlugin`;
 * - `CapacitorTransport.protectedAttachmentUpload` / `...Fetch`, each refused
 *   off Android before the plugin is named.
 * The value is that of the merge of S3 (c325e81d...) over main 85e956f6
 * (04b005b3...): git merged the region by itself, with no conflict in it.
 *
 * Re-pinned for Phase 4 renderer R1 (wave-4 integration over frontend
 * dfec3c66, whose region is d5a412ea...), on purpose, for the chunked file
 * transfers. Against d5a412ea... it only ADDS lines (183, in 7 hunks):
 * - `NativeTransport`: the 8 optional Android-only chunked methods and
 *   `subscribeAttachmentProgress`;
 * - `subscribeAttachmentProgress` in the Tauri, Electron and Capacitor
 *   transports, each a listener on `e2ee-attachment-progress`;
 * - the same 8 entries, and an `addListener` overload for that event, in
 *   `E2eeCapacitorPlugin`;
 * - `CapacitorTransport`'s 8 wrappers, each refused off Android before the
 *   plugin is named (pinned whole by `e2eeChunked.scan.test.ts` and by the
 *   iOS gate's ANDROID_ONLY_PLUGIN_METHODS);
 * - R1 W4F: the Capacitor progress unsubscribe swallows a failed
 *   `handle.remove()` (`.catch(() => {})`), the region's only change since
 *   a8bdc5bd.
 * The 3 channel ones are reached only through `#protectedChunkedInvoke`
 * (S14). Any other change to the region is still a defect.
 *
 * Re-pinned for P4 send (wave 6 lane R-B, large encrypted DM sends), on
 * purpose: the stream push carries bytes, which each shell takes its own
 * way. Against 530dc066... (main a95b8d92) it only ADDS lines (71, in 4
 * hunks; `diff` removes none):
 * - `ElectronTransport.invoke`: an `e2ee_attachment_stream_push` raw-body
 *   arm, `{localId, offset, body}` (the shell's typed + binary row);
 * - `E2eeCapacitorPlugin`: the 12 Android large-send methods (Android
 *   lane KA's names, `attachmentUploadLarge` for the upload);
 * - `CapacitorTransport.invoke`: the push turned into `{localId, offset,
 *   plaintextBase64}` before the raw-body arm, which is unchanged;
 * - `CapacitorTransport.invoke`: on Android only, those 12 commands go to
 *   their own methods (`androidLargeSendMethod`, outside the region).
 * The table, `pushOffset` and the send logic itself sit outside it.
 *
 * Re-pinned for owner recovery, on purpose. Against ef0b5baa... (main
 * afac1803) it only ADDS code (`diff` removes one comment line, reworded):
 * - `E2eeCapacitorPlugin.textSeatListRecoverCommit`;
 * - `CapacitorTransport.invoke`: its dialog route, the S5 pattern above.
 *
 * Re-pinned for Protected servers, on purpose. Against 0a6625cf... it only
 * ADDS code (`diff` removes one comment line, reworded):
 * - `E2eeCapacitorPlugin.textServerOwnerConfirm` and `.textServerSeatsSign`;
 * - `CapacitorTransport.invoke`: their two dialog routes, the same pattern.
 *
 * Re-pinned for the Linux app, on purpose. Against 5f3d5787... one line
 * changes: `ElectronTransport.invoke` passes `plainCopy(args)` (and a comment
 * says why), since the context bridge refuses a store's proxies
 * (`plainArgs.test.ts`).
 */
const TRANSPORT_REGION_SHA256 =
  "f47d12af2519ad012ebcc434813f3ddec0b4a8f2d2b9c066724a1bedd6b08429";

/**
 * S7 D9 / PA-7: the text commands Android signs only after a tap on a native
 * dialog, each routed by `CapacitorTransport.invoke` to its own
 * `E2eeCapacitorPlugin` method (the `enableGroup` pattern, lanes C3 / C12).
 * They are the only text-command literals S5 allows outside `textInvoke`.
 */
const CAPACITOR_DIALOG_ROUTES: Readonly<Record<string, string>> = {
  e2ee_text_seat_list_sign: "textSeatListSign",
  e2ee_text_owner_confirm_change: "textOwnerConfirmChange",
  e2ee_text_owner_handover_sign: "textOwnerHandoverSign",
  // S2: the channel authority (lane L0T).
  e2ee_text_authority_sign: "textAuthoritySign",
};

/**
 * A text command literal. The file commands are S14's, the owner recovery
 * commands S16's and the server commands S17's: each has its own list,
 * dispatch and exact sites.
 */
const TEXT_LIT =
  /"e2ee_text_(?!attachment_|seat_list_recover_|recovery_|server_)\w+"|"e2ee_mls_group_kind"/g;

/** The one recovery command `CapacitorTransport.invoke` names (S16). */
const CAPACITOR_RECOVERY_SITES = 1;

/** The Protected server commands with a dialog on Android (S17). */
const CAPACITOR_SERVER_ROUTES: Readonly<Record<string, string>> = {
  e2ee_text_server_owner_confirm: "textServerOwnerConfirm",
  e2ee_text_server_seats_sign: "textServerSeatsSign",
};

/**
 * `#encryptedIds.add(` call sites at 4363b406 and at origin/main 1dcdd1b4;
 * the seam adds none.
 */
const ENCRYPTED_IDS_ADD_SITES = 2;

/**
 * `#mlsBuffer.clear()` sites at 4363b406 (plan D4) and at origin/main
 * 1dcdd1b4.
 */
const MLS_BUFFER_CLEAR_SITES = 4;

// ---- Source helpers ---------------------------------------------------------

/**
 * Index just past the `}` matching the `{` at `open`, skipping strings,
 * template literals and comments (good enough for this file's style).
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

/** The body (braces included) of the class member declared by `head`. */
function member(src: string, head: RegExp): string {
  const m = head.exec(src);
  assert.ok(m, `member not found: ${head}`);
  // The body brace: the first "{" after the closing ")" of the parameters
  // (and after any return type).
  let i = m.index + m[0].length;
  let parens = count(m[0], "(") - count(m[0], ")");
  for (; i < src.length; i++) {
    if (src[i] === "(") parens++;
    if (src[i] === ")") parens--;
    if (src[i] === "{" && parens === 0) break;
  }
  return src.slice(i, matchBrace(src, i));
}

function count(hay: string, needle: string): number {
  return hay.split(needle).length - 1;
}

/** Strip `//` and block comments (strings kept) for statement checks. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

const BEGIN = "// BEGIN protected seam";
const END = "// END protected seam";

function seamBlock(): string {
  const b = SRC.indexOf(BEGIN);
  const e = SRC.indexOf(END);
  assert.ok(b >= 0 && e > b, "S1: BEGIN/END protected seam markers present");
  return SRC.slice(b, e);
}

/** The seam block without comments (code only). */
function seamCode(): string {
  return stripComments(seamBlock());
}

function caseSegment(body: string, label: string): string {
  const start = body.indexOf(label);
  assert.ok(start >= 0, `case not found: ${label}`);
  const next = body.indexOf('\n      case "', start + label.length);
  return body.slice(start, next < 0 ? body.length : next);
}

// ---- S1 placement -----------------------------------------------------------

test("S1: the seam block sits right after mlsClaimKeyPackage, before mlsCreateGroup", () => {
  const claim = SRC.indexOf("\n  mlsClaimKeyPackage(");
  const create = SRC.indexOf("\n  mlsCreateGroup(");
  assert.ok(claim >= 0 && create > claim, "anchors present");
  const claimEnd = matchBrace(SRC, SRC.indexOf("{", SRC.indexOf(")", claim)));
  const b = SRC.indexOf(BEGIN);
  const e = SRC.indexOf(END);
  assert.ok(b > claimEnd && e > b && e < create, "block between the anchors");
  // Nothing but the block's banner between mlsClaimKeyPackage and BEGIN.
  const gap = SRC.slice(claimEnd, b);
  assert.match(gap, /^\s*\/\/ =+\s*$/, "block starts right after the claim");
});

test("S1: every seam member is declared inside the block", () => {
  const block = seamBlock();
  const outside = SRC.replace(block, "");
  const decl =
    /^ {2}(?:readonly |static |async |get )*(#pt\w+|#protected\w+|#textInvoke|textApi|protectedTextCapable|protectedFlag|protectedOpen|protectedClose|seatsSnapshot|disposeProtected|setProtectedOutboxKeys|handleProtectedSend|onProtectedMessage|decryptProtectedHistory|onProtectedFlagStripped|onChannelProtected|protectedChannels|protectedViews|protectedTimelineMarkers|protectedToast|protectedUi|protectedAttachmentsAvailable|prepareProtectedAttachments|uploadProtectedAttachment|checkProtectedBudget|releaseProtectedAttachments|fetchProtectedAttachment|exportProtectedAttachment|protectedAttachmentUrl|protectedFetchAllowed|cancelProtectedSend)\b(?=\s*[(<=:])/gm;
  const inBlock = [...block.matchAll(decl)].map((m) => m[1]);
  const elsewhere = [...outside.matchAll(decl)].map((m) => m[1]);
  assert.deepEqual(elsewhere, [], "no seam member outside the block");
  for (const name of [
    "#ptIndex",
    "#ptPreIndex",
    "#textInvoke",
    "textApi",
    "protectedTextCapable",
    "#protectedOnReady",
    "#protectedRouteEnvelope",
    "#protectedRouteJoinRequest",
    "handleProtectedSend",
    "onChannelProtected",
    "#protectedAttachmentInvoke",
    "#protectedAttachmentDispatch",
    "prepareProtectedAttachments",
    "uploadProtectedAttachment",
    "fetchProtectedAttachment",
    "protectedAttachmentUrl",
    "#protectedShieldState",
    "#protectedRequireAttach",
    "protectedFetchAllowed",
    "cancelProtectedSend",
    "#protectedRereadFlag",
  ]) {
    assert.ok(inBlock.includes(name), `declared in the block: ${name}`);
  }
});

// ---- S2 routing before the call path ----------------------------------------

test("S2: routeMls runs before #deliverMlsEnvelope / #mlsSink in all three arms", () => {
  const onEvent = member(SRC, /\n {2}onEvent\(event: E2EEServerEvent\): void /);
  // E2EEMessage (mailbox drain) and MlsCommit|MlsWelcome|MlsCtl: the call
  // delivery is reached only when the route answered "call".
  const guarded =
    /if \(\s*sinkEvent &&\s*this\.#protectedRouteEnvelope\([^;{}]*\)\s*===\s*"call"\s*\) \{\s*this\.#deliverMlsEnvelope\(sinkEvent\);\s*\}/;
  // (`case "MlsCommit":` and `case "MlsWelcome":` fall through to the
  // `case "MlsCtl"` body.)
  for (const label of ['case "E2EEMessage"', 'case "MlsCtl"']) {
    const seg = caseSegment(onEvent, label);
    assert.match(seg, guarded, `${label}: delivery guarded by the route`);
    assert.equal(count(seg, "#deliverMlsEnvelope("), 1, `${label}: one call`);
    assert.ok(
      seg.indexOf("#protectedRouteEnvelope(") <
        seg.indexOf("#deliverMlsEnvelope("),
      `${label}: routed first`,
    );
  }
  // MlsJoinRequested: routed first, the call sink only on "call".
  const join = caseSegment(onEvent, 'case "MlsJoinRequested"');
  assert.match(
    join,
    /if \(this\.#protectedRouteJoinRequest\(request, rejoin\) !== "call"\) \{\s*break;\s*\}\s*this\.#mlsSink\?\.\(/,
    "join request: routed before the call sink",
  );
  assert.equal(count(join, "#mlsSink"), 1, "join request: one sink call");
  // No other call-path delivery anywhere in onEvent.
  assert.equal(count(onEvent, "#deliverMlsEnvelope("), 2);
  assert.equal(count(onEvent, "#mlsSink"), 1);
});

test("S2: both route helpers evaluate routeMls; a ctl never reaches text", () => {
  const env = member(SRC, /\n {2}#protectedRouteEnvelope\(/);
  const ctl = env.indexOf('"mls_ctl"');
  const route = env.indexOf("routeMls(");
  assert.ok(ctl >= 0 && route > ctl, "ctl short-circuit precedes routeMls");
  assert.match(
    env.slice(0, route),
    /if \(contentType === "mls_ctl" \|\| event\.content_type === "mls_ctl"\) \{\s*return "call";\s*\}/,
    "a ctl (either type source) goes to the call path",
  );
  assert.match(env, /kind: "envelope"/);
  const text = env.indexOf('case "text"');
  assert.ok(text > route, "text arm present");
  assert.equal(count(env, "textSinkEnvelope("), 1);
  assert.ok(env.indexOf("textSinkEnvelope(") > text, "builder only for text");
  assert.equal(count(env, ".onEnvelope("), 1);
  assert.match(env, /case "pre_index_hold":\s*this\.#ptPreIndex\.push\(/);

  const join = member(SRC, /\n {2}#protectedRouteJoinRequest\(/);
  assert.match(join, /routeMls\(\{[\s\S]*kind: "join_request"/);
  assert.match(join, /recipientDeviceId: null/);
  assert.doesNotMatch(join, /#ptPreIndex/, "join requests are never held");
});

// ---- S3 pre-index buffer cleared with #mlsBuffer ------------------------------

test("S3: the pre-index buffer is cleared at every #mlsBuffer.clear() site", () => {
  const clears = [...SRC.matchAll(/this\.#mlsBuffer\.clear\(\);/g)];
  assert.equal(clears.length, MLS_BUFFER_CLEAR_SITES, "four clear sites");
  for (const m of clears) {
    const after = SRC.slice(m.index! + m[0].length, m.index! + 200);
    assert.match(
      after,
      /^\s*this\.#ptPreIndex\.clear\(\);/,
      `pre-index cleared right after the clear at offset ${m.index}`,
    );
  }
  // Nowhere else drains or clears it except the flush.
  assert.equal(count(SRC, "#ptPreIndex.clear()"), MLS_BUFFER_CLEAR_SITES);
  assert.equal(count(SRC, "#ptPreIndex.drain()"), 1);
});

// ---- S4 #encryptedIds untouched --------------------------------------------

test("S4: protected ids never enter #encryptedIds", () => {
  const block = seamCode();
  assert.equal(count(block, "#encryptedIds"), 0, "no #encryptedIds in seam");
  for (const t of ["trustEncryptedId", "adoptTrustedRow", "#seedOnly"]) {
    assert.equal(count(block, t), 0, `no ${t} in seam`);
  }
  assert.equal(
    count(SRC, "#encryptedIds.add("),
    ENCRYPTED_IDS_ADD_SITES,
    "no new #encryptedIds.add site",
  );
});

// ---- S5 textInvoke ------------------------------------------------------------

test("S5: textInvoke is allow-listed and refuses unless protectedTextCapable()", () => {
  const body = stripComments(member(SRC, /\n {2}#textInvoke</));
  const allow = body.indexOf("TEXT_COMMANDS");
  const guard = body.indexOf("if (!this.protectedTextCapable())");
  // S1-final A-1: the native call moved into `#protectedTextDispatch`, which
  // only textInvoke calls (wrapped in the store-owner escalation).
  const call = body.indexOf("this.#protectedTextDispatch(cmd, args)");
  assert.equal(count(body, "this.#invoke"), 0, "no direct #invoke here");
  assert.equal(
    count(SRC, "this.#protectedTextDispatch("),
    1,
    "the dispatch has one caller: textInvoke",
  );
  assert.ok(allow >= 0, "allow-list checked");
  assert.ok(guard >= 0, "capability checked");
  assert.ok(call > guard && call > allow, "native reached only after both");
  assert.match(
    body.slice(guard),
    /^if \(!this\.protectedTextCapable\(\)\) \{\s*return Promise\.reject\(/,
    "not capable → rejected",
  );
  // The port's invoke is textInvoke; no text command literal elsewhere.
  const port = member(SRC, /\n {2}#protectedPort\(/);
  assert.match(
    port,
    /invoke: <C extends TextCommand>\([^)]*\) =>\s*this\.#textInvoke\(cmd, args\)/,
  );
  // W4d L-IOSGATE: the names are literals now (iOS gate G6-fe-dynamic), but
  // only inside textInvoke's dispatch: each one is a case label plus its own
  // #invoke.
  // S7 D9 / PA-7 amendment (was: zero literals outside the dispatch): Android
  // shows the 3 dialog commands' prompts from dedicated plugin methods, so
  // `CapacitorTransport.invoke` names exactly those (S5 test below). They
  // are reached only through the dispatch's own arms (`this.#invoke`).
  const textLit = TEXT_LIT;
  const raw = member(SRC, /\n {2}#protectedTextDispatch</);
  assert.ok(SRC.includes(raw), "dispatch lifted verbatim");
  assert.equal(
    [...SRC.replace(raw, "").matchAll(textLit)].filter(
      (m) => !Object.hasOwn(CAPACITOR_DIALOG_ROUTES, m[0].slice(1, -1)),
    ).length,
    0,
    "no text command named outside the dispatch but a Capacitor dialog route",
  );
  const dispatch = stripComments(raw);
  assert.equal(
    [...dispatch.matchAll(textLit)].length,
    2 * TEXT_COMMANDS.length,
    "one case label and one #invoke per text command, nothing else",
  );
  for (const name of TEXT_COMMANDS) {
    assert.equal(
      count(
        dispatch,
        `case "${name}":\n        return this.#invoke<Out>("${name}", a);`,
      ),
      1,
      `${name} has exactly one arm, invoking its own name`,
    );
  }
  assert.equal(count(dispatch, "this.#invoke"), TEXT_COMMANDS.length);
  assert.match(
    dispatch,
    /default: \{\s*const _exhaustive: never = command;\s*return Promise\.reject\(\{ source: "client", reason: "not_allowed" \}\);\s*\}/,
    "the default is a never check that refuses",
  );
});

test("S5 (S7 D9): outside textInvoke's dispatch, only CapacitorTransport.invoke names a text command, as a dialog route", () => {
  const textLit = TEXT_LIT;
  // S1-final A-1 moved the literal arms into `#protectedTextDispatch`.
  const raw = member(SRC, /\n {2}#protectedTextDispatch</);
  const tiAt = SRC.indexOf(raw);
  assert.ok(tiAt >= 0 && SRC.indexOf(raw, tiAt + 1) < 0, "one dispatch");
  const capInvoke = member(
    member(SRC, /\nclass CapacitorTransport implements NativeTransport /),
    /\n {2}async invoke<T>\(/,
  );
  const capAt = SRC.indexOf(capInvoke);
  assert.ok(capAt >= 0 && SRC.indexOf(capInvoke, capAt + 1) < 0);
  const outside = [...SRC.matchAll(textLit)].filter(
    (m) => m.index! < tiAt || m.index! >= tiAt + raw.length,
  );
  for (const m of outside) {
    const name = m[0].slice(1, -1);
    assert.ok(
      Object.hasOwn(CAPACITOR_DIALOG_ROUTES, name),
      `${name} named outside the dispatch (offset ${m.index}): only a dialog command may be`,
    );
    assert.ok(
      m.index! > capAt && m.index! < capAt + capInvoke.length,
      `${name} named outside CapacitorTransport.invoke (offset ${m.index})`,
    );
  }
  for (const [name, method] of Object.entries(CAPACITOR_DIALOG_ROUTES)) {
    assert.ok(
      (TEXT_COMMANDS as readonly string[]).includes(name),
      `${name} is a text command`,
    );
    const named = outside.filter((m) => m[0] === `"${name}"`).length;
    assert.ok(named <= 1, `${name}: at most one route`);
    // Present or absent (C3's wiring scan and S6 pin presence), every
    // literal is the route to its OWN method, args passed as-is.
    const route = new RegExp(
      String.raw`if \(command === "${name}"\) \{\s*const \{ json \} = await this\.#plugin\.${method}\(\s*\(args as Record<string, unknown>\) \?\? \{\},\s*\);\s*return JSON\.parse\(json\) as T;\s*\}`,
      "g",
    );
    assert.equal(
      [...capInvoke.matchAll(route)].length,
      named,
      `${name}: each literal is a route to this.#plugin.${method}`,
    );
  }
  // No prefix or pattern dispatch of text commands in the transport.
  assert.equal(
    count(stripComments(capInvoke), "e2ee_text_"),
    outside.length +
      CAPACITOR_RECOVERY_SITES +
      Object.keys(CAPACITOR_SERVER_ROUTES).length,
    "CapacitorTransport.invoke names e2ee_text_ only in the routes",
  );
  assert.equal(count(stripComments(capInvoke), "e2ee_mls_group_kind"), 0);
});

test("S5 (S7 D9): #protectedStructural is structuralState over the bridge's facts, popout/overlay included", () => {
  const norm = (s: string) => stripComments(s).replace(/\s+/g, " ").trim();
  const structural = member(SRC, /\n {2}#protectedStructural\(\): boolean /);
  assert.equal(
    norm(structural),
    "{ return this.#protectedPlatformState().structural; }",
  );
  const state = member(
    SRC,
    /\n {2}#protectedPlatformState\(\): \{ structural: boolean; hold: boolean \} /,
  );
  assert.equal(
    norm(state),
    "{ return structuralState(this.#protectedPlatformInput()); }",
  );
  const input = stripComments(
    member(SRC, /\n {2}#protectedPlatformInput\(\): StructuralInput /),
  );
  // W4's `!IS_POPOUT_WINDOW && !IS_OVERLAY_WINDOW`, now C4 inputs.
  assert.match(input, /\n\s*popout: IS_POPOUT_WINDOW,\n/);
  assert.match(input, /\n\s*overlay: IS_OVERLAY_WINDOW,\n/);
  assert.match(input, /const transport = this\.#protectedTransportKind\(\);/);
  assert.match(input, /return \{\s*transport,\n/);
  const kind = stripComments(
    member(SRC, /\n {2}#protectedTransportKind\(\): ShellTransportKind /),
  );
  // W4's `this.#transport instanceof TauriTransport`, now the "tauri" kind.
  assert.match(
    kind,
    /^\{\s*const transport = this\.#transport;\s*if \(transport instanceof TauriTransport\) return "tauri";/,
  );
  assert.match(
    kind,
    /if \(transport instanceof ElectronTransport\) return "electron";/,
  );
  assert.match(
    kind,
    /if \(\s*transport instanceof CapacitorTransport &&\s*Capacitor\.isNativePlatform\(\)\s*\)\s*return "capacitor";/,
  );
  assert.match(kind, /return "web";\s*\}$/, "anything else is web (closed)");
  for (const [label, body] of [
    ["structural", structural],
    ["state", state],
    ["input", input],
    ["kind", kind],
  ]) {
    assert.doesNotMatch(body, /status/, `${label}: no status terms`);
  }
  assert.match(
    SRC,
    /^import \{ IS_OVERLAY_WINDOW, IS_POPOUT_WINDOW \} from "\.\/popout";$/m,
  );
  assert.match(
    SRC,
    /\n {2}structuralState,\n[\s\S]*?\} from "\.\/protectedPlatform";/,
    "C4's structuralState, imported",
  );
  assert.equal(count(SRC, "function structuralState"), 0, "not redefined");
  // And C4 closes a popout or overlay on every transport, whatever else.
  const open: StructuralInput[] = (
    ["tauri", "electron", "capacitor", "web"] as ShellTransportKind[]
  ).map((transport) => ({
    transport,
    platform: transport === "capacitor" ? "android" : "",
    electronProtocol: TEXT_PROTOCOL,
    androidProbe: {
      state: "ok",
      value: { protocol: TEXT_PROTOCOL, listenerBridge: true },
    },
    popout: false,
    overlay: false,
    flag: "on",
  }));
  for (const i of open) {
    for (const over of [{ popout: true }, { overlay: true }]) {
      assert.deepEqual(
        structuralState({ ...i, ...over }),
        { structural: false, hold: false },
        `${i.transport} ${JSON.stringify(over)}`,
      );
    }
  }
});

test("S5: protectedTextCapable ANDs every W4 term with C4's hold and storeOwnerAllows (D3, S7 D9)", () => {
  const capable = stripComments(
    member(SRC, /\n {2}protectedTextCapable\(\): boolean /),
  );
  assert.match(capable, /const status = this\.status\.get\("state"\);/);
  assert.match(capable, /const userId = this\.#client\.user\?\.id \?\? null;/);
  const ret = /return \(([\s\S]*)\);\s*\}$/.exec(capable);
  assert.ok(ret, "one parenthesised return");
  const expr = ret[1];
  assert.doesNotMatch(expr, /\|\||\?\?|\?\s/, "a pure conjunction");
  assert.doesNotMatch(expr, /\breturn\b/);
  const terms = expr
    .split("&&")
    .map((t) =>
      t.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/,? \)/g, ")").trim(),
    );
  for (const term of [
    // W4 D3
    "this.#protectedStructural()",
    "status?.enabled === true",
    "!!status.device_id",
    '!this.storeOwnedByAnotherAccount.has("state")',
    '!this.deviceOwnedElsewhere.has("state")',
    "!this.#storeOwnerUnread", // S1-final A-1
    // S7 D9: a pending probe / unknown flag reaches no native text command
    "!this.#protectedPlatformState().hold",
    // S7 Step 0 fold 1 (A8): a signed-in user and C4's store-owner rule
    "!!userId",
    "storeOwnerAllows(this.#protectedTransportKind(), this.#ptStoreOwner, userId)",
  ]) {
    assert.ok(terms.includes(term), `capable ANDs ${term}`);
  }
  assert.match(
    SRC,
    /\n {2}storeOwnerAllows,\n[\s\S]*?\} from "\.\/protectedPlatform";/,
    "C4's storeOwnerAllows, imported",
  );
  assert.equal(count(SRC, "function storeOwnerAllows"), 0, "not redefined");
});

// ---- S6 transports untouched ----------------------------------------------------

test("S6: NativeTransport and the transport classes carry only the S7, S3 and R1 additions", () => {
  const start = SRC.indexOf("interface NativeTransport {");
  const end = SRC.indexOf("function resumeRecordStorage");
  assert.ok(start >= 0 && end > start, "transport region present");
  const sha = createHash("sha256").update(SRC.slice(start, end)).digest("hex");
  assert.equal(
    sha,
    TRANSPORT_REGION_SHA256,
    "transport region byte-identical to the pinned S7 + add-device + S3 + R1 region",
  );
});

// ---- S7 markReady on every #onReady ---------------------------------------------

test("S7: #onReady always ends in #protectedOnReady (finally, unconditional)", () => {
  const onReady = member(SRC, /\n {2}async #onReady\(\): Promise<void> /);
  const fin = onReady.lastIndexOf("finally {");
  assert.ok(fin >= 0, "#onReady has a finally");
  const finBody = stripComments(
    onReady.slice(fin + 8, matchBrace(onReady, fin + 8)),
  );
  // FE-M1 (F1 fix round): a connect also re-reads the flag, after the ready
  // step, bounded inside `#protectedRereadFlag` (S15). Nothing else.
  assert.match(
    finBody,
    /^\{\s*void this\.#protectedOnReady\(\)\.then\(\(\) => this\.#protectedRereadFlag\(\)\);\s*\}$/,
    "the finally only (and always) runs the seam's ready step",
  );
});

test("S7: markReady() runs in a finally, unconditionally, after seeding", () => {
  const body = member(SRC, /\n {2}async #protectedOnReady\(\): Promise<void> /);
  const tryAt = body.indexOf("try {");
  const fin = body.lastIndexOf("finally {");
  assert.ok(tryAt >= 0 && fin > tryAt, "try/finally present");
  const tryBody = body.slice(tryAt, fin);
  assert.match(tryBody, /await Promise\.allSettled\(/, "seeding awaited");
  assert.ok(
    tryBody.indexOf("Promise.allSettled") <
      tryBody.indexOf("#protectedBootManager()"), // F4: the gated build
    "seeded before the manager is built",
  );
  const finBody = stripComments(body.slice(fin + 8, matchBrace(body, fin + 8)));
  assert.match(
    finBody,
    /^\{\s*this\.#ptIndex\.markReady\(\);\s*this\.#protectedFlushPreIndex\(\);\s*\}$/,
    "markReady is the first statement of the finally, under no condition",
  );
  assert.equal(count(SRC, ".markReady()"), 1, "markReady called exactly once");
});

// ---- S8 the rest of the binding notes ---------------------------------------------

test("S8: the manager is built only once status.device_id is known (and capable)", () => {
  const key = member(SRC, /\n {2}#protectedManagerKeyNow\(\)/);
  assert.match(key, /this\.protectedTextCapable\(\)/);
  assert.match(key, /device_id/);
  const ensure = stripComments(
    member(SRC, /\n {2}#protectedEnsureManager\(\): void /),
  );
  assert.match(
    ensure,
    /if \(!key \|\| !userId \|\| !deviceId\) return;[\s\S]*new ProtectedTextManager\(/,
  );
  // S2 F3: the owner flows also read / discard the stored seat publish;
  // F5: and hand the owner key over (S2-D42); FX-R: and publish the
  // recovery list as a stored publish; S4: and carry the history toggle
  // and the wipe (without them the manager answers `history_unavailable`).
  assert.match(
    ensure,
    /owner: \{\s*protect,\s*setSeats,\s*signOwnerDevices,\s*moveOwnerKey,\s*pendingSeats,\s*cancelPendingSeats,\s*recoverOwnership,\s*setHistory,\s*wipeHistory,\s*recovery: recoveryFlows,\s*\}/,
  );
  assert.match(
    ensure,
    /messages: \{ encryptAndSend, decryptRow, markerForError \}/,
  );
});

test("S2 F3: pendingSeats / cancelPendingSeats are bridge pass-throughs to the current manager, inside the block", () => {
  const block = seamBlock();
  const pending = stripComments(
    member(block, /\n {2}pendingSeats\(channelId: string\)/),
  );
  assert.match(pending, /void this\.protectedChannels\.get\(channelId\);/);
  assert.match(
    pending,
    /return this\.#ptManager\?\.pendingSeats\(channelId\) \?\? null;/,
  );
  const cancel = stripComments(
    member(block, /\n {2}async cancelPendingSeats\(channelId: string\)/),
  );
  assert.match(
    cancel,
    /^\{\s*const manager = await this\.#protectedManagerFor\(channelId\);\s*return manager\.cancelPendingSeats\(channelId\);\s*\}$/,
  );
});

test("S2 retryNow: a bridge pass-through to the current manager, inside the block, never the open set", () => {
  const block = seamBlock();
  const body = stripComments(
    member(block, /\n {2}retryNow\(channelId: string\): void /),
  );
  assert.match(body, /^\{\s*this\.#ptManager\?\.retryNow\(channelId\);\s*\}$/);
  // a retry never joins the open lifecycle (no 60 s loop) nor builds a
  // manager
  assert.doesNotMatch(body, /#ptOpen|protectedOpen|#protectedEnsureManager/);
  assert.equal(count(SRC, "\n  retryNow(channelId: string): void {"), 1);
});

test("S2 F5: moveOwnerKey is a bridge pass-through to the current manager, inside the block, with the channel and the target as given", () => {
  const block = seamBlock();
  const body = stripComments(
    member(
      block,
      /\n {2}async moveOwnerKey\(channelId: string, toDeviceId: string\)/,
    ),
  );
  assert.match(
    body,
    /^\{\s*const manager = await this\.#protectedManagerFor\(channelId\);\s*return manager\.moveOwnerKey\(channelId, toDeviceId\);\s*\}$/,
  );
  assert.equal(count(SRC, "\n  async moveOwnerKey("), 1);
});

test("S8: port.sleep rejects on the manager's lifetime; dispose aborts it", () => {
  const port = member(SRC, /\n {2}#protectedPort\(/);
  assert.match(port, /if \(signal\.aborted \|\| life\.aborted\) \{\s*reject\(/);
  assert.match(port, /life\.addEventListener\("abort", onAbort/);
  const dispose = member(SRC, /\n {2}#protectedDispose\(\): void /);
  assert.match(dispose, /this\.#ptLife\?\.abort\(\);/);
  assert.match(dispose, /manager\.dispose\(\);/);
  // Dispose on the wipe (disable) and both ownership paths.
  assert.equal(count(SRC, 'await this.#invoke("e2ee_wipe");'), 1);
  assert.match(
    SRC,
    /await this\.#invoke\("e2ee_wipe"\);[\s\S]*?this\.#mlsBuffer\.clear\(\);\s*this\.#ptPreIndex\.clear\(\);\s*this\.#protectedDispose\(\);/,
    "disable (wipe) disposes the manager",
  );
  assert.match(
    member(SRC, /\n {2}#raiseStoreOwnedByAnotherAccount\(\): void /),
    /this\.#protectedDispose\(\);/,
  );
  assert.match(
    member(SRC, /\n {2}#noteDevicePresence\(/),
    /this\.#protectedDispose\(\);/,
  );
});

test("F-R8: the port hands the manager's own-listing request (force, want) to the bridge's OwnListingCache, which a dispose clears", () => {
  const port = stripComments(member(SRC, /\n {2}#protectedPort\(/));
  assert.match(
    port,
    /ownDeviceListing: \(request\) => this\.#protectedOwnListing\(request\),/,
  );
  // Its return type holds a brace, so the method is matched whole here.
  assert.match(
    stripComments(SRC),
    /\n {2}#protectedOwnListing\(\s*request\?: OwnListingRequest,\s*\): Promise<\{ hash: string; listing: unknown\[\] \}> \{\s*return this\.#ptOwnListing\.get\(async \(\) => \{[\s\S]*?\n {4}\}, request\);\n {2}\}\n/,
  );
  assert.match(
    stripComments(SRC),
    /readonly #ptOwnListing = new OwnListingCache\(\s*\(\) => Date\.now\(\),\s*\(\) => this\.#ptLife,\s*\);/,
  );
  assert.match(
    member(SRC, /\n {2}#protectedDispose\(\): void /),
    /this\.#ptOwnListing\.clear\(\);/,
  );
});

test("S8: onChannelProtected is deduped per manager; seeding is allSettled", () => {
  const fwd = member(
    SRC,
    /\n {2}#protectedForward\(channelId: string\): void /,
  );
  assert.match(fwd, /this\.#ptForwarded\.has\(channelId\)\) return;/);
  assert.match(
    member(SRC, /\n {2}onChannelProtected\(channelId: string\): void /),
    /this\.#protectedForward\(channelId\)/,
  );
});

test("S8 (W4d F#9, iOS G7): the text manager starts at each prepublish caller, not inside it", () => {
  // F#9: a shell whose call-plane media predicate is false still starts its
  // protected text plane, so the start cannot sit behind the prepublish's
  // platform gate; G7 needs that gate to stay the prepublish's first
  // statement, so the start lives at the callers.
  const pre = stripComments(
    member(SRC, /\n {2}async #prepublishMlsKeyPackages\(\)/),
  );
  assert.match(
    pre,
    /^\{\s*if \(!this\.mediaE2EEPlatformSupported\(\)\) return;/,
    "the platform gate is the prepublish's first statement",
  );
  assert.equal(count(pre, "#protectedEnsureManager"), 0, "no start inside");
  const calls = count(SRC, "this.#prepublishMlsKeyPackages()");
  assert.equal(calls, 2, "two prepublish callers (enable, re-enroll)");
  assert.equal(
    [
      ...SRC.matchAll(
        /\n {4}this\.#protectedEnsureManager\(\);\n {4}void this\.#prepublishMlsKeyPackages\(\);\n/g,
      ),
    ].length,
    calls,
    "each caller starts the manager on the line before the prepublish",
  );
});

test("S8: D12 gate, no Idempotency-Key, no draft-guard resolver", () => {
  // `!callsEnabled && !protectedWanted`, nested so the calls gate keeps the
  // statement iOS gate G7 pins (W4d L-IOSGATE).
  assert.match(
    stripComments(member(SRC, /\n {2}async #prepublishMlsKeyPackages\(\)/)),
    /if \(!this\.#protectedKeyPackagesWanted\(\)\) \{\s*if \(!this\.#callsEnabled\(\)\) return;\s*\}\s*try \{/,
  );
  const block = seamCode();
  assert.equal(count(block, "Idempotency-Key"), 0);
  assert.equal(count(SRC, "setProtectedChannelResolver"), 0);
  // The send body carries only content, reply ids, flags 0/1 and (S3) the
  // local ids of uploaded files.
  const send = member(SRC, /\n {2}async handleProtectedSend\(/);
  assert.match(
    send,
    /if \(\s*field === "content" \|\|\s*field === "replies" \|\|\s*field === "flags" \|\|\s*field === "protectedFiles"\s*\) \{\s*continue;/,
  );
  assert.match(send, /if \(flags !== 0 && flags !== 1\)/);
  // Rows map `?? null`, never undefined.
  const row = member(SRC, /\n {2}#protectedRow\(/);
  assert.match(row, /nonce: message\.nonce \?\? null/);
  assert.match(row, /encrypted: plainCopy\(message\.encrypted \?\? null\)/);
  // S3: the outer file list goes with the row, `[]` when the SDK has none.
  assert.match(
    row,
    /blobIds: \(message as \{ blobIds\?: string\[\] \}\)\.blobIds \?\? \[\]/,
  );
});

// ---- S9 W4b audit fix round -----------------------------------------------------

test("S9 (M2): every handleProtectedSend rejection is ONE ProtectedSendError", () => {
  const send = stripComments(member(SRC, /\n {2}async handleProtectedSend\(/));
  // The whole body is one try whose catch wraps and rethrows.
  assert.match(send, /^\{\s*try \{/, "the body starts with try");
  assert.match(
    send,
    /\} catch \(error\) \{\s*throw toProtectedSendError\(error\);\s*\}\s*\}$/,
    "the catch wraps every failure and is the last statement",
  );
  assert.equal(count(send, "E2EESendError"), 0, "no developer-string error");
  assert.match(send, /throw new ProtectedFieldRefusedClient\(/, "D9b refusal");
  assert.match(send, /throw new ProtectedChannelUnavailable\(\)/);
  // Reply mention flags are validated, not silently mis-shaped.
  assert.match(
    send,
    /r\.mention !== undefined && typeof r\.mention !== "boolean"/,
  );
});

test("S9 (M2): ProtectedSendError carries the cause; wrapping is idempotent", () => {
  const failure = { source: "transport" };
  const e = new ProtectedSendError(failure);
  assert.ok(e instanceof Error);
  assert.equal(e.name, "ProtectedSendError");
  assert.equal(e.message, "ProtectedSendError", "no display copy in .message");
  assert.equal(e.failure, failure);
  assert.equal(toProtectedSendError(e), e, "never double-wrapped");
  const cause = new Error("x");
  const wrapped = toProtectedSendError(cause);
  assert.ok(wrapped instanceof ProtectedSendError);
  assert.equal(wrapped.failure, cause);
  assert.ok(isProtectedSendError(wrapped));
  assert.ok(!isProtectedSendError(cause));
  assert.ok(!isProtectedSendError({ name: "ProtectedSendError", failure }));
});

test("S9 (M4): setting the outbox accessor re-runs the orphan scan", () => {
  const set = member(SRC, /\n {2}setProtectedOutboxKeys\(/);
  assert.match(set, /this\.#ptOutboxKeys = accessor;/);
  assert.match(set, /manager\.rescanOrphans\(\);/);
});

test("S9 (d): deletes drop views; subscribed once, from #protectedOnReady", () => {
  const ready = member(
    SRC,
    /\n {2}async #protectedOnReady\(\): Promise<void> /,
  );
  assert.match(ready, /this\.#protectedSubscribeDeletes\(\);/);
  const sub = member(SRC, /\n {2}#protectedSubscribeDeletes\(\): void /);
  assert.match(
    sub,
    /if \(this\.#ptDeletesSubscribed\) return;\s*this\.#ptDeletesSubscribed = true;/,
  );
  assert.match(sub, /"messageDeleteId"/);
  assert.match(sub, /"messageDeleteBulk"/);
  assert.equal(
    count(SRC, 'this.#client.on("messageDeleteId"'),
    1,
    "one subscription",
  );
  const forget = member(SRC, /\n {2}#protectedForget\(/);
  assert.match(forget, /this\.protectedViews\.delete\(id\)/);
  assert.match(forget, /this\.#ptManager\?\.forget\(ids\)/);
});

test("S9 (L1): after seeding every indexed channel is forwarded (deduped)", () => {
  const ready = stripComments(
    member(SRC, /\n {2}async #protectedOnReady\(\): Promise<void> /),
  );
  assert.match(
    ready,
    // S1-final F4: the boot gate (builds only with protected work) in place
    // of the unconditional build.
    /this\.#protectedBootManager\(\);\s*for \(const channelId of this\.#ptIndexed\) \{\s*this\.#protectedForward\(channelId\);\s*\}/,
  );
});

test("S9 (M3 support): disposeProtected is idempotent and final", () => {
  const dispose = member(SRC, /\n {2}disposeProtected\(\): void /);
  assert.match(
    dispose,
    /this\.#ptSignedOut = true;\s*this\.#protectedDispose\(\);/,
  );
  assert.match(
    stripComments(dispose),
    /^\{\s*this\.#protectedRecoveryCancel\(\);/,
    "open confirming pages are ended first",
  );
  const ensure = member(SRC, /\n {2}#protectedEnsureManager\(\): void /);
  assert.match(
    ensure,
    /if \(this\.#ptManager \|\| this\.#ptSignedOut\) return;/,
  );
  const inner = member(SRC, /\n {2}#protectedDispose\(\): void /);
  assert.match(inner, /this\.#ptLife\?\.abort\(\);/, "null-safe abort");
  assert.match(inner, /if \(manager\) \{/, "null-safe manager dispose");
});

test("S9 (F#5): E2EEBridge.dispose() calls disposeProtected() before any return", () => {
  const body = stripComments(
    member(SRC, /\n {2}async dispose\(\): Promise<void> /),
  );
  const call = body.indexOf("this.disposeProtected();");
  const firstReturn = body.search(/\breturn\b/);
  assert.ok(call >= 0, "dispose() stops the text manager");
  assert.equal(count(body, "this.disposeProtected();"), 1, "called once");
  assert.ok(
    firstReturn < 0 || call < firstReturn,
    "called ahead of dispose()'s first return (the iOS early return)",
  );
});

// ---- S10 W4c#2 hold + replay of early decrypt requests ----------------------

/** The full declaration (head + body) of the class member `head` names. */
function memberDecl(src: string, head: RegExp): string {
  const m = head.exec(src);
  assert.ok(m, `member not found: ${head}`);
  const body = member(src, head);
  const start = m.index + (m[0].length - m[0].trimStart().length);
  return src.slice(start, src.indexOf(body, m.index) + body.length);
}

const PENDING_DECL = /\n {2}readonly #ptPending = new Map<[\s\S]*?>\(\);/;
const PENDING_MAX_DECL = /\n {2}readonly #ptPendingMax = (\d+);/;

type Row = {
  id: string;
  channelId: string;
  authorId: string;
  nonce: string | null;
  encrypted: unknown;
};
type Call = ["live", string] | ["history", string, string[]];
type Harness = {
  setManager(m: unknown): void;
  setStructural(v: boolean): void;
  signOut(): void;
  pending(): [string, boolean][];
  replay(m: unknown): void;
  onProtectedMessage(message: unknown): void;
  decryptProtectedHistory(channel: unknown, messages: unknown[]): void;
};

/**
 * A class holding the seam's REAL hold members (`#ptPending`, its bound,
 * `#protectedHoldRequests`, `#protectedEnqueue`, `#protectedReplayPending`,
 * the two hooks, `#protectedRow`), lifted from the scanned source with
 * their types stripped, plus stubs for the rest of the bridge.
 */
function harness(warn: unknown[][] = []): Harness {
  const pending = PENDING_DECL.exec(SRC);
  const max = PENDING_MAX_DECL.exec(SRC);
  assert.ok(pending && max, "S10: #ptPending and #ptPendingMax declared");
  const members = [
    /\n {2}#protectedRow\(/,
    /\n {2}onProtectedMessage\(/,
    /\n {2}decryptProtectedHistory\(/,
    /\n {2}#protectedHoldRequests\(\): boolean /,
    /\n {2}#protectedEnqueue\(/,
    /\n {2}#protectedReplayPending\(/,
  ].map((head) => memberDecl(SRC, head));
  const ts = `class Harness {
  #ptManager = null;
  #ptSignedOut = false;
  #structural = true;
  ${pending[0].trim()}
  ${max[0].trim()}
  #protectedStructural() { return this.#structural; }
  setManager(m) { this.#ptManager = m; }
  setStructural(v) { this.#structural = v; }
  signOut() { this.#ptSignedOut = true; }
  pending() { return [...this.#ptPending.values()].map((e) => [e.row.id, e.live]); }
  replay(m) { this.#protectedReplayPending(m); }
  ${members.join("\n  ")}
}`;
  const Cls = new Function(
    "errorName",
    "plainCopy",
    "console",
    `${stripTypeScriptTypes(ts)}\nreturn Harness;`,
  )(String, plainCopy, {
    warn: (...a: unknown[]) => warn.push(a),
    error: () => {},
  });
  return new Cls() as Harness;
}

function msg(id: string, channelId = "C1"): Row {
  return { id, channelId, authorId: "U", nonce: null, encrypted: "CT" };
}

function recorder(): { calls: Call[]; manager: unknown } {
  const calls: Call[] = [];
  return {
    calls,
    manager: {
      onMessage: (row: Row, live: boolean) => {
        assert.equal(live, true, "replayed through onMessage only when live");
        calls.push(["live", row.id]);
      },
      decryptHistory: (channelId: string, rows: Row[]) =>
        calls.push(["history", channelId, rows.map((r) => r.id)]),
    },
  };
}

test("S10: a request with no manager is held, not dropped; live wins a dedupe", () => {
  const h = harness();
  h.decryptProtectedHistory({ id: "C1" }, [msg("a"), msg("b"), msg("x", "C2")]);
  h.onProtectedMessage(msg("c"));
  h.onProtectedMessage(msg("b")); // live supersedes the held history row
  h.decryptProtectedHistory({ id: "C1" }, [msg("c"), msg("a")]); // dupes
  h.onProtectedMessage(msg("c")); // live dupe
  assert.deepEqual(h.pending(), [
    ["a", false],
    ["c", true],
    ["b", true],
  ]);
});

test("S10: the hold is bounded; the oldest go, logged by id only", () => {
  const warn: unknown[][] = [];
  const h = harness(warn);
  const max = Number(PENDING_MAX_DECL.exec(SRC)![1]);
  assert.ok(max >= 100 && max <= 5000, `bound is sane: ${max}`);
  const rows = Array.from({ length: max + 50 }, (_, i) => msg(`m${i}`));
  h.decryptProtectedHistory({ id: "C1" }, rows);
  const held = h.pending();
  assert.equal(held.length, max, "never more than the bound");
  assert.equal(held[0][0], "m50", "the oldest 50 were dropped");
  assert.equal(held[max - 1][0], `m${max + 49}`);
  assert.equal(warn.length, 1, "one log per enqueue");
  assert.match(String(warn[0][0]), /^\[protected\] /);
  const detail = JSON.stringify(warn[0].slice(1));
  assert.ok(detail.includes('"count":50'), "counts the drops");
  assert.ok(detail.includes('"m0"'), "names dropped ids");
  assert.ok(!detail.includes("CT"), "never logs a row body");
});

test("S10: replay hands every held request over in arrival order", () => {
  const h = harness();
  h.decryptProtectedHistory({ id: "C1" }, [msg("a"), msg("b")]);
  h.decryptProtectedHistory({ id: "C2" }, [msg("x", "C2")]);
  h.onProtectedMessage(msg("c"));
  h.decryptProtectedHistory({ id: "C1" }, [msg("d")]);
  const { calls, manager } = recorder();
  h.replay(manager); // not the current manager: nothing moves
  assert.deepEqual(calls, []);
  assert.equal(h.pending().length, 5, "kept for the current manager");
  h.setManager(manager);
  h.replay(manager);
  assert.deepEqual(calls, [
    ["history", "C1", ["a", "b"]],
    ["history", "C2", ["x"]],
    ["live", "c"],
    ["history", "C1", ["d"]],
  ]);
  assert.deepEqual(h.pending(), [], "the hold is empty after replay");
  // With a manager, requests go straight to it.
  h.onProtectedMessage(msg("e"));
  h.decryptProtectedHistory({ id: "C1" }, [msg("f")]);
  assert.deepEqual(calls.slice(4), [
    ["live", "e"],
    ["history", "C1", ["f"]],
  ]);
  assert.deepEqual(h.pending(), []);
});

test("S10: a non-capable shell holds nothing; neither does a signed-out bridge", () => {
  const h = harness();
  h.onProtectedMessage(msg("a"));
  h.setStructural(false); // web / iOS / popout, or a closed Electron / Android
  h.onProtectedMessage(msg("b"));
  h.decryptProtectedHistory({ id: "C1" }, [msg("c")]);
  assert.deepEqual(h.pending(), [], "nothing held, the old entry cleared");
  const s = harness();
  s.signOut();
  s.onProtectedMessage(msg("a"));
  s.decryptProtectedHistory({ id: "C1" }, [msg("b")]);
  assert.deepEqual(s.pending(), []);
});

test("S10: replay is wired to start() settling (both arms) for that manager", () => {
  const ensure = stripComments(
    member(SRC, /\n {2}#protectedEnsureManager\(\): void /),
  );
  assert.match(
    ensure,
    /this\.#ptManager = manager;[\s\S]*const started = manager;\s*started\.start\(\)\.then\(\s*\(\) => this\.#protectedReplayPending\(started\),\s*\(error: unknown\) => \{[^}]*this\.#protectedReplayPending\(started\);\s*\},\s*\);/,
    "replay after start() resolves, and after it rejects",
  );
  assert.equal(count(SRC, "#protectedReplayPending("), 3, "decl + two arms");
  const replay = stripComments(member(SRC, /\n {2}#protectedReplayPending\(/));
  assert.match(
    replay,
    /^\{\s*if \(this\.#ptManager !== manager\) return;\s*const held = \[\.\.\.this\.#ptPending\.values\(\)\];\s*this\.#ptPending\.clear\(\);/,
    "only the current manager drains the hold",
  );
});

test("S10: the hold is cleared on dispose (wipe, latches, sign-out) and on delete", () => {
  const dispose = member(SRC, /\n {2}#protectedDispose\(\): void /);
  assert.match(dispose, /this\.#ptPending\.clear\(\);/, "dispose clears it");
  // disposeProtected (sign-out) and the wipe / latch paths all reach it (S8).
  assert.match(
    member(SRC, /\n {2}disposeProtected\(\): void /),
    /this\.#protectedDispose\(\);/,
  );
  const forget = member(SRC, /\n {2}#protectedForget\(/);
  assert.match(forget, /this\.#ptPending\.delete\(id\);/, "deleted ids go");
  // Writers: one set (enqueue); clears: dispose, non-capable, replay.
  assert.equal(count(SRC, "#ptPending.set("), 1);
  assert.equal(count(SRC, "#ptPending.clear()"), 3);
  const hold = stripComments(
    member(SRC, /\n {2}#protectedHoldRequests\(\): boolean /),
  );
  assert.match(
    hold,
    /^\{\s*if \(!this\.#protectedStructural\(\) \|\| this\.#ptSignedOut\) \{\s*this\.#ptPending\.clear\(\);\s*return false;\s*\}\s*return this\.#ptManager === null;\s*\}$/,
  );
});

// ---- S11 W4d F#3 un-strip re-forward -----------------------------------------

const FORWARDED_DECL = /\n {2}readonly #ptForwarded = new Set<string>\(\);/;
const STRIPPED_DECL = /\n {2}readonly #ptStripped = new Set<string>\(\);/;

type Hand = ["protected", string] | ["stripped", string];
type StripHarness = {
  /** The SDK latch (`client.isProtectedFlagStripped`). */
  sdk: Set<string>;
  /** Channels `#protectedIndex` cannot index. */
  unindexable: Set<string>;
  /** `#protectedBootManager` calls (stubbed: it never builds here). */
  boots: number;
  /** `#protectedEnsureManager`'s hand-over (S11 pins its two clears). */
  build(m: unknown): void;
  /** `#protectedDispose`'s bookkeeping (S11 pins its two clears). */
  drop(): void;
  stripped(): string[];
  onProtectedFlagStripped(channelId: string): void;
  onChannelProtected(channelId: string): void;
};

/**
 * A class holding the seam's REAL `#ptForwarded` / `#ptStripped`,
 * `#protectedForward` and the two SDK hooks, lifted from the scanned source
 * with their types stripped. `#protectedIndex` is an async stub (indexes
 * every channel not in `unindexable`), so hook callbacks run a tick later,
 * in event order, as with the real per-channel index promise.
 */
function stripHarness(): StripHarness {
  const forwarded = FORWARDED_DECL.exec(SRC);
  const stripped = STRIPPED_DECL.exec(SRC);
  assert.ok(
    forwarded && stripped,
    "S11: #ptForwarded and #ptStripped declared",
  );
  const members = [
    /\n {2}#protectedForward\(channelId: string\): void /,
    /\n {2}onProtectedFlagStripped\(channelId: string\): void /,
    /\n {2}onChannelProtected\(channelId: string\): void /,
  ].map((head) => memberDecl(SRC, head));
  const ts = `class StripHarness {
  #ptManager = null;
  readonly #ptIndexed = new Set();
  sdk = new Set();
  unindexable = new Set();
  #client = { isProtectedFlagStripped: (id) => this.sdk.has(id) };
  boots = 0;
  // F4 (S12): the boot gate is its own spec; here it only counts.
  #protectedBootManager() { this.boots++; }
  ${forwarded[0].trim()}
  ${stripped[0].trim()}
  async #protectedIndex(channelId) {
    await null;
    if (this.unindexable.has(channelId)) return false;
    this.#ptIndexed.add(channelId);
    return true;
  }
  build(m) {
    this.#ptManager = m;
    this.#ptForwarded.clear();
    this.#ptStripped.clear();
    for (const channelId of this.#ptIndexed) this.#protectedForward(channelId);
  }
  drop() {
    this.#ptManager = null;
    this.#ptForwarded.clear();
    this.#ptStripped.clear();
  }
  stripped() { return [...this.#ptStripped]; }
  ${members.join("\n  ")}
}`;
  const Cls = new Function(
    `${stripTypeScriptTypes(ts)}\nreturn StripHarness;`,
  )();
  return new Cls() as StripHarness;
}

function handRecorder(): { hands: Hand[]; manager: unknown } {
  const hands: Hand[] = [];
  return {
    hands,
    manager: {
      channelProtected: (id: string) => hands.push(["protected", id]),
      flagStripped: (id: string) => hands.push(["stripped", id]),
    },
  };
}

/** Let every pending hook callback run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** SDK `applyProtectedFlag`: set or clear the latch, then fire the hook. */
async function strip(h: StripHarness, id: string): Promise<void> {
  h.sdk.add(id);
  h.onProtectedFlagStripped(id);
  await settle();
}

async function reprotect(h: StripHarness, id: string): Promise<void> {
  h.sdk.delete(id);
  h.onChannelProtected(id);
  await settle();
}

test("S11 (F#3): strip then re-protect hands the channel over again", async () => {
  const h = stripHarness();
  const { hands, manager } = handRecorder();
  h.build(manager);
  await reprotect(h, "C1"); // first sight
  assert.deepEqual(hands, [["protected", "C1"]]);
  await reprotect(h, "C1"); // a later Ready: deduped
  assert.deepEqual(hands, [["protected", "C1"]], "idempotent while unstripped");
  await strip(h, "C1");
  assert.deepEqual(hands.slice(1), [["stripped", "C1"]]);
  assert.deepEqual(h.stripped(), ["C1"]);
  await reprotect(h, "C1"); // un-strip: forwarded again
  assert.deepEqual(hands.slice(2), [["protected", "C1"]]);
  assert.deepEqual(h.stripped(), [], "the tracked strip is cleared");
  await reprotect(h, "C1"); // and deduped again afterwards
  assert.equal(hands.length, 3, "one re-forward per un-strip");
  await strip(h, "C1"); // a second cycle works the same way
  await reprotect(h, "C1");
  assert.deepEqual(hands.slice(3), [
    ["stripped", "C1"],
    ["protected", "C1"],
  ]);
});

test("S11 (F#3): a strip handed over with the first forward is undone too", async () => {
  const h = stripHarness();
  // Seen before any manager: nothing is handed over, no strip tracked.
  h.sdk.add("C1");
  h.onProtectedFlagStripped("C1");
  h.onChannelProtected("C2");
  await settle();
  assert.deepEqual(h.stripped(), [], "no manager, nothing tracked");
  const { hands, manager } = handRecorder();
  h.build(manager); // #protectedEnsureManager hands over every indexed id
  assert.deepEqual(hands, [
    ["protected", "C1"],
    ["stripped", "C1"],
    ["protected", "C2"],
  ]);
  assert.deepEqual(h.stripped(), ["C1"]);
  await reprotect(h, "C1");
  assert.deepEqual(hands.slice(3), [["protected", "C1"]]);
  await reprotect(h, "C2");
  assert.equal(hands.length, 4, "C2 was never stripped: still deduped");
});

test("S11 (F#3): event order wins; a newer strip keeps the latch", async () => {
  const h = stripHarness();
  const { hands, manager } = handRecorder();
  h.build(manager);
  await reprotect(h, "C1");
  // Strip, re-protect, strip again, all before any callback ran.
  h.sdk.add("C1");
  h.onProtectedFlagStripped("C1");
  h.sdk.delete("C1");
  h.onChannelProtected("C1");
  h.sdk.add("C1");
  h.onProtectedFlagStripped("C1");
  await settle();
  assert.deepEqual(hands.slice(1), [
    ["stripped", "C1"],
    ["stripped", "C1"],
  ]);
  assert.deepEqual(h.stripped(), ["C1"], "still latched, as the SDK is");
  await reprotect(h, "C1");
  assert.deepEqual(hands.slice(3), [["protected", "C1"]]);
});

test("S11 (F#3): a rebuilt manager starts clear; unindexed ids never move", async () => {
  const h = stripHarness();
  const first = handRecorder();
  h.build(first.manager);
  await reprotect(h, "C1");
  await strip(h, "C1");
  h.drop(); // #protectedDispose
  assert.deepEqual(h.stripped(), []);
  h.sdk.delete("C1"); // un-stripped while no manager exists
  h.onChannelProtected("C1");
  await settle();
  const second = handRecorder();
  h.build(second.manager);
  assert.deepEqual(second.hands, [["protected", "C1"]], "fresh, unlatched");
  await reprotect(h, "C1");
  assert.equal(second.hands.length, 1, "nothing to undo on the new manager");
  assert.equal(first.hands.length, 2, "the old manager got nothing more");
  h.unindexable.add("C9");
  await strip(h, "C9");
  await reprotect(h, "C9");
  assert.equal(second.hands.length, 1, "an unindexed channel is never handed");
});

test("S11 (F#3): the strip set is cleared with #ptForwarded, written only here", () => {
  const pair = /this\.#ptForwarded\.clear\(\);\s*this\.#ptStripped\.clear\(\);/;
  assert.match(
    member(SRC, /\n {2}#protectedEnsureManager\(\): void /),
    pair,
    "a new manager starts with no tracked strip",
  );
  assert.match(
    member(SRC, /\n {2}#protectedDispose\(\): void /),
    pair,
    "dispose drops the tracked strips",
  );
  assert.equal(count(SRC, "#ptForwarded.clear()"), 2);
  assert.equal(count(SRC, "#ptStripped.clear()"), 2);
  // Added where a strip is handed over (forward, strip hook); dropped only
  // by the re-protect in onChannelProtected.
  assert.equal(count(SRC, "#ptStripped.add("), 2);
  assert.equal(count(SRC, "#ptStripped.delete("), 1);
  assert.equal(
    count(SRC, ".flagStripped("),
    2,
    "every strip hand-over tracked",
  );
});

// ---- S12 S1-final F4: no protected work on a dark boot -------------------------

type BootHarness = {
  indexed: Set<string>;
  key: string | null;
  fetches: number;
  builds: number;
  requests: number;
  unread: boolean;
  /** The `GET /` advert; `fail` makes the request reject (no response). */
  answer: { enabled: boolean; fail?: boolean };
  signOut(): void;
  boot(): void;
  flag(): { enabled: boolean };
};

/**
 * The seam's REAL `#protectedBootManager`, `#protectedProbeFlag`,
 * `protectedFlag` and the probe state, lifted with types stripped, over the
 * REAL `fetchProtectedChannelsFlag`. `client.api.get("/")` and
 * `#protectedEnsureManager` (the pin write + device listing; it builds only
 * when capable, i.e. `key` set) are counting stubs.
 */
function bootHarness(): BootHarness {
  const decls = [
    /\n {2}#ptFlagProbed = false;/,
    /\n {2}#ptFlagProbing = false;/,
    /\n {2}#ptFlagProbeFailures = 0;/,
    /\n {2}readonly #ptFlagProbeMaxFailures = 5;/,
  ].map((re) => {
    const m = re.exec(SRC);
    assert.ok(m, `S12: declared ${re}`);
    return m[0].trim();
  });
  const members = [
    /\n {2}#protectedBootManager\(\): void /,
    /\n {2}async #protectedProbeFlag\(\): Promise<void> /,
    /\n {2}protectedFlag\(\): ProtectedChannelsFlag /,
  ].map((head) => memberDecl(SRC, head));
  const ts = `class BootHarness {
  #ptManager = null;
  #ptSignedOut = false;
  #client = { api: { get: (path) => this.get(path) } };
  #ptFlagState = new Map();
  indexed = new Set();
  get #ptIndexed() { return this.indexed; }
  key = "U:D";
  fetches = 0;
  builds = 0;
  requests = 0;
  unread = false;
  answer = { enabled: false };
  ${decls.join("\n  ")}
  get #storeOwnerUnread() { return this.unread; }
  #requestStoreOwnerRead() { this.requests++; }
  async get(path) {
    if (path !== "/") throw new Error("unexpected " + path);
    this.fetches++;
    await null;
    if (this.answer.fail) throw new Error("offline");
    return {
      features: {
        protected_channels: {
          enabled: this.answer.enabled,
          default_device_cap: 0,
        },
      },
    };
  }
  #protectedManagerKeyNow() { return this.key; }
  #protectedEnsureManager() {
    if (this.#ptManager || this.#ptSignedOut || !this.key) return;
    this.builds++;
    this.#ptManager = {};
  }
  // S7 audit fix 3: the probe routes its answer to the S7 flag (C3's scan).
  #protectedFlagEvent() {}
  signOut() { this.#ptSignedOut = true; }
  boot() { this.#protectedBootManager(); }
  flag() { return this.protectedFlag(); }
  ${members.join("\n  ")}
}`;
  const Cls = new Function(
    "fetchProtectedChannelsFlag",
    `${stripTypeScriptTypes(ts)}\nreturn BootHarness;`,
  )(fetchProtectedChannelsFlag);
  return new Cls() as BootHarness;
}

test("S12 (F4): a dark boot with nothing protected builds nothing; one GET / per bridge", async () => {
  const h = bootHarness();
  h.boot();
  await settle();
  assert.equal(h.fetches, 1, "the flag is probed once");
  assert.equal(h.builds, 0, "no manager: no pin write, no device GET");
  assert.equal(h.flag().enabled, false);
  h.boot(); // a reconnect
  h.boot();
  await settle();
  assert.equal(h.fetches, 1, "not re-probed after a response");
  assert.equal(h.builds, 0);
});

test("S12 (F4): an indexed channel or an enabled flag still builds the manager", async () => {
  const pinned = bootHarness();
  pinned.indexed.add("C1");
  pinned.boot();
  await settle();
  assert.equal(pinned.builds, 1, "a protected/pinned channel builds it");
  assert.equal(pinned.fetches, 0, "the manager fetches the flag itself");

  const lit = bootHarness();
  lit.answer = { enabled: true };
  lit.boot();
  assert.equal(lit.builds, 0, "not before the flag answers");
  await settle();
  assert.equal(lit.fetches, 1);
  assert.equal(lit.builds, 1, "the flag fetch says enabled: built");
  lit.boot();
  assert.equal(lit.builds, 1, "idempotent");

  // Dark first, a channel protected later: the hook's boot builds it.
  const later = bootHarness();
  later.boot();
  await settle();
  assert.equal(later.builds, 0);
  later.indexed.add("C2");
  later.boot();
  assert.equal(later.builds, 1, "a later protected channel starts it");
});

test("S12 (F4): a window that is not capable still reads the advert; it builds nothing", async () => {
  const h = bootHarness();
  h.key = null; // web / Electron / E2EE not on yet / owner unread
  h.answer = { enabled: true };
  h.boot();
  await settle();
  assert.equal(h.fetches, 1, "GET / runs regardless of capability");
  assert.equal(h.flag().enabled, true, "the settings tab can see the advert");
  assert.equal(h.builds, 0, "but no manager without capability");
  h.key = "U:D"; // enable() / owner read succeeded
  h.boot();
  assert.equal(h.builds, 1, "built once capable");
  assert.equal(h.fetches, 1, "the advert is not fetched again");

  const unread = bootHarness();
  unread.unread = true;
  unread.boot();
  await settle();
  assert.equal(unread.requests, 1, "an unread owner asks for the read");

  const s = bootHarness();
  s.signOut();
  s.indexed.add("C1");
  s.boot();
  s.indexed.clear();
  s.boot();
  await settle();
  assert.equal(s.fetches + s.builds, 0, "a signed-out bridge does nothing");
});

test("S12 (F4): a probe with no response is retried on the next boot, bounded", async () => {
  const h = bootHarness();
  h.answer = { enabled: true, fail: true };
  h.boot();
  h.boot(); // deduped while in flight
  await settle();
  assert.equal(h.fetches, 1);
  assert.equal(h.flag().enabled, false, "no response reads as off");
  h.boot(); // the next connect
  await settle();
  assert.equal(h.fetches, 2, "re-probed after a failure");
  h.answer = { enabled: true };
  h.boot();
  await settle();
  assert.equal(h.fetches, 3);
  assert.equal(h.flag().enabled, true);
  assert.equal(h.builds, 1, "the late answer still builds it");

  const down = bootHarness();
  down.answer = { enabled: false, fail: true };
  for (let i = 0; i < 9; i++) {
    down.boot();
    await settle();
  }
  assert.equal(down.fetches, 5, "at most five failed probes per bridge");
});

test("S12 (F4): the boot paths go through the gate; the hooks boot with no manager", async () => {
  // onReady (S9 pins its shape), the owner re-check and the two SDK hooks.
  // + the S7 platform flag flip (audit fix 3, #protectedPlatformApply).
  assert.equal(count(SRC, "this.#protectedBootManager();"), 5);
  const ready = stripComments(
    member(SRC, /\n {2}async #protectedOnReady\(\): Promise<void> /),
  );
  assert.equal(count(ready, "#protectedEnsureManager"), 0, "no ungated build");
  const h = stripHarness();
  h.onChannelProtected("C1");
  h.sdk.add("C2");
  h.onProtectedFlagStripped("C2");
  await settle();
  assert.equal(h.boots, 2, "each hook boots while no manager exists");
  const { hands, manager } = handRecorder();
  h.build(manager);
  await reprotect(h, "C3");
  assert.equal(h.boots, 2, "no boot once a manager exists");
  assert.deepEqual(hands, [
    ["protected", "C1"],
    ["protected", "C2"],
    ["stripped", "C2"],
    ["protected", "C3"],
  ]);
});

// ---- S13 S1-final A-1: the store-owner latch fails closed for the text plane -----

type OwnerHarness = {
  owner: () => Promise<string | null>;
  dispatch: () => Promise<unknown>;
  dispatches: number;
  reads: number;
  boots: number;
  disposes: number;
  /** Kinds `#chunked.forgetKind` was called with (R1 W4F). */
  forgot: string[];
  structural: boolean;
  status: Map<string, { enabled: boolean; device_id: string | null }>;
  timers: { fn: () => void; delay: number; live: boolean }[];
  check(retry?: boolean): Promise<void>;
  request(): void;
  capable(): boolean;
  text(cmd: string, args: unknown): Promise<unknown>;
  latched(): boolean;
  signOut(): void;
};

/**
 * The REAL `#checkStoreOwner`, its state (`#storeOwnerUnread` starts SET),
 * `#scheduleStoreOwnerRetry`, `#requestStoreOwnerRead`,
 * `#raiseStoreOwnedByAnotherAccount`, `protectedTextCapable`, `#textInvoke`
 * and `disposeProtected`, lifted with types stripped. `e2ee_store_owner`,
 * the text dispatch, the timers and the manager teardown are stubs.
 */
function ownerHarness(): OwnerHarness {
  const decls = [
    // Either value lifts: the behaviour cases below pin that it starts set.
    /\n {2}#storeOwnerUnread = (?:true|false);/,
    /\n {2}#storeOwnerRetryTimer: ReturnType<typeof setTimeout> \| null = null;/,
    /\n {2}#storeOwnerRetries = 0;/,
    /\n {2}#storeOwnerReading: Promise<void> \| null = null;/,
  ].map((re) => {
    const m = re.exec(SRC);
    assert.ok(m, `S13: declared ${re}`);
    return m[0].trim();
  });
  const members = [
    /\n {2}async #checkStoreOwner\(/,
    /\n {2}#scheduleStoreOwnerRetry\(\): void /,
    /\n {2}#requestStoreOwnerRead\(\): void /,
    /\n {2}#raiseStoreOwnedByAnotherAccount\(\): void /,
    /\n {2}protectedTextCapable\(\): boolean /,
    /\n {2}#textInvoke</,
    /\n {2}disposeProtected\(\): void /,
  ].map((head) => memberDecl(SRC, head));
  const ts = `class OwnerHarness {
  ${decls.join("\n  ")}
  #client = { user: { id: "B" } };
  status = new Map([["state", { enabled: true, device_id: "D" }]]);
  storeOwnedByAnotherAccount = new Map();
  deviceOwnedElsewhere = new Map();
  #mlsBuffer = { clear() {} };
  #ptPreIndex = { clear() {} };
  #kept = { discardAll: async () => {} };
  #ptSignedOut = false;
  structural = true;
  owner = async () => "B";
  dispatch = async () => "ok";
  dispatches = 0;
  reads = 0;
  boots = 0;
  disposes = 0;
  recoveryCancels = 0;
  #protectedRecoveryCancel() { this.recoveryCancels++; }
  timers = [];
  #protectedStructural() { return this.structural; }
  // S7 (merge re-anchor): the Tauri main window, never on hold; the A8
  // owner record and C4's real \`storeOwnerAllows\` (W4's latch on Tauri).
  #ptStoreOwner = { state: "unknown" };
  #protectedNoteStoreOwner(check) { this.#ptStoreOwner = check; }
  #protectedPlatformState() { return { structural: this.structural, hold: false }; }
  #protectedTransportKind() { return "tauri"; }
  #protectedBootManager() { this.boots++; }
  #protectedDispose() { this.disposes++; }
  // R1 W4F: the latch also stops the chunked channel jobs
  forgot = [];
  #chunked = { forgetKind: (kind) => { this.forgot.push(kind); } };
  #invoke(command) {
    if (command !== "e2ee_store_owner") throw new Error("unexpected " + command);
    this.reads++;
    return this.owner();
  }
  #protectedTextDispatch() { this.dispatches++; return this.dispatch(); }
  check(retry) { return this.#checkStoreOwner(retry); }
  request() { this.#requestStoreOwnerRead(); }
  capable() { return this.protectedTextCapable(); }
  text(cmd, args) { return this.#textInvoke(cmd, args); }
  latched() { return this.storeOwnedByAnotherAccount.has("state"); }
  signOut() { this.disposeProtected(); }
  ${members.join("\n  ")}
}`;
  const self: OwnerHarness[] = [];
  const setTimeoutFake = (fn: () => void, delay: number) => {
    self[0].timers.push({ fn, delay, live: true });
    return self[0].timers.length - 1;
  };
  const clearTimeoutFake = (id: number) => {
    if (self[0].timers[id]) self[0].timers[id].live = false;
  };
  const Cls = new Function(
    "TEXT_COMMANDS",
    "setTimeout",
    "clearTimeout",
    "console",
    "storeOwnerAllows",
    `${stripTypeScriptTypes(ts)}\nreturn OwnerHarness;`,
  )(
    TEXT_COMMANDS,
    setTimeoutFake,
    clearTimeoutFake,
    {
      error: () => {},
      warn: () => {},
    },
    storeOwnerAllows,
  );
  self.push(new Cls() as OwnerHarness);
  return self[0];
}

/** Fire the one live timer (asserted), then let its re-check settle. */
async function fire(h: OwnerHarness): Promise<number> {
  const live = h.timers.filter((t) => t.live);
  assert.equal(live.length, 1, "exactly one retry pending");
  live[0].live = false;
  live[0].fn();
  await settle();
  return live[0].delay;
}

const BUSY = { type: "busy" };
const NOT_OURS = {
  type: "mls_store_owned_by_another_account",
  owner_user_id: "A",
  requested_user_id: "B",
};

test("S13 (A-1): an enabled status before any owner read is NOT capable", async () => {
  const h = ownerHarness();
  // Status enabled (the `#ensureBootStatus` race), no owner read yet.
  assert.equal(h.capable(), false, "no successful read yet");
  await assert.rejects(h.text("e2ee_text_pin_own_devices", {}), {
    reason: "not_capable",
  });
  await assert.rejects(h.text("e2ee_text_decrypt", {}), {
    reason: "not_capable",
  });
  assert.equal(h.dispatches, 0, "no text command reaches native");
  let release: (owner: string | null) => void = () => {};
  h.owner = () =>
    new Promise<string | null>((resolve) => {
      release = resolve;
    });
  h.request();
  h.request(); // deduped while in flight
  assert.equal(h.reads, 1);
  assert.equal(h.capable(), false, "still not capable while the read runs");
  release("B");
  await settle();
  assert.equal(h.capable(), true, "capable once the read succeeds");
  assert.equal(h.boots, 1, "the read runs the boot gate");
  h.request();
  assert.equal(h.reads, 1, "no read once one succeeded");
  // An empty store (no MLS row) is a successful read too.
  const fresh = ownerHarness();
  fresh.owner = async () => null;
  await fresh.check();
  assert.equal(fresh.capable(), true);
  assert.equal(fresh.boots, 1);
  // Not asked where the text plane never runs, or before E2EE is on.
  const web = ownerHarness();
  web.structural = false;
  web.request();
  const off = ownerHarness();
  off.status.set("state", { enabled: false, device_id: null });
  off.request();
  assert.equal(web.reads + off.reads, 0);
});

test("S13 (A-1): an owner check that throws leaves the text plane NOT capable", async () => {
  const h = ownerHarness();
  h.owner = async () => {
    throw BUSY;
  };
  await h.check();
  assert.equal(h.capable(), false, "UNKNOWN owner is not an all-clear");
  assert.equal(h.latched(), false, "calls/DMs: no latch, as before");
  await assert.rejects(h.text("e2ee_text_decrypt", {}), {
    reason: "not_capable",
  });
  assert.equal(h.dispatches, 0, "no text command reaches native");
  h.owner = async () => "B";
  assert.equal(await fire(h), 2000);
  assert.equal(h.capable(), true, "capable again after a successful retry");
  assert.equal(h.boots, 1, "the retry starts the text plane");
  assert.equal(h.timers.filter((t) => t.live).length, 0, "no more retries");
  await h.text("e2ee_text_decrypt", {});
  assert.equal(h.dispatches, 1);
});

test("S13 (A-1): retries back off and are bounded; a connect check re-arms them", async () => {
  const h = ownerHarness();
  h.owner = async () => {
    throw BUSY;
  };
  await h.check();
  const delays: number[] = [];
  while (h.timers.some((t) => t.live)) delays.push(await fire(h));
  assert.deepEqual(delays, [2000, 4000, 8000, 16000, 32000, 64000]);
  assert.equal(h.capable(), false);
  assert.equal(h.boots, 0);
  await h.check(); // the next connect
  assert.equal(h.timers.filter((t) => t.live).length, 1, "re-armed");
  h.signOut();
  assert.equal(h.timers.filter((t) => t.live).length, 0, "sign-out cancels it");

  const other = ownerHarness();
  other.structural = false; // web / Electron / Android / iOS / popout
  other.owner = async () => {
    throw new Error("no accessor");
  };
  await other.check();
  assert.equal(
    other.timers.length,
    0,
    "no retry where the text plane never runs",
  );
});

test("S13 (A-1): a retry that reads another owner raises the latch", async () => {
  const h = ownerHarness();
  h.owner = async () => {
    throw BUSY;
  };
  await h.check();
  h.owner = async () => "A";
  await fire(h);
  assert.equal(h.latched(), true);
  assert.equal(h.capable(), false);
  assert.equal(h.disposes, 1, "the manager is torn down");
  assert.deepEqual(h.forgot, ["channel"], "chunked channel jobs stop too");
});

test("S13 (A-1): a text command refused as another account's store escalates", async () => {
  const h = ownerHarness();
  await h.check();
  assert.equal(h.capable(), true);
  h.dispatch = async () => {
    throw BUSY;
  };
  await assert.rejects(h.text("e2ee_text_state", {}), BUSY);
  assert.equal(h.latched(), false, "another error does not raise");
  h.dispatch = async () => {
    throw NOT_OURS;
  };
  await assert.rejects(h.text("e2ee_text_decrypt", {}), NOT_OURS);
  assert.equal(h.latched(), true, "latch raised");
  assert.equal(h.disposes, 1, "manager disposed");
  assert.equal(h.capable(), false, "so no manager is rebuilt");
  await assert.rejects(h.text("e2ee_text_decrypt", {}), {
    reason: "not_capable",
  });
  assert.equal(h.dispatches, 2, "nothing more reaches native");
});

// ---- S14 S3: channel files ------------------------------------------------------

const ATTACHMENT_LIT = /"(e2ee_text_attachment_\w+)"/g;
const ATTACHMENT_DISPATCH = /\n {2}#protectedAttachmentDispatch</;
const ATTACHMENT_INVOKE = /\n {2}#protectedAttachmentInvoke</;

/** The manager's `#protectedAttachmentInvoke("...")` calls, exactly. */
const ATTACHMENT_CALLS: Readonly<Record<string, number>> = {
  e2ee_text_attachment_prepare: 1,
  e2ee_text_attachment_ciphertext: 1,
  e2ee_text_attachment_attach: 1,
  e2ee_text_attachment_release: 1,
  e2ee_text_attachment_budget: 1,
  e2ee_text_attachment_fetch_target: 1,
  e2ee_text_attachment_expected_len: 1,
  e2ee_text_attachment_store: 1,
  e2ee_text_attachment_unavailable: 1,
  // File state never comes from `_meta` (F1 decision 8).
  e2ee_text_attachment_meta: 0,
  e2ee_text_attachment_export: 1,
  e2ee_text_attachment_capability: 1,
};

/** The raw-body routes: which transport names which file command. */
const RAW_ROUTES: readonly [string, string][] = [
  ["ElectronTransport", "e2ee_text_attachment_prepare"],
  ["ElectronTransport", "e2ee_text_attachment_store"],
];

/** R1: each chunked channel-file command and its Android plugin method. */
const CHUNKED_CALLS: Readonly<Record<string, string>> = {
  e2ee_text_attachment_fetch_chunked: "textAttachmentFetchChunked",
  e2ee_text_attachment_local_id: "textAttachmentLocalId",
  e2ee_text_attachment_save_chunked: "textAttachmentSaveChunked",
};
const CHUNKED_INVOKE = /\n {2}#protectedChunkedInvoke\(/;
const CHUNKED_DISPATCH = /\n {2}#protectedChunkedDispatch\(/;

test("S14 (R1): TEXT_CHUNKED_COMMANDS is its own list of 3, in neither other list", () => {
  assert.deepEqual([...TEXT_CHUNKED_COMMANDS], Object.keys(CHUNKED_CALLS));
  for (const c of TEXT_CHUNKED_COMMANDS) {
    assert.ok(!(TEXT_COMMANDS as readonly string[]).includes(c), c);
    assert.ok(!(TEXT_ATTACHMENT_COMMANDS as readonly string[]).includes(c), c);
  }
});

test("S14 (R1): #protectedChunkedInvoke is allow-listed, refuses unless capable, raises the A-1 latch; one arm per command", () => {
  const body = stripComments(member(SRC, CHUNKED_INVOKE));
  assert.match(
    body,
    /^\{\s*if \(!\(TEXT_CHUNKED_COMMANDS as readonly string\[\]\)\.includes\(cmd\)\) \{\s*return Promise\.reject\(\{ source: "client", reason: "not_allowed" \}\);\s*\}\s*if \(!this\.protectedTextCapable\(\)\) \{\s*return Promise\.reject\(\{ source: "client", reason: "not_capable" \}\);\s*\}\s*return this\.#protectedChunkedDispatch\(cmd, args\)\.catch\(/,
  );
  assert.match(
    body,
    /"mls_store_owned_by_another_account"\s*\) \{\s*this\.#raiseStoreOwnedByAnotherAccount\(\);\s*\}\s*throw error;/,
  );
  assert.equal(count(body, "this.#invoke"), 0, "no direct #invoke here");
  assert.equal(
    count(SRC, "this.#protectedChunkedDispatch("),
    1,
    "the dispatch has one caller",
  );
  const dispatch = stripComments(member(SRC, CHUNKED_DISPATCH));
  for (const [name, method] of Object.entries(CHUNKED_CALLS)) {
    const arm =
      `case "${name}":\n        return this.#chunkedAndroid()\n` +
      `          ? this.#transport.${method}!(args)\n` +
      `          : this.#invoke<unknown>("${name}", args);`;
    assert.equal(count(dispatch, arm), 1, `${name}: its one arm`);
    // Android's method is reached from this arm alone
    assert.equal(count(SRC, `this.#transport.${method}`), 1, method);
  }
  assert.equal(count(dispatch, "case "), TEXT_CHUNKED_COMMANDS.length);
  assert.equal(count(dispatch, "this.#invoke"), TEXT_CHUNKED_COMMANDS.length);
  assert.equal(
    [...dispatch.matchAll(ATTACHMENT_LIT)].length,
    2 * TEXT_CHUNKED_COMMANDS.length,
  );
  assert.match(
    dispatch,
    /default: \{\s*const _exhaustive: never = command;\s*return Promise\.reject\(\{ source: "client", reason: "not_allowed" \}\);\s*\}/,
  );
});

test("S14: TEXT_ATTACHMENT_COMMANDS is its own list of 12, disjoint from TEXT_COMMANDS", () => {
  assert.deepEqual(
    [...TEXT_ATTACHMENT_COMMANDS],
    Object.keys(ATTACHMENT_CALLS),
  );
  assert.equal(TEXT_ATTACHMENT_COMMANDS.length, 12);
  for (const c of TEXT_ATTACHMENT_COMMANDS) {
    assert.ok(!(TEXT_COMMANDS as readonly string[]).includes(c), c);
  }
});

test("S14: #protectedAttachmentInvoke is allow-listed, refuses unless capable, and raises the A-1 latch", () => {
  const body = stripComments(member(SRC, ATTACHMENT_INVOKE));
  assert.match(
    body,
    /^\{\s*if \(!\(TEXT_ATTACHMENT_COMMANDS as readonly string\[\]\)\.includes\(cmd\)\) \{\s*return Promise\.reject\(\{ source: "client", reason: "not_allowed" \}\);\s*\}\s*if \(!this\.protectedTextCapable\(\)\) \{\s*return Promise\.reject\(\{ source: "client", reason: "not_capable" \}\);\s*\}\s*return this\.#protectedAttachmentDispatch\(cmd, args\)\.catch\(/,
  );
  assert.match(
    body,
    /"mls_store_owned_by_another_account"\s*\) \{\s*this\.#raiseStoreOwnedByAnotherAccount\(\);\s*\}\s*throw error;/,
  );
  assert.equal(count(body, "this.#invoke"), 0, "no direct #invoke here");
  assert.equal(
    count(SRC, "this.#protectedAttachmentDispatch("),
    1,
    "the dispatch has one caller",
  );
  // Neither dispatch reaches the other.
  assert.equal(count(member(SRC, /\n {2}#textInvoke</), "ttachment"), 0);
  assert.equal(
    count(member(SRC, /\n {2}#protectedTextDispatch</), "ttachment_"),
    0,
  );
});

test("S14: the file dispatch has one literal arm per command, raw bodies only for _prepare and _store", () => {
  const dispatch = stripComments(member(SRC, ATTACHMENT_DISPATCH));
  const raw = { prepare: "prepareHeaders", store: "storeHeaders" };
  for (const name of TEXT_ATTACHMENT_COMMANDS) {
    const short = name.slice("e2ee_text_attachment_".length);
    const headers = raw[short as keyof typeof raw];
    // Android has no raw body: the same command, as a plain base64 call.
    const base64 =
      short === "prepare"
        ? `        if (this.#transport.nativeBlobTransfer) {\n          const { channelId, name, mime, body } = p;\n          const plaintextBase64 = bytesToBase64(body);\n          return this.#invoke<Out>("${name}", {\n            channelId,\n            name,\n            mime,\n            plaintextBase64,\n          });\n        }\n`
        : "";
    const arm = headers
      ? `case "${name}": {\n        const p = args as Args["${name}"];\n${base64}        const headers = ${headers}(p);\n        return this.#invoke<Out>("${name}", p.body, {\n          headers,\n        });\n      }`
      : `case "${name}":\n        return this.#invoke<Out>("${name}", a);`;
    assert.equal(count(dispatch, arm), 1, `${name}: its one arm`);
  }
  // One #invoke each, and `_prepare`'s second (Android) one.
  assert.equal(
    count(dispatch, "this.#invoke"),
    TEXT_ATTACHMENT_COMMANDS.length + 1,
  );
  assert.equal(count(dispatch, "case "), TEXT_ATTACHMENT_COMMANDS.length);
  // A case label and an #invoke each, the two raw arms' type index, and
  // `_prepare`'s second #invoke.
  assert.equal(
    [...dispatch.matchAll(ATTACHMENT_LIT)].length,
    2 * TEXT_ATTACHMENT_COMMANDS.length + 3,
  );
  assert.match(
    dispatch,
    /default: \{\s*const _exhaustive: never = command;\s*return Promise\.reject\(\{ source: "client", reason: "not_allowed" \}\);\s*\}/,
  );
});

test("S14: outside its dispatches a file command is named only by the seam's calls and the raw routes", () => {
  const dispatch = member(SRC, ATTACHMENT_DISPATCH);
  const dAt = SRC.indexOf(dispatch);
  // R1: the chunked dispatch's arms are pinned above
  const chunked = member(SRC, CHUNKED_DISPATCH);
  const cAt = SRC.indexOf(chunked);
  const block = [SRC.indexOf(BEGIN), SRC.indexOf(END)];
  const calls = new Map<string, number>();
  const chunkedCalls = new Map<string, number>();
  const routes: [string, string][] = [];
  const classes = ["ElectronTransport", "CapacitorTransport"].map((name) => {
    const body = member(
      member(SRC, new RegExp(`\\nclass ${name} implements NativeTransport `)),
      /\n {2}async invoke<T>\(/,
    );
    return {
      name,
      at: SRC.indexOf(body),
      end: SRC.indexOf(body) + body.length,
    };
  });
  for (const m of SRC.matchAll(ATTACHMENT_LIT)) {
    const at = m.index!;
    if (at >= dAt && at < dAt + dispatch.length) continue;
    if (at >= cAt && at < cAt + chunked.length) {
      assert.ok(Object.hasOwn(CHUNKED_CALLS, m[1]), `${m[1]} in R1's dispatch`);
      continue;
    }
    const route = classes.find((c) => at > c.at && at < c.end);
    if (route) {
      routes.push([route.name, m[1]]);
      continue;
    }
    assert.ok(at > block[0] && at < block[1], `${m[1]} outside the seam`);
    if (Object.hasOwn(CHUNKED_CALLS, m[1])) {
      assert.match(
        SRC.slice(0, at),
        /this\.#protectedChunkedInvoke\(\s*$/,
        `${m[1]} (offset ${at}) is not a chunked seam call's command`,
      );
      chunkedCalls.set(m[1], (chunkedCalls.get(m[1]) ?? 0) + 1);
      continue;
    }
    assert.match(
      SRC.slice(0, at),
      /this\.#protectedAttachmentInvoke\(\s*$/,
      `${m[1]} (offset ${at}) is not a call's command`,
    );
    calls.set(m[1], (calls.get(m[1]) ?? 0) + 1);
  }
  assert.deepEqual(routes, RAW_ROUTES);
  for (const [name, n] of Object.entries(ATTACHMENT_CALLS)) {
    assert.equal(calls.get(name) ?? 0, n, name);
  }
  assert.equal(
    count(SRC, "this.#protectedAttachmentInvoke("),
    Object.values(ATTACHMENT_CALLS).reduce((a, b) => a + b, 0),
    "every call names its command with a literal",
  );
  for (const name of TEXT_CHUNKED_COMMANDS) {
    assert.equal(chunkedCalls.get(name) ?? 0, 1, name);
  }
  assert.equal(
    count(SRC, "this.#protectedChunkedInvoke("),
    TEXT_CHUNKED_COMMANDS.length,
    "every chunked call names its command with a literal",
  );
});

test("S14: the transports carry file bytes only on the pinned raw routes; Android's transfers are Android-only", () => {
  const cls = (name: string) =>
    member(SRC, new RegExp(`\\nclass ${name} implements NativeTransport `));
  const electron = stripComments(
    member(cls("ElectronTransport"), /\n {2}async invoke<T>\(/),
  );
  assert.match(
    electron,
    /\} else if \(command === "e2ee_text_attachment_prepare"\) \{\s*payload = \{ \.\.\.prepareArgsOf\(headers\), body: args \};\s*\} else if \(command === "e2ee_text_attachment_store"\) \{\s*payload = \{ \.\.\.storeArgsOf\(headers\), body: args \};\s*\} else \{\s*throw \{ type: "invalid_argument", field: "args" \};/,
  );
  for (const [method, type] of [
    ["protectedAttachmentUpload", "NativeUploadAnswer"],
    ["protectedAttachmentFetch", "NativeFetchAnswer"],
  ]) {
    // The parameter type holds a brace, so the method is matched whole.
    assert.match(
      stripComments(cls("CapacitorTransport")),
      new RegExp(
        String.raw`\n {2}async ${method}\(request: \{[^}]*\}\): Promise<${type}> \{\s*if \(Capacitor\.getPlatform\(\) !== "android"\) throw \{ type: "unavailable" \};\s*try \{\s*const \{ json \} = await this\.#plugin\.${method}\(request\);\s*return JSON\.parse\(json\) as ${type};\s*\} catch \(error\) \{\s*this\.#rethrow\(error\);\s*\}\s*\}`,
      ),
      method,
    );
    assert.equal(count(SRC, `#plugin.${method}(`), 1, method);
    assert.equal(count(cls("TauriTransport"), method), 0);
    assert.equal(count(cls("ElectronTransport"), method), 0);
  }
});

test("S14: a file is encrypted in prepare only; the upload and fetch never do", () => {
  const upload = stripComments(
    SRC.slice(
      SRC.indexOf("\n  async uploadProtectedAttachment("),
      SRC.indexOf("\n  #protectedBlobsUrl("),
    ),
  );
  assert.ok(upload.length > 500, "upload members lifted");
  assert.equal(count(upload, "_prepare"), 0);
  assert.equal(count(upload, "e2ee_text_attachment_ciphertext"), 1);
  // Re-pinned (F1 fix round L2): every attempt of one upload runs under one
  // total limit, so a post takes that limit's signal; the attach does not.
  // Each attempt asks the attach gate again (M2 / L5).
  assert.match(
    upload,
    /const send = \(post: \(until: AbortSignal\) => Promise<BlobAnswer>\) =>\s*withDeadline\(PROTECTED_UPLOAD_TOTAL_MS, signal, \(until\) =>\s*uploadSameBytes\(\{\s*post: \(\) => \{\s*this\.#protectedRequireAttach\(channelId\);\s*return post\(until\);\s*\},\s*gate,\s*channelId,\s*signal: until,\s*\}\),\s*\);/,
  );
  assert.equal(count(upload, "uploadSameBytes("), 1);
  assert.match(
    upload,
    /const post = \(until: AbortSignal\) =>\s*postBlob\(\{\s*url,\s*authHeader,\s*authValue,\s*bytes,\s*signal: until,\s*onProgress,\s*\}\);\s*const id = await send\(post\);\s*await attaching\(\(\) =>\s*this\.#protectedAttachmentInvoke\("e2ee_text_attachment_attach", \{\s*channelId,\s*localId,\s*blobId: id,\s*\}\),?\s*\);\s*blobId = id;/,
    "one ciphertext, re-posted as is, attached after the answer",
  );
  // Every call that attaches (the desktop attach, Android's whole transfer)
  // goes through `attaching`: after the file's earlier ones settled, and only
  // for its newest upload. The id counts only if nothing aborted meanwhile.
  assert.match(
    upload,
    /const upload = this\.#ptFiles\.uploading\(channelId, localId\);\s*if \(upload === null\) \{\s*throw /,
  );
  assert.match(
    upload,
    /const attaching = <T>\(\s*call: \(\) => Promise<T>,\s*until: AbortSignal = signal,\s*\): Promise<T> =>\s*this\.#ptAttaches\.run\(key, async \(\) => \{\s*throwIfAborted\(until\);\s*if \(!this\.#ptFiles\.isCurrent\(channelId, localId, upload\)\) \{\s*throw new ProtectedAttachmentError\(\{ code: "aborted" \}\);\s*\}\s*return call\(\);\s*\}\);/,
  );
  // Re-pinned (L3b): the 429 gate is asked again after the wait for the
  // file's earlier native call, whose answer may have been a 429.
  assert.match(
    upload,
    /const post = \(until: AbortSignal\) =>\s*attaching\(async \(\) => \{\s*gate\.check\("upload", channelId\);\s*return nativeUploadAnswer\(\s*await native\.call\(this\.#transport, request\),\s*\);\s*\}, until\);\s*blobId = await send\(post\);/,
  );
  // The attach gate: at the call, and again once the upload has its slot,
  // before its blob id is made unknown and before the ciphertext is read.
  assert.match(
    upload,
    /await this\.#protectedRequireFiles\(\);\s*throwIfAborted\(opts\?\.signal\);\s*this\.#protectedRequireAttach\(channelId\);/,
  );
  assert.match(
    upload,
    /throwIfAborted\(signal\);\s*this\.#protectedRequireAttach\(channelId\);\s*const upload = /,
  );
  assert.match(
    upload,
    /throwIfAborted\(signal\);\s*this\.#ptFiles\.attached\(channelId, localId, blobId, upload\);\s*return blobId;/,
  );
  assert.equal(count(SRC, "#ptAttaches.run("), 1);
  assert.equal(count(SRC, "#ptFiles.attached("), 1);
  assert.equal(count(upload, "native.call("), 1);
  // No second route: never Autumn's plain or DM upload.
  const block = seamCode();
  for (const t of [
    "#uploadBlob(",
    "uploadPrepared",
    "/e2ee`",
    "/attachments",
  ]) {
    assert.equal(count(block, t), 0, `no ${t} in the seam`);
  }
});

test("S14: the fetch is fetchToNative over the pinned ports, nothing buffered here", () => {
  const body = stripComments(member(SRC, /\n {2}async #protectedFetch\(/));
  assert.match(body, /return fetchToNative\(\{/);
  assert.match(
    body,
    /cache: "no-store",\s*redirect: "error",\s*signal: abort,/,
  );
  for (const t of ["arrayBuffer", ".blob()", ".text()", ".json()"]) {
    assert.equal(count(body, t), 0, `no ${t}`);
  }
  // The shield gate and the limits: desktop's are in fetchToNative (its own
  // spec), handed the channel's shield; Android's native call has both here.
  assert.match(
    body,
    /const ready = \(\) => this\.protectedFetchAllowed\(channelId\);/,
  );
  assert.match(
    body,
    /throwIfAborted\(signal\);\s*requireReady\(ready\);\s*gate\.check\("fetch", channelId\);/,
  );
  assert.match(
    body,
    /return withDeadline\(PROTECTED_NATIVE_FETCH_TOTAL_MS, signal, async \(\) =>\s*nativeFetchResult\(/,
  );
  assert.match(body, /\n\s*ready,\s*gate,\s*channelId,\s*signal,\s*\}\);/);
  const asked = stripComments(
    member(SRC, /\n {2}async fetchProtectedAttachment\(/),
  );
  assert.match(
    asked,
    /try \{\s*throwIfAborted\(opts\?\.signal\);\s*requireReady\(\(\) => this\.protectedFetchAllowed\(channelId\)\);\s*await this\.#protectedRequireFiles\(\);/,
    "not ready: refused before any native call, the capability included",
  );
  assert.match(
    SRC,
    /readonly #ptFetches = new TransferLimiter\(PROTECTED_FETCHES_IN_FLIGHT\);/,
  );
  assert.equal(count(SRC, "this.#ptFetches.run("), 1, "one way to fetch");
  assert.equal(count(SRC, "this.#protectedFetch("), 1);
});

test("S14: a dispose stops the transfers and forgets the prepared files, through the manager's life", () => {
  const reset = stripComments(
    member(SRC, /\n {2}#protectedFilesReset\(\): void /),
  );
  // R1 W4F: the reset also stops the chunked channel downloads and saves
  assert.match(
    reset,
    /^\{\s*this\.#ptFetches\.clear\(\);\s*this\.#ptUploads\.clear\(\);\s*this\.#ptFiles\.clear\(\);\s*this\.#chunked\.forgetKind\("channel"\);\s*\}$/,
  );
  // Hooked before the manager is built; S8 pins that a dispose aborts it.
  assert.match(
    stripComments(member(SRC, /\n {2}#protectedEnsureManager\(\): void /)),
    /const life = new AbortController\(\);\s*const filesOver = \(\) => this\.#protectedFilesReset\(\);\s*life\.signal\.addEventListener\("abort", filesOver, \{ once: true \}\);/,
  );
  assert.equal(count(SRC, "this.#protectedFilesReset()"), 1);
  // Every file operation needs that manager.
  const require = stripComments(
    member(SRC, /\n {2}async #protectedRequireFiles\(\): Promise<void> /),
  );
  assert.match(require, /if \(!available \|\| !this\.#ptManager\) \{\s*throw /);
  // 6, and R1 W4F's chunked channel fetch and save
  assert.equal(count(SRC, "await this.#protectedRequireFiles();"), 8);
});

// The members below are lifted out of the source and RUN.

interface FileHarness {
  kind: ShellTransportKind;
  capable: boolean;
  info: { serverProtected: boolean; locallyPinned: boolean } | null;
  native: [string, Record<string, unknown>, Record<string, string> | null][];
  answers: Record<string, (a: Record<string, unknown>) => unknown>;
  changed: number;
  latched: number;
  /** `protectedFileStates.fetched` calls. */
  fetched: unknown[][];
  /** What `protectedFileStates.get` knows, by `channel/message/idx`. */
  sizes: Map<string, { size: number }>;
  transport: Record<string, unknown>;
  /** The manager's view of CH; its native verdict decides the shield. */
  view: ReturnType<typeof greenView>;
  permitted: boolean;
  stripped: boolean;
  flag: object;
  tank: { stage: string } | undefined;
  /** What `protectedShieldServer` answers for CH. */
  server: ShieldServerFlags | undefined;
  protectedFetchAllowed(c: string): boolean;
  cancelProtectedSend(c: string, key: string): void;
  protectedAttachmentsAvailable(): Promise<boolean>;
  prepareProtectedAttachments(c: string, f: unknown[]): Promise<PreparedFile[]>;
  uploadProtectedAttachment(
    c: string,
    p: unknown,
    o?: { signal?: AbortSignal; onProgress?: (f: number) => void },
  ): Promise<string>;
  checkProtectedBudget(
    c: string,
    ids: string[],
    t: string,
    r: string[],
  ): Promise<void>;
  releaseProtectedAttachments(c: string, cid: string): Promise<number>;
  fetchProtectedAttachment(
    c: string,
    m: string,
    i: number,
    o?: { signal?: AbortSignal },
  ): Promise<unknown>;
  exportProtectedAttachment(c: string, m: string, i: number): Promise<boolean>;
  protectedAttachmentUrl(c: string, m: string, i: number): string | undefined;
  send(data: unknown, key?: string): Promise<unknown>;
  port(): {
    blobIds(c: string, ids: string[]): string[] | null;
    release(c: string, cid: string): Promise<number>;
    reupload(c: string, ids: string[], s?: AbortSignal): Promise<string[]>;
  };
  manager: Record<string, unknown>;
}
type PreparedFile = { localId: string; ciphertextSize: number };

const CH = "01CHANNEL0000000000000000A";
const BLOB = "01BLOB00000000000000000000";

/** A manager view whose shield is `protected` (design 9.1 step 8). */
const greenView = (over: Record<string, unknown> = {}) => ({
  channelId: CH,
  seatListError: null as string | null,
  groupError: null as string | null,
  native: {
    verdict: "ok",
    state: "active",
    self_seated: true,
    roster_matches_list: true,
    owner_pin: { status: "pinned" },
    members: [],
    group_id: "G",
    epoch: 1,
    ...over,
  } as Record<string, unknown> | null,
  serverGroup: null as Record<string, unknown> | null,
});

function fileHarness(
  platform = "web",
  ambient: {
    fetch?: unknown;
    xhr?: unknown;
    stored?: Set<string>;
  } = {},
): FileHarness {
  const slice = SRC.slice(
    SRC.indexOf("\n  #protectedAttachmentInvoke<"),
    SRC.indexOf("\n  /**", SRC.indexOf("\n  protectedAttachmentUrl(") + 1),
  );
  const lifted = [
    /\n {2}async handleProtectedSend\(/,
    /\n {2}#protectedSendStored\(/,
    /\n {2}#protectedFilesManager\(/,
    /\n {2}cancelProtectedSend\(/,
    /\n {2}async #protectedSending</,
  ].map((head) => memberDecl(SRC, head));
  // Its return type holds a brace-free union, its body is matched whole.
  const sendFiles = memberDecl(SRC, /\n {2}#protectedSendFiles\(/);
  const portAt = SRC.indexOf("\n      attachments: {") + 1;
  const portBrace = SRC.indexOf("{", portAt);
  const port = SRC.slice(portBrace, matchBrace(SRC, portBrace));
  const ts = `class Harness {
  kind = "tauri"; capable = true; native = []; answers = {}; changed = 0; latched = 0;
  info = { serverProtected: true, locallyPinned: true };
  transport = { nativeBlobTransfer: false };
  manager = { calls: [], sendsFiles: true, send: async (...a) => { this.manager.calls.push(a); return { messageId: "M", raw: {} }; },
    recovering: false, refuseWhileRecovering: (channelId) => {
      if (this.manager.recovering) throw { source: "native", error: { type: "recovery_pending", channel_id: channelId } };
    } };
  #client = {
    user: { id: "U" },
    authenticationHeader: ["X-Session-Token", "tok"],
    configuration: { features: { autumn: { url: "https://autumn" } } },
    messages: { getOrCreate: (id) => ({ id }) },
    channels: { get: () => ({ havePermission: (p) => p === "UploadFiles" && this.permitted }) },
    isProtectedFlagStripped: () => this.stripped,
    protTanks: { get: () => this.tank },
    server: () => this.server,
  };
  server = undefined;
  view = greenView();
  permitted = true;
  stripped = false;
  flag = { enabled: true, attachments: true };
  tank = undefined;
  protectedChannels = { get: (id) => (id === "${CH}" ? this.view : undefined) };
  protectedFlag() { return this.flag; }
  #ptSends = new Map();
  get #transport() { return this.transport; }
  #ptManager = null;
  #protectedEnsureManager() { this.#ptManager = this.manager; }

  #ptFilesAsked = null;
  #ptFilesOk = false;
  #ptFiles = new B.ProtectedFileTracker();
  #chunked = { forgetKind() {} };
  #ptFetches = new B.TransferLimiter(B.PROTECTED_FETCHES_IN_FLIGHT);
  #ptUploads = new B.TransferLimiter(B.PROTECTED_UPLOADS_IN_FLIGHT);
  #ptAttaches = new B.SerialCalls();
  fetched = [];
  #ptFileGate = new B.RetryAfterGate();
  #protectedTransportKind() { return this.kind; }
  protectedTextCapable() { return this.capable; }
  #protectedPlatformChanged() { this.changed++; }
  #protectedChannelInfo() { return this.info; }
  #raiseStoreOwnedByAnotherAccount() { this.latched++; }
  #invoke(command, args, options) {
    this.native.push([command, args, options?.headers ?? null]);
    const answer = this.answers[command];
    if (!answer) return Promise.reject({ type: "invalid_argument", field: "command" });
    return Promise.resolve().then(() => answer(args));
  }
  send(data, key = "K") {
    return this.handleProtectedSend({ id: "${CH}", noteOwnMessage() {} }, data, key);
  }
  port() { const life = new AbortController().signal; return ${port}; }
  ${lifted.join("\n  ")}
  ${sendFiles}
  ${slice}
}`;
  const names = Object.keys(Bridge);
  const fetched: unknown[][] = [];
  const sizes = new Map<string, { size: number }>();
  const Cls = new Function(
    "B",
    "TEXT_ATTACHMENT_COMMANDS",
    "Capacitor",
    "fetch",
    "XMLHttpRequest",
    "globalThis",
    "bytesToBase64",
    "protectedFileStates",
    "isChunkedSize",
    "canAttach",
    "encryptedLimit",
    "computeShieldState",
    "shieldInputsFromView",
    "protectedShieldServer",
    "greenView",
    "isProtectedSendError",
    "toProtectedSendError",
    "sendStoreKey",
    "ProtectedChannelUnavailable",
    "ProtectedFieldRefusedClient",
    ...names,
    `${stripTypeScriptTypes(ts)}\nreturn Harness;`,
  )(
    Bridge,
    TEXT_ATTACHMENT_COMMANDS,
    { getPlatform: () => platform },
    ambient.fetch,
    ambient.xhr,
    {
      localStorage: {
        getItem: (k: string) => (ambient.stored?.has(k) ? "{}" : null),
      },
    },
    (b: Uint8Array) => Buffer.from(b).toString("base64"),
    {
      fetched: (...a: unknown[]) => fetched.push(a),
      get: (c: string, m: string, i: number) => sizes.get(`${c}/${m}/${i}`),
    },
    isChunkedSize,
    canAttach,
    // P4 send: `#protectedRequireAttach` passes it to `canAttach`
    encryptedLimit,
    computeShieldState,
    shieldInputsFromView,
    (client: { server(): unknown }) => client.server(),
    greenView,
    isProtectedSendError,
    toProtectedSendError,
    (u: string, c: string, k: string) => `protected-send:${u}:${c}:${k}`,
    class extends Error {},
    class extends Error {
      readonly field: string;
      constructor(field: string) {
        super("ProtectedFieldRefusedClient");
        this.field = field;
      }
    },
    ...names.map((n) => (Bridge as Record<string, unknown>)[n]),
  );
  // `postBlob` builds its own XHR.
  if (ambient.xhr)
    (globalThis as Record<string, unknown>).XMLHttpRequest = ambient.xhr;
  const h = new Cls() as FileHarness;
  h.fetched = fetched;
  h.sizes = sizes;
  h.answers.e2ee_text_attachment_capability = () => 1;
  return h;
}

const aFile = (bytes: number, name = "a.png", type = "image/png") => {
  const state = { reads: 0 };
  return {
    state,
    file: {
      name,
      type,
      size: bytes,
      arrayBuffer: async () => (state.reads++, new ArrayBuffer(bytes)),
    },
  };
};

const commands = (h: FileHarness) =>
  h.native.map(([c]) => c.replace("e2ee_text_attachment_", ""));

const codeOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof Bridge.ProtectedAttachmentRefused) return error.reason;
    assert.ok(
      error instanceof Bridge.ProtectedAttachmentError,
      `typed, got ${JSON.stringify(error)} ${String(error)}`,
    );
    return error.failure.code;
  }
  return assert.fail("did not reject");
};

/** XHRs that answer from a list; each records its length header and body. */
function xhrClass(answers: { status: number; text: string }[]) {
  const sent: { length: string; size: number }[] = [];
  return {
    sent,
    Xhr: class {
      status = 0;
      responseText = "";
      timeout = 0;
      upload = { addEventListener: () => undefined };
      #end = () => undefined as void;
      #length = "";
      addEventListener(_t: string, l: () => void) {
        this.#end = l;
      }
      open() {}
      setRequestHeader(n: string, v: string) {
        if (n === "x-blob-length") this.#length = v;
      }
      send(body: FormData) {
        sent.push({
          length: this.#length,
          size: (body.get("file") as File).size,
        });
        const a = answers[Math.min(sent.length, answers.length) - 1];
        this.status = a.status;
        this.responseText = a.text;
        this.#end();
      }
      abort() {
        this.#end();
      }
    },
  };
}

const READY_PREPARE = (a: unknown) => {
  const n =
    a instanceof Uint8Array
      ? a.byteLength
      : Buffer.from(
          (a as { plaintextBase64: string }).plaintextBase64,
          "base64",
        ).length;
  return { localId: `L${n}`, size: n, ciphertextSize: n + 332 };
};

test("S14 run: the capability is asked once, only when capable, never on iOS; any error is no", async () => {
  const h = fileHarness();
  h.capable = false;
  assert.equal(await h.protectedAttachmentsAvailable(), false);
  assert.deepEqual(h.native, [], "not capable yet: not asked");
  assert.equal(h.protectedAttachmentUrl(CH, "M", 0), undefined);
  h.capable = true;
  assert.equal(h.protectedAttachmentUrl(CH, "M", 0), undefined, "not known");
  assert.deepEqual(
    await Promise.all([
      h.protectedAttachmentsAvailable(),
      h.protectedAttachmentsAvailable(),
    ]),
    [true, true],
  );
  await h.protectedAttachmentsAvailable();
  assert.deepEqual(commands(h), ["capability"]);
  assert.equal(h.changed, 1, "readers of the URL re-run");
  assert.equal(
    h.protectedAttachmentUrl(CH, "M", 0),
    `https://e2ee-att.localhost/c/${CH}/M/0`,
  );
  h.capable = false;
  assert.equal(await h.protectedAttachmentsAvailable(), false);
  assert.equal(h.protectedAttachmentUrl(CH, "M", 0), undefined);

  const old = fileHarness();
  old.answers = {};
  assert.equal(await old.protectedAttachmentsAvailable(), false);
  assert.equal(await old.protectedAttachmentsAvailable(), false);
  assert.deepEqual(commands(old), ["capability"], "once, also for a no");
  assert.equal(old.protectedAttachmentUrl(CH, "M", 0), undefined);

  const ios = fileHarness("ios");
  ios.kind = "capacitor";
  assert.equal(await ios.protectedAttachmentsAvailable(), false);
  assert.deepEqual(ios.native, [], "iOS is never asked");
  const android = fileHarness("android");
  android.kind = "capacitor";
  assert.equal(await android.protectedAttachmentsAvailable(), true);
  assert.equal(
    android.protectedAttachmentUrl(CH, "M", 1),
    `/_e2ee-att/c/${CH}/M/1`,
  );
});

test("S14 run (R1): a chunked channel file never takes the one-shot fetch or URL", async () => {
  const h = fileHarness("web", { fetch: () => assert.fail("fetched") });
  assert.equal(await h.protectedAttachmentsAvailable(), true);
  h.sizes.set(`${CH}/M/0`, { size: 90_000_001 });
  h.sizes.set(`${CH}/M/1`, { size: 90_000_000 });
  assert.equal(h.protectedAttachmentUrl(CH, "M", 0), undefined);
  assert.equal(
    h.protectedAttachmentUrl(CH, "M", 1),
    `https://e2ee-att.localhost/c/${CH}/M/1`,
  );
  assert.equal(
    await codeOf(h.fetchProtectedAttachment(CH, "M", 0)),
    "not_available",
  );
  assert.deepEqual(commands(h), ["capability"], "nothing else asked");
  assert.deepEqual(h.fetched, []);
});

/** `#protectedChunkedInvoke` and its dispatch, lifted out and RUN. */
function chunkedHarness(android: boolean) {
  const ts = `class H {
  capable = true; android = ${android}; latched = 0; native = [];
  answer = () => "ready";
  transport = Object.fromEntries(
    ${JSON.stringify(Object.values(CHUNKED_CALLS))}.map((m) => [m, (a) => this.#reach(m, a)]),
  );
  get #transport() { return this.transport; }
  #reach(name, args) {
    this.native.push(name);
    return Promise.resolve().then(() => this.answer(name, args));
  }
  #chunkedAndroid() { return this.android; }
  protectedTextCapable() { return this.capable; }
  #raiseStoreOwnedByAnotherAccount() { this.latched++; }
  #invoke(command, args) { return this.#reach(command, args); }
  call(cmd, args) { return this.#protectedChunkedInvoke(cmd, args); }
  ${memberDecl(SRC, CHUNKED_INVOKE)}
  ${memberDecl(SRC, CHUNKED_DISPATCH)}
}`;
  const H = new Function(
    "TEXT_CHUNKED_COMMANDS",
    `${stripTypeScriptTypes(ts)}\nreturn H;`,
  )(TEXT_CHUNKED_COMMANDS);
  return new H() as {
    capable: boolean;
    latched: number;
    native: string[];
    answer: (name: string, args: unknown) => unknown;
    call(cmd: string, args: Record<string, unknown>): Promise<unknown>;
  };
}

test("S14 run (R1): a chunked channel command reaches native only when capable, on its own route; a foreign store latches", async () => {
  const why = async (work: Promise<unknown>) => {
    try {
      await work;
    } catch (error) {
      const e = error as { reason?: string; type?: string };
      return e.reason ?? e.type;
    }
    return "resolved";
  };
  for (const android of [false, true]) {
    const h = chunkedHarness(android);
    h.capable = false;
    for (const c of TEXT_CHUNKED_COMMANDS) {
      assert.equal(await why(h.call(c, { idx: 0 })), "not_capable", c);
    }
    assert.deepEqual(h.native, [], "not capable: nothing reaches native");
    for (const c of ["e2ee_text_attachment_prepare", "e2ee_network_metered"]) {
      assert.equal(await why(h.call(c, {})), "not_allowed", c);
    }
    h.capable = true;
    for (const c of TEXT_CHUNKED_COMMANDS) {
      assert.equal(await h.call(c, { idx: 0 }), "ready", c);
    }
    assert.deepEqual(
      h.native,
      android ? Object.values(CHUNKED_CALLS) : [...TEXT_CHUNKED_COMMANDS],
    );
    assert.equal(h.latched, 0);
    h.answer = () => {
      throw { type: "transfer_busy" };
    };
    assert.equal(
      await why(h.call("e2ee_text_attachment_fetch_chunked", {})),
      "transfer_busy",
      "the native error, unchanged",
    );
    assert.equal(h.latched, 0, "only a foreign store latches");
    h.answer = () => {
      throw { type: "mls_store_owned_by_another_account" };
    };
    assert.equal(
      await why(h.call("e2ee_text_attachment_save_chunked", {})),
      "mls_store_owned_by_another_account",
    );
    assert.equal(h.latched, 1);
  }
});

test("S14 run: without a manager (signed out, not built) every file operation is refused", async () => {
  const h = fileHarness();
  h.manager = null as never;
  const f = aFile(5);
  assert.equal(
    await codeOf(h.prepareProtectedAttachments(CH, [f.file])),
    "not_available",
  );
  assert.equal(f.state.reads, 0);
  for (const work of [
    () => h.uploadProtectedAttachment(CH, { localId: "L", ciphertextSize: 1 }),
    () => h.fetchProtectedAttachment(CH, "M", 0),
    () => h.exportProtectedAttachment(CH, "M", 0),
    () => h.releaseProtectedAttachments(CH, "CID"),
    () => h.checkProtectedBudget(CH, [], "", []),
  ]) {
    assert.equal(await codeOf(work()), "not_available");
  }
  assert.deepEqual(commands(h), ["capability"]);
});

test("S14 run: prepare refuses anything but a protected channel before a byte is read", async () => {
  for (const [info, reason] of [
    [null, "not_protected"],
    [{ serverProtected: false, locallyPinned: false }, "not_protected"],
    [{ serverProtected: false, locallyPinned: true }, "flag_stripped"],
  ] as const) {
    const h = fileHarness();
    h.info = info;
    const f = aFile(5);
    assert.equal(
      await codeOf(h.prepareProtectedAttachments(CH, [f.file])),
      reason,
    );
    assert.equal(f.state.reads, 0);
    assert.deepEqual(h.native, []);
  }
  const no = fileHarness();
  no.answers = {};
  const f = aFile(5);
  assert.equal(
    await codeOf(no.prepareProtectedAttachments(CH, [f.file])),
    "not_available",
  );
  const many = fileHarness();
  assert.equal(
    await codeOf(
      many.prepareProtectedAttachments(CH, new Array(6).fill(f.file)),
    ),
    "too_many",
  );
  const big = fileHarness();
  const small = aFile(5);
  const huge = aFile(0);
  (huge.file as { size: number }).size = 20_971_521;
  assert.equal(
    await codeOf(big.prepareProtectedAttachments(CH, [small.file, huge.file])),
    "too_large",
  );
  assert.equal(f.state.reads + small.state.reads + huge.state.reads, 0);
  assert.deepEqual(commands(big), ["capability"], "nothing encrypted");
});

test("S14 run: prepare sends the bytes as a raw body with percent-encoded headers", async () => {
  const h = fileHarness();
  h.answers.e2ee_text_attachment_prepare = READY_PREPARE;
  const f = aFile(5, "a b.png", "");
  const prepared = await h.prepareProtectedAttachments(CH, [f.file]);
  assert.deepEqual(prepared, [
    {
      localId: "L5",
      size: 5,
      ciphertextSize: 337,
      name: "a b.png",
      mime: "application/octet-stream",
    },
  ]);
  const [command, body, headers] = h.native[1];
  assert.equal(command, "e2ee_text_attachment_prepare");
  assert.ok(body instanceof Uint8Array && body.byteLength === 5);
  assert.deepEqual(headers, {
    "x-channel-id": CH,
    "x-name": "a%20b.png",
    "x-mime": "application%2Foctet-stream",
  });
  h.answers.e2ee_text_attachment_prepare = () => {
    throw { type: "mls_store_owned_by_another_account" };
  };
  assert.equal(
    await codeOf(h.prepareProtectedAttachments(CH, [f.file])),
    "native",
  );
  assert.equal(h.latched, 1, "A-1");
});

test("S14 run: upload takes the ciphertext once, re-posts those bytes, then attaches; prepare is never called again", async () => {
  const { sent, Xhr } = xhrClass([
    { status: 400, text: '{"type":"ProtectedBlobInvalid"}' },
    { status: 201, text: `{"id":"${BLOB}"}` },
  ]);
  const h = fileHarness("web", { xhr: Xhr });
  h.answers.e2ee_text_attachment_prepare = READY_PREPARE;
  h.answers.e2ee_text_attachment_ciphertext = () => new ArrayBuffer(337);
  h.answers.e2ee_text_attachment_attach = () => null;
  const [file] = await h.prepareProtectedAttachments(CH, [aFile(5).file]);
  const seen: number[] = [];
  assert.equal(
    await h.uploadProtectedAttachment(CH, file, {
      onProgress: (p) => seen.push(p),
    }),
    BLOB,
  );
  assert.deepEqual(commands(h), [
    "capability",
    "prepare",
    "ciphertext",
    "attach",
  ]);
  assert.deepEqual(h.native[3][1], {
    channelId: CH,
    localId: "L5",
    blobId: BLOB,
  });
  assert.deepEqual(sent, [
    { length: "337", size: 337 },
    { length: "337", size: 337 },
  ]);
  assert.deepEqual(seen, [1]);
  assert.deepEqual(h.port().blobIds(CH, ["L5"]), [BLOB]);

  // A ciphertext that is not the prepared length is not sent at all.
  h.answers.e2ee_text_attachment_ciphertext = () => new ArrayBuffer(336);
  assert.equal(await codeOf(h.uploadProtectedAttachment(CH, file)), "native");
  assert.equal(sent.length, 2);
});

test("S14 run: a refused upload attaches nothing, is not retried, and goes nowhere else", async () => {
  const { sent, Xhr } = xhrClass([
    {
      status: 409,
      text: '{"type":"ProtectedStorageFull","used":1,"allowance":1}',
    },
  ]);
  const h = fileHarness("web", { xhr: Xhr, fetch: () => assert.fail("fetch") });
  h.answers.e2ee_text_attachment_prepare = READY_PREPARE;
  h.answers.e2ee_text_attachment_ciphertext = () => new ArrayBuffer(337);
  const [file] = await h.prepareProtectedAttachments(CH, [aFile(5).file]);
  assert.equal(
    await codeOf(h.uploadProtectedAttachment(CH, file)),
    "storage_full",
  );
  assert.equal(sent.length, 1);
  assert.ok(!commands(h).includes("attach"));
  assert.equal(h.port().blobIds(CH, ["L5"]), null);
  const stop = new AbortController();
  stop.abort();
  assert.equal(
    await codeOf(
      h.uploadProtectedAttachment(CH, file, { signal: stop.signal }),
    ),
    "aborted",
  );
  assert.equal(sent.length, 1);
});

test("S14 run: Android uploads and fetches natively; no ciphertext reaches JS", async () => {
  const h = fileHarness("android", {
    fetch: () => assert.fail("fetch"),
    xhr: class {
      constructor() {
        assert.fail("xhr");
      }
    },
  });
  h.kind = "capacitor";
  h.answers.e2ee_text_attachment_prepare = READY_PREPARE;
  const calls: unknown[] = [];
  let uploads = 0;
  h.transport = {
    nativeBlobTransfer: true,
    protectedAttachmentUpload: async (r: unknown) => {
      calls.push(r);
      return uploads++ === 0
        ? { status: 400, body: '{"type":"ProtectedBlobInvalid"}', blobId: null }
        : { status: 201, body: null, blobId: BLOB };
    },
    protectedAttachmentFetch: async (r: unknown) => {
      calls.push(r);
      return { status: 404, body: null, file: { idx: 1, state: "pending" } };
    },
  };
  const [file] = await h.prepareProtectedAttachments(CH, [aFile(5).file]);
  assert.equal(await h.uploadProtectedAttachment(CH, file), BLOB);
  const up = {
    channelId: CH,
    localId: "L5",
    url: `https://autumn/protected/${CH}/blobs`,
    authHeader: "X-Session-Token",
    authValue: "tok",
  };
  assert.deepEqual(calls, [up, up], "the same native file, twice");
  assert.deepEqual(await h.fetchProtectedAttachment(CH, "M", 1), {
    idx: 1,
    state: "pending",
  });
  assert.deepEqual(calls[2], {
    channelId: CH,
    messageId: "M",
    idx: 1,
    url: `https://autumn/protected/${CH}/blobs`,
    authHeader: "X-Session-Token",
    authValue: "tok",
  });
  assert.deepEqual(commands(h), ["capability", "prepare"]);
  assert.deepEqual(
    h.native[1].slice(1),
    [
      {
        channelId: CH,
        name: "a.png",
        mime: "image/png",
        plaintextBase64: "AAAAAAA=",
      },
      null,
    ],
    "a plain call: Android's bridge has no raw body",
  );
  assert.equal(
    await codeOf(h.exportProtectedAttachment(CH, "M", 1)),
    "not_available",
  );
});

/** An Android harness whose native uploads end only when told. */
async function androidUploads() {
  const h = fileHarness("android");
  h.kind = "capacitor";
  h.answers.e2ee_text_attachment_prepare = READY_PREPARE;
  const native: { end: (v: unknown) => void; fail: (e: unknown) => void }[] =
    [];
  /** What native holds: set when a POST ends in a 201, as Kotlin does. */
  const held: { blobId: string | null } = { blobId: null };
  h.transport = {
    nativeBlobTransfer: true,
    protectedAttachmentUpload: () =>
      new Promise((resolve, reject) => {
        native.push({
          end: (blobId) => {
            held.blobId = blobId as string;
            resolve({ status: 201, body: null, blobId });
          },
          fail: reject,
        });
      }),
  };
  const [file] = await h.prepareProtectedAttachments(CH, [aFile(5).file]);
  return { h, file, native, held };
}

const turns = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
const B1 = "01BLOB1";
const B2 = "01BLOB2";

test("S14 run (Android): an aborted upload's late attach leaves the id unknown; the next upload waits for it and lands last", async () => {
  const { h, file, native, held } = await androidUploads();
  const stop = new AbortController();
  const first = codeOf(
    h.uploadProtectedAttachment(CH, file, { signal: stop.signal }),
  );
  await turns();
  assert.equal(native.length, 1);
  stop.abort();
  assert.equal(await first, "aborted", "rejects at once");
  // The native POST still runs. The same file again: it must not join the
  // aborted one, nor post before that one settled.
  const second = h.uploadProtectedAttachment(CH, file);
  await turns();
  assert.equal(native.length, 1, "no second POST while the first runs");
  native[0].end(B1);
  await turns();
  assert.equal(held.blobId, B1, "the late attach landed");
  assert.equal(h.port().blobIds(CH, ["L5"]), null, "but is not known");
  assert.equal(
    await reasonOf(h.send({ content: "x", protectedFiles: ["L5"] })),
    "files_not_uploaded",
  );
  assert.equal(native.length, 2, "now the second POST");
  native[1].end(B2);
  assert.equal(await second, B2);
  assert.equal(held.blobId, B2);
  assert.deepEqual(h.port().blobIds(CH, ["L5"]), [B2], "native and JS agree");
});

test("S14 run (Android): an aborted upload that is not repeated keeps the send refused, whatever lands; a failed late call frees the next", async () => {
  const { h, file, native } = await androidUploads();
  const stop = new AbortController();
  const first = codeOf(
    h.uploadProtectedAttachment(CH, file, { signal: stop.signal }),
  );
  await turns();
  stop.abort();
  await first;
  native[0].end(B1);
  await turns();
  assert.equal(
    await reasonOf(h.send({ content: "x", protectedFiles: ["L5"] })),
    "files_not_uploaded",
  );
  // Again, aborted again, and this native call fails late.
  const stop2 = new AbortController();
  const again = codeOf(
    h.uploadProtectedAttachment(CH, file, { signal: stop2.signal }),
  );
  await turns();
  assert.equal(native.length, 2);
  stop2.abort();
  await again;
  const third = h.uploadProtectedAttachment(CH, file);
  native[1].fail({ type: "invalid_argument", field: "blob_id" });
  await turns();
  assert.equal(native.length, 3);
  native[2].end(B2);
  assert.equal(await third, B2);
  assert.deepEqual(h.port().blobIds(CH, ["L5"]), [B2]);
});

test("S14 run (Android): an upload aborted while it waits for an earlier one never posts", async () => {
  const { h, file, native } = await androidUploads();
  const stops = [new AbortController(), new AbortController()];
  const work = [];
  for (const stop of stops) {
    work.push(
      codeOf(h.uploadProtectedAttachment(CH, file, { signal: stop.signal })),
    );
    await turns();
    stop.abort();
    await turns();
  }
  assert.deepEqual(await Promise.all(work), ["aborted", "aborted"]);
  native[0].end(B1);
  await turns();
  assert.equal(native.length, 1);
});

test("S14 run (desktop): an upload aborted in a native call is not joined, and its id never counts", async () => {
  const { h, sent } = await uploaded([]);
  const [file] = await h.prepareProtectedAttachments(CH, [aFile(5).file]);
  const bytes = () => new ArrayBuffer(337);
  const hold: ((v: unknown) => void)[] = [];
  const held = () => new Promise((resolve) => hold.push(resolve));
  // Aborted while native reads the ciphertext: a new call starts over.
  h.answers.e2ee_text_attachment_ciphertext = held;
  const stop = new AbortController();
  const first = codeOf(
    h.uploadProtectedAttachment(CH, file, { signal: stop.signal }),
  );
  await turns();
  stop.abort();
  assert.equal(await first, "aborted");
  h.answers.e2ee_text_attachment_ciphertext = bytes;
  let got: unknown = "still waiting";
  h.uploadProtectedAttachment(CH, file).then(
    (id) => (got = id),
    (error) => (got = error),
  );
  for (let i = 0; i < 4; i++) await turns();
  assert.equal(got, BLOB, "its own upload, not the aborted one");
  hold[0](bytes());
  await turns();
  assert.equal(sent.length, 1, "the aborted one never posted");
  assert.deepEqual(h.port().blobIds(CH, ["L5"]), [BLOB]);

  // Aborted while native attaches: the late attach is not known here, and
  // the next upload attaches after it.
  h.answers.e2ee_text_attachment_attach = held;
  const stop2 = new AbortController();
  const again = codeOf(
    h.uploadProtectedAttachment(CH, file, { signal: stop2.signal }),
  );
  await turns();
  assert.equal(hold.length, 2);
  stop2.abort();
  assert.equal(await again, "aborted");
  const third = h.uploadProtectedAttachment(CH, file);
  await turns();
  assert.equal(hold.length, 2, "no second attach while the first runs");
  hold[1](null);
  await turns();
  assert.equal(h.port().blobIds(CH, ["L5"]), null);
  assert.equal(hold.length, 3);
  hold[2](null);
  assert.equal(await third, BLOB);
  assert.deepEqual(h.port().blobIds(CH, ["L5"]), [BLOB]);

  // Aborted in attach and not repeated: unknown for good.
  const stop3 = new AbortController();
  const last = codeOf(
    h.uploadProtectedAttachment(CH, file, { signal: stop3.signal }),
  );
  await turns();
  stop3.abort();
  await last;
  hold[3](null);
  await turns();
  assert.equal(h.port().blobIds(CH, ["L5"]), null);
});

test("S14 run (desktop): an aborted upload beside a newer one of the same file never attaches", async () => {
  const { h } = await uploaded([]);
  const [file] = await h.prepareProtectedAttachments(CH, [aFile(5).file]);
  const hold: ((v: unknown) => void)[] = [];
  h.answers.e2ee_text_attachment_ciphertext = () =>
    new Promise((resolve) => hold.push(resolve));
  const stop = new AbortController();
  const first = codeOf(
    h.uploadProtectedAttachment(CH, file, { signal: stop.signal }),
  );
  await turns();
  stop.abort();
  await first;
  const newer = h.uploadProtectedAttachment(CH, file);
  await turns();
  hold[0](new ArrayBuffer(337));
  await turns();
  hold[1](new ArrayBuffer(337));
  assert.equal(await newer, BLOB);
  assert.equal(commands(h).filter((c) => c === "attach").length, 1);
});

test("S14 run: a re-upload makes the old blob id unknown until it ends; a failed one leaves it unknown", async () => {
  const { h } = await uploaded([1]);
  assert.deepEqual(h.port().blobIds(CH, ["L1"]), [BLOB]);
  h.answers.e2ee_text_attachment_attach = () => {
    throw { type: "attachment_scope_mismatch" };
  };
  await assert.rejects(h.port().reupload(CH, ["L1"]));
  assert.equal(h.port().blobIds(CH, ["L1"]), null);
  assert.equal(
    await reasonOf(h.send({ content: "x", protectedFiles: ["L1"] })),
    "files_not_uploaded",
  );
  // A file this session did not prepare is not uploaded at all.
  assert.equal(
    await codeOf(
      h.uploadProtectedAttachment(CH, { localId: "L7", ciphertextSize: 9 }),
    ),
    "wrong_state",
  );
});

test("S14 run: fetch reads at most _expected_len, joins a second call, and reports what native said", async () => {
  let gets = 0;
  const urls: unknown[] = [];
  const answer = (n: number) => ({
    status: 200,
    headers: { get: () => null },
    body: new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(n));
        c.close();
      },
    }),
  });
  let length = 10;
  const h = fileHarness("web", {
    fetch: async (url: string, init: Record<string, unknown>) => {
      gets++;
      urls.push([url, init.headers, init.cache, init.redirect]);
      return answer(length);
    },
  });
  h.answers.e2ee_text_attachment_fetch_target = () => BLOB;
  h.answers.e2ee_text_attachment_expected_len = () => 10;
  h.answers.e2ee_text_attachment_store = () => ({ idx: 0, state: "ready" });
  h.answers.e2ee_text_attachment_unavailable = () => ({
    idx: 0,
    state: "pending",
  });
  const a = h.fetchProtectedAttachment(CH, "M", 0);
  const b = h.fetchProtectedAttachment(CH, "M", 0);
  assert.deepEqual(await Promise.all([a, b]), [
    { idx: 0, state: "ready" },
    { idx: 0, state: "ready" },
  ]);
  assert.equal(gets, 1);
  assert.deepEqual(urls[0], [
    `https://autumn/protected/${CH}/blobs/${BLOB}`,
    { "X-Session-Token": "tok" },
    "no-store",
    "error",
  ]);
  assert.deepEqual(commands(h), [
    "capability",
    "fetch_target",
    "expected_len",
    "store",
  ]);
  assert.deepEqual(h.native[3][2], {
    "x-channel-id": CH,
    "x-message-id": "M",
    "x-idx": "0",
  });
  length = 11;
  assert.deepEqual(await h.fetchProtectedAttachment(CH, "M", 0), {
    idx: 0,
    state: "pending",
  });
  assert.equal(commands(h).at(-1), "unavailable");
  h.answers.e2ee_text_attachment_fetch_target = () => {
    throw { type: "attachment_unavailable", state: "ready" };
  };
  assert.equal(
    await codeOf(h.fetchProtectedAttachment(CH, "M", 0)),
    "wrong_state",
  );
  assert.equal(gets, 2);
  // Every fetch that ended tells the shared file states; a refused one nothing.
  // Once per fetch, not per caller (L14: a caller may be gone by then).
  const told = (state: string) => [CH, "M", { idx: 0, state }];
  assert.deepEqual(h.fetched, [told("ready"), told("pending")]);
});

test("S14 run: budget, release and export are typed pass-throughs", async () => {
  const h = fileHarness();
  h.answers.e2ee_text_attachment_budget = () => null;
  h.answers.e2ee_text_attachment_release = () => 2;
  h.answers.e2ee_text_attachment_export = () => false;
  await h.checkProtectedBudget(CH, ["a"], "t", ["r"]);
  assert.equal(await h.releaseProtectedAttachments(CH, "CID"), 2);
  assert.equal(await h.exportProtectedAttachment(CH, "M", 3), false);
  assert.deepEqual(
    h.native.slice(1).map(([c, a]) => [c, a]),
    [
      [
        "e2ee_text_attachment_budget",
        { channelId: CH, localIds: ["a"], text: "t", replies: ["r"] },
      ],
      ["e2ee_text_attachment_release", { channelId: CH, cid: "CID" }],
      [
        "e2ee_text_attachment_export",
        { channelId: CH, messageId: "M", idx: 3 },
      ],
    ],
  );
  h.answers.e2ee_text_attachment_budget = () => {
    throw { type: "attachment_budget_exceeded" };
  };
  assert.equal(
    await codeOf(h.checkProtectedBudget(CH, [], "", [])),
    "budget_exceeded",
  );
});

/** A harness with one uploaded file per id. */
async function uploaded(ids: number[], ambient = {}) {
  const { Xhr, sent } = xhrClass([{ status: 201, text: `{"id":"${BLOB}"}` }]);
  const h = fileHarness("web", { ...ambient, xhr: Xhr });
  h.answers.e2ee_text_attachment_prepare = READY_PREPARE;
  h.answers.e2ee_text_attachment_ciphertext = (a) =>
    new ArrayBuffer(Number(String(a.localId).slice(1)) + 332);
  h.answers.e2ee_text_attachment_attach = () => null;
  for (const n of ids) {
    const [file] = await h.prepareProtectedAttachments(CH, [aFile(n).file]);
    await h.uploadProtectedAttachment(CH, file);
  }
  return { h, sent };
}

const reasonOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    assert.ok(isProtectedSendError(error), String(error));
    const f = error.failure as { source?: string; reason?: string };
    return f.reason ?? (f as { field?: string }).field;
  }
  return assert.fail("did not reject");
};

test("S14 run: a send takes only files uploaded for its channel, in order; files alone are a message", async () => {
  const { h } = await uploaded([1, 2]);
  const calls = () => h.manager.calls as unknown[][];
  assert.equal(await reasonOf(h.send({ content: "" })), "empty_message");
  assert.equal(
    await reasonOf(h.send({ content: " ", protectedFiles: [] })),
    "empty_message",
  );
  assert.equal(
    await reasonOf(h.send({ content: "x", protectedFiles: ["L1", "L9"] })),
    "files_unknown",
  );
  const [three] = await h.prepareProtectedAttachments(CH, [aFile(3).file]);
  assert.equal(
    await reasonOf(
      h.send({ content: "x", protectedFiles: ["L1", three.localId] }),
    ),
    "files_not_uploaded",
    "known, not uploaded: not the same refusal",
  );
  assert.equal(
    await reasonOf(h.send({ content: "x", protectedFiles: "L1" })),
    "invalid_files",
  );
  assert.equal(
    await reasonOf(h.send({ content: "x", attachments: ["L1"] })),
    "attachments",
    "the plaintext field stays refused",
  );
  assert.equal(calls().length, 0);
  await h.send({ content: "", protectedFiles: ["L2", "L1"] });
  // L4: every send carries the signal `cancelProtectedSend` fires.
  const opts = { signal: new AbortController().signal };
  const files = { localIds: ["L2", "L1"], blobIds: [BLOB, BLOB] };
  assert.deepEqual(calls(), [[CH, "", [], false, "K", files, opts]]);
  assert.equal(
    await reasonOf(h.send({ content: "x", protectedFiles: ["L1"] })),
    "files_unknown",
    "a delivered send's files are forgotten",
  );
  await h.send({ content: "text only" });
  assert.deepEqual(calls()[1], [
    CH,
    "text only",
    [],
    false,
    "K",
    undefined,
    opts,
  ]);
});

test("S14 run: a manager that does not carry files refuses the send instead of dropping them", async () => {
  const { h } = await uploaded([1]);
  delete h.manager.sendsFiles;
  assert.equal(
    await reasonOf(h.send({ content: "x", protectedFiles: ["L1"] })),
    "not_implemented",
  );
  assert.deepEqual(h.manager.calls, []);
});

test("S14 run: a stored send re-sends after a reload, file-only too, with files this session does not know", async () => {
  const stored = new Set([`protected-send:U:${CH}:K`]);
  const h = fileHarness("web", { stored });
  await h.send({ content: "" });
  await h.send({ content: "", protectedFiles: ["lost"] });
  await h.send({ content: "text", protectedFiles: ["lost"] });
  // Empty lists: "has files, only the stored entry may carry it". The flow
  // must be able to tell that from a text send (no files argument).
  const lost = { localIds: [], blobIds: [] };
  const opts = { signal: new AbortController().signal };
  assert.deepEqual(h.manager.calls, [
    [CH, "", [], false, "K", undefined, opts],
    [CH, "", [], false, "K", lost, opts],
    [CH, "text", [], false, "K", lost, opts],
  ]);
  delete h.manager.sendsFiles;
  assert.equal(
    await reasonOf(h.send({ content: "text", protectedFiles: ["lost"] })),
    "not_implemented",
  );
  assert.equal(
    await reasonOf(h.send({ content: "", protectedFiles: ["gone"] }, "K2")),
    "files_unknown",
    "another key is not stored",
  );
  assert.equal(
    await reasonOf(h.send({ content: "", protectedFiles: [1] })),
    "invalid_files",
  );
});

test("S14 run: the send flow's port re-uploads the same bytes under new blob ids, in order", async () => {
  const { h, sent } = await uploaded([1, 2]);
  h.answers.e2ee_text_attachment_release = () => 2;
  const port = h.port();
  const before = h.native.length;
  assert.equal(await port.release(CH, "CID"), 2);
  assert.deepEqual(await port.reupload(CH, ["L2", "L1"]), [BLOB, BLOB]);
  assert.deepEqual(commands(h).slice(before), [
    "release",
    "ciphertext",
    "attach",
    "ciphertext",
    "attach",
  ]);
  assert.deepEqual(
    sent.slice(2).map((s) => s.size),
    [334, 333],
  );
  // Unknown ids are named, before anything is uploaded.
  const at = h.native.length;
  await assert.rejects(port.reupload(CH, ["L1", "unknown"]), {
    source: "client",
    reason: "files_unknown",
    localIds: ["unknown"],
  });
  assert.equal(h.native.length, at);
  // The send's own signal stops it between two files.
  const stop = new AbortController();
  h.answers.e2ee_text_attachment_attach = () => (stop.abort(), null);
  await assert.rejects(
    port.reupload(CH, ["L1", "L2"], stop.signal),
    Bridge.ProtectedAttachmentError,
  );
  assert.deepEqual(commands(h).slice(at), ["ciphertext", "attach"]);
  assert.equal(port.blobIds("OTHER", ["L1"]), null);
});

test("S14 run: prepare and upload refuse unless canAttach and the permission say yes, before a byte moves", async () => {
  const cases: [string, (h: FileHarness) => void, string][] = [
    [
      "re-keying",
      (h) => (h.view = greenView({ verdict: "joining" })),
      "resecuring",
    ],
    ["loading", (h) => (h.view = undefined as never), "resecuring"],
    [
      "unseated",
      (h) => (h.view = greenView({ verdict: "not_seated" })),
      "not_seated",
    ],
    [
      "failed",
      (h) => (h.view = { ...greenView(), groupError: "bad_sig" }),
      "unverified",
    ],
    ["frozen", (h) => (h.tank = { stage: "Frozen" }), "frozen"],
    ["advert off", (h) => (h.flag = { enabled: true }), "flag_off"],
    ["stripped", (h) => (h.stripped = true), "flag_stripped"],
    ["no permission", (h) => (h.permitted = false), "not_permitted"],
  ];
  for (const [why, break_, reason] of cases) {
    const { h, sent } = await uploaded([1]);
    const f = aFile(5);
    const before = h.native.length;
    break_(h);
    assert.equal(
      await codeOf(h.prepareProtectedAttachments(CH, [f.file])),
      reason,
      why,
    );
    assert.equal(f.state.reads, 0, why);
    const file = { localId: "L1", ciphertextSize: 333 };
    assert.equal(
      await codeOf(h.uploadProtectedAttachment(CH, file)),
      reason,
      why,
    );
    assert.equal(h.native.length, before, `${why}: native not asked`);
    assert.equal(sent.length, 1, why);
    assert.deepEqual(
      h.port().blobIds(CH, ["L1"]),
      [BLOB],
      `${why}: the uploaded id still counts`,
    );
  }
  // Grace attaches; the advert's own limits apply here too.
  const { h } = await uploaded([]);
  h.tank = { stage: "Grace" };
  await h.prepareProtectedAttachments(CH, [aFile(5).file]);
  h.flag = {
    attachments: true,
    attachmentMaxSize: 4,
    attachmentsPerMessage: 1,
  };
  const f = aFile(5);
  assert.equal(
    await codeOf(h.prepareProtectedAttachments(CH, [f.file])),
    "too_large",
  );
  assert.equal(
    await codeOf(h.prepareProtectedAttachments(CH, [f.file, f.file])),
    "too_many",
  );
  assert.equal(f.state.reads, 0);
});

test("S14 run: while this device's own recovery is open no file is read, encrypted or uploaded, and the refusal is the one a message gets", async () => {
  const { h } = await uploaded([]);
  const refused = async (work: Promise<unknown>, at: string) => {
    const error = await work.then(
      () => assert.fail("did not reject"),
      (e: unknown) => e,
    );
    assert.equal(waitsForRecovery(error), true, at);
  };
  const manager = h.manager as { recovering: boolean };
  manager.recovering = true;
  const f = aFile(5);
  const encrypted = () => commands(h).includes("prepare");
  await refused(h.prepareProtectedAttachments(CH, [f.file]), "prepare");
  assert.equal(f.state.reads, 0);
  // It began while the file was read.
  manager.recovering = false;
  const slow = {
    ...f.file,
    arrayBuffer: async () => {
      manager.recovering = true;
      return new ArrayBuffer(5);
    },
  };
  await refused(h.prepareProtectedAttachments(CH, [slow]), "after the read");
  assert.equal(encrypted(), false, "nothing reached native");
  manager.recovering = false;
  const [file] = await h.prepareProtectedAttachments(CH, [aFile(5).file]);
  manager.recovering = true;
  await refused(h.uploadProtectedAttachment(CH, file), "upload");
  assert.ok(!commands(h).includes("ciphertext"));
});

test("S14 run: the attach gate is asked again after a file read, after a wait for a slot and before a re-send", async () => {
  // The file read takes a while; the channel re-keys meanwhile.
  const { h } = await uploaded([]);
  const f = aFile(5);
  const slow = {
    ...f.file,
    arrayBuffer: async () => {
      h.view = greenView({ verdict: "joining" });
      return new ArrayBuffer(5);
    },
  };
  assert.equal(
    await codeOf(h.prepareProtectedAttachments(CH, [slow])),
    "resecuring",
  );
  assert.ok(!commands(h).includes("prepare"), "nothing encrypted");
  h.view = greenView();

  // Two uploads hold the slots; the third waits.
  const files = [];
  for (const n of [1, 2, 3]) {
    files.push(...(await h.prepareProtectedAttachments(CH, [aFile(n).file])));
  }
  const hold: (() => void)[] = [];
  h.answers.e2ee_text_attachment_ciphertext = (a) =>
    new Promise((resolve) =>
      hold.push(() =>
        resolve(new ArrayBuffer(Number(String(a.localId).slice(1)) + 332)),
      ),
    );
  const work = files.map((file) =>
    h.uploadProtectedAttachment(CH, file).catch((e) => e.reason),
  );
  await turns();
  assert.equal(hold.length, 2);
  h.permitted = false;
  for (const end of hold) end();
  assert.deepEqual(await Promise.all(work), [
    "not_permitted",
    "not_permitted",
    "not_permitted",
  ]);
  assert.equal(commands(h).filter((c) => c === "ciphertext").length, 2);

  // Between two posts of one upload.
  const { sent, Xhr } = xhrClass([
    { status: 400, text: '{"type":"ProtectedBlobInvalid"}' },
  ]);
  const again = fileHarness("web", {
    xhr: class extends Xhr {
      send(body: FormData) {
        again.view = greenView({ verdict: "joining" });
        super.send(body);
      }
    },
  });
  again.answers.e2ee_text_attachment_prepare = READY_PREPARE;
  again.answers.e2ee_text_attachment_ciphertext = () => new ArrayBuffer(337);
  const [one] = await again.prepareProtectedAttachments(CH, [aFile(5).file]);
  assert.equal(
    await codeOf(again.uploadProtectedAttachment(CH, one)),
    "resecuring",
  );
  assert.equal(sent.length, 1, "not re-sent");
});

test("S14 run: no fetch unless the shield is protected or grace: no native call at all, not even the capability", async () => {
  const cases: [string, (h: FileHarness) => void, boolean][] = [
    ["protected", () => undefined, true],
    ["grace", (h) => (h.tank = { stage: "Grace" }), true],
    ["frozen", (h) => (h.tank = { stage: "Frozen" }), false],
    ["an unknown tank stage", (h) => (h.tank = { stage: "Later" }), false],
    ["joining", (h) => (h.view = greenView({ verdict: "joining" })), false],
    ["unseated", (h) => (h.view = greenView({ verdict: "not_seated" })), false],
    ["loading", (h) => (h.view = undefined as never), false],
    [
      "behind the server's epoch",
      (h) =>
        (h.view.serverGroup = {
          group_id: "G",
          current_epoch: 2,
          pending_removals: [],
        }),
      false,
    ],
    ["failed", (h) => (h.view.seatListError = "bad_sig"), false],
    ["stripped", (h) => (h.stripped = true), false],
    ["not capable", (h) => (h.capable = false), false],
    [
      "not protected",
      (h) => (h.info = { serverProtected: false, locallyPinned: false }),
      false,
    ],
    ["not cached", (h) => (h.info = null), false],
    [
      "in a Protected server that has not answered",
      (h) =>
        (h.server = { channelId: CH, snapshot: undefined, checking: false }),
      false,
    ],
  ];
  for (const [why, set, allowed] of cases) {
    const h = fileHarness("web", { fetch: () => assert.fail(why) });
    h.answers.e2ee_text_attachment_fetch_target = () => {
      throw { type: "attachment_busy" };
    };
    set(h);
    assert.equal(h.protectedFetchAllowed(CH), allowed, why);
    assert.equal(
      await codeOf(h.fetchProtectedAttachment(CH, "M", 0)),
      allowed ? "busy" : "not_ready",
      why,
    );
    assert.deepEqual(
      commands(h),
      allowed ? ["capability", "fetch_target"] : [],
      why,
    );
    assert.deepEqual(h.fetched, [], why);
  }
  // Android: the native transfer is not started either.
  const android = fileHarness("android");
  android.kind = "capacitor";
  android.transport = {
    nativeBlobTransfer: true,
    protectedAttachmentFetch: () => assert.fail("native fetch"),
  };
  android.view = greenView({ verdict: "joining" });
  assert.equal(
    await codeOf(android.fetchProtectedAttachment(CH, "M", 0)),
    "not_ready",
  );
  assert.deepEqual(android.native, []);
});

test("S14 run: a 404 that arrives while the channel re-keys is not reported; once ready it is", async () => {
  let status = 404;
  let rekey = true;
  const h: FileHarness = fileHarness("web", {
    fetch: async () => {
      if (rekey) h.view = greenView({ verdict: "joining" });
      return { status, headers: { get: () => null }, body: null };
    },
  });
  h.answers.e2ee_text_attachment_fetch_target = () => BLOB;
  h.answers.e2ee_text_attachment_expected_len = () => 10;
  h.answers.e2ee_text_attachment_unavailable = () => ({
    idx: 0,
    state: "pending",
  });
  for (status of [404, 410]) {
    h.view = greenView();
    assert.equal(
      await codeOf(h.fetchProtectedAttachment(CH, "M", 0)),
      "not_ready",
    );
  }
  assert.ok(!commands(h).includes("unavailable"), "nothing counted");
  assert.deepEqual(h.fetched, []);
  rekey = false;
  h.view = greenView();
  await h.fetchProtectedAttachment(CH, "M", 0);
  assert.equal(commands(h).filter((c) => c === "unavailable").length, 1);
});

test("S14 run: queued fetches of a closed channel are dropped unasked; a running one still reports", async () => {
  const answers: (() => void)[] = [];
  const h = fileHarness("web", {
    fetch: () =>
      new Promise((resolve) =>
        answers.push(() =>
          resolve({ status: 404, headers: { get: () => null }, body: null }),
        ),
      ),
  });
  h.answers.e2ee_text_attachment_fetch_target = () => BLOB;
  h.answers.e2ee_text_attachment_expected_len = () => 10;
  h.answers.e2ee_text_attachment_unavailable = () => ({
    idx: 0,
    state: "pending",
  });
  const stop = new AbortController();
  const work = [0, 1, 2, 3].map((i) =>
    codeOf(h.fetchProtectedAttachment(CH, "M", i, { signal: stop.signal })),
  );
  const kept = h.fetchProtectedAttachment(CH, "M", 3);
  await turns();
  assert.equal(answers.length, 2, "two at a time");
  stop.abort();
  assert.deepEqual(await Promise.all(work), new Array(4).fill("aborted"));
  for (const a of answers) a();
  await turns();
  assert.equal(answers.length, 3, "only the file someone still wants");
  answers[2]();
  assert.deepEqual(await kept, { idx: 0, state: "pending" });
  assert.equal(h.fetched.length, 3, "the running ones told the file states");
  const before = h.native.length;
  assert.equal(
    await codeOf(
      h.fetchProtectedAttachment(CH, "M", 4, { signal: stop.signal }),
    ),
    "aborted",
  );
  assert.equal(h.native.length, before);
});

test("S14 run (Android): an aborted upload's late 429 closes the gate, and the upload that waited behind it does not post", async () => {
  const { h, file } = await androidUploads();
  const native: ((v: unknown) => void)[] = [];
  h.transport.protectedAttachmentUpload = () =>
    new Promise((resolve) => native.push(resolve));
  const stop = new AbortController();
  const first = codeOf(
    h.uploadProtectedAttachment(CH, file, { signal: stop.signal }),
  );
  await turns();
  stop.abort();
  assert.equal(await first, "aborted");
  const second = codeOf(h.uploadProtectedAttachment(CH, file));
  await turns();
  native[0]({ status: 429, body: '{"retry_after":60000}', blobId: null });
  assert.equal(await second, "rate_limited");
  assert.equal(native.length, 1, "no POST before retry_after");
  assert.equal(
    await codeOf(h.uploadProtectedAttachment(CH, file)),
    "rate_limited",
  );
  assert.equal(native.length, 1);
});

test("S14 run: cancelProtectedSend fires the running send's signal, only that one, and never throws", async () => {
  const { h } = await uploaded([]);
  const signals: AbortSignal[] = [];
  const ends: (() => void)[] = [];
  h.manager.send = (...a: unknown[]) => {
    signals.push((a[6] as { signal: AbortSignal }).signal);
    return new Promise((resolve) =>
      ends.push(() => resolve({ messageId: "M", raw: {} })),
    );
  };
  h.cancelProtectedSend(CH, "K"); // none runs
  const a = h.send({ content: "a" }, "K");
  const b = h.send({ content: "b" }, "K2");
  await turns();
  h.cancelProtectedSend("OTHER", "K");
  h.cancelProtectedSend(CH, "nope");
  assert.deepEqual(
    signals.map((s) => s.aborted),
    [false, false],
  );
  h.cancelProtectedSend(CH, "K");
  assert.deepEqual(
    signals.map((s) => s.aborted),
    [true, false],
  );
  for (const end of ends) end();
  await Promise.all([a, b]);
  h.cancelProtectedSend(CH, "K2");
  assert.equal(signals[1].aborted, false, "an ended send is forgotten");
});

// ---- S15 the flag keeps its last good value (FE-M1) --------------------------

/** The REAL flag members over a counting `GET /`. */
function flagHarness() {
  const members = [
    /\n {2}async #protectedFlagFetch\(\): Promise<\{\s*event: FlagEvent;\s*flag: ProtectedChannelsFlag;\s*\}> /,
    /\n {2}async #protectedRefreshFlag\(\): Promise<void> /,
    /\n {2}#protectedRereadFlag\(\): void /,
    /\n {2}protectedFlag\(\): ProtectedChannelsFlag /,
    /\n {2}protectedOpen\(channelId: string\): void /,
  ].map((head) => memberDecl(SRC, head));
  const ts = `class FlagHarness {
  now = 1_000_000; manager = {}; gets = []; events = []; replenished = 0;
  get #ptManager() { return this.manager; }
  #ptFlagState = new Map();
  #ptFlagReread = new FlagRereadGate(undefined, () => this.now);
  #ptOpen = new Set();
  #client = { api: { get: () => new Promise((resolve, reject) => this.gets.push({ resolve, reject })) } };
  #protectedFlagEvent(event) { this.events.push(event.kind); }
  async #protectedReplenish() { this.replenished++; }
  #protectedEnsureManager() {}
  async #protectedOpen() {}
  #protectedServerOnScreen() {}
  refresh() { return this.#protectedRefreshFlag(); }
  reread() { this.#protectedRereadFlag(); }
  ${members.join("\n  ")}
}`;
  const Cls = new Function(
    "fetchProtectedChannelsFlag",
    "FlagRereadGate",
    "errorName",
    `${stripTypeScriptTypes(ts)}\nreturn FlagHarness;`,
  )(fetchProtectedChannelsFlag, FlagRereadGate, String);
  return new Cls() as {
    now: number;
    manager: unknown;
    gets: { resolve(v: unknown): void; reject(e: unknown): void }[];
    events: string[];
    refresh(): Promise<void>;
    reread(): void;
    protectedOpen(c: string): void;
    protectedFlag(): { enabled: boolean; attachments?: boolean };
  };
}

const ADVERT = (attachments: boolean) => ({
  features: {
    protected_channels: { enabled: true, default_device_cap: 0, attachments },
  },
});

test("S15: a failed read keeps the last good flag, also one that landed while it ran; an answer replaces it", async () => {
  const h = flagHarness();
  const failedFirst = h.refresh();
  h.gets[0].reject(new Error("offline"));
  await failedFirst;
  assert.equal(h.protectedFlag().enabled, false, "never read: off");
  const slow = h.refresh();
  const quick = h.refresh();
  h.gets[2].resolve(ADVERT(true));
  await quick;
  const good = h.protectedFlag();
  assert.equal(good.attachments, true);
  h.gets[1].reject(new Error("timeout"));
  await slow;
  assert.equal(h.protectedFlag(), good, "the good answer, untouched");
  assert.deepEqual(h.events, ["fetch_failed", "fetch_ok", "fetch_failed"]);
  const off = h.refresh();
  h.gets[3].resolve(ADVERT(false));
  await off;
  assert.equal(h.protectedFlag().attachments, false);
});

test("S15: the flag is re-read on a protected channel's open, at most once per 30 s, only with a manager", async () => {
  const h = flagHarness();
  h.manager = null;
  h.protectedOpen("C1");
  assert.equal(h.gets.length, 0, "no manager: the boot probe's job");
  h.manager = {};
  h.protectedOpen("C1");
  h.protectedOpen("C2");
  h.reread();
  assert.equal(h.gets.length, 1);
  h.now += 29_999;
  h.protectedOpen("C1");
  assert.equal(h.gets.length, 1, "29.999 s");
  h.now += 1;
  h.protectedOpen("C1");
  assert.equal(h.gets.length, 2, "the first one still hangs");
  h.gets[0].reject(new Error("offline"));
  await settle();
  h.gets[1].resolve(ADVERT(true));
  await settle();
  assert.equal(h.protectedFlag().attachments, true, "a failed start recovers");
  // The manager's own first read counts as one.
  assert.match(
    stripComments(member(SRC, /\n {2}#protectedEnsureManager\(\): void /)),
    /this\.#ptFlagReread\.note\(\);\s*void this\.#protectedRefreshFlag\(\);\s*\}$/,
  );
  assert.equal(count(SRC, "this.#protectedRereadFlag()"), 2, "connect, open");
});

// ---- S17 Protected servers ----------------------------------------------------

// Control: name a server command anywhere else in e2ee.ts, or drop the
// capability check of the two that sign or confirm, and this fails. The pin
// has its own check: the server's switch must not decide what this device
// remembers of the server (S19).
test("S17: the server commands have their own list and dispatch; the two reads alone run before the store is known", () => {
  for (const name of TEXT_SERVER_COMMANDS) {
    assert.ok(!(TEXT_COMMANDS as readonly string[]).includes(name), name);
    assert.ok(
      !(TEXT_RECOVERY_COMMANDS as readonly string[]).includes(name),
      name,
    );
  }
  const raw = member(SRC, /\n {2}#protectedServerDispatch</);
  const dispatch = stripComments(raw);
  for (const name of TEXT_SERVER_COMMANDS) {
    assert.equal(
      count(
        dispatch,
        `case "${name}":\n        return this.#invoke<Out>("${name}", a);`,
      ),
      1,
      `${name}: its one arm`,
    );
  }
  assert.equal(count(dispatch, "case "), TEXT_SERVER_COMMANDS.length);
  assert.equal(count(dispatch, "this.#invoke"), TEXT_SERVER_COMMANDS.length);
  assert.match(dispatch, /const _exhaustive: never = command;/);
  assert.equal(count(SRC, "this.#protectedServerDispatch("), 1);

  const body = stripComments(member(SRC, /\n {2}async #protectedServerInvoke</));
  assert.match(
    body,
    /const reads =\s*cmd === "e2ee_text_server_capability" \|\| cmd === "e2ee_text_server_map";\s*const allowed =\s*cmd === "e2ee_text_server_pin"\s*\? this\.#protectedPinAllowed\(\)\s*: this\.protectedTextCapable\(\);\s*if \(!reads && !allowed\) \{\s*throw \{ source: "client", reason: "not_capable" \};\s*\}/,
  );
  assert.match(
    body,
    /if \(!reads && type === "mls_store_owned_by_another_account"\) \{\s*this\.#raiseStoreOwnedByAnotherAccount\(\);/,
  );
  const rest = stripComments(SRC.replace(raw, ""));
  assert.deepEqual(
    [...rest.matchAll(/"(e2ee_text_server_\w+)"/g)].map((m) => m[1]).sort(),
    [
      // The guard, the call and, for a dialog, its route on Android
      "e2ee_text_server_capability",
      "e2ee_text_server_capability",
      "e2ee_text_server_map",
      "e2ee_text_server_map",
      "e2ee_text_server_owner_confirm",
      "e2ee_text_server_owner_confirm",
      "e2ee_text_server_pin",
      "e2ee_text_server_pin",
      "e2ee_text_server_seats_sign",
      "e2ee_text_server_seats_sign",
    ],
  );
  const cap = stripComments(
    member(
      member(SRC, /\nclass CapacitorTransport implements NativeTransport /),
      /\n {2}async invoke<T>\(/,
    ),
  );
  const generic = cap.indexOf("this.#plugin.call(");
  for (const [name, method] of Object.entries(CAPACITOR_SERVER_ROUTES)) {
    const at = cap.search(
      new RegExp(
        String.raw`if \(command === "${name}"\) \{\s*const \{ json \} = await this\.#plugin\.${method}\(\s*\(args as Record<string, unknown>\) \?\? \{\},\s*\);\s*return JSON\.parse\(json\) as T;\s*\}`,
      ),
    );
    assert.ok(at >= 0 && at < generic, `${name} goes to ${method}`);
    assert.equal(count(cap, `"${name}"`), 1, name);
  }
});

/** e2ee.ts's own members around native's list, on stand-ins for the rest. */
function serverSeam() {
  const env = {
    calls: [] as string[],
    gate: "checking",
    servers: ["S"],
    pinned: new Set(["S"]),
    status: { enabled: true, device_id: "D" } as Record<string, unknown>,
    other: false,
    put: { kind: "ok" } as Record<string, unknown>,
    read: () => Promise.resolve(),
    snapshot: undefined as unknown,
    timers: [] as { fn: () => void; ms: number }[],
  };
  const members = [
    /\n {2}#protectedServersNow\(\): void /,
    /\n {2}#protectedServersRead\(/,
    /\n {2}async protectedServersBeforeConnect\(/,
    /\n {2}#protectedServerRead\(/,
    /\n {2}#protectedPinAllowed\(\): boolean /,
    /\n {2}#protectedPinInput\(/,
    /\n {2}mlsPutKeyPackages\(/,
  ].map((head) => memberDecl(SRC, head));
  members.push(bracedMember("  #protectedPinFor("));
  const ts = `class Harness {
  #client = {
    user: { id: "ME" },
    servers: {
      toList: () => env.servers.map((id) => ({ id })),
      get: (id) => ({ id, ownerId: "O" }),
      isPartial: () => false,
    },
    protectedServers: {
      get gate() { return env.gate; },
      has: (id) => env.pinned.has(id),
    },
  };
  #ptSignedOut = false;
  #disposed = false;
  #ptServersKnown = false;
  #ptServersWaited = false;
  #ptServerSeen = new Map();
  #ptServerParts = { list: { bits: 7 } };
  #ptManager = {
    onServerSnapshot: (s) => env.calls.push("manager " + s.server_id),
  };
  status = { get: () => env.status };
  storeOwnedByAnotherAccount = { has: () => env.other };
  protectedTextCapable() { return false; }
  #protectedServerChannels() {
    return { named: ["C", "X"], mislabelled: ["X"] };
  }
  #apiMls() { return Promise.resolve(env.put); }
  #protectedServers() {
    return {
      list: { read: (user, ids) => {
        env.calls.push("read " + (ids ?? "?"));
        return env.read();
      } },
      pinner: {
        tell: (id) => { env.calls.push("pin " + id); return Promise.resolve(); },
        tellAll: () => env.calls.push("pin all"),
      },
    };
  }
  #protectedServerResume(id) { env.calls.push("resume " + id); }
  known() { this.#ptServersKnown = true; }
  signOut() { this.#ptSignedOut = true; }
  now() { this.#protectedServersNow(); }
  readAlone() { this.#protectedServersRead(); }
  snapshot() { this.#protectedServerRead("S"); }
  pinInput() { return this.#protectedPinInput("S"); }
  pinAllowed() { return this.#protectedPinAllowed(); }
  ${members.join("\n  ")}
}`;
  const Cls = new Function(
    "env",
    "serverSnapshotsOf",
    "serverPinInput",
    "SERVER_CAP_PIN",
    "errorName",
    "setTimeout",
    "clearTimeout",
    `${stripTypeScriptTypes(ts)}\nreturn Harness;`,
  )(
    env,
    () => ({ store: { snapshotOf: () => env.snapshot } }),
    (i: unknown) => i,
    1,
    String,
    (fn: () => void, ms: number) => env.timers.push({ fn, ms }),
    () => undefined,
  );
  const bridge = new Cls() as {
    known(): void;
    signOut(): void;
    now(): void;
    readAlone(): void;
    snapshot(): void;
    pinInput(): unknown;
    pinAllowed(): boolean;
    protectedServersBeforeConnect(userId: string): Promise<void>;
    mlsPutKeyPackages(body: unknown): Promise<unknown>;
  };
  return { env, bridge };
}

// Control: ask `protectedTextCapable()` for the pin again, and this fails:
// a server that switches the feature off would keep itself out of the store.
test("S19: a server is remembered in native also while the server's switch is off", () => {
  const { env, bridge } = serverSeam();
  assert.equal(bridge.pinAllowed(), true);
  assert.ok(bridge.pinInput());
  env.other = true;
  assert.equal(bridge.pinInput(), null, "another account's store");
  env.other = false;
  env.status = { enabled: false, device_id: "D" };
  assert.equal(bridge.pinInput(), null, "encryption is off");
  env.status = { enabled: true, device_id: "D" };
  bridge.signOut();
  assert.equal(bridge.pinInput(), null, "signed out");
});

/** A member whose return type has braces of its own. */
function bracedMember(head: string): string {
  const at = SRC.indexOf(head);
  assert.ok(at > 0, head);
  return SRC.slice(at, SRC.indexOf("\n  }\n", at) + 4);
}

// Control: tell native every channel the server names, keep the mislabelled
// ones from the owner's work, look at a channel twice, or hand the owner's
// work a reading from before a change, and this fails.
test("S25: a channel that counts as another server's is never told to native as this one's", () => {
  const told = serverSeam().bridge.pinInput() as {
    input: { channels: string[][] };
    mislabelled: string[];
  };
  assert.deepEqual(told.input.channels, [["C"]]);
  assert.deepEqual(told.mislabelled, ["X"], "reported with the pin call");
  const members = [
    memberDecl(SRC, /\n {2}#protectedServerPort\(/),
    bracedMember("  #protectedServerChannels(serverId: string): {"),
  ];
  const counted: Record<string, [string | null, boolean]> = {
    OWN: ["P", false],
    FOREIGN: ["P", true],
    READ: ["P", false],
    DARK: ["Q", false],
    NEW: [null, false],
    KEPT: ["P", false],
    KEPT2: ["P", true],
    ELSE: ["O", false],
  };
  const looked: string[] = [];
  let changing = false;
  const h = new Function(
    "serverSnapshotsOf",
    "serverOfChannel",
    "client",
    `${stripTypeScriptTypes(`class H {
      #client = client;
      #ptServerParts = null;
      #ptManager = null;
      #protectedServerInvoke() { return null; }
      #protectedServers() { return null; }
      #ptMemberReads = null;
      #ptMembers = null;
      #readMembers() {}
      #ptIndexed = new Set(["KEPT", "KEPT2", "ELSE"]);
      #ptServerCreated = new Map([["P", new Set(["NEW"])]]);
      mislabelled() { return this.#protectedServerChannels("P").mislabelled; }
      snapshot() { return this.#protectedServerPort({}).snapshotOf("P"); }
      ownerChannels() { return this.#protectedServerPort({}).channelIds("P"); }
      ${members.join("\n")}
    }`)}\nreturn new H();`,
  )(
    () => ({
      store: {
        changing: () => changing,
        snapshotOf: () => ({
          outdated: false,
          channels: new Map([["READ", {}]]),
          unreadable: new Set(["DARK"]),
        }),
      },
    }),
    (_: unknown, id: string) => {
      looked.push(id);
      return { serverId: counted[id][0], conflict: counted[id][1] };
    },
    {
      servers: {
        getUnderlyingObject: () => ({
          channelIds: new Set(["OWN", "FOREIGN"]),
        }),
      },
      channels: { toList: () => [{ id: "ELSE" }, { id: "OWN" }] },
      isProtectedChannel: (id: string) => id !== "READ",
    },
  ) as {
    mislabelled(): string[];
    ownerChannels(): string[];
    snapshot(): { outdated: boolean };
  };
  assert.deepEqual(h.mislabelled().sort(), ["DARK", "FOREIGN", "KEPT2"]);
  assert.deepEqual(looked.sort(), Object.keys(counted).sort(), "each once");
  // The owner signs and accepts nothing by a reading from before a change
  assert.equal(h.snapshot().outdated, false);
  changing = true;
  assert.equal(h.snapshot().outdated, true);
  // The owner's work names them instead of passing them over
  assert.deepEqual(h.ownerChannels().sort(), [
    "DARK",
    "FOREIGN",
    "KEPT",
    "KEPT2",
    "NEW",
    "OWN",
  ]);
});

// Control: wait without the timer, or on every connect, and this fails.
test("S20: a connect waits 3 seconds at most for native's list, and once", async () => {
  const { env, bridge } = serverSeam();
  env.read = () => new Promise(() => undefined);
  let connected = false;
  const first = bridge.protectedServersBeforeConnect("ME").then(() => {
    connected = true;
  });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(connected, false);
  assert.deepEqual(env.timers.map((t) => t.ms), [3_000]);
  env.timers[0].fn();
  await first;
  await bridge.protectedServersBeforeConnect("ME");
  assert.equal(env.timers.length, 1, "no second wait");
  assert.deepEqual(env.calls, ["read ?", "read ?"], "but read again");
  env.gate = "open";
  await bridge.protectedServersBeforeConnect("ME");
  assert.equal(env.calls.length, 2, "nothing left to ask");

  const quick = serverSeam();
  await quick.bridge.protectedServersBeforeConnect("ME");
  assert.deepEqual(quick.env.calls, ["read ?"], "read: no wait");
});

// Control: take the call out of the key publish, and this fails: a store
// that had no account yet would not be told before the next connect.
test("S21: after this device's keys were published native's list is read again and every server told", async () => {
  const { env, bridge } = serverSeam();
  bridge.known();
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  env.put = { kind: "error" };
  await bridge.mlsPutKeyPackages({});
  await settle();
  assert.deepEqual(env.calls, []);
  env.put = { kind: "ok" };
  await bridge.mlsPutKeyPackages({});
  await settle();
  assert.deepEqual(env.calls, ["read S", "pin all", "resume S"]);
});

// Control: read it only after the start-up, or only before it, and this
// fails. Sends into every server wait for the first one.
test("S21a: at ready native's list is read beside the start-up, and once more after it", async () => {
  const at = SRC.indexOf('\n    client.on("ready", () => {');
  assert.ok(at > 0);
  const handler = stripComments(SRC.slice(at, SRC.indexOf("\n    });", at)));
  const last = handler.slice(handler.indexOf("this.#ptMembers.reconnected()"));
  const { env, bridge } = serverSeam();
  bridge.known();
  let end = () => {};
  const order: string[] = [];
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  new Function(
    "h",
    `${last
      .replaceAll("this.#ptMembers.reconnected();", "")
      .replaceAll("this.#", "h.")}`,
  )({
    protectedServersRead: () => {
      order.push("read");
      bridge.readAlone();
    },
    runStartup: () => {
      order.push("start-up");
      return new Promise<void>((resolve) => (end = resolve));
    },
    protectedServersNow: () => {
      order.push("now");
      bridge.now();
    },
  });
  await settle();
  // The start-up may take as long as it likes
  assert.deepEqual(order, ["read", "start-up"]);
  assert.deepEqual(env.calls, ["read S"], "nothing is told to native yet");
  end();
  await settle();
  assert.deepEqual(order, ["read", "start-up", "now"]);
  assert.deepEqual(env.calls, ["read S", "read S", "pin all", "resume S"]);
});

// Control: drop the pin or the resume from `#protectedServerRead`, and this
// fails.
test("S22: every new snapshot of a Protected server is acted on, told to native, and resumes the owner's work", () => {
  const { env, bridge } = serverSeam();
  const acted = ["manager S", "pin S", "resume S"];
  bridge.snapshot();
  assert.deepEqual(env.calls, [], "none yet");
  env.snapshot = { server_id: "S", fetchedAt: 1, outdated: false };
  bridge.snapshot();
  assert.deepEqual(env.calls, acted);
  bridge.snapshot();
  assert.equal(env.calls.length, 3, "the same one is no news");
  env.snapshot = { server_id: "S", fetchedAt: 2, outdated: true };
  bridge.snapshot();
  assert.equal(env.calls.length, 3, "nor an old one");
  env.snapshot = { server_id: "S", fetchedAt: 3, outdated: false };
  bridge.snapshot();
  assert.deepEqual(env.calls.slice(3), acted);
  env.pinned.clear();
  env.snapshot = { server_id: "S", fetchedAt: 4, outdated: false };
  bridge.snapshot();
  assert.equal(env.calls.length, 6, "an ordinary server");
});

// Control: go by the channel's own object, and this fails: another server's
// owner would decide who the owner of a Protected channel is.
test("S24: a Protected server's channel is judged by that server's owner, whatever its object names", () => {
  const info = memberDecl(SRC, /\n {2}#protectedChannelInfo\(/);
  const counted = memberDecl(SRC, /\n {2}#protectedServerOfChannel\(/);
  const of = (server: string | null, pinned: string[]) =>
    new Function(
      "serverOfChannel",
      "client",
      `${stripTypeScriptTypes(`class H {
        #client = client;
        info() { return this.#protectedChannelInfo("C"); }
        ${info}
        ${counted}
      }`)}\nreturn new H().info();`,
    )(() => ({ serverId: server, conflict: false }), {
      channels: {
        get: () => ({ name: "n", serverId: "O", server: { ownerId: "o" } }),
      },
      servers: { get: (id: string) => ({ ownerId: `owner of ${id}` }) },
      protectedServers: { has: (id: string) => pinned.includes(id) },
      protectedPins: { has: () => true },
    }) as { serverId: string; serverOwnerId: string };
  const p = of("P", ["P"]);
  assert.deepEqual([p.serverId, p.serverOwnerId], ["P", "owner of P"]);
  const o = of("R", []);
  assert.deepEqual([o.serverId, o.serverOwnerId], ["O", "o"], "as before");
});

// Control: go by the gate alone, and this fails: it also opens when the list
// could not be read in time, and native marks an ordinary channel for good.
test("S26: a seat list is verified for an ordinary server only where native's list is certain", () => {
  const seat = memberDecl(SRC, /\n {2}#protectedSeatServer\(/);
  const of = (sure: boolean | null, gate = "open") =>
    new Function(
      "seatListServerFor",
      "client",
      "list",
      `${stripTypeScriptTypes(`class H {
        #client = client;
        #ptServerParts = list && { list };
        #protectedServerOfChannel() { return "S"; }
        seat() { return this.#protectedSeatServer("C"); }
        ${seat}
      }`)}\nreturn new H().seat();`,
    )(
      seatListServerFor,
      {
        servers: {
          get: () => ({ id: "S", ownerId: "O", wireProtectedMode: false }),
          isPartial: () => false,
        },
        protectedServers: { has: () => false, gate },
      },
      sure === null
        ? null
        : { answered: true, bits: 7, sure: (id: string) => sure && id === "S" },
    ) as unknown;
  assert.deepEqual(of(true), { ordinary: true });
  assert.equal(of(true, "checking"), "not_yet");
  assert.equal(of(false), "not_yet", "the wait ended without the list");
  assert.equal(of(null), "not_yet");
});

// Control: leave `holdUnaskedWrites` out of `Controller`, or put it before
// the guards it adds to, and this fails.
test("S23: Controller holds plain writes back for a server native was not asked about", () => {
  const controller = stripComments(
    readFileSync(new URL("./Controller.ts", import.meta.url), "utf8"),
  );
  assert.match(
    controller,
    /installPlainWriteGuard\(this\.client\);\s*const bridge = this\.client\.e2ee;\s*if \(bridge instanceof E2EEBridge\) \{\s*holdUnaskedWrites\(this\.client, bridge, \(\) => \{\s*throw new EncryptedOnlyBlockedError\(SERVER_CHECKING_REASON\);/,
  );
  const ready = stripComments(SRC);
  assert.match(
    ready,
    /client\.on\("serverCreate", \(server\) => \{[^}]*list\.ask\(server\.id\);\s*this\.#protectedServersKnown\(\);/,
  );
});

// Control: ask by the channel's own server alone, or leave out the wait while
// the store names only what it is asked about, and this fails.
test("S26: whether a channel waits is asked of every server it is tied to", () => {
  const run = new Function(
    "channelTiedTo",
    `${stripTypeScriptTypes(`class H {
      #client = "client";
      #ptServerBits = new Map();
      #ptServerParts;
      constructor(list) { this.#ptServerParts = { list }; }
      ${memberDecl(SRC, /\n {2}protectedChannelUnasked\(/)}
    }`)}\nreturn (list, id) => new H(list).protectedChannelUnasked(id);`,
  )(
    (client: unknown, id: string, which: (s: string) => boolean) =>
      client === "client" && which(`server of ${id}`),
  ) as (list: unknown, id: string) => boolean;
  const checking = (id: string) => id === "server of A";
  assert.equal(run({ partial: true, checking }, "A"), true);
  assert.equal(run({ partial: true, checking }, "B"), false);
  assert.equal(run({ partial: false, checking }, "A"), false);
});

// Control: drop either call of `#protectedManagerChanged`, make it earlier
// than the work it follows, or read the plain field alone, and this fails.
test("S28: a page that asks for the owner's work is told when the manager comes and goes", () => {
  const code = stripComments(SRC);
  assert.match(
    code,
    /void this\.#protectedOpen\(channelId\);\s*this\.#protectedManagerChanged\(\);\s*this\.#ptFlagReread\.note\(\);/,
  );
  assert.match(
    code,
    /this\.#ptManager = null;[^]*this\.protectedChannels\.clear\(\);[^]*\n {4}if \(manager\) this\.#protectedManagerChanged\(\);\s*this\.protectedToast/,
  );
  assert.equal(code.split("this.#protectedManagerChanged()").length, 3);
  const reads: string[] = [];
  const counts = new Map<string, number>();
  const run = new Function(
    "counts",
    "ProtectedServerOwner",
    `${stripTypeScriptTypes(`class H {
      #ptManagers = counts;
      #ptManager = null;
      #ptServerOwner = null;
      protectedServerBatches = new Map();
      #protectedServerPort() { return null; }
      set(m) { this.#ptManager = m; this.#protectedManagerChanged(); }
      ${memberDecl(SRC, /\n {2}protectedServerOwner\(/)}
      ${memberDecl(SRC, /\n {2}#protectedManagerChanged\(/)}
    }`)}\nreturn new H();`,
  )(
    {
      get: (k: string) => (reads.push(k), counts.get(k)),
      set: (k: string, n: number) => counts.set(k, n),
    },
    class {},
  ) as { protectedServerOwner(): unknown; set(m: unknown): void };
  assert.equal(run.protectedServerOwner(), null);
  assert.deepEqual(reads, ["count"], "tracked while there is none");
  run.set({ serverPort: null });
  assert.equal(counts.get("count"), 1);
  const owner = run.protectedServerOwner();
  assert.ok(owner);
  assert.equal(run.protectedServerOwner(), owner, "the same one");
  run.set(null);
  assert.equal(counts.get("count"), 2);
  assert.equal(run.protectedServerOwner(), null);
});

// Control: take the channels from the views alone, or from the snapshot
// alone, and this fails.
test("S29: the lists still to be updated come from every channel held or named, as the server's own", () => {
  const view = (id: string, bound?: string) => ({
    native: { server_bound: bound, seat_list: `list ${id}` },
    seats: `seats ${id}`,
  });
  const h = new Function(
    "serverSnapshotsOf",
    "serverOfChannel",
    "client",
    "views",
    `${stripTypeScriptTypes(`class H {
      #client = client;
      #ptManager = null;
      #ptServerParts = null;
      #ptServerCreated = new Map();
      #ptMemberReads = new Map();
      #ptMembers = { of: (id) => "members of " + id };
      protectedChannels = views;
      #protectedServerInvoke() { return null; }
      #protectedServers() { return null; }
      #protectedServerChannels() { return null; }
      #readMembers() {}
      port(m) { return this.#protectedServerPort(m); }
      ${memberDecl(SRC, /\n {2}#protectedServerPort\(/)}
    }`)}\nreturn new H();`,
  )(
    () => ({
      reader: {
        snapshotOf: () => ({
          channels: new Map([
            ["BOTH", "told BOTH"],
            ["NAMED", "told NAMED"],
          ]),
          unreadable: new Set(["DARK"]),
        }),
      },
    }),
    (_: unknown, id: string) => ({ serverId: id === "ELSE" ? "O" : "P" }),
    {},
    new Map([
      ["BOTH", view("BOTH", "P")],
      ["HELD", view("HELD", "P")],
      ["ELSE", view("ELSE", "O")],
    ]),
  ) as { port(m: unknown): Record<string, (a: unknown) => unknown> };
  const asked: unknown[] = [];
  const port = h.port({ readInTurn: (ids: unknown) => asked.push(ids) });
  const none = { list: null, seats: null };
  assert.deepEqual(port.listsOf("P"), [
    {
      channelId: "BOTH",
      list: "list BOTH",
      seats: "seats BOTH",
      told: "told BOTH",
    },
    {
      channelId: "HELD",
      list: "list HELD",
      seats: "seats HELD",
      told: undefined,
    },
    { channelId: "NAMED", ...none, told: "told NAMED" },
    { channelId: "DARK", ...none, told: undefined },
  ]);
  assert.equal(port.members("P"), "members of P");
  port.readAgain(["A"]);
  assert.deepEqual(asked, [["A"]]);
});

// Control: leave out the events, the new connection, or the tracked read, and
// this fails.
test("S30: a server's members come from one full answer, kept up by the events", () => {
  const code = stripComments(SRC);
  const told: string[] = [];
  const ons: ((event: object) => void)[] = [];
  const h = new Function(
    "told",
    "ons",
    `${stripTypeScriptTypes(`class H {
      #client = { events: { on: (name, fn) => {
        told.push("on " + name);
        ons.push(fn);
      } } };
      #ptMembersFollowed = false;
      #ptMembers = {
        read: async (id) => told.push("read " + id),
        joined: (id, user) => told.push("joined " + id + user),
        left: (id, user) => told.push("left " + id + user),
      };
      read(id) { this.#readMembers(id); }
      ${memberDecl(SRC, /\n {2}#readMembers\(/)}
    }`)}\nreturn new H();`,
  )(told, ons) as { read(id: string): void };
  h.read("S");
  h.read("S");
  ons[0]({ type: "ServerMemberJoin", id: "S", user: "a" });
  ons[0]({ type: "ServerMemberLeave", id: "S", user: "b" });
  ons[0]({ type: "Message", id: "S", user: "c" });
  assert.deepEqual(told, ["on event", "read S", "read S", "joined Sa", "left Sb"]);
  assert.match(
    code,
    /client\.on\("ready", \(\) => \{[^}]*this\.#ptMembers\.reconnected\(\);/,
  );
  assert.match(
    code,
    /fetch: \(serverId\) =>\s*this\.#api<unknown>\("GET", `\/servers\/\$\{serverId\}\/members`\),/,
  );
  assert.match(
    code,
    /members: \(serverId\) => \{\s*this\.#ptMemberReads\.get\(serverId\);\s*return this\.#ptMembers\.of\(serverId\);/,
  );
  assert.match(
    code,
    /changed: \(serverId\) =>\s*this\.#ptMemberReads\.set\(/,
  );
  assert.match(
    code,
    /readMembers: \(serverId\) => this\.#readMembers\(serverId\),/,
  );
});

// Control: send the names without the usernames, and this fails.
test("S27: every native dialog gets the account's name and username by the one helper", () => {
  assert.match(
    stripComments(SRC),
    /\n {6}displayNames: \(userIds\) =>\s*dialogNames\(userIds, \(id\) => this\.#client\.users\.get\(id\)\),/,
  );
});

/**
 * What `Controller` does with `client` in one kind of window: its own
 * statement, with e2ee.ts's own `nativeE2EEAvailable`.
 */
function startIn(
  page: Record<string, unknown>,
  capacitor: { platform: string; plugin: boolean } | null,
  second: "popout" | "overlay" | null,
) {
  const controller = readFileSync(
    new URL("./Controller.ts", import.meta.url),
    "utf8",
  );
  const at = controller.indexOf("    if (nativeE2EEAvailable()) {");
  assert.ok(at > 0, "Controller builds the bridge");
  const then = matchBrace(controller, controller.indexOf("{", at));
  assert.match(controller.slice(then), /^ else \{/);
  const end = matchBrace(controller, controller.indexOf("{", then));
  const set: unknown[] = [];
  const bridges = new Function(
    "window",
    "Capacitor",
    "capacitorNativeE2EE",
    "IS_POPOUT_WINDOW",
    "IS_OVERLAY_WINDOW",
    "set",
    `${stripTypeScriptTypes(
      memberDecl(SRC, /\nexport function nativeE2EEAvailable\(/).replace(
        /^\s*export /,
        "",
      ),
    )}
    const made = [];
    class E2EEBridge { constructor() { made.push(this); } }
    (function () { ${controller.slice(at, end)} }).call({
      client: { protectedServers: { setNative: (a) => set.push(a) } },
    });
    return made;`,
  )(
    page,
    {
      isNativePlatform: () => capacitor !== null,
      getPlatform: () => capacitor?.platform ?? "web",
      isPluginAvailable: () => capacitor?.plugin === true,
    },
    capacitorNativeE2EE,
    second === "popout",
    second === "overlay",
    set,
  ) as unknown[];
  return { set, bridge: bridges.length === 1 };
}

// Control: drop the `else` in `Controller`, and this fails: on a desktop
// shell the popout would hold back every write into any server for good.
test("S18: a window without native's list of Protected servers says so at once; one with it asks", () => {
  const tauri = { __TAURI__: { core: { invoke() {} } } };
  const electron = { slogaShell: { e2ee: {} } };
  const kinds: [
    string,
    Record<string, unknown>,
    { platform: string; plugin: boolean } | null,
    "popout" | "overlay" | null,
    boolean,
  ][] = [
    ["the website", {}, null, null, false],
    ["the friends popout, website", {}, null, "popout", false],
    ["the friends popout, Windows", tauri, null, "popout", false],
    ["the friends popout, Electron", electron, null, "popout", false],
    [
      "the friends popout, a phone",
      {},
      { platform: "android", plugin: true },
      "popout",
      false,
    ],
    ["the overlay, Windows", tauri, null, "overlay", false],
    ["the overlay, Electron", electron, null, "overlay", false],
    [
      "an iPhone app without the plugin",
      {},
      { platform: "ios", plugin: false },
      null,
      false,
    ],
    ["the main window, Windows", tauri, null, null, true],
    ["the main window, Electron", electron, null, null, true],
    ["Android", {}, { platform: "android", plugin: true }, null, true],
    ["an iPhone", {}, { platform: "ios", plugin: true }, null, true],
  ];
  for (const [kind, page, capacitor, second, bridge] of kinds) {
    const r = startIn(page, capacitor, second);
    assert.equal(r.bridge, bridge, kind);
    assert.deepEqual(r.set, bridge ? [] : ["unavailable"], kind);
  }
});

// ---- S16 owner recovery -------------------------------------------------------

const RECOVERY_LIT = /"(e2ee_text_(?:seat_list_recover_|recovery_)\w+)"/g;
const RECOVERY_DISPATCH = /\n {2}#protectedRecoveryDispatch</;
const RECOVERY_INVOKE = /\n {2}#protectedRecoveryInvoke</;
const RECOVER = {
  preview: "e2ee_text_seat_list_recover_preview",
  commit: "e2ee_text_seat_list_recover_commit",
  abandon: "e2ee_text_seat_list_recover_abandon",
  cancel: "e2ee_text_seat_list_recover_cancel",
  probe: "e2ee_text_recovery_capability",
} as const;

test("S16: TEXT_RECOVERY_COMMANDS is its own list of 5, in no other list", () => {
  assert.deepEqual([...TEXT_RECOVERY_COMMANDS], Object.values(RECOVER));
  const others: readonly string[] = [
    ...TEXT_COMMANDS,
    ...TEXT_ATTACHMENT_COMMANDS,
    ...TEXT_CHUNKED_COMMANDS,
  ];
  for (const c of TEXT_RECOVERY_COMMANDS) assert.ok(!others.includes(c), c);
});

test("S16: #protectedRecoveryInvoke is allow-listed, refuses unless capable, raises the A-1 latch; one arm per command", () => {
  const body = stripComments(member(SRC, RECOVERY_INVOKE));
  assert.match(
    body,
    /^\{\s*if \(!\(TEXT_RECOVERY_COMMANDS as readonly string\[\]\)\.includes\(cmd\)\) \{\s*return Promise\.reject\(\{ source: "client", reason: "not_allowed" \}\);\s*\}\s*if \(!this\.protectedTextCapable\(\)\) \{\s*return Promise\.reject\(\{ source: "client", reason: "not_capable" \}\);\s*\}\s*return this\.#protectedRecoveryDispatch\(cmd, args\)\.catch\(/,
  );
  assert.match(
    body,
    /"mls_store_owned_by_another_account"\s*\) \{\s*this\.#raiseStoreOwnedByAnotherAccount\(\);\s*\}\s*throw error;/,
  );
  assert.equal(count(body, "this.#invoke"), 0, "no direct #invoke here");
  assert.equal(
    count(SRC, "this.#protectedRecoveryDispatch("),
    2,
    "the guarded invoke, and the cancel that must work without a session",
  );
  const dispatch = stripComments(member(SRC, RECOVERY_DISPATCH));
  for (const name of TEXT_RECOVERY_COMMANDS) {
    assert.equal(
      count(
        dispatch,
        `case "${name}":\n        return this.#invoke<Out>("${name}", a);`,
      ),
      1,
      `${name}: its one arm`,
    );
  }
  assert.equal(count(dispatch, "case "), TEXT_RECOVERY_COMMANDS.length);
  assert.equal(count(dispatch, "this.#invoke"), TEXT_RECOVERY_COMMANDS.length);
  assert.match(
    dispatch,
    /default: \{\s*const _exhaustive: never = command;\s*return Promise\.reject\(\{ source: "client", reason: "not_allowed" \}\);\s*\}/,
  );
});

test("S16: outside its dispatch a recovery command is named by the cancel, the probe and Android's dialog route", () => {
  const raw = member(SRC, RECOVERY_DISPATCH);
  const rest = stripComments(SRC.replace(raw, ""));
  const named = [...rest.matchAll(RECOVERY_LIT)].map((m) => m[1]).sort();
  assert.deepEqual(
    named,
    [RECOVER.commit, RECOVER.cancel, RECOVER.probe, RECOVER.probe].sort(),
  );
  const cap = stripComments(
    member(
      member(SRC, /\nclass CapacitorTransport implements NativeTransport /),
      /\n {2}async invoke<T>\(/,
    ),
  );
  assert.equal([...cap.matchAll(RECOVERY_LIT)].length, CAPACITOR_RECOVERY_SITES);
  assert.match(
    cap,
    /if \(command === "e2ee_text_seat_list_recover_commit"\) \{\s*const \{ json \} = await this\.#plugin\.textSeatListRecoverCommit\(\s*\(args as Record<string, unknown>\) \?\? \{\},\s*\);\s*return JSON\.parse\(json\) as T;\s*\}/,
  );
  // The probe has no route of its own: the plugin's `call()` answers it.
  const call = cap.indexOf("this.#plugin.call(");
  assert.ok(call > cap.indexOf(RECOVER.commit) && call > 0);
});

test("S16: the bridge drops an open preview when it is built and before a session is torn down", () => {
  assert.match(
    stripComments(SRC),
    /this\.#transport = createNativeTransport\(\);\s*this\.#protectedRecoveryCancel\(\);/,
  );
  assert.equal(count(SRC, "this.#protectedRecoveryCancel()"), 3);
});

interface RecoveryHarness {
  kind: string;
  capable: boolean;
  main: boolean;
  flag: { ownerRecovery?: boolean };
  sessionId: string | undefined;
  native: [string, unknown][];
  answers: Record<string, (args: unknown) => unknown>;
  requests: [string, string, unknown][];
  devices: unknown;
  changed: number;
  latched: number;
  cancel(): void;
  port(): {
    invoke(cmd: string, args: unknown): Promise<unknown>;
    offered(): boolean;
    ask(): Promise<boolean>;
    advertised(): boolean;
    sessionId(): string | null;
    publishKeys(): Promise<void>;
  };
  protectedRecoveryCapable(): boolean;
  /** The ordinary top-up (`#replenish`). */
  topUp(): Promise<void>;
}

/** The recovery members, lifted; native, courier and session are stubs. */
function recoveryHarness(platform = "web"): RecoveryHarness {
  const from = SRC.indexOf(
    "  // ---- Owner recovery of a protected channel ----",
  );
  const slice = SRC.slice(
    from,
    SRC.lastIndexOf("\n  /**", SRC.indexOf("\n  #protectedAttachmentInvoke<")),
  );
  assert.ok(from > 0 && slice.length > 0);
  // `#replenish` and `#replenishNow`, the other user of the key slot.
  const topUpAt = SRC.indexOf("\n  #replenish(): Promise<void> {");
  const topUp = SRC.slice(topUpAt, SRC.indexOf("\n  /**", topUpAt));
  assert.ok(topUpAt > 0 && topUp.includes("async #replenishNow("));
  const ts = `class Harness {
  kind = "tauri"; capable = true; main = true; flag = { ownerRecovery: true };
  sessionId = "S1"; native = []; answers = {}; requests = []; devices = [];
  changed = 0; latched = 0;
  status = new Map([["state", { device_id: "D" }]]);
  get #client() { return { user: { id: "U" }, sessionId: this.sessionId }; }
  #ptRecoveryAsked = null;
  #ptRecoveryOk = false;
  #replenishing = null;
  topUp() { return this.#replenish(); }
  ${topUp}
  #protectedTransportKind() { return this.kind; }
  protectedTextCapable() { return this.capable; }
  #protectedPlatformChanged() { this.changed++; }
  #raiseStoreOwnedByAnotherAccount() { this.latched++; }
  protectedFlag() { return this.flag; }
  #invoke(command, args) {
    this.native.push([command, args]);
    const answer = this.answers[command];
    if (!answer) return Promise.reject({ type: "invalid_argument", field: "command" });
    return Promise.resolve().then(() => answer(args));
  }
  async #api(method, path, body) {
    this.requests.push([method, path, body]);
    return method === "GET" ? this.devices : undefined;
  }
  cancel() { this.#protectedRecoveryCancel(); }
  port() { return this.#protectedRecoveryPort(); }
  ${slice.replaceAll("IS_MAIN_WINDOW", "this.main")}
}`;
  const Cls = new Function(
    "TEXT_RECOVERY_COMMANDS",
    "Capacitor",
    "mapRecoveryInvokeError",
    "isUnknownCommand",
    "isMissingCommandError",
    `${stripTypeScriptTypes(ts)}\nreturn Harness;`,
  )(
    TEXT_RECOVERY_COMMANDS,
    { getPlatform: () => platform },
    mapRecoveryInvokeError,
    isUnknownCommand,
    new Function(
      `${stripTypeScriptTypes(memberDecl(SRC, /\nfunction isMissingCommandError\(/))}\nreturn isMissingCommandError;`,
    )(),
  );
  return new Cls() as RecoveryHarness;
}

const refuse = (error: unknown) => () => {
  throw error;
};
const OFF_TAURI = { type: "invalid_argument", field: "command" };
const OFF = { source: "client", reason: "recovery_unavailable" };

test("S16 run: only a literal 1 from the shell offers recovery; both ways to say off read the same", async () => {
  for (const [name, answer, want] of [
    ["1", () => 1, true],
    ["0", () => 0, false],
    ["true", () => true, false],
    ["electron off", refuse({ type: "unavailable" }), false],
    ["no such command", refuse("Command x not found"), false],
    ["missing", refuse(OFF_TAURI), false],
    [
      "android without it",
      refuse({ type: "invalid_argument", field: "name" }),
      false,
    ],
  ] as const) {
    const h = recoveryHarness();
    h.answers[RECOVER.probe] = answer;
    assert.equal(h.protectedRecoveryCapable(), false, `${name}: not asked yet`);
    assert.equal(h.port().offered(), false, name);
    assert.equal(await h.port().ask(), want, name);
    assert.equal(await h.port().ask(), want, name);
    assert.equal(h.native.length, 1, `${name}: a definite answer is kept`);
    assert.equal(h.protectedRecoveryCapable(), want, name);
    assert.equal(h.changed, want ? 1 : 0, `${name}: readers re-run`);
    assert.equal(h.latched, 0, `${name}: never a latch`);
  }
  // An error that says nothing is no for now, and asked again.
  const h = recoveryHarness();
  h.answers[RECOVER.probe] = refuse({ type: "busy" });
  assert.equal(await h.port().ask(), false);
  h.answers[RECOVER.probe] = () => 1;
  assert.equal(await h.port().ask(), true);
});

test("S16 run: an absent advert or an unknown session offers nothing", async () => {
  const h = recoveryHarness();
  h.answers[RECOVER.probe] = () => 1;
  assert.equal(await h.port().ask(), true);
  h.flag = {};
  assert.equal(h.port().offered(), false, "an older server");
  assert.equal(h.port().advertised(), false);
  h.flag = { ownerRecovery: true };
  h.sessionId = undefined;
  assert.equal(h.port().offered(), false);
  assert.equal(h.port().sessionId(), null);
  h.sessionId = "";
  assert.equal(h.port().sessionId(), null, "an empty id is no session");
});

test("S16 run: iOS and a browser are never asked and never sent a cancel; Android is", async () => {
  for (const [kind, platform, asked] of [
    ["capacitor", "ios", false],
    ["web", "web", false],
    ["capacitor", "android", true],
    ["electron", "web", true],
    ["tauri", "web", true],
  ] as const) {
    const h = recoveryHarness(platform);
    h.kind = kind;
    h.answers[RECOVER.probe] = () => 1;
    h.capable = kind !== "web";
    h.cancel();
    await settle();
    assert.deepEqual(
      h.native.map(([c]) => c),
      asked ? [RECOVER.cancel] : [],
      `${kind}/${platform}`,
    );
    assert.equal(await h.port().ask(), asked, `${kind}/${platform}`);
  }
  // A popout never ends the main window's review.
  const h = recoveryHarness();
  h.main = false;
  h.cancel();
  await settle();
  assert.deepEqual(h.native, []);
});

test("S16 run: a shell that is off refuses preview and commit as one answer, and still ends a pending recovery", async () => {
  for (const [shell, error, probe] of [
    ["tauri", OFF_TAURI, () => 0],
    [
      "electron",
      { type: "unavailable" },
      refuse({ type: "unavailable" }),
    ],
  ] as const) {
    const h = recoveryHarness();
    h.kind = shell;
    h.answers[RECOVER.probe] = probe;
    h.answers[RECOVER.preview] = refuse(error);
    h.answers[RECOVER.commit] = refuse(error);
    h.answers[RECOVER.abandon] = () => ({ outcome: "abandoned" });
    const port = h.port();
    await port.ask();
    await assert.rejects(port.invoke(RECOVER.preview, {}), OFF, shell);
    await assert.rejects(port.invoke(RECOVER.commit, {}), OFF, shell);
    assert.deepEqual(await port.invoke(RECOVER.abandon, {}), {
      outcome: "abandoned",
    });
    assert.equal(h.latched, 0);
  }
});

test("S16 run: a commit whose page could not be shown is busy while the shell stays on; other errors pass", async () => {
  const h = recoveryHarness();
  h.kind = "electron";
  h.answers[RECOVER.probe] = () => 1;
  h.answers[RECOVER.commit] = refuse({ type: "unavailable" });
  const port = h.port();
  await port.ask();
  await assert.rejects(port.invoke(RECOVER.commit, {}), { type: "busy" });
  assert.equal(h.protectedRecoveryCapable(), true, "still offered");
  for (const e of [
    { type: "busy" },
    { type: "declined" },
    { type: "recovery_pending", channel_id: "C" },
  ]) {
    h.answers[RECOVER.commit] = refuse(e);
    await assert.rejects(port.invoke(RECOVER.commit, {}), e);
  }
  h.answers[RECOVER.preview] = refuse({
    type: "mls_store_owned_by_another_account",
  });
  await assert.rejects(port.invoke(RECOVER.preview, {}));
  assert.equal(h.latched, 1);
  h.capable = false;
  await assert.rejects(port.invoke(RECOVER.abandon, {}), {
    reason: "not_capable",
  });
  h.capable = true;
  await assert.rejects(port.invoke("e2ee_text_state", {}), {
    reason: "not_allowed",
  });
});

test("S16 run: a refused cancel is swallowed, also one that throws at once", async () => {
  const h = recoveryHarness();
  h.capable = false;
  h.cancel();
  await settle();
  assert.deepEqual(h.native, [[RECOVER.cancel, {}]], "sent without a session");
});

test("S16 run: keys are published now: a top-up while it fits, the whole set otherwise", async () => {
  const publish = async (count: number, topUp: unknown = { keys: 1 }) => {
    const h = recoveryHarness();
    h.devices = [
      { device_id: "OTHER", one_time_key_count: 0 },
      { device_id: "D", one_time_key_count: count },
    ];
    h.answers.e2ee_replenish = () => topUp;
    h.answers.e2ee_backup_rederive_republish = () => ({ keys: 2 });
    h.answers.e2ee_mark_published = () => null;
    await h.port().publishKeys();
    return h;
  };
  let h = await publish(0);
  assert.deepEqual(h.native[0], ["e2ee_replenish", { serverRemaining: 0 }]);
  assert.deepEqual(h.requests, [
    ["GET", "/e2ee/devices/U", undefined],
    ["PUT", "/e2ee/keys", { keys: 1 }],
  ]);
  assert.equal(h.native.at(-1)![0], "e2ee_mark_published");
  h = await publish(69);
  assert.deepEqual(h.native[0], ["e2ee_replenish", { serverRemaining: 19 }]);
  h = await publish(70);
  assert.equal(h.native[0][0], "e2ee_backup_rederive_republish");
  assert.deepEqual(h.requests[1], [
    "PUT",
    "/e2ee/keys",
    { keys: 2, replace_one_time_keys: true },
  ]);
  // Never beside the ordinary top-up, whichever starts first.
  for (const first of ["topUp", "publish"] as const) {
    const h = recoveryHarness();
    h.devices = [{ device_id: "D", one_time_key_count: 0 }];
    let made = 0;
    h.answers.e2ee_replenish = () => ({ keys: ++made });
    h.answers.e2ee_mark_published = () => null;
    const runs =
      first === "topUp"
        ? [h.topUp(), h.port().publishKeys()]
        : [h.port().publishKeys(), h.topUp()];
    await Promise.all(runs);
    // Each batch is marked before the next one is made.
    assert.deepEqual(
      h.native.map(([c]) => c),
      first === "topUp"
        ? [
            "e2ee_replenish",
            "e2ee_mark_published",
            "e2ee_replenish",
            "e2ee_mark_published",
          ]
        : ["e2ee_replenish", "e2ee_mark_published"],
      first,
    );
  }
  // One that fails leaves the slot free, and nothing is marked for it.
  const bad = recoveryHarness();
  bad.devices = [{ device_id: "D", one_time_key_count: 0 }];
  bad.answers.e2ee_replenish = refuse({ type: "storage" });
  await assert.rejects(bad.port().publishKeys());
  bad.answers.e2ee_replenish = () => ({ keys: 1 });
  bad.answers.e2ee_mark_published = () => null;
  await bad.topUp();
  assert.equal(bad.native.at(-1)![0], "e2ee_mark_published");
  // Not on the server's list, or nothing to hand over: said, not hidden.
  const gone = recoveryHarness();
  await assert.rejects(gone.port().publishKeys(), { reason: "not_registered" });
  await assert.rejects(publish(0, null), { reason: "no_keys" });
});

// Control: leave the filter out, or filter before `current()` is asked.
test("history floor: a line that no longer holds leaves the channel's timeline, other lines stay", () => {
  const arm = /\n {6}onHistoryFloorGone: (\(channelId\) => \{.*?\n {6}\}),\n/s;
  const found = arm.exec(SRC);
  assert.ok(found, "onHistoryFloorGone is handed to the manager");
  const make = new Function("current", `return ${found[1]};`);
  const lines = new Map([
    ["C1", [{ kind: "history_floor" }, { kind: "new_device" }]],
    ["C2", [{ kind: "history_floor" }]],
  ]);
  const self = { protectedTimelineMarkers: lines };
  make.call(self, () => false)("C1");
  assert.equal(lines.get("C1")?.length, 2, "nothing after the session ended");
  make.call(self, () => true)("C1");
  assert.deepEqual(lines.get("C1"), [{ kind: "new_device" }]);
  assert.equal(lines.get("C2")?.length, 1);
});
