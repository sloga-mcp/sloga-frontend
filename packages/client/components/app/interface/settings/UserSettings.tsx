import { Show, createEffect, createResource } from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";
import { Server } from "stoat.js";
import { css } from "styled-system/css";

import {
  allowsDonationLinks,
  nativeE2EEAvailable,
  useClient,
} from "@revolt/client";
import { isGuestUser } from "@revolt/client/guestPolicy";
import { guestSettingsPageAllowed } from "@revolt/client/guestRoutePolicy";
import { fetchStreamingFlags } from "@revolt/client/streamConnections";
import { useSlimMode } from "@revolt/client/useSlimMode";
import { CONFIGURATION, tauriInvoke } from "@revolt/common";
import { useUser } from "@revolt/markdown/users";
import { useModals } from "@revolt/modal";
import { fetchAllChangelogs } from "@revolt/modal/modals/Changelog";
import { overlayShellAvailable } from "@revolt/rtc/overlay/shell";
import { useState } from "@revolt/state";
import { streamerModeActive } from "@revolt/state/streamer";
import {
  ColouredText,
  Column,
  OverflowingText,
  SupportSlogaIcon,
  Text,
  iconSize,
} from "@revolt/ui";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

import MdAccountCircle from "@material-design-icons/svg/outlined/account_circle.svg?component-solid";
import MdCampaign from "@material-design-icons/svg/outlined/campaign.svg?component-solid";
import MdGavel from "@material-design-icons/svg/outlined/gavel.svg?component-solid";
import MdHideImage from "@material-design-icons/svg/outlined/hide_image.svg?component-solid";
import MdLanguage from "@material-design-icons/svg/outlined/language.svg?component-solid";
import MdLogout from "@material-design-icons/svg/outlined/logout.svg?component-solid";
import MdMic from "@material-design-icons/svg/outlined/mic.svg?component-solid";
import MdNotifications from "@material-design-icons/svg/outlined/notifications.svg?component-solid";
import MdPalette from "@material-design-icons/svg/outlined/palette.svg?component-solid";
import MdPolicy from "@material-design-icons/svg/outlined/policy.svg?component-solid";
import MdRateReview from "@material-design-icons/svg/outlined/rate_review.svg?component-solid";
import MdScience from "@material-design-icons/svg/outlined/science.svg?component-solid";
import MdSecurity from "@material-design-icons/svg/outlined/security.svg?component-solid";
import MdSmartToy from "@material-design-icons/svg/outlined/smart_toy.svg?component-solid";
import MdVerifiedUser from "@material-design-icons/svg/outlined/verified_user.svg?component-solid";
import MdWorkspacePremium from "@material-design-icons/svg/outlined/workspace_premium.svg?component-solid";

import pkg from "../../../../../../package.json";

import { SettingsConfiguration, SettingsList } from ".";
import {
  SidebarButton,
  SidebarButtonContent,
  SidebarButtonTitle,
} from "./_layout/SidebarButton";
import { useSettingsNavigation } from "./Settings";
import { AccountCard, BackCard } from "./user/_AccountCard";
import { MyAccount } from "./user/Account";
import AdvancedSettings from "./user/Advanced";
import { AppearanceMenu } from "./user/appearance";
import { MyBots, ViewBot } from "./user/bots";
import { CipherSettings } from "./user/CipherSettings";
import { ConnectionsSettings } from "./user/Connections";
import { EncryptionSettings } from "./user/Encryption";
import { Feedback } from "./user/Feedback";
import { KeybindsSettings } from "./user/Keybinds";
import { LanguageSettings } from "./user/Language";
import Native from "./user/Native";
import Notifications from "./user/notifications/Notifications";
import { PrivacySettings } from "./user/Privacy";
import { EditProfile } from "./user/profile";
import { ProtSettings } from "./user/ProtSettings";
import { parseProtFeature } from "./user/protWallet";
import { Referrals } from "./user/Referrals";
import { RemoteControlSettings } from "./user/RemoteControl";
import { userSettingsSearchIndex } from "./user/searchIndex";
import { Sessions } from "./user/Sessions";
import { StreamerModeSettings } from "./user/StreamerMode";
import { EditSubscription } from "./user/subscriptions";
import { Supporter } from "./user/Supporter";
import { OverlaySettingsPage } from "./user/voice/OverlaySettings";
import { VideoSettings } from "./user/voice/VideoSettings";
import { VoiceSettings } from "./user/voice/VoiceSettings";

