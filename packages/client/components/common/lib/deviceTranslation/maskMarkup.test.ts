// Specs for markup masking around on-device translation. Run with Node's
// built-in runner:
//   node --conditions=browser --test components/common/lib/deviceTranslation/maskMarkup.test.ts
//
// Three promises are tested hardest: whatever a spoiler hides never appears
// in the text handed to the model, it never appears in the restored
// translation either, and a translation that lost, repeated or invented a
// placeholder is refused instead of being patched up.
//
// The first two are also checked against the renderer itself: the message is
// run through the same preparation, parser and spoiler plugin the message
// view uses, and whatever that hides must be gone from both texts. The
// plugins that turn mentions, emoji and timestamps into elements need a DOM
// and are not part of that comparison.
import assert from "node:assert/strict";
import { test } from "node:test";

import { unified } from "unified";

import { remarkSpoiler } from "../../../markdown/plugins/spoilerSyntax.ts";
import { sanitise } from "../../../markdown/sanitise.ts";

import {
  MASK_MAX_CHARS,
  hasTranslatableText,
  maskMarkup,
} from "./maskMarkup.ts";

// Under --conditions=browser, the parser's entity decoder resolves to its DOM
// build, which asks a `document` for an element when it is imported. Node has
// none, so the parsers are imported only after a stand-in is installed that
// knows the names that matter here: the three that spell a pipe, and those
// that spell a character of `www.` or `://`. Every named reference a test
// uses must be listed, or the comparison with the renderer reads it as plain
// text and proves nothing; numeric references never get here, the parser
// resolves those itself.
const NAMED_REFERENCES = new Map([
  ["&vert;", "|"],
  ["&verbar;", "|"],
  ["&VerticalLine;", "|"],
  ["&amp;", "&"],
  ["&period;", "."],
  ["&colon;", ":"],
  ["&sol;", "/"],
]);
const installedDocumentStub = typeof document === "undefined";
if (installedDocumentStub) {
  Object.assign(globalThis, {
    document: {
      createElement: () => ({
        innerHTML: "",
        get textContent() {
          return NAMED_REFERENCES.get(this.innerHTML) ?? this.innerHTML;
        },
      }),
    },
  });
}

const { default: remarkParse } = await import("remark-parse");
const { default: remarkBreaks } = await import("remark-breaks");
const { default: remarkGfm } = await import("remark-gfm");
const { default: remarkMath } = await import("remark-math");

// The decoder keeps the element it created at import, so the stand-in can go
if (installedDocumentStub) {
  delete (globalThis as { document?: unknown }).document;
}

const USER = "<@01HZX3V5K8Q2M4N6P7R9S0T1VW>";
const ROLE = "<%01HZX3V5K8Q2M4N6P7R9S0T1VX>";
const CHANNEL = "<#01HZX3V5K8Q2M4N6P7R9S0T1VY>";
const EMOJI = ":01HZX3V5K8Q2M4N6P7R9S0T1VZ:";
const URL = "https://example.com/a_b/c?d=1&e=(f)#g";
const FENCE = "```js\nconst a = `x` | y;\n\nreturn <@nobody>;\n```";

/** Characters that break a line for the renderer, spelled by code point. */
const LINE_SEPARATOR = String.fromCodePoint(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCodePoint(0x2029);
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);

/** A placeholder as the module writes it. */
const RE_PLACEHOLDER = /\{[0-9]{1,4}\}/g;

function placeholders(masked: string): string[] {
  return masked.match(RE_PLACEHOLDER) ?? [];
}

/**
 * What a spoiler comes back as. Spelled by code point, so it does not depend
 * on how the character was typed here or in the module.
 */
const MARKER = String.fromCodePoint(0x7c, 0x7c, 0x2026, 0x7c, 0x7c);

/**
 * Masks, checks the identity round trip, and returns the masked text. Only
 * for text without spoilers: a spoiler does not come back.
 */
function roundTrip(text: string): string {
  const { masked, restore } = maskMarkup(text);
  assert.equal(restore(masked), text);
  return masked;
}

/** Masks and restores untranslated; returns both texts. */
function maskAndRestore(text: string): { masked: string; restored: string } {
  const { masked, restore } = maskMarkup(text);
  const restored = restore(masked);
  assert.ok(restored !== null, JSON.stringify(text));
  return { masked, restored };
}

/** Text that mixes every kind of markup but spoilers, for the round trip. */
const SAMPLES: string[] = [
  "",
  "plain text with nothing special",
  `hello ${USER}, see ${CHANNEL} and ask ${ROLE}`,
  "@everyone and @online please read",
  `nice ${EMOJI} and :thumbsup: and :+1:`,
  "run `npm test` and then ``a ` b``",
  `before\n${FENCE}\nafter`,
  `link ${URL}, then (${URL}) and [label](${URL} "title") end`,
  "<https://example.com/x> and mail me@example.com or mailto:me@example.com",
  `${USER}${ROLE} ${CHANNEL}\t${EMOJI}`,
  "meet at <t:1700000000:R> or <t:1700000000>",
  "format {0} and { 12 } and {x} and {12345}",
  "10:30:45 is a time, a:b:c is not",
  "tabs\tand\r\nwindows lines\r\n",
  "```\nunclosed fence | with a pipe",
  "| a | b |\n|---|---|\n| c | d |",
  "ls -la | grep x | wc -l, or `ls | wc -l`",
  "😀 emoji ❤️ and accents áéíõç ñ",
];

/** Text with spoilers, and what it restores to: a marker for each of them. */
const SPOILER_SAMPLES: [string, string][] = [
  ["the ending is ||he dies|| sadly", `the ending is ${MARKER} sadly`],
  [
    "unclosed || everything after\nstill hidden\n\nnew paragraph",
    `unclosed ${MARKER}\n\nnew paragraph`,
  ],
  [`||${USER} did it with \`code\` ${URL}||`, MARKER],
  [
    "- item ||one|| two\n- item ||three\n- four || five",
    `- item ${MARKER} two\n- item ${MARKER}`,
  ],
  [
    "**bold ||x|| bold** and [a || b](https://example.com) c || d",
    `**bold ${MARKER}`,
  ],
  [
    "tabs\tand\r\nwindows lines ||x||\r\n",
    `tabs\tand\r\nwindows lines ${MARKER}\r\n`,
  ],
  ["a \\|| b and c &#124;&#124; d", `a ${MARKER}`],
];

