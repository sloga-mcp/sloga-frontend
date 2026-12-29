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
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { type TestContext, after, test } from "node:test";

import type {
  MlsJoinRequest,
  MlsMemberDevice,
  MlsPublishKeyPackages,
  MlsRemovalReason,
  MlsRemovedReason,
} from "./e2ee";
import {
  HIDDEN_HISTORY_WAIT_MS,
  HISTORY_UPDATE_TRIES,
  ProtectedTextManager,
} from "./protectedText.ts";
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
  OWN_COMMIT_WAIT_MS,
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
  RecoveryReviewRequest,
  SignedAuthority,
  SignedHandover,
  TextApiResponse,
  TextChannelState,
  TextCommand,
  TextCommandArgs,
  TextCommandResult,
  TextCommitInfo,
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
/** A second member, in the scenarios about history. */
const WITNESS = "01HZXDDDDDDDDDDDDDDDDDDDDD";
const CAP = 5;
/** What the server knows of them by name. */
const PEOPLE = [
  { _id: OWNER, username: "olga", discriminator: "0001", display_name: "Olga" },
  {
    _id: MEMBER,
    username: "marek",
    discriminator: "0002",
    display_name: "Marek",
  },
  {
    _id: NEWCOMER,
    username: "nina",
    discriminator: "0003",
    display_name: "Nina",
  },
  {
    _id: WITNESS,
    username: "dana",
    discriminator: "0004",
    display_name: "Dana",
  },
];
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

/**
 * The app's flow modules keep what is under way per user and channel in
 * module scope: in the app one process is one device. Every device here loads
 * a copy of its own, or two devices of one user would share that state and
 * the second to start a flow would be turned away before it did anything.
 */
let copies = 0;
async function ownDeps(): Promise<ProtectedTextManagerDeps> {
  const n = ++copies;
  const owner = (await import(
    `./protectedTextOwner.ts?device=${n}`
  )) as typeof import("./protectedTextOwner.ts");
  const messages = (await import(
    `./protectedTextMessages.ts?device=${n}`
  )) as typeof import("./protectedTextMessages.ts");
  return {
    owner: {
      protect: owner.protect,
      setSeats: owner.setSeats,
      signOwnerDevices: owner.signOwnerDevices,
      moveOwnerKey: owner.moveOwnerKey,
      pendingSeats: owner.pendingSeats,
      cancelPendingSeats: owner.cancelPendingSeats,
      recoverOwnership: owner.recoverOwnership,
      setHistory: owner.setHistory,
      recovery: owner.recoveryFlows,
    },
    messages: {
      encryptAndSend: messages.encryptAndSend,
      decryptRow: messages.decryptRow,
      markerForError: messages.markerForError,
    },
    requestBackupRefresh: () => undefined,
  };
}

/**
 * SLOGA_REPLAY_TRACE names a file: every engine command and every request to
 * the stand-in is written there, one line each, for reading a failed run.
 */
const TRACE = process.env.SLOGA_REPLAY_TRACE ?? "";

function trace(who: string, what: string, data: unknown): void {
  if (TRACE === "") return;
  const text = (JSON.stringify(data) ?? "undefined").replace(
    /[A-Za-z0-9+/=]{44,}/g,
    (run) => `${run.slice(0, 8)}~`,
  );
  appendFileSync(TRACE, `${who.slice(0, 6)} ${what} ${text.slice(0, 1400)}\n`);
}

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
  /** The device it serves, for the trace. */
  label = "engine";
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
      for (const line of chunk.toString().split("\n")) {
        if (line !== "") trace(this.label, "stderr", line);
      }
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
    if (cmd !== "e2ee_text_state") trace(this.label, `> ${cmd}`, args);
    return new Promise<T>((resolve, reject) => {
      this.#waiting.set(id, {
        resolve: (v) => {
          if (cmd !== "e2ee_text_state") trace(this.label, `< ${cmd} ok`, v);
          resolve(v as T);
        },
        reject: (e) => {
          trace(this.label, `< ${cmd} ERR`, e);
          reject(e);
        },
      });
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
  commits: TextCommitInfo[];
  intents: StoredRequest[];
}

/** A join request as the server keeps it. */
type StoredRequest = MlsJoinRequest & { created_at: string };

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
 * - a commit's own checks (its binding to the list, who may be added,
 *   pending removals and removals for a device long idle): the epoch race is
 *   decided, and which device may be removed;
 * - the age at which a stored join request no longer counts (24 hours,
 *   ops.rs:763) and the pause between two of one device;
 * - what the server checks of a history link before it stores one
 *   (delta/src/routes/mls/history_links.rs:141): the writer, its signature,
 *   and that the epochs it joins were visible ones, so the refusal of a link
 *   out of a hidden epoch is seen here on the devices alone;
 * - the stored Welcome route, messages and the audit log.
 */
