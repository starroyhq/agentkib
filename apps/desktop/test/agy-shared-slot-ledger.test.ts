// @vitest-environment node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { build } from "vite";
import { antigravitySharedSlotPath } from "../../../packages/backend/src/agents/antigravity/shared-slot-path";
import {
  openManagedLedger,
  saveManagedRecord,
  readManagedRecord,
} from "../../../packages/backend/src/managed-ledger";
import {
  canConfigureUnboundSharedSession,
  readManagedBinding,
  readManagedSlotOwners,
  registerManagedBinding,
  registerSharedManagedBinding,
  retireManagedBinding,
} from "../../../packages/backend/src/sessions/managed-bindings";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
  readSharedSlotLease,
  reusableSharedSlot,
  retireSharedSlotLease,
} from "../../../packages/backend/src/sessions/shared-slot-leases";

const identity = { pid: 12345, pgid: 12345, startTime: "2026-12-12T00:20:00.123Z" };
function fixture() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-agy-shared-ledger-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const authBase = path.join(dir, "auth");
  const verifiedCwd = path.join(dir, "work");
  mkdirSync(authBase);
  mkdirSync(verifiedCwd);
  const lease = {
    authBase,
    slotId: "slot-a",
    hostInstanceId: "runtime-one",
    bindingHostId: "salt-one",
  };
  const binding = {
    sessionId: "session-a",
    provider: "antigravity",
    nativeId: "native-a",
    slotId: lease.slotId,
    verifiedCwd,
    workspaceId: "workspace-a",
    workspaceRoot: verifiedCwd,
    hostId: lease.bindingHostId,
    storageScope: "shared-slot",
    ownershipMode: "agentkib-managed",
  } as const;
  const file = path.join(dir, "codex-managed", "executions.sqlite");
  return { dir, file, lease, binding };
}

function active(f: ReturnType<typeof fixture>) {
  const reservation = beginSharedSlotLease(f.dir, f.lease, 100);
  expect(reservation.status).toBe("reserved");
  if (reservation.status !== "reserved") throw new Error("fixture lease not reserved");
  expect(activateSharedSlotLease(f.dir, reservation.lease, identity, 110)).toBe(true);
  return reservation.lease;
}

it("derives the shared root without disk access and rejects unsafe slot segments", () => {
  const f = fixture();
  const root = path.join(f.dir, "antigravity", "shared-slots");
  expect(antigravitySharedSlotPath(f.dir, f.lease.slotId)).toBe(path.join(root, "slot-a"));
  expect(existsSync(root)).toBe(false);
  for (const id of [
    "../slot",
    "slot/child",
    "slot\\child",
    ".",
    "..",
    "UPPER",
    "a\n",
    "a\0",
    "con",
    "lpt1",
  ])
    expect(() => antigravitySharedSlotPath(f.dir, id)).toThrow();
  expect(() => antigravitySharedSlotPath("relative", f.lease.slotId)).toThrow();
});

it("persists intent before activation and keeps the old epoch from retiring its successor", () => {
  const f = fixture();
  expect(readSharedSlotLease(f.dir, f.lease.authBase)).toBeNull();
  expect(existsSync(f.file)).toBe(false);
  const first = beginSharedSlotLease(f.dir, f.lease, 100);
  if (first.status !== "reserved") throw new Error("fixture lease not reserved");
  expect(first.lease.leaseEpoch).toBe(1);
  expect(readSharedSlotLease(f.dir, f.lease.authBase)).toMatchObject({
    ...first.lease,
    state: "intent",
    process: null,
    recordedAt: 100,
  });
  expect(beginSharedSlotLease(f.dir, { ...f.lease, slotId: "slot-b" }).status).toBe("busy");
  expect(registerSharedManagedBinding(f.dir, f.binding, first.lease).status).toBe("scope-mismatch");
  expect(registerManagedBinding(f.dir, { ...f.binding, storageScope: "session-slot" }).status).toBe(
    "conflict",
  );
  expect(activateSharedSlotLease(f.dir, first.lease, identity, 120)).toBe(true);
  expect(readSharedSlotLease(f.dir, f.lease.authBase)).toMatchObject({
    state: "active",
    process: identity,
  });
  expect(registerSharedManagedBinding(f.dir, f.binding, first.lease).status).toBe("created");
  expect(beginSharedSlotLease(f.dir, { ...f.lease, slotId: "slot-b" }).status).toBe("busy");
  expect(retireSharedSlotLease(f.dir, { ...first.lease, state: "active" }, 130)).toBe(true);

  const second = beginSharedSlotLease(f.dir, { ...f.lease, hostInstanceId: "runtime-two" }, 140);
  if (second.status !== "reserved") throw new Error("fixture lease not reserved");
  expect(second.lease.leaseEpoch).toBe(2);
  expect(activateSharedSlotLease(f.dir, first.lease, identity)).toBe(false);
  expect(
    activateSharedSlotLease(f.dir, second.lease, { ...identity, pid: 23456, pgid: 23456 }),
  ).toBe(true);
  expect(retireSharedSlotLease(f.dir, { ...first.lease, state: "active" })).toBe(false);
  expect(readSharedSlotLease(f.dir, f.lease.authBase)).toMatchObject({
    ...second.lease,
    state: "active",
  });
  expect(registerSharedManagedBinding(f.dir, f.binding, first.lease).status).toBe("scope-mismatch");
  expect(registerManagedBinding(f.dir, { ...f.binding, storageScope: "session-slot" }).status).toBe(
    "conflict",
  );
});

