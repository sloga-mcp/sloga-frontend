// The removals of the "People and seats" part, run with the real Solid and an
// owner's logic that answers when the test says so. From packages/client:
//   node --conditions=browser --test \
//     components/app/interface/settings/server/protected/removals.test.ts
//
// Every rule also runs on known-bad copies of the file.
import assert from "node:assert/strict";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

import { createRoot, createSignal } from "solid-js";

import type { ServerRemovalsOwed } from "../../../../../client/protectedServerTypes";

import { broken, read } from "./controls.testing.ts";
import type { createRemovals } from "./removals.ts";

type Make = typeof createRemovals;

const SOURCE = read("./removals.ts", import.meta.url);
/** The file as it is, or a changed copy, over the same Solid. */
async function open(source: string): Promise<Make> {
  const js = stripTypeScriptTypes(source)
    .replace(/"solid-js"/, JSON.stringify(import.meta.resolve("solid-js")))
    .replace(
      /"\.\/protectedServerPeople\.ts"/,
      JSON.stringify(
        new URL("./protectedServerPeople.ts", import.meta.url).href,
      ),
    );
  const mod = await import(`data:text/javascript,${encodeURIComponent(js)}`);
  return (mod as { createRemovals: Make }).createRemovals;
}

const settled = () => new Promise((done) => setTimeout(done, 0));

/** The page with channels c1 and c2, whose lists name ann, bob and odd. */
function world(make: Make) {
  const [owed, setOwed] = createSignal<ServerRemovalsOwed>({
    channels: [],
    unread: [],
  });
  const [lists, setLists] = createSignal<Record<string, string[] | null>>({
    c1: ["owner", "ann", "bob", "odd"],
    c2: ["owner", "ann"],
  });
  const [heard, setHeard] = createSignal(false);
  const rounds: {
    channelIds?: readonly string[];
    removed?: readonly string[];
    end: (left: { channelId: string; why: "busy" | "still_listed" }[]) => void;
    fail: () => void;
  }[] = [];
  let reads = 0;
  const owner = {
    readRemovals: () => void reads++,
    removalsOwed: () => owed(),
    settleRemovals: (
      _serverId: string,
      channelIds?: readonly string[],
      removed?: readonly string[],
    ) =>
      new Promise<never>((end, fail) =>
        rounds.push({
          channelIds,
          removed,
          end: end as never,
          fail: () => fail(new Error("no")),
        }),
      ),
  };
  const removals = make({
    serverId: () => "S",
    owner: () => owner as never,
    channelIds: () => ["c1", "c2"],
    checked: (id) => lists()[id] ?? null,
    heard,
    settled: () => undefined,
  });
  return {
    removals,
    rounds,
    setOwed,
    setLists,
    setHeard,
    reads: () => reads,
  };
}
type World = ReturnType<typeof world>;

function rule(
  name: string,
  check: (w: World) => Promise<void>,
  controls: readonly [what: string, from: string, to: string][],
) {
  const run = (make: Make) =>
    new Promise<void>((done, fail) =>
      createRoot((dispose) => {
        const w = world(make);
        // Effects run once the root is made
        void settled()
          .then(() => check(w))
          .then(done, fail)
          .finally(dispose);
      }),
    );
  test(name, async () => run(await open(SOURCE)));
  for (const [what, from, to] of controls) {
    test(`Control: ${name}: ${what}`, async (t) => {
      await run(await open(SOURCE));
      let failed: unknown = null;
      try {
        await run(await open(broken(SOURCE, from, to)));
      } catch (error) {
        failed = error;
      }
      assert.ok(failed instanceof assert.AssertionError, "the check passed");
      t.diagnostic(`failed as it should: ${failed.message.split("\n")[0]}`);
    });
  }
}

rule(
  "a removal names the person to the logic, trying again names nobody",
  async ({ removals, rounds, setOwed }) => {
    void removals.kicked("ann", "Ann", ["c1", "c2"]);
    await settled();
    assert.deepEqual(rounds[0]?.removed, ["ann"]);
    assert.deepEqual(rounds[0].channelIds, ["c1", "c2"]);
    rounds[0].end([]);
    await settled();
    setOwed({
      channels: [
        { channelId: "c1", userIds: ["ann", "bob"], byDialog: ["odd"] },
      ],
      unread: [],
    });
    void removals.again();
    await settled();
    assert.equal(rounds[1]?.removed, undefined);
    assert.deepEqual(rounds[1].channelIds, ["c1"]);
  },
  [
    [
      "the person is not named",
      "removed === undefined ? undefined : [removed],",
      "undefined,",
    ],
  ],
);

