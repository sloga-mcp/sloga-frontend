/**
 * "People and seats" of a Protected server: who is shown, in which order,
 * and what the owner's ticks come to.
 *
 * Two sources are kept apart: the list this device checked for a channel,
 * and the server's word. A tick shows the checked list where there is one;
 * where the two disagree the row says so. Nothing here decides whether a
 * change is safe: the owner's logic and native do.
 *
 * Pure: type imports only, run by `node --test`.
 */
import type { SeatsChange } from "../../../../../client/protectedServerOwner";
import type {
  ServerBatchProgress,
  ServerLeftOut,
  ServerLeftOutReason,
  ServerRemovalsOwed,
} from "../../../../../client/protectedServerTypes";

/** `GET /servers/:id/protected_members`, all pages read so far. */
export interface ServerSlots {
  slots: readonly {
    user_id: string;
    channels: readonly string[];
    cooldown_until?: string;
  }[];
  requests: readonly { user_id: string; at: string }[];
}

/** One member of the server as this app knows them. */
export interface ServerPerson {
  userId: string;
  bot: boolean;
  /** A Sloga staff account. */
  staff: boolean;
  /** Channels they can view, by the server's roles and permissions. */
  canView: readonly string[];
}

/** One protected text channel and the people on its checked list. */
export interface SeatChannel {
  channelId: string;
  /** null: this device has not checked a list of the channel. */
  checked: readonly string[] | null;
}

export type SeatStanding =
  | "none"
  /** On the checked list. */
  | "seated"
  /** Only the server says so, and this device has no list to compare. */
  | "not_checked"
  /** The server says so and the checked list does not name them. */
  | "server_only"
  /** On the checked list, but the server has already freed the seat. */
  | "leaving";

export type SeatBlock = "owner" | "bot" | "staff" | "cant_view" | "not_member";

export interface PersonSeat {
  channelId: string;
  standing: SeatStanding;
  /** Ticked before anything is changed. */
  held: boolean;
  /** Why they can't be given a seat here; null: they can. */
  block: SeatBlock | null;
}

export type PersonGroup = "owner" | "asked" | "seated" | "other";

export interface PersonRow {
  userId: string;
  group: PersonGroup;
  /** When they asked, while the request is open. */
  askedAt: string | null;
  /** Their old seat counts until then; null when it doesn't. */
  coolingUntil: string | null;
  member: boolean;
  seats: PersonSeat[];
}

const GROUPS: readonly PersonGroup[] = ["owner", "asked", "seated", "other"];

/**
 * Everybody once: the owner, then who waits for a seat (the longest first),
 * then who has one, then the other members. Someone with a seat who is not a
 * member any more, or whom this app has not loaded, is not left out.
 */
export function peopleRows(i: {
  ownerId: string;
  channels: readonly SeatChannel[];
  /** null: not answered. */
  server: ServerSlots | null;
  members: readonly ServerPerson[];
  nameOf: (userId: string) => string;
  nowMs: number;
}): PersonRow[] {
  const members = new Map(i.members.map((m) => [m.userId, m]));
  const slots = new Map((i.server?.slots ?? []).map((s) => [s.user_id, s]));
  const asked = new Map(
    (i.server?.requests ?? []).map((r) => [r.user_id, r.at]),
  );
  const ids = new Set([
    i.ownerId,
    ...asked.keys(),
    ...slots.keys(),
    ...i.channels.flatMap((c) => c.checked ?? []),
    ...members.keys(),
  ]);
  const rows = [...ids].map((userId): PersonRow => {
    const person = members.get(userId);
    const slot = slots.get(userId);
    const seats = i.channels.map((channel): PersonSeat => {
      const standing = seatStanding(
        channel.checked,
        userId,
        i.server === null
          ? null
          : slot?.channels.includes(channel.channelId) === true,
      );
      return {
        channelId: channel.channelId,
        standing,
        held:
          userId === i.ownerId ||
          standing === "seated" ||
          standing === "not_checked",
        block: seatBlock(userId, i.ownerId, person, channel.channelId),
      };
    });
    const has = seats.some((s) => s.standing !== "none");
    const until = Date.parse(slot?.cooldown_until ?? "");
    return {
      userId,
      group:
        userId === i.ownerId
          ? "owner"
          : asked.has(userId)
            ? "asked"
            : has
              ? "seated"
              : "other",
      askedAt: asked.get(userId) ?? null,
      coolingUntil:
        !has && until > i.nowMs ? (slot?.cooldown_until ?? null) : null,
      member: person !== undefined,
      seats,
    };
  });
  const names = new Map(rows.map((r) => [r.userId, i.nameOf(r.userId)]));
  return rows.sort(
    (a, b) =>
      GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) ||
      (a.group === "asked"
        ? (a.askedAt ?? "").localeCompare(b.askedAt ?? "")
        : 0) ||
      (names.get(a.userId) ?? "").localeCompare(names.get(b.userId) ?? "") ||
      a.userId.localeCompare(b.userId),
  );
}

