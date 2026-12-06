// Source-scan spec for the message status mark in `Message.tsx` (message
// status, Slice 3). `Message.tsx` cannot load under Node (Solid JSX,
// stoat.js, the client context), so this reads it as text and RUNS its
// status decision: the source from `const statusRow = () =>` up to
// `const statusMark =`, plus the file's own `isEncrypted`, type-stripped
// and evaluated against stub props, client, bridge and draft store, with
// the real `statusOf`.
//
//  MS1 own row in a 1:1 DM only: never another author, a group, a server
//      channel, saved notes, a row without a channel, or a system message;
//  MS2 an encrypted row takes the native status only, and nothing when it
//      has none: never the plain pointers, whatever they say; the encrypted
//      arm holds even without the `wasEncryptedMessage` guard;
//  MS3 a plain row needs `messageStatusSupported()` and the DM's entry at
//      `enabled === true`, and is never a row this page knew as encrypted;
//  MS4 a plain row needs my own setting on (`messageStatusSetting ===
//      true`): the server's "off" broadcast is capped and not replayed;
//  MS5 a row with an outbox entry (sending, unsent, failed) shows nothing,
//      matched by the row's sender-made mid (encrypted path, from the
//      bridge's `messageMeta`, never the row id) or by nonce (server path);
//  MS6 the bridge is asked for a status only for an own encrypted DM row;
//  MS7 wiring: the mark reaches `MessageContainer` as
//      `status={statusMark()}`, once; `MessageStatus` is imported by file
//      path and mounted once with `encrypted={isEncrypted()}`.
//
// Run: node --test --conditions=browser \
//   components/app/interface/channels/text/messageStatusMark.scan.test.ts
// `MESSAGE_STATUS_MARK_TSX=<path>` scans another copy (named controls).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

import { statusOf } from "../../../../client/messageStatus.ts";

const FILE =
  process.env.MESSAGE_STATUS_MARK_TSX ||
  new URL("./Message.tsx", import.meta.url);
const SRC = readFileSync(FILE, "utf8");

function between(src: string, start: string, end: string): string {
  const a = src.indexOf(start);
  assert.ok(a >= 0, `missing: ${start}`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b >= 0, `missing end ${end} after ${start}`);
  return src.slice(a, b);
}

function count(src: string, needle: string): number {
  return src.split(needle).length - 1;
}

