import { createCountdownFromNow } from "@solid-primitives/date";
import {
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  from,
  on,
  onCleanup,
  onMount,
  untrack,
  useContext,
} from "solid-js";

import { useLingui } from "@lingui-solid/solid/macro";
import type { ApplicationCommandData, Message, PlainWriteKind } from "stoat.js";
import {
  Channel,
  EncryptedOnlyBlockedError,
  ProtectedChannelUnavailable,
  ProtectedFieldRefusedClient,
} from "stoat.js";

import { styled } from "styled-system/jsx";

import { SOFTRES_CREATION_ENABLED } from "@revolt/app";
import { serverActionsBlocked } from "@revolt/app/interface/channels/text/e2eeTranscriptTrust";
import {
  composerOffersInvite,
  desktopShell,
  inviteOutcomeShown,
  inviteShareIn,
  shareInviteText,
} from "@revolt/app/interface/channels/text/encryptedOnlyInvite";
import type { E2EEBridge } from "@revolt/client";
import { E2EESendError, useClient, useE2EE, useSound } from "@revolt/client";
import { composerE2EEModeFor } from "@revolt/client/e2eeBadge";
import {
  oneDeviceLacks,
  timedSendAvailableOn,
} from "@revolt/client/e2eeEphemeral";
import {
  buildPlainWriteInput,
  dmPeerId,
} from "@revolt/client/encryptedOnlyGuard";
import {
  confirmPeerChanged,
  latchVersion,
  latchedForClient,
} from "@revolt/client/encryptedOnlyLatch";
import { decideForKind } from "@revolt/client/encryptedOnlyPolicy";
import {
  ephemeralDmAdvertised,
  loadEphemeralDmFlag,
} from "@revolt/client/ephemeralDmFlag";
import { guestSendBlock, isGuestUser } from "@revolt/client/guestPolicy";
import {
  type CanAttachResult,
  canAttach,
  protectedSendSizeRefusal,
} from "@revolt/client/protectedAttachmentPolicy";
import {
  attachRefusalCopy,
  composerCopy,
  errorUiCopy,
  markerCopy,
  messageCopy,
  noticeCopy,
  panelCopy,
  recoveryCopy,
  rowStateCopy,
} from "@revolt/client/protectedCopy";
import {
  isProtectedSendError,
  waitsForRecovery,
} from "@revolt/client/protectedSendError";
import { serverStateKey } from "@revolt/client/protectedServerCopy";
import {
  causeWithHold,
  channelCauseNote,
  plainBlock,
  plainRefusal,
} from "@revolt/client/protectedServerNotice";
import {
  channelCauseCopy,
  channelFailureCopy,
  plainBlockCopy,
  tryAgainCopy,
} from "@revolt/client/protectedServerNoticeCopy";
import { serverSnapshotsOf } from "@revolt/client/protectedServerStore";
import {
  type ProtectedAction,
  type ProtectedComposerMode,
  type ProtectedErrorContext,
  type ProtectedErrorUi,
  type ProtectedNoticeKind,
  type ProtectedShieldState,
  protectedActionsBlocked,
  protectedNoticeForError,
  shieldPresentation,
} from "@revolt/client/protectedShield";
import {
  protectedSelfIds,
  signingDeviceOf,
} from "@revolt/client/protectedSigningDevice";
import {
  isStorageRefusal,
  storageReadingsOf,
} from "@revolt/client/protectedStorageMeter";
import type { ProtectedChannelView } from "@revolt/client/protectedTextTypes";
import {
  noteProtTankRefusal,
  useProtectedMessage,
  useProtectedServer,
  useProtectedShield,
} from "@revolt/client/useProtectedChannel";
import { MAIN_CTX, useWindowCtx } from "@revolt/client/windowCtx";
import { CONFIGURATION, debounce, useDevice } from "@revolt/common";
import { largeFilesKeptFor } from "@revolt/common/lib/attachmentRetention";
import {
  encryptedLimit,
  refreshSendLimitIfStale,
  subscribeSendLimit,
} from "@revolt/common/lib/e2eeSendLimit";
import {
  E2EE_CHUNKED_THRESHOLD,
  LEGACY_ONE_SHOT,
  isChunkedSize,
} from "@revolt/common/lib/e2eeSizes";
import { pickUploadLimit } from "@revolt/common/lib/uploadLimit";
import { useError, useTime } from "@revolt/i18n";
import { Keybind, KeybindAction, createKeybind } from "@revolt/keybinds";
import { unicodeEmojiPackPrefix } from "@revolt/markdown/emoji/UnicodeEmoji";
import { useModals } from "@revolt/modal";
import type { ProtectedOwnerReviewProps } from "@revolt/modal/modals/ProtectedOwnerReview";
import { useState } from "@revolt/state";
import {
  ALLOWED_IMAGE_TYPES,
  isFirstFileNeedsText,
  isTimerNotHonored,
} from "@revolt/state/stores/Draft";
import {
  FIRST_FILE_NEEDS_TEXT_SEND_ERROR,
  PEER_CHANGED_SIDE,
  sendRefusalSide,
} from "@revolt/state/stores/draftSendError";
import {
  type ZipTarget,
  CameraMessageButton,
  ComposerPopover,
  CompositionMediaPicker,
  FileCarousel,
  FileDropAnywhereCollector,
  FilePasteCollector,
  IconButton,
  MessageBox,
  MessageReplyPreview,
  Tooltip,
  VoiceMessageButton,
  canPickFolder,
  cancelZips,
  humanFileSize,
  usePickedFolder,
  zipJobs,
} from "@revolt/ui";
import { SnackbarContext } from "@revolt/ui/components/design/Snackbar";
import { useRecoveryStands } from "@revolt/ui/components/features/protected/ProtectedRecoveryCard";
import { ProtectedShieldIcon } from "@revolt/ui/components/features/protected/ProtectedShieldIcon";
import { expandTrailingEmoticon } from "@revolt/ui/components/features/texteditor/emoticonExpansion";
import { Symbol } from "@revolt/ui/components/utils/Symbol";
import { useSearchSpace } from "@revolt/ui/components/utils/autoComplete";

import { createTimedOutUntil } from "../../../lib/timedOut";

import { GameLookupPicker } from "./GameLookupPicker";
import {
  type DisappearBlock,
  type TimedRefusalCopy,
  disappearGate,
  dropsChoice,
  timedRefusalCopy,
} from "./disappearTimer";
import {
  type ComposerAction,
  type ComposerNotice,
  type ComposerView,
  composerBlockFor,
  composerViewFor,
  kindBlockFor,
  peerAwaitsConfirm,
  peerChangedKeys,
  refusalBlock,
} from "./encryptedOnlyComposer";
import {
  type GameCommand,
  type GameLookupOutcome,
  type GameLookupResult,
  isPrivateConversation,
  parseGameCommand,
  runGameLookup,
} from "./gameLookup";
import { commandsUnanswered, createSlashHold } from "./slashHold";
import { slowmodeEndsAt } from "./slowmodeWait";

/** Longest wait for the slash commands of a channel before a `/word` send */
const COMMANDS_WAIT_MS = 5_000;

/** What the last request for slash commands came to, and for which channel */
interface LoadedCommands {
  channelId: string;
  commands: ApplicationCommandData[];
  /** Whether the server gave no answer */
  failed: boolean;
}

interface Props {
  /**
   * Channel to compose for
   */
  channel: Channel;

  /**
   * Notify parent component when a message is sent
   */
  onMessageSend?: () => void;
}

/** How an invite shared from a window with no toast went, and where */
type InviteInline = { channelId: string; kind: "copied" | "failed" };

/**
 * Protected channels whose `maybe_unsent` notice (plan D10) was dismissed
 * in this session. Module scope so a dismissal outlives a composer remount
 * (channel switch, chat window); never persisted.
 */
const [maybeUnsentDismissed, setMaybeUnsentDismissed] = createSignal<
  ReadonlySet<string>
>(new Set());

/**
 * Message composition engine
 */
