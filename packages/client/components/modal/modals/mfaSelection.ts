/**
 * Rules for the "Confirm action" dialog: which methods it offers, and which
 * one, if any, it opens on.
 *
 * Leaf module: no app, Solid or SDK imports, so `node --test` loads it
 * (`mfaSelection.test.ts`).
 */
import { passkeyFirst } from "../../app/interface/settings/user/account/passkeyRules.ts";

/**
 * The methods to offer on this device.
 * @param methods Methods as the account reports them
 * @param passkeyUsable Whether a passkey prompt can run here and the server
 * takes it
 * @returns The passkey first when it can be used, otherwise the rest without
 * it
 */
export function usableMethods<T extends string>(
  methods: readonly T[],
  passkeyUsable: boolean,
): T[] {
  return passkeyUsable
    ? passkeyFirst(methods)
    : methods.filter((method) => method !== "Passkey");
}

/**
 * The method the dialog opens on.
 *
 * Confirming an action (`known`): the only usable method, or none, which
 * shows the list. Recovery codes do not count next to another method: they
 * are the spare for it and stay behind Back. Alone, they count. A passkey
 * this device cannot use is already gone from the list, so it does not count.
 *
 * Signing in (`unknown`): the first method that is not a recovery code.
 * @param state How the dialog was opened
 * @param methods Methods on offer, in order
 */
export function initialMethod<T extends string>(
  state: "known" | "unknown",
  methods: readonly T[],
): T | undefined {
  const main = methods.filter((method) => method !== "Recovery");
  if (state === "unknown") return main[0];

  const counted = main.length > 0 ? main : methods;
  return counted.length === 1 ? counted[0] : undefined;
}
