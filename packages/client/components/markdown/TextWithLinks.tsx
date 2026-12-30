import { For } from "solid-js";

import { splitLinks } from "./plainLinks";
import { RenderAnchor } from "./plugins/anchors";

/**
 * Plain text whose links can be clicked. They open like links in a message,
 * with the same warning before an unknown site. No other formatting applies.
 */
export function TextWithLinks(props: { content: string }) {
  return (
    <For each={splitLinks(props.content)}>
      {(part) =>
        part.url ? (
          <RenderAnchor href={part.url}>{part.text}</RenderAnchor>
        ) : (
          part.text
        )
      }
    </For>
  );
}
