// The single auditable command table of the iOS `E2ee` plugin (plan D5, §5;
// the Electron `electron-shell/src/e2ee-commands.js` pattern). Every routing
// decision the plugin makes for an `e2ee_*` name is read from here, so a
// reviewer checks one list instead of a switch spread over several files.
//
// How the list was derived (so G6 can recompute it; FE base 8821aac9, run
// from `packages/client`):
//
//   grep -rhoE "[\"']e2ee_[a-z0-9_]+[\"']" \
//     --exclude-dir=node_modules --exclude-dir=android --exclude-dir=ios \
//     --exclude-dir=dist --include=*.ts --include=*.tsx \
//     --exclude=*.test.ts --exclude=*.harness.ts . | tr -d "\"'" | sort -u
//
// At that base it yielded 87 names. Seven are not native commands and are
// dropped: the modal ids e2ee_disable, e2ee_reenroll, e2ee_verify,
// e2ee_identity_change, e2ee_peer_downgrade, e2ee_group_plaintext_confirm
// (modals.tsx / types.ts), and e2ee_unverified, a call-chip state
// (rtc/chipInputs.ts). e2ee_enable and e2ee_enable_group are modal ids too,
// but they are also real commands, so they stay. The remaining 80 are all
// invoke targets: e2ee.ts `#invoke` plus CapacitorTransport's `command ===`
// arms, and rtc/remoteControl.ts (Tauri `invoke`).
//
// Protected channels (W4) add 20 more names: the 19 e2ee_text_* commands and
// e2ee_mls_group_kind (`TEXT_COMMANDS` in protectedTextTypes.ts), sent only by
// e2ee.ts `#textInvoke` on the Tauri main window. iOS never builds the text
// manager, so all 20 are `.out`. The same grep then yields 107 names, so the
// table has 100.
//
// iOS call E2EE phase 2 (W2) changes routes only, not the name set: the grep
// re-run at f46a4411 still yields the same 107 names. The 23 MLS call-plane
// names were `.out`; now:
//   - 22 are `.call`: the `call` mux runs them on the separate CALL worker
//     (`E2eeRuntime.callWorker`, gg.sloga.e2ee.call), not the engine worker,
//     so a burst of DM work cannot queue a call commit behind it (D5). Honest
//     limit: the core engine mutex is still shared, so the two planes still
//     serialise inside core.
//   - e2ee_call_frame_keys is the one key egress routed to the webview, as on
//     Android: its result is frame-key material for the LiveKit E2EE worker
//     (plan §7.2). Every other `.call` name moves public wire shapes or opaque
//     ciphertext. The `callKeysChanged` event (KeysChangedRelay) carries only
//     group_id and epoch, never a key.
//   - e2ee_call_confirm_downgrade is `.dedicated("callConfirmDowngrade")`:
//     taking a call to plaintext needs the native dialog, like the other
//     confirm-gated names.
// 100 = 37 generic + 2 native + 22 call + 7 dedicated + 32 out.
//
// Multi-device ("make this a separate device", plan D5) adds 3 more:
// e2ee_split_begin (dedicated `splitBegin`: core's Split confirm runs
// inside the engine call) and e2ee_split_commit / e2ee_split_discard
// (generic: no dialog, the consent was the begin's). The grep yields 110
// names; 103 = 39 generic + 2 native + 22 call + 8 dedicated + 32 out.
//
// Protected channels S2 adds e2ee_text_authority_sign, so the text plane is
// 21 names, all `.out`. The grep yields 111 names; 104 = 39 generic +
// 2 native + 22 call + 8 dedicated + 33 out.
//
// Protected channels S4 adds e2ee_text_history_link_build and
// e2ee_text_history_import, so the text plane is 23 names, all `.out`:
// 106 = 39 generic + 2 native + 22 call + 8 dedicated + 35 out.
//
// Encrypted delete and timed disappearing (Slice 1, plan F8) add six generic
// names: e2ee_encrypt_with and e2ee_encrypt_group_with (the sends with a
// REQUIRED, strictly parsed `options` object; the plain sends stay as they
// are), e2ee_delete_messages, e2ee_delete_for_everyone, e2ee_sweep and
// e2ee_newest_message. None provisions an engine (the core refuses or
// answers empty on an unprovisioned store). The grep re-run at FE base
// 474800c1 plus the Slice 1 frontend yields 123 names: the 112 below, the
// seven non-commands above, and e2ee_device_shared, e2ee_finish_setup,
// e2ee_only and e2ee_remove_device, which are not native commands either
// (none is in e2ee.ts, which G6-fe-unlisted reads). 112 = 45 generic +
// 2 native + 22 call + 8 dedicated + 35 out.
// Protected channels S3 adds the 12 e2ee_text_attachment_* file commands
// (`TEXT_ATTACHMENT_COMMANDS` in protectedTextTypes.ts), all `.out`: iOS
// never builds the text manager, and CapacitorTransport refuses the two
// Android file transfers off Android.
// 124 = 45 generic + 2 native + 22 call + 8 dedicated + 47 out.
//
// Encrypted message status (Slice 3, plan F8) adds e2ee_send_receipts and
// e2ee_confirm_receipts. They were `.out` while the committed xcframework
// predated the core that has them; the xcframework regenerated from desktop
// cf28c8c (PROVENANCE.txt) exports both, so both are generic: no dialog,
// and neither provisions an engine (the core answers not_enabled or
// {"moved":false} on an unprovisioned store).
// 126 = 47 generic + 2 native + 22 call + 8 dedicated + 47 out.
//
// Chunked attachment downloads (Phase 4 slice 4) add four names, the same
// four commands Tauri and Electron serve: e2ee_attachment_fetch_chunked,
// e2ee_text_attachment_fetch_chunked and e2ee_attachment_ack_flush are
// `.chunkedFetch` (their own serial FETCH worker: a download blocks for its
// whole length, so it must never hold the engine worker), and
// e2ee_attachment_fetch_cancel is `.chunkedFetchCancel` (a worker of its
// own, so a cancel never waits behind the download it stops). No FE file
// sends them yet (slice 4 changes no renderer file), so the grep above does
// not find them. The channel fetch is routed although iOS never builds the text
// manager: its engine method finds no channel row and answers
// attachment_unavailable. The autumn base is pinned in the engine by
// `E2eePlugin.load()` from Info.plist `SlogaAutumnOrigin`; the pin is no
// command and has no route.
// 130 = 47 generic + 2 native + 22 call + 8 dedicated + 3 chunkedFetch +
// 1 chunkedFetchCancel + 47 out.
//
// Receiving large encrypted files (Phase 4 renderer R1) adds four names, the
// names Tauri and Electron serve. e2ee_attachment_save_chunked is
// `.chunkedSave`: the plugin asks the engine for the file's name first, then
// shows the folder picker, then streams the file into the picked folder on
// the FETCH worker (one transfer at a time), and answers "saved" or
// "dismissed", never a path. e2ee_network_metered is `.networkMetered`,
// answered natively from the current network path (no engine call; unknown
// is metered). The channel variants e2ee_text_attachment_local_id and
// e2ee_text_attachment_save_chunked are `.out`: iOS never builds the text
// manager. The fetches also read `confirmed` (only a JSON `true` counts).
// 134 = 47 generic + 2 native + 22 call + 8 dedicated + 3 chunkedFetch +
// 1 chunkedFetchCancel + 1 chunkedSave + 1 networkMetered + 49 out.
//
// Sending large encrypted files (Phase 4 send side) adds 17 names, the
// commands Tauri and Electron serve; the engine exports every one, the
// channel twins included (their engine methods are channelAttachment*,
// named in the mux, not derived). Four routes, each on a worker of its own:
//   - `.largeSend` (11): the stream begin/push/finish/abort of a DM file and
//     their e2ee_text_ twins, the two sender checks and the pending-upload
//     list. Short engine steps (a push carries at most 1 MiB of plaintext,
//     its base64 length checked before it is decoded) on the serial
//     large-send worker, which holds at most a few waiting calls: the next
//     one is transfer_busy, so a page cannot queue file bytes without bound;
//   - `.engineUpload` (2): the DM upload and its channel twin, on the serial
//     UPLOAD worker (an upload blocks for its whole length), each inside a
//     background task whose expiry cancels it (it then pauses, its session
//     kept). `allowDirect` counts only as a JSON `true`, and the server
//     decides whether the upload goes direct;
//   - `.engineUploadCancel` (1): on a worker of its own, so a cancel never
//     waits behind the upload it stops;
//   - `.uploadUpkeep` (3): the discard, the limits read and the owed flush,
//     on a worker of their own: each uses the network or waits for an upload
//     to stop, and none may wait behind a running upload.
// No FE file sends them yet, so the grep above does not find them.
// 151 = 47 generic + 2 native + 22 call + 8 dedicated + 3 chunkedFetch +
// 1 chunkedFetchCancel + 1 chunkedSave + 1 networkMetered + 11 largeSend +
// 2 engineUpload + 1 engineUploadCancel + 3 uploadUpkeep + 49 out.
//
// Owner recovery of a protected channel adds five names, the four
// e2ee_text_seat_list_recover_* commands and e2ee_text_recovery_capability
// (`TEXT_RECOVERY_COMMANDS` in protectedTextTypes.ts), all `.out`: iOS never
// builds the text manager, so the page asks for none of them here.
// 156 = 47 generic + 2 native + 22 call + 8 dedicated + 3 chunkedFetch +
// 1 chunkedFetchCancel + 1 chunkedSave + 1 networkMetered + 11 largeSend +
// 2 engineUpload + 1 engineUploadCancel + 3 uploadUpkeep + 54 out.
//
// Protected servers add five names (`TEXT_SERVER_COMMANDS` in
// protectedServerTypes.ts), all `.out`: iOS has no encrypted text channels.
// The page does ask for the capability and the map here, and reads the
// rejection as "an older app", which has no list of such servers.
// 161 = 47 generic + 2 native + 22 call + 8 dedicated + 3 chunkedFetch +
// 1 chunkedFetchCancel + 1 chunkedSave + 1 networkMetered + 11 largeSend +
// 2 engineUpload + 1 engineUploadCancel + 3 uploadUpkeep + 59 out.
//
// e2ee_recovery_* (context/create/rotate/restore/finish) are NOT here: no FE
// file sends them (only the desktop recovery window does). They are unknown
// names, so `route(for:)` answers `.out` for them anyway.

