// The wiring of "Create server" and "Create channel" for Protected servers,
// read from the files: Node can't load them (Solid, lingui, the UI kit). Run
// from packages/client:
//   node --conditions=browser --test components/modal/modals/createProtectedServer.scan.test.ts
//
// Every rule also runs on known-bad copies of the file.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  read,
  rule,
} from "../../app/interface/settings/server/protected/controls.testing.ts";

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

const ordinary = file("./CreateChannel.tsx");
const channel = file("./CreateProtectedChannel.tsx");
const server = file("./CreateServer.tsx");
const size = file("./CreateProtectedServer.tsx");

rule(
  "a Protected server has its own dialog, any other the one it had",
  ordinary,
  code,
  (text) => {
    assert.ok(
      block(text, "export function CreateChannelModal(").length > 0 &&
        text.includes(
          "return ( <Show when={props.server.protectedMode} fallback={<CreateOrdinaryChannel {...props} />} > <CreateProtectedChannel {...props} /> </Show> );",
        ),
    );
    assert.equal(times(text, "<CreateOrdinaryChannel"), 1);
  },
  [
    [
      "only what the server says now counts",
      "when={props.server.protectedMode}",
      "when={props.server.wireProtectedMode}",
    ],
  ],
);

rule(
  "two kinds of channel, and no way to any other",
  channel,
  code,
  (text) => {
    assert.equal(times(text, "<Choice "), 2);
    assert.ok(text.includes("{createChannelCopy.text()}"));
    assert.ok(text.includes("{createChannelCopy.voice()}"));
    assert.doesNotMatch(
      text,
      /Forum|announcement|afk|allowGuests|allow_guests|e2ee_mode|staffProtect/i,
    );
    // The one ordinary request: a voice channel and its name
    assert.equal(times(text, "server.createChannel("), 1);
    assert.ok(
      text.includes(
        'props.server.createChannel({ type: "Voice", name: name().trim(), })',
      ),
    );
  },
  [
    ["a text channel in the clear", 'type: "Voice",', 'type: "Text",'],
    [
      "a mode is sent along",
      'type: "Voice",\n',
      'type: "Voice",\n        voice: { e2ee_mode: "Automatic" },\n',
    ],
  ],
);

rule(
  "the native window opens from its own button only",
  channel,
  code,
  (text) => {
    // The definition and one press
    assert.equal(times(text, "createText()"), 2);
    assert.ok(
      text.includes(
        "text: createChannelCopy.create(), onClick: () => { void createText(); return false as const; }, isDisabled: request() === null || pending() !== null,",
      ),
    );
    const submit = block(text, "onSubmit={(event) => {");
    assert.ok(submit.includes('if (kind() === "voice") void createVoice();'));
    assert.ok(!submit.includes("createText"));
    // Said beside the button, for as long as it can be pressed
    assert.ok(
      text.includes(
        "<Show when={textOpen() && pending() === null && busy() === null}> <Note data-create-channel-asks>{createChannelCopy.asks()}</Note> </Show>",
      ),
    );
    const start = block(text, "async function createText() {");
    assert.ok(
      start.includes(
        "if (owner === null || wanted === null) return; if (busy() !== null || pending() !== null) return;",
      ),
    );
    assert.equal(times(text, "owner.createChannel("), 1);
    assert.ok(start.includes("owner.createChannel(serverId, wanted)"));
  },
  [
    [
      "Enter opens it",
      'if (kind() === "voice") void createVoice();',
      'if (kind() === "voice") void createVoice();\n              else void createText();',
    ],
    [
      "a second channel while one has no answer",
      "    if (busy() !== null || pending() !== null) return;\n    const serverId",
      "    if (busy() !== null) return;\n    const serverId",
    ],
    [
      "what it asks is not said",
      "<Note data-create-channel-asks>{createChannelCopy.asks()}</Note>",
      "<Note data-create-channel-asks />",
    ],
  ],
);

