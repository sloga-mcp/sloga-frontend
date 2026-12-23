import { Plugin } from "unified";
import { visit } from "unist-util-visit";

import { appOrigin } from "@revolt/common/lib/appOrigin";

const RE_CHANNEL = /<#([A-z0-9]{26})>/g;

export const remarkChannels: Plugin = () => (tree) => {
  visit(
    tree,
    "text",
    (
      node: { type: "text"; value: string },
      idx,
      parent: { children: unknown[] },
    ) => {
      const elements = node.value.split(RE_CHANNEL);
      if (elements.length === 1) return; // no matches

      const newNodes = elements.map((value, index) => {
        if (index % 2) {
          return {
            type: "link",
            // Not `location.origin`: `RenderAnchor` refuses the `app://` and
            // `capacitor://` pages of the Electron and iOS shells, and this
            // link has no text to fall back on.
            url: `${appOrigin()}/channel/${value}`,
          };
        }

        return {
          type: "text",
          value,
        };
      });

      parent.children.splice(idx, 1, ...newNodes);
      return idx + newNodes.length;
    },
  );
};