import Foundation

enum E2eeRoute: Equatable {
    /// `call` mux on the engine worker → the engine method of the same (camelCased) name.
    case generic
    /// `call` mux, handled by native Swift (AttachmentTransfer) on a dedicated thread.
    case native
    /// `call` mux on the CALL worker → the engine method of the same camelCased name.
    case call
    /// Only through this dedicated plugin method; never handled by `call`.
    case dedicated(String)
    /// `call` mux on the FETCH worker: a chunked download or the ack flush,
    /// with ids, the autumn base and the session token value only.
    case chunkedFetch
    /// `call` mux on the fetch CANCEL worker, never behind a running fetch.
    case chunkedFetchCancel
    /// `call` mux on the FETCH worker: a streamed save of a chunked DM
    /// attachment into a folder the native picker chose. Ids only.
    case chunkedSave
    /// `call` mux, answered natively without the engine: whether the
    /// current network is metered.
    case networkMetered
    /// `call` mux on the bounded LARGE-SEND worker: a stream step of an
    /// outbound file, a sender check or the pending-upload list.
    case largeSend
    /// `call` mux on the UPLOAD worker: an engine upload of a finished file,
    /// with ids, the autumn base and the session token value only.
    case engineUpload
    /// `call` mux on the upload CANCEL worker, never behind a running upload.
    case engineUploadCancel
    /// `call` mux on the upload UPKEEP worker: discard, limits, owed flush.
    case uploadUpkeep
    /// Not on iOS: `call` rejects `invalid_argument{field:"name"}`.
    case out
}

