// Unit spec for the protected channel file bridge (S3 lane F1e). Run with
// Node's built-in runner:
//   node --test --conditions=browser components/client/protectedAttachmentBridge.test.ts
// Every answer of design 7.7.14, the same-bytes retry counts, the 429 gate,
// the fetch and attach gates, the idle and total limits, the bounded reader,
// the fetch, the in-flight limiter, the send-file check, the headers and the
// render URL per shell. Nothing here reaches a network.
// `PROTECTED_ATTACHMENT_BRIDGE=<path>` points it at another copy (controls).

import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  type CanAttachInput,
  type ProtectedAttachRefusal,
  canAttach,
  PROTECTED_ATTACH_REFUSALS,
} from "./protectedAttachmentPolicy.ts";
import {
  PROTECTED_SHIELD_STATES,
  protectedNoticeForError,
} from "./protectedShield.ts";
import type { FileMeta } from "./protectedTextTypes.ts";

const MODULE_URL = process.env.PROTECTED_ATTACHMENT_BRIDGE
  ? pathToFileURL(process.env.PROTECTED_ATTACHMENT_BRIDGE)
  : new URL("./protectedAttachmentBridge.ts", import.meta.url);
const mod = (await import(
  MODULE_URL.href
)) as typeof import("./protectedAttachmentBridge.ts");
type BlobAnswer = import("./protectedAttachmentBridge.ts").BlobAnswer;
type BlobResponse = import("./protectedAttachmentBridge.ts").BlobResponse;
type Failure =
  import("./protectedAttachmentBridge.ts").ProtectedAttachmentFailure;
type UploadXhr = import("./protectedAttachmentBridge.ts").UploadXhr;

const {
  anySignal,
  askCapability,
  checkCiphertext,
  checkPlaintextSize,
  checkPrepared,
  classifyRefusal,
  classifyUpload,
  fetchAllowedIn,
  fetchLimit,
  fetchToNative,
  filesManagerOf,
  headerValue,
  nativeFetchResult,
  nativeUploadAnswer,
  orAborted,
  postBlob,
  prepareArgsOf,
  prepareHeaders,
  ProtectedAttachmentError,
  ProtectedAttachmentRefused,
  protectedBlobsUrl,
  ProtectedFileTracker,
  protectedFileUrl,
  readBounded,
  requireAttach,
  RetryAfterGate,
  retryAfterMs,
  SerialCalls,
  storeArgsOf,
  storeHeaders,
  toAttachmentError,
  TransferLimiter,
  uploadHeaders,
  uploadSameBytes,
  withDeadline,
} = mod;

const CH = "01CHANNEL0000000000000000A";
const MSG = "01MESSAGE0000000000000000B";
const BLOB = "01BLOB000000000000000000CC";

