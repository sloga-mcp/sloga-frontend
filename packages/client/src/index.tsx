/**
 * Configure contexts and render App
 */
import "./polyfills";
import "./sentry";

import {
  JSX,
  Show,
  createEffect,
  createRoot,
  on,
  onMount,
  untrack,
} from "solid-js";
import { render } from "solid-js/web";

import { useLingui } from "@lingui-solid/solid/macro";

import {
  Navigate,
  Route,
  Router,
  useLocation,
  useParams,
} from "@solidjs/router";
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query";
import "material-symbols";
import "mdui/mdui.css";
import { DiscoverableServer, PublicBot, PublicChannelInvite } from "stoat.js";

import { MainTitleBar } from "@revolt/app/interface/desktop/MainTitleBar";
import FlowCheck from "@revolt/auth/src/flows/FlowCheck";
import FlowConfirmReset from "@revolt/auth/src/flows/FlowConfirmReset";
import FlowCreate from "@revolt/auth/src/flows/FlowCreate";
import FlowCreatePasskey from "@revolt/auth/src/flows/FlowCreatePasskey";
import FlowDeleteAccount from "@revolt/auth/src/flows/FlowDelete";
import FlowHome from "@revolt/auth/src/flows/FlowHome";
import FlowLogin from "@revolt/auth/src/flows/FlowLogin";
import FlowOAuthCallback from "@revolt/auth/src/flows/FlowOAuthCallback";
import FlowPasskeyLost from "@revolt/auth/src/flows/FlowPasskeyLost";
import FlowPasskeyRecover from "@revolt/auth/src/flows/FlowPasskeyRecover";
import FlowResend from "@revolt/auth/src/flows/FlowResend";
import FlowReset from "@revolt/auth/src/flows/FlowReset";
import FlowVerify from "@revolt/auth/src/flows/FlowVerify";
import {
  ClientContext,
  SoundContext,
  allowsDonationLinks,
  distributionChannel,
  useClient,
  useClientLifecycle,
} from "@revolt/client";
import { AndroidBackWorker } from "@revolt/client/AndroidBackWorker";
import { DeepLinkWorker } from "@revolt/client/DeepLinkWorker";
import { AppLockGate } from "@revolt/client/AppLockGate";
import { State } from "@revolt/client/Controller";
import { initAppLock } from "@revolt/client/appLock";
import { IS_OVERLAY_WINDOW, IS_POPOUT_WINDOW } from "@revolt/client/popout";
import { SLIM_ROOT, slimRedirectFor } from "@revolt/client/slimRoutePolicy";
import { completeStreamLink } from "@revolt/client/streamConnections";
import { useSlimMode } from "@revolt/client/useSlimMode";
import { DeviceContext } from "@revolt/common";
import { normalizeReferralCode } from "@revolt/common/lib/referralCode";
import { I18nProvider } from "@revolt/i18n";
import { KeybindContext } from "@revolt/keybinds";
import { ModalContext, ModalRenderer, useModals } from "@revolt/modal";
import { VoiceContext } from "@revolt/rtc";
import { StateContext, SyncWorker, useState } from "@revolt/state";
import { TranslationWorker } from "@revolt/state/TranslationWorker";
import {
  ContextMenuGuard,
  FileDropGuard,
  FloatingManager,
  LoadLayout,
  LoadTheme,
  SnackbarController,
  SnackbarProvider,
  useSnackbar,
} from "@revolt/ui";

/* @refresh reload */
import "@revolt/ui/styles";

import { AndroidNag } from "./AndroidNag";
import AuthPage from "./Auth";
import Interface from "./Interface";
import "./index.css";
import { DevelopmentPage } from "./interface/Development";
import { Discover } from "./interface/Discover";
import { FoundingStreamers } from "./interface/FoundingStreamers";
import { Friends } from "./interface/Friends";
import { FriendsPopout } from "./interface/FriendsPopout";
import { HomePage } from "./interface/Home";
import { ServerEvents } from "./interface/ServerEvents";
import { ServerHome } from "./interface/ServerHome";
import { VoiceOverlayWindow } from "./interface/VoiceOverlayWindow";
import { ChannelPage } from "./interface/channels/ChannelPage";
import { mountIosViewportFix } from "./iosViewport";
import {
  type CipherSettingsContext,
  type ProtSettingsContext,
  CHANNEL_WAIT_MS,
  cipherLinkAction,
  cipherSettingsContext,
  protSettingsContext,
} from "./lib/deepLinks";
import "./serviceWorkerInterface";

