// Source-scan spec for the translation router's callers. The router in
// `translation.ts` only keeps sensitive text on the device if every caller
// tags its text honestly, and the callers are Solid components that cannot
// load under Node, so this reads them as text and pins the call shapes:
//
//  K1  `translation.ts`: one endpoint address, one network call site (both in
//      `attempt`), one env read (in `googleTranslateAllowed`), no imports, no
//      logging, and a shared router that starts with no engine chosen;
//  K2  no other source file names the endpoint;
//  K3  nothing outside `translation.ts` calls the transport (`translateText`);
//  K4  `Message.tsx` classifies the row once, decides eligibility once from
//      that answer, and mounts its two translations behind that decision;
//  K5  `MessageTranslation.tsx` tags its call, renders only an "ok" result,
//      hands a locked app no text, and asks again when the lock really
//      changes (it is read through a memo), not each time it is re-read;
//  K6  the caption readers classify the call, with the real connection state;
//  K7  the caption publisher and its button use the same classifier;
//  K8  `state.tsx` drops a relayed caption unless the call is plain, and
//      detaches captions before it forgets the call was encrypted;
//  K9  the callers of the router's `translate` are a fixed set, and each
//      passes a computed sensitivity;
//  K10 one module builds the on-device translator and its worker;
//  K11 one component drives the router's engine choice and lock, the purges
//      are called from a fixed set of files, and the settings page purges
//      only when a language pack is deleted, right after removing it;
//  K13 the router's factories never leave `translation.ts`, and the router
//      is only ever imported by name.
//
// (There is no K12: the endpoint rule it would state is K2.)
//
// Matching ignores comments, whitespace and trailing commas, so a reformat
// does not move it.
//
// Run: node --conditions=browser --test \
//   components/common/lib/translationCallers.scan.test.ts
// `SCAN_ROOT=<path>` scans another copy of `packages/client` (named controls).

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT =
  process.env.SCAN_ROOT || fileURLToPath(new URL("../../../", import.meta.url));

const TRANSLATION = "components/common/lib/translation.ts";
const MESSAGE = "components/app/interface/channels/text/Message.tsx";
const MESSAGE_TRANSLATION =
  "components/app/interface/channels/text/MessageTranslation.tsx";
const PARTICIPANT_CAPTION =
  "components/ui/components/features/voice/callCard/ParticipantCaption.tsx";
const CAPTION_SPEAKER = "components/rtc/components/CaptionSpeaker.tsx";
const CAPTION_PUBLISHER = "components/rtc/components/CaptionPublisher.tsx";
const CAPTIONS_BUTTON =
  "components/ui/components/features/voice/callCard/VoiceCaptionsButton.tsx";
const RTC_STATE = "components/rtc/state.tsx";

const ENDPOINT = "translate.googleapis.com";

// ---- Source helpers ---------------------------------------------------------

interface Source {
  /** The file as written */
  raw: string;
  /** Comments blanked out; same length as `raw` */
  code: string;
  /** Comments and string contents blanked out; same length as `raw` */
  mask: string;
}

/**
 * Blank out comments (and, in `mask`, string contents) while keeping every
 * index where it was. Quoted strings end at the line break, so an apostrophe
 * in JSX text costs one line at most. Regex literals are not recognized.
 */
function scanSource(raw: string): Source {
  const code = raw.split("");
  const mask = raw.split("");
  const blank = (chars: string[], at: number) => {
    if (chars[at] !== "\n") chars[at] = " ";
  };

  let i = 0;
  while (i < raw.length) {
    const char = raw[i];
    const next = raw[i + 1];
    if (char === "/" && next === "/") {
      for (; i < raw.length && raw[i] !== "\n"; i++) {
        blank(code, i);
        blank(mask, i);
      }
    } else if (char === "/" && next === "*") {
      const end = raw.indexOf("*/", i + 2);
      const stop = end < 0 ? raw.length : end + 2;
      for (; i < stop; i++) {
        blank(code, i);
        blank(mask, i);
      }
    } else if (char === '"' || char === "'" || char === "`") {
      i++;
      while (i < raw.length && raw[i] !== char) {
        if (char !== "`" && raw[i] === "\n") break;
        if (raw[i] === "\\") blank(mask, i++);
        if (i < raw.length) blank(mask, i++);
      }
      i++;
    } else {
      i++;
    }
  }

  return { raw, code: code.join(""), mask: mask.join("") };
}

const raws = new Map<string, string>();

/** A file as written, by its path under `packages/client`. */
function rawOf(path: string): string {
  let found = raws.get(path);
  if (found === undefined) {
    found = readFileSync(join(ROOT, path), "utf8");
    raws.set(path, found);
  }
  return found;
}

const sources = new Map<string, Source>();

/** A scanned file, by its path under `packages/client`. */
function source(path: string): Source {
  let found = sources.get(path);
  if (!found) {
    found = scanSource(rawOf(path));
    sources.set(path, found);
  }
  return found;
}

/** Drop all whitespace, and the trailing commas a formatter adds. */
function norm(text: string): string {
  return text.replace(/\s+/g, "").replace(/,(?=[)}\]])/g, "");
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function indexesOf(haystack: string, pattern: RegExp): number[] {
  return [...haystack.matchAll(pattern)].map((match) => match.index);
}

/** Index of the bracket that closes the one at `open`. */
function closeOf(src: Source, open: number): number {
  let depth = 0;
  for (let i = open; i < src.mask.length; i++) {
    const char = src.mask[i];
    if (char === "(" || char === "{" || char === "[") depth++;
    else if (char === ")" || char === "}" || char === "]") {
      if (--depth === 0) return i;
    }
  }
  assert.fail(`unbalanced bracket at ${open}`);
}