/** Code without comments, so prose never counts. */
function code(s: string): string {
  return s
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

const MESSAGE_FN = between(SRC, "export function Message(", "\n}\n");

const ME = "01HZZZZZZZZZZZZZZZZZZZZZME";
const PEER = "01HZZZZZZZZZZZZZZZZZZZPEER";
const CH = "01HZZZZZZZZZZZZZZZZZZZZZCH";
const id = (n: number) => `01J0000000000000000000${String(n).padStart(4, "0")}`;

/**
 * An encrypted row's id is the native store's message id; the outbox names
 * the send by its sender-made mid, which the row carries in `messageMeta`.
 */
const MID = "01J9MMMMMMMMMMMMMMMMMMMMID";

type Opts = {
  authorId?: string;
  self?: string;
  /** My `messageStatusSetting`; absent = `true`. */
  setting?: unknown;
  type?: string;
  noChannel?: boolean;
  system?: boolean;
  messageId?: string;
  nonce?: string;
  bridge?: boolean;
  encrypted?: boolean;
  wasEncrypted?: boolean;
  /** `wasEncryptedMessage` answers false even for an encrypted row. */
  noWasLayer?: boolean;
  /** The row's sender-made mid in the bridge's `messageMeta`. */
  rowMid?: string;
  native?: "sent" | "delivered" | "opened";
  supported?: boolean;
  entry?: unknown;
  outbox?: { idempotencyKey?: string; status: string; mid?: string }[];
};

/** The row's `statusState`, built from the real source with stubs. */
function run(o: Opts = {}) {
  const messageId = o.messageId ?? id(5);
  const asked: string[] = [];
  const props = {
    message: {
      id: messageId,
      authorId: "authorId" in o ? o.authorId : ME,
      systemMessage: o.system ? { type: "text" } : undefined,
      channelId: CH,
      channel: o.noChannel
        ? undefined
        : { id: CH, type: "type" in o ? o.type : "DirectMessage" },
      nonce: o.nonce,
    },
  };
  const statusMap = new Map<string, unknown>();
  statusMap.set(
    CH,
    "entry" in o
      ? o.entry
      : { enabled: true, deliveredTo: id(7), openedTo: id(6) },
  );
  const self = "self" in o ? o.self : ME;
  const clientObj = {
    user:
      self === undefined
        ? undefined
        : {
            id: self,
            messageStatusSetting: "setting" in o ? o.setting : true,
          },
    messageStatusSupported: () => o.supported ?? true,
    channelStatus: statusMap,
  };
  const e2ee =
    o.bridge === false
      ? undefined
      : {
          isEncryptedMessage: (x: string) => !!o.encrypted && x === messageId,
          wasEncryptedMessage: (x: string) =>
            !o.noWasLayer &&
            (!!o.encrypted || !!o.wasEncrypted) &&
            x === messageId,
          messageMeta: new Map(
            o.rowMid ? [[messageId, { direction: "out", mid: o.rowMid }]] : [],
          ),
          messageStatus: (x: string) => {
            asked.push(x);
            return () => o.native;
          },
        };
  const state = {
    draft: {
      getPendingMessages: (ch: string) => (ch === CH ? (o.outbox ?? []) : []),
    },
  };
  // Eager, as Solid's createMemo is: a memo runs once when it is created.
  const createMemo = (fn: () => unknown) => {
    const value = fn();
    return () => value;
  };

  const isEnc = between(MESSAGE_FN, "const isEncrypted = () =>", ";\n");
  const block = between(
    MESSAGE_FN,
    "const statusRow = () =>",
    "const statusMark =",
  );
  const fnSrc = stripTypeScriptTypes(
    "(function (props, client, e2ee, state, createMemo, statusOf) {\n" +
      `${isEnc};\n${block}\nreturn statusState;\n})`,
  );
  const build = new Function(`return ${fnSrc};`)() as (
    ...args: unknown[]
  ) => () => unknown;
  const statusState = build(
    props,
    () => clientObj,
    e2ee,
    state,
    createMemo,
    statusOf,
  );
  return { value: statusState(), asked };
}

// ---- MS1 --------------------------------------------------------------------

test("MS1: an own plain row in a 1:1 DM takes the partner's pointers", () => {
  assert.equal(run({ messageId: id(5) }).value, "opened");
  assert.equal(run({ messageId: id(7) }).value, "delivered");
  assert.equal(run({ messageId: id(8) }).value, "sent");
  // No bridge at all (web): the same.
  assert.equal(run({ messageId: id(7), bridge: false }).value, "delivered");
});

test("MS1: only my own row", () => {
  assert.equal(run({ authorId: PEER }).value, undefined);
  assert.equal(run({ authorId: undefined }).value, undefined);
  assert.equal(run({ authorId: undefined, self: undefined }).value, undefined);
  assert.equal(run({ self: undefined }).value, undefined);
  // The encrypted arm does not read my setting (the bridge does), so the
  // author check alone keeps a row with no author off it when signed out.
  for (const authorId of [PEER, undefined]) {
    assert.equal(
      run({ authorId, self: undefined, encrypted: true, native: "opened" })
        .value,
      undefined,
      `encrypted, author ${authorId}`,
    );
  }
});

test("MS1: only a 1:1 direct message, never group, server channel or saved notes", () => {
  const types = [
    "Group",
    "SavedMessages",
    "TextChannel",
    "VoiceChannel",
    "",
    undefined,
  ];
  for (const type of types) {
    assert.equal(run({ type }).value, undefined, `type ${type}`);
    assert.equal(
      run({ type, encrypted: true, native: "opened" }).value,
      undefined,
      `encrypted, type ${type}`,
    );
  }
  assert.equal(run({ noChannel: true }).value, undefined);
});

test("MS1: never a system message", () => {
  assert.equal(run({ system: true }).value, undefined);
  assert.equal(
    run({ system: true, encrypted: true, native: "opened" }).value,
    undefined,
  );
});

// ---- MS2 --------------------------------------------------------------------

test("MS2: an encrypted row never takes the plain pointers", () => {
  // Pointers say opened; no native status: no mark at all.
  assert.equal(run({ messageId: id(5), encrypted: true }).value, undefined);
  // Native wins over the pointers either way.
  for (const [n, native] of [
    [5, "sent"],
    [8, "opened"],
    [5, "delivered"],
  ] as const) {
    assert.equal(
      run({ messageId: id(n), encrypted: true, native }).value,
      native,
      `${native} at ${n}`,
    );
  }
  // The native mark does not hang on the plain gates: the bridge decides.
  assert.equal(
    run({
      encrypted: true,
      native: "delivered",
      supported: false,
      entry: undefined,
    }).value,
    "delivered",
  );
});

// The encrypted arm and the `wasEncryptedMessage` guard are two layers; each
// must hold alone. Here the bridge's `wasEncryptedMessage` answers false, so
// only the encrypted arm stands between the row and the plain pointers.
test("MS2: the encrypted arm holds on its own", () => {
  for (const native of [undefined, "sent", "delivered"] as const) {
    assert.equal(
      run({ messageId: id(5), encrypted: true, native, noWasLayer: true })
        .value,
      native,
      `native ${native}`,
    );
  }
});

// ---- MS3 --------------------------------------------------------------------

test("MS3: a plain row needs the feature and enabled === true", () => {
  assert.equal(run({ supported: false }).value, undefined);
  assert.equal(run({ entry: undefined }).value, undefined);
  for (const enabled of [false, "true", 1, undefined]) {
    assert.equal(
      run({ entry: { enabled, openedTo: id(9) } }).value,
      undefined,
      `enabled ${String(enabled)}`,
    );
  }
  // Enabled, but the partner has never reported (an older app): no mark,
  // not a "Sent" that never moves.
  assert.equal(run({ entry: { enabled: true } }).value, undefined);
  for (const p of [null, 0, 1, {}]) {
    assert.equal(
      run({ entry: { enabled: true, deliveredTo: p, openedTo: p } }).value,
      undefined,
      `pointer ${JSON.stringify(p)}`,
    );
  }
  // One pointer is enough; a newer row of mine is then "sent".
  assert.equal(
    run({ messageId: id(8), entry: { enabled: true, deliveredTo: id(7) } })
      .value,
    "sent",
  );
  assert.equal(
    run({ messageId: id(8), entry: { enabled: true, openedTo: id(6) } }).value,
    "sent",
  );
  assert.equal(
    run({ messageId: id(6), entry: { enabled: true, openedTo: id(6) } }).value,
    "opened",
  );
});

test("MS3: a row this page knew as encrypted gets no plain mark", () => {
  assert.equal(run({ wasEncrypted: true }).value, undefined);
});

// ---- MS4 --------------------------------------------------------------------

// The server's `enabled: false` broadcast is capped and never replayed, so
// a stale `enabled: true` entry may still sit in `channelStatus` after I
// turned the setting off: my own setting decides on this side too.
test("MS4: a plain row needs my own setting on", () => {
  assert.equal(run({ setting: false }).value, undefined);
  for (const setting of [undefined, "true", 1, null]) {
    assert.equal(
      run({ setting }).value,
      undefined,
      `setting ${String(setting)}`,
    );
  }
  assert.equal(run({ setting: true }).value, "opened");
});

// ---- MS5 --------------------------------------------------------------------

test("MS5: a pending or failed outbox entry hides the mark", () => {
  for (const status of ["sending", "unsent", "failed"]) {
    const byMid = [{ idempotencyKey: "K1", status, mid: MID }];
    assert.equal(
      run({ outbox: byMid, encrypted: true, native: "opened", rowMid: MID })
        .value,
      undefined,
      `encrypted by meta mid ${status}`,
    );
    const byNonce = [{ idempotencyKey: "K2", status }];
    assert.equal(
      run({ outbox: byNonce, nonce: "K2" }).value,
      undefined,
      `nonce ${status}`,
    );
    assert.equal(
      run({ outbox: byNonce, nonce: "K2", encrypted: true, native: "opened" })
        .value,
      undefined,
      `encrypted nonce ${status}`,
    );
  }
  // Unrelated entries do not hide it.
  const other = [
    { idempotencyKey: "K3", status: "failed", mid: id(9) },
    { idempotencyKey: "K4", status: "sending" },
  ];
  assert.equal(run({ outbox: other }).value, "opened");
  assert.equal(run({ outbox: other, nonce: "K9" }).value, "opened");
  assert.equal(
    run({ outbox: other, encrypted: true, native: "opened", rowMid: MID })
      .value,
    "opened",
  );
  // No mid on the row and none on an entry, no nonce on the row and none on
  // an entry: an undefined never matches an undefined.
  const bare = [{ status: "failed" }];
  assert.equal(
    run({ outbox: bare, encrypted: true, native: "opened" }).value,
    "opened",
  );
  assert.equal(run({ outbox: bare }).value, "opened");
});

// ---- MS6 --------------------------------------------------------------------

test("MS6: the bridge is asked only for an own encrypted DM row", () => {
  assert.deepEqual(run({ encrypted: true, native: "sent" }).asked, [id(5)]);
  assert.deepEqual(run({}).asked, []);
  assert.deepEqual(run({ encrypted: true, authorId: PEER }).asked, []);
  assert.deepEqual(run({ encrypted: true, type: "Group" }).asked, []);
  assert.deepEqual(run({ encrypted: true, system: true }).asked, []);
});

// ---- MS7 --------------------------------------------------------------------

test("MS7: the mark is wired once, by file path, with the row's encrypted flag", () => {
  const fn = code(MESSAGE_FN);
  assert.equal(count(fn, "status={statusMark()}"), 1);
  const container = between(fn, "<MessageContainer", "header={");
  assert.ok(
    container.includes("status={statusMark()}"),
    "not on MessageContainer",
  );
  assert.equal(count(code(SRC), "<MessageStatus"), 1);
  assert.match(
    between(fn, "const statusMark =", "\n  });\n").replace(/\s+/g, " "),
    /const mark = statusState\(\); return mark \? \( <MessageStatus state=\{mark\} encrypted=\{isEncrypted\(\)\} \/> \) : undefined;/,
  );
  assert.match(
    SRC,
    /\nimport \{ MessageStatus \} from "@revolt\/ui\/components\/features\/messaging\/elements\/MessageStatus";\n/,
  );
  // Only the status block reads the plain pointers and the bridge status.
  assert.equal(count(fn, "statusOf("), 1);
  assert.equal(count(fn, "channelStatus.get("), 1);
  assert.equal(count(fn, ".messageStatus("), 1);
});
