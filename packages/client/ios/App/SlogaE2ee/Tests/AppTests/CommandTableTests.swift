// CommandTableTests (lane T6, IE Wave 3, gate G9): the iOS E2ee plugin's
// command table and its Capacitor bridge contract (plan D5, §5).
//
// What is pinned, and why it matters:
//   - The table: counts, name shape, the exact 39 generic commands, the
//     exact 22 call-plane commands, the 8 confirm-gated names and the 14
//     dedicated methods. A confirm-gated name drifting to generic would run a
//     consent commit on the engine worker instead of its own thread; a
//     native-only, secret-bearing name becoming routable would hand a
//     recovery code or plaintext to the webview; a call-downgrade arming
//     primitive becoming routable would let the webview take a call to
//     plaintext without the native dialog.
//   - Each call-plane name's camelCased engine method exists in the generated
//     bindings (a compile-time reference table: a rename breaks the build).
//
// iOS call E2EE phase 2 (W2, lane L2i): `.call`, callCount, the 22-name set,
// e2ee_call_confirm_downgrade → callConfirmDowngrade, per-route duplicate
// checks and the arming names in `unroutableNames` were added here.
//
// Multi-device (plan D5): e2ee_split_commit / e2ee_split_discard (generic)
// and e2ee_split_begin → splitBegin (confirm-gated) were added here.
//
// Slice 1 (encrypted delete and timed disappearing, plan F8): the six generic
// commands, their compile-time engine references, the required `options`
// object of the two timed sends, and sweep / newest_message among the reads
// that never provision were added here. They compile only against bindings
// regenerated with those methods (desktop 1557f9c or later).
//
// Slice 3 (encrypted message status, plan F8): e2ee_send_receipts and
// e2ee_confirm_receipts are generic since the xcframework regenerated from
// desktop cf28c8c. Pinned like Slice 1: in contractGeneric, with
// compile-time engine references, their argument refusals (camelCase
// fields, a required JSON boolean `resend`, pointers that are a string or
// absent/null) and a never-provision read of each.
//
// Phase 4 slice 4 (chunked attachment downloads): the `.chunkedFetch` and
// `.chunkedFetchCancel` routes, their hand-typed name sets and counts (130
// rows), compile-time references to the four engine methods, the argument
// refusals, `allowDirect` true only for a JSON `true`, every base but the
// pinned one refused as bad_base, the pinned base (the host app's Info.plist
// SlogaAutumnOrigin, pinned when the engine was built) accepted, the progress
// relay's payload, thread and weak hold, and the autumn base pin reachable
// under no command name, plugin method or selector. They compile only
// against bindings regenerated from desktop feat/p4-slice4.
//
// Phase 4 renderer R1 (receiving large files): the `.chunkedSave` and
// `.networkMetered` routes with their hand-typed one-name sets (134 rows,
// out 49 with the two channel text save names), `confirmed` true only for
// a JSON `true` and read, never refused, by both fetches, the three save
// methods referenced at compile time and reachable under no command name,
// plugin method or selector, the save's argument refusals and its refusal
// of a well-formed id with no dialog and no resolve, and the metered query
// resolving a bare JSON bool. They compile only against bindings
// regenerated from desktop 1f90d4f or later. The save's "saved" and
// "dismissed" answers need the folder picker, so they are not driven here.
//
// Owner recovery of a protected channel: its five names are `.out` (156
// rows, out 54). Protected servers add five more (161 rows, out 59), which
// now close the `.out` block.
//
// Phase 4 send side (sending large files): the `.largeSend`,
// `.engineUpload`, `.engineUploadCancel` and `.uploadUpkeep` routes with
// their hand-typed name sets (151 rows), compile-time references to the 17
// engine methods with the labels the arms pass, the argument refusals
// (64-bit sizes read as Int64, negatives refused; a push's base64 refused
// above 1,398,104 characters, before it is decoded), `allowDirect` of any
// shape read and never refused by both uploads, and passed on only through
// isTrue (a scan of the plugin's source), every base but the pinned one refused
// as bad_base by both uploads, the limits read and the owed flush, the
// bounded large-send worker answering transfer_busy, and none of the 17
// reachable as a plugin method or selector. They compile only against
// bindings regenerated from desktop feat/p4-send (115edeb or later). An
// upload itself needs a server, so none is driven past the base check here.
//   - The surface Capacitor resolves: JS name, method list, selectors.
//   - Behaviour through a real CAPPluginCall, invoked the way Capacitor's
//     handleJSCall does (`perform(selector, with:)` on a serial queue):
//     the exact reject JSON CapacitorTransport parses, settle exactly once,
//     refused commands refused before any hand-off, and no consent dialog.
//
// Engine use: the plugin always goes through E2eeRuntime.shared, i.e. the
// app's REAL store directory. Valid arguments are sent only to commands that
// never provision (is_provisioned, status, send_mode, sweep,
// newest_message, send_receipts, confirm_receipts). Every other command
// here carries arguments the plugin must refuse before an engine method runs.
// wipe (no arguments to get wrong) is therefore never invoked. The chunked
// fetch and the ack flush get a well-formed call only with a base the engine
// refuses before any request, or with the pinned base while the store does
// not exist (nothing to fetch, no ack owed, so no request either); the
// cancel is a no-op while nothing runs.
//
// Known-bad control: set `t6Control` to true. Every expectation then switches
// to a deliberately wrong twin, and every test in this class must fail.
import AcutestE2eeBindings
import Capacitor
import UIKit
import XCTest
@testable import SlogaE2ee

/// false in the checked-in file. The control run uses a copy with true.
private let t6Control = false

/// `real`, or its deliberately wrong twin in the control run.
private func pin<T>(_ real: T, wrong: T) -> T {
    t6Control ? wrong : real
}

// MARK: - The contract (ie-w3-contracts.md "Plugin bridge contract"), typed in by hand

/// §5 IN column, generic `call` mux. Hand-typed from the contract, NOT read
/// from E2eeCommands, so the table cannot vouch for itself.
private let contractGeneric: [String] = [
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
]

/// Slice 1 (plan F8): the six generic commands, hand-typed from the plan.
private let contractSliceOne: [String] = [
    "e2ee_encrypt_with",
    "e2ee_encrypt_group_with",
    "e2ee_delete_messages",
    "e2ee_delete_for_everyone",
    "e2ee_sweep",
    "e2ee_newest_message",
]

/// Slice 3 (plan F8): the two receipt commands, hand-typed from the plan.
/// Generic, like contractSliceOne.
private let contractSliceThree: [String] = [
    "e2ee_send_receipts",
    "e2ee_confirm_receipts",
]

private let contractNative: [String] = [
    "e2ee_attachment_copy_image",
    "e2ee_attachment_save",
]

/// p2-w2-contracts.md C-W2-3: the 22 names the `call` mux runs on the CALL
/// worker. Hand-typed from the contract, NOT read from E2eeCommands.
private let contractCall: [String] = [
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
]

/// Phase 4 slice 4: the three names the `call` mux runs on the FETCH worker,
/// the same commands Tauri and Electron serve. Hand-typed, NOT read from
/// E2eeCommands.
private let contractChunkedFetch: [String] = [
    "e2ee_attachment_fetch_chunked",
    "e2ee_text_attachment_fetch_chunked",
    "e2ee_attachment_ack_flush",
]

/// Phase 4 slice 4: the one name the `call` mux runs on the fetch CANCEL
/// worker.
private let contractChunkedFetchCancel: [String] = [
    "e2ee_attachment_fetch_cancel",
]

/// Phase 4 renderer R1: the streamed save, on the fetch worker; Tauri's
/// name. It resolves only "saved" or "dismissed".
private let contractChunkedSave: [String] = [
    "e2ee_attachment_save_chunked",
]

/// Phase 4 renderer R1: the metered query, answered natively.
private let contractNetworkMetered: [String] = [
    "e2ee_network_metered",
]

/// Phase 4 send side: the eleven names the `call` mux runs on the bounded
/// LARGE-SEND worker (the stream steps and their channel twins, the two
/// sender checks, the pending list), the Tauri names. Hand-typed, NOT read
/// from E2eeCommands.
private let contractLargeSend: [String] = [
    "e2ee_attachment_stream_begin",
    "e2ee_attachment_stream_push",
    "e2ee_attachment_stream_finish",
    "e2ee_attachment_stream_abort",
    "e2ee_text_attachment_stream_begin",
    "e2ee_text_attachment_stream_push",
    "e2ee_text_attachment_stream_finish",
    "e2ee_text_attachment_stream_abort",
    "e2ee_attachment_send_check",
    "e2ee_attachment_send_precheck",
    "e2ee_attachment_uploads_pending",
]

/// Phase 4 send side: the two uploads, on the UPLOAD worker.
private let contractEngineUpload: [String] = [
    "e2ee_attachment_upload",
    "e2ee_text_attachment_upload",
]

/// Phase 4 send side: the upload cancel, on a worker of its own.
private let contractEngineUploadCancel: [String] = [
    "e2ee_attachment_upload_cancel",
]

/// Phase 4 send side: discard, limits and owed flush, on the UPKEEP worker.
private let contractUploadUpkeep: [String] = [
    "e2ee_attachment_upload_discard",
    "e2ee_attachment_upload_limits",
    "e2ee_attachment_owed_flush",
]

/// The base64 length a push may carry (1 MiB of plaintext), hand-typed.
private let maxPushBase64Length = 1_398_104

private let transferBusyJSON = "{\"type\":\"transfer_busy\"}"

/// The production autumn base, hand-typed: SLOGA_AUTUMN_ORIGIN of both
/// build configs, which the app's Info.plist SlogaAutumnOrigin carries and
/// E2eeRuntime.engine() pins when it builds the engine.
private let productionAutumnBase = "https://app.sloga.gg/media"

/// Bases the engine refuses as bad_base before any request, whatever was
/// pinned: another host, the pinned host without, with another or with a
/// longer prefix, prefix case, another scheme, a port, userinfo, empty. (A
/// trailing slash or an upper-case host is the same base once normalized,
/// so neither is here.)
private let refusedAutumnBases: [String] = [
    "https://evil.invalid/media",
    "https://app.sloga.gg.evil.invalid/media",
    "https://app.sloga.gg",
    "https://app.sloga.gg/other",
    "https://app.sloga.gg/Media",
    "https://app.sloga.gg/media/x",
    "http://app.sloga.gg/media",
    "https://app.sloga.gg:8443/media",
    "https://user@app.sloga.gg/media",
    "",
]

private let badBaseJSON = "{\"type\":\"transfer_failed\",\"reason\":\"bad_base\"}"
private let unprovisionedJSON = "{\"type\":\"attachment_unavailable\",\"state\":\"unprovisioned\"}"

private let contractDedicated: [String: String] = [
    "e2ee_wipe": "wipe",
    "e2ee_downgrade": "downgrade",
    "e2ee_enable_group": "enableGroup",
    "e2ee_add_group_member": "addGroupMember",
    "e2ee_mark_verified": "markVerified",
    "e2ee_accept_identity_change": "acceptIdentityChange",
    "e2ee_call_confirm_downgrade": "callConfirmDowngrade",
    "e2ee_split_begin": "splitBegin",
]

private let contractDedicatedMethods: [String] = [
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
]

/// Names that must never be routable from the webview: the secret- or
/// plaintext-bearing native-only engine methods under FE-style names (G8b),
/// the desktop recovery window, the call-downgrade ARMING primitives (only
/// the native dialog behind callConfirmDowngrade may take a call to
/// plaintext; Android's engine exports these, under any spelling they stay
/// unroutable here), the dedicated method's own name, the modal ids, and
/// near-misses of real names (case, whitespace, NUL, prefix, camelCase).
private let unroutableNames: [String] = [
    "callConfirmDowngrade",
    "mlsCallMarkDowngradeConfirmed",
    "mlsCallClearDowngradeConfirmed",
    "e2ee_mls_call_mark_downgrade_confirmed",
    "e2ee_mls_call_clear_downgrade_confirmed",
    "e2ee_call_mark_downgrade_confirmed",
    "e2ee_call_clear_downgrade_confirmed",
    "e2ee_call_downgrade",
    "callFrameKeys",
    "E2EE_CALL_FRAME_KEYS",
    "e2ee_call_frame_keys ",
    "e2ee_callframekeys",
    "e2ee_recovery_create",
    "e2ee_recovery_rotate",
    "e2ee_recovery_restore",
    "e2ee_recovery_finish",
    "e2ee_recovery_open",
    "e2ee_recovery_closed",
    "e2ee_recovery_discard_pending",
    "recoveryDiscardPending",
    "e2ee_recovery_context",
    "e2ee_backup_open_recovery",
    "e2ee_backup_take_pending_upload",
    "e2ee_backup_take_pending_republish",
    "e2ee_attachment_ciphertext",
    "e2ee_attachment_store",
    "e2ee_attachment_for_export",
    "e2ee_attachment_export_name",
    "e2ee_serve_attachment_for_render",
    "e2ee_disable",
    "e2ee_reenroll",
    "e2ee_verify",
    "e2ee_unverified",
    "e2ee_identity_change",
    "e2ee_peer_downgrade",
    "e2ee_group_plaintext_confirm",
    // Phase 4 slice 4: the autumn base pin (only the engine's construction
    // calls it, with the Info.plist value) under any spelling, and near-misses of the fetch
    // names (the channel fetch's command is e2ee_text_*).
    "pinAutumnBases",
    "e2ee_pin_autumn_bases",
    "e2ee_attachment_pin_autumn_bases",
    "e2ee_autumn_base",
    "attachmentFetchChunked",
    "attachmentAckFlush",
    "e2ee_channel_attachment_fetch_chunked",
    "e2ee_attachment_fetch_chunked ",
    "E2EE_ATTACHMENT_FETCH_CANCEL",
    // Phase 4 renderer R1: the three save methods (only the save mux calls
    // them, after the picker) under any spelling, and near-misses of the
    // save's name.
    "attachmentSaveName",
    "attachmentSaveLocalId",
    "attachmentSaveToDir",
    "e2ee_attachment_save_name",
    "e2ee_attachment_save_local_id",
    "e2ee_attachment_save_to_dir",
    "e2ee_attachment_save_chunked ",
    "E2EE_ATTACHMENT_SAVE_CHUNKED",
    "e2ee_save_chunked",
    // Phase 4 send side: the engine method names of the new commands and
    // near-misses of their names (the channel twins' commands are
    // e2ee_text_*).
    "attachmentStreamPush",
    "attachmentUpload",
    "attachmentUploadCancel",
    "attachmentUploadLimits",
    "e2ee_channel_attachment_upload",
    "e2ee_channel_attachment_stream_push",
    "e2ee_attachment_upload ",
    "E2EE_ATTACHMENT_STREAM_PUSH",
    "e2ee_attachment_stream",
    "e2ee_attachment_upload_direct",
    "",
    "e2ee_",
    "E2EE_STATUS",
    "e2ee_Status",
    "e2ee_status ",
    " e2ee_status",
    "e2ee_status" + String(Character(Unicode.Scalar(UInt8(0)))),
    "e2ee_wipe\n",
    "status",
    "wipe",
    "call",
]

