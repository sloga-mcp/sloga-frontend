import { useFloating } from "solid-floating-ui";
import {
  type Accessor,
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  on,
  onCleanup,
  onMount,
} from "solid-js";
import { Portal } from "solid-js/web";

import { autoUpdate, flip, offset, shift } from "@floating-ui/dom";
import type { Server } from "stoat.js";
import { css } from "styled-system/css";
import { styled } from "styled-system/jsx";

import { useClient } from "@revolt/client";
import {
  RETRY_BUSY_MAX_MS,
  RETRY_CHANNELS_MAX,
  type SeatAskFailure,
  type SeatAsked,
  readSeatAsked,
  seatAskFailure,
  seatAskSent,
  seatAskStorage,
  seatAskedNow,
  seatNotice,
  serverShieldGlyph,
  serverShieldOffer,
  writeSeatAsked,
} from "@revolt/client/protectedServerNotice";
import {
  seatAskFailureCopy,
  seatCopy,
  serverShieldLabel,
  serverShieldWords,
  shieldPanelCopy,
} from "@revolt/client/protectedServerNoticeCopy";
import { serverSnapshotsOf } from "@revolt/client/protectedServerStore";
import {
  type ProtectedServerView,
  useProtectedServer,
} from "@revolt/client/useProtectedChannel";
import { useWindowCtx } from "@revolt/client/windowCtx";
import { useTime } from "@revolt/i18n";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

/**
 * The shield of a Protected server in the channel list's header, and the note
 * about seats under it.
 *
 * Nothing here for a server this device does not hold as Protected. The
 * state comes from `useProtectedServer` alone; this file only gives it words
 * and buttons. The icon has the same colour in every state, so the button is
 * named with the state and the panel says it in words. Names of channels are
 * shown as names, never their ids.
 */

/** The text channels of a server shown to this person, in its order. */
function textChannelIds(server: Server): string[] {
  return server.channels
    .filter((c) => c.type === "TextChannel" && !c.isVoice)
    .map((c) => c.id);
}

/** What the server says about this person's seats there. */
function useSeatNotice(server: Accessor<Server>) {
  const client = useClient();
  return createMemo(() => {
    const c = client();
    return seatNotice({
      pinned: c.protectedServers.has(server().id),
      ownerId: server().ownerId,
      selfId: c.user?.id,
      snapshot: serverSnapshotsOf(c)?.reader.snapshotOf(server().id),
      textChannelIds: textChannelIds(server()),
    });
  });
}

export function ProtectedServerShield(props: { server: Server }) {
  const view = useProtectedServer(() => props.server.id);
  const [open, setOpen] = createSignal(false);
  const [button, setButton] = createSignal<HTMLButtonElement>();
  const panelId = createUniqueId();

  // Another server's panel is not this one's
  createEffect(
    on(
      () => props.server.id,
      () => setOpen(false),
      { defer: true },
    ),
  );

  // Never read under the Show's own accessor: the panel is outside it
  const state = () => view.shield()?.state ?? "checking";

  function close(refocus: boolean) {
    setOpen(false);
    if (refocus) button()?.focus();
  }

  return (
    <Show when={view.shield() !== null}>
      <button
        ref={setButton}
        type="button"
        class={shieldButton}
        aria-haspopup="dialog"
        aria-expanded={open()}
        aria-controls={open() ? panelId : undefined}
        aria-label={shieldPanelCopy.button(serverShieldLabel(state()))}
        title={serverShieldLabel(state())}
        data-protected-server-shield={state()}
        onClick={() => setOpen((shown) => !shown)}
      >
        <Symbol size={20}>{serverShieldGlyph(state())}</Symbol>
      </button>
      <Show when={open()}>
        <ShieldPanel
          id={panelId}
          server={props.server}
          view={view}
          anchor={button}
          onClose={close}
        />
      </Show>
    </Show>
  );
}