/** The failure a promise (or call) rejects with. */
async function failureOf(work: () => unknown): Promise<Failure> {
  try {
    await work();
  } catch (error) {
    assert.ok(
      error instanceof ProtectedAttachmentError,
      `a ProtectedAttachmentError, got ${String(error)}`,
    );
    assert.equal(error.message, "ProtectedAttachmentError", "no copy");
    return error.failure;
  }
  return assert.fail("did not reject");
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---- limits -----------------------------------------------------------------

test("limits: S3a caps, two fetches, one invalid re-send, bounded network re-sends", () => {
  assert.equal(mod.PROTECTED_MAX_PLAINTEXT, 20 * 1024 * 1024);
  assert.equal(mod.PROTECTED_MAX_CIPHERTEXT, 20_971_852, "design 7.7.3 step 7");
  assert.equal(mod.PROTECTED_MAX_FILES, 5);
  assert.equal(mod.PROTECTED_FETCHES_IN_FLIGHT, 2);
  assert.equal(mod.PROTECTED_INVALID_RESENDS, 1);
  assert.deepEqual([...mod.PROTECTED_NETWORK_RESENDS_MS], [1_000, 4_000]);
});

test("limits: every transfer has an idle and a total limit", () => {
  const min = 60_000;
  assert.equal(mod.PROTECTED_FETCH_IDLE_MS, min);
  assert.equal(mod.PROTECTED_FETCH_TOTAL_MS, 10 * min);
  assert.equal(mod.PROTECTED_NATIVE_FETCH_TOTAL_MS, 11 * min);
  assert.equal(mod.PROTECTED_UPLOAD_IDLE_MS, 2 * min);
  assert.equal(mod.PROTECTED_UPLOAD_TIMEOUT_MS, 11 * min, "server: 10 min");
  assert.equal(mod.PROTECTED_UPLOAD_TOTAL_MS, 22 * min);
});

// ---- gates ------------------------------------------------------------------

test("fetch gate: only protected and grace allow a fetch; anything else, or nothing, does not", () => {
  const states = [...PROTECTED_SHIELD_STATES, "later_state", null, undefined];
  assert.deepEqual(
    states.filter((s) => fetchAllowedIn(s)),
    ["protected", "grace"],
  );
});

test("attach gate: every canAttach refusal refuses with its reason; then the permission; then the limits", () => {
  const limits = { maxSize: 7, maxCount: 3 };
  const of = (
    reason: ProtectedAttachRefusal | null,
    permitted: unknown = true,
  ) => {
    try {
      return requireAttach({
        decide: () =>
          reason === null
            ? { ok: true, ...limits }
            : { ok: false, reason, ...limits },
        permitted: () => permitted as boolean,
      });
    } catch (error) {
      assert.ok(error instanceof ProtectedAttachmentRefused);
      return error.reason;
    }
  };
  assert.deepEqual(of(null), limits);
  for (const no of [false, null, 1, "true"]) {
    assert.equal(of(null, no), "not_permitted");
  }
  const own = [
    "flag_stripped",
    "unverified",
    "flag_off",
    "frozen",
    "not_seated",
    "capacity",
    "not_available",
    "resecuring",
    "too_many",
  ];
  for (const reason of PROTECTED_ATTACH_REFUSALS) {
    assert.equal(
      of(reason, false),
      own.includes(reason) ? reason : "not_available",
      reason,
    );
  }
  // Through the real decision: each missing input alone refuses.
  const real = (over: Partial<CanAttachInput>) =>
    requireAttach({
      decide: () =>
        canAttach({
          channelState: "protected",
          capability: true,
          flag: { attachments: true },
          ...over,
        }),
      permitted: () => true,
    });
  assert.equal(real({}).maxCount, 5);
  for (const over of [
    { channelState: "resecuring" },
    { channelState: "unverified" },
    { channelState: null },
    { flag: null },
    { flag: { attachments: "true" } },
    { capability: false },
    { flagStripped: true },
  ] as Partial<CanAttachInput>[]) {
    assert.throws(
      () => real(over),
      ProtectedAttachmentRefused,
      JSON.stringify(over),
    );
  }
});

test("deadline: past it is a network failure; the caller's abort stays an abort; other failures pass", async () => {
  const seen: boolean[] = [];
  assert.deepEqual(
    await failureOf(() =>
      withDeadline(10, undefined, (signal) => {
        signal.addEventListener("abort", () => seen.push(true));
        return new Promise(() => undefined);
      }),
    ),
    { code: "network" },
  );
  assert.deepEqual(seen, [true], "the work's signal fired too");
  const stop = new AbortController();
  const stopped = failureOf(() =>
    withDeadline(60_000, stop.signal, () => new Promise(() => undefined)),
  );
  stop.abort();
  assert.deepEqual(await stopped, { code: "aborted" });
  assert.deepEqual(
    await failureOf(() =>
      withDeadline(60_000, undefined, async () => {
        throw new ProtectedAttachmentError({ code: "frozen" });
      }),
    ),
    { code: "frozen" },
  );
  assert.equal(await withDeadline(60_000, undefined, async () => 7), 7);
});

// ---- answers (7.7.14) -------------------------------------------------------

const REFUSALS: [string, BlobAnswer, Failure][] = [
  ["no answer", { status: 0, body: null }, { code: "network" }],
  [
    "over the allowance",
    {
      status: 409,
      body: { type: "ProtectedStorageFull", used: 90, allowance: 100 },
    },
    { code: "storage_full", used: 90, allowance: 100 },
  ],
  [
    "over the share",
    {
      status: 409,
      body: { type: "ProtectedStorageShareFull", used: 60, max_share: 50 },
    },
    { code: "share_full", used: 60, maxShare: 50 },
  ],
  [
    "frozen",
    { status: 403, body: { type: "ProtTankFrozen" } },
    { code: "frozen" },
  ],
  [
    "access miss",
    { status: 404, body: { type: "NotFound" } },
    { code: "not_found" },
  ],
  ["404 without a body", { status: 404, body: null }, { code: "not_found" }],
  [
    "request bucket",
    { status: 429, body: { retry_after: 4200 } },
    { code: "rate_limited", retryAfterMs: 4200 },
  ],
  [
    "egress budget",
    { status: 429, body: { type: "InSlowmode", retry_after: 4200 } },
    { code: "rate_limited", retryAfterMs: 4_200_000, daily: true },
  ],
  [
    "flag off",
    {
      status: 400,
      body: { type: "FeatureDisabled", feature: "protected_attachments" },
    },
    { code: "feature_disabled", feature: "protected_attachments" },
  ],
  [
    "no SendMessage",
    {
      status: 403,
      body: { type: "MissingPermission", permission: "SendMessage" },
    },
    { code: "missing_permission", permission: "SendMessage" },
  ],
  [
    "pending removal",
    {
      status: 409,
      body: { type: "ProtectedChannelResecuring", reason: "pending_removal" },
    },
    { code: "resecuring", reason: "pending_removal" },
  ],
  [
    "lost signer",
    {
      status: 409,
      body: { type: "ProtectedChannelResecuring", reason: "owner_device_lost" },
    },
    { code: "resecuring", reason: "owner_device_lost" },
  ],
  [
    "empty",
    { status: 422, body: { type: "FileTooSmall" } },
    { code: "too_small" },
  ],
  [
    "too large",
    { status: 422, body: { type: "FileTooLarge", max: 20971852 } },
    { code: "too_large", max: 20971852 },
  ],
  [
    "blob invalid",
    { status: 400, body: { type: "ProtectedBlobInvalid" } },
    { code: "blob_invalid" },
  ],
  [
    "bot or unbound session",
    { status: 401, body: { type: "NotAuthenticated" } },
    { code: "not_authenticated" },
  ],
  ["bare 401", { status: 401, body: null }, { code: "not_authenticated" }],
  [
    "store failure",
    { status: 500, body: { type: "InternalError" } },
    { code: "server", status: 500 },
  ],
  [
    "proxy failure",
    { status: 502, body: null },
    { code: "server", status: 502 },
  ],
  [
    "bad Range",
    { status: 416, body: null },
    { code: "refused", status: 416, type: null },
  ],
  [
    "unknown",
    { status: 418, body: { type: "Teapot" } },
    { code: "refused", status: 418, type: "Teapot" },
  ],
  [
    "a redirect or a 200 is never a success here",
    { status: 200, body: { id: BLOB } },
    { code: "refused", status: 200, type: null },
  ],
];

for (const [why, answer, want] of REFUSALS) {
  test(`classifyRefusal: ${why} -> ${want.code}`, () => {
    assert.deepEqual(classifyRefusal(answer), want);
  });
}

test("retryAfterMs: ms in the bucket body, seconds in InSlowmode, never zero by accident", () => {
  assert.equal(retryAfterMs({ retry_after: 1500 }), 1500);
  assert.equal(retryAfterMs({ type: "InSlowmode", retry_after: 1.5 }), 1500);
  assert.equal(retryAfterMs({ retry_after: 0 }), 0);
  for (const bad of [
    null,
    "x",
    {},
    { retry_after: "5" },
    { retry_after: -1 },
    { retry_after: Number.NaN },
  ]) {
    assert.equal(retryAfterMs(bad), mod.PROTECTED_DEFAULT_RETRY_MS);
  }
});

test("classifyUpload: 201 with a plain id, the two re-sends, everything else final", () => {
  assert.deepEqual(classifyUpload({ status: 201, body: { id: BLOB } }), {
    kind: "uploaded",
    blobId: BLOB,
  });
  for (const id of [undefined, "", 5, "a/b", "a".repeat(33)]) {
    assert.deepEqual(classifyUpload({ status: 201, body: { id } }), {
      kind: "failed",
      failure: { code: "server", status: 201 },
    });
  }
  for (const [why, answer, failure] of REFUSALS) {
    const v = classifyUpload(answer);
    if (failure.code === "network") {
      assert.deepEqual(v, { kind: "resend", why: "network" }, why);
    } else if (failure.code === "blob_invalid") {
      assert.deepEqual(v, { kind: "resend", why: "invalid" }, why);
    } else {
      assert.deepEqual(v, { kind: "failed", failure }, why);
    }
  }
});

test("toAttachmentError: every native tag of the plane, typed", () => {
  const of = (e: unknown) => toAttachmentError(e).failure;
  assert.deepEqual(of({ type: "attachment_budget_exceeded" }), {
    code: "budget_exceeded",
  });
  assert.deepEqual(of({ type: "attachment_busy" }), { code: "busy" });
  assert.deepEqual(of({ type: "attachment_refetch_limit" }), {
    code: "refetch_limit",
  });
  assert.deepEqual(of({ type: "attachment_digest_mismatch" }), {
    code: "digest_mismatch",
  });
  assert.deepEqual(of({ type: "attachment_unavailable", state: "ready" }), {
    code: "wrong_state",
    state: "ready",
  });
  assert.deepEqual(of({ type: "attachment_scope_mismatch" }), {
    code: "native",
    type: "attachment_scope_mismatch",
    field: null,
  });
  assert.deepEqual(of({ type: "invalid_argument", field: "plaintext" }), {
    code: "native",
    type: "invalid_argument",
    field: "plaintext",
  });
  assert.deepEqual(of({ type: "unavailable" }), { code: "not_available" });
  assert.deepEqual(of({ source: "client", reason: "not_capable" }), {
    code: "not_available",
  });
  assert.deepEqual(of(new DOMException("x", "AbortError")), {
    code: "aborted",
  });
  for (const e of ["command not found", null, undefined, new Error("x")]) {
    assert.deepEqual(of(e), { code: "native", type: "unknown", field: null });
  }
  const own = new ProtectedAttachmentError({ code: "frozen" });
  assert.equal(toAttachmentError(own), own, "never double-wrapped");
  assert.equal(
    new ProtectedAttachmentRefused("not_protected").reason,
    "not_protected",
  );
});

test("toAttachmentError: the chunked transfer tags carry their parsed reason", () => {
  const of = (e: unknown) => toAttachmentError(e).failure;
  const paused = {
    type: "transfer_paused",
    reason: "budget",
    retry_after_secs: 3600,
  };
  assert.deepEqual(of(paused), {
    code: "native",
    type: "transfer_paused",
    field: null,
    transfer: {
      tag: "transfer_paused",
      reason: "budget",
      retryAfterSecs: 3600,
    },
  });
  assert.deepEqual(of({ type: "transfer_failed", reason: "digest" }), {
    code: "native",
    type: "transfer_failed",
    field: null,
    transfer: { tag: "transfer_failed", reason: "digest" },
  });
  assert.deepEqual(of({ type: "transfer_busy" }), {
    code: "native",
    type: "transfer_busy",
    field: null,
    transfer: { tag: "transfer_busy" },
  });
  // A reason this build does not know: a plain refusal, nothing guessed.
  for (const e of [
    { type: "transfer_paused", reason: "later", retry_after_secs: 0 },
    { type: "transfer_paused", reason: "budget" },
    { type: "transfer_failed", reason: "BadBase" },
  ]) {
    assert.deepEqual(
      of(e),
      { code: "native", type: e.type, field: null },
      JSON.stringify(e),
    );
  }
  // The answer still reaches the notice rules as native sent it.
  assert.deepEqual(toAttachmentError(paused).flow, {
    source: "native",
    error: paused,
  });
  // Every other native tag keeps no `transfer` key at all.
  assert.equal("transfer" in of({ type: "attachment_busy" }), false);
  assert.equal("transfer" in of({ type: "busy" }), false);
});

test("error flow: the shape protectedNoticeForError reads, with the answer's own body", async () => {
  const flowOf = async (work: () => unknown) => {
    try {
      await work();
    } catch (error) {
      assert.ok(error instanceof ProtectedAttachmentError);
      return error.flow;
    }
    return assert.fail("did not reject");
  };
  const post = (a: BlobAnswer) => () =>
    uploadSameBytes({
      post: async () => a,
      gate: new RetryAfterGate(),
      channelId: CH,
      sleep: async () => undefined,
    });
  for (const [why, answer, failure] of REFUSALS) {
    const want =
      failure.code === "network"
        ? { source: "transport" }
        : {
            source: "server",
            status: answer.status,
            type: (answer.body as { type?: string } | null)?.type ?? null,
            body: answer.body,
          };
    assert.deepEqual(await flowOf(post(answer)), want, why);
  }
  const native = { type: "attachment_busy" };
  assert.deepEqual(toAttachmentError(native).flow, {
    source: "native",
    error: native,
  });
  const gate = new RetryAfterGate(() => 0);
  gate.note("fetch", CH, { status: 429, body: { retry_after: 7 } });
  assert.deepEqual(await flowOf(() => gate.check("fetch", CH)), {
    source: "server",
    status: 429,
    type: null,
    body: { retry_after: 7 },
  });
  assert.deepEqual(
    new ProtectedAttachmentError({ code: "not_available" }).flow,
    {
      source: "client",
      reason: "not_available",
    },
  );
  assert.deepEqual(new ProtectedAttachmentError({ code: "aborted" }).flow, {
    source: "client",
    reason: "upload_stopped",
  });
});

// ---- upload -----------------------------------------------------------------

interface UploadRun {
  posts: number;
  sleeps: number[];
  result: string | Failure;
}

async function upload(
  answers: BlobAnswer[],
  gate = new RetryAfterGate(),
): Promise<UploadRun> {
  let posts = 0;
  const sleeps: number[] = [];
  const run = () =>
    uploadSameBytes({
      post: async () => answers[Math.min(posts++, answers.length - 1)],
      gate,
      channelId: CH,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
  let result: string | Failure;
  try {
    result = await run();
  } catch (error) {
    assert.ok(error instanceof ProtectedAttachmentError);
    result = error.failure;
  }
  return { posts, sleeps, result };
}

const OK: BlobAnswer = { status: 201, body: { id: BLOB } };
const INVALID: BlobAnswer = {
  status: 400,
  body: { type: "ProtectedBlobInvalid" },
};
const LOST: BlobAnswer = { status: 0, body: null };

test("upload: one post when it works", async () => {
  assert.deepEqual(await upload([OK]), { posts: 1, sleeps: [], result: BLOB });
});

test("upload: ProtectedBlobInvalid is re-sent once, at once", async () => {
  assert.deepEqual(await upload([INVALID, OK]), {
    posts: 2,
    sleeps: [],
    result: BLOB,
  });
  assert.deepEqual(await upload([INVALID]), {
    posts: 2,
    sleeps: [],
    result: { code: "blob_invalid" },
  });
});

test("upload: a lost answer is re-sent twice, with waits, then fails network", async () => {
  assert.deepEqual(await upload([LOST, LOST, OK]), {
    posts: 3,
    sleeps: [1_000, 4_000],
    result: BLOB,
  });
  assert.deepEqual(await upload([LOST]), {
    posts: 3,
    sleeps: [1_000, 4_000],
    result: { code: "network" },
  });
});

test("upload: the two re-send kinds count apart, so the total is bounded", async () => {
  assert.deepEqual(await upload([INVALID, LOST, LOST, INVALID]), {
    posts: 4,
    sleeps: [1_000, 4_000],
    result: { code: "blob_invalid" },
  });
});

test("upload: every other answer is final after ONE post", async () => {
  for (const [why, answer, failure] of REFUSALS) {
    if (failure.code === "network" || failure.code === "blob_invalid") continue;
    const run = await upload([answer, OK]);
    assert.equal(run.posts, 1, why);
    assert.deepEqual(run.result, failure, why);
  }
});

test("upload: the same bytes object goes out every time", async () => {
  const bytes = new ArrayBuffer(332 + 5);
  const sent: unknown[] = [];
  const lengths: string[] = [];
  const answers = [LOST, INVALID, OK];
  await uploadSameBytes({
    post: async () => {
      sent.push(bytes);
      lengths.push(uploadHeaders("a", "b", bytes.byteLength)["x-blob-length"]);
      return answers[sent.length - 1];
    },
    gate: new RetryAfterGate(),
    channelId: CH,
    sleep: async () => undefined,
  });
  assert.equal(sent.length, 3);
  assert.ok(sent.every((b) => b === bytes));
  assert.deepEqual(lengths, ["337", "337", "337"]);
});

test("upload: an abort stops before the next post, also during a wait", async () => {
  const before = new AbortController();
  before.abort();
  let posts = 0;
  assert.deepEqual(
    await failureOf(() =>
      uploadSameBytes({
        post: async () => (posts++, OK),
        gate: new RetryAfterGate(),
        channelId: CH,
        signal: before.signal,
      }),
    ),
    { code: "aborted" },
  );
  assert.equal(posts, 0);

  // During a post that never ends.
  const during = new AbortController();
  const hung = failureOf(() =>
    uploadSameBytes({
      post: () => (posts++, new Promise<BlobAnswer>(() => undefined)),
      gate: new RetryAfterGate(),
      channelId: CH,
      signal: during.signal,
    }),
  );
  await tick();
  during.abort();
  assert.deepEqual(await hung, { code: "aborted" });
  assert.equal(posts, 1);

  // During the real wait after a lost answer.
  const waiting = new AbortController();
  const slept = failureOf(() =>
    uploadSameBytes({
      post: async () => (posts++, LOST),
      gate: new RetryAfterGate(),
      channelId: CH,
      signal: waiting.signal,
    }),
  );
  await tick();
  waiting.abort();
  assert.deepEqual(await slept, { code: "aborted" });
  assert.equal(posts, 2, "no second post");
});

test("upload: an aborted upload's late 429 still closes the gate", async () => {
  let now = 0;
  const gate = new RetryAfterGate(() => now);
  const stop = new AbortController();
  let answer: (a: BlobAnswer) => void = () => undefined;
  const run = failureOf(() =>
    uploadSameBytes({
      post: () => new Promise<BlobAnswer>((resolve) => (answer = resolve)),
      gate,
      channelId: CH,
      signal: stop.signal,
    }),
  );
  await tick();
  stop.abort();
  assert.deepEqual(await run, { code: "aborted" });
  gate.check("upload", CH);
  answer({ status: 429, body: { retry_after: 500 } });
  await tick();
  assert.deepEqual(await failureOf(() => gate.check("upload", CH)), {
    code: "rate_limited",
    retryAfterMs: 500,
  });
  now = 500;
  gate.check("upload", CH);
});

test("429 gate: nothing is posted before retry_after; the units differ", async () => {
  let now = 1_000;
  const gate = new RetryAfterGate(() => now);
  const bucket = await upload(
    [{ status: 429, body: { retry_after: 500 } }],
    gate,
  );
  assert.deepEqual(bucket.result, { code: "rate_limited", retryAfterMs: 500 });
  assert.equal(bucket.posts, 1);
  now += 499;
  const early = await upload([OK], gate);
  assert.equal(early.posts, 0, "held back by the gate");
  assert.deepEqual(early.result, { code: "rate_limited", retryAfterMs: 1 });
  now += 1;
  assert.equal((await upload([OK], gate)).posts, 1);

  // The bucket is per user and route; InSlowmode is per channel.
  const g = new RetryAfterGate(() => now);
  g.note("fetch", CH, {
    status: 429,
    body: { type: "InSlowmode", retry_after: 60 },
  });
  assert.throws(() => g.check("fetch", CH));
  g.check("fetch", "OTHER");
  g.check("upload", CH);
  g.note("fetch", CH, { status: 429, body: { retry_after: 10 } });
  assert.throws(() => g.check("fetch", "OTHER"));
  now += 10;
  g.check("fetch", "OTHER");
  assert.throws(() => g.check("fetch", CH), "the longer wait still holds");
  g.note("fetch", "OTHER", { status: 404, body: null });
  g.check("fetch", "OTHER");
});

/** A fake XHR; `answer` is applied on send. */
function fakeXhr(
  answer: { status: number; text: string } | "hang",
  responseURL?: string,
) {
  const log = {
    method: "",
    url: "",
    headers: {} as Record<string, string>,
    body: null as FormData | null,
    aborted: 0,
  };
  let end = () => undefined as void;
  let progress: (e: {
    lengthComputable: boolean;
    loaded: number;
    total: number;
  }) => void = () => undefined;
  const xhr: UploadXhr = {
    upload: { addEventListener: (_t, l) => void (progress = l) },
    status: 0,
    responseText: "",
    responseURL,
    timeout: 0,
    addEventListener: (_t, l) => void (end = l),
    open: (m, u) => void ((log.method = m), (log.url = u)),
    setRequestHeader: (n, v) => void (log.headers[n] = v),
    send(body) {
      log.body = body;
      progress({ lengthComputable: true, loaded: 1, total: 4 });
      progress({ lengthComputable: false, loaded: 2, total: 0 });
      if (answer === "hang") return;
      (this as { status: number }).status = answer.status;
      (this as { responseText: string }).responseText = answer.text;
      end();
    },
    abort() {
      log.aborted++;
      end();
    },
  };
  const sent = (loaded: number, total = 10) =>
    progress({ lengthComputable: true, loaded, total });
  return { xhr, log, sent };
}

test("postBlob: x-blob-length is the exact byte length; one opaque `file` field", async () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7]).buffer;
  const { xhr, log } = fakeXhr({ status: 201, text: `{"id":"${BLOB}"}` });
  const seen: number[] = [];
  const answer = await postBlob({
    url: "https://autumn/protected/C/blobs",
    authHeader: "X-Session-Token",
    authValue: "tok",
    bytes,
    onProgress: (f) => seen.push(f),
    xhr: () => xhr,
  });
  assert.deepEqual(answer, { status: 201, body: { id: BLOB } });
  assert.equal(log.method, "POST");
  assert.equal(log.url, "https://autumn/protected/C/blobs");
  assert.deepEqual(log.headers, {
    "X-Session-Token": "tok",
    "x-blob-length": "7",
  });
  const fields = [...log.body!.entries()];
  assert.deepEqual(
    fields.map(([n]) => n),
    ["file"],
  );
  const file = fields[0][1] as File;
  assert.equal(file.name, "blob", "constant file name");
  assert.equal(file.type, "application/octet-stream");
  assert.equal(file.size, 7);
  assert.deepEqual(
    new Uint8Array(await file.arrayBuffer()),
    new Uint8Array(bytes),
  );
  assert.deepEqual(seen, [0.25]);
  assert.equal(xhr.timeout, mod.PROTECTED_UPLOAD_TIMEOUT_MS);
});

