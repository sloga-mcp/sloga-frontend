// Unit spec for the guest account policy: run with Node's built-in runner:
//   node --test --conditions=browser components/client/guestPolicy.test.ts
// Declared test count: 16. A run that reports another number did not run
// this file as written.
// Focus: days left round up and never go below 0, only user mentions and
// reply pings count against the cap, a plain word with a dot is not a link,
// and too many mentions is reported before a link.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  GUEST_MAX_MENTIONS,
  guestDaysLeft,
  guestMentionCount,
  guestSendBlock,
  guestTextHasLink,
  isGuestUser,
  socialActionsHidden,
} from "./guestPolicy.ts";

// Kept as its own numbers on purpose: the spec must not read its expected
// values out of the module it is checking
const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

// 26 character ids, the way the server writes them
const ALICE = "01HZX3V5K8Q2M4N6P7R9S0T1VW";
const BOB = "01FD58YK5W7QRV5H3D64KTQYX3";
const ROLE = "01HZXAMPLE0000000000000000";

const at = (ms: number) => new Date(NOW + ms);

// Text the server treats as a link
const LINKS = [
  "http://example.com",
  "https://example.com",
  "see https://example.com/a?b=c#d for more",
  "HTTPS://EXAMPLE.COM",
  "Http://example.com",
  "no space:https://example.com",
  "[label](https://example.com)",
  "<https://example.com>",
  "line one\nhttp://example.com",
  "https://",
  "www.example.com",
  "go to www.example.com now",
  "WWW.EXAMPLE.COM",
  "line one\nwww.example.com",
  "(www.example.com)",
  "[label](www.example.com)",
  "a,www.example.com",
];

// Text that only looks like one
const NOT_LINKS = [
  "",
  "hello",
  "e.g. this",
  "example.com",
  "sub.example.co.uk",
  "file.tar.gz",
  "v1.2.3",
  "end of sentence.Next one",
  "http",
  "https",
  "http:/example.com",
  "http//example.com",
  "htps://example.com",
  "mailto:someone@example.com",
  "www",
  "www.",
  "www. example",
  "www example.com",
  "awww.that is sweet",
  "ewww...",
  "1www.example",
  `<@${ALICE}> hello`,
  "@everyone",
];

test("only guest === true makes a guest", () => {
  assert.equal(isGuestUser({ guest: true }), true);

  assert.equal(isGuestUser({ guest: false }), false);
  assert.equal(isGuestUser({ guest: undefined }), false);
  assert.equal(isGuestUser({}), false);
  assert.equal(isGuestUser(null), false);
  assert.equal(isGuestUser(undefined), false);
});

test("a truthy guest field that is not true does not make a guest", () => {
  // The wire carries an object under `guest`; only the hydrated boolean counts
  const raw = { guest: { expires_at: "2027-01-01T00:00:00Z", server: "S" } };
  assert.equal(isGuestUser(raw as unknown as { guest?: boolean }), false);
  assert.equal(
    isGuestUser({ guest: 1 } as unknown as { guest?: boolean }),
    false,
  );
  assert.equal(
    isGuestUser({ guest: "true" } as unknown as { guest?: boolean }),
    false,
  );
});

test("social actions are hidden when either side is a guest", () => {
  assert.equal(socialActionsHidden(true, false), true);
  assert.equal(socialActionsHidden(false, true), true);
  assert.equal(socialActionsHidden(true, true), true);
  assert.equal(socialActionsHidden(false, false), false);
});

/** How far behind the server the device clock may be (guestPolicy.ts) */
const SKEW = 5 * 60_000;

