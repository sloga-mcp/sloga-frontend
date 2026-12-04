package com.acutest.app.e2ee

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import com.getcapacitor.Bridge
import com.getcapacitor.BridgeWebViewClient
import java.io.ByteArrayInputStream

/** The render URL of one channel file (S3). */
internal class ChannelAttachmentPath(
    val channelId: String,
    val messageId: String,
    val idx: UInt,
)

private val CHANNEL_ATTACHMENT_PATH =
    Regex("/_e2ee-att/c/([A-Za-z0-9]{1,32})/([A-Za-z0-9]{1,32})/(0|[1-9][0-9]{0,9})")

/**
 * The channel file an ENCODED url path names, or null. The whole path must
 * match: no percent-encoding, no empty or extra segment, no signed, padded or
 * overlong index.
 */
internal fun channelAttachmentPath(encodedPath: String?): ChannelAttachmentPath? {
    val match = CHANNEL_ATTACHMENT_PATH.matchEntire(encodedPath ?: return null) ?: return null
    val (channelId, messageId, idx) = match.destructured
    return ChannelAttachmentPath(channelId, messageId, idx.toUIntOrNull() ?: return null)
}

/**
 * Serves decrypted E2EE attachments to the WebView — the Android analog of
 * the desktop `e2ee-att` custom protocol handler.
 *
 * `https://localhost/_e2ee-att/{message_id}/{idx}` (the Capacitor app
 * origin) is intercepted BEFORE Capacitor's asset server and answered with
 * natively-decrypted bytes. This is the ONLY path on which decrypted
 * attachment bytes reach the WebView; key material stays in the Rust core
 * (invariant 6). `https://localhost/_e2ee-att/c/{channel_id}/{message_id}/{idx}`
 * (S3) is the same for a protected channel's file; three segments only ever
 * open a DM row and five only ever a channel row.
 * Path validation and the render-mime whitelist (SVG and
 * non-media types degraded to octet-stream) are enforced in the Rust
 * binding (`open_attachment_for_render`), mirroring desktop exactly — this
 * class serves the result verbatim and only adds the same hardening
 * headers the desktop handler sets. Every failure is an opaque 404.
 */
// `open` so the watch-together Jellyfin interceptor (JellyfinWebViewClient)
// can chain onto the one WebViewClient slot Capacitor exposes; the E2EE
// handling itself is unchanged and runs for everything that isn't /_jf/.
open class E2eeWebViewClient(private val bridge: Bridge) : BridgeWebViewClient(bridge) {
    override fun shouldInterceptRequest(
        view: WebView?,
        request: WebResourceRequest?,
    ): WebResourceResponse? {
        val url = request?.url
        if (
            url != null &&
            url.host == "localhost" &&
            url.path?.startsWith("/_e2ee-att/") == true
        ) {
            // Subresource loads only (an <img>/<video> src): never a
            // top-level navigation, so a decrypted attachment can't be
            // opened as its own page (slice-4 gate LOW #7). The message
            // renderer must additionally never emit an interceptor URL from
            // peer-supplied markdown — attachments render solely through
            // EncryptedAttachment off the bridge's reactive metadata map,
            // not from message text.
            if (request.isForMainFrame) return notFound()
            return serve(url.pathSegments, url.encodedPath)
        }
        return super.shouldInterceptRequest(view, request)
    }

    private fun serve(segments: List<String>, encodedPath: String?): WebResourceResponse {
        try {
            // DM: ["_e2ee-att", messageId, idx]; channel (S3):
            // ["_e2ee-att", "c", channelId, messageId, idx]. The count decides
            // which, and nothing else is served.
            val content =
                when (segments.size) {
                    3 -> {
                        val idx = segments[2].toUIntOrNull() ?: return notFound()
                        E2eeNative.engine(bridge.context)
                            .openAttachmentForRender(segments[1], idx)
                    }
                    5 -> {
                        val path = channelAttachmentPath(encodedPath) ?: return notFound()
                        E2eeNative.engine(bridge.context)
                            .textAttachmentOpenForRender(path.channelId, path.messageId, path.idx)
                    }
                    else -> return notFound()
                }

            val response =
                WebResourceResponse(content.mime, null, ByteArrayInputStream(content.data))
            response.responseHeaders =
                mapOf(
                    "Cache-Control" to "no-store",
                    "X-Content-Type-Options" to "nosniff",
                    "Content-Security-Policy" to "sandbox",
                )
            return response
        } catch (error: Throwable) {
            // Opaque: no distinction between missing, not-ready, and
            // failed-digest at this surface (no existence oracle)
            return notFound()
        }
    }

    private fun notFound(): WebResourceResponse {
        val response =
            WebResourceResponse("text/plain", null, ByteArrayInputStream(ByteArray(0)))
        response.setStatusCodeAndReasonPhrase(404, "Not Found")
        return response
    }
}
