import { For, Show, createEffect, createSignal, onCleanup } from "solid-js";

import type { Channel } from "stoat.js";

import { styled } from "styled-system/jsx";

import { useClient } from "@revolt/client";
import { recoveryReviewCopy } from "@revolt/client/protectedCopy";
import {
  recoveryDeviceLabel,
  recoveryLabels,
  recoverySharedLabels,
} from "@revolt/client/protectedRecoveryLabels";
import type {
  RecoveryLowerThan,
  RecoveryNamed,
  RecoveryPerson,
  RecoveryReviewRequest,
} from "@revolt/client/protectedTextTypes";
import { Avatar } from "@revolt/ui/components/design/Avatar";
import { type DialogProps, Dialog } from "@revolt/ui/components/design/Dialog";
import { Column } from "@revolt/ui/components/layout/Column";
import { Symbol } from "@revolt/ui/components/utils/Symbol";

/**
 * Props of the `protected_recovery_review` modal. Exported for the modal
 * union in `types.ts`.
 */
export interface ProtectedRecoveryReviewProps {
  type: "protected_recovery_review";
  /** The protected channel being recovered. */
  channel: Channel;
  /** What native would sign, and the names the bridge read for it. */
  request: RecoveryReviewRequest;
  /** Gets the people to keep once, or null when the screen is closed. */
  answer: (kept: readonly string[] | null) => void;
}

/**
 * The people on the member list a recovery starts from. The owner unchecks
 * anyone they do not know; this user always stays. It signs nothing and
 * decides nothing alone: native shows the kept and the removed people again
 * by name and full id before it signs.
 *
 * Nobody is left off the screen: a person without a name is "Unknown user"
 * with their id, and people this device knew on the list whom the server's
 * list no longer has are a group of their own, without a tick box. The run
 * that opened it always gets exactly one answer, however the screen goes away.
 */
