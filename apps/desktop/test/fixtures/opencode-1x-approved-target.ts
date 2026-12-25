import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { OPEN_CODE_BINDING_RULES } from "../../../../packages/backend/src/agents/opencode/artifacts";
import {
  hashOpenCodeImportBytes,
  inspectOpenCodeImportRecords,
  openCodeImportPhysicalFingerprint,
  publishOpenCodeImportRecord,
  type OpenCodeImportPlanV2,
} from "../../../../packages/backend/src/agents/opencode/import-records";
import { observeOpenCodeDatabase } from "../../../../packages/backend/src/agents/opencode/physical";
import type { OpenCodeTargetClaim } from "../../../../packages/backend/src/agents/opencode/target-provider";
import type { SessionDocument } from "../../../../packages/backend/src/session-model";
import { prepareNativeImportPayload } from "../../../../packages/backend/src/session-native-import-projection";
import type {
  OpenCodeImportAuthority,
  OpenCodeImportScope,
} from "../../../../packages/backend/src/sessions/opencode-import-authority";
import { BackendStore } from "../../../../packages/backend/src/store";
import { pinnedOpenCodeStorageTables } from "./opencode-1x-target-schema";

const hash = hashOpenCodeImportBytes;
const defaultOperationId = "11111111-1111-4111-8111-111111111111";

export function encodeOpenCodeTargetPlan(plan: OpenCodeImportPlanV2) {
  const bytes = Buffer.from(JSON.stringify(plan, null, 2) + "\n");
  return {
    bytes,
    reference: {
      archiveWorkspaceId: plan.workspace_id,
      operationId: plan.operation_id,
      expectedPlanHash: hash(bytes),
    },
  };
}

/** The filesystem and SQLite rows here are real. The vendor provider remains a test double. */
export function createApprovedOpenCodeTargetFixture({
  action = "import",
  database: suppliedDatabase,
  operationId: initialOperationId = defaultOperationId,
  realmId = "test-owned-target",
  providerEpoch = "test-generation",
  targetKind = "database",
  registeredId = "synthetic-registration",
  exists = true,
}: {
  action?: "import" | "verify";
  database?: OpenCodeTargetClaim["database"];
  operationId?: string;
  realmId?: string;
  providerEpoch?: string;
  targetKind?: "database" | "data-root";
  registeredId?: string;
  exists?: boolean;
} = {}) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), "ak-verified-open-code-target-")));
  const project = join(dataDir, "project");
  const databasePath = join(dataDir, "continuation.db");
  const archiveWorkspaceId = "synthetic-archive";
  let store: BackendStore | undefined;
  let writer: DatabaseSync | undefined;
  function close() {
    try {
      writer?.close();
    } finally {
      try {
        store?.close();
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    }
  }

  try {
    mkdirSync(project);
    if (exists && !suppliedDatabase) {
      writer = new DatabaseSync(databasePath, { enableForeignKeyConstraints: false });
      writer.exec(pinnedOpenCodeStorageTables);
      writer.exec(
        "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)",
      );
    }
    const database = suppliedDatabase ?? observeOpenCodeDatabase(databasePath);
    const selectedPath = database.file?.path ?? databasePath;
    const physical = openCodeImportPhysicalFingerprint(database.parent, database.file);
    store = new BackendStore(join(dataDir, "agentkib.db"));
    store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,manifest_workspace_id,status,last_discovered_at) VALUES (?,?,?,?,?,0)",
      registeredId,
      project,
      "original",
      archiveWorkspaceId,
      "healthy",
    );
    const registry = store.openCodeImportAuthority;
    const scope: OpenCodeImportScope = {
      registeredId,
      archiveWorkspaceId,
      project,
      roots: [project],
      targetKind,
      realmId,
      providerEpoch,
      physicalTargetDigest: physical,
      rules: OPEN_CODE_BINDING_RULES,
      actions: ["import", "verify"],
      continuity: "current",
    };
    const authority = registry.grant(scope);
    let currentScope = scope;
    const readScope = () => currentScope;

    const originalDocument: SessionDocument = {
      schema_version: 1,
      source: { agent: "codex", workspace_id: archiveWorkspaceId },
      turns: [
        { id: "1", role: "user", blocks: [{ type: "text", text: "first" }] },
        { id: "2", role: "assistant", blocks: [{ type: "text", text: "second" }] },
      ],
      losses: [],
      redaction_count: 0,
    };

    function makePlan({
      operationId = initialOperationId,
      document = originalDocument,
      grant = authority,
    }: { operationId?: string; document?: SessionDocument; grant?: OpenCodeImportAuthority } = {}) {
      const targetId = "ses_" + operationId.replaceAll("-", "");
      const model = { provider_id: "demo", model_id: "demo-model" };
      const projection = prepareNativeImportPayload("opencode", document, targetId, project, model);
      const evidence = {
        artifact: hash("fixture binary"),
        selector: hash("fixture selector"),
        physical,
        configuration: hash("fixture configuration"),
      };
      const bindingScope = hash("fixture binding scope");
      const fingerprint = hash(
        JSON.stringify([
          scope.rules,
          bindingScope,
          evidence.artifact,
          evidence.selector,
          physical,
          evidence.configuration,
        ]),
      );
      return {
        schema_version: 2,
        operation_id: operationId,
        workspace_id: archiveWorkspaceId,
        workspace: project,
        source_session_id: "fixture-source",
        source_fingerprint: hash(JSON.stringify(document)),
        preview_id: "33333333-3333-4333-8333-333333333333",
        target_agent: "opencode",
        target_session_id: targetId,
        model,
        generation: {
          registered_id: grant.registeredId,
          scope_epoch: grant.scopeEpoch,
          scope_digest: grant.scopeDigest,
        },
        binding: {
          rules: OPEN_CODE_BINDING_RULES,
          fingerprint,
          scope: bindingScope,
          evidence,
          database: { path: selectedPath, ...database },
        },
        document,
        ...projection,
      } satisfies OpenCodeImportPlanV2;
    }

    function publish(plan: OpenCodeImportPlanV2, grant = authority) {
      const { bytes, reference } = encodeOpenCodeTargetPlan(plan);
      const outcome = registry.withCurrentAuthorization(grant, "import", readScope, () =>
        publishOpenCodeImportRecord(dataDir, { ...reference, kind: "plan", bytes }, () => true),
      );
      const stored = inspectOpenCodeImportRecords(dataDir, reference);
      if (outcome !== "created" || stored.kind !== "v2" || !stored.planBytes.equals(bytes)) {
        throw new Error("fixture-plan-not-persisted");
      }
      return { bytes: stored.planBytes, reference, registry, readScope, action };
    }

    const plan = makePlan();
    return {
      dataDir,
      databasePath,
      writer,
      registry,
      store,
      scope,
      authority,
      plan,
      input: publish(plan),
      makePlan,
      publish,
      setScope(next: OpenCodeImportScope) {
        currentScope = next;
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
