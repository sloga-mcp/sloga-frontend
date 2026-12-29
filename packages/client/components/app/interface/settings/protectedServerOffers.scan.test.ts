// What a Protected server doesn't have is not offered there, and everywhere
// else it is as it was. Read from the files: Node can't load them (Solid,
// lingui, the UI kit). Run from packages/client:
//   node --conditions=browser --test \
//     components/app/interface/settings/protectedServerOffers.scan.test.ts
//
// Every rule also runs on known-bad copies of the file.
import assert from "node:assert/strict";

import { read, rule } from "./server/protected/controls.testing.ts";

/** The file without its comments, white space as one space. */
const code = (source: string): string =>
  source
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ");
const file = (name: string) => read(name, import.meta.url);
const times = (text: string, part: string) => text.split(part).length - 1;

/** `part` stands in `text`, once. */
function once(text: string, part: string): number {
  assert.equal(times(text, part), 1, part);
  return text.indexOf(part);
}

/** `anchor` stands inside the `<Show>` that `opening` starts. */
function inside(text: string, opening: string, anchor: string): void {
  const from = once(text, opening);
  let depth = 0;
  let end = -1;
  for (const tag of text.slice(from).matchAll(/<Show\b|<\/Show>/g)) {
    depth += tag[0] === "</Show>" ? -1 : 1;
    if (depth === 0) {
      end = from + tag.index;
      break;
    }
  }
  const at = once(text, anchor);
  assert.ok(at > from && at < end, `${anchor} inside ${opening}`);
}

const channelOverview = file("./channel/Overview.tsx");
const channelSettings = file("./ChannelSettings.tsx");
const serverSettings = file("./ServerSettings.tsx");
const serverOverview = file("./server/Overview.tsx");

rule(
  "a voice channel there: one line instead of the choice of encryption",
  channelOverview,
  code,
  (text) => {
    once(
      text,
      "const inProtectedServer = () => props.channel.server?.protectedMode === true;",
    );
    // The mode and the guests are one section
    once(
      text,
      "const canConfigureVoiceMode = () => !typeTogglesHidden() && !inProtectedServer() && props.channel.isVoice &&",
    );
    inside(
      text,
      "<Show when={canConfigureVoiceMode()}>",
      "showGuests={voiceModeFlagsNow().guests}",
    );
    once(
      text,
      "<Show when={inProtectedServer() && props.channel.isVoice}> <Text> <Trans>Calls here are always encrypted.</Trans> </Text> </Show>",
    );
    // No AFK channel and no announcement channel either
    once(
      text,
      "const canConfigureAfk = () => !typeTogglesHidden() && !inProtectedServer() && props.channel.isVoice &&",
    );
    inside(
      text,
      '<Show when={ !typeTogglesHidden() && !inProtectedServer() && props.channel.type === "TextChannel" && canManageChannel() } >',
      "<Trans>Make Announcement Channel</Trans>",
    );
  },
  [
    [
      "the choice is offered",
      "  const canConfigureVoiceMode = () =>\n    !typeTogglesHidden() &&\n    !inProtectedServer() &&\n",
      "  const canConfigureVoiceMode = () =>\n    !typeTogglesHidden() &&\n",
    ],
    [
      "it is hidden in every server",
      "props.channel.server?.protectedMode === true;",
      "props.channel.server?.protectedMode !== undefined;",
    ],
    [
      "the line stands in every voice channel",
      "<Show when={inProtectedServer() && props.channel.isVoice}>",
      "<Show when={props.channel.isVoice}>",
    ],
    [
      "it can be made the AFK channel",
      "  const canConfigureAfk = () =>\n    !typeTogglesHidden() &&\n    !inProtectedServer() &&\n",
      "  const canConfigureAfk = () =>\n    !typeTogglesHidden() &&\n",
    ],
    [
      "it can be made an announcement channel",
      '          !inProtectedServer() &&\n          props.channel.type === "TextChannel" &&\n',
      '          props.channel.type === "TextChannel" &&\n',
    ],
  ],
);

rule(
  "no webhooks for any channel there, and no funding of a single one",
  channelSettings,
  code,
  (text) => {
    once(
      text,
      'if (id?.startsWith("webhooks/")) { if (channel.server?.protectedMode) return null;',
    );
    once(
      text,
      'case "webhooks": if (channel.server?.protectedMode) return null; return client().isProtectedChannel(channel.id) ? null : ( <WebhooksList channel={channel} /> );',
    );
    once(
      text,
      'hidden: channel.type === "Forum" || client().isProtectedChannel(channel.id) || channel.server?.protectedMode || (!channel.havePermission("ManageWebhooks") && import.meta.env.DEV), id: "webhooks",',
    );
    const tank = once(text, "function protTankTabShown(");
    const refusal = once(
      text,
      "if (channel.server?.protectedMode) return false;",
    );
    assert.ok(tank < refusal);
    assert.ok(refusal < once(text, "client.protTanks.has(channel.id)"));
  },
  [
    [
      "a voice channel there has the page",
      "        if (channel.server?.protectedMode) return null;\n        return",
      "        return",
    ],
    [
      "they are in the list",
      "                channel.server?.protectedMode ||\n",
      "",
    ],
    [
      "one channel can be funded",
      "  if (channel.server?.protectedMode) return false;\n",
      "",
    ],
  ],
);

