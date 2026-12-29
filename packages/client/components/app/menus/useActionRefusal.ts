import { useClient } from "@revolt/client";
import { serverStateKey } from "@revolt/client/protectedServerCopy";
import { channelFailureCopy } from "@revolt/client/protectedServerNoticeCopy";
import { serverSnapshotsOf } from "@revolt/client/protectedServerStore";
import { noteProtTankRefusal } from "@revolt/client/useProtectedChannel";

/**
 * For the catch of a reaction or a pin: when the channel takes nothing right
 * now, its message box closes at once, and the answer is what to show. Null:
 * another failure, which is the caller's as before.
 */
export function useActionRefusal() {
  const client = useClient();

  function refusal(channelId: string, error: unknown): unknown {
    // The SDK throws the body of an answer as text
    let body = error;
    if (typeof error === "string") {
      try {
        body = JSON.parse(error);
      } catch {
        return null;
      }
    }
    const c = client();
    if (!noteProtTankRefusal(c, channelId, body)) return null;
    const channel = c.channels.get(channelId);
    const snapshot = serverSnapshotsOf(c)?.reader.snapshotOf(
      channel?.serverId ?? "",
    );
    const said = channelFailureCopy(
      body,
      { kind: "notice", notice: "tank_frozen", max: null, tag: "action" },
      channel?.inPinnedServer === true,
      serverStateKey(snapshot),
      snapshot?.messages,
    );
    return said === null ? error : new Error(said);
  }

  return refusal;
}
