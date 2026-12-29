import { BiRegularBlock } from "solid-icons/bi";
import { Accessor, JSX, Match, Show, Switch, onMount } from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";
import { styled } from "styled-system/jsx";

import { useDevice } from "@revolt/common";
import { Row } from "@revolt/ui";
import { AutoCompleteSearchSpace } from "@revolt/ui/components/utils/autoComplete";

import { TextEditor2 } from "../../texteditor/TextEditor2";

/**
 * Composer icon tone. Every value needs an entry in BOTH `tone` variant
 * records below (Base and ActionBar): their generated prop types make a
 * missing key a tsc error, and `toneOf` is the runtime exhaustiveness check.
 */
export type MessageBoxTone = "plain" | "encrypted" | "protected";

/**
 * The tone to render; an absent or unknown value is "plain"
 * @param tone Requested tone
 */
function toneOf(tone: MessageBoxTone | undefined): MessageBoxTone {
  switch (tone) {
    case undefined:
      return "plain";
    case "plain":
    case "encrypted":
    case "protected":
      return tone;
    default: {
      const _exhaustive: never = tone;
      return "plain";
    }
  }
}

/**
 * A button next to the notice that replaces the editor
 */
export type MessageBoxBlockedAction = {
  /** Button text, already translated */
  label: string;
  /** What the button does */
  onClick: () => void;
};

interface Props {
  /**
   * Initial content
   */
  initialValue: readonly [string];

  /**
   * Node replacement, see `TextEditor2`
   */
  nodeReplacement?: readonly [string | "_focus", "unfocused"?];

  /**
   * Text content
   */
  content: string;

  /**
   * Handle event to send message
   */
  onSendMessage: () => void;

  /**
   * Handle event when user is typing
   */
  onTyping: () => void;

  /**
   * Handle event when user wants to edit the last message in chat
   */
  onEditLastMessage: () => void;

  /**
   * Update text content
   * @param v New content
   */
  setContent: (v: string) => void;

  /**
   * Actions to the left of the message box
   */
  actionsStart: JSX.Element;

  /**
   * Actions to the right of the message box
   */
  actionsEnd: JSX.Element;

  /**
   * Elements appended after the message box row
   */
  actionsAppend: JSX.Element;

  /**
   * Whether there are elements appended after the message box row
   */
  hasActionsAppend: boolean;

  /**
   * Placeholder in message box
   */
  placeholder: string;

  /**
   * Whether sending messages is allowed
   */
  sendingAllowed: boolean;

  /**
   * Notice shown in place of the editor when sending isn't allowed;
   * the generic no-permission text is used when unset
   */
  blockedText?: string;

  /**
   * Button shown after the notice when sending isn't allowed, for a block
   * the user can lift from here (for example, turning on encryption)
   */
  blockedAction?: MessageBoxBlockedAction;

  /**
   * Auto complete config
   */
  autoCompleteSearchSpace?: Accessor<AutoCompleteSearchSpace>;

  /**
   * Icon tone: "encrypted" turns the standard action icons the E2EE green
   * so an encrypted conversation is recognisable from the composer itself;
   * "protected" uses the Protected channel shield green.
   */
  tone?: MessageBoxTone;

  /**
   * Update the current draft selection
   *
   * @deprecated have to hook into ProseMirror instance now!
   */
  updateDraftSelection?: (start: number, end: number) => void;
}

/**
 * Message box container
 */
