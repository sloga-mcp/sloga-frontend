import { TRANSLATE_LANGUAGE_CODES } from "@revolt/common";
import {
  type ForumLayout,
  cleanLayoutOverrides,
} from "@revolt/common/lib/forumLayout";
import { googleTranslateAllowed } from "@revolt/common/lib/translation";
import {
  UNICODE_EMOJI_PACKS,
  UnicodeEmojiPacks,
} from "@revolt/markdown/emoji/UnicodeEmoji";
import { type RingStyle, isRingStyle } from "@revolt/rtc/ringStyle";
import { batch } from "solid-js";

import { State } from "..";
import {
  type DmPreviewMode,
  DM_PREVIEW_DEFAULT,
  isDmPreviewMode,
} from "../../client/notificationPreviewPolicy";

import { AbstractStore } from ".";

/**
 * Possible notification permission states
 */
export type NotificationPermissionState =
  | "default"
  | "denied"
  | "allowed"
  | "unsupported";

/**
 * Possible notification permission states
 */
const NotificationPermissionStates: NotificationPermissionState[] = [
  "default",
  "denied",
  "allowed",
  "unsupported",
];

/**
 * How wide the message column is allowed to grow
 */
export type ContentWidth = "full" | "wide" | "comfortable" | "narrow";

/**
 * Widths in pixels, keyed by preset. "full" has no cap.
 */
export const CONTENT_WIDTHS: Record<ContentWidth, number | null> = {
  full: null,
  wide: 1600,
  comfortable: 1200,
  narrow: 900,
};

/**
 * Possible message column widths
 */
const ContentWidths = Object.keys(CONTENT_WIDTHS) as ContentWidth[];

/**
 * Which side the message column sits on once it is narrower than the space
 * available to it
 */
export type ContentAlign = "start" | "center";

/**
 * Possible message column alignments
 */
const ContentAligns: ContentAlign[] = ["start", "center"];

/**
 * A physical side of the window. Physical on purpose — nothing in the app is
 * RTL-mirrored today, and a user's explicit "put it on the right" should
 * never be flipped under them by a locale change.
 */
export type LayoutSide = "left" | "right";

/**
 * Possible sides for the navigation block
 */
const LayoutSides: LayoutSide[] = ["left", "right"];

/**
 * Where the member list sits. "auto" is the pre-designer behaviour: shares
 * the channel column, unless the ultrawide layout moves it out.
 */
export type MembersSide = "auto" | LayoutSide;

/**
 * Possible member list placements
 */
const MembersSides: MembersSide[] = ["auto", "left", "right"];

/**
 * Where direct and group conversations open. "chat_windows" only takes
 * effect on a desktop shell that supports child windows; elsewhere it reads
 * as "main".
 */
export type DmWindowsMode = "main" | "chat_windows";

/**
 * Possible conversation window modes
 */
const DmWindowsModes: DmWindowsMode[] = ["main", "chat_windows"];

/**
 * Which engine translates unencrypted text. "device" keeps the text on this
 * device; "google" sends it to Google. Encrypted text only ever reaches the
 * on-device engine, whatever this says.
 */
export type TranslationEngine = "device" | "google";

/**
 * Possible translation engines
 */
const TranslationEngines: TranslationEngine[] = ["device", "google"];

/**
 * The engine a device starts with. Google where the build may use it, so
 * translation keeps working for everyone who had it before the choice
 * existed; the on-device engine in a build that has Google switched off. A
 * check that throws counts as "not allowed": the safe answer sends nothing.
 */
function defaultTranslationEngine(): TranslationEngine {
  try {
    return googleTranslateAllowed() === true ? "google" : "device";
  } catch {
    return "device";
  }
}

/**
 * Validate a stored engine. Stored values travel: a blob written by a build
 * with Google on can be read by one with it off, and there "google" must not
 * survive as the choice. "device" is always kept, even on a device with no
 * engine: the settings screen explains that case, and quietly switching the
 * user to Google would send text they asked to keep local.
 */
function cleanTranslationEngine(value: unknown): TranslationEngine {
  if (!TranslationEngines.includes(value as never)) {
    return defaultTranslationEngine();
  }
  if (value === "google" && defaultTranslationEngine() !== "google") {
    return "device";
  }
  return value as TranslationEngine;
}

