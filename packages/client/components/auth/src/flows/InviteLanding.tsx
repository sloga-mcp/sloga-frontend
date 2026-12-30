import { Match, Show, Switch, createResource } from "solid-js";

import { Plural, Trans } from "@lingui-solid/solid/macro";
import { type Client, PublicChannelInvite, ServerPublicInvite } from "stoat.js";

import { useClient } from "@revolt/client";
import { useSlimMode } from "@revolt/client/useSlimMode";
import { CONFIGURATION } from "@revolt/common";
import { OpenInSlogaApp } from "@revolt/common/OpenInSlogaApp";
import { appOrigin, isNativeShell } from "@revolt/common/lib/appOrigin";
import { useState } from "@revolt/state";
import { Avatar, Button, Column, Text } from "@revolt/ui";
import { ProtectedServerInviteNote } from "@revolt/ui/components/features/protected/ProtectedServerInviteNote";

import { css } from "styled-system/css";

// Extensions spelled out so the component and the policy module next to it
// cannot be mixed up by a resolver.
import { GuestJoin } from "./GuestJoin.tsx";
import {
  guestBrowserUrl,
  guestEntryKind,
  guestsAvailable,
} from "./guestJoinPolicy.ts";
import { googleSignInOffered, pendingInviteCode } from "./pendingInvite";

/**
 * Whether this page can offer "Continue with Google". Never rejects.
 */
async function fetchGoogleSignInOffered(): Promise<boolean> {
  // Checked first so the desktop and phone apps never make the request
  const nativeShell = isAppShell();
  if (nativeShell) return false;

  try {
    const response = await fetch(`${CONFIGURATION.DEFAULT_API_URL}/`);
    return googleSignInOffered(nativeShell, await response.json());
  } catch {
    return false;
  }
}

/** The invite as the API returns it. */
type InviteResponse = Parameters<typeof PublicChannelInvite.from>[1];

/** How long a fetched invite is reused before the server is asked again. */
const INVITE_REUSE_MS = 60_000;

/**
 * Invite lookups that worked or are still in flight, keyed by invite code, so
 * the card and the guest entry on one page share a single request. A failed
 * lookup removes its own entry.
 */
const inviteLookups = new Map<
  string,
  { at: number; lookup: Promise<InviteResponse | undefined> }
>();

/**
 * Look up an invite, once per code. Never rejects: a failed lookup resolves
 * to `undefined` and is not remembered. The lookup needs no session.
 */
function fetchInvite(
  client: Client,
  code: string,
): Promise<InviteResponse | undefined> {
  const cached = inviteLookups.get(code);
  if (cached && Date.now() - cached.at < INVITE_REUSE_MS) return cached.lookup;

  const lookup: Promise<InviteResponse | undefined> = client.api
    .get(`/invites/${code as ""}`)
    .then(
      (response): InviteResponse | undefined => response,
      () => undefined,
    )
    .then((response) => {
      // Only drop our own entry: a newer lookup may have taken the slot
      if (!response && inviteLookups.get(code)?.lookup === lookup) {
        inviteLookups.delete(code);
      }
      return response;
    });

  inviteLookups.set(code, { at: Date.now(), lookup });
  return lookup;
}

/**
 * How long the root API document is reused. An app can sit signed out for
 * days, so a later invite must not be judged by an old answer to "are guests
 * turned on".
 */
const ROOT_REUSE_MS = 60_000;

/**
 * The root API document, once it has loaded, and when it was asked for. A
 * failed request is not remembered, so the next call asks again.
 */
let rootConfigLookup: Promise<unknown> | undefined;
let rootConfigAt = 0;

/**
 * Fetch the root API document (`GET {api}/`), at most once a minute. Never
 * rejects: resolves to `undefined` when it cannot be read.
 */
function fetchRootConfig(): Promise<unknown> {
  if (rootConfigLookup && Date.now() - rootConfigAt < ROOT_REUSE_MS) {
    return rootConfigLookup;
  }

  const lookup: Promise<unknown> = fetch(`${CONFIGURATION.DEFAULT_API_URL}/`)
    .then((response): Promise<unknown> | undefined =>
      response.ok ? response.json() : undefined,
    )
    .catch(() => undefined)
    .then((config) => {
      if (config === undefined && rootConfigLookup === lookup) {
        rootConfigLookup = undefined;
      }
      return config;
    });

  rootConfigLookup = lookup;
  rootConfigAt = Date.now();
  return lookup;
}