it("accepts distinct native IDs only under the current lease and preserves the original workspace", () => {
  const f = fixture();
  const lease = active(f);
  expect(registerManagedBinding(f.dir, f.binding).status).toBe("scope-mismatch");
  expect(registerSharedManagedBinding(f.dir, f.binding, lease, 120).status).toBe("created");
  const secondBinding = { ...f.binding, nativeId: "native-b", sessionId: "session-b" };
  expect(registerSharedManagedBinding(f.dir, secondBinding, lease).status).toBe("created");
  expect(registerSharedManagedBinding(f.dir, secondBinding, lease).status).toBe("existing");
  expect(
    registerSharedManagedBinding(f.dir, { ...f.binding, workspaceId: "re-added" }, lease).status,
  ).toBe("conflict");
  expect(
    registerSharedManagedBinding(f.dir, { ...secondBinding, hostId: "other-salt" }, lease).status,
  ).toBe("scope-mismatch");
  expect(
    registerSharedManagedBinding(f.dir, { ...secondBinding, sessionId: "dup-native" }, lease)
      .status,
  ).toBe("conflict");
  expect(
    registerSharedManagedBinding(
      f.dir,
      { ...secondBinding, sessionId: "foreign", nativeId: "foreign", provider: "devin" },
      lease,
    ).status,
  ).toBe("conflict");
  expect(
    registerManagedBinding(f.dir, {
      ...secondBinding,
      storageScope: "session-slot",
      sessionId: "isolated",
    }).status,
  ).toBe("conflict");
  expect(readManagedSlotOwners(f.dir, "shared-slot", lease.slotId)).toMatchObject({
    active: 2,
    retired: 0,
  });
  expect(readManagedBinding(f.dir, f.binding)).toMatchObject({ binding: f.binding });
});

it("limits temporary configuration to unbound IDs under the current lease", () => {
  const f = fixture();
  const lease = active(f);
  const eligible = (id: string) =>
    canConfigureUnboundSharedSession(f.dir, lease, f.binding.provider, id);
  expect(eligible("fresh")).toBe(true);
  expect(registerSharedManagedBinding(f.dir, f.binding, lease, 120).status).toBe("created");
  expect(eligible(f.binding.nativeId)).toBe(false);
  expect(retireManagedBinding(f.dir, f.binding, 130).status).toBe("retired");
  const db = new DatabaseSync(f.file);
  try {
    db.prepare("UPDATE managed_bindings SET host_id=? WHERE session_id=?").run(
      "old-salt",
      f.binding.sessionId,
    );
    expect(eligible(f.binding.nativeId)).toBe(false);
    expect(eligible("fresh")).toBe(true);
    db.prepare("UPDATE managed_bindings SET ownership_mode=? WHERE session_id=?").run(
      "future-mode",
      f.binding.sessionId,
    );
    expect(eligible("fresh")).toBe(false);
  } finally {
    db.close();
  }
});

it("does not authorize temporary configuration with a retired lease or a missing ledger", () => {
  const f = fixture();
  const lease = active(f);
  expect(retireSharedSlotLease(f.dir, { ...lease, state: "active" }, 120)).toBe(true);
  for (const dir of [f.dir, path.join(f.dir, "absent")])
    expect(canConfigureUnboundSharedSession(dir, lease, f.binding.provider, "fresh")).toBe(false);
});

it("protects a retired ID across salt change and rejects unverifiable rows", () => {
  const f = fixture();
  const lease = active(f);
  const second = { ...f.binding, nativeId: "native-b", sessionId: "session-b" };
  expect(registerSharedManagedBinding(f.dir, f.binding, lease, 120).status).toBe("created");
  expect(retireManagedBinding(f.dir, f.binding, 130).status).toBe("retired");
  expect(registerSharedManagedBinding(f.dir, second, lease, 125).status).toBe("created");
  const db = new DatabaseSync(f.file);
  try {
    db.prepare("UPDATE managed_bindings SET host_id=?,ownership_mode=? WHERE session_id=?").run(
      "old-salt",
      "agentkib-managed",
      f.binding.sessionId,
    );
    expect(
      registerSharedManagedBinding(f.dir, { ...f.binding, sessionId: "reuse" }, lease).status,
    ).toBe("conflict");
    db.prepare("UPDATE managed_bindings SET ownership_mode=? WHERE session_id=?").run(
      "future-mode",
      second.sessionId,
    );
  } finally {
    db.close();
  }
  expect(
    registerSharedManagedBinding(
      f.dir,
      { ...f.binding, nativeId: "native-c", sessionId: "session-c" },
      lease,
    ).status,
  ).toBe("conflict");
  expect(readManagedSlotOwners(f.dir, "shared-slot", lease.slotId)).toMatchObject({
    active: 0,
    retired: 1,
    unverified: 1,
  });
});

