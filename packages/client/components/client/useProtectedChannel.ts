/**
 * Protected channel hooks (W4 lane B6, plan 4.3 and D27).
 *
 * - `useProtectedShield(channelId)`: READ-ONLY. The design 9.1 shield
 *   from the main bridge's `protectedChannels` map plus the SDK flags. It
 *   sends no request, so chat windows and channel rows may call it freely.
 * - `useProtectedChannelOpen(channel)`: the open/refresh lifecycle (D8).
 *   Mounted ONCE, in `TextChannel.tsx` (lane C17). Chat windows never mount
 *   it (product choice 7); as a second guard it is a no-op outside the main
 *   window context.
 * - `useProtectedMessage(messageId)` / `useProtectedTimeline(channelId)`:
 *   read-only views of the bridge's `protectedViews` and
 *   `protectedTimelineMarkers` maps (D22).
 * - S5b: the shield reads the tank stage from `client.protTanks`;
 *   `noteProtTankRefusal` latches a `ProtTankFrozen` refusal as `Frozen`
 *   until the next tank read (contracts 22.1 item 3).
 * - `useProtectedServer(serverId)`: the shield of a Protected server, and
 *   what its screens need of the bridge. Sends nothing by itself.
 *
 * Chat windows are same-realm children of the main window
 * (`childWindow.ts`): every component inside them runs in the main realm
 * and reads the same bridge, so they show the same shield and views.
 *
 * The bridge methods are reached through the A1 `ProtectedUiApi` type and a
 * runtime shape check, never through bridge internals: a build whose bridge
 * has no protected surface (web, Electron, Android) reads "not capable"
 * and empty maps, which the shield turns into `not_available`.
 *
 * The decisions are small pure exported functions; the shield itself is
 * A2's `explainShield` + `shieldInputsFromView`, imported, not rewritten.
 * This module imports the client context, so `node --test` cannot load it
 * directly; `useProtectedChannel.test.ts` loads a type-stripped copy (the
 * pure functions) and scans the hook bodies.
 */
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  untrack,
} from "solid-js";

import type { Channel, Client } from "stoat.js";

import { useClient } from ".";
import type { E2EEBridge } from "./e2ee";
import { IS_OVERLAY_WINDOW, IS_POPOUT_WINDOW } from "./popout.ts";
import type { NativeListProblem } from "./protectedServerNative";
import {
  type ServerShieldChannel,
  type ServerShieldExplanation,
  explainServerShield,
} from "./protectedServerShield.ts";
import {
  protectedServerChecking,
  protectedShieldServer,
  serverOfChannel,
  serverSnapshotsOf,
} from "./protectedServerStore.ts";
import type { ServerBatchProgress } from "./protectedServerTypes";
import {
  type ProtTankRefusalLatch,
  type ShieldExplanation,
  effectiveTankStage,
  explainShield,
  isProtTankFrozenRefusal,
  PROT_TANK_REFUSAL_LATCH_MS,
  protTankRefusalRecheckInMs,
  ROSTER_MISMATCH_UNVERIFIED_MS,
  shieldInputsFromView,
} from "./protectedShield.ts";
import { REFRESH_INTERVAL_MS } from "./protectedTextPolicy.ts";
import type {
  ProtectedChannelView,
  ProtectedMessageView,
  ProtectedUiApi,
  TimelineMarker,
} from "./protectedTextTypes";
import { MAIN_CTX, useWindowCtx } from "./windowCtx.ts";

// ---------------------------------------------------------------------------
// Pure decisions
// ---------------------------------------------------------------------------

/** The shield plus what the pill panel needs from the same read. */
export type ProtectedShield = ShieldExplanation & {
  /** The manager's view; null while loading or with no bridge surface. */
  view: ProtectedChannelView | null;
  serverProtected: boolean;
  locallyPinned: boolean;
  capable: boolean;
};

const UI_METHODS = [
  "protectedTextCapable",
  "protectedOpen",
  "protectedClose",
] as const;

const UI_MAPS = [
  "protectedChannels",
  "protectedViews",
  "protectedTimelineMarkers",
] as const;

/**
 * The bridge's `ProtectedUiApi`, or null when the bridge is absent or has
 * no protected surface. Every method and map must be present.
 */
export function protectedUiOf(bridge: unknown): ProtectedUiApi | null {
  if (typeof bridge !== "object" || bridge === null) return null;
  const b = bridge as Record<string, unknown>;
  for (const m of UI_METHODS) if (typeof b[m] !== "function") return null;
  for (const m of UI_MAPS) {
    const map = b[m] as { get?: unknown } | null | undefined;
    if (typeof map?.get !== "function") return null;
  }
  return bridge as ProtectedUiApi;
}

