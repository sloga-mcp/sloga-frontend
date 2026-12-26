// Replay of the app's owner recovery run, and of its change of who can see
// older messages, against the REAL engine: the real
// manager with the real owner and message flows, each device's native side a
// process of the engine (`recover_replay.rs` in the Android binding's tests,
// JSON lines over stdin/stdout) and the server an in-memory stand-in whose
// rules are copied from the server source (each cited as file:line of
// `crates/` in the backend tree).
//
// Run by `replay-gate.sh`, which builds the engine process and sets
// SLOGA_REPLAY_HARNESS_BIN. Without the variable every test here is skipped;
// with it set and the file missing they fail.
//   node --test --conditions=browser components/client/protectedRecoveryReplay.test.ts
//
// What the stand-in does not model is listed above `class Server`.
import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  spawn,
} from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { after, test } from "node:test";

import type {
  MlsCommitInfo,
  MlsJoinRequest,
  MlsMemberDevice,
  MlsPublishKeyPackages,
} from "./e2ee";
import { HISTORY_UPDATE_TRIES, ProtectedTextManager } from "./protectedText.ts";
import { textGroupId } from "./protectedTextIds.ts";
import {
  _resetMessageFlowsForTest,
  decryptRow,
  encryptAndSend,
  markerForError,
} from "./protectedTextMessages.ts";
import {
  _resetOwnerFlowsForTest,
  cancelPendingSeats,
  moveOwnerKey,
  pendingSeats,
  protect,
  recoverOwnership,
  recoveryFlows,
  setHistory,
  setSeats,
  signOwnerDevices,
} from "./protectedTextOwner.ts";
import type {
  GroupOps,
  HistoryLinkWire,
  ProtectedChannelView,
  ProtectedMessageRow,
  ProtectedMessageView,
  ProtectedRecoveryPort,
  ProtectedSeatsResponse,
  ProtectedTextGroupResponse,
  ProtectedTextManagerDeps,
  ProtectedTextPort,
  RecoveryResult,
  RecoveryReviewer,
  SignedAuthority,
  SignedHandover,
  TextApiResponse,
  TextChannelState,
  TextCommand,
  TextCommandArgs,
  TextCommandResult,
  TextEncrypted,
  TextEnvelope,
  TextLogIds,
  TextRecoveryCommandArgs,
  TextRecoveryCommandResult,
  TextRecoveryFlowCommand,
} from "./protectedTextTypes";

const BIN = process.env.SLOGA_REPLAY_HARNESS_BIN ?? "";
const SKIP =
  BIN === ""
    ? "SLOGA_REPLAY_HARNESS_BIN is not set (replay-gate.sh builds the engine process and sets it)"
    : false;

const CH = "01J9Z3K4M5N6P7Q8R9S0T1V2W3";
const SERVER = "01J9Z3K4M5N6P7Q8R9S0T1V2S0";
const OWNER = "01HZXAAAAAAAAAAAAAAAAAAAAA";
const MEMBER = "01HZXBBBBBBBBBBBBBBBBBBBBB";
/** Seated only by the scenario that adds somebody later. */
const NEWCOMER = "01HZXCCCCCCCCCCCCCCCCCCCCC";
const CAP = 5;
const PREFIX = "@@replay ";
/** How long a scenario waits for the devices to settle. */
const SETTLE_MS = 60_000;

const DEPS: ProtectedTextManagerDeps = {
  owner: {
    protect,
    setSeats,
    signOwnerDevices,
    moveOwnerKey,
    pendingSeats,
    cancelPendingSeats,
    recoverOwnership,
    setHistory,
    recovery: recoveryFlows,
  },
  messages: { encryptAndSend, decryptRow, markerForError },
  requestBackupRefresh: () => undefined,
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

// ---------------------------------------------------------------------------
// The engine process
// ---------------------------------------------------------------------------

type Waiter = { resolve: (v: unknown) => void; reject: (e: unknown) => void };

const engines = new Set<Engine>();

/** One device's native side: the real engine, in its own process. */
class Engine {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #waiting = new Map<number, Waiter>();
  #next = 1;
  #stderr = "";
  readonly ready: Promise<string[]>;

  constructor() {
    this.#child = spawn(
      BIN,
      ["--ignored", "--exact", "replay_harness", "--nocapture"],
      { env: { ...process.env, SLOGA_REPLAY_HARNESS: "1" } },
    );
    engines.add(this);
    this.ready = new Promise<string[]>((resolve, reject) => {
      this.#waiting.set(0, {
        resolve: (v) =>
          resolve(isRecord(v) ? (v.commands as string[]) : ([] as string[])),
        reject,
      });
    });
    this.#child.stderr.on("data", (chunk: Buffer) => {
      this.#stderr = (this.#stderr + chunk.toString()).slice(-4000);
    });
    createInterface({ input: this.#child.stdout }).on("line", (line) => {
      if (!line.startsWith(PREFIX)) return;
      const answer: unknown = JSON.parse(line.slice(PREFIX.length));
      if (!isRecord(answer) || typeof answer.id !== "number") return;
      const waiter = this.#waiting.get(answer.id);
      if (waiter === undefined) return;
      this.#waiting.delete(answer.id);
      if ("err" in answer) waiter.reject(answer.err);
      else waiter.resolve(answer.ok);
    });
    const gone = (why: string) => {
      const error = new Error(`engine process ${why}: ${this.#stderr}`);
      for (const waiter of this.#waiting.values()) waiter.reject(error);
      this.#waiting.clear();
    };
    this.#child.on("error", (e) => gone(`did not start (${e.message})`));
    this.#child.on("exit", (code) => gone(`ended (${code})`));
  }

  /** One command; rejects with the engine's own error object. */
  call<T = unknown>(cmd: string, args: unknown = {}): Promise<T> {
    const id = this.#next++;
    return new Promise<T>((resolve, reject) => {
      this.#waiting.set(id, { resolve: (v) => resolve(v as T), reject });
      this.#child.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`);
    });
  }

  stop(): void {
    engines.delete(this);
    this.#child.stdin.end();
  }
}

after(() => {
  for (const engine of [...engines]) engine.stop();
});

// ---------------------------------------------------------------------------
// The server stand-in
// ---------------------------------------------------------------------------

/** One registered device, as the identity directory serves it. */
interface Listing {
  device_id: string;
  protocol_version: number;
  ed25519_key: string;
  curve25519_key: string;
  signature: string;
}

interface StoredList {
  version: number;
  body: string;
  signature: string;
  signer_user_id: string;
  signer_device_id: string;
  authority?: SignedAuthority;
  handovers: SignedHandover[];
  /** Statements at or below it no longer admit anybody. */
  handover_floor: number;
}

interface Group {
  id: string;
  generation: number;
  open: boolean;
  superseded_by: string | null;
  current_epoch: number;
  created_by: MlsMemberDevice;
  members: MlsMemberDevice[];
  member_added: {
    user_id: string;
    device_id: string;
    epoch: number;
    at: string;
  }[];
  commits: MlsCommitInfo[];
  intents: (MlsJoinRequest & { created_at: string })[];
}

interface Caller {
  userId: string;
  deviceId: string;
}

interface ListBody {
  format: 1 | 2;
  channelId: string;
  version: number;
  deviceCap: number;
  signerUserId: string;
  signerDeviceId: string;
  seats: string[];
  authoritySha256: string | null;
  groupSalt: string | null;
}

function refusal(status: number, type: string, more: object = {}) {
  return { status, resetAfterMs: null, body: { type, ...more } };
}

function invalid(error: string): TextApiResponse {
  return refusal(400, "FailedValidation", { error });
}

function ok(body: unknown = {}): TextApiResponse {
  return { status: 200, resetAfterMs: null, body };
}

