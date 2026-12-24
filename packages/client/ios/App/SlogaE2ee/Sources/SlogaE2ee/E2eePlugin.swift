// E2eePlugin.swift: the Capacitor plugin `E2ee` (IE plan D5, §5). The
// webview's CapacitorTransport (e2ee.ts) talks to it with the Android
// plugin's contract: resolve `{json}`, reject with the core's error JSON as
// the message, `invalid_argument{field}` for a missing or mistyped argument.
//
// Routing comes from the one table, E2eeCommands:
//   - generic: `call` runs it on the serial engine worker (one switch below);
//   - call: `call` runs the MLS call-plane commands (phase 2 D3) on the
//     serial CALL worker, `E2eeRuntime.shared.callWorker`, a queue of its own
//     so a burst of message decrypts on the engine worker cannot hold a call
//     commit behind it in FIFO order (D5). Both workers reach the same
//     engine, whose core mutex is shared, so a call command still waits for
//     an engine call already in progress;
//   - native: `call` hands the two attachment export commands to
//     AttachmentTransfer on a thread of their own;
//   - dedicated: its own plugin method, on a NEW thread per call, because it
//     blocks (a native dialog, the recovery sheet, the network) and an open
//     dialog must never stall decrypt and send on the engine worker (D1 a).
//     The whole-call downgrade confirm is one of them;
//   - chunkedFetch: `call` runs a chunked attachment download or the ack
//     flush (Phase 4 slice 4) on the serial FETCH worker, `fetchWorker`, a
//     queue of its own: a download blocks for its whole length and must
//     never hold the engine worker. Each download's progress goes to the
//     page as `e2ee-attachment-progress` through an AttachmentProgressRelay;
//   - chunkedFetchCancel: `call` runs the cancel on `fetchCancelWorker`, so
//     it never waits behind the download it stops;
//   - chunkedSave: `call` runs a streamed save of a chunked DM attachment
//     on `fetchWorker` too (the engine runs one transfer at a time):
//     ChunkedSave asks the engine for the file's name, shows the
//     folder picker, then streams the file into the picked folder. Its
//     progress goes out like a download's, phase "save"; the answer is
//     "saved" or "dismissed", never a path;
//   - networkMetered: `call` answers from the current network path
//     (NetworkMeter, Support.swift) without the engine; unknown is metered;
//   - largeSend: `call` runs a stream step of a large outbound file, a
//     sender check or the pending-upload list (Phase 4 send side) on the
//     serial LARGE-SEND worker, `largeSendWorker`, which takes at most
//     `largeSendWaiting` waiting calls (the next is transfer_busy). A push's
//     base64 is length-checked before it is decoded;
//   - engineUpload: `call` runs an engine upload on the serial UPLOAD
//     worker, `uploadWorker` (an upload blocks for its whole length), inside
//     an UploadTask (Support.swift) whose expiry cancels it; its progress
//     goes out like a download's, phases "hash" then "upload".
//     `allowDirect` counts only as a JSON `true`, and the server decides;
//   - engineUploadCancel: `call` runs the cancel on `uploadCancelWorker`, so
//     it never waits behind the upload it stops;
//   - uploadUpkeep: `call` runs the discard, the limits read and the owed
//     flush on `uploadUpkeepWorker`, never behind a running upload;
//   - out: refused as an unknown command.
// The autumn base the engine may send the session token to is pinned once,
// where the engine is built (E2eeRuntime.engine(), Support.swift), from
// Info.plist `SlogaAutumnOrigin`, before any caller gets the engine. No
// command, argument or method of this plugin names the pin; a page's
// `autumnBase` that is not the pinned one is `transfer_failed{bad_base}`
// in the engine, before any request. Swift checks no URL of its own.
// The one secret that leaves native code through this plugin is the result
// of `e2ee_call_frame_keys`: per-sender frame-key material for the media
// worker in the webview, the same egress Android has (media plan section
// 7.2). Exporter and epoch secrets and MLS group state never leave Rust.
// Capacitor calls these methods on its bridge queue, so each one only reads
// its arguments and hands off. Nothing here runs on the main thread except
// `load()` (it hooks the empty `backupBundleWaiting` event), that event's
// emit, the `e2ee-messages-removed` emit (ids of rows the core removed,
// posted after the mux) and the `e2ee-attachment-progress` emit; the
// key-push relay is attached by
// SlogaBridgeViewController. Nothing
// here is logged: no argument and no result, frame keys included.
import AcutestE2eeBindings
import Capacitor
import Foundation

