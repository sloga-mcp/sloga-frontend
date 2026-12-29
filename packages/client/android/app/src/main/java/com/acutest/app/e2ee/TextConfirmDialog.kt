package com.acutest.app.e2ee

import android.app.Activity
import android.app.AlertDialog
import android.os.Build
import android.os.Looper
import android.text.Layout
import android.text.SpannableString
import android.text.Spanned
import android.text.style.LeadingMarginSpan
import android.view.View
import android.widget.TextView
import com.acutest.app.AppLockState
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import uniffi.acutest_e2ee.TextConfirm
import uniffi.acutest_e2ee.TextConfirmException
import uniffi.acutest_e2ee.TextConfirmPayload

/**
 * How long a protected-text dialog's confirm button stays disabled after the
 * dialog shows (tapjacking). Equal to the plugin's `GROWTH_CONFIRM_DELAY_MS`,
 * under its own name so tuning one is a visible decision about the other.
 */
private const val TEXT_CONFIRM_DELAY_MS: Long = 700L

/** How far the rest of a row that the screen breaks is set in. */
private const val BROKEN_ROW_INDENT_DP = 24

/**
 * [message] unchanged, laid out so that only the rows core wrote begin at the
 * edge. Core breaks its rows at 60 columns, which a narrow phone breaks
 * again; the rest of such a row is set in by [indentPx], so that a name
 * pushed onto the next line can't look like a row of its own.
 */
private fun hangingRows(message: String, indentPx: Int): CharSequence =
    SpannableString(message).apply {
        setSpan(LeadingMarginSpan.Standard(0, indentPx), 0, length, Spanned.SPAN_INCLUSIVE_INCLUSIVE)
    }

/**
 * The open protected-text dialogs of one [E2eePlugin] and its teardown flag.
 *
 * [destroyed] is set once, by `E2eePlugin.handleOnDestroy` on the UI thread,
 * and never cleared. Every dialog runnable reads it on the UI thread right
 * before `show()`, so a runnable still queued behind the teardown never shows
 * a dialog on a dead activity (it answers `Err` instead). The set is UI
 * thread only.
 */
internal class TextDialogs {
    @Volatile var destroyed = false

    private val open = LinkedHashSet<AlertDialog>()

    fun add(dialog: AlertDialog) {
        open.add(dialog)
    }

    fun remove(dialog: AlertDialog) {
        open.remove(dialog)
    }

    /**
     * Dismiss every open dialog. Each one's dismiss listener lets go of the
     * worker waiting on it, with no answer. UI thread only.
     */
    fun dismissAll() {
        for (dialog in open.toList()) dialog.dismiss()
        open.clear()
    }
}

/**
 * The questions of one command. One that ends without a person's answer ends
 * the command's others too: core goes on to the accept pages after anything
 * but a yes to "compare safety codes first?", and those must not open for
 * somebody who never saw that question. From then on every question throws,
 * which core takes as a no, so the command accepts and signs nothing.
 */
internal class TextQuestions {
    private val ended = AtomicBoolean(false)

    /** [question]'s answer. Its throw, and every later call, is no answer. */
    fun answered(question: () -> Boolean): Boolean {
        if (ended.getAndSet(true)) throw TextConfirmException.Failed()
        val given = question()
        ended.set(false)
        return given
    }
}

