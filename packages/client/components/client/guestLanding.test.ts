// Unit spec for the guest landing module: run with Node's built-in runner:
//   node --conditions=browser --test components/client/guestLanding.test.ts
// Focus: a reply is usable only with result "Success" and clean ids (they go
// into URL paths), unknown keys never pass through, a voice channel is only
// handed on when the client says it is usable, and the pending landing is
// taken once.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import {
  type GuestLanding,
  decideGuestLanding,
  guestLandingPath,
  parseGuestReply,
  peekPendingGuestLanding,
  setPendingGuestLanding,
  takePendingGuestLanding,
} from "./guestLanding.ts";

const SERVER = "01SERVER0000000000000000AA";
const TEXT = "01TEXT00000000000000000000";
const VOICE = "01VOICE0000000000000000000";

const SESSION = {
  result: "Success",
  _id: "01SESSION",
  user_id: "01USER",
  token: "tok-en_with.other+chars/=",
  name: "Chrome on Windows",
};

const PARSED_SESSION = { ...SESSION };

/** A flat reply with the given landing and session overrides. */
function flat(
  landing: unknown,
  session: Record<string, unknown> = {},
): Record<string, unknown> {
  return { ...SESSION, ...session, landing };
}

// Ids that must never reach a URL path
const BAD_IDS: unknown[] = [
  "",
  "../x",
  "..",
  ".",
  "a/b",
  "/",
  "a\\b",
  "%2F",
  "%2e%2e",
  "a b",
  " 01A",
  "01A ",
  "01A\n",
  "\n01A",
  "a?b=1",
  "a#b",
  "a-b",
  "a_b",
  "a.b",
  "a:b",
  "a@b",
  // e with an acute accent, a NUL and a right-to-left override, built from
  // their code points so this file stays plain ASCII
  String.fromCharCode(0xe9),
  `a${String.fromCharCode(0)}b`,
  `a${String.fromCharCode(0x202e)}b`,
  "A".repeat(65),
  1,
  0,
  null,
  true,
  {},
  [],
  ["01A"],
];

// --- parseGuestReply: accepted shapes ---------------------------------------

test("flat reply with a full landing", () => {
  assert.deepEqual(
    parseGuestReply(
      flat({ server: SERVER, channel: TEXT, voice_channel: VOICE }),
    ),
    {
      session: PARSED_SESSION,
      landing: { server: SERVER, channel: TEXT, voice_channel: VOICE },
    },
  );
});

test("nested reply with a full landing", () => {
  assert.deepEqual(
    parseGuestReply({
      session: { ...SESSION },
      landing: { server: SERVER, channel: TEXT, voice_channel: VOICE },
    }),
    {
      session: PARSED_SESSION,
      landing: { server: SERVER, channel: TEXT, voice_channel: VOICE },
    },
  );
});

test("landing with only a server has no channel keys at all", () => {
  const reply = parseGuestReply(flat({ server: SERVER }));

  assert.ok(reply);
  assert.deepEqual(Object.keys(reply.landing), ["server"]);
});

test("landing with only one of the two channels", () => {
  assert.deepEqual(
    parseGuestReply(flat({ server: SERVER, channel: TEXT }))?.landing,
    { server: SERVER, channel: TEXT },
  );
  assert.deepEqual(
    parseGuestReply(flat({ server: SERVER, voice_channel: VOICE }))?.landing,
    { server: SERVER, voice_channel: VOICE },
  );
});

test("ids of 1 and 64 letters and digits are accepted", () => {
  for (const id of ["a", "Z", "0", "aZ09", "A".repeat(64)]) {
    assert.deepEqual(
      parseGuestReply(flat({ server: id, channel: id, voice_channel: id }))
        ?.landing,
      { server: id, channel: id, voice_channel: id },
      id,
    );
  }
});

