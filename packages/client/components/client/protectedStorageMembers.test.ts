// Spec for `protectedStorageMembers.ts` (S3 lane F1n, backend "B5
// extension"), its component and the settings page that mounts it. The
// module itself runs here; the .tsx files can't load under Node and are
// scanned.
//
//  B1  the owner only, and only where the meter itself may show;
//  B2  the body: the server's order; one malformed row refuses all of it;
//  B3  what is shown: loading, rows, "top" at 100 rows only, empty, failed;
//  B4  a 404 hides the section; every other failure is the retry line;
//  B5  one request per opening, one per retry, none by itself;
//  B6  another channel and another account never show;
//  B7  the request: the pinned path, the session's own headers, a status,
//      given up after 15 s (then the retry line);
//  B8  the component: asks only from the heading and "Retry"; no timer;
//  B10 the names: each user asked for once, four at a time, none of the rest
//      once the list is closed;
//  B9  one mount, on the owner's page, under the meter, and nothing logged.
//
// Run: node --conditions=browser --test \
//   components/client/protectedStorageMembers.test.ts
// `STORAGE_MEMBERS_TS`, `STORAGE_MEMBERS_TSX` and `PROTECTED_SETTINGS_FILE`
// point at another copy (a known-bad control).

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { PROTECTED_SHIELD_STATES } from "./protectedShield.ts";
import {
  STORAGE_REOPEN_MS,
  STORAGE_TIMEOUT_MS,
  storageMeterShown,
} from "./protectedStorageMeter.ts";

const {
  ProtectedStorageMembers,
  STORAGE_LOOKUPS_IN_FLIGHT,
  STORAGE_MEMBERS_MAX,
  StorageMemberLookups,
  parseStorageMembers,
  storageMembersOf,
  storageMembersShown,
  storageMembersView,
} = (await import(
  process.env.STORAGE_MEMBERS_TS
    ? pathToFileURL(resolve(process.env.STORAGE_MEMBERS_TS)).href
    : new URL("./protectedStorageMembers.ts", import.meta.url).href
)) as typeof import("./protectedStorageMembers.ts");

const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const read = (env: string, rel: string) =>
  strip(readFileSync(process.env[env] || new URL(rel, import.meta.url), "utf8"))
    .replace(/\s+/g, " ")
    .trim();

const MODULE = read("STORAGE_MEMBERS_TS", "./protectedStorageMembers.ts");
const COMPONENT = read(
  "STORAGE_MEMBERS_TSX",
  "../app/interface/settings/channel/protected/ProtectedStorageMembers.tsx",
);
const PAGE = read(
  "PROTECTED_SETTINGS_FILE",
  "../app/interface/settings/channel/protected/ProtectedChannelSettings.tsx",
);

test("a row names the account too: names can be the same", () => {
  assert.ok(
    COMPONENT.includes(
      "<span>{who().name}</span> <AccountLine username={who().username} />",
    ),
  );
  assert.ok(COMPONENT.includes("username: labels.username,"));
  assert.doesNotMatch(COMPONENT, /nowrap/i);
});

const id = (n: number) => `01H${String(n).padStart(23, "0")}`;
const A = id(1);
const B = id(2);
const BODY = {
  members: [
    { user_id: B, bytes: 5_000 },
    { user_id: A, bytes: 20 },
  ],
};
const ROWS = [
  { userId: B, bytes: 5_000 },
  { userId: A, bytes: 20 },
];
const OK = { status: 200, body: BODY };

/** Answers over a scripted server and clock. */
function members(answer: (path: string) => unknown = () => OK) {
  const asked: string[] = [];
  const clock = { now: 1_000_000 };
  const m = new ProtectedStorageMembers(
    async (path) => {
      asked.push(path);
      return answer(path) as { status: number; body: unknown };
    },
    () => clock.now,
  );
  return { m, asked, clock };
}