/**
 * Binding (W4a audit HIGH 1): the server says protected only while the
 * channel object carries `protected: true` AND this session has not seen
 * the server strip it (the SDK's per-session latch).
 */
export function serverProtectedOf(
  isProtected: boolean,
  flagStripped: boolean,
): boolean {
  return isProtected === true && flagStripped !== true;
}

/**
 * S7 D9: whether this window is a structural shell, from the bridge's
 * `structuralShell()` (the Tauri main window; Electron and Android per
 * their native capability and the server flag; never iOS, web, popout or
 * overlay). False without a bridge surface or that method.
 */
export function structuralShellOf(ui: ProtectedUiApi | null): boolean {
  return (
    ui !== null &&
    typeof ui.structuralShell === "function" &&
    ui.structuralShell() === true
  );
}

/**
 * D3's notice split, notice only (never the state): a structural shell
 * whose bridge is merely off or unprovisioned gets `enable_e2ee`; every
 * other incapable case keeps `not_available`. An unknown status is not
 * "off". The `tauri` names here and in callers (`tauri`, `tauriE2eeOff`)
 * predate S7 and mean "structural shell" (`structuralShellOf`), not Tauri.
 */
export function tauriE2eeOffOf(i: {
  tauri: boolean;
  bridgePresent: boolean;
  capable: boolean;
  status: { enabled: boolean; published: boolean } | undefined;
}): boolean {
  if (!i.tauri || !i.bridgePresent || i.capable || !i.status) return false;
  return !i.status.enabled || !i.status.published;
}

/**
 * Milliseconds until the shield's age-dependent step 6 changes
 * (`roster_mismatch` turning `unverified`), or null when nothing is timed.
 */
export function shieldRecheckInMs(
  view: ProtectedChannelView | null | undefined,
  nowMs: number,
): number | null {
  const since = view?.rosterMismatchSinceMs ?? null;
  if (since === null || !Number.isFinite(since)) return null;
  const left = since + ROSTER_MISMATCH_UNVERIFIED_MS - nowMs;
  return left > 0 ? left : null;
}

/**
 * Whether this mount runs the D8 open/refresh lifecycle: only in the main
 * window context (chat windows are read-only, D27 / choice 7), only for a
 * server text channel the SDK holds protected or pinned.
 */
export function shouldRunOpenLifecycle(i: {
  windowCtxId: string;
  channelType: string | undefined;
  protectedOrPinned: boolean;
}): boolean {
  return (
    i.windowCtxId === MAIN_CTX.id &&
    !IS_POPOUT_WINDOW &&
    !IS_OVERLAY_WINDOW &&
    i.channelType === "TextChannel" &&
    i.protectedOrPinned === true
  );
}

/**
 * What a raw `GET /channels/:id` body says about `protected`. Only a channel
 * object for THIS id is a full object; anything else proves nothing and
 * must never latch a strip (a failed or foreign read is not a strip).
 */
export function rawProtectedRead(
  channelId: string,
  body: unknown,
): { apply: true; value: unknown } | { apply: false } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { apply: false };
  }
  const b = body as Record<string, unknown>;
  if (b._id !== channelId) return { apply: false };
  return { apply: true, value: b.protected };
}

/**
 * The D8 read: raw `GET /channels/:id`, then ALWAYS
 * `client.applyProtectedFlag(id, raw.protected, true)` for a body that is
 * this channel (one-way `true`, strip latch otherwise). A failed request
 * changes nothing. Never rejects.
 */
export async function readChannelProtectedFlag(
  client: Pick<Client, "api" | "applyProtectedFlag">,
  channelId: string,
): Promise<void> {
  let body: unknown;
  try {
    body = await client.api.get(`/channels/${channelId as ""}`);
  } catch {
    // Network, 403 or 404 (visibility loss, design 7.5): unknown, not a
    // strip. The next 60 s cycle tries again.
    return;
  }
  const read = rawProtectedRead(channelId, body);
  if (!read.apply) {
    console.warn("[protected] channel read ignored", { channelId });
    return;
  }
  client.applyProtectedFlag(channelId, read.value, true);
}

// ---------------------------------------------------------------------------
// S5b: `ProtTankFrozen` refusal latch (contracts 22.1 item 3, BR3)
// ---------------------------------------------------------------------------

/** Per channel id; `useProtectedShield` reads it via `effectiveTankStage`. */
const [tankRefusals, setTankRefusals] = createSignal<
  ReadonlyMap<string, ProtTankRefusalLatch>
