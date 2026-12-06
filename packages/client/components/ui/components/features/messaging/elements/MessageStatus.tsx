import { For, createMemo } from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import { css } from "styled-system/css";

import { MARK_SIZE_PX, MARK_VIEWBOX, markShapes } from "./messageStatusMark";

/**
 * Fixed 22 px box that never shrinks in a flex row
 */
const mark = css({
  display: "inline-block",
  flexShrink: 0,
  width: "22px",
  height: "22px",
  verticalAlign: "middle",
  userSelect: "none",
});

/**
 * Status mark on your own message in a 1:1 DM, drawn as the Sloga logo:
 * the center only when sent, gray balls when delivered, the logo's colors
 * when opened. The center is the green ball in a plain chat and a filled
 * green lock in an encrypted one.
 *
 * Every shape and color comes from `markShapes` (`./messageStatusMark`),
 * rendered as given. The accessible name and the `<title>` are the state
 * in words.
 */
export function MessageStatus(props: {
  state: "sent" | "delivered" | "opened";
  encrypted: boolean;
}) {
  const { t } = useLingui();

  const shapes = createMemo(() => markShapes(props.state, props.encrypted));

  const label = () => {
    switch (props.state) {
      case "sent":
        return t`Sent`;
      case "delivered":
        return t`Delivered`;
      case "opened":
        return t`Opened`;
    }
  };

  return (
    <svg
      class={mark}
      viewBox={MARK_VIEWBOX}
      width={MARK_SIZE_PX}
      height={MARK_SIZE_PX}
      role="img"
      aria-label={label()}
      data-message-status={props.state}
      data-encrypted={props.encrypted ? "" : undefined}
    >
      <title>{label()}</title>
      <For each={shapes().circles}>
        {(circle) => (
          <circle
            cx={circle.cx}
            cy={circle.cy}
            r={circle.r}
            fill={circle.fill}
          />
        )}
      </For>
      <For each={shapes().paths}>
        {(path) => <path d={path.d} fill={path.fill} />}
      </For>
    </svg>
  );
}