test("name defaults to an empty string", () => {
  const { name: _dropped, ...noName } = SESSION;

  assert.equal(
    parseGuestReply({ ...noName, landing: { server: SERVER } })?.session.name,
    "",
  );
  assert.equal(
    parseGuestReply({ session: noName, landing: { server: SERVER } })?.session
      .name,
    "",
  );

  for (const name of [null, 1, {}, ["x"], true]) {
    assert.equal(
      parseGuestReply(flat({ server: SERVER }, { name }))?.session.name,
      "",
    );
  }

  assert.equal(
    parseGuestReply(flat({ server: SERVER }, { name: "" }))?.session.name,
    "",
  );
});

test("nested session wins over top level session fields", () => {
  const reply = parseGuestReply({
    result: "Success",
    _id: "TOP",
    user_id: "TOP",
    token: "TOP",
    name: "TOP",
    session: { ...SESSION },
    landing: { server: SERVER },
  });

  assert.deepEqual(reply?.session, PARSED_SESSION);
});

test("a top level Success does not rescue a bad nested session", () => {
  assert.equal(
    parseGuestReply({
      ...SESSION,
      session: { ...SESSION, result: "MFA" },
      landing: { server: SERVER },
    }),
    undefined,
  );
  assert.equal(
    parseGuestReply({
      ...SESSION,
      session: { ...SESSION, token: "" },
      landing: { server: SERVER },
    }),
    undefined,
  );
});

test("a session that is not an object falls back to the flat shape", () => {
  for (const session of [null, "x", 1, ["x"]]) {
    assert.deepEqual(
      parseGuestReply({ ...SESSION, session, landing: { server: SERVER } }),
      { session: PARSED_SESSION, landing: { server: SERVER } },
    );
  }
});

// --- parseGuestReply: unknown keys ------------------------------------------

test("unknown keys are dropped at every level", () => {
  const body = {
    ...SESSION,
    extra: "x",
    subscription: { endpoint: "https://example.com" },
    session: { ...SESSION, extra: "x", last_seen: "now" },
    landing: {
      server: SERVER,
      channel: TEXT,
      voice_channel: VOICE,
      extra: "x",
      path: "/settings",
    },
  };
  const reply = parseGuestReply(body);

  assert.ok(reply);
  assert.deepEqual(Object.keys(reply).sort(), ["landing", "session"]);
  assert.deepEqual(Object.keys(reply.session).sort(), [
    "_id",
    "name",
    "result",
    "token",
    "user_id",
  ]);
  assert.deepEqual(Object.keys(reply.landing).sort(), [
    "channel",
    "server",
    "voice_channel",
  ]);
});

test("the answer is a new object, not the body", () => {
  const landing = { server: SERVER, channel: TEXT };
  const session = { ...SESSION };
  const body = { session, landing };
  const reply = parseGuestReply(body);

  assert.ok(reply);
  assert.notEqual(reply as unknown, body);
  assert.notEqual(reply.session as unknown, session);
  assert.notEqual(reply.landing as unknown, landing);

  // Changing the body afterwards does not reach the answer
  landing.server = "../x";
  landing.channel = "../x";
  session.token = "changed";
  assert.deepEqual(reply.landing, { server: SERVER, channel: TEXT });
  assert.equal(reply.session.token, SESSION.token);
});

// --- parseGuestReply: rejections --------------------------------------------

test("a body that is not an object is not usable", () => {
  for (const body of [undefined, null, "", "Success", 0, 1, true, [], [1]]) {
    assert.equal(parseGuestReply(body), undefined);
  }

  assert.equal(parseGuestReply({}), undefined);
  assert.equal(parseGuestReply([flat({ server: SERVER })]), undefined);
});

test("any result other than Success is not usable", () => {
  const results: unknown[] = [
    "MFA",
    "Disabled",
    "success",
    "SUCCESS",
    "Success ",
    "",
    null,
    true,
    1,
    ["Success"],
    { result: "Success" },
  ];

  for (const result of results) {
    assert.equal(
      parseGuestReply(flat({ server: SERVER }, { result })),
      undefined,
    );
    assert.equal(
      parseGuestReply({
        session: { ...SESSION, result },
        landing: { server: SERVER },
      }),
      undefined,
    );
  }
});