>(new Map());

/**
 * Records a `ProtTankFrozen` refusal for `channelId`: the shield reads the
 * tank as `Frozen` until the next tank read (or the latch bound). Call it
 * from the catch of a protected send, react or pin; any other error is
 * ignored. In a Protected server its state is asked for at once: it says why.
 * Returns whether it latched.
 */
export function noteProtTankRefusal(
  client: Client | undefined,
  channelId: string,
  error: unknown,
  nowMs: number = Date.now(),
): boolean {
  if (!client || !channelId || !isProtTankFrozenRefusal(error)) return false;
  const latch: ProtTankRefusalLatch = {
    summary: client.protTanks.get(channelId) ?? null,
    atMs: nowMs,
  };
  setTankRefusals((prev) => {
    const next = new Map<string, ProtTankRefusalLatch>();
    for (const [id, l] of prev) {
      if (nowMs - l.atMs < PROT_TANK_REFUSAL_LATCH_MS) next.set(id, l);
    }
    next.set(channelId, latch);
    return next;
  });
  untrack(() => {
    const { serverId } = serverOfChannel(client, channelId);
    if (serverId && client.protectedServers.has(serverId)) {
      serverSnapshotsOf(client)?.store.readNow(serverId);
    }
  });
  return true;
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

type MaybeAccessor<T> = T | Accessor<T>;

function access<T>(v: MaybeAccessor<T>): T {
  return typeof v === "function" ? (v as Accessor<T>)() : v;
}

/** The bridge's protected surface, tracked through `useE2EE`. */
function useProtectedUi(): Accessor<ProtectedUiApi | null> {
  const client = useClient();
  // Re-read per access so a client switch picks up the new bridge.
  return () => protectedUiOf(client()?.e2ee);
}

/**
 * READ-ONLY design 9.1 shield for a channel (no requests). Null for a
 * channel that is neither server-protected nor pinned.
 */
export function useProtectedShield(
  channelId: MaybeAccessor<string | undefined>,
): Accessor<ProtectedShield | null> {
  const client = useClient();
  const ui = useProtectedUi();
  const [now, setNow] = createSignal(Date.now());

  const view = createMemo((): ProtectedChannelView | null => {
    const id = access(channelId);
    if (!id) return null;
    return ui()?.protectedChannels.get(id) ?? null;
  });

  // Re-evaluate exactly when step 6's grace runs out.
  createEffect(() => {
    const wait = shieldRecheckInMs(view(), Date.now());
    if (wait === null) return;
    const timer = setTimeout(() => setNow(Date.now()), wait + 1);
    onCleanup(() => clearTimeout(timer));
  });

  // S5b: re-evaluate when a `ProtTankFrozen` latch runs out.
  createEffect(() => {
    const id = access(channelId);
    const c = client();
    if (!id || !c) return;
    const wait = protTankRefusalRecheckInMs(
      tankRefusals().get(id),
      c.protTanks.get(id),
      Date.now(),
    );
    if (wait === null) return;
    const timer = setTimeout(() => setNow(Date.now()), wait + 1);
    onCleanup(() => clearTimeout(timer));
  });

  const shield = createMemo((): ProtectedShield | null => {
    const id = access(channelId);
    if (!id) return null;
    const c = client();
    if (!c) return null;

    const serverProtected = serverProtectedOf(
      c.channels.get(id)?.isProtected ?? false,
      c.isProtectedFlagStripped(id),
    );
    const locallyPinned = c.protectedPins.has(id);
    const api = ui();
    const capable = api?.protectedTextCapable() === true;
    const e2ee = c.e2ee as E2EEBridge | undefined;
    const status = e2ee?.status.get("state");
    const v = view();
    const server = protectedShieldServer(c, id);
    const timer = now();
    // The age of a snapshot is measured with the clock it was stamped with
    const nowMs =
      server === undefined ? Math.max(timer, Date.now()) : Date.now();
    const explanation = explainShield(
      shieldInputsFromView(
        v,
        {
          serverProtected,
          locallyPinned,
          capable,
          tauriE2eeOff: tauriE2eeOffOf({
            // tracked: the bridge's version counter re-runs this memo
            tauri: structuralShellOf(api),
            bridgePresent: !!e2ee,
            capable,
            status,
          }),
          // S5b: `client.protTanks` (L6a) plus the refusal latch
          tankStage: effectiveTankStage(
            c.protTanks.get(id),
            tankRefusals().get(id),
            nowMs,
          ),
          ...(server === undefined ? {} : { server }),
        },
        nowMs,
      ),
    );
    if (!explanation) return null;
    return { ...explanation, view: v, serverProtected, locallyPinned, capable };
  });
  return shield;
}

/** How long a finished batch is still shown. */
const BATCH_DONE_SHOWN_MS = 60_000;

/** Every channel is done: none waits and none was left out. */
const batchFinished = (p: ServerBatchProgress): boolean =>
  p.done.length > 0 && p.waiting.length === 0 && p.leftOut.length === 0;

/** Finished batches whose end is already on its way. */
const endingBatches = new WeakSet<ServerBatchProgress>();

/**
 * Takes a finished batch off the screens a minute after it was first shown,
 * and out of the storage it would come back from. Another batch that came
 * meanwhile is left alone.
 */
function endBatchLater(bridge: E2EEBridge, batch: ServerBatchProgress): void {
  if (endingBatches.has(batch)) return;
  endingBatches.add(batch);
  setTimeout(() => {
    const { serverId } = batch;
    const shown = bridge.protectedServerBatches;
    if (shown.get(serverId) !== batch) return;
    const owner = bridge.protectedServerOwner();
    // A new channel's result can stand in front of a batch that is not over
    const stored = owner?.progress(serverId) ?? null;
    if (stored !== null && !batchFinished(stored)) {
      shown.set(serverId, stored);
      return;
    }
    owner?.dismiss(serverId);
    shown.delete(serverId);
  }, BATCH_DONE_SHOWN_MS);
}

export interface ProtectedServerView {
  /**
   * The shield with its reason and the channels it is about; null for a
   * server this device doesn't hold as Protected.
   */
  shield: Accessor<ServerShieldExplanation | null>;
  /** Why this device's list of Protected servers is not read yet. */
  protectedServerCheck: Accessor<NativeListProblem | undefined>;
  /**
   * How far the owner's work on this server is; undefined without any. A
   * finished one goes after a minute, one with a channel left out stays.
   */
  protectedServerBatch: Accessor<ServerBatchProgress | undefined>;
  /** One refresh of a channel, now. */
  retryNow(channelId: string): void;
  /** Reads what this device's store holds again, and this server. */
  retryProtectedServerList(): Promise<void>;
}

/** View of a Protected server: it sends nothing by itself. */
export function useProtectedServer(
  serverId: MaybeAccessor<string | undefined>,
): ProtectedServerView {
  const client = useClient();
  const ui = useProtectedUi();
  const bridge = () => client()?.e2ee as E2EEBridge | undefined;
  const [now, setNow] = createSignal(Date.now());

  /** The id, only while this device holds the server as Protected. */
  const pinned = createMemo((): string | null => {
    const id = access(serverId);
    return id && client()?.protectedServers.has(id) ? id : null;
  });

  /**
   * Every held channel tied to the server, whoever ties it: the server's list,
   * this device's memory, the channel itself (threads too) or the snapshot.
   */
  const channelsOf = (
    c: Client,
    id: string,
  ): { channel: Channel; listed: boolean }[] => {
    const server = c.servers.get(id);
    if (!server) return [];
    const all = new Map<string, { channel: Channel; listed: boolean }>();
    const add = (channel: Channel | undefined, listed: boolean) => {
      if (channel && !all.has(channel.id)) {
        all.set(channel.id, { channel, listed });
      }
    };
    for (const channel of server.channels) add(channel, true);
    for (const channel of server.mislabelledChannels) add(channel, false);
    for (const channel of server.unlistedChannels) add(channel, false);
    const snapshot = serverSnapshotsOf(c)?.reader.snapshotOf(id);
    for (const ids of [snapshot?.channels.keys(), snapshot?.unreadable]) {
      for (const channelId of ids ?? []) add(c.channels.get(channelId), false);
    }
    return [...all.values()];
  };

  // A wrong member list turns red by time alone, in any of the channels.
  createEffect(() => {
    const id = pinned();
    const c = client();
    if (!id || !c) return;
    now();
    const at = Date.now();
    const waits = channelsOf(c, id)
      .map(({ channel }) =>
        shieldRecheckInMs(ui()?.protectedChannels.get(channel.id), at),
      )
      .filter((ms) => ms !== null);
    if (waits.length === 0) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(...waits) + 1);
    onCleanup(() => clearTimeout(timer));
  });

  const shield = createMemo((): ServerShieldExplanation | null => {
    const id = pinned();
    const c = client();
    if (!id || !c) return null;
    now();
    const nowMs = Date.now();
    const api = ui();
    const capable = api?.protectedTextCapable() === true;

    const channels = channelsOf(c, id).map(
      ({ channel, listed }): ServerShieldChannel => ({
        channel,
        listed,
        shield: shieldInputsFromView(
          api?.protectedChannels.get(channel.id),
          {
            serverProtected: serverProtectedOf(
              channel.isProtected,
              c.isProtectedFlagStripped(channel.id),
            ),
            locallyPinned: c.protectedPins.has(channel.id),
            capable,
            tankStage: effectiveTankStage(
              c.protTanks.get(channel.id),
              tankRefusals().get(channel.id),
              nowMs,
            ),
            server: protectedShieldServer(c, channel.id),
          },
          nowMs,
        ),
      }),
    );
    return explainServerShield(
      {
        serverId: id,
        pinned: true,
        storeFailed: c.protectedServers.storeFailed,
        gate: protectedServerChecking(c, id) ? "checking" : "open",
        canBind: bridge()?.protectedServerCanBind() === true,
        snapshot: serverSnapshotsOf(c)?.reader.snapshotOf(id),
        channels,
      },
      nowMs,
    );
  });

  const batch = createMemo((): ServerBatchProgress | undefined => {
    const id = access(serverId);
    return id ? bridge()?.protectedServerBatches.get(id) : undefined;
  });
  createEffect(() => {
    const b = bridge();
    const p = batch();
    if (b && p && batchFinished(p)) endBatchLater(b, p);
  });

  return {
    shield,
    protectedServerCheck: () => bridge()?.protectedServerCheck.get("state"),
    protectedServerBatch: batch,
    retryNow: (channelId) => bridge()?.retryNow(channelId),
    retryProtectedServerList: async () => {
      await bridge()?.retryProtectedServerList();
      const c = client();
      const id = pinned();
      // With a new snapshot the store is asked about this server again
      if (c && id) serverSnapshotsOf(c)?.store.readNow(id);
    },
  };
}