it("cannot reuse a slot from another authentication root or a previous salt with no active binding", () => {
  const f = fixture();
  const first = active(f);
  expect(registerSharedManagedBinding(f.dir, f.binding, first).status).toBe("created");
  expect(retireSharedSlotLease(f.dir, { ...first, state: "active" })).toBe(true);
  const otherAuth = { ...f.lease, authBase: path.join(f.dir, "other-auth") };
  mkdirSync(otherAuth.authBase);
  expect(beginSharedSlotLease(f.dir, otherAuth).status).toBe("conflict");
  expect(beginSharedSlotLease(f.dir, { ...f.lease, bindingHostId: "other-salt" }).status).toBe(
    "conflict",
  );
  expect(beginSharedSlotLease(f.dir, { ...f.lease, slotId: "fresh-same-salt" }).status).toBe(
    "conflict",
  );
  const second = beginSharedSlotLease(f.dir, {
    ...f.lease,
    slotId: "slot-b",
    bindingHostId: "other-salt",
  });
  expect(second).toMatchObject({ status: "reserved", lease: { leaseEpoch: 2 } });
  expect(reusableSharedSlot(f.dir, f.lease.authBase, f.lease.bindingHostId)).toBe(f.lease.slotId);
  expect(reusableSharedSlot(f.dir, f.lease.authBase, "other-salt")).toBeNull();
});

it("leaves old ledgers readable, and detects a malformed lease without rewriting it", () => {
  const f = fixture();
  saveManagedRecord(f.dir, { id: "codex-session", title: "old" });
  const previousBinding = {
    ...f.binding,
    sessionId: "legacy-session",
    nativeId: "legacy-native",
    slotId: null,
    storageScope: "provider-default",
    ownershipMode: "compat-default",
  } as const;
  expect(registerManagedBinding(f.dir, previousBinding).status).toBe("created");
  expect(readSharedSlotLease(f.dir, f.lease.authBase)).toBeNull();
  const lease = active(f);
  expect(lease.leaseEpoch).toBe(1);
  expect(readManagedBinding(f.dir, previousBinding).status).toBe("active");
  expect(registerSharedManagedBinding(f.dir, f.binding, lease).status).toBe("created");
  const database = openManagedLedger(f.dir)!;
  try {
    database
      .prepare("UPDATE managed_shared_slot_leases SET pid=0 WHERE slot_id=?")
      .run(lease.slotId);
  } finally {
    database.close();
  }
  expect(() => readSharedSlotLease(f.dir, f.lease.authBase)).toThrow("invalid-shared-slot-lease");
  expect(() => beginSharedSlotLease(f.dir, { ...f.lease, slotId: "new" })).toThrow(
    "invalid-shared-slot-lease",
  );
  saveManagedRecord(f.dir, { id: "codex-session", title: "new" });
  expect(readManagedRecord(f.dir, "codex-session")).toMatchObject({ title: "new" });
});

it("backs out a failed reservation atomically, keeping the prior evidence", () => {
  const f = fixture();
  const first = active(f);
  expect(retireSharedSlotLease(f.dir, { ...first, state: "active" })).toBe(true);
  const db = new DatabaseSync(f.file);
  try {
    db.exec(`CREATE TRIGGER fixture_abort BEFORE UPDATE ON managed_shared_slot_leases
      BEGIN SELECT RAISE(ABORT, 'fixture interrupted reservation'); END`);
    expect(() => beginSharedSlotLease(f.dir, { ...f.lease, slotId: "slot-b" })).toThrow(
      "fixture interrupted reservation",
    );
    expect(db.prepare("SELECT slot_id FROM managed_shared_slots ORDER BY slot_id").all()).toEqual([
      { slot_id: "slot-a" },
    ]);
    expect(readSharedSlotLease(f.dir, f.lease.authBase)).toMatchObject({
      state: "retired",
      leaseEpoch: 1,
    });
    db.exec("DROP TRIGGER fixture_abort");
  } finally {
    db.close();
  }
  expect(beginSharedSlotLease(f.dir, { ...f.lease, slotId: "slot-b" })).toMatchObject({
    status: "reserved",
    lease: { leaseEpoch: 2 },
  });
});