/** The page a guest gets when the one asked for is not open to guests. */
const GUEST_FALLBACK_PAGE = "appearance";

/**
 * The `hidden` an entry or section was written with: a plain value or a
 * getter. Read again on every call, so a getter stays live.
 */
function writtenHidden(target: { hidden?: boolean }): () => boolean {
  const own = Object.getOwnPropertyDescriptor(target, "hidden");
  return () => !!(own?.get ? own.get.call(target) : own?.value);
}

/**
 * Hide every entry a guest does not keep, and every section left with
 * nothing in it. Each `hidden` is replaced by a getter that also asks the one
 * it was written with, so the other rules still apply and the sidebar follows
 * `guest()` while settings is open. An entry added later is hidden from
 * guests until guestRoutePolicy.ts lists its id.
 */
function hideFromGuests(
  guest: () => boolean,
  list: SettingsList<{ server: Server }>,
): SettingsList<{ server: Server }> {
  for (const category of list.entries) {
    for (const entry of category.entries) {
      const written = writtenHidden(entry);
      Object.defineProperty(entry, "hidden", {
        configurable: true,
        enumerable: true,
        get: () =>
          (guest() && !guestSettingsPageAllowed(entry.id ?? "")) || written(),
      });
    }

    const written = writtenHidden(category);
    Object.defineProperty(category, "hidden", {
      configurable: true,
      enumerable: true,
      get: () =>
        written() ||
        (guest() && category.entries.every((entry) => entry.hidden)),
    });
  }

  return list;
}

