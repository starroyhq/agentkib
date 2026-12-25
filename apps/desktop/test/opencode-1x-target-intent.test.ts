import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hashOpenCodeImportBytes as hash,
  type OpenCodeImportPlanV2,
} from "../../../packages/backend/src/agents/opencode/import-records-schema";
import { inspectOpenCodePath } from "../../../packages/backend/src/agents/opencode/physical";
import {
  prepareOpenCodeTargetIntent,
  type OpenCodeTargetIntent,
} from "../../../packages/backend/src/agents/opencode/target-intent";
import {
  OpenCodeTargetProvider,
  type OpenCodeImportEffectGate,
  type OpenCodePrivilegedTargetLease,
  type OpenCodePrivilegedTargetProvider,
  type OpenCodeSnapshotSource,
  type OpenCodeSnapshotWitness,
  type OpenCodeTargetIds,
} from "../../../packages/backend/src/agents/opencode/target-provider";
import { queryOpenCodeSnapshotOccupancy } from "../../../packages/backend/src/agents/opencode/target-snapshot-query";
import type { OpenCodeImportScope } from "../../../packages/backend/src/sessions/opencode-import-authority";
import { createOpenCodeHostCustody } from "../../../packages/backend/src/sessions/opencode-import-lock";
import {
  createApprovedOpenCodeTargetFixture,
  encodeOpenCodeTargetPlan,
} from "./fixtures/opencode-1x-approved-target";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function fixture(options?: Parameters<typeof createApprovedOpenCodeTargetFixture>[0]) {
  const value = createApprovedOpenCodeTargetFixture(options);
  cleanup.push(value.close);
  return value;
}

type Fixture = ReturnType<typeof fixture>;
type Layer = "main" | "wal";
const numberedSlots = [
  "message 0",
  "message 1",
  "message 2",
  "part 0",
  "part 1",
  "part 2",
] as const;
type Slot = "session" | (typeof numberedSlots)[number];

function occupiedId(ids: OpenCodeTargetIds, slot: Slot) {
  if (slot === "session") return ids.session;
  return (slot.startsWith("message") ? ids.messages : ids.parts)[Number(slot.at(-1))]!;
}

function addOccupied(database: DatabaseSync, ids: OpenCodeTargetIds, slot: Slot) {
  const id = occupiedId(ids, slot);
  database
    .prepare(`INSERT INTO session(
    id, project_id, slug, directory, title, version, time_created, time_updated
  ) VALUES(?, 'global', 'collision', '/fixture', 'Fixture', '1.18.32', 0, 0)`)
    .run(slot === "session" ? id : "support-session");
  if (slot !== "session") {
    database
      .prepare("INSERT INTO message VALUES(?, 'support-session', 0, 0, '{}')")
      .run(slot.startsWith("message") ? id : "support-message");
  }
  if (slot.startsWith("part")) {
    database
      .prepare("INSERT INTO part VALUES(?, 'support-message', 'support-session', 0, 0, '{}')")
      .run(id);
  }
}

function member(path: string) {
  const identity = inspectOpenCodePath(path, "physical-target-unverified")?.identity;
  if (!identity) throw new Error("fixture member missing");
  const bytes = readFileSync(path);
  return { identity, bytes: bytes.length, sha256: hash(bytes) };
}

function frozenCopy(f: Fixture, ids: OpenCodeTargetIds, layer: Layer, occupied?: Slot) {
  const source = f.databasePath;
  const target = join(f.dataDir, "frozen.db");
  if (!f.writer) throw new Error("fixture writer missing");
  if (occupied) addOccupied(f.writer, ids, occupied);
  if (layer === "main") f.writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");

  function sampleSource(): OpenCodeSnapshotSource {
    return {
      main: member(source),
      wal: member(source + "-wal"),
      shmPresent: existsSync(source + "-shm"),
      journalPresent: existsSync(source + "-journal"),
    };
  }
  const sourceBefore = sampleSource();
  expect(sourceBefore.wal?.bytes === 0).toBe(layer === "main" || occupied === undefined);
  copyFileSync(source, target);
  copyFileSync(source + "-wal", target + "-wal");
  const copy = { main: member(target), wal: member(target + "-wal") };
  const sourceAfter = sampleSource();
  const db = new DatabaseSync(target, { readOnly: true, enableForeignKeyConstraints: false });
  cleanup.push(() => db.close());
  expect(queryOpenCodeSnapshotOccupancy(db, ids)).toEqual(
    occupied === undefined ? [] : [occupiedId(ids, occupied)],
  );
  return { db, sourceBefore, sourceAfter, copy, sampleSource };
}

