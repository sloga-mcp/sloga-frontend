package com.acutest.app.e2ee

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock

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
 * [currentLabel] null is a clip with no label, or no clip read at all; either way not ours.
 * [ourTimestamp] is the stamp the system put on our clip when it was set, or null where there is
 * none (before Android 8) or it could not be read back; then the label alone decides.
 */
internal fun recoveryClipStillOurs(
    currentLabel: CharSequence?,
    currentTimestamp: Long?,
    ourTimestamp: Long?,
    ourLabel: String = RECOVERY_CLIP_LABEL,
): Boolean {
    if (currentLabel == null || currentLabel.toString() != ourLabel) return false
    return ourTimestamp == null || currentTimestamp == ourTimestamp
}

/** A copied recovery code waiting to be cleared. [dueAtMs] is on `SystemClock.elapsedRealtime()`. */
internal data class RecoveryClipPending(val label: String, val ourTimestamp: Long?, val dueAtMs: Long)

/** The deadline for a copy made at [nowMs] (elapsed realtime). */
internal fun newRecoveryClipPending(ourTimestamp: Long?, nowMs: Long): RecoveryClipPending =
    RecoveryClipPending(RECOVERY_CLIP_LABEL, ourTimestamp, nowMs + RECOVERY_CLIP_CLEAR_MS)

/** What one check of a pending deadline does. */
internal enum class RecoveryClipStep {
    /** Keep the deadline and check again later. */
    WAIT,

    /** Clear the clipboard and forget the deadline. */
    CLEAR,

    /** Forget the deadline and leave the clipboard: something newer replaced our clip. */
    DROP,
}

/**
 * One check of [pending] at [nowMs]. [readGaveDescription] is false when the clipboard read gave
 * nothing: Android 10 and later refuse it while the app is in the background, so the deadline is
 * kept for the next time the app is in front. Once a read succeeds the deadline is decided and
 * never checked again: cleared if the clip is still ours, dropped otherwise.
 */
internal fun recoveryClipStep(
    pending: RecoveryClipPending,
    nowMs: Long,
    readGaveDescription: Boolean,
    currentLabel: CharSequence?,
    currentTimestamp: Long?,
): RecoveryClipStep {
    if (nowMs < pending.dueAtMs) return RecoveryClipStep.WAIT
    if (!readGaveDescription) return RecoveryClipStep.WAIT
    val ours =
        recoveryClipStillOurs(currentLabel, currentTimestamp, pending.ourTimestamp, pending.label)
    return if (ours) RecoveryClipStep.CLEAR else RecoveryClipStep.DROP
}

/**
 * The pending clear, kept for the whole process so it outlives the plugin, the dialog and the
 * activity. It holds the deadline (label, stamp, due time), a main-looper handler and a timer that
 * holds only the clipboard (from the application context): never the code, an activity or a view.
 * Main thread only.
 */
internal object RecoveryClipDeadline {
    private val handler = Handler(Looper.getMainLooper())
    private var pending: RecoveryClipPending? = null
    private var timer: Runnable? = null

    fun isPending(): Boolean = pending != null

    /** A new copy: replaces any older deadline and its timer, then tries once at the deadline. */
    fun start(clipboard: ClipboardManager, ourTimestamp: Long?) {
        drop()
        pending = newRecoveryClipPending(ourTimestamp, SystemClock.elapsedRealtime())
        val task = Runnable { attempt(clipboard) }
        timer = task
        handler.postDelayed(task, RECOVERY_CLIP_CLEAR_MS)
    }

    /** Check the deadline now (the timer, or the app back in front). Reads the description only. */
    fun attempt(clipboard: ClipboardManager) {
        val deadline = pending ?: return
        val nowMs = SystemClock.elapsedRealtime()
        if (nowMs < deadline.dueAtMs) return
        val now =
            try {
                clipboard.primaryClipDescription
            } catch (error: Exception) {
                null
            }
        val nowTimestamp =
            if (now != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) now.timestamp else null
        when (recoveryClipStep(deadline, nowMs, now != null, now?.label, nowTimestamp)) {
            RecoveryClipStep.WAIT -> return
            RecoveryClipStep.DROP -> drop()
            RecoveryClipStep.CLEAR -> {
                drop()
                clear(clipboard)
            }
        }
    }

    private fun drop() {
        timer?.let { handler.removeCallbacks(it) }
        timer = null
        pending = null
    }

    private fun clear(clipboard: ClipboardManager) {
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
}
