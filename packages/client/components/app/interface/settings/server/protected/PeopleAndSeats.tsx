import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  on,
  onCleanup,
  onMount,
  untrack,
} from "solid-js";

import { css } from "styled-system/css";
import { styled } from "styled-system/jsx";

import {
  reasonProblemCopy,
  removalReasonHintCopy,
} from "@revolt/client/protectedCopy";
import {
  AUDIT_LOG_REASON_MAX_CHARS,
  reasonRefusal,
  validReason,
} from "@revolt/client/protectedRemovalReasonPolicy";
import {
  devicesCopy,
  leftOutCopy,
  peopleCopy,
  serverPageCopy,
} from "@revolt/client/protectedServerCopy";
import type { ServerLeftOutReason } from "@revolt/client/protectedServerTypes";
import { StorageMemberLookups } from "@revolt/client/protectedStorageMembers";
import { useTime } from "@revolt/i18n";
import { useModals } from "@revolt/modal";
import { Avatar } from "@revolt/ui/components/design/Avatar";
import { Button } from "@revolt/ui/components/design/Button";
import { Symbol as MaterialSymbol } from "@revolt/ui/components/utils/Symbol";

import { PersonFacts } from "./Identity";
import {
  Box,
  Buttons,
  Failure,
  Field,
  Heading,
  Name,
  NameList,
  Note,
  Section,
  Subheading,
  Tick,
} from "./parts";
import {
  type OwedRemoval,
  type PersonGroup,
  type PersonRow,
  type PersonSeat,
  type SeatDraft,
  type ServerPerson,
  type ServerSlots,
  approvalFocus,
  changedPeople,
  draftAfter,
  neverSeated,
  peopleRows,
  planTakingOff,
  seatPlan,
  seatTickable,
  seatTicked,
  seatsLost,
  seatsMissing,
  seatsToTick,
  shownPeople,
  withTicks,
} from "./protectedServerPeople";
import { createRemovals } from "./removals";
import type { ServerPage } from "./useServerPage";

/**
 * "People and seats", for the owner: everybody in one list with a tick per
 * text channel. The ticks are a draft; "Review and approve" makes one piece
 * of work of them, and native shows and signs it.
 */
