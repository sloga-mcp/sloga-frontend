// Unit spec for the guest route policy: run with Node's built-in runner:
//   node --conditions=browser --test components/client/guestRoutePolicy.test.ts
// Focus: deny by default. Only the guest's own server home, its channels and
// message jumps are allowed, every other path goes to the guest's home, and
// following a redirect can never loop.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  GUEST_SETTINGS_PAGES,
  guestAllowsChannel,
  guestHome,
  guestRedirectFor,
  guestSettingsPageAllowed,
} from "./guestRoutePolicy.ts";

const SERVER = "01SERVER";
const OTHER = "01OTHER";
const HOME = "/server/01SERVER";

// The routes src/index.tsx mounted when this was written, with sample paths.
// Kept as its own list on purpose: the spec must not read what is allowed out
// of the module it is checking. The list is not checked against src/index.tsx.
// The policy denies by default, so a route added there later is closed to
// guests without a row here. `declared` is the path as written on the <Route>,
// `pattern` is the full pattern once its parents are joined on.
type RouteRow = {
  declared: string;
  pattern: string;
  /** Paths a guest of SERVER may open */
  allowed?: string[];
  /** Paths a guest of SERVER is sent home from */
  redirected?: string[];
};

const ROUTES: RouteRow[] = [
  // Sign-in pages
  { declared: "/login", pattern: "/login", redirected: ["/login"] },
  {
    declared: "/delete/:token",
    pattern: "/login/delete/:token",
    redirected: ["/login/delete/abc"],
  },
  { declared: "/check", pattern: "/login/check", redirected: ["/login/check"] },
  {
    declared: "/create",
    pattern: "/login/create",
    redirected: ["/login/create"],
  },
  {
    declared: "/create/:code",
    pattern: "/login/create/:code",
    redirected: ["/login/create/abc"],
  },
  { declared: "/auth", pattern: "/login/auth", redirected: ["/login/auth"] },
  { declared: "/oauth", pattern: "/login/oauth", redirected: ["/login/oauth"] },
  {
    declared: "/resend",
    pattern: "/login/resend",
    redirected: ["/login/resend"],
  },
  { declared: "/reset", pattern: "/login/reset", redirected: ["/login/reset"] },
  {
    declared: "/verify/:token",
    pattern: "/login/verify/:token",
    redirected: ["/login/verify/abc"],
  },
  {
    declared: "/reset/:token",
    pattern: "/login/reset/:token",
    redirected: ["/login/reset/abc"],
  },
  {
    declared: "/passkey/create",
    pattern: "/login/passkey/create",
    redirected: ["/login/passkey/create"],
  },
  {
    declared: "/passkey/create/:code",
    pattern: "/login/passkey/create/:code",
    redirected: ["/login/passkey/create/abc"],
  },
  {
    declared: "/passkey/lost",
    pattern: "/login/passkey/lost",
    redirected: ["/login/passkey/lost"],
  },
  {
    declared: "/passkey/recover",
    pattern: "/login/passkey/recover",
    redirected: ["/login/passkey/recover"],
  },
  {
    declared: "/passkey/recover/:token",
    pattern: "/login/passkey/recover/:token",
    redirected: ["/login/passkey/recover/abc"],
  },
  { declared: "/*", pattern: "/login/*", redirected: ["/login/anything"] },
  // Other windows and landing routes
  {
    declared: "/friends-popout",
    pattern: "/friends-popout",
    redirected: ["/friends-popout"],
  },
  {
    declared: "/voice-overlay",
    pattern: "/voice-overlay",
    redirected: ["/voice-overlay"],
  },
  { declared: "/r/:code", pattern: "/r/:code", redirected: ["/r/abc"] },
  // The app
  { declared: "/", pattern: "/", redirected: ["/", ""] },
  { declared: "/pwa", pattern: "/pwa", redirected: ["/pwa"] },
  { declared: "/dev", pattern: "/dev", redirected: ["/dev"] },
  { declared: "/discover", pattern: "/discover", redirected: ["/discover"] },
  {
    declared: "/discover/servers",
    pattern: "/discover/servers",
    redirected: ["/discover/servers"],
  },
  {
    declared: "/discover/server/:id",
    pattern: "/discover/server/:id",
    redirected: ["/discover/server/01SERVER", "/discover/server/01OTHER"],
  },
  { declared: "/streamers", pattern: "/streamers", redirected: ["/streamers"] },
  {
    declared: "/settings",
    pattern: "/settings",
    redirected: ["/settings", "/settings?cipher=success"],
  },
  {
    declared: "/invite/:code",
    pattern: "/invite/:code",
    redirected: ["/invite/abcDEF12"],
  },
  { declared: "/bot/:code", pattern: "/bot/:code", redirected: ["/bot/01BOT"] },
  { declared: "/friends", pattern: "/friends", redirected: ["/friends"] },
  // The parent of the three server routes below; it renders nothing itself
  {
    declared: "/server/:server/*",
    pattern: "/server/:server/*",
    redirected: ["/server", "/server/"],
  },
  {
    declared: "/channel/:channel/*",
    pattern: "/server/:server/channel/:channel/*",
    allowed: [
      "/server/01SERVER/channel/01CHANNEL",
      "/server/01SERVER/channel/01CHANNEL/01MESSAGE",
    ],
    redirected: [
      // The router takes any depth here; the app only links one message id
      "/server/01SERVER/channel/01CHANNEL/01MESSAGE/extra",
      "/server/01OTHER/channel/01CHANNEL",
      "/server/01OTHER/channel/01CHANNEL/01MESSAGE",
    ],
  },
  {
    declared: "/events",
    pattern: "/server/:server/events",
    redirected: [
      "/server/01SERVER/events",
      "/server/01SERVER/events/",
      "/server/01SERVER/events/01EVENT",
      "/server/01OTHER/events",
    ],
  },
  {
    declared: "/*",
    pattern: "/server/:server/*",
    allowed: ["/server/01SERVER"],
    redirected: [
      "/server/01OTHER",
      // Server home also answers for every sub-page that has no route
      "/server/01SERVER/anything",
      "/server/01SERVER/settings",
      "/server/01SERVER/channel",
      "/server/01SERVER/channels/01CHANNEL",
    ],
  },
  {
    declared: "/channel/:channel/*",
    pattern: "/channel/:channel/*",
    redirected: [
      "/channel/01CHANNEL",
      "/channel/01CHANNEL/01MESSAGE",
      "/channel/01SERVER",
    ],
  },
  {
    declared: "/*",
    pattern: "/*",
    redirected: ["/app", "/some/unknown/path", "/01SERVER"],
  },
];