/**
 * The native dialog behind the seven protected-text dialog commands
 * (`e2ee_text_seat_list_sign`, `e2ee_text_owner_confirm_change`,
 * `e2ee_text_owner_handover_sign`, `e2ee_text_authority_sign`,
 * `e2ee_text_seat_list_recover_commit`, `e2ee_text_server_owner_confirm`,
 * `e2ee_text_server_seats_sign`; S7 D2). The Rust method runs the whole
 * gated flow (preview, decline lockout, copy, this callback, the commit bound
 * to that preview) and calls back here, with no Rust lock held, only when the
 * user must answer. Kotlin decides nothing: it renders the core-written copy
 * verbatim and reports which button was pressed.
 *
 * Blocking, on the plugin's executor thread (uniffi runs the callback on the
 * thread that called the engine). The dialog is posted to the UI thread and
 * the worker waits on a latch, never inside `synchronized`.
 *
 * Answers:
 *  - `true` only from the positive button's listener, after it wins the
 *    settle-once claim;
 *  - `false` (Declined) only from a person's own no: the cancel button or
 *    back. A tap outside does nothing: a question can have many pages, and a
 *    stray tap would end them all;
 *  - `Err` ([TextConfirmException.Failed]) when the dialog is dismissed and
 *    nobody answered (the app lock ended without an unlock, or
 *    [TextDialogs.dismissAll] at activity teardown), when called on the main
 *    looper, when the activity is null, finishing or destroyed, when the copy
 *    is blank, or when building or showing the dialog throws. Every later
 *    question of the same command is `Err` too ([TextQuestions]).
 * Rust treats `false` and every `Err` alike: no consent, nothing committed,
 * and the decline lockout starts. The one question that may come before a
 * server owner's new device (compare safety codes first?) accepts nothing
 * either way: there both go on to the pages. After a person's no those ask;
 * after an `Err` they answer `Err` without a dialog.
 *
 * [inform] (the different-user owner change) shows ONE button labelled
 * `confirmLabel` (core writes the same non-affirmative "Close" in both
 * labels for it), whose press decides nothing.
 */