export function PeopleAndSeats(props: { page: ServerPage }) {
  const page = () => props.page;
  const { openModal } = useModals();
  const changesId = createUniqueId();

  // -- who there is ---------------------------------------------------------
  const [slots, setSlots] = createSignal<ServerSlots | null>(null);
  const [next, setNext] = createSignal<string | undefined>();
  const [loading, setLoading] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  let generation = 0;

  async function load(after?: string) {
    const mine = ++generation;
    setLoading(true);
    try {
      const answer = await page().server().fetchProtectedMembers(after);
      if (mine !== generation) return;
      const before = after === undefined ? [] : (slots()?.requests ?? []);
      setSlots({
        slots: answer.slots,
        requests: [...before, ...answer.requests],
      });
      setNext(answer.next_requests);
      setFailed(false);
    } catch {
      if (mine === generation) setFailed(true);
    } finally {
      if (mine === generation) setLoading(false);
    }
  }
  const [membersFailed, setMembersFailed] = createSignal(false);
  async function loadAll() {
    setMembersFailed(false);
    await Promise.all([
      load(),
      page()
        .server()
        .syncMembers()
        .catch(() => setMembersFailed(true)),
    ]);
  }
  onMount(() => void loadAll());
  onCleanup(() => generation++);
  // A seat was given, freed or asked for: the server's list is read again
  createEffect(
    on(
      () => page().snapshot()?.fetchedAt,
      () => void load(),
      { defer: true },
    ),
  );

  const seatChannels = createMemo(() =>
    page()
      .channels()
      .map((c) => ({ channelId: c.id, checked: page().checked(c.id) })),
  );
  const members = createMemo((): ServerPerson[] => {
    const serverId = page().server().id;
    const channels = page().channels();
    return page()
      .client()
      .serverMembers.filter((m) => m.id.server === serverId)
      .map((m) => ({
        userId: m.id.user,
        bot: !!m.user?.bot,
        staff: m.user?.privileged === true,
        canView: channels
          .filter((c) => m.hasPermission(c, "ViewChannel"))
          .map((c) => c.id),
      }));
  });
  const rows = createMemo(() =>
    peopleRows({
      ownerId: page().server().ownerId,
      channels: seatChannels(),
      server: slots(),
      members: members(),
      nameOf: (id) => page().person(id).name,
      nowMs: Date.now(),
    }),
  );

  const [query, setQuery] = createSignal("");
  const shown = createMemo(() => {
    const search = query().trim().toLowerCase();
    return shownPeople(rows(), (id) => {
      if (!search) return true;
      const { name, username, nickname } = page().person(id);
      return `${name}\n${username ?? ""}\n${nickname ?? ""}\n${id}`
        .toLowerCase()
        .includes(search);
    });
  });

  // People this app has never loaded: each asked for once, a few at a time
  const lookups = new StorageMemberLookups((id) =>
    page().client().users.fetch(id),
  );
  createEffect(() => {
    const ids = shown().rows.map((r) => r.userId);
    untrack(() =>
      lookups.ask(ids.filter((id) => !page().client().users.get(id))),
    );
    onCleanup(() => lookups.stop());
  });

  // -- the ticks ------------------------------------------------------------
  const [draft, setDraft] = createSignal<SeatDraft>(new Map());
  const [reason, setReason] = createSignal("");
  const [reasonProblem, setReasonProblem] = createSignal<string | null>(null);

  /** Who is out and not off every list yet. */
  const removals = createRemovals({
    serverId: () => page().server().id,
    owner: () => page().owner(),
    channelIds: () =>
      page()
        .channels()
        .map((c) => c.id),
    checked: (id) => page().checked(id),
    heard: () => page().snapshot() !== undefined,
    settled: () => void load(),
  });
  const plan = createMemo(() =>
    planTakingOff(seatPlan(rows(), draft(), slots()), removals.takeOff()),
  );
  const missing = () => seatsMissing(plan(), page().snapshot());
  const changed = createMemo(() => changedPeople(plan()));
  const names = (ids: readonly string[]) =>
    peopleCopy.names(ids.map((id) => page().named(id)));
  /** Added, and not shown as compared. Bots have no codes. */
  const notCompared = () =>
    changed().added.filter((id) => {
      const state = page().codes(id);
      return state !== null && state !== "compared";
    });
  const addsPaused = () => page().snapshot()?.state !== "active";
  const locked = () => page().busy() || page().owner() === null;

  function tick(row: PersonRow, channelIds: string[], on: boolean) {
    if (locked()) return;
    setDraft(withTicks(draft(), row, channelIds, on, addsPaused()));
  }
  function discard() {
    setDraft(new Map());
    removals.unchoose();
    setReason("");
    setReasonProblem(null);
  }

  /** From a press: one change of all ticked channels, one native review. */
  async function approve() {
    const { changes, removes } = plan();
    if (locked() || changes.length === 0 || missing() > 0) return;
    setReasonProblem(null);
    removals.forgetGone();
    let why: string | undefined;
    if (removes > 0) {
      const check = validReason(reason(), "header");
      if (!check.ok) {
        setReasonProblem(
          reasonProblemCopy(check.why, AUDIT_LOG_REASON_MAX_CHARS),
        );
        return;
      }
      why = check.reason;
    }
    const serverId = page().server().id;
    const leftOut = await page().work((o) =>
      o.changeSeats(serverId, changes, why),
    );
    // The ticks of a channel that did not take the change stay, and the reason
    const rest = draftAfter(draft(), leftOut);
    const open = leftOut === null || leftOut.length > 0;
    if (rest.size === 0 && !(removals.chosen() && open)) discard();
    else setDraft(rest);
    void load();
  }

  // The sum of the changes stays in view while the owner goes on ticking;
  // the reason and the approval are under the list
  const [approval, setApproval] = createSignal<HTMLDivElement>();
  const [approvalSeen, setApprovalSeen] = createSignal(false);
  createEffect(() => {
    const box = approval();
    if (!box) return;
    const seen = new IntersectionObserver((entries) =>
      setApprovalSeen(entries.at(-1)?.isIntersecting === true),
    );
    seen.observe(box);
    onCleanup(() => seen.disconnect());
  });
  function toApproval() {
    const box = approval();
    if (!box) return;
    box.scrollIntoView({ block: "end" });
    const to = approvalFocus({
      missing: missing(),
      locked: locked(),
      removes: plan().removes,
    });
    const at =
      to === "box"
        ? box
        : box.querySelector<HTMLElement>(
            to === "warning"
              ? "[data-too-many]"
              : to === "reason"
                ? "input"
                : "[data-approve] button",
          );
    (at ?? box).focus({ preventScroll: true });
  }

  const groupTitle = (group: PersonGroup): string | null => {
    switch (group) {
      case "owner":
        return null;
      case "asked":
        return peopleCopy.askedTitle();
      case "seated":
        return peopleCopy.seatedTitle();
      case "other":
        return peopleCopy.othersTitle();
      default: {
        const _exhaustive: never = group;
        return null;
      }
    }
  };
  const inGroup = (group: PersonGroup) =>
    shown().rows.filter((r) => r.group === group);

  return (
    <Section data-protected-server-people>
      <Heading>{peopleCopy.title()}</Heading>
      <Note>{peopleCopy.intro()}</Note>
      <SeatNumbers page={page()} />
      <Note>{peopleCopy.cooling()}</Note>
      <Show when={page().snapshot() && addsPaused()}>
        <Note>{peopleCopy.addsPaused()}</Note>
      </Show>
      <Show when={page().channels().length === 0}>
        <Note>{peopleCopy.noChannels()}</Note>
      </Show>
      <Show when={loading() && slots() === null}>
        <Note role="status">{peopleCopy.loading()}</Note>
      </Show>
      <Show when={failed() || membersFailed()}>
        <Failure role="alert">{peopleCopy.loadFailed()}</Failure>
        <Buttons>
          <Button
            variant="tonal"
            isDisabled={loading()}
            onPress={() => void loadAll()}
          >
            {serverPageCopy.tryAgain()}
          </Button>
        </Buttons>
      </Show>

      <Show when={removals.gone()}>
        {(who) => (
          <div role="status">
            <Show
              when={who().still.length > 0}
              fallback={<Note>{peopleCopy.kicked(who().name)}</Note>}
            >
              <Note>{peopleCopy.kickedStill(who().name)}</Note>
              <NameList
                items={who().still.map((id) => ({
                  name: page().channelName(id),
                }))}
              />
            </Show>
          </div>
        )}
      </Show>
      <Show when={removals.unread().length > 0}>
        <Note>{devicesCopy.reviewUnread()}</Note>
        <NameList
          items={removals.unread().map((id) => ({
            name: page().channelName(id),
          }))}
        />
      </Show>
      <Show when={removals.asks().length > 0}>
        <Box role="group" data-protected-server-asks>
          <Subheading>{peopleCopy.askTitle()}</Subheading>
          <Note>{peopleCopy.askNote()}</Note>
          <OwedList
            page={page()}
            people={removals.asks()}
            why={removals.why()}
          />
          <Buttons>
            <Button
              variant="tonal"
              isDisabled={locked() || removals.chosen()}
              onPress={() => removals.choose()}
            >
              {peopleCopy.askTakeOff()}
            </Button>
          </Buttons>
        </Box>
      </Show>
      <Show when={removals.released().length > 0}>
        <Box role="group" data-protected-server-owed>
          <Subheading>{peopleCopy.owedTitle()}</Subheading>
          <Note>{peopleCopy.owedNote()}</Note>
          <OwedList
            page={page()}
            people={removals.released()}
            why={removals.why()}
          />
          <Show
            when={!removals.settling()}
            fallback={<Note role="status">{peopleCopy.owedRunning()}</Note>}
          >
            <Buttons>
              <Button
                variant="tonal"
                isDisabled={locked()}
                onPress={() => void removals.again()}
              >
                {serverPageCopy.tryAgain()}
              </Button>
            </Buttons>
          </Show>
        </Box>
      </Show>

      <Field
        type="search"
        label={peopleCopy.search()}
        value={query()}
        onInput={setQuery}
      />
      <Note>{peopleCopy.codesFirst()}</Note>
      <Show when={shown().rows.length === 0}>
        <Note role="status">{peopleCopy.noResults()}</Note>
      </Show>
      <For each={["owner", "asked", "seated", "other"] as const}>
        {(group) => (
          <Show when={inGroup(group).length > 0}>
            <Show when={groupTitle(group)}>
              {(title) => <Subheading>{title()}</Subheading>}
            </Show>
            <Show when={group === "asked"}>
              <Note>{peopleCopy.askedNote()}</Note>
            </Show>
            <For each={inGroup(group).map((r) => r.userId)}>
              {(userId) => (
                <Show when={rows().find((r) => r.userId === userId)}>
                  {(row) => (
                    <Person
                      page={page()}
                      row={row()}
                      draft={draft()}
                      addsPaused={addsPaused()}
                      locked={locked()}
                      onTick={(ids, on) => tick(row(), ids, on)}
                      onCompare={() =>
                        openModal({
                          type: "e2ee_verify",
                          peerUserId: userId,
                          // Without it the screen offers to turn off the
                          // encryption of a private chat
                          context: "server",
                        })
                      }
                      onKicked={(ids) =>
                        void removals.kicked(
                          userId,
                          page().person(userId).name,
                          ids,
                        )
                      }
                    />
                  )}
                </Show>
              )}
            </For>
            <Show when={group === "asked" && next()}>
              {(after) => (
                <Buttons>
                  <Button
                    variant="text"
                    isDisabled={loading()}
                    onPress={() => void load(after())}
                  >
                    {peopleCopy.askedMore()}
                  </Button>
                </Buttons>
              )}
            </Show>
          </Show>
        )}
      </For>
      <Show when={shown().cut}>
        <Note>{peopleCopy.more()}</Note>
      </Show>

      <Show when={plan().changes.length > 0}>
        <div
          class={changesClass}
          role="group"
          aria-labelledby={changesId}
          data-protected-server-changes
        >
          <div class={changesHeadClass}>
            <Subheading id={changesId}>{peopleCopy.changesTitle()}</Subheading>
            <span class={approvalSeen() ? hiddenClass : undefined}>
              <Button variant="tonal" size="small" onPress={toApproval}>
                {peopleCopy.toApproval()}
              </Button>
            </span>
          </div>
          <Note role="status">
            {peopleCopy.totals(
              plan().changes.length,
              plan().adds,
              plan().removes,
            )}
          </Note>
          <Show when={changed().added.length > 0}>
            <Note>{peopleCopy.addedNames(names(changed().added))}</Note>
          </Show>
          <Show when={changed().removed.length > 0}>
            <Note>{peopleCopy.removedNames(names(changed().removed))}</Note>
          </Show>
        </div>
        <Box
          ref={setApproval}
          tabIndex={-1}
          role="group"
          aria-labelledby={changesId}
          data-protected-server-draft
        >
          <Show when={plan().adds > 0}>
            <Note>{peopleCopy.addWarning()}</Note>
          </Show>
          <Show when={notCompared().length > 0}>
            <Note>{peopleCopy.addNotCompared(names(notCompared()))}</Note>
          </Show>
          <Show when={plan().removes > 0}>
            <Field
              label={peopleCopy.reasonLabel()}
              value={reason()}
              onInput={setReason}
              maxLength={AUDIT_LOG_REASON_MAX_CHARS}
              hint={peopleCopy.reasonHint()}
              problem={reasonProblem()}
              disabled={locked()}
            />
          </Show>
          <Show when={missing() > 0}>
            <Failure role="alert" tabIndex={-1} data-too-many>
              {peopleCopy.tooMany(missing())}
            </Failure>
          </Show>
          <Note>{peopleCopy.approveNote()}</Note>
          <Buttons>
            <span class={css({ display: "contents" })} data-approve>
              <Button
                variant="filled"
                isDisabled={locked() || missing() > 0}
                onPress={() => void approve()}
              >
                {peopleCopy.approve()}
              </Button>
            </span>
            <Button variant="text" isDisabled={page().busy()} onPress={discard}>
              {peopleCopy.discard()}
            </Button>
          </Buttons>
        </Box>
      </Show>
    </Section>
  );
}