const Config: SettingsConfiguration<{ server: Server }> = {
  searchIndex: userSettingsSearchIndex,

  /**
   * Page titles
   * @param key
   */
  title(ctx, key) {
    if (key.startsWith("bots/")) {
      const user = useUser(key.substring(5));
      return user()!.username;
    }

    return ctx.entries
      .flatMap((category) => category.entries)
      .find((entry) => entry.id === key)?.title as string;
  },

  /**
   * Render the current client settings page
   */
  // we take care of the reactivity ourselves (solid/reactivity needs no
  // directive here: with the context argument, the rule no longer reads
  // this function as a component)
  /* eslint-disable solid/components-return-once */
  render(props, context) {
    const id = props.page();
    const client = useClient();

    // A guest only gets the pages guestRoutePolicy.ts lists, however the id
    // got here (a link into settings, a button on another page). Checked
    // before anything is looked up by id. The effect in list() then moves the
    // guest on to a page they keep.
    if (isGuestUser(client().user) && !guestSettingsPageAllowed(id ?? "")) {
      return null;
    }

    if (id?.startsWith("bots/")) {
      const bot = client().bots.get(id.substring("bots/".length))!;
      return <ViewBot bot={bot!} />;
    }

    switch (id) {
      case "account":
        return <MyAccount />;
      case "appearance":
        return <AppearanceMenu />;
      case "advanced":
        return <AdvancedSettings />;
      case "profile":
        return <EditProfile />;
      case "referrals":
        return <Referrals />;
      case "supporter":
        return allowsDonationLinks() ? <Supporter /> : null;
      case "cipher":
        // The context carries the preselected tier and the checkout return
        return allowsDonationLinks() ? (
          <CipherSettings context={context} />
        ) : null;
      case "prot":
        // Not behind allowsDonationLinks(): balance and history show in
        // every build, and the page gates buying itself. The context carries
        // the checkout return.
        return <ProtSettings context={context} />;
      case "sessions":
        return <Sessions />;
      case "security":
        return <EncryptionSettings />;
      case "privacy":
        return <PrivacySettings />;
      case "remote_control":
        return <RemoteControlSettings />;
      case "bots":
        return <MyBots />;
      case "language":
        return <LanguageSettings />;
      case "feedback":
        return <Feedback />;
      case "subscribe":
        return <EditSubscription />;
      case "native":
        return <Native />;
      case "voice":
        return <VoiceSettings />;
      case "video":
        return <VideoSettings />;
      case "overlay":
        return <OverlaySettingsPage />;
      case "keybinds":
        return <KeybindsSettings />;
      case "notifications":
        // Both shells count as desktop, so neither shows the push toggle:
        // their webviews have no push service to subscribe to, and the toggle
        // could only fail. Electron exposes window.native; the Windows (Tauri)
        // shell only shows up through its command bridge (same as "native").
        return <Notifications isDesktop={!!window.native || !!tauriInvoke()} />;
      case "streamer":
        return <StreamerModeSettings />;
      case "connections":
        return <ConnectionsSettings />;
      default:
        return null;
    }
  },
  /* eslint-enable solid/components-return-once */

  /**
   * Generate list of categories / entries for client settings
   * @returns List
   */
  list(_, onClose) {
    const { pop, openModal } = useModals();
    const client = useClient();
    const state = useState();
    const { page, navigate } = useSettingsNavigation();

    // A temporary guest account keeps only the pages guestRoutePolicy.ts
    // lists. Only ever read inside a getter, an effect or JSX, so the sidebar
    // follows it and the list is not rebuilt.
    const guest = () => isGuestUser(client().user);

    // Settings opened on a page a guest does not keep (a link into settings,
    // a button on another page): go to one they do keep. render() shows
    // nothing for such a page in the meantime.
    createEffect(() => {
      const current = page();
      if (guest() && current && !guestSettingsPageAllowed(current)) {
        navigate(GUEST_FALLBACK_PAGE);
      }
    });

    // Slim view (beta) shows chats only, so some rows below hide while it is
    // on. Called once here, where the other hooks are: the settings shell
    // builds this list inside a memo of its own component. Only ever read
    // inside a `hidden` getter, so the sidebar's <Show> follows the
    // Appearance toggle while settings is open and the list is not rebuilt.
    const slim = useSlimMode();

    // Which streaming platforms this server can link. Connections is a dead
    // page ("not enabled on this server yet") wherever all are off, so the
    // row hides there — unless the account already carries a link, which the
    // page can still show and unlink. Hidden while the flags load too, so a
    // server with linking off never flashes the row.
    const [streamingFlags] = createResource(fetchStreamingFlags);
    const connectionsUnavailable = () =>
      !client().user?.connections?.length &&
      (streamingFlags.state !== "ready" ||
        (!streamingFlags()?.twitch &&
          !streamingFlags()?.youtube &&
          !streamingFlags()?.kick));

    return hideFromGuests(guest, {
      context: null!,
      prepend: (
        <Column gap="s">
          <BackCard onClose={onClose} />
          {/* A guest has no account page to open. The card at the top
              offers a full account instead. */}
          <Show when={guest()} fallback={<AccountCard />}>
            <SidebarButton
              noDrawer
              onClick={() => openModal({ type: "guest_upgrade" })}
            >
              <SidebarButtonTitle>
                <Symbol size={20}>person_add</Symbol>
                <SidebarButtonContent>
                  <OverflowingText>
                    <Trans>Create your account</Trans>
                  </OverflowingText>
                </SidebarButtonContent>
              </SidebarButtonTitle>
            </SidebarButton>
          </Show>
          <div />
        </Column>
      ),
      append: (
        <Column gap="none">
          <Text class="label">
            <span class={css({ userSelect: "none", fontWeight: "bold" })}>
              <Trans>Version:</Trans>
            </span>{" "}
            <span class={css({ userSelect: "all" })}>{pkg.version}</span>
          </Text>
          <Show when={window.native}>
            <Text class="label">
              Sloga for Desktop {window.native.versions.desktop()}
            </Text>
            <Text class="label">
              <span
                class={css({
                  fontSize: "0.8em",
                  lineHeight: "0.8em",
                  opacity: "0.5",
                })}
              >
                {window.native.versions.electron()},{" "}
                {window.native.versions.node()},{" "}
                {window.native.versions.chrome()}
              </span>
            </Text>
          </Show>
        </Column>
      ),
      entries: [
        {
          // Who you are and how you sign in. Ordered from "the account
          // itself" outward: credentials, then what others see, then where
          // you are signed in, then what is linked to it.
          title: <Trans>Account</Trans>,
          entries: [
            // Username, email, password, 2FA, delete. This used to be a hidden
            // stub reachable only through the header card, while the Profile
            // page told people to "go to account settings" — a page that had
            // no row in a section called Account.
            {
              id: "account",
              icon: <Symbol size={20}>manage_accounts</Symbol>,
              title: <Trans>Account Info</Trans>,
            },
            {
              id: "profile",
              icon: <MdAccountCircle {...iconSize(20)} />,
              title: <Trans>Profile</Trans>,
            },
            {
              id: "referrals",
              icon: <Symbol size={20}>group_add</Symbol>,
              title: <Trans>Referrals</Trans>,
              get hidden() {
                return slim();
              },
            },
            {
              id: "supporter",
              icon: <Symbol size={20}>volunteer_activism</Symbol>,
              title: <Trans>Supporter</Trans>,
              // A getter: on Android the distribution channel resolves after
              // this list is built, and the sidebar's <Show> has to see it.
              get hidden() {
                return !allowsDonationLinks();
              },
            },
            {
              // Buying and upgrading a Cipher membership goes through Stripe
              // checkout, a payment link-out that Play and the App Store do
              // not allow, so it hides with the Supporter row (a getter for
              // the same reason).
              id: "cipher",
              icon: <Symbol size={20}>encrypted</Symbol>,
              title: <Trans>Cipher</Trans>,
              get hidden() {
                return slim() || !allowsDonationLinks();
              },
            },
            {
              // Listed in every build (store builds show balance and history
              // only); hidden while the server does not advertise Prot. A
              // getter, so the row tracks the configuration. The cast: the
              // upstream config type has no `prot` feature.
              id: "prot",
              icon: <Symbol size={20}>toll</Symbol>,
              title: <Trans>Prot</Trans>,
              get hidden() {
                return (
                  slim() ||
                  !parseProtFeature(
                    (
                      client().configuration?.features as
                        | { prot?: unknown }
                        | undefined
                    )?.prot,
                  ).enabled
                );
              },
            },
            {
              id: "sessions",
              icon: <MdVerifiedUser {...iconSize(20)} />,
              title: <Trans>Sessions</Trans>,
            },
            {
              id: "connections",
              icon: <Symbol size={20}>link</Symbol>,
              title: <Trans>Connections</Trans>,
              // A getter, so the sidebar's <Show> tracks the flag fetch and
              // the row appears once the server says linking is on.
              get hidden() {
                return slim() || connectionsUnavailable();
              },
            },
          ],
        },
        {
          // Who can see and do what. Everything here is an audience or a
          // consent decision — none of it changes what your profile says or
          // how the app looks.
          title: <Trans>Privacy & Safety</Trans>,
          entries: [
            {
              id: "privacy",
              icon: <Symbol size={20}>shield_person</Symbol>,
              title: <Trans>Privacy</Trans>,
            },
            {
              // Sidebar id stays `security` (deep links); the page is the
              // E2EE toggles + recovery backup and nothing else now.
              id: "security",
              icon: <MdSecurity {...iconSize(20)} />,
              title: <Trans>Encryption</Trans>,
              // Only meaningful where the native E2EE layer exists: the
              // desktop shells, and the Capacitor app on Android and on iOS
              // (iOS only when the native E2ee plugin is present; see
              // nativeE2EEAvailable). The web build has no key material.
              hidden: !nativeE2EEAvailable(),
            },
            {
              // Remembered people + Express Connect. Gated on the release flag
              // and the Tauri command bridge — the same two things
              // `rc.supported()` checks first — NOT on E2EE, which is where
              // this list used to live and why it vanished on any shell
              // without native key material.
              id: "remote_control",
              icon: <Symbol size={20}>arrow_selector_tool</Symbol>,
              title: <Trans>Remote Control</Trans>,
              hidden: !CONFIGURATION.ENABLE_REMOTE_CONTROL || !tauriInvoke(),
            },
            // Streamer Mode hides personal details, invites and notifications
            // while live — a privacy feature that only sat under App Settings
            // because Discord's does.
            {
              id: "streamer",
              icon: <Symbol size={20}>videocam</Symbol>,
              title: <Trans>Streamer Mode</Trans>,
              // Kept in Slim view while Streamer Mode is on (set by hand or
              // by a detected streaming app), so there is still a way to its
              // page to turn it off.
              get hidden() {
                return slim() && !streamerModeActive(state.settings);
              },
            },
          ],
        },
        {
          title: <Trans>Subscriptions</Trans>,
          hidden: true,
          entries: [
            {
              id: "subscribe",
              icon: <MdWorkspacePremium {...iconSize(20)} />,
              title: "[premium]",
            },
          ],
        },
        {
          title: <Trans>App Settings</Trans>,
          entries: [
            // {
            //   id: "audio",
            //   icon: <MdSpeaker {...iconSize(20)} />,
            //   title: t("app.settings.pages.audio.title"),
            //   hidden:
            //     !getController("state").experiments.isEnabled("voice_chat"),
            // },
            // Ordered by how often they actually get opened — Appearance and
            // Notifications are changed far more than anything below them.
            {
              id: "appearance",
              icon: <MdPalette {...iconSize(20)} />,
              title: <Trans>Appearance</Trans>,
            },
            // {
            //   id: "accessibility",
            //   icon: <MdAccessibility {...iconSize(20)} />,
            //   title: t("app.settings.pages.accessibility.title"),
            // },
            // {
            //   id: "plugins",
            //   icon: <MdExtension {...iconSize(20)} />,
            //   title: t("app.settings.pages.plugins.title"),
            //   hidden: !getController("state").experiments.isEnabled("plugins"),
            // },
            {
              id: "notifications",
              icon: <MdNotifications {...iconSize(20)} />,
              title: <Trans>Notifications</Trans>,
            },
            // Voice and Video are separate pages: the combined one had grown
            // to a dozen sections (devices, tests, processing, mic mode, PTT,
            // camera, filters, backgrounds, screen share, overlay) and the
            // camera controls sat below a long scroll of microphone ones.
            {
              id: "voice",
              icon: <MdMic {...iconSize(20)} />,
              title: <Trans>Voice</Trans>,
            },
            {
              id: "video",
              icon: <Symbol size={20}>camera_video</Symbol>,
              title: <Trans>Video</Trans>,
              hidden: !CONFIGURATION.ENABLE_VIDEO,
            },
            {
              // Desktop shells only — the same probe the page itself uses,
              // so no shell ever sees a row that opens an empty page.
              id: "overlay",
              icon: <Symbol size={20}>picture_in_picture</Symbol>,
              title: <Trans>Game Overlay</Trans>,
              get hidden() {
                return slim() || !overlayShellAvailable();
              },
            },
            // Not hidden on any platform, unlike Overlay above: the in-app
            // binds work everywhere, and the page reports what the native
            // probe found.
            {
              id: "keybinds",
              icon: <Symbol size={20}>keyboard</Symbol>,
              title: <Trans>Keybinds</Trans>,
              get hidden() {
                return slim();
              },
            },
            {
              id: "language",
              icon: <MdLanguage {...iconSize(20)} />,
              title: <Trans>Language</Trans>,
            },
            {
              id: "native",
              // Electron exposes window.native; the Windows (Tauri) shell
              // is detected by its command bridge instead.
              hidden: !window.native && !tauriInvoke(),
              icon: <Symbol size={20}>desktop_windows</Symbol>,
              title: <Trans>Desktop</Trans>,
            },
            // {
            //   id: "experiments",
            //   icon: <MdScience {...iconSize(20)} />,
            //   title: <Trans>Experiments</Trans>,
            // },
          ],
        },
        {
          // Bots belong to the account that made them, but they are not a
          // setting about the account — they are things you build. Their own
          // section keeps the Account list to identity and sign-in.
          title: <Trans>Developer</Trans>,
          entries: [
            {
              id: "bots",
              icon: <MdSmartToy {...iconSize(20)} />,
              title: <Trans>My Bots</Trans>,
              get hidden() {
                return slim();
              },
            },
            // Copy-ID and admin-panel context-menu shortcuts: developer /
            // staff tooling, not app preferences.
            {
              id: "advanced",
              icon: <MdScience {...iconSize(20)} />,
              title: <Trans>Advanced</Trans>,
            },
          ],
        },
        {
          // Nothing here is a setting — support, patch notes, feedback and the
          // policies — which is why it sits below the settings instead of in
          // the middle of them.
          title: <Trans>About</Trans>,
          entries: [
            {
              id: "donate",
              // Hands out the supporter code, then opens Ko-fi to donate. The
              // perks live on the Account section's Supporter page.
              // Google Play treats linking out to donations as a payments-policy
              // gray area and Sloga is not a registered nonprofit, and the App
              // Store only allows in-app purchase, so this is hidden in Play and
              // App Store builds — web, desktop and the sloga.gg APK all still
              // show it. A getter, since the Android channel resolves late.
              get hidden() {
                return !allowsDonationLinks();
              },
              // Brand orange, matching the Home screen Ko-fi button and the
              // sloga.gg header — this entry is meant to stand out.
              icon: <SupportSlogaIcon size={20} />,
              title: (
                <ColouredText colour="#FF8A00">
                  <Trans>Support Sloga</Trans>
                </ColouredText>
              ),
              onClick() {
                openModal({ type: "support_sloga" });
              },
            },
            {
              id: "changelog",
              icon: <MdCampaign {...iconSize(20)} />,
              title: <Trans>Patch Notes</Trans>,
              async onClick() {
                const changelogs = await fetchAllChangelogs();
                if (changelogs.length) {
                  openModal({ type: "changelog_history", changelogs });
                }
              },
            },
            {
              id: "feedback",
              icon: <MdRateReview {...iconSize(20)} />,
              title: <Trans>Feedback</Trans>,
              // The page's one action opens the Lounge server
              get hidden() {
                return slim();
              },
            },
            // Reachable copies of the policies a user accepted at registration.
            // Play expects them findable in-app, not only on the website.
            {
              id: "terms",
              icon: <MdGavel {...iconSize(20)} />,
              title: <Trans>Terms of Service</Trans>,
              href: "https://sloga.gg/legal/terms.html",
            },
            {
              // Not `privacy` — that id is the Privacy settings page, and the
              // sidebar highlights by id.
              id: "privacy_policy",
              icon: <MdPolicy {...iconSize(20)} />,
              title: <Trans>Privacy Policy</Trans>,
              href: "https://sloga.gg/legal/privacy.html",
            },
            {
              // Take It Down Act requests: how to ask for an intimate image
              // to be removed, with or without an account
              id: "take_it_down",
              icon: <MdHideImage {...iconSize(20)} />,
              title: <Trans>Remove intimate images</Trans>,
              href: "https://sloga.gg/legal/take-it-down.html",
            },
          ],
        },
        {
          entries: [
            {
              id: "logout",
              icon: (
                <MdLogout {...iconSize(20)} fill="var(--md-sys-color-error)" />
              ),
              title: (
                <ColouredText colour="var(--md-sys-color-error)">
                  <Trans>Sign out</Trans>
                </ColouredText>
              ),
              onClick() {
                // Close settings first, then confirm — the same dialog the
                // user menu's Sign out opens, so neither route signs you out
                // on a single click.
                pop();
                openModal({ type: "sign_out" });
              },
            },
          ],
        },
      ],
    });
  },
};

export default Config;
