import { createMemo, createSignal, For } from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";

import { useClient } from "@revolt/client";
import { attachE2EESendOptions, newMid } from "@revolt/client/e2eeEphemeral";
import { inviteUrl } from "@revolt/common";
import { useState } from "@revolt/state";
import {
  enforceSentTimer,
  isTimerNotHonored,
  serverTimerFields,
} from "@revolt/state/stores/Draft";
import {
  Avatar,
  Checkbox,
  Column,
  Dialog,
  DialogProps,
  TextField,
} from "@revolt/ui";

import { useModals } from "..";
import { Modals } from "../types";

/** The encryption bridge's refusal of a send as asked, read by shape */
function timedRefusal(error: unknown): boolean {
  const { name, kind } = (error ?? {}) as { name?: unknown; kind?: unknown };
  return name === "E2EESendError" && kind === "refused";
}

/**
 * Invite one or more friends to a server by DMing them an invite link
 */
export function InviteToServerModal(
  props: DialogProps & Modals & { type: "invite_to_server" },
) {
  const { t } = useLingui();
  const client = useClient();
  const state = useState();
  const { showError } = useModals();

  const [selected, setSelected] = createSignal<string[]>([]);
  const [filter, setFilter] = createSignal("");
  const [pending, setPending] = createSignal(false);

  const filterLowercase = createMemo(() => filter().toLowerCase());

  const friends = createMemo(() =>
    client()
      .users.filter((user) => user.relationship === "Friend")
      .filter((user) =>
        user.displayName.toLowerCase().includes(filterLowercase()),
      )
      .toSorted((a, b) => a.displayName.localeCompare(b.displayName)),
  );

  function toggle(userId: string) {
    setSelected((prev) =>
      prev.includes(userId)
        ? prev.filter((id) => id !== userId)
        : [...prev, userId],
    );
  }

  async function onSubmit() {
    if (selected().length === 0) return;
    setPending(true);

    try {
      // Find a channel in this server we can invite from
      const channel = props.server.orderedChannels
        .find((cat) =>
          cat.channels.find((ch) => ch.havePermission("InviteOthers")),
        )
        ?.channels.find((ch) => ch.havePermission("InviteOthers"));

      if (!channel) {
        showError(new Error(t`No channels available to create an invite for.`));
        return;
      }

      // Create one invite code shared across all DMs
      const invite = await channel.createInvite();
      const link = inviteUrl(invite._id);

      // DM each selected friend the invite link. A disappearing timer picked
      // in that DM goes with it, either way the send goes: an encrypted DM
      // sends it timed or refuses it; a plain DM carries the server's timer
      // (Slice 2), and one the server sent without it is deleted at once.
      // Never untimed.
      const selectedIds = selected();
      for (const userId of selectedIds) {
        const user = client().users.get(userId);
        if (!user) continue;
        const dm = await user.openDM();
        const ttlS = state.draft.draftTimer(dm.id);
        try {
          const sent = await dm.sendMessage(
            ttlS === null
              ? link
              : attachE2EESendOptions(
                  { content: link, ...serverTimerFields(dm, ttlS) },
                  { mid: newMid(), ttlS },
                ),
          );
          await enforceSentTimer(client(), sent, ttlS);
        } catch (err) {
          if (isTimerNotHonored(err)) {
            showError(
              new Error(
                err.deleted
                  ? t`This server cannot send disappearing messages yet. The message was deleted.`
                  : t`This server cannot send disappearing messages yet, and the message could not be deleted. Delete it yourself.`,
              ),
            );
            return;
          }
          if (!timedRefusal(err)) throw err;
          const name = user.displayName;
          showError(
            new Error(
              t`The invite to ${name} could not be sent with the disappearing timer picked in your chat. Turn off the timer there to send it.`,
            ),
          );
          return;
        }
      }

      props.onClose();
    } catch (err) {
      showError(err);
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      minWidth={420}
      show={props.show}
      onClose={props.onClose}
      title={<Trans>Invite Friends to {props.server.name}</Trans>}
      actions={[
        { text: <Trans>Cancel</Trans> },
        {
          text: <Trans>Send Invites</Trans>,
          onClick: () => {
            onSubmit();
            return false;
          },
          isDisabled: selected().length === 0 || pending(),
        },
      ]}
      isDisabled={pending()}
    >
      <Column>
        <TextField
          value={filter()}
          variant="filled"
          placeholder={t`Search friends...`}
          onKeyUp={(e) => setFilter(e.currentTarget.value)}
        />
        <Column>
          {/* `friends()` is reactive and filtered by the search box above, so
              this is the case the rule is actually about: with Array#map,
              every keystroke rebuilds every row's DOM. */}
          <For each={friends()}>
            {(user) => (
              <a
                style={{
                  display: "flex",
                  "align-items": "center",
                  gap: "var(--gap-md)",
                  padding: "8px 12px",
                  "border-radius": "var(--borderRadius-md)",
                  cursor: "pointer",
                  background: selected().includes(user.id)
                    ? "var(--md-sys-color-secondary-container)"
                    : "transparent",
                }}
                onClick={() => toggle(user.id)}
              >
                <Avatar
                  src={user.animatedAvatarURL}
                  fallback={user.displayName}
                  size={32}
                />
                <span style={{ flex: 1 }}>{user.displayName}</span>
                <Checkbox checked={selected().includes(user.id)} />
              </a>
            )}
          </For>
        </Column>
      </Column>
    </Dialog>
  );
}