/** `SeatListBody::parse` (core/database/.../protected_channels/model.rs:719). */
function parseList(body: string): ListBody | null {
  const lines = body.split("\n");
  const v2 = lines[0] === "sloga-seat-list-v2";
  if (lines.length !== (v2 ? 14 : 9)) return null;
  if (lines[1] !== (v2 ? "v:2" : "v:1")) return null;
  const field = (index: number, label: string): string | null =>
    lines[index].startsWith(`${label}:`)
      ? lines[index].slice(label.length + 1)
      : null;
  const channelId = field(2, "channel_id");
  const version = Number(field(3, "version"));
  const deviceCap = Number(field(4, "device_cap"));
  const signerUserId = field(6, "signer_user_id");
  const signerDeviceId = field(7, "signer_device_id");
  const seats = field(8, "seats");
  if (
    channelId === null ||
    signerUserId === null ||
    signerDeviceId === null ||
    seats === null ||
    !Number.isInteger(version) ||
    !Number.isInteger(deviceCap)
  ) {
    return null;
  }
  return {
    format: v2 ? 2 : 1,
    channelId,
    version,
    deviceCap,
    signerUserId,
    signerDeviceId,
    seats: seats === "" ? [] : seats.split(","),
    authoritySha256: v2 ? field(9, "authority") || null : null,
    groupSalt: v2 ? field(13, "group_salt") : null,
  };
}

