// The outbox row menu (DraftMessageContextMenu.tsx). Retry asks the file
// policy what the composer asks: the channel stream probe and the encrypted
// send limit go in, and a refusal reads in the composer's words. Delete on a
// message with large encrypted files discards them through the outbox.
// The menu needs Solid and the client context, so its functions are run
// from the source over stand-ins, with the real policy.
//
// Run: node --test --conditions=browser \
//   components/app/menus/draftMessageContextMenu.retry.test.ts
// Declared test count: 4.
// Named control: DRAFT_MENU_TSX (another DraftMessageContextMenu.tsx, absolute).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

import {
  canAttach,
  protectedSendSizeRefusal,
} from "../../client/protectedAttachmentPolicy.ts";
import {
  E2EE_CHUNKED_THRESHOLD,
  LEGACY_ONE_SHOT,
} from "../../common/lib/e2eeSizes.ts";

const MENU = readFileSync(
  process.env.DRAFT_MENU_TSX ||
    new URL("./DraftMessageContextMenu.tsx", import.meta.url),
  "utf8",
);

/** Index just past the brace closing the one at `open` */
function closeOf(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      i = src.indexOf("\n", i);
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i = src.indexOf("*/", i + 2) + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < src.length && src[i] !== c; i++) {
        if (src[i] === "\\") i++;
      }
      continue;
    }
    if (c === "{") depth++;
    if (c === "}" && --depth === 0) return i + 1;
  }
  assert.fail("unbalanced braces");
}

/** A function from its header to its closing brace, past its parameters */
function fn(header: string): string {
  const at = MENU.indexOf(header);
  assert.ok(at >= 0, `missing ${header}`);
  assert.equal(MENU.indexOf(header, at + 1), -1, `twice: ${header}`);
  let depth = 0;
  let i = MENU.indexOf("(", at);
  for (; i < MENU.length; i++) {
    if (MENU[i] === "(") depth++;
    if (MENU[i] === ")" && --depth === 0) break;
  }
  return MENU.slice(at, closeOf(MENU, MENU.indexOf("{", i)));
}