// Best-effort: the devtools debugger throws at module eval when its setup
// script loses the load race (reliably in CDP-automated tabs), and a static
// import would take the whole app down with it.
import("@solid-devtools/overlay")
  .then(({ attachDevtoolsOverlay }) => attachDevtoolsOverlay())
  .catch(() => {});

// Stamp the overlay window BEFORE the first paint. The transparency rule in
// @revolt/ui/styles hangs off this attribute; setting it from an effect would
// paint one frame of the opaque #root rectangle over the user's game.
if (IS_OVERLAY_WINDOW) {
  document.documentElement.dataset.overlay = "1";
}

// iOS Safari: keep #root sized to the visual viewport while the software
// keyboard is up (no-op everywhere else) — see src/iosViewport.ts.
mountIosViewportFix();

// App lock on phones: stamp <html> before the first paint, then ask the
// native side whether the app is locked (no-op everywhere else).
initAppLock();

// Slim view in this file. Every component below that asks `useSlimMode` is a
// route under `Interface`, which renders its routed children only once the
// client has loaded (the `lifecycle.loadedOnce()` match in src/Interface.tsx).
// By then the signed-in user is known, so a staff account, which never gets
// Slim view, cannot read as Slim here for a moment while it loads.

/**
 * Redirect PWA start to the last active path
 *
 * In Slim view a saved path that Slim view does not show (a server, Discover)
 * goes to the Slim view root instead. A saved /channel/:id path is kept: the
 * channel page decides whether it may show that channel.
 */
function PWARedirect() {
  const state = useState();
  const slim = useSlimMode();

  // Decided once: this route only ever redirects
  const href = untrack(() => {
    const path = state.layout.getLastActivePath();
    return slim() ? (slimRedirectFor(path) ?? path) : path;
  });

  return <Navigate href={href} />;
}

/**
 * Developer page (/dev). Slim view does not show it and goes to its root.
 */
function DevelopmentRoute() {
  const slim = useSlimMode();

  return (
    <Show when={!slim()} fallback={<Navigate href={SLIM_ROOT} />}>
      <DevelopmentPage />
    </Show>
  );
}

/**
 * Open settings and redirect to last active path.
 *
 * Also the landing point for the streaming-channel link flow: the OAuth
 * callback redirects here with `stream_complete` (one-time handoff code)
 * or `stream_error` query params (see backend routes/oauth/link.rs).
 */
function SettingsRedirect() {
  const client = useClient();
  const routeLocation = useLocation();
  const { openModal } = useModals();
  const { t } = useLingui();
  const snackbar = useSnackbar();
  // The query string of THIS route, from the router. Not
  // `window.location.search`: after an in-app redirect (sign-in sending the
  // user back to `/settings?stream_complete=...`) the router writes the
  // address bar only once the whole transition has ended, and the redirect
  // below is part of it, so the address bar still held the previous page's
  // query and the link code was silently dropped. Read once, here, before
  // the redirect below is created.
  const search = untrack(() => routeLocation.search);

  onMount(() => {
    const params = new URLSearchParams(search);
    const complete = params.get("stream_complete");
    const platform = params.get("stream_platform");
    const error = params.get("stream_error");

    if (
      complete &&
      (platform === "twitch" || platform === "youtube" || platform === "kick")
    ) {
      completeStreamLink(client(), platform, complete)
        .then((connection) =>
          snackbar.show({
            message: t`Linked channel: ${connection.display_name}`,
          }),
        )
        .catch(() =>
          snackbar.show({
            message: t`Failed to link your channel, try again.`,
          }),
        );
    } else if (error) {
      snackbar.show({
        message:
          error === "no_channel"
            ? t`That account has no channel to link.`
            : t`Channel linking failed or was canceled.`,
      });
    }

    // Cipher deep links: `?cipher_tier=` (sloga.gg Cipher page, preselects a
    // tier) and `?cipher=success|cancel` (the Stripe return URL). Either
    // opens the Cipher page. Store builds ignore both and open settings as
    // usual, since the Cipher page is not listed there.
    const cipher = cipherSettingsContext(search);
    // Prot deep link: `?prot=success|cancel` (the Stripe return URL of a
    // Prot purchase) opens the Prot page. That page is listed in every
    // build, so it opens at once with no channel wait. A Cipher link in the
    // same URL wins and keeps its own behavior, store builds included.
    const prot = cipher ? undefined : protSettingsContext(search);
    const openSettings = (
      context?: CipherSettingsContext | ProtSettingsContext,
    ) =>
      context
        ? openModal({ type: "settings", config: "user", context })
        : openModal({ type: "settings", config: "user" });

    const action = cipherLinkAction(cipher, {
      allowsLinks: allowsDonationLinks(),
      // An Android build reads as "play" until its native layer reports the
      // flavor, and a resolved "play" looks the same, so a Play build waits
      // out the bound before it opens plain settings ("appstore" is final)
      mayStillResolve: distributionChannel() === "play",
    });
    if (action !== "wait") {
      // Without a Cipher link the action is "plain", and `prot` is the
      // Prot page's context (or undefined for plain settings)
      openSettings(action === "open" ? cipher : prot);
      return;
    }

    // PWARedirect leaves this route at once, so the wait lives in its own
    // root and ends as soon as it decides. Fails closed: plain settings
    // unless the channel allows the links within the bound.
    createRoot((dispose) => {
      let decided = false;
      const timer = setTimeout(() => decide(), CHANNEL_WAIT_MS);
      function decide(context?: CipherSettingsContext) {
        if (decided) return;
        decided = true;
        clearTimeout(timer);
        dispose();
        openSettings(context);
      }
      // Tracks the channel only: opening settings must never become a
      // dependency of this effect
      createEffect(
        on(allowsDonationLinks, (allowed) => {
          if (allowed) decide(cipher);
        }),
      );
    });
  });
  return <PWARedirect />;
}

