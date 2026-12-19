// TransferTests.swift: IE Wave 3 lane T7. D6 native ciphertext transfer:
// the Autumn host pin, refused redirects, header checks (incl. the authHeader
// allowlist) and the fetch cap.
//
// Every request AttachmentTransfer makes goes through T7ScriptedProtocol
// (installed via `AttachmentTransfer.protocolClassesForTesting`), which
// records it and answers from a per-host script. Nothing reaches the network.
// An unscripted host gets a 500, so even a regression that lets a request
// through lands on "pending" and never on an engine store method.
//
// Not covered here, because they call into the engine with the app's real
// store: a 200 within the cap (attachment_store), a 404/410
// (attachment_mark_unavailable) and a real upload (needs a prepared
// attachment). The network tests below do build `E2eeRuntime.shared`'s
// engine (fetch asks for it before the request), which opens no store.
import XCTest
@testable import SlogaE2ee

private let t7Pin = "https://app.sloga.gg/media"
private let t7Header = "X-Session-Token"
private let t7Value = "t7-session-value"
private let t7RedirectHost = "t7-redirect.invalid"
private let t7MiB = 1024 * 1024
/// AttachmentTransfer's one-shot fetch cap (its private
/// `fetchCiphertextCap`), AE2A(90_000_000) bytes. The sizes below derive
/// from it; a cap change must change this line too.
private let t7FetchCap = 90_001_388
/// Whole MiB chunks that fit under the cap; the cut comes with the next.
private let t7ChunksUnderCap = t7FetchCap / t7MiB
/// Chunks of the oversized stream: ten MiB past the cap.
private let t7StreamChunks = t7ChunksUnderCap + 10

// MARK: - Scripted URLProtocol

private enum T7Answer {
    case status(Int)
    case redirect(to: String)
    /// A 200 that streams `chunks` MiB, one MiB at a time, paced so a
    /// reader that cancels is seen to stop the stream early.
    case stream(chunks: Int, declaredLength: Int?)
}

private struct T7Request {
    let url: URL?
    let method: String?
    let headers: [String: String]

    func value(_ name: String) -> String? {
        headers.first { $0.key.caseInsensitiveCompare(name) == .orderedSame }?.value
    }
}

private final class T7Log: @unchecked Sendable {
    static let shared = T7Log()

    private let lock = NSLock()
    private var answers: [String: T7Answer] = [:]
    private var log: [T7Request] = []
    private var chunks = 0

    func reset() {
        lock.lock()
        answers = [:]
        log = []
        chunks = 0
        lock.unlock()
    }

    func script(_ host: String, _ answer: T7Answer) {
        lock.lock()
        answers[host.lowercased()] = answer
        lock.unlock()
    }

    func answer(forHost host: String?) -> T7Answer {
        lock.lock()
        defer { lock.unlock() }
        guard let host = host, let answer = answers[host.lowercased()] else {
            return .status(500)
        }
        return answer
    }

    func record(_ request: URLRequest) {
        lock.lock()
        log.append(T7Request(url: request.url, method: request.httpMethod, headers: request.allHTTPHeaderFields ?? [:]))
        lock.unlock()
    }

    var requests: [T7Request] {
        lock.lock()
        defer { lock.unlock() }
        return log
    }

    func noteChunk() {
        lock.lock()
        chunks += 1
        lock.unlock()
    }

    var chunksDelivered: Int {
        lock.lock()
        defer { lock.unlock() }
        return chunks
    }
}

private struct T7Unchecked<Value>: @unchecked Sendable {
    let value: Value
}

private final class T7ResultBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Value?

    func store(_ value: Value) {
        lock.lock()
        stored = value
        lock.unlock()
    }

    func load() -> Value? {
        lock.lock()
        defer { lock.unlock() }
        return stored
    }
}

/// A plain session's delegate that counts the body's bytes and drops them.
private final class T7ByteCounter: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let finished = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    private var count = 0
    private var error: Error?

    var received: Int {
        lock.lock()
        defer { lock.unlock() }
        return count
    }

    var failure: Error? {
        lock.lock()
        defer { lock.unlock() }
        return error
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.lock()
        count += data.count
        lock.unlock()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        self.error = error
        lock.unlock()
        finished.signal()
    }
}

