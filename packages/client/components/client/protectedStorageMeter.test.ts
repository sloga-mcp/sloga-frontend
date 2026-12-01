// Spec for `protectedStorageMeter.ts` (S3 lane F1m, plan 2.7, backend B5),
// its component and the pill and settings page that mount it. The module
// itself runs here; the .tsx files can't load under Node and are scanned.
//
//  M1  seated members only: `protected` and `grace`, file sending on;
//  M2  the body: integers in bytes, one malformed number = unknown;
//  M3  the numbers shown are the server's own;
//  M4  a 404 and every other failure are unknown, never an error;
//  M5  no polling: one read per open, attempt or "full" answer;
//  M6  a late answer, another account or another channel never shows;
//  M7  which failures are a storage refusal;
//  M8  the component: hidden without a reading, no error path, no timer;
//  M10 a request is given up after 15 s, its body included, and a meter
//      without an answer stays hidden;
//  M9  the two mounts pass the shield, never a constant.
//
// Run: node --conditions=browser --test \
//   components/client/protectedStorageMeter.test.ts
// `STORAGE_METER_TS`, `STORAGE_METER_TSX`, `PROTECTED_PILL_TSX` and
// `PROTECTED_SETTINGS_FILE` point at another copy (a known-bad control).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  ProtectedAttachmentError,
  classifyRefusal,
} from "./protectedAttachmentBridge.ts";
import { ProtectedSendError } from "./protectedSendError.ts";
import { PROTECTED_SHIELD_STATES } from "./protectedShield.ts";

const {
  ProtectedStorageReadings,
  STORAGE_FRESH_MS,
  STORAGE_REOPEN_MS,
  isStorageRefusal,
  parseStorageReading,
  storageMeterModel,
  storageMeterShown,
  STORAGE_TIMEOUT_MS,
  storageReadingsOf,
  storageRequest,
} = (await import(
  process.env.STORAGE_METER_TS
    ? pathToFileURL(resolve(process.env.STORAGE_METER_TS)).href
    : new URL("./protectedStorageMeter.ts", import.meta.url).href
)) as typeof import("./protectedStorageMeter.ts");