export function ProtectedRecoveryReviewModal(
  props: DialogProps & ProtectedRecoveryReviewProps,
) {
  const client = useClient();

  // One run opens the screen with one request, fixed for its life.
  // eslint-disable-next-line solid/reactivity
  const { review, people, missing, devices, restarted } = props.request;
  // eslint-disable-next-line solid/reactivity
  const answerRun = props.answer;

  const [kept, setKept] = createSignal(recoveryInitialKept(people));
  const sections = recoverySections(people, review.held_version !== undefined);
  const shared = recoverySharedLabels([...people, ...missing]);
  const lowerThan = recoveryLowerThan(review);
  const signerName = recoveryDeviceLabel(
    devices.find((d) => d.deviceId === review.signer_device_id)?.name ?? null,
  );

  let answered = false;
  function answer(ids: readonly string[] | null) {
    if (answered) return;
    answered = true;
    answerRun(ids);
  }
  // Escape and a click beside the dialog only hide it at first.
  createEffect(() => {
    if (!props.show) answer(null);
  });
  onCleanup(() => answer(null));

  const losing = () => people.length - kept().size;

  const avatarOf = (userId: string): string | undefined => {
    const c = client();
    return (
      c.serverMembers.getByKey({ server: props.channel.serverId, user: userId })
        ?.avatarURL ?? c.users.get(userId)?.avatarURL
    );
  };

  /** Nobody named, no picture: it would say who the row says is unknown. */
  const avatar = (person: RecoveryNamed) => {
    const { name, username } = recoveryLabels(person);
    return (
      <Avatar
        src={(name ?? username) ? avatarOf(person.userId) : undefined}
        fallback={name ?? recoveryReviewCopy.unknownUser()}
        size={24}
      />
    );
  };

  /** What every row says about its person: name, username and the full id. */
  const lines = (person: RecoveryNamed) => {
    const names = recoveryLabels(person);
    return (
      <>
        <PersonName dir="auto">
          {names.name ?? recoveryReviewCopy.unknownUser()}
        </PersonName>
        <Show when={names.username}>
          {(username) => (
            <PersonNote>
              @<bdi>{username()}</bdi>
            </PersonNote>
          )}
        </Show>
        <PersonId>{person.userId}</PersonId>
        <Show when={shared.get(person.userId)}>
          {(same) => (
            <PersonNote data-same={same()}>
              {recoveryReviewCopy.same(same())}
            </PersonNote>
          )}
        </Show>
      </>
    );
  };

  const headingOf = (kind: RecoverySection["kind"]): string | null => {
    switch (kind) {
      case "added":
        return recoveryReviewCopy.added();
      case "known":
        return recoveryReviewCopy.known();
      case "all":
        return null;
      default: {
        const _exhaustive: never = kind;
        return null;
      }
    }
  };

  return (
    <Dialog
      show={props.show}
      onClose={() => props.onClose()}
      title={recoveryReviewCopy.title()}
      actions={[
        {
          text: recoveryReviewCopy.cancel(),
          onClick: () => answer(null),
        },
        {
          text: recoveryReviewCopy.confirm(),
          onClick: () => answer(recoveryKeptList(people, kept())),
        },
      ]}
    >
      <Column>
        <Show when={restarted}>
          <Info role="status">{recoveryReviewCopy.restarted()}</Info>
        </Show>
        <Text>{recoveryReviewCopy.intro()}</Text>
        <Show when={!review.signer_known}>
          <Warning role="alert" data-unknown-signer>
            {recoveryReviewCopy.unknownSigner(signerName)}
          </Warning>
        </Show>
        <Text>{recoveryReviewCopy.namesNote()}</Text>
        <Rows>
          <For each={sections}>
            {(section) => (
              <>
                <Show when={headingOf(section.kind)}>
                  {(heading) => (
                    <Heading data-section={section.kind}>{heading()}</Heading>
                  )}
                </Show>
                <For each={section.people}>
                  {(person) => {
                    const checked = () => kept().has(person.userId);
                    return (
                      <PersonButton
                        type="button"
                        role="checkbox"
                        aria-checked={checked()}
                        aria-disabled={person.self}
                        data-self={person.self || undefined}
                        onClick={() =>
                          setKept(
                            recoveryToggled(people, kept(), person.userId),
                          )
                        }
                      >
                        <Symbol size={20} fill={checked()}>
                          {checked() ? "check_box" : "check_box_outline_blank"}
                        </Symbol>
                        {avatar(person)}
                        <PersonText>
                          {lines(person)}
                          <Show when={person.released}>
                            <PersonNote>
                              {recoveryReviewCopy.released()}
                            </PersonNote>
                          </Show>
                        </PersonText>
                        <Show when={person.self}>
                          <Badge>{recoveryReviewCopy.you()}</Badge>
                        </Show>
                      </PersonButton>
                    );
                  }}
                </For>
              </>
            )}
          </For>
          <Show when={missing.length > 0}>
            <Heading data-section="missing">
              {recoveryReviewCopy.missing()}
            </Heading>
            <GroupNote>{recoveryReviewCopy.missingNote()}</GroupNote>
            <For each={missing}>
              {(person) => (
                <MissingRow data-missing>
                  {avatar(person)}
                  <PersonText>{lines(person)}</PersonText>
                </MissingRow>
              )}
            </For>
          </Show>
        </Rows>
        <Text role="status">
          {missing.length > 0
            ? recoveryReviewCopy.notStaying(losing(), missing.length)
            : losing() > 0
              ? recoveryReviewCopy.losing(losing())
              : lowerThan !== null
                ? recoveryReviewCopy.nobodyRemoved()
                : recoveryReviewCopy.everyoneStays()}
        </Text>
        <Show when={lowerThan}>
          {(than) => (
            <Text data-lower-limit>
              {recoveryReviewCopy.lowerLimit(review.device_cap, than())}
            </Text>
          )}
        </Show>
        <Text>{recoveryReviewCopy.onlyThisDevice()}</Text>
      </Column>
    </Dialog>
  );
}

// protected-pure:begin (no imports: protectedRecoveryReview.scan.test.ts runs
// this region under Node)

/** A block of rows and the heading it gets; `all` has none. */
export interface RecoverySection {
  kind: "added" | "known" | "all";
  people: readonly RecoveryPerson[];
}

/**
 * Who starts checked: everyone but the people the server says it removed.
 * This user is checked whatever the server says.
 */
export function recoveryInitialKept(
  people: readonly RecoveryPerson[],
): ReadonlySet<string> {
  return new Set(
    people.filter((p) => p.self || !p.released).map((p) => p.userId),
  );
}

/** One click on a row: this user's own row and an unknown id do nothing. */
export function recoveryToggled(
  people: readonly RecoveryPerson[],
  kept: ReadonlySet<string>,
  userId: string,
): ReadonlySet<string> {
  const person = people.find((p) => p.userId === userId);
  if (person === undefined || person.self) return kept;
  const next = new Set(kept);
  if (!next.delete(userId)) next.add(userId);
  return next;
}

/** The answer: the kept people in the list's order, this user always. */
export function recoveryKeptList(
  people: readonly RecoveryPerson[],
  kept: ReadonlySet<string>,
): string[] {
  return people
    .filter((p) => p.self || kept.has(p.userId))
    .map((p) => p.userId);
}

