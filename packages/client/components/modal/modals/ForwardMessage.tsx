import { For, Show, createMemo, createSignal, onMount } from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import type { Channel } from "stoat.js";
import { EncryptedOnlyBlockedError } from "stoat.js";

import { styled } from "styled-system/jsx";

import { useClient, useE2EE } from "@revolt/client";
import { dmMarks } from "@revolt/client/dmMarks";
import {
  buildPlainWriteInput,
  settleDmMarksFor,
} from "@revolt/client/encryptedOnlyGuard";
import { useError } from "@revolt/i18n";
import { useState } from "@revolt/state";
import { Column, Dialog, DialogProps } from "@revolt/ui";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

import { useModals } from "..";
import { Modals } from "../types";

import { writeRefusal } from "./encryptedOnlyModals";

/**
 * Submit-time forward rule. Forwards are server-mediated plaintext, so a
 * destination is allowed only without E2EE (web), for a channel type that
 * can never be E2EE (`mode === null`), or on an authoritative "plaintext"
 * verdict. Anything else — including no verdict at all and "unconfirmed"
 * (a group with no local row whose plaintext could not be proven) — is
 * refused. A native error never reaches this: the caller refuses on a throw.
 */
function forwardDestinationAllowed(hasE2EE: boolean, mode: unknown): boolean {
  return !hasE2EE || mode === null || mode === "plaintext";
}

/**
 * Modal to forward a message to another channel. The server copies an
 * immutable snapshot of the original (verifying this user can actually
 * read it) — later edits or deletion of the original do not propagate.
 */
export function ForwardMessageModal(
  props: DialogProps & Modals & { type: "forward_message" },
) {
  const { t } = useLingui();
  const client = useClient();
  const state = useState();
  const e2ee = useE2EE();
  const err = useError();
  const { showError } = useModals();

  /**
   * Encrypted-only chats: why a forward into this destination is refused,
   * or `null`. Such a destination stays listed, disabled, with the reason.
   * A direct message that looks encrypted counts as marked until the
   * marks answer (the `kind` passed to the facts), so they are asked on
   * open and again at submit.
   */
  const forwardRefusal = (channel: Channel) =>
    writeRefusal(
      "forward",
      buildPlainWriteInput(client(), channel, { kind: "forward" }),
    );
  onMount(() => void dmMarks().confirmOff());

  const [query, setQuery] = createSignal("");
  const [selected, setSelected] = createSignal<Channel | undefined>();
  const [pending, setPending] = createSignal(false);

  const selectedRefusal = createMemo(() => {
    const destination = selected();
    return destination ? forwardRefusal(destination) : null;
  });

  /**
   * Whether a channel is in an E2EE conversation (forwards are
   * server-mediated plaintext, so encrypted destinations are excluded —
   * same conversation-id rule as the composer: peer user id for DMs,
   * channel id for groups). This reads the cached indicator and only trims
   * the list; it is never the authority — `forward()` re-checks natively.
   */
  const isEncryptedDestination = (channel: Channel) => {
    const conversationId =
      channel.type === "DirectMessage" ? channel.recipient?.id : channel.id;
    if (!conversationId) return false;
    const mode = e2ee?.sendModes.get(conversationId);
    return (
      mode === "encrypt" || mode === "blocked" || mode === "peer_downgraded"
    );
  };

  const candidates = createMemo(() => {
    const search = query().toLowerCase();
    return [...client().channels.values()]
      .filter(
        (channel) =>
          ["TextChannel", "Group", "DirectMessage", "SavedMessages"].includes(
            channel.type,
          ) &&
          channel.havePermission("SendMessage") &&
          // A forward is readable by the server, so it can't go into any
          // channel of a Protected server
          !channel.server?.protectedMode &&
          !isEncryptedDestination(channel),
      )
      .filter((channel) => {
        if (!search) return true;
        const label = channelLabel(channel).toLowerCase();
        return (
          label.includes(search) ||
          channel.server?.name?.toLowerCase().includes(search)
        );
      })
      .sort((a, b) => channelLabel(a).localeCompare(channelLabel(b)))
      .slice(0, 50);
  });

  function channelLabel(channel: Channel): string {
    if (channel.type === "SavedMessages") return t`Saved Notes`;
    return channel.displayName ?? channel.name ?? channel.id;
  }

  const previewText = () =>
    props.message.forwarded?.content ??
    props.message.content ??
    t`Attachments`;

  async function forward() {
    const destination = selected();
    if (!destination || pending()) return;

    setPending(true);
    try {
      // The policy again at submit, once the marks answered (bounded),
      // before any native call or request
      await settleDmMarksFor(client(), destination, "forward");
      const refused = forwardRefusal(destination);
      if (refused) {
        setSelected(undefined);
        showError(new EncryptedOnlyBlockedError(refused));
        return;
      }

      // Authoritative re-check at submit time: a fresh native verdict, with
      // the plaintext proof for a group that has no local row yet. A throw
      // or any verdict other than plaintext refuses the forward.
      let mode: unknown;
      try {
        mode = e2ee
          ? await e2ee.sendModeNowFor(destination, { proof: true })
          : null;
      } catch {
        setSelected(undefined);
        showError(
          t`Encryption status could not be verified. Nothing was sent.`,
        );
        return;
      }
      if (!forwardDestinationAllowed(!!e2ee, mode)) {
        setSelected(undefined);
        showError(
          t`The forward keeps a copy of the message as it is right now — later edits or deletion of the original won't change it. Encrypted conversations can't receive forwards.`,
        );
        return;
      }

      // A disappearing timer is picked in the destination's composer, and
      // the server's forward route cannot carry one: refused, never sent
      // as a permanent copy. Read after the last wait, right before the
      // request, so a timer picked meanwhile still refuses.
      if (state.draft.draftTimer(destination.id) !== null) {
        setSelected(undefined);
        showError(new Error(t`This message could not be sent with a timer.`));
        return;
      }

      await props.message.forwardTo(destination);
      props.onClose();
    } catch (error) {
      showError(error);
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      show={props.show}
      onClose={props.onClose}
      title={<Trans>Forward message</Trans>}
      actions={[
        { text: <Trans>Cancel</Trans> },
        {
          text: <Trans>Forward</Trans>,
          onClick: () => {
            void forward();
            return false;
          },
          isDisabled: !selected() || pending() || !!selectedRefusal(),
        },
      ]}
      isDisabled={pending()}
    >
      <Column>
        <Preview>
          <Symbol size={16}>forward</Symbol>
          <PreviewText>{previewText()}</PreviewText>
        </Preview>

        <SearchInput
          value={query()}
          placeholder={t`Search for a channel or conversation…`}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />

        <Candidates>
          <For each={candidates()}>
            {(channel) => {
              const refusal = createMemo(() => forwardRefusal(channel));
              return (
                <Candidate
                  type="button"
                  disabled={!!refusal()}
                  data-selected={selected()?.id === channel.id || undefined}
                  onClick={() => {
                    if (!refusal()) setSelected(channel);
                  }}
                >
                  <Symbol size={18}>
                    {channel.type === "TextChannel"
                      ? "tag"
                      : channel.type === "Group"
                        ? "group"
                        : channel.type === "SavedMessages"
                          ? "bookmark"
                          : "alternate_email"}
                  </Symbol>
                  <CandidateText>
                    <CandidateName>{channelLabel(channel)}</CandidateName>
                    <Show when={refusal()}>
                      {(reason) => (
                        <CandidateReason>
                          {err(new EncryptedOnlyBlockedError(reason()))}
                        </CandidateReason>
                      )}
                    </Show>
                  </CandidateText>
                  <Show when={channel.server}>
                    <CandidateServer>{channel.server!.name}</CandidateServer>
                  </Show>
                </Candidate>
              );
            }}
          </For>
          <Show when={candidates().length === 0}>
            <Empty>
              <Trans>No channels found</Trans>
            </Empty>
          </Show>
        </Candidates>

        <Hint>
          <Symbol size={16}>info</Symbol>
          <Trans>
            The forward keeps a copy of the message as it is right now —
            later edits or deletion of the original won't change it.
            Encrypted conversations can't receive forwards.
          </Trans>
        </Hint>
      </Column>
    </Dialog>
  );
}

const Preview = styled("div", {
  base: {
    display: "flex",
    gap: "var(--gap-sm)",
    alignItems: "flex-start",
    padding: "10px 12px",
    borderRadius: "8px",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface-variant)",
    fontSize: "0.85rem",
  },
});