test("postBlob: no answer is status 0; a non-JSON answer is a null body; abort stops the request", async () => {
  const p = {
    url: "u",
    authHeader: "a",
    authValue: "b",
    bytes: new ArrayBuffer(1),
  };
  const none = fakeXhr({ status: 0, text: "x" });
  assert.deepEqual(await postBlob({ ...p, xhr: () => none.xhr }), LOST);
  const html = fakeXhr({ status: 502, text: "<html>" });
  assert.deepEqual(await postBlob({ ...p, xhr: () => html.xhr }), {
    status: 502,
    body: null,
  });
  const hang = fakeXhr("hang");
  const stop = new AbortController();
  const posted = postBlob({ ...p, signal: stop.signal, xhr: () => hang.xhr });
  stop.abort();
  assert.deepEqual(await posted, LOST);
  assert.equal(hang.log.aborted, 1);
  // Aborted before: nothing is opened.
  const never = fakeXhr("hang");
  assert.deepEqual(
    await postBlob({ ...p, signal: stop.signal, xhr: () => never.xhr }),
    LOST,
  );
  assert.equal(never.log.url, "");
});

test("postBlob: an answer from another URL never counts and is not re-sent", async () => {
  const url = "https://autumn/protected/C/blobs";
  const p = {
    url,
    authHeader: "a",
    authValue: "b",
    bytes: new ArrayBuffer(1),
  };
  const ok = { status: 201, text: `{"id":"${BLOB}"}` };
  for (const [from, want] of [
    [url, { kind: "uploaded", blobId: BLOB }],
    ["HTTPS://AUTUMN/protected/C/blobs", { kind: "uploaded", blobId: BLOB }],
    [undefined, { kind: "uploaded", blobId: BLOB }],
    ["https://evil/protected/C/blobs", null],
    ["https://autumn/protected/D/blobs", null],
    [":", null],
  ] as const) {
    const got = classifyUpload(
      await postBlob({ ...p, xhr: () => fakeXhr(ok, from).xhr }),
    );
    const refused = {
      kind: "failed",
      failure: { code: "refused", status: 308, type: null },
    };
    assert.deepEqual(got, want ?? refused, String(from));
  }
});