/**
 * Shape of a conversation id. Override keys are written by the client, so
 * anything else in a stored blob is corruption and is dropped by clean().
 */
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

interface SettingsDefinition {
  /**
   * Whether to enable desktop notifications
   */
  "notifications:desktop": NotificationPermissionState;

  /**
   * Whether to enable push notifications
   */
  "notifications:push": NotificationPermissionState;

  /**
   * How much of a direct or group message a notification reveals. Per-device
   * on purpose (this store does not sync): what is safe to pop up on a work
   * laptop is not what is safe on a personal phone.
   */
  "notifications:dm_preview": DmPreviewMode;

  /**
   * Per-conversation preview overrides (DM or group channel id → mode). A
   * conversation absent from the map follows "notifications:dm_preview".
   */
  "notifications:dm_preview_overrides": Record<string, DmPreviewMode>;

  /**
   * Whether a notification this device builds (the Sloga toast, the OS or
   * browser notification) shows the text of a timed (disappearing) message.
   * Off by default: it says only who wrote. On, it still shows no more than
   * "notifications:dm_preview" and its overrides allow. Push notifications
   * never carry that text either way. Per-device (this store does not sync).
   */
  "notifications:timed_preview": boolean;

  /**
   * Ring for calls on this device. When off, this device does not ring for
   * incoming calls; the user's other devices still do. Per-device on purpose
   * (this store does not sync), so silencing one device never silences
   * another.
   */
  "notifications:ring_calls": boolean;

  /**
   * How an incoming call is shown while the app is on screen: full screen
   * or a banner at the top. Per-device (this store does not sync). A locked
   * phone is full screen whatever this says (see `ringFullScreen`).
   */
  "notifications:ring_style": RingStyle;

  /**
   * Selected unicode emoji
   */
  "appearance:unicode_emoji": UnicodeEmojiPacks;

  // TODO: this should be part of theme
  // "appearance:ligatures": boolean;

  /**
   * Enable season effects
   * TODO: implement
   */
  // "appearance:seasonal": boolean;

  // TODO: this should be part of theme
  // "appearance:transparency": boolean;

  /**
   * Show message send button
   */
  "appearance:show_send_button": boolean;

  /**
   * Whether typing an emoticon like ":D" turns it into an emoji
   */
  "appearance:expand_emoticons": boolean;

  /**
   * Whether to render messages in compact mode
   */
  "appearance:compact_mode": boolean;

  /**
   * Whether to show the time a message was sent next to it
   */
  "appearance:show_timestamps": boolean;

  /**
   * Whether to show the sender name above a message group. Off leaves the
   * avatar (and its hover card) as the only identification.
   */
  "appearance:show_usernames": boolean;

  /**
   * How wide the message column may grow before it stops following the window
   *
   * Deliberately NOT gated on display aspect: a 2560x1440 16:9 window already
   * gives a ~2250px column, which is past a comfortable return sweep. Only the
   * rearrangement below is ultrawide-specific.
   */
  "appearance:content_width": ContentWidth;

  /**
   * Which side the message column sits on once it is capped
   */
  "appearance:content_align": ContentAlign;

  /**
   * Whether to rearrange the layout for very wide displays — currently, moving
   * the member list out of the channel column and into the space to the right
   * of the message column.
   *
   * Unlike the two above, this one only makes sense on an ultrawide, so the
   * control that sets it is disabled elsewhere.
   */
  "appearance:ultrawide_layout": boolean;

  /**
   * Which side of the window the navigation block (server rail + channel
   * list) sits on. The two move together: the floating user bar overlays the
   * pair and has no home if they split.
   *
   * Per-device on purpose (this store does not sync): a phone, a 16:9 laptop
   * and a 32:9 desktop want different arrangements. Ignored at phone widths,
   * where the slide drawer owns the layout.
   */
  "appearance:layout_nav_side": LayoutSide;

  /**
   * Which side of the window the member list sits on. Same side as the
   * navigation block = shares the channel column behind the divider (today's
   * behaviour); opposite side = its own full-height column. "auto" defers to
   * the ultrawide layout, exactly as before this key existed.
   */
  "appearance:layout_members_side": MembersSide;

  /**
   * Play animated name effects; off shows the still version
   */
  "appearance:name_effects": boolean;

