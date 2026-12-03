import { Match, Show, Switch } from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import { File, ImageEmbed, Message, VideoEmbed } from "stoat.js";
import { css } from "styled-system/css";
import { styled } from "styled-system/jsx";

import { MessageContextMenu, useMessage } from "@revolt/app";
import { useModals } from "@revolt/modal";
import { Column } from "@revolt/ui/components/layout";
import { SizedContent, Spoiler } from "@revolt/ui/components/utils";

import { AttachmentExpiry } from "./AttachmentExpiry";
import { FileInfo } from "./FileInfo";
import { MediaSaveButton } from "./MediaSaveButton";
import { TextFile } from "./TextFile";

/**
 * One attachment plus the caption under it
 *
 * The attachment keeps the sizing it had as a direct child of the message
 * body: `flex-start` leaves every child at its own width (a picture's pixel
 * width, the card's `fit-content`), and their `max-width: 100%` now resolves
 * against this box, which is as wide as the message body.
 *
 * No `position`, `z-index`, `overflow` or `isolation` here: the picture's
 * own box owns the stacking for the save button and the spoiler cover.
 */
const Host = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",

    maxWidth: "100%",
    minWidth: 0,
  },
});

/**
 * List of attachments
 */
export const AttachmentContainer = styled(Column, {
  base: {
    // sized to its contents, like the composer's pre-send carousel — a sent
    // file used to stretch the full width of the message list
    width: "fit-content",
    maxWidth: "100%",

    padding: "var(--gap-md)",
    borderRadius: "var(--borderRadius-lg)",

    // deep purple, rather than the near-white inverse surface
    color: "white",
    background: "#2E1A5E",
  },
});

/**
 * Render a given list of files
 */
export function Attachment(props: { file: File; message?: Message }) {
  const { openModal } = useModals();
  const { message: rowMessage, reactPicker } = useMessage();
  const { t } = useLingui();

  /**
   * The message this file belongs to: the one passed in, else the row's (a
   * text embed's media), so the viewer closes once it is deleted
   */
  const messageId = () => props.message?.id ?? rowMessage?.id;

  return (
    <Host>
      <Switch fallback={`Could not render ${props.file.metadata.type}!`}>
        <Match when={props.file.metadata.type === "Image"}>
          <SizedContent
            width={(props.file.metadata as ImageEmbed).width}
            height={(props.file.metadata as ImageEmbed).height}
          >
            <Show when={props.file.isSpoiler}>
              <Spoiler contentType="Image" />
            </Show>
            <img
              class={css({ cursor: "pointer" })}
              onClick={() =>
                openModal({
                  type: "image_viewer",
                  file: props.file,
                  messageId: messageId(),
                })
              }
              loading="lazy"
              src={props.file.createFileURL()}
              use:floating={{
                contextMenu: () => (
                  <MessageContextMenu
                    message={props.message}
                    reactPicker={reactPicker}
                    file={props.file}
                  />
                ),
              }}
            />
            <MediaSaveButton
              label={t`Save file`}
              href={props.file.originalUrl}
              filename={props.file.filename}
            />
          </SizedContent>
        </Match>
        <Match when={props.file.metadata.type === "Video"}>
          <SizedContent
            width={(props.file.metadata as VideoEmbed).width}
            height={(props.file.metadata as VideoEmbed).height}
          >
            <Show when={props.file.isSpoiler}>
              <Spoiler contentType="Video" />
            </Show>
            <video
              controls
              playsinline
              preload="metadata"
              src={props.file.originalUrl}
              use:floating={{
                contextMenu: () => (
                  <MessageContextMenu
                    message={props.message}
                    reactPicker={reactPicker}
                    file={props.file}
                  />
                ),
              }}
            />
            <MediaSaveButton
              video
              label={t`Save file`}
              href={props.file.originalUrl}
              filename={props.file.filename}
            />
          </SizedContent>
        </Match>
        <Match when={props.file.metadata.type === "Audio"}>
          <AttachmentContainer>
            <FileInfo file={props.file} />
            <SizedContent width={360} height={48}>
              <audio
                controls
                src={props.file.originalUrl}
                use:floating={{
                  contextMenu: () => (
                    <MessageContextMenu
                      message={props.message}
                      reactPicker={reactPicker}
                      file={props.file}
                    />
                  ),
                }}
              />
            </SizedContent>
          </AttachmentContainer>
        </Match>
        <Match when={props.file.metadata.type === "File"}>
          <AttachmentContainer>
            <FileInfo file={props.file} />
          </AttachmentContainer>
        </Match>
        <Match when={props.file.metadata.type === "Text"}>
          <AttachmentContainer>
            <FileInfo file={props.file} />
            <SizedContent width={480} height={120}>
              <TextFile file={props.file} />
            </SizedContent>
          </AttachmentContainer>
        </Match>
      </Switch>
      <Show when={props.file.expiresAt}>
        {(expiresAt) => <AttachmentExpiry expiresAt={expiresAt()} />}
      </Show>
    </Host>
  );
}
