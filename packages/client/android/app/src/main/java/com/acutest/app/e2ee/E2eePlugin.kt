package com.acutest.app.e2ee

import android.app.Activity
import android.app.AlertDialog
import android.app.KeyguardManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.graphics.Typeface
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.os.PersistableBundle
import android.os.SystemClock
import android.provider.DocumentsContract
import android.text.InputType
import android.util.Base64
import android.view.View
import android.view.WindowManager
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.result.ActivityResult
import com.acutest.app.AppLockState
import com.getcapacitor.JSObject
import com.getcapacitor.MessageHandler
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.DataOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import uniffi.acutest_e2ee.AttachmentProgressSink
import uniffi.acutest_e2ee.E2eeEngine
import uniffi.acutest_e2ee.E2eeException
import uniffi.acutest_e2ee.GroupGrowthPrompt
import uniffi.acutest_e2ee.TextConfirm
import uniffi.acutest_e2ee.splitConfirmCopy

/**
 * Bounds the inbound attachment ciphertext GET. The native core bundled in
 * this APK takes a one-shot file of at most `MAX_RENDER_PLAINTEXT`
 * (90,000,000 bytes) of plaintext, i.e. at most 90_001_388 bytes of AE2A
 * ciphertext (12 + 90,000,000 + 16 per started MiB), and rejects any other
 * length. The core exports no per-row length for a DM file, so this is the
 * ceiling. A larger body is from a hostile sender or server and is refused
 * as soon as it crosses this bound, before the rest of it is buffered.
 * Moves together with the core's `MAX_RENDER_PLAINTEXT`
 * (`e2ee-core/src/attachments.rs`), never with Autumn's larger blob ceiling.
 */
private const val MAX_ATTACHMENT_CIPHERTEXT: Long = 90_001_388L

// ---- Protected channel files (S3) -----------------------------------------

/**
 * The longest `plaintextBase64` [E2eePlugin]'s whole-buffer prepares decode
 * (`textAttachmentPrepare`, and `attachmentPrepare` for a DM file): 20 MiB
 * (the core's legacy whole-buffer cap) in base64. Core refuses the odd byte
 * above it. A larger file is streamed (`attachmentStreamPush`).
 */
internal const val MAX_PROTECTED_BASE64: Int = 27_962_028

/**
 * The ceiling of a channel's one-shot fetch buffer: the AE2A length of the
 * core's 90,000,000-byte one-shot cap. Each fetch allocates exactly the
 * signed length the core answers for its file, never more than this.
 */
internal const val MAX_PROTECTED_CIPHERTEXT: Int = 90_001_388

/**
 * The AE2A length of a 20 MiB file: the most the whole-buffer DM
 * `attachmentUpload` ever sends. A larger file goes through the core's own
 * upload (`attachmentUploadLarge`).
 */
internal const val LEGACY_ONE_SHOT_CIPHERTEXT: Int = 20_971_852

/** The most of an upload or error answer that is read. */
internal const val MAX_PROTECTED_ANSWER: Int = 64 * 1024

/**
 * One transfer attempt, connect to the last byte of the answer; then the
 * connection is cut and its slot is free. The read timeout alone lets a server
 * that sends a byte now and then hold a slot for ever. 20 MiB at 1 Mbit/s is
 * about 3 minutes. The upload's limit is past the server's own 10 minutes; the
 * fetch's is before the webview's 11.
 */
internal const val PROTECTED_UPLOAD_TOTAL_MS: Long = 11 * 60_000L
internal const val PROTECTED_FETCH_TOTAL_MS: Long = 10 * 60_000L

/** An upload the connection takes no byte of for this long is cut. */
internal const val PROTECTED_WRITE_STALL_MS: Long = 2 * 60_000L

/**
 * The read timeout of an upload. The wait for its answer starts while the
 * last bytes are still in the phone's send buffer.
 */
internal const val PROTECTED_ANSWER_WAIT_MS: Int = 2 * 60_000

/** One write of an upload; what the stall limit counts. */
private const val PROTECTED_WRITE_CHUNK: Int = 64 * 1024

/**
 * File transfers run here, never on the plugin's executor: a slow transfer
 * must not hold up a text command, and no more than 2 uploads and 2 fetches
 * hold a file in memory at once (the next one waits). Process-wide, so a
 * recreated activity does not raise the limit.
 */
private val protectedUploads: ExecutorService = Executors.newFixedThreadPool(2)
private val protectedFetches: ExecutorService = Executors.newFixedThreadPool(2)

/**
 * One-shot DM fetches (`attachmentFetch`) run here, no more than 2 at once
 * (the next one waits, holding nothing). Each reads a body of 20 MiB or less
 * here, holding the whole file; a larger one goes to [largeOneShotFetches].
 * Process-wide, like the pools above.
 */
private val oneShotFetches: ExecutorService = Executors.newFixedThreadPool(2)

/**
 * The body of a one-shot DM fetch that may be larger than a 20 MiB file
 * ([isLargeOneShotBody]) is read here, one at a time: no two such buffers, up
 * to [MAX_ATTACHMENT_CIPHERTEXT] each, are on the heap at once. The fetch
 * thread that opened it hands it over and takes the next fetch at once, so
 * fetches of 20 MiB or less still run 2 at a time. One waiting here holds its
 * open connection, never a buffer. Never main. Process-wide, like the pools
 * above.
 */
private val largeOneShotFetches: ExecutorService =
    ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, LinkedBlockingQueue())

/**
 * Whether a one-shot DM fetch answer that declares [length] bytes (-1: none)
 * may hold more than a 20 MiB file (20_971_520 bytes of plaintext, AE2A
 * length [LEGACY_ONE_SHOT_CIPHERTEXT]). One that declares no length may grow
 * to [MAX_ATTACHMENT_CIPHERTEXT], so it counts as large.
 */
internal fun isLargeOneShotBody(length: Long): Boolean = length < 0 || length > LEGACY_ONE_SHOT_CIPHERTEXT

/**
 * Run [read], the body read of a one-shot DM fetch whose answer declared
 * [length]: on the calling thread when it is 20 MiB or less, else on
 * [largeOneShotFetches], after every large one handed over before it.
 */
internal fun readOneShotBody(length: Long, read: Runnable) {
    if (isLargeOneShotBody(length)) largeOneShotFetches.execute(read) else read.run()
}

/**
 * Prepares run one at a time: each holds a file in memory several times over.
 * At most 4 wait behind it, each with its base64 (one message has 5 files, and
 * the webview sends them one after another); the next one is refused.
 */
private val protectedPrepares: ExecutorService =
    ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(4))

/**
 * Chunked downloads (Phase 4 slice 4) and the ack flush run here: never on the
 * plugin's executor and never on main, since a fetch blocks for the whole
 * download. The core holds one transfer slot, so at most one job here is long;
 * the other thread answers the next call at once (`transfer_busy` while a
 * download runs) instead of queueing it behind the download. Process-wide,
 * like the protected transfer pools.
 */
private val chunkedTransfers: ExecutorService = Executors.newFixedThreadPool(2)

/**
 * The stream steps of a large outbound file (Phase 4 send side: begin, push,
 * finish and abort, DM and channel) run here, one at a time, in the order
 * the page sent them; never main, never the plugin's executor. One push
 * holds at most 1 MiB decoded at a time. At most [LARGE_SEND_QUEUE] calls
 * wait behind the running one, each with its base64; the next is refused
 * `transfer_busy` at once. Process-wide, like the transfer pools.
 */
private val largeSends: ExecutorService =
    ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(LARGE_SEND_QUEUE))

/**
 * The core's own uploads of large files (Phase 4 send side, DM and channel)
 * run here, one at a time: an upload blocks for the whole transfer and the
 * core holds one upload slot. Never main, never the plugin's executor, never
 * behind a download or a push. At most [ENGINE_UPLOAD_QUEUE] wait (ids
 * only); the next is refused `transfer_busy` at once.
 */
private val engineUploads: ExecutorService =
    ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(ENGINE_UPLOAD_QUEUE))

/**
 * An upload's discard, the limits read and the owed flush: network calls
 * that must never wait behind an upload (a discard cancels the running one
 * and waits for it to stop). Process-wide.
 */
private val uploadUpkeep: ExecutorService = Executors.newFixedThreadPool(2)

/** How many stream steps may wait for [largeSends]. */
internal const val LARGE_SEND_QUEUE: Int = 4

/** How many uploads may wait for [engineUploads]. */
internal const val ENGINE_UPLOAD_QUEUE: Int = 2

/** The answer to a call a full queue refuses: the core's own `transfer_busy`. */
internal const val TRANSFER_BUSY = "{\"type\":\"transfer_busy\"}"

/**
 * The most base64 characters one stream push carries: 1 MiB of plaintext
 * (4 x ceil(1_048_576 / 3)). The core takes up to 16 MiB a push; the page
 * sends 1 MiB.
 */
internal const val MAX_PUSH_BASE64: Int = 1_398_104

/** Hands [task] to [pool]; false, with nothing run, when the pool refuses it. */
internal fun executeOrRefuse(pool: ExecutorService, task: Runnable): Boolean =
    try {
        pool.execute(task)
        true
    } catch (error: RejectedExecutionException) {
        false
    }

/** The core's `invalid_argument` refusal of [field]. */
internal fun invalidArgument(field: String): E2eeException =
    E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"" + field + "\"}")

/**
 * A byte count or offset (`total`, `offset`, a `sizes` entry) as the core's
 * u64: a JSON integer from 0 to Long.MAX_VALUE. A negative, a fraction, a
 * string, a boolean, null or anything else is `invalid_argument` [field],
 * never coerced, truncated or wrapped.
 */
internal fun byteCount(value: Any?, field: String): ULong {
    val count =
        when (value) {
            is Int -> value.toLong()
            is Long -> value
            else -> throw invalidArgument(field)
        }
    if (count < 0) throw invalidArgument(field)
    return count.toULong()
}

/** The byte count under [key] (see [byteCount]); absent is refused. */
internal fun byteCountArg(data: JSObject, key: String): ULong = byteCount(data.opt(key), key)

/** The list of byte counts under [key]; one bad entry refuses the whole list. */
internal fun byteCountsArg(data: JSObject, key: String): List<ULong> {
    val list = data.opt(key) as? org.json.JSONArray ?: throw invalidArgument(key)
    return (0 until list.length()).map { byteCount(list.opt(it), key) }
}

/**
 * A stream push's bytes, from `plaintextBase64`: at most [MAX_PUSH_BASE64]
 * characters. The length is refused BEFORE anything is decoded, so an
 * oversized string never becomes a buffer here.
 */
internal fun pushBodyArg(data: JSObject): ByteArray {
    val base64 = data.opt("plaintextBase64") as? String ?: throw invalidArgument("plaintextBase64")
    if (base64.length > MAX_PUSH_BASE64) throw invalidArgument("plaintextBase64")
    return try {
        Base64.decode(base64, Base64.DEFAULT)
    } catch (error: IllegalArgumentException) {
        throw invalidArgument("plaintextBase64")
    }
}

/**
 * Read at most [max] bytes; a larger body is a hostile server (#4). With a
 * declared [length] (the answer's Content-Length) the buffer is exactly that
 * long, allocated once: a declared length above [max], or a body longer than
 * declared, is refused the same way, and a body that ends early is an
 * IOException. Without one (-1) the buffer grows, never past [max].
 */
internal fun readBounded(input: InputStream, max: Long, length: Long = -1L): ByteArray {
    if (length > max || length > Int.MAX_VALUE) throw oversizedAttachment()
    if (length >= 0) {
        val buffer = ByteArray(length.toInt())
        var filled = 0
        while (filled < buffer.size) {
            val read = input.read(buffer, filled, buffer.size - filled)
            if (read < 0) throw IOException("body ended early")
            filled += read
        }
        if (input.read() >= 0) throw oversizedAttachment()
        return buffer
    }
    val out = java.io.ByteArrayOutputStream()
    val buffer = ByteArray(64 * 1024)
    var total = 0L
    while (true) {
        val read = input.read(buffer)
        if (read < 0) break
        total += read
        if (total > max) throw oversizedAttachment()
        out.write(buffer, 0, read)
    }
    return out.toByteArray()
}

/** The refusal of a body above its bound. */
private fun oversizedAttachment(): E2eeException =
    E2eeException.Failure("{\"type\":\"attachment_unavailable\",\"state\":\"oversized\"}")

/**
 * Streamed saves (Phase 4 renderer R1) run here: never main, never the
 * plugin's executor, and not [chunkedTransfers], so a save never waits
 * behind a download's thread. The core's one transfer slot serialises them
 * with the downloads (`transfer_busy` for the second). Also sweeps the
 * documents a killed process left. Process-wide, so a save outlives a
 * recreated activity.
 */
private val chunkedSaves: ExecutorService = Executors.newFixedThreadPool(2)

/**
 * The plugin whose page gets [ATTACHMENT_PROGRESS_EVENT]: the last one
 * loaded, so a download or save started by a plugin whose activity has gone
 * reports to the page that replaced it. Cleared when that plugin is
 * destroyed.
 */
@Volatile private var progressPlugin: E2eePlugin? = null

/**
 * The record of saves whose document may hold a partial file: one content
 * URI per entry, written (synchronously) before the document is opened and
 * removed once the save has answered. A URI still listed when the process
 * starts was being written when the process died; [sweepPendingSaves]
 * deletes it. Never sent to the page.
 */
private const val PENDING_SAVES_PREFS = "e2ee_pending_saves"
private const val PENDING_SAVES_KEY = "documents"

/** The documents a save of this process is writing; the sweep leaves them alone. */
private val savesInFlight = HashSet<String>()

/** Guards [savesInFlight] and every read-modify-write of the record. */
private val pendingSavesLock = Any()

/** The sweep runs once per process, at the first plugin load. */
private val pendingSavesSwept = AtomicBoolean(false)

/**
 * One save at a time in the process, from its lookups to its answer.
 * Capacitor hands every activity result to the call that started the
 * plugin's last activity (Plugin.triggerActivityCallback), so a second
 * picker would take the first save's document and leave the first call
 * unanswered. Taken by [E2eePlugin.runSave] (held: `busy`), given back by
 * [E2eePlugin.endSave] on every way a save settles.
 */
private val saveInFlight = AtomicBoolean(false)

/** What the document picker is told the file is; the name comes from the core. */
private const val SAVE_DOCUMENT_MIME = "application/octet-stream"

private fun pendingSaves(context: Context) =
    context.getSharedPreferences(PENDING_SAVES_PREFS, Context.MODE_PRIVATE)

/**
 * List [uri] in the record before its document is opened. Refuses (throws)
 * when the record cannot be written: a save that a crash could leave
 * behind unswept does not start.
 */
private fun recordPendingSave(context: Context, uri: String) {
    synchronized(pendingSavesLock) {
        val prefs = pendingSaves(context)
        val next = HashSet(prefs.getStringSet(PENDING_SAVES_KEY, null) ?: emptySet())
        next.add(uri)
        if (!prefs.edit().putStringSet(PENDING_SAVES_KEY, next).commit()) {
            throw IOException("pending save not recorded")
        }
        savesInFlight.add(uri)
    }
}

/** Take a finished save's [uri] off the record and out of [savesInFlight]. Never throws. */
private fun dropPendingSave(context: Context, uri: String) {
    try {
        synchronized(pendingSavesLock) {
            savesInFlight.remove(uri)
            val prefs = pendingSaves(context)
            val next = HashSet(prefs.getStringSet(PENDING_SAVES_KEY, null) ?: emptySet())
            if (next.remove(uri) && !prefs.edit().putStringSet(PENDING_SAVES_KEY, next).commit()) {
                // Once more, with a fresh editor: a URI left listed is deleted
                // at the next start, a finished save's document included.
                prefs.edit().putStringSet(PENDING_SAVES_KEY, next).commit()
            }
        }
    } catch (error: Exception) {
        // The next start sweeps what is still listed.
    }
}

/**
 * Remove a document a save did not finish. Best effort: a provider without
 * delete support refuses, and then the document is cut to zero bytes so no
 * part of the plaintext stays in it. Never throws.
 *
 * Also accepted: a provider whose URIs are paths gives the same URI to a
 * later document of the same name. A URI still listed after a crash (or
 * after both writes of [dropPendingSave] failed) can then name a document
 * saved since, and the sweep at the next start deletes that one.
 */
private fun discardDocument(resolver: ContentResolver, uri: Uri) {
    val deleted =
        try {
            DocumentsContract.deleteDocument(resolver, uri)
        } catch (error: Exception) {
            false
        }
    if (deleted) return
    try {
        resolver.openFileDescriptor(uri, "wt")?.close()
    } catch (error: Exception) {
        // Nothing more can be done here.
    }
}

/** Give back the persisted grant a save took on [uri]. Never throws. */
private fun releaseDocument(resolver: ContentResolver, uri: Uri) {
    try {
        resolver.releasePersistableUriPermission(
            uri,
            Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
        )
    } catch (error: Exception) {
        // No grant was held.
    }
}

/**
 * Delete every document a save of an earlier process left listed, then drop
 * it from the record. Each entry is handled under [pendingSavesLock] and
 * skipped when a save of this process is writing it: a provider whose URIs
 * are paths can hand a new save the URI of a document swept here. Runs on
 * [chunkedSaves]; never throws.
 */
private fun sweepPendingSaves(context: Context) {
    try {
        val listed =
            synchronized(pendingSavesLock) {
                (pendingSaves(context).getStringSet(PENDING_SAVES_KEY, null) ?: emptySet()).toList()
            }
        val resolver = context.contentResolver
        for (entry in listed) {
            synchronized(pendingSavesLock) {
                if (entry !in savesInFlight) {
                    try {
                        val uri = Uri.parse(entry)
                        discardDocument(resolver, uri)
                        releaseDocument(resolver, uri)
                    } catch (error: Exception) {
                        // Dropped all the same: a URI that cannot be read now never can.
                    }
                    val prefs = pendingSaves(context)
                    val next = HashSet(prefs.getStringSet(PENDING_SAVES_KEY, null) ?: emptySet())
                    if (next.remove(entry)) prefs.edit().putStringSet(PENDING_SAVES_KEY, next).commit()
                }
            }
        }
    } catch (error: Throwable) {
        // Tried again at the next start.
    }
}

/**
 * Whether the active network is metered. Unknown is metered: no
 * connectivity service, no active network or a failed query all answer
 * `true`.
 */
internal fun networkMeteredNow(context: Context): Boolean =
    try {
        val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        manager?.isActiveNetworkMetered ?: true
    } catch (error: Throwable) {
        true
    }

/** One thread per transfer that can run, so a slow cut delays no other. */
private val transferWatches = ScheduledThreadPoolExecutor(4).apply { removeOnCancelPolicy = true }

private const val WATCH_RUNNING = 0
private const val WATCH_DONE = 1
private const val WATCH_CUT = 2

/** The time limits of one transfer, looked at every [tickMs]. */
internal class TransferLimits(
    val totalMs: Long,
    val stallMs: Long = PROTECTED_WRITE_STALL_MS,
    val tickMs: Long = 5_000L,
)

/**
 * Cuts [connection] once its transfer is over one of [limits], and again at
 * every tick until [finish]: a cut before there is a socket does nothing. The
 * cut ends a connect, a TLS handshake, a read and a write alike.
 */
private class TransferWatch(
    private val connection: HttpURLConnection,
    private val limits: TransferLimits,
) {
    private val state = AtomicInteger(WATCH_RUNNING)
    private val begunAt = System.nanoTime()

    @Volatile private var writing = false

    @Volatile private var wroteAt = begunAt

    private val ticks =
        transferWatches.scheduleWithFixedDelay(
            { check() },
            limits.tickMs,
            limits.tickMs,
            TimeUnit.MILLISECONDS,
        )

    val isCut: Boolean
        get() = state.get() == WATCH_CUT

    /** Body bytes were taken (or are about to be offered). */
    fun wrote() {
        wroteAt = System.nanoTime()
        writing = true
    }

    fun wroteAll() {
        writing = false
    }

    /** The exchange is over. True when it was cut. */
    fun finish(): Boolean {
        ticks.cancel(false)
        return !state.compareAndSet(WATCH_RUNNING, WATCH_DONE)
    }

    private fun check() {
        val now = System.nanoTime()
        val over = now - begunAt >= TimeUnit.MILLISECONDS.toNanos(limits.totalMs)
        val stalled = writing && now - wroteAt >= TimeUnit.MILLISECONDS.toNanos(limits.stallMs)
        if (over || stalled) state.compareAndSet(WATCH_RUNNING, WATCH_CUT)
        if (!isCut) return
        try {
            connection.disconnect()
        } catch (error: Exception) {
            // the next tick tries again
        }
    }
}

/** Core's id rule: 1 to 32 ASCII letters and digits. */
private val PLAIN_ID = Regex("[A-Za-z0-9]{1,32}")

private const val MAX_TRANSFER_URL = 2048

/**
 * The blobs url of a channel: https, any host (as in [E2eePlugin]'s
 * `openAutumn`), an optional port, the path Autumn is mounted under (plain
 * segments; `/media` in production), then exactly `/protected/<id>/blobs`. No
 * user info, query, fragment, percent-encoding, dot or empty segment.
 */
private val PROTECTED_BLOBS_URL =
    Regex(
        "[Hh][Tt][Tt][Pp][Ss]://(?:[A-Za-z0-9._-]{1,253}|\\[[0-9A-Fa-f:.]{2,45}\\])(?::[0-9]{1,5})?" +
            "(?:/[A-Za-z0-9_-][A-Za-z0-9._~-]*)*/protected/([A-Za-z0-9]{1,32})/blobs",
    )

/** Whether [url] is the blobs url of exactly [channelId]. */
internal fun isProtectedBlobsUrl(url: String, channelId: String): Boolean =
    url.length <= MAX_TRANSFER_URL &&
        PROTECTED_BLOBS_URL.matchEntire(url)?.groupValues?.get(1) == channelId

/** The url of one blob under a checked blobs url, null for an id that is none. */
internal fun protectedBlobUrl(blobsUrl: String, blobId: String): String? =
    if (PLAIN_ID.matches(blobId)) blobsUrl + "/" + blobId else null

/** The two headers the SDK authenticates with; nothing else can be set. */
internal fun isProtectedAuthHeader(name: String): Boolean =
    name == "X-Session-Token" || name == "X-Bot-Token"

/** A token: visible ASCII, so it can neither end nor add a header. */
internal fun isProtectedAuthValue(value: String): Boolean =
    value.length in 1..1024 && value.all { it in '!'..'~' }

/**
 * The base64 of a file being prepared, out of the call's argument object:
 * `resolveText` serializes that object, and a 27 MB string would be copied
 * several times there for nothing. Serializes as an empty string.
 */
internal class HeldFileBody(val base64: String) {
    override fun toString(): String = ""
}

/**
 * One HTTP answer of a file transfer. [status] 0 = no answer. [body] is the
 * answer text (an upload, or a fetch that did not answer 200), null when it
 * is empty, unreadable or over [MAX_PROTECTED_ANSWER]. [bytes] is the body of
 * a fetch that answered 200, null when it is over the expected length.
 */
internal class ProtectedAnswer(
    val status: Int,
    val body: String? = null,
    val bytes: ByteArray? = null,
)

/**
 * Reads [input] to its end into one buffer of [max] bytes; null when there is
 * more. Nothing past [max] is kept. Throws once [stop] says so: a body that
 * never ends must not depend on the cut alone.
 */
