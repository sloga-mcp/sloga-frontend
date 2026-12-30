import { For, Match, Show, Switch, createSignal } from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import type { Channel } from "stoat.js";
import { css } from "styled-system/css";
import { styled } from "styled-system/jsx";

import { useClient, useUser } from "@revolt/client";
import { uploadProgressOf } from "@revolt/client/e2ee";
import { refusedReasonOf } from "@revolt/client/e2eeEphemeral";
import { refusalErrorOf } from "@revolt/client/encryptedOnlyChat";
import {
  noticeCopy,
  recoveryCopy,
  uploadFailCopy,
  uploadPauseCopy,
  uploadPausedCopy,
  uploadResumableCopy,
} from "@revolt/client/protectedCopy";
import { useProtectedShield } from "@revolt/client/useProtectedChannel";
import { LEGACY_ONE_SHOT } from "@revolt/common/lib/e2eeSizes";
import { useError } from "@revolt/i18n";
import { Markdown } from "@revolt/markdown";
import { userInformation } from "@revolt/markdown/users";
import { useModals } from "@revolt/modal";
import { useState } from "@revolt/state";
import {
  type UnsentMessage,
  DRAFT_DELETED_SEND_ERROR,
  DRAFT_NOT_RETRYABLE_SEND_ERROR,
  LARGE_UPLOAD_LOST_SEND_ERROR,
  LargeUploadResumeError,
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
import { useRecoveryStands } from "@revolt/ui/components/features/protected/ProtectedRecoveryCard";

import {
  DraftMessageContextMenu,
  useDraftRetry,
} from "../../../menus/DraftMessageContextMenu";

import {
  type LargeItemProgress,
  draftUploadView,
  largeIdsOf,
  pauseReasonOf,
} from "./draftUploadView";

interface Props {
  draft: UnsentMessage;
  channel: Channel;
  tail?: boolean;
}

/**
 * Sends a waiting message again, as Retry in its menu does
 */
function RetryButton(
  props: Pick<Props, "draft" | "channel"> & { busy: boolean },
) {
  const retrySend = useDraftRetry(props);
  const busy = () => props.busy;

  return (
    <button
      type="button"
      class={uploadButton}
      disabled={busy()}
      onClick={() => retrySend()}
    >
      <Trans>Retry sending</Trans>
    </button>
  );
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
  /** The channel is this account's own: the owner's words. */
  const ownerUser = () => {
    const self = client()?.user?.id;
    return self !== undefined && props.channel.server?.ownerId === self;
  };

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
    // A large file the engine no longer has: its upload can't resume
    if (stored === LARGE_UPLOAD_LOST_SEND_ERROR) return uploadFailCopy("gone");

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

  const { openModal } = useModals();

  /** Its large encrypted files are uploading; it is not sent until done */
  const uploading = () => props.draft.status === "uploading";

  /** That upload stopped; it can be resumed or discarded */
  const paused = () => props.draft.status === "paused";

  /**
   * A protected message that nothing went wrong with: it can be sent again
   * once this device's own recovery of the channel is done
   */
  const waiting = () =>
    props.draft.status === "unsent" &&
    props.draft.protectedNotice === "recovering";
  const waitingShield = useProtectedShield(() =>
    waiting() ? props.channel.id : undefined,
  );

  /** The recovery stands still until the owner continues or discards it */
  const recoveryStands = useRecoveryStands(() =>
    waiting() ? props.channel.id : undefined,
  );

  /** The channel takes messages again, so a waiting one can go now */
  const sendable = () => {
    const state = waitingShield()?.state;
    return !recoveryStands() && (state === "protected" || state === "grace");
  };

  /** What a waiting message waits for */
  function waitingText() {
    if (recoveryStands()) return recoveryCopy.unfinished();
    if (sendable()) {
      return t`This message is still waiting. You can send it again now.`;
    }
    return waitingShield()?.notice === "recovering"
      ? noticeCopy("recovering")
      : t`This message is waiting until you can send in this channel again.`;
  }

  /** Where the recovery is continued or discarded */
  function openRecovery() {
    openModal({
      type: "settings",
      config: "channel",
      context: props.channel,
      page: "protected",
    });
  }

  /** A Cancel or Discard is running; the row's buttons wait for it */
  const [busy, setBusy] = createSignal(false);

  /**
   * Each large file's figures, by its place in `files`: native's while its
   * upload reports, else the file's own (streamed before native gave it an
   * id, or an upload that ended). Smaller files take no part.
   */
  function largeItems(): (LargeItemProgress | undefined)[] {
    const ids = props.draft.largeLocalIds ?? [];
    const files = props.draft.files ?? [];
    const items: (LargeItemProgress | undefined)[] = [];
    for (let index = 0; index < Math.max(ids.length, files.length); index++) {
      const id = largeIdsOf([ids[index]])[0];
      const fileId = files[index];
      const file =
        fileId === undefined ? undefined : state.draft.getFile(fileId);
      const size = file?.file.size ?? 0;
      if (id === undefined && size <= LEGACY_ONE_SHOT) continue;

      const native = id === undefined ? undefined : uploadProgressOf(id);
      if (native) items.push(native);
      else if (file && size > 0) {
        items.push({
          done: size * file.uploadProgress[0](),
          total: size,
          phase: null,
        });
      } else items.push(undefined);
    }
    return items;
  }

  /** The upload's phase, with how far it is once anything has reported */
  const uploadText = () => {
    const { phase, percent } = draftUploadView(largeItems());
    if (phase === "uploading") {
      return percent === null ? t`Uploading…` : t`Uploading… ${percent}%`;
    }
    return percent === null ? t`Preparing…` : t`Preparing… ${percent}%`;
  };

  /**
   * Run Cancel or Discard once at a time; a failure is said in a dialog,
   * the entry staying as the store left it
   * @param action The store's action
   * @param failed Words for its failure
   */
  async function uploadAction(
    action: (mid: string) => Promise<void>,
    failed: () => string,
  ) {
    const mid = props.draft.mid;
    if (!mid || busy()) return;
    setBusy(true);
    try {
      await action(mid);
    } catch {
      openModal({ type: "error2", error: new Error(failed()) });
    } finally {
      setBusy(false);
    }
  }

  /** Stop the upload: the entry pauses, nothing is sent */
  const cancelUpload = () =>
    uploadAction(
      (mid) => state.draft.cancelUpload(mid),
      () => t`The upload couldn't be stopped. Discard it to stop it.`,
    );

  /** Drop the upload and the message */
  const discardUpload = () =>
    uploadAction(
      (mid) => state.draft.discardUpload(mid),
      () => t`This upload couldn't be discarded. Try again.`,
    );

  /**
   * Upload the rest and send. Not held as busy: it runs for the whole
   * upload, and Cancel must stay pressable. A failure the entry shows
   * (failed, or files gone) needs no dialog; one that left it paused does.
   */
  function resumeUpload() {
    const mid = props.draft.mid;
    if (!mid) return;
    const channelId = props.channel.id;
    state.draft.resumeUpload(mid).catch((error: unknown) => {
      const entry = state.draft
        .getPendingMessages(channelId)
        .find((other) => other.mid === mid);
      if (entry?.status !== "paused") return;
      openModal({
        type: "error2",
        error: new Error(
          error instanceof LargeUploadResumeError &&
            error.reason === "unavailable"
            ? t`This upload can't be resumed here.`
            : t`This upload couldn't be resumed. Try again.`,
        ),
      });
    });
  }

  return (
    <MessageContainer
      tail={
        props.tail && (!props.draft.replies || props.draft.replies.length === 0)
      }
      avatar={<Avatar src={userInfo().avatar} size={36} />}
      timestamp={
        props.draft.status === "sending" || uploading() ? (
          <Trans>Sending...</Trans>
        ) : props.draft.status === "failed" ? (
          <Trans>Failed to send</Trans>
        ) : (
          <Trans>Unsent message</Trans>
        )
      }
      sendStatus={
        props.draft.status === "sending" || uploading() || paused() || waiting()
          ? "sending"
          : "failed"
      }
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
              {/* A large upload is said once, for the whole message */}
              <Show
                when={!uploading() && !paused()}
                fallback={<Text class="label">{`\`${file.file.name}\``}</Text>}
              >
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
              </Show>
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
      <Show when={uploading()}>
        <div class={uploadRow}>
          <Text class="label">{uploadText()}</Text>
          <Show when={props.draft.mid}>
            <button
              type="button"
              class={uploadButton}
              disabled={busy()}
              onClick={cancelUpload}
            >
              <Trans>Cancel</Trans>
            </button>
          </Show>
        </div>
      </Show>
      <Show when={paused()}>
        <div class={uploadPausedBox}>
          <Text class="label">{uploadPausedCopy()}</Text>
          {/* No reason after a reload: paused is all it says then */}
          <Show when={pauseReasonOf(props.draft.pauseReason)}>
            {(reason) => <Text class="label">{uploadPauseCopy(reason())}</Text>}
          </Show>
          <Text class="label">{uploadResumableCopy()}</Text>
          <Show when={props.draft.mid}>
            <div class={uploadRow}>
              <button
                type="button"
                class={uploadButton}
                disabled={busy()}
                onClick={resumeUpload}
              >
                <Trans>Resume</Trans>
              </button>
              <button
                type="button"
                class={uploadButton}
                disabled={busy()}
                onClick={discardUpload}
              >
                <Trans>Discard</Trans>
              </button>
            </div>
          </Show>
        </div>
      </Show>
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
      <Show when={waiting()}>
        <Text class="label">{waitingText()}</Text>
        <Show when={recoveryStands()}>
          <div class={uploadRow}>
            <button
              type="button"
              class={uploadButton}
              disabled={busy()}
              onClick={openRecovery}
            >
              {recoveryCopy.openSettings()}
            </button>
          </div>
        </Show>
        <Show when={sendable()}>
          <div class={uploadRow}>
            <RetryButton
              draft={props.draft}
              channel={props.channel}
              busy={busy()}
            />
          </div>
        </Show>
      </Show>
      {/* An earlier try may have sent it, whatever the last one ended with */}
      <Show
        when={
          props.draft.maybeSent &&
          props.draft.status !== "sending" &&
          props.draft.protectedNotice !== "maybe_unsent"
        }
      >
        <SendError>
          {t`This message may already have been sent. Check the channel before you write it again.`}
        </SendError>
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
              : noticeCopy(
                  kind(),
                  props.draft.protectedNoticeMax ?? null,
                  null,
                  null,
                  {
                    sharedPool: props.channel.inPinnedServer,
                    ownerUser: ownerUser(),
                  },
                )}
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

/** A large upload's line: its words, then its buttons */
const uploadRow = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "var(--gap-sm)",
});

/** A paused upload: what happened, why, and what can be done */
const uploadPausedBox = css({
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: "var(--gap-xs)",
});

/** Cancel, Resume and Discard on a large upload */
const uploadButton = css({
  appearance: "none",
  border: "1px solid var(--md-sys-color-outline)",
  display: "inline-flex",
  alignItems: "center",
  cursor: "pointer",
  padding: "var(--gap-xs) var(--gap-md)",
  borderRadius: "var(--borderRadius-full)",
  fontSize: "13px",
  fontWeight: 600,
  background: "transparent",
  color: "var(--md-sys-color-primary)",
  "&:hover": {
    background:
      "color-mix(in srgb, var(--md-sys-color-primary) 8%, transparent)",
  },
  "&:focus-visible": {
    outline: "2px solid var(--md-sys-color-primary)",
    outlineOffset: "2px",
  },
  "&:disabled": {
    cursor: "default",
    opacity: 0.5,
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