test("B1 the owner only, and only where the meter itself may show", () => {
  const on = { attachments: true };
  for (const state of [...PROTECTED_SHIELD_STATES, null, undefined]) {
    assert.equal(
      storageMembersShown({ owner: true, state, flag: on }),
      storageMeterShown({ state, flag: on }),
    );
    for (const owner of [false, undefined, null, "true", 1, {}]) {
      assert.equal(
        storageMembersShown({ owner: owner as boolean, state, flag: on }),
        false,
      );
    }
    for (const flag of [null, undefined, {}, { attachments: false }]) {
      assert.equal(storageMembersShown({ owner: true, state, flag }), false);
    }
  }
  assert.equal(
    storageMembersShown({ owner: true, state: "protected", flag: on }),
    true,
  );
});

test("B2 the body: the server's order; one malformed row refuses all", () => {
  assert.deepEqual(parseStorageMembers(BODY), ROWS);
  assert.deepEqual(parseStorageMembers({ members: [] }), []);
  // not sorted here, and nothing but the two fields is kept
  const up = { members: [...BODY.members].reverse(), cursor: "x" };
  assert.deepEqual(parseStorageMembers(up), [...ROWS].reverse());
  assert.deepEqual(
    parseStorageMembers({
      members: [{ user_id: A, bytes: 1, files: 3, name: "n" }],
    }),
    [{ userId: A, bytes: 1 }],
  );
  const good = BODY.members[0];
  for (const bytes of [-1, 1.5, "1", NaN, Infinity, null, {}, 2 ** 53, 5n]) {
    assert.equal(
      parseStorageMembers({ members: [good, { user_id: A, bytes }] }),
      null,
      String(bytes),
    );
  }
  for (const user_id of ["", "U", 5, null, {}, `${A}0`, `../${A}`, "x?y"]) {
    assert.equal(
      parseStorageMembers({ members: [good, { user_id, bytes: 1 }] }),
      null,
      String(user_id),
    );
  }
  for (const row of [null, undefined, 1, "x", [], {}, { user_id: A }]) {
    assert.equal(parseStorageMembers({ members: [good, row] }), null);
  }
  // eslint-disable-next-line no-sparse-arrays
  assert.equal(parseStorageMembers({ members: [good, , good] }), null);
  assert.equal(parseStorageMembers({ members: [good, good] }), null, "twice");
  for (const body of [null, undefined, "", 5, [], [good], {}]) {
    assert.equal(parseStorageMembers(body), null);
  }
  for (const list of [null, {}, "x", { length: 0 }]) {
    assert.equal(parseStorageMembers({ members: list }), null);
  }
  const many = (n: number) => ({
    members: Array.from({ length: n }, (_, i) => ({
      user_id: id(i),
      bytes: 1,
    })),
  });
  assert.equal(STORAGE_MEMBERS_MAX, 100);
  assert.equal(parseStorageMembers(many(100))?.length, 100);
  assert.equal(parseStorageMembers(many(101)), null);
});

test("B3 what is shown", () => {
  const at = (answer: Parameters<typeof storageMembersView>[0]["answer"]) =>
    [false, true].map((loading) => storageMembersView({ answer, loading }));
  assert.deepEqual(at(null), [{ kind: "loading" }, { kind: "loading" }]);
  assert.deepEqual(at({ kind: "absent" }), [
    { kind: "hidden" },
    { kind: "hidden" },
  ]);
  assert.deepEqual(at({ kind: "failed" }), [
    { kind: "failed" },
    { kind: "loading" },
  ]);
  assert.deepEqual(at({ kind: "rows", rows: [] }), [
    { kind: "empty" },
    { kind: "empty" },
  ]);
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ userId: id(i), bytes: 100 - i }));
  for (const [n, top] of [
    [1, false],
    [99, false],
    [100, true],
  ] as const) {
    const list = rows(n);
    for (const view of at({ kind: "rows", rows: list })) {
      assert.deepEqual(view, { kind: "rows", rows: list, top });
    }
  }
  assert.deepEqual(
    storageMembersView({ answer: { kind: "later" } as never, loading: false }),
    { kind: "hidden" },
  );
});