/** People and the channels they are not taken off yet. */
function OwedList(props: {
  page: ServerPage;
  people: readonly OwedRemoval[];
  why?: ReadonlyMap<string, ServerLeftOutReason>;
}) {
  const channels = (userId: string) =>
    props.people.find((o) => o.userId === userId)?.channelIds ?? [];
  return (
    <For each={props.people.map((o) => o.userId)}>
      {(userId) => (
        <div>
          <Name>{props.page.person(userId).name}</Name>
          <PersonFacts page={props.page} userId={userId} />
          <NameList
            items={channels(userId).map((id) => {
              const why = props.why?.get(id);
              return {
                name: props.page.channelName(id),
                note:
                  why === undefined
                    ? undefined
                    : leftOutCopy(why, props.page.phoneCantRestore()),
              };
            })}
          />
        </div>
      )}
    </For>
  );
}

/** Seats used and offered, by the server. */
function SeatNumbers(props: { page: ServerPage }) {
  const numbers = () => {
    const s = props.page.snapshot();
    return s && s.slot_cap !== null && s.slots_used !== null
      ? { used: s.slots_used, cap: s.slot_cap }
      : null;
  };
  return (
    <Show when={numbers()} fallback={<Note>{peopleCopy.usedUnknown()}</Note>}>
      {(n) => <Name>{peopleCopy.used(n().used, n().cap)}</Name>}
    </Show>
  );
}

