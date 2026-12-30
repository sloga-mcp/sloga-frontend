/**
 * How long the server keeps a file sent in a message, mirrored from the
 * backend's `models/files/retention.rs` so the composer can say it before the
 * file is sent. The server decides; a sent file carries its own date. It goes
 * by the size it stores, and it re-encodes some photos and videos, so a large
 * one may come out small enough to be kept.
 *
 * Only for files sent without end-to-end encryption, which follow other rules.
 */
import { UserPerks } from "stoat.js";

/**
 * Files up to and including this many bytes are kept: 20 MB less the 16 bytes
 * the server adds when it stores a file
 */
export const KEPT_FILE_SIZE = 20_000_000 - 16;

/** Servers whose files are kept whatever their size ("Sloga Official") */
const EXEMPT_SERVER_IDS = ["01KX3JTSZETQ5MQDGEJ3PVAZGJ"];

/**
 * After how many days the server deletes the files among these that it stores
 * as large ones
 * @param sizes Sizes of the files in bytes
 * @param sender Who sends them (a `User` fits)
 * @param serverId Server they are sent in, if any
 * @returns Days, or undefined when all of them are kept
 */
export function largeFilesKeptFor(
  sizes: number[],
  sender: { hasPerk(perk: UserPerks): boolean } | undefined,
  serverId: string | undefined,
): 1 | 7 | undefined {
  if (serverId && EXEMPT_SERVER_IDS.includes(serverId)) return undefined;
  if (!sizes.some((size) => size > KEPT_FILE_SIZE)) return undefined;
  return sender?.hasPerk(UserPerks.UploadPerk) ? 7 : 1;
}