export function MessageComposition(props: Props) {
  const state = useState();
  const { t } = useLingui();
  const describeError = useError();
  const client = useClient();
  const e2ee = useE2EE();
  const sound = useSound();
  const { openModal } = useModals();
  const { layout, isMobile } = useDevice();

  /** Whether the signed-in user is a temporary guest */
  const guest = () => isGuestUser(client().user);

  /** Guest: the emoji picker has no GIF or sticker tab */
  const guestPicker = (): { emojiOnly?: true } =>
    guest() ? { emojiOnly: true } : {};

  /**
   * Files from a paste or a drop. A guest gets one notice and nothing is
   * queued; everyone else goes on as before.
   * @param files List of files
   * @param target Captured at the gesture, if any
   */
  function onCollectedFiles(files: File[], target?: ZipTarget) {
    if (guest()) {
      openModal({
        type: "error2",
        error: new Error(
          t`Guests can't send files. Create your account to unlock everything.`,
        ),
      });
      return;
    }
    onFiles(files, target);
  }

  /**
   * Advisory line above the editor for a guest's draft. It never stops a
   * send: the server decides.
   * @returns Copy, or undefined when there is nothing to say
   */
  function guestNotice(): string | undefined {
    if (!guest()) return undefined;
    const pings = (draft().replies ?? []).filter((r) => r.mention).length;
    const block = guestSendBlock(draft().content ?? "", pings);
    if (block === "mentions") {
      return t`Guests can mention one person per message.`;
    }
    if (block === "link") return t`Guests can't post links.`;
    return undefined;
  }

  /**
   * One zip owner per channel this composer has shown. The composer is not
   * remounted on a channel switch, and a folder can take a while to zip, so
   * a zip belongs to the channel it was dropped in: its tile shows only
   * there and its file goes into that channel's draft, never the one on
   * screen when it finishes.
   */
  const zipOwners = new Map<string, object>();
  const zipChannels = new WeakMap<object, string>();

  /**
   * Zip owner for a channel
   * @param channelId Channel
   * @returns Owner, the same object each time
   */
  function zipOwnerFor(channelId: string) {
    let owner = zipOwners.get(channelId);
    if (!owner) {
      owner = {};
      zipOwners.set(channelId, owner);
      zipChannels.set(owner, channelId);
    }
    return owner;
  }

  /**
   * Targets captured on a protected channel, with what the file policy read
   * then. Their files are only ever that channel's encrypted files, even when
   * the composer shows another channel by the time they arrive.
   */
  const protectedGestures = new WeakMap<
    ZipTarget,
    { state: ProtectedShieldState | null; capability: boolean | null }
  >();

  /**
   * Target for a folder gesture made now: this channel and its upload limit
   * @returns Target
   */
  const zipTarget = (): ZipTarget => {
    const target: ZipTarget = {
      owner: zipOwnerFor(props.channel.id),
      maxBytes: attachmentSizeLimit(),
    };
    if (protectedChannel()) {
      protectedGestures.set(target, {
        state: protectedShield()?.state ?? null,
        capability: attachCapability(),
      });
    }
    return target;
  };

  // Leaving the composer cancels its zips: nothing lands later or reports
  // an error over another screen
  onCleanup(() => {
    for (const owner of zipOwners.values()) cancelZips(owner);
  });

  const resolvePickedFolder = usePickedFolder();

  /**
   * Window this composer renders in: the main window, or a chat window whose
   * document differs from the global `document`
   */
  const windowCtx = useWindowCtx();

  /**
   * On phones and tablets the composer splits into two bars (see MessageBox);
   * the bottom bar always carries a send button since there's no reliable
   * enter-to-send on touch keyboards.
   */
  const isStackedLayout = () => layout() !== "desktop";
  const showSendButton = () =>
    isStackedLayout() || state.settings.getValue("appearance:show_send_button");

  /**
   * E2EE send mode for this conversation (DMs only). Reflects the native
   * layer's local-truth decision — "encrypted", "blocked" (identity change
   * pending acceptance), or undefined for plaintext/non-DM/web.
   */
  const peerUserId = createMemo(() =>
    props.channel.type === "DirectMessage"
      ? props.channel.recipient?.id
      : undefined,
  );

  /**
   * The E2EE conversation id — the peer user id for DMs, the channel id for
   * encrypted group DMs (slice 5). The `sendModes` cache is keyed by this.
   */
  const conversationId = createMemo(() =>
    props.channel.type === "DirectMessage"
      ? props.channel.recipient?.id
      : props.channel.type === "Group"
        ? props.channel.id
        : undefined,
  );
  const isGroup = createMemo(() => props.channel.type === "Group");
  /** Whether E2EE is enabled + published on THIS device */
  const selfE2EEEnabled = createMemo(() => {
    const s = e2ee?.status.get("state");
    return !!s?.enabled && !!s?.published;
  });

  /** Whether the DM peer advertises E2EE opt-in (server discovery hint) */
  const peerE2EEEnabled = createMemo(
    () => !!props.channel.recipient?.e2eeEnabled,
  );

  /**
   * Composer indicator state (DMs only). "encrypt" is the ONLY state derived
   * from real local truth (pinned keys + sticky marker) — it stays green
   * whether the peer is online or offline, and never downgrades. The others
   * are honest hints about a not-yet-encrypted conversation:
   * - "encrypt"     → encryption established → green closed lock
   * - "pending"     → both sides opted in but no session yet; it starts on
   *                   the first message → neutral lock-clock (NOT green,
   *                   because a server could lie about the peer's opt-in)
   * - "unencrypted" → THIS device is on but the peer has NOT opted in →
   *                   red open lock (a genuine mismatch)
   * - "blocked"     → peer identity change pending acceptance → amber warning
   * - "unconfirmed" → groups only: this device has no group state and cannot
   *                   show the group is unencrypted → amber warning; sends
   *                   wait for an explicit plaintext confirmation
   * - undefined     → neither side is using E2EE (or non-DM) → no indicator
   *
   * Derived from the shared encryption badge (`e2eeBadge.ts`) so this and
   * the chat-window badge cannot disagree; its spec pins it to the logic
   * that lived here before.
   */
  const e2eeMode = createMemo(() => {
    const conv = conversationId();
    if (!conv) return undefined;
    return composerE2EEModeFor({
      mode: e2ee?.sendModes.get(conv),
      isGroup: isGroup(),
      selfEnabled: selfE2EEEnabled(),
      peerAdvertises: peerE2EEEnabled(),
      // Known off with no native layer; `selfE2EEEnabled` reads this same
      // status, so it can only be true once this is
      e2eeLoaded: !e2ee || !!e2ee.status.get("state"),
    });
  });

  /**
   * A DM or group whose native send mode is not read yet, on a device that
   * is opted in or whose own E2EE status is not read yet either. The first
   * send may still go encrypted, so files are held to the encrypted limit
   * too until the mode is known.
   */
  const e2eeModeUnloaded = () => {
    const conv = conversationId();
    if (!conv || !e2ee || e2ee.sendModes.get(conv) !== undefined) return false;
    return selfE2EEEnabled() || !e2ee.status.get("state");
  };

  /** The encrypted send limit, following each new engine answer */
  const sendLimit = from(subscribeSendLimit, encryptedLimit());

  /** Material symbol for the current indicator state */
  const e2eeIcon = () => {
    switch (e2eeMode()) {
      case "blocked":
      case "unconfirmed":
        return "gpp_maybe";
      case "peer_downgraded":
        return "lock_open";
      case "pending":
        return "lock_clock";
      case "unencrypted":
        return "lock_open";
      default:
        return "lock";
    }
  };

  /**
   * A plaintext group this device could turn encryption on for (slice 5).
   * The only entry point to group E2EE — shown as an affordance next to the
   * composer. Groups have no per-peer advertise hint, so this appears
   * whenever this device is E2EE-capable and the group is not yet encrypted.
   * An "unconfirmed" group (no group state on this device, plaintext not
   * proven) is offered it too.
   */
  const groupCanEnable = createMemo(() => {
    if (!isGroup() || !selfE2EEEnabled()) return false;
    const mode = e2ee?.sendModes.get(props.channel.id);
    return mode === "plaintext" || mode === "unconfirmed";
  });

  // `currentSlowmode` must be declared BEFORE `pollAllowed`: the latter's
  // createMemo evaluates eagerly and reads `currentSlowmode()`, so declaring
  // it afterwards is a temporal-dead-zone ReferenceError that crashes
  // MessageComposition and blanks every channel pane.
  // It is the end of the running wait in epoch ms, worked out from the
  // channel's slowmode as it is now, and undefined while sending is open.
  const [slowmodeTick, setSlowmodeTick] = createSignal(0);
  const currentSlowmode = createMemo((): number | undefined => {
    slowmodeTick();
    const now = Date.now();
    const end = slowmodeEndsAt(
      client().userSlowmodes.get(props.channel.id),
      props.channel.slowmode,
      props.channel.havePermission("BypassSlowmode"),
      now,
    );
    if (end === undefined) return undefined;

    // Looked at every second rather than once at the end: timers stand still
    // while a device sleeps, and one long timer would keep sending blocked for
    // the time slept
    const timer = setTimeout(
      () => setSlowmodeTick((n) => n + 1),
      Math.min(end - now, 1000),
    );
    onCleanup(() => clearTimeout(timer));
    return end;
  });

  /**
   * Protected channel (plan D9c, D11): the server reports it protected or
   * this device pinned it. A predicate of its own on purpose:
   * `plaintextFeaturesBlocked` is false without E2EE and for every server
   * channel. Independent of `e2ee`, so the web hides the same actions.
   * Declared before `pollAllowed`, which reads it eagerly (see above).
   */
  const protectedChannel = createMemo(() =>
    client().isProtectedChannel(props.channel.id),
  );

  /**
   * Whether a composer action is hidden here (plan D11). Files are the one
   * action a protected channel may open (S3), on the policy's word only.
   * @param action Action
   */
  const protectedHides = (action: ProtectedAction) =>
    protectedActionsBlocked(protectedChannel(), action, {
      attachments: attachOpen(),
    });

  /**
   * Design 9.1 shield, read-only (the open lifecycle is mounted once in
   * `TextChannel.tsx`)
   */
  const protectedShield = useProtectedShield(() => props.channel.id);

  /**
   * Composer mode on a protected channel (design 9.1): `enabled` only in
   * the `protected` state. A shield that is still loading, or missing for a
   * channel the SDK holds protected, is `disabled` (fail closed). Undefined
   * for every other channel.
   */
  const protectedComposer = createMemo<ProtectedComposerMode | undefined>(
    () => {
      if (!protectedChannel()) return undefined;
      const shield = protectedShield();
      return shield ? shieldPresentation(shield.state).composer : "disabled";
    },
  );

  /**
   * Any other channel this device sends nothing plain into: the server calls
   * it ordinary while this device holds its server as Protected, or which
   * servers those are is not read yet. The guard refuses the send anyway;
   * this says so before anyone types.
   */
  const protectedServer = useProtectedServer(() => props.channel.serverId);
  /** A server this channel may belong to is new here, and not asked about yet */
  const serverUnasked = () =>
    e2ee?.protectedChannelUnasked(props.channel.id) === true;
  const plainServerBlock = createMemo(() =>
    protectedChannel()
      ? null
      : plainBlock(
          plainRefusal(
            client().plainWriteRefusal(props.channel.id),
            serverUnasked(),
          ),
          protectedServer.protectedServerCheck(),
        ),
  );

  /** Whether this device can use the channel; files are not asked before */
  const protectedCapable = createMemo(
    () => protectedChannel() && protectedShield()?.capable === true,
  );

  /** Whether this shell has the channel file commands; null = not read yet */
  const [attachCapability, setAttachCapability] = createSignal<boolean | null>(
    null,
  );

  // The last answer stays until a new one is there: it is about this shell,
  // and the shield alone already refuses while the device can't use the
  // channel. Asked untracked: the call reads the bridge's status, and every
  // tick of that would take the attach control, and its focus, away.
  createEffect(() => {
    if (!protectedCapable() || !e2ee) return;

    let current = true;
    onCleanup(() => (current = false));
    untrack(() => e2ee.protectedAttachmentsAvailable()).then(
      (available) => current && setAttachCapability(available === true),
      () => current && setAttachCapability(false),
    );
  });

  /**
   * Whether this shell has the channel stream commands, which a channel file
   * above 20 MiB needs; null = not read yet. A bridge without the probe,
   * an error and any answer but true are all "no".
   */
  const [channelStreams, setChannelStreams] = createSignal<boolean | null>(
    null,
  );

  createEffect(() => {
    if (!protectedCapable() || !e2ee) return;
    if (!("channelStreamsAvailable" in e2ee)) return;
    const probe = e2ee.channelStreamsAvailable;
    if (typeof probe !== "function") return;

    let current = true;
    onCleanup(() => (current = false));
    untrack(
      () => new Promise<unknown>((answer) => answer(probe.call(e2ee))),
    ).then(
      (available) => current && setChannelStreams(available === true),
      () => current && setChannelStreams(false),
    );
  });

  /**
   * S3: whether files may be attached here now, and the limits. Only for a
   * protected channel.
   * @param files The whole list the message would carry; absent for the
   * control itself
   */
  const attachDecision = (files?: readonly { size: number }[]) =>
    canAttach({
      channelState: protectedShield()?.state,
      capability: attachCapability(),
      flag: e2ee?.protectedFlag(),
      flagStripped: client().isProtectedFlagStripped(props.channel.id),
      files,
      // Only for a list of files: a full channel keeps its attach control,
      // so the refusal can be shown and asked about again
      allowance: files && storageAllowance(props.channel.id),
      channelStreams: channelStreams(),
      encryptedLimit: sendLimit(),
    });

  /**
   * The channel's storage as last read, for the file policy; null = unknown,
   * which the policy allows. Unknown once a draft file was prepared: an
   * earlier try may hold the space it needs, so only the server can tell.
   * @param channelId Channel ID
   */
  function storageAllowance(channelId: string) {
    const tried = (state.draft.getDraft(channelId).files ?? []).some(
      (id) => state.draft.getFile(id)?.protectedFile !== undefined,
    );
    return tried ? null : storageReadingsOf(client()).fresh(channelId);
  }

  /**
   * Read the channel's storage again after it was called full, here or by
   * the server; any other answer changes nothing.
   * @param channelId Channel ID
   * @param refusal The policy's refusal, or what a send threw
   */
  function storageCalledFull(channelId: string, refusal: unknown) {
    if (!isStorageRefusal(refusal)) return;
    void storageReadingsOf(client()).refresh(channelId);
  }

  /** The attach controls, paste and drop of a protected channel */
  const attachOpen = createMemo(
    () =>
      protectedChannel() &&
      props.channel.havePermission("UploadFiles") &&
      attachDecision().ok,
  );

  /**
   * Why files are refused on a protected channel, in words
   * @param files The whole list the message would carry
   * @returns Copy, or undefined when they may go
   */
  function attachRefusal(
    files?: readonly { size: number }[],
  ): string | undefined {
    const decision = attachDecision(files);
    if (!decision.ok) {
      storageCalledFull(props.channel.id, { code: decision.reason });
      return protectedRefusalText(decision, files);
    }
    return props.channel.havePermission("UploadFiles")
      ? undefined
      : noticeCopy("files_not_permitted");
  }

  /**
   * A protected refusal in words. A file above 20 MiB and at most the
   * chunked threshold has no channel route, so it is refused even when the
   * channel takes larger files: that refusal names the band, never the
   * channel's limit, which the file is under.
   * @param decision The policy's refusal
   * @param files The list it was asked about, in the same order
   * @returns Copy
   */
  function protectedRefusalText(
    decision: Extract<CanAttachResult, { ok: false }>,
    files?: readonly { size: number }[],
  ): string {
    const first = files?.find(
      (file) => protectedSendSizeRefusal(file.size, decision.maxSize) !== null,
    );
    if (
      decision.reason === "too_big" &&
      first !== undefined &&
      first.size <= decision.maxSize
    ) {
      const low = humanFileSize(LEGACY_ONE_SHOT);
      const high = humanFileSize(E2EE_CHUNKED_THRESHOLD);
      return t`Files larger than ${low} and up to ${high} can't be sent in this channel.`;
    }
    return attachRefusalCopy(decision, {
      sharedPool: props.channel.inPinnedServer,
    });
  }

  /**
   * The most specific notice for the shield; a loading shield is
   * re-securing
   */
  const protectedNotice = (): ProtectedNoticeKind => {
    const shield = protectedShield();
    if (!shield) return "resecuring";
    return (
      shield.notice ?? shieldPresentation(shield.state).notice ?? "unverified"
    );
  };

  /** What Sloga's servers last said of the channel's server */
  const serverSnapshot = (channel: Channel) =>
    serverSnapshotsOf(client())?.reader.snapshotOf(channel.serverId ?? "");

  const protectedCause = () => {
    const shield = protectedShield();
    return shield
      ? channelCauseNote({
          state: shield.state,
          cause: shield.cause,
          seatListError: shield.view?.seatListError,
          signerRemoved: shield.view?.signerRemoved,
        })
      : null;
  };
  /** As in the pill: why the owner's new device can't be accepted now. */
  const ownerHold = createMemo(() => {
    const serverId = props.channel.serverId;
    if (protectedCause() !== "owner_unknown" || !serverId) return null;
    // It ends by time too, so it is asked again with the store's clock
    serverSnapshotsOf(client())?.reader.now();
    return e2ee?.protectedServerOwnerConfirm(serverId)?.hold ?? null;
  });
  /** What a Protected server adds to the notice, the pill's words. */
  const protectedCauseText = (): string | null => {
    const note = causeWithHold(protectedCause(), ownerHold());
    if (note === null) return null;
    const messages = serverSnapshot(props.channel)?.messages;
    return channelCauseCopy(note, null, false, messages)?.[0] ?? null;
  };

  /**
   * FXU: this device runs the D21 successor itself, so a poisoned-group
   * notice reads "Re-securing with a new group..." here only (the pill's
   * rule, `signingDeviceOf`).
   */
  const protectedSigningDevice = () =>
    signingDeviceOf(protectedShield(), protectedSelfIds(client()));
  /** The channel is this account's own: the pill's words for its owner. */
  const protectedOwnerUser = () => {
    const self = client()?.user?.id;
    return self !== undefined && props.channel.server?.ownerId === self;
  };

  /**
   * D10: the manager found no delivered row for an orphan send. Shown in
   * every shield state until dismissed for this channel (the manager's
   * flag stays set for the session).
   */
  const maybeUnsentShown = () =>
    protectedChannel() &&
    protectedShield()?.view?.maybeUnsent === true &&
    !maybeUnsentDismissed().has(props.channel.id);

  /** Hide the D10 notice for this channel until the next session. */
  function dismissMaybeUnsent() {
    const id = props.channel.id;
    setMaybeUnsentDismissed((prev) => new Set(prev).add(id));
  }

  /**
   * Whether features that put new plaintext on the server (polls, scheduled
   * messages, the disappearing timer, slash commands) are withheld here.
   * The trust module decides this for every send mode, so an "unconfirmed"
   * group, a mode that has not loaded yet, and any mode added later fail
   * closed instead of slipping past a list of known encrypted modes. Server
   * channels, threads and web are never blocked. The "unconfirmed" check is
   * a second key on this composer's own reading of the same cache.
   * Declared before `pollAllowed`, which reads it eagerly (see above).
   */
  const plaintextFeaturesBlocked = createMemo(
    () =>
      serverActionsBlocked(e2ee, props.channel, client().user?.id) ||
      e2eeMode() === "unconfirmed",
  );

  /**
   * What this device's cache says about a conversation, for the
   * Encrypted-only composer block
   * @param channel Conversation
   */
  function encryptedOnlyViewFor(channel: Channel): ComposerView {
    const peerId = dmPeerId(client(), channel);
    return composerViewFor(
      e2ee,
      channel,
      peerId,
      !!(peerId && client().users.get(peerId)?.e2eeEnabled),
    );
  }

  /**
   * Encrypted-only chats: the policy facts for this conversation. Tracks
   * the latch and the memory of peers and groups, the peer and the group.
   * Declared before `pollAllowed`, which reads it eagerly (see above).
   */
  const encryptedOnlyInput = createMemo(() => {
    latchVersion();
    return buildPlainWriteInput(client(), props.channel);
  });

  /**
   * Whether a plain write of this kind may go into this conversation. Only
   * ever false in a DM or group that Encrypted-only chats applies to.
   * @param kind What would be written
   */
  const encryptedOnlyAllows = (kind: PlainWriteKind) =>
    decideForKind(kind, encryptedOnlyInput()) === "allow-plain";

  /**
   * The composer block when the policy refuses a send here: the reason in
   * words in place of the editor, with a button where one helps
   */
  const encryptedOnlyBlock = createMemo(() =>
    composerBlockFor(encryptedOnlyInput(), encryptedOnlyViewFor(props.channel)),
  );

  /**
   * Polls are server-counted plaintext by construction, so the composer
   * fails closed for encrypted (or blocked) conversations — this client-side
   * gate is the E2EE enforcement point, mirroring message_send (the server
   * cannot reliably know a conversation's encryption state).
   */
  const pollAllowed = createMemo(
    () =>
      ["TextChannel", "Thread", "Group", "DirectMessage"].includes(
        props.channel.type,
      ) &&
      props.channel.havePermission("SendMessage") &&
      !plaintextFeaturesBlocked() &&
      !guest() &&
      !protectedHides("poll") &&
      encryptedOnlyAllows("poll") &&
      e2eeMode() !== "encrypt" &&
      e2eeMode() !== "blocked" &&
      // Peer downgraded but this side hasn't consented to plaintext yet —
      // polls are stored plaintext server-side, so fail closed like blocked
      e2eeMode() !== "peer_downgraded" &&
      // Slowmode: creating a poll sends a message, so the affordance hides
      // during an active cooldown (server enforces regardless)
      !currentSlowmode(),
  );

  /**
   * Soft-reserve sheets are server-authoritative plaintext exactly like
   * polls, so they share the poll gate (E2EE fail-closed + slowmode) —
   * plus the feature-wide creation switch, which keeps the affordance
   * dark until the loot catalog verification pass is done.
   */
  const softresAllowed = createMemo(
    () =>
      SOFTRES_CREATION_ENABLED &&
      !protectedHides("softres") &&
      encryptedOnlyAllows("softres") &&
      pollAllowed(),
  );

  /**
   * Scheduled messages are stored on the server as plaintext until they
   * fire, so the composer fails closed for encrypted (or blocked)
   * conversations — same client-side E2EE enforcement point as polls.
   * Attachments are not supported for scheduling (v1: text and replies).
   */
  const scheduleAllowed = createMemo(
    () =>
      ["TextChannel", "Thread", "Group", "DirectMessage"].includes(
        props.channel.type,
      ) &&
      props.channel.havePermission("SendMessage") &&
      !plaintextFeaturesBlocked() &&
      !guest() &&
      !protectedHides("schedule") &&
      encryptedOnlyAllows("schedule") &&
      e2eeMode() !== "encrypt" &&
      e2eeMode() !== "blocked" &&
      e2eeMode() !== "peer_downgraded",
  );

  /**
   * The disappearing-message timer (`disappearTimer.ts`). A plain 1:1
   * direct message offers it only where the server takes the timer and
   * deletes the message itself (`ephemeralDmAdvertised`, Slice 2); a group,
   * a server channel or an older server never gets it, because nothing on
   * this device deletes a plain message. It stays hidden in encrypted (or
   * blocked, or peer-downgraded) conversations on that route and wherever
   * new plaintext is withheld. An encrypted 1:1 direct message offers it
   * when the native core can honor a timer there (`timedSendAvailable`),
   * and shows it disabled with the reason when this app or the other
   * person's cannot. Either way the timer rides the draft into the send,
   * and the server or the core sends the message timed or it is refused,
   * never sent without the timer. Protected channels never get it.
   * `disappearModeKnown` is declared before the memo, which reads it
   * eagerly (see above).
   */
  const disappearModeKnown = () => {
    if (!e2ee) return true;
    if (!e2ee.status.get("state")) return false;
    const conversation = conversationId();
    return (
      conversation === undefined ||
      e2ee.sendModes.get(conversation) !== undefined
    );
  };
  // The server's word that it takes the timer: `features.ephemeral_dm` in
  // a raw `GET /` (`ephemeralDmFlag.ts`), never `client().configuration`,
  // which holds the controller's local stub and never carries it. The
  // controller asks on every connect; a direct message composer asks again
  // only while there is no answer yet (that request failed, or has not been
  // made). The gate reads the reactive answer.
  createEffect(() => {
    if (
      props.channel.type === "DirectMessage" &&
      ephemeralDmAdvertised() === undefined
    ) {
      void loadEphemeralDmFlag(client().api);
    }
  });
  const disappearGateNow = createMemo(() =>
    disappearGate({
      protectedHidden: protectedHides("disappearing_timer"),
      dm: props.channel.type === "DirectMessage",
      mode: e2eeMode(),
      modeKnown: disappearModeKnown(),
      plaintextBlocked: plaintextFeaturesBlocked(),
      ephemeralDm: ephemeralDmAdvertised(),
      timed: () => timedSendAvailableOn(e2ee, props.channel),
    }),
  );
  const disappearAllowed = createMemo(
    () =>
      !protectedHides("disappearing_timer") &&
      disappearGateNow().kind === "offered",
  );

  /** Why the timer shows disabled here, if it does */
  const disappearBlocked = (): DisappearBlock | undefined => {
    const gate = disappearGateNow();
    return gate.kind === "disabled" ? gate.reason : undefined;
  };

  /**
   * Timelocked messages are sealed ON DEVICE before they ever leave the
   * composer, so unlike polls/scheduling there is no plaintext-on-server
   * concern and no E2EE exclusion: the sealed content rides the normal send
   * path (and through message E2EE, where active) as ordinary text. Hidden
   * on a protected channel all the same (plan D11).
   */
  const timelockAllowed = createMemo(
    () =>
      ["TextChannel", "Thread", "Group", "DirectMessage"].includes(
        props.channel.type,
      ) &&
      props.channel.havePermission("SendMessage") &&
      !guest() &&
      !protectedHides("timelock") &&
      !currentSlowmode(),
  );

  // Prime the send-mode cache when the conversation opens so the indicator
  // is correct before the first send
  createEffect(
    on(peerUserId, (peer) => {
      if (peer && e2ee) {
        void e2ee.primeSendMode(peer);
        // Device-lifecycle fixes §1: DM-open device reconcile (TTL-
        // guarded) — events alone strand a peer's new device when missed.
        e2ee.reconcilePeerOnOpen(peer);
      }
    }),
  );

  // Groups: prime the send-mode cache (drives the indicator + the "Encrypt
  // this group" affordance), then reconcile the displayed roster against the
  // pinned one (announces added-but-unpinned members, drops departed).
  createEffect(
    on(
      () => (isGroup() ? props.channel.id : undefined),
      (id) => {
        if (id && e2ee) {
          void e2ee.primeGroupMode(id);
          void e2ee.groupReconcile(props.channel);
        }
      },
    ),
  );

  const countdownForEntry = createMemo(() => {
    const end = currentSlowmode();
    if (!end) return;
    // Add 100 ms here so the countdown has a bit to render
    return createCountdownFromNow(end + 100);
  });

  const isSlowmodeExempt = (): boolean => {
    return props.channel.havePermission("BypassSlowmode");
  };

  const cooldownRemaining = createMemo(() => {
    if (!props.channel.slowmode || isSlowmodeExempt()) return 0;

    const cd = countdownForEntry();
    if (!cd) return 0;

    const [store] = cd;

    const h = store.hours ?? 0;
    const m = store.minutes ?? 0;
    const s = store.seconds ?? 0;

    const totalSeconds = h * 3600 + m * 60 + s;
    return totalSeconds > 0 ? totalSeconds : 0;
  });

  const slowmodeText = createMemo(() => {
    const s = cooldownRemaining();
    if (!s) return "";

    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;

    if (h > 0) {
      return `${h}:${m.toString().padStart(2, "0")}:${sec.toString().padStart(2, "0")}`;
    }
    return `${m}:${sec.toString().padStart(2, "0")}`;
  });

  const slowmodeWaitTime = createMemo(() => {
    const s = props.channel.slowmode;
    if (!s) return "";
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;

    if (h > 0 && m === 0 && sec === 0)
      return h === 1 ? t`1 hour` : t`${h} hours`;
    if (m > 0 && sec === 0 && h === 0)
      return m === 1 ? t`1 minute` : t`${m} minutes`;

    const parts = [];
    if (h > 0) parts.push(h === 1 ? t`1 hour` : t`${h} hours`);
    if (m > 0) parts.push(m === 1 ? t`1 minute` : t`${m} minutes`);
    if (sec > 0) parts.push(sec === 1 ? t`1 second` : t`${sec} seconds`);
    return parts.join(" ");
  });

  createKeybind(KeybindAction.CHAT_JUMP_END, () =>
    setNodeReplacement(["_focus"]),
  );

  createKeybind(KeybindAction.CHAT_FOCUS_COMPOSITION, () =>
    setNodeReplacement(["_focus"]),
  );

  /**
   * Get the draft for the current channel
   * @returns Draft
   */
  function draft() {
    return state.draft.getDraft(props.channel.id);
  }

  const messageLength = () => draft().content?.length ?? 0;

  const maxMessageLength = () => {
    const cl = client();
    return cl.configured()
      ? (cl.configuration?.features.limits.default.message_length ?? 2000)
      : 2000;
  };

  const isAlmostTooLong = () => messageLength() > maxMessageLength() - 200;

  const wayTooLong = () => messageLength() > maxMessageLength() + 9999;

  const dayjs = useTime();

  /**
   * The viewer's active timeout in this server, re-evaluated when it expires.
   * DMs and groups have no server member, so this is always undefined there.
   */
  const timedOutUntil = createTimedOutUntil(() => props.channel.server?.member);

  /**
   * Whether the viewer may type in this channel at all.
   *
   * Reads the timeout tick so the composer comes back on its own when a
   * timeout lapses: the SDK permission check compares the timeout against a
   * `new Date()` taken at call time, and nothing re-runs it at the expiry.
   */
  const sendingAllowed = () => {
    timedOutUntil();
    // Design 9.1: on a protected channel the composer exists only in the
    // `protected` state; every other state shows its notice instead
    const protectedMode = protectedComposer();
    if (protectedMode !== undefined && protectedMode !== "enabled") {
      return false;
    }
    // Refused by what this device knows of the server (the draft is kept)
    if (plainServerBlock()) {
      return false;
    }
    // Encrypted-only chats: a send here would be refused, so the reason
    // shows in place of the editor (the draft is kept)
    if (encryptedOnlyBlock()) {
      return false;
    }
    return (
      props.channel.havePermission("SendMessage") &&
      // Archived/locked threads are read-only unless the user can manage
      // the parent channel (mirrors the server-side write-lock).
      (!(props.channel.archived || props.channel.locked) ||
        props.channel.havePermission("ManageChannel"))
    );
  };

  /**
   * The owner's own recovery of this channel is signed and not sent: nothing
   * goes on before the owner continues or discards it. Whatever else the
   * shield has to say, that is what to do here.
   */
  const recoveryStands = useRecoveryStands(() =>
    protectedChannel() ? props.channel.id : undefined,
  );

  /** The way to the two buttons for it, shown beside the text */
  const protectedBlockedAction = () =>
    recoveryStands() && protectedBlockedText()
      ? {
          label: recoveryCopy.openSettings(),
          onClick: () =>
            openModal({
              type: "settings",
              config: "channel",
              context: props.channel,
              page: "protected",
            }),
        }
      : undefined;

  /**
   * Composer notice on a protected channel whose shield is not `protected`
   * (design 9.1): re-securing (the draft is kept), no seat, not available
   * on this device (or E2EE off on this desktop, product choice 6; or
   * Sloga too old, S2 `client_outdated`), refused for capacity (S2 D35),
   * or verification failed (the loud banner above names the cause). The
   * rule is `protectedComposerLine`; the channel's display name fills the
   * capacity copy, never its id.
   */
  const protectedBlockedText = (): string | undefined => {
    const mode = protectedComposer();
    if (mode === undefined) return undefined;
    const line = protectedComposerLine({
      mode,
      state: protectedShield()?.state ?? null,
      notice: protectedNotice(),
      hasDraft: mode === "disabled" && !!draft().content?.trim(),
      recoveryStands: recoveryStands(),
    });
    switch (line.kind) {
      case "input":
        return undefined;
      case "sending_blocked":
        return composerCopy.sendingBlocked();
      case "recovery":
        return line.draftKept
          ? `${recoveryCopy.unfinished()} ${composerCopy.draftKept()}`
          : recoveryCopy.unfinished();
      case "notice": {
        const notice = noticeCopy(
          line.notice,
          null,
          null,
          props.channel.name ?? null,
          {
            signingDevice: protectedSigningDevice(),
            ownerUser: protectedOwnerUser(),
          },
        );
        const said = protectedCauseText() ?? notice;
        return line.draftKept ? `${said} ${composerCopy.draftKept()}` : said;
      }
      default: {
        const _exhaustive: never = line;
        return composerCopy.sendingBlocked();
      }
    }
  };

  /** The list could not be read: a person can have it read again */
  const plainBlockedAction = () =>
    plainServerBlock() === "checking_failed"
      ? {
          label: tryAgainCopy(),
          onClick: () => {
            protectedServer.retryProtectedServerList().catch(() => {
              // The words above the button still say what is wrong
              console.warn("[protected] server list not read");
            });
          },
        }
      : undefined;

  /**
   * Composer notice while the viewer is timed out, in place of the generic
   * no-permission text. A protected channel's notice comes first.
   */
  const blockedText = () => {
    const protectedText = protectedBlockedText();
    if (protectedText) {
      return protectedText;
    }

    const plain = plainServerBlock();
    if (plain) {
      return plainBlockCopy(plain, protectedServer.protectedServerCheck());
    }

    const block = encryptedOnlyBlock();
    if (block) {
      // A window with no toast says how the invite went here
      const invite = inviteInlineText();
      if (invite) return `${encryptedOnlyText(block.notice)} ${invite}`;
      return encryptedOnlyText(block.notice);
    }

    const until = timedOutUntil();
    if (!until) {
      return undefined;
    }

    const time = dayjs(until).format("lll");
    return t`You are timed out until ${time}`;
  };

  /**
   * Encrypted-only chats: the words for a refused write. Where they are the
   * refusal's own, the app's error words (`useError`) give them.
   * @param notice Which words
   */
  function encryptedOnlyText(notice: ComposerNotice | "first-file"): string {
    switch (notice) {
      case "group-not-encrypted":
        // The full sentence and "Leave" are in the banner above the messages
        return t`You can't write in this group while Encrypted-only chats is on.`;
      case "group-enable":
        // Comes with the "Turn on encryption" button
        return t`Turn on encryption for this group to send messages.`;
      case "sender-dm":
        return describeError(new EncryptedOnlyBlockedError("sender"));
      case "recipient":
      case "group":
      case "setup":
      case "open-app":
      case "dm":
      case "peer-changed":
        return describeError(new EncryptedOnlyBlockedError(notice));
      case "first-file":
        return describeError(FIRST_FILE_NEEDS_TEXT_SEND_ERROR);
      default: {
        const exhaustive: never = notice;
        return exhaustive;
      }
    }
  }

  /**
   * Encrypted-only chats: the button text for an action
   * @param action Action
   */
  function encryptedOnlyActionLabel(action: ComposerAction): string {
    switch (action) {
      case "enable-device":
      case "enable-group":
        return t`Turn on encryption`;
      case "send-anyway":
        return t`Send anyway`;
      default: {
        const exhaustive: never = action;
        return exhaustive;
      }
    }
  }

  /**
   * A refused write shown above the composer, until the draft or the
   * channel changes.
   */
  const [encryptedOnlyNotice, setEncryptedOnlyNotice] = createSignal<{
    channelId: string;
    text: string;
    action: ComposerAction | null;
  } | null>(null);

  /**
   * Failed messages in this channel refused for a peer who may have left
   * Encrypted-only. Read from the outbox, so the notice that offers
   * "Send anyway" for them outlives typing, a channel switch and a reload.
   */
  const peerChangedRows = createMemo(() => {
    latchVersion();
    return peerChangedKeys(
      state.draft.getPendingMessages(props.channel.id),
      latchedForClient(client().user?.id),
    );
  });

  /**
   * The line above the composer: a refused write, or else the failed
   * messages waiting for "Send anyway" while the peer is not confirmed yet
   * (unless the composer block already offers it)
   */
  const encryptedOnlyLine = () => {
    const notice = encryptedOnlyNotice();
    if (notice?.channelId === props.channel.id) return notice;
    if (
      !peerChangedRows().length ||
      !peerAwaitsConfirm(encryptedOnlyInput()) ||
      encryptedOnlyBlock()?.action === "send-anyway"
    ) {
      return undefined;
    }
    return {
      channelId: props.channel.id,
      text: encryptedOnlyText("peer-changed"),
      action: "send-anyway" as const,
    };
  };

  /**
   * Show a write refused for not being encrypted, in words: the app's guard
   * (`EncryptedOnlyBlockedError`), the encryption bridge
   * (`E2EEEncryptedOnlyError`, `E2EEPeerChangedError`) or the server
   * (`EncryptionRequired`). Never the bare reason.
   * @param error What the write threw
   * @param channel Where it went
   * @returns Whether it was such a refusal
   */
  function showEncryptedOnlyRefusal(error: unknown, channel: Channel): boolean {
    const side = sendRefusalSide(error);
    if (!side) return false;

    const block = refusalBlock(
      side,
      buildPlainWriteInput(client(), channel),
      encryptedOnlyViewFor(channel),
    );
    setEncryptedOnlyNotice({
      channelId: channel.id,
      text: block ? encryptedOnlyText(block.notice) : describeError(error),
      action: block?.action ?? null,
    });
    return true;
  }

  /**
   * Run an Encrypted-only action for this channel
   * @param action Action
   */
  function runEncryptedOnlyAction(action: ComposerAction) {
    const channel = props.channel;
    switch (action) {
      case "enable-device":
        // Keys that were never registered finish setup instead, as on the
        // Encryption settings page
        openModal({
          type: e2ee?.publishPending.get("state")
            ? "e2ee_finish_setup"
            : "e2ee_enable",
        });
        return;
      case "enable-group":
        openModal({ type: "e2ee_enable_group", channelId: channel.id });
        return;
      case "send-anyway": {
        const peerId = dmPeerId(client(), channel);
        if (!peerId) return;
        // Only confirms: sending comes back on, and nothing is sent from
        // here. Each failed message keeps its own "Send anyway".
        confirmPeerChanged(peerId, client().user?.id);
        setEncryptedOnlyNotice(null);
        return;
      }
      default: {
        const exhaustive: never = action;
        return exhaustive;
      }
    }
  }

  /**
   * The button inside the composer block, if it offers one
   */
  const encryptedOnlyBlockedAction = () => {
    if (protectedBlockedText()) return undefined;
    const action = encryptedOnlyBlock()?.action;
    if (!action) {
      return encryptedOnlyInviteOffered()
        ? {
            label: t`Share invite`,
            onClick: () => void shareEncryptionInvite(),
          }
        : undefined;
    }
    return {
      label: encryptedOnlyActionLabel(action),
      onClick: () => runEncryptedOnlyAction(action),
    };
  };

  /**
   * Your own message is refused here because the other person does not
   * have encryption on: offer to invite them
   */
  const encryptedOnlyInviteOffered = createMemo(() => {
    const peerId = dmPeerId(client(), props.channel);
    return composerOffersInvite(
      encryptedOnlyBlock(),
      encryptedOnlyInput(),
      encryptedOnlyViewFor(props.channel).peerOptedIn,
      !!(peerId && client().users.get(peerId)?.bot),
      client().user?.e2eeOnly === true,
    );
  });

  /** Not every window that shows a composer has a snackbar */
  const snackbar = useContext(SnackbarContext);

  /**
   * How the last invite went, for a window with no toast: shown after the
   * composer block's words in that channel only
   */
  const [inviteInline, setInviteInline] = createSignal<InviteInline | null>(
    null,
  );
  let inviteInlineTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(inviteInlineTimer));

  /** The words for `inviteInline` in this channel, if any */
  const inviteInlineText = () => {
    const shown = inviteInline();
    if (!shown || shown.channelId !== props.channel.id) return undefined;
    return shown.kind === "copied"
      ? t`Invite copied to the clipboard.`
      : t`Could not copy to the clipboard.`;
  };

  /**
   * Share the invite to turn on encryption: the share sheet, or else the
   * clipboard. Both use the window this composer is in, so a chat window
   * shares from itself; a desktop shell always copies. The one snackbar
   * renders in the main window (`src/index.tsx`), so a chat window says how
   * it went inline in the composer block instead of a toast.
   */
  async function shareEncryptionInvite() {
    const channelId = props.channel.id;
    clearTimeout(inviteInlineTimer);
    setInviteInline(null);
    const { deps, toast: toastHere } = inviteShareIn(
      windowCtx.win,
      snackbar ? MAIN_CTX.win : undefined,
      desktopShell(),
    );
    const outcome = await shareInviteText(
      t`Sloga's servers refuse unencrypted direct messages to me. To message me, turn on encryption in the Sloga app: Settings > Encryption.`,
      deps,
    );
    const shown = inviteOutcomeShown(outcome, toastHere);
    if (!shown) return;
    if (shown.place === "toast") {
      snackbar?.show({
        message:
          shown.kind === "copied"
            ? t`Invite copied to the clipboard.`
            : t`Could not copy to the clipboard.`,
        placement: "bottom",
        closeable: true,
      });
      return;
    }
    setInviteInline({ channelId, kind: shown.kind });
    // A copy is confirmed for a moment; a failure stays until the next try
    if (shown.kind === "copied") {
      inviteInlineTimer = setTimeout(() => setInviteInline(null), 5000);
    }
  }

  // Whether the send button should be active/clickable
  const canSend = createMemo(() => {
    const draftContent = draft()?.content ?? "";
    const draftFiles = draft()?.files ?? [];

    const tooLong = messageLength() > maxMessageLength();

    const isSlowmode = currentSlowmode();

    return (
      !tooLong &&
      (draftContent.trim().length > 0 || draftFiles.length > 0) &&
      !isSlowmode
    );
  });

  // TEMP
  function currentValue() {
    return draft()?.content ?? "";
  }

  const [initialValue, setInitialValue] = createSignal([
    currentValue(),
  ] as const);

  const [nodeReplacement, setNodeReplacement] =
    createSignal<readonly [string | "_focus", "unfocused"?]>();

  /**
   * Empty markers rendered either side of the message box. MessageBox takes
   * no ref and swaps its root element between layouts, so "inside the
   * composer" means "between the markers"
   */
  let composerStart: HTMLSpanElement | undefined;
  let composerEnd: HTMLSpanElement | undefined;

  function isInComposer(node: Node | null) {
    if (!node || !composerStart || !composerEnd) return false;
    return (
      !!(
        composerStart.compareDocumentPosition(node) &
        Node.DOCUMENT_POSITION_FOLLOWING
      ) &&
      !!(
        composerEnd.compareDocumentPosition(node) &
        Node.DOCUMENT_POSITION_PRECEDING
      )
    );
  }

  // Focus anywhere in the message box marks this composer as the one
  // mentions go to. The listener sits on the markers' parent (the channel
  // pane), which outlives MessageBox's layout swaps, rather than on the
  // document, where other composers' focus would also arrive.
  onMount(() => {
    const parent = composerStart?.parentElement;
    if (!parent) return;

    const onFocusIn = (event: FocusEvent) => {
      if (isInComposer(event.target as Node | null)) {
        state.draft.noteComposerFocus(props.channel.id, windowCtx.id);
      }
    };

    parent.addEventListener("focusin", onFocusIn);
    onCleanup(() => parent.removeEventListener("focusin", onFocusIn));
  });

  // Register this composer for its channel so replies, edits and mentions
  // reach it. The channel prop can change while mounted, so re-register on
  // change; the unregister removes only this registration, not a composer
  // another window mounted since.
  createEffect(
    on(
      () => props.channel.id,
      (channelId) => {
        onCleanup(
          state.draft.registerNodeReplacement(channelId, setNodeReplacement),
        );

        // A focused composer that switches channel won't see a new focus
        // event, so the last-focused channel would still name the old one
        if (isInComposer(windowCtx.doc.activeElement)) {
          state.draft.noteComposerFocus(channelId, windowCtx.id);
        }
      },
    ),
  );

  createEffect(
    on(
      () => props.channel,
      () => setInitialValue([currentValue()]),
      { defer: true },
    ),
  );

  createEffect(
    on(
      () => currentValue(),
      (value) => {
        if (value === "") {
          setInitialValue([""]);
        }
      },
      { defer: true },
    ),
  );
  // END TEMP

  /**
   * Keep track of last time we sent a typing packet
   */
  let isTyping: number | undefined = undefined;

  /**
   * Send typing packet
   */
  function startTyping() {
    if (typeof isTyping === "number" && +new Date() < isTyping) return;

    const ws = client()!.events;
    if (ws.state() === 2) {
      isTyping = +new Date() + 2500;
      ws.send({
        type: "BeginTyping",
        channel: props.channel.id,
      });
    }
  }

  /**
   * Send stop typing packet
   */
  function stopTyping() {
    if (isTyping) {
      const ws = client()!.events;
      if (ws.state() === 2) {
        isTyping = undefined;
        ws.send({
          type: "EndTyping",
          channel: props.channel.id,
        });
      }
    }
  }

  /**
   * Stop typing after some time
   */
  const delayedStopTyping = debounce(stopTyping, 1000); // eslint-disable-line solid/reactivity

  /**
   * Send a dice roll via the server-authoritative roll endpoint.
   *
   * The server parses the notation, rolls with its own RNG and sends the
   * result message carrying the DiceRoll flag — results cannot be spoofed
   * by clients. Uses raw fetch: the generated typed client drops bodies
   * for routes missing from its tables.
   */
  async function sendRoll(notation: string) {
    // Second key behind the hidden dice menu and the sendMessage guard: a
    // roll is a server-written plaintext message (plan D11)
    if (protectedHides("roll")) {
      openModal({
        type: "error2",
        error: new Error(noticeCopy("channel_protected")),
      });
      return;
    }

    if (props.channel.type !== "TextChannel") {
      openModal({
        type: "error2",
        error: t`Dice rolls are only available in server channels.`,
      });
      return;
    }

    // Encrypted-only chats: this raw request bypasses the SDK, so its plain
    // write guard runs here before it. Rolls only reach server channels
    // today (above), where the guard always lets them through; it stays as
    // the key for when that changes.
    const channel = props.channel;
    try {
      client().plainWriteGuard?.(channel, "roll");
    } catch (error) {
      if (showEncryptedOnlyRefusal(error, channel)) return;
      openModal({ type: "error2", error });
      return;
    }

    try {
      const c = client();
      const [authHeader, authValue] = c.authenticationHeader;
      const response = await fetch(
        `${c.options.baseURL}/channels/${channel.id}/roll`,
        {
          method: "POST",
          headers: {
            [authHeader]: authValue,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ notation }),
        },
      );

      if (!response.ok) {
        let detail = "";
        try {
          const data = await response.json();
          // The server's refusal for not being encrypted, in words
          if (showEncryptedOnlyRefusal(data, channel)) return;
          detail = data?.error ?? data?.type ?? "";
        } catch {
          /* no body */
        }
        throw new Error(detail || t`Dice roll failed (${response.status})`);
      }

      // Success — clear the /roll command from the draft
      state.draft.setDraft(channel.id, { content: "" });
      sound.playSound("messageSent");
      props.onMessageSend?.();
    } catch (error) {
      openModal({
        type: "error2",
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  /**
   * Game lookups (`/game`, `/wowitem`, `/champion`): a short status line
   * above the composer, and the open result picker, if any. Both close when
   * the draft is edited or the channel changes, so they never describe text
   * that is no longer there.
   */
  const [lookupNotice, setLookupNotice] = createSignal<string | null>(null);
  const [lookupPending, setLookupPending] = createSignal(false);
  const [gameResults, setGameResults] = createSignal<GameLookupResult[] | null>(
    null,
  );
  const draftText = createMemo(() => currentValue());

  createEffect(
    on(
      [draftText, () => props.channel.id],
      () => {
        setLookupNotice(null);
        setGameResults(null);
        setEncryptedOnlyNotice(null);
      },
      { defer: true },
    ),
  );

  /**
   * Run a game lookup command and open the picker on its results.
   *
   * The privacy gate inside `runGameLookup` (copied from `sendInteraction`)
   * fails closed: a DM or group is looked up only when the native layer says
   * it is exactly plaintext, and a refused lookup makes no request. Either
   * way the command is never sent as a message, and the draft stays.
   * Uses raw fetch like `sendRoll`.
   */
  async function runGameCommand(command: GameCommand) {
    if (lookupPending()) return;

    const channel = props.channel;
    const draftAtStart = currentValue();
    setGameResults(null);
    setLookupNotice(null);
    setLookupPending(true);

    let outcome: GameLookupOutcome;
    try {
      const c = client();
      outcome = await runGameLookup({
        channelType: channel.type,
        getSendMode: e2ee ? () => e2ee.sendModeNowFor(channel) : undefined,
        fetchImpl: (input, init) => fetch(input, init),
        baseURL: c.options.baseURL,
        authHeader: c.authenticationHeader,
        command,
      });
    } catch {
      outcome = { kind: "failed" };
    }
    setLookupPending(false);

    // The user moved on while the lookup ran: drop the answer
    if (props.channel.id !== channel.id || currentValue() !== draftAtStart) {
      return;
    }

    switch (outcome.kind) {
      case "denied":
        setLookupNotice(
          e2ee && isPrivateConversation(channel.type)
            ? t`Game lookup isn't available in encrypted chats.`
            : t`Game lookup isn't available in this conversation.`,
        );
        break;
      case "empty-query":
        setLookupNotice(t`Type a name to look up after the command.`);
        break;
      case "results":
        if (outcome.results.length) {
          setGameResults(outcome.results);
        } else {
          const query = command.query;
          setLookupNotice(t`No results for “${query}”.`);
        }
        break;
      case "busy":
        setLookupNotice(t`Too many lookups, try again in a moment.`);
        break;
      case "disabled":
        setLookupNotice(t`That lookup isn't available right now.`);
        break;
      case "failed":
        setLookupNotice(t`Lookup failed. Try again.`);
        break;
    }
  }

  /**
   * Send the picked result's URL as an ordinary message, through the normal
   * send path (replies, E2EE pre-send guard, slowmode, outbox); the embed
   * pipeline draws the card. The command text is put back if nothing was
   * sent, so the draft is cleared only by a successful send.
   */
  async function pickGameResult(result: GameLookupResult) {
    setGameResults(null);

    const channelId = props.channel.id;
    const command = draft().content ?? "";
    state.draft.setDraft(channelId, { ...draft(), content: result.url });

    /**
     * `sendDraft` takes the draft as its first step, so the URL still being
     * in the draft means the send stopped before that
     */
    const restoreIfUnsent = () => {
      const current = state.draft.getDraft(channelId);
      if (current.content === result.url) {
        state.draft.setDraft(channelId, { ...current, content: command });
      }
    };

    try {
      await sendMessage();
    } catch (error) {
      restoreIfUnsent();
      // As it is, so the dialog puts an API error into words
      openModal({ type: "error2", error });
      return;
    }

    restoreIfUnsent();
    setNodeReplacement(["_focus"]);
  }

  /**
   * Close the picker without sending; the draft was never changed
   */
  function cancelGameLookup() {
    setGameResults(null);
    setNodeReplacement(["_focus"]);
  }

  /**
   * Parse the argument string of a slash invocation into option values.
   *
   * Accepts `name:value` tokens (values may be double-quoted to contain
   * spaces). As a convenience, when the command has exactly one required
   * option and the input contains no `name:` tokens, the whole remainder
   * becomes that option's value (`/say hello world`).
   */
  function parseCommandOptions(
    command: ApplicationCommandData,
    args: string,
  ): Record<string, string> {
    const options: Record<string, string> = {};
    const trimmed = args.trim();
    if (!trimmed) return options;

    const tokenRe = /([\w-]+):(?:"([^"]*)"|(\S*))/g;
    let match: RegExpExecArray | null;
    let sawToken = false;
    while ((match = tokenRe.exec(trimmed))) {
      sawToken = true;
      options[match[1]] = match[2] ?? match[3] ?? "";
    }

    if (!sawToken) {
      const required = (command.options ?? []).filter((o) => o.required);
      const target = required[0] ?? (command.options ?? [])[0];
      if (target) options[target.name] = trimmed;
    }

    return options;
  }

  // "Waiting for the bot" indicator after invoking a slash command —
  // cleared when the response message arrives (correlated by interaction
  // id via `command_context`) or after a 15s timeout.
  const [pendingInvoke, setPendingInvoke] = createSignal<{
    id: string;
    command: string;
  } | null>(null);
  let pendingInvokeTimer: number | undefined;

  function clearPendingInvoke() {
    if (pendingInvokeTimer) window.clearTimeout(pendingInvokeTimer);
    pendingInvokeTimer = undefined;
    setPendingInvoke(null);
  }

  const onInteractionResponse = (message: Message) => {
    const pending = pendingInvoke();
    if (
      pending &&
      message.channelId === props.channel.id &&
      message.commandContext?.id === pending.id
    ) {
      clearPendingInvoke();
    }
  };
  client().addListener("messageCreate", onInteractionResponse);
  onCleanup(() => {
    client().removeListener("messageCreate", onInteractionResponse);
    if (pendingInvokeTimer) window.clearTimeout(pendingInvokeTimer);
  });

  /**
   * Invoke a slash command via the interactions endpoint. The bot's reply
   * arrives as a regular message carrying the unforgeable `command_context`.
   */
  async function sendInteraction(
    command: ApplicationCommandData,
    args: string,
  ) {
    // A disappearing timer is picked here, and a command cannot carry one:
    // refused before anything is asked or sent, and the command stays in
    // the composer. Commands are never offered in a direct message (the
    // only place a timer is), so this is the second key.
    if (timerPicked()) {
      openModal({
        type: "error2",
        error: timedRefusalText("timer", props.channel),
      });
      return;
    }

    // Fail closed: never route command text into an encrypted or blocked
    // conversation as plaintext, and never invoke interactions there either.
    // Like the plaintext send path, this awaits the AUTHORITATIVE native
    // verdict (an awaited round-trip, not the cached indicator, which can
    // lag right after app launch); a native error also fails closed. Only a
    // proven "plaintext" lets the interaction through; an "unconfirmed"
    // group asks for the plaintext confirmation first.
    if (
      e2ee &&
      (props.channel.type === "DirectMessage" || props.channel.type === "Group")
    ) {
      const target = props.channel;
      let mode: Awaited<ReturnType<E2EEBridge["sendModeNowFor"]>>;
      try {
        mode = await e2ee.sendModeNowFor(target, { proof: true });
      } catch {
        openModal({
          type: "error2",
          error: t`Encryption status could not be verified. Nothing was sent.`,
        });
        return;
      }
      if (mode === "unconfirmed" && target.type === "Group") {
        openModal({
          type: "e2ee_group_plaintext_confirm",
          channelId: target.id,
        });
        return;
      }
      if (
        (mode !== null && mode !== "plaintext") ||
        plaintextFeaturesBlocked()
      ) {
        openModal({
          type: "error2",
          error: t`Slash commands are unavailable in encrypted conversations.`,
        });
        return;
      }
    }

    // Encrypted-only chats: a command is a plain write. Refused here with
    // the reason; the SDK's guard and the server refuse it as well.
    const commandChannel = props.channel;
    const commandBlock = kindBlockFor(
      "interaction",
      buildPlainWriteInput(client(), commandChannel),
      encryptedOnlyViewFor(commandChannel),
    );
    if (commandBlock) {
      setEncryptedOnlyNotice({
        channelId: commandChannel.id,
        text: encryptedOnlyText(commandBlock.notice),
        action: commandBlock.action,
      });
      return;
    }

    try {
      const interactionId = await props.channel.createInteraction(
        command._id,
        parseCommandOptions(command, args),
      );

      // Success — clear the invocation from the draft and show the
      // waiting indicator until the bot's reply lands
      state.draft.setDraft(props.channel.id, { content: "" });
      sound.playSound("messageSent");
      props.onMessageSend?.();

      clearPendingInvoke();
      setPendingInvoke({ id: interactionId, command: command.name });
      pendingInvokeTimer = window.setTimeout(() => {
        clearPendingInvoke();
        openModal({
          type: "error2",
          error: t`The bot did not respond in time.`,
        });
      }, 15_000);
    } catch (error) {
      if (showEncryptedOnlyRefusal(error, commandChannel)) return;
      const type = (error as { type?: string })?.type;
      openModal({
        type: "error2",
        error:
          type === "BotOffline"
            ? t`That bot is currently offline — try again once it reconnects.`
            : type === "InSlowmode"
              ? t`You are in slowmode, wait before invoking commands.`
              : new Error(
                  type ??
                    (error instanceof Error ? error.message : String(error)),
                ),
      });
    }
  }

  /**
   * Send, showing whatever sendMessage doesn't handle itself (e.g. an
   * attachment that couldn't be read for encryption). Otherwise it is an
   * unhandled rejection and the message vanishes without a word; sendDraft
   * has already put the draft back. Used by Enter, the send button and the
   * media picker alike.
   * @param useContent Content to send
   */
  function sendReporting(useContent?: unknown) {
    // The thrown value as it is: the dialog puts an API error into words,
    // where wrapping it would show the raw response body (a GIF or sticker
    // the server refused printed its JSON)
    return sendMessage(useContent).catch((error) =>
      openModal({ type: "error2", error }),
    );
  }

  /**
   * Send a message using the current draft
   * @param useContent Content to send
   */
  async function sendMessage(useContent?: unknown) {
    // Protected channel guard, FIRST (plan D9c): nothing below runs for a
    // protected or pinned channel. `/roll`, game lookups, `/softres`, bot
    // slash commands and the disappearing timer would each put text or
    // metadata on the server outside the encryption.
    if (client().isProtectedChannel(props.channel.id)) {
      return sendProtectedMessage(useContent);
    }

    if (!canSend() && typeof useContent !== "string") {
      return;
    } else if (currentSlowmode()) {
      return;
    }

    // Intercept the /roll command — it becomes a server-side dice roll,
    // never a plain message
    const rawContent =
      typeof useContent === "string" ? useContent : currentValue();
    const trimmed = rawContent.trim();
    if (!guest() && /^\/roll(\s|$)/i.test(trimmed)) {
      await sendRoll(trimmed.slice(5).trim() || "1d20");
      return;
    }

    // Intercept game lookups (/game, /wowitem, /champion): the text is a
    // search, never a plain message, whether or not the gate lets it run.
    // A guest has no lookups: as with /roll, the text goes on as typed
    const gameCommand = parseGameCommand(trimmed);
    if (!guest() && gameCommand) {
      await runGameCommand(gameCommand);
      return;
    }

    // Intercept /softres — the command opens the create modal, no message
    // is sent (and the draft is cleared so the command text doesn't linger)
    if (/^\/softres(\s|$)/i.test(trimmed)) {
      if (softresAllowed()) {
        // A sheet cannot carry the disappearing timer picked here: refused
        // with the reason, and the command stays in the composer
        if (timerPicked()) {
          openModal({
            type: "error2",
            error: timedRefusalText("timer", props.channel),
          });
          return;
        }
        state.draft.setDraft(props.channel.id, { content: "" });
        openModal({ type: "create_softres", channel: props.channel });
        return;
      }
      // Feature dark (or context disallows): fall through, sends as text
    }

    // Intercept registered slash commands (/roll keeps precedence above).
    // Unknown /words fall through and send as plain text.
    const slash = /^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i.exec(trimmed);
    if (slash) {
      const command = commandsHere().find(
        (candidate) => candidate.name === slash[1].toLowerCase(),
      );
      if (command) {
        await sendInteraction(command, slash[2] ?? "");
        return;
      }

      // Not a command, or its list has not arrived yet: sent now, a command
      // would go out as text everyone can read. Hold it until that is known.
      if (typeof useContent !== "string" && !commandsSettled()) {
        slashHold.hold();
        return;
      }
    }

    // A timer is picked where it cannot be carried (the timer shows
    // disabled): stop before anything touches the draft and show why. The
    // text stays in the composer; turning the timer off lets it go. The
    // bridge would refuse the send all the same.
    if (stopForBlockedTimer()) return;

    // This is a plain message, so expand an emoticon it ends on: the editor
    // only expands the ones a space was typed after, and the last thing typed
    // before sending never gets one. Written back to the draft because that is
    // what sendDraft reads, which also covers the send button and phone taps.
    if (typeof useContent !== "string") {
      expandDraftEmoticon(rawContent);
    }

    // A timer picked in a 1:1 direct message, encrypted or plain, goes with
    // this message or stops it. The checks below wait on the native layer,
    // and a pick dropped or changed meanwhile (the other person's app turned
    // out too old, the server said it no longer takes the timer) would
    // otherwise let the message go without the timer that was showing.
    const timedChannelId = props.channel.id;
    const timedAtPress =
      props.channel.type === "DirectMessage"
        ? state.draft.draftTimer(timedChannelId)
        : null;

    // E2EE pre-send guard: a blocked conversation (peer identity change
    // pending acceptance) routes to the identity modal instead of a raw
    // error. The mode is read from the NATIVE layer authoritatively (an
    // awaited round-trip, not the cached indicator). This is UX only —
    // the fail-closed security gate is `prepareDraftAttachments` inside
    // sendDraft (attachments now ride the encrypted path, slice 3.5).
    const peer = peerUserId();
    if (peer && e2ee) {
      const dmChannelId = props.channel.id;
      let mode: Awaited<ReturnType<E2EEBridge["sendModeNow"]>>;
      try {
        mode = await e2ee.sendModeNow(peer);
      } catch {
        // Native layer unreachable: fail closed
        openModal({
          type: "error2",
          error: t`Encryption status could not be verified. Nothing was sent.`,
        });
        return;
      }

      // The mode read waits on the native layer. If the composer moved to
      // another channel meanwhile, sending now would pop and send THAT
      // channel's draft on this direct message's verdict, so send nothing;
      // this direct message's draft is still there.
      if (props.channel.id !== dmChannelId) return;

      if (mode === "blocked") {
        // Peer identity change — cleared only by explicit acceptance.
        openModal({
          type: "e2ee_identity_change",
          peerUserId: peer,
        });
        return;
      }
      if (mode === "peer_downgraded") {
        // Peer turned encryption off — cleared only through
        // confirmPeerDowngrade (accept plaintext / keep encrypted), the
        // dialog-gated core exit (design §5.2). Routing this to the
        // identity modal was the gate-sitting bug-5 dead-end.
        openModal({
          type: "e2ee_peer_downgrade",
          channelId: props.channel.id,
          peerUserId: peer,
        });
        return;
      }
    }

    // Group pre-send guard, the group half of the guard above. A group this
    // device holds no state for comes back "unconfirmed" unless the device
    // listings prove nobody in it uses E2EE; that send waits for an explicit
    // plaintext confirmation. This runs BEFORE sendDraft pops the draft, so
    // the text and files stay put while the dialog is open. The throws
    // inside the e2ee send path stay as the backstop. This protects an
    // honest server and local state loss; a malicious server can still pass
    // the proof for a fresh device.
    if (e2ee && isGroup()) {
      const group = props.channel;
      let mode: Awaited<ReturnType<E2EEBridge["sendModeNowFor"]>>;
      try {
        mode = await e2ee.sendModeNowFor(group, { proof: true });
      } catch {
        // Native layer unreachable: fail closed
        openModal({
          type: "error2",
          error: t`Encryption status could not be verified. Nothing was sent.`,
        });
        return;
      }

      // The proof can take seconds. If the composer moved to another
      // channel meanwhile, sending now would pop and send THAT channel's
      // draft on this group's verdict, so send nothing; this group's draft
      // is still there.
      if (props.channel.id !== group.id) return;

      if (mode === "unconfirmed") {
        openModal({
          type: "e2ee_group_plaintext_confirm",
          channelId: group.id,
        });
        return;
      }
    }

    // Disappearing-message timer. The choice is on the draft and goes out
    // with it: in a plain 1:1 direct message the server deletes the message
    // (`ephemeral`, Slice 2), in an encrypted one the native core does.
    // Whichever way the send goes, it goes timed or it is refused: a send
    // that turns encrypted on the way carries the timer to the core, and a
    // plain one the server sent without it is deleted at once (Draft).
    // Nothing on this device deletes a message later.
    const chosenTimer = state.draft.draftTimer(props.channel.id);
    if (
      timedAtPress !== null &&
      props.channel.id === timedChannelId &&
      chosenTimer !== timedAtPress
    ) {
      // Nothing was taken from the draft: the text stays in the composer
      openModal({
        type: "error2",
        error: timedRefusalText("timer", props.channel),
      });
      return;
    }
    // Again after the waits: the timer may have turned disabled meanwhile
    if (props.channel.id === timedChannelId && stopForBlockedTimer()) return;

    // A timer goes only into a 1:1 direct message. A group or a server
    // channel never carries one (the server refuses it there, the encrypted
    // path refuses it in a group), and a picked GIF or sticker sent straight
    // to the channel would go out with none. Stop before anything is taken
    // from the draft.
    if (chosenTimer !== null && props.channel.type !== "DirectMessage") {
      openModal({
        type: "error2",
        error: timedRefusalText("timer", props.channel),
      });
      return;
    }

    // Nor a file above the chunked threshold: the timer may have been picked
    // after the file was added. Nothing is taken from the draft.
    if (chosenTimer !== null) {
      const refused = timedFileRefusal([
        ...heldFiles(props.channel.id),
        ...state.draft.attachingFiles(props.channel.id),
      ]);
      if (refused !== undefined) {
        openModal({ type: "error2", error: new Error(refused) });
        return;
      }
    }

    stopTyping();
    sound.playSound("messageSent");
    props.onMessageSend?.();

    // The channel this send targets, kept for the error routing below
    const sendChannel = props.channel;
    // Messages already waiting for "Send anyway", to tell whether a refusal
    // of this send left one more
    const peerChangedBefore = new Set(peerChangedRows());
    try {
      if (typeof useContent === "string") {
        const currentDraft = draft();
        if (
          currentDraft?.replies?.length &&
          !currentDraft.content &&
          !currentDraft.files?.length
        ) {
          state.draft.setDraft(props.channel.id, {
            ...currentDraft,
            content: useContent,
          });
          return await state.draft.sendDraft(client(), props.channel);
        }
        // In a direct message a picked GIF or sticker goes through the
        // outbox as well: a refusal leaves a failed message that says why
        // and can be sent again, after "Send anyway" where that applies.
        // The composer's own draft is not touched.
        if (sendChannel.type === "DirectMessage") {
          return await state.draft.sendDraft(client(), sendChannel, {
            content: useContent,
          });
        }
        return await props.channel.sendMessage(useContent);
      }

      await state.draft.sendDraft(client(), props.channel);
    } catch (error) {
      // A timed message the server sent without its timer (an older or
      // misbehaving server): Draft deleted it at once, or could not, and
      // its failed row keeps the text. Said in our words.
      if (isTimerNotHonored(error)) {
        openModal({
          type: "error2",
          error: error.deleted
            ? t`This server cannot send disappearing messages yet. The message was deleted.`
            : t`This server cannot send disappearing messages yet, and the message could not be deleted. Delete it yourself.`,
        });
        return;
      }

      // Files that wait for a text message: nothing was sent and the draft
      // is back in the composer. Before the E2EESendError branch below,
      // which `first_file` would otherwise reach.
      if (
        isFirstFileNeedsText(error) ||
        (error instanceof E2EESendError && error.kind === "first_file")
      ) {
        setEncryptedOnlyNotice({
          channelId: sendChannel.id,
          text: encryptedOnlyText("first-file"),
          action: null,
        });
        return;
      }

      // Refused for a peer who may have left Encrypted-only, and the
      // message is in the outbox as failed: the line above the composer is
      // built from such messages and offers "Send anyway" for them
      if (
        sendRefusalSide(error) === PEER_CHANGED_SIDE &&
        sendChannel.id === props.channel.id &&
        peerChangedRows().some((key) => !peerChangedBefore.has(key))
      ) {
        return;
      }

      // Any other refusal for not being encrypted, in words. Also before
      // the E2EESendError branch: the bridge's refusals are E2EESendErrors
      // too. A draft with files refused before any upload was never queued
      // and is back in the composer: "Send anyway" confirms, then it can be
      // sent again.
      if (showEncryptedOnlyRefusal(error, sendChannel)) {
        return;
      }

      // A timed send the encryption bridge refused as asked: this app or
      // the other person's cannot carry the timer, or the message was gone
      // before it went. Nothing was sent, and nothing without the timer.
      // Our own words: the bridge's message is an English fallback.
      const timedCopy = timedRefusalCopy(error, chosenTimer !== null);
      if (timedCopy) {
        // One device of several lacks it: say so (the refusal names it)
        const oneDevice = oneDeviceLacks(
          (error as { deviceIds?: unknown[] }).deviceIds,
          peer ? e2ee?.peerDeviceCount(peer) : undefined,
        );
        openModal({
          type: "error2",
          error: timedRefusalText(timedCopy, sendChannel, oneDevice),
        });
        return;
      }

      // An encrypt-mode send that could not be delivered is a HARD error —
      // the message was NOT sent in plaintext. Surface it and restore the
      // draft so the user does not lose their text.
      if (error instanceof E2EESendError) {
        // The backstop in the group send path refused a group that still
        // needs the plaintext confirmation: route it to that dialog.
        if (
          (error.kind === "group_unconfirmed" ||
            error.kind === "group_unestablished") &&
          sendChannel.type === "Group"
        ) {
          openModal({
            type: "e2ee_group_plaintext_confirm",
            channelId: sendChannel.id,
          });
          return;
        }
        // Refused as asked, with no timer involved: the bridge's message is
        // an English fallback, so our own words
        if (error.kind === "refused") {
          openModal({
            type: "error2",
            error: t`The message could not be encrypted as asked. Nothing was sent.`,
          });
          return;
        }
        openModal({ type: "error2", error: error.message });
        return;
      }
      throw error;
    }
  }

  /**
   * Expand an emoticon the draft ends on, written back to the draft (see
   * the plain send path for why)
   * @param rawContent Draft text
   */
  function expandDraftEmoticon(rawContent: string) {
    if (!state.settings.getValue("appearance:expand_emoticons")) return;
    const expanded = expandTrailingEmoticon(
      rawContent,
      unicodeEmojiPackPrefix(
        state.settings.getValue("appearance:unicode_emoji") as string,
      ),
    );
    if (expanded !== rawContent) {
      state.draft.setDraft(props.channel.id, {
        ...draft(),
        content: expanded,
      });
    }
  }

  /**
   * The ONLY send path on a protected or pinned channel (plan D9c, D10):
   * the draft's text through `sendDraft`, whose protected outbox (lane C5)
   * reaches the SDK protected arm. No command interception, no timer, no
   * picker content; files only as far as the policy goes (S3), and then as
   * the bridge's encrypted files. A refusal is shown through
   * `protectedNoticeForError`, never `error.message`; putting the draft
   * back is `sendDraft`'s job and is not repeated here.
   * @param useContent Picker content (a GIF or sticker URL), refused
   */
  async function sendProtectedMessage(useContent: unknown) {
    // Design 9.1: sending only in the `protected` state. Every other state
    // already shows its notice in place of the editor.
    if (protectedComposer() !== "enabled") return;

    // GIFs and stickers are hidden here (D11); a stray picker send is
    // refused, never sent
    if (typeof useContent === "string") {
      openModal({
        type: "error2",
        error: new Error(noticeCopy("channel_protected")),
      });
      return;
    }

    if (!canSend() || currentSlowmode()) return;

    // The whole list is asked again before anything is taken from the draft
    // or uploaded (D9d/e, S3); the guards inside sendDraft and the bridge
    // are the backstop
    const files = heldFiles(props.channel.id);
    const refused = files.length > 0 ? attachRefusal(files) : undefined;
    if (refused !== undefined) {
      openModal({ type: "error2", error: new Error(refused) });
      return;
    }

    expandDraftEmoticon(currentValue());

    stopTyping();
    sound.playSound("messageSent");
    props.onMessageSend?.();

    // Taken now: by the time it fails, the composer may show another channel
    const channel = props.channel;
    const notice = protectedNotice();
    try {
      await state.draft.sendDraft(client(), channel);
    } catch (error) {
      storageCalledFull(channel.id, error);
      // Closes the box, and in a Protected server asks why
      noteProtTankRefusal(client(), channel.id, error);
      // The channel's recovery began as this was sent. Nothing went wrong:
      // the message is back in the composer or in a row that says it waits
      if (waitsForRecovery(error)) return;
      openModal({
        type: "error2",
        error: new Error(
          protectedSendErrorText(error, notice, files.length > 0, channel),
        ),
      });
    }
  }

  /**
   * Copy for a rejected protected send (plan D17). The bridge wraps every
   * failure in one `ProtectedSendError` whose `failure` is the cause;
   * without a bridge (web) the SDK throws `ProtectedChannelUnavailable`
   * itself, and sendDraft refuses a draft with files as
   * `ProtectedFieldRefusedClient("attachments")` (lane C5). A cause with no
   * copy (`none`) still fails loudly.
   * @param error Rejection from sendDraft
   * @param notice The shield's notice of the channel it was sent in
   * @param files Whether the message had files
   * @param channel The channel it was sent in
   */
  function protectedSendErrorText(
    error: unknown,
    notice: ProtectedNoticeKind,
    files: boolean,
    channel: Channel,
  ): string {
    const cause = isProtectedSendError(error) ? error.failure : error;
    if (isFilesRefusal(cause)) return composerCopy.filesRefused();
    const ui = protectedSendErrorUi(cause, notice, files);
    const snapshot = serverSnapshot(channel);
    return (
      channelFailureCopy(
        cause,
        ui,
        channel.inPinnedServer,
        serverStateKey(snapshot),
        snapshot?.messages,
      ) ??
      errorUiCopy(ui) ??
      noticeCopy("send_refused")
    );
  }

  /**
   * S2 D41: "Review owner change" opens the owner-review screen, ONLY from
   * the banner button's click. That screen runs `confirmOwnerChange` and
   * native's dialog (D15) and shows "Still locked." after a Declined; the
   * composer never calls the bridge for it.
   */
  function reviewOwnerChange() {
    const request: ProtectedOwnerReviewProps = {
      type: "protected_owner_review",
      channel: props.channel,
    };
    openModal(request);
  }

  /**
   * Shorthand for updating the draft
   */
  function setContent(content: string) {
    // The message just sent, put back by the keyboard into the composer the
    // send emptied (Android): keep the draft empty and empty the editor
    // again. Deferred because this runs inside the editor's own update.
    if (state.draft.isSentTextEcho(props.channel.id, content)) {
      queueMicrotask(() => setInitialValue([""]));
      return;
    }

    state.draft.setDraft(props.channel.id, { content });
    startTyping();
  }

  /**
   * Largest attachment this conversation will accept right now.
   *
   * An encrypted file is held to the encrypted send limit (`sendLimit`):
   * the engine's answer from the server, or 20 MB whenever there is none.
   * The plaintext upload limits never apply to it, larger or smaller: an
   * "encrypt" or "blocked" conversation takes exactly that limit.
   * "pending", "peer_downgraded" and "unconfirmed" may still send either
   * way, and so may a DM or group whose mode is not read yet while this
   * device is (or may be) opted in: they take the smaller of the two.
   * Only a conversation known to send in plaintext reads the plaintext
   * limit alone.
   *
   * Plaintext conversations clamp to the server limit that applies to this
   * account (the upload perk, the new-account tier, or the default): files
   * above CHUNKED_UPLOAD_THRESHOLD take the chunked path, whose sub-100 MB
   * parts clear the CDN wall that used to cap everything at
   * MAX_UPLOAD_REQUEST_SIZE. The server enforces the same tiers, so a stale
   * perk here only changes what the picker admits.
   *
   * Every path that puts bytes into the draft must consult this — not just
   * the picker. The image editor re-encodes what it exports, so an edit can
   * land above the cap even though the original was under it.
   *
   * A protected channel has its own limit, from the server's advert, and
   * the plaintext limits above are never read for it (S3).
   * @returns Maximum attachment size in bytes
   */
  function attachmentSizeLimit() {
    if (protectedChannel()) return attachDecision().maxSize;

    const serverLimit = client().configured()
      ? (pickUploadLimit(
          client().configuration,
          client().user,
          "attachments",
        ) ?? CONFIGURATION.MAX_FILE_SIZE)
      : CONFIGURATION.MAX_FILE_SIZE;

    const mode = e2eeMode();
    switch (mode) {
      case "encrypt":
      case "blocked":
        return sendLimit();
      case "pending":
      case "peer_downgraded":
      case "unconfirmed":
        return Math.min(sendLimit(), serverLimit);
      case "unencrypted":
      case undefined:
        return e2eeModeUnloaded()
          ? Math.min(sendLimit(), serverLimit)
          : serverLimit;
      default: {
        // A new mode must be placed here, not read as plaintext
        const exhaustive: never = mode;
        void exhaustive;
        return Math.min(sendLimit(), serverLimit);
      }
    }
  }

  /**
   * Whether files sent now go out without end-to-end encryption for certain
   */
  function filesGoPlain() {
    if (protectedChannel() || !encryptedOnlyAllows("upload")) return false;
    const mode = e2eeMode();
    return (
      mode === "unencrypted" || (mode === undefined && !e2eeModeUnloaded())
    );
  }

  /**
   * Said before a large file is sent, as the server deletes it after a
   * while. "Still": the server makes some photos and videos smaller first,
   * and goes by the size it stores.
   */
  function largeFileNotice() {
    if (!filesGoPlain()) return undefined;
    const sizes = (draft().files ?? []).map(
      (id) => state.draft.getFile(id).file.size,
    );
    switch (largeFilesKeptFor(sizes, client().user, props.channel.serverId)) {
      case 1:
        return t`If a file is still over 20 MB after upload, it is deleted 24 hours after you send it.`;
      case 7:
        return t`If a file is still over 20 MB after upload, it is deleted 7 days after you send it.`;
      default:
        return undefined;
    }
  }

  /**
   * Handle files being added to the draft.
   * @param files List of files
   * @param target Captured at the gesture for a drop, paste or folder pick:
   * the files go to that channel, which may no longer be the one on screen
   */
  function onFiles(files: File[], target?: ZipTarget) {
    if (refuseProtectedFiles(target)) return;

    const channelId =
      (target && zipChannels.get(target.owner)) ?? props.channel.id;

    const rejectedFiles: File[] = [];
    const validFiles: File[] = [];
    const timedRejected: File[] = [];
    const maxSize = target?.maxBytes ?? attachmentSizeLimit();
    const timed = state.draft.draftTimer(channelId) !== null;

    for (const file of files) {
      if (file.size > maxSize) {
        console.log("File too large:", file);
        rejectedFiles.push(file);
      } else if (timed && timedFileRefusal([file]) !== undefined) {
        timedRejected.push(file);
      } else {
        validFiles.push(file);
      }
    }

    const timedRefusal = timedFileRefusal(timedRejected);
    if (timedRefusal !== undefined) {
      openModal({ type: "error2", error: new Error(timedRefusal) });
    }

    if (rejectedFiles.length > 0) {
      const maxSizeFormatted = humanFileSize(maxSize);

      if (rejectedFiles.length === 1) {
        const file = rejectedFiles[0];
        const fileSize = humanFileSize(file.size);
        const error = new Error(
          t`The file "${file.name}" (${fileSize}) exceeds the maximum size limit of ${maxSizeFormatted}.`,
        );
        error.name = "File too large";
        openModal({
          type: "error2",
          error,
        });
      } else {
        const error = new Error(
          t`${rejectedFiles.length} files exceed the maximum size limit of ${maxSizeFormatted} and were not uploaded.`,
        );
        error.name = "Files too large";
        openModal({
          type: "error2",
          error,
        });
      }
    }

    const admitted = admitProtectedFiles(channelId, validFiles, target);
    if (admitted === null) return;

    for (const file of validFiles) {
      state.draft.addFile(channelId, file, admitted);
    }
  }

  /**
   * Files waiting in a channel's draft
   * @param channelId Channel ID
   */
  function heldFiles(channelId: string): File[] {
    return (state.draft.getDraft(channelId).files ?? []).flatMap((id) => {
      const entry = state.draft.getFile(id);
      return entry ? [entry.file] : [];
    });
  }

  /**
   * Ask the file policy for files bound for a protected channel (S3): the
   * draft's files, those still being read into it and these together, all or
   * none of them. The state is the
   * channel's now, or, for a channel no longer on screen, the one it had at
   * the gesture (none = refused); sending asks again.
   * @param channelId Channel they go to
   * @param files New files
   * @param target Captured at the gesture, if any
   * @returns true = admitted; false = not a protected channel's files, as
   * today; null = refused, and said so
   */
  function admitProtectedFiles(
    channelId: string,
    files: File[],
    target?: ZipTarget,
  ): boolean | null {
    const gesture = target && protectedGestures.get(target);
    if (gesture === undefined && !client().isProtectedChannel(channelId)) {
      return false;
    }
    if (!files.length) return null;

    const read =
      channelId === props.channel.id
        ? { state: protectedShield()?.state, capability: attachCapability() }
        : gesture;
    const all = [
      ...heldFiles(channelId),
      ...state.draft.attachingFiles(channelId),
      ...files,
    ];
    const decision = canAttach({
      channelState: read?.state,
      capability: read?.capability,
      flag: e2ee?.protectedFlag(),
      flagStripped: client().isProtectedFlagStripped(channelId),
      files: all,
      allowance: storageAllowance(channelId),
      channelStreams: channelStreams(),
      encryptedLimit: sendLimit(),
    });
    if (decision.ok) {
      // For the next files; a recent reading is not asked for again
      void storageReadingsOf(client()).load(channelId);
      return true;
    }
    storageCalledFull(channelId, { code: decision.reason });
    openModal({
      type: "error2",
      error: new Error(protectedRefusalText(decision, all)),
    });
    return null;
  }

  /**
   * A disappearing message carries no file above the chunked threshold:
   * such a file can take hours to upload, and the timer and the file's own
   * lifetime do not wait for that. The native core refuses it as well.
   * @param files Every file the message would carry
   * @returns Copy for the refusal, or undefined when they may go
   */
  function timedFileRefusal(
    files: readonly { size: number }[],
  ): string | undefined {
    if (!files.some((file) => isChunkedSize(file.size))) return undefined;
    const max = humanFileSize(E2EE_CHUNKED_THRESHOLD);
    return t`Disappearing messages can't include files larger than ${max}. Turn off the timer or remove the file.`;
  }

  /**
   * Protected channels take files only while the policy says so (S3).
   * Every entry point is hidden otherwise; this is the composer's second key.
   * @param target For files from an earlier gesture: whose channel they go
   * to. The gesture was refused there already if it was protected, and the
   * channel on screen now is not where they go.
   * @returns Whether the files were refused
   */
  function refuseProtectedFiles(target?: ZipTarget) {
    if (target && zipChannels.get(target.owner) !== props.channel.id) {
      return false;
    }
    if (!protectedHides("attachments")) return false;
    openModal({
      type: "error2",
      error: new Error(attachRefusal() ?? composerCopy.filesRefused()),
    });
    return true;
  }

  /**
   * Ask the engine for the encrypted send limit again when a file picker
   * opens and the last answer is missing or old, so the pick is measured
   * against a current one. Only where a file may go encrypted, and only
   * through the bridge's own call: a bridge without it keeps the limit it
   * has, which is 20 MB without an answer.
   */
  function refreshSendLimit() {
    if (!conversationId() && !protectedChannel()) return;
    if (!e2ee || !("fetchUploadLimits" in e2ee)) return;
    const fetchUploadLimits = e2ee.fetchUploadLimits;
    if (typeof fetchUploadLimits !== "function") return;
    void refreshSendLimitIfStale(() => fetchUploadLimits.call(e2ee));
  }

  /**
   * Add a file to the message
   */
  function addFile() {
    if (refuseProtectedFiles()) return;

    // Taken now for a protected channel: what is picked is only ever its
    // own, even if the composer has moved on by then
    const target = protectedChannel() ? zipTarget() : undefined;
    if (target) void storageReadingsOf(client()).load(props.channel.id);
    refreshSendLimit();

    // In a chat window the picker must open over that window, so the input
    // lives in its document
    const doc = windowCtx.doc;
    const input = doc.createElement("input");
    input.accept = "*";
    input.type = "file";
    input.multiple = true;
    input.style.display = "none";

    input.addEventListener("change", async (e) => {
      // Get all attached files
      const files = (e.currentTarget as HTMLInputElement)?.files;

      // Remove element from DOM
      input.remove();

      // Skip execution if no files specified
      if (!files) return;
      onFiles([...files], target);
    });

    // iOS requires us to append the file input
    // to DOM to allow us to add any images
    doc.body.appendChild(input);
    input.click();
  }

  /**
   * Whether to offer the folder picker (desktop browsers and shells only)
   */
  const folderPickable = canPickFolder(isMobile);

  /**
   * Add a folder to the message, sent as `<folder>.zip`
   */
  function addFolder() {
    if (refuseProtectedFiles()) return;
    refreshSendLimit();

    // Taken now: the folder belongs to this channel even if the composer
    // has moved on by the time it is zipped
    const target = zipTarget();

    // Same document rule as addFile: the picker opens over this window
    const doc = windowCtx.doc;
    const input = doc.createElement("input");
    input.type = "file";
    input.webkitdirectory = true;
    input.style.display = "none";

    input.addEventListener("cancel", () => input.remove());
    input.addEventListener("change", async (e) => {
      const files = (e.currentTarget as HTMLInputElement)?.files;
      input.remove();
      if (!files?.length) return;

      const zipped = await resolvePickedFolder([...files], target);
      if (zipped.length) onFiles(zipped, target);
    });

    doc.body.appendChild(input);
    input.click();
  }

  /**
   * Remove a file by its ID
   * @param fileId File ID
   */
  function removeFile(fileId: string) {
    state.draft.removeFile(props.channel.id, fileId);
  }

  /**
   * Open the image editor for a pending attachment
   * @param fileId File ID
   */
  function editFile(fileId: string) {
    const entry = state.draft.getFile(fileId);
    if (!entry || !ALLOWED_IMAGE_TYPES.includes(entry.file.type)) return;
    // the editor flattens to a still frame; don't silently kill animations
    if (entry.file.type === "image/gif") return;

    openModal({
      type: "image_editor",
      file: entry.file,
      onSave: (file) => {
        // The editor re-encodes on export, so its output can be LARGER than
        // the file that was admitted at pick time — a PNG re-encode of a
        // photo especially. Re-check here or an over-cap edit sails past the
        // picker's guard and only fails at send (and the cap is much smaller
        // in an encrypted conversation).
        const maxSize = attachmentSizeLimit();
        if (file.size > maxSize) {
          const fileSize = humanFileSize(file.size);
          const maxSizeFormatted = humanFileSize(maxSize);
          const error = new Error(
            t`The edited image (${fileSize}) exceeds the maximum size limit of ${maxSizeFormatted}. Crop it smaller, or close the editor to send the original.`,
          );
          error.name = "File too large";
          openModal({ type: "error2", error });
          return false;
        }

        state.draft.replaceFile(props.channel.id, fileId, file);
        return true;
      },
    });
  }

  const baseSearchSpace = useSearchSpace(() => props.channel, client);

  /**
   * Slash commands invocable in this channel. Fetched lazily per channel;
   * EMPTY (facet hidden, fail-closed) in encrypted or blocked conversations
   * — interactions never get a plaintext fallback inside E2EE — and in
   * DMs / saved messages, which the server structurally rejects anyway.
   * The same goes for any conversation the trust gate withholds plaintext
   * features from, an "unconfirmed" group included, and for a protected
   * channel (plan D11; not even fetched).
   *
   * Read it through `commandsHere`: while the next channel's list loads this
   * still holds the last one's.
   */
  const [availableCommands, { refetch: reloadCommands }] = createResource(
    () =>
      [
        props.channel.id,
        props.channel.type,
        e2eeMode(),
        plaintextFeaturesBlocked(),
        protectedHides("slash_commands"),
        // Encrypted-only chats: a command is a plain write
        encryptedOnlyAllows("interaction"),
      ] as [string, string, string | undefined, boolean, boolean, boolean],
    async (
      [id, type, mode, blocked, protectedHidden, plainAllowed],
      { value }: { value?: LoadedCommands },
    ): Promise<LoadedCommands> => {
      const none = { channelId: id, commands: [], failed: false };
      if (
        protectedHidden ||
        blocked ||
        !plainAllowed ||
        mode === "encrypt" ||
        mode === "blocked" ||
        mode === "peer_downgraded"
      )
        return none;
      if (type !== "TextChannel" && type !== "Thread" && type !== "Group")
        return none;
      if (guest()) return none;
      try {
        return {
          channelId: id,
          commands: await props.channel.fetchCommands(),
          failed: false,
        };
      } catch (error) {
        // No picker, no error. An answer such as an older server's 404 means
        // there are no commands; no answer means that is still not known.
        return {
          ...(value?.channelId === id ? value : none),
          failed: commandsUnanswered(error),
        };
      }
    },
  );

  /**
   * The slash commands of the channel being shown: empty until its own list
   * has arrived, and empty at once where commands are withheld, rather than
   * once the reload that clears the list has run.
   */
  const commandsHere = () => {
    if (commandsWithheld()) return [];
    const loaded = availableCommands();
    return loaded?.channelId === props.channel.id ? loaded.commands : [];
  };

  /** Whether slash commands are withheld in the channel being shown */
  const commandsWithheld = () =>
    plaintextFeaturesBlocked() ||
    protectedHides("slash_commands") ||
    !encryptedOnlyAllows("interaction");

  /**
   * Whether an empty `commandsHere` means there are none, rather than that
   * the list is still loading or could not be loaded
   */
  const commandsSettled = () => {
    if (commandsWithheld()) return true;
    const loaded = availableCommands();
    return (
      !availableCommands.loading &&
      loaded?.channelId === props.channel.id &&
      !loaded.failed
    );
  };

  // A `/word` sent before that is known
  let gaveUpOnce = false;
  const slashHold = createSlashHold({
    // Gone for a moment while another channel loads, or for good
    channelId: () => (props.channel as Channel | undefined)?.id,
    text: currentValue,
    settled: commandsSettled,
    ms: COMMANDS_WAIT_MS,
    onHold: () => {
      if (!availableCommands.loading) void reloadCommands();
    },
    send: () => void sendReporting(),
    giveUp: () => {
      // On a slow link the request may be about to answer, so it is let be
      // once. After that it may never answer: ask again
      if (gaveUpOnce) void reloadCommands();
      gaveUpOnce = !gaveUpOnce;
      openModal({ type: "error2", error: t`Try again in a moment.` });
    },
  });

  const searchSpace = createMemo(() => ({
    ...baseSearchSpace(),
    ...(guest() ? { roles: [], everyone: false } : {}),
    commands: commandsHere(),
  }));

  // Disappearing messages
  const DISAPPEAR_OPTIONS: { label: string; seconds: number | null }[] = [
    { label: "Off", seconds: null },
    { label: "5s", seconds: 5 },
    { label: "30s", seconds: 30 },
    { label: "1m", seconds: 60 },
    { label: "5m", seconds: 300 },
    { label: "1h", seconds: 3600 },
  ];
  /**
   * The picked timer, from this channel's draft (`draftTimer`), so it goes
   * with the send and stays on its outbox entry. A value that is not one of
   * the options shows as Off and is reset below, never sent unseen.
   */
  const disappearIdx = () => {
    const seconds = state.draft.draftTimer(props.channel.id);
    const at = DISAPPEAR_OPTIONS.findIndex((opt) => opt.seconds === seconds);
    return at < 0 ? 0 : at;
  };
  const disappearOption = () => DISAPPEAR_OPTIONS[disappearIdx()];
  const [showDisappearMenu, setShowDisappearMenu] = createSignal(false);
  /** The disabled timer's reason, opened by a tap or Enter on it */
  const [showBlockedReason, setShowBlockedReason] = createSignal(false);

  // A conversation where the timer is hidden drops any timer that was
  // picked for it, so it does not quietly come back later: a group that
  // turned encrypted, a protected channel. While the answer is still
  // loading the pick stays, and so it does where the timer shows disabled
  // (the other person's app turned out too old): the next send carries it
  // and is refused with the reason, never sent without it (`dropsChoice`).
  createEffect(() => {
    const gate = disappearGateNow();
    if (gate.kind !== "offered") setShowDisappearMenu(false);
    if (gate.kind !== "disabled") setShowBlockedReason(false);
    const channelId = props.channel.id;
    const seconds = state.draft.draftTimer(channelId);
    if (seconds === null) return;
    if (
      dropsChoice(gate) ||
      !DISAPPEAR_OPTIONS.some((opt) => opt.seconds === seconds)
    ) {
      state.draft.setDraftTimer(channelId, null);
    }
  });

  function toggleDisappearMenu() {
    setShowDisappearMenu((v) => !v);
  }

  function toggleBlockedReason() {
    setShowBlockedReason((v) => !v);
  }

  /** Turn off a timer kept where it cannot be carried (the reason panel) */
  function turnOffBlockedTimer() {
    state.draft.setDraftTimer(props.channel.id, null);
    setShowBlockedReason(false);
  }

  /**
   * A send with a timer picked where it cannot be carried (the timer shows
   * disabled) stops here: the reason opens, with its "Turn off timer", and
   * nothing is taken from the draft. The bridge stays the enforcer; this
   * only keeps the text in the composer.
   * @returns Whether the send stops
   */
  function stopForBlockedTimer(): boolean {
    if (state.draft.draftTimer(props.channel.id) === null) return false;
    if (!disappearBlocked()) return false;
    setShowBlockedReason(true);
    return true;
  }

  /**
   * Whether a disappearing timer is picked for this chat. Only the
   * composer's own send carries it. Polls, scheduled messages and
   * soft-reserve sheets are hidden while it is, and their dialogs and bot
   * slash commands refuse, so none of them goes out without the timer.
   */
  const timerPicked = () => state.draft.draftTimer(props.channel.id) !== null;

  function selectDisappear(idx: number) {
    state.draft.setDraftTimer(props.channel.id, DISAPPEAR_OPTIONS[idx].seconds);
    setShowDisappearMenu(false);
  }

  function disappearTooltipText() {
    return disappearOption().seconds === null
      ? t`Disappearing messages: Off`
      : t`Messages disappear after ${disappearOption().label}`;
  }

  /**
   * Words for the other person's app being too old for a timer, with their
   * name where it is known
   * @param channel Conversation
   * @param wayOut Also say that turning the timer off sends it
   * @param oneDevice A refusal named one of their several devices
   */
  function peerUpdateText(
    channel: Channel,
    wayOut: boolean,
    oneDevice: boolean,
  ): string {
    const name =
      channel.type === "DirectMessage"
        ? channel.recipient?.displayName
        : undefined;
    if (oneDevice && wayOut) {
      return name
        ? t`One of ${name}'s devices needs to update Sloga before timed messages work here. Turn off the timer to send it now.`
        : t`One of their devices needs to update Sloga before timed messages work here. Turn off the timer to send it now.`;
    }
    if (oneDevice) {
      return name
        ? t`One of ${name}'s devices needs to update Sloga before timed messages work here.`
        : t`One of their devices needs to update Sloga before timed messages work here.`;
    }
    if (wayOut) {
      return name
        ? t`${name} needs to update Sloga before timed messages work here. Turn off the timer to send it now.`
        : t`Disappearing messages need the latest Sloga on both sides. Turn off the timer to send it now.`;
    }
    return name
      ? t`${name} needs to update Sloga before timed messages work here.`
      : t`Disappearing messages need the latest Sloga on both sides.`;
  }

  /**
   * Words for a timer that cannot be carried, on a refused send. While a
   * timer is still picked there, the way out is named with them.
   * @param copy Which words
   * @param channel Conversation the send was for
   * @param oneDevice A refusal named one of their several devices
   */
  function timedRefusalText(
    copy: TimedRefusalCopy,
    channel: Channel,
    oneDevice = false,
  ): string {
    const wayOut = state.draft.draftTimer(channel.id) !== null;
    switch (copy) {
      case "peer_update":
        return peerUpdateText(channel, wayOut, oneDevice);
      case "device":
        return wayOut
          ? t`Timed messages are not available on this device yet. Turn off the timer to send it now.`
          : t`Timed messages are not available on this device yet.`;
      case "timer":
        return t`This message could not be sent with a timer.`;
    }
  }

  /** Tooltip of the disabled timer: why it cannot be used here */
  const disappearBlockedText = () =>
    timedRefusalText(
      disappearBlocked() === "peer_lacks" ? "peer_update" : "device",
      props.channel,
    );

  // Extra composer actions (poll, soft-reserve, stickers, GIF) live in a
  // slide-out tray that stays collapsed until toggled — see actionsEnd
  const [showMoreActions, setShowMoreActions] = createSignal(false);

  // Dice roller (server text channels only)
  const DICE_OPTIONS = [4, 6, 8, 10, 12, 20, 100];
  const [showDiceMenu, setShowDiceMenu] = createSignal(false);
  const [diceQty, setDiceQty] = createSignal(1);
  const [diceMod, setDiceMod] = createSignal(0);
  const [diceAdv, setDiceAdv] = createSignal<"none" | "adv" | "dis">("none");

  /**
   * Compose dice notation from the picker state and roll it.
   * Advantage/disadvantage only applies to a single d20 (2d20kh1 / 2d20kl1).
   */
  function rollFromPicker(sides: number) {
    let notation: string;
    if (sides === 20 && diceQty() === 1 && diceAdv() !== "none") {
      notation = diceAdv() === "adv" ? "2d20kh1" : "2d20kl1";
    } else {
      notation = `${diceQty()}d${sides}`;
    }
    const mod = diceMod();
    if (mod !== 0) notation += mod > 0 ? `+${mod}` : `${mod}`;
    setShowDiceMenu(false);
    void sendRoll(notation);
  }

  return (
    <>
      <Show when={props.channel.slowmode}>
        <SlowmodeContainer>
          <Tooltip
            content={t`Members can send one message every ${slowmodeWaitTime()}.`}
            placement="top"
          >
            <SlowmodeRow>
              <Symbol style={{ "font-size": "1rem" }}>schedule</Symbol>
              <SlowmodeText>
                <Switch fallback={t`Slowmode is enabled.`}>
                  <Match when={isSlowmodeExempt()}>{t`Slowmode Immune`}</Match>
                  <Match when={cooldownRemaining() > 0}>{slowmodeText()}</Match>
                </Switch>
              </SlowmodeText>
            </SlowmodeRow>
          </Tooltip>
        </SlowmodeContainer>
      </Show>
      <Show when={pendingInvoke()}>
        <SlowmodeContainer>
          <SlowmodeRow>
            <Symbol style={{ "font-size": "1rem" }}>hourglass_top</Symbol>
            <SlowmodeText>
              {t`Waiting for /${pendingInvoke()!.command} to respond…`}
            </SlowmodeText>
          </SlowmodeRow>
        </SlowmodeContainer>
      </Show>
      <Show when={e2eeMode()}>
        <E2EEIndicator
          data-mode={e2eeMode()}
          onClick={() => {
            if (e2eeMode() === "blocked" && peerUserId()) {
              openModal({
                type: "e2ee_identity_change",
                peerUserId: peerUserId()!,
              });
            } else if (e2eeMode() === "peer_downgraded") {
              // Groups reach the confirm flow through this banner too —
              // confirmPeerDowngrade keys on the channel id there, no peer
              // needed (frontend review HIGH-2).
              openModal({
                type: "e2ee_peer_downgrade",
                channelId: props.channel.id,
                peerUserId: peerUserId(),
              });
            } else if (e2eeMode() === "unconfirmed" && isGroup()) {
              // The same plaintext confirmation a send in this group asks for
              openModal({
                type: "e2ee_group_plaintext_confirm",
                channelId: props.channel.id,
              });
            } else if (e2eeMode() === "encrypt" && peerUserId()) {
              // Green lock → the safety-number verification screen (slice 5).
              // Groups verify per member via the member list, not here.
              openModal({ type: "e2ee_verify", peerUserId: peerUserId()! });
            }
          }}
        >
          <Symbol style={{ "font-size": "1rem" }}>{e2eeIcon()}</Symbol>
          <span>
            <Switch>
              <Match when={e2eeMode() === "encrypt"}>
                {t`Messages to this conversation are end-to-end encrypted.`}
              </Match>
              <Match when={e2eeMode() === "pending"}>
                {t`Encryption will start once a message is sent.`}
              </Match>
              <Match when={e2eeMode() === "unencrypted"}>
                {t`Not encrypted — the other person hasn't turned on encryption.`}
              </Match>
              <Match when={e2eeMode() === "blocked"}>
                {t`This contact's security identity changed — review before sending.`}
              </Match>
              <Match when={e2eeMode() === "peer_downgraded"}>
                {t`Encryption was turned off — choose how to continue.`}
              </Match>
              <Match when={e2eeMode() === "unconfirmed"}>
                {t`This device can't confirm this group is unencrypted — review before sending.`}
              </Match>
            </Switch>
          </span>
        </E2EEIndicator>
      </Show>
      <Show when={groupCanEnable()}>
        <E2EEIndicator
          data-mode="pending"
          onClick={() =>
            openModal({
              type: "e2ee_enable_group",
              channelId: props.channel.id,
            })
          }
        >
          <Symbol style={{ "font-size": "1rem" }}>lock_open</Symbol>
          <span>{t`Turn on end-to-end encryption for this group.`}</span>
        </E2EEIndicator>
      </Show>
      <Show
        when={protectedChannel() && protectedShield()?.state === "unverified"}
      >
        <ProtectedBanner role="status">
          <ProtectedShieldIcon state="unverified" size={16} />
          <span>
            {noticeCopy(protectedNotice(), null, null, null, {
              signingDevice: protectedSigningDevice(),
            })}
          </span>
          <Show
            when={composerReviewOffered(
              protectedShield()?.view,
              protectedShield()?.reviewOffered,
            )}
          >
            <ProtectedBannerAction
              type="button"
              onClick={() => reviewOwnerChange()}
            >
              {panelCopy.reviewOwnerChange()}
            </ProtectedBannerAction>
          </Show>
        </ProtectedBanner>
      </Show>
      <Show when={maybeUnsentShown()}>
        <ProtectedSendNotice role="status">
          <Symbol style={{ "font-size": "1rem" }}>error</Symbol>
          <span>{noticeCopy("maybe_unsent")}</span>
          <ProtectedBannerAction type="button" onClick={dismissMaybeUnsent}>
            {t`Dismiss`}
          </ProtectedBannerAction>
        </ProtectedSendNotice>
      </Show>
      <Show when={state.draft.hasAdditionalElements(props.channel.id)}>
        <Keybind
          keybind={KeybindAction.CHAT_REMOVE_COMPOSITION_ELEMENT}
          onPressed={() => state.draft.popFromDraft(props.channel.id)}
        />
      </Show>
      <FileCarousel
        files={draft().files ?? []}
        maxFiles={protectedChannel() ? attachDecision().maxCount : undefined}
        getFile={state.draft.getFile}
        addFile={addFile}
        addFolder={folderPickable ? addFolder : undefined}
        zipping={zipJobs(zipOwnerFor(props.channel.id))}
        notice={largeFileNotice()}
        removeFile={removeFile}
        editFile={editFile}
      />
      <For each={draft().replies ?? []}>
        {(reply) => {
          const message = client()!.messages.get(reply.id);

          /**
           * Toggle mention on reply
           */
          function toggle() {
            state.draft.toggleReplyMention(props.channel.id, reply.id);
          }

          /**
           * Dismiss a reply
           */
          function dismiss() {
            state.draft.removeReply(props.channel.id, reply.id);
          }

          // Protected: the decrypted text, never the row's server text
          return (
            <Show
              when={protectedChannel()}
              fallback={
                <MessageReplyPreview
                  message={message}
                  mention={reply.mention}
                  toggle={toggle}
                  dismiss={dismiss}
                  self={message?.authorId === client()!.user!.id}
                />
              }
            >
              <ProtectedReplyPreview
                messageId={reply.id}
                message={message}
                dismiss={dismiss}
              />
            </Show>
          );
        }}
      </For>
      <Show when={lookupPending() || lookupNotice()}>
        <LookupNotice role="status">
          <Symbol style={{ "font-size": "1rem" }}>
            {lookupPending() ? "hourglass_top" : "info"}
          </Symbol>
          <span>{lookupPending() ? t`Looking up…` : lookupNotice()}</span>
        </LookupNotice>
      </Show>
      <GuestNotice text={guestNotice()} />
      <Show when={encryptedOnlyLine()}>
        {(notice) => (
          <EncryptedOnlyNotice role="status">
            <Symbol style={{ "font-size": "1rem" }}>info</Symbol>
            <span>{notice().text}</span>
            <Show when={notice().action}>
              {(action) => (
                <EncryptedOnlyNoticeAction
                  type="button"
                  onClick={() => runEncryptedOnlyAction(action())}
                >
                  {encryptedOnlyActionLabel(action())}
                </EncryptedOnlyNoticeAction>
              )}
            </Show>
          </EncryptedOnlyNotice>
        )}
      </Show>
      <Show when={gameResults()}>
        {(results) => (
          <GameLookupPicker
            results={results()}
            onPick={(result) => void pickGameResult(result)}
            onCancel={cancelGameLookup}
          />
        )}
      </Show>
      <span ref={composerStart} hidden />
      <MessageBox
        tone={
          protectedChannel()
            ? "protected"
            : e2eeMode() === "encrypt"
              ? "encrypted"
              : "plain"
        }
        initialValue={initialValue()}
        nodeReplacement={nodeReplacement()}
        onSendMessage={() => sendReporting()}
        onTyping={delayedStopTyping}
        onEditLastMessage={() => {
          // Edits are refused on a protected channel (plan D11)
          if (protectedHides("edit")) return;
          state.draft.setEditingMessage(true, props.channel.id);
        }}
        content={draft()?.content ?? ""}
        setContent={setContent}
        actionsStart={
          <Switch fallback={<MessageBox.InlineIcon size="short" />}>
            <Match when={protectedChannel()}>
              <MessageBox.InlineIcon>
                <ProtectedComposerShield>
                  <ProtectedShieldIcon
                    state={protectedShield()?.state ?? "resecuring"}
                  />
                </ProtectedComposerShield>
              </MessageBox.InlineIcon>
              <Show when={!protectedHides("attachments")}>
                <MessageBox.InlineIcon>
                  <IconButton onPress={addFile}>
                    <Symbol>add</Symbol>
                  </IconButton>
                </MessageBox.InlineIcon>
                <Show when={folderPickable}>
                  <MessageBox.InlineIcon>
                    <Tooltip content={t`Attach folder`} placement="top">
                      <IconButton onPress={addFolder}>
                        <Symbol>drive_folder_upload</Symbol>
                      </IconButton>
                    </Tooltip>
                  </MessageBox.InlineIcon>
                </Show>
              </Show>
            </Match>
            <Match
              when={
                props.channel.havePermission("UploadFiles") &&
                !protectedHides("attachments")
              }
            >
              <MessageBox.InlineIcon>
                <IconButton onPress={addFile}>
                  <Symbol>add</Symbol>
                </IconButton>
              </MessageBox.InlineIcon>
              <Show when={folderPickable}>
                <MessageBox.InlineIcon>
                  <Tooltip content={t`Attach folder`} placement="top">
                    <IconButton onPress={addFolder}>
                      <Symbol>drive_folder_upload</Symbol>
                    </IconButton>
                  </Tooltip>
                </MessageBox.InlineIcon>
              </Show>
            </Match>
          </Switch>
        }
        actionsEnd={
          <MessageBox.ActionContainer column>
            <Show when={isAlmostTooLong()}>
              <MessageBox.FloatingAction
                size="normal"
                error={messageLength() > maxMessageLength()}
              >
                {wayTooLong()
                  ? "Too Long"
                  : maxMessageLength() - messageLength()}
              </MessageBox.FloatingAction>
            </Show>
            <MessageBox.ActionContainer>
              <CompositionMediaPicker
                onMessage={sendReporting}
                onTextReplacement={(text, screenKeyboard) =>
                  setNodeReplacement(
                    screenKeyboard ? [text, "unfocused"] : [text],
                  )
                }
                // Protected: the picker offers emoji only, no GIF or
                // sticker tab (plan D11)
                emojiOnly={protectedHides("gif") || protectedHides("stickers")}
                {...guestPicker()}
              >
                {(triggerProps) => (
                  <>
                    <MessageBox.InlineIcon>
                      <IconButton onPress={triggerProps.onClickEmoji}>
                        <Symbol>emoticon</Symbol>
                      </IconButton>
                    </MessageBox.InlineIcon>
                    <div ref={triggerProps.ref} />
                    <Show when={disappearAllowed()}>
                      <MessageBox.InlineIcon>
                        <ComposerPopover
                          open={showDisappearMenu()}
                          onDismiss={() => setShowDisappearMenu(false)}
                          panel={
                            <div
                              style={{
                                background:
                                  "var(--md-sys-color-surface-container-high)",
                                "border-radius": "12px",
                                padding: "8px 0",
                                "min-width": "160px",
                                "box-shadow": "0 4px 20px rgba(0,0,0,0.4)",
                                border:
                                  "1px solid var(--md-sys-color-outline-variant)",
                              }}
                            >
                              <div
                                style={{
                                  padding: "4px 12px 8px",
                                  "font-size": "0.75em",
                                  opacity: "0.6",
                                  "font-weight": "600",
                                  "letter-spacing": "0.05em",
                                  "text-transform": "uppercase",
                                }}
                              >
                                Disappear after
                              </div>
                              <For each={DISAPPEAR_OPTIONS}>
                                {(opt, i) => (
                                  <div
                                    onClick={() => selectDisappear(i())}
                                    style={{
                                      display: "flex",
                                      "align-items": "center",
                                      gap: "10px",
                                      padding: "12px 16px",
                                      cursor: "pointer",
                                      background:
                                        disappearIdx() === i()
                                          ? "var(--md-sys-color-primary-container)"
                                          : "transparent",
                                      color:
                                        disappearIdx() === i()
                                          ? "var(--md-sys-color-on-primary-container)"
                                          : "inherit",
                                      "font-size": "0.9em",
                                    }}
                                  >
                                    <div
                                      style={{
                                        width: "16px",
                                        height: "16px",
                                        "border-radius": "50%",
                                        border: `2px solid ${disappearIdx() === i() ? "#FF8A00" : "var(--md-sys-color-outline)"}`,
                                        background:
                                          disappearIdx() === i()
                                            ? "#FF8A00"
                                            : "transparent",
                                        "flex-shrink": "0",
                                      }}
                                    />
                                    {opt.label}
                                  </div>
                                )}
                              </For>
                            </div>
                          }
                        >
                          <Tooltip
                            content={disappearTooltipText()}
                            placement="top"
                          >
                            <div
                              style={{
                                display: "flex",
                                "flex-direction": "column",
                                "align-items": "center",
                              }}
                            >
                              <IconButton
                                onPress={toggleDisappearMenu}
                                style={
                                  disappearOption().seconds !== null
                                    ? { color: "#FF8A00" }
                                    : {}
                                }
                              >
                                <Symbol>
                                  {disappearOption().seconds === null
                                    ? "timer_off"
                                    : "timer"}
                                </Symbol>
                              </IconButton>
                              <Show when={disappearOption().seconds !== null}>
                                <span
                                  style={{
                                    "font-size": "0.6em",
                                    "line-height": "1",
                                    "margin-top": "-4px",
                                    color: "#FF8A00",
                                    "font-weight": "600",
                                    "pointer-events": "none",
                                  }}
                                >
                                  {disappearOption().label}
                                </span>
                              </Show>
                            </div>
                          </Tooltip>
                        </ComposerPopover>
                      </MessageBox.InlineIcon>
                    </Show>
                    {/* An encrypted chat where a timer cannot be carried
                        yet: shown disabled with the reason, never armed.
                        Still focusable (aria-disabled, not disabled), so a
                        tap, Enter or a screen reader reaches the reason; a
                        timer picked before stays and can be turned off */}
                    <Show when={disappearBlocked()}>
                      <MessageBox.InlineIcon>
                        <ComposerPopover
                          open={showBlockedReason()}
                          onDismiss={() => setShowBlockedReason(false)}
                          panel={
                            <div
                              role="status"
                              style={{
                                background:
                                  "var(--md-sys-color-surface-container-high)",
                                "border-radius": "12px",
                                padding: "12px 16px",
                                "max-width": "280px",
                                "box-shadow": "0 4px 20px rgba(0,0,0,0.4)",
                                border:
                                  "1px solid var(--md-sys-color-outline-variant)",
                                display: "flex",
                                "flex-direction": "column",
                                gap: "10px",
                                "font-size": "0.9em",
                              }}
                            >
                              <span>{disappearBlockedText()}</span>
                              <Show when={disappearOption().seconds !== null}>
                                <button
                                  type="button"
                                  onClick={turnOffBlockedTimer}
                                  style={{
                                    "align-self": "flex-start",
                                    border: "none",
                                    background: "transparent",
                                    color: "var(--md-sys-color-primary)",
                                    "font-weight": "600",
                                    padding: "0",
                                    cursor: "pointer",
                                  }}
                                >
                                  {t`Turn off timer`}
                                </button>
                              </Show>
                            </div>
                          }
                        >
                          <Tooltip
                            content={disappearBlockedText()}
                            placement="top"
                          >
                            <IconButton
                              aria-disabled="true"
                              aria-label={disappearBlockedText()}
                              onPress={toggleBlockedReason}
                            >
                              <Symbol>
                                {disappearOption().seconds === null
                                  ? "timer_off"
                                  : "timer"}
                              </Symbol>
                            </IconButton>
                          </Tooltip>
                        </ComposerPopover>
                      </MessageBox.InlineIcon>
                    </Show>
                    <Show
                      when={
                        props.channel.havePermission("UploadFiles") &&
                        !protectedHides("camera") &&
                        !protectedHides("voice_message")
                      }
                    >
                      <MessageBox.InlineIcon>
                        <CameraMessageButton
                          onFile={(file) => onFiles([file])}
                          onError={(error) =>
                            openModal({ type: "error2", error })
                          }
                        />
                      </MessageBox.InlineIcon>
                      <MessageBox.InlineIcon>
                        <VoiceMessageButton
                          onFile={(file) => onFiles([file])}
                          onError={(error) =>
                            openModal({ type: "error2", error })
                          }
                        />
                      </MessageBox.InlineIcon>
                    </Show>
                    <Show when={scheduleAllowed() && !timerPicked()}>
                      <MessageBox.InlineIcon>
                        <Tooltip
                          content={
                            draft()?.files?.length
                              ? t`Scheduling does not support attachments yet`
                              : !draft()?.content?.trim()
                                ? t`Write a message first, then schedule it`
                                : t`Send later`
                          }
                          placement="top"
                        >
                          <IconButton
                            isDisabled={
                              !!draft()?.files?.length ||
                              !draft()?.content?.trim()
                            }
                            onPress={() =>
                              openModal({
                                type: "schedule_message",
                                channel: props.channel,
                              })
                            }
                          >
                            <Symbol>schedule_send</Symbol>
                          </IconButton>
                        </Tooltip>
                      </MessageBox.InlineIcon>
                    </Show>
                    {/* Slide-out tray: extra actions stay collapsed until
                        the chevron toggle at the end of the bar reveals them */}
                    <div
                      style={{
                        display: "flex",
                        "align-items": "center",
                        overflow: "hidden",
                        "max-width": showMoreActions() ? "288px" : "0px",
                        opacity: showMoreActions() ? "1" : "0",
                        transition: "max-width 0.25s ease, opacity 0.2s ease",
                      }}
                    >
                      <Show
                        when={
                          props.channel.type === "TextChannel" &&
                          !guest() &&
                          !protectedHides("dice")
                        }
                      >
                        <MessageBox.InlineIcon>
                          <ComposerPopover
                            open={showDiceMenu()}
                            onDismiss={() => setShowDiceMenu(false)}
                            panel={
                              <div
                                style={{
                                  background:
                                    "var(--md-sys-color-surface-container-high)",
                                  "border-radius": "12px",
                                  padding: "12px",
                                  "min-width": "240px",
                                  "box-shadow": "0 4px 20px rgba(0,0,0,0.4)",
                                  border:
                                    "1px solid var(--md-sys-color-outline-variant)",
                                }}
                              >
                                <div
                                  style={{
                                    padding: "0 0 8px",
                                    "font-size": "0.75em",
                                    opacity: "0.6",
                                    "font-weight": "600",
                                    "letter-spacing": "0.05em",
                                    "text-transform": "uppercase",
                                  }}
                                >
                                  {t`Roll dice`}
                                </div>
                                {/* advantage / disadvantage (single d20 only) */}
                                <div
                                  style={{
                                    display: "flex",
                                    gap: "4px",
                                    "padding-bottom": "8px",
                                  }}
                                >
                                  <For
                                    each={
                                      [
                                        { key: "none", label: t`Normal` },
                                        { key: "adv", label: t`Advantage` },
                                        { key: "dis", label: t`Disadvantage` },
                                      ] as const
                                    }
                                  >
                                    {(opt) => (
                                      <div
                                        onClick={() => setDiceAdv(opt.key)}
                                        style={{
                                          flex: "1",
                                          "text-align": "center",
                                          padding: "8px 6px",
                                          "border-radius": "8px",
                                          cursor: "pointer",
                                          "font-size": "0.75em",
                                          "font-weight": "600",
                                          background:
                                            diceAdv() === opt.key
                                              ? "var(--md-sys-color-primary-container)"
                                              : "transparent",
                                          color:
                                            diceAdv() === opt.key
                                              ? "var(--md-sys-color-on-primary-container)"
                                              : "inherit",
                                          border:
                                            "1px solid var(--md-sys-color-outline-variant)",
                                        }}
                                      >
                                        {opt.label}
                                      </div>
                                    )}
                                  </For>
                                </div>
                                {/* quantity + modifier steppers */}
                                <div
                                  style={{
                                    display: "flex",
                                    gap: "12px",
                                    "padding-bottom": "8px",
                                    "font-size": "0.85em",
                                  }}
                                >
                                  <div
                                    style={{
                                      flex: "1",
                                      display: "flex",
                                      "align-items": "center",
                                      gap: "6px",
                                    }}
                                  >
                                    <span
                                      style={{ opacity: "0.7" }}
                                    >{t`Dice`}</span>
                                    <IconButton
                                      size="sm"
                                      onPress={() =>
                                        setDiceQty((q) => Math.max(1, q - 1))
                                      }
                                    >
                                      <Symbol>remove</Symbol>
                                    </IconButton>
                                    <span
                                      style={{
                                        "min-width": "2ch",
                                        "text-align": "center",
                                        "font-weight": "600",
                                      }}
                                    >
                                      {diceQty()}
                                    </span>
                                    <IconButton
                                      size="sm"
                                      onPress={() =>
                                        setDiceQty((q) => Math.min(20, q + 1))
                                      }
                                    >
                                      <Symbol>add</Symbol>
                                    </IconButton>
                                  </div>
                                  <div
                                    style={{
                                      flex: "1",
                                      display: "flex",
                                      "align-items": "center",
                                      gap: "6px",
                                    }}
                                  >
                                    <span
                                      style={{ opacity: "0.7" }}
                                    >{t`Mod`}</span>
                                    <IconButton
                                      size="sm"
                                      onPress={() =>
                                        setDiceMod((m) => Math.max(-99, m - 1))
                                      }
                                    >
                                      <Symbol>remove</Symbol>
                                    </IconButton>
                                    <span
                                      style={{
                                        "min-width": "3ch",
                                        "text-align": "center",
                                        "font-weight": "600",
                                      }}
                                    >
                                      {diceMod() > 0
                                        ? `+${diceMod()}`
                                        : diceMod()}
                                    </span>
                                    <IconButton
                                      size="sm"
                                      onPress={() =>
                                        setDiceMod((m) => Math.min(99, m + 1))
                                      }
                                    >
                                      <Symbol>add</Symbol>
                                    </IconButton>
                                  </div>
                                </div>
                                {/* die buttons — click to roll */}
                                <div
                                  style={{
                                    display: "grid",
                                    "grid-template-columns": "repeat(4, 1fr)",
                                    gap: "6px",
                                  }}
                                >
                                  <For each={DICE_OPTIONS}>
                                    {(sides) => (
                                      <div
                                        onClick={() => rollFromPicker(sides)}
                                        style={{
                                          "text-align": "center",
                                          padding: "12px 4px",
                                          "border-radius": "8px",
                                          cursor: "pointer",
                                          "font-weight": "700",
                                          "font-size": "0.85em",
                                          background:
                                            "var(--md-sys-color-primary-container)",
                                          color:
                                            "var(--md-sys-color-on-primary-container)",
                                        }}
                                      >
                                        d{sides}
                                      </div>
                                    )}
                                  </For>
                                </div>
                                <div
                                  style={{
                                    padding: "8px 0 0",
                                    "font-size": "0.7em",
                                    opacity: "0.5",
                                  }}
                                >
                                  {t`Or type /roll 2d6+3 in chat`}
                                </div>
                              </div>
                            }
                          >
                            <Tooltip content={t`Roll dice`} placement="top">
                              <IconButton
                                onPress={() => setShowDiceMenu((v) => !v)}
                              >
                                <Symbol>casino</Symbol>
                              </IconButton>
                            </Tooltip>
                          </ComposerPopover>
                        </MessageBox.InlineIcon>
                      </Show>
                      <Show when={pollAllowed() && !timerPicked()}>
                        <MessageBox.InlineIcon>
                          <Tooltip content={t`Create poll`} placement="top">
                            <IconButton
                              onPress={() =>
                                openModal({
                                  type: "create_poll",
                                  channel: props.channel,
                                })
                              }
                            >
                              <Symbol>ballot</Symbol>
                            </IconButton>
                          </Tooltip>
                        </MessageBox.InlineIcon>
                      </Show>
                      <Show when={softresAllowed() && !timerPicked()}>
                        <MessageBox.InlineIcon>
                          <Tooltip
                            content={t`Create soft-reserve sheet`}
                            placement="top"
                          >
                            <IconButton
                              onPress={() =>
                                openModal({
                                  type: "create_softres",
                                  channel: props.channel,
                                })
                              }
                            >
                              <Symbol>shield</Symbol>
                            </IconButton>
                          </Tooltip>
                        </MessageBox.InlineIcon>
                      </Show>
                      <Show when={timelockAllowed()}>
                        <MessageBox.InlineIcon>
                          <Tooltip
                            content={t`Timelock message`}
                            placement="top"
                          >
                            <IconButton
                              onPress={() =>
                                openModal({
                                  type: "timelock_compose",
                                  channel: props.channel,
                                })
                              }
                            >
                              <Symbol>lock_clock</Symbol>
                            </IconButton>
                          </Tooltip>
                        </MessageBox.InlineIcon>
                      </Show>
                      <Show when={!guest() && !protectedHides("stickers")}>
                        <MessageBox.InlineIcon>
                          <IconButton onPress={triggerProps.onClickSticker}>
                            <Symbol>note_stack</Symbol>
                          </IconButton>
                        </MessageBox.InlineIcon>
                      </Show>
                      <Show
                        when={!guest() && !canSend() && !protectedHides("gif")}
                      >
                        <MessageBox.InlineIcon>
                          <IconButton onPress={triggerProps.onClickGif}>
                            <Symbol>gif</Symbol>
                          </IconButton>
                        </MessageBox.InlineIcon>
                      </Show>
                    </div>
                    {/* Every action in the tray is hidden on a protected
                        channel, so the toggle is too */}
                    <Show when={!protectedChannel()}>
                      <MessageBox.InlineIcon>
                        <Tooltip
                          content={
                            showMoreActions()
                              ? t`Fewer options`
                              : t`More options`
                          }
                          placement="top"
                        >
                          <IconButton
                            onPress={() => setShowMoreActions((v) => !v)}
                          >
                            <Symbol>
                              {showMoreActions()
                                ? "chevron_right"
                                : "chevron_left"}
                            </Symbol>
                          </IconButton>
                        </Tooltip>
                      </MessageBox.InlineIcon>
                    </Show>
                  </>
                )}
              </CompositionMediaPicker>
            </MessageBox.ActionContainer>
          </MessageBox.ActionContainer>
        }
        placeholder={
          protectedChannel()
            ? composerCopy.placeholder()
            : props.channel.type === "SavedMessages"
              ? t`Save to your notes`
              : props.channel.type === "DirectMessage"
                ? t`Message ${props.channel.recipient?.username}`
                : t`Message ${props.channel.name}`
        }
        sendingAllowed={sendingAllowed()}
        blockedText={blockedText()}
        blockedAction={
          protectedBlockedAction() ??
          plainBlockedAction() ??
          encryptedOnlyBlockedAction()
        }
        autoCompleteSearchSpace={searchSpace}
        updateDraftSelection={(start, end) =>
          state.draft.setSelection(props.channel.id, start, end)
        }
        hasActionsAppend={showSendButton() || false}
        actionsAppend={
          <Show when={showSendButton()}>
            <IconButton
              _compositionSendMessage
              size="sm"
              variant="tonal"
              shape="square"
              isDisabled={!canSend()}
              onPress={() => sendReporting()}
              // Logo-styled send button: a dark Sloga-navy chip with an
              // orange rim and a Discord-style send arrow in the logo ball's
              // blue. Brand colours light up only when a send is possible;
              // disabled falls back to a muted slate look.
              style={{
                width: "56px",
                background: "#101823",
                "box-shadow": `inset 0 0 0 2px ${
                  canSend() ? "#F5870D" : "#2a3547"
                }`,
              }}
            >
              <svg
                width="30"
                height="30"
                viewBox="0 0 24 24"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
              >
                {/* Discord-style paper-plane send arrow, in the logo ball's blue */}
                <path
                  d="M22 2 L15 22 L11 13 L2 9 Z"
                  fill={canSend() ? "#3BB8ED" : "#3a4759"}
                />
                {/* fold crease, cut in the chip colour */}
                <path
                  d="M22 2 L11 13"
                  stroke="#101823"
                  stroke-width="1.3"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
            </IconButton>
          </Show>
        }
      />
      <span ref={composerEnd} hidden />
      {/* Inactive on a protected channel unless its file policy says yes (plan
          D9, S3): no file is collected */}
      <FilePasteCollector
        onFiles={onCollectedFiles}
        ctx={windowCtx}
        zipTarget={zipTarget}
        active={() => !protectedHides("attachments")}
      />
      <FileDropAnywhereCollector
        onFiles={onCollectedFiles}
        ctx={windowCtx}
        zipTarget={zipTarget}
        active={() => !protectedHides("attachments")}
      />
    </>
  );
}

/**
 * Whether `error` is an instance of `cls`, also across realms by the
 * `name` the SDK sets (a literal: minified class names differ)
 * @param error Value
 * @param cls Error class
 * @param name The class's `error.name`
 */
function isErrorClass(
  error: unknown,
  cls: typeof ProtectedChannelUnavailable | typeof ProtectedFieldRefusedClient,
  name: "ProtectedChannelUnavailable" | "ProtectedFieldRefusedClient",
): boolean {
  return (
    error instanceof cls || (error instanceof Error && error.name === name)
  );
}

/**
 * Whether a protected send was refused for carrying files (D9d/e): a shell
 * without the file calls, or files a channel can't take. Expected, not a
 * client defect
 * @param cause The `ProtectedSendError` failure, or the bare rejection
 */
function isFilesRefusal(cause: unknown): boolean {
  if (
    !isErrorClass(
      cause,
      ProtectedFieldRefusedClient,
      "ProtectedFieldRefusedClient",
    )
  ) {
    return false;
  }
  const field = (cause as { field?: unknown }).field;
  return (
    field === "attachments" ||
    field === "e2eeAttachments" ||
    field === "protectedFiles"
  );
}

/**
 * What failed, for the notice: preparing or uploading a file, or the send
 * @param cause The `ProtectedSendError` failure, or the bare rejection
 * @param files Whether the message had files
 */
function protectedSendContext(
  cause: unknown,
  files: boolean,
): ProtectedErrorContext {
  const { name } = (cause ?? {}) as { name?: unknown };
  return name === "ProtectedAttachmentError" ||
    name === "ProtectedAttachmentRefused"
    ? { op: "upload" }
    : { op: "send", files };
}

/**
 * Plan D17 answer for the cause of a rejected protected send. The two SDK
 * refusals are not `TextFlowFailure`s, so they are mapped here; everything
 * else goes through `protectedNoticeForError`, which fails closed.
 * @param cause The `ProtectedSendError` failure, or the bare rejection
 * @param shieldNotice The shield's current notice (D3 `enable_e2ee`)
 * @param files Whether the message had files
 */
function protectedSendErrorUi(
  cause: unknown,
  shieldNotice: ProtectedNoticeKind,
  files: boolean,
): ProtectedErrorUi {
  if (
    isErrorClass(
      cause,
      ProtectedChannelUnavailable,
      "ProtectedChannelUnavailable",
    )
  ) {
    return {
      kind: "notice",
      notice: shieldNotice === "enable_e2ee" ? "enable_e2ee" : "not_available",
      max: null,
      tag: "ProtectedChannelUnavailable",
    };
  }
  if (
    isErrorClass(
      cause,
      ProtectedFieldRefusedClient,
      "ProtectedFieldRefusedClient",
    )
  ) {
    // Files are handled by `isFilesRefusal`; any other refused field is a
    // client defect (D10): this composer never sends one
    console.error("[protected] send refused a field", {
      field: (cause as { field?: unknown }).field,
    });
    return protectedNoticeForError(
      { type: "ProtectedFieldRefused" },
      { op: "send" },
    );
  }
  return protectedNoticeForError(cause, protectedSendContext(cause, files));
}

// protected-pure:begin (no runtime imports, types only:
// protectedComposer.scan.test.ts strips the types and runs this region under
// Node)

/** What a protected channel's composer shows (design 9.1, S2 D35). */
type ProtectedComposerLine =
  | { kind: "input" }
  | { kind: "notice"; notice: ProtectedNoticeKind; draftKept: boolean }
  | { kind: "recovery"; draftKept: boolean }
  | { kind: "sending_blocked" };

/**
 * The composer on a protected channel. `mode` is
 * `shieldPresentation(state).composer`, never re-derived here: the input
 * exists only when it is `enabled` (the `protected` state). A loading
 * shield arrives as `disabled` with state null.
 * @param i The composer mode, the shield state (null while loading), the
 *   shield's notice, whether the draft holds text and whether a recovery
 *   stands still until the owner continues or discards it
 */
function protectedComposerLine(i: {
  mode: ProtectedComposerMode;
  state: ProtectedShieldState | null;
  notice: ProtectedNoticeKind;
  hasDraft: boolean;
  recoveryStands: boolean;
}): ProtectedComposerLine {
  // Outranks every reason there is no input, and never opens one
  if (i.recoveryStands === true && i.mode !== "enabled") {
    return { kind: "recovery", draftKept: i.hasDraft };
  }
  switch (i.mode) {
    case "enabled":
      return { kind: "input" };
    // re-securing: the draft is kept
    case "disabled":
      return { kind: "notice", notice: i.notice, draftKept: i.hasDraft };
    case "hidden":
      return hiddenComposerLine(i.state, i.notice);
    default: {
      const _exhaustive: never = i.mode;
      return { kind: "sending_blocked" };
    }
  }
}

/**
 * A hidden composer's line, per shield state. Never the input.
 * @param state The shield state (null while loading)
 * @param notice The shield's notice
 */
function hiddenComposerLine(
  state: ProtectedShieldState | null,
  notice: ProtectedNoticeKind,
): ProtectedComposerLine {
  if (state === null) return { kind: "notice", notice, draftKept: false };
  switch (state) {
    // the loud banner above the composer names the cause
    case "unverified":
      return { kind: "sending_blocked" };
    // S2 D35: read-only; the notice says device_cap or group_full
    case "capacity":
      return { kind: "notice", notice, draftKept: false };
    // not on this device; S2 step 3c `client_outdated` is this state too
    case "not_available":
      return { kind: "notice", notice, draftKept: false };
    case "not_seated":
    case "grace":
    case "frozen":
      return { kind: "notice", notice, draftKept: false };
    // never hidden today (`shieldPresentation`); a notice, not the input
    case "protected":
    case "resecuring":
      return { kind: "notice", notice, draftKept: false };
    default: {
      const _exhaustive: never = state;
      return { kind: "sending_blocked" };
    }
  }
}

/**
 * Whether the D15 "Review owner change" button may show. The SAME condition
 * as the header pill (C3 `pillOwnerChangeReviewable`): native holds a
 * pending signer of the SAME user (`same_user: true`) AND the change is
 * pending (the manager parked it, or the pin status is `changed`). A
 * different user is final in S1, and an unknown signer gets no button.
 * @param view The manager's channel view
 */
function ownerChangeReviewable(
  view: ProtectedChannelView | null | undefined,
): boolean {
  const pin = view?.native?.owner_pin ?? null;
  if (!pin || pin.pending_signer?.same_user !== true) return false;
  return view?.ownerChangePending === true || pin.status === "changed";
}

/**
 * The composer offers Review only where the pill would (S2 OR-10, F1): the
 * D15 precondition AND the shield's `reviewOffered`, read `=== true`, which
 * is withheld for an unlisted signer (`owner_changed_unlisted`).
 * @param view The manager's channel view
 * @param reviewOffered `shield().reviewOffered`
 */
function composerReviewOffered(
  view: ProtectedChannelView | null | undefined,
  reviewOffered: unknown,
): boolean {
  return ownerChangeReviewable(view) && reviewOffered === true;
}

// protected-pure:end

/**
 * Composer reply preview on a protected channel (plan D22, D25): the
 * target's DECRYPTED text from the bridge view, its marker, or the pending
 * line; never the SDK row's server text. No mention toggle: the encrypted
 * send cannot carry a reply mention yet, and mentions are stripped.
 * @param props Reply target and dismiss handler
 */
function ProtectedReplyPreview(props: {
  messageId: string;
  message?: Message;
  dismiss: () => void;
}) {
  const { t } = useLingui();
  const view = useProtectedMessage(() => props.messageId);

  /** What the message list's own replies say; never empty */
  const filesLine = (count: number) =>
    count > 1 ? t`Sent multiple attachments` : t`Sent an attachment`;

  const text = () => {
    const v = view();
    if (!v || v.status === "pending") return messageCopy.pending();
    if (v.status === "marker") return markerCopy(v.kind);
    // S4 (design 9.5): a row still being checked previews as that line. A
    // plain row is an ordinary earlier message; its text is not read here,
    // so the preview names its author only. Never server text either way.
    if (v.status === "checking") return rowStateCopy("checking");
    if (v.status === "plain") return "";
    // An unknown status fails closed to the pending line.
    if (v.status !== "ok") return messageCopy.pending();
    // A message that is files alone: the line any reply to files has
    if (!v.text.trim()) return filesLine(v.files?.length ?? 0);
    const flat = v.text.replace(/\n/g, " ");
    return flat.length > 128 ? flat.slice(0, 128) + "..." : flat;
  };

  return (
    <ProtectedReplyBase data-protected-reply={view()?.status ?? "pending"}>
      <ProtectedReplyLabel>{t`Replying to`}</ProtectedReplyLabel>
      <ProtectedReplyBody>
        <Show
          when={props.message?.author?.relationship !== "Blocked"}
          fallback={t`Blocked User`}
        >
          <Show when={props.message?.username}>
            {(name) => <ProtectedReplyAuthor>{name()}</ProtectedReplyAuthor>}
          </Show>
          <ProtectedReplyText>{text()}</ProtectedReplyText>
        </Show>
      </ProtectedReplyBody>
      <ProtectedReplyDismiss onClick={props.dismiss}>
        <Symbol size={16} fill>
          cancel
        </Symbol>
      </ProtectedReplyDismiss>
    </ProtectedReplyBase>
  );
}

const ProtectedReplyBase = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-md)",
    fontSize: "0.8em",
    userSelect: "none",
    marginBlockEnd: "var(--gap-md)",
    padding: "var(--gap-md) var(--gap-lg)",
    borderRadius: "var(--borderRadius-lg)",
    background: "var(--md-sys-color-primary-container)",
    color: "var(--md-sys-color-on-primary-container)",
  },
});

