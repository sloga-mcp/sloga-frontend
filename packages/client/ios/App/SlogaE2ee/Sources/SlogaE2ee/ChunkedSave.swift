// ChunkedSave.swift: the streamed save of a large DM attachment into a
// user-chosen folder (Phase 4 renderer R1), and the removal of the temps a
// save left when the app died mid-save.
//
// The webview names a (messageId, idx) and gets back "saved" or "dismissed";
// the file's name comes from the engine, the folder from the native picker,
// and the written file's path never leaves this file. Everything here runs
// off main (the plugin's fetch worker, or a dedicated thread) and blocks on
// the engine or on main-thread UI through a semaphore or a condition (never
// a synchronous main hop). Nothing in this file logs.
//
// The one-shot save (AttachmentTransfer.save) keeps its own gate and picker;
// this file has its own copies, so the two never share state.
import AcutestE2eeBindings
import Foundation
import UIKit

enum ChunkedSave {
    /// e2ee_attachment_save_chunked: a streamed save of a DM attachment of
    /// any size up to the core's streamed ceiling. On the fetch worker;
    /// blocks while the consent and the folder picker are up and for the
    /// whole write. Resolves "saved" (written) or "dismissed" (cancelled or
    /// torn down); the written file's path never leaves this function.
    ///
    /// Order: the engine gives the file's name (core's sanitized one) and
    /// local id first, so a row that cannot be saved is refused with the
    /// core's own error before any dialog, and no key is unsealed while a
    /// dialog is up. Then the consent naming the file, then the folder
    /// picker, then the engine streams the file into the folder: a temp
    /// there, verified, renamed, never an overwrite. The folder's security
    /// scope is held for the whole write; the write (the temp and its
    /// rename) runs inside an NSFileCoordinator write coordination of the
    /// folder; the write (from the picked folder on) runs inside a
    /// background task, and a save still running when background time ends
    /// is cancelled through the engine (it then removes its temp). Before
    /// the write a bookmark of the folder is recorded, so a temp a crash
    /// left there is removed at the next launch (sweepLeftoverSaves); the
    /// record goes when the save does.
    ///
    /// The plugin runs this on its one fetch worker, so while the consent
    /// or the folder picker is up, downloads queued behind it wait too: up
    /// to `pickerTimeout` for a picker nobody answers.
    static func saveChunked(messageId: String, idx: UInt32, progress: AttachmentProgressRelay) throws -> String {
        dispatchPrecondition(condition: .notOnQueue(.main))
        // One streamed save at a time.
        guard let session = saveGate.enter() else {
            throw busy
        }
        defer { saveGate.leave(session) }
        if NativeConfirmPresenter.shared.isBusy || RecoverySheet.hasActiveFlow {
            throw busy
        }

        let engine = try E2eeRuntime.shared.engine()
        // Metadata only: nothing is decrypted and no key unsealed here.
        let name = try engine.attachmentSaveName(messageId: messageId, idx: idx)
        let localId = try engine.attachmentSaveLocalId(messageId: messageId, idx: idx)

        // A navigation teardown settles the session; checked on both sides
        // of the consent so a torn-down save shows nothing further.
        guard !session.outcome.isSettled,
              try NativeConfirmPresenter.shared.confirm(req: consent(named: name)),
              !session.outcome.isSettled
        else {
            return "dismissed"
        }
        guard let folder = try pickSaveFolder(session) else {
            return "dismissed"
        }

        // Background time covers the write only, never a dialog. Declared
        // before the defers below, so it ends after they have run: the
        // scope and the record are let go first.
        let task = ChunkedSaveTask(cancelling: localId)
        defer { task.end() }

        // Held until the engine call below has returned, on every path.
        let scoped = folder.startAccessingSecurityScopedResource()
        defer {
            if scoped {
                folder.stopAccessingSecurityScopedResource()
            }
        }
        // No record, no write: a crash mid-save would leave a temp nothing
        // sweeps.
        guard let record = PendingSaves.add(folder) else {
            throw saveWriteFailed
        }
        defer { PendingSaves.remove(record) }

        let coordinator = NSFileCoordinator(filePresenter: nil)
        var coordinationError: NSError?
        var failure: Error?
        var written = false
        coordinator.coordinate(writingItemAt: folder, options: .forMerging, error: &coordinationError) { directory in
            dispatchPrecondition(condition: .notOnQueue(.main))
            do {
                // Releases an expiry waiting for this call to return.
                defer { task.saveReturned() }
                // The engine answers the final path; it stays here.
                _ = try engine.attachmentSaveToDir(messageId: messageId, idx: idx, dir: directory.path, progress: progress)
                written = true
            } catch {
                failure = error
            }
        }
        if let failure = failure {
            throw failure
        }
        guard coordinationError == nil, written else {
            throw saveWriteFailed
        }
        return "saved"
    }