test("days left round up to whole days", () => {
  assert.equal(guestDaysLeft(at(1), NOW), 1);
  assert.equal(guestDaysLeft(at(DAY - 1), NOW), 1);
  assert.equal(guestDaysLeft(at(DAY), NOW), 1);
  assert.equal(guestDaysLeft(at(DAY + SKEW + 1), NOW), 2);
  assert.equal(guestDaysLeft(at(DAY * 1.5), NOW), 2);
  assert.equal(guestDaysLeft(at(DAY * 7), NOW), 7);
  assert.equal(guestDaysLeft(at(DAY * 7 - 1), NOW), 7);
  assert.equal(guestDaysLeft(at(DAY * 7 + SKEW + 1), NOW), 8);
});

// 2026-12-09: a brand-new 7-day pass showed "8 days left" because the
// browser clock ran a little behind the server's.
test("a new 7-day pass reads 7 days with the clock a little behind", () => {
  for (const behind of [1, 1_000, 60_000, SKEW]) {
    assert.equal(guestDaysLeft(at(DAY * 7 + behind), NOW), 7, `${behind}`);
  }
  // Any time left is at least one day, even inside the tolerance.
  assert.equal(guestDaysLeft(at(SKEW), NOW), 1);
  assert.equal(guestDaysLeft(at(SKEW - 1), NOW), 1);
});

test("a pass that has ended, or ends right now, has 0 days left", () => {
  // strict equality, so -0 would fail here
  assert.equal(guestDaysLeft(at(0), NOW), 0);
  assert.equal(guestDaysLeft(at(-1), NOW), 0);
  assert.equal(guestDaysLeft(at(-DAY / 2), NOW), 0);
  assert.equal(guestDaysLeft(at(-DAY), NOW), 0);
  assert.equal(guestDaysLeft(at(-DAY * 30), NOW), 0);
  assert.equal(guestDaysLeft(new Date(0), NOW), 0);
});

test("an unknown expiry has no days left to show", () => {
  assert.equal(guestDaysLeft(undefined, NOW), undefined);
  assert.equal(guestDaysLeft(new Date(NaN), NOW), undefined);
  assert.equal(guestDaysLeft(new Date("not a date"), NOW), undefined);
  assert.equal(guestDaysLeft(at(DAY), NaN), undefined);
  assert.equal(guestDaysLeft(null as unknown as undefined, NOW), undefined);
  // an ISO string that was never turned into a Date
  assert.equal(
    guestDaysLeft("2027-01-01T00:00:00Z" as unknown as Date, NOW),
    undefined,
  );
});

test("the mention cap is one", () => {
  assert.equal(GUEST_MAX_MENTIONS, 1);
});

test("every user mention in the text counts", () => {
  assert.equal(guestMentionCount("", 0), 0);
  assert.equal(guestMentionCount("hello there", 0), 0);
  assert.equal(guestMentionCount(`<@${ALICE}>`, 0), 1);
  assert.equal(guestMentionCount(`hi <@${ALICE}>, how are you`, 0), 1);
  assert.equal(guestMentionCount(`<@${ALICE}> and <@${BOB}>`, 0), 2);
  assert.equal(guestMentionCount(`<@${ALICE}><@${BOB}>`, 0), 2);
  assert.equal(guestMentionCount(`<@${ALICE}>\n<@${BOB}>\n<@${ALICE}>`, 0), 3);
});

test("the same user mentioned twice counts twice", () => {
  assert.equal(guestMentionCount(`<@${ALICE}> <@${ALICE}>`, 0), 2);
});

test("role mentions, @everyone and near misses do not count", () => {
  for (const text of [
    `<%${ROLE}>`,
    "@everyone",
    "@online",
    "@alice",
    `<#${ALICE}>`,
    `:${ALICE}:`,
    "<@>",
    "<@nobody>",
    `<@${ALICE}`,
    `@${ALICE}>`,
    `< @${ALICE}>`,
    `<@ ${ALICE}>`,
    // one character short, one too many
    `<@${ALICE.slice(1)}>`,
    `<@${ALICE}0>`,
    // I, L, O and U are not id characters, and ids are upper case
    `<@${"I".repeat(26)}>`,
    `<@${ALICE.toLowerCase()}>`,
    "someone@example.com",
  ]) {
    assert.equal(guestMentionCount(text, 0), 0, text);
  }

  // ...and they do not hide a real one next to them
  assert.equal(
    guestMentionCount(`<%${ROLE}> @everyone <@${ALICE}> <@nobody>`, 0),
    1,
  );
});

