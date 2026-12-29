/**
 * What the backend answers about Protected servers, for the fakes in the
 * specs beside it. The fields and which of them can be missing come from the
 * backend's own source (`__fixtures__/protected/backend-protected-server-
 * answers.json`, checked in `protectedServerAnswers.test.ts`), so a fake with
 * a field the server never sends, or without one it always sends, fails.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

export type Answer = Record<string, unknown>;

export const BACKEND = JSON.parse(
  readFileSync(
    new URL(
      "./__fixtures__/protected/backend-protected-server-answers.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as {
  sources: string[];
  structs: Record<string, Record<string, string>>;
  errors: Record<string, number>;
  texts: Record<string, string[]>;
};

export const LEFT_OUT = " (left out when empty)";
export const AT = "2026-10-01T00:00:00.000Z";

/** Fields whose value has a form of its own. */
const FORMS: Record<string, (v: unknown) => boolean> = {
  String: (v) => typeof v === "string" && v !== "",
  bool: (v) => typeof v === "boolean",
  u32: (v) => Number.isSafeInteger(v) && (v as number) >= 0,
  i64: (v) => Number.isSafeInteger(v),
  Timestamp: (v) => typeof v === "string" && !Number.isNaN(Date.parse(v)),
};

function checkValue(type: string, value: unknown, at: string): void {
  const vec = /^Vec<(.+)>$/.exec(type)?.[1];
  if (vec !== undefined) {
    assert.ok(Array.isArray(value), `${at} is a list`);
    value.forEach((v, i) => checkValue(vec, v, `${at}[${i}]`));
  } else if (type in BACKEND.structs) {
    checkAnswer(type, value, at);
  } else {
    // An enum is a word; a struct that isn't in the fixture isn't looked into
    const form = FORMS[type] ?? ((v) => v !== null && v !== undefined);
    assert.ok(form(value), `${at}: ${JSON.stringify(value)} is no ${type}`);
  }
}

/** Throws unless the server could have sent `body` as its `struct`. */
export function checkAnswer(struct: string, body: unknown, at = struct): void {
  const fields = BACKEND.structs[struct];
  assert.ok(fields, `no such answer: ${struct}`);
  assert.ok(typeof body === "object" && body !== null, `${at} is an object`);
  const answer = body as Answer;
  for (const key of Object.keys(answer)) {
    assert.ok(key in fields, `the server sends no ${at}.${key}`);
  }
  for (const [key, declared] of Object.entries(fields)) {
    const canBeMissing = declared.endsWith(LEFT_OUT);
    const type = canBeMissing ? declared.slice(0, -LEFT_OUT.length) : declared;
    const inner = /^Option<(.+)>$/.exec(type)?.[1];
    const value = answer[key];
    const where = `${at}.${key}`;
    if (value === undefined) {
      assert.ok(canBeMissing, `the server always sends ${where}`);
    } else if (value === null) {
      assert.ok(inner && !canBeMissing, `${where} is never null`);
    } else {
      // An empty list of one's own is sent; one that is skipped isn't
      const skipped = canBeMissing && inner === undefined;
      assert.ok(
        !(skipped && Array.isArray(value) && value.length === 0),
        `an empty ${where} is left out`,
      );
      checkValue(inner ?? type, value, where);
    }
  }
}

/** As it comes off the wire: what is left out isn't there at all. */
const wire = (body: Answer): Answer =>
  JSON.parse(JSON.stringify(body)) as Answer;

/** A channel as the server tells it to someone seated there, or not. */
export function channelAnswer(channel_id: string, over: Answer = {}): Answer {
  const seated = over.self_seated !== false;
  const body = wire({
    channel_id,
    group_id: `G-${channel_id}`,
    generation: 0,
    epoch: 7,
    list_version: 3,
    self_seated: seated,
    // The open work is that of the people with a seat
    ...(seated
      ? { pending_removals: [], pending_device_removals: [], join_requests: [] }
      : {}),
    ...over,
  });
  checkAnswer("ProtectedChannelState", body);
  return body;
}

/**
 * `GET /servers/:id/protected_state` of a Protected server. Someone with no
 * seat in any channel is told of none: not an empty list, no list.
 */
export function stateAnswer(
  server_id: string,
  channels: Answer[],
  over: Answer = {},
): Answer {
  const seated = channels.some((c) => c.self_seated === true);
  const body = wire({
    server_id,
    mode: "protected",
    state: "active",
    slot_cap: 25,
    slots_used: 3,
    device_cap: 2,
    self_seated: seated,
    owner_staff: false,
    channels,
    ...over,
  });
  if (body.self_seated === false) {
    delete body.channels;
    delete body.unreadable_channels;
  }
  if ((body.unreadable_channels as unknown[] | undefined)?.length === 0) {
    delete body.unreadable_channels;
  }
  checkState(body);
  return body;
}

/** The same route for an ordinary server: its protected channels alone. */
export function ordinaryAnswer(server_id: string, channels: Answer[]): Answer {
  const body = {
    server_id,
    mode: "ordinary",
    self_seated: channels.some((c) => c.self_seated === true),
    channels,
  };
  checkState(body);
  return body;
}

/** What goes together in an answer about a server. */
export function checkState(answer: Answer): void {
  const body = wire(answer);
  checkAnswer("ResponseProtectedServerState", body);
  if (body.mode !== "protected") {
    for (const key of [
      "state",
      "messages",
      "slot_cap",
      "slots_used",
      "device_cap",
    ]) {
      assert.ok(!(key in body), `an ordinary server has no ${key}`);
    }
    return;
  }
  assert.ok("slot_cap" in body && "slots_used" in body, "both seat numbers");
  // No state: nothing was ever granted
  if (!("state" in body)) assert.equal(body.slot_cap, 0, "no grant, no seats");
  assert.equal("device_cap" in body, body.slot_cap !== 0, "a grant has both");
  assert.ok(
    !("messages" in body) ||
      body.state === "expired" ||
      body.state === "terminated",
    "only of a server that is over",
  );
  assert.equal("channels" in body, body.self_seated, "only for the seated");
  if (!body.self_seated) assert.ok(!("unreadable_channels" in body));
  for (const c of (body.channels ?? []) as Answer[]) {
    const work = [
      "pending_removals",
      "pending_device_removals",
      "join_requests",
    ];
    for (const key of work) assert.equal(key in c, c.self_seated, key);
    assert.ok(c.self_seated || !("signer_lost" in c), "a lost signer");
    assert.equal("group_id" in c, "epoch" in c, "a group has an epoch");
  }
}

/** `GET /channels/:id/seats`. */
export function seatsAnswer<T extends Answer>(over: T): Answer & T {
  const body = wire({
    list: null,
    as_of_epoch: null,
    as_of_group_id: null,
    entitlement_device_cap: null,
    slot_cap: null,
    device_cap: null,
    seats_used: 0,
    seats: [],
    cooling: [],
    ...over,
  });
  checkAnswer("ResponseChannelSeats", body);
  assert.equal(
    body.as_of_generation === undefined,
    body.as_of_epoch === null,
    "a group has a generation",
  );
  return body as Answer & T;
}

/** A refusal, with the status the server gives it. */
export function refusalAnswer(
  type: string,
  more: Answer = {},
): { status: number; body: Answer } {
  const status = BACKEND.errors[type];
  assert.ok(status, `not a refusal in the list: ${type}`);
  return { status, body: { type, ...more } };
}