/// Well-formed ULIDs for arguments that must look real, so a reject is about
/// routing and not about a malformed id.
private let peerId = "01J9Z3K4M5N6P7Q8R9S0T1V2W3"
private let selfId = "01J9Z3K4M5N6P7Q8R9S0T1V2W4"
private let deviceId = "01J9Z3K4M5N6P7Q8R9S0T1V2W5"
private let conversationId = "01J9Z3K4M5N6P7Q8R9S0T1V2W6"
private let sessionId = "01J9Z3K4M5N6P7Q8R9S0T1V2W7"

// MARK: - Table helpers

private func tableNames(where matches: (E2eeRoute) -> Bool) -> [String] {
    E2eeCommands.table.filter { matches($0.route) }.map { $0.name }
}

private func dedicatedTarget(_ route: E2eeRoute) -> String? {
    if case .dedicated(let method) = route {
        return method
    }
    return nil
}

private func duplicates(_ names: [String]) -> [String] {
    var seen = Set<String>()
    var dupes: [String] = []
    for name in names where !seen.insert(name).inserted && !dupes.contains(name) {
        dupes.append(name)
    }
    return dupes
}

/// The route block an entry belongs to. No `default`: a new E2eeRoute case
/// stops this file compiling until it is given a block (and so a duplicate
/// check and a count pin).
private func routeBlock(_ route: E2eeRoute) -> String {
    switch route {
    case .generic:
        return "generic"
    case .native:
        return "native"
    case .call:
        return "call"
    case .dedicated:
        return "dedicated"
    case .chunkedFetch:
        return "chunkedFetch"
    case .chunkedFetchCancel:
        return "chunkedFetchCancel"
    case .chunkedSave:
        return "chunkedSave"
    case .networkMetered:
        return "networkMetered"
    case .largeSend:
        return "largeSend"
    case .engineUpload:
        return "engineUpload"
    case .engineUploadCancel:
        return "engineUploadCancel"
    case .uploadUpkeep:
        return "uploadUpkeep"
    case .out:
        return "out"
    }
}

private let routeBlocks = [
    "generic", "native", "call", "dedicated", "chunkedFetch", "chunkedFetchCancel", "chunkedSave", "networkMetered",
    "largeSend", "engineUpload", "engineUploadCancel", "uploadUpkeep", "out",
]

/// e2ee_call_frame_keys → callFrameKeys: drop `e2ee_`, camelCase the rest
/// (the uniffi Swift naming the `.call` route relies on).
private func engineMethodName(_ command: String) -> String {
    let parts = command.dropFirst("e2ee_".count).split(separator: "_", omittingEmptySubsequences: false)
    guard let head = parts.first else {
        return ""
    }
    return String(head) + parts.dropFirst().map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined()
}

/// Compile-time reference table: every call-plane engine method, with the
/// argument labels the plugin must pass, taken as an unbound method of the
/// generated `E2eeEngine`. A rename, a dropped method or a relabelled
/// parameter in the bindings stops this file compiling. The string on each
/// line is the method's base name; the test ties it to the table's names.
/// A function, not a global, so no non-Sendable global state.
private func callPlaneEngineMethods() -> [(method: String, reference: Any)] {
    [
        ("pinCallIdentities", E2eeEngine.pinCallIdentities(selfUserId:userId:targetsJson:devicesJson:) as Any),
        ("callCreate", E2eeEngine.callCreate(channelId:userId:supersedes:) as Any),
        ("callJoinIntent", E2eeEngine.callJoinIntent(groupId:channelId:userId:) as Any),
        ("callVerifyJoinIntent", E2eeEngine.callVerifyJoinIntent(requestJson:) as Any),
        ("callAdmit", E2eeEngine.callAdmit(requestJson:claimedJson:) as Any),
        ("callProcess", E2eeEngine.callProcess(envelopeJson:userId:) as Any),
        ("callCommitWon", E2eeEngine.callCommitWon(groupId:wonEpoch:) as Any),
        ("callCommitLost", E2eeEngine.callCommitLost(groupId:) as Any),
        ("callPendingCommitEpoch", E2eeEngine.callPendingCommitEpoch(groupId:) as Any),
        ("callLeaveCleanup", E2eeEngine.callLeaveCleanup(groupId:) as Any),
        ("callLocalGroups", E2eeEngine.callLocalGroups(channelId:) as Any),
        ("callHeartbeat", E2eeEngine.callHeartbeat(groupId:) as Any),
        ("callRemove", E2eeEngine.callRemove(groupId:targetUserId:targetDeviceId:) as Any),
        ("callState", E2eeEngine.callState(groupId:) as Any),
        ("callRosterIdentities", E2eeEngine.callRosterIdentities(groupId:) as Any),
        ("callFrameKeys", E2eeEngine.callFrameKeys(groupId:) as Any),
        ("callAnnounce", E2eeEngine.callAnnounce(groupId:userId:) as Any),
        ("callClearDowngrade", E2eeEngine.callClearDowngrade(groupId:) as Any),
        ("callNonEnrolled", E2eeEngine.callNonEnrolled(groupId:sfuParticipantsJson:) as Any),
        ("mlsPublishKeyPackages", E2eeEngine.mlsPublishKeyPackages(userId:) as Any),
        ("mlsReplenish", E2eeEngine.mlsReplenish(userId:serverRemaining:) as Any),
        ("mlsExpireKeyPackages", E2eeEngine.mlsExpireKeyPackages as Any),
    ]
}

/// Slice 1's six engine methods, same technique: the labels the generic arms
/// pass. Compiles only against bindings that export them.
private func sliceOneEngineMethods() -> [(method: String, reference: Any)] {
    [
        ("encryptWith", E2eeEngine.encryptWith(peerUserId:selfUserId:peerBundleJson:selfBundleJson:content:attachments:optionsJson:) as Any),
        ("encryptGroupWith", E2eeEngine.encryptGroupWith(conversationId:selfUserId:bundlesJson:content:attachments:optionsJson:) as Any),
        ("deleteMessages", E2eeEngine.deleteMessages(conversation:ids:) as Any),
        ("deleteForEveryone", E2eeEngine.deleteForEveryone(conversation:selfUserId:peerBundleJson:selfBundleJson:ids:mids:) as Any),
        ("sweep", E2eeEngine.sweep as Any),
        ("newestMessage", E2eeEngine.newestMessage(conversation:) as Any),
    ]
}

/// Slice 3's two engine methods, same technique. The two pointers are both
/// `String?`, so a swap would compile: the source gate (G6-receipt-args)
/// pins which key feeds which label.
private func sliceThreeEngineMethods() -> [(method: String, reference: Any)] {
    [
        ("sendReceipts", E2eeEngine.sendReceipts(conversation:selfUserId:deliveredTo:openedTo:resend:) as Any),
        ("confirmReceipts", E2eeEngine.confirmReceipts(conversation:deliveredTo:openedTo:) as Any),
    ]
}

/// Phase 4 slice 4's four engine methods, same technique: the labels the
/// fetch arms pass. The channel fetch's method is
/// channelAttachmentFetchChunked (not derived from its command name).
/// Compiles only against bindings that export them.
private func chunkedFetchEngineMethods() -> [(method: String, reference: Any)] {
    [
        ("attachmentFetchChunked", E2eeEngine.attachmentFetchChunked(localId:autumnBase:sessionToken:allowDirect:confirmed:progress:) as Any),
        ("channelAttachmentFetchChunked", E2eeEngine.channelAttachmentFetchChunked(channelId:localId:autumnBase:sessionToken:allowDirect:confirmed:progress:) as Any),
        ("attachmentAckFlush", E2eeEngine.attachmentAckFlush(autumnBase:sessionToken:) as Any),
        ("attachmentFetchCancel", E2eeEngine.attachmentFetchCancel(localId:) as Any),
    ]
}

/// Phase 4 renderer R1's three save methods, same technique: the labels
/// ChunkedSave.saveChunked passes. Compiles only against bindings
/// that export them.
private func saveEngineMethods() -> [(method: String, reference: Any)] {
    [
        ("attachmentSaveName", E2eeEngine.attachmentSaveName(messageId:idx:) as Any),
        ("attachmentSaveLocalId", E2eeEngine.attachmentSaveLocalId(messageId:idx:) as Any),
        ("attachmentSaveToDir", E2eeEngine.attachmentSaveToDir(messageId:idx:dir:progress:) as Any),
    ]
}

/// Phase 4 send side's 17 engine methods, same technique: the labels the
/// arms pass, keyed by command. The channel twins' methods are
/// channelAttachment* (not derived from their command names). Compiles only
/// against bindings that export them.
private func largeSendEngineMethods() -> [(command: String, method: String, reference: Any)] {
    [
        ("e2ee_attachment_stream_begin", "attachmentStreamBegin", E2eeEngine.attachmentStreamBegin(peerUserId:name:mime:total:) as Any),
        ("e2ee_attachment_stream_push", "attachmentStreamPush", E2eeEngine.attachmentStreamPush(localId:offset:bytes:) as Any),
        ("e2ee_attachment_stream_finish", "attachmentStreamFinish", E2eeEngine.attachmentStreamFinish(localId:) as Any),
        ("e2ee_attachment_stream_abort", "attachmentStreamAbort", E2eeEngine.attachmentStreamAbort(localId:) as Any),
        ("e2ee_text_attachment_stream_begin", "channelAttachmentStreamBegin", E2eeEngine.channelAttachmentStreamBegin(channelId:name:mime:total:) as Any),
        ("e2ee_text_attachment_stream_push", "channelAttachmentStreamPush", E2eeEngine.channelAttachmentStreamPush(channelId:localId:offset:bytes:) as Any),
        ("e2ee_text_attachment_stream_finish", "channelAttachmentStreamFinish", E2eeEngine.channelAttachmentStreamFinish(channelId:localId:) as Any),
        ("e2ee_text_attachment_stream_abort", "channelAttachmentStreamAbort", E2eeEngine.channelAttachmentStreamAbort(channelId:localId:) as Any),
        ("e2ee_attachment_send_check", "attachmentSendCheck", E2eeEngine.attachmentSendCheck(selfUserId:localIds:conversation:) as Any),
        ("e2ee_attachment_send_precheck", "attachmentSendPrecheck", E2eeEngine.attachmentSendPrecheck(selfUserId:conversation:sizes:) as Any),
        ("e2ee_attachment_uploads_pending", "attachmentUploadsPending", E2eeEngine.attachmentUploadsPending as Any),
        ("e2ee_attachment_upload", "attachmentUpload", E2eeEngine.attachmentUpload(selfUserId:localId:autumnBase:sessionToken:allowDirect:progress:) as Any),
        ("e2ee_text_attachment_upload", "channelAttachmentUpload", E2eeEngine.channelAttachmentUpload(selfUserId:channelId:localId:autumnBase:sessionToken:allowDirect:progress:) as Any),
        ("e2ee_attachment_upload_cancel", "attachmentUploadCancel", E2eeEngine.attachmentUploadCancel(localId:) as Any),
        ("e2ee_attachment_upload_discard", "attachmentUploadDiscard", E2eeEngine.attachmentUploadDiscard(channelId:localId:autumnBase:sessionToken:) as Any),
        ("e2ee_attachment_upload_limits", "attachmentUploadLimits", E2eeEngine.attachmentUploadLimits(autumnBase:sessionToken:) as Any),
        ("e2ee_attachment_owed_flush", "attachmentOwedFlush", E2eeEngine.attachmentOwedFlush(autumnBase:sessionToken:) as Any),
    ]
}

/// The engine method behind the dedicated callConfirmDowngrade, same
/// technique (the dialog is core's, through NativeConfirm).
private func callConfirmDowngradeEngineMethod() -> (method: String, reference: Any) {
    ("callConfirmDowngrade", E2eeEngine.callConfirmDowngrade(groupId:sfuParticipantsJson:displayNamesJson:) as Any)
}

/// The G6 grep shape: `e2ee_` then at least one of [a-z0-9_].
private func malformedNames(_ names: [String]) -> [String] {
    names.filter { name in
        guard name.hasPrefix("e2ee_"), name.count > 5 else {
            return true
        }
        return !name.unicodeScalars.allSatisfy { scalar in
            ("a"..."z").contains(scalar) || ("0"..."9").contains(scalar) || scalar == "_"
        }
    }
}

// MARK: - Call capture

/// Lets a value cross into a queue/thread closure without a Sendable warning.
/// Only used for objects the test hands over once and never mutates.
private struct Handoff<Value>: @unchecked Sendable {
    let value: Value
}

private final class Locked<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Value

    init(_ value: Value) {
        stored = value
    }

    var value: Value {
        lock.lock()
        defer { lock.unlock() }
        return stored
    }

    func set(_ value: Value) {
        lock.lock()
        stored = value
        lock.unlock()
    }
}

private struct Rejection {
    let message: String
    let code: String?
    let data: [String: Any]?
}

private struct Outcome {
    var resolves: [[String: Any]] = []
    var rejects: [Rejection] = []

    var count: Int {
        resolves.count + rejects.count
    }
}

/// Capturing success/error handlers for one CAPPluginCall.
private final class Probe: @unchecked Sendable {
    private let lock = NSLock()
    private var outcome = Outcome()
    let settled: XCTestExpectation

    init(_ settled: XCTestExpectation) {
        // A second settle is counted and asserted on, not trapped.
        settled.assertForOverFulfill = false
        self.settled = settled
    }

    func resolved(_ data: [String: Any]?) {
        lock.lock()
        outcome.resolves.append(data ?? [:])
        lock.unlock()
        settled.fulfill()
    }

    func rejected(_ error: CAPPluginCallError?) {
        lock.lock()
        outcome.rejects.append(Rejection(message: error?.message ?? "<nil error>", code: error?.code, data: error?.data))
        lock.unlock()
        settled.fulfill()
    }

    var snapshot: Outcome {
        lock.lock()
        defer { lock.unlock() }
        return outcome
    }
}

private struct Invocation {
    let outcome: Outcome
    /// Settled before the plugin method returned on the bridge queue, so the
    /// call was refused without handing anything to another thread.
    let settledInline: Bool
}

private func jsonValue(_ text: String) -> Any? {
    guard let data = text.data(using: .utf8) else {
        return nil
    }
    return try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
}

private func isJSONBool(_ value: Any?) -> Bool {
    guard let number = value as? NSNumber else {
        return false
    }
    return CFGetTypeID(number) == CFBooleanGetTypeID()
}

/// One event the progress relay emitted, and whether it ran on main.
private struct ProgressEmit {
    let event: String
    let data: [String: Any]
    let onMain: Bool
}

/// A CAPPlugin standing in for E2eePlugin under the progress relay: it
/// records each notifyListeners (both variants) instead of sending it.
private final class ProgressRecorder: CAPPlugin, @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [ProgressEmit] = []

    override func notifyListeners(_ eventName: String, data: [String: Any]?) {
        record(eventName, data)
    }

    override func notifyListeners(_ eventName: String, data: [String: Any]?, retainUntilConsumed retain: Bool) {
        record(eventName, data)
    }

    private func record(_ eventName: String, _ data: [String: Any]?) {
        let emit = ProgressEmit(event: eventName, data: data ?? [:], onMain: Thread.isMainThread)
        lock.lock()
        stored.append(emit)
        lock.unlock()
    }

    var emitted: [ProgressEmit] {
        lock.lock()
        defer { lock.unlock() }
        return stored
    }
}