    /// Main-frame load: dismiss an open folder picker as a cancel (the save
    /// resolves "dismissed"), and stop a save between its consent and its
    /// picker from showing one. A write already under way finishes: the user
    /// chose that folder. Any thread; never waits on main.
    static func teardownForNavigation() {
        guard let session = saveGate.current() else {
            return
        }
        // Settle here, not on main, so the waiting save is released at once.
        session.outcome.settle(nil)
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                session.handle.dismissAndRelease()
            }
        }
    }

    /// Removes the `.sloga-save-<id>.part` temps a streamed save left in its
    /// folder when the app died mid-save: each folder recorded by an earlier
    /// launch is resolved from its bookmark, its leftover temps are removed
    /// and its record dropped. Once per process, on a thread of its own,
    /// best effort. This launch's own records are never swept, and the
    /// removal is a coordinated write of the folder, so it waits for a save
    /// writing there.
    static func sweepLeftoverSaves() {
        guard PendingSaves.claimSweep() else {
            return
        }
        runOnDedicatedThread(name: "gg.sloga.e2ee.attachment-save-sweep") {
            PendingSaves.sweep()
        }
    }

    // MARK: - Limits and fixed answers

    /// A picker nobody answers stops holding the save slot after this long.
    private static let pickerTimeout: TimeInterval = 600
    /// How long the picker waits for the consent alert's dismissal to finish
    /// (40 x 50 ms) before treating the screen as busy.
    private static let pickerPresentAttempts = 40
    private static let pickerPresentRetryDelay: TimeInterval = 0.05

    private static let busy = E2eeReject(json: "{\"type\":\"busy\"}")
    private static let saveWriteFailed = E2eeReject(json: "{\"type\":\"storage\",\"code\":\"save_write\"}")

    private static let saveGate = ChunkedSaveGate()

    // MARK: - Consent and picker

    /// The consent before the folder picker. It names the file: the webview
    /// picks the (messageId, idx), and the folder picker shows no name, so
    /// without this a compromised webview could save a different attachment
    /// than the one tapped. The same words as the one-shot save's.
    private static func consent(named name: String) -> ConfirmPayload {
        ConfirmPayload(
            title: "Save attachment?",
            message: "\u{201C}\(name)\u{201D} will be decrypted and saved to the folder you choose.",
            confirmLabel: "Choose folder",
            cancelLabel: "Cancel",
            kind: "info",
            defaultButton: "cancel"
        )
    }

    /// Shows the folder picker and waits for it. nil = cancelled, torn down or
    /// unanswered. Throws `busy` when another dialog or picker is up,
    /// `crypto_failure` when the picker could not be presented.
    private static func pickSaveFolder(_ session: ChunkedSaveSession) throws -> URL? {
        let outcome = session.outcome
        let handle = session.handle

        var presentation = ChunkedPickerPresentation.retry
        for _ in 0..<pickerPresentAttempts {
            // Checked again here: a consent request may be queued but not yet
            // on screen, and the picker must not hide it.
            if NativeConfirmPresenter.shared.isBusy || RecoverySheet.hasActiveFlow {
                throw busy
            }
            let shown = DispatchSemaphore(value: 0)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    handle.present(outcome: outcome)
                }
                shown.signal()
            }
            shown.wait()
            presentation = handle.presentation
            guard presentation == .retry else {
                break
            }
            // Our own consent alert is still animating out. Wait here, off
            // main, and look again.
            Thread.sleep(forTimeInterval: pickerPresentRetryDelay)
        }

        switch presentation {
        case .presented:
            break
        case .cancelled:
            return nil
        case .busy, .retry:
            throw busy
        case .failed:
            throw E2eeReject.cryptoFailure
        }

        let answer = outcome.wait(timeout: pickerTimeout)
        // Settle first so a pick that lands after the timeout is ignored.
        outcome.settle(nil)
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                handle.dismissAndRelease()
            }
        }
        return answer
    }
}

