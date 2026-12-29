import { Trans, useLingui } from "@lingui-solid/solid/macro";
import { Show } from "solid-js";
import type { Channel } from "stoat.js";

import { E2EESendError, useClient, useE2EE } from "@revolt/client";
import { draftRowActions } from "@revolt/client/encryptedOnlyChat";
import { dmPeerId } from "@revolt/client/encryptedOnlyGuard";
import {
  confirmPeerChanged,
  latchVersion,
  latchedForClient,
} from "@revolt/client/encryptedOnlyLatch";
import {
  type CanAttachResult,
  canAttach,
  protectedSendSizeRefusal,
} from "@revolt/client/protectedAttachmentPolicy";
import { attachRefusalCopy, noticeCopy } from "@revolt/client/protectedCopy";
import { storageReadingsOf } from "@revolt/client/protectedStorageMeter";
import { useProtectedShield } from "@revolt/client/useProtectedChannel";
import { encryptedLimit } from "@revolt/common/lib/e2eeSendLimit";
import {
  E2EE_CHUNKED_THRESHOLD,
  LEGACY_ONE_SHOT,
} from "@revolt/common/lib/e2eeSizes";
import { useModals } from "@revolt/modal";
import { useState } from "@revolt/state";
import type { UnsentMessage } from "@revolt/state/stores/Draft";
import { humanFileSize } from "@revolt/ui";

import MdClose from "@material-design-icons/svg/outlined/close.svg?component-solid";
import MdContentCopy from "@material-design-icons/svg/outlined/content_copy.svg?component-solid";
import MdDelete from "@material-design-icons/svg/outlined/delete.svg?component-solid";
import MdRefresh from "@material-design-icons/svg/outlined/refresh.svg?component-solid";
import MdSend from "@material-design-icons/svg/outlined/send.svg?component-solid";

import { failedRowSend } from "../../../src/interface/channels/text/encryptedOnlyComposer";
import { largeIdsOf } from "../interface/channels/text/draftUploadView";

import {
  ContextMenu,
  ContextMenuButton,
  ContextMenuDivider,
} from "./ContextMenu";

interface Props {
  draft: UnsentMessage;
  channel: Channel;
}

/**
 * Retry of a message the outbox still holds, for its menu and its row
 * @param props The message and its channel
 * @returns Function that sends it again
 */
export function useDraftRetry(props: Props): () => void {
  const { t } = useLingui();
  const state = useState();
  const client = useClient();
  const e2ee = useE2EE();
  const { openModal } = useModals();
  const protectedShield = useProtectedShield(() => props.channel.id);

  /**
   * Why the files a retry would upload are refused on a protected channel, in
   * the composer's words. Asked before anything is uploaded; the bridge asks
   * the same again.
   * @param ids Their IDs
   * @returns Copy, or undefined when they may go
   */
  async function uploadRefusal(ids: string[]): Promise<string | undefined> {
    const channel = props.channel;
    const entries = ids.map((id) => state.draft.getFile(id));
    // As the composer: an earlier try may hold the space it needs
    const tried = entries.some((entry) => entry.protectedFile !== undefined);
    const channelState = protectedShield()?.state;
    const capability =
      (await e2ee?.protectedAttachmentsAvailable().catch(() => false)) === true;
    const channelStreams = await channelStreamsAvailable();
    const files = entries.map((entry) => entry.file);

    const decision = canAttach({
      channelState,
      capability,
      flag: e2ee?.protectedFlag(),
      flagStripped: client().isProtectedFlagStripped(channel.id),
      files,
      allowance: tried ? null : storageReadingsOf(client()).fresh(channel.id),
      channelStreams,
      encryptedLimit: encryptedLimit(),
    });
    if (!decision.ok) return refusalText(decision, files);
    return channel.havePermission("UploadFiles")
      ? undefined
      : noticeCopy("files_not_permitted");
  }

  /**
   * Whether this shell has the channel stream commands, as the composer
   * asks it. A bridge without the probe, an error and any answer but true
   * are all "no".
   */
  async function channelStreamsAvailable(): Promise<boolean> {
    if (!e2ee || !("channelStreamsAvailable" in e2ee)) return false;
    const probe = e2ee.channelStreamsAvailable;
    if (typeof probe !== "function") return false;
    const available = await new Promise<unknown>((answer) =>
      answer(probe.call(e2ee)),
    ).catch(() => false);
    return available === true;
  }

  /**
   * A refusal in the composer's words. A file above 20 MiB and at most the
   * chunked threshold has no channel route, so its refusal names that band,
   * never the channel's limit, which the file is under.
   * @param decision The policy's refusal
   * @param files The files it was asked about
   * @returns Copy
   */
  function refusalText(
    decision: Extract<CanAttachResult, { ok: false }>,
    files: readonly { size: number }[],
  ): string {
    const first = files.find(
      (file) => protectedSendSizeRefusal(file.size, decision.maxSize) !== null,
    );
    if (
      decision.reason === "too_big" &&
      first !== undefined &&
      first.size <= decision.maxSize
    ) {
      const low = humanFileSize(LEGACY_ONE_SHOT);
      const high = humanFileSize(E2EE_CHUNKED_THRESHOLD);
      return t`Files larger than ${low} and up to ${high} can't be sent in this channel.`;
    }
    return attachRefusalCopy(decision, {
      sharedPool: props.channel.inPinnedServer,
    });
  }

  /**
   * Retry sending the draft message. The files of a protected one are asked
   * about first; the entry stays as it is when they are refused.
   */
  function retrySend() {
    const ids = state.draft.filesToUpload(
      props.channel.id,
      props.draft.idempotencyKey,
    );
    if (!ids.length) return sendAgain();

    uploadRefusal(ids).then(
      (refused) => {
        if (refused === undefined) return sendAgain();
        openModal({ type: "error2", error: new Error(refused) });
      },
      // The question itself failed: nothing was sent and the entry stays
      // failed, so say so rather than do nothing
      () =>
        openModal({
          type: "error2",
          error: new Error(noticeCopy("files_unavailable")),
        }),
    );
  }

  /**
   * Send the draft message again
   */
  function sendAgain() {
    const channel = props.channel;
    state.draft.retrySend(
      client(),
      channel,
      props.draft.idempotencyKey,
      (error) => {
        // A group this device cannot confirm is unencrypted refuses the
        // retry before anything leaves the device. Ask for consent; the
        // entry stays failed and nothing is resent automatically. Any other
        // refusal already shows on the entry, including every protected
        // rejection: the retry went out under this entry's key, and Draft
        // marked it failed with its notice kind, which DraftMessage shows.
        if (
          error instanceof E2EESendError &&
          (error.kind === "group_unconfirmed" ||
            error.kind === "group_unestablished") &&
          channel.type === "Group"
        ) {
          openModal({
            type: "e2ee_group_plaintext_confirm",
            channelId: channel.id,
          });
        }
      },
    );
  }

  return retrySend;
}