/** `server`: the server says they have a seat there; null: it didn't say. */
function seatStanding(
  checked: readonly string[] | null,
  userId: string,
  server: boolean | null,
): SeatStanding {
  if (checked === null) return server === true ? "not_checked" : "none";
  if (!checked.includes(userId)) {
    return server === true ? "server_only" : "none";
  }
  return server === false ? "leaving" : "seated";
}

function seatBlock(
  userId: string,
  ownerId: string,
  person: ServerPerson | undefined,
  channelId: string,
): SeatBlock | null {
  if (userId === ownerId) return "owner";
  if (person === undefined) return "not_member";
  if (person.bot) return "bot";
  if (person.staff) return "staff";
  return person.canView.includes(channelId) ? null : "cant_view";
}

// ---------------------------------------------------------------------------
// The owner's ticks
// ---------------------------------------------------------------------------

/** What the owner changed so far: person, channel, ticked or not. */
export type SeatDraft = ReadonlyMap<string, ReadonlyMap<string, boolean>>;

export function seatTicked(
  draft: SeatDraft,
  userId: string,
  seat: PersonSeat,
): boolean {
  return draft.get(userId)?.get(seat.channelId) ?? seat.held;
}

/**
 * Whether the tick can be changed now. Taking a seat away is always
 * possible, the owner's own excepted; `addsPaused`: nobody new can get one
 * in the server's state.
 */
export function seatTickable(
  draft: SeatDraft,
  userId: string,
  seat: PersonSeat,
  addsPaused: boolean,
): boolean {
  if (seat.block === "owner") return false;
  if (seatTicked(draft, userId, seat) || seat.held) return true;
  return seat.block === null && !addsPaused;
}

/** An account that can't be given a seat in any channel, and why. */
export function neverSeated(row: PersonRow): "bot" | "staff" | null {
  const block = row.seats[0]?.block;
  return block === "bot" || block === "staff" ? block : null;
}

/** The channels with a box to tick: for such an account only what it has. */
export function seatsToTick(row: PersonRow): PersonSeat[] {
  return neverSeated(row) === null
    ? row.seats
    : row.seats.filter((s) => s.held);
}

/** The draft with these channels of one person ticked or not. */
export function withTicks(
  draft: SeatDraft,
  row: PersonRow,
  channelIds: readonly string[],
  on: boolean,
  addsPaused: boolean,
): SeatDraft {
  const mine = new Map(draft.get(row.userId));
  for (const seat of row.seats) {
    if (!channelIds.includes(seat.channelId)) continue;
    if (seatTicked(draft, row.userId, seat) === on) continue;
    if (!seatTickable(draft, row.userId, seat, addsPaused)) continue;
    if (seat.held === on) mine.delete(seat.channelId);
    else mine.set(seat.channelId, on);
  }
  const next = new Map(draft);
  if (mine.size === 0) next.delete(row.userId);
  else next.set(row.userId, mine);
  return next;
}

/**
 * What stays ticked after the work: only what belongs to a channel that did
 * not take the change. `leftOut` null: it isn't known, so all of it stays.
 */
export function draftAfter(
  draft: SeatDraft,
  leftOut: readonly Pick<ServerLeftOut, "channelId">[] | null,
): SeatDraft {
  if (leftOut === null) return draft;
  const open = new Set(leftOut.map((left) => left.channelId));
  const next = new Map<string, ReadonlyMap<string, boolean>>();
  for (const [userId, ticks] of draft) {
    const kept = [...ticks].filter(([channelId]) => open.has(channelId));
    if (kept.length > 0) next.set(userId, new Map(kept));
  }
  return next;
}

export interface SeatPlan {
  changes: SeatsChange[];
  /** People who get a seat somewhere, each counted once. */
  adds: number;
  /** People who lose one somewhere. Any of them needs a reason. */
  removes: number;
  /** People who get a seat and have none now, not even a cooling one. */
  newPeople: string[];
}

/**
 * The draft as one piece of work. A tick that says what is so already is no
 * change, also when that became so after the owner made it.
 */