function ledgerRandom(seed: number) {
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 0x100000000) * limit);
  };
}

function retiredLeaseHistory(random: ReturnType<typeof ledgerRandom>) {
  const f = fixture();
  const epochs = 2 + random(3);
  let time = 100 + random(1000);
  const history = Array.from({ length: epochs }, (_, index) => {
    const suffix = `${index}-${random(9999)}`;
    const reservation = beginSharedSlotLease(
      f.dir,
      { ...f.lease, slotId: `slot-${suffix}`, bindingHostId: `salt-${suffix}` },
      ++time,
    );
    if (reservation.status !== "reserved") throw new Error("fixture lease not reserved");
    const { lease } = reservation;
    expect(lease.leaseEpoch).toBe(index + 1);
    expect(activateSharedSlotLease(f.dir, lease, identity, ++time)).toBe(true);
    const binding = {
      ...f.binding,
      slotId: lease.slotId,
      hostId: lease.bindingHostId,
      sessionId: `session-${suffix}`,
      nativeId: `native-${suffix}`,
    };
    expect(registerSharedManagedBinding(f.dir, binding, lease, ++time).status).toBe("created");
    if (random(2) === 0)
      expect(retireManagedBinding(f.dir, binding, ++time).status).toBe("retired");
    expect(retireSharedSlotLease(f.dir, { ...lease, state: "active" }, ++time)).toBe(true);
    return lease;
  });

  const newest = history[epochs - 1]!;
  return {
    ...f,
    newest,
    predecessor: history[epochs - 2]!,
    earlier: history[random(epochs - 1)]!,
    next: { ...f.lease, slotId: `fresh-${random(9999)}`, bindingHostId: "fresh-salt" },
    lastTime: time,
  };
}

type History = ReturnType<typeof retiredLeaseHistory>;
type Damage = (db: DatabaseSync, history: History, random: ReturnType<typeof ledgerRandom>) => void;

const ledgerDamage: Record<string, Damage> = {
  "missing tables": (db, _history, random) => {
    const table = random(2) ? "managed_shared_slots" : "managed_shared_slot_leases";
    db.exec(`DROP TABLE ${table}`);
    if (random(2))
      db.exec(
        "DROP TABLE IF EXISTS managed_shared_slots; DROP TABLE IF EXISTS managed_shared_slot_leases",
      );
  },
  "missing rows": (db, _history, random) => {
    db.exec("DELETE FROM managed_shared_slot_leases");
    if (random(2)) db.exec("DELETE FROM managed_shared_slots");
  },
  "empty or malformed auth root": (db, { newest }, random) => {
    db.exec("DELETE FROM managed_shared_slot_leases");
    const badRoots = ["", " ", `relative-${random(9999)}`, `${newest.authBase}${path.sep}.`];
    db.prepare("UPDATE managed_shared_slots SET auth_base=?").run(
      badRoots[random(badRoots.length)]!,
    );
    if (random(2)) db.exec("DELETE FROM managed_bindings");
  },
  "lease points to a complete foreign auth root": (db, { dir, newest }, random) => {
    const other = path.join(dir, `other-${random(9999)}`);
    mkdirSync(other);
    const current = db.prepare("SELECT * FROM managed_shared_slot_leases").get()!;
    db.prepare("INSERT INTO managed_shared_slots(slot_id, auth_base) VALUES(?, ?)").run(
      "other-slot",
      other,
    );
    db.prepare(`INSERT INTO managed_shared_slot_leases
      (auth_base, slot_id, lease_epoch, host_instance_id, binding_host_id, pid, pgid, start_time, state, recorded_at)
      VALUES(?, 'other-slot', 2, 'other-host', 'other-salt', ?, ?, ?, 'retired', ?)`).run(
      other,
      current.pid,
      current.pgid,
      current.start_time,
      current.recorded_at,
    );
    // The foreign root owns two slots at epoch 2. Only the original lease's
    // claim over a slot belonging to the other root is inconsistent.
    db.prepare("UPDATE managed_shared_slots SET auth_base=? WHERE slot_id=?").run(
      other,
      newest.slotId,
    );
  },
  "foreign owner without a lease": (db, { dir, earlier }, random) => {
    const other = path.join(dir, `other-${random(9999)}`);
    mkdirSync(other);
    db.prepare("UPDATE managed_shared_slots SET auth_base=? WHERE slot_id=?").run(
      other,
      earlier.slotId,
    );
  },
  "missing owner for the lease": (db, { newest }) => {
    db.prepare("DELETE FROM managed_shared_slots WHERE slot_id=?").run(newest.slotId);
  },
  "unusable historical slot ID": (db, { earlier }, random) => {
    const badSlots = ["", `../${random(9999)}`, `UPPER-${random(9999)}`, "con"];
    const badSlot = badSlots[random(badSlots.length)]!;
    db.prepare("UPDATE managed_shared_slots SET slot_id=? WHERE slot_id=?").run(
      badSlot,
      earlier.slotId,
    );
    db.prepare("UPDATE managed_bindings SET slot_id=? WHERE slot_id=?").run(
      badSlot,
      earlier.slotId,
    );
  },
  "binding points outside the ledger": (db, { earlier }, random) => {
    db.prepare("UPDATE managed_bindings SET slot_id=? WHERE slot_id=?").run(
      `unowned-${random(9999)}`,
      earlier.slotId,
    );
  },
  "restore older retired lease without newer ownership": (
    db,
    { predecessor, newest, lastTime },
    random,
  ) => {
    db.prepare(`UPDATE managed_shared_slot_leases
      SET slot_id=?, lease_epoch=?, binding_host_id=?, recorded_at=? WHERE auth_base=?`).run(
      predecessor.slotId,
      predecessor.leaseEpoch,
      predecessor.bindingHostId,
      lastTime - 1 - random(2),
      newest.authBase,
    );
    db.prepare("DELETE FROM managed_shared_slots WHERE slot_id=?").run(newest.slotId);
  },
  "epoch below the retained ownership history": (db, { newest }, random) => {
    db.prepare("UPDATE managed_shared_slot_leases SET lease_epoch=?").run(
      1 + random(newest.leaseEpoch - 1),
    );
  },
  "unusable lease values": (db, _history, random) => {
    const statements = [
      "lease_epoch=0",
      `lease_epoch=${random(9999)}.5`,
      `host_instance_id=''`,
      `binding_host_id=''`,
      `state='future-${random(9999)}'`,
      `recorded_at=-${1 + random(9999)}`,
    ];
    db.exec(`UPDATE managed_shared_slot_leases SET ${statements[random(statements.length)]}`);
  },
  "contradictory process identity and retirement": (db, _history, random) => {
    const statements = [
      "state='active', pid=NULL, pgid=NULL, start_time=NULL",
      "state='intent'",
      "state='retired', pgid=NULL",
      `state='retired', pgid=pid+${1 + random(9999)}`,
      "state='retired', start_time=''",
    ];
    db.exec(`UPDATE managed_shared_slot_leases SET ${statements[random(statements.length)]}`);
  },
};