const Base = styled("div", {
  base: {
    flexGrow: 1,
    minWidth: 0,

    padding: "var(--gap-sm) var(--gap-md)",
    borderStartRadius: "var(--borderRadius-xl)",

    display: "flex",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",

    // Modern: a fine ring and soft shadow, and a ring in the accent while
    // typing (the editor itself draws no focus outline)
    _modern: {
      boxShadow:
        "inset 0 0 0 1px color-mix(in srgb, var(--md-sys-color-on-surface) 10%, transparent), 0 8px 20px -12px rgb(0 0 0 / 0.6)",
      transition: "box-shadow var(--transitions-fast)",
      _focusWithin: {
        boxShadow:
          "inset 0 0 0 1px color-mix(in srgb, var(--md-sys-color-primary) 60%, transparent), 0 0 0 3px color-mix(in srgb, var(--md-sys-color-primary) 18%, transparent), 0 8px 20px -12px rgb(0 0 0 / 0.6)",
      },
    },
  },
  variants: {
    hasActionsAppend: {
      true: {
        borderEndRadius: "var(--borderRadius-md)",
      },
      false: {
        borderEndRadius: "var(--borderRadius-xl)",
      },
    },
    // Tones every standard-variant IconButton inside the composer so the
    // action icons themselves signal the conversation's encryption state:
    // the same green as the E2EEIndicator's encrypted notice (#3BA55D —
    // keep in sync), or the plain on-surface foreground when unencrypted.
    // A Protected channel uses the shield green (`LoadTheme.tsx`), mixed
    // toward the foreground for contrast in light themes.
    tone: {
      encrypted: {
        "--icon-button-colour": "#3BA55D",
      },
      plain: {
        "--icon-button-colour": "var(--md-sys-color-on-surface)",
      },
      protected: {
        "--icon-button-colour":
          "color-mix(in srgb, var(--sloga-protected-ok) 70%, var(--md-sys-color-on-surface))",
      },
    },
  },
  defaultVariants: {
    hasActionsAppend: false,
    tone: "plain",
  },
});

const Parent = styled("div", {
  base: {
    flexGrow: 1,
    flexShrink: 0,

    display: "flex",
    gap: "var(--gap-md)",
    margin: "0 0 var(--gap-md) 0",
    maxHeight: "var(--layout-height-message-box)",
  },
});

/**
 * Two-row composer wrapper (phone): the action bar stacked above the input row.
 */
const StackedParent = styled("div", {
  base: {
    flexGrow: 1,
    flexShrink: 0,

    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-sm)",
    margin: "0 0 var(--gap-md) 0",
  },
});

/**
 * Top bar (phone) holding every composer action. Scrolls horizontally when
 * the icons don't fit, so the input row below always keeps its full width.
 */
const ActionBar = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",

    padding: "var(--gap-sm) var(--gap-md)",
    borderRadius: "var(--borderRadius-xl)",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",

    overflowX: "auto",
    // commit the browser to horizontal panning so a slightly-diagonal swipe
    // scrolls the bar instead of ambiguously panning the page
    touchAction: "pan-x",
    scrollbarWidth: "none",
    "&::-webkit-scrollbar": { display: "none" },
  },
  // Same tones as Base — the phone layout hosts the actions here.
  variants: {
    tone: {
      encrypted: {
        "--icon-button-colour": "#3BA55D",
      },
      plain: {
        "--icon-button-colour": "var(--md-sys-color-on-surface)",
      },
      protected: {
        "--icon-button-colour":
          "color-mix(in srgb, var(--sloga-protected-ok) 70%, var(--md-sys-color-on-surface))",
      },
    },
  },
  defaultVariants: {
    tone: "plain",
  },
});

/**
 * Bottom bar (phone): the text field alongside the send button.
 */
const InputRow = styled("div", {
  base: {
    display: "flex",
    gap: "var(--gap-md)",
    minWidth: 0,
    maxHeight: "var(--layout-height-message-box)",
  },
});

/**
 * Blocked message
 */
const Blocked = styled(Row, {
  base: {
    flexGrow: 1,
    fontSize: "14px",
    userSelect: "none",
    padding: "var(--gap-md)",
  },
  variants: {
    // The notice itself: its button goes below the text where both don't fit
    noPad: { true: { padding: 0, flexWrap: "wrap", minWidth: 0 } },
  },
});

/**
 * Text of the blocked notice. Never squeezed under this width by the button.
 */
const BlockedText = styled("span", {
  base: {
    flex: "1 1 14rem",
    minWidth: 0,
  },
});

/**
 * Button after the blocked notice. A native button, so it needs no other
 * component at module scope.
 */
const BlockedAction = styled("button", {
  base: {
    flexShrink: 0,
    marginInlineStart: "auto",
    padding: "4px 12px",
    borderRadius: "var(--borderRadius-md)",
    border: "1px solid currentColor",
    background: "transparent",
    color: "var(--md-sys-color-primary)",
    font: "inherit",
    fontWeight: 600,
    cursor: "pointer",
    userSelect: "none",
  },
});

/**
 * Specific-width icon container
 */
export const InlineIcon = styled("div", {
  base: {
    flexShrink: 0,
    display: "flex",
    alignItems: "end",
    justifyContent: "center",
  },
  variants: {
    size: {
      short: { width: "14px" },
      normal: { width: "42px" },
    },
  },
  defaultVariants: {
    size: "normal",
  },
});

