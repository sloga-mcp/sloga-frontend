// Specs for the invite channel choice — run with Node's built-in runner:
//   node --conditions=browser --test components/common/lib/inviteChannel.test.ts
//
// All specs are pure. `pickInviteChannel` is fed a plain object shaped like
// the stoat.js server fields it reads, so no Client is constructed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Server } from "stoat.js";

import {
  type InviteChannelCandidate,
  pickInviteChannel,
  pickInviteIndex,
} from "./inviteChannel.ts";

const text = (canInvite = true): InviteChannelCandidate => ({
  type: "TextChannel",
  isVoice: false,
  canInvite,
});
const voice = (canInvite = true): InviteChannelCandidate => ({
  type: "TextChannel",
  isVoice: true,
  canInvite,
});
const forum = (canInvite = true): InviteChannelCandidate => ({
  type: "Forum",
  isVoice: false,
  canInvite,
});
const thread = (canInvite = true): InviteChannelCandidate => ({
  type: "Thread",
  isVoice: false,
  canInvite,
});

describe("pickInviteIndex", () => {
  it("takes a text channel after an earlier forum (cactusstreaming, 12-06)", () => {
    assert.equal(pickInviteIndex([forum(), text()]), 1);
  });

  it("takes the first text channel in sidebar order", () => {
    assert.equal(pickInviteIndex([voice(), text(), text()]), 1);
  });

  it("skips a text channel the member cannot invite to", () => {
    assert.equal(pickInviteIndex([text(false), forum(), text()]), 2);
  });

  it("takes a voice channel before a forum", () => {
    assert.equal(pickInviteIndex([forum(), voice()]), 1);
  });

  it("takes a forum when it is all there is", () => {
    assert.equal(pickInviteIndex([forum(false), forum()]), 1);
  });

  it("never takes a thread", () => {
    assert.equal(pickInviteIndex([thread()]), -1);
  });

  it("answers -1 when the member can invite nowhere", () => {
    assert.equal(pickInviteIndex([text(false), forum(false)]), -1);
    assert.equal(pickInviteIndex([]), -1);
  });
});

describe("pickInviteChannel", () => {
  /**
   * Fake stoat.js server exposing only what `pickInviteChannel` reads.
   * @param categories Channels per category, in sidebar order
   */
  function fakeServer(
    categories: (InviteChannelCandidate & { id: string })[][],
  ): Server {
    return {
      orderedChannels: categories.map((channels) => ({
        channels: channels.map((c) => ({
          id: c.id,
          type: c.type,
          isVoice: c.isVoice,
          havePermission: (permission: string) =>
            permission === "InviteOthers" && c.canInvite,
        })),
      })),
    } as unknown as Server;
  }

  it("looks across categories, in sidebar order", () => {
    const server = fakeServer([
      [{ id: "forum", ...forum() }],
      [
        { id: "locked", ...text(false) },
        { id: "general", ...text() },
      ],
    ]);
    assert.equal(pickInviteChannel(server)?.id, "general");
  });

  it("answers undefined for a server with no channel to invite to", () => {
    assert.equal(pickInviteChannel(fakeServer([])), undefined);
    assert.equal(
      pickInviteChannel(fakeServer([[{ id: "x", ...text(false) }]])),
      undefined,
    );
  });
});
