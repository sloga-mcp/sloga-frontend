/**
 * Protected channels: the staff owner's one click (staff-owner plan D4, D9,
 * D10, D11; contract C5; addendum M2).
 *
 * A Sloga staff account that created a server may protect its channels
 * without Prot: the client grants the channel's entitlement itself, then runs
 * the ordinary protect. The server is the real gate (it refuses a staff
 * account that did not create the server, and a grant over a paid
 * entitlement); these rules only decide what the client offers and in which
 * order it calls.
 *
 * - `staffProtectAllowed`: whether the staff controls are shown (D11).
 * - `grantRequest`: the one grant request (`slot_cap` 100, the configured
 *   device cap).
 * - `grantUsable`: the grant's answer allows a protect only when it is an
 *   `Active` `AdminGrant` (M2: `slot_cap` is set on a row in any state).
 * - `staffGrantPrecheck`: the one click's first half (seats read, grant),
 *   also run alone when "Protect this channel" is pressed, so the server's
 *   "not the creator" refusal comes before the confirm and the seat picker.
 * - `protectAsStaffOwner`: seats read, grant, seats read again, protect. It
 *   stops before any sign when a rule above says no, so a native dialog is
 *   never shown for a channel that can't be protected.
 * - `staffOwnerNotice`: the members' "owner is Sloga staff" notice
 *   (D6), never shown to the owner itself.
 * - `deviceCapForProtect`: the genesis list's device cap (one copy; the
 *   settings page imports it).
 * - `staffProtectDeps`: the one click's requests over the client's API and
 *   the bridge, so every caller sends the same two (the seats GET and the
 *   grant PUT) and nothing else.
 * - `staffGrantPut`: the grant PUT as a raw request. The typed stoat-api
 *   client sends `{}` for a route its generated tables don't know (this one),
 *   so the body would be lost; a refusal becomes a structured server error.
 *
 * Pure module: no imports, no side effects, no key material, no user data.
 */

/** Seats every staff grant allows (the entitlement maximum, design 2.2). */
export const STAFF_GRANT_SLOT_CAP = 100;

/** A non-negative safe integer, else null (unknown; never 0). */
function capValue(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/**
 * Device cap for the genesis list: the entitlement's ceiling from the seats
 * read, else the server's advertised default (D13). Never invented: null
 * when neither is known.
 */
export function deviceCapForProtect(
  entitlementDeviceCap: unknown,
  defaultDeviceCap: unknown,
): number | null {
  return capValue(entitlementDeviceCap) ?? capValue(defaultDeviceCap);
}

/**
 * D11: the staff controls ("Protect" in Create Channel and Create Server,
 * the one-click Protect in channel settings) are shown only to the server's
 * owner, when that account is staff, the protected-channels flag is on and
 * this device can run the protected text plane. Every input must be
 * literally true.
 */
export function staffProtectAllowed(i: {
  isOwner: unknown;
  privileged: unknown;
  platformOpen: unknown;
  flagOn: unknown;
}): boolean {
  return (
    i.isOwner === true &&
    i.privileged === true &&
    i.platformOpen === true &&
    i.flagOn === true
  );
}

/**
 * The grant request for `channelId`. An id that is empty, `.` or `..` is
 * refused before any request: URL parsing would drop it or walk the path up
 * to another route.
 */
export function grantRequest(channelId: string): {
  method: "PUT";
  path: string;
  body: { slot_cap: number };
} {
  return {
    method: "PUT",
    path: channelPath(channelId, "protected_entitlement"),
    body: { slot_cap: STAFF_GRANT_SLOT_CAP },
  };
}

/** `/channels/<id>/<route>`, the id escaped and never empty, `.` or `..`. */
function channelPath(channelId: string, route: string): string {
  if (channelId === "" || channelId === "." || channelId === "..") {
    throw new Error("Not a channel id");
  }
  return `/channels/${encodeURIComponent(channelId)}/${route}`;
}

/** A paid entitlement (S5): a staff grant never replaces one. */
export function paidSource(source: unknown): boolean {
  return source === "Prot" || source === "Crowdfund";
}

/**
 * M2: the grant's answer (`v0::ChannelEntitlement`) allows a protect only
 * when it is an `Active` `AdminGrant`. A re-grant keeps an existing row's
 * state, so a Frozen or Grace row answers here and nothing is signed.
 */
export function grantUsable(answer: unknown): boolean {
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) {
    return false;
  }
  const a = answer as Record<string, unknown>;
  return a.state === "Active" && a.source === "AdminGrant";
}