/**
 * Open invite and redirect to last active path
 *
 * In Slim view the invite is neither looked up nor shown: a short notice
 * says why, and the route goes to the Slim view root.
 */
function InviteRedirect() {
  const params = useParams();
  const client = useClient();
  const { openModal, showError } = useModals();
  const { t } = useLingui();
  const snackbar = useSnackbar();
  const slim = useSlimMode();

  onMount(() => {
    if (slim()) {
      snackbar.show({ message: t`Server invites are hidden in Slim view.` });
      return;
    }

    if (params.code) {
      client()
        // TODO: add a helper to stoat.js for this
        .api.get(`/invites/${params.code as ""}`)
        .then((invite) => PublicChannelInvite.from(client(), invite))
        .then((invite) => openModal({ type: "invite", invite }))
        .catch(showError);
    }
  });

  return (
    <Show when={slim()} fallback={<PWARedirect />}>
      <Navigate href={SLIM_ROOT} />
    </Show>
  );
}

/**
 * Open a discoverable server's join prompt and redirect to last active path
 * (landing route for sloga.gg/discover "Open Sloga" buttons)
 *
 * In Slim view the server is neither looked up nor shown, and the route goes
 * to the Slim view root.
 */
function DiscoverRedirect() {
  const params = useParams();
  const client = useClient();
  const { openModal, showError } = useModals();
  const slim = useSlimMode();

  onMount(() => {
    if (slim()) return;

    if (params.id) {
      DiscoverableServer.fetch(client(), params.id)
        .then((server) => openModal({ type: "discover_join", server }))
        .catch(showError);
    }
  });

  return (
    <Show when={slim()} fallback={<PWARedirect />}>
      <Navigate href={SLIM_ROOT} />
    </Show>
  );
}

/**
 * Open bot invite and redirect to last active path
 *
 * In Slim view the bot is neither looked up nor shown, and the route goes to
 * the Slim view root.
 */
function BotRedirect() {
  const params = useParams();
  const client = useClient();
  const { openModal, showError } = useModals();
  const slim = useSlimMode();

  onMount(() => {
    if (slim()) return;

    if (params.code) {
      client()
        // TODO: add a helper to stoat.js for this
        .api.get(`/bots/${params.code as ""}/invite`)
        .then((invite) => new PublicBot(client(), invite))
        .then((invite) => openModal({ type: "add_bot", invite }))
        .catch(showError);
    }
  });

  return (
    <Show when={slim()} fallback={<PWARedirect />}>
      <Navigate href={SLIM_ROOT} />
    </Show>
  );
}

/**
 * Landing route for referral links (/r/:code): remember the code for the
 * signup form and send the visitor to account creation. Signed-in users go
 * straight to the app and nothing is stored.
 *
 * No need to wait for the lifecycle: the state store hydrates before the
 * router mounts, and a cached session moves the lifecycle to Connecting while
 * the client controller is being built, so a signed-in user never reads as
 * signed out here.
 */
