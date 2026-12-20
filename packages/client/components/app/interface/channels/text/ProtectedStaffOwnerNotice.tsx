import { Show, createEffect } from "solid-js";

import type { Channel } from "stoat.js";
import { styled } from "styled-system/jsx";

import { useClient } from "@revolt/client";
import { staffCopy } from "@revolt/client/protectedStaffCopy";
import { Symbol as MaterialSymbol } from "@revolt/ui/components/utils/Symbol";

/**
 * Staff-owner plan D6 (O4): in a protected channel whose server owner (the
 * seat list's signer) is a Sloga staff account, tell members so, at the top
 * of the message list. `privileged` is public user data: an owner not in
 * the cache (a large server, nobody loaded them yet) is fetched once, only
 * for a protected channel. When the S9 join notice lands it takes this line
 * over.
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
    if (!users || users.get(id)) return;
    users.fetch(id).catch(() => {
      // Not shown, as before; nothing to tell the member
    });
  });
  const shown = () => {
    if (!props.protected) return false;
    const ownerId = props.channel.server?.ownerId;
    if (typeof ownerId !== "string" || ownerId.length === 0) return false;
    return client()?.users.get(ownerId)?.privileged === true;
  };

  return (
    <Show when={shown()}>
      <Notice role="note" data-protected-staff-owner>
        <MaterialSymbol size={20}>info</MaterialSymbol>
        <span>{staffCopy.ownerIsStaff()}</span>
      </Notice>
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

    "& > span": {
      flex: "1 1 200px",
      minWidth: 0,
    },
  },
});
