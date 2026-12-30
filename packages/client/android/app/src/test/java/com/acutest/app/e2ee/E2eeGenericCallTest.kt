package com.acutest.app.e2ee

import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginResult
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import uniffi.acutest_e2ee.E2eeException
import uniffi.acutest_e2ee.TextConfirmException

/**
 * Host tests for the split and restore wiring of [E2eePlugin].
 *
 * The invariant: `e2ee_split_begin` stages a new device identity through the engine's
 * `splitStage`, which Rust does NOT confirm-gate on Android, so the only way to reach it is the
 * positive button of the dialog in the dedicated `splitBegin` method. The generic `call()` refuses
 * the name before it dispatches anything and has no arm for it; `e2ee_split_commit` and
 * `e2ee_split_discard` are generic arms.
 *
 * The plugin needs an Activity, a Capacitor bridge and the native core, none of which load on the
 * host JVM, so the dispatch-shape rules read the plugin's source (comments blanked, string literals
 * kept for the arm checks, braces matched on a copy with string contents blanked). The refusal
 * predicate itself is called directly.
 *
 * Also the protected channel files (S3): the two transfer methods and the render URL by source and
 * by calling the parser, and the HTTP exchanges themselves against a one-shot loopback server.
 */
class E2eeGenericCallTest {
    private companion object {
        const val PLUGIN_REL = "src/main/java/com/acutest/app/e2ee/E2eePlugin.kt"
        const val WEB_CLIENT_REL = "src/main/java/com/acutest/app/e2ee/E2eeWebViewClient.kt"
        const val TEXT_DIALOG_REL = "src/main/java/com/acutest/app/e2ee/TextConfirmDialog.kt"

        /** A source file; the unit-test working directory is the app module. */
        fun read(rel: String): String {
            val candidates = listOf(File(rel), File("app/$rel"))
            val file =
                candidates.firstOrNull { it.isFile }
                    ?: throw AssertionError(
                        "$rel not found from ${File(".").absolutePath} (tried $candidates)",
                    )
            return file.readText()
        }

        /** The plugin source. */
        val source: String by lazy { read(PLUGIN_REL) }

        /** [source] with comments blanked to spaces (same length; strings kept). */
        val code: String by lazy { lex(source, blankStrings = false) }

        /** [source] with comments AND string-literal contents blanked (for brace matching). */
        val masked: String by lazy { lex(source, blankStrings = true) }

        /**
         * One pass over Kotlin source: line and block comments become spaces; with [blankStrings],
         * every character between a string's quotes becomes '_'. Newlines are kept and the length
         * never changes, so an index into the result is an index into [src]. Handles escapes and
         * char literals; the plugin has no raw strings or `${` templates (asserted).
         */
        fun lex(src: String, blankStrings: Boolean): String {
            val out = StringBuilder(src)
            var i = 0
            while (i < src.length) {
                val c = src[i]
                val next = if (i + 1 < src.length) src[i + 1] else '\u0000'
                when {
                    c == '/' && next == '/' -> {
                        while (i < src.length && src[i] != '\n') {
                            out.setCharAt(i, ' ')
                            i++
                        }
                    }
                    c == '/' && next == '*' -> {
                        val end = src.indexOf("*/", i + 2)
                        val stop = if (end < 0) src.length else end + 2
                        while (i < stop) {
                            if (src[i] != '\n') out.setCharAt(i, ' ')
                            i++
                        }
                    }
                    c == '"' || c == '\'' -> {
                        i++
                        while (i < src.length && src[i] != c) {
                            if (src[i] == '\\') {
                                if (blankStrings) out.setCharAt(i, '_')
                                i++
                            }
                            if (i < src.length && blankStrings) out.setCharAt(i, '_')
                            i++
                        }
                        i++
                    }
                    else -> i++
                }
            }
            return out.toString()
        }

        /** The `{...}` body (braces included) of the function declared by [signature]. */
        fun body(signature: String): IntRange {
            val at = code.indexOf(signature)
            assertTrue("declaration '$signature' not found in E2eePlugin.kt", at >= 0)
            assertEquals(
                "'$signature' is declared more than once",
                -1,
                code.indexOf(signature, at + signature.length),
            )
            val open = masked.indexOf('{', at)
            var depth = 0
            for (i in open until masked.length) {
                when (masked[i]) {
                    '{' -> depth++
                    '}' -> {
                        depth--
                        if (depth == 0) return open..i
                    }
                }
            }
            throw AssertionError("unbalanced braces after '$signature'")
        }

        fun count(text: String, needle: String): Int =
            Regex(Regex.escape(needle)).findAll(text).count()

        /** A `when` arm label of `call()`, or the `else` arm. */
        val ARM_LABEL = Regex("\\n\\s*(\"e2ee_[a-z0-9_]+\"|else)\\s*->")

        /**
         * The text of [name]'s arm in `call()` (comments blanked): from its label to the
         * next arm label. Fails unless exactly one arm has that label.
         */
        fun arm(name: String): String {
            val call = code.substring(body("fun call(call: PluginCall)"))
            val labels = ARM_LABEL.findAll(call).toList()
            val own = labels.filter { it.groupValues[1] == "\"$name\"" }
            assertEquals("call() must have exactly one arm for $name", 1, own.size)
            val next = labels.firstOrNull { it.range.first > own[0].range.first }
            return call.substring(own[0].range.first, next?.range?.first ?: call.length)
        }

        /** An expression-bodied declaration: from [signature] to the next blank line. */
        fun decl(signature: String): String {
            val at = code.indexOf(signature)
            assertTrue("declaration '$signature' not found in E2eePlugin.kt", at >= 0)
            assertEquals("'$signature' is declared more than once", -1, code.indexOf(signature, at + 1))
            val end = code.indexOf("\n\n", at)
            return code.substring(at, if (end < 0) code.length else end)
        }

        /** Slice 1 (plan F8): each new command and the one engine method its arm may call. */
        val SLICE1_ARMS =
            listOf(
                "e2ee_encrypt_with" to "encryptWith",
                "e2ee_encrypt_group_with" to "encryptGroupWith",
                "e2ee_delete_messages" to "deleteMessages",
                "e2ee_delete_for_everyone" to "deleteForEveryone",
                "e2ee_sweep" to "sweep",
                "e2ee_newest_message" to "newestMessage",
            )

        /** Protected servers: each generic arm and the one engine call it makes. */
        val SERVER_ARMS =
            listOf(
                "e2ee_text_server_pin" to "engine.textServerPin(it)",
                "e2ee_text_server_map" to "engine.textServerMap(it)",
                "e2ee_text_server_capability" to "engine.textServerCapability()",
            )

        /** Protected servers: each command with a dialog and its plugin and engine method. */
        val SERVER_DIALOGS =
            listOf(
                "e2ee_text_server_owner_confirm" to "textServerOwnerConfirm",
                "e2ee_text_server_seats_sign" to "textServerSeatsSign",
            )

        /**
         * The only arms that may emit `e2ee-messages-removed`, and how each reads its rows
         * (the w2_mobile_rust contract). `removed` in any other result lists devices or user
         * ids. Typed here by hand, not read from the plugin.
         */
        val REMOVED_ROW_ARMS =
            mapOf(
                "e2ee_decrypt" to "emitMessagesRemoved(removedRowsIn(json))",
                "e2ee_delete_for_everyone" to "emitMessagesRemoved(removedRowsIn(json))",
                "e2ee_sweep" to "emitMessagesRemoved(removedRowsIn(json))",
                "e2ee_delete_messages" to "emitMessagesRemoved(removedIdsIn(conversation, json))",
            )

        /**
         * Slice 3 (plan F8, message status): each receipt command, the one engine method its
         * arm may call, and that whole arm with all whitespace removed. Typed here by hand, not
         * read from the plugin. The arguments go to the engine in the Rust order (`conversation`,
         * `self_user_id`, `delivered_to`, `opened_to`, `resend`): the two pointers are
         * `String?` alike, so a swap would compile. The pointers go through the strict optional
         * reader, `resend` through the required one, and nothing else is in the arm: no gate, no
         * default, no emit, no other engine call.
         */
        val RECEIPT_ARMS =
            listOf(
                Triple(
                    "e2ee_send_receipts",
                    "sendReceipts",
                    "\"e2ee_send_receipts\"->resolveJson(call,engine.sendReceipts(" +
                        "requireString(call,\"conversation\"),requireString(call,\"selfUserId\")," +
                        "optionalString(call,\"deliveredTo\"),optionalString(call,\"openedTo\")," +
                        "requireBoolean(call,\"resend\"),),)",
                ),
                Triple(
                    "e2ee_confirm_receipts",
                    "confirmReceipts",
                    "\"e2ee_confirm_receipts\"->resolveJson(call,engine.confirmReceipts(" +
                        "requireString(call,\"conversation\"),optionalString(call,\"deliveredTo\")," +
                        "optionalString(call,\"openedTo\"),),)",
                ),
            )
    }

    // ---- Owner recovery of a protected channel ----

    @Test
    fun ownerRecoveryIsOffAndRefusesAsAShellWithoutTheCommand() {
        assertFalse("turning recovery on needs its dialog looked at first", OWNER_RECOVERY_DIALOG_CHECKED)
        assertEquals("{\"type\":\"invalid_argument\",\"field\":\"command\"}", ownerRecoveryRefusal(false))
        assertNull(ownerRecoveryRefusal(true))
    }

    @Test
    fun onlyStartingARecoveryLooksAtTheSwitch() {
        val preview = arm("e2ee_text_seat_list_recover_preview")
        val refused = preview.indexOf("requireOwnerRecovery()")
        assertTrue("preview never looks at the switch", refused >= 0)
        assertTrue("preview reaches the engine first", refused < preview.indexOf("engine.textSeatListRecoverPreview("))
        val commit = code.substring(body("fun textSeatListRecoverCommit(call: PluginCall)"))
        val commitRefused = commit.indexOf("requireOwnerRecovery()")
        assertTrue("commit never looks at the switch", commitRefused >= 0)
        assertTrue(
            "commit reaches the engine first",
            commitRefused < commit.indexOf("engine().textSeatListRecoverCommit("),
        )
        for (name in listOf("e2ee_text_seat_list_recover_abandon", "e2ee_text_seat_list_recover_cancel")) {
            val giveUp = arm(name)
            assertEquals("$name must not be refused while recovery is off", 0, count(giveUp, "requireOwnerRecovery"))
            assertEquals("$name must not be refused while recovery is off", 0, count(giveUp, "OWNER_RECOVERY"))
        }
        assertEquals(
            "the commit has a dialog, so call() has no arm for it",
            0,
            count(code.substring(body("fun call(call: PluginCall)")), "\"e2ee_text_seat_list_recover_commit\""),
        )
    }

    // ---- Protected servers ----

    @Test
    fun theServerCommandsThatAskNothingAreGenericArms() {
        for ((name, method) in SERVER_ARMS) {
            assertFalse("$name must not be refused by name", genericCallRefuses(name))
            assertEquals(
                "$name's arm",
                "\"$name\"->resolveText(call){$method}",
                arm(name).filterNot { it.isWhitespace() },
            )
        }
    }

    @Test
    fun theServerCommandsThatAskAreDialogMethodsOnly() {
        for ((name, method) in SERVER_DIALOGS) {
            assertEquals(
                "$name always asks, so call() has no arm for it",
                0,
                count(code.substring(body("fun call(call: PluginCall)")), "\"$name\""),
            )
            assertEquals(
                "$method runs the shared dialog flow and nothing else",
                "{runTextDialog(call){args,confirm->engine().$method(args,confirm)}}",
                code.substring(body("fun $method(call: PluginCall)")).filterNot { it.isWhitespace() },
            )
            assertTrue(
                "$method must be a plugin method",
                code.substring(0, code.indexOf("fun $method(call: PluginCall)")).trimEnd().endsWith("@PluginMethod"),
            )
        }
    }

    /** The screen breaks core's rows again on a narrow phone; the rest of a row is set in. */
    @Test
    fun aBrokenDialogRowIsSetInAndTheTextIsCoresOwn() {
        val dialog = lex(read(TEXT_DIALOG_REL), blankStrings = false).filterNot { it.isWhitespace() }
        assertEquals("the message is set once", 1, count(dialog, ".setMessage("))
        assertEquals(1, count(dialog, ".setMessage(hangingRows(payload.message,indent))"))
        assertEquals(
            1,
            count(
                dialog,
                "SpannableString(message).apply{setSpan(LeadingMarginSpan.Standard(0,indentPx),0,length," +
                    "Spanned.SPAN_INCLUSIVE_INCLUSIVE)}",
            ),
        )
        assertEquals("rows begin at the left", 1, count(dialog, "message.textDirection=View.TEXT_DIRECTION_LTR"))
        assertEquals(1, count(dialog, "message.textAlignment=View.TEXT_ALIGNMENT_TEXT_START"))
    }

