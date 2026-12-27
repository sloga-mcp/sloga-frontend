import { Show } from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";

import { useVoice } from "@revolt/rtc";
import { Button } from "@revolt/ui/components/design";

import { Actions, Banner, Text } from "./CameraEffectNotice";

/**
 * Says that the camera went off by itself: the device dropped out, stopped
 * delivering a picture, or was muted from outside. While it is being turned
 * back on it says so and offers to leave it off; once it stays off it offers
 * to turn it on again. The camera button does the same in both states.
 *
 * Drawn beside {@link CameraEffectNotice} and for the same reason not a
 * snackbar. Mounted with no props and no condition: it decides for itself
 * whether it has something to show.
 */
export function CameraStoppedNotice() {
  const voice = useVoice();
  const lost = () => voice.cameraLoss() === "lost";

  return (
    <Show when={voice.cameraLoss()}>
      <Banner role="alert" aria-live="assertive" severe={lost()}>
        <Text>
          <Show
            when={lost()}
            fallback={
              <Trans>Your camera stopped. Trying to turn it back on.</Trans>
            }
          >
            <Trans>Your camera stopped and is now off.</Trans>
          </Show>
        </Text>
        <Actions>
          <Button
            size="sm"
            variant="text"
            isDisabled={voice.cameraPending()}
            onPress={() => void voice.toggleCamera()}
          >
            <Show when={lost()} fallback={<Trans>Stop camera</Trans>}>
              <Trans>Start camera</Trans>
            </Show>
          </Button>
          <Show when={lost()}>
            <Button
              size="sm"
              variant="text"
              onPress={() => voice.dismissCameraLoss()}
            >
              <Trans>Dismiss</Trans>
            </Button>
          </Show>
        </Actions>
      </Banner>
    </Show>
  );
}
