/**
 * The "update your WebView" notice, public/engine-check.js.
 *
 * It must run on engines that cannot run the app, so the file is parsed as
 * ES5 and then run in a page that has none of the app's code or styles.
 *
 * Run: node --conditions=browser --test engineCheck.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// @ts-expect-error -- jsdom ships no types and @types/jsdom is not installed
import { JSDOM, VirtualConsole } from "jsdom";
import ts from "typescript";

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const SCRIPT = read("../public/engine-check.js");
const INDEX = read("../index.html");

const WEBVIEW =
  "Mozilla/5.0 (Linux; Android 9; SM-A307GT Build/PPR1.180610.011; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/83.0.4103.106 Mobile Safari/537.36";
const BROWSER =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/83.0.4103.106 Safari/537.36";

/**
 * A page that ran the script. jsdom knows nothing about cascade layers, which
 * makes it an old engine; `layers` decides what the probe element measures.
 */
function run(
  options: {
    agent?: string;
    language?: string;
    known?: boolean;
    layers?: boolean;
    before?: (window: Window) => void;
  } = {},
) {
  const dom = new JSDOM(
    '<!doctype html><html><head></head><body><div id="root"></div></body></html>',
    {
      runScripts: "outside-only",
      url: "https://localhost/",
      // jsdom reports every `@layer` it cannot read; that is the point here
      virtualConsole: new VirtualConsole(),
    },
  );
  const { window } = dom;
  const define = (name: string, value: string) =>
    Object.defineProperty(window.navigator, name, { get: () => value });
  define("userAgent", options.agent ?? WEBVIEW);
  define("language", options.language ?? "en-US");
  if (options.known) window.eval("window.CSSLayerBlockRule = function () {}");
  if (options.layers)
    window.eval(
      "window.getComputedStyle = function () { return { width: '7px' } }",
    );
  options.before?.(window as unknown as Window);
  window.eval(SCRIPT);
  return {
    window,
    screen: () => window.document.getElementById("engine-check"),
  };
}

test("the script is plain ES5", () => {
  const { diagnostics } = ts.transpileModule(SCRIPT, {
    fileName: "engine-check.js",
    reportDiagnostics: true,
    compilerOptions: { allowJs: true, target: ts.ScriptTarget.ESNext },
  });
  assert.deepEqual(diagnostics, []);

  // Down-levelling to ES5 leaves ES5 code as it is, apart from layout
  const print = (target: ts.ScriptTarget) =>
    ts.transpileModule(SCRIPT, {
      fileName: "engine-check.js",
      compilerOptions: { allowJs: true, target, removeComments: true },
    }).outputText;
  assert.equal(print(ts.ScriptTarget.ES5), print(ts.ScriptTarget.ESNext));

  // A comma after the last argument is not ES5, and printing hides it
  assert.doesNotMatch(SCRIPT, /,\s*\)/);

  // Methods the ES5 rule cannot see
  assert.doesNotMatch(
    SCRIPT,
    /\.(?:append|prepend|remove|replaceChildren|includes|startsWith|padStart|entries|closest)\(/,
  );
});

test("index.html loads it as a plain external script before the app", () => {
  const check = INDEX.indexOf('<script src="/engine-check.js"></script>');
  const app = INDEX.indexOf('<script src="/src/index.tsx"');
  assert.ok(check > INDEX.indexOf("<body>"), "after <body> opens");
  assert.ok(app > check, "before the app");
});

test("nothing shows on an engine that knows cascade layers", () => {
  assert.equal(run({ known: true }).screen(), null);
});

test("nothing shows when layers work but the interface is missing", () => {
  const { screen, window } = run({ layers: true });
  assert.equal(screen(), null);
  assert.equal(window.document.querySelector("style"), null, "probe removed");
  assert.equal(window.document.body.children.length, 1, "probe removed");
});

test("an old Android WebView gets both update links and its version", () => {
  const { screen } = run();
  const text = screen()!.textContent!;
  assert.match(text, /Android System WebView needs an update/);
  assert.match(text, /Your version: 83\. Needed: 99 or newer\./);
  assert.deepEqual(
    [...screen()!.querySelectorAll("a")].map((a) => a.href),
    [
      "https://play.google.com/store/apps/details?id=com.google.android.webview",
      "https://play.google.com/store/apps/details?id=com.android.chrome",
    ],
  );
  assert.equal(screen()!.querySelector("[class]"), null, "no app styles used");
});

test("an old browser is told to update itself, not WebView", () => {
  const { screen } = run({ agent: BROWSER });
  assert.match(screen()!.textContent!, /This browser is too old for Sloga/);
  assert.equal(screen()!.querySelector("a"), null);
});

test("it speaks the phone's language, or English", () => {
  assert.match(
    run({ language: "pt-BR" }).screen()!.textContent!,
    /precisa ser atualizado/,
  );
  for (const language of ["ja-JP", "", "constructor"]) {
    assert.match(
      run({ language }).screen()!.textContent!,
      /needs an update/,
      language,
    );
  }
});

test("continue closes it and it stays closed for this session", () => {
  const first = run();
  first.screen()!.querySelector("button")!.click();
  assert.equal(first.screen(), null);
  first.window.eval(SCRIPT);
  assert.equal(first.screen(), null);
});

test("a failure in the check never reaches the page", () => {
  const { screen } = run({
    before: (window) => {
      (window as unknown as { eval(code: string): void }).eval(
        "window.getComputedStyle = function () { throw new Error('no') }; console.warn = function () {}",
      );
    },
  });
  assert.equal(screen(), null);
});
