import type { SolidOptions } from "solid-dnd-directive";
import { Setter } from "solid-js";

import type { Placement } from "@floating-ui/dom";
import type { Channel, Client, ServerMember, ServerRole, User } from "stoat.js";

declare global {
  interface Window {
    __TAURI__: object;
    /** Electron desktop shell marker (EL0); `e2ee` present only when the
     * native bridge is live (EL1.2 preload gate). */
    slogaShell?: {
      name: string;
      platform: string;
      e2ee?: {
        invoke(command: string, args?: unknown): Promise<unknown>;
        on(name: string, callback: (payload: unknown) => void): () => void;
      };
      /** Linux screen-share audio (main window only; absent on the
       * overlay window and on shells without the native module). */
      screenAudio?: {
        probe(refresh?: boolean): Promise<{
          available: boolean;
          pipewireVersion?: string;
          reason?: string;
        }>;
        start(): Promise<{ deviceDescription: string; sessionId: number }>;
        stop(sessionId?: number): Promise<boolean>;
        /** Main's notice that a native session died under a live share;
         * absent on older preloads. Returns the unsubscribe. */
        onEnded?(
          callback: (event: { sessionId: number; reason?: string }) => void,
        ): () => void;
        listApps(): Promise<
          {
            id: number;
            appName?: string;
            nodeName?: string;
            pid?: number;
            binary?: string;
            /** Grouping key: streams sharing it are one application. */
            identity: string;
          }[]
        >;
        /** What the CURRENT share's audio should cover (slice 2). Never
         * rejects and never answers "system" for a window it could not
         * attribute — an unattributable window is always `ask`. `include`
         * holds stable application identities, not node ids. */
        resolveTarget?(): Promise<{
          mode: "system" | "targets" | "ask";
          include?: string[];
          appLabel?: string;
          reason?: string;
        }>;
        /** Restrict a live session to a chosen set of applications, by the
         * `identity` keys `listApps` returns. Rejects on a stale session
         * id, an unrecognized mode, or a session that did not apply the
         * set; otherwise resolves the number of applications actually
         * linked — ZERO is a valid resolution meaning the capture would be
         * silent, and callers must treat it as a failure rather than
         * publish an untargeted source. */
        setTargets?(options: {
          sessionId: number;
          mode: "system" | "targets";
          include: string[];
        }): Promise<number>;
      };
      /** Electron reply toast (main window only; absent on the overlay
       * window and on preloads that predate it). `capability()` is
       * synchronous: `mode: "window"` means the shell draws its own toast
       * (Linux X11, macOS), which is NOT hidden from screen capture, so
       * E2EE previews must stay sender-only there; `"os"` means fall back
       * to the OS notification. `show` resolves an envelope and never
       * rejects; `clear` and `replyResult` return nothing and swallow
       * shell errors. */
      toast?: {
        capability(): { mode: "window" | "os"; reason?: string } | null;
        show(
          payload: unknown,
        ): Promise<{ ok: true } | { ok: false; err: string }>;
        /** Clears one channel's toasts, or every toast when omitted/null. */
        clear(channelId?: string | null): void;
        /** Reports the outcome of a `toastReply` the main window handled. */
        replyResult(id: string, ok: boolean, error?: string | null): void;
      };
      /** Chat windows (main window only; absent on child windows and on
       * preloads that predate them). `arm` must precede the matching
       * `window.open("about:blank")` and resolves the label that window will
       * get. With `{ frame: "custom" }` the reply's `frame` says what the
       * shell built (`inset`: macOS hidden-inset title bar); a preload that
       * predates it drops the option and answers without `frame` (native).
       * Every call resolves an envelope and never rejects. */
      chatWindows?: {
        arm(
          kind: "friends" | "chat",
          opts?: { frame: "custom" },
        ): Promise<
          | { ok: true; label: string; frame?: "inset" | "native" }
          | { ok: false; err: string }
        >;
        bounds(
          label: string,
        ): Promise<{ ok: true } | { ok: false; err: string }>;
        focusMain(): Promise<{ ok: true } | { ok: false; err: string }>;
      };
      /** Main window only: shell-to-main messages (notification clicks,
       * toast replies and opens). Payloads are untrusted until validated.
       * Returns the unsubscribe. */
      onShellToMain?(callback: (message: unknown) => void): () => void;
      /** Main window only: `sloga://invite/` links (DeepLinkWorker). `take`
       * pulls the waiting invite code (null when none), which is untrusted
       * until validated; `onPending` is the shell's poke to pull again and
       * returns the unsubscribe. */
      deepLink?: {
        take(): Promise<unknown>;
        onPending(callback: () => void): () => void;
      };
      /** Window frames (main window only; absent on the overlay window and
       * on preloads that predate them). `main` is what the shell built main
       * with: `"inset"` is the macOS hidden-inset title bar, anything else
       * the OS frame. `state(label)` resolves `label`'s window fullscreen
       * (`"main"`, `"friends-window"` or `"chat-N"`) and never rejects;
       * `onState` delivers `{ kind: "windowFrameState", label, fullscreen }`
       * on every change for the hidden-inset windows and returns the
       * unsubscribe. Read through `mainShell`, which validates everything,
       * as an older or broken preload may hand back anything. */
      windowFrame?: {
        main: "inset" | "native";
        state(
          label: string,
        ): Promise<
          { ok: true; fullscreen: boolean } | { ok: false; err: string }
        >;
        onState(callback: (payload: unknown) => void): () => void;
      };
    };
  }
}

declare module "solid-js" {
  namespace JSX {
    interface Directives {
      dndzone: SolidOptions;

      scrollable:
        | true
        | {
            /**
             * Colour customisation
             */
            palette?: "default" | "settings";

            /**
             * Scroll direction
             */
            direction?: "x" | "y";

            /**
             * Offset to apply to top of scroll container
             */
            offsetTop?: number;

            /**
             * Whether to only show scrollbar on hover
             */
            showOnHover?: boolean;

            /**
             * Pass-through class names
             */
            class?: string;
          };
      invisibleScrollable:
        | true
        | {
            /**
             * Scroll direction
             */
            direction?: "x" | "y";

            /**
             * Pass-through class names
             */
            class?: string;
          };
      floating: {
        tooltip?: {
          /**
           * Where the tooltip should be placed
           */
          placement: Placement;
        } & (
          | {
              /**
               * Tooltip content
               */
              content: Component;

              /**
               * Aria label fallback
               */
              aria: string;
            }
          | {
              /**
               * Tooltip content
               */
              content: string | undefined;

              /**
               * Content is used as aria fallback
               */
              aria?: undefined;
            }
        );
        userCard?: {
          /**
           * User to display
           */
          user: User;

          /**
           * Member to display
           */
          member?: ServerMember;
        };
        contextMenu?: Component;
        contextMenuHandler?: "click" | "contextmenu";
        autoComplete?: {
          state: Accessor<AutoCompleteState>;
          selection: Accessor<number>;
          setSelection: Setter<number>;
          select: (index: number) => void;
        };
      };
      autoComplete:
        | true
        | {
            client?: Client;
            onKeyDown?: (
              event: KeyboardEvent & { currentTarget: HTMLTextAreaElement },
            ) => void;
            searchSpace?: {
              users?: User[];
              members?: ServerMember[];
              channels?: Channel[];
              roles?: ServerRole[];
            };
          };
    }
  }
}