const FloatingAction = styled("div", {
  base: {
    flexShrink: 0,
    flexGrow: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "end",
  },
  variants: {
    size: {
      short: {
        height: "1em",
      },
      normal: {
        height: "1.5em",
      },
      tall: {
        height: "2em",
      },
    },
    error: {
      true: {
        color: "var(--md-sys-color-error)",
      },
    },
  },
});

const ActionContainer = styled("div", {
  base: {
    flexShrink: 0,
    display: "flex",
    flexGrow: 1,
  },
  variants: {
    column: {
      true: {
        flexFlow: "column",
      },
    },
  },
});

/**
 * Message box
 */
export function MessageBox(props: Props) {
  // props.updateDraftSelection?.(
  //   event.currentTarget.selectionStart,
  //   event.currentTarget.selectionEnd,
  // );

  const { layout } = useDevice();

  /**
   * On phones and tablets the composer stacks into two bars: every action
   * moves to a top bar, leaving the bottom bar as just the text field + send
   * button. Desktop keeps everything on a single row.
   */
  const twoRow = () => layout() !== "desktop";

  /**
   * Set initial draft selection
   */
  onMount(() =>
    props.updateDraftSelection?.(props.content.length, props.content.length),
  );

  /**
   * The text field, or a permission notice when sending isn't allowed.
   * Shared by both layouts (only one is ever mounted at a time).
   *
   * Crossing between the layouts builds a new field, and so does losing and
   * regaining permission to send. `initialValue` still holds what the draft
   * was when the channel opened, so the new field starts from `content`.
   */
  const Editor = () => (
    <Switch
      fallback={
        <TextEditor2
          placeholder={props.placeholder}
          initialValue={props.initialValue}
          createdWith={props.content}
          nodeReplacement={props.nodeReplacement}
          onChange={props.setContent}
          onComplete={props.onSendMessage}
          onTyping={props.onTyping}
          onPreviousContext={props.onEditLastMessage}
          autoCompleteSearchSpace={props.autoCompleteSearchSpace}
        />
      }
    >
      <Match when={!props.sendingAllowed}>
        <Blocked align noPad>
          <BlockedText>
            <Show
              when={props.blockedText}
              fallback={
                <Trans>
                  You don't have permission to send messages in this channel.
                </Trans>
              }
            >
              {props.blockedText}
            </Show>
          </BlockedText>
          <Show when={props.blockedAction}>
            {(action) => (
              <BlockedAction type="button" onClick={() => action().onClick()}>
                {action().label}
              </BlockedAction>
            )}
          </Show>
        </Blocked>
      </Match>
    </Switch>
  );

  return (
    <>
      {/* Phone: two stacked bars — actions on top, input + send below */}
      <Show when={twoRow()}>
        <StackedParent>
          <Show when={props.sendingAllowed}>
            <ActionBar tone={toneOf(props.tone)}>
              {props.actionsStart}
              {props.actionsEnd}
            </ActionBar>
          </Show>
          <InputRow>
            <Base
              hasActionsAppend={props.hasActionsAppend}
              tone={toneOf(props.tone)}
            >
              <Show when={!props.sendingAllowed}>
                <InlineIcon>
                  <Blocked>
                    <BiRegularBlock size={24} />
                  </Blocked>
                </InlineIcon>
              </Show>
              <Editor />
            </Base>
            <Show when={props.sendingAllowed}>{props.actionsAppend}</Show>
          </InputRow>
        </StackedParent>
      </Show>

      {/* Desktop / tablet: everything on a single row */}
      <Show when={!twoRow()}>
        <Parent>
          <Base
            hasActionsAppend={props.hasActionsAppend}
            tone={toneOf(props.tone)}
          >
            <Switch fallback={props.actionsStart}>
              <Match when={!props.sendingAllowed}>
                <InlineIcon>
                  <Blocked>
                    <BiRegularBlock size={24} />
                  </Blocked>
                </InlineIcon>
              </Match>
            </Switch>
            <Editor />
            <Show when={props.sendingAllowed}>{props.actionsEnd}</Show>
          </Base>
          <Show when={props.sendingAllowed}>{props.actionsAppend}</Show>
        </Parent>
      </Show>
    </>
  );
}

MessageBox.InlineIcon = InlineIcon;

MessageBox.FloatingAction = FloatingAction;

MessageBox.ActionContainer = ActionContainer;
