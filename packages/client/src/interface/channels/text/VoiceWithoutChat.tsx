import { Show } from "solid-js";

import type { Channel } from "stoat.js";
import { styled } from "styled-system/jsx";

import { ProtectedServerStaffLine } from "@revolt/app/interface/settings/server/protected/ProtectedServerFacts";
import { useClient } from "@revolt/client";
import { ownerStaffOf } from "@revolt/client/protectedServerCopy";
import { appLimits } from "@revolt/client/protectedServerNotice";
import {
  callsNeedAppCopy,
  voiceCopy,
} from "@revolt/client/protectedServerNoticeCopy";
import { serverSnapshotsOf } from "@revolt/client/protectedServerStore";
import { appKindHere } from "@revolt/ui/components/features/protected/appKindHere";

/**
 * A voice channel without a text chat: one line in the place of its messages
 * and its message box. The line about the owner stands here too, since a call
 * is something they can join, also for someone without a seat.
 */
export function VoiceWithoutChat(props: { channel: Channel }) {
  const client = useClient();
  const callsElsewhere = appLimits(appKindHere()).calls;

  // Said of other people only, and only where this device knows the server
  // as protected
  const staffLine = () => {
    const self = client().user?.id;
    const ownerId = props.channel.server?.ownerId;
    return (
      props.channel.inPinnedServer && !!self && !!ownerId && ownerId !== self
    );
  };
  const ownerStaff = () =>
    ownerStaffOf(serverSnapshotsOf(client())?.reader, props.channel.serverId);

  return (
    <Base data-voice-without-chat>
      <Show when={staffLine()}>
        <ProtectedServerStaffLine ownerStaff={ownerStaff()} />
      </Show>
      <Line role="note">{voiceCopy.noChat()}</Line>
      <Show when={callsElsewhere}>
        <Line role="note">{callsNeedAppCopy()}</Line>
      </Show>
    </Base>
  );
}

/** At the bottom, where the message box is: the call card covers the top. */
const Base = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-md)",
    flexShrink: 0,
    marginTop: "auto",
    paddingBlock: "var(--gap-md)",
  },
});

const Line = styled("div", {
  base: {
    padding: "var(--gap-md)",
    borderRadius: "var(--borderRadius-lg)",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface-variant)",
    fontSize: "0.9rem",
    lineHeight: 1.4,
    overflowWrap: "anywhere",
  },
});