final class CommandTableTests: XCTestCase {
    /// Stand-in for Capacitor's serial "bridge" queue (CapacitorBridge.swift:131).
    private let bridgeQueue = DispatchQueue(label: "t6.bridge")

    override func tearDown() {
        // Safety net: if a broken build ever let a refused command reach a
        // consent prompt, decline it so nothing can be committed.
        NativeConfirmPresenter.shared.declineAll()
        super.tearDown()
    }

    // MARK: Table

    func testTableHasNoDuplicateNames() {
        let all = E2eeCommands.table.map { $0.name }
        // Detector control: a duplicate planted in a copy is found.
        XCTAssertEqual(duplicates(all + ["e2ee_wipe"]), pin(["e2ee_wipe"], wrong: []))
        XCTAssertEqual(duplicates(all), pin([], wrong: ["e2ee_status"]))
        XCTAssertEqual(Set(all).count, all.count)
    }

    /// Every route block on its own, `.call` included: a line duplicated
    /// inside one block is reported against that block, and every entry
    /// belongs to exactly one block.
    func testNoRouteBlockHasADuplicateName() {
        var blocks: [String: [String]] = [:]
        for entry in E2eeCommands.table {
            blocks[routeBlock(entry.route), default: []].append(entry.name)
        }
        XCTAssertEqual(blocks.keys.sorted(), routeBlocks.sorted(), "every route block is populated")
        XCTAssertEqual(blocks.values.map { $0.count }.reduce(0, +), E2eeCommands.table.count)

        // Detector control: a `.call` line duplicated in a copy is found.
        let call = blocks["call", default: []]
        XCTAssertFalse(call.isEmpty)
        XCTAssertEqual(duplicates(call + call.prefix(1)), pin(Array(call.prefix(1)), wrong: []))

        for block in routeBlocks {
            XCTAssertEqual(duplicates(blocks[block, default: []]), pin([], wrong: ["<\(block)>"]), "duplicate in the \(block) block")
        }
        // Dedicated targets too: two confirm-gated names on one method would
        // let the cheaper name stand in for the other.
        let targets = E2eeCommands.table.compactMap { dedicatedTarget($0.route) }
        XCTAssertEqual(duplicates(targets), pin([], wrong: ["wipe"]), "dedicated targets")
    }

    func testRouteCountsMatchThePins() {
        let generic = tableNames { $0 == .generic }
        let native = tableNames { $0 == .native }
        let call = tableNames { $0 == .call }
        let dedicated = tableNames { dedicatedTarget($0) != nil }
        let chunkedFetch = tableNames { $0 == .chunkedFetch }
        let chunkedFetchCancel = tableNames { $0 == .chunkedFetchCancel }
        let chunkedSave = tableNames { $0 == .chunkedSave }
        let networkMetered = tableNames { $0 == .networkMetered }
        let largeSend = tableNames { $0 == .largeSend }
        let engineUpload = tableNames { $0 == .engineUpload }
        let engineUploadCancel = tableNames { $0 == .engineUploadCancel }
        let uploadUpkeep = tableNames { $0 == .uploadUpkeep }
        let out = tableNames { $0 == .out }

        XCTAssertEqual(largeSend.count, pin(11, wrong: 10))
        XCTAssertEqual(engineUpload.count, 2)
        XCTAssertEqual(engineUploadCancel.count, 1)
        XCTAssertEqual(uploadUpkeep.count, 3)
        XCTAssertEqual(generic.count, pin(47, wrong: 46))
        XCTAssertEqual(native.count, 2)
        XCTAssertEqual(call.count, pin(22, wrong: 23))
        XCTAssertEqual(dedicated.count, 8)
        XCTAssertEqual(chunkedFetch.count, pin(3, wrong: 2))
        XCTAssertEqual(chunkedFetchCancel.count, 1)
        XCTAssertEqual(chunkedSave.count, pin(1, wrong: 0))
        XCTAssertEqual(networkMetered.count, 1)
        XCTAssertEqual(out.count, 59)
        XCTAssertEqual(out.count, E2eeCommands.outCount)
        // Protected S4 appended the two history names, S3 the twelve file
        // commands, Phase 4 renderer R1 the two streamed channel file names
        // owner recovery its five and Protected servers theirs; iOS never builds the text manager, so all stay `.out`.
        // The `.out` block ends with them again now that Slice 3's receipt
        // rows are generic.
        XCTAssertEqual(Array(out.suffix(26)), [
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
        ])
        XCTAssertTrue(Set(out).isDisjoint(with: contractSliceThree), "the receipt commands are no longer .out")
        XCTAssertEqual(E2eeCommands.genericCount, 47)
        XCTAssertEqual(E2eeCommands.nativeCount, 2)
        XCTAssertEqual(E2eeCommands.callCount, pin(22, wrong: 0))
        XCTAssertEqual(E2eeCommands.dedicatedCount, 8)
        XCTAssertEqual(E2eeCommands.chunkedFetchCount, 3)
        XCTAssertEqual(E2eeCommands.chunkedFetchCancelCount, pin(1, wrong: 0))
        XCTAssertEqual(E2eeCommands.chunkedSaveCount, 1)
        XCTAssertEqual(E2eeCommands.networkMeteredCount, 1)
        XCTAssertEqual(E2eeCommands.largeSendCount, pin(11, wrong: 0))
        XCTAssertEqual(E2eeCommands.engineUploadCount, 2)
        XCTAssertEqual(E2eeCommands.engineUploadCancelCount, 1)
        XCTAssertEqual(E2eeCommands.uploadUpkeepCount, 3)
        XCTAssertEqual(E2eeCommands.outCount, 59)
        // Phase 4 slice 4 added four new names (none moved out of `.out`):
        // 126 before it. Phase 4 renderer R1 added four more: 130 before it.
        // Phase 4 send side added seventeen: 134 before it.
        XCTAssertEqual(E2eeCommands.table.count, 47 + 2 + 22 + 8 + 3 + 1 + 1 + 1 + 11 + 2 + 1 + 3 + 59)
        XCTAssertEqual(E2eeCommands.table.count, 161)
    }

    func testChunkedFetchSetsAreExactlyTheContract() {
        XCTAssertEqual(contractChunkedFetch.count, 3, "the hand-typed contract list itself")
        XCTAssertEqual(contractChunkedFetchCancel.count, 1)
        let both = contractChunkedFetch + contractChunkedFetchCancel
        XCTAssertEqual(duplicates(both), [])
        XCTAssertTrue(Set(both).isDisjoint(with: contractGeneric))
        XCTAssertTrue(Set(both).isDisjoint(with: contractCall))
        XCTAssertTrue(Set(both).isDisjoint(with: contractNative))
        XCTAssertTrue(Set(both).isDisjoint(with: contractDedicated.keys))
        XCTAssertTrue(Set(both).isDisjoint(with: unroutableNames))

        let fetch = tableNames { $0 == .chunkedFetch }
        XCTAssertEqual(fetch.count, E2eeCommands.chunkedFetchCount)
        let expected = Set(pin(contractChunkedFetch, wrong: Array(contractChunkedFetch.dropLast())))
        XCTAssertEqual(Set(fetch), expected, "extra: \(Set(fetch).subtracting(expected).sorted()), missing: \(expected.subtracting(fetch).sorted())")
        XCTAssertEqual(tableNames { $0 == .chunkedFetchCancel }, contractChunkedFetchCancel)
        for name in contractChunkedFetch {
            XCTAssertEqual(E2eeCommands.route(for: name), pin(.chunkedFetch, wrong: .generic), name)
        }
        XCTAssertEqual(E2eeCommands.route(for: "e2ee_attachment_fetch_cancel"), .chunkedFetchCancel)

        // The four engine methods exist with the labels the arms pass.
        let references = chunkedFetchEngineMethods()
        let methods = references.map { $0.method }
        XCTAssertEqual(duplicates(methods), [])
        XCTAssertEqual(
            Set(methods),
            Set(pin(
                ["attachmentFetchChunked", "channelAttachmentFetchChunked", "attachmentAckFlush", "attachmentFetchCancel"],
                wrong: ["attachmentFetchChunked", "attachmentAckFlush", "attachmentFetchCancel"]
            ))
        )
        // The derivation that the `.call` route uses does NOT name the
        // channel fetch's method: the arm names it explicitly.
        XCTAssertNotEqual(engineMethodName("e2ee_text_attachment_fetch_chunked"), "channelAttachmentFetchChunked")
    }

    func testChunkedSaveAndMeteredSetsAreExactlyTheContract() {
        XCTAssertEqual(contractChunkedSave.count, 1, "the hand-typed contract list itself")
        XCTAssertEqual(contractNetworkMetered.count, 1)
        let both = contractChunkedSave + contractNetworkMetered
        XCTAssertEqual(duplicates(both), [])
        for others in [contractGeneric, contractCall, contractNative, contractChunkedFetch, contractChunkedFetchCancel, unroutableNames] {
            XCTAssertTrue(Set(both).isDisjoint(with: others))
        }
        XCTAssertTrue(Set(both).isDisjoint(with: contractDedicated.keys))

        XCTAssertEqual(tableNames { $0 == .chunkedSave }, pin(contractChunkedSave, wrong: []))
        XCTAssertEqual(tableNames { $0 == .networkMetered }, contractNetworkMetered)
        XCTAssertEqual(E2eeCommands.route(for: "e2ee_attachment_save_chunked"), pin(.chunkedSave, wrong: .native))
        XCTAssertEqual(E2eeCommands.route(for: "e2ee_network_metered"), .networkMetered)
        // The one-shot save keeps its own route.
        XCTAssertEqual(E2eeCommands.route(for: "e2ee_attachment_save"), .native)
        // The channel text save and its local id lookup are desktop and
        // Android only.
        XCTAssertEqual(E2eeCommands.route(for: "e2ee_text_attachment_save_chunked"), .out)
        XCTAssertEqual(E2eeCommands.route(for: "e2ee_text_attachment_local_id"), .out)

        // The three save methods exist with the labels the save passes.
        let methods = saveEngineMethods().map { $0.method }
        XCTAssertEqual(methods, pin(
            ["attachmentSaveName", "attachmentSaveLocalId", "attachmentSaveToDir"],
            wrong: ["attachmentSaveName", "attachmentSaveToDir"]
        ))
        for method in methods {
            XCTAssertTrue(unroutableNames.contains(method), method)
        }
    }

    func testLargeSendAndUploadSetsAreExactlyTheContract() {
        XCTAssertEqual(contractLargeSend.count, 11, "the hand-typed contract list itself")
        XCTAssertEqual(contractEngineUpload.count, 2)
        XCTAssertEqual(contractEngineUploadCancel.count, 1)
        XCTAssertEqual(contractUploadUpkeep.count, 3)
        let all = contractLargeSend + contractEngineUpload + contractEngineUploadCancel + contractUploadUpkeep
        XCTAssertEqual(all.count, 17)
        XCTAssertEqual(duplicates(all), [])
        let earlier = contractGeneric + contractCall + contractNative + contractChunkedFetch + contractChunkedFetchCancel
            + contractChunkedSave + contractNetworkMetered + unroutableNames
        XCTAssertTrue(Set(all).isDisjoint(with: earlier))
        XCTAssertTrue(Set(all).isDisjoint(with: contractDedicated.keys))

        let blocks: [(E2eeRoute, [String])] = [
            (.largeSend, contractLargeSend),
            (.engineUpload, contractEngineUpload),
            (.engineUploadCancel, contractEngineUploadCancel),
            (.uploadUpkeep, contractUploadUpkeep),
        ]
        for (route, names) in blocks {
            let actual = Set(tableNames { $0 == route })
            let expected = Set(pin(names, wrong: Array(names.dropLast())))
            XCTAssertEqual(actual, expected, "\(route) extra: \(actual.subtracting(expected).sorted()), missing: \(expected.subtracting(actual).sorted())")
            for name in names {
                XCTAssertEqual(E2eeCommands.route(for: name), route, name)
            }
        }
        // The one-shot upload keeps its dedicated method, outside `call`.
        XCTAssertTrue(E2eeCommands.dedicatedMethods.contains("attachmentUpload"))
        XCTAssertEqual(E2eeCommands.route(for: "attachmentUpload"), .out)

        // The 17 engine methods exist with the labels the arms pass, one per
        // command, and every command has one.
        let references = largeSendEngineMethods()
        XCTAssertEqual(references.count, 17)
        XCTAssertEqual(duplicates(references.map { $0.method }), [])
        XCTAssertEqual(Set(references.map { $0.command }), Set(pin(all, wrong: Array(all.dropFirst()))))
        // Only the channel twins' methods are not the derivation of their
        // command name: their arms name them explicitly.
        for entry in references {
            let derived = engineMethodName(entry.command) == entry.method
            XCTAssertEqual(derived, !entry.command.hasPrefix("e2ee_text_"), entry.command)
        }
    }

    func testEveryNameIsAnE2eeCommandName() {
        // Detector control: each malformed shape is caught, the good one is not.
        XCTAssertEqual(
            malformedNames(["e2ee_ok_1", "E2EE_X", "call_x", "e2ee_", "e2ee_a-b", "e2ee_Status"]),
            pin(["E2EE_X", "call_x", "e2ee_", "e2ee_a-b", "e2ee_Status"], wrong: [])
        )
        XCTAssertEqual(malformedNames(E2eeCommands.table.map { $0.name }), pin([], wrong: ["e2ee_status"]))
    }

    func testGenericSetIsExactlyTheContract47() {
        XCTAssertEqual(contractGeneric.count, 47, "the hand-typed contract list itself")
        XCTAssertEqual(duplicates(contractGeneric), [])

        let generic = Set(tableNames { $0 == .generic })
        let expected = Set(pin(contractGeneric, wrong: Array(contractGeneric.dropLast())))
        XCTAssertEqual(generic, expected, "extra: \(generic.subtracting(expected).sorted()), missing: \(expected.subtracting(generic).sorted())")
    }

    func testNativeSetIsExact() {
        XCTAssertEqual(tableNames { $0 == .native }, pin(contractNative, wrong: [contractNative[0]]))
    }

    func testCallSetIsExactlyTheContract22() {
        XCTAssertEqual(contractCall.count, 22, "the hand-typed contract list itself")
        XCTAssertEqual(duplicates(contractCall), [])
        XCTAssertTrue(Set(contractCall).isDisjoint(with: contractGeneric))
        XCTAssertTrue(Set(contractCall).isDisjoint(with: contractDedicated.keys))

        let call = tableNames { $0 == .call }
        XCTAssertEqual(call.count, E2eeCommands.callCount)
        let actual = Set(call)
        let expected = Set(pin(contractCall, wrong: Array(contractCall.dropLast())))
        XCTAssertEqual(actual, expected, "extra: \(actual.subtracting(expected).sorted()), missing: \(expected.subtracting(actual).sorted())")
        // The one call-plane name that is confirm-gated is not on the mux.
        XCTAssertFalse(call.contains("e2ee_call_confirm_downgrade"))
    }

