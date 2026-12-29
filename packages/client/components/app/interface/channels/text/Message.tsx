import {
  Accessor,
  For,
  JSX,
  Match,
  Show,
  Switch,
  createContext,
  createMemo,
  createSignal,
  onMount,
  useContext,
} from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import {
  ImageEmbed,
  Message as MessageInterface,
  WebsiteEmbed,
} from "stoat.js";
import { cva } from "styled-system/css";
import { styled } from "styled-system/jsx";
import { decodeTime } from "ulid";

import { useClient, useE2EE } from "@revolt/client";
import {
  type MessageStatusState,
  statusOf,
} from "@revolt/client/messageStatus";
import {
  dateUncheckedCopy,
  rowNoteCopy,
  rowStateCopy,
} from "@revolt/client/protectedCopy";
import {
  type RowNote,
  protectedActionsBlocked,
} from "@revolt/client/protectedShield";
import { staffCopy } from "@revolt/client/protectedStaffCopy";
import { useProtectedMessage } from "@revolt/client/useProtectedChannel";
import { deviceTranslationAvailable } from "@revolt/common/lib/deviceTranslation/bootstrap";
import { googleTranslateAllowed } from "@revolt/common/lib/translation";
import {
  classifyMessage,
  translationEligible,
} from "@revolt/common/lib/translationSensitivity";
import { useTime } from "@revolt/i18n";
import { Markdown, renderSimpleMarkdown } from "@revolt/markdown";
import { useModals } from "@revolt/modal";
import { useState } from "@revolt/state";
import {
  Attachment,
  Avatar,
  CompositionMediaPicker,
  Embed,
  MessageContainer,
  MessageReply,
  Reactions,
  SystemMessage,
  SystemMessageIcon,
  Tooltip,
  isSlogaStaff,
  typography,
} from "@revolt/ui";
import { DisplayName } from "@revolt/ui/components/features/DisplayName";
import { GuestTag } from "@revolt/ui/components/features/GuestTag";
import { DisappearsIn } from "@revolt/ui/components/features/messaging/elements/DisappearsIn";
import { Base as ReplyBase } from "@revolt/ui/components/features/messaging/elements/MessageReply";
import { MessageStatus } from "@revolt/ui/components/features/messaging/elements/MessageStatus";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

import { MessageContextMenu } from "../../../menus/MessageContextMenu";
import { useActionRefusal } from "../../../menus/useActionRefusal";
import {
  floatingUserMenus,
  floatingUserMenusFromMessage,
} from "../../../menus/UserContextMenu";

import { startsWithPackPUA } from "@revolt/markdown/emoji/UnicodeEmoji";
import { MediaPickerProps } from "@revolt/ui/components/features/messaging/composition/picker/CompositionMediaPicker";
import { DiceRollMessage, isDiceRollMessage } from "./DiceRollMessage";
import { E2EEMarkerRow } from "./E2EEMarkerRow";
import { EditMessage } from "./EditMessage";
import { EncryptedAttachment } from "./EncryptedAttachment";
import { ForwardedMessage } from "./ForwardedMessage";
import { InteractionContext } from "./InteractionContext";
import { MessageComponents } from "./MessageComponents";
import { MessageTranslation } from "./MessageTranslation";
import { PollMessage, isPollMessage } from "./PollMessage";
import { ProtectedAttachments } from "./ProtectedAttachment";
import {
  ProtectedFilesNote,
  ProtectedMessageMarker,
  filesNoteShown,
} from "./ProtectedMessageMarker";
import { SoftResMessage, isSoftResMessage } from "./SoftResMessage";
import { TimelockMessage, isTimelockMessage } from "./TimelockMessage";
import { encryptedRowMarker, rowExpiry } from "./disappearingRow";
import { serverActionsBlocked } from "./e2eeTranscriptTrust";
import { GIF_PROVIDERS_REGEX } from "./gifLinks";
import {
  protectedRowBody,
  protectedRowNotes,
  protectedRowScope,
  protectedViewClass,
  replyTargetShown,
} from "./messageProtectedView";

/**
 * Regex for matching URLs
 */