type Range = [start: number, end: number];

function trimRange(src: Source, [start, end]: Range): Range {
  while (start < end && /\s/.test(src.code[start])) start++;
  while (end > start && /\s/.test(src.code[end - 1])) end--;
  return [start, end];
}

/** Split a range on a separator that sits outside every bracket. */
function splitTop(
  src: Source,
  [start, end]: Range,
  separator: string,
): Range[] {
  const parts: Range[] = [];
  let depth = 0;
  let from = start;
  for (let i = start; i < end; i++) {
    const char = src.mask[i];
    if (char === "(" || char === "{" || char === "[") depth++;
    else if (char === ")" || char === "}" || char === "]") depth--;
    else if (depth === 0 && src.mask.startsWith(separator, i)) {
      parts.push(trimRange(src, [from, i]));
      from = i + separator.length;
      i = from - 1;
    }
  }
  parts.push(trimRange(src, [from, end]));
  return parts;
}

const text = (src: Source, [start, end]: Range) => src.code.slice(start, end);

/** Body of `function name(...) { ... }`, by brace matching. */
function functionBody(src: Source, name: string): Range {
  const starts = indexesOf(
    src.mask,
    new RegExp(`\\bfunction\\s+${name}\\s*\\(`, "g"),
  );
  assert.equal(starts.length, 1, `expected one function ${name}`);
  const params = src.mask.indexOf("(", starts[0]);
  const open = src.mask.indexOf("{", closeOf(src, params));
  assert.ok(open >= 0, `function ${name} has no body`);
  return [open, closeOf(src, open) + 1];
}

const inside = (at: number, [start, end]: Range) => at >= start && at < end;

interface Call {
  at: number;
  /** The whole `(...)` */
  span: Range;
  args: Range[];
}

/** Every call of `callee` (a regex source), with its arguments. */
function callsOf(src: Source, callee: string): Call[] {
  const pattern = new RegExp(`(?<![.\\w$#])${callee}\\s*\\(`, "g");
  return [...src.mask.matchAll(pattern)]
    .filter((match) => !/\bfunction\s+$/.test(src.mask.slice(0, match.index)))
    .map((match) => {
      const open = match.index + match[0].length - 1;
      const close = closeOf(src, open);
      const args = splitTop(src, [open + 1, close], ",").filter(
        ([start, end]) => end > start,
      );
      return { at: match.index, span: [open, close + 1] as Range, args };
    });
}

/**
 * The properties of an object literal, key to value text, or `null` when the
 * range is anything else. A shorthand property maps to its own name, and a
 * spread is not a property.
 */
function objectLiteral(src: Source, range: Range): Map<string, string> | null {
  const [start, end] = trimRange(src, range);
  if (src.mask[start] !== "{" || closeOf(src, start) !== end - 1) return null;
  const properties = new Map<string, string>();
  for (const part of splitTop(src, [start + 1, end - 1], ",")) {
    if (part[1] === part[0]) continue;
    const [key, value] = splitTop(src, part, ":");
    const name = text(src, key).replace(/^["']|["']$/g, "");
    if (name.startsWith("...")) continue;
    properties.set(name, value ? src.code.slice(value[0], part[1]) : name);
  }
  return properties;
}

/** The options object of a `translate(text, target, options)` call. */
function optionsOf(src: Source, call: Call, where: string) {
  assert.ok(call.args.length >= 3, `${where}: translate() without options`);
  const options = objectLiteral(src, call.args[2]);
  assert.ok(options, `${where}: translate() options are not an object literal`);
  return options;
}

const SKIPPED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "styled-system",
]);

/** Every non-test `.ts`/`.tsx` under `components/` and `src/`. */
function sourceFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(path);
      } else if (
        entry.isFile() &&
        /\.tsx?$/.test(entry.name) &&
        !/\.test\./.test(entry.name)
      ) {
        found.push(path);
      }
    }
  };
  walk("components");
  walk("src");
  return found.sort();
}

const FILES = sourceFiles();

/** The files whose text mentions `needle`, scanned. */
function filesNaming(needle: string): [string, Source][] {
  return FILES.flatMap((path): [string, Source][] =>
    rawOf(path).includes(needle) ? [[path, source(path)]] : [],
  );
}

/**
 * The files that have `name` as a whole word anywhere, comments included.
 * Deliberately blunt: for a name that belongs to a few files, a mention in
 * any other file is worth a look, whatever form it takes.
 */
function filesMentioning(name: string): string[] {
  const word = new RegExp(`(?<![\\w$])${name}(?![\\w$])`);
  return FILES.filter((path) => word.test(rawOf(path)));
}

/** Index of the `;` that ends the statement running through `from`. */
function statementEnd(src: Source, from: number): number {
  let depth = 0;
  for (let i = from; i < src.mask.length; i++) {
    const char = src.mask[i];
    if (char === "(" || char === "{" || char === "[") depth++;
    else if (char === ")" || char === "}" || char === "]") depth--;
    else if (char === ";" && depth === 0) return i;
  }
  assert.fail(`unterminated statement at ${from}`);
}

/** Whether an import specifier leads to the router or the barrel over it. */
const isRouter = (specifier: string) =>
  specifier === "@revolt/common" || /(^|\/)translation(\.ts)?$/.test(specifier);

const IMPORTS =
  /\bimport\s+(type\s+)?(?:[\w$]+\s*,\s*)?(?:\{([^}]*)\}|\*\s*as\s+([\w$]+))\s*from\s*["']([^"']+)["']/g;

const REEXPORTS =
  /\bexport\s+(type\s+)?(?:\{([^}]*)\}|\*(?:\s*as\s+[\w$]+)?)\s*from\s*["']([^"']+)["']/g;