/** One person: closed a line, open a tick per channel and the way out. */
function Person(props: {
  page: ServerPage;
  row: PersonRow;
  draft: SeatDraft;
  addsPaused: boolean;
  locked: boolean;
  onTick: (channelIds: string[], on: boolean) => void;
  onCompare: () => void;
  onKicked: (channelIds: string[]) => void;
}) {
  const [open, setOpen] = createSignal(false);
  const who = () => props.page.person(props.row.userId);
  const isOwner = () => props.row.group === "owner";
  const ticked = () =>
    props.row.seats.filter((s) => seatTicked(props.draft, props.row.userId, s))
      .length;
  const all = () => seatsToTick(props.row).map((s) => s.channelId);
  const never = () => neverSeated(props.row);

  const dayjs = useTime();
  /** The day and the minute; null: there is none, or it can't be read. */
  function time(iso: string | null): string | null {
    if (iso === null) return null;
    return Number.isNaN(Date.parse(iso)) ? null : dayjs(iso).format("lll");
  }

  const line = () => {
    if (isOwner()) return peopleCopy.ownerSeats();
    if (props.draft.has(props.row.userId)) return peopleCopy.changed();
    const until = time(props.row.coolingUntil);
    return until === null
      ? peopleCopy.channelCount(ticked())
      : peopleCopy.coolingUntil(until);
  };
  const asked = () => time(props.row.askedAt);

  const seatNote = (seat: PersonSeat): string | null => {
    switch (seat.standing) {
      case "not_checked":
        return peopleCopy.notChecked();
      case "server_only":
        return peopleCopy.serverOnly();
      case "leaving":
        return peopleCopy.leaving();
      case "seated":
      case "none":
        break;
      default: {
        const _exhaustive: never = seat.standing;
      }
    }
    switch (seat.block) {
      case "not_member":
        return peopleCopy.notMember();
      case "cant_view":
        return peopleCopy.cantView();
      // Said once above the channels
      case "bot":
      case "staff":
      case "owner":
      case null:
        return null;
      default: {
        const _exhaustive: never = seat.block;
        return null;
      }
    }
  };

  return (
    <Box class={personBoxClass}>
      <button
        type="button"
        class={personClass}
        aria-expanded={isOwner() ? undefined : open()}
        disabled={isOwner()}
        onClick={() => setOpen(!open())}
      >
        <Avatar src={who().avatar} fallback={who().name} size={32} />
        <PersonText>
          <Name>{who().name}</Name>
          <Show when={who().username}>
            {(username) => <Note>@{username()}</Note>}
          </Show>
          <Show when={isOwner()}>
            <Note>{peopleCopy.you()}</Note>
          </Show>
          <Show when={asked()}>
            {(when) => <Note>{peopleCopy.askedAt(when())}</Note>}
          </Show>
          <Note>{line()}</Note>
        </PersonText>
        <Show when={!isOwner()}>
          <MaterialSymbol size={20}>
            {open() ? "expand_less" : "expand_more"}
          </MaterialSymbol>
        </Show>
      </button>
      <PersonFacts
        page={props.page}
        userId={props.row.userId}
        named
        explain={open()}
      />
      <Show when={open() && !isOwner()}>
        <Show when={never()}>
          {(why) => (
            <Note>
              {why() === "bot" ? peopleCopy.isBot() : peopleCopy.isStaff()}
            </Note>
          )}
        </Show>
        {/* By id: a tick makes new rows, and the focus has to stay */}
        <For each={all()}>
          {(channelId) => (
            <Show when={props.row.seats.find((s) => s.channelId === channelId)}>
              {(seat) => (
                <Tick
                  checked={seatTicked(props.draft, props.row.userId, seat())}
                  disabled={
                    props.locked ||
                    !seatTickable(
                      props.draft,
                      props.row.userId,
                      seat(),
                      props.addsPaused,
                    )
                  }
                  label={props.page.channelName(channelId)}
                  note={seatNote(seat())}
                  onChange={(on) => props.onTick([channelId], on)}
                />
              )}
            </Show>
          )}
        </For>
        <Buttons>
          <Show when={never() === null}>
            <Button
              variant="text"
              isDisabled={props.locked || props.addsPaused}
              onPress={() => props.onTick(all(), true)}
            >
              {peopleCopy.allChannels()}
            </Button>
          </Show>
          <Show when={never() === null || all().length > 0}>
            <Button
              variant="text"
              isDisabled={props.locked}
              onPress={() => props.onTick(all(), false)}
            >
              {peopleCopy.noChannel()}
            </Button>
          </Show>
          <Show when={props.page.codes(props.row.userId) !== null}>
            <Button variant="text" onPress={() => props.onCompare()}>
              {peopleCopy.compare()}
            </Button>
          </Show>
        </Buttons>
        <Show when={props.row.member}>
          <RemovePerson
            page={props.page}
            row={props.row}
            locked={props.locked}
            onKicked={props.onKicked}
          />
        </Show>
      </Show>
    </Box>
  );
}

