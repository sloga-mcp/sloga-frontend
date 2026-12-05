import { Show } from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";

import { css } from "styled-system/css";

import { isNativeShell } from "./lib/appOrigin";
import CONFIGURATION from "./lib/env";
import { appInviteDeepLink, offerOpenInApp } from "./lib/inviteLinks";

/**
 * "Open in the Sloga app": a plain `sloga://invite/<code>` link the desktop
 * installers register, for someone looking at an invite in a desktop
 * browser. Clicking it is the only thing that leaves the page; nothing
 * redirects on its own, so a visitor without the app keeps the web invite.
 * Renders nothing inside any Sloga app, on phones and tablets (no handler
 * there yet), in a Stoat build, or for a code the apps would refuse.
 */
export function OpenInSlogaApp(props: {
  code: string;
  /** Extra classes for the link, e.g. spacing; only applied when shown */
  class?: string;
}) {
  const offered = offerOpenInApp({
    inSlogaApp: isNativeShell() || !!window.slogaShell,
    protocol: window.location.protocol,
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    isStoat: !!CONFIGURATION.IS_STOAT,
  });

  return (
    <Show when={offered && appInviteDeepLink(props.code)}>
      {(href) => (
        <a
          href={href()}
          class={`${css({
            display: "block",
            width: "fit-content",
            color: "var(--md-sys-color-primary)",
            fontWeight: 600,
            textDecoration: "underline",
            textUnderlineOffset: "3px",
          })} ${props.class ?? ""}`}
        >
          <Trans>Open in the Sloga app</Trans>
        </a>
      )}
    </Show>
  );
}
