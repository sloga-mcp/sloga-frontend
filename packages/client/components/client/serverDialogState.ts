/**
 * What a dialog about a server goes by while the server can go under it: from
 * the moment a server is deleted or left its object is empty, and its name,
 * kind and rights can't be read any more.
 */
import { createMemo, createSignal } from "solid-js";

import type { Server, ServerMember } from "stoat.js";

/** The last value there was, `first` until there is one. */
export function lastKnown<T>(
  read: () => T | null | undefined,
  first: T,
): () => T {
  return createMemo((was: T): T => read() ?? was, first);
}

type Named = Pick<Server, "name" | "protectedMode">;

/** The server's name and whether it is a Protected one, to the end. */
export function serverDialogView(server: () => Named) {
  const name = lastKnown(() => server().name, "");
  const isProtected = createMemo(
    (was: boolean) => was || server().protectedMode === true,
    false,
  );
  return { name, isProtected };
}

/** White space at the ends doesn't count, and more in a row counts once. */
const squashed = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The field a server's name has to be typed into before it is deleted. */
export function typedNameForm(name: () => string) {
  const [typed, setTyped] = createSignal("");
  const matches = () => {
    const wanted = squashed(name());
    return wanted !== "" && squashed(typed()) === wanted;
  };
  return { typed, setTyped, matches };
}

/**
 * What a new channel's list needs to know of a member. Members are still held
 * after their server went, but their rights there can't be worked out then.
 */
export function seatMember(
  server: Server,
  member: ServerMember | undefined,
): { canView: boolean; bot: boolean } | undefined {
  if (!server.$exists || !member) return undefined;
  return {
    canView: member.hasPermission(server, "ViewChannel"),
    bot: !!member.user?.bot,
  };
}
