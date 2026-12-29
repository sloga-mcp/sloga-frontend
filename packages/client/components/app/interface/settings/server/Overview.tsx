import { createFormControl, createFormGroup } from "solid-forms";
import {
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createSignal,
  on,
} from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import type { API } from "stoat.js";

import { useClient } from "@revolt/client";
import { CONFIGURATION } from "@revolt/common";
import { useError } from "@revolt/i18n";
import {
  CategoryButton,
  Checkbox,
  CircularProgress,
  Column,
  FloatingSelect,
  Form2,
  MenuItem,
  Row,
  Text,
} from "@revolt/ui";

import { useModals } from "@revolt/modal";

import {
  GUEST_VOICE_NONE,
  allowGuestsPayload,
  guestVoiceChannelOptions,
  guestVoiceChannelPayload,
} from "../../../../../src/lib/guestServerSettings";
import { advertisedVoiceNodes } from "../../../../rtc/voiceNode";
import { ServerSettingsProps } from "../ServerSettings";

/** Sentinel select value for "no region" — the field is REMOVED, not set. */
const VOICE_REGION_AUTO = "auto";

/**
 * Server overview
 */
export default function ServerOverview(props: ServerSettingsProps) {
  const { t } = useLingui();
  const err = useError();
  const client = useClient();
  const { showError } = useModals();

  /**
   * Listing a community publicly is an owner-level decision — the section
   * below only renders for the server owner. Listing itself (`discoverable`)
   * is flipped by platform admins; owners request/withdraw and can delist.
   */
  const isOwner = () => props.server.ownerId === client().user?.id;

  /**
   * A Protected server has no join and leave messages, no public listing and
   * no guests: the server refuses them, so none of them is offered.
   */
  const inProtectedServer = () => props.server.protectedMode === true;

  const discoveryStatus = () =>
    props.server.discoverable
      ? "listed"
      : props.server.discoveryRequested
        ? "pending"
        : "unlisted";

  function setDiscoveryRequested(requested: boolean) {
    props.server
      .edit({
        discovery_requested: requested,
      } as never)
      .catch(showError);
  }

  function delist() {
    props.server
      .edit({ discoverable: false } as never)
      .catch(showError);
  }

  /**
   * Guest access is an owner decision, like discovery. The block is also
   * hidden unless the root config says the feature is on. The published
   * config type predates the field, so it is read through a cast.
   */
  const guestsEnabled = () =>
    (
      client().configuration?.features as
        | { guests?: { enabled?: unknown } }
        | undefined
    )?.guests?.enabled === true;

  // Only channels the backend takes: Open with guests allowed, not mature,
  // protected or the AFK channel. The stored one stays listed so the picker
  // can still show it.
  const guestVoiceChannels = () =>
    guestVoiceChannelOptions(props.server.channels, props.server.id, {
      afkChannelId: props.server.afkChannelId,
      current: guestVoiceChoice(),
    });

  // One guest save at a time. The switch row is not marked disabled while
  // it runs: a disabled row stops cancelling the click, and the checkbox
  // would then flip by itself and no longer show the server's value.
  const [guestSaving, setGuestSaving] = createSignal(false);

  // True after the server accepted a clear. The reply to a clear does not
  // carry the removed field, so the cached id stays until the update event.
  const [guestVoiceCleared, setGuestVoiceCleared] = createSignal(false);

  createEffect(
    on(
      () => props.server.guestVoiceChannelId,
      () => setGuestVoiceCleared(false),
      { defer: true },
    ),
  );

  // Read from the server object, never from the last pick, so a refused
  // save shows the server's value again.
  const guestVoiceChoice = () =>
    guestVoiceCleared()
      ? GUEST_VOICE_NONE
      : (props.server.guestVoiceChannelId ?? GUEST_VOICE_NONE);

  function setAllowGuests(on: boolean) {
    if (guestSaving()) return;

    setGuestSaving(true);
    props.server
      .edit(allowGuestsPayload(on))
      .catch(showError)
      .finally(() => setGuestSaving(false));
  }

  function setGuestVoiceChannel(choice: string | undefined) {
    // An empty value would read as a clear, so it is dropped here
    if (!choice || guestSaving() || choice === guestVoiceChoice()) return;

    // The server this save is for, kept for the check after the reply
    const server = props.server;
    const changes = guestVoiceChannelPayload(choice);
    const clearing = "remove" in changes;

    setGuestSaving(true);
    server
      .edit(changes)
      .then(() => {
        if (clearing) {
          setGuestVoiceCleared(true);
        } else if (server.guestVoiceChannelId === choice) {
          setGuestVoiceCleared(false);
        } else {
          // The server answered OK but did not keep the channel
          throw new Error(t`The guest voice channel could not be saved.`);
        }
      })
      .catch((error) =>
        showError(
          // The channel stopped taking guests after the list was drawn
          (error as { type?: unknown } | null)?.type === "InvalidProperty"
            ? new Error(
                t`Guests can't join calls in that channel. Pick a voice channel set to Open that allows guests.`,
              )
            : error,
        ),
      )
      .finally(() => setGuestSaving(false));
  }

  /* eslint-disable solid/reactivity */
  const editGroup = createFormGroup({
    name: createFormControl(props.server.name),
    description: createFormControl(props.server.description || ""),
    icon: createFormControl<string | File[] | null>(
      props.server.animatedIconURL,
    ),
    banner: createFormControl<string | File[] | null>(props.server.bannerURL),
    sys_user_joined: createFormControl(
      props.server.systemMessages?.user_joined ?? "none",
    ),
    sys_user_left: createFormControl(
      props.server.systemMessages?.user_left ?? "none",
    ),
    sys_user_kicked: createFormControl(
      props.server.systemMessages?.user_kicked ?? "none",
    ),
    sys_user_banned: createFormControl(
      props.server.systemMessages?.user_banned ?? "none",
    ),
    voice_region: createFormControl(
      props.server.voiceRegion ?? VOICE_REGION_AUTO,
    ),
  });

  /**
   * Voice nodes the API advertises, with human labels. Unknown node names
   * fall back to the raw name so a newly added node is still selectable
   * before this list learns about it.
   */
  const voiceRegionLabels: Record<string, string> = {
    worldwide: t`US East`,
    brazil: t`South America (São Paulo)`,
    singapore: t`Asia (Singapore)`,
  };
  const voiceRegions = () =>
    advertisedVoiceNodes(client()).map((node) => ({
      value: node.name,
      label: voiceRegionLabels[node.name] ?? node.name,
    }));

  const channels = () =>
    props.server.channels.map((channel) => ({
      item: channel,
      value: channel.id,
    }));
  /* eslint-enable solid/reactivity */

  // update fields (if they are not dirty) ourselves:
  createEffect(
    on(
      () => props.server.name,
      (name) =>
        !editGroup.controls.name.isDirty &&
        editGroup.controls.name.setValue(name),
      { defer: true },
    ),
  );

  createEffect(
    on(
      () => props.server.description,
      (description) =>
        description &&
        !editGroup.controls.description.isDirty &&
        editGroup.controls.description.setValue(description),
      { defer: true },
    ),
  );

  createEffect(
    on(
      () => props.server.animatedIconURL,
      (icon) =>
        !editGroup.controls.icon.isDirty &&
        editGroup.controls.icon.setValue(icon ?? null),
      { defer: true },
    ),
  );

  createEffect(
    on(
      () => props.server.bannerURL,
      (banner) =>
        !editGroup.controls.banner.isDirty &&
        editGroup.controls.banner.setValue(banner ?? null),
      { defer: true },
    ),
  );

  function onReset() {
    editGroup.controls.name.setValue(props.server.name);
    editGroup.controls.description.setValue(props.server.description || "");
    editGroup.controls.icon.setValue(props.server.animatedIconURL ?? null);
    editGroup.controls.banner.setValue(props.server.bannerURL ?? null);
    editGroup.controls.sys_user_joined.setValue(
      props.server.systemMessages?.user_joined ?? "none",
    );
    editGroup.controls.sys_user_left.setValue(
      props.server.systemMessages?.user_left ?? "none",
    );
    editGroup.controls.sys_user_kicked.setValue(
      props.server.systemMessages?.user_kicked ?? "none",
    );
    editGroup.controls.sys_user_banned.setValue(
      props.server.systemMessages?.user_banned ?? "none",
    );
    editGroup.controls.voice_region.setValue(
      props.server.voiceRegion ?? VOICE_REGION_AUTO,
    );
  }

  async function onSubmit() {
    const changes: API.DataEditServer = {
      remove: [],
      system_messages: {
        // empty object => remove every system_message channel
        ...(props.server.systemMessages ?? {}),
      },
    };

    if (editGroup.controls.name.isDirty) {
      changes.name = editGroup.controls.name.value.trim();
    }

    if (editGroup.controls.description.isDirty) {
      const description = editGroup.controls.description.value.trim();

      if (description) {
        changes.description = description;
      } else {
        changes.remove!.push("Description");
      }
    }

    if (editGroup.controls.icon.isDirty) {
      if (!editGroup.controls.icon.value) {
        changes.remove!.push("Icon");
      } else if (Array.isArray(editGroup.controls.icon.value)) {
        changes.icon = await client().uploadFile(
          "icons",
          editGroup.controls.icon.value[0],
          CONFIGURATION.DEFAULT_MEDIA_URL,
        );
      }
    }

    if (editGroup.controls.banner.isDirty) {
      if (!editGroup.controls.banner.value) {
        changes.remove!.push("Banner");
      } else if (Array.isArray(editGroup.controls.banner.value)) {
        changes.banner = await client().uploadFile(
          "banners",
          editGroup.controls.banner.value[0],
          CONFIGURATION.DEFAULT_MEDIA_URL,
        );
      }
    }

    if (editGroup.controls.sys_user_joined.isDirty) {
      if (
        editGroup.controls.sys_user_joined.value == "none" &&
        changes.system_messages?.user_joined
      ) {
        delete changes.system_messages.user_joined;
      } else {
        changes.system_messages!.user_joined =
          editGroup.controls.sys_user_joined.value;
      }
    }

    if (editGroup.controls.sys_user_left.isDirty) {
      if (
        editGroup.controls.sys_user_left.value == "none" &&
        changes.system_messages?.user_left
      ) {
        delete changes.system_messages.user_left;
      } else {
        changes.system_messages!.user_left =
          editGroup.controls.sys_user_left.value;
      }
    }

    if (editGroup.controls.sys_user_kicked.isDirty) {
      if (
        editGroup.controls.sys_user_kicked.value == "none" &&
        changes.system_messages?.user_kicked
      ) {
        delete changes.system_messages.user_kicked;
      } else {
        changes.system_messages!.user_kicked =
          editGroup.controls.sys_user_kicked.value;
      }
    }

    if (editGroup.controls.sys_user_banned.isDirty) {
      if (
        editGroup.controls.sys_user_banned.value == "none" &&
        changes.system_messages?.user_banned
      ) {
        delete changes.system_messages.user_banned;
      } else {
        changes.system_messages!.user_banned =
          editGroup.controls.sys_user_banned.value;
      }
    }

    if (editGroup.controls.voice_region.isDirty) {
      const region = editGroup.controls.voice_region.value;
      if (region === VOICE_REGION_AUTO) {
        // stoat-api's generated FieldsServer predates the field
        changes.remove!.push("VoiceRegion" as never);
      } else {
        (changes as { voice_region?: string }).voice_region = region;
      }
    }

    await props.server.edit(changes);
  }

  const submit = Form2.useSubmitHandler(editGroup, onSubmit, onReset);

  return (
    <Column gap="xl">
      <form onSubmit={submit}>
        <Column>
          <Form2.FileInput
            control={editGroup.controls.icon}
            accept="image/*"
            label={t`Server Icon`}
            imageJustify={false}
          />
          <Form2.FileInput
            control={editGroup.controls.banner}
            accept="image/*"
            label={t`Server Banner`}
            imageAspect="232/100"
            imageRounded={false}
            imageJustify={false}
          />
          <Form2.TextField
            minlength={1}
            maxlength={32}
            counter
            name="name"
            control={editGroup.controls.name}
            label={t`Server Name`}
          />
          <Form2.TextField
            autosize
            min-rows={2}
            maxlength={1024}
            counter
            name="description"
            control={editGroup.controls.description}
            label={t`Server Description`}
            placeholder={t`This server is about...`}
          />
          <Show when={!inProtectedServer()}>
            <Text class="title" size="small">
              <Trans>System message channels</Trans>
            </Text>
            <Column>
              <Form2.Select
                label={t`User Joined`}
                control={editGroup.controls.sys_user_joined}
              >
                <MenuItem value="none">
                  <Trans>Disabled</Trans>
                </MenuItem>
                <For each={channels()}>
                  {(element) => (
                    <MenuItem value={element.value}>
                      {element.item.name}
                    </MenuItem>
                  )}
                </For>
              </Form2.Select>
            </Column>
            <Column>
              <Form2.Select
                label={t`User Left`}
                control={editGroup.controls.sys_user_left}
              >
                <MenuItem value="none">
                  <Trans>Disabled</Trans>
                </MenuItem>
                <For each={channels()}>
                  {(element) => (
                    <MenuItem value={element.value}>
                      {element.item.name}
                    </MenuItem>
                  )}
                </For>
              </Form2.Select>
            </Column>
            <Column>
              <Form2.Select
                label={t`User Kicked`}
                control={editGroup.controls.sys_user_kicked}
              >
                <MenuItem value="none">
                  <Trans>Disabled</Trans>
                </MenuItem>
                <For each={channels()}>
                  {(element) => (
                    <MenuItem value={element.value}>
                      {element.item.name}
                    </MenuItem>
                  )}
                </For>
              </Form2.Select>
            </Column>
            <Column>
              <Form2.Select
                label={t`User Banned`}
                control={editGroup.controls.sys_user_banned}
              >
                <MenuItem value="none">
                  <Trans>Disabled</Trans>
                </MenuItem>
                <For each={channels()}>
                  {(element) => (
                    <MenuItem value={element.value}>
                      {element.item.name}
                    </MenuItem>
                  )}
                </For>
              </Form2.Select>
            </Column>
          </Show>
          <Text class="title" size="small">
            <Trans>Voice</Trans>
          </Text>
          <Column>
            <Form2.Select
              label={t`Voice region`}
              control={editGroup.controls.voice_region}
            >
              <MenuItem value={VOICE_REGION_AUTO}>
                <Trans>Auto (lowest latency)</Trans>
              </MenuItem>
              <For each={voiceRegions()}>
                {(region) => (
                  <MenuItem value={region.value}>{region.label}</MenuItem>
                )}
              </For>
            </Form2.Select>
            <Text class="label">
              <Trans>
                Where new calls in this server are hosted. Auto picks the
                closest node for whoever starts the call; a fixed region is
                better when most members are in one place. Calls already in
                progress keep their region.
              </Trans>
            </Text>
          </Column>
          <Row>
            <Form2.Reset group={editGroup} onReset={onReset} />
            <Form2.Submit group={editGroup} requireDirty>
              <Trans>Save</Trans>
            </Form2.Submit>
            {/* A refused save (e.g. an icon or banner autumn rejects) lands
                in the group's errors; without rendering them the Save button
                just appears to do nothing. */}
            <Switch>
              <Match when={editGroup.errors?.error}>
                {err(editGroup.errors!.error)}
              </Match>
              <Match when={editGroup.isPending}>
                <CircularProgress />
              </Match>
            </Switch>
          </Row>
        </Column>
      </form>
      <Show when={isOwner() && !inProtectedServer()}>
        <Column>
          <Text class="title" size="small">
            <Trans>Public discovery</Trans>
          </Text>
          <Text class="label">
            <Show when={discoveryStatus() === "listed"}>
              <Trans>
                This server is listed in the public directory on the Sloga
                website.
              </Trans>
            </Show>
            <Show when={discoveryStatus() === "pending"}>
              <Trans>
                Listing requested — waiting for approval by the Sloga team.
              </Trans>
            </Show>
            <Show when={discoveryStatus() === "unlisted"}>
              <Trans>
                This server is not publicly listed. Request a listing to
                appear in the public directory once approved by the Sloga
                team.
              </Trans>
            </Show>
          </Text>
          <CategoryButton.Group>
            <Show
              when={discoveryStatus() !== "listed"}
              fallback={
                <CategoryButton
                  description={t`Immediately remove this server from the public directory`}
                  onClick={delist}
                >
                  <Trans>Remove from public directory</Trans>
                </CategoryButton>
              }
            >
              <CategoryButton
                action={<Checkbox checked={props.server.discoveryRequested} />}
                description={t`Ask for this server to be shown in the public directory. Its name, icon, description and member count become publicly visible once approved.`}
                onClick={() =>
                  setDiscoveryRequested(!props.server.discoveryRequested)
                }
              >
                <Trans>Request public listing</Trans>
              </CategoryButton>
            </Show>
          </CategoryButton.Group>
        </Column>
      </Show>
      <Show when={isOwner() && !inProtectedServer() && guestsEnabled()}>
        <Column>
          <CategoryButton.Group>
            <CategoryButton
              action={<Checkbox checked={props.server.allowGuests} />}
              description={t`Anyone with an invite link can join from a browser without an account. Guests are temporary: they see the channels a new member sees, except mature and protected ones, and can chat there. They can only join voice channels set to allow guests. They are removed after 7 days or when they leave, and can't DM, add friends or upload files.`}
              onClick={() => setAllowGuests(!props.server.allowGuests)}
            >
              <Trans>Allow guests</Trans>
            </CategoryButton>
          </CategoryButton.Group>
          <Show when={props.server.allowGuests && !guestVoiceChannels().length}>
            <Text class="label">
              <Trans>
                No voice channel allows guests yet, so guests can only chat.
              </Trans>
            </Text>
          </Show>
          <Show
            when={props.server.allowGuests && guestVoiceChannels().length > 0}
          >
            <FloatingSelect
              label={t`Guest voice channel`}
              value={guestVoiceChoice()}
              disabled={guestSaving()}
              onChange={(event) =>
                setGuestVoiceChannel(event.currentTarget.value)
              }
            >
              <MenuItem value={GUEST_VOICE_NONE}>
                <Trans>Don't auto-join voice</Trans>
              </MenuItem>
              <For each={guestVoiceChannels()}>
                {(channel) => (
                  <MenuItem value={channel.id}>{channel.name}</MenuItem>
                )}
              </For>
            </FloatingSelect>
            <Text class="label">
              <Trans>
                Guests who join with an invite land in this voice channel.
                Encrypted calls can't take guests.
              </Trans>
            </Text>
          </Show>
        </Column>
      </Show>
    </Column>
  );
}
