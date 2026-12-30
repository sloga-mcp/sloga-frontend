// Spec for `protectedStaffGrant.ts` (staff-owner plan D4, D9, D10, D11;
// contract C5; addendum M2): who sees the staff controls, the one grant
// request, which grant answers allow a protect, and the order of the one
// click (read, grant, read, protect), which stops before any sign.
//
// Run from packages/client:
//   node --conditions=browser --test components/client/protectedStaffGrant.test.ts
//
// Point `PROTECTED_STAFF_GRANT_FILE` at another copy (a known-bad control)
// to check that instead; it must fail.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const target = process.env.PROTECTED_STAFF_GRANT_FILE
  ? pathToFileURL(process.env.PROTECTED_STAFF_GRANT_FILE).href
  : "./protectedStaffGrant.ts";
const m = (await import(target)) as typeof import("./protectedStaffGrant.ts");

const CHANNEL = "01CHANNEL0000000000000000";
const ACTIVE_GRANT = { state: "Active", source: "AdminGrant", slot_cap: 100 };

test("deviceCapForProtect: the entitlement's cap, else the default, never invented", () => {
  assert.equal(m.deviceCapForProtect(5, 3), 5);
  assert.equal(m.deviceCapForProtect(0, 3), 0, "0 = unlimited is a real cap");
  assert.equal(m.deviceCapForProtect(null, 3), 3);
  assert.equal(m.deviceCapForProtect(undefined, 3), 3);
  assert.equal(m.deviceCapForProtect(null, null), null);
  assert.equal(m.deviceCapForProtect(-1, null), null);
  assert.equal(m.deviceCapForProtect(1.5, "3"), null);
});

test("staffProtectAllowed: owner AND staff AND platform AND flag, each literally true", () => {
  const all = {
    isOwner: true,
    privileged: true,
    platformOpen: true,
    flagOn: true,
  };
  assert.equal(m.staffProtectAllowed(all), true);
  for (const key of Object.keys(all) as (keyof typeof all)[]) {
    assert.equal(m.staffProtectAllowed({ ...all, [key]: false }), false, key);
    assert.equal(
      m.staffProtectAllowed({ ...all, [key]: undefined }),
      false,
      key,
    );
    assert.equal(m.staffProtectAllowed({ ...all, [key]: "true" }), false, key);
  }
});

test("grantRequest: one PUT to the channel's entitlement, 100 seats, no device cap", () => {
  assert.deepEqual(m.grantRequest(CHANNEL), {
    method: "PUT",
    path: `/channels/${CHANNEL}/protected_entitlement`,
    body: { slot_cap: 100 },
  });
  assert.equal(m.STAFF_GRANT_SLOT_CAP, 100);
  assert.equal(
    m.grantRequest("a/b").path,
    "/channels/a%2Fb/protected_entitlement",
    "the id is escaped",
  );
  for (const bad of ["", ".", ".."]) {
    assert.throws(() => m.grantRequest(bad), `refused: ${JSON.stringify(bad)}`);
  }
});

test("grantUsable: only an Active AdminGrant (M2), never a row by its slot_cap", () => {
  assert.equal(m.grantUsable(ACTIVE_GRANT), true);
  for (const state of ["Grace", "Frozen", "Deleted", "active", undefined]) {
    assert.equal(
      m.grantUsable({ ...ACTIVE_GRANT, state }),
      false,
      String(state),
    );
  }
  for (const source of ["Prot", "Crowdfund", "adminGrant", undefined]) {
    assert.equal(
      m.grantUsable({ ...ACTIVE_GRANT, source }),
      false,
      String(source),
    );
  }
  for (const odd of [null, undefined, "Active", [], 1]) {
    assert.equal(m.grantUsable(odd), false);
  }
});

test("paidSource: Prot and Crowdfund only", () => {
  assert.equal(m.paidSource("Prot"), true);
  assert.equal(m.paidSource("Crowdfund"), true);
  for (const s of ["AdminGrant", undefined, null, "prot"]) {
    assert.equal(m.paidSource(s), false, String(s));
  }
});

test("createFlowProtectOpts: history on = protect with history and never a wipe", () => {
  assert.deepEqual(m.createFlowProtectOpts(true), {
    withHistory: true,
    wipe: false,
  });
  for (const off of [false, undefined, "true", 1]) {
    assert.equal(m.createFlowProtectOpts(off), undefined);
  }
});