/** The menu's functions over stand-ins; returns them and what they did */
function menuOver(env: {
  probe?: () => unknown;
  limit?: number;
  flag?: object;
  sizes?: number[];
  draft?: Record<string, unknown>;
  discard?: () => Promise<void>;
}) {
  const log: string[] = [];
  const modals: string[] = [];
  const asked: Record<string, unknown>[] = [];
  const sizes = env.sizes ?? [1];
  const e2ee: Record<string, unknown> = {
    protectedFlag: () => env.flag ?? { attachments: true },
    protectedAttachmentsAvailable: async () => true,
  };
  if (env.probe) e2ee.channelStreamsAvailable = env.probe;

  const deps: Record<string, unknown> = {
    canAttach: (input: Record<string, unknown>) => {
      asked.push(input);
      return canAttach(input as never);
    },
    protectedSendSizeRefusal,
    E2EE_CHUNKED_THRESHOLD,
    LEGACY_ONE_SHOT,
    encryptedLimit: () => env.limit ?? 20_000_000,
    humanFileSize: (n: number) => `${n}B`,
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((all, part, i) => all + values[i - 1] + part),
    attachRefusalCopy: (r: { reason: string }) => `refused:${r.reason}`,
    noticeCopy: (kind: string) => `notice:${kind}`,
    storageReadingsOf: () => ({ fresh: () => null }),
    largeIdsOf: (ids: unknown) =>
      Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [],
    protectedShield: () => ({ state: "protected" }),
    client: () => ({ isProtectedFlagStripped: () => false }),
    e2ee,
    openModal: (m: { error: Error }) => modals.push(m.error.message),
    E2EESendError: class {},
    props: {
      draft: { idempotencyKey: "k", status: "failed", ...env.draft },
      channel: { id: "P", havePermission: () => true },
    },
    state: {
      draft: {
        filesToUpload: () => sizes.map((_, i) => String(i)),
        getFile: (id: string) => ({ file: { size: sizes[Number(id)] } }),
        isUploading: () => false,
        retrySend: (...args: unknown[]) => log.push(`retry ${args[2]}`),
        cancelSend: (_channel: unknown, key: string) =>
          log.push(`cancel ${key}`),
        discardUpload: (mid: string) => {
          log.push(`discard ${mid}`);
          return env.discard ? env.discard() : Promise.resolve();
        },
      },
    },
  };
  const js = stripTypeScriptTypes(
    [
      fn("async function uploadRefusal("),
      fn("async function channelStreamsAvailable("),
      fn("function refusalText("),
      fn("function retrySend("),
      fn("function sendAgain("),
      fn("function deleteMessage("),
      MENU.slice(
        MENU.indexOf("const uploading = () =>"),
        MENU.indexOf("\n\n  return ("),
      ),
    ].join("\n"),
    { mode: "strip" },
  );
  const menu = new Function(
    ...Object.keys(deps),
    `${js}\nreturn { retrySend, deleteMessage };`,
  )(...Object.values(deps)) as { retrySend(): void; deleteMessage(): void };
  return { menu, log, modals, asked };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

test("Retry passes the encrypted limit and the probe's answer, as the composer", async () => {
  for (const [probe, expected] of [
    [undefined, false],
    [async () => true, true],
    [() => true, true],
    [async () => "true", false],
    [async () => 1, false],
    [
      async () => {
        throw new Error("x");
      },
      false,
    ],
    [
      () => {
        throw new Error("x");
      },
      false,
    ],
  ] as const) {
    const { menu, log, asked } = menuOver({
      probe: probe as (() => unknown) | undefined,
      limit: 123_456_789,
    });
    menu.retrySend();
    await settled();
    assert.equal(asked.length, 1);
    assert.equal(asked[0].channelStreams, expected, String(probe));
    assert.equal(asked[0].encryptedLimit, 123_456_789);
    assert.deepEqual(log, ["retry k"]);
  }
});

test("Retry's limit moves the ceiling the policy answers with", async () => {
  const flag = {
    attachments: true,
    attachmentStreamedMaxSize: 1_000_000_000,
  };
  const big = 500_000_000;
  // Probe yes, a known limit above the threshold: the file may go
  const raised = menuOver({
    probe: async () => true,
    limit: 2_000_000_000,
    flag,
    sizes: [big],
  });
  raised.menu.retrySend();
  await settled();
  assert.deepEqual(raised.modals, []);
  assert.deepEqual(raised.log, ["retry k"]);
  // The fallback limit: the ceiling stays and the file is refused
  const kept = menuOver({
    probe: async () => true,
    limit: 20_000_000,
    flag,
    sizes: [big],
  });
  kept.menu.retrySend();
  await settled();
  assert.deepEqual(kept.modals, ["refused:too_big"]);
  assert.deepEqual(kept.log, []);
});

test("Retry's refusal of a mid-band file names the band, as the composer", async () => {
  const { menu, modals, log } = menuOver({
    probe: async () => true,
    limit: 2_000_000_000,
    flag: { attachments: true, attachmentStreamedMaxSize: 1_000_000_000 },
    sizes: [30_000_000],
  });
  menu.retrySend();
  await settled();
  assert.deepEqual(modals, [
    `Files larger than ${LEGACY_ONE_SHOT}B and up to ${E2EE_CHUNKED_THRESHOLD}B can't be sent in this channel.`,
  ]);
  assert.deepEqual(log, []);
});

test("Delete discards a message with large files; others are cancelled", async () => {
  const id = "01J00000000000000000000000";
  for (const [draft, expected] of [
    [{ status: "paused", mid: "m" }, "discard m"],
    [{ status: "uploading", mid: "m" }, "discard m"],
    [{ status: "failed", mid: "m", largeLocalIds: [null, id] }, "discard m"],
    [{ status: "failed", mid: "m", largeLocalIds: [null] }, "cancel k"],
    [{ status: "failed", mid: "m" }, "cancel k"],
    [{ status: "unsent" }, "cancel k"],
  ] as const) {
    const { menu, log } = menuOver({ draft });
    menu.deleteMessage();
    await settled();
    assert.deepEqual(log, [expected], JSON.stringify(draft));
  }
  // A file the engine could not drop: the message stays, and it says so
  const { menu, log, modals } = menuOver({
    draft: { status: "paused", mid: "m" },
    discard: () => Promise.reject(new Error("busy")),
  });
  menu.deleteMessage();
  await settled();
  assert.deepEqual(log, ["discard m"]);
  assert.deepEqual(modals, ["This upload couldn't be discarded. Try again."]);
});