    func testEveryCallNameNamesARealEngineMethod() {
        // Derivation control: the camelCasing is the uniffi one.
        XCTAssertEqual(engineMethodName("e2ee_call_frame_keys"), "callFrameKeys")
        XCTAssertEqual(engineMethodName("e2ee_mls_publish_key_packages"), pin("mlsPublishKeyPackages", wrong: "mls_publish_key_packages"))
        XCTAssertEqual(engineMethodName("e2ee_pin_call_identities"), "pinCallIdentities")

        let references = callPlaneEngineMethods()
        let methods = references.map { $0.method }
        XCTAssertEqual(references.count, 22)
        XCTAssertEqual(duplicates(methods), [])
        // Each base name on the reference line is the derivation of its own
        // command name: the table's names, the derived method names and the
        // compiled references are one set.
        let derived = Set(tableNames { $0 == .call }.map(engineMethodName))
        let expected = Set(pin(methods, wrong: Array(methods.dropFirst())))
        XCTAssertEqual(derived, expected, "no engine method: \(derived.subtracting(expected).sorted()), unrouted: \(expected.subtracting(derived).sorted())")
        XCTAssertEqual(Set(contractCall.map(engineMethodName)), Set(methods))

        let confirm = callConfirmDowngradeEngineMethod()
        XCTAssertEqual(engineMethodName("e2ee_call_confirm_downgrade"), confirm.method)
        XCTAssertEqual(contractDedicated["e2ee_call_confirm_downgrade"], confirm.method)
        XCTAssertFalse(methods.contains(confirm.method), "the confirm-gated engine method is never on the call mux")
    }

    func testSliceOneNamesAreGenericAndNameRealEngineMethods() {
        XCTAssertEqual(contractSliceOne.count, 6)
        XCTAssertTrue(Set(contractSliceOne).isSubset(of: contractGeneric))
        for name in contractSliceOne {
            XCTAssertEqual(E2eeCommands.route(for: name), pin(.generic, wrong: .out), name)
        }
        let references = sliceOneEngineMethods()
        let methods = references.map { $0.method }
        XCTAssertEqual(duplicates(methods), [])
        // The derived method names and the compiled references are one set.
        XCTAssertEqual(
            Set(contractSliceOne.map(engineMethodName)),
            Set(pin(methods, wrong: Array(methods.dropLast())))
        )
        // Never routed to the plain sends: their names stay their own.
        XCTAssertEqual(E2eeCommands.route(for: "e2ee_encrypt"), .generic)
        XCTAssertEqual(E2eeCommands.route(for: "e2ee_encrypt_group"), .generic)
    }

    func testSliceThreeNamesAreGenericAndNameRealEngineMethods() {
        XCTAssertEqual(contractSliceThree.count, 2)
        XCTAssertEqual(duplicates(contractSliceThree), [])
        XCTAssertTrue(Set(contractSliceThree).isSubset(of: contractGeneric))
        XCTAssertTrue(Set(contractSliceThree).isDisjoint(with: contractCall))
        XCTAssertTrue(Set(contractSliceThree).isDisjoint(with: contractDedicated.keys))
        for name in contractSliceThree {
            XCTAssertEqual(E2eeCommands.route(for: name), pin(.generic, wrong: .out), name)
        }
        let references = sliceThreeEngineMethods()
        let methods = references.map { $0.method }
        XCTAssertEqual(duplicates(methods), [])
        // The derived method names and the compiled references are one set.
        XCTAssertEqual(
            Set(contractSliceThree.map(engineMethodName)),
            Set(pin(methods, wrong: Array(methods.dropLast())))
        )
    }

    func testDedicatedMappingsAreExact() {
        var mapping: [String: String] = [:]
        for entry in E2eeCommands.table {
            if let method = dedicatedTarget(entry.route) {
                mapping[entry.name] = method
            }
        }
        XCTAssertEqual(mapping, pin(contractDedicated, wrong: contractDedicated.merging(["e2ee_wipe": "downgrade"]) { $1 }))
        // Every confirm-gated name points at a method the plugin really has.
        for method in mapping.values {
            XCTAssertTrue(E2eeCommands.dedicatedMethods.contains(method), method)
        }
    }

    func testDedicatedMethodsAreExactInOrder() {
        XCTAssertEqual(E2eeCommands.dedicatedMethods, pin(contractDedicatedMethods, wrong: contractDedicatedMethods.reversed()))
        let accept = E2eeCommands.dedicatedMethods.firstIndex(of: "acceptIdentityChange")
        let confirm = E2eeCommands.dedicatedMethods.firstIndex(of: "callConfirmDowngrade")
        XCTAssertNotNil(accept)
        XCTAssertNotNil(confirm)
        if let accept = accept, let confirm = confirm {
            XCTAssertEqual(confirm, accept + 1, "callConfirmDowngrade immediately after acceptIdentityChange")
        }
        XCTAssertEqual(duplicates(E2eeCommands.dedicatedMethods), [])
        XCTAssertFalse(E2eeCommands.dedicatedMethods.contains("call"))
        XCTAssertFalse(E2eeCommands.dedicatedMethods.contains("mlsCallMarkDowngradeConfirmed"))
        XCTAssertFalse(E2eeCommands.dedicatedMethods.contains("mlsCallClearDowngradeConfirmed"))
        XCTAssertFalse(E2eeCommands.dedicatedMethods.contains("callFrameKeys"))
    }

    func testUnroutableNamesRouteOut() {
        // Discrimination control: route(for:) is not simply "always .out".
        XCTAssertEqual(E2eeCommands.route(for: "e2ee_status"), .generic)
        XCTAssertEqual(E2eeCommands.route(for: "e2ee_attachment_save"), .native)
        XCTAssertEqual(E2eeCommands.route(for: "e2ee_wipe"), .dedicated("wipe"))
        // Routable since W2: the frame-key egress and the confirm-gated downgrade.
        XCTAssertEqual(E2eeCommands.route(for: "e2ee_call_frame_keys"), .call)
        XCTAssertEqual(E2eeCommands.route(for: "e2ee_call_confirm_downgrade"), .dedicated("callConfirmDowngrade"))
        XCTAssertTrue(Set(unroutableNames).isDisjoint(with: contractCall))
        XCTAssertTrue(Set(unroutableNames).isDisjoint(with: contractDedicated.keys))

        for name in unroutableNames {
            XCTAssertEqual(E2eeCommands.route(for: name), pin(.out, wrong: .generic), "route(for: \(name.debugDescription))")
        }
    }

    func testRouteLookupAgreesWithEveryTableEntry() {
        for entry in E2eeCommands.table {
            XCTAssertEqual(E2eeCommands.route(for: entry.name), pin(entry.route, wrong: .out), entry.name)
        }
    }

    // MARK: Plugin surface

    func testPluginIdentity() {
        let plugin = E2eePlugin()
        XCTAssertEqual(plugin.jsName, pin("E2ee", wrong: "E2eePlugin"))
        XCTAssertEqual(plugin.identifier, "E2eePlugin")
        XCTAssertEqual(NSStringFromClass(E2eePlugin.self), "E2eePlugin")
    }

    func testPluginMethodsAreCallThenTheDedicatedMethodsAllPromises() {
        let methods = E2eePlugin().pluginMethods
        let names = methods.map { $0.name ?? "" }
        XCTAssertEqual(names, pin(["call"] + contractDedicatedMethods, wrong: contractDedicatedMethods))
        XCTAssertEqual(names, ["call"] + E2eeCommands.dedicatedMethods)
        XCTAssertTrue(names.contains("callConfirmDowngrade"))
        // Call-plane commands go through `call`, never a method of their own,
        // and the arming primitives are not exposed under any name.
        XCTAssertFalse(names.contains("callFrameKeys"))
        XCTAssertFalse(names.contains("mlsCallMarkDowngradeConfirmed"))
        XCTAssertFalse(names.contains("mlsCallClearDowngradeConfirmed"))
        // Phase 4 slice 4: the fetch commands go through `call`; the autumn
        // base pin is no plugin method under any name.
        XCTAssertEqual(names.contains("pinAutumnBases"), pin(false, wrong: true))
        XCTAssertFalse(names.contains("attachmentFetchChunked"))
        XCTAssertFalse(names.contains("channelAttachmentFetchChunked"))
        XCTAssertFalse(names.contains("attachmentAckFlush"))
        XCTAssertFalse(names.contains("attachmentFetchCancel"))
        // Phase 4 renderer R1: the save and the metered query go through
        // `call`; the save methods are no plugin method under any name.
        XCTAssertEqual(names.contains("attachmentSaveToDir"), pin(false, wrong: true))
        XCTAssertFalse(names.contains("attachmentSaveName"))
        XCTAssertFalse(names.contains("attachmentSaveLocalId"))
        XCTAssertFalse(names.contains("saveChunked"))
        XCTAssertFalse(names.contains("networkMetered"))
        // Phase 4 send side: the 17 commands go through `call`; none is a
        // plugin method under its engine method's name (attachmentUpload is
        // the older one-shot method and keeps its own arguments).
        for entry in largeSendEngineMethods() where entry.method != "attachmentUpload" {
            XCTAssertEqual(names.contains(entry.method), pin(false, wrong: true), entry.method)
        }
        XCTAssertFalse(names.contains("runUpload"))
        XCTAssertFalse(names.contains("runLargeSend"))
        for method in methods {
            XCTAssertEqual(method.returnType ?? "", "promise", method.name ?? "")
            XCTAssertEqual(method.returnType ?? "", CAPPluginReturnPromise, method.name ?? "")
        }
    }

    func testEveryPluginMethodRespondsToItsSelector() {
        let plugin = E2eePlugin()
        for method in plugin.pluginMethods {
            let name = method.name ?? ""
            let selector = NSSelectorFromString(name + ":")
            // Capacitor resolves `name` to `selector`, then checks responds(to:)
            // (CapacitorBridge.swift:488-497): a miss is a silent no-op call.
            XCTAssertEqual(method.selector, selector, name)
            XCTAssertTrue(plugin.responds(to: selector), name)
        }
        // Positive control: the W2 dedicated method resolves.
        XCTAssertEqual(plugin.responds(to: NSSelectorFromString("callConfirmDowngrade:")), pin(true, wrong: false))
        // Discrimination control: absent methods really are absent.
        XCTAssertEqual(plugin.responds(to: NSSelectorFromString("mlsCallMarkDowngradeConfirmed:")), pin(false, wrong: true))
        XCTAssertFalse(plugin.responds(to: NSSelectorFromString("mlsCallClearDowngradeConfirmed:")))
        XCTAssertFalse(plugin.responds(to: NSSelectorFromString("callFrameKeys:")))
        XCTAssertFalse(plugin.responds(to: NSSelectorFromString("call")))
        XCTAssertFalse(plugin.responds(to: NSSelectorFromString("e2eeWipe:")))
        // Phase 4 slice 4: no selector reaches the pin or a fetch directly.
        XCTAssertEqual(plugin.responds(to: NSSelectorFromString("pinAutumnBases:")), pin(false, wrong: true))
        XCTAssertFalse(plugin.responds(to: NSSelectorFromString("pinAutumnBases")))
        XCTAssertFalse(plugin.responds(to: NSSelectorFromString("attachmentFetchChunked:")))
        XCTAssertFalse(plugin.responds(to: NSSelectorFromString("attachmentFetchCancel:")))
        XCTAssertFalse(plugin.responds(to: NSSelectorFromString("load:")))
        // Phase 4 renderer R1: no selector reaches a save method or the save.
        XCTAssertEqual(plugin.responds(to: NSSelectorFromString("attachmentSaveToDir:")), pin(false, wrong: true))
        XCTAssertFalse(plugin.responds(to: NSSelectorFromString("attachmentSaveName:")))
        XCTAssertFalse(plugin.responds(to: NSSelectorFromString("attachmentSaveLocalId:")))
        XCTAssertFalse(plugin.responds(to: NSSelectorFromString("saveChunked:")))
        XCTAssertFalse(plugin.responds(to: NSSelectorFromString("runSave:")))
        // Phase 4 send side: no selector reaches a stream step, an engine
        // upload, its cancel or its upkeep directly.
        for entry in largeSendEngineMethods() where entry.method != "attachmentUpload" {
            XCTAssertEqual(plugin.responds(to: NSSelectorFromString(entry.method + ":")), pin(false, wrong: true), entry.method)
        }
        XCTAssertFalse(plugin.responds(to: NSSelectorFromString("runUpload:")))
        XCTAssertFalse(plugin.responds(to: NSSelectorFromString("runLargeSend:")))
    }

    func testRunningAppRegistersThisPluginUnderItsJsName() {
        let found: (className: String?, guardInstalled: Bool, byIdentifier: Bool)? = MainActor.assumeIsolated {
            let controllers = UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .flatMap { $0.windows }
                .compactMap { $0.rootViewController as? SlogaBridgeViewController }
            guard let controller = controllers.first, let bridge = controller.bridge else {
                return nil
            }
            let plugin = bridge.plugin(withName: "E2ee")
            return (
                plugin.map { NSStringFromClass(type(of: $0)) },
                controller.bridgeGuard != nil,
                bridge.plugin(withName: "E2eePlugin") != nil
            )
        }
        guard let found = found else {
            XCTFail("no SlogaBridgeViewController with a bridge in any window")
            return
        }
        XCTAssertEqual(found.className, pin("E2eePlugin", wrong: nil))
        XCTAssertTrue(found.guardInstalled, "the plugin may only be registered behind the main-frame guard")
        XCTAssertFalse(found.byIdentifier, "registered under its JS name only")
    }

    // MARK: Behaviour through a real CAPPluginCall

    func testCallWithoutCmdRejectsCmd() {
        let cases: [[String: Any]] = [
            [:],
            ["__cmd": NSNull()],
            ["__cmd": 5],
            ["__cmd": true],
            ["__cmd": ["e2ee_status"]],
            // `name` is not the command key (it is an argument of attachment_prepare).
            ["name": "e2ee_status"],
        ]
        for options in cases {
            let result = invoke("call", options)
            assertInvalidArgument(result, field: "__cmd", inline: true, "\(options)")
        }
    }

    func testDedicatedNamesThroughCallRejectNameAndPresentNoDialog() {
        let baseline = topIdentity()
        // Arguments a real dedicated method would accept, so the only thing
        // wrong is the route.
        let cases: [(String, [String: Any])] = [
            ("e2ee_wipe", [:]),
            ("e2ee_downgrade", ["conversationId": peerId, "selfUserId": selfId]),
            ("e2ee_enable_group", ["conversationId": conversationId, "roster": [peerId, selfId], "selfUserId": selfId]),
            ("e2ee_add_group_member", ["conversationId": conversationId, "userId": peerId, "selfUserId": selfId]),
            ("e2ee_mark_verified", ["peerUserId": peerId, "deviceId": deviceId, "selfUserId": selfId]),
            ("e2ee_accept_identity_change", ["peerUserId": peerId, "deviceId": deviceId, "selfUserId": selfId]),
            ("e2ee_call_confirm_downgrade", ["groupId": conversationId, "sfuParticipants": [peerId], "displayNames": [peerId: "Peer"]]),
            ("e2ee_split_begin", ["sessionId": sessionId]),
        ]
        XCTAssertEqual(Set(cases.map { $0.0 }), Set(contractDedicated.keys))
        for (name, arguments) in cases {
            let result = invoke("call", arguments.merging(["__cmd": name]) { $1 })
            assertInvalidArgument(result, field: "name", inline: true, name)
        }
        assertNoDialog(since: baseline, "dedicated names sent through call")
    }

