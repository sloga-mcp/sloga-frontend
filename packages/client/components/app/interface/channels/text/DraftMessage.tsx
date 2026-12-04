import { For, Match, Show, Switch } from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import type { Channel } from "stoat.js";
import { styled } from "styled-system/jsx";

import { useClient, useUser } from "@revolt/client";
import { refusedReasonOf } from "@revolt/client/e2eeEphemeral";
import { refusalErrorOf } from "@revolt/client/encryptedOnlyChat";
import { noticeCopy } from "@revolt/client/protectedCopy";
import { useError } from "@revolt/i18n";
import { Markdown } from "@revolt/markdown";
import { userInformation } from "@revolt/markdown/users";
import { useState } from "@revolt/state";
import {
  type UnsentMessage,
  DRAFT_DELETED_SEND_ERROR,
  DRAFT_NOT_RETRYABLE_SEND_ERROR,
  TIMED_DRAFT_EXPIRED_SEND_ERROR,
  TIMER_NOT_HONORED_SEND_ERROR,
  TIMER_NOT_HONORED_UNDELETED_SEND_ERROR,
} from "@revolt/state/stores/Draft";
import {
  DM_PAUSED_SEND_ERROR,
  FIRST_FILE_NEEDS_TEXT_SEND_ERROR,
} from "@revolt/state/stores/draftSendError";
import {
  Avatar,
  MessageContainer,
  MessageReply,
  SizedContent,
  Text,
  isSlogaStaff,
  typography,
} from "@revolt/ui";
import { DisplayName } from "@revolt/ui/components/features/DisplayName";

import { DraftMessageContextMenu } from "../../../menus/DraftMessageContextMenu";

interface Props {
  draft: UnsentMessage;
  channel: Channel;
  tail?: boolean;
}

/**
 * Unsent message preview
 */