function ShieldPanel(props: {
  id: string;
  server: Server;
  view: ProtectedServerView;
  anchor: Accessor<HTMLButtonElement | undefined>;
  onClose: (refocus: boolean) => void;
}) {
  const client = useClient();
  const ctx = useWindowCtx();
  const [panel, setPanel] = createSignal<HTMLDivElement>();
  const [busy, setBusy] = createSignal(false);
  const seats = useSeatNotice(() => props.server);

  const position = useFloating(() => props.anchor(), panel, {
    placement: "bottom-start",
    whileElementsMounted: autoUpdate,
    middleware: [offset(6), flip(), shift({ padding: 8 })],
  });

  const state = () => props.view.shield()?.state ?? "checking";
  const reason = () => props.view.shield()?.reason ?? null;
  /** Green only from the shield: a panel that has none says "checking". */
  const words = () =>
    serverShieldWords(
      props.view.shield() === null ? "list_checking" : reason(),
      {
        listProblem: props.view.protectedServerCheck(),
        snapshotProblem: serverSnapshotsOf(client())?.reader.problemOf(
          props.server.id,
        ),
        someSeats: seats().kind === "some",
        isOwner: props.server.ownerId === client().user?.id,
        messages: serverSnapshotsOf(client())?.reader.snapshotOf(
          props.server.id,
        )?.messages,
      },
    );
  const offer = () => serverShieldOffer(reason());
  /**
   * Channels listed here whose objects say they aren't this server's: not in
   * the channel list, and named here whatever else is wrong.
   */
  const hidden = () => props.server.mislabelledChannels;
  const about = () => {
    const out = new Set(hidden().map((c) => c.id));
    return (props.view.shield()?.channelIds ?? []).filter((id) => !out.has(id));
  };
  const nameOf = (id: string) =>
    client().channels.get(id)?.name || seatCopy.unnamedChannel();

  let live = true;
  onCleanup(() => {
    live = false;
  });

  /** One read or refresh; the button comes back however long it takes. */
  async function retry() {
    if (busy()) return;
    setBusy(true);
    const wait = new Promise<void>((done) =>
      setTimeout(done, RETRY_BUSY_MAX_MS),
    );
    try {
      if (offer() === "retry_channels") {
        for (const id of about().slice(0, RETRY_CHANNELS_MAX)) {
          props.view.retryNow(id);
        }
        await wait;
      } else {
        await Promise.race([props.view.retryProtectedServerList(), wait]);
      }
    } catch {
      // The shield still says what is wrong, and the button is back
      console.warn("[protected] server check failed");
    } finally {
      if (live) setBusy(false);
    }
  }

  function onMouseDown(event: MouseEvent) {
    const target = event.target as Node;
    if (panel()?.contains(target) || props.anchor()?.contains(target)) return;
    props.onClose(false);
  }
  // On the document: Tab may have left the panel while it is still open
  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    const target = event.target as Element | null;
    // A dialog over it closes first
    if (target?.closest?.("[data-scrim]")) return;
    event.stopPropagation();
    // The focus stays where someone has moved it
    const inside = !target || target === ctx.doc.body;
    props.onClose(inside || panel()?.contains(target) === true);
  }
  onMount(() => {
    ctx.doc.addEventListener("mousedown", onMouseDown);
    ctx.doc.addEventListener("keydown", onKeyDown, true);
  });
  onCleanup(() => {
    ctx.doc.removeEventListener("mousedown", onMouseDown);
    ctx.doc.removeEventListener("keydown", onKeyDown, true);
  });

  // The panel is attached after this component is built
  createEffect(() => {
    const el = panel();
    if (el) queueMicrotask(() => el.focus());
  });

  return (
    <Portal mount={ctx.floatingMount()}>
      <div
        ref={setPanel}
        id={props.id}
        class={panelClass}
        role="dialog"
        aria-label={shieldPanelCopy.button(serverShieldLabel(state()))}
        tabIndex={-1}
        style={{
          position: position.strategy,
          top: `${position.y ?? 0}px`,
          left: `${position.x ?? 0}px`,
        }}
      >
        <div role="status">
          <PanelState>
            <Symbol size={20}>{serverShieldGlyph(state())}</Symbol>
            <span>{serverShieldLabel(state())}</span>
          </PanelState>
          <PanelText>{words().what}</PanelText>
          <Show when={words().todo}>
            {(todo) => <PanelNote>{todo()}</PanelNote>}
          </Show>
        </div>

        <Show when={about().length > 0}>
          <PanelHeading>{shieldPanelCopy.channels()}</PanelHeading>
          <PanelList>
            <For each={about()}>
              {(id) => (
                <li>
                  <a
                    href={`/server/${props.server.id}/channel/${id}`}
                    onClick={() => props.onClose(false)}
                  >
                    {nameOf(id)}
                  </a>
                </li>
              )}
            </For>
          </PanelList>
        </Show>

        <Show when={hidden().length > 0}>
          <PanelHeading>{shieldPanelCopy.hidden()}</PanelHeading>
          <PanelList>
            <For each={hidden()}>
              {(channel) => (
                <li>
                  {shieldPanelCopy.mislabelled(
                    channel.name || seatCopy.unnamedChannel(),
                    !!channel.serverId,
                  )}
                </li>
              )}
            </For>
          </PanelList>
        </Show>

        <Switch>
          <Match
            when={offer() === "retry_server" || offer() === "retry_channels"}
          >
            <button
              type="button"
              class={actionClass}
              disabled={busy()}
              onClick={() => void retry()}
            >
              {busy() ? shieldPanelCopy.retrying() : shieldPanelCopy.retry()}
            </button>
          </Match>
          <Match when={offer() === "seat" && seats().kind === "no_seat"}>
            <SeatAskAction server={props.server} />
          </Match>
        </Switch>

        <PanelHeading>{shieldPanelCopy.checksTitle()}</PanelHeading>
        <PanelList>
          <For each={shieldPanelCopy.checks()}>{(line) => <li>{line}</li>}</For>
        </PanelList>
        <PanelHeading>{shieldPanelCopy.cantTitle()}</PanelHeading>
        <PanelList>
          <For each={shieldPanelCopy.cant()}>{(line) => <li>{line}</li>}</For>
        </PanelList>
      </div>
    </Portal>
  );
}