test("masking then restoring unchanged text is the identity", () => {
  for (const text of SAMPLES) roundTrip(text);
});

test("text with spoilers restores to a marker in place of each", () => {
  for (const [text, expected] of SPOILER_SAMPLES) {
    assert.equal(maskAndRestore(text).restored, expected, text);
  }
});

test("mentions, emoji and timestamps are replaced and restored", () => {
  for (const markup of [
    USER,
    ROLE,
    CHANNEL,
    EMOJI,
    "@everyone",
    "@online",
    ":thumbsup:",
    ":+1:",
    "<t:1700000000:R>",
    "<t:1700000000>",
  ]) {
    const masked = roundTrip(`hello ${markup} how are you`);
    assert.equal(masked, "hello {0} how are you", markup);
  }
});

test("things that only resemble markup are left for the model", () => {
  for (const text of [
    "see you at 10:30:45",
    "a < b and b > c",
    "<@notanid> and <#short>",
    "@everybody",
    "price is 5 | 6",
    "back`tick alone",
  ]) {
    assert.equal(roundTrip(text), text, text);
  }
});

test("inline code comes back byte for byte", () => {
  for (const code of [
    "`a`",
    "`<@01HZX3V5K8Q2M4N6P7R9S0T1VW> https://x.y :smile:`",
    "``a ` b``",
    "`  spaced  `",
    "`{0}`",
  ]) {
    const { masked, restore } = maskMarkup(`use ${code} here`);
    assert.equal(masked, "use {0} here", code);
    assert.equal(restore("USA {0} AQUI"), `USA ${code} AQUI`);
  }
});

test("inline code does not reach over a line break", () => {
  const masked = roundTrip("a ` b\nc ` d");
  assert.equal(masked, "a ` b\nc ` d");
});

test("fenced code comes back byte for byte", () => {
  const { masked, restore } = maskMarkup(`look:\n${FENCE}\ndone`);
  assert.equal(masked, "look:\n{0}\ndone");
  assert.equal(restore("LOOK:\n{0}\nDONE"), `LOOK:\n${FENCE}\nDONE`);

  // A quoted fence keeps its quote marker outside the placeholder
  assert.equal(roundTrip("> ```\n> quoted\n> ```\nafter"), "> {0}\nafter");

  assert.equal(roundTrip("   ```\n   indented\n   ```"), "   {0}");

  // Bare, longer and unclosed fences
  for (const text of [
    "```\nplain\n```",
    "````\n```\ninner\n```\n````",
    "```\nnever closed\n\nmore",
  ]) {
    assert.equal(roundTrip(text), "{0}", text);
  }
});

test("links are replaced whole and trailing punctuation is kept out", () => {
  const cases: [string, string, string][] = [
    [`see ${URL} now`, "see {0} now", URL],
    [`see ${URL}.`, "see {0}.", URL],
    [`(see ${URL})`, "(see {0})", URL],
    ["is it https://example.com/a?", "is it {0}?", "https://example.com/a"],
    ["HTTP://EXAMPLE.COM/X ok", "{0} ok", "HTTP://EXAMPLE.COM/X"],
    ["ftp://example.com/f ok", "{0} ok", "ftp://example.com/f"],
    ["<https://example.com/x> ok", "{0} ok", "<https://example.com/x>"],
    ["mail me@example.com ok", "mail {0} ok", "me@example.com"],
    ["mailto:me@example.com ok", "{0} ok", "mailto:me@example.com"],
    [`[the label](${URL}) ok`, "[the label{0} ok", `](${URL})`],
    [
      '[the label](https://example.com "a title") ok',
      "[the label{0} ok",
      '](https://example.com "a title")',
    ],
  ];

  for (const [text, expected, original] of cases) {
    const { masked, restore } = maskMarkup(text);
    assert.equal(masked, expected, text);
    assert.equal(restore(masked), text);
    assert.equal(restore("{0}"), original);
  }
});

test("a spoiler is one placeholder and comes back as the marker", () => {
  // The translation is shown as plain text under the message, where nothing
  // would hide a spoiler again: its text must not be in it
  assert.deepEqual(
    [...MARKER].map((char) => char.codePointAt(0)),
    [0x7c, 0x7c, 0x2026, 0x7c, 0x7c],
  );

  const { masked, restore } = maskMarkup("the ending is ||he dies|| sadly");
  assert.equal(masked, "the ending is {0} sadly");
  assert.equal(
    restore("o final é {0} infelizmente"),
    `o final é ${MARKER} infelizmente`,
  );

  const second = maskMarkup("hola ||secreto|| amigo");
  assert.equal(second.masked, "hola {0} amigo");
  assert.equal(second.restore("hello {0} friend"), `hello ${MARKER} friend`);
});

test("the marker is the same whatever the spoiler held", () => {
  const cases: [string, string, string][] = [
    // Short, long, empty and unclosed
    ["a ||x|| b", "a {0} b", `a ${MARKER} b`],
    [`a ||${"long ".repeat(200)}|| b`, "a {0} b", `a ${MARKER} b`],
    ["a |||| b", "a {0} b", `a ${MARKER} b`],
    ["a || x", "a {0}", `a ${MARKER}`],
    ["a ||", "a {0}", `a ${MARKER}`],
    ["a || x\nsecond line\n\nnext", "a {0}\n\nnext", `a ${MARKER}\n\nnext`],
    // Other markup inside: it is hidden text too and does not come back
    [`a ||${USER}|| b`, "a {0} b", `a ${MARKER} b`],
    [`a ||ask ${ROLE} in ${CHANNEL} ${EMOJI}|| b`, "a {0} b", `a ${MARKER} b`],
    [`a ||see ${URL} now|| b`, "a {0} b", `a ${MARKER} b`],
    ["a ||[label](https://example.com/x) now|| b", "a {0} b", `a ${MARKER} b`],
    // A link touching the closing delimiter may take it along, as a bare
    // link does, so nothing after it is offered
    ["a ||[label](https://example.com/x)|| b", "a {0}", `a ${MARKER}`],
    ["a ||mail me@example.com|| b", "a {0} b", `a ${MARKER} b`],
    ["a ||run `rm -rf` now|| b", "a {0} b", `a ${MARKER} b`],
    ["a ||x {0} y|| b {0}", "a {0} b {1}", `a ${MARKER} b {0}`],
    // Side by side, and one written inside another: delimiters pair in order,
    // so the middle of the "nested" one is visible in the message as well
    ["||a||||b||", "{0}", `${MARKER}${MARKER}`],
    ["||a|| ||b||", "{0}", `${MARKER} ${MARKER}`],
    ["||a|| and ||b||", "{0} and {1}", `${MARKER} and ${MARKER}`],
    ["||a ||b|| c||", "{0}b{1}", `${MARKER}b${MARKER}`],
    // The marker typed by the sender is a spoiler like any other
    [MARKER, "{0}", MARKER],
    [`a ${MARKER} b`, "a {0} b", `a ${MARKER} b`],
    [`a ${MARKER} b ||x|| c`, "a {0} b {1} c", `a ${MARKER} b ${MARKER} c`],
  ];

  for (const [text, expectedMasked, expectedRestored] of cases) {
    const { masked, restored } = maskAndRestore(text);
    assert.equal(masked, expectedMasked, text);
    assert.equal(restored, expectedRestored, text);
  }
});

