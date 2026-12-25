import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OpenCodeTargetProvider,
  type OpenCodeImportEffectGate,
  type OpenCodePrivilegedTargetLease,
  type OpenCodePrivilegedTargetProvider,
  type OpenCodeSnapshotSource,
  type OpenCodeSnapshotWitness,
  type OpenCodeTargetClaim,
  type OpenCodeTargetIds,
} from "../../../packages/backend/src/agents/opencode/target-provider";

import {
  createOpenCodeHostCustody,
  OpenCodeImportLockError,
  type OpenCodeHostCustody,
} from "../../../packages/backend/src/sessions/opencode-import-lock";

import {
  prepareOpenCodeTargetIntent,
  type OpenCodeTargetIntent,
} from "../../../packages/backend/src/agents/opencode/target-intent";
import { existingFileLeaseBusy } from "../../../packages/backend/src/managed-session-lock";
import { createApprovedOpenCodeTargetFixture } from "./fixtures/opencode-1x-approved-target";

const lockHooks = vi.hoisted(() => ({
  close: undefined as ((file: string, release: () => void) => void) | undefined,
}));

vi.mock("../../../packages/backend/src/managed-session-lock", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../../packages/backend/src/managed-session-lock")>();
  return {
    ...original,
    acquirePortableFileLease(...args: Parameters<typeof original.acquirePortableFileLease>) {
      const close = original.acquirePortableFileLease(...args);
      return () =>
        lockHooks.close && /opencode-import-(?:operation|target)-/.test(args[0])
          ? lockHooks.close(args[0], close)
          : close();
    },
  };
});

function keyLock(dataDir: string, kind: "operation" | "target", value: string) {
  const digest = createHash("sha256").update(value).digest("hex");
  return join(dataDir, `opencode-import-${kind}-${digest}.lock`);
}

const fixtureDatabase = {
  parent: {
    path: "/fixture/target",
    kind: "directory",
    device: "1",
    inode: "2",
    mode: 0o40700,
    birthtimeNs: "1",
  },
  file: {
    path: "/fixture/target/opencode.db",
    kind: "file",
    device: "1",
    inode: "3",
    mode: 0o100600,
    birthtimeNs: "2",
  },
} satisfies OpenCodeTargetClaim["database"];

const leaseId = "fixture-lease";
const cleanups: Array<() => void> = [];
let baselineIntent: OpenCodeTargetIntent;
let claim: OpenCodeTargetClaim;
let ids: OpenCodeTargetIds;
let fixturePayload: string;
let done: Readonly<{ leaseId: string; operationId: string; planHash: string; state: "stopped" }>;

function approvedIntent(options: Parameters<typeof createApprovedOpenCodeTargetFixture>[0]) {
  const fixture = createApprovedOpenCodeTargetFixture(options);
  cleanups.push(fixture.close);
  return prepareOpenCodeTargetIntent(fixture.input);
}

function fixtureIntent(requested: OpenCodeTargetClaim): OpenCodeTargetIntent {
  if (requested === claim) return baselineIntent;
  return approvedIntent({
    operationId: requested.operationId,
    database: requested.database,
    realmId: requested.realmId,
    providerEpoch: requested.providerEpoch,
    action: requested.action,
    registeredId: requested.authority.registeredId,
    targetKind: requested.authority.targetKind,
  });
}

beforeEach(() => {
  baselineIntent = approvedIntent({
    operationId: "00000000-0000-4000-8000-000000000001",
    database: fixtureDatabase,
    realmId: "controlled-fixture",
    providerEpoch: "realm-1",
    registeredId: "workspace-1",
  });
  claim = baselineIntent.claim;
  ids = baselineIntent.ids;
  fixturePayload = baselineIntent.payload;
  done = { leaseId, operationId: claim.operationId, planHash: claim.planHash, state: "stopped" };
});

afterEach(() => {
  lockHooks.close = undefined;
  for (const close of cleanups.splice(0)) close();
});

function snapshot(target: OpenCodeTargetClaim): OpenCodeSnapshotWitness {
  const main = { identity: target.database.file, sha256: "d".repeat(64), bytes: 4096 };
  const wal = {
    identity: { ...target.database.file, path: target.database.file.path + "-wal", inode: "4" },
    sha256: "e".repeat(64),
    bytes: 512,
  };
  const source: OpenCodeSnapshotSource = {
    main,
    wal,
    journalPresent: false,
    shmPresent: true,
  };
  return {
    leaseId,
    snapshotId: "snapshot-1",
    claim: target,
    schema: "1.18.32",
    sourceBefore: source,
    sourceAfter: source,
    copy: {
      main: { sha256: main.sha256, bytes: main.bytes },
      wal: { sha256: wal.sha256, bytes: wal.bytes },
    },
    queried: ids,
    occupied: [],
    noActiveOrganization: true,
  };
}

