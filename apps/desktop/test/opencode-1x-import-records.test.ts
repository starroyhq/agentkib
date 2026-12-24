import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, posix } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPEN_CODE_BINDING_RULES } from "../../../packages/backend/src/agents/opencode/artifacts";
import {
  decodeOpenCodeImportReceipt,
  hashOpenCodeImportBytes,
  inspectOpenCodeImportRecords,
  openCodeImportDirectory,
  openCodeImportPhysicalFingerprint,
  publishOpenCodeImportRecord,
  type OpenCodeImportCreatedV2,
  type OpenCodeImportPlanV2,
  type OpenCodeImportReceiptV2,
  type OpenCodeImportRecordCandidate,
} from "../../../packages/backend/src/agents/opencode/import-records";
import type { OpenCodePathIdentity } from "../../../packages/backend/src/agents/opencode/physical";
import type { SessionDocument } from "../../../packages/backend/src/session-model";
import { prepareNativeImportPayload } from "../../../packages/backend/src/session-native-import-projection";
import type { OpenCodeImportScope } from "../../../packages/backend/src/sessions/opencode-import-authority";
import { BackendStore } from "../../../packages/backend/src/store";

const operationId = "11111111-1111-4111-8111-111111111111";
const archiveWorkspaceId = "archive:test";
const alternateOperationId = "99999999-9999-4999-8999-999999999999";
const hash = hashOpenCodeImportBytes;
const authorize = () => true as const;
const bytes = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const dbPath = "/synthetic/opencode/data/continuation.db";
const parent: OpenCodePathIdentity = {
  path: posix.dirname(dbPath),
  kind: "directory",
  device: "1",
  inode: "11",
  mode: 0o40700,
  birthtimeNs: "50000",
};
const file: OpenCodePathIdentity = {
  path: dbPath,
  kind: "file",
  device: "1",
  inode: "12",
  mode: 0o100600,
  birthtimeNs: "51000",
};

function fixture(
  alreadyExists = true,
  {
    workspace = "/synthetic/project",
    operationId: id = operationId,
    generation = {
      registered_id: "synthetic-target",
      scope_epoch: "22222222222222222222222222222222",
      scope_digest: hash("synthetic registry scope"),
    },
  }: {
    workspace?: string;
    operationId?: string;
    generation?: OpenCodeImportPlanV2["generation"];
  } = {},
) {
  const document: SessionDocument = {
    schema_version: 1,
    source: { agent: "codex", workspace_id: archiveWorkspaceId },
    turns: [{ id: "1", role: "user", blocks: [{ type: "text", text: "synthetic conversation" }] }],
    losses: [],
    redaction_count: 0,
  };
  const model = { provider_id: "demo", model_id: "demo-model" };
  const targetId = `ses_${id.replaceAll("-", "")}`;
  const { payload, expected } = prepareNativeImportPayload(
    "opencode",
    document,
    targetId,
    workspace,
    model,
  );
  const scope = hash("synthetic selection");
  const evidence = {
    artifact: hash("binary"),
    selector: hash("selector"),
    physical: openCodeImportPhysicalFingerprint(parent, alreadyExists ? file : null),
    configuration: hash("configuration"),
  };
  const binding = {
    rules: OPEN_CODE_BINDING_RULES,
    fingerprint: hash(
      JSON.stringify([
        OPEN_CODE_BINDING_RULES,
        scope,
        evidence.artifact,
        evidence.selector,
        evidence.physical,
        evidence.configuration,
      ]),
    ),
    scope,
    evidence,
    database: { path: dbPath, parent, file: alreadyExists ? file : null },
  };
  const plan: OpenCodeImportPlanV2 = {
    schema_version: 2,
    operation_id: id,
    workspace_id: archiveWorkspaceId,
    workspace,
    source_session_id: "source-id",
    source_fingerprint: hash(JSON.stringify(document)),
    preview_id: "33333333-3333-4333-8333-333333333333",
    target_agent: "opencode",
    target_session_id: targetId,
    model,
    generation,
    binding,
    document,
    expected,
    payload,
  };
  const planBytes = bytes(plan);
  const planHash = hash(planBytes);
  const reference = { archiveWorkspaceId, operationId: id, expectedPlanHash: planHash };
  const common = {
    schema_version: 2 as const,
    operation_id: id,
    plan_hash: planHash,
    binding_fingerprint: binding.fingerprint,
    generation,
  };
  const created: OpenCodeImportCreatedV2 = { ...common, parent, name: basename(dbPath), file };
  const receipt: OpenCodeImportReceiptV2 = {
    ...common,
    target_session_id: targetId,
    physical_fingerprint: openCodeImportPhysicalFingerprint(parent, file),
    creation_hash: alreadyExists ? null : hash(bytes(created)),
    verified: true,
    launched: false,
    terminal: null,
  };
  return { plan, planBytes, reference, created, receipt };
}