/** A recording fake of the one click's dependencies. */
function deps(o: {
  seats?: (call: number) => unknown;
  grant?: unknown;
  defaultDeviceCap?: unknown;
  protectFails?: boolean;
}) {
  const calls: unknown[][] = [];
  let reads = 0;
  const d = {
    readSeats: async (id: string) => {
      calls.push(["read", id]);
      reads += 1;
      const s = o.seats ? o.seats(reads) : { entitlement_device_cap: 4 };
      return s as never;
    },
    sendGrant: async (request: unknown) => {
      calls.push(["grant", request]);
      if (o.grant instanceof Error) throw o.grant;
      return o.grant === undefined ? ACTIVE_GRANT : o.grant;
    },
    protect: async (...args: unknown[]) => {
      calls.push(["protect", ...args]);
      if (o.protectFails) throw new Error("declined");
    },
    defaultDeviceCap: o.defaultDeviceCap ?? null,
  };
  return { d, calls };
}

test("protectAsStaffOwner: read, grant, read, protect with the cap read after the grant", async () => {
  const { d, calls } = deps({
    seats: (n) =>
      n === 1
        ? { entitlement_device_cap: null }
        : { entitlement_device_cap: 6 },
    defaultDeviceCap: 3,
  });
  const result = await m.protectAsStaffOwner(d, CHANNEL, ["member"]);
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(calls, [
    ["read", CHANNEL],
    ["grant", m.grantRequest(CHANNEL)],
    ["read", CHANNEL],
    ["protect", CHANNEL, ["member"], 6],
  ]);
});

test("protectAsStaffOwner: opts pass through unchanged; none means the S1 protect", async () => {
  const opts = { withHistory: true, wipe: false };
  const a = deps({ defaultDeviceCap: 3 });
  await m.protectAsStaffOwner(a.d, CHANNEL, [], opts);
  assert.deepEqual(a.calls.at(-1), ["protect", CHANNEL, [], 4, opts]);
  const b = deps({ defaultDeviceCap: 3 });
  await m.protectAsStaffOwner(b.d, CHANNEL, []);
  assert.equal(b.calls.at(-1)?.length, 4, "no opts argument at all");
});

test("protectAsStaffOwner: a paid entitlement stops before the grant", async () => {
  for (const source of ["Prot", "Crowdfund"]) {
    const { d, calls } = deps({
      seats: () => ({ entitlement_source: source }),
    });
    assert.deepEqual(await m.protectAsStaffOwner(d, CHANNEL, []), {
      ok: false,
      stop: "paid_entitlement",
    });
    assert.deepEqual(calls, [["read", CHANNEL]], source);
  }
});

test("protectAsStaffOwner: an unusable grant answer stops before the second read and any sign", async () => {
  for (const grant of [
    { ...ACTIVE_GRANT, state: "Frozen" },
    { ...ACTIVE_GRANT, source: "Crowdfund" },
    null,
  ]) {
    const { d, calls } = deps({ grant });
    assert.deepEqual(await m.protectAsStaffOwner(d, CHANNEL, []), {
      ok: false,
      stop: "no_entitlement",
    });
    assert.deepEqual(
      calls.map((c) => c[0]),
      ["read", "grant"],
    );
  }
});

test("protectAsStaffOwner: an unreadable seats read stops; a missing cap stops before protect", async () => {
  const first = deps({ seats: () => null });
  assert.deepEqual(await m.protectAsStaffOwner(first.d, CHANNEL, []), {
    ok: false,
    stop: "load_failed",
  });
  assert.deepEqual(
    first.calls.map((c) => c[0]),
    ["read"],
  );

  const second = deps({ seats: (n) => (n === 1 ? {} : null) });
  assert.deepEqual(await m.protectAsStaffOwner(second.d, CHANNEL, []), {
    ok: false,
    stop: "load_failed",
  });
  assert.deepEqual(
    second.calls.map((c) => c[0]),
    ["read", "grant", "read"],
  );

  const noCap = deps({ seats: () => ({}), defaultDeviceCap: null });
  assert.deepEqual(await m.protectAsStaffOwner(noCap.d, CHANNEL, []), {
    ok: false,
    stop: "no_device_cap",
  });
  assert.ok(!noCap.calls.some((c) => c[0] === "protect"));
});

test("staffSeatsOf: an object only", () => {
  const body = { entitlement_source: "AdminGrant" };
  assert.equal(m.staffSeatsOf(body), body);
  for (const odd of [null, undefined, [], "x", 1]) {
    assert.equal(m.staffSeatsOf(odd), null);
  }
});