test("a missing result is not usable", () => {
  const { result: _dropped, ...noResult } = SESSION;

  assert.equal(
    parseGuestReply({ ...noResult, landing: { server: SERVER } }),
    undefined,
  );
  assert.equal(
    parseGuestReply({ session: noResult, landing: { server: SERVER } }),
    undefined,
  );
});

test("a missing, empty or non-string _id, user_id or token is not usable", () => {
  for (const key of ["_id", "user_id", "token"] as const) {
    const { [key]: _dropped, ...without } = SESSION;

    assert.equal(
      parseGuestReply({ ...without, landing: { server: SERVER } }),
      undefined,
      `flat, no ${key}`,
    );
    assert.equal(
      parseGuestReply({ session: without, landing: { server: SERVER } }),
      undefined,
      `nested, no ${key}`,
    );

    for (const value of ["", null, 1, true, {}, ["x"]]) {
      assert.equal(
        parseGuestReply(flat({ server: SERVER }, { [key]: value })),
        undefined,
        `flat, ${key} = ${JSON.stringify(value)}`,
      );
      assert.equal(
        parseGuestReply({
          session: { ...SESSION, [key]: value },
          landing: { server: SERVER },
        }),
        undefined,
        `nested, ${key} = ${JSON.stringify(value)}`,
      );
    }
  }
});

test("a missing or malformed landing is not usable", () => {
  assert.equal(parseGuestReply({ ...SESSION }), undefined);
  assert.equal(parseGuestReply({ session: { ...SESSION } }), undefined);

  for (const landing of [null, SERVER, 1, true, [], [SERVER], {}]) {
    assert.equal(parseGuestReply(flat(landing)), undefined);
  }
});

test("landing is read from the top level only", () => {
  assert.equal(
    parseGuestReply({ session: { ...SESSION, landing: { server: SERVER } } }),
    undefined,
  );
});

test("a server id that could change the path is not usable", () => {
  for (const server of BAD_IDS) {
    assert.equal(
      parseGuestReply(flat({ server, channel: TEXT })),
      undefined,
      `flat, server = ${JSON.stringify(server)}`,
    );
    assert.equal(
      parseGuestReply({ session: { ...SESSION }, landing: { server } }),
      undefined,
      `nested, server = ${JSON.stringify(server)}`,
    );
  }

  assert.equal(parseGuestReply(flat({ channel: TEXT })), undefined);
});

test("a bad channel or voice channel id is dropped, the reply stays usable", () => {
  for (const bad of BAD_IDS) {
    assert.deepEqual(
      parseGuestReply(
        flat({ server: SERVER, channel: bad, voice_channel: VOICE }),
      )?.landing,
      { server: SERVER, voice_channel: VOICE },
      `channel = ${JSON.stringify(bad)}`,
    );
    assert.deepEqual(
      parseGuestReply(
        flat({ server: SERVER, channel: TEXT, voice_channel: bad }),
      )?.landing,
      { server: SERVER, channel: TEXT },
      `voice_channel = ${JSON.stringify(bad)}`,
    );

    const both = parseGuestReply(
      flat({ server: SERVER, channel: bad, voice_channel: bad }),
    );
    assert.ok(both);
    assert.deepEqual(Object.keys(both.landing), ["server"]);
  }
});

test("no accepted reply can build a path outside its server", () => {
  const shape = /^\/server\/[0-9A-Za-z]{1,64}(\/channel\/[0-9A-Za-z]{1,64})?$/;
  const candidates = [...BAD_IDS, SERVER, TEXT];

  for (const server of candidates) {
    for (const channel of candidates) {
      for (const body of [
        flat({ server, channel }),
        flat({ server, voice_channel: channel }),
        flat({ server, channel, voice_channel: channel }),
      ]) {
        const reply = parseGuestReply(body);
        if (!reply) continue;

        assert.match(guestLandingPath(reply.landing), shape);
        assert.match(
          decideGuestLanding(reply.landing, {
            server: () => true,
            channel: () => true,
            voiceChannel: () => true,
          }).path,
          shape,
        );
      }
    }
  }
});