    /** One question, as the dialog asks it: null is a dismissal that nobody answered. */
    private fun TextQuestions.ask(asked: MutableList<String>, name: String, answer: Boolean?): Boolean? =
        try {
            answered {
                asked.add(name)
                answer ?: throw TextConfirmException.Failed()
            }
        } catch (error: TextConfirmException) {
            null
        }

    @Test
    fun aPersonsAnswersKeepTheCommandGoing() {
        val questions = TextQuestions()
        val asked = mutableListOf<String>()
        // "Go on without", then two pages, the second one refused.
        assertEquals(false, questions.ask(asked, "compare", false))
        assertEquals(true, questions.ask(asked, "page 1", true))
        assertEquals(false, questions.ask(asked, "page 2", false))
        assertEquals(listOf("compare", "page 1", "page 2"), asked)
    }

    @Test
    fun aQuestionNobodyAnsweredEndsTheOthersOfItsCommand() {
        val questions = TextQuestions()
        val asked = mutableListOf<String>()
        assertNull(questions.ask(asked, "compare", null))
        // Core goes on to the pages. They must not even be shown.
        assertNull(questions.ask(asked, "page 1", true))
        assertNull(questions.ask(asked, "page 1 again", true))
        assertEquals(listOf("compare"), asked)

        // Any other throw ends them too.
        val broken = TextQuestions()
        try {
            broken.answered { throw IllegalStateException() }
            fail("the throw must get out")
        } catch (expected: IllegalStateException) {
            // as it should
        }
        assertNull(broken.ask(asked, "after a crash", true))
        assertEquals(listOf("compare"), asked)

        // The next command has its own.
        assertEquals(true, TextQuestions().ask(asked, "next command", true))
    }

    @Test
    fun onlyAPersonsOwnNoIsANo() {
        val dialog = lex(read(TEXT_DIALOG_REL), blankStrings = false).filterNot { it.isWhitespace() }
        assertEquals(1, count(dialog, "setOnCancelListener{settle(false)}"))
        assertEquals("both cancel buttons", 2, count(dialog, "{_,_->settle(false)}"))
        assertEquals("nothing else says no", 3, count(dialog, "settle(false)"))
        assertEquals(1, count(dialog, "setOnDismissListener{dialogs.remove(dialog)settle(null)}"))
        assertEquals("a cancel by the app would read as a person's", 0, count(dialog, ".cancel("))
        assertEquals(2, count(dialog, "questions.answered{"))
    }

    // ---- Slice 1: timed messages and encrypted delete (plan F8) ----

    @Test
    fun sliceOneCommandsAreGenericArmsThatCallOnlyTheirOwnEngineMethod() {
        for ((name, method) in SLICE1_ARMS) {
            assertFalse("$name must not be refused by name", genericCallRefuses(name))
            val arm = arm(name)
            assertEquals("$name must call engine.$method( once", 1, count(arm, "engine.$method("))
            // One engine call and no other: no provisioning (enable), no fallback.
            assertEquals("$name's arm calls another engine method", 1, count(arm, "engine."))
            assertEquals("engine.$method( must appear only in its arm", 1, count(code, "engine.$method("))
        }
    }

    @Test
    fun timedSendsReadOptionsOnlyAsARequiredObject() {
        for (name in listOf("e2ee_encrypt_with", "e2ee_encrypt_group_with")) {
            val arm = arm(name)
            assertEquals(
                "$name must read options exactly once, through objectJson",
                1,
                count(arm, "objectJson(call, \"options\")"),
            )
            assertEquals("$name names options only there", 1, count(arm, "\"options\""))
            assertFalse("$name falls back to the plain encrypt", arm.contains("engine.encrypt("))
            assertFalse("$name falls back to the plain group encrypt", arm.contains("engine.encryptGroup("))
        }
        // Nothing else in the plugin reads `options` (no optional twin, no default).
        assertEquals(2, count(code, "\"options\""))
        assertEquals(2, count(code, "objectJson(call, \"options\")"))
        assertFalse("the plain encrypt must not read options", arm("e2ee_encrypt").contains("options"))
        assertFalse("the plain group encrypt must not read options", arm("e2ee_encrypt_group").contains("options"))
        // objectJson rejects absent, null and non-objects with the typed error; no default.
        val reader = decl("private fun objectJson(call: PluginCall, key: String): String")
        assertTrue(reader.contains("call.getObject(key)?.toString()"))
        assertTrue(reader.contains("?: throw E2eeException.Failure("))
        assertTrue(reader.contains("invalid_argument"))
        assertEquals("objectJson has exactly one fallback, the throw", 1, count(reader, "?:"))
    }

    @Test
    fun timedSendsReadAttachmentsStrictlyWhenPresent() {
        for (name in listOf("e2ee_encrypt_with", "e2ee_encrypt_group_with")) {
            val arm = arm(name)
            assertEquals(1, count(arm, "optionalStringList(call, \"attachments\")"))
            assertFalse("$name reads attachments leniently", arm.contains("toList<String>() ?: emptyList()"))
        }
        val reader = decl("private fun optionalStringList(call: PluginCall, key: String): List<String>")
        assertTrue(reader.contains("if (call.data.isNull(key)) emptyList() else requireStringList(call, key)"))
    }

    @Test
    fun deleteCommandsRequireTheirLists() {
        assertTrue(arm("e2ee_delete_messages").contains("requireStringList(call, \"ids\")"))
        val everyone = arm("e2ee_delete_for_everyone")
        assertTrue(everyone.contains("requireStringList(call, \"ids\")"))
        assertTrue(everyone.contains("requireStringList(call, \"mids\")"))
    }

    @Test
    fun removedRowsAreEmittedOnlyFromTheFourCommandsBeforeTheirResolve() {
        assertEquals("e2ee-messages-removed", MESSAGES_REMOVED_EVENT)
        val call = code.substring(body("fun call(call: PluginCall)"))
        assertEquals("one emit per listed arm and none elsewhere in call()", 4, count(call, "emitMessagesRemoved("))
        // The declaration plus the four calls: nothing outside call() emits it.
        assertEquals(5, count(code, "emitMessagesRemoved("))
        for ((name, emit) in REMOVED_ROW_ARMS) {
            val arm = arm(name)
            assertEquals("$name must emit exactly '$emit'", 1, count(arm, emit))
            val at = arm.indexOf(emit)
            val resolve = arm.indexOf("resolveJson(call, json)")
            assertTrue("$name must resolve the same json it emitted from", resolve >= 0)
            assertTrue("$name must emit before its resolve", at < resolve)
        }
        assertEquals("removedRowsIn: the declaration and three readers", 4, count(code, "removedRowsIn("))
        assertEquals("removedIdsIn: the declaration and delete_messages", 2, count(code, "removedIdsIn("))
        // The event is posted from one place, under the constant's name.
        val emitter = code.substring(body("private fun emitMessagesRemoved(rows: List<Pair<String, String>>)"))
        assertTrue(emitter.contains("if (rows.isEmpty()) return"))
        assertTrue(emitter.contains("payload.put(\"removed\", removed)"))
        assertEquals(1, count(emitter, "notifyListeners(MESSAGES_REMOVED_EVENT, payload)"))
        assertEquals(1, count(code, "MESSAGES_REMOVED_EVENT, payload)"))
        assertEquals("the event literal appears only in the constant", 1, count(source, "\"e2ee-messages-removed\""))
    }

    // ---- Slice 3: message status receipts (plan F8) ----

    @Test
    fun receiptCommandsAreGenericArmsThatCallOnlyTheirOwnEngineMethod() {
        for ((name, method, _) in RECEIPT_ARMS) {
            assertFalse("$name must not be refused by name", genericCallRefuses(name))
            val arm = arm(name)
            assertEquals("$name must call engine.$method( once", 1, count(arm, "engine.$method("))
            // One engine call and no other: no provisioning (enable), no fallback.
            assertEquals("$name's arm calls another engine method", 1, count(arm, "engine."))
            assertEquals("engine.$method( must appear only in its arm", 1, count(code, "engine.$method("))
        }
    }

    @Test
    fun receiptArmsPassTheirArgumentsThroughAndDecideNothing() {
        for ((name, _, pinned) in RECEIPT_ARMS) {
            val arm = arm(name).replace(Regex("\\s+"), "")
            assertEquals("$name's arm is not the pinned pass-through", pinned, arm)
        }
    }

    @Test
    fun receiptArgumentReadersAreStrict() {
        val optional = decl("private fun optionalString(call: PluginCall, key: String): String?")
        assertTrue(optional.contains("if (call.data.isNull(key)) null else requireString(call, key)"))
        val bool = decl("private fun requireBoolean(call: PluginCall, key: String): Boolean")
        assertTrue(bool.contains("call.getBoolean(key)"))
        assertTrue(bool.contains("?: throw E2eeException.Failure("))
        assertTrue(bool.contains("invalid_argument"))
        assertEquals("requireBoolean has exactly one fallback, the throw", 1, count(bool, "?:"))
        // The optional reader defers to requireString, which throws on null.
        val string = decl("private fun requireString(call: PluginCall, key: String): String")
        assertTrue(string.contains("call.getString(key) ?: throw E2eeException.Failure("))
    }

    /**
     * What the two readers above are built on, by calling Capacitor itself: JSON null and an
     * absent key are both `isNull` (so both read as no pointer); a present non-string is not
     * `isNull` and `getString` answers null for it (so `optionalString` reaches requireString's
     * throw rather than a quiet null); `getBoolean` answers null for anything but a JSON
     * boolean (so `requireBoolean` throws rather than defaulting).
     */
    @Test
    fun capacitorReadersBehaveAsTheReceiptReadersAssume() {
        val data =
            JSObject(
                "{\"text\":\"01J\",\"nil\":null,\"number\":5,\"flag\":true,\"no\":false," +
                    "\"word\":\"true\",\"list\":[\"a\"],\"object\":{}}",
            )
        val call = PluginCall(null, "E2ee", "1", "call", data)
        assertTrue(call.data.isNull("absent"))
        assertTrue(call.data.isNull("nil"))
        for (present in listOf("text", "number", "flag", "word", "list", "object")) {
            assertFalse("$present is present", call.data.isNull(present))
        }
        assertEquals("01J", call.getString("text"))
        for (notString in listOf("number", "flag", "list", "object", "nil", "absent")) {
            assertNull("getString($notString) must be null", call.getString(notString))
        }
        assertEquals(true, call.getBoolean("flag"))
        assertEquals(false, call.getBoolean("no"))
        for (notBoolean in listOf("word", "number", "text", "list", "object", "nil", "absent")) {
            assertNull("getBoolean($notBoolean) must be null", call.getBoolean(notBoolean))
        }
    }

    // ---- Phase 4 slice 4: chunked downloads ----

    /**
     * By calling the reader on Capacitor's own call object: only a JSON `true` allows the direct
     * transport (the desktop shells' `allow_direct_arg`). The string "true", 1, an object, an
     * array, JSON null, `false` and an absent key are all `false`.
     */
    @Test
    fun allowDirectIsTrueOnlyForAJsonTrue() {
        val data =
            JSObject(
                "{\"yes\":true,\"no\":false,\"word\":\"true\",\"one\":1,\"nil\":null," +
                    "\"list\":[true],\"object\":{\"allowDirect\":true}}",
            )
        val keys = listOf("yes", "no", "word", "one", "nil", "list", "object", "absent")
        for (key in keys) {
            val one = JSObject()
            if (data.has(key)) one.put("allowDirect", data.get(key))
            val call = PluginCall(null, "E2ee", "1", "attachmentFetchChunked", one)
            assertEquals("allowDirect from '$key'", key == "yes", allowDirectArg(call.data))
        }
    }

    @Test
    fun chunkedFetchesReadAllowDirectOnlyThroughItsReader() {
        assertEquals("the literal appears only in the reader", 1, count(code, "\"allowDirect\""))
        assertFalse(code.contains("getBoolean(\"allowDirect\""))
        for (signature in listOf(
            "fun attachmentFetchChunked(call: PluginCall)",
            "fun textAttachmentFetchChunked(call: PluginCall)",
        )) {
            val method = code.substring(body(signature))
            assertPassesThePagesAllowDirect(signature, method)
        }
    }