internal fun readWithin(input: InputStream, max: Int, stop: () -> Boolean = { false }): ByteArray? {
    val buffer = ByteArray(max)
    var filled = 0
    while (filled < max) {
        if (stop()) throw IOException("stopped")
        val read = input.read(buffer, filled, max - filled)
        if (read < 0) return buffer.copyOf(filled)
        filled += read
    }
    return if (input.read() < 0) buffer else null
}

/**
 * The body of a 2xx answer, at most [max] bytes of it; null when it is longer.
 * Throws when it ends before its declared length: not every HTTP stack does.
 */
private fun readBody(connection: HttpURLConnection, max: Int, watch: TransferWatch): ByteArray? {
    val bytes = connection.inputStream.use { readWithin(it, max) { watch.isCut } } ?: return null
    if (connection.contentLengthLong > bytes.size) throw IOException("body ended early")
    return bytes
}

/** The text of an answer body (error answers included); null as in [ProtectedAnswer]. */
private fun answerText(connection: HttpURLConnection, status: Int, watch: TransferWatch): String? =
    try {
        val input = if (status >= 400) connection.errorStream else connection.inputStream
        input?.use { readWithin(it, MAX_PROTECTED_ANSWER) { watch.isCut } }
            ?.toString(Charsets.UTF_8)
            ?.takeIf { it.isNotEmpty() }
    } catch (error: IOException) {
        null
    }

/**
 * Runs one exchange under [limits]; any failure of the network or of HTTP
 * itself is status 0, and so is a 2xx that was cut (its body may have looked
 * like it ended). Any other answer keeps its status: a 429 counts even when
 * its body was cut.
 */
private inline fun exchange(
    connection: HttpURLConnection,
    limits: TransferLimits,
    body: (TransferWatch) -> ProtectedAnswer,
): ProtectedAnswer {
    val watch = TransferWatch(connection, limits)
    var cut = false
    val answer =
        try {
            body(watch)
        } catch (error: Exception) {
            ProtectedAnswer(0)
        } finally {
            cut = watch.finish()
            connection.disconnect()
        }
    return if (cut && answer.status in 200..299) ProtectedAnswer(0) else answer
}

/**
 * POST one ciphertext as the only part of a multipart body, once. Streamed
 * with a fixed length, so the HTTP stack can neither buffer nor re-send it.
 * The caller has opened the connection and set the auth header.
 */
internal fun postProtectedBlob(
    connection: HttpURLConnection,
    ciphertext: ByteArray,
    limits: TransferLimits = TransferLimits(PROTECTED_UPLOAD_TOTAL_MS),
): ProtectedAnswer = exchange(connection, limits) { watch ->
    val boundary = "sloga-e2ee-" + System.nanoTime()
    val head =
        (
            "--" + boundary + "\r\n" +
                "Content-Disposition: form-data; name=\"file\"; filename=\"blob\"\r\n" +
                "Content-Type: application/octet-stream\r\n\r\n"
        ).toByteArray(Charsets.US_ASCII)
    val tail = ("\r\n--" + boundary + "--\r\n").toByteArray(Charsets.US_ASCII)

    connection.requestMethod = "POST"
    connection.doOutput = true
    connection.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary)
    connection.setRequestProperty("x-blob-length", ciphertext.size.toString())
    connection.setFixedLengthStreamingMode(head.size.toLong() + ciphertext.size + tail.size)
    // Connects: a failure here ends the attempt.
    val body = connection.outputStream
    try {
        body.use { out ->
            watch.wrote()
            out.write(head)
            var at = 0
            while (at < ciphertext.size) {
                if (watch.isCut) throw IOException("stopped")
                val length = minOf(PROTECTED_WRITE_CHUNK, ciphertext.size - at)
                out.write(ciphertext, at, length)
                watch.wrote()
                at += length
            }
            out.write(tail)
        }
    } catch (error: IOException) {
        if (watch.isCut) throw error
        // A server may answer (429, 413) and close before it has read the
        // whole body; that answer is read below, or there is none.
    } finally {
        watch.wroteAll()
    }

    val status = connection.responseCode
    when {
        status <= 0 -> ProtectedAnswer(0)
        // A 201 whose body breaks is an answer that was lost: status 0.
        status == 201 ->
            ProtectedAnswer(
                201,
                body = readBody(connection, MAX_PROTECTED_ANSWER, watch)?.toString(Charsets.UTF_8),
            )
        else -> ProtectedAnswer(status, body = answerText(connection, status, watch))
    }
}

/**
 * GET one blob, once, keeping at most [expected] bytes of it. A 200 whose
 * `Content-Length` or body is longer has null bytes. A connection that breaks
 * in the middle of the body is status 0.
 */
internal fun getProtectedBlob(
    connection: HttpURLConnection,
    expected: Int,
    limits: TransferLimits = TransferLimits(PROTECTED_FETCH_TOTAL_MS),
): ProtectedAnswer = exchange(connection, limits) { watch ->
    connection.requestMethod = "GET"
    connection.setRequestProperty("Accept-Encoding", "identity")
    val status = connection.responseCode
    when {
        status <= 0 -> ProtectedAnswer(0)
        status != 200 -> ProtectedAnswer(status, body = answerText(connection, status, watch))
        connection.contentLengthLong > expected -> ProtectedAnswer(200)
        else -> ProtectedAnswer(200, bytes = readBody(connection, expected, watch))
    }
}

/**
 * How long a declined group-growth dialog keeps that conversation from
 * prompting again: the desktop `GROWTH_DECLINE_LOCKOUT` (e2ee-core
 * `shell.rs`). A webview that re-asks in a loop gets `busy` rather than a
 * fresh dialog for the user to click through.
 */
private const val GROWTH_DECLINE_LOCKOUT_MS: Long = 30_000L

/**
 * How long a declined mark-verified or accept-new-key dialog keeps that PEER
 * from prompting again for the same action: the desktop
 * `IDENTITY_DECLINE_LOCKOUT` (e2ee-core `shell.rs`). Keyed per peer user
 * (`verify:<user>` / `accept:<user>`), not per device, so a
 * webview cycling device ids gets `busy` rather than a fresh dialog. Its own
 * constant and map, separate from the growth lockout.
 */
private const val IDENTITY_DECLINE_LOCKOUT_MS: Long = 30_000L

/**
 * How long a group-growth dialog's confirm button stays disabled after the
 * dialog shows (tapjacking). A tap the user aimed at whatever was on screen
 * before the dialog appeared, or one a hostile overlay times to its arrival,
 * lands on a disabled button instead of committing. The button also ignores
 * touches while another window covers it (`filterTouchesWhenObscured`).
 */
private const val GROWTH_CONFIRM_DELAY_MS: Long = 700L

/**
 * The same input delay for the plaintext-direction dialogs (`downgrade`,
 * `confirmPeerDowngradeAccept` and the call downgrade). Equal to
 * [GROWTH_CONFIRM_DELAY_MS], under its own name so tuning one is a visible
 * decision about the other.
 */
private const val DOWNGRADE_CONFIRM_DELAY_MS: Long = GROWTH_CONFIRM_DELAY_MS

/**
 * Command names the generic `call()` refuses before it dispatches anything,
 * with the same rejection as an unknown name. Each has a dedicated
 * `@PluginMethod` behind a native dialog, and an arm for it in `call()`
 * would skip that dialog. `e2ee_split_begin` is listed by name because its
 * engine call (`splitStage`) is NOT confirm-gated in Rust: only
 * [E2eePlugin.splitBegin]'s positive button may reach it.
 */
internal val GENERIC_CALL_REFUSED: Set<String> = setOf("e2ee_split_begin")

/**
 * Whether this app offers owner recovery of a protected channel. The library
 * always has the commands, so this is the only thing that keeps them off.
 * It stays `false` until the recovery dialog's pages have been shown on an
 * Android device and looked at, with ten long names on a page and pages of
 * different heights: a dialog nobody has seen is not a check. Turning it on
 * needs no new library.
 *
 * Off, the capability answers `0` and a recovery can't be started: preview
 * and commit are refused before the engine is asked. Abandon and cancel work
 * either way, so a recovery an earlier build left pending can still be given
 * up.
 */
internal const val OWNER_RECOVERY_DIALOG_CHECKED = false

/**
 * The refusal of a command that starts a recovery, or null while recovery is
 * [offered]: the answer of a shell without the command (the desktop shell's).
 */
internal fun ownerRecoveryRefusal(offered: Boolean): String? =
    if (offered) null else "{\"type\":\"invalid_argument\",\"field\":\"command\"}"

/**
 * The page event for message rows the core removed (Slice 1, plan F6), the
 * desktop event of the same name: `{removed: [[conversation, id], ...]}`, ids
 * only, never content, and nothing when no row was removed. The webview takes
 * it as a cache hint (it re-reads each id and never makes a network call
 * from it). Emitted only from the four `call()` arms whose results report
 * removed rows: `e2ee_decrypt`, `e2ee_delete_for_everyone` and `e2ee_sweep`
 * (the result's top-level `removed`) and `e2ee_delete_messages` (the bare ids
 * it returns, paired with its `conversation` argument). `removed` in any
 * other result lists devices or user ids and is never read for this.
 */
internal const val MESSAGES_REMOVED_EVENT = "e2ee-messages-removed"

/**
 * The page event for a chunked download's progress, the desktop event of the
 * same name: `{local_id, done, total, phase}`, counts and the core's phase word
 * (`rehash`, `fetch` or `verify`; `save` for a streamed save; `hash`, then
 * `upload` for a large file's upload) only. DM and channel files alike.
 */
internal const val ATTACHMENT_PROGRESS_EVENT = "e2ee-attachment-progress"

/**
 * `allowDirect` as the page sent it: only a JSON `true` lets the core use the
 * direct store transport. Absent, null, the string "true", a number or
 * anything else is `false`, never an error and never `true` (the desktop
 * shells' rule).
 */
internal fun allowDirectArg(data: JSObject): Boolean = data.opt("allowDirect") == true

/**
 * `confirmed` as the page sent it (the user tapped to download a file above
 * the core's confirm maximum): the same rule as [allowDirectArg], only a JSON
 * `true` is `true`.
 */
internal fun confirmedArg(data: JSObject): Boolean = data.opt("confirmed") == true

/** Whether the generic `call()` refuses [name] outright (see [GENERIC_CALL_REFUSED]). */
internal fun genericCallRefuses(name: String): Boolean = name in GENERIC_CALL_REFUSED

/**
 * Whether a keyguard reading stops a plaintext confirm. `true` is a locked
 * phone. `null` is a reading that could not be taken (no keyguard service, or
 * the query threw), and it stops the confirm as well: only a definite "not
 * locked" lets one through.
 */
internal fun keyguardBlocks(locked: Boolean?): Boolean = locked != false

/**
 * Capacitor bridge for the native E2EE layer (slice 4) — the Android analog
 * of the desktop Tauri command surface (`src-tauri/src/e2ee.rs`).
 *
 * The webview is a COURIER: commands accept/return only public bundles,
 * envelopes, ciphertext ids and decrypted-for-display content; key material
 * never crosses the JS bridge in either direction. Errors are the core's
 * typed, scrubbed JSON, rejected verbatim so the webview bridge sees the
 * same error objects as on desktop.
 *
 * `call()` is the generic command allowlist — one explicit `when` arm per
 * command, mirroring the desktop allowlist; a command that is neither an
 * arm there nor one of the dedicated methods below does not exist. The
 * dedicated `@PluginMethod`s are NOT routed through `call()` (the list at
 * the end of its `when` names each command and why):
 *  - Methods behind a BLOCKING NATIVE dialog this plugin owns, so the
 *    webview can only REQUEST them and the change needs a physical tap on
 *    an OS dialog it cannot draw, dismiss or answer: `wipe` (design §9a /
 *    slice-2 gate MEDIUM #4), `downgrade`, `confirmPeerDowngradeAccept`,
 *    `callConfirmDowngrade`, the growth pair `enableGroup` /
 *    `addGroupMember`, the trust pair `markVerified` /
 *    `acceptIdentityChange`, the recovery-code flows `backupCreate` /
 *    `backupRotate` / `backupRestore`, and `splitBegin` (make this install
 *    a separate device; `call()` refuses `e2ee_split_begin` by name).
 *  - The seven protected-text dialog commands `textSeatListSign` /
 *    `textOwnerConfirmChange` / `textOwnerHandoverSign` /
 *    `textAuthoritySign` (S2) / `textSeatListRecoverCommit` /
 *    `textServerOwnerConfirm` / `textServerSeatsSign`, whose gate is
 *    in Rust: the native method runs the whole flow and asks
 *    [TextConfirmDialog] only when the user must answer.
 *  - `textCapability`, the webview's probe of the protected-text plane.
 *  - `attachmentUpload` / `attachmentFetch` move attachment CIPHERTEXT
 *    between the Rust core and Autumn natively, so multi-megabyte payloads
 *    never transit the JS bridge (and fetched bytes go straight into the
 *    core's mandatory digest verification).
 *  - `protectedAttachmentUpload` / `protectedAttachmentFetch` (S3) do the same
 *    for the files of protected channels. Of the twelve file commands
 *    `call()` has only capability, prepare, budget and release.
 *  - `attachmentFetchChunked` / `textAttachmentFetchChunked` /
 *    `attachmentFetchCancel` / `attachmentAckFlush` (Phase 4 slice 4): the
 *    core downloads a file over the chunked floor itself, to the autumn base
 *    [E2eeNative.engine] pinned when it built the engine. The pin is native
 *    setup and never a method of this plugin.
 *  - The large sends (Phase 4 send side): the stream steps of a file above
 *    20 MiB (`attachmentStreamBegin` / `Push` / `Finish` / `Abort` and their
 *    `textAttachmentStream*` channel twins), the core's own upload of it
 *    (`attachmentUploadLarge` / `textAttachmentUploadLarge`) with its
 *    cancel, discard, limits read and owed flush, the pending list and the
 *    two sender checks. The file never crosses the bridge whole, and the
 *    upload, like the chunked download, goes only to the pinned base.
 */
@CapacitorPlugin(name = "E2ee")
class E2eePlugin : Plugin() {
    /**
     * Engine calls run off Capacitor's single plugin-handler thread so a
     * slow upload cannot starve decrypts. The engine's internal mutex gives
     * mutual EXCLUSION, not FIFO ordering — decrypt ordering (ratchet order
     * = delivery order) is guaranteed by the JS-side `#decryptQueue` in
     * `e2ee.ts`, which chains and awaits each envelope before dispatching
     * the next. Any future caller invoking `e2ee_decrypt` outside that
     * queue would race the ratchet, so decrypts MUST stay serialized there.
     */
    private val executor: ExecutorService = Executors.newCachedThreadPool()

    private fun engine() = E2eeNative.engine(context)

    /**
     * Takes over [ATTACHMENT_PROGRESS_EVENT] for this page, and once per
     * process sweeps the documents of saves a killed process left half
     * written ([sweepPendingSaves], off main).
     */
    override fun load() {
        super.load()
        progressPlugin = this
        if (pendingSavesSwept.compareAndSet(false, true)) {
            val app = context.applicationContext
            try {
                chunkedSaves.execute { sweepPendingSaves(app) }
            } catch (error: RejectedExecutionException) {
                pendingSavesSwept.set(false)
            }
        }
    }

    /** Resolve with the engine's JSON payload under a single `json` key. */
    private fun resolveJson(call: PluginCall, json: String) {
        val result = JSObject()
        result.put("json", json)
        call.resolve(result)
    }

    /**
     * Reject with the core's scrubbed error JSON (the message IS the JSON;
     * the webview transport parses it back into the desktop-identical
     * error object). Anything that is not a typed core error degrades to
     * the least-informative variant — never a raw exception message.
     */
    private fun rejectScrubbed(call: PluginCall, error: Throwable) {
        val message = (error as? E2eeException)?.message
        val json =
            if (message != null && message.startsWith("{")) message
            else "{\"type\":\"crypto_failure\"}"
        call.reject(json)
    }

    /**
     * A call with a held file body (a prepare, and nothing else) waits for
     * [protectedPrepares]; an overlong one only comes to be refused, at once.
     */
    private fun run(call: PluginCall, body: () -> Unit) {
        val held = call.data.opt("plaintextBase64") as? HeldFileBody
        val prepares = held != null && held.base64.length <= MAX_PROTECTED_BASE64
        val pool = if (prepares) protectedPrepares else executor
        try {
            pool.execute {
                try {
                    body()
                } catch (error: Throwable) {
                    rejectScrubbed(call, error)
                }
            }
        } catch (error: RejectedExecutionException) {
            call.reject("{\"type\":\"attachment_busy\"}")
        }
    }

    /**
     * One protected-text `call()` arm (S7 D3/D4), run inside [run]: refuse
     * `unavailable` unless the live bridge is the main-frame-only
     * WebMessageListener (the legacy `addJavascriptInterface` bridge takes
     * calls from every frame of the page; S7 D9), then pass the whole call
     * object to [command] as one JSON string and resolve the core's JSON.
     */
    private fun resolveText(call: PluginCall, command: (String) -> String) {
        if (!MessageHandler.usingWebMessageListener) {
            throw E2eeException.Failure("{\"type\":\"unavailable\"}")
        }
        resolveJson(call, command(call.data.toString()))
    }

    /** Throws [ownerRecoveryRefusal] while owner recovery is off here. */
    private fun requireOwnerRecovery() {
        ownerRecoveryRefusal(OWNER_RECOVERY_DIALOG_CHECKED)?.let { throw E2eeException.Failure(it) }
    }