/** The names inside an import or export clause, without `type` or aliases. */
function clauseNames(clause: string): string[] {
  return clause
    .split(",")
    .map((name) =>
      name
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0]
        .trim(),
    )
    .filter(Boolean);
}

/** The files that import `name` as a value from the router or its barrel. */
function routerImportersOf(name: string): string[] {
  return filesNaming(name)
    .filter(([, src]) =>
      [...src.code.matchAll(IMPORTS)].some(
        ([, typeOnly, names, , specifier]) =>
          !typeOnly &&
          isRouter(specifier) &&
          names !== undefined &&
          clauseNames(names).includes(name),
      ),
    )
    .map(([path]) => path);
}

const BOOTSTRAP = "components/common/lib/deviceTranslation/bootstrap.ts";
const DEVICE_ENGINE = "components/common/lib/deviceTranslation/deviceEngine.ts";
const PACK_STORE = "components/common/lib/deviceTranslation/packStore.ts";
const TRANSLATION_WORKER = "components/state/TranslationWorker.tsx";
const E2EE = "components/client/e2ee.ts";
const ACCOUNT_RESET = "components/state/accountReset.ts";
const COMMON_BARREL = "components/common/index.tsx";
const LANGUAGE_PAGE = "components/app/interface/settings/user/Language.tsx";

/** The pinned classification of a call, as the caption readers write it. */
const CALL_SHAPE = (owner: string, connected: string) =>
  `classifyCall({capable:${owner}.callE2EECapable(),` +
  `modeKind:${owner}.callMode()?.kind,connected:${connected}})`;

// ---- K1 ---------------------------------------------------------------------

