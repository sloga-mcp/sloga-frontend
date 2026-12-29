// The wiring of the "Protected server" page, read from its files: Node can't
// load them (Solid, lingui, the UI kit). Run from packages/client:
//   node --conditions=browser --test \
//     components/app/interface/settings/server/protected/protectedServerPage.scan.test.ts
//
// Every rule also runs on known-bad copies of the file.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { read, rule } from "./controls.testing.ts";

/** The file without its comments, white space as one space. */
const code = (source: string): string =>
  source
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ");
const file = (name: string) => read(name, import.meta.url);
/** The text of the block `head` opens. */
function block(text: string, head: string): string {
  const from = text.indexOf(head);
  assert.ok(from >= 0, `found: ${head}`);
  let depth = 0;
  for (
    let i = text.indexOf("{", from + head.length - 1);
    i < text.length;
    i++
  ) {
    if (text[i] === "{") depth++;
    if (text[i] === "}" && --depth === 0) return text.slice(from, i + 1);
  }
  return assert.fail(`closed: ${head}`);
}
const times = (text: string, part: string) => text.split(part).length - 1;
/** `approve()` itself, not the copy of the same name. */
/** `work` from its first check on. */
const body0 = (text: string) =>
  text.slice(text.indexOf("if (o === null || busy())"));
const approvals = (text: string) =>
  [...text.matchAll(/(?<![.\w])approve\(\)/g)].length;

const people = file("./PeopleAndSeats.tsx");
const devices = file("./YourDevices.tsx");
const accept = file("./AcceptDevice.tsx");
const work = file("./ServerWork.tsx");
const page = file("./ProtectedServerPage.tsx");

rule(
  "what stands under a tick box is indented with its label",
  devices,
  code,
  (text) => {
    assert.ok(
      text.includes(
        "<div class={underTickClass}> <IdLine id={id} name={deviceName(row())} /> </div>",
      ),
    );
    assert.ok(
      text.includes(
        "<div class={underTickClass}> <PersonFacts page={page()} userId={id} /> </div>",
      ),
    );
  },
  [
    [
      "a person's lines stand under the box",
      "<div class={underTickClass}>\n                        <PersonFacts",
      "<div>\n                        <PersonFacts",
    ],
  ],
);

rule(
  "removing someone from the server has the danger color, at both presses",
  people,
  code,
  (text) => {
    const form = text.slice(text.indexOf("function RemovePerson("));
    assert.match(
      form,
      /<Buttons class=\{dangerClass\}> <Button variant="text" [^>]*=> setAsking\(true\)\} > \{peopleCopy\.kick\(\)\}/,
    );
    assert.match(
      form,
      /<Button variant="_error" [^>]*=> void remove\(\)\} > \{peopleCopy\.kick\(\)\}/,
    );
    assert.ok(
      form.includes('"& button": { color: "var(--md-sys-color-error)" }'),
    );
  },
  [
    [
      "the last press looks like any other",
      'variant="_error"',
      'variant="filled"',
    ],
    ["the first press does", "<Buttons class={dangerClass}>", "<Buttons>"],
  ],
);

rule(
  "how it ended comes into view, once, when the work is over",
  work,
  code,
  (text) => {
    assert.ok(
      text.includes(
        'if (busy) { startedBy = activeElement?.closest("button") ?? null; return; } if (before !== true || !box?.isConnected) return; if (box.contains(activeElement)) return; if (!mayTakeFocus(activeElement, startedBy, body)) return; box.scrollIntoView(',
      ),
    );
    assert.equal(times(text, "scrollIntoView("), 1);
    assert.ok(text.includes("box.focus({ preventScroll: true });"));
    assert.ok(text.includes("ref={box} tabIndex={-1}"));
  },
  [
    [
      "it jumps as soon as the page opens",
      "if (before !== true || !box?.isConnected) return;",
      "if (!box?.isConnected) return;",
    ],
    [
      "it is taken from someone who writes elsewhere",
      "if (!mayTakeFocus(activeElement, startedBy, body)) return;",
      "",
    ],
    [
      "the focus stays on a button that is gone",
      "box.focus({ preventScroll: true });",
      "",
    ],
  ],
);

const size = file("./SizeAndStorage.tsx");
const facts = file("./ProtectedServerFacts.tsx");
const hook = file("./useServerPage.ts");
const settings = file("../../ServerSettings.tsx");
const channels = file("../ProtectedChannels.tsx");