test("postBlob: an upload that sends nothing is lost; one whose bytes are all out waits for its answer", async () => {
  const p = {
    url: "u",
    authHeader: "a",
    authValue: "b",
    bytes: new ArrayBuffer(1),
    idleMs: 200,
  };
  const stuck = fakeXhr("hang");
  assert.deepEqual(await postBlob({ ...p, xhr: () => stuck.xhr }), LOST);
  assert.equal(stuck.log.aborted, 1);

  // A repeated event with no new byte is not progress.
  const same = fakeXhr("hang");
  const repeat = setInterval(() => same.sent(2), 5);
  assert.deepEqual(await postBlob({ ...p, xhr: () => same.xhr }), LOST);
  clearInterval(repeat);

  // Moving, for longer than the idle time, then done sending.
  const moving = fakeXhr("hang");
  let ended = false;
  const stop = new AbortController();
  const done = postBlob({
    ...p,
    signal: stop.signal,
    xhr: () => moving.xhr,
  }).then(() => (ended = true));
  for (let i = 3; i <= 10; i++) {
    await pause(50);
    moving.sent(i);
  }
  await pause(300);
  assert.equal(ended, false, "waits for the server's answer");
  stop.abort();
  await done;
});

test("checkCiphertext: only native's ArrayBuffer of the prepared length", async () => {
  const ok = new ArrayBuffer(10);
  assert.equal(checkCiphertext(ok, 10), ok);
  for (const bad of [new ArrayBuffer(9), new Uint8Array(10), null, "x"]) {
    assert.equal(
      (await failureOf(() => checkCiphertext(bad, 10))).code,
      "native",
    );
  }
});

// ---- bounded reader ---------------------------------------------------------

/** A body that counts what was pulled and whether it was cancelled. */
function body(
  chunks: number[],
  opts: { error?: boolean; hang?: boolean } = {},
) {
  const seen = { pulled: 0, cancelled: 0 };
  let i = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        if (i < chunks.length) {
          seen.pulled++;
          c.enqueue(new Uint8Array(chunks[i]).fill(i + 1));
          i++;
        } else if (opts.error) {
          c.error(new TypeError("connection lost"));
        } else if (opts.hang) {
          return new Promise(() => undefined);
        } else {
          c.close();
        }
        return undefined;
      },
      cancel() {
        seen.cancelled++;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, seen };
}

const response = (
  status: number,
  stream: ReadableStream<Uint8Array> | null,
  headers: Record<string, string> = {},
): BlobResponse => ({
  status,
  headers: { get: (n) => headers[n.toLowerCase()] ?? null },
  body: stream,
});

test("readBounded: the exact length, and a short body, are read whole", async () => {
  const exact = body([4, 4, 2]);
  const r = await readBounded(response(200, exact.stream), 10);
  assert.equal(r.kind, "ok");
  if (r.kind === "ok") {
    assert.deepEqual([...r.bytes], [1, 1, 1, 1, 2, 2, 2, 2, 3, 3]);
  }
  const short = await readBounded(response(200, body([3]).stream), 10);
  assert.ok(short.kind === "ok" && short.bytes.byteLength === 3);
});

test("readBounded: an over-length body is cancelled at the first chunk past the limit", async () => {
  const long = body([4, 4, 4, 4, 4, 4, 4, 4]);
  assert.deepEqual(await readBounded(response(200, long.stream), 10), {
    kind: "over",
  });
  assert.equal(long.seen.pulled, 3, "read no further than the limit");
  assert.equal(long.seen.cancelled, 1);
  const byOne = body([10, 1]);
  assert.deepEqual(await readBounded(response(200, byOne.stream), 10), {
    kind: "over",
  });
});