    /**
     * [method] reads `allowDirect` once, through its reader and with nothing added, and passes
     * that value: no literal `true` or `false`, no other use.
     */
    private fun assertPassesThePagesAllowDirect(name: String, method: String) {
        assertEquals(
            "$name reads allowDirect once",
            1,
            Regex("\\n\\s*val allowDirect = allowDirectArg\\(call\\.data\\)\\n").findAll(method).count(),
        )
        assertEquals("$name passes what it read", 1, Regex("\\n\\s*allowDirect,\\n").findAll(method).count())
        assertEquals("$name uses allowDirect nowhere else", 2, Regex("\\ballowDirect\\b").findAll(method).count())
        assertEquals("$name calls the reader once", 1, count(method, "allowDirectArg("))
    }

    // ---- Renderer R1: the confirm tap ----

    /**
     * By calling the reader on Capacitor's own call object: only a JSON `true` is the user's tap
     * to download a file above the core's confirm maximum. The string "true", 1, an object, an
     * array, JSON null, `false` and an absent key are all `false`.
     */
    @Test
    fun confirmedIsTrueOnlyForAJsonTrue() {
        val data =
            JSObject(
                "{\"yes\":true,\"no\":false,\"word\":\"true\",\"one\":1,\"nil\":null," +
                    "\"list\":[true],\"object\":{\"confirmed\":true}}",
            )
        val keys = listOf("yes", "no", "word", "one", "nil", "list", "object", "absent")
        for (key in keys) {
            val one = JSObject()
            if (data.has(key)) one.put("confirmed", data.get(key))
            val call = PluginCall(null, "E2ee", "1", "attachmentFetchChunked", one)
            assertEquals("confirmed from '$key'", key == "yes", confirmedArg(call.data))
        }
    }

    @Test
    fun chunkedFetchesReadConfirmedOnlyThroughItsReader() {
        assertEquals("the literal appears only in the reader", 1, count(code, "\"confirmed\""))
        assertFalse(code.contains("getBoolean(\"confirmed\""))
        for (signature in listOf(
            "fun attachmentFetchChunked(call: PluginCall)",
            "fun textAttachmentFetchChunked(call: PluginCall)",
        )) {
            val method = code.substring(body(signature))
            assertEquals("$signature reads confirmed once", 1, count(method, "confirmedArg(call.data)"))
            assertEquals("$signature passes what it read", 1, count(method, "confirmed,"))
        }
    }

    // ---- Renderer R1: streamed saves ----

    /**
     * One save at a time: Capacitor gives every activity result to the call that started the
     * plugin's last activity, so a second picker would take the first save's document. Both saves
     * go through runSave, which takes the process-wide slot before anything else and rejects
     * `busy` (the iOS shape) when it is held; only endSave gives it back, and the two save methods
     * never do (the slot stays held until the picker answers).
     */
    @Test
    fun savesAreOneAtATimeAndRefusedBusy() {
        assertEquals(1, count(code, "private val saveInFlight = AtomicBoolean(false)\n"))
        assertEquals("taken once", 1, count(code, "saveInFlight.compareAndSet(false, true)"))
        assertEquals("given back once", 1, count(code, "saveInFlight.set(false)"))
        assertEquals("named nowhere else", 3, Regex("\\bsaveInFlight\\b").findAll(code).count())
        val run = code.substring(body("private fun runSave(call: PluginCall, body: () -> Unit)"))
        val opening =
            Regex(
                "^\\{\\s*if \\(!saveInFlight\\.compareAndSet\\(false, true\\)\\) \\{\\n\\s*" +
                    "call\\.reject\\(\"\\{\\\\\"type\\\\\":\\\\\"busy\\\\\"\\}\"\\)\\n\\s*return\\n",
            )
        assertTrue("runSave takes the slot before anything else, busy when held", opening.containsMatchIn(run))
        val end = code.substring(body("private fun endSave(call: PluginCall?)"))
        assertTrue(end.contains("bridge.executeOnMainThread { bridge.releaseCall(call) }"))
        assertTrue(end.contains("saveInFlight.set(false)"))
        for (signature in listOf(
            "fun attachmentSaveChunked(call: PluginCall)",
            "fun textAttachmentSaveChunked(call: PluginCall)",
        )) {
            val method = code.substring(body(signature))
            assertEquals("$signature runs through runSave", 1, count(method, "runSave(call) {"))
            assertFalse("$signature ends the save before the picker answers", method.contains("endSave("))
        }
    }

    /**
     * After process death Capacitor rebuilds the picker's call with CALLBACK_ID_DANGLING
     * (Bridge.restoreInstanceState), and its own answer path drops answers to it: the page that
     * asked is gone. Checked on Capacitor's call object (a null message handler would throw if
     * the answer were sent). The save treats it as no call at all: the first branch of
     * saveToDocument discards the picked document off main and ends the save, and answers,
     * reads and writes nothing.
     */
    @Test
    fun aRestoredSaveCallIsTreatedAsNoCall() {
        assertEquals("-1", PluginCall.CALLBACK_ID_DANGLING)
        val restored =
            PluginCall(
                null,
                "E2ee",
                PluginCall.CALLBACK_ID_DANGLING,
                "attachmentSaveChunked",
                JSObject("{\"messageId\":\"01J\",\"idx\":0}"),
            )
        restored.successCallback(PluginResult(JSObject()))
        val save = code.substring(body("private fun saveToDocument("))
        val head = "if (call == null || call.callbackId == PluginCall.CALLBACK_ID_DANGLING) {"
        val first = Regex("\\n\\s*if \\(").find(save)
        assertNotNull(first)
        assertTrue("the no-page branch comes first", save.substring(first!!.range.first).trimStart().startsWith(head))
        val branch = code.substring(body(head))
        assertEquals(1, count(branch, "chunkedSaves.execute { discardDocument(app.contentResolver, picked) }"))
        assertEquals(1, count(branch, "endSave(call)"))
        for (never in listOf("resolveJson(", "reject(", "runTransfer(", "requireString(", "engine")) {
            assertFalse("the no-page branch reaches $never", branch.contains(never))
        }
    }

    /**
     * The autumn pin is native setup: one call, in [E2eeNative.engine]'s synchronized creation,
     * with the BuildConfig value, after the engine is constructed and before it is stored or
     * returned, so no caller ever gets an unpinned engine. Only the core's exception is caught.
     * The plugin never names the pin, and nothing reachable from the page does.
     */
    @Test
    fun theAutumnPinIsNativeSetupOnly() {
        val native = lex(read("src/main/java/com/acutest/app/e2ee/E2eeNative.kt"), blankStrings = false)
        assertEquals("pinAutumnBases( appears once in E2eeNative", 1, count(native, "pinAutumnBases("))
        val locked = native.indexOf("synchronized(this) {")
        val built = native.indexOf("val built = E2eeEngine(")
        val pin = native.indexOf(
            "built.pinAutumnBases(listOf(BuildConfig.AUTUMN_BASE).filter { it.isNotEmpty() })",
        )
        val stored = native.indexOf("engine = built\n")
        val returned = native.indexOf("built\n", stored + "engine = built\n".length)
        assertTrue("no synchronized creation", locked >= 0)
        assertTrue("the engine is not constructed as 'built'", built > locked)
        assertTrue("the pin is not the BuildConfig value on the new engine", pin >= 0)
        assertTrue("the pin must come after the constructor", pin > built)
        assertTrue("the pin must come before the engine is stored", stored > pin)
        assertTrue("the engine must be returned after it is stored", returned > stored)
        assertEquals("one construction", 1, count(native, "E2eeEngine("))
        assertEquals("one store of the engine", 1, count(native, "engine = "))
        val guard = native.substring(pin, stored)
        assertTrue("only the core's exception is caught", guard.contains("catch (error: E2eeException)"))
        assertFalse(guard.contains("Throwable"))
        assertEquals("BuildConfig.AUTUMN_BASE is read once", 1, count(native, "BuildConfig.AUTUMN_BASE"))
        assertFalse("the plugin names the pin", code.contains("pinAutumnBases"))
        assertFalse("the plugin reads the base", code.contains("AUTUMN_BASE"))
        assertFalse(code.contains("JavascriptInterface"))
        assertFalse("call() names the pin", code.substring(body("fun call(call: PluginCall)")).contains("autumn"))
    }

    @Test
    fun lexerPreconditionsHold() {
        assertFalse("raw strings would defeat the lexer", source.contains("\"\"\""))
        assertFalse("string templates would defeat the lexer", source.contains("\${"))
    }

    @Test
    fun genericPathRefusesSplitBeginByName() {
        assertTrue(genericCallRefuses("e2ee_split_begin"))
    }

    @Test
    fun genericPathDoesNotRefuseSplitCommitOrDiscard() {
        assertFalse(genericCallRefuses("e2ee_split_commit"))
        assertFalse(genericCallRefuses("e2ee_split_discard"))
    }

    @Test
    fun callChecksTheRefusalBeforeItDispatches() {
        val range = body("fun call(call: PluginCall)")
        val call = code.substring(range)
        val guard = call.indexOf("if (genericCallRefuses(name))")
        val dispatch = call.indexOf("run(call) {")
        assertTrue("call() never consults genericCallRefuses(name)", guard >= 0)
        assertTrue("call() has no run(call) dispatch", dispatch >= 0)
        assertTrue("the refusal must come before the dispatch", guard < dispatch)
        // The refusal block rejects and returns. Its closing brace is found on the
        // string-blanked copy: the reject literal itself contains braces.
        val start = range.first + guard
        val end = masked.indexOf('}', masked.indexOf('{', start))
        val block = code.substring(start, end)
        assertTrue("the refusal must reject", block.contains("call.reject("))
        assertTrue("the refusal must return", Regex("\\breturn\\b").containsMatchIn(block))
    }

    @Test
    fun callHasNoSplitBeginArmAndNeverStages() {
        val call = code.substring(body("fun call(call: PluginCall)"))
        assertFalse(
            "call() has an arm naming e2ee_split_begin",
            Regex("\"e2ee_split_begin\"\\s*(->|,)").containsMatchIn(call),
        )
        assertFalse("call() reaches splitStage", call.contains("splitStage"))
    }

    @Test
    fun callHasSplitCommitAndDiscardArms() {
        val call = code.substring(body("fun call(call: PluginCall)"))
        assertTrue(Regex("\"e2ee_split_commit\"\\s*->").containsMatchIn(call))
        assertTrue(Regex("\"e2ee_split_discard\"\\s*->").containsMatchIn(call))
        assertEquals(1, count(call, "engine.splitCommit()"))
        assertEquals(1, count(call, "engine.splitDiscard()"))
    }

    @Test
    fun splitStageIsReachedOnlyFromTheSplitDialogConfirm() {
        assertEquals("splitStage( must appear exactly once in the plugin", 1, count(code, "splitStage("))
        val range = body("fun splitBegin(call: PluginCall)")
        val at = code.indexOf("splitStage(")
        assertTrue("splitStage( is outside splitBegin", at in range)
        val method = code.substring(range)
        val positive = method.indexOf(".setPositiveButton(prompt.confirmLabel)")
        val negative = method.indexOf(".setNegativeButton(prompt.cancelLabel")
        val stage = method.indexOf("splitStage(")
        assertTrue("splitBegin has no core-labelled confirm button", positive >= 0)
        assertTrue("splitBegin has no core-labelled cancel button", negative >= 0)
        assertTrue("splitStage must sit inside the confirm listener", stage in (positive + 1) until negative)
        val fn = code.indexOf("fun splitBegin(call: PluginCall)")
        val annotation = code.lastIndexOf("@PluginMethod", fn)
        assertTrue(
            "splitBegin must be a @PluginMethod",
            annotation >= 0 && code.substring(annotation + "@PluginMethod".length, fn).isBlank(),
        )
    }

    @Test
    fun splitDialogCopyComesFromTheCore() {
        val method = code.substring(body("fun splitBegin(call: PluginCall)"))
        assertTrue("splitBegin does not read splitConfirmCopy()", method.contains("splitConfirmCopy()"))
        assertTrue(method.contains(".setTitle(prompt.title)"))
        assertTrue(method.contains(".setMessage(prompt.message)"))
        val literal = Regex("\\.set(Title|Message|PositiveButton|NegativeButton)\\(\\s*\"")
        assertFalse("splitBegin hardcodes dialog copy", literal.containsMatchIn(method))
        // Every way out of the dialog other than confirm declines, and Cancel takes focus.
        assertTrue(method.contains("setOnDismissListener"))
        assertTrue(method.contains("call.reject(\"{\\\"type\\\":\\\"declined\\\"}\")"))
        assertTrue(method.contains("cancel.requestFocus()"))
    }

