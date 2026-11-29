import { Show } from "solid-js";

import { css } from "styled-system/css";

import { Symbol } from "@revolt/ui/components/utils/Symbol";

/**
 * Corner button over an inline picture or video.
 *
 * Absolutely positioned, so the parent must be `position: relative`. Hidden
 * until the parent is hovered or the button has keyboard focus; always shown
 * where there is no hover (touch).
 *
 * Width and height are set inline by the component: SizedContent stretches
 * every direct child to 100% and a class of the same weight may lose to it.
 */
const button = css({
  position: "absolute",
  top: "var(--gap-md)",
  insetInlineEnd: "var(--gap-md)",
  // above the spoiler cover, which sits at 1
  zIndex: 2,

  appearance: "none",
  border: 0,
  padding: 0,
  display: "grid",
  placeItems: "center",
  cursor: "pointer",
  borderRadius: "var(--borderRadius-full)",
  textDecoration: "none",

  // same brand orange as the file card's download button
  background: "#FF8A00",
  color: "#2E1A5E",
  boxShadow: "0 0 8px #00000066",

  opacity: 0,
  transition: "opacity 0.1s",

  "*:hover > &": {
    opacity: 1,
  },
  "&:focus-visible": {
    opacity: 1,
  },
  "&:hover": {
    background: "#FFA333",
  },
  "@media (hover: none)": {
    opacity: 1,
  },
});

/**
 * On touch the button is always shown, and the top corners of an inline video
 * belong to the player there (iOS puts mute at the top end). Sit halfway down
 * the edge instead, clear of the top and bottom controls.
 */
const overVideo = css({
  "@media (hover: none)": {
    top: "50%",
    transform: "translateY(-50%)",
  },
});

const SIZE = { width: "32px", height: "32px" };

interface Props {
  /**
   * Accessible name and tooltip
   */
  label: string;

  /**
   * Whether this sits over a video player
   */
  video?: boolean;

  /**
   * Download link; the button is a plain `<a download>` when set
   */
  href?: string;

  /**
   * Name for the downloaded file (link form only)
   */
  filename?: string;

  /**
   * Save action for media with no plain link (encrypted attachments)
   */
  onSave?: () => void;
}

/**
 * Save button drawn in the corner of an inline picture or video
 */
export function MediaSaveButton(props: Props) {
  const cls = () => (props.video ? `${button} ${overVideo}` : button);

  return (
    <Show
      when={props.href}
      fallback={
        <button
          type="button"
          class={cls()}
          style={SIZE}
          aria-label={props.label}
          title={props.label}
          onClick={() => props.onSave?.()}
        >
          <Symbol size={20}>download</Symbol>
        </button>
      }
    >
      {/* same link as the right-click "Save file" entry */}
      <a
        class={cls()}
        style={SIZE}
        aria-label={props.label}
        title={props.label}
        target="_blank"
        href={props.href}
        download={props.filename}
      >
        <Symbol size={20}>download</Symbol>
      </a>
    </Show>
  );
}