rule(
  "a second removal waits for the first round and is not dropped",
  async ({ removals, rounds }) => {
    void removals.kicked("ann", "Ann", ["c1"]);
    void removals.kicked("bob", "Bob", ["c1"]);
    await settled();
    assert.equal(rounds.length, 1, "one round at a time");
    rounds[0].end([]);
    await settled();
    assert.equal(rounds.length, 2);
    assert.deepEqual(rounds[1].removed, ["bob"]);
    assert.equal(removals.settling(), true);
    // A round that breaks doesn't hold up the next one
    void removals.kicked("odd", "Odd", ["c1"]);
    rounds[1].fail();
    await settled();
    assert.deepEqual(rounds[2]?.removed, ["odd"]);
    rounds[2].end([]);
    await settled();
    assert.equal(removals.settling(), false);
  },
  [
    [
      "both run at once",
      "const round = before.then(async () => {",
      "const round = Promise.resolve().then(async () => {",
    ],
    [
      "the second one is dropped",
      "    setRounds((n) => n + 1);\n",
      "    if (settling()) return before as Promise<void>;\n    setRounds((n) => n + 1);\n",
    ],
  ],
);

rule(
  "nobody is asked to approve what a running round may still do",
  async ({ removals, rounds, setLists }) => {
    void removals.kicked("ann", "Ann", ["c1", "c2"]);
    await settled();
    assert.deepEqual(removals.asks(), []);
    setLists({ c1: ["owner", "ann"], c2: ["owner"] });
    rounds[0].end([{ channelId: "c1", why: "still_listed" }]);
    await settled();
    assert.deepEqual(removals.asks(), [{ userId: "ann", channelIds: ["c1"] }]);
    assert.equal(removals.why().get("c1"), "still_listed");
    assert.equal(removals.why().get("c2"), undefined);
  },
  [
    [
      "the box is there at once",
      "asks: () => (settling() ? [] : owed().asks),",
      "asks: () => owed().asks,",
    ],
    [
      "the reason is lost",
      "for (const l of left ?? []) next.set(l.channelId, l.why);",
      "",
    ],
  ],
);

rule(
  "a person is called off the channels only when no list here names them",
  async ({ removals, rounds, setLists }) => {
    void removals.kicked("ann", "Ann", ["c1"]);
    // c2 names them too, though the removal didn't know
    assert.deepEqual(removals.gone(), { name: "Ann", still: ["c1", "c2"] });
    await settled();
    // The answer says done; the lists held here don't
    rounds[0].end([]);
    await settled();
    assert.deepEqual(removals.gone()?.still, ["c1", "c2"]);
    setLists({ c1: null, c2: ["owner"] });
    assert.deepEqual(removals.gone()?.still, ["c1"], "not read is not gone");
    setLists({ c1: ["owner"], c2: null });
    assert.deepEqual(removals.gone()?.still, [], "they had no seat in c2");
    removals.forgetGone();
    assert.equal(removals.gone(), null);
  },
  [
    [
      "only the channels of the removal are looked at",
      "            port.channelIds(),\n",
      "            [],\n",
    ],
  ],
);

rule(
  "'Take them off' is over once nobody of them is owed, and can be pressed again",
  async ({ removals, setOwed }) => {
    const asks = (...byDialog: string[]) =>
      setOwed({
        channels: [{ channelId: "c1", userIds: [], byDialog }],
        unread: [],
      });
    asks("odd");
    removals.choose();
    assert.equal(removals.chosen(), true);
    asks("odd", "bob");
    assert.deepEqual(
      removals.takeOff(),
      [{ userId: "odd", channelIds: ["c1"] }],
      "nobody who came later",
    );
    asks("bob");
    await settled();
    assert.equal(removals.chosen(), false);
    removals.choose();
    assert.deepEqual(removals.takeOff(), [
      { userId: "bob", channelIds: ["c1"] },
    ]);
  },
  [
    [
      "it stays pressed",
      "if (chosen() !== null && takeOff().length === 0) setChosen(null);",
      "",
    ],
  ],
);

rule(
  "read when the page opens and once more when the server was heard",
  async ({ setHeard, setOwed, reads }) => {
    assert.equal(reads(), 1);
    setHeard(true);
    await settled();
    assert.equal(reads(), 2);
    // What it reads changes what is owed: that must not ask again
    setOwed({ channels: [], unread: ["c1"] });
    setHeard(true);
    await settled();
    assert.equal(reads(), 2);
  },
  [
    [
      "never again",
      "on([() => port.owner(), heard], ([owner]) =>",
      "on([() => port.owner()], ([owner]) =>",
    ],
  ],
);
