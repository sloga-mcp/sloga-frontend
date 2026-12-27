/**
 * How long a restarted camera gets to deliver its first frame. Below the 15 s
 * a recovery attempt may take (`cameraRecovery.ts`), so that the attempt sees
 * the failure instead of giving up on something that never settles.
 */
export const CAPTURE_START_TIMEOUT_MS = 8_000;

/**
 * Play a restarted camera capture through a processor's hidden video, or
 * close the capture and throw. `play()` waits for the first frame, and a
 * camera that opens without sending any would hold livekit's restart, and the
 * capture with it, for good. livekit does not hold the new track yet when a
 * processor's `restart()` throws, so nobody else would close it either.
 */
export async function playCapture(
  video: Pick<HTMLVideoElement, "play">,
  capture: Pick<MediaStreamTrack, "stop">,
  timeoutMs = CAPTURE_START_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      video.play(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("the camera sent no frames")),
          timeoutMs,
        );
      }),
    ]);
  } catch (error) {
    capture.stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