test("B4 a 404 hides it; every other failure is the retry line", async () => {
  const kindOf = async (answer: () => unknown) => {
    const { m } = members(answer);
    await m.load("C");
    assert.equal(m.loading("C"), false);
    return m.current("C")?.kind;
  };
  for (const body of [null, {}, BODY, "<html>"]) {
    assert.equal(await kindOf(() => ({ status: 404, body })), "absent");
  }
  for (const answer of [
    () => Promise.reject(new TypeError("Failed to fetch")),
    () => Promise.reject(undefined),
    () => {
      throw new Error("sync");
    },
    () => undefined,
    ...[204, 301, 400, 401, 403, 410, 429, 500, 502].map((status) => () => ({
      status,
      body: BODY,
    })),
    ...[null, "<html>", {}, { members: [{}] }].map((body) => () => ({
      status: 200,
      body,
    })),
  ]) {
    assert.equal(await kindOf(answer), "failed");
  }
  // a body no longer answered is gone, not kept
  let next: unknown = OK;
  const { m } = members(() => next);
  await m.load("C");
  assert.deepEqual(m.current("C"), { kind: "rows", rows: ROWS });
  next = { status: 500, body: null };
  await m.load("C", 0);
  assert.deepEqual(m.current("C"), { kind: "failed" });
  next = { status: 404, body: null };
  await m.load("C", 0);
  assert.deepEqual(m.current("C"), { kind: "absent" });
  // the page opened again
  m.forgetAbsent("D");
  m.forgetAbsent("C");
  assert.equal(m.current("C"), null);
  next = OK;
  await m.load("C");
  m.forgetAbsent("C");
  assert.equal(m.current("C")?.kind, "rows", "only a 404 is forgotten");
});

test("B5 one request per opening, one per retry, none by itself", async () => {
  const { m, asked, clock } = members();
  let told = 0;
  const off = m.subscribe("C", () => told++);
  m.current("C");
  m.loading("C");
  m.forgetAbsent("C");
  assert.equal(asked.length, 0, "reading never asks");
  const first = m.load("C");
  assert.equal(m.loading("C"), true);
  assert.equal(told, 1, "told that asking started");
  await Promise.all([first, m.load("C"), m.load("C", 0)]);
  assert.deepEqual(asked, ["/channels/C/protected_storage/members"]);
  assert.equal(told, 2);
  // opened again at once
  clock.now += STORAGE_REOPEN_MS - 1;
  await m.load("C");
  assert.equal(asked.length, 1);
  clock.now += 1;
  await m.load("C");
  assert.equal(asked.length, 2);
  // "Retry" does not wait
  await m.load("C", 0);
  assert.equal(asked.length, 3);
  // a clock that went backwards
  clock.now -= 10;
  await m.load("C");
  assert.equal(asked.length, 4);
  const before = told;
  off();
  await m.load("C", 0);
  assert.equal(told, before);
  // a failure opened again at once is not asked again
  const failing = members(() => ({ status: 500, body: null }));
  await failing.m.load("C");
  await failing.m.load("C");
  assert.equal(failing.asked.length, 1);
});

test("B6 another channel and another account never show", async () => {
  const { m } = members();
  await m.load("C");
  assert.equal(m.current("D"), null);
  let told = 0;
  m.subscribe("D", () => told++);
  await m.load("C", 0);
  assert.equal(told, 0);

  const client = {
    user: { id: "U1" } as { id: string } | null,
    api: { config: { baseURL: "", headers: {} } },
  };
  const mine = storageMembersOf(client);
  assert.equal(storageMembersOf(client), mine);
  client.user = { id: "U2" };
  assert.notEqual(storageMembersOf(client), mine);
  client.user = null;
  assert.notEqual(storageMembersOf(client), mine);
  assert.notEqual(storageMembersOf({ ...client }), storageMembersOf(client));
});

