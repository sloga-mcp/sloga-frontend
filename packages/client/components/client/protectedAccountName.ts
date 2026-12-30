/**
 * What a person is called where an owner decides who can read: the same on the
 * page and in the native window, so that both can be compared line by line.
 *
 * Always the account's own name, never a server nickname: anyone who may set
 * nicknames could make one person look like another.
 *
 * Pure: no Solid, SDK or bridge import, loadable by `node --test`.
 */
import { recoveryLabels } from "./protectedRecoveryLabels.ts";
import type { DisplayName } from "./protectedTextTypes.ts";

export interface AccountName {
  userId: string;
  /** The account's display name, or its username without one. */
  name: string;
  /** `username#discriminator`, without an `@`; null while not known. */
  username: string | null;
}

/** The parts of the SDK's `User` used here. */
interface Account {
  displayName?: string;
  username?: string;
  discriminator?: string;
}

/** Without the discriminator a username is not unique: then there is none. */
export function accountUsername(
  username: unknown,
  discriminator: unknown,
): string | null {
  return typeof username === "string" &&
    username !== "" &&
    typeof discriminator === "string" &&
    discriminator !== ""
    ? `${username}#${discriminator}`
    : null;
}

/** null: the app knows no name of this account; show the id alone. */
export function accountName(
  userId: string,
  user: Account | undefined,
): AccountName | null {
  const name = user?.displayName || user?.username;
  if (!name) return null;
  return {
    userId,
    name,
    username: accountUsername(user?.username, user?.discriminator),
  };
}

/**
 * `shown`, the name someone goes by where it is shown, and the account's
 * username, each as the native window would write it; null: nothing to show.
 * Anyone can take another person's name, so the username goes with it always,
 * not only where two names are the same.
 */
export function shownLabels(
  shown: string | null | undefined,
  user: Account | undefined,
): { name: string | null; username: string | null } {
  return recoveryLabels({
    name: shown || null,
    username: accountUsername(user?.username, user?.discriminator),
  });
}

/** The names of a native dialog. */
export function dialogNames(
  userIds: readonly string[],
  lookup: (userId: string) => Account | undefined,
): DisplayName[] {
  return userIds.flatMap((id) => {
    const who = accountName(id, lookup(id));
    if (who === null) return [];
    const { name, username } = who;
    return [{ user_id: id, name, ...(username === null ? {} : { username }) }];
  });
}