const ProtectedReplyLabel = styled("span", {
  base: {
    flexShrink: 0,
  },
});

const ProtectedReplyBody = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    flexGrow: 1,
    minWidth: 0,
    overflow: "hidden",
  },
});

const ProtectedReplyAuthor = styled("span", {
  base: {
    flexShrink: 0,
    fontWeight: "600",
  },
});

const ProtectedReplyText = styled("span", {
  base: {
    overflow: "hidden",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
  },
});

const ProtectedReplyDismiss = styled("a", {
  base: {
    display: "grid",
    placeItems: "center",
    cursor: "pointer",
    "&:hover": {
      filter: "brightness(1.2)",
    },
  },
});

/**
 * "Review owner change" in the unverified banner (D15)
 */
const ProtectedBannerAction = styled("button", {
  base: {
    marginInlineStart: "auto",
    flexShrink: 0,
    padding: "2px 8px",
    borderRadius: "var(--borderRadius-md)",
    border: "1px solid currentColor",
    background: "transparent",
    color: "inherit",
    font: "inherit",
    cursor: "pointer",
    "&:disabled": {
      opacity: 0.6,
      cursor: "default",
    },
  },
});

/**
 * Loud banner above the composer while a protected channel is unverified
 * (design 9.1). Text tint per the shield hue (plan D14).
 */
