// @vitest-environment node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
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

const leaseEvidenceCases = [
  ["both", false, false, false, "first-use"],
  ["both", false, false, true, "invalid"],
  ["both", false, true, false, "invalid"],
  ["both", false, true, true, "invalid"],
  ["both", true, false, false, "invalid"],
  ["both", true, false, true, "invalid"],
  ["both", true, true, false, "held"],
  ["both", true, true, true, "held"],
  ["lease only", false, false, false, "invalid"],
  ["lease only", false, false, true, "invalid"],
  ["lease only", true, false, false, "invalid"],
  ["lease only", true, false, true, "invalid"],
  ["owner only", false, false, false, "invalid"],
  ["owner only", false, false, true, "invalid"],
  ["owner only", false, true, false, "invalid"],
  ["owner only", false, true, true, "invalid"],
  ["neither", false, false, false, "first-use"],
  ["neither", false, false, true, "invalid"],
] as const;

it.each(leaseEvidenceCases)(
  "handles %s tables with lease=%s owner=%s binding=%s as %s",
  (tables, hasLease, hasOwner, hasBinding, expected) => {
    const f = fixture();
    const lease = active(f);
    if (hasBinding)
      expect(registerSharedManagedBinding(f.dir, f.binding, lease, 120).status).toBe("created");
    const db = new DatabaseSync(f.file);
    try {
      const leaseTable = tables === "both" || tables === "lease only";
      const ownerTable = tables === "both" || tables === "owner only";
      if (!leaseTable) db.exec("DROP TABLE managed_shared_slot_leases");
      else if (!hasLease) db.exec("DELETE FROM managed_shared_slot_leases");
      if (!ownerTable) db.exec("DROP TABLE managed_shared_slots");
      else if (!hasOwner) db.exec("DELETE FROM managed_shared_slots");

      const read = () => readSharedSlotLease(f.dir, lease.authBase);
      const reuse = () => reusableSharedSlot(f.dir, lease.authBase, lease.bindingHostId);
      const reserve = () => beginSharedSlotLease(f.dir, { ...f.lease, slotId: "fresh-slot" });
      if (expected === "first-use") {
        expect(read()).toBeNull();
        expect(reuse()).toBeNull();
        expect(reserve()).toMatchObject({ status: "reserved", lease: { leaseEpoch: 1 } });
      } else if (expected === "held") {
        expect(read()).toMatchObject({ state: "active", leaseEpoch: 1 });
        expect(reuse()).toBe(hasBinding ? lease.slotId : null);
        expect(reserve()).toEqual({ status: "busy" });
      } else {
        const before = sqliteLedgerState(db);
        expect.soft(read).toThrow("invalid-shared-slot-lease");
        expect.soft(reuse).toThrow("invalid-shared-slot-lease");
        expect.soft(reserve).toThrow("invalid-shared-slot-lease");
        expect
          .soft(() => beginSharedSlotLease(f.dir, f.lease))
          .toThrow("invalid-shared-slot-lease");
        expect(sqliteLedgerState(db)).toEqual(before);
      }
    } finally {
      db.close();
    }
  },
);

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

it("serializes competing registrations of one native ID across two processes", async () => {
  const f = fixture();
  const lease = active(f);
  const entry = path.join(f.dir, "register.cjs");
  const source = new URL(
    "../../../packages/backend/src/sessions/managed-bindings.ts",
    import.meta.url,
  );
  await build({
    configFile: false,
    logLevel: "silent",
    build: {
      target: "node22",
      outDir: f.dir,
      emptyOutDir: false,
      lib: { entry: fileURLToPath(source), formats: ["cjs"], fileName: () => "register.cjs" },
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
  const race = (sessionId: string) =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "-e",
          `const {registerSharedManagedBinding}=require(process.argv[1]);
       process.stdout.write("ready\\n");
       process.stdin.once("data",()=> {
         const [dir, binding, lease] = JSON.parse(process.argv[2]);
         const result = registerSharedManagedBinding(dir,binding,lease);
         process.stdout.write(result.status + "\\n");
         process.stdin.destroy();
       });`,
          entry,
          JSON.stringify([f.dir, { ...f.binding, sessionId }, lease]),
        ],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
      children.push(child);
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (data: string) => {
        const wasReady = stdout.startsWith("ready\n");
        stdout += data;
        if (!wasReady && stdout.startsWith("ready\n") && ++ready === 2) barrier.resolve();
      });
      child.stderr.setEncoding("utf8").on("data", (data: string) => {
        stderr += data;
      });
      child.once("error", reject);
      child.stdin.once("error", reject);
      child.once("close", (code) => {
        if (code === 0) resolve(stdout.trim().split("\n").at(-1)!);
        else reject(new Error("competing registration failed: " + stderr));
      });
      void barrier.promise.then(() => {
        if (child.exitCode === null) child.stdin.end("go");
      });
    });
  expect((await Promise.all([race("left"), race("right")])).sort()).toEqual([
    "conflict",
    "created",
  ]);
  expect(readManagedSlotOwners(f.dir, "shared-slot", f.lease.slotId)).toMatchObject({
    active: 1,
  });
}, 15_000);