function broker(f: Fixture, copy: ReturnType<typeof frozenCopy>) {
  const acquireCustody = createOpenCodeHostCustody(f.dataDir);
  const releaseHost = vi.fn<(release: () => void) => void>((release) => release());
  const custody = vi.fn<typeof acquireCustody>((operationId, keys) => {
    const release = acquireCustody(operationId, keys);
    return () => releaseHost(release);
  });
  const start = vi.fn<OpenCodePrivilegedTargetLease["startImport"]>();
  const release = vi.fn<OpenCodePrivilegedTargetLease["release"]>().mockResolvedValue(undefined);
  const queried = vi.fn<(ids: OpenCodeTargetIds, signal: AbortSignal) => void>();
  const acquire = vi.fn<OpenCodePrivilegedTargetProvider["acquireTarget"]>(
    async (claim, acquisitionId) => {
      const leaseId = "real-sqlite-fixture";
      let witness: OpenCodeSnapshotWitness;
      start.mockImplementation(() => ({
        settled: Promise.resolve({
          leaseId,
          operationId: claim.operationId,
          planHash: claim.planHash,
          state: "stopped",
        }),
      }));
      return {
        claim,
        acquisitionId,
        leaseId,
        async observeFrozenSnapshot(ids, signal) {
          queried(ids, signal);
          witness = {
            leaseId,
            snapshotId: "frozen-copy",
            claim,
            schema: "1.18.32",
            sourceBefore: copy.sourceBefore,
            sourceAfter: copy.sourceAfter,
            copy: copy.copy,
            queried: ids,
            occupied: queryOpenCodeSnapshotOccupancy(copy.db, ids),
            noActiveOrganization: true,
          };
          return witness;
        },
        recheckFrozenSnapshot: () => witness,
        startImport: start,
        async confirmWriterStopped() {
          throw new Error("unexpected stop check");
        },
        release,
      };
    },
  );
  const provider = new OpenCodeTargetProvider(custody, {
    acquireTarget: acquire,
    async reconcileTargetCustody() {
      throw new Error("unexpected reconciliation");
    },
  });
  return { provider, custody, acquire, queried, start, release, releaseHost };
}

const commit: OpenCodeImportEffectGate = (_approval, accept) => accept();

