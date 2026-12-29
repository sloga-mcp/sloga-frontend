import { JSX, Match, Show, Switch, children } from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import { css, cva } from "styled-system/css";
import { styled } from "styled-system/jsx";

import { useMessage } from "@revolt/app";
import { useDevice } from "@revolt/common";
import { useState } from "@revolt/state";
import { Ripple, typography } from "@revolt/ui/components/design";
import { Column, Row } from "@revolt/ui/components/layout";
import {
  NonBreakingText,
  OverflowingText,
  Time,
} from "@revolt/ui/components/utils";

import { MessageToolbar } from "./MessageToolbar";

interface CommonProps {
  /**
   * Whether this is the tail of another message
   */
  tail?: boolean;

  /**
   * Whether to move the username and related to the left
   *
   * If you want to hide it completely, add a <Match when={true} /> to infoMatch
   */
  compact?: boolean;

  /**
   * Whether this message should be treated as a link
   */
  isLink?: boolean | "hide";
}

type Props = CommonProps & {
  /**
   * Avatar URL
   */
  avatar: JSX.Element;

  /**
   * Username element
   */
  username: JSX.Element;

  /**
   * Message content
   */
  children: JSX.Element;

  /**
   * Message header
   */
  header?: JSX.Element;

  /**
   * Message info line
   */
  info?: JSX.Element;

  /**
   * Timestamp message was sent at
   */
  timestamp: Date | JSX.Element;

  /**
   * Date message was edited at
   */
  edited?: Date;

  /**
   * Whether this message mentions the user
   */
  mentioned?: boolean;

  /**
   * Whether this message should be highlighted
   */
  highlight?: boolean;

  /**
   * Whether this message is being edited
   */
  editing?: boolean;

  /**
   * Send status of this message
   */
  sendStatus?: "sending" | "failed";

  /**
   * Delivery mark (Sent / Delivered / Opened) for this message. A row with a
   * header shows it last on the name and time line; a row without one shows
   * it at the end of the body. Nothing is rendered when it is undefined.
   */
  status?: JSX.Element;

  /**
   * Whether this is an ephemeral interaction response (only visible to
   * this user; tinted to set it apart from persisted messages)
   */
  ephemeral?: boolean;

  /**
   * Whether we are hovering this message
   */
  onHover?: (hovering: boolean) => void;

  /**
   * Component to render message context menu
   */
  contextMenu?: () => JSX.Element;

  ref?: HTMLDivElement;

  /**
   * Additional match cases for the inline-start information element
   */
  infoMatch?: JSX.Element;

  /**
   * Reference time to render timestamps from
   */
  _referenceTime?: number;
};

/**
 * Message container layout
 */
const base = cva({
  base: {
    position: "relative",

    display: "flex",
    flexDirection: "column",

    padding: "2px 0",
    background: "transparent",
    borderRadius: "var(--borderRadius-md)",
    minHeight: "1em",

    transition: "background-color var(--transitions-fast)",

    "& a:hover": {
      textDecoration: "underline",
    },

    "&:hover .Toolbar": {
      // above an inline picture or video, whose box is positioned (it anchors
      // the corner save button) and comes later in the row; set here because
      // MessageToolbar.tsx is hash-pinned by protectedActions.scan.test.ts
      zIndex: 1,
      display: "flex",
    },
  },
  variants: {
    tail: {
      true: {
        marginTop: 0,
      },
    },
    mentioned: {
      true: {
        // A tint, not the solid accent: the time and coloured names are
        // picked to be read on the chat background
        background:
          "color-mix(in srgb, var(--md-sys-color-primary) 15%, transparent)",
        boxShadow: "inset 3px 0 0 var(--md-sys-color-primary)",
      },
    },
    highlight: {
      true: {
        animation: "highlightMessage 3s",
      },
    },
    ephemeral: {
      true: {
        background:
          "color-mix(in srgb, var(--md-sys-color-secondary-container) 35%, transparent)",
      },
    },
    sendStatus: {
      failed: {
        color: "var(--md-sys-color-error)",
      },
      sending: {
        color: "var(--md-sys-color-outline)",
      },
      sent: {
        color: "var(--md-sys-color-on-surface)",
      },
    },
    isLink: {
      true: {
        cursor: "pointer",
        userSelect: "none",
        position: "relative",

        "& *": {
          pointerEvents: "none",
        },
      },
      false: {
        marginTop: "var(--message-group-spacing) !important",

        "&:hover": {
          background: "var(--md-sys-color-surface-container)",
        },
      },
      hide: {},
    },
  },
  defaultVariants: {
    isLink: false,
    sendStatus: "sent",
  },
});

