/**
 * The way out of a direct message locked on the website by its encrypted
 * mark, for an account with no device where encryption is set up. Pure:
 * every fact and request is passed in, so `node --test` loads it
 * (`dmMarkClear.test.ts`); the chat panel in `ChannelPage.tsx` wires it to
 * the client.
 *
 * - `markLocksChat`: the whole chat is locked on the website by the mark,
 *   and by nothing else (not the account's own Encrypted-only latch).
 * - `readOwnDevices` / `hasNoDevice`: the account's own device list
 *   (`GET /e2ee/devices/{self}`), which any session may read. Empty, or
 *   refused because encryption is switched off on the server, offers the
 *   way out; anything unreadable does not.
 * - `clearDmMark`: the steps in an order that asks for the MFA ticket last,
 *   because the server spends the ticket before its own checks.
 *
 * The server decides for itself: its clear route reads the account's
 * devices again and refuses while either account is Encrypted-only.
 */
import { encryptionRequiredSide } from "../../../components/client/apiErrorType.ts";
import {
  type DmMarkState,
  isDmMarkFeatureDisabled,
} from "../../../components/client/dmMarks.ts";
import {
  type PlainWriteInput,
  decidePlainWrite,
} from "../../../components/client/encryptedOnlyPolicy.ts";

/**
 * Whether the whole chat is locked on the website by the direct message's
 * encrypted mark alone: with the mark the policy says "open the app", and
 * without it the policy would not.
 * @param input The policy input for the chat
 * @returns Whether clearing the mark is what would unlock it
 */
export function markLocksChat(input: PlainWriteInput): boolean {
  return (
    input.channel === "dm" &&
    input.device === "web" &&
    decidePlainWrite(input) === "block-open-app" &&
    decidePlainWrite({ ...input, dmMarked: false }) !== "block-open-app"
  );
}

/** The account's own device list, as far as the way out needs it */
export type OwnDevices =
  /** The server listed this many devices */
  | { kind: "listed"; count: number }
  /** Encryption is switched off on the server (`FeatureDisabled`, `e2ee`) */
  | { kind: "e2ee-off" }
  /** No answer that says either */
  | { kind: "unreadable" };

/**
 * Read one answer of `GET /e2ee/devices/{self}`.
 * @param ok The response was a 2xx
 * @param body Its parsed JSON body
 * @returns The device list
 */
export function ownDevicesFrom(ok: boolean, body: unknown): OwnDevices {
  if (ok) {
    return Array.isArray(body)
      ? { kind: "listed", count: body.length }
      : { kind: "unreadable" };
  }
  const refusal = body as { type?: unknown; feature?: unknown } | null;
  return typeof refusal === "object" &&
    refusal !== null &&
    refusal.type === "FeatureDisabled" &&
    refusal.feature === "e2ee"
    ? { kind: "e2ee-off" }
    : { kind: "unreadable" };
}

/**
 * Make the request and read its answer. Never rejects: a failed request or
 * a body that is not JSON is `unreadable`.
 * @param request Sends `GET /e2ee/devices/{self}`
 * @returns The device list
 */
export async function readOwnDevices(
  request: () => Promise<Response>,
): Promise<OwnDevices> {
  try {
    const response = await request();
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { kind: "unreadable" };
    }
    return ownDevicesFrom(response.ok, body);
  } catch {
    return { kind: "unreadable" };
  }
}

/**
 * Whether the account has no device where encryption is set up, as the
 * server says: an empty list, or encryption switched off on the server.
 * @param devices The device list, or `undefined` while it is being read
 * @returns True only for those two answers
 */
export function hasNoDevice(devices: OwnDevices | undefined): boolean {
  return (
    devices?.kind === "e2ee-off" ||
    (devices?.kind === "listed" && devices.count === 0)
  );
}

/** What taking the mark off ended with */
export type ClearOutcome =
  /** The mark is off; the store was told and asked again */
  | { kind: "cleared" }
  /** The person closed the ticket prompt; nothing was sent */
  | { kind: "cancelled" }
  /** The account has a device: the chat is for the app there */
  | { kind: "has-device" }
  /** Refused for an Encrypted-only account: this one or the other one */
  | { kind: "refused"; side: "sender" | "recipient" }
  /** The marks are switched off on the server: nothing to take off */
  | { kind: "switched-off" }
  /** The device list could not be read: nothing was asked */
  | { kind: "unreadable" }
  /** Any other failure, to show as it is */
  | { kind: "failed"; error: unknown };

/**
 * Whether an outcome takes the offer away for this direct message: the
 * account has a device (by its list or by the server's refusal), or the
 * marks are switched off on the server.
 * @param outcome What the attempt ended with
 * @returns True to hide the button
 */
export function outcomeHidesOffer(outcome: ClearOutcome): boolean {
  return outcome.kind === "has-device" || outcome.kind === "switched-off";
}

/** What `clearDmMark` needs from the app */
export interface ClearDeps {
  /** This account's `e2eeOnly`, read now */
  ownEncryptedOnly(): boolean;
  /** The other account's `e2eeOnly`, read now */
  peerEncryptedOnly(): boolean;
  /** `GET /e2ee/devices/{self}` (`readOwnDevices`) */
  readOwnDevices(): Promise<OwnDevices>;
  /** The marks store's `load` */
  loadMarks(): Promise<void>;
  /** The marks store's `state` */
  marksState(): DmMarkState;
  /** Ask the person for an MFA ticket; its token, or `undefined` if closed */
  askTicket(): Promise<string | undefined>;
  /** stoat.js `clearEncryptedDmMark` for this direct message */
  clear(ticket: string): Promise<void>;
  /** The marks store's `noteCleared` for this direct message */
  noteCleared(): void;
}

/**
 * Take the encrypted mark off a direct message from the website. In order:
 * the Encrypted-only settings of both accounts (the server refuses either,
 * after spending the ticket), the account's device list, the marks route
 * (a switched-off node answers there without a ticket), the settings
 * again, then the ticket, then the request.
 * @param deps The app's side
 * @returns What happened; never rejects
 */
export async function clearDmMark(deps: ClearDeps): Promise<ClearOutcome> {
  const refusal = (): ClearOutcome | undefined => {
    if (deps.ownEncryptedOnly()) return { kind: "refused", side: "sender" };
    if (deps.peerEncryptedOnly()) {
      return { kind: "refused", side: "recipient" };
    }
    return undefined;
  };

  try {
    const early = refusal();
    if (early) return early;

    const devices = await deps.readOwnDevices();
    if (devices.kind === "unreadable") return { kind: "unreadable" };
    if (!hasNoDevice(devices)) return { kind: "has-device" };

    await deps.loadMarks();
    if (deps.marksState() === "off") return { kind: "switched-off" };

    // Either setting may have changed while the requests were out
    const late = refusal();
    if (late) return late;

    const ticket = await deps.askTicket();
    if (!ticket) return { kind: "cancelled" };

    try {
      await deps.clear(ticket);
    } catch (error) {
      if (isDmMarkFeatureDisabled(error)) return { kind: "switched-off" };
      const side = encryptionRequiredSide(error);
      if (side === "dm") return { kind: "has-device" };
      if (side === "sender" || side === "recipient") {
        return { kind: "refused", side };
      }
      return { kind: "failed", error };
    }

    deps.noteCleared();
    void deps.loadMarks().catch(() => undefined);
    return { kind: "cleared" };
  } catch (error) {
    return { kind: "failed", error };
  }
}