    func testOutAndUnknownNamesThroughCallRejectName() {
        let baseline = topIdentity()
        let outNames = tableNames { $0 == .out }
        XCTAssertEqual(outNames.count, E2eeCommands.outCount)
        for name in outNames + unroutableNames {
            let result = invoke("call", ["__cmd": name, "userId": selfId, "conversationId": conversationId])
            assertInvalidArgument(result, field: "name", inline: true, name.debugDescription)
        }
        assertNoDialog(since: baseline, "OUT and unknown names sent through call")
    }

    /// Slice 3 (plan F8; the Android arms' shapes): each malformed argument
    /// is refused as invalid_argument{<camelCase key>} before the engine
    /// method runs. `conversation` and `selfUserId` are required strings; a
    /// pointer is a string or absent/null, any other type is refused rather
    /// than read as "no pointer"; `resend` is a required JSON boolean, so
    /// absent, null, 1 or "true" is refused, never defaulted.
    func testReceiptCommandsRefuseMalformedArguments() {
        let send: [String: Any] = [
            "__cmd": "e2ee_send_receipts",
            "conversation": peerId,
            "selfUserId": selfId,
            "deliveredTo": NSNull(),
            "openedTo": NSNull(),
            "resend": true,
        ]
        let confirm: [String: Any] = [
            "__cmd": "e2ee_confirm_receipts",
            "conversation": peerId,
            "deliveredTo": NSNull(),
            "openedTo": NSNull(),
        ]
        // One bad key per case, the rest well formed. nil removes the key.
        let cases: [([String: Any], String, Any?)] = [
            (send, "conversation", nil),
            (send, "conversation", 5),
            (send, "selfUserId", nil),
            (send, "selfUserId", [selfId]),
            (send, "deliveredTo", 5),
            (send, "deliveredTo", [peerId]),
            (send, "openedTo", true),
            (send, "openedTo", ["id": peerId]),
            (send, "resend", nil),
            (send, "resend", NSNull()),
            (send, "resend", 1),
            (send, "resend", "true"),
            (confirm, "conversation", nil),
            (confirm, "conversation", NSNull()),
            (confirm, "deliveredTo", 5),
            (confirm, "openedTo", [peerId]),
        ]
        for (base, field, value) in cases {
            var options = base
            options[field] = value
            let result = invoke("call", options)
            assertInvalidArgument(result, field: field, inline: nil, "\(base["__cmd"] ?? "") \(field): \(String(describing: value))")
        }
    }

    /// Slice 3: neither receipt command provisions (the core's
    /// with_engine_if_provisioned). With no store, send rejects exactly
    /// not_enabled and confirm resolves {"moved":false}; either way
    /// is_provisioned is unchanged and no dialog comes up.
    func testReceiptCommandsNeverProvision() {
        let baseline = topIdentity()
        let before = resolvedJSON(invoke("call", ["__cmd": "e2ee_is_provisioned"]), "is_provisioned (before)")
        XCTAssertTrue(before == "true" || before == "false", "is_provisioned resolves a bare JSON bool, got \(String(describing: before))")
        let provisioned = before == "true"

        let send = invoke("call", [
            "__cmd": "e2ee_send_receipts",
            "conversation": peerId,
            "selfUserId": selfId,
            "deliveredTo": NSNull(),
            "openedTo": NSNull(),
            "resend": true,
        ])
        XCTAssertEqual(send.outcome.count, 1, "send_receipts settles exactly once")
        if !provisioned {
            XCTAssertEqual(send.outcome.resolves.count, 0, "send_receipts resolved on an unprovisioned store")
            XCTAssertEqual(
                send.outcome.rejects.map { $0.message },
                [pin("{\"type\":\"not_enabled\"}", wrong: "{\"type\":\"invalid_argument\",\"field\":\"name\"}")]
            )
        }

        let confirm = invoke("call", [
            "__cmd": "e2ee_confirm_receipts",
            "conversation": peerId,
            "deliveredTo": peerId,
            "openedTo": NSNull(),
        ])
        if provisioned {
            XCTAssertEqual(confirm.outcome.count, 1, "confirm_receipts settles exactly once")
        } else {
            let text = resolvedJSON(confirm, "confirm_receipts")
            let object = text.flatMap(jsonValue) as? [String: Any]
            XCTAssertEqual(object?.keys.sorted(), ["moved"], "confirm resolves {moved}, got \(String(describing: text))")
            XCTAssertTrue(isJSONBool(object?["moved"]), "moved is a JSON bool")
            XCTAssertEqual((object?["moved"] as? NSNumber)?.boolValue, pin(false, wrong: true))
        }

        let after = resolvedJSON(invoke("call", ["__cmd": "e2ee_is_provisioned"]), "is_provisioned (after)")
        XCTAssertEqual(after, pin(before, wrong: provisioned ? "false" : "true"))
        assertNoDialog(since: baseline, "receipt commands with well-formed arguments")
    }

    /// Phase 4 slice 4: each malformed argument of the four fetch commands is
    /// refused as invalid_argument{<Tauri argument name>} before the engine
    /// method runs. The base is one the engine refuses anyway, so a missed
    /// refusal still sends nothing.
    func testChunkedFetchCommandsRefuseMalformedArguments() {
        let base = refusedAutumnBases[0]
        let fetch: [String: Any] = [
            "__cmd": "e2ee_attachment_fetch_chunked",
            "localId": "l-1",
            "autumnBase": base,
            "sessionToken": "t",
        ]
        let channel: [String: Any] = [
            "__cmd": "e2ee_text_attachment_fetch_chunked",
            "channelId": conversationId,
            "localId": "l-1",
            "autumnBase": base,
            "sessionToken": "t",
        ]
        let flush: [String: Any] = [
            "__cmd": "e2ee_attachment_ack_flush",
            "autumnBase": base,
            "sessionToken": "t",
        ]
        let cancel: [String: Any] = [
            "__cmd": "e2ee_attachment_fetch_cancel",
            "localId": "l-1",
        ]
        // One bad key per case, the rest well formed. nil removes the key.
        let cases: [([String: Any], String, Any?)] = [
            (fetch, "localId", nil),
            (fetch, "localId", NSNull()),
            (fetch, "localId", 5),
            (fetch, "autumnBase", nil),
            (fetch, "autumnBase", [base]),
            (fetch, "sessionToken", nil),
            (fetch, "sessionToken", true),
            (channel, "channelId", nil),
            (channel, "channelId", 5),
            (channel, "localId", nil),
            (channel, "autumnBase", NSNull()),
            (channel, "sessionToken", ["t"]),
            (flush, "autumnBase", nil),
            (flush, "autumnBase", 1),
            (flush, "sessionToken", nil),
            (flush, "sessionToken", 5),
            (cancel, "localId", nil),
            (cancel, "localId", ["l-1"]),
        ]
        for (options, field, value) in cases {
            var options = options
            options[field] = value
            let result = invoke("call", options)
            assertInvalidArgument(result, field: field, inline: nil, "\(options["__cmd"] ?? "") \(field): \(String(describing: value))")
        }
    }

    /// Phase 4 slice 4 (wave 3 audit M1): every base but the pinned one is
    /// transfer_failed{bad_base} in the engine before any request, for both
    /// fetches and the flush. `allowDirect` of any shape is read, never
    /// refused: true only for a JSON `true`, so none of these is an
    /// invalid_argument.
    func testChunkedFetchRefusesEveryBaseButThePinnedOne() {
        for base in refusedAutumnBases {
            let commands: [[String: Any]] = [
                ["__cmd": "e2ee_attachment_fetch_chunked", "localId": "l-1", "autumnBase": base, "sessionToken": "t", "allowDirect": true],
                ["__cmd": "e2ee_text_attachment_fetch_chunked", "channelId": conversationId, "localId": "l-1", "autumnBase": base, "sessionToken": "t"],
                ["__cmd": "e2ee_attachment_ack_flush", "autumnBase": base, "sessionToken": "t"],
            ]
            for options in commands {
                assertRejected(invoke("call", options), pin(badBaseJSON, wrong: unprovisionedJSON), "\(options["__cmd"] ?? "") base \(base.debugDescription)")
            }
        }
        let allowDirect: [Any?] = [nil, NSNull(), true, false, 1, 0, "true", [true], ["allowDirect": true]]
        for value in allowDirect {
            for name in ["e2ee_attachment_fetch_chunked", "e2ee_text_attachment_fetch_chunked"] {
                var options: [String: Any] = [
                    "__cmd": name,
                    "channelId": conversationId,
                    "localId": "l-1",
                    "autumnBase": refusedAutumnBases[0],
                    "sessionToken": "t",
                ]
                options["allowDirect"] = value
                assertRejected(invoke("call", options), badBaseJSON, "\(name) allowDirect: \(String(describing: value))")
            }
        }
    }

    /// Phase 4 slice 4: the base the host app's Info.plist names is the one
    /// the engine was pinned with when it was built (before any call could
    /// use it, including the is_provisioned below), so the engine accepts
    /// it. With no store the fetches answer
    /// attachment_unavailable{unprovisioned} (past the pin check, which
    /// comes first) and the flush resolves null, and nothing provisions. With a store, a well-formed call could reach the network
    /// with an owed ack, so only the plist value is checked then.
    func testChunkedFetchAcceptsThePinnedBaseAndNeverProvisions() {
        let plist = Bundle.main.object(forInfoDictionaryKey: "SlogaAutumnOrigin") as? String
        XCTAssertEqual(plist, pin(productionAutumnBase, wrong: refusedAutumnBases[0]), "the host app's SlogaAutumnOrigin")

        let before = resolvedJSON(invoke("call", ["__cmd": "e2ee_is_provisioned"]), "is_provisioned (before)")
        XCTAssertTrue(before == "true" || before == "false", "is_provisioned resolves a bare JSON bool, got \(String(describing: before))")
        guard before == "false" else {
            return
        }

        let fetch = invoke("call", [
            "__cmd": "e2ee_attachment_fetch_chunked",
            "localId": "l-1",
            "autumnBase": productionAutumnBase,
            "sessionToken": "t",
            "allowDirect": true,
        ])
        assertRejected(fetch, pin(unprovisionedJSON, wrong: badBaseJSON), "fetch with the pinned base")
        let channel = invoke("call", [
            "__cmd": "e2ee_text_attachment_fetch_chunked",
            "channelId": conversationId,
            "localId": "l-1",
            "autumnBase": productionAutumnBase,
            "sessionToken": "t",
        ])
        assertRejected(channel, unprovisionedJSON, "channel fetch with the pinned base")
        let flush = invoke("call", [
            "__cmd": "e2ee_attachment_ack_flush",
            "autumnBase": productionAutumnBase,
            "sessionToken": "t",
        ])
        XCTAssertEqual(resolvedJSON(flush, "ack flush with the pinned base"), "null")

        let after = resolvedJSON(invoke("call", ["__cmd": "e2ee_is_provisioned"]), "is_provisioned (after)")
        XCTAssertEqual(after, pin("false", wrong: "true"))
    }

    /// Phase 4 slice 4: a cancel while nothing runs is a no-op that resolves
    /// null, in any store state.
    func testChunkedFetchCancelResolvesNullWhenNothingRuns() {
        let result = invoke("call", ["__cmd": "e2ee_attachment_fetch_cancel", "localId": "l-1"])
        XCTAssertEqual(resolvedJSON(result, "fetch cancel"), pin("null", wrong: "\"null\""))
    }

    /// Phase 4 slice 4: the one lenient reader. Only a JSON `true` is true;
    /// the number 1, the string "true", an array or an object holding true,
    /// null and absence are false, and none of them throws.
    func testIsTrueIsTrueOnlyForAJsonTrue() {
        let cases: [(Any?, Bool)] = [
            (true, true),
            (false, false),
            (nil, false),
            (NSNull(), false),
            (1, false),
            (0, false),
            (1.0, false),
            ("true", false),
            ([true], false),
            (["allowDirect": true], false),
        ]
        for (value, expected) in cases {
            var options: [String: Any] = ["__cmd": "e2ee_attachment_fetch_chunked"]
            options["allowDirect"] = value
            guard let call = pluginCall(options) else {
                XCTFail("CAPPluginCall init returned nil")
                return
            }
            XCTAssertEqual(E2eeCallArgs(call).isTrue("allowDirect"), pin(expected, wrong: !expected), "allowDirect: \(String(describing: value))")
        }
    }

    /// Phase 4 renderer R1: `confirmed` (the user's tap on a file above the
    /// confirm size) is read by the same strict reader: only a JSON `true`
    /// is true, so no other shape can stand in for the tap.
    func testConfirmedIsTrueOnlyForAJsonTrue() {
        let cases: [(Any?, Bool)] = [
            (true, true),
            (false, false),
            (nil, false),
            (NSNull(), false),
            (1, false),
            (0, false),
            (1.0, false),
            ("true", false),
            ("yes", false),
            ([true], false),
            (["confirmed": true], false),
        ]
        for (value, expected) in cases {
            var options: [String: Any] = ["__cmd": "e2ee_attachment_fetch_chunked", "allowDirect": true]
            options["confirmed"] = value
            guard let call = pluginCall(options) else {
                XCTFail("CAPPluginCall init returned nil")
                return
            }
            XCTAssertEqual(E2eeCallArgs(call).isTrue("confirmed"), pin(expected, wrong: !expected), "confirmed: \(String(describing: value))")
        }
    }

    /// Phase 4 renderer R1: `confirmed` of any shape is read, never
    /// refused, by both fetches: with a base the engine refuses first, every
    /// one answers bad_base, none an invalid_argument.
    func testChunkedFetchReadsConfirmedOfAnyShape() {
        let values: [Any?] = [nil, NSNull(), true, false, 1, "true", [true], ["confirmed": true]]
        for value in values {
            for name in ["e2ee_attachment_fetch_chunked", "e2ee_text_attachment_fetch_chunked"] {
                var options: [String: Any] = [
                    "__cmd": name,
                    "channelId": conversationId,
                    "localId": "l-1",
                    "autumnBase": refusedAutumnBases[0],
                    "sessionToken": "t",
                ]
                options["confirmed"] = value
                assertRejected(invoke("call", options), pin(badBaseJSON, wrong: unprovisionedJSON), "\(name) confirmed: \(String(describing: value))")
            }
        }
    }

    /// Phase 4 renderer R1: the save's ids are the Tauri names, a string
    /// `messageId` and a u32 `idx`; a malformed one is
    /// invalid_argument{<name>}, with no dialog. A save takes no name, folder
    /// or path: extra keys are ignored, never used.
    func testChunkedSaveRefusesMalformedArguments() {
        let baseline = topIdentity()
        let cases: [([String: Any], String)] = [
            (["__cmd": "e2ee_attachment_save_chunked"], "messageId"),
            (["__cmd": "e2ee_attachment_save_chunked", "messageId": NSNull(), "idx": 0], "messageId"),
            (["__cmd": "e2ee_attachment_save_chunked", "messageId": 5, "idx": 0], "messageId"),
            (["__cmd": "e2ee_attachment_save_chunked", "messageId": [peerId], "idx": 0], "messageId"),
            (["__cmd": "e2ee_attachment_save_chunked", "messageId": peerId], "idx"),
            (["__cmd": "e2ee_attachment_save_chunked", "messageId": peerId, "idx": -1], "idx"),
            (["__cmd": "e2ee_attachment_save_chunked", "messageId": peerId, "idx": 1.5], "idx"),
            (["__cmd": "e2ee_attachment_save_chunked", "messageId": peerId, "idx": true], "idx"),
            (["__cmd": "e2ee_attachment_save_chunked", "messageId": peerId, "idx": 4_294_967_296], "idx"),
            (["__cmd": "e2ee_attachment_save_chunked", "messageId": peerId, "idx": "0", "dir": "/tmp"], "idx"),
        ]
        for (options, field) in cases {
            let result = invoke("call", options)
            assertInvalidArgument(result, field: field, inline: false, "\(options)")
        }
        assertNoDialog(since: baseline, "streamed save with bad arguments")
    }

