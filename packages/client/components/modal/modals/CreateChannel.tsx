import { For, Show, createMemo, createSignal } from "solid-js";

import { createFormControl, createFormGroup } from "solid-forms";

import { Trans, useLingui } from "@lingui-solid/solid/macro";
import type { Channel } from "stoat.js";

import { useClient } from "@revolt/client";
import type { E2EEBridge } from "@revolt/client/e2ee";
import { noticeCopy } from "@revolt/client/protectedCopy";
import { staffCopy } from "@revolt/client/protectedStaffCopy";
import {
  createFlowProtectOpts,
  protectAsStaffOwner,
  staffProtectAllowed,
  staffProtectDeps,
} from "@revolt/client/protectedStaffGrant";
import { staffApiOf } from "@revolt/client/protectedStaffTransport";
import {
  protectedUiOf,
  structuralShellOf,
  tauriE2eeOffOf,
} from "@revolt/client/useProtectedChannel";
import { voiceModeFlagsNow } from "@revolt/client/voiceModeFlags";
import { useNavigate } from "@revolt/routing";
import {
  Column,
  Dialog,
  DialogProps,
  Form2,
  MenuItem,
  Radio2,
  Text,
} from "@revolt/ui";
import { VoiceModeFields } from "@revolt/ui/components/features/voice/VoiceModeFields";

import {
  afkCreateChannelFields,
  afkTimeoutChoice,
  parseAfkTimeoutChoice,
} from "../../../src/lib/afkChannelSettings";
import {
  type VoiceModeSettings,
  encryptedOnlyAllowed,
  voiceModeCreateFields,
} from "../../../src/lib/voiceChannelMode";

import { useModals } from "..";
import { Modals } from "../types";

import { CreateProtectedChannel } from "./CreateProtectedChannel";

/**
 * Modal to create a new server channel. A Protected server has its own,
 * also when the app learns that it is one while this is open.
 */
export function CreateChannelModal(
  props: DialogProps & Modals & { type: "create_channel" },
) {
  return (
    <Show
      when={props.server.protectedMode}
      fallback={<CreateOrdinaryChannel {...props} />}
    >
      <CreateProtectedChannel {...props} />
    </Show>
  );
}