it.each([0x1008, 0x2d81, 0x51a7, 0x8d9b, 0x913c, 0xb0a6, 0xdb5c, 0xff1d])(
  "rejects generated insufficient lease evidence without changing the ledger (seed %i)",
  (seed) => {
    const random = ledgerRandom(seed);
    for (const [fault, damage] of Object.entries(ledgerDamage)) {
      const history = retiredLeaseHistory(random);
      const db = new DatabaseSync(history.file);
      try {
        db.exec("PRAGMA ignore_check_constraints=ON");
        damage(db, history, random);
        expectRejectedWithoutCommit(db, history, fault);
      } finally {
        db.close();
      }
    }
  },
);

it("continues complete generated retirement histories at precisely the next epoch", () => {
  const random = ledgerRandom(0xe104);
  for (let run = 0; run < 8; run++) {
    const { dir, next, newest } = retiredLeaseHistory(random);
    expect(readSharedSlotLease(dir, next.authBase)).toMatchObject({
      ...newest,
      state: "retired",
    });
    expect(beginSharedSlotLease(dir, next)).toMatchObject({
      status: "reserved",
      lease: { leaseEpoch: newest.leaseEpoch + 1 },
    });
  }
});

it("does not replace a coherent retired lease whose epoch has no safe successor", () => {
  const { dir, file, next } = retiredLeaseHistory(ledgerRandom(0x1f2a));
  const db = new DatabaseSync(file);
  try {
    db.prepare("UPDATE managed_shared_slot_leases SET lease_epoch=?").run(Number.MAX_SAFE_INTEGER);
    const before = sqliteLedgerState(db);
    expect(readSharedSlotLease(dir, next.authBase)).toMatchObject({
      state: "retired",
      leaseEpoch: Number.MAX_SAFE_INTEGER,
    });
    expect(() => beginSharedSlotLease(dir, next)).toThrow("invalid-shared-slot-lease");
    expect(sqliteLedgerState(db)).toEqual(before);
  } finally {
    db.close();
  }
});

