/** Where the page with the safety codes was opened from. */
export type VerifyContext = "call" | "server" | undefined;

/**
 * What stands on it while it has no code. "none": its devices are still being
 * read. "no_device": no device of the person is known here at all.
 */
export function emptyVerifyText(i: {
  context: VerifyContext;
  loading: boolean;
  /** Devices of theirs this device knows, with or without a code. */
  devices: number;
}): "none" | "no_device" | "call" | "chat" {
  if (i.context === "call") return "call";
  if (i.context === undefined) return "chat";
  if (i.loading) return "none";
  return i.devices === 0 ? "no_device" : "chat";
}

/** Only a private chat has an encryption of its own to turn off. */
export const isChatVerify = (context: VerifyContext): boolean =>
  context === undefined;