test("staffProtectDeps: the seats GET, the grant PUT and the bridge's protect, nothing else", async () => {
  const calls: unknown[][] = [];
  const api = {
    get: async (path: string) => {
      calls.push(["get", path]);
      return { entitlement_device_cap: 2 };
    },
    put: async (path: string, body: unknown) => {
      calls.push(["put", path, body]);
      return ACTIVE_GRANT;
    },
  };
  const bridge = {
    protect: async (...args: unknown[]) => {
      calls.push(["protect", ...args]);
    },
    protectedFlag: () => ({ defaultDeviceCap: 9 }),
  };
  const d = m.staffProtectDeps(api, bridge as never);
  assert.equal(d.defaultDeviceCap, 9);
  assert.deepEqual(await m.protectAsStaffOwner(d, CHANNEL, ["a"]), {
    ok: true,
  });
  assert.deepEqual(calls, [
    ["get", `/channels/${CHANNEL}/seats`],
    ["put", `/channels/${CHANNEL}/protected_entitlement`, { slot_cap: 100 }],
    ["get", `/channels/${CHANNEL}/seats`],
    ["protect", CHANNEL, ["a"], 2],
  ]);
  await assert.rejects(d.readSeats(".."), /Not a channel id/);
});

test("protectAsStaffOwner: a grant refused for this account stops as not_creator; others reject", async () => {
  for (const type of ["InvalidCredentials", "NotPrivileged"]) {
    const { d, calls } = deps({
      grant: Object.assign(new Error("refused"), { source: "server", type }),
    });
    // `deps` throws an Error grant; give it the structured shape instead
    d.sendGrant = async (request: unknown) => {
      calls.push(["grant", request]);
      throw { source: "server", status: 401, type };
    };
    assert.deepEqual(await m.protectAsStaffOwner(d, CHANNEL, []), {
      ok: false,
      stop: "not_creator",
    });
    assert.deepEqual(
      calls.map((c) => c[0]),
      ["read", "grant"],
      type,
    );
  }
  const other = deps({});
  other.d.sendGrant = async () => {
    throw { source: "server", status: 400, type: "InvalidOperation" };
  };
  await assert.rejects(
    m.protectAsStaffOwner(other.d, CHANNEL, []),
    (e: unknown) => (e as { type?: unknown }).type === "InvalidOperation",
  );
  assert.equal(
    m.grantRefusedAsNotCreator("InvalidCredentials"),
    false,
    "a bare string is not it",
  );
  assert.equal(
    m.grantRefusedAsNotCreator({ type: "InvalidCredentials" }),
    false,
    "server only",
  );
});

test("staffGrantPrecheck: seats read and the grant only, never a sign", async () => {
  const ok = deps({});
  assert.equal(await m.staffGrantPrecheck(ok.d, CHANNEL), null);
  assert.deepEqual(ok.calls, [
    ["read", CHANNEL],
    ["grant", m.grantRequest(CHANNEL)],
  ]);
  for (const type of ["InvalidCredentials", "NotPrivileged"]) {
    const refused = deps({});
    refused.d.sendGrant = async (request: unknown) => {
      refused.calls.push(["grant", request]);
      throw { source: "server", status: 401, type };
    };
    assert.equal(
      await m.staffGrantPrecheck(refused.d, CHANNEL),
      "not_creator",
      type,
    );
    assert.deepEqual(
      refused.calls.map((c) => c[0]),
      ["read", "grant"],
      type,
    );
  }
  const paid = deps({ seats: () => ({ entitlement_source: "Prot" }) });
  assert.equal(await m.staffGrantPrecheck(paid.d, CHANNEL), "paid_entitlement");
  assert.deepEqual(paid.calls, [["read", CHANNEL]], "no grant over Prot");
  const unread = deps({ seats: () => null });
  assert.equal(await m.staffGrantPrecheck(unread.d, CHANNEL), "load_failed");
  assert.deepEqual(unread.calls, [["read", CHANNEL]]);
  const frozen = deps({ grant: { ...ACTIVE_GRANT, state: "Frozen" } });
  assert.equal(await m.staffGrantPrecheck(frozen.d, CHANNEL), "no_entitlement");
  const other = deps({});
  other.d.sendGrant = async () => {
    throw { source: "server", status: 400, type: "InvalidOperation" };
  };
  await assert.rejects(
    m.staffGrantPrecheck(other.d, CHANNEL),
    (e: unknown) => (e as { type?: unknown }).type === "InvalidOperation",
  );
});

test("staffOwnerNotice: members of a staff owner's protected channel, never the owner", () => {
  const shown = {
    protectedTranscript: true,
    ownerId: "OWNER",
    selfId: "MEMBER",
    ownerPrivileged: true,
  };
  assert.equal(m.staffOwnerNotice(shown), "staff");
  assert.equal(
    m.staffOwnerNotice({ ...shown, selfId: "OWNER" }),
    null,
    "the staff owner itself",
  );
  assert.equal(
    m.staffOwnerNotice({ ...shown, selfId: undefined }),
    "staff",
    "a member whose own id is not known yet",
  );
  for (const [key, bad] of [
    ["protectedTranscript", false],
    ["protectedTranscript", "true"],
    ["ownerId", ""],
    ["ownerId", undefined],
    ["ownerPrivileged", false],
    ["ownerPrivileged", undefined],
  ] as const) {
    assert.equal(
      m.staffOwnerNotice({ ...shown, [key]: bad }),
      null,
      `${key}=${String(bad)}`,
    );
  }
});

