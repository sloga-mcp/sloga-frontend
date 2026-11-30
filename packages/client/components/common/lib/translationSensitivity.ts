import type { Sensitivity } from "./translation";

/**
 * Sensitivity classifiers for the translation router. Both are pure and
 * total, and both fail closed: only the exact documented values open the
 * "plain" arm, and every other input (wrong type, unknown value, missing
 * field, missing object, a field that throws when read) is "e2ee". Callers
 * pass the answer straight to `translate(...)`, where "e2ee" keeps the text
 * on the device.
 */

/**
 * "plain" ONLY when the row is not a local E2EE row AND its protected scope is exactly "open".
 *
 * `rowScope` is the answer of `protectedRowScope` (messageProtectedView.ts),
 * one of:
 *   "open"       an ordinary row
 *   "protected"  a Protected channel row
 *   "foreign"    a Protected row shown in a list of another channel
 * Only "open" may be plain; a value added to that union later is "e2ee"
 * here until it is listed on purpose.
 */
export function classifyMessage(input: {
  encrypted: boolean;
  rowScope: string;
}): Sensitivity {
  try {
    if (input === null || typeof input !== "object") return "e2ee";
    if (input.encrypted === false && input.rowScope === "open") return "plain";
    return "e2ee";
  } catch {
    return "e2ee";
  }
}

/**
 * "plain" ONLY when connected AND (the call cannot be encrypted OR its mode is exactly "off").
 *
 * `capable` is `voice.callE2EECapable()` and `modeKind` is
 * `voice.callMode()?.kind`, which is undefined until the mode is known. A
 * capable call whose mode is still unknown is "e2ee". A `modeKind` that is
 * neither a string nor undefined is "e2ee" whatever `capable` says.
 */
export function classifyCall(input: {
  capable: boolean;
  modeKind: string | undefined;
  connected: boolean;
}): Sensitivity {
  try {
    if (input === null || typeof input !== "object") return "e2ee";
    if (input.connected !== true) return "e2ee";
    const modeKind = input.modeKind;
    if (modeKind !== undefined && typeof modeKind !== "string") return "e2ee";
    if (input.capable === false) return "plain";
    if (input.capable === true && modeKind === "off") return "plain";
    return "e2ee";
  } catch {
    return "e2ee";
  }
}
