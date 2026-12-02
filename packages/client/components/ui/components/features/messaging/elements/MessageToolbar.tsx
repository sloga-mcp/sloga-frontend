import { Show } from "solid-js";

import { cva } from "styled-system/css";
import { styled } from "styled-system/jsx";

import { MessageContextMenu, useMessage } from "@revolt/app";
import { serverActionsBlocked } from "@revolt/app/interface/channels/text/e2eeTranscriptTrust";
import { useClient, useE2EE, useUser } from "@revolt/client";
import { encryptedDeleteChoices } from "@revolt/client/e2eeDeleteMenu";
import { protectedActionsBlocked } from "@revolt/client/protectedShield";
import { useModals } from "@revolt/modal";
import { useState } from "@revolt/state";
import { Ripple } from "@revolt/ui/components/design";
import { iconSize } from "@revolt/ui/components/utils";

import MdDelete from "@material-design-icons/svg/outlined/delete.svg?component-solid";
import MdEdit from "@material-design-icons/svg/outlined/edit.svg?component-solid";
import MdEmojiEmotions from "@material-design-icons/svg/outlined/emoji_emotions.svg?component-solid";
import MdMoreVert from "@material-design-icons/svg/outlined/more_vert.svg?component-solid";
import MdReply from "@material-design-icons/svg/outlined/reply.svg?component-solid";

export function MessageToolbar() {
  const user = useUser();
  const client = useClient();
  const state = useState();
  const { openModal } = useModals();
  const { message, reactPicker } = useMessage();
  const e2ee = useE2EE();

  /**
   * Encrypted messages are local rows, so server actions on them are hidden
   */
  const encrypted = () => !!message && !!e2ee?.isEncryptedMessage(message.id);

  /**
   * Edit and React send new content to the server, so they are also hidden
   * when the conversation itself is encrypted (or may be), even on old
   * plaintext rows
   */
  const contentActionsBlocked = () =>
    encrypted() || serverActionsBlocked(e2ee, message?.channel, user()?.id);

  /**
   * Whether this message is in a Protected channel, server-flagged or
   * pinned on this device (plan D2). Keyed on the CHANNEL, never on
   * `isEncryptedMessage`: reply, react and delete stay; edit is hidden
   * (plan D11). The toolbar has no GIF or sticker button; the hover
   * picker's GIF/sticker reply is hidden in `Message.tsx`.
   */
  const protectedRow = () =>
    !!message && client().isProtectedChannel(message.channelId);

  let reactRef;

  // todo: a11y for buttons; tabindex

  /**
   * Delete the message
   */
  function deleteMessage(ev: MouseEvent) {
    if (encrypted()) return;

    if (ev.shiftKey) {
      message?.delete();
    } else if (message) {
      openModal({
        type: "delete_message",
        message: message,
      });
    }
  }

  /**
   * An encrypted 1:1 DM row has no server copy, so the delete above never
   * applies to it. The toolbar offers "Delete for me", always behind its
   * confirm; "Delete for everyone" is in the message menu.
   */
  const deleteForMeOffered = () =>
    !!message &&
    encryptedDeleteChoices({
      encrypted: encrypted(),
      directMessage: message.channel?.type === "DirectMessage",
      own: !!message.author?.self,
      system: !!message.systemMessage,
      marker: !!e2ee?.rowMarker(message.id),
      canDeleteForMe: !!e2ee?.canDeleteForMe(message),
      canDeleteForEveryone: !!e2ee?.canDeleteForEveryone(message),
    }).forMe;

  /**
   * Ask before deleting this device's copy; there is no shift-click skip
   */
  function deleteForMe() {
    if (!message || !deleteForMeOffered()) return;
    openModal({ type: "delete_message", message, scope: "me" });
  }

  return (
    <Base class="Toolbar">
      <Show when={message?.channel?.havePermission("SendMessage")}>
        <div
          class={tool()}
          onClick={() => state.draft.addReply(message!, user()!.id)}
        >
          <Ripple />
          <MdReply {...iconSize(20)} />
        </div>
      </Show>
      <Show
        when={
          !contentActionsBlocked() && message?.channel?.havePermission("React")
        }
      >
        <div
          ref={reactRef}
          class={tool()}
          onClick={(e) => reactPicker!()?.onClickEmoji(e, reactRef)}
        >
          <Ripple />
          <MdEmojiEmotions {...iconSize(20)} />
        </div>
      </Show>
      <Show
        when={
          !protectedActionsBlocked(protectedRow(), "edit") &&
          !contentActionsBlocked() &&
          message?.author?.self
        }
      >
        <div
          class={tool()}
          onClick={() => state.draft.setEditingMessage(message!)}
        >
          <Ripple />
          <MdEdit {...iconSize(20)} />
        </div>
      </Show>
      <Show
        when={
          !encrypted() &&
          (message?.author?.self ||
            message?.channel?.havePermission("ManageMessages"))
        }
      >
        <div class={tool()} onClick={deleteMessage}>
          <Ripple />
          <MdDelete {...iconSize(20)} />
        </div>
      </Show>
      <Show when={deleteForMeOffered()}>
        <div class={tool()} onClick={deleteForMe}>
          <Ripple />
          <MdDelete {...iconSize(20)} />
        </div>
      </Show>
      <div
        class={tool()}
        use:floating={{
          contextMenu: () => (
            <MessageContextMenu message={message!} reactPicker={reactPicker} />
          ),
          contextMenuHandler: "click",
        }}
      >
        <Ripple />
        <MdMoreVert {...iconSize(20)} />
      </div>
    </Base>
  );
}

const Base = styled("div", {
  base: {
    top: "-18px",
    right: "16px",
    position: "absolute",

    alignItems: "center",

    display: "none",
    overflow: "hidden",
    borderRadius: "var(--borderRadius-xs)",
    boxShadow: "0 0 3px var(--md-sys-color-shadow)",

    fill: "var(--md-sys-color-on-secondary-container)",
    background: "var(--md-sys-color-secondary-container)",

    // Modern: floats above the message with a fine ring and a soft shadow
    _modern: {
      borderRadius: "10px",
      background: "var(--md-sys-color-surface-container-high)",
      boxShadow:
        "inset 0 0 0 1px color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent), 0 10px 24px -8px rgb(0 0 0 / 0.55)",
    },
  },
});

const tool = cva({
  base: {
    cursor: "pointer",
    position: "relative",
    padding: "var(--gap-sm)",
  },
});