let dataDir: string;
beforeEach(() => {
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), "ak-opencode-import-records-")));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function prepare(value: ReturnType<typeof fixture>): string {
  const { reference, plan, planBytes } = value;
  expect(
    publishOpenCodeImportRecord(
      dataDir,
      { ...reference, kind: "plan", bytes: planBytes },
      authorize,
    ),
  ).toBe("created");
  const directory = openCodeImportDirectory(dataDir, reference);
  writeFileSync(join(directory, "attempted.json"), reference.expectedPlanHash);
  writeFileSync(join(directory, "payload.json"), plan.payload);
  return directory;
}

function publish(
  value: ReturnType<typeof fixture>,
  kind: OpenCodeImportRecordCandidate["kind"],
  data: Uint8Array,
) {
  return publishOpenCodeImportRecord(dataDir, { ...value.reference, kind, bytes: data }, authorize);
}

describe("OpenCode 1.x private v2 import records", () => {
  it("requires authorization and an independently supplied hash before it creates the plan", () => {
    const value = fixture();
    const candidate = { ...value.reference, kind: "plan" as const, bytes: value.planBytes };
    const directory = openCodeImportDirectory(dataDir, value.reference);
    expect(() =>
      publishOpenCodeImportRecord(dataDir, candidate, () => {
        throw new Error("fixture");
      }),
    ).toThrow("not-authorized");
    expect(() =>
      publishOpenCodeImportRecord(
        dataDir,
        { ...candidate, expectedPlanHash: undefined },
        authorize,
      ),
    ).toThrow("invalid-record");
    expect(() =>
      publishOpenCodeImportRecord(
        dataDir,
        { ...candidate, expectedPlanHash: hash("other") },
        authorize,
      ),
    ).toThrow("invalid-record");
    expect(existsSync(directory)).toBe(false);
    expect(publish(value, "plan", value.planBytes)).toBe("created");
    expect(publish(value, "plan", value.planBytes)).toBe("existing");
    expect(readdirSync(directory)).toEqual(["plan.v2.json"]);
    expect(inspectOpenCodeImportRecords(dataDir, value.reference)).toMatchObject({
      kind: "v2",
      attempted: "missing",
      created: { kind: "missing" },
      receipt: { kind: "missing" },
    });
  });

  it.each([true, false])("round-trips a receipt with existing database=%s", (alreadyExists) => {
    const value = fixture(alreadyExists);
    const directory = prepare(value);
    if (!alreadyExists) {
      expect(() => publish(value, "receipt", bytes(value.receipt))).toThrow("invalid-record");
      expect(publish(value, "created", bytes(value.created))).toBe("created");
      expect(publish(value, "created", bytes(value.created))).toBe("existing");
    } else {
      expect(() => publish(value, "created", bytes(value.created))).toThrow("invalid-record");
    }
    expect(publish(value, "receipt", bytes(value.receipt))).toBe("created");
    expect(publish(value, "receipt", bytes(value.receipt))).toBe("existing");
    expect(inspectOpenCodeImportRecords(dataDir, value.reference)).toMatchObject({
      kind: "v2",
      attempted: "valid",
      payload: "valid",
      created: { kind: alreadyExists ? "missing" : "valid" },
      receipt: { kind: "valid", record: value.receipt },
    });
    expect(readdirSync(directory).sort()).toEqual([
      "attempted.json",
      ...(alreadyExists ? [] : ["created.v2.json"]),
      "payload.json",
      "plan.v2.json",
      "receipt.v2.json",
    ]);
  });

  it("does not publish a terminal effect even for a structurally valid historical receipt", () => {
    const value = fixture();
    const directory = prepare(value);
    const candidate = bytes({ ...value.receipt, launched: true, terminal: "Terminal.app" });
    const observed = inspectOpenCodeImportRecords(dataDir, value.reference);
    expect(observed.kind).toBe("v2");
    if (observed.kind !== "v2") throw new Error("missing v2 plan");
    expect(decodeOpenCodeImportReceipt(candidate, observed.decoded).launched).toBe(true);
    expect(() => publish(value, "receipt", candidate)).toThrow("not-authorized");
    expect(existsSync(join(directory, "receipt.v2.json"))).toBe(false);
  });

  it.each([
    ["operation", { operation_id: alternateOperationId }],
    ["plan", { plan_hash: hash("another plan") }],
    ["binding", { binding_fingerprint: hash("another binding") }],
    ["target", { target_session_id: "ses_99999999999999999999999999999999" }],
    ["physical file", { physical_fingerprint: hash("another file") }],
    ["missing-file witness", { creation_hash: hash("another creation") }],
    ["unknown field", { environment: {} }],
  ])(
    "rejects a receipt with a mismatched %s and preserves its original bytes",
    (_label, mismatch) => {
      const value = fixture();
      const directory = prepare(value);
      const damaged = bytes({ ...value.receipt, ...mismatch });
      const receiptPath = join(directory, "receipt.v2.json");
      writeFileSync(receiptPath, damaged);
      expect(inspectOpenCodeImportRecords(dataDir, value.reference)).toMatchObject({
        kind: "v2",
        receipt: { kind: "invalid" },
      });
      expect(() => publish(value, "receipt", bytes(value.receipt))).toThrow("record-conflict");
      expect(readFileSync(receiptPath)).toEqual(damaged);
    },
  );

  it("rejects known-looking created evidence from another generation and does not reuse the original empty slot", () => {
    const value = fixture(false);
    const directory = prepare(value);
    const damaged = bytes({
      ...value.created,
      generation: { ...value.created.generation, scope_epoch: "99999999999999999999999999999999" },
    });
    writeFileSync(join(directory, "created.v2.json"), damaged);
    writeFileSync(
      join(directory, "receipt.v2.json"),
      bytes({ ...value.receipt, creation_hash: hash(damaged) }),
    );
    expect(inspectOpenCodeImportRecords(dataDir, value.reference)).toMatchObject({
      kind: "v2",
      created: { kind: "invalid" },
      receipt: { kind: "invalid" },
    });
  });

  it.each(["payload.json", "attempted.json"])(
    "keeps a receipt unconfirmed when %s is malformed",
    (name) => {
      const value = fixture();
      const directory = prepare(value);
      expect(publish(value, "receipt", bytes(value.receipt))).toBe("created");
      writeFileSync(
        join(directory, name),
        name === "attempted.json"
          ? `${value.reference.expectedPlanHash}\n`
          : `${value.plan.payload} `,
      );
      expect(inspectOpenCodeImportRecords(dataDir, value.reference)).toMatchObject({
        kind: "v2",
        receipt: { kind: "invalid" },
      });
    },
  );

  it.each([
    ["unknown version", (plan: OpenCodeImportPlanV2) => bytes({ ...plan, schema_version: 3 })],
    [
      "unknown nested field",
      (plan: OpenCodeImportPlanV2) =>
        bytes({ ...plan, document: { ...plan.document, new_field: "synthetic" } }),
    ],
    ["wrong projected payload", (plan: OpenCodeImportPlanV2) => bytes({ ...plan, payload: "{}" })],
    [
      "wrong physical fingerprint",
      (plan: OpenCodeImportPlanV2) =>
        bytes({ ...plan, binding: { ...plan.binding, fingerprint: hash("wrong") } }),
    ],
    [
      "duplicate key",
      (plan: OpenCodeImportPlanV2) =>
        Buffer.from(
          `{\n  "operation_id": "${alternateOperationId}",\n${bytes(plan).toString().slice(2)}`,
        ),
    ],
  ])("rejects a %s plan before authorization", (_label, mutate) => {
    const value = fixture();
    const input = mutate(value.plan);
    const guard = vi.fn(authorize);
    expect(() =>
      publishOpenCodeImportRecord(
        dataDir,
        {
          ...value.reference,
          expectedPlanHash: hash(input),
          kind: "plan",
          bytes: input,
        },
        guard,
      ),
    ).toThrow("invalid-record");
    expect(guard).not.toHaveBeenCalled();
  });

  it("preserves v1 data, detects mixed versions, and does not guess the hash from a corrupted v2 plan", () => {
    const value = fixture();
    const directory = openCodeImportDirectory(dataDir, value.reference);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "plan.json"), "legacy plan");
    expect(inspectOpenCodeImportRecords(dataDir, value.reference)).toEqual({ kind: "absent" });
    expect(() => publish(value, "plan", value.planBytes)).toThrow("record-conflict");
    writeFileSync(join(directory, "plan.v2.json"), value.planBytes);
    expect(inspectOpenCodeImportRecords(dataDir, value.reference)).toMatchObject({
      kind: "conflict",
      decoded: { planHash: value.reference.expectedPlanHash },
    });
    writeFileSync(join(directory, "plan.v2.json"), '{"schema_version":2');
    expect(inspectOpenCodeImportRecords(dataDir, value.reference)).toEqual({ kind: "conflict" });
    expect(readFileSync(join(directory, "plan.json"), "utf8")).toBe("legacy plan");
  });

  it("detects a competing historical record appearing at the authorization boundary", () => {
    const value = fixture();
    const directory = openCodeImportDirectory(dataDir, value.reference);
    const recheck = vi.fn(() => {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "receipt.json"), "legacy data");
      return true as const;
    });
    expect(() =>
      publishOpenCodeImportRecord(
        dataDir,
        {
          ...value.reference,
          kind: "plan",
          bytes: value.planBytes,
        },
        recheck,
      ),
    ).toThrow("record-conflict");
    expect(recheck).toHaveBeenCalledOnce();
    expect(existsSync(join(directory, "plan.v2.json"))).toBe(false);
  });

  it("does not publish a plan alongside an unrecognized interrupted artifact", () => {
    const value = fixture();
    const directory = openCodeImportDirectory(dataDir, value.reference);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "partial.tmp"), "fixture interrupted publication");
    expect(inspectOpenCodeImportRecords(dataDir, value.reference)).toEqual({ kind: "invalid" });
    expect(() => publish(value, "plan", value.planBytes)).toThrow("record-conflict");
    expect(readdirSync(directory)).toEqual(["partial.tmp"]);
  });

  it.runIf(process.platform !== "win32")(
    "publishes a real SQLite generation and rejects a stale one without writing",
    () => {
      const workspace = join(dataDir, "project");
      mkdirSync(workspace);
      const store = new BackendStore(join(dataDir, "agentkib.db"));
      try {
        const registeredId = "workspace-a";
        store.sql.run(
          "INSERT INTO workspaces(id,canonical_path,name,manifest_workspace_id,status,last_discovered_at) VALUES (?,?,?,?,?,0)",
          registeredId,
          workspace,
          "workspace",
          archiveWorkspaceId,
          "healthy",
        );
        const registry = store.openCodeImportAuthority;
        const scope: OpenCodeImportScope = {
          registeredId,
          archiveWorkspaceId,
          project: workspace,
          roots: [workspace],
          targetKind: "database",
          realmId: "test-realm",
          providerEpoch: "test-provider-epoch",
          physicalTargetDigest: fixture(true, { workspace }).plan.binding.evidence.physical,
          rules: OPEN_CODE_BINDING_RULES,
          actions: ["import"],
          continuity: "current",
        };
        const permit = registry.grant(scope);
        const generation = {
          registered_id: permit.registeredId,
          scope_epoch: permit.scopeEpoch,
          scope_digest: permit.scopeDigest,
        };
        const value = fixture(true, { workspace, generation });
        const effect = (record: ReturnType<typeof fixture>) => () => ({
          publication: publishOpenCodeImportRecord(
            dataDir,
            {
              ...record.reference,
              kind: "plan",
              bytes: record.planBytes,
            },
            ({ plan }) => {
              expect(plan.generation).toEqual(generation);
              expect(plan.binding.evidence.physical).toBe(scope.physicalTargetDigest);
              return true;
            },
          ),
        });
        expect(
          registry.withCurrentAuthorization(permit, "import", () => scope, effect(value)),
        ).toEqual({ publication: "created" });
        expect(inspectOpenCodeImportRecords(dataDir, value.reference)).toMatchObject({
          kind: "v2",
          decoded: { plan: { generation } },
        });
        const replacement = registry.grant(scope);
        expect(replacement.scopeEpoch).not.toBe(permit.scopeEpoch);
        const stale = fixture(true, { workspace, generation, operationId: alternateOperationId });
        const staleEffect = vi.fn(effect(stale));
        expect(() =>
          registry.withCurrentAuthorization(permit, "import", () => scope, staleEffect),
        ).toThrow("preview-required");
        expect(staleEffect).not.toHaveBeenCalled();
        expect(existsSync(openCodeImportDirectory(dataDir, stale.reference))).toBe(false);
      } finally {
        store.close();
      }
    },
  );

  it("treats an aliased physical record as invalid", () => {
    const value = fixture();
    const directory = prepare(value);
    linkSync(join(directory, "plan.v2.json"), join(dataDir, "alias.json"));
    expect(inspectOpenCodeImportRecords(dataDir, value.reference)).toEqual({ kind: "invalid" });
    expect(() => publish(value, "plan", value.planBytes)).toThrow("record-conflict");
  });
});