@objc(E2eePlugin)
public final class E2eePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "E2eePlugin"
    public let jsName = "E2ee"
    public let pluginMethods: [CAPPluginMethod] =
        [CAPPluginMethod(name: "call", returnType: CAPPluginReturnPromise)]
        + E2eeCommands.dedicatedMethods.map { method -> CAPPluginMethod in
            CAPPluginMethod(name: method, returnType: CAPPluginReturnPromise)
        }

    // Armed only by SlogaBridgeViewController, right after the main-frame
    // bridge guard is installed and just before it registers the plugin.
    // Capacitor can also create a plugin on its own: for an unknown pluginId
    // its handleJSCall falls back to NSClassFromString(pluginId)
    // (CapacitorBridge.swift:473-479), so a message naming "E2eePlugin" would
    // load this class even in a process where the guard failed to install
    // and the plugin was deliberately never registered. Every method checks
    // the flag first, so "no guard, no E2EE" holds on that path too.
    private static let armLock = NSLock()
    private static var armed = false

    /// Called once by the bridge view controller after the guard is in place.
    static func arm() {
        armLock.lock()
        armed = true
        armLock.unlock()
    }

    private static func armedOrReject(_ call: CAPPluginCall) -> Bool {
        armLock.lock()
        let isArmed = armed
        armLock.unlock()
        if !isArmed {
            call.reject(E2eeReject.cryptoFailure.json)
        }
        return isArmed
    }

    /// The serial worker chunked downloads and the ack flush run on (Phase 4
    /// slice 4). Not the engine worker: a download blocks for its whole
    /// length.
    private static let fetchWorker = WorkerPool(name: "gg.sloga.e2ee.fetch", threads: 1)

    /// The worker a fetch cancel runs on, so it never queues behind the
    /// download it stops. The cancel only sets the running fetch's flag.
    private static let fetchCancelWorker = WorkerPool(name: "gg.sloga.e2ee.fetch-cancel", threads: 1)

    /// The serial worker the stream steps, the sender checks and the
    /// pending-upload list run on (Phase 4 send side): short engine calls,
    /// kept off the engine worker so a file's pushes never stall decrypts.
    private static let largeSendWorker = WorkerPool(name: "gg.sloga.e2ee.large-send", threads: 1)

    /// The most calls `largeSendWorker` holds waiting; the next one is
    /// refused transfer_busy. The page awaits each push before the next, so
    /// this bounds only a page that does not.
    private static let largeSendWaiting = 4

    /// The serial worker engine uploads run on. Not the engine worker: an
    /// upload blocks for its whole length.
    private static let uploadWorker = WorkerPool(name: "gg.sloga.e2ee.upload", threads: 1)

    /// The worker an upload cancel runs on, so it never queues behind the
    /// upload it stops. The cancel only sets the running upload's flag.
    private static let uploadCancelWorker = WorkerPool(name: "gg.sloga.e2ee.upload-cancel", threads: 1)

    /// The worker the discard, the limits read and the owed flush run on:
    /// each uses the network or waits for an upload to stop, so none may
    /// queue behind a running upload or hold the engine worker.
    private static let uploadUpkeepWorker = WorkerPool(name: "gg.sloga.e2ee.upload-upkeep", threads: 1)

    /// Progress of a chunked download or an engine upload: `{local_id, done,
    /// total, phase}`, counts and the core's phase word only
    /// (AttachmentProgressRelay).
    static let attachmentProgressEvent = "e2ee-attachment-progress"

    /// Tells the page that a recovery sheet which outlived its page kept a
    /// bundle for it (RecoverySheet, "Orphaned bundle"). Always an empty
    /// payload: the bundle stays native until a refresh for the minting
    /// user takes it, so a listener learns neither the bundle nor any id.
    static let backupBundleWaitingEvent = "backupBundleWaiting"

    override public func load() {
        super.load()
        // Weak: the hook lives in a static, which must not keep a plugin
        // alive after Capacitor drops it. The last instance loaded wins,
        // as in Capacitor's own plugin table (the one the page talks to).
        RecoverySheet.bundleWaitingHook = Self.backupBundleWaitingEmitter { [weak self] event, data in
            self?.notifyListeners(event, data: data)
        }
        // The core's key push (phase 2 D4) is NOT attached here: Capacitor can
        // create another instance of this class by name (NSClassFromString in
        // handleJSCall), and an attach in load() would let that instance take
        // the push from the registered one. SlogaBridgeViewController attaches
        // the one instance it registers (W2 Stage 5 MINOR 3).
        // The metered answer needs a path observed before the first ask.
        NetworkMeter.shared.beginMonitoring()
        // Temps a streamed save left when the app died mid-save, removed
        // off main, once per process, best effort.
        ChunkedSave.sweepLeftoverSaves()
    }

    /// The hook RecoverySheet runs once per kept bundle, on its flow
    /// thread. The emit is posted to main, where Capacitor clears a page's
    /// listeners on navigation, so it never walks the listener table while
    /// that reset runs; the flow thread never waits for it.
    static func backupBundleWaitingEmitter(
        _ emit: @escaping (_ event: String, _ data: [String: Any]) -> Void
    ) -> () -> Void {
        return {
            DispatchQueue.main.async {
                emit(Self.backupBundleWaitingEvent, [:])
            }
        }
    }

    /// Message rows the core removed (Slice 1, plan F6): `{removed:
    /// [[conversation, id], ...]}`, ids only, never content. A cache hint
    /// for every window of the page; the frontend re-reads each id and never
    /// makes a network call from it.
    static let messagesRemovedEvent = "e2ee-messages-removed"

    /// Posts `e2ee-messages-removed` with `rows`, nothing when there are
    /// none. On main, like the other events, because Capacitor resets a
    /// page's listener table there on navigation.
    private func emitMessagesRemoved(_ rows: [[String]]) {
        if rows.isEmpty {
            return
        }
        DispatchQueue.main.async { [weak self] in
            self?.notifyListeners(Self.messagesRemovedEvent, data: ["removed": rows])
        }
    }

    @objc func call(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        // `__cmd`, not `name`: the arguments are spread beside it, and
        // `name` is an argument of e2ee_attachment_prepare.
        guard let name = Self.validated(call, { try E2eeCallArgs(call).string("__cmd") }) else {
            return
        }
        switch E2eeCommands.route(for: name) {
        case .generic:
            E2eeRuntime.shared.engineWorker.submit {
                dispatchPrecondition(condition: .notOnQueue(.main))
                Self.settle(call) {
                    let json = try E2eeRuntime.shared.withBackgroundTask("gg.sloga.e2ee.call") {
                        try Self.runGeneric(name, E2eeCallArgs(call))
                    }
                    // After the mux, by command name (a generic arm returns
                    // only its own engine call, G8b-return). The result
                    // drained the core's queue of removed rows and is their
                    // only report, so they are posted whatever the page then
                    // does with this call.
                    self.emitMessagesRemoved(Self.removedRows(name, json, E2eeCallArgs(call)))
                    return .json(json)
                }
            }
        case .call:
            E2eeRuntime.shared.callWorker.submit {
                dispatchPrecondition(condition: .notOnQueue(.main))
                Self.settle(call) {
                    let json = try E2eeRuntime.shared.withBackgroundTask("gg.sloga.e2ee.call-plane") {
                        try Self.runCallPlane(name, E2eeCallArgs(call))
                    }
                    return .json(json)
                }
            }
        case .native:
            guard let job = Self.validated(call, { try Self.nativeJob(name, E2eeCallArgs(call)) }) else {
                return
            }
            Self.onDedicatedThread(call, "gg.sloga.e2ee.attachment-export", job)
        case .chunkedFetch:
            // One download or flush at a time, in order; the progress of
            // this call goes to this plugin instance's listeners.
            let progress = AttachmentProgressRelay(self)
            Self.fetchWorker.submit {
                dispatchPrecondition(condition: .notOnQueue(.main))
                Self.settle(call) {
                    let json = try E2eeRuntime.shared.withBackgroundTask("gg.sloga.e2ee.fetch") {
                        try Self.runFetch(name, E2eeCallArgs(call), progress)
                    }
                    return .json(json)
                }
            }
        case .chunkedFetchCancel:
            Self.fetchCancelWorker.submit {
                dispatchPrecondition(condition: .notOnQueue(.main))
                Self.settle(call) {
                    return .json(try Self.runFetchCancel(name, E2eeCallArgs(call)))
                }
            }
        case .chunkedSave:
            // On the fetch worker, after any download already queued; the
            // save's progress goes to this plugin instance's listeners.
            let progress = AttachmentProgressRelay(self)
            Self.fetchWorker.submit {
                dispatchPrecondition(condition: .notOnQueue(.main))
                Self.settle(call) {
                    return .json(try Self.runSave(name, E2eeCallArgs(call), progress))
                }
            }
        case .networkMetered:
            // No engine call and nothing that blocks: answered here.
            call.resolve(["json": NetworkMeter.shared.isMetered() ? "true" : "false"])
        case .largeSend:
            // In order, one at a time; a full queue refuses the call here, so
            // a page that does not await its pushes cannot pile file bytes
            // up in this worker.
            let queued = Self.largeSendWorker.submit(waitingAtMost: Self.largeSendWaiting) {
                dispatchPrecondition(condition: .notOnQueue(.main))
                Self.settle(call) {
                    let json = try E2eeRuntime.shared.withBackgroundTask("gg.sloga.e2ee.large-send") {
                        try Self.runLargeSend(name, E2eeCallArgs(call))
                    }
                    return .json(json)
                }
            }
            if !queued {
                call.reject(E2eeReject.transferBusy.json)
            }
        case .engineUpload:
            // One upload at a time, in order; its background task is begun
            // in its arm, and its progress goes to this plugin instance's
            // listeners.
            let progress = AttachmentProgressRelay(self)
            Self.uploadWorker.submit {
                dispatchPrecondition(condition: .notOnQueue(.main))
                Self.settle(call) {
                    return .json(try Self.runUpload(name, E2eeCallArgs(call), progress))
                }
            }
        case .engineUploadCancel:
            Self.uploadCancelWorker.submit {
                dispatchPrecondition(condition: .notOnQueue(.main))
                Self.settle(call) {
                    return .json(try Self.runUploadCancel(name, E2eeCallArgs(call)))
                }
            }
        case .uploadUpkeep:
            Self.uploadUpkeepWorker.submit {
                dispatchPrecondition(condition: .notOnQueue(.main))
                Self.settle(call) {
                    let json = try E2eeRuntime.shared.withBackgroundTask("gg.sloga.e2ee.upload-upkeep") {
                        try Self.runUploadUpkeep(name, E2eeCallArgs(call))
                    }
                    return .json(json)
                }
            }
        case .dedicated, .out:
            // A dedicated command sent through `call` would skip its own
            // method and thread: refuse it exactly like an unknown one.
            call.reject(E2eeReject.invalidArgument("name").json)
        }
    }

    @objc func wipe(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        Self.onDedicatedThread(call, "gg.sloga.e2ee.wipe") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            // Blocks on the core's wipe dialog; cancel rejects `declined`.
            try E2eeRuntime.shared.engine().wipe()
            // Desktop parity: a recovery sheet left open must not keep
            // showing a code for the identity that was just destroyed.
            RecoverySheet.teardown()
            return .json("null")
        }
    }

    @objc func downgrade(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        let args = E2eeCallArgs(call)
        guard let input = Self.validated(call, {
            try (
                conversationId: args.string("conversationId"),
                selfUserId: args.string("selfUserId"),
                bundles: args.optionalArrayJSON("bundles")
            )
        }) else {
            return
        }
        Self.onDedicatedThread(call, "gg.sloga.e2ee.downgrade") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            // Plaintext direction: only the core's dialog can commit it.
            let json = try E2eeRuntime.shared.engine().downgrade(
                conversationId: input.conversationId,
                selfUserId: input.selfUserId,
                bundlesJson: input.bundles
            )
            return .json(json)
        }
    }

    @objc func confirmPeerDowngradeAccept(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        guard let conversationId = Self.validated(call, {
            try E2eeCallArgs(call).string("conversationId")
        }) else {
            return
        }
        Self.onDedicatedThread(call, "gg.sloga.e2ee.peer-downgrade-accept") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            // Blocks on the core's peer-downgrade dialog. A cancelled accept
            // is turned into a decline by the core, so either way the
            // promise settles with null and only a tap moves to plaintext.
            try E2eeRuntime.shared.engine().confirmPeerDowngrade(conversationId: conversationId, accept: true)
            return .json("null")
        }
    }

    @objc func enableGroup(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        let args = E2eeCallArgs(call)
        guard let input = Self.validated(call, {
            try (
                conversationId: args.string("conversationId"),
                roster: args.strings("roster"),
                selfUserId: args.string("selfUserId"),
                bundles: args.optionalArrayJSON("bundles"),
                displayNames: args.optionalStringMap("displayNames")
            )
        }) else {
            return
        }
        Self.onDedicatedThread(call, "gg.sloga.e2ee.enable-group") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            // Blocks on the core's growth dialog. The names only label its
            // lines; what the commit asserts is decided by the core.
            let json = try E2eeRuntime.shared.engine().enableGroup(
                conversationId: input.conversationId,
                roster: input.roster,
                selfUserId: input.selfUserId,
                bundlesJson: input.bundles,
                displayNames: input.displayNames
            )
            return .json(json)
        }
    }

    @objc func addGroupMember(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        let args = E2eeCallArgs(call)
        guard let input = Self.validated(call, {
            try (
                conversationId: args.string("conversationId"),
                userId: args.string("userId"),
                selfUserId: args.string("selfUserId"),
                bundles: args.optionalArrayJSON("bundles"),
                displayNames: args.optionalStringMap("displayNames")
            )
        }) else {
            return
        }
        Self.onDedicatedThread(call, "gg.sloga.e2ee.add-group-member") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            // Blocks on the core's growth dialog, as for enableGroup.
            let json = try E2eeRuntime.shared.engine().addGroupMember(
                conversationId: input.conversationId,
                userId: input.userId,
                selfUserId: input.selfUserId,
                bundlesJson: input.bundles,
                displayNames: input.displayNames
            )
            return .json(json)
        }
    }

    @objc func markVerified(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        let args = E2eeCallArgs(call)
        guard let input = Self.validated(call, {
            try (
                peerUserId: args.string("peerUserId"),
                deviceId: args.string("deviceId"),
                selfUserId: args.string("selfUserId"),
                displayName: args.optionalString("displayName")
            )
        }) else {
            return
        }
        Self.onDedicatedThread(call, "gg.sloga.e2ee.mark-verified") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            // Blocks on the core's verify dialog; the commit is bound to the
            // safety number it showed.
            try E2eeRuntime.shared.engine().markVerified(
                peerUserId: input.peerUserId,
                deviceId: input.deviceId,
                selfUserId: input.selfUserId,
                displayName: input.displayName
            )
            return .empty
        }
    }

    @objc func acceptIdentityChange(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        let args = E2eeCallArgs(call)
        guard let input = Self.validated(call, {
            try (
                peerUserId: args.string("peerUserId"),
                deviceId: args.string("deviceId"),
                selfUserId: args.string("selfUserId"),
                displayName: args.optionalString("displayName")
            )
        }) else {
            return
        }
        Self.onDedicatedThread(call, "gg.sloga.e2ee.accept-identity-change") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            // Blocks on the core's accept dialog; keys swapped while it was
            // open are refused by the core.
            try E2eeRuntime.shared.engine().acceptIdentityChange(
                peerUserId: input.peerUserId,
                deviceId: input.deviceId,
                selfUserId: input.selfUserId,
                displayName: input.displayName
            )
            return .empty
        }
    }

    @objc func callConfirmDowngrade(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        let args = E2eeCallArgs(call)
        // All three are required, as on Android: a missing list or map must
        // not default to empty.
        guard let input = Self.validated(call, {
            try (
                groupId: args.string("groupId"),
                sfuParticipants: args.stringsJSON("sfuParticipants"),
                displayNames: args.stringMapJSON("displayNames")
            )
        }) else {
            return
        }
        Self.onDedicatedThread(call, "gg.sloga.e2ee.call-confirm-downgrade") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            // Blocks on the core's whole-call downgrade dialog (through
            // NativeConfirmPresenter). The core computes who is not enrolled
            // from the VERIFIED roster; the two webview lists only label the
            // dialog's lines. Confirm arms the core's announce gate; cancel
            // is `declined` and arms nothing.
            try E2eeRuntime.shared.engine().callConfirmDowngrade(
                groupId: input.groupId,
                sfuParticipantsJson: input.sfuParticipants,
                displayNamesJson: input.displayNames
            )
            // `{json:"null"}`, as Android: the webview's CapacitorTransport
            // parses `json` from this method's result.
            return .json("null")
        }
    }

    @objc func splitBegin(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        guard let sessionId = Self.validated(call, { try E2eeCallArgs(call).string("sessionId") }) else {
            return
        }
        Self.onDedicatedThread(call, "gg.sloga.e2ee.split-begin") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            // Blocks on the core's split dialog, as for wipe; cancel rejects
            // `declined` and stages nothing. Resolves the staged device's
            // first-publication body (public keys, split_from, split_proof);
            // the store is untouched until e2ee_split_commit.
            let json = try E2eeRuntime.shared.engine().splitBegin(sessionId: sessionId)
            return .json(json)
        }
    }

    @objc func backupCreate(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        guard let userId = Self.validated(call, { try E2eeCallArgs(call).string("userId") }) else {
            return
        }
        Self.onDedicatedThread(call, "gg.sloga.e2ee.backup-create") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            // The code is shown in the native sheet only; the webview gets
            // the ciphertext bundle.
            return .json(try RecoverySheet.runCreateOrRotate(rotate: false, userId: userId))
        }
    }

    @objc func backupRotate(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        guard let userId = Self.validated(call, { try E2eeCallArgs(call).string("userId") }) else {
            return
        }
        Self.onDedicatedThread(call, "gg.sloga.e2ee.backup-rotate") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            return .json(try RecoverySheet.runCreateOrRotate(rotate: true, userId: userId))
        }
    }

    @objc func backupRestore(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        let args = E2eeCallArgs(call)
        guard let input = Self.validated(call, {
            // A missing `blobsJson` reports field "blobs", as Android does.
            try (userId: args.string("userId"), blobsJson: args.string("blobsJson", field: "blobs"))
        }) else {
            return
        }
        Self.onDedicatedThread(call, "gg.sloga.e2ee.backup-restore") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            // The code is typed into the native sheet, never the webview.
            return .json(try RecoverySheet.runRestore(userId: input.userId, blobsJson: input.blobsJson))
        }
    }

    @objc func attachmentUpload(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        let args = E2eeCallArgs(call)
        guard let input = Self.validated(call, {
            try (
                localId: args.string("localId"),
                url: args.string("url"),
                authHeader: args.string("authHeader"),
                authValue: args.string("authValue"),
                recipientsJson: args.string("recipientsJson")
            )
        }) else {
            return
        }
        Self.onDedicatedThread(call, "gg.sloga.e2ee.attachment-upload") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            // Ciphertext moves natively and never crosses the bridge; the
            // transfer checks `url` against the pinned Autumn origin.
            let json = try AttachmentTransfer.upload(
                localId: input.localId,
                url: input.url,
                authHeader: input.authHeader,
                authValue: input.authValue,
                recipientsJson: input.recipientsJson
            )
            return .json(json)
        }
    }

    @objc func attachmentFetch(_ call: CAPPluginCall) {
        guard Self.armedOrReject(call) else { return }
        let args = E2eeCallArgs(call)
        guard let input = Self.validated(call, {
            try (
                localId: args.string("localId"),
                url: args.string("url"),
                authHeader: args.string("authHeader"),
                authValue: args.string("authValue")
            )
        }) else {
            return
        }
        Self.onDedicatedThread(call, "gg.sloga.e2ee.attachment-fetch") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            let json = try AttachmentTransfer.fetch(
                localId: input.localId,
                url: input.url,
                authHeader: input.authHeader,
                authValue: input.authValue
            )
            return .json(json)
        }
    }
}