function expectRejectedWithoutCommit(
  db: DatabaseSync,
  { dir, next, newest }: History,
  fault: string,
) {
  const before = {
    ledger: sqliteLedgerState(db),
    schema: db.prepare("SELECT * FROM sqlite_schema ORDER BY name").all(),
    version: db.prepare("PRAGMA data_version").get(),
  };
  for (const [operation, run] of [
    ["read", () => readSharedSlotLease(dir, next.authBase)],
    ["reuse", () => reusableSharedSlot(dir, next.authBase, next.bindingHostId)],
    ["new slot", () => beginSharedSlotLease(dir, next)],
    ["original slot", () => beginSharedSlotLease(dir, newest)],
  ] as const) {
    expect.soft(run, `${fault} · ${operation}`).toThrow("invalid-shared-slot-lease");
    expect
      .soft(
        {
          ledger: sqliteLedgerState(db),
          schema: db.prepare("SELECT * FROM sqlite_schema ORDER BY name").all(),
          version: db.prepare("PRAGMA data_version").get(),
        },
        `${fault} · ${operation} committed a change`,
      )
      .toEqual(before);
  }
}

it.each([
  ["zero epoch", "lease_epoch=0"],
  ["text epoch", "lease_epoch='unknown'"],
  ["BLOB auth root", "auth_base=x'01ff'"],
  ["unknown state", "state='unrecognized'"],
  ["negative timestamp", "recorded_at=-1"],
  ["active without identity", "state='active',pid=NULL,pgid=NULL,start_time=NULL"],
])("rejects the critical %s boundary independently of the seed", (fault, assignment) => {
  const history = retiredLeaseHistory(ledgerRandom(0x711b));
  const db = new DatabaseSync(history.file);
  try {
    db.exec("PRAGMA ignore_check_constraints=ON");
    db.exec(`UPDATE managed_shared_slot_leases SET ${assignment}`);
    expectRejectedWithoutCommit(db, history, fault);
  } finally {
    db.close();
  }
});

it("uses complete retired history even when an unrelated auth directory was moved", () => {
  const f = fixture();
  const a = active(f);
  expect(registerSharedManagedBinding(f.dir, f.binding, a).status).toBe("created");
  expect(retireSharedSlotLease(f.dir, { ...a, state: "active" })).toBe(true);
  const b = { ...f.lease, authBase: path.join(f.dir, "other-auth"), slotId: "other-slot" };
  mkdirSync(b.authBase);
  const second = beginSharedSlotLease(f.dir, b);
  if (second.status !== "reserved") throw new Error("fixture could not reserve other root");
  expect(activateSharedSlotLease(f.dir, second.lease, identity)).toBe(true);
  expect(retireSharedSlotLease(f.dir, { ...second.lease, state: "active" })).toBe(true);
  renameSync(a.authBase, path.join(f.dir, "moved-auth"));

  expect(readSharedSlotLease(f.dir, a.authBase)).toMatchObject({ state: "retired" });
  expect(readSharedSlotLease(f.dir, b.authBase)).toMatchObject({ state: "retired" });
  expect(reusableSharedSlot(f.dir, b.authBase, b.bindingHostId)).toBeNull();
  expect(beginSharedSlotLease(f.dir, { ...b, slotId: "other-new-slot" })).toMatchObject({
    status: "reserved",
    lease: { leaseEpoch: 2 },
  });
  const c = { ...f.lease, authBase: path.join(f.dir, "fresh-auth"), slotId: "fresh-slot" };
  mkdirSync(c.authBase);
  expect(beginSharedSlotLease(f.dir, c)).toMatchObject({
    status: "reserved",
    lease: { leaseEpoch: 1 },
  });
});

it("retires an unsettled missing root without invalidating leases in a healthy root", () => {
  const f = fixture();
  const missing = active(f);
  const healthy = { ...f.lease, authBase: path.join(f.dir, "healthy"), slotId: "healthy-slot" };
  mkdirSync(healthy.authBase);
  const healthyLease = beginSharedSlotLease(f.dir, healthy);
  if (healthyLease.status !== "reserved") throw new Error("fixture lease not reserved");
  expect(activateSharedSlotLease(f.dir, healthyLease.lease, identity)).toBe(true);
  renameSync(missing.authBase, path.join(f.dir, "moved-auth"));

  expect(() => readSharedSlotLease(f.dir, missing.authBase)).toThrow("unsettled-shared-slot-root");
  expect(readSharedSlotLease(f.dir, missing.authBase, { allowUnsettledRoot: true })).toMatchObject({
    ...missing,
    state: "active",
    process: identity,
  });
  expect(() => beginSharedSlotLease(f.dir, f.lease)).toThrow("invalid-shared-slot-auth-base");
  expect(() => activateSharedSlotLease(f.dir, missing, identity)).toThrow(
    "invalid-shared-slot-auth-base",
  );
  expect(() => reusableSharedSlot(f.dir, missing.authBase, missing.bindingHostId)).toThrow(
    "invalid-shared-slot-auth-base",
  );
  expect(readSharedSlotLease(f.dir, healthy.authBase)).toMatchObject({
    ...healthyLease.lease,
    state: "active",
  });
  const binding = { ...f.binding, slotId: healthy.slotId };
  expect(registerSharedManagedBinding(f.dir, binding, healthyLease.lease).status).toBe("created");
  expect(reusableSharedSlot(f.dir, healthy.authBase, healthy.bindingHostId)).toBe(healthy.slotId);
  expect(retireSharedSlotLease(f.dir, { ...healthyLease.lease, state: "active" })).toBe(true);
  expect(beginSharedSlotLease(f.dir, healthy)).toMatchObject({
    status: "reserved",
    lease: { leaseEpoch: 2 },
  });
  expect(retireSharedSlotLease(f.dir, { ...missing, state: "active" })).toBe(true);
  expect(retireSharedSlotLease(f.dir, { ...missing, state: "active" })).toBe(false);
  expect(readSharedSlotLease(f.dir, missing.authBase)).toMatchObject({
    ...missing,
    state: "retired",
    process: identity,
  });
});