/**
 * "Remove from the server": the server frees every seat and locks the
 * person out at once. Then this row goes, so what is left to do, the lists,
 * is the page's: it needs no native dialog.
 */
function RemovePerson(props: {
  page: ServerPage;
  row: PersonRow;
  locked: boolean;
  onKicked: (channelIds: string[]) => void;
}) {
  const [asking, setAsking] = createSignal(false);
  const [reason, setReason] = createSignal("");
  const [problem, setProblem] = createSignal<string | null>(null);
  const [failure, setFailure] = createSignal<string | null>(null);
  const [running, setRunning] = createSignal(false);
  const lost = () => seatsLost(props.row);

  async function remove() {
    if (running() || props.locked) return;
    setProblem(null);
    setFailure(null);
    const check = validReason(reason(), "header");
    if (!check.ok) {
      setProblem(reasonProblemCopy(check.why, AUDIT_LOG_REASON_MAX_CHARS));
      return;
    }
    const page = props.page;
    const server = page.server();
    const { userId } = props.row;
    const channelIds = lost();
    const { onKicked } = props;
    setRunning(true);
    try {
      await server.kickUser(userId, { reason: check.reason });
    } catch (error) {
      if (reasonRefusal(error) === "too_long") {
        setProblem(reasonProblemCopy("too_long", AUDIT_LOG_REASON_MAX_CHARS));
      } else setFailure(peopleCopy.kickFailed());
      setRunning(false);
      return;
    }
    setRunning(false);
    setAsking(false);
    onKicked(channelIds);
  }

  return (
    <>
      <Show
        when={asking()}
        fallback={
          <Buttons class={dangerClass}>
            <Button
              variant="text"
              isDisabled={props.locked}
              onPress={() => setAsking(true)}
            >
              {peopleCopy.kick()}
            </Button>
          </Buttons>
        }
      >
        <Subheading>{peopleCopy.kickTitle()}</Subheading>
        <Show
          when={lost().length > 0}
          fallback={<Note>{peopleCopy.kickNoSeats()}</Note>}
        >
          <Note>{peopleCopy.kickSeats()}</Note>
          <NameList
            items={lost().map((id) => ({ name: props.page.channelName(id) }))}
          />
        </Show>
        <Note>{peopleCopy.kickNote()}</Note>
        <Field
          label={peopleCopy.kickReason()}
          value={reason()}
          onInput={setReason}
          maxLength={AUDIT_LOG_REASON_MAX_CHARS}
          hint={removalReasonHintCopy()}
          problem={problem()}
          disabled={running()}
        />
        <Show when={running()}>
          <Note role="status">{peopleCopy.kicking()}</Note>
        </Show>
        <Show when={failure()}>
          {(text) => <Failure role="alert">{text()}</Failure>}
        </Show>
        <Buttons>
          <Button
            variant="_error"
            isDisabled={running() || props.locked}
            onPress={() => void remove()}
          >
            {peopleCopy.kick()}
          </Button>
          <Button
            variant="text"
            isDisabled={running()}
            onPress={() => setAsking(false)}
          >
            {serverPageCopy.cancel()}
          </Button>
        </Buttons>
      </Show>
    </>
  );
}