test("markup beside a spoiler still comes back as written", () => {
  const { masked, restore } = maskMarkup(
    `${USER} said ||it was ${ROLE}|| in ${CHANNEL}, see ${URL} \`x\``,
  );
  assert.equal(masked, "{0} said {1} in {2}, see {3}");
  assert.equal(
    restore("{0} disse {1} em {2}, veja {3}"),
    `${USER} disse ${MARKER} em ${CHANNEL}, veja ${URL} \`x\``,
  );
});

test("code holding a delimiter never lets a spoiler body out", () => {
  // Code holding a delimiter may be read either way. A fence comes back as
  // the marker; after inline code, everything to the end of the message
  // counts as hidden as well
  const cases: [string, string, string][] = [
    ["```\n||x||\n```", "{0}", MARKER],
    ["`a || b` is code", "{0}", MARKER],
    ["`a || b` is code\n\nnext paragraph", "{0}", MARKER],
    ["a `x ||SECRET|| z` b", "a {0}", `a ${MARKER}`],
    ["a ``x ||SECRET`` z|| b", "a {0}", `a ${MARKER}`],
    ["a ||x `SECRET|| z` b", "a {0}", `a ${MARKER}`],
    ["a ||SECRET `code` SECRET|| b", "a {0} b", `a ${MARKER} b`],
  ];

  for (const [text, expectedMasked, expectedRestored] of cases) {
    const { masked, restored } = maskAndRestore(text);
    assert.equal(masked, expectedMasked, text);
    assert.equal(restored, expectedRestored, text);
  }
});

/**
 * Messages in which the renderer hides the word SECRET. Whatever else the
 * masking decides, that word must not be in what the model is given.
 */
const HIDDEN: string[] = [
  "||SECRET||",
  "a ||SECRET|| b",
  "a ||SECRET|| b ||SECRET|| c",
  "a || SECRET",
  "a || SECRET\nSECRET too",
  "a || b || c || SECRET",
  "a ||b|| c\nd || SECRET\nSECRET",
  "|||SECRET||",
  "|||| x ||SECRET",
  // Each list item and each quoted paragraph is its own paragraph
  "- x || SECRET\n- || y\n  SECRET",
  "- x || SECRET\n- y || SECRET",
  "> a || SECRET\n> SECRET",
  // A delimiter inside bold text or a link label is not a delimiter
  "**a || b** c || SECRET",
  "*a || b* c || SECRET",
  "_a || b_ c || SECRET",
  "~~a || b~~ c || SECRET",
  "[a || b](https://example.com) c || SECRET",
  '[a](https://example.com "t || u") c || SECRET',
  "[a](<b || c>) d || SECRET",
  '<span title="||">x || SECRET',
  // Text that reads as a link target or as code, but is neither
  "x](a||SECRET) SECRET",
  "\\`a || SECRET ` SECRET",
  "`a\n\n|| SECRET b` SECRET",
  "- `a\n- || SECRET ` SECRET",
  "a ``` b\n\n|| SECRET ``` SECRET",
  "a ``` b || SECRET ``` SECRET",
  // Other spellings of the delimiter
  "a \\|| SECRET",
  "a |\\| SECRET",
  "a \\|\\| SECRET",
  "a &#124;&#124; SECRET",
  "a |&#x7C; SECRET",
  "a &vert;| SECRET",
  // A spoiler around or beside other markup
  `||${USER} SECRET \`SECRET\` ${URL}/SECRET||`,
  "||https://example.com/SECRET||",
  "https://example.com/x||SECRET||",
  "||SECRET|| https://example.com ||SECRET||",
  ":smile:||SECRET||:smile:",
  "a || SECRET `code` SECRET",
  "a || `code` SECRET\nSECRET",
  // A code fence ends the paragraph, the spoiler above it stays unclosed
  "a ||b|| c || SECRET\n```\ncode\n```\nvisible ||SECRET",
  "a || SECRET\r\nSECRET\r\n\r\nvisible",
];

test("hidden text never reaches the model", () => {
  for (const text of HIDDEN) {
    const { masked } = maskMarkup(text);
    assert.ok(!masked.includes("SECRET"), JSON.stringify(text));
  }
});

test("hidden text never comes back in the restored translation", () => {
  for (const text of HIDDEN) {
    const { restored } = maskAndRestore(text);
    assert.ok(!restored.includes("SECRET"), JSON.stringify(text));
    assert.ok(restored.includes(MARKER), JSON.stringify(text));

    // Nor does its length: a shorter and a longer secret restore alike
    for (const other of ["S", "SECRET SECRET SECRET SECRET"]) {
      assert.equal(
        maskAndRestore(text.replaceAll("SECRET", other)).restored,
        restored,
        JSON.stringify(text),
      );
    }
  }
});

/**
 * Checks that none of the words reaches the model or comes back. For
 * messages in which the renderer hides those words.
 */
function assertHidden(text: string, ...words: string[]): void {
  const { masked, restored } = maskAndRestore(text);
  for (const word of words) {
    assert.ok(text.includes(word), `${JSON.stringify(text)} lacks ${word}`);
    assert.ok(!masked.includes(word), `to the model: ${JSON.stringify(text)}`);
    assert.ok(!restored.includes(word), `restored: ${JSON.stringify(text)}`);
  }
}