private final class T7ScriptedProtocol: URLProtocol {
    private let stopLock = NSLock()
    private var stopped = false
    private let stopSignal = DispatchSemaphore(value: 0)

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        T7Log.shared.record(request)
        guard let client = client, let url = request.url else {
            return
        }
        switch T7Log.shared.answer(forHost: url.host) {
        case .status(let code):
            guard let response = HTTPURLResponse(url: url, statusCode: code, httpVersion: "HTTP/1.1",
                                                 headerFields: ["Content-Type": "application/octet-stream"])
            else {
                client.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
                return
            }
            client.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client.urlProtocol(self, didLoad: Data("t7".utf8))
            client.urlProtocolDidFinishLoading(self)

        case .redirect(let target):
            guard let targetURL = URL(string: target),
                  let response = HTTPURLResponse(url: url, statusCode: 302, httpVersion: "HTTP/1.1",
                                                 headerFields: ["Location": target])
            else {
                client.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
                return
            }
            // A copy of the request, custom headers included, as a following
            // session would send it on.
            var next = request
            next.url = targetURL
            client.urlProtocol(self, wasRedirectedTo: next, redirectResponse: response)
            // If the redirect is refused the load is not stopped: hand the
            // 302 over as the final response, as a real server's would be.
            let box = T7Unchecked(value: (self, client, response))
            DispatchQueue.global(qos: .userInitiated).async {
                let (proto, client, response) = box.value
                if proto.waitForStop(milliseconds: 1000) {
                    return
                }
                client.urlProtocol(proto, didReceive: response, cacheStoragePolicy: .notAllowed)
                client.urlProtocolDidFinishLoading(proto)
            }

        case .stream(let chunks, let declaredLength):
            var headers = ["Content-Type": "application/octet-stream"]
            if let declaredLength = declaredLength {
                headers["Content-Length"] = String(declaredLength)
            }
            guard let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers) else {
                client.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
                return
            }
            client.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            let box = T7Unchecked(value: (self, client))
            DispatchQueue.global(qos: .userInitiated).async {
                let (proto, client) = box.value
                let chunk = Data(repeating: 0x41, count: t7MiB)
                for _ in 0..<chunks {
                    client.urlProtocol(proto, didLoad: chunk)
                    T7Log.shared.noteChunk()
                    if proto.waitForStop(milliseconds: 150) {
                        return
                    }
                }
                client.urlProtocolDidFinishLoading(proto)
            }
        }
    }

    override func stopLoading() {
        stopLock.lock()
        let first = !stopped
        stopped = true
        stopLock.unlock()
        if first {
            stopSignal.signal()
        }
    }

    /// True once the session has stopped this load (consumes the signal).
    fileprivate func waitForStop(milliseconds: Int) -> Bool {
        stopSignal.wait(timeout: .now() + .milliseconds(milliseconds)) == .success
    }
}

// MARK: - Tests

final class TransferTests: XCTestCase {
    override func setUp() {
        super.setUp()
        T7Log.shared.reset()
        AttachmentTransfer.protocolClassesForTesting = [T7ScriptedProtocol.self]
    }

    override func tearDown() {
        AttachmentTransfer.protocolClassesForTesting = nil
        T7Log.shared.reset()
        super.tearDown()
    }

    // MARK: Host pin

    func testPinnedBaseIsTheInfoPlistAutumnOrigin() {
        XCTAssertEqual(AttachmentTransfer.pinnedBase()?.absoluteString, "https://app.sloga.gg/media")
    }

