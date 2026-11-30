// Source-scan spec for the translation router's callers (wave 0). The router
// in `translation.ts` only keeps sensitive text on the device if every caller
// tags its text honestly, and the callers are Solid components that cannot
// load under Node, so this reads them as text and pins the call shapes:
//
//  K1  `translation.ts`: one endpoint address, one network call site (both in
//      `attempt`), one env read (in `googleTranslateAllowed`), no imports, no
//      logging, and the wave-0 default engine line;
//  K2  no other source file names the endpoint;
//  K3  nothing outside `translation.ts` calls the transport (`translateText`);
//  K4  `Message.tsx` classifies the row and offers only plain rows;
//  K5  `MessageTranslation.tsx` tags its call and renders only an "ok" result;
//  K6  the caption readers classify the call, with the real connection state;
//  K7  the caption publisher and its button use the same classifier;
//  K8  `state.tsx` drops a relayed caption unless the call is plain, and
//      detaches captions before it forgets the call was encrypted;
//  K9  every caller of the router's `translate` passes its options.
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

const sources = new Map<string, Source>();

/** A scanned file, by its path under `packages/client`. */
function source(path: string): Source {
  let found = sources.get(path);
  if (!found) {
    found = scanSource(readFileSync(join(ROOT, path), "utf8"));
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
  return FILES.flatMap((path): [string, Source][] => {
    const raw = readFileSync(join(ROOT, path), "utf8");
    return raw.includes(needle) ? [[path, source(path)]] : [];
  });
}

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

  // Wave 0 only: the shared router defaults to Google. Wave 2 removes the
  // line and this assertion flips to "absent".
  const flat = norm(src.code);
  assert.equal(count(flat, 'setPreferredEngine("google")'), 1);
  assert.ok(
    flat.includes(
      'constshared=createTranslationRouter();shared.setPreferredEngine("google");',
    ),
    "the default is set right after the shared router is created",
  );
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

// Wave 0 is classification only: encrypted and Protected rows still do not
// translate. Wave 2 widens eligibility and this test is updated then.
test("K4: Message.tsx classifies the row and offers only plain rows", () => {
  const src = source(MESSAGE);
  const flat = norm(src.code);

  assert.ok(
    flat.includes(
      "constsensitivity=()=>classifyMessage({encrypted:isEncrypted(),rowScope:rowScope()});",
    ),
    "sensitivity comes from classifyMessage",
  );
  assert.equal(count(flat, "classifyMessage("), 1);

  const tags = indexesOf(src.mask, /<MessageTranslation\b/g);
  assert.equal(tags.length, 1, "one <MessageTranslation>");
  const tag = tags[0];

  // The <Show> that wraps it, and its condition.
  const show = src.mask.lastIndexOf("<Show", tag);
  assert.ok(show >= 0, "<MessageTranslation> is not inside a <Show>");
  assert.ok(!src.mask.slice(show, tag).includes("</Show>"), "not wrapped");
  const when = /^<Show\s+when\s*=\s*\{/.exec(src.mask.slice(show, tag));
  assert.ok(when, "the <Show> has no when");
  const open = show + when[0].length - 1;
  const condition: Range = [open + 1, closeOf(src, open)];

  // Every term must hold: the condition is a plain `&&` chain.
  const whole = src.mask.slice(...condition);
  assert.equal(splitTop(src, condition, "||").length, 1, "an || in the gate");
  assert.equal(splitTop(src, condition, "??").length, 1, "a ?? in the gate");
  assert.doesNotMatch(whole, /\?(?!\.)/, "a ternary in the gate");
  const terms = splitTop(src, condition, "&&").map((term) =>
    norm(text(src, term)),
  );
  assert.ok(terms.includes('sensitivity()==="plain"'), "plain rows only");
  assert.ok(terms.includes("googleTranslateAllowed()"), "the build gate");
  assert.ok(!norm(text(src, condition)).includes("isEncrypted"), "old gate");
  assert.ok(!norm(text(src, condition)).includes("translationAvailable"));

  // The props it is given.
  let end = tag;
  for (let depth = 0; end < src.mask.length; end++) {
    const char = src.mask[end];
    if (char === "{") depth++;
    else if (char === "}") depth--;
    else if (char === ">" && depth === 0) break;
  }
  const props = norm(src.code.slice(tag, end));
  assert.ok(props.includes("sensitivity={sensitivity()}"), "sensitivity prop");
  assert.ok(props.includes("messageId={props.message.id}"), "messageId prop");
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
  const clear = flat.indexOf("this.#setCallE2EECapable(false)");
  assert.ok(detach >= 0, "captions are never detached");
  assert.ok(clear >= 0, "the capability is never cleared");
  assert.ok(detach < clear, "teardown order: detach captions first");
});

// ---- K9 ---------------------------------------------------------------------

test("K9: every caller of the router's translate passes its options", () => {
  const isRouter = (specifier: string) =>
    specifier === "@revolt/common" ||
    /(^|\/)translation(\.ts)?$/.test(specifier);
  const imports =
    /\bimport\s+(type\s+)?(?:[\w$]+\s*,\s*)?(?:\{([^}]*)\}|\*\s*as\s+([\w$]+))\s*from\s*["']([^"']+)["']/g;

  const callers: string[] = [];
  for (const [path, src] of filesNaming("translat")) {
    if (path === TRANSLATION) continue;

    assert.doesNotMatch(
      src.code,
      /\bimport\s*\(\s*["'][^"']*\/translation(\.ts)?["']/,
      `${path}: the router is imported lazily`,
    );

    for (const found of src.code.matchAll(imports)) {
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
        const options = objectLiteral(src, call.args[2]);
        if (options) {
          assert.ok(options.has("sensitivity"), `${where}: no sensitivity`);
        }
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

  // The scan is live: the three known callers are among those it found.
  for (const path of [
    MESSAGE_TRANSLATION,
    PARTICIPANT_CAPTION,
    CAPTION_SPEAKER,
  ]) {
    assert.ok(callers.includes(path), `${path} does not import translate`);
  }
});
