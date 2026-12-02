package com.acutest.app.e2ee

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.os.Build

/** The label on the recovery-code clip. The delayed clear checks it before it clears anything. */
internal const val RECOVERY_CLIP_LABEL: String = "Sloga recovery code"

/** How long a copied recovery code may stay on the clipboard before it is cleared. */
internal const val RECOVERY_CLIP_CLEAR_MS: Long = 60_000L

/**
 * The value of `ClipDescription.EXTRA_IS_SENSITIVE`, public since Android 13, written as a literal
 * for older releases (the form Android's guidance gives for them). A release that does not know
 * the extra ignores it.
 */
internal const val LEGACY_IS_SENSITIVE_EXTRA: String = "android.content.extra.IS_SENSITIVE"

/** The extras key that marks a clip sensitive on [sdkInt]. */
internal fun recoveryClipSensitiveKey(sdkInt: Int): String =
    if (sdkInt >= Build.VERSION_CODES.TIRAMISU) {
        ClipDescription.EXTRA_IS_SENSITIVE
    } else {
        LEGACY_IS_SENSITIVE_EXTRA
    }

/**
 * Whether the clipboard still holds the recovery-code clip this app wrote, judged from the clip's
 * description alone (the content is never read back).
 *
 * [currentLabel] is null when the read gave nothing: Android 10 and later refuse clipboard reads
 * while the app is in the background. Then the clip is left alone. [ourTimestamp] is the stamp the
 * system put on our clip when it was set, or null where there is none (before Android 8) or it
 * could not be read back; then the label alone decides.
 */
internal fun recoveryClipStillOurs(
    currentLabel: CharSequence?,
    currentTimestamp: Long?,
    ourTimestamp: Long?,
): Boolean {
    if (currentLabel == null || currentLabel.toString() != RECOVERY_CLIP_LABEL) return false
    return ourTimestamp == null || currentTimestamp == ourTimestamp
}

/**
 * The delayed clear for one recovery-code copy. A top-level function, so the task can hold only
 * [clipboard] (taken from the application context) and the stamp: never the code, the plugin, the
 * dialog or the activity.
 */
internal fun recoveryClipClearTask(clipboard: ClipboardManager, ourTimestamp: Long?): Runnable =
    Runnable {
        val now =
            try {
                clipboard.primaryClipDescription
            } catch (error: Exception) {
                null
            }
        val nowTimestamp =
            if (now != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) now.timestamp else null
        if (!recoveryClipStillOurs(now?.label, nowTimestamp, ourTimestamp)) return@Runnable
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                clipboard.clearPrimaryClip()
            } else {
                clipboard.setPrimaryClip(ClipData.newPlainText("", ""))
            }
        } catch (error: Exception) {
            // Best effort: the clip stays, as it would with no timer.
        }
    }
