import { Match, Show, Switch, createMemo, createSignal } from "solid-js";

import {
  AudioEmbed,
  ImageEmbed,
  MessageEmbed,
  TextEmbed as TextEmbedClass,
  VideoEmbed,
  WebsiteEmbed,
} from "stoat.js";
import { css } from "styled-system/css";

import { useMessage } from "@revolt/app";
import { useModals } from "@revolt/modal";
import { SizedContent } from "@revolt/ui/components/utils";

import { AttachmentContainer } from "./Attachment";
import { shouldRenderAudioPlayer } from "./audioEmbed";
import { FileInfo } from "./FileInfo";
import { TextEmbed } from "./TextEmbed";

/**
 * Render a given embed
 */
export function Embed(props: { embed: MessageEmbed }) {
  const { openModal } = useModals();
  const { message } = useMessage();

  /**
   * The row's message, so the viewer closes once it is deleted
   */
  const messageId = () => message?.id;

  /**
   * Whether the embed is a GIF
   */
  const isGIF = () =>
    props.embed.type === "Website" &&
    ((props.embed as WebsiteEmbed).specialContent?.type === "GIF" ||
      (props.embed as WebsiteEmbed).originalUrl?.startsWith(
        "https://tenor.com",
      ));

  /**
   * Whether there is a video
   */
  const video = () =>
    (props.embed.type === "Video"
      ? (props.embed as VideoEmbed)
      : isGIF() && (props.embed as WebsiteEmbed).video) || undefined;

  /**
   * Whether there is a image
   */
  const image = () =>
    (props.embed.type === "Image"
      ? (props.embed as ImageEmbed)
      : isGIF() && (props.embed as WebsiteEmbed).image) || undefined;

  /**
   * The embed as an audio link (only read under the Audio match)
   */
  const audio = () => props.embed as AudioEmbed;

  /**
   * Whether to mount a player for an audio link, decided once per embed
   */
  const playable = createMemo(
    () =>
      props.embed.type === "Audio" &&
      shouldRenderAudioPlayer(audio(), (type) =>
        document.createElement("audio").canPlayType(type),
      ),
  );

  /**
   * Whether the player failed to load; the card and its link stay, only the
   * player goes
   */
  const [errored, setErrored] = createSignal(false);

  return (
    <Switch fallback={`Could not render ${props.embed.type}!`}>
      <Match when={image()}>
        <SizedContent width={image()!.width} height={image()!.height}>
          <img
            // bypass proxy for known GIF providers
            src={isGIF() ? image()!.url : image()!.proxiedURL}
            loading="lazy"
            class={css({ cursor: "pointer" })}
            onClick={() =>
              openModal({
                type: "image_viewer",
                embed: image(),
                messageId: messageId(),
              })
            }
          />
        </SizedContent>
      </Match>
      <Match when={video()}>
        <SizedContent width={video()!.width} height={video()!.height}>
          <video
            playsinline
            loop={isGIF()}
            muted={isGIF()}
            autoplay={isGIF()}
            controls={!isGIF()}
            preload="metadata"
            // bypass proxy for known GIF providers
            src={isGIF() ? video()!.url : video()!.proxiedURL}
            class={css({ cursor: isGIF() ? "pointer" : "unset" })}
            onClick={() =>
              isGIF() &&
              openModal({
                type: "image_viewer",
                gif: video(),
                messageId: messageId(),
              })
            }
          />
        </SizedContent>
      </Match>
      <Match
        when={props.embed.type === "Website" || props.embed.type === "Text"}
      >
        <TextEmbed embed={props.embed as WebsiteEmbed | TextEmbedClass} />
      </Match>
      <Match when={props.embed.type === "Audio"}>
        <AttachmentContainer>
          <FileInfo embed={props.embed} />
          <Show when={playable() && !errored()}>
            <SizedContent width={360} height={48}>
              <audio
                controls
                preload="none"
                // proxied only: the raw url would leak every reader's IP to
                // the poster's link
                src={audio().proxiedURL}
                onError={() => setErrored(true)}
              />
            </SizedContent>
          </Show>
        </AttachmentContainer>
      </Match>
      <Match when={props.embed.type === "None"}> </Match>
    </Switch>
  );
}
