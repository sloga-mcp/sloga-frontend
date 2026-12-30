import { createMemo, createSignal } from "solid-js";

import { Capacitor } from "@capacitor/core";

import type { Channel, Server } from "stoat.js";

import { useClient } from "@revolt/client";
import type { E2EEBridge } from "@revolt/client/e2ee";
import { accountName } from "@revolt/client/protectedAccountName";
import {
  outcomeCopy,
  peopleCopy,
  serverFailureCopy,
} from "@revolt/client/protectedServerCopy";
import type {
  BatchOutcome,
  ProtectedServerOwner,
} from "@revolt/client/protectedServerOwner";
import { safetyCodesCompared } from "@revolt/client/protectedServerPolicy";
import { serverSnapshotsOf } from "@revolt/client/protectedServerStore";
import type { ServerLeftOut } from "@revolt/client/protectedServerTypes";
import {
  protectedUiOf,
  useProtectedServer,
} from "@revolt/client/useProtectedChannel";

/** Whether safety codes were compared; null: one's own account, or a bot. */
export type CodesState = ReturnType<typeof safetyCodesCompared> | null;

/** One person as the Sloga window names them, and what is only shown here. */
export interface PersonIdentity {
  /** The account's display name. */
  name: string;
  username: string | null;
  /** The name they have in this server, where it is another one. */
  nickname: string | null;
  avatar: string | undefined;
}

/**
 * What the parts of the "Protected server" page share: the server's answer,
 * its text channels with the lists this device checked, and the owner's work
 * (one at a time). It asks for nothing by itself.
 */
export function useServerPage(server: () => Server) {
  const client = useClient();
  const view = useProtectedServer(() => server().id);
  const bridge = () => client()?.e2ee as E2EEBridge | undefined;
  const ui = () => protectedUiOf(bridge());

  const isOwner = () => {
    const self = client()?.user?.id;
    return !!self && server().ownerId === self;
  };
  const snapshots = () => serverSnapshotsOf(client());
  const snapshot = () => snapshots()?.reader.snapshotOf(server().id);
  const problem = () => snapshots()?.reader.problemOf(server().id);

  const channels = createMemo((): Channel[] =>
    server().channels.filter((c) => client().isProtectedChannel(c.id)),
  );
  const native = (channelId: string) =>
    ui()?.protectedChannels.get(channelId)?.native ?? null;
  const seats = (channelId: string) => {
    // The view changes with every read of the seats
    ui()?.protectedChannels.get(channelId);
    return ui()?.seatsSnapshot(channelId) ?? null;
  };
  /** The people on the list this device checked; null: it has none. */
  const checked = (channelId: string) =>
    native(channelId)?.seat_list?.seats ?? null;

  const channelName = (channelId: string) =>
    client().channels.get(channelId)?.name || peopleCopy.unknownChannel();
  const person = (userId: string): PersonIdentity => {
    const member = client().serverMembers.getByKey({
      server: server().id,
      user: userId,
    });
    const user = client().users.get(userId);
    const account = accountName(userId, user);
    const name = account?.name ?? peopleCopy.unknownPerson();
    const nickname = member?.nickname?.trim();
    return {
      name,
      username: account?.username ?? null,
      nickname: nickname && nickname !== name ? nickname : null,
      avatar: user?.animatedAvatarURL,
    };
  };
  /** For a list of names inside other text. */
  const named = (userId: string): string => {
    const { name, username } = person(userId);
    return username === null ? name : peopleCopy.named(name, username);
  };
  /**
   * By the devices in the channels alone: what this device knows of a private
   * chat can miss a new device, and must not vouch for it.
   */
  const codes = (userId: string): CodesState =>
    userId === client()?.user?.id || client()?.users.get(userId)?.bot
      ? null
      : safetyCodesCompared(
          channels().map((c) => native(c.id)),
          userId,
        );

  /** This device can do the owner's work here. */
  const owner = (): ProtectedServerOwner | null =>
    isOwner() && ui()?.protectedTextCapable() === true
      ? (bridge()?.protectedServerOwner() ?? null)
      : null;

  /**
   * An Android phone that can manage this server and not restore a channel.
   * The words for it must not name a button that never shows here.
   */
  const phoneCantRestore = (): boolean =>
    Capacitor.getPlatform() === "android" &&
    ui()?.protectedRecoveryCapable() !== true;

  const [busy, setBusy] = createSignal(false);
  /** The running work ends in a native window. */
  const [asking, setAsking] = createSignal(false);
  const [failure, setFailure] = createSignal<string | null>(null);
  const [note, setNote] = createSignal<string | null>(null);

  /**
   * One piece of the owner's work, from a press. Answers the channels that
   * did not take the change, or null when it did not start or failed as a
   * whole. `asks`: it needs a yes in a native window.
   */
  async function work(
    step: (owner: ProtectedServerOwner) => Promise<BatchOutcome | void>,
    asks = true,
  ): Promise<ServerLeftOut[] | null> {
    const o = owner();
    if (o === null || busy()) return null;
    setBusy(true);
    setAsking(asks);
    setFailure(null);
    setNote(null);
    try {
      const outcome = await step(o);
      if (!outcome) return [];
      const said = outcomeCopy(outcome);
      setFailure(said.failure);
      setNote(said.note);
      return outcome.progress.leftOut;
    } catch (error) {
      console.error("[protected] server work failed");
      setFailure(serverFailureCopy(error));
      return null;
    } finally {
      setBusy(false);
      snapshots()?.store.readNow(server().id);
    }
  }

  /** From a press: the server and every channel are read again. */
  function refresh() {
    snapshots()?.store.readNow(server().id);
    for (const channel of channels()) view.retryNow(channel.id);
  }

  return {
    server,
    client,
    bridge,
    ui,
    isOwner,
    snapshot,
    problem,
    channels,
    native,
    seats,
    checked,
    channelName,
    person,
    named,
    codes,
    owner,
    phoneCantRestore,
    batch: view.protectedServerBatch,
    busy,
    asking,
    failure,
    note,
    work,
    refresh,
  };
}

export type ServerPage = ReturnType<typeof useServerPage>;
