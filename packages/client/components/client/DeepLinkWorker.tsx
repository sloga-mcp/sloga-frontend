import { type JSX, onCleanup, onMount } from "solid-js";

import { tauriInvoke } from "@revolt/common";
import { INVITE_CODE_RE } from "@revolt/common/lib/inviteLinks";
import { useLocation, useNavigate } from "@revolt/routing";
import { useState } from "@revolt/state";

/** The shells' payload-free "a link is waiting" poke (Tauri event name). */
const TAURI_PENDING_EVENT = "deep-link-pending";

/** The parts of the Tauri global this worker touches. */
type TauriEventApi = {
  event?: {
    listen(event: string, handler: () => void): Promise<() => void>;
  };
};

/**
 * Opens `sloga://invite/<code>` links clicked outside the app (the web
 * invite page's "Open in the Sloga app", a link in another program).
 *
 * The desktop shell parses the link, keeps the code, and pokes this window;
 * this pulls the code and goes to `/invite/<code>`, which opens the invite
 * prompt when signed in, and otherwise saves the invite as the post-login
 * destination and shows it on the sign-in landing (on a sign-in page
 * already, it only saves the destination). It pulls on mount as well,
 * which picks up the link the app was launched with and any poke that came
 * before this listened.
 *
 * Mounted once at the app root of the main window, so it runs signed out
 * too. Other windows can't pull: the Windows shell refuses any window but
 * main, and the Electron preload only gives main the API. A pulled value is
 * untrusted until `INVITE_CODE_RE` accepts it. Inert on the web.
 */
export function DeepLinkWorker(): JSX.Element | null {
  const navigate = useNavigate();
  const location = useLocation();
  const state = useState();

  async function take(): Promise<unknown> {
    const electron = window.slogaShell?.deepLink;
    if (electron) return electron.take();
    const invoke = tauriInvoke();
    if (invoke) return invoke<unknown>("deep_link_take_invite");
    return null;
  }

  function pull() {
    take()
      .then((code) => {
        if (typeof code !== "string" || !INVITE_CODE_RE.test(code)) return;
        const path = `/invite/${code}`;
        // Signed out, on a sign-in page: going to the invite would throw away
        // whatever the visitor is in the middle of (a reset or verify link,
        // a passkey recovery, sign-up). Keep it as the post-login
        // destination instead. The invite card on the landing and sign-up
        // pages follows it; the other sign-in pages show nothing new, and
        // the invite opens once signed in.
        if (location.pathname.startsWith("/login")) {
          state.layout.setNextPath(path);
        } else {
          navigate(path);
        }
      })
      // A shell without the command (or a refused window) just has no link.
      .catch(() => {});
  }

  onMount(() => {
    const unsubscribe = window.slogaShell?.deepLink?.onPending(pull);
    if (unsubscribe) onCleanup(unsubscribe);

    const tauri = (window as { __TAURI__?: TauriEventApi }).__TAURI__;
    if (tauri?.event) {
      const subscription = tauri.event.listen(TAURI_PENDING_EVENT, pull);
      onCleanup(() => {
        subscription.then((unlisten) => unlisten()).catch(() => {});
      });
    }

    if (window.slogaShell?.deepLink || tauriInvoke()) pull();
  });

  return null;
}