enum E2eeCommands {
    /// Every `e2ee_*` command name the frontend can send, one entry per line.
    static let table: [(name: String, route: E2eeRoute)] = [
        // Generic (47): `call` mux on the engine worker.
        // Device lifecycle
        ("e2ee_status", .generic),
        ("e2ee_is_provisioned", .generic),
        ("e2ee_store_owner", .generic),
        ("e2ee_enable", .generic),
        ("e2ee_mark_published", .generic),
        ("e2ee_replenish", .generic),
        ("e2ee_sign_claim", .generic),
        // Split, steps 2 and 3: commit or drop the stage the confirm-gated
        // splitBegin made. No dialog; neither can start a split.
        ("e2ee_split_commit", .generic),
        ("e2ee_split_discard", .generic),
        // DM messaging
        ("e2ee_encrypt", .generic),
        ("e2ee_decrypt", .generic),
        ("e2ee_history", .generic),
        ("e2ee_send_mode", .generic),
        ("e2ee_conversation_state", .generic),
        ("e2ee_reconcile_devices", .generic),
        ("e2ee_handle_receipts", .generic),
        ("e2ee_device_removed", .generic),
        // Timed messages and encrypted delete (Slice 1). The two sends take a
        // required `options` object and never fall back to the plain sends.
        // decrypt, delete_messages, delete_for_everyone and sweep report the
        // rows they removed; the plugin posts those as `e2ee-messages-removed`
        // after the mux.
        ("e2ee_encrypt_with", .generic),
        ("e2ee_encrypt_group_with", .generic),
        ("e2ee_delete_messages", .generic),
        ("e2ee_delete_for_everyone", .generic),
        ("e2ee_sweep", .generic),
        ("e2ee_newest_message", .generic),
        // Encrypted message status (Slice 3). Every send builds afresh;
        // confirm moves the pointers only to the rows that build returned.
        // Neither reports removed rows.
        ("e2ee_send_receipts", .generic),
        ("e2ee_confirm_receipts", .generic),
        // Group messaging. acknowledge_group_plaintext is the documented
        // no-dialog exception (plan §5): it records consent to send
        // unencrypted to a group this device has no record of, and core
        // refuses it if the state moved since the prompt was shown.
        ("e2ee_send_mode_group", .generic),
        ("e2ee_acknowledge_group_plaintext", .generic),
        ("e2ee_encrypt_group", .generic),
        ("e2ee_group_reconcile", .generic),
        ("e2ee_group_state", .generic),
        // Verification + downgrade defense
        ("e2ee_safety_number", .generic),
        // Generic for the DECLINE direction only. The FE sends accept == true
        // to the dedicated `confirmPeerDowngradeAccept` instead, and the mux
        // rejects accept == true, so opening plaintext always needs the
        // native dialog the webview cannot draw.
        ("e2ee_confirm_peer_downgrade", .generic),
        ("e2ee_resend_downgrade", .generic),
        ("e2ee_mark_downgrade_delivered", .generic),
        ("e2ee_pending_downgrades", .generic),
        ("e2ee_notify_downgrade", .generic),
        ("e2ee_downgraded_conversations", .generic),
        // Attachments (prepare takes base64 from JS; the ciphertext itself
        // moves natively through attachmentUpload/attachmentFetch)
        ("e2ee_attachment_prepare", .generic),
        ("e2ee_attachment_attach_blob", .generic),
        ("e2ee_attachment_mark_unavailable", .generic),
        ("e2ee_attachment_recipients", .generic),
        ("e2ee_attachment_recipients_group", .generic),
        // Backup: ciphertext courier only; the recovery code never reaches
        // the webview (backupCreate/Rotate/Restore + the native sheet)
        ("e2ee_backup_status", .generic),
        ("e2ee_backup_refresh_if_due", .generic),
        ("e2ee_backup_mark_uploaded", .generic),
        ("e2ee_backup_forget_local", .generic),
        ("e2ee_backup_rederive_republish", .generic),

        // Native (2): arrive through `call`, handled by AttachmentTransfer.
        // They are not forwarded to an engine method, so plaintext goes
        // from the engine to the pasteboard or file without the webview.
        ("e2ee_attachment_copy_image", .native),
        ("e2ee_attachment_save", .native),

        // Call (22): `call` mux on the CALL worker (media E2EE, MLS call
        // plane). call_frame_keys is the one key egress to the webview.
        ("e2ee_call_create", .call),
        ("e2ee_call_join_intent", .call),
        ("e2ee_call_verify_join_intent", .call),
        ("e2ee_call_admit", .call),
        ("e2ee_call_process", .call),
        ("e2ee_call_commit_won", .call),
        ("e2ee_call_commit_lost", .call),
        ("e2ee_call_pending_commit_epoch", .call),
        ("e2ee_call_leave_cleanup", .call),
        ("e2ee_call_local_groups", .call),
        ("e2ee_call_heartbeat", .call),
        ("e2ee_call_remove", .call),
        ("e2ee_call_state", .call),
        ("e2ee_call_roster_identities", .call),
        ("e2ee_call_frame_keys", .call),
        ("e2ee_call_announce", .call),
        ("e2ee_call_clear_downgrade", .call),
        ("e2ee_call_non_enrolled", .call),
        ("e2ee_pin_call_identities", .call),
        ("e2ee_mls_publish_key_packages", .call),
        ("e2ee_mls_replenish", .call),
        ("e2ee_mls_expire_key_packages", .call),

        // Dedicated (8): confirm-gated. Absent from the `call` switch so the
        // webview can only request the change; a native dialog commits it.
        ("e2ee_wipe", .dedicated("wipe")),
        ("e2ee_downgrade", .dedicated("downgrade")),
        ("e2ee_enable_group", .dedicated("enableGroup")),
        ("e2ee_add_group_member", .dedicated("addGroupMember")),
        ("e2ee_mark_verified", .dedicated("markVerified")),
        ("e2ee_accept_identity_change", .dedicated("acceptIdentityChange")),
        ("e2ee_call_confirm_downgrade", .dedicated("callConfirmDowngrade")),
        ("e2ee_split_begin", .dedicated("splitBegin")),

        // Fetch (3): `call` mux on the fetch worker (Phase 4 slice 4). The
        // engine checks the autumn base against the one load() pinned.
        ("e2ee_attachment_fetch_chunked", .chunkedFetch),
        ("e2ee_text_attachment_fetch_chunked", .chunkedFetch),
        ("e2ee_attachment_ack_flush", .chunkedFetch),

        // Fetch cancel (1): `call` mux on the cancel worker.
        ("e2ee_attachment_fetch_cancel", .chunkedFetchCancel),

        // Save (1): `call` mux on the fetch worker. The name comes from the
        // engine, the folder from the native picker, never from the webview.
        ("e2ee_attachment_save_chunked", .chunkedSave),

        // Metered (1): `call` mux, answered natively.
        ("e2ee_network_metered", .networkMetered),

        // Large send (11): `call` mux on the bounded large-send worker.
        ("e2ee_attachment_stream_begin", .largeSend),
        ("e2ee_attachment_stream_push", .largeSend),
        ("e2ee_attachment_stream_finish", .largeSend),
        ("e2ee_attachment_stream_abort", .largeSend),
        ("e2ee_text_attachment_stream_begin", .largeSend),
        ("e2ee_text_attachment_stream_push", .largeSend),
        ("e2ee_text_attachment_stream_finish", .largeSend),
        ("e2ee_text_attachment_stream_abort", .largeSend),
        ("e2ee_attachment_send_check", .largeSend),
        ("e2ee_attachment_send_precheck", .largeSend),
        ("e2ee_attachment_uploads_pending", .largeSend),

        // Upload (2): `call` mux on the upload worker. The engine checks the
        // autumn base against the one load() pinned.
        ("e2ee_attachment_upload", .engineUpload),
        ("e2ee_text_attachment_upload", .engineUpload),

        // Upload cancel (1): `call` mux on the upload cancel worker.
        ("e2ee_attachment_upload_cancel", .engineUploadCancel),

        // Upload upkeep (3): `call` mux on the upload upkeep worker.
        ("e2ee_attachment_upload_discard", .uploadUpkeep),
        ("e2ee_attachment_upload_limits", .uploadUpkeep),
        ("e2ee_attachment_owed_flush", .uploadUpkeep),

        // Out (59): desktop-only. `call` rejects invalid_argument{field:"name"}.
        // Desktop binary attachment path (iOS moves ciphertext natively)
        ("e2ee_attachment_ciphertext", .out),
        ("e2ee_attachment_store", .out),
        // Desktop recovery window flow (iOS uses the native sheet instead,
        // and the pending bundles are taken by RecoverySheet only)
        ("e2ee_backup_open_recovery", .out),
        ("e2ee_backup_take_pending_upload", .out),
        ("e2ee_backup_take_pending_republish", .out),
        // Remote control (sent through the Tauri invoke, never Capacitor)
        ("e2ee_rc_open_apply", .out),
        ("e2ee_rc_seal", .out),
        ("e2ee_rc_set_local_user", .out),
        ("e2ee_rc_offer", .out),
        ("e2ee_rc_cancel", .out),
        ("e2ee_rc_accept", .out),
        ("e2ee_rc_start", .out),
        // Protected text channels (W4): the Tauri main window's text plane
        // only, through e2ee.ts `#textInvoke`. iOS never builds the manager.
        ("e2ee_text_group_create", .out),
        ("e2ee_text_join", .out),
        ("e2ee_text_admit", .out),
        ("e2ee_text_process", .out),
        ("e2ee_text_commit_won", .out),
        ("e2ee_text_commit_lost", .out),
        ("e2ee_text_pending_commit", .out),
        ("e2ee_text_encrypt", .out),
        ("e2ee_text_decrypt", .out),
        ("e2ee_text_seat_list_sign", .out),
        ("e2ee_text_seat_list_verify", .out),
        ("e2ee_text_owner_pin_state", .out),
        ("e2ee_text_owner_confirm_change", .out),
        ("e2ee_text_owner_handover_sign", .out),
        ("e2ee_text_authority_sign", .out),
        ("e2ee_text_remove", .out),
        ("e2ee_text_update", .out),
        ("e2ee_text_state", .out),
        ("e2ee_text_mark_left", .out),
        ("e2ee_text_pin_own_devices", .out),
        ("e2ee_mls_group_kind", .out),
        ("e2ee_text_history_link_build", .out),
        ("e2ee_text_history_import", .out),
        // Protected channel files (S3): desktop and Android only
        ("e2ee_text_attachment_prepare", .out),
        ("e2ee_text_attachment_ciphertext", .out),
        ("e2ee_text_attachment_attach", .out),
        ("e2ee_text_attachment_release", .out),
        ("e2ee_text_attachment_budget", .out),
        ("e2ee_text_attachment_fetch_target", .out),
        ("e2ee_text_attachment_expected_len", .out),
        ("e2ee_text_attachment_store", .out),
        ("e2ee_text_attachment_unavailable", .out),
        ("e2ee_text_attachment_meta", .out),
        ("e2ee_text_attachment_export", .out),
        ("e2ee_text_attachment_capability", .out),
        // Protected channel streamed files (R1): desktop and Android only
        ("e2ee_text_attachment_local_id", .out),
        ("e2ee_text_attachment_save_chunked", .out),
        // Owner recovery of a protected channel: desktop and Android only
        ("e2ee_text_seat_list_recover_preview", .out),
        ("e2ee_text_seat_list_recover_commit", .out),
        ("e2ee_text_seat_list_recover_abandon", .out),
        ("e2ee_text_seat_list_recover_cancel", .out),
        ("e2ee_text_recovery_capability", .out),
        // Protected servers: desktop and Android only
        ("e2ee_text_server_capability", .out),
        ("e2ee_text_server_pin", .out),
        ("e2ee_text_server_map", .out),
        ("e2ee_text_server_seats_sign", .out),
        ("e2ee_text_server_owner_confirm", .out),
    ]