    func testIsAllowedUploadMatrix() throws {
        let base = try XCTUnwrap(URL(string: t7Pin))
        let accepted = [
            "https://app.sloga.gg/media/e2ee",
            "https://APP.Sloga.GG/media/e2ee",
            "https://app.sloga.gg:443/media/e2ee",
        ]
        let refused = [
            "http://app.sloga.gg/media/e2ee",
            "https://evil.example/media/e2ee",
            "https://app.sloga.gg.evil.example/media/e2ee",
            "https://evilapp.sloga.gg/media/e2ee",
            "https://sloga.gg/media/e2ee",
            "https://app.sloga.gg./media/e2ee",
            "https://app.sloga.gg:8443/media/e2ee",
            "https://app.sloga.gg:80/media/e2ee",
            "https://user@app.sloga.gg/media/e2ee",
            "https://user:pw@app.sloga.gg/media/e2ee",
            "https://:pw@app.sloga.gg/media/e2ee",
            "https://app.sloga.gg/media/e2ee?x=1",
            "https://app.sloga.gg/media/e2ee?",
            "https://app.sloga.gg/media/e2ee#f",
            "https://app.sloga.gg/media/e2ee#",
            "https://app.sloga.gg/media/e2ee/",
            "https://app.sloga.gg/media/e2ee/abc",
            "https://app.sloga.gg/media/e2ee/abc/def",
            "https://app.sloga.gg/e2ee",
            "https://app.sloga.gg/mediax/e2ee",
            "https://app.sloga.gg/media/E2EE",
            "https://app.sloga.gg/media/e2eex",
            "https://app.sloga.gg//media/e2ee",
            "https://app.sloga.gg/media/./e2ee",
            "https://app.sloga.gg/media/x/../e2ee",
            "https://app.sloga.gg/media/e2ee/.",
            "https://app.sloga.gg/media%2Fe2ee",
            "https://app.sloga.gg/media/e2ee%2F",
            "https://app.sloga.gg/media/%65%32%65%65",
            "wss://app.sloga.gg/media/e2ee",
            "file:///media/e2ee",
        ]
        for raw in accepted {
            try expectAllowed(raw, blob: false, true, base: base)
        }
        for raw in refused {
            try expectAllowed(raw, blob: false, false, base: base)
        }
    }

    func testIsAllowedFetchMatrix() throws {
        let base = try XCTUnwrap(URL(string: t7Pin))
        let longest = String(repeating: "a", count: 125) + "-_Z"
        let accepted = [
            "https://app.sloga.gg/media/e2ee/a",
            "https://app.sloga.gg/media/e2ee/abcDEF123",
            "https://app.sloga.gg/media/e2ee/A-_z09",
            "https://app.sloga.gg/media/e2ee/01HZY3K6V4QK1E7XJ9N2M5T8RB",
            "https://app.sloga.gg/media/e2ee/" + longest,
            "https://APP.sloga.gg/media/e2ee/abc",
            "https://app.sloga.gg:443/media/e2ee/abc",
        ]
        let refused = [
            "https://app.sloga.gg/media/e2ee/" + longest + "x",
            "https://app.sloga.gg/media/e2ee/",
            "https://app.sloga.gg/media/e2ee",
            "https://app.sloga.gg/media/e2ee/abc/",
            "https://app.sloga.gg/media/e2ee/abc/def",
            "https://app.sloga.gg/media/e2ee//abc",
            "https://app.sloga.gg/media/e2ee/a.b",
            "https://app.sloga.gg/media/e2ee/.",
            "https://app.sloga.gg/media/e2ee/..",
            "https://app.sloga.gg/media/e2ee/../e2ee/abc",
            "https://app.sloga.gg/media/x/../e2ee/abc",
            "https://app.sloga.gg/media/e2ee/./abc",
            "https://app.sloga.gg/media/e2ee/%2E%2E",
            "https://app.sloga.gg/media/e2ee/%2e%2e",
            "https://app.sloga.gg/media/e2ee/abc%2Fdef",
            "https://app.sloga.gg/media/e2ee/abc%2fdef",
            "https://app.sloga.gg/media/e2ee%2Fabc",
            "https://app.sloga.gg/media/e2ee/%61bc",
            "https://app.sloga.gg/media/e2ee/abc%20",
            "https://app.sloga.gg/media/e2ee/%C3%A9",
            "https://app.sloga.gg/media/e2ee/abc;x",
            "https://app.sloga.gg/media/e2ee/abc?x=1",
            "https://app.sloga.gg/media/e2ee/abc?",
            "https://app.sloga.gg/media/e2ee/abc#f",
            "http://app.sloga.gg/media/e2ee/abc",
            "https://evil.example/media/e2ee/abc",
            "https://app.sloga.gg.evil.example/media/e2ee/abc",
            "https://app.sloga.gg:8443/media/e2ee/abc",
            "https://user@app.sloga.gg/media/e2ee/abc",
            "https://user:pw@app.sloga.gg/media/e2ee/abc",
            "https://app.sloga.gg/media/E2EE/abc",
            "https://app.sloga.gg/e2ee/abc",
            "https://app.sloga.gg/mediax/e2ee/abc",
            "https://app.sloga.gg/media/e2eex/abc",
            "https://app.sloga.gg/other/media/e2ee/abc",
        ]
        for raw in accepted {
            try expectAllowed(raw, blob: true, true, base: base)
        }
        for raw in refused {
            try expectAllowed(raw, blob: true, false, base: base)
        }
    }