// MARK: - Background task

/// The UIKit background task of one streamed save's write: begun once the
/// folder is picked (never while a dialog is up) and ended exactly once, by
/// the save on every path or when background time runs out. Out of time,
/// the save is cancelled through the engine, which stops it within about a
/// second with nothing left in the folder; the task ends once the engine
/// call has returned (or `expiryWait` has passed), so the app is not
/// suspended mid-write with the folder's scope and coordination held.
private final class ChunkedSaveTask: @unchecked Sendable {
    /// The longest an expiry waits for the cancelled engine call to return.
    private static let expiryWait: TimeInterval = 2

    private let localId: String
    /// Signalled when the save's engine call returns, and by `end`.
    private let returned = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    private var identifier: UIBackgroundTaskIdentifier = .invalid
    private var ended = false

    /// Begins the task; `localId` is the id the engine's cancel stops this
    /// save by.
    init(cancelling localId: String) {
        self.localId = localId
        let id = UIApplication.shared.beginBackgroundTask(withName: "gg.sloga.e2ee.attachment-save-chunked") { [weak self] in
            self?.expire()
        }
        lock.lock()
        // An expiry that ran before this line already ended the save's
        // task; end the identifier here so it is still ended once.
        let endNow = ended
        if !endNow {
            identifier = id
        }
        lock.unlock()
        if endNow, id != .invalid {
            UIApplication.shared.endBackgroundTask(id)
        }
    }

    /// The save's engine call has returned (written, failed or cancelled).
    func saveReturned() {
        returned.signal()
    }

    /// The expiration handler, on main: the cancel goes to a thread of its
    /// own (no engine call on main), then main waits, bounded, for the
    /// engine call to return before the task ends.
    private func expire() {
        let id = localId
        runOnDedicatedThread(name: "gg.sloga.e2ee.attachment-save-cancel") {
            dispatchPrecondition(condition: .notOnQueue(.main))
            try? E2eeRuntime.shared.engine().attachmentFetchCancel(localId: id)
        }
        _ = returned.wait(timeout: .now() + Self.expiryWait)
        end()
    }

    /// Ends the task; every call after the first does nothing.
    func end() {
        lock.lock()
        let id = identifier
        identifier = .invalid
        ended = true
        lock.unlock()
        // A save that ends without reaching the engine call releases a
        // waiting expiry too.
        returned.signal()
        if id != .invalid {
            UIApplication.shared.endBackgroundTask(id)
        }
    }
}

// MARK: - Pending-save record

/// The record of the streamed saves under way: a bookmark of each one's
/// picked folder, in UserDefaults, written before the engine creates its
/// temp there and removed when the save returns. A record still present at
/// a later launch belongs to a save the app did not live to finish, whose
/// temp may still be in that folder.
enum PendingSaves {
    private static let key = "gg.sloga.e2ee.pendingChunkedSaves"
    /// Prefixes this launch's records, so a sweep never takes a live save's.
    private static let launch = UUID().uuidString + "/"
    private static let lock = NSLock()
    private static var swept = false