    /// Phase 4 renderer R1: a well-formed save of a message this device does
    /// not hold is refused by the engine's name lookup, before the consent
    /// or the picker: one reject (the core's JSON), never a resolve (so never
    /// "saved", "dismissed" or a path), no dialog, and nothing provisioned.
    /// Extra keys naming a folder or a file name are ignored.
    func testChunkedSaveOfAnUnknownMessageIsRefusedBeforeAnyDialog() {
        let baseline = topIdentity()
        let before = resolvedJSON(invoke("call", ["__cmd": "e2ee_is_provisioned"]), "is_provisioned (before)")
        let result = invoke("call", [
            "__cmd": "e2ee_attachment_save_chunked",
            "messageId": peerId,
            "idx": 0,
            "dir": "/tmp",
            "name": "x.txt",
        ])
        XCTAssertEqual(result.outcome.resolves.count, pin(0, wrong: 1), "a save of an unknown message resolved")
        XCTAssertEqual(result.outcome.rejects.count, 1, "settles exactly once")
        XCTAssertEqual(result.settledInline, false, "the save runs on the fetch worker")
        if let message = result.outcome.rejects.first?.message {
            let parsed = jsonValue(message) as? [String: Any]
            XCTAssertNotNil(parsed?["type"] as? String, "the core's JSON: \(message)")
            XCTAssertFalse(message.contains("/"), "no path in the reject: \(message)")
        }
        if before == "false" {
            assertRejected(result, unprovisionedJSON, "save with no store")
        }
        let after = resolvedJSON(invoke("call", ["__cmd": "e2ee_is_provisioned"]), "is_provisioned (after)")
        XCTAssertEqual(after, before)
        assertNoDialog(since: baseline, "streamed save of an unknown message")
    }

    /// Phase 4 renderer R1: the metered query resolves a bare JSON bool and
    /// takes no arguments (extra keys are ignored). Unknown is metered, so
    /// either answer is possible on a test device.
    func testNetworkMeteredResolvesABareJsonBool() {
        let cases: [[String: Any]] = [
            ["__cmd": "e2ee_network_metered"],
            ["__cmd": "e2ee_network_metered", "metered": false],
        ]
        for options in cases {
            let json = resolvedJSON(invoke("call", options), "network metered")
            XCTAssertTrue(json == "true" || json == "false", "a bare JSON bool, got \(String(describing: json))")
            XCTAssertEqual(json == "true" || json == "false", pin(true, wrong: false))
        }
    }

    /// Phase 4 send side: each malformed argument of the eleven large-send
    /// commands is refused as invalid_argument{<Tauri argument name>} on
    /// the large-send worker, before the engine method runs. `total`,
    /// `offset` and each `sizes` entry must be an integral JSON number from
    /// 0 to Int64.max; a push's base64 must be strict and at most
    /// 1,398,104 characters (a longer one is refused even when it is valid
    /// base64).
    func testLargeSendCommandsRefuseMalformedArguments() {
        let over = String(repeating: "A", count: maxPushBase64Length + 4)
        let tooBig = UInt64(1) << 63
        let push: [String: Any] = [
            "__cmd": "e2ee_attachment_stream_push",
            "localId": "l-1",
            "offset": 0,
            "plaintextBase64": "AAAA",
        ]
        let channelPush: [String: Any] = [
            "__cmd": "e2ee_text_attachment_stream_push",
            "channelId": conversationId,
            "localId": "l-1",
            "offset": 0,
            "plaintextBase64": "AAAA",
        ]
        let begin: [String: Any] = [
            "__cmd": "e2ee_attachment_stream_begin",
            "peerUserId": peerId,
            "name": "a.bin",
            "mime": "application/octet-stream",
            "total": 30_000_000,
        ]
        let channelBegin: [String: Any] = [
            "__cmd": "e2ee_text_attachment_stream_begin",
            "channelId": conversationId,
            "name": "a.bin",
            "mime": "application/octet-stream",
            "total": 30_000_000,
        ]
        let finish: [String: Any] = ["__cmd": "e2ee_attachment_stream_finish", "localId": "l-1"]
        let abort: [String: Any] = ["__cmd": "e2ee_attachment_stream_abort", "localId": "l-1"]
        let channelFinish: [String: Any] = ["__cmd": "e2ee_text_attachment_stream_finish", "channelId": conversationId, "localId": "l-1"]
        let channelAbort: [String: Any] = ["__cmd": "e2ee_text_attachment_stream_abort", "channelId": conversationId, "localId": "l-1"]
        let check: [String: Any] = [
            "__cmd": "e2ee_attachment_send_check",
            "selfUserId": selfId,
            "localIds": ["l-1"],
            "conversation": peerId,
        ]
        let precheck: [String: Any] = [
            "__cmd": "e2ee_attachment_send_precheck",
            "selfUserId": selfId,
            "conversation": peerId,
            "sizes": [30_000_000],
        ]
        // One bad key per case, the rest well formed. nil removes the key.
        let cases: [([String: Any], String, Any?)] = [
            (push, "localId", nil),
            (push, "localId", 5),
            (push, "offset", nil),
            (push, "offset", NSNull()),
            (push, "offset", -1),
            (push, "offset", 1.5),
            (push, "offset", true),
            (push, "offset", "0"),
            (push, "offset", tooBig),
            (push, "plaintextBase64", nil),
            (push, "plaintextBase64", 5),
            (push, "plaintextBase64", "AA AA"),
            (push, "plaintextBase64", "!!!!"),
            (push, "plaintextBase64", over),
            (channelPush, "channelId", nil),
            (channelPush, "localId", [1]),
            (channelPush, "offset", -1),
            (channelPush, "plaintextBase64", over),
            (begin, "peerUserId", nil),
            (begin, "name", 5),
            (begin, "mime", nil),
            (begin, "total", nil),
            (begin, "total", -1),
            (begin, "total", 2.5),
            (begin, "total", false),
            (begin, "total", "30000000"),
            (begin, "total", tooBig),
            (channelBegin, "channelId", nil),
            (channelBegin, "total", -1),
            (finish, "localId", nil),
            (abort, "localId", ["l-1"]),
            (channelFinish, "channelId", nil),
            (channelAbort, "localId", nil),
            (check, "selfUserId", nil),
            (check, "localIds", nil),
            (check, "localIds", "l-1"),
            (check, "localIds", [5]),
            (check, "conversation", nil),
            (precheck, "selfUserId", 5),
            (precheck, "conversation", nil),
            (precheck, "sizes", nil),
            (precheck, "sizes", 30_000_000),
            (precheck, "sizes", [-1]),
            (precheck, "sizes", [1.5]),
            (precheck, "sizes", ["30000000"]),
            (precheck, "sizes", [true]),
            (precheck, "sizes", [30_000_000, tooBig] as [Any]),
        ]
        for (options, field, value) in cases {
            var options = options
            options[field] = value
            let result = invoke("call", options)
            assertInvalidArgument(result, field: field, inline: false, "\(options["__cmd"] ?? "") \(field): \(String(describing: value))")
        }
    }

    /// Phase 4 send side: total, offset and sizes are 64-bit.
    /// Read as an Int64: 0 up to Int64.max pass unchanged (above 4 GiB
    /// too), a negative, a fraction, a boolean, a string or a value above
    /// Int64.max is invalid_argument, never wrapped or truncated.
    func testByteCountsAreReadAsInt64AndRefuseNegatives() {
        let cases: [(Any?, UInt64?)] = [
            (0, 0),
            (1, 1),
            (4_294_967_296, 4_294_967_296),
            (5_000_000_000, 5_000_000_000),
            (4_294_967_297.0, 4_294_967_297),
            (Int64.max, UInt64(Int64.max)),
            (-1, nil),
            (Int64.min, nil),
            (1.5, nil),
            (true, nil),
            (false, nil),
            ("5", nil),
            (nil, nil),
            (NSNull(), nil),
            (UInt64(1) << 63, nil),
            ([5], nil),
        ]
        for (value, expected) in cases {
            var options: [String: Any] = ["__cmd": "e2ee_attachment_stream_push"]
            options["offset"] = value
            guard let call = pluginCall(options) else {
                XCTFail("CAPPluginCall init returned nil")
                return
            }
            let read = try? E2eeCallArgs(call).byteCount("offset")
            XCTAssertEqual(read, pin(expected, wrong: expected.map { $0 &+ 1 } ?? 0), "offset: \(String(describing: value))")
        }

        let lists: [(Any?, [UInt64]?)] = [
            ([], []),
            ([0, 20_971_521, 5_000_000_000], [0, 20_971_521, 5_000_000_000]),
            ([-1], nil),
            ([1, "2"] as [Any], nil),
            ([true], nil),
            ([1.5], nil),
            ([UInt64(1) << 63], nil),
            (5, nil),
            (nil, nil),
        ]
        for (value, expected) in lists {
            var options: [String: Any] = ["__cmd": "e2ee_attachment_send_precheck"]
            options["sizes"] = value
            guard let call = pluginCall(options) else {
                XCTFail("CAPPluginCall init returned nil")
                return
            }
            let read = try? E2eeCallArgs(call).byteCounts("sizes")
            XCTAssertEqual(read, pin(expected, wrong: expected.map { $0 + [1] } ?? []), "sizes: \(String(describing: value))")
        }
    }

    /// Phase 4 send side: a push's base64 is refused above
    /// 1,398,104 characters BEFORE it is decoded. The control string just
    /// over the cap is valid base64 (it would decode), so its refusal is
    /// the length check's; the string at the cap decodes to 1 MiB + 2.
    func testPushBodyChecksTheLengthBeforeDecoding() {
        XCTAssertEqual(maxPushBase64Length % 4, 0)
        XCTAssertEqual(E2eeCallArgs.maxPushBase64, pin(maxPushBase64Length, wrong: maxPushBase64Length + 4))
        let atCap = String(repeating: "A", count: maxPushBase64Length)
        let over = String(repeating: "A", count: maxPushBase64Length + 4)
        XCTAssertNotNil(Data(base64Encoded: over), "the over-cap control is valid base64")

        let read: (Any?) -> Result<Data, Error>? = { value in
            var options: [String: Any] = ["__cmd": "e2ee_attachment_stream_push"]
            options["plaintextBase64"] = value
            guard let call = self.pluginCall(options) else {
                return nil
            }
            return Result { try E2eeCallArgs(call).pushBody("plaintextBase64") }
        }
        let refused = E2eeReject.invalidArgument("plaintextBase64")
        XCTAssertEqual(try read(atCap)?.get().count, 1_048_578)
        XCTAssertEqual(try read("AAAA")?.get(), Data([0, 0, 0]))
        XCTAssertEqual(try read("")?.get(), Data())
        for bad in [over, "AAA", "AA AA", "AAAA\n", "!!!!", nil] as [Any?] {
            guard let outcome = read(bad) else {
                XCTFail("CAPPluginCall init returned nil")
                return
            }
            switch outcome {
            case .success(let data):
                XCTFail("accepted \(String(describing: bad).prefix(40)): \(data.count) bytes")
            case .failure(let error):
                XCTAssertEqual(error as? E2eeReject, pin(refused, wrong: E2eeReject.cryptoFailure))
            }
        }
    }

    /// Phase 4 send side: the large-send worker takes at most a few waiting
    /// calls; the next is refused at once (the plugin answers
    /// transfer_busy), and a call is taken again once one drains.
    func testBoundedSubmitRefusesWhenTheQueueIsFull() {
        XCTAssertEqual(E2eeReject.transferBusy.json, transferBusyJSON)
        let pool = WorkerPool(name: "t6.bounded", threads: 1)
        let gate = DispatchSemaphore(value: 0)
        let running = DispatchSemaphore(value: 0)
        let drained = DispatchSemaphore(value: 0)
        XCTAssertTrue(pool.submit(waitingAtMost: 2) {
            running.signal()
            gate.wait()
        })
        // The first job runs (it no longer waits), so two more may wait.
        XCTAssertEqual(running.wait(timeout: .now() + 5), .success)
        XCTAssertTrue(pool.submit(waitingAtMost: 2) {})
        XCTAssertTrue(pool.submit(waitingAtMost: 2) { drained.signal() })
        XCTAssertEqual(pool.submit(waitingAtMost: 2) {}, pin(false, wrong: true), "a third waiting job was queued")
        gate.signal()
        XCTAssertEqual(drained.wait(timeout: .now() + 5), .success)
        XCTAssertTrue(pool.submit(waitingAtMost: 2) {})
    }

    /// Phase 4 send side: each malformed argument of the two uploads, the
    /// cancel, the discard, the limits read and the owed flush is refused
    /// as invalid_argument{<Tauri argument name>} before the engine method
    /// runs. The base is one the engine refuses anyway, so a missed refusal
    /// still sends nothing.
    func testUploadCommandsRefuseMalformedArguments() {
        let base = refusedAutumnBases[0]
        let upload: [String: Any] = [
            "__cmd": "e2ee_attachment_upload",
            "selfUserId": selfId,
            "localId": "l-1",
            "autumnBase": base,
            "sessionToken": "t",
        ]
        let channel: [String: Any] = [
            "__cmd": "e2ee_text_attachment_upload",
            "selfUserId": selfId,
            "channelId": conversationId,
            "localId": "l-1",
            "autumnBase": base,
            "sessionToken": "t",
        ]
        let cancel: [String: Any] = ["__cmd": "e2ee_attachment_upload_cancel", "localId": "l-1"]
        let discard: [String: Any] = [
            "__cmd": "e2ee_attachment_upload_discard",
            "localId": "l-1",
            "autumnBase": base,
            "sessionToken": "t",
        ]
        let limits: [String: Any] = ["__cmd": "e2ee_attachment_upload_limits", "autumnBase": base, "sessionToken": "t"]
        let flush: [String: Any] = ["__cmd": "e2ee_attachment_owed_flush", "autumnBase": base, "sessionToken": "t"]
        let cases: [([String: Any], String, Any?)] = [
            (upload, "selfUserId", nil),
            (upload, "selfUserId", 5),
            (upload, "localId", nil),
            (upload, "localId", NSNull()),
            (upload, "autumnBase", nil),
            (upload, "autumnBase", [base]),
            (upload, "sessionToken", nil),
            (upload, "sessionToken", true),
            (channel, "selfUserId", nil),
            (channel, "channelId", nil),
            (channel, "channelId", 5),
            (channel, "localId", nil),
            (channel, "autumnBase", NSNull()),
            (channel, "sessionToken", ["t"]),
            (cancel, "localId", nil),
            (cancel, "localId", ["l-1"]),
            (discard, "channelId", 5),
            (discard, "channelId", [conversationId]),
            (discard, "localId", nil),
            (discard, "autumnBase", nil),
            (discard, "sessionToken", 5),
            (limits, "autumnBase", nil),
            (limits, "autumnBase", 1),
            (limits, "sessionToken", nil),
            (flush, "autumnBase", nil),
            (flush, "sessionToken", 5),
        ]
        for (options, field, value) in cases {
            var options = options
            options[field] = value
            let result = invoke("call", options)
            assertInvalidArgument(result, field: field, inline: false, "\(options["__cmd"] ?? "") \(field): \(String(describing: value))")
        }
    }