export function DraftMessage(props: Props) {
  const { t } = useLingui();
  const user = useUser();
  const state = useState();
  const client = useClient();
  const errorWords = useError();
  const userInfo = () => userInformation(user(), props.channel.server?.member);

  /**
   * Why the last send failed, in words. Markers are swapped for translated
   * text; any other stored reason is shown as it is.
   * @param stored The entry's `error`
   */
  function sendErrorText(stored: string) {
    if (stored === DM_PAUSED_SEND_ERROR) {
      return t`Your messages to people who aren't your friends are paused while our team reviews your account. You can still message your friends.`;
    }

    // Refused for not being encrypted, or files waiting for a text message:
    // the same words as everywhere else in the app
    const refusal = refusalErrorOf(stored);
    if (refusal) return errorWords(refusal);
    if (stored === FIRST_FILE_NEEDS_TEXT_SEND_ERROR) return errorWords(stored);

    // A timed or encrypted send refused as asked, stored by its reason
    const refused = refusedReasonOf(stored);
    if (refused !== undefined) return refusedText(refused);

    // A message the outbox removed, or will not send again as it is
    if (stored === TIMED_DRAFT_EXPIRED_SEND_ERROR) {
      return t`The timer on this disappearing message ran out before it could be sent, so it was removed.`;
    }
    if (stored === DRAFT_DELETED_SEND_ERROR) {
      return t`This message was deleted before it could be sent, so it was removed.`;
    }
    if (stored === DRAFT_NOT_RETRYABLE_SEND_ERROR) {
      return t`This message can't be sent again as it is.`;
    }

    // A timed message the server sent without its timer: deleted at once,
    // or every delete failed. The composer's modal says the same words.
    if (stored === TIMER_NOT_HONORED_SEND_ERROR) {
      return t`This server cannot send disappearing messages yet. The message was deleted.`;
    }
    if (stored === TIMER_NOT_HONORED_UNDELETED_SEND_ERROR) {
      return t`This server cannot send disappearing messages yet, and the message could not be deleted. Delete it yourself.`;
    }

    return stored;
  }

  /**
   * Words for a send the encrypted path refused (`E2EESendRefusedError`),
   * by reason: the same three sentences the bridge's English fallback has
   * @param reason The stored refusal reason
   */
  function refusedText(reason: string) {
    switch (reason) {
      case "peer_lacks":
        return t`This person's app can't receive disappearing messages yet. Nothing was sent.`;
      case "shell_lacks":
        return t`Update Sloga to send disappearing messages in encrypted chats. Nothing was sent.`;
      default:
        return t`The message could not be encrypted as asked. Nothing was sent.`;
    }
  }

  return (
    <MessageContainer
      tail={
        props.tail && (!props.draft.replies || props.draft.replies.length === 0)
      }
      avatar={<Avatar src={userInfo().avatar} size={36} />}
      timestamp={
        props.draft.status === "sending" ? (
          <Trans>Sending...</Trans>
        ) : props.draft.status === "failed" ? (
          <Trans>Failed to send</Trans>
        ) : (
          <Trans>Unsent message</Trans>
        )
      }
      sendStatus={props.draft.status === "sending" ? "sending" : "failed"}
      username={
        <span class={typography({ class: "label", size: "large" })}>
          <DisplayName
            user={user()}
            member={props.channel.server?.member}
            name={userInfo().username}
            brand={isSlogaStaff(user())}
            animate
          />
        </span>
      }
      header={
        <For each={props.draft.replies}>
          {(reply) => (
            <MessageReply
              message={client().messages.get(reply.id)}
              mention={reply.mention}
            />
          )}
        </For>
      }
      contextMenu={() => (
        <DraftMessageContextMenu draft={props.draft} channel={props.channel} />
      )}
      compact={state.settings.getValue("appearance:compact_mode")}
    >
      <BreakText>
        <Markdown content={props.draft.content!} />
      </BreakText>
      <For each={props.draft.files}>
        {(id) => {
          const file = state.draft.getFile(id);

          /**
           * How far the upload is. A protected file's shell may not say (the
           * Android one never does): no percentage then, rather than 0%.
           */
          const progressText = () => {
            const progress = file.uploadProgress[0]();
            return file.protectedFor && progress === 0
              ? `Uploading file \`${file.file.name}\`...`
              : `Uploading file \`${file.file.name}\`... ${(
                  progress * 100
                ).toFixed()}%`;
          };

          /** A file for a protected channel: uploaded is not yet sent */
          const protectedText = () => {
            const name = file.file.name;
            return file.protectedFile?.uploaded
              ? t`${name} was uploaded`
              : t`${name} was not uploaded`;
          };

          return (
            <>
              {/* Not wrapped in <Trans> on purpose: the catalogs can't be
                  resynced right now and a missing msgid renders as a raw
                  hash. */}
              <Text class="label">
                {props.draft.status !== "sending"
                  ? file.protectedFor
                    ? protectedText()
                    : file.autumnId
                      ? `\`${file.file.name}\` uploaded`
                      : `\`${file.file.name}\` was not uploaded`
                  : file.uploadProcessing[0]()
                    ? `Processing \`${file.file.name}\` on the server...`
                    : progressText()}
              </Text>
              <Switch>
                <Match when={file.dimensions}>
                  <SizedContent
                    width={file.dimensions![0]}
                    height={file.dimensions![1]}
                  >
                    <img src={file.dataUri} />
                  </SizedContent>
                </Match>
              </Switch>
            </>
          );
        }}
      </For>
      {/* A protected message whose files a reload lost: without this a row
          of files alone is blank */}
      <Show when={props.draft.hadFiles && !props.draft.files?.length}>
        <Text class="label">
          {t`This message has files that can no longer be shown here.`}
        </Text>
      </Show>
      <Show when={props.draft.status === "failed" && props.draft.error}>
        {/* Server reasons stay untranslated for the same reason as the upload
            label above. A paused sender, a send refused for not being
            encrypted and files waiting for text get a marker instead, which
            is swapped for translated copy here. */}
        {(error) => <SendError>{sendErrorText(error())}</SendError>}
      </Show>
      {/* A protected send stores a notice kind, never error text. Where the
          files are gone for good, "Try again" would be wrong; one that may
          have been sent still says so. */}
      <Show
        when={props.draft.status === "failed" && props.draft.protectedNotice}
      >
        {(kind) => (
          <SendError>
            {props.draft.filesLost && kind() !== "maybe_unsent"
              ? t`This message can't be sent. Its files are no longer on this device.`
              : noticeCopy(kind(), props.draft.protectedNoticeMax ?? null)}
          </SendError>
        )}
      </Show>
    </MessageContainer>
  );
}

/**
 * Reason the last send attempt failed
 */
const SendError = styled("div", {
  base: {
    color: "var(--md-sys-color-error)",
    fontSize: "0.875em",
    wordBreak: "break-word",
  },
});

/**
 * Break all text and prevent overflow from math blocks
 */
const BreakText = styled("div", {
  base: {
    wordBreak: "break-word",

    "& .math": {
      overflowX: "auto",
      overflowY: "hidden",
      maxHeight: "100vh",
    },
  },
});