test("a line of backticks that goes on is not a code fence", () => {
  // The renderer reads these lines as a paragraph, so the spoiler is live
  assertHidden(
    "Hola amigos\n```js``` es genial ||el asesino es Bob|| vale",
    "asesino",
    "Bob",
  );
  assertHidden("zqb zqc\n```js``` zqd ||zqa|| zqe", "zqa");
  assertHidden("zqb\n```x`y\n||zqa|| zqc", "zqa");
  assertHidden("```js```js||zqa", "zqa");
  assertHidden("```| ```||zqa", "zqa");

  // What stands around the spoiler is still offered and comes back
  assert.deepEqual(
    maskAndRestore("Hola amigos\n```js``` es genial ||el asesino|| vale"),
    {
      masked: "Hola amigos\n{0} es genial {1} vale",
      restored: `Hola amigos\n\`\`\`js\`\`\` es genial ${MARKER} vale`,
    },
  );
});

test("a fence the renderer ends early hides what it holds", () => {
  // The quote ends on the third line and takes the fence with it
  assertHidden("zqb\n> ```\n> zqc\nzqd ||zqa|| zqe", "zqa");
  assert.deepEqual(maskAndRestore("zqb\n> ```\n> zqc\nzqd ||zqa|| zqe"), {
    masked: "zqb\n> {0}",
    restored: `zqb\n> ${MARKER}`,
  });

  assertHidden("> ```\nzqa ||zqb\n```\nzqc|| zqd", "zqb");
  // Backticks inside a block of another kind open nothing
  assertHidden("~~~\n```\n~~~\nzqa || zqb\n```", "zqb");
  assertHidden("$$\n```\n$$\nzqa || zqb\n```\nzqc", "zqb");
});

test("markup holding a delimiter comes back as the marker", () => {
  const cases: [string, string, string][] = [
    // A fence: the text after it is still offered
    [
      "look:\n```js\nif (a || b) {}\n```\nany idea?",
      "look:\n{0}\nany idea?",
      `look:\n${MARKER}\nany idea?`,
    ],
    ["```\na \\| b\n```\nafter", "{0}\nafter", `${MARKER}\nafter`],
    ["```\na &#124; b\n```\nafter", "{0}\nafter", `${MARKER}\nafter`],
    // A link holding a pipe spelled as an escape
    ["see ftp://a.b/x\\|y now", "see {0} now", `see ${MARKER} now`],
  ];

  for (const [text, expectedMasked, expectedRestored] of cases) {
    const { masked, restored } = maskAndRestore(text);
    assert.equal(masked, expectedMasked, text);
    assert.equal(restored, expectedRestored, text);
  }

  // A pipe alone is not a delimiter: a shell pipeline, a table and a link
  // come back as written
  for (const text of [
    "look:\n```sh\nls | wc -l\n```\nany idea?",
    "```\n| a | b |\n|---|---|\n```",
    "run `ls | wc -l` now",
    "see https://example.com/x|y now",
  ]) {
    roundTrip(text);
  }
});

test("math holding a delimiter does not shift the pairing", () => {
  // The renderer reads the first `||` as math, so the next two pair up
  assertHidden("$$ zqb||zqc $$ and ||zqa|| zqd", "zqa");
  assertHidden("$$||$$||zqb", "zqb");
  assertHidden("a ||zqa $$ || $$ zqb|| c", "zqa", "zqb");
});

test("a line break only the renderer sees does not shift the pairing", () => {
  // Two carriage returns end the paragraph between the delimiters
  assertHidden("zqb ||zqc\r\rzqd|| zqa", "zqc", "zqa");
  assertHidden("zqb ||zqc\rzqd|| zqa\r\rzqe ||zqf", "zqc", "zqd", "zqf");
  for (const separator of [LINE_SEPARATOR, PARAGRAPH_SEPARATOR]) {
    assertHidden(`a ||zqa${separator} \nzqb|| zqc`, "zqa", "zqc");
    assertHidden(`a ||zqa${separator}\r${separator}zqb|| zqc`, "zqa", "zqc");
  }

  // Windows line endings are ordinary
  assert.equal(
    maskAndRestore("a ||x|| b\r\nc ||y|| d\r\n").masked,
    "a {0} b\r\nc {1} d\r\n",
  );
});

test("a pipe spelled another way after a link still makes a delimiter", () => {
  // The link takes the first pipe, the escape or entity after it is the second
  assertHidden("ftp://a.b/|\\| zqa", "zqa");
  assertHidden("ftp://a.b/|&#124; zqa", "zqa");
  assertHidden("xhttp://a.b/|\\| zqa", "zqa");
  assertHidden("ftp://a.b/|zqb|&#124;zqa", "zqa");
  assertHidden("see ftp://a.b/|&vert; zqa", "zqa");
  assertHidden("`a|`\\|| zqa", "zqa");
});

test("a bare link swallows the delimiter that touches it", () => {
  // The renderer links up to the next space, so the spoiler never closes
  assertHidden("||www.a.b||zqa", "zqa");
  assertHidden("||http://a.b/x|| zqa tail", "zqa");
  assertHidden("||https://example.com|| zqa tail", "zqa");
  assertHidden("||see www.a.b|| zqa tail", "zqa");
  assertHidden("||||||WWW.a.b||zqa", "zqa");

  // A link that ends before the delimiter leaves it alone
  assert.equal(
    maskAndRestore("||see https://example.com now|| tail").masked,
    "{0} tail",
  );
  assert.equal(
    maskAndRestore("visit www.example.com ||x|| tail").masked,
    "visit www.example.com {0} tail",
  );
});

test("a zero-width space does not join pipes or paragraphs unseen", () => {
  const line = `\n${ZERO_WIDTH_SPACE}\n`;
  // Between two code spans the renderer drops such a line, breaks included
  assertHidden(`\`\`\`a\`\`\` zqb |${line}| zqa \`\`\`c\`\`\``, "zqa");
  assertHidden(`\`\`\`a\`\`\` x ||zqa${line}\nzqb \`\`\`c\`\`\``, "zqa", "zqb");
  assertHidden(`x ||zqa${line}\nzqb`, "zqa", "zqb");

  // Without a pipe there is nothing it could join
  roundTrip(`a${ZERO_WIDTH_SPACE}b${line}c`);
});

test("a line start the renderer rewrites does not join paragraphs", () => {
  // It marks a `+` line in the blank line above, which is then not blank
  assertHidden("||\n\n+zqe", "zqe");
  assertHidden("a ||zqa\n \n  +zqb", "zqa", "zqb");
  // It strips markers nested five deep together with the line break
  assertHidden("a ||zqa\n-+-+-\n\nzqb", "zqa", "zqb");

  // A `+` line under text and a short run of markers are ordinary
  assert.equal(
    maskAndRestore("+1 ||x|| agreed\n- - a ||y|| b").masked,
    "+1 {0} agreed\n- - a {1} b",
  );
});