/**
 * The rows. On a device that holds an earlier list the people it does not
 * have come first under a heading of their own; without one nobody can be
 * told apart and there is a single block. Every person is in exactly one,
 * this user too: a list this device never held may be the first to name it.
 */
export function recoverySections(
  people: readonly RecoveryPerson[],
  holdsList: boolean,
): RecoverySection[] {
  const added = people.filter((p) => p.added);
  if (!holdsList || added.length === 0) return [{ kind: "all", people }];
  const known = people.filter((p) => !p.added);
  return [
    { kind: "added", people: added },
    ...(known.length === 0 ? [] : [{ kind: "known" as const, people: known }]),
  ];
}

/**
 * The device limits the new list goes below, null when there is none. The new
 * one is the lowest of the held list's, the served list's and the channel's
 * own, so either list can be above it. The same number is said once, as that
 * of the list this device holds.
 */
export function recoveryLowerThan(review: {
  device_cap: number;
  held_device_cap?: number;
  served_device_cap?: number;
}): RecoveryLowerThan | null {
  const { device_cap: next } = review;
  const above = (limit: number | undefined) =>
    limit !== undefined && next !== 0 && (limit === 0 || next < limit)
      ? limit
      : null;
  const held = above(review.held_device_cap);
  const served = above(review.served_device_cap);
  if (held !== null) return { held, served: served === held ? null : served };
  return served === null ? null : { held, served };
}

// protected-pure:end

const Text = styled("p", {
  base: {
    margin: 0,
    fontSize: "0.85rem",
    textAlign: "start",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

const Info = styled("div", {
  base: {
    padding: "10px 12px",
    borderRadius: "8px",
    fontSize: "0.85rem",
    textAlign: "start",
    background: "var(--md-sys-color-tertiary-container)",
    color: "var(--md-sys-color-on-tertiary-container)",
  },
});

const Warning = styled("div", {
  base: {
    padding: "10px 12px",
    borderRadius: "8px",
    fontSize: "0.85rem",
    textAlign: "start",
    background: "var(--md-sys-color-error-container)",
    color: "var(--md-sys-color-on-error-container)",
  },
});

const Rows = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    maxHeight: "min(360px, 45vh)",
    overflowY: "auto",
  },
});

const Heading = styled("div", {
  base: {
    padding: "8px 10px 4px",
    fontSize: "0.85rem",
    fontWeight: 600,
    textAlign: "start",
    color: "var(--md-sys-color-on-surface)",
  },
});

const GroupNote = styled("div", {
  base: {
    padding: "0 10px 4px",
    fontSize: "0.75rem",
    textAlign: "start",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

// A row that offers nothing to press: these people can't be kept.
const MissingRow = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    flexShrink: 0,
    gap: "var(--gap-sm)",
    padding: "8px 10px",
    textAlign: "start",
    color: "var(--md-sys-color-on-surface)",
  },
});

const PersonButton = styled("button", {
  base: {
    display: "flex",
    alignItems: "center",
    flexShrink: 0,
    gap: "var(--gap-sm)",
    padding: "8px 10px",
    borderRadius: "8px",
    textAlign: "start",
    color: "var(--md-sys-color-on-surface)",
    cursor: "pointer",
    "&:hover": {
      background: "var(--md-sys-color-surface-container-highest)",
    },
    "&[data-self]": {
      cursor: "default",
    },
  },
});

const PersonText = styled("span", {
  base: {
    display: "flex",
    flexDirection: "column",
    // A name in a right-to-left script stays beside its picture.
    alignItems: "flex-start",
    flexGrow: 1,
    minWidth: 0,
  },
});

// Names wrap: a cut-off one could hide what tells two people apart, and a
// line that can not break pushes the dialog past a phone screen.
const PersonName = styled("span", {
  base: {
    fontSize: "0.9rem",
    overflowWrap: "anywhere",
  },
});

const PersonNote = styled("span", {
  base: {
    fontSize: "0.75rem",
    overflowWrap: "anywhere",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

const PersonId = styled("span", {
  base: {
    fontSize: "0.7rem",
    fontFamily: "monospace",
    // It fits one line on a phone; where it doesn't, the lines share it
    letterSpacing: "normal",
    textWrap: "balance",
    overflowWrap: "anywhere",
    userSelect: "text",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

const Badge = styled("span", {
  base: {
    flexShrink: 0,
    fontSize: "0.75rem",
    padding: "2px 8px",
    borderRadius: "999px",
    background: "var(--md-sys-color-secondary-container)",
    color: "var(--md-sys-color-on-secondary-container)",
  },
});