const PreviewText = styled("span", {
  base: {
    maxHeight: "60px",
    overflow: "hidden",
    overflowWrap: "anywhere",
  },
});

const SearchInput = styled("input", {
  base: {
    padding: "10px 12px",
    borderRadius: "8px",
    background: "var(--md-sys-color-surface-container-high)",
    border: "1px solid var(--md-sys-color-outline-variant)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "0.9rem",
    "&:focus": {
      outline: "none",
      borderColor: "var(--md-sys-color-primary)",
    },
  },
});

const Candidates = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    maxHeight: "260px",
    overflowY: "auto",
  },
});

const Candidate = styled("button", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    padding: "8px 10px",
    borderRadius: "8px",
    textAlign: "left",
    color: "var(--md-sys-color-on-surface)",
    cursor: "pointer",
    "&:hover": {
      background: "var(--md-sys-color-surface-container-high)",
    },
    "&[data-selected]": {
      background: "var(--md-sys-color-primary-container)",
      color: "var(--md-sys-color-on-primary-container)",
    },
    "&:disabled": {
      opacity: 0.6,
      cursor: "not-allowed",
      background: "transparent",
    },
  },
});

const CandidateText = styled("span", {
  base: {
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    minWidth: 0,
  },
});

const CandidateReason = styled("span", {
  base: {
    fontSize: "0.75rem",
    color: "var(--md-sys-color-on-surface-variant)",
    whiteSpace: "normal",
  },
});

const CandidateName = styled("span", {
  base: {
    flexGrow: 1,
    fontSize: "0.9rem",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
});

const CandidateServer = styled("span", {
  base: {
    fontSize: "0.75rem",
    color: "var(--md-sys-color-on-surface-variant)",
    whiteSpace: "nowrap",
  },
});

const Empty = styled("div", {
  base: {
    padding: "16px",
    textAlign: "center",
    fontSize: "0.85rem",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

const Hint = styled("div", {
  base: {
    display: "flex",
    gap: "var(--gap-sm)",
    alignItems: "flex-start",
    padding: "10px 12px",
    borderRadius: "8px",
    fontSize: "0.8125rem",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});