/** The note under the header: no seat, or a seat in some channels only. */
export function ProtectedServerSeatNote(props: { server: Server }) {
  const client = useClient();
  const notice = useSeatNotice(() => props.server);
  const [which, setWhich] = createSignal(false);
  const listId = createUniqueId();

  const some = () => {
    const n = notice();
    return n.kind === "some" ? n : undefined;
  };
  const names = (ids: string[]) =>
    ids.map(
      (id) => client().channels.get(id)?.name || seatCopy.unnamedChannel(),
    );

  return (
    <Switch>
      <Match when={notice().kind === "no_seat"}>
        <Note role="note" data-protected-seat="none">
          <span>{seatCopy.noSeat()}</span>
          <SeatAskAction server={props.server} />
        </Note>
      </Match>
      <Match when={some()}>
        {(n) => (
          <Note role="note" data-protected-seat="some">
            <span>
              {seatCopy.some(
                n().seated.length,
                n().seated.length + n().unseated.length,
              )}
            </span>
            <button
              type="button"
              class={actionClass}
              aria-expanded={which()}
              aria-controls={which() ? listId : undefined}
              onClick={() => setWhich((shown) => !shown)}
            >
              {which() ? seatCopy.hideWhich() : seatCopy.showWhich()}
            </button>
            <Show when={which()}>
              <div id={listId} class={whichClass}>
                <PanelHeading>{seatCopy.seatedTitle()}</PanelHeading>
                <PanelList>
                  <For each={names(n().seated)}>
                    {(name) => <li>{name}</li>}
                  </For>
                </PanelList>
                <PanelHeading>{seatCopy.unseatedTitle()}</PanelHeading>
                <PanelList>
                  <For each={names(n().unseated)}>
                    {(name) => <li>{name}</li>}
                  </For>
                </PanelList>
                <PanelNote>{seatCopy.othersHint()}</PanelNote>
              </div>
            </Show>
          </Note>
        )}
      </Match>
    </Switch>
  );
}

// The note and the panel show the same request: a new one is read by both.
const [askVersion, setAskVersion] = createSignal(0);

/** When this person joined, by the server's clock. */
const joinedAtMs = (server: Server): number | undefined =>
  server.member?.joinedAt?.getTime();