rule(
  "seats change only from the approve button, with a reason for a removal",
  people,
  code,
  (text) => {
    assert.equal(times(text, "changeSeats("), 1);
    const approve = block(text, "async function approve() {");
    assert.ok(approve.includes("o.changeSeats(serverId, changes, why)"));
    assert.ok(approve.includes("missing() > 0) return;"));
    assert.match(
      approve,
      /if \(removes > 0\) \{ const check = validReason\(reason\(\), "header"\); if \(!check\.ok\) \{ setReasonProblem\([^;]*; return; \} why = check\.reason; \}/,
    );
    assert.equal(approvals(text), 2, "its definition and one press");
    assert.ok(text.includes("onPress={() => void approve()}"));
  },
  [
    [
      "it starts when the page opens",
      "onMount(() => void loadAll());",
      "onMount(() => void approve());",
    ],
    [
      "a removal goes out without a reason",
      "    if (removes > 0) {\n",
      "    if (removes > 99) {\n",
    ],
  ],
);

rule(
  "removing someone from the server: asked first, with a reason, then the lists",
  people,
  code,
  (text) => {
    const remove = block(text, "async function remove() {");
    assert.equal(times(text, "kickUser("), 1);
    assert.ok(
      remove.indexOf("validReason(") < remove.indexOf("server.kickUser(") &&
        remove.indexOf("server.kickUser(") <
          remove.indexOf("onKicked(channelIds)"),
    );
    assert.ok(remove.includes("kickUser(userId, { reason: check.reason })"));
    assert.ok(remove.includes("else setFailure(peopleCopy.kickFailed());"));
    // The reason is not one for taking away seats: they may have none
    assert.equal(times(text, "label={peopleCopy.reasonLabel()}"), 1);
    assert.equal(times(text, "label={peopleCopy.kickReason()}"), 1);
    // What is left to do is the page's: the row goes with the person
    const own = text.indexOf("function RemovePerson(");
    assert.ok(own > 0 && !text.slice(own).includes("removals."));
    // `removals.test.ts` runs what these do
    assert.ok(
      text.includes(
        "void removals.kicked( userId, page().person(userId).name, ids, )",
      ),
    );
    const owed = text.slice(text.indexOf("data-protected-server-owed"));
    assert.ok(owed.includes("onPress={() => void removals.again()}"));
    assert.ok(text.includes("owner: () => page().owner(),"));
    assert.ok(text.includes("checked: (id) => page().checked(id),"));
    assert.ok(text.includes("heard: () => page().snapshot() !== undefined,"));
    // A memo runs at once: what it reads has to be there already
    const made = ["removals", "plan"].map((name) =>
      text.search(new RegExp(`const ${name}\\b`)),
    );
    assert.ok(made[0] > 0 && made[0] < made[1]);
    assert.ok(text.includes("items={removals.unread().map((id) => ({"));
    const asks = text.slice(
      text.indexOf("data-protected-server-asks"),
      text.indexOf("data-protected-server-owed"),
    );
    assert.ok(asks.includes("onPress={() => removals.choose()}"));
    assert.ok(!asks.includes("removals.again("));
    // Both boxes say why a channel is not done
    assert.equal(times(text, "why={removals.why()}"), 2);
    // Off the server is one thing, off the lists another
    assert.ok(
      text.includes(
        "<Show when={who().still.length > 0} fallback={<Note>{peopleCopy.kicked(who().name)}</Note>} >",
      ),
    );
    assert.ok(text.includes("<Note>{peopleCopy.kickSeats()}</Note>"));
    assert.ok(text.includes("onPress={() => void remove()}"));
    assert.equal(times(text, "remove()"), 2);
  },
  [
    ["the lists are not updated", "void removals.kicked(\n", "void load(\n"],
    [
      "someone still on a list is called taken off",
      "when={who().still.length > 0}",
      "when={false}",
    ],
    [
      "a channel not read yet passes for one with nobody",
      "items={removals.unread().map((id) => ({",
      "items={[].map((id) => ({",
    ],
    [
      "the plan reads what does not exist yet",
      "  const removals = createRemovals(",
      "  const plan = createMemo(() => removals);\n  const removals = createRemovals(",
    ],
    [
      "there is no second try",
      "onPress={() => void removals.again()}",
      "onPress={() => void load()}",
    ],
    [
      "someone without a seat is asked why it is taken away",
      "label={peopleCopy.kickReason()}",
      "label={peopleCopy.reasonLabel()}",
    ],
    [
      "a failed removal is one of a channel",
      "setFailure(peopleCopy.kickFailed())",
      "setFailure(peopleCopy.loadFailed())",
    ],
    [
      "their channels are not named",
      "<Note>{peopleCopy.kickSeats()}</Note>",
      "<Note>{peopleCopy.kickNote()}</Note>",
    ],
  ],
);

rule(
  "the owner's devices change only from the review, people included",
  devices,
  code,
  (text) => {
    assert.equal(times(text, "setOwnerDevices("), 1);
    const approve = block(text, "async function approve() {");
    assert.ok(
      approve.includes("o.setOwnerDevices(serverId, devices, remove, why)"),
    );
    assert.ok(approve.includes("const devices = toSign();"));
    assert.ok(approve.includes("readersRemoved(readers(), unticked())"));
    assert.ok(approve.includes('validReason(reason(), "header")'));
    assert.equal(approvals(text), 2);
    assert.ok(text.includes("onPress={() => void approve()}"));
    // Repair opens the same review
    const repair = text.slice(
      text.indexOf("data-protected-server-repair"),
      text.indexOf("data-protected-server-recover"),
    );
    assert.ok(repair.includes("onPress={review}"));
    assert.ok(repair.includes("{devicesCopy.repair()}"));
  },
  [
    [
      "unticked people stay",
      "const remove = readersRemoved(readers(), unticked());",
      "const remove = readersRemoved(readers(), new Set());",
    ],
    [
      "repair signs without a review",
      "                isDisabled={locked() || rows() === null}\n                onPress={review}",
      "                isDisabled={locked() || rows() === null}\n                onPress={() => void approve()}",
    ],
  ],
);

rule(
  "a channel no device here can repair shows the shared recovery card",
  devices,
  code,
  (text) => {
    const part = text.slice(text.indexOf("data-protected-server-recover"));
    assert.ok(part.includes("<ProtectedRecoveryCard channel={c()}"));
    assert.ok(
      part.includes(
        'when={ !page().phoneCantRestore() && readRecoveryOffer(page().ui(), id).kind === "none" } > <Note>{devicesCopy.recoverRegistered()}</Note>',
      ),
      "without an offer it says what to do first",
    );
    assert.ok(
      part.includes(
        "<Show when={page().phoneCantRestore()}> <Note>{phoneCantRestoreCopy()}</Note> </Show>",
      ),
      "a phone is sent to a computer",
    );
    assert.doesNotMatch(
      text,
      /recoverChannel\(|recoverOwnership\(|moveOwnerKey\(/,
    );
  },
  [
    [
      "a channel without an offer is a dead end",
      "<Note>{devicesCopy.recoverRegistered()}</Note>",
      "",
    ],
    [
      "a phone is promised a button it never shows",
      "                        !page().phoneCantRestore() &&\n",
      "",
    ],
    ["a phone is told nothing", "<Note>{phoneCantRestoreCopy()}</Note>", ""],
  ],
);

rule(
  "only an Android phone that can't restore gets the words for one",
  hook,
  code,
  (text) => {
    assert.ok(
      text.includes(
        'const phoneCantRestore = (): boolean => Capacitor.getPlatform() === "android" && ui()?.protectedRecoveryCapable() !== true;',
      ),
    );
    for (const [name, use] of [
      [people, "leftOutCopy(why, props.page.phoneCantRestore())"],
      [work, "leftOutLines(left, page().phoneCantRestore())"],
    ] as const) {
      assert.ok(code(name).includes(use), use);
    }
  },
  [
    [
      "a computer is told it is a phone",
      '    Capacitor.getPlatform() === "android" &&\n',
      "",
    ],
    [
      "a phone that can restore is sent away",
      "    ui()?.protectedRecoveryCapable() !== true;",
      "    true;",
    ],
  ],
);

rule(
  "one piece of work at a time, and each ends in words",
  hook,
  code,
  (text) => {
    const run = block(text, "async function work(");
    assert.ok(text.includes("if (o === null || busy()) return null;"));
    assert.ok(body0(text).includes("return outcome.progress.leftOut;"));
    const body = text.slice(text.indexOf("if (o === null || busy())"));
    // The words are `outcomeCopy`'s, which knows what is different now
    assert.match(
      body,
      /const said = outcomeCopy\(outcome\); setFailure\(said\.failure\); setNote\(said\.note\);/,
    );
    assert.match(
      body,
      /catch \(error\) \{[^}]*setFailure\(serverFailureCopy\(error\)\)/,
    );
    assert.match(body, /finally \{ setBusy\(false\);/);
    assert.ok(run.length > 0);
    // Nothing is read or sent when the page opens
    assert.doesNotMatch(text, /onMount|createEffect/);
    // No ids, names or errors of the server in the log
    assert.doesNotMatch(text, /console\.\w+\([^)]*,/);
  },
  [
    [
      "a second change starts beside the first",
      "if (o === null || busy()) return null;",
      "if (o === null) return null;",
    ],
    [
      "nobody learns what was left out",
      "return outcome.progress.leftOut;",
      "return [];",
    ],
    ["what was refused halfway is swallowed", "setFailure(said.failure);", ""],
    ["that people were taken off isn't said", "setNote(said.note);", ""],
    ["it waits for ever after a failure", "      setBusy(false);\n", ""],
  ],
);

rule(
  "the changes are summed up once, before the warning and the reason",
  people,
  code,
  (text) => {
    const sum =
      "peopleCopy.totals( plan().changes.length, plan().adds, plan().removes, )";
    assert.equal(times(text, "peopleCopy.totals("), 1);
    const at = text.indexOf(sum);
    assert.ok(at > text.indexOf("peopleCopy.changesTitle()"));
    assert.ok(at > 0 && at < text.indexOf("peopleCopy.addWarning()"));
    assert.ok(at < text.indexOf("peopleCopy.reasonLabel()"));
  },
  [
    [
      "who loses access is left out",
      "              plan().removes,\n            )",
      "              0,\n            )",
    ],
  ],
);

rule(
  "the progress names every channel and person that could not take part",
  work,
  code,
  (text) => {
    assert.ok(text.includes("batchCopy.progress(v().done, v().total)"));
    assert.ok(
      text.includes(
        "leftOutLines(left, page().phoneCantRestore()).map( (line) => ({ name: page().channelName(left.channelId), note: line.note, more: line.userIds.map((id) => ({ name: page().named(id), note: peopleCopy.id(id), })),",
      ),
    );
    assert.ok(
      text.includes(
        "when={!no().all} fallback={<Note>{batchCopy.declinedAll()}</Note>} > <Note>{batchCopy.declinedSome()}</Note> <NameList items={no().channelIds.map((id) => ({ name: page().channelName(id), }))} />",
      ),
    );
    // Beside the reason above it nothing more is said
    assert.ok(
      text.includes(
        "<Show when={!page().failure()}> <Note>{batchCopy.notMadeAll()}</Note> </Show>",
      ),
    );
    assert.ok(text.includes("<Note>{batchCopy.notMadeSome()}</Note>"));
    assert.ok(text.includes("o.resume(page().server().id)"));
    assert.ok(text.includes("{batchCopy.tryAgain()}"));
    const hide = block(text, "function hide() {");
    assert.ok(hide.includes("if (owner.progress(id) === null) {"));
  },
  [
    ["people are left out of it", "more: line.userIds.map(", "more: [].map("],
    [
      "someone who isn't loaded can't be told apart",
      "note: peopleCopy.id(id),",
      "",
    ],
    [
      "the names stand there without what became of them",
      "note: line.note,",
      "",
    ],
    [
      "work that still waits is thrown away",
      "if (owner.progress(id) === null) {",
      "if (owner) {",
    ],
  ],
);

rule(
  "the page: ordinary servers have none, the owner's part is the owner's",
  page,
  code,
  (text) => {
    assert.ok(
      text.includes(
        "<Show when={serverPageShown(props.server)}> <Content server={props.server} /> </Show>",
      ),
    );
    const manage = text.slice(
      text.indexOf("<Show when={parts().manage}>"),
      text.indexOf("<SizeAndStorage"),
    );
    for (const part of ["ServerWork", "PeopleAndSeats", "YourDevices"]) {
      assert.ok(manage.includes(`<${part} page={page} />`), part);
      assert.equal(times(text, `<${part} `), 1);
    }
    assert.ok(
      text.indexOf("<ProtectedServerStaffLine") < text.indexOf("state()"),
      "the staff line comes first",
    );
    assert.ok(
      text.includes("<ProtectedServerFacts ownerStaff={ownerStaff()} />"),
    );
    const remove = text.slice(text.indexOf("<Show when={parts().remove}>"));
    for (const copy of [
      "deleteCopy.what()",
      "deleteCopy.final()",
      "backupsLastCopy()",
      "deleteCopy.halfway()",
      'type: "delete_server"',
    ]) {
      assert.ok(remove.includes(copy), copy);
    }
  },
  [
    [
      "it opens in every server",
      "<Show when={serverPageShown(props.server)}>",
      "<Show when={props.server}>",
    ],
    [
      "seats are shown to everyone",
      "<Show when={parts().manage}>",
      "<Show when={true}>",
    ],
    [
      "deleting doesn't mention the backups",
      "<Note>{deleteCopy.final()}</Note>\n          <Note>{backupsLastCopy()}</Note>\n",
      "<Note>{deleteCopy.final()}</Note>\n",
    ],
  ],
);

rule(
  "storage: the pool for the owner, one's own for others",
  size,
  code,
  (text) => {
    assert.match(
      text,
      /page\(\)\.isOwner\(\) \? sizeCopy\.pool\(used, total\) : sizeCopy\.own\(used, total\)/,
    );
    assert.ok(text.includes("sizeCopy.downloads()"));
    assert.ok(
      text.includes("<Show when={props.choose && sizes().length > 0}>"),
    );
    assert.equal(times(text, "setProtectedGrant("), 1);
    assert.ok(
      block(text, "async function choose(").length > 0 &&
        text.includes("onPress={() => void choose(size.seats)}"),
    );
    // A size that failed is no channel that failed
    assert.ok(
      text.includes(
        "setFailure(createServerCopy.sizeFailed(createFailure(error)));",
      ),
    );
  },
  [
    [
      "a failed size speaks of a channel",
      "createServerCopy.sizeFailed(createFailure(error))",
      "String(error)",
    ],
    [
      "a member reads their own share as the whole pool",
      "? sizeCopy.pool(used, total)\n      : sizeCopy.own(used, total)",
      "? sizeCopy.pool(used, total)\n      : sizeCopy.pool(used, total)",
    ],
  ],
);

rule(
  "the facts: all three lists, the staff line on top, no sign of a check",
  facts,
  code,
  (text) => {
    const body = block(text, "export function ProtectedServerFacts(");
    assert.ok(body.length > 0);
    const at = (part: string) => {
      const i = text.indexOf(part);
      assert.ok(i >= 0, part);
      return i;
    };
    assert.ok(
      at("<ProtectedServerStaffLine ownerStaff={props.ownerStaff} />") <
        at("serverFactsCopy.cantRead()") &&
        at("serverFactsCopy.cantRead()") < at("serverFactsCopy.canSee()") &&
        at("serverFactsCopy.canSee()") < at("serverFactsCopy.limits()"),
    );
    assert.ok(text.includes("ownerStaffLine(props.ownerStaff)"));
    assert.ok(
      code(file("./ProtectedServerPage.tsx")).includes(
        "ownerStaffOf( serverSnapshotsOf(page.client())?.reader, props.server.id, page.isOwner(), );",
      ),
    );
    assert.doesNotMatch(text, /shield|verified|useClient|fetch/i);
  },
  [
    [
      "the limits are left out",
      "<For each={serverFactsCopy.limits()}>",
      "<For each={[]}>",
    ],
    [
      "the line is there for any answer",
      "ownerStaffLine(props.ownerStaff)",
      "props.ownerStaff",
    ],
  ],
);

rule(
  "the settings entry: only a Protected server has it, once",
  settings,
  code,
  (text) => {
    assert.ok(
      text.includes(
        "serverPageShown(server) ? { title: <Trans>Protected server</Trans>,",
      ),
    );
    assert.equal(times(text, 'id: "protected_server"'), 1);
    assert.ok(
      text.includes(
        'case "protected_server": return <ProtectedServerPage server={server} />;',
      ),
    );
    assert.match(
      text,
      /} : { hidden: !protectedChannelsEntryShown\(/,
      "the other page stands in an ordinary server only",
    );
  },
  [
    [
      "every server gets the entry",
      "serverPageShown(server)\n          ?",
      "server\n          ?",
    ],
  ],
);

rule(
  '"Protected channels" offers nothing in a Protected server',
  channels,
  code,
  (text) => {
    const list = block(text, "const channels = () => {");
    assert.ok(list.includes("if (props.server.protectedMode) return [];"));
    assert.ok(text.includes("<For each={channels()}>"));
  },
  [
    [
      "one channel's key can be moved there",
      "    if (props.server.protectedMode) return [];\n",
      "",
    ],
  ],
);

const own = readdirSync(fileURLToPath(new URL(".", import.meta.url))).filter(
  (name) => name.endsWith(".tsx"),
);
test("the known traps: styled() over a component, floating on a styled one", () => {
  assert.ok(own.length >= 7, own.join(" "));
  for (const name of own) assertNoTraps(file(`./${name}`), name);
  for (const bad of [
    "const X = styled(Button, {})",
    '<div use:floating={{ tooltip: "x" }} />',
    'throw new Error("x"); showError(e.message)',
  ]) {
    assert.throws(() => assertNoTraps(bad, "control"), assert.AssertionError);
  }
});
function assertNoTraps(source: string, name: string) {
  const text = code(source);
  assert.doesNotMatch(text, /styled\((?!")/, name);
  assert.doesNotMatch(text, /use:floating/, name);
  // A failure reads as copy, never as an error's own words
  assert.doesNotMatch(text, /\b(e|err|error)\.message\b/, name);
}

rule(
  "the waiting list says how often someone can ask",
  people,
  code,
  (text) => {
    assert.ok(
      text.includes(
        '<Show when={group === "asked"}> <Note>{peopleCopy.askedNote()}</Note> </Show>',
      ),
    );
  },
  [
    [
      "the note is gone",
      "              <Note>{peopleCopy.askedNote()}</Note>\n",
      "",
    ],
  ],
);

const identity = file("./Identity.tsx");
const creating = file("../../../../../modal/modals/CreateProtectedChannel.tsx");

rule(
  "someone is named by their account, the server's own name only added",
  hook,
  code,
  (text) => {
    const person = block(
      text,
      "const person = (userId: string): PersonIdentity => {",
    );
    assert.ok(
      person.includes(
        "const account = accountName(userId, user); const name = account?.name ?? peopleCopy.unknownPerson();",
      ),
      "the same helper as the native window",
    );
    assert.ok(person.includes("username: account?.username ?? null,"));
    assert.ok(
      person.includes(
        "nickname: nickname && nickname !== name ? nickname : null,",
      ),
    );
    assert.doesNotMatch(person, /member\?\.(displayName|animatedAvatarURL)/);
    assert.ok(
      text.includes(
        "safetyCodesCompared( channels().map((c) => native(c.id)), userId, )",
      ),
    );
    // Passed on as it is: nothing else may vouch for someone
    assert.ok(
      text.includes(
        "const codes = (userId: string): CodesState => userId === client()?.user?.id || client()?.users.get(userId)?.bot ? null : safetyCodesCompared( channels().map((c) => native(c.id)), userId, );",
      ),
    );
    assert.doesNotMatch(text, /conversationState|safetyNumber|InChat/);
  },
  [
    [
      "a nickname can pass for the account's name",
      "const name = account?.name ??",
      "const name = member?.displayName ?? account?.name ??",
    ],
    [
      "something else than the channels vouches for someone",
      "      : safetyCodesCompared(\n",
      '      : bridge()?.codesInChat?.(userId) ? "compared" : safetyCodesCompared(\n',
    ],
  ],
);

rule(
  "beside a name: @username, nickname, safety codes and the id to copy",
  identity,
  code,
  (text) => {
    const facts = text.slice(text.indexOf("export function PersonFacts("));
    for (const part of [
      "<AccountLine username={who().username} />",
      "{peopleCopy.nickname(nickname())}",
      '{props.explain && state() === "unknown" ? peopleCopy.codesUnknown() : peopleCopy.codes(state())}',
      "<IdLine id={props.userId} name={who().name} />",
    ]) {
      assert.ok(facts.includes(part), part);
    }
    // The username by the window's rules, and the id where there is none
    for (const part of [
      "recoveryLabels({ name: null, username: props.username }).username",
      "@<bdi>{name()}</bdi>",
      "{(id) => <Account data-account>{peopleCopy.id(id())}</Account>}",
    ]) {
      assert.ok(text.includes(part), part);
    }
    assert.ok(text.includes("<IdText>{peopleCopy.id(props.id)}</IdText>"));
    assert.ok(text.includes("navigator.clipboard.writeText(props.id)"));
    assert.ok(text.includes("aria-label={peopleCopy.copyId(props.name)}"));
    // Everywhere people or devices are picked or reviewed
    assert.equal(times(code(people), "<PersonFacts "), 2);
    assert.equal(times(code(devices), "<PersonFacts "), 1);
    assert.equal(times(code(devices), "<IdLine "), 2);
    assert.ok(
      code(creating).includes("<PersonList page={page} userIds={seats()} />"),
    );
    assert.equal(times(code(creating), "<IdLine "), 1);
  },
  [
    [
      "the id is missing",
      "      <IdLine id={props.userId} name={who().name} />\n",
      "",
    ],
    [
      "nothing tells whether codes were compared",
      ": peopleCopy.codes(state())}",
      ": null}",
    ],
  ],
);

rule(
  "the changes stay in view, with names, and lead to the approval",
  people,
  code,
  (text) => {
    const bar = text.slice(
      text.indexOf("<div class={changesClass}"),
      text.indexOf("<Box ref={setApproval}"),
    );
    assert.ok(bar.length > 100, "the bar stands right before the approval");
    assert.ok(bar.includes("peopleCopy.totals("));
    assert.ok(bar.includes("addedNames(names(changed().added))"));
    assert.ok(bar.includes("removedNames(names(changed().removed))"));
    assert.ok(bar.includes("onPress={toApproval}"));
    assert.match(text, /const changesClass = css\({ position: "sticky"/);
    assert.ok(text.includes("ids.map((id) => page().named(id))"));
    // The list first: at its end the bar has a place of its own
    assert.ok(
      text.indexOf("{peopleCopy.more()}") < text.indexOf("{changesClass}"),
    );
    const box = text.slice(text.indexOf("<Box ref={setApproval}"));
    // Where it leads: `approvalFocus`, and each place is there to be found
    assert.ok(
      block(text, "function toApproval()").includes(
        "const to = approvalFocus({ missing: missing(), locked: locked(), removes: plan().removes, });",
      ),
    );
    assert.ok(
      text.includes(
        'to === "box" ? box : box.querySelector<HTMLElement>( to === "warning" ? "[data-too-many]" : to === "reason" ? "input" : "[data-approve] button", ); (at ?? box).focus({ preventScroll: true });',
      ),
    );
    assert.ok(box.startsWith("<Box ref={setApproval} tabIndex={-1}"));
    assert.ok(
      box.includes(
        '<Failure role="alert" tabIndex={-1} data-too-many> {peopleCopy.tooMany(missing())}',
      ),
    );
    assert.match(
      box,
      /<span class=\{css\(\{ display: "contents" \}\)\} data-approve> <Button [^]*?\{peopleCopy\.approve\(\)\} <\/Button> <\/span> <Button [^]*?\{peopleCopy\.discard\(\)\}/,
    );
    assert.ok(box.includes("addNotCompared(names(notCompared()))"));
    assert.ok(
      block(text, "const notCompared = () =>").includes(
        'return state !== null && state !== "compared";',
      ),
    );
    assert.ok(text.includes("<Note>{peopleCopy.codesFirst()}</Note>"));
    assert.ok(text.includes("<For each={all()}>"));
    assert.ok(
      text.includes(
        "const all = () => seatsToTick(props.row).map((s) => s.channelId);",
      ),
    );
    assert.doesNotMatch(text, /toLocale\w*String/);
  },
  [
    [
      "someone taken off is not named",
      "peopleCopy.removedNames(names(changed().removed))",
      "peopleCopy.removes()",
    ],
    [
      "codes that aren't known pass as compared",
      'return state !== null && state !== "compared";',
      'return state === "not_compared";',
    ],
    [
      "every channel has a box, also for a bot",
      "const all = () => seatsToTick(props.row).map((s) => s.channelId);",
      "const all = () => props.row.seats.map((s) => s.channelId);",
    ],
  ],
);

const parts = file("./parts.tsx");
rule(
  "the browser's own boxes are drawn for the app's theme, not the system's",
  parts,
  code,
  (text) => {
    assert.ok(text.includes('state.theme.activeTheme.darkMode ? "dark"'));
    assert.equal(times(text, "<input "), 2);
    assert.equal(times(text, "style={scheme()}"), 2);
    const create = code(creating);
    assert.equal(
      times(create, "style={scheme()}"),
      times(create, "<input ") + times(create, "<select "),
    );
  },
  [
    [
      "the boxes follow nothing",
      "        class={boxClass}\n        style={scheme()}\n",
      "        class={boxClass}\n",
    ],
  ],
);

rule(
  "comparing codes from here never offers to turn off a chat's encryption",
  people,
  code,
  (text) => {
    assert.ok(
      text.includes(
        'openModal({ type: "e2ee_verify", peerUserId: userId, context: "server", })',
      ),
    );
    assert.equal(times(text, '"e2ee_verify"'), 1);
    assert.ok(code(accept).includes('context: "server",'));
  },
  [
    [
      "it opens like from a private chat",
      '                          context: "server",\n',
      "",
    ],
  ],
);

rule(
  "a tick keeps the keyboard's place, and what was not taken stays ticked",
  people,
  code,
  (text) => {
    assert.ok(text.includes("<For each={all()}> {(channelId) => ("));
    assert.doesNotMatch(text, /<For each=\{props\.row\.seats\}>/);
    for (const list of code(devices).matchAll(
      /<For each=\{((?:list|readers)\(\)[^>]*?)\}>/g,
    )) {
      assert.match(list[1], /\.map\(\(r\) => r\.(deviceId|userId)\)\s*$/);
    }
    const approve = block(text, "async function approve() {");
    assert.ok(
      approve.includes(
        "const rest = draftAfter(draft(), leftOut); const open = leftOut === null || leftOut.length > 0; if (rest.size === 0 && !(removals.chosen() && open)) discard(); else setDraft(rest);",
      ),
    );
  },
  [
    [
      "every tick draws the boxes anew",
      "<For each={all()}>",
      "<For each={props.row.seats}>",
    ],
    [
      "a declined window forgets whom to take off, and the reason",
      "if (rest.size === 0 && !(removals.chosen() && open)) discard();",
      "if (rest.size === 0) discard();",
    ],
    [
      "a declined window empties the ticks",
      "const rest = draftAfter(draft(), leftOut);",
      "const rest = new Map();",
    ],
  ],
);

rule(
  "the repair names the channels it could not read, beside the people",
  devices,
  code,
  (text) => {
    const review = text.slice(text.indexOf("{devicesCopy.reviewPeople()}"));
    const unread = review.indexOf("{devicesCopy.reviewUnread()}");
    assert.ok(unread > 0 && unread < review.indexOf("<PersonFacts "));
    assert.ok(review.includes("items={names(readersUnread(lists()))}"));
    assert.ok(text.includes("if (reviewOver(leftOut)) setReviewing(false);"));
  },
  [
    [
      "nothing says that someone may be missing",
      "{devicesCopy.reviewUnread()}",
      "",
    ],
    [
      "a declined window closes the review",
      "if (reviewOver(leftOut)) setReviewing(false);",
      "setReviewing(false);",
    ],
  ],
);

const removal = file("../../../../../modal/modals/DeleteServer.tsx");
const leaving = file("../../../../../modal/modals/LeaveServer.tsx");
const shield = file(
  "../../../../../../src/interface/navigation/channels/ProtectedServerShield.tsx",
);
const events = file("../../../../../../src/interface/ServerEvents.tsx");

rule(
  "deleting a Protected server: what goes, and its name typed before anything",
  removal,
  code,
  (text) => {
    const own = block(text, "function DeleteProtectedServer(");
    assert.ok(own.length > 0);
    const from = text.indexOf("function DeleteProtectedServer(");
    const to = text.indexOf("function DeleteOrdinaryServer(");
    assert.ok(from > 0 && from < to);
    const mine = text.slice(from, to);
    for (const copy of ["what", "final", "halfway"]) {
      assert.ok(mine.includes(`{deleteCopy.${copy}()}`), copy);
    }
    assert.ok(mine.includes("{backupsLastCopy()}"));
    assert.ok(mine.includes("typedNameForm(() => props.name);"));
    assert.ok(
      mine.includes(
        "destructive: true, onClick: () => (matches() ? deleteServer.mutateAsync() : false), isDisabled: !matches(),",
      ),
    );
    assert.ok(mine.includes("destructive: true,"));
    assert.ok(mine.includes("class={textStart}>"));
    // The server's object empties while the dialog is open
    // (`serverDialogState.test.ts`)
    assert.ok(
      text.includes(
        "const { name, isProtected } = serverDialogView(() => props.server);",
      ),
    );
    assert.doesNotMatch(text, /props\.server\.(name|protectedMode)/);
    // Any other server has the dialog it had
    const ordinary = text.slice(to);
    assert.ok(ordinary.includes("<Trans>Delete {props.name}?</Trans>"));
    assert.ok(
      ordinary.includes(
        "<Trans>Once it's deleted, there's no going back.</Trans>",
      ),
    );
    assert.doesNotMatch(ordinary, /deleteCopy|Field|destructive|textStart/);
    assert.ok(
      text.includes(
        "<Show when={isProtected()} fallback={<DeleteOrdinaryServer {...props} name={name()} />} >",
      ),
    );
  },
  [
    ["the button looks like any other", "          destructive: true,\n", ""],
    [
      "a press without the name deletes",
      "(matches() ? deleteServer.mutateAsync() : false)",
      "deleteServer.mutateAsync()",
    ],
    [
      "the name is read from the server that is going",
      "title={deleteCopy.dialogTitle(props.name)}",
      "title={deleteCopy.dialogTitle(props.server.name)}",
    ],
  ],
);

rule(
  "a Protected server is deleted from its own page only",
  settings,
  code,
  (text) => {
    assert.ok(
      text.includes(
        "hidden: !(server.ownerId === user()?.id) || serverPageShown(server),",
      ),
    );
  },
  [
    [
      "the second entry is back",
      "hidden: !(server.ownerId === user()?.id) || serverPageShown(server),",
      "hidden: !(server.ownerId === user()?.id),",
    ],
  ],
);

rule(
  "leaving a Protected server says what goes and what stays",
  leaving,
  code,
  (text) => {
    assert.match(
      text,
      /<Show when=\{isProtected\(\)\} fallback=\{ <Text> <Trans> You won't be able to rejoin unless you are re-invited\. <\/Trans> <\/Text> \} > <Show when=\{!closed\(\)\}> <Text>\{leaveCopy\.seat\(\)\}<\/Text> <\/Show> <Text>\{leaveCopy\.device\(\)\}<\/Text> <\/Show>/,
    );
    // A closed server: no new seat lets anyone read again
    assert.ok(
      text.includes(
        "was || readingEnded( serverSnapshotsOf(client())?.reader.snapshotOf(props.server.id), ),",
      ),
    );
    assert.ok(
      text.includes(
        "const { name, isProtected } = serverDialogView(() => props.server);",
      ),
    );
    assert.doesNotMatch(text, /props\.server\.(name|protectedMode)/);
  },
  [
    ["every server gets the words", "when={isProtected()}", "when={true}"],
    [
      "a closed one promises that messages can be read again",
      "when={!closed()}",
      "when={true}",
    ],
  ],
);

rule(
  "the page says what became of a closed server's messages, and of the backups",
  page,
  code,
  (text) => {
    assert.ok(
      text.includes("serverStateCopy(key, page.snapshot()?.messages);"),
    );
    assert.ok(
      text.includes(
        'const backups = () => stateKey() === "terminated" && page.snapshot()?.messages !== undefined;',
      ),
    );
    assert.ok(
      text.includes(
        "<Note>{s().text}</Note> <Show when={backups()}> <Note>{backupsLastCopy()}</Note> </Show>",
      ),
    );
  },
  [
    [
      "the field is left out",
      "serverStateCopy(key, page.snapshot()?.messages)",
      "serverStateCopy(key)",
    ],
    ["the backups are left out", "when={backups()}", "when={false}"],
  ],
);

rule(
  "the shield's panel closes when another server is shown",
  shield,
  code,
  (text) => {
    assert.ok(
      text.includes(
        "on( () => props.server.id, () => setOpen(false), { defer: true }, )",
      ),
    );
  },
  [
    [
      "it stays open over the next one",
      "      () => setOpen(false),\n      { defer: true },",
      "      () => {},\n      { defer: true },",
    ],
  ],
);

rule(
  "a Protected server is never asked for events",
  events,
  code,
  (text) => {
    const at = text.indexOf("const [events, { refetch }] = createResource(");
    const end = text.indexOf("client()!.calendarEvents.listForServer(", at);
    assert.ok(at > 0 && end > at);
    assert.ok(
      text
        .slice(at, end)
        .includes("if (!s || s.protectedMode === true) return undefined;"),
    );
  },
  [
    [
      "it is asked like any other",
      "if (!s || s.protectedMode === true) return undefined;",
      "if (!s) return undefined;",
    ],
  ],
);

rule(
  "another device of the owner: accepted from its button, when it may be",
  accept,
  code,
  (text) => {
    assert.equal(times(text, "confirmProtectedServerOwner("), 1);
    assert.ok(
      block(text, "async function accept() {").includes(
        "bridge.confirmProtectedServerOwner(page().server().id)",
      ),
    );
    assert.equal(times(text, "accept()}"), 2);
    const button = text.indexOf("<Show when={o().hold === null}>");
    const press = text.indexOf("onPress={() => void accept()}");
    assert.ok(button > 0 && button < press);
    assert.ok(text.includes("<Note>{devicesCopy.acceptUnchecked()}</Note>"));
    assert.ok(text.includes("o().unchecked.map((id) => ({"));
    assert.ok(devices.includes("<AcceptDevice page={page()} />"));
  },
  [
    [
      "the button shows while it may not be asked",
      "<Show when={o().hold === null}>",
      "<Show when={true}>",
    ],
    [
      "the channels nobody compared are not named",
      "items={o().unchecked.map((id) => ({",
      "items={[].map((id) => ({",
    ],
  ],
);
