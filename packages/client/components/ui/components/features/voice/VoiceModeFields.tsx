import { Match, Show, Switch } from "solid-js";

import { Trans, useLingui } from "@lingui-solid/solid/macro";

import {
  type VoiceE2eeMode,
  guestToggleAvailable,
  parseVoiceModeChoice,
} from "../../../../../src/lib/voiceChannelMode";
import { Checkbox } from "../../design/Checkbox";
import { FloatingSelect } from "../../design/FloatingSelect";
import { MenuItem } from "../../design/Menu";
import { Text } from "../../design/Text";

/**
 * The two voice channel controls shared by channel settings and the
 * create-channel dialog: the call encryption mode and "Guests can join".
 *
 * It holds no state and sends nothing. The caller owns both values, decides
 * what a change means (`onMode` is also where it unticks guests when the
 * mode leaves Open) and builds the request with `voiceModeEdit` or
 * `voiceModeCreateFields`.
 *
 * Imports are file paths, never a barrel: an import cycle inside
 * `components/ui` blanks the app.
 */
interface Props {
  mode: VoiceE2eeMode;
  onMode: (mode: VoiceE2eeMode) => void;
  allowGuests: boolean;
  onAllowGuests: (allow: boolean) => void;
  /** Whether to offer "Guests can join" at all. */
  showGuests: boolean;
  /**
   * False for the AFK channel. The select cannot switch one option off, so
   * the choice stays pickable and the reason is shown; the caller refuses
   * to save it.
   */
  encryptedOnlyAllowed: boolean;
  /** The server-wide guest switch is known to be off. */
  serverGuestsOff?: boolean;
  disabled?: boolean;
}

export function VoiceModeFields(props: Props) {
  const { t } = useLingui();

  const guestsAvailable = () => guestToggleAvailable(props.mode);

  return (
    <>
      <FloatingSelect
        label={t`Call encryption`}
        value={props.mode}
        disabled={props.disabled}
        onChange={(event) => {
          // Parsed, never trusted: only one of the three modes is passed on.
          const mode = parseVoiceModeChoice(event.currentTarget.value);
          if (mode !== undefined) props.onMode(mode);
        }}
      >
        <MenuItem value="Automatic">
          <Trans>Automatic</Trans>
        </MenuItem>
        <MenuItem value="Open">
          <Trans>Open (not encrypted)</Trans>
        </MenuItem>
        <MenuItem value="EncryptedOnly">
          <Trans>Encrypted only</Trans>
        </MenuItem>
      </FloatingSelect>

      <Text>
        <Switch>
          <Match when={props.mode === "Automatic"}>
            <Trans>
              Calls are end-to-end encrypted while everyone in the call uses an
              app that supports it. If someone can't, everyone is warned and the
              call can continue unencrypted.
            </Trans>
          </Match>
          <Match when={props.mode === "Open"}>
            <Trans>
              Calls in this channel are never end-to-end encrypted. Anyone who
              can connect can join, including from a browser.
            </Trans>
          </Match>
          <Match when={props.mode === "EncryptedOnly"}>
            <Trans>
              Only apps that support call encryption can join. That shuts out
              browsers, bots, iPhones until call encryption is switched on for
              them, and calls with more than 100 people. If call encryption is
              ever turned off for the whole service, nobody can join.
            </Trans>
          </Match>
        </Switch>
      </Text>

      <Show
        when={props.mode === "EncryptedOnly" && !props.encryptedOnlyAllowed}
      >
        <Text>
          <Trans>
            The AFK channel can't be Encrypted only, because idle members are
            moved into it from any app. Pick another mode.
          </Trans>
        </Text>
      </Show>

      <Show when={props.showGuests}>
        <Checkbox
          name="voiceAllowGuests"
          checked={guestsAvailable() && props.allowGuests}
          disabled={props.disabled || !guestsAvailable()}
          onChange={(event) => props.onAllowGuests(event.currentTarget.checked)}
        >
          <Trans>Guests can join</Trans>
        </Checkbox>

        <Show when={!guestsAvailable()}>
          <Text>
            <Trans>To enable, turn off encryption in this channel.</Trans>
          </Text>
        </Show>

        <Show when={props.serverGuestsOff}>
          <Text>
            <Trans>Guests are off for this server.</Trans>
          </Text>
        </Show>
      </Show>
    </>
  );
}
