// Run with Node's built-in runner from packages/client:
//   node --conditions=browser --test src/emailLinkPage.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { isEmailLinkPage } from "./emailLinkPage.ts";

describe("isEmailLinkPage", () => {
  it("accepts the pages an email links to", () => {
    for (const path of [
      "/login/verify/abc_-123",
      "/login/reset/abc",
      "/login/delete/abc",
      "/login/passkey/recover/abc",
      "/login/passkey/recover",
    ]) {
      assert.equal(isEmailLinkPage(path), true, path);
    }
  });

  it("refuses every other page", () => {
    for (const path of [
      "/",
      "/login",
      "/login/auth",
      "/login/check",
      "/login/create",
      "/login/reset",
      "/login/reset/",
      "/login/verify",
      "/login/verify/",
      "/login/passkey/create",
      "/login/passkey/recovered",
      "/invite/verify",
      "/server/x/login/verify/abc",
    ]) {
      assert.equal(isEmailLinkPage(path), false, path);
    }
  });
});

describe("AndroidNag.tsx", () => {
  it("stays off the pages an email links to", () => {
    const source = readFileSync(
      new URL("./AndroidNag.tsx", import.meta.url),
      "utf8",
    ).replace(/^\s*\/\/.*$/gm, "");
    assert.match(
      source,
      /const show = \(\) =>[^;]*!isEmailLinkPage\(location\.pathname\) &&[^;]*;/,
    );
  });
});