    @Test
    fun restoreReturnsTheReportAndNeverRekeys() {
        val restore = code.substring(body("private fun showRestoreDialog("))
        assertFalse("the restore dialog still calls postRestoreRekey", restore.contains("postRestoreRekey"))
        val bound = Regex("val (\\w+) = engine\\(\\)\\.restore\\(").find(restore)
        if (bound == null) fail("the restore dialog does not keep engine().restore(...)'s result")
        val name = bound!!.groupValues[1]
        assertTrue(
            "the restore dialog must resolve the RestoreReport it got from engine().restore",
            restore.contains("resolveJson(call, $name)"),
        )
        // The legacy re-derive arm is the one remaining caller (stores older builds restored).
        assertEquals(1, count(code, "postRestoreRekey("))
        val call = code.substring(body("fun call(call: PluginCall)"))
        assertTrue(call.contains("engine.postRestoreRekey()"))
    }

    // ---- A locked phone confirms nothing in the plaintext direction ----

    @Test
    fun keyguardBlocksUnlessThePhoneIsKnownToBeUnlocked() {
        assertTrue(keyguardBlocks(true))
        assertTrue("an unreadable keyguard must count as locked", keyguardBlocks(null))
        assertFalse(keyguardBlocks(false))
    }

    @Test
    fun lockedRefusalIsTheDeclinedErrorAndReadsTheKeyguardEachTime() {
        val refuse = code.substring(body("private fun rejectedWhileLocked(call: PluginCall): Boolean"))
        assertTrue(refuse.contains("if (!keyguardBlocksNow()) return false"))
        assertEquals("the refusal rejects exactly once", 1, count(refuse, "call.reject("))
        assertTrue(
            "the refusal must be the typed declined error, the one Cancel gives",
            refuse.contains("call.reject(\"{\\\"type\\\":\\\"declined\\\"}\")"),
        )
        val read = code.substring(body("private fun keyguardBlocksNow(): Boolean"))
        assertTrue(read.contains("Context.KEYGUARD_SERVICE"))
        assertTrue(read.contains("isKeyguardLocked"))
        assertTrue("a failed read must reach keyguardBlocks as null", read.contains("null"))
        assertTrue(read.contains("return keyguardBlocks(locked)"))
    }

    @Test
    fun plaintextConfirmsRefuseALockedPhoneBeforeTheyReadAnything() {
        val signatures =
            listOf(
                "fun downgrade(call: PluginCall)",
                "fun confirmPeerDowngradeAccept(call: PluginCall)",
                "fun callConfirmDowngrade(call: PluginCall)",
                // The roster is computed on another thread, so the dialog asks again.
                "private fun showConfirmDowngradeDialog(",
            )
        for (signature in signatures) {
            val method = code.substring(body(signature))
            val guard = method.indexOf("if (rejectedWhileLocked(call)) return")
            assertTrue("$signature has no keyguard check", guard >= 0)
            // Comments are blanked in `code`, so only code can sit between the brace and the guard.
            assertTrue(
                "$signature must ask the keyguard before anything else",
                method.substring(1, guard).isBlank(),
            )
            assertFalse(
                "$signature: the first check must leave the method, not a listener",
                method.startsWith("if (rejectedWhileLocked(call)) return@", guard),
            )
        }
    }

    @Test
    fun plaintextConfirmButtonsAskTheKeyguardAgainBeforeTheyCommit() {
        // The dialog's method, and the one engine call that moves toward plaintext.
        val dialogs =
            listOf(
                "fun downgrade(call: PluginCall)" to "engine().downgrade(",
                "fun confirmPeerDowngradeAccept(call: PluginCall)" to
                    "engine().confirmPeerDowngrade(conversationId, true)",
                "private fun showConfirmDowngradeDialog(" to "engine().mlsCallMarkDowngradeConfirmed(",
            )
        for ((signature, commit) in dialogs) {
            assertEquals("$commit must appear exactly once in the plugin", 1, count(code, commit))
            val method = code.substring(body(signature))
            val positive = method.indexOf(".setPositiveButton(")
            val negative = method.indexOf(".setNegativeButton(")
            assertTrue("$signature has no confirm button", positive >= 0)
            assertTrue("$signature has no cancel button after it", negative > positive)
            val listener = method.substring(positive, negative)
            val recheck = listener.indexOf("if (rejectedWhileLocked(call)) return@setPositiveButton")
            val dispatch = listener.indexOf("run(call) {")
            val committed = listener.indexOf(commit)
            assertTrue("$signature: the confirm button does not ask the keyguard", recheck >= 0)
            assertTrue("$signature: $commit is outside the confirm button", committed >= 0)
            assertTrue("$signature: the confirm button dispatches nothing", dispatch >= 0)
            assertTrue("$signature: the keyguard must be asked before the dispatch", recheck < dispatch)
            assertTrue("$signature: the commit must come after the keyguard check", recheck < committed)
        }
    }

    @Test
    fun groupPlaintextAckRefusesALockedPhoneBeforeTheCore() {
        val call = code.substring(body("fun call(call: PluginCall)"))
        val arm = call.indexOf("\"e2ee_acknowledge_group_plaintext\" -> {")
        assertTrue("call() has no e2ee_acknowledge_group_plaintext arm", arm >= 0)
        assertEquals(1, count(code, "acknowledgeGroupPlaintext("))
        val core = call.indexOf("engine.acknowledgeGroupPlaintext(", arm)
        assertTrue("the arm never reaches the core", core >= 0)
        val before = call.substring(arm, core)
        assertEquals("only this arm may sit between its label and its core call", 1, count(before, " -> "))
        assertTrue("the arm does not ask the keyguard", before.contains("if (keyguardBlocksNow()) {"))
        assertTrue(
            "a locked phone must be refused with the typed declined error",
            before.contains("throw E2eeException.Failure(\"{\\\"type\\\":\\\"declined\\\"}\")"),
        )
    }

    @Test
    fun clearingACallDowngradeIsNeverKeyguardChecked() {
        // Clearing only forces a fresh confirm. Refusing it would keep a grant alive.
        val call = code.substring(body("fun call(call: PluginCall)"))
        val arm = call.indexOf("\"e2ee_call_clear_downgrade\" -> {")
        assertTrue("call() has no e2ee_call_clear_downgrade arm", arm >= 0)
        val core = call.indexOf("engine.mlsCallClearDowngradeConfirmed(", arm)
        assertTrue("the arm never reaches the core", core >= 0)
        val before = call.substring(arm, core)
        assertEquals(1, count(before, " -> "))
        assertFalse(before.contains("keyguardBlocksNow"))
        assertFalse(before.contains("rejectedWhileLocked"))
    }

    // ---- Protected channel files (S3) ----

    @Test
    fun fileLimitsAreTheChannelCap() {
        val cap = 20 * 1024 * 1024
        assertEquals((cap + 2) / 3 * 4, MAX_PROTECTED_BASE64)
        // AE2A: 12 byte header, 16 byte tag per started 1 MiB chunk
        assertEquals(cap + 12 + 16 * 20, LEGACY_ONE_SHOT_CIPHERTEXT)
        // Phase 4 send side: the fetch ceiling is the AE2A length of the core's
        // 90,000,000-byte one-shot cap (86 started MiB chunks).
        val oneShot = 90_000_000
        assertEquals(oneShot + 12 + 16 * ((oneShot + 1_048_575) / 1_048_576), MAX_PROTECTED_CIPHERTEXT)
        assertEquals(90_001_388, MAX_PROTECTED_CIPHERTEXT)
        assertEquals(64 * 1024, MAX_PROTECTED_ANSWER)
    }

    @Test
    fun aHeldFileBodySerializesAsNothing() {
        assertEquals("", HeldFileBody("QUJD").toString())
        val call = code.substring(body("fun call(call: PluginCall)"))
        val held =
            call.indexOf(
                "if (name == \"e2ee_text_attachment_prepare\" || name == \"e2ee_attachment_prepare\") holdFileBody(call)",
            )
        assertTrue("the file body is not held", held >= 0)
        assertTrue("it must be held before the dispatch", held < call.indexOf("run(call) {"))
        val hold = code.substring(body("private fun holdFileBody(call: PluginCall)"))
        assertTrue(hold.contains("call.data.put(\"plaintextBase64\", HeldFileBody(base64))"))
    }

    @Test
    fun prepareRefusesAnOverlongBodyBeforeItDecodes() {
        val prepare = code.substring(body("private fun textAttachmentPrepare("))
        val limit = prepare.indexOf("if (held.base64.length > MAX_PROTECTED_BASE64) {")
        val decode = prepare.indexOf("Base64.decode(")
        val core = prepare.indexOf("engine.textAttachmentPrepare(")
        assertTrue("no length check", limit >= 0)
        assertTrue("the length must be checked before the decode", limit < decode)
        assertTrue(decode < core)
        assertTrue(
            prepare.substring(limit, decode).contains(
                "throw E2eeException.Failure(\"{\\\"type\\\":\\\"invalid_argument\\\",\\\"field\\\":\\\"plaintext\\\"}\")",
            ),
        )
    }

    @Test
    fun fileTransfersRefuseTheLegacyBridgeAndLeaveThePluginExecutor() {
        val transfers =
            listOf(
                "fun protectedAttachmentUpload(call: PluginCall)" to "protectedUploads",
                "fun protectedAttachmentFetch(call: PluginCall)" to "protectedFetches",
            )
        for ((signature, pool) in transfers) {
            val method = code.substring(body(signature))
            val open = "if (!MessageHandler.usingWebMessageListener) {"
            val guard = method.indexOf(open)
            assertTrue("$signature has no bridge guard", guard >= 0)
            assertTrue("$signature must open with the guard", method.substring(1, guard).isBlank())
            val work = method.indexOf("runTransfer(call, $pool) {")
            assertTrue("$signature does not run on $pool", work > guard)
            val refusal = method.substring(guard, work)
            assertTrue(refusal.contains("call.reject(\"{\\\"type\\\":\\\"unavailable\\\"}\")"))
            assertTrue(Regex("\\breturn\\b").containsMatchIn(refusal))
            assertEquals("$signature opens one connection", 1, count(method, "openAutumn("))
            assertFalse("$signature runs on the call() executor", method.contains("executor"))
            assertFalse(Regex("\\brun\\(call\\)").containsMatchIn(method))
            val fn = code.indexOf(signature)
            val annotation = code.lastIndexOf("@PluginMethod", fn)
            assertTrue(
                "$signature must be a @PluginMethod",
                annotation >= 0 && code.substring(annotation + "@PluginMethod".length, fn).isBlank(),
            )
            assertEquals(1, count(code, "private val $pool: ExecutorService = Executors.newFixedThreadPool(2)"))
            assertEquals("$pool serves one method", 2, count(code, pool))
        }
        assertTrue(code.substring(body("private fun openAutumn(")).contains("instanceFollowRedirects = false"))
    }

    @Test
    fun aTransferChecksItsRequestBeforeItDoesAnything() {
        val opened =
            listOf(
                "fun protectedAttachmentUpload(call: PluginCall)" to "openAutumn(request.url)",
                "fun protectedAttachmentFetch(call: PluginCall)" to "openAutumn(blobUrl)",
            )
        for ((signature, open) in opened) {
            val method = code.substring(body(signature))
            val check = method.indexOf("val request = transferRequest(call, channelId)")
            assertTrue("$signature does not check its request", check >= 0)
            assertTrue("$signature asks the core first", check < method.indexOf("engine()"))
            assertTrue("$signature opens something else", method.indexOf(open) > check)
            assertTrue(method.contains("setRequestProperty(request.authHeader, request.authValue)"))
            assertEquals("$signature sets one header", 1, count(method, "setRequestProperty("))
            for (key in listOf("url", "authHeader", "authValue")) {
                assertFalse("$signature reads $key itself", method.contains("\"$key\""))
            }
        }
        val fetch = code.substring(body("fun protectedAttachmentFetch(call: PluginCall)"))
        assertTrue(Regex("val blobUrl =\\s+protectedBlobUrl\\(request\\.url, target\\)\\s+\\?: throw ").containsMatchIn(fetch))
        val check = code.substring(body("private fun transferRequest(call: PluginCall, channelId: String): TransferRequest"))
        for (rule in
            listOf(
                "!isProtectedBlobsUrl(url, channelId) -> \"url\"",
                "!isProtectedAuthHeader(authHeader) -> \"authHeader\"",
                "!isProtectedAuthValue(authValue) -> \"authValue\"",
                "throw E2eeException.Failure(\"{\\\"type\\\":\\\"invalid_argument\\\"",
            )) {
            assertTrue("missing: $rule", check.contains(rule))
        }
        assertEquals("the request is built in one place", 1, count(check, "TransferRequest(url,"))
        assertEquals(1, count(code, "TransferRequest(url,"))
    }