const ProtectedBanner = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    padding: "4px 12px",
    fontSize: "0.75rem",
    fontWeight: "600",
    color:
      "color-mix(in srgb, var(--sloga-protected-alert) 70%, var(--md-sys-color-on-surface))",
  },
});

/**
 * Neutral notice above the composer for a send whose outcome is unknown
 * (plan D10 `maybe_unsent`): not a shield state, so no shield hue
 */
const ProtectedSendNotice = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    padding: "4px 12px",
    fontSize: "0.75rem",
    fontWeight: "600",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

/**
 * The faint static shield where the attach button sits on other channels
 */
const ProtectedComposerShield = styled("span", {
  base: {
    display: "flex",
    alignItems: "center",
    minHeight: "40px",
    fontSize: "20px",
    opacity: 0.6,
  },
});

const SlowmodeContainer = styled("div", {
  base: {
    display: "flex",
    justifyContent: "flex-end",
    padding: "0 12px 6px 0",
  },
});

const SlowmodeRow = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
  },
});

const SlowmodeText = styled("span", {
  base: {
    fontSize: "0.75rem",
    fontWeight: "600",
  },
});

/**
 * A write refused by Encrypted-only chats, above the composer
 */
const EncryptedOnlyNotice = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    padding: "4px 12px",
    fontSize: "0.75rem",
    fontWeight: "600",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