/** `HandoverBody::parse` (model.rs:985): the fields the rules read. */
function parseHandover(body: string): Record<string, string> | null {
  const lines = body.split("\n");
  if (lines.length !== 10 || lines[1] !== "v:1") return null;
  const out: Record<string, string> = {};
  for (const line of lines.slice(2)) {
    const at = line.indexOf(":");
    if (at < 0) return null;
    out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}

/** `verify_strict` under a b64 (unpadded) Ed25519 key (model.rs:1874). */
function signedBy(key: string, body: string, signature: string): boolean {
  try {
    const raw = Buffer.from(key, "base64");
    if (raw.length !== 32) return false;
    const spki = Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      raw,
    ]);
    return verify(
      null,
      Buffer.from(body, "utf8"),
      createPublicKey({ key: spki, format: "der", type: "spki" }),
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}

/** `text_group_id_v2` (model.rs:1560-1598). */
function textGroupIdV2(channelId: string, generation: number, salt: string) {
  const field = (bytes: Buffer) => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  const g = Buffer.alloc(8);
  g.writeBigUInt64BE(BigInt(generation));
  return sha256Hex(
    Buffer.concat([
      field(Buffer.from("sloga-text-group-v2")),
      field(Buffer.from(channelId)),
      g,
      field(Buffer.from(salt, "hex")),
    ]),
  );
}

/**
 * The server, for one protected channel of one server. `recovery_signer_rule`
 * is on. Rules are the real ones where a file:line is given.
 *
 * NOT modelled (each would have to be checked against the real server):
 * - session binding beyond "the caller is the device it names", rate limits,
 *   entitlement states, the growth flag, cooldowns, staff and bot rules;
 * - the stored `signer_lost` mark on a group and its clearing
 *   (model.rs:2945): a lost signer is only derived from the directory, as
 *   `text_group.rs:164` does for the signer user;
 * - the v2 authority rules (`check_seat_list_authority`, model.rs:2577) and
 *   the format rule (model.rs:2518) beyond "a v2 list needs `formats_v2` or a
 *   stored v2 list";
 * - a commit's own checks (its binding to the list, who may be added or
 *   removed, pending removals): only the epoch race is decided;
 * - what the server checks of a history link before it stores one
 *   (delta/src/routes/mls/history_links.rs:141): the writer, its signature,
 *   and that the epochs it joins were visible ones, so the refusal of a link
 *   out of a hidden epoch is seen here on the devices alone;
 * - the stored Welcome route, messages and the audit log.
 */
class Server {
  readonly users = new Set<string>([OWNER, MEMBER, NEWCOMER]);
  readonly identities = new Map<string, Map<string, Listing>>();
  readonly keyPackages = new Map<string, MlsPublishKeyPackages>();
  readonly devices = new Map<string, Device>();
  readonly groups = new Map<string, Group>();
  readonly seated = new Set<string>();
  readonly links: HistoryLinkWire[] = [];
  list: StoredList | null = null;
  formatsV2 = false;
  historySetting = false;
  /** Every list write that changed the stored row. */
  listWrites = 0;
  seq = 0;

  // Fault knobs.
  /** The next N seat PUTs land and their answer is lost. */
  loseSeatAnswers = 0;
  /** Group creates are lost before they reach the server. */
  dropCreates = false;
  /** Seat PUTs are answered 200 and kept aside instead of stored. */
  swallowSeatPuts = false;
  swallowed: { caller: Caller; body: unknown; reason: string | null }[] = [];
  /** What `GET .../seats` serves instead of the stored list. */
  serveInstead: StoredList | null = null;

  register(userId: string, keys: Listing, packages: MlsPublishKeyPackages) {
    const own = this.identities.get(userId) ?? new Map<string, Listing>();
    own.set(keys.device_id, keys);
    this.identities.set(userId, own);
    this.keyPackages.set(keys.device_id, structuredClone(packages));
  }

  /** The device is gone from the account: its directory row with it. */
  removeDevice(userId: string, deviceId: string): void {
    this.identities.get(userId)?.delete(deviceId);
    this.keyPackages.delete(deviceId);
    this.devices.delete(deviceId);
  }

  listing(userId: string): Listing[] {
    return [...(this.identities.get(userId)?.values() ?? [])];
  }

  openGroup(): Group | null {
    for (const group of this.groups.values()) if (group.open) return group;
    return null;
  }

  #stamp(): string {
    return new Date().toISOString();
  }

  #changed(scope: string[]): void {
    for (const device of this.devices.values()) {
      device.manager.onChannelChanged(CH, scope);
    }
  }

  handle(
    caller: Caller,
    method: string,
    path: string,
    body: unknown,
    reason: string | null,
  ): TextApiResponse {
    if (!this.identities.get(caller.userId)?.has(caller.deviceId)) {
      return refusal(401, "InvalidSession");
    }
    const route = `${method} ${path}`;
    if (route === `GET /channels/${CH}`) {
      return ok({ _id: CH, server: SERVER, protected: this.list !== null });
    }
    if (route === `GET /channels/${CH}/seats`) return this.#seats();
    if (route === `PUT /channels/${CH}/protect`) {
      const data = isRecord(body) ? body.seat_list : null;
      return this.#putList(caller, data, true, reason);
    }
    if (route === `PUT /channels/${CH}/seats`) {
      if (this.swallowSeatPuts) {
        this.swallowed.push({ caller, body: structuredClone(body), reason });
        return ok();
      }
      const answer = this.#putList(caller, body, false, reason);
      if (answer.status === 200 && this.loseSeatAnswers > 0) {
        this.loseSeatAnswers -= 1;
        throw new Error("the answer was lost");
      }
      return answer;
    }
    if (route === `GET /mls/channels/${CH}/text_group`) {
      return this.#textGroup(caller);
    }
    if (route === "POST /mls/groups") {
      if (this.dropCreates) throw new Error("the create was lost");
      return this.#createGroup(caller, body);
    }
    if (route === "PUT /mls/key_packages") {
      this.keyPackages.set(
        caller.deviceId,
        structuredClone(body) as MlsPublishKeyPackages,
      );
      return ok();
    }
    if (route === "POST /mls/key_packages/claim") return this.#claim(body);
    const m = /^\/mls\/groups\/([0-9a-f]{64})\/(.+)$/.exec(path);
    if (m !== null) {
      const group = this.groups.get(m[1]);
      if (group === undefined) return refusal(404, "NotFound");
      if (method === "POST" && m[2] === "join_intent") {
        return this.#joinIntent(caller, group, body);
      }
      if (method === "POST" && m[2] === "commits") {
        return this.#commit(caller, group, body);
      }
      const from = /^commits\?from_epoch=(\d+)$/.exec(m[2]);
      if (method === "GET" && from !== null) {
        return ok({
          commits: group.commits.filter((c) => c.epoch >= Number(from[1])),
          current_epoch: group.current_epoch,
        });
      }
      const holder = /^history_links\/(\d+)(?:\?contest=true)?$/.exec(m[2]);
      if (method === "PUT" && holder !== null) {
        return this.#putLink(caller, group, Number(holder[1]), body);
      }
      const page = /^history_links\?(?:before=(\d+)&)?limit=(\d+)$/.exec(m[2]);
      if (method === "GET" && page !== null) {
        return this.#linkPage(caller, group, page[1], Number(page[2]));
      }
    }
    return refusal(404, "NotFound");
  }

  /** `put_text_history_link` (delta/src/routes/mls/history_links.rs:117). */
  #putLink(
    caller: Caller,
    group: Group,
    epoch: number,
    data: unknown,
  ): TextApiResponse {
    const link = data as HistoryLinkWire;
    if (link.group_id !== group.id || link.epoch !== epoch) {
      return invalid("history_link.group_id and epoch must equal the path");
    }
    if (!this.historySetting) return refusal(400, "FeatureDisabled");
    if (!this.seated.has(caller.userId)) return refusal(403, "NotSeated");
    if (epoch > group.current_epoch) {
      return invalid("history_link.epoch is past the group's current epoch");
    }
    const own = (l: HistoryLinkWire) =>
      l.group_id === link.group_id &&
      l.epoch === link.epoch &&
      l.writer_device_id === link.writer_device_id;
    if (this.links.some(own)) return refusal(409, "HistoryLinkExists");
    this.links.push(link);
    return { status: 204, resetAfterMs: null, body: null };
  }

  /**
   * `fetch_text_history_links` (history_links.rs:197): newest holder first,
   * and an epoch that does not fit whole is left to the next page.
   */
  #linkPage(
    caller: Caller,
    group: Group,
    before: string | undefined,
    limit: number,
  ): TextApiResponse {
    if (!this.seated.has(caller.userId)) return refusal(403, "NotSeated");
    const rows = this.links
      .filter(
        (l) =>
          l.group_id === group.id &&
          (before === undefined || l.epoch < Number(before)),
      )
      .sort((x, y) => y.epoch - x.epoch);
    const cut = rows[limit]?.epoch;
    const links = structuredClone(
      cut === undefined ? rows : rows.filter((l) => l.epoch > cut),
    );
    return ok({ links, next_before: links.at(-1)?.epoch });
  }

  /** Apply the seat PUTs kept aside by `swallowSeatPuts`, in order. */
  applySwallowed(): TextApiResponse[] {
    const kept = this.swallowed;
    this.swallowed = [];
    return kept.map((p) => this.#putList(p.caller, p.body, false, p.reason));
  }

  #seats(): TextApiResponse {
    const list = this.serveInstead ?? this.list;
    const open = this.openGroup();
    const answer: ProtectedSeatsResponse = {
      list:
        list === null
          ? null
          : {
              version: list.version,
              body: list.body,
              signature: list.signature,
              signer_user_id: list.signer_user_id,
              signer_device_id: list.signer_device_id,
              ...(list.authority ? { authority: list.authority } : {}),
              handovers: structuredClone(list.handovers),
            },
      as_of_epoch: open?.current_epoch ?? null,
      as_of_group_id: open?.id ?? null,
      as_of_generation: open?.generation ?? null,
      entitlement_device_cap: CAP,
      slot_cap: 10,
      device_cap: list === null ? null : (parseList(list.body)?.deviceCap ?? 0),
      seats_used: this.seated.size,
      seats: [...this.seated].sort().map((user_id) => ({
        user_id,
        seated_at: "2026-01-01T00:00:00.000Z",
      })),
      cooling: [],
    };
    return ok(answer);
  }

  /**
   * `PUT .../protect` and `PUT .../seats`: the route's checks
   * (delta/src/routes/channels/protected_seat_validation.rs:112) and the
   * planner's (core/database/.../protected_channels/model.rs:2086).
   */
  #putList(
    caller: Caller,
    data: unknown,
    genesis: boolean,
    reason: string | null,
  ): TextApiResponse {
    if (
      !isRecord(data) ||
      typeof data.body !== "string" ||
      typeof data.signature !== "string" ||
      typeof data.signer_device_id !== "string"
    ) {
      return invalid("seat list");
    }
    const body = parseList(data.body);
    if (body === null) return invalid("seat list context or format version");
    // protected_seat_validation.rs:128-135
    if (body.channelId !== CH) {
      return invalid("seat list channel_id does not match the channel");
    }
    if (body.signerDeviceId !== data.signer_device_id) {
      return invalid("signer_device_id does not match the seat list body");
    }
    // protected_seat_validation.rs:140-144, 320
    if (caller.userId !== OWNER || body.signerUserId !== caller.userId) {
      return refusal(403, "NotOwner");
    }
    const own = this.identities.get(caller.userId);
    const signer = own?.get(body.signerDeviceId);
    if (signer === undefined) return invalid("signer device is not registered");
    if (caller.deviceId !== body.signerDeviceId) {
      return refusal(401, "InvalidSession");
    }
    // protected_seat_validation.rs:147-149
    if (!signedBy(signer.ed25519_key, data.body, data.signature)) {
      return invalid("seat list signature");
    }
    // protected_seat_validation.rs:152-154
    if (genesis && data.handover !== undefined && data.handover !== null) {
      return invalid("the genesis seat list carries no handover");
    }
    const stored = this.list;
    // model.rs:2112-2136: the version rule; the same bytes again are a
    // stored success with no writes
    if (genesis) {
      if (
        stored !== null &&
        stored.version === 1 &&
        stored.body === data.body &&
        stored.signature === data.signature
      ) {
        return ok({ unchanged: true });
      }
      if (stored !== null) return invalid("channel already has a seat list");
      if (body.version !== 1) {
        return invalid("genesis seat list must be version 1");
      }
    } else {
      if (stored === null) return invalid("channel has no seat list");
      if (stored.body === data.body && stored.signature === data.signature) {
        return ok({ unchanged: true });
      }
      if (body.version !== stored.version + 1) {
        return invalid("seat list version must be stored version + 1");
      }
    }
    const storedV2 = stored?.body.startsWith("sloga-seat-list-v2") === true;
    if (body.format === 1 ? storedV2 : !storedV2 && !this.formatsV2) {
      return invalid("seat list format");
    }
    // protected_seat_validation.rs:346-350, 249-251
    if (body.seats.some((user) => !this.users.has(user))) {
      return invalid("seat list names an unknown user");
    }
    if (body.deviceCap === 0 || body.deviceCap > CAP) {
      return invalid("seat list device_cap exceeds the entitlement");
    }
    const open = this.openGroup();
    if (!genesis) {
      // model.rs:2178-2184
      const holdsLeaf = open?.members.some(
        (m) =>
          m.user_id === body.signerUserId &&
          m.device_id === body.signerDeviceId,
      );
      if (open !== null && !holdsLeaf) {
        return invalid("seat list signer device holds no leaf");
      }
    }
    // model.rs:2196-2224: who may land the next list, and the handover floor
    let floor = stored?.handover_floor ?? 0;
    if (stored !== null) {
      const c = this.#continuity(stored, body.signerDeviceId, signer);
      if (
        stored.signer_user_id === body.signerUserId &&
        !(
          c.storedSigner ||
          c.handoverTarget ||
          (c.otherDevice && c.signerLost)
        )
      ) {
        return refusal(403, "NotOwner");
      }
      if (!c.storedSigner && !c.handoverTarget) floor = stored.handovers.length;
    }
    // model.rs:2283-2291, 2898-2903
    const released = [...this.seated].filter((u) => !body.seats.includes(u));
    if (released.length > 0 && (reason === null || reason.trim() === "")) {
      return refusal(400, "RemovalReasonRequired");
    }
    // protected_seat_validation.rs:400-444, model.rs:2394-2408
    const handovers = structuredClone(stored?.handovers ?? []);
    if (isRecord(data.handover)) {
      const statement =
        typeof data.handover.body === "string"
          ? parseHandover(data.handover.body)
          : null;
      const signature = data.handover.signature;
      if (statement === null || typeof signature !== "string") {
        return invalid("handover context or format version");
      }
      if (statement.channel_id !== CH) {
        return invalid("handover channel_id does not match the channel");
      }
      if (statement.from_user_id !== body.signerUserId) {
        return invalid("handover is not from the seat list signer");
      }
      if (statement.from_device_id !== body.signerDeviceId) {
        return invalid("handover is not from the seat list signer device");
      }
      if (statement.from_identity_key !== signer.ed25519_key) {
        return invalid(
          "handover from_identity_key is not the signer device key",
        );
      }
      const handoverBody = data.handover.body as string;
      if (!signedBy(signer.ed25519_key, handoverBody, signature)) {
        return invalid("handover signature");
      }
      if (statement.to_user_id !== statement.from_user_id) {
        return invalid("handover to another user");
      }
      const target = own?.get(statement.to_device_id);
      if (target === undefined) {
        return invalid("handover target device is not registered");
      }
      if (statement.to_identity_key !== target.ed25519_key) {
        return invalid("handover to_identity_key is not the target device key");
      }
      handovers.push({ body: handoverBody, signature });
    }
    this.list = {
      version: body.version,
      body: data.body,
      signature: data.signature,
      signer_user_id: body.signerUserId,
      signer_device_id: body.signerDeviceId,
      ...(isRecord(data.authority)
        ? { authority: data.authority as unknown as SignedAuthority }
        : {}),
      handovers,
      handover_floor: floor,
    };
    this.seated.clear();
    for (const user of body.seats) this.seated.add(user);
    this.listWrites += 1;
    // protected_seat_validation.rs:466-472
    this.#changed(["seats"]);
    return ok({ unchanged: false });
  }

  /** `signer_continuity` (model.rs:1929-1985), without a stored authority. */
  #continuity(stored: StoredList, deviceId: string, device: Listing) {
    const own = this.identities.get(stored.signer_user_id);
    // model.rs:1904-1915
    const last =
      stored.authority === undefined &&
      stored.handovers.length > stored.handover_floor
        ? parseHandover(stored.handovers[stored.handovers.length - 1].body)
        : null;
    const target =
      last !== null &&
      last.channel_id === CH &&
      last.from_user_id === stored.signer_user_id &&
      last.from_device_id === stored.signer_device_id &&
      last.to_user_id === stored.signer_user_id &&
      signedBy(last.from_identity_key, stored.body, stored.signature)
        ? last
        : null;
    return {
      storedSigner:
        stored.signer_device_id === deviceId &&
        signedBy(device.ed25519_key, stored.body, stored.signature),
      handoverTarget:
        target !== null &&
        target.to_device_id === deviceId &&
        target.to_identity_key === device.ed25519_key,
      signerLost: own?.has(stored.signer_device_id) !== true,
      otherDevice: stored.signer_device_id !== deviceId,
    };
  }

  /** `GET /mls/channels/:id/text_group` (delta/src/routes/mls/text_group.rs:88). */
  #textGroup(caller: Caller): TextApiResponse {
    const open = this.openGroup();
    if (open === null || !this.seated.has(caller.userId)) {
      return refusal(404, "NotFound");
    }
    const answer: ProtectedTextGroupResponse = {
      group_id: open.id,
      channel_id: CH,
      generation: open.generation,
      current_epoch: open.current_epoch,
      members: structuredClone(open.members),
      pending_removals: [],
      member_added: structuredClone(open.member_added),
      join_requests: open.intents
        .filter((i) => this.seated.has(i.user_id))
        .map((i) => ({
          user_id: i.user_id,
          device_id: i.device_id,
          generation: i.generation,
          key_package_ref: i.key_package_ref,
          signature: i.signature,
          issued_at: i.issued_at,
          created_at: i.created_at,
          rejoin: false,
        })),
      pending_device_removals: [],
    };
    // text_group.rs:164-195: the signer user learns that the list's signer
    // device has no directory row
    const list = this.list;
    if (
      list !== null &&
      list.signer_user_id === caller.userId &&
      this.identities.get(caller.userId)?.has(list.signer_device_id) !== true
    ) {
      answer.signer_lost = {
        user_id: list.signer_user_id,
        device_id: list.signer_device_id,
        cause: "device_revoked",
        at: this.#stamp(),
      };
    }
    return ok(answer);
  }

  /**
   * `POST /mls/groups` for a Text group
   * (delta/src/routes/mls/groups_create.rs:206) and the driver's arbitration
   * (core/database/.../protected_channels/ops/reference.rs:640).
   */
  #createGroup(caller: Caller, data: unknown): TextApiResponse {
    if (
      !isRecord(data) ||
      typeof data.group_id !== "string" ||
      typeof data.device_id !== "string"
    ) {
      return invalid("invalid group id");
    }
    const supersedes =
      typeof data.supersedes === "string" ? data.supersedes : null;
    // groups_create.rs:361-391
    if (supersedes === data.group_id) {
      return invalid("a group cannot supersede itself");
    }
    if (typeof data.generation !== "number") {
      return invalid("a text group needs a generation");
    }
    const generation = data.generation;
    if (supersedes === null && generation !== 0) {
      return invalid("a first text group is generation 0");
    }
    // groups_create.rs:241-250
    const list = this.list;
    if (list === null || !this.seated.has(caller.userId)) {
      return refusal(400, "InvalidOperation");
    }
    const parsed = parseList(list.body);
    if (parsed === null) return invalid("seat list context or format version");
    if (parsed.format === 2 && !(Number(data.protocol) >= 2)) {
      return refusal(400, "ProtectedClientOutdated", { min: 2 });
    }
    // groups_create.rs:425-445: v2 with the STORED list's salt, else v1
    const derived =
      parsed.groupSalt === null
        ? V1_IDS.get(generation)
        : textGroupIdV2(CH, generation, parsed.groupSalt);
    if (data.group_id !== derived) {
      return invalid("group id does not derive from the channel and generation");
    }
    // groups_create.rs:253-255
    if (list.signer_user_id !== caller.userId) return refusal(403, "NotOwner");
    // groups_create.rs:658-687
    const superseded = supersedes === null ? null : this.groups.get(supersedes);
    if (supersedes !== null) {
      if (superseded === undefined || superseded === null) {
        return invalid("superseded group is not a text group of this channel");
      }
      if (superseded.generation + 1 !== generation) {
        return invalid(
          "successor generation must be the superseded generation + 1",
        );
      }
    }
    // groups_create.rs:477-559, rule on
    const own = this.identities.get(caller.userId);
    const signer = own?.get(list.signer_device_id);
    const device = own?.get(data.device_id);
    if (device === undefined || caller.deviceId !== data.device_id) {
      return invalid("creating device is not registered");
    }
    if (data.device_id === list.signer_device_id) {
      if (!signedBy(device.ed25519_key, list.body, list.signature)) {
        return refusal(403, "NotOwner");
      }
    } else {
      // Another device creates only a successor, only while the signer
      // device is lost, and never a first group (model.rs:3090-3099)
      if (superseded === null || superseded === undefined) {
        return refusal(403, "NotOwner");
      }
      if (signer !== undefined) return refusal(403, "NotOwner");
    }
    // reference.rs:660-687: one open group per channel; the loser of a race
    // is told which group is open
    const open = this.openGroup();
    if (open !== null && open.id !== supersedes) {
      return {
        status: 409,
        resetAfterMs: null,
        body: { result: "Conflict", open_group_id: open.id, channel_id: CH },
      };
    }
    // reference.rs:704-712
    if (this.groups.has(data.group_id)) return refusal(400, "InvalidOperation");
    const creator = { user_id: caller.userId, device_id: caller.deviceId };
    if (superseded) {
      superseded.open = false;
      superseded.superseded_by = data.group_id;
    }
    this.groups.set(data.group_id, {
      id: data.group_id,
      generation,
      open: true,
      superseded_by: null,
      current_epoch: 0,
      created_by: creator,
      members: [creator],
      member_added: [{ ...creator, epoch: 0, at: this.#stamp() }],
      commits: [],
      intents: [],
    });
    return ok({ result: "Created" });
  }

  #joinIntent(caller: Caller, group: Group, data: unknown): TextApiResponse {
    if (!group.open) return refusal(404, "NotFound");
    if (!this.seated.has(caller.userId)) return refusal(403, "NotSeated");
    if (
      !isRecord(data) ||
      typeof data.key_package_ref !== "string" ||
      typeof data.signature !== "string"
    ) {
      return invalid("join intent");
    }
    const request: MlsJoinRequest = {
      group_id: group.id,
      channel_id: CH,
      user_id: caller.userId,
      device_id: caller.deviceId,
      key_package_ref: data.key_package_ref,
      signature: data.signature,
      ...(typeof data.generation === "number"
        ? { generation: data.generation }
        : {}),
      ...(typeof data.issued_at === "number"
        ? { issued_at: data.issued_at }
        : {}),
    };
    group.intents = group.intents.filter(
      (i) => i.device_id !== caller.deviceId,
    );
    group.intents.push({ ...request, created_at: this.#stamp() });
    for (const member of group.members) {
      this.devices.get(member.device_id)?.manager.onJoinRequest(request, false);
    }
    return ok();
  }

  #claim(data: unknown): TextApiResponse {
    const targets = isRecord(data) && Array.isArray(data.targets) ? data.targets : [];
    const groupId = isRecord(data) ? data.group_id : null;
    const group = typeof groupId === "string" ? this.groups.get(groupId) : null;
    const results = targets.map((t: unknown) => {
      const target = t as MlsMemberDevice;
      const own = this.keyPackages.get(target.device_id);
      const wanted = group?.intents.find(
        (i) => i.device_id === target.device_id,
      )?.key_package_ref;
      const stock = own?.key_packages ?? [];
      const at = stock.findIndex((p) => p.key_package_ref === wanted);
      const taken =
        at >= 0 ? stock.splice(at, 1)[0] : (stock.shift() ?? own?.last_resort);
      if (own === undefined || taken === undefined || taken === null) {
        return { status: "Unavailable", ...target };
      }
      return {
        status: "Claimed",
        user_id: target.user_id,
        device_id: target.device_id,
        key_package_ref: taken.key_package_ref,
        key_package: taken.key_package,
        mls_signature_key: own.mls_signature_key,
        binding_signature: own.binding_signature,
      };
    });
    return ok({ results });
  }

  /** The epoch race only (delta/src/routes/mls/commits_submit.rs:360). */
  #commit(caller: Caller, group: Group, data: unknown): TextApiResponse {
    if (!isRecord(data) || typeof data.commit !== "string") {
      return invalid("commit");
    }
    const committer = { user_id: caller.userId, device_id: caller.deviceId };
    if (!group.members.some((m) => m.device_id === caller.deviceId)) {
      return refusal(403, "NotAMember");
    }
    const epoch = Number(data.epoch);
    const taken = group.commits.find((c) => c.epoch === epoch);
    if (taken !== undefined) {
      return {
        status: 409,
        resetAfterMs: null,
        body: { result: "Lost", winning: structuredClone(taken) },
      };
    }
    if (epoch !== group.current_epoch + 1) return invalid("commit epoch");
    const added = (data.added ?? []) as MlsMemberDevice[];
    const removed = (data.removed ?? []) as MlsMemberDevice[];
    const row: MlsCommitInfo = {
      group_id: group.id,
      epoch,
      committer,
      commit: data.commit,
      added,
      removed,
    };
    const before = group.members;
    group.commits.push(row);
    group.current_epoch = epoch;
    group.members = before
      .filter((m) => !removed.some((r) => r.device_id === m.device_id))
      .concat(added);
    for (const device of added) {
      group.member_added.push({ ...device, epoch, at: this.#stamp() });
    }
    group.intents = group.intents.filter(
      (i) => !added.some((a) => a.device_id === i.device_id),
    );
    const envelope = (
      to: MlsMemberDevice,
      content_type: string,
      ciphertext: string,
    ): TextEnvelope => ({
      id: `env-${++this.seq}`,
      content_type,
      group_id: group.id,
      epoch,
      ciphertext,
      committer,
      added,
      removed,
      recipientDeviceId: to.device_id,
    });
    for (const member of before) {
      if (member.device_id === caller.deviceId) continue;
      this.devices
        .get(member.device_id)
        ?.manager.onEnvelope(envelope(member, "mls_commit", data.commit));
    }
    if (typeof data.welcome === "string") {
      for (const device of added) {
        this.devices
          .get(device.device_id)
          ?.manager.onEnvelope(envelope(device, "mls_welcome", data.welcome));
      }
    }
    return ok({ result: "Won" });
  }
}

/** The v1 ids of the first generations (`text_group_id`, text.rs:37). */
const V1_IDS = new Map<number, string>();
for (let g = 0; g < 8; g++) V1_IDS.set(g, await textGroupId(CH, g));

// ---------------------------------------------------------------------------
// One device: the engine process, the bridge port and the real manager
// ---------------------------------------------------------------------------

/** Thrown where a scenario closes the app in the middle of a call. */
class AppClosed extends Error {}

class Port implements ProtectedTextPort {
  readonly selfUserId: string;
  readonly selfDeviceId: string;
  readonly views = new Map<string, ProtectedChannelView>();
  readonly messages = new Map<string, ProtectedMessageView>();
  readonly logs: string[] = [];
  /** Virtual time the app slept, so a backoff costs no real wait. */
  #slept = 0;
  /** Set by a scenario: what happens around the native recovery commit. */
  afterCommit: (() => void) | null = null;
  /** The app never gets as far as making a group natively. */
  failCreates = false;
  /** Set by a scenario: this device's own Updates fail, and are counted. */
  failUpdates = false;
  failedUpdates = 0;
  readonly recovery: ProtectedRecoveryPort;
  readonly server: Server;
  readonly engine: Engine;
  readonly storage: Map<string, string>;

  constructor(
    server: Server,
    engine: Engine,
    userId: string,
    deviceId: string,
    storage: Map<string, string>,
  ) {
    this.server = server;
    this.engine = engine;
    this.storage = storage;
    this.selfUserId = userId;
    this.selfDeviceId = deviceId;
    this.recovery = {
      invoke: async <C extends TextRecoveryFlowCommand>(
        cmd: C,
        args: TextRecoveryCommandArgs[C],
      ): Promise<TextRecoveryCommandResult[C]> => {
        const answer = await engine.call<TextRecoveryCommandResult[C]>(
          cmd,
          args,
        );
        if (cmd === "e2ee_text_seat_list_recover_commit") this.afterCommit?.();
        return answer;
      },
      cancel: () => {
        void engine.call("e2ee_text_seat_list_recover_cancel").catch(() => {});
      },
      offered: () => true,
      ask: async () =>
        (await engine.call<number>("e2ee_text_recovery_capability")) === 1,
      advertised: () => true,
      sessionId: () => `session-${deviceId}`,
      publishKeys: async () => undefined,
    };
  }

  invoke<C extends TextCommand>(
    cmd: C,
    args: TextCommandArgs[C],
  ): Promise<TextCommandResult[C]> {
    if (this.failCreates && cmd === "e2ee_text_group_create") {
      return Promise.reject(new AppClosed("closed before the create"));
    }
    if (this.failUpdates && cmd === "e2ee_text_update") {
      this.failedUpdates += 1;
      return Promise.reject({ type: "busy" });
    }
    return this.engine.call<TextCommandResult[C]>(cmd, args);
  }
  pinCallIdentities(userId: string, targets: string[]): Promise<string[]> {
    return this.engine.call<string[]>("replay_pin_identities", {
      selfUserId: this.selfUserId,
      userId,
      targets,
      devices: this.server.listing(userId),
    });
  }
  async ownDeviceListing() {
    const listing = this.server.listing(this.selfUserId);
    return { hash: sha256Hex(JSON.stringify(listing)), listing };
  }
  async api(
    method: string,
    path: string,
    body?: unknown,
    headers?: Readonly<Record<string, string>>,
  ): Promise<TextApiResponse> {
    return this.server.handle(
      { userId: this.selfUserId, deviceId: this.selfDeviceId },
      method,
      path,
      structuredClone(body),
      headers?.["X-Audit-Log-Reason"] ?? null,
    );
  }
  async ack() {}
  now(): number {
    return Date.now() + this.#slept;
  }
  sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(new Error("aborted"));
      this.#slept += ms;
      const timer = setTimeout(resolve, 5);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      });
    });
  }
  log(level: string, msg: string, ids: TextLogIds) {
    this.logs.push(`${level} ${msg} ${JSON.stringify(ids)}`);
    if (this.logs.length > 400) this.logs.shift();
  }
  channelInfo(channelId: string) {
    return {
      channelId,
      name: "general",
      serverId: SERVER,
      serverOwnerId: OWNER,
      serverProtected: true,
      locallyPinned: true,
    };
  }
  displayNames(userIds: string[]) {
    return userIds.map((user_id) => ({
      user_id,
      name: user_id === OWNER ? "Olga" : user_id === MEMBER ? "Marek" : "Nina",
    }));
  }
  store = {
    get: (k: string) => this.storage.get(k) ?? null,
    set: (k: string, v: string) => {
      this.storage.set(k, v);
      return true;
    },
    delete: (k: string) => {
      this.storage.delete(k);
    },
  };
  notify() {}
  formatsV2(): boolean {
    return this.server.formatsV2;
  }
  historySetting(): boolean {
    return this.server.historySetting;
  }
}