const ALLOWED_SAMPLES = ROUTES.flatMap((row) => row.allowed ?? []);
const REDIRECTED_SAMPLES = ROUTES.flatMap((row) => row.redirected ?? []);

// Inputs that must not get through on a loose reading of the path
const STRICT_REDIRECTED = [
  // dot segments
  "/server/01SERVER/../friends",
  "/server/01SERVER/..",
  "/server/01SERVER/.",
  "/server/01SERVER/./events",
  "/server/01SERVER/channel/..",
  "/server/01SERVER/channel/.",
  "/server/01SERVER/channel/../events",
  "/server/01SERVER/channel/../../friends",
  "/server/01SERVER/channel/01CHANNEL/..",
  "/server/01SERVER/channel/01CHANNEL/../../events",
  "/server/01OTHER/../01SERVER",
  "/friends/../server/01SERVER",
  // percent escapes
  "/server/01SERVER%2Fevents",
  "/server/01SERVER%2F..%2Ffriends",
  "/server/01SERVER/channel/01CHANNEL%2F..%2F..%2Fevents",
  "/server/01SERVER/channel/%2E%2E",
  "/server/01SERVER/channel/%2e%2e/events",
  "/server/01SERVER/channel/01CHANNEL/%2E%2E",
  "/server/01SERVER%2Fchannel%2F01CHANNEL",
  "/server%2F01SERVER",
  "%2Fserver%2F01SERVER",
  "/server/%30%31SERVER",
  "/server/01SERVER%00",
  "/server/01SERVER%3F",
  // backslashes, which a browser reads as slashes
  "/server/01SERVER\\events",
  "/server/01SERVER\\..\\friends",
  "\\server\\01SERVER",
  "/server/01SERVER/channel/01CHANNEL\\..\\..\\events",
  // doubled and extra slashes
  "//server/01SERVER",
  "/server//01SERVER",
  "/server/01SERVER//",
  "/server/01SERVER//events",
  "/server/01SERVER//channel/01CHANNEL",
  "/server/01SERVER/channel//01CHANNEL",
  "/server/01SERVER/channel/01CHANNEL//01MESSAGE",
  "/server/01SERVER/channel/01CHANNEL//",
  "/server/01SERVER/channel/",
  "/server/01SERVER/channel//",
  "//01OTHER/server/01SERVER",
  // letter case, in the id and in the fixed segments
  "/server/01server",
  "/server/01Server",
  "/server/01server/channel/01CHANNEL",
  "/Server/01SERVER",
  "/SERVER/01SERVER",
  "/server/01SERVER/Channel/01CHANNEL",
  "/server/01SERVER/CHANNEL/01CHANNEL",
  "/Server/01SERVER/Events",
  // an id that only starts or ends like the guest's
  "/server/01SERVERX",
  "/server/01SERVE",
  "/server/X01SERVER",
  "/server/01SERVER01SERVER",
  "/server/01SERVER-x",
  "/server/01SERVER.x",
  "/server/01SERVER;x",
  "/server/01SERVER:x",
  "/server/01SERVER@x",
  "/server/01SERVERX/channel/01CHANNEL",
  // spaces, and no leading slash
  " /server/01SERVER",
  "/server/01SERVER ",
  "/server/ 01SERVER",
  "/server/01SERVER\n",
  "/server/01SERVER/channel/01CHANNEL\n",
  "/server/01SERVER/channel/01 CHANNEL",
  "server/01SERVER",
  "server/01SERVER/channel/01CHANNEL",
  // a full URL is not an app path
  "https://app.sloga.gg/server/01SERVER",
  "//app.sloga.gg/server/01SERVER",
  // ids with anything but letters and digits
  "/server/01SERVER/channel/01CHANNEL;x",
  "/server/01SERVER/channel/01CHANNEL.x",
  "/server/01SERVER/channel/*",
  "/server/01SERVER/channel/:channel",
  "/server/01SERVER/channel/01CHANNEL/*",
];