rule(
  "a creation without an answer is still being checked, not failed",
  channel,
  code,
  (text) => {
    const start = block(text, "async function createText() {");
    assert.ok(
      start.includes(
        "const waiting = owner.createWaiting(serverId) !== null; const text = waiting ? createChannelCopy.waiting() : createFailureCopy(error); if (!waiting) setFailure(text);",
      ),
    );
    // Closed meanwhile: still said
    assert.ok(
      start.includes(
        "if (!props.show && text !== null) showError(new Error(text));",
      ),
    );
    // Asked of the store, so it stands after a restart too
    assert.ok(
      text.includes(
        "const waiting = owner.createWaiting(props.server.id); const was = untrack(pending); setPending(waiting);",
      ),
    );
    assert.ok(text.includes("const end = createEnd(was, batch);"));
    const check = block(text, "async function check() {");
    assert.ok(check.includes("await owner.resume(props.server.id);"));
    assert.ok(!check.includes("createChannel("));
    const part = text.slice(
      text.indexOf("data-create-channel-waiting"),
      text.indexOf("data-create-channel-blocked"),
    );
    assert.ok(part.includes('when={busy() !== "check"}'));
    assert.ok(part.includes("fallback={<Note>{createChannelCopy.checking()}"));
    assert.ok(part.includes("onPress={() => void check()}"));
  },
  [
    [
      "it is put as a failure",
      "if (!waiting) setFailure(text);",
      "setFailure(text);",
    ],
    [
      "while it checks nothing is said",
      "fallback={<Note>{createChannelCopy.checking()}</Note>}",
      "fallback={null}",
    ],
    [
      "one from before a restart is forgotten",
      "    setPending(waiting);\n",
      "",
    ],
  ],
);

rule(
  "the end: only one that is there is called created, with what is left to do",
  channel,
  code,
  (text) => {
    // Shown for a created channel alone, and only then with that title
    assert.equal(times(text, "setMade("), 1, "one way to it");
    assert.equal(times(text, "landed("), 3, "definition and two calls");
    assert.ok(
      block(text, "async function landed(").includes(
        "setMade({ channelId, filed, ...approved });",
      ),
    );
    assert.ok(
      text.includes("await landed(await owner.createChannel(serverId, wanted));"),
    );
    assert.ok(text.includes('if (end === "created") void landed(was);'));
    assert.ok(
      text.includes(
        "title={ made() === null ? createChannelCopy.title() : createChannelCopy.madeTitle() }",
      ),
    );
    const start = text.indexOf("{(done) => (");
    assert.ok(start > 0);
    const view = text.slice(start, text.indexOf("</Show> </Dialog>", start));
    assert.ok(view.includes('data-create-channel-made role="status"'));
    assert.ok(view.includes("<Note>{madeNote(done().others)}</Note>"));
    assert.ok(
      view.includes(
        "<Show when={done().oneDevice}> <Note>{createChannelCopy.madeOneDevice()}</Note> </Show>",
      ),
    );
    // A way into the channel, from a press
    assert.ok(
      text.includes(
        "text: createChannelCopy.open(), onClick: () => { void openMade(done.channelId);",
      ),
    );
  },
  [
    [
      "one that was refused is called created",
      'if (end === "created") void landed(was);',
      "void landed(was);",
    ],
    [
      "nobody is told to keep Sloga open",
      "            <Note>{madeNote(done().others)}</Note>\n",
      "",
    ],
    [
      "that only this device manages it is not said",
      "<Show when={done().oneDevice}>",
      "<Show when={false}>",
    ],
  ],
);

rule(
  "a channel that isn't in the chosen category says so, open or closed",
  channel,
  code,
  (text) => {
    const file = block(text, "async function file(");
    assert.ok(file.includes('if (chosen === "default") return true;'));
    assert.ok(file.includes("return true; } catch { return false; }"));
    const landed = block(text, "async function landed(");
    assert.ok(
      landed.includes(
        "const filed = approved.others === null || (await file(channelId));",
      ),
    );
    assert.ok(
      text.includes(
        "<Show when={!done().filed}> <Failure>{createChannelCopy.notFiled()}</Failure> </Show>",
      ),
    );
    assert.ok(
      block(text, "async function createVoice() {").includes(
        "const filed = await file(channel.id); if (!props.show) tell(createdMessage(filed)); else if (!filed) showError(new Error(createChannelCopy.notFiled()));",
      ),
    );
  },
  [
    [
      "a refused move counts as done",
      "    } catch {\n      return false;\n    }\n  }\n\n  async function landed",
      "    } catch {\n      return true;\n    }\n  }\n\n  async function landed",
    ],
    [
      "the created view leaves it out",
      "<Show when={!done().filed}>",
      "<Show when={false}>",
    ],
    [
      "for a voice channel nothing is said",
      "      else if (!filed) showError(new Error(createChannelCopy.notFiled()));\n",
      "",
    ],
  ],
);

rule(
  "closed meanwhile, a success is told too, and not as an error",
  channel,
  code,
  (text) => {
    assert.ok(
      block(text, "async function landed(").includes(
        "if (!props.show) tell(createdMessage(filed, approved));",
      ),
    );
    // It stays until it is closed, by a button with a name
    assert.ok(
      block(text, "export function useLastingMessage() {").includes(
        "snackbar.show({ message, action: createChannelCopy.close(), closeOnAction: true, });",
      ),
    );
  },
  [
    [
      "a new text channel is not told",
      "    if (!props.show) tell(createdMessage(filed, approved));\n",
      "",
    ],
    [
      "it goes away by itself",
      "      action: createChannelCopy.close(),\n",
      "",
    ],
  ],
);