function CreateOrdinaryChannel(
  props: DialogProps & Modals & { type: "create_channel" },
) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const { showError } = useModals();
  const client = useClient();

  const group = createFormGroup({
    name: createFormControl("", { required: true }),
    type: createFormControl("Text"),
    announcement: createFormControl(false),
    // Staff-owner plan D9: protect the new Text channel right after it is
    // created (staff owner only; never an announcement channel).
    staffProtect: createFormControl(false),
    afk: createFormControl(false),
    // Seeded from the server's current idle timeout, not from a constant.
    // Designating a channel without naming a timeout makes the backend KEEP
    // the timeout the server already had — which may have been chosen for a
    // different channel by somebody else. Seeding the select from it, and
    // sending the seeded value back, is what stops that adoption being
    // invisible. A server with no timeout seeds "never" — the same helper
    // channel settings use — never a five-minute default nobody chose.
    afkTimeout: createFormControl(
      String(afkTimeoutChoice(props.server.afkTimeout)),
    ),
    category: createFormControl(props.categoryId ?? "default"),
  });

  /**
   * Call encryption mode and "Guests can join" for a new voice channel.
   * Signals, not part of `group`: the mode is one of three fixed strings and
   * the two depend on each other. A new channel starts on the defaults,
   * which add nothing to the request.
   */
  const [voiceMode, setVoiceMode] = createSignal<VoiceModeSettings>({
    mode: "Automatic",
    allowGuests: false,
  });

  /**
   * An AFK channel can't be Encrypted only. The dialog says so beside the
   * choice and refuses to create it, the same way channel settings refuse
   * to save it.
   */
  const afkTicked = () =>
    group.controls.type.value === "Voice" && group.controls.afk.value;
  const voiceModeRefused = () =>
    group.controls.type.value === "Voice" &&
    voiceModeFlagsNow().mode &&
    voiceMode().mode === "EncryptedOnly" &&
    !encryptedOnlyAllowed({ isAfk: afkTicked() });

  /**
   * Real categories on the server ("default" is the synthetic uncategorised
   * bucket, offered as the "No category" option instead)
   */
  /**
   * Whether to offer the AFK option at all.
   *
   * 🔴 ManageServer, not the ManageChannel that got you into this modal. The
   * AFK designation is a server field and the create route demands BOTH bits;
   * offering the tickbox to someone holding only ManageChannel would turn the
   * whole channel creation into a 403, not just the AFK half of it.
   */
  const canDesignateAfk = () => props.server.havePermission("ManageServer");

  /**
   * Staff-owner plan D11: the "Protected channel (staff)" toggle is shown to
   * the server's owner when that account is staff, the flag is on and this
   * device runs the protected text plane. A shell that would run it once
   * E2EE is on shows the enable-E2EE notice instead. The server decides the
   * rest (it refuses a staff account that did not create the server).
   */
  const protectedUi = () => protectedUiOf(client()?.e2ee);
  const staffOwner = () =>
    client()?.user?.privileged === true &&
    !!client()?.user?.id &&
    props.server.ownerId === client()?.user?.id;
  const staffProtectShown = () => {
    const ui = protectedUi();
    return staffProtectAllowed({
      isOwner: staffOwner(),
      privileged: client()?.user?.privileged === true,
      platformOpen: ui?.protectedTextCapable() === true,
      flagOn: ui?.protectedFlag().enabled === true,
    });
  };
  const staffNeedsE2ee = () => {
    const ui = protectedUi();
    const bridge = client()?.e2ee as E2EEBridge | undefined;
    return (
      staffOwner() &&
      ui !== null &&
      ui.protectedFlag().enabled === true &&
      // The settings page's rule: a structural shell whose E2EE is off or
      // unpublished, not any other reason the plane is closed
      tauriE2eeOffOf({
        tauri: structuralShellOf(ui),
        bridgePresent: !!bridge,
        capable: ui.protectedTextCapable() === true,
        status: bridge?.status.get("state"),
      })
    );
  };
  /** Whether this create also protects the new channel. */
  const staffProtectWanted = () =>
    staffProtectShown() &&
    group.controls.type.value === "Text" &&
    !group.controls.announcement.value &&
    group.controls.staffProtect.value;

  /** The created channel while the protect is running or did not go through. */
  const [created, setCreated] = createSignal<Channel | null>(null);
  const [protecting, setProtecting] = createSignal(false);
  /** D9: the channel exists but is not protected; never a silent state. */
  const [notProtected, setNotProtected] = createSignal(false);

  /**
   * Go to the new channel and close. Escape closes the dialog even while
   * the protect runs (the modal stack pops it): once closed, nothing
   * navigates, the user has moved on.
   */
  function finish(channel: Channel) {
    if (!props.show) return;
    if (props.cb) {
      props.cb(channel);
    } else {
      navigate(`/server/${props.server.id}/channel/${channel.id}`);
    }
    props.onClose();
  }

  /**
   * D9: grant, then protect the new channel with the owner alone. With the
   * server's history setting on, a message somebody sent in the seconds
   * between stays as a visible earlier message; with it off the protect is
   * refused. Either way a failure leaves the channel unprotected and says so.
   */
  async function protectCreated(channel: Channel): Promise<boolean> {
    const ui = protectedUi();
    if (!ui) return false;
    try {
      const done = await protectAsStaffOwner(
        staffProtectDeps(staffApiOf(client()), ui),
        channel.id,
        [],
        createFlowProtectOpts(ui.protectedFlag().historySetting),
      );
      return done.ok;
    } catch {
      // ids only
      console.error("[protected] staff create protect failed", {
        channelId: channel.id,
      });
      return false;
    }
  }

  const categories = createMemo(() =>
    props.server.orderedChannels.filter(
      (category) => category.id !== "default",
    ),
  );

  /**
   * The primary action (button and Enter): once a channel was created and
   * its protect did not go through, Continue goes there; otherwise one
   * create at a time (a double click or Enter during the request would
   * create a second channel and run a second protect).
   */
  let submitting = false;
  async function onPrimary() {
    const done = created();
    if (done !== null) {
      if (!protecting()) finish(done);
      return;
    }
    if (submitting) return;
    submitting = true;
    try {
      await onSubmit();
    } finally {
      submitting = false;
    }
  }

  async function onSubmit() {
    // The Create button is disabled for this; Enter in the name field is not.
    if (voiceModeRefused()) return;
    const protectAfter = staffProtectWanted();

    try {
      // 🔴 Parsed, never `Number(...)`: "never" is NaN as a number and would
      // be sent as the five-minute fallback. The select cannot hold anything
      // the parser refuses, so `undefined` is refused here rather than
      // guessed.
      const afkTimeout = parseAfkTimeoutChoice(group.controls.afkTimeout.value);
      if (afkTimeout === undefined) {
        throw new Error("Unrecognized AFK timeout selection");
      }

      const channel = await props.server.createChannel({
        // "Forum" is an additive server channel type the typed client
        // predates; the route passes it through verbatim.
        type: group.controls.type.value as "Text" | "Voice",
        name: group.controls.name.value,
        // `announcement` is additive (stoat-api predates it) and only
        // meaningful on text channels — pass it through verbatim.
        ...(group.controls.type.value === "Text" &&
        group.controls.announcement.value
          ? { announcement: true }
          : {}),
        // `afk` / `afk_timeout` are additive too, and only meaningful on a
        // voice channel. The mapper drops them on every other type, because
        // the route rejects `afk: true` outright rather than ignoring it —
        // ticking the box and then switching the radio back to Text would
        // otherwise be a 400. "Never" travels as `afk_timeout_never: true`,
        // which the typed client also predates; the `as never` below covers
        // it like the rest.
        ...afkCreateChannelFields({
          channelType: group.controls.type.value,
          afk: group.controls.afk.value,
          timeout: afkTimeout,
        }),
        // The encryption mode and the guest toggle, voice channels only and
        // only when the server offers the setting. The mapper adds nothing
        // for the defaults, so an ordinary create is the request it always
        // was.
        ...voiceModeCreateFields({
          channelType: group.controls.type.value,
          flags: voiceModeFlagsNow(),
          mode: voiceMode().mode,
          allowGuests: voiceMode().allowGuests,
          afk: afkTicked(),
        }),
      } as never);

      // File the channel into the chosen category; without this edit it
      // stays in the uncategorised block. The new id is filtered out of
      // every category first so a racing ChannelCreate event cannot
      // duplicate it; if the category was deleted meanwhile, the channel
      // simply stays uncategorised.
      const categoryId = group.controls.category.value;
      if (categoryId !== "default") {
        await props.server.edit({
          categories: props.server.orderedChannels.map((category) => ({
            ...category,
            channels: category.channels
              .map((entry) => entry.id)
              .filter((id) => id !== channel.id)
              .concat(category.id === categoryId ? [channel.id] : []),
          })),
        });
      }

      if (protectAfter) {
        setCreated(channel);
        setProtecting(true);
        const ok = await protectCreated(channel);
        setProtecting(false);
        if (!ok) {
          setNotProtected(true);
          // Closed meanwhile (Escape): still never a silent partial state
          if (!props.show)
            showError(new Error(staffCopy.channelNotProtected()));
          return;
        }
      }

      finish(channel);
    } catch (error) {
      showError(error);
    }
  }

  const submit = Form2.useSubmitHandler(group, onPrimary);

  return (
    <Dialog
      show={props.show}
      onClose={() => {
        // A scrim click does not drop a protect half way
        if (!protecting()) props.onClose();
      }}
      title={<Trans>Create channel</Trans>}
      actions={[
        { text: <Trans>Close</Trans> },
        {
          text:
            created() === null ? (
              <Trans>Create</Trans>
            ) : (
              <Trans>Continue</Trans>
            ),
          onClick: () => {
            void onPrimary();
            return false;
          },
          isDisabled: !Form2.canSubmit(group) || voiceModeRefused(),
        },
      ]}
      isDisabled={group.isPending || protecting()}
    >
      <form onSubmit={submit}>
        <Column>
          <Form2.TextField
            minlength={1}
            maxlength={32}
            counter
            name="name"
            control={group.controls.name}
            label={t`Channel Name`}
          />

          <Form2.Radio control={group.controls.type}>
            <Radio2.Option value="Text">
              <Trans>Text Channel</Trans>
            </Radio2.Option>
            <Radio2.Option value="Voice">
              <Trans>Voice Channel</Trans>
            </Radio2.Option>
            <Radio2.Option value="Forum">
              <Trans>Forum Channel</Trans>
            </Radio2.Option>
          </Form2.Radio>

          <Show when={group.controls.type.value === "Text"}>
            <Form2.Checkbox
              name="announcement"
              control={group.controls.announcement}
            >
              <Trans>Announcement channel</Trans>
            </Form2.Checkbox>
          </Show>

          <Show
            when={
              group.controls.type.value === "Text" &&
              !group.controls.announcement.value
            }
          >
            <Show when={staffProtectShown()}>
              <Form2.Checkbox
                name="staffProtect"
                control={group.controls.staffProtect}
              >
                {staffCopy.createChannelToggle()}
              </Form2.Checkbox>
              <Show when={group.controls.staffProtect.value}>
                <Text>{staffCopy.createChannelHint()}</Text>
              </Show>
            </Show>
            <Show when={staffNeedsE2ee()}>
              <Text>{noticeCopy("enable_e2ee")}</Text>
            </Show>
          </Show>

          <Show when={protecting()}>
            <Text>{staffCopy.protectingNew()}</Text>
          </Show>
          <Show when={notProtected()}>
            <Text>{staffCopy.channelNotProtected()}</Text>
          </Show>

          <Show
            when={group.controls.type.value === "Voice" && canDesignateAfk()}
          >
            <Form2.Checkbox name="afk" control={group.controls.afk}>
              <Trans>AFK channel</Trans>
            </Form2.Checkbox>

            <Show when={group.controls.afk.value}>
              <Text>
                <Trans>
                  Nobody can speak, share video or share their screen in the AFK
                  channel. A server has one AFK channel, so choosing this one
                  replaces any previous choice.
                </Trans>
              </Text>

              {/* AFK_TIMEOUT_PRESETS contract: the five numeric options are
                  pinned to AFK_TIMEOUT_PRESETS by
                  src/lib/afkChannelSettings.test.ts, which fails if they
                  drift, and the one "never" option is pinned to
                  AFK_TIMEOUT_NEVER by the same file. Written out rather than
                  generated from the list because each needs its own lingui
                  message, and because the slowmode select in channel settings
                  — the select this copies — is written the same way. The
                  value shown is the timeout this server already has ("never"
                  when it has none), so a timeout inherited from an earlier AFK
                  channel is visible before it is adopted. */}
              <Form2.Select
                label={t`Move idle members here after`}
                control={group.controls.afkTimeout}
              >
                <MenuItem value="never">
                  <Trans>Never</Trans>
                </MenuItem>
                <MenuItem value="60">
                  <Trans>1 minute</Trans>
                </MenuItem>
                <MenuItem value="300">
                  <Trans>5 minutes</Trans>
                </MenuItem>
                <MenuItem value="900">
                  <Trans>15 minutes</Trans>
                </MenuItem>
                <MenuItem value="1800">
                  <Trans>30 minutes</Trans>
                </MenuItem>
                <MenuItem value="3600">
                  <Trans>1 hour</Trans>
                </MenuItem>
              </Form2.Select>
            </Show>
          </Show>

          <Show
            when={
              group.controls.type.value === "Voice" && voiceModeFlagsNow().mode
            }
          >
            <VoiceModeFields
              mode={voiceMode().mode}
              onMode={(mode) =>
                setVoiceMode({
                  mode,
                  // Guests can only be on beside Open.
                  allowGuests: mode === "Open" && voiceMode().allowGuests,
                })
              }
              allowGuests={voiceMode().allowGuests}
              onAllowGuests={(allowGuests) =>
                setVoiceMode({ mode: voiceMode().mode, allowGuests })
              }
              showGuests={voiceModeFlagsNow().guests}
              encryptedOnlyAllowed={encryptedOnlyAllowed({
                isAfk: afkTicked(),
              })}
              // `allowGuests` arrives with guest access; until the SDK has
              // it this reads undefined and the note stays hidden.
              serverGuestsOff={
                (props.server as { allowGuests?: unknown }).allowGuests ===
                false
              }
            />
          </Show>

          <Show when={categories().length}>
            <Form2.Select label={t`Category`} control={group.controls.category}>
              <MenuItem value="default">
                <Trans>No category</Trans>
              </MenuItem>
              <For each={categories()}>
                {(category) => (
                  <MenuItem value={category.id}>{category.title}</MenuItem>
                )}
              </For>
            </Form2.Select>
          </Show>
        </Column>
      </form>
    </Dialog>
  );
}