    /// Phase 4 send side (slice 4 I-HOST carried to uploads): every base but
    /// the pinned one is transfer_failed{bad_base} in the engine before any
    /// request, for both uploads, the limits read and the owed flush.
    /// `allowDirect` of any shape is read, never refused: true only for a
    /// JSON `true`, so none of these is an invalid_argument.
    func testUploadsRefuseEveryBaseButThePinnedOne() {
        for base in refusedAutumnBases {
            let commands: [[String: Any]] = [
                ["__cmd": "e2ee_attachment_upload", "selfUserId": selfId, "localId": "l-1", "autumnBase": base, "sessionToken": "t", "allowDirect": true],
                ["__cmd": "e2ee_text_attachment_upload", "selfUserId": selfId, "channelId": conversationId, "localId": "l-1", "autumnBase": base, "sessionToken": "t"],
                ["__cmd": "e2ee_attachment_upload_limits", "autumnBase": base, "sessionToken": "t"],
                ["__cmd": "e2ee_attachment_owed_flush", "autumnBase": base, "sessionToken": "t"],
            ]
            for options in commands {
                assertRejected(invoke("call", options), pin(badBaseJSON, wrong: unprovisionedJSON), "\(options["__cmd"] ?? "") base \(base.debugDescription)")
            }
        }
        let allowDirect: [Any?] = [nil, NSNull(), true, false, 1, "true", [true], ["allowDirect": true]]
        for value in allowDirect {
            for name in ["e2ee_attachment_upload", "e2ee_text_attachment_upload"] {
                var options: [String: Any] = [
                    "__cmd": name,
                    "selfUserId": selfId,
                    "channelId": conversationId,
                    "localId": "l-1",
                    "autumnBase": refusedAutumnBases[0],
                    "sessionToken": "t",
                ]
                options["allowDirect"] = value
                assertRejected(invoke("call", options), badBaseJSON, "\(name) allowDirect: \(String(describing: value))")
            }
        }
    }