// Every shape an allowed path can arrive in
const SHAPES: ((path: string) => string)[] = [
  (p) => p,
  (p) => `${p}/`,
  (p) => `${p}?query=1`,
  (p) => `${p}#hash`,
  (p) => `${p}/?query=1`,
  (p) => `${p}?query=1#hash`,
  (p) => `${p}/#hash?not=query`,
  (p) => `${p}?next=/friends`,
  (p) => `${p}#/server/01OTHER`,
  (p) => `${p}?a=/../../friends`,
];

/**
 * What the policy sees of a path: no query string or hash, no trailing slash.
 * Written out again here so the loop check does not lean on the module.
 */
function normalized(path: string): string {
  const pathname = path.split(/[?#]/)[0];
  return pathname.length > 1 && pathname.endsWith("/")
    ? pathname.slice(0, -1)
    : pathname;
}

test("a path the spec has no row for goes home", () => {
  // What a route added to src/index.tsx later looks like to the policy
  for (const path of [
    "/a-route-added-later",
    "/a-route-added-later/01SERVER",
    "/server/01SERVER/a-route-added-later",
    "/server/01SERVER/a-route-added-later/01CHANNEL",
  ]) {
    assert.equal(guestRedirectFor(path, SERVER), HOME, path);
  }
});

test("every route has sample paths, and each sample is decided", () => {
  for (const row of ROUTES) {
    const samples = [...(row.allowed ?? []), ...(row.redirected ?? [])];
    assert.ok(samples.length > 0, row.pattern);
  }

  // A loop over an empty list would pass without checking anything
  assert.equal(ALLOWED_SAMPLES.length, 3);
  assert.ok(REDIRECTED_SAMPLES.length >= 50);

  for (const path of ALLOWED_SAMPLES) {
    assert.equal(guestRedirectFor(path, SERVER), null, path);
  }
  for (const path of REDIRECTED_SAMPLES) {
    assert.equal(guestRedirectFor(path, SERVER), HOME, JSON.stringify(path));
  }
});

test("only server home, a channel and a message jump are allowed", () => {
  assert.deepEqual(ALLOWED_SAMPLES, [
    "/server/01SERVER/channel/01CHANNEL",
    "/server/01SERVER/channel/01CHANNEL/01MESSAGE",
    "/server/01SERVER",
  ]);
});

test("the events page and every other server sub-page go home", () => {
  for (const path of [
    "/server/01SERVER/events",
    "/server/01SERVER/events/",
    "/server/01SERVER/events?x=1",
    "/server/01SERVER/events#hash",
    "/server/01SERVER/events/01EVENT",
    "/server/01SERVER/settings",
    "/server/01SERVER/members",
    "/server/01SERVER/channel",
    "/server/01SERVER/channel/",
    "/server/01SERVER/eventsx",
    "/server/01SERVER/channelx/01CHANNEL",
  ]) {
    assert.equal(guestRedirectFor(path, SERVER), HOME, path);
  }
});

test("another server is never allowed, whatever the page", () => {
  for (const path of [
    "/server/01OTHER",
    "/server/01OTHER/",
    "/server/01OTHER/channel/01CHANNEL",
    "/server/01OTHER/channel/01CHANNEL/01MESSAGE",
    "/server/01OTHER/events",
    "/server/01OTHER?server=01SERVER",
    "/server/01OTHER#/server/01SERVER",
  ]) {
    assert.equal(guestRedirectFor(path, SERVER), HOME, path);
    // ...and the other way round
    assert.equal(
      guestRedirectFor(path.replace("01OTHER", "01SERVER"), OTHER),
      "/server/01OTHER",
      path,
    );
  }
});

test("an allowed path stays allowed with a trailing slash, query or hash", () => {
  for (const path of ALLOWED_SAMPLES) {
    for (const shape of SHAPES) {
      assert.equal(guestRedirectFor(shape(path), SERVER), null, shape(path));
    }
  }
});

test("what follows ? or # cannot make a path allowed", () => {
  for (const path of [
    "/friends?next=/server/01SERVER",
    "/settings#/server/01SERVER",
    "/?/server/01SERVER",
    "/#/server/01SERVER",
    "?/server/01SERVER",
    "#/server/01SERVER",
    "/server/01OTHER?/server/01SERVER",
    "/server/01SERVER/events?/server/01SERVER",
    "/server/01SERVER/events#/server/01SERVER/channel/01CHANNEL",
    "/channel/01CHANNEL?server=01SERVER",
  ]) {
    assert.equal(guestRedirectFor(path, SERVER), HOME, path);
  }
});

test("traversal, escapes, extra slashes and other spellings go home", () => {
  assert.ok(STRICT_REDIRECTED.length >= 60);

  for (const path of STRICT_REDIRECTED) {
    assert.equal(guestRedirectFor(path, SERVER), HOME, JSON.stringify(path));
  }
});

test("following a redirect never loops", () => {
  const all = [
    ...ALLOWED_SAMPLES.flatMap((path) => SHAPES.map((shape) => shape(path))),
    ...REDIRECTED_SAMPLES,
    ...STRICT_REDIRECTED,
  ];
  assert.ok(all.length >= 140);

  for (const id of [SERVER, OTHER, "0", "a", "01HZX5T8J3M9Q2W7R4K6N1P0VB"]) {
    const home = `/server/${id}`;
    assert.equal(guestHome(id), home);

    // Home is allowed in every shape, so the target of a redirect is final
    for (const shape of SHAPES) {
      assert.equal(guestRedirectFor(shape(home), id), null, shape(home));
    }

    for (const path of all) {
      const target = guestRedirectFor(path, id);

      // Home is the only redirect target there is
      assert.ok(target === null || target === home, JSON.stringify(path));
      if (target === null) continue;

      // Never a redirect to where the guest already is
      assert.notEqual(target, normalized(path), JSON.stringify(path));
      assert.notEqual(target, path, JSON.stringify(path));
      // One step and it is over
      assert.equal(guestRedirectFor(target, id), null, JSON.stringify(path));
    }
  }
});

test("with an unknown server there is no home and no redirect", () => {
  const paths = [
    ...ALLOWED_SAMPLES,
    ...REDIRECTED_SAMPLES,
    ...STRICT_REDIRECTED,
    "/server/undefined",
    "/server/",
    "/server//channel/01CHANNEL",
  ];

  for (const id of [undefined, ""]) {
    assert.equal(guestHome(id), null);
    for (const path of paths) {
      assert.equal(guestRedirectFor(path, id), null, JSON.stringify(path));
    }
  }
});

test("a server id that is not a plain id counts as unknown", () => {
  // No path could ever match one of these, so a home built from it would
  // redirect to itself for ever
  for (const id of [
    " ",
    "01SERVER ",
    " 01SERVER",
    "01SERVER\n",
    "01SERVER/events",
    "01SERVER/channel/01CHANNEL",
    "../friends",
    "..",
    ".",
    "01SERVER?x",
    "01SERVER#x",
    "01SERVER%2F",
    "01SERVER\\x",
    "01-SERVER",
    "01_SERVER",
    "undefined",
  ]) {
    const plain = id === "undefined";
    assert.equal(guestHome(id), plain ? "/server/undefined" : null, id);
    if (plain) continue;

    for (const path of ["/", "/friends", `/server/${id}`, "/server/01SERVER"]) {
      assert.equal(
        guestRedirectFor(path, id),
        null,
        JSON.stringify([id, path]),
      );
    }
    assert.equal(
      guestAllowsChannel({ type: "TextChannel", serverId: id }, id),
      false,
      JSON.stringify(id),
    );
  }

  // Not a string at all (a caller that got past the types)
  for (const id of [null, 0, 1, true, {}, ["01SERVER"]]) {
    assert.equal(guestHome(id as never), null);
    assert.equal(guestRedirectFor("/friends", id as never), null);
  }
});

test("a text channel of the guest's server is allowed", () => {
  const type = "TextChannel";
  assert.equal(guestAllowsChannel({ type, serverId: SERVER }, SERVER), true);
  assert.equal(guestAllowsChannel({ type, serverId: OTHER }, OTHER), true);
});

test("a text channel with voice switched on is allowed like any other", () => {
  // There is no separate voice channel type. The channel a guest is put into
  // a call in is a TextChannel, and its page has to stay open.
  const voice = { type: "TextChannel", serverId: SERVER, isVoice: true };
  assert.equal(guestAllowsChannel(voice, SERVER), true);
  // Voice does not open a channel of another server
  assert.equal(guestAllowsChannel(voice, OTHER), false);
  assert.equal(
    guestAllowsChannel({ ...voice, serverId: OTHER }, SERVER),
    false,
  );
});

test("a voice channel type of its own is not allowed", () => {
  // Not a type stoat.js has. If one is ever added it stays closed to guests
  // until it is listed in the policy.
  const voice = { type: "VoiceChannel", serverId: SERVER, isVoice: true };
  assert.equal(guestAllowsChannel(voice, SERVER), false);
  assert.equal(guestAllowsChannel({ type: "VoiceChannel" }, SERVER), false);
});

test("a forum is not allowed, even one of the guest's server", () => {
  // Forums are closed to guests in v1, like threads
  const type = "Forum";
  assert.equal(guestAllowsChannel({ type, serverId: SERVER }, SERVER), false);
  assert.equal(guestAllowsChannel({ type, serverId: OTHER }, OTHER), false);
  assert.equal(guestAllowsChannel({ type }, SERVER), false);
});

test("a channel of another server is not allowed", () => {
  for (const type of ["TextChannel", "Forum"]) {
    for (const serverId of [
      OTHER,
      "01SERVERX",
      "01SERVE",
      "01server",
      " 01SERVER",
      "01SERVER ",
      "",
      undefined,
    ]) {
      assert.equal(
        guestAllowsChannel({ type, serverId }, SERVER),
        false,
        JSON.stringify([type, serverId]),
      );
    }
  }
});

test("forums, threads, DMs, groups and Saved Notes are not allowed", () => {
  for (const type of [
    "Forum",
    "Thread",
    "DirectMessage",
    "Group",
    "SavedMessages",
    // not a type the client has; closed like any other unknown one
    "VoiceChannel",
    "textchannel",
    "TEXTCHANNEL",
    "forum",
    "TextChannel ",
    "",
    undefined,
  ]) {
    // Even when it claims the guest's server
    assert.equal(
      guestAllowsChannel({ type, serverId: SERVER }, SERVER),
      false,
      JSON.stringify(type),
    );
    assert.equal(guestAllowsChannel({ type }, SERVER), false);
  }

  assert.equal(guestAllowsChannel({}, SERVER), false);
});

test("a channel that is not loaded yet is allowed for now", () => {
  assert.equal(guestAllowsChannel(undefined, SERVER), true);
  assert.equal(guestAllowsChannel(undefined, undefined), true);
  assert.equal(guestAllowsChannel(undefined, ""), true);
});

test("a loaded channel is not allowed while the server is unknown", () => {
  for (const id of [undefined, ""]) {
    // A DM has no server either; the two must not match on that
    assert.equal(guestAllowsChannel({ type: "DirectMessage" }, id), false);
    assert.equal(guestAllowsChannel({ type: "TextChannel" }, id), false);
    assert.equal(
      guestAllowsChannel({ type: "TextChannel", serverId: id }, id),
      false,
    );
    assert.equal(
      guestAllowsChannel({ type: "TextChannel", serverId: SERVER }, id),
      false,
    );
  }
});

test("the settings pages a guest keeps", () => {
  // Ids as in components/app/interface/settings/UserSettings.tsx
  assert.deepEqual(
    [...GUEST_SETTINGS_PAGES],
    ["appearance", "voice", "language", "terms", "privacy_policy", "logout"],
  );

  for (const id of [
    "appearance",
    "voice",
    "language",
    "terms",
    "privacy_policy",
    "logout",
  ]) {
    assert.equal(guestSettingsPageAllowed(id), true, id);
  }
});

test("every other settings page is hidden from a guest", () => {
  // Every other entry id in UserSettings.tsx
  const hidden = [
    "account",
    "profile",
    "referrals",
    "supporter",
    "cipher",
    "prot",
    "sessions",
    "connections",
    "privacy",
    "security",
    "remote_control",
    "streamer",
    "subscribe",
    "notifications",
    "video",
    "overlay",
    "keybinds",
    "native",
    "bots",
    "advanced",
    "donate",
    "changelog",
    "feedback",
    "take_it_down",
  ];
  assert.equal(hidden.length, 24);

  for (const id of [
    ...hidden,
    // near-misses and ids that do not exist
    "audio",
    "privacy-policy",
    "privacyPolicy",
    "Appearance",
    "LOGOUT",
    "logout ",
    " voice",
    "voice/video",
    "languages",
    "term",
    "",
    "toString",
    "length",
    "0",
  ]) {
    assert.equal(guestSettingsPageAllowed(id), false, JSON.stringify(id));
  }
});

test("the settings list cannot be changed by a caller", () => {
  assert.ok(Object.isFrozen(GUEST_SETTINGS_PAGES));
  assert.throws(() => (GUEST_SETTINGS_PAGES as string[]).push("account"));
  assert.equal(guestSettingsPageAllowed("account"), false);
});