test("markup that holds a wrapping character does not shift the pairing", () => {
  // `:x_:` is no emoji to the renderer, and its underscore ends the emphasis
  // that began before the first delimiter
  assertHidden("_a || b :x_: ||zqa|| zqb", "zqa");
  // The renderer pairs the backtick on the first line with the next one, so
  // what reads as two code spans here is not code there
  assertHidden("`\n`a` ||zqa `b` ||zqb|| zqc", "zqb");
  // The channel pattern lets an underscore through
  assertHidden(`_a || b <#${"a".repeat(25)}_> ||zqa|| zqb`, "zqa");

  const cases: [string, string, string][] = [
    // Code on both sides of a delimiter: nothing after the first pipe
    ["`a` ||x|| `b` tail", "{0}", `\`a\` ${MARKER}`],
    // On one side only it wraps nothing
    ["`a` ||x|| tail", "{0} tail", `\`a\` ${MARKER} tail`],
    ["head ||x|| `b` tail", "head {0} tail", `head ${MARKER} \`b\` tail`],
    // A mention opens nothing, so two of them do not wrap a spoiler
    [
      `${USER} ||x|| ${ROLE} tail`,
      "{0} tail",
      `${USER} ${MARKER} ${ROLE} tail`,
    ],
  ];

  for (const [text, expectedMasked, expectedRestored] of cases) {
    const { masked, restored } = maskAndRestore(text);
    assert.equal(masked, expectedMasked, text);
    assert.equal(restored, expectedRestored, text);
  }
});

test("a placeholder lookalike over a blank line does not join paragraphs", () => {
  // `{`, a blank line and `1}` read as one lookalike, but the blank line
  // still ends the paragraph and the spoiler in it
  assertHidden("a ||zqa {\n\n1} zqb|| zqc", "zqa", "zqc");
  assertHidden("||{\n\n1}||zqd", "zqd");

  // Without a spoiler the lookalike is masked whole and comes back
  assert.equal(roundTrip("a {\n\n1} b"), "a {0} b");
});

test("in doubt everything from the first pipe on is hidden", () => {
  const cases: [string, string, string][] = [
    // Bold text on both sides of a delimiter, in another paragraph or not
    [
      "*hi* there ||x|| and\n\nmore *text*",
      "*hi* there {0}",
      `*hi* there ${MARKER}`,
    ],
    // The first pipe, not the first delimiter
    [
      "**intro** a | b ||x|| **end**\n\nnext",
      "**intro** a {0}",
      `**intro** a ${MARKER}`,
    ],
    ["a \\| b and c &#124;&#124; d\n\nnext", "a {0}", `a ${MARKER}`],
    // Markup before the first pipe still comes back as written
    [
      `${USER} see ${URL} then **a ||x|| b** tail\n\nmore`,
      "{0} see {1} then **a {2}",
      `${USER} see ${URL} then **a ${MARKER}`,
    ],
    // Code holding the first pipe is hidden whole
    ["so `a | b` and `c || d` then", "so {0}", `so ${MARKER}`],
  ];

  for (const [text, expectedMasked, expectedRestored] of cases) {
    const { masked, restored } = maskAndRestore(text);
    assert.equal(masked, expectedMasked, text);
    assert.equal(restored, expectedRestored, text);
  }
});

interface TreeNode {
  type: string;
  value?: string;
  children?: TreeNode[];
}

/** The parser stack both views share. */
function parser() {
  return unified().use(remarkParse).use(remarkBreaks).use(remarkGfm);
}

/** The message view's parser and the reply preview's, up to the spoilers. */
const MESSAGE_VIEW = parser();
MESSAGE_VIEW.use(remarkMath, { singleDollarTextMath: false }).use(
  remarkSpoiler,
);
const REPLY_VIEW = parser();
REPLY_VIEW.use(remarkSpoiler);

/** Everything the renderer puts inside a spoiler, in either view. */
function rendererHides(text: string): string {
  const hidden: string[] = [];
  const walk = (node: TreeNode, inSpoiler: boolean) => {
    const here = inSpoiler || node.type === "spoiler";
    if (here && typeof node.value === "string") hidden.push(node.value);
    for (const child of node.children ?? []) walk(child, here);
  };

  for (const view of [MESSAGE_VIEW, REPLY_VIEW]) {
    const tree = view.runSync(view.parse(sanitise(text)));
    walk(tree as unknown as TreeNode, false);
  }

  return hidden.join("\n");
}

/** Words that stand for message text; no markup contains one. */
const WORDS = ["zqa", "zqb", "zqc", "zqd", "zqe", "zqf"];

/** Messages on which the masking and the renderer once disagreed. */
const DISAGREEMENTS: string[] = [
  "zqb zqc\n```js``` zqd ||zqa|| zqe",
  "zqb\n> ```\n> zqc\nzqd ||zqa|| zqe",
  "zqb\n```x`y\n||zqa|| zqc",
  "> ```\nzqa ||zqb\n```\nzqc|| zqd",
  "~~~\n```\n~~~\nzqa || zqb\n```",
  "$$\n```\n$$\nzqa || zqb\n```\nzqc",
  "$$ zqb||zqc $$ and ||zqa|| zqd",
  "$$||$$||zqb",
  "zqb ||zqc\r\rzqd|| zqa",
  "ftp://a.b/|\\| zqa",
  "ftp://a.b/|&#124; zqa",
  "ftp://a.b/|&vert; zqa",
  "xhttp://a.b/|\\| zqa",
  "||www.a.b||zqa",
  "||http://a.b/x|| zqa tail",
  "||see www.a.b|| zqa tail",
  `\`\`\`a\`\`\` zqb |\n${ZERO_WIDTH_SPACE}\n| zqa \`\`\`c\`\`\``,
  `\`\`\`a\`\`\` x ||zqa\n${ZERO_WIDTH_SPACE}\n\nzqb \`\`\`c\`\`\``,
  "||\n\n+zqe",
  "a ||zqa\n-+-+-\n\nzqb",
  "_a || b :x_: ||zqa|| zqb",
  "`\n`a` ||zqa `b` ||zqb|| zqc",
  "a ||zqa {\n\n1} zqb|| zqc",
  "lead ||zqa\nzqb\n\nzqc",
  "lead ||zqa ||zqb|| zqc|| zqd",
  "**bold ||zqa|| bold** zqb",
  "- item ||zqa\n\n  zqb|| zqc",
  "> quote ||zqa\nzqb|| zqc",
  "a &vert;&vert; zqa",
  "a &#x7c;&#124; zqa",
  "x www\\.a.b/|| zqa || zqb",
  "||www\\.a.b||zqa",
  "||WWW\\.||zqc",
  "www&period;a.b|| zqa || zqb || zqc",
  "http:\\/\\/a.b|| zqa || zqb || zqc",
  "&#119;ww.a.b|| zqa || zqb || zqc",
];