    func testIsAllowedRefusesANonHttpsBase() throws {
        let httpBase = try XCTUnwrap(URL(string: "http://app.sloga.gg/media"))
        try expectAllowed("http://app.sloga.gg/media/e2ee", blob: false, false, base: httpBase)
        try expectAllowed("https://app.sloga.gg/media/e2ee", blob: false, false, base: httpBase)
        try expectAllowed("http://app.sloga.gg/media/e2ee/abc", blob: true, false, base: httpBase)
    }

    // MARK: Rejected before any request

    func testFetchRejectsAnOffPinURLBeforeAnyRequest() {
        let offPin = [
            "https://evil.example/media/e2ee/abcDEF123",
            "http://app.sloga.gg/media/e2ee/abcDEF123",
            "https://app.sloga.gg:8443/media/e2ee/abcDEF123",
            "https://user:pw@app.sloga.gg/media/e2ee/abcDEF123",
            "https://app.sloga.gg/media/e2ee",
            "https://app.sloga.gg/media/e2ee/abc/def",
            "https://app.sloga.gg/media/e2ee/abc%2Fdef",
            "https://app.sloga.gg/media/e2ee/../e2ee/abc",
            "https://app.sloga.gg/media/e2ee/abc?x=1",
            "",
            "not a url",
        ]
        for raw in offPin {
            assertRejected(fetch(raw), field: "url", "fetch \(raw.debugDescription)")
        }
        XCTAssertEqual(T7Log.shared.requests.count, 0, "a refused fetch URL produced a request")
    }

    func testFetchRejectsABadAuthHeaderBeforeAnyRequest() {
        let url = t7Pin + "/e2ee/abcDEF123"
        let badHeaders = [
            "X Session-Token",
            "X-Session-Token:",
            "",
            String(repeating: "A", count: 65),
            "X-S\u{E9}ssion",
            "X-Session\r\nX-Evil",
        ]
        for header in badHeaders {
            assertRejected(fetch(url, header: header), field: "authHeader", "fetch header \(header.debugDescription)")
        }
        XCTAssertEqual(T7Log.shared.requests.count, 0, "a refused fetch header produced a request")
    }

    func testFetchRejectsAnAuthValueThatCouldSplitTheRequest() {
        let url = t7Pin + "/e2ee/abcDEF123"
        let badValues = [
            "t7\rvalue",
            "t7\nvalue",
            "t7\r\nX-Evil: 1",
            "t7\u{0}value",
        ]
        for value in badValues {
            assertRejected(fetch(url, value: value), field: "authValue", "fetch value \(value.debugDescription)")
        }
        XCTAssertEqual(T7Log.shared.requests.count, 0, "a refused fetch value produced a request")
    }

    func testUploadRejectsADisallowedURLBeforeAnyRequest() {
        let disallowed = [
            "https://evil.example/media/e2ee",
            "http://app.sloga.gg/media/e2ee",
            "https://app.sloga.gg/media/e2ee/",
            "https://app.sloga.gg/media/e2ee/abcDEF123",
            "https://app.sloga.gg/media/e2ee?x=1",
            "https://app.sloga.gg/media/./e2ee",
            "https://app.sloga.gg/media%2Fe2ee",
            "https://app.sloga.gg/e2ee",
            "",
        ]
        for raw in disallowed {
            assertRejected(upload(raw), field: "url", "upload \(raw.debugDescription)")
        }
        XCTAssertEqual(T7Log.shared.requests.count, 0, "a refused upload URL produced a request")
    }

    func testUploadRejectsBadAuthBeforeAnyRequest() {
        let url = t7Pin + "/e2ee"
        for header in ["X Session-Token", "X-Session-Token:", "", String(repeating: "B", count: 65)] {
            assertRejected(upload(url, header: header), field: "authHeader", "upload header \(header.debugDescription)")
        }
        for value in ["t7\rvalue", "t7\nvalue", "t7\u{0}value"] {
            assertRejected(upload(url, value: value), field: "authValue", "upload value \(value.debugDescription)")
        }
        XCTAssertEqual(T7Log.shared.requests.count, 0, "a refused upload header produced a request")
    }

    // MARK: Network behaviour that never reaches an engine method

