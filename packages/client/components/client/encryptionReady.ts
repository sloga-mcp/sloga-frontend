/**
 * Whether this window's client is on an app where encryption is set up,
 * for the words of a refusal (`i18n/errors.ts`): the encrypted mark of a
 * direct message refusing a write reads differently on such a device than
 * on the website, whose words send people to a device like it.
 *
 * The plain write guard binds the reading for the client it is installed
 * on (`installPlainWriteGuard` in `encryptedOnlyGuard.ts`), the app's
 * current one. Import-free, so `errors.ts` stays loadable under plain node
 * by its specs.
 */

/** The bound reading, if any */
let current: (() => boolean) | undefined;

/**
 * Bind the reading for the app's current client.
 * @param read Whether that client's device can encrypt; a tracked read
 * where its source is reactive
 * @returns Unbinds it, unless another reading was bound since
 */
export function bindEncryptionReady(read: () => boolean): () => void {
  current = read;
  return () => {
    if (current === read) current = undefined;
  };
}

/**
 * Whether this window's client can encrypt. False while nothing is bound,
 * and when the reading throws.
 * @returns Whether this device can encrypt
 */
export function encryptionReadyHere(): boolean {
  try {
    return current?.() === true;
  } catch {
    return false;
  }
}