/**
 * Button on the Encrypted-only notice
 */
const EncryptedOnlyNoticeAction = styled("button", {
  base: {
    marginInlineStart: "auto",
    flexShrink: 0,
    padding: "2px 8px",
    borderRadius: "var(--borderRadius-md)",
    border: "1px solid currentColor",
    background: "transparent",
    color: "var(--md-sys-color-primary)",
    font: "inherit",
    cursor: "pointer",
  },
});

/**
 * Status line for game lookups (searching, no results, refused, failed)
 */
const LookupNotice = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    padding: "4px 12px",
    fontSize: "0.75rem",
    fontWeight: "600",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

/**
 * Advisory line above the editor for a guest
 */
function GuestNotice(props: { text?: string }) {
  return (
    <Show when={props.text}>
      <LookupNotice role="status">
        <Symbol style={{ "font-size": "1rem" }}>info</Symbol>
        <span>{props.text}</span>
      </LookupNotice>
    </Show>
  );
}

/**
 * Composer encryption indicator. Green lock for an encrypted conversation;
 * amber warning (clickable) when a peer identity change is blocking sends,
 * or when a group's sends wait on a plaintext confirmation.
 */
const E2EEIndicator = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    padding: "4px 12px",
    fontSize: "0.75rem",
    fontWeight: "600",
    // encrypted (default): green
    color: "#3BA55D",
    // both opted in, encryption not yet established: neutral (informational)
    "&[data-mode='pending']": {
      color: "var(--md-sys-color-primary)",
    },
    // this device is opted in but the peer is not: red
    "&[data-mode='unencrypted']": {
      color: "var(--md-sys-color-error)",
    },
    // peer identity change pending acceptance: amber, clickable
    "&[data-mode='blocked']": {
      color: "#FF8A00",
      cursor: "pointer",
    },
    // group sends wait on a plaintext confirmation: amber, clickable
    "&[data-mode='unconfirmed']": {
      color: "#FF8A00",
      cursor: "pointer",
    },
  },
});