  /**
   * Whether conversations open in the main window or in separate chat
   * windows (with a separate friends window). Per-device on purpose (this
   * store does not sync): only a desktop shell can honour it.
   */
  "appearance:dm_windows": DmWindowsMode;

  /**
   * Slim view: a layout that shows chats and calls only. Android and iOS
   * apps only. Per-device on purpose (this store does not sync), so turning
   * it on here never changes another device's layout.
   */
  "appearance:slim_view": boolean;

  /**
   * Indicate new users to Stoat
   * TODO: implement
   */
  // "appearance:show_account_age": boolean;

  /**
   * Whether to include 'copy ID' in context menus
   */
  "advanced:copy_id": boolean;

  /**
   * Which message received sound variant to use (1–5)
   */
  "sounds:message_variant": number;

  /**
   * Which ringtone variant to use (1–10)
   */
  "sounds:ringtone_variant": number;

  /**
   * Which disconnect sound variant to use (1–5)
   */
  "sounds:disconnect_variant": number;

  /**
   * Whether to share detected game activity with others (desktop app)
   */
  "activity:share": boolean;

  /**
   * Whether to automatically translate other people's messages
   */
  "translation:enabled": boolean;

  /**
   * Target language for automatic message translation
   */
  "translation:target": string;

  /**
   * Which engine translates unencrypted messages and captions. Per-device on
   * purpose (this store does not sync): whether an on-device engine exists,
   * and which language packs it has, differs from one device to the next.
   */
  "translation:engine": TranslationEngine;

  /**
   * Whether to show translated live captions during voice/video calls
   */
  "captions:enabled": boolean;

  /**
   * Target language for call captions (Google Translate code)
   */
  "captions:target": string;

  /**
   * My spoken language for outgoing captions (BCP-47); empty = browser default
   */
  "captions:spoken": string;

  /**
   * Whether to also read translated call captions aloud (on-device TTS)
   */
  "captions:speak": boolean;

  /**
   * Spoken language for on-device call transcription (ISO-639-1); empty lets
   * the model detect it
   */
  "transcription:language": string;

  /**
   * Streamer Mode: master toggle
   */
  "streamer:enabled": boolean;

  /**
   * Streamer Mode: automatically activate while a streaming app
   * (OBS, Streamlabs, XSplit, ...) is running (desktop app only)
   */
  "streamer:auto_detect": boolean;

  /**
   * Streamer Mode: hide personal information (e.g. email address)
   */
  "streamer:hide_personal": boolean;

  /**
   * Streamer Mode: hide invite links and codes
   */
  "streamer:hide_invites": boolean;

  /**
   * Streamer Mode: suppress desktop notification popups
   */
  "streamer:disable_notifications": boolean;

  /**
   * Streamer Mode: mute notification and call sounds
   */
  "streamer:disable_sounds": boolean;

  /**
   * Streamer Mode: show the reminder banner above the app while active
   */
  "streamer:show_banner": boolean;

  /**
   * Entrance sound for every server: soundboard sound id triggered when you
   * join a server voice channel. "" = none.
   */
  "soundboard:entrance": string;

  /**
   * Per-server entrance-sound overrides (server id → sound id). A server
   * present with "" plays nothing there even when a global sound is set.
   */
  "soundboard:entrance_servers": Record<string, string>;

  /**
   * Per-forum layout overrides (forum channel id → the layout this reader
   * chose). A forum absent from the map follows the forum's moderator-set
   * default, then "Modern". Per-device on purpose (this store does not sync).
   */
  "forum:layout": Record<string, ForumLayout>;
}

/**
 * Map actual type to JavaScript type OR function to clean the value.
 */
type ValueType<T extends keyof SettingsDefinition> =
  SettingsDefinition[T] extends boolean
    ? "boolean"
    : SettingsDefinition[T] extends number
      ? "number"
      : SettingsDefinition[T] extends string
        ? "string"
        : (
            v: Partial<SettingsDefinition[T]>,
          ) => SettingsDefinition[T] | undefined;

/**
 * Expected types of settings keys, enforce some sort of validation is present for all keys.
 * If we cannot validate the value as a primitive, clean it up using a function.
 */