// The text button has no variant for it
const dangerClass = css({
  "& button": { color: "var(--md-sys-color-error)" },
});

// In view at the bottom while the list is scrolled; its own place is after
// the last person, so it never lies over the end of the list
const changesClass = css({
  position: "sticky",
  bottom: "8px",
  zIndex: 1,
  display: "flex",
  flexDirection: "column",
  gap: "var(--gap-sm)",
  minWidth: 0,
  maxHeight: "45vh",
  overflowY: "auto",
  padding: "10px",
  borderRadius: "var(--borderRadius-md)",
  border: "1px solid var(--md-sys-color-outline)",
  background: "var(--md-sys-color-surface-container-highest)",
  boxShadow: "0 2px 8px #0003",
});

const changesHeadClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "var(--gap-md)",
  minWidth: 0,
});

// It keeps its room, so nothing moves when it goes
const hiddenClass = css({ visibility: "hidden" });

// What gets the focus is not left under the changes
const personBoxClass = css({
  "& button, & input": { scrollMarginBlockEnd: "180px" },
});

const personClass = css({
  display: "flex",
  alignItems: "center",
  gap: "var(--gap-md)",
  width: "100%",
  minWidth: 0,
  padding: 0,
  border: "none",
  background: "none",
  color: "inherit",
  font: "inherit",
  textAlign: "start",
  cursor: "pointer",
  "&:disabled": { cursor: "default" },
});

const PersonText = styled("span", {
  base: {
    display: "flex",
    flexDirection: "column",
    flex: "1 1 auto",
    minWidth: 0,
  },
});
