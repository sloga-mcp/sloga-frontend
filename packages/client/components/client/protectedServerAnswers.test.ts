// The fakes of the server's answers about Protected servers against the
// backend's source, run with Node's built-in runner from packages/client:
//   node --conditions=browser --test components/client/protectedServerAnswers.test.ts
// The comparison needs SLOGA_BACKEND_DIR, a checkout of the backend.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  AT,
  BACKEND,
  LEFT_OUT,
  channelAnswer,
  checkAnswer,
  checkState,
  ordinaryAnswer,
  refusalAnswer,
  seatsAnswer,
  stateAnswer,
} from "./protectedServerAnswers.testing.ts";
import { parseSnapshot } from "./protectedServers.ts";
import { PROTECTED_SERVER_GRANT_STATES } from "./protectedServerTypes.ts";

const STATE = "ResponseProtectedServerState";

/** The fields of one `pub struct`, as the fixture writes them. */
function structIn(source: string, name: string): Record<string, string> {
  const at = source.indexOf(`pub struct ${name} {`);
  assert.ok(at >= 0, `${name} is not in the source`);
  const fields: Record<string, string> = {};
  let skipped = false;
  for (const line of source
    .slice(at, source.indexOf("\n    }", at))
    .split("\n")) {
    skipped ||= line.includes("skip_serializing_if");
    const field = /^\s*pub (\w+): (.+),$/.exec(line);
    if (field === null) continue;
    fields[field[1]] = field[2] + (skipped ? LEFT_OUT : "");
    skipped = false;
  }
  return fields;
}

const STATUS: Record<string, number> = {
  BadRequest: 400,
  Forbidden: 403,
  NotFound: 404,
  Conflict: 409,
  TooManyRequests: 429,
  InternalServerError: 500,
};

const statusIn = (source: string, type: string): number | undefined =>
  STATUS[
    new RegExp(
      `ErrorType::${type}(?: \\{[^}]*\\})?\\s*=>\\s*Status::(\\w+)`,
    ).exec(source)?.[1] ?? ""
  ];

/** Fails where the fixture says something else than these sources. */
function compare(source: string): void {
  for (const [name, fields] of Object.entries(BACKEND.structs)) {
    const real = structIn(source, name);
    // In the server's order too
    assert.deepEqual(Object.entries(real), Object.entries(fields), name);
  }
  for (const [type, status] of Object.entries(BACKEND.errors)) {
    assert.equal(statusIn(source, type), status, type);
  }
}

test("the answers are those of the backend's source", (t) => {
  const dir = process.env.SLOGA_BACKEND_DIR;
  if (!dir) {
    t.skip("not compared with the backend: set SLOGA_BACKEND_DIR");
    return;
  }
  const read = (file: string) => {
    const path = join(dir, file);
    assert.ok(existsSync(path), `SLOGA_BACKEND_DIR is no backend: ${path}`);
    return readFileSync(path, "utf8").replaceAll("\r\n", "\n");
  };
  const source = BACKEND.sources.map(read).join("\n");
  compare(source);
  for (const [file, texts] of Object.entries(BACKEND.texts)) {
    for (const text of texts) {
      assert.ok(read(file).includes(`invalid("${text}")`), text);
    }
  }
  // Control: a field more, one that is always sent, and another status
  for (const [from, to] of [
    [
      "pub self_seated: bool,",
      "pub self_seated: bool,\n        pub extra: bool,",
    ],
    ["pub expires_at: Timestamp,", "pub expires_at: Option<Timestamp>,"],
    [
      "ErrorType::NotOwner => Status::Forbidden",
      "ErrorType::NotOwner => Status::BadRequest",
    ],
  ]) {
    assert.ok(source.includes(from), from);
    assert.throws(() => compare(source.replaceAll(from, () => to)), from);
  }
});

test("the app goes by the server's own words for a list that came too late", () => {
  const owner = readFileSync(
    new URL("./protectedTextOwner.ts", import.meta.url),
    "utf8",
  );
  const [late, leafless] = Object.values(BACKEND.texts)[0];
  assert.ok(late.includes("stored version"));
  assert.ok(owner.includes('body.error.includes("stored version")'));
  assert.ok(owner.includes(`const NO_LEAF_REFUSAL = "${leafless}";`));
});

test("a fake the server could never send is refused", () => {
  const seated = stateAnswer("S", [channelAnswer("A")]);
  checkState(seated);
  const one = (over: object) => ({
    ...seated,
    channels: [{ ...channelAnswer("A"), ...over }],
  });
  for (const wrong of [
    { ...seated, seats: 1 },
    { ...seated, mode: "ordinary" },
    { ...seated, slot_cap: null },
    { ...seated, unreadable_channels: [] },
    { ...seated, self_seated: false },
    { ...seated, channels: undefined },
    { ...seated, slots_used: undefined },
    { ...seated, state: undefined },
    { ...seated, slot_cap: 0 },
    { ...seated, device_cap: undefined },
    { ...seated, messages: "deleted" },
    { ...seated, state: "ending", messages: "deleting" },
    one({ signer_lost: null }),
    one({ epoch: undefined }),
    one({ self_seated: false }),
    one({ pending_removals: undefined }),
    one({ pending_removals: [{ user_id: "U", created_at: "" }] }),
  ]) {
    assert.throws(() => checkState(wrong), JSON.stringify(wrong));
  }
  assert.throws(() => checkAnswer(STATE, null));
  assert.throws(() => seatsAnswer({ as_of_epoch: 3, as_of_group_id: "G" }));
  assert.throws(() => refusalAnswer("SeatListConflict"));
  assert.equal(refusalAnswer("NotOwner").status, 403);
});

test("every answer the server gives about a server is read as one", () => {
  const read = (body: unknown) => {
    const s = parseSnapshot("S", body, 1);
    assert.ok(s, JSON.stringify(body));
    return s;
  };
  const lost = {
    user_id: "U",
    device_id: "D",
    cause: "device_revoked",
    at: AT,
  };
  // With a seat, in every state; a channel one has no seat in; a lost signer
  for (const state of PROTECTED_SERVER_GRANT_STATES) {
    const s = read(
      stateAnswer(
        "S",
        [
          channelAnswer("A", { signer_lost: lost }),
          channelAnswer("B", { self_seated: false }),
        ],
        { state, unreadable_channels: ["C"] },
      ),
    );
    assert.equal(s.state, state);
    assert.equal(s.unknown_state, false);
    assert.equal(s.channels.get("A")?.signer_lost?.device_id, "D");
    assert.equal(s.channels.get("B")?.self_seated, false);
    assert.deepEqual([...s.unreadable], ["C"]);
    // Without one, as an owner is before the first channel
    const none = read(stateAnswer("S", [], { state }));
    assert.equal(none.self_seated, false);
    assert.equal(none.channels.size, 0);
  }
  // Without a grant there is no state, no device limit and no seat to give
  const never = read(
    stateAnswer("S", [], {
      state: undefined,
      device_cap: undefined,
      slot_cap: 0,
      slots_used: 0,
    }),
  );
  assert.deepEqual([never.state, never.unknown_state], [null, false]);
  assert.deepEqual([never.slot_cap, never.device_cap], [0, null]);
  // An owner whose account is gone; what became of the messages
  read(stateAnswer("S", [], { owner_staff: undefined }));
  for (const messages of ["deleting", "deleted"]) {
    read(stateAnswer("S", [], { state: "terminated", messages }));
  }
  // An ordinary server names its protected channels, and nothing else
  assert.equal(
    read(ordinaryAnswer("S", [channelAnswer("A")])).channels.size,
    1,
  );
});