/**
 * Left-side information or avatar
 */
const Info = styled("div", {
  base: {
    display: "flex",
    flexShrink: 0,
    justifyContent: "end",
    padding: "2px var(--gap-sm)",
  },
  variants: {
    tail: {
      true: {
        padding: 0,
      },
    },
    compact: {
      true: {},
      false: {
        // Avatar plus its padding; never narrower than the 54px the
        // tail-message timestamp prefix was laid out for.
        width: "max(54px, calc(var(--message-avatar-size, 36px) + 18px))",
      },
    },
  },
  defaultVariants: {
    compact: false,
  },
});

/**
 * Right-side message content
 */
const Body = styled("div", {
  base: {
    flexGrow: 1,
    display: "flex",
    flexDirection: "column",

    minWidth: 0,
    overflow: "hidden",
    paddingInlineEnd: "var(--gap-lg)",
  },
  variants: {
    editing: {
      true: {
        flexGrow: 1,
        overflow: "visible",
      },
    },
    /**
     * A row without a header carrying a delivery mark: the content keeps the
     * first column, so its text starts where it always does, and the mark
     * takes a second column at the end. Only the class changes, so the
     * content is never re-created when the mark arrives or goes.
     */
    endStatus: {
      true: {
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr) auto",
        columnGap: "var(--gap-sm)",
      },
    },
  },
});

/**
 * The delivery mark at the end of a row without a header: bottom of the row,
 * in flow and unpositioned, so the hover toolbar (absolute, z-index 1 on
 * hover) stays above it and keeps every click.
 */
const endStatus = css({
  display: "flex",
  alignSelf: "end",
  lineHeight: 0,
});

const Content = styled("div", {
  base: {
    minWidth: 0,
    display: "flex",
    gap: "var(--gap-sm)",
    flexDirection: "column",

    ...typography.raw({ class: "_messages" }),
  },
});

/**
 * Information text
 */
const infoText = cva({
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",

    color: "var(--md-sys-color-outline)",

    ...typography.raw({ class: "body", size: "small" }),
  },
  variants: {
    prefix: {
      true: {
        width: "calc(7ch * var(--gap-sm))",
        fontSize: "0.7em",

        display: "block",
        textAlign: "right",
        marginTop: "0.15em",
      },
    },
  },
});

/**
 * Additional styles for compact mode
 */
const CompactInfo = styled(Row, {
  base: {
    flexShrink: 0,
    marginTop: "-2px",
    height: "fit-content",
    paddingInline: "var(--gap-lg) 0",
  },
});

/**
 * Component to show avatar, username, timestamp and content
 */
