import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { OPEN_CODE_BINDING_RULES } from "../../../packages/backend/src/agents/opencode/artifacts";
import {
  hashOpenCodeImportBytes,
  openCodeImportPhysicalFingerprint,
  type OpenCodeImportPlanV2,
} from "../../../packages/backend/src/agents/opencode/import-records-schema";
import { prepareOpenCodeTargetIntent } from "../../../packages/backend/src/agents/opencode/target-intent";
import {
  OpenCodeTargetProvider,
  type OpenCodePrivilegedTargetLease,
  type OpenCodeSnapshotWitness,
} from "../../../packages/backend/src/agents/opencode/target-provider";
import { queryOpenCodeSnapshotOccupancy } from "../../../packages/backend/src/agents/opencode/target-snapshot-query";
import { pinnedOpenCodeStorageTables } from "./fixtures/opencode-1x-target-schema";
import { prepareNativeImportPayload } from "../../../packages/backend/src/session-native-import-projection";
import type { SessionDocument } from "../../../packages/backend/src/session-model";
import type {
  OpenCodeImportAuthority,
  OpenCodeImportScope,
} from "../../../packages/backend/src/sessions/opencode-import-authority";

const operationId = "11111111-1111-4111-8111-111111111111";
const suffix = operationId.replaceAll("-", "");
const archiveWorkspaceId = "synthetic-archive";
const workspace = "/synthetic/project";
const hash = hashOpenCodeImportBytes;

function planInput(plan: OpenCodeImportPlanV2) {
  const bytes = Buffer.from(`${JSON.stringify(plan, null, 2)}\n`);
  return {
    bytes,
    reference: { archiveWorkspaceId, operationId, expectedPlanHash: hash(bytes) },
  };
}

function fixture(exists = true) {
  const document: SessionDocument = {
    schema_version: 1,
    source: { agent: "codex", workspace_id: archiveWorkspaceId },
    turns: [
      { id: "1", role: "user", blocks: [{ type: "text", text: "first" }] },
      { id: "2", role: "assistant", blocks: [{ type: "text", text: "second" }] },
    ],
    losses: [],
    redaction_count: 0,
  };
  const targetId = `ses_${suffix}`;
  const model = { provider_id: "demo", model_id: "demo-model" };
  const { expected, payload } = prepareNativeImportPayload(
    "opencode",
    document,
    targetId,
    workspace,
    model,
  );
  const authority: OpenCodeImportAuthority = {
    registeredId: "workspace-registration",
    targetKind: "database",
    scopeEpoch: "2".repeat(32),
    scopeDigest: hash("registered scope"),
  };
  const parent = {
    path: "/synthetic/opencode",
    kind: "directory",
    device: "1",
    inode: "10",
    mode: 0o40700,
    birthtimeNs: null,
  } as const;
  const file = exists
    ? ({
        ...parent,
        path: parent.path + "/continuation.db",
        kind: "file",
        inode: "11",
        mode: 0o100600,
      } as const)
    : null;
  const physical = openCodeImportPhysicalFingerprint(parent, file);
  const scope: OpenCodeImportScope = {
    registeredId: authority.registeredId,
    archiveWorkspaceId,
    project: workspace,
    roots: [workspace],
    targetKind: authority.targetKind,
    realmId: "test-owned-target",
    providerEpoch: "test-generation",
    physicalTargetDigest: physical,
    rules: OPEN_CODE_BINDING_RULES,
    actions: ["import", "verify"],
    continuity: "current",
  };
  const evidence = {
    artifact: hash("fixture binary"),
    selector: hash("fixture selector"),
    physical,
    configuration: hash("fixture configuration"),
  };
  const bindingScope = hash("fixture binding scope");
  const bindingFingerprint = hash(
    JSON.stringify([
      scope.rules,
      bindingScope,
      evidence.artifact,
      evidence.selector,
      physical,
      evidence.configuration,
    ]),
  );
  const plan: OpenCodeImportPlanV2 = {
    schema_version: 2,
    operation_id: operationId,
    workspace_id: archiveWorkspaceId,
    workspace,
    source_session_id: "fixture-source",
    source_fingerprint: hash(JSON.stringify(document)),
    preview_id: "33333333-3333-4333-8333-333333333333",
    target_agent: "opencode",
    target_session_id: targetId,
    model,
    generation: {
      registered_id: authority.registeredId,
      scope_epoch: authority.scopeEpoch,
      scope_digest: authority.scopeDigest,
    },
    binding: {
      rules: OPEN_CODE_BINDING_RULES,
      fingerprint: bindingFingerprint,
      scope: bindingScope,
      evidence,
      database: { path: parent.path + "/continuation.db", parent, file },
    },
    document,
    expected,
    payload,
  };
  return { plan, input: { ...planInput(plan), authority, scope } };
}