const RE_URL =
  /[(http(s)?)://(www.)?a-zA-Z0-9@:%._+~#=]{2,256}\.[a-z]{2,6}\b([-a-zA-Z0-9@:%_+.~#?&//=]*)/;

/**
 * Replies a Protected channel row may show (the server's own cap). Reply
 * ids come from inside the ciphertext, so they are CLIENT-CLAIMED by the
 * sender: capped, deduplicated and shape-checked before any fetch.
 */
const MAX_PROTECTED_REPLIES = 5;

/** Message ids are ULIDs; anything else is never fetched or shown. */
const RE_MESSAGE_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * Whether this device runs the protected text plane (plan D3, the bridge's
 * `protectedTextCapable()`). Web, Electron, Android and iOS have no such
 * method or return false; anything but a literal `true` is not capable.
 */
function protectedTextPlane(bridge: unknown): boolean {
  const b = bridge as { protectedTextCapable?: unknown } | null | undefined;
  if (typeof b?.protectedTextCapable !== "function") return false;
  return (
    (b as { protectedTextCapable(): unknown }).protectedTextCapable() === true
  );
}

/** The reply targets of a decrypted view (CLIENT-CLAIMED, see above). */
function protectedReplyTargets(replies: unknown, ownId: string): string[] {
  if (!Array.isArray(replies)) return [];
  const out: string[] = [];
  for (const id of replies) {
    if (typeof id !== "string" || !RE_MESSAGE_ID.test(id)) continue;
    if (id === ownId || out.includes(id)) continue;
    out.push(id);
    if (out.length === MAX_PROTECTED_REPLIES) break;
  }
  return out;
}

interface Props {
  /**
   * Message
   */
  message: MessageInterface;

  /**
   * Whether this is the tail of another message
   */
  tail?: boolean;

  /**
   * Whether to highlight this message
   */
  highlight?: boolean;

  /**
   * Whether to replace content with editor
   */
  editing?: boolean;

  /**
   * Whether this message is a link
   */
  isLink?: boolean;

  /**
   * Channel of the list this row renders in. The message list passes it, so
   * a row that names another channel never shows a body in a Protected
   * list. Without it only the row's own channel is known.
   */
  listChannelId?: string;
}

interface MessageContextShape {
  message: MessageInterface;
  reactPicker: Accessor<MediaPickerProps | undefined>;
}

const messageContext = createContext<Partial<MessageContextShape>>({});

function MessageContext(
  props: { children: JSX.Element } & MessageContextShape,
) {
  /* eslint-disable solid/reactivity */
  const contextShape = {
    message: props.message,
    reactPicker: props.reactPicker,
  };

  return (
    <messageContext.Provider value={contextShape}>
      {props.children}
    </messageContext.Provider>
  );
}

export const useMessage = () => useContext(messageContext);

/**
 * Render a Message with or without a tail
 */
export function Message(props: Props) {
  const dayjs = useTime();
  const state = useState();
  const { t } = useLingui();
  const client = useClient();
  const e2ee = useE2EE();
  // Read in the media reply's handler only, never while rendering
  const modals = useModals();
  const actionRefusal = useActionRefusal();

  const [isHovering, setIsHovering] = createSignal(false);
  const [reactPicker, setReactPicker] = createSignal<MediaPickerProps>();
  let msgRef!: HTMLDivElement;

  /**
   * Determine whether this message only contains a GIF
   */
  const isOnlyGIF = () =>
    props.message.embeds &&
    props.message.embeds.length === 1 &&
    ((props.message.embeds[0].type === "Website" &&
      ((props.message.embeds[0] as WebsiteEmbed).specialContent?.type ===
        "GIF" ||
        !!(
          (props.message.embeds[0] as WebsiteEmbed).originalUrl ||
          (props.message.embeds[0] as WebsiteEmbed).url
        )?.match(GIF_PROVIDERS_REGEX))) ||
      (props.message.embeds[0].type === "Image" &&
        !!(props.message.embeds[0] as ImageEmbed).url?.match(
          GIF_PROVIDERS_REGEX,
        ))) &&
    props.message.content &&
    !props.message.content.replace(RE_URL, "").length;

  /**
   * If the message is exactly one sticker URL (what the sticker picker
   * sends), render the sticker image itself instead of a link + embed.
   * Only trusts our own media host — arbitrary external URLs never match.
   */
  const stickerUrl = () => {
    const content = props.message.content?.trim();
    if (!content) return undefined;
    const autumn = client().configuration?.features.autumn.url;
    if (!autumn) return undefined;
    const prefix = `${autumn}/stickers/`;
    if (!content.startsWith(prefix)) return undefined;
    return /^[A-Za-z0-9_-]+$/.test(content.slice(prefix.length))
      ? content
      : undefined;
  };

  /**
   * Origin attribution label for a delivered crosspost copy, resolved from
   * the server-set `crosspost` ids. Falls back to a generic label when the
   * origin server/channel isn't visible to this user.
   */
  const crosspostOrigin = () => {
    const info = props.message.crosspost;
    if (!info) return undefined;
    const server = client().servers.get(info.server_id);
    const channel = client().channels.get(info.channel_id);
    if (server && channel) {
      const name = channel.name ?? channel.id;
      return t`From ${server.name} • #${name}`;
    }
    return t`From another server`;
  };

  /** Only what the channel refuses is said; the rest stays as it was */
  const actionFailed = (error: unknown) => {
    const said = actionRefusal(props.message.channelId, error);
    if (said === null) throw error;
    modals.showError(said);
  };

  /**
   * React with an emoji
   * @param emoji Emoji
   */
  const react = (emoji: string) =>
    props.message.react(emoji).catch(actionFailed);

  /**
   * Remove emoji reaction
   * @param emoji Emoji
   */
  const unreact = (emoji: string) =>
    props.message.unreact(emoji).catch(actionFailed);

  /**
   * Whether this is a local E2EE row; it has no server copy, so server
   * actions (reactions) would 404 and leak the emoji in plaintext
   */
  const isEncrypted = () => !!e2ee?.isEncryptedMessage(props.message.id);

  /**
   * Whether reacting must be withheld: an E2EE row, or a conversation whose
   * new content must not reach the server in plaintext (encrypted, unknown
   * or pending), which covers plaintext rows left over from before it was
   * encrypted
   */
  const contentActionsBlocked = () =>
    isEncrypted() ||
    serverActionsBlocked(e2ee, props.message.channel, client().user?.id);

  /**
   * Whether this row is a Protected channel row: it carries `encrypted`
   * (the server refuses it anywhere else, so presence alone proves it, as in
   * D25), or its channel is server-flagged or pinned on this device (plan
   * D2). Its body is the decrypted view ONLY (D22): server `content`,
   * embeds, attachments, components and other server-set text are never
   * rendered here, even if present (D25 strips them; this is the second
   * guard). The one exception is a plain row from before the channel was
   * protected (design 9.5 arm 3), see `guardedRow`.
   *
   * The LIST's channel decides too (`protectedRowScope`): in a Protected
   * list every row is a Protected row, and one that names another channel
   * is `foreign` and shows the red error marker, never a body.
   */
  const rowScope = createMemo(() =>
    protectedRowScope({
      encrypted: props.message.encrypted,
      rowChannelId: props.message.channelId,
      listChannelId: props.listChannelId,
      rowHeld: client().isProtectedChannel(props.message.channelId),
      listHeld:
        props.listChannelId !== undefined &&
        client().isProtectedChannel(props.listChannelId),
    }),
  );

  /** Whether this row is a Protected channel row (a foreign one included). */
  const protectedRow = () => rowScope() !== "open";

  /**
   * How translation must treat this row's text: only a positively plain row
   * (not E2EE, protected scope exactly "open") may be offered to any engine
   * other than the on-device one
   */
  const sensitivity = () =>
    classifyMessage({ encrypted: isEncrypted(), rowScope: rowScope() });

  /**
   * Whether this row offers a translation: the setting is on, the row is
   * someone else's message, and an engine that may see its text is there.
   * Encrypted and Protected rows count only when the on-device engine is
   * available, whichever engine is picked
   */
  const translatable = () =>
    state.settings.getValue("translation:enabled") &&
    !props.message.systemMessage &&
    props.message.authorId !== client().user?.id &&
    translationEligible({
      sensitivity: sensitivity(),
      engine: state.settings.getValue("translation:engine"),
      googleAllowed: googleTranslateAllowed(),
      deviceAvailable: deviceTranslationAvailable(),
    });

  /** The channel this row is shown in: the list's, else the row's own. */
  const shownChannelId = () => props.listChannelId ?? props.message.channelId;

  /** The decrypted view; never read for a foreign row or any other row. */
  const protectedView = useProtectedMessage(() =>
    rowScope() === "protected" ? props.message.id : undefined,
  );

  /**
   * What a Protected row shows as its body (design 9.3, 9.5), decided in
   * `messageProtectedView.ts`: a marker, the decrypted view, the checking
   * line, or `ordinary` for a plain row from before the channel was
   * protected. A memo: the row reads it many times per render.
   */
  const protectedBody = createMemo(() =>
    protectedRow()
      ? protectedRowBody(
          protectedView(),
          protectedTextPlane(client().e2ee),
          props.message,
          rowScope() === "foreign",
        )
      : undefined,
  );

  /**
   * Whether the row's server-set fields stay off the screen: every Protected
   * row except a plain one. A Protected row with no answer counts as guarded.
   */
  const guardedRow = () =>
    protectedRow() && protectedBody()?.kind !== "ordinary";

  /** Marker shown in place of the body. */
  const protectedMarker = () => {
    const body = protectedBody();
    return body?.kind === "marker" ? body.marker : undefined;
  };

  /** The decrypted view, when there is one to render. */
  const protectedOk = () => {
    const body = protectedBody();
    return body?.kind === "ok" ? body.view : undefined;
  };

  /** An earlier, unprotected row under a date this device can't check. */
  const dateUnchecked = () => {
    const body = protectedBody();
    return body?.kind === "ordinary" && body.dateUnchecked === true;
  };

  /** Reply previews come from the decrypted view, never server `replies`. */
  const protectedReplyIds = () => {
    const view = protectedOk();
    return view ? protectedReplyTargets(view.replies, props.message.id) : [];
  };

  /**
   * The "deleted" / "expired" line the core left in this encrypted row's
   * place (disappearing messages, Slice 1). Read from the native store
   * through the bridge, for a trusted encrypted row only; the row then
   * renders as that line and nothing else (see `E2EEMarkerRow`).
   */
  const e2eeMarker = () => encryptedRowMarker(e2ee, props.message.id);

  /**
   * When this timed row disappears (epoch ms), for its caption: an
   * encrypted row from the native store, a plain direct message from the
   * server's deletion time (Slice 2). `rowExpiry` decides which and never
   * lets the server caption an encrypted or protected row (the row's
   * protected scope, list and foreign rows included). Undefined on every
   * other row.
   */
  const disappearsAt = () =>
    rowExpiry(e2ee, props.message, {
      directMessage: props.message.channel?.type === "DirectMessage",
      protectedRow: protectedRow(),
    });

  /**
   * Whether this row may carry a status mark (Sent / Delivered / Opened):
   * my own message in a 1:1 direct message. Never a group, a server
   * channel or saved notes, and never a system message.
   */
  const statusRow = () =>
    !props.message.systemMessage &&
    props.message.authorId !== undefined &&
    props.message.authorId === client().user?.id &&
    props.message.channel?.type === "DirectMessage";

  /**
   * Whether my send of this row is still in the outbox: sending, unsent or
   * failed (a sent entry is removed). An encrypted row is matched by its
   * sender-made `mid` from the native meta (its row id is the store's, not
   * the entry's), a server row by the entry's key as its nonce. The outbox
   * outlives a reload, so this also covers a send that failed before one.
   * Such a row shows no mark: it may never have reached the peer.
   */
  const statusSendOpen = () => {
    const nonce = props.message.nonce;
    const mid = e2ee?.messageMeta.get(props.message.id)?.mid;
    return state.draft
      .getPendingMessages(props.message.channelId)
      .some(
        (entry) =>
          (mid !== undefined && entry.mid === mid) ||
          (nonce !== undefined && entry.idempotencyKey === nonce),
      );
  };

  /**
   * The native status of a trusted encrypted row, asked of the bridge only
   * for a row that may carry a mark. A memo, so the row holds one accessor
   * instead of asking the bridge on every read.
   */
  const encryptedStatus = createMemo(() =>
    e2ee && statusRow() && isEncrypted()
      ? e2ee.messageStatus(props.message.id)
      : undefined,
  );

  /**
   * The mark this row shows, if any. An encrypted row takes the native
   * status only, and shows nothing without one: never the partner's server
   * pointers, even when they are there. A server row takes those pointers
   * only while the server offers message status, my own setting is on and
   * the DM's combined answer is on; a row this page ever knew as encrypted
   * gets neither. My setting is checked here as well: the server's "off"
   * broadcast is capped and never replayed, so a stale `enabled` entry must
   * not outlive the switch on this side. No mark either until the partner
   * has reported at least once (a pointer is set): an app that cannot
   * report, such as an older one, would otherwise leave "Sent" forever.
   */
  const statusState = createMemo((): MessageStatusState | undefined => {
    if (!statusRow() || statusSendOpen()) return undefined;
    if (isEncrypted()) return encryptedStatus()?.();
    if (e2ee?.wasEncryptedMessage(props.message.id)) return undefined;
    if (!client().messageStatusSupported()) return undefined;
    if (client().user?.messageStatusSetting !== true) return undefined;
    const pointers = client().channelStatus.get(props.message.channelId);
    if (pointers?.enabled !== true) return undefined;
    if (
      typeof pointers.deliveredTo !== "string" &&
      typeof pointers.openedTo !== "string"
    ) {
      return undefined;
    }
    return statusOf(props.message.id, pointers);
  });

  /** The mark itself, built again only when its state changes. */
  const statusMark = createMemo(() => {
    const mark = statusState();
    return mark ? (
      <MessageStatus state={mark} encrypted={isEncrypted()} />
    ) : undefined;
  });

  /*
   * The ordinary row. Written as an accessor rather than inline in the
   * `return` so a marker line can be rendered INSTEAD of it without moving
   * any of it: `protectedMessage.scan.test.ts` pins this body's indentation
   * and hashes its non-protected branches.
   */
  const ordinaryRow = () => (
    <MessageContext message={props.message} reactPicker={reactPicker}>
      <MessageContainer
        ref={msgRef}
        onHover={setIsHovering}
        username={
          <div use:floating={floatingUserMenusFromMessage(props.message)}>
            <span class={typography({ class: "label", size: "large" })}>
              <DisplayName
                user={props.message.author}
                member={props.message.member}
                name={
                  // A server-set masquerade never names a guarded row
                  (guardedRow() ? undefined : props.message.masquerade?.name) ??
                  props.message.member?.nickname ??
                  props.message.author?.displayName ??
                  props.message.author?.username ??
                  props.message.username ??
                  ""
                }
                masquerade={!guardedRow() && !!props.message.masquerade}
                colour={props.message.roleColour}
                brand={isSlogaStaff(props.message.author)}
                animate={!props.isLink}
              />
            </span>
            <GuestTag user={props.message.author} />
          </div>
        }
        avatar={
          <div
            class={avatarContainer()}
            use:floating={floatingUserMenusFromMessage(props.message)}
          >
            <Avatar
              size={state.theme.messageAvatarSize}
              src={
                isHovering()
                  ? props.message.animatedAvatarURL
                  : props.message.avatarURL
              }
            />
          </div>
        }
        contextMenu={
          props.editing
            ? undefined
            : () => (
                <MessageContextMenu
                  message={props.message}
                  reactPicker={reactPicker}
                />
              )
        }
        timestamp={props.message.createdAt}
        edited={props.message.editedAt}
        mentioned={props.message.mentioned}
        highlight={props.highlight}
        editing={props.editing}
        isLink={props.isLink}
        ephemeral={props.message.isEphemeral}
        status={statusMark()}
        tail={props.tail || state.settings.getValue("appearance:compact_mode")}
        header={
          <>
            <Show
              when={
                !guardedRow() &&
                props.message.isInteractionResponse &&
                props.message.commandContext
              }
            >
              <InteractionContext message={props.message} />
            </Show>
            <For each={guardedRow() ? undefined : props.message.replyIds}>
              {(reply_id) => {
                /**
                 * Signal the actual message. On a Protected row only a
                 * target of the shown channel is previewed.
                 */
                const message = () => {
                  const target = client().messages.get(reply_id);
                  return replyTargetShown({
                    protectedRow: protectedRow(),
                    listChannelId: shownChannelId(),
                    targetChannelId: target?.channelId,
                  })
                    ? target
                    : undefined;
                };

                onMount(() => {
                  // A row cached under another channel is not asked for
                  // again. A fetch that fails, or that answers with a row
                  // of another channel, leaves the preview "not loaded".
                  if (!client().messages.get(reply_id)) {
                    props.message.channel
                      ?.fetchMessage(reply_id)
                      .catch(() => undefined);
                  }
                });

                return (
                  <MessageReply
                    mention={props.message.mentionIds?.includes(
                      message()!.authorId!,
                    )}
                    message={message()}
                  />
                );
              }}
            </For>
            <For each={protectedReplyIds()}>
              {(replyId) => (
                <ProtectedReplyPreview
                  id={replyId}
                  channelId={shownChannelId()}
                />
              )}
            </For>
          </>
        }
        info={
          <Switch fallback={<div />}>
            <Match when={props.message.iconRole}>
              <Tooltip content={props.message.iconRole!.name} placement="top">
                <Avatar
                  size={16}
                  shape="rounded-square"
                  src={props.message.iconRole!.icon?.previewUrl}
                />
              </Tooltip>
            </Match>
            <Match
              when={
                props.message.masquerade &&
                props.message.authorId === "01FHGJ3NPP7XANQQH8C2BE44ZY"
              }
            >
              <Tooltip
                content={t`Message was sent on another platform`}
                placement="top"
              >
                <Symbol size={16}>link</Symbol>
              </Tooltip>
            </Match>
            <Match when={props.message.author?.privileged}>
              {/* Staff-owner plan O4: in a server the staff author owns,
                  the same badge reads "Sloga staff" (same icon: the icon
                  font is self-hosted, a new glyph name could render as
                  text). */}
              <Tooltip
                content={
                  props.message.server?.ownerId === props.message.authorId
                    ? staffCopy.staffBadge()
                    : t`Official Communication`
                }
                placement="top"
              >
                <Symbol size={16}>brightness_alert</Symbol>
              </Tooltip>
            </Match>
            <Match when={props.message.author?.bot}>
              <Tooltip content={t`Bot`} placement="top">
                <Symbol size={16} fill>
                  smart_toy
                </Symbol>
              </Tooltip>
            </Match>
            <Match when={props.message.webhook}>
              <Tooltip content={t`Webhook`} placement="top">
                <Symbol size={16} fill>
                  cloud
                </Symbol>
              </Tooltip>
            </Match>
            <Match when={props.message.isSuppressed}>
              <Tooltip content={t`Silent`} placement="top">
                <Symbol size={16} fill>
                  notifications_off
                </Symbol>
              </Tooltip>
            </Match>
            <Match
              when={
                props.message.authorId &&
                dayjs().diff(decodeTime(props.message.authorId), "day") < 1
              }
            >
              <NewUser>
                <Tooltip content={t`New to Sloga`} placement="top">
                  <Symbol size={16} fill>
                    spa
                  </Symbol>
                </Tooltip>
              </NewUser>
            </Match>
            <Match
              when={
                props.message.member &&
                dayjs().diff(props.message.member.joinedAt, "day") < 1
              }
            >
              <NewUser>
                <Tooltip content={t`New to the server`} placement="top">
                  <Symbol size={16}>spa</Symbol>
                </Tooltip>
              </NewUser>
            </Match>
            {/* <Match when={props.message.authorId === "01EX2NCWQ0CHS3QJF0FEQS1GR4"}>
            <span />
            <span>placeholder &middot; </span>
          </Match> */}
          </Switch>
        }
        compact={
          (!guardedRow() && !!props.message.systemMessage) ||
          state.settings.getValue("appearance:compact_mode")
        }
        infoMatch={
          <Match when={!guardedRow() && props.message.systemMessage}>
            <SystemMessageIcon
              systemMessage={props.message.systemMessage!}
              createdAt={props.message.createdAt}
              isServer={!!props.message.server}
            />
          </Match>
        }
      >
        <Show when={!guardedRow() && props.message.systemMessage}>
          <SystemMessage
            systemMessage={props.message.systemMessage!}
            menuGenerator={(user) =>
              user
                ? floatingUserMenus(
                    user!,
                    // TODO: try to fetch on demand member
                    props.message.server?.getMember(user!.id),
                  )
                : {}
            }
            isServer={!!props.message.server}
          />
        </Show>
        {/* The emoji tab reacts on the server; hidden when blocked. On a
            Protected channel only reacting stays: the GIF and sticker
            reply (a plain URL message) is hidden (plan D11) */}
        <Show when={!contentActionsBlocked()}>
          <CompositionMediaPicker
            emojiOnly={protectedRow()}
            onMessage={(content) => {
              if (
                protectedActionsBlocked(protectedRow(), "gif") ||
                protectedActionsBlocked(protectedRow(), "stickers")
              ) {
                return;
              }
              // A disappearing timer is picked in this chat's composer, and a
              // reply from the row cannot carry one: refused before anything
              // is sent, never sent untimed (Slice 2). With no timer picked
              // it goes as before.
              if (state.draft.draftTimer(props.message.channelId) !== null) {
                modals.showError(
                  new Error(t`This message could not be sent with a timer.`),
                );
                return;
              }
              props.message?.channel?.sendMessage({
                content,
                replies: [{ id: props.message.id, mention: true }],
              });
            }}
            onTextReplacement={(emoji) =>
              react(
                emoji.startsWith(":")
                  ? emoji.slice(1, emoji.length - 1)
                  : startsWithPackPUA(emoji)
                    ? emoji.slice(1)
                    : emoji,
              )
            }
          >
            {(trigProps) => {
              trigProps.ref(msgRef);
              setReactPicker({
                ...trigProps,
                onClickGif: (event, ref) => {
                  if (protectedActionsBlocked(protectedRow(), "gif")) return;
                  trigProps.onClickGif(event, ref);
                },
                onClickSticker: (event, ref) => {
                  if (protectedActionsBlocked(protectedRow(), "stickers")) {
                    return;
                  }
                  trigProps.onClickSticker(event, ref);
                },
              });
              return <></>;
            }}
          </CompositionMediaPicker>
        </Show>
        <Show when={!guardedRow() && props.message.isCrosspost}>
          <CrosspostAttribution>
            <Symbol size={14}>campaign</Symbol>
            <span>{crosspostOrigin()}</span>
          </CrosspostAttribution>
        </Show>
        <Switch>
          {/* Editing is hidden on Protected channels (plan D11): a stray
              editing flag still renders the decrypted view below */}
          <Match when={props.editing && !protectedRow()}>
            <EditMessage message={props.message} />
          </Match>
          {/* Protected channel rows (plan D22, design 9.3): a marker IN
              PLACE of the body for anything but a decrypted view, and no
              view yet is `pending`. Never the server content, even when
              present. The decrypted text is translated only on the device:
              the router refuses to send it to Google. Only a plain row
              (design 9.5) passes these three and renders through the
              ordinary branches below */}
          <Match when={protectedMarker()}>
            {(kind) => <ProtectedMessageMarker kind={kind()} />}
          </Match>
          <Match when={protectedOk()}>
            {(view) => (
              <>
                <BreakText>
                  <Markdown content={view().text} />
                </BreakText>
                {/* Nothing to translate on a row that carries only files */}
                <Show when={translatable() && view().text}>
                  <MessageTranslation
                    content={view().text}
                    sensitivity={sensitivity()}
                    messageId={props.message.id}
                  />
                </Show>
                <Show when={view().tsSkew}>
                  <ProtectedMessageMarker kind="ts_skew" />
                </Show>
                <For each={protectedRowNotes(view())}>
                  {(note) => <ProtectedRowNote kind={note} />}
                </For>
                {/* The message's own files, from its ciphertext; the note
                    where this device can't list them */}
                <ProtectedAttachments
                  view={view()}
                  channelId={props.message.channelId}
                  messageId={props.message.id}
                  message={props.message}
                  e2ee={e2ee}
                  fallback={<ProtectedFilesNote view={view()} />}
                />
              </>
            )}
          </Match>
          {/* A row still being checked (design 9.5 arm 2), and any guarded
              row the two branches above did not take: one muted line,
              never the branches below */}
          <Match when={guardedRow()}>
            <ProtectedCheckingLine />
          </Match>
          <Match
            when={isDiceRollMessage(props.message.flags, props.message.content)}
          >
            <DiceRollMessage content={props.message.content!} />
          </Match>
          {/* Renders INSTEAD of the markdown branch: poll messages carry a
              fallback content string ("📊 question") for legacy clients and
              push notifications which must not double-render here */}
          <Match when={isPollMessage(props.message.flags, props.message.poll)}>
            <PollMessage message={props.message} />
          </Match>
          {/* Same rule as polls: sheet messages carry a fallback content
              string ("🛡️ Soft reserves — title") for legacy clients and
              push notifications which must not double-render here */}
          <Match
            when={isSoftResMessage(props.message.flags, props.message.softres)}
          >
            <SoftResMessage message={props.message} />
          </Match>
          {/* Timelocked messages render the sealed envelope INSTEAD of the
              markdown branch; the raw content doubles as a legible fallback
              on clients that predate the feature. A malformed payload fails
              the parse and falls through to plain markdown. */}
          <Match when={isTimelockMessage(props.message.content)}>
            <TimelockMessage content={props.message.content!} />
          </Match>
          {/* Forwarded messages have no content of their own — the whole
              body is the immutable server-copied snapshot */}
          <Match when={props.message.isForwarded}>
            <ForwardedMessage message={props.message} />
          </Match>
          {/* Sticker picker messages: show the sticker, not the URL (the
              lone Image embed for the same URL is suppressed below) */}
          <Match when={stickerUrl()}>
            <StickerImage src={stickerUrl()} alt="Sticker" loading="lazy" />
          </Match>
          <Match when={props.message.content && !isOnlyGIF()}>
            <BreakText>
              <Markdown content={props.message.content!} />
            </BreakText>
            {/* An ordinary row goes to the engine the user picked. An
                encrypted row is translated only on the device: the router
                refuses to send it to Google, so without the on-device
                engine it is not offered at all */}
            <Show when={translatable()}>
              <MessageTranslation
                content={props.message.content!}
                sensitivity={sensitivity()}
                messageId={props.message.id}
              />
            </Show>
          </Match>
        </Switch>
        {/* Never on a guarded row: attachments, embeds and components there
            are server-set, not from the ciphertext. A plain row from before
            the channel was protected shows its own (design 9.5) */}
        <Show when={!guardedRow()}>
          <For each={props.message.attachments}>
            {(attachment) => (
              <Attachment message={props.message} file={attachment} />
            )}
          </For>
          <For each={e2ee?.attachmentsFor(props.message.id) ?? []}>
            {(meta) => (
              <EncryptedAttachment
                meta={meta}
                messageId={props.message.id}
                message={props.message}
                e2ee={e2ee!}
              />
            )}
          </For>
          <For each={stickerUrl() ? [] : props.message.embeds}>
            {(embed) => <Embed embed={embed} />}
          </For>
          {/* Bot-author gating (defence-in-depth) lives inside the
              renderer, which fetches the author on cache miss */}
          <Show when={props.message.components?.length}>
            <MessageComponents message={props.message} />
          </Show>
        </Show>
        {/* Muted, never red: the row itself is an ordinary one */}
        <Show when={dateUnchecked()}>
          <RowNoteLine role="note" data-protected-note="date_unchecked">
            <Symbol size={14}>info</Symbol>
            <span>{dateUncheckedCopy()}</span>
          </RowNoteLine>
        </Show>
        {/* Timed rows only (encrypted, or a plain direct message the
            server times): when the row disappears. Under the files as
            well as the text, so voice, video, camera and file rows show
            it the same way */}
        <Show when={disappearsAt()}>
          {(at) => <DisappearsIn expiresAt={at()} />}
        </Show>
        <Show when={!guardedRow() && props.message.isCrossposted}>
          <PublishedChip>
            <Symbol size={14}>campaign</Symbol>
            <span>
              <Trans>Published</Trans>
            </span>
          </PublishedChip>
        </Show>
        <Show when={props.message.isEphemeral}>
          <EphemeralNotice>
            <Symbol size={14}>visibility_off</Symbol>
            <span>
              <Trans>
                Only you can see this — it disappears when you reload.
              </Trans>
            </span>
            <a onClick={() => props.message.dismiss()}>
              <Trans>Dismiss</Trans>
            </a>
          </EphemeralNotice>
        </Show>
        <Show when={!guardedRow() && props.message.thread}>
          <a href={props.message.thread!.path}>
            <ThreadPill>
              <Symbol size={16}>subdirectory_arrow_right</Symbol>
              <span class="name">{props.message.thread!.name}</span>
              <span class="action">
                <Trans>View Thread</Trans>
              </span>
            </ThreadPill>
          </a>
        </Show>
        <Show when={!contentActionsBlocked()}>
          <Reactions
            reactions={
              props.message.reactions as never as Map<string, Set<string>>
            }
            interactions={guardedRow() ? undefined : props.message.interactions}
            userId={client().user!.id}
            addReaction={react}
            removeReaction={unreact}
          />
        </Show>
      </MessageContainer>
    </MessageContext>
  );

  return (
    <Show when={e2eeMarker()} fallback={ordinaryRow()}>
      {(kind) => (
        <E2EEMarkerRow
          kind={kind()}
          id={props.message.id}
          createdAt={props.message.createdAt}
          highlight={props.highlight}
          isLink={props.isLink}
        />
      )}
    </Show>
  );
}

/**
 * Reply preview on a Protected channel row (plan D22 / D25). The target's
 * text comes ONLY from its decrypted view, else its marker or `pending`;
 * server content, attachments, masquerades and forwarded snapshots are
 * never read. A target outside this channel is shown as not loaded: the
 * reply ids are CLIENT-CLAIMED inside the sender's ciphertext.
 *
 * It resolves ONLY from rows already loaded on this device and never
 * fetches an uncached target: a fetch would tell the server which message
 * this one replies to (design 1 / R6). An uncached target stays "not
 * loaded" until its page arrives with the normal history.
 */
function ProtectedReplyPreview(props: { id: string; channelId: string }) {
  const { t } = useLingui();
  const client = useClient();

  const target = () => {
    const message = client().messages.get(props.id);
    return message?.channelId === props.channelId ? message : undefined;
  };

  const view = useProtectedMessage(() => (target() ? props.id : undefined));
  const body = () =>
    protectedViewClass(view(), protectedTextPlane(client().e2ee));
  const marker = () => {
    const b = body();
    return b.kind === "marker" ? b.marker : undefined;
  };

  // Only a decrypted view has a line. A plain target (an ordinary earlier
  // message) shows its author and no text: nothing of the row is read here.
  const text = () => {
    const b = body();
    if (b.kind !== "ok") return "";
    const v = b.view;
    // Only files: a fixed line, nothing of the files themselves.
    if (!v.text.trim() && filesNoteShown(v)) {
      return (v.files?.length ?? 0) > 1
        ? t`Sent multiple attachments`
        : t`Sent an attachment`;
    }
    const line = v.text.length > 128 ? v.text.slice(0, 128) + "..." : v.text;
    return line.replace(/\n/g, " ");
  };

  return (
    <Switch fallback={<MessageReply />}>
      <Match when={target()?.author?.relationship === "Blocked"}>
        <ReplyBase>
          <Trans>Blocked User</Trans>
        </ReplyBase>
      </Match>
      <Match when={target()}>
        {(message) => (
          <ReplyBase>
            <div
              class={replyUser()}
              use:floating={floatingUserMenusFromMessage(message())}
            >
              <Avatar src={message().avatarURL} size={14} />
              <span class={typography({ class: "label", size: "large" })}>
                <DisplayName
                  user={message().author}
                  member={message().member}
                  name={
                    message().member?.nickname ??
                    message().author?.displayName ??
                    message().author?.username ??
                    ""
                  }
                  colour={message().roleColour}
                  brand={isSlogaStaff(message().author)}
                />
              </span>
            </div>
            <ReplyLink href={message().path}>
              <Switch
                fallback={<ReplyText>{renderSimpleMarkdown(text())}</ReplyText>}
              >
                <Match when={marker()}>
                  {(kind) => (
                    <ReplyMarker>
                      <ProtectedMessageMarker kind={kind()} />
                    </ReplyMarker>
                  )}
                </Match>
                <Match when={body().kind === "checking"}>
                  <ReplyText>
                    <ProtectedCheckingLine />
                  </ReplyText>
                </Match>
              </Switch>
            </ReplyLink>
          </ReplyBase>
        )}
      </Match>
    </Switch>
  );
}

/**
 * The line a row shows while its channel's history state is not loaded or
 * verified (design 9.5 arm 2): fixed copy, nothing of the row.
 */
function ProtectedCheckingLine() {
  return (
    <CheckingLine role="note" data-protected-row="checking">
      {rowStateCopy("checking")}
    </CheckingLine>
  );
}

/**
 * One note under a decrypted body (design 9.2): what could not be checked
 * about the row. Fixed copy by kind.
 */
function ProtectedRowNote(props: { kind: RowNote }) {
  return (
    <RowNoteLine role="note" data-protected-note={props.kind}>
      <Symbol size={14}>info</Symbol>
      <span>{rowNoteCopy(props.kind)}</span>
    </RowNoteLine>
  );
}

/**
 * Muted line in place of a body that is still being checked
 */
const CheckingLine = styled("div", {
  base: {
    color: "var(--md-sys-color-outline)",
    fontStyle: "italic",
  },
});

/**
 * Small muted note under a decrypted body, one per line
 */
const RowNoteLine = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    width: "fit-content",
    maxWidth: "100%",
    marginTop: "var(--gap-xs)",
    color: "var(--md-sys-color-outline)",
    fontSize: "0.75rem",
    fontStyle: "italic",
  },
});

