import { Match } from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import { styled } from "styled-system/jsx";

import { MessageContainer } from "@revolt/ui";
import { Time } from "@revolt/ui/components/utils";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

import type { RowMarker } from "./disappearingRow";

interface Props {
  /** Which line the core left in the message's place */
  kind: RowMarker;

  /** The row's own id: the jump target, as on any other row */
  id: string;

  /** The row's own time, never the time it was deleted or expired */
  createdAt: Date;

  /** Passed through from the list, as for any row */
  highlight?: boolean;

  /** Passed through from search results, as for any row */
  isLink?: boolean;
}

/**
 * The line an encrypted message leaves when it was deleted, or when a timed
 * one ran out before this device showed it.
 *
 * Contentless: it reads nothing of the row but its id and time (the stoat.js
 * object behind it is a system placeholder whose text is never shown). No
 * author, no avatar, no reactions, no "Silent" badge, no toolbar and no
 * context menu: there is nothing left to act on. The toolbar stays away
 * because this renders outside the `MessageContext` provider, which is what
 * `MessageContainer` shows the toolbar for.
 */
export function E2EEMarkerRow(props: Props) {
  const { t } = useLingui();

  const text = () =>
    props.kind === "deleted"
      ? t`This message was deleted.`
      : t`A message expired before it was shown.`;

  return (
    <div id={props.id} data-e2ee-marker={props.kind}>
      <MessageContainer
        compact
        avatar={<div />}
        username={<span />}
        timestamp={props.createdAt}
        highlight={props.highlight}
        isLink={props.isLink}
        infoMatch={
          <Match when={true}>
            <Gutter aria-hidden="true">
              <Symbol size={16}>
                {props.kind === "deleted" ? "delete" : "timer_off"}
              </Symbol>
            </Gutter>
          </Match>
        }
      >
        <Line role="note">
          <span>{text()}</span>
          <Stamp>
            <Time format="calendar" value={props.createdAt} />
          </Stamp>
        </Line>
      </MessageContainer>
    </div>
  );
}

/**
 * Icon column, as wide as a system message's so the line sits with them
 */
const Gutter = styled("div", {
  base: {
    width: "62px",
    display: "grid",
    placeItems: "center",
    color: "var(--md-sys-color-outline)",
  },
});

/**
 * The muted marker line
 */
const Line = styled("div", {
  base: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "baseline",
    gap: "var(--gap-sm)",
    color: "var(--md-sys-color-outline)",
    fontStyle: "italic",
  },
});

/**
 * The row's time beside the line
 */
const Stamp = styled("span", {
  base: {
    fontSize: "0.75rem",
    fontStyle: "normal",
  },
});