test("B7 the request: pinned path, the session's headers, a status", async (t) => {
  const calls: unknown[][] = [];
  let answer = () => new Response(JSON.stringify(BODY));
  t.mock.method(globalThis, "fetch", async (...args: unknown[]) => {
    calls.push(args);
    return answer();
  });
  const client = {
    user: { id: "U1" },
    api: {
      config: {
        baseURL: "https://x.test/api",
        headers: { "X-Session-Token": "s" },
      },
    },
  };
  const m = storageMembersOf(client);
  assert.equal(calls.length, 0);
  await m.load("C");
  const [[url, init]] = calls as [string, RequestInit][];
  assert.equal(calls.length, 1);
  assert.equal(url, "https://x.test/api/channels/C/protected_storage/members");
  assert.deepEqual(Object.keys(init).sort(), ["headers", "signal"]);
  assert.deepEqual(init.headers, { "X-Session-Token": "s" });
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(m.current("C"), { kind: "rows", rows: ROWS });
  for (const [body, status, kind] of [
    ['{"type":"NotFound"}', 404, "absent"],
    ["<html>404</html>", 404, "absent"],
    ["<html>", 200, "failed"],
    [JSON.stringify(BODY), 429, "failed"],
    [JSON.stringify(BODY), 500, "failed"],
    // past the safe integers JSON already rounded it
    [
      `{"members":[{"user_id":"${A}","bytes":9007199254740993}]}`,
      200,
      "failed",
    ],
  ] as const) {
    answer = () => new Response(body, { status });
    await m.load("C", 0);
    assert.equal(m.current("C")?.kind, kind, `${status} ${body}`);
  }
  // never a request to the page's own address
  const asked = calls.length;
  const nowhere = storageMembersOf({
    user: { id: "U1" },
    api: { config: { headers: { "X-Session-Token": "s" } } },
  });
  await nowhere.load("C");
  assert.equal(nowhere.current("C")?.kind, "failed");
  assert.equal(calls.length, asked);
});

test("B7 a request nobody answers is the retry line, and retrying asks again", async (t) => {
  const limits: number[] = [];
  let asked = 0;
  t.mock.method(globalThis, "fetch", (_: string, init: RequestInit) => {
    asked++;
    return new Promise((_ok, no) => {
      const signal = init.signal as AbortSignal;
      signal.addEventListener("abort", () => no(signal.reason));
    });
  });
  const real = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    limits.push(ms);
    return real(20);
  });
  const alive = setTimeout(() => undefined, 5_000);
  const m = storageMembersOf({
    user: { id: "U1" },
    api: { config: { baseURL: "https://x.test/api" } },
  });
  const view = () =>
    storageMembersView({ answer: m.current("C"), loading: m.loading("C") });
  const opening = m.load("C");
  assert.deepEqual(view(), { kind: "loading" });
  await opening;
  assert.deepEqual(view(), { kind: "failed" });
  await m.load("C", 0);
  assert.equal(asked, 2);
  assert.deepEqual(limits, [STORAGE_TIMEOUT_MS, STORAGE_TIMEOUT_MS]);
  clearTimeout(alive);
});

test("B10 names: each user once, four at a time, none of the rest when closed", async () => {
  assert.equal(STORAGE_LOOKUPS_IN_FLIGHT, 4);
  const ids = Array.from({ length: 100 }, (_, i) => id(i));
  const started: string[] = [];
  const open: (() => void)[] = [];
  let running = 0;
  let most = 0;
  const lookups = new StorageMemberLookups((userId) => {
    started.push(userId);
    most = Math.max(most, ++running);
    return new Promise((ok, no) =>
      open.push(() => {
        running--;
        // every third fails, like a deleted account
        if (open.length % 3 === 0) no(new Error("404"));
        else ok(null);
      }),
    );
  });
  const tick = () => new Promise((ok) => setImmediate(ok));
  lookups.ask(ids);
  lookups.ask(ids);
  assert.equal(started.length, 4);
  for (let i = 0; i < 10; i++) {
    open.shift()!();
    await tick();
  }
  assert.equal(started.length, 14);
  assert.equal(most, 4);
  // closed: the four running end, nothing else starts
  lookups.stop();
  while (open.length > 0) {
    open.shift()!();
    await tick();
  }
  assert.equal(started.length, 14);
  // opened again: what was not asked for, never the ones that were
  lookups.ask(ids);
  while (open.length > 0) {
    open.shift()!();
    await tick();
  }
  assert.equal(most, 4);
  assert.deepEqual([...started].sort(), [...ids].sort());
  // a lookup that throws at once does not stop the rest
  const thrown: string[] = [];
  const bad = new StorageMemberLookups((userId) => {
    thrown.push(userId);
    throw new Error("sync");
  });
  bad.ask(ids.slice(0, 9));
  await tick();
  await tick();
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(thrown.length, 9);
});