    @Test
    fun blobsUrlsAreHttpsAndOfTheGivenChannelOnly() {
        val channel = "01CHANNEL"
        val ok =
            listOf(
                "https://app.example.org/media/protected/01CHANNEL/blobs",
                "https://autumn.example.org/protected/01CHANNEL/blobs",
                "https://example.org:8443/a/b-c_d.e/protected/01CHANNEL/blobs",
                "HTTPS://example.org/protected/01CHANNEL/blobs",
                "https://[2001:db8::1]:14704/protected/01CHANNEL/blobs",
                "https://localhost/protected/01CHANNEL/blobs",
            )
        for (url in ok) assertTrue("refused: $url", isProtectedBlobsUrl(url, channel))
        val host = "https://example.org"
        val refused =
            listOf(
                "",
                "http://example.org/protected/01CHANNEL/blobs",
                "file:///protected/01CHANNEL/blobs",
                "jar:https://example.org/protected/01CHANNEL/blobs",
                "http\u017F://example.org/protected/01CHANNEL/blobs",
                "//example.org/protected/01CHANNEL/blobs",
                "https:///protected/01CHANNEL/blobs",
                "https://user@example.org/protected/01CHANNEL/blobs",
                "https://user:pw@example.org/protected/01CHANNEL/blobs",
                "https://example.org\\@evil.example/protected/01CHANNEL/blobs",
                "https://example.org:/protected/01CHANNEL/blobs",
                "https://example.org:123456/protected/01CHANNEL/blobs",
                "https://ex%61mple.org/protected/01CHANNEL/blobs",
                "$host/protected/01OTHER/blobs", // another channel
                "$host/protected/01CHANNEL2/blobs",
                "$host/protected/01channel/blobs",
                "$host/protected//blobs",
                "$host/protected/01CHANNEL/blob",
                "$host/protected/01CHANNEL/blobs/",
                "$host/protected/01CHANNEL/blobs/01BLOB",
                "$host/protected/01CHANNEL/blobs?x=1",
                "$host/protected/01CHANNEL/blobs#x",
                "$host/protected/01CHANNEL/blobs\n",
                " $host/protected/01CHANNEL/blobs",
                "$host/protected/01CHANNEL/blobs/../../../e2ee",
                "$host/e2ee/01CHANNEL",
                "$host/e2ee",
                "$host/Protected/01CHANNEL/blobs",
                "$host/xprotected/01CHANNEL/blobs",
                "$host//protected/01CHANNEL/blobs",
                "$host/./protected/01CHANNEL/blobs",
                "$host/media/../protected/01CHANNEL/blobs",
                "$host/media/%2e%2e/protected/01CHANNEL/blobs",
                "$host/a?b=/protected/01CHANNEL/blobs",
                "$host/a#/protected/01CHANNEL/blobs",
                "$host/a\\b/protected/01CHANNEL/blobs",
                "$host/" + "a".repeat(2048) + "/protected/01CHANNEL/blobs",
            )
        for (url in refused) assertFalse("accepted: $url", isProtectedBlobsUrl(url, channel))
        // The id is part of the rule, whatever the caller gives as the channel.
        for (id in listOf("", "..", "a/b", "a%2Fb", "a_b", "a".repeat(33))) {
            assertFalse("accepted id: $id", isProtectedBlobsUrl("$host/protected/$id/blobs", id))
        }
    }

    @Test
    fun aBlobUrlAddsOnePlainId() {
        val base = "https://example.org/media/protected/01CHANNEL/blobs"
        assertEquals("$base/01BLOB", protectedBlobUrl(base, "01BLOB"))
        for (id in listOf("", ".", "..", "a/b", "a?b", "a#b", "%2e", "a b", "a\n", "\u0661", "a".repeat(33))) {
            assertNull("accepted: $id", protectedBlobUrl(base, id))
        }
    }

    @Test
    fun onlyTheTwoTokenHeadersCanBeSet() {
        assertTrue(isProtectedAuthHeader("X-Session-Token"))
        assertTrue(isProtectedAuthHeader("X-Bot-Token"))
        val names =
            listOf(
                "", "Host", "Cookie", "Content-Length", "Transfer-Encoding", "x-blob-length", "Range",
                "X-Session-Token ", "X-Session-Token\r\nHost", "X-Session-To\u212Aen",
            )
        for (name in names) assertFalse("accepted: $name", isProtectedAuthHeader(name))
        assertTrue(isProtectedAuthValue("aZ0-_~!"))
        assertTrue(isProtectedAuthValue("a".repeat(1024)))
        val values = listOf("", "a b", "a\r\nHost: x", "a\n", "\u0000", "\u007f", "\u00e9", "a".repeat(1025))
        for (value in values) assertFalse(isProtectedAuthValue(value))
    }

    @Test
    fun anUploadAnswerAlwaysSettlesTheCall() {
        // Also when the webview gave the upload up: its 429 must reach the gate there.
        val method = code.substring(body("fun protectedAttachmentUpload(call: PluginCall)"))
        val posted = method.indexOf("val answer = postProtectedBlob(connection, ciphertext)")
        assertTrue("the upload does not run with its own limits", posted >= 0)
        val after = method.substring(posted)
        assertEquals("one answer, one resolve", 1, count(after, "resolveJson("))
        assertFalse(Regex("\\breturn\\b|\\bthrow\\b|call\\.reject").containsMatchIn(after))
        val settle = after.indexOf("resolveJson(")
        val strings = masked.substring(body("fun protectedAttachmentUpload(call: PluginCall)")).substring(posted, posted + settle)
        assertEquals("the resolve is inside no condition", count(strings, "{"), count(strings, "}"))
        assertTrue(after.contains("val body = if (answer.status == 201) null else answer.body"))
        assertTrue(after.contains("\"{\\\"status\\\":\" + answer.status"))
    }

    @Test
    fun preparesWaitForOneThreadAndOnlyAFew() {
        val run = code.substring(body("private fun run(call: PluginCall, body: () -> Unit)"))
        assertTrue(run.contains("val held = call.data.opt(\"plaintextBase64\") as? HeldFileBody"))
        assertTrue(run.contains("val prepares = held != null && held.base64.length <= MAX_PROTECTED_BASE64"))
        assertTrue(run.contains("val pool = if (prepares) protectedPrepares else executor"))
        assertTrue(run.contains("pool.execute {"))
        assertFalse("run() has another way onto a thread", run.contains("executor.execute"))
        val full = run.indexOf("} catch (error: RejectedExecutionException) {")
        assertTrue("a full queue is not answered", full >= 0)
        assertTrue(run.indexOf("call.reject(\"{\\\"type\\\":\\\"attachment_busy\\\"}\")") > full)
        // Only a prepare's own body is ever held.
        assertEquals(2, count(code, "HeldFileBody("))
        assertTrue(
            code.substring(body("private fun holdFileBody(call: PluginCall)")).contains("HeldFileBody(base64)"),
        )
        assertEquals(1, count(code, "holdFileBody(call)\n"))
        assertEquals(1, count(code, "engine.textAttachmentPrepare("))
    }

    private fun pool(name: String): ThreadPoolExecutor {
        val field = Class.forName("com.acutest.app.e2ee.E2eePluginKt").getDeclaredField(name)
        field.isAccessible = true
        return field.get(null) as ThreadPoolExecutor
    }

    @Test
    fun thePoolsHoldWhatTheyAreMeantToHold() {
        val prepares = pool("protectedPrepares")
        assertEquals(1, prepares.corePoolSize)
        assertEquals(1, prepares.maximumPoolSize)
        assertEquals(4, prepares.queue.remainingCapacity())
        for (name in listOf("protectedUploads", "protectedFetches")) {
            assertEquals(2, pool(name).corePoolSize)
            assertEquals(2, pool(name).maximumPoolSize)
        }
        // One per transfer that can run: a cut that blocks delays no other one.
        assertEquals(4, pool("transferWatches").corePoolSize)
    }

    @Test
    fun transferLimitsAreFarAboveASlowLink() {
        // 20 MiB (with its framing) at 1 Mbit/s: the largest file a channel's
        // one-shot route stores (a larger channel file is chunked, and
        // MAX_PROTECTED_CIPHERTEXT is only the fetch buffer's ceiling)
        val slow = LEGACY_ONE_SHOT_CIPHERTEXT * 8L / 1000
        assertTrue(slow in 160_000L..180_000L)
        for (total in listOf(PROTECTED_UPLOAD_TOTAL_MS, PROTECTED_FETCH_TOTAL_MS)) assertTrue(total >= 3 * slow)
        val server = 10 * 60_000L
        assertTrue("the server ends an upload first", PROTECTED_UPLOAD_TOTAL_MS > server)
        val webviewFetch = 11 * 60_000L
        assertTrue("the fetch ends before the webview's wait", PROTECTED_FETCH_TOTAL_MS + 5_000 < webviewFetch)
        val webviewUpload = 22 * 60_000L
        assertTrue(PROTECTED_UPLOAD_TOTAL_MS + 5_000 < webviewUpload)
        assertEquals(120_000L, PROTECTED_WRITE_STALL_MS)
        assertEquals(120_000, PROTECTED_ANSWER_WAIT_MS)
        val limits = TransferLimits(PROTECTED_UPLOAD_TOTAL_MS)
        assertEquals(PROTECTED_WRITE_STALL_MS, limits.stallMs)
        assertEquals(5_000L, limits.tickMs)
        assertEquals(1, count(code, "limits: TransferLimits = TransferLimits(PROTECTED_UPLOAD_TOTAL_MS)"))
        assertEquals(1, count(code, "limits: TransferLimits = TransferLimits(PROTECTED_FETCH_TOTAL_MS)"))
        assertTrue(
            code.substring(body("fun protectedAttachmentUpload(call: PluginCall)"))
                .contains("connection.readTimeout = PROTECTED_ANSWER_WAIT_MS"),
        )
    }

    @Test
    fun anUploadIsAttachedOnlyOn201() {
        val method = code.substring(body("fun protectedAttachmentUpload(call: PluginCall)"))
        val gate = method.indexOf("if (answer.status == 201) {")
        val attach = method.indexOf("engine.textAttachmentAttach(")
        assertTrue(gate >= 0)
        assertTrue(gate < attach)
        assertEquals(1, count(code, "textAttachmentAttach("))
        assertEquals(1, count(code, "textAttachmentCiphertext("))
    }

    @Test
    fun nothingInTheE2eePluginLogs() {
        val web = lex(read(WEB_CLIENT_REL), blankStrings = true)
        for (text in listOf(masked, web)) {
            assertFalse(Regex("\\b(Log|Logger|Timber)\\s*\\.|\\bprintln?\\(|printStackTrace").containsMatchIn(text))
        }
    }

    @Test
    fun channelRenderUrlsAreExact() {
        val ok = channelAttachmentPath("/_e2ee-att/c/01CHANNEL/01MESSAGE/4")
        assertNotNull(ok)
        assertEquals("01CHANNEL", ok!!.channelId)
        assertEquals("01MESSAGE", ok.messageId)
        assertEquals(4u, ok.idx)
        val id = "A".repeat(32)
        assertNotNull(channelAttachmentPath("/_e2ee-att/c/$id/$id/0"))
        assertEquals(4294967295u, channelAttachmentPath("/_e2ee-att/c/a/b/4294967295")!!.idx)
        val refused =
            listOf(
                null,
                "",
                "/_e2ee-att/01MESSAGE/0", // a DM url
                "/_e2ee-att/c/0",
                "/_e2ee-att/c/a/b", // too few
                "/_e2ee-att/c/a/b/0/1", // too many
                "/_e2ee-att/c/a/b/0/",
                "/_e2ee-att//c/a/b/0",
                "/_e2ee-att/c//a/b/0",
                "//_e2ee-att/c/a/b/0",
                "/x/_e2ee-att/c/a/b/0",
                "/_e2ee-att/C/a/b/0",
                "/_e2ee-att/d/a/b/0",
                "/_e2ee-att/%63/a/b/0",
                "/_e2ee-att/c/%61/b/0",
                "/_e2ee-att/c/a%2Fb/m/0",
                "/_e2ee-att/c/../b/0",
                "/_e2ee-att/c/a_b/m/0",
                "/_e2ee-att/c/a-b/m/0",
                "/_e2ee-att/c/\u0661/m/0",
                "/_e2ee-att/c/a/m/\u0661",
                "/_e2ee-att/c/${"A".repeat(33)}/m/0",
                "/_e2ee-att/c/a/${"A".repeat(33)}/0",
                "/_e2ee-att/c/a/m/",
                "/_e2ee-att/c/a/m/+1",
                "/_e2ee-att/c/a/m/-1",
                "/_e2ee-att/c/a/m/00",
                "/_e2ee-att/c/a/m/01",
                "/_e2ee-att/c/a/m/0x1",
                "/_e2ee-att/c/a/m/1e1",
                "/_e2ee-att/c/a/m/4294967296",
                "/_e2ee-att/c/a/m/0\n",
            )
        for (path in refused) assertNull("accepted: $path", channelAttachmentPath(path))
    }

