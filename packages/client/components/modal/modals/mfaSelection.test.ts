// Run: node --test --conditions=browser components/modal/modals/mfaSelection.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { initialMethod, usableMethods } from "./mfaSelection.ts";

/** What the dialog offers and opens on when confirming an action */
function confirm(methods: string[], passkeyUsable = true) {
  const list = usableMethods(methods, passkeyUsable);
  return { list, opensOn: initialMethod("known", list) };
}

describe("confirming an action", () => {
  // Fails if: a single method is no longer opened straight away
  it("opens on the only method", () => {
    for (const method of ["Password", "Totp"]) {
      assert.deepEqual(confirm([method]), {
        list: [method],
        opensOn: method,
      });
    }
  });

  // Fails if: a passkey that is the only method is left as a list of one
  it("opens on the passkey when it is the only method", () => {
    assert.deepEqual(confirm(["Passkey"]), {
      list: ["Passkey"],
      opensOn: "Passkey",
    });
  });

  // Fails if: one of several methods is preselected and the others are
  // hidden behind Back, or the passkey is not first in the list
  it("shows the list, passkey first, when there are several", () => {
    const several = [
      ["Passkey", "Password"],
      ["Password", "Passkey"],
      ["Passkey", "Totp"],
      ["Passkey", "Totp", "Recovery"],
      ["Totp", "Recovery", "Passkey"],
    ];
    for (const methods of several) {
      const { list, opensOn } = confirm(methods);
      assert.equal(opensOn, undefined, methods.join());
      assert.equal(list[0], "Passkey", methods.join());
      assert.equal(list.length, methods.length, methods.join());
    }
  });

  // Fails if: two methods without a passkey stop showing the list
  it("shows the list for two methods without a passkey", () => {
    assert.equal(confirm(["Password", "Totp"]).opensOn, undefined);
  });

  // Fails if: the spare codes count as a second method next to the
  // authenticator app, or are dropped from the list behind Back
  it("does not count recovery codes next to another method", () => {
    assert.deepEqual(confirm(["Totp", "Recovery"]), {
      list: ["Totp", "Recovery"],
      opensOn: "Totp",
    });
  });

  // Fails if: recovery codes on their own are left as a list of one
  it("opens on recovery codes when there is nothing else", () => {
    assert.equal(confirm(["Recovery"]).opensOn, "Recovery");
  });

  // Fails if: a passkey this device cannot use is offered, or still counts
  // as a second method
  it("ignores a passkey this device cannot use", () => {
    assert.deepEqual(confirm(["Passkey", "Password"], false), {
      list: ["Password"],
      opensOn: "Password",
    });
    assert.deepEqual(confirm(["Passkey", "Totp", "Recovery"], false), {
      list: ["Totp", "Recovery"],
      opensOn: "Totp",
    });
    assert.deepEqual(confirm(["Passkey"], false), {
      list: [],
      opensOn: undefined,
    });
  });

  // Fails if: an account with nothing to confirm with is given a method
  it("opens on nothing when there is no method", () => {
    assert.deepEqual(confirm([]), { list: [], opensOn: undefined });
  });
});

describe("signing in", () => {
  // Fails if: the sign-in dialog stops opening on its first method that is
  // not a recovery code
  it("opens on the first method that is not a recovery code", () => {
    assert.equal(initialMethod("unknown", ["Totp", "Recovery"]), "Totp");
    assert.equal(initialMethod("unknown", ["Recovery", "Totp"]), "Totp");
    assert.equal(initialMethod("unknown", ["Password", "Totp"]), "Password");
    assert.equal(initialMethod("unknown", ["Recovery"]), undefined);
    assert.equal(initialMethod("unknown", []), undefined);
  });
});

describe("MFAFlow.tsx", () => {
  const source = readFileSync(
    new URL("./MFAFlow.tsx", import.meta.url),
    "utf8",
  );

  // Fails if: the dialog picks its method or its list some other way
  it("uses these rules", () => {
    assert.match(source, /setSelected\(initialMethod\(props\.state, list\)\)/);
    assert.match(source, /setMethods\(usableMethods\(list, usable\)\)/);
    assert.doesNotMatch(source, /entry !== "Recovery"/);
  });

  // Fails if: the list entries can no longer be reached with the keyboard,
  // or one of them submits the form around them
  it("lists the methods as buttons", () => {
    assert.match(
      source,
      /<MethodButton\s+type="button"\s+onClick=\{\(\) => choose\(method\)\}\s*>/,
    );
    assert.match(source, /const MethodButton = styled\("button", \{/);
  });
});