class Device {
  port: Port;
  manager: ProtectedTextManager;
  readonly server: Server;
  readonly engine: Engine;
  readonly userId: string;
  readonly keys: Listing;
  readonly deps: ProtectedTextManagerDeps;

  private constructor(
    server: Server,
    engine: Engine,
    userId: string,
    keys: Listing,
    deps: ProtectedTextManagerDeps,
  ) {
    this.deps = deps;
    this.server = server;
    this.engine = engine;
    this.userId = userId;
    this.keys = keys;
    this.port = new Port(server, engine, userId, keys.device_id, new Map());
    this.manager = this.#manager();
  }

  /** A new device of `userId`: enrolled, registered and running. */
  static async start(
    server: Server,
    userId: string,
    deps: ProtectedTextManagerDeps = DEPS,
  ): Promise<Device> {
    const engine = new Engine();
    await engine.ready;
    const enrolled = await engine.call<{
      keys: Listing;
      key_packages: MlsPublishKeyPackages;
    }>("replay_enroll", { userId });
    server.register(userId, enrolled.keys, enrolled.key_packages);
    const device = new Device(server, engine, userId, enrolled.keys, deps);
    server.devices.set(device.id, device);
    return device;
  }

  get id(): string {
    return this.keys.device_id;
  }

  #manager(): ProtectedTextManager {
    const { port } = this;
    return new ProtectedTextManager(
      port,
      {
        onView: (ch, v) => port.views.set(ch, v),
        onMessageView: (id, v) => port.messages.set(id, v),
        onTimelineMarker: () => undefined,
        onHistoryPolicy: () => undefined,
      },
      this.deps,
    );
  }

  /**
   * The app is closed and opened again: memory is gone on both sides, the
   * engine's store stays, and local storage stays unless `wipeStorage`.
   */
  async relaunch(wipeStorage = false): Promise<void> {
    this.manager.dispose();
    await this.engine.call("replay_restart");
    this.port = new Port(
      this.server,
      this.engine,
      this.userId,
      this.id,
      wipeStorage ? new Map() : this.port.storage,
    );
    this.manager = this.#manager();
    this.server.devices.set(this.id, this);
  }

  native(): Promise<TextChannelState> {
    return this.engine.call<TextChannelState>("e2ee_text_state", {
      channelId: CH,
    });
  }

  async refresh(): Promise<void> {
    await this.manager.refresh(CH, "manual").catch(() => undefined);
  }

  /** The owner's click, keeping every seat the review screen shows. */
  recover(): Promise<RecoveryResult> {
    const review: RecoveryReviewer = async (request) => request.review.seats;
    return this.manager.recoverChannel(CH, review);
  }

  /** The device is lost: off the account, its process ended. */
  lose(): void {
    this.manager.dispose();
    this.server.removeDevice(this.userId, this.id);
    this.engine.stop();
  }

  stop(): void {
    this.manager.dispose();
    this.server.devices.delete(this.id);
    this.engine.stop();
  }
}

