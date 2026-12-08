import { Show } from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import { styled } from "styled-system/jsx";

import { Symbol } from "@revolt/ui/components/utils/Symbol";

/**
 * The icon of a voice channel in the channel list: the microphone, and on an
 * Encrypted only channel a small lock on its corner.
 *
 * The microphone keeps the meaning it always had (its color says "you are
 * connected here"). The lock means one thing: the server lets only apps
 * that support call encryption join this channel.
 *
 * 🔴 The lock has one look. It is grey, it does not change when the user is
 * in the call, and it is never green. Whether a call IS end-to-end encrypted
 * is something only this app can check, and it is shown inside the call (the
 * call's own chip), never here. This file never looks at the call, the
 * channel or the server.
 *
 * The `styled` calls use string tags (a component reference there blanks
 * the app) and `Symbol` is imported by file path.
 */
interface Props {
  glyph: "mic" | "mic_off";
  /** Color of the microphone, as the row decides it. */
  color?: string;
  /** Whether to draw the lock. */
  locked?: boolean;
}

export function VoiceChannelIcon(props: Props) {
  const { t } = useLingui();

  const title = () =>
    props.locked
      ? t`Encrypted only. Only apps that support call encryption can join.`
      : undefined;

  return (
    <Wrap
      data-voice-lock={props.locked ? "neutral" : undefined}
      role={props.locked ? "img" : undefined}
      aria-label={title()}
      title={title()}
    >
      <Symbol color={props.color}>{props.glyph}</Symbol>
      <Show when={props.locked}>
        <LockBadge>
          <Symbol size={10}>lock</Symbol>
        </LockBadge>
      </Show>
    </Wrap>
  );
}

const Wrap = styled("span", {
  base: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    lineHeight: 1,
  },
});

/**
 * Sits on its own round backing so its color never blends into the
 * microphone or into the selected row's highlight.
 */
const LockBadge = styled("span", {
  base: {
    position: "absolute",
    insetInlineEnd: "-1px",
    bottom: "-1px",
    width: "12px",
    height: "12px",
    borderRadius: "50%",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    lineHeight: 1,
    background: "var(--md-sys-color-surface-container-highest)",
    color: "var(--md-sys-color-on-surface-variant)",
    animation: "none",
    transition: "none",
  },
});
