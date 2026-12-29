import { For, Show, createSignal, onCleanup } from "solid-js";

import { css } from "styled-system/css";
import { styled } from "styled-system/jsx";

import { recoveryLabels } from "@revolt/client/protectedRecoveryLabels";
import { peopleCopy } from "@revolt/client/protectedServerCopy";
import { Symbol as MaterialSymbol } from "@revolt/ui/components/utils/Symbol";

import { Name, Note } from "./parts";
import type { ServerPage } from "./useServerPage";

/**
 * Who someone is, everywhere the owner picks or reviews people or devices:
 * the names and the id the Sloga window shows too, so both can be compared.
 */

/**
 * Under a name: the account's @username, the same on every page and in the
 * window. `id`: stands there when there is no username to show.
 */
export function AccountLine(props: { username: string | null; id?: string }) {
  const username = () =>
    recoveryLabels({ name: null, username: props.username }).username;
  return (
    <Show
      when={username()}
      fallback={
        <Show when={props.id}>
          {(id) => <Account data-account>{peopleCopy.id(id())}</Account>}
        </Show>
      }
    >
      {(name) => (
        <Account data-account>
          @<bdi>{name()}</bdi>
        </Account>
      )}
    </Show>
  );
}

/** An id to read and to copy. `name`: whose it is, for the button's label. */
export function IdLine(props: { id: string; name: string }) {
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));

  async function copy() {
    try {
      await navigator.clipboard.writeText(props.id);
    } catch {
      // The id stands there to be selected
      return;
    }
    setCopied(true);
    clearTimeout(timer);
    timer = setTimeout(() => setCopied(false), 2_000);
  }

  return (
    <IdRow>
      {/* Together: the button never stands on a line of its own */}
      <span class={idPairClass}>
        <IdText>{peopleCopy.id(props.id)}</IdText>
        <button
          type="button"
          class={copyClass}
          aria-label={peopleCopy.copyId(props.name)}
          title={peopleCopy.copyId(props.name)}
          onClick={() => void copy()}
        >
          <MaterialSymbol size={16}>
            {copied() ? "check" : "content_copy"}
          </MaterialSymbol>
        </button>
      </span>
      <span role="status">{copied() ? peopleCopy.idCopied() : ""}</span>
    </IdRow>
  );
}

/**
 * Under a person's account name: @username, the server's own name for them,
 * whether safety codes were compared, and the id. `named`: the @username
 * stands beside the name already. `explain`: one person's details, where
 * there is room to say what a state that isn't known means.
 */
export function PersonFacts(props: {
  page: ServerPage;
  userId: string;
  named?: boolean;
  explain?: boolean;
}) {
  const who = () => props.page.person(props.userId);
  return (
    <Facts>
      <Show when={!props.named}>
        <AccountLine username={who().username} />
      </Show>
      <Show when={who().nickname}>
        {(nickname) => <Note>{peopleCopy.nickname(nickname())}</Note>}
      </Show>
      <Show when={props.page.codes(props.userId)}>
        {(state) => (
          <Note data-safety-codes={state()}>
            {props.explain && state() === "unknown"
              ? peopleCopy.codesUnknown()
              : peopleCopy.codes(state())}
          </Note>
        )}
      </Show>
      <IdLine id={props.userId} name={who().name} />
    </Facts>
  );
}

/** People in a list of their own, by their ids. */
export function PersonList(props: {
  page: ServerPage;
  userIds: readonly string[];
}) {
  return (
    <For each={props.userIds}>
      {(userId) => (
        <Facts>
          <Name>{props.page.person(userId).name}</Name>
          <PersonFacts page={props.page} userId={userId} />
        </Facts>
      )}
    </For>
  );
}

const Facts = styled("div", {
  base: { display: "flex", flexDirection: "column", minWidth: 0 },
});

// A span: it also stands inside a row that is a button
const Account = styled("span", {
  base: {
    minWidth: 0,
    fontSize: "0.85rem",
    overflowWrap: "anywhere",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

const IdRow = styled("div", {
  base: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "var(--gap-sm)",
    minWidth: 0,
    fontSize: "0.75rem",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

const idPairClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "var(--gap-sm)",
  minWidth: 0,
  maxWidth: "100%",
});

const IdText = styled("span", {
  base: {
    minWidth: 0,
    overflowWrap: "anywhere",
    fontFamily: "monospace",
    userSelect: "text",
  },
});

const copyClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  flexShrink: 0,
  width: "24px",
  height: "24px",
  padding: 0,
  border: "none",
  borderRadius: "var(--borderRadius-md)",
  background: "none",
  color: "inherit",
  cursor: "pointer",
});