    func testFetchRequestIsAGetWithTheAuthHeaderAndNoCookie() throws {
        let url = t7Pin + "/e2ee/T7shape"
        assertResolved(fetch(url), "pending", "fetch answered 500")
        let requests = T7Log.shared.requests
        XCTAssertEqual(requests.count, 1)
        let sent = try XCTUnwrap(requests.first)
        XCTAssertEqual(sent.url?.absoluteString, url)
        XCTAssertEqual(sent.method, "GET")
        XCTAssertEqual(sent.value(t7Header), t7Value)
        XCTAssertNil(sent.value("Cookie"), "the fetch carried a Cookie header")
    }

    // MARK: authHeader allowlist (audit n3)

    /// Exactly the names stoat.js's `client.authenticationHeader` returns
    /// (stoat.js 3f65a1e5 src/Client.ts:789-792), in any ASCII case.
    func testAllowlistedAuthHeadersAreSentInAnyCase() {
        let accepted: [(sent: String, canonical: String)] = [
            ("X-Session-Token", "X-Session-Token"),
            ("x-session-token", "X-Session-Token"),
            ("X-SESSION-TOKEN", "X-Session-Token"),
            ("x-SeSsIoN-tOkEn", "X-Session-Token"),
            ("X-Bot-Token", "X-Bot-Token"),
            ("x-bot-token", "X-Bot-Token"),
            ("X-BOT-TOKEN", "X-Bot-Token"),
        ]
        for (index, entry) in accepted.enumerated() {
            T7Log.shared.reset()
            assertResolved(fetch(t7Pin + "/e2ee/T7allow\(index)", header: entry.sent), "pending", "header \(entry.sent)")
            let requests = T7Log.shared.requests
            XCTAssertEqual(requests.count, 1, "header \(entry.sent)")
            XCTAssertEqual(requests.first?.value(entry.canonical), t7Value, "header \(entry.sent)")
            let other = entry.canonical == "X-Bot-Token" ? "X-Session-Token" : "X-Bot-Token"
            XCTAssertNil(requests.first?.value(other), "header \(entry.sent) also sent as \(other)")
        }
    }

    /// Anything else is refused before a request exists: the token must not
    /// be aimable at Host, Authorization, Cookie or any other header.
    func testNonAllowlistedAuthHeadersAreRefusedBeforeAnyRequest() {
        let refused = [
            "Host",
            "host",
            "Authorization",
            "Cookie",
            "Set-Cookie",
            "Proxy-Authorization",
            "Content-Type",
            "Content-Length",
            "Transfer-Encoding",
            "Connection",
            "Origin",
            "Referer",
            "X-Forwarded-For",
            "X-Session",
            "Session-Token",
            "X-Session-Token2",
            "X-Session-Tokens",
            "XX-Session-Token",
            "X-Bot-Token-",
            "-X-Bot-Token",
            "X-Bot",
            "X_Session_Token",
            "XSessionToken",
            String(repeating: "C", count: 64),
            // The Kelvin sign lowercases to an ASCII "k".
            "X-Bot-To\u{212A}en",
            "X-Session-To\u{212A}en",
        ]
        for header in refused {
            assertRejected(fetch(t7Pin + "/e2ee/abcDEF123", header: header), field: "authHeader", "fetch header \(header.debugDescription)")
            assertRejected(upload(t7Pin + "/e2ee", header: header), field: "authHeader", "upload header \(header.debugDescription)")
        }
        XCTAssertEqual(T7Log.shared.requests.count, 0, "a refused auth header produced a request")
    }

    func testFetchNon200StatusesStayPending() {
        for status in [500, 502, 503, 401, 403, 429, 204, 206] {
            T7Log.shared.reset()
            T7Log.shared.script("app.sloga.gg", .status(status))
            assertResolved(fetch(t7Pin + "/e2ee/T7status"), "pending", "status \(status)")
            XCTAssertEqual(T7Log.shared.requests.count, 1, "status \(status)")
        }
    }

    func testFetchRefusesARedirect() {
        let targets = [
            "https://\(t7RedirectHost)/media/e2ee/T7redirected",
            t7Pin + "/e2ee/T7redirectedSameHost",
        ]
        for target in targets {
            T7Log.shared.reset()
            T7Log.shared.script("app.sloga.gg", .redirect(to: target))
            assertResolved(fetch(t7Pin + "/e2ee/T7redirect"), "pending", "302 to \(target)")
            let requests = T7Log.shared.requests
            XCTAssertEqual(requests.count, 1, "the redirect to \(target) was followed")
            XCTAssertEqual(requests.first?.url?.absoluteString, t7Pin + "/e2ee/T7redirect")
            XCTAssertFalse(requests.contains { $0.url?.host == t7RedirectHost }, "the session token went to the redirect target")
        }
    }