function sqliteLedgerState(db: DatabaseSync) {
  const rows = (table: string) => {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
      return null;
    return db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  };
  return {
    leases: rows("managed_shared_slot_leases"),
    owners: rows("managed_shared_slots"),
    bindings: rows("managed_bindings"),
  };
}

it("allows a new auth root while another auth root has complete lease evidence", () => {
  const f = fixture();
  const lease = active(f);
  expect(registerSharedManagedBinding(f.dir, f.binding, lease).status).toBe("created");
  const other = { ...f.lease, authBase: path.join(f.dir, "other-auth"), slotId: "other-slot" };
  mkdirSync(other.authBase);

  expect(readSharedSlotLease(f.dir, other.authBase)).toBeNull();
  expect(reusableSharedSlot(f.dir, other.authBase, other.bindingHostId)).toBeNull();
  expect(beginSharedSlotLease(f.dir, other)).toMatchObject({
    status: "reserved",
    lease: { leaseEpoch: 1 },
  });
  expect(readSharedSlotLease(f.dir, lease.authBase)).toMatchObject({ state: "active" });
});

it("detects an unowned shared tombstone even when another auth root has complete evidence", () => {
  const f = fixture();
  const lease = active(f);
  expect(registerSharedManagedBinding(f.dir, f.binding, lease).status).toBe("created");
  expect(retireManagedBinding(f.dir, f.binding).status).toBe("retired");
  const other = {
    ...f.lease,
    authBase: path.join(f.dir, "other-auth"),
    slotId: "other-slot",
    bindingHostId: "other-salt",
  };
  mkdirSync(other.authBase);
  expect(beginSharedSlotLease(f.dir, other).status).toBe("reserved");
  const db = new DatabaseSync(f.file);
  try {
    db.prepare("DELETE FROM managed_shared_slot_leases WHERE auth_base=?").run(lease.authBase);
    db.prepare("DELETE FROM managed_shared_slots WHERE slot_id=?").run(lease.slotId);

    const before = sqliteLedgerState(db);
    expect(() =>
      beginSharedSlotLease(f.dir, {
        ...f.lease,
        slotId: "fresh-slot",
        bindingHostId: "new-salt",
      }),
    ).toThrow("invalid-shared-slot-lease");
    expect(sqliteLedgerState(db)).toEqual(before);
  } finally {
    db.close();
  }
});

it.each(["compat-default", "imported-copy"] as const)(
  "treats a shared-slot binding with %s ownership as unverified",
  (ownershipMode) => {
    const f = fixture();
    const lease = active(f);
    expect(registerSharedManagedBinding(f.dir, f.binding, lease, 120).status).toBe("created");
    const db = new DatabaseSync(f.file);
    try {
      db.prepare("UPDATE managed_bindings SET ownership_mode=? WHERE session_id=?").run(
        ownershipMode,
        f.binding.sessionId,
      );
    } finally {
      db.close();
    }

    expect.soft(readManagedBinding(f.dir, f.binding)).toEqual({ status: "scope-mismatch" });
    expect.soft(readManagedSlotOwners(f.dir, "shared-slot", lease.slotId)).toEqual({
      status: "available",
      active: 0,
      retired: 0,
      unverified: 1,
    });
    expect(reusableSharedSlot(f.dir, lease.authBase, lease.bindingHostId)).toBeNull();
    const second = { ...f.binding, nativeId: "native-b", sessionId: "session-b" };
    expect(registerSharedManagedBinding(f.dir, { ...second, ownershipMode }, lease).status).toBe(
      "scope-mismatch",
    );
    expect(registerSharedManagedBinding(f.dir, second, lease).status).toBe("conflict");
    expect(readManagedBinding(f.dir, second)).toEqual({ status: "missing" });
  },
);

