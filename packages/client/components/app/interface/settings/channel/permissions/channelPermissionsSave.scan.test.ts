// Spec for the permission editor's Save, run with Node's built-in runner
// from packages/client:
//   node --conditions=browser --test components/app/interface/settings/channel/permissions/channelPermissionsSave.scan.test.ts
//
// ChannelPermissionsEditor.tsx imports Solid, lingui and the UI kit, so Node
// cannot load it; the wiring is checked by scanning the source. Before this
// fix Save fired `setPermissions` without awaiting it, so a refusal such as
// NotElevated (editing a role ranked at or above your own) was dropped and
// Save looked like it did nothing.
//
//  P1  every `setPermissions` call is awaited;
//  P2  the calls sit inside one try whose catch hands the error to
//      `showError` (from `useModals`) and whose finally clears `saving`;
//  P3  a second press while a save is in flight does nothing, and the Save
//      button is disabled while `saving()`;
//  P4  Reset is disabled while `saving()` too: a Reset mid-save put the grid
//      back to the old value, then the server's update moved the stored
//      value, so the grid showed the change reversed and still dirty.
//
// Point `CHANNEL_PERMS_EDITOR_FILE` at another copy (a known-bad control) to
// check that instead; it must fail.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const FILE =
  process.env.CHANNEL_PERMS_EDITOR_FILE ??
  join(dirname(fileURLToPath(import.meta.url)), "ChannelPermissionsEditor.tsx");
const SRC = readFileSync(FILE, "utf8");

/** The body of `async function save()`, up to the next top-level JSDoc. */
function saveBody(): string {
  const start = SRC.indexOf("async function save()");
  assert.notEqual(start, -1, "save() must be an async function");
  const end = SRC.indexOf("\n  const Permissions", start);
  assert.notEqual(end, -1, "the Permissions table must follow save()");
  return SRC.slice(start, end);
}

test("P1 every setPermissions call is awaited", () => {
  const all = SRC.match(/\.setPermissions\(/g) ?? [];
  const awaited = SRC.match(/await props\.context\.setPermissions\(/g) ?? [];
  assert.equal(all.length, 5, "one call per editor type");
  assert.equal(awaited.length, all.length);
});

test("P2 a refusal reaches showError and saving is cleared", () => {
  const body = saveBody();
  assert.match(SRC, /const \{ showError \} = useModals\(\);/);
  assert.match(SRC, /import \{ useModals \} from "@revolt\/modal";/);

  const tryAt = body.indexOf("try {");
  const catchAt = body.indexOf("} catch (error) {");
  const finallyAt = body.indexOf("} finally {");
  assert.ok(tryAt !== -1 && catchAt > tryAt && finallyAt > catchAt);

  const guarded = body.slice(tryAt, catchAt);
  assert.equal((guarded.match(/setPermissions\(/g) ?? []).length, 5);
  assert.match(body.slice(catchAt, finallyAt), /showError\(error\);/);
  assert.match(body.slice(finallyAt), /setSaving\(false\);/);
});

test("P3 no double submit while a save is in flight", () => {
  const body = saveBody();
  const guard = body.indexOf("if (saving()) return;");
  const set = body.indexOf("setSaving(true);");
  assert.ok(guard !== -1 && set > guard && set < body.indexOf("try {"));
  assert.match(
    SRC,
    /isDisabled=\{!unsavedChanges\(\) \|\| saving\(\)\}\s*size=\{[^}]*\}\s*onPress=\{save\}/,
  );
});

test("P4 Reset is disabled while a save is in flight", () => {
  assert.match(
    SRC,
    /isDisabled=\{!unsavedChanges\(\) \|\| saving\(\)\}\s*variant="text"\s*size=\{[^}]*\}\s*onPress=\{reset\}/,
  );
});