    /// Records `folder`; the record's key, or nil when no bookmark could be
    /// made (the save goes on: only a crash leaves a temp behind).
    static func add(_ folder: URL) -> String? {
        guard let bookmark = try? folder.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil) else {
            return nil
        }
        let record = launch + UUID().uuidString
        lock.lock()
        defer { lock.unlock() }
        var records = UserDefaults.standard.dictionary(forKey: key) ?? [:]
        records[record] = bookmark
        UserDefaults.standard.set(records, forKey: key)
        return record
    }

    static func remove(_ record: String?) {
        guard let record = record else {
            return
        }
        lock.lock()
        defer { lock.unlock() }
        var records = UserDefaults.standard.dictionary(forKey: key) ?? [:]
        records.removeValue(forKey: record)
        UserDefaults.standard.set(records, forKey: key)
    }

    /// True the first time in this process.
    static func claimSweep() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if swept {
            return false
        }
        swept = true
        return true
    }

    /// Every record of an earlier launch: its folder's leftover temps
    /// removed, then the record dropped. Off main.
    static func sweep() {
        lock.lock()
        let records = UserDefaults.standard.dictionary(forKey: key) ?? [:]
        lock.unlock()
        for (record, value) in records where !record.hasPrefix(launch) {
            if let bookmark = value as? Data {
                removeLeftovers(bookmark)
            }
            remove(record)
        }
    }

    /// The leftover temps of one recorded folder. Internal only for the
    /// hosted test (TransferTests); `sweep` is its one caller.
    static func removeLeftovers(_ bookmark: Data) {
        var stale = false
        guard let folder = try? URL(resolvingBookmarkData: bookmark, options: [], relativeTo: nil, bookmarkDataIsStale: &stale) else {
            return
        }
        let scoped = folder.startAccessingSecurityScopedResource()
        defer {
            if scoped {
                folder.stopAccessingSecurityScopedResource()
            }
        }
        let coordinator = NSFileCoordinator(filePresenter: nil)
        var coordinationError: NSError?
        coordinator.coordinate(writingItemAt: folder, options: .forMerging, error: &coordinationError) { directory in
            let fileManager = FileManager.default
            guard let names = try? fileManager.contentsOfDirectory(atPath: directory.path) else {
                return
            }
            for name in names where isSaveTemp(name) {
                let item = directory.appendingPathComponent(name, isDirectory: false)
                if (try? item.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true {
                    try? fileManager.removeItem(at: item)
                }
            }
        }
    }

    /// A temp name the engine's save writes, exactly: `.sloga-save-`, 26
    /// ASCII letters or digits, `.part`. Nothing else in the folder matches.
    static func isSaveTemp(_ name: String) -> Bool {
        let prefix = ".sloga-save-"
        let suffix = ".part"
        guard name.hasPrefix(prefix), name.hasSuffix(suffix) else {
            return false
        }
        let id = name.utf8.dropFirst(prefix.utf8.count).dropLast(suffix.utf8.count)
        return name.utf8.count == prefix.utf8.count + 26 + suffix.utf8.count
            && id.count == 26
            && id.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x41 && $0 <= 0x5A) || ($0 >= 0x61 && $0 <= 0x7A) }
    }
}

// MARK: - Save session and picker

/// One streamed save in flight: its picker answer and the picker itself,
/// reachable by `teardownForNavigation`.
private final class ChunkedSaveSession: @unchecked Sendable {
    let outcome = ChunkedPickerOutcome()
    let handle = ChunkedPickerHandle()
}

/// Allows one streamed save (one consent, one folder picker) at a time.
private final class ChunkedSaveGate: @unchecked Sendable {
    private let lock = NSLock()
    private var session: ChunkedSaveSession?

    /// The new session, or nil when a save is already in flight.
    func enter() -> ChunkedSaveSession? {
        lock.lock()
        defer { lock.unlock() }
        if session != nil {
            return nil
        }
        let fresh = ChunkedSaveSession()
        session = fresh
        return fresh
    }

    func leave(_ finished: ChunkedSaveSession) {
        lock.lock()
        if session === finished {
            session = nil
        }
        lock.unlock()
    }