/**
 * Author of a Protected channel reply preview
 */
const replyUser = cva({
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    flexShrink: 0,
    whiteSpace: "nowrap",
  },
});

/**
 * Jump link around a Protected channel reply preview's body
 */
const ReplyLink = styled("a", {
  base: {
    display: "flex",
    minWidth: 0,
    alignItems: "center",
    gap: "var(--gap-md)",
  },
});

/**
 * Decrypted reply text, one line
 */
const ReplyText = styled("div", {
  base: {
    overflow: "hidden",
    alignItems: "center",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
  },
});

/**
 * Keeps a marker on the one-line reply bar (no box, same glyph and copy)
 */
const ReplyMarker = styled("div", {
  base: {
    minWidth: 0,
    overflow: "hidden",
    whiteSpace: "nowrap",

    "& [data-protected-marker]": {
      marginBlock: 0,
      padding: 0,
      border: "none",
      background: "transparent",
      fontSize: "inherit",
    },
  },
});

/**
 * New user indicator
 */
const NewUser = styled("div", {
  base: {
    fill: "var(--md-sys-color-primary)",
  },
});

/**
 * Avatar container
 */
const avatarContainer = cva({
  base: {
    height: "fit-content",
    borderRadius: "var(--borderRadius-circle)",
  },
});