    /// Large sends: each upload passes the page's `allowDirect` on
    /// through isTrue, never a literal. An upload refused for its base looks
    /// the same whichever value the engine got, so this reads the plugin's
    /// source.
    func testUploadsPassAllowDirectThroughIsTrue() throws {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // AppTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // SlogaE2ee
            .appendingPathComponent("Sources/SlogaE2ee/E2eePlugin.swift")
        let lines = try String(contentsOf: url, encoding: .utf8)
            .components(separatedBy: "\n")
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.hasPrefix("//") }
        let start = try XCTUnwrap(lines.firstIndex(where: { $0.hasPrefix("static func runUpload(") }), "no runUpload")
        let end = try XCTUnwrap(lines[start...].firstIndex(of: "default:"), "no default arm in runUpload")
        let uploads = [
            (name: "e2ee_attachment_upload", method: "attachmentUpload"),
            (name: "e2ee_text_attachment_upload", method: "channelAttachmentUpload"),
        ]
        for upload in uploads {
            let open = try XCTUnwrap(lines[start..<end].firstIndex(of: "case \"\(upload.name)\":"), "no \(upload.name) arm")
            let close = lines[(open + 1)..<end].firstIndex(where: { $0.hasPrefix("case ") }) ?? end
            let arm = lines[open..<close]
            XCTAssertEqual(arm.filter { $0.contains("engine.\(upload.method)(") }.count, 1, "\(upload.name) must call \(upload.method) once")
            XCTAssertEqual(
                arm.filter { $0.contains("allowDirect") },
                [pin("allowDirect: args.isTrue(\"allowDirect\"),", wrong: "allowDirect: false,")],
                "\(upload.name) must pass allowDirect through isTrue"
            )
        }
    }

    /// Phase 4 send side: a cancel while nothing uploads is a no-op that
    /// resolves null, in any store state.
    func testUploadCancelResolvesNullWhenNothingRuns() {
        let result = invoke("call", ["__cmd": "e2ee_attachment_upload_cancel", "localId": "l-1"])
        XCTAssertEqual(resolvedJSON(result, "upload cancel"), pin("null", wrong: "\"null\""))
    }

    /// Phase 4 send side: with no store, the pending list is empty, the owed
    /// flush with the pinned base settles nothing (nothing is owed, so no
    /// request), a stream begin is not_enabled (as a store with no account
    /// answers), a push, finish or abort of an unknown stream is the core's
    /// invalid_argument{local_id} (the push gets past the Swift reader: an
    /// offset above 4 GiB and a push at the length cap are well formed, so
    /// the field is the core's, not `offset` or `plaintextBase64`), and
    /// nothing provisions. With a store only the reads that change nothing
    /// are made.
    func testLargeSendReadsNeverProvision() {
        let before = resolvedJSON(invoke("call", ["__cmd": "e2ee_is_provisioned"]), "is_provisioned (before)")
        XCTAssertTrue(before == "true" || before == "false", "is_provisioned resolves a bare JSON bool, got \(String(describing: before))")

        let pendingText = resolvedJSON(invoke("call", ["__cmd": "e2ee_attachment_uploads_pending"]), "uploads pending")
        XCTAssertTrue(pendingText.flatMap(jsonValue) is [Any], "a JSON array, got \(String(describing: pendingText))")
        guard before == "false" else {
            return
        }
        XCTAssertEqual(pendingText, "[]")
        let flush = invoke("call", [
            "__cmd": "e2ee_attachment_owed_flush",
            "autumnBase": productionAutumnBase,
            "sessionToken": "t",
        ])
        XCTAssertEqual(resolvedJSON(flush, "owed flush with the pinned base"), pin("0", wrong: "null"))

        let begin = invoke("call", [
            "__cmd": "e2ee_attachment_stream_begin",
            "peerUserId": peerId,
            "name": "a.bin",
            "mime": "application/octet-stream",
            "total": 5_000_000_000,
        ])
        XCTAssertEqual(begin.outcome.resolves.count, 0, "a stream begin with no store resolved")
        XCTAssertEqual(begin.outcome.rejects.count, 1)
        XCTAssertEqual(
            begin.outcome.rejects.first?.message,
            pin("{\"type\":\"not_enabled\"}", wrong: "{\"type\":\"invalid_argument\",\"field\":\"total\"}"),
            "begin with no store"
        )
        let push = invoke("call", [
            "__cmd": "e2ee_attachment_stream_push",
            "localId": "l-1",
            "offset": 5_000_000_000,
            "plaintextBase64": String(repeating: "A", count: maxPushBase64Length),
        ])
        let finish = invoke("call", ["__cmd": "e2ee_attachment_stream_finish", "localId": "l-1"])
        let abort = invoke("call", ["__cmd": "e2ee_attachment_stream_abort", "localId": "l-1"])
        let unknownStream = "{\"type\":\"invalid_argument\",\"field\":\"local_id\"}"
        for (result, what, readerRefusal) in [
            (push, "push", "{\"type\":\"invalid_argument\",\"field\":\"plaintextBase64\"}"),
            (finish, "finish", "{\"type\":\"invalid_argument\",\"field\":\"localId\"}"),
            (abort, "abort", "{\"type\":\"invalid_argument\",\"field\":\"localId\"}"),
        ] {
            XCTAssertEqual(result.outcome.resolves.count, 0, "\(what) of an unknown stream resolved")
            XCTAssertEqual(result.outcome.rejects.count, 1, what)
            XCTAssertEqual(
                result.outcome.rejects.first?.message,
                pin(unknownStream, wrong: readerRefusal),
                "\(what) of an unknown stream: the core's answer"
            )
        }

        let after = resolvedJSON(invoke("call", ["__cmd": "e2ee_is_provisioned"]), "is_provisioned (after)")
        XCTAssertEqual(after, pin("false", wrong: "true"))
    }

    /// Phase 4 slice 4: the progress relay. Called on main (the strictest
    /// caller), onProgress returns before its emit: the emit is one later
    /// main-queue job, so a relay that emitted inline or waited on main shows
    /// here (a main.sync would hang this test). The event and its four
    /// fields are exact.
    func testProgressRelayEmitsLaterOnMainWithTheFourFields() throws {
        let recorder = ProgressRecorder()
        let relay = AttachmentProgressRelay(recorder)
        let big = UInt64(1) << 40
        try relay.onProgress(localId: "l-1", done: big - 1, total: big, phase: "download")
        XCTAssertEqual(recorder.emitted.count, pin(0, wrong: 1), "emitted before onProgress returned")
        XCTAssertTrue(poll(timeout: 5) { recorder.emitted.count == 1 }, "the emit never came")
        idle(0.1)
        let emits = recorder.emitted
        XCTAssertEqual(emits.count, 1)
        guard let emit = emits.first else {
            return
        }
        XCTAssertEqual(emit.event, pin("e2ee-attachment-progress", wrong: "e2ee-progress"))
        XCTAssertEqual(emit.event, E2eePlugin.attachmentProgressEvent)
        XCTAssertTrue(emit.onMain, "emitted off main")
        XCTAssertEqual(emit.data.keys.sorted(), pin(["done", "local_id", "phase", "total"], wrong: ["done", "local_id", "total"]))
        XCTAssertEqual(emit.data["local_id"] as? String, "l-1")
        XCTAssertEqual((emit.data["done"] as? NSNumber)?.uint64Value, big - 1)
        XCTAssertEqual((emit.data["total"] as? NSNumber)?.uint64Value, big)
        XCTAssertEqual(emit.data["phase"] as? String, "download")
        XCTAssertFalse(isJSONBool(emit.data["done"]), "done is a number")
    }

    /// Phase 4 slice 4: from the fetch's own thread (as core calls it), the
    /// relay returns while main is still busy, and the emit lands on main
    /// after. It holds the plugin weakly: a released plugin gets nothing and
    /// the relay neither throws nor keeps it alive.
    func testProgressRelayNeverWaitsForMainAndHoldsThePluginWeakly() {
        let recorder = ProgressRecorder()
        let relay = AttachmentProgressRelay(recorder)
        let returned = Locked(false)
        let threw = Locked(false)
        let thread = Thread {
            do {
                try relay.onProgress(localId: "l-2", done: 1, total: 2, phase: "download")
            } catch {
                threw.set(true)
            }
            returned.set(true)
        }
        thread.stackSize = 8 << 20
        thread.start()
        // Main is busy (not turning its run loop) until the call returns.
        let deadline = Date(timeIntervalSinceNow: 10)
        while !returned.value && Date() < deadline {
            usleep(1_000)
        }
        XCTAssertEqual(returned.value, pin(true, wrong: false), "onProgress waited for main")
        XCTAssertFalse(threw.value)
        XCTAssertEqual(recorder.emitted.count, 0, "emitted before main ran")
        XCTAssertTrue(poll(timeout: 5) { recorder.emitted.count == 1 })
        XCTAssertEqual(recorder.emitted.first?.onMain, true)

        // As RelayTests: build inside a pool, so only the relay could keep
        // the plugin.
        weak var released: ProgressRecorder?
        let orphan: AttachmentProgressRelay = autoreleasepool {
            let held = ProgressRecorder()
            released = held
            return AttachmentProgressRelay(held)
        }
        XCTAssertEqual(released == nil, pin(true, wrong: false), "the relay kept the plugin alive")
        XCTAssertNoThrow(try orphan.onProgress(localId: "l-3", done: 0, total: 1, phase: "download"))
        idle(0.2)
    }

    func testPeerDowngradeAcceptThroughCallIsRefused() {
        let baseline = topIdentity()
        // Accepting moves a conversation to plaintext: only the dedicated
        // method, behind the native dialog, may do it. A mistyped `accept`
        // must not be read as a decline either; it is refused outright.
        let accepts: [Any] = [true, 1, "true", [true]]
        for accept in accepts {
            let result = invoke("call", ["__cmd": "e2ee_confirm_peer_downgrade", "conversationId": peerId, "accept": accept])
            assertInvalidArgument(result, field: "accept", inline: nil, "accept: \(accept)")
        }
        assertNoDialog(since: baseline, "confirm_peer_downgrade accept through call")
    }

    func testReplenishRefusesAMistypedServerRemaining() {
        // Each of these would otherwise be coerced to a count; none may reach
        // replenish (which opens, and so provisions, the store).
        let values: [Any?] = [
            nil,
            NSNull(),
            true,
            false,
            1.5,
            -1,
            "5",
            NSNumber(value: -1.0), // a WebKit-shaped double
            NSNumber(value: 1e20), // beyond u64
            NSNumber(value: Double.nan),
        ]
        for value in values {
            var options: [String: Any] = ["__cmd": "e2ee_replenish"]
            options["serverRemaining"] = value
            let result = invoke("call", options)
            assertInvalidArgument(result, field: "serverRemaining", inline: nil, "serverRemaining: \(String(describing: value))")
        }
    }

    func testBackupMarkUploadedRefusesAMissingOrMistypedGeneration() {
        let values: [Any?] = [
            nil,
            NSNull(),
            "1",
            true,
            1.5,
            NSNumber(value: UInt64.max), // beyond i64
            NSNumber(value: 1e19), // beyond i64, as a double
        ]
        for value in values {
            var options: [String: Any] = ["__cmd": "e2ee_backup_mark_uploaded"]
            options["generation"] = value
            let result = invoke("call", options)
            assertInvalidArgument(result, field: "generation", inline: nil, "generation: \(String(describing: value))")
        }
    }

    /// The timed sends' `options` is required and only an object: absent,
    /// null or any other JSON type is invalid_argument{options}, read before
    /// the engine method runs (so nothing is sent, as plain or otherwise).
    func testTimedSendsRefuseOptionsThatAreNotAnObject() {
        let sends: [(String, [String: Any])] = [
            ("e2ee_encrypt_with", ["peerUserId": peerId, "selfUserId": selfId, "content": "x"]),
            ("e2ee_encrypt_group_with", ["conversationId": conversationId, "selfUserId": selfId, "content": "x"]),
        ]
        let values: [Any?] = [nil, NSNull(), "{}", "{\"eph\":null}", ["eph"], 5, true]
        for (name, base) in sends {
            for value in values {
                var options = base.merging(["__cmd": name]) { $1 }
                options["options"] = value
                let result = invoke("call", options)
                assertInvalidArgument(result, field: "options", inline: nil, "\(name) options: \(String(describing: value))")
            }
            // A present `attachments` that is not a list of strings is refused
            // too, never read as "no attachments".
            let badAttachments: [Any] = ["a", ["a", 5] as [Any]]
            for attachments in badAttachments {
                let options = base.merging(["__cmd": name, "attachments": attachments, "options": ["eph": NSNull()]]) { $1 }
                let result = invoke("call", options)
                assertInvalidArgument(result, field: "attachments", inline: nil, "\(name) attachments: \(attachments)")
            }
        }
    }

    func testDeleteCommandsRefuseMissingLists() {
        let cases: [([String: Any], String)] = [
            (["__cmd": "e2ee_delete_messages", "conversation": conversationId], "ids"),
            (["__cmd": "e2ee_delete_messages", "conversation": conversationId, "ids": [5]], "ids"),
            (["__cmd": "e2ee_delete_messages", "ids": [peerId]], "conversation"),
            (["__cmd": "e2ee_delete_for_everyone", "conversation": conversationId, "selfUserId": selfId, "mids": [String]()], "ids"),
            (["__cmd": "e2ee_delete_for_everyone", "conversation": conversationId, "selfUserId": selfId, "ids": [String]()], "mids"),
            (["__cmd": "e2ee_newest_message"], "conversation"),
        ]
        for (options, field) in cases {
            let result = invoke("call", options)
            assertInvalidArgument(result, field: field, inline: nil, "\(options)")
        }
    }

    func testNativeExportsRefuseBadArgumentsBeforeAnyHandOff() {
        let baseline = topIdentity()
        let cases: [([String: Any], String)] = [
            (["__cmd": "e2ee_attachment_save"], "messageId"),
            (["__cmd": "e2ee_attachment_save", "messageId": 5, "idx": 0], "messageId"),
            (["__cmd": "e2ee_attachment_save", "messageId": peerId], "idx"),
            (["__cmd": "e2ee_attachment_save", "messageId": peerId, "idx": -1], "idx"),
            (["__cmd": "e2ee_attachment_save", "messageId": peerId, "idx": 1.5], "idx"),
            (["__cmd": "e2ee_attachment_save", "messageId": peerId, "idx": true], "idx"),
            (["__cmd": "e2ee_attachment_save", "messageId": peerId, "idx": 4_294_967_296], "idx"),
            (["__cmd": "e2ee_attachment_save", "messageId": peerId, "idx": "0"], "idx"),
            (["__cmd": "e2ee_attachment_copy_image"], "messageId"),
            (["__cmd": "e2ee_attachment_copy_image", "messageId": peerId], "idx"),
        ]
        for (options, field) in cases {
            let result = invoke("call", options)
            assertInvalidArgument(result, field: field, inline: true, "\(options)")
        }
        // A folder picker or share sheet would show up as a new presented controller.
        assertNoDialog(since: baseline, "native exports with bad arguments")
    }

    func testDedicatedMethodsRefuseBadArgumentsBeforeAnyHandOff() {
        let baseline = topIdentity()
        let cases: [(String, [String: Any], String)] = [
            ("downgrade", [:], "conversationId"),
            ("downgrade", ["conversationId": peerId, "selfUserId": 5], "selfUserId"),
            ("downgrade", ["conversationId": peerId, "selfUserId": selfId, "bundles": ["a": 1]], "bundles"),
            ("confirmPeerDowngradeAccept", [:], "conversationId"),
            ("confirmPeerDowngradeAccept", ["conversationId": true], "conversationId"),
            ("enableGroup", ["conversationId": conversationId, "roster": peerId], "roster"),
            ("enableGroup", ["conversationId": conversationId, "roster": [peerId, 5]], "roster"),
            ("addGroupMember", ["conversationId": conversationId, "userId": peerId, "selfUserId": selfId, "displayNames": [peerId: 1]], "displayNames"),
            ("markVerified", ["peerUserId": peerId, "selfUserId": selfId], "deviceId"),
            ("acceptIdentityChange", ["peerUserId": 5, "deviceId": deviceId, "selfUserId": selfId], "peerUserId"),
            // No sessionId (or a mistyped one) is refused before the split
            // dialog could come up.
            ("splitBegin", [:], "sessionId"),
            ("splitBegin", ["sessionId": 5], "sessionId"),
            ("backupCreate", [:], "userId"),
            ("backupRotate", ["userId": true], "userId"),
            // Android parity: a missing blobsJson reports field "blobs".
            ("backupRestore", ["userId": selfId], "blobs"),
            ("attachmentUpload", ["localId": "l", "url": "https://x.invalid/", "authHeader": "h", "authValue": "v"], "recipientsJson"),
            ("attachmentFetch", ["localId": "l", "url": 1], "url"),
        ]
        for (method, options, field) in cases {
            let result = invoke(method, options)
            assertInvalidArgument(result, field: field, inline: true, "\(method) \(options)")
        }
        assertNoDialog(since: baseline, "dedicated methods with bad arguments")
    }

    func testNeverProvisioningReadsResolveJson() {
        let before = resolvedJSON(invoke("call", ["__cmd": "e2ee_is_provisioned"]), "is_provisioned (before)")
        XCTAssertTrue(before == "true" || before == "false", "is_provisioned resolves a bare JSON bool, got \(String(describing: before))")
        let provisioned = before == "true"

        let statusText = resolvedJSON(invoke("call", ["__cmd": "e2ee_status"]), "status")
        let status = statusText.flatMap(jsonValue) as? [String: Any]
        XCTAssertNotNil(status, "status resolves a JSON object, got \(String(describing: statusText))")
        if let status = status {
            XCTAssertTrue(isJSONBool(status["enabled"]), "status.enabled")
            XCTAssertTrue(isJSONBool(status["published"]), "status.published")
            XCTAssertTrue(status["protocol_version"] is NSNumber, "status.protocol_version")
            XCTAssertTrue(status["device_id"] is NSNull || status["device_id"] is String, "status.device_id")
            if !provisioned {
                XCTAssertEqual((status["enabled"] as? NSNumber)?.boolValue, false)
                XCTAssertTrue(status["device_id"] is NSNull)
            }
        }

        let modeText = resolvedJSON(invoke("call", ["__cmd": "e2ee_send_mode", "peerUserId": peerId]), "send_mode")
        let mode = (modeText.flatMap(jsonValue) as? [String: Any])?["mode"] as? String
        XCTAssertTrue(
            ["encrypt", "blocked", "plaintext", "peer_downgraded"].contains(mode ?? ""),
            "send_mode resolves {mode}, got \(String(describing: modeText))"
        )
        if !provisioned {
            XCTAssertEqual(mode, "plaintext")
        }

        // Slice 1: the sweep and the newest-row read never provision either.
        let sweepText = resolvedJSON(invoke("call", ["__cmd": "e2ee_sweep"]), "sweep")
        let sweep = sweepText.flatMap(jsonValue) as? [String: Any]
        XCTAssertTrue(sweep?["removed"] is [Any], "sweep resolves {removed, next_deadline_ms}, got \(String(describing: sweepText))")
        let newestText = resolvedJSON(invoke("call", ["__cmd": "e2ee_newest_message", "conversation": conversationId]), "newest_message")
        if !provisioned {
            XCTAssertEqual(newestText, "null")
        }

        // None of the five may have provisioned the store.
        let after = resolvedJSON(invoke("call", ["__cmd": "e2ee_is_provisioned"]), "is_provisioned (after)")
        XCTAssertEqual(after, pin(before, wrong: provisioned ? "false" : "true"))
    }

    /// Positive control for `assertNoDialog`: a real consent alert, put up
    /// through the same shared presenter the engine uses, IS detected (and is
    /// then cancelled, which answers false and commits nothing).
    func testDialogDetectorSeesARealConsentAlert() {
        let baseline = topIdentity()
        let payload = ConfirmPayload(
            title: "T6 control",
            message: "Lane T6 detector control. Nothing is committed.",
            confirmLabel: "Confirm",
            cancelLabel: "Cancel",
            kind: "info",
            defaultButton: "cancel"
        )
        let answer = Locked<Bool?>(nil)
        let answered = expectation(description: "confirm returned")
        let thread = Thread {
            answer.set(try? NativeConfirmPresenter.shared.confirm(req: payload))
            answered.fulfill()
        }
        thread.stackSize = 8 << 20
        thread.start()

        let appeared = poll(timeout: 15) { NativeConfirmPresenter.shared.presentedAlertForTesting != nil }
        XCTAssertTrue(appeared, "the control alert never came up; the detector cannot be trusted")
        XCTAssertEqual(dialogVisible(since: baseline), pin(true, wrong: false))

        NativeConfirmPresenter.shared.completeForTesting(confirmed: false)
        wait(for: [answered], timeout: 30)
        XCTAssertEqual(answer.value, false)
        XCTAssertTrue(poll(timeout: 10) { !dialogVisible(since: baseline) }, "the control alert did not go away")
    }

    // MARK: - Helpers

    /// Builds the call exactly as handleJSCall does (CapacitorBridge.swift:507-533) and
    /// performs the selector on a serial queue standing in for Capacitor's.
    private func invoke(_ method: String, _ options: [String: Any], file: StaticString = #filePath, line: UInt = #line) -> Invocation {
        let plugin = E2eePlugin()
        let selector = NSSelectorFromString(method + ":")
        guard plugin.responds(to: selector) else {
            // perform() on a missing selector would crash the host, not fail the test.
            XCTFail("plugin has no \(method):", file: file, line: line)
            return Invocation(outcome: Outcome(), settledInline: false)
        }

        let probe = Probe(expectation(description: "\(method) settles"))
        let jsOptions = JSTypes.coerceDictionaryToJSObject(options as NSDictionary, formattingDatesAsStrings: true) ?? [:]
        let made: CAPPluginCall? = CAPPluginCall(
            callbackId: "t6-\(UUID().uuidString)",
            methodName: method,
            options: jsOptions,
            success: { result, _ in probe.resolved(result?.data) },
            error: { error in probe.rejected(error) }
        )
        guard let call = made else {
            XCTFail("CAPPluginCall init returned nil", file: file, line: line)
            return Invocation(outcome: Outcome(), settledInline: false)
        }

        let inline = Locked(false)
        let handoff = Handoff(value: (plugin, call))
        bridgeQueue.async {
            _ = handoff.value.0.perform(selector, with: handoff.value.1)
            inline.set(probe.snapshot.count > 0)
        }
        wait(for: [probe.settled], timeout: 30)
        // The method has returned on the bridge queue.
        bridgeQueue.sync {}
        // A stray second settle from a hand-off would land shortly after.
        idle(0.1)
        return Invocation(outcome: probe.snapshot, settledInline: inline.value)
    }

    private func assertInvalidArgument(
        _ result: Invocation,
        field: String,
        inline: Bool?,
        _ context: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let outcome = result.outcome
        XCTAssertEqual(outcome.resolves.count, 0, "\(context): resolved instead of rejecting", file: file, line: line)
        XCTAssertEqual(outcome.count, 1, "\(context): settles exactly once", file: file, line: line)
        guard let reject = outcome.rejects.first else {
            return
        }
        let expectedField = pin(field, wrong: field + "_wrong")
        // Byte for byte the message CapacitorTransport.#rethrow parses.
        XCTAssertEqual(reject.message, "{\"type\":\"invalid_argument\",\"field\":\"\(expectedField)\"}", context, file: file, line: line)
        let parsed = jsonValue(reject.message) as? [String: Any]
        XCTAssertEqual(parsed?["type"] as? String, "invalid_argument", context, file: file, line: line)
        XCTAssertEqual(parsed?["field"] as? String, expectedField, context, file: file, line: line)
        XCTAssertEqual(parsed?.count, 2, context, file: file, line: line)
        // Android parity: the JSON is the message; no code, no data.
        XCTAssertNil(reject.code, context, file: file, line: line)
        XCTAssertNil(reject.data, context, file: file, line: line)
        if let inline = inline {
            XCTAssertEqual(result.settledInline, inline, "\(context): refused before any hand-off", file: file, line: line)
        }
    }

    /// A single reject whose message is exactly `message` (the core's JSON,
    /// through the scrubbed path): no resolve, no code, no data.
    private func assertRejected(
        _ result: Invocation,
        _ message: String,
        _ context: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let outcome = result.outcome
        XCTAssertEqual(outcome.resolves.count, 0, "\(context): resolved instead of rejecting", file: file, line: line)
        XCTAssertEqual(outcome.rejects.map { $0.message }, [message], context, file: file, line: line)
        XCTAssertNil(outcome.rejects.first?.code, context, file: file, line: line)
        XCTAssertNil(outcome.rejects.first?.data, context, file: file, line: line)
    }

    /// A CAPPluginCall built as `invoke` builds one, for reading its
    /// arguments directly; nothing settles it.
    private func pluginCall(_ options: [String: Any]) -> CAPPluginCall? {
        let jsOptions = JSTypes.coerceDictionaryToJSObject(options as NSDictionary, formattingDatesAsStrings: true) ?? [:]
        return CAPPluginCall(
            callbackId: "t6-\(UUID().uuidString)",
            methodName: "call",
            options: jsOptions,
            success: { _, _ in },
            error: { _ in }
        )
    }

    /// The `json` string of a single `{json}` resolve, or nil (and a failure).
    private func resolvedJSON(_ result: Invocation, _ context: String, file: StaticString = #filePath, line: UInt = #line) -> String? {
        let outcome = result.outcome
        XCTAssertEqual(outcome.rejects.map { $0.message }, [], "\(context): rejected", file: file, line: line)
        XCTAssertEqual(outcome.resolves.count, 1, "\(context): settles exactly once", file: file, line: line)
        guard let data = outcome.resolves.first else {
            return nil
        }
        XCTAssertEqual(data.keys.sorted(), pin(["json"], wrong: ["json", "x"]), context, file: file, line: line)
        guard let json = data["json"] as? String else {
            XCTFail("\(context): json is not a string", file: file, line: line)
            return nil
        }
        XCTAssertNotNil(jsonValue(json), "\(context): json is not valid JSON", file: file, line: line)
        return json
    }

    private func topIdentity() -> ObjectIdentifier? {
        NativeConfirmPresenter.topMostViewController().map { ObjectIdentifier($0) }
    }

    /// Main thread. Any consent alert of the shared presenter, any alert at the
    /// top, or any other controller presented since `baseline`.
    private func dialogVisible(since baseline: ObjectIdentifier?) -> Bool {
        if NativeConfirmPresenter.shared.presentedAlertForTesting != nil {
            return true
        }
        guard let top = NativeConfirmPresenter.topMostViewController() else {
            return false
        }
        return top is UIAlertController || ObjectIdentifier(top) != baseline
    }

    /// Main thread. Waits long enough for an alert hop to main and its
    /// presentation animation, then checks; cleans up anything it finds.
    private func assertNoDialog(since baseline: ObjectIdentifier?, _ context: String, file: StaticString = #filePath, line: UInt = #line) {
        idle(2)
        let visible = dialogVisible(since: baseline)
        if visible {
            NativeConfirmPresenter.shared.declineAll()
            RecoverySheet.teardown()
            MainActor.assumeIsolated {
                let top = NativeConfirmPresenter.topMostViewController()
                top?.presentingViewController?.dismiss(animated: false)
            }
        }
        XCTAssertEqual(visible, pin(false, wrong: true), "\(context): a dialog or sheet was presented", file: file, line: line)
    }

    /// Main thread. Lets the main run loop (and so the main queue) run.
    private func idle(_ seconds: TimeInterval) {
        let never = XCTestExpectation(description: "idle")
        never.isInverted = true
        _ = XCTWaiter.wait(for: [never], timeout: seconds)
    }

    /// Main thread. True as soon as `condition` holds, false at the timeout.
    private func poll(timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
        let deadline = Date(timeIntervalSinceNow: timeout)
        while Date() < deadline {
            if condition() {
                return true
            }
            idle(0.05)
        }
        return condition()
    }
}