private extension E2eePlugin {
    /// How a call settles: `{json}` (callConfirmDowngrade answers
    /// `{json:"null"}`), or `{}` (markVerified, acceptIdentityChange).
    enum Resolution {
        case json(String)
        case empty
    }

    /// Reads arguments on the bridge queue; on a bad argument the call is
    /// rejected and nil is returned, so nothing is handed off.
    static func validated<T>(_ call: CAPPluginCall, _ read: () throws -> T) -> T? {
        do {
            return try read()
        } catch {
            call.reject(rejectJson(for: error))
            return nil
        }
    }

    /// Settles `call` exactly once from `body`. Errors go through
    /// `rejectJson`, so the webview never sees a raw Swift error.
    static func settle(_ call: CAPPluginCall, _ body: () throws -> Resolution) {
        do {
            switch try body() {
            case .json(let json):
                call.resolve(["json": json])
            case .empty:
                call.resolve([:])
            }
        } catch {
            call.reject(rejectJson(for: error))
        }
    }

    /// Runs `body` on a NEW thread of its own (8 MiB stack), inside a
    /// background task, and settles `call` with its result.
    static func onDedicatedThread(_ call: CAPPluginCall, _ name: String, _ body: @escaping () throws -> Resolution) {
        runOnDedicatedThread(name: name) {
            dispatchPrecondition(condition: .notOnQueue(.main))
            settle(call) {
                try E2eeRuntime.shared.withBackgroundTask(name, body)
            }
        }
    }

