import { For, Show } from "solid-js";

import { styled } from "styled-system/jsx";

import {
  type OwnerStaff,
  ownerStaffLine,
  serverFactsCopy,
} from "@revolt/client/protectedServerCopy";
import { Symbol as MaterialSymbol } from "@revolt/ui/components/utils/Symbol";

/**
 * What a Protected server hides from Sloga and what it doesn't.
 *
 * Exports (keep them stable, other screens use them):
 * - `ProtectedServerFacts { ownerStaff }`: the whole page: the staff line,
 *   what Sloga can't read, what it can still see, the limits;
 * - `ProtectedServerStaffLine { ownerStaff }`: only the staff line.
 *
 * `ownerStaff` is what `ownerStaffOf` says, passed on as it is.
 *
 * It draws words only: no request, and no shield or other sign that the
 * server was checked.
 */
export function ProtectedServerFacts(props: { ownerStaff: OwnerStaff }) {
  return (
    <Page data-protected-server-facts>
      <ProtectedServerStaffLine ownerStaff={props.ownerStaff} />
      <Text>{serverFactsCopy.intro()}</Text>

      <Section>
        <Heading>{serverFactsCopy.cantReadTitle()}</Heading>
        <List>
          <For each={serverFactsCopy.cantRead()}>
            {(line) => <li>{line.text}</li>}
          </For>
        </List>
      </Section>

      <Section>
        <Heading>{serverFactsCopy.canSeeTitle()}</Heading>
        <For each={serverFactsCopy.canSee()}>
          {(group) => (
            <Section>
              <Subheading>{group.title}</Subheading>
              <List>
                <For each={group.lines}>{(line) => <li>{line.text}</li>}</For>
              </List>
            </Section>
          )}
        </For>
      </Section>

      <Section>
        <Heading>{serverFactsCopy.limitsTitle()}</Heading>
        <List>
          <For each={serverFactsCopy.limits()}>
            {(line) => <li>{line.text}</li>}
          </For>
        </List>
      </Section>
    </Page>
  );
}

export function ProtectedServerStaffLine(props: { ownerStaff: OwnerStaff }) {
  return (
    <Show when={ownerStaffLine(props.ownerStaff)}>
      {(line) => (
        <Notice role="note" data-protected-server-staff-owner>
          <MaterialSymbol size={20}>info</MaterialSymbol>
          <NoticeText>{line()}</NoticeText>
        </Notice>
      )}
    </Show>
  );
}

const Page = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-lg)",
    minWidth: 0,
    color: "var(--md-sys-color-on-surface)",
    overflowWrap: "anywhere",
  },
});

const Section = styled("section", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-sm)",
  },
});

const Heading = styled("h3", {
  base: {
    margin: 0,
    fontSize: "1rem",
    fontWeight: 600,
  },
});

const Subheading = styled("h4", {
  base: {
    margin: 0,
    fontSize: "0.9rem",
    fontWeight: 600,
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

const Text = styled("p", {
  base: {
    margin: 0,
    fontSize: "0.9rem",
  },
});

const List = styled("ul", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-sm)",
    margin: 0,
    paddingInlineStart: "20px",
    listStyleType: "disc",
    fontSize: "0.9rem",
  },
});

const Notice = styled("div", {
  base: {
    display: "flex",
    alignItems: "center",
    gap: "var(--gap-md)",
    padding: "var(--gap-md)",
    borderRadius: "var(--borderRadius-lg)",
    fontSize: "0.9rem",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
  },
});

const NoticeText = styled("span", {
  base: {
    flex: "1 1 auto",
    minWidth: 0,
    textAlign: "start",
  },
});