const EXPECTED_TYPES: { [K in keyof SettingsDefinition]: ValueType<K> } = {
  "notifications:desktop": "string",
  "notifications:push": "string",
  "notifications:dm_preview": "string",
  // Drops entries with a malformed channel id or an unknown mode, so a
  // corrupt or future-version value falls back to the global mode.
  "notifications:dm_preview_overrides": (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const out: Record<string, DmPreviewMode> = {};
    for (const [channel, mode] of Object.entries(value)) {
      if (ULID_RE.test(channel) && isDmPreviewMode(mode)) out[channel] = mode;
    }
    return out;
  },
  "notifications:timed_preview": "boolean",
  "notifications:ring_calls": "boolean",
  "notifications:ring_style": "string",
  "appearance:unicode_emoji": "string",
  "appearance:show_send_button": "boolean",
  "appearance:expand_emoticons": "boolean",
  "appearance:compact_mode": "boolean",
  "appearance:show_timestamps": "boolean",
  "appearance:show_usernames": "boolean",
  "appearance:content_width": "string",
  "appearance:content_align": "string",
  "appearance:ultrawide_layout": "boolean",
  "appearance:layout_nav_side": "string",
  "appearance:layout_members_side": "string",
  "appearance:name_effects": "boolean",
  "appearance:dm_windows": "string",
  "appearance:slim_view": "boolean",
  "advanced:copy_id": "boolean",
  "sounds:message_variant": "number",
  "sounds:ringtone_variant": "number",
  "sounds:disconnect_variant": "number",
  "activity:share": "boolean",
  "translation:enabled": "boolean",
  "translation:target": "string",
  "translation:engine": "string",
  "captions:enabled": "boolean",
  "captions:target": "string",
  "captions:spoken": "string",
  "captions:speak": "boolean",
  "transcription:language": "string",
  "streamer:enabled": "boolean",
  "streamer:auto_detect": "boolean",
  "streamer:hide_personal": "boolean",
  "streamer:hide_invites": "boolean",
  "streamer:disable_notifications": "boolean",
  "streamer:disable_sounds": "boolean",
  "streamer:show_banner": "boolean",
  "soundboard:entrance": "string",
  "soundboard:entrance_servers": (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const out: Record<string, string> = {};
    for (const [server, sound] of Object.entries(value)) {
      if (typeof sound === "string") out[server] = sound;
    }
    return out;
  },
  // Drops any entry whose value is not a known layout, so a corrupt or
  // future-version value falls back to the forum default instead of
  // rendering nothing.
  "forum:layout": (value) => cleanLayoutOverrides(value),
};

/**
 * In reality, this is a partial so we map it accordingly here.
 */
export type TypeSettings = Partial<SettingsDefinition>;

/**
 * Default values for settings, if applicable.
 */
const DEFAULT_VALUES: TypeSettings = {
  // Also in default() below: that one is the baseline clean() builds on, while
  // this one is what getValue() falls back to for a key a stored settings blob
  // has never heard of — which is every existing user, for a new key.
  "notifications:dm_preview": DM_PREVIEW_DEFAULT,
  "notifications:dm_preview_overrides": {},
  // Off: a timed message's text stays out of notifications until the user
  // turns it on (owner decision 3).
  "notifications:timed_preview": false,
  // On, so shipping the switch stops nobody's device from ringing.
  "notifications:ring_calls": true,
  // What the app did before the setting existed, so shipping it changes
  // nobody's ring.
  "notifications:ring_style": "auto",
  "appearance:expand_emoticons": true,
  "appearance:show_timestamps": true,
  "appearance:show_usernames": true,
  // "full" so that shipping this reflows precisely nobody. The wider default a
  // 21:9 owner actually wants is written into this key by the ultrawide toggle
  // when they switch it on, not baked in here.
  "appearance:content_width": "full",
  "appearance:content_align": "start",
  "appearance:ultrawide_layout": false,
  // Today's arrangement, so shipping the designer reflows nobody.
  "appearance:layout_nav_side": "left",
  "appearance:layout_members_side": "auto",
  "appearance:name_effects": true,
  // Today's behaviour, so shipping chat windows moves nobody's conversations.
  "appearance:dm_windows": "main",
  // Off, so shipping Slim view changes nobody's layout.
  "appearance:slim_view": false,
  "sounds:message_variant": 4,
  "sounds:ringtone_variant": 8,
  "sounds:disconnect_variant": 3,
  "activity:share": true,
  "translation:enabled": false,
  "translation:target": "en",
  // Google where this build may use it, so shipping the choice changes
  // nobody's translations; the on-device engine otherwise.
  "translation:engine": defaultTranslationEngine(),
  "captions:enabled": false,
  "captions:target": "en",
  "captions:spoken": "",
  "captions:speak": false,
  "transcription:language": "",
  "streamer:enabled": false,
  "streamer:auto_detect": true,
  "streamer:hide_personal": true,
  "streamer:hide_invites": true,
  "streamer:disable_notifications": true,
  "streamer:disable_sounds": true,
  "streamer:show_banner": true,
  "soundboard:entrance": "",
  "soundboard:entrance_servers": {},
  "forum:layout": {},
};

