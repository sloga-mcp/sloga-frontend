/**
 * The dialogs about a server while the server goes under them, over the real
 * client: `$delete()` with the dialog's own state open.
 *
 *   node --conditions=browser --test \
 *     components/client/serverDialogState.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { createEffect, createRoot } from "solid-js";

import { Client } from "stoat.js";

import {
  seatMember,
  serverDialogView,
  typedNameForm,
} from "./serverDialogState.ts";

const ME = "01J9QCRE7M0000000000000001";
const ANN = "01J9QCRE7M0000000000000002";
const SERVER = "01J9QCRE7M00000000000000S1";

/** Preset, so that the client asks nobody. */
const CONFIG = {
  revolt: "test",
  features: {
    autumn: { enabled: false, url: "" },
    january: { enabled: false, url: "" },
  },
  ws: "ws://127.0.0.1:9",
  app: "",
  vapid: "",
  build: {},
};

function world(name: string) {
  const held = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    get length() {
      return held.size;
    },
    key: (i: number) => [...held.keys()][i] ?? null,
    getItem: (k: string) => held.get(k) ?? null,
    setItem: (k: string, v: string) => void held.set(k, v),
  };
  const client = new Client({ autoReconnect: false }, CONFIG as never);
  const user = (_id: string, username: string) =>
    client.users.getOrCreate(_id, {
      _id,
      username,
      discriminator: "0001",
      relationship: _id === ME ? "User" : "None",
      online: true,
    } as never);
  client.user = user(ME, "me");
  user(ANN, "ann");
  const server = client.servers.getOrCreate(SERVER, {
    _id: SERVER,
    owner: ME,
    name,
    channels: [],
    default_permissions: 1 << 20,
    protected_mode: true,
  } as never);
  const member = client.serverMembers.getOrCreate(
    { server: SERVER, user: ANN },
    {
      _id: { server: SERVER, user: ANN },
      joined_at: "2026-01-01T00:00:00Z",
    } as never,
  );
  return { client, server, member };
}

test("deleting: the name stays for the whole dialog, and nothing throws when the server goes", () => {
  createRoot((dispose) => {
    const { server } = world("  Night   Owls ");
    const { name, isProtected } = serverDialogView(() => server);
    const form = typedNameForm(name);
    const drawn: [string, boolean][] = [];
    createEffect(() => drawn.push([name(), isProtected()]));

    form.setTyped("Night Owl");
    assert.equal(form.matches(), false);
    // White space is compared collapsed on both sides
    form.setTyped(" Night Owls  ");
    assert.equal(form.matches(), true);

    server.$delete();
    assert.equal(server.name, undefined, "the object is empty now");
    assert.equal(name(), "  Night   Owls ");
    assert.equal(isProtected(), true);
    assert.equal(form.matches(), true);
    form.setTyped("something else");
    assert.equal(form.matches(), false);
    for (const [shown, mode] of drawn) {
      assert.equal(shown, "  Night   Owls ");
      assert.equal(mode, true);
    }
    dispose();
  });
});

test("deleting: a name that was never known matches nothing, an empty field least of all", () => {
  createRoot((dispose) => {
    const form = typedNameForm(() => "");
    assert.equal(form.matches(), false);
    form.setTyped("   ");
    assert.equal(form.matches(), false);
    dispose();
  });
});

test("a new channel: a member's rights are not asked for in a server that is gone", () => {
  const { client, server, member } = world("Owls");
  assert.deepEqual(seatMember(server, member), { canView: true, bot: false });
  assert.equal(seatMember(server, undefined), undefined);
  server.$delete();
  // The member is still held, and asking it is what used to throw
  assert.ok(client.serverMembers.getByKey({ server: SERVER, user: ANN }));
  assert.throws(() => member.hasPermission(server, "ViewChannel"));
  assert.equal(seatMember(server, member), undefined);
  // What else that dialog and the owner's page go on reading
  assert.deepEqual(server.channels, []);
  assert.doesNotThrow(() => server.orderedChannels);
});