test("readBounded: an over-length Content-Length is refused unread", async () => {
  const b = body([4]);
  const r = response(200, b.stream, { "content-length": "11" });
  assert.deepEqual(await readBounded(r, 10), { kind: "over" });
  assert.equal(b.seen.pulled, 0);
  assert.equal(b.seen.cancelled, 1);
});

test("readBounded: a broken, missing or stalled body is network; an abort is aborted", async () => {
  assert.deepEqual(
    await failureOf(() =>
      readBounded(response(200, body([4], { error: true }).stream), 10),
    ),
    { code: "network" },
  );
  assert.deepEqual(
    await failureOf(() => readBounded(response(200, null), 10)),
    {
      code: "network",
    },
  );
  const stalled = body([4], { hang: true });
  assert.deepEqual(
    await failureOf(() =>
      readBounded(response(200, stalled.stream), 10, { idleMs: 5 }),
    ),
    { code: "network" },
  );
  assert.equal(stalled.seen.cancelled, 1);
  const stop = new AbortController();
  const hung = body([4], { hang: true });
  const read = failureOf(() =>
    readBounded(response(200, hung.stream), 10, { signal: stop.signal }),
  );
  await tick();
  stop.abort();
  assert.deepEqual(await read, { code: "aborted" });
  assert.equal(hung.seen.cancelled, 1);
});

test("readBounded: empty chunks do not reset the idle limit; bytes do", async () => {
  const every = (ms: number, chunk: () => Uint8Array | null) => {
    let timer: ReturnType<typeof setInterval>;
    const seen = { cancelled: 0 };
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        timer = setInterval(() => {
          const next = chunk();
          if (next) return c.enqueue(next);
          clearInterval(timer);
          c.close();
        }, ms);
      },
      cancel() {
        clearInterval(timer);
        seen.cancelled++;
      },
    });
    return { stream, seen };
  };
  let empties = 0;
  const empty = every(3, () =>
    ++empties > 200 ? null : new Uint8Array(new ArrayBuffer(0)),
  );
  assert.deepEqual(
    await failureOf(() =>
      readBounded(response(200, empty.stream), 10, { idleMs: 40 }),
    ),
    { code: "network" },
  );
  assert.equal(empty.seen.cancelled, 1);
  assert.ok(empties < 100, `ended by the idle limit, after ${empties}`);

  let n = 0;
  const slow = every(60, () => (n++ < 8 ? new Uint8Array(1) : null));
  const read = await readBounded(response(200, slow.stream), 10, {
    idleMs: 300,
  });
  assert.ok(read.kind === "ok" && read.bytes.byteLength === 8);
});

test("fetchLimit: native's length only when it is one S3a can hold", async () => {
  assert.equal(fetchLimit(1), 1);
  assert.equal(fetchLimit(20_971_852), 20_971_852);
  for (const bad of [0, -1, 1.5, 20_971_853, Number.NaN, "5", null]) {
    assert.equal((await failureOf(() => fetchLimit(bad))).code, "native");
  }
});

// ---- fetch ------------------------------------------------------------------

const META = (state: string, fail_reason?: string): FileMeta => ({
  idx: 0,
  name: "a.png",
  mime: "image/png",
  size: 5,
  state,
  ...(fail_reason ? { fail_reason } : {}),
});

function fetchRun(
  answer: () => Promise<BlobResponse>,
  over: Partial<Parameters<typeof fetchToNative>[0]> = {},
) {
  const calls: string[] = [];
  let stored: Uint8Array | null = null;
  const run = () =>
    fetchToNative({
      target: async () => (calls.push("target"), BLOB),
      expectedLen: async () => (calls.push("len"), 10),
      get: (blobId) => {
        calls.push(`get ${blobId}`);
        return answer();
      },
      store: async (bytes) => {
        calls.push("store");
        stored = bytes;
        return META("ready");
      },
      unavailable: async () => (calls.push("unavailable"), META("pending")),
      ready: () => true,
      gate: new RetryAfterGate(),
      channelId: CH,
      ...over,
    });
  return { run, calls, stored: () => stored };
}

const GOT = ["target", "len", `get ${BLOB}`];

test("fetch: 200 goes to store with exactly the bytes; one GET", async () => {
  const f = fetchRun(async () => response(200, body([6, 4]).stream));
  assert.deepEqual(await f.run(), META("ready"));
  assert.deepEqual(f.calls, [...GOT, "store"]);
  assert.equal(f.stored()!.byteLength, 10);
});

test("fetch: 404, 410 and an over-length answer go to unavailable, never store, never again", async () => {
  for (const answer of [
    () => response(404, body([2]).stream),
    () => response(410, null),
    () => response(200, body([6, 6]).stream),
    () => response(200, body([6]).stream, { "content-length": "999" }),
  ]) {
    const f = fetchRun(async () => answer());
    assert.deepEqual(await f.run(), META("pending"));
    assert.deepEqual(f.calls, [...GOT, "unavailable"]);
  }
});

test("fetch: while the channel is not ready nothing is asked of native or the server", async () => {
  const f = fetchRun(async () => response(200, body([10]).stream), {
    ready: () => false,
  });
  assert.deepEqual(await failureOf(f.run), { code: "not_ready" });
  assert.deepEqual(f.calls, []);
  // Not ready any more once native answered: no request.
  let ready = true;
  const later = fetchRun(async () => response(200, body([10]).stream), {
    expectedLen: async () => ((ready = false), 10),
    ready: () => ready,
  });
  assert.deepEqual(await failureOf(later.run), { code: "not_ready" });
  assert.ok(!later.calls.some((c) => c.startsWith("get")));
});

test("fetch: a 404 or 410 while the channel is not ready is never reported, so nothing counts", async () => {
  for (const status of [404, 410]) {
    let ready = true;
    const f = fetchRun(async () => ((ready = false), response(status, null)), {
      ready: () => ready,
    });
    assert.deepEqual(await failureOf(f.run), { code: "not_ready" });
    assert.deepEqual(f.calls, GOT, "unavailable not called");
    ready = true;
    const again = fetchRun(async () => response(status, null), {
      ready: () => ready,
    });
    await again.run();
    assert.deepEqual(again.calls, [...GOT, "unavailable"]);
  }
  // Bytes that came are no access miss: judged whatever the shield says.
  let ready = true;
  const over = fetchRun(
    async () => ((ready = false), response(200, body([6, 6]).stream)),
    { ready: () => ready },
  );
  await over.run();
  assert.deepEqual(over.calls, [...GOT, "unavailable"]);
});

test("fetch: a body that trickles is ended by the total limit, an answer that never starts by the idle one", async () => {
  let timer: ReturnType<typeof setInterval>;
  let cancelled = 0;
  let sent = 0;
  const trickle = new ReadableStream<Uint8Array>({
    start(c) {
      timer = setInterval(() => {
        if (++sent <= 200) return c.enqueue(new Uint8Array(1));
        clearInterval(timer);
        c.close();
      }, 4);
    },
    cancel() {
      clearInterval(timer);
      cancelled++;
    },
  });
  const slow = fetchRun(async () => response(200, trickle), {
    expectedLen: async () => 10_000,
    idleMs: 30_000,
    totalMs: 60,
  });
  assert.deepEqual(await failureOf(slow.run), { code: "network" });
  assert.equal(cancelled, 1);
  assert.ok(
    !slow.calls.includes("store") && !slow.calls.includes("unavailable"),
  );

  let aborted = 0;
  const head = fetchRun(() => new Promise(() => undefined), {
    idleMs: 20,
    get: (_id, signal) => {
      signal?.addEventListener("abort", () => aborted++);
      return new Promise(() => undefined);
    },
  });
  assert.deepEqual(await failureOf(head.run), { code: "network" });
  assert.equal(aborted, 1, "the request itself is ended");
});

test("fetch: a short body still goes to native (it judges and counts it)", async () => {
  const f = fetchRun(async () => response(200, body([3]).stream));
  await f.run();
  assert.deepEqual(f.calls, [...GOT, "store"]);
  assert.equal(f.stored()!.byteLength, 3);
});