    @Test
    fun theInterceptorServesSubresourcesOnlyAndTheSegmentCountDecides() {
        val web = lex(read(WEB_CLIENT_REL), blankStrings = false)
        val main = web.indexOf("if (request.isForMainFrame) return notFound()")
        val serve = web.indexOf("return serve(url.pathSegments, url.encodedPath)")
        assertTrue("the main-frame refusal is gone", main >= 0)
        assertTrue("nothing is served before the main-frame refusal", main < serve)
        assertEquals("serve( has one caller", 2, count(web, "serve("))
        assertEquals(1, count(web, "openAttachmentForRender("))
        assertEquals(1, count(web, "textAttachmentOpenForRender("))
        val dm = web.indexOf("3 -> {")
        val channel = web.indexOf("5 -> {")
        val other = web.indexOf("else -> return notFound()")
        assertTrue(web.contains("when (segments.size) {"))
        assertTrue(dm in (serve + 1) until channel && channel < other)
        assertTrue(web.indexOf("openAttachmentForRender(segments[1], idx)") in dm until channel)
        assertTrue(
            web.indexOf("textAttachmentOpenForRender(path.channelId, path.messageId, path.idx)") in
                channel until other,
        )
        assertEquals(1, count(web, "responseHeaders ="))
    }

    // ---- Protected channel files: the transfers themselves ----

    /** One-shot HTTP server: answers one request with [answer], keeps what it read. */
    private class OneShot(val answer: ByteArray) : AutoCloseable {
        private val socket = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        private val seen = ByteArrayOutputStream()
        private val worker =
            thread(isDaemon = true) {
                try {
                    socket.accept().use { peer ->
                        peer.soTimeout = 5_000
                        val input = peer.getInputStream()
                        while (!complete()) {
                            val buffer = ByteArray(8192)
                            val read = input.read(buffer)
                            if (read < 0) break
                            seen.write(buffer, 0, read)
                        }
                        peer.getOutputStream().apply {
                            write(answer)
                            flush()
                        }
                    }
                } catch (error: java.io.IOException) {
                    // the test judges what the client saw
                }
            }

        private fun complete(): Boolean {
            val text = seen.toString("ISO-8859-1")
            val end = text.indexOf("\r\n\r\n")
            if (end < 0) return false
            val length =
                Regex("(?i)\r\ncontent-length: (\\d+)").find(text.substring(0, end))
                    ?.groupValues?.get(1)?.toInt() ?: 0
            return text.length >= end + 4 + length
        }

        fun connection(): HttpURLConnection {
            val url = URL("http://127.0.0.1:" + socket.localPort + "/protected/c/blobs")
            return (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = 5_000
                readTimeout = 5_000
            }
        }

        fun request(): String {
            worker.join(5_000)
            return seen.toString("ISO-8859-1")
        }

        override fun close() = socket.close()
    }

    private fun http(status: String, body: String, headers: String = ""): ByteArray =
        (
            "HTTP/1.1 $status\r\nConnection: close\r\nContent-Length: ${body.length}\r\n" +
                "$headers\r\n$body"
        ).toByteArray(Charsets.ISO_8859_1)

    @Test
    fun readWithinKeepsExactlyTheLimitAndNeverMore() {
        val ten = ByteArray(10) { it.toByte() }
        assertArrayEquals(ten, readWithin(ByteArrayInputStream(ten), 10))
        assertArrayEquals(ten, readWithin(ByteArrayInputStream(ten), 11))
        assertNull(readWithin(ByteArrayInputStream(ten), 9))
        assertNull(readWithin(ByteArrayInputStream(ten), 0))
        assertArrayEquals(ByteArray(0), readWithin(ByteArrayInputStream(ByteArray(0)), 0))
        var served = 0
        val endless =
            object : InputStream() {
                override fun read(): Int {
                    served++
                    return 1
                }
            }
        assertNull(readWithin(endless, 1000))
        assertEquals("one byte past the limit is enough to refuse", 1001, served)
        // One byte per read, so it is asked between them.
        val slow =
            object : InputStream() {
                override fun read(): Int = 1

                override fun read(buffer: ByteArray, offset: Int, length: Int): Int = 1
            }
        var asked = 0
        try {
            readWithin(slow, 1000) { ++asked > 7 }
            fail("a read that is told to stop goes on")
        } catch (error: java.io.IOException) {
            assertEquals(8, asked)
        }
        assertEquals("every body read can be stopped", 2, count(code, "{ watch.isCut } }"))
        assertEquals(2, count(code, "readWithin(it, "))
    }

    @Test
    fun anUploadIsOnePartWithItsLength() {
        val bytes = ByteArray(70_000) { (it % 251).toByte() }
        OneShot(http("201 Created", "{\"id\":\"abc\"}")).use { server ->
            val answer = postProtectedBlob(server.connection(), bytes)
            assertEquals(201, answer.status)
            assertEquals("{\"id\":\"abc\"}", answer.body)
            val request = server.request()
            val head = request.substringBefore("\r\n\r\n")
            assertTrue(head.startsWith("POST /protected/c/blobs HTTP/1.1"))
            assertTrue(Regex("(?i)\r\nx-blob-length: 70000(\r\n|$)").containsMatchIn(head))
            assertFalse(Regex("(?i)transfer-encoding").containsMatchIn(head))
            val boundary = Regex("boundary=(\\S+)").find(head)!!.groupValues[1]
            val want =
                "--$boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"blob\"\r\n" +
                    "Content-Type: application/octet-stream\r\n\r\n" +
                    String(bytes, Charsets.ISO_8859_1) + "\r\n--$boundary--\r\n"
            assertEquals(want, request.substringAfter("\r\n\r\n"))
        }
    }

    @Test
    fun aRefusedUploadAnswersItsStatusAndText() {
        val text = "{\"type\":\"TooManyRequests\",\"retry_after\":9}"
        OneShot(http("429 Too Many Requests", text)).use { server ->
            val answer = postProtectedBlob(server.connection(), ByteArray(3))
            assertEquals(429, answer.status)
            assertEquals(text, answer.body)
        }
        OneShot(http("500 Oops", "x".repeat(MAX_PROTECTED_ANSWER))).use { server ->
            val answer = postProtectedBlob(server.connection(), ByteArray(3))
            assertEquals(500, answer.status)
            assertEquals(MAX_PROTECTED_ANSWER, answer.body!!.length)
        }
        OneShot(http("500 Oops", "x".repeat(MAX_PROTECTED_ANSWER + 1))).use { server ->
            val answer = postProtectedBlob(server.connection(), ByteArray(3))
            assertEquals(500, answer.status)
            assertNull("an answer over the limit is not handed on", answer.body)
        }
    }

    @Test
    fun noAnswerIsStatusZeroAndNeverThrows() {
        OneShot(ByteArray(0)).use { server ->
            assertEquals(0, postProtectedBlob(server.connection(), ByteArray(3)).status)
        }
        OneShot(ByteArray(0)).use { server ->
            assertEquals(0, getProtectedBlob(server.connection(), 10).status)
        }
        // A 201 whose body breaks is a lost answer, not an answer without an id.
        OneShot("HTTP/1.1 201 Created\r\nContent-Length: 50\r\n\r\n{\"id\"".toByteArray()).use { server ->
            assertEquals(0, postProtectedBlob(server.connection(), ByteArray(3)).status)
        }
        val refused = OneShot(ByteArray(0))
        refused.close()
        assertEquals(0, getProtectedBlob(refused.connection(), 10).status)
    }

    @Test
    fun aFetchKeepsAtMostTheExpectedLength() {
        OneShot(http("200 OK", "0123456789")).use { server ->
            val answer = getProtectedBlob(server.connection(), 10)
            assertEquals(200, answer.status)
            assertEquals("0123456789", String(answer.bytes!!))
            val head = server.request()
            assertTrue(head.startsWith("GET /protected/c/blobs HTTP/1.1"))
            assertFalse(Regex("(?i)\r\nrange:").containsMatchIn(head))
        }
        // Shorter: the core refuses and counts it.
        OneShot(http("200 OK", "0123")).use { server ->
            assertEquals("0123", String(getProtectedBlob(server.connection(), 10).bytes!!))
        }
        // Longer by Content-Length.
        OneShot(http("200 OK", "0123456789A")).use { server ->
            val answer = getProtectedBlob(server.connection(), 10)
            assertEquals(200, answer.status)
            assertNull(answer.bytes)
        }
        // Longer with no length given.
        OneShot("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n0123456789A".toByteArray()).use { server ->
            val answer = getProtectedBlob(server.connection(), 10)
            assertEquals(200, answer.status)
            assertNull(answer.bytes)
        }
        // Broken in the middle.
        OneShot("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n01234".toByteArray()).use { server ->
            val answer = getProtectedBlob(server.connection(), 10)
            assertEquals(0, answer.status)
            assertNull(answer.bytes)
        }
        for (status in listOf("404 Not Found", "410 Gone", "429 Slow", "503 Busy")) {
            OneShot(http(status, "{}")).use { server ->
                val answer = getProtectedBlob(server.connection(), 10)
                assertEquals(status.take(3).toInt(), answer.status)
                assertEquals("{}", answer.body)
                assertNull(answer.bytes)
            }
        }
    }

    // ---- Protected channel files: the time limits ----

    /** Accepts one connection and gives it to [serve]; everything closes with it. */
    private class Peer(serve: (Socket) -> Unit) : AutoCloseable {
        private val socket = ServerSocket(0, 1, InetAddress.getLoopbackAddress())

        @Volatile private var peer: Socket? = null

        init {
            thread(isDaemon = true) {
                try {
                    socket.accept().use {
                        peer = it
                        serve(it)
                    }
                } catch (error: java.io.IOException) {
                    // the test judges what the client saw
                }
            }
        }

        /** The read timeout is far above what a test may take: only a cut ends it in time. */
        fun connection(): HttpURLConnection =
            (URL("http://127.0.0.1:" + socket.localPort + "/protected/c/blobs").openConnection() as HttpURLConnection)
                .apply {
                    connectTimeout = 5_000
                    readTimeout = 30_000
                }

        override fun close() {
            peer?.close()
            socket.close()
        }
    }

    /** Reads a request head and [body] bytes after it. */
    private fun take(peer: Socket, body: Int) {
        val input = peer.getInputStream()
        var last = 0
        while (last != 0x0D0A0D0A) last = (last shl 8) or input.read().also { if (it < 0) throw java.io.EOFException() }
        var left = body
        val buffer = ByteArray(8192)
        while (left > 0) {
            val read = input.read(buffer, 0, minOf(left, buffer.size))
            if (read < 0) throw java.io.EOFException()
            left -= read
        }
    }

    /**
     * One byte every 20 ms, for ever. The heads say `Connection: close`: the JDK's keep-alive body
     * drains itself under a lock when it is closed, so the client would wait for the server.
     */
    private fun trickle(peer: Socket, head: String) {
        val out = peer.getOutputStream()
        out.write(head.toByteArray())
        out.flush()
        while (true) {
            out.write('x'.code)
            out.flush()
            Thread.sleep(20)
        }
    }

    /** Runs [work] and fails unless it is over in [ms]; a hang fails too. */
    private fun within(ms: Long, work: () -> ProtectedAnswer): ProtectedAnswer {
        var answer: ProtectedAnswer? = null
        val worker = thread(isDaemon = true) { answer = work() }
        worker.join(ms)
        return answer ?: throw AssertionError("not over after $ms ms")
    }

    private val never = 600_000L

    @Test
    fun aTricklingFetchIsCutAtItsTotal() {
        val heads =
            listOf(
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 1000000\r\n\r\n",
                // With no length a cut could look like the end of the body.
                "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n",
            )
        for (head in heads) {
            Peer {
                take(it, 0)
                trickle(it, head)
            }.use { server ->
                val from = System.nanoTime()
                val answer =
                    within(5_000) {
                        getProtectedBlob(server.connection(), 1_000_000, TransferLimits(400, never, 50))
                    }
                assertEquals("a cut body is never an answer", 0, answer.status)
                assertNull(answer.bytes)
                assertTrue("cut before its time", System.nanoTime() - from >= 390_000_000L)
            }
        }
    }