function ReferralRedirect() {
  const params = useParams();
  const state = useState();
  const { isLoggedIn, lifecycle } = useClientLifecycle();

  // Decided once: this route only ever redirects
  const href = untrack(() => {
    if (isLoggedIn()) return "/app";

    // Only a well-formed code is stored; a link that can't be a code leaves
    // any code kept from an earlier link in place
    const code = normalizeReferralCode(params.code ?? "");
    if (code !== undefined) state.layout.setReferralCode(code);

    // Mid sign-in or at the username step, the login flow owns the page and
    // shows the pre-filled field; the signup form would start over
    const current = lifecycle.state();
    return current === State.LoggingIn || current === State.Onboarding
      ? "/login/auth"
      : "/login/create";
  });

  return <Navigate href={href} />;
}

function MountContext(props: { children?: JSX.Element }) {
  // The in-game voice overlay window gets NO provider stack at all. It is a
  // passive renderer of BroadcastChannel snapshots — no client is ever
  // constructed, so no WebSocket, no Voice/LiveKit room, no sync worker, no
  // sounds. Short-circuiting here (rather than gating each provider) is what
  // makes that a structural guarantee instead of a list of gates to maintain.
  //
  // The cost is that `VoiceOverlayWindow` and everything under it must live
  // without I18nProvider / ModalContext / KeybindContext / SnackbarProvider —
  // most importantly, NO lingui macros, which throw at runtime and are
  // invisible to both tsc and the extractor. See @revolt/client/popout.
  //
  // `StateContext` and `LoadTheme` sit OUTSIDE the router root and still
  // mount, which is what keeps the `--md-sys-color-*` variables available to
  // the overlay's styles.
  //
  // Early return is safe despite the rule: `IS_OVERLAY_WINDOW` is frozen at
  // module init, so there is no reactivity here for a re-render to observe.
  // eslint-disable-next-line solid/components-return-once
  if (IS_OVERLAY_WINDOW) return <>{props.children}</>;

  const state = useState();

  /**
   * Tanstack Query client
   */
  const client = new QueryClient();

  /**
   * Snackbar controller
   */
  const snackbarController = new SnackbarController();

  return (
    <KeybindContext>
      <ModalContext>
        <I18nProvider>
          <ClientContext state={state}>
            <SoundContext>
              <VoiceContext snackbar={snackbarController}>
                <QueryClientProvider client={client}>
                  <SnackbarProvider controller={snackbarController}>
                    <AppLockGate>{props.children}</AppLockGate>
                    <ModalRenderer />
                    <FloatingManager />
                    {/* Android back key. Mounted exactly once, HERE rather
                        than inside `Interface`: it is a single window
                        listener walking the app-wide dismissal ladder
                        (fullscreen → the Escape keybind group → the phone
                        slide drawer → history), and `Interface` is only the
                        component for `<Route path="/">`. Mounted there, the
                        listener did not exist on `/login` — first install and
                        every sign-out — while the Android shell still
                        consumed every press unconditionally, so the back key
                        did nothing at all on the auth screen until the
                        native wedge hatch fired.
                        Inside the router root it covers every top-level
                        route, and the rungs self-disable where they do not
                        apply: `state.appDrawer()` is `undefined` off
                        `Interface`, and with nothing left to dismiss the
                        ladder asks native to exit — which is what back on
                        the login screen did before any of this existed.
                        Inert everywhere but the Android shell. */}
                    <AndroidBackWorker />
                    {/* `sloga://invite/` links from the desktop shells. Here,
                        not in `Interface`, so a link clicked while signed
                        out still lands (on the sign-in page, with the
                        invite shown). Main window only: the overlay returned
                        above, and the friends popout is not main. */}
                    <Show when={!IS_POPOUT_WINDOW}>
                      <DeepLinkWorker />
                    </Show>
                    <AndroidNag />
                    <FileDropGuard />
                    <ContextMenuGuard />
                  </SnackbarProvider>
                </QueryClientProvider>
              </VoiceContext>
            </SoundContext>
            <SyncWorker />
            <TranslationWorker />
          </ClientContext>
        </I18nProvider>
      </ModalContext>
    </KeybindContext>
  );
}