export function MessageContainer(props: Props) {
  const { t } = useLingui();
  const { message } = useMessage();
  const { isMobile } = useDevice();
  const state = useState();

  /**
   * Whether to render the sent time next to this message.
   *
   * Only a real Date is a timestamp: DraftMessage passes a status label
   * ("Sending…", "Failed to send") through the same prop, and the setting
   * must never hide that.
   */
  const showTime = () =>
    !(props.timestamp instanceof Date) ||
    state.settings.getValue("appearance:show_timestamps");

  /**
   * Whether to render the sender name. Same shape as showTime: rows with a
   * real Date (the message list, the Appearance preview) follow the setting;
   * a draft passing a status label keeps its name so the row still says who
   * is sending.
   */
  const showName = () =>
    !(props.timestamp instanceof Date) ||
    state.settings.getValue("appearance:show_usernames");

  /**
   * Whether this row has the name and time line above its content
   */
  const header = () => !props.tail && !props.compact;

  /**
   * The delivery mark, resolved once: it is created a single time and only
   * ever moved between its two places, never built twice.
   */
  const status = children(() => props.status);

  /**
   * Whether there is a delivery mark to render at all
   */
  const hasStatus = () =>
    status
      .toArray()
      .some((s) => s !== undefined && s !== null && typeof s !== "boolean");

  return (
    <div
      id={message?.id}
      ref={props.ref}
      onMouseEnter={() => props.onHover && props.onHover(true)}
      onMouseLeave={() => props.onHover && props.onHover(false)}
      class={
        "group " +
        base({
          tail: props.tail,
          mentioned: props.mentioned,
          highlight: props.highlight,
          sendStatus: props.sendStatus,
          isLink: props.isLink,
          ephemeral: props.ephemeral,
        })
      }
      use:floating={{ contextMenu: props.contextMenu }}
    >
      <Show
        when={
          !isMobile &&
          message &&
          props.isLink !== true &&
          props.isLink !== "hide"
        }
      >
        <MessageToolbar />
      </Show>

      <Show when={props.isLink}>
        <Ripple />
      </Show>

      {props.header}
      <Row>
        <Info tail={props.tail} compact={props.compact}>
          <Switch fallback={props.avatar}>
            {props.infoMatch ?? <Match when={false} children={null} />}
            <Match when={props.compact}>
              <CompactInfo gap="sm" align>
                <Show when={showTime()}>
                  <div
                    class={infoText()}
                    use:floating={{
                      tooltip: {
                        placement: "top",
                        content: () => (
                          <>
                            {t`Sent`}{" "}
                            <Time
                              format="datetime"
                              value={props.timestamp}
                              referenceTime={props._referenceTime}
                            />
                          </>
                        ),
                        aria: "",
                      },
                    }}
                  >
                    <Time
                      format="time"
                      value={props.timestamp}
                      referenceTime={props._referenceTime}
                    />
                  </div>
                </Show>
                <Show when={showName()}>{props.username}</Show>
                {props.info}
              </CompactInfo>
            </Match>
            <Match when={props.tail}>
              {/* Nothing at all when timestamps are off and there is no edit
                  marker to show — the gutter keeps its width either way, so
                  the message body does not shift */}
              <Show when={showTime() || props.edited}>
                <div
                  class={infoText({ prefix: true })}
                  use:floating={{
                    tooltip: {
                      placement: "top",
                      content: () => (
                        <Column>
                          <span>
                            {t`Sent`}{" "}
                            <Time
                              format="datetime"
                              value={props.timestamp}
                              referenceTime={props._referenceTime}
                            />
                          </span>
                          <Show when={props.edited}>
                            <span>
                              {t`Edited`}{" "}
                              <Time
                                format="datetime"
                                value={props.edited}
                                referenceTime={props._referenceTime}
                              />
                            </span>
                          </Show>
                        </Column>
                      ),
                      aria: "",
                    },
                  }}
                >
                  {/* The gutter is one timestamp wide, so an edited message
                      spends it on the edit marker; the tooltip carries both */}
                  <Show when={props.edited}>(edited)</Show>
                  <Show when={!props.edited}>
                    <Time
                      value={props.timestamp}
                      format="time"
                      referenceTime={props._referenceTime}
                    />
                  </Show>
                </div>
              </Show>
            </Match>
          </Switch>
        </Info>
        <Body editing={props.editing} endStatus={!header() && hasStatus()}>
          <Show when={header()}>
            <Row gap="sm" align>
              <Show when={showName()}>
                <OverflowingText>{props.username}</OverflowingText>
              </Show>
              <NonBreakingText>
                <div class={infoText()}>
                  {props.info}
                  <Show
                    when={props.timestamp instanceof Date}
                    fallback={props.timestamp as JSX.Element}
                  >
                    <Show when={showTime()}>
                      <span
                        use:floating={{
                          tooltip: {
                            placement: "top",
                            content: () => (
                              <>
                                {t`Sent`}{" "}
                                <Time
                                  format="datetime"
                                  value={props.timestamp}
                                  referenceTime={props._referenceTime}
                                />
                              </>
                            ),
                            aria: "",
                          },
                        }}
                      >
                        <Time
                          format="calendar"
                          value={props.timestamp}
                          referenceTime={props._referenceTime}
                        />
                      </span>
                    </Show>
                  </Show>
                  <Show when={props.edited}>
                    <span
                      use:floating={{
                        tooltip: {
                          placement: "top",
                          content: () => (
                            <>
                              {t`Edited`}{" "}
                              <Time
                                format="datetime"
                                value={props.edited}
                                referenceTime={props._referenceTime}
                              />
                            </>
                          ),
                          aria: "",
                        },
                      }}
                    >
                      (edited)
                    </span>
                  </Show>
                  {status()}
                </div>
              </NonBreakingText>
            </Row>
          </Show>
          <Content>{props.children}</Content>
          <Show when={!header() && hasStatus()}>
            <div class={endStatus}>{status()}</div>
          </Show>
        </Body>
      </Row>
    </div>
  );
}