/** Poll until `check` holds; the devices work in the background meanwhile. */
async function until(
  what: string,
  check: () => Promise<boolean> | boolean,
  devices: Device[] = [],
): Promise<void> {
  const end = Date.now() + SETTLE_MS;
  for (let round = 0; ; round++) {
    if (await check()) return;
    if (Date.now() > end) {
      const logs = devices
        .map((d) => `${d.id}:\n${d.port.logs.slice(-30).join("\n")}`)
        .join("\n\n");
      assert.fail(`timed out waiting until ${what}\n${logs}`);
    }
    if (round % 10 === 9) await Promise.all(devices.map((d) => d.refresh()));
    await new Promise<void>((r) => setTimeout(r, 50));
  }
}

async function holdsPlace(device: Device, server: Server): Promise<boolean> {
  const open = server.openGroup();
  const n = await device.native();
  return (
    open !== null &&
    n.state === "active" &&
    n.group_id === open.id &&
    open.members.some((m) => m.device_id === device.id)
  );
}

interface World {
  server: Server;
  /** The owner's first device: it protects the channel and is lost later. */
  a: Device;
  /** The owner's second device. */
  b: Device;
  /** The member's device. */
  m: Device;
  all: Device[];
}

/**
 * A protected channel with its first group: the owner's device A signed the
 * list and created the group, the member's device and the owner's second
 * device were let in.
 */
