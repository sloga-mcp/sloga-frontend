/**
 * Protected servers: the snapshot store of a client, on every platform. The
 * policy is `protectedServers.ts`; this file only connects it to the SDK.
 */
import { createSignal } from "solid-js";

import type { Client } from "stoat.js";

import type { E2EEBridge } from "./e2ee";
import { forgetSeatAsked, seatAskStorage } from "./protectedServerNotice.ts";
import { channelServer } from "./protectedServerPolicy.ts";
import {
  type ServerSnapshot,
  type ServerSnapshotReader,
  snapshotFresh,
} from "./protectedServerTypes.ts";
import { ServerSnapshotStore } from "./protectedServers.ts";
import type { ShieldServerFlags } from "./protectedShield";

export interface ServerSnapshots {
  store: ServerSnapshotStore;
  /** The same readings, for screens and shields: reactive (Solid). */
  reader: ServerSnapshotReader;
  /**
   * The servers whose last reading names a channel as theirs. Reactive, and
   * only to that: a channel of an ordinary server asks this too, and is not
   * worked out again with what is read of another server.
   */
  naming(channelId: string): string[];
}

const installed = new WeakMap<Client, ServerSnapshots>();

/** The store installed for a client, if any. */
export function serverSnapshotsOf(client: Client): ServerSnapshots | undefined {
  return installed.get(client);
}

const bridgeOf = (client: Client) => client.e2ee as E2EEBridge | undefined;

/**
 * Whether this app can tell its store about servers and tie channels to
 * them; it has both or neither. False in a browser and in an older app.
 */
const canBind = (client: Client): boolean =>
  bridgeOf(client)?.protectedServerCanBind() === true;

/**
 * Whether it is still open what this device holds of a Protected server: its
 * list is not read, or its store has not answered for this server since the
 * sign-in. A failed answer is none. An app that can't ask never waits for
 * one. Reactive.
 */
export function protectedServerChecking(
  client: Client,
  serverId: string,
): boolean {
  if (client.protectedServers.gate !== "open") return true;
  // Open because the wait was too long, and still not read
  if (bridgeOf(client)?.protectedServerListOwed()) return true;
  if (!canBind(client)) return false;
  const snapshots = serverSnapshotsOf(client);
  snapshots?.reader.now(); // tracked
  return snapshots?.store.pinAnswered(serverId) !== true;
}

/**
 * The Protected servers the SDK ties a channel to: by its thread parent, and
 * every one whose own channel list has it. Most channels have none, and then
 * no other server's list is followed. Reactive.
 */
function claimedBy(client: Client, channelId: string): string[] {
  const pins = client.protectedServers;
  const first = pins.any ? client.pinnedServerOf(channelId) : undefined;
  if (first === undefined) return [];
  const listing = client.servers
    .toList()
    .map((server) => server.id)
    .filter((id) => pins.has(id) && client.isListedBy(id, channelId));
  return [first, ...listing];
}

/**
 * Whether any server the SDK ties a channel to is one of `which`: the one its
 * object names, the one this device remembers, those whose list has it, and
 * the same of its thread parent. Reactive.
 */
export function channelTiedTo(
  client: Client,
  channelId: string,
  which: (serverId: string) => boolean,
): boolean {
  const parent = client.channels.get(channelId)?.parentChannelId;
  const ids = parent ? [channelId, parent] : [channelId];
  const named = ids.flatMap((id) => [
    client.channels.get(id)?.serverId,
    client.protectedServers.serverOf(id),
  ]);
  return (
    named.some((id) => !!id && which(id)) ||
    client.servers
      .toList()
      .some(
        ({ id }) => which(id) && ids.some((one) => client.isListedBy(id, one)),
      )
  );
}

/**
 * The server a channel counts as one of, and whether servers disagree about
 * that (`channelServer`). Reactive.
 */
export function serverOfChannel(
  client: Client,
  channelId: string,
): { serverId: string | null; conflict: boolean } {
  const channel = client.channels.get(channelId);
  return channelServer({
    named: channel?.serverId || null,
    // Of a channel nothing but the id is held of there is no type either
    unnamed: !!channel?.type && !channel.serverId,
    remembered: client.protectedServers.serverOf(channelId) ?? null,
    listed: [
      ...claimedBy(client, channelId),
      ...(serverSnapshotsOf(client)?.naming(channelId) ?? []),
    ],
    pinned: (id) => client.protectedServers.has(id),
  });
}

/** `snapshot` with the channel named as one that servers disagree about. */
const inConflict = (
  serverId: string,
  channelId: string,
  snapshot: ServerSnapshot | undefined,
): ServerSnapshot => {
  const known: ServerSnapshot = snapshot ?? {
    server_id: serverId,
    mode: "protected",
    state: null,
    unknown_state: false,
    slot_cap: null,
    slots_used: null,
    device_cap: null,
    self_seated: false,
    channels: new Map(),
    unreadable: new Set(),
    conflicts: new Map(),
    fetchedAt: 0,
    outdated: true,
  };
  return {
    ...known,
    conflicts: new Map([...known.conflicts, [channelId, "other_server"]]),
  };
};

