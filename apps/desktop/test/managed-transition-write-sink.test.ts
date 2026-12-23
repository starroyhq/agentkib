// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  LeadRegistry,
  defaultLeadScope,
  type Lead,
} from "../../../packages/backend/src/orchestration-registry";
import {
  registerManagedCommitter,
  registerManagedRecordGuard,
} from "../../../packages/backend/src/managed/transition-write-sink";
import { seedLeadFixture } from "./fixtures/seed-lead-fixture";
import { mutateLeadReport } from "../../../packages/backend/src/orchestration/lead-report-commit";

const temporary: string[] = [];
afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
});

function reportFixture() {
  const root = mkdtempSync(join(tmpdir(), "agentkib-managed-write-"));
  temporary.push(root);
  const registry = new LeadRegistry(root, "boot");
  const { sessionId } = registry.create({
    sessionId: "lead",
    deviceId: "device",
    createdAt: "2026-12-04T12:00:00.000Z",
    scope: defaultLeadScope(["workspace"]),
    paused: true,
    reason: "user-paused",
  });
  seedLeadFixture(registry, sessionId, (lead) => {
    lead.reportDeliveries = [{ reportId: "draft", text: "retained draft" }];
  });
  const reread = () => new LeadRegistry(root, "boot").get(sessionId)!;
  return { registry, sessionId, reread };
}

const discard = (reports: NonNullable<Lead["reportDeliveries"]>) => reports.splice(0, 1);
const changes: [string, (lead: Lead) => unknown][] = [
  ["direct field", (lead) => lead.reportDeliveries!.splice(0, 1)],
  ["helper argument", (lead) => discard(lead.reportDeliveries!)],
  [
    "computed field",
    (lead) => lead[["report", "Deliveries"].join("") as "reportDeliveries"]!.splice(0, 1),
  ],
  ["reflection", (lead) => Reflect.set(lead, "reportDeliveries", [])],
];

it.each(changes)(
  "rejects unpermitted report change through %s and preserves the stored draft",
  (_name, change) => {
    const { registry, sessionId, reread } = reportFixture();
    const original = reread();
    expect(() => registry.update(sessionId, change)).toThrow("managed-report-effect-required");
    expect(reread()).toEqual(original);
    registry.update(sessionId, (lead) => {
      lead.paused = false;
    });
    expect(reread()).toMatchObject({ paused: false, reportDeliveries: original.reportDeliveries });
  },
);

it("rejects an indirect SQL write through the managed callback even when an ordinary update is allowed", () => {
  const { registry, sessionId, reread } = reportFixture();
  const original = reread();
  registry.updateReports(sessionId, () => {});
  expect(() =>
    registry.updateReports(sessionId, (lead, _keys, database) => {
      const field = "reportDeliveries";
      const sql = ["UPDATE", "orchestration_leads", "SET record=? WHERE session_id=?"].join(" ");
      database.prepare(sql).run(JSON.stringify({ ...lead, [field]: [] }), sessionId);
    }),
  ).toThrow("managed-record-permit-required");
  expect(reread()).toMatchObject({
    reportDeliveries: original.reportDeliveries,
    revision: original.revision + 1,
  });
});

it.each(["settle", "park", "upgrade", "prune"])(
  "rejects clear through an unproved %s action",
  (action) => {
    const { registry, sessionId, reread } = reportFixture();
    const original = reread();
    expect(() =>
      registry.update(sessionId, (lead) => {
        Reflect.apply(mutateLeadReport, undefined, [
          lead,
          action,
          () => lead.reportDeliveries!.splice(0, 1),
        ]);
      }),
    ).toThrow("managed-report-effect-required");
    expect(reread()).toEqual(original);
  },
);

it("rejects a second table owner and raw writes while allowing unrelated Claude work", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`CREATE TABLE orchestration_leads(session_id TEXT PRIMARY KEY, record TEXT NOT NULL);
      INSERT INTO orchestration_leads VALUES ('one','before'),('other','before');
      CREATE TABLE claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL);
      INSERT INTO claude_host_states VALUES ('serial-session-queue:test:scope','before'),('independent','before');`);
    registerManagedRecordGuard(database);
    expect(() => registerManagedCommitter("orchestration_leads", () => true)).toThrow(
      "managed-record-committer-already-registered",
    );
    database.exec("BEGIN IMMEDIATE");
    expect(() => database.exec("DELETE FROM orchestration_leads WHERE session_id='one'")).toThrow(
      "managed-record-permit-required",
    );
    expect(() =>
      database.exec(
        "UPDATE claude_host_states SET record='after' WHERE session_id LIKE 'serial-%'",
      ),
    ).toThrow("managed-record-permit-required");
    expect(() =>
      database.exec("INSERT OR REPLACE INTO orchestration_leads VALUES ('one','after')"),
    ).toThrow("managed-record-permit-required");
    database.exec("UPDATE claude_host_states SET record='after' WHERE session_id='independent'");
    expect(
      database
        .prepare("SELECT record FROM claude_host_states WHERE session_id='independent'")
        .get(),
    ).toEqual({ record: "after" });
    expect(
      database.prepare("SELECT record FROM orchestration_leads ORDER BY session_id").all(),
    ).toEqual([{ record: "before" }, { record: "before" }]);
    database.exec("ROLLBACK");
  } finally {
    database.close();
  }
});
