/**
 * Opening the emoji, GIF or sticker window on a phone must not bring up the
 * keyboard: the search field takes focus by itself only with a mouse, a
 * message box being typed in lets go of it, and picking an emoji does not
 * hand it back.
 *
 * Run: node --conditions=browser --test pickerKeyboard.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { dismissKeyboard, opensScreenKeyboard } from "./pickerKeyboard.ts";

const read = (file: string) =>
  readFileSync(new URL(file, import.meta.url), "utf8").replace(/\s+/g, " ");

const win = (coarse: boolean) => ({
  matchMedia: (query: string) => {
    assert.equal(query, "(pointer: coarse)");
    return { matches: coarse } as MediaQueryList;
  },
});

describe("opensScreenKeyboard", () => {
  it("is false on a desktop with a mouse", () => {
    assert.equal(opensScreenKeyboard(false, win(false)), false);
  });

  it("is true where touch is the main pointer", () => {
    assert.equal(opensScreenKeyboard(false, win(true)), true);
  });

  it("is true on a phone that reports a fine pointer", () => {
    assert.equal(opensScreenKeyboard(true, win(false)), true);
  });
});

describe("dismissKeyboard", () => {
  it("blurs the focused element", () => {
    let blurred = 0;
    const activeElement = { blur: () => blurred++ } as unknown as Element;
    dismissKeyboard({ activeElement });
    assert.equal(blurred, 1);
  });

  it("copes with nothing focused", () => {
    dismissKeyboard({ activeElement: null });
  });
});

describe("media picker wiring", () => {
  const picker = read("./CompositionMediaPicker.tsx");

  for (const file of ["EmojiPicker", "GifPicker", "StickerPicker"]) {
    it(`${file} asks before focusing its search field`, () => {
      const source = read(`./${file}.tsx`);
      assert.match(
        source,
        /<TextField autoFocus=\{!screenKeyboard\} variant="filled" placeholder="Search for/,
      );
      assert.equal(source.match(/autoFocus/gi)?.length, 1);
      // Canceling the mousedown would stop a tap from focusing the field
      assert.match(
        source,
        /onMouseDown=\{\(e\) => \{ (\/\/ [^{}]*? )?if \(!screenKeyboard\) e\.preventDefault\(\);/,
      );
    });
  }

  it("lets go of the message box when it opens", () => {
    assert.match(
      picker,
      /onMount\(\(\) => \{ if \(screenKeyboard\) dismissKeyboard\(doc\);/,
    );
  });

  it("a picked emoji leaves the message box unfocused", () => {
    assert.match(picker, /props\.onTextReplacement\(node, screenKeyboard\);/);
    assert.match(
      read("../../../../../../../src/interface/channels/text/Composition.tsx"),
      /onTextReplacement=\{\(text, screenKeyboard\) => setNodeReplacement\( screenKeyboard \? \[text, "unfocused"\] : \[text\], \) \}/,
    );
    assert.match(
      read("../../../texteditor/TextEditor2.tsx"),
      /if \(value\[1\] !== "unfocused"\) view\.focus\(\);/,
    );
  });
});