function fixture() {
  const lease = {
    acquisitionId: "",
    leaseId,
    claim,
    observeFrozenSnapshot: vi.fn<OpenCodePrivilegedTargetLease["observeFrozenSnapshot"]>(async () =>
      snapshot(claim),
    ),
    recheckFrozenSnapshot: vi.fn((): OpenCodeSnapshotWitness | null => snapshot(claim)),
    startImport: vi.fn<OpenCodePrivilegedTargetLease["startImport"]>(() => ({
      settled: Promise.resolve(done),
    })),
    confirmWriterStopped: vi.fn<OpenCodePrivilegedTargetLease["confirmWriterStopped"]>(
      async () => done,
    ),
    release: vi.fn<OpenCodePrivilegedTargetLease["release"]>(async () => {}),
  };
  const acquire = vi.fn<Parameters<typeof makeProvider>[0]>().mockResolvedValue(lease);
  const reconcile = vi.fn<OpenCodePrivilegedTargetProvider["reconcileTargetCustody"]>(
    async (requested, acquisitionId) => ({ claim: requested, acquisitionId, state: "not-held" }),
  );
  return { lease, acquire, reconcile, provider: makeProvider(acquire, undefined, reconcile) };
}

function makeProvider(
  acquireTarget: OpenCodePrivilegedTargetLeaseFactory,
  custody?: OpenCodeHostCustody,
  reconcileTargetCustody: OpenCodePrivilegedTargetProvider["reconcileTargetCustody"] = async (
    claim,
    acquisitionId,
  ) => ({ claim, acquisitionId, state: "not-held" }),
) {
  const held = new Set<string>();
  const syntheticCustody: OpenCodeHostCustody = (operationId, targetKeys) => {
    const keys = [operationId, ...targetKeys];
    if (keys.some((key) => held.has(key))) throw new OpenCodeImportLockError("import-busy");
    for (const key of keys) held.add(key);
    return () => {
      for (const key of keys) held.delete(key);
    };
  };
  return new OpenCodeTargetProvider(custody ?? syntheticCustody, {
    async acquireTarget(claim, acquisitionId, signal) {
      const lease = await acquireTarget(claim, acquisitionId, signal);
      return lease && { ...lease, acquisitionId };
    },
    reconcileTargetCustody,
  });
}

type OpenCodePrivilegedTargetLeaseFactory = OpenCodePrivilegedTargetProvider["acquireTarget"];

const gate: OpenCodeImportEffectGate = (authority, commit) => {
  expect(authority).toEqual(claim.authority);
  return commit();
};

