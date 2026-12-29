// Run from packages/client:
//   node --conditions=browser --test \
//     components/modal/modals/e2eeVerifyEmpty.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { emptyVerifyText, isChatVerify } from "./e2eeVerifyEmpty.ts";

test("a Protected server's page says that no device is known, once that is read", () => {
  const server = { context: "server", loading: false, devices: 0 } as const;
  // Control: `i.devices === 0` never asked
  assert.equal(emptyVerifyText(server), "no_device");
  // Control: leave out the line about `loading`
  assert.equal(emptyVerifyText({ ...server, loading: true }), "none");
  // One is known, only without a code yet: it is not said to be unknown
  assert.equal(emptyVerifyText({ ...server, devices: 1 }), "chat");
});

test("a call and a private chat read as before", () => {
  for (const loading of [true, false]) {
    for (const devices of [0, 2]) {
      const rest = { loading, devices };
      assert.equal(emptyVerifyText({ context: "call", ...rest }), "call");
      assert.equal(emptyVerifyText({ context: undefined, ...rest }), "chat");
    }
  }
});

test("only a private chat can be turned back from here", () => {
  // Control: `context !== "call"`
  assert.equal(isChatVerify(undefined), true);
  assert.equal(isChatVerify("call"), false);
  assert.equal(isChatVerify("server"), false);
  const modal = readFileSync(
    new URL("./E2EEVerify.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    modal,
    /<Show when=\{isChatVerify\(props\.context\) && offerTurnOff\(\)\}>/,
  );
  assert.equal(modal.split("void turnOff()").length, 2);
});