    /// The dedicated plugin methods (D5), in this order, `call` excluded.
    static let dedicatedMethods: [String] = [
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

    /// Count pins (G6/G9).
    static let genericCount = 47
    static let nativeCount = 2
    static let callCount = 22
    static let dedicatedCount = 8
    static let chunkedFetchCount = 3
    static let chunkedFetchCancelCount = 1
    static let chunkedSaveCount = 1
    static let networkMeteredCount = 1
    static let largeSendCount = 11
    static let engineUploadCount = 2
    static let engineUploadCancelCount = 1
    static let uploadUpkeepCount = 3
    /// Desktop-only FE names in the table; tests pin it with the others.
    static let outCount = 59

    // Built once. A duplicate name keeps its FIRST entry rather than
    // trapping: a crash here would be reachable from any webview message,
    // and the tests are what reject duplicates.
    private static let routes: [String: E2eeRoute] = {
        var map: [String: E2eeRoute] = [:]
        map.reserveCapacity(table.count)
        for entry in table where map[entry.name] == nil {
            map[entry.name] = entry.route
        }
        return map
    }()

    /// Route of `name`; anything not in the table is `.out`.
    static func route(for name: String) -> E2eeRoute {
        // Unknown means rejected: a name only reaches the engine through
        // `call` if it is listed here as generic or call.
        routes[name] ?? .out
    }
}
