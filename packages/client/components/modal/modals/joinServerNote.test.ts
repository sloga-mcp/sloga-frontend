/**
 * Run with:
 *
 *     node --conditions=browser --test components/modal/modals/joinServerNote.test.ts
 *
 * Joining by a typed code: a Protected server's note is shown before anyone
 * joins, and any other server is joined at once, as before. `JoinServer.tsx`
 * can't be loaded here, so its real `onSubmit` is cut out and run.
 *
 * Point `JOIN_SERVER_FILE` at another copy (a known-bad control) to check that
 * instead; it must fail.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

import { inviteCodeFromInput } from "../../common/lib/inviteLinks.ts";

const SOURCE = readFileSync(
  process.env.JOIN_SERVER_FILE || new URL("./JoinServer.tsx", import.meta.url),
  "utf8",
);

const cut = (head: string) => {
  const from = SOURCE.indexOf(head);
  const to = SOURCE.indexOf("\n  }\n", from);
  assert.ok(from > 0 && to > from, `${head} not found`);
  return stripTypeScriptTypes(SOURCE.slice(from, to + 4), { mode: "strip" });
};
const onSubmit =
  cut("  async function onSubmit() {") +
  cut("  async function lookUp(code: string) {");

class ServerPublicInvite {
  serverProtected: boolean;
  constructor(serverProtected: boolean) {
    this.serverProtected = serverProtected;
  }
}

type Answer = { type: string; server_protected?: boolean } | Error;

function dialog(invites: Record<string, Answer>) {
  const log: string[] = [];
  const box = { value: "" };
  let shown: { code: string } | null = null;
  const deps = {
    group: { controls: { link: box } },
    inviteCodeFromInput,
    shown: () => shown,
    setShown: (s: { code: string }) => {
      shown = s;
      log.push(`note ${s.code}`);
    },
    ServerPublicInvite,
    PublicChannelInvite: {
      from: (_c: unknown, a: { type: string; server_protected?: boolean }) =>
        a.type === "Server"
          ? new ServerPublicInvite(a.server_protected === true)
          : {},
    },
    navigate: (to: string) => log.push(`open ${to}`),
    showError: () => log.push("error"),
    props: {
      onClose: () => log.push("close"),
      client: {
        api: {
          get: async (path: string) => {
            const answer = invites[path.replace("/invites/", "")];
            if (answer instanceof Error) throw answer;
            return answer;
          },
          post: async (path: string) => {
            log.push(`join ${path.replace("/invites/", "")}`);
            return { type: "Server", server: { _id: "S" } };
          },
        },
      },
    },
  };
  const make = new Function(
    ...Object.keys(deps),
    `let on = false; const busy = () => on; const setBusy = (v) => { on = v; }; ${onSubmit}; return onSubmit;`,
  ) as (...a: unknown[]) => () => Promise<void>;
  return { log, box, press: make(...Object.values(deps)) };
}

const PROTECTED = { type: "Server", server_protected: true };

test("a Protected server shows its note first, and only the next press joins", async () => {
  // Control: leave the `return` after the note out
  const d = dialog({ abc: PROTECTED });
  d.box.value = "https://app.sloga.gg/invite/abc";
  await d.press();
  assert.deepEqual(d.log, ["note abc"]);
  await d.press();
  assert.deepEqual(d.log, ["note abc", "join abc", "open /server/S", "close"]);
});

test("another code after a note is looked up again", async () => {
  // Control: ask only whether a note was shown at all
  const d = dialog({ abc: PROTECTED, xyz: PROTECTED });
  d.box.value = "abc";
  await d.press();
  d.box.value = "xyz";
  await d.press();
  assert.deepEqual(d.log, ["note abc", "note xyz"]);
});

test("a double press before the answer never joins", async () => {
  // Control: drop the `busy` check
  const d = dialog({ abc: PROTECTED });
  d.box.value = "abc";
  await Promise.all([d.press(), d.press()]);
  assert.deepEqual(d.log, ["note abc"]);
});

test("any other invite joins at once", async () => {
  for (const answer of [
    { type: "Server" },
    { type: "Server", server_protected: false },
    { type: "Group" },
  ]) {
    const d = dialog({ abc: answer });
    d.box.value = "abc";
    await d.press();
    assert.deepEqual(d.log, ["join abc", "open /server/S", "close"]);
  }
});

test("a code that can't be looked up goes on to the join, which says why", async () => {
  // Control: let the lookup's error through. The lookup is only for the note:
  // a join that worked before must not depend on it.
  const d = dialog({ abc: new Error("offline"), xyz: { type: "Server" } });
  d.box.value = "abc";
  await d.press();
  assert.deepEqual(d.log, ["join abc", "open /server/S", "close"]);
  // and the dialog still works
  d.box.value = "xyz";
  await d.press();
  assert.equal(d.log[3], "join xyz");
});

test("the button shows the work, and the note says how to go on", () => {
  // Control: put the <Show> back around the status element
  const flat = SOURCE.replace(/\s+/g, " ");
  assert.ok(
    flat.includes(
      "get text() { return busy() ? <Trans>Joining…</Trans> : <Trans>Join</Trans>; },",
    ),
  );
  assert.ok(flat.includes('<div role="status"> <Show when={note()}>'));
  assert.ok(flat.includes("<Text>{inviteCopy.pressAgain()}</Text>"));
});

test("the note is the one of the other invites, for the code in the box", () => {
  // Control: show it for any code
  const flat = SOURCE.replace(/\s+/g, " ");
  assert.ok(flat.includes("<Show when={note()}>"));
  assert.ok(
    flat.includes(
      "<ProtectedServerInviteNote ownerStaff={invite().serverOwnerStaff} />",
    ),
  );
  assert.ok(
    flat.includes("s.code === inviteCodeFromInput(group.controls.link.value)"),
  );
});