/**
 * The server a signed-out visitor was invited to, shown before they sign up
 * so they know what they are joining. Renders nothing without a pending
 * invite, in Slim view (where invites are hidden), or if the lookup fails.
 */
export function PendingInviteCard() {
  const state = useState();
  const client = useClient();
  const slim = useSlimMode();

  const [invite] = createResource(
    () =>
      slim() ? undefined : pendingInviteCode(state.get("layout").nextPath),
    async (code) => {
      try {
        // Shared with PendingInviteGuestEntry: one request per code
        const response = await fetchInvite(client(), code);
        if (!response) return undefined;
        const invite = PublicChannelInvite.from(client(), response);
        return invite instanceof ServerPublicInvite ? invite : undefined;
      } catch {
        return undefined;
      }
    },
  );

  return (
    <Show when={invite()}>
      {(server) => {
        const inviter = () => server().userName;

        return (
          <div
            class={css({
              display: "flex",
              alignItems: "center",
              gap: "var(--gap-lg)",
              padding: "var(--gap-lg)",
              borderRadius: "16px",
              background: "var(--md-sys-color-surface-container-high)",
              color: "var(--md-sys-color-on-surface)",
            })}
          >
            <Avatar
              size={56}
              shape="rounded-square"
              src={server().serverIcon?.previewUrl}
              fallback={server().serverName}
            />
            <Column gap="xs">
              <Text class="label" size="small">
                <Trans>You've been invited to join</Trans>
              </Text>
              <Text class="title" size="large">
                <b>{server().serverName}</b>
              </Text>
              <Text class="label" size="small">
                <Plural
                  value={server().memberCount}
                  one="# member"
                  other="# members"
                />
                {" · "}
                <Trans>Invited by {inviter()}</Trans>
              </Text>
              {/* Web on a desktop OS only (see OpenInSlogaApp) */}
              <OpenInSlogaApp code={server().code} />
              <Show when={server().serverProtected}>
                <ProtectedServerInviteNote
                  ownerStaff={server().serverOwnerStaff}
                />
              </Show>
            </Column>
          </div>
        );
      }}
    </Show>
  );
}

/**
 * Whether this is one of the desktop or phone apps rather than a browser.
 * The Electron app only exposes `window.slogaShell`, which `isNativeShell()`
 * does not look for, so it is checked here as well.
 */
export function isAppShell(): boolean {
  return isNativeShell() || "slogaShell" in window;
}

/**
 * The guest way in for a signed-out visitor who arrived from an invite link.
 * On the web it is the "Join as guest" form. The desktop and phone apps do
 * not host guest sessions, so there it is a link that opens the web invite
 * page in the system browser. Renders nothing unless there is a pending
 * invite, the server has guests turned on and the invited server takes
 * guests.
 *
 * This is an optional way in, so a failed lookup is not reported: the entry
 * just stays hidden and the normal sign-up path is still there.
 */