/**
 * The D8 open/refresh lifecycle for the channel shown in the main view:
 * `protectedOpen` (manager refresh + its 60 s loop), the raw channel read
 * now and every 60 s with `applyProtectedFlag` after each, and
 * `protectedClose` on leave. Mount once, in `TextChannel.tsx`; never in a
 * chat window.
 */
export function useProtectedChannelOpen(
  channel: MaybeAccessor<Channel | undefined>,
): void {
  const client = useClient();
  const ui = useProtectedUi();
  const windowCtxId = useWindowCtx().id;

  // A string key, so a pin landing on an already protected channel (or any
  // other tracked change) does not close and reopen the lifecycle.
  const target = createMemo((): string | null => {
    const ch = access(channel);
    const c = client();
    if (!ch || !c) return null;
    const run = shouldRunOpenLifecycle({
      windowCtxId,
      channelType: ch.type,
      protectedOrPinned: c.isProtectedChannel(ch.id),
    });
    return run ? ch.id : null;
  });

  createEffect(
    on(
      target,
      (id) => {
        const c = client();
        if (!id || !c) return;
        let alive = true;
        let inFlight = false;

        const read = () => {
          if (!alive || inFlight) return;
          inFlight = true;
          void readChannelProtectedFlag(c, id).finally(() => {
            inFlight = false;
          });
        };

        const api = ui();
        try {
          api?.protectedOpen(id);
        } catch {
          console.error("[protected] open failed", { channelId: id });
        }
        read();
        const timer = setInterval(read, REFRESH_INTERVAL_MS);

        onCleanup(() => {
          alive = false;
          clearInterval(timer);
          try {
            api?.protectedClose(id);
          } catch {
            console.error("[protected] close failed", { channelId: id });
          }
        });
      },
      { defer: false },
    ),
  );
}

/**
 * READ-ONLY decrypted view (or marker) for a protected message; null when
 * the bridge has none (no bridge surface, or not requested yet).
 */
export function useProtectedMessage(
  messageId: MaybeAccessor<string | undefined>,
): Accessor<ProtectedMessageView | null> {
  const ui = useProtectedUi();
  const view = createMemo(() => {
    const id = access(messageId);
    if (!id) return null;
    return ui()?.protectedViews.get(id) ?? null;
  });
  return view;
}

const NO_MARKERS: readonly TimelineMarker[] = Object.freeze([]);

/** READ-ONLY local timeline markers for a channel (D22). */
export function useProtectedTimeline(
  channelId: MaybeAccessor<string | undefined>,
): Accessor<readonly TimelineMarker[]> {
  const ui = useProtectedUi();
  const markers = createMemo(() => {
    const id = access(channelId);
    if (!id) return NO_MARKERS;
    return ui()?.protectedTimelineMarkers.get(id) ?? NO_MARKERS;
  });
  return markers;
}