test("B8 the component asks only from the heading and Retry; no timer", () => {
  const code = COMPONENT;
  // the whole section sits in one Show over the gated view
  assert.ok(
    code.includes(
      'return ( <Show when={view().kind !== "hidden"}> ' +
        "<Section data-protected-storage-members>",
    ),
  );
  assert.match(code, /<\/Section> <\/Show> \); \} const Section = /);
  assert.ok(
    code.includes(
      "const shown = createMemo(() => storageMembersShown({ " +
        "owner: props.owner, state: props.state, flag: props.flag, }), );",
    ),
  );
  assert.ok(
    code.includes(
      'if (!c || !shown()) return { kind: "hidden" as const }; ' +
        "const members = storageMembersOf(c); " +
        "const channelId = props.channel.id; " +
        "return storageMembersView({ answer: members.current(channelId), " +
        "loading: members.loading(channelId), });",
    ),
  );
  // closed until pressed; the list exists only while open
  assert.ok(code.includes("const [open, setOpen] = createSignal(false);"));
  assert.ok(
    code.includes(
      "onClick={toggle}> <Symbol size={18}>" +
        '{open() ? "expand_more" : "chevron_right"}</Symbol> ' +
        "<span>{t`Storage by member`}</span> </Toggle> <Show when={open()}>",
    ),
  );
  assert.ok(code.includes('<Toggle type="button" aria-expanded={open()}'));
  assert.ok(
    code.includes(
      'const listed = () => { const v = view(); return open() && v.kind === "rows" ? v : null; };',
    ),
  );
  assert.equal((code.match(/setOpen\(/g) ?? []).length, 2);
  assert.ok(code.includes("onCleanup(() => setOpen(false));"));
  // the askers: exactly these two, from a press only
  assert.ok(
    code.includes(
      "function toggle() { const opening = !open(); setOpen(opening); " +
        "if (opening && shown()) { " +
        "void storageMembersOf(client()).load(props.channel.id); } } " +
        "function retry() { if (shown()) " +
        "void storageMembersOf(client()).load(props.channel.id, 0); }",
    ),
  );
  assert.equal((code.match(/\.load\(/g) ?? []).length, 2);
  assert.equal((code.match(/\btoggle\b/g) ?? []).length, 2);
  assert.equal((code.match(/\bretry\b/g) ?? []).length, 2);
  assert.ok(code.includes("onPress={retry}"));
  assert.doesNotMatch(
    code + MODULE,
    /setInterval|setTimeout|requestAnimationFrame|createResource|onMount|console\.|localStorage|sessionStorage/,
  );
  assert.doesNotMatch(
    code,
    /\.api\b|(?<![.\w])fetch\(|protected_storage|sort\(/,
  );
  // a failure is one line in place: no modal, no toast, no error text
  assert.ok(
    code.includes(
      '<Match when={view().kind === "failed"}> <Failed role="status"> ' +
        "<span>{t`This couldn't be loaded. Try again in a moment.`}</span> " +
        '<Button size="sm" variant="text" onPress={retry}> {t`Retry`} ' +
        "</Button> </Failed> </Match>",
    ),
  );
  assert.doesNotMatch(code, /showError|openModal|\.message\b|\berr(or)?\b/);
  assert.ok(
    code.includes(
      "<Show when={list().top}> <Note>{t`Showing the top 100`}</Note> </Show>",
    ),
  );
  assert.ok(
    code.includes(
      '<Match when={view().kind === "empty"}> ' +
        "<Note>{t`No files are stored in this channel.`}</Note> </Match>",
    ),
  );
  // sizes through the app's own formatter, names never an id
  assert.equal((code.match(/\.bytes\b/g) ?? []).length, 1);
  assert.ok(code.includes("<Size>{humanFileSize(row.bytes)}</Size>"));
  assert.ok(
    code.includes(
      "const labels = shownLabels(member?.displayName ?? user?.displayName, user);",
    ),
  );
  assert.ok(code.includes("name: labels.name ?? t`Unknown user`,"));
  assert.equal((code.match(/[>{]\s*\{?row\.userId/g) ?? []).length, 0);
  // names are fetched for the rows shown, so never before it is opened
  assert.ok(code.includes("const rows = listed()?.rows ?? []; untrack("));
  // a few at a time, and none of the rest once the list is gone
  assert.ok(
    code.includes(
      "const lookups = new StorageMemberLookups((id) => client().users.fetch(id));",
    ),
  );
  assert.equal((code.match(/users\.fetch\(/g) ?? []).length, 1);
  assert.ok(
    code.includes(
      "const ids = rows.map(({ userId }) => userId); " +
        "lookups.ask(ids.filter((id) => !c.users.get(id))); }); " +
        "onCleanup(() => lookups.stop()); });",
    ),
  );
  // blank-page traps
  for (const m of code.matchAll(/\bstyled\( ?([^,) ]+)/g)) {
    assert.match(m[1], /^"[a-z]+"$/);
  }
  for (const m of code.matchAll(/from "([^"]+)"/g)) {
    assert.doesNotMatch(m[1], /^@revolt\/(ui|app|common)$|^\.+$|\/$/);
  }
  assert.doesNotMatch(code, /use:/);
});

test("B9 one mount, on the owner's page, under the meter", () => {
  assert.ok(
    PAGE.includes(
      "state={shield()?.state} flag={flag()} /> " +
        "<ProtectedStorageMembers channel={props.channel} owner={eligible()} " +
        "state={shield()?.state} flag={flag()} />",
    ),
  );
  assert.equal((PAGE.match(/<ProtectedStorageMembers\b/g) ?? []).length, 1);
  assert.ok(
    PAGE.includes(
      '<Match when={isProtected()}> <Section data-protected-page="protected">',
    ),
  );
  assert.ok(
    PAGE.includes(
      "const eligible = () => protectedSettingsVisibleFor(props.channel, client());",
    ),
  );
  assert.doesNotMatch(PAGE, /storageMembers|protected_storage/);

  // no other file mounts it, reads it or names the route
  const people = read(
    "SERVER_PEOPLE_TSX",
    "../app/interface/settings/server/protected/PeopleAndSeats.tsx",
  );
  assert.ok(
    people.includes(
      'import { StorageMemberLookups } from "@revolt/client/protectedStorageMembers";',
    ),
  );
  assert.doesNotMatch(
    people,
    /<ProtectedStorageMembers|storageMembersOf|protected_storage/,
  );
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const users: string[] = [];
  const walked = { files: 0 };
  for (const top of ["components", "src"]) {
    for (const rel of readdirSync(`${root}/${top}`, { recursive: true })) {
      const file = `${top}/${String(rel)}`;
      if (!/\.tsx?$/.test(file) || /\.test\.ts$|\/catalogs\//.test(file)) {
        continue;
      }
      walked.files++;
      const code = strip(readFileSync(`${root}/${file}`, "utf8"));
      if (
        /protectedStorageMembers|ProtectedStorageMembers|protected_storage\/members/.test(
          code,
        )
      ) {
        users.push(file);
      }
    }
  }
  assert.ok(walked.files > 500, String(walked.files));
  const page = "components/app/interface/settings/channel/protected/";
  assert.deepEqual(users.sort(), [
    `${page}ProtectedChannelSettings.tsx`,
    `${page}ProtectedStorageMembers.tsx`,
    // Only its lookups of people the app has not loaded: no storage is read
    "components/app/interface/settings/server/protected/PeopleAndSeats.tsx",
    "components/client/protectedStorageMembers.ts",
  ]);
});