    /// The `[conversation, id]` rows a generic result reports removed. Four
    /// commands report rows: decrypt, delete_for_everyone and sweep in the
    /// top-level `removed` of their result object; delete_messages as the
    /// bare array of ids it removed, each paired with the `conversation` it
    /// was called with. No other result is read (`removed` lists devices or
    /// user ids there). A malformed entry is dropped, never guessed at.
    static func removedRows(_ name: String, _ json: String, _ args: E2eeCallArgs) -> [[String]] {
        let parsed = try? JSONSerialization.jsonObject(with: Data(json.utf8), options: [.fragmentsAllowed])
        switch name {
        case "e2ee_decrypt", "e2ee_delete_for_everyone", "e2ee_sweep":
            guard let rows = (parsed as? [String: Any])?["removed"] as? [Any] else {
                return []
            }
            return rows.compactMap { row -> [String]? in
                guard let pair = row as? [Any], pair.count == 2,
                      let conversation = pair[0] as? String, let id = pair[1] as? String
                else {
                    return nil
                }
                return [conversation, id]
            }
        case "e2ee_delete_messages":
            guard let ids = parsed as? [Any], let conversation = try? args.string("conversation") else {
                return []
            }
            return ids.compactMap { entry -> [String]? in
                guard let id = entry as? String else {
                    return nil
                }
                return [conversation, id]
            }
        default:
            return []
        }
    }

    /// The two native attachment exports. Swift owns the consent and the
    /// write (AttachmentTransfer); the plaintext never comes back here.
    static func nativeJob(_ name: String, _ args: E2eeCallArgs) throws -> () throws -> Resolution {
        let export: (String, UInt32) throws -> String
        switch name {
        case "e2ee_attachment_copy_image":
            export = AttachmentTransfer.copyImage(messageId:idx:)
        case "e2ee_attachment_save":
            export = AttachmentTransfer.save(messageId:idx:)
        default:
            throw E2eeReject.invalidArgument("name")
        }
        let messageId = try args.string("messageId")
        let idx = try args.uint32("idx")
        return {
            dispatchPrecondition(condition: .notOnQueue(.main))
            return .json(try export(messageId, idx))
        }
    }

