// Staff-owner plan D9 / D10 / D11: the create dialogs' staff protect.
// The modals import Solid, lingui and the UI kit, so Node cannot load them;
// this scan pins their source instead.
//  C1 the channel toggle needs the staff owner of THIS server, and only a
//     Text, non-announcement channel is protected;
//  C2 both dialogs gate the toggle on `staffProtectAllowed` with the
//     protected plane and flag, and the enable-E2EE line on the settings
//     page's own rule (`tauriE2eeOffOf`);
//  C3 the grant goes through `staffApiOf` (the raw PUT), never the typed
//     client's `api` cast;
//  C4 one create at a time; a scrim click never drops a protect; once the
//     dialog is gone nothing navigates and a failure is still shown.
//
// Point `CREATE_CHANNEL_FILE` / `CREATE_SERVER_FILE` at a mutated copy to
// run a known-bad control.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (env: string, fallback: string) =>
  readFileSync(process.env[env] || join(here, fallback), "utf8");

const CHANNEL = read("CREATE_CHANNEL_FILE", "CreateChannel.tsx");
const SERVER = read("CREATE_SERVER_FILE", "CreateServer.tsx");

const squash = (s: string) => s.replace(/\s+/g, " ");

test("C1 the channel toggle is the staff owner's of this server, Text only", () => {
  const src = squash(CHANNEL);
  assert.match(
    src,
    /const staffOwner = \(\) => client\(\)\?\.user\?\.privileged === true && !!client\(\)\?\.user\?\.id && props\.server\.ownerId === client\(\)\?\.user\?\.id;/,
  );
  assert.match(src, /isOwner: staffOwner\(\),/);
  assert.match(
    src,
    /const staffProtectWanted = \(\) => staffProtectShown\(\) && group\.controls\.type\.value === "Text" && !group\.controls\.announcement\.value && group\.controls\.staffProtect\.value;/,
  );
  // The toggle itself renders only for a Text, non-announcement channel
  assert.match(
    src,
    /<Show when=\{ group\.controls\.type\.value === "Text" && !group\.controls\.announcement\.value \} > <Show when=\{staffProtectShown\(\)\}> <Form2\.Checkbox name="staffProtect"/,
  );
  assert.match(src, /const protectAfter = staffProtectWanted\(\);/);
});

test("C2 both dialogs gate on the plane, the flag and the settings page's E2EE rule", () => {
  for (const [name, file] of [
    ["CreateChannel", CHANNEL],
    ["CreateServer", SERVER],
  ] as const) {
    const src = squash(file);
    assert.match(
      src,
      /return staffProtectAllowed\(\{ isOwner: [^,]+, privileged: [^,]+, platformOpen: ui\?\.protectedTextCapable\(\) === true, flagOn: ui\?\.protectedFlag\(\)\.enabled === true, \}\);/,
      name,
    );
    assert.match(
      src,
      /tauriE2eeOffOf\(\{ tauri: structuralShellOf\(ui\), bridgePresent: !!bridge, capable: ui\.protectedTextCapable\(\) === true, status: bridge\?\.status\.get\("state"\), \}\)/,
      name,
    );
  }
  assert.match(
    squash(SERVER),
    /const protectAfter = staffProtectShown\(\) && group\.controls\.staffProtect\.value;/,
  );
});

test("C3 the grant goes through the raw PUT, never the typed client", () => {
  for (const [name, file] of [
    ["CreateChannel", CHANNEL],
    ["CreateServer", SERVER],
  ] as const) {
    assert.equal((file.match(/\bstaffProtectDeps\(/g) ?? []).length, 1, name);
    assert.match(
      file,
      /staffProtectDeps\(staffApiOf\((client\(\)|props\.client)\), ui\)/,
      name,
    );
    assert.doesNotMatch(file, /as unknown as StaffApi/, name);
  }
});

test("C4 one create at a time; a closed dialog never navigates and still says so", () => {
  for (const [name, file, copy] of [
    ["CreateChannel", CHANNEL, "channelNotProtected"],
    ["CreateServer", SERVER, "serverNotProtected"],
  ] as const) {
    const src = squash(file);
    assert.match(
      src,
      /if \(submitting\) return; submitting = true; try \{ await onSubmit\(\); \} finally \{ submitting = false; \}/,
      name,
    );
    assert.match(src, /Form2\.useSubmitHandler\(group, onPrimary\)/, name);
    assert.match(
      src,
      /onClick: \(\) => \{ void onPrimary\(\); return false; \}/,
      name,
    );
    assert.match(
      src,
      /onClose=\{\(\) => \{ \/\/ [^}]*if \(!protecting\(\)\) props\.onClose\(\); \}\}/,
      name,
    );
    assert.match(
      src,
      /function finish\([^)]*\) \{ if \(!props\.show\) return;/,
      name,
    );
    assert.ok(
      src.includes(
        `if (!props.show) showError(new Error(staffCopy.${copy}()));`,
      ),
      name,
    );
  }
});
