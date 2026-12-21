// Source-scan spec for the members' "owner is Sloga staff" notice
// (staff-owner plan D6, O4; live test 2026-12-21). The component cannot
// load under Node (Solid JSX, the client context), so this reads it as
// text; the decision it calls, `staffOwnerNoticeShown`, is run for real in
// `components/client/protectedStaffGrant.test.ts`.
//
//  N1  shown only by `staffOwnerNoticeShown`, with the viewer's own id (the
//      staff owner never sees it), and the owner is not fetched for itself;
//  N2  the text is its own element after the icon: no rule on every child
//      span (the icon is a span too, and grew with the text);
//  N3  no `styled(ImportedComponent, ...)`.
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
    /return staffOwnerNoticeShown\(\{ protectedTranscript: props\.protected, ownerId, selfId: client\(\)\?\.user\?\.id, ownerPrivileged:/,
  );
  assert.equal((src.match(/staffOwnerNoticeShown\(/g) ?? []).length, 1);
  assert.doesNotMatch(src, /\?\.privileged === true/, "no second rule");
  assert.match(src, /if \(id === client\(\)\?\.user\?\.id\) return;/);
  assert.match(src, /<Show when=\{shown\(\)\}>/);
});

test("N2 the text is its own element after the icon", () => {
  const src = squash(SRC);
  assert.match(
    src,
    /<MaterialSymbol size=\{20\}>info<\/MaterialSymbol> <NoticeText>\{staffCopy\.ownerIsStaff\(\)\}<\/NoticeText>/,
  );
  assert.doesNotMatch(src, /"& > span"/, "a rule on every child span");
  assert.match(
    src,
    /const NoticeText = styled\("span", \{ base: \{ flex: "1 1 auto", minWidth: 0, textAlign: "start", \}, \}\);/,
  );
});

test("N3 styled() only over intrinsic elements", () => {
  for (const m of SRC.matchAll(/styled\(\s*([^,\s]+)/g)) {
    assert.match(m[1], /^"[a-z]+"$/, m[0]);
  }
});