    @Test
    fun aTricklingUploadAnswerIsCutAndA429Kept() {
        val limits = TransferLimits(400, never, 50)
        Peer {
            take(it, 3)
            trickle(it, "HTTP/1.1 ")
        }.use { server ->
            assertEquals(0, within(5_000) { postProtectedBlob(server.connection(), ByteArray(3), limits) }.status)
        }
        Peer {
            take(it, 3)
            trickle(it, "HTTP/1.1 201 Created\r\nConnection: close\r\nContent-Length: 60000\r\n\r\n")
        }.use { server ->
            assertEquals(0, within(5_000) { postProtectedBlob(server.connection(), ByteArray(3), limits) }.status)
        }
        Peer {
            take(it, 3)
            trickle(it, "HTTP/1.1 429 Slow\r\nConnection: close\r\nContent-Length: 60000\r\n\r\n")
        }.use { server ->
            val answer = within(5_000) { postProtectedBlob(server.connection(), ByteArray(3), limits) }
            assertEquals("the webview's gate must still hear of it", 429, answer.status)
            assertNull(answer.body)
        }
    }

    /** A connection that stands still until it is cut. Its body then just ends; its write fails. */
    private class Still : HttpURLConnection(URL("http://127.0.0.1/protected/c/blobs")) {
        private val cut = CountDownLatch(1)
        var answersAsked = 0

        private fun standStill() {
            if (!cut.await(20, TimeUnit.SECONDS)) throw java.io.IOException("never cut")
        }

        override fun connect() = Unit

        override fun usingProxy() = false

        override fun disconnect() = cut.countDown()

        override fun getResponseCode(): Int {
            answersAsked++
            return if (requestMethod == "POST") 429 else 200
        }

        override fun getContentLengthLong(): Long = -1

        override fun getErrorStream(): InputStream? = null

        override fun getInputStream(): InputStream =
            object : InputStream() {
                override fun read(): Int {
                    standStill()
                    return -1
                }
            }

        override fun getOutputStream(): OutputStream =
            object : OutputStream() {
                override fun write(b: Int) {
                    standStill()
                    throw java.io.IOException("closed")
                }
            }
    }

    @Test
    fun whatLooksLikeAnAnswerAfterACutIsNone() {
        val body = within(5_000) { getProtectedBlob(Still(), 10, TransferLimits(200, never, 50)) }
        assertEquals("a body that ended because it was cut", 0, body.status)
        assertNull(body.bytes)
        val upload = Still()
        assertEquals(0, within(5_000) { postProtectedBlob(upload, ByteArray(3), TransferLimits(never, 200, 50)) }.status)
        assertEquals("a cut upload is not asked for an answer (it could connect again)", 0, upload.answersAsked)
    }

    @Test
    fun anUploadNobodyReadsIsCut() {
        val bytes = ByteArray(LEGACY_ONE_SHOT_CIPHERTEXT)
        val reads: (Socket) -> Unit = { Thread.sleep(20_000) }
        Peer(reads).use { server ->
            val answer = within(5_000) { postProtectedBlob(server.connection(), bytes, TransferLimits(never, 400, 50)) }
            assertEquals("the stall limit", 0, answer.status)
        }
        Peer(reads).use { server ->
            val answer = within(5_000) { postProtectedBlob(server.connection(), bytes, TransferLimits(400, never, 50)) }
            assertEquals("the total", 0, answer.status)
        }
    }

    @Test
    fun anUploadThatMovesIsNotStalled() {
        val bytes = ByteArray(16 * 1024 * 1024)
        val from = System.nanoTime()
        Peer { peer ->
            peer.receiveBufferSize = 64 * 1024
            val input = peer.getInputStream()
            val buffer = ByteArray(256 * 1024)
            var total = 0
            while (total < bytes.size) {
                val read = input.read(buffer)
                if (read < 0) break
                total += read
                Thread.sleep(if (read < 64 * 1024) 1 else 20)
            }
            // The stall limit is over while the answer is waited for.
            Thread.sleep(1_500)
            peer.getOutputStream().write(http("201 Created", "{\"id\":\"abc\"}"))
        }.use { server ->
            val answer = within(30_000) { postProtectedBlob(server.connection(), bytes, TransferLimits(never, 1_000, 50)) }
            assertEquals(201, answer.status)
            assertEquals("{\"id\":\"abc\"}", answer.body)
        }
        assertTrue("it has to take longer than the stall limit", System.nanoTime() - from >= 1_500_000_000L)
    }

    @Test
    fun aFinishedTransferLeavesNoWatchBehind() {
        OneShot(http("200 OK", "0123456789")).use { server ->
            assertEquals(200, getProtectedBlob(server.connection(), 10, TransferLimits(never, never, 50)).status)
        }
        val refused = OneShot(ByteArray(0))
        refused.close()
        assertEquals(0, getProtectedBlob(refused.connection(), 10, TransferLimits(never, never, 50)).status)
        var left = 1
        for (attempt in 1..50) {
            left = pool("transferWatches").queue.size
            if (left == 0) break
            Thread.sleep(20)
        }
        assertEquals("a tick of a finished transfer is still queued", 0, left)
    }

    // ---- Phase 4 send side: large sends ----

    /** Each large-send method and the one runner it must use. Typed by hand. */
    private val largeSendMethods =
        listOf(
            "attachmentStreamBegin" to "runBounded(call, largeSends) {",
            "attachmentStreamPush" to "runBounded(call, largeSends) {",
            "attachmentStreamFinish" to "runBounded(call, largeSends) {",
            "attachmentStreamAbort" to "runBounded(call, largeSends) {",
            "textAttachmentStreamBegin" to "runBounded(call, largeSends) {",
            "textAttachmentStreamPush" to "runBounded(call, largeSends) {",
            "textAttachmentStreamFinish" to "runBounded(call, largeSends) {",
            "textAttachmentStreamAbort" to "runBounded(call, largeSends) {",
            "attachmentUploadLarge" to "runBounded(call, engineUploads) {",
            "textAttachmentUploadLarge" to "runBounded(call, engineUploads) {",
            "attachmentUploadCancel" to "run(call) {",
            "attachmentUploadDiscard" to "runTransfer(call, uploadUpkeep) {",
            "attachmentUploadLimits" to "runTransfer(call, uploadUpkeep) {",
            "attachmentOwedFlush" to "runTransfer(call, uploadUpkeep) {",
            "attachmentUploadsPending" to "run(call) {",
            "attachmentSendCheck" to "run(call) {",
            "attachmentSendPrecheck" to "run(call) {",
        )

    /** What the core answers for a refused [field]. */
    private fun refusal(field: String) = "{\"type\":\"invalid_argument\",\"field\":\"$field\"}"

    /** The core's refusal [block] throws, or a failure naming [what]. */
    private fun refused(what: String, block: () -> Unit): E2eeException {
        try {
            block()
        } catch (error: E2eeException) {
            return error
        }
        throw AssertionError("$what was not refused")
    }

    /**
     * By calling the reader: a push's base64 is measured BEFORE it is decoded. On the host JVM
     * `android.util.Base64.decode` is the android.jar stub, which throws a plain RuntimeException
     * when reached: so a string one character over the limit must come back as the core's
     * refusal (the decode never ran), and one at the limit must reach the decode.
     */
    @Test
    fun aPushIsMeasuredBeforeItIsDecoded() {
        assertEquals("4 x ceil(1 MiB / 3)", 4 * ((1_048_576 + 2) / 3), MAX_PUSH_BASE64)
        val over = JSObject()
        over.put("plaintextBase64", "A".repeat(MAX_PUSH_BASE64 + 1))
        assertEquals(refusal("plaintextBase64"), refused("an overlong push") { pushBodyArg(over) }.message)
        for (bad in listOf<Any?>(null, 5, true, JSObject())) {
            val data = JSObject()
            if (bad != null) data.put("plaintextBase64", bad)
            assertEquals(refusal("plaintextBase64"), refused("plaintextBase64 = $bad") { pushBodyArg(data) }.message)
        }
        val atLimit = JSObject()
        atLimit.put("plaintextBase64", "A".repeat(MAX_PUSH_BASE64))
        try {
            pushBodyArg(atLimit)
            fail("the host JVM's Base64 stub answered")
        } catch (error: E2eeException) {
            fail("a push at the limit was refused before its decode: ${error.message}")
        } catch (error: RuntimeException) {
            assertTrue("not the android.jar stub: ${error.message}", error.message.orEmpty().contains("not mocked"))
        }
        // Both push methods read their bytes through the reader only.
        val reader = code.substring(body("internal fun pushBodyArg(data: JSObject): ByteArray"))
        assertTrue(reader.indexOf("base64.length > MAX_PUSH_BASE64") in 0 until reader.indexOf("Base64.decode("))
        for (name in listOf("attachmentStreamPush", "textAttachmentStreamPush")) {
            val method = code.substring(body("fun $name(call: PluginCall)"))
            assertEquals(name, 1, count(method, "val bytes = pushBodyArg(call.data)"))
            assertFalse(name, method.contains("Base64"))
            assertTrue("$name keeps the decoded bytes", Regex("\\} finally \\{\\s+bytes\\.fill\\(0\\)").containsMatchIn(method))
        }
    }

    @Test
    fun theDmPrepareIsMeasuredBeforeItIsDecodedAndWaitsForThePreparePool() {
        val prepare = code.substring(body("private fun attachmentPrepare(engine: E2eeEngine, call: PluginCall): String"))
        val limit = prepare.indexOf("if (held.base64.length > MAX_PROTECTED_BASE64) {")
        val decode = prepare.indexOf("Base64.decode(")
        assertTrue("no length check", limit >= 0)
        assertTrue("the length must be checked before the decode", limit < decode)
        assertTrue(decode < prepare.indexOf("engine.attachmentPrepare("))
        assertTrue(prepare.contains("call.data.remove(\"plaintextBase64\") as? HeldFileBody"))
        // The arm hands the held body to the helper; nothing else decodes a DM prepare.
        assertTrue(arm("e2ee_attachment_prepare").contains("resolveJson(call, attachmentPrepare(engine, call))"))
        assertFalse(arm("e2ee_attachment_prepare").contains("Base64"))
        assertEquals("the two prepares and the push decode", 3, count(code, "Base64.decode("))
    }

    /**
     * By calling the reader on Capacitor's own argument object: a size or offset is a JSON integer
     * from 0 to Long.MAX_VALUE, as the core's u64; 5 GB and offsets past 4 GiB pass whole.
     */
    @Test
    fun byteCountsAreNonNegativeJsonIntegersOnly() {
        val data =
            JSObject(
                "{\"zero\":0,\"small\":7,\"five\":5000000000,\"top\":9223372036854775807," +
                    "\"neg\":-1,\"negBig\":-5000000000,\"frac\":1.5,\"whole\":2.0,\"word\":\"5\"," +
                    "\"yes\":true,\"nil\":null,\"over\":9223372036854775808,\"list\":[1],\"object\":{}}",
            )
        val call = PluginCall(null, "E2ee", "1", "attachmentStreamBegin", data)
        assertEquals(0UL, byteCountArg(call.data, "zero"))
        assertEquals(7UL, byteCountArg(call.data, "small"))
        assertEquals(5_000_000_000UL, byteCountArg(call.data, "five"))
        assertEquals(Long.MAX_VALUE.toULong(), byteCountArg(call.data, "top"))
        for (key in listOf("neg", "negBig", "frac", "whole", "word", "yes", "nil", "over", "list", "object", "absent")) {
            assertEquals(key, refusal(key), refused(key) { byteCountArg(call.data, key) }.message)
        }
        val sizes = JSObject("{\"ok\":[0,25000000,5000000000],\"one\":[1,-1],\"mixed\":[1,\"2\"],\"flat\":5}")
        assertEquals(listOf(0UL, 25_000_000UL, 5_000_000_000UL), byteCountsArg(sizes, "ok"))
        for (key in listOf("one", "mixed", "flat", "absent")) {
            assertEquals(key, refusal(key), refused(key) { byteCountsArg(sizes, key) }.message)
        }
        // Every size and offset of the large sends goes through the readers.
        for ((name, _) in largeSendMethods) {
            val method = code.substring(body("fun $name(call: PluginCall)"))
            for (key in listOf("total", "offset", "sizes")) {
                if (!method.contains("\"$key\"")) continue
                val reader = if (key == "sizes") "byteCountsArg(call.data, \"$key\")" else "byteCountArg(call.data, \"$key\")"
                assertEquals("$name reads $key", 1, count(method, "\"$key\""))
                assertTrue("$name reads $key through its reader", method.contains(reader))
            }
        }
    }

