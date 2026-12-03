import type { DistributionChannel } from "@revolt/client/distribution";

import type { ChangelogResponse } from "./Changelog";

/**
 * App Review guideline 2.3.10 bars an App Store build from talking about other
 * mobile platforms, and one set of patch notes serves every build. Anything
 * that names Android is left out of the notes there, so release notes can keep
 * being written once, for everyone.
 */
const OTHER_PLATFORM =
  /android|google[ -]?play|play store|\bapks?\b|google-free|f-droid/i;

const APPLE_PLATFORM = /iphone|ipad|\bios\b/i;

const HEADING = /^(#{1,6})\s/;
const BULLET = /^(\s*)(?:[-*+]|\d+[.)])\s/;

interface Block {
  /** Heading depth, or 0 for a bullet or paragraph */
  level: number;
  /** Bullet indent, or -1 for anything else */
  indent: number;
  text: string;
  /** Blank lines that followed it */
  gap: string;
}

function parse(markdown: string): Block[] {
  const blocks: Block[] = [];
  let open = false;

  for (const line of markdown.replace(/\n+$/, "").split("\n")) {
    const last = blocks[blocks.length - 1];
    if (!line.trim()) {
      if (last) last.gap += "\n";
      open = false;
      continue;
    }

    const heading = HEADING.exec(line);
    const bullet = BULLET.exec(line);
    // A wrapped line belongs to the bullet or paragraph above it, and an
    // indented one still does after a blank line
    if (
      last &&
      !heading &&
      !bullet &&
      last.level === 0 &&
      (open || (last.indent >= 0 && /^\s/.test(line)))
    ) {
      last.text += `${open ? "" : last.gap}\n${line}`;
      last.gap = "";
      open = true;
      continue;
    }

    blocks.push({
      level: heading ? heading[1].length : 0,
      indent: bullet ? bullet[1].length : -1,
      text: line,
      gap: "",
    });
    open = !heading;
  }

  return blocks;
}

/**
 * The heading as the App Store build shows it, or undefined when its whole
 * section has to go.
 */
function storeHeading(text: string): string | undefined {
  if (!OTHER_PLATFORM.test(text)) return text;

  // "Lock (Android and iPhone apps)" is about this app too
  if (APPLE_PLATFORM.test(text)) {
    const bare = text
      .replace(/\s*\([^)]*\)/g, (part) =>
        OTHER_PLATFORM.test(part) ? "" : part,
      )
      .trimEnd();
    if (!OTHER_PLATFORM.test(bare)) return bare;
  }

  // "v0.67.0 — Android Screen Share": the release is not only about Android
  return /^#{1,2}\s+v\d[\d.]*/.exec(text)?.[0];
}

function filterMarkdown(markdown: string): string | undefined {
  const kept: Block[] = [];
  // Depth of the section, or indent of the bullet, being left out
  let section = 0;
  let bullet = -1;

  for (const block of parse(markdown)) {
    if (block.level > 0) {
      bullet = -1;
      if (section && block.level > section) continue;
      section = 0;
      const text = storeHeading(block.text);
      if (text === undefined) section = block.level;
      else kept.push({ ...block, text });
      continue;
    }

    if (section) continue;
    if (bullet >= 0 && block.indent > bullet) continue;
    bullet = -1;

    if (OTHER_PLATFORM.test(block.text)) {
      bullet = block.indent;
      // Keep the break before whatever comes next
      const last = kept[kept.length - 1];
      if (last && block.gap.length > last.gap.length) last.gap = block.gap;
      continue;
    }
    kept.push(block);
  }

  // Headings with nothing left under them, innermost first
  const out: Block[] = [];
  let below = 0;
  for (const block of kept.reverse()) {
    // `below` is the depth of the nearest kept block under this one: 0 for
    // text, else a heading's. A heading followed by its own or a shallower
    // depth, or by nothing, is empty.
    const empty =
      block.level > 0 &&
      (out.length === 0 || (below > 0 && below <= block.level));
    if (empty) continue;
    out.unshift(block);
    below = block.level;
  }

  if (!out.some((block) => block.level === 0)) return undefined;
  return `${out
    .map(
      (block, i) => block.text + (i < out.length - 1 ? `\n${block.gap}` : ""),
    )
    .join("")}\n`;
}

/**
 * A patch notes entry as this build may show it.
 * @returns The same entry outside the App Store; undefined when nothing is
 * left of it there
 */
export function changelogForChannel(
  entry: ChangelogResponse | undefined,
  channel: DistributionChannel,
): ChangelogResponse | undefined {
  if (!entry || channel !== "appstore") return entry;
  const markdown_content = filterMarkdown(entry.markdown_content);
  return markdown_content === undefined
    ? undefined
    : { ...entry, markdown_content };
}

/** The patch notes history as this build may show it */
export function changelogsForChannel(
  entries: ChangelogResponse[],
  channel: DistributionChannel,
): ChangelogResponse[] {
  return entries.flatMap((entry) => changelogForChannel(entry, channel) ?? []);
}