test("fetch: every other answer rejects typed after one GET; the file stays pending", async () => {
  const json = (v: unknown) => {
    const bytes = new TextEncoder().encode(JSON.stringify(v));
    return new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
    });
  };
  for (const [why, answer, failure] of REFUSALS) {
    if ([0, 200, 404].includes(answer.status)) continue;
    const f = fetchRun(async () =>
      response(answer.status, answer.body ? json(answer.body) : null),
    );
    assert.deepEqual(await failureOf(f.run), failure, why);
    assert.deepEqual(f.calls, GOT, why);
  }
  // 206 is not asked for, so it is not taken as the file.
  const partial = fetchRun(async () => response(206, body([10]).stream));
  assert.equal((await failureOf(partial.run)).code, "refused");
  assert.deepEqual(partial.calls, GOT);
});

test("fetch: an error body is read to 64 KiB at most", async () => {
  const huge = body(new Array(100).fill(16 * 1024));
  const f = fetchRun(async () => response(500, huge.stream));
  assert.deepEqual(await failureOf(f.run), { code: "server", status: 500 });
  assert.ok(huge.seen.pulled <= 5, `pulled ${huge.seen.pulled}`);
  assert.equal(huge.seen.cancelled, 1);
});

test("fetch: a network failure, a broken body or an abort stores nothing", async () => {
  const net = fetchRun(() => Promise.reject(new TypeError("offline")));
  assert.deepEqual(await failureOf(net.run), { code: "network" });
  assert.deepEqual(net.calls, GOT);
  const cut = fetchRun(async () =>
    response(200, body([4], { error: true }).stream),
  );
  assert.deepEqual(await failureOf(cut.run), { code: "network" });
  assert.deepEqual(cut.calls, GOT);
  const stop = new AbortController();
  const hung = fetchRun(() => new Promise(() => undefined), {
    signal: stop.signal,
  });
  const done = failureOf(hung.run);
  await tick();
  stop.abort();
  assert.deepEqual(await done, { code: "aborted" });
  assert.deepEqual(hung.calls, GOT);
  const late = fetchRun(async () => response(200, null), {
    signal: stop.signal,
  });
  assert.deepEqual(await failureOf(late.run), { code: "aborted" });
  assert.deepEqual(late.calls, [], "not even native is asked");
});

test("fetch: native's target and length are checked before any request", async () => {
  const path = fetchRun(async () => response(200, null), {
    target: async () => "../../admin",
  });
  assert.equal((await failureOf(path.run)).code, "native");
  const big = fetchRun(async () => response(200, null), {
    expectedLen: async () => 20_971_853,
  });
  assert.equal((await failureOf(big.run)).code, "native");
  assert.ok(!big.calls.some((c) => c.startsWith("get")));
});

test("fetch: native's refusal comes through; a 429 closes the gate for the channel", async () => {
  const busy = fetchRun(async () => response(200, body([10]).stream), {
    store: () => Promise.reject({ type: "attachment_busy" }),
  });
  await assert.rejects(busy.run(), { type: "attachment_busy" });
  let now = 0;
  const gate = new RetryAfterGate(() => now);
  const slow = new TextEncoder().encode(
    '{"type":"InSlowmode","retry_after":2}',
  );
  const stream = () =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(slow);
        c.close();
      },
    });
  const limited = fetchRun(async () => response(429, stream()), { gate });
  assert.deepEqual(await failureOf(limited.run), {
    code: "rate_limited",
    retryAfterMs: 2000,
    daily: true,
  });
  now = 1999;
  const early = fetchRun(async () => response(200, body([10]).stream), {
    gate,
  });
  assert.deepEqual(await failureOf(early.run), {
    code: "rate_limited",
    retryAfterMs: 1,
    daily: true,
  });
  assert.deepEqual(early.calls, []);
  now = 2000;
  assert.deepEqual(await early.run(), META("ready"));
});

// ---- Android answers --------------------------------------------------------

test("Android: a native upload answer classifies like the desktop one", () => {
  const v = (a: Parameters<typeof nativeUploadAnswer>[0]) =>
    classifyUpload(nativeUploadAnswer(a));
  assert.deepEqual(v({ status: 201, body: null, blobId: BLOB }), {
    kind: "uploaded",
    blobId: BLOB,
  });
  assert.equal(v({ status: 201, body: "{}", blobId: null }).kind, "failed");
  assert.deepEqual(v({ status: 0, body: null, blobId: null }), {
    kind: "resend",
    why: "network",
  });
  assert.deepEqual(
    v({ status: 400, body: '{"type":"ProtectedBlobInvalid"}', blobId: null }),
    { kind: "resend", why: "invalid" },
  );
  assert.deepEqual(
    v({ status: 403, body: '{"type":"ProtTankFrozen"}', blobId: null }),
    { kind: "failed", failure: { code: "frozen" } },
  );
});

test("Android: a native fetch answer is the file, or the typed refusal", async () => {
  let now = 0;
  const gate = new RetryAfterGate(() => now);
  const of = (a: Parameters<typeof nativeFetchResult>[0]) =>
    nativeFetchResult(a, gate, CH);
  assert.deepEqual(
    of({ status: 200, body: null, file: META("ready") }),
    META("ready"),
  );
  assert.deepEqual(
    of({ status: 404, body: null, file: META("pending") }),
    META("pending"),
  );
  for (const status of [200, 404, 410]) {
    assert.deepEqual(
      await failureOf(() => of({ status, body: null, file: null })),
      {
        code: "native",
        type: "invalid_answer",
        field: null,
      },
    );
  }
  assert.deepEqual(
    await failureOf(() => of({ status: 0, body: null, file: null })),
    {
      code: "network",
    },
  );
  assert.deepEqual(
    await failureOf(() =>
      of({
        status: 429,
        body: '{"type":"InSlowmode","retry_after":3}',
        file: null,
      }),
    ),
    { code: "rate_limited", retryAfterMs: 3000, daily: true },
  );
  assert.throws(() => gate.check("fetch", CH));
  now = 3000;
  gate.check("fetch", CH);
});

// Control: leave `daily` out of the gate, and this fails.
test("a day's download limit keeps its reason and its unit, also for what waits later", async () => {
  let now = 0;
  const gate = new RetryAfterGate(() => now);
  const wait = async () => {
    const error = await new Promise((resolve) => {
      try {
        gate.check("fetch", CH);
        resolve(null);
      } catch (err) {
        resolve(err);
      }
    });
    if (error === null) return null;
    const { failure, flow } = error as InstanceType<
      typeof ProtectedAttachmentError
    >;
    const down = protectedNoticeForError(error, { op: "download" });
    // The answer it is told as reads the same to the general rules
    const told = protectedNoticeForError(flow, { op: "download" });
    assert.equal(down.kind, "notice");
    assert.equal(told.kind, "notice");
    if (down.kind !== "notice" || told.kind !== "notice") return null;
    assert.deepEqual([told.notice, told.max], [down.notice, down.max]);
    return [failure, down.notice, down.max];
  };
  // Milliseconds, then seconds
  gate.note("fetch", CH, { status: 429, body: { retry_after: 9_000 } });
  assert.deepEqual(await wait(), [
    { code: "rate_limited", retryAfterMs: 9_000 },
    "files_retry_later",
    9,
  ]);
  gate.note("fetch", CH, {
    status: 429,
    body: { type: "InSlowmode", retry_after: 9_000 },
  });
  assert.deepEqual(await wait(), [
    { code: "rate_limited", retryAfterMs: 9_000_000, daily: true },
    "downloads_used_up",
    9_000,
  ]);
  now = 8_999_500;
  // The pace of the requests holds longer than what is left of the day
  gate.note("fetch", CH, { status: 429, body: { retry_after: 2_000 } });
  assert.deepEqual(await wait(), [
    { code: "rate_limited", retryAfterMs: 2_000 },
    "files_retry_later",
    2,
  ]);
  now += 2_000;
  assert.equal(await wait(), null);
});

// ---- limiter ----------------------------------------------------------------

