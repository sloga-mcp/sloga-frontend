// A channel file's state, read so that a Solid computation re-reads it when
// the file state store reports a change, as `ProtectedAttachment`'s `file()`
// does. The store itself is a plain map with listeners; this adds the
// tracking. Outside a tracking computation it is a plain read.
// `chunkedTracked.test.ts` runs it under Node with Solid.
import { createSignal, getListener, onCleanup } from "solid-js";

/** The part of `ProtectedFileStates` read here. */
export interface FileStateSource<T> {
  get(channelId: string, messageId: string, idx: number): T | undefined;
  subscribe(channelId: string, messageId: string, fn: () => void): () => void;
}

/**
 * `source.get(...)`, and inside a tracking computation a subscription to
 * the message's files that re-runs it, ended when it re-runs or goes.
 */
export function trackedFileState<T>(
  source: FileStateSource<T>,
  channelId: string,
  messageId: string,
  idx: number,
): T | undefined {
  if (getListener()) {
    const [changed, setChanged] = createSignal(undefined, { equals: false });
    onCleanup(source.subscribe(channelId, messageId, () => setChanged()));
    // Read under the caller's listener (checked above) so it re-runs; the
    // lint rule cannot see that this runs inside the caller's computation
    // eslint-disable-next-line solid/reactivity
    changed();
  }
  return source.get(channelId, messageId, idx);
}
