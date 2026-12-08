import { Show } from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import { styled } from "styled-system/jsx";

import { Symbol } from "@revolt/ui/components/utils/Symbol";

import type { VoiceLockState } from "../../../lib/voiceChannelMode";

/**
 * The icon of a voice channel in the channel list: the microphone, and on an
 * Encrypted only channel a small lock on its corner.
 *
 * The microphone keeps the meaning it always had (its color says "you are
 * connected here"). Only the lock says anything about encryption, and it
 * says only what `lock` allows:
 *
 * - `neutral`: grey. The server lets only encryption-capable apps join.
 * - `verified`: green and filled. This app is in the call and has itself
 *   confirmed the call is end-to-end encrypted.
 * - `unconfirmed`: grey, open lock. This app is in the call and has not
 *   confirmed it.
 * - `not_encrypted`: grey, open lock. This app is in the call and knows it
 *   is not end-to-end encrypted.
 *
 * 🔴 `lock` must come from `lockState` in `voiceChannelMode.ts` and from
 * nowhere else. This file never looks at the call, the channel or the
 * server, so it cannot turn a server value into a green lock.
 *
 * Only `neutral` and `verified` draw a closed lock, and `verified` is the
 * only filled, green one; the two other in-call states draw an open lock.
 * Each state has its own title, so color is never the only signal. The `styled` calls use string tags (a component
 * reference there blanks the app) and `Symbol` is imported by file path.
 */
interface Props {
  glyph: "mic" | "mic_off";
  /** Color of the microphone, as the row decides it. */
  color?: string;
  /** No lock at all when `undefined`. */
  lock?: VoiceLockState;
}

export function VoiceChannelIcon(props: Props) {
  const { t } = useLingui();

  const title = () => {
    switch (props.lock) {
      case "neutral":
        return t`Encrypted only. Only apps that support call encryption can join.`;
      case "verified":
        return t`Encrypted only. This call is end-to-end encrypted.`;
      case "unconfirmed":
        return t`Encrypted only. Encryption is not confirmed for this call.`;
      case "not_encrypted":
        return t`Encrypted only. This call is not end-to-end encrypted.`;
      default:
        return undefined;
    }
  };

  return (
    <Wrap
      data-voice-lock={props.lock}
      role={props.lock ? "img" : undefined}
      aria-label={title()}
      title={title()}
    >
      <Symbol color={props.color}>{props.glyph}</Symbol>
      <Show when={props.lock}>
        {(lock) => (
          <LockBadge verified={lock() === "verified"}>
            <Symbol size={10} fill={lock() === "verified"}>
              {closedLock(lock()) ? "lock" : "lock_open"}
            </Symbol>
          </LockBadge>
        )}
      </Show>
    </Wrap>
  );
}

/** A closed lock is drawn outside a call and for a verified call only. */
function closedLock(lock: VoiceLockState): boolean {
  return lock === "neutral" || lock === "verified";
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
  variants: {
    verified: {
      true: {
        color: "var(--brand-presence-online)",
      },
    },
  },
});