    /// The generic commands, on the engine worker. The case labels are
    /// exactly the 47 generic names of E2eeCommands: a confirm-gated
    /// command here would run without its own thread, and a native-only
    /// engine method here would hand a recovery code or plaintext to the
    /// webview (G8), so neither kind ever appears. JSON text from the core
    /// passes through unchanged; a bare string is quoted, unit is `null`.
    static func runGeneric(_ name: String, _ args: E2eeCallArgs) throws -> String {
        dispatchPrecondition(condition: .notOnQueue(.main))
        let engine = try E2eeRuntime.shared.engine()
        switch name {
        case "e2ee_status":
            return try engine.status()
        case "e2ee_is_provisioned":
            // Filesystem check only: never opens or provisions the store,
            // so a fresh install stays open to key-backup restore.
            return try engine.isProvisioned() ? "true" : "false"
        case "e2ee_store_owner":
            // nil is UNKNOWN, never "it is yours".
            return try engine.storeOwner().map(jsonQuote) ?? "null"
        case "e2ee_enable":
            return try engine.enable()
        case "e2ee_mark_published":
            try engine.markPublished()
            return "null"
        case "e2ee_replenish":
            return try engine.replenish(serverRemaining: args.uint64("serverRemaining"))
        case "e2ee_sign_claim":
            return try jsonQuote(engine.signClaim(sessionId: args.string("sessionId"), nonce: args.string("nonce")))
        case "e2ee_split_commit":
            // No dialog: the consent was splitBegin's. With no stage held
            // the core refuses it, so this cannot start a split.
            try engine.splitCommit()
            return "null"
        case "e2ee_split_discard":
            try engine.splitDiscard()
            return "null"
        case "e2ee_encrypt":
            return try engine.encrypt(
                peerUserId: args.string("peerUserId"),
                selfUserId: args.string("selfUserId"),
                peerBundleJson: args.optionalObjectJSON("peerBundle"),
                selfBundleJson: args.optionalObjectJSON("selfBundle"),
                content: args.string("content"),
                attachments: args.optionalStrings("attachments") ?? []
            )
        case "e2ee_decrypt":
            // The self id is its own argument, never read from the
            // server-built envelope. Absent (an older frontend) is nil.
            return try engine.decrypt(
                envelopeJson: args.objectJSON("envelope"),
                selfUserId: args.optionalString("selfUserId")
            )
        case "e2ee_history":
            return try engine.history(
                peerUserId: args.string("peerUserId"),
                before: args.optionalString("before"),
                limit: args.optionalUInt32("limit") ?? 50
            )
        case "e2ee_send_mode":
            return try engine.sendMode(peerUserId: args.string("peerUserId"))
        case "e2ee_conversation_state":
            return try engine.conversationState(peerUserId: args.string("peerUserId"))
        case "e2ee_reconcile_devices":
            return try engine.reconcileDevices(userId: args.string("userId"), devicesJson: args.arrayJSON("devices"))
        case "e2ee_handle_receipts":
            return try engine.handleReceipts(receiptsJson: args.arrayJSON("receipts"))
        case "e2ee_device_removed":
            try engine.deviceRemoved(userId: args.string("userId"), deviceId: args.string("deviceId"))
            return "null"
        case "e2ee_encrypt_with":
            // `options` is REQUIRED and only ever an object: absent, null or
            // anything else is invalid_argument{options}, never a default and
            // never the plain encrypt (a timed message must not leave as an
            // ordinary one). The core parses the object strictly.
            return try engine.encryptWith(
                peerUserId: args.string("peerUserId"),
                selfUserId: args.string("selfUserId"),
                peerBundleJson: args.optionalObjectJSON("peerBundle"),
                selfBundleJson: args.optionalObjectJSON("selfBundle"),
                content: args.string("content"),
                attachments: args.optionalStrings("attachments") ?? [],
                optionsJson: args.objectJSON("options")
            )
        case "e2ee_encrypt_group_with":
            // As e2ee_encrypt_with.
            return try engine.encryptGroupWith(
                conversationId: args.string("conversationId"),
                selfUserId: args.string("selfUserId"),
                bundlesJson: args.optionalArrayJSON("bundles"),
                content: args.string("content"),
                attachments: args.optionalStrings("attachments") ?? [],
                optionsJson: args.objectJSON("options")
            )
        case "e2ee_delete_messages":
            // Resolves the bare array of ids removed; the mux pairs each
            // with `conversation` for e2ee-messages-removed.
            return try engine.deleteMessages(
                conversation: args.string("conversation"),
                ids: args.strings("ids")
            )
        case "e2ee_delete_for_everyone":
            // `ids` and `mids` are both required ([] when unused).
            return try engine.deleteForEveryone(
                conversation: args.string("conversation"),
                selfUserId: args.string("selfUserId"),
                peerBundleJson: args.optionalObjectJSON("peerBundle"),
                selfBundleJson: args.optionalObjectJSON("selfBundle"),
                ids: args.strings("ids"),
                mids: args.strings("mids")
            )
        case "e2ee_sweep":
            return try engine.sweep()
        case "e2ee_newest_message":
            return try engine.newestMessage(conversation: args.string("conversation"))
        case "e2ee_send_receipts":
            // A pointer is a row id or absent/null (nil); any other type is
            // invalid_argument. `resend` is a required JSON boolean, never
            // defaulted. The core builds afresh on every call and never
            // provisions (no store: not_enabled).
            return try engine.sendReceipts(
                conversation: args.string("conversation"),
                selfUserId: args.string("selfUserId"),
                deliveredTo: args.optionalString("deliveredTo"),
                openedTo: args.optionalString("openedTo"),
                resend: args.bool("resend")
            )
        case "e2ee_confirm_receipts":
            // The row ids the build returned, after the POST's 2xx. Never
            // provisions (no store: {"moved":false}).
            return try engine.confirmReceipts(
                conversation: args.string("conversation"),
                deliveredTo: args.optionalString("deliveredTo"),
                openedTo: args.optionalString("openedTo")
            )
        case "e2ee_send_mode_group":
            return try engine.sendModeGroup(conversationId: args.string("conversationId"))
        case "e2ee_acknowledge_group_plaintext":
            // The one documented no-dialog exception: the core refuses it
            // once any conversation row exists, and parses `expected` itself.
            try engine.acknowledgeGroupPlaintext(
                conversationId: args.string("conversationId"),
                expected: args.string("expected")
            )
            return "null"
        case "e2ee_encrypt_group":
            return try engine.encryptGroup(
                conversationId: args.string("conversationId"),
                selfUserId: args.string("selfUserId"),
                bundlesJson: args.optionalArrayJSON("bundles"),
                content: args.string("content"),
                attachments: args.optionalStrings("attachments") ?? []
            )
        case "e2ee_group_reconcile":
            // `displayed` is required: a missing list must not read as
            // "every member left".
            return try engine.groupReconcile(
                conversationId: args.string("conversationId"),
                displayed: args.strings("displayed"),
                selfUserId: args.string("selfUserId")
            )
        case "e2ee_group_state":
            return try engine.groupState(conversationId: args.string("conversationId"))
        case "e2ee_safety_number":
            return try engine.safetyNumber(
                selfUserId: args.string("selfUserId"),
                peerUserId: args.string("peerUserId"),
                deviceId: args.string("deviceId")
            )
        case "e2ee_confirm_peer_downgrade":
            // DECLINE only. Accepting moves the conversation to plaintext
            // and takes a tap on the dialog behind confirmPeerDowngradeAccept;
            // a webview asking for it here is refused, never accepted.
            if try args.optionalBool("accept") == true {
                throw E2eeReject.invalidArgument("accept")
            }
            try engine.confirmPeerDowngrade(conversationId: args.string("conversationId"), accept: false)
            return "null"
        case "e2ee_resend_downgrade":
            return try engine.resendDowngrade(
                conversationId: args.string("conversationId"),
                selfUserId: args.string("selfUserId"),
                bundlesJson: args.optionalArrayJSON("bundles")
            )
        case "e2ee_mark_downgrade_delivered":
            try engine.markDowngradeDelivered(conversationId: args.string("conversationId"))
            return "null"
        case "e2ee_pending_downgrades":
            return try engine.pendingDowngrades()
        case "e2ee_notify_downgrade":
            return try engine.notifyDowngrade(
                conversationId: args.string("conversationId"),
                selfUserId: args.string("selfUserId"),
                bundlesJson: args.optionalArrayJSON("bundles")
            )
        case "e2ee_downgraded_conversations":
            return try engine.downgradedConversations()
        case "e2ee_attachment_prepare":
            let peerUserId = try args.string("peerUserId")
            let fileName = try args.string("name")
            let mime = try args.string("mime")
            var plaintext = try args.base64("plaintextBase64")
            // Best effort: our copy of the file does not outlive the call.
            defer { zeroize(&plaintext) }
            return try engine.attachmentPrepare(peerUserId: peerUserId, name: fileName, mime: mime, plaintext: plaintext)
        case "e2ee_attachment_attach_blob":
            try engine.attachmentAttachBlob(localId: args.string("localId"), blobId: args.string("blobId"))
            return "null"
        case "e2ee_attachment_mark_unavailable":
            try engine.attachmentMarkUnavailable(localId: args.string("localId"), expired: args.bool("expired"))
            return "null"
        case "e2ee_attachment_recipients":
            return try engine.attachmentRecipients(
                peerUserId: args.string("peerUserId"),
                selfUserId: args.string("selfUserId")
            )
        case "e2ee_attachment_recipients_group":
            return try engine.attachmentRecipientsGroup(
                conversationId: args.string("conversationId"),
                selfUserId: args.string("selfUserId")
            )
        case "e2ee_backup_status":
            return try engine.backupStatus()
        case "e2ee_backup_refresh_if_due":
            let userId = try args.string("userId")
            // A recovery sheet that outlived a page load couriered its bundle
            // to the page that is gone and kept it (the page heard
            // `backupBundleWaiting`). Handed over only to a refresh for the
            // user whose flow minted it, which uploads whatever this
            // returns; a refresh for anyone else gets nothing and leaves it.
            if let orphaned = RecoverySheet.takeOrphanedBundle(userId: userId) {
                return orphaned
            }
            return try engine.backupRefreshIfDue(userId: userId)
        case "e2ee_backup_mark_uploaded":
            try engine.backupMarkUploaded(generation: args.int64("generation"))
            return "null"
        case "e2ee_backup_forget_local":
            try engine.backupForgetLocal()
            return "null"
        case "e2ee_backup_rederive_republish":
            // Public key material only, re-callable, never the code.
            return try engine.backupRederiveRepublish()
        default:
            throw E2eeReject.invalidArgument("name")
        }
    }

    /// The MLS call plane, on the call worker. The case labels are exactly
    /// the 22 call names of E2eeCommands; the whole-call downgrade confirm
    /// is not one of them (it blocks on a dialog, so it has its own method
    /// and thread). The argument names are the ones e2ee.ts sends (Android's
    /// E2eePlugin.kt reads the same); a list or object argument is
    /// re-serialized as JSON text for the core's own strict parser. Results
    /// are resolved as in `runGeneric`: the core's JSON text unchanged, unit
    /// as `null`. Neither arguments nor results are ever logged.
    static func runCallPlane(_ name: String, _ args: E2eeCallArgs) throws -> String {
        dispatchPrecondition(condition: .notOnQueue(.main))
        let engine = try E2eeRuntime.shared.engine()
        switch name {
        case "e2ee_pin_call_identities":
            // Pins other users' named devices from a signed listing; the
            // core never pins our own user id.
            return try engine.pinCallIdentities(
                selfUserId: args.string("selfUserId"),
                userId: args.string("userId"),
                targetsJson: args.stringsJSON("targets"),
                devicesJson: args.arrayJSON("devices")
            )
        case "e2ee_call_create":
            // `supersedes` is sent as null when absent.
            return try engine.callCreate(
                channelId: args.string("channelId"),
                userId: args.string("userId"),
                supersedes: args.optionalString("supersedes")
            )
        case "e2ee_call_join_intent":
            // `channelId` is the channel the user chose, checked against the
            // server's answer in e2ee.ts before this is sent (T-15).
            return try engine.callJoinIntent(
                groupId: args.string("groupId"),
                channelId: args.string("channelId"),
                userId: args.string("userId")
            )
        case "e2ee_call_verify_join_intent":
            try engine.callVerifyJoinIntent(requestJson: args.objectJSON("request"))
            return "null"
        case "e2ee_call_admit":
            return try engine.callAdmit(
                requestJson: args.objectJSON("request"),
                claimedJson: args.objectJSON("claimed")
            )
        case "e2ee_call_process":
            return try engine.callProcess(
                envelopeJson: args.objectJSON("envelope"),
                userId: args.string("userId")
            )
        case "e2ee_call_commit_won":
            // A whole number that fits i64 exactly; a fraction or a value
            // out of range is refused, never rounded. The core refuses an
            // epoch that does not match the staged commit.
            return try engine.callCommitWon(
                groupId: args.string("groupId"),
                wonEpoch: args.int64("wonEpoch")
            )
        case "e2ee_call_commit_lost":
            try engine.callCommitLost(groupId: args.string("groupId"))
            return "null"
        case "e2ee_call_pending_commit_epoch":
            return try engine.callPendingCommitEpoch(groupId: args.string("groupId"))
        case "e2ee_call_leave_cleanup":
            try engine.callLeaveCleanup(groupId: args.string("groupId"))
            return "null"
        case "e2ee_call_local_groups":
            return try engine.callLocalGroups(channelId: args.string("channelId"))
        case "e2ee_call_heartbeat":
            return try engine.callHeartbeat(groupId: args.string("groupId"))
        case "e2ee_call_remove":
            return try engine.callRemove(
                groupId: args.string("groupId"),
                targetUserId: args.string("targetUserId"),
                targetDeviceId: args.string("targetDeviceId")
            )
        case "e2ee_call_state":
            return try engine.callState(groupId: args.string("groupId"))
        case "e2ee_call_roster_identities":
            return try engine.callRosterIdentities(groupId: args.string("groupId"))
        case "e2ee_call_frame_keys":
            // THE one secret egress: frame-key material for the media worker
            // in the webview. Passed straight through to the resolve.
            return try engine.callFrameKeys(groupId: args.string("groupId"))
        case "e2ee_call_announce":
            // Confirm-gated in the core (`mls_not_confirmed` until a
            // confirmed downgrade armed this channel).
            return try engine.callAnnounce(groupId: args.string("groupId"), userId: args.string("userId"))
        case "e2ee_call_clear_downgrade":
            // The safe direction: only forces a fresh confirm.
            try engine.callClearDowngrade(groupId: args.string("groupId"))
            return "null"
        case "e2ee_call_non_enrolled":
            // Required: a missing list must not read as "nobody is live".
            return try engine.callNonEnrolled(
                groupId: args.string("groupId"),
                sfuParticipantsJson: args.stringsJSON("sfuParticipants")
            )
        case "e2ee_mls_publish_key_packages":
            return try engine.mlsPublishKeyPackages(userId: args.string("userId"))
        case "e2ee_mls_replenish":
            // u64 at full width: a negative or fractional count is refused,
            // never wrapped or truncated.
            return try engine.mlsReplenish(
                userId: args.string("userId"),
                serverRemaining: args.uint64("serverRemaining")
            )
        case "e2ee_mls_expire_key_packages":
            try engine.mlsExpireKeyPackages()
            return "null"
        default:
            throw E2eeReject.invalidArgument("name")
        }
    }

