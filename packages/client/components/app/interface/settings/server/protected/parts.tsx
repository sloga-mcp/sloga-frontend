import { type JSX, For, Show } from "solid-js";

import { css } from "styled-system/css";
import { styled } from "styled-system/jsx";

import { useState } from "@revolt/state";

/** Pieces the parts of the "Protected server" page share. */

/** For the browser's own boxes and lists: drawn for the app's theme. */
export function useColorScheme(): () => { "color-scheme": "dark" | "light" } {
  const state = useState();
  return () => ({
    "color-scheme": state.theme.activeTheme.darkMode ? "dark" : "light",
  });
}

export const Section = styled("section", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-md)",
    minWidth: 0,
    padding: "12px",
    borderRadius: "var(--borderRadius-lg)",
    background: "var(--md-sys-color-surface-container-high)",
    color: "var(--md-sys-color-on-surface)",
  },
});

export const Heading = styled("h3", {
  base: { margin: 0, fontSize: "1rem", fontWeight: 600 },
});

export const Subheading = styled("h4", {
  base: { margin: 0, fontSize: "0.9rem", fontWeight: 600 },
});

export const Note = styled("p", {
  base: {
    margin: 0,
    fontSize: "0.85rem",
    overflowWrap: "anywhere",
    color: "var(--md-sys-color-on-surface-variant)",
  },
});

export const Failure = styled("p", {
  base: {
    margin: 0,
    fontSize: "0.85rem",
    overflowWrap: "anywhere",
    color: "var(--md-sys-color-error)",
  },
});

export const Buttons = styled("div", {
  base: { display: "flex", flexWrap: "wrap", gap: "var(--gap-md)" },
});

export const Box = styled("div", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-sm)",
    minWidth: 0,
    padding: "10px",
    borderRadius: "var(--borderRadius-md)",
    background: "var(--md-sys-color-surface-container-low)",
  },
});

export const Name = styled("span", {
  base: { minWidth: 0, overflowWrap: "anywhere", fontWeight: 500 },
});

const Items = styled("ul", {
  base: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--gap-sm)",
    margin: 0,
    paddingInlineStart: "20px",
    listStyleType: "disc",
    fontSize: "0.9rem",
    overflowWrap: "anywhere",
  },
});

interface NamedItem {
  name: string;
  note?: string;
  more?: readonly NamedItem[];
}

/** Names, one per line, each with an optional note. */
export function NameList(props: { items: readonly NamedItem[] }) {
  return (
    <Items>
      <For each={props.items}>
        {(item) => (
          <li>
            <Name>{item.name}</Name>
            <Show when={item.note}>{(note) => <Note>{note()}</Note>}</Show>
            <Show when={item.more?.length}>
              <NameList items={item.more ?? []} />
            </Show>
          </li>
        )}
      </For>
    </Items>
  );
}

/** A labelled tick box; the note is read out with it. */
export function Tick(props: {
  checked: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
  label: JSX.Element;
  note?: string | null;
}) {
  const scheme = useColorScheme();
  return (
    <label class={tickClass}>
      <input
        type="checkbox"
        class={boxClass}
        style={scheme()}
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => {
          const box = event.currentTarget;
          props.onChange(box.checked);
          // The answer decides, not the box
          box.checked = props.checked;
        }}
      />
      <span class={tickTextClass}>
        <Name>{props.label}</Name>
        <Show when={props.note}>{(note) => <Note>{note()}</Note>}</Show>
      </span>
    </label>
  );
}

/** One line of text to type; `label` stands above it. */
export function Field(props: {
  label: string;
  value: string;
  onInput: (value: string) => void;
  type?: "text" | "search";
  maxLength?: number;
  hint?: string;
  problem?: string | null;
  disabled?: boolean;
}) {
  const scheme = useColorScheme();
  return (
    <label class={fieldClass}>
      <span>{props.label}</span>
      <input
        type={props.type ?? "text"}
        class={inputClass}
        style={scheme()}
        value={props.value}
        maxLength={props.maxLength}
        disabled={props.disabled}
        aria-invalid={props.problem ? "true" : undefined}
        onInput={(event) => props.onInput(event.currentTarget.value)}
      />
      <Show when={props.hint}>{(hint) => <Note>{hint()}</Note>}</Show>
      <Show when={props.problem}>
        {(text) => <Failure role="alert">{text()}</Failure>}
      </Show>
    </label>
  );
}

const tickClass = css({
  display: "flex",
  alignItems: "flex-start",
  gap: "var(--gap-md)",
  minHeight: "32px",
  paddingBlock: "4px",
  fontSize: "0.9rem",
  cursor: "pointer",
});

/** Lines that belong to a tick box, under its label. */
export const underTickClass = css({
  paddingInlineStart: "calc(18px + var(--gap-md))",
  minWidth: 0,
});

const boxClass = css({
  flexShrink: 0,
  width: "18px",
  height: "18px",
  margin: 0,
  accentColor: "var(--md-sys-color-primary)",
});

const tickTextClass = css({
  display: "flex",
  flexDirection: "column",
  minWidth: 0,
});

const fieldClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "var(--gap-sm)",
  minWidth: 0,
  fontSize: "0.9rem",
});

const inputClass = css({
  width: "100%",
  minWidth: 0,
  padding: "10px",
  borderRadius: "var(--borderRadius-md)",
  border: "1px solid var(--md-sys-color-outline)",
  background: "var(--md-sys-color-surface)",
  color: "var(--md-sys-color-on-surface)",
  font: "inherit",
});