describe.skipIf(process.platform === "win32")("OpenCode B2 approved target intent", () => {
  it("derives all three ID sets from approved bytes, including the generated import notice", () => {
    const f = fixture();
    const intent = prepareOpenCodeTargetIntent(f.input);
    const suffix = f.plan.operation_id.replaceAll("-", "");
    expect(intent.ids).toEqual({
      session: `ses_${suffix}`,
      messages: [0, 1, 2].map((index) => `msg_${suffix}_0000000${index}`),
      parts: [0, 1, 2].map((index) => `prt_${suffix}_0000000${index}_00000000`),
    });
    expect(intent.claim).toEqual({
      authority: f.authority,
      realmId: f.scope.realmId,
      providerEpoch: f.scope.providerEpoch,
      database: {
        parent: f.plan.binding.database.parent,
        file: f.plan.binding.database.file,
      },
      action: "import",
      operationId: f.plan.operation_id,
      planHash: f.input.reference.expectedPlanHash,
      payloadHash: hash(f.plan.payload),
      bindingFingerprint: f.plan.binding.fingerprint,
    });
    Object.assign(f.scope, { providerEpoch: "changed" });
    f.input.bytes.fill(0);
    expect(intent.claim.providerEpoch).toBe("test-generation");
    expect(intent.payload).toBe(f.plan.payload);
    for (const value of [
      intent,
      intent.ids,
      intent.ids.messages,
      intent.ids.parts,
      intent.claim,
      intent.claim.authority,
      intent.claim.database,
      intent.claim.database.file,
      intent.claim.database.parent,
    ]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
  });

  const intact = (["main", "wal"] as const).flatMap((layer) =>
    ([undefined, "session", ...numberedSlots] as const).map((slot) => [layer, slot] as const),
  );
  it.each(intact)(
    "uses the complete plan on a frozen %s copy with occupied ID %j",
    async (layer, slot) => {
      const f = fixture();
      const intent = prepareOpenCodeTargetIntent(f.input);
      const copy = frozenCopy(f, intent.ids, layer, slot);
      const b = broker(f, copy);
      const lease = await b.provider.acquireTarget(intent);
      try {
        if (slot === undefined) {
          await lease.observeFrozenSnapshot();
          await expect(
            lease.runOnce((approval, accept) => {
              expect(approval).toEqual(f.authority);
              return accept();
            }),
          ).resolves.toBe("stopped");
          expect(b.start).toHaveBeenCalledExactlyOnceWith(
            "frozen-copy",
            f.plan.payload,
            expect.any(AbortSignal),
          );
        } else {
          await expect(lease.observeFrozenSnapshot()).rejects.toThrow("physical-target-unverified");
          expect(b.start).not.toHaveBeenCalled();
        }
        expect(b.queried).toHaveBeenCalledExactlyOnceWith(intent.ids, expect.any(AbortSignal));
      } finally {
        await lease.release();
      }
      expect(b.release).toHaveBeenCalledTimes(1);
      expect(b.releaseHost).toHaveBeenCalledTimes(1);
      expect(copy.sampleSource()).toEqual(copy.sourceAfter);
    },
  );

  const reassembled = (["message 0", "message 2", "part 0", "part 2"] as const).flatMap(
    (slot) =>
      [
        ["wal", slot, "omitted"],
        ["main", slot, "substituted"],
      ] as const,
  );
  it.each(reassembled)(
    "refuses a %s collision with %s %s in the reassembled list",
    async (layer, slot, mutation) => {
      const f = fixture();
      const intent = prepareOpenCodeTargetIntent(f.input);
      const copy = frozenCopy(f, intent.ids, layer, slot);
      const kind = slot.startsWith("message") ? "messages" : "parts";
      const index = Number(slot.at(-1));
      const ids = intent.ids[kind];
      const replaced =
        mutation === "omitted"
          ? ids.filter((_, position) => position !== index)
          : ids.map((id, position) => (position === index ? id.slice(0, -1) + "f" : id));
      const forged = { ...intent, ids: { ...intent.ids, [kind]: replaced } };
      const b = broker(f, copy);
      await expect(b.provider.acquireTarget(forged)).rejects.toThrow("physical-target-unverified");
      expect(b.custody).not.toHaveBeenCalled();
      expect(b.acquire).not.toHaveBeenCalled();
      expect(b.queried).not.toHaveBeenCalled();
      expect(b.start).not.toHaveBeenCalled();
    },
  );

  it("does not grant custody to a same-value copy of an approved intent", async () => {
    const f = fixture();
    const intent = prepareOpenCodeTargetIntent(f.input);
    const copy = frozenCopy(f, intent.ids, "main");
    const b = broker(f, copy);
    await expect(b.provider.acquireTarget({ ...intent })).rejects.toThrow(
      "physical-target-unverified",
    );
    expect(b.custody).not.toHaveBeenCalled();
    expect(b.acquire).not.toHaveBeenCalled();
    expect(b.start).not.toHaveBeenCalled();
  });

  it.each(["original digest", "recomputed digest", "another prepared plan"] as const)(
    "cannot replace the approved body using %s",
    async (variant) => {
      const f = fixture();
      const original = prepareOpenCodeTargetIntent(f.input);
      const copy = frozenCopy(f, original.ids, "wal");
      let forged: OpenCodeTargetIntent;
      if (variant === "another prepared plan") {
        const changedDocument = structuredClone(f.plan.document);
        const block = changedDocument.turns[1]!.blocks[0]!;
        if (block.type !== "text") throw new Error("missing fixture text");
        block.text = "a differently approved body";
        const changedPlan = f.makePlan({ document: changedDocument });
        const changedBytes = encodeOpenCodeTargetPlan(changedPlan);
        const other = prepareOpenCodeTargetIntent({ ...f.input, ...changedBytes });
        expect(other.claim.planHash).not.toBe(original.claim.planHash);
        expect(other.ids).toEqual(original.ids);
        expect(() =>
          prepareOpenCodeTargetIntent({ ...f.input, bytes: changedBytes.bytes }),
        ).toThrow("preview-required");
        forged = { ...other, claim: { ...other.claim, planHash: original.claim.planHash } };
      } else {
        const payload = original.payload.replace("second", "changed without approval");
        forged = {
          ...original,
          payload,
          claim: {
            ...original.claim,
            payloadHash:
              variant === "recomputed digest" ? hash(payload) : original.claim.payloadHash,
          },
        };
      }
      expect(forged.payload).not.toBe(f.plan.payload);
      const b = broker(f, copy);
      await expect(b.provider.acquireTarget(forged)).rejects.toThrow("physical-target-unverified");
      expect(b.custody).not.toHaveBeenCalled();
      expect(b.acquire).not.toHaveBeenCalled();
      expect(b.start).not.toHaveBeenCalled();
    },
  );

  const foreignRegistryScope = [
    { realmId: "another-isolated-realm" },
    { providerEpoch: "another-provider-epoch" },
  ] satisfies Partial<OpenCodeImportScope>[];
  it.each(foreignRegistryScope)(
    "cannot pair the original approved grant with foreign custody %j",
    (patch) => {
      const f = fixture();
      const foreign = { ...f.scope, ...patch };
      expect(f.registry.read(foreign)).toBeUndefined();
      const mixed = {
        ...f.input,
        authority: f.authority,
        scope: foreign,
        readScope: () => foreign,
      };
      expect(() => prepareOpenCodeTargetIntent(mixed)).toThrow("preview-required");
    },
  );

  const realmChanges = foreignRegistryScope.flatMap((patch) =>
    (["acquire", "start"] as const).map((phase) => [phase, patch] as const),
  );
  it.each(realmChanges)("rejects authority drift before %s %j", async (phase, patch) => {
    const f = fixture();
    const intent = prepareOpenCodeTargetIntent(f.input);
    const b = broker(f, frozenCopy(f, intent.ids, "wal"));
    const foreign = { ...f.scope, ...patch };
    if (phase === "acquire") {
      f.setScope(foreign);
      await expect(b.provider.acquireTarget(intent)).rejects.toThrow("preview-required");
      expect(b.custody).not.toHaveBeenCalled();
      expect(b.acquire).not.toHaveBeenCalled();
    } else {
      const lease = await b.provider.acquireTarget(intent);
      try {
        await lease.observeFrozenSnapshot();
        f.setScope(foreign);
        await expect(lease.runOnce(commit)).rejects.toThrow("preview-required");
      } finally {
        await lease.release();
      }
    }
    expect(b.start).not.toHaveBeenCalled();
  });

  it.each(foreignRegistryScope)(
    "rejects authority drift inside the owner gate before committing %j",
    async (patch) => {
      const f = fixture();
      const intent = prepareOpenCodeTargetIntent(f.input);
      const b = broker(f, frozenCopy(f, intent.ids, "wal"));
      const lease = await b.provider.acquireTarget(intent);
      const gate = vi.fn<OpenCodeImportEffectGate>((approval, accept) => {
        expect(approval).toEqual(f.authority);
        f.setScope({ ...f.scope, ...patch });
        return accept();
      });
      try {
        await lease.observeFrozenSnapshot();
        await expect(lease.runOnce(gate)).rejects.toThrow("preview-required");
        expect(gate).toHaveBeenCalledTimes(1);
        expect(b.start).not.toHaveBeenCalled();
      } finally {
        await lease.release();
      }
    },
  );

  it.each(foreignRegistryScope)(
    "imports an actually approved replacement scope %j",
    async (patch) => {
      const f = fixture();
      const previous = prepareOpenCodeTargetIntent(f.input);
      const updated = { ...f.scope, ...patch };
      f.setScope(updated);
      const grant = f.registry.grant(updated);
      const plan = f.makePlan({ operationId: "22222222-2222-4222-8222-222222222222", grant });
      const intent = prepareOpenCodeTargetIntent(f.publish(plan, grant));
      const b = broker(f, frozenCopy(f, intent.ids, "wal"));
      await expect(b.provider.acquireTarget(previous)).rejects.toThrow("preview-required");
      expect(b.acquire).not.toHaveBeenCalled();
      const lease = await b.provider.acquireTarget(intent);
      try {
        await lease.observeFrozenSnapshot();
        await expect(lease.runOnce(commit)).resolves.toBe("stopped");
        expect(b.acquire.mock.calls[0]![0]).toMatchObject({
          realmId: updated.realmId,
          providerEpoch: updated.providerEpoch,
          authority: grant,
        });
        expect(b.start).toHaveBeenCalledExactlyOnceWith(
          "frozen-copy",
          plan.payload,
          expect.any(AbortSignal),
        );
      } finally {
        await lease.release();
      }
    },
  );

  it.each([
    { expectedPlanHash: undefined },
    { expectedPlanHash: hash("not the approved bytes") },
    { archiveWorkspaceId: "other-archive" },
    { operationId: "77777777-7777-4777-8777-777777777777" },
  ])("rejects a missing or mismatched approval reference %j", (patch) => {
    const { input } = fixture();
    expect(() =>
      prepareOpenCodeTargetIntent({ ...input, reference: { ...input.reference, ...patch } }),
    ).toThrow("preview-required");
  });

  it("rejects rewritten payload bytes even if a replacement plan hash was supplied", () => {
    const { input, plan } = fixture();
    const rewritten = encodeOpenCodeTargetPlan({
      ...plan,
      payload: plan.payload.replace("second", "changed"),
    });
    expect(() => prepareOpenCodeTargetIntent({ ...input, ...rewritten })).toThrow(
      "preview-required",
    );
  });

  it.each([
    { registered_id: "another-registration" },
    { scope_epoch: "3".repeat(32) },
    { scope_digest: hash("another authorization") },
  ] satisfies Partial<OpenCodeImportPlanV2["generation"]>[])(
    "rejects an approved generation different from current registry facts %j",
    (patch) => {
      const { input, plan } = fixture();
      const changed = encodeOpenCodeTargetPlan({
        ...plan,
        generation: { ...plan.generation, ...patch },
      });
      expect(() => prepareOpenCodeTargetIntent({ ...input, ...changed })).toThrow(
        "preview-required",
      );
    },
  );

  it.each([
    { registeredId: "another-registration" },
    { archiveWorkspaceId: "another-archive" },
    { project: "/synthetic/another-project" },
    { targetKind: "data-root" },
    { continuity: "unknown" },
    { actions: ["verify"] },
    { rules: "unknown-rules" },
    { realmId: "" },
    { providerEpoch: "" },
  ] satisfies Partial<OpenCodeImportScope>[])("rejects mismatched current scope %j", (patch) => {
    const { input, scope } = fixture();
    expect(() =>
      prepareOpenCodeTargetIntent({ ...input, readScope: () => ({ ...scope, ...patch }) }),
    ).toThrow("preview-required");
  });

  it("requires an existing and currently authorized physical target", () => {
    const missing = fixture({ exists: false });
    expect(() => prepareOpenCodeTargetIntent(missing.input)).toThrow("physical-target-unverified");
    const { input, plan, scope } = fixture();
    expect(scope.physicalTargetDigest).not.toBe(plan.binding.fingerprint);
    expect(() =>
      prepareOpenCodeTargetIntent({
        ...input,
        readScope: () => ({ ...scope, physicalTargetDigest: plan.binding.fingerprint }),
      }),
    ).toThrow();
  });
});
