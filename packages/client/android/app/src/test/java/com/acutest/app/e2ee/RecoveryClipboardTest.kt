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
        val helper: String by lazy { lex(read("RecoveryClipboard.kt"), blankStrings = false) }

        /** The `{...}` body of the plugin function declared by [signature]. */
        fun body(signature: String): String {
            val at = plugin.indexOf(signature)
            assertTrue("declaration '$signature' not found in E2eePlugin.kt", at >= 0)
            assertEquals(
                "'$signature' is declared more than once",
                -1,
                plugin.indexOf(signature, at + signature.length),
            )
            val open = pluginMasked.indexOf('{', at)
            var depth = 0
            for (i in open until pluginMasked.length) {
                when (pluginMasked[i]) {
                    '{' -> depth++
                    '}' -> {
                        depth--
                        if (depth == 0) return plugin.substring(open, i + 1)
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

    // ---- Wiring (source) ----

    /** Fails if: the copy stops using our label, stops flagging the clip, or stops scheduling the clear. */
    @Test
    fun copyFlagsTheClipAndSchedulesTheClear() {
        val copy = body("private fun copyCodeToClipboard(code: String)")
        assertTrue(copy.contains("ClipData.newPlainText(RECOVERY_CLIP_LABEL, code)"))
        assertTrue(copy.contains("putBoolean(recoveryClipSensitiveKey(Build.VERSION.SDK_INT), true)"))
        val set = copy.indexOf("clipboard.setPrimaryClip(clip)")
        val schedule = copy.indexOf("scheduleRecoveryClipClear(recoveryClipClearTask(clipboard, ")
        assertTrue("the copy never sets the clip", set >= 0)
        assertTrue("the copy never schedules the clear", schedule >= 0)
        assertTrue("the clear must be scheduled after the clip is set", set < schedule)
        assertTrue(
            "the clipboard must come from the application context, so the task holds no activity",
            copy.contains("activity.applicationContext.getSystemService(Context.CLIPBOARD_SERVICE)"),
        )
    }

    /** Fails if: the clear leaves the main looper or the 60 s delay. */
    @Test
    fun clearIsPostedOnTheMainLooper() {
        assertTrue(plugin.contains("android.os.Handler(android.os.Looper.getMainLooper())"))
        val schedule = body("private fun scheduleRecoveryClipClear(task: Runnable)")
        val cancel = schedule.indexOf("cancelRecoveryClipClear()")
        val post = schedule.indexOf("recoveryClipHandler.postDelayed(task, RECOVERY_CLIP_CLEAR_MS)")
        assertTrue("a new copy must drop the pending clear first", cancel >= 0)
        assertTrue(post >= 0)
        assertTrue(cancel < post)
    }

    /** Fails if: activity teardown leaves the clear pending. */
    @Test
    fun activityTeardownCancelsTheClear() {
        val destroy = body("override fun handleOnDestroy()")
        val cancel = destroy.indexOf("cancelRecoveryClipClear()")
        val sup = destroy.indexOf("super.handleOnDestroy()")
        assertTrue("handleOnDestroy does not cancel the clear", cancel >= 0)
        assertTrue(cancel < sup)
        val remove = body("private fun cancelRecoveryClipClear()")
        assertTrue(remove.contains("recoveryClipHandler.removeCallbacks("))
    }

    /** Fails if: the clear task can capture the code, the plugin or the activity. */
    @Test
    fun clearTaskTakesOnlyTheClipboardAndTheStamp() {
        assertTrue(
            helper.contains(
                "internal fun recoveryClipClearTask(clipboard: ClipboardManager, ourTimestamp: Long?): Runnable",
            ),
        )
        assertFalse("the helper file must hold no class", Regex("\\bclass\\b").containsMatchIn(helper))
        assertFalse(Regex("\\bactivity\\b").containsMatchIn(helper))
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