    func testFetchStopsReadingAStreamedBodyOverTheCap() {
        T7Log.shared.script("app.sloga.gg", .stream(chunks: t7StreamChunks, declaredLength: nil))
        assertResolved(fetch(t7Pin + "/e2ee/T7big"), "pending", "streamed body past the cap")
        XCTAssertEqual(T7Log.shared.requests.count, 1)
        let delivered = T7Log.shared.chunksDelivered
        XCTAssertLessThan(delivered, t7StreamChunks, "the transfer read the whole oversized body")
        // Every whole MiB under the cap is taken; the cut comes with the next.
        XCTAssertGreaterThan(delivered, t7ChunksUnderCap, "the transfer stopped before the cap was reached")
    }

    func testFetchRefusesADeclaredOversizeBodyAtTheHeaders() {
        // One byte over the cap is refused before any of the body is read.
        T7Log.shared.script("app.sloga.gg", .stream(chunks: t7StreamChunks, declaredLength: t7FetchCap + 1))
        assertResolved(fetch(t7Pin + "/e2ee/T7declared"), "pending", "declared cap + 1 body")
        XCTAssertEqual(T7Log.shared.requests.count, 1)
        XCTAssertLessThanOrEqual(T7Log.shared.chunksDelivered, 2, "a declared oversize body was read")
    }

    func testFetchAcceptsADeclaredLengthAtTheCap() {
        // Exactly the cap is in range: the headers pass and the body is read
        // up to the cap. The stream then sends more than it declared, so the
        // streamed cut stops it (pending, and the engine is never asked to
        // store anything).
        T7Log.shared.script("app.sloga.gg", .stream(chunks: t7StreamChunks, declaredLength: t7FetchCap))
        assertResolved(fetch(t7Pin + "/e2ee/T7declaredAtCap"), "pending", "declared cap body")
        XCTAssertEqual(T7Log.shared.requests.count, 1)
        let delivered = T7Log.shared.chunksDelivered
        XCTAssertGreaterThan(delivered, t7ChunksUnderCap, "a body declared at exactly the cap was refused early")
        XCTAssertLessThan(delivered, t7StreamChunks, "the transfer read past the cap")
    }

    // MARK: Harness controls (prove the scripted protocol can show the bad case)

    func testHarnessControlAPlainSessionFollowsTheRedirectAndForwardsTheToken() throws {
        T7Log.shared.script("app.sloga.gg", .redirect(to: "https://\(t7RedirectHost)/media/e2ee/T7redirected"))
        let session = URLSession(configuration: plainConfiguration())
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: try XCTUnwrap(URL(string: t7Pin + "/e2ee/T7plain")))
        request.setValue(t7Value, forHTTPHeaderField: t7Header)
        let done = expectation(description: "plain session finished")
        session.dataTask(with: request) { _, _, _ in
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: 30)