/** Why the one click stopped before signing anything. */
export type StaffProtectStop =
  | "load_failed"
  | "paid_entitlement"
  | "not_creator"
  | "no_entitlement"
  | "no_device_cap";

/**
 * The server refused the grant because this staff account may not grant
 * without an MFA ticket here: it does not own this server, or did not
 * create it (`InvalidCredentials`), or is not staff (`NotPrivileged`).
 */
export function grantRefusedAsNotCreator(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { source?: unknown; type?: unknown };
  return (
    e.source === "server" &&
    (e.type === "InvalidCredentials" || e.type === "NotPrivileged")
  );
}

/** The seats read fields the one click uses. */
export interface StaffSeatsRead {
  entitlement_source?: unknown;
  entitlement_device_cap?: unknown;
}

export interface StaffProtectDeps {
  /** `GET /channels/:id/seats`, parsed; null when unreadable. */
  readSeats(channelId: string): Promise<StaffSeatsRead | null>;
  /** Sends `grantRequest(channelId)`; resolves the server's answer. */
  sendGrant(request: ReturnType<typeof grantRequest>): Promise<unknown>;
  /** The bridge's protect (`ProtectedUiApi.protect`). */
  protect(
    channelId: string,
    seats: string[],
    deviceCap: number,
    opts?: { withHistory: boolean; wipe: boolean },
  ): Promise<void>;
  /** The server's advertised default device cap (the flag), or null. */
  defaultDeviceCap: unknown;
}

/**
 * The one click's first half: seats read, a stop over a paid entitlement,
 * the grant and its answer. Resolves null when the grant is usable, else
 * the stop. Only the server knows whether this staff account created the
 * server, so its refusal is the answer; the settings page asks this before
 * the confirm and the seat picker (live test 2026-12-21: the refusal came
 * after both). The grant is an upsert of the same AdminGrant, so the one
 * click sends it again. Never signs.
 */
export async function staffGrantPrecheck(
  deps: Pick<StaffProtectDeps, "readSeats" | "sendGrant">,
  channelId: string,
): Promise<StaffProtectStop | null> {
  const before = await deps.readSeats(channelId);
  if (before === null) return "load_failed";
  if (paidSource(before.entitlement_source)) return "paid_entitlement";
  let answer: unknown;
  try {
    answer = await deps.sendGrant(grantRequest(channelId));
  } catch (err) {
    if (grantRefusedAsNotCreator(err)) return "not_creator";
    throw err;
  }
  return grantUsable(answer) ? null : "no_entitlement";
}

/**
 * Seats read, grant, seats read again, then the ordinary protect with
 * `seats` (`[]` = the owner alone) and `opts` as the caller gives them.
 * Resolves `{ ok: true }` once protected, or the stop that came before any
 * sign. A rejected read, grant or protect rejects with its own error, so the
 * caller shows it the way it shows any owner failure.
 */
export async function protectAsStaffOwner(
  deps: StaffProtectDeps,
  channelId: string,
  seats: string[],
  opts?: { withHistory: boolean; wipe: boolean },
): Promise<{ ok: true } | { ok: false; stop: StaffProtectStop }> {
  const stop = await staffGrantPrecheck(deps, channelId);
  if (stop !== null) return { ok: false, stop };
  // Read after the grant: the cap the server will enforce on the genesis
  const after = await deps.readSeats(channelId);
  if (after === null) return { ok: false, stop: "load_failed" };
  const deviceCap = deviceCapForProtect(
    after.entitlement_device_cap,
    deps.defaultDeviceCap,
  );
  if (deviceCap === null) return { ok: false, stop: "no_device_cap" };
  if (opts === undefined) {
    await deps.protect(channelId, seats, deviceCap);
  } else {
    await deps.protect(channelId, seats, deviceCap, opts);
  }
  return { ok: true };
}

