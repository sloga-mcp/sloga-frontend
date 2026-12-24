#!/usr/bin/env node
/**
 * Gates G6, G7 and G8 of the iOS E2EE port (plan
 * discord-features-plans/ios-e2ee-messaging-port.md D1, D5, §5, D10, and the
 * W3 binding rules), extended for iOS call E2EE phase 2 (plan
 * ios-call-e2ee-phase2.md, Wave 2 contracts C-W2-1..8: the `.call` route,
 * the callKeysChanged event, the SlogaCallAudio plugin and the
 * __slogaIosCaps user script). A source scan of the Swift plugin package
 * (ios/App/SlogaE2ee), its generated uniffi bindings and the frontend sender
 * (components/client/e2ee.ts), so a routing or threading mistake in the iOS
 * shell fails here and not on a phone.
 *
 * Usage, from packages/client:
 *   node scripts/check-ios-e2ee-commands.mjs [--root <client dir>]
 *     [--sources <dir>] [--bindings <file>] [--fe <file>] [--app <dir>]
 *     [--list]
 * Paths are relative to --root (default: the client dir this script is in),
 * so a test can point every input at a mutated copy. --app (default ios/App)
 * is the iOS app dir the passkey rules scan in full; the two entitlements
 * files are read at their fixed paths under --root.
 * Exit 0 = pass. 1 = violations, one per line: `<rule> <file>:<line> <what>`.
 * 2 = an input could not be read or parsed (missing file, unbalanced
 * brackets, unterminated string or comment, a landmark not found).
 *
 * Every rule except the `DispatchQueue.main.sync` text rule runs on LEXED
 * source: comments (Swift block comments nest) and string literal contents
 * (multi-line `"""` and raw `#"…"#` included; interpolated code is kept as
 * code) are blanked with offsets preserved, so commented-out code can neither
 * pass nor fail a rule. Literal values (case labels, table names) come from
 * the lexer's literal table, never from raw text.
 *
 * G6, command table (E2eeCommands.swift, E2eePlugin.swift, bindings, e2ee.ts)
 *   G6-table-shape     each `table` line is exactly `("e2ee_x", .generic),`,
 *                      `.native`, `.call`, `.out` or `.dedicated("m")`, one
 *                      per line; `dedicatedMethods` is one `"m",` per line
 *   G6-table-duplicate a name listed twice (any route)
 *   G6-count           generic 47 / native 2 / call 22 / dedicated 8 / out 49,
 *                      each equal to its static <route>Count (all five must
 *                      exist); so outCount also equals the number of `.out`
 *                      lines
 *   G6-table-route     the generic, native, call and dedicated sets are
 *                      exactly the contract's (names and dedicated method per
 *                      name; phase 2 adds the 22 call-plane names and
 *                      e2ee_call_confirm_downgrade → callConfirmDowngrade;
 *                      multi-device adds e2ee_split_commit/e2ee_split_discard
 *                      generic and e2ee_split_begin → splitBegin)
 *   G6-dedicated-order `dedicatedMethods` is the 14 methods in contract order
 *                      (callConfirmDowngrade right after acceptIdentityChange,
 *                      then splitBegin)
 *   G6-dedicated-method each dedicated method is an
 *                      `@objc func m(_ call: CAPPluginCall)`; no other @objc
 *                      CAPPluginCall method but `call`; pluginMethods is
 *                      "call" + dedicatedMethods
 *   G6-generic-case    runGeneric's `switch name` has one literal per case,
 *                      exactly the generic names, and a default that rejects
 *                      invalid_argument{name}; nativeJob's switch has exactly
 *                      the native names
 *   G6-generic-binding every generic name maps to an E2eeEngine method of the
 *                      bindings: the method whose uniffi symbol is
 *                      `..._fn_method_e2eeengine_<name minus "e2ee_">`; the
 *                      Swift name is that snake case in lowerCamelCase
 *                      (checked for every method), and the class and its
 *                      protocol export the same methods
 *   G6-generic-arm     each generic arm calls exactly its own engine method
 *   G6-timed-options   (Slice 1, plan F8) the arms of e2ee_encrypt_with and
 *                      e2ee_encrypt_group_with pass exactly `optionsJson:
 *                      args.objectJSON("options")` and name "options" once;
 *                      the literal "options" appears nowhere else in
 *                      E2eePlugin.swift (absent, null or a non-object is
 *                      invalid_argument{options}, never a default)
 *   G6-receipt-route   (Slice 3, plan F8) e2ee_send_receipts and
 *                      e2ee_confirm_receipts are each a table line: `.out`
 *                      while the bindings export no engine method for it
 *                      (`call` rejects invalid_argument{name}, which the
 *                      frontend reads as an unknown command), `.generic`
 *                      once they do (the cf28c8c xcframework does, so both
 *                      are generic). A lost or misspelt row is seen even
 *                      with the counts moved along with it
 *   G6-receipt-args    (Slice 3) each receipt arm is exactly its one engine
 *                      call with the pinned readers (RECEIPT_ARMS: camelCase
 *                      keys; `conversation`/`selfUserId` args.string, each
 *                      pointer args.optionalString of its OWN key, `resend`
 *                      args.bool), whitespace and comments aside: the two
 *                      pointers are both String?, so a swap compiles, and a
 *                      lenient reader, a default, a gate or a second
 *                      statement would change what the frontend's call means
 *   G6-call-case       runCallPlane's `switch name`, as G6-generic-case, with
 *                      exactly the 22 call names
 *   G6-call-binding    every call name maps to an E2eeEngine method, as
 *                      G6-generic-binding
 *   G6-call-arm        each call arm calls exactly its own engine method
 *   G6-plugin-engine-call an engine call in E2eePlugin.swift is either in a
 *                      generic or call arm or a gated call in its dedicated
 *                      method
 *   G6-fe-unlisted     every `e2ee_*` string literal in e2ee.ts is in the table
 *                      (as IN or explicitly `.out`)
 *   G6-fe-dynamic      every `this.#invoke(` names its command with a literal;
 *                      `#transport.invoke` only inside `#invoke`
 *   G6-fe-route        CapacitorTransport's `command === "e2ee_x"` routes agree
 *                      with the table: a dedicated name goes to its method
 *                      only; accept-true peer downgrade goes to
 *                      confirmPeerDowngradeAccept; no other name reaches an
 *                      iOS dedicated method; every dedicated method has an FE
 *                      caller and the FE calls no plugin method iOS lacks
 *                      except for `.out` names (those reject, fail closed)
 *                      and ANDROID_ONLY_PLUGIN_METHODS (textCapability,
 *                      protectedAttachmentUpload, protectedAttachmentFetch,
 *                      and Phase 4 R1's eight chunked transfers),
 *                      each only while its pinned Android-only guard holds
 * G7, threads and consent (all files under the Swift sources dir)
 *   G7-gated-case      no dedicated (confirm-gated) name is a case label
 *                      anywhere in E2eePlugin.swift
 *   G7-gated-call      wipe/downgrade/enableGroup/addGroupMember/markVerified/
 *                      acceptIdentityChange/callConfirmDowngrade/splitBegin on
 *                      an engine value only inside their own dedicated @objc
 *                      method, inside an
 *                      onDedicatedThread/runOnDedicatedThread closure;
 *                      confirmPeerDowngrade likewise in
 *                      confirmPeerDowngradeAccept, or in the generic arm when
 *                      its last argument is the literal `accept: false` and
 *                      the arm contains `optionalBool("accept")` and
 *                      `invalidArgument("accept")` (present, not ordered);
 *                      a `.wipe(`-style call on any receiver not known to be
 *                      a non-engine value fails
 *   G7-dedicated-thread every dedicated method hands off through
 *                      onDedicatedThread/runOnDedicatedThread, which reaches a
 *                      new `Thread`
 *   G7-generic-worker  runGeneric is called once, from an
 *                      `engineWorker.submit` closure (the NEAREST worker
 *                      closure around the call decides)
 *   G7-call-worker     runCallPlane likewise, from a `callWorker.submit`
 *                      closure; and E2eeRuntime declares `let callWorker =
 *                      WorkerPool(name: "gg.sloga.e2ee.call", threads: 1)`
 *                      once (its own serial queue, C-W2-2)
 *   G7-precondition    every function or closure body that calls a method on
 *                      an engine value starts with exactly
 *                      `dispatchPrecondition(condition: .notOnQueue(.main))`
 *   G7-confirm-precondition every `confirm` of a type conforming to
 *                      NativeConfirm starts with it too (one must exist)
 *   G7-engine-untracked an engine value in a shape this scan cannot follow
 *   G7-main-sync       the text `DispatchQueue.main.sync` nowhere under the
 *                      sources dir, any file, comments included (raw text,
 *                      whitespace-tolerant); in code also no `.main.asyncAndWait`,
 *                      `waitUntilDone: true` or `waitUntilFinished: true`
 * G8, unreachable from the webview
 *   G8a-export         the call/mls/rc/pinCallIdentities-shaped surface of the
 *                      bindings (functions and uniffi symbols) is exactly the
 *                      23 contract call-plane methods (CALL_EXPORTS), each
 *                      exported and each routed as the contract says (22
 *                      `.call`, callConfirmDowngrade `.dedicated`); any rc,
 *                      extra call or mls, or free `func_call_` symbol fails
 *   G8a-route          a call/mls/rc/pin-shaped table name is routed only as
 *                      the contract says: the 22 call-plane names `.call`,
 *                      e2ee_call_confirm_downgrade `.dedicated`, every other
 *                      one (rc_*, mls_group_kind, …) `.out` (phase 2 reversed
 *                      the W3 "all .out")
 *   G8a-unclassified   every exported E2eeEngine method is a generic or call
 *                      target, a gated method or a native-only method listed
 *                      here
 *   G8b-native-only    recovery* and backupTakePending* are named only in
 *                      RecoverySheet.swift, serveAttachmentForRender only in
 *                      AttachmentSchemeHandler.swift, attachmentCiphertext/
 *                      Store/ForExport/ExportName only in
 *                      AttachmentTransfer.swift; attachmentAttachBlob and
 *                      attachmentMarkUnavailable only in AttachmentTransfer.swift
 *                      and, in E2eePlugin.swift, their own generic arm; no
 *                      table name that maps to a native-only method is routed
 *   G8b-plugin-crossfile E2eePlugin.swift reaches RecoverySheet,
 *                      AttachmentTransfer and ChunkedSave only through the
 *                      listed members,
 *                      each from its listed method or arm
 *                      (RecoverySheet.takeOrphanedBundle only from the
 *                      e2ee_backup_refresh_if_due arm: it returns a ciphertext
 *                      bundle, not an engine value; RecoverySheet.
 *                      bundleWaitingHook only from `load`)
 *   G8b-event          exactly three page events. (1) "backupBundleWaiting" with
 *                      an EMPTY payload: `notifyListeners(` appears in
 *                      E2eePlugin.swift only in load, inside the `[weak self]
 *                      event, data in` closure handed to
 *                      backupBundleWaitingEmitter, forwarding exactly
 *                      `(event, data: data)`; inside that emitter every
 *                      mention of its `emit` parameter is exactly
 *                      `emit(Self.backupBundleWaitingEvent, [:])`; and
 *                      backupBundleWaitingEvent is that literal name (audit M2:
 *                      never the bundle, never an id). (2) "callKeysChanged":
 *                      emitted exactly once, from KeysChangedRelay.swift, in
 *                      the DispatchQueue.main.async closure inside the
 *                      `{ groupId, epoch in }` closure of `static let shared =
 *                      KeysChangedRelay …`, as exactly
 *                      `(KeysChangedRelay.event, data: ["group_id": groupId,
 *                      "epoch": epoch | NSNumber(value: epoch)])`; the name
 *                      is the constant, declared once as `static let event =
 *                      "callKeysChanged"`, and that literal appears nowhere
 *                      else. (3) "e2ee-messages-removed" (Slice 1, plan F6:
 *                      ids of rows the core removed): emitted exactly once,
 *                      from E2eePlugin's `private func emitMessagesRemoved(_
 *                      rows: [[String]])`, whose whole body is `if
 *                      rows.isEmpty { return }` then one
 *                      `DispatchQueue.main.async { [weak self] in
 *                      self?.notifyListeners(Self.messagesRemovedEvent,
 *                      data: ["removed": rows]) }`; messagesRemovedEvent is
 *                      declared once as `static let` of that literal, which
 *                      appears nowhere else; emitMessagesRemoved is called
 *                      exactly once in the sources, in `call`, as the
 *                      statement `self.emitMessagesRemoved(Self.removedRows(
 *                      name, json, E2eeCallArgs(call)))` right before `return
 *                      .json(json)` in the Self.settle closure inside
 *                      engineWorker.submit, after Self.runGeneric (after the
 *                      mux: G8b-return keeps a generic arm to its own engine
 *                      call); removedRows is called only there, and its
 *                      `switch name` labels exactly e2ee_decrypt,
 *                      e2ee_delete_for_everyone, e2ee_sweep and
 *                      e2ee_delete_messages, each once, with a default of
 *                      `return []` (`removed` in any other result lists
 *                      devices or user ids), and its only argument read is
 *                      `args.string("conversation")`, in the delete_messages
 *                      case. No other file calls notifyListeners (the app
 *                      lock plugin has no event: its page asks, see
 *                      G8e-applock-page);
 *                      triggerJSEvent and the other page-script channels
 *                      (evaluateJavaScript, callAsyncJavaScript, the bridge's
 *                      eval(js:) and evalWithPlugin) are not used anywhere
 *   G8b-relay-attach   the key push goes to the ONE registered E2ee plugin:
 *                      `KeysChangedRelay.attach` is named exactly once in the
 *                      sources, as `KeysChangedRelay.attach(x, bridge: b)` in
 *                      SlogaBridgeViewController.swift, where `x` is bound
 *                      once as `let x = E2eePlugin()` (the only E2eePlugin
 *                      construction in the sources), and the call follows
 *                      `b.registerPluginInstance(x)` directly (the same `b`:
 *                      the relay resolves its target through that bridge at
 *                      emit time), in the same guarded block; never in
 *                      E2eePlugin.swift (a second instance Capacitor creates
 *                      by class name runs load() and must not take the push;
 *                      W2 Stage 5 MINOR 3). The emit-time target lookup
 *                      `plugin(withName:)` appears only in the relay, as
 *                      `KeysChangedRelay.targetJsName`, declared once as the
 *                      same literal as E2eePlugin's jsName
 *   G8b-log            no logging in any Swift source (frame keys pass
 *                      through Swift): print, debugPrint, NSLog, NSLogv,
 *                      os_log, OSLog, os_signpost, dump, Logger, CAPLog,
 *                      fputs, standardError/standardOutput, stderr/stdout are
 *                      not named at all (a call, or a reference passed as a
 *                      function, a ternary arm included); only an argument
 *                      label right after `(` or `,` is exempt
 *   G8b-dynamic        no dispatch by name: no Selector type or
 *                      NSSelectorFromString, no `.perform(` or bare
 *                      `perform(#selector`, no key-value coding (a forKey/
 *                      forKeyPath/forUndefinedKey label on value/setValue/
 *                      mutable…Value, setValuesForKeys, dictionaryWithValues);
 *                      setValue( only as URLRequest's (_:forHTTPHeaderField:).
 *                      `#selector` (compile-checked target/action) stays
 *   G8c-plugin-final   E2eePlugin, SlogaCallAudioPlugin, PasskeyPlugin and
 *                      AppLockPlugin are
 *                      each declared `final` (never open) once in their own
 *                      file; no type inherits from any of them; none is
 *                      extended outside its own file
 *   G8b-reach          REACHABILITY over a call graph of every Swift function
 *                      under the sources dir (below). (a) From each root, the
 *                      only native-only methods reachable are its own:
 *                      backupCreate/backupRotate the create/rotate recovery
 *                      set, backupRestore the restore set, attachmentUpload
 *                      attachmentCiphertext, attachmentFetch attachmentStore,
 *                      the copy_image / save native arms attachmentForExport
 *                      (+ attachmentExportName for save), the scheme handler's
 *                      webView(_:start:) and the bridge view controller's
 *                      webViewConfiguration(for:) (it builds the handler)
 *                      serveAttachmentForRender; every other root, none. A
 *                      violation prints the path, root first. (b) The set of
 *                      ALL functions that can reach a native-only method, root
 *                      or not, equals the pinned NATIVE_ONLY_CALLERS list, so
 *                      a closure captured at setup and called later through a
 *                      variable (invisible to (a)) still has to be listed
 *   G8b-return         what a native path can hand back: copyImage returns
 *                      only "null", save only "true"/"false" (function-level
 *                      returns; both must exist); a generic arm's return
 *                      expression, once `engine.<own>(…)` and
 *                      `args.<reader>(…)` are cut out, holds nothing but
 *                      try/jsonQuote/map/literals or a pinned extra (the
 *                      refresh arm's `orphaned`, which must be bound only as
 *                      `if let orphaned = RecoverySheet.takeOrphanedBundle(
 *                      label: name)` and appear otherwise only as a bare
 *                      `return orphaned`); and inside any function
 *                      that can reach a native-only method, `E2eeReject(json:`,
 *                      `invalidArgument(` and `Failure(message:` (all three
 *                      reach the webview through rejectJson) take one plain
 *                      literal
 *   G8b-stash          (b) cannot see a closure parked in storage by a LISTED
 *                      caller. So (1) inside every NATIVE_ONLY_CALLERS
 *                      function, an assignment (`=`, `+=`) to anything but a
 *                      local let/var of that function has no `{`, no
 *                      function reference (a source function or engine
 *                      method named but not called, or an `f(a:b:)`
 *                      selector) and no local holding one on its right side
 *                      (an init may set its own type's listed property); and
 *                      (2) every function-typed stored property (`->`,
 *                      `@convention` or a function typealias in its type, or
 *                      an inferred/Any one initialized with a closure or a
 *                      function reference), initialized or not, is pinned in
 *                      STORED_CLOSURES, and no enum case has a function
 *                      payload
 *   G8b-frame-keys     callFrameKeys (frame-key material: the one key egress
 *                      to the webview) is named only in runCallPlane's
 *                      `case "e2ee_call_frame_keys"`, and in the call graph
 *                      the ONLY node that can reach a mention of it is that
 *                      arm (a helper, a stored closure, a second arm or a
 *                      second runCallPlane caller all fail)
 *   G8c-audio-plugin   the Capacitor plugin classes are exactly E2eePlugin,
 *                      SlogaCallAudioPlugin, PasskeyPlugin and
 *                      AppLockPlugin; the second
 *                      (CallAudioSession.swift)
 *                      is `@objc(SlogaCallAudioPlugin) … final class …:
 *                      CAPPlugin, CAPBridgedPlugin` (final, never open: a
 *                      subclass would escape this rule), jsName "SlogaCallAudio",
 *                      pluginMethods exactly the literal promise methods start
 *                      and stop, no other @objc member, and no name of the
 *                      E2EE core; it is armed then built once, in the
 *                      bridge view controller's guarded block with the E2ee
 *                      plugin
 *   G8d-passkey-plugin the passkey plugin (passkeys plan, Step 1), pinned as
 *                      the audio plugin is: PasskeyPlugin.swift declares
 *                      `@objc(PasskeyPlugin) … final class …: CAPPlugin,
 *                      CAPBridgedPlugin`, jsName "Passkey", pluginMethods
 *                      exactly the literal promise methods isAvailable,
 *                      create and get, no other @objc member, and no name of
 *                      the E2EE core; it is armed then built once as
 *                      `registerPluginInstance(PasskeyPlugin())` in the
 *                      block the E2ee plugin is registered in, and that
 *                      block is the `if` on the main-frame guard
 *                      (bridgeGuard / MainFrameBridgeGuard); `PasskeyPlugin
 *                      .self` appears nowhere (registerPluginType would
 *                      build it outside the guard)
 *   G8d-passkey-extensions sign-in passkeys never carry a WebAuthn extension
 *                      (plan rule R1): no identifier or string literal
 *                      containing `prf` or `largeBlob` in ANY native source
 *                      of the app (the WIDE scan: every .swift, .m, .mm and
 *                      .h under --app, default ios/App, outside Pods, build,
 *                      .build and DerivedData; the bindings and the test
 *                      target included; .m/.mm/.h are scanned as raw text,
 *                      comments too), except in R1_FIXTURE_FILES (the R1
 *                      unit tests, which feed those members in to prove they
 *                      change nothing); in PasskeyPlugin.swift and
 *                      PasskeyWire.swift (both must exist) nothing
 *                      containing `extension` but the Swift keyword, except
 *                      `"clientExtensionResults"`, written exactly once in
 *                      the sources, in PasskeyWire.swift, as
 *                      `"clientExtensionResults": [String: Any](),`;
 *                      AuthenticationServices and ASAuthorization* named
 *                      only in PasskeyPlugin.swift, over the same wide scan
 *                      (no allow-list: nothing else in the app uses them),
 *                      and in NO string literal of any file, that one
 *                      included (a class reached by its name)
 *   G8d-passkey-rp     the page-driven plugin serves ONE relying party
 *                      (plan rule R1: a passkey under any other relying
 *                      party must be out of the page's reach). Over the
 *                      wide scan: `signInRelyingParty` is declared exactly
 *                      once, in PasskeyWire.swift, as `static let
 *                      signInRelyingParty = "app.sloga.gg"` (a plain literal
 *                      and nothing after it, a direct member of
 *                      PasskeyWire); `relyingPartyIdentifier` is named
 *                      exactly once, in PasskeyPlugin.swift, as
 *                      `ASAuthorizationPlatformPublicKeyCredentialProvider(
 *                      relyingPartyIdentifier: PasskeyWire.signInRelyingParty)`
 *                      (never a variable, a literal or a parsed value), and
 *                      in no string literal; an ASAuthorization…Provider
 *                      type is named only there or as a `-> T {` return
 *                      type in that file (never `.init`, `.self`, a
 *                      typealias, or another provider class); the host of
 *                      the one `webcredentials:` entry in BOTH
 *                      ios/App/App/App.entitlements (`?mode=developer`
 *                      allowed) and AppRelease.entitlements (not allowed)
 *                      equals the constant; and PasskeyPlugin.swift and
 *                      PasskeyWire.swift hold no other host-shaped string
 *                      literal (`label(.label)*.tld` anywhere in it)
 *   G8d-passkey-dynamic PasskeyPlugin.swift and PasskeyWire.swift reach
 *                      nothing by name: no NSClassFromString,
 *                      NSSelectorFromString, NSProtocolFromString,
 *                      NSInvocation or Objective-C runtime function
 *                      (objc_/class_/object_/method_/sel_/protocol_/
 *                      property_/ivar_…), no setValue or setValuesForKeys
 *                      at all, no forKey/forKeyPath/forUndefinedKey label,
 *                      and no `perform(` (G8b-dynamic's two exemptions do
 *                      not apply to these files)
 *   G8e-applock-plugin the app lock plugin (app lock plan 6, iPhone wave),
 *                      pinned as the passkey plugin is: AppLockPlugin.swift
 *                      declares `@objc(AppLockPlugin) … final class …:
 *                      CAPPlugin, CAPBridgedPlugin`, jsName "AppLock",
 *                      pluginMethods exactly the literal promise methods
 *                      getState, enable, disable, authenticate, setTimeout,
 *                      setHideNotificationText, gateShown and reset, no
 *                      other @objc member, and no name of the E2EE core; it
 *                      is armed then built once as
 *                      `registerPluginInstance(AppLockPlugin())` in the
 *                      block the E2ee plugin is registered in, that block
 *                      is the `if` on the main-frame guard, and it is in
 *                      capacitorDidLoad; `AppLockPlugin.self` appears
 *                      nowhere
 *   G8e-applock-page   what that plugin can send to the page. No event and
 *                      no call kept open: notifyListeners, keepAlive,
 *                      saveCall/savedCall/releaseCall, addListener/
 *                      removeListener/removeAllListeners/hasListeners,
 *                      successHandler/errorHandler, unimplemented/
 *                      unavailable, bridge, webView and
 *                      WKWebView are named in none of AppLockPlugin.swift,
 *                      AppLockState.swift and AppLockPolicy.swift, and the
 *                      plugin overrides nothing (the page asks with
 *                      getState; the native cover stays up until gateShown,
 *                      so a late page shows nothing). Every `resolve(` is
 *                      `call.resolve(`, once in each of getState,
 *                      settleEnabled, authenticate, setTimeout, gateShown
 *                      and reset, with exactly the pinned inline dictionary:
 *                      getState `["enabled": state.isEnabled, "locked":
 *                      state.isLocked, "timeoutSec": state.timeoutSec,
 *                      "hideNotificationText": false, "deviceSecure":
 *                      state.isDeviceSecure, "autoDisabled":
 *                      state.consumeAutoDisabled()]` (six fields, booleans
 *                      and one integer, no default path), settleEnabled
 *                      `["enabled": AppLockState.shared.isEnabled]`,
 *                      authenticate `["unlocked": unlocked]` with `unlocked`
 *                      the one parameter of the closure handed to
 *                      `authenticate`, the other three no argument. The one
 *                      `call.reject(` is in the helper `reject(_ call:
 *                      CAPPluginCall, _ failure: Failure)`, as exactly
 *                      `(failure.rawValue, failure.rawValue)` (never an
 *                      error, whose text Capacitor would forward). Every
 *                      string literal of the file is a pinned name, result
 *                      key, argument key or reject code, none interpolated
 *   G8e-applock-state  what may touch the lock. AppLockState is named only
 *                      in AppLockState.swift; in the plugin as
 *                      `AppLockState.shared` (or `let state =` of it)
 *                      followed by isEnabled, isLocked, timeoutSec,
 *                      isDeviceSecure, consumeAutoDisabled, enable, disable,
 *                      authenticate, setTimeoutSec, gateShown or reset
 *                      (never start or pageStarted: a page cannot report a
 *                      page load); and in SlogaBridgeViewController.swift's
 *                      capacitorDidLoad as `AppLockState.shared.start()`,
 *                      written once, a statement of the function itself
 *                      before the guarded block (the cover depends on
 *                      neither the guard nor a plugin), and
 *                      `.pageStarted()`, at least once. isEnabled, isLocked
 *                      and isDeviceSecure are declared once in AppLockState
 *                      as `: Bool`, timeoutSec as `: Int`,
 *                      consumeAutoDisabled as `() -> Bool` and authenticate
 *                      with a `(Bool) -> Void` completion. In
 *                      AppLockState.swift `unlocked` is declared once as
 *                      `var unlocked = false`, assigned only `true` or
 *                      `false`, `true` only in promptSucceeded (a prompt
 *                      the user passed), never passed inout or mutated
 *                      through a member; the file names nothing of the E2EE
 *                      core. No completion is kept in these files. None of
 *                      their properties is in STORED_CLOSURES, so G8b-stash
 *                      fails any function-typed stored property or enum
 *                      payload there. G8b-stash cannot see a closure handed
 *                      to a notification center, which keeps it, so in the
 *                      three files a center is named only as `let center =
 *                      NotificationCenter.default` in AppLockState's
 *                      startImpl, `center` is used only as
 *                      `center.addObserver(`, addObserver is only that call
 *                      with exactly `(forName: UIApplication.<name>, object:
 *                      nil, queue: nil)`, <name> one of
 *                      willResignActiveNotification,
 *                      didEnterBackgroundNotification,
 *                      willEnterForegroundNotification and
 *                      didBecomeActiveNotification, each at most once, and
 *                      Notification / NSNotification (a name of the lock's
 *                      own) is named nowhere. startImpl is declared `func
 *                      startImpl() {`, so it is handed no completion to
 *                      capture. Other closures handed to SDK code (the
 *                      prompt's reply, the cover's button action, the cover
 *                      timer) are not pinned here
 *   G8c-ios-caps     one string literal names __slogaIosCaps (in
 *                      SlogaBridgeViewController.swift), decoded exactly
 *                      `Object.defineProperty(window,"__slogaIosCaps",{value:
 *                      Object.freeze({mediaE2EE:\(b)}),writable:false,
 *                      configurable:false,enumerable:false});` with ONE
 *                      interpolation, a literal bool (`let x = c ? "true" :
 *                      "false"`, c resolving, directly or through the one
 *                      Bool parameter of the function returning the literal,
 *                      to the Info.plist read `Bundle.main.object(
 *                      forInfoDictionaryKey: "SlogaMediaE2EE") as? String ==
 *                      "YES"`); one WKUserScript( in the sources, exactly
 *                      (source: <it>, injectionTime: .atDocumentStart,
 *                      forMainFrameOnly: true); one addUserScript( beside it;
 *                      slogaShell named nowhere. The script's location is not
 *                      pinned (Capacitor replaces webViewConfiguration's
 *                      userContentController, so it is added in
 *                      capacitorDidLoad)
 *   G8b-ffi            the sources never touch the raw FFI: no
 *                      acutest_e2ee_iosFFI (import or name), uniffi*,
 *                      ffi_acutest_*, RustCallStatus, rustCall*, RustBuffer,
 *                      ForeignBytes, FfiConverter*, @_silgen_name, @_cdecl,
 *                      dlsym/dlopen, and no string literal naming a uniffi /
 *                      ffi_acutest_ symbol
 * Phase 4 slice 4, chunked attachment downloads. "On" means the bindings
 * export all four fetch methods (FETCH_TARGETS); "off" means none (as the
 * bindings before the regeneration, and the fixture worlds of the tests).
 *   G6-fetch-route     on: e2ee_attachment_fetch_chunked,
 *                      e2ee_text_attachment_fetch_chunked and
 *                      e2ee_attachment_ack_flush are each a `.chunkedFetch`
 *                      line, e2ee_attachment_fetch_cancel a
 *                      `.chunkedFetchCancel` line, no other name is either,
 *                      and `static let chunkedFetchCount = 3` /
 *                      `chunkedFetchCancelCount = 1` match the lines. Off:
 *                      each of the four is absent or `.out`, and no line is
 *                      either route. Some but not all four exported fails.
 *                      The route names share no name with a function: the
 *                      G8b graph resolves `.x` by bare name
 *   G6-fetch-case      on: runFetch's `switch name` is exactly the three
 *                      `.chunkedFetch` names and runFetchCancel's the one
 *                      `.chunkedFetchCancel` name (as G6-generic-case)
 *   G6-fetch-binding   on: each fetch name's method (FETCH_TARGETS: the
 *                      channel fetch is channelAttachmentFetchChunked) is an
 *                      E2eeEngine export
 *   G6-fetch-arm       each fetch arm calls exactly its own engine method
 *   G6-fetch-args      each fetch arm is exactly its pinned text
 *                      (FETCH_ARMS, whitespace and comments aside): the
 *                      Tauri argument names, required strings, the progress
 *                      relay, and `allowDirect` read only by
 *                      `args.isTrue("allowDirect")`; isTrue's whole body is
 *                      pinned (true only for a JSON boolean true: absent,
 *                      null, 1 or "true" is false, never an error); runFetch
 *                      and runFetchCancel have their pinned heads; and the
 *                      literal "allowDirect" appears nowhere else but in the
 *                      two upload arms (G6-upload-args)
 *   G7-fetch-worker    on: runFetch is called once, from a
 *                      `fetchWorker.submit` closure, runFetchCancel once,
 *                      from a `fetchCancelWorker.submit` closure, and each
 *                      worker is declared once, in E2eePlugin, as `private
 *                      static let <w> = WorkerPool(name: "<q>", threads: 1)`
 *                      with its own queue name (gg.sloga.e2ee.fetch,
 *                      gg.sloga.e2ee.fetch-cancel): never the engine or call
 *                      worker
 *   G8b-pin            the autumn base pin (wave 3 audit M1, pin re-check
 *                      MINOR-4, wave 4 fold: pinned where the engine is
 *                      built, as Android does). The shipped code (the
 *                      SlogaE2ee sources, the App target and its ObjC;
 *                      not the test target, whose engines live on
 *                      temporary directories) builds E2eeEngine exactly
 *                      once, in E2eeRuntime.engine() of Support.swift, and
 *                      no type extends it. When the bindings export
 *                      pinAutumnBases: it is named exactly once in the
 *                      sources, directly in that function's body (no
 *                      closure or block), after the constructor and before
 *                      every `cached =` and `return` after it, and the
 *                      function's whole body is pinned (the value is
 *                      Info.plist SlogaAutumnOrigin, an empty list when it
 *                      is missing, the refusal ignored; a failed build pins
 *                      and caches nothing, so the first build that
 *                      succeeds pins). In the call graph no other node
 *                      names it, so it is reachable only through a
 *                      construction; no table line maps to it, it is no
 *                      plugin method, and no string literal of the sources
 *                      names it. No other file of the app names it (the
 *                      test target only inside a string literal, as an
 *                      unroutable name). Not exported: named nowhere
 *   G8b-progress-sink  every type conforming to AttachmentProgressSink is
 *                      the one pinned AttachmentProgressRelay of
 *                      E2eePlugin.swift, its whole text pinned (a weak
 *                      CAPPlugin, an init that stores it, and onProgress =
 *                      one DispatchQueue.main.async emit); no engine call
 *                      and no name of the engine, the runtime, a wipe, a
 *                      restore, the recovery sheet, the transfer code or a
 *                      wait appears in it (the core calls onProgress inside
 *                      the fetch, which holds the fetch slot a wipe or
 *                      restore waits for: one would deadlock); on, it exists
 *                      and is built exactly twice (R1: one per progress
 *                      route, .chunkedFetch and .chunkedSave), each as
 *                      `AttachmentProgressRelay(self)` in E2eePlugin.call;
 *                      its onProgress is a call-graph root
 *   G8b-event (4)      on: "e2ee-attachment-progress" is
 *                      E2eePlugin.attachmentProgressEvent, declared once as
 *                      `static let` of that literal, which appears nowhere
 *                      else; the one notifyListeners for it is the relay's
 *                      (pinned above) with exactly local_id, done, total and
 *                      phase. Off: the relay's notifyListeners is refused
 *                      like any other
 * Phase 4 renderer R1, receiving large files. The rules below are "on" with
 * the chunked fetch (the same bindings carry the save; the fixture worlds
 * of the tests have neither). Each fetch arm also reads `confirmed`, only
 * through `args.isTrue("confirmed")` (FETCH_ARMS; the literal "confirmed"
 * appears nowhere else, not even in the upload arms).
 *   G6-save-route      on: e2ee_attachment_save_chunked is the one
 *                      `.chunkedSave` line and e2ee_network_metered the one
 *                      `.networkMetered` line, `static let chunkedSaveCount
 *                      = 1` / `networkMeteredCount = 1` match; off: neither
 *                      route has a line
 *   G6-save-case       on: runSave's `switch name` is exactly the
 *                      `.chunkedSave` name (as G6-generic-case)
 *   G6-save-args       on: runSave is declared `static func runSave(_ name:
 *                      String, _ args: E2eeCallArgs, _ progress:
 *                      AttachmentProgressRelay) throws -> String` and its arm
 *                      is exactly SAVE_ARM (the ids only, through
 *                      ChunkedSave.saveChunked, the answer
 *                      JSON-quoted); the `.networkMetered` arm of `call` is
 *                      exactly METERED_ARM (NetworkMeter's bool as bare
 *                      JSON, no engine)
 *   G7-save-worker     on: runSave is called once, from a fetchWorker.submit
 *                      closure (the engine runs one transfer at a time; never
 *                      the engine or call worker, never main)
 *   The three save methods (attachmentSaveName, attachmentSaveLocalId,
 *   attachmentSaveToDir) are NATIVE_ONLY, named only in
 *   ChunkedSave.swift, and reachable only from runSave's arm (G8b-reach,
 *   ROOT_MAY_REACH); ChunkedSave.saveChunked may return only "saved"
 *   or "dismissed" (G8b-return, FIXED_RESOLVES), never the path the engine
 *   answers. The progress relay is built twice in E2eePlugin.call: once for
 *   the `.chunkedFetch` route and once for `.chunkedSave`.
 *   G8b-save-order     on: ChunkedSave.saveChunked runs SAVE_ORDER, each
 *                      step exactly once (its key call named once in the
 *                      body) and in that order: the consent guard, the
 *                      folder picker, the background task, the folder's
 *                      security scope, the pending-save record, the
 *                      coordinated write and the engine write inside it.
 *                      The background task is built nowhere else, and
 *                      begins only in ChunkedSaveTask's init (wave 3 audit
 *                      MINOR-5/6: no write before the consent and the
 *                      picker, no background time spent on a dialog)
 *   G8b-save-sweep     on: PendingSaves.removeLeftovers removes only
 *                      regular files named like a save temp (SAVE_SWEEP_LOOP,
 *                      the name filter and the regular-file guard), and
 *                      ChunkedSave.swift removes a file nowhere else
 * Phase 4 send side, sending large files. "On" means the bindings export all
 * seventeen methods (UPLOAD_TARGETS); "off" means none (the bindings before
 * the regeneration). Some but not all exported fails (G6-upload-binding).
 *   G6-upload-route    on: the eleven LARGE_SEND names are `.largeSend`
 *                      lines, the two ENGINE_UPLOAD names `.engineUpload`,
 *                      the cancel `.engineUploadCancel` and the three
 *                      UPLOAD_UPKEEP names `.uploadUpkeep`; no other name is
 *                      any of them; each `static let <route>Count` matches
 *                      its lines and the contract. Off: each of the 17 is
 *                      absent or `.out` and no line has any of the four routes
 *   G6-upload-case     on: each route's mux (runLargeSend, runUpload,
 *                      runUploadCancel, runUploadUpkeep) switches on exactly
 *                      its route's names (as G6-generic-case)
 *   G6-upload-binding  on: each name's method (UPLOAD_TARGETS: the channel
 *                      twins are channelAttachment*) is an E2eeEngine export
 *   G6-upload-arm      each arm calls exactly its own engine method
 *   G6-upload-args     each arm is exactly its pinned text (UPLOAD_ARMS): the
 *                      Tauri argument names, required strings, total/offset
 *                      through args.byteCount and sizes through
 *                      args.byteCounts (Int64, negatives refused, then
 *                      UInt64), a push's bytes only through
 *                      args.pushBody("plaintextBase64") with our copy zeroed,
 *                      the uploads' `allowDirect` read only by
 *                      `args.isTrue("allowDirect")`, never a literal (the
 *                      page asks, the server decides), inside an UploadTask
 *                      begun after the strings are read and ended by `defer`.
 *                      The muxes have their pinned heads; pushBody,
 *                      maxPushBase64, byteCount, byteCounts and sizeEntry of
 *                      E2eeCallArgs are pinned whole (READERS: the base64
 *                      length is checked before anything is decoded); and
 *                      the `.largeSend` arm of E2eePlugin.call is exactly
 *                      LARGE_SEND_CALL_ARM (a bounded submit, transfer_busy
 *                      when it is refused) with largeSendWaiting pinned
 *   G7-upload-worker   on: each mux is called once, from its own worker's
 *                      submit closure, and each worker is declared once, in
 *                      E2eePlugin, as `private static let <w> =
 *                      WorkerPool(name: "<q>", threads: 1)` with its own
 *                      queue name: never the engine, call or fetch worker
 *   G8b-upload-task    on: UploadTask (Support.swift) is pinned whole
 *                      (UPLOAD_TASK: its expiry hands the engine's upload
 *                      cancel to a thread of its own, waits at most 2 s for
 *                      the upload to return and ends the task; the task ends
 *                      once) and is built only in the two runUpload arms
 *   G8b-progress-sink  on: the relay is built a third time, for
 *                      `.engineUpload` (an upload's onProgress runs inside the
 *                      upload, which holds the upload slot a wipe waits for)
 *
 * The G8b call graph (conservative: it may report a path that cannot run,
 * it must not miss one that can):
 *   - nodes: every func/init/subscript/computed property (closures and
 *     accessors belong to their enclosing function; nested funcs are their
 *     own nodes), every stored-property initializer outside a function (one
 *     node per property, reached by naming the property), and one node per
 *     runGeneric / runCallPlane / nativeJob arm;
 *   - edges: EVERY mention of a function or property name counts, called or
 *     not (a function passed as a value, a #selector, a default argument),
 *     except a declaration or an argument label. `T(` and `T.init` reach T's
 *     inits. Resolution: `self.`/`Self.`/bare → the current type's (any
 *     extension) and free functions of that name; `T.` for a type of these
 *     sources → T's; `super.` → the superclass only when it is declared here
 *     (today every superclass is an SDK class); anything else (an unknown
 *     receiver, an implicit `.member`, or a resolution that finds nothing) →
 *     EVERY function of that name;
 *   - a sink is any mention of a native-only method's name in a node;
 *   - roots: the plugin's `call` (its runGeneric/runCallPlane/nativeJob
 *     calls are replaced by the arms, each its own root), every arm, every
 *     `@objc func m(_: CAPPluginCall)` of ANY file (the dedicated methods,
 *     SlogaCallAudio's start/stop), every func named webView or
 *     userContentController, every `override` func of a type inheriting from
 *     a CAP* class, and the `confirm` of a NativeConfirm type, the
 *     `keysChanged` of a NativeKeysChanged type and the `onProgress` of an
 *     AttachmentProgressSink type (core calls all three mid-command).
 *   Limits: a call through a value whose name is not a function or property
 *   of these sources (a closure parameter or a stored property with no
 *   initializer) adds no edge; (b) is what still catches the code that made
 *   the value when it is not a listed caller, and G8b-stash when it is.
 *   Not covered: a native-only RESULT (data, not a closure) written by a
 *   listed caller into storage another path reads; a closure handed as an
 *   ARGUMENT to a setter or method that stores it in an allowlisted
 *   property (G8b-stash looks at `=` / `+=` only). Dispatch from SDK code into our overrides (UIKit lifecycle,
 *   KVO/NotificationCenter blocks) is not followed beyond the code that
 *   registers it; such code is a root only by the rules above. Errors thrown
 *   by the engine itself pass through rejectJson (the core's scrubbed JSON).
 *
 * What "calls a method on an engine value" means (G7-precondition, G7-gated-call):
 *   - engine TYPES: E2eeEngine, E2eeEngineProtocol and any typealias of them;
 *   - engine FACTORIES: any `func f(...) -> E2eeEngine` (E2eeRuntime.engine,
 *     RecoverySheet.currentEngine) and any name declared with a function type
 *     returning one (`provider: (() throws -> E2eeEngine)?`);
 *   - engine NAMES: any identifier declared with an engine type (parameters,
 *     properties), or bound by `let`/`var`/`if let`/`guard let` to a factory
 *     call, a constructor call or another engine name (to a fixpoint);
 *   - an engine CALL is `<name>.member`, `<factory>(...).member` or
 *     `E2eeEngine(...)` (member reads count too, so `let f = engine.wipe`
 *     is caught). Names are pooled across all source files and are not
 *     scoped, which over-approximates: a same-named non-engine value is
 *     treated as an engine and must carry the precondition too.
 *   Limits (each one fails closed where it can): an engine passed in an
 *   argument tuple, array, dictionary, generic or function-type parameter,
 *   cast with `as`/`is`, or extended/subclassed is reported as
 *   G7-engine-untracked instead of followed. Not seen at all: an engine
 *   reached through a subscript or a key path, a tuple destructuring bind, a
 *   reassignment of a variable not declared with an engine type, or Objective-C
 *   dynamic dispatch. Only the first `func onDedicatedThread` of
 *   E2eePlugin.swift and the `runOnDedicatedThread` of Support.swift are
 *   checked to start a thread; a same-named helper elsewhere is trusted by
 *   name. The scan is lexical, not a type checker.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// --------------------------------------------------------------- contract

const PRECONDITION = "dispatchPrecondition(condition: .notOnQueue(.main))";

/** §5 IN column on the generic `call` mux (W3 contract, Plugin bridge). */
const GENERIC = [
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
  // Slice 1 (encrypted delete and timed disappearing, plan F8).
  "e2ee_encrypt_with",
  "e2ee_encrypt_group_with",
  "e2ee_delete_messages",
  "e2ee_delete_for_everyone",
  "e2ee_sweep",
  "e2ee_newest_message",
  // Slice 3 (encrypted message status, plan F8).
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
/** The two sends with a REQUIRED `options` object (G6-timed-options). */
const TIMED_SENDS = ["e2ee_encrypt_with", "e2ee_encrypt_group_with"];
/** Slice 3's receipt commands (G6-receipt-route). */
const RECEIPT_COMMANDS = ["e2ee_send_receipts", "e2ee_confirm_receipts"];
/**
 * Each receipt arm's whole body, whitespace and comments dropped
 * (G6-receipt-args). The keys are the Android arm's: camelCase, a pointer
 * a string or absent/null, `resend` a required JSON boolean.
 */
const RECEIPT_ARMS = {
  e2ee_send_receipts:
    'returntryengine.sendReceipts(conversation:args.string("conversation"),selfUserId:args.string("selfUserId"),deliveredTo:args.optionalString("deliveredTo"),openedTo:args.optionalString("openedTo"),resend:args.bool("resend"))',
  e2ee_confirm_receipts:
    'returntryengine.confirmReceipts(conversation:args.string("conversation"),deliveredTo:args.optionalString("deliveredTo"),openedTo:args.optionalString("openedTo"))',
};
const NATIVE = ["e2ee_attachment_copy_image", "e2ee_attachment_save"];
/**
 * The MLS call plane on the `call` mux, run on the CALL worker by
 * runCallPlane (phase 2 C-W2-3): each name → the engine method of the same
 * camelCased name.
 */
const CALL = [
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
/** FE command → its dedicated plugin method. */
const DEDICATED = {
  e2ee_wipe: "wipe",
  e2ee_downgrade: "downgrade",
  e2ee_enable_group: "enableGroup",
  e2ee_add_group_member: "addGroupMember",
  e2ee_mark_verified: "markVerified",
  e2ee_accept_identity_change: "acceptIdentityChange",
  e2ee_call_confirm_downgrade: "callConfirmDowngrade",
  e2ee_split_begin: "splitBegin",
};
/** The plugin's dedicated methods, in contract order (`call` excluded). */
const DEDICATED_METHODS = [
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
const COUNTS = { generic: 47, native: 2, call: 22, dedicated: 8, out: 49 };
/** Every route of the table, in the order the counts are reported. */
const ROUTES = ["generic", "native", "call", "dedicated", "out"];

/**
 * Phase 4 slice 4: the chunked download commands → the E2eeEngine method
 * each arm must call. The channel fetch's method is
 * channelAttachmentFetchChunked, so these are pinned here rather than
 * derived from the name. Routed only while the bindings export all four.
 */
const FETCH = {
  e2ee_attachment_fetch_chunked: "attachmentFetchChunked",
  e2ee_text_attachment_fetch_chunked: "channelAttachmentFetchChunked",
  e2ee_attachment_ack_flush: "attachmentAckFlush",
};
const FETCH_CANCEL = {
  e2ee_attachment_fetch_cancel: "attachmentFetchCancel",
};
const FETCH_TARGETS = { ...FETCH, ...FETCH_CANCEL };
/** The two fetch routes: table route → its mux, worker and count pin. */
const FETCH_ROUTES = {
  chunkedFetch: {
    names: FETCH,
    count: 3,
    fn: "runFetch",
    worker: "fetchWorker",
    queue: "gg.sloga.e2ee.fetch",
    head: "funcrunFetch(_name:String,_args:E2eeCallArgs,_progress:AttachmentProgressRelay)throws->String",
    caseRule: "G6-fetch-case",
  },
  chunkedFetchCancel: {
    names: FETCH_CANCEL,
    count: 1,
    fn: "runFetchCancel",
    worker: "fetchCancelWorker",
    queue: "gg.sloga.e2ee.fetch-cancel",
    head: "funcrunFetchCancel(_name:String,_args:E2eeCallArgs)throws->String",
    caseRule: "G6-fetch-case",
  },
};
/**
 * Each fetch arm's whole body, whitespace and comments dropped
 * (G6-fetch-args): the Tauri argument names, each id, the base and the
 * token a required string, `allowDirect` only through isTrue, the relay.
 */
const FETCH_ARMS = {
  e2ee_attachment_fetch_chunked:
    'returntryjsonQuote(engine.attachmentFetchChunked(localId:args.string("localId"),autumnBase:args.string("autumnBase"),sessionToken:args.string("sessionToken"),allowDirect:args.isTrue("allowDirect"),confirmed:args.isTrue("confirmed"),progress:progress))',
  e2ee_text_attachment_fetch_chunked:
    'returntryjsonQuote(engine.channelAttachmentFetchChunked(channelId:args.string("channelId"),localId:args.string("localId"),autumnBase:args.string("autumnBase"),sessionToken:args.string("sessionToken"),allowDirect:args.isTrue("allowDirect"),confirmed:args.isTrue("confirmed"),progress:progress))',
  e2ee_attachment_ack_flush:
    'tryengine.attachmentAckFlush(autumnBase:args.string("autumnBase"),sessionToken:args.string("sessionToken"))return"null"',
  e2ee_attachment_fetch_cancel:
    'tryengine.attachmentFetchCancel(localId:args.string("localId"))return"null"',
};
/**
 * The one lenient reader (mutation 19: `allowDirect` absent → false; R1:
 * `confirmed` the same, so only a JSON `true` is the user's tap). The uploads
 * read `allowDirect` with it too.
 */
const IS_TRUE = {
  name: "isTrue",
  keys: ["allowDirect", "confirmed"],
  head: "funcisTrue(_key:String)->Bool",
  body: "{guardletnumber=value(key)as?NSNumber,CFGetTypeID(number)==CFBooleanGetTypeID()else{returnfalse}returnnumber.boolValue}",
};
/**
 * Phase 4 renderer R1: the streamed save and the metered query, each a
 * table route of its own, on while the chunked fetch is.
 */
const SAVE_ROUTES = {
  chunkedSave: { names: ["e2ee_attachment_save_chunked"], count: 1 },
  networkMetered: { names: ["e2ee_network_metered"], count: 1 },
};
/** The save mux: on the fetch worker, its head pinned. */
const SAVE = {
  fn: "runSave",
  worker: "fetchWorker",
  head: "funcrunSave(_name:String,_args:E2eeCallArgs,_progress:AttachmentProgressRelay)throws->String",
};
/**
 * runSave's one arm, whitespace and comments dropped (G6-save-args): the
 * Tauri argument names, ids only, the relay, the answer JSON-quoted.
 */
const SAVE_ARM = {
  e2ee_attachment_save_chunked:
    'returntryjsonQuote(ChunkedSave.saveChunked(messageId:args.string("messageId"),idx:args.uint32("idx"),progress:progress))',
};
/**
 * G8b-save-order: saveChunked's steps, whitespace and comments dropped.
 * Each `key` is named exactly once in the body, each `text` found exactly
 * once, and the texts appear in this order.
 */
const SAVE_ORDER = [
  {
    step: "the consent guard",
    key: "NativeConfirmPresenter.shared.confirm(",
    text: 'guard!session.outcome.isSettled,tryNativeConfirmPresenter.shared.confirm(req:consent(named:name)),!session.outcome.isSettledelse{return"dismissed"}',
  },
  {
    step: "the folder picker",
    key: "pickSaveFolder(",
    text: 'guardletfolder=trypickSaveFolder(session)else{return"dismissed"}',
  },
  {
    step: "the background task",
    key: "ChunkedSaveTask(",
    text: "lettask=ChunkedSaveTask(cancelling:localId)defer{task.end()}",
  },
  {
    step: "the folder's security scope",
    key: "startAccessingSecurityScopedResource(",
    text: "letscoped=folder.startAccessingSecurityScopedResource()defer{ifscoped{folder.stopAccessingSecurityScopedResource()}}",
  },
  {
    step: "the pending-save record",
    key: "PendingSaves.add(",
    text: "guardletrecord=PendingSaves.add(folder)else{throwsaveWriteFailed}defer{PendingSaves.remove(record)}",
  },
  {
    step: "the coordinated write",
    key: ".coordinate(",
    text: "coordinator.coordinate(writingItemAt:folder,options:.forMerging,error:&coordinationError){directoryin",
  },
  {
    step: "the engine write",
    key: "attachmentSaveToDir(",
    text: "_=tryengine.attachmentSaveToDir(messageId:messageId,idx:idx,dir:directory.path,progress:progress)",
  },
];
/**
 * G8b-save-sweep: removeLeftovers' loop, whitespace and comments dropped:
 * a save temp's name, then a regular file (not a directory, not a symlink),
 * and only then a removal.
 */
const SAVE_SWEEP_LOOP =
  "fornameinnameswhereisSaveTemp(name){letitem=directory.appendingPathComponent(name,isDirectory:false)if(try?item.resourceValues(forKeys:[.isRegularFileKey]))?.isRegularFile==true{try?fileManager.removeItem(at:item)}}";
/** The `.networkMetered` arm of E2eePlugin.call (G6-save-args). */
const METERED_ARM =
  'call.resolve(["json":NetworkMeter.shared.isMetered()?"true":"false"])';
/** G8b-pin: the autumn base pin, set once where the engine is built. */
const PIN = {
  method: "pinAutumnBases",
  /** The one construction site of the app's engine, and of the pin. */
  file: "Support.swift",
  type: "E2eeRuntime",
  fn: "engine",
  home: "E2eeRuntime.engine()",
  /**
   * Its whole body: build, pin with the Info.plist value (an empty list
   * when it is missing, the refusal ignored), and only then store and
   * return. A failed build pins and caches nothing.
   */
  body:
    "{dispatchPrecondition(condition:.notOnQueue(.main))lock.lock()defer{lock.unlock()}" +
    "ifletengine=cached{returnengine}" +
    "letdirectory=tryE2eeStore.prepareStoreDirectory()" +
    "letengine=tryE2eeEngine(storeDir:directory.path,confirm:NativeConfirmPresenter.shared,keysChanged:KeysChangedRelay.shared)" +
    'letorigin=Bundle.main.object(forInfoDictionaryKey:"SlogaAutumnOrigin")as?String??""' +
    "_=try?engine.pinAutumnBases(bases:origin.isEmpty?[]:[origin])" +
    "cached=enginereturnengine}",
};
/** A construction (or `.init`) of the generated engine class. */
const ENGINE_CTOR = /\bE2eeEngine\s*(?:\.\s*init\s*)?\(/g;
/** G8b-progress-sink and G8b-event (4): the download progress relay. */
const PROGRESS = {
  protocol: "AttachmentProgressSink",
  type: "AttachmentProgressRelay",
  file: "E2eePlugin.swift",
  event: "e2ee-attachment-progress",
  constant: "attachmentProgressEvent",
  /** The whole type, from `class` to its closing brace. */
  text:
    "classAttachmentProgressRelay:AttachmentProgressSink,@uncheckedSendable{" +
    "privateweakvarplugin:CAPPlugin?" +
    "init(_plugin:CAPPlugin){self.plugin=plugin}" +
    "funconProgress(localId:String,done:UInt64,total:UInt64,phase:String)throws{" +
    "DispatchQueue.main.async{self.plugin?.notifyListeners(E2eePlugin.attachmentProgressEvent," +
    'data:["local_id":localId,"done":NSNumber(value:done),"total":NSNumber(value:total),"phase":phase])}}}',
  /** Its construction, in E2eePlugin.call, once per progress route. */
  build: "AttachmentProgressRelay(self)",
  builds: 2,
  /**
   * Names a sink may not mention: it runs inside the fetch, which holds the
   * fetch slot a wipe or restore waits for, so it never reaches the engine,
   * a wipe, a restore or anything that waits.
   */
  forbidden:
    /\b(?:E2eeEngine|E2eeEngineProtocol|E2eeRuntime|engine|wipe\w*|restore\w*|recovery\w*|RecoverySheet|AttachmentTransfer|ChunkedSave|NativeConfirmPresenter|KeysChangedRelay|settle|submit|sync|asyncAndWait|wait|DispatchSemaphore|DispatchGroup|NSCondition|NSLock|Thread|sleep|usleep)\b/g,
};

/**
 * Phase 4 send side: the large-send and upload commands → the E2eeEngine
 * method each arm must call. The channel twins' methods are
 * channelAttachment*, so these are pinned here rather than derived from
 * the name. Routed only while the bindings export all seventeen.
 */
const LARGE_SEND = {
  e2ee_attachment_stream_begin: "attachmentStreamBegin",
  e2ee_attachment_stream_push: "attachmentStreamPush",
  e2ee_attachment_stream_finish: "attachmentStreamFinish",
  e2ee_attachment_stream_abort: "attachmentStreamAbort",
  e2ee_text_attachment_stream_begin: "channelAttachmentStreamBegin",
  e2ee_text_attachment_stream_push: "channelAttachmentStreamPush",
  e2ee_text_attachment_stream_finish: "channelAttachmentStreamFinish",
  e2ee_text_attachment_stream_abort: "channelAttachmentStreamAbort",
  e2ee_attachment_send_check: "attachmentSendCheck",
  e2ee_attachment_send_precheck: "attachmentSendPrecheck",
  e2ee_attachment_uploads_pending: "attachmentUploadsPending",
};
const ENGINE_UPLOAD = {
  e2ee_attachment_upload: "attachmentUpload",
  e2ee_text_attachment_upload: "channelAttachmentUpload",
};
const ENGINE_UPLOAD_CANCEL = {
  e2ee_attachment_upload_cancel: "attachmentUploadCancel",
};
const UPLOAD_UPKEEP = {
  e2ee_attachment_upload_discard: "attachmentUploadDiscard",
  e2ee_attachment_upload_limits: "attachmentUploadLimits",
  e2ee_attachment_owed_flush: "attachmentOwedFlush",
};
const UPLOAD_TARGETS = {
  ...LARGE_SEND,
  ...ENGINE_UPLOAD,
  ...ENGINE_UPLOAD_CANCEL,
  ...UPLOAD_UPKEEP,
};
/** The four send routes: table route → its mux, worker and count pin. */
const UPLOAD_ROUTES = {
  largeSend: {
    names: LARGE_SEND,
    count: 11,
    fn: "runLargeSend",
    worker: "largeSendWorker",
    queue: "gg.sloga.e2ee.large-send",
    head: "funcrunLargeSend(_name:String,_args:E2eeCallArgs)throws->String",
  },
  engineUpload: {
    names: ENGINE_UPLOAD,
    count: 2,
    fn: "runUpload",
    worker: "uploadWorker",
    queue: "gg.sloga.e2ee.upload",
    head: "funcrunUpload(_name:String,_args:E2eeCallArgs,_progress:AttachmentProgressRelay)throws->String",
  },
  engineUploadCancel: {
    names: ENGINE_UPLOAD_CANCEL,
    count: 1,
    fn: "runUploadCancel",
    worker: "uploadCancelWorker",
    queue: "gg.sloga.e2ee.upload-cancel",
    head: "funcrunUploadCancel(_name:String,_args:E2eeCallArgs)throws->String",
  },
  uploadUpkeep: {
    names: UPLOAD_UPKEEP,
    count: 3,
    fn: "runUploadUpkeep",
    worker: "uploadUpkeepWorker",
    queue: "gg.sloga.e2ee.upload-upkeep",
    head: "funcrunUploadUpkeep(_name:String,_args:E2eeCallArgs)throws->String",
  },
};
/**
 * Each send arm's whole body, whitespace and comments dropped
 * (G6-upload-args): the Tauri argument names, ids, the base and the token
 * required strings, sizes through byteCount/byteCounts, a push's bytes
 * through pushBody (zeroed after), and each upload with `allowDirect` only
 * through isTrue, inside its own UploadTask (true only asks for a direct
 * upload; the server decides).
 */
const UPLOAD_ARMS = {
  e2ee_attachment_stream_begin:
    'returntryjsonQuote(engine.attachmentStreamBegin(peerUserId:args.string("peerUserId"),name:args.string("name"),mime:args.string("mime"),total:args.byteCount("total")))',
  e2ee_attachment_stream_push:
    'letlocalId=tryargs.string("localId")letoffset=tryargs.byteCount("offset")varplaintext=tryargs.pushBody("plaintextBase64")defer{zeroize(&plaintext)}tryengine.attachmentStreamPush(localId:localId,offset:offset,bytes:plaintext)return"null"',
  e2ee_attachment_stream_finish:
    'returntryengine.attachmentStreamFinish(localId:args.string("localId"))',
  e2ee_attachment_stream_abort:
    'tryengine.attachmentStreamAbort(localId:args.string("localId"))return"null"',
  e2ee_text_attachment_stream_begin:
    'returntryjsonQuote(engine.channelAttachmentStreamBegin(channelId:args.string("channelId"),name:args.string("name"),mime:args.string("mime"),total:args.byteCount("total")))',
  e2ee_text_attachment_stream_push:
    'letchannelId=tryargs.string("channelId")letlocalId=tryargs.string("localId")letoffset=tryargs.byteCount("offset")varplaintext=tryargs.pushBody("plaintextBase64")defer{zeroize(&plaintext)}tryengine.channelAttachmentStreamPush(channelId:channelId,localId:localId,offset:offset,bytes:plaintext)return"null"',
  e2ee_text_attachment_stream_finish:
    'returntryengine.channelAttachmentStreamFinish(channelId:args.string("channelId"),localId:args.string("localId"))',
  e2ee_text_attachment_stream_abort:
    'tryengine.channelAttachmentStreamAbort(channelId:args.string("channelId"),localId:args.string("localId"))return"null"',
  e2ee_attachment_send_check:
    'tryengine.attachmentSendCheck(selfUserId:args.string("selfUserId"),localIds:args.strings("localIds"),conversation:args.string("conversation"))return"null"',
  e2ee_attachment_send_precheck:
    'tryengine.attachmentSendPrecheck(selfUserId:args.string("selfUserId"),conversation:args.string("conversation"),sizes:args.byteCounts("sizes"))return"null"',
  e2ee_attachment_uploads_pending: "returntryengine.attachmentUploadsPending()",
  e2ee_attachment_upload:
    'letselfUserId=tryargs.string("selfUserId")letlocalId=tryargs.string("localId")letautumnBase=tryargs.string("autumnBase")letsessionToken=tryargs.string("sessionToken")lettask=UploadTask(cancelling:localId)defer{task.end()}returntryjsonQuote(engine.attachmentUpload(selfUserId:selfUserId,localId:localId,autumnBase:autumnBase,sessionToken:sessionToken,allowDirect:args.isTrue("allowDirect"),progress:progress))',
  e2ee_text_attachment_upload:
    'letselfUserId=tryargs.string("selfUserId")letchannelId=tryargs.string("channelId")letlocalId=tryargs.string("localId")letautumnBase=tryargs.string("autumnBase")letsessionToken=tryargs.string("sessionToken")lettask=UploadTask(cancelling:localId)defer{task.end()}returntryjsonQuote(engine.channelAttachmentUpload(selfUserId:selfUserId,channelId:channelId,localId:localId,autumnBase:autumnBase,sessionToken:sessionToken,allowDirect:args.isTrue("allowDirect"),progress:progress))',
  e2ee_attachment_upload_cancel:
    'tryengine.attachmentUploadCancel(localId:args.string("localId"))return"null"',
  e2ee_attachment_upload_discard:
    'tryengine.attachmentUploadDiscard(channelId:args.optionalString("channelId"),localId:args.string("localId"),autumnBase:args.string("autumnBase"),sessionToken:args.string("sessionToken"))return"null"',
  e2ee_attachment_upload_limits:
    'returntryString(engine.attachmentUploadLimits(autumnBase:args.string("autumnBase"),sessionToken:args.string("sessionToken")))',
  e2ee_attachment_owed_flush:
    'returntryString(engine.attachmentOwedFlush(autumnBase:args.string("autumnBase"),sessionToken:args.string("sessionToken")))',
};
/**
 * The readers of E2eeCallArgs the send arms use, each pinned whole (head
 * and body, whitespace and comments dropped): pushBody checks the base64
 * LENGTH before anything is decoded (at most 1,398,104
 * characters, 1 MiB of plaintext); byteCount and byteCounts read 64-bit
 * sizes as an Int64, refuse a negative, then give a UInt64.
 */
const READERS = [
  {
    name: "pushBody",
    text:
      "funcpushBody(_key:String)throws->Data{lettext=trystring(key)" +
      "guardtext.utf8.count<=Self.maxPushBase64else{throwinvalid(key)}" +
      "guardletdata=Data(base64Encoded:text)else{throwinvalid(key)}returndata}",
  },
  {
    name: "byteCount",
    text:
      "funcbyteCount(_key:String)throws->UInt64{letsigned=tryint64(key)" +
      "guardsigned>=0else{throwinvalid(key)}returnUInt64(signed)}",
  },
  {
    name: "byteCounts",
    text:
      "funcbyteCounts(_key:String)throws->[UInt64]{guardletraw=value(key)else{throwinvalid(key)}" +
      "guardletitems=rawas?[Any]else{throwinvalid(key)}" +
      "varcounts:[UInt64]=[]counts.reserveCapacity(items.count)" +
      "foriteminitems{guardletcount=Self.sizeEntry(item)else{throwinvalid(key)}counts.append(count)}returncounts}",
  },
  {
    name: "sizeEntry",
    text:
      "funcsizeEntry(_item:Any)->UInt64?{guardletnumber=itemas?NSNumber,CFGetTypeID(number)!=CFBooleanGetTypeID()else{returnnil}" +
      "letsigned:Int64?switchString(cString:number.objCType){" +
      'case"c","s","i","l","q":signed=number.int64Value' +
      'case"C","S","I","L","Q":signed=Int64(exactly:number.uint64Value)' +
      'case"f","d":signed=Int64(exactly:number.doubleValue)' +
      "default:signed=nil}" +
      "guardletentry=signed,entry>=0else{returnnil}returnUInt64(entry)}",
  },
];
/** What each send mux runs before its `switch name`. */
const UPLOAD_PROLOGUE =
  "dispatchPrecondition(condition:.notOnQueue(.main))letengine=tryE2eeRuntime.shared.engine()";
/** The push cap, declared once in E2eeCallArgs. */
const MAX_PUSH_BASE64 = "staticletmaxPushBase64=1_398_104";
/**
 * The `.largeSend` arm of E2eePlugin.call (G6-upload-args): a BOUNDED
 * submit, the call refused transfer_busy when the worker is full, so a page
 * that does not await its pushes cannot pile file bytes up natively.
 */
const LARGE_SEND_CALL_ARM =
  "letqueued=Self.largeSendWorker.submit(waitingAtMost:Self.largeSendWaiting){" +
  "dispatchPrecondition(condition:.notOnQueue(.main))Self.settle(call){" +
  'letjson=tryE2eeRuntime.shared.withBackgroundTask("gg.sloga.e2ee.large-send"){trySelf.runLargeSend(name,E2eeCallArgs(call))}' +
  "return.json(json)}}if!queued{call.reject(E2eeReject.transferBusy.json)}";
/** How many calls the large-send worker holds waiting. */
const LARGE_SEND_WAITING = "privatestaticletlargeSendWaiting=4";
/**
 * G8b-upload-task: one upload's background task, its whole text (from
 * `class` to its closing brace, whitespace and comments dropped). The expiry
 * runs on main: it hands the engine's upload cancel to a thread of its own
 * (no engine call on main), waits at most expiryWait for the upload's engine
 * call to return, then ends the task; the task ends exactly once.
 */
const UPLOAD_TASK = {
  type: "UploadTask",
  file: "Support.swift",
  build: "UploadTask(cancelling:localId)",
  builds: 2,
  text:
    "classUploadTask:@uncheckedSendable{privatestaticletexpiryWait:TimeInterval=2" +
    "privateletlocalId:Stringprivateletreturned=DispatchSemaphore(value:0)privateletlock=NSLock()" +
    "privatevaridentifier:UIBackgroundTaskIdentifier=.invalidprivatevarended=false" +
    "init(cancellinglocalId:String){self.localId=localId" +
    'letid=UIApplication.shared.beginBackgroundTask(withName:"gg.sloga.e2ee.attachment-upload-engine"){[weakself]inself?.expire()}' +
    "lock.lock()letendNow=endedif!endNow{identifier=id}lock.unlock()" +
    "ifendNow,id!=.invalid{UIApplication.shared.endBackgroundTask(id)}}" +
    "privatefuncexpire(){letid=localId" +
    'runOnDedicatedThread(name:"gg.sloga.e2ee.attachment-upload-expiry"){' +
    "dispatchPrecondition(condition:.notOnQueue(.main))try?E2eeRuntime.shared.engine().attachmentUploadCancel(localId:id)}" +
    "_=returned.wait(timeout:.now()+Self.expiryWait)end()}" +
    "funcend(){lock.lock()letid=identifieridentifier=.invalidended=truelock.unlock()" +
    "returned.signal()ifid!=.invalid{UIApplication.shared.endBackgroundTask(id)}}}",
};

/**
 * The call-plane engine methods the bindings must export (G8a-export): the
 * 22 `.call` targets and the confirm-gated callConfirmDowngrade. Every other
 * call/mls/rc-shaped export is refused.
 */
const CALL_EXPORTS = [
  ...CALL.map((name) => lowerCamel(name.slice("e2ee_".length))),
  "callConfirmDowngrade",
];

/**
 * Android-only plugin methods (protected channels S7 D9) → the check that
 * proves e2ee.ts never calls them on iOS. iOS implements none of them, so
 * G6-fe-route accepts a CapacitorTransport call to one ONLY while its guard
 * chain holds; every other plugin method iOS lacks fails as before.
 *
 * textCapability (the Android text-plane probe) is not guarded inside
 * CapacitorTransport; e2ee.ts guards it at the bridge, so each hop is pinned
 * (TEXT_CAPABILITY_PIN, compared by flatTs):
 *   1. `this.#plugin.textCapability(` appears once in CapacitorTransport,
 *      inside `async textCapability()`, whose body is the pinned wrapper;
 *   2. e2ee.ts names textCapability nowhere else but the plugin type and
 *      inside `#protectedAndroidProbe()`, whose body is pinned (one direct
 *      call), and no string literal holds the name;
 *   3. `#protectedAndroidProbe` is named twice in all: its definition and
 *      one call, `android ? this.#protectedAndroidProbe() :` inside
 *      `#protectedPlatformDecide()`, with `android` as the whole condition
 *      (right after `,`, `(` or `[`);
 *   4. that `android` is the pinned `const android = this.
 *      #protectedPlatformInput().androidProbe !== null;`, at the top level of
 *      `#protectedPlatformDecide()` and before the call, and is otherwise
 *      only read there, as `android ?` or `if (android)` (no rebinding or
 *      shadowing);
 *   5. `#protectedPlatformInput()`'s body is pinned: `androidProbe` is null
 *      unless `transport === "capacitor" && platform === "android"`, with
 *      `platform` = `Capacitor.getPlatform()` on Capacitor and "" elsewhere.
 * An edit anywhere along the chain fails here until the guard is re-proven
 * and the pin updated. A local `getPlatform() === "android"` guard in the
 * wrapper would collapse hops 2-5 into one.
 *
 * protectedAttachmentUpload / protectedAttachmentFetch (protected channels
 * S3: Android's native file transfers) have that local guard, so one hop
 * each (FILE_TRANSFER_PIN):
 *   1. the wrapper of the same name is defined once, in CapacitorTransport,
 *      and is the pinned text in full: refused off Android by its first
 *      statement, then one plugin call;
 *   2. the plugin call appears once, inside the wrapper;
 *   3. e2ee.ts names the method nowhere else but in the plugin type, in
 *      NativeTransport and as `this.#transport.<method>` (which reaches the
 *      guarded wrapper), and no string literal holds the name;
 *   4. `Capacitor` is the named import from "@capacitor/core" and nothing in
 *      the file declares another one.
 *
 * The chunked transfers (Phase 4 renderer R1: CHUNKED_ANDROID_METHODS, the
 * downloads, the cancel, the ack flush, a channel file's local id, the two
 * streamed saves and the metered query) are guarded the same local way and
 * proven by the same four hops, against their own pinned wrapper (one
 * `request: Record<string, unknown>`, the answer parsed as `unknown`). iOS
 * serves the same commands through `call` (the `.chunked*` mux entries),
 * never through these methods. The allow-list is by name: another method
 * with the same guard is still a method iOS lacks.
 */
const CHUNKED_ANDROID_METHODS = [
  "attachmentFetchChunked",
  "textAttachmentFetchChunked",
  "attachmentFetchCancel",
  "attachmentAckFlush",
  "textAttachmentLocalId",
  "attachmentSaveChunked",
  "textAttachmentSaveChunked",
  "networkMetered",
];

const ANDROID_ONLY_PLUGIN_METHODS = {
  textCapability: textCapabilityGuard,
  protectedAttachmentUpload: (fe, cls, calls) =>
    fileTransferGuard("protectedAttachmentUpload", fe, cls, calls),
  protectedAttachmentFetch: (fe, cls, calls) =>
    fileTransferGuard("protectedAttachmentFetch", fe, cls, calls),
  ...Object.fromEntries(
    CHUNKED_ANDROID_METHODS.map((method) => [
      method,
      (fe, cls, calls) => fileTransferGuard(method, fe, cls, calls),
    ]),
  ),
};

/** The whole pinned wrapper (flatTs) of each Android file transfer. */
const FILE_TRANSFER_PIN = Object.fromEntries(
  [
    [
      "protectedAttachmentUpload",
      "channelId:string;localId:string;",
      "NativeUploadAnswer",
    ],
    [
      "protectedAttachmentFetch",
      "channelId:string;messageId:string;idx:number;",
      "NativeFetchAnswer",
    ],
  ].map(([method, slot, answer]) => [
    method,
    `async ${method}(request:{${slot}url:string;authHeader:string;` +
      `authValue:string;}):Promise<${answer}>{` +
      'if(Capacitor.getPlatform()!=="android")throw{type:"unavailable"};' +
      `try{const{json}=await this.#plugin.${method}(request);` +
      `return JSON.parse(json)as ${answer};}` +
      "catch(error){this.#rethrow(error);}}",
  ]),
);

for (const method of CHUNKED_ANDROID_METHODS) {
  FILE_TRANSFER_PIN[method] =
    `async ${method}(request:Record<string,unknown>):Promise<unknown>{` +
    'if(Capacitor.getPlatform()!=="android")throw{type:"unavailable"};' +
    `try{const{json}=await this.#plugin.${method}(request);` +
    "return JSON.parse(json)as unknown;}" +
    "catch(error){this.#rethrow(error);}}";
}

/** textCapability's guard chain (see ANDROID_ONLY_PLUGIN_METHODS). */
const TEXT_CAPABILITY_PIN = {
  pluginType: /(?<![\w$#.])type\s+E2eeCapacitorPlugin\s*=\s*\{/g,
  wrapper:
    /(?<![\w$#.])async\s+textCapability\s*\(\s*\)\s*:\s*Promise\s*<\s*AndroidTextCapability\s*>\s*\{/g,
  wrapperBody:
    "{try{return await this.#plugin.textCapability();}" +
    "catch(error){this.#rethrow(error);}}",
  caller:
    /(?<![\w$#.])async\s+#protectedAndroidProbe\s*\(\s*\)\s*:\s*Promise\s*<\s*AndroidProbe\s*>\s*\{/g,
  callerBody:
    "{const transport=this.#transport;" +
    'if(!(transport instanceof CapacitorTransport))return{state:"failed"};' +
    "return this.#protectedWithin<AndroidProbe>(" +
    "transport.textCapability().then(" +
    '(value):AndroidProbe=>value&&typeof value==="object"' +
    '?{state:"ok",value:{protocol:value.protocol,' +
    "listenerBridge:value.listenerBridge}}" +
    ':{state:"failed"},' +
    '():AndroidProbe=>({state:"failed"})),' +
    '{state:"failed"});}',
  decide:
    /(?<![\w$#.])async\s+#protectedPlatformDecide\s*\(\s*\)\s*:\s*Promise\s*<\s*void\s*>\s*\{/g,
  guard:
    /[,([]\s*(android)\s*\?\s*this\s*\.\s*(#protectedAndroidProbe)\s*\(\s*\)\s*:/dg,
  guardDecl:
    /(?<![\w$#.])const\s+(android)\s*=\s*this\s*\.\s*#protectedPlatformInput\s*\(\s*\)\s*\.\s*androidProbe\s*!==\s*null\s*;/dg,
  guardRead: /(?<![\w$#.])if\s*\(\s*(android)\s*\)/dg,
  input:
    /(?<![\w$#.])#protectedPlatformInput\s*\(\s*\)\s*:\s*StructuralInput\s*\{/g,
  inputBody:
    '{this.#ptPlatformVersion.get("state");' +
    "const transport=this.#protectedTransportKind();" +
    'const platform=transport==="capacitor"?Capacitor.getPlatform():"";' +
    'const protocol=transport==="electron"' +
    "?(window as{slogaShell?:SlogaShellGlobal}).slogaShell?.e2ee?.protectedText" +
    ":undefined;" +
    "return{transport,platform," +
    'electronProtocol:typeof protocol==="number"?protocol:undefined,' +
    'androidProbe:transport==="capacitor"&&platform==="android"' +
    "?this.#ptProbe:null," +
    "popout:IS_POPOUT_WINDOW,overlay:IS_OVERLAY_WINDOW,flag:this.#ptServerFlag};}",
};

/** Confirm-gated engine method → the one plugin method that may call it. */
const GATED = {
  wipe: "wipe",
  downgrade: "downgrade",
  enableGroup: "enableGroup",
  addGroupMember: "addGroupMember",
  markVerified: "markVerified",
  acceptIdentityChange: "acceptIdentityChange",
  splitBegin: "splitBegin",
  confirmPeerDowngrade: "confirmPeerDowngradeAccept",
  callConfirmDowngrade: "callConfirmDowngrade",
};

/** The one key egress to the webview, and the only arm that may reach it. */
const FRAME_KEYS_METHOD = "callFrameKeys";
const FRAME_KEYS_COMMAND = "e2ee_call_frame_keys";
const FRAME_KEYS_ARM = `E2eePlugin.runCallPlane[${FRAME_KEYS_COMMAND}]`;

/**
 * G8b-event (3): rows the core removed (Slice 1, plan F6), posted after the
 * mux. `commands` are the only results read for them (the w2_mobile_rust
 * contract: decrypt, delete_for_everyone and sweep carry a top-level
 * `removed`; delete_messages returns bare ids, paired with `conversation`).
 */
const REMOVED_EVENT = {
  name: "e2ee-messages-removed",
  constant: "messagesRemovedEvent",
  emitter: "emitMessagesRemoved",
  rows: "removedRows",
  commands: [
    "e2ee_decrypt",
    "e2ee_delete_for_everyone",
    "e2ee_sweep",
    "e2ee_delete_messages",
  ],
  /** The one command whose rows are paired with an argument. */
  paired: "e2ee_delete_messages",
};

/** G8b-event: the key-push event (phase 2 C-W2-1). */
const KEYS_EVENT = {
  file: "KeysChangedRelay.swift",
  type: "KeysChangedRelay",
  name: "callKeysChanged",
};

/** G8c-audio-plugin: the call audio plugin (phase 2 C-W2-5). */
const AUDIO = {
  rule: "G8c-audio-plugin",
  what: "the call audio plugin",
  file: "CallAudioSession.swift",
  type: "SlogaCallAudioPlugin",
  jsName: "SlogaCallAudio",
  methods: ["start", "stop"],
  guarded: false,
};
/** G8d-passkey-plugin: the passkey plugin (passkeys plan, Step 1 "Phones"). */
const PASSKEY = {
  rule: "G8d-passkey-plugin",
  what: "the passkey plugin",
  file: "PasskeyPlugin.swift",
  type: "PasskeyPlugin",
  jsName: "Passkey",
  methods: ["isAvailable", "create", "get"],
  guarded: true,
  /** The pure JSON half: options in, credential out. */
  wire: "PasskeyWire.swift",
};
/** G8d-passkey-extensions: the files that build and answer passkey requests. */
const PASSKEY_FILES = [PASSKEY.file, PASSKEY.wire];
/** The one extension-shaped name those files may write, and what follows it. */
const PASSKEY_RESULTS = {
  name: "clientExtensionResults",
  empty: ":[String:Any]()",
};
/**
 * G8d-passkey-rp: the one relying party the page-driven plugin serves. The
 * host is pinned three ways that must agree: here, in the Swift constant,
 * and in both entitlements files. Changing it means changing all of them.
 */
const PASSKEY_RP = {
  rule: "G8d-passkey-rp",
  why: "the page-driven passkey plugin serves one relying party (R1)",
  owner: "PasskeyWire",
  constant: "signInRelyingParty",
  host: "app.sloga.gg",
  label: "relyingPartyIdentifier",
  provider: "ASAuthorizationPlatformPublicKeyCredentialProvider",
  /** Relative to --root. Only the development file may carry the mode. */
  entitlements: [
    { rel: "ios/App/App/App.entitlements", developer: true },
    { rel: "ios/App/App/AppRelease.entitlements", developer: false },
  ],
  domainsKey: "com.apple.developer.associated-domains",
  scheme: "webcredentials:",
  developerMode: "?mode=developer",
};
/**
 * A host inside a string literal: dot-separated labels ending in a
 * TLD-like one (two or more letters, or punycode). Matched anywhere in the
 * literal and in any case, so `App.Sloga.GG`, `app.sloga.gg.` and
 * `https://x.example/…` all count.
 */
const HOST_SHAPED =
  /[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:xn--[a-z0-9-]+|[a-z]{2,})(?![a-z0-9-])/i;
/**
 * The wide scan (G8d-passkey-extensions, G8d-passkey-rp): directory names
 * never descended into under --app. Dependencies and build output only;
 * checked-in headers (the xcframework's) are scanned.
 */
const APP_PRUNED_DIRS = new Set([
  "Pods",
  "build",
  ".build",
  "DerivedData",
  "node_modules",
  ".git",
]);
/**
 * The only files of the wide scan that may name `prf` / `largeBlob`, by
 * path relative to --root. PasskeyWireTests.swift is the R1 unit test: it
 * feeds options carrying those members to the readers to prove they change
 * nothing, so it has to spell them. It is in the test target, not the app,
 * and every other rule of the wide scan still applies to it (it may not
 * name AuthenticationServices or ASAuthorization*).
 */
const R1_FIXTURE_FILES = [
  "ios/App/SlogaE2ee/Tests/AppTests/PasskeyWireTests.swift",
];
/** G8d-passkey-dynamic: what the two passkey files may not name. */
const PASSKEY_DYNAMIC =
  /\b(?:NSClassFromString|NSSelectorFromString|NSProtocolFromString|NSInvocation|(?:objc|class|object|method|sel|protocol|property|ivar)_\w+|setValue|setValuesForKeys|for(?:Undefined)?Key(?:Path)?)\b|\bperform\s*\(/g;
/** G8e-applock-plugin: the app lock plugin (app lock plan 6, iPhone wave). */
const APP_LOCK = {
  rule: "G8e-applock-plugin",
  what: "the app lock plugin",
  file: "AppLockPlugin.swift",
  type: "AppLockPlugin",
  jsName: "AppLock",
  methods: [
    "getState",
    "enable",
    "disable",
    "authenticate",
    "setTimeout",
    "setHideNotificationText",
    "gateShown",
    "reset",
  ],
  guarded: true,
  /** The bridge view controller function that arms and registers it. */
  within: "capacitorDidLoad",
  /** The lock itself (state, cover, prompt); it runs without the plugin. */
  state: "AppLockState.swift",
  stateType: "AppLockState",
  /** The pure lock rule beside them. */
  policy: "AppLockPolicy.swift",
};
/**
 * G8e-applock-page: every `call.resolve(` of the plugin, by the function it
 * is in, exactly once each: the entries of its one inline dictionary
 * argument, whitespace-free, in any order ([] = no argument at all).
 * getState's six fields are booleans and one integer; G8e-applock-state
 * pins the types of the members they read.
 */
const APP_LOCK_RESOLVES = {
  getState: [
    '"enabled":state.isEnabled',
    '"locked":state.isLocked',
    '"timeoutSec":state.timeoutSec',
    '"hideNotificationText":false',
    '"deviceSecure":state.isDeviceSecure',
    '"autoDisabled":state.consumeAutoDisabled()',
  ],
  settleEnabled: ['"enabled":AppLockState.shared.isEnabled'],
  authenticate: ['"unlocked":unlocked'],
  setTimeout: [],
  gateShown: [],
  reset: [],
};
/** The one `call.reject(`, in the plugin's own `reject` helper. */
const APP_LOCK_REJECT = "(failure.rawValue,failure.rawValue)";
/**
 * Every string literal AppLockPlugin.swift may hold: its names, the result
 * keys above, the two argument keys and the four reject codes. Nothing else
 * can be sent to the page as text.
 */
const APP_LOCK_LITERALS = new Set([
  APP_LOCK.type,
  APP_LOCK.jsName,
  ...APP_LOCK.methods,
  ...Object.values(APP_LOCK_RESOLVES)
    .flat()
    .map((entry) => /^"([^"]*)"/.exec(entry)[1]),
  "auto",
  "sec",
  "NO_DEVICE_LOCK",
  "CANCELLED",
  "LOCKED",
  "FAILED",
]);
/** What the plugin may use of AppLockState.shared, and the bridge VC. */
const APP_LOCK_PLUGIN_MAY_USE = [
  "isEnabled",
  "isLocked",
  "timeoutSec",
  "isDeviceSecure",
  "consumeAutoDisabled",
  "enable",
  "disable",
  "authenticate",
  "setTimeoutSec",
  "gateShown",
  "reset",
];
const APP_LOCK_BRIDGE_MAY_USE = ["start", "pageStarted"];
/**
 * G8e-applock-state: the typed members behind getState's fields and
 * authenticate's answer, each declared once, directly in AppLockState.
 */
const APP_LOCK_STATE_DECLS = {
  isEnabled: {
    text: "var isEnabled: Bool {",
    shape: /^var\s+isEnabled\s*:\s*Bool\s*\{/,
  },
  isLocked: {
    text: "var isLocked: Bool {",
    shape: /^var\s+isLocked\s*:\s*Bool\s*\{/,
  },
  timeoutSec: {
    text: "var timeoutSec: Int {",
    shape: /^var\s+timeoutSec\s*:\s*Int\s*\{/,
  },
  isDeviceSecure: {
    text: "var isDeviceSecure: Bool {",
    shape: /^var\s+isDeviceSecure\s*:\s*Bool\s*\{/,
  },
  consumeAutoDisabled: {
    text: "func consumeAutoDisabled() -> Bool {",
    shape: /^func\s+consumeAutoDisabled\s*\(\s*\)\s*->\s*Bool\s*\{/,
  },
  authenticate: {
    text: "func authenticate(auto: Bool, completion: @escaping [@Sendable] (Bool) -> Void) {",
    shape:
      /^func\s+authenticate\s*\(\s*auto\s*:\s*Bool\s*,\s*completion\s*:\s*@escaping\s+(?:@Sendable\s+)?\(\s*Bool\s*\)\s*->\s*Void\s*\)\s*\{/,
  },
};
/** The one function of AppLockState that may set `unlocked = true`. */
const APP_LOCK_UNLOCKER = "promptSucceeded";
/**
 * Names the app lock files may not mention: Capacitor's ways to push to the
 * page or keep a call open (an event by another name), the other ways to
 * answer a call than resolve and reject, and the bridge and web view
 * themselves.
 */
const APP_LOCK_PAGE_NAMES =
  /\b(?:notifyListeners|keepAlive|saveCall|savedCall|releaseCall|addListener|removeListener|removeAllListeners|hasListeners|successHandler|errorHandler|unimplemented|unavailable|bridge|webView|WKWebView)\b/g;
/**
 * G8e-applock-state: the notifications the lock observes, each at most once,
 * all registered in APP_LOCK_OBSERVER_HOME of AppLockState.swift on the
 * default center. An observer block is a closure the center keeps, and
 * G8b-stash cannot see it.
 */
const APP_LOCK_OBSERVED = [
  "willResignActiveNotification",
  "didEnterBackgroundNotification",
  "willEnterForegroundNotification",
  "didBecomeActiveNotification",
];
const APP_LOCK_OBSERVER_HOME = "startImpl";
/** Each Capacitor plugin class of these sources and its own file. */
const PLUGIN_HOME = {
  E2eePlugin: "E2eePlugin.swift",
  [AUDIO.type]: AUDIO.file,
  [PASSKEY.type]: PASSKEY.file,
  [APP_LOCK.type]: APP_LOCK.file,
};
/** The Capacitor plugin classes of these sources; any other is new webview surface. */
const PLUGIN_CLASSES = Object.keys(PLUGIN_HOME);
/** Names CallAudioSession.swift may not mention: it never reaches the core. */
const AUDIO_FORBIDDEN =
  /\b(?:E2eeEngine|E2eeEngineProtocol|E2eeRuntime|E2eePlugin|KeysChangedRelay|RecoverySheet|AttachmentTransfer|ChunkedSave|NativeConfirmPresenter)\b/g;

/** G8c-ios-caps: the one page global (phase 2 C-W2-6). */
const CAPS = {
  file: "SlogaBridgeViewController.swift",
  global: "__slogaIosCaps",
  before:
    'Object.defineProperty(window,"__slogaIosCaps",{value:Object.freeze({mediaE2EE:',
  after: "}),writable:false,configurable:false,enumerable:false});",
  /** The bool, whitespace-free outside literals; parenthesized form too. */
  bools: [
    'Bundle.main.object(forInfoDictionaryKey:"SlogaMediaE2EE")as?String=="YES"',
    '(Bundle.main.object(forInfoDictionaryKey:"SlogaMediaE2EE")as?String)=="YES"',
  ],
};
/** The generic arm that may call confirmPeerDowngrade, decline only. */
const PEER_DOWNGRADE_CASE = "e2ee_confirm_peer_downgrade";

/** Native-only (secret or plaintext) engine methods → the only files that may name them. */
const NATIVE_ONLY = {
  recoveryOpen: ["RecoverySheet.swift"],
  recoveryCreate: ["RecoverySheet.swift"],
  recoveryRotate: ["RecoverySheet.swift"],
  recoveryRestore: ["RecoverySheet.swift"],
  recoveryFinish: ["RecoverySheet.swift"],
  recoveryClosed: ["RecoverySheet.swift"],
  backupTakePendingUpload: ["RecoverySheet.swift"],
  backupTakePendingRepublish: ["RecoverySheet.swift"],
  recoveryDiscardPending: ["RecoverySheet.swift"],
  serveAttachmentForRender: ["AttachmentSchemeHandler.swift"],
  attachmentCiphertext: ["AttachmentTransfer.swift"],
  attachmentStore: ["AttachmentTransfer.swift"],
  attachmentForExport: ["AttachmentTransfer.swift"],
  attachmentExportName: ["AttachmentTransfer.swift"],
  // Phase 4 renderer R1: the streamed save (it writes plaintext into a
  // folder and answers its path) and its two lookups.
  attachmentSaveName: ["ChunkedSave.swift"],
  attachmentSaveLocalId: ["ChunkedSave.swift"],
  attachmentSaveToDir: ["ChunkedSave.swift"],
};
/**
 * Generic engine methods the transfer path calls as well (W3 rule 3's
 * parenthesis). In E2eePlugin.swift they may appear only in their own arm.
 */
const TRANSFER_SHARED = {
  attachmentAttachBlob: ["E2eePlugin.swift", "AttachmentTransfer.swift"],
  attachmentMarkUnavailable: ["E2eePlugin.swift", "AttachmentTransfer.swift"],
};

/** `.wipe(` on these receivers zeroes a buffer we own; not an engine call. */
const NON_ENGINE_GATED_RECEIVERS = {
  "AttachmentSchemeHandler.swift": ["reply"],
  "RecoverySheet.swift": ["secret"],
};

/**
 * What E2eePlugin.swift may reach in the two files that own native-only
 * calls, and from where: `@m` = dedicated @objc method m, `case:x` = the
 * generic arm of x, a bare name = that helper function.
 */
const PLUGIN_CROSS_FILE = {
  "RecoverySheet.teardown": ["@wipe"],
  "RecoverySheet.runCreateOrRotate": ["@backupCreate", "@backupRotate"],
  "RecoverySheet.runRestore": ["@backupRestore"],
  "RecoverySheet.takeOrphanedBundle": ["case:e2ee_backup_refresh_if_due"],
  // M2: the plugin installs the "bundle waiting" notifier when it loads.
  "RecoverySheet.bundleWaitingHook": ["load"],
  "AttachmentTransfer.upload": ["@attachmentUpload"],
  "AttachmentTransfer.fetch": ["@attachmentFetch"],
  "AttachmentTransfer.copyImage": ["nativeJob"],
  "AttachmentTransfer.save": ["nativeJob"],
  // Phase 4 renderer R1: the streamed save from its one mux, and the
  // leftover-temp sweep from load (it reaches no engine method).
  "ChunkedSave.saveChunked": ["runSave"],
  "ChunkedSave.sweepLeftoverSaves": ["load"],
};

/** e2ee.ts string literals shaped like commands that are not commands. */
const FE_NON_COMMANDS = [];

const OUT_EXPORT_NAME = /^(?:(?:call|mls|rc)[A-Z0-9]\w*|pinCallIdentities)$/;
const OUT_COMMAND = /^e2ee_(?:(?:call|mls|rc)_\w+|pin_call_identities)$/;
const OUT_FFI_SYMBOL =
  /\b\w*_(method_e2eeengine|func)_((?:call|mls|rc)_\w*|pin_call_identities)\b/g;

const DEFAULTS = {
  sources: "ios/App/SlogaE2ee/Sources/SlogaE2ee",
  bindings: "ios/App/SlogaE2ee/Bindings/acutest_e2ee_ios.swift",
  fe: "components/client/e2ee.ts",
  app: "ios/App",
};

// ----------------------------------------------------------------- shared

class InputError extends Error {}

/**
 * Own-key membership. Never `key in table`: that also matches inherited keys,
 * so an export named `toString` would read as classified.
 */
function has(table, key) {
  return Object.hasOwn(table, key);
}

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineAt(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function blanker(out) {
  return (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
}

/** Bracket pairs of lexed code (both directions); unbalanced = InputError. */
function matchBrackets(code, rel, starts) {
  const match = new Map();
  const stack = [];
  const opener = { ")": "(", "]": "[", "}": "{" };
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") stack.push(i);
    else if (c === ")" || c === "]" || c === "}") {
      const o = stack.pop();
      if (o === undefined || code[o] !== opener[c]) {
        throw new InputError(`${rel}:${lineAt(starts, i)}: unbalanced '${c}'`);
      }
      match.set(o, i);
      match.set(i, o);
    }
  }
  if (stack.length) {
    const o = stack[stack.length - 1];
    throw new InputError(`${rel}:${lineAt(starts, o)}: unclosed '${code[o]}'`);
  }
  return match;
}

function literalsIn(file, from, to) {
  const found = [];
  for (const s of file.strings.values()) {
    if (s.start >= from && s.start < to) found.push(s);
  }
  return found.sort((a, b) => a.start - b.start);
}

function skipSpace(code, k) {
  while (k < code.length && /\s/.test(code[k])) k++;
  return k;
}

function lowerCamel(snake) {
  return snake.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
}

// ------------------------------------------------------------ Swift lexer

/**
 * Comments and literal contents blanked (newlines kept, so offsets and lines
 * match the source); each literal keeps a `"` at both ends. Interpolated code
 * stays code. Returns the masked code and a start-offset → literal table.
 */
function lexSwift(src, rel) {
  const out = src.split("");
  const blank = blanker(out);
  const n = src.length;
  const starts = lineStarts(src);
  const strings = new Map();
  const fail = (at, what) => {
    throw new InputError(`${rel}:${lineAt(starts, at)}: ${what}`);
  };

  const scanString = (start, hashes) => {
    const quote = start + hashes;
    const multi = src.startsWith('"""', quote);
    const openLength = multi ? 3 : 1;
    const close = (multi ? '"""' : '"') + "#".repeat(hashes);
    const escape = "\\" + "#".repeat(hashes);
    let k = quote + openLength;
    let segment = k;
    let value = "";
    let interpolated = false;
    // Literal text runs and interpolated code spans, in order (G8c-ios-caps
    // needs to know WHERE the interpolations sit; `value` drops them).
    const parts = [];
    let text = "";
    for (;;) {
      if (k >= n) fail(start, "unterminated string literal");
      if (!multi && src[k] === "\n") fail(start, "unterminated string literal");
      if (src.startsWith(close, k)) break;
      if (src.startsWith(escape, k)) {
        const after = k + escape.length;
        if (src[after] === "(") {
          interpolated = true;
          blank(segment, after);
          const closeParen = scanCode(after + 1, true);
          parts.push({ text });
          parts.push({ code: [after + 1, closeParen] });
          text = "";
          k = closeParen + 1;
          segment = k;
          continue;
        }
        value += src.slice(k, after + 1);
        text += src.slice(k, after + 1);
        k = after + 1;
        continue;
      }
      value += src[k];
      text += src[k];
      k++;
    }
    parts.push({ text });
    blank(segment, k);
    const end = k + close.length;
    blank(start, quote + openLength);
    out[start] = '"';
    blank(k, end);
    out[end - 1] = '"';
    strings.set(start, {
      start,
      end,
      value,
      interpolated,
      parts,
      hashes,
      multi,
    });
    return end;
  };

  // Scans code from `start`; inside an interpolation, stops at its `)`.
  const scanCode = (start, interpolation) => {
    let i = start;
    let depth = 0;
    while (i < n) {
      const c = src[i];
      if (c === "/" && src[i + 1] === "/") {
        let end = src.indexOf("\n", i);
        if (end < 0) end = n;
        blank(i, end);
        i = end;
        continue;
      }
      if (c === "/" && src[i + 1] === "*") {
        let nesting = 1;
        let j = i + 2;
        while (j < n && nesting > 0) {
          if (src[j] === "/" && src[j + 1] === "*") {
            nesting++;
            j += 2;
          } else if (src[j] === "*" && src[j + 1] === "/") {
            nesting--;
            j += 2;
          } else j++;
        }
        if (nesting > 0) fail(i, "unterminated block comment");
        blank(i, j);
        i = j;
        continue;
      }
      if (c === '"' || c === "#") {
        let hashes = 0;
        while (src[i + hashes] === "#") hashes++;
        if (src[i + hashes] === '"') {
          i = scanString(i, hashes);
          continue;
        }
        i += Math.max(hashes, 1);
        continue;
      }
      if (interpolation) {
        if (c === "(") depth++;
        else if (c === ")") {
          if (depth === 0) return i;
          depth--;
        }
      }
      i++;
    }
    if (interpolation) fail(start, "unterminated string interpolation");
    return n;
  };

  scanCode(0, false);
  return { code: out.join(""), strings, starts };
}

// ----------------------------------------------------------- Swift frames

const TYPE_KEYWORDS = new Set([
  "class",
  "struct",
  "enum",
  "extension",
  "protocol",
  "actor",
]);
const CONTROL_KEYWORDS = new Set([
  "if",
  "guard",
  "for",
  "while",
  "switch",
  "catch",
  "do",
  "else",
  "defer",
  "repeat",
]);
const ACCESSORS = new Set(["get", "set", "willSet", "didSet"]);
const NOT_A_TYPE_NAME = new Set([
  "func",
  "var",
  "let",
  "init",
  "subscript",
  "static",
  "final",
  "override",
]);

/**
 * Every `{…}` of a lexed Swift file, classified: `func` (functions, inits,
 * accessors, computed properties), `type`, `control` (if/guard/switch/…,
 * else, defer, do, catch) or `closure` (anything else). A decl keyword
 * claims the next `{` at its own bracket depth; a `var`/`let` claim ends at
 * `=` or the end of its line.
 */
function buildFrames(code) {
  const tokenRe = /[A-Za-z_]\w*|#[A-Za-z_]\w*|@[A-Za-z_]\w*|\d[\w.]*|\S/g;
  const tokens = [];
  for (let m; (m = tokenRe.exec(code)); ) {
    tokens.push({ t: m[0], p: m.index });
  }
  const isIdent = (s) => /^[A-Za-z_]/.test(s);
  const frames = [];
  const stack = [];
  const pending = new Map();
  const currentFrame = () => {
    for (let s = stack.length - 1; s >= 0; s--) {
      if (stack[s].frame) return stack[s].frame;
    }
    return null;
  };
  const accessorBefore = (k) => {
    let j = k - 1;
    while (j >= 0 && (tokens[j].t === "throws" || tokens[j].t === "async")) {
      j--;
    }
    if (j >= 3 && tokens[j].t === ")" && tokens[j - 2].t === "(") j -= 3;
    if (j < 0 || !ACCESSORS.has(tokens[j].t)) return null;
    if (j > 0 && tokens[j - 1].t === ".") return null;
    return tokens[j].t;
  };

  for (let k = 0; k < tokens.length; k++) {
    const { t, p } = tokens[k];
    const prev = tokens[k - 1];
    const next = tokens[k + 1];
    const depth = stack.length;
    if (prev && code.slice(prev.p + prev.t.length, p).includes("\n")) {
      if (pending.get(depth)?.kind === "var") pending.delete(depth);
    }
    if (isIdent(t)) {
      if (prev && prev.t === ".") continue;
      if (t === "func") {
        const name = next && isIdent(next.t) ? next.t : "";
        pending.set(depth, { kind: "func", name, declPos: p });
      } else if (
        (t === "init" || t === "deinit" || t === "subscript") &&
        next &&
        ["(", "?", "!", "<", "{"].includes(next.t)
      ) {
        pending.set(depth, { kind: "func", name: t, declPos: p });
      } else if (
        TYPE_KEYWORDS.has(t) &&
        next &&
        isIdent(next.t) &&
        !NOT_A_TYPE_NAME.has(next.t)
      ) {
        pending.set(depth, { kind: "type", name: next.t, declPos: p });
      } else if (CONTROL_KEYWORDS.has(t)) {
        pending.set(depth, { kind: "control", name: t, declPos: p });
      } else if ((t === "var" || t === "let") && !pending.has(depth)) {
        const name = next && isIdent(next.t) ? next.t : "";
        pending.set(depth, { kind: "var", name, declPos: p });
      }
      continue;
    }
    if (t === "=" || t === ";") {
      const plainAssign =
        t === ";" ||
        (!"=!<>+-*/%&|^~?.".includes(code[p - 1]) && code[p + 1] !== "=");
      if (plainAssign && pending.get(depth)?.kind === "var") {
        pending.delete(depth);
      }
      continue;
    }
    if (t === "(" || t === "[") {
      stack.push({ p });
      continue;
    }
    if (t === "{") {
      let kind = "closure";
      let name = "";
      let declPos = p;
      const claim = pending.get(depth);
      if (claim) {
        kind = claim.kind === "var" ? "func" : claim.kind;
        name = claim.name;
        declPos = claim.declPos;
        pending.delete(depth);
      } else {
        const accessor = accessorBefore(k);
        if (accessor) {
          kind = "func";
          name = accessor;
        }
      }
      const frame = {
        open: p,
        close: -1,
        kind,
        name,
        declPos,
        parent: currentFrame(),
      };
      frames.push(frame);
      stack.push({ p, frame });
      continue;
    }
    if (t === ")" || t === "]" || t === "}") {
      const top = stack.pop();
      if (t === "}" && top && top.frame) top.frame.close = p;
      for (const d of [...pending.keys()]) {
        if (d > stack.length) pending.delete(d);
      }
    }
  }
  return frames;
}

/** Innermost frame containing `p` that satisfies `keep`. */
function frameAt(file, p, keep = () => true) {
  let best = null;
  for (const f of file.frames) {
    if (f.open < p && p < f.close && keep(f) && (!best || f.open > best.open)) {
      best = f;
    }
  }
  return best;
}

/** Innermost function or closure body around `p` (a type frame = none). */
function bodyAt(file, p) {
  const f = frameAt(file, p, (fr) => fr.kind !== "control");
  return f && f.kind !== "type" ? f : null;
}

/** Nearest enclosing `func` frame of `p`. */
function funcAt(file, p) {
  return frameAt(file, p, (fr) => fr.kind === "func");
}

function ancestors(frame) {
  const chain = [];
  for (let f = frame; f; f = f.parent) chain.push(f);
  return chain;
}

const CLOSURE_HEADER =
  /^\s*(?:@\w+(?:\([^()]*\))?\s*)*(?:\[[^\]]*\]\s*)?(?:\((?:[^()]|\([^()]*\))*\)|[A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)?\s*(?:async\s+)?(?:(?:re)?throws\s*)?(?:->\s*[^{}\n]*?)?\s*\bin\b/;

/** Offset of the first statement of a function or closure body. */
function bodyStart(file, frame) {
  let s = frame.open + 1;
  if (frame.kind === "closure") {
    const head = CLOSURE_HEADER.exec(file.code.slice(s, frame.close));
    if (head) s += head[0].length;
  }
  return skipSpace(file.code, s);
}

function startsWithPrecondition(file, frame) {
  const s = bodyStart(file, frame);
  if (!file.code.startsWith(PRECONDITION, s)) return false;
  return /^[ \t]*(?:;|\n|\})/.test(
    file.code.slice(s + PRECONDITION.length, s + PRECONDITION.length + 80),
  );
}

function identEndingAt(code, j) {
  let i = j;
  while (i >= 0 && /\w/.test(code[i])) i--;
  return { name: code.slice(i + 1, j + 1), start: i + 1 };
}

/** Name of the function a closure is passed to (trailing or as an argument). */
function calleeOf(file, frame) {
  const { code, match } = file;
  let j = frame.open - 1;
  while (j >= 0 && /\s/.test(code[j])) j--;
  if (code[j] === ")") j = match.get(j) - 1;
  else if (code[j] === "(" || code[j] === "," || code[j] === ":") {
    let depth = 0;
    for (j = frame.open - 1; j >= 0; j--) {
      const c = code[j];
      if (c === ")" || c === "]" || c === "}") depth++;
      else if (c === "(" || c === "[" || c === "{") {
        if (depth === 0) break;
        depth--;
      }
    }
    if (j < 0 || code[j] !== "(") return { name: "", start: frame.open };
    j--;
  }
  while (j >= 0 && /\s/.test(code[j])) j--;
  return identEndingAt(code, j);
}

const DEDICATED_HANDOFF = new Set([
  "onDedicatedThread",
  "runOnDedicatedThread",
]);

function onDedicatedThread(file, p, stopAt) {
  for (const f of ancestors(frameAt(file, p))) {
    if (f === stopAt) return false;
    if (f.kind === "closure" && DEDICATED_HANDOFF.has(calleeOf(file, f).name)) {
      return true;
    }
  }
  return false;
}

// --------------------------------------------------------------- TS lexer

const TS_EXPRESSION_KEYWORDS = new Set([
  "return",
  "typeof",
  "case",
  "do",
  "else",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "yield",
  "await",
  "instanceof",
]);

/** Same contract as lexSwift, for TypeScript (templates, regex literals). */
function lexTs(src, rel) {
  const out = src.split("");
  const blank = blanker(out);
  const n = src.length;
  const starts = lineStarts(src);
  const strings = new Map();
  const fail = (at, what) => {
    throw new InputError(`${rel}:${lineAt(starts, at)}: ${what}`);
  };
  const templates = [];
  let braces = 0;
  let last = "op";

  // From just inside a template (after ` or after an interpolation's }).
  const templateRun = (from, start) => {
    let k = from;
    let value = "";
    for (;;) {
      if (k >= n) fail(start, "unterminated template literal");
      const c = src[k];
      if (c === "\\") {
        value += src.slice(k, k + 2);
        k += 2;
        continue;
      }
      if (c === "`") {
        blank(from, k);
        return { end: k + 1, value, closed: true };
      }
      if (c === "$" && src[k + 1] === "{") {
        blank(from, k);
        return { end: k + 2, value, closed: false };
      }
      value += c;
      k++;
    }
  };

  let i = 0;
  while (i < n) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      let end = src.indexOf("\n", i);
      if (end < 0) end = n;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) fail(i, "unterminated block comment");
      blank(i, end + 2);
      i = end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      let k = i + 1;
      let value = "";
      for (;;) {
        if (k >= n || src[k] === "\n") fail(i, "unterminated string literal");
        if (src[k] === "\\") {
          value += src.slice(k, k + 2);
          k += 2;
          continue;
        }
        if (src[k] === c) break;
        value += src[k];
        k++;
      }
      blank(i + 1, k);
      strings.set(i, { start: i, end: k + 1, value, interpolated: false });
      i = k + 1;
      last = "str";
      continue;
    }
    if (c === "`") {
      const run = templateRun(i + 1, i);
      strings.set(i, {
        start: i,
        end: run.closed ? run.end : -1,
        value: run.value,
        interpolated: !run.closed,
      });
      if (!run.closed) {
        templates.push({ depth: braces, start: i });
        braces++;
      }
      i = run.end;
      last = run.closed ? "str" : "op";
      continue;
    }
    if (c === "{") {
      braces++;
      i++;
      last = "op";
      continue;
    }
    if (c === "}") {
      braces--;
      const top = templates[templates.length - 1];
      if (top && top.depth === braces) {
        templates.pop();
        const run = templateRun(i + 1, top.start);
        if (!run.closed) {
          templates.push(top);
          braces++;
        }
        i = run.end;
        last = run.closed ? "str" : "op";
        continue;
      }
      i++;
      last = "}";
      continue;
    }
    if (c === "/") {
      if (["id", "num", ")", "]", "}", "str"].includes(last)) {
        i++;
        last = "op";
        continue;
      }
      let k = i + 1;
      let inClass = false;
      for (;;) {
        if (k >= n || src[k] === "\n") fail(i, "unterminated regex literal");
        const d = src[k];
        if (d === "\\") {
          k += 2;
          continue;
        }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) break;
        k++;
      }
      blank(i + 1, k);
      k++;
      while (k < n && /[a-z]/i.test(src[k])) k++;
      i = k;
      last = "str";
      continue;
    }
    if (/[A-Za-z_$#]/.test(c)) {
      let k = i + 1;
      while (k < n && /[\w$]/.test(src[k])) k++;
      last = TS_EXPRESSION_KEYWORDS.has(src.slice(i, k)) ? "op" : "id";
      i = k;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let k = i + 1;
      while (k < n && /[\w.]/.test(src[k])) k++;
      i = k;
      last = "num";
      continue;
    }
    last = c === ")" || c === "]" ? c : "op";
    i++;
  }
  if (templates.length) fail(templates[0].start, "unterminated template");
  return { code: out.join(""), strings, starts };
}

// ---------------------------------------------------------------- loading

function readText(path, rel) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new InputError(`cannot read ${rel}`);
  }
}

function loadSwift(path, rel) {
  const src = readText(path, rel);
  const lexed = lexSwift(src, rel);
  const match = matchBrackets(lexed.code, rel, lexed.starts);
  const file = { rel, src, ...lexed, match };
  file.frames = buildFrames(lexed.code);
  for (const f of file.frames) {
    if (f.close < 0) throw new InputError(`${rel}: unclosed block`);
  }
  file.line = (p) => lineAt(lexed.starts, p);
  return file;
}

function loadTs(path, rel) {
  const src = readText(path, rel);
  const lexed = lexTs(src, rel);
  const match = matchBrackets(lexed.code, rel, lexed.starts);
  const file = { rel, src, ...lexed, match };
  file.line = (p) => lineAt(lexed.starts, p);
  return file;
}

function parseArgs(argv) {
  const opts = {
    root: dirname(dirname(fileURLToPath(import.meta.url))),
    ...DEFAULTS,
    list: false,
  };
  const keys = {
    "--root": "root",
    "--sources": "sources",
    "--bindings": "bindings",
    "--fe": "fe",
    "--app": "app",
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--list") {
      opts.list = true;
      continue;
    }
    const key = keys[argv[i]];
    if (!key || i + 1 >= argv.length) {
      throw new InputError(`bad argument: ${argv[i]}`);
    }
    opts[key] = argv[++i];
  }
  const at = (p) => (isAbsolute(p) ? p : join(opts.root, p));
  return {
    root: opts.root,
    list: opts.list,
    sources: at(opts.sources),
    bindings: at(opts.bindings),
    fe: at(opts.fe),
    app: at(opts.app),
  };
}

/**
 * The wide scan: every .swift, .m, .mm and .h under the app dir, outside
 * APP_PRUNED_DIRS, that is not already loaded (`known`: resolved paths of
 * the sources and the bindings). Swift is lexed (comments and literal
 * contents blanked, the literal table kept); the Objective-C family is kept
 * as raw text and scanned whole, comments included. `rel` is relative to
 * --root. A symlinked directory is not followed; a symlinked file is read.
 */
function loadApp(opts, known) {
  const swift = [];
  const other = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      throw new InputError(`cannot read the app dir ${dir}`);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!APP_PRUNED_DIRS.has(entry.name)) walk(path);
        continue;
      }
      const kind = /\.(swift|mm|m|h)$/.exec(entry.name)?.[1];
      if (!kind || known.has(resolve(path))) continue;
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const rel = relative(opts.root, path).split(sep).join("/");
      const src = readText(path, rel);
      if (kind === "swift") {
        const lexed = lexSwift(src, rel);
        const file = { rel, src, ...lexed };
        file.line = (p) => lineAt(lexed.starts, p);
        swift.push(file);
      } else {
        const starts = lineStarts(src);
        other.push({ rel, src, line: (p) => lineAt(starts, p) });
      }
    }
  };
  walk(opts.app);
  return { swift, other };
}

// ------------------------------------------------------- E2eeCommands.swift

function arrayLiteral(file, re, what) {
  const m = re.exec(file.code);
  if (!m) throw new InputError(`${file.rel}: ${what} not found`);
  const open = m.index + m[0].length - 1;
  return { open, close: file.match.get(open) };
}

/** Non-blank lines strictly inside an array literal, with their offsets. */
function arrayLines(file, { open, close }) {
  const lines = [];
  let offset = open + 1;
  for (const text of file.code.slice(open + 1, close).split("\n")) {
    if (text.trim()) lines.push({ text, p: offset });
    offset += text.length + 1;
  }
  return lines;
}

function parseCommands(file, add) {
  const entries = [];
  const shape =
    /^\s*\(\s*"\s*"\s*,\s*\.(generic|native|call|out|chunkedFetchCancel|chunkedFetch|chunkedSave|networkMetered|largeSend|engineUploadCancel|engineUpload|uploadUpkeep|dedicated\s*\(\s*"\s*"\s*\))\s*\)\s*,\s*$/;
  const table = arrayLiteral(
    file,
    /\bstatic\s+let\s+table\s*:[^=]*=\s*\[/,
    "E2eeCommands.table",
  );
  for (const { text, p } of arrayLines(file, table)) {
    const raw = file.src.slice(p, p + text.length).trim();
    const m = shape.exec(text);
    const lits = m ? literalsIn(file, p, p + text.length) : [];
    const bad = (why) => add("G6-table-shape", file, p, `${why}: ${raw}`);
    if (!m) {
      bad(
        'table line is not `("e2ee_x", .generic|.native|.call|.out|.chunkedFetch|.chunkedFetchCancel|.chunkedSave|.networkMetered|.largeSend|.engineUpload|.engineUploadCancel|.uploadUpkeep|.dedicated("m")),`',
      );
      continue;
    }
    const [name, method] = lits;
    if (name.interpolated || !/^e2ee_[a-z0-9_]+$/.test(name.value)) {
      bad("table name is not a plain e2ee_ literal");
      continue;
    }
    const route = m[1].startsWith("dedicated") ? "dedicated" : m[1];
    if (
      route === "dedicated" &&
      (method.interpolated || !/^[a-z][A-Za-z0-9]*$/.test(method.value))
    ) {
      bad("dedicated method is not a plain identifier literal");
      continue;
    }
    entries.push({
      name: name.value,
      route,
      method: route === "dedicated" ? method.value : null,
      p,
    });
  }

  const methods = [];
  const list = arrayLiteral(
    file,
    /\bstatic\s+let\s+dedicatedMethods\s*:[^=]*=\s*\[/,
    "E2eeCommands.dedicatedMethods",
  );
  for (const { text, p } of arrayLines(file, list)) {
    const lits = literalsIn(file, p, p + text.length);
    if (!/^\s*"\s*"\s*,\s*$/.test(text) || lits[0].interpolated) {
      add(
        "G6-table-shape",
        file,
        p,
        `dedicatedMethods line is not \`"m",\`: ${file.src.slice(p, p + text.length).trim()}`,
      );
      continue;
    }
    methods.push({ name: lits[0].value, p });
  }

  const counts = {};
  for (const k of ROUTES) {
    const m = new RegExp(
      `\\bstatic\\s+let\\s+${k}Count\\s*=\\s*(\\d+)\\b`,
    ).exec(file.code);
    counts[k] = m ? { value: Number(m[1]), p: m.index } : null;
  }
  // The fetch routes (Phase 4 slice 4) pin their counts apart from ROUTES:
  // neither exists while the bindings predate the fetch methods.
  // So do the R1 routes (the save and the metered query), and the four
  // send routes (Phase 4 send side).
  for (const k of [
    ...Object.keys(FETCH_ROUTES),
    ...Object.keys(SAVE_ROUTES),
    ...Object.keys(UPLOAD_ROUTES),
  ]) {
    const m = new RegExp(
      `\\bstatic\\s+let\\s+${k}Count\\s*=\\s*(\\d+)\\b`,
    ).exec(file.code);
    counts[k] = m ? { value: Number(m[1]), p: m.index } : null;
  }
  return { entries, methods, counts };
}

function checkTable(file, parsed, add) {
  const byName = new Map();
  for (const e of parsed.entries) {
    if (byName.has(e.name)) {
      add("G6-table-duplicate", file, e.p, `${e.name} is listed twice`);
      continue;
    }
    byName.set(e.name, e);
  }
  const ofRoute = (r) => parsed.entries.filter((e) => e.route === r);
  for (const k of ROUTES) {
    const actual = ofRoute(k).length;
    const stat = parsed.counts[k];
    if (!stat) {
      add("G6-count", file, null, `static let ${k}Count not found`);
    } else if (stat.value !== actual) {
      add(
        "G6-count",
        file,
        stat.p,
        `${k}Count = ${stat.value} but the table has ${actual} .${k} lines`,
      );
    }
    if (has(COUNTS, k) && actual !== COUNTS[k]) {
      add(
        "G6-count",
        file,
        null,
        `the table has ${actual} .${k} lines; the contract pins ${COUNTS[k]}`,
      );
    }
  }

  const sameSet = (route, expected) => {
    const got = new Set(ofRoute(route).map((e) => e.name));
    for (const name of expected) {
      if (!got.has(name)) {
        const e = byName.get(name);
        add(
          "G6-table-route",
          file,
          e ? e.p : null,
          `${name} must be .${route}${e ? `, is .${e.route}` : ", is missing"}`,
        );
      }
    }
    for (const e of ofRoute(route)) {
      if (!expected.includes(e.name)) {
        add(
          "G6-table-route",
          file,
          e.p,
          `${e.name} is .${route}; the contract does not route it so`,
        );
      }
    }
  };
  sameSet("generic", GENERIC);
  sameSet("native", NATIVE);
  sameSet("call", CALL);
  sameSet("dedicated", Object.keys(DEDICATED));
  for (const e of ofRoute("dedicated")) {
    if (DEDICATED[e.name] && DEDICATED[e.name] !== e.method) {
      add(
        "G6-table-route",
        file,
        e.p,
        `${e.name} must be .dedicated("${DEDICATED[e.name]}"), is .dedicated("${e.method}")`,
      );
    }
  }
  // G8a-route (phase 2 reversal): a call/mls/rc-shaped name is routed only
  // as the contract says (the 22 call-plane names .call, the whole-call
  // downgrade .dedicated); every other one, rc_* included, stays .out.
  for (const e of parsed.entries) {
    if (!OUT_COMMAND.test(e.name)) continue;
    const want = CALL.includes(e.name)
      ? "call"
      : has(DEDICATED, e.name)
        ? "dedicated"
        : "out";
    if (e.route !== want) {
      add(
        "G8a-route",
        file,
        e.p,
        `${e.name} is .${e.route}; the contract routes it .${want} (only the 22 call-plane names are .call and e2ee_call_confirm_downgrade .dedicated; every other call/mls/rc name is .out)`,
      );
    }
  }

  const listed = parsed.methods.map((m) => m.name);
  if (listed.join(",") !== DEDICATED_METHODS.join(",")) {
    add(
      "G6-dedicated-order",
      file,
      parsed.methods[0]?.p ?? null,
      `dedicatedMethods is [${listed.join(", ")}]; the contract order is [${DEDICATED_METHODS.join(", ")}]`,
    );
  }
  for (const e of ofRoute("dedicated")) {
    if (!listed.includes(e.method)) {
      add(
        "G6-dedicated-method",
        file,
        e.p,
        `${e.name} routes to ${e.method}, which dedicatedMethods lacks`,
      );
    }
  }
  return byName;
}

// --------------------------------------------------------------- bindings

function parseBindings(file, add, table) {
  const cls = file.frames.find(
    (f) =>
      f.kind === "type" &&
      f.name === "E2eeEngine" &&
      file.code.startsWith("class", f.declPos),
  );
  if (!cls) throw new InputError(`${file.rel}: class E2eeEngine not found`);
  const methods = new Map();
  for (const f of file.frames) {
    if (f.kind !== "func" || f.parent !== cls) continue;
    const head = file.code.slice(
      file.code.lastIndexOf("\n", f.declPos) + 1,
      f.declPos,
    );
    if (!/\bopen\b/.test(head)) continue;
    const body = file.code.slice(f.open, f.close);
    const symbols = new Set(
      [...body.matchAll(/\buniffi_\w+?_fn_method_e2eeengine_(\w+?)\s*\(/g)].map(
        (m) => m[1],
      ),
    );
    const snake = symbols.size === 1 ? [...symbols][0] : null;
    methods.set(f.name, { name: f.name, snake, p: f.declPos });
    if (!snake) {
      add(
        "G6-generic-binding",
        file,
        f.declPos,
        `E2eeEngine.${f.name} has no single uniffi method symbol`,
      );
    } else if (lowerCamel(snake) !== f.name) {
      add(
        "G6-generic-binding",
        file,
        f.declPos,
        `E2eeEngine.${f.name} wraps ${snake}; the binding rule gives ${lowerCamel(snake)}`,
      );
    }
  }
  const proto = file.frames.find(
    (f) => f.kind === "type" && f.name === "E2eeEngineProtocol",
  );
  if (proto) {
    const declared = new Set(
      [
        ...file.code
          .slice(proto.open, proto.close)
          .matchAll(/\bfunc\s+(\w+)\s*\(/g),
      ].map((m) => m[1]),
    );
    const exported = new Set(methods.keys());
    for (const name of declared) {
      if (!exported.has(name)) {
        add(
          "G6-generic-binding",
          file,
          proto.declPos,
          `E2eeEngineProtocol.${name} has no open func in the class`,
        );
      }
    }
    for (const name of exported) {
      if (!declared.has(name)) {
        add(
          "G6-generic-binding",
          file,
          methods.get(name).p,
          `E2eeEngine.${name} is not in E2eeEngineProtocol`,
        );
      }
    }
  } else {
    add(
      "G6-generic-binding",
      file,
      null,
      "protocol E2eeEngineProtocol not found",
    );
  }

  checkCallExports(file, methods, table, add);
  return methods;
}

/**
 * G8a-export (phase 2): the call/mls/rc-shaped surface of the bindings is
 * exactly CALL_EXPORTS, and each of them is routed as the contract says
 * (`.call`, or callConfirmDowngrade `.dedicated`). Anything else of that
 * shape (an rc* export, an extra call*, a free `func_call_*` symbol) fails,
 * as does a contract method the bindings do not export.
 */
function checkCallExports(file, methods, table, add) {
  const allowedSnakes = new Set([
    ...CALL.map((name) => name.slice("e2ee_".length)),
    ...Object.keys(DEDICATED)
      .filter((name) => OUT_COMMAND.test(name))
      .map((name) => name.slice("e2ee_".length)),
  ]);
  const seen = new Set();
  for (const m of file.code.matchAll(
    /\bfunc\s+((?:call|mls|rc)[A-Z0-9]\w*|pinCallIdentities)\s*[(<]/g,
  )) {
    if (CALL_EXPORTS.includes(m[1])) continue;
    seen.add(file.line(m.index));
    add(
      "G8a-export",
      file,
      m.index,
      `the bindings export ${m[1]}, not a contract call-plane method`,
    );
  }
  for (const m of file.code.matchAll(OUT_FFI_SYMBOL)) {
    if (m[1] === "method_e2eeengine" && allowedSnakes.has(m[2])) continue;
    const line = file.line(m.index);
    if (seen.has(line)) continue;
    seen.add(line);
    add(
      "G8a-export",
      file,
      m.index,
      `the bindings carry uniffi symbol ${m[0]}, not a contract call-plane method`,
    );
  }
  for (const method of methods.values()) {
    if (!OUT_EXPORT_NAME.test(method.name)) continue;
    if (!CALL_EXPORTS.includes(method.name)) {
      add("G8a-export", file, method.p, `E2eeEngine exports ${method.name}`);
      continue;
    }
    const command = `e2ee_${method.snake ?? ""}`;
    const want =
      method.name === GATED.callConfirmDowngrade
        ? `.dedicated("${method.name}")`
        : ".call";
    const entry = table.get(command);
    const got = !entry
      ? "missing"
      : entry.route === "dedicated"
        ? `.dedicated("${entry.method}")`
        : `.${entry.route}`;
    if (got !== want) {
      add(
        "G8a-export",
        file,
        method.p,
        `E2eeEngine exports ${method.name}; its command ${command} must be ${want}, is ${got}`,
      );
    }
  }
  for (const name of CALL_EXPORTS) {
    if (!methods.has(name)) {
      add(
        "G8a-export",
        file,
        null,
        `contract call-plane method ${name} is not an E2eeEngine export`,
      );
    }
  }
}

// ------------------------------------------------------- engine values (G7)

const ENGINE_TYPES = ["E2eeEngine", "E2eeEngineProtocol"];

function engineModel(files) {
  const types = new Set(ENGINE_TYPES);
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of files) {
      for (const m of f.code.matchAll(
        /\btypealias\s+(\w+)\s*=\s*(?:any\s+)?(\w+)/g,
      )) {
        if (types.has(m[2]) && !types.has(m[1])) {
          types.add(m[1]);
          changed = true;
        }
      }
    }
  }
  const T = `(?:any\\s+|some\\s+)?(?:${[...types].join("|")})\\b`;
  const factories = new Set();
  const names = new Set();
  for (const f of files) {
    for (const m of f.code.matchAll(/\bfunc\s+(\w+)\s*(?:<[^>{]*>)?\s*\(/g)) {
      const close = f.match.get(m.index + m[0].length - 1);
      const tail = f.code.slice(close + 1, close + 200);
      if (
        new RegExp(
          `^\\s*(?:async\\s+)?(?:(?:re)?throws\\s+)?->\\s*${T}\\s*[?!]?\\s*(?:\\{|where\\b|$)`,
          "m",
        ).test(tail)
      ) {
        factories.add(m[1]);
      }
    }
    for (const m of f.code.matchAll(
      new RegExp(
        `\\b(\\w+)\\s*:\\s*(?:@escaping\\s+)?\\(*\\s*\\([^()]*\\)\\s*(?:async\\s+)?(?:throws\\s+)?->\\s*${T}`,
        "g",
      ),
    )) {
      factories.add(m[1]);
    }
    for (const m of f.code.matchAll(
      new RegExp(`\\b(\\w+)\\s*:\\s*${T}(?!\\s*\\()`, "g"),
    )) {
      names.add(m[1]);
    }
  }
  // `let x = <engine>` / `let p = <factory value>`, to a fixpoint.
  const classify = (f, at) => {
    const head =
      /^(?:(?:try|await)[?!]?\s+)*((?:[A-Za-z_]\w*\s*(?:\(\s*\))?\s*[?!]?\s*\.\s*)*)([A-Za-z_]\w*)/.exec(
        f.code.slice(at, at + 300),
      );
    if (!head) return null;
    const last = head[2];
    let k = at + head[0].length;
    while (k < f.code.length && (f.code[k] === " " || f.code[k] === "\t")) k++;
    let called = false;
    if (f.code[k] === "(") {
      called = true;
      k = f.match.get(k) + 1;
    }
    if (/^\s*[?!]?\s*\./.test(f.code.slice(k, k + 40))) return null;
    if (called && (factories.has(last) || types.has(last))) return "engine";
    if (!called && names.has(last)) return "engine";
    if (!called && factories.has(last)) return "factory";
    return null;
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of files) {
      for (const m of f.code.matchAll(
        /\b(?:let|var)\s+(\w+)\s*(?::[^=\n]*)?=(?!=)\s*/g,
      )) {
        const kind = classify(f, m.index + m[0].length);
        const into =
          kind === "engine" ? names : kind === "factory" ? factories : null;
        if (into && !into.has(m[1])) {
          into.add(m[1]);
          changed = true;
        }
      }
    }
  }
  return { types, factories, names };
}

/** Engine calls in one file: `{p, member, memberPos}`. */
function engineCalls(f, model) {
  const calls = [];
  const seen = new Set();
  const push = (p, member, memberPos) => {
    if (seen.has(memberPos)) return;
    seen.add(memberPos);
    calls.push({ p, member, memberPos });
  };
  for (const m of f.code.matchAll(
    /\b([A-Za-z_]\w*)(?=(\s*[?!]?\s*\.\s*)([A-Za-z_]\w*))/g,
  )) {
    if (model.names.has(m[1])) {
      push(m.index, m[3], m.index + m[1].length + m[2].length);
    }
  }
  for (const m of f.code.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) {
    const name = m[1];
    if (!model.factories.has(name) && !model.types.has(name)) continue;
    if (/\bfunc\s+$/.test(f.code.slice(Math.max(0, m.index - 20), m.index))) {
      continue;
    }
    const open = m.index + m[0].length - 1;
    const close = f.match.get(open);
    if (model.types.has(name)) {
      push(m.index, "<init>", m.index);
      continue;
    }
    const after = /^(\s*[?!]?\s*\.\s*)([A-Za-z_]\w*)/.exec(
      f.code.slice(close + 1, close + 200),
    );
    if (after) push(m.index, after[2], close + 1 + after[1].length);
  }
  for (const m of f.code.matchAll(
    new RegExp(
      `\\b(${[...model.types].join("|")})\\s*\\.\\s*([A-Za-z_]\\w*)`,
      "g",
    ),
  )) {
    if (m[2] === "self" || m[2] === "Type") continue;
    push(m.index, m[2], m.index + m[0].length - m[2].length);
  }
  return calls.sort((a, b) => a.p - b.p);
}

function checkUntracked(f, model, add) {
  const re = new RegExp(`\\b(?:${[...model.types].join("|")})\\b`, "g");
  for (const m of f.code.matchAll(re)) {
    const p = m.index;
    const before = f.code.slice(Math.max(0, p - 60), p);
    const after = f.code.slice(p + m[0].length, p + m[0].length + 8);
    if (/^\s*\(/.test(after)) continue;
    const prev = before.trimEnd().slice(-1);
    if (/\bextension\s+$/.test(before)) {
      add(
        "G7-engine-untracked",
        f,
        p,
        `extension of ${m[0]}: calls inside it cannot be followed`,
      );
    } else if (/\b(?:as|is)\s*[?!]?\s*$/.test(before)) {
      add(
        "G7-engine-untracked",
        f,
        p,
        `cast to ${m[0]}: the value cannot be followed`,
      );
    } else if ("(,<[".includes(prev) || /^\s*[?!]?\s*[\]>]/.test(after)) {
      add(
        "G7-engine-untracked",
        f,
        p,
        `${m[0]} inside a tuple, collection, generic or function type: the value cannot be followed`,
      );
    }
  }
  for (const fr of f.frames) {
    if (fr.kind !== "type") continue;
    const head = f.code.slice(fr.declPos, fr.open);
    if (
      new RegExp(`:[^{]*\\b(?:${[...model.types].join("|")})\\b`).test(head)
    ) {
      add(
        "G7-engine-untracked",
        f,
        fr.declPos,
        `type ${fr.name} inherits from an engine type`,
      );
    }
  }
}

// ------------------------------------------------------------ the checks

function caseArms(file, sw) {
  const arms = [];
  const re = /\b(case|default)\b/g;
  re.lastIndex = sw.open + 1;
  for (let m; (m = re.exec(file.code)) && m.index < sw.close; ) {
    if (frameAt(file, m.index) !== sw) continue;
    const before = file.code.slice(Math.max(0, m.index - 12), m.index);
    if (/(?:\b(?:if|guard|while|for)\s*|,\s*)$/.test(before)) continue;
    let j = m.index + m[1].length;
    let depth = 0;
    for (; j < sw.close; j++) {
      const c = file.code[j];
      if (c === "(" || c === "[") depth++;
      else if (c === ")" || c === "]") depth--;
      else if (c === ":" && depth === 0) break;
    }
    const label = file.code.slice(m.index + m[1].length, j);
    const literalOnly =
      m[1] === "case" && /^\s*"\s*"(?:\s*,\s*"\s*")*\s*$/.test(label);
    const names = literalOnly
      ? literalsIn(file, m.index, j).map((s) =>
          s.interpolated ? null : s.value,
        )
      : [];
    arms.push({ kind: m[1], p: m.index, body: j + 1, names, literalOnly });
  }
  arms.forEach((a, i) => {
    a.end = i + 1 < arms.length ? arms[i + 1].p : sw.close;
  });
  return arms;
}

function switchOn(file, fn, subject) {
  return file.frames.find(
    (f) =>
      f.kind === "control" &&
      f.name === "switch" &&
      funcAt(file, f.open) === fn &&
      new RegExp(`^switch\\s+${subject}\\s*$`).test(
        file.code.slice(f.declPos, f.open).trim(),
      ),
  );
}

function onlyFunc(file, name) {
  const found = file.frames.filter((f) => f.kind === "func" && f.name === name);
  if (found.length !== 1) {
    throw new InputError(
      `${file.rel}: expected one func ${name}, found ${found.length}`,
    );
  }
  return found[0];
}

function literalArg(file, from, to, call) {
  const re = new RegExp(`\\b${call}\\s*\\(\\s*(?=")`, "g");
  re.lastIndex = from;
  const values = [];
  for (let m; (m = re.exec(file.code)) && m.index < to; ) {
    const s = file.strings.get(m.index + m[0].length);
    if (s && !s.interpolated) values.push(s.value);
  }
  return values;
}

/**
 * True when the call whose `(` is at `open` names its command statically: a
 * plain e2ee_ literal, or `cond ? "e2ee_a" : "e2ee_b"`.
 */
function staticCommand(fe, open) {
  if (fe.code[open] !== "(") return false;
  let end = open + 1;
  for (let depth = 0; end < fe.code.length; end++) {
    const c = fe.code[end];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) break;
      depth--;
    } else if (c === "," && depth === 0) break;
  }
  const lits = literalsIn(fe, open + 1, end);
  if (
    !lits.length ||
    lits.some((s) => s.interpolated || !/^e2ee_[a-z0-9_]+$/.test(s.value))
  ) {
    return false;
  }
  // Each literal becomes one backtick, so only the shape around them is
  // left (no other backtick can remain: a template is a literal here, or it
  // is interpolated and already refused above).
  let shape = "";
  let at = open + 1;
  for (const s of lits) {
    shape += fe.code.slice(at, s.start) + "`";
    at = s.end;
  }
  shape += fe.code.slice(at, end);
  return /^\s*`\s*$/.test(shape) || /^[^"'`?:]*\?\s*`\s*:\s*`\s*$/.test(shape);
}

/**
 * Lexed TS in [from, to) as comparable text: comments gone, whitespace kept
 * only between two word characters (or a repeated `+`/`-`), a comma before a
 * closer dropped, each literal as its JSON-quoted value. null when an
 * interpolated template or a regex literal (the lexer blanks its body and
 * keeps no value) is in range: never equal to a pin.
 */
function flatTs(file, from, to) {
  const word = (c) => c !== undefined && /[\w$#]/.test(c);
  const squeeze = (s) => {
    const t = s.replace(/\s+/g, " ").trim();
    let out = "";
    for (let i = 0; i < t.length; i++) {
      const [a, b] = [t[i - 1], t[i + 1]];
      if (t[i] !== " ") out += t[i];
      else if ((word(a) && word(b)) || (a === b && (a === "+" || a === "-")))
        out += " ";
    }
    return out.replace(/,([)\]}])/g, "$1");
  };
  const parts = [];
  let at = from;
  for (const s of literalsIn(file, from, to)) {
    if (s.interpolated || s.end > to) return null;
    parts.push(squeeze(file.code.slice(at, s.start)), JSON.stringify(s.value));
    at = s.end;
  }
  parts.push(squeeze(file.code.slice(at, to)));
  // A blanked regex squeezes to `//`; code has no other way to make one.
  if (parts.some((p, i) => i % 2 === 0 && p.includes("//"))) return null;
  return parts.join("");
}

/** Each match of the global `re` in fe's lexed code within [from, to). */
function tsMatches(fe, re, from = 0, to = fe.code.length) {
  return [...fe.code.slice(from, to).matchAll(re)].map((m) => ({
    at: from + m.index,
    end: from + m.index + m[0].length,
    group: (k) => from + m.indices[k][0],
  }));
}

/** True when no `{` opened in (open, p) is still open at p. */
function topLevelAt(fe, open, p) {
  for (let k = open + 1; k < p; k++) {
    if (fe.code[k] === "{" && fe.match.get(k) > p) return false;
  }
  return true;
}

/**
 * Why CapacitorTransport's `this.#plugin.textCapability(` calls (offsets
 * `calls`; `cls` = the class body braces) are not proven Android-only; an
 * empty list = proven. The chain is ANDROID_ONLY_PLUGIN_METHODS' doc.
 */
function textCapabilityGuard(fe, cls, calls) {
  const P = TEXT_CAPABILITY_PIN;
  const why = [];
  const line = (p) => `line ${fe.line(p)}`;
  const only = (what, found) => {
    if (found.length === 1) {
      const { at, end } = found[0];
      return { at, open: end - 1, close: fe.match.get(end - 1) };
    }
    why.push(`${what} is defined ${found.length} times, not once`);
    return null;
  };
  const inside = (p, d) => d !== null && d.open < p && p < d.close;
  const pinned = (d, pin) =>
    d !== null && flatTs(fe, d.open, d.close + 1) === pin;

  // 1. The plugin call, once, in the pinned wrapper.
  const wrapper = only(
    "CapacitorTransport's async textCapability()",
    tsMatches(fe, P.wrapper, cls.open, cls.close),
  );
  if (wrapper && !pinned(wrapper, P.wrapperBody)) {
    why.push("the async textCapability() wrapper body is not the pinned one");
  }
  if (calls.length !== 1 || !inside(calls[0], wrapper)) {
    why.push(
      `this.#plugin.textCapability( must appear once, inside the wrapper (found ${calls.length})`,
    );
  }

  // 2. The wrapper's one caller.
  const caller = only("#protectedAndroidProbe()", tsMatches(fe, P.caller));
  if (caller && !pinned(caller, P.callerBody)) {
    why.push("the #protectedAndroidProbe() body is not the pinned one");
  }
  const type = only("type E2eeCapacitorPlugin", tsMatches(fe, P.pluginType));
  const wrapperName = wrapper && fe.code.indexOf("textCapability", wrapper.at);
  for (const m of fe.code.matchAll(/(?<![\w$])textCapability(?![\w$])/g)) {
    const p = m.index;
    if (
      p !== wrapperName &&
      !inside(p, type) &&
      !inside(p, wrapper) &&
      !inside(p, caller)
    ) {
      why.push(`textCapability is named at ${line(p)}, outside its chain`);
    }
  }
  for (const s of fe.strings.values()) {
    if (s.value.includes("textCapability")) {
      why.push(`a string literal at ${line(s.start)} names textCapability`);
    }
  }

  // 3. The caller's one call, under `android ?`.
  const decide = only("#protectedPlatformDecide()", tsMatches(fe, P.decide));
  const guards = decide
    ? tsMatches(fe, P.guard, decide.open, decide.close)
    : [];
  const callerName =
    caller && fe.code.indexOf("#protectedAndroidProbe", caller.at);
  const named = [...fe.code.matchAll(/#protectedAndroidProbe(?![\w$])/g)].map(
    (m) => m.index,
  );
  if (
    guards.length !== 1 ||
    named.length !== 2 ||
    !named.includes(callerName) ||
    !named.includes(guards[0].group(2))
  ) {
    why.push(
      "#protectedAndroidProbe must be named only at its definition and in one `android ? this.#protectedAndroidProbe() :` in #protectedPlatformDecide()",
    );
  }

  // 4. `android`: the pinned const, read-only, top level, before the call.
  if (decide) {
    const decls = tsMatches(fe, P.guardDecl, decide.open, decide.close);
    const allowed = new Set([
      ...decls.map((d) => d.group(1)),
      ...guards.map((g) => g.group(1)),
      ...tsMatches(fe, P.guardRead, decide.open, decide.close).map((r) =>
        r.group(1),
      ),
    ]);
    if (
      decls.length !== 1 ||
      !topLevelAt(fe, decide.open, decls[0].at) ||
      (guards.length === 1 && decls[0].at > guards[0].at)
    ) {
      why.push(
        "#protectedPlatformDecide() must declare `const android = this.#protectedPlatformInput().androidProbe !== null;` once, at its top level, before the probe call",
      );
    }
    const body = fe.code.slice(decide.open, decide.close);
    for (const m of body.matchAll(/(?<![\w$#.])android(?![\w$])/g)) {
      const p = decide.open + m.index;
      if (!allowed.has(p)) {
        why.push(
          `android is rebound or read another way at ${line(p)} (only \`android ?\` and \`if (android)\` may read it)`,
        );
      }
    }
  }

  // 5. androidProbe is null off Android.
  const input = only("#protectedPlatformInput()", tsMatches(fe, P.input));
  if (input && !pinned(input, P.inputBody)) {
    why.push(
      'the #protectedPlatformInput() body is not the pinned one (androidProbe must stay null unless Capacitor.getPlatform() is "android")',
    );
  }
  return why;
}

/**
 * Why CapacitorTransport's `this.#plugin.<method>(` calls of an Android file
 * transfer are not proven Android-only; an empty list = proven. The rules are
 * ANDROID_ONLY_PLUGIN_METHODS' doc.
 */
function fileTransferGuard(method, fe, cls, calls) {
  const why = [];
  const line = (p) => `line ${fe.line(p)}`;
  const inside = (p, d) => d !== null && d.open < p && p < d.close;
  const block = (what, re) => {
    const found = tsMatches(fe, re);
    if (found.length === 1) {
      const open = found[0].end - 1;
      return { open, close: fe.match.get(open) };
    }
    why.push(`${what} is defined ${found.length} times, not once`);
    return null;
  };

  // 1. The pinned wrapper, whole.
  let wrapper = null;
  const defs = tsMatches(
    fe,
    new RegExp(String.raw`(?<![\w$#.])async\s+${method}\s*\(`, "g"),
    cls.open,
    cls.close,
  );
  if (defs.length !== 1) {
    why.push(`its wrapper is defined ${defs.length} times, not once`);
  } else {
    const { at, end } = defs[0];
    const open = fe.code.indexOf("{", fe.match.get(end - 1));
    const close = fe.match.get(open);
    wrapper = { open: at, close };
    if (flatTs(fe, at, close + 1) !== FILE_TRANSFER_PIN[method]) {
      why.push("its wrapper is not the pinned one");
    }
  }

  // 2. The plugin call, once, in the wrapper.
  if (calls.length !== 1 || !inside(calls[0], wrapper)) {
    why.push(
      `this.#plugin.${method}( must appear once, inside the wrapper (found ${calls.length})`,
    );
  }

  // 3. No other way to the plugin method.
  const type = block(
    "type E2eeCapacitorPlugin",
    /(?<![\w$#.])type\s+E2eeCapacitorPlugin\s*=\s*\{/dg,
  );
  const transport = block(
    "interface NativeTransport",
    /(?<![\w$#.])interface\s+NativeTransport\s*\{/dg,
  );
  for (const m of fe.code.matchAll(
    new RegExp(String.raw`(?<![\w$])${method}(?![\w$])`, "g"),
  )) {
    const p = m.index;
    const through = /(?<![\w$#.])this\s*\.\s*#transport\s*\.\s*$/.test(
      fe.code.slice(Math.max(0, p - 80), p),
    );
    if (
      !through &&
      !inside(p, wrapper) &&
      !inside(p, type) &&
      !inside(p, transport)
    ) {
      why.push(`${method} is named at ${line(p)}, outside its chain`);
    }
  }
  for (const s of fe.strings.values()) {
    if (s.value.includes(method)) {
      why.push(`a string literal at ${line(s.start)} names ${method}`);
    }
  }

  // 4. `Capacitor` is Capacitor's.
  const imports = tsMatches(
    fe,
    /(?<![\w$#.])import\s*\{[^{}]*(?<![\w$])Capacitor(?![\w$])[^{}]*\}\s*from\s*/dg,
  );
  const aliased =
    /(?<![\w$])(?:as\s+Capacitor|Capacitor\s+as)(?![\w$])/.test(fe.code) ||
    /(?<![\w$#.])(?:const|let|var|class|function|enum|namespace)\s+Capacitor(?![\w$])/.test(
      fe.code,
    );
  if (
    imports.length !== 1 ||
    fe.strings.get(imports[0].end)?.value !== "@capacitor/core" ||
    aliased
  ) {
    why.push('Capacitor is not the one import from "@capacitor/core"');
  }
  return why;
}

// --------------------------------------------- G8b reachability call graph

const RECOVERY_CREATE = [
  "recoveryOpen",
  "recoveryClosed",
  "recoveryCreate",
  "recoveryRotate",
  "recoveryFinish",
  "backupTakePendingUpload",
  "recoveryDiscardPending",
];
const RECOVERY_RESTORE = [
  "recoveryOpen",
  "recoveryClosed",
  "recoveryRestore",
  "recoveryFinish",
  "backupTakePendingRepublish",
];
/** Root → the native-only methods it may reach. Any other root: none. */
const ROOT_MAY_REACH = {
  "E2eePlugin.backupCreate(_:)": RECOVERY_CREATE,
  "E2eePlugin.backupRotate(_:)": RECOVERY_CREATE,
  "E2eePlugin.backupRestore(_:)": RECOVERY_RESTORE,
  "E2eePlugin.attachmentUpload(_:)": ["attachmentCiphertext"],
  "E2eePlugin.attachmentFetch(_:)": ["attachmentStore"],
  "E2eePlugin.nativeJob[e2ee_attachment_copy_image]": ["attachmentForExport"],
  "E2eePlugin.nativeJob[e2ee_attachment_save]": [
    "attachmentExportName",
    "attachmentForExport",
  ],
  "E2eePlugin.runSave[e2ee_attachment_save_chunked]": [
    "attachmentSaveName",
    "attachmentSaveLocalId",
    "attachmentSaveToDir",
  ],
  "AttachmentSchemeHandler.webView(_:start:)": ["serveAttachmentForRender"],
  "SlogaBridgeViewController.webViewConfiguration(for:)": [
    "serveAttachmentForRender",
  ],
};
/**
 * Every function (graph node) that can reach a native-only method, from a
 * root or not. Pinned so a closure captured at setup and called later, which
 * root reachability cannot see, still has to be listed here to exist.
 */
const NATIVE_ONLY_CALLERS = [
  "AttachmentSchemeHandler.init(decrypt:)",
  "serveFromEngine(_:_:)",
  "SlogaBridgeViewController.webViewConfiguration(for:)",
  "AttachmentTransfer.upload(localId:url:authHeader:authValue:recipientsJson:)",
  "AttachmentTransfer.fetch(localId:url:authHeader:authValue:)",
  "AttachmentTransfer.copyImage(messageId:idx:)",
  "AttachmentTransfer.save(messageId:idx:)",
  "ChunkedSave.saveChunked(messageId:idx:progress:)",
  "E2eePlugin.attachmentUpload(_:)",
  "E2eePlugin.attachmentFetch(_:)",
  "E2eePlugin.backupCreate(_:)",
  "E2eePlugin.backupRotate(_:)",
  "E2eePlugin.backupRestore(_:)",
  "E2eePlugin.nativeJob[e2ee_attachment_copy_image]",
  "E2eePlugin.nativeJob[e2ee_attachment_save]",
  "E2eePlugin.runSave[e2ee_attachment_save_chunked]",
  "RecoverySheet.runCreateOrRotate(rotate:userId:)",
  "RecoverySheet.runRestore(userId:blobsJson:)",
  "RecoverySheet.createLoop(_:flow:mode:generation:)",
  "RecoverySheet.restoreLoop(_:flow:generation:)",
  "RecoverySheet.openFlow(_:mode:userId:blobsJson:)",
  "RecoverySheet.mintCode(_:rotate:)",
  "RecoverySheet.restoreWithCode(_:code:)",
  "RecoverySheet.finishFlow(_:)",
  "RecoverySheet.closeFlow(_:generation:)",
  "RecoverySheet.courierUpload(_:flow:outcome:mode:)",
  "RecoverySheet.discardMintedState(_:)",
  "RecoverySheet.takeRepublish(_:)",
];
/** Native export entry points: every function-level return is one of these. */
const FIXED_RESOLVES = {
  "AttachmentTransfer.copyImage(messageId:idx:)": ["null"],
  "AttachmentTransfer.save(messageId:idx:)": ["true", "false"],
  // Never the path attachmentSaveToDir answers.
  "ChunkedSave.saveChunked(messageId:idx:progress:)": [
    "saved",
    "dismissed",
  ],
};
/**
 * Extra names a generic arm may return besides its own engine call, each
 * with the one call it must be bound from (audit S6 MINOR-1: a name alone
 * let `if let orphaned = <anything>` through).
 */
const ARM_RETURN_EXTRAS = {
  e2ee_backup_refresh_if_due: {
    orphaned: "RecoverySheet.takeOrphanedBundle",
  },
};
/**
 * The function-typed STORED properties of these sources (a closure type, a
 * collection or optional of one, or a typealias of one), as `Type.name`.
 * Any other one, initialized or not, is G8b-stash: a closure parked in a
 * stored property and called later is a path the call graph cannot follow.
 * Computed properties are not storage and are not listed.
 */
const STORED_CLOSURES = [
  "AttachmentSchemeHandler.decrypt",
  "FlowRegistry.provider",
  "FlowRegistry.waitingHook",
  // Phase 2 key push: the injectable delivery closure and the shared relay
  // built from one (KeysChangedRelay.swift; G8b-event pins what it emits).
  "KeysChangedRelay.deliver",
  "KeysChangedRelay.shared",
  "NativeConfirmPresenter.presenter",
  "RecoverySheetController.dismissWaiters",
  "WorkerPool.jobs",
];
/** Raw FFI in the sources: everything goes through the generated E2eeEngine. */
const RAW_FFI =
  /\bimport\s+(?:(?:class|struct|enum|protocol|func|var|let|typealias)\s+)?acutest_e2ee_iosFFI\b|\bacutest_e2ee_iosFFI\b|\buniffi\w*|\bffi_acutest_\w*|\bRustCallStatus\b|\brustCall\w*|\bRustBuffer\b|\bForeignBytes\b|\bFfiConverter\w*|@_silgen_name\b|@_cdecl\b|\bdl(?:sym|open)\b/g;
const RAW_FFI_LITERAL = /uniffi|ffi_acutest_|acutest_e2ee_iosFFI/;
/** `@objc func m(_ call: CAPPluginCall)`: a method Capacitor can call. */
const OBJC_PLUGIN_CALL =
  /@objc(?:\([^)]*\))?(?:\s+(?:public|internal|open|final|dynamic))*\s+func\s+(\w+)\s*\(\s*_\s+\w+\s*:\s*CAPPluginCall\s*\)/g;

function subtractRanges(ranges, cut) {
  const out = [];
  for (const [a, b] of ranges) {
    if (cut[1] <= a || cut[0] >= b) out.push([a, b]);
    else {
      if (a < cut[0]) out.push([a, cut[0]]);
      if (cut[1] < b) out.push([cut[1], b]);
    }
  }
  return out;
}

/** `(label:label:)` of a func/init declaration at `declPos`, "" for none. */
function selectorOf(file, declPos) {
  const head =
    /^(?:func\s+\w+|init\s*[?!]?|subscript)\s*(?:<[^>{]*>)?\s*\(/.exec(
      file.code.slice(declPos, declPos + 300),
    );
  if (!head) return "";
  const open = declPos + head[0].length - 1;
  const params = file.code.slice(open + 1, file.match.get(open));
  const labels = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= params.length; i++) {
    const c = params[i];
    if (c === "(" || c === "[" || c === "<") depth++;
    else if (c === ")" || c === "]" || (c === ">" && params[i - 1] !== "-")) {
      depth--;
    } else if ((c === "," && depth === 0) || i === params.length) {
      const label = /^\s*(?:@\w+\s+)*([A-Za-z_]\w*)/.exec(
        params.slice(start, i),
      );
      if (label) labels.push(`${label[1]}:`);
      start = i + 1;
    }
  }
  return `(${labels.join("")})`;
}

/** End of a stored property's initializer starting at `from` (after `=`). */
function initializerEnd(code, match, from) {
  let k = skipSpace(code, from);
  while (k < code.length) {
    const c = code[k];
    if (c === "(" || c === "[" || c === "{") {
      k = match.get(k) + 1;
      continue;
    }
    if (c === ")" || c === "]" || c === "}" || c === ";") return k;
    if (c === "\n") {
      const next = skipSpace(code, k);
      if (!".+-*/?:&|".includes(code[next])) return k;
      k = next;
      continue;
    }
    k++;
  }
  return k;
}

function buildGraph(ctx) {
  const {
    swift,
    plugin,
    runGeneric,
    armNames,
    nativeJob,
    nativeArms,
    runCallPlane,
    callArmNames,
    runSave,
    saveArmNames,
  } = ctx;
  const nodes = [];
  const typeAt = (f, p) =>
    frameAt(f, p, (fr) => fr.kind === "type")?.name ?? null;
  // An accessor block (`get {`, `didSet {`) belongs to its property. A
  // DECLARED `func get(…)` is a function like any other: PasskeyPlugin's
  // `get` plugin method is one, and must be a node (and a root).
  const callable = (f, fr) =>
    fr.kind === "func" &&
    (!ACCESSORS.has(fr.name) || f.code.startsWith("func", fr.declPos));
  const byFrame = new Map();
  const types = new Set();

  for (const f of swift) {
    for (const t of f.frames) if (t.kind === "type") types.add(t.name);
    for (const fr of f.frames) {
      if (!callable(f, fr)) continue;
      let ranges = [[fr.declPos, fr.close + 1]];
      for (const inner of f.frames) {
        if (
          inner !== fr &&
          callable(f, inner) &&
          inner.declPos > fr.declPos &&
          inner.close < fr.close
        ) {
          ranges = subtractRanges(ranges, [inner.declPos, inner.close + 1]);
        }
      }
      const type = typeAt(f, fr.declPos);
      const node = {
        id: `${type ? `${type}.` : ""}${fr.name}${selectorOf(f, fr.declPos)}`,
        name: fr.name,
        type,
        file: f,
        p: fr.declPos,
        ranges,
        frame: fr,
      };
      nodes.push(node);
      byFrame.set(fr, node);
    }
    // Stored-property initializers outside any function.
    for (const m of f.code.matchAll(/\b(?:let|var)\s+([A-Za-z_]\w*)\b/g)) {
      if (funcAt(f, m.index)) continue;
      let k = m.index + m[0].length;
      let start = -1;
      while (k < f.code.length) {
        const c = f.code[k];
        if (c === "(" || c === "[") k = f.match.get(k) + 1;
        else if (c === "=" && f.code[k + 1] !== "=") {
          start = k + 1;
          break;
        } else if (c === "{" || c === "\n" || c === ";") break;
        else k++;
      }
      if (start < 0) continue;
      const type = typeAt(f, m.index);
      nodes.push({
        id: `${type ? `${type}.` : ""}${m[1]}`,
        name: m[1],
        type,
        file: f,
        p: m.index,
        ranges: [[start, initializerEnd(f.code, f.match, start)]],
      });
    }
  }

  // One node per generic and native arm; the switch owners keep the rest.
  const armNodes = (owner, arms, label) => {
    const node = byFrame.get(owner);
    return arms.map((a) => {
      node.ranges = subtractRanges(node.ranges, [a.body, a.end]);
      const arm = {
        id: `E2eePlugin.${label}[${a.names[0] ?? "?"}]`,
        name: null,
        type: "E2eePlugin",
        file: plugin,
        p: a.p,
        ranges: [[a.body, a.end]],
        arm: a.names[0],
      };
      nodes.push(arm);
      return arm;
    });
  };
  const genericArmNodes = armNodes(
    runGeneric,
    [...armNames.values()],
    "runGeneric",
  );
  const nativeArmNodes = armNodes(nativeJob, nativeArms, "nativeJob");
  const callArmNodes = armNodes(
    runCallPlane,
    [...callArmNames.values()],
    "runCallPlane",
  );
  // Phase 4 renderer R1: the streamed save's mux, like nativeJob (its arm
  // is the one root that may reach the save methods).
  const saveArmNodes = runSave
    ? armNodes(runSave, [...saveArmNames.values()], "runSave")
    : [];
  const dispatchers = new Map([
    [byFrame.get(runGeneric), genericArmNodes],
    [byFrame.get(nativeJob), nativeArmNodes],
    [byFrame.get(runCallPlane), callArmNodes],
  ]);
  if (runSave) dispatchers.set(byFrame.get(runSave), saveArmNodes);
  const callNode = byFrame.get(ctx.objc.get("call")?.frame);

  const byName = new Map();
  for (const n of nodes) {
    if (!n.name) continue;
    if (!byName.has(n.name)) byName.set(n.name, []);
    byName.get(n.name).push(n);
  }
  const ofType = (type, name) =>
    (byName.get(name) ?? []).filter((n) => n.type === type);
  const NOT_A_USE =
    /\b(?:func|let|var|case|class|struct|enum|extension|protocol|typealias)\s+$/;
  // Class → its first inherited name, when that is a type of these sources.
  const superclasses = new Map();
  for (const f of swift) {
    for (const t of f.frames) {
      if (t.kind !== "type" || !f.code.startsWith("class", t.declPos)) continue;
      const first = /:\s*([A-Za-z_]\w*)/.exec(f.code.slice(t.declPos, t.open));
      if (first && types.has(first[1])) superclasses.set(t.name, first[1]);
    }
  }

  // Edges: every reference to a function or property name, resolved by name.
  for (const n of nodes) {
    const out = new Set();
    const code = n.file.code;
    for (const [a, b] of n.ranges) {
      const re = /\b[A-Za-z_]\w*\b/g;
      re.lastIndex = a;
      for (let m; (m = re.exec(code)) && m.index < b; ) {
        const name = m[0];
        const after = code.slice(
          m.index + name.length,
          m.index + name.length + 12,
        );
        const before = code.slice(Math.max(0, m.index - 60), m.index);
        if (types.has(name)) {
          if (/^\s*(?:\(|\.\s*init\b)/.test(after)) {
            for (const t of ofType(name, "init")) out.add(t);
          }
          continue;
        }
        if (!byName.has(name)) continue;
        if (/^\s*:(?!:)/.test(after) || NOT_A_USE.test(before)) continue;
        let targets;
        const dotted = /\.\s*$/.test(before);
        const receiver = /([A-Za-z_]\w*)\s*[?!]?\s*\.\s*$/.exec(before)?.[1];
        // Phase 4 send side: `engine.attachmentUpload(` in a send arm is the
        // engine's method, not the plugin's older one-shot method of the
        // same name. Only there: those arms are pinned whole and their
        // mux's `engine` is pinned to E2eeRuntime's engine.
        if (
          n.file === plugin &&
          dotted &&
          /\bengine\s*\.\s*$/.test(before) &&
          Object.values(UPLOAD_TARGETS).includes(name) &&
          (ctx.uploadArms ?? []).some(([a2, b2]) => a2 <= m.index && m.index < b2)
        ) {
          continue;
        }
        if (dotted && receiver === "super") {
          // Only a superclass declared in these sources has code here; an
          // SDK superclass's own method is not ours (no fallback).
          const parent = superclasses.get(n.type);
          for (const t of parent ? ofType(parent, name) : []) out.add(t);
          continue;
        } else if (dotted && (receiver === "self" || receiver === "Self")) {
          targets = ofType(n.type, name);
        } else if (dotted && receiver && types.has(receiver)) {
          targets = ofType(receiver, name);
        } else if (dotted) {
          targets = byName.get(name);
        } else {
          targets = [...ofType(n.type, name), ...ofType(null, name)];
        }
        if (!targets.length) targets = byName.get(name);
        for (const t of targets) {
          if (dispatchers.has(t)) {
            if (n === callNode) continue;
            for (const arm of dispatchers.get(t)) out.add(arm);
          }
          out.add(t);
        }
      }
    }
    out.delete(n);
    n.edges = [...out];
    n.sinks = new Set();
    for (const [a, b] of n.ranges) {
      const text = code.slice(a, b);
      for (const method of Object.keys(NATIVE_ONLY)) {
        if (new RegExp(`\\b${method}\\b`).test(text)) n.sinks.add(method);
      }
    }
  }

  // Roots: the plugin's entries (call split into its arms) and every
  // method WebKit or Capacitor calls into.
  const roots = [];
  const addRoot = (n) => n && !roots.includes(n) && roots.push(n);
  addRoot(callNode);
  addRoot(byFrame.get(runGeneric));
  addRoot(byFrame.get(nativeJob));
  addRoot(byFrame.get(runCallPlane));
  genericArmNodes.forEach(addRoot);
  nativeArmNodes.forEach(addRoot);
  callArmNodes.forEach(addRoot);
  if (runSave) addRoot(byFrame.get(runSave));
  saveArmNodes.forEach(addRoot);
  for (const [name, o] of ctx.objc)
    if (name !== "call") addRoot(byFrame.get(o.frame));
  // Any Capacitor-callable method of ANY file (the SlogaCallAudio plugin's
  // start/stop, phase 2) is a webview entry too.
  for (const f of swift) {
    for (const m of f.code.matchAll(OBJC_PLUGIN_CALL)) {
      const declPos = m.index + m[0].indexOf("func");
      const fr = f.frames.find(
        (x) => x.kind === "func" && x.declPos === declPos,
      );
      if (fr) addRoot(byFrame.get(fr));
    }
  }
  for (const n of nodes) {
    if (n.name === "webView" || n.name === "userContentController") addRoot(n);
    if (!n.frame) continue;
    const type = frameAt(n.file, n.p, (fr) => fr.kind === "type");
    // The NativeConfirm and NativeKeysChanged callbacks: core calls them
    // during webview commands.
    if (
      ((n.name === "confirm" &&
        /:[^{]*\bNativeConfirm\b/.test(
          type ? n.file.code.slice(type.declPos, type.open) : "",
        )) ||
        (n.name === "keysChanged" &&
          /:[^{]*\bNativeKeysChanged\b/.test(
            type ? n.file.code.slice(type.declPos, type.open) : "",
          )) ||
        (n.name === "onProgress" &&
          new RegExp(`:[^{]*\\b${PROGRESS.protocol}\\b`).test(
            type ? n.file.code.slice(type.declPos, type.open) : "",
          ))) &&
      type
    ) {
      addRoot(n);
    }
    const head = n.file.code.slice(n.file.code.lastIndexOf("\n", n.p) + 1, n.p);
    if (
      type &&
      /:\s*[^{]*\bCAP\w+/.test(n.file.code.slice(type.declPos, type.open)) &&
      /\boverride\b/.test(head)
    ) {
      addRoot(n);
    }
  }
  return { nodes, roots };
}

/** Shortest path from `from` to a node satisfying `goal`, as a node list. */
function pathTo(from, goal) {
  const parent = new Map([[from, null]]);
  const queue = [from];
  while (queue.length) {
    const n = queue.shift();
    if (goal(n)) {
      const path = [];
      for (let x = n; x; x = parent.get(x)) path.unshift(x);
      return path;
    }
    for (const e of n.edges) {
      if (!parent.has(e)) {
        parent.set(e, n);
        queue.push(e);
      }
    }
  }
  return null;
}

function checkReach(ctx, add) {
  const { nodes, roots } = buildGraph(ctx);
  const show = (path, method) =>
    `${path.map((n) => n.id).join(" -> ")} -> ${method}`;

  // (a) From each root, only the native-only methods that root may reach.
  for (const root of roots) {
    const allowed = has(ROOT_MAY_REACH, root.id) ? ROOT_MAY_REACH[root.id] : [];
    const seen = new Set([root]);
    const queue = [root];
    while (queue.length) {
      const n = queue.shift();
      for (const e of n.edges) {
        if (!seen.has(e)) {
          seen.add(e);
          queue.push(e);
        }
      }
    }
    const reported = new Set();
    for (const n of seen) {
      for (const method of n.sinks) {
        if (allowed.includes(method) || reported.has(method)) continue;
        reported.add(method);
        const path = pathTo(root, (x) => x.sinks.has(method));
        add(
          "G8b-reach",
          root.file,
          root.p,
          `${show(path, method)} (root may reach: ${allowed.join(", ") || "none"})`,
        );
      }
    }
  }

  // (b) Every function that can reach a native-only method is pinned.
  const reaches = new Set(nodes.filter((n) => n.sinks.size));
  for (let changed = true; changed; ) {
    changed = false;
    for (const n of nodes) {
      if (!reaches.has(n) && n.edges.some((e) => reaches.has(e))) {
        reaches.add(n);
        changed = true;
      }
    }
  }
  for (const n of reaches) {
    if (NATIVE_ONLY_CALLERS.includes(n.id)) continue;
    const path = pathTo(n, (x) => x.sinks.size > 0);
    const last = path[path.length - 1];
    add(
      "G8b-reach",
      n.file,
      n.p,
      `${show(path, [...last.sinks].join("|"))} (not a listed native-only caller)`,
    );
  }
  for (const id of NATIVE_ONLY_CALLERS) {
    if (![...reaches].some((n) => n.id === id)) {
      add(
        "G8b-reach",
        null,
        null,
        `listed native-only caller ${id} not found or reaches nothing; update the list`,
      );
    }
  }

  // (d) G8b-frame-keys: callFrameKeys (frame-key material, the one key
  // egress) is reachable ONLY from runCallPlane's own arm. Every node that
  // names it, or can reach a node that names it, must be that arm: a helper,
  // a stored closure, a second arm or another root calling runCallPlane (a
  // dispatcher edge reaches every arm) all fail.
  const fkRe = new RegExp(`\\b${FRAME_KEYS_METHOD}\\b`);
  const fkNames = new Set(
    nodes.filter((n) =>
      n.ranges.some(([a, b]) => fkRe.test(n.file.code.slice(a, b))),
    ),
  );
  const fkReach = new Set(fkNames);
  for (let changed = true; changed; ) {
    changed = false;
    for (const n of nodes) {
      if (!fkReach.has(n) && n.edges.some((e) => fkReach.has(e))) {
        fkReach.add(n);
        changed = true;
      }
    }
  }
  for (const n of fkReach) {
    if (n.id === FRAME_KEYS_ARM) continue;
    const path = pathTo(n, (x) => fkNames.has(x));
    add(
      "G8b-frame-keys",
      n.file,
      n.p,
      `${show(path, FRAME_KEYS_METHOD)} (only ${FRAME_KEYS_ARM} may reach ${FRAME_KEYS_METHOD})`,
    );
  }
  if (![...fkNames].some((n) => n.id === FRAME_KEYS_ARM)) {
    add(
      "G8b-frame-keys",
      ctx.plugin,
      null,
      `${FRAME_KEYS_ARM} not found or does not name ${FRAME_KEYS_METHOD}`,
    );
  }

  // (e) G8b-pin: the ONLY node of the call graph that names
  // pinAutumnBases is E2eeRuntime.engine(), the engine's one construction
  // site. Every command reaches engine(), and so the pin, but only through
  // a construction: the pin runs once per engine, before any caller holds
  // it, with the Info.plist value, and the core refuses any later pin. No
  // other function (load(), the mux, an arm, an @objc method, a helper) can
  // reach the pin except by building the engine.
  if (ctx.pinOn) {
    const pinRe = new RegExp(`\\b${PIN.method}\\b`);
    const pinNames = nodes.filter((n) =>
      n.ranges.some(([a, b]) => pinRe.test(n.file.code.slice(a, b))),
    );
    const isHome = (n) =>
      n.file.rel === PIN.file && n.type === PIN.type && n.name === PIN.fn;
    for (const n of pinNames) {
      if (isHome(n)) continue;
      add(
        "G8b-pin",
        n.file,
        n.p,
        `${n.id} names ${PIN.method}; only ${PIN.home} may (the pin is reachable only through the engine's construction)`,
      );
    }
    if (!pinNames.some(isHome)) {
      add(
        "G8b-pin",
        ctx.plugin,
        null,
        `${PIN.home} not found or does not name ${PIN.method}`,
      );
    }
  }

  // (c) What those paths can hand back to the webview.
  const returnsIn = (n, owner) => {
    const found = [];
    const code = n.file.code;
    for (const [a, b] of n.ranges) {
      const re = /\breturn\b/g;
      re.lastIndex = a;
      for (let m; (m = re.exec(code)) && m.index < b; ) {
        if (bodyAt(n.file, m.index) !== owner) continue;
        const end = initializerEnd(code, n.file.match, m.index + 6);
        found.push({ p: m.index, from: m.index + 6, to: end });
      }
    }
    return found;
  };
  for (const n of nodes) {
    if (!has(FIXED_RESOLVES, n.id)) continue;
    const fixed = FIXED_RESOLVES[n.id];
    for (const r of returnsIn(n, n.frame)) {
      const expr = n.file.code.slice(r.from, r.to).trim();
      const lit = n.file.strings.get(skipSpace(n.file.code, r.from));
      if (!/^"\s*"$/.test(expr) || !lit || !fixed.includes(lit.value)) {
        add(
          "G8b-return",
          n.file,
          r.p,
          `${n.id} may only return ${fixed.map((v) => `"${v}"`).join(" or ")}`,
        );
      }
    }
  }
  for (const id of Object.keys(FIXED_RESOLVES)) {
    if (!nodes.some((n) => n.id === id)) {
      add(
        "G8b-return",
        null,
        null,
        `pinned native export ${id} not found; update FIXED_RESOLVES`,
      );
    }
  }
  const readers = new Set(
    ctx.plugin.frames
      .filter(
        (f) =>
          f.kind === "func" &&
          frameAt(ctx.plugin, f.declPos, (t) => t.kind === "type")?.name ===
            "E2eeCallArgs",
      )
      .map((f) => f.name),
  );
  for (const n of nodes) {
    if (!n.arm) continue;
    // A call-plane arm hands back only its own engine call's result, like a
    // generic arm (the frame-keys arm's result is the one key egress).
    const dispatcher = n.id.includes("runGeneric[")
      ? ctx.runGeneric
      : n.id.includes("runCallPlane[")
        ? ctx.runCallPlane
        : null;
    if (!dispatcher) continue;
    const own = ctx.targetOf(n.arm)?.name;
    for (const r of returnsIn(n, dispatcher)) {
      const code = n.file.code;
      // Cut `engine.<own>(…)` (its arguments go INTO the engine; only its
      // result comes out) and `args.<reader>(…)`; whatever is left must be
      // plumbing (try, jsonQuote, map, literals) or a pinned extra.
      const cuts = [];
      const span = new RegExp(
        `\\b(?:engine\\s*\\.\\s*${own ?? "\\b_never_\\b"}|args\\s*\\.\\s*(\\w+))\\s*\\(`,
        "g",
      );
      span.lastIndex = r.from;
      for (let m; (m = span.exec(code)) && m.index < r.to; ) {
        if (m[1] !== undefined && !readers.has(m[1])) continue;
        const open = m.index + m[0].length - 1;
        cuts.push([m.index, n.file.match.get(open) + 1]);
        span.lastIndex = n.file.match.get(open) + 1;
      }
      let expr = "";
      let at = r.from;
      for (const [a, b] of cuts) {
        expr += `${code.slice(at, a)} `;
        at = b;
      }
      expr += code.slice(at, r.to);
      const allowed = new Set([
        "try",
        "jsonQuote",
        "map",
        "true",
        "false",
        "nil",
        ...(has(ARM_RETURN_EXTRAS, n.arm)
          ? Object.keys(ARM_RETURN_EXTRAS[n.arm])
          : []),
      ]);
      const stray = [...expr.matchAll(/\b[A-Za-z_]\w*\b/g)]
        .map((x) => x[0])
        .filter((w) => !allowed.has(w));
      if (stray.length) {
        add(
          "G8b-return",
          n.file,
          r.p,
          `case "${n.arm}" returns [${[...new Set(stray)].join(", ")}]; an arm returns only its own engine call's result`,
        );
      }
    }
  }
  checkArmExtras(nodes, add);
  checkStash(ctx, nodes, reaches, add);
  for (const n of reaches) {
    const code = n.file.code;
    for (const [a, b] of n.ranges) {
      const re =
        /\b(?:E2eeReject\s*\(\s*json\s*:|invalidArgument\s*\(|Failure\s*\(\s*message\s*:)\s*/g;
      re.lastIndex = a;
      for (let m; (m = re.exec(code)) && m.index < b; ) {
        const at = m.index + m[0].length;
        const lit = n.file.strings.get(at);
        const closing = lit ? skipSpace(code, lit.end) : -1;
        if (!lit || lit.interpolated || code[closing] !== ")") {
          add(
            "G8b-return",
            n.file,
            m.index,
            `${n.id} can reach a native-only method: its rejections must carry a plain literal`,
          );
        }
      }
    }
  }
  return {
    nodes: nodes.length,
    roots: roots.length,
    reaches: reaches.size,
    reachers: [...reaches].map((n) => n.id).sort(),
  };
}

/**
 * An ARM_RETURN_EXTRAS name is bound ONLY as `if let`/`guard let <name> =
 * <its call>(label: ident, …)` and otherwise appears only as a bare
 * `return <name>`. Any other mention (a second binding, a reassignment, a
 * closure parameter, an argument) fails.
 */
function checkArmExtras(nodes, add) {
  for (const n of nodes) {
    if (!n.arm || n.id.indexOf("runGeneric[") < 0) continue;
    if (!has(ARM_RETURN_EXTRAS, n.arm)) continue;
    const code = n.file.code;
    for (const [name, source] of Object.entries(ARM_RETURN_EXTRAS[n.arm])) {
      const [recv, fn] = source.split(".");
      const bind = new RegExp(`^\\s*=\\s*${recv}\\s*\\.\\s*${fn}\\s*\\(`);
      let bound = 0;
      for (const [a, b] of n.ranges) {
        const re = new RegExp(`\\b${name}\\b`, "g");
        re.lastIndex = a;
        for (let m; (m = re.exec(code)) && m.index < b; ) {
          const before = code.slice(Math.max(a, m.index - 40), m.index);
          const after = code.slice(m.index + name.length, b);
          const head = bind.exec(after);
          if (/\b(?:if|guard)\s+let\s+$/.test(before) && head) {
            const open = m.index + name.length + head[0].length - 1;
            const close = n.file.match.get(open);
            const args = code.slice(open + 1, close);
            const plainArgs =
              /^\s*(?:[A-Za-z_]\w*\s*:\s*[A-Za-z_]\w*\s*(?:,\s*)?)*$/.test(
                args,
              ) && !/,\s*$/.test(args);
            if (plainArgs && /^\s*(?:\{|else\b)/.test(code.slice(close + 1))) {
              bound++;
              continue;
            }
          } else if (
            /\breturn\s+$/.test(before) &&
            /^[ \t]*(?:\n|;|\})/.test(after)
          ) {
            continue;
          }
          add(
            "G8b-return",
            n.file,
            m.index,
            `case "${n.arm}": ${name} may only be bound as \`if let ${name} = ${source}(label: name)\` and returned bare`,
          );
        }
      }
      if (!bound) {
        add(
          "G8b-return",
          n.file,
          n.p,
          `case "${n.arm}" never binds ${name} from ${source}(…); update ARM_RETURN_EXTRAS`,
        );
      }
    }
  }
}

/**
 * G8b-stash (audit S6 MINOR-1). Reachability follows names; a closure parked
 * in storage and called later through it is followed only when the storage
 * has an initializer. So:
 *   (1) inside every function that can reach a native-only method (the
 *       NATIVE_ONLY_CALLERS set), the right side of an assignment (`=`, `+=`)
 *       to anything but a local `let`/`var` of that function holds no `{`
 *       (closure literal, trailing closure), no function reference (a
 *       function or engine method named but not called, or a `f(a:b:)`
 *       selector) and no local that holds one; an init of a type may set its
 *       own STORED_CLOSURES property;
 *   (2) every function-typed stored property (type annotation with `->`,
 *       `@convention` or a function typealias; or an initializer holding a
 *       closure that is not called on the spot or a function reference),
 *       with an initializer or without, is listed in STORED_CLOSURES, and no
 *       enum case carries a function-typed payload.
 */
function checkStash(ctx, nodes, reaches, add) {
  const { swift, engineMethods } = ctx;
  const aliasDefs = new Map();
  for (const f of swift) {
    for (const m of f.code.matchAll(
      /\btypealias\s+([A-Za-z_]\w*)\s*(?:<[^=\n]*>)?\s*=([^\n;]*)/g,
    )) {
      aliasDefs.set(m[1], m[2]);
    }
  }
  const fnAliases = new Set();
  const isFnType = (t) =>
    /->|@convention\b/.test(t) ||
    [...t.matchAll(/[A-Za-z_]\w*/g)].some((x) => fnAliases.has(x[0]));
  for (let changed = true; changed; ) {
    changed = false;
    for (const [k, v] of aliasDefs) {
      if (!fnAliases.has(k) && isFnType(v)) {
        fnAliases.add(k);
        changed = true;
      }
    }
  }
  const funcNames = new Set([
    ...(engineMethods ?? []),
    ...Object.keys(NATIVE_ONLY),
  ]);
  for (const f of swift) {
    for (const fr of f.frames) {
      if (fr.kind === "func" && f.code.startsWith("func", fr.declPos)) {
        funcNames.add(fr.name);
      }
    }
  }

  /** `let|var NAME` at `m`: its annotation and initializer span. */
  const declAt = (f, m) => {
    const code = f.code;
    let k = m.index + m[0].length;
    while (k < code.length && /[ \t]/.test(code[k])) k++;
    let type = null;
    if (code[k] === ":" && code[k + 1] !== ":") {
      let e = k + 1;
      while (e < code.length) {
        const c = code[e];
        if (c === "(" || c === "[") {
          e = f.match.get(e) + 1;
          continue;
        }
        if (c === "=" && code[e + 1] !== "=") break;
        if ("{\n;,)]}".includes(c)) break;
        e++;
      }
      type = code.slice(k + 1, e);
      k = e;
      while (k < code.length && /[ \t]/.test(code[k])) k++;
    }
    let init = null;
    if (code[k] === "=" && code[k + 1] !== "=") {
      init = [k + 1, initializerEnd(code, f.match, k + 1)];
    }
    return { type, init, after: k };
  };

  /** Why [a, b) of `f` may hold a function value, or null. */
  const holdsFunction = (f, a, b, locals) => {
    const code = f.code;
    for (let k = a; k < b; k++) {
      if (code[k] !== "{") continue;
      return "a closure";
    }
    const re = /\b[A-Za-z_]\w*\b/g;
    re.lastIndex = a;
    for (let m; (m = re.exec(code)) && m.index < b; ) {
      const w = m[0];
      const after = code.slice(m.index + w.length, b);
      const member = /\.\s*$/.test(code.slice(a, m.index));
      if (/^\s*:(?!:)/.test(after)) continue; // an argument label
      const call = /^\s*\(/.exec(after);
      let selector = false;
      if (call) {
        const open = m.index + w.length + call[0].length - 1;
        const inner = code.slice(open + 1, f.match.get(open));
        selector = /^(?:\s*[A-Za-z_]\w*\s*:)+\s*$/.test(inner);
      }
      if (!member && locals.has(w)) {
        if (locals.get(w) && !call) return `${w} (a local holding a function)`;
        continue;
      }
      if (!funcNames.has(w)) continue;
      if (call && !selector) continue;
      return `a reference to ${w}`;
    }
    return null;
  };

  /** Locals of [a, b): name → holds a function value. */
  const localsIn = (f, a, b) => {
    const locals = new Map();
    const re = /\b(?:let|var)\s+([A-Za-z_]\w*)/g;
    re.lastIndex = a;
    const found = [];
    for (let m; (m = re.exec(f.code)) && m.index < b; ) found.push(m);
    for (let pass = 0; pass < 2; pass++) {
      for (const m of found) {
        const d = declAt(f, m);
        const fn =
          (d.type !== null && isFnType(d.type)) ||
          (d.init !== null &&
            holdsFunction(f, d.init[0], d.init[1], locals) !== null);
        locals.set(m[1], (locals.get(m[1]) ?? false) || fn);
      }
    }
    return locals;
  };

  // (1) Stashing from a native-only caller.
  for (const n of reaches) {
    const code = n.file.code;
    const owner = n.frame ?? funcAt(n.file, n.p);
    const scope = owner ? [owner.declPos, owner.close] : n.ranges[0];
    const locals = localsIn(n.file, scope[0], scope[1]);
    const ownType = n.frame && n.name === "init" && n.type ? n.type : null;
    for (const [a, b] of n.ranges) {
      const re = /\+?=/g;
      re.lastIndex = n.frame ? Math.max(a, n.frame.open) : a;
      for (let m; (m = re.exec(code)) && m.index < b; ) {
        const eq = m.index;
        const rhs = eq + m[0].length;
        if (code[rhs] === "=") {
          re.lastIndex = rhs + 1;
          continue;
        }
        if (m[0] === "=" && "=!<>-*/%&|^~?.+".includes(code[eq - 1])) continue;
        const line = code.slice(code.lastIndexOf("\n", eq) + 1, eq);
        if (
          m[0] === "=" &&
          /\b(?:let|var)\s+[A-Za-z_]\w*\s*(?::[^=]*)?$/.test(line)
        ) {
          continue; // a local's declaration
        }
        // The assigned postfix chain, read backwards.
        let j = eq - 1;
        while (j >= 0 && /[ \t]/.test(code[j])) j--;
        while (j >= 0) {
          const c = code[j];
          if (c === ")" || c === "]") {
            j = n.file.match.get(j) - 1;
          } else if (c === "?" || c === "!") {
            j--;
          } else if (/\w/.test(c)) {
            j = identEndingAt(code, j).start - 1;
            let q = j;
            while (q >= 0 && /\s/.test(code[q])) q--;
            if (code[q] !== ".") break;
            j = q - 1;
            while (j >= 0 && /\s/.test(code[j])) j--;
          } else break;
        }
        const chain = code.slice(j + 1, eq).trim();
        const bare = /^[A-Za-z_]\w*$/.test(chain) ? chain : null;
        if (bare && (bare === "_" || locals.has(bare))) continue;
        // An init may set its own type's listed stored closure.
        const target = bare ?? /^self\s*\.\s*([A-Za-z_]\w*)$/.exec(chain)?.[1];
        if (
          ownType &&
          target &&
          STORED_CLOSURES.includes(`${ownType}.${target}`)
        ) {
          continue;
        }
        const end = initializerEnd(code, n.file.match, rhs);
        const why = holdsFunction(n.file, rhs, end, locals);
        if (!why) continue;
        add(
          "G8b-stash",
          n.file,
          eq,
          `${n.id} can reach a native-only method and stores ${why} outside its locals (${chain.replace(/\s+/g, " ")})`,
        );
      }
    }
  }

  // (2) Function-typed stored properties and enum payloads.
  for (const f of swift) {
    const code = f.code;
    for (const m of code.matchAll(/\b(?:let|var)\s+([A-Za-z_]\w*)/g)) {
      if (/\.\s*$/.test(code.slice(Math.max(0, m.index - 4), m.index))) {
        continue;
      }
      const owner = frameAt(f, m.index, (fr) => fr.kind !== "control");
      if (owner && owner.kind !== "type") continue; // a local
      const d = declAt(f, m);
      if (d.init === null && code[d.after] === "{") {
        const fr = f.frames.find((x) => x.open === d.after);
        const first = /^\s*([A-Za-z_]\w*)/.exec(
          code.slice(d.after + 1, fr ? fr.close : d.after + 1),
        )?.[1];
        if (first !== "willSet" && first !== "didSet") continue; // computed
      }
      let fn = d.type !== null && isFnType(d.type);
      // An annotated non-function type cannot hold a closure, unless it is
      // Any/AnyObject; then the initializer decides.
      const inferred = d.type === null || /\bAny(?:Object)?\b/.test(d.type);
      if (!fn && inferred && d.init !== null) {
        const [a, b] = d.init;
        for (let k = a; k < b && !fn; k++) {
          if (code[k] !== "{") continue;
          const close = f.match.get(k);
          if (!/^\s*\(/.test(code.slice(close + 1, b + 1))) fn = true;
          k = close;
        }
        if (!fn) {
          const expr = code.slice(a, b).trim();
          const ref =
            /^(?:[A-Za-z_]\w*\s*\.\s*)*([A-Za-z_]\w*)(?:\s*\((?:\s*[A-Za-z_]\w*\s*:)+\s*\))?$/.exec(
              expr,
            );
          if (ref && funcNames.has(ref[1]) && !/\(\s*\)$/.test(expr)) {
            fn = true;
          }
        }
      }
      if (!fn) continue;
      const id = `${owner ? `${owner.name}.` : ""}${m[1]}`;
      if (STORED_CLOSURES.includes(id)) continue;
      add(
        "G8b-stash",
        f,
        m.index,
        `${id} is a function-typed stored property not in STORED_CLOSURES (a stashed closure is invisible to the call graph)`,
      );
    }
    for (const m of code.matchAll(/\bcase\s+([A-Za-z_]\w*)\s*\(/g)) {
      const owner = frameAt(f, m.index, (fr) => fr.kind !== "control");
      if (!owner || owner.kind !== "type") continue;
      const open = m.index + m[0].length - 1;
      if (!isFnType(code.slice(open + 1, f.match.get(open)))) continue;
      add(
        "G8b-stash",
        f,
        m.index,
        `${owner.name}.${m[1]} carries a function-typed payload`,
      );
    }
  }
  for (const id of STORED_CLOSURES) {
    const [type, name] = id.split(".");
    const found = swift.some((f) =>
      [
        ...f.code.matchAll(new RegExp(`\\b(?:let|var)\\s+${name}\\b`, "g")),
      ].some(
        (m) =>
          frameAt(f, m.index, (fr) => fr.kind !== "control")?.name === type,
      ),
    );
    if (!found) {
      add(
        "G8b-stash",
        null,
        null,
        `listed stored closure ${id} not found; update STORED_CLOSURES`,
      );
    }
  }
}

/** G8b-ffi (audit S6 MINOR-2): the sources never touch the raw FFI. */
function checkRawFfi(swift, add) {
  for (const f of swift) {
    for (const m of f.code.matchAll(RAW_FFI)) {
      add(
        "G8b-ffi",
        f,
        m.index,
        `raw FFI \`${m[0].replace(/\s+/g, " ")}\`; the sources call the core only through E2eeEngine`,
      );
    }
    for (const s of f.strings.values()) {
      if (RAW_FFI_LITERAL.test(s.value)) {
        add("G8b-ffi", f, s.start, `a string literal names an FFI symbol`);
      }
    }
  }
}

/**
 * G8b-progress-sink (Phase 4 slice 4, wave 4 audit): every type conforming
 * to AttachmentProgressSink is the one pinned relay. The core calls its
 * onProgress inside the fetch, on the fetch's thread, while that fetch holds
 * the fetch slot; a wipe or restore cancels and then WAITS for that slot. So
 * a sink that reached the engine, a wipe, a restore or anything that waits
 * would deadlock or re-enter the core: no engine call and none of those
 * names, the type's whole text pinned, built once, in E2eePlugin.call.
 */
function checkProgressSink(swift, plugin, calls, fetchOn, add, uploadOn = false) {
  const P = PROGRESS;
  // Phase 4 send side: a third build, for the `.engineUpload` route.
  const wantBuilds = P.builds + (uploadOn ? 1 : 0);
  const conforms = new RegExp(`:[^{]*\\b${P.protocol}\\b`);
  const sinks = [];
  for (const f of swift) {
    for (const t of f.frames) {
      if (t.kind === "type" && conforms.test(f.code.slice(t.declPos, t.open))) {
        sinks.push({ f, t });
      }
    }
  }
  let pinned = 0;
  for (const { f, t } of sinks) {
    for (const c of calls.get(f.rel) ?? []) {
      if (t.open < c.p && c.p < t.close) {
        add(
          "G8b-progress-sink",
          f,
          c.p,
          `engine .${c.member} inside ${t.name}: a progress sink runs inside the fetch and must never call the engine`,
        );
      }
    }
    const re = new RegExp(P.forbidden.source, "g");
    re.lastIndex = t.open;
    for (let m; (m = re.exec(f.code)) && m.index < t.close; ) {
      add(
        "G8b-progress-sink",
        f,
        m.index,
        `${t.name} names ${m[0]}: a progress sink returns at once and never reaches the engine, a wipe, a restore or a wait (the fetch holds the slot they wait for)`,
      );
    }
    const ok =
      f.rel === P.file &&
      t.name === P.type &&
      /\bfinal\s+$/.test(f.code.slice(Math.max(0, t.declPos - 12), t.declPos)) &&
      normalized(f, t.declPos, t.close + 1) === P.text;
    if (ok) {
      pinned++;
    } else {
      add(
        "G8b-progress-sink",
        f,
        t.declPos,
        `${t.name} conforms to ${P.protocol}; the one sink is final ${P.text.slice(0, P.text.indexOf("{"))} in ${P.file}, exactly \`${P.text}\``,
      );
    }
  }
  if (fetchOn && pinned !== 1) {
    add(
      "G8b-progress-sink",
      plugin,
      null,
      `exactly one ${P.type} (the pinned progress sink) must exist in ${P.file} (found ${pinned})`,
    );
  }
  // Built twice, both in E2eePlugin.call as `AttachmentProgressRelay(self)`:
  // once for the `.chunkedFetch` route, once for `.chunkedSave` (R1).
  const builds = swift.flatMap((f) =>
    [...f.code.matchAll(new RegExp(`\\b${P.type}\\s*(?:\\.\\s*init\\s*)?\\(`, "g"))].map(
      (m) => ({ f, p: m.index, open: m.index + m[0].length - 1 }),
    ),
  );
  for (const b of builds) {
    const ok =
      b.f === plugin &&
      funcAt(b.f, b.p)?.name === "call" &&
      normalized(b.f, b.p, b.f.match.get(b.open) + 1) === P.build;
    if (!ok) {
      add(
        "G8b-progress-sink",
        b.f,
        b.p,
        `${P.type} is built only in E2eePlugin.call, as ${P.build}`,
      );
    }
  }
  if ((fetchOn || uploadOn) && builds.length !== wantBuilds) {
    add(
      "G8b-progress-sink",
      plugin,
      null,
      `${P.type} must be built exactly ${wantBuilds} times, in E2eePlugin.call: one per progress route, .chunkedFetch and .chunkedSave${uploadOn ? " and .engineUpload" : ""} (found ${builds.length})`,
    );
  }
}

/**
 * G8b-upload-task (Phase 4 send side): one upload's background task. Its
 * whole text is pinned (UPLOAD_TASK: the expiry cancels the upload from a
 * thread of its own, waits a bounded time, ends the task once), and it is
 * built only in runUpload's two arms, as `UploadTask(cancelling: localId)`.
 */
function checkUploadTask(swift, plugin, uploadSwitch, add) {
  const U = UPLOAD_TASK;
  const types = swift.flatMap((f) =>
    f.frames
      .filter((t) => t.kind === "type" && t.name === U.type)
      .map((t) => ({ f, t })),
  );
  const home = types.length === 1 ? types[0] : null;
  if (
    !home ||
    home.f.rel !== U.file ||
    !/\bfinal\s+$/.test(home.f.code.slice(Math.max(0, home.t.declPos - 12), home.t.declPos)) ||
    normalized(home.f, home.t.declPos, home.t.close + 1) !== U.text
  ) {
    add(
      "G8b-upload-task",
      home?.f ?? null,
      home?.t.declPos ?? null,
      `expected one final ${U.type} in ${U.file}, exactly \`${U.text}\` (found ${types.length})`,
    );
  }
  const builds = swift.flatMap((f) =>
    [...f.code.matchAll(new RegExp(`\\b${U.type}\\s*(?:\\.\\s*init\\s*)?\\(`, "g"))].map(
      (m) => ({ f, p: m.index, open: m.index + m[0].length - 1 }),
    ),
  );
  for (const b of builds) {
    const inArm =
      b.f === plugin &&
      !!uploadSwitch &&
      [...uploadSwitch.named.values()].some((a) => a.body <= b.p && b.p < a.end) &&
      normalized(b.f, b.p, b.f.match.get(b.open) + 1) === U.build;
    if (!inArm) {
      add(
        "G8b-upload-task",
        b.f,
        b.p,
        `${U.type} is built only in runUpload's arms, as ${U.build}`,
      );
    }
  }
  if (builds.length !== U.builds) {
    add(
      "G8b-upload-task",
      plugin,
      null,
      `${U.type} must be built exactly ${U.builds} times, one per upload arm (found ${builds.length})`,
    );
  }
}

const EVENT_NAME = "backupBundleWaiting";

/** G8b-event: the one page event and its empty payload (audit M2). */
function checkEvents(swift, plugin, add, fetchOn = false) {
  const fn = (name) =>
    plugin.frames.find((f) => f.kind === "func" && f.name === name);
  const load = fn("load");
  const emitter = fn("backupBundleWaitingEmitter");
  const removedEmitter = fn(REMOVED_EVENT.emitter);
  let relaySites = 0;
  let removedSites = 0;
  let progressSites = 0;
  for (const f of swift) {
    for (const m of f.code.matchAll(/\bnotifyListeners\s*\(/g)) {
      const open = m.index + m[0].length - 1;
      if (f.rel === KEYS_EVENT.file) {
        relaySites++;
        const why = relayEmitProblem(f, m.index, open);
        if (why) add("G8b-event", f, m.index, why);
        continue;
      }
      // The fourth event (Phase 4 slice 4): the progress relay's one emit,
      // whose whole type G8b-progress-sink pins.
      if (
        fetchOn &&
        f.rel === PROGRESS.file &&
        funcAt(f, m.index)?.name === "onProgress" &&
        frameAt(f, m.index, (fr) => fr.kind === "type")?.name === PROGRESS.type
      ) {
        progressSites++;
        continue;
      }
      // The third event: its emitter's whole body is pinned below.
      if (
        f === plugin &&
        removedEmitter &&
        funcAt(f, m.index) === removedEmitter
      ) {
        removedSites++;
        continue;
      }
      const args = f.code.slice(open, f.match.get(open) + 1);
      const closure = frameAt(f, m.index, (fr) => fr.kind === "closure");
      const ok =
        f === plugin &&
        load &&
        closure &&
        funcAt(f, m.index) === load &&
        calleeOf(f, closure).name === "backupBundleWaitingEmitter" &&
        /^\s*\[\s*weak\s+self\s*\]\s*event\s*,\s*data\s+in\b/.test(
          f.code.slice(closure.open + 1, closure.close),
        ) &&
        /^\(\s*event\s*,\s*data\s*:\s*data\s*\)$/.test(args);
      if (!ok) {
        add(
          "G8b-event",
          f,
          m.index,
          "notifyListeners only in E2eePlugin.load's backupBundleWaitingEmitter closure, forwarding exactly (event, data: data)",
        );
      }
    }
    // Capacitor's other ways to reach the page are not used at all,
    // including the bridge's eval(js:) and evalWithPlugin(_:js:)
    // (CapacitorBridge.swift:635,658; W2 Stage 5): any `.eval` member, an
    // `eval(js:` call, or evalWithPlugin named at all.
    for (const m of f.code.matchAll(
      /\b(?:triggerJSEvent|triggerWindowJSEvent|triggerDocumentJSEvent|evaluateJavaScript|callAsyncJavaScript|evalWithPlugin)\b|\.\s*eval\b|\beval\s*\(\s*js\s*:/g,
    )) {
      add(
        "G8b-event",
        f,
        m.index,
        `${m[0]} would reach the page outside the one pinned event`,
      );
    }
  }
  if (!emitter) {
    add("G8b-event", plugin, null, "func backupBundleWaitingEmitter not found");
  } else {
    const param = /\(\s*_\s+(\w+)\s*:/.exec(
      plugin.code.slice(emitter.declPos, emitter.open),
    )?.[1];
    let emits = 0;
    const re = new RegExp(`\\b${param ?? "emit"}\\b`, "g");
    re.lastIndex = emitter.open;
    for (let m; (m = re.exec(plugin.code)) && m.index < emitter.close; ) {
      const rest = plugin.code.slice(m.index + m[0].length, m.index + 120);
      if (
        /^\s*\(\s*Self\s*\.\s*backupBundleWaitingEvent\s*,\s*\[\s*:\s*\]\s*\)/.test(
          rest,
        )
      ) {
        emits++;
        continue;
      }
      add(
        "G8b-event",
        plugin,
        m.index,
        `the emitter may only call ${m[0]}(Self.backupBundleWaitingEvent, [:])`,
      );
    }
    if (!param || !emits) {
      add(
        "G8b-event",
        plugin,
        emitter.declPos,
        "backupBundleWaitingEmitter emits nothing it can be checked for",
      );
    }
  }
  const decls = [
    ...plugin.code.matchAll(/\bbackupBundleWaitingEvent\s*=\s*(?=")/g),
  ];
  const value =
    decls.length === 1
      ? plugin.strings.get(decls[0].index + decls[0][0].length)
      : null;
  if (!value || value.interpolated || value.value !== EVENT_NAME) {
    add(
      "G8b-event",
      plugin,
      decls[0]?.index ?? null,
      `backupBundleWaitingEvent must be declared once as "${EVENT_NAME}"`,
    );
  }

  checkRemovedEvent(swift, plugin, removedEmitter, removedSites, add);

  // The fourth event's constant, its literal nowhere else, one emit site.
  if (fetchOn) {
    const P = PROGRESS;
    if (progressSites !== 1) {
      add(
        "G8b-event",
        plugin,
        null,
        `${P.type}.onProgress must emit ${P.event} exactly once (found ${progressSites})`,
      );
    }
    const decls = [
      ...plugin.code.matchAll(new RegExp(`\\b${P.constant}\\s*=\\s*(?=")`, "g")),
    ];
    const lit =
      decls.length === 1
        ? plugin.strings.get(decls[0].index + decls[0][0].length)
        : null;
    const constOk =
      !!lit &&
      !lit.interpolated &&
      lit.value === P.event &&
      /\bstatic\s+let\s+$/.test(
        plugin.code.slice(Math.max(0, decls[0].index - 24), decls[0].index),
      ) &&
      frameAt(plugin, decls[0].index, (fr) => fr.kind === "type")?.name ===
        "E2eePlugin";
    if (!constOk) {
      add(
        "G8b-event",
        plugin,
        decls[0]?.index ?? null,
        `${P.constant} must be declared once, in E2eePlugin, as static let ${P.constant} = "${P.event}"`,
      );
    }
    for (const f of swift) {
      for (const s of f.strings.values()) {
        if (s.value !== P.event || (constOk && f === plugin && s === lit)) {
          continue;
        }
        add(
          "G8b-event",
          f,
          s.start,
          `the "${P.event}" literal outside E2eePlugin.${P.constant} (name the constant)`,
        );
      }
    }
  }

  // The second event, callKeysChanged: one emit site, in the relay.
  if (relaySites !== 1) {
    add(
      "G8b-event",
      swift.find((f) => f.rel === KEYS_EVENT.file) ?? null,
      null,
      `${KEYS_EVENT.file} must emit ${KEYS_EVENT.name} exactly once (found ${relaySites} notifyListeners)`,
    );
  }
  // Its name is the constant KeysChangedRelay.event, declared once as the
  // literal, and that literal names nothing else anywhere.
  const relay = swift.find((f) => f.rel === KEYS_EVENT.file);
  const relayType = relay?.frames.find(
    (f) => f.kind === "type" && f.name === KEYS_EVENT.type,
  );
  const eventDecls = relayType
    ? [...relay.code.matchAll(/\b(?:let|var)\s+event\b/g)].filter(
        (m) =>
          frameAt(relay, m.index, (fr) => fr.kind !== "control") === relayType,
      )
    : [];
  const constant =
    eventDecls.length === 1
      ? /^static\s+let\s+event\s*(?::\s*String\s*)?=\s*(?=")/.exec(
          relay.code
            .slice(eventDecls[0].index - "static ".length)
            .replace(/^\s+/, ""),
        )
      : null;
  let constantOk = false;
  if (constant) {
    const at = relay.code.indexOf("=", eventDecls[0].index) + 1;
    const lit = relay.strings.get(skipSpace(relay.code, at));
    constantOk =
      !!lit &&
      !lit.interpolated &&
      lit.value === KEYS_EVENT.name &&
      /^[ \t]*(?:;|\n|$)/.test(relay.code.slice(lit.end, lit.end + 40)) &&
      /\bstatic\s+$/.test(
        relay.code.slice(eventDecls[0].index - 20, eventDecls[0].index),
      );
  }
  if (!constantOk) {
    add(
      "G8b-event",
      relay ?? null,
      eventDecls[0]?.index ?? null,
      `${KEYS_EVENT.type}.event must be declared once, in ${KEYS_EVENT.type}, as static let event = "${KEYS_EVENT.name}"`,
    );
  }
  for (const f of swift) {
    for (const s of f.strings.values()) {
      if (s.value !== KEYS_EVENT.name) continue;
      const isConstant =
        constantOk &&
        f === relay &&
        s.start ===
          skipSpace(
            relay.code,
            relay.code.indexOf("=", eventDecls[0].index) + 1,
          );
      if (!isConstant) {
        add(
          "G8b-event",
          f,
          s.start,
          `the "${KEYS_EVENT.name}" literal outside ${KEYS_EVENT.type}.event (name the constant)`,
        );
      }
    }
  }
}

/**
 * G8b-event (3), `e2ee-messages-removed` (Slice 1, plan F6): the emitter, its
 * constant, its one call site after the mux, and the removedRows reader that
 * decides which results are read at all (header, G8b-event (3)). `sites` is
 * the number of notifyListeners inside the emitter.
 */
function checkRemovedEvent(swift, plugin, emitter, sites, add) {
  const R = REMOVED_EVENT;
  const problem = (at, what, file = plugin) => add("G8b-event", file, at, what);
  const declared = (name) =>
    swift.flatMap((f) =>
      f.frames
        .filter((fr) => fr.kind === "func" && fr.name === name)
        .map((fr) => [f, fr]),
    );
  const before = (f, at, n = 24) => f.code.slice(Math.max(0, at - n), at);
  /** Every mention of `name(` in the sources that is not its declaration. */
  const usesOf = (name) => {
    const found = [];
    for (const f of swift) {
      for (const m of f.code.matchAll(new RegExp(`\\b${name}\\s*\\(`, "g"))) {
        if (/\bfunc\s+$/.test(before(f, m.index))) continue;
        found.push([f, m.index, m.index + m[0].length - 1]);
      }
    }
    return found;
  };

  // The emitter: one declaration, private, one [[String]] parameter, and a
  // body pinned whole (no other statement, the main-queue hop, a weak
  // receiver, the constant, and exactly `["removed": rows]`).
  const emitters = declared(R.emitter);
  if (!emitter) {
    problem(null, `func ${R.emitter} not found`);
  } else {
    if (emitters.length !== 1) {
      problem(
        emitter.declPos,
        `func ${R.emitter} must be declared once in the sources (found ${emitters.length})`,
      );
    }
    const type = frameAt(plugin, emitter.declPos, (fr) => fr.kind === "type");
    const head =
      /^func\s+\w+\s*\(\s*_\s+(\w+)\s*:\s*\[\s*\[\s*String\s*\]\s*\]\s*\)$/.exec(
        plugin.code.slice(emitter.declPos, emitter.open).trim(),
      );
    if (
      type?.name !== "E2eePlugin" ||
      !head ||
      !/\bprivate\s+$/.test(before(plugin, emitter.declPos))
    ) {
      problem(
        emitter.declPos,
        `${R.emitter} must be declared in E2eePlugin as private func ${R.emitter}(_ rows: [[String]])`,
      );
    } else {
      const p = head[1];
      const want =
        `{if${p}.isEmpty{return}DispatchQueue.main.async{[weakself]in` +
        `self?.notifyListeners(Self.${R.constant},data:["removed":${p}])}}`;
      if (normalized(plugin, emitter.open, emitter.close + 1) !== want) {
        problem(
          emitter.declPos,
          `${R.emitter}'s body must be exactly: if ${p}.isEmpty { return } DispatchQueue.main.async { [weak self] in self?.notifyListeners(Self.${R.constant}, data: ["removed": ${p}]) }`,
        );
      }
    }
    if (sites !== 1) {
      problem(
        emitter.declPos,
        `${R.emitter} must hold exactly one notifyListeners (found ${sites})`,
      );
    }
  }

  // The constant, and its literal nowhere else.
  const constDecls = [
    ...plugin.code.matchAll(new RegExp(`\\b${R.constant}\\s*=\\s*(?=")`, "g")),
  ];
  const lit =
    constDecls.length === 1
      ? plugin.strings.get(constDecls[0].index + constDecls[0][0].length)
      : null;
  const constOk =
    !!lit &&
    !lit.interpolated &&
    lit.value === R.name &&
    /\bstatic\s+let\s+$/.test(before(plugin, constDecls[0].index)) &&
    frameAt(plugin, constDecls[0].index, (fr) => fr.kind === "type")?.name ===
      "E2eePlugin";
  if (!constOk) {
    problem(
      constDecls[0]?.index ?? null,
      `${R.constant} must be declared once, in E2eePlugin, as static let ${R.constant} = "${R.name}"`,
    );
  }
  for (const f of swift) {
    for (const s of f.strings.values()) {
      if (s.value !== R.name || (constOk && f === plugin && s === lit)) {
        continue;
      }
      problem(
        s.start,
        `the "${R.name}" literal outside E2eePlugin.${R.constant} (name the constant)`,
        f,
      );
    }
  }

  // The one call: after the mux, in the generic route's settle closure.
  const calls = usesOf(R.emitter);
  if (calls.length !== 1) {
    problem(
      null,
      `${R.emitter} must be called exactly once in the sources (found ${calls.length})`,
    );
  }
  const statement = `self.${R.emitter}(Self.${R.rows}(name,json,E2eeCallArgs(call)))`;
  const binding =
    '{letjson=tryE2eeRuntime.shared.withBackgroundTask("gg.sloga.e2ee.call")' +
    "{trySelf.runGeneric(name,E2eeCallArgs(call))}";
  for (const [f, at, open] of calls) {
    const where = `${R.emitter} is called only in E2eePlugin.call, after the mux`;
    const self = /\bself\s*\.\s*$/.exec(before(f, at, 12));
    const settle = frameAt(f, at, (fr) => fr.kind === "closure");
    const settleCallee = settle ? calleeOf(f, settle) : null;
    const worker = settle
      ? ancestors(settle.parent).find((fr) => fr.kind !== "control")
      : null;
    const workerCallee =
      worker?.kind === "closure" ? calleeOf(f, worker) : null;
    const start = self ? at - self[0].length : at;
    const close = f.match.get(open);
    const ok =
      f === plugin &&
      funcAt(f, at)?.name === "call" &&
      !!self &&
      settleCallee?.name === "settle" &&
      /\bSelf\s*\.\s*$/.test(before(f, settleCallee.start, 12)) &&
      workerCallee?.name === "submit" &&
      /\bE2eeRuntime\s*\.\s*shared\s*\.\s*engineWorker\s*\.\s*$/.test(
        before(f, workerCallee.start, 48),
      ) &&
      normalized(f, start, close + 1) === statement &&
      normalized(f, settle.open, start) === binding &&
      normalized(f, close + 1, settle.close + 1) === "return.json(json)}";
    if (!ok) {
      problem(
        at,
        `${where}: the statement ${statement.replace(/,/g, ", ")} right before return .json(json) in the Self.settle closure of engineWorker.submit, after Self.runGeneric`,
        f,
      );
    }
  }

  // removedRows: called only from that statement; which results it reads.
  const rowsUses = usesOf(R.rows);
  if (rowsUses.length !== 1) {
    problem(
      null,
      `${R.rows} must be called exactly once in the sources, from the ${R.emitter} statement (found ${rowsUses.length})`,
    );
  }
  const rowsFns = declared(R.rows);
  if (rowsFns.length !== 1 || rowsFns[0][0] !== plugin) {
    problem(
      null,
      `func ${R.rows} must be declared once, in E2eePlugin.swift (found ${rowsFns.length})`,
    );
    return;
  }
  const rows = rowsFns[0][1];
  if (
    !/\bstatic\s+$/.test(before(plugin, rows.declPos)) ||
    !/^func\s+\w+\s*\(\s*_\s+name\s*:\s*String\s*,\s*_\s+json\s*:\s*String\s*,\s*_\s+args\s*:\s*E2eeCallArgs\s*\)\s*->\s*\[\s*\[\s*String\s*\]\s*\]$/.test(
      plugin.code.slice(rows.declPos, rows.open).trim(),
    )
  ) {
    problem(
      rows.declPos,
      `${R.rows} must be declared static func ${R.rows}(_ name: String, _ json: String, _ args: E2eeCallArgs) -> [[String]]`,
    );
  }
  const sw = switchOn(plugin, rows, "name");
  if (!sw) {
    problem(rows.declPos, `${R.rows} has no \`switch name\``);
    return;
  }
  const arms = caseArms(plugin, sw);
  const labels = [];
  for (const a of arms) {
    if (a.kind === "default") {
      if (normalized(plugin, a.body, a.end) !== "return[]") {
        problem(a.p, `${R.rows}'s default must be exactly return []`);
      }
      continue;
    }
    if (!a.literalOnly || a.names.includes(null)) {
      problem(a.p, `${R.rows} cases must be plain string literals`);
      continue;
    }
    labels.push(...a.names);
  }
  if (!arms.some((a) => a.kind === "default")) {
    problem(sw.open, `${R.rows} switch has no default`);
  }
  const want = [...R.commands].sort();
  const got = [...labels].sort();
  if (got.join(",") !== want.join(",")) {
    problem(
      sw.open,
      `${R.rows} reads removed rows from [${labels.join(", ")}]; exactly [${R.commands.join(", ")}], each once (removed in any other result lists devices or user ids)`,
    );
  }
  // Its only argument read: the conversation delete_messages' ids pair with.
  for (const m of plugin.code
    .slice(rows.open, rows.close)
    .matchAll(/\bargs\b/g)) {
    const at = rows.open + m.index;
    const arm = arms.find((a) => a.p < at && at < a.end);
    const call = /^args\s*\.\s*string\s*\(/.exec(plugin.code.slice(at));
    const close = call ? plugin.match.get(at + call[0].length - 1) : null;
    const ok =
      arm?.kind === "case" &&
      arm.names.length === 1 &&
      arm.names[0] === R.paired &&
      close !== undefined &&
      close !== null &&
      normalized(plugin, at, close + 1) === 'args.string("conversation")';
    if (!ok) {
      problem(
        at,
        `${R.rows} reads only args.string("conversation"), in the ${R.paired} case`,
      );
    }
  }
}

/**
 * Why the relay's notifyListeners at `at` (its `(` at `open`) is not the one
 * pinned emit, or null. Pinned: inside KeysChangedRelay, in the
 * `DispatchQueue.main.async` closure of the `{ groupId, epoch in … }`
 * closure that builds `static let shared = KeysChangedRelay …`, exactly
 * `(KeysChangedRelay.event, data: ["group_id": groupId, "epoch": epoch])`
 * (epoch also as `NSNumber(value: epoch)`), keys in either order.
 */
function relayEmitProblem(f, at, open) {
  const where = `${KEYS_EVENT.name} is emitted only from ${KEYS_EVENT.type}.shared`;
  const type = frameAt(f, at, (fr) => fr.kind === "type");
  if (type?.name !== KEYS_EVENT.type)
    return `${where}: notifyListeners outside ${KEYS_EVENT.type}`;
  const close = f.match.get(open);
  const head =
    /^\(\s*(?:KeysChangedRelay|Self)\s*\.\s*event\s*,\s*data\s*:\s*\[/.exec(
      f.code.slice(open, close),
    );
  if (!head) {
    return `${where}: the event must be the constant ${KEYS_EVENT.type}.event and data an inline dictionary literal`;
  }
  const dictOpen = open + head[0].length - 1;
  const dictClose = f.match.get(dictOpen);
  if (skipSpace(f.code, dictClose + 1) !== close) {
    return `${where}: nothing may follow the data dictionary`;
  }
  // Top-level entries of the dictionary literal.
  const entries = [];
  let from = dictOpen + 1;
  for (let k = dictOpen + 1; k <= dictClose; k++) {
    const c = f.code[k];
    if (c === "(" || c === "[" || c === "{") {
      k = f.match.get(k);
      continue;
    }
    if (c === "," || k === dictClose) {
      entries.push([from, k]);
      from = k + 1;
    }
  }
  if (entries.length && !f.code.slice(...entries[entries.length - 1]).trim()) {
    entries.pop(); // a trailing comma
  }
  const values = new Map();
  for (const [a, b] of entries) {
    const s = skipSpace(f.code, a);
    const key = f.strings.get(s);
    const colon = key ? /^\s*:/.exec(f.code.slice(key.end, b)) : null;
    if (!key || key.interpolated || !colon || values.has(key.value)) {
      return `${where}: the payload keys must be plain literals, each once`;
    }
    values.set(
      key.value,
      f.code.slice(key.end + colon[0].length, b).replace(/\s+/g, ""),
    );
  }
  const keys = [...values.keys()].sort().join(",");
  if (keys !== "epoch,group_id") {
    return `${where}: the payload keys are exactly group_id and epoch, got [${[...values.keys()].join(", ")}]`;
  }
  if (
    values.get("group_id") !== "groupId" ||
    !["epoch", "NSNumber(value:epoch)"].includes(values.get("epoch"))
  ) {
    return `${where}: the payload is exactly ["group_id": groupId, "epoch": epoch]`;
  }
  // One main-queue hop inside the delivery closure of `static let shared`.
  const hop = frameAt(f, at, (fr) => fr.kind === "closure");
  const hopCallee = hop ? calleeOf(f, hop) : null;
  const deliver = hop
    ? ancestors(hop.parent).find((fr) => fr.kind !== "control")
    : null;
  const deliverCallee =
    deliver?.kind === "closure" ? calleeOf(f, deliver) : null;
  const ok =
    hopCallee?.name === "async" &&
    /\bDispatchQueue\s*\.\s*main\s*\.\s*$/.test(
      f.code.slice(Math.max(0, hopCallee.start - 40), hopCallee.start),
    ) &&
    deliverCallee?.name === KEYS_EVENT.type &&
    /^\s*\(?\s*groupId\s*,\s*epoch\s*\)?\s+in\b/.test(
      f.code.slice(deliver.open + 1, deliver.close),
    ) &&
    /\bstatic\s+let\s+shared\s*(?::[^=\n]*)?=\s*$/.test(
      f.code.slice(
        f.code.lastIndexOf("\n", deliverCallee.start) + 1,
        deliverCallee.start,
      ),
    );
  if (!ok) {
    return `${where}: inside DispatchQueue.main.async in the { groupId, epoch in } closure of static let shared = ${KEYS_EVENT.type} …`;
  }
  return null;
}

/**
 * [a, b) of a lexed file with whitespace and comments dropped, each literal
 * written back as `"value"` (escapes as in the source); null when a literal
 * there is interpolated. Used to compare an expression with a pinned text.
 */
function normalized(file, a, b) {
  let out = "";
  for (let k = a; k < b; ) {
    const s = file.strings.get(k);
    if (s) {
      if (s.interpolated) return null;
      out += `"${s.value}"`;
      k = s.end;
      continue;
    }
    if (!/\s/.test(file.code[k])) out += file.code[k];
    k++;
  }
  return out;
}

/** Top-level comma-separated arguments of the call whose `(` is at `open`. */
function callArgs(file, open) {
  const close = file.match.get(open);
  const args = [];
  let from = open + 1;
  for (let k = open + 1; k <= close; k++) {
    const c = file.code[k];
    if ((c === "(" || c === "[" || c === "{") && k !== close) {
      k = file.match.get(k);
      continue;
    }
    if (c === "," || k === close) {
      if (file.code.slice(from, k).trim()) args.push([from, k]);
      from = k + 1;
    }
  }
  return args;
}

/** A plain literal's text with its escapes decoded; null for any other escape. */
function decodeLiteralText(text, hashes) {
  const esc = "\\" + "#".repeat(hashes);
  let out = "";
  for (let k = 0; k < text.length; ) {
    if (text.startsWith(esc, k)) {
      const c = text[k + esc.length];
      if (c !== '"' && c !== "\\" && c !== "'") return null;
      out += c;
      k += esc.length + 1;
      continue;
    }
    out += text[k];
    k++;
  }
  return out;
}

/**
 * Every `registerPluginInstance(` of the E2ee plugin: with the construction
 * inline (`registerPluginInstance(E2eePlugin())`, instance "") or with a
 * `let x = E2eePlugin()` of the same function (instance "x").
 */
function e2eeRegistrations(swift) {
  const found = [];
  for (const f of swift) {
    for (const m of f.code.matchAll(/\bregisterPluginInstance\s*\(/g)) {
      const open = m.index + m[0].length - 1;
      const close = f.match.get(open);
      const arg = f.code.slice(open + 1, close).trim();
      let instance = null;
      if (/^E2eePlugin\s*(?:\.\s*init\s*)?\(\s*\)$/.test(arg)) instance = "";
      else if (/^[A-Za-z_]\w*$/.test(arg)) {
        const fn = funcAt(f, m.index);
        const bound =
          fn &&
          new RegExp(
            `\\blet\\s+${arg}\\s*(?::\\s*E2eePlugin\\s*)?=\\s*E2eePlugin\\s*(?:\\.\\s*init\\s*)?\\(\\s*\\)`,
          ).test(f.code.slice(fn.open, m.index));
        if (bound) instance = arg;
      }
      // The bridge it is registered on: `b.registerPluginInstance(` (or b?.).
      const receiver =
        /([A-Za-z_]\w*)\s*[?!]?\s*\.\s*$/.exec(
          f.code.slice(Math.max(0, m.index - 60), m.index),
        )?.[1] ?? null;
      if (instance !== null)
        found.push({ f, p: m.index, open, close, instance, receiver });
    }
  }
  return found;
}

/**
 * G8b-relay-attach (W2 Stage 5 MINOR 3): the key push is attached to the one
 * E2ee plugin instance the bridge view controller registers, never from the
 * plugin itself (Capacitor can create a second instance by class name, and
 * its load() would run too). See the header for the exact shape.
 */
function checkRelayAttach(swift, add) {
  const rule = "G8b-relay-attach";
  const sites = [];
  for (const f of swift) {
    for (const m of f.code.matchAll(/\battach\b/g)) {
      const before = f.code.slice(Math.max(0, m.index - 40), m.index);
      const after = f.code.slice(m.index + m[0].length, m.index + 40);
      if (/\bfunc\s+$/.test(before) && f.rel === KEYS_EVENT.file) continue;
      if (/^\s*:(?!:)/.test(after)) continue; // an argument label
      sites.push({ f, p: m.index });
    }
  }
  for (const s of sites) {
    if (s.f.rel === "E2eePlugin.swift") {
      add(
        rule,
        s.f,
        s.p,
        "KeysChangedRelay.attach in E2eePlugin.swift: an instance Capacitor creates by class name would take the key push",
      );
    }
  }
  const shape = `exactly one KeysChangedRelay.attach(x, bridge: b) in the sources, in ${CAPS.file}, right after b.registerPluginInstance(x) of the one let x = E2eePlugin(), in the guarded block`;
  if (sites.length !== 1) {
    add(
      rule,
      sites[1]?.f ?? null,
      sites[1]?.p ?? null,
      `${shape} (found ${sites.length})`,
    );
    return;
  }
  const { f, p } = sites[0];
  const recv = /\bKeysChangedRelay\s*\.\s*$/.exec(
    f.code.slice(Math.max(0, p - 40), p),
  );
  // (x, bridge: b): the relay resolves the plugin through the bridge at emit
  // time (L2d), so the bridge is passed, and it is the very bridge the
  // instance was registered on.
  const call =
    /^\s*\(\s*([A-Za-z_]\w*)\s*,\s*bridge\s*:\s*([A-Za-z_]\w*)\s*\)/.exec(
      f.code.slice(p + "attach".length),
    );
  const regs = e2eeRegistrations(swift);
  const built = swift.flatMap((x) =>
    [...x.code.matchAll(/\bE2eePlugin\s*(?:\.\s*init\s*)?\(/g)].map(() => x),
  );
  const reg = regs.length === 1 ? regs[0] : null;
  const blockOf = (x, at) => frameAt(x, at, (fr) => fr.kind !== "closure");
  const block = reg ? blockOf(f, reg.p) : null;
  const armed = swift.flatMap((x) =>
    [...x.code.matchAll(/\bE2eePlugin\s*\.\s*arm\s*\(/g)].map((m) => ({
      x,
      p: m.index,
    })),
  );
  const recvStart = recv ? p - recv[0].length : p;
  const ok =
    f.rel === CAPS.file &&
    !!recv &&
    !!call &&
    built.length === 1 &&
    !!reg &&
    reg.f === f &&
    reg.instance === call[1] &&
    reg.receiver === call[2] &&
    // AFTER it, with nothing but whitespace (comments are blanked) between:
    // an attach before the registration slices to "" and must not pass.
    recvStart > reg.close &&
    /^[\s;]*$/.test(f.code.slice(reg.close + 1, recvStart)) &&
    block?.kind === "control" &&
    blockOf(f, p) === block &&
    /^\s*if\b[^{]*\b(?:bridgeGuard|MainFrameBridgeGuard)\b/.test(
      f.code.slice(block.declPos, block.open),
    ) &&
    armed.length === 1 &&
    armed[0].x === f &&
    armed[0].p < reg.p &&
    blockOf(f, armed[0].p) === block;
  if (!ok) add(rule, f, p, shape);

  // The emit-time target (L2d): `bridge?.plugin(withName:)` only in the
  // relay, only with its targetJsName constant, and that constant is
  // declared once as the literal E2eePlugin's jsName is ("Must equal
  // E2eePlugin.jsName"): another name would hand the push to another plugin.
  const relay = swift.find((x) => x.rel === KEYS_EVENT.file);
  const pluginFile = swift.find((x) => x.rel === "E2eePlugin.swift");
  const literalOf = (x, re) => {
    const decls = x ? [...x.code.matchAll(re)] : [];
    const lit =
      decls.length === 1
        ? x.strings.get(decls[0].index + decls[0][0].length)
        : null;
    return lit && !lit.interpolated ? lit.value : null;
  };
  const jsName = literalOf(pluginFile, /\blet\s+jsName\s*=\s*(?=")/g);
  const target = literalOf(
    relay,
    /\bstatic\s+let\s+targetJsName\s*(?::\s*String\s*)?=\s*(?=")/g,
  );
  for (const x of swift) {
    for (const m of x.code.matchAll(/\bplugin\s*\(\s*withName\s*:\s*/g)) {
      const arg = x.code
        .slice(m.index + m[0].length, x.match.get(m.index + m[0].indexOf("(")))
        .replace(/\s+/g, "");
      const okTarget =
        x === relay &&
        /^(?:KeysChangedRelay|Self)\.targetJsName$/.test(arg) &&
        jsName !== null &&
        target === jsName &&
        [...relay.code.matchAll(/\b(?:let|var)\s+targetJsName\b/g)].length ===
          1;
      if (!okTarget) {
        add(
          rule,
          x,
          m.index,
          `plugin(withName:) only in ${KEYS_EVENT.file}, as KeysChangedRelay.targetJsName, declared once as E2eePlugin's jsName literal ("${jsName ?? "?"}"; targetJsName is "${target ?? "?"}")`,
        );
      }
    }
  }
}

/**
 * G8b-log (W2 Stage 5): no logging anywhere in the sources: the Swift and
 * Foundation printers, NSLog/NSLogv, os_log/OSLog/Logger/os_signpost,
 * CAPLog, fputs, and the process's standard streams (FileHandle
 * .standardError/.standardOutput, C stderr/stdout).
 */
const LOG_NAMES =
  /\b(?:print|debugPrint|NSLog|NSLogv|os_log|OSLog|os_signpost|dump|Logger|CAPLog|fputs|standardError|standardOutput|stderr|stdout)\b/g;
function checkNoLogging(swift, add) {
  for (const f of swift) {
    for (const m of f.code.matchAll(LOG_NAMES)) {
      // An argument label (`f(print: x)`, `(a, print: Bool)`) is not a use:
      // `name:` right after `(` or `,`. Anything else followed by `:` is
      // (the ternary `c ? print : g` hands print out as a value).
      const after = f.code.slice(
        m.index + m[0].length,
        m.index + m[0].length + 8,
      );
      const before = f.code.slice(Math.max(0, m.index - 40), m.index);
      if (/^\s*:(?!:)/.test(after) && /[(,]\s*$/.test(before)) continue;
      add(
        "G8b-log",
        f,
        m.index,
        `${m[0]} in the sources: nothing here is logged (frame keys pass through Swift)`,
      );
    }
  }
}

/**
 * G8b-dynamic (W2 re-review): no dynamic dispatch that would reach the
 * banned page channels (or anything else) by a NAME the scan cannot see:
 * no Selector type (`Selector("x")`, `Selector(stringLiteral:)`, a
 * `: Selector = "x"` literal) and no NSSelectorFromString; no
 * `.perform(` and no bare `perform(#selector…)`; no key-value coding
 * (`value`/`setValue`/`mutable…Value` with a forKey/forKeyPath/
 * forUndefinedKey label, setValuesForKeys, dictionaryWithValues). `#selector`
 * stays (UIKit target/action is checked at compile time), and so do the
 * real tree's own `perform(_:uploadBody:cap:)` (AttachmentTransfer) and
 * `URLRequest.setValue(_:forHTTPHeaderField:)`: a setValue( is allowed only
 * with exactly those two arguments.
 */
function checkDynamicDispatch(swift, add) {
  const rule = "G8b-dynamic";
  const why = "dynamic dispatch by name: the scan cannot follow it";
  for (const f of swift) {
    for (const m of f.code.matchAll(
      /\b(?:NSSelectorFromString|Selector|setValuesForKeys|dictionaryWithValues)\b|\.\s*perform\s*\(|\bperform\s*\(\s*#selector\b/g,
    )) {
      add(rule, f, m.index, `${m[0].replace(/\s+/g, "")}: ${why}`);
    }
    for (const m of f.code.matchAll(
      /\b(value|setValue|mutableArrayValue|mutableSetValue|mutableOrderedSetValue)\s*\(/g,
    )) {
      if (/\bfunc\s+$/.test(f.code.slice(Math.max(0, m.index - 20), m.index))) {
        continue; // a declaration (E2eeCallArgs.value(_:))
      }
      const open = m.index + m[0].length - 1;
      const labels = callArgs(f, open).map(
        ([a, b]) =>
          /^\s*([A-Za-z_]\w*)\s*:(?!:)/.exec(f.code.slice(a, b))?.[1] ?? "_",
      );
      const kvc = labels.some((l) =>
        ["forKey", "forKeyPath", "forUndefinedKey"].includes(l),
      );
      const header =
        m[1] === "setValue" && labels.join(",") === "_,forHTTPHeaderField";
      if (kvc || (m[1] === "setValue" && !header)) {
        add(
          rule,
          f,
          m.index,
          `${m[1]}(${labels.map((l) => `${l}:`).join("")}): key-value coding is ${why}`,
        );
      }
    }
  }
}

/**
 * G8c-plugin-final (W2 re-review): both plugin classes are `final` (never
 * `open`), no type of these sources inherits from either, and neither is
 * extended outside its own file (an extension elsewhere could add an @objc
 * method the per-file plugin rules never look at).
 */
function checkPluginsFinal(swift, add) {
  const rule = "G8c-plugin-final";
  const home = PLUGIN_HOME;
  const names = Object.keys(home);
  const nameRe = new RegExp(`\\b(${names.join("|")})\\b`);
  const declared = new Set();
  for (const f of swift) {
    for (const t of f.frames) {
      if (t.kind !== "type") continue;
      const head = f.code.slice(t.declPos, t.open);
      const isClass = f.code.startsWith("class", t.declPos);
      const isExt = f.code.startsWith("extension", t.declPos);
      if (isClass && names.includes(t.name)) {
        declared.add(t.name);
        const mods = f.code.slice(
          f.code.lastIndexOf("\n", t.declPos) + 1,
          t.declPos,
        );
        if (
          !/\bfinal\b/.test(mods) ||
          /\bopen\b/.test(mods) ||
          f.rel !== home[t.name]
        ) {
          add(
            rule,
            f,
            t.declPos,
            `class ${t.name} must be declared final (not open), once, in ${home[t.name]}`,
          );
        }
      }
      const colon = head.indexOf(":");
      const inherits = colon >= 0 ? nameRe.exec(head.slice(colon)) : null;
      if (inherits && !isExt) {
        add(
          rule,
          f,
          t.declPos,
          `${t.name} inherits from ${inherits[1]}: a subclass would escape the plugin rules`,
        );
      }
      if (isExt && names.includes(t.name) && f.rel !== home[t.name]) {
        add(
          rule,
          f,
          t.declPos,
          `extension ${t.name} outside ${home[t.name]}: it could add plugin methods no rule sees`,
        );
      }
    }
  }
  for (const n of names) {
    if (!declared.has(n)) add(rule, null, null, `class ${n} not found`);
  }
}

/**
 * G8c-audio-plugin (phase 2 C-W2-5): the plugin classes of these sources are
 * exactly E2eePlugin and SlogaCallAudioPlugin; SlogaCallAudioPlugin lives in
 * CallAudioSession.swift as `@objc(SlogaCallAudioPlugin) … class
 * SlogaCallAudioPlugin: CAPPlugin, CAPBridgedPlugin`, jsName "SlogaCallAudio",
 * pluginMethods exactly the two literal CAPPluginMethods start and stop, and
 * its only @objc members are those two `(_ call: CAPPluginCall)` methods; the
 * file names nothing of the E2EE core. It is constructed and armed only in
 * SlogaBridgeViewController.swift, armed before it is registered, in the
 * same block as the E2ee plugin (the main-frame guard's).
 *
 * G8d-passkey-plugin (passkeys plan, Step 1) is the same rule for
 * PasskeyPlugin (PasskeyPlugin.swift, jsName "Passkey", methods isAvailable,
 * create and get), and it also requires the block to be the `if` that tests
 * the main-frame guard itself, so a passkey sheet can only be raised by the
 * app's own main frame.
 *
 * G8e-applock-plugin (app lock plan 6, iPhone wave) is the same rule again
 * for AppLockPlugin (AppLockPlugin.swift, jsName "AppLock", the eight
 * methods of APP_LOCK.methods), guarded like the passkey plugin, and the
 * arm-then-register pair must also sit in capacitorDidLoad. What the plugin
 * may send to the page is checkAppLock's.
 */
function checkPluginClassSet(swift, add) {
  for (const f of swift) {
    for (const t of f.frames) {
      if (t.kind !== "type" || !f.code.startsWith("class", t.declPos)) continue;
      if (!/:[^{]*\bCAPPlugin\b/.test(f.code.slice(t.declPos, t.open)))
        continue;
      if (!has(PLUGIN_HOME, t.name) || f.rel !== PLUGIN_HOME[t.name]) {
        add(
          "G8c-audio-plugin",
          f,
          t.declPos,
          `Capacitor plugin class ${t.name} in ${f.rel}; the plugins are exactly ${PLUGIN_CLASSES.join(", ")} (each in its own file)`,
        );
      }
    }
  }
}

/**
 * One leaf plugin (`spec` is AUDIO, PASSKEY or APP_LOCK); see
 * checkPluginClassSet.
 */
function checkLeafPlugin(swift, add, spec) {
  const rule = spec.rule;
  const f = swift.find((x) => x.rel === spec.file);
  if (!f) {
    add(rule, null, null, `${spec.file} not found`);
    return;
  }
  const types = f.frames.filter(
    (t) => t.kind === "type" && t.name === spec.type,
  );
  const cls = types.length === 1 ? types[0] : null;
  if (
    !cls ||
    !f.code.startsWith("class", cls.declPos) ||
    !/:\s*CAPPlugin\s*,\s*CAPBridgedPlugin\s*$/.test(
      f.code.slice(cls.declPos, cls.open),
    ) ||
    !new RegExp(
      `@objc\\s*\\(\\s*${spec.type}\\s*\\)\\s*(?:(?:public|open|final)\\s+)*$`,
    ).test(f.code.slice(Math.max(0, cls.declPos - 80), cls.declPos))
  ) {
    add(
      rule,
      f,
      cls?.declPos ?? null,
      `${spec.file} must declare @objc(${spec.type}) class ${spec.type}: CAPPlugin, CAPBridgedPlugin once`,
    );
    return;
  }
  // final (W2 Stage 5): a subclass declared elsewhere would be a plugin
  // class of its own that inherits start/stop and escapes this rule.
  const modifiers = new RegExp(
    `@objc\\s*\\(\\s*${spec.type}\\s*\\)\\s*((?:(?:public|open|final)\\s+)*)$`,
  ).exec(f.code.slice(Math.max(0, cls.declPos - 80), cls.declPos))[1];
  if (!/\bfinal\b/.test(modifiers) || /\bopen\b/.test(modifiers)) {
    add(
      rule,
      f,
      cls.declPos,
      `${spec.type} must be declared final (and not open): a subclass would escape this rule`,
    );
  }
  const inCls = (p) => frameAt(f, p, (fr) => fr.kind === "type") === cls;
  const js = [...f.code.matchAll(/\bjsName\s*=\s*/g)].filter((m) =>
    inCls(m.index),
  );
  const jsLit =
    js.length === 1 ? f.strings.get(js[0].index + js[0][0].length) : null;
  if (!jsLit || jsLit.interpolated || jsLit.value !== spec.jsName) {
    add(
      rule,
      f,
      js[0]?.index ?? cls.declPos,
      `${spec.type}.jsName must be "${spec.jsName}", once`,
    );
  }
  // pluginMethods = [ CAPPluginMethod(name: "start", …), CAPPluginMethod(name: "stop", …) ]
  const pm = [...f.code.matchAll(/\bpluginMethods\s*:[^=]*=\s*/g)].filter((m) =>
    inCls(m.index),
  );
  let names = null;
  if (pm.length === 1 && f.code[pm[0].index + pm[0][0].length] === "[") {
    const open = pm[0].index + pm[0][0].length;
    const close = f.match.get(open);
    let rest = f.code.slice(open + 1, close);
    names = [];
    for (const m of f.code
      .slice(open, close)
      .matchAll(/\bCAPPluginMethod\s*\(/g)) {
      const p = open + m.index + m[0].length - 1;
      const args = callArgs(f, p);
      const nameArg = args[0] ? f.code.slice(...args[0]) : "";
      const lit = /^\s*name\s*:\s*/.exec(nameArg);
      const s = lit ? f.strings.get(args[0][0] + lit[0].length) : null;
      names.push(
        s &&
          !s.interpolated &&
          skipSpace(f.code, s.end) === args[0][1] &&
          args.length === 2 &&
          /^\s*returnType\s*:\s*CAPPluginReturnPromise\s*$/.test(
            f.code.slice(...args[1]),
          )
          ? s.value
          : "<not a plain promise method>",
      );
      const span = f.code.slice(open + m.index, f.match.get(p) + 1);
      rest = rest.replace(span, "");
    }
    if (!/^[\s,]*$/.test(rest)) names.push("<something else>");
  }
  if (
    !names ||
    [...names].sort().join(",") !== [...spec.methods].sort().join(",")
  ) {
    add(
      rule,
      f,
      pm[0]?.index ?? cls.declPos,
      `${spec.type}.pluginMethods must be exactly [${spec.methods.join(", ")}] as literal CAPPluginMethod(name:, returnType: CAPPluginReturnPromise), got [${(names ?? []).join(", ")}]`,
    );
  }
  // @objc members: the class attribute and the two plugin methods only.
  const objcFuncs = new Set();
  for (const m of f.code.matchAll(/@objc\b/g)) {
    const after = f.code.slice(m.index, m.index + 300);
    if (
      new RegExp(
        `^@objc\\s*\\(\\s*${spec.type}\\s*\\)\\s*(?:(?:public|open|final)\\s+)*class\\s+${spec.type}\\b`,
      ).test(after)
    ) {
      continue;
    }
    const fn =
      /^@objc(?:\s+(?:public|internal|open|final|dynamic))*\s+func\s+(\w+)\s*\(\s*_\s+\w+\s*:\s*CAPPluginCall\s*\)/.exec(
        after,
      );
    if (
      fn &&
      spec.methods.includes(fn[1]) &&
      !objcFuncs.has(fn[1]) &&
      inCls(m.index)
    ) {
      objcFuncs.add(fn[1]);
      continue;
    }
    add(
      rule,
      f,
      m.index,
      `${spec.file}: an @objc member other than ${spec.methods.join("/")}(_ call: CAPPluginCall)`,
    );
  }
  for (const name of spec.methods) {
    if (!objcFuncs.has(name)) {
      add(
        rule,
        f,
        cls.declPos,
        `${spec.type} has no @objc func ${name}(_ call: CAPPluginCall)`,
      );
    }
  }
  for (const m of f.code.matchAll(AUDIO_FORBIDDEN)) {
    add(
      rule,
      f,
      m.index,
      `${spec.file} names ${m[0]}; ${spec.what} never reaches the E2EE core`,
    );
  }
  // Constructed and armed only by the bridge view controller, armed first,
  // in the E2ee plugin's (guarded) block.
  const sites = (re) =>
    swift.flatMap((x) =>
      [...x.code.matchAll(re)].map((m) => ({ f: x, p: m.index })),
    );
  const built = sites(
    new RegExp(`\\b${spec.type}\\s*(?:\\.\\s*init\\s*)?\\(`, "g"),
  );
  const armed = sites(new RegExp(`\\b${spec.type}\\s*\\.\\s*arm\\s*\\(`, "g"));
  // The E2ee plugin's registration, either form (W2 Stage 5 binds the
  // instance first so KeysChangedRelay can be attached to it).
  const e2ee = e2eeRegistrations(swift);
  const block = (s) => frameAt(s.f, s.p, (fr) => fr.kind !== "closure");
  // spec.guarded (the passkey plugin): the block is the `if` on the
  // main-frame guard itself, and the class is never handed out as a type
  // (`T.self`: registerPluginType would build it outside this block).
  const guardedBlock = (s) => {
    const b = block(s);
    return (
      !!b &&
      /^\s*if\b[^{]*\b(?:bridgeGuard|MainFrameBridgeGuard)\b/.test(
        s.f.code.slice(b.declPos, b.open),
      )
    );
  };
  const asType = sites(new RegExp(`\\b${spec.type}\\s*\\.\\s*self\\b`, "g"));
  const ok =
    built.length === 1 &&
    armed.length === 1 &&
    e2ee.length === 1 &&
    built[0].f.rel === CAPS.file &&
    armed[0].f === built[0].f &&
    e2ee[0].f === built[0].f &&
    armed[0].p < built[0].p &&
    block(built[0]) === block(armed[0]) &&
    block(built[0]) === block(e2ee[0]) &&
    block(built[0])?.kind === "control" &&
    /\bregisterPluginInstance\s*\(\s*$/.test(
      built[0].f.code.slice(Math.max(0, built[0].p - 40), built[0].p),
    ) &&
    (!spec.guarded || (guardedBlock(built[0]) && asType.length === 0)) &&
    // spec.within (the app lock plugin): and in that function of the file.
    (!spec.within || funcAt(built[0].f, built[0].p)?.name === spec.within);
  if (!ok) {
    add(
      rule,
      built[0]?.f ?? null,
      built[0]?.p ?? null,
      `${spec.type} must be armed, then built once as registerPluginInstance(${spec.type}()), in ${CAPS.file}'s guarded block with the E2ee plugin${spec.within ? ` (in ${spec.within})` : ""}`,
    );
  }
}

/**
 * G8e-applock-page and G8e-applock-state (app lock plan 6, iPhone wave).
 * checkLeafPlugin(APP_LOCK) pins the plugin's shape and where it is
 * registered; this pins what it can send to the page and what may touch the
 * lock.
 *
 * G8e-applock-page, AppLockPlugin.swift:
 *   - no page event and no call kept open: none of APP_LOCK_PAGE_NAMES is
 *     named in the plugin, the state or the policy file, and the plugin
 *     overrides nothing (no `load` that could wire a hook);
 *   - every `resolve(` is `call.resolve(`, in a function listed in
 *     APP_LOCK_RESOLVES, once per function, with exactly the listed
 *     entries as one inline dictionary literal (or no argument); `state` is
 *     only ever `let state = AppLockState.shared` or `state.<member>`, and
 *     `unlocked` is the one parameter of the closure handed to
 *     `authenticate`;
 *   - `.reject(` on anything but `Self` appears once, in the helper `reject`,
 *     as `call.reject(failure.rawValue, failure.rawValue)` with `failure` its
 *     `Failure` parameter (never an `error:` argument, whose text Capacitor
 *     would forward);
 *   - every string literal is one of APP_LOCK_LITERALS, not interpolated.
 *
 * G8e-applock-state:
 *   - AppLockState is named only in its own file, in the plugin as
 *     `AppLockState.shared` followed by one of APP_LOCK_PLUGIN_MAY_USE (so a
 *     page can never start the lock or report a page load), and in the
 *     bridge view controller as `AppLockState.shared.start()` or
 *     `.pageStarted()`;
 *   - `AppLockState.shared.start()` is written once, as a statement of
 *     capacitorDidLoad itself, before the guarded block (the cover must not
 *     depend on the guard or on any plugin); `.pageStarted()` at least once,
 *     in that function;
 *   - the members of APP_LOCK_STATE_DECLS are each declared once, directly
 *     in AppLockState, with the pinned type;
 *   - in AppLockState.swift `unlocked` is declared once, is assigned only
 *     the literals `true` and `false`, `true` only inside promptSucceeded
 *     (a prompt the user passed), and is never passed inout or mutated
 *     through a member;
 *   - AppLockState.swift names nothing of the E2EE core;
 *   - in the plugin, the state and the policy file: any name holding
 *     `NotificationCenter` is exactly `let center =
 *     NotificationCenter.default`, a statement of AppLockState.swift's
 *     startImpl; `center` (not a member of something else) is that binding
 *     or `center.addObserver(`; `addObserver` is only that call, with
 *     exactly `(forName: UIApplication.<one of APP_LOCK_OBSERVED>, object:
 *     nil, queue: nil)`, each name at most once; `Notification` and
 *     `NSNotification` are named nowhere; startImpl is declared `func
 *     startImpl() {` (no name of the lock's own, no center of its own, no
 *     observer a request could wait in).
 * Function-typed stored properties and enum payloads in these files are
 * G8b-stash, like everywhere else: none is listed in STORED_CLOSURES.
 * Limits: lexical. A value's type is pinned only where a declaration is; a
 * tuple assignment to `unlocked` is not seen. The observer pin covers the
 * notification center only: a closure handed to another SDK call that keeps
 * it (a timer, a work item, a UIAction) is not seen.
 */
function checkAppLock(swift, add) {
  const page = "G8e-applock-page";
  const stateRule = "G8e-applock-state";
  const f = swift.find((x) => x.rel === APP_LOCK.file);
  const st = swift.find((x) => x.rel === APP_LOCK.state);
  const bridge = swift.find((x) => x.rel === CAPS.file);
  const stateName = APP_LOCK.stateType;
  const shared = `${stateName}.shared`;
  if (!st) add(stateRule, null, null, `${APP_LOCK.state} not found`);

  // No page event, no call kept open, no bridge or web view.
  for (const x of swift) {
    if (![APP_LOCK.file, APP_LOCK.state, APP_LOCK.policy].includes(x.rel)) {
      continue;
    }
    for (const m of x.code.matchAll(APP_LOCK_PAGE_NAMES)) {
      add(
        page,
        x,
        m.index,
        `${m[0]} in ${x.rel}: the app lock sends the page no event and keeps no call open; the page asks with getState`,
      );
    }
  }

  // No center of its own, no observer but the lifecycle ones.
  const observed = new Set();
  for (const x of swift) {
    if (![APP_LOCK.file, APP_LOCK.state, APP_LOCK.policy].includes(x.rel)) {
      continue;
    }
    const inHome = (p) =>
      x === st && funcAt(x, p)?.name === APP_LOCK_OBSERVER_HOME;
    for (const m of x.code.matchAll(/\b\w*NotificationCenter\w*/g)) {
      const ok =
        m[0] === "NotificationCenter" &&
        inHome(m.index) &&
        /\blet\s+center\s*=\s*$/.test(
          x.code.slice(Math.max(0, m.index - 24), m.index),
        ) &&
        /^\s*\.\s*default[ \t]*(?:\n|;)/.test(
          x.code.slice(m.index + m[0].length),
        );
      if (!ok) {
        add(
          stateRule,
          x,
          m.index,
          `${m[0]} here: the app lock names a notification center only as let center = NotificationCenter.default in ${APP_LOCK.state}'s ${APP_LOCK_OBSERVER_HOME}, never one of its own`,
        );
      }
    }
    for (const m of x.code.matchAll(/\b(?:NS)?Notification\b/g)) {
      add(
        stateRule,
        x,
        m.index,
        `${m[0]} in ${x.rel}: the app lock has no notification of its own; it observes UIApplication.<${APP_LOCK_OBSERVED.join("|")}> only`,
      );
    }
    for (const m of x.code.matchAll(/\bcenter\b/g)) {
      const before = x.code.slice(Math.max(0, m.index - 12), m.index);
      const after = x.code.slice(m.index + m[0].length);
      // A member of something else (`.center`) is not the local.
      if (/\.\s*$/.test(before)) continue;
      const bound =
        /\blet\s+$/.test(before) &&
        /^\s*=\s*NotificationCenter\s*\.\s*default[ \t]*(?:\n|;)/.test(after);
      if (bound || /^\s*\.\s*addObserver\s*\(/.test(after)) continue;
      add(
        stateRule,
        x,
        m.index,
        "center here: it is only let center = NotificationCenter.default, used as center.addObserver(",
      );
    }
    for (const m of x.code.matchAll(/\baddObserver\b/g)) {
      const open = skipSpace(x.code, m.index + m[0].length);
      const text =
        x.code[open] === "("
          ? normalized(x, open, x.match.get(open) + 1)
          : null;
      const name =
        /^\(forName:UIApplication\.(\w+),object:nil,queue:nil\)$/.exec(
          text ?? "",
        )?.[1] ?? null;
      const onCenter = /(?:^|[^.\w\s])\s*center\s*\.\s*$/.test(
        x.code.slice(Math.max(0, m.index - 24), m.index),
      );
      if (!onCenter || !APP_LOCK_OBSERVED.includes(name)) {
        add(
          stateRule,
          x,
          m.index,
          `addObserver here: only center.addObserver(forName: UIApplication.<${APP_LOCK_OBSERVED.join("|")}>, object: nil, queue: nil), the app's own lifecycle`,
        );
      } else if (!inHome(m.index)) {
        add(
          stateRule,
          x,
          m.index,
          `addObserver outside ${APP_LOCK.state}'s ${APP_LOCK_OBSERVER_HOME}: the lifecycle observers are registered there, once, and nowhere a request could wait in one`,
        );
      } else if (observed.has(name)) {
        add(
          stateRule,
          x,
          m.index,
          `a second observer for ${name}: each lifecycle notification is observed once`,
        );
      } else {
        observed.add(name);
      }
    }
    // The function that registers them is handed nothing to capture.
    for (const m of x.code.matchAll(
      new RegExp(`\\bfunc\\s+${APP_LOCK_OBSERVER_HOME}\\b`, "g"),
    )) {
      if (!/^func\s+\w+\s*\(\s*\)\s*\{/.test(x.code.slice(m.index))) {
        add(
          stateRule,
          x,
          m.index,
          `${APP_LOCK_OBSERVER_HOME} must be declared as func ${APP_LOCK_OBSERVER_HOME}() {: the function that registers the observers takes no argument, so no request's completion can be captured in one`,
        );
      }
    }
  }

  if (f) {
    for (const m of f.code.matchAll(/\boverride\b/g)) {
      add(
        page,
        f,
        m.index,
        `an override in ${f.rel}: the plugin is its eight methods and nothing Capacitor calls besides`,
      );
    }
    for (const s of f.strings.values()) {
      if (s.interpolated || !APP_LOCK_LITERALS.has(s.value)) {
        add(
          page,
          f,
          s.start,
          `a string literal in ${f.rel} that is not one of its pinned names, keys and codes`,
        );
      }
    }

    // call.resolve(…): one per listed function, the listed entries only.
    const resolved = new Map();
    for (const m of f.code.matchAll(/\bresolve\s*\(/g)) {
      const open = m.index + m[0].length - 1;
      const fn = funcAt(f, m.index)?.name ?? "";
      const onCall = /\bcall\s*\.\s*$/.test(
        f.code.slice(Math.max(0, m.index - 20), m.index),
      );
      const args = callArgs(f, open);
      let entries = null;
      if (args.length === 0) entries = [];
      else if (args.length === 1) {
        const at = skipSpace(f.code, args[0][0]);
        const end = f.code[at] === "[" ? f.match.get(at) : -1;
        if (end >= 0 && skipSpace(f.code, end + 1) === args[0][1]) {
          entries = callArgs(f, at).map(([a, b]) => normalized(f, a, b));
        }
      }
      const want = has(APP_LOCK_RESOLVES, fn) ? APP_LOCK_RESOLVES[fn] : null;
      let ok =
        onCall &&
        !!want &&
        !!entries &&
        !entries.includes(null) &&
        [...entries].sort().join("\n") === [...want].sort().join("\n");
      if (ok && fn === "authenticate") {
        // `unlocked` is the Bool the state hands the completion.
        ok = ancestors(frameAt(f, m.index)).some(
          (c) =>
            c.kind === "closure" &&
            /^\s*unlocked\s+in\b/.test(f.code.slice(c.open + 1, c.close)) &&
            calleeOf(f, c).name === "authenticate",
        );
      }
      resolved.set(fn, (resolved.get(fn) ?? 0) + 1);
      if (!ok) {
        add(
          page,
          f,
          m.index,
          `resolve( in ${fn || "no function"}: only call.resolve(${want ? `[${want.join(", ")}]` : "…"}) in ${Object.keys(APP_LOCK_RESOLVES).join(", ")}, the result shapes of APP_LOCK_RESOLVES`,
        );
      }
    }
    for (const fn of Object.keys(APP_LOCK_RESOLVES)) {
      if (resolved.get(fn) !== 1) {
        add(
          page,
          f,
          null,
          `${fn} must resolve exactly once in the source (found ${resolved.get(fn) ?? 0}); one success path, no default`,
        );
      }
    }
    for (const m of f.code.matchAll(/\b(?:let|var)\s+unlocked\b/g)) {
      add(
        page,
        f,
        m.index,
        "unlocked is only the parameter of the closure handed to authenticate",
      );
    }

    // call.reject(…): the fixed code twice, never an OS error or its text.
    let rejects = 0;
    for (const m of f.code.matchAll(/\.\s*reject\s*\(/g)) {
      const receiver =
        /([A-Za-z_]\w*)\s*[?!]?\s*$/.exec(
          f.code.slice(Math.max(0, m.index - 60), m.index),
        )?.[1] ?? "";
      if (receiver === "Self") continue;
      rejects++;
      const open = m.index + m[0].length - 1;
      const helper = funcAt(f, m.index);
      const ok =
        receiver === "call" &&
        helper?.name === "reject" &&
        /\(\s*_\s+call\s*:\s*CAPPluginCall\s*,\s*_\s+failure\s*:\s*Failure\s*\)\s*$/.test(
          f.code.slice(helper.declPos, helper.open),
        ) &&
        normalized(f, open, f.match.get(open) + 1) === APP_LOCK_REJECT;
      if (!ok) {
        add(
          page,
          f,
          m.index,
          "the plugin rejects only in its reject(_ call: CAPPluginCall, _ failure: Failure) helper, as call.reject(failure.rawValue, failure.rawValue)",
        );
      }
    }
    if (rejects !== 1) {
      add(
        page,
        f,
        null,
        `${f.rel} must hold exactly one call.reject( (found ${rejects})`,
      );
    }

    // `state` is the shared lock state and nothing else.
    for (const m of f.code.matchAll(/\bstate\b/g)) {
      const before = f.code.slice(Math.max(0, m.index - 12), m.index);
      const after = f.code.slice(m.index + m[0].length);
      const bound =
        /\blet\s+$/.test(before) &&
        new RegExp(
          `^\\s*=\\s*${stateName}\\s*\\.\\s*shared[ \\t]*(?:\\n|;)`,
        ).test(after);
      const member = /^\s*\.\s*([A-Za-z_]\w*)/.exec(after)?.[1];
      if (
        bound ||
        (!/\.\s*$/.test(before) && APP_LOCK_PLUGIN_MAY_USE.includes(member))
      ) {
        continue;
      }
      add(
        stateRule,
        f,
        m.index,
        `state here: in ${f.rel} it is only let state = ${shared}, used as state.<${APP_LOCK_PLUGIN_MAY_USE.join("|")}>`,
      );
    }
  }

  // Who may name AppLockState, and how.
  const starts = [];
  let pageLoads = 0;
  for (const x of swift) {
    if (x === st) continue;
    const mayUse =
      x === f
        ? APP_LOCK_PLUGIN_MAY_USE
        : x === bridge
          ? APP_LOCK_BRIDGE_MAY_USE
          : [];
    for (const m of x.code.matchAll(new RegExp(`\\b${stateName}\\b`, "g"))) {
      const after = x.code.slice(m.index + stateName.length);
      const use = /^\s*\.\s*shared\b\s*(?:\.\s*([A-Za-z_]\w*))?/.exec(after);
      const member = use?.[1] ?? null;
      const bound =
        x === f &&
        !!use &&
        member === null &&
        /\blet\s+state\s*=\s*$/.test(
          x.code.slice(Math.max(0, m.index - 24), m.index),
        );
      let ok = bound || (member !== null && mayUse.includes(member));
      if (ok && x === bridge) {
        // A bare call, in the function that sets the shell up.
        const rest = after.slice(use[0].length);
        ok =
          /^\s*\(\s*\)/.test(rest) &&
          funcAt(x, m.index)?.name === APP_LOCK.within;
        if (ok && member === "start") starts.push(m.index);
        if (ok && member === "pageStarted") pageLoads++;
      }
      if (!ok) {
        add(
          stateRule,
          x,
          m.index,
          `${stateName} here: outside ${APP_LOCK.state} it is named only as ${shared}.<${APP_LOCK_PLUGIN_MAY_USE.join("|")}> in ${APP_LOCK.file} and as ${shared}.start() / .pageStarted() in ${CAPS.file}'s ${APP_LOCK.within}`,
        );
      }
    }
  }
  const armed = bridge
    ? [
        ...bridge.code.matchAll(
          new RegExp(`\\b${APP_LOCK.type}\\s*\\.\\s*arm\\s*\\(`, "g"),
        ),
      ]
    : [];
  const guardBlock =
    armed.length === 1
      ? frameAt(bridge, armed[0].index, (fr) => fr.kind !== "closure")
      : null;
  if (
    starts.length !== 1 ||
    !guardBlock ||
    frameAt(bridge, starts[0]) !== funcAt(bridge, starts[0]) ||
    starts[0] > guardBlock.declPos
  ) {
    add(
      stateRule,
      bridge ?? null,
      starts[0] ?? null,
      `${shared}.start() must be written exactly once (found ${starts.length}), as a statement of ${APP_LOCK.within} itself, before the guarded block: the cover does not depend on the guard or on a plugin`,
    );
  }
  if (!pageLoads) {
    add(
      stateRule,
      bridge ?? null,
      null,
      `${shared}.pageStarted() not found in ${CAPS.file}'s ${APP_LOCK.within}: a new page must put the cover back until it reports in`,
    );
  }

  if (!st) return;
  // The typed members the plugin's results are read from.
  const cls = st.frames.filter(
    (t) =>
      t.kind === "type" &&
      t.name === stateName &&
      st.code.startsWith("class", t.declPos),
  );
  if (cls.length !== 1) {
    add(
      stateRule,
      st,
      null,
      `${APP_LOCK.state} must declare class ${stateName} once`,
    );
  }
  for (const [name, { text, shape }] of Object.entries(APP_LOCK_STATE_DECLS)) {
    const decls = swift.flatMap((x) =>
      [...x.code.matchAll(new RegExp(`\\b(?:var|let|func)\\s+${name}\\b`, "g"))]
        .filter(
          (m) =>
            frameAt(x, m.index, (fr) => fr.kind !== "control")?.name ===
            stateName,
        )
        .map((m) => ({ x, p: m.index })),
    );
    const ok =
      decls.length === 1 &&
      decls[0].x === st &&
      frameAt(st, decls[0].p, (fr) => fr.kind !== "control") === cls[0] &&
      shape.test(st.code.slice(decls[0].p));
    if (!ok) {
      add(
        stateRule,
        decls[0]?.x ?? st,
        decls[0]?.p ?? null,
        `${stateName}.${name} must be declared once, directly in ${stateName}, as ${text}`,
      );
    }
  }

  // `unlocked`: only a prompt the user passed sets it.
  const unlockedDecls = [...st.code.matchAll(/\b(?:let|var)\s+unlocked\b/g)];
  if (
    unlockedDecls.length !== 1 ||
    !/^var\s+unlocked\s*=\s*false\b/.test(st.code.slice(unlockedDecls[0].index))
  ) {
    add(
      stateRule,
      st,
      unlockedDecls[0]?.index ?? null,
      "unlocked must be declared once, as var unlocked = false (in memory only, a new process starts locked)",
    );
  }
  for (const m of st.code.matchAll(/\bunlocked\b/g)) {
    const before = st.code.slice(Math.max(0, m.index - 16), m.index);
    const after = st.code.slice(m.index + m[0].length);
    let why = null;
    // `&unlocked` or `&self.unlocked`; `&&` is the operator.
    if (/(?:^|[^&])&\s*(?:self\s*\.\s*)?$/.test(before)) why = "passed inout";
    else if (/^\s*\.(?!\.)/.test(after)) why = "mutated through a member";
    else {
      const assigned = /^\s*([-+*/%&|^]?=)(?!=)\s*([A-Za-z_]\w*|\S)?/.exec(
        after,
      );
      if (assigned) {
        const value = assigned[2];
        const rest = after.slice(assigned[0].length);
        const plain =
          assigned[1] === "=" &&
          (value === "true" || value === "false") &&
          /^[ \t]*(?:\n|;|\})/.test(rest);
        if (!plain) why = "assigned something other than a literal";
        else if (
          value === "true" &&
          funcAt(st, m.index)?.name !== APP_LOCK_UNLOCKER
        ) {
          why = `set true outside ${APP_LOCK_UNLOCKER}`;
        }
      }
    }
    if (why) {
      add(
        stateRule,
        st,
        m.index,
        `unlocked ${why}: only ${APP_LOCK_UNLOCKER}, the answer of a prompt the user passed, sets it true`,
      );
    }
  }
  for (const m of st.code.matchAll(AUDIO_FORBIDDEN)) {
    add(
      stateRule,
      st,
      m.index,
      `${st.rel} names ${m[0]}; the app lock never reaches the E2EE core`,
    );
  }
}

/**
 * G8d-passkey-extensions (passkeys plan rule R1): a sign-in passkey never
 * carries a WebAuthn extension, the pseudo-random function one above all.
 *   - In EVERY native source of the app (`wide`: the sources, the bindings
 *     and every other .swift under the app dir; `app.other`: its .m, .mm and
 *     .h, as raw text): no identifier and no string literal containing
 *     `prf` or `largeBlob` (any case). The system request types spell their
 *     extension inputs and outputs with exactly those words, so no request
 *     can set one and no result can be read from one. R1_FIXTURE_FILES (the
 *     R1 unit tests) are the one exception, for this ban only.
 *   - In PasskeyPlugin.swift and PasskeyWire.swift (both must exist): no
 *     identifier containing `extension` other than the Swift keyword, and no
 *     string literal containing it, so the options' `extensions` member is
 *     never looked up, except the one result name below.
 *   - `"clientExtensionResults"` is written exactly once in the sources, in
 *     PasskeyWire.swift, as `"clientExtensionResults": [String: Any](),`: the
 *     empty object built here, never a value.
 *   - AuthenticationServices and every ASAuthorization* name stay in
 *     PasskeyPlugin.swift, over the same wide scan: no other file builds a
 *     system credential request. No string literal of ANY file names them
 *     (PasskeyPlugin.swift included): a class reached through its name
 *     would be a request this scan cannot see.
 * Comments are blanked by the Swift lexer, so Swift prose may name what is
 * forbidden; the Objective-C family is scanned raw, comments included.
 */
function checkPasskeyExtensions(swift, add, wide, app) {
  const rule = "G8d-passkey-extensions";
  const why = "sign-in passkeys never carry a WebAuthn extension (R1)";
  for (const name of PASSKEY_FILES) {
    if (!swift.some((f) => f.rel === name)) {
      add(rule, null, null, `${name} not found`);
    }
  }
  const home = swift.find((f) => f.rel === PASSKEY.file) ?? null;
  const system = /AuthenticationServices|ASAuthorization/;
  const byName =
    "system credential types are never reached through a name in a string";
  for (const f of wide) {
    const fixtures = R1_FIXTURE_FILES.includes(f.rel);
    if (!fixtures) {
      for (const m of f.code.matchAll(/\b\w*(?:prf|largeblob)\w*\b/gi)) {
        add(rule, f, m.index, `${m[0]} in the sources: ${why}`);
      }
    }
    for (const m of f.code.matchAll(
      /\b(?:AuthenticationServices|ASAuthorization\w*)\b/g,
    )) {
      if (f !== home) {
        add(
          rule,
          f,
          m.index,
          `${m[0]} outside ${PASSKEY.file}: system credential requests are built there only`,
        );
      }
    }
    for (const s of f.strings.values()) {
      if (!fixtures && /prf|largeblob/i.test(s.value)) {
        add(rule, f, s.start, `a string literal naming "${s.value}": ${why}`);
      }
      if (system.test(s.value)) {
        add(
          rule,
          f,
          s.start,
          `a string literal naming "${s.value}" in ${f.rel}: ${byName}`,
        );
      }
    }
  }
  // Objective-C family: raw text, so a comment fails too (fail closed).
  for (const f of app.other) {
    for (const m of f.src.matchAll(/\w*(?:prf|largeblob)\w*/gi)) {
      add(rule, f, m.index, `${m[0]} in the sources: ${why}`);
    }
    for (const m of f.src.matchAll(
      /\w*(?:AuthenticationServices|ASAuthorization)\w*/g,
    )) {
      add(
        rule,
        f,
        m.index,
        `${m[0]} outside ${PASSKEY.file}: system credential requests are built there only`,
      );
    }
  }
  const results = [];
  for (const f of swift) {
    const passkeyFile = PASSKEY_FILES.includes(f.rel);
    for (const m of f.code.matchAll(/\b\w*extension\w*\b/gi)) {
      if (passkeyFile && m[0] !== "extension") {
        add(rule, f, m.index, `${m[0]} in ${f.rel}: ${why}`);
      }
    }
    for (const s of f.strings.values()) {
      if (/prf|largeblob/i.test(s.value)) {
        continue; // reported above
      } else if (s.value === PASSKEY_RESULTS.name && !s.interpolated) {
        results.push({ f, s });
      } else if (passkeyFile && /extension/i.test(s.value)) {
        add(
          rule,
          f,
          s.start,
          `a string literal naming "${s.value}" in ${f.rel}: ${why}`,
        );
      }
    }
  }
  const shape = `"${PASSKEY_RESULTS.name}" is written exactly once, in ${PASSKEY.wire}, as "${PASSKEY_RESULTS.name}": [String: Any](), (the empty object, never a value)`;
  if (results.length !== 1) {
    add(
      rule,
      results[1]?.f ?? null,
      results[1]?.s.start ?? null,
      `${shape} (found ${results.length})`,
    );
    return;
  }
  const { f, s } = results[0];
  let lineEnd = f.code.indexOf("\n", s.end);
  if (lineEnd < 0) lineEnd = f.code.length;
  const after = normalized(f, s.end, lineEnd);
  if (
    f.rel !== PASSKEY.wire ||
    (after !== `${PASSKEY_RESULTS.empty},` && after !== PASSKEY_RESULTS.empty)
  ) {
    add(rule, f, s.start, shape);
  }
}

/**
 * The raw `webcredentials:` entries of an entitlements plist: every
 * `<string>` of the associated-domains array that mentions webcredentials
 * (any case, so a misspelt prefix is compared and fails rather than being
 * skipped). XML comments are dropped first. null when the array is absent.
 */
function webcredentialEntries(text) {
  const plain = text.replace(/<!--[\s\S]*?-->/g, "");
  const key = PASSKEY_RP.domainsKey.replace(/\./g, "\\.");
  const array = new RegExp(
    `<key>\\s*${key}\\s*</key>\\s*<array>([\\s\\S]*?)</array>`,
  ).exec(plain);
  if (!array) return null;
  return [...array[1].matchAll(/<string>([\s\S]*?)<\/string>/g)]
    .map((m) => m[1])
    .filter((entry) => /webcredentials/i.test(entry));
}

/**
 * G8d-passkey-rp (passkeys plan rule R1): the Passkey plugin is driven by
 * the page, so it serves exactly one relying party, the sign-in passkey's.
 * A passkey under any other relying party (a backup-only one, later) must
 * be reachable from native code only, never through this plugin. `wide` is
 * every Swift file of the app (see loadApp).
 *   (1) The constant: `signInRelyingParty` is declared exactly once in the
 *       wide scan (let/var/func/case of that name), in PasskeyWire.swift, as
 *       `static let signInRelyingParty = "<host>"`: a plain one-line literal
 *       with no interpolation, nothing after it on its line and no operator
 *       or member access continuing it on the next, declared directly in
 *       the type PasskeyWire. A second declaration anywhere would be a way
 *       to shadow it. The literal equals PASSKEY_RP.host.
 *   (2) `relyingPartyIdentifier` is named exactly once in the wide scan, in
 *       PasskeyPlugin.swift, and the call it labels is exactly
 *       `ASAuthorizationPlatformPublicKeyCredentialProvider(
 *       relyingPartyIdentifier: PasskeyWire.signInRelyingParty)`: not a
 *       variable, not a literal, not a parsed value. No string literal
 *       names it either (key-value coding).
 *   (3) An `ASAuthorization…Provider` type is named only as that call or as
 *       a `-> ASAuthorizationPlatformPublicKeyCredentialProvider {` return
 *       type in PasskeyPlugin.swift: not `.init` taken as a value, not
 *       `.self`, not a typealias, not the security-key provider.
 *   (4) Both entitlements files associate the app with that host and no
 *       other: exactly one `webcredentials:` entry each, equal to the
 *       constant; App.entitlements may carry `?mode=developer`, the release
 *       file may not.
 *   (5) PasskeyPlugin.swift and PasskeyWire.swift hold no other host-shaped
 *       string literal (HOST_SHAPED): no second relying party is spelt
 *       there. A host assembled from pieces is not seen by (5); (2) is what
 *       keeps it from the system.
 */
function checkPasskeyRp(swift, wide, opts, add) {
  const { rule, why, owner, constant, label, provider } = PASSKEY_RP;
  const home = swift.find((f) => f.rel === PASSKEY.file);
  const wire = swift.find((f) => f.rel === PASSKEY.wire);
  if (!home || !wire) {
    add(rule, null, null, `${!home ? PASSKEY.file : PASSKEY.wire} not found`);
    return;
  }

  // (1) the constant.
  const declRe = new RegExp(`\\b(?:let|var|func|case)\\s+${constant}\\b`, "g");
  const decls = wide.flatMap((f) =>
    [...f.code.matchAll(declRe)].map((m) => ({ f, p: m.index })),
  );
  let pinned = null;
  if (decls.length === 1 && decls[0].f === wire) {
    const p = decls[0].p;
    const head = new RegExp(
      `^let\\s+${constant}\\s*(?::\\s*String\\s*)?=\\s*(?=")`,
    ).exec(wire.code.slice(p));
    const lit = head ? wire.strings.get(p + head[0].length) : null;
    const scope = frameAt(wire, p, (fr) => fr.kind !== "control");
    if (
      lit &&
      !lit.interpolated &&
      !lit.multi &&
      lit.hashes === 0 &&
      /\bstatic\s+$/.test(wire.code.slice(Math.max(0, p - 40), p))
    ) {
      let lineEnd = wire.code.indexOf("\n", lit.end);
      if (lineEnd < 0) lineEnd = wire.code.length;
      const next = wire.code[skipSpace(wire.code, lineEnd)];
      if (
        wire.code.slice(lit.end, lineEnd).trim() === "" &&
        (next === undefined || /[A-Za-z_@}]/.test(next)) &&
        scope?.kind === "type" &&
        scope.name === owner
      ) {
        pinned = lit;
      }
    }
  }
  if (!pinned) {
    add(
      rule,
      decls[0]?.f ?? wire,
      decls[0]?.p ?? null,
      `${owner}.${constant} must be declared exactly once in the app's Swift, in ${PASSKEY.wire}, as static let ${constant} = "${PASSKEY_RP.host}" (a plain literal, a direct member of ${owner}; found ${decls.length} declaration(s)): ${why}`,
    );
  } else if (pinned.value !== PASSKEY_RP.host) {
    add(
      rule,
      wire,
      pinned.start,
      `${owner}.${constant} is "${pinned.value}", not "${PASSKEY_RP.host}": ${why}`,
    );
  }
  const host = pinned?.value ?? PASSKEY_RP.host;

  // (2) the one relying party identifier handed to the system.
  const expected = `${label}:${owner}.${constant}`;
  const shape = `${provider}(${label}: ${owner}.${constant})`;
  const isTheCall = (open) =>
    normalized(home, open + 1, home.match.get(open)) === expected;
  const labelRe = new RegExp(`\\b${label}\\b`, "g");
  const headRe = new RegExp(`\\b${provider}\\s*\\(\\s*$`);
  let built = 0;
  for (const f of wide) {
    for (const m of f.code.matchAll(labelRe)) {
      let ok = false;
      if (f === home) {
        const before = f.code.slice(Math.max(0, m.index - 300), m.index);
        if (headRe.test(before)) {
          ok = isTheCall(f.code.lastIndexOf("(", m.index));
        }
      }
      if (ok) {
        built++;
      } else {
        add(
          rule,
          f,
          m.index,
          `${label} here: ${why}; it is written once, in ${PASSKEY.file}, as ${shape}`,
        );
      }
    }
    for (const s of f.strings.values()) {
      if (s.value.includes(label)) {
        add(
          rule,
          f,
          s.start,
          `a string literal naming "${s.value}" in ${f.rel}: ${why}; the relying party is never set through a name in a string`,
        );
      }
    }
  }
  if (built !== 1) {
    add(
      rule,
      home,
      null,
      `${shape} must appear exactly once, in ${PASSKEY.file} (found ${built}): ${why}`,
    );
  }

  // (3) provider types.
  for (const f of wide) {
    for (const m of f.code.matchAll(/\bASAuthorization\w*Provider\b/g)) {
      let ok = false;
      if (f === home && m[0] === provider) {
        const k = skipSpace(f.code, m.index + m[0].length);
        const returned = /->\s*$/.test(
          f.code.slice(Math.max(0, m.index - 20), m.index),
        );
        ok =
          (f.code[k] === "(" && !returned && isTheCall(k)) ||
          (f.code[k] === "{" && returned);
      }
      if (!ok) {
        add(
          rule,
          f,
          m.index,
          `${m[0]} here: a credential provider is built once, as ${shape} in ${PASSKEY.file}, and otherwise named only as a function's return type there: ${why}`,
        );
      }
    }
  }

  // (4) the entitlements associate the app with that host and no other.
  for (const e of PASSKEY_RP.entitlements) {
    let text;
    try {
      text = readFileSync(join(opts.root, e.rel), "utf8");
    } catch {
      add(rule, null, null, `${e.rel} not found`);
      continue;
    }
    const entries = webcredentialEntries(text);
    const hosts = (entries ?? []).map((entry) => {
      if (!entry.startsWith(PASSKEY_RP.scheme)) return entry;
      const value = entry.slice(PASSKEY_RP.scheme.length);
      return e.developer && value.endsWith(PASSKEY_RP.developerMode)
        ? value.slice(0, -PASSKEY_RP.developerMode.length)
        : value;
    });
    if (hosts.length !== 1 || hosts[0] !== host) {
      add(
        rule,
        null,
        null,
        `${e.rel}: ${PASSKEY_RP.domainsKey} must hold exactly one ${PASSKEY_RP.scheme} entry, for "${host}" (${owner}.${constant})${e.developer ? `, ${PASSKEY_RP.developerMode} allowed` : `, no ${PASSKEY_RP.developerMode}`}; found [${(entries ?? ["<no associated-domains array>"]).join(", ")}]`,
      );
    }
  }

  // (5) no other host spelt in the two passkey files.
  for (const f of [home, wire]) {
    for (const s of f.strings.values()) {
      if (s === pinned || !HOST_SHAPED.test(s.value)) continue;
      add(
        rule,
        f,
        s.start,
        `a host-shaped string literal "${s.value}" in ${f.rel}: ${why}; the only host these files name is ${owner}.${constant}`,
      );
    }
  }
}

/**
 * G8d-passkey-dynamic (passkeys plan rule R1): the two passkey files reach
 * nothing by a name the other passkey rules cannot see. G8b-dynamic already
 * bans most of this in every source; here there are no exemptions: no
 * class, selector or protocol looked up from a string, no Objective-C
 * runtime function, no setValue at all (not even URLRequest's), no
 * forKey-style label, and no `perform(` of any kind.
 */
function checkPasskeyDynamic(swift, add) {
  for (const f of swift) {
    if (!PASSKEY_FILES.includes(f.rel)) continue;
    for (const m of f.code.matchAll(PASSKEY_DYNAMIC)) {
      add(
        "G8d-passkey-dynamic",
        f,
        m.index,
        `${m[0].replace(/\s+/g, "")} in ${f.rel}: the passkey files reach nothing by name (no runtime lookup, no key-value coding, no perform)`,
      );
    }
  }
}

/**
 * G8c-ios-caps (phase 2 C-W2-6): the one page global the shell adds.
 *   - exactly one string literal in the sources names __slogaIosCaps, in
 *     SlogaBridgeViewController.swift; decoded it is exactly CAPS.before +
 *     ONE interpolation + CAPS.after (so only mediaE2EE, frozen,
 *     non-writable, non-configurable, non-enumerable);
 *   - the interpolation is a literal bool: `\(x)` where x is bound once as
 *     `let x = c ? "true" : "false"` (or is a Bool itself), and the bool
 *     resolves to the Info.plist read `Bundle.main.object(forInfoDictionaryKey:
 *     "SlogaMediaE2EE") as? String == "YES"` (the key literal or a static let
 *     of it): directly, or through a Bool parameter of the one function that
 *     returns the literal, bound at the one call site;
 *   - exactly one WKUserScript( in the sources, its arguments exactly
 *     source: <that literal | a let of it | a call of that function>,
 *     injectionTime: .atDocumentStart, forMainFrameOnly: true; and exactly
 *     one addUserScript( in that file;
 *   - slogaShell (which selects the desktop paths) named nowhere.
 */
function checkIosCaps(swift, add) {
  const rule = "G8c-ios-caps";
  for (const f of swift) {
    for (const m of f.code.matchAll(/\bslogaShell\b/g)) {
      add(
        rule,
        f,
        m.index,
        "slogaShell named in the sources (it selects the desktop paths)",
      );
    }
    for (const s of f.strings.values()) {
      if (/slogaShell/.test(s.value)) {
        add(
          rule,
          f,
          s.start,
          "a string literal names slogaShell (it selects the desktop paths)",
        );
      }
    }
  }
  const lits = swift.flatMap((f) =>
    [...f.strings.values()]
      .filter((s) => s.value.includes(CAPS.global))
      .map((s) => ({ f, s })),
  );
  if (lits.length !== 1 || lits[0].f.rel !== CAPS.file) {
    for (const { f, s } of lits.length ? lits : [{ f: null, s: null }]) {
      add(
        rule,
        f,
        s?.start ?? null,
        `exactly one string literal may name ${CAPS.global}, in ${CAPS.file} (found ${lits.length})`,
      );
    }
    return;
  }
  const { f, s } = lits[0];
  const fail = (p, why) => add(rule, f, p, why);
  const texts = s.parts
    .filter((x) => "text" in x)
    .map((x) => decodeLiteralText(x.text, s.hashes));
  const codes = s.parts.filter((x) => "code" in x);
  if (
    s.multi ||
    codes.length !== 1 ||
    texts.length !== 2 ||
    texts[0] !== CAPS.before ||
    texts[1] !== CAPS.after
  ) {
    fail(
      s.start,
      `the ${CAPS.global} script must be exactly ${CAPS.before}\\(bool)${CAPS.after}`,
    );
    return;
  }
  const home = funcAt(f, s.start);
  const type = frameAt(f, s.start, (fr) => fr.kind === "type");
  const inFn = (fn, re) =>
    fn
      ? [...f.code.slice(fn.open, fn.close).matchAll(re)].map(
          (m) => fn.open + m.index,
        )
      : [];
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  /** `let name … = <init>` bound exactly once in fn and never reassigned. */
  const boundOnce = (fn, name) => {
    const decls = inFn(
      fn,
      new RegExp(`\\b(?:let|var)\\s+${esc(name)}\\b`, "g"),
    );
    if (decls.length !== 1 || !f.code.startsWith("let", decls[0])) return null;
    const m = new RegExp(
      `^let\\s+${esc(name)}\\s*(?::\\s*(\\w+)\\s*)?=(?!=)`,
    ).exec(f.code.slice(decls[0]));
    if (!m) return null;
    const from = decls[0] + m[0].length;
    // Any other write to it (a let is immutable, but a same-named shadow or
    // capture would be a second binding the pin does not see).
    const writes = inFn(
      fn,
      new RegExp(`\\b${esc(name)}\\s*(?:[-+*/%&|^]|<<|>>)?=(?!=)`, "g"),
    ).filter((w) => !(w >= decls[0] && w < from));
    if (writes.length) return null;
    return {
      type: m[1] ?? null,
      from,
      to: initializerEnd(f.code, f.match, from),
    };
  };
  // The Info.plist key: the literal, or a static let of this type holding it.
  const keyConst = (name) => {
    const decls = [
      ...f.code.matchAll(new RegExp(`\\b(?:let|var)\\s+${esc(name)}\\b`, "g")),
    ];
    if (
      decls.length !== 1 ||
      !/\bstatic\s+$/.test(f.code.slice(decls[0].index - 20, decls[0].index))
    )
      return false;
    if (!f.code.startsWith("let", decls[0].index)) return false;
    if (frameAt(f, decls[0].index, (fr) => fr.kind !== "control") !== type)
      return false;
    const eq = /^let\s+\w+\s*(?::\s*String\s*)?=\s*/.exec(
      f.code.slice(decls[0].index),
    );
    const lit = eq ? f.strings.get(decls[0].index + eq[0].length) : null;
    return !!lit && !lit.interpolated && lit.value === "SlogaMediaE2EE";
  };
  const isPinnedBool = (a, b) => {
    let text = normalized(f, a, b);
    if (text === null) return false;
    text = text.replace(
      /forInfoDictionaryKey:(?:(?:Self|SlogaBridgeViewController)\.)?([A-Za-z_]\w*)\)/,
      (whole, name) =>
        keyConst(name) ? 'forInfoDictionaryKey:"SlogaMediaE2EE")' : whole,
    );
    return CAPS.bools.includes(text);
  };
  /** How `name` in fn is a pinned bool: "pin", "param" (a Bool parameter) or null. */
  const boolOf = (fn, name) => {
    const params = fn ? f.code.slice(fn.declPos, fn.open) : "";
    if (
      new RegExp(`\\(\\s*(?:_\\s+)?${esc(name)}\\s*:\\s*Bool\\s*\\)`).test(
        params,
      )
    ) {
      return inFn(fn, new RegExp(`\\b${esc(name)}\\s*=(?!=)`, "g")).length
        ? null
        : "param";
    }
    const b = boundOnce(fn, name);
    if (!b || (b.type && b.type !== "Bool")) return null;
    return isPinnedBool(b.from, b.to) ? "pin" : null;
  };
  // The interpolation: \(x), x a "true"/"false" ternary local or a bool.
  const [ia, ib] = codes[0].code;
  const ident = /^\s*([A-Za-z_]\w*)\s*$/.exec(f.code.slice(ia, ib))?.[1];
  let how = null;
  if (ident) {
    const t = boundOnce(home, ident);
    const tern = t
      ? /^\s*([A-Za-z_]\w*)\s*\?\s*(?=")/.exec(f.code.slice(t.from, t.to))
      : null;
    if (tern) {
      const yes = f.strings.get(t.from + tern[0].length);
      const colon = yes ? /^\s*:\s*/.exec(f.code.slice(yes.end, t.to)) : null;
      const no = colon ? f.strings.get(yes.end + colon[0].length) : null;
      if (
        yes &&
        no &&
        !yes.interpolated &&
        !no.interpolated &&
        yes.value === "true" &&
        no.value === "false" &&
        skipSpace(f.code, no.end) >= t.to
      ) {
        how = boolOf(home, tern[1]);
      }
    } else {
      how = boolOf(home, ident);
    }
  }
  if (!how) {
    fail(
      ia,
      `the one ${CAPS.global} interpolation must be a literal bool: let x = <Info.plist SlogaMediaE2EE == "YES"> ? "true" : "false"`,
    );
    return;
  }
  // WKUserScript: once, in this file, with the pinned arguments.
  const ctors = swift.flatMap((x) =>
    [...x.code.matchAll(/\bWKUserScript\s*(?:\.\s*init\s*)?\(/g)].map((m) => ({
      x,
      p: m.index,
      open: m.index + m[0].length - 1,
    })),
  );
  if (ctors.length !== 1 || ctors[0].x !== f) {
    fail(
      ctors[0]?.p ?? null,
      `exactly one WKUserScript( in the sources, in ${CAPS.file} (found ${ctors.length})`,
    );
    return;
  }
  const ctor = ctors[0];
  const args = callArgs(f, ctor.open).map(([a, b]) => [
    a,
    b,
    normalized(f, a, b) ?? "",
  ]);
  const caller = funcAt(f, ctor.p);
  let sourceOk = false;
  // The source argument from lexed code (its literal, if any, is pinned by
  // position below, not by text: normalized() refuses interpolated ones).
  const sourceLabel =
    args.length === 3
      ? /^\s*source\s*:\s*/.exec(f.code.slice(args[0][0], args[0][1]))
      : null;
  if (sourceLabel) {
    const at = args[0][0] + sourceLabel[0].length;
    const expr = f.code.slice(at, args[0][1]).replace(/\s+/g, "");
    const local = /^[A-Za-z_]\w*$/.test(expr) ? boundOnce(caller, expr) : null;
    if (how === "pin" && home === caller) {
      // The literal itself, or a let of it, in the function that builds the script.
      sourceOk =
        at === s.start
          ? skipSpace(f.code, s.end) === args[0][1]
          : !!local &&
            skipSpace(f.code, local.from) === s.start &&
            skipSpace(f.code, s.end) >= local.to;
    } else if (how === "param" && home && home !== caller) {
      // A call of the one function that returns the literal, its Bool bound to the pin.
      const returns = inFn(home, /\breturn\b/g);
      const call =
        /^(?:(?:Self|SlogaBridgeViewController)\.)?([A-Za-z_]\w*)\(([A-Za-z_]\w*):([A-Za-z_]\w*)\)$/.exec(
          expr,
        );
      const label =
        /\(\s*([A-Za-z_]\w*)\s+([A-Za-z_]\w*)?\s*:\s*Bool\s*\)|\(\s*([A-Za-z_]\w*)\s*:\s*Bool\s*\)/.exec(
          f.code.slice(home.declPos, home.open),
        );
      const homeLabel = label ? (label[1] ?? label[3]) : null;
      sourceOk =
        returns.length === 1 &&
        skipSpace(f.code, returns[0] + "return".length) === s.start &&
        /^[ \t]*(?:\n|;|\})/.test(f.code.slice(s.end, s.end + 40)) &&
        frameAt(f, home.declPos, (fr) => fr.kind === "type") === type &&
        !!call &&
        call[1] === home.name &&
        call[2] === homeLabel &&
        f.frames.filter((fr) => fr.kind === "func" && fr.name === home.name)
          .length === 1 &&
        [...f.code.matchAll(new RegExp(`\\b${esc(home.name)}\\b`, "g"))]
          .length === 2 &&
        boolOf(caller, call[3]) === "pin";
    }
  }
  if (
    !sourceOk ||
    args[1]?.[2] !== "injectionTime:.atDocumentStart" ||
    args[2]?.[2] !== "forMainFrameOnly:true"
  ) {
    fail(
      ctor.p,
      `WKUserScript must be exactly (source: <the pinned ${CAPS.global} script>, injectionTime: .atDocumentStart, forMainFrameOnly: true)`,
    );
  }
  const adds = swift.flatMap((x) =>
    [...x.code.matchAll(/\baddUserScript\s*\(/g)].map((m) => ({
      x,
      p: m.index,
    })),
  );
  if (adds.length !== 1 || adds[0].x !== f || funcAt(f, adds[0].p) !== caller) {
    fail(
      adds[0]?.p ?? null,
      `exactly one addUserScript( in the sources, beside the WKUserScript (found ${adds.length})`,
    );
  }
}

/** Occurrences of `needle` in `text`. */
function countOf(text, needle) {
  return text.split(needle).length - 1;
}

/**
 * G8b-save-order and G8b-save-sweep (Phase 4 renderer R1, wave 3 audit
 * MINOR-6), on while the chunked fetch is.
 */
function checkSaveSequence(f, add) {
  if (!f) {
    add("G8b-save-order", null, null, "ChunkedSave.swift is missing from the sources");
    return;
  }
  const funcs = (name) =>
    f.frames.filter((fr) => fr.kind === "func" && fr.name === name);

  const saves = funcs("saveChunked");
  const save = saves.length === 1 ? saves[0] : null;
  const body = save ? normalized(f, save.open + 1, save.close) : null;
  if (body == null) {
    add(
      "G8b-save-order",
      f,
      save?.open ?? null,
      `expected one func saveChunked with no interpolated string in its body, found ${saves.length}`,
    );
  } else {
    let last = -1;
    let lastStep = "the start of the body";
    for (const { step, key, text } of SAVE_ORDER) {
      const keys = countOf(body, key);
      const texts = countOf(body, text);
      if (keys !== 1 || texts !== 1) {
        add(
          "G8b-save-order",
          f,
          save.open,
          `saveChunked: ${step} must be \`${text}\` (whitespace and comments aside), exactly once, and ${key} named once (found ${texts} and ${keys})`,
        );
        continue;
      }
      const at = body.indexOf(text);
      if (at < last) {
        add(
          "G8b-save-order",
          f,
          save.open,
          `saveChunked: ${step} must come after ${lastStep}`,
        );
      }
      last = at;
      lastStep = step;
    }
  }
  // The background task: built only by the save, begun only in its init.
  const whole = f.code.replace(/\s+/g, "");
  if (countOf(whole, "ChunkedSaveTask(") !== 1) {
    add(
      "G8b-save-order",
      f,
      null,
      `ChunkedSaveTask( must appear once in the file, in saveChunked (found ${countOf(whole, "ChunkedSaveTask(")})`,
    );
  }
  const begins = [...f.code.matchAll(/\bbeginBackgroundTask\b/g)];
  const beginHome = begins.length === 1 ? funcAt(f, begins[0].index) : null;
  if (
    !beginHome ||
    beginHome.name !== "init" ||
    beginHome.parent?.kind !== "type" ||
    beginHome.parent.name !== "ChunkedSaveTask"
  ) {
    add(
      "G8b-save-order",
      f,
      begins[0]?.index ?? null,
      `beginBackgroundTask must be called once, in ChunkedSaveTask's init (found ${begins.length})`,
    );
  }

  const sweeps = funcs("removeLeftovers");
  const sweep = sweeps.length === 1 ? sweeps[0] : null;
  const loop = sweep ? normalized(f, sweep.open + 1, sweep.close) : null;
  if (loop == null || countOf(loop, SAVE_SWEEP_LOOP) !== 1) {
    add(
      "G8b-save-sweep",
      f,
      sweep?.open ?? null,
      `removeLeftovers must hold exactly one \`${SAVE_SWEEP_LOOP}\` (whitespace and comments aside): a save temp's name, a regular file, then the removal (found ${sweeps.length} removeLeftovers)`,
    );
  }
  const removals = [...f.code.matchAll(/\bremoveItem\b/g)];
  if (
    removals.length !== 1 ||
    !sweep ||
    !(sweep.open < removals[0].index && removals[0].index < sweep.close)
  ) {
    add(
      "G8b-save-sweep",
      f,
      removals[0]?.index ?? null,
      `removeItem must be named once in ChunkedSave.swift, in removeLeftovers (found ${removals.length})`,
    );
  }
}

function check(opts) {
  const violations = [];
  const add = (rule, file, p, what) => {
    let where = "-";
    if (file) where = p == null ? file.rel : `${file.rel}:${file.line(p)}`;
    violations.push(`${rule} ${where} ${what}`);
  };

  // Inputs.
  let listed;
  try {
    listed = readdirSync(opts.sources, { recursive: true });
  } catch {
    throw new InputError(`cannot read the sources dir ${opts.sources}`);
  }
  const allFiles = listed
    .map((n) => String(n).split(sep).join("/"))
    .filter((n) => statSync(join(opts.sources, n)).isFile())
    .sort();
  const swift = allFiles
    .filter((n) => n.endsWith(".swift"))
    .map((n) => loadSwift(join(opts.sources, n), n));
  const byFile = new Map(swift.map((f) => [f.rel, f]));
  const need = (n) => {
    const f = byFile.get(n);
    if (!f) throw new InputError(`missing ${n} in ${opts.sources}`);
    return f;
  };
  const commands = need("E2eeCommands.swift");
  const plugin = need("E2eePlugin.swift");
  const support = need("Support.swift");
  // Forward slashes on every OS, like the sources names above.
  const relTo = (p) => relative(opts.root, p).split(sep).join("/") || p;
  const bindings = loadSwift(opts.bindings, relTo(opts.bindings));
  const fe = loadTs(opts.fe, relTo(opts.fe));
  // The wide scan of the passkey rules: every other native source of the
  // app, next to the sources and the bindings already loaded.
  const app = loadApp(
    opts,
    new Set([
      ...allFiles.map((n) => resolve(join(opts.sources, n))),
      resolve(opts.bindings),
    ]),
  );
  const wide = [...swift, bindings, ...app.swift];

  // G7-main-sync, raw text first (comments included), every file.
  for (const n of allFiles) {
    const raw = readText(join(opts.sources, n), n);
    const starts = lineStarts(raw);
    for (const m of raw.matchAll(/DispatchQueue\s*\.\s*main\s*\.\s*sync\b/g)) {
      violations.push(
        `G7-main-sync ${n}:${lineAt(starts, m.index)} DispatchQueue.main.sync (forbidden even in a comment)`,
      );
    }
  }
  for (const f of swift) {
    for (const m of f.code.matchAll(
      /\.\s*main\s*\.\s*asyncAndWait\b|\bwaitUntil(?:Done|Finished)\s*:\s*true\b/g,
    )) {
      add(
        "G7-main-sync",
        f,
        m.index,
        `synchronous wait on main: ${m[0].replace(/\s+/g, " ")}`,
      );
    }
  }

  // G6 table.
  const parsed = parseCommands(commands, add);
  const table = checkTable(commands, parsed, add);
  const routeOf = (name) => table.get(name)?.route ?? "out";
  const generic = parsed.entries.filter((e) => e.route === "generic");
  const native = parsed.entries.filter((e) => e.route === "native");
  const callEntries = parsed.entries.filter((e) => e.route === "call");
  const dedicatedMethods = parsed.methods.map((m) => m.name);

  // Bindings.
  const methods = parseBindings(bindings, add, table);
  const bySnake = new Map();
  for (const m of methods.values()) if (m.snake) bySnake.set(m.snake, m);
  const targetOf = (command) => bySnake.get(command.slice("e2ee_".length));
  const genericTargets = new Set();
  for (const e of generic) {
    const target = targetOf(e.name);
    if (!target) {
      add(
        "G6-generic-binding",
        commands,
        e.p,
        `${e.name} has no E2eeEngine method (no uniffi symbol ..._e2eeengine_${e.name.slice(5)})`,
      );
    } else genericTargets.add(target.name);
  }
  const callTargets = new Set();
  for (const e of callEntries) {
    const target = targetOf(e.name);
    if (!target) {
      add(
        "G6-call-binding",
        commands,
        e.p,
        `${e.name} has no E2eeEngine method (no uniffi symbol ..._e2eeengine_${e.name.slice(5)})`,
      );
    } else callTargets.add(target.name);
  }
  for (const e of parsed.entries) {
    const target = targetOf(e.name);
    if (e.route !== "out" && target && has(NATIVE_ONLY, target.name)) {
      add(
        "G8b-native-only",
        commands,
        e.p,
        `${e.name} is .${e.route} but maps to native-only ${target.name}`,
      );
    }
  }
  // Phase 4 slice 4: which of the four fetch methods the bindings export.
  const fetchTargetNames = Object.values(FETCH_TARGETS);
  const fetchExported = fetchTargetNames.filter((name) => methods.has(name));
  const fetchOn = fetchExported.length === fetchTargetNames.length;
  // Phase 4 send side: which of the seventeen send methods they export.
  const uploadTargetNames = Object.values(UPLOAD_TARGETS);
  const uploadExported = uploadTargetNames.filter((name) => methods.has(name));
  const uploadOn = uploadExported.length === uploadTargetNames.length;
  const pinOn = methods.has(PIN.method);
  for (const m of methods.values()) {
    const known =
      genericTargets.has(m.name) ||
      callTargets.has(m.name) ||
      has(GATED, m.name) ||
      has(NATIVE_ONLY, m.name) ||
      has(TRANSFER_SHARED, m.name) ||
      fetchTargetNames.includes(m.name) ||
      uploadTargetNames.includes(m.name) ||
      m.name === PIN.method;
    if (!known && !OUT_EXPORT_NAME.test(m.name)) {
      add(
        "G8a-unclassified",
        bindings,
        m.p,
        `E2eeEngine.${m.name} is neither a generic target, a gated method nor a listed native-only method`,
      );
    }
  }
  // G6-receipt-route (Slice 3, plan F8): each receipt command is a table
  // line, `.out` exactly while the bindings lack its engine method. It also
  // sees a lost row while e2ee.ts does not name the commands (before F7),
  // which G6-fe-unlisted cannot.
  for (const name of RECEIPT_COMMANDS) {
    const e = table.get(name);
    const exported = Boolean(targetOf(name));
    const want = exported ? "generic" : "out";
    if (!e || e.route !== want) {
      add(
        "G6-receipt-route",
        commands,
        e ? e.p : null,
        `${name} must be .${want} (the bindings ${exported ? "export" : "do not export"} E2eeEngine.${lowerCamel(name.slice("e2ee_".length))}), is ${e ? `.${e.route}` : "missing"}`,
      );
    }
  }
  // G6-fetch-route / G6-fetch-binding (Phase 4 slice 4): the four rows
  // follow the bindings, all or nothing, and the two count pins.
  if (fetchExported.length && !fetchOn) {
    add(
      "G6-fetch-binding",
      bindings,
      null,
      `the bindings export [${fetchExported.join(", ")}] but not [${fetchTargetNames.filter((n) => !fetchExported.includes(n)).join(", ")}]: the chunked fetch methods come all four or none`,
    );
  }
  for (const [route, spec] of Object.entries(FETCH_ROUTES)) {
    for (const [name, method] of Object.entries(spec.names)) {
      const e = table.get(name);
      const ok = fetchOn
        ? e?.route === route
        : !e || e.route === "out";
      if (!ok) {
        add(
          "G6-fetch-route",
          commands,
          e ? e.p : null,
          `${name} must be ${fetchOn ? `.${route}` : "absent or .out"} (the bindings ${fetchOn ? "export" : "do not export"} E2eeEngine.${method}), is ${e ? `.${e.route}` : "missing"}`,
        );
      }
    }
    const rows = parsed.entries.filter((e) => e.route === route);
    for (const e of rows) {
      if (fetchOn && has(spec.names, e.name)) continue;
      add(
        "G6-fetch-route",
        commands,
        e.p,
        fetchOn
          ? `${e.name} is .${route}; only [${Object.keys(spec.names).join(", ")}] are`
          : `${e.name} is .${route}, but the bindings export no chunked fetch method`,
      );
    }
    const stat = parsed.counts[route];
    if (fetchOn && !stat) {
      add("G6-count", commands, null, `static let ${route}Count not found`);
    } else if (stat && stat.value !== rows.length) {
      add(
        "G6-count",
        commands,
        stat.p,
        `${route}Count = ${stat.value} but the table has ${rows.length} .${route} lines`,
      );
    }
    if (fetchOn && rows.length !== spec.count) {
      add(
        "G6-count",
        commands,
        null,
        `the table has ${rows.length} .${route} lines; the contract pins ${spec.count}`,
      );
    }
  }
  // G6-save-route (Phase 4 renderer R1): the save and the metered query,
  // each its own route, on with the chunked fetch.
  for (const [route, spec] of Object.entries(SAVE_ROUTES)) {
    for (const name of spec.names) {
      const e = table.get(name);
      const ok = fetchOn ? e?.route === route : !e || e.route === "out";
      if (!ok) {
        add(
          "G6-save-route",
          commands,
          e ? e.p : null,
          `${name} must be ${fetchOn ? `.${route}` : "absent or .out"} (the chunked fetch is ${fetchOn ? "on" : "off"}), is ${e ? `.${e.route}` : "missing"}`,
        );
      }
    }
    const rows = parsed.entries.filter((e) => e.route === route);
    for (const e of rows) {
      if (fetchOn && spec.names.includes(e.name)) continue;
      add(
        "G6-save-route",
        commands,
        e.p,
        fetchOn
          ? `${e.name} is .${route}; only [${spec.names.join(", ")}] is`
          : `${e.name} is .${route}, but the chunked fetch is off`,
      );
    }
    const stat = parsed.counts[route];
    if (fetchOn && !stat) {
      add("G6-count", commands, null, `static let ${route}Count not found`);
    } else if (stat && stat.value !== rows.length) {
      add(
        "G6-count",
        commands,
        stat.p,
        `${route}Count = ${stat.value} but the table has ${rows.length} .${route} lines`,
      );
    }
    if (fetchOn && rows.length !== spec.count) {
      add(
        "G6-count",
        commands,
        null,
        `the table has ${rows.length} .${route} lines; the contract pins ${spec.count}`,
      );
    }
  }
  // G6-upload-route / G6-upload-binding (Phase 4 send side): the seventeen
  // rows follow the bindings, all or nothing, with the four count pins.
  if (uploadExported.length && !uploadOn) {
    add(
      "G6-upload-binding",
      bindings,
      null,
      `the bindings export [${uploadExported.join(", ")}] but not [${uploadTargetNames.filter((n) => !uploadExported.includes(n)).join(", ")}]: the send methods come all seventeen or none`,
    );
  }
  for (const [route, spec] of Object.entries(UPLOAD_ROUTES)) {
    for (const [name, method] of Object.entries(spec.names)) {
      const e = table.get(name);
      const ok = uploadOn ? e?.route === route : !e || e.route === "out";
      if (!ok) {
        add(
          "G6-upload-route",
          commands,
          e ? e.p : null,
          `${name} must be ${uploadOn ? `.${route}` : "absent or .out"} (the bindings ${uploadOn ? "export" : "do not export"} E2eeEngine.${method}), is ${e ? `.${e.route}` : "missing"}`,
        );
      }
    }
    const rows = parsed.entries.filter((e) => e.route === route);
    for (const e of rows) {
      if (uploadOn && has(spec.names, e.name)) continue;
      add(
        "G6-upload-route",
        commands,
        e.p,
        uploadOn
          ? `${e.name} is .${route}; only [${Object.keys(spec.names).join(", ")}] are`
          : `${e.name} is .${route}, but the bindings export no send method`,
      );
    }
    const stat = parsed.counts[route];
    if (uploadOn && !stat) {
      add("G6-count", commands, null, `static let ${route}Count not found`);
    } else if (stat && stat.value !== rows.length) {
      add(
        "G6-count",
        commands,
        stat.p,
        `${route}Count = ${stat.value} but the table has ${rows.length} .${route} lines`,
      );
    }
    if (uploadOn && rows.length !== spec.count) {
      add(
        "G6-count",
        commands,
        null,
        `the table has ${rows.length} .${route} lines; the contract pins ${spec.count}`,
      );
    }
  }

  // Plugin surface.
  const objc = new Map();
  for (const m of plugin.code.matchAll(
    /@objc(?:\([^)]*\))?(?:\s+(?:public|internal|open|final|dynamic))*\s+func\s+(\w+)\s*\(\s*_\s+\w+\s*:\s*CAPPluginCall\s*\)/g,
  )) {
    const declPos = m.index + m[0].indexOf("func");
    const frame = plugin.frames.find(
      (f) => f.kind === "func" && f.declPos === declPos,
    );
    objc.set(m[1], { p: declPos, frame });
  }
  for (const name of ["call", ...DEDICATED_METHODS]) {
    if (!objc.get(name)?.frame) {
      add(
        "G6-dedicated-method",
        plugin,
        null,
        `no @objc func ${name}(_ call: CAPPluginCall) with a body`,
      );
    }
  }
  for (const [name, { p }] of objc) {
    if (name !== "call" && !dedicatedMethods.includes(name)) {
      add(
        "G6-dedicated-method",
        plugin,
        p,
        `@objc plugin method ${name} is not in dedicatedMethods`,
      );
    }
  }
  {
    const m = /\bpluginMethods\s*:[^=]*=/.exec(plugin.code);
    const end = m ? plugin.code.indexOf("\n\n", m.index) : -1;
    const region = m
      ? plugin.code.slice(m.index, end < 0 ? undefined : end)
      : "";
    const named = m
      ? [...region.matchAll(/\bname\s*:\s*(?=")/g)].map(
          (x) => plugin.strings.get(m.index + x.index + x[0].length)?.value,
        )
      : [];
    if (
      !m ||
      !/\bE2eeCommands\s*\.\s*dedicatedMethods\b/.test(region) ||
      named.join(",") !== "call"
    ) {
      add(
        "G6-dedicated-method",
        plugin,
        m ? m.index : null,
        'pluginMethods must be exactly "call" + E2eeCommands.dedicatedMethods',
      );
    }
  }

  // runGeneric / runCallPlane / nativeJob switches.
  const dispatcherSwitch = (fnName, route, entries, rule) => {
    const fn = onlyFunc(plugin, fnName);
    const sw = switchOn(plugin, fn, "name");
    if (!sw) {
      throw new InputError(`${plugin.rel}: ${fnName} has no \`switch name\``);
    }
    const arms = caseArms(plugin, sw);
    const named = new Map();
    for (const a of arms) {
      if (a.kind === "default") {
        if (
          !literalArg(plugin, a.body, a.end, "invalidArgument").includes("name")
        ) {
          add(
            rule,
            plugin,
            a.p,
            `${fnName} default must reject invalid_argument{field:"name"}`,
          );
        }
        continue;
      }
      if (!a.literalOnly || a.names.length !== 1 || a.names[0] === null) {
        add(
          rule,
          plugin,
          a.p,
          `${fnName} case must be exactly one plain string literal`,
        );
        continue;
      }
      if (named.has(a.names[0])) {
        add(rule, plugin, a.p, `case "${a.names[0]}" appears twice`);
      }
      named.set(a.names[0], a);
    }
    if (!arms.some((a) => a.kind === "default")) {
      add(rule, plugin, sw.open, `${fnName} switch has no default`);
    }
    for (const e of entries) {
      if (!named.has(e.name)) {
        add(
          rule,
          plugin,
          fn.declPos,
          `${route} ${e.name} has no case in ${fnName}`,
        );
      }
    }
    for (const [name, a] of named) {
      if (routeOf(name) !== route) {
        add(
          rule,
          plugin,
          a.p,
          `case "${name}" in ${fnName}, but the table routes it .${routeOf(name)}`,
        );
      }
    }
    return { fn, sw, named };
  };
  const {
    fn: runGeneric,
    sw: genericSwitch,
    named: armNames,
  } = dispatcherSwitch("runGeneric", "generic", generic, "G6-generic-case");
  // G6-call-case (phase 2): the call plane's own switch, the 22 names only.
  const {
    fn: runCallPlane,
    sw: callSwitch,
    named: callArmNames,
  } = dispatcherSwitch("runCallPlane", "call", callEntries, "G6-call-case");
  // G6-fetch-case (Phase 4 slice 4): each fetch route's own switch, while
  // the bindings export the fetch methods.
  const fetchSwitches = new Map();
  if (fetchExported.length) {
    for (const [route, spec] of Object.entries(FETCH_ROUTES)) {
      const found = plugin.frames.filter(
        (f) => f.kind === "func" && f.name === spec.fn,
      );
      if (found.length !== 1) {
        add(
          spec.caseRule,
          plugin,
          null,
          `expected one func ${spec.fn} (the .${route} mux), found ${found.length}`,
        );
        continue;
      }
      const entries = parsed.entries.filter((e) => e.route === route);
      fetchSwitches.set(
        route,
        dispatcherSwitch(spec.fn, route, entries, spec.caseRule),
      );
    }
  }
  // G6-save-case (Phase 4 renderer R1): runSave's own switch, the one
  // `.chunkedSave` name, while the chunked fetch is on.
  let saveSwitch = null;
  if (fetchOn) {
    const found = plugin.frames.filter(
      (f) => f.kind === "func" && f.name === SAVE.fn,
    );
    if (found.length !== 1) {
      add(
        "G6-save-case",
        plugin,
        null,
        `expected one func ${SAVE.fn} (the .chunkedSave mux), found ${found.length}`,
      );
    } else {
      saveSwitch = dispatcherSwitch(
        SAVE.fn,
        "chunkedSave",
        parsed.entries.filter((e) => e.route === "chunkedSave"),
        "G6-save-case",
      );
    }
  }
  // G6-upload-case (Phase 4 send side): each send route's own switch,
  // while the bindings export the send methods.
  const uploadSwitches = new Map();
  if (uploadExported.length) {
    for (const [route, spec] of Object.entries(UPLOAD_ROUTES)) {
      const found = plugin.frames.filter(
        (f) => f.kind === "func" && f.name === spec.fn,
      );
      if (found.length !== 1) {
        add(
          "G6-upload-case",
          plugin,
          null,
          `expected one func ${spec.fn} (the .${route} mux), found ${found.length}`,
        );
        continue;
      }
      const entries = parsed.entries.filter((e) => e.route === route);
      uploadSwitches.set(
        route,
        dispatcherSwitch(spec.fn, route, entries, "G6-upload-case"),
      );
    }
  }
  const fetchArmOf = (p) => {
    for (const { sw, named } of fetchSwitches.values()) {
      if (!(sw.open < p && p < sw.close)) continue;
      for (const [name, a] of named) if (a.body <= p && p < a.end) return name;
    }
    return null;
  };
  const uploadArmOf = (p) => {
    for (const { sw, named } of uploadSwitches.values()) {
      if (!(sw.open < p && p < sw.close)) continue;
      for (const [name, a] of named) if (a.body <= p && p < a.end) return name;
    }
    return null;
  };
  const nativeJob = onlyFunc(plugin, "nativeJob");
  const nativeSwitch = switchOn(plugin, nativeJob, "name");
  if (!nativeSwitch) {
    throw new InputError(`${plugin.rel}: nativeJob has no \`switch name\``);
  }
  const nativeArms = caseArms(plugin, nativeSwitch).filter(
    (a) => a.kind === "case",
  );
  {
    const sw = nativeSwitch;
    const got = nativeArms.flatMap((a) =>
      a.literalOnly ? a.names : ["<non-literal>"],
    );
    const want = native.map((e) => e.name);
    if ([...got].sort().join(",") !== [...want].sort().join(",")) {
      add(
        "G6-generic-case",
        plugin,
        sw.open,
        `nativeJob cases [${got.join(", ")}] must be the native names [${want.join(", ")}]`,
      );
    }
  }
  // G6-timed-options (Slice 1, plan F8): `options` is read only by the two
  // timed sends, each exactly `optionsJson: args.objectJSON("options")`
  // (required, an object, never a default), and named nowhere else in the
  // plugin.
  for (const name of TIMED_SENDS) {
    const a = armNames.get(name);
    if (!a) continue; // G6-generic-case reports the missing case
    const text = normalized(plugin, a.body, a.end) ?? "";
    if (
      !text.includes('optionsJson:args.objectJSON("options")') ||
      text.split('"options"').length - 1 !== 1
    ) {
      add(
        "G6-timed-options",
        plugin,
        a.p,
        `case "${name}" must pass optionsJson: args.objectJSON("options") and name "options" nowhere else (required, an object, never defaulted)`,
      );
    }
  }
  for (const s of plugin.strings.values()) {
    if (s.value !== "options") continue;
    const inTimedSend = TIMED_SENDS.some((name) => {
      const a = armNames.get(name);
      return a && a.body <= s.start && s.start < a.end;
    });
    if (!inTimedSend) {
      add(
        "G6-timed-options",
        plugin,
        s.start,
        `"options" read outside ${TIMED_SENDS.join(" and ")}`,
      );
    }
  }
  // G6-receipt-args (Slice 3): each receipt arm is exactly its pinned text.
  // Both pointers are String?, so a swapped key compiles; this is where it
  // is caught.
  for (const [name, want] of Object.entries(RECEIPT_ARMS)) {
    const a = armNames.get(name);
    if (!a) continue; // G6-generic-case reports the missing case
    if (normalized(plugin, a.body, a.end) !== want) {
      add(
        "G6-receipt-args",
        plugin,
        a.p,
        `case "${name}" must be exactly \`${want}\` (whitespace and comments aside): camelCase keys, each pointer read by args.optionalString of its own key, resend by args.bool, nothing else`,
      );
    }
  }
  // G7-gated-case: no confirm-gated name is a case label anywhere in the plugin.
  for (const m of plugin.code.matchAll(
    /\bcase\s+("\s*"(?:\s*,\s*"\s*")*)\s*:/g,
  )) {
    for (const s of literalsIn(plugin, m.index, m.index + m[0].length)) {
      if (has(DEDICATED, s.value)) {
        add(
          "G7-gated-case",
          plugin,
          m.index,
          `confirm-gated ${s.value} is a case label in E2eePlugin.swift`,
        );
      }
    }
  }

  // Engine model across the sources.
  const model = engineModel(swift);
  const calls = new Map(swift.map((f) => [f.rel, engineCalls(f, model)]));
  for (const f of swift) checkUntracked(f, model, add);

  // G7-precondition.
  let bodies = 0;
  for (const f of swift) {
    const reported = new Set();
    const checked = new Set();
    for (const c of calls.get(f.rel)) {
      const body = bodyAt(f, c.p);
      if (!body) {
        add(
          "G7-precondition",
          f,
          c.p,
          `engine .${c.member} outside any function or closure body`,
        );
        continue;
      }
      checked.add(body);
      if (!startsWithPrecondition(f, body) && !reported.has(body)) {
        reported.add(body);
        add(
          "G7-precondition",
          f,
          c.p,
          `body calling engine .${c.member} does not start with ${PRECONDITION}`,
        );
      }
    }
    bodies += checked.size;
  }

  // G7-confirm-precondition.
  let implementers = 0;
  for (const f of swift) {
    for (const t of f.frames) {
      if (t.kind !== "type") continue;
      if (!/:[^{]*\bNativeConfirm\b/.test(f.code.slice(t.declPos, t.open)))
        continue;
      implementers++;
      const confirms = f.frames.filter(
        (x) => x.kind === "func" && x.name === "confirm" && x.parent === t,
      );
      if (!confirms.length) {
        add(
          "G7-confirm-precondition",
          f,
          t.declPos,
          `${t.name} conforms to NativeConfirm but has no confirm body here`,
        );
      }
      for (const c of confirms) {
        if (!startsWithPrecondition(f, c)) {
          add(
            "G7-confirm-precondition",
            f,
            c.declPos,
            `${t.name}.confirm does not start with ${PRECONDITION}`,
          );
        }
      }
    }
  }
  if (!implementers) {
    add(
      "G7-confirm-precondition",
      null,
      null,
      "no type conforms to NativeConfirm",
    );
  }

  // Generic arms, gated calls, plugin engine calls.
  const armOf = (p) => {
    if (!(genericSwitch.open < p && p < genericSwitch.close)) return null;
    for (const [name, a] of armNames) if (a.body <= p && p < a.end) return name;
    return null;
  };
  const callArmOf = (p) => {
    if (!(callSwitch.open < p && p < callSwitch.close)) return null;
    for (const [name, a] of callArmNames) {
      if (a.body <= p && p < a.end) return name;
    }
    return null;
  };
  const objcOf = (f, p) => {
    if (f !== plugin) return null;
    const fn = funcAt(f, p);
    for (const [name, o] of objc) if (o.frame && o.frame === fn) return name;
    return null;
  };
  const gatedHomes = new Map();
  for (const f of swift) {
    for (const c of calls.get(f.rel)) {
      if (!has(GATED, c.member)) continue;
      const arm = f === plugin ? armOf(c.p) : null;
      if (c.member === "confirmPeerDowngrade" && arm === PEER_DOWNGRADE_CASE) {
        const open = skipSpace(f.code, c.memberPos + c.member.length);
        const args =
          f.code[open] === "(" ? f.code.slice(open, f.match.get(open)) : "";
        const a = armNames.get(arm);
        const guarded =
          literalArg(f, a.body, a.end, "optionalBool").includes("accept") &&
          literalArg(f, a.body, a.end, "invalidArgument").includes("accept");
        if (!/\baccept\s*:\s*false\s*$/.test(args) || !guarded) {
          add(
            "G7-gated-call",
            f,
            c.p,
            "the generic peer-downgrade arm must reject accept == true and call with the literal accept: false",
          );
        }
        continue;
      }
      const home = GATED[c.member];
      const inHome = objcOf(f, c.p) === home;
      if (!inHome || !onDedicatedThread(f, c.p, objc.get(home)?.frame)) {
        add(
          "G7-gated-call",
          f,
          c.p,
          `engine .${c.member} outside a dedicated-thread closure of @objc ${home}`,
        );
      } else {
        gatedHomes.set(c.member, true);
      }
    }
    const gatedCall = new RegExp(
      `([A-Za-z_]\\w*|[)\\]])\\s*[?!]?\\s*\\.\\s*(${Object.keys(GATED).join("|")})\\s*\\(`,
      "g",
    );
    const engineMembers = new Set(calls.get(f.rel).map((c) => c.memberPos));
    for (const m of f.code.matchAll(gatedCall)) {
      const memberPos = m.index + m[0].lastIndexOf(m[2]);
      if (engineMembers.has(memberPos)) continue;
      if ((NON_ENGINE_GATED_RECEIVERS[f.rel] ?? []).includes(m[1])) continue;
      add(
        "G7-gated-call",
        f,
        m.index,
        `.${m[2]}( on ${m[1]}, not a known engine value and not a listed non-engine receiver`,
      );
    }
  }
  for (const member of Object.keys(GATED)) {
    if (!gatedHomes.has(member)) {
      add(
        "G7-gated-call",
        plugin,
        null,
        `@objc ${GATED[member]} never calls engine .${member} on a dedicated thread`,
      );
    }
  }
  for (const c of calls.get(plugin.rel)) {
    const arm =
      armOf(c.p) ?? callArmOf(c.p) ?? fetchArmOf(c.p) ?? uploadArmOf(c.p);
    if (arm) continue;
    if (has(GATED, c.member) && objcOf(plugin, c.p) === GATED[c.member]) {
      continue;
    }
    add(
      "G6-plugin-engine-call",
      plugin,
      c.p,
      `engine .${c.member} in E2eePlugin.swift outside a generic or call-plane arm or its gated dedicated method`,
    );
  }
  const armCalls = (named, rule) => {
    for (const [name, a] of named) {
      const target = targetOf(name);
      if (!target) continue;
      const members = new Set(
        calls
          .get(plugin.rel)
          .filter((c) => a.body <= c.p && c.p < a.end)
          .map((c) => c.member),
      );
      if (!members.has(target.name) || members.size !== 1) {
        add(
          rule,
          plugin,
          a.p,
          `case "${name}" calls engine [${[...members].join(", ")}]; it must call exactly ${target.name}`,
        );
      }
    }
  };
  armCalls(armNames, "G6-generic-arm");
  armCalls(callArmNames, "G6-call-arm");

  // Phase 4 slice 4: the fetch arms. Each calls exactly its own method
  // (G6-fetch-arm) and is its pinned text (G6-fetch-args); the muxes have
  // their pinned heads; isTrue is the one lenient reader.
  for (const [route, { fn, named }] of fetchSwitches) {
    const spec = FETCH_ROUTES[route];
    if (
      !/\bstatic\s+$/.test(plugin.code.slice(Math.max(0, fn.declPos - 12), fn.declPos)) ||
      normalized(plugin, fn.declPos, fn.open) !== spec.head
    ) {
      add(
        "G6-fetch-args",
        plugin,
        fn.declPos,
        `${spec.fn} must be declared static ${spec.head.replace(/^func/, "func ")}`,
      );
    }
    for (const [name, a] of named) {
      const target = FETCH_TARGETS[name];
      if (!target) continue;
      const members = new Set(
        calls
          .get(plugin.rel)
          .filter((c) => a.body <= c.p && c.p < a.end)
          .map((c) => c.member),
      );
      if (!members.has(target) || members.size !== 1) {
        add(
          "G6-fetch-arm",
          plugin,
          a.p,
          `case "${name}" calls engine [${[...members].join(", ")}]; it must call exactly ${target}`,
        );
      }
      if (normalized(plugin, a.body, a.end) !== FETCH_ARMS[name]) {
        add(
          "G6-fetch-args",
          plugin,
          a.p,
          `case "${name}" must be exactly \`${FETCH_ARMS[name]}\` (whitespace and comments aside): the Tauri argument names, required strings, allowDirect only through args.isTrue, nothing else`,
        );
      }
    }
  }
  if (fetchOn || uploadOn) {
    const readers = plugin.frames.filter(
      (f) =>
        f.kind === "func" &&
        f.name === IS_TRUE.name &&
        frameAt(plugin, f.declPos, (t) => t.kind === "type")?.name ===
          "E2eeCallArgs",
    );
    const r = readers.length === 1 ? readers[0] : null;
    if (
      !r ||
      normalized(plugin, r.declPos, r.open) !== IS_TRUE.head ||
      normalized(plugin, r.open, r.close + 1) !== IS_TRUE.body
    ) {
      add(
        "G6-fetch-args",
        plugin,
        r?.declPos ?? null,
        `E2eeCallArgs.${IS_TRUE.name} must be declared once, exactly \`${IS_TRUE.head}${IS_TRUE.body}\`: true only for a JSON boolean true, false for anything else, never an error`,
      );
    }
  }
  // The allowDirect and confirmed keys are read nowhere but in the pinned
  // fetch arms, and allowDirect in the two pinned upload arms.
  for (const f of swift) {
    for (const s of f.strings.values()) {
      if (!IS_TRUE.keys.includes(s.value)) continue;
      if (f === plugin && fetchArmOf(s.start)) continue;
      if (
        f === plugin &&
        s.value === "allowDirect" &&
        has(ENGINE_UPLOAD, uploadArmOf(s.start))
      ) {
        continue;
      }
      add(
        "G6-fetch-args",
        f,
        s.start,
        `"${s.value}" outside the fetch arms${s.value === "allowDirect" ? " and the two upload arms" : ""} (only args.${IS_TRUE.name}("${s.value}") there reads it)`,
      );
    }
  }
  // G6-save-args (Phase 4 renderer R1): runSave's head and its one arm,
  // and the metered arm of `call`, each its pinned text.
  if (saveSwitch) {
    const { fn, named } = saveSwitch;
    if (
      !/\bstatic\s+$/.test(plugin.code.slice(Math.max(0, fn.declPos - 12), fn.declPos)) ||
      normalized(plugin, fn.declPos, fn.open) !== SAVE.head
    ) {
      add(
        "G6-save-args",
        plugin,
        fn.declPos,
        `${SAVE.fn} must be declared static ${SAVE.head.replace(/^func/, "func ")}`,
      );
    }
    for (const [name, a] of named) {
      if (!has(SAVE_ARM, name)) continue;
      if (normalized(plugin, a.body, a.end) !== SAVE_ARM[name]) {
        add(
          "G6-save-args",
          plugin,
          a.p,
          `case "${name}" must be exactly \`${SAVE_ARM[name]}\` (whitespace and comments aside): the ids only, through ChunkedSave.saveChunked, its answer JSON-quoted`,
        );
      }
    }
  }
  if (fetchOn) {
    const callFrame = objc.get("call")?.frame;
    const sw = callFrame
      ? switchOn(
          plugin,
          callFrame,
          "E2eeCommands\\s*\\.\\s*route\\s*\\(\\s*for\\s*:\\s*name\\s*\\)",
        )
      : null;
    const arms = sw
      ? caseArms(plugin, sw).filter(
          (a) =>
            a.kind === "case" &&
            plugin.code.slice(a.p + "case".length, a.body - 1).trim() ===
              ".networkMetered",
        )
      : [];
    if (
      arms.length !== 1 ||
      normalized(plugin, arms[0].body, arms[0].end) !== METERED_ARM
    ) {
      add(
        "G6-save-args",
        plugin,
        arms[0]?.p ?? callFrame?.declPos ?? null,
        `E2eePlugin.call must have one \`case .networkMetered:\`, exactly \`${METERED_ARM}\` (NetworkMeter's answer as a bare JSON bool, no engine call)`,
      );
    }
  }

  // Phase 4 send side: the send arms. Each calls exactly its own method
  // (G6-upload-arm) and is its pinned text (G6-upload-args); the muxes have
  // their pinned heads; the readers they use, the push cap and the bounded
  // `.largeSend` arm of `call` are pinned.
  for (const [route, { fn, sw, named }] of uploadSwitches) {
    const spec = UPLOAD_ROUTES[route];
    // The mux's prologue: off main, and `engine` is the runtime's engine
    // (what lets the call graph read `engine.<method>` in an arm as the
    // engine's own method).
    if (normalized(plugin, fn.open + 1, sw.declPos) !== UPLOAD_PROLOGUE) {
      add(
        "G6-upload-args",
        plugin,
        fn.declPos,
        `${spec.fn} must open with exactly \`${UPLOAD_PROLOGUE}\` before its \`switch name\``,
      );
    }
    if (
      !/\bstatic\s+$/.test(plugin.code.slice(Math.max(0, fn.declPos - 12), fn.declPos)) ||
      normalized(plugin, fn.declPos, fn.open) !== spec.head
    ) {
      add(
        "G6-upload-args",
        plugin,
        fn.declPos,
        `${spec.fn} must be declared static ${spec.head.replace(/^func/, "func ")}`,
      );
    }
    for (const [name, a] of named) {
      const target = UPLOAD_TARGETS[name];
      if (!target) continue;
      const members = new Set(
        calls
          .get(plugin.rel)
          .filter((c) => a.body <= c.p && c.p < a.end)
          .map((c) => c.member),
      );
      if (!members.has(target) || members.size !== 1) {
        add(
          "G6-upload-arm",
          plugin,
          a.p,
          `case "${name}" calls engine [${[...members].join(", ")}]; it must call exactly ${target}`,
        );
      }
      if (normalized(plugin, a.body, a.end) !== UPLOAD_ARMS[name]) {
        add(
          "G6-upload-args",
          plugin,
          a.p,
          `case "${name}" must be exactly \`${UPLOAD_ARMS[name]}\` (whitespace and comments aside): the Tauri argument names, required strings, sizes through byteCount/byteCounts, a push only through pushBody, an upload with allowDirect only through args.isTrue inside its UploadTask, nothing else`,
        );
      }
    }
  }
  if (uploadOn) {
    const argsType = (fr) =>
      frameAt(plugin, fr.declPos, (t) => t.kind === "type")?.name === "E2eeCallArgs";
    for (const { name, text } of READERS) {
      const found = plugin.frames.filter(
        (f) => f.kind === "func" && f.name === name && argsType(f),
      );
      const others = swift.flatMap((f) =>
        f.frames.filter(
          (fr) => fr.kind === "func" && fr.name === name && !(f === plugin && argsType(fr)),
        ),
      );
      const r = found.length === 1 ? found[0] : null;
      if (!r || others.length || normalized(plugin, r.declPos, r.close + 1) !== text) {
        add(
          "G6-upload-args",
          plugin,
          r?.declPos ?? null,
          `E2eeCallArgs.${name} must be declared once (and no other func ${name} anywhere), exactly \`${text}\``,
        );
      }
    }
    const caps = swift.flatMap((f) =>
      [...f.code.matchAll(/\bmaxPushBase64\s*(?::[^=]*)?=(?!=)/g)].map((m) => ({ f, p: m.index })),
    );
    const cap = caps.length === 1 && caps[0].f === plugin ? caps[0] : null;
    const capStart = cap ? plugin.code.lastIndexOf("static", cap.p) : -1;
    const capEnd = cap ? plugin.code.indexOf("\n", cap.p) : -1;
    if (
      !cap ||
      frameAt(plugin, cap.p, (t) => t.kind === "type")?.name !== "E2eeCallArgs" ||
      normalized(plugin, capStart, capEnd) !== MAX_PUSH_BASE64
    ) {
      add(
        "G6-upload-args",
        cap?.f ?? plugin,
        cap?.p ?? null,
        `E2eeCallArgs.maxPushBase64 must be declared once, exactly \`${MAX_PUSH_BASE64}\` (1 MiB of plaintext as base64; found ${caps.length})`,
      );
    }
    const callFrame = objc.get("call")?.frame;
    const sw = callFrame
      ? switchOn(
          plugin,
          callFrame,
          "E2eeCommands\\s*\\.\\s*route\\s*\\(\\s*for\\s*:\\s*name\\s*\\)",
        )
      : null;
    const arms = sw
      ? caseArms(plugin, sw).filter(
          (a) =>
            a.kind === "case" &&
            plugin.code.slice(a.p + "case".length, a.body - 1).trim() === ".largeSend",
        )
      : [];
    if (
      arms.length !== 1 ||
      normalized(plugin, arms[0].body, arms[0].end) !== LARGE_SEND_CALL_ARM
    ) {
      add(
        "G6-upload-args",
        plugin,
        arms[0]?.p ?? callFrame?.declPos ?? null,
        `E2eePlugin.call must have one \`case .largeSend:\`, exactly \`${LARGE_SEND_CALL_ARM}\` (a bounded submit; a refused call is transfer_busy)`,
      );
    }
    const waiting = [...plugin.code.matchAll(/\blargeSendWaiting\s*(?::[^=]*)?=(?!=)/g)];
    const waitStart = waiting.length === 1 ? plugin.code.lastIndexOf("private", waiting[0].index) : -1;
    const waitEnd = waiting.length === 1 ? plugin.code.indexOf("\n", waiting[0].index) : -1;
    if (
      waiting.length !== 1 ||
      frameAt(plugin, waiting[0].index, (fr) => fr.kind !== "control")?.name !== "E2eePlugin" ||
      normalized(plugin, waitStart, waitEnd) !== LARGE_SEND_WAITING
    ) {
      add(
        "G6-upload-args",
        plugin,
        waiting[0]?.index ?? null,
        `E2eePlugin.largeSendWaiting must be declared once, exactly \`${LARGE_SEND_WAITING}\``,
      );
    }
  }

  // G7-dedicated-thread / G7-generic-worker.
  for (const name of DEDICATED_METHODS) {
    const fr = objc.get(name)?.frame;
    if (!fr) continue;
    const handsOff = plugin.frames.some(
      (f) =>
        f.kind === "closure" &&
        f.open > fr.open &&
        f.close < fr.close &&
        DEDICATED_HANDOFF.has(calleeOf(plugin, f).name),
    );
    if (!handsOff) {
      add(
        "G7-dedicated-thread",
        plugin,
        fr.declPos,
        `@objc ${name} does not hand off through onDedicatedThread/runOnDedicatedThread`,
      );
    }
  }
  {
    const wrapper = plugin.frames.find(
      (f) => f.kind === "func" && f.name === "onDedicatedThread",
    );
    const spawner = support.frames.find(
      (f) => f.kind === "func" && f.name === "runOnDedicatedThread",
    );
    const within = (file, fr, pred) =>
      file.frames.some(
        (f) => f.open > fr.open && f.close < fr.close && pred(file, f),
      );
    if (
      wrapper &&
      !within(
        plugin,
        wrapper,
        (file, f) =>
          f.kind === "closure" &&
          calleeOf(file, f).name === "runOnDedicatedThread",
      )
    ) {
      add(
        "G7-dedicated-thread",
        plugin,
        wrapper.declPos,
        "onDedicatedThread does not run its body through runOnDedicatedThread",
      );
    }
    if (
      !spawner ||
      !within(
        support,
        spawner,
        (file, f) =>
          f.kind === "closure" && calleeOf(file, f).name === "Thread",
      ) ||
      !/\.\s*start\s*\(\s*\)/.test(
        support.code.slice(spawner.open, spawner.close),
      )
    ) {
      add(
        "G7-dedicated-thread",
        support,
        spawner?.declPos ?? null,
        "runOnDedicatedThread must start a new Thread",
      );
    }
  }
  const workerSite = (fnName, worker, rule, message) => {
    const sites = [];
    for (const f of swift) {
      for (const m of f.code.matchAll(new RegExp(`\\b${fnName}\\s*\\(`, "g"))) {
        if (/\bfunc\s+$/.test(f.code.slice(Math.max(0, m.index - 20), m.index)))
          continue;
        sites.push({ f, p: m.index });
      }
    }
    // The NEAREST worker closure decides (a call nested in both workers'
    // closures runs on the inner one).
    const onWorker = (f, p) => {
      for (const fr of ancestors(frameAt(f, p))) {
        if (fr.kind !== "closure") continue;
        const callee = calleeOf(f, fr);
        if (callee.name !== "submit") continue;
        return new RegExp(`\\b${worker}\\s*\\.\\s*$`).test(
          f.code.slice(Math.max(0, callee.start - 40), callee.start),
        );
      }
      return false;
    };
    if (
      sites.length !== 1 ||
      sites[0].f !== plugin ||
      !onWorker(sites[0].f, sites[0].p)
    ) {
      for (const s of sites.length ? sites : [{ f: plugin, p: null }]) {
        add(rule, s.f, s.p, message);
      }
    }
  };
  workerSite(
    "runGeneric",
    "engineWorker",
    "G7-generic-worker",
    "runGeneric must be called once, from an engineWorker.submit closure",
  );
  workerSite(
    "runCallPlane",
    "callWorker",
    "G7-call-worker",
    "runCallPlane must be called once, from a callWorker.submit closure",
  );
  // G7-fetch-worker (Phase 4 slice 4): each fetch mux on its own serial
  // worker, declared in E2eePlugin, never the engine or call worker.
  for (const spec of fetchOn ? Object.values(FETCH_ROUTES) : []) {
    workerSite(
      spec.fn,
      spec.worker,
      "G7-fetch-worker",
      `${spec.fn} must be called once, from a ${spec.worker}.submit closure`,
    );
    if (spec.fn === "runFetch") {
      // G7-save-worker (Phase 4 renderer R1): the save on the same serial
      // worker as the downloads.
      workerSite(
        SAVE.fn,
        SAVE.worker,
        "G7-save-worker",
        `${SAVE.fn} must be called once, from a ${SAVE.worker}.submit closure`,
      );
    }
    const decls = swift.flatMap((f) =>
      [...f.code.matchAll(new RegExp(`\\b(?:let|var)\\s+${spec.worker}\\b`, "g"))].map(
        (m) => ({ f, p: m.index }),
      ),
    );
    const d = decls.length === 1 && decls[0].f === plugin ? decls[0] : null;
    const m = d
      ? /^let\s+\w+\s*(?::\s*WorkerPool\s*)?=\s*WorkerPool\s*\(\s*name\s*:\s*(?=")/.exec(
          plugin.code.slice(d.p),
        )
      : null;
    const lit = m ? plugin.strings.get(d.p + m[0].length) : null;
    const ok =
      !!lit &&
      !lit.interpolated &&
      lit.value === spec.queue &&
      /^\s*,\s*threads\s*:\s*1\s*\)/.test(plugin.code.slice(lit.end)) &&
      /\bprivate\s+static\s+$/.test(plugin.code.slice(Math.max(0, d.p - 20), d.p)) &&
      frameAt(plugin, d.p, (fr) => fr.kind !== "control")?.name === "E2eePlugin";
    if (!ok) {
      add(
        "G7-fetch-worker",
        d?.f ?? decls[0]?.f ?? plugin,
        d?.p ?? decls[0]?.p ?? null,
        `E2eePlugin.${spec.worker} must be declared once, as private static let ${spec.worker} = WorkerPool(name: "${spec.queue}", threads: 1)`,
      );
    }
  }
  // G7-upload-worker (Phase 4 send side): each send mux on its own serial
  // worker, declared in E2eePlugin, never the engine, call or fetch worker.
  for (const spec of uploadOn ? Object.values(UPLOAD_ROUTES) : []) {
    workerSite(
      spec.fn,
      spec.worker,
      "G7-upload-worker",
      `${spec.fn} must be called once, from a ${spec.worker}.submit closure`,
    );
    const decls = swift.flatMap((f) =>
      [...f.code.matchAll(new RegExp(`\\b(?:let|var)\\s+${spec.worker}\\b`, "g"))].map(
        (m) => ({ f, p: m.index }),
      ),
    );
    const d = decls.length === 1 && decls[0].f === plugin ? decls[0] : null;
    const m = d
      ? /^let\s+\w+\s*(?::\s*WorkerPool\s*)?=\s*WorkerPool\s*\(\s*name\s*:\s*(?=")/.exec(
          plugin.code.slice(d.p),
        )
      : null;
    const lit = m ? plugin.strings.get(d.p + m[0].length) : null;
    const ok =
      !!lit &&
      !lit.interpolated &&
      lit.value === spec.queue &&
      /^\s*,\s*threads\s*:\s*1\s*\)/.test(plugin.code.slice(lit.end)) &&
      /\bprivate\s+static\s+$/.test(plugin.code.slice(Math.max(0, d.p - 20), d.p)) &&
      frameAt(plugin, d.p, (fr) => fr.kind !== "control")?.name === "E2eePlugin";
    if (!ok) {
      add(
        "G7-upload-worker",
        d?.f ?? decls[0]?.f ?? plugin,
        d?.p ?? decls[0]?.p ?? null,
        `E2eePlugin.${spec.worker} must be declared once, as private static let ${spec.worker} = WorkerPool(name: "${spec.queue}", threads: 1)`,
      );
    }
  }
  {
    // The call worker is its own serial WorkerPool (C-W2-2), not an alias
    // of the engine worker.
    const decls = [...support.code.matchAll(/\b(?:let|var)\s+callWorker\b/g)];
    const m =
      decls.length === 1
        ? /^let\s+callWorker\s*(?::\s*WorkerPool\s*)?=\s*WorkerPool\s*\(\s*name\s*:\s*(?=")/.exec(
            support.code.slice(decls[0].index),
          )
        : null;
    const lit = m ? support.strings.get(decls[0].index + m[0].length) : null;
    const tail = lit
      ? /^\s*,\s*threads\s*:\s*1\s*\)/.test(support.code.slice(lit.end))
      : false;
    const owner = decls.length
      ? frameAt(support, decls[0].index, (fr) => fr.kind !== "control")
      : null;
    if (
      !lit ||
      lit.interpolated ||
      lit.value !== "gg.sloga.e2ee.call" ||
      !tail ||
      owner?.kind !== "type" ||
      owner.name !== "E2eeRuntime"
    ) {
      add(
        "G7-call-worker",
        support,
        decls[0]?.index ?? null,
        'E2eeRuntime.callWorker must be declared once as let callWorker = WorkerPool(name: "gg.sloga.e2ee.call", threads: 1)',
      );
    }
  }

  // G8b native-only names.
  for (const f of swift) {
    for (const [name, allowed] of Object.entries({
      ...NATIVE_ONLY,
      ...TRANSFER_SHARED,
    })) {
      for (const m of f.code.matchAll(new RegExp(`\\b${name}\\b`, "g"))) {
        let ok = allowed.includes(f.rel);
        if (ok && f === plugin) {
          const arm = armOf(m.index);
          ok =
            has(TRANSFER_SHARED, name) &&
            arm !== null &&
            targetOf(arm)?.name === name;
        }
        if (!ok) {
          add(
            "G8b-native-only",
            f,
            m.index,
            `${name} named in ${f.rel}; allowed only in ${allowed.join(", ")}${has(TRANSFER_SHARED, name) ? " (E2eePlugin.swift: its own arm)" : ""}`,
          );
        }
      }
    }
  }
  // G8b plugin cross-file reach.
  for (const m of plugin.code.matchAll(
    /\b(RecoverySheet|AttachmentTransfer|ChunkedSave)\s*\.\s*(\w+)/g,
  )) {
    const key = `${m[1]}.${m[2]}`;
    const arm = armOf(m.index);
    const fn = funcAt(plugin, m.index);
    const objcName = objcOf(plugin, m.index);
    const context = arm
      ? `case:${arm}`
      : objcName
        ? `@${objcName}`
        : fn
          ? fn.name
          : "";
    if (!(PLUGIN_CROSS_FILE[key] ?? []).includes(context)) {
      add(
        "G8b-plugin-crossfile",
        plugin,
        m.index,
        `${key} from ${context || "top level"}; allowed: ${(PLUGIN_CROSS_FILE[key] ?? ["nowhere"]).join(", ")}`,
      );
    }
  }
  // G8b-frame-keys, by name: callFrameKeys appears only in its own arm.
  for (const f of swift) {
    for (const m of f.code.matchAll(
      new RegExp(`\\b${FRAME_KEYS_METHOD}\\b`, "g"),
    )) {
      if (f === plugin && callArmOf(m.index) === FRAME_KEYS_COMMAND) continue;
      add(
        "G8b-frame-keys",
        f,
        m.index,
        `${FRAME_KEYS_METHOD} named in ${f.rel} outside runCallPlane's case "${FRAME_KEYS_COMMAND}"`,
      );
    }
  }
  // G8b-pin (Phase 4 slice 4, wave 3 audit M1, MINOR-4, wave 4 fold): the
  // autumn base pin is named once, in the engine's one construction site
  // (E2eeRuntime.engine()), after the constructor and before the engine is
  // stored or returned, with the Info.plist value; no other function names
  // it (the call-graph half is in checkReach).
  {
    const re = new RegExp(`\\b${PIN.method}\\b`, "g");
    const sites = swift.flatMap((f) =>
      [...f.code.matchAll(re)].map((m) => ({ f, p: m.index })),
    );
    for (const f of swift) {
      for (const s of f.strings.values()) {
        if (s.value.includes(PIN.method)) {
          add("G8b-pin", f, s.start, `a string literal names ${PIN.method}`);
        }
      }
    }
    // The rest of the app: the App target and the ObjC never name it; the
    // test target only as a string literal (the unroutable-name tests),
    // never as code.
    for (const f of app.swift) {
      const tests = /(^|\/)Tests\//.test(f.rel);
      const text = tests ? f.code : f.src;
      for (const m of text.matchAll(re)) {
        add(
          "G8b-pin",
          f,
          m.index,
          tests
            ? `${PIN.method} as code in the test target (only ${PIN.home} pins)`
            : `${PIN.method} named outside the SlogaE2ee sources`,
        );
      }
    }
    for (const f of app.other) {
      for (const m of f.src.matchAll(re)) {
        add("G8b-pin", f, m.index, `${PIN.method} named outside the SlogaE2ee sources`);
      }
    }
    // The app's engine is built in exactly one place, E2eeRuntime.engine(),
    // and no type extends the generated class: an engine built anywhere
    // else would carry no pin. The test target builds its own engines on
    // temporary directories and is not scanned here.
    const homeFile = swift.find((f) => f.rel === PIN.file) ?? null;
    const homeFns = homeFile
      ? homeFile.frames.filter(
          (fr) =>
            fr.kind === "func" &&
            fr.name === PIN.fn &&
            frameAt(homeFile, fr.declPos, (t) => t.kind === "type")?.name ===
              PIN.type,
        )
      : [];
    const homeFn = homeFns.length === 1 ? homeFns[0] : null;
    if (!homeFn) {
      add(
        "G8b-pin",
        homeFile,
        null,
        `expected one func ${PIN.home} in ${PIN.file} (found ${homeFns.length})`,
      );
    }
    const shipped = [
      ...swift.map((f) => ({ f, text: f.code })),
      ...app.swift
        .filter((f) => !/(^|\/)Tests\//.test(f.rel))
        .map((f) => ({ f, text: f.code })),
      ...app.other.map((f) => ({ f, text: f.src })),
    ];
    const ctors = [];
    for (const { f, text } of shipped) {
      for (const m of text.matchAll(ENGINE_CTOR)) ctors.push({ f, p: m.index });
      for (const m of text.matchAll(/\b(?:class|struct|extension)\s+\w+[^{]*:\s*[^{]*\bE2eeEngine\b(?!Protocol)/g)) {
        add("G8b-pin", f, m.index, "a type extends E2eeEngine: the app's engine is the generated class, built only in " + PIN.home);
      }
    }
    for (const { f, p } of ctors) {
      if (homeFn && f === homeFile && funcAt(f, p) === homeFn && ctors.length === 1) continue;
      add(
        "G8b-pin",
        f,
        p,
        `E2eeEngine built here; the app builds its engine only in ${PIN.home}, which pins it (found ${ctors.length} construction sites)`,
      );
    }
    if (!pinOn) {
      for (const { f, p } of sites) {
        add("G8b-pin", f, p, `${PIN.method} named, but the bindings do not export it`);
      }
    } else {
      if (sites.length !== 1) {
        add(
          "G8b-pin",
          homeFile,
          null,
          `${PIN.method} must be named exactly once in the sources, in ${PIN.home} (found ${sites.length})`,
        );
      }
      for (const { f, p } of sites) {
        const fn = funcAt(f, p);
        const ok =
          !!homeFn &&
          f === homeFile &&
          fn === homeFn &&
          // Directly in the body: no closure or control block around it.
          frameAt(f, p, () => true) === homeFn;
        if (!ok) {
          add(
            "G8b-pin",
            f,
            p,
            `${PIN.method} only in ${PIN.home}, directly in its body (never load(), a mux, an arm, a plugin method or a closure)`,
          );
          continue;
        }
        // After the constructor, before every store and return after it.
        const inFn = (re) =>
          [...f.code.slice(fn.open, fn.close).matchAll(re)].map(
            (m) => fn.open + m.index,
          );
        const built = ctors.filter((c) => c.f === f && funcAt(f, c.p) === fn).map((c) => c.p);
        const after = built.length === 1 ? built[0] : null;
        const handOffs =
          after == null
            ? []
            : [...inFn(/\bcached\s*=(?!=)/g), ...inFn(/\breturn\b/g)].filter(
                (q) => q > after,
              );
        if (after == null || p < after || handOffs.some((q) => q < p) || !handOffs.length) {
          add(
            "G8b-pin",
            f,
            p,
            `${PIN.method} must come after the E2eeEngine constructor and before the engine is stored (cached =) or returned`,
          );
        }
        if (normalized(f, fn.open, fn.close + 1) !== PIN.body) {
          add(
            "G8b-pin",
            f,
            fn.declPos,
            `${PIN.home} must be exactly \`${PIN.body}\` (whitespace and comments aside): build, pin with the Info.plist SlogaAutumnOrigin value (never one from the webview), then store and return`,
          );
        }
      }
      for (const e of parsed.entries) {
        if (e.route === "out") continue;
        if (targetOf(e.name)?.name === PIN.method || FETCH_TARGETS[e.name] === PIN.method) {
          add("G8b-pin", commands, e.p, `${e.name} is .${e.route} but maps to ${PIN.method}`);
        }
      }
      if (objc.has(PIN.method) || dedicatedMethods.includes(PIN.method)) {
        add("G8b-pin", plugin, objc.get(PIN.method)?.p ?? null, `${PIN.method} is a plugin method`);
      }
    }
  }
  checkProgressSink(swift, plugin, calls, fetchOn, add, uploadOn);
  if (uploadOn) {
    checkUploadTask(swift, plugin, uploadSwitches.get("engineUpload") ?? null, add);
  }
  checkEvents(swift, plugin, add, fetchOn);
  checkRawFfi(swift, add);
  checkPluginClassSet(swift, add);
  checkLeafPlugin(swift, add, AUDIO);
  checkLeafPlugin(swift, add, PASSKEY);
  checkLeafPlugin(swift, add, APP_LOCK);
  checkAppLock(swift, add);
  checkPasskeyExtensions(swift, add, wide, app);
  checkPasskeyRp(swift, wide, opts, add);
  checkPasskeyDynamic(swift, add);
  checkIosCaps(swift, add);
  checkRelayAttach(swift, add);
  checkNoLogging(swift, add);
  checkDynamicDispatch(swift, add);
  checkPluginsFinal(swift, add);
  // G8b reachability and what reaches the webview.
  const reach = checkReach(
    {
      swift,
      plugin,
      runGeneric,
      armNames,
      nativeJob,
      nativeArms,
      runCallPlane,
      callArmNames,
      objc,
      targetOf,
      engineMethods: [...methods.values()].map((m) => m.name),
      pinOn,
      runSave: saveSwitch?.fn ?? null,
      saveArmNames: saveSwitch?.named ?? new Map(),
      // Phase 4 send side: the send arms, each pinned whole (G6-upload-args)
      // in a mux whose `engine` is pinned to the runtime's engine.
      uploadArms: [...uploadSwitches.values()].flatMap(({ named }) =>
        [...named.values()].map((a) => [a.body, a.end]),
      ),
    },
    add,
  );

  // FE sender (e2ee.ts).
  const feNames = [...fe.strings.values()].filter(
    (s) => !s.interpolated && /^e2ee_[a-z0-9_]+$/.test(s.value),
  );
  for (const s of feNames) {
    if (!table.has(s.value) && !FE_NON_COMMANDS.includes(s.value)) {
      add(
        "G6-fe-unlisted",
        fe,
        s.start,
        `${s.value} is not in E2eeCommands.table (add it, .out if not on iOS)`,
      );
    }
  }
  let invokeSites = 0;
  for (const m of fe.code.matchAll(/\.\s*#invoke\b/g)) {
    let k = skipSpace(fe.code, m.index + m[0].length);
    if (fe.code[k] === "<") {
      let depth = 0;
      for (; k < fe.code.length; k++) {
        if (fe.code[k] === "<") depth++;
        else if (fe.code[k] === ">" && fe.code[k - 1] !== "=") {
          depth--;
          if (depth === 0) break;
        }
      }
      k = skipSpace(fe.code, k + 1);
    }
    invokeSites++;
    if (!staticCommand(fe, k)) {
      add(
        "G6-fe-dynamic",
        fe,
        m.index,
        'this.#invoke must name its command with an e2ee_ literal (or `cond ? "e2ee_a" : "e2ee_b"`)',
      );
    }
  }
  {
    const def = /(?<![.\w$])#invoke\s*<[^>]*>\s*\(/.exec(fe.code);
    if (!def)
      throw new InputError(`${fe.rel}: the #invoke definition was not found`);
    const paramsClose = fe.match.get(def.index + def[0].length - 1);
    const bodyOpen = fe.code.indexOf("{", paramsClose);
    const bodyClose = fe.match.get(bodyOpen);
    for (const m of fe.code.matchAll(/#transport\s*\.\s*invoke\b/g)) {
      if (!(bodyOpen < m.index && m.index < bodyClose)) {
        add(
          "G6-fe-dynamic",
          fe,
          m.index,
          "#transport.invoke outside #invoke bypasses the literal-command rule",
        );
      }
    }
  }
  {
    const cls = /\bclass\s+CapacitorTransport\b[^{]*\{/.exec(fe.code);
    if (!cls)
      throw new InputError(`${fe.rel}: class CapacitorTransport not found`);
    const open = cls.index + cls[0].length - 1;
    const close = fe.match.get(open);
    const body = fe.code.slice(open, close);
    const pluginCall = /\bthis\s*\.\s*#plugin\s*\.\s*(\w+)\s*\(/g;
    const routes = [];
    for (const m of body.matchAll(/\bif\s*\(/g)) {
      const pOpen = open + m.index + m[0].length - 1;
      const pClose = fe.match.get(pOpen);
      const cond = fe.code.slice(pOpen, pClose);
      const cmds = [...cond.matchAll(/\bcommand\s*===\s*(?=["'`])/g)]
        .map((x) => fe.strings.get(pOpen + x.index + x[0].length))
        .filter((s) => s && !s.interpolated)
        .map((s) => s.value);
      if (!cmds.length) continue;
      const k = skipSpace(fe.code, pClose + 1);
      const end =
        fe.code[k] === "{" ? fe.match.get(k) : fe.code.indexOf(";", k);
      const called = [...fe.code.slice(k, end).matchAll(pluginCall)].map(
        (x) => x[1],
      );
      routes.push({ cmds, called, accept: /\baccept\b/.test(cond), p: pOpen });
    }
    const used = new Set([...body.matchAll(pluginCall)].map((x) => x[1]));
    const outMethods = new Set();
    const feDedicated = new Map();
    for (const r of routes) {
      for (const cmd of r.cmds) {
        // A branch that refuses in the webview reaches no plugin method:
        // that fails closed. A missing dedicated route is reported below.
        if (!r.called.length) continue;
        if (r.called.length > 1) {
          add(
            "G6-fe-route",
            fe,
            r.p,
            `the ${cmd} route calls [${r.called.join(", ")}]; expected one plugin method`,
          );
          continue;
        }
        const method = r.called[0];
        const entry = table.get(cmd);
        if (cmd === PEER_DOWNGRADE_CASE) {
          if (
            method !== GATED.confirmPeerDowngrade ||
            !r.accept ||
            routeOf(cmd) !== "generic"
          ) {
            add(
              "G6-fe-route",
              fe,
              r.p,
              `${cmd} with accept must go to ${GATED.confirmPeerDowngrade} (table: generic, decline only)`,
            );
          }
          feDedicated.set(method, cmd);
        } else if (entry?.route === "dedicated") {
          if (method !== entry.method) {
            add(
              "G6-fe-route",
              fe,
              r.p,
              `${cmd} goes to ${method}; the table says .dedicated("${entry.method}")`,
            );
          }
          feDedicated.set(method, cmd);
        } else if (dedicatedMethods.includes(method)) {
          add(
            "G6-fe-route",
            fe,
            r.p,
            `${cmd} (.${routeOf(cmd)}) goes to iOS dedicated method ${method}`,
          );
        } else if (routeOf(cmd) === "out") {
          outMethods.add(method);
        } else {
          add(
            "G6-fe-route",
            fe,
            r.p,
            `${cmd} (.${routeOf(cmd)}) goes to ${method}, which iOS does not implement`,
          );
        }
      }
    }
    for (const e of parsed.entries.filter((x) => x.route === "dedicated")) {
      if (feDedicated.get(e.method) !== e.name) {
        add(
          "G6-fe-route",
          fe,
          open,
          `CapacitorTransport has no ${e.name} → ${e.method} route`,
        );
      }
    }
    const allowed = new Set([
      "call",
      "addListener",
      ...dedicatedMethods,
      ...outMethods,
    ]);
    for (const m of used) {
      if (allowed.has(m)) continue;
      if (has(ANDROID_ONLY_PLUGIN_METHODS, m)) {
        const at = [...body.matchAll(pluginCall)]
          .filter((x) => x[1] === m)
          .map((x) => open + x.index);
        const why = ANDROID_ONLY_PLUGIN_METHODS[m](fe, { open, close }, at);
        for (const w of why) {
          add(
            "G6-fe-route",
            fe,
            at[0],
            `CapacitorTransport calls Android-only plugin method ${m}, but ${w}; iOS does not implement it`,
          );
        }
      } else {
        add(
          "G6-fe-route",
          fe,
          open,
          `CapacitorTransport calls plugin method ${m}, which iOS does not implement`,
        );
      }
    }
    for (const m of dedicatedMethods) {
      if (!used.has(m)) {
        add(
          "G6-fe-route",
          fe,
          open,
          `iOS dedicated method ${m} has no CapacitorTransport caller`,
        );
      }
    }
  }

  // G8b-save-order, G8b-save-sweep (Phase 4 renderer R1).
  if (fetchOn) checkSaveSequence(byFile.get("ChunkedSave.swift"), add);

  const summary = {
    generic: generic.map((e) => e.name),
    native: native.map((e) => e.name),
    call: callEntries.map((e) => e.name),
    dedicated: parsed.entries
      .filter((e) => e.route === "dedicated")
      .map((e) => `${e.name}->${e.method}`),
    out: parsed.entries.filter((e) => e.route === "out").map((e) => e.name),
    chunkedFetch: parsed.entries
      .filter((e) => e.route === "chunkedFetch")
      .map((e) => e.name),
    chunkedFetchCancel: parsed.entries
      .filter((e) => e.route === "chunkedFetchCancel")
      .map((e) => e.name),
    chunkedSave: parsed.entries
      .filter((e) => e.route === "chunkedSave")
      .map((e) => e.name),
    networkMetered: parsed.entries
      .filter((e) => e.route === "networkMetered")
      .map((e) => e.name),
    ...Object.fromEntries(
      Object.keys(UPLOAD_ROUTES).map((route) => [
        route,
        parsed.entries.filter((e) => e.route === route).map((e) => e.name),
      ]),
    ),
    fetchOn,
    uploadOn,
    pinOn,
    exports: methods.size,
    feNames: new Set(feNames.map((s) => s.value)).size,
    invokeSites,
    engineCalls: [...calls.values()].reduce((n, c) => n + c.length, 0),
    bodies,
    files: swift.length,
    scanned: wide.length + app.other.length,
    reach,
  };
  return { violations, summary };
}

function main() {
  let result;
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
    result = check(opts);
  } catch (error) {
    if (error instanceof InputError) {
      console.error(`PARSE ${error.message}`);
    } else {
      console.error(`INTERNAL ${error?.stack ?? error}`);
    }
    process.exit(2);
  }
  const { violations, summary } = result;
  if (violations.length) {
    for (const v of violations) console.log(v);
    console.error(`${violations.length} violation(s)`);
    process.exit(1);
  }
  console.log(
    `ok: table generic ${summary.generic.length}, native ${summary.native.length}, call ${summary.call.length}, dedicated ${summary.dedicated.length}, out ${summary.out.length}; ` +
      (summary.fetchOn
        ? `chunked fetch ${summary.chunkedFetch.length} + cancel ${summary.chunkedFetchCancel.length} + save ${summary.chunkedSave.length}, metered ${summary.networkMetered.length}, autumn base ${summary.pinOn ? "pinned once at engine construction" : "pin not exported"}; `
        : "chunked fetch off (the bindings predate it); ") +
      (summary.uploadOn
        ? `large send ${summary.largeSend.length}, upload ${summary.engineUpload.length} + cancel ${summary.engineUploadCancel.length} + upkeep ${summary.uploadUpkeep.length}; `
        : "large send off (the bindings predate it); ") +
      `bindings export ${summary.exports} E2eeEngine methods; e2ee.ts ${summary.feNames} e2ee_ names, ${summary.invokeSites} #invoke sites; ` +
      `${summary.engineCalls} engine calls in ${summary.bodies} preconditioned bodies across ${summary.files} Swift files; ` +
      `call graph ${summary.reach.nodes} nodes, ${summary.reach.roots} roots, ${summary.reach.reaches} native-only callers; ` +
      `passkey rules over ${summary.scanned} native files of the app`,
  );
  if (opts.list) {
    for (const k of [
      ...ROUTES,
      ...Object.keys(FETCH_ROUTES),
      ...Object.keys(SAVE_ROUTES),
      ...Object.keys(UPLOAD_ROUTES),
    ]) {
      console.log(`${k} (${summary[k].length}): ${summary[k].join(" ")}`);
    }
    console.log(
      `native-only callers (${summary.reach.reachers.length}): ${summary.reach.reachers.join(" ")}`,
    );
  }
}

main();