/** "Ask for a seat", and what became of it. */
function SeatAskAction(props: { server: Server }) {
  const client = useClient();
  const dayjs = useTime();
  const notice = useSeatNotice(() => props.server);
  // Kept with its server, so nothing shows under another one's name
  const [asking, setAsking] = createSignal<string | null>(null);
  const [failure, setFailure] = createSignal<{
    serverId: string;
    why: Exclude<SeatAskFailure, { kind: "wait" }>;
  } | null>(null);

  const closed = () => {
    const n = notice();
    return n.kind === "no_seat" ? n.closed : null;
  };
  const asked = () => {
    askVersion();
    // The store's clock moves by itself, so a day's wait ends without a press
    serverSnapshotsOf(client())?.reader.now();
    const me = client().user?.id;
    if (!me) return null;
    return seatAskedNow(
      readSeatAsked(
        seatAskStorage(),
        me,
        props.server.id,
        joinedAtMs(props.server),
      ),
      Date.now(),
    );
  };
  const failed = () => {
    const f = failure();
    return f?.serverId === props.server.id ? f.why : null;
  };

  async function ask() {
    const server = props.server;
    const c = client();
    const me = c.user?.id;
    if (asking() !== null || !me) return;
    const remember = (asked: SeatAsked) =>
      writeSeatAsked(seatAskStorage(), me, server.id, asked, {
        nowMs: Date.now(),
        joinedAtMs: joinedAtMs(server),
      });
    setFailure(null);
    setAsking(server.id);
    try {
      await server.requestSeat();
      remember(seatAskSent(Date.now()));
    } catch (error) {
      const why = seatAskFailure(error, Date.now());
      if (why.kind === "wait") {
        remember(why.asked);
      } else {
        setFailure({ serverId: server.id, why });
        // It says something else than this app knows: ask what holds now
        if (why.kind !== "failed") {
          serverSnapshotsOf(c)?.store.readNow(server.id);
        }
      }
    } finally {
      setAsking(null);
      setAskVersion((n) => n + 1);
    }
  }

  return (
    <div role="status" class={askClass}>
      <Switch
        fallback={
          <button
            type="button"
            class={actionClass}
            disabled={asking() !== null}
            onClick={() => void ask()}
          >
            {asking() === props.server.id ? seatCopy.asking() : seatCopy.ask()}
          </button>
        }
      >
        <Match when={closed()}>
          {(why) => <PanelNote>{seatCopy.closed(why())}</PanelNote>}
        </Match>
        <Match when={asked()}>
          {(a) => (
            <PanelNote>
              {a().sentAtMs === null
                ? seatCopy.wait(dayjs(a().againAtMs).format("lll"))
                : seatCopy.sent(dayjs(a().sentAtMs).format("lll"))}
            </PanelNote>
          )}
        </Match>
      </Switch>
      <Show when={failed()}>
        {(why) => <PanelNote>{seatAskFailureCopy(why())}</PanelNote>}
      </Show>
    </div>
  );
}

const shieldButton = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  flexShrink: 0,
  width: "32px",
  height: "32px",
  padding: 0,
  border: "none",
  borderRadius: "var(--borderRadius-full)",
  background: "transparent",
  // White on a server banner, the header's own colour elsewhere
  color: "inherit",
  cursor: "pointer",
  _hover: {
    background: "color-mix(in srgb, currentColor 12%, transparent)",
  },
  _focusVisible: {
    outline: "2px solid currentColor",
    outlineOffset: "-2px",
  },
});

const panelClass = css({
  zIndex: 999,
  display: "flex",
  flexDirection: "column",
  gap: "var(--gap-md)",
  width: "320px",
  maxWidth: "calc(100vw - 16px)",
  maxHeight: "min(70vh, 560px)",
  overflowY: "auto",
  padding: "var(--gap-lg)",
  borderRadius: "var(--borderRadius-md)",
  background: "var(--md-sys-color-surface-container)",
  color: "var(--md-sys-color-on-surface)",
  boxShadow: "0 0 3px var(--md-sys-color-shadow)",
  fontSize: "0.875rem",
  lineHeight: 1.4,
  overflowWrap: "anywhere",
  outline: "none",
});

const actionClass = css({
  alignSelf: "flex-start",
  padding: "var(--gap-sm) var(--gap-md)",
  borderRadius: "var(--borderRadius-full)",
  border: "none",
  background: "var(--md-sys-color-secondary-container)",
  color: "var(--md-sys-color-on-secondary-container)",
  font: "inherit",
  fontWeight: 600,
  cursor: "pointer",
  _focusVisible: {
    outline: "2px solid var(--md-sys-color-primary)",
    outlineOffset: "2px",
  },
  _disabled: {
    opacity: 0.6,
    cursor: "default",
  },
});

const askClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "var(--gap-sm)",
});

const whichClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "var(--gap-sm)",
  maxHeight: "30vh",
  overflowY: "auto",
});

const Note = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-sm)",
    flexShrink: 0,
    margin: "0 var(--gap-md) var(--gap-md)",
    padding: "var(--gap-md)",
    borderRadius: "var(--borderRadius-lg)",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
    fontSize: "0.8125rem",
    lineHeight: 1.4,
    overflowWrap: "anywhere",
  },
});

const PanelState = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-sm)",
    fontWeight: 600,
  },
});

const PanelText = styled("p", {
  base: {
    margin: 0,
    marginTop: "var(--gap-sm)",
  },
});

const PanelNote = styled("p", {
  base: {
    margin: 0,
    marginTop: "var(--gap-sm)",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

const PanelHeading = styled("div", {
  base: {
    fontWeight: 600,
  },
});

const PanelList = styled("ul", {
  base: {
    margin: 0,
    paddingInlineStart: "18px",
    listStyleType: "disc",
    "& a": {
      color: "var(--md-sys-color-primary)",
      textDecoration: "underline",
    },
  },
});
