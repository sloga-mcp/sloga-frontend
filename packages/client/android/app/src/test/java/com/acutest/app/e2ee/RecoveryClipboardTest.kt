package com.acutest.app.e2ee

import android.content.ClipDescription
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Host tests for the recovery-code copy on Android: the sensitive flag, the 60 s clear, and the
 * rule that the clear only removes a clip that is still ours.
 *
 * The decision ([recoveryClipStillOurs]) and the flag key ([recoveryClipSensitiveKey]) are called
 * directly. The wiring needs an Activity and a real clipboard, none of which exist on the host
 * JVM, so those rules read the sources with comments blanked.
 */
class RecoveryClipboardTest {
    private companion object {
        const val DIR = "src/main/java/com/acutest/app/e2ee/"

        fun read(name: String): String {
            val candidates = listOf(File(DIR + name), File("app/" + DIR + name))
            val file =
                candidates.firstOrNull { it.isFile }
                    ?: throw AssertionError(
                        "$name not found from ${File(".").absolutePath} (tried $candidates)",
                    )
            return file.readText()
        }

        /**
         * Comments become spaces; with [blankStrings], string contents become '_'. Same length,
         * newlines kept. Enough for these two files (no raw strings, no templates in the plugin).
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

        val pluginSource: String by lazy { read("E2eePlugin.kt") }
        val plugin: String by lazy { lex(pluginSource, blankStrings = false) }
        val pluginMasked: String by lazy { lex(pluginSource, blankStrings = true) }
        val helperSource: String by lazy { read("RecoveryClipboard.kt") }
        val helper: String by lazy { lex(helperSource, blankStrings = false) }
        val helperMasked: String by lazy { lex(helperSource, blankStrings = true) }

        /** The `{...}` body of the plugin function declared by [signature]. */
        fun body(signature: String): String = bodyIn(plugin, pluginMasked, signature)

        /** The `{...}` body of the helper-file declaration [signature]. */
        fun helperBody(signature: String): String = bodyIn(helper, helperMasked, signature)

        fun bodyIn(code: String, masked: String, signature: String): String {
            val at = code.indexOf(signature)
            assertTrue("declaration '$signature' not found", at >= 0)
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
                        if (depth == 0) return code.substring(open, i + 1)
                    }
                }
            }
            throw AssertionError("unbalanced braces after '$signature'")
        }
    }

    // ---- The flag ----

    /** Fails if: the Android 13+ path stops using the platform's own EXTRA_IS_SENSITIVE key. */
    @Test
    fun sensitiveKeyIsThePlatformConstantFrom33() {
        assertEquals(ClipDescription.EXTRA_IS_SENSITIVE, recoveryClipSensitiveKey(33))
        assertEquals(ClipDescription.EXTRA_IS_SENSITIVE, recoveryClipSensitiveKey(36))
    }

    /** Fails if: older releases lose the flag, or the literal drifts from the platform's value. */
    @Test
    fun olderReleasesGetTheSameKeyAsALiteral() {
        assertEquals("android.content.extra.IS_SENSITIVE", LEGACY_IS_SENSITIVE_EXTRA)
        assertEquals(ClipDescription.EXTRA_IS_SENSITIVE, LEGACY_IS_SENSITIVE_EXTRA)
        for (sdk in 24..32) {
            assertEquals(LEGACY_IS_SENSITIVE_EXTRA, recoveryClipSensitiveKey(sdk))
        }
    }

    // ---- Whether the clip is still ours ----

    /** Fails if: the clear moves off 60 seconds. */
    @Test
    fun clearIsSixtySeconds() {
        assertEquals(60_000L, RECOVERY_CLIP_CLEAR_MS)
    }

    /** Fails if: a read that gave nothing (app in the background) clears the clipboard anyway. */
    @Test
    fun nothingReadLeavesTheClipboard() {
        assertFalse(recoveryClipStillOurs(null, null, 1_700_000_000_000L))
        assertFalse(recoveryClipStillOurs(null, null, null))
        assertFalse(recoveryClipStillOurs(null, 1_700_000_000_000L, 1_700_000_000_000L))
    }

    /** Fails if: a clip under another label (something the person copied since) is cleared. */
    @Test
    fun anotherLabelLeavesTheClipboard() {
        assertFalse(recoveryClipStillOurs("", 5L, 5L))
        assertFalse(recoveryClipStillOurs("Copied text", 5L, 5L))
        assertFalse(recoveryClipStillOurs("Copied text", null, null))
    }

    /** Fails if: the label comparison stops being exact. */
    @Test
    fun labelMustMatchExactly() {
        assertFalse(recoveryClipStillOurs("sloga recovery code", 5L, 5L))
        assertFalse(recoveryClipStillOurs("Sloga recovery code ", 5L, 5L))
        assertFalse(recoveryClipStillOurs("Sloga recovery", 5L, 5L))
    }

    /** Fails if: a later clip under our label (a different stamp) is taken for ours. */
    @Test
    fun sameLabelWithAnotherStampLeavesTheClipboard() {
        assertFalse(recoveryClipStillOurs(RECOVERY_CLIP_LABEL, 6L, 5L))
        assertFalse(recoveryClipStillOurs(RECOVERY_CLIP_LABEL, null, 5L))
    }

    /** Fails if: our own clip, label and stamp unchanged, is not cleared. */
    @Test
    fun sameLabelAndStampClears() {
        assertTrue(recoveryClipStillOurs(RECOVERY_CLIP_LABEL, 5L, 5L))
        assertTrue(recoveryClipStillOurs(RECOVERY_CLIP_LABEL, 0L, 0L))
    }

    /** Fails if: without a stamp of ours (before Android 8, or no read-back) our label is not enough. */
    @Test
    fun withoutOurStampTheLabelDecides() {
        assertTrue(recoveryClipStillOurs(RECOVERY_CLIP_LABEL, null, null))
        assertTrue(recoveryClipStillOurs(RECOVERY_CLIP_LABEL, 5L, null))
    }

    /** Fails if: the label is compared by identity or type rather than by its characters. */
    @Test
    fun labelIsComparedByItsCharacters() {
        assertTrue(recoveryClipStillOurs(StringBuilder(RECOVERY_CLIP_LABEL), 5L, 5L))
    }

    // ---- The deadline: due, and still ours ----

    private val due = newRecoveryClipPending(ourTimestamp = 5L, nowMs = 1_000L)

    /** Fails if: the deadline moves off 60 s after the copy, or loses our label or stamp. */
    @Test
    fun deadlineIsSixtySecondsAfterTheCopy() {
        assertEquals(RecoveryClipPending(RECOVERY_CLIP_LABEL, 5L, 61_000L), due)
        assertEquals(RecoveryClipPending(RECOVERY_CLIP_LABEL, null, 60_000L), newRecoveryClipPending(null, 0L))
    }

    /** Fails if: our clip is cleared before the deadline. */
    @Test
    fun beforeTheDeadlineItWaits() {
        assertEquals(RecoveryClipStep.WAIT, recoveryClipStep(due, 1_000L, true, RECOVERY_CLIP_LABEL, 5L))
        assertEquals(RecoveryClipStep.WAIT, recoveryClipStep(due, 60_999L, true, RECOVERY_CLIP_LABEL, 5L))
        assertEquals(RecoveryClipStep.WAIT, recoveryClipStep(due, 60_999L, true, "Copied text", 9L))
    }

    /**
     * Fails if: a read that gave nothing (the app in the background at the deadline) drops the
     * deadline or clears; it must wait for the next time the app is in front.
     */
    @Test
    fun aReadThatGaveNothingKeepsTheDeadline() {
        assertEquals(RecoveryClipStep.WAIT, recoveryClipStep(due, 61_000L, false, null, null))
        assertEquals(RecoveryClipStep.WAIT, recoveryClipStep(due, 10_000_000L, false, null, null))
    }

    /** Fails if: our clip, still there at or after the deadline, is not cleared. */
    @Test
    fun dueAndStillOursClears() {
        assertEquals(RecoveryClipStep.CLEAR, recoveryClipStep(due, 61_000L, true, RECOVERY_CLIP_LABEL, 5L))
        assertEquals(
            RecoveryClipStep.CLEAR,
            recoveryClipStep(due, 10_000_000L, true, StringBuilder(RECOVERY_CLIP_LABEL), 5L),
        )
    }

    /** Fails if: a clip that replaced ours (another stamp, another label, no label) is cleared or kept waiting. */
    @Test
    fun aNewerClipDropsTheDeadline() {
        assertEquals(RecoveryClipStep.DROP, recoveryClipStep(due, 61_000L, true, RECOVERY_CLIP_LABEL, 6L))
        assertEquals(RecoveryClipStep.DROP, recoveryClipStep(due, 61_000L, true, RECOVERY_CLIP_LABEL, null))
        assertEquals(RecoveryClipStep.DROP, recoveryClipStep(due, 61_000L, true, "Copied text", 5L))
        assertEquals(RecoveryClipStep.DROP, recoveryClipStep(due, 61_000L, true, null, 5L))
    }

    /** Fails if: without a stamp of ours the label stops deciding at the deadline. */
    @Test
    fun withoutOurStampTheLabelDecidesAtTheDeadline() {
        val noStamp = newRecoveryClipPending(null, 0L)
        assertEquals(RecoveryClipStep.CLEAR, recoveryClipStep(noStamp, 60_000L, true, RECOVERY_CLIP_LABEL, 7L))
        assertEquals(RecoveryClipStep.DROP, recoveryClipStep(noStamp, 60_000L, true, "Copied text", null))
    }

    /** Fails if: the deadline's own label stops being the one compared. */
    @Test
    fun theDeadlinesLabelIsTheOneCompared() {
        val other = RecoveryClipPending("Other label", null, 0L)
        assertEquals(RecoveryClipStep.CLEAR, recoveryClipStep(other, 0L, true, "Other label", null))
        assertEquals(RecoveryClipStep.DROP, recoveryClipStep(other, 0L, true, RECOVERY_CLIP_LABEL, null))
    }

    // ---- Wiring (source) ----

    /** Fails if: the copy stops using our label, stops flagging the clip, or stops starting the deadline. */
    @Test
    fun copyFlagsTheClipAndStartsTheDeadline() {
        val copy = body("private fun copyCodeToClipboard(code: String)")
        assertTrue(copy.contains("ClipData.newPlainText(RECOVERY_CLIP_LABEL, code)"))
        assertTrue(copy.contains("putBoolean(recoveryClipSensitiveKey(Build.VERSION.SDK_INT), true)"))
        val set = copy.indexOf("clipboard.setPrimaryClip(clip)")
        val start = copy.indexOf("RecoveryClipDeadline.start(clipboard, ourTimestamp)")
        assertTrue("the copy never sets the clip", set >= 0)
        assertTrue("the copy never starts the deadline", start >= 0)
        assertTrue("the deadline must start after the clip is set", set < start)
        assertTrue(
            "the clipboard must come from the application context, so the timer holds no activity",
            copy.contains("activity.applicationContext.getSystemService(Context.CLIPBOARD_SERVICE)"),
        )
    }

    /** Fails if: the timer leaves the main looper or the 60 s delay, or a new copy keeps the old timer. */
    @Test
    fun timerIsPostedOnTheMainLooper() {
        assertTrue(helper.contains("private val handler = Handler(Looper.getMainLooper())"))
        val start = helperBody("fun start(clipboard: ClipboardManager, ourTimestamp: Long?)")
        val drop = start.indexOf("drop()")
        val post = start.indexOf("handler.postDelayed(task, RECOVERY_CLIP_CLEAR_MS)")
        assertTrue("a new copy must drop the older deadline first", drop >= 0)
        assertTrue(post >= 0)
        assertTrue(drop < post)
        assertTrue(helperBody("private fun drop()").contains("handler.removeCallbacks("))
    }

    /** Fails if: a decision (clear or drop) leaves the deadline in place, so it could run twice. */
    @Test
    fun everyDecisionForgetsTheDeadline() {
        val attempt = helperBody("fun attempt(clipboard: ClipboardManager)")
        assertTrue(attempt.contains("RecoveryClipStep.WAIT -> return"))
        assertTrue(attempt.contains("RecoveryClipStep.DROP -> drop()"))
        val clear = attempt.indexOf("RecoveryClipStep.CLEAR -> {")
        assertTrue(clear >= 0)
        val dropAt = attempt.indexOf("drop()", clear)
        val clearAt = attempt.indexOf("clear(clipboard)", clear)
        assertTrue("CLEAR must forget the deadline before clearing", dropAt in clear until clearAt)
    }

    /** Fails if: activity teardown cancels the pending clear again. */
    @Test
    fun activityTeardownKeepsTheDeadline() {
        val destroy = body("override fun handleOnDestroy()")
        assertFalse("handleOnDestroy touches the recovery clip deadline", destroy.contains("RecoveryClip"))
    }

    /** Fails if: coming back to the app stops checking the deadline once the window has focus. */
    @Test
    fun resumeChecksTheDeadlineOnceFocused() {
        val resume = body("override fun handleOnResume()")
        assertTrue(resume.contains("super.handleOnResume()"))
        assertTrue(resume.contains("RecoveryClipDeadline.isPending()"))
        val focused = resume.indexOf("if (decor.hasWindowFocus()) {")
        assertTrue(focused >= 0)
        assertTrue(resume.indexOf("RecoveryClipDeadline.attempt(clipboard)", focused) > focused)
        val listener = resume.indexOf("override fun onWindowFocusChanged(hasFocus: Boolean)")
        assertTrue("no window-focus wait", listener >= 0)
        val gate = resume.indexOf("if (!hasFocus) return", listener)
        val remove = resume.indexOf("removeOnWindowFocusChangeListener(this)", listener)
        val attempt = resume.indexOf("RecoveryClipDeadline.attempt(clipboard)", listener)
        assertTrue(gate in listener until remove)
        assertTrue("the wait must remove itself before it checks", remove in gate until attempt)
        assertTrue(resume.contains("addOnWindowFocusChangeListener(wait)"))
    }

    /** Fails if: the process-wide deadline can hold the code, an activity, a view or a dialog. */
    @Test
    fun deadlineHoldsNoCodeAndNoActivity() {
        assertTrue(helper.contains("internal object RecoveryClipDeadline {"))
        assertTrue(helper.contains("fun start(clipboard: ClipboardManager, ourTimestamp: Long?)"))
        val inObject = helper.substring(helper.indexOf("internal object RecoveryClipDeadline {"))
        for (word in listOf("activity", "Activity", "Context", "View", "Dialog", "String")) {
            assertFalse("the deadline object names $word", Regex("\\b$word\\b").containsMatchIn(inObject))
        }
    }

    /** Fails if: anything reads the clipboard's content back (the code would return to memory). */
    @Test
    fun clipboardContentIsNeverReadBack() {
        for ((name, text) in listOf("E2eePlugin.kt" to plugin, "RecoveryClipboard.kt" to helper)) {
            assertFalse("$name reads primaryClip", Regex("\\bprimaryClip\\b").containsMatchIn(text))
            assertFalse("$name calls getPrimaryClip(", Regex("\\bgetPrimaryClip\\s*\\(").containsMatchIn(text))
        }
    }
}