    /// Chunked attachment downloads and the ack flush (Phase 4 slice 4), on
    /// the fetch worker. The case labels are exactly the three
    /// `.chunkedFetch` names of E2eeCommands. The arguments are ids, the
    /// autumn base and the session token VALUE, under the names the Tauri
    /// commands take; the engine builds every request and refuses any base
    /// but the pinned one before sending anything, so nothing here looks at
    /// a URL.
    /// `allowDirect` and `confirmed` are each true only for a JSON `true`
    /// (absent, null or any other value is false, never an error);
    /// `confirmed` is the user's tap on a file above this device's confirm
    /// maximum, which the engine refuses without it. A fetch resolves the row's
    /// state as a JSON string, the flush `null`; errors are the core's
    /// JSON. Neither the token nor any other argument or result is logged.
    static func runFetch(_ name: String, _ args: E2eeCallArgs, _ progress: AttachmentProgressRelay) throws -> String {
        dispatchPrecondition(condition: .notOnQueue(.main))
        let engine = try E2eeRuntime.shared.engine()
        switch name {
        case "e2ee_attachment_fetch_chunked":
            return try jsonQuote(engine.attachmentFetchChunked(
                localId: args.string("localId"),
                autumnBase: args.string("autumnBase"),
                sessionToken: args.string("sessionToken"),
                allowDirect: args.isTrue("allowDirect"),
                confirmed: args.isTrue("confirmed"),
                progress: progress
            ))
        case "e2ee_text_attachment_fetch_chunked":
            return try jsonQuote(engine.channelAttachmentFetchChunked(
                channelId: args.string("channelId"),
                localId: args.string("localId"),
                autumnBase: args.string("autumnBase"),
                sessionToken: args.string("sessionToken"),
                allowDirect: args.isTrue("allowDirect"),
                confirmed: args.isTrue("confirmed"),
                progress: progress
            ))
        case "e2ee_attachment_ack_flush":
            try engine.attachmentAckFlush(
                autumnBase: args.string("autumnBase"),
                sessionToken: args.string("sessionToken")
            )
            return "null"
        default:
            throw E2eeReject.invalidArgument("name")
        }
    }

    /// The fetch cancel, on the cancel worker: sets the running fetch's
    /// flag (it then answers `transfer_paused{cancelled}` and keeps its
    /// partial file). A no-op when no fetch of that id runs, including one
    /// still waiting on the fetch worker.
    static func runFetchCancel(_ name: String, _ args: E2eeCallArgs) throws -> String {
        dispatchPrecondition(condition: .notOnQueue(.main))
        let engine = try E2eeRuntime.shared.engine()
        switch name {
        case "e2ee_attachment_fetch_cancel":
            try engine.attachmentFetchCancel(localId: args.string("localId"))
            return "null"
        default:
            throw E2eeReject.invalidArgument("name")
        }
    }

    /// The streamed save of a chunked DM attachment (Phase 4 renderer R1),
    /// on the fetch worker. The case labels are exactly the `.chunkedSave`
    /// names of E2eeCommands. The arguments are the ids only: the file's
    /// name comes from the engine and the folder from the native picker
    /// (ChunkedSave.saveChunked). Resolves "saved" or "dismissed" as
    /// a JSON string, never the written file's path; errors are the core's
    /// JSON or the transfer's fixed rejections. The engine cancel of the
    /// file's local id (e2ee_attachment_fetch_cancel) stops a save too.
    static func runSave(_ name: String, _ args: E2eeCallArgs, _ progress: AttachmentProgressRelay) throws -> String {
        dispatchPrecondition(condition: .notOnQueue(.main))
        switch name {
        case "e2ee_attachment_save_chunked":
            return try jsonQuote(ChunkedSave.saveChunked(
                messageId: args.string("messageId"),
                idx: args.uint32("idx"),
                progress: progress
            ))
        default:
            throw E2eeReject.invalidArgument("name")
        }
    }

    /// The stream steps of a large outbound file, the sender checks and the
    /// pending-upload list (Phase 4 send side), on the large-send worker.
    /// The case labels are exactly the `.largeSend` names of E2eeCommands;
    /// the argument names are the Tauri commands' (a push's bytes arrive as
    /// `plaintextBase64`, the name e2ee_attachment_prepare uses). `total`,
    /// `offset` and every `sizes` entry are 64-bit: read as an Int64, a
    /// negative refused, then passed as a UInt64. A push's base64 is
    /// refused above 1 MiB of plaintext before anything is decoded, and our
    /// copy of the bytes does not outlive the call. The channel twins call
    /// the engine's channelAttachment* methods. A begin resolves the local
    /// id as a JSON string, a finish and the pending list the core's JSON,
    /// the rest `null`; errors are the core's JSON.
    static func runLargeSend(_ name: String, _ args: E2eeCallArgs) throws -> String {
        dispatchPrecondition(condition: .notOnQueue(.main))
        let engine = try E2eeRuntime.shared.engine()
        switch name {
        case "e2ee_attachment_stream_begin":
            return try jsonQuote(engine.attachmentStreamBegin(
                peerUserId: args.string("peerUserId"),
                name: args.string("name"),
                mime: args.string("mime"),
                total: args.byteCount("total")
            ))
        case "e2ee_attachment_stream_push":
            let localId = try args.string("localId")
            let offset = try args.byteCount("offset")
            var plaintext = try args.pushBody("plaintextBase64")
            defer { zeroize(&plaintext) }
            try engine.attachmentStreamPush(localId: localId, offset: offset, bytes: plaintext)
            return "null"
        case "e2ee_attachment_stream_finish":
            return try engine.attachmentStreamFinish(localId: args.string("localId"))
        case "e2ee_attachment_stream_abort":
            try engine.attachmentStreamAbort(localId: args.string("localId"))
            return "null"
        case "e2ee_text_attachment_stream_begin":
            return try jsonQuote(engine.channelAttachmentStreamBegin(
                channelId: args.string("channelId"),
                name: args.string("name"),
                mime: args.string("mime"),
                total: args.byteCount("total")
            ))
        case "e2ee_text_attachment_stream_push":
            let channelId = try args.string("channelId")
            let localId = try args.string("localId")
            let offset = try args.byteCount("offset")
            var plaintext = try args.pushBody("plaintextBase64")
            defer { zeroize(&plaintext) }
            try engine.channelAttachmentStreamPush(channelId: channelId, localId: localId, offset: offset, bytes: plaintext)
            return "null"
        case "e2ee_text_attachment_stream_finish":
            return try engine.channelAttachmentStreamFinish(
                channelId: args.string("channelId"),
                localId: args.string("localId")
            )
        case "e2ee_text_attachment_stream_abort":
            try engine.channelAttachmentStreamAbort(
                channelId: args.string("channelId"),
                localId: args.string("localId")
            )
            return "null"
        case "e2ee_attachment_send_check":
            try engine.attachmentSendCheck(
                selfUserId: args.string("selfUserId"),
                localIds: args.strings("localIds"),
                conversation: args.string("conversation")
            )
            return "null"
        case "e2ee_attachment_send_precheck":
            try engine.attachmentSendPrecheck(
                selfUserId: args.string("selfUserId"),
                conversation: args.string("conversation"),
                sizes: args.byteCounts("sizes")
            )
            return "null"
        case "e2ee_attachment_uploads_pending":
            return try engine.attachmentUploadsPending()
        default:
            throw E2eeReject.invalidArgument("name")
        }
    }