    private fun requireString(call: PluginCall, key: String): String =
        call.getString(key) ?: throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"$key\"}")

    /** A structured argument, re-serialized for the JSON FFI boundary. */
    private fun objectJson(call: PluginCall, key: String): String =
        call.getObject(key)?.toString()
            ?: throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"$key\"}")

    private fun arrayJson(call: PluginCall, key: String): String =
        call.getArray(key)?.toString()
            ?: throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"$key\"}")

    @PluginMethod
    fun call(call: PluginCall) {
        // `__cmd` (not `name`): command args spread at the top level, and
        // `name` is a legitimate argument of e2ee_attachment_prepare
        val name = call.getString("__cmd") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"__cmd\"}")
            return
        }
        // Dedicated dialog-backed commands never reach the `when` below,
        // whatever arms it grows (the unit test E2eeGenericCallTest pins it).
        if (genericCallRefuses(name)) {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"name\"}")
            return
        }

        if (name == "e2ee_text_attachment_prepare" || name == "e2ee_attachment_prepare") holdFileBody(call)

        run(call) {
            val engine = engine()
            when (name) {
                "e2ee_status" -> resolveJson(call, engine.status())
                // Pure filesystem check — does NOT open/provision the engine
                // (mirrors desktop `e2ee_is_provisioned`). The webview calls
                // this on connect before any status query so a fresh install
                // is not provisioned before key-backup RESTORE can run (design
                // §6.1). `engine()` only returns the lazy handle; the store is
                // opened by the FIRST engine op, and this is deliberately not
                // one of them.
                "e2ee_is_provisioned" ->
                    resolveJson(call, if (engine.isProvisioned()) "true" else "false")
                "e2ee_enable" -> resolveJson(call, engine.enable())
                "e2ee_mark_published" -> {
                    engine.markPublished()
                    resolveJson(call, "null")
                }
                "e2ee_replenish" ->
                    resolveJson(
                        call,
                        // Full-width unsigned (audit LOW-2): shares requireCount
                        // with the MLS replenish arm — no truncation/sign-wrap.
                        engine.replenish(requireCount(call, "serverRemaining")),
                    )
                "e2ee_sign_claim" ->
                    resolveJson(
                        call,
                        // sign_claim returns a bare string — JSON-quote it so
                        // the transport can uniformly JSON.parse the payload
                        org.json.JSONObject.quote(
                            engine.signClaim(
                                requireString(call, "sessionId"),
                                requireString(call, "nonce"),
                            ),
                        ),
                    )
                "e2ee_encrypt" ->
                    resolveJson(
                        call,
                        engine.encrypt(
                            requireString(call, "peerUserId"),
                            requireString(call, "selfUserId"),
                            call.getObject("peerBundle")?.toString(),
                            call.getObject("selfBundle")?.toString(),
                            requireString(call, "content"),
                            call.getArray("attachments")?.toList<String>() ?: emptyList(),
                        ),
                    )
                // The self id is its own argument from the webview and is never
                // read from the envelope, which is built from a server event.
                // Native records it trust-on-first-use as the store's owner.
                // Absent (an older frontend) passes null, and native then holds
                // own copies until the owner is known.
                // Its result reports the rows the core removed meanwhile (the
                // queue it drains); they are emitted before the resolve.
                "e2ee_decrypt" -> {
                    val json =
                        engine.decrypt(
                            objectJson(call, "envelope"),
                            call.getString("selfUserId"),
                        )
                    emitMessagesRemoved(removedRowsIn(json))
                    resolveJson(call, json)
                }
                "e2ee_history" ->
                    resolveJson(
                        call,
                        engine.history(
                            requireString(call, "peerUserId"),
                            call.getString("before"),
                            (call.getInt("limit") ?: 50).toUInt(),
                        ),
                    )
                "e2ee_send_mode" ->
                    resolveJson(call, engine.sendMode(requireString(call, "peerUserId")))
                "e2ee_conversation_state" ->
                    resolveJson(call, engine.conversationState(requireString(call, "peerUserId")))
                "e2ee_reconcile_devices" ->
                    resolveJson(
                        call,
                        engine.reconcileDevices(
                            requireString(call, "userId"),
                            arrayJson(call, "devices"),
                        ),
                    )
                // The call-plane listing pin. Reconcile alone can only upgrade
                // or re-affirm an EXISTING pin, so without this a device we
                // have never exchanged encrypted text with stays
                // UnknownIdentity, every admit aborts `leaf_unverifiable`, and
                // the call silently falls back to unencrypted —
                // `reconcileCallRoster`'s fail-closed catch swallows the
                // rejection, so the only symptom is a "Not encrypted" chip.
                // `devices` arrives as a JSON array; uniffi takes it as text.
                "e2ee_pin_call_identities" ->
                    resolveJson(
                        call,
                        engine.pinCallIdentities(
                            requireString(call, "selfUserId"),
                            requireString(call, "userId"),
                            requireStringList(call, "targets"),
                            arrayJson(call, "devices"),
                        ),
                    )
                "e2ee_handle_receipts" ->
                    resolveJson(call, engine.handleReceipts(arrayJson(call, "receipts")))
                "e2ee_device_removed" -> {
                    engine.deviceRemoved(
                        requireString(call, "userId"),
                        requireString(call, "deviceId"),
                    )
                    resolveJson(call, "null")
                }
                // ---- Timed messages and encrypted delete (Slice 1, plan F8) ----
                // The two sends take a REQUIRED `options` object, read only
                // through objectJson: absent, null or not an object is
                // invalid_argument{options}, never a default and never the
                // plain encrypt (a timed message must not leave as an ordinary
                // one). The core parses the object strictly. `attachments`,
                // when present, is a strict string list. None of the six
                // provisions a store: the Rust crate refuses, or answers
                // empty, on an unprovisioned one.
                "e2ee_encrypt_with" ->
                    resolveJson(
                        call,
                        engine.encryptWith(
                            requireString(call, "peerUserId"),
                            requireString(call, "selfUserId"),
                            call.getObject("peerBundle")?.toString(),
                            call.getObject("selfBundle")?.toString(),
                            requireString(call, "content"),
                            optionalStringList(call, "attachments"),
                            objectJson(call, "options"),
                        ),
                    )
                "e2ee_encrypt_group_with" ->
                    resolveJson(
                        call,
                        engine.encryptGroupWith(
                            requireString(call, "conversationId"),
                            requireString(call, "selfUserId"),
                            call.getArray("bundles")?.toString(),
                            requireString(call, "content"),
                            optionalStringList(call, "attachments"),
                            objectJson(call, "options"),
                        ),
                    )
                // Resolves the bare array of ids removed; each is paired with
                // `conversation` for the event.
                "e2ee_delete_messages" -> {
                    val conversation = requireString(call, "conversation")
                    val json = engine.deleteMessages(conversation, requireStringList(call, "ids"))
                    emitMessagesRemoved(removedIdsIn(conversation, json))
                    resolveJson(call, json)
                }
                // `ids` and `mids` are both required ([] when unused).
                "e2ee_delete_for_everyone" -> {
                    val json =
                        engine.deleteForEveryone(
                            requireString(call, "conversation"),
                            requireString(call, "selfUserId"),
                            call.getObject("peerBundle")?.toString(),
                            call.getObject("selfBundle")?.toString(),
                            requireStringList(call, "ids"),
                            requireStringList(call, "mids"),
                        )
                    emitMessagesRemoved(removedRowsIn(json))
                    resolveJson(call, json)
                }
                "e2ee_sweep" -> {
                    val json = engine.sweep()
                    emitMessagesRemoved(removedRowsIn(json))
                    resolveJson(call, json)
                }
                "e2ee_newest_message" ->
                    resolveJson(call, engine.newestMessage(requireString(call, "conversation")))
                // ---- Message status receipts (Slice 3, plan F8) ----
                // Arguments go through as they came: the two pointers are
                // optional strings (absent or JSON null is null; any other
                // non-string is invalid_argument, never a quiet null) and
                // `resend` is a required boolean with no default. Nothing is
                // decided here: who may receive a receipt, the pointer rules,
                // the resend floor and the padding are the core's, and
                // neither command provisions a store (the Rust crate answers
                // not_enabled and {"moved":false} on an unprovisioned one).
                // Neither result reports removed rows, so neither emits.
                "e2ee_send_receipts" ->
                    resolveJson(
                        call,
                        engine.sendReceipts(
                            requireString(call, "conversation"),
                            requireString(call, "selfUserId"),
                            optionalString(call, "deliveredTo"),
                            optionalString(call, "openedTo"),
                            requireBoolean(call, "resend"),
                        ),
                    )
                "e2ee_confirm_receipts" ->
                    resolveJson(
                        call,
                        engine.confirmReceipts(
                            requireString(call, "conversation"),
                            optionalString(call, "deliveredTo"),
                            optionalString(call, "openedTo"),
                        ),
                    )
                "e2ee_attachment_prepare" -> resolveJson(call, attachmentPrepare(engine, call))
                "e2ee_attachment_attach_blob" -> {
                    engine.attachmentAttachBlob(
                        requireString(call, "localId"),
                        requireString(call, "blobId"),
                    )
                    resolveJson(call, "null")
                }
                "e2ee_attachment_mark_unavailable" -> {
                    engine.attachmentMarkUnavailable(
                        requireString(call, "localId"),
                        call.getBoolean("expired") ?: false,
                    )
                    resolveJson(call, "null")
                }
                "e2ee_attachment_recipients" ->
                    resolveJson(
                        call,
                        engine.attachmentRecipients(
                            requireString(call, "peerUserId"),
                            requireString(call, "selfUserId"),
                        ),
                    )
                // ---- Group DMs, verification, downgrade (slice 5) ----
                "e2ee_send_mode_group" ->
                    resolveJson(call, engine.sendModeGroup(requireString(call, "conversationId")))
                // The one plaintext-direction transition with NO native dialog
                // (desktop `e2ee_acknowledge_group_plaintext` parity). It only
                // records that the user chose plaintext for a group this device
                // holds NO conversation row for: the core refuses the ack once
                // any row exists, so no encrypted conversation is reachable from
                // here, and the webview already owns the plaintext POST it
                // unblocks. `expected` goes through the core's one strict
                // parser; nothing is mapped here. Never provisions a store.
                "e2ee_acknowledge_group_plaintext" -> {
                    // No native dialog stands in front of this one, so a
                    // locked phone is refused here, before the core is asked.
                    // The prompt reads only two `invalid_argument` refusals as
                    // the group having changed. `declined` is neither, so the
                    // prompt stays up, shows an error and nothing is recorded.
                    if (keyguardBlocksNow()) {
                        throw E2eeException.Failure("{\"type\":\"declined\"}")
                    }
                    engine.acknowledgeGroupPlaintext(
                        requireString(call, "conversationId"),
                        requireString(call, "expected"),
                    )
                    resolveJson(call, "null")
                }
                "e2ee_encrypt_group" ->
                    resolveJson(
                        call,
                        engine.encryptGroup(
                            requireString(call, "conversationId"),
                            requireString(call, "selfUserId"),
                            call.getArray("bundles")?.toString(),
                            requireString(call, "content"),
                            call.getArray("attachments")?.toList<String>() ?: emptyList(),
                        ),
                    )
                "e2ee_group_reconcile" ->
                    resolveJson(
                        call,
                        engine.groupReconcile(
                            requireString(call, "conversationId"),
                            call.getArray("displayed")?.toList<String>() ?: emptyList(),
                            requireString(call, "selfUserId"),
                        ),
                    )
                "e2ee_group_state" ->
                    resolveJson(call, engine.groupState(requireString(call, "conversationId")))
                "e2ee_safety_number" ->
                    resolveJson(
                        call,
                        engine.safetyNumber(
                            requireString(call, "selfUserId"),
                            requireString(call, "peerUserId"),
                            requireString(call, "deviceId"),
                        ),
                    )
                "e2ee_confirm_peer_downgrade" -> {
                    // DECLINE only. Accepting moves the conversation to
                    // plaintext, which takes a tap on the dialog behind
                    // `confirmPeerDowngradeAccept`; a webview asking for it
                    // here is refused, never silently accepted.
                    if (call.getBoolean("accept") == true) {
                        throw E2eeException.Failure(
                            "{\"type\":\"invalid_argument\",\"field\":\"accept\"}",
                        )
                    }
                    engine.confirmPeerDowngrade(
                        requireString(call, "conversationId"),
                        false,
                    )
                    resolveJson(call, "null")
                }
                "e2ee_resend_downgrade" ->
                    resolveJson(
                        call,
                        engine.resendDowngrade(
                            requireString(call, "conversationId"),
                            requireString(call, "selfUserId"),
                            call.getArray("bundles")?.toString(),
                        ),
                    )
                "e2ee_mark_downgrade_delivered" -> {
                    engine.markDowngradeDelivered(requireString(call, "conversationId"))
                    resolveJson(call, "null")
                }
                "e2ee_pending_downgrades" ->
                    resolveJson(call, engine.pendingDowngrades())
                "e2ee_attachment_recipients_group" ->
                    resolveJson(
                        call,
                        engine.attachmentRecipientsGroup(
                            requireString(call, "conversationId"),
                            requireString(call, "selfUserId"),
                        ),
                    )
                // ---- Key backup & recovery (slice 5.5) ----
                // Ciphertext-only / no-code commands go through the generic
                // allowlist, exactly like the desktop main-window commands. The
                // code-BEARING flows (create / rotate / restore) are NOT here —
                // they are dedicated native-dialog methods below (wipe parity),
                // so the recovery code never reaches the generic `call()` path
                // and never crosses back to the webview.
                "e2ee_backup_status" -> resolveJson(call, engine.backupStatus())
                "e2ee_backup_refresh_if_due" ->
                    resolveJson(call, engine.backupRefreshIfDue(requireString(call, "userId")))
                "e2ee_backup_mark_uploaded" -> {
                    val generation =
                        call.getInt("generation")
                            ?: throw E2eeException.Failure(
                                "{\"type\":\"invalid_argument\",\"field\":\"generation\"}",
                            )
                    engine.backupMarkUploaded(generation.toLong())
                    resolveJson(call, "null")
                }
                "e2ee_backup_forget_local" -> {
                    engine.backupForgetLocal()
                    resolveJson(call, "null")
                }
                // §6.4 durable re-enroll self-heal (design §8 HIGH-1): re-derive
                // the post-restore FIRST-publish payload on demand for a device
                // stranded provisioned-but-unpublished (its server row revoked
                // while dead, then the re-enroll prompt dismissed / the app
                // restarted before finishing). Public key material only (same
                // shape as e2ee_enable), re-callable, and it never touches the
                // recovery CODE — so it belongs on this ciphertext-only
                // allowlist, not with the code-bearing dialog methods below. The
                // restore dialog no longer calls postRestoreRekey (a restore
                // now makes a new, unpublished device that e2ee_enable
                // publishes); this arm stays for stores older builds restored.
                "e2ee_backup_rederive_republish" ->
                    resolveJson(call, engine.postRestoreRekey())
                // ---- Separate device (multi-device plan D5) ----
                // Steps 2 and 3 of a split whose stage only the dedicated
                // splitBegin dialog can create (e2ee_split_begin is refused
                // above). Commit makes that confirmed, server-accepted stage
                // this install's (no stage held: invalid_argument `split`);
                // discard drops it. Neither mints anything or prompts, as on
                // desktop, where both are generic commands too.
                "e2ee_split_commit" -> {
                    engine.splitCommit()
                    resolveJson(call, "null")
                }
                "e2ee_split_discard" -> {
                    engine.splitDiscard()
                    resolveJson(call, "null")
                }
                // ---- Media E2EE — MLS call control plane (slice 6.7a) ----
                // Public wire shapes / opaque ciphertext in and out, 1:1 with
                // the desktop Tauri surface (`src-tauri/src/e2ee.rs`). The one
                // secret-bearing command is `e2ee_call_frame_keys` (the
                // documented section 7.2 egress). Three arms additionally emit
                // the `callKeysChanged` event (the desktop
                // `e2ee:call-keys-changed` analog) on a local epoch advance —
                // see `emitKeysChanged` / `emitFromOutcome`.
                "e2ee_call_create" -> {
                    val json =
                        engine.mlsCallCreate(
                            requireString(call, "channelId"),
                            requireString(call, "userId"),
                            call.getString("supersedes"),
                        )
                    // Epoch 0 established locally; the creator's own frame key
                    // is derivable (matches the desktop create emit).
                    parseGroupId(json)?.let { emitKeysChanged(it, 0L) }
                    resolveJson(call, json)
                }
                "e2ee_call_join_intent" ->
                    resolveJson(
                        call,
                        engine.mlsCallJoinIntent(
                            requireString(call, "groupId"),
                            // The USER-intended channel, T-15-bound in the
                            // shared JS `callJoinIntent` before this call.
                            requireString(call, "channelId"),
                            requireString(call, "userId"),
                        ),
                    )
                "e2ee_call_verify_join_intent" -> {
                    engine.mlsCallVerifyJoinIntent(objectJson(call, "request"))
                    resolveJson(call, "null")
                }
                "e2ee_call_admit" ->
                    resolveJson(
                        call,
                        engine.mlsCallAdmit(
                            objectJson(call, "request"),
                            objectJson(call, "claimed"),
                        ),
                    )
                "e2ee_call_process" -> {
                    val json =
                        engine.mlsCallProcess(
                            objectJson(call, "envelope"),
                            requireString(call, "userId"),
                        )
                    // Emit ONLY on an actual epoch advance (a joined Welcome or
                    // an applied commit), never a duplicate — gated on `kind`.
                    emitFromOutcome(json, onlyEpochAdvancing = true)
                    resolveJson(call, json)
                }
                "e2ee_call_commit_won" -> {
                    val json =
                        engine.mlsCallCommitWon(
                            requireString(call, "groupId"),
                            requireLong(call, "wonEpoch"),
                        )
                    // A won commit always advances the epoch (desktop emits
                    // unconditionally here).
                    emitFromOutcome(json, onlyEpochAdvancing = false)
                    resolveJson(call, json)
                }
                "e2ee_call_commit_lost" -> {
                    engine.mlsCallCommitLost(requireString(call, "groupId"))
                    resolveJson(call, "null")
                }
                "e2ee_call_pending_commit_epoch" ->
                    resolveJson(
                        call,
                        engine.mlsCallPendingCommitEpoch(requireString(call, "groupId")),
                    )
                "e2ee_call_leave_cleanup" -> {
                    engine.mlsCallLeaveCleanup(requireString(call, "groupId"))
                    resolveJson(call, "null")
                }
                "e2ee_call_local_groups" ->
                    // The rejoin plan's startup existence probe (desktop
                    // `e2ee_call_local_groups` parity). Without this arm the
                    // webview's probe was rejected as an unknown command, the
                    // startup fresh-rejoin wipe was skipped, and a rejoin over
                    // surviving local group state degraded loud on every try.
                    resolveJson(
                        call,
                        engine.mlsCallLocalGroups(requireString(call, "channelId")),
                    )
                "e2ee_call_heartbeat" ->
                    resolveJson(call, engine.mlsCallHeartbeat(requireString(call, "groupId")))
                "e2ee_call_remove" ->
                    resolveJson(
                        call,
                        engine.mlsCallRemove(
                            requireString(call, "groupId"),
                            requireString(call, "targetUserId"),
                            requireString(call, "targetDeviceId"),
                        ),
                    )
                "e2ee_call_state" ->
                    resolveJson(call, engine.mlsCallState(requireString(call, "groupId")))
                "e2ee_call_frame_keys" ->
                    // THE documented section-7.2 egress: HKDF key MATERIAL for
                    // the LiveKit worker. `loggingBehavior: "none"` keeps this
                    // out of logcat — a REQUIRED control on this path.
                    resolveJson(call, engine.mlsCallFrameKeys(requireString(call, "groupId")))
                "e2ee_call_non_enrolled" ->
                    resolveJson(
                        call,
                        engine.mlsCallNonEnrolled(
                            requireString(call, "groupId"),
                            // REQUIRED (plan-audit LOW-5): a missing array must
                            // NOT default to empty — that would compute
                            // non_enrolled = [] off a key typo. Desktop Tauri
                            // hard-errors on a missing arg; match it.
                            requireStringList(call, "sfuParticipants"),
                        ),
                    )
                "e2ee_call_clear_downgrade" -> {
                    engine.mlsCallClearDowngradeConfirmed(requireString(call, "groupId"))
                    resolveJson(call, "null")
                }
                "e2ee_call_announce" ->
                    // Confirm-gated in the CORE (`mls_not_confirmed`): a
                    // compromised webview can re-request an announce but never
                    // originate one for an unconfirmed call.
                    resolveJson(
                        call,
                        engine.mlsCallAnnounce(
                            requireString(call, "groupId"),
                            requireString(call, "userId"),
                        ),
                    )
                "e2ee_mls_publish_key_packages" ->
                    resolveJson(
                        call,
                        engine.mlsPublishKeyPackages(requireString(call, "userId")),
                    )
                "e2ee_mls_replenish" ->
                    resolveJson(
                        call,
                        engine.mlsReplenish(
                            requireString(call, "userId"),
                            // Full-width unsigned (audit LOW-2): a >2^31 count
                            // must not truncate, a negative must not wrap.
                            requireCount(call, "serverRemaining"),
                        ),
                    )
                "e2ee_mls_expire_key_packages" -> {
                    engine.mlsExpireKeyPackages()
                    resolveJson(call, "null")
                }
                // Which account this store belongs to (S7 D3): a JSON string,
                // or `null` for a fresh or unprovisioned store. Quoted exactly
                // like iOS, so the webview's store-owner check parses it
                // unchanged; a bare id would fail JSON.parse and leave the
                // owner UNKNOWN.
                "e2ee_store_owner" -> {
                    val owner = engine.storeOwner()
                    resolveJson(call, owner?.let { org.json.JSONObject.quote(it) } ?: "null")
                }
                // ---- Protected channels: the text plane (S7 D3/D4) ----
                // The 19 commands with no dialog. Each passes the whole call
                // object as one JSON string (the core parses it into the
                // command's argument struct; `__cmd` rides along) and resolves
                // the core's JSON. Every arm goes through [resolveText], which
                // refuses `unavailable` unless the bridge is the main-frame
                // WebMessageListener. None emits `callKeysChanged`: a text
                // outcome has the call outcome's field names, so an emit here
                // would fire call key events for a text group.
                "e2ee_mls_group_kind" -> resolveText(call) { engine.mlsGroupKind(it) }
                "e2ee_text_group_create" -> resolveText(call) { engine.textGroupCreate(it) }
                "e2ee_text_join" -> resolveText(call) { engine.textJoin(it) }
                "e2ee_text_admit" -> resolveText(call) { engine.textAdmit(it) }
                "e2ee_text_process" -> resolveText(call) { engine.textProcess(it) }
                "e2ee_text_commit_won" -> resolveText(call) { engine.textCommitWon(it) }
                "e2ee_text_commit_lost" -> resolveText(call) { engine.textCommitLost(it) }
                "e2ee_text_pending_commit" -> resolveText(call) { engine.textPendingCommit(it) }
                "e2ee_text_encrypt" -> resolveText(call) { engine.textEncrypt(it) }
                "e2ee_text_decrypt" -> resolveText(call) { engine.textDecrypt(it) }
                "e2ee_text_seat_list_verify" -> resolveText(call) { engine.textSeatListVerify(it) }
                "e2ee_text_owner_pin_state" -> resolveText(call) { engine.textOwnerPinState(it) }
                "e2ee_text_remove" -> resolveText(call) { engine.textRemove(it) }
                "e2ee_text_update" -> resolveText(call) { engine.textUpdate(it) }
                "e2ee_text_state" -> resolveText(call) { engine.textState(it) }
                "e2ee_text_mark_left" -> resolveText(call) { engine.textMarkLeft(it) }
                "e2ee_text_pin_own_devices" -> resolveText(call) { engine.textPinOwnDevices(it) }
                // History (S4): build the link this device may publish for an
                // epoch, and import one batch of walk steps. Neither shows a
                // dialog and neither writes to the server. The core decodes
                // the whole argument object and refuses a missing or
                // malformed key with `invalid_argument`; nothing is read,
                // defaulted or logged here. An import can take a while (up to
                // 200 link rows, a key derivation per epoch); it runs on
                // [executor] like every arm.
                "e2ee_text_history_link_build" -> resolveText(call) { engine.textHistoryLinkBuild(it) }
                "e2ee_text_history_import" -> resolveText(call) { engine.textHistoryImport(it) }
                // Protected channel files (S3): the four file commands that
                // carry no ciphertext, fetch target or blob id.
                "e2ee_text_attachment_capability" -> resolveText(call) { engine.textAttachmentCapability() }
                "e2ee_text_attachment_prepare" -> resolveText(call) { textAttachmentPrepare(engine, call) }
                "e2ee_text_attachment_budget" -> resolveText(call) { engine.textAttachmentBudget(it) }
                "e2ee_text_attachment_release" -> resolveText(call) { engine.textAttachmentRelease(it) }
                // Owner recovery: everything but the commit, which is a
                // dialog method. While it is off ([OWNER_RECOVERY_DIALOG_CHECKED])
                // the capability is this app's own `0` and preview is refused;
                // giving a pending recovery up is not. Cancel takes no
                // argument and never opens the store: the page sends it on
                // every load.
                "e2ee_text_recovery_capability" ->
                    resolveText(call) { if (OWNER_RECOVERY_DIALOG_CHECKED) engine.textRecoveryCapability() else "0" }
                "e2ee_text_seat_list_recover_preview" ->
                    resolveText(call) {
                        requireOwnerRecovery()
                        engine.textSeatListRecoverPreview(it)
                    }
                "e2ee_text_seat_list_recover_abandon" ->
                    resolveText(call) { engine.textSeatListRecoverAbandon(it) }
                "e2ee_text_seat_list_recover_cancel" ->
                    resolveText(call) { engine.textSeatListRecoverCancel() }
                // Protected servers: the three commands that ask nothing. The
                // capability takes no argument and opens no store.
                "e2ee_text_server_pin" -> resolveText(call) { engine.textServerPin(it) }
                "e2ee_text_server_map" -> resolveText(call) { engine.textServerMap(it) }
                "e2ee_text_server_capability" -> resolveText(call) { engine.textServerCapability() }
                // NOT here by design:
                // the other eight file commands of protected channels: the
                // bytes, the blob ids and the fetch state stay native (the
                // protectedAttachmentUpload / protectedAttachmentFetch methods
                // below), render is the WebView interceptor's, and Android has
                // no export;
                // e2ee_text_seat_list_sign, e2ee_text_owner_confirm_change,
                // e2ee_text_owner_handover_sign, e2ee_text_authority_sign,
                // e2ee_text_seat_list_recover_commit,
                // e2ee_text_server_owner_confirm and
                // e2ee_text_server_seats_sign
                // (each may need a native dialog the Rust flow asks for, and
                // the last four always do: the dedicated textSeatListSign /
                // textOwnerConfirmChange / textOwnerHandoverSign /
                // textAuthoritySign / textSeatListRecoverCommit /
                // textServerOwnerConfirm / textServerSeatsSign methods
                // below); e2ee_mark_verified +
                // e2ee_accept_identity_change (they raise how far this device
                // trusts a peer's keys: "verified by you", or a new key that
                // then receives their messages; so they are native-dialog-gated
                // like growth: the dedicated markVerified / acceptIdentityChange
                // methods below, whose commit is bound to the keys the dialog
                // showed);
                // e2ee_enable_group + e2ee_add_group_member
                // (they grow an encrypted group's audience on every member's
                // device, so they are native-dialog-gated like downgrade: the
                // dedicated enableGroup / addGroupMember methods below);
                // e2ee_wipe + e2ee_downgrade +
                // e2ee_confirm_peer_downgrade-ACCEPT (native dialog methods;
                // the generic `confirm_peer_downgrade` arm above only handles
                // DECLINE — the JS transport routes accept + downgrade to the
                // dedicated dialog methods below);
                // e2ee_attachment_ciphertext / e2ee_attachment_store (bytes
                // stay native — see attachmentUpload / attachmentFetch),
                // open_attachment_for_render (WebView interceptor only);
                // backupCreate / backupRotate / backupRestore (the recovery
                // CODE is displayed/entered in a native dialog — dedicated
                // methods below, wipe parity; never routed through call()).
                //
                // e2ee_call_confirm_downgrade (native downgrade dialog —
                // dedicated `callConfirmDowngrade` method below, wipe parity;
                // the plaintext-direction transition needs a physical tap) and
                // its arming primitive `mls_call_mark_downgrade_confirmed`
                // (reachable ONLY from that dialog's confirm click — a webview
                // that could arm the announce gate directly would reduce the
                // dialog to decoration; the core `mls_not_confirmed` gate is
                // the backstop).
                //
                // e2ee_split_begin (stages a new device identity: the
                // dedicated `splitBegin` dialog method below; refused by name
                // before this `when`, see GENERIC_CALL_REFUSED).
                //
                // e2ee_acknowledge_group_plaintext IS routed here, without a
                // dialog: the documented exception, see its arm above.
                else ->
                    call.reject("{\"type\":\"invalid_argument\",\"field\":\"name\"}")
            }
        }
    }

    /**
     * Emit the `callKeysChanged` event — the Android analog of the desktop
     * IPC-layer `e2ee:call-keys-changed` emit (`src-tauri/src/e2ee.rs`
     * `emit_keys_changed`). The plugin is the Android shell layer, the same
     * trust class as the desktop Rust IPC layer, so the emit lives HERE.
     *
     * Payload is the PUBLIC `{group_id, epoch}` pair ONLY — never key
     * material (same rule as desktop's `CallKeysChanged`). The keys are
     * deliberately snake_case to match the `onCallKeysChanged` listener type
     * and the desktop struct; the plugin's camelCase argument convention does
     * NOT apply to this payload.
     */
    private fun emitKeysChanged(groupId: String, epoch: Long) {
        val payload = JSObject()
        payload.put("group_id", groupId)
        payload.put("epoch", epoch)
        notifyListeners("callKeysChanged", payload)
    }

    /**
     * Emit [MESSAGES_REMOVED_EVENT] with [rows] as `{removed: [[conversation,
     * id], ...]}`; nothing when [rows] is empty. Called by the four arms
     * named at the constant, before their resolve: their result drained the
     * core's queue of removed rows and is the only report of them, so the
     * event goes out whatever the webview then does with the call. Same
     * carrier as [emitKeysChanged].
     */
    private fun emitMessagesRemoved(rows: List<Pair<String, String>>) {
        if (rows.isEmpty()) return
        val removed = org.json.JSONArray()
        for ((conversation, id) in rows) {
            removed.put(org.json.JSONArray().put(conversation).put(id))
        }
        val payload = JSObject()
        payload.put("removed", removed)
        notifyListeners(MESSAGES_REMOVED_EVENT, payload)
    }

    /**
     * Emit [ATTACHMENT_PROGRESS_EVENT] with exactly the desktop payload
     * `{local_id, done, total, phase}`: never a URL, a token, a path or a
     * file byte. Called only from [AttachmentProgressRelay]; same carrier as
     * [emitKeysChanged], posted through [progressPlugin] so a recreated
     * activity's page keeps getting the events of a transfer the old one
     * started. Returns at once (Capacitor posts the event).
     */
    private fun emitAttachmentProgress(localId: String, done: Long, total: Long, phase: String) {
        val payload = JSObject()
        payload.put("local_id", localId)
        payload.put("done", done)
        payload.put("total", total)
        payload.put("phase", phase)
        (progressPlugin ?: this).notifyListeners(ATTACHMENT_PROGRESS_EVENT, payload)
    }

    /**
     * The top-level `removed` rows of an `e2ee_decrypt`,
     * `e2ee_delete_for_everyone` or `e2ee_sweep` result: `[[conversation,
     * id], ...]`. Absent is none; a malformed entry is dropped, never guessed
     * at; JSON that does not parse is none (the webview, which transports the
     * same text, would fail on it as well).
     */
    private fun removedRowsIn(json: String): List<Pair<String, String>> {
        val parsed: org.json.JSONArray? =
            try {
                org.json.JSONObject(json).optJSONArray("removed")
            } catch (error: Exception) {
                null
            }
        val removed = parsed ?: return emptyList()
        val rows = ArrayList<Pair<String, String>>(removed.length())
        for (i in 0 until removed.length()) {
            val pair = removed.optJSONArray(i) ?: continue
            if (pair.length() != 2) continue
            val conversation = pair.opt(0) as? String ?: continue
            val id = pair.opt(1) as? String ?: continue
            rows.add(conversation to id)
        }
        return rows
    }

    /**
     * The ids an `e2ee_delete_messages` result names (a bare JSON array of
     * strings), each paired with the [conversation] the call named. A
     * non-string entry is dropped; JSON that does not parse is none.
     */
    private fun removedIdsIn(conversation: String, json: String): List<Pair<String, String>> {
        val ids =
            try {
                org.json.JSONArray(json)
            } catch (error: Exception) {
                return emptyList()
            }
        val rows = ArrayList<Pair<String, String>>(ids.length())
        for (i in 0 until ids.length()) {
            val id = ids.opt(i) as? String ?: continue
            rows.add(conversation to id)
        }
        return rows
    }

    /** `group_id` from a resolve JSON, or null if absent/malformed. */
    private fun parseGroupId(json: String): String? =
        try {
            org.json.JSONObject(json).optString("group_id", "").ifEmpty { null }
        } catch (error: Exception) {
            null
        }

    /**
     * Emit `callKeysChanged` from an `MlsProcessOutcome` JSON. The three
     * fields (`kind`, `group_id`, `epoch`) are read BY NAME — the field-name
     * contract pinned by the e2ee-android binding tests (a core rename fails
     * a test, not silently on device). When [onlyEpochAdvancing] (the
     * `e2ee_call_process` path) the emit is gated on `kind` ∈
     * {welcome_joined, commit_applied}; the `e2ee_call_commit_won` path emits
     * unconditionally (a won commit always advances the epoch), matching
     * desktop.
     *
     * A malformed JSON or a missing/empty `group_id` skips the emit; a
     * missing `epoch` DEFAULTS to 0 rather than skipping (benign — the RTC
     * layer re-derives from `callFrameKeys`, which reads native's
     * authoritative epoch, and only uses `group_id`; the event epoch is
     * informational). A skip is NOT equivalent to a dropped Tauri event for a
     * Remove-won epoch: the local send key would stay on the
     * removed-member-readable epoch until the next epoch event (heartbeat
     * bounds this). The parse is therefore minimal (two public fields off
     * well-formed core JSON the caller also transports verbatim), so a skip
     * requires JSON that would equally break the JS caller.
     */
    private fun emitFromOutcome(json: String, onlyEpochAdvancing: Boolean) {
        try {
            val outcome = org.json.JSONObject(json)
            val kind = outcome.optString("kind", "")
            if (onlyEpochAdvancing && kind != "welcome_joined" && kind != "commit_applied") {
                return
            }
            val groupId = outcome.optString("group_id", "")
            if (groupId.isEmpty()) return
            emitKeysChanged(groupId, outcome.optLong("epoch", 0L))
        } catch (error: Exception) {
            // Emit-skip; the JS keys loop re-pulls native truth on the next
            // lifecycle event (see the doc-comment's Remove-won caveat).
        }
    }

    /**
     * A REQUIRED i64 argument. `call.getInt` would truncate a >2^31 epoch, so
     * this reads the full 64-bit value — but ONLY from a JSON number: a
     * missing key, an explicit null, or a non-numeric value (e.g. a string,
     * which `optLong` would silently coerce to 0) is rejected as
     * `invalid_argument`, matching desktop Tauri's `i64` deserialization.
     * A silent 0 for `wonEpoch` would corrupt the crash-safe reconnect check.
     */
    private fun requireLong(call: PluginCall, key: String): Long {
        val value = call.data.opt(key)
        if (value !is Number) {
            throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"$key\"}")
        }
        return value.toLong()
    }

    /**
     * A REQUIRED non-negative count argument (server-reported KeyPackage/OTK
     * remaining), read at FULL width. `getInt(...).toULong()` would truncate
     * a >2^31 value and sign-wrap a negative Int into a huge u64; this rejects
     * a non-number or a negative as `invalid_argument` and preserves the full
     * u64 range the core expects.
     */
    private fun requireCount(call: PluginCall, key: String): ULong {
        val value = call.data.opt(key)
        if (value !is Number) {
            throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"$key\"}")
        }
        val n = value.toLong()
        if (n < 0) {
            throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"$key\"}")
        }
        return n.toULong()
    }

    /** A REQUIRED string array (throws invalid_argument when absent). */
    private fun requireStringList(call: PluginCall, key: String): List<String> =
        call.getArray(key)?.toList<String>()
            ?: throw E2eeException.Failure(
                "{\"type\":\"invalid_argument\",\"field\":\"$key\"}",
            )

    /**
     * An OPTIONAL string array: absent or JSON null is empty; present, it
     * goes through [requireStringList], so anything but an array is
     * invalid_argument rather than silently no list (the plain sends'
     * `getArray(...) ?: emptyList()` would send the message without its
     * attachments).
     */
    private fun optionalStringList(call: PluginCall, key: String): List<String> =
        if (call.data.isNull(key)) emptyList() else requireStringList(call, key)

    /**
     * An OPTIONAL string: absent or JSON null is null; present, it goes
     * through [requireString], so a number, boolean, array or object is
     * invalid_argument rather than null (`call.getString` alone answers null
     * for any non-string, which would quietly drop a receipt pointer, or let
     * through a resend the core would refuse for naming one).
     */
    private fun optionalString(call: PluginCall, key: String): String? =
        if (call.data.isNull(key)) null else requireString(call, key)

    /**
     * A REQUIRED boolean: absent, JSON null or anything but a JSON boolean is
     * invalid_argument, never a default (the desktop command's `bool` has
     * none either).
     */
    private fun requireBoolean(call: PluginCall, key: String): Boolean =
        call.getBoolean(key)
            ?: throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"$key\"}")

    /**
     * Destroy ALL local E2EE state — behind a BLOCKING NATIVE dialog.
     * Mirrors the desktop `e2ee_wipe`: decline rejects with the typed
     * `declined` error and nothing changes; a compromised webview calling
     * this in a loop gets a dialog the user must physically tap.
     */
    @PluginMethod
    fun wipe(call: PluginCall) {
        activity.runOnUiThread {
            AlertDialog.Builder(activity)
                .setTitle("Log out and destroy encrypted data")
                .setMessage(
                    "This permanently destroys the encrypted message history and " +
                        "encryption keys stored on THIS device. Messages that were only " +
                        "delivered here cannot be recovered.\n\nDestroy encrypted data?",
                )
                .setPositiveButton("Destroy") { _, _ ->
                    run(call) {
                        engine().wipe()
                        // Delete the now-orphaned Keystore wrapping key
                        // AFTER the store it wrapped is gone (gate LOW #6)
                        KeystoreProtector(context.applicationContext).deleteWrappingKey()
                        resolveJson(call, "null")
                    }
                }
                .setNegativeButton("Cancel") { _, _ ->
                    call.reject("{\"type\":\"declined\"}")
                }
                .setOnCancelListener { call.reject("{\"type\":\"declined\"}") }
                .show()
                // Every dialog here is hidden while the app lock covers the app.
                .also { AppLockState.trackDialog(it) }
        }
    }

    /**
     * Whether the phone is locked right now, read fresh on every call. A
     * keyguard that cannot be read (no keyguard service, or the query threw)
     * counts as locked.
     */
    private fun keyguardBlocksNow(): Boolean {
        val locked: Boolean? =
            try {
                (context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager)
                    ?.isKeyguardLocked
            } catch (error: Throwable) {
                null
            }
        return keyguardBlocks(locked)
    }

    /**
     * Refuses a plaintext confirm while the phone is locked. A call can ring
     * and be shown over the lock screen, so whoever holds a locked phone could
     * otherwise reach the dialogs of [downgrade], [confirmPeerDowngradeAccept]
     * and [callConfirmDowngrade] without unlocking it. Turning encryption off
     * is a choice for the person who can unlock the phone. Each of those
     * commands asks here first, before it reads an argument or builds a
     * dialog, and asks again when its confirm button is pressed, because the
     * phone can lock while the dialog is up.
     *
     * The rejection is the same typed `declined` error the Cancel button of
     * the [downgrade] and [callConfirmDowngrade] dialogs gives, and it has to
     * stay that one. The call screen reads `declined` as the user saying no
     * and keeps the call paused. It reads any other rejection of
     * [callConfirmDowngrade] as a dialog that could not be shown and falls
     * back to its own in-app confirm, which would let the locked phone
     * through after all.
     *
     * Returns true when the call was rejected. The caller then returns at
     * once and does nothing else.
     */
    private fun rejectedWhileLocked(call: PluginCall): Boolean {
        if (!keyguardBlocksNow()) return false
        call.reject("{\"type\":\"declined\"}")
        return true
    }

    /**
     * Turn off encryption for a conversation — behind a BLOCKING NATIVE
     * dialog (slice 5, design §5.2). Mirrors the desktop `e2ee_downgrade`:
     * the webview can only REQUEST; the plaintext-direction transition needs
     * a physical tap. Decline rejects with the typed `declined` error.
     */
    @PluginMethod
    fun downgrade(call: PluginCall) {
        // A locked phone is refused before anything is read or shown.
        if (rejectedWhileLocked(call)) return
        val conversationId = call.getString("conversationId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"conversationId\"}")
            return
        }
        val selfUserId = call.getString("selfUserId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"selfUserId\"}")
            return
        }
        val bundles = call.getArray("bundles")?.toString()
        activity.runOnUiThread {
            AlertDialog.Builder(activity)
                .setTitle("Turn off encryption")
                .setMessage(
                    "New messages you send in this conversation will be readable by " +
                        "the server and are no longer end-to-end encrypted. Existing " +
                        "encrypted messages stay encrypted.\n\nTurn off encryption for " +
                        "this conversation?",
                )
                .setPositiveButton("Turn off") { _, _ ->
                    // The phone may have locked while the dialog was up. The
                    // press closes the dialog either way.
                    if (rejectedWhileLocked(call)) return@setPositiveButton
                    run(call) {
                        resolveJson(call, engine().downgrade(conversationId, selfUserId, bundles))
                    }
                }
                .setNegativeButton("Cancel") { _, _ -> call.reject("{\"type\":\"declined\"}") }
                .setOnCancelListener { call.reject("{\"type\":\"declined\"}") }
                .show()
                .also {
                    guardDowngradeButtons(it)
                    AppLockState.trackDialog(it)
                }
        }
    }

    /**
     * Tapjacking guard for the plaintext-direction dialogs ([downgrade],
     * [confirmPeerDowngradeAccept], [showConfirmDowngradeDialog]). Applied
     * right after `show()`, which has built the buttons by the time it
     * returns: both buttons ignore touches while another window covers them,
     * and the positive one stays disabled for [DOWNGRADE_CONFIRM_DELAY_MS].
     * Nothing else about those dialogs changes.
     */
    private fun guardDowngradeButtons(dialog: AlertDialog) {
        dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.let { confirm ->
            confirm.isEnabled = false
            confirm.filterTouchesWhenObscured = true
            confirm.postDelayed({ confirm.isEnabled = true }, DOWNGRADE_CONFIRM_DELAY_MS)
        }
        dialog.getButton(AlertDialog.BUTTON_NEGATIVE)?.filterTouchesWhenObscured = true
    }

    // ================================================================
    // Group audience growth (group-growth native confirm, design §9)
    //
    // `e2ee_enable_group` and `e2ee_add_group_member` widen who can read an
    // encrypted group's FUTURE messages, on every member's device, so the
    // webview can only REQUEST them. The core previews the change (the full
    // resulting member list with ids, who is new, each member's trust label
    // on this device, and the dialog copy). "Verified by you" records that
    // this device's user confirmed the native verify dialog ([markVerified])
    // showing that device's safety number, or is an earlier or restored
    // record; it does not prove they compared the number. A member with only
    // some devices verified reads "not all of their devices are verified by
    // you". Unless the change is a
    // re-send the user already confirmed on this device, the commit needs a
    // tap on the positive button of an OS dialog the webview cannot draw,
    // dismiss or answer. Desktop analog: `ShellEngine::group_growth_gated`
    // (e2ee-core `shell.rs`).
    //
    // Both methods run the same steps, each in its own body so the commit
    // sites are visible where they are gated (the scan spec
    // `e2eeGroupGrowth.scan.test.ts` pins that shape):
    //  1. Validate the args.
    //  2. ONE request in flight ([consentInFlight], shared with the trust
    //     pair below); a second is rejected `busy`, with no preview and no
    //     dialog.
    //  3. On the executor, the core preview. It binds `selfUserId` to this
    //     device's owner of record and checks the request (ids, cap,
    //     enablement, membership) before any dialog.
    //  4. No prompt needed (a re-send the user already confirmed on this
    //     device): commit with `prompted = false`. The core re-runs the
    //     preview under its own lock and refuses `roster_changed` if a prompt
    //     became necessary in between.
    //  5. Otherwise, unless this conversation is in its decline lockout
    //     (`busy`, no dialog), the dialog. Only its positive button commits,
    //     with `prompted = true`. Cancel, back, an outside tap and a dismiss
    //     from activity teardown ([handleOnDestroy]) all end in the dismiss
    //     listener: `declined`, and the lockout starts.
    // Every commit passes the PREVIEW's `expectedAfter`, never anything from
    // the call; the core refuses `roster_changed` if the audience grew past
    // what the dialog showed. The hold is released exactly once on every
    // outcome, before the call settles, so an immediate retry by the webview
    // is never refused `busy` by its own finished request.
    //
    // What the dialog cannot prove: the NAMES beside the ids come from the
    // webview, the webview still chooses which group it asks about, and it
    // covers members, not the devices webview-supplied bundles pin.
    // ================================================================

    /**
     * One consent request in flight, prompt or not, across all NINE consent
     * methods: the growth pair ([enableGroup], [addGroupMember]), the trust
     * pair ([markVerified], [acceptIdentityChange]), [splitBegin] and the
     * four protected-text dialog methods ([runTextDialog]), so their
     * dialogs never stack (desktop `consent_in_flight`). Claimed before the
     * preview;
     * each request releases it exactly once, through its own `held` flag, so
     * a path that releases early and a catch-all that releases again can
     * never clear a LATER request's claim.
     */
    private val consentInFlight = AtomicBoolean(false)

    /**
     * The decline lockout (desktop `growth_declined_until`): conversation id
     * → the `SystemClock.elapsedRealtime()` until which a request for that
     * conversation that NEEDS the dialog is rejected `busy` instead of
     * showing another. Per conversation, so declining one group does not
     * silence another; memory only. Guarded by its own monitor.
     */
    private val growthDeclinedUntil = HashMap<String, Long>()

    /**
     * The open growth dialog, if any. UI thread only. Kept so
     * [handleOnDestroy] can dismiss it: activity teardown removes a showing
     * dialog's window WITHOUT dismissing it, so its listeners would never run.
     */
    private var growthDialog: AlertDialog? = null

    /** Whether [conversationId] is inside its decline lockout. Prunes lapsed entries. */
    private fun growthLockedOut(conversationId: String): Boolean =
        synchronized(growthDeclinedUntil) {
            val now = SystemClock.elapsedRealtime()
            growthDeclinedUntil.values.removeAll { until -> now >= until }
            growthDeclinedUntil.containsKey(conversationId)
        }

    /** Start (or restart) [conversationId]'s decline lockout. */
    private fun noteGrowthDecline(conversationId: String) {
        synchronized(growthDeclinedUntil) {
            growthDeclinedUntil[conversationId] =
                SystemClock.elapsedRealtime() + GROWTH_DECLINE_LOCKOUT_MS
        }
    }

    /** A string array argument, or null when it is absent or any element is not a string. */
    private fun stringsOrNull(call: PluginCall, key: String): List<String>? {
        val array = call.getArray(key) ?: return null
        val strings = ArrayList<String>(array.length())
        for (i in 0 until array.length()) {
            strings.add(array.opt(i) as? String ?: return null)
        }
        return strings
    }

    /**
     * The optional `displayNames` argument (user id → label), for the dialog
     * only. Absent, or not an object, is an empty map; a non-string value is
     * dropped, so that member renders as the id alone. The core sanitizes and
     * clamps every name and always prints the id beside it.
     */
    private fun displayNamesArg(call: PluginCall): Map<String, String> {
        val names = call.getObject("displayNames") ?: return emptyMap()
        val map = HashMap<String, String>()
        for (key in names.keys()) {
            val name = names.opt(key)
            if (name is String) map[key] = name
        }
        return map
    }

    /**
     * Turn on (or re-enable, or re-assert) encryption for a group: the
     * `e2ee_enable_group` command, behind the native growth dialog (steps in
     * the section comment above). Args: `conversationId`, `roster` (the
     * member ids the user is asserting, self included), `selfUserId`,
     * optional `bundles` (a JSON array of key bundles, as for [downgrade])
     * and optional `displayNames`.
     */
    @PluginMethod
    fun enableGroup(call: PluginCall) {
        val conversationId = call.getString("conversationId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"conversationId\"}")
            return
        }
        val roster = stringsOrNull(call, "roster") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"roster\"}")
            return
        }
        val selfUserId = call.getString("selfUserId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"selfUserId\"}")
            return
        }
        val bundles = call.getArray("bundles")?.toString()
        val displayNames = displayNamesArg(call)

        if (!consentInFlight.compareAndSet(false, true)) {
            call.reject("{\"type\":\"busy\"}")
            return
        }
        val held = AtomicBoolean(true)
        fun release() {
            if (held.compareAndSet(true, false)) consentInFlight.set(false)
        }

        try {
            executor.execute {
                try {
                    val prompt =
                        engine().previewGroupEnable(conversationId, roster, selfUserId, displayNames)
                    if (!prompt.needsPrompt) {
                        val json =
                            try {
                                engine().enableGroup(
                                    conversationId,
                                    roster,
                                    selfUserId,
                                    bundles,
                                    expectedAfter = prompt.expectedAfter,
                                    prompted = false,
                                )
                            } finally {
                                release()
                            }
                        resolveJson(call, json)
                        return@execute
                    }
                    if (growthLockedOut(conversationId)) {
                        release()
                        call.reject("{\"type\":\"busy\"}")
                        return@execute
                    }
                    activity.runOnUiThread {
                        // Resolve-once: the positive button and the dismiss
                        // listener race to settle the call; one wins.
                        val settled = AtomicBoolean(false)
                        try {
                            // Nothing to consent to, or a button with no
                            // label: fail closed rather than show a dialog
                            // with no member list or button copy the core
                            // did not write.
                            if (
                                prompt.title.isBlank() ||
                                    prompt.message.isBlank() ||
                                    prompt.confirmLabel.isBlank() ||
                                    prompt.cancelLabel.isBlank()
                            ) {
                                throw E2eeException.Failure("{\"type\":\"crypto_failure\"}")
                            }
                            val dialog =
                                AlertDialog.Builder(activity)
                                    .setTitle(prompt.title)
                                    .setMessage(prompt.message)
                                    .setPositiveButton(prompt.confirmLabel) { _, _ ->
                                        if (settled.compareAndSet(false, true)) {
                                            try {
                                                run(call) {
                                                    val json =
                                                        try {
                                                            engine().enableGroup(
                                                                conversationId,
                                                                roster,
                                                                selfUserId,
                                                                bundles,
                                                                expectedAfter = prompt.expectedAfter,
                                                                prompted = true,
                                                            )
                                                        } finally {
                                                            release()
                                                        }
                                                    resolveJson(call, json)
                                                }
                                            } catch (error: Throwable) {
                                                release()
                                                rejectScrubbed(call, error)
                                            }
                                        }
                                    }
                                    // No listener: the button dismisses the
                                    // dialog, and the dismiss listener declines.
                                    .setNegativeButton(prompt.cancelLabel, null)
                                    .create()
                            // Back and an outside tap cancel, and a cancel
                            // dismisses: both reach the dismiss listener.
                            dialog.setCanceledOnTouchOutside(true)
                            dialog.setOnDismissListener {
                                if (growthDialog === dialog) growthDialog = null
                                // Lost the race to a confirm: already settled.
                                if (settled.compareAndSet(false, true)) {
                                    noteGrowthDecline(conversationId)
                                    release()
                                    call.reject("{\"type\":\"declined\"}")
                                }
                            }
                            dialog.setOnShowListener {
                                // Tapjacking: confirm ignores touches while
                                // another window covers it, and stays disabled
                                // for the first GROWTH_CONFIRM_DELAY_MS, so a
                                // tap aimed at what was under the dialog, or
                                // timed to its arrival, cannot commit.
                                dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.let { confirm ->
                                    confirm.isEnabled = false
                                    confirm.filterTouchesWhenObscured = true
                                    confirm.postDelayed(
                                        { confirm.isEnabled = true },
                                        GROWTH_CONFIRM_DELAY_MS,
                                    )
                                }
                                // Cancel is the default: keyboard focus starts there.
                                dialog.getButton(AlertDialog.BUTTON_NEGATIVE)?.let { cancel ->
                                    cancel.filterTouchesWhenObscured = true
                                    cancel.requestFocus()
                                }
                            }
                            dialog.show()
                            growthDialog = dialog
                            AppLockState.trackDialog(dialog)
                        } catch (error: Throwable) {
                            if (settled.compareAndSet(false, true)) {
                                release()
                                rejectScrubbed(call, error)
                            }
                        }
                    }
                } catch (error: Throwable) {
                    release()
                    rejectScrubbed(call, error)
                }
            }
        } catch (error: Throwable) {
            release()
            rejectScrubbed(call, error)
        }
    }

    /**
     * Include a member in an encrypted group: the `e2ee_add_group_member`
     * command, behind the native growth dialog. The same steps as
     * [enableGroup], with the add preview and commit. Args: `conversationId`,
     * `userId`, `selfUserId`, optional `bundles` (as for [enableGroup]) and
     * optional `displayNames`.
     */
    @PluginMethod
    fun addGroupMember(call: PluginCall) {
        val conversationId = call.getString("conversationId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"conversationId\"}")
            return
        }
        val userId = call.getString("userId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"userId\"}")
            return
        }
        val selfUserId = call.getString("selfUserId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"selfUserId\"}")
            return
        }
        val bundles = call.getArray("bundles")?.toString()
        val displayNames = displayNamesArg(call)

        if (!consentInFlight.compareAndSet(false, true)) {
            call.reject("{\"type\":\"busy\"}")
            return
        }
        val held = AtomicBoolean(true)
        fun release() {
            if (held.compareAndSet(true, false)) consentInFlight.set(false)
        }

        try {
            executor.execute {
                try {
                    val prompt =
                        engine().previewGroupAdd(conversationId, userId, selfUserId, displayNames)
                    if (!prompt.needsPrompt) {
                        val json =
                            try {
                                engine().addGroupMember(
                                    conversationId,
                                    userId,
                                    selfUserId,
                                    bundles,
                                    expectedAfter = prompt.expectedAfter,
                                    prompted = false,
                                )
                            } finally {
                                release()
                            }
                        resolveJson(call, json)
                        return@execute
                    }
                    if (growthLockedOut(conversationId)) {
                        release()
                        call.reject("{\"type\":\"busy\"}")
                        return@execute
                    }
                    activity.runOnUiThread {
                        // Resolve-once: the positive button and the dismiss
                        // listener race to settle the call; one wins.
                        val settled = AtomicBoolean(false)
                        try {
                            // Nothing to consent to, or a button with no
                            // label: fail closed rather than show a dialog
                            // with no member list or button copy the core
                            // did not write.
                            if (
                                prompt.title.isBlank() ||
                                    prompt.message.isBlank() ||
                                    prompt.confirmLabel.isBlank() ||
                                    prompt.cancelLabel.isBlank()
                            ) {
                                throw E2eeException.Failure("{\"type\":\"crypto_failure\"}")
                            }
                            val dialog =
                                AlertDialog.Builder(activity)
                                    .setTitle(prompt.title)
                                    .setMessage(prompt.message)
                                    .setPositiveButton(prompt.confirmLabel) { _, _ ->
                                        if (settled.compareAndSet(false, true)) {
                                            try {
                                                run(call) {
                                                    val json =
                                                        try {
                                                            engine().addGroupMember(
                                                                conversationId,
                                                                userId,
                                                                selfUserId,
                                                                bundles,
                                                                expectedAfter = prompt.expectedAfter,
                                                                prompted = true,
                                                            )
                                                        } finally {
                                                            release()
                                                        }
                                                    resolveJson(call, json)
                                                }
                                            } catch (error: Throwable) {
                                                release()
                                                rejectScrubbed(call, error)
                                            }
                                        }
                                    }
                                    // No listener: the button dismisses the
                                    // dialog, and the dismiss listener declines.
                                    .setNegativeButton(prompt.cancelLabel, null)
                                    .create()
                            // Back and an outside tap cancel, and a cancel
                            // dismisses: both reach the dismiss listener.
                            dialog.setCanceledOnTouchOutside(true)
                            dialog.setOnDismissListener {
                                if (growthDialog === dialog) growthDialog = null
                                // Lost the race to a confirm: already settled.
                                if (settled.compareAndSet(false, true)) {
                                    noteGrowthDecline(conversationId)
                                    release()
                                    call.reject("{\"type\":\"declined\"}")
                                }
                            }
                            dialog.setOnShowListener {
                                // Tapjacking: confirm ignores touches while
                                // another window covers it, and stays disabled
                                // for the first GROWTH_CONFIRM_DELAY_MS, so a
                                // tap aimed at what was under the dialog, or
                                // timed to its arrival, cannot commit.
                                dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.let { confirm ->
                                    confirm.isEnabled = false
                                    confirm.filterTouchesWhenObscured = true
                                    confirm.postDelayed(
                                        { confirm.isEnabled = true },
                                        GROWTH_CONFIRM_DELAY_MS,
                                    )
                                }
                                // Cancel is the default: keyboard focus starts there.
                                dialog.getButton(AlertDialog.BUTTON_NEGATIVE)?.let { cancel ->
                                    cancel.filterTouchesWhenObscured = true
                                    cancel.requestFocus()
                                }
                            }
                            dialog.show()
                            growthDialog = dialog
                            AppLockState.trackDialog(dialog)
                        } catch (error: Throwable) {
                            if (settled.compareAndSet(false, true)) {
                                release()
                                rejectScrubbed(call, error)
                            }
                        }
                    }
                } catch (error: Throwable) {
                    release()
                    rejectScrubbed(call, error)
                }
            }
        } catch (error: Throwable) {
            release()
            rejectScrubbed(call, error)
        }
    }

    // ================================================================
    // Trust-raising transitions (D6, identity native confirm)
    //
    // `e2ee_mark_verified` records one pinned device as "verified by you" on
    // this device. `e2ee_accept_identity_change` is the only exit from the
    // identity-changed state: the new key then receives what this device
    // sends that member, in the DM and in every encrypted group with them
    // (for one's own account, everything this device sends), and messages
    // from it are treated as theirs. So the webview can only REQUEST either;
    // the commit needs a tap on the positive button of an OS dialog the
    // webview cannot draw, dismiss or answer. Desktop analog:
    // `ShellEngine::mark_verified` / `ShellEngine::accept_identity_change`
    // (e2ee-core `shell.rs`).
    //
    // Both methods run the growth steps above WITHOUT a no-prompt commit,
    // each in its own body so the commit site is visible where it is gated:
    //  1. Validate the args.
    //  2. Claim [consentInFlight], the slot the growth pair also uses; a
    //     second consent request of any of the four is rejected `busy`, with
    //     no preview and no dialog.
    //  3. On the executor, the core preview (`previewMarkVerified` /
    //     `previewAcceptIdentityChange`). It checks the ids, the pin's state
    //     and `selfUserId` against this device's owner of record before any
    //     dialog, never provisions a store, and writes the dialog copy,
    //     including the safety number over the exact keys the commit is
    //     bound to (for an accept, the PENDING keys, or a statement that no
    //     number can be shown for an unsigned key).
    //  4. Verify only: a device already verified by you resolves with no
    //     dialog and no write.
    //  5. Unless this peer is in its decline lockout for this action
    //     ([IDENTITY_DECLINE_LOCKOUT_MS]; `busy`, no dialog), the dialog.
    //     Only its positive button commits. Cancel, back, an outside tap and
    //     a dismiss from activity teardown ([handleOnDestroy]) all end in the
    //     dismiss listener: `declined`, and the lockout starts.
    // Every commit passes the PREVIEW's `expectedIdentity`, never anything
    // from the call: if the pin changed after the preview (a reconcile or a
    // bundle swapped its keys while the dialog was open), the core refuses
    // `keys_changed` and writes nothing. Core errors reach the webview
    // verbatim through [rejectScrubbed]. The hold is released exactly once on
    // every outcome, before the call settles.
    //
    // What the dialog proves: a person tapped confirm, after the input
    // delay, on core-written copy showing that device's safety number. It
    // does not prove they compared the number with the other person. The
    // name beside the ids comes from the webview, and the webview still
    // chooses which peer and device it asks about.
    // ================================================================

    /**
     * The identity decline lockout (desktop `identity_declined_until`):
     * `"verify:<user>"` / `"accept:<user>"` → the
     * `SystemClock.elapsedRealtime()` until which that request is rejected
     * `busy` instead of showing another dialog. Per peer and action, so
     * declining one peer does not silence another; memory only; separate
     * from [growthDeclinedUntil]. Guarded by its own monitor.
     */
    private val identityDeclinedUntil = HashMap<String, Long>()

    /**
     * The open identity dialog, if any. UI thread only. Kept so
     * [handleOnDestroy] can dismiss it, as for [growthDialog].
     */
    private var identityDialog: AlertDialog? = null

    /** Whether [key] is inside its identity decline lockout. Prunes lapsed entries. */
    private fun identityLockedOut(key: String): Boolean =
        synchronized(identityDeclinedUntil) {
            val now = SystemClock.elapsedRealtime()
            identityDeclinedUntil.values.removeAll { until -> now >= until }
            identityDeclinedUntil.containsKey(key)
        }

    /** Start (or restart) [key]'s identity decline lockout. */
    private fun noteIdentityDecline(key: String) {
        synchronized(identityDeclinedUntil) {
            identityDeclinedUntil[key] =
                SystemClock.elapsedRealtime() + IDENTITY_DECLINE_LOCKOUT_MS
        }
    }

    /**
     * Mark one pinned device "verified by you": the `e2ee_mark_verified`
     * command, behind the native verify dialog showing that device's safety
     * number (steps in the section comment above). Args: `peerUserId`,
     * `deviceId`, `selfUserId` and optional `displayName` (labels the peer's
     * id in the dialog; decides nothing). Resolves `{}`.
     */
    @PluginMethod
    fun markVerified(call: PluginCall) {
        val peerUserId = call.getString("peerUserId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"peerUserId\"}")
            return
        }
        val deviceId = call.getString("deviceId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"deviceId\"}")
            return
        }
        val selfUserId = call.getString("selfUserId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"selfUserId\"}")
            return
        }
        val displayName = call.getString("displayName")

        if (!consentInFlight.compareAndSet(false, true)) {
            call.reject("{\"type\":\"busy\"}")
            return
        }
        val held = AtomicBoolean(true)
        fun release() {
            if (held.compareAndSet(true, false)) consentInFlight.set(false)
        }

        try {
            executor.execute {
                try {
                    val prompt =
                        engine().previewMarkVerified(peerUserId, deviceId, selfUserId, displayName)
                    // Already verified by you: nothing to raise, no dialog,
                    // no write (the desktop step 4).
                    if (prompt.alreadyVerified) {
                        release()
                        call.resolve(JSObject())
                        return@execute
                    }
                    if (identityLockedOut("verify:$peerUserId")) {
                        release()
                        call.reject("{\"type\":\"busy\"}")
                        return@execute
                    }
                    activity.runOnUiThread {
                        // Resolve-once: the positive button and the dismiss
                        // listener race to settle the call; one wins.
                        val settled = AtomicBoolean(false)
                        try {
                            // A dialog with no safety number or no button
                            // copy the core wrote is no consent: fail closed.
                            if (
                                prompt.title.isBlank() ||
                                    prompt.message.isBlank() ||
                                    prompt.confirmLabel.isBlank() ||
                                    prompt.cancelLabel.isBlank()
                            ) {
                                throw E2eeException.Failure("{\"type\":\"crypto_failure\"}")
                            }
                            val dialog =
                                AlertDialog.Builder(activity)
                                    .setTitle(prompt.title)
                                    .setMessage(prompt.message)
                                    .setPositiveButton(prompt.confirmLabel) { _, _ ->
                                        if (settled.compareAndSet(false, true)) {
                                            try {
                                                run(call) {
                                                    try {
                                                        engine().markVerified(
                                                            peerUserId,
                                                            deviceId,
                                                            expectedIdentity = prompt.expectedIdentity,
                                                        )
                                                    } finally {
                                                        release()
                                                    }
                                                    call.resolve(JSObject())
                                                }
                                            } catch (error: Throwable) {
                                                release()
                                                rejectScrubbed(call, error)
                                            }
                                        }
                                    }
                                    // No listener: the button dismisses the
                                    // dialog, and the dismiss listener declines.
                                    .setNegativeButton(prompt.cancelLabel, null)
                                    .create()
                            // Back and an outside tap cancel, and a cancel
                            // dismisses: both reach the dismiss listener.
                            dialog.setCanceledOnTouchOutside(true)
                            dialog.setOnDismissListener {
                                if (identityDialog === dialog) identityDialog = null
                                // Lost the race to a confirm: already settled.
                                if (settled.compareAndSet(false, true)) {
                                    noteIdentityDecline("verify:$peerUserId")
                                    release()
                                    call.reject("{\"type\":\"declined\"}")
                                }
                            }
                            dialog.setOnShowListener {
                                // Tapjacking: confirm ignores touches while
                                // another window covers it, and stays disabled
                                // for the first GROWTH_CONFIRM_DELAY_MS, so a
                                // tap aimed at what was under the dialog, or
                                // timed to its arrival, cannot commit.
                                dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.let { confirm ->
                                    confirm.isEnabled = false
                                    confirm.filterTouchesWhenObscured = true
                                    confirm.postDelayed(
                                        { confirm.isEnabled = true },
                                        GROWTH_CONFIRM_DELAY_MS,
                                    )
                                }
                                // Cancel is the default: keyboard focus starts there.
                                dialog.getButton(AlertDialog.BUTTON_NEGATIVE)?.let { cancel ->
                                    cancel.filterTouchesWhenObscured = true
                                    cancel.requestFocus()
                                }
                            }
                            dialog.show()
                            identityDialog = dialog
                            AppLockState.trackDialog(dialog)
                        } catch (error: Throwable) {
                            if (settled.compareAndSet(false, true)) {
                                release()
                                rejectScrubbed(call, error)
                            }
                        }
                    }
                } catch (error: Throwable) {
                    release()
                    rejectScrubbed(call, error)
                }
            }
        } catch (error: Throwable) {
            release()
            rejectScrubbed(call, error)
        }
    }

    /**
     * Accept a pinned device's new key: the `e2ee_accept_identity_change`
     * command, behind the native accept dialog. The same steps as
     * [markVerified], with the accept preview and commit, the `accept:`
     * lockout, and no already-verified step: the core refuses any pin that
     * is not identity-changed before a dialog, and `alreadyVerified` is
     * deliberately not read here, so no preview can skip the tap. Args as
     * for [markVerified]. Resolves `{}`.
     */
    @PluginMethod
    fun acceptIdentityChange(call: PluginCall) {
        val peerUserId = call.getString("peerUserId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"peerUserId\"}")
            return
        }
        val deviceId = call.getString("deviceId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"deviceId\"}")
            return
        }
        val selfUserId = call.getString("selfUserId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"selfUserId\"}")
            return
        }
        val displayName = call.getString("displayName")

        if (!consentInFlight.compareAndSet(false, true)) {
            call.reject("{\"type\":\"busy\"}")
            return
        }
        val held = AtomicBoolean(true)
        fun release() {
            if (held.compareAndSet(true, false)) consentInFlight.set(false)
        }

        try {
            executor.execute {
                try {
                    val prompt =
                        engine().previewAcceptIdentityChange(
                            peerUserId,
                            deviceId,
                            selfUserId,
                            displayName,
                        )
                    if (identityLockedOut("accept:$peerUserId")) {
                        release()
                        call.reject("{\"type\":\"busy\"}")
                        return@execute
                    }
                    activity.runOnUiThread {
                        // Resolve-once: the positive button and the dismiss
                        // listener race to settle the call; one wins.
                        val settled = AtomicBoolean(false)
                        try {
                            // A dialog with no key-change copy or no button
                            // copy the core wrote is no consent: fail closed.
                            if (
                                prompt.title.isBlank() ||
                                    prompt.message.isBlank() ||
                                    prompt.confirmLabel.isBlank() ||
                                    prompt.cancelLabel.isBlank()
                            ) {
                                throw E2eeException.Failure("{\"type\":\"crypto_failure\"}")
                            }
                            val dialog =
                                AlertDialog.Builder(activity)
                                    .setTitle(prompt.title)
                                    .setMessage(prompt.message)
                                    .setPositiveButton(prompt.confirmLabel) { _, _ ->
                                        if (settled.compareAndSet(false, true)) {
                                            try {
                                                run(call) {
                                                    try {
                                                        engine().acceptIdentityChange(
                                                            peerUserId,
                                                            deviceId,
                                                            expectedIdentity = prompt.expectedIdentity,
                                                        )
                                                    } finally {
                                                        release()
                                                    }
                                                    call.resolve(JSObject())
                                                }
                                            } catch (error: Throwable) {
                                                release()
                                                rejectScrubbed(call, error)
                                            }
                                        }
                                    }
                                    // No listener: the button dismisses the
                                    // dialog, and the dismiss listener declines.
                                    .setNegativeButton(prompt.cancelLabel, null)
                                    .create()
                            // Back and an outside tap cancel, and a cancel
                            // dismisses: both reach the dismiss listener.
                            dialog.setCanceledOnTouchOutside(true)
                            dialog.setOnDismissListener {
                                if (identityDialog === dialog) identityDialog = null
                                // Lost the race to a confirm: already settled.
                                if (settled.compareAndSet(false, true)) {
                                    noteIdentityDecline("accept:$peerUserId")
                                    release()
                                    call.reject("{\"type\":\"declined\"}")
                                }
                            }
                            dialog.setOnShowListener {
                                // Tapjacking: confirm ignores touches while
                                // another window covers it, and stays disabled
                                // for the first GROWTH_CONFIRM_DELAY_MS, so a
                                // tap aimed at what was under the dialog, or
                                // timed to its arrival, cannot commit.
                                dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.let { confirm ->
                                    confirm.isEnabled = false
                                    confirm.filterTouchesWhenObscured = true
                                    confirm.postDelayed(
                                        { confirm.isEnabled = true },
                                        GROWTH_CONFIRM_DELAY_MS,
                                    )
                                }
                                // Cancel is the default: keyboard focus starts there.
                                dialog.getButton(AlertDialog.BUTTON_NEGATIVE)?.let { cancel ->
                                    cancel.filterTouchesWhenObscured = true
                                    cancel.requestFocus()
                                }
                            }
                            dialog.show()
                            identityDialog = dialog
                            AppLockState.trackDialog(dialog)
                        } catch (error: Throwable) {
                            if (settled.compareAndSet(false, true)) {
                                release()
                                rejectScrubbed(call, error)
                            }
                        }
                    }
                } catch (error: Throwable) {
                    release()
                    rejectScrubbed(call, error)
                }
            }
        } catch (error: Throwable) {
            release()
            rejectScrubbed(call, error)
        }
    }

    // ================================================================
    // Make this install a separate device (multi-device plan D5)
    //
    // `e2ee_split_begin` stages a fresh device identity for this install and
    // returns its first-publish body, signed by the current identity. Every
    // completed split mints a new device id and tells every contact a device
    // was added, so the webview can only REQUEST it. The engine's
    // `splitStage` is NOT confirm-gated in Rust (desktop and iOS go through
    // `ShellEngine::split_begin`, whose prompt is `ConfirmRequest::Split`);
    // here the gate is this method: the same core-written copy
    // (`splitConfirmCopy()`) in an OS dialog, and `splitStage` only from its
    // positive button. Steps:
    //  1. Validate `sessionId`.
    //  2. Claim [consentInFlight] (shared with the growth and trust
    //     methods, so consent dialogs never stack); held: `busy`, no dialog.
    //  3. On the executor, the cheap refusals before any dialog: `status()`
    //     (never provisions) must be enabled (`not_enabled`) and published
    //     (`not_published`), the same order as the desktop pre-checks. The
    //     remaining refusals (`owner_of_record_unknown`, `invalid_argument`
    //     `session_id`) come from `splitStage` itself after the tap.
    //  4. The dialog. Cancel is the default (keyboard focus), confirm stays
    //     disabled for GROWTH_CONFIRM_DELAY_MS and both buttons ignore
    //     obscured touches. Cancel, back, an outside tap and a dismiss from
    //     activity teardown ([handleOnDestroy]) all end in the dismiss
    //     listener: `declined`, nothing staged.
    //  5. Confirm: `splitStage(sessionId)`, resolved as `{ json }` with the
    //     payload for `PUT /e2ee/keys`. Commit and discard are the generic
    //     `e2ee_split_commit` / `e2ee_split_discard` arms.
    // Every core refusal reaches the webview as the core's own typed JSON
    // through [rejectScrubbed] (`not_enabled`, `not_published`,
    // `owner_of_record_unknown`, `invalid_argument`); the plugin's own
    // refusals use the same shape (`busy`, `declined`, `invalid_argument`
    // `sessionId`). No decline lockout: desktop has none for this prompt.
    // ================================================================

    /**
     * The open split dialog, if any. UI thread only. Kept so
     * [handleOnDestroy] can dismiss it, as for [growthDialog].
     */
    private var splitDialog: AlertDialog? = null

    /**
     * Make this install a separate device: the `e2ee_split_begin` command,
     * behind the native split dialog (steps in the section comment above).
     * Args: `sessionId` (this session, bound into the split proof). Resolves
     * `{ json }` with the staged first-publish payload (`split_from` +
     * `split_proof`).
     */
    @PluginMethod
    fun splitBegin(call: PluginCall) {
        val sessionId = call.getString("sessionId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"sessionId\"}")
            return
        }

        if (!consentInFlight.compareAndSet(false, true)) {
            call.reject("{\"type\":\"busy\"}")
            return
        }
        val held = AtomicBoolean(true)
        fun release() {
            if (held.compareAndSet(true, false)) consentInFlight.set(false)
        }

        try {
            executor.execute {
                try {
                    val status = org.json.JSONObject(engine().status())
                    if (!status.optBoolean("enabled", false)) {
                        throw E2eeException.Failure("{\"type\":\"not_enabled\"}")
                    }
                    if (!status.optBoolean("published", false)) {
                        throw E2eeException.Failure("{\"type\":\"not_published\"}")
                    }
                    val prompt = splitConfirmCopy()
                    activity.runOnUiThread {
                        // Resolve-once: the positive button and the dismiss
                        // listener race to settle the call; one wins.
                        val settled = AtomicBoolean(false)
                        try {
                            // A dialog without the core's warning or button
                            // copy is no consent: fail closed.
                            if (
                                prompt.title.isBlank() ||
                                    prompt.message.isBlank() ||
                                    prompt.confirmLabel.isBlank() ||
                                    prompt.cancelLabel.isBlank()
                            ) {
                                throw E2eeException.Failure("{\"type\":\"crypto_failure\"}")
                            }
                            val dialog =
                                AlertDialog.Builder(activity)
                                    .setTitle(prompt.title)
                                    .setMessage(prompt.message)
                                    .setPositiveButton(prompt.confirmLabel) { _, _ ->
                                        if (settled.compareAndSet(false, true)) {
                                            try {
                                                run(call) {
                                                    val json =
                                                        try {
                                                            engine().splitStage(sessionId)
                                                        } finally {
                                                            release()
                                                        }
                                                    resolveJson(call, json)
                                                }
                                            } catch (error: Throwable) {
                                                release()
                                                rejectScrubbed(call, error)
                                            }
                                        }
                                    }
                                    // No listener: the button dismisses the
                                    // dialog, and the dismiss listener declines.
                                    .setNegativeButton(prompt.cancelLabel, null)
                                    .create()
                            // Back and an outside tap cancel, and a cancel
                            // dismisses: both reach the dismiss listener.
                            dialog.setCanceledOnTouchOutside(true)
                            dialog.setOnDismissListener {
                                if (splitDialog === dialog) splitDialog = null
                                // Lost the race to a confirm: already settled.
                                if (settled.compareAndSet(false, true)) {
                                    release()
                                    call.reject("{\"type\":\"declined\"}")
                                }
                            }
                            dialog.setOnShowListener {
                                // Tapjacking: confirm ignores touches while
                                // another window covers it, and stays disabled
                                // for the first GROWTH_CONFIRM_DELAY_MS, so a
                                // tap aimed at what was under the dialog, or
                                // timed to its arrival, cannot commit.
                                dialog.getButton(AlertDialog.BUTTON_POSITIVE)?.let { confirm ->
                                    confirm.isEnabled = false
                                    confirm.filterTouchesWhenObscured = true
                                    confirm.postDelayed(
                                        { confirm.isEnabled = true },
                                        GROWTH_CONFIRM_DELAY_MS,
                                    )
                                }
                                // Cancel is the default: keyboard focus starts there.
                                dialog.getButton(AlertDialog.BUTTON_NEGATIVE)?.let { cancel ->
                                    cancel.filterTouchesWhenObscured = true
                                    cancel.requestFocus()
                                }
                            }
                            dialog.show()
                            splitDialog = dialog
                            AppLockState.trackDialog(dialog)
                        } catch (error: Throwable) {
                            if (settled.compareAndSet(false, true)) {
                                release()
                                rejectScrubbed(call, error)
                            }
                        }
                    }
                } catch (error: Throwable) {
                    release()
                    rejectScrubbed(call, error)
                }
            }
        } catch (error: Throwable) {
            release()
            rejectScrubbed(call, error)
        }
    }

    override fun handleOnDestroy() {
        // Activity teardown would remove a consent dialog's window without
        // running its listeners, leaving the request unanswered and the hold
        // taken. Dismissing it runs the dismiss listener: `declined`, hold
        // released. At most one of them is open (one shared hold).
        growthDialog?.dismiss()
        growthDialog = null
        identityDialog?.dismiss()
        identityDialog = null
        splitDialog?.dismiss()
        splitDialog = null
        // Protected-text dialogs: the flag first, so a dialog runnable still
        // queued behind this one finds it and never shows; then every open
        // one, whose dismiss lets go of the worker waiting on it, unanswered.
        textDialogs.destroyed = true
        textDialogs.dismissAll()
        // A running download or save goes on; its events go to the next
        // plugin to load, or nowhere.
        if (progressPlugin === this) progressPlugin = null
        super.handleOnDestroy()
    }

    // ================================================================
    // Protected channels: the text plane's dialog commands (S7 D2/D3)
    //
    // `e2ee_text_seat_list_sign`, `e2ee_text_owner_confirm_change`,
    // `e2ee_text_owner_handover_sign`, (S2) `e2ee_text_authority_sign`,
    // `e2ee_text_seat_list_recover_commit`, `e2ee_text_server_owner_confirm`
    // and `e2ee_text_server_seats_sign` (the last three ask once per page, one
    // dialog after another, under one hold of the slot)
    // are gated in RUST: each native method runs the whole flow (preview,
    // decline lockout, the core's copy, the
    // dialog, then the commit bound to exactly that preview), and no preview
    // or commit half is exported, so nothing here can skip the dialog. The
    // plugin only supplies the dialog ([TextConfirmDialog]) and the threading:
    //  1. Refuse `unavailable` unless the bridge is the main-frame-only
    //     WebMessageListener (S7 D9).
    //  2. Claim [consentInFlight], shared with the growth and trust methods
    //     above, so no two consent dialogs stack; a held slot is `busy`.
    //  3. Hop to [executor]: the Rust call blocks while the dialog is up, and
    //     Capacitor's single plugin thread must stay free. The dialog itself
    //     is posted to the UI thread.
    //  4. Release the slot in a `finally` around the Rust call, before the
    //     call settles; resolve `{json}` or reject with the core's error,
    //     verbatim (`declined`, `busy` for a lockout, `not_enabled`, ...).
    // A failure to reach the executor is `unavailable`; nothing was asked.
    // ================================================================

    /** The protected-text dialogs, for [handleOnDestroy]. */
    private val textDialogs = TextDialogs()

    /** The steps in the section comment above, for one dialog command. */
    private fun runTextDialog(call: PluginCall, command: (String, TextConfirm) -> String) {
        if (!MessageHandler.usingWebMessageListener) {
            call.reject("{\"type\":\"unavailable\"}")
            return
        }
        val argsJson = call.data.toString()
        val dialog = TextConfirmDialog({ activity }, textDialogs)

        if (!consentInFlight.compareAndSet(false, true)) {
            call.reject("{\"type\":\"busy\"}")
            return
        }
        val held = AtomicBoolean(true)
        fun release() {
            if (held.compareAndSet(true, false)) consentInFlight.set(false)
        }

        try {
            executor.execute {
                try {
                    val json =
                        try {
                            command(argsJson, dialog)
                        } finally {
                            release()
                        }
                    resolveJson(call, json)
                } catch (error: Throwable) {
                    release()
                    rejectScrubbed(call, error)
                }
            }
        } catch (error: Throwable) {
            release()
            call.reject("{\"type\":\"unavailable\"}")
        }
    }

    /**
     * Sign a channel's seat list: `e2ee_text_seat_list_sign`. A list that
     * seats a new user or raises the device cap needs the dialog; one that
     * does neither is signed with none. Resolves `{json}` (`SignedSeatList`).
     */
    @PluginMethod
    fun textSeatListSign(call: PluginCall) {
        runTextDialog(call) { args, confirm -> engine().textSeatListSign(args, confirm) }
    }

    /**
     * Accept a same-user owner device change: `e2ee_text_owner_confirm_change`.
     * A different-user signer gets the one-button information dialog and
     * `owner_changed{same_user:false}`, changing nothing. Resolves `{json}`.
     */
    @PluginMethod
    fun textOwnerConfirmChange(call: PluginCall) {
        runTextDialog(call) { args, confirm -> engine().textOwnerConfirmChange(args, confirm) }
    }

    /**
     * Sign an owner handover to this user's other device:
     * `e2ee_text_owner_handover_sign`. Always asks. Resolves `{json}`
     * (`SignedHandover`).
     */
    @PluginMethod
    fun textOwnerHandoverSign(call: PluginCall) {
        runTextDialog(call) { args, confirm -> engine().textOwnerHandoverSign(args, confirm) }
    }

    /**
     * Sign a channel's owner-device authority (S2): `e2ee_text_authority_sign`.
     * Always asks. Persists nothing; the webview passes the result to
     * `e2ee_text_seat_list_sign` as its `authority`. Resolves `{json}`
     * (`SignedAuthority`).
     */
    @PluginMethod
    fun textAuthoritySign(call: PluginCall) {
        runTextDialog(call) { args, confirm -> engine().textAuthoritySign(args, confirm) }
    }

    /**
     * Sign the list an owner recovery builds:
     * `e2ee_text_seat_list_recover_commit`. Always asks, once per page, and
     * only the last page signs; a decline on any page signs nothing. Refused
     * while owner recovery is off. Resolves `{json}` (`RecoverSigned`).
     */
    @PluginMethod
    fun textSeatListRecoverCommit(call: PluginCall) {
        runTextDialog(call) { args, confirm ->
            requireOwnerRecovery()
            engine().textSeatListRecoverCommit(args, confirm)
        }
    }

    /**
     * Accept a new device of a Protected server's owner:
     * `e2ee_text_server_owner_confirm`. Always asks, once per page, and only
     * the last page accepts; a decline on any page accepts nothing. Core may
     * ask first whether to compare safety codes: yes there resolves with
     * `compare_first` and accepts nothing, and closing that question goes on
     * to the pages. Resolves `{json}` (`ServerOwnerAnswer`).
     */
    @PluginMethod
    fun textServerOwnerConfirm(call: PluginCall) {
        runTextDialog(call) { args, confirm -> engine().textServerOwnerConfirm(args, confirm) }
    }

    /**
     * Sign the lists of many channels of a Protected server, all or none:
     * `e2ee_text_server_seats_sign`. Always asks, once per page, and only the
     * last page signs; a decline on any page signs nothing. Resolves
     * `{json}` (`ServerSigned[]`).
     */
    @PluginMethod
    fun textServerSeatsSign(call: PluginCall) {
        runTextDialog(call) { args, confirm -> engine().textServerSeatsSign(args, confirm) }
    }

    /**
     * The webview's protected-text probe (S7 D9): resolves
     * `{protocol, listenerBridge}`, `protocol` from the core's
     * `text_capability` JSON and `listenerBridge` from the bridge the
     * Capacitor patch recorded. A protocol that is not an integer rejects,
     * which the webview reads as no text plane.
     */
    @PluginMethod
    fun textCapability(call: PluginCall) {
        run(call) {
            val protocol =
                org.json.JSONObject(engine().textCapability()).opt("protocol") as? Int
                    ?: throw E2eeException.Failure("{\"type\":\"crypto_failure\"}")
            val result = JSObject()
            result.put("protocol", protocol)
            result.put("listenerBridge", MessageHandler.usingWebMessageListener)
            call.resolve(result)
        }
    }

    /**
     * ACCEPT a peer's downgrade — behind a BLOCKING NATIVE dialog (final-audit
     * MEDIUM). The receiver's move to plaintext must be a physical tap, not a
     * webview boolean. (The DECLINE path is handled by the generic
     * `e2ee_confirm_peer_downgrade` dispatch arm without a dialog.)
     */
    @PluginMethod
    fun confirmPeerDowngradeAccept(call: PluginCall) {
        // A locked phone is refused before anything is read or shown. It is a
        // rejection and not the Keep encrypted answer below: that answer is
        // recorded, and this refusal records nothing.
        if (rejectedWhileLocked(call)) return
        val conversationId = call.getString("conversationId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"conversationId\"}")
            return
        }
        activity.runOnUiThread {
            AlertDialog.Builder(activity)
                .setTitle("Encryption was turned off")
                .setMessage(
                    "The other side turned off end-to-end encryption for this " +
                        "conversation. If you continue, new messages you send will be " +
                        "readable by the server.\n\nSend unencrypted from now on?",
                )
                .setPositiveButton("Send unencrypted") { _, _ ->
                    // The phone may have locked while the dialog was up. The
                    // press closes the dialog either way.
                    if (rejectedWhileLocked(call)) return@setPositiveButton
                    run(call) {
                        engine().confirmPeerDowngrade(conversationId, true)
                        resolveJson(call, "null")
                    }
                }
                .setNegativeButton("Keep encrypted") { _, _ ->
                    run(call) {
                        engine().confirmPeerDowngrade(conversationId, false)
                        resolveJson(call, "null")
                    }
                }
                .setOnCancelListener {
                    run(call) {
                        engine().confirmPeerDowngrade(conversationId, false)
                        resolveJson(call, "null")
                    }
                }
                .show()
                .also {
                    guardDowngradeButtons(it)
                    AppLockState.trackDialog(it)
                }
        }
    }

    /**
     * Confirm a whole-call downgrade to plaintext (media plan section 3.4) —
     * behind a BLOCKING NATIVE dialog. The Android analog of the desktop
     * `e2ee_call_confirm_downgrade` command: the webview can only REQUEST;
     * the plaintext direction needs a physical tap.
     *
     * The non-enrolled roster shown is computed NATIVELY from the group's
     * VERIFIED MLS roster (`mlsCallNonEnrolled`) — the trust-load-bearing
     * part. The webview supplies the live SFU identities (attacker-controlled
     * only in the safe direction: it can distort the DISPLAYED set, never
     * suppress the dialog) plus display names for rendering. On confirm this
     * ARMS the native announce gate (`mlsCallMarkDowngradeConfirmed`) and
     * resolves; Cancel/back rejects with the typed `declined` error and arms
     * nothing.
     */
    @PluginMethod
    fun callConfirmDowngrade(call: PluginCall) {
        // A locked phone is refused before anything is read or shown.
        if (rejectedWhileLocked(call)) return
        val groupId = call.getString("groupId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"groupId\"}")
            return
        }
        // REQUIRED (plan-audit LOW-5): a missing array/object must NOT default
        // to empty — desktop hard-errors, and a silent empty set would distort
        // the native non-enrolled computation.
        val sfuParticipants = call.getArray("sfuParticipants")?.toList<String>() ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"sfuParticipants\"}")
            return
        }
        val displayNames = call.getObject("displayNames") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"displayNames\"}")
            return
        }
        // Compute the native set off the UI thread (roster verification), then
        // hop to the UI thread for the blocking dialog.
        executor.execute {
            try {
                val nonEnrolledJson = engine().mlsCallNonEnrolled(groupId, sfuParticipants)
                val identities = org.json.JSONArray(nonEnrolledJson)
                val rendered = ArrayList<String>(identities.length())
                for (i in 0 until identities.length()) {
                    val identity = identities.getString(i)
                    // Device-qualified identity → "name (raw_user_id)" so a
                    // mislabeling webview cannot hide WHO by supplying a false
                    // name (the raw id is always shown).
                    val userId = identity.substringBefore(':')
                    val name = displayNames.optString(userId, "")
                    rendered.add(if (name.isNotEmpty()) "$name ($userId)" else userId)
                }
                val who =
                    if (rendered.isEmpty()) {
                        // Fail toward prompting: the computed set may be empty
                        // (a lying or lagging webview), but the user still
                        // explicitly authorizes below.
                        " (participants could not be verified)"
                    } else {
                        " (" + rendered.joinToString(", ") + ")"
                    }
                activity.runOnUiThread { showConfirmDowngradeDialog(call, groupId, who) }
            } catch (error: Throwable) {
                rejectScrubbed(call, error)
            }
        }
    }

    private fun showConfirmDowngradeDialog(call: PluginCall, groupId: String, who: String) {
        // The roster was computed on another thread, so the phone may have
        // locked since the command began. Asked again here, before the dialog.
        if (rejectedWhileLocked(call)) return
        AlertDialog.Builder(activity)
            .setTitle("Turn off call encryption")
            .setMessage(
                "Someone in this call$who is not using end-to-end encryption. " +
                    "If you continue, your voice and video will be readable by the " +
                    "server for everyone in the call.\n\nTurn off encryption for " +
                    "this call?",
            )
            .setPositiveButton("Turn off") { _, _ ->
                // The phone may have locked while the dialog was up. The press
                // closes the dialog either way, and nothing is armed.
                if (rejectedWhileLocked(call)) return@setPositiveButton
                run(call) {
                    // Only this path arms the announce gate.
                    engine().mlsCallMarkDowngradeConfirmed(groupId)
                    resolveJson(call, "null")
                }
            }
            .setNegativeButton("Cancel") { _, _ -> call.reject("{\"type\":\"declined\"}") }
            .setOnCancelListener { call.reject("{\"type\":\"declined\"}") }
            .show()
            .also {
                guardDowngradeButtons(it)
                AppLockState.trackDialog(it)
            }
    }

    // ================================================================
    // Key backup & recovery (slice 5.5)
    //
    // The recovery CODE is the one secret that must reach a UI surface. On
    // Android there is NO webview in this path (design §7.2): the code is
    // minted/entered in a BLOCKING NATIVE `AlertDialog` owned by this plugin —
    // exactly the wipe/downgrade trust pattern. The engine returns the code to
    // THIS native code (Rust ↔ Kotlin, both installer-bundled and signed —
    // same trust class); the plugin displays it and forwards ONLY the opaque
    // ciphertext bundle (create/rotate) or the restore report (restore:
    // device ids and counts) to the webview courier, which PUT/GETs bundles
    // like any envelope.
    // The webview can REQUEST these flows and nothing else — it never sees the
    // code in either direction.
    // ================================================================

    /**
     * Copy the recovery code to the OS clipboard at the user's explicit
     * request. Flagged sensitive (`IS_SENSITIVE`, honored on Android 13+) so
     * the system suppresses the clipboard-content toast/preview; the same
     * exposure Signal accepts and documents (design §7.2). Older platforms
     * ignore the extra harmlessly.
     *
     * The clipboard is shared with the remote (`app.sloga.gg`) WebView, but
     * Android WebView denies JS clipboard-READ by default and the app installs
     * NO `WebChromeClient.onPermissionRequest` override that grants it — so a
     * compromised remote page cannot `navigator.clipboard.readText()` the code
     * back to the server. Keeping clipboard-read denied is a REQUIRED control
     * for this affordance (gate LOW).
     */
    private fun copyCodeToClipboard(code: String) {
        val clipboard =
            activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val clip = ClipData.newPlainText("Sloga recovery code", code)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            clip.description.extras =
                PersistableBundle().apply {
                    putBoolean("android.content.extra.IS_SENSITIVE", true)
                }
        }
        clipboard.setPrimaryClip(clip)
    }

    /**
     * CREATE a recovery code + first backup. Mirrors desktop
     * `e2ee_recovery_create`: the code is minted natively (a multi-second
     * Argon2id runs off the UI thread), shown once in a native dialog with a
     * copy affordance, and on acknowledgement ONLY the opaque ciphertext
     * bundle is returned to the webview for `PUT /e2ee/backup`.
     */
    @PluginMethod
    fun backupCreate(call: PluginCall) {
        val userId = call.getString("userId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"userId\"}")
            return
        }
        mintAndShowCode(call, userId, rotate = false)
    }

    /**
     * ROTATE the recovery code (mint a new one; the generation counter
     * continues, never resets). Re-auth is enforced in the UI, like the wipe
     * flow. Same native-display path as [backupCreate].
     */
    @PluginMethod
    fun backupRotate(call: PluginCall) {
        val userId = call.getString("userId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"userId\"}")
            return
        }
        mintAndShowCode(call, userId, rotate = true)
    }

    private fun mintAndShowCode(call: PluginCall, userId: String, rotate: Boolean) {
        // Argon2id (64 MiB) runs on the executor, never the UI thread.
        executor.execute {
            try {
                val json =
                    if (rotate) engine().backupRotate(userId) else engine().backupCreate(userId)
                val creation = org.json.JSONObject(json)
                val code = creation.getString("code")
                val bundle = creation.getJSONObject("bundle")
                val truncated = bundle.optBoolean("truncated", false)
                // The code is displayed natively; only `bundle` (opaque
                // ciphertext) is ever handed back to the webview. A fresh
                // CREATE that the user cancels rolls the just-minted local
                // state back (see rollbackOnCancel) so the settings card never
                // shows a phantom "backed up" state for a code the user never
                // saved. ROTATE cannot cleanly roll back (the prior key is gone
                // once a new one is minted) and matches desktop's window-close
                // semantics — an accepted §4.5/§8 durability residual.
                activity.runOnUiThread {
                    showRecoveryCodeDialog(
                        call,
                        code,
                        bundle.toString(),
                        truncated,
                        rollbackOnCancel = !rotate,
                    )
                }
            } catch (error: Throwable) {
                rejectScrubbed(call, error)
            }
        }
    }

    private fun dpToPx(dp: Int): Int =
        (dp * activity.resources.displayMetrics.density).toInt()

    /** Exclude the window's surface from screenshots / screen recording / the
     *  recents (app-switcher) snapshot — the recovery code must never be
     *  cached to disk or captured off-screen (gate MEDIUM; design §7.1's
     *  "never persisted on device" property).
     *
     *  Must be re-asserted from `setOnShowListener` (not only before `show()`):
     *  on-device (Retroid, Android 13) a pre-attach `setFlags` did NOT propagate
     *  to the live window — dumpsys showed no FLAG_SECURE and `screencap` still
     *  captured the code. Applying it once the window is attached makes it stick.
     *  Called in BOTH spots (belt-and-suspenders) so OEMs where the early call
     *  works have no unprotected first frame. Idempotent. */
    private fun secureWindow(dialog: AlertDialog) {
        dialog.window?.setFlags(
            WindowManager.LayoutParams.FLAG_SECURE,
            WindowManager.LayoutParams.FLAG_SECURE,
        )
    }

    private fun showRecoveryCodeDialog(
        call: PluginCall,
        code: String,
        bundleJson: String,
        truncated: Boolean,
        rollbackOnCancel: Boolean,
    ) {
        val pad = dpToPx(24)
        val layout =
            LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(pad, pad, pad, dpToPx(8))
            }
        val warning =
            TextView(activity).apply {
                text =
                    "Save this recovery code somewhere safe. It is shown only once. " +
                        "Anyone with this code and access to your account can read your " +
                        "message history — and Sloga cannot recover it for you." +
                        if (truncated) {
                            "\n\nYour history is large, so the oldest messages will not be " +
                                "included in this backup."
                        } else {
                            ""
                        }
                setPadding(0, 0, 0, dpToPx(16))
            }
        val codeView =
            TextView(activity).apply {
                text = code
                typeface = Typeface.MONOSPACE
                textSize = 18f
                // Deliberately NOT selectable: text selection exposes a
                // "Share" action-mode that would route the code to an
                // arbitrary app, bypassing the sanctioned Copy path (gate
                // MEDIUM). Copy is the only export affordance.
            }
        layout.addView(warning)
        layout.addView(codeView)

        val cancel: () -> Unit = {
            if (rollbackOnCancel) {
                // Undo the just-minted local backup_state (there was no prior
                // backup on the create path — the card only offers Create when
                // none exists), so a cancel leaves NO phantom backup.
                executor.execute {
                    try {
                        engine().backupForgetLocal()
                    } catch (error: Throwable) {
                        // Best-effort; a lingering local row only over-nags.
                    }
                    call.reject("{\"type\":\"declined\"}")
                }
            } else {
                call.reject("{\"type\":\"declined\"}")
            }
        }

        val dialog =
            AlertDialog.Builder(activity)
                .setTitle("Your recovery code")
                .setView(layout)
                .setCancelable(false)
                // Neutral "Copy" must NOT dismiss the dialog — overridden below.
                .setNeutralButton("Copy", null)
                .setPositiveButton("I've saved it") { _, _ ->
                    resolveJson(call, bundleJson)
                }
                .setNegativeButton("Cancel") { _, _ -> cancel() }
                .create()
        secureWindow(dialog)
        dialog.setOnShowListener {
            // Re-assert once the window is attached — the pre-show call does not
            // stick on all OEMs (see secureWindow).
            secureWindow(dialog)
            dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener {
                copyCodeToClipboard(code)
            }
        }
        dialog.show()
        AppLockState.trackDialog(dialog)
    }

    /**
     * RESTORE from the account's backup blobs using the code the user types
     * into a native dialog. Mirrors desktop `e2ee_recovery_restore`: the
     * webview has already fetched the opaque blobs (MFA-ticketed) and passes
     * them down as JSON; the code is entered natively and never leaves this
     * process. On success the store is rebuilt atomically under a fresh
     * Keystore-wrapped master as a NEW, unpublished device (multi-device
     * plan D1), and the core's `RestoreReport` JSON is returned verbatim:
     * `new_device_id` (this install), `device_id` (the source device, which
     * keeps working) and counts. Nothing is rekeyed or republished here; the
     * webview publishes the new device through `e2ee_enable`, which re-offers
     * its first publication behind its own MFA prompt (plan D3). A wrong
     * code keeps the dialog open to retry.
     */
    @PluginMethod
    fun backupRestore(call: PluginCall) {
        val userId = call.getString("userId") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"userId\"}")
            return
        }
        val blobsJson = call.getString("blobsJson") ?: run {
            call.reject("{\"type\":\"invalid_argument\",\"field\":\"blobs\"}")
            return
        }
        activity.runOnUiThread { showRestoreDialog(call, userId, blobsJson) }
    }

    private fun showRestoreDialog(call: PluginCall, userId: String, blobsJson: String) {
        val pad = dpToPx(24)
        val layout =
            LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(pad, pad, pad, dpToPx(8))
            }
        // Restore adds this install as a new device (multi-device plan D1);
        // this is the last surface before the code is entered, so it says so.
        val prompt =
            TextView(activity).apply {
                text =
                    "Enter your recovery code to bring your encrypted message history " +
                        "onto this device. It is added as a new device; your other " +
                        "devices keep working."
                setPadding(0, 0, 0, dpToPx(16))
            }
        val input =
            EditText(activity).apply {
                hint = "XXXXX-XXXXX-…"
                // Visible-password variation: shows the code so the user can
                // verify it while typing, but keeps it out of the IME's
                // learned dictionary / autofill / keystroke history (gate
                // MEDIUM), and upper-cased single-line for a Crockford code.
                inputType =
                    InputType.TYPE_CLASS_TEXT or
                        InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD or
                        InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS
                setSingleLine(true)
            }
        val errorView =
            TextView(activity).apply {
                visibility = View.GONE
                setPadding(0, dpToPx(8), 0, 0)
            }
        layout.addView(prompt)
        layout.addView(input)
        layout.addView(errorView)

        val dialog =
            AlertDialog.Builder(activity)
                .setTitle("Restore from recovery code")
                .setView(layout)
                .setCancelable(false)
                // Positive action overridden so a wrong code does NOT dismiss.
                .setPositiveButton("Restore", null)
                .setNegativeButton("Cancel") { _, _ -> call.reject("{\"type\":\"declined\"}") }
                .create()
        secureWindow(dialog)
        dialog.setOnShowListener {
            // Re-assert once the window is attached — the pre-show call does not
            // stick on all OEMs (see secureWindow).
            secureWindow(dialog)
            val restoreButton = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            restoreButton.setOnClickListener {
                val code = input.text.toString()
                if (code.isBlank()) {
                    errorView.text = "Enter your recovery code."
                    errorView.visibility = View.VISIBLE
                    return@setOnClickListener
                }
                restoreButton.isEnabled = false
                errorView.visibility = View.GONE
                // Restore runs Argon2id per blob — off the UI thread.
                executor.execute {
                    try {
                        // Rebuild the store as a new device (also re-wraps a
                        // fresh master via the Keystore protector) and open
                        // the engine on it. No postRestoreRekey: the restored
                        // device is new and unpublished, and e2ee_enable
                        // re-offers its first publication (plan D3).
                        val reportJson = engine().restore(userId, blobsJson, code)
                        activity.runOnUiThread { dialog.dismiss() }
                        resolveJson(call, reportJson)
                    } catch (error: E2eeException) {
                        val type = errorType(error.message)
                        if (type == "backup_code_mismatch") {
                            // The one "try again" signal — keep the dialog open.
                            activity.runOnUiThread {
                                errorView.text =
                                    "That code didn't match. Check it and try again."
                                errorView.visibility = View.VISIBLE
                                restoreButton.isEnabled = true
                            }
                        } else {
                            activity.runOnUiThread { dialog.dismiss() }
                            rejectScrubbed(call, error)
                        }
                    } catch (error: Throwable) {
                        activity.runOnUiThread { dialog.dismiss() }
                        rejectScrubbed(call, error)
                    }
                }
            }
        }
        dialog.show()
        AppLockState.trackDialog(dialog)
    }

    /** Parse the `type` tag out of a core error's scrubbed JSON message. */
    private fun errorType(message: String?): String {
        if (message == null || !message.startsWith("{")) return ""
        return try {
            org.json.JSONObject(message).optString("type", "")
        } catch (error: Exception) {
            ""
        }
    }

    /**
     * Open a hardened connection to an Autumn URL (slice-4 gate MEDIUM #3 /
     * #4 / #6). The session token rides on custom headers that Android does
     * NOT strip across a cross-host redirect, so:
     *  - redirects are DISABLED (an open-redirect on the honest Autumn host
     *    can't bounce the token/ciphertext to an attacker host);
     *  - the URL must be https (no cleartext token);
     *  - connect/read timeouts bound slow-loris thread exhaustion.
     * The auth header is the session token the webview already holds — the
     * same credential it sends on every API request.
     */
    private fun openAutumn(url: String): HttpURLConnection {
        val parsed = URL(url)
        if (!parsed.protocol.equals("https", ignoreCase = true)) {
            throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"url\"}")
        }
        val connection = parsed.openConnection() as HttpURLConnection
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 15_000
        connection.readTimeout = 30_000
        return connection
    }

    /**
     * Upload a prepared outbound attachment's CIPHERTEXT to Autumn's
     * opaque-blob route and record the returned blob id — entirely native,
     * so the ciphertext never transits the JS bridge. Files up to the legacy
     * 20 MiB cap only: a larger one goes through [attachmentUploadLarge].
     */
    @PluginMethod
    fun attachmentUpload(call: PluginCall) {
        run(call) {
            val localId = requireString(call, "localId")
            val url = requireString(call, "url")
            val authHeader = requireString(call, "authHeader")
            val authValue = requireString(call, "authValue")
            val recipientsJson = requireString(call, "recipientsJson")

            val ciphertext = engine().attachmentCiphertext(localId)
            // The core refuses a larger row before reading it; nothing above
            // the legacy cap is ever sent from one buffer here either.
            if (ciphertext.size > LEGACY_ONE_SHOT_CIPHERTEXT) {
                throw E2eeException.Failure("{\"type\":\"attachment_unavailable\",\"state\":\"too_large\"}")
            }

            val boundary = "sloga-e2ee-" + System.nanoTime()
            val connection = openAutumn(url)
            connection.requestMethod = "POST"
            connection.doOutput = true
            connection.setRequestProperty(authHeader, authValue)
            connection.setRequestProperty(
                "Content-Type",
                "multipart/form-data; boundary=$boundary",
            )

            DataOutputStream(connection.outputStream).use { out ->
                out.writeBytes("--$boundary\r\n")
                out.writeBytes(
                    "Content-Disposition: form-data; name=\"file\"; filename=\"blob\"\r\n",
                )
                out.writeBytes("Content-Type: application/octet-stream\r\n\r\n")
                out.write(ciphertext)
                out.writeBytes("\r\n--$boundary\r\n")
                out.writeBytes("Content-Disposition: form-data; name=\"recipients\"\r\n\r\n")
                out.writeBytes(recipientsJson)
                out.writeBytes("\r\n--$boundary--\r\n")
            }

            val status = connection.responseCode
            if (status != 200) {
                connection.disconnect()
                throw E2eeException.Failure("{\"type\":\"attachment_unavailable\",\"state\":\"upload_failed\"}")
            }

            // The upload response is a tiny JSON `{id}` — 64 KiB is ample
            val body =
                connection.inputStream.use { readBounded(it, 64 * 1024) }
                    .toString(Charsets.UTF_8)
            connection.disconnect()
            val blobId = org.json.JSONObject(body).optString("id", "")
            if (blobId.isEmpty()) {
                throw E2eeException.Failure("{\"type\":\"attachment_unavailable\",\"state\":\"upload_failed\"}")
            }

            engine().attachmentAttachBlob(localId, blobId)
            resolveJson(call, org.json.JSONObject.quote(blobId))
        }
    }

    /**
     * Fetch a pending inbound attachment's ciphertext and hand it straight
     * to the core (digest verification MANDATORY there before anything is
     * persisted). Resolves with the resulting state: `ready`, `expired`
     * (404/410 — marked natively), `failed` (digest mismatch — marked by
     * the core), or `pending` (transient error; the next sync retries).
     */
    @PluginMethod
    fun attachmentFetch(call: PluginCall) {
        runTransfer(call, oneShotFetches) {
            val localId = requireString(call, "localId")
            val url = requireString(call, "url")
            val authHeader = requireString(call, "authHeader")
            val authValue = requireString(call, "authValue")

            val state: String = try {
                val connection = openAutumn(url)
                connection.setRequestProperty(authHeader, authValue)
                when (val status = connection.responseCode) {
                    200 -> {
                        // A body that may be above 20 MiB is read on its own
                        // thread, one at a time; this thread is free now
                        val length = connection.contentLengthLong
                        readOneShotBody(
                            length,
                            Runnable {
                                try {
                                    val stored = storeOneShotBody(localId, connection, length)
                                    resolveJson(call, org.json.JSONObject.quote(stored))
                                } catch (error: Throwable) {
                                    rejectScrubbed(call, error)
                                }
                            },
                        )
                        return@runTransfer
                    }
                    404, 410 -> {
                        connection.disconnect()
                        engine().attachmentMarkUnavailable(localId, true)
                        "expired"
                    }
                    else -> {
                        connection.disconnect()
                        "pending"
                    }
                }
            } catch (error: E2eeException) {
                throw error
            } catch (error: Exception) {
                // Network failure: stay pending, retried on the next sync
                "pending"
            }

            resolveJson(call, org.json.JSONObject.quote(state))
        }
    }

    /**
     * Read a one-shot DM fetch's 200 body, of declared [length] (-1: none),
     * and hand it to the core: `ready`, `failed` (digest mismatch or
     * undecryptable; the core already marked the row failed, terminal) or
     * `pending` (the network failed mid-body; the next sync retries). A body
     * above its bound is the core's `oversized` refusal, thrown.
     */
    private fun storeOneShotBody(localId: String, connection: HttpURLConnection, length: Long): String {
        val bytes =
            try {
                // Ciphertext ceiling: the bundled core's cap; a larger GET
                // body is a hostile sender or server (OOM DoS #4). The
                // declared length is allocated once, not grown into.
                connection.inputStream.use { readBounded(it, MAX_ATTACHMENT_CIPHERTEXT, length) }
            } catch (error: E2eeException) {
                throw error
            } catch (error: Exception) {
                return "pending"
            } finally {
                connection.disconnect()
            }
        return try {
            engine().attachmentStore(localId, bytes)
            "ready"
        } catch (error: E2eeException) {
            "failed"
        }
    }

    // ================================================================
    // Protected channels: files (S3)
    //
    // The ciphertext goes between the core and Autumn here and never crosses
    // the JS bridge. JS decides on retries: one call is one HTTP attempt, and
    // an HTTP answer (or none, status 0) RESOLVES with its status; only a
    // refusal by the core or of the request rejects. URLs, the auth value,
    // names and bodies are never logged.
    // ================================================================

    /** [run] on a transfer pool: at most 2 of its kind at once, the rest wait. */
    private fun runTransfer(call: PluginCall, pool: ExecutorService, body: () -> Unit) {
        pool.execute {
            try {
                body()
            } catch (error: Throwable) {
                rejectScrubbed(call, error)
            }
        }
    }

    /** Take the file's base64 out of what `resolveText` serializes. */
    private fun holdFileBody(call: PluginCall) {
        val base64 = call.data.opt("plaintextBase64") as? String ?: return
        call.data.put("plaintextBase64", HeldFileBody(base64))
    }

    /**
     * `e2ee_text_attachment_prepare`: decode the file and hand it to the core.
     * The length is refused before anything is decoded.
     */
    private fun textAttachmentPrepare(engine: E2eeEngine, call: PluginCall): String {
        val channelId = requireString(call, "channelId")
        val name = requireString(call, "name")
        val mime = requireString(call, "mime")
        val held =
            call.data.remove("plaintextBase64") as? HeldFileBody
                ?: throw E2eeException.Failure(
                    "{\"type\":\"invalid_argument\",\"field\":\"plaintextBase64\"}",
                )
        if (held.base64.length > MAX_PROTECTED_BASE64) {
            throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"plaintext\"}")
        }
        val bytes =
            try {
                Base64.decode(held.base64, Base64.DEFAULT)
            } catch (error: IllegalArgumentException) {
                throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"plaintext\"}")
            }
        return engine.textAttachmentPrepare(channelId, name, mime, bytes)
    }

    /**
     * `e2ee_attachment_prepare`: the whole-buffer prepare of a DM file up to
     * the legacy 20 MiB cap, as [textAttachmentPrepare] does it. Its body is
     * held ([holdFileBody]), so [run] queues it on the bounded prepare pool;
     * the length is refused before anything is decoded. A larger file is
     * streamed ([attachmentStreamPush]).
     */
    private fun attachmentPrepare(engine: E2eeEngine, call: PluginCall): String {
        val peerUserId = requireString(call, "peerUserId")
        val name = requireString(call, "name")
        val mime = requireString(call, "mime")
        val held =
            call.data.remove("plaintextBase64") as? HeldFileBody
                ?: throw E2eeException.Failure(
                    "{\"type\":\"invalid_argument\",\"field\":\"plaintextBase64\"}",
                )
        if (held.base64.length > MAX_PROTECTED_BASE64) {
            throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"plaintext\"}")
        }
        val bytes =
            try {
                Base64.decode(held.base64, Base64.DEFAULT)
            } catch (error: IllegalArgumentException) {
                throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"plaintext\"}")
            }
        return engine.attachmentPrepare(peerUserId, name, mime, bytes)
    }

    /** Where a transfer goes and as whom. */
    private class TransferRequest(val url: String, val authHeader: String, val authValue: String)

    /** The checked request of a transfer of [channelId]; nothing is opened before this. */
    private fun transferRequest(call: PluginCall, channelId: String): TransferRequest {
        val url = requireString(call, "url")
        val authHeader = requireString(call, "authHeader")
        val authValue = requireString(call, "authValue")
        val refused =
            when {
                !isProtectedBlobsUrl(url, channelId) -> "url"
                !isProtectedAuthHeader(authHeader) -> "authHeader"
                !isProtectedAuthValue(authValue) -> "authValue"
                else -> return TransferRequest(url, authHeader, authValue)
            }
        throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"" + refused + "\"}")
    }

    /** A core JSON string result, decoded (never used with its quotes on). */
    private fun jsonString(json: String): String =
        org.json.JSONTokener(json).nextValue() as? String
            ?: throw E2eeException.Failure("{\"type\":\"crypto_failure\"}")

    /** A nullable string as JSON. */
    private fun quoteOrNull(value: String?): String =
        if (value == null) "null" else org.json.JSONObject.quote(value)

    /**
     * One upload attempt of a prepared, unsent file: the core's ciphertext to
     * `POST <url>`, and on 201 the returned blob id attached in the core.
     * Resolves `{json}` of `{"status", "body", "blobId"}`; `blobId` is set
     * only once the core has it. An answer always settles the call, whether or
     * not the webview still wants the file: a 429 reaches its gate either way.
     */
    @PluginMethod
    fun protectedAttachmentUpload(call: PluginCall) {
        if (!MessageHandler.usingWebMessageListener) {
            call.reject("{\"type\":\"unavailable\"}")
            return
        }
        runTransfer(call, protectedUploads) {
            val channelId = requireString(call, "channelId")
            val localId = requireString(call, "localId")
            val request = transferRequest(call, channelId)

            val engine = engine()
            val ciphertext = engine.textAttachmentCiphertext(channelId, localId)
            val connection = openAutumn(request.url)
            connection.readTimeout = PROTECTED_ANSWER_WAIT_MS
            connection.setRequestProperty(request.authHeader, request.authValue)
            val answer = postProtectedBlob(connection, ciphertext)

            var blobId: String? = null
            if (answer.status == 201) {
                blobId = answeredBlobId(answer.body)
                if (blobId != null) {
                    engine.textAttachmentAttach(
                        org.json.JSONObject()
                            .put("channelId", channelId)
                            .put("localId", localId)
                            .put("blobId", blobId)
                            .toString(),
                    )
                }
            }
            val body = if (answer.status == 201) null else answer.body
            resolveJson(
                call,
                "{\"status\":" + answer.status +
                    ",\"body\":" + quoteOrNull(body) +
                    ",\"blobId\":" + quoteOrNull(blobId) + "}",
            )
        }
    }

    /** The non-empty string `id` of a 201 answer, else null. */
    private fun answeredBlobId(body: String?): String? =
        try {
            (org.json.JSONObject(body ?: "").opt("id") as? String)?.takeIf { it.isNotEmpty() }
        } catch (error: org.json.JSONException) {
            null
        }

    /**
     * One fetch attempt of a received `pending` file: `GET <url>/<target>`,
     * at most the signed ciphertext length kept, straight into the core (its
     * length and digest checks come before anything is persisted). 404, 410
     * and an over-long answer are recorded as unavailable (over-long too, or
     * the same answer would be fetched again without limit). Any other answer
     * leaves the file pending. Resolves `{json}` of
     * `{"status", "body", "file"}`, `file` the core's FileMeta or null.
     */
    @PluginMethod
    fun protectedAttachmentFetch(call: PluginCall) {
        if (!MessageHandler.usingWebMessageListener) {
            call.reject("{\"type\":\"unavailable\"}")
            return
        }
        runTransfer(call, protectedFetches) {
            val channelId = requireString(call, "channelId")
            val messageId = requireString(call, "messageId")
            val idx = call.data.opt("idx")
            if (idx !is Int || idx < 0) {
                throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"idx\"}")
            }
            val request = transferRequest(call, channelId)

            val engine = engine()
            val slot =
                org.json.JSONObject()
                    .put("channelId", channelId)
                    .put("messageId", messageId)
                    .put("idx", idx)
                    .toString()
            val target = jsonString(engine.textAttachmentFetchTarget(slot))
            val expected = engine.textAttachmentExpectedLen(slot).toLong()
            if (expected < 1 || expected > MAX_PROTECTED_CIPHERTEXT) {
                throw E2eeException.Failure(
                    "{\"type\":\"attachment_unavailable\",\"state\":\"oversized\"}",
                )
            }

            val blobUrl =
                protectedBlobUrl(request.url, target)
                    ?: throw E2eeException.Failure("{\"type\":\"crypto_failure\"}")
            val connection = openAutumn(blobUrl)
            connection.setRequestProperty(request.authHeader, request.authValue)
            val answer = getProtectedBlob(connection, expected.toInt())

            val file: String? =
                when (answer.status) {
                    200 ->
                        if (answer.bytes == null) engine.textAttachmentUnavailable(slot)
                        else
                            engine.textAttachmentStore(
                                channelId,
                                messageId,
                                idx.toUInt(),
                                answer.bytes,
                            )
                    404, 410 -> engine.textAttachmentUnavailable(slot)
                    else -> null
                }
            val body = if (file == null) answer.body else null
            resolveJson(
                call,
                "{\"status\":" + answer.status +
                    ",\"body\":" + quoteOrNull(body) +
                    ",\"file\":" + (file ?: "null") + "}",
            )
        }
    }

    // ================================================================
    // Chunked attachment downloads (Phase 4 slice 4)
    //
    // Files over the chunked floor are downloaded by the core itself, never
    // by the page or by this plugin: these methods pass ids, the autumn base
    // and the session token VALUE, and the core builds every request. The
    // core compares `autumnBase` with the base [E2eeNative.engine] pinned
    // from BuildConfig when it built the engine, and answers
    // `transfer_failed` `{bad_base}` for anything else, before any request,
    // so there is no URL check here. Arguments are the desktop commands'
    // (`localId`, `autumnBase`, `sessionToken`, `allowDirect`, `confirmed`,
    // `channelId`); `allowDirect` goes through [allowDirectArg] only and
    // `confirmed` through [confirmedArg] only. Answers are the
    // core's: the row state, or its JSON error through [rejectScrubbed].
    // Nothing here logs an argument, retries or formats an error.
    // ================================================================

    /**
     * The progress sink of one chunked download: each event the core gives
     * (already throttled there) goes out as it is, through
     * [emitAttachmentProgress], with nothing added and no throttle here.
     *
     * The core calls it on a thread it started for the job (the last event on
     * the thread that called the download), never main. It MUST return at
     * once and MUST NEVER call the engine, `wipe` or restore: the download
     * that called it holds the core's transfer slot while it waits for this
     * call to return, and wipe and restore wait for that slot, so a sink that
     * reached either would deadlock. check-android-e2ee-fetch.mjs refuses an
     * engine call in this class.
     */
    private inner class AttachmentProgressRelay : AttachmentProgressSink {
        override fun onProgress(localId: String, done: ULong, total: ULong, phase: String) {
            emitAttachmentProgress(localId, done.toLong(), total.toLong(), phase)
        }
    }

    /**
     * `e2ee_attachment_fetch_chunked`: download a chunked DM file into its
     * row, digest-verified by the core before the row turns `ready`. Resolves
     * `{json}` with the row's state after the job (`"ready"`, `"pending"`,
     * `"failed"`, `"expired"`); rejects with the core's error (`transfer_busy`,
     * `transfer_paused`, `transfer_failed`, ...); `transfer_paused`
     * `{confirm}` for a file above the core's confirm maximum unless the
     * page sent `confirmed: true`. Progress goes out as
     * [ATTACHMENT_PROGRESS_EVENT]. Never provisions.
     */
    @PluginMethod
    fun attachmentFetchChunked(call: PluginCall) {
        runTransfer(call, chunkedTransfers) {
            val localId = requireString(call, "localId")
            val autumnBase = requireString(call, "autumnBase")
            val sessionToken = requireString(call, "sessionToken")
            val allowDirect = allowDirectArg(call.data)
            val confirmed = confirmedArg(call.data)
            val state =
                engine().attachmentFetchChunked(
                    localId,
                    autumnBase,
                    sessionToken,
                    allowDirect,
                    confirmed,
                    AttachmentProgressRelay(),
                )
            resolveJson(call, org.json.JSONObject.quote(state))
        }
    }

    /**
     * `e2ee_text_attachment_fetch_chunked`: [attachmentFetchChunked] for a
     * protected channel's file (same answers, same event; channel files are
     * never acked). Refused `unavailable` on the legacy bridge, like every
     * protected-channel command (S7 D9).
     */
    @PluginMethod
    fun textAttachmentFetchChunked(call: PluginCall) {
        if (!MessageHandler.usingWebMessageListener) {
            call.reject("{\"type\":\"unavailable\"}")
            return
        }
        runTransfer(call, chunkedTransfers) {
            val channelId = requireString(call, "channelId")
            val localId = requireString(call, "localId")
            val autumnBase = requireString(call, "autumnBase")
            val sessionToken = requireString(call, "sessionToken")
            val allowDirect = allowDirectArg(call.data)
            val confirmed = confirmedArg(call.data)
            val state =
                engine().channelAttachmentFetchChunked(
                    channelId,
                    localId,
                    autumnBase,
                    sessionToken,
                    allowDirect,
                    confirmed,
                    AttachmentProgressRelay(),
                )
            resolveJson(call, org.json.JSONObject.quote(state))
        }
    }

    /**
     * `e2ee_attachment_fetch_cancel`: stop the running chunked download of
     * `localId` (DM or channel) within about a second; that download keeps
     * its partial file and its own call rejects `transfer_paused`
     * `{cancelled}`. This call resolves `{json}` `null`, and is a no-op when
     * no such download runs. On [executor], not [chunkedTransfers], so it
     * never waits behind a download.
     */
    @PluginMethod
    fun attachmentFetchCancel(call: PluginCall) {
        run(call) {
            engine().attachmentFetchCancel(requireString(call, "localId"))
            resolveJson(call, "null")
        }
    }

    /**
     * `e2ee_attachment_ack_flush`: send every DM ack an earlier download
     * still owes. The page runs it once after sign-in. Resolves `{json}`
     * `null`; `transfer_busy` while a download runs (that download sends
     * them). Never provisions.
     */
    @PluginMethod
    fun attachmentAckFlush(call: PluginCall) {
        runTransfer(call, chunkedTransfers) {
            val autumnBase = requireString(call, "autumnBase")
            val sessionToken = requireString(call, "sessionToken")
            engine().attachmentAckFlush(autumnBase, sessionToken)
            resolveJson(call, "null")
        }
    }

    /**
     * `e2ee_network_metered`: whether the active network is metered, so the
     * page holds automatic downloads. Resolves `{json}` `true` or `false`;
     * unknown is `true` ([networkMeteredNow]). Never rejects.
     */
    @PluginMethod
    fun networkMetered(call: PluginCall) {
        resolveJson(call, if (networkMeteredNow(context)) "true" else "false")
    }

    // ================================================================
    // Large sends (Phase 4 send side)
    //
    // A file above the legacy 20 MiB cap never crosses the bridge whole: the
    // page streams its plaintext into the core 1 MiB at a time (begin, push
    // at the offset reached, finish; abort to give it up), and the core
    // uploads the finished ciphertext itself, to the autumn base
    // [E2eeNative.engine] pinned, with recipients it computes. One method per
    // desktop command, its camelCase name without `e2ee_`
    // (`e2ee_attachment_stream_push` is [attachmentStreamPush]); the one
    // exception is `e2ee_attachment_upload`, [attachmentUploadLarge] (and its
    // twin [textAttachmentUploadLarge]), since [attachmentUpload] is the
    // whole-buffer upload of a file up to 20 MiB. Arguments are the desktop
    // names; a push's bytes arrive as `plaintextBase64` (the prepare's name).
    // `total`, `offset` and `sizes` are JSON integers ([byteCountArg]).
    // `allowDirect` goes through [allowDirectArg] only, as for a download: the
    // page asks, the server decides per account. Answers are `{json}`: a
    // begin's local id and an upload's blob id as JSON strings, a finish's
    // PreparedAttachment and the pending list as the core's JSON, the limits
    // and the flush count as JSON numbers, the rest `null`. Errors
    // are the core's JSON through [rejectScrubbed], and `transfer_busy` when
    // a queue is full. An upload's progress is [ATTACHMENT_PROGRESS_EVENT],
    // phases `hash` then `upload`. Channel methods are refused `unavailable`
    // on the legacy bridge. Nothing here logs an argument, retries or formats
    // an error.
    // ================================================================

    /** [runTransfer] on a bounded pool: a full queue answers `transfer_busy` at once. */
    private fun runBounded(call: PluginCall, pool: ExecutorService, body: () -> Unit) {
        val task =
            Runnable {
                try {
                    body()
                } catch (error: Throwable) {
                    rejectScrubbed(call, error)
                }
            }
        if (!executeOrRefuse(pool, task)) call.reject(TRANSFER_BUSY)
    }

    /**
     * `e2ee_attachment_stream_begin`: open the stream of a DM file of `total`
     * plaintext bytes for `peerUserId`. Resolves its local id.
     */
    @PluginMethod
    fun attachmentStreamBegin(call: PluginCall) {
        runBounded(call, largeSends) {
            val peerUserId = requireString(call, "peerUserId")
            val name = requireString(call, "name")
            val mime = requireString(call, "mime")
            val total = byteCountArg(call.data, "total")
            val localId = engine().attachmentStreamBegin(peerUserId, name, mime, total)
            resolveJson(call, org.json.JSONObject.quote(localId))
        }
    }

    /**
     * `e2ee_attachment_stream_push`: the next bytes of the stream `localId`
     * at `offset`. At most 1 MiB, refused before it is decoded; our copy is
     * zeroed once the core has it.
     */
    @PluginMethod
    fun attachmentStreamPush(call: PluginCall) {
        runBounded(call, largeSends) {
            val localId = requireString(call, "localId")
            val offset = byteCountArg(call.data, "offset")
            val bytes = pushBodyArg(call.data)
            try {
                engine().attachmentStreamPush(localId, offset, bytes)
            } finally {
                bytes.fill(0)
            }
            resolveJson(call, "null")
        }
    }

    /** `e2ee_attachment_stream_finish`: resolves the core's PreparedAttachment. */
    @PluginMethod
    fun attachmentStreamFinish(call: PluginCall) {
        runBounded(call, largeSends) {
            val localId = requireString(call, "localId")
            resolveJson(call, engine().attachmentStreamFinish(localId))
        }
    }

    /** `e2ee_attachment_stream_abort`: drop the stream, its file and its key. */
    @PluginMethod
    fun attachmentStreamAbort(call: PluginCall) {
        runBounded(call, largeSends) {
            val localId = requireString(call, "localId")
            engine().attachmentStreamAbort(localId)
            resolveJson(call, "null")
        }
    }

    /** `e2ee_text_attachment_stream_begin`: [attachmentStreamBegin] for a file of `channelId`. */
    @PluginMethod
    fun textAttachmentStreamBegin(call: PluginCall) {
        if (!MessageHandler.usingWebMessageListener) {
            call.reject("{\"type\":\"unavailable\"}")
            return
        }
        runBounded(call, largeSends) {
            val channelId = requireString(call, "channelId")
            val name = requireString(call, "name")
            val mime = requireString(call, "mime")
            val total = byteCountArg(call.data, "total")
            val localId = engine().channelAttachmentStreamBegin(channelId, name, mime, total)
            resolveJson(call, org.json.JSONObject.quote(localId))
        }
    }

    /** `e2ee_text_attachment_stream_push`: [attachmentStreamPush] for a stream of `channelId`. */
    @PluginMethod
    fun textAttachmentStreamPush(call: PluginCall) {
        if (!MessageHandler.usingWebMessageListener) {
            call.reject("{\"type\":\"unavailable\"}")
            return
        }
        runBounded(call, largeSends) {
            val channelId = requireString(call, "channelId")
            val localId = requireString(call, "localId")
            val offset = byteCountArg(call.data, "offset")
            val bytes = pushBodyArg(call.data)
            try {
                engine().channelAttachmentStreamPush(channelId, localId, offset, bytes)
            } finally {
                bytes.fill(0)
            }
            resolveJson(call, "null")
        }
    }

    /** `e2ee_text_attachment_stream_finish`: resolves the core's ChannelPrepared. */
    @PluginMethod
    fun textAttachmentStreamFinish(call: PluginCall) {
        if (!MessageHandler.usingWebMessageListener) {
            call.reject("{\"type\":\"unavailable\"}")
            return
        }
        runBounded(call, largeSends) {
            val channelId = requireString(call, "channelId")
            val localId = requireString(call, "localId")
            resolveJson(call, engine().channelAttachmentStreamFinish(channelId, localId))
        }
    }

    /** `e2ee_text_attachment_stream_abort`: [attachmentStreamAbort] for a stream of `channelId`. */
    @PluginMethod
    fun textAttachmentStreamAbort(call: PluginCall) {
        if (!MessageHandler.usingWebMessageListener) {
            call.reject("{\"type\":\"unavailable\"}")
            return
        }
        runBounded(call, largeSends) {
            val channelId = requireString(call, "channelId")
            val localId = requireString(call, "localId")
            engine().channelAttachmentStreamAbort(channelId, localId)
            resolveJson(call, "null")
        }
    }

    /**
     * `e2ee_attachment_upload`: the core uploads the finished DM file
     * `localId` (above 20 MiB) and records its blob id; resolves the blob id.
     * BLOCKS on [engineUploads] for the whole upload. `transfer_paused` keeps
     * the session for the next call; [attachmentUploadCancel] stops it.
     */
    @PluginMethod
    fun attachmentUploadLarge(call: PluginCall) {
        runBounded(call, engineUploads) {
            val selfUserId = requireString(call, "selfUserId")
            val localId = requireString(call, "localId")
            val autumnBase = requireString(call, "autumnBase")
            val sessionToken = requireString(call, "sessionToken")
            val allowDirect = allowDirectArg(call.data)
            val blobId =
                engine().attachmentUpload(
                    selfUserId,
                    localId,
                    autumnBase,
                    sessionToken,
                    allowDirect,
                    progress = AttachmentProgressRelay(),
                )
            resolveJson(call, org.json.JSONObject.quote(blobId))
        }
    }

    /** `e2ee_text_attachment_upload`: [attachmentUploadLarge] for a file of `channelId`. */
    @PluginMethod
    fun textAttachmentUploadLarge(call: PluginCall) {
        if (!MessageHandler.usingWebMessageListener) {
            call.reject("{\"type\":\"unavailable\"}")
            return
        }
        runBounded(call, engineUploads) {
            val selfUserId = requireString(call, "selfUserId")
            val channelId = requireString(call, "channelId")
            val localId = requireString(call, "localId")
            val autumnBase = requireString(call, "autumnBase")
            val sessionToken = requireString(call, "sessionToken")
            val allowDirect = allowDirectArg(call.data)
            val blobId =
                engine().channelAttachmentUpload(
                    selfUserId,
                    channelId,
                    localId,
                    autumnBase,
                    sessionToken,
                    allowDirect,
                    progress = AttachmentProgressRelay(),
                )
            resolveJson(call, org.json.JSONObject.quote(blobId))
        }
    }

    /**
     * `e2ee_attachment_upload_cancel`: stop the running upload of `localId`
     * (DM or channel); its own call then rejects `transfer_paused`
     * `{cancelled}`. A no-op otherwise. On [executor], never behind an upload.
     */
    @PluginMethod
    fun attachmentUploadCancel(call: PluginCall) {
        run(call) {
            engine().attachmentUploadCancel(requireString(call, "localId"))
            resolveJson(call, "null")
        }
    }

    /**
     * `e2ee_attachment_upload_discard`: the user's Discard of an unsent large
     * file (`channelId` a string, or absent/null for a DM file). May wait for
     * its upload to stop and for the network, so it runs on [uploadUpkeep].
     * A channel file is refused `unavailable` on the legacy bridge.
     */
    @PluginMethod
    fun attachmentUploadDiscard(call: PluginCall) {
        runTransfer(call, uploadUpkeep) {
            val channelId = optionalString(call, "channelId")
            if (channelId != null && !MessageHandler.usingWebMessageListener) {
                throw E2eeException.Failure("{\"type\":\"unavailable\"}")
            }
            val localId = requireString(call, "localId")
            val autumnBase = requireString(call, "autumnBase")
            val sessionToken = requireString(call, "sessionToken")
            engine().attachmentUploadDiscard(channelId, localId, autumnBase, sessionToken)
            resolveJson(call, "null")
        }
    }

    /**
     * `e2ee_attachment_upload_limits`: the server's `max_bytes` for this
     * account as a JSON number (20000000 when unknown: large sends stay off).
     */
    @PluginMethod
    fun attachmentUploadLimits(call: PluginCall) {
        runTransfer(call, uploadUpkeep) {
            val autumnBase = requireString(call, "autumnBase")
            val sessionToken = requireString(call, "sessionToken")
            resolveJson(call, engine().attachmentUploadLimits(autumnBase, sessionToken).toString())
        }
    }

    /** `e2ee_attachment_owed_flush`: send owed aborts and deletes; resolves how many settled. */
    @PluginMethod
    fun attachmentOwedFlush(call: PluginCall) {
        runTransfer(call, uploadUpkeep) {
            val autumnBase = requireString(call, "autumnBase")
            val sessionToken = requireString(call, "sessionToken")
            resolveJson(call, engine().attachmentOwedFlush(autumnBase, sessionToken).toString())
        }
    }

    /** `e2ee_attachment_uploads_pending`: the core's PendingUpload list. */
    @PluginMethod
    fun attachmentUploadsPending(call: PluginCall) {
        run(call) {
            resolveJson(call, engine().attachmentUploadsPending())
        }
    }

    /**
     * `e2ee_attachment_send_check`: whether a message of `conversation` with
     * the files `localIds` may be sent as far as sizes go (the core's
     * `recipients_lack_large_files` otherwise). Resolves `null`.
     */
    @PluginMethod
    fun attachmentSendCheck(call: PluginCall) {
        run(call) {
            val selfUserId = requireString(call, "selfUserId")
            val localIds = requireStringList(call, "localIds")
            val conversation = requireString(call, "conversation")
            engine().attachmentSendCheck(selfUserId, localIds, conversation)
            resolveJson(call, "null")
        }
    }

    /**
     * `e2ee_attachment_send_precheck`: the same check for files of `sizes`
     * plaintext bytes, before any of them is streamed. Resolves `null`.
     */
    @PluginMethod
    fun attachmentSendPrecheck(call: PluginCall) {
        run(call) {
            val selfUserId = requireString(call, "selfUserId")
            val conversation = requireString(call, "conversation")
            val sizes = byteCountsArg(call.data, "sizes")
            engine().attachmentSendPrecheck(selfUserId, conversation, sizes)
            resolveJson(call, "null")
        }
    }

    // ================================================================
    // Streamed saves (Phase 4 renderer R1)
    //
    // The page names a file by ids only (`messageId`, `idx`, and `channelId`
    // for a protected channel); it never gives a descriptor, a URI, a path
    // or a type. The order is fixed: the core's save name and local id (a
    // refusal rejects before any picker, and no key is unsealed while the
    // picker is up), then the system document picker with that name, then
    // the save into the picked document. Its URI is recorded before the
    // document is opened, and a document a save did not finish is deleted,
    // at once or at the next start. Answers `{json}` `"saved"` or
    // `"dismissed"`, or rejects with the core's JSON error as it is.
    // Progress is [ATTACHMENT_PROGRESS_EVENT] with phase `save`, under the
    // row's local id; [attachmentFetchCancel] of that id stops a save too.
    // A recreated activity does not stop a save: the core owns the
    // descriptor and the thread is process-wide. One save at a time
    // ([saveInFlight]): a second is rejected `busy` before its lookups.
    // Nothing here logs.
    // ================================================================

    /**
     * [run] for a save's lookups, holding [saveInFlight]: a held slot
     * rejects `busy` before anything is read. A lookup that fails, or a run
     * that cannot start, gives the slot back before it answers.
     */
    private fun runSave(call: PluginCall, body: () -> Unit) {
        if (!saveInFlight.compareAndSet(false, true)) {
            call.reject("{\"type\":\"busy\"}")
            return
        }
        try {
            executor.execute {
                try {
                    body()
                } catch (error: Throwable) {
                    endSave(call)
                    rejectScrubbed(call, error)
                }
            }
        } catch (error: RejectedExecutionException) {
            endSave(call)
            call.reject("{\"type\":\"attachment_busy\"}")
        }
    }

    /**
     * A save has settled: Capacitor's saved copy of [call] is released (on
     * main, where the bridge keeps its table) and [saveInFlight] given back.
     * Called once per save, before it answers, so a page that starts the
     * next save on the answer is not refused `busy`. A restored call
     * ([PluginCall.CALLBACK_ID_DANGLING]) was never saved.
     */
    private fun endSave(call: PluginCall?) {
        if (call != null && call.callbackId != PluginCall.CALLBACK_ID_DANGLING) {
            bridge.executeOnMainThread { bridge.releaseCall(call) }
        }
        saveInFlight.set(false)
    }

    /** The `idx` argument: a JSON integer, 0 or above. */
    private fun requireIdx(call: PluginCall): UInt {
        val idx = call.data.opt("idx")
        if (idx !is Int || idx < 0) {
            throw E2eeException.Failure("{\"type\":\"invalid_argument\",\"field\":\"idx\"}")
        }
        return idx.toUInt()
    }

    /**
     * `e2ee_text_attachment_local_id`: the local id of file `idx` of message
     * `messageId` in the protected channel `channelId`, for
     * [textAttachmentFetchChunked] and [attachmentFetchCancel]. Resolves
     * `{json}` with it as a JSON string; rejects with the core's error.
     * Takes no transfer slot. Refused `unavailable` on the legacy bridge.
     */
    @PluginMethod
    fun textAttachmentLocalId(call: PluginCall) {
        if (!MessageHandler.usingWebMessageListener) {
            call.reject("{\"type\":\"unavailable\"}")
            return
        }
        run(call) {
            val channelId = requireString(call, "channelId")
            val messageId = requireString(call, "messageId")
            val idx = requireIdx(call)
            val localId = engine().channelAttachmentLocalId(channelId, messageId, idx)
            resolveJson(call, org.json.JSONObject.quote(localId))
        }
    }

    /** `e2ee_attachment_save_chunked`: save file `idx` of the DM message `messageId`. */
    @PluginMethod
    fun attachmentSaveChunked(call: PluginCall) {
        runSave(call) {
            val messageId = requireString(call, "messageId")
            val idx = requireIdx(call)
            val engine = engine()
            val name = engine.attachmentSaveName(messageId, idx)
            engine.attachmentSaveLocalId(messageId, idx)
            pickSaveDocument(call, name, "onDmSaveDocument")
        }
    }

    /**
     * `e2ee_text_attachment_save_chunked`: [attachmentSaveChunked] for file
     * `idx` of message `messageId` in the protected channel `channelId`.
     * Refused `unavailable` on the legacy bridge.
     */
    @PluginMethod
    fun textAttachmentSaveChunked(call: PluginCall) {
        if (!MessageHandler.usingWebMessageListener) {
            call.reject("{\"type\":\"unavailable\"}")
            return
        }
        runSave(call) {
            val channelId = requireString(call, "channelId")
            val messageId = requireString(call, "messageId")
            val idx = requireIdx(call)
            val engine = engine()
            val name = engine.channelAttachmentSaveName(channelId, messageId, idx)
            engine.channelAttachmentSaveLocalId(channelId, messageId, idx)
            pickSaveDocument(call, name, "onChannelSaveDocument")
        }
    }

    /**
     * Ask the system document picker for a new document named [name]; the
     * answer goes to [callback]. A picker that does not start ends the save.
     * Capacitor saves the call before it starts the picker, and answers a
     * call it has no launcher for itself, without saving it.
     */
    private fun pickSaveDocument(call: PluginCall, name: String, callback: String) {
        val intent =
            Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(SAVE_DOCUMENT_MIME)
                .putExtra(Intent.EXTRA_TITLE, name)
        bridge.executeOnMainThread {
            val started =
                try {
                    startActivityForResult(call, intent, callback)
                    true
                } catch (error: Exception) {
                    false
                }
            if (!started) {
                endSave(call)
                call.reject("{\"type\":\"unavailable\"}")
            } else if (bridge.getSavedCall(call.callbackId) == null) {
                endSave(call)
            }
        }
    }

    @ActivityCallback
    private fun onDmSaveDocument(call: PluginCall?, result: ActivityResult) {
        saveToDocument(call, result, channel = false)
    }

    @ActivityCallback
    private fun onChannelSaveDocument(call: PluginCall?, result: ActivityResult) {
        saveToDocument(call, result, channel = true)
    }

    /**
     * The picker's answer, on main, which only hands it on. No document:
     * `"dismissed"`. A document, on [chunkedSaves]: keep the grant, record
     * the URI, open the document truncated and detach its descriptor, hand
     * that to the core (which owns and closes it from then on), then drop
     * the record and give the grant back. Any failure first deletes the
     * document, then drops the record and rejects with the error as it is.
     *
     * No page to answer: no call, or the call Capacitor rebuilds after the
     * process was killed while the picker was up (Bridge.restoreInstanceState,
     * [PluginCall.CALLBACK_ID_DANGLING], whose answers go nowhere). Nothing is
     * written; the empty document the picker made is deleted off main (cut to
     * zero bytes where it cannot be). Every path ends the save ([endSave])
     * before it answers.
     */
    private fun saveToDocument(call: PluginCall?, result: ActivityResult, channel: Boolean) {
        val picked = if (result.resultCode == Activity.RESULT_OK) result.data?.data else null
        val app = context.applicationContext
        if (call == null || call.callbackId == PluginCall.CALLBACK_ID_DANGLING) {
            if (picked != null) {
                try {
                    chunkedSaves.execute { discardDocument(app.contentResolver, picked) }
                } catch (error: RejectedExecutionException) {
                    // Left empty: nothing was written to it.
                }
            }
            endSave(call)
            return
        }
        if (picked == null) {
            endSave(call)
            resolveJson(call, org.json.JSONObject.quote("dismissed"))
            return
        }
        val granted = result.data?.flags ?: 0
        runTransfer(call, chunkedSaves) {
            val resolver = app.contentResolver
            val uri = picked.toString()
            keepGrant(resolver, picked, granted)
            try {
                recordPendingSave(app, uri)
                val messageId = requireString(call, "messageId")
                val idx = requireIdx(call)
                val channelId = if (channel) requireString(call, "channelId") else null
                val engine = engine()
                val fd = openDetachedFd(resolver, picked)
                if (channelId == null) {
                    engine.attachmentSaveToFd(messageId, idx, fd, AttachmentProgressRelay())
                } else {
                    engine.channelAttachmentSaveToFd(channelId, messageId, idx, fd, AttachmentProgressRelay())
                }
            } catch (error: Throwable) {
                discardDocument(resolver, picked)
                dropPendingSave(app, uri)
                releaseDocument(resolver, picked)
                endSave(call)
                throw error
            }
            dropPendingSave(app, uri)
            releaseDocument(resolver, picked)
            endSave(call)
            resolveJson(call, org.json.JSONObject.quote("saved"))
        }
    }

    /** Persist the picker's grant on [uri] when it offers one, so a sweep at the next start can delete it. */
    private fun keepGrant(resolver: ContentResolver, uri: Uri, flags: Int) {
        if ((flags and Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION) == 0) return
        val modes = flags and (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        if (modes == 0) return
        try {
            resolver.takePersistableUriPermission(uri, modes)
        } catch (error: Exception) {
            // The save goes on; only a crash sweep could then fail to delete.
        }
    }

    /**
     * Open [uri] for writing, truncated, and detach its descriptor: the int
     * is the caller's to hand to the core, which closes it. The
     * ParcelFileDescriptor is closed (a no-op once detached).
     */
    private fun openDetachedFd(resolver: ContentResolver, uri: Uri): Int {
        val document = resolver.openFileDescriptor(uri, "wt") ?: throw IOException("document not opened")
        return document.use { it.detachFd() }
    }
}