/**
 * D6 (O4): the members' notice that the server's owner is a Sloga staff
 * account. Shown in a protected transcript only, when the owner is known to
 * be staff, and never to the owner itself (live test 2026-12-21: it is for
 * the members). Every input must be literal.
 *
 * In a Protected server its own answer decides too, and one that can't be had
 * is said ("not_told"); null: nothing to say, or not yet.
 */
export function staffOwnerNotice(i: {
  protectedTranscript: unknown;
  ownerId: unknown;
  selfId: unknown;
  ownerPrivileged: unknown;
  /** `channel.inPinnedServer`. */
  pinnedServer?: unknown;
  /** What `ownerStaffOf` says of the server. */
  ownerStaff?: unknown;
}): "staff" | "not_told" | null {
  if (i.protectedTranscript !== true) return null;
  if (i.pinnedServer === true) {
    const own = typeof i.selfId === "string" && i.ownerId === i.selfId;
    if (own) return null;
    if (i.ownerStaff === true || i.ownerPrivileged === true) return "staff";
    return i.ownerStaff === "not_told" ? "not_told" : null;
  }
  return typeof i.ownerId === "string" &&
    i.ownerId.length > 0 &&
    i.ownerId !== i.selfId &&
    i.ownerPrivileged === true
    ? "staff"
    : null;
}

/** A seats body as the one click reads it: an object, else null. */
export function staffSeatsOf(body: unknown): StaffSeatsRead | null {
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as StaffSeatsRead)
    : null;
}

/** The two requests of the one click, over the client's REST API. */
export interface StaffApi {
  get(path: string): Promise<unknown>;
  put(path: string, body: unknown): Promise<unknown>;
}

/** What a raw request needs: the API base, the session headers, fetch. */
export interface StaffTransport {
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** No trailing slash; paths start with `/`. */
  apiBase: string;
  headers(): Record<string, string>;
}

/**
 * The grant PUT as a raw JSON request. Resolves the parsed answer; a
 * failed request rejects `{ source: "transport" }`, a refusal
 * `{ source: "server", status, type, body }` (the shape the protected
 * notice mapping reads). Never the response text as a bare string.
 */
export function staffGrantPut(t: StaffTransport): StaffApi["put"] {
  return async (path, body) => {
    let response: Response;
    try {
      response = await t.fetch(`${t.apiBase}${path}`, {
        method: "PUT",
        headers: t.headers(),
        body: JSON.stringify(body),
      });
    } catch {
      throw { source: "transport" };
    }
    const text = await response.text().catch(() => "");
    let parsed: unknown = null;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const type =
        typeof parsed === "object" && parsed !== null
          ? (parsed as { type?: unknown }).type
          : undefined;
      throw { source: "server", status: response.status, type, body: parsed };
    }
    return parsed;
  };
}

/** The bridge calls the one click needs (`ProtectedUiApi`). */
export interface StaffProtectBridge {
  protect: StaffProtectDeps["protect"];
  protectedFlag(): { defaultDeviceCap: unknown };
}

/**
 * The one click's dependencies: the seats GET (read-only), the grant PUT
 * built by `grantRequest`, and the bridge's protect. The flag's default
 * device cap is read once, when the click starts.
 */
export function staffProtectDeps(
  api: StaffApi,
  bridge: StaffProtectBridge,
): StaffProtectDeps {
  return {
    readSeats: async (channelId) =>
      staffSeatsOf(await api.get(channelPath(channelId, "seats"))),
    sendGrant: (request) => api.put(request.path, request.body),
    protect: (channelId, seats, deviceCap, opts) =>
      opts === undefined
        ? bridge.protect(channelId, seats, deviceCap)
        : bridge.protect(channelId, seats, deviceCap, opts),
    defaultDeviceCap: bridge.protectedFlag().defaultDeviceCap,
  };
}

/**
 * The `opts` a create flow passes (D9): with the server's history setting
 * on, "protect with history" (a channel nobody wrote in yet falls back to a
 * plain genesis; one somebody wrote in keeps those messages as visible
 * earlier messages). Never a wipe. Off: the S1 protect, which a channel
 * with messages refuses.
 */
export function createFlowProtectOpts(
  historySetting: unknown,
): { withHistory: true; wipe: false } | undefined {
  return historySetting === true
    ? { withHistory: true, wipe: false }
    : undefined;
}