export function seatPlan(
  rows: readonly PersonRow[],
  draft: SeatDraft,
  server: ServerSlots | null,
): SeatPlan {
  const slots = new Set(server?.slots.map((s) => s.user_id));
  const parts = new Map<string, SeatsChange>();
  const plan: SeatPlan = { changes: [], adds: 0, removes: 0, newPeople: [] };
  for (const row of rows) {
    let added = false;
    let removed = false;
    for (const seat of row.seats) {
      const on = seatTicked(draft, row.userId, seat);
      if (on === seat.held) continue;
      const { channelId } = seat;
      const part = parts.get(channelId) ?? { channelId, add: [], remove: [] };
      parts.set(channelId, part);
      if (on) {
        part.add.push(row.userId);
        added = true;
      } else {
        part.remove.push(row.userId);
        removed = true;
      }
    }
    if (added) plan.adds++;
    if (removed) plan.removes++;
    if (
      added &&
      !slots.has(row.userId) &&
      row.seats.every((s) => s.standing === "none")
    ) {
      plan.newPeople.push(row.userId);
    }
  }
  plan.changes = [...parts.values()];
  return plan;
}

/** Whom a plan gives a seat and whom it takes one from, each once. */
export function changedPeople(plan: Pick<SeatPlan, "changes">): {
  added: string[];
  removed: string[];
} {
  return {
    added: [...new Set(plan.changes.flatMap((c) => c.add))],
    removed: [...new Set(plan.changes.flatMap((c) => c.remove))],
  };
}

/** Seats missing for a plan; 0: enough, or the numbers aren't known. */
export function seatsMissing(
  plan: Pick<SeatPlan, "newPeople">,
  snapshot: { slot_cap: number | null; slots_used: number | null } | undefined,
): number {
  if (!snapshot || snapshot.slot_cap === null || snapshot.slots_used === null) {
    return 0;
  }
  const free = snapshot.slot_cap - snapshot.slots_used;
  return Math.max(0, plan.newPeople.length - Math.max(0, free));
}

/** The channels someone loses when they are removed from the server. */
export function seatsLost(row: PersonRow): string[] {
  return row.seats.filter((s) => s.standing !== "none").map((s) => s.channelId);
}

/** Someone without a seat any more, and the channels that still name them. */
export interface OwedRemoval {
  userId: string;
  channelIds: string[];
}

/**
 * What the logic says is owed, by person: `released` can be tried again,
 * `asks` needs a change the owner approves. `last`: what the removals pressed
 * here left open, named until a channel is read without that person. The
 * server has not said that their seat ended there, so that is the owner's to
 * approve; once it does, the logic names them and `released` has them.
 */
export function owedPeople(
  owed: ServerRemovalsOwed,
  last: readonly OwedRemoval[],
  checked: (channelId: string) => readonly string[] | null,
): { released: OwedRemoval[]; asks: OwedRemoval[] } {
  const released = new Map<string, Set<string>>();
  const asks = new Map<string, Set<string>>();
  const put = (to: typeof asks, userId: string, channelId: string) =>
    to.set(userId, (to.get(userId) ?? new Set()).add(channelId));
  for (const { channelId, userIds, byDialog } of owed.channels) {
    for (const id of userIds) put(released, id, channelId);
    for (const id of byDialog) put(asks, id, channelId);
  }
  for (const { userId, channelIds } of last) {
    for (const channelId of channelIds) {
      if (released.get(userId)?.has(channelId)) continue;
      if (checked(channelId)?.includes(userId) ?? true) {
        put(asks, userId, channelId);
      }
    }
  }
  const list = (from: typeof asks): OwedRemoval[] =>
    [...from].map(([userId, ids]) => ({ userId, channelIds: [...ids] }));
  return { released: list(released), asks: list(asks) };
}

/**
 * What stays open after a round over the channels `asked`, of which `left`
 * are not done. `userId`: the round was for this person alone.
 */
export function afterRound(
  open: readonly OwedRemoval[],
  asked: readonly string[],
  left: readonly string[],
  userId?: string,
): OwedRemoval[] {
  const done = new Set(asked.filter((id) => !left.includes(id)));
  return open
    .map((o) =>
      userId === undefined || o.userId === userId
        ? { ...o, channelIds: o.channelIds.filter((id) => !done.has(id)) }
        : o,
    )
    .filter((o) => o.channelIds.length > 0);
}

/**
 * The channels whose list this device holds still names someone, whatever the
 * servers say; of `lost`, where they had a seat, also those it can't read.
 */
export function stillNaming(
  userId: string,
  lost: readonly string[],
  channelIds: readonly string[],
  checked: (channelId: string) => readonly string[] | null,
): string[] {
  return [...new Set([...channelIds, ...lost])].filter(
    (id) => checked(id)?.includes(userId) ?? lost.includes(id),
  );
}

