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

describe("media picker over a call", () => {
  const layer = (name: string) =>
    Number(new RegExp(`const ${name} = (\\d+);`).exec(PICKER)?.[1]);

  it("is drawn above the call window", () => {
    const card = read("../../../voice/callCard/VoiceCallCard.tsx");
    const float = between(card, 'const Float = styled("div", {', "variants:");
    const call = Number(/zIndex: (\d+),/.exec(float)?.[1]);
    assert.ok(call > 0);
    assert.ok(layer("LAYER_OVER_CALL") > call);
    assert.ok(layer("LAYER_OVER_SETTINGS") > 100);
  });

  it("sets the layer on the fading element, not inside it", () => {
    const motion = between(PICKER, "<Motion", "<Picker");
    assert.match(motion, /"z-index": props\.emojiOnly/);
    assert.match(motion, /"pointer-events": "none"/);
    // Without this no window could be moved while the picker is open
    assert.match(motion, /data-click-through/);
    assert.match(
      read("../../../../../styles.css"),
      /#floating \[data-click-through\] \{\s*-webkit-app-region: initial;\s*app-region: initial;/,
    );
    assert.equal(PICKER.match(/"z-index":/g)?.length, 1);
    assert.match(
      between(PICKER, 'const Base = styled("div", {', "});"),
      /pointerEvents: "auto"/,
    );
  });
});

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
