// The parts of the "Protected server" page.
//   node --conditions=browser --test \
//     components/app/interface/settings/server/protected/protectedServerView.test.ts
import assert from "node:assert/strict";

import { load, read, rule } from "./controls.testing.ts";
import type * as View from "./protectedServerView.ts";

type M = typeof View;
const source = read("./protectedServerView.ts", import.meta.url);
const open = (text: string) => load<M>(text);

rule(
  "an ordinary server has no such page",
  source,
  open,
  (m) => {
    assert.equal(m.serverPageShown({ protectedMode: true }), true);
    for (const mode of [false, undefined, null, "true", 1]) {
      assert.equal(m.serverPageShown({ protectedMode: mode }), false);
    }
  },
  [
    [
      "anything but false shows it",
      "server.protectedMode === true",
      "server.protectedMode !== false",
    ],
  ],
);

const nothing = { state: null, unknown_state: false, slot_cap: null } as const;
rule(
  "seats, devices, size and deleting are the owner's",
  source,
  open,
  (m) => {
    const of = (owner: boolean, able: boolean, snapshot?: object) =>
      m.serverPageParts({ owner, able, snapshot: snapshot as never });
    assert.deepEqual(of(false, false, nothing), {
      manage: false,
      cannotManage: false,
      chooseSize: false,
      remove: false,
    });
    assert.deepEqual(of(true, false, { ...nothing, state: "active" }), {
      manage: true,
      cannotManage: true,
      chooseSize: false,
      remove: true,
    });
    // In a server Sloga closed nothing is left to manage, only to delete
    for (const able of [true, false]) {
      assert.deepEqual(of(true, able, { ...nothing, state: "terminated" }), {
        manage: false,
        cannotManage: false,
        chooseSize: false,
        remove: true,
      });
    }
    // People can be taken off in every other one that stopped
    for (const state of ["grace", "frozen", "expired", "ending"]) {
      assert.equal(of(true, true, { ...nothing, state }).manage, true, state);
    }
    assert.equal(of(true, true, nothing).chooseSize, true);
    // Not answered, and a state this app can't read, are not "no size yet"
    assert.equal(of(true, true).chooseSize, false);
    assert.equal(
      of(true, true, { ...nothing, unknown_state: true }).chooseSize,
      false,
    );
  },
  [
    [
      "everybody gets the owner's part",
      "const manage = i.owner && ",
      "const manage = ",
    ],
    [
      "a closed server still has seats to give and take",
      ' && s?.state !== "terminated";',
      ";",
    ],
    ["an unknown state offers a new size", "      !s.unknown_state &&\n", ""],
  ],
);

rule(
  "an old or failed answer is said, never an endless wait",
  source,
  open,
  (m) => {
    const of = (
      snapshot: object | undefined,
      fresh: boolean,
      problem?: "failed",
    ) => m.answerLine({ snapshot, fresh, problem });
    assert.equal(of(undefined, false), "loading");
    assert.equal(of(undefined, false, "failed"), "not_read");
    assert.equal(of({}, false), "not_read");
    assert.equal(of({}, true, "failed"), "not_read");
    assert.equal(of({}, true), null);
  },
  [
    [
      "a failed first read waits for ever",
      '  if (i.problem !== undefined) return "not_read";\n',
      "",
    ],
    [
      "an old answer reads as a good one",
      'return i.fresh ? null : "not_read";',
      "return null;",
    ],
  ],
);

rule(
  "storage is asked in a channel this person has a seat in",
  source,
  open,
  (m) => {
    const channels = new Map([
      ["a", { self_seated: false }],
      ["b", { self_seated: true }],
    ]);
    assert.equal(m.storageChannel({ channels } as never), "b");
    channels.delete("b");
    assert.equal(m.storageChannel({ channels } as never), null);
    assert.equal(m.storageChannel(undefined), null);
  },
  [
    [
      "the first channel, seated or not",
      "if (channel.self_seated) return id;",
      "if (channel) return id;",
    ],
  ],
);