/**
 * Settings store
 */
export class Settings extends AbstractStore<"settings", TypeSettings> {
  /**
   * Construct store
   * @param state State
   */
  constructor(state: State) {
    super(state, "settings");
  }

  /**
   * Hydrate external context
   */
  hydrate(): void {
    /** nothing needs to be done */
  }

  /**
   * Generate default values
   */
  default(): TypeSettings {
    return {
      "notifications:desktop": "default",
      "notifications:push": "default",
      // Mirrored in DEFAULT_VALUES — see the note there.
      "notifications:dm_preview": DM_PREVIEW_DEFAULT,
      "notifications:dm_preview_overrides": {},
      // Off, and a stored value that is not a boolean falls back to this.
      // Mirrored in DEFAULT_VALUES — see the note there.
      "notifications:timed_preview": false,
      // On: every device rang before the switch existed, and a stored value
      // that is not a boolean falls back to this. Mirrored in DEFAULT_VALUES;
      // see the note there.
      "notifications:ring_calls": true,
      // Mirrored in DEFAULT_VALUES — see the note there.
      "notifications:ring_style": "auto",
      "appearance:unicode_emoji": "fluent-3d",
      "appearance:show_send_button": true,
      // On: the expansion shipped before the toggle did, so off would be a
      // behaviour change. Mirrored in DEFAULT_VALUES — see the note there.
      "appearance:expand_emoticons": true,
      "appearance:compact_mode": false,
      // On: messages have always carried a timestamp in their header, so off
      // would be a behaviour change. Mirrored in DEFAULT_VALUES — see the note
      // there; a key in only one of the two reads undefined for every existing
      // user, whose stored blob predates it.
      "appearance:show_timestamps": true,
      "appearance:show_usernames": true,
      // Mirrored in DEFAULT_VALUES — see the note there.
      "appearance:content_width": "full",
      "appearance:content_align": "start",
      "appearance:ultrawide_layout": false,
      // Mirrored in DEFAULT_VALUES — see the note there.
      "appearance:layout_nav_side": "left",
      "appearance:layout_members_side": "auto",
      // Mirrored in DEFAULT_VALUES — see the note there.
      "appearance:name_effects": true,
      // Mirrored in DEFAULT_VALUES — see the note there.
      "appearance:dm_windows": "main",
      // Mirrored in DEFAULT_VALUES — see the note there.
      "appearance:slim_view": false,
      "advanced:copy_id": false,
      "sounds:message_variant": 4,
      "sounds:ringtone_variant": 8,
      "sounds:disconnect_variant": 3,
      "translation:enabled": false,
      "translation:target": "en",
      // Mirrored in DEFAULT_VALUES — see the note there.
      "translation:engine": defaultTranslationEngine(),
      "captions:enabled": false,
      "captions:target": "en",
      "captions:spoken": "",
      "captions:speak": false,
      "transcription:language": "",
      "streamer:enabled": false,
      "streamer:auto_detect": true,
      "streamer:hide_personal": true,
      "streamer:hide_invites": true,
      "streamer:disable_notifications": true,
      "streamer:disable_sounds": true,
      "streamer:show_banner": true,
      "soundboard:entrance": "",
      "soundboard:entrance_servers": {},
      // Mirrored in DEFAULT_VALUES — see the note there.
      "forum:layout": {},
    };
  }