test("K1: translation.ts keeps the endpoint, the network call and the env read in one place each", () => {
  const src = source(TRANSLATION);
  const attempt = functionBody(src, "attempt");
  const allowed = functionBody(src, "googleTranslateAllowed");

  // The address: once in the whole file (comments included), in `attempt`.
  assert.equal(count(src.raw, ENDPOINT), 1, "one endpoint literal");
  assert.ok(inside(src.code.indexOf(ENDPOINT), attempt), "endpoint in attempt");
  assert.equal(count(src.code, "googleapis"), 1, "no second Google address");

  // The network: every call site is in `attempt`, and outside it the global
  // is only ever named as a type.
  const calls = indexesOf(src.mask, /\b(?:fetch|fetchFn)\s*\(/g);
  assert.ok(calls.length >= 1, "no fetch call site found");
  for (const at of calls) assert.ok(inside(at, attempt), `fetch call at ${at}`);
  for (const at of indexesOf(src.mask, /(?<![\w$])fetch\b/g)) {
    if (inside(at, attempt)) continue;
    assert.match(src.mask.slice(0, at), /\btypeof\s+$/, `bare fetch at ${at}`);
  }
  assert.doesNotMatch(
    src.mask,
    /\b(?:XMLHttpRequest|sendBeacon|WebSocket|EventSource)\b/,
  );

  // The build flag: one read, in `googleTranslateAllowed`.
  const envReads = indexesOf(src.mask, /\bimport\s*\.\s*meta\b/g);
  assert.equal(envReads.length, 1, "one import.meta read");
  assert.ok(inside(envReads[0], allowed), "env read in googleTranslateAllowed");
  assert.equal(count(norm(src.code), "import.meta.env"), 1);

  // No imports of any kind, and no logging.
  assert.equal(indexesOf(src.mask, /\bimport\b/g).length, 1, "an import");
  assert.doesNotMatch(src.mask, /\brequire\s*\(/);
  assert.doesNotMatch(src.mask, /\bconsole\b/);

  // The shared router starts with no engine chosen. The app chooses one from
  // the user's setting; a default written here would send ordinary messages
  // to Google before the user had a say.
  const flat = norm(src.code);
  assert.ok(
    flat.includes("letpreferred:EngineId|null=null;"),
    "a new router has an engine chosen",
  );
  assert.equal(
    indexesOf(src.mask, /(?<![\w$.])preferred\s*=(?!=)/g).length,
    1,
    "the choice is written outside its setter",
  );
  assert.ok(
    flat.includes('preferred=id==="device"||id==="google"?id:null;'),
    "the setter stores something other than what it is given",
  );
  assert.doesNotMatch(flat, /setPreferredEngine\(["'`]/, "a hard-coded engine");

  // Only the exported setter reaches the shared router's own.
  const setter = functionBody(src, "setPreferredEngine");
  const sets = indexesOf(src.mask, /\.\s*setPreferredEngine(?![\w$])/g);
  assert.equal(sets.length, 1, "shared.setPreferredEngine outside the setter");
  assert.ok(
    inside(sets[0], setter),
    "shared.setPreferredEngine at module scope",
  );
  assert.equal(norm(text(src, setter)), "{shared.setPreferredEngine(id);}");

  // One shared router, and after it nothing runs at module scope: the rest
  // of the file is exported function declarations.
  const made = callsOf(src, "createTranslationRouter");
  assert.equal(made.length, 1, "one router is built in this file");
  assert.ok(
    flat.includes(
      "constshared=createTranslationRouter();exportfunctiontranslate(",
    ),
    "something follows the shared router's creation",
  );
  let outer = "";
  let depth = 0;
  for (let i = statementEnd(src, made[0].at) + 1; i < src.mask.length; i++) {
    const char = src.mask[i];
    if (char === "(" || char === "{" || char === "[") depth++;
    else if (char === ")" || char === "}" || char === "]") depth--;
    else if (depth === 0) outer += char;
  }
  assert.match(
    norm(outer),
    /^(?:exportfunction[\w$]+:[\w$<>]+)+$/,
    "a module-scope statement after the shared router",
  );

  // The old name for the build gate is gone, comments included, so nothing
  // can pick it up again as a general "translation works here" check.
  assert.deepEqual(filesMentioning("translationAvailable"), []);
});

// ---- K2 ---------------------------------------------------------------------

test("K2: no other source file names the translation endpoint", () => {
  // Scoped to `components/` and `src/`. The CSP script
  // (`scripts/injectAndroidCsp.mjs`) and `android/app/build.gradle` name the
  // host too, to allow or strip it per build; they hand it no text.
  const allowed: Record<string, string> = {
    [TRANSLATION]: "the transport itself (pinned to one literal by K1)",
    "components/common/lib/env.ts":
      "the ENABLE_GOOGLE_TRANSLATE flag's doc comment; comment only",
  };

  const named = filesNaming(ENDPOINT).map(([path]) => path);
  assert.ok(named.includes(TRANSLATION), "the scan found nothing at all");
  assert.deepEqual(
    named.filter((path) => !(path in allowed)),
    [],
  );

  // A file excused for its comment must not have the address in code.
  for (const path of named) {
    if (path === TRANSLATION) continue;
    assert.ok(!source(path).code.includes(ENDPOINT), `${path} has it in code`);
  }
});

// ---- K3 ---------------------------------------------------------------------

test("K3: nothing outside translation.ts calls the transport", () => {
  const callers = filesNaming("translateText")
    .filter(([path]) => path !== TRANSLATION)
    .filter(([, src]) => /\btranslateText\s*\(/.test(src.code))
    .map(([path]) => path);
  assert.deepEqual(callers, []);

  // The scan is live: the transport's own method is where it should be.
  assert.match(source(TRANSLATION).code, /\btranslateText\s*\(/);
});

// ---- K4 ---------------------------------------------------------------------

// Encrypted and Protected rows translate too, on the device only. What keeps
// their text away from Google is the tag each mount passes on, so the tag has
// one source (`classifyMessage`), the decision to offer a translation reads
// that same tag, and no mount can be given a tag of its own.
test("K4: Message.tsx classifies the row once and gates both translations on it", () => {
  const src = source(MESSAGE);
  const flat = norm(src.code);

  assert.ok(
    flat.includes(
      "constsensitivity=()=>classifyMessage({encrypted:isEncrypted(),rowScope:rowScope()});",
    ),
    "sensitivity comes from classifyMessage",
  );
  assert.equal(count(flat, "classifyMessage("), 1);
  assert.doesNotMatch(
    src.code,
    /["'`](?:plain|e2ee)["'`]/,
    "a sensitivity written out by hand",
  );

  // One eligibility decision, fed the row's own classification.
  const eligible = callsOf(src, "translationEligible");
  assert.equal(eligible.length, 1, "one translationEligible() call");
  assert.equal(count(flat, "translationEligible("), 1);
  const [decision] = eligible;
  assert.equal(decision.args.length, 1);
  const input = objectLiteral(src, decision.args[0]);
  assert.ok(input, "translationEligible() input is not an object literal");
  assert.ok(
    !norm(text(src, decision.args[0])).includes("..."),
    "a spread in the translationEligible() input",
  );
  assert.deepEqual(
    Object.fromEntries([...input].map(([key, value]) => [key, norm(value)])),
    {
      sensitivity: "sensitivity()",
      engine: 'state.settings.getValue("translation:engine")',
      googleAllowed: "googleTranslateAllowed()",
      deviceAvailable: "deviceTranslationAvailable()",
    },
  );

  // The two availability checks are only ever inputs of that decision: read
  // on their own they would offer a translation the row is not eligible for.
  const importSpans = [...src.mask.matchAll(/\bimport\s[^;]*;/g)].map(
    (match): Range => [match.index, match.index + match[0].length],
  );
  for (const name of ["googleTranslateAllowed", "deviceTranslationAvailable"]) {
    const uses = indexesOf(
      src.mask,
      new RegExp(`(?<![\\w$])${name}(?![\\w$])`, "g"),
    ).filter((at) => !importSpans.some((span) => inside(at, span)));
    assert.equal(uses.length, 1, `${name} is read more than once`);
    assert.ok(inside(uses[0], decision.span), `${name} outside the decision`);
  }

  // `translatable` is that decision and narrower conditions: a plain `&&`
  // chain, so every term must hold.
  const definitions = [
    ...src.mask.matchAll(/\bconst\s+translatable\s*=\s*\(\s*\)\s*=>/g),
  ];
  assert.equal(definitions.length, 1, "one translatable accessor");
  const from = definitions[0].index + definitions[0][0].length;
  const gate = trimRange(src, [from, statementEnd(src, from)]);
  const gateText = src.mask.slice(...gate);
  assert.ok(!gateText.includes("||"), "an || in the gate");
  assert.doesNotMatch(gateText, /\?(?!\.)/, "a ?? or a ternary in the gate");
  assert.ok(
    splitTop(src, gate, "&&").some(
      ([start, end]) => start === decision.at && end === decision.span[1],
    ),
    "translationEligible() is not a term of the gate",
  );

  // Two mounts: the ordinary row and the decrypted Protected row.
  const tags = indexesOf(src.mask, /<MessageTranslation\b/g);
  assert.equal(tags.length, 2, "two <MessageTranslation> mounts");

  for (const tag of tags) {
    // Directly inside a <Show> whose only prop is the condition, so there is
    // no fallback and no wrapper between the gate and the mount.
    const show = src.mask.lastIndexOf("<Show", tag);
    assert.ok(show >= 0, "<MessageTranslation> is not inside a <Show>");
    const when = /^<Show\s+when\s*=\s*\{/.exec(src.mask.slice(show, tag));
    assert.ok(when, "the <Show> has no when");
    const open = show + when[0].length - 1;
    const close = closeOf(src, open);
    assert.ok(close < tag, "<MessageTranslation> sits in the condition");
    assert.equal(
      norm(src.code.slice(close + 1, tag)),
      ">",
      "something stands between the gate and <MessageTranslation>",
    );

    // Every term must hold, and `translatable()` is one of them.
    const condition: Range = [open + 1, close];
    const whole = src.mask.slice(...condition);
    assert.ok(!whole.includes("||"), "an || in a mount's gate");
    assert.doesNotMatch(whole, /\?(?!\.)/, "a ?? or a ternary in a mount");
    const terms = splitTop(src, condition, "&&").map((term) =>
      norm(text(src, term)),
    );
    assert.ok(terms.includes("translatable()"), "a mount without the gate");

    // The props it is given: the row's own tag, once, and nothing spread in
    // that could replace it.
    let end = tag;
    for (let depth = 0; end < src.mask.length; end++) {
      const char = src.mask[end];
      if (char === "{") depth++;
      else if (char === "}") depth--;
      else if (char === ">" && depth === 0) break;
    }
    const props = norm(src.code.slice(tag, end));
    assert.equal(count(props, "sensitivity="), 1, "one sensitivity prop");
    assert.ok(
      props.includes("sensitivity={sensitivity()}"),
      "sensitivity prop",
    );
    assert.ok(props.includes("messageId={props.message.id}"), "messageId prop");
    assert.ok(!props.includes("..."), "a spread on <MessageTranslation>");
  }

  // Neither name is used anywhere else in the file, so neither can be
  // shadowed or reassigned between its definition and a mount: the accessor
  // and its two reads; the tag's definition, its key and value in the
  // decision, and its key and value on each mount.
  const uses = (name: string) =>
    indexesOf(src.mask, new RegExp(`(?<![\\w$])${name}(?![\\w$])`, "g")).length;
  assert.equal(uses("translatable"), 1 + tags.length);
  assert.equal(uses("sensitivity"), 3 + 2 * tags.length);

  // And no other file mounts the component with a tag of its own.
  assert.deepEqual(filesMentioning("MessageTranslation"), [
    MESSAGE,
    MESSAGE_TRANSLATION,
  ]);
});

// ---- K5 ---------------------------------------------------------------------

test("K5: MessageTranslation.tsx tags its call and renders only an ok result", () => {
  const src = source(MESSAGE_TRANSLATION);
  assert.ok(!src.code.includes("translateText"), "the transport is named");

  const calls = callsOf(src, "translate");
  assert.ok(calls.length >= 1, "no translate() call");
  for (const call of calls) {
    const options = optionsOf(src, call, MESSAGE_TRANSLATION);
    assert.ok(options.has("sensitivity"), "translate() without sensitivity");
    assert.ok(options.has("messageId"), "translate() without messageId");
    assert.doesNotMatch(options.get("sensitivity")!, /^\s*["'`]/, "hard-coded");
  }
  assert.doesNotMatch(src.code, /["'`]plain["'`]/, "a hard-coded plain tag");

  // The result is only ever tested for "ok".
  const flat = norm(src.code);
  const reads = count(flat, ".status");
  assert.ok(reads >= 1, "the result status is never read");
  assert.equal(count(flat, '.status==="ok"'), reads, "a non-ok status test");

  // The lock is part of the request, so a row that was refused while the app
  // was locked asks again when it unlocks.
  const resources = callsOf(src, "createResource");
  assert.equal(resources.length, 1, "one createResource() call");
  const [request, fetcher] = resources[0].args;
  assert.ok(request && fetcher, "createResource() without a fetcher");
  const tuple = norm(text(src, request));

  // The lock state is stored again, as a new object, every time the shell is
  // asked for it. Read in the request itself, each of those reads would start
  // every row's request again, so it gets there through a memo, which passes
  // on a real change only.
  assert.ok(
    !tuple.includes("appLocked("),
    "the request starts again on every read of the lock state",
  );
  assert.equal(
    tuple,
    "()=>[...inputs(),retry(),locked()]asconst",
    "the lock is not part of the request",
  );
  const memo = "constlocked=createMemo(()=>appLocked());";
  assert.equal(
    count(flat, memo),
    1,
    "the lock does not reach the request through a memo",
  );
  assert.ok(
    flat.indexOf(memo) < flat.indexOf("createResource("),
    "the lock memo is declared after the request that reads it",
  );

  // `appLocked` is the app's own lock state: imported once, from the lock
  // module, and given no other meaning in this file.
  const named = /(?<![\w$])appLocked(?![\w$])/;
  const lockImports = [...src.code.matchAll(IMPORTS)].flatMap(
    ([, typeOnly, names, namespace, specifier]) =>
      (names ?? `* as ${namespace}`)
        .split(",")
        .filter((name) => named.test(name))
        .map((name) => `${typeOnly ?? ""}${name.trim()} from ${specifier}`),
  );
  assert.deepEqual(
    lockImports,
    ["appLocked from @revolt/client/appLock"],
    "appLocked is not imported from the app lock, once",
  );
  assert.doesNotMatch(
    src.mask,
    /\b(?:const|let|var|function|class)\s+appLocked(?![\w$])/,
    "appLocked is declared again in this file",
  );

  // The fetcher reads the lock from that request, and is the only place the
  // text is handed on.
  const body = norm(text(src, fetcher));
  assert.ok(
    body.startsWith(
      "async([content,targetLanguage,sensitivity,messageId,,locked])=>{",
    ),
    "the fetcher does not take the lock from its request",
  );
  for (const call of calls) {
    assert.ok(inside(call.at, fetcher), "translate() outside the fetcher");
  }
  assert.equal(count(body, "translate("), 1, "one translate() per request");
  const asked = body.indexOf("awaittranslate(");
  assert.ok(asked >= 0, "the fetcher does not await translate()");

  // A locked request ends before the text reaches the router.
  const refused = "return{result:undefined,purged:false};";
  const lockedReturn = body.indexOf(`if(locked)${refused}`);
  assert.ok(
    lockedReturn >= 0 && lockedReturn < asked,
    "a locked request reaches translate()",
  );

  // The request made on unlock starts before the effect that unlocks the
  // router has run. Asked at once it would be refused as locked again, so the
  // fetcher waits one microtask, then reads the lock afresh before it asks.
  const waited = body.indexOf("awaitPromise.resolve();");
  assert.ok(
    waited > lockedReturn && waited < asked,
    "translate() is asked without waiting for the unlock",
  );
  const rechecked = body.indexOf(
    `if(controller.signal.aborted||appLocked()){${refused}}`,
  );
  assert.ok(
    rechecked > waited && rechecked < asked,
    "the lock is not read again between the wait and translate()",
  );

  // Those are all of its mentions: the import, the memo and that fresh read.
  // A fourth would be another reader, or the name under a new meaning.
  assert.equal(
    indexesOf(src.mask, new RegExp(named, "g")).length,
    3,
    "appLocked is named somewhere else in this file",
  );
});

// ---- K6 ---------------------------------------------------------------------

for (const path of [PARTICIPANT_CAPTION, CAPTION_SPEAKER]) {
  test(`K6: ${path.split("/").pop()} classifies the call and tags its text`, () => {
    const src = source(path);
    const shape = CALL_SHAPE("voice", 'voice.state()==="CONNECTED"');

    // Every classification in the file is the pinned one: the connection
    // state is read, never assumed.
    const classified = callsOf(src, "classifyCall");
    assert.ok(classified.length >= 1, "no classifyCall() call");
    for (const call of classified) {
      assert.equal(norm(src.code.slice(call.at, call.span[1])), shape);
    }

    const calls = callsOf(src, "translate");
    assert.ok(calls.length >= 1, "no translate() call");
    for (const call of calls) {
      const options = optionsOf(src, call, path);
      const value = options.get("sensitivity");
      assert.ok(value !== undefined, "translate() without sensitivity");
      assert.match(value, /\bsensitivity\b/, "sensitivity from elsewhere");
    }
    assert.doesNotMatch(src.code, /["'`]plain["'`]/, "a hard-coded plain tag");
    assert.ok(!src.code.includes("translateText"), "the transport is named");
  });
}

// ---- K7 ---------------------------------------------------------------------

for (const path of [CAPTION_PUBLISHER, CAPTIONS_BUTTON]) {
  test(`K7: ${path.split("/").pop()} decides through classifyCall`, () => {
    const src = source(path);
    const classified = callsOf(src, "classifyCall");
    assert.ok(classified.length >= 1, "no classifyCall() call");
    for (const call of classified) {
      const input = objectLiteral(src, call.args[0]);
      assert.ok(input, "classifyCall() input is not an object literal");
      assert.equal(norm(input.get("capable") ?? ""), "voice.callE2EECapable()");
      assert.ok(input.has("modeKind") && input.has("connected"));
    }

    // The old inline rule is gone: capability is only read as that input.
    assert.ok(!norm(src.code).includes("callE2EECapable()?"), "old ternary");
    for (const at of indexesOf(src.mask, /\bcallE2EECapable\b/g)) {
      assert.ok(
        classified.some((call) => inside(at, call.span)),
        "callE2EECapable read outside classifyCall",
      );
    }
  });
}

// ---- K8 ---------------------------------------------------------------------

test("K8: state.tsx drops relayed captions unless the call is plain", () => {
  const src = source(RTC_STATE);

  const listeners = indexesOf(src.code, /\baddListener\(\s*"callCaption"/g);
  assert.equal(listeners.length, 1, "one callCaption subscription");
  const effect = src.mask.lastIndexOf("createEffect(", listeners[0]);
  assert.ok(effect >= 0, "the subscription is not in an effect");
  const handler = norm(src.code.slice(effect, listeners[0]));

  const ingest = "this.captions.handleRemoteCaption(";
  assert.equal(count(handler, ingest), 1, "one ingestion call in the handler");
  const before = handler.slice(0, handler.indexOf(ingest));

  // Either an inline early return, or a named flag returned on.
  const shape = CALL_SHAPE("this", "true");
  const flag = /const([\w$]+)=$/.exec(before.split(`${shape}==="plain";`)[0]);
  const guarded =
    before.includes(`if(${shape}!=="plain")return;`) ||
    (!!flag && before.includes(`if(!${flag[1]})return;`));
  assert.ok(guarded, "no plain-call check before the caption is ingested");
});

test("K8: state.tsx detaches captions before it clears the E2EE capability", () => {
  const flat = norm(source(RTC_STATE).code);
  const detach = flat.indexOf("this.captions.detach()");
  // The teardown's clear, which follows the cleared call mode. An Open call
  // released from a setup hold also clears the capability, mid-call: that
  // call IS plain from then on, so its captions are rightly ingested.
  const teardown =
    "this.#setCallMode(undefined);this.#setCallE2EECapable(false)";
  const clear = flat.indexOf(teardown);
  assert.ok(detach >= 0, "captions are never detached");
  assert.ok(clear >= 0, "the capability is never cleared at teardown");
  assert.equal(count(flat, teardown), 1, "one teardown clear");
  assert.ok(detach < clear, "teardown order: detach captions first");
});

// ---- K9 ---------------------------------------------------------------------

test("K9: translate has three callers, each passing a computed sensitivity", () => {
  const callers: string[] = [];
  for (const [path, src] of filesNaming("translat")) {
    if (path === TRANSLATION) continue;

    assert.doesNotMatch(
      src.code,
      /\bimport\s*\(\s*["'][^"']*\/translation(\.ts)?["']/,
      `${path}: the router is imported lazily`,
    );

    for (const found of src.code.matchAll(IMPORTS)) {
      const [statement, typeOnly, names, namespace, specifier] = found;
      if (typeOnly || !isRouter(specifier)) continue;

      // What the router's `translate` is called in this file.
      let callee: string | undefined;
      let local: string | undefined;
      if (namespace) {
        callee = `${namespace.replace("$", "\\$")}\\s*\\.\\s*translate`;
      } else {
        for (const name of names.split(",")) {
          const [imported, alias] = name.trim().split(/\s+as\s+/);
          if (imported === "translate") local = (alias ?? imported).trim();
        }
        callee = local?.replace("$", "\\$");
      }
      if (!callee) continue;

      const calls = callsOf(src, callee);
      if (namespace && calls.length === 0) continue;
      callers.push(path);

      for (const call of calls) {
        const where = `${path}@${call.at}`;
        assert.ok(
          call.args.length >= 3,
          `${where}: translate() has no options`,
        );
        const third = norm(text(src, call.args[2]));
        assert.ok(
          !["undefined", "null", "{}"].includes(third),
          `${where}: translate() options are empty`,
        );
        // Written out in place, so the tag can be read here: an object
        // built elsewhere, or a spread, could carry any tag at all.
        const options = objectLiteral(src, call.args[2]);
        assert.ok(options, `${where}: options are not an object literal`);
        assert.ok(!third.includes("..."), `${where}: a spread in the options`);
        const tag = options.get("sensitivity");
        assert.ok(tag !== undefined, `${where}: no sensitivity`);
        // Computed by a classifier, never written out: no string of any
        // kind, which also rules out a ternary that ends in one.
        assert.doesNotMatch(tag, /["'`]/, `${where}: a hard-coded tag`);
      }

      // The function is only ever called here, never handed on (an alias or
      // a callback would get past the argument check above).
      if (!local) continue;
      const from = found.index;
      const references = new RegExp(`(?<![.\\w$])${callee}(?![\\w$])`, "g");
      for (const at of indexesOf(src.mask, references)) {
        if (at >= from && at < from + statement.length) continue;
        const after = src.mask.slice(at + local.length).trimStart()[0];
        const prior = src.mask.slice(0, at).trimEnd().slice(-1);
        if (after === "(" || after === ":") continue;
        // JSX text, such as an icon name.
        if (prior === ">" && after === "<") continue;
        assert.fail(`${path}@${at}: translate is referenced without a call`);
      }
    }
  }

  // Exactly the known callers. A new one is a decision about where message
  // or caption text may go, and is added here on purpose.
  assert.deepEqual(
    [...new Set(callers)].sort(),
    [MESSAGE_TRANSLATION, PARTICIPANT_CAPTION, CAPTION_SPEAKER].sort(),
  );
});

// ---- K10 --------------------------------------------------------------------

test("K10: only bootstrap.ts builds the on-device translator and its worker", () => {
  // The worker and the runtime binary are named in one file. A second worker
  // would run without the checks that file makes before handing it text.
  assert.deepEqual(filesMentioning("bergamotWorker"), [BOOTSTRAP]);
  assert.deepEqual(
    FILES.filter((path) => rawOf(path).includes("bergamot-translator-worker")),
    [BOOTSTRAP],
  );

  const src = source(BOOTSTRAP);
  const workers = indexesOf(src.mask, /\bnew\s+(?:Shared)?Worker\b/g);
  assert.equal(workers.length, 1, "one worker construction");
  const open = src.mask.indexOf("(", workers[0]);
  assert.equal(
    norm(src.code.slice(workers[0], closeOf(src, open) + 1)),
    'newWorker(newURL("./bergamotWorker.ts",import.meta.url),{type:"module",name:"translate"})',
  );

  // The engine, the pack store and the registration with the router: each
  // named only by the module that defines it and by bootstrap.ts.
  assert.deepEqual(filesMentioning("registerDeviceEngine"), [
    BOOTSTRAP,
    TRANSLATION,
  ]);
  assert.deepEqual(filesMentioning("createDeviceEngine"), [
    BOOTSTRAP,
    DEVICE_ENGINE,
  ]);
  assert.deepEqual(filesMentioning("createPackStore"), [BOOTSTRAP, PACK_STORE]);
  assert.equal(callsOf(src, "createDeviceEngine").length, 1);
  assert.equal(callsOf(src, "createPackStore").length, 1);
});

// ---- K11 --------------------------------------------------------------------

test("K11: only TranslationWorker.tsx drives the router, and the purges have known callers", () => {
  // The engine choice: one file, and the value is never written out there.
  assert.deepEqual(filesMentioning("setPreferredEngine"), [
    TRANSLATION,
    TRANSLATION_WORKER,
  ]);
  const src = source(TRANSLATION_WORKER);
  const chosen = callsOf(src, "setPreferredEngine");
  assert.ok(chosen.length >= 1, "no setPreferredEngine() call");
  for (const call of chosen) {
    assert.equal(call.args.length, 1);
    assert.doesNotMatch(
      text(src, call.args[0]),
      /["'`]/,
      "a hard-coded engine",
    );
  }

  // The lock. Other files have a `setLocked` of their own, so this one goes
  // by who imports the router's.
  assert.deepEqual(routerImportersOf("setLocked"), [TRANSLATION_WORKER]);
  assert.ok(callsOf(src, "setLocked").length >= 1, "no setLocked() call");

  // The purges. A new caller is a conscious change to this list; a caller
  // that disappears means translated private text outlives what it belonged
  // to.
  assert.deepEqual(filesMentioning("purgeSensitive"), [
    LANGUAGE_PAGE,
    E2EE,
    TRANSLATION,
    TRANSLATION_WORKER,
  ]);
  assert.deepEqual(routerImportersOf("purgeSensitive"), [
    LANGUAGE_PAGE,
    E2EE,
    TRANSLATION_WORKER,
  ]);

  // The settings page is on that list for one thing: deleting a language
  // pack forgets the translations of private messages made with it. That is
  // everything at once (no id), as the very next statement after the pack is
  // removed, so the page can neither forget a single message nor forget on
  // some other click. It holds the name twice, the import and that call, so
  // the function is not handed on under another name either.
  const page = source(LANGUAGE_PAGE);
  const forgets = callsOf(page, "purgeSensitive");
  assert.equal(
    forgets.length,
    1,
    `${LANGUAGE_PAGE}: expected one purgeSensitive() call`,
  );
  const [forget] = forgets;
  assert.equal(
    forget.args.length,
    0,
    `${LANGUAGE_PAGE}: purgeSensitive() is passed an argument`,
  );
  assert.equal(
    indexesOf(page.mask, /(?<![\w$])purgeSensitive(?![\w$])/g).length,
    2,
    `${LANGUAGE_PAGE}: purgeSensitive is used beyond its import and one call`,
  );
  const deleting = functionBody(page, "deletePack");
  assert.ok(
    inside(forget.at, deleting),
    `${LANGUAGE_PAGE}: purgeSensitive() is called outside deletePack`,
  );
  const removals = callsOf(page, "store\\.remove").filter((call) =>
    inside(call.at, deleting),
  );
  assert.equal(
    removals.length,
    1,
    `${LANGUAGE_PAGE}: expected one store.remove() call in deletePack`,
  );
  // Measured from the end of the removal's statement: a call inside that
  // statement (in its `catch`, say) would only run some of the time.
  const removed = statementEnd(page, removals[0].at);
  assert.ok(
    removed < forget.at,
    `${LANGUAGE_PAGE}: purgeSensitive() is not after the store.remove() statement`,
  );
  assert.equal(
    norm(page.code.slice(removed + 1, forget.at)),
    "",
    `${LANGUAGE_PAGE}: purgeSensitive() does not directly follow store.remove()`,
  );

  // The page has none of the router's other controls, in any form.
  for (const name of [
    "setPreferredEngine",
    "registerDeviceEngine",
    "setLocked",
    "purgeAll",
  ]) {
    assert.ok(
      !filesMentioning(name).includes(LANGUAGE_PAGE),
      `${LANGUAGE_PAGE}: mentions ${name}`,
    );
  }

  assert.deepEqual(filesMentioning("purgeAll"), [
    TRANSLATION,
    TRANSLATION_WORKER,
    ACCOUNT_RESET,
  ]);
  assert.deepEqual(routerImportersOf("purgeAll"), [
    TRANSLATION_WORKER,
    ACCOUNT_RESET,
  ]);
});

// ---- K13 --------------------------------------------------------------------

test("K13: the router's factories stay in translation.ts, and it is imported by name", () => {
  // A second router would have its own engine choice and its own caches, and
  // a transport built by hand has no sensitivity check in front of it.
  assert.deepEqual(filesMentioning("createTranslator"), [TRANSLATION]);
  assert.deepEqual(filesMentioning("createTranslationRouter"), [TRANSLATION]);
  assert.deepEqual(filesMentioning("createGoogleTransport"), [TRANSLATION]);

  // Every check above goes by imported names. A namespace import or a lazy
  // one would reach all of the router's exports past them.
  for (const [path, src] of filesNaming("* as")) {
    for (const [, , , namespace, specifier] of src.code.matchAll(IMPORTS)) {
      assert.ok(
        !namespace || !isRouter(specifier),
        `${path}: the router is imported as a namespace`,
      );
    }
  }
  for (const [path, src] of filesNaming("import(")) {
    for (const found of src.code.matchAll(
      /\bimport\s*\(\s*["'`]([^"'`]*)["'`]/g,
    )) {
      assert.ok(!isRouter(found[1]), `${path}: the router is imported lazily`);
    }
  }

  // It is passed on by one barrel, which hands out `translate` and the
  // language list and none of the controls. Nothing passes `translate` on
  // from that barrel in turn; its other names are not the router's.
  const passedOn: Record<string, string[]> = {};
  for (const [path, src] of filesNaming("export")) {
    for (const [, typeOnly, names, specifier] of src.code.matchAll(REEXPORTS)) {
      if (typeOnly || !isRouter(specifier)) continue;
      assert.ok(names !== undefined, `${path}: export * from the router`);
      const passed = clauseNames(names);
      if (specifier === "@revolt/common" && !passed.includes("translate")) {
        continue;
      }
      (passedOn[path] ??= []).push(...passed);
    }
  }
  assert.deepEqual(passedOn, {
    [COMMON_BARREL]: [
      "TRANSLATE_LANGUAGES",
      "TRANSLATE_LANGUAGE_CODES",
      "translate",
      "translateLanguageName",
    ],
  });
});