    /// Engine uploads (Phase 4 send side), on the upload worker. The case
    /// labels are exactly the `.engineUpload` names of E2eeCommands. The
    /// arguments are ids, the autumn base and the session token VALUE, under
    /// the Tauri names; the engine computes the recipients, builds every
    /// request and refuses any base but the pinned one before sending
    /// anything. `allowDirect` is true only for a JSON `true` (absent, null
    /// or any other value is false, never an error); it only asks, the
    /// server decides whether an upload goes direct. Each upload runs inside
    /// its own UploadTask, begun after the string arguments are read: an
    /// expiry cancels the upload, which then pauses. Resolves the blob id as
    /// a JSON string; errors are the core's JSON. Neither the token nor any
    /// other argument or result is logged.
    static func runUpload(_ name: String, _ args: E2eeCallArgs, _ progress: AttachmentProgressRelay) throws -> String {
        dispatchPrecondition(condition: .notOnQueue(.main))
        let engine = try E2eeRuntime.shared.engine()
        switch name {
        case "e2ee_attachment_upload":
            let selfUserId = try args.string("selfUserId")
            let localId = try args.string("localId")
            let autumnBase = try args.string("autumnBase")
            let sessionToken = try args.string("sessionToken")
            let task = UploadTask(cancelling: localId)
            defer { task.end() }
            return try jsonQuote(engine.attachmentUpload(
                selfUserId: selfUserId,
                localId: localId,
                autumnBase: autumnBase,
                sessionToken: sessionToken,
                allowDirect: args.isTrue("allowDirect"),
                progress: progress
            ))
        case "e2ee_text_attachment_upload":
            let selfUserId = try args.string("selfUserId")
            let channelId = try args.string("channelId")
            let localId = try args.string("localId")
            let autumnBase = try args.string("autumnBase")
            let sessionToken = try args.string("sessionToken")
            let task = UploadTask(cancelling: localId)
            defer { task.end() }
            return try jsonQuote(engine.channelAttachmentUpload(
                selfUserId: selfUserId,
                channelId: channelId,
                localId: localId,
                autumnBase: autumnBase,
                sessionToken: sessionToken,
                allowDirect: args.isTrue("allowDirect"),
                progress: progress
            ))
        default:
            throw E2eeReject.invalidArgument("name")
        }
    }

    /// The upload cancel, on the upload cancel worker: sets the running
    /// upload's flag (it then answers `transfer_paused{cancelled}` and
    /// keeps its session). A no-op when no upload of that id runs,
    /// including one still waiting on the upload worker.
    static func runUploadCancel(_ name: String, _ args: E2eeCallArgs) throws -> String {
        dispatchPrecondition(condition: .notOnQueue(.main))
        let engine = try E2eeRuntime.shared.engine()
        switch name {
        case "e2ee_attachment_upload_cancel":
            try engine.attachmentUploadCancel(localId: args.string("localId"))
            return "null"
        default:
            throw E2eeReject.invalidArgument("name")
        }
    }

    /// The discard, the limits read and the owed flush, on the upload
    /// upkeep worker. The case labels are exactly the `.uploadUpkeep` names
    /// of E2eeCommands; the arguments are the Tauri names (`channelId` of a
    /// discard is a string, or absent/null for the DM table). The limits
    /// read resolves the server's `max_bytes` (20000000 when unknown) and
    /// the flush the number it settled, each as a bare JSON number; the
    /// discard `null`.
    static func runUploadUpkeep(_ name: String, _ args: E2eeCallArgs) throws -> String {
        dispatchPrecondition(condition: .notOnQueue(.main))
        let engine = try E2eeRuntime.shared.engine()
        switch name {
        case "e2ee_attachment_upload_discard":
            try engine.attachmentUploadDiscard(
                channelId: args.optionalString("channelId"),
                localId: args.string("localId"),
                autumnBase: args.string("autumnBase"),
                sessionToken: args.string("sessionToken")
            )
            return "null"
        case "e2ee_attachment_upload_limits":
            return try String(engine.attachmentUploadLimits(
                autumnBase: args.string("autumnBase"),
                sessionToken: args.string("sessionToken")
            ))
        case "e2ee_attachment_owed_flush":
            return try String(engine.attachmentOwedFlush(
                autumnBase: args.string("autumnBase"),
                sessionToken: args.string("sessionToken")
            ))
        default:
            throw E2eeReject.invalidArgument("name")
        }
    }
}

/// The progress sink of ONE chunked download (Phase 4 slice 4), streamed
/// save or engine upload (Phase 4 send side: phases "hash", then
/// "upload"), handed to the engine with the call. An upload holds the
/// engine's upload slot instead of the fetch slot; the same rules hold.
/// The core has already throttled the events
/// (250 ms, every phase change, the last one); each goes to the page as it
/// is, as `e2ee-attachment-progress` with exactly `{local_id, done, total,
/// phase}`. No URL, token or file byte ever reaches it.
///
/// The core calls `onProgress` on the download's own thread, INSIDE the
/// engine call, while that call holds the engine's fetch slot. So it posts
/// one main-queue hop and returns at once: it never blocks, never waits on
/// any queue, and never calls the engine, a wipe or a restore. A wipe (or
/// restore) first cancels and then waits for the fetch slot, which the call
/// waiting on this sink holds: a sink that reached one would deadlock. It
/// never throws, although the generated signature allows it.
///
/// The plugin is held weakly: the page's plugin may go away mid-download,
/// and the event is then dropped while the download goes on.
final class AttachmentProgressRelay: AttachmentProgressSink, @unchecked Sendable {
    private weak var plugin: CAPPlugin?

    init(_ plugin: CAPPlugin) {
        self.plugin = plugin
    }

    func onProgress(localId: String, done: UInt64, total: UInt64, phase: String) throws {
        DispatchQueue.main.async {
            self.plugin?.notifyListeners(
                E2eePlugin.attachmentProgressEvent,
                data: ["local_id": localId, "done": NSNumber(value: done), "total": NSNumber(value: total), "phase": phase]
            )
        }
    }
}

/// Strict readers over one call's arguments. A wrong type is rejected as
/// `invalid_argument{field}`, never coerced: a string where a number was
/// expected must not become 0, a boolean must not pass as 1, and a
/// fraction or negative must not be truncated or wrapped (Android audit
/// LOW-2). JSON `null` counts as absent. Internal (not private) only so the
/// test target can read `isTrue` directly.
struct E2eeCallArgs {
    let call: CAPPluginCall

    init(_ call: CAPPluginCall) {
        self.call = call
    }

    private func value(_ key: String) -> Any? {
        guard let options = call.options, let value = options[key], !(value is NSNull) else {
            return nil
        }
        return value
    }

    private func invalid(_ field: String) -> E2eeReject {
        E2eeReject.invalidArgument(field)
    }

    // MARK: strings

    func string(_ key: String, field: String? = nil) throws -> String {
        guard let text = try optionalString(key, field: field) else {
            throw invalid(field ?? key)
        }
        return text
    }

    func optionalString(_ key: String, field: String? = nil) throws -> String? {
        guard let raw = value(key) else {
            return nil
        }
        guard let text = raw as? String else {
            throw invalid(field ?? key)
        }
        return text
    }

    /// Strict base64 (no whitespace, no unknown characters).
    func base64(_ key: String) throws -> Data {
        guard let data = Data(base64Encoded: try string(key)) else {
            throw invalid(key)
        }
        return data
    }

