/**
 * A picked GIF or sticker is sent at once, so the picker closes after it. An
 * emoji is only added to the text, so the composer's picker stays open for
 * more of them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const read = (file: string) =>
  readFileSync(new URL(file, import.meta.url), "utf8");

const PICKER = read("./CompositionMediaPicker.tsx");

/** The source between two markers, which must both be there. */
function between(source: string, from: string, to: string) {
  const start = source.indexOf(from);
  assert.notEqual(start, -1, `missing: ${from}`);
  const end = source.indexOf(to, start + from.length);
  assert.notEqual(end, -1, `missing: ${to}`);
  return source.slice(start, end);
}

describe("media picker after a pick", () => {
  it("sends the GIF or sticker, then closes", () => {
    assert.match(
      between(PICKER, "onMessage: (content) =>", "onTextReplacement: (node)"),
      /props\.onMessage\(content\);[\s\S]*\n\s*setShow\(\);/,
    );
  });

  it("stays open after an emoji, except where one emoji is chosen", () => {
    const emoji = between(PICKER, "onTextReplacement: (node) =>", "return (");
    assert.match(emoji, /if \(props\.emojiOnly\) setShow\(\);/);
    assert.equal(emoji.match(/setShow\(/g)?.length, 1);
  });

  it("sends GIFs and stickers through that callback", () => {
    assert.match(read("./GifPicker.tsx"), /onClick=\{\(\) => onMessage\(/);
    assert.match(read("./StickerPicker.tsx"), /\bonMessage\(getStickerUrl\(/);
  });
});