it("requires an exact attachment path, rather than a lexical alias of the auth base", () => {
  const f = fixture();
  const alias = path.join(f.dir, "auth-link");
  symlinkSync(f.lease.authBase, alias, process.platform === "win32" ? "junction" : "dir");
  expect(() => beginSharedSlotLease(f.dir, { ...f.lease, authBase: alias })).toThrow(
    "invalid-shared-slot-auth-base",
  );
  expect(existsSync(f.file)).toBe(false);
  const old = active(f);
  expect(retireSharedSlotLease(f.dir, { ...old, state: "intent" })).toBe(false);
  expect(readSharedSlotLease(f.dir, f.lease.authBase)).toMatchObject({ state: "active" });
});

async function raceLedger(
  dir: string,
  jobs: ReadonlyArray<readonly [operation: string, args: unknown[]]>,
) {
  const source = path.join(dir, "race.mjs");
  const entry = path.join(dir, "race.cjs");
  const module = (name: string) =>
    JSON.stringify(
      fileURLToPath(new URL(`../../../packages/backend/src/sessions/${name}.ts`, import.meta.url)),
    );
  writeFileSync(
    source,
    `export * as bindings from ${module("managed-bindings")}; export * as leases from ${module("shared-slot-leases")};`,
  );
  await build({
    configFile: false,
    logLevel: "silent",
    build: {
      target: "node22",
      outDir: dir,
      emptyOutDir: false,
      lib: { entry: source, formats: ["cjs"], fileName: () => "race.cjs" },
      rolldownOptions: {
        external: (id) => id.startsWith("node:") || id === "koffi",
      },
    },
  });
  const barrier = Promise.withResolvers<void>();
  let ready = 0;
  const children: Array<ReturnType<typeof spawn>> = [];
  onTestFinished(async () => {
    await Promise.all(
      children
        .filter((child) => child.exitCode === null && child.signalCode === null)
        .map(
          (child) =>
            new Promise<void>((resolve) => {
              child.once("close", () => resolve());
              child.kill();
            }),
        ),
    );
  });
  const run = (operation: string, args: unknown[]) =>
    new Promise<unknown>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "-e",
          `const { bindings, leases } = require(process.argv[1]);
       const apis = { ...bindings, ...leases };
       process.stdout.write("ready\\n");
       process.stdin.once("data", () => {
         const result = apis[process.argv[2]](...JSON.parse(process.argv[3]));
         process.stdout.write(JSON.stringify(result) + "\\n");
         process.stdin.destroy();
       });`,
          entry,
          operation,
          JSON.stringify(args),
        ],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
      children.push(child);
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (data: string) => {
        const wasReady = stdout.startsWith("ready\n");
        stdout += data;
        if (!wasReady && stdout.startsWith("ready\n") && ++ready === jobs.length) barrier.resolve();
      });
      child.stderr.setEncoding("utf8").on("data", (data: string) => {
        stderr += data;
      });
      child.once("error", reject);
      child.stdin.once("error", reject);
      child.once("close", (code) => {
        if (code === 0) resolve(JSON.parse(stdout.trim().split("\n").at(-1)!));
        else reject(new Error("competing registration failed: " + stderr));
      });
      void barrier.promise.then(() => {
        if (child.exitCode === null) child.stdin.end("go");
      });
    });
  return Promise.all(jobs.map(([operation, args]) => run(operation, args)));
}

it("serializes competing registrations of one native ID across two processes", async () => {
  const f = fixture();
  const lease = active(f);
  const results = await raceLedger(
    f.dir,
    ["left", "right"].map(
      (sessionId) =>
        ["registerSharedManagedBinding", [f.dir, { ...f.binding, sessionId }, lease]] as const,
    ),
  );
  expect(results.map((result) => (result as { status: string }).status).sort()).toEqual([
    "conflict",
    "created",
  ]);
  expect(readManagedSlotOwners(f.dir, "shared-slot", f.lease.slotId)).toMatchObject({
    active: 1,
  });
}, 15_000);

it("serializes two retirements of a missing root with a healthy root reservation", async () => {
  const f = fixture();
  const lease = active(f);
  renameSync(lease.authBase, path.join(f.dir, "moved-auth"));
  const other = { ...f.lease, authBase: path.join(f.dir, "healthy"), slotId: "healthy-slot" };
  mkdirSync(other.authBase);
  const retired = [f.dir, { ...lease, state: "active" }];
  const [a, b, c] = await raceLedger(f.dir, [
    ["retireSharedSlotLease", retired],
    ["retireSharedSlotLease", retired],
    ["beginSharedSlotLease", [f.dir, other]],
  ]);
  expect([a, b].sort()).toEqual([false, true]);
  expect(c).toMatchObject({ status: "reserved", lease: { leaseEpoch: 1 } });
  expect(readSharedSlotLease(f.dir, lease.authBase)).toMatchObject({
    state: "retired",
    leaseEpoch: lease.leaseEpoch,
    process: identity,
  });
  expect(readSharedSlotLease(f.dir, other.authBase)).toMatchObject({
    state: "intent",
    leaseEpoch: 1,
  });
}, 15_000);