describe("OpenCode B2 approved target intent", () => {
  it("derives all three ID sets from the exact payload, including the generated import notice", () => {
    const { input, plan } = fixture();
    const intent = prepareOpenCodeTargetIntent(input);
    expect(intent.ids).toEqual({
      session: `ses_${suffix}`,
      messages: [0, 1, 2].map((index) => `msg_${suffix}_0000000${index}`),
      parts: [0, 1, 2].map((index) => `prt_${suffix}_0000000${index}_00000000`),
    });
    expect(intent.payload).toBe(plan.payload);
    expect(intent.claim).toEqual({
      authority: input.authority,
      realmId: input.scope.realmId,
      providerEpoch: input.scope.providerEpoch,
      database: {
        parent: plan.binding.database.parent,
        file: plan.binding.database.file,
      },
      action: "import",
      operationId,
      planHash: input.reference.expectedPlanHash,
      payloadHash: hash(plan.payload),
      bindingFingerprint: plan.binding.fingerprint,
    });
    Object.assign(input.authority, { scopeEpoch: "9".repeat(32) });
    Object.assign(input.scope, { providerEpoch: "changed" });
    input.bytes.fill(0);
    expect(intent.claim.authority.scopeEpoch).toBe("2".repeat(32));
    expect(intent.claim.providerEpoch).toBe("test-generation");
    expect(intent.payload).toBe(plan.payload);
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

  it.each([false, true])(
    "keeps the approved payload and full SQLite check on one lease (occupied tail part=%s)",
    async (occupied) => {
      const { input, plan } = fixture();
      const intent = prepareOpenCodeTargetIntent(input);
      const { claim, ids } = intent;
      const query = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
      try {
        query.exec(pinnedOpenCodeStorageTables);
        if (occupied) {
          query
            .prepare("INSERT INTO part VALUES (?, ?, ?, 0, 0, '{}')")
            .run(ids.parts.at(-1)!, ids.messages.at(-1)!, ids.session);
        }
        query.exec("PRAGMA query_only = ON");
        const releaseHost = vi.fn();
        const release = vi.fn(async () => {});
        const leaseId = "synthetic-owned-target";
        const stamp = { sha256: hash("fixture database bytes"), bytes: 4096 };
        const source = {
          main: { ...stamp, identity: claim.database.file },
          wal: null,
          journalPresent: false,
          shmPresent: false,
        };
        let witness: OpenCodeSnapshotWitness;
        const inspect = vi.fn<OpenCodePrivilegedTargetLease["observeFrozenSnapshot"]>(
          async (queried) => {
            witness = {
              leaseId,
              snapshotId: "frozen-copy",
              claim,
              schema: "1.18.32",
              sourceBefore: source,
              sourceAfter: source,
              copy: { main: stamp, wal: null },
              queried,
              occupied: queryOpenCodeSnapshotOccupancy(query, queried),
              noActiveOrganization: true,
            };
            return witness;
          },
        );
        const trackedStart = vi.fn<OpenCodePrivilegedTargetLease["startImport"]>(() => ({
          settled: Promise.resolve({
            leaseId,
            operationId: claim.operationId,
            planHash: claim.planHash,
            state: "stopped",
          }),
        }));
        const provider = new OpenCodeTargetProvider(() => releaseHost, {
          async acquireTarget(requested, acquisitionId) {
            expect(requested).toEqual(claim);
            return {
              acquisitionId,
              leaseId,
              claim: requested,
              observeFrozenSnapshot: inspect,
              recheckFrozenSnapshot: () => witness,
              startImport: trackedStart,
              async confirmWriterStopped() {
                throw new Error("unexpected stop check");
              },
              release,
            };
          },
          async reconcileTargetCustody() {
            throw new Error("unexpected reconciliation");
          },
        });
        const lease = await provider.acquireTarget(intent);
        if (occupied) {
          await expect(lease.observeFrozenSnapshot()).rejects.toThrow("physical-target-unverified");
          expect(trackedStart).not.toHaveBeenCalled();
        } else {
          await lease.observeFrozenSnapshot();
          await expect(
            lease.runOnce((approval, commit) => {
              expect(approval).toEqual(input.authority);
              return commit();
            }),
          ).resolves.toBe("stopped");
          expect(trackedStart).toHaveBeenCalledExactlyOnceWith(
            "frozen-copy",
            plan.payload,
            expect.any(AbortSignal),
          );
        }
        expect(inspect).toHaveBeenCalledExactlyOnceWith(ids, expect.any(AbortSignal));
        await lease.release();
        expect(release).toHaveBeenCalledTimes(1);
        expect(releaseHost).toHaveBeenCalledTimes(1);
      } finally {
        query.close();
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

  it("rejects rewritten payload bytes even if the replacement hash was supplied", () => {
    const { input, plan } = fixture();
    const rewritten = planInput({ ...plan, payload: plan.payload.replace("second", "changed") });
    expect(() => prepareOpenCodeTargetIntent({ ...input, ...rewritten })).toThrow(
      "preview-required",
    );
  });

  it.each([
    { registeredId: "another-registration" },
    { targetKind: "data-root" },
    { scopeEpoch: "3".repeat(32) },
    { scopeDigest: hash("another authorization") },
  ] satisfies Partial<OpenCodeImportAuthority>[])(
    "rejects authorization that does not match the approved generation %j",
    (patch) => {
      const { input } = fixture();
      expect(() =>
        prepareOpenCodeTargetIntent({
          ...input,
          authority: { ...input.authority, ...patch },
        }),
      ).toThrow("preview-required");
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
    const { input } = fixture();
    expect(() =>
      prepareOpenCodeTargetIntent({ ...input, scope: { ...input.scope, ...patch } }),
    ).toThrow("preview-required");
  });

  it("requires the current physical target, distinct from the full binding fingerprint", () => {
    const { input, plan } = fixture();
    expect(input.scope.physicalTargetDigest).not.toEqual(plan.binding.fingerprint);
    expect(() =>
      prepareOpenCodeTargetIntent({
        ...input,
        scope: { ...input.scope, physicalTargetDigest: plan.binding.fingerprint },
      }),
    ).toThrow("physical-target-unverified");
    expect(() => prepareOpenCodeTargetIntent(fixture(false).input)).toThrow(
      "physical-target-unverified",
    );
  });
});