/** Pieces a generated message is put together from. */
const LINE_BREAKS = [
  "\n",
  "\n",
  "\n",
  "\n\n",
  "\n\n",
  "\r\n",
  "\r",
  "\n \n",
  `\n${ZERO_WIDTH_SPACE}\n`,
  LINE_SEPARATOR,
];
const LINE_STARTS = [
  "",
  "",
  "",
  "",
  "> ",
  "- ",
  "  ",
  "    ",
  "1. ",
  "# ",
  "> > ",
  "+ ",
  "-+-+-",
  "$$",
  "[x]: ",
];
const WHOLE_LINES = [
  "```",
  "```",
  "```js",
  "```js`x",
  "````",
  "~~~",
  "$$",
  "```js```",
  "<div>",
  "<!--",
  "-->",
  "---",
  "|---|---|",
];
const PIECES = [
  " ",
  " ",
  " ",
  "||",
  "||",
  "||",
  "||",
  "|",
  "\\|",
  "\\||",
  "&#124;",
  "|&#124;",
  "&vert;&vert;",
  "`",
  "``",
  "`a`",
  "`a || b`",
  "`a|`",
  "**",
  "*",
  "_",
  "~~",
  "[",
  "](http://a.b/x)",
  "](u)",
  "]",
  "<",
  ">",
  "<b>",
  "</b>",
  "$$",
  "$$ x $$",
  "http://a.b/x",
  "ftp://a.b/|",
  "www.a.b",
  "a@b.co",
  USER,
  EMOJI,
  ":x:",
  "{0}",
  "{\n\n1}",
  ":x_:",
  "ftp://a.b/x_",
  "\\",
  "&amp;",
  ".",
  "<http://a.b>",
  ZERO_WIDTH_SPACE,
  "\t",
  "```",
  "a|b",
  "|||",
  "www",
  "\\.",
  "&#46;",
  "&period;",
  "\\/",
  "www\\.a.b||",
  "www&#46;a.b||",
  "www&period;a.b||",
  "http:\\/\\/a.b||",
];

/**
 * A repeatable sequence of numbers in [0, 1). Every step is 32-bit integer
 * arithmetic: a generator that multiplies in floating point loses its low
 * bits and starts repeating after a few thousand numbers.
 */