/**
 * Context menu for draft messages
 */
export function DraftMessageContextMenu(props: Props) {
  const { t } = useLingui();
  const state = useState();
  const client = useClient();
  const { openModal } = useModals();
  const retrySend = useDraftRetry(props);

  // A send refused before it went out (not encrypted, or files waiting for
  // a text message) is cancelled rather than deleted: nobody received it.
  // Files waiting for text are refused again as they are, so they offer no
  // retry.
  const actions = () => draftRowActions(props.draft.error);

  // Refused for a peer who may have left Encrypted-only: "Send anyway"
  // confirms the peer and sends it again, in place of a retry that would
  // be refused the same way
  const resend = () => {
    latchVersion();
    return failedRowSend(
      props.draft.error,
      latchedForClient(client().user?.id),
    );
  };

  /**
   * Confirm the peer, then send the message again
   */
  function sendAnyway() {
    const peerId = dmPeerId(client(), props.channel);
    if (!peerId) return;
    confirmPeerChanged(peerId, client().user?.id);
    retrySend();
  }

  /**
   * Copy draft message text to clipboard
   */
  function copyText() {
    if (props.draft.content) {
      navigator.clipboard.writeText(props.draft.content);
    }
  }

  /**
   * Delete the draft message. One with large encrypted files (uploading,
   * paused, or failed with their ids) is discarded: the engine drops each
   * file and ends its upload first, and a file it could not drop keeps the
   * message, said in a dialog.
   */
  function deleteMessage() {
    const mid = props.draft.mid;
    if (
      mid &&
      (largeUpload() || largeIdsOf(props.draft.largeLocalIds).length > 0)
    ) {
      state.draft.discardUpload(mid).catch(() =>
        openModal({
          type: "error2",
          error: new Error(t`This upload couldn't be discarded. Try again.`),
        }),
      );
      return;
    }
    state.draft.cancelSend(props.channel, props.draft.idempotencyKey);
  }

  /**
   * A protected message whose files are still uploading: it can be stopped
   * with nothing sent
   */
  const uploading = () =>
    props.draft.status === "sending" &&
    state.draft.isUploading(props.draft.idempotencyKey);

  /**
   * A message whose large encrypted files are uploading, or paused: Cancel,
   * Resume and Discard are on the row; here its text, and Delete, which
   * discards
   */
  const largeUpload = () =>
    props.draft.status === "uploading" || props.draft.status === "paused";

  return (
    <Show when={props.draft.status !== "sending" || uploading()}>
      <ContextMenu>
        <Show when={uploading()}>
          <ContextMenuButton icon={MdClose} onClick={deleteMessage} destructive>
            <Trans>Cancel message</Trans>
          </ContextMenuButton>
        </Show>
        <Show when={largeUpload()}>
          <Show when={props.draft.content}>
            <ContextMenuButton icon={MdContentCopy} onClick={copyText}>
              <Trans>Copy text</Trans>
            </ContextMenuButton>
            <ContextMenuDivider />
          </Show>
          <ContextMenuButton
            icon={MdDelete}
            onClick={deleteMessage}
            destructive
          >
            <Trans>Delete message</Trans>
          </ContextMenuButton>
        </Show>
        <Show
          when={
            props.draft.status === "failed" || props.draft.status === "unsent"
          }
        >
          <Show when={resend() === "send-anyway"}>
            <ContextMenuButton icon={MdSend} onClick={sendAnyway}>
              <Trans>Send anyway</Trans>
            </ContextMenuButton>
          </Show>
          {/* Nothing is left that a retry could send */}
          <Show when={!props.draft.filesLost}>
            <Show when={resend() === "retry"}>
              <ContextMenuButton icon={MdRefresh} onClick={retrySend}>
                <Trans>Retry sending</Trans>
              </ContextMenuButton>
            </Show>
          </Show>
          <Show when={props.draft.content}>
            <ContextMenuButton icon={MdContentCopy} onClick={copyText}>
              <Trans>Copy text</Trans>
            </ContextMenuButton>
          </Show>
          <ContextMenuDivider />
          <Show
            when={actions().refused}
            fallback={
              <ContextMenuButton
                icon={MdDelete}
                onClick={deleteMessage}
                destructive
              >
                <Trans>Delete message</Trans>
              </ContextMenuButton>
            }
          >
            <ContextMenuButton
              icon={MdClose}
              onClick={deleteMessage}
              destructive
            >
              <Trans>Cancel message</Trans>
            </ContextMenuButton>
          </Show>
        </Show>
      </ContextMenu>
    </Show>
  );
}