// --- guestLandingPath -------------------------------------------------------

test("path: text channel first, then voice channel, then the server", () => {
  assert.equal(
    guestLandingPath({ server: SERVER, channel: TEXT, voice_channel: VOICE }),
    `/server/${SERVER}/channel/${TEXT}`,
  );
  assert.equal(
    guestLandingPath({ server: SERVER, channel: TEXT }),
    `/server/${SERVER}/channel/${TEXT}`,
  );
  assert.equal(
    guestLandingPath({ server: SERVER, voice_channel: VOICE }),
    `/server/${SERVER}/channel/${VOICE}`,
  );
  assert.equal(guestLandingPath({ server: SERVER }), `/server/${SERVER}`);
});

test("path: an empty channel counts as not set", () => {
  assert.equal(
    guestLandingPath({ server: SERVER, channel: "", voice_channel: VOICE }),
    `/server/${SERVER}/channel/${VOICE}`,
  );
  assert.equal(
    guestLandingPath({ server: SERVER, channel: "", voice_channel: "" }),
    `/server/${SERVER}`,
  );
});

// --- decideGuestLanding -----------------------------------------------------

type Asked = { server: string[]; channel: string[]; voiceChannel: string[] };

/**
 * A `has` that knows the listed servers, channels and voice channels, and
 * records every question it was asked.
 */
function world(known: {
  servers?: string[];
  channels?: string[];
  voice?: string[];
}) {
  const asked: Asked = { server: [], channel: [], voiceChannel: [] };

  return {
    asked,
    has: {
      server(id: string) {
        asked.server.push(id);
        return (known.servers ?? []).includes(id);
      },
      channel(id: string) {
        asked.channel.push(id);
        return (known.channels ?? []).includes(id);
      },
      voiceChannel(id: string) {
        asked.voiceChannel.push(id);
        return (known.voice ?? []).includes(id);
      },
    },
  };
}

const HOME = `/server/${SERVER}`;
const TEXT_PAGE = `${HOME}/channel/${TEXT}`;
const VOICE_PAGE = `${HOME}/channel/${VOICE}`;

const EVERYTHING = {
  servers: [SERVER],
  channels: [TEXT, VOICE],
  voice: [VOICE],
};

test("decide: unknown server is the server path with channel_missing", () => {
  const landings: GuestLanding[] = [
    { server: SERVER },
    { server: SERVER, channel: TEXT },
    { server: SERVER, voice_channel: VOICE },
    { server: SERVER, channel: TEXT, voice_channel: VOICE },
  ];

  for (const landing of landings) {
    // The channels are "known" on purpose: without the server they are not
    // used, and nothing is asked about them
    const { has, asked } = world({ channels: [TEXT, VOICE], voice: [VOICE] });

    assert.deepEqual(decideGuestLanding(landing, has), {
      path: HOME,
      notice: "channel_missing",
    });
    assert.deepEqual(asked, {
      server: [SERVER],
      channel: [],
      voiceChannel: [],
    });
  }
});

test("decide: server only", () => {
  const { has, asked } = world(EVERYTHING);

  assert.deepEqual(decideGuestLanding({ server: SERVER }, has), {
    path: HOME,
  });
  assert.deepEqual(asked, { server: [SERVER], channel: [], voiceChannel: [] });
});

test("decide: text channel present", () => {
  const { has, asked } = world(EVERYTHING);

  assert.deepEqual(decideGuestLanding({ server: SERVER, channel: TEXT }, has), {
    path: TEXT_PAGE,
  });
  assert.deepEqual(asked, {
    server: [SERVER],
    channel: [TEXT],
    voiceChannel: [],
  });
});

test("decide: text channel missing", () => {
  const { has } = world({ servers: [SERVER] });

  assert.deepEqual(decideGuestLanding({ server: SERVER, channel: TEXT }, has), {
    path: HOME,
    notice: "channel_missing",
  });
});

