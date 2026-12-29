import { Show, createEffect } from "solid-js";

import type { Channel } from "stoat.js";
import { styled } from "styled-system/jsx";

import { useClient } from "@revolt/client";
import {
  ownerStaffLine,
  ownerStaffOf,
} from "@revolt/client/protectedServerCopy";
import { serverSnapshotsOf } from "@revolt/client/protectedServerStore";
import { staffCopy } from "@revolt/client/protectedStaffCopy";
import { staffOwnerNotice } from "@revolt/client/protectedStaffGrant";
import { Symbol as MaterialSymbol } from "@revolt/ui/components/utils/Symbol";

/**
 * Staff-owner plan D6 (O4): in a protected channel whose server owner (the
 * seat list's signer) is a Sloga staff account, tell members so, at the top
 * of the message list. `privileged` is public user data: an owner not in
 * the cache (a large server, nobody loaded them yet) is fetched once, only
 * for a protected channel. Never shown to the owner itself (live test
 * 2026-12-21). In a Protected server the server's own answer decides, and
 * one that can't be had is said. When the S9 join notice lands it takes this
 * line over.
 */
export function ProtectedStaffOwnerNotice(props: {
  channel: Channel;
  /** The list renders a protected channel transcript. */
  protected: boolean;
}) {
  const client = useClient();
  const ownerId = () => props.channel.server?.ownerId;
  createEffect(() => {
    const id = ownerId();
    const users = client()?.users;
    if (!props.protected || typeof id !== "string" || id.length === 0) return;
    if (id === client()?.user?.id) return;
    if (!users || users.get(id)) return;
    users.fetch(id).catch(() => {
      // Not shown, as before; nothing to tell the member
    });
  });
  const line = () => {
    const ownerId = props.channel.server?.ownerId;
    const pinnedServer = props.channel.inPinnedServer;
    const said = staffOwnerNotice({
      protectedTranscript: props.protected,
      ownerId,
      selfId: client()?.user?.id,
      ownerPrivileged:
        typeof ownerId === "string" && ownerId.length > 0
          ? client()?.users.get(ownerId)?.privileged
          : undefined,
      pinnedServer,
      ownerStaff: ownerStaffOf(
        serverSnapshotsOf(client())?.reader,
        props.channel.serverId,
      ),
    });
    if (said === null) return null;
    // A Protected server says it everywhere in the same words
    return pinnedServer
      ? ownerStaffLine(said === "staff" ? true : said)
      : staffCopy.ownerIsStaff();
  };

  return (
    <Show when={line()}>
      {(text) => (
        <Notice role="note" data-protected-staff-owner>
          <MaterialSymbol size={20}>info</MaterialSymbol>
          <NoticeText>{text()}</NoticeText>
        </Notice>
      )}
    </Show>
  );
}

const Notice = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-md)",
    flexShrink: 0,
    margin: "0 var(--gap-md) var(--gap-sm) 0",
    padding: "var(--gap-sm) var(--gap-md)",
    borderRadius: "var(--borderRadius-lg)",
    fontSize: "0.875em",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
  },
});

/**
 * The notice's text: the rest of the row after the icon, from its start
 * edge. Its own element, since the icon (`Symbol`) is a span too: a rule on
 * every child span let the icon grow as well and pushed the text to the
 * right (live test 2026-12-21).
 */
const NoticeText = styled("span", {
  base: {
    flex: "1 1 auto",
    minWidth: 0,
    textAlign: "start",
  },
});
