/**
 * Who is out of a Protected server and not off every signed list yet, for the
 * "People and seats" part of its page: what is owed, one round of taking off
 * after another, and what can be said of the person just removed.
 *
 * Runs with nothing but Solid, so its spec runs it as it is.
 */
import { batch, createEffect, createMemo, createSignal, on } from "solid-js";

import type { ProtectedServerOwner } from "../../../../../client/protectedServerOwner";
import type {
  ServerLeftOut,
  ServerLeftOutReason,
} from "../../../../../client/protectedServerTypes";

import {
  type OwedRemoval,
  afterRound,
  owedPeople,
  stillNaming,
  stillOwed,
} from "./protectedServerPeople.ts";

export interface RemovalsPort {
  serverId: () => string;
  /** null: this device can't do the owner's work now. Reactive. */
  owner: () => Pick<
    ProtectedServerOwner,
    "readRemovals" | "removalsOwed" | "settleRemovals"
  > | null;
  /** The text channels shown. */
  channelIds: () => string[];
  /** The people on the list this device checked; null: it has none. */
  checked: (channelId: string) => readonly string[] | null;
  /** The server was heard at all. Reactive. */
  heard: () => boolean;
  /** After every round, whatever came of it. */
  settled: () => void;
}

export function createRemovals(port: RemovalsPort) {
  /** What the removals pressed on this page left open. */
  const [last, setLast] = createSignal<readonly OwedRemoval[]>([]);
  // Once for each opening, and once more when the server was heard: only then
  // is it known what to read. What can't be read is not asked for in a circle.
  const heard = createMemo(() => port.heard());
  createEffect(
    on([() => port.owner(), heard], ([owner]) =>
      owner?.readRemovals(port.serverId()),
    ),
  );
  // The logic knows it from the lists themselves, so also after a restart
  const removals = createMemo(
    () =>
      port.owner()?.removalsOwed(port.serverId()) ?? {
        channels: [],
        unread: [],
      },
  );
  const owed = createMemo(() => owedPeople(removals(), last(), port.checked));

  // -- one round after another -----------------------------------------------
  const [rounds, setRounds] = createSignal(0);
  const settling = () => rounds() > 0;
  const [why, setWhy] = createSignal<ReadonlyMap<string, ServerLeftOutReason>>(
    new Map(),
  );
  let before: Promise<unknown> = Promise.resolve();

  /**
   * Takes them off the lists, after the rounds pressed for earlier. Needs no
   * native window. `removed`: whom this page has just removed.
   */
  function settle(channelIds: string[], removed?: string): Promise<void> {
    const serverId = port.serverId();
    setRounds((n) => n + 1);
    const round = before.then(async () => {
      let left: ServerLeftOut[] | null = null;
      try {
        left =
          (await port
            .owner()
            ?.settleRemovals(
              serverId,
              channelIds,
              removed === undefined ? undefined : [removed],
            )) ?? null;
      } catch {
        // They are out already; only the lists are not updated
      }
      const open = left?.map((l) => l.channelId) ?? channelIds;
      batch(() => {
        setLast((was) => afterRound(was, channelIds, open, removed));
        setWhy((was) => {
          const next = new Map(was);
          for (const id of channelIds) next.delete(id);
          for (const l of left ?? []) next.set(l.channelId, l.why);
          return next;
        });
        setRounds((n) => n - 1);
      });
      port.settled();
    });
    before = round;
    return round;
  }

  // -- the person just removed -----------------------------------------------
  /** By name: their row may be gone by now. */
  const [gone, setGone] = createSignal<{
    userId: string;
    name: string;
    channelIds: string[];
  } | null>(null);

  function kicked(userId: string, name: string, channelIds: string[]) {
    return batch(() => {
      setGone({ userId, name, channelIds });
      setLast((was) => [
        ...was.filter((o) => o.userId !== userId),
        { userId, channelIds },
      ]);
      return settle(channelIds, userId);
    });
  }
  /** From "Try again": everyone who is owed, in all their channels. */
  const again = () =>
    settle([...new Set(owed().released.flatMap((o) => o.channelIds))]);

  // -- whom only an approved change takes off --------------------------------
  /** Whom "Take them off" was pressed for; nobody who came later. */
  const [chosen, setChosen] = createSignal<OwedRemoval[] | null>(null);
  const takeOff = createMemo(() => stillOwed(chosen() ?? [], owed().asks));
  createEffect(() => {
    if (chosen() !== null && takeOff().length === 0) setChosen(null);
  });

  return {
    /** Channels with a list that could not be read. */
    unread: () => removals().unread,
    /** Taken off by trying again. */
    released: () => owed().released,
    /** Left for a change the owner approves; a running round may do it yet. */
    asks: () => (settling() ? [] : owed().asks),
    settling,
    /** Why a channel was not done, by its id. */
    why,
    /**
     * The person just removed, and the channels whose list here still names
     * them or can't be read; null: nobody.
     */
    gone: createMemo(() => {
      const who = gone();
      return (
        who && {
          name: who.name,
          still: stillNaming(
            who.userId,
            who.channelIds,
            port.channelIds(),
            port.checked,
          ),
        }
      );
    }),
    forgetGone: () => setGone(null),
    kicked,
    again,
    takeOff,
    chosen: () => chosen() !== null,
    choose: () => setChosen(owed().asks),
    unchoose: () => setChosen(null),
  };
}