class Server {
  readonly users = new Set<string>([OWNER, MEMBER, NEWCOMER, WITNESS]);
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
  /** The list body of every seat PUT that arrived, taken or not. */
  readonly received: string[] = [];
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
  /**
   * Devices whose history links are answered as there already, and dropped.
   * What they sent is kept in `droppedLinks`: it left the device.
   */
  readonly linksDropped = new Set<string>();
  readonly droppedLinks: HistoryLinkWire[] = [];
  /** Every join request is handed on as one of a device not in the group. */
  rejoinsUnmarked = false;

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
    const route = `${method} ${path.replace(CH, "CH")}`;
    try {
      const answer = this.#handle(caller, method, path, body, reason);
      trace(caller.deviceId, `server ${route} ${answer.status}`, answer.body);
      return answer;
    } catch (e) {
      trace(caller.deviceId, `server ${route} THREW`, String(e));
      throw e;
    }
  }

  #handle(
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
      if (isRecord(body) && typeof body.body === "string") {
        this.received.push(body.body);
      }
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
    // delta/src/routes/servers/member_fetch_all.rs:14: everybody here is in
    // the server, seated in the channel or not
    if (route === `GET /servers/${SERVER}/members`) {
      return ok({ members: [], users: structuredClone(PEOPLE) });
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
    if (this.linksDropped.has(caller.deviceId)) {
      this.droppedLinks.push(link);
      return refusal(409, "HistoryLinkExists");
    }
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
      ...(open ? { as_of_generation: open.generation } : {}),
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
        // v0.rs:2981: a request from before the device was added is done with
        .filter(
          (i) =>
            !open.member_added.some(
              (a) =>
                a.user_id === i.user_id &&
                a.device_id === i.device_id &&
                a.at >= i.created_at,
            ),
        )
        .map((i) => ({
          user_id: i.user_id,
          device_id: i.device_id,
          generation: i.generation,
          key_package_ref: i.key_package_ref,
          signature: i.signature,
          issued_at: i.issued_at,
          created_at: i.created_at,
          // v0.rs:2989
          rejoin: this.#rejoins(open, i),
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

  /**
   * Whether who asks to join is a member already, so that its old place has
   * to go first: the server says so from its own list of members
   * (delta/src/routes/mls/join_intent.rs:354).
   */
  #rejoins(group: Group, asks: MlsMemberDevice): boolean {
    return (
      !this.rejoinsUnmarked &&
      group.members.some(
        (m) => m.user_id === asks.user_id && m.device_id === asks.device_id,
      )
    );
  }

  /** `text_join_intent` (delta/src/routes/mls/join_intent.rs:332). */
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
    const rejoin = this.#rejoins(group, request);
    group.intents = group.intents.filter(
      (i) => i.device_id !== caller.deviceId,
    );
    group.intents.push({ ...request, created_at: this.#stamp() });
    // join_intent.rs:408
    for (const member of group.members) {
      this.devices
        .get(member.device_id)
        ?.manager.onJoinRequest(request, rejoin);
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

  /**
   * Why the server lets `committer` remove `device`, null where it does not,
   * and the stored request of the device that asks for it, if there is one
   * (core/database/src/models/mls/ops.rs:703-774).
   */
  #removal(
    group: Group,
    committer: MlsMemberDevice,
    device: MlsMemberDevice,
  ): { reason: MlsRemovalReason | null; request: StoredRequest | null } {
    const same = (d: MlsMemberDevice) =>
      d.user_id === device.user_id && d.device_id === device.device_id;
    // ops.rs:751-767: newer than the device's own place, and no place on
    // record means no
    const placed = group.member_added.find(same);
    const request =
      group.intents.find(
        (i) => same(i) && placed !== undefined && i.created_at > placed.at,
      ) ?? null;
    // The strongest reason is the one on record (mls/model.rs:330)
    if (request !== null) return { reason: "rejoin", request };
    const list = this.list === null ? null : parseList(this.list.body);
    // ops.rs:720: only a request of its own moves the device that signs
    if (
      list === null ||
      (list.signerUserId === device.user_id &&
        list.signerDeviceId === device.device_id)
    ) {
      return { reason: null, request };
    }
    if (device.user_id === committer.user_id) {
      return { reason: "own_user", request };
    }
    if (this.identities.get(device.user_id)?.has(device.device_id) !== true) {
      return { reason: "revoked", request };
    }
    return {
      reason:
        committer.user_id === list.signerUserId &&
        committer.device_id === list.signerDeviceId &&
        !list.seats.includes(device.user_id)
          ? "off_list"
          : null,
      request,
    };
  }

  /**
   * The epoch race (delta/src/routes/mls/commits_submit.rs:360), and what
   * becomes of the devices the commit adds and removes.
   */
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
    const requests: StoredRequest[] = [];
    const reasons: MlsRemovedReason[] = [];
    for (const { user_id, device_id } of removed) {
      const device = { user_id, device_id };
      // ops.rs:707-713
      if (!group.members.some((m) => m.device_id === device_id)) {
        return invalid("removed device is not a member");
      }
      if (device_id === caller.deviceId) {
        return invalid("a device cannot remove itself");
      }
      const { reason, request } = this.#removal(group, committer, device);
      // ops.rs:772
      if (reason === null) return invalid("removal not permitted");
      reasons.push({ ...device, reason });
      if (request !== null) requests.push(request);
    }
    // ops.rs:932: the requests go into the row as they were signed, without
    // the server's own time (v0.rs:2796)
    const rejoins = requests.map(
      ({ created_at: _, ...request }): MlsJoinRequest => request,
    );
    const row: TextCommitInfo = {
      group_id: group.id,
      epoch,
      committer,
      commit: data.commit,
      added,
      removed,
      rejoin_intents: rejoins,
      ...(reasons.length > 0 ? { removed_reasons: reasons } : {}),
    };
    const before = group.members;
    group.commits.push(row);
    group.current_epoch = epoch;
    group.members = before
      .filter((m) => !removed.some((r) => r.device_id === m.device_id))
      .concat(added);
    // ops.rs:843
    group.member_added = group.member_added.filter(
      (entry) => !removed.some((r) => r.device_id === entry.device_id),
    );
    for (const device of added) {
      group.member_added.push({ ...device, epoch, at: this.#stamp() });
    }
    // ops.rs:921-926: gone with the commit are the requests of the devices
    // it adds and the ones it carries
    group.intents = group.intents.filter(
      (i) =>
        !added.some((a) => a.device_id === i.device_id) &&
        !requests.includes(i),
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
      // commits_submit.rs:687: what the row has, every member is told
      this.devices.get(member.device_id)?.manager.onEnvelope({
        ...envelope(member, "mls_commit", data.commit),
        rejoin_intents: rejoins,
        removed_reasons: reasons,
      });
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

/** What a closed app gets back: nothing, ever. */
function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

/** Something a scenario waits behind until it is opened. */
function latch(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/**
 * Where a scenario keeps a device's Updates back: the engine builds the
 * commit at once, and the app hears of it, and so sends it, only after
 * `send`. Until then that device's work on the channel stands still.
 */
interface UpdateGate {
  send: Promise<void>;
  /** Commits built so far. */
  built: number;
}

class Port implements ProtectedTextPort {
  readonly selfUserId: string;
  readonly selfDeviceId: string;
  readonly views = new Map<string, ProtectedChannelView>();
  readonly messages = new Map<string, ProtectedMessageView>();
  readonly logs: string[] = [];
  /** Virtual time the app slept, so a backoff costs no real wait. */
  #slept = 0;
  /**
   * Set by a scenario: what happens once the native recovery commit has
   * answered, before the app hears of it.
   */
  afterCommit: (() => void | Promise<void>) | null = null;
  /** What this run of the app asked for, in order: `api` and `native`. */
  readonly journal: string[] = [];
  /** The groups whose commit the engine merged as won, or dropped as lost. */
  readonly ended: string[] = [];
  /** The body of every list a recovery commit of this run signed. */
  readonly signed: string[] = [];
  #closed = false;
  /** The app never gets as far as making a group natively. */
  failCreates = false;
  /** Set by a scenario: this device's own Updates fail, and are counted. */
  failUpdates = false;
  failedUpdates = 0;
  /**
   * Set by a scenario: what this device asks about the commits of this group
   * does not get through.
   */
  deafTo: string | null = null;
  /** Set by a scenario: this device's Updates are kept back. */
  update: UpdateGate | null = null;
  /**
   * A wait of this length is the app's limit on work that is under way, so
   * it is waited out: cut short like the others it would end before the work
   * it limits has had one answer from the engine.
   */
  limit: number | null = null;
  /**
   * Set by a scenario that looks at how often the app asks: its waits run
   * this many times faster than real ones, instead of ending at once. The
   * others then still have the time to answer that the app gives them.
   */
  pace: number | null = null;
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
        if (this.#closed) return never();
        this.journal.push(`native ${cmd}`);
        const answer = await engine.call<TextRecoveryCommandResult[C]>(
          cmd,
          args,
        );
        if (cmd === "e2ee_text_seat_list_recover_commit") {
          this.signed.push((answer as { signed: { body: string } }).signed.body);
          await this.afterCommit?.();
        }
        if (this.#closed) return never();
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

  /**
   * The app is closed. Nothing it still has under way reaches the engine or
   * the server from here on, and nothing comes back to it: no answer on its
   * way, no error either, and no wait of its ends.
   */
  close(): void {
    this.#closed = true;
  }

  invoke<C extends TextCommand>(
    cmd: C,
    args: TextCommandArgs[C],
  ): Promise<TextCommandResult[C]> {
    if (this.#closed) return never();
    if (cmd !== "e2ee_text_state") this.journal.push(`native ${cmd}`);
    if (cmd === "e2ee_text_commit_won" || cmd === "e2ee_text_commit_lost") {
      const { groupId } = args as TextCommandArgs["e2ee_text_commit_lost"];
      this.ended.push(`${cmd} ${groupId}`);
    }
    if (this.failCreates && cmd === "e2ee_text_group_create") {
      return Promise.reject(new AppClosed("closed before the create"));
    }
    if (this.failUpdates && cmd === "e2ee_text_update") {
      this.failedUpdates += 1;
      return Promise.reject({ type: "busy" });
    }
    if (this.update !== null && cmd === "e2ee_text_update") {
      const gate = this.update;
      return this.engine
        .call<TextCommandResult[C]>(cmd, args)
        .then(async (answer) => {
          gate.built += 1;
          await gate.send;
          return this.#closed ? never<TextCommandResult[C]>() : answer;
        });
    }
    return this.engine
      .call<TextCommandResult[C]>(cmd, args)
      .then((answer) =>
        this.#closed ? never<TextCommandResult[C]>() : answer,
      );
  }
  async pinCallIdentities(userId: string, targets: string[]): Promise<string[]> {
    if (this.#closed) return never();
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
    if (this.#closed) return never();
    this.journal.push(`api ${method} ${path}`);
    if (
      this.deafTo !== null &&
      path.startsWith(`/mls/groups/${this.deafTo}/commits`)
    ) {
      throw new Error("no connection");
    }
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
      if (this.#closed) return;
      this.#slept += ms;
      // The wait for a commit of this device is a real one too: it ends with
      // an answer that takes real time.
      const real = ms === this.limit || ms === OWN_COMMIT_WAIT_MS;
      const short = this.pace === null ? 5 : ms / this.pace;
      const timer = setTimeout(resolve, real ? ms : short);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      });
    });
  }
  log(level: string, msg: string, ids: TextLogIds) {
    trace(this.selfDeviceId, `log ${level} ${msg}`, ids);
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
      name: PEOPLE.find((p) => p._id === user_id)?.display_name ?? "Nina",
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
    given?: ProtectedTextManagerDeps,
  ): Promise<Device> {
    const deps = given ?? (await ownDeps());
    const engine = new Engine();
    await engine.ready;
    const enrolled = await engine.call<{
      keys: Listing;
      key_packages: MlsPublishKeyPackages;
    }>("replay_enroll", { userId });
    engine.label = enrolled.keys.device_id;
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
  /** The app is closed, whatever it was doing. */
  close(): void {
    this.manager.dispose();
    this.port.close();
  }

  async relaunch(wipeStorage = false): Promise<void> {
    this.close();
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
  recover(
    review: RecoveryReviewer = async (request) => request.review.seats,
  ): Promise<RecoveryResult> {
    return this.manager.recoverChannel(CH, review);
  }

  /** The device is lost: off the account, its process ended. */
  lose(): void {
    this.close();
    this.server.removeDevice(this.userId, this.id);
    this.engine.stop();
  }

  stop(): void {
    this.close();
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
  /**
   * The second member's device, where the scenario has one. Which devices
   * write the link into an epoch is a matter of who gets there first, and a
   * message of a user who wrote one is no proof of the key it carries. None
   * of this device's links reaches the server, so what its user wrote is
   * proof to a newcomer whoever else wrote links.
   */
  d: Device | null;
  all: Device[];
}

/**
 * A protected channel with its first group: the owner's device A signed the
 * list and created the group, the member's device and the owner's second
 * device were let in.
 */
async function world(
  o: {
    history?: true;
    deps?: ProtectedTextManagerDeps;
    /** The member joins last, and the Update it then owes is kept back. */
    joining?: UpdateGate;
    /** A second member is there (`World.d`). */
    witness?: true;
  } = {},
): Promise<World> {
  _resetOwnerFlowsForTest();
  _resetMessageFlowsForTest();
  const server = new Server();
  server.formatsV2 = o.history === true;
  server.historySetting = o.history === true;
  const a = await Device.start(server, OWNER, o.deps);
  const b = await Device.start(server, OWNER);
  const m = await Device.start(server, MEMBER);
  const d = o.witness === true ? await Device.start(server, WITNESS) : null;
  if (d !== null) server.linksDropped.add(d.id);
  const others = d === null ? [b] : [b, d];
  const all = [a, b, m, ...(d === null ? [] : [d])];
  await a.manager.protect(CH, d === null ? [MEMBER] : [MEMBER, WITNESS], CAP);
  await until("the first group is on the server", () => server.openGroup() !== null, [a]);
  const placed = async (devices: Device[]) => {
    for (const device of devices) {
      if (!(await holdsPlace(device, server))) return false;
    }
    return true;
  };
  if (o.joining !== undefined) {
    await Promise.all(others.map((device) => device.manager.open(CH)));
    await until(
      "the others hold a place and are at rest",
      async () =>
        (await placed(others)) && (await quiet(server, [a, ...others])),
      [a, ...others],
    );
    m.port.update = o.joining;
    await m.manager.open(CH);
    // The member's device stands still behind its Update: it is not asked
    // to read anything again here.
    await until("the member holds a place", () => placed([m]), [a, ...others]);
    return { server, a, b, m, d, all };
  }
  await Promise.all([m, ...others].map((device) => device.manager.open(CH)));
  await until(
    "the member and the others hold a place",
    () => placed([m, ...others]),
    all,
  );
  return { server, a, b, m, d, all };
}

function stopAll(devices: Device[]): void {
  for (const device of devices) device.stop();
}

/**
 * Run the owner's click until it has nothing left to do. The engine signs
 * nothing while a commit this device built is still on its way; the app waits
 * for that by itself, so `busy` is an end like any other here.
 */
async function recoverToTheEnd(
  device: Device,
  review?: RecoveryReviewer,
): Promise<RecoveryResult> {
  let result = await device.recover(review);
  for (let n = 0; n < 5; n++) {
    if (result.kind !== "pending") break;
    await device.refresh();
    result = await device.recover(review);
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

/**
 * Nothing of the joins is left to do: every one of `devices` holds the open
 * group at the server's epoch, owes no Update and has no commit staged.
 */
async function quiet(server: Server, devices: Device[]): Promise<boolean> {
  const open = server.openGroup();
  if (open === null) return false;
  for (const device of devices) {
    const n = await device.native();
    if (n.state !== "active" || n.group_id !== open.id) return false;
    if (n.epoch !== open.current_epoch) return false;
    if (n.update_due || n.update_required) return false;
    const staged = await device.engine.call("e2ee_text_pending_commit", {
      groupId: open.id,
    });
    if (staged !== null) return false;
  }
  return true;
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
    // Not by the engine's count: that has every time it was asked, and it is
    // asked again where a commit of its own was still on its way.
    assert.equal(w.b.port.signed.length, 1, "signed once");
  } finally {
    stopAll([w.b, w.m]);
  }
});

test("the app is closed between the native commit and its own store", { skip: SKIP }, async () => {
  const w = await world();
  try {
    const before = w.server.list?.version ?? 0;
    const writes = w.server.listWrites;
    w.a.lose();
    const closed = w.b.port;
    closed.afterCommit = () => w.b.close();
    // The call never comes back: nobody is there to hear it.
    void w.b.recover().catch(() => undefined);
    await until(
      "the engine holds the list it signed",
      async () =>
        closed.signed.length === 1 &&
        (await w.b.native()).recovery_pending === true,
    );
    assert.equal(w.server.list?.version, before, "nothing was sent");
    assert.equal(closed.signed.length, 1);
    const abandon = "native e2ee_text_seat_list_recover_abandon";
    const commit = "native e2ee_text_seat_list_recover_commit";
    const counts = () =>
      w.b.engine.call<Record<string, number>>("replay_counts");
    const count = async (cmd: string) => (await counts())[cmd] ?? 0;
    // The closed app asks its engine for nothing more, by the engine's own
    // count and with time to do it. Only this test reads state and counts.
    const atClose = await counts();
    await new Promise<void>((r) => setTimeout(r, 1_000));
    const since = await counts();
    for (const n of [atClose, since]) {
      delete n.e2ee_text_state;
      delete n.replay_counts;
    }
    assert.deepEqual(since, atClose, "the closed app did nothing");
    assert.equal(await count("e2ee_text_seat_list_recover_abandon"), 0);
    // Nothing of the run was stored by the app; the engine holds the record.
    // What was signed never left the device, so the app that is opened again
    // asks the server first, gives that list up and the owner starts over:
    // a second list at the same version, and the only one the server sees.
    await w.b.relaunch(true);
    const result = await recoverToTheEnd(w.b);
    assert.deepEqual(result, { kind: "done" });
    assert.equal(w.server.list?.version, before + 1);
    assert.equal(w.server.list?.signer_device_id, w.b.id);
    await until("the device follows its list", () => follows(w.b, w.server), [w.b]);
    const run = w.b.port.journal;
    const gaveUp = run.indexOf(abandon);
    const asked = run.indexOf(`api GET /channels/${CH}/seats`);
    assert.ok(asked !== -1 && asked < gaveUp, "given up after a fresh read");
    assert.ok(gaveUp < run.indexOf(commit), "and before it signed again");
    assert.equal(await count("e2ee_text_seat_list_recover_abandon"), 1);
    assert.equal(w.b.port.signed.length, 1);
    assert.notEqual(w.b.port.signed[0], closed.signed[0]);
    assert.equal(parseList(closed.signed[0])?.version, before + 1);
    assert.equal(parseList(w.b.port.signed[0])?.version, before + 1);
    assert.equal(w.server.listWrites, writes + 1, "one list landed");
    assert.equal(w.server.list?.body, w.b.port.signed[0], "the second one");
    assert.ok(!w.server.received.includes(closed.signed[0]), "never sent");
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
    assert.equal(w.b.port.signed.length, 1, "signed once");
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
    const writes = w.server.listWrites;
    const old = w.server.openGroup();
    w.a.lose();
    // Neither hears of its own signed list before the other has signed too,
    // so both go to the server with a list for the same version.
    let signed = 0;
    let go = () => {};
    const both = new Promise<void>((resolve) => (go = resolve));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      go();
    }, 20_000);
    for (const device of [w.b, c]) {
      device.port.afterCommit = () => {
        signed += 1;
        if (signed === 2) go();
        return both;
      };
    }
    const [first, second] = await Promise.allSettled([w.b.recover(), c.recover()]);
    clearTimeout(timer);
    const kinds = [first, second].map((r) =>
      r.status === "fulfilled" ? r.value.kind : "rejected",
    );
    trace("test", "two recoveries", [first, second]);
    assert.equal(timedOut, false, `neither gave up on the other (${kinds})`);
    assert.equal(signed, 2, `both signed (${kinds})`);
    assert.equal(w.b.port.signed.length, 1);
    assert.equal(c.port.signed.length, 1);
    assert.notEqual(w.b.port.signed[0], c.port.signed[0], "two lists");
    assert.equal(parseList(w.b.port.signed[0])?.version, before + 1);
    assert.equal(parseList(c.port.signed[0])?.version, before + 1);
    assert.equal(w.server.list?.version, before + 1, `one list won (${kinds})`);
    assert.equal(w.server.listWrites, writes + 1, "the server took one");
    const winner = w.server.list?.signer_device_id === w.b.id ? w.b : c;
    const loser = winner === w.b ? c : w.b;
    assert.equal(w.server.list?.body, winner.port.signed[0]);
    const [won, lost] = winner === w.b ? [first, second] : [second, first];
    assert.deepEqual(won, { status: "fulfilled", value: { kind: "done" } });
    // Its owner confirmed the pages: they are told who has the channel now.
    assert.deepEqual(lost, {
      status: "fulfilled",
      value: { kind: "other_device", deviceIds: [] },
    });
    const open = w.server.openGroup();
    assert.ok(open !== null && old !== null);
    assert.equal(open.generation, old.generation + 1);
    assert.equal(open.created_by.device_id, winner.id);
    // Both made the same derived id. The loser's own copy of it must be gone
    // before the winner's Welcome for that id can be taken.
    // To the loser the winner's list is an owner change like any other: it
    // is the owner who says yes to it.
    await until(
      "the loser holds no recovery and follows the winner's list",
      async () => {
        if (loser.manager.stateOf(CH)?.ownerChangePending === true) {
          await loser.manager.confirmOwnerChange(CH).catch(() => undefined);
        }
        return follows(loser, w.server);
      },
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
    assert.equal(w.server.listWrites, writes + 1, "still one list");
    const counts = (device: Device) =>
      device.engine.call<Record<string, number>>("replay_counts");
    const ofLoser = await counts(loser);
    const ofWinner = await counts(winner);
    assert.equal(loser.port.signed.length, 1, "nothing more was signed");
    assert.equal(winner.port.signed.length, 1);
    assert.equal(ofLoser.e2ee_text_seat_list_recover_abandon, 1, "rolled back once");
    assert.equal(ofWinner.e2ee_text_seat_list_recover_abandon ?? 0, 0);
  } finally {
    stopAll([w.b, c, w.m]);
  }
});

// The loser has its review open while the winner's whole run goes by, and its
// owner says yes to the winner before finishing that review.
test("a review finished after another device recovered: the owner is told who has the channel, and nothing is signed", { skip: SKIP }, async () => {
  const w = await world();
  const c = await Device.start(w.server, OWNER);
  try {
    await c.manager.open(CH);
    await until("the third owner device holds a place", () => holdsPlace(c, w.server), [w.a, c]);
    const before = w.server.list?.version ?? 0;
    const writes = w.server.listWrites;
    w.a.lose();
    const finish = latch();
    let reviews = 0;
    const late = c.manager.recoverChannel(CH, async (request) => {
      reviews += 1;
      await finish.wait;
      return request.review.seats;
    });
    await until("the review is open", () => reviews === 1, [w.b]);
    assert.deepEqual(await recoverToTheEnd(w.b), { kind: "done" });
    await until(
      "the other device follows the winner's list",
      async () => {
        if (c.manager.stateOf(CH)?.ownerChangePending === true) {
          await c.manager.confirmOwnerChange(CH).catch(() => undefined);
        }
        return follows(c, w.server);
      },
      [w.b, c],
    );
    assert.equal(reviews, 1, "and its review is still open");
    finish.open();
    assert.deepEqual(await late, { kind: "other_device", deviceIds: [] });
    assert.equal(reviews, 1, "not asked again");
    const asked = await c.engine.call<Record<string, number>>("replay_counts");
    assert.ok(
      (asked.e2ee_text_seat_list_recover_commit ?? 0) >= 1,
      "the engine was asked to sign, and refused",
    );
    assert.equal(c.port.signed.length, 0);
    assert.equal((await c.native()).recovery_pending, undefined);
    assert.equal(w.server.list?.version, before + 1);
    assert.equal(w.server.list?.signer_device_id, w.b.id);
    assert.equal(w.server.listWrites, writes + 1, "one list");
  } finally {
    stopAll([w.b, c, w.m]);
  }
});

/**
 * A commit of B is on its way when another owner device recovers and opens the
 * next group; B joins that, and its app is closed before it heard what became
 * of the commit. Then the second device is lost too. `taken`: the server has
 * the commit.
 */
async function stagedInTheOlderGroup(
  t: TestContext,
  taken: boolean,
): Promise<void> {
  const w = await world();
  const { b, server } = w;
  const c = await Device.start(server, OWNER);
  const all = [b, c, w.m];
  const staged = () =>
    b.engine.call("e2ee_text_pending_commit", { groupId: old.id });
  let old = server.openGroup()!;
  try {
    await c.manager.open(CH);
    await until("the third owner device holds a place", () => holdsPlace(c, server), [w.a, c]);
    await until("the joins have settled", () => quiet(server, [w.a, ...all]), [w.a, ...all]);
    old = server.openGroup()!;
    b.port.deafTo = old.id;
    const update = await b.engine.call<{ epoch: number }>("e2ee_text_update", {
      groupId: old.id,
    });
    const named = [
      { group_id: old.id, generation: old.generation, epoch: update.epoch },
    ];
    if ((await b.native()).staged_groups === undefined) {
      if (process.env.SLOGA_REPLAY_REQUIRE_STAGED_GROUPS === "1") {
        assert.fail(
          "this engine does not name the groups with a staged commit (staged_groups)",
        );
      }
      return t.skip(
        "NOT RUN: this engine does not name the groups with a staged commit (staged_groups); build a newer replay harness",
      );
    }
    assert.deepEqual((await b.native()).staged_groups, named);
    if (taken) {
      const answer = server.handle(
        { userId: OWNER, deviceId: b.id },
        "POST",
        `/mls/groups/${old.id}/commits`,
        update,
        null,
      );
      assert.equal(answer.status, 200);
    }
    w.a.lose();
    assert.deepEqual(await recoverToTheEnd(c), { kind: "done" });
    await until(
      "the device holds a place in the next group",
      async () => {
        if (b.manager.stateOf(CH)?.ownerChangePending === true) {
          await b.manager.confirmOwnerChange(CH).catch(() => undefined);
        }
        return (await follows(b, server)) && (await holdsPlace(b, server));
      },
      [b, c],
    );
    const open = server.openGroup()!;
    assert.notEqual(open.id, old.id);
    const n = await b.native();
    assert.equal(n.group_id, open.id);
    assert.deepEqual(
      n.staged_groups?.filter((s) => s.group_id === old.id),
      named,
      "the older group still holds it",
    );
    const commits = old.commits.length;
    await b.relaunch();
    c.lose();
    assert.deepEqual(await recoverToTheEnd(b), { kind: "done" });
    assert.equal(b.port.signed.length, 1);
    assert.equal(await staged(), null);
    assert.equal(server.list?.signer_device_id, b.id);
    assert.equal(server.openGroup()!.generation, old.generation + 2);
    assert.equal(old.commits.length, commits, "nothing more was sent there");
    assert.ok(
      !b.port.journal.includes(`api POST /mls/groups/${old.id}/commits`),
    );
    const ended = taken ? "e2ee_text_commit_won" : "e2ee_text_commit_lost";
    assert.deepEqual(
      b.port.ended.filter((e) => e.endsWith(` ${old.id}`)),
      [`${ended} ${old.id}`],
    );
    await until("the device follows its own list", () => follows(b, server), [b]);
  } finally {
    stopAll(all);
  }
}

test("a commit left staged in the group before: the server has it, and a later recovery signs", { skip: SKIP }, (t) => stagedInTheOlderGroup(t, true));

test("a commit left staged in the group before: the server never got it, and a later recovery signs", { skip: SKIP }, (t) => stagedInTheOlderGroup(t, false));

// Device B is away with the list that has the member on it. A third device of
// the owner, which B never heard of, recovers the channel without the member
// and is lost as well. B then builds on the list of that device, and its own
// list is the only place that still names the member.
//
// SLOGA_REPLAY_REQUIRE_MISSING=1 makes an engine that does not name such
// people (`missing`) a failure instead of a skip.
test("a person whom only the recovering device's own list has is shown apart, named, and not signed for", { skip: SKIP }, async (t) => {
  const w = await world();
  const { a, b, m, server } = w;
  const all = [...w.all];
  try {
    await until("the joins have settled", () => quiet(server, w.all), w.all);
    b.close();
    server.devices.delete(b.id);
    const held = server.list!.version;
    const c = await Device.start(server, OWNER);
    all.push(c);
    await c.manager.open(CH);
    await until("the third owner device holds a place", () => holdsPlace(c, server), [a, c]);
    await until("its join has settled", () => quiet(server, [a, m, c]), [a, m, c]);
    a.lose();
    assert.deepEqual(
      await recoverToTheEnd(c, async (request) =>
        request.review.seats.filter((id) => id !== MEMBER),
      ),
      { kind: "done" },
    );
    const base = server.list!;
    assert.equal(base.signer_device_id, c.id);
    assert.deepEqual(parseList(base.body)?.seats, [OWNER]);
    c.lose();

    await b.relaunch();
    const inputs: TextRecoveryCommandArgs["e2ee_text_seat_list_recover_commit"]["input"][] =
      [];
    const { invoke } = b.port.recovery;
    b.port.recovery.invoke = (cmd, args) => {
      if (cmd === "e2ee_text_seat_list_recover_commit") {
        inputs.push(
          (args as TextRecoveryCommandArgs["e2ee_text_seat_list_recover_commit"])
            .input,
        );
      }
      return invoke(cmd, args);
    };
    const shown: RecoveryReviewRequest[] = [];
    assert.deepEqual(
      await recoverToTheEnd(b, async (request) => {
        shown.push(request);
        return request.review.seats;
      }),
      { kind: "done" },
    );
    // This device holds the older list and has no key for who signed the
    // served one.
    const [{ review, people, missing }] = shown;
    assert.equal(review.row, 8);
    assert.equal(review.signer_known, false);
    assert.equal(review.held_version, held);
    assert.equal(review.held_device_cap, CAP);
    assert.equal(review.served_device_cap, CAP);
    assert.equal(review.base_version, base.version);
    assert.deepEqual(review.seats, [OWNER]);
    assert.deepEqual(people.map((p) => p.userId), [OWNER]);
    assert.equal(inputs.length, 1);
    assert.deepEqual(inputs[0].seats, [OWNER]);
    assert.equal(server.list?.signer_device_id, b.id);
    assert.deepEqual(parseList(server.list!.body)?.seats, [OWNER]);
    const olga = { user_id: OWNER, name: "Olga", username: "olga#0001" };
    if (review.missing === undefined) {
      assert.deepEqual(missing, []);
      assert.deepEqual(inputs[0].display_names, [olga]);
      if (process.env.SLOGA_REPLAY_REQUIRE_MISSING === "1") {
        assert.fail(
          "this engine does not name the people its own list has and the served one lacks (missing)",
        );
      }
      return t.skip(
        "NOT RUN: this engine does not name the people its own list has and the served one lacks (missing); build a newer replay harness",
      );
    }
    assert.deepEqual(review.missing, [MEMBER]);
    assert.deepEqual(missing, [
      { userId: MEMBER, name: "Marek", username: "marek#0002" },
    ]);
    assert.deepEqual(inputs[0].display_names, [
      olga,
      { user_id: MEMBER, name: "Marek", username: "marek#0002" },
    ]);
  } finally {
    stopAll(all);
  }
});

/** What the server got to see since `gone` gave its place up. */
interface Left {
  /** Join requests `gone` sent. */
  requests: () => number;
  /** The commits since that removed or added a device, oldest first. */
  moves: () => {
    removed: string[];
    added: string[];
    reasons: string[];
    /** The devices whose request the commit carries. */
    requested: string[];
  }[];
}

/**
 * The engine of `gone` gives its place up, as the app has it do where the
 * device cannot follow the group any more, and its app sees that. For the
 * server and for everybody else it is still a member.
 */
async function givesUpItsPlace(w: World, gone: Device): Promise<Left> {
  const { server } = w;
  // A device that joined owes an Update of its own, which is no part of this.
  await until("the joins have settled", () => quiet(server, w.all), w.all);
  // The minute the app gives an answer is 1.2 seconds here, many times what
  // the engine takes for one.
  for (const device of w.all) device.port.pace = 50;
  const group = server.openGroup()!;
  assert.equal(group.members.length, 3);
  const commits = group.commits.length;
  const asked = gone.port.journal.length;
  await gone.engine.call("e2ee_text_mark_left", {
    groupId: group.id,
    reason: "not_member",
  });
  assert.equal((await gone.native()).state, "left");
  assert.ok(group.members.some((m) => m.device_id === gone.id));
  const ids = (devices: MlsMemberDevice[]) => devices.map((d) => d.device_id);
  const request = `api POST /mls/groups/${group.id}/join_intent`;
  return {
    requests: () =>
      gone.port.journal.slice(asked).filter((what) => what === request).length,
    moves: () =>
      group.commits
        .slice(commits)
        .filter((c) => c.removed.length > 0 || c.added.length > 0)
        .map((c) => ({
          removed: ids(c.removed),
          added: ids(c.added),
          reasons: (c.removed_reasons ?? []).map((r) => r.reason),
          requested: ids(c.rejoin_intents ?? []),
        })),
  };
}

/**
 * `gone` is back in the group it left: its old place was taken away once, at
 * its own request, it was let in once, and everybody reads everybody.
 */
async function comesBack(w: World, gone: Device): Promise<void> {
  const { server } = w;
  const id = server.openGroup()!.id;
  const left = await givesUpItsPlace(w, gone);
  await gone.refresh();
  // Nothing is read again for the devices here: they do it by themselves.
  await until("the device holds a place again", () => holdsPlace(gone, server));
  await until("the group is at rest again", () => quiet(server, w.all));
  assert.equal(server.openGroup()!.id, id, "the same group");
  assert.deepEqual(left.moves(), [
    {
      removed: [gone.id],
      added: [],
      reasons: ["rejoin"],
      requested: [gone.id],
    },
    { removed: [], added: [gone.id], reasons: [], requested: [] },
  ]);
  // One to have the old place taken away and one to be let in; each may have
  // to be said twice.
  assert.ok(left.requests() >= 2, `${left.requests()} requests`);
  assert.ok(left.requests() <= 4, `${left.requests()} requests`);
  const rest = w.all.filter((device) => device !== gone);
  let n = 0;
  for (const [from, readers] of [
    [gone, rest] as const,
    ...rest.map((device) => [device, [gone]] as const),
  ]) {
    const row = await sends(from, `from ${from.id}`, ++n);
    for (const reader of readers) {
      const view = await reads(reader, row);
      assert.ok(view.status === "ok", JSON.stringify(view));
      assert.equal(view.text, `from ${from.id}`);
    }
  }
}

test("a member's device gave its place up: the old one is taken away and it is let in again", { skip: SKIP }, async () => {
  const w = await world();
  try {
    await comesBack(w, w.m);
  } finally {
    stopAll(w.all);
  }
});

test("the device that signs the list gave its place up: the old one is taken away and it is let in again", { skip: SKIP }, async () => {
  const w = await world();
  try {
    assert.equal(w.server.list?.signer_device_id, w.a.id);
    const version = w.server.list?.version;
    await comesBack(w, w.a);
    assert.equal(w.server.list?.version, version, "no new list for it");
    assert.equal(w.server.list?.signer_device_id, w.a.id);
  } finally {
    stopAll(w.all);
  }
});

// The same with a server that hands the request on as one of a device that is
// not in the group: the two cases above must not pass over that.
test("control: its request is not marked as one of a member, and it does not come back", { skip: SKIP }, async () => {
  const w = await world();
  try {
    const left = await givesUpItsPlace(w, w.m);
    w.server.rejoinsUnmarked = true;
    await w.m.refresh();
    await until("it has asked three times", () => left.requests() >= 3, w.all);
    // The others get to the last request too.
    await Promise.all([w.a.refresh(), w.b.refresh()]);
    assert.deepEqual(left.moves(), []);
    assert.equal(await holdsPlace(w.m, w.server), false);
    for (const device of [w.a, w.b]) {
      assert.ok(!device.port.journal.includes("native e2ee_text_remove"));
    }
  } finally {
    stopAll(w.all);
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

    // A is gone for a while. B recovers and moves the list on. Its own group
    // never reaches the server either (a list is signed only by a device
    // that holds a place in one), and it is lost before one did.
    const packages = server.keyPackages.get(a.id);
    assert.ok(packages !== undefined);
    a.close();
    server.removeDevice(OWNER, a.id);
    assert.deepEqual(await recoverToTheEnd(b), { kind: "done" });
    await until(
      "the second device made a group of its own",
      async () => (await b.native()).state === "active",
      [b],
    );
    assert.equal(server.openGroup(), null, "which never landed either");
    // The app signs nothing in this state: while the server has not taken
    // the device's own first group, its read of the served list is refused.
    // The list A meets on its return is therefore made on B's engine and
    // sent as B, with no app in between.
    await assert.rejects(b.manager.setSeats(CH, [OWNER, MEMBER], CAP), {
      source: "native",
      error: { type: "malformed_text_payload", reason: "structure" },
    });
    server.formatsV2 = true;
    const held = server.list;
    assert.ok(held !== null);
    const salted = await b.engine.call("e2ee_text_seat_list_sign", {
      channelId: CH,
      userId: OWNER,
      seats: [OWNER, MEMBER],
      deviceCap: CAP,
      serverList: { version: held.version, body: held.body },
      format: 2,
      authority: null,
      recovery: false,
      history: null,
      historyBoundary: null,
      preHistory: null,
      wipeCount: null,
      channelName: "general",
      displayNames: b.port.displayNames([OWNER, MEMBER]),
    });
    const sent = await b.port.api("PUT", `/channels/${CH}/seats`, salted);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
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
    assert.ok(
      a.port.journal.includes("native e2ee_text_mark_left"),
      "the first group was given up",
    );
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
    const sent = w.server.swallowed.map((p) =>
      isRecord(p.body) ? p.body.body : null,
    );
    const landed = w.server.applySwallowed();
    assert.ok(landed.length > 0 && landed.every((r) => r.status === 200));
    assert.equal(w.server.list?.body, sent[0], "the bytes signed then");
    // The server tells every device that the list changed, so the app may
    // have read it back by itself before the click: the click then finds
    // nothing left to recover.
    const again = await recoverToTheEnd(w.b);
    assert.ok(
      again.kind === "done" || again.kind === "not_needed",
      JSON.stringify(again),
    );
    await until("the device follows its list", () => follows(w.b, w.server), [w.b]);
    const counts = await w.b.engine.call<Record<string, number>>("replay_counts");
    assert.equal(w.b.port.signed.length, 1, "signed once");
    assert.equal(counts.e2ee_text_seat_list_recover_abandon ?? 0, 0);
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

/**
 * `rows` as `device` shows them once there is nothing left to look up. They
 * come as one page of history, so what the device looks up for one of them
 * it looks up knowing the others.
 */
async function readsPage(
  device: Device,
  rows: ProtectedMessageRow[],
): Promise<ProtectedMessageView[]> {
  const view = (row: ProtectedMessageRow) => device.port.messages.get(row.id);
  device.manager.decryptHistory(CH, rows);
  await until(
    "the messages are decided",
    () => rows.every((row) => (view(row)?.status ?? "pending") !== "pending"),
    [device],
  );
  return rows.map((row) => view(row)!);
}

/** `row` alone, the same way. */
async function reads(
  device: Device,
  row: ProtectedMessageRow,
): Promise<ProtectedMessageView> {
  return (await readsPage(device, [row]))[0];
}

/**
 * History is hidden and none of the owner's Updates for it gets through.
 * Answers the message `from` then sends, in the epoch from before.
 */
async function hiddenWithoutUpdate(
  w: World,
  from: Device,
): Promise<ProtectedMessageRow> {
  const { a, server } = w;
  // A device that joined owes an Update of its own. One still on its way
  // would begin an epoch in the middle of what follows.
  await until("the joins have settled", () => quiet(server, w.all), w.all);
  const epoch = server.openGroup()!.current_epoch;
  for (const d of w.all) d.port.failUpdates = true;
  await a.manager.setHistoryVisible(CH, false);
  await until(
    "every Update of the hiding was tried",
    () => a.port.failedUpdates >= HISTORY_UPDATE_TRIES,
    [a],
  );
  await until("the owner follows the hiding", () => follows(a, server), [a]);
  await until("the sender does", () => follows(from, server), [from]);
  assert.equal((await a.native()).history_setting, "hidden");
  const hidden = await sends(from, "while history was hidden", 1);
  assert.equal(hidden.encrypted?.epoch, epoch, "in the epoch from before");
  for (const d of w.all) d.port.failUpdates = false;
  return hidden;
}

/** What one device makes of the epoch a commit began. */
interface Begun {
  device: string;
  /** Why its engine builds no link into it; null where it does. */
  refused: unknown;
  link: boolean;
  /** Its app sent one, taken by the server or not. */
  sent: boolean;
}

/**
 * History is hidden while the Update the member owes for its join is on its
 * way. That commit was built under the list from before; it reaches the
 * server after the hiding list did and before the owner's own Update, which
 * loses to it. Answers the message `from` then sends in the epoch that
 * Update began, and what every device makes of that epoch.
 */
async function hiddenUnderAJoin(
  w: World,
  from: Device,
  joining: UpdateGate,
  join: { open: () => void },
): Promise<{ hidden: ProtectedMessageRow; begun: Begun[] }> {
  const { a, b, m, server } = w;
  const group = server.openGroup()!;
  await until("the member's Update is built", () => joining.built >= 1);
  const before = group.current_epoch;
  assert.ok(
    await quiet(server, w.all.filter((device) => device !== m)),
    "nothing else is under way",
  );
  const version = server.list?.version ?? 0;
  const own = latch();
  const owners: UpdateGate = { send: own.wait, built: 0 };
  a.port.update = owners;
  const hiding = a.manager.setHistoryVisible(CH, false).then(
    () => null,
    (error: unknown) => error,
  );
  await until("the owner's Update for the hiding is built", () => owners.built >= 1);
  assert.equal(server.list?.version, version + 1, "the hiding list landed");
  assert.equal(group.current_epoch, before, "and no commit since");
  join.open();
  await until("the member's Update won", () => group.current_epoch === before + 1);
  const won = group.commits.find((c) => c.epoch === before + 1);
  assert.equal(won?.committer.device_id, m.id);
  m.port.update = null;
  own.open();
  trace("test", "the hiding call", await hiding);
  a.port.update = null;
  await until("the devices are at rest again", () => quiet(server, w.all), w.all);
  assert.equal(group.current_epoch, before + 1, "the owner's began none");
  await until("the member follows the hiding", () => follows(m, server), [m]);
  await until("the sender does", () => follows(from, server), [from]);
  assert.equal((await m.native()).history_setting, "hidden");
  assert.equal((await a.native()).history_setting, "hidden");
  const hidden = await sends(from, "while history was hidden", 1);
  assert.equal(hidden.encrypted?.epoch, before + 1, "in the epoch it began");
  // No link into an epoch is built by a device that holds it as hidden.
  const begun: Begun[] = [];
  const name = (device: Device) =>
    device === a
      ? "owner"
      : device === b
        ? "owner, second device"
        : device === m
          ? "member who joined"
          : "second member";
  for (const device of w.all) {
    const built = await device.engine.call<{ link: unknown; refused: unknown }>(
      "e2ee_text_history_link_build",
      { groupId: group.id, epoch: before + 1, candidates: [] },
    );
    begun.push({
      device: name(device),
      refused: built.refused,
      link: built.link !== null,
      sent: [...server.links, ...server.droppedLinks].some(
        (l) => l.epoch === before + 1 && l.writer_device_id === device.id,
      ),
    });
  }
  trace("test", "the epoch the join's Update began", {
    epoch: before + 1,
    now: group.current_epoch,
    begun,
  });
  return { hidden, begun };
}

/**
 * History is hidden and no Update of the owner follows it at once, a message
 * is sent, history is shown again, another message is sent, and only then
 * somebody is added. Answers what that newcomer's app shows for the two
 * messages. With `raced` it is the member's Update from its join that gets
 * in the way of the owner's (`hiddenUnderAJoin`).
 */
async function addedAfterHiding(deps: ProtectedTextManagerDeps, raced = false) {
  const join = latch();
  const joining: UpdateGate = { send: join.wait, built: 0 };
  const w = await world({
    history: true,
    deps,
    witness: true,
    ...(raced ? { joining } : {}),
  });
  const all = [...w.all];
  try {
    const { a, server } = w;
    const from = w.d!;
    const settled = () => follows(a, server);
    if (!raced) await until("the owner follows the list", settled, [a]);
    assert.equal((await a.native()).history_setting, "visible");
    a.port.limit = HIDDEN_HISTORY_WAIT_MS;
    // Both messages are the second member's (`World.d`).
    const under = raced ? await hiddenUnderAJoin(w, from, joining, join) : null;
    const hidden = under?.hidden ?? (await hiddenWithoutUpdate(w, from));
    const epoch = hidden.encrypted?.epoch ?? -1;
    assert.equal(server.openGroup()!.current_epoch, epoch, "no epoch since");

    await a.manager.setHistoryVisible(CH, true);
    await until("the owner follows the showing", settled, [a]);
    assert.equal((await a.native()).history_setting, "visible");
    // With the landing: one epoch that is hidden, and the first shown one.
    // Without it: the epoch from before, or after the join's Update the one
    // the owner's device begins for the showing.
    const shown = deps === DEPS ? epoch + 2 : raced ? epoch + 1 : epoch;
    await until(
      "the epochs of the change are there",
      async () => (await a.native()).epoch === shown,
      [a],
    );
    assert.equal(server.openGroup()!.current_epoch, shown);
    await until(
      "the sender is there too",
      async () => (await from.native()).epoch === shown,
      [from],
    );
    const after = await sends(from, "after history was shown again", 2);

    await a.manager.setSeats(CH, [OWNER, MEMBER, WITNESS, NEWCOMER], CAP);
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
    // The owner was there and reads both, whatever the newcomer may.
    const texts = [];
    for (const row of [hidden, after]) {
      const view = await reads(a, row);
      texts.push(view.status === "ok" ? view.text : view.status);
    }
    assert.deepEqual(texts, [
      "while history was hidden",
      "after history was shown again",
    ]);
    const [hiddenView, afterView] = await readsPage(c, [hidden, after]);
    return {
      epoch,
      // Every link that left a device, the dropped ones included.
      sentLinks: () => [...server.links, ...server.droppedLinks],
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
      after: afterView,
      hidden: hiddenView,
      begun: under?.begun ?? [],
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
    assert.ok(!w.sentLinks().some((l) => l.prev_epoch === w.epoch));
  } finally {
    w.stop();
  }
});

// The owner's Update for the hiding never begins an epoch here: the member's
// own, built before the hiding, wins. The message goes into the epoch that
// commit began.
test("a join's Update wins while history is hidden: a message sent then is not readable for a member added later", { skip: SKIP }, async () => {
  const w = await addedAfterHiding(DEPS, true);
  try {
    assert.ok(w.after.status === "ok", JSON.stringify(w.after));
    assert.equal(w.after.text, "after history was shown again");
    assert.notEqual(w.hidden.status, "ok");
    assert.ok(!JSON.stringify(w.hidden).includes("while history was hidden"));
    // The member's Update was built under the list from before the hiding, so
    // its own device holds the epoch as a shown one and builds a link into it.
    // The real server refuses such a commit (`stale_seat_list`,
    // delta/src/routes/mls/commits_submit.rs:430), which the stand-in does not
    // model. The app does not lean on that: the step that lands the hiding
    // keeps the epoch's key from the newcomer, as asserted below.
    const hiddenHere = { refused: "hidden", link: false, sent: false };
    assert.deepEqual(w.begun, [
      { device: "owner", ...hiddenHere },
      { device: "owner, second device", ...hiddenHere },
      { device: "member who joined", refused: null, link: true, sent: true },
      { device: "second member", ...hiddenHere },
    ]);
    await assert.rejects(w.native(), { type: "unknown_epoch" });
    assert.ok(!w.sentLinks().some((l) => l.prev_epoch === w.epoch));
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
    assert.ok(w.sentLinks().some((l) => l.prev_epoch === w.epoch));
  } finally {
    w.stop();
  }
});

// The join case without the step. The member's device holds the epoch its
// own Update began as a shown one, so once history is shown again it hands
// that epoch's key on.
test("control: the join case without landing the hiding first, that message is readable for the new member", { skip: SKIP }, async () => {
  const w = await addedAfterHiding(WITHOUT_LANDING, true);
  try {
    assert.ok(w.after.status === "ok", JSON.stringify(w.after));
    assert.ok(w.hidden.status === "ok", JSON.stringify(w.hidden));
    assert.equal(w.hidden.text, "while history was hidden");
    assert.ok(w.sentLinks().some((l) => l.prev_epoch === w.epoch));
  } finally {
    w.stop();
  }
});