/** Of `chosen`, what is still owed now. */
export function stillOwed(
  chosen: readonly OwedRemoval[],
  now: readonly OwedRemoval[],
): OwedRemoval[] {
  return chosen
    .map(({ userId, channelIds }) => {
      const open = now.find((o) => o.userId === userId)?.channelIds ?? [];
      return { userId, channelIds: channelIds.filter((c) => open.includes(c)) };
    })
    .filter((o) => o.channelIds.length > 0);
}

/** The plan with these people taken off too, unless it seats them there. */
export function planTakingOff(
  plan: SeatPlan,
  people: readonly OwedRemoval[],
): SeatPlan {
  const parts = new Map(
    plan.changes.map((c) => [
      c.channelId,
      { ...c, add: [...c.add], remove: [...c.remove] },
    ]),
  );
  for (const { userId, channelIds } of people) {
    for (const channelId of channelIds) {
      const part = parts.get(channelId) ?? { channelId, add: [], remove: [] };
      if (part.add.includes(userId) || part.remove.includes(userId)) continue;
      parts.set(channelId, part);
      part.remove.push(userId);
    }
  }
  const changes = [...parts.values()];
  const removes = new Set(changes.flatMap((c) => c.remove)).size;
  return { ...plan, changes, removes };
}

/** Most other members drawn before the owner has to search. */
export const OTHER_ROWS_MAX = 100;

/** The rows to draw; people who wait or have a seat are never cut off. */
export function shownPeople(
  rows: readonly PersonRow[],
  matches: (userId: string) => boolean,
): { rows: PersonRow[]; cut: boolean } {
  const found = rows.filter((r) => matches(r.userId));
  const others = found.filter((r) => r.group === "other");
  return {
    rows: [
      ...found.filter((r) => r.group !== "other"),
      ...others.slice(0, OTHER_ROWS_MAX),
    ],
    cut: others.length > OTHER_ROWS_MAX,
  };
}

/**
 * Where "Continue" puts the focus: what is in the way, else the next thing to
 * do. Never the button that drops the changes, which can be the only one that
 * can be pressed.
 */
export function approvalFocus(at: {
  /** Seats too few for the change. */
  missing: number;
  locked: boolean;
  removes: number;
}): "warning" | "box" | "reason" | "approve" {
  if (at.missing > 0) return "warning";
  if (at.locked) return "box";
  return at.removes > 0 ? "reason" : "approve";
}

// ---------------------------------------------------------------------------
// The work itself
// ---------------------------------------------------------------------------

/**
 * Whether the focus may go to the result: only from nowhere, or from the
 * button that started the work. Someone who went on elsewhere stays there.
 */
export function mayTakeFocus(
  now: Element | null,
  startedBy: Element | null,
  body: Element | null,
): boolean {
  return now === null || now === body || now === startedBy;
}

export interface WorkView {
  done: number;
  total: number;
  /** Channels approved and still on their way. */
  waiting: string[];
  /** Left out, with a line of its own for each. */
  leftOut: ServerBatchProgress["leftOut"];
  /**
   * Left out only because the owner didn't say yes: one line for all of
   * them. `all`: the work had no other channel.
   */
  declined: { channelIds: string[]; all: boolean } | null;
  /** The same for those where nobody said no: it ended before. */
  notMade: { channelIds: string[]; all: boolean } | null;
  /** "Try again" sends what waits once more. */
  retry: boolean;
  /** It can be taken off the page: nothing is on its way any more. */
  hide: boolean;
}

/** What the page says of the owner's work; null: there is none. */
export function workView(p: ServerBatchProgress | undefined): WorkView | null {
  if (p === undefined || p.total === 0) return null;
  const together = (why: ServerLeftOutReason) => {
    const plain = p.leftOut.filter(
      (l) => l.why === why && !l.userIds?.length && !l.stillReading?.length,
    );
    const all = plain.length === p.total;
    return all || plain.length > 1
      ? { channelIds: plain.map((l) => l.channelId), all }
      : null;
  };
  const declined = together("not_approved");
  const notMade = together("not_made");
  const said = [declined, notMade].flatMap((g) => g?.channelIds ?? []);
  return {
    done: p.done.length,
    total: p.total,
    waiting: [...p.waiting],
    leftOut: p.leftOut.filter((l) => !said.includes(l.channelId)),
    declined,
    notMade,
    retry: p.waiting.length > 0,
    hide: p.waiting.length === 0,
  };
}