        let requests = T7Log.shared.requests
        XCTAssertEqual(requests.count, 2, "a default session should have followed the redirect")
        XCTAssertEqual(requests.last?.url?.host, t7RedirectHost)
        XCTAssertEqual(requests.last?.value(t7Header), t7Value, "a default session forwards the token on a redirect")
    }

    func testHarnessControlAPlainSessionReadsTheWholeOversizedStream() throws {
        T7Log.shared.script("app.sloga.gg", .stream(chunks: t7StreamChunks, declaredLength: nil))
        // Counts the bytes as they arrive rather than keeping the body.
        let counter = T7ByteCounter()
        let session = URLSession(configuration: plainConfiguration(), delegate: counter, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        session.dataTask(with: try XCTUnwrap(URL(string: t7Pin + "/e2ee/T7plainBig"))).resume()
        XCTAssertEqual(counter.finished.wait(timeout: .now() + 30), .success, "plain session did not finish")

        XCTAssertNil(counter.failure, "plain session failed")
        XCTAssertEqual(counter.received, t7StreamChunks * t7MiB)
        XCTAssertEqual(T7Log.shared.chunksDelivered, t7StreamChunks)
    }

    // MARK: Helpers

    private func expectAllowed(_ raw: String, blob: Bool, _ expected: Bool, base: URL,
                               file: StaticString = #filePath, line: UInt = #line) throws {
        let url = try XCTUnwrap(URL(string: raw), "test URL does not parse: \(raw)", file: file, line: line)
        XCTAssertEqual(AttachmentTransfer.isAllowed(url, base: base, blob: blob), expected,
                       "\(blob ? "fetch" : "upload") \(raw) against \(base.absoluteString)", file: file, line: line)
    }

    private func plainConfiguration() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [T7ScriptedProtocol.self] + (configuration.protocolClasses ?? [])
        return configuration
    }

    private func fetch(_ url: String, header: String = t7Header, value: String = t7Value) -> Result<String, Error>? {
        let localId = "t7-" + UUID().uuidString
        return offMain {
            try AttachmentTransfer.fetch(localId: localId, url: url, authHeader: header, authValue: value)
        }
    }

    private func upload(_ url: String, header: String = t7Header, value: String = t7Value) -> Result<String, Error>? {
        let localId = "t7-" + UUID().uuidString
        return offMain {
            try AttachmentTransfer.upload(localId: localId, url: url, authHeader: header, authValue: value, recipientsJson: "[]")
        }
    }

    /// Transfers block and assert they are off main: run on an 8 MiB thread.
    private func offMain(_ body: @escaping () throws -> String) -> Result<String, Error>? {
        let done = expectation(description: "transfer call returned")
        let box = T7ResultBox<Result<String, Error>>()
        runOnDedicatedThread(name: "gg.sloga.e2ee.t7-test") {
            box.store(Result { try body() })
            done.fulfill()
        }
        wait(for: [done], timeout: 30)
        return box.load()
    }

    private func assertRejected(_ outcome: Result<String, Error>?, field: String, _ label: String,
                                file: StaticString = #filePath, line: UInt = #line) {
        guard let outcome = outcome else {
            XCTFail("\(label): the call did not return in time", file: file, line: line)
            return
        }
        switch outcome {
        case .success(let resolved):
            XCTFail("\(label): expected invalid_argument(\(field)), resolved \(resolved)", file: file, line: line)
        case .failure(let error):
            XCTAssertEqual(error as? E2eeReject, E2eeReject.invalidArgument(field), label, file: file, line: line)
            XCTAssertEqual(rejectJson(for: error), "{\"type\":\"invalid_argument\",\"field\":\"\(field)\"}", label, file: file, line: line)
        }
    }

    private func assertResolved(_ outcome: Result<String, Error>?, _ expected: String, _ label: String,
                                file: StaticString = #filePath, line: UInt = #line) {
        guard let outcome = outcome else {
            XCTFail("\(label): the call did not return in time", file: file, line: line)
            return
        }
        switch outcome {
        case .success(let resolved):
            XCTAssertEqual(resolved, jsonQuote(expected), label, file: file, line: line)
        case .failure(let error):
            XCTFail("\(label): expected \(expected), rejected \(rejectJson(for: error))", file: file, line: line)
        }
    }
}

// MARK: - Phase 4 renderer R1: metered network and leftover save temps

/// The metered answer and the leftover-temp match are pure; the sweep test
/// works in a throwaway folder of the test host's temp dir. Nothing here
/// touches the network or the engine.
final class ReceiveLargeFileTests: XCTestCase {
    private typealias Observed = NetworkMeter.Observed

    func testMeteredIsTrueWhileTheNetworkIsUnknown() {
        XCTAssertTrue(NetworkMeter.metered(nil), "no path seen yet")
        // A fresh meter that never started answers from no path.
        XCTAssertTrue(NetworkMeter().meteredNow())
    }

    func testMeteredIsTrueWithoutAUsablePath() {
        XCTAssertTrue(NetworkMeter.metered(Observed(satisfied: false, expensive: false, constrained: false)))
        XCTAssertTrue(NetworkMeter.metered(Observed(satisfied: false, expensive: true, constrained: true)))
    }

    func testMeteredFollowsExpensiveOrConstrained() {
        let cases: [(Observed, Bool)] = [
            (Observed(satisfied: true, expensive: false, constrained: false), false),
            (Observed(satisfied: true, expensive: true, constrained: false), true),
            (Observed(satisfied: true, expensive: false, constrained: true), true),
            (Observed(satisfied: true, expensive: true, constrained: true), true),
        ]
        for (observed, expected) in cases {
            XCTAssertEqual(NetworkMeter.metered(observed), expected, "\(observed)")
        }
    }