rule(
  "what stands in the way is said, and has a way on",
  channel,
  code,
  (text) => {
    assert.ok(
      text.includes(
        "<Note> {channelBlockCopy(why(), page.snapshot()?.messages)} </Note>",
      ),
    );
    assert.ok(
      text.includes("disabled={busy() !== null || textNever()}") &&
        text.includes(
          'textNever() ? channelBlockCopy(blockOf("text")!) : undefined',
        ),
    );
    assert.ok(text.includes("<Show when={canAskAgain(why())}>"));
    assert.ok(
      block(text, "function canAskAgain(").length > 0 &&
        text.includes(
          'return kind === "reading" || kind === "not_read" || kind === "not_ready";',
        ),
    );
    assert.ok(
      text.includes(
        'config: "server", context: props.server, page: "protected_server",',
      ),
    );
    assert.ok(text.includes("app, able: able(), e2eeOff: e2eeOff(),"));
    // Devices and members: each has waiting, failure and "Try again"
    for (const part of [
      "createChannelCopy.devicesLoading()",
      "createChannelCopy.devicesFailed()",
      "onPress={() => void loadDevices()}",
      "createChannelCopy.peopleLoading()",
      "createChannelCopy.peopleFailed()",
      "onPress={() => void loadMembers()}",
      "createChannelCopy.notManaging()",
    ]) {
      assert.ok(text.includes(part), part);
    }
  },
  [
    [
      "waiting for the server has no way on",
      'return kind === "reading" || kind === "not_read" || kind === "not_ready";',
      'return kind === "not_read" || kind === "not_ready";',
    ],
    [
      "a text channel can be picked where it can't work",
      "disabled={busy() !== null || textNever()}",
      "disabled={busy() !== null}",
    ],
  ],
);

rule(
  "the first channel, earlier messages, the name and a private one",
  channel,
  code,
  (text) => {
    assert.ok(
      text.includes("<Show when={known().length === 0 && !notFirst()}>"),
    );
    assert.ok(text.includes("{createChannelCopy.first()}"));
    assert.ok(text.includes("createSignal(true); const [onlyMe"));
    assert.ok(
      text.includes(
        "note={showEarlier() ? null : createChannelCopy.historyOff()}",
      ),
    );
    const nameSeen = text.indexOf("<Note>{createChannelCopy.nameSeen()}");
    const onlyMe = text.indexOf("label={createChannelCopy.onlyMe()}");
    assert.ok(nameSeen > 0 && nameSeen < onlyMe);
    assert.ok(
      text.includes("note={onlyMe() ? createChannelCopy.onlyMeNote() : null}"),
    );
    // Names of the server are names, not proof
    assert.ok(text.includes("{createChannelCopy.peopleNote()}"));
    assert.doesNotMatch(text, /verified|shield/i);
  },
  [
    [
      "earlier messages are hidden unless asked for",
      "const [showEarlier, setShowEarlier] = createSignal(true);",
      "const [showEarlier, setShowEarlier] = createSignal(false);",
    ],
    [
      "the backup is not mentioned",
      "note={showEarlier() ? null : createChannelCopy.historyOff()}",
      "note={null}",
    ],
    [
      "the name is not mentioned",
      "              <Note>{createChannelCopy.nameSeen()}</Note>\n",
      "",
    ],
  ],
);