/**
 * Break all text and prevent overflow from math blocks
 */
const BreakText = styled("div", {
  base: {
    wordBreak: "break-word",

    "& .math": {
      overflowX: "auto",
      overflowY: "hidden",
      maxHeight: "100vh",
    },
  },
});

/**
 * "Only you can see this" notice under an ephemeral interaction response
 */
const EphemeralNotice = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    marginTop: "var(--gap-sm)",

    color: "var(--md-sys-color-outline)",
    fontSize: "0.75rem",

    "& a": {
      color: "var(--md-sys-color-primary)",
      cursor: "pointer",
      fontWeight: 500,
    },
  },
});

/**
 * Sticker rendered in place of a sticker-URL message
 */
const StickerImage = styled("img", {
  base: {
    width: "160px",
    height: "160px",
    objectFit: "contain",
    objectPosition: "left center",
    display: "block",
    margin: "var(--gap-xs) 0",
  },
});

/**
 * Origin attribution shown above a delivered crosspost copy's content
 */
const CrosspostAttribution = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    marginBottom: "2px",

    color: "var(--md-sys-color-outline)",
    fontSize: "0.75rem",
    fontWeight: 500,
  },
});

/**
 * Chip marking an announcement message that has been published
 */
const PublishedChip = styled("div", {
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    marginTop: "var(--gap-sm)",
    width: "fit-content",

    color: "var(--md-sys-color-primary)",
    fontSize: "0.75rem",
    fontWeight: 500,
  },
});

/**
 * Pill linking to the thread anchored to this message
 */
const ThreadPill = styled("div", {
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    marginTop: "var(--gap-sm)",
    padding: "var(--gap-sm) var(--gap-md)",
    width: "fit-content",
    maxWidth: "100%",
    borderRadius: "var(--borderRadius-md)",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
    cursor: "pointer",
    transition: "var(--transitions-fast) background",

    "&:hover": {
      background: "var(--md-sys-color-surface-container-highest)",
    },

    "& .name": {
      fontWeight: 600,
      overflow: "hidden",
      whiteSpace: "nowrap",
      textOverflow: "ellipsis",
    },

    "& .action": {
      flexShrink: 0,
      color: "var(--md-sys-color-primary)",
    },
  },
});
