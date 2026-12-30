/**
 * A text channel of a server Sloga closed: its lists come back empty and one
 * message is not found, for good. Run from packages/client:
 *
 *   node --conditions=browser --test \
 *     components/app/interface/channels/text/closedServer.test.ts
 *
 * The jump to a message is cut out of `Messages.tsx` and run; the rest is
 * read. Each rule also runs on known-bad copies.
 */
import assert from "node:assert/strict";
import { stripTypeScriptTypes } from "node:module";

import {
  read,
  rule,
} from "../../settings/server/protected/controls.testing.ts";

const file = (path: string) => read(path, import.meta.url);
const LIST = file("./Messages.tsx");
const START = file(
  "../../../../ui/components/features/messaging/elements/ConversationStart.tsx",
);
const CHANNEL = file(
  "../../../../../src/interface/channels/text/TextChannel.tsx",
);
const ACTIONS = file("../../../menus/useActionRefusal.ts");
const code = (text: string) => text.replace(/\s+/g, " ");

/** The function's text, up to the brace that ends it at its own indent. */
function functionText(source: string, header: string): string {
  const from = source.indexOf(header);
  assert.ok(from >= 0, header);
  const end = source.indexOf("\n  }\n", from);
  return source.slice(from, end + 4);
}

interface Row {
  id: string;
}

/** Jumps to `m5` with `page` as the server's answer; what the list did. */
async function jump(source: string, page: Row[] | Error, loaded: Row[] = []) {
  const js = stripTypeScriptTypes(
    functionText(source, "async function caseJumpToMessage("),
  );
  let rows = loaded;
  const did = {
    start: undefined as boolean | undefined,
    end: undefined as boolean | undefined,
    fetching: undefined as string | undefined,
    failed: false,
    asked: 0,
    shown: [] as string[],
    thrown: [] as string[],
    rows: 0,
  };
  // One element for each row, after the start card when that is shown
  const elements = () => [
    ...(did.start ? ["start"] : []),
    ...rows.map((r) => r.id),
  ];
  const element = (i: number) => {
    const name = elements()[i];
    return name === undefined
      ? undefined
      : { scrollIntoView: () => did.shown.push(name) };
  };
  const children = new Proxy(
    {},
    {
      get: (_, key) =>
        key === "item"
          ? (i: number) => element(i) ?? null
          : element(Number(String(key))),
    },
  );
  const scope = {
    messages: () => rows,
    messagesWithTail: () => rows.map((message) => ({ t: 0, message })),
    atStart: () => did.start === true,
    listRef: { children },
    preempt: () => undefined,
    setFetching: (what?: string) => void (did.fetching = what),
    newPreempted: () => () => false,
    props: {
      channel: {
        fetchMessagesWithUsers: async () => {
          did.asked += 1;
          if (page instanceof Error) throw page;
          return { messages: page };
        },
      },
    },
    FETCH_LIMIT: 50,
    ownRows: (m: Row[]) => m,
    setStart: (v: boolean) => void (did.start = v),
    setEnd: (v: boolean) => void (did.end = v),
    setMessagesSafely: (m: Row[]) => void (rows = m),
    listWindow: () => ({
      setTimeout: (f: () => void) => {
        try {
          f();
        } catch (error) {
          did.thrown.push(String(error));
        }
      },
    }),
    setFailure: (v: boolean) => void (did.failed = v),
  };
  const make = new Function(
    ...Object.keys(scope),
    `${js}\nreturn caseJumpToMessage;`,
  ) as (...a: unknown[]) => (id: string) => Promise<void>;
  await make(...Object.values(scope))("m5");
  did.rows = rows.length;
  return did;
}

