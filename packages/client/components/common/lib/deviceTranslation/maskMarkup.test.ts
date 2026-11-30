// Specs for markup masking around on-device translation. Run with Node's
// built-in runner:
//   node --conditions=browser --test components/common/lib/deviceTranslation/maskMarkup.test.ts
//
// Two promises are tested hardest: whatever a spoiler hides never appears in
// the text handed to the model, and a translation that lost, repeated or
// invented a placeholder is refused instead of being patched up.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MASK_MAX_CHARS,
  hasTranslatableText,
  maskMarkup,
} from "./maskMarkup.ts";

const USER = "<@01HZX3V5K8Q2M4N6P7R9S0T1VW>";
const ROLE = "<%01HZX3V5K8Q2M4N6P7R9S0T1VX>";
const CHANNEL = "<#01HZX3V5K8Q2M4N6P7R9S0T1VY>";
const EMOJI = ":01HZX3V5K8Q2M4N6P7R9S0T1VZ:";
const URL = "https://example.com/a_b/c?d=1&e=(f)#g";
const FENCE = "```js\nconst a = `x` || y;\n\nreturn <@nobody>;\n```";

/** A placeholder as the module writes it. */
const RE_PLACEHOLDER = /\{[0-9]{1,4}\}/g;

function placeholders(masked: string): string[] {
  return masked.match(RE_PLACEHOLDER) ?? [];
}

/** Masks, checks the identity round trip, and returns the masked text. */
function roundTrip(text: string): string {
  const { masked, restore } = maskMarkup(text);
  assert.equal(restore(masked), text);
  return masked;
}

/** Text that mixes every kind of markup, for the round trip. */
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
  "the ending is ||he dies|| sadly",
  "unclosed || everything after\nstill hidden\n\nnew paragraph",
  `||${USER} did it with \`code\` ${URL}||`,
  `${USER}${ROLE} ${CHANNEL}\t${EMOJI}`,
  "meet at <t:1700000000:R> or <t:1700000000>",
  "format {0} and { 12 } and {x} and {12345}",
  "10:30:45 is a time, a:b:c is not",
  "- item ||one|| two\n- item ||three\n- four || five",
  "**bold ||x|| bold** and [a || b](https://example.com) c || d",
  "tabs\tand\r\nwindows lines ||x||\r\n",
  "```\nunclosed fence || with pipes",
  "a \\|| b and c &#124;&#124; d",
  "😀 emoji ❤️ and accents áéíõç ñ",
];

test("masking then restoring unchanged text is the identity", () => {
  for (const text of SAMPLES) roundTrip(text);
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

test("a spoiler is one placeholder and comes back still wrapped", () => {
  const { masked, restore } = maskMarkup("the ending is ||he dies|| sadly");
  assert.equal(masked, "the ending is {0} sadly");
  assert.equal(
    restore("o final é {0} infelizmente"),
    "o final é ||he dies|| infelizmente",
  );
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
    const masked = roundTrip(text);
    assert.ok(!masked.includes("SECRET"), JSON.stringify(text));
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
    assert.equal(roundTrip(text), expected, text);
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

test("markup inside a spoiler or inside code is restored with it", () => {
  const spoiler = `||${USER} wins, see ${URL} and \`code\`||`;
  assert.equal(roundTrip(`so ${spoiler} wow`), "so {0} wow");

  const code = `\`${USER} ${URL} :smile:\``;
  assert.equal(roundTrip(`so ${code} wow`), "so {0} wow");
});

test("neighbouring markup shares a placeholder, separated markup does not", () => {
  assert.equal(roundTrip(`${USER}${ROLE} ${CHANNEL}\t${EMOJI}`), "{0}");
  assert.equal(roundTrip(`${USER} and ${ROLE}`), "{0} and {1}");
  assert.equal(roundTrip(`${USER}\n${ROLE}`), "{0}\n{1}");
  assert.equal(roundTrip(`${USER}, ${ROLE}`), "{0}, {1}");
  assert.equal(roundTrip(`${EMOJI} ||x|| ${URL}`), "{0}");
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
  for (const text of [...SAMPLES, ...HIDDEN]) {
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
  assert.equal(restore("{0}"), text);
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
    fill(`${USER} `),
    fill("{0} "),
    fill("a", MASK_MAX_CHARS),
    fill("`|", MASK_MAX_CHARS),
    fill("](", MASK_MAX_CHARS),
    fill("||*", MASK_MAX_CHARS + 1),
  ];

  // Warm up, so the first input is not charged for compilation
  roundTrip(`${USER} ||x|| \`y\` ${URL}`);

  for (const input of inputs) {
    const started = performance.now();
    const { masked, restore } = maskMarkup(input);
    const restored = restore(masked);
    hasTranslatableText(masked);
    const elapsed = performance.now() - started;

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