export function PendingInviteGuestEntry() {
  const state = useState();
  const client = useClient();
  const slim = useSlimMode();

  // When the form clears the pending invite on submit, the source goes empty
  // and the resource keeps its last value, so the form stays mounted until
  // sign-in finishes or fails.
  const [entry] = createResource(
    () => pendingInviteCode(state.get("layout").nextPath),
    async (code) => {
      // Shared with PendingInviteCard: one request per code
      const invite = await fetchInvite(client(), code);
      if (invite?.type !== "Server") return undefined;

      // Not in the generated API types yet
      const guestsAllowed = (invite as { guests_allowed?: unknown })
        .guests_allowed;
      // Skip the root request for a server that does not take guests
      if (guestsAllowed !== true) return undefined;

      const rootConfig = await fetchRootConfig();
      return guestsAvailable(rootConfig, guestsAllowed)
        ? { code, serverName: invite.server_name, rootConfig, guestsAllowed }
        : undefined;
    },
  );

  /** Form on the web, browser link in an app, or nothing. */
  const kind = () => {
    const offer = entry();
    return offer
      ? guestEntryKind(
          isAppShell(),
          slim(),
          offer.rootConfig,
          offer.guestsAllowed,
        )
      : "none";
  };

  /** Where the browser link goes; undefined hides the link. */
  const browserUrl = () => {
    const offer = entry();
    return offer && kind() === "browser"
      ? guestBrowserUrl(appOrigin(), offer.code, window.location.origin)
      : undefined;
  };

  return (
    <Switch>
      <Match when={kind() === "form" && entry()}>
        {(offer) => (
          <GuestJoin code={offer().code} serverName={offer().serverName} />
        )}
      </Match>
      <Match when={browserUrl()}>
        {(url) => (
          // A button, not a link: inside the apps an app.sloga.gg address
          // counts as an in-app page, so an anchor could be taken back into
          // the app. window.open with _blank is what every shell hands to
          // the system browser (the shell refuses the popup itself).
          <button
            type="button"
            class={css({
              alignSelf: "center",
              padding: "var(--gap-sm) var(--gap-md)",
              border: "none",
              borderRadius: "8px",
              background: "none",
              font: "inherit",
              fontWeight: 600,
              color: "var(--md-sys-color-primary)",
              textDecoration: "underline",
              textUnderlineOffset: "3px",
              cursor: "pointer",
              _focusVisible: {
                outline: "2px solid var(--md-sys-color-primary)",
                outlineOffset: "2px",
              },
            })}
            onClick={() => {
              window.open(url(), "_blank", "noopener,noreferrer");
            }}
          >
            <Trans>Join as guest in your browser</Trans>
          </button>
        )}
      </Match>
    </Switch>
  );
}

/**
 * "Continue with Google" for people who do not have an account yet. Signing
 * up this way skips the password and the email confirmation. Web only, and
 * only when the server has Google sign-in turned on.
 * @param props.terms Show the terms notice under the button, for pages that
 * do not already show it
 * @param props.orEmail Show "or sign up with email" under the button, for the
 * page that has the email form below
 */
export function ContinueWithGoogle(props: {
  terms?: boolean;
  orEmail?: boolean;
}) {
  const state = useState();
  const [offered] = createResource(fetchGoogleSignInOffered);

  return (
    <Show when={offered()}>
      {/* Same pinned dark ink as the login page's Google button: the fixed
          blue does not follow light/dark, and white on it is 2.27:1. */}
      <div
        style={{
          "--md-sys-color-on-primary": "#05090F",
          "--mdui-color-on-primary": "5, 9, 15",
          width: "100%",
          display: "flex",
          "flex-direction": "column",
          "align-items": "center",
          gap: "var(--gap-sm)",
        }}
      >
        <div
          style={{ width: "100%", display: "flex", "flex-direction": "column" }}
        >
          <Button
            size="md"
            bg="#3BB8ED"
            onPress={() => {
              state.auth.setRemember(true);
              // Full-page navigation: the SPA router would otherwise swallow
              // this same-origin URL
              window.location.assign(
                `${CONFIGURATION.DEFAULT_API_URL}/auth/oauth/google`,
              );
            }}
          >
            <Trans>Continue with Google</Trans>
          </Button>
        </div>
        <Show when={props.terms}>
          {/* Sibling <Trans> fragments on purpose, as on the sign-up page:
              links nested inside one <Trans> render their text three times. */}
          <div style={{ "text-align": "center" }}>
            <Text class="label" size="small">
              <Trans>By registering you agree to our</Trans>{" "}
              <a
                href="https://sloga.gg/legal/terms.html"
                target="_blank"
                rel="noopener noreferrer"
              >
                <Trans>Terms of Service</Trans>
              </a>{" "}
              <Trans>and</Trans>{" "}
              <a
                href="https://sloga.gg/legal/privacy.html"
                target="_blank"
                rel="noopener noreferrer"
              >
                <Trans>Privacy Policy</Trans>
              </a>
              .
            </Text>
          </div>
        </Show>
        <Show when={props.orEmail}>
          <Text class="label" size="small">
            <Trans>or sign up with email</Trans>
          </Text>
        </Show>
      </div>
    </Show>
  );
}
