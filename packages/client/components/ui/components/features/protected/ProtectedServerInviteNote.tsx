import { For, Show } from "solid-js";

import { styled } from "styled-system/jsx";

import { ownerStaffLine } from "@revolt/client/protectedServerCopy";
import { appLimits } from "@revolt/client/protectedServerNotice";
import {
  callsNeedAppCopy,
  inviteCopy,
  textNeedsAppCopy,
} from "@revolt/client/protectedServerNoticeCopy";

import { Symbol } from "../../utils/Symbol";

import { appKindHere } from "./appKindHere";

/**
 * What an invite to a Protected server says before anyone joins: what joining
 * gives, what this app can't do there, and who the owner works for.
 *
 * All of it is the server's word, so it names no check of this device and
 * has a plain shield, never the one that means "checked".
 */
export function ProtectedServerInviteNote(props: {
  /** Undefined: the invite was read and doesn't say. */
  ownerStaff: boolean | undefined;
  /** Without the lines about this app, for the small card in a chat. */
  brief?: boolean;
}) {
  const limits = appLimits(appKindHere());
  const appLines = () =>
    props.brief
      ? []
      : [
          ...(limits.calls ? [callsNeedAppCopy()] : []),
          ...(limits.text ? [textNeedsAppCopy()] : []),
          inviteCopy.oldApp(),
        ];

  return (
    <Note role="note" data-protected-server-invite>
      <Title>
        <Symbol size={18}>shield</Symbol>
        <span>{inviteCopy.title()}</span>
      </Title>
      <span>{inviteCopy.gives()}</span>
      <Show when={ownerStaffLine(props.ownerStaff ?? "not_told")}>
        {(line) => <span>{line()}</span>}
      </Show>
      <For each={appLines()}>{(line) => <span>{line}</span>}</For>
    </Note>
  );
}

const Note = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-sm)",
    minWidth: 0,
    marginTop: "var(--gap-md)",
    padding: "var(--gap-md)",
    borderRadius: "var(--borderRadius-lg)",
    background: "var(--md-sys-color-surface-container-highest)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "0.8125rem",
    lineHeight: 1.4,
    textAlign: "start",
    overflowWrap: "anywhere",
  },
});

const Title = styled("span", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    fontWeight: 600,
  },
});