test("limiter: never more than two at once, first come first served", async () => {
  const limiter = new TransferLimiter(mod.PROTECTED_FETCHES_IN_FLIGHT);
  const started: number[] = [];
  const gates: (() => void)[] = [];
  let running = 0;
  let peak = 0;
  const jobs = [0, 1, 2, 3, 4].map((n) =>
    limiter.run(`k${n}`, async () => {
      started.push(n);
      peak = Math.max(peak, ++running);
      await new Promise<void>((resolve) => (gates[n] = resolve));
      running--;
      return n;
    }),
  );
  await tick();
  assert.deepEqual(started, [0, 1]);
  gates[1]();
  await tick();
  assert.deepEqual(started, [0, 1, 2]);
  gates[0]();
  gates[2]();
  await tick();
  assert.deepEqual(started, [0, 1, 2, 3, 4]);
  gates[3]();
  gates[4]();
  assert.deepEqual(await Promise.all(jobs), [0, 1, 2, 3, 4]);
  assert.equal(peak, 2);
  assert.equal(limiter.running, 0);
});

test("limiter: one job per file; a settled one can run again; a failure frees the slot", async () => {
  const limiter = new TransferLimiter(1);
  let runs = 0;
  const job = async () => ++runs;
  const a = limiter.run("f", job);
  const b = limiter.run("f", job);
  assert.equal(a, b, "joined");
  assert.deepEqual(await Promise.all([a, b]), [1, 1]);
  assert.equal(await limiter.run("f", job), 2);
  await assert.rejects(
    limiter.run("g", () => {
      throw new Error("sync throw");
    }),
  );
  await assert.rejects(limiter.run("g", () => Promise.reject(new Error("x"))));
  assert.equal(await limiter.run("g", job), 3, "the slot is free again");
});

test("limiter: clear aborts what runs, refuses what waits, and stays usable", async () => {
  const limiter = new TransferLimiter(1);
  let ran = false;
  const running = failureOf(() =>
    limiter.run("a", (life) => orAborted(new Promise(() => undefined), life)),
  );
  const queued = failureOf(() =>
    limiter.run("b", async () => {
      ran = true;
    }),
  );
  await tick();
  limiter.clear();
  assert.deepEqual(await running, { code: "aborted" });
  assert.deepEqual(await queued, { code: "aborted" });
  assert.equal(ran, false);
  await tick();
  assert.equal(await limiter.run("a", async (life) => life.aborted), false);
});

test("limiter: a queued job nobody waits for any more is dropped; a wanted or running one goes on", async () => {
  const limiter = new TransferLimiter(1);
  let end = () => undefined as void;
  const ran: string[] = [];
  const stopA = new AbortController();
  const a = failureOf(() =>
    limiter.run(
      "a",
      () =>
        new Promise<void>((resolve) => {
          ran.push("a");
          end = () => (ran.push("a ended"), resolve());
        }),
      stopA.signal,
    ),
  );
  const job = (name: string) => async () => void ran.push(name);
  const stopB = new AbortController();
  const b = failureOf(() => limiter.run("b", job("b"), stopB.signal));
  const stopC = new AbortController();
  const c1 = failureOf(() => limiter.run("c", job("c"), stopC.signal));
  const c2 = limiter.run("c", job("never"));
  const stopD = [new AbortController(), new AbortController()];
  const d = stopD.map((s) =>
    failureOf(() => limiter.run("d", job("d"), s.signal)),
  );
  await tick();
  stopA.abort();
  stopB.abort();
  stopC.abort();
  for (const s of stopD) s.abort();
  for (const work of [a, b, c1, ...d]) {
    assert.deepEqual(await work, { code: "aborted" });
  }
  // `b` is wanted again: a job of its own, not the dropped one.
  const again = limiter.run("b", job("b again"));
  end();
  await c2;
  await again;
  assert.deepEqual(ran, ["a", "a ended", "c", "b again"]);
  assert.equal(limiter.running, 0);
  // Already aborted: nothing is queued at all.
  assert.deepEqual(
    await failureOf(() => limiter.run("e", job("e"), stopA.signal)),
    { code: "aborted" },
  );
  assert.ok(!ran.includes("e"));
});

test("anySignal: fires with either, and unhooks", () => {
  const a = new AbortController();
  const b = new AbortController();
  const both = anySignal(a.signal, undefined, b.signal);
  assert.equal(both.signal.aborted, false);
  b.abort();
  assert.equal(both.signal.aborted, true);
  assert.equal(anySignal(b.signal).signal.aborted, true);
  const c = new AbortController();
  const off = anySignal(c.signal);
  off.stop();
  c.abort();
  assert.equal(off.signal.aborted, false);
});

// ---- headers and URLs -------------------------------------------------------

test("headers: percent-encoded, whatever the file is called, and read back equal", () => {
  // e acute, CRLF and a header, a smile outside the BMP (by code point)
  const name =
    "r" +
    String.fromCodePoint(0xe9) +
    "sum 100%\r\nx-evil: 1 " +
    String.fromCodePoint(0x1f600) +
    ".pdf";
  const h = prepareHeaders({
    channelId: CH,
    name,
    mime: "text/plain; charset=utf-8",
    body: new Uint8Array(),
  });
  assert.deepEqual(Object.keys(h), ["x-channel-id", "x-name", "x-mime"]);
  for (const v of Object.values(h)) assert.match(v, /^[\x21-\x7e]+$/);
  assert.deepEqual(prepareArgsOf(h), {
    channelId: CH,
    name,
    mime: "text/plain; charset=utf-8",
  });
  // A lone surrogate would make encodeURIComponent throw.
  const lone = String.fromCharCode(0xd800);
  assert.equal(headerValue(`a${lone}b`), "a%EF%BF%BDb");
  assert.equal(
    decodeURIComponent(headerValue(String.fromCharCode(0xdc00))),
    String.fromCharCode(0xfffd),
  );
  const s = storeHeaders({
    channelId: CH,
    messageId: MSG,
    idx: 3,
    body: new Uint8Array(),
  });
  assert.deepEqual(Object.keys(s), ["x-channel-id", "x-message-id", "x-idx"]);
  assert.deepEqual(storeArgsOf(s), { channelId: CH, messageId: MSG, idx: 3 });
  assert.ok(Number.isNaN(storeArgsOf({}).idx), "a missing idx is not file 0");
});

test("protectedBlobsUrl: one shape; an id that is not plain is refused", async () => {
  assert.equal(
    protectedBlobsUrl("https://cdn/autumn", CH),
    `https://cdn/autumn/protected/${CH}/blobs`,
  );
  assert.equal(
    protectedBlobsUrl("https://cdn/", CH),
    `https://cdn/protected/${CH}/blobs`,
  );
  for (const bad of ["", "..", "a/b", "a?b", "a".repeat(33)]) {
    assert.equal(
      (await failureOf(() => protectedBlobsUrl("https://cdn", bad))).code,
      "native",
    );
  }
});

test("protectedFileUrl: per shell, five-part channel form; nothing on iOS or the web", () => {
  const url = (
    t: Parameters<typeof protectedFileUrl>[0],
    platform = "web",
    ch = CH,
    m = MSG,
    i = 2,
  ) => protectedFileUrl(t, platform, ch, m, i);
  assert.equal(url("tauri"), `https://e2ee-att.localhost/c/${CH}/${MSG}/2`);
  assert.equal(url("electron"), `e2ee-att://c/${CH}/${MSG}/2`);
  assert.equal(url("capacitor", "android"), `/_e2ee-att/c/${CH}/${MSG}/2`);
  assert.equal(url("capacitor", "ios"), undefined);
  assert.equal(url("web"), undefined);
  for (const bad of ["", "..", "a/b", "a%2fb", "a".repeat(33)]) {
    assert.equal(url("tauri", "web", bad), undefined);
    assert.equal(url("tauri", "web", CH, bad), undefined);
  }
  for (const bad of [-1, 1.5, Number.NaN, 1e9]) {
    assert.equal(url("tauri", "web", CH, MSG, bad), undefined);
  }
});

// ---- prepared files and sends -----------------------------------------------