test("staffOwnerNotice in a Protected server: said on the server's word, and no answer is said too", () => {
  // Control: `ownerStaff !== false` for "staff"
  const shown = {
    protectedTranscript: true,
    ownerId: "OWNER",
    selfId: "MEMBER",
    ownerPrivileged: undefined,
    pinnedServer: true,
    ownerStaff: true as unknown,
  };
  assert.equal(m.staffOwnerNotice(shown), "staff");
  assert.equal(
    m.staffOwnerNotice({ ...shown, ownerStaff: "not_told" }),
    "not_told",
  );
  for (const ownerStaff of ["loading", undefined, null, false, "true"]) {
    assert.equal(m.staffOwnerNotice({ ...shown, ownerStaff }), null);
  }
  assert.equal(m.staffOwnerNotice({ ...shown, ownerId: undefined }), "staff");
  // The owner's own mark says it: the line stands
  for (const ownerStaff of [false, "loading", "not_told"]) {
    assert.equal(
      m.staffOwnerNotice({ ...shown, ownerStaff, ownerPrivileged: true }),
      "staff",
    );
  }
  for (const ownerStaff of [true, "not_told"]) {
    const said = { ...shown, ownerStaff };
    assert.equal(m.staffOwnerNotice({ ...said, selfId: "OWNER" }), null);
    assert.equal(
      m.staffOwnerNotice({ ...said, protectedTranscript: false }),
      null,
    );
    // Any other server goes by the owner's mark alone, as before
    assert.equal(m.staffOwnerNotice({ ...said, pinnedServer: false }), null);
  }
});

/** A fake fetch answering one response; records the request. */
function fetchOnce(status: number, text: string) {
  const seen: { url: string; init: RequestInit }[] = [];
  const t = {
    fetch: async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(text === "" ? null : text, { status });
    },
    apiBase: "https://api.example",
    headers: () => ({
      "X-Session-Token": "t",
      "Content-Type": "application/json",
    }),
  };
  return { t, seen };
}

test("staffGrantPut: a raw PUT whose body carries slot_cap (the typed client would send {})", async () => {
  const { t, seen } = fetchOnce(200, JSON.stringify(ACTIVE_GRANT));
  const put = m.staffGrantPut(t);
  const req = m.grantRequest(CHANNEL);
  assert.deepEqual(await put(req.path, req.body), ACTIVE_GRANT);
  assert.equal(seen.length, 1);
  assert.equal(
    seen[0].url,
    `https://api.example/channels/${CHANNEL}/protected_entitlement`,
  );
  assert.equal(seen[0].init.method, "PUT");
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), { slot_cap: 100 });
  assert.deepEqual(seen[0].init.headers, {
    "X-Session-Token": "t",
    "Content-Type": "application/json",
  });
});

test("staffGrantPut: a refusal is a structured server error; a failed fetch is transport", async () => {
  const refused = fetchOnce(
    401,
    JSON.stringify({ type: "InvalidCredentials" }),
  );
  await assert.rejects(m.staffGrantPut(refused.t)("/x", {}), (e: unknown) => {
    assert.deepEqual(e, {
      source: "server",
      status: 401,
      type: "InvalidCredentials",
      body: { type: "InvalidCredentials" },
    });
    return true;
  });
  const garbled = fetchOnce(500, "<html>");
  await assert.rejects(m.staffGrantPut(garbled.t)("/x", {}), (e: unknown) => {
    assert.deepEqual(e, {
      source: "server",
      status: 500,
      type: undefined,
      body: null,
    });
    return true;
  });
  const down = {
    fetch: async () => {
      throw new TypeError("offline");
    },
    apiBase: "",
    headers: () => ({}),
  };
  await assert.rejects(m.staffGrantPut(down)("/x", {}), (e: unknown) => {
    assert.deepEqual(e, { source: "transport" });
    return true;
  });
});

test("protectAsStaffOwner: a rejected grant or protect rejects with its own error", async () => {
  const refused = new Error("InvalidCredentials");
  const g = deps({ grant: refused });
  await assert.rejects(m.protectAsStaffOwner(g.d, CHANNEL, []), refused);
  assert.ok(!g.calls.some((c) => c[0] === "protect"));

  const p = deps({ protectFails: true });
  await assert.rejects(m.protectAsStaffOwner(p.d, CHANNEL, []), /declined/);
});
