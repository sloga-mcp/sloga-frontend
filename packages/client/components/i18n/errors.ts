import { useLingui } from "@lingui-solid/solid/macro";
import { i18n } from "@lingui/core";
import { API } from "stoat.js";

import {
  FIRST_FILE_NEEDS_TEXT_SEND_ERROR,
  sendRefusalSide,
} from "@revolt/state/stores/draftSendError";

// Import-free, by relative path: the specs load this file under plain node
import { encryptionReadyHere } from "../client/encryptionReady.ts";

import { databaseErrorDetail, untranslatedErrorText } from "./errorDetail";

const RE_BREAK = /\s*\n\s*/g;

/**
 * An amount from an error body as grouped digits in the app locale
 * ("100,000"), as the Prot page shows amounts. Anything not a finite number
 * reads 0.
 */
function formatAmount(value: unknown): string {
  const amount =
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  try {
    return new Intl.NumberFormat((i18n.locale || "en").replace(/_/g, "-"), {
      maximumFractionDigits: 0,
    }).format(amount);
  } catch {
    return new Intl.NumberFormat("en", { maximumFractionDigits: 0 }).format(
      amount,
    );
  }
}

/**
 * Translate any error
 */
export function useError() {
  const { t } = useLingui();

  return (error: unknown) => {
    // TODO: HTTP errors

    // Attempt to parse the incoming error as JSON if it is a string,
    // as some errors (e.g on login) are sent to this function as a string,
    // which then causes the error message to be unlocalised and unhelpful.
    if (typeof error === "string") {
      try {
        error = JSON.parse(error);
      } catch {
        // Ignore JSON parse errors
      }
    }

    // A write refused for not being encrypted: the server's
    // `EncryptionRequired` body, or the error the app's own guard or the
    // encryption bridge throws before any request. Ahead of the message
    // pass-through below, since the guard's message is only its reason.
    // The bridge's English for each side is the same text.
    const encryptionSide = sendRefusalSide(error);
    if (encryptionSide) {
      // A direct message's encrypted mark refused a write on a device that
      // can encrypt: going to such a device does not help, the message
      // could not be encrypted for the peer this time
      if (encryptionSide === "dm" && encryptionReadyHere()) {
        return t`This chat is encrypted, and messages to your friend can't be encrypted right now. Try again later.`;
      }
      switch (encryptionSide) {
        case "recipient":
          return t`This person only accepts encrypted messages.`;
        case "sender":
          return t`You only send encrypted messages. This chat is not encrypted yet.`;
        case "group":
          return t`This group is encrypted. Send from a device where encryption is set up.`;
        case "member":
          return t`This group is encrypted. Only people with encryption turned on can be added (up to 24).`;
        case "open-app":
          return t`Open the Sloga app to read and send encrypted chats.`;
        case "setup":
          return t`Finish setting up encryption on this device to use your chats.`;
        case "peer-changed":
          return t`This person may no longer use Encrypted-only chats. If you send anyway, your message may not be encrypted.`;
        case "dm":
          return t`This chat is encrypted. Send from a device where encryption is set up.`;
        case "protected-server":
          return t`This server is protected, so nothing is sent here without encryption.`;
        case "server-checking":
          return t`Checking encryption on this device. Try again in a moment.`;
        default: {
          const exhaustive: never = encryptionSide;
          return exhaustive;
        }
      }
    }

    // Files that wait for a text message, thrown or stored as a marker
    if (
      error === FIRST_FILE_NEEDS_TEXT_SEND_ERROR ||
      (error as { name?: unknown } | null)?.name === "FirstFileNeedsTextError"
    ) {
      return t`Add a message to send with your first file.`;
    }

    // The server kept another key backup than the one this app sent
    // (`BackupNotStoredError` in the encryption bridge, matched by name so
    // this file does not import the bridge). Its message is English for logs.
    if ((error as { name?: unknown } | null)?.name === "BackupNotStoredError") {
      return t`Sloga's servers kept a different backup. Delete the backup in Settings > Encryption, then make a new recovery code.`;
    }

    // A recovery code's backup upload failed for any other reason, or had
    // no outcome in time (`BackupUploadFailedError` in the encryption
    // bridge, matched by name likewise). Its message is English for logs.
    if (
      (error as { name?: unknown } | null)?.name === "BackupUploadFailedError"
    ) {
      return t`Your backup did not reach Sloga. Try again.`;
    }

    // handle Revolt API errors
    if (
      (error as { type?: never } | undefined)?.type &&
      typeof (error as { type: never }).type === "string"
    ) {
      const err = error as
        | API.Error
        | Exclude<
            API.Authifier_Error,
            | { type: "UnknownUser" }
            | { type: "DatabaseError" }
            | { type: "InternalError" }
          >;

      // Announcement-channel / follow errors — stoat-api's generated Error
      // union predates these variants, so match them via a cast before the
      // typed switch (same lag pattern as the routes).
      const errType = err.type as string;
      const errMax = (err as { max?: number }).max ?? 0;
      if (errType === "NotAnAnnouncementChannel")
        return t`This isn't an announcement channel.`;
      if (errType === "AlreadyCrossposted")
        return t`This message has already been published.`;
      if (errType === "TooManyFollowers")
        return t`This announcement channel has reached its follower limit (${errMax}).`;
      if (errType === "TooManyCrossposts")
        return t`You're publishing too fast — up to ${errMax} announcements can be published per hour.`;
      if (errType === "DisallowedName") return t`This name is not allowed.`;
      if (errType === "ProfileIsPrivate") return t`This profile is private.`;
      // Watch together (same lag pattern).
      if (errType === "WatchSessionExists")
        return t`Someone in this call is already watching together — stop that session first.`;
      if (errType === "NotWatchHost")
        return t`Only the host (or a channel manager) can control playback.`;
      if (errType === "NotInVoiceChannel")
        return t`You need to be in the call to do that.`;
      // Voice channel encryption mode: the server refuses to change it while
      // a call is live there (same lag pattern). Channel settings catch this
      // and offer to end the call; this is the copy for anywhere else.
      if (errType === "VoiceCallActive")
        return t`A call is in progress in this channel. Try again when it has ended.`;
      // Backend variant that stoat-api's generated union does not carry yet;
      // it belongs on the string chain, not the typed switch, which cannot
      // name a variant it has never been told about.
      if (errType === "AccountDisabled")
        return t`This account has been suspended. Contact a moderator if you believe this is a mistake.`;
      // Referral and supporter perks (same lag pattern).
      if (errType === "PerkRequired")
        return t`You haven't unlocked this style yet.`;
      if (errType === "InvalidReferralCode")
        return t`That referral code wasn't found. Clear it to continue without one.`;
      if (errType === "InvalidClaim")
        return t`This donation can't be claimed. It has already been claimed, was refunded, or is waiting for review.`;
      // Anti-spam: DMs to non-friends are paused server-side pending staff
      // review (same lag pattern; stoat-api's union predates it).
      if (errType === "DirectMessagesPaused")
        return t`Your messages to people who aren't your friends are paused while our team reviews your account. You can still message your friends.`;
      // Import from another platform (same lag pattern). The import modals
      // map these with the source's name (`useImportErrorMessage` in
      // `ImportShell.tsx`); this is the neutral copy for anywhere else.
      if (errType === "ImportSourceNotFound")
        return t`We couldn't find that server. Check the link and try again.`;
      if (errType === "ImportVerificationMissing")
        return t`We couldn't find your verification code on that server. Add your code to the server, then try again.`;
      if (errType === "ImportBotNotInServer")
        return t`Our importer bot isn't in that server yet. Add it, then try again.`;
      if (errType === "ImportUpstreamUnavailable")
        return t`We couldn't reach the server you're importing from right now. Try again in a few minutes.`;
      if (errType === "ImportSourceUnavailable")
        return t`Importing from this platform is not available right now.`;
      // Cipher checkout (same lag pattern).
      if (errType === "PaymentsDisabled")
        return t`Payments are not available right now.`;
      if (errType === "CipherSalesClosed")
        return t`The Cipher founding sale is closed.`;
      if (errType === "CipherSoldOut")
        return t`All Cipher numbers have been claimed.`;
      if (errType === "CipherTierInvalid")
        return t`That Cipher tier isn't available for your account.`;
      // The buyer is in a country Ciphers are not sold in yet (the EU and
      // the UK at launch).
      if (errType === "CipherRegionUnavailable")
        return t`Ciphers aren't on sale in your country yet.`;
      if (errType === "PaymentPending")
        return t`You already have a checkout in progress. Finish it, or pick again after it expires.`;
      if (errType === "PaymentProviderError")
        return t`The payment provider didn't respond. Please try again.`;
      // Protected channels (same lag pattern). The protected-channel UI maps
      // these itself through `protectedNoticeForError`; this is the copy for
      // anywhere else. Same msgids as `protectedCopy.ts` (design 9.2). Only
      // the S2 Resecuring `reason` `owner_device_lost` changes the copy, and
      // `ChannelProtected` carries no context here, so it gets the general
      // wording. `InSlowmode` is a generic server type: its protected copy
      // comes from the owner's successor create only (OR-21), so it keeps
      // the generic copy in the switch below.
      const rawMax = (err as { max?: unknown }).max;
      const max =
        typeof rawMax === "number" &&
        Number.isSafeInteger(rawMax) &&
        rawMax >= 0
          ? rawMax
          : null;
      if (errType === "ProtectedChannelResecuring")
        return (err as { reason?: unknown }).reason === "owner_device_lost"
          ? // Who reads it isn't known here: true for the owner too
            t`Messages are paused until the owner restores this channel.`
          : t`Re-securing this channel…`;
      if (errType === "NotSeated")
        return t`You don't have a seat in this protected channel. Ask the owner for a seat.`;
      if (errType === "SeatCapReached")
        return max === null
          ? t`All seats are in use. Released seats count for 14 days.`
          : t`All ${max} seats are in use. Released seats count for 14 days.`;
      if (errType === "DeviceCapReached")
        return max === null
          ? t`This member already has the maximum number of devices in this channel.`
          : t`This member already has ${max} devices in this channel.`;
      if (errType === "ChannelProtected")
        return t`Not available in protected channels.`;
      if (errType === "ProtectedFieldRefused")
        return t`This message couldn't be sent securely.`;
      // Seat PUT refused for naming users who no longer have a seat, for any
      // release cause; nothing was saved (the users are ids, so the generic
      // copy here; the owner UI can name them).
      if (errType === "SeatListNamesRemovedUsers")
        return t`The seat list wasn't saved because it includes members who no longer have a seat.`;
      // S2 D40: a kick, ban or unseat of a protected member needs a reason.
      if (errType === "RemovalReasonRequired")
        return t`This member is protected from removal without a reason. Add a reason to continue.`;
      // S4 floor (OR-4): only a well-formed refusal (`min` a positive safe
      // integer, never shown) says this app is outdated; any other body
      // falls through to the generic copy in the switch below.
      if (errType === "ProtectedClientOutdated") {
        const min = (err as { min?: unknown }).min;
        if (typeof min === "number" && Number.isSafeInteger(min) && min >= 1)
          return t`Update Sloga to use this protected channel.`;
      }
      // `FeatureDisabled` for the three protected-channel features; any other
      // feature falls through to the generic copy in the switch below.
      if (errType === "FeatureDisabled") {
        const feature = (err as { feature?: unknown }).feature;
        if (feature === "protected_channels")
          return t`Protected channels are unavailable right now.`;
        if (feature === "protected_servers")
          return t`Protected servers are unavailable right now.`;
        if (feature === "e2ee")
          return t`Encrypted messaging is unavailable right now.`;
        if (feature === "protected_attachments")
          return t`Files in protected channels are unavailable right now.`;
      }
      // S3 channel files (design 7.7.14), the msgids of `protectedCopy.ts`.
      // A generic type's file meaning (`InSlowmode`, `NotFound`, a
      // `MissingPermission` of `UploadFiles`) needs the operation and the
      // channel, which only the protected UI has.
      if (errType === "ProtectedBlobInvalid")
        return t`These files couldn't be sent. Try again.`;
      if (errType === "ProtectedStorageFull")
        return t`The file storage here is full.`;
      if (errType === "ProtectedStorageShareFull")
        return t`You've used your share of the file storage here.`;
      // S4 (design 9.2). `ProtectHistoryMoved`: the channel's history moved
      // while it was being protected, so the protect did not land (the
      // `protect_busy` msgid of `protectedCopy.ts`). `HistoryLinkExists` is
      // handled by the bridge and never shown in practice: neutral wording.
      if (errType === "ProtectHistoryMoved")
        return t`This channel is too busy to protect right now. Try again in a quiet moment.`;
      if (errType === "HistoryLinkExists") return t`This was already done.`;
      // Prot (same lag pattern). Amounts are grouped in the app locale.
      if (errType === "ProtDisabled") return t`Prot isn't available right now.`;
      if (errType === "ProtSalesClosed")
        return t`Prot isn't on sale right now.`;
      if (errType === "ProtPackInvalid")
        return t`That Prot amount isn't available. Pick a pack, or an amount within the limits shown.`;
      if (errType === "ProtWalletCap") {
        const protCap = formatAmount(errMax);
        return t`This would take your Prot wallet over its limit of ${protCap} Prot.`;
      }
      // For example a checkout while a payment of the account is disputed
      if (errType === "ProtNotEligible")
        return t`You can't do this with Prot right now. If a payment on your account is disputed, try again once the dispute is resolved.`;
      if (errType === "ProtRegionUnavailable")
        return t`Prot isn't on sale in your country yet.`;
      // The server's database is misconfigured (no replica set)
      if (errType === "ProtReplicaSetRequired")
        return t`Prot is temporarily unavailable. Please try again later.`;
      if (errType === "ProtIdempotencyConflict")
        return t`This Prot request was already sent with different details. Refresh and try again.`;
      if (errType === "InsufficientProt") {
        const protNeeded = formatAmount((err as { needed?: unknown }).needed);
        const protAvailable = formatAmount(
          (err as { available?: unknown }).available,
        );
        return t`You don't have enough Prot for this: it needs ${protNeeded} Prot and you have ${protAvailable}.`;
      }
      // Prot tanks and goals (S5b, same lag pattern). The refusal carries no
      // hours and this hook has no client to read the advert from, so the
      // contribute dialog words the hold with the advert's
      // `contribute_hold_hours` itself (contracts 16.4, NIT 26); this is the
      // copy for anywhere else, with no number in it.
      if (errType === "ProtHeldPurchase")
        return t`Prot bought recently can't be contributed yet.`;
      if (errType === "ProtTankFrozen")
        return t`This Protected channel is frozen until it's topped up.`;
      // Goals only (NIT 23): a closed tank answers InvalidOperation
      if (errType === "ProtGoalClosed") return t`This goal is closed.`;
      // A launch goal put onto a channel that could never be protected
      if (errType === "ProtChannelHasThreads")
        return t`This channel has threads, so it can't be protected. Delete its threads first, or pick another channel.`;
      if (errType === "ProtTierBelowSeats")
        return t`Some members are still seated or cooling down. Unseat members first, or wait for their seats to free up.`;
      // In-app Prot purchases (S6, same lag pattern). Verify answers a wrong
      // account or a test purchase as a 200 `rejected` reason, not an error.
      if (errType === "ProtStoreClosed")
        return t`Prot isn't on sale in the app right now.`;
      if (errType === "ProtStoreProductUnknown")
        return t`That Prot pack isn't available.`;
      if (errType === "ProtStoreVerifyFailed")
        return t`We couldn't confirm this purchase with the store. Please try again.`;
      if (errType === "ProtStoreUnavailable")
        return t`In-app purchases aren't available right now. Please try again later.`;
      // A first publication of a device id removed from the account's
      // encryption (same lag pattern). The bridge also raises `deviceRemoved`,
      // whose modal offers to set this install up again as a new device.
      if (errType === "E2EEDeviceRemoved")
        return t`This device was removed from your account's encryption.`;
      // The server refused to remove a device another live install of this
      // account is using (same lag pattern). `disable()` normally catches
      // this before it wipes anything and offers the split instead.
      // A way of confirming an action that the server does not take for
      // this account or action (same lag pattern: the typed switch below
      // does not name it).
      if (errType === "DisallowedMFAMethod")
        return t`That way of confirming cannot be used here. Pick another one.`;
      if (errType === "E2EEDeviceHeldElsewhere")
        return t`This app shares its encryption identity with another of your apps. Turning encryption off here would turn it off there too. Make this app a separate device instead. Don't recognize the other app? Change your password, then remove it in Settings > Encryption on a device you trust.`;
      // An account with no confirmed email was refused an action that needs
      // one (same lag pattern). `action` says which; an action this build
      // does not know gets the general copy.
      if (errType === "EmailRequired") {
        const action = (err as { action?: unknown }).action;
        if (action === "join_server")
          return t`Confirm an email address to join this server. You can add one in Settings > Account Info.`;
        if (action === "friend_request_note")
          return t`Add and confirm an email to send a note to someone you don't share a server or group with. You can still send the request without a note.`;
        return t`Add and confirm an email address first.`;
      }
      // Guest access (same lag pattern).
      if (errType === "GuestsDisabled")
        return t`Guest access is turned off right now.`;
      // GuestCallEncrypted: the server sends it for every channel that is
      // not Open with guests allowed, Automatic ones included, and this text
      // has no channel to check. So it claims nothing about encryption; the
      // call card names it for Encrypted only channels (rtc/state.tsx).
      if (errType === "GuestNotAllowed" || errType === "GuestCallEncrypted")
        return t`Guests can't do that. Create your account to unlock everything.`;

      switch (err.type) {
        case "AlreadyFriends":
          return t`Already friends with this user.`;
        case "AlreadyInGroup":
          return t`You're already part of this group.`;
        case "AlreadyInServer":
          return t`You're already part of this server.`;
        case "AlreadyOnboarded":
          return t`Your user has already been created? Try logging in again or refreshing the app.`;
        case "AlreadyPinned":
          return t`This message is already pinned.`;
        case "AlreadySentRequest":
          return t`You've already sent a request to this user.`;
        case "Banned":
          return t`You are banned from this server.`;
        case "Blocked":
          return t`You have this user blocked.`;
        case "BlockedByOther":
          return t`This user has blocked you.`;
        case "BotIsPrivate":
          return t`This bot is private and can only be added by the creator.`;
        case "CannotEditMessage":
          return t`Cannot edit this message.`;
        case "CannotGiveMissingPermissions":
          return t`You cannot give yourself missing permissions.`;
        case "CannotJoinCall":
          return t`You cannot join this call.`;
        case "CannotRemoveYourself":
          return t`You cannot remove yourself.`;
        case "CannotReportYourself":
          return t`You cannot report yourself.`;
        case "CannotTimeoutYourself":
          return t`You cannot timeout yourself.`;
        case "DatabaseError":
          // Same message id as before, so translations still apply.
          return t`Database error, please contact support. (${databaseErrorDetail(err)})`;
        case "DiscriminatorChangeRatelimited":
          return t`Your discriminator change has been ratelimited, please try again later.`;
        case "DuplicateNonce":
          return t`This has already been sent.`;
        case "EmptyMessage":
          return t`This message is empty and has not been sent.`;
        case "FailedValidation":
          // Moderation validation codes (member timeout, audit log reason
          // header, audit log fetch). Any other code keeps the generic text.
          switch (err.error) {
            case "TimeoutOutOfRange":
              return t`Timeouts must end in the future and last at most 28 days.`;
            case "AuditLogReasonTooLong":
              return t`The reason can be at most 512 characters.`;
            case "UnknownAuditLogAction":
            case "InvalidAuditLogCursor":
              return t`Couldn't load the audit log. Try again.`;
          }
          return t`Something is wrong with your request, ${err.error}.`;
        case "FeatureDisabled":
          return t`This feature is currently disabled.`;
        case "FileTooLarge": {
          // Autumn sends the cap in bytes; the authifier-style `location`
          // field does not exist on its errors, so no fall-through to the
          // generic `type + location` arm (which rendered "FileTooLarge
          // undefined").
          const maxMB = Math.floor(errMax / 1_000_000);
          return maxMB > 0
            ? t`This file is too large (up to ${maxMB} MB).`
            : t`This file is too large.`;
        }
        case "FileTooSmall":
          return t`This file is empty.`;
        case "FileTypeNotAllowed":
          return t`This file type is not allowed.`;
        case "GroupTooLarge":
          return t`This group is too large, you can have up to ${err.max} users.`;
        case "ImageProcessingFailed":
          return t`Failed to process the image you provided.`;
        case "InternalError":
          // Autumn errors carry no `location`; don't render "(undefined)".
          return (err as { location?: string }).location
            ? t`An internal error occurred. (${err.location})`
            : t`An internal error occurred.`;
        case "InvalidCredentials":
          return t`Provided email or password is wrong.`;
        case "InvalidSession":
          return t`Please log in again.`;
        case "InvalidUsername":
          return t`This username is not allowed.`;
        case "IsElevated":
          return t`You can't do that to a member who has the same moderation permission.`;
        case "MissingPermission":
        case "MissingUserPermission":
          return t`You do not have permission to do this.`;
        case "NoEffect":
          return t`That action had no effect.`;
        case "NotElevated":
          return t`Your role ranking is too low to take this action.`;
        case "NotFound":
          return t`Could not find what you requested.`;
        case "ReachedMaximumBots":
          return t`You've reached your personal bot limit.`;
        case "UsernameTaken":
          return t`This username is already taken.`;
        case "TooManyEmoji":
          return t`You can't have more than ${err.max} emojis on this server.`;
        case "TooManyChannels":
          return t`You can't have more than ${err.max} channels on this server.`;
        case "TooManyRoles":
          return t`You can't have more than ${err.max} roles on this server.`;
        case "TooManyServers":
          return t`You can't be in more than ${err.max} servers, please leave one and try again.`;
        case "TooManyPendingFriendRequests":
          return t`You've sent too many friend requests, the maximum is ${err.max}`;
        case "PayloadTooLarge":
          return t`Your message is too long, please remove some characters and try again.`;
        case "ShortPassword":
          return t`The password is too short.`;
        case "LockedOut":
          return t`You have been locked out for entering a wrong password multiple times. Please wait a couple minutes and try again.`;
        case "CompromisedPassword":
          return t`This password has previously appeared in security leaks, please use another password.`;
        case "UnverifiedAccount":
          return t`This account is not activated! Please check your account's inbox and try again.`;
        case "CaptchaFailed":
          return t`The captcha check didn't go through. Please try again.`;
        case "TotpAlreadyEnabled":
          return t`Multi-factor authentication is already enabled for this account.`;

        // unreachable errors (in theory)
        case "InvalidFlagValue":
        case "InvalidOperation":
        case "InvalidProperty":
        case "InvalidRole":
        case "IsBot":
        case "IsNotBot":
        case "LabelMe":
        case "NoEmbedData":
        case "NotAuthenticated":
        case "NotFriends":
        case "NotInGroup":
        case "NotOwner":
        case "NotPinned":
        case "NotPrivileged":
        case "ProxyError":
        case "TooManyAttachments": // todo: maybe handle these:
        case "TooManyEmbeds":
        case "TooManyReplies": // ... to here
        case "UnknownAttachment":
        case "UnknownChannel":
        case "UnknownMessage":
        case "UnknownServer":
        case "UnknownUser":
        case "VosoUnavailable":
          return untranslatedErrorText(err);

        default:
          return t`Uncaught Stoat error: ${err.type}`;
      }
    }

    // pass-through pre-localised errors with new Error({ message: <> })
    if (
      (error as { message?: never } | undefined)?.message &&
      typeof (error as { message: never }).message === "string"
    ) {
      const message = (error as { message: string }).message.trim();
      if (message) return message;
    } else if (typeof error === "string") {
      //Strip HTML from string
      const p = document.createElement("html");
      p.innerHTML = error;
      p.querySelector("head")?.remove();
      p.querySelector("[role=contentinfo]")?.remove();
      error = p.textContent!.trim().replace(RE_BREAK, ". ");
    }

    return t`Something went wrong! ${error}`;
    // revert to `Try again later.` later
    // need to capture envelopes properly
  };
}
