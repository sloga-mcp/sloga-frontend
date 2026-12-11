/**
 * Why a watch-together write was refused for not being encrypted. The
 * refusal (the SDK's guard or the server) reaches the overlay as the bare
 * type `EncryptionRequired`, without a side, so the reason is read from the
 * policy instead. Pure, so `node --test` loads it (`watchRefusal.test.ts`).
 */
import { ENCRYPTION_REQUIRED_ERROR_TYPE } from "../../../../../client/apiErrorType.ts";
import {
  type BlockReason,
  type PlainWriteInput,
  guardReason,
} from "../../../../../client/encryptedOnlyPolicy.ts";

/**
 * The reason to show for a watch error.
 *
 * In a direct message with the encrypted mark the policy lets a watch
 * write through from a device that is set up, so a refusal there is the
 * server's for the mark (the session is not bound to one of this account's
 * devices): `dm`, the mark's own words.
 * @param errorType The watch store's error type
 * @param input The policy facts for the call's channel, if there is one
 * @returns The reason, or `null` when the error is another one or the
 * policy names none (the caller shows the error's own words)
 */
export function watchRefusalReason(
  errorType: string | undefined,
  input: PlainWriteInput | undefined,
): BlockReason | null {
  if (errorType !== ENCRYPTION_REQUIRED_ERROR_TYPE || !input) return null;
  const reason = guardReason("watch", input);
  if (reason === null && input.channel === "dm" && input.dmMarked) {
    return "dm";
  }
  return reason;
}