    /// The most base64 characters one stream push carries: 1 MiB of
    /// plaintext (4 x ceil(1_048_576 / 3)).
    static let maxPushBase64 = 1_398_104

    /// A stream push's bytes: strict base64 of at most `maxPushBase64`
    /// characters. The length is checked BEFORE anything is decoded, so an
    /// oversized string never becomes a buffer here.
    func pushBody(_ key: String) throws -> Data {
        let text = try string(key)
        guard text.utf8.count <= Self.maxPushBase64 else {
            throw invalid(key)
        }
        guard let data = Data(base64Encoded: text) else {
            throw invalid(key)
        }
        return data
    }

    func strings(_ key: String) throws -> [String] {
        guard let list = try optionalStrings(key) else {
            throw invalid(key)
        }
        return list
    }

    func optionalStrings(_ key: String) throws -> [String]? {
        guard let raw = value(key) else {
            return nil
        }
        guard let items = raw as? [Any] else {
            throw invalid(key)
        }
        var list: [String] = []
        list.reserveCapacity(items.count)
        for item in items {
            guard let text = item as? String else {
                throw invalid(key)
            }
            list.append(text)
        }
        return list
    }

    func optionalStringMap(_ key: String) throws -> [String: String]? {
        guard let raw = value(key) else {
            return nil
        }
        guard let entries = raw as? [String: Any] else {
            throw invalid(key)
        }
        var map: [String: String] = [:]
        for (entryKey, entryValue) in entries {
            guard let text = entryValue as? String else {
                throw invalid(key)
            }
            map[entryKey] = text
        }
        return map
    }

    // MARK: JSON text for the core

    func objectJSON(_ key: String) throws -> String {
        guard let json = try optionalObjectJSON(key) else {
            throw invalid(key)
        }
        return json
    }

    func optionalObjectJSON(_ key: String) throws -> String? {
        guard let raw = value(key) else {
            return nil
        }
        guard raw is [String: Any] else {
            throw invalid(key)
        }
        return try jsonText(raw, key)
    }

    func arrayJSON(_ key: String) throws -> String {
        guard let json = try optionalArrayJSON(key) else {
            throw invalid(key)
        }
        return json
    }

    func optionalArrayJSON(_ key: String) throws -> String? {
        guard let raw = value(key) else {
            return nil
        }
        guard raw is [Any] else {
            throw invalid(key)
        }
        return try jsonText(raw, key)
    }

    /// A required list of strings (every element a string), as JSON text.
    func stringsJSON(_ key: String) throws -> String {
        try jsonText(strings(key), key)
    }

    /// A required object of string values, as JSON text.
    func stringMapJSON(_ key: String) throws -> String {
        guard let map = try optionalStringMap(key) else {
            throw invalid(key)
        }
        return try jsonText(map, key)
    }

    /// Re-serialized for the core's own strict parser. The validity check
    /// comes first because JSONSerialization raises (it does not throw) on
    /// an object it cannot write.
    private func jsonText(_ raw: Any, _ key: String) throws -> String {
        guard JSONSerialization.isValidJSONObject(raw),
              let data = try? JSONSerialization.data(withJSONObject: raw, options: [])
        else {
            throw invalid(key)
        }
        return String(decoding: data, as: UTF8.self)
    }

    // MARK: booleans

    func bool(_ key: String) throws -> Bool {
        guard let flag = try optionalBool(key) else {
            throw invalid(key)
        }
        return flag
    }

    /// A JSON boolean only; the number 1 is not `true`.
    func optionalBool(_ key: String) throws -> Bool? {
        guard let raw = value(key) else {
            return nil
        }
        guard let number = raw as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
            throw invalid(key)
        }
        return number.boolValue
    }

    /// True only for a JSON `true`. Absent, null, `false`, the number 1, the
    /// string "true" or anything else is false, never an error: the one
    /// lenient reader, for a flag whose safe value is off (`allowDirect`,
    /// `confirmed`).
    func isTrue(_ key: String) -> Bool {
        guard let number = value(key) as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
            return false
        }
        return number.boolValue
    }

    // MARK: integers

    private enum Integral {
        case signed(Int64)
        case unsigned(UInt64)
    }

    /// A JSON number with no fractional part, read at full width. A boolean
    /// is an NSNumber too and is refused.
    private func integral(_ key: String) throws -> Integral? {
        guard let raw = value(key) else {
            return nil
        }
        guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
            throw invalid(key)
        }
        switch String(cString: number.objCType) {
        case "c", "s", "i", "l", "q":
            return .signed(number.int64Value)
        case "C", "S", "I", "L", "Q":
            return .unsigned(number.uint64Value)
        case "f", "d":
            let double = number.doubleValue
            if let signed = Int64(exactly: double) {
                return .signed(signed)
            }
            if let unsigned = UInt64(exactly: double) {
                return .unsigned(unsigned)
            }
            throw invalid(key)
        default:
            throw invalid(key)
        }
    }

    /// u64, at least 0 (`serverRemaining` of e2ee_replenish and
    /// e2ee_mls_replenish). A signed or floating-point value only gets
    /// through an `exactly:` conversion, so -1, 1.5, NaN and a boolean are
    /// `invalid_argument`, never a trap.
    func uint64(_ key: String) throws -> UInt64 {
        switch try integral(key) {
        case .signed(let signed)?:
            guard let unsigned = UInt64(exactly: signed) else {
                throw invalid(key)
            }
            return unsigned
        case .unsigned(let unsigned)?:
            return unsigned
        case nil:
            throw invalid(key)
        }
    }

    /// i64 (`generation`, `wonEpoch`), through `Int64(exactly:)`.
    func int64(_ key: String) throws -> Int64 {
        switch try integral(key) {
        case .signed(let signed)?:
            return signed
        case .unsigned(let unsigned)?:
            guard let signed = Int64(exactly: unsigned) else {
                throw invalid(key)
            }
            return signed
        case nil:
            throw invalid(key)
        }
    }

    /// A byte size or offset (`total`, `offset`), 64-bit on every bridge:
    /// read as an Int64 (`int64`), a negative refused, then a UInt64. -1,
    /// 1.5, NaN, a value above Int64.max and a boolean are
    /// `invalid_argument`, never a trap or a wrap.
    func byteCount(_ key: String) throws -> UInt64 {
        let signed = try int64(key)
        guard signed >= 0 else {
            throw invalid(key)
        }
        return UInt64(signed)
    }

    /// A required list of byte sizes (`sizes`), each entry read as
    /// `byteCount` reads a value; one bad entry refuses the whole list.
    func byteCounts(_ key: String) throws -> [UInt64] {
        guard let raw = value(key) else {
            throw invalid(key)
        }
        guard let items = raw as? [Any] else {
            throw invalid(key)
        }
        var counts: [UInt64] = []
        counts.reserveCapacity(items.count)
        for item in items {
            guard let count = Self.sizeEntry(item) else {
                throw invalid(key)
            }
            counts.append(count)
        }
        return counts
    }

    /// One `sizes` entry: a JSON number (not a boolean) with no fractional
    /// part, from 0 to Int64.max, as a UInt64; anything else is nil.
    private static func sizeEntry(_ item: Any) -> UInt64? {
        guard let number = item as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
            return nil
        }
        let signed: Int64?
        switch String(cString: number.objCType) {
        case "c", "s", "i", "l", "q":
            signed = number.int64Value
        case "C", "S", "I", "L", "Q":
            signed = Int64(exactly: number.uint64Value)
        case "f", "d":
            signed = Int64(exactly: number.doubleValue)
        default:
            signed = nil
        }
        guard let entry = signed, entry >= 0 else {
            return nil
        }
        return UInt64(entry)
    }

    /// u32 (`idx`).
    func uint32(_ key: String) throws -> UInt32 {
        guard let small = try optionalUInt32(key) else {
            throw invalid(key)
        }
        return small
    }

    /// u32 or absent (`limit`).
    func optionalUInt32(_ key: String) throws -> UInt32? {
        switch try integral(key) {
        case .signed(let signed)?:
            guard let small = UInt32(exactly: signed) else {
                throw invalid(key)
            }
            return small
        case .unsigned(let unsigned)?:
            guard let small = UInt32(exactly: unsigned) else {
                throw invalid(key)
            }
            return small
        case nil:
            return nil
        }
    }
}