/**
 * What the shield of a channel needs to know of its server: for every channel
 * of a server this device holds as Protected, undefined for any other one.
 * Reactive: also when the snapshot only got older.
 */
export function protectedShieldServer(
  client: Client,
  channelId: string,
): ShieldServerFlags | undefined {
  const { serverId, conflict } = serverOfChannel(client, channelId);
  if (!serverId || !client.protectedServers.has(serverId)) return undefined;
  const snapshot = serverSnapshotsOf(client)?.reader.snapshotOf(serverId);
  const boundOwner = bridgeOf(client)?.protectedServerBoundOwner(serverId);
  return {
    channelId,
    snapshot: conflict ? inConflict(serverId, channelId, snapshot) : snapshot,
    checking: protectedServerChecking(client, serverId),
    canBind: canBind(client),
    ...(boundOwner === undefined ? {} : { boundOwner }),
  };
}

/**
 * Creates the store for a client and answers how to end it. Before the
 * bridge is built, so that a connection is noted here first.
 */
export function installServerSnapshots(client: Client): () => void {
  let live = true;
  const store = new ServerSnapshotStore({
    fetch: async (serverId) => {
      const [header, value] = client.authenticationHeader;
      const response = await fetch(
        `${client.options.baseURL}/servers/${serverId}/protected_state`,
        { headers: { [header]: value } },
      );
      return {
        status: response.status,
        body: (await response.json().catch(() => null)) as unknown,
      };
    },
    // Those held as Protected and those with a protected channel
    servers: () => {
      const ids = new Set<string>();
      for (const server of client.servers.toList()) {
        if (client.protectedServers.has(server.id)) ids.add(server.id);
      }
      for (const channel of client.channels.toList()) {
        const id = channel.serverId;
        if (id && !ids.has(id) && client.servers.has(id)) {
          if (client.isProtectedChannel(channel.id)) ids.add(id);
        }
      }
      return ids;
    },
    now: () => Date.now(),
    random: () => Math.random(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    log: (msg, info) => console.warn(`[protected] ${msg}`, info),
  });

  /** What this device remembers of a request for a seat there has ended. */
  const forgetAsked = (serverId: string) => {
    const me = client.user?.id;
    if (me) forgetSeatAsked(seatAskStorage(), me, serverId);
  };

  const [version, setVersion] = createSignal(0);
  // The servers that name each channel, for each channel by itself
  const named = new Map<string, ReturnType<typeof namingSignal>>();
  const namingSignal = (channelId: string) =>
    createSignal(store.naming(channelId), {
      equals: (a, b) => a.join() === b.join(),
    });
  store.subscribe((changed) => {
    if (changed !== null) {
      for (const [id, [, set]] of named) set(store.naming(id));
      if (store.snapshotOf(changed)?.self_seated) forgetAsked(changed);
    }
    setVersion((n) => n + 1);
    if (changed !== null || !canBind(client)) return;
    // The store is told about a server with each new snapshot. While it has
    // not answered (it was locked, or the call failed) nothing can be sent
    // there, so the next one does not wait for its turn. Where reading
    // fails, the store's own waits stand.
    if (!bridgeOf(client)?.protectedTextCapable()) return;
    for (const { id } of client.servers.toList()) {
      if (
        client.protectedServers.has(id) &&
        !store.pinAnswered(id) &&
        store.problemOf(id) === undefined &&
        snapshotFresh(store.snapshotOf(id), Date.now())
      ) {
        store.readNow(id);
      }
    }
  });
  const reader: ServerSnapshotReader = {
    snapshotOf: (id) => (version(), store.snapshotOf(id)),
    problemOf: (id) => (version(), store.problemOf(id)),
    now: () => (version(), store.now()),
  };

  client.on("ready", () => {
    if (live) store.connected();
  });
  client.on("disconnected", () => {
    if (live) store.disconnected();
  });
  client.on("serverProtectionChanged", (serverId) => {
    if (live) store.protectionChanged(serverId);
  });
  // Left, or gone. The SDK keeps the old membership with its date when the
  // person joins again before a restart, so the date alone doesn't tell.
  client.on("serverDelete", (server) => {
    if (!live) return;
    store.forget(server.id);
    forgetAsked(server.id);
  });
  client.events.on("event", (event) => {
    // A change of any channel of a server; the store drops what it need not
    // ask about
    if (!live || event.type !== "ProtectedChannelChanged") return;
    if (typeof event.id !== "string") return;
    // Every one that has to do with it, whatever its object says
    const ids = new Set([
      client.channels.get(event.id)?.serverId,
      client.protectedServers.serverOf(event.id),
      ...store.naming(event.id),
    ]);
    for (const id of ids) if (id) store.changed(id);
  });

  installed.set(client, {
    store,
    reader,
    naming: (channelId) => {
      let signal = named.get(channelId);
      if (!signal) named.set(channelId, (signal = namingSignal(channelId)));
      return signal[0]();
    },
  });
  return () => {
    live = false;
    store.dispose();
  };
}
