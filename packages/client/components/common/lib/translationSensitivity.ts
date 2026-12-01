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

/**
 * Whether a row may offer translation at all, given its sensitivity, the
 * engine the user picked and what this install can run.
 *
 * A row that is exactly "plain" follows the picked engine: "google" needs
 * Google to be allowed, "device" needs the on-device engine, and no engine
 * (or an unknown one) is never eligible.
 *
 * Every other row is eligible ONLY through the on-device engine, whatever
 * engine is picked and whatever `googleAllowed` says, because its text must
 * not leave the device. That arm is taken for anything that is not exactly
 * "plain", so a wrong type or a value added to the union later stays local.
 *
 * Pure and total: the two flags count only when they are exactly `true`,
 * and a missing input or a field that throws when read is not eligible.
 */
export function translationEligible(input: {
  sensitivity: Sensitivity;
  // A settings read answers undefined before the value is known; that is
  // the same as no engine picked.
  engine: "device" | "google" | null | undefined;
  googleAllowed: boolean;
  deviceAvailable: boolean;
}): boolean {
  try {
    if (input === null || typeof input !== "object") return false;
    // Each field is read once so a getter cannot answer differently between
    // the check and the use.
    const sensitivity: unknown = input.sensitivity;
    const engine: unknown = input.engine;
    const googleAllowed = input.googleAllowed === true;
    const deviceAvailable = input.deviceAvailable === true;
    if (sensitivity !== "plain") return deviceAvailable;
    if (engine === "google") return googleAllowed;
    if (engine === "device") return deviceAvailable;
    return false;
  } catch {
    return false;
  }
}