rule(
  "Create server: off by default, and everything is said before the button",
  server,
  code,
  (text) => {
    assert.ok(text.includes("protectedServer: createFormControl(false),"));
    // Ticked and not to be had any more: nothing is made, and it is said
    assert.ok(
      text.includes(
        'const protectedStuck = () => protectedWanted() && protectedChoice() !== "offered";',
      ),
    );
    assert.ok(text.includes("creatingProtected() || protectedStuck() ||"));
    assert.ok(
      text.includes(
        '<Show when={protectedChoice() ?? (protectedWanted() && "not_ready")}>',
      ),
    );
    assert.ok(text.includes("staff: staff(),"));
    assert.ok(text.includes("offers: flag.servers?.sizes.length ?? 0,"));
    const create = block(text, "async function createProtected() {");
    assert.equal(times(text, "protected_mode"), 1);
    assert.ok(create.includes("protected_mode: true,"));
    // The ordinary request is what it was
    assert.ok(
      text.includes(
        "props.client.servers.createServer({ name: group.controls.name.value, });",
      ),
    );
    assert.ok(
      text.includes(
        "if (protectedStuck()) return; if (protectedWanted()) return createProtected();",
      ),
    );
    assert.ok(
      create.includes(
        "if (!props.show) { if (server.wireProtectedMode) { tell(`${createServerCopy.sizeWhy()} ${createServerCopy.sizeLater()}`); } else { showError(new Error(createServerCopy.ordinary())); } }",
      ),
    );
    assert.ok(
      text.includes("when={staffProtectShown() && !protectedWanted()}"),
    );
  },
  [
    [
      "ticked by default",
      "protectedServer: createFormControl(false),",
      "protectedServer: createFormControl(true),",
    ],
    [
      "ticked, and an ordinary server is made instead",
      "    if (protectedStuck()) return;\n    if (protectedWanted()) return",
      "    if (protectedWanted() && !protectedStuck()) return",
    ],
    [
      "closed meanwhile, nothing says that it has no size",
      "      if (!props.show) {\n        if (server.wire",
      "      if (false) {\n        if (server.wire",
    ],
  ],
);

rule(
  "the choice: final, the list, the apps and the facts",
  size,
  code,
  (text) => {
    const option = text.slice(
      text.indexOf("export function ProtectedServerOption("),
      text.indexOf("export function ProtectedServerSize("),
    );
    for (const part of [
      "? createServerCopy.final() : createServerCopy.blocked(blocked()!)",
      "disabled={props.disabled || (blocked() !== null && !props.checked)}",
      "<For each={createServerCopy.missing()}>",
      "{createServerCopy.apps()}",
      "<ProtectedServerFacts ownerStaff={true} />",
    ]) {
      assert.ok(option.includes(part), part);
    }
  },
  [
    [
      "the list of what is missing is gone",
      "<For each={createServerCopy.missing()}>",
      "<For each={[] as string[]}>",
    ],
    [
      "it can be ticked where it can't be made",
      "disabled={props.disabled || (blocked() !== null && !props.checked)}",
      "disabled={props.disabled}",
    ],
  ],
);

rule(
  "the size: from a press, and without one it is said what is missing",
  size,
  code,
  (text) => {
    assert.equal(times(text, "setProtectedGrant("), 1);
    assert.equal(times(text, "choose()"), 3, "definition, press, legend");
    const choose = block(text, "async function choose() {");
    assert.ok(choose.includes("if (wanted === null || setting()) return;"));
    assert.ok(
      choose.includes(
        "showError(new Error(`${text} ${createServerCopy.sizeLater()}`));",
      ),
    );
    // Closed meanwhile: the size that was set is told as well
    assert.ok(
      choose.includes(
        "setReady(true); if (!props.show) { tell(`${createServerCopy.readyTitle()}. ${createServerCopy.ready()}`); } } catch (error) {",
      ),
    );
    assert.ok(
      text.includes("const ordinary = () => !props.server.wireProtectedMode;"),
    );
    assert.ok(text.indexOf("if (ordinary()) return [open];") > 0);
    assert.ok(
      text.includes(
        '<Match when={ordinary()}> <Failure role="alert">{createServerCopy.ordinary()}</Failure>',
      ),
    );
    assert.ok(text.includes("<Note>{createServerCopy.sizeWhy()}</Note>"));
    assert.ok(text.includes("<Note>{createServerCopy.sizeLater()}</Note>"));
  },
  [
    [
      "closed meanwhile, a size that was set is not told",
      "      if (!props.show) {\n        tell(",
      "      if (false) {\n        tell(",
    ],
    [
      "an ordinary server passes for a Protected one",
      "const ordinary = () => !props.server.wireProtectedMode;",
      "const ordinary = () => false;",
    ],
    [
      "how to go on later is not said",
      "              <Note>{createServerCopy.sizeLater()}</Note>\n",
      "",
    ],
  ],
);

test("the known traps, and nothing of an error or an id in the log", () => {
  for (const source of [channel, size]) traps(code(source));
  for (const bad of [
    "const X = styled(Button, {})",
    '<div use:floating={{ tooltip: "x" }} />',
    "showError(error.message)",
    'console.error("[protected] failed", error)',
  ]) {
    assert.throws(() => traps(bad), assert.AssertionError);
  }
});
function traps(text: string) {
  assert.doesNotMatch(text, /styled\((?!")/);
  assert.doesNotMatch(text, /use:floating/);
  assert.doesNotMatch(text, /\b(e|err|error)\.message\b/);
  assert.doesNotMatch(text, /console\.\w+\([^)]*,/);
}