async function world(
  o: { history?: true; deps?: ProtectedTextManagerDeps } = {},
): Promise<World> {
  _resetOwnerFlowsForTest();
  _resetMessageFlowsForTest();
  const server = new Server();
  server.formatsV2 = o.history === true;
  server.historySetting = o.history === true;
  const a = await Device.start(server, OWNER, o.deps);
  const b = await Device.start(server, OWNER);
  const m = await Device.start(server, MEMBER);
  const all = [a, b, m];
  await a.manager.protect(CH, [MEMBER], CAP);
  await until("the first group is on the server", () => server.openGroup() !== null, [a]);
  await Promise.all([m.manager.open(CH), b.manager.open(CH)]);
  await until(
    "the member and the second owner device hold a place",
    async () => (await holdsPlace(m, server)) && (await holdsPlace(b, server)),
    all,
  );
  return { server, a, b, m, all };
}

function stopAll(devices: Device[]): void {
  for (const device of devices) device.stop();
}

/** Run the owner's click until it has nothing left to do. */
async function recoverToTheEnd(device: Device): Promise<RecoveryResult> {
  let result = await device.recover();
  for (let n = 0; n < 5 && result.kind === "pending"; n++) {
    await device.refresh();
    result = await device.recover();
  }
  return result;
}

async function follows(device: Device, server: Server): Promise<boolean> {
  const n = await device.native();
  return (
    n.recovery_pending !== true &&
    n.seat_list?.version === server.list?.version &&
    n.seat_list?.signer_device_id === server.list?.signer_device_id
  );
}