  /**
   * Validate the given data to see if it is compliant and return a compliant object
   */
  clean(input: Partial<TypeSettings>): TypeSettings {
    const settings: TypeSettings = this.default();

    for (const key of Object.keys(input) as (keyof TypeSettings)[]) {
      const expectedType = EXPECTED_TYPES[key];

      if (typeof expectedType === "function") {
        const cleanedValue = (expectedType as (value: unknown) => unknown)(
          input[key],
        );
        if (cleanedValue) {
          settings[key] = cleanedValue as never;
        }
      } else if (key === "appearance:unicode_emoji") {
        if (UNICODE_EMOJI_PACKS.includes(input[key] as never)) {
          settings[key] = input[key];
        }
      } else if (key === "notifications:desktop") {
        if (NotificationPermissionStates.includes(input[key] as never)) {
          settings[key] = input[key];
        }
      } else if (key === "notifications:push") {
        if (NotificationPermissionStates.includes(input[key] as never)) {
          settings[key] = input[key];
        }
      } else if (key === "notifications:dm_preview") {
        // An unknown mode must fall back to the default rather than reach
        // decidePreview, which has no branch for it.
        if (isDmPreviewMode(input[key])) {
          settings[key] = input[key];
        }
      } else if (key === "appearance:content_width") {
        // "string" in EXPECTED_TYPES would let any string through and land an
        // unknown preset in the width lookup, so validate against the presets.
        if (ContentWidths.includes(input[key] as never)) {
          settings[key] = input[key];
        }
      } else if (key === "appearance:content_align") {
        if (ContentAligns.includes(input[key] as never)) {
          settings[key] = input[key];
        }
      } else if (key === "appearance:layout_nav_side") {
        // A corrupt side must fall back to the default, not render nothing.
        if (LayoutSides.includes(input[key] as never)) {
          settings[key] = input[key];
        }
      } else if (key === "appearance:layout_members_side") {
        if (MembersSides.includes(input[key] as never)) {
          settings[key] = input[key];
        }
      } else if (key === "notifications:ring_style") {
        // An unknown value is dropped, so the default stands.
        if (isRingStyle(input[key])) {
          settings[key] = input[key];
        }
      } else if (key === "appearance:dm_windows") {
        // "string" alone would let an unknown mode through, which every
        // consumer would have to treat as "main" on its own.
        if (DmWindowsModes.includes(input[key] as never)) {
          settings[key] = input[key];
        }
      } else if (key === "translation:engine") {
        // "string" alone would let an unknown engine through, and would keep
        // "google" in a build that must never send text there.
        settings[key] = cleanTranslationEngine(input[key]);
      } else if (key === "translation:target" || key === "captions:target") {
        if (TRANSLATE_LANGUAGE_CODES.includes(input[key] as string)) {
          settings[key] = input[key];
        }
      } else if (typeof input[key] === expectedType) {
        settings[key] = input[key] as never;
      }
    }

    return settings;
  }

  /**
   * Set a settings key
   * @param key Colon-divided key
   * @param value Value
   */
  setValue<T extends keyof TypeSettings>(key: T, value: TypeSettings[T]) {
    this.set(key, value);
  }

  /**
   * Get a settings key
   * @param key Colon-divided key
   * @returns Value at key or default value
   */
  getValue<T extends keyof TypeSettings>(key: T) {
    return this.get()[key] ?? DEFAULT_VALUES[key];
  }

  /**
   * Get the permission state for desktop notifications
   */
  get desktopNotificationsState(): NotificationPermissionState {
    return this.getValue("notifications:desktop") ?? "default";
  }

  /**
   * Get the permission state for push notifications
   */
  get pushNotificationsState(): NotificationPermissionState {
    return this.getValue("notifications:push") ?? "default";
  }

  /**
   * Set the permission state for desktop notifications. If deskop notifications are ever set to `unsupported` this function will noop.
   */
  set desktopNotificationsState(newState: NotificationPermissionState) {
    if (this.desktopNotificationsState !== "unsupported") {
      this.setValue("notifications:desktop", newState);
    }
  }

  /**
   * Set the permission state for push notifications. If newState is `unsupported` this function will noop.
   */
  set pushNotificationsState(newState: NotificationPermissionState) {
    if (newState !== "unsupported") {
      this.setValue("notifications:push", newState);
    }
  }

  /**
   * Reset the notifications state for both desktop and push notifications.
   * @param newState The state to set both notification states to. Defaults to "default"
   */
  resetNotificationsState(newState?: "default" | "denied") {
    batch(() => {
      // Use setValue here instead of the setter as we want to bypass the unsupported block.
      this.setValue("notifications:desktop", newState ?? "default");
      this.pushNotificationsState = newState ?? "default";
    });
  }
}