describe.skipIf(process.platform === "win32")("OpenCode B1 target provider", () => {
  it("requires a trusted provider before reading paths or caller evidence", async () => {
    const getTarget = vi.fn(() => claim);
    const input = Object.defineProperty({ ...baselineIntent }, "claim", { get: getTarget });
    const custody = vi.fn();
    await expect(new OpenCodeTargetProvider(custody).acquireTarget(input)).rejects.toThrow(
      "physical-target-unverified",
    );
    expect(custody).not.toHaveBeenCalled();
    expect(getTarget).not.toHaveBeenCalled();
  });

  it("rejects changed payload bytes before touching custody or the provider", async () => {
    const { acquire } = fixture();
    const custody = vi.fn();
    const provider = makeProvider(acquire, custody);
    const intent = fixtureIntent(claim);
    await expect(
      provider.acquireTarget({ ...intent, payload: intent.payload + " altered" }),
    ).rejects.toThrow("physical-target-unverified");
    expect(custody).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
  });

  it("rejects missing or cross-realm provider evidence without observing the target", async () => {
    const { lease, acquire, provider } = fixture();
    acquire.mockResolvedValueOnce(null).mockResolvedValueOnce({
      ...lease,
      claim: { ...claim, realmId: "different-realm" },
    });
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow(
      "physical-target-unverified",
    );
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("outcome-unknown");
    await expect(provider.reconcileAcquisition(claim)).resolves.toBe(true);
    expect(lease.observeFrozenSnapshot).not.toHaveBeenCalled();
    expect(lease.release).not.toHaveBeenCalled();
  });

  it.each(["throws", "cross-realm", "empty ID", "returns an earlier acquisition"])(
    "keeps a recoverable original acquisition when the provider %s",
    async (problem) => {
      const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "ak-opencode-acquisition-")));
      const { lease } = fixture();
      const acquireTarget = vi.fn(
        async (requested: OpenCodeTargetClaim, acquisitionId: string) => ({
          ...lease,
          claim: requested,
          acquisitionId,
        }),
      );
      const reconcileTargetCustody = vi.fn<
        OpenCodePrivilegedTargetProvider["reconcileTargetCustody"]
      >(async (requested, acquisitionId) => ({
        claim: requested,
        acquisitionId,
        state: "not-held",
      }));
      acquireTarget.mockImplementationOnce(async (requested, acquisitionId) => {
        if (problem === "throws") throw new Error("lost acknowledgement");
        return {
          ...lease,
          claim: problem === "cross-realm" ? { ...requested, realmId: "elsewhere" } : requested,
          leaseId: problem === "empty ID" ? "" : lease.leaseId,
          acquisitionId: problem === "returns an earlier acquisition" ? "previous" : acquisitionId,
        };
      });
      const broker = { acquireTarget, reconcileTargetCustody };
      const owner = new OpenCodeTargetProvider(createOpenCodeHostCustody(dataDir), broker);
      const other = new OpenCodeTargetProvider(createOpenCodeHostCustody(dataDir), broker);
      const alias = {
        ...claim,
        operationId: "00000000-0000-4000-8000-000000000002",
        database: {
          ...claim.database,
          file: { ...claim.database.file, path: "/fixture/target/alias.db" },
        },
      };
      const replacement = {
        ...alias,
        database: { ...claim.database, file: { ...claim.database.file, inode: "9" } },
      };
      try {
        await expect(owner.acquireTarget(fixtureIntent(claim))).rejects.toThrow("outcome-unknown");
        await expect(other.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
        await expect(other.acquireTarget(fixtureIntent(alias))).rejects.toThrow("import-busy");
        await expect(other.acquireTarget(fixtureIntent(replacement))).rejects.toThrow(
          "import-busy",
        );
        expect(acquireTarget).toHaveBeenCalledTimes(1);
        await expect(
          owner.reconcileAcquisition({ ...claim, planHash: "9".repeat(64) }),
        ).rejects.toThrow("preview-required");
        expect(reconcileTargetCustody).not.toHaveBeenCalled();
        reconcileTargetCustody.mockImplementationOnce(async (requested) => ({
          claim: requested,
          acquisitionId: "prior-attempt",
          state: "not-held",
        }));
        await expect(owner.reconcileAcquisition(claim)).resolves.toBe(false);
        reconcileTargetCustody.mockImplementationOnce(async (requested, acquisitionId) => ({
          claim: { ...requested, providerEpoch: "different-provider-epoch" },
          acquisitionId,
          state: "not-held",
        }));
        await expect(owner.reconcileAcquisition(claim)).resolves.toBe(false);
        await expect(other.acquireTarget(fixtureIntent(alias))).rejects.toThrow("import-busy");
        const reply =
          Promise.withResolvers<
            Awaited<ReturnType<OpenCodePrivilegedTargetProvider["reconcileTargetCustody"]>>
          >();
        reconcileTargetCustody.mockImplementationOnce(() => reply.promise);
        const recovery = owner.reconcileAcquisition(claim);
        await expect(owner.reconcileAcquisition(claim)).rejects.toThrow("import-busy");
        await expect(other.acquireTarget(fixtureIntent(replacement))).rejects.toThrow(
          "import-busy",
        );
        reply.resolve({
          claim,
          acquisitionId: acquireTarget.mock.calls[0]![1],
          state: "not-held",
        });
        await expect(recovery).resolves.toBe(true);
        expect(reconcileTargetCustody).toHaveBeenCalledTimes(3);
        expect(reconcileTargetCustody).toHaveBeenLastCalledWith(
          ...acquireTarget.mock.calls[0]!.slice(0, 2),
          expect.any(AbortSignal),
        );
        expect(lease.release).not.toHaveBeenCalled();
        expect(lease.startImport).not.toHaveBeenCalled();
        await (await owner.acquireTarget(fixtureIntent(claim))).release();
        for (const retry of [alias, replacement]) {
          await (await other.acquireTarget(fixtureIntent(retry))).release();
        }
        expect(new Set(acquireTarget.mock.calls.map(([, id]) => id)).size).toBe(4);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
  );

  it.each([1, 2, 3])(
    "visits every local lock when inverse release number %i reports an error",
    async (failAt) => {
      const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "ak-opencode-release-")));
      const { lease, acquire } = fixture();
      const provider = makeProvider(acquire, createOpenCodeHostCustody(dataDir));
      const held = await provider.acquireTarget(fixtureIntent(claim));
      const files = readdirSync(dataDir).map((name) => join(dataDir, name));
      let attempts = 0;
      try {
        lockHooks.close = (_file, close) => {
          close();
          if (++attempts === failAt) throw new Error("close reported an error");
        };
        await expect(held.release()).rejects.toThrow("outcome-unknown");
        expect(attempts).toBe(3);
        expect(files.map((file) => existingFileLeaseBusy(file))).toEqual([false, false, false]);
        await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
        await held.release();
        expect(lease.release).toHaveBeenCalledTimes(1);
        expect(attempts).toBe(3);
      } finally {
        lockHooks.close = undefined;
        await held.release();
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
  );

  it("rolls back every acquired local lock when a later one is busy and an earlier close fails", () => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "ak-opencode-rollback-")));
    const custody = createOpenCodeHostCustody(dataDir);
    const held = custody("competitor", ["z"]);
    const first = keyLock(dataDir, "target", "a");
    const operation = keyLock(dataDir, "operation", "original");
    try {
      lockHooks.close = (file, close) => {
        close();
        if (file === first) throw new Error("close reported an error");
      };
      try {
        custody("original", ["a", "z"]);
        throw new Error("unexpectedly acquired a busy target");
      } catch (error) {
        expect(error).toMatchObject({
          reason: "outcome-unknown",
          finishCleanup: expect.any(Function),
        });
        expect(existingFileLeaseBusy(first)).toBe(false);
        expect(existingFileLeaseBusy(operation)).toBe(false);
        expect(() => (error as OpenCodeImportLockError).finishCleanup!()).not.toThrow();
      }
    } finally {
      lockHooks.close = undefined;
      held();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("retains only the unconfirmed local close and does not repeat the broker release", async () => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "ak-opencode-local-pending-")));
    const { lease, acquire, reconcile } = fixture();
    const provider = makeProvider(acquire, createOpenCodeHostCustody(dataDir), reconcile);
    const held = await provider.acquireTarget(fixtureIntent(claim));
    const files = readdirSync(dataDir).map((name) => join(dataDir, name));
    let finishClose: (() => void) | undefined;
    let pendingFile: string | undefined;
    try {
      lockHooks.close = (file, close) => {
        if (!finishClose) {
          finishClose = close;
          pendingFile = file;
          throw new Error("close not confirmed");
        }
        close();
      };
      await expect(held.release()).rejects.toThrow("outcome-unknown");
      expect(files.filter((file) => existingFileLeaseBusy(file))).toEqual([pendingFile]);
      await expect(held.release()).rejects.toThrow("outcome-unknown");
      expect(lease.release).toHaveBeenCalledTimes(1);
      finishClose!();
      await held.release();
      await held.release();
      expect(lease.release).toHaveBeenCalledTimes(1);
      expect(reconcile).not.toHaveBeenCalled();
      expect(files.some((file) => existingFileLeaseBusy(file))).toBe(false);
    } finally {
      lockHooks.close = undefined;
      finishClose?.();
      await held.release();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each(["local acquisition", "explicit broker refusal"])(
    "finishes cleanup for %s without asking the broker to reconcile",
    async (phase) => {
      const { acquire, lease, reconcile } = fixture();
      let pending = true;
      const finish = vi.fn(() => {
        if (pending) throw new OpenCodeImportLockError("outcome-unknown");
      });
      const custody = vi.fn(() => {
        if (phase === "local acquisition" && pending) {
          throw new OpenCodeImportLockError("outcome-unknown", finish);
        }
        return finish;
      });
      acquire.mockResolvedValueOnce(null);
      const provider = makeProvider(acquire, custody, reconcile);
      await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("outcome-unknown");
      await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
      expect(custody).toHaveBeenCalledTimes(1);
      expect(acquire).toHaveBeenCalledTimes(phase === "local acquisition" ? 0 : 1);
      await expect(provider.reconcileAcquisition(claim)).resolves.toBe(false);
      pending = false;
      await expect(provider.reconcileAcquisition(claim)).resolves.toBe(true);
      expect(reconcile).not.toHaveBeenCalled();
      expect(lease.release).not.toHaveBeenCalled();
      expect(lease.startImport).not.toHaveBeenCalled();
    },
  );

  it("continues pending local cleanup without another successful broker reconciliation", async () => {
    const { acquire, lease, reconcile } = fixture();
    const finish = vi.fn<() => void>().mockImplementationOnce(() => {
      throw new OpenCodeImportLockError("outcome-unknown");
    });
    acquire.mockRejectedValueOnce(new Error("unacknowledged acquisition"));
    const provider = makeProvider(acquire, () => finish, reconcile);
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("outcome-unknown");
    await expect(provider.reconcileAcquisition(claim)).resolves.toBe(false);
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
    await expect(provider.reconcileAcquisition(claim)).resolves.toBe(true);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledTimes(2);
    expect(lease.release).not.toHaveBeenCalled();
    expect(lease.startImport).not.toHaveBeenCalled();
  });

  it("keeps one operation, equivalent parent/name, and physical file alias in custody", async () => {
    const { provider, acquire, lease } = fixture();
    const first = provider.acquireTarget(fixtureIntent(claim));
    const alter = { ...claim, operationId: "00000000-0000-4000-8000-000000000002" };
    const realAlias = { ...claim.database.file, path: "/fixture/target/alias.db" };
    const replaced = { ...claim.database.file, inode: "5" };
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
    await expect(
      provider.acquireTarget(
        fixtureIntent({
          ...alter,
          database: { parent: claim.database.parent, file: realAlias },
        }),
      ),
    ).rejects.toThrow("import-busy");
    await expect(
      provider.acquireTarget(
        fixtureIntent({
          ...alter,
          database: { parent: claim.database.parent, file: replaced },
        }),
      ),
    ).rejects.toThrow("import-busy");
    expect(acquire).toHaveBeenCalledTimes(1);
    await (await first).release();
    expect(lease.release).toHaveBeenCalledTimes(1);
    await expect(provider.acquireTarget(fixtureIntent(claim))).resolves.toBeDefined();
  });

  it("serializes physical aliases across separate hosts with registered empty locks", async () => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "ak-opencode-custody-")));
    const { lease } = fixture();
    const acquire = vi.fn(async (requested: OpenCodeTargetClaim) => ({
      ...lease,
      claim: requested,
    }));
    const hostA = makeProvider(acquire, createOpenCodeHostCustody(dataDir));
    const hostB = makeProvider(acquire, createOpenCodeHostCustody(dataDir));
    const alias: OpenCodeTargetClaim = {
      ...claim,
      operationId: "00000000-0000-4000-8000-000000000002",
      database: {
        ...claim.database,
        file: { ...claim.database.file, path: "/fixture/target/alias.db" },
      },
    };
    const held = await hostA.acquireTarget(fixtureIntent(claim));
    try {
      await expect(hostB.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
      await expect(hostB.acquireTarget(fixtureIntent(alias))).rejects.toThrow("import-busy");
      expect(acquire).toHaveBeenCalledTimes(1);
      await held.release();
      const next = await hostB.acquireTarget(fixtureIntent(alias));
      await next.release();
      const files = readdirSync(dataDir);
      expect(files).toHaveLength(5);
      for (const name of files) {
        expect(name).toMatch(/^opencode-import-(operation|target)-[a-f0-9]{64}\.lock$/);
        expect(lstatSync(join(dataDir, name)).size).toBe(0);
      }
    } finally {
      await held.release();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects ambiguous target names and absent files before asking the provider", async () => {
    const { provider, acquire } = fixture();
    const file = { ...claim.database.file, path: "/fixture/target/OpenCode.db" };
    await expect(
      provider.acquireTarget(
        fixtureIntent({
          ...claim,
          database: { parent: claim.database.parent, file },
        }),
      ),
    ).rejects.toThrow("physical-target-unverified");
    expect(acquire).not.toHaveBeenCalled();
  });

  it.each([
    [
      "missing copied WAL",
      (value: OpenCodeSnapshotWitness) => ({
        ...value,
        copy: { ...value.copy, wal: null },
      }),
    ],
    [
      "hot rollback journal",
      (value: OpenCodeSnapshotWitness) => ({
        ...value,
        sourceAfter: { ...value.sourceAfter, journalPresent: true },
      }),
    ],
    [
      "source changed while copying",
      (value: OpenCodeSnapshotWitness) => ({
        ...value,
        sourceAfter: {
          ...value.sourceAfter,
          main: { ...value.sourceAfter.main, sha256: "1".repeat(64) },
        },
      }),
    ],
    [
      "older schema",
      (value: OpenCodeSnapshotWitness) =>
        Object.assign({}, value, { schema: "1.17.0" }) as OpenCodeSnapshotWitness,
    ],
    ["wrong lease", (value: OpenCodeSnapshotWitness) => ({ ...value, leaseId: "former-ticket" })],
    [
      "incomplete ID query",
      (value: OpenCodeSnapshotWitness) => ({
        ...value,
        queried: { ...ids, parts: [] },
      }),
    ],
    ["occupied ID", (value: OpenCodeSnapshotWitness) => ({ ...value, occupied: [ids.parts[0]] })],
  ] as const)("rejects a frozen snapshot with %s before any dispatch", async (_, mutate) => {
    const { provider, lease } = fixture();
    lease.observeFrozenSnapshot.mockResolvedValueOnce(mutate(snapshot(claim)));
    const held = await provider.acquireTarget(fixtureIntent(claim));
    await expect(held.observeFrozenSnapshot()).rejects.toThrow("physical-target-unverified");
    await expect(held.runOnce(gate)).rejects.toThrow("preview-required");
    expect(lease.startImport).not.toHaveBeenCalled();
    await held.release();
  });

  it("accepts a proven main-only snapshot and cannot import from a verify lease", async () => {
    const { provider, lease } = fixture();
    const target = fixtureIntent({ ...claim, action: "verify" });
    const initial = snapshot(target.claim);
    const closed = { ...initial.sourceBefore, wal: null, shmPresent: false };
    lease.claim = target.claim;
    lease.observeFrozenSnapshot.mockResolvedValueOnce({
      ...initial,
      sourceBefore: closed,
      sourceAfter: closed,
      copy: { ...initial.copy, wal: null },
    });
    const held = await provider.acquireTarget(target);
    await expect(held.observeFrozenSnapshot()).resolves.toBeUndefined();
    await expect(held.runOnce(gate)).rejects.toThrow("preview-required");
    expect(lease.startImport).not.toHaveBeenCalled();
    await held.release();
  });

  it("requires independently observed absence of an active organization", async () => {
    const { provider, lease } = fixture();
    lease.observeFrozenSnapshot.mockResolvedValueOnce({
      ...snapshot(claim),
      noActiveOrganization: false,
    });
    const held = await provider.acquireTarget(fixtureIntent(claim));
    await expect(held.observeFrozenSnapshot()).rejects.toThrow("configuration-unverified");
    expect(lease.startImport).not.toHaveBeenCalled();
  });

  it("holds custody through native completion and lets the owner settle before releasing", async () => {
    const { provider, lease } = fixture();
    const ended = Promise.withResolvers<typeof done>();
    lease.startImport.mockReturnValueOnce({ settled: ended.promise });
    const held = await provider.acquireTarget(fixtureIntent(claim));
    await held.observeFrozenSnapshot();
    const completion = held.runOnce(gate);
    expect(lease.startImport).toHaveBeenCalledWith(
      "snapshot-1",
      fixturePayload,
      expect.any(AbortSignal),
    );
    await expect(held.release()).rejects.toThrow("import-busy");
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
    ended.resolve(done);
    await expect(completion).resolves.toBe("stopped");
    await expect(held.runOnce(gate)).rejects.toThrow("preview-required");
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
    await held.release();
    expect(lease.startImport).toHaveBeenCalledTimes(1);
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("refuses a drifted precheck at the actual gate and cannot spend the same gate twice", async () => {
    const { provider, lease } = fixture();
    const held = await provider.acquireTarget(fixtureIntent(claim));
    await held.observeFrozenSnapshot();
    lease.recheckFrozenSnapshot.mockReturnValueOnce({
      ...snapshot(claim),
      snapshotId: "new-snapshot",
    });
    await expect(
      held.runOnce((_, commit) => {
        expect(commit).toThrow("physical-target-unverified");
        return commit();
      }),
    ).rejects.toThrow("preview-required");
    expect(lease.recheckFrozenSnapshot).toHaveBeenCalledTimes(1);
    expect(lease.startImport).not.toHaveBeenCalled();
  });

  it("lets the owner veto and keeps a deferred commit inert", async () => {
    const { provider, lease } = fixture();
    const held = await provider.acquireTarget(fixtureIntent(claim));
    await held.observeFrozenSnapshot();
    let late: (() => unknown) | undefined;
    await expect(
      held.runOnce((_, commit) => {
        late = commit;
        throw new Error("authority revoked");
      }),
    ).rejects.toThrow("preview-required");
    expect(late).toThrow("preview-required");
    expect(lease.recheckFrozenSnapshot).not.toHaveBeenCalled();
    expect(lease.startImport).not.toHaveBeenCalled();
  });

  it("pins after reply loss and requires independently matching stop evidence", async () => {
    const { provider, lease } = fixture();
    lease.startImport.mockReturnValueOnce({ settled: Promise.reject(new Error("transport lost")) });
    lease.confirmWriterStopped.mockResolvedValueOnce({ ...done, operationId: "old-op" });
    const held = await provider.acquireTarget(fixtureIntent(claim));
    await held.observeFrozenSnapshot();
    await expect(held.runOnce(gate)).resolves.toBe("unconfirmed");
    await expect(held.release()).rejects.toThrow("outcome-unknown");
    await expect(held.runOnce(gate)).rejects.toThrow("preview-required");
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
    await expect(held.confirmStopped()).resolves.toBe(false);
    await expect(held.release()).rejects.toThrow("outcome-unknown");
    await expect(held.confirmStopped()).resolves.toBe(true);
    await held.release();
    expect(lease.startImport).toHaveBeenCalledTimes(1);
  });

  it("keeps a lease with unknown release reserved and cannot dispatch from it", async () => {
    const { provider, lease, reconcile } = fixture();
    const held = await provider.acquireTarget(fixtureIntent(claim));
    await held.observeFrozenSnapshot();
    lease.release.mockRejectedValueOnce(new Error("release lost"));
    reconcile.mockImplementationOnce(async (claim, acquisitionId) => ({
      claim,
      acquisitionId,
      state: "unconfirmed",
    }));
    await expect(held.release()).rejects.toThrow("outcome-unknown");
    await expect(held.runOnce(gate)).rejects.toThrow("preview-required");
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
    await expect(held.release()).rejects.toThrow("outcome-unknown");
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
    await held.release();
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(lease.release).toHaveBeenCalledTimes(1);
    expect(lease.startImport).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform === "win32")("OpenCode provider wait boundaries", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
  afterEach(() => vi.useRealTimers());

  function observe(promise: Promise<unknown>) {
    const completed = vi.fn();
    const failed = vi.fn();
    void promise.then(completed, failed);
    return { completed, failed };
  }

  it("accounts for a hung acquisition and ignores an otherwise valid late grant", async () => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "ak-opencode-acquire-timeout-")));
    const { acquire, lease, reconcile } = fixture();
    const provider = makeProvider(acquire, createOpenCodeHostCustody(dataDir), reconcile);
    const peer = makeProvider(acquire, createOpenCodeHostCustody(dataDir));
    const late = Promise.withResolvers<OpenCodePrivilegedTargetLease | null>();
    acquire.mockReturnValueOnce(late.promise);
    try {
      const pending = observe(provider.acquireTarget(fixtureIntent(claim)));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(pending.failed).not.toHaveBeenCalled();
      const signal = acquire.mock.calls[0]![2];
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      expect(pending.failed).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "outcome-unknown" }),
      );
      expect(pending.completed).not.toHaveBeenCalled();
      const files = readdirSync(dataDir).map((name) => join(dataDir, name));
      expect(files).toHaveLength(3);
      expect(files.every((file) => existingFileLeaseBusy(file))).toBe(true);
      await expect(peer.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
      const independent = {
        ...claim,
        operationId: "00000000-0000-4000-8000-000000000003",
        database: {
          ...claim.database,
          file: { ...claim.database.file, path: "/fixture/target/other.db", inode: "9" },
        },
      };
      const independentIntent = fixtureIntent(independent);
      acquire.mockResolvedValueOnce({ ...lease, claim: independentIntent.claim });
      await (await peer.acquireTarget(independentIntent)).release();
      late.resolve(lease);
      await vi.advanceTimersByTimeAsync(0);
      expect(pending.completed).not.toHaveBeenCalled();
      expect(files.every((file) => existingFileLeaseBusy(file))).toBe(true);
      await expect(provider.reconcileAcquisition(claim)).resolves.toBe(true);
      expect(files.some((file) => existingFileLeaseBusy(file))).toBe(false);
      await (await provider.acquireTarget(fixtureIntent(claim))).release();
      expect(lease.startImport).not.toHaveBeenCalled();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("uses the monotonic deadline even if the reply is serviced before the timeout task", async () => {
    const { provider, acquire, lease } = fixture();
    const late = Promise.withResolvers<OpenCodePrivilegedTargetLease | null>();
    const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
    acquire.mockReturnValueOnce(late.promise);
    try {
      const pending = observe(provider.acquireTarget(fixtureIntent(claim)));
      monotonic.mockReturnValue(5_000);
      late.resolve(lease);
      await vi.advanceTimersByTimeAsync(0);
      expect(pending.failed).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "outcome-unknown" }),
      );
      expect(acquire.mock.calls[0]![2].aborted).toBe(true);
      expect(pending.completed).not.toHaveBeenCalled();
      await expect(provider.reconcileAcquisition(claim)).resolves.toBe(true);
    } finally {
      monotonic.mockRestore();
    }
  });

  it("does not accept a late frozen snapshot or enter another observation before cleanup", async () => {
    const { provider, lease, reconcile } = fixture();
    const late = Promise.withResolvers<OpenCodeSnapshotWitness>();
    lease.observeFrozenSnapshot.mockReturnValueOnce(late.promise);
    const target = await provider.acquireTarget(fixtureIntent(claim));
    const observed = observe(target.observeFrozenSnapshot());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(lease.observeFrozenSnapshot.mock.calls[0]![1].aborted).toBe(true);
    expect(observed.failed).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "outcome-unknown" }),
    );
    late.resolve(snapshot(claim));
    await vi.advanceTimersByTimeAsync(0);
    expect(observed.completed).not.toHaveBeenCalled();
    await expect(target.runOnce(gate)).rejects.toThrow("preview-required");
    await expect(target.observeFrozenSnapshot()).rejects.toThrow("import-busy");
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
    await target.release();
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(lease.release).not.toHaveBeenCalled();
    expect(lease.startImport).not.toHaveBeenCalled();
  });

  it("keeps a timed out import as a single dispatched attempt until a separate stop proof", async () => {
    const { provider, lease } = fixture();
    const late = Promise.withResolvers<typeof done>();
    lease.startImport.mockReturnValueOnce({ settled: late.promise });
    const target = await provider.acquireTarget(fixtureIntent(claim));
    await target.observeFrozenSnapshot();
    const launched = observe(target.runOnce(gate));
    expect(lease.startImport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lease.startImport.mock.calls[0]![2].aborted).toBe(true);
    expect(launched.completed).toHaveBeenCalledWith("unconfirmed");
    late.resolve(done);
    await vi.advanceTimersByTimeAsync(0);
    await expect(target.runOnce(gate)).rejects.toThrow("preview-required");
    await expect(target.release()).rejects.toThrow("outcome-unknown");
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
    await expect(target.confirmStopped()).resolves.toBe(true);
    await target.release();
    expect(lease.startImport).toHaveBeenCalledTimes(1);
  });

  it("bounds a hung stop proof and only uses a fresh independently matching result", async () => {
    const { provider, lease } = fixture();
    const late = Promise.withResolvers<typeof done>();
    lease.startImport.mockReturnValueOnce({ settled: Promise.reject(new Error("lost result")) });
    lease.confirmWriterStopped.mockReturnValueOnce(late.promise);
    const target = await provider.acquireTarget(fixtureIntent(claim));
    await target.observeFrozenSnapshot();
    await expect(target.runOnce(gate)).resolves.toBe("unconfirmed");
    const stopped = observe(target.confirmStopped());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stopped.completed).toHaveBeenCalledWith(false);
    expect(lease.confirmWriterStopped.mock.calls[0]![0].aborted).toBe(true);
    late.resolve(done);
    await vi.advanceTimersByTimeAsync(0);
    await expect(target.release()).rejects.toThrow("outcome-unknown");
    await expect(target.confirmStopped()).resolves.toBe(true);
    await target.release();
    expect(lease.confirmWriterStopped).toHaveBeenCalledTimes(2);
  });

  it("can recheck an acquisition after a hung reconciliation without accepting its late reply", async () => {
    const { provider, acquire, reconcile } = fixture();
    type Proof = Awaited<ReturnType<OpenCodePrivilegedTargetProvider["reconcileTargetCustody"]>>;
    const late = Promise.withResolvers<Proof>();
    acquire.mockRejectedValueOnce(new Error("lost acquisition"));
    reconcile.mockReturnValueOnce(late.promise);
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("outcome-unknown");
    const checked = observe(provider.reconcileAcquisition(claim));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(checked.completed).toHaveBeenCalledWith(false);
    expect(reconcile.mock.calls[0]![2].aborted).toBe(true);
    late.resolve({ claim, acquisitionId: reconcile.mock.calls[0]![1], state: "not-held" });
    await vi.advanceTimersByTimeAsync(0);
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
    await expect(provider.reconcileAcquisition(claim)).resolves.toBe(true);
    await (await provider.acquireTarget(fixtureIntent(claim))).release();
    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  it("bounds release and release verification while issuing only one release", async () => {
    const { provider, lease, reconcile } = fixture();
    type Proof = Awaited<ReturnType<OpenCodePrivilegedTargetProvider["reconcileTargetCustody"]>>;
    const release = Promise.withResolvers<void>();
    const late = Promise.withResolvers<Proof>();
    lease.release.mockReturnValueOnce(release.promise);
    reconcile.mockReturnValueOnce(late.promise);
    const target = await provider.acquireTarget(fixtureIntent(claim));
    const initial = observe(target.release());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(initial.failed).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "outcome-unknown" }),
    );
    expect(lease.release.mock.calls[0]![0].aborted).toBe(true);
    release.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const checking = observe(target.release());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(checking.failed).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "outcome-unknown" }),
    );
    late.resolve({ claim, acquisitionId: reconcile.mock.calls[0]![1], state: "not-held" });
    await vi.advanceTimersByTimeAsync(0);
    await expect(provider.acquireTarget(fixtureIntent(claim))).rejects.toThrow("import-busy");
    await target.release();
    expect(lease.release).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledTimes(2);
  });
});