/** The member's app follows a new signer, confirming it where it is asked. */
async function memberFollows(w: World, signerDeviceId: string): Promise<void> {
  await until(
    "the member follows the new signer",
    async () => {
      if (w.m.manager.stateOf(CH)?.ownerChangePending === true) {
        await w.m.manager.confirmOwnerChange(CH).catch(() => undefined);
      }
      const n = await w.m.native();
      return n.seat_list?.signer_device_id === signerDeviceId;
    },
    [w.m],
  );
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

test("the engine process is there and answers every recovery command", async (t) => {
  if (SKIP !== false) return t.skip(SKIP);
  assert.ok(existsSync(BIN), `SLOGA_REPLAY_HARNESS_BIN names no file: ${BIN}`);
  const engine = new Engine();
  const commands = await engine.ready;
  for (const cmd of [
    "e2ee_text_seat_list_recover_preview",
    "e2ee_text_seat_list_recover_commit",
    "e2ee_text_seat_list_recover_abandon",
    "e2ee_text_seat_list_recover_cancel",
    "e2ee_text_recovery_capability",
  ]) {
    assert.ok(commands.includes(cmd), `${cmd} is not dispatched`);
  }
  assert.equal(await engine.call("e2ee_text_recovery_capability"), 1);
  assert.equal(await engine.call("e2ee_text_seat_list_recover_cancel"), null);
  // A store that was never enabled refuses the three others as the engine does
  for (const cmd of [
    "e2ee_text_seat_list_recover_preview",
    "e2ee_text_seat_list_recover_abandon",
    "e2ee_text_seat_list_recover_commit",
  ]) {
    const error = await engine.call(cmd, {}).then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(isRecord(error), `${cmd} answered without a store`);
    assert.notEqual(error.detail, `unknown command ${cmd}`);
  }
  engine.stop();
});

test("plain recovery: read-back, then a member's device is let in and follows", { skip: SKIP }, async () => {
  const w = await world();
  try {
    const before = w.server.list?.version ?? 0;
    w.a.lose();
    const result = await recoverToTheEnd(w.b);
    assert.deepEqual(result, { kind: "done" });
    assert.equal(w.server.list?.version, before + 1);
    assert.equal(w.server.list?.signer_device_id, w.b.id);
    assert.equal(w.server.list?.handover_floor, 0);
    await until("the recovering device follows its own list", () => follows(w.b, w.server), [w.b]);
    await memberFollows(w, w.b.id);
    await until("the member holds a place in the open group", () => holdsPlace(w.m, w.server), [w.b, w.m]);
    const counts = await w.b.engine.call<Record<string, number>>("replay_counts");
    assert.equal(counts.e2ee_text_seat_list_recover_commit, 1);
  } finally {
    stopAll([w.b, w.m]);
  }
});

test("the app is closed between the native commit and its own store", { skip: SKIP }, async () => {
  const w = await world();
  try {
    const before = w.server.list?.version ?? 0;
    w.a.lose();
    w.b.port.afterCommit = () => {
      throw new AppClosed("closed after the commit");
    };
    await assert.rejects(w.b.recover());
    assert.equal(w.server.list?.version, before, "nothing was sent");
    assert.equal((await w.b.native()).recovery_pending, true);
    // Nothing of the run was stored by the app; the engine holds the record
    await w.b.relaunch(true);
    const result = await recoverToTheEnd(w.b);
    assert.deepEqual(result, { kind: "done" });
    assert.equal(w.server.list?.version, before + 1);
    assert.equal(w.server.list?.signer_device_id, w.b.id);
    await until("the device follows its list", () => follows(w.b, w.server), [w.b]);
    const counts = await w.b.engine.call<Record<string, number>>("replay_counts");
    assert.equal(counts.e2ee_text_seat_list_recover_commit, 1, "signed once");
  } finally {
    stopAll([w.b, w.m]);
  }
});

test("the list landed and its answer was lost", { skip: SKIP }, async () => {
  const w = await world();
  try {
    const before = w.server.list?.version ?? 0;
    const writes = w.server.listWrites;
    w.a.lose();
    w.server.loseSeatAnswers = 1;
    const result = await recoverToTheEnd(w.b);
    assert.deepEqual(result, { kind: "done" });
    assert.equal(w.server.loseSeatAnswers, 0, "the fault was reached");
    assert.equal(w.server.listWrites, writes + 1, "one list landed");
    assert.equal(w.server.list?.version, before + 1);
    await until("the device follows its list", () => follows(w.b, w.server), [w.b]);
    const counts = await w.b.engine.call<Record<string, number>>("replay_counts");
    assert.equal(counts.e2ee_text_seat_list_recover_commit, 1, "signed once");
  } finally {
    stopAll([w.b, w.m]);
  }
});

test("two devices recover at once: one list, one group, the loser follows at epoch 1", { skip: SKIP }, async () => {
  const w = await world();
  const c = await Device.start(w.server, OWNER);
  try {
    await c.manager.open(CH);
    await until("the third owner device holds a place", () => holdsPlace(c, w.server), [w.a, c]);
    const before = w.server.list?.version ?? 0;
    const old = w.server.openGroup();
    w.a.lose();
    const [first, second] = await Promise.allSettled([w.b.recover(), c.recover()]);
    const kinds = [first, second].map((r) =>
      r.status === "fulfilled" ? r.value.kind : "rejected",
    );
    assert.equal(w.server.list?.version, before + 1, `one list won (${kinds})`);
    const winner = w.server.list?.signer_device_id === w.b.id ? w.b : c;
    const loser = winner === w.b ? c : w.b;
    const open = w.server.openGroup();
    assert.ok(open !== null && old !== null);
    assert.equal(open.generation, old.generation + 1);
    assert.equal(open.created_by.device_id, winner.id);
    // Both made the same derived id. The loser's own copy of it must be gone
    // before the winner's Welcome for that id can be taken.
    await until(
      "the loser holds no recovery and follows the winner's list",
      () => follows(loser, w.server),
      [winner, loser],
    );
    await until(
      "the loser holds a place in the winner's group",
      async () => {
        const n = await loser.native();
        return (await holdsPlace(loser, w.server)) && (n.epoch ?? 0) >= 1;
      },
      [winner, loser],
    );
    assert.equal(w.server.listWrites >= 2, true);
  } finally {
    stopAll([w.b, c, w.m]);
  }
});

test("an ordinary key move after a recovery, and the member follows it", { skip: SKIP }, async () => {
  const w = await world();
  const c = await Device.start(w.server, OWNER);
  try {
    w.a.lose();
    assert.deepEqual(await recoverToTheEnd(w.b), { kind: "done" });
    await until("the device follows its list", () => follows(w.b, w.server), [w.b]);
    await memberFollows(w, w.b.id);
    await c.manager.open(CH);
    await until("the new owner device holds a place", () => holdsPlace(c, w.server), [w.b, c]);
    const chain = w.server.list?.handovers.length ?? 0;
    const version = w.server.list?.version ?? 0;
    await w.b.manager.moveOwnerKey(CH, c.id);
    assert.equal(w.server.list?.version, version + 1);
    assert.equal(w.server.list?.handovers.length, chain + 1);
    assert.equal(w.server.list?.signer_device_id, w.b.id);
    assert.equal(w.server.list?.handover_floor, chain, "the floor is the recovery's");
    await until("the member follows the list that carries the move", () => follows(w.m, w.server), [w.m]);
  } finally {
    stopAll([w.b, c, w.m]);
  }
});

// The first group's id follows from the list's format. Device A makes one
// that never reaches the server; the list then gets a salt while A is off the
// account, so the server makes no group of A's id any more. A recovers the
// channel and has to give its own first group up before it can make one.
test("the first group never landed, the list then became v2", { skip: SKIP }, async () => {
  _resetOwnerFlowsForTest();
  _resetMessageFlowsForTest();
  const server = new Server();
  const a = await Device.start(server, OWNER);
  const b = await Device.start(server, OWNER);
  let lost = false;
  try {
    server.dropCreates = true;
    await a.manager.protect(CH, [MEMBER], CAP).catch(() => undefined);
    assert.equal(server.list?.version, 1);
    assert.equal(server.openGroup(), null, "the create never landed");
    const stale = (await a.native()).group_id;
    assert.equal(stale, await textGroupId(CH, 0));

    // A is gone for a while. B recovers, moves the list on, and is lost
    // before it made a group.
    const packages = server.keyPackages.get(a.id);
    assert.ok(packages !== undefined);
    a.manager.dispose();
    server.removeDevice(OWNER, a.id);
    b.port.failCreates = true;
    assert.deepEqual(await recoverToTheEnd(b), { kind: "done" });
    server.formatsV2 = true;
    await b.manager.setSeats(CH, [MEMBER], CAP);
    assert.equal(server.list?.signer_device_id, b.id);
    assert.ok(server.list?.body.startsWith("sloga-seat-list-v2"));
    assert.equal(server.openGroup(), null, "nobody made a group");
    b.lose();
    lost = true;

    server.dropCreates = false;
    server.register(OWNER, a.keys, packages);
    await a.relaunch();
    assert.equal((await a.native()).group_id, stale, "still held");
    assert.deepEqual(await recoverToTheEnd(a), { kind: "done" });
    assert.equal(server.list?.signer_device_id, a.id);
    await until("the device made the channel's group", () => holdsPlace(a, server), [a]);
    const n = await a.native();
    assert.equal(n.generation, 0);
    assert.notEqual(n.group_id, stale);
    assert.equal(n.recovery_pending, undefined);
  } finally {
    stopAll(lost ? [a] : [a, b]);
  }
});

test("a dishonest server serves the lost device's older list", { skip: SKIP }, async () => {
  const w = await world();
  try {
    const old = structuredClone(w.server.list);
    assert.ok(old !== null);
    w.a.lose();
    // The server says yes to the new list and keeps serving the old one
    w.server.swallowSeatPuts = true;
    const result = await w.b.recover();
    assert.notEqual(result.kind, "done", "nothing was read back");
    await w.b.refresh();
    let n = await w.b.native();
    assert.equal(n.recovery_pending, true, "the recovery stays open");
    assert.notEqual(n.seat_list?.signer_device_id, w.b.id, "nothing adopted");
    // It turns honest: the same bytes land and are read back
    w.server.swallowSeatPuts = false;
    const landed = w.server.applySwallowed();
    assert.ok(landed.length > 0 && landed.every((r) => r.status === 200));
    assert.deepEqual(await recoverToTheEnd(w.b), { kind: "done" });
    await until("the device follows its list", () => follows(w.b, w.server), [w.b]);
    // Afterwards the older list is served again: it is never followed back
    w.server.serveInstead = old;
    await w.b.refresh();
    await w.m.refresh();
    n = await w.b.native();
    assert.equal(n.seat_list?.version, old.version + 1);
    assert.equal(n.seat_list?.signer_device_id, w.b.id);
    assert.equal(n.recovery_pending, undefined);
    w.server.serveInstead = null;
  } finally {
    stopAll([w.b, w.m]);
  }
});

// ---------------------------------------------------------------------------
// History hidden and shown again
// ---------------------------------------------------------------------------

/** The app without the step that lands the hiding before history is shown. */
const WITHOUT_LANDING: ProtectedTextManagerDeps = {
  ...DEPS,
  owner: {
    ...DEPS.owner,
    setHistory: (ops, port, channelId, visible) =>
      setHistory(
        new Proxy(ops, {
          get(target, key) {
            if (key === "landHiddenHistory") return async () => undefined;
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }) satisfies GroupOps,
        port,
        channelId,
        visible,
      ),
  },
};

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** An id of the server for a message sent now. */
function messageId(n: number): string {
  let time = "";
  for (let at = Date.now(), i = 0; i < 10; i++) {
    time = B32[at % 32] + time;
    at = Math.floor(at / 32);
  }
  return `${time}${"0".repeat(15)}${B32[n]}`;
}

/** What `device` sends as the message the server stored as number `n`. */
async function sends(
  device: Device,
  text: string,
  n: number,
): Promise<ProtectedMessageRow> {
  const out = await device.engine.call<TextEncrypted>("e2ee_text_encrypt", {
    channelId: CH,
    userId: device.userId,
    text,
    replies: [],
    attachments: [],
  });
  return {
    id: messageId(n),
    channelId: CH,
    authorId: device.userId,
    nonce: out.nonce,
    encrypted: out.encrypted,
  };
}

/** `row` as `device` shows it once there is nothing left to look up. */
async function reads(
  device: Device,
  row: ProtectedMessageRow,
): Promise<ProtectedMessageView> {
  const view = () => device.port.messages.get(row.id);
  device.manager.decryptHistory(CH, [row]);
  await until(
    "the message is decided",
    () => (view()?.status ?? "pending") !== "pending",
    [device],
  );
  return view()!;
}

/**
 * History is hidden and no Update follows it, a message is sent, history is
 * shown again, another message is sent, and only then somebody is added.
 * Answers what that newcomer's app shows for the two messages.
 */
async function addedAfterHiding(deps: ProtectedTextManagerDeps) {
  const w = await world({ history: true, deps });
  const all = [...w.all];
  try {
    const { a, server } = w;
    const settled = () => follows(a, server);
    await until("the owner follows the list", settled, [a]);
    assert.equal((await a.native()).history_setting, "visible");
    const epoch = server.openGroup()!.current_epoch;

    for (const d of w.all) d.port.failUpdates = true;
    await a.manager.setHistoryVisible(CH, false);
    await until(
      "every Update of the hiding was tried",
      () => a.port.failedUpdates >= HISTORY_UPDATE_TRIES,
      [a],
    );
    await until("the owner follows the hiding", settled, [a]);
    await until("the member does", () => follows(w.m, server), [w.m]);
    assert.equal((await a.native()).history_setting, "hidden");
    const hidden = await sends(a, "while history was hidden", 1);
    assert.equal(hidden.encrypted?.epoch, epoch, "in the epoch from before");

    for (const d of w.all) d.port.failUpdates = false;
    await a.manager.setHistoryVisible(CH, true);
    await until("the owner follows the showing", settled, [a]);
    assert.equal((await a.native()).history_setting, "visible");
    // With the landing: one epoch that is hidden, and the first shown one.
    const shown = deps === DEPS ? epoch + 2 : epoch;
    await until(
      "the epochs of the change are there",
      async () => (await a.native()).epoch === shown,
      [a],
    );
    assert.equal(server.openGroup()!.current_epoch, shown);
    const after = await sends(a, "after history was shown again", 2);

    await a.manager.setSeats(CH, [MEMBER, NEWCOMER], CAP);
    const c = await Device.start(server, NEWCOMER);
    all.push(c);
    await c.manager.open(CH);
    await until(
      "the newcomer holds a place",
      () => holdsPlace(c, server),
      [a, c],
    );
    const joined = server
      .openGroup()!
      .member_added.find((m) => m.device_id === c.id)!.epoch;
    assert.ok(joined > shown);
    // What it reads of before then it reads through these.
    await until(
      "the link into its first epoch is stored",
      () => server.links.some((l) => l.epoch === joined),
      [a],
    );
    // The member was there and reads both, whatever the newcomer may.
    const texts = [];
    for (const row of [hidden, after]) {
      const view = await reads(w.m, row);
      texts.push(view.status === "ok" ? view.text : view.status);
    }
    assert.deepEqual(texts, [
      "while history was hidden",
      "after history was shown again",
    ]);
    return {
      epoch,
      links: server.links,
      native: () =>
        c.engine.call("e2ee_text_decrypt", {
          channelId: CH,
          messageId: hidden.id,
          authorUserId: hidden.authorId,
          nonce: hidden.nonce,
          encrypted: hidden.encrypted,
          live: false,
          blobIds: [],
        }),
      after: await reads(c, after),
      hidden: await reads(c, hidden),
      stop: () => stopAll(all),
    };
  } catch (err) {
    stopAll(all);
    throw err;
  }
}

test("a message sent while history was hidden is not readable for a member added after it is shown again", { skip: SKIP }, async () => {
  const w = await addedAfterHiding(DEPS);
  try {
    assert.ok(w.after.status === "ok", JSON.stringify(w.after));
    assert.equal(w.after.text, "after history was shown again");
    assert.notEqual(w.hidden.status, "ok");
    assert.ok(!JSON.stringify(w.hidden).includes("while history was hidden"));
    // Nor by its engine, which was handed no key of that epoch.
    await assert.rejects(w.native(), { type: "unknown_epoch" });
    assert.ok(!w.links.some((l) => l.prev_epoch === w.epoch));
  } finally {
    w.stop();
  }
});

// The same run without the step: it must show what the test above is there
// to find, or that test would pass over an app that does not do it.
test("control: without landing the hiding first, that message is readable for the new member", { skip: SKIP }, async () => {
  const w = await addedAfterHiding(WITHOUT_LANDING);
  try {
    assert.ok(w.after.status === "ok", JSON.stringify(w.after));
    assert.ok(w.hidden.status === "ok", JSON.stringify(w.hidden));
    assert.equal(w.hidden.text, "while history was hidden");
    assert.ok(w.links.some((l) => l.prev_epoch === w.epoch));
  } finally {
    w.stop();
  }
});