    func testLeftoverTempNameIsExactlyTheEnginesPattern() {
        let id = "01J9Z3K4M5N6P7Q8R9S0T1V2W3"
        XCTAssertTrue(PendingSaves.isSaveTemp(".sloga-save-\(id).part"))
        XCTAssertTrue(PendingSaves.isSaveTemp(".sloga-save-\(id.lowercased()).part"))
        let others = [
            "",
            ".sloga-save-.part",
            ".sloga-save-\(id)",
            "sloga-save-\(id).part",
            ".sloga-save-\(id).part.txt",
            ".sloga-save-\(id)X.part",
            ".sloga-save-\(id.dropLast()).part",
            ".sloga-save-01J9Z3K4M5N6P7Q8R9S0T1V2W/.part",
            ".sloga-save-01J9Z3K4M5N6P7Q8R9S0T1V2-3.part",
            ".sloga-save-01J9Z3K4M5N6P7Q8R9S0T1V2\u{00E9}.part",
            "report.part",
            "\(id).part",
        ]
        for name in others {
            XCTAssertFalse(PendingSaves.isSaveTemp(name), name.debugDescription)
        }
    }

    /// The sweep of one recorded folder removes only regular files named
    /// like the engine's temps. A user file, a near-miss name, and a
    /// directory or a symlink under a temp's exact name all stay.
    func testLeftoverSweepRemovesOnlyRegularTempFiles() throws {
        let fileManager = FileManager.default
        let folder = fileManager.temporaryDirectory
            .appendingPathComponent("sloga-sweep-\(UUID().uuidString)", isDirectory: true)
        try fileManager.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? fileManager.removeItem(at: folder) }

        let decoy = folder.appendingPathComponent("holiday.mov", isDirectory: false)
        let decoyBytes = Data("the user's own file".utf8)
        try decoyBytes.write(to: decoy)
        let temp = folder.appendingPathComponent(".sloga-save-01J9Z3K4M5N6P7Q8R9S0T1V2W3.part", isDirectory: false)
        try Data("left by a crashed save".utf8).write(to: temp)
        let nearMiss = folder.appendingPathComponent(".sloga-save-01J9Z3K4M5N6P7Q8R9S0T1V2W.part", isDirectory: false)
        try Data("25 characters, not a temp".utf8).write(to: nearMiss)
        let directory = folder.appendingPathComponent(".sloga-save-01J9Z3K4M5N6P7Q8R9S0T1V2W4.part", isDirectory: true)
        try fileManager.createDirectory(at: directory, withIntermediateDirectories: false)
        let inner = directory.appendingPathComponent("inside.txt", isDirectory: false)
        try Data("kept".utf8).write(to: inner)
        // Points at the user file, so a guard that followed the link would
        // see a regular file.
        let link = folder.appendingPathComponent(".sloga-save-01J9Z3K4M5N6P7Q8R9S0T1V2W5.part", isDirectory: false)
        try fileManager.createSymbolicLink(at: link, withDestinationURL: decoy)

        // The names alone would match: only the item's type keeps them.
        for name in [temp, directory, link].map(\.lastPathComponent) {
            XCTAssertTrue(PendingSaves.isSaveTemp(name), name)
        }
        XCTAssertFalse(PendingSaves.isSaveTemp(nearMiss.lastPathComponent))

        // The same bookmark kind PendingSaves.add records.
        let bookmark = try folder.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil)
        PendingSaves.removeLeftovers(bookmark)

        XCTAssertFalse(fileManager.fileExists(atPath: temp.path), "the regular temp is removed")
        XCTAssertEqual(try Data(contentsOf: decoy), decoyBytes, "the user file is untouched")
        XCTAssertTrue(fileManager.fileExists(atPath: nearMiss.path), "a near-miss name stays")
        var isDirectory: ObjCBool = false
        XCTAssertTrue(fileManager.fileExists(atPath: directory.path, isDirectory: &isDirectory), "the directory stays")
        XCTAssertTrue(isDirectory.boolValue)
        XCTAssertTrue(fileManager.fileExists(atPath: inner.path), "the directory's contents stay")
        let linkType = try fileManager.attributesOfItem(atPath: link.path)[.type] as? FileAttributeType
        XCTAssertEqual(linkType, .typeSymbolicLink, "the symlink itself stays")
        XCTAssertEqual(try fileManager.destinationOfSymbolicLink(atPath: link.path), decoy.path)
        let left = try fileManager.contentsOfDirectory(atPath: folder.path).sorted()
        XCTAssertEqual(left, [decoy, nearMiss, directory, link].map(\.lastPathComponent).sorted())
    }
}