    /**
     * The real process-wide pools: one thread each, a short bounded queue, and a full queue
     * refused at once (`transfer_busy`) instead of growing or blocking the plugin thread.
     */
    @Test
    fun aFullLargeSendQueueIsRefusedBusy() {
        assertEquals("{\"type\":\"transfer_busy\"}", TRANSFER_BUSY)
        for ((name, queue) in listOf("largeSends" to LARGE_SEND_QUEUE, "engineUploads" to ENGINE_UPLOAD_QUEUE)) {
            val p = pool(name)
            assertEquals(name, 1, p.corePoolSize)
            assertEquals(name, 1, p.maximumPoolSize)
            assertEquals(name, queue, p.queue.size + p.queue.remainingCapacity())
        }
        assertEquals(4, LARGE_SEND_QUEUE)
        assertEquals(2, ENGINE_UPLOAD_QUEUE)
        assertEquals(2, pool("uploadUpkeep").maximumPoolSize)

        val sends = pool("largeSends")
        val hold = CountDownLatch(1)
        val started = CountDownLatch(1)
        val ran = java.util.concurrent.atomic.AtomicInteger(0)
        assertTrue(executeOrRefuse(sends, Runnable { started.countDown(); hold.await() }))
        assertTrue("the worker never started", started.await(5, TimeUnit.SECONDS))
        try {
            repeat(LARGE_SEND_QUEUE) { assertTrue("queued $it", executeOrRefuse(sends, Runnable { ran.incrementAndGet() })) }
            assertFalse("a full queue took one more", executeOrRefuse(sends, Runnable { ran.incrementAndGet() }))
        } finally {
            hold.countDown()
        }
        for (attempt in 1..250) {
            if (ran.get() == LARGE_SEND_QUEUE) break
            Thread.sleep(20)
        }
        assertEquals("the queued ones run, the refused one never", LARGE_SEND_QUEUE, ran.get())

        val bounded = code.substring(body("private fun runBounded(call: PluginCall, pool: ExecutorService, body: () -> Unit)"))
        assertTrue(bounded.contains("if (!executeOrRefuse(pool, task)) call.reject(TRANSFER_BUSY)"))
        assertEquals("largeSends serves the eight stream steps only", 9, count(code, "largeSends"))
        assertEquals("engineUploads serves the two uploads only", 3, count(code, "engineUploads"))
    }

    /** An upload asks for the direct store transport exactly when the page does, like a download. */
    @Test
    fun uploadsReadAllowDirectOnlyThroughItsReader() {
        assertEquals("the literal appears only in the reader", 1, count(code, "\"allowDirect\""))
        for (name in listOf("attachmentUploadLarge", "textAttachmentUploadLarge")) {
            val method = code.substring(body("fun $name(call: PluginCall)"))
            assertPassesThePagesAllowDirect(name, method)
            assertEquals("$name reads nothing else raw", 1, count(method, "call.data"))
            assertEquals("$name reports progress", 1, count(method, "progress = AttachmentProgressRelay(),"))
        }
    }

    @Test
    fun largeSendsArePluginMethodsOffTheMainThread() {
        val methods = Regex("@PluginMethod\\s+fun\\s+([A-Za-z0-9_]+)\\s*\\(").findAll(code).map { it.groupValues[1] }.toSet()
        val guard = "if (!MessageHandler.usingWebMessageListener) {"
        for ((name, runner) in largeSendMethods) {
            assertTrue("$name is not a @PluginMethod", name in methods)
            val method = code.substring(body("fun $name(call: PluginCall)"))
            assertEquals("$name runs on $runner", 1, count(method, runner))
            val before = method.substring(0, method.indexOf(runner))
            assertFalse("$name works before it leaves the plugin thread", Regex("engine\\(\\)|requireString|call\\.data").containsMatchIn(before))
            if (name.startsWith("text")) {
                val at = method.indexOf(guard)
                assertTrue("$name does not open with the legacy-bridge refusal", at >= 0 && method.substring(1, at).isBlank())
            }
            assertFalse("$name blocks main", Regex("runOnUiThread|executeOnMainThread").containsMatchIn(method))
        }
        // No generic arm for any of them.
        val call = code.substring(body("fun call(call: PluginCall)"))
        for (command in listOf("stream_begin", "stream_push", "stream_finish", "stream_abort", "attachment_upload\"",
            "upload_cancel", "upload_discard", "upload_limits", "owed_flush", "uploads_pending", "send_check", "send_precheck")) {
            assertFalse("call() names $command", call.contains(command))
        }
        // A channel file's discard is refused on the legacy bridge before the core is asked.
        val discard = code.substring(body("fun attachmentUploadDiscard(call: PluginCall)"))
        val refusal = discard.indexOf("if (channelId != null && !MessageHandler.usingWebMessageListener) {")
        assertTrue(refusal in 0 until discard.indexOf("engine()"))
    }

    /**
     * By calling it: a fetch body with a declared length is read into one buffer of exactly that
     * length; a longer body, or a declared length above the bound, is the core's `oversized`
     * refusal, and one that ends early is a network failure (the row stays pending).
     */
    @Test
    fun aBoundedReadAllocatesTheDeclaredLengthOnce() {
        val oversized = "{\"type\":\"attachment_unavailable\",\"state\":\"oversized\"}"
        val bytes = ByteArray(1000) { it.toByte() }
        assertArrayEquals(bytes, readBounded(ByteArrayInputStream(bytes), 1000, 1000))
        assertArrayEquals(bytes, readBounded(ByteArrayInputStream(bytes), 5000))
        assertArrayEquals(ByteArray(0), readBounded(ByteArrayInputStream(ByteArray(0)), 10, 0))
        val untouched =
            object : InputStream() {
                override fun read(): Int = throw AssertionError("read before the length was checked")
            }
        assertEquals(oversized, refused("a declared length over the bound") { readBounded(untouched, 999, 1000) }.message)
        assertEquals(oversized, refused("a body longer than declared") { readBounded(ByteArrayInputStream(bytes), 5000, 999) }.message)
        assertEquals(oversized, refused("an undeclared body over the bound") { readBounded(ByteArrayInputStream(bytes), 999) }.message)
        try {
            readBounded(ByteArrayInputStream(bytes), 5000, 1001)
            fail("a body shorter than declared was taken")
        } catch (error: java.io.IOException) {
            // the network failure the fetch turns into `pending`
        }
        val ceiling = Class.forName("com.acutest.app.e2ee.E2eePluginKt").getDeclaredField("MAX_ATTACHMENT_CIPHERTEXT")
        ceiling.isAccessible = true
        assertEquals("the DM one-shot fetch ceiling", 90_001_388L, ceiling.get(null))
        val fetch = code.substring(body("fun attachmentFetch(call: PluginCall)"))
        val store =
            code.substring(
                body("private fun storeOneShotBody(localId: String, connection: HttpURLConnection, length: Long): String"),
            )
        assertTrue(store.contains("readBounded(it, MAX_ATTACHMENT_CIPHERTEXT, length)"))
        assertEquals("the body is read once, by the answer's own length", 1, count(code, "readBounded(it, MAX_ATTACHMENT_CIPHERTEXT"))
        assertTrue(fetch.contains("val length = connection.contentLengthLong"))
        // The body read goes through readOneShotBody only (large ones one at a time).
        assertEquals(1, count(fetch, "readOneShotBody("))
        assertEquals(1, count(fetch, "storeOneShotBody(localId, connection, length)"))
        assertEquals(1, count(code, "storeOneShotBody(localId, connection, length)"))
        assertEquals("the fetch reads no body itself", 0, count(fetch, "connection.inputStream"))
        // At most 2 one-shot fetches run at once, whatever the page asks for (a body above
        // 20 MiB is read on its own single thread: largeOneShotBodiesAreReadOneAtATime).
        assertEquals(1, count(fetch, "runTransfer(call, oneShotFetches) {"))
        assertFalse(Regex("\\brun\\(call\\)").containsMatchIn(fetch))
        assertEquals(2, pool("oneShotFetches").maximumPoolSize)
        assertEquals("oneShotFetches serves the one-shot fetch only", 2, count(code, "oneShotFetches"))
        val reader = code.substring(body("internal fun readBounded(input: InputStream, max: Long, length: Long = -1L): ByteArray"))
        assertTrue("the declared length is allocated once", reader.contains("val buffer = ByteArray(length.toInt())"))
        // The whole-buffer DM upload stays at the legacy cap, checked before anything is opened.
        val upload = code.substring(body("fun attachmentUpload(call: PluginCall)"))
        val cap = upload.indexOf("if (ciphertext.size > LEGACY_ONE_SHOT_CIPHERTEXT) {")
        assertTrue(cap in 0 until upload.indexOf("openAutumn("))
    }

    /**
     * On the real process-wide pools: a one-shot body read that may be above 20 MiB (or declares
     * no length) is handed to its own single thread, so two never overlap and the fetch thread is
     * free at once; one of 20 MiB or less is read on the fetch thread, and two of those still run
     * at once, even while a large one is being read.
     */
    @Test
    fun largeOneShotBodiesAreReadOneAtATime() {
        assertEquals("the AE2A length of 20 MiB", 20_971_520L + 12 + 16 * 20, LEGACY_ONE_SHOT_CIPHERTEXT.toLong())
        assertFalse(isLargeOneShotBody(0))
        assertFalse("20 MiB exactly", isLargeOneShotBody(LEGACY_ONE_SHOT_CIPHERTEXT.toLong()))
        assertTrue(isLargeOneShotBody(LEGACY_ONE_SHOT_CIPHERTEXT + 1L))
        assertTrue(isLargeOneShotBody(90_001_388L))
        assertTrue("no declared length", isLargeOneShotBody(-1L))
        val large = pool("largeOneShotFetches")
        assertEquals(1, large.corePoolSize)
        assertEquals(1, large.maximumPoolSize)
        val fetches = pool("oneShotFetches")
        assertEquals(2, fetches.maximumPoolSize)

        val running = java.util.concurrent.atomic.AtomicInteger(0)
        val most = java.util.concurrent.atomic.AtomicInteger(0)
        val release = CountDownLatch(1)
        val firstIn = CountDownLatch(1)
        val largeDone = CountDownLatch(2)
        val handedOver = CountDownLatch(2)
        val fetchThreads = java.util.Collections.synchronizedSet(HashSet<Thread>())
        val largeOnFetchThread = java.util.concurrent.atomic.AtomicBoolean(false)
        val largeRead =
            Runnable {
                if (Thread.currentThread() in fetchThreads) largeOnFetchThread.set(true)
                most.accumulateAndGet(running.incrementAndGet()) { a, b -> maxOf(a, b) }
                firstIn.countDown()
                release.await(10, TimeUnit.SECONDS)
                Thread.sleep(100)
                running.decrementAndGet()
                largeDone.countDown()
            }
        try {
            for (length in listOf(LEGACY_ONE_SHOT_CIPHERTEXT + 1L, -1L)) {
                fetches.execute {
                    fetchThreads.add(Thread.currentThread())
                    readOneShotBody(length, largeRead)
                    handedOver.countDown()
                }
            }
            assertTrue("a large read held its fetch thread", handedOver.await(5, TimeUnit.SECONDS))
            assertTrue("the large read never started", firstIn.await(5, TimeUnit.SECONDS))

            // Two small reads while a large one is held: both on fetch threads, at once.
            val together = CountDownLatch(2)
            val met = java.util.concurrent.atomic.AtomicInteger(0)
            val smallDone = CountDownLatch(2)
            repeat(2) {
                fetches.execute {
                    val caller = Thread.currentThread()
                    readOneShotBody(
                        LEGACY_ONE_SHOT_CIPHERTEXT.toLong(),
                        Runnable {
                            assertTrue("a small read left its fetch thread", Thread.currentThread() === caller)
                            together.countDown()
                            if (together.await(5, TimeUnit.SECONDS)) met.incrementAndGet()
                        },
                    )
                    smallDone.countDown()
                }
            }
            assertTrue("the small reads never ended", smallDone.await(15, TimeUnit.SECONDS))
            assertEquals("two small reads ran at once beside a large one", 2, met.get())
            assertEquals("only one large read ran meanwhile", 1, running.get())
        } finally {
            release.countDown()
        }
        assertTrue("the large reads never ended", largeDone.await(15, TimeUnit.SECONDS))
        assertEquals("two large reads overlapped", 1, most.get())
        assertFalse("a large read ran on a fetch thread", largeOnFetchThread.get())
    }
}
