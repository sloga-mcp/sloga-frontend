/**
 * On a phone, user settings open on the list of pages. A link to one page
 * still lands on it, and nothing changes on wider layouts.
 *
 * Run: node --conditions=browser --test settingsStartPane.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { settingsStartOnPage } from "./settingsStartPane.ts";

const read = (file: string) =>
  readFileSync(new URL(file, import.meta.url), "utf8").replace(/\s+/g, " ");

describe("settingsStartOnPage", () => {
  it("starts user settings on the list on a phone", () => {
    assert.equal(settingsStartOnPage("phone", "user", undefined), false);
  });

  it("starts on the page they were opened for", () => {
    assert.equal(settingsStartOnPage("phone", "user", "voice"), true);
  });

  it("starts server and channel settings on their page", () => {
    assert.equal(settingsStartOnPage("phone", "server", undefined), true);
    assert.equal(settingsStartOnPage("phone", "channel", undefined), true);
  });

  it("starts on the page on wider layouts", () => {
    for (const layout of ["desktop", "tablet"] as const)
      for (const page of [undefined, "voice"])
        assert.equal(settingsStartOnPage(layout, "user", page), true);
  });
});

describe("settings drawer wiring", () => {
  it("the modal tells the drawer where to start", () => {
    assert.match(
      read("./Settings.tsx"),
      /new SlideDrawer\( cont, rootRef!, settingsStartOnPage\(layout\(\), props\.config, props\.context\?\.page\), \)/,
    );
  });

  it("the drawer uses it the first time it is enabled", () => {
    const drawer = read("../../ui/components/navigation/SlideDrawer.ts");
    assert.match(drawer, /startShown = true, \) \{ this\.lShow = startShown;/);
    assert.match(drawer, /const show = en \? this\.lShow : false;/);
  });

  it("the app's own drawer still starts on the content", () => {
    assert.match(
      read("../../../src/Interface.tsx"),
      /new SlideDrawer\(cont, rootRef!\)/,
    );
  });
});