test("decide: voice channel usable, no text channel", () => {
  const { has, asked } = world(EVERYTHING);

  assert.deepEqual(
    decideGuestLanding({ server: SERVER, voice_channel: VOICE }, has),
    { path: VOICE_PAGE, voiceChannelId: VOICE },
  );
  assert.deepEqual(asked, {
    server: [SERVER],
    channel: [],
    voiceChannel: [VOICE],
  });
});

test("decide: voice channel not usable, no text channel", () => {
  // Known as a channel, but not a voice channel of this server
  const { has } = world({ servers: [SERVER], channels: [VOICE] });
  const decision = decideGuestLanding(
    { server: SERVER, voice_channel: VOICE },
    has,
  );

  assert.deepEqual(decision, { path: HOME, notice: "no_voice" });
  assert.equal("voiceChannelId" in decision, false);
});

test("decide: text present and voice usable", () => {
  const { has } = world(EVERYTHING);

  assert.deepEqual(
    decideGuestLanding(
      { server: SERVER, channel: TEXT, voice_channel: VOICE },
      has,
    ),
    { path: TEXT_PAGE, voiceChannelId: VOICE },
  );
});

test("decide: text present, voice not usable", () => {
  const { has } = world({ servers: [SERVER], channels: [TEXT, VOICE] });
  const decision = decideGuestLanding(
    { server: SERVER, channel: TEXT, voice_channel: VOICE },
    has,
  );

  assert.deepEqual(decision, { path: TEXT_PAGE, notice: "no_voice" });
  assert.equal("voiceChannelId" in decision, false);
});

test("decide: text missing, voice usable", () => {
  const { has } = world({
    servers: [SERVER],
    channels: [VOICE],
    voice: [VOICE],
  });

  assert.deepEqual(
    decideGuestLanding(
      { server: SERVER, channel: TEXT, voice_channel: VOICE },
      has,
    ),
    { path: VOICE_PAGE, voiceChannelId: VOICE, notice: "channel_missing" },
  );
});

test("decide: both missing, channel_missing wins over no_voice", () => {
  const { has, asked } = world({ servers: [SERVER] });
  const decision = decideGuestLanding(
    { server: SERVER, channel: TEXT, voice_channel: VOICE },
    has,
  );

  assert.deepEqual(decision, { path: HOME, notice: "channel_missing" });
  assert.equal("voiceChannelId" in decision, false);
  // Two different channels, so both were asked about
  assert.deepEqual(asked.channel, [TEXT]);
  assert.deepEqual(asked.voiceChannel, [VOICE]);
});

test("decide: same id, present and a voice channel", () => {
  const { has } = world(EVERYTHING);

  assert.deepEqual(
    decideGuestLanding(
      { server: SERVER, channel: VOICE, voice_channel: VOICE },
      has,
    ),
    { path: VOICE_PAGE, voiceChannelId: VOICE },
  );
});

test("decide: same id, present but not a voice channel", () => {
  const { has } = world({ servers: [SERVER], channels: [TEXT] });
  const decision = decideGuestLanding(
    { server: SERVER, channel: TEXT, voice_channel: TEXT },
    has,
  );

  assert.deepEqual(decision, { path: TEXT_PAGE, notice: "no_voice" });
  assert.equal("voiceChannelId" in decision, false);
});

test("decide: same id, missing, is counted once and not asked twice", () => {
  // voiceChannel would say yes: a missing channel still cannot be joined
  const { has, asked } = world({ servers: [SERVER], voice: [VOICE] });
  const decision = decideGuestLanding(
    { server: SERVER, channel: VOICE, voice_channel: VOICE },
    has,
  );

  assert.deepEqual(decision, { path: HOME, notice: "channel_missing" });
  assert.equal("voiceChannelId" in decision, false);
  assert.deepEqual(asked.channel, [VOICE]);
  assert.deepEqual(asked.voiceChannel, []);
});

