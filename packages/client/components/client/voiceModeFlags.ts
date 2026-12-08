import { createSignal } from "solid-js";

import { CONFIGURATION } from "@revolt/common";

import {
  type VoiceModeFlags,
  voiceModeFlags,
} from "../../src/lib/voiceChannelMode";

/**
 * Whether this server offers the voice channel encryption mode to this
 * build, and the per-channel guest control with it.
 *
 * Read with a plain `fetch` of the root config route, like
 * `fetchImportDiscordFlags`. Never from `client.configuration`: the client
 * controller fills that with a local stub, so `GET /` is never fetched
 * through it and a feature flag read from it is `undefined` for good.
 *
 * Off until the answer arrives and off when it cannot be read. What the
 * answer has to say is decided by `voiceModeFlags`.
 */
const OFF: VoiceModeFlags = { mode: false, guests: false };

const [flags, setFlags] = createSignal<VoiceModeFlags>(OFF);
let probing = false;
let probed = false;

/**
 * Start the flag probe. Safe to call from anywhere, any number of times. A
 * probe that fails is tried again the next time something asks.
 */
export function primeVoiceModeFlags(): void {
  if (probing || probed) return;
  probing = true;
  fetch(`${CONFIGURATION.DEFAULT_API_URL}/`)
    .then(async (response) => {
      if (!response.ok) return;
      setFlags(voiceModeFlags(await response.json()));
      probed = true;
    })
    .catch(() => {
      // Unreadable: the controls stay hidden and the next read retries.
    })
    .finally(() => {
      probing = false;
    });
}

/**
 * Reactive. The flags as last read; primes the probe on first use.
 */
export function voiceModeFlagsNow(): VoiceModeFlags {
  primeVoiceModeFlags();
  return flags();
}