internal class TextConfirmDialog(
    private val activity: () -> Activity?,
    private val dialogs: TextDialogs,
) : TextConfirm {
    /** One command has one of these dialogs, so this is that command's. */
    private val questions = TextQuestions()

    override fun confirm(payload: TextConfirmPayload): Boolean {
        return questions.answered {
            // The one-button information copy cannot answer a question.
            if (payload.single) throw TextConfirmException.Failed()
            ask(payload, single = false)
        }
    }

    override fun inform(payload: TextConfirmPayload) {
        questions.answered { ask(payload, single = true) }
    }

    private fun ask(payload: TextConfirmPayload, single: Boolean): Boolean {
        // Waiting on the main looper would block the very thread that has to
        // show the dialog.
        if (Looper.myLooper() == Looper.getMainLooper()) throw TextConfirmException.Failed()
        // A dialog with no copy or no button label the core wrote is no
        // consent: fail closed.
        if (
            payload.title.isBlank() ||
                payload.message.isBlank() ||
                payload.confirmLabel.isBlank() ||
                payload.cancelLabel.isBlank()
        ) {
            throw TextConfirmException.Failed()
        }
        val host = activity() ?: throw TextConfirmException.Failed()
        if (dialogs.destroyed || host.isFinishing || host.isDestroyed) {
            throw TextConfirmException.Failed()
        }

        val latch = CountDownLatch(1)
        val settled = AtomicBoolean(false)
        // null = no answer, which this method turns into `Err`.
        val answer = AtomicReference<Boolean?>(null)
        val shown = AtomicReference<AlertDialog?>(null)
        // Settle once: the first of a button, the cancel listener, the
        // dismiss listener, a build or show failure, or an interrupted wait
        // wins.
        fun settle(value: Boolean?) {
            if (settled.compareAndSet(false, true)) {
                answer.set(value)
                latch.countDown()
            }
        }

        try {
            host.runOnUiThread {
                var built: AlertDialog? = null
                try {
                    // Checked HERE, on the UI thread, where handleOnDestroy
                    // also runs: torn down (or already settled by an
                    // interrupted worker) since the post means no dialog.
                    if (settled.get() || dialogs.destroyed || host.isFinishing || host.isDestroyed) {
                        settle(null)
                        return@runOnUiThread
                    }
                    val indent =
                        (BROKEN_ROW_INDENT_DP * host.resources.displayMetrics.density).toInt()
                    val builder =
                        AlertDialog.Builder(host)
                            .setTitle(payload.title)
                            .setMessage(hangingRows(payload.message, indent))
                    if (single) {
                        // No positive button exists.
                        builder.setNegativeButton(payload.confirmLabel) { _, _ -> settle(false) }
                    } else {
                        builder
                            .setPositiveButton(payload.confirmLabel) { _, _ -> settle(true) }
                            .setNegativeButton(payload.cancelLabel) { _, _ -> settle(false) }
                    }
                    val dialog = builder.create()
                    built = dialog
                    // Back cancels, which is a person's no. A tap outside is not one.
                    dialog.setCanceledOnTouchOutside(false)
                    dialog.setOnCancelListener { settle(false) }
                    dialog.setOnDismissListener {
                        dialogs.remove(dialog)
                        // Every dismissal ends here, after its button or its
                        // cancel has settled. Not settled yet means that the
                        // app took the dialog down and nobody answered.
                        settle(null)
                    }
                    dialogs.add(dialog)
                    dialog.show()
                    shown.set(dialog)
                    // Hidden while the app lock covers the app.
                    AppLockState.trackDialog(dialog)
                    dialog.findViewById<TextView>(android.R.id.message)?.let { message ->
                        // Every row begins at the left, whatever language the
                        // phone or a name is in, and no hyphen is drawn that
                        // is not in the text.
                        message.textDirection = View.TEXT_DIRECTION_LTR
                        message.textAlignment = View.TEXT_ALIGNMENT_TEXT_START
                        message.hyphenationFrequency = Layout.HYPHENATION_FREQUENCY_NONE
                    }
                    // Tapjacking, applied right after show() (which has built
                    // the buttons) and before this runnable returns, so no
                    // input event reaches an enabled confirm button: confirm
                    // ignores touches while another window covers it and
                    // stays disabled for TEXT_CONFIRM_DELAY_MS; the other
                    // button ignores obscured touches too. Core's default
                    // button takes the focus: cancel, except on the question
                    // whether to compare safety codes first, where a stray
                    // Enter must not go on without. A disabled button can't
                    // have the focus, so there it comes with the enable.
                    // `kind` is not rendered.
                    val confirmIsDefault = !single && payload.defaultButton == "confirm"
                    dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.let { confirm ->
                        confirm.isEnabled = false
                        confirm.filterTouchesWhenObscured = true
                        // After a touch a button refuses the focus, and the first
                        // key press picks one: this one, not the first it finds.
                        if (confirmIsDefault && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            confirm.isFocusedByDefault = true
                        }
                        confirm.postDelayed(
                            {
                                confirm.isEnabled = true
                                if (confirmIsDefault) confirm.requestFocus()
                            },
                            TEXT_CONFIRM_DELAY_MS,
                        )
                    }
                    dialog.getButton(AlertDialog.BUTTON_NEGATIVE)?.let { cancel ->
                        cancel.filterTouchesWhenObscured = true
                        if (!confirmIsDefault) cancel.requestFocus()
                    }
                } catch (error: Throwable) {
                    settle(null)
                    built?.let { dialog ->
                        dialogs.remove(dialog)
                        try {
                            dialog.dismiss()
                        } catch (ignored: Throwable) {
                            // Never shown: nothing to take down.
                        }
                    }
                }
            }
        } catch (error: Throwable) {
            settle(null)
        }

        try {
            latch.await()
        } catch (error: InterruptedException) {
            // No answer: settle first, so a later tap counts for nothing,
            // then take down a dialog that is already up.
            settle(null)
            Thread.currentThread().interrupt()
            try {
                host.runOnUiThread { shown.get()?.dismiss() }
            } catch (ignored: Throwable) {
                // The activity is gone; so is its window.
            }
        }
        return answer.get() ?: throw TextConfirmException.Failed()
    }
}