test("reply pings add to the count", () => {
  assert.equal(guestMentionCount("", 1), 1);
  assert.equal(guestMentionCount("hello", 2), 2);
  assert.equal(guestMentionCount(`<@${ALICE}>`, 1), 2);
  assert.equal(guestMentionCount(`<@${ALICE}> <@${BOB}>`, 3), 5);
});

test("a reply ping count that makes no sense adds nothing", () => {
  assert.equal(guestMentionCount(`<@${ALICE}>`, -1), 1);
  assert.equal(guestMentionCount(`<@${ALICE}>`, NaN), 1);
  assert.equal(guestMentionCount(`<@${ALICE}>`, Infinity), 1);
  assert.equal(
    guestMentionCount(`<@${ALICE}>`, undefined as unknown as number),
    1,
  );
  // counting twice in a row gives the same answer (no state kept between calls)
  assert.equal(guestMentionCount(`<@${ALICE}> <@${BOB}>`, 0), 2);
  assert.equal(guestMentionCount(`<@${ALICE}> <@${BOB}>`, 0), 2);
});

test("http://, https:// and a www. token are links", () => {
  // A loop over an empty list would pass without checking anything
  assert.ok(LINKS.length >= 15);

  for (const text of LINKS) {
    assert.equal(guestTextHasLink(text), true, JSON.stringify(text));
    // asked again, the answer is the same
    assert.equal(guestTextHasLink(text), true, JSON.stringify(text));
  }
});

test("plain words with dots are not links", () => {
  assert.ok(NOT_LINKS.length >= 20);

  for (const text of NOT_LINKS) {
    assert.equal(guestTextHasLink(text), false, JSON.stringify(text));
  }
});

test("more than one mention blocks the send", () => {
  // two in the text
  assert.equal(guestSendBlock(`<@${ALICE}> <@${BOB}>`, 0), "mentions");
  assert.equal(guestSendBlock(`<@${ALICE}> <@${ALICE}>`, 0), "mentions");
  // one in the text and one reply ping
  assert.equal(guestSendBlock(`hi <@${ALICE}>`, 1), "mentions");
  // two reply pings and no text
  assert.equal(guestSendBlock("", 2), "mentions");
  assert.equal(guestSendBlock("thanks both", 2), "mentions");

  // too many mentions is reported before a link
  assert.equal(
    guestSendBlock(`<@${ALICE}> <@${BOB}> https://example.com`, 0),
    "mentions",
  );
  assert.equal(guestSendBlock(`<@${ALICE}> www.example.com`, 1), "mentions");
});

test("a link blocks the send, and everything else goes through", () => {
  assert.equal(guestSendBlock("https://example.com", 0), "link");
  assert.equal(guestSendBlock("look at www.example.com", 0), "link");
  // one mention is within the cap, so the link is what is reported
  assert.equal(guestSendBlock(`<@${ALICE}> http://example.com`, 0), "link");
  assert.equal(guestSendBlock("http://example.com", 1), "link");

  assert.equal(guestSendBlock("", 0), null);
  assert.equal(guestSendBlock("hello", 0), null);
  assert.equal(guestSendBlock(`hi <@${ALICE}>`, 0), null);
  assert.equal(guestSendBlock("replying with a ping", 1), null);
  assert.equal(guestSendBlock(`<%${ROLE}> @everyone <@${ALICE}>`, 0), null);
  assert.equal(guestSendBlock(`<%${ROLE}> <%${ROLE}> @everyone`, 1), null);
  assert.equal(guestSendBlock("example.com is down, e.g. today", 0), null);
});
