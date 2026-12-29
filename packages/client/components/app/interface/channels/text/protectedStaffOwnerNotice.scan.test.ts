// Source-scan spec for the members' "owner is Sloga staff" notice
// (staff-owner plan D6, O4; live test 2026-12-21). The component cannot
// load under Node (Solid JSX, the client context), so this reads it as
// text; the decision it calls, `staffOwnerNotice`, is run for real in
// `components/client/protectedStaffGrant.test.ts`.
//
//  N1  shown only by `staffOwnerNotice`, with the viewer's own id (the
//      staff owner never sees it), and the owner is not fetched for itself;
//  N2  the text is its own element after the icon: no rule on every child
//      span (the icon is a span too, and grew with the text);
//  N3  no `styled(ImportedComponent, ...)`;
//  N4  in a Protected server the words are those of its invite and pages.
//
// Run: node --test --conditions=browser \
//   components/app/interface/channels/text/protectedStaffOwnerNotice.scan.test.ts
// A named control scans another copy: PROTECTED_STAFF_OWNER_NOTICE_TSX
// (absolute path).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const SRC = readFileSync(
  process.env.PROTECTED_STAFF_OWNER_NOTICE_TSX ||
    new URL("ProtectedStaffOwnerNotice.tsx", import.meta.url),
  "utf8",
);
const squash = (s: string) => s.replace(/\s+/g, " ");

test("N1 the rule decides, with the viewer's own id", () => {
  const src = squash(SRC);
  assert.match(
    src,
    /const said = staffOwnerNotice\(\{ protectedTranscript: props\.protected, ownerId, selfId: client\(\)\?\.user\?\.id, ownerPrivileged:/,
  );
  assert.match(src, /if \(said === null\) return null;/);
  assert.equal((src.match(/staffOwnerNotice\(/g) ?? []).length, 1);
  assert.doesNotMatch(src, /\?\.privileged === true/, "no second rule");
  assert.match(src, /if \(id === client\(\)\?\.user\?\.id\) return;/);
  assert.match(src, /<Show when=\{line\(\)\}>/);
});

test("N2 the text is its own element after the icon", () => {
  const src = squash(SRC);
  assert.match(
    src,
    /<MaterialSymbol size=\{20\}>info<\/MaterialSymbol> <NoticeText>/,
  );
  assert.doesNotMatch(src, /"& > span"/, "a rule on every child span");
  assert.match(
    src,
    /const NoticeText = styled\("span", \{ base: \{ flex: "1 1 auto", minWidth: 0, textAlign: "start", \}, \}\);/,
  );
});

test("N4 one staff line in a Protected server", () => {
  // Control: say the channel's own line there too
  assert.match(
    squash(SRC),
    /return pinnedServer \? ownerStaffLine\(said === "staff" \? true : said\) : staffCopy\.ownerIsStaff\(\);/,
  );
});

test("N5 a Protected server's own answer is handed on as it is", () => {
  // Control: leave out `pinnedServer`, or say `=== true` of the answer
  assert.match(
    squash(SRC),
    /const pinnedServer = props\.channel\.inPinnedServer; .* pinnedServer, ownerStaff: ownerStaffOf\( serverSnapshotsOf\(client\(\)\)\?\.reader, props\.channel\.serverId, \), \}\);/,
  );
});

test("N3 styled() only over intrinsic elements", () => {
  for (const m of SRC.matchAll(/styled\(\s*([^,\s]+)/g)) {
    assert.match(m[1], /^"[a-z]+"$/, m[0]);
  }
});