    func current() -> ChunkedSaveSession? {
        lock.lock()
        defer { lock.unlock() }
        return session
    }
}

/// The picker's answer, settled exactly once (pick, cancel, teardown or
/// timeout).
private final class ChunkedPickerOutcome: @unchecked Sendable {
    private let condition = NSCondition()
    private var settled = false
    private var folder: URL?

    func settle(_ url: URL?) {
        condition.lock()
        defer { condition.unlock() }
        guard !settled else {
            return
        }
        settled = true
        folder = url
        condition.broadcast()
    }

    var isSettled: Bool {
        condition.lock()
        defer { condition.unlock() }
        return settled
    }

    /// The picked folder; nil when cancelled or not answered in time.
    func wait(timeout: TimeInterval) -> URL? {
        let deadline = Date().addingTimeInterval(timeout)
        condition.lock()
        defer { condition.unlock() }
        while !settled {
            if !condition.wait(until: deadline) {
                break
            }
        }
        return settled ? folder : nil
    }
}

/// How one attempt to show the folder picker went.
private enum ChunkedPickerPresentation: Equatable {
    case presented
    /// The save was torn down (navigation) before the picker showed.
    case cancelled
    /// Someone else's alert or picker is on screen.
    case busy
    /// A transition (our consent alert leaving) is still running: try again.
    case retry
    case failed
}

/// Owns the picker and its (weakly referenced) delegate while it is up.
/// Properties are touched on main only; `presentation` is written on main
/// before the presenting semaphore is signalled and read after it.
private final class ChunkedPickerHandle: @unchecked Sendable {
    private(set) var presentation = ChunkedPickerPresentation.retry
    private var controller: UIDocumentPickerViewController?
    private var delegate: ChunkedFolderPickerDelegate?

    @MainActor
    func present(outcome: ChunkedPickerOutcome) {
        presentation = attemptPresent(outcome: outcome)
    }

    @MainActor
    private func attemptPresent(outcome: ChunkedPickerOutcome) -> ChunkedPickerPresentation {
        // Torn down while this block was queued: show nothing.
        if outcome.isSettled {
            return .cancelled
        }
        guard let top = NativeConfirmPresenter.topMostViewController() else {
            return .failed
        }
        // Never stack on an alert: a picker over a consent dialog hides it.
        // Our own consent alert may still be on its way out.
        if let alert = top as? UIAlertController {
            return alert.isBeingDismissed ? .retry : .busy
        }
        // Never stack on another picker (the one-shot save's).
        if top is UIDocumentPickerViewController {
            return .busy
        }
        if top.isBeingPresented || top.isBeingDismissed {
            return .retry
        }
        guard top.viewIfLoaded?.window != nil else {
            return .failed
        }
        // Folders only: the user picks WHERE, and only then is anything
        // decrypted and written there.
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder])
        picker.allowsMultipleSelection = false
        // No swipe-to-dismiss: the only ways out are Open and Cancel, both
        // of which answer the delegate.
        picker.isModalInPresentation = true
        let pickerDelegate = ChunkedFolderPickerDelegate(outcome: outcome)
        picker.delegate = pickerDelegate
        top.present(picker, animated: true)
        guard top.presentedViewController === picker || picker.presentingViewController != nil else {
            return .failed
        }
        controller = picker
        delegate = pickerDelegate
        return .presented
    }

    @MainActor
    func dismissAndRelease() {
        if let picker = controller, picker.presentingViewController != nil, !picker.isBeingDismissed {
            picker.dismiss(animated: true)
        }
        controller = nil
        delegate = nil
    }
}

@MainActor
private final class ChunkedFolderPickerDelegate: NSObject, UIDocumentPickerDelegate {
    private let outcome: ChunkedPickerOutcome

    init(outcome: ChunkedPickerOutcome) {
        self.outcome = outcome
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        outcome.settle(urls.count == 1 ? urls.first : nil)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        outcome.settle(nil)
    }
}