const read = (env: string, rel: string) =>
  readFileSync(process.env[env] || new URL(rel, import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

const COMPONENT = read(
  "STORAGE_METER_TSX",
  "../ui/components/features/protected/ProtectedStorageMeter.tsx",
);
const PILL = read(
  "PROTECTED_PILL_TSX",
  "../../src/interface/channels/ProtectedChannelPill.tsx",
);
const PAGE = read(
  "PROTECTED_SETTINGS_FILE",
  "../app/interface/settings/channel/protected/ProtectedChannelSettings.tsx",
);

const BODY = {
  used: 1_000,
  reserved: 24,
  allowance: 5_000,
  share_limit: 2_500,
};

/** Readings over a scripted server and clock. */
function readings(answer: (path: string) => unknown = () => BODY) {
  const asked: string[] = [];
  const clock = { now: 1_000_000 };
  const r = new ProtectedStorageReadings(
    async (path) => {
      asked.push(path);
      return answer(path);
    },
    () => clock.now,
  );
  return { r, asked, clock };
}

test("M1 only a seated member, and only while files can be sent", () => {
  const on = { attachments: true };
  const shown = PROTECTED_SHIELD_STATES.filter((state) =>
    storageMeterShown({ state, flag: on }),
  );
  assert.deepEqual([...shown].sort(), ["grace", "protected"]);
  for (const state of [null, undefined, "from_the_future" as never]) {
    assert.equal(storageMeterShown({ state, flag: on }), false);
  }
  for (const flag of [
    null,
    undefined,
    {},
    { attachments: false },
    { attachments: "true" },
    { enabled: true },
  ]) {
    assert.equal(storageMeterShown({ state: "protected", flag }), false);
  }
});

test("M2 the body: one malformed number makes all of it unknown", () => {
  assert.deepEqual(parseStorageReading(BODY), BODY);
  assert.deepEqual(parseStorageReading({ ...BODY, share_limit: null }), {
    ...BODY,
    share_limit: null,
  });
  const { share_limit: _, ...noShare } = BODY;
  assert.deepEqual(parseStorageReading(noShare), {
    ...noShare,
    share_limit: null,
  });
  // over the allowance (it was lowered) is a reading
  assert.ok(parseStorageReading({ ...BODY, used: 9_000 }));
  // nothing but the four numbers is kept
  assert.deepEqual(
    parseStorageReading({ ...BODY, members: [{ user: "U", used: 1 }] }),
    BODY,
  );
  for (const key of ["used", "reserved", "allowance", "share_limit"]) {
    for (const bad of [-1, 1.5, "1", Number.NaN, Infinity, {}, 2 ** 53]) {
      assert.equal(parseStorageReading({ ...BODY, [key]: bad }), null, key);
    }
  }
  for (const key of ["used", "reserved", "allowance"]) {
    assert.equal(parseStorageReading({ ...BODY, [key]: null }), null, key);
  }
  for (const body of [null, undefined, "", 5, [], [BODY], {}]) {
    assert.equal(parseStorageReading(body), null);
  }
});

test("M3 the numbers are the server's: used plus reserved, of the allowance", () => {
  assert.deepEqual(storageMeterModel(BODY), {
    held: 1_024,
    allowance: 5_000,
    percent: 20,
  });
  const at = (used: number, allowance: number) =>
    storageMeterModel({ used, reserved: 0, allowance }).percent;
  assert.equal(at(0, 100), 0);
  assert.equal(at(99, 100), 99);
  assert.equal(at(100, 100), 100);
  assert.equal(at(250, 100), 100);
  assert.equal(at(0, 0), 100);
});

test("M4 a 404 and every other failure are unknown, never an error", async () => {
  for (const answer of [
    () => Promise.reject({ type: "NotFound" }),
    () => Promise.reject({ type: "InvalidOperation" }),
    () => Promise.reject(new TypeError("Failed to fetch")),
    () => Promise.reject(undefined),
    () => {
      throw new Error("sync");
    },
    () => ({}),
    () => undefined,
    () => "<html>",
  ]) {
    const { r, asked } = readings(answer as () => unknown);
    let told = 0;
    r.subscribe("C", () => told++);
    await r.load("C");
    assert.equal(r.current("C"), null);
    assert.equal(r.fresh("C"), null);
    assert.equal(told, 1);
    // a failure is not asked again at once
    await r.load("C");
    assert.equal(asked.length, 1);
  }
  // a reading the server no longer answers is gone, not kept
  let gone = false;
  const { r } = readings(() =>
    gone ? Promise.reject({ type: "NotFound" }) : BODY,
  );
  await r.load("C");
  assert.deepEqual(r.current("C"), BODY);
  gone = true;
  await r.refresh("C");
  assert.equal(r.current("C"), null);
});

test("M5 one read per ask; a recent answer is not asked again", async () => {
  const { r, asked, clock } = readings();
  assert.equal(r.fresh("C"), null);
  assert.equal(asked.length, 0, "reading never asks");
  await Promise.all([r.load("C"), r.load("C"), r.load("C")]);
  assert.deepEqual(asked, ["/channels/C/protected_storage"]);
  clock.now += STORAGE_FRESH_MS - 1;
  await r.load("C");
  assert.equal(asked.length, 1);
  assert.deepEqual(r.fresh("C"), BODY);
  clock.now += 1;
  assert.equal(r.fresh("C"), null, "old is unknown to the policy");
  assert.deepEqual(r.current("C"), BODY, "and still what the meter has");
  await r.load("C");
  assert.equal(asked.length, 2);
  // the meter opened again
  assert.ok(STORAGE_REOPEN_MS < STORAGE_FRESH_MS);
  clock.now += STORAGE_REOPEN_MS;
  await r.load("C", STORAGE_REOPEN_MS);
  assert.equal(asked.length, 3);
  // told it is out of date
  await r.refresh("C");
  assert.equal(asked.length, 4);
  // a clock that went backwards
  clock.now -= 10;
  assert.equal(r.fresh("C"), null);
});

test("M6 a late answer, another channel and another account never show", async (t) => {
  const waiting: ((body: unknown) => void)[] = [];
  const { r } = readings(() => new Promise((ok) => waiting.push(ok)));
  const first = r.load("C");
  const second = r.refresh("C");
  assert.equal(waiting.length, 2);
  waiting[1]({ ...BODY, used: 2 });
  await second;
  waiting[0]({ ...BODY, used: 1 });
  await first;
  assert.equal(r.current("C")?.used, 2, "the newest request wins");
  assert.equal(r.current("D"), null);
  let told = 0;
  const off = r.subscribe("D", () => told++);
  const third = r.refresh("C");
  waiting[2](BODY);
  await third;
  off();
  assert.equal(told, 0);

  const client = {
    user: { id: "U1" } as { id: string } | null,
    api: {
      config: { baseURL: "https://x.test/api", headers: { "X-Token": "s" } },
    },
  };
  const calls: [string, RequestInit][] = [];
  t.mock.method(globalThis, "fetch", async (...args: unknown[]) => {
    calls.push(args as [string, RequestInit]);
    return new Response(JSON.stringify(BODY));
  });
  const mine = storageReadingsOf(client);
  await mine.load("C");
  assert.deepEqual(mine.current("C"), BODY);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "https://x.test/api/channels/C/protected_storage");
  assert.deepEqual(calls[0][1].headers, { "X-Token": "s" });
  assert.ok(calls[0][1].signal instanceof AbortSignal);
  assert.equal(storageReadingsOf(client), mine);
  client.user = { id: "U2" };
  assert.equal(storageReadingsOf(client).current("C"), null);
  assert.equal(storageReadingsOf({ ...client }).current("C"), null);
});

test("M10 a request is given up, its body included; the meter stays hidden", async (t) => {
  assert.equal(STORAGE_TIMEOUT_MS, 15_000);
  const client = {
    user: { id: "U1" },
    api: { config: { baseURL: "https://x.test/api" } },
  };
  const never = (signal: AbortSignal) =>
    new Promise<never>((_, no) =>
      signal.addEventListener("abort", () => no(signal.reason)),
    );
  // a server that takes the request and never answers
  let hang: (signal: AbortSignal) => Promise<unknown> = never;
  const limits: number[] = [];
  t.mock.method(globalThis, "fetch", (_: string, init: RequestInit) =>
    hang(init.signal as AbortSignal),
  );
  const real = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    limits.push(ms);
    return real(20);
  });
  // keeps the loop alive: the signal's own timer does not
  const alive = setTimeout(() => undefined, 5_000);
  const r = storageReadingsOf(client);
  let told = 0;
  r.subscribe("C", () => told++);
  await r.load("C");
  assert.equal(r.current("C"), null);
  assert.equal(told, 1, "answered: unknown, not asking any more");
  // one that answers and never ends its body
  hang = async (signal) => ({
    ok: true,
    status: 200,
    json: () => never(signal),
  });
  await r.refresh("C");
  assert.equal(r.current("C"), null);
  assert.equal(told, 2);
  assert.deepEqual(limits, [15_000, 15_000]);
  // a refusal's body is not read, and its status is told
  hang = async () => ({
    ok: false,
    status: 404,
    json: () => assert.fail("read"),
  });
  assert.deepEqual(await storageRequest(client, "/x"), {
    status: 404,
    body: null,
  });
  await r.refresh("C");
  assert.equal(r.current("C"), null);
  clearTimeout(alive);
});

