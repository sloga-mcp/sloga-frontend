package com.acutest.app.e2ee

import android.content.Context
import com.acutest.app.BuildConfig
import java.io.File
import uniffi.acutest_e2ee.E2eeEngine
import uniffi.acutest_e2ee.E2eeException

/**
 * Process-wide E2EE engine handle (the Android analog of the desktop's
 * managed `E2eeState`). Construction is cheap and does NOT open the store —
 * the engine opens lazily on first command, so a Keystore failure cannot
 * block app startup for users who never enabled E2EE.
 *
 * Shared by the Capacitor plugin (commands) and the WebView interceptor
 * (attachment rendering). [engine] is the only construction site: one engine
 * per store directory per process (two would be two transfer slots over one
 * set of partial files, and two engine locks over one store).
 */
object E2eeNative {
    @Volatile
    private var engine: E2eeEngine? = null

    fun engine(context: Context): E2eeEngine {
        return engine ?: synchronized(this) {
            engine ?: run {
                // App-private storage: files/e2ee — the OS sandbox is the
                // outer boundary, the Keystore-wrapped master key + AEAD
                // column encryption the inner one (same layering as desktop)
                val appContext = context.applicationContext
                val dir = File(appContext.filesDir, "e2ee")
                val built = E2eeEngine(dir.absolutePath, KeystoreProtector(appContext))
                // Pin the one autumn base the core may send the session
                // token to (chunked downloads), from BuildConfig only, before
                // the engine is stored or returned: no caller ever gets an
                // unpinned engine. Never reachable from the page; the core
                // compares every download's autumnBase with it and answers
                // `bad_base` for anything else. An empty value pins an empty
                // list. A refusal is not surfaced: the core has claimed the
                // pin either way, so every chunked download fails closed.
                // Touches no store and takes no lock, so construction stays
                // cheap and lazy.
                try {
                    built.pinAutumnBases(listOf(BuildConfig.AUTUMN_BASE).filter { it.isNotEmpty() })
                } catch (error: E2eeException) {
                    // Fails closed, see above.
                }
                engine = built
                built
            }
        }
    }
}
