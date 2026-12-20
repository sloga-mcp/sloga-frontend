/**
 * Copy for the staff owner's protected channels (staff-owner plan D4, D5,
 * D6, D9, D10, O4).
 *
 * Kept apart from `protectedCopy.ts` so this slice adds its own msgids and
 * touches no other lane's. Same rules as there: `t` from
 * `@lingui/core/macro`, called at render time, never at module scope;
 * "Protected channel(s)", never "Protected" alone as a noun; no ids.
 */
import { t } from "@lingui/core/macro";

import type { StaffProtectStop } from "./protectedStaffGrant";

export const staffCopy = {
  /** Beside "Protect this channel" for a staff owner (D4). */
  protectNote: (): string =>
    t`As Sloga staff, you can protect channels in servers you created at no cost.`,
  /** Why the staff one click stopped before anything was signed. */
  stop: (stop: StaffProtectStop): string => {
    switch (stop) {
      case "load_failed":
        return t`Couldn't load this channel's protection details. Try again.`;
      case "paid_entitlement":
        return t`Members pay for this channel's protection with Prot, so a staff grant can't replace it.`;
      case "not_creator":
        return t`Sloga staff can protect channels for free only in servers they created.`;
      case "no_entitlement":
        return t`This channel's protection isn't active, so it can't be protected right now.`;
      case "no_device_cap":
        return t`The device limit isn't known yet.`;
      default: {
        const _exhaustive: never = stop;
        return t`This channel's protection isn't active, so it can't be protected right now.`;
      }
    }
  },
  /** Where the channel's protection comes from (owner only). */
  source: (source: unknown): string | null => {
    switch (source) {
      case "AdminGrant":
        return t`This channel's protection is a free grant from Sloga.`;
      case "Prot":
      case "Crowdfund":
        return t`This channel's protection is paid with Prot.`;
      default:
        return null;
    }
  },
  /** Create Channel toggle (D9). */
  createChannelToggle: (): string => t`Protected channel (staff)`,
  /** Under the Create Channel toggle. */
  createChannelHint: (): string =>
    t`Only members you give a seat can read it. This can't be undone.`,
  /** Create Server toggle (D10, O5). */
  createServerToggle: (): string => t`Protect the first channel (staff)`,
  /** Under the Create Server toggle. */
  createServerHint: (): string => t`Other channels you add start unprotected.`,
  /** Progress while a create flow protects its channel. */
  protectingNew: (): string => t`Protecting the channel…`,
  /** A created channel the protect did not go through for (D9). */
  channelNotProtected: (): string =>
    t`Channel created; it is not protected yet. Protect it from channel settings.`,
  /** A created server whose first channel was not protected (D10). */
  serverNotProtected: (): string =>
    t`Server created; its first channel is not protected yet. Protect it from channel settings.`,
  /** The members' notice in a staff owner's protected channel (D6, O4). */
  ownerIsStaff: (): string =>
    t`This channel's owner is a Sloga staff account. As a member, they can read its messages like anyone else here.`,
  /** Tooltip of the staff badge on a message by the server's owner (O4). */
  staffBadge: (): string => t`Sloga staff`,
  /** In Prot goal settings of a staff-owned server (D5). */
  noGoals: (): string =>
    t`Servers owned by Sloga staff don't take Prot contributions.`,
};