// The main window's own title bar, in its own root (and its own i18n
// provider, on the same global catalog), so nothing that goes wrong in the
// app tree can take the window's only title bar down with it. Mounted before
// the app, so it claims the frame as early as it can. It draws only where
// the shell built main without an OS title bar (MainTitleBar), never in the
// voice overlay or the friends popout, which are not the main window.
if (!IS_OVERLAY_WINDOW && !IS_POPOUT_WINDOW) {
  const titlebar = document.getElementById("titlebar");
  if (titlebar) {
    render(
      () => (
        <I18nProvider>
          <MainTitleBar />
        </I18nProvider>
      ),
      titlebar,
    );
  }
}

render(
  () => (
    <DeviceContext>
      <StateContext>
        <Router root={MountContext}>
          <Route path="/login" component={AuthPage as never}>
            <Route path="/delete/:token" component={FlowDeleteAccount} />
            <Route path="/check" component={FlowCheck} />
            <Route path="/create" component={FlowCreate} />
            <Route path="/create/:code" component={FlowCreate} />
            <Route path="/auth" component={FlowLogin} />
            <Route path="/oauth" component={FlowOAuthCallback} />
            <Route path="/resend" component={FlowResend} />
            <Route path="/reset" component={FlowReset} />
            <Route path="/verify/:token" component={FlowVerify} />
            <Route path="/reset/:token" component={FlowConfirmReset} />
            {/* Passkey sign-up and lost-passkey recovery. Each page sends
                the visitor on unless the server offers it. */}
            <Route path="/passkey/create" component={FlowCreatePasskey} />
            <Route path="/passkey/create/:code" component={FlowCreatePasskey} />
            <Route path="/passkey/lost" component={FlowPasskeyLost} />
            {/* Without a token: where the page below stays once it has taken
                the token out of the address, and where a reload lands */}
            <Route path="/passkey/recover" component={FlowPasskeyRecover} />
            <Route
              path="/passkey/recover/:token"
              component={FlowPasskeyRecover}
            />
            <Route path="/*" component={FlowHome} />
          </Route>
          <Route path="/friends-popout" component={FriendsPopout} />
          {/* Sibling of /friends-popout, OUTSIDE the Interface route: the
              overlay is not a page of the app, it is a second window that
              renders one thing. `VoiceOverlayWindow` renders null unless the
              window booted on this path, so a web user who types the URL
              gets a blank page and in-app SPA navigation here can never
              mount a listener nobody is publishing to. */}
          <Route path="/voice-overlay" component={VoiceOverlayWindow} />
          {/* Outside Interface too, so a signed-out visit never has its path
              kept as the post-login destination */}
          <Route path="/r/:code" component={ReferralRedirect} />
          <Route path="/" component={Interface as never}>
            <Route path="/pwa" component={PWARedirect} />
            <Route path="/dev" component={DevelopmentRoute} />
            <Route
              path={["/discover", "/discover/servers"]}
              component={Discover}
            />
            <Route path="/discover/server/:id" component={DiscoverRedirect} />
            {/* Child of `Interface`: the page needs an authenticated client
                for avatar URLs (`avatarUrl` returns undefined without one,
                so cards fall back to initials) and for the app chrome,
                and `Interface` redirects logged-out visitors to `/login`
                (src/Interface.tsx:149-152). The underlying
                `GET /discover/streamers` route is anonymous by design; the
                page is not.

                Sitting above the `/*` catch-all is NOT what protects this
                route -- @solidjs/router sorts branches by specificity,
                not source order (dist/routing.js:282). */}
            <Route path="/streamers" component={FoundingStreamers} />
            <Route path="/settings" component={SettingsRedirect} />
            <Route path="/invite/:code" component={InviteRedirect} />
            <Route path="/bot/:code" component={BotRedirect} />
            <Route path="/friends" component={Friends} />
            <Route path="/server/:server/*">
              <Route path="/channel/:channel/*" component={ChannelPage} />
              <Route path="/events" component={ServerEvents} />
              <Route path="/*" component={ServerHome} />
            </Route>
            <Route path="/channel/:channel/*" component={ChannelPage} />
            <Route path="/*" component={HomePage} />
          </Route>
        </Router>

        <LoadTheme />
        {/* Sits beside LoadTheme, and outside the router root for the same
            reason: both write custom properties onto <html>, and the overlay
            window needs them without mounting the rest of the app. */}
        <LoadLayout />
        {/* <ReportBug /> */}
      </StateContext>
    </DeviceContext>
  ),
  document.getElementById("root") as HTMLElement,
);
