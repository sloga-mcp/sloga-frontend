// Source-scan spec for the email confirm page, run with Node's built-in
// runner from packages/client:
//   node --conditions=browser --test components/auth/src/flows/flowVerify.scan.test.ts
//
// FlowVerify.tsx imports Solid, lingui and the UI kit, so Node cannot load
// it. The rules are pinned by reading its source:
//
//  V1  nothing runs on load: no `onMount`, `createEffect`,
//      `createRenderEffect`, `createComputed` or `createResource` (a mail
//      scanner that opens the link and runs JS must not confirm the email);
//  V2  there is exactly one `api.` call, a post, and it sits in `verify`;
//  V3  `verify` is only ever used as an `onPress={verify}` value;
//  V4  `verify` opens with the double-press guard;
//  V5  there is no way around the rules above: the route is named once, the
//      API client is taken once and kept as `api`, there is no other kind of
//      request, nothing presses the button from code, and the button does not
//      take the focus (a stray Enter would press it).
//
// Point `FLOW_VERIFY_FILE` at another copy to scan that instead. The
// known-bad control is the 84084b66 FlowVerify.tsx, which must fail.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const SCAN_FILE =
  process.env.FLOW_VERIFY_FILE || new URL("./FlowVerify.tsx", import.meta.url);

/**
 * Every rule violation in `raw` (empty means conforming)
 */
function scan(raw: string): string[] {
  const src = raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
  const problems: string[] = [];

  for (const word of [
    "onMount",
    "createEffect",
    "createRenderEffect",
    "createComputed",
    "createResource",
  ]) {
    if (new RegExp(`\\b${word}\\b`).test(src)) {
      problems.push(`V1: uses ${word}, which runs on load`);
    }
  }

  const calls = [...src.matchAll(/\bapi\s*(?:\?\.|\.|\[)\s*(\w*)/g)];
  if (calls.length !== 1 || calls[0][1] !== "post") {
    problems.push(`V2: expected one api call, a post, found ${calls.length}`);
  }
  // `api` handed to something else would escape the rule above
  if ([...src.matchAll(/\bapi\b/g)].length !== calls.length + 1) {
    problems.push("V2: `api` is used for something other than the one call");
  }

  if ([...src.matchAll(/account\/verify/g)].length !== 1) {
    problems.push("V5: the verify route is not named exactly once");
  }
  if (
    [...src.matchAll(/\buseApi\s*\(/g)].length !== 1 ||
    !/\bconst api = useApi\(\);/.test(src)
  ) {
    problems.push("V5: the API client is not taken once, as `api`");
  }
  for (const [what, pattern] of [
    ["fetch", /\bfetch\s*\(/],
    ["XMLHttpRequest", /\bXMLHttpRequest\b/],
    ["sendBeacon", /\bsendBeacon\b/],
    ["useClient()", /\buseClient\s*\(/],
    ["click()", /\.\s*click\s*\(/],
    ["dispatchEvent", /\bdispatchEvent\b/],
    ["requestSubmit", /\brequestSubmit\b/],
    ["autofocus", /\bautofocus\b/i],
    ["focus()", /\.\s*focus\s*\(/],
  ] as const) {
    if (pattern.test(src)) problems.push(`V5: uses ${what}`);
  }

  // The body runs to the first line that closes at the declaration's indent
  const body = /^( *)async function verify\(\) \{\n([\s\S]*?)^\1\}/m.exec(
    src,
  )?.[2];
  if (body === undefined) {
    problems.push("V2: no `async function verify()` found");
    return problems;
  }
  if (!/\bapi\.post\(/.test(body)) {
    problems.push("V2: the post is not inside verify");
  }

  const uses = [...src.matchAll(/\bverify\b(?!\/|!)/g)].length;
  const presses = [...src.matchAll(/\bonPress=\{verify\}/g)].length;
  if (presses === 0) problems.push("V3: no button calls verify");
  if (uses !== presses + 1) {
    problems.push("V3: verify is used outside an onPress");
  }

  if (!/^\s*if \(state\(\)\.state !== "idle"\) return;/.test(body)) {
    problems.push("V4: verify does not open with the double-press guard");
  }

  return problems;
}

describe("flowVerify scanner self-check (fixtures)", () => {
  const good = `
export default function F() {
  const api = useApi();
  async function verify() {
    if (state().state !== "idle") return;
    await api.post(\`/auth/account/verify/\${params.token}\`);
  }

  return <Button onPress={verify}>Failed to verify!</Button>;
}`;

  const flags = (src: string, rule: string) =>
    assert.ok(
      src !== good && scan(src).some((p) => p.startsWith(rule)),
      `${rule} not flagged: ${JSON.stringify(scan(src))}`,
    );

  it("passes a conforming source", () => {
    assert.deepEqual(scan(good), []);
  });

  it("V1: flags work on load", () => {
    flags(good.replace("  return <", "  onMount(verify);\n  return <"), "V1");
    flags(
      good.replace("  return <", "  createEffect(() => {});\n  return <"),
      "V1",
    );
  });

  it("V2: flags a post in the component body, and a second call", () => {
    flags(
      good.replace("  return <", '  api.post("/x");\n  return <'),
      "V2: expected",
    );
    flags(
      good
        .replace(/ {4}await api\.post.*\n/, "")
        .replace("  return <", '  api.post("/x");\n  return <'),
      "V2: the post",
    );
  });

  it("V2: flags the client handed to something else", () => {
    flags(good.replace("  return <", "  send(api);\n  return <"), "V2: `api`");
  });

  it("V3: flags a direct call and a timer", () => {
    flags(good.replace("  return <", "  verify();\n  return <"), "V3");
    flags(
      good.replace("  return <", "  setTimeout(verify, 0);\n  return <"),
      "V3",
    );
  });

  it("V3: flags a page with no button for it", () => {
    flags(good.replace("onPress={verify}", ""), "V3: no button");
  });

  it("V4: flags a missing double-press guard", () => {
    flags(good.replace(/ {4}if \(state.*\n/, ""), "V4");
  });

  it("V5: flags every way around the rules above", () => {
    for (const line of [
      'useApi().post("/auth/account/verify/x");',
      'fetch("/x", { method: "POST" });',
      "const { post } = useApi();",
      'navigator.sendBeacon("/x");',
      "useClient()().account.verify(params.token);",
      'document.querySelector("button")!.click();',
      "el.dispatchEvent(new MouseEvent('click'));",
      "el.focus();",
      'const route = "/auth/account/verify/";',
    ]) {
      flags(good.replace("  return <", `  ${line}\n  return <`), "V5");
    }
    flags(good.replace("<Button ", "<Button autofocus "), "V5");
    flags(good.replace("const api = useApi();", "const api = other();"), "V5");
  });

  it("is not fooled by a guard in a comment", () => {
    flags(good.replace("    if (state", "    // if (state"), "V4");
  });
});

describe("FlowVerify.tsx", () => {
  it("confirms the email only from a button press", () => {
    assert.deepEqual(scan(readFileSync(SCAN_FILE, "utf8")), []);
  });
});