test("M7 storage refusals: the server's two, however they are wrapped", () => {
  for (const type of ["ProtectedStorageFull", "ProtectedStorageShareFull"]) {
    const failure = classifyRefusal({ status: 409, body: { type } });
    const error = new ProtectedAttachmentError(failure);
    assert.equal(isStorageRefusal(error), true, type);
    assert.equal(isStorageRefusal(new ProtectedSendError(error)), true, type);
    const server = { source: "server", status: 409, type, body: { type } };
    assert.equal(isStorageRefusal(new ProtectedSendError(server)), true, type);
  }
  // the policy's own
  assert.equal(isStorageRefusal({ code: "storage_full" }), true);
  assert.equal(isStorageRefusal({ code: "share_full" }), true);
  const loop: Record<string, unknown> = {};
  loop.failure = loop;
  for (const other of [
    null,
    undefined,
    "storage_full",
    new Error("ProtectedStorageFull"),
    { code: "too_big" },
    new ProtectedAttachmentError({ code: "network" }),
    new ProtectedSendError({ source: "transport" }),
    loop,
  ]) {
    assert.equal(isStorageRefusal(other), false);
  }
});

test("M8 the component: nothing without a reading, no error, no timer", () => {
  const code = squash(COMPONENT);
  // the one thing rendered sits in one Show over the model
  assert.equal((code.match(/<Show\b/g) ?? []).length, 1);
  assert.ok(
    code.includes(
      "return ( <Show when={meter()}> {(m) => ( <Meter data-protected-storage>",
    ),
  );
  assert.ok(
    code.includes(
      "const meter = createMemo(() => { answered(); " +
        "if (!props.client || !shown()) return null; " +
        "const reading = storageReadingsOf(props.client).current(props.channelId); " +
        "return reading && storageMeterModel(reading); });",
    ),
  );
  assert.ok(
    code.includes(
      "const shown = createMemo(() => " +
        "storageMeterShown({ state: props.state, flag: props.flag }), );",
    ),
  );
  // asked once when it opens, and only for a seated member
  assert.ok(
    code.includes(
      "createEffect(() => { const client = props.client; " +
        "const channelId = props.channelId; " +
        "if (!client || !shown()) return; " +
        "const readings = storageReadingsOf(client); " +
        "onCleanup(readings.subscribe(channelId, () => setAnswered(0))); " +
        "untrack(() => void readings.load(channelId, STORAGE_REOPEN_MS)); });",
    ),
  );
  assert.doesNotMatch(
    code,
    /setInterval|setTimeout|fallback=|\bcatch\b|showError|openModal|role="alert"|\.refresh\(/,
  );
  // sizes through the app's own formatter, and no one else's usage
  assert.equal((code.match(/humanFileSize\(/g) ?? []).length, 2);
  assert.ok(
    code.includes(
      "const used = humanFileSize(held); const total = humanFileSize(allowance); " +
        "return t`${used} of ${total} used`;",
    ),
  );
  assert.doesNotMatch(code, /share_limit|userId|member/i);
  // blank-page traps
  for (const m of code.matchAll(/\bstyled\( ?([^,) ]+)/g)) {
    assert.match(m[1], /^"[a-z]+"$/);
  }
  for (const m of code.matchAll(/from "([^"]+)"/g)) {
    assert.doesNotMatch(m[1], /^@revolt\/(ui|app|client|common)$|^\.+$|\/$/);
  }
});

test("M9 the panel every member opens has it, and the owner's page; nothing else", () => {
  const pill = squash(PILL);
  assert.ok(
    pill.includes(
      "<ProtectedStorageMeter client={client()} " +
        "channelId={props.channel.id} state={shield()?.state} " +
        "flag={storageFlag()} />",
    ),
  );
  // no owner, capability or details condition of its own around it
  const at = pill.indexOf("<ProtectedStorageMeter");
  const before = pill.slice(pill.indexOf("<Panel "), at);
  assert.equal(
    (before.match(/<Show\b/g) ?? []).length,
    (before.match(/<\/Show>/g) ?? []).length,
  );
  assert.ok(
    pill.includes(
      'return api && typeof api.protectedFlag === "function" ' +
        "? api.protectedFlag() : null;",
    ),
  );
  const page = squash(PAGE);
  assert.ok(
    page.includes(
      "<ProtectedStorageMeter client={client()} " +
        "channelId={props.channel.id} state={shield()?.state} flag={flag()} />",
    ),
  );
  assert.ok(
    page.includes("const shield = useProtectedShield(() => props.channel.id);"),
  );
  for (const src of [pill, page]) {
    assert.equal((src.match(/<ProtectedStorageMeter\b/g) ?? []).length, 1);
    assert.doesNotMatch(src, /protected_storage|storageReadingsOf/);
  }
});
