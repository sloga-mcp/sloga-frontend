/**
 * Run with:
 *
 *     node --conditions=browser --test components/ui/components/features/messaging/elements/containerStatusSlot.test.ts
 *
 * `./Container.tsx` cannot load under Node (Solid JSX, the client context),
 * so its `status` slot (the Sent / Delivered / Opened mark on 1:1 direct
 * messages) is read as text. What it pins:
 *
 * - The prop is optional, and is read exactly once, through `children()`:
 *   the mark is built a single time and only moved between its two places.
 *   A second `props.status` read would build a second mark.
 * - A row with a name and time line shows the mark LAST on that line.
 * - A row without one (tail and compact rows) shows it after the content, at
 *   the end of the body, in flow and never positioned or stacked, so the
 *   hover toolbar stays above it. Only Body's class changes with the mark,
 *   so the message content is never re-created when it arrives.
 * - No new `styled(Component, ...)` (a blank page at boot).
 *
 * `CONTAINER_TSX=<path>` checks another copy instead (known-bad controls).
 * Controls recorded in the lane report: the file before the slot, either
 * render site removed, a second `props.status` read, and the header mark
 * moved before the info; each must turn a spec here red.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const SRC = readFileSync(
  process.env.CONTAINER_TSX || new URL("./Container.tsx", import.meta.url),
  "utf8",
);

/** Drop block and whole-line comments (prose may name the slot) */
const code = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** Code with all whitespace removed */
const FLAT = code(SRC).replace(/\s+/g, "");

const count = (s: string, needle: string) => s.split(needle).length - 1;

describe("Container.tsx status slot", () => {
  it("declares the prop as optional JSX.Element", () => {
    assert.ok(FLAT.includes("status?:JSX.Element;"), "status?: JSX.Element");
  });

  it("reads the prop once, through the children() resolver", () => {
    assert.equal(count(FLAT, "props.status"), 1, "props.status reads");
    assert.ok(FLAT.includes("conststatus=children(()=>props.status);"));
    assert.equal(count(FLAT, "{status()}"), 2, "two render sites");
  });

  it("puts the mark last on the name and time line", () => {
    assert.ok(FLAT.includes("constheader=()=>!props.tail&&!props.compact;"));
    assert.ok(FLAT.includes('<Showwhen={header()}><Rowgap="sm"align>'));
    assert.ok(
      FLAT.includes(
        "(edited)</span></Show>{status()}</div></NonBreakingText></Row></Show><Content>{props.children}</Content>",
      ),
      "status() is the last child of the header infoText",
    );
  });

  it("puts the mark at the end of Body when there is no header", () => {
    assert.ok(
      FLAT.includes(
        "<Content>{props.children}</Content><Showwhen={!header()&&hasStatus()}><divclass={endStatus}>{status()}</div></Show></Body>",
      ),
    );
    assert.ok(
      FLAT.includes(
        "<Bodyediting={props.editing}endStatus={!header()&&hasStatus()}>",
      ),
    );
    // The grid exists only under `true`: no mark, the base Body.
    assert.match(FLAT, /endStatus:\{true:\{display:"grid",/);
    // In flow: never positioned or stacked over the hover toolbar.
    const end = FLAT.match(/constendStatus=css\(\{([^}]*)\}\);/);
    assert.ok(end, "endStatus css() block");
    assert.doesNotMatch(end[1], /position|zIndex|top:|right:/);
  });

  it("treats undefined, null and booleans as no mark", () => {
    assert.ok(
      FLAT.includes('.some((s)=>s!==undefined&&s!==null&&typeofs!=="boolean")'),
    );
  });

  it("adds no styled(Component) call", () => {
    const components = [
      ...code(SRC).matchAll(/\bstyled\(\s*([A-Za-z_$][\w$]*)/g),
    ].map((m) => m[1]);
    assert.deepEqual(components, ["Row"], "only the existing CompactInfo");
  });
});