rule(
  "a jump into a list that came back empty ends quietly, and is not tried again",
  LIST,
  async (source) => ({
    empty: await jump(source, []),
    gone: await jump(source, [{ id: "m7" }, { id: "m3" }]),
    there: await jump(source, [{ id: "m5" }, { id: "m3" }]),
    loaded: await jump(source, [], [{ id: "m5" }]),
    refused: await jump(source, new Error("404")),
  }),
  ({ empty, gone, there, loaded, refused }) => {
    for (const [name, did] of Object.entries({ empty, gone, there })) {
      assert.deepEqual(did.thrown, [], name);
      assert.equal(did.asked, 1, name);
      assert.equal(did.fetching, undefined, `${name}: still loading`);
      assert.equal(did.failed, false, name);
    }
    // Both ends are shown, so nothing asks for older or newer ones
    assert.deepEqual([empty.start, empty.end, empty.rows], [true, true, 0]);
    // As before where there are messages: somewhere in between
    for (const did of [gone, there]) {
      assert.deepEqual([did.start, did.end, did.rows], [false, false, 2]);
    }
    assert.deepEqual(gone.shown, []);
    assert.deepEqual(there.shown, ["m5"]);
    // What is loaded already is not asked for
    assert.deepEqual([loaded.asked, loaded.shown], [0, ["m5"]]);
    assert.deepEqual([refused.asked, refused.fetching], [1, undefined]);
    assert.equal(refused.failed, true);
  },
  [
    [
      "an empty list seems to go on both ways",
      "      setStart(empty);\n      setEnd(empty);\n",
      "      setStart(false);\n      setEnd(false);\n",
    ],
    [
      "a missing row stops the jump half way",
      "      if (index === -1) return;\n\n      listRef?.children[index + (atStart() ? 1 : 0)]?.scrollIntoView({",
      "      (listRef!.children as unknown as Element[])[index].scrollIntoView({",
    ],
  ],
);

rule(
  "the first load around a message that finds nothing knows both ends",
  LIST,
  (source) => code(functionText(source, "async function caseInitialLoad(")),
  (text) => {
    assert.ok(
      text.includes(
        'if (typeof nearby === "string") { // Nothing around it means nothing at all: both ends are here ' +
          "const empty = messages.length === 0; setStart(empty); setEnd(",
      ),
    );
    assert.ok(text.includes("empty || messages.findIndex("));
  },
  [
    [
      "only the end is known",
      "        setStart(empty);\n        setEnd(",
      "        setEnd(",
    ],
  ],
);

rule(
  "a closed server's channel is never at the start of a conversation",
  LIST,
  code,
  (text) => {
    assert.ok(
      text.includes(
        'const serverOver = () => readingEnded( serverSnapshotsOf(client())?.reader.snapshotOf( props.channel.serverId ?? "", ), );',
      ),
    );
    assert.ok(
      text.includes(
        "<Show when={atStart()}> <ConversationStart channel={props.channel} over={serverOver()} /> </Show>",
      ),
    );
  },
  [["the list doesn't say it", "                  over={serverOver()}\n", ""]],
);

rule(
  "over a closed server's channel nobody is said to read its messages",
  LIST,
  code,
  (text) => {
    assert.ok(
      text.includes(
        "<ProtectedStaffOwnerNotice channel={props.channel} protected={protectedTranscript() && !serverOver()} />",
      ),
    );
  },
  [
    [
      "the owner still seems to",
      "protected={protectedTranscript() && !serverOver()}",
      "protected={protectedTranscript()}",
    ],
  ],
);

rule(
  "the start card keeps the channel's name and leaves the sentence out",
  START,
  code,
  (text) => {
    const over = text.indexOf("<Show when={!props.over}>");
    assert.ok(over > text.indexOf('<Text class="headline"'));
    const sentence = text.indexOf("This is the start of your conversation.");
    assert.ok(over >= 0 && sentence > over);
    assert.ok(text.indexOf("</Show>", sentence) < text.indexOf("</Base>"));
  },
  [["the sentence always stands", "when={!props.over}", "when={true}"]],
);

rule(
  "no way back to unread messages is offered in a closed server",
  CHANNEL,
  code,
  (text) => {
    assert.ok(
      text.includes(
        'return readingEnded( serverSnapshotsOf(client())?.reader.snapshotOf(channel?.serverId ?? ""), );',
      ),
    );
    assert.ok(
      text.includes("lastId={() => (serverOver() ? undefined : lastId())}"),
    );
    // Still marked as read once, when the end is on screen
    assert.ok(text.includes("() => props.channel.unread && atEnd(),"));
  },
  [
    [
      "the bar stays",
      "lastId={() => (serverOver() ? undefined : lastId())}",
      "lastId={lastId}",
    ],
  ],
);

rule(
  "a refused reaction or pin says what became of the messages",
  ACTIONS,
  code,
  (text) => {
    assert.ok(
      text.includes("serverStateKey(snapshot), snapshot?.messages, );"),
    );
  },
  [["the field is left out", "      snapshot?.messages,\n", ""]],
);
