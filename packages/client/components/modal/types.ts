import { TrackReference } from "solid-livekit-components";
import type { ImportSource } from "stoat.js";
import {
  API,
  Bot,
  CalendarEvent,
  Channel,
  Client,
  DiscoverableServer,
  Emoji,
  File,
  ImageEmbed,
  Message,
  MFA,
  MFATicket,
  PublicBot,
  PublicChannelInvite,
  Server,
  ServerMember,
  ServerRole,
  Session,
  User,
  VideoEmbed,
} from "stoat.js";
import { ProtocolV1 } from "stoat.js/lib/events/v1";

import type { SettingsConfigurations } from "@revolt/app";
import { CategoryData } from "@revolt/app/menus/CategoryContextMenu";
import {
  AndroidScreenShareTierName,
  ScreenShareQualityName,
} from "@revolt/state/stores/Voice";

import type { ChangelogResponse } from "./modals/Changelog";
import type { ProtectedDeviceCapProps } from "./modals/ProtectedDeviceCap";
import type { ProtectedOwnerReviewProps } from "./modals/ProtectedOwnerReview";
import type { ProtectedRecoveryReviewProps } from "./modals/ProtectedRecoveryReview";

export type Modals =
  | {
      type: "add_bot";
      invite: PublicBot;
    }
  | {
      /** Give an account that has no email its first address */
      type: "add_email";
      client: Client;
    }
  | {
      /** Turns a temporary guest into a full account without signing out */
      type: "guest_upgrade";
    }
  | {
      type: "add_friend";
      client: Client;
      /** Prefill and lock the username (e.g. from a context menu), leaving
       *  only the note to fill in */
      user?: User;
    }
  | {
      type: "add_friend_to_group";
      userId: string;
    }
  | {
      type: "add_members_to_group";
      client: Client;
      group: Channel;
    }
  | {
      type: "ban_member";
      member: ServerMember;
    }
  | {
      type: "ban_non_member";
      user: User;
      server: Server;
    }
  | {
      type: "suspend_user";
      user: User;
      client: Client;
    }
  | {
      type: "changelog";
      changelog: ChangelogResponse;
    }
  | {
      type: "changelog_history";
      changelogs: ChangelogResponse[];
    }
  | {
      type: "channel_info";
      channel: Channel;
    }
  | {
      type: "channel_toggle_mature";
      channel: Channel;
    }
  | {
      type: "create_bot";
      client: Client;
      onCreate: (bot: Bot) => void;
    }
  | {
      type: "create_category";
      server: Server;
    }
  | {
      type: "create_channel";
      server: Server;
      /**
       * Category to preselect in the modal's category picker
       */
      categoryId?: string;
      cb?: (channel: Channel) => void;
    }
  | {
      type: "create_group";
      client: Client;
      /** Users to pre-select (e.g. "New group chat" from a friend row) */
      initialUsers?: string[];
    }
  | {
      type: "create_thread";
      /** Parent text channel the thread will hang off */
      channel: Channel;
      /** Message to anchor the thread to, if created from a message */
      message?: Message;
    }
  | {
      type: "create_forum_post";
      /** Forum channel the post will be created in */
      channel: Channel;
    }
  | {
      type: "edit_forum_post_tags";
      /** Forum post (a thread whose parent is a forum) to retag */
      post: Channel;
    }
  | {
      type: "create_poll";
      /** Channel the poll will be posted to */
      channel: Channel;
    }
  | {
      type: "poll_voters";
      /** Poll message whose ballots to list (author / moderator only) */
      message: Message;
    }
  | {
      type: "create_softres";
      /**
       * Channel the sheet will be posted to. Absent when opened from a
       * server-wide calendar event (`channel: None`) — the modal offers a
       * channel picker over the event's server instead.
       */
      channel?: Channel;
      /** Calendar event to link the sheet to, when opened from one */
      event?: CalendarEvent;
      /**
       * When set, the modal edits this sheet message's settings instead
       * of creating (edition/raids/event become immutable)
       */
      editMessage?: Message;
      /** Called with the sheet message after a successful create */
      callback?: (message: Message) => void;
    }
  | {
      type: "softres_reserve";
      /** Sheet message to set (or replace) the caller's reservation on */
      message: Message;
    }
  | {
      type: "softres_export";
      /** Sheet message to export (creator / moderator only) */
      message: Message;
    }
  | {
      type: "friend_groups";
      /** When set, show per-group checkboxes assigning this friend */
      userId?: string;
    }
  | {
      type: "friend_category";
      /** Manage this category; create a new one when omitted */
      groupId?: string;
    }
  | {
      type: "forward_message";
      /** Message to forward (server copies an immutable snapshot) */
      message: Message;
    }
  | {
      type: "schedule_message";
      /** Channel whose current draft should be scheduled */
      channel: Channel;
    }
  | {
      type: "timelock_compose";
      /** Channel whose current draft should be sealed until a chosen time */
      channel: Channel;
    }
  | {
      type: "follow_channel";
      /** Announcement channel to follow from another server's channel */
      channel: Channel;
    }
  | {
      type: "create_role";
      server: Server;
      callback: (id: string) => void;
    }
  | {
      type: "create_or_join_server";
      client: Client;
    }
  | {
      type: "create_group_or_server";
      client: Client;
    }
  | {
      type: "create_invite";
      channel: Channel;
    }
  | {
      type: "invite_to_server";
      server: Server;
    }
  | {
      type: "create_server";
      client: Client;
    }
  | {
      /**
       * Rebuild a Discord server's structure here from a pasted guild-template
       * link. Flag-gated on `features.import_discord`.
       */
      type: "import_discord";
      client: Client;
    }
  | {
      /**
       * Import a server from another platform (Stoat, Fluxer, Matrix) via the
       * per-source import bot. Flag-gated per source on
       * `features.import_sources`.
       */
      type: "import_source";
      client: Client;
      /**
       * Source to open directly; when absent the modal shows the source picker.
       */
      source?: ImportSource;
    }
  | {
      type: "create_webhook";
      channel: Channel;
      callback: (id: string) => void;
    }
  | {
      type: "custom_status";
      client: Client;
    }
  | {
      /**
       * Ask before requesting account deletion. `onConfirm` sends the request
       * and shows its own outcome; the modal closes once it settles.
       */
      type: "delete_account_confirm";
      onConfirm: () => Promise<void>;
    }
  | {
      /** Account deletion was requested; the user must confirm from email */
      type: "delete_account_requested";
    }
  | {
      /**
       * Delete an account that has no email: a typed username and a ticket,
       * final at once. The modal sends the request and signs out itself.
       */
      type: "delete_account_no_email";
      client: Client;
    }
  | {
      type: "delete_bot";
      bot: Bot;
    }
  | {
      type: "delete_channel";
      channel: Channel;
    }
  | {
      type: "delete_category";
      server: Server;
      categoryId: string;
    }
  | {
      type: "delete_message";
      message: Message;
      /**
       * An encrypted 1:1 DM row has no server copy: "me" removes this
       * device's copy, "everyone" retracts one's own message from both
       * people's devices. Absent: the server delete, as before.
       */
      scope?: "me" | "everyone";
    }
  | {
      type: "delete_server";
      server: Server;
    }
  | {
      type: "delete_role";
      role: ServerRole;
      cb: () => void;
    }
  | {
      type: "edit_email";
      client: Client;
    }
  | {
      type: "edit_password";
      client: Client;
    }
  | {
      type: "edit_username";
      client: Client;
    }
  | {
      type: "emoji_preview";
      emoji: Emoji;
    }
  | {
      type: "error2";

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      error: any;
    }
  | {
      type: "e2ee_identity_change";
      peerUserId: string;
    }
  | {
      type: "e2ee_peer_downgrade";
      channelId: string;
      peerUserId?: string;
    }
  | {
      type: "e2ee_verify";
      peerUserId: string;
      /**
       * Where the screen was opened from (slice 6.5 FE-10). `"call"` = the
       * call roster panel: use call-context fallback copy and HIDE the
       * DM-only "turn off encryption for this conversation" button (which
       * no-ops without a DM channel and is dangerously adjacent to the call
       * downgrade). `"server"` = a Protected server's pages: no such button
       * either, and words for someone no device is known of yet. Default
       * (undefined) = the DM verification entry point.
       */
      context?: "call" | "server";
    }
  | {
      type: "e2ee_enable_group";
      channelId: string;
    }
  | {
      type: "e2ee_group_plaintext_confirm";
      channelId: string;
    }
  | {
      /**
       * Protected channel seat picker (W4 lane C12). `current` = the seated
       * user ids (owner included); `onConfirm` gets the FULL new list, the
       * owner always included. `slotCap` null = unknown (shown as unknown,
       * never treated as 0 or unlimited); a number caps the selection.
       * `removed` (W4d): users the server removed whom the signed list still
       * names; never selected or offered, and a list that only drops them
       * may be confirmed. Absent = none.
       */
      type: "protected_seat_picker";
      channel: Channel;
      current: string[];
      slotCap: number | null;
      onConfirm: (userIds: string[]) => Promise<void>;
      removed?: string[];
    }
  /**
   * S2-D38 device-cap screen: `{ type: "protected_device_cap"; channel }`,
   * the protected channel this device can't open (capacity `device_cap`).
   */
  | ProtectedDeviceCapProps
  /**
   * S2-D41 owner-change review: `{ type: "protected_owner_review"; channel }`,
   * the protected channel whose owner change is under review.
   */
  | ProtectedOwnerReviewProps
  /**
   * Owner recovery: `{ type: "protected_recovery_review"; channel; request;
   * answer }`, the people on the member list of the channel being recovered.
   * `answer` gets the ones to keep, or null when the screen is closed.
   */
  | ProtectedRecoveryReviewProps
  | {
      /**
       * A Protected channel's Prot tank (S5b, contracts 16.3 L6c): stage
       * and dates, balance, seats, goals and contributors, for anyone who
       * can see the channel. Its "Top up" and "Pledge" open
       * `prot_contribute` only where `allowsProtSpending()` is true.
       */
      type: "prot_tank";
      channel: Channel;
    }
  | {
      /**
       * Top up a channel's tank or pledge to a goal (S5b, contracts 16.3
       * L6d). Open it only behind `allowsProtSpending()` (D5): the store
       * scan `components/client/protStore.scan.test.ts` lists every open
       * site. `onDone` runs after a contribution or pledge was added.
       */
      type: "prot_contribute";
      target:
        | { kind: "tank"; channel: Channel }
        | { kind: "goal"; goalId: string; serverId: string };
      onDone?: () => void;
    }
  | {
      /**
       * A server's launch goals (S5b, contracts 16.3 L6e): members pool
       * Prot for a new Protected channel; the owner opens, cancels and
       * launches them.
       */
      type: "prot_server_goals";
      server: Server;
    }
  | {
      /**
       * An in-app Prot purchase the launch recovery found held for staff
       * review because crediting it would take the wallet over its cap
       * (S6 R66). Opened only by ProtStoreWorker, once per purchase per
       * device; it carries no purchase detail.
       */
      type: "prot_store_under_review";
    }
  | {
      type: "e2ee_enable";
      /**
       * Lead with the restore-vs-start-fresh choice (slice 5.5). Set when the
       * shell auto-opens this for a returning user on a new device — an
       * unprovisioned device whose account previously opted into E2EE (design
       * §6.1). Omitted for the ordinary settings opt-in, which still exposes
       * "Restore from a recovery code" as a secondary action.
       */
      offerRestore?: boolean;
    }
  | {
      /**
       * §6.4 revoked-device re-enroll. Shown for a returning device whose
       * server-side identity row was revoked while it was dead: the restore
       * succeeded locally but the post-restore claim was rejected, so the
       * restored keys must be re-published as a first publication under a
       * second MFA ticket. Auto-opened by the shell on `e2ee.reenrollNeeded`.
       */
      type: "e2ee_reenroll";
    }
  | {
      type: "e2ee_disable";
    }
  | {
      /** Guided setup that turns Encrypted-only chats on */
      type: "encrypted_only_onboarding";
    }
  | {
      /**
       * Turn Encrypted-only chats off. `elsewhere`: it was already turned
       * off on another device and this device is still latched.
       */
      type: "encrypted_only_leave";
      elsewhere?: boolean;
    }
  | {
      /**
       * Multi-device D3: this device holds keys that were never registered
       * (a restore that still needs its second MFA prompt, or an interrupted
       * start fresh). Auto-opened by the shell on `e2ee.publishPending`.
       */
      type: "e2ee_finish_setup";
    }
  | {
      /**
       * Multi-device D5: this install shares its device identity with another
       * of the user's installs. Auto-opened by the shell when a claim was
       * refused twice (`deviceShared.via === "held_elsewhere"`).
       */
      type: "e2ee_device_shared";
    }
  | {
      /**
       * Multi-device D8: this device was removed from the account's
       * encryption. Auto-opened by the shell on `e2ee.deviceRemoved`.
       */
      type: "e2ee_device_removed";
    }
  | {
      /**
       * Multi-device D7: remove ANOTHER of the user's own devices. `onRemoved`
       * runs after the device was removed (refresh the device list).
       */
      type: "e2ee_remove_device";
      deviceId: string;
      sessionName: string | null;
      onRemoved?: () => void;
    }
  | {
      type: "image_editor";
      /**
       * DOM File (not a stoat.js attachment) — this edits a pending draft
       * attachment before it is ever uploaded.
       */
      file: globalThis.File;
      /**
       * Called with the edited file when the user applies their changes;
       * not called on cancel/dismiss. Return false to REJECT the edit (e.g.
       * the export came out over the attachment size cap) — the editor then
       * stays open instead of closing, so the user's work survives.
       */
      onSave: (file: globalThis.File) => boolean;
    }
  | {
      type: "image_viewer";
      embed?: ImageEmbed;
      gif?: VideoEmbed;
      file?: File;
      /**
       * The message the file, embed or GIF belongs to, when a message row
       * opened the viewer: it closes once that message is deleted.
       */
      messageId?: string;
      /**
       * Decrypted E2EE attachment (slice 3.5): served via the shell's
       * `e2ee-att` protocol, so saving must go through the native bridge
       * rather than an anchor download.
       */
      encrypted?: {
        url: string;
        filename: string;
        humanReadableSize: string;
        /** Absent where this shell can't save it: no save button then. */
        onSave?: () => void;
        /**
         * Absent when the attachment is not a copyable image, or when this
         * engine has no clipboard image support — the button is then not
         * rendered at all rather than rendered broken.
         */
        onCopyImage?: () => Promise<void>;
        /**
         * The message and attachment index shown, so the viewer closes
         * itself once the bridge no longer lists the file (the message was
         * deleted, or a timed one ran out), wherever it is drawn.
         */
        messageId?: string;
        idx?: number;
        /**
         * For a file the bridge does not list (a protected channel's):
         * whether its message is gone. Read reactively by the viewer, which
         * closes itself once this answers true.
         */
        gone?: () => boolean;
      };
    }
  | {
      type: "join_server";
      client: Client;
    }
  | {
      type: "kick_member";
      member: ServerMember;
    }
  | {
      type: "timeout_member";
      member: ServerMember;
    }
  | {
      type: "leave_server";
      server: Server;
    }
  | {
      type: "mfa_enable_totp";
      identifier: string;
      secret: string;
      callback: (code?: string) => void;
    }
  | ({
      type: "mfa_flow";
    } & (
      | {
          mfa: MFA;
          state: "known";
          callback: (ticket?: MFATicket) => void;
        }
      | {
          state: "unknown";
          available_methods: API.MFAMethod[];
          callback: (response?: API.MFAResponse) => void;
        }
    ))
  | { type: "mfa_recovery"; codes: string[]; mfa: MFA }
  | {
      /**
       * Name a new passkey, or rename one. Answers with the trimmed name,
       * or nothing when dismissed.
       */
      type: "passkey_name";
      name: string;
      rename?: boolean;
      callback: (name?: string) => void;
    }
  | {
      /** Ask before removing a passkey. Answers true to go ahead. */
      type: "passkey_remove";
      name: string;
      callback: (confirmed?: boolean) => void;
    }
  | {
      type: "onboarding";
      callback: (username: string, loginAfterSuccess?: true) => Promise<void>;
    }
  | {
      type: "policy_change";
      changes: ProtocolV1["types"]["policyChange"][];
      acknowledge: () => Promise<void>;
    }
  | {
      type: "rename_session";
      session: Session;
    }
  | {
      type: "report_content";
      client: Client;
      target: Server | User | Message;
      contextMessage?: Message;
    }
  | {
      type: "report_queue";
      client: Client;
    }
  | {
      type: "discovery_queue";
      client: Client;
    }
  | {
      type: "takedown_queue";
      client: Client;
    }
  | {
      type: "server_identity";
      member: ServerMember;
    }
  | {
      type: "server_info";
      server: Server;
    }
  | {
      type: "invite";
      invite: PublicChannelInvite;
    }
  | {
      type: "discover_join";
      server: DiscoverableServer;
    }
  | {
      type: "settings";
      config: keyof typeof SettingsConfigurations;
      // eslint-disable-next-line
      context?: any;
      /** Page to open on, where `context` is not the page's own */
      page?: string;
    }
  | {
      type: "signed_out";
    }
  | {
      type: "sign_out";
    }
  | {
      type: "sign_out_sessions";
      client: Client;
    }
  | {
      type: "support_sloga";
    }
  // unimplemented: (modals.tsx#L58)
  | {
      type: "report_success";
      user?: User;
    }
  | {
      type: "out_of_date";
      version: string;
    }
  | {
      type: "reset_bot_token";
      bot: Bot;
    }
  | {
      type: "link_warning";
      url: URL;
      display: string;
    }
  // | {
  //     type: "pending_friend_requests";
  //     users: User[];
  //   }
  | {
      type: "user_picker";
      omit?: string[];
      callback: (users: string[]) => Promise<void>;
    }
  | {
      type: "user_profile";
      user: User;
      isPlaceholder?: boolean;
      placeholderProfile?: API.UserProfile;
      member?: ServerMember;
    }
  | {
      type: "user_profile_roles";
      member: ServerMember;
    }
  | {
      type: "user_profile_mutual_friends";
      users: User[];
      server?: Server;
    }
  | {
      type: "user_profile_mutual_groups";
      groups: (Server | Channel)[];
    }
  | {
      type: "leave_group";
      channel: Channel;
    }
  | {
      type: "close_dm";
      channel: Channel;
    }
  | {
      type: "unfriend_user";
      user: User;
    }
  | {
      type: "block_user";
      user: User;
    }
  | {
      type: "import_theme";
    }
  | {
      type: "edit_category";
      server: Server;
      category: CategoryData;
    }
  | {
      type: "remove_member";
      group: Channel;
      user: User;
    }
  | {
      type: "screen_share_settings";
      trackReference: TrackReference;
      qualities: { name: string; fullName: string }[];
      audio: boolean;
      /**
       * Linux window share whose owning app could not be determined
       * (screenshare-audio design §9): audio IS available, but only once
       * the user says which app. The "Share audio" checkbox stays offered
       * — ticking it is the consent — and the chooser opens after this
       * dialog is answered.
       */
      audioChoice?: boolean;
      /**
       * Whether this share is a whole screen rather than a single window.
       *
       * 🔴 Passed in rather than re-derived from `trackReference`. A
       * `LocalTrack`'s `mediaStreamTrack` getter returns
       * `processor?.processedTrack ?? _mediaStreamTrack`, and the privacy
       * shield is attached and AWAITED before this modal opens — so reading
       * the surface here would inspect a canvas capture stream, whose
       * `getSettings()` carries no `displaySurface` at all. That lands on the
       * `undefined ⇒ monitor` fallback and is right today only because the
       * shield itself attaches on monitor shares; it breaks the moment a
       * window share can carry audio. The publish path reads the RAW track
       * and has already computed this, so sharing its answer is the only way
       * the two cannot disagree.
       */
      entireScreen: boolean;
      callback: (qualityName: ScreenShareQualityName, audio: boolean) => void;
      onCancel: () => void;
    }
  | {
      type: "screen_share_picker";
      callback: (
        idx: number,
        qualityName: ScreenShareQualityName,
        audio: boolean,
      ) => void;
      qualities: { name: string; fullName: string }[];
      sources: {
        idx: number;
        name: string;
        isFullScreen: boolean;
        image?: string;
      }[];
      onCancel: () => void;
    }
  | {
      type: "camera_settings";
    }
  | {
      /**
       * Native Android screen-share sheet (screen-leg plan §7.6): the phone
       * ladder is its own small table — `screen_share_settings` wants a live
       * track for preview and `screen_share_picker` wants desktop sources,
       * so neither reuses cleanly. The "Share audio" toggle (slice 4, system
       * audio) is shown only when `audioOffered`; its value is the user's
       * per-device `voice.screenShareAudio` setting (`initialAudio`), the
       * same one the desktop picker's "Share audio" uses. `callback`'s
       * `audio` is true only when audio was offered AND the toggle is
       * checked.
       */
      type: "android_screen_share_sheet";
      tiers: readonly {
        name: AndroidScreenShareTierName;
        longSide: number;
        fps: number;
        maxBitrateKbps: number;
      }[];
      initialTier: AndroidScreenShareTierName;
      audioOffered: boolean;
      initialAudio: boolean;
      callback: (tierName: AndroidScreenShareTierName, audio: boolean) => void;
      onCancel: () => void;
    }
  | {
      /**
       * "Which app's audio?" for a Linux window share whose owner the
       * shell could not determine (screenshare-audio design §9). Nothing
       * is captured until `callback` runs, so dismissing without choosing
       * leaves the share silent.
       */
      type: "screen_share_audio_source";
      apps: { key: string; name: string }[];
      callback: (key: string) => void;
      onCancel: () => void;
    };