test("decide: voiceChannelId is never set unless has.voiceChannel said yes", () => {
  const landings: GuestLanding[] = [
    { server: SERVER, voice_channel: VOICE },
    { server: SERVER, channel: TEXT, voice_channel: VOICE },
    { server: SERVER, channel: VOICE, voice_channel: VOICE },
  ];

  for (const landing of landings) {
    for (const channels of [[], [TEXT], [VOICE], [TEXT, VOICE]]) {
      const { has } = world({ servers: [SERVER], channels });
      const decision = decideGuestLanding(landing, has);

      assert.equal(decision.voiceChannelId, undefined);
      assert.notEqual(decision.notice, undefined);
    }
  }
});

test("decide: an empty channel was not named", () => {
  const { has, asked } = world({ servers: [SERVER] });

  assert.deepEqual(
    decideGuestLanding({ server: SERVER, channel: "", voice_channel: "" }, has),
    { path: HOME },
  );
  assert.deepEqual(asked, { server: [SERVER], channel: [], voiceChannel: [] });
});

test("decide: the landing is not changed", () => {
  const landing: GuestLanding = {
    server: SERVER,
    channel: TEXT,
    voice_channel: VOICE,
  };
  const { has } = world({ servers: [SERVER] });

  decideGuestLanding(landing, has);
  assert.deepEqual(landing, {
    server: SERVER,
    channel: TEXT,
    voice_channel: VOICE,
  });
});

// --- pending landing --------------------------------------------------------

beforeEach(() => setPendingGuestLanding(undefined));

test("pending: nothing stored at first", () => {
  assert.equal(peekPendingGuestLanding(), undefined);
  assert.equal(takePendingGuestLanding(), undefined);
});

test("pending: peek leaves it, take returns it once", () => {
  setPendingGuestLanding({ server: SERVER, channel: TEXT });

  assert.deepEqual(peekPendingGuestLanding(), {
    server: SERVER,
    channel: TEXT,
  });
  assert.deepEqual(peekPendingGuestLanding(), {
    server: SERVER,
    channel: TEXT,
  });
  assert.deepEqual(takePendingGuestLanding(), {
    server: SERVER,
    channel: TEXT,
  });

  assert.equal(takePendingGuestLanding(), undefined);
  assert.equal(peekPendingGuestLanding(), undefined);
});

test("pending: a second set replaces the first", () => {
  setPendingGuestLanding({ server: SERVER, channel: TEXT });
  setPendingGuestLanding({ server: SERVER, voice_channel: VOICE });

  assert.deepEqual(takePendingGuestLanding(), {
    server: SERVER,
    voice_channel: VOICE,
  });
  assert.equal(takePendingGuestLanding(), undefined);
});

test("pending: undefined clears it", () => {
  setPendingGuestLanding({ server: SERVER });
  setPendingGuestLanding(undefined);

  assert.equal(peekPendingGuestLanding(), undefined);
  assert.equal(takePendingGuestLanding(), undefined);
});

test("pending: can be set again after a take", () => {
  setPendingGuestLanding({ server: SERVER });
  assert.deepEqual(takePendingGuestLanding(), { server: SERVER });

  setPendingGuestLanding({ server: SERVER, channel: TEXT });
  assert.deepEqual(takePendingGuestLanding(), {
    server: SERVER,
    channel: TEXT,
  });
});

test("pending: a copy is stored, with the known fields only", () => {
  const landing = {
    server: SERVER,
    channel: TEXT,
    extra: "x",
  } as GuestLanding;

  setPendingGuestLanding(landing);
  landing.server = "changed";
  landing.channel = "changed";

  const peeked = peekPendingGuestLanding();
  assert.deepEqual(peeked, { server: SERVER, channel: TEXT });

  // Changing what peek returned does not reach the stored landing either
  if (peeked) peeked.server = "changed";
  assert.deepEqual(takePendingGuestLanding(), {
    server: SERVER,
    channel: TEXT,
  });
});