rule(
  "no bots there",
  serverSettings,
  code,
  (text) => {
    once(
      text,
      'hidden: !server.havePermission("ManageServer") || serverPageShown(server), title: <Trans>Apps</Trans>,',
    );
    once(
      text,
      'case "apps": return serverPageShown(server) ? null : <AppsList server={server} />;',
    );
  },
  [
    [
      "the entry is there",
      '!server.havePermission("ManageServer") || serverPageShown(server),',
      '!server.havePermission("ManageServer"),',
    ],
    [
      "the page is there",
      "return serverPageShown(server) ? null : ",
      "return ",
    ],
  ],
);

rule(
  "no join and leave messages, public listing or guests there",
  serverOverview,
  code,
  (text) => {
    once(
      text,
      "const inProtectedServer = () => props.server.protectedMode === true;",
    );
    for (const label of [
      "<Trans>System message channels</Trans>",
      "label={t`User Joined`}",
      "label={t`User Left`}",
      "label={t`User Kicked`}",
      "label={t`User Banned`}",
    ]) {
      inside(text, "<Show when={!inProtectedServer()}>", label);
    }
    inside(
      text,
      "<Show when={isOwner() && !inProtectedServer()}>",
      "<Trans>Request public listing</Trans>",
    );
    inside(
      text,
      "<Show when={isOwner() && !inProtectedServer() && guestsEnabled()}>",
      "<Trans>Allow guests</Trans>",
    );
    // What it does have stays outside
    const show = once(text, "<Show when={!inProtectedServer()}>");
    assert.ok(once(text, "label={t`Server Name`}") < show);
    assert.ok(once(text, "label={t`Voice region`}") > text.indexOf("</Show>"));
  },
  [
    [
      "guests",
      "isOwner() && !inProtectedServer() && guestsEnabled()",
      "isOwner() && guestsEnabled()",
    ],
    [
      "a public listing",
      "<Show when={isOwner() && !inProtectedServer()}>",
      "<Show when={isOwner()}>",
    ],
    [
      "join and leave messages",
      "<Show when={!inProtectedServer()}>",
      "<Show when={true}>",
    ],
    [
      "nowhere any more",
      "() => props.server.protectedMode === true;",
      "() => true;",
    ],
  ],
);

rule(
  "the menu of a channel: no funding of a single one there",
  file("../../menus/ChannelContextMenu.tsx"),
  code,
  (text) => {
    const refusal = once(
      text,
      "if (props.channel.server?.protectedMode) return false;",
    );
    assert.ok(once(text, "const protTankShown = () => {") < refusal);
    assert.ok(refusal < once(text, "parseProtFeature(advert).enabled ||"));
    once(text, "<Show when={protTankShown()}>");
  },
  [
    [
      "it is offered",
      "    if (props.channel.server?.protectedMode) return false;\n",
      "",
    ],
  ],
);

rule(
  "the menu of a server: no funding of single channels there",
  file("../../menus/ServerContextMenu.tsx"),
  code,
  (text) => {
    once(
      text,
      "const protEnabled = () => !props.server.protectedMode && parseProtFeature(",
    );
    once(text, "<Show when={protEnabled()}>");
  },
  [["it is offered", "    !props.server.protectedMode &&\n", ""]],
);

rule(
  "Add a bot: a Protected server is not in the list",
  file("../../../modal/modals/AddBot.tsx"),
  code,
  (text) =>
    void once(
      text,
      '...instance.servers .filter((server) => server.havePermission("ManageServer")) .filter((server) => !server.protectedMode)',
    ),
  [["it is", "        .filter((server) => !server.protectedMode)\n", ""]],
);

rule(
  "Follow: no channel of a Protected server as the target",
  file("../../../modal/modals/FollowChannel.tsx"),
  code,
  (text) =>
    void once(
      text,
      "!!channel.server && !channel.server.protectedMode && channel.havePermission(",
    ),
  [["it is in the list", "          !channel.server.protectedMode &&\n", ""]],
);

rule(
  "Forward: no channel of a Protected server as the target",
  file("../../../modal/modals/ForwardMessage.tsx"),
  code,
  (text) =>
    void once(
      text,
      'channel.havePermission("SendMessage") && !channel.server?.protectedMode && !isEncryptedDestination(channel),',
    ),
  [["it is in the list", "          !channel.server?.protectedMode &&\n", ""]],
);

rule(
  "events: no calendar in a Protected server, whatever the server answers",
  file("../../../../src/interface/ServerEvents.tsx"),
  code,
  (text) => {
    once(
      text,
      'const featureDisabled = createMemo( () => server()?.protectedMode === true || (events.error as { type?: string })?.type === "FeatureDisabled", );',
    );
    // The import, and the page with "Create Event"
    once(text, "<Show when={canManageServer() && !featureDisabled()}>");
    const off = once(text, "<Match when={featureDisabled()}>");
    const calendar = once(text, "<Match when={!featureDisabled()}>");
    assert.ok(off < calendar);
    assert.ok(calendar < once(text, "<Trans>Create Event</Trans>"));
  },
  [
    ["it has one", "      server()?.protectedMode === true ||\n", ""],
    [
      "legacy events can be imported",
      "canManageServer() && !featureDisabled()",
      "canManageServer()",
    ],
  ],
);

rule(
  "home: an event is not scheduled in a Protected server",
  file("../../../../src/interface/home/JumpBackIn.tsx"),
  code,
  (text) =>
    void once(
      text,
      "return c ? state.ordering.orderedServers(c).find((s) => !s.protectedMode) : undefined;",
    ),
  [["the first one, whatever it is", ".find((s) => !s.protectedMode)", "[0]"]],
);