test("checkPlaintextSize / checkPrepared: refused before a byte is read; native's answer is checked", async () => {
  checkPlaintextSize(1);
  checkPlaintextSize(20_971_520);
  assert.deepEqual(await failureOf(() => checkPlaintextSize(0)), {
    code: "too_small",
  });
  assert.deepEqual(await failureOf(() => checkPlaintextSize(20_971_521)), {
    code: "too_large",
    max: 20_971_520,
  });
  assert.deepEqual(
    checkPrepared({ localId: "L", size: 5, ciphertextSize: 337 }, "n", "m"),
    { localId: "L", size: 5, ciphertextSize: 337, name: "n", mime: "m" },
  );
  // The advert's limit is the one that counts, never above native's own.
  checkPlaintextSize(10, 10);
  assert.deepEqual(await failureOf(() => checkPlaintextSize(11, 10)), {
    code: "too_large",
    max: 10,
  });
  for (const max of [1e12, Number.NaN]) {
    assert.equal(
      (await failureOf(() => checkPlaintextSize(20_971_521, max))).code,
      "too_large",
    );
  }
  for (const bad of [
    null,
    {},
    { localId: "", size: 5, ciphertextSize: 337 },
    { localId: "L", size: 5, ciphertextSize: 0 },
    { localId: "L", size: "5", ciphertextSize: 337 },
    // the DM shape: snake_case is not this command's answer
    { local_id: "L", size: 5, ciphertext_size: 337 },
  ]) {
    assert.equal(
      (await failureOf(() => checkPrepared(bad, "n", "m"))).code,
      "native",
    );
  }
});

const FILE = (localId: string) => ({
  localId,
  size: 1,
  ciphertextSize: 333,
  name: "n",
  mime: "m",
});

test("sendFiles: all uploaded and attached for THIS channel, in the given order", () => {
  const t = new ProtectedFileTracker();
  for (const id of ["a", "b"]) t.prepared(CH, FILE(id));
  t.prepared("OTHER", FILE("x"));
  assert.deepEqual(t.sendFiles(CH, undefined), { ok: true, files: null });
  assert.deepEqual(t.sendFiles(CH, []), { ok: true, files: null });
  const not = { ok: false, reason: "files_not_uploaded" };
  assert.deepEqual(t.sendFiles(CH, ["a"]), not, "prepared is not uploaded");
  const up = (ch: string, id: string, blobId: string) => {
    const upload = t.uploading(ch, id);
    t.attached(ch, id, blobId, upload ?? 0);
    return upload;
  };
  up(CH, "a", "BA");
  up(CH, "b", "BB");
  up("OTHER", "x", "BX");
  assert.equal(up(CH, "unknown", "BU"), null);
  assert.equal(up(CH, "x", "EVIL"), null, "another channel's file");
  assert.deepEqual(t.sendFiles(CH, ["b", "a"]), {
    ok: true,
    files: { localIds: ["b", "a"], blobIds: ["BB", "BA"] },
  });
  // Unknown is not "not uploaded": it needs a new prepare, the other the
  // same bytes again.
  const unknown = { ok: false, reason: "files_unknown" };
  assert.deepEqual(
    t.sendFiles(CH, ["a", "x"]),
    unknown,
    "another channel's file",
  );
  assert.deepEqual(t.sendFiles(CH, ["unknown"]), unknown);
  t.prepared(CH, FILE("c"));
  assert.deepEqual(t.sendFiles(CH, ["a", "c"]), not);
  assert.deepEqual(t.sendFiles(CH, ["c", "unknown"]), unknown);
  assert.equal(t.get("OTHER", "a"), null);
  assert.equal(t.get(CH, "a")?.localId, "a");
  up(CH, "a", "BA2");
  assert.deepEqual(
    t.blobIds(CH, ["a"]),
    ["BA2"],
    "a re-upload replaces the id",
  );
  assert.equal(up("OTHER", "a", "EVIL"), null);
  assert.deepEqual(t.blobIds(CH, ["a"]), ["BA2"]);
  for (const bad of [
    "a",
    {},
    ["a", "a"],
    [1],
    [""],
    ["1", "2", "3", "4", "5", "6"],
  ]) {
    assert.deepEqual(t.sendFiles(CH, bad), {
      ok: false,
      reason: "invalid_files",
    });
  }
  t.forget(["a"]);
  assert.deepEqual(t.sendFiles(CH, ["a"]), unknown);
  t.clear();
  assert.deepEqual(t.sendFiles(CH, ["b"]), unknown);
});

test("tracker: a blob id is unknown from the start of an upload until that upload, still the newest, ends", () => {
  const t = new ProtectedFileTracker();
  t.prepared(CH, FILE("a"));
  const first = t.uploading(CH, "a")!;
  t.attached(CH, "a", "B1", first);
  assert.deepEqual(t.blobIds(CH, ["a"]), ["B1"]);
  // A second upload begins: B1 may be replaced natively at any moment.
  const second = t.uploading(CH, "a")!;
  assert.notEqual(second, first);
  assert.equal(t.blobIds(CH, ["a"]), null);
  assert.deepEqual(t.sendFiles(CH, ["a"]), {
    ok: false,
    reason: "files_not_uploaded",
  });
  // The first one's late answer sets nothing.
  t.attached(CH, "a", "B1", first);
  assert.equal(t.blobIds(CH, ["a"]), null);
  assert.equal(t.isCurrent(CH, "a", first), false);
  assert.equal(t.isCurrent(CH, "a", second), true);
  assert.equal(t.isCurrent("OTHER", "a", second), false);
  t.attached(CH, "a", "B2", second);
  assert.deepEqual(t.blobIds(CH, ["a"]), ["B2"]);
  t.attached(CH, "a", "B1", first);
  assert.deepEqual(t.blobIds(CH, ["a"]), ["B2"]);
  t.clear();
  assert.equal(t.isCurrent(CH, "a", second), false, "forgotten");
});

test("SerialCalls: one at a time per key, each after the one before SETTLED; keys are apart", async () => {
  const q = new SerialCalls();
  const log: string[] = [];
  let endA = () => undefined as void;
  let failB: (e: unknown) => void = () => undefined;
  const a = q.run("f", () => {
    log.push("a");
    return new Promise<void>((resolve) => (endA = resolve));
  });
  const b = q.run("f", () => {
    log.push("b");
    return new Promise<void>((_resolve, reject) => (failB = reject));
  });
  const c = q.run("f", async () => {
    log.push("c");
    return 3;
  });
  const other = q.run("g", async () => log.push("g"));
  await other;
  assert.deepEqual(log, ["a", "g"]);
  endA();
  await a;
  await tick();
  assert.deepEqual(log, ["a", "g", "b"]);
  failB(new Error("x"));
  await assert.rejects(b);
  assert.equal(await c, 3, "a failure does not stop the next one");
  await tick();
  assert.equal(q.size, 0, "settled keys are dropped");
});

test("limiter: a forgotten key starts its own job; the old one goes on", async () => {
  const limiter = new TransferLimiter(2);
  let end = () => undefined as void;
  const a = limiter.run("f", () => new Promise<void>((r) => (end = r)));
  await tick();
  limiter.forget("f");
  const b = limiter.run("f", async () => 2);
  assert.notEqual(a as unknown, b as unknown);
  assert.equal(await b, 2);
  const c = limiter.run("f", () => new Promise<void>(() => undefined));
  end();
  await a;
  assert.equal(
    limiter.run("f", async () => undefined),
    c,
    "the old job's end does not drop the new one",
  );
});

test("tracker: bounded, oldest first", () => {
  const t = new ProtectedFileTracker(2);
  for (const id of ["a", "b", "c"]) t.prepared(CH, FILE(id));
  assert.equal(t.get(CH, "a"), null);
  assert.ok(t.get(CH, "b") && t.get(CH, "c"));
});

test("filesManagerOf: only the literal true; anything else would drop the files", () => {
  const ok = { sendsFiles: true as const };
  assert.equal(filesManagerOf(ok), ok);
  assert.equal(filesManagerOf(null), null);
  for (const v of [undefined, false, 1, "true"]) {
    assert.equal(filesManagerOf({ sendsFiles: v as unknown as true }), null);
  }
});

test("askCapability: 1 is yes; any other answer and any error is no", async () => {
  assert.equal(await askCapability(async () => 1), true);
  for (const v of [0, 2, "1", true, null, undefined, {}]) {
    assert.equal(await askCapability(async () => v), false, String(v));
  }
  assert.equal(
    await askCapability(() => Promise.reject({ type: "unavailable" })),
    false,
  );
  assert.equal(
    await askCapability(() => {
      throw new TypeError("invoke is not a function");
    }),
    false,
  );
});