function sequence(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** A message of a few lines, with each word used at most once. */
function generateMessage(next: () => number): string {
  const pick = (list: readonly string[]) =>
    list[Math.floor(next() * list.length)];

  const parts: string[] = [];
  let word = 0;
  const lines = 1 + Math.floor(next() * 5);
  for (let line = 0; line < lines; line++) {
    if (line > 0) parts.push(pick(LINE_BREAKS));
    parts.push(pick(LINE_STARTS));
    if (next() < 0.25) {
      parts.push(pick(WHOLE_LINES));
      continue;
    }
    const pieces = 1 + Math.floor(next() * 6);
    for (let piece = 0; piece < pieces; piece++) {
      if (next() < 0.4 && word < WORDS.length) parts.push(WORDS[word++]);
      else parts.push(pick(PIECES));
    }
  }

  return parts.join("");
}

test("a link that exists only once the text is resolved hides the same", () => {
  // The renderer looks for bare links after it has resolved escapes and
  // character references, so each of these holds a link that swallows the
  // delimiter touching it, and the pairing shifts by one
  const cases: [string, string][] = [
    ["x www\\.a.b/|| zqa || zqb", "zqb"],
    ["||www\\.a.b||zqa", "zqa"],
    ["||WWW\\.||zqc", "zqc"],
    ["www&period;a.b|| zqa || zqb || zqc", "zqb"],
    ["http:\\/\\/a.b|| zqa || zqb || zqc", "zqb"],
    ["&#119;ww.a.b|| zqa || zqb || zqc", "zqb"],
    // Every other spelling of the dot, the colon and the slash
    ["||www&#46;a.b||zqa", "zqa"],
    ["||www&#x2e;a.b||zqa", "zqa"],
    ["||www&period;a.b||zqa", "zqa"],
    ["||http&colon;//a.b||zqa", "zqa"],
    ["||http\\://a.b||zqa", "zqa"],
    ["http:&sol;/a.b|| zqa || zqb || zqc", "zqb"],
    ["http&#58;&#x2f;/a.b|| zqa || zqb || zqc", "zqb"],
  ];

  for (const [text, word] of cases) {
    // The comparison is only worth something if the parser it runs resolves
    // the spelling: it must see the word as hidden
    assert.ok(
      rendererHides(text).includes(word),
      `renderer shows ${word}: ${JSON.stringify(text)}`,
    );
    assertHidden(text, word);
  }

  // What stands before the first pipe is still offered, as it was written
  assert.deepEqual(maskAndRestore("x www\\.a.b/|| zqa || zqb"), {
    masked: "x www\\.a.b/{0}",
    restored: `x www\\.a.b/${MARKER}`,
  });

  // An escape or a reference anywhere costs the text after the first pipe,
  // whether or not it spells a link
  for (const [text, expected] of [
    ["a \\* b ||x|| tail", "a \\* b {0}"],
    ["Q&amp;A ||x|| tail", "Q&amp;A {0}"],
    ["||x|| tail AT&T; here", "{0}"],
    ['```\nputs("a \\"b\\"")\n```\nlead ||x|| tail', "{0}\nlead {1}"],
  ]) {
    assert.equal(maskAndRestore(text).masked, expected, text);
  }

  // A backslash before a letter and an ampersand that starts no reference
  // resolve to nothing else, and cost nothing
  for (const [text, expected] of [
    ["C:\\Users\\me ||x|| tail", "C:\\Users\\me {0} tail"],
    ["R&D and a & b ||x|| tail", "R&D and a & b {0} tail"],
    ["a &; b &#; c &#x; d ||x|| tail", "a &; b &#; c &#x; d {0} tail"],
  ]) {
    assert.equal(maskAndRestore(text).masked, expected, text);
  }

  // Without a pipe there is no spoiler to protect: nothing changes
  for (const text of [
    "see www\\.a.b and http:\\/\\/a.b, ok",
    "Q&amp;A at www&period;a.b &#46; done &#x2e;",
    "a \\* b \\_ c \\\\ d",
  ]) {
    assert.equal(roundTrip(text), text, text);
  }
});

test("whatever the renderer hides is in neither text", () => {
  const next = sequence(20261130);
  const messages = [...DISAGREEMENTS];
  for (let count = 0; count < 2000; count++)
    messages.push(generateMessage(next));
  assert.ok(new Set(messages).size > 1850, "the generated messages repeat");

  // How often the renderer hid a word, and how often one was still offered:
  // the comparison means nothing if either never happens
  let hiddenWords = 0;
  let offeredWords = 0;

  for (const text of messages) {
    const hidden = rendererHides(text);
    const { masked, restored } = maskAndRestore(text);

    for (const word of WORDS) {
      if (!text.includes(word)) continue;
      if (masked.includes(word)) offeredWords++;
      if (!hidden.includes(word)) continue;

      hiddenWords++;
      assert.ok(
        !masked.includes(word),
        `${word} to the model: ${JSON.stringify(text)}`,
      );
      assert.ok(
        !restored.includes(word),
        `${word} restored: ${JSON.stringify(text)}`,
      );
    }
  }

  assert.ok(hiddenWords > 450, `renderer hid ${hiddenWords} words`);
  assert.ok(offeredWords > 1500, `${offeredWords} words were offered`);
});

test("a broken spoiler placeholder is refused, never patched up", () => {
  const { masked, restore } = maskMarkup(`a ||SECRET|| b ${USER} c`);
  assert.equal(masked, "a {0} b {1} c");

  // Moved by the model: still the marker, wherever it lands
  assert.equal(restore("{1} c, a {0} b"), `${USER} c, a ${MARKER} b`);

  for (const broken of [
    "a b {1} c", // spoiler placeholder dropped
    "a {0} b c", // the other one dropped
    "a {0} {0} b {1} c", // repeated
    "a {0} b {0} c", // repeated in place of the other
    "a {0} b {1} c {2}", // invented
    "a {00} b {1} c", // not the one that was sent
    "a ||SECRET|| b {1} c", // written out by a model that could not know it
    "",
  ]) {
    assert.equal(restore(broken), null, JSON.stringify(broken));
  }
});

test("visible text around a spoiler is still offered for translation", () => {
  const cases: [string, string][] = [
    ["before ||x|| after", "before {0} after"],
    ["||x|| (after)", "{0} (after)"],
    ["*before* ||x||", "*before* {0}"],
    ["one ||x|| two\nthree ||y|| four", "one {0} two\nthree {1} four"],
    ["one || x\n\nnext paragraph", "one {0}\n\nnext paragraph"],
    ["`a || b` is code", "{0}"],
    ["```\na || b\n```\nafter || x || end", "{0}\nafter {1} end"],
  ];

  for (const [text, expected] of cases) {
    assert.equal(maskAndRestore(text).masked, expected, text);
  }
});

test("restore refuses a translation that broke a placeholder", () => {
  const { masked, restore } = maskMarkup(`hi ${USER}, read ${CHANNEL} now`);
  assert.equal(masked, "hi {0}, read {1} now");

  // Intact, reordered, or padded the way a model sometimes pads
  assert.equal(restore("oi {0}, leia {1}"), `oi ${USER}, leia ${CHANNEL}`);
  assert.equal(restore("leia {1}, {0}"), `leia ${CHANNEL}, ${USER}`);
  assert.equal(restore("oi { 0 }, leia {1 }"), `oi ${USER}, leia ${CHANNEL}`);

  for (const broken of [
    "oi, leia {1}", // missing
    "oi {0}, leia", // missing
    "oi, leia", // all missing
    "",
    "oi {0}, leia {1} {1}", // repeated
    "oi {0} {0}, leia {1}", // repeated
    "oi {0}, leia {0}", // one repeated in place of the other
    "oi {1}, leia {1}",
    "oi {0}, leia {1} {2}", // unknown
    "oi {0}, leia {1} {9999}", // unknown
    "oi {0}, leia {01}", // not the placeholder that was sent
    "oi {0}, leia {1", // cut short
    "oi {0}, leia (1)", // rewritten
    "oi 0, leia 1", // stripped
  ]) {
    assert.equal(restore(broken), null, JSON.stringify(broken));
  }
});

test("restore refuses placeholders when none were sent", () => {
  const { masked, restore } = maskMarkup("nothing special");
  assert.equal(masked, "nothing special");
  assert.equal(restore("nada de especial"), "nada de especial");
  assert.equal(restore("nada {0} de especial"), null);
});

test("restored markup is inserted literally", () => {
  // `$&` and `$1` mean something to String.replace; they must not here
  const code = "`$& $1 $$ {1}`";
  const { masked, restore } = maskMarkup(`a ${code} b ${USER}`);
  assert.equal(masked, "a {0} b {1}");
  assert.equal(restore("x {1} y {0}"), `x ${USER} y ${code}`);
});

test("markup inside code is restored with it, inside a spoiler it is not", () => {
  const spoiler = `||${USER} wins, see ${URL} and \`code\`||`;
  const { masked, restored } = maskAndRestore(`so ${spoiler} wow`);
  assert.equal(masked, "so {0} wow");
  assert.equal(restored, `so ${MARKER} wow`);

  const code = `\`${USER} ${URL} :smile:\``;
  assert.equal(roundTrip(`so ${code} wow`), "so {0} wow");
});

test("neighbouring markup shares a placeholder, separated markup does not", () => {
  assert.equal(roundTrip(`${USER}${ROLE} ${CHANNEL}\t${EMOJI}`), "{0}");
  assert.equal(roundTrip(`${USER} and ${ROLE}`), "{0} and {1}");
  assert.equal(roundTrip(`${USER}\n${ROLE}`), "{0}\n{1}");
  assert.equal(roundTrip(`${USER}, ${ROLE}`), "{0}, {1}");

  const mixed = maskAndRestore(`${EMOJI} ||x|| ${URL}`);
  assert.equal(mixed.masked, "{0}");
  assert.equal(mixed.restored, `${EMOJI} ${MARKER} ${URL}`);
});

test("text that already looks like a placeholder is masked too", () => {
  for (const lookalike of ["{0}", "{1}", "{ 0 }", "{0 }", "{9999}", "{07}"]) {
    const text = `format ${lookalike} for ${USER} please`;
    const { masked, restore } = maskMarkup(text);
    assert.equal(masked, "format {0} for {1} please", lookalike);
    assert.equal(restore(masked), text);
    // The model swapping the two is still unambiguous
    assert.equal(
      restore("para {1} formate {0}"),
      `para ${USER} formate ${lookalike}`,
    );
  }

  // Braces that cannot be confused with a placeholder are ordinary text
  for (const text of ["{x}", "{12345}", "{}", "{ }", "{{", "{1", "1}"]) {
    assert.equal(roundTrip(`a ${text} b`), `a ${text} b`, text);
  }

  // Lookalikes glued to real markup and to each other
  assert.deepEqual(placeholders(roundTrip(`{{0}} {1}${USER}{2} {3`)), [
    "{0}",
    "{1}",
  ]);
});

test("every placeholder in masked text is numbered once, in order", () => {
  for (const text of [
    ...SAMPLES,
    ...SPOILER_SAMPLES.map(([sample]) => sample),
    ...HIDDEN,
  ]) {
    const found = placeholders(maskMarkup(text).masked);
    assert.deepEqual(
      found,
      found.map((_, index) => `{${index}}`),
      JSON.stringify(text),
    );
  }
});

test("hasTranslatableText tells markup-only messages apart", () => {
  for (const text of [
    URL,
    USER,
    `${USER} ${EMOJI}`,
    "||a whole spoiler||",
    "|| a spoiler that never closes",
    "||one|| ||two||",
    `||ask ${USER} about it||`,
    `||hidden|| ${USER} 123`,
    MARKER,
    "`code only`",
    FENCE,
    `${USER}, ${ROLE}!`,
    "😀 ❤️",
    "123 + 456 = 579",
    "",
    "   \n ",
  ]) {
    assert.equal(hasTranslatableText(maskMarkup(text).masked), false, text);
  }

  for (const text of [
    "hello",
    `${USER} olá`,
    `é ${URL}`,
    "||spoiler|| então",
    "こんにちは",
  ]) {
    assert.equal(hasTranslatableText(maskMarkup(text).masked), true, text);
  }

  // The model's padded form of a placeholder is not text either
  assert.equal(hasTranslatableText("{ 0 } { 1 }"), false);
});

test("text over the limit is protected whole", () => {
  const text = "secret ||x|| ".repeat(400);
  assert.ok(text.length > MASK_MAX_CHARS);

  const { masked, restore } = maskMarkup(text);
  assert.equal(masked, "{0}");
  assert.equal(hasTranslatableText(masked), false);
  // It was not scanned, so any of it may be hidden: none of it comes back
  assert.equal(restore("{0}"), MARKER);
  assert.equal(restore("no placeholder"), null);
});

/** Repeats a unit up to a length, the way a hostile message would. */
function fill(unit: string, length = 2000): string {
  return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
}

test("pathological input is handled quickly", () => {
  const inputs: string[] = [
    fill("`"),
    fill("` "),
    fill("` `` ``` ```` "),
    fill("``` "),
    fill("```\n"),
    fill("|"),
    fill("||"),
    fill("|| "),
    fill("*||"),
    fill("||\n"),
    fill("\\|"),
    fill("&#124;"),
    fill("&#000000000000"),
    fill("]("),
    fill("](a"),
    fill("](a 'b"),
    fill("]((((("),
    fill("[a]("),
    fill(":"),
    fill(":a"),
    fill(":1"),
    fill("@"),
    fill("a@"),
    fill("a@a."),
    fill("<@"),
    fill("<t:1"),
    fill("<https://a"),
    fill("{"),
    fill("{1"),
    fill("{ 1 "),
    fill("http://"),
    fill("https://a.b/))))))"),
    fill("https://a.b/|"),
    fill("mailto:"),
    fill("h"),
    fill("\n"),
    fill(" \n"),
    fill("a\n\n"),
    fill("> "),
    fill("*_~[]()<>`"),
    fill("||`||*"),
    fill("||www."),
    fill("||://"),
    fill("||\n \n+"),
    fill("||-+-+-\n"),
    fill("||{\n1}"),
    fill("||`a`"),
    fill("$$||"),
    fill("\\|&vert;"),
    fill("||\\."),
    fill("||&a"),
    fill("||&#1"),
    fill("||&#x"),
    fill(`||&${"a".repeat(40)}`),
    fill("&period;||"),
    fill(`${USER} `),
    fill("{0} "),
    fill("a", MASK_MAX_CHARS),
    fill("`|", MASK_MAX_CHARS),
    fill("](", MASK_MAX_CHARS),
    fill("||*", MASK_MAX_CHARS + 1),
  ];

  // Warm up, so the first input is not charged for compilation
  maskAndRestore(`${USER} ||x|| \`y\` ${URL}`);

  for (const input of inputs) {
    const started = performance.now();
    const { masked, restore } = maskMarkup(input);
    const restored = restore(masked);
    hasTranslatableText(masked);
    const elapsed = performance.now() - started;

    // Whatever could be a spoiler comes back as a marker; the rest is whole
    assert.ok(restored !== null, JSON.stringify(input.slice(0, 12)));
    if (input.length <= MASK_MAX_CHARS && !/[|&]/.test(input))
      assert.equal(restored, input, JSON.stringify(input.slice(0, 12)));
    // Each of these takes well under a millisecond or two when the work is
    // linear; a quadratic pass over 2000 characters would still pass, a
    // backtracking blow-up would not
    assert.ok(
      elapsed < 250,
      `${JSON.stringify(input.slice(0, 12))} took ${elapsed}ms`,
    );
  }
});

test("restore is quick on a long hostile translation", () => {
  const { restore } = maskMarkup(`hi ${USER}`);
  for (const unit of ["{", "{ ", "{1", "{0} ", "{ 0", "}"]) {
    const started = performance.now();
    restore(fill(unit, 20000));
    assert.ok(performance.now() - started < 250, unit);
  }
});
