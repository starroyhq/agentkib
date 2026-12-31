// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { seedLeadFixture } from "./fixtures/seed-lead-fixture";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import {
  controlReceiptFingerprint,
  stableJson,
} from "../../../packages/backend/src/sessions/control-fingerprint";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimManagedCommand,
  finishManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  ProviderPolicyControl,
  providerPolicyRequest,
} from "../../../packages/backend/src/sessions/provider-policy-control";
import {
  captureProviderWork,
  initializeProviderWork,
  parkAntigravityActivationWork,
  parkProviderWork,
  restoreParkedProviderReports,
} from "../../../packages/backend/src/sessions/provider-policy-work";
import {
  defaultLeadScope,
  LeadRegistry,
  type Lead,
} from "../../../packages/backend/src/orchestration-registry";
import {
  OrchestrationService,
  type LaneHost,
} from "../../../packages/backend/src/orchestration-service";
import { leadReportTransferAdapter } from "../../../packages/backend/src/agents/lead-report-transfer-adapter";
import { LeadReportTransfers } from "../../../packages/backend/src/orchestration/lead-report-transfer";
import { countLeadAutoTurn } from "../../../packages/backend/src/orchestration/lead-auto-turns";
import {
  type LeadReportDispatch,
  MessageLeadReports,
  leadReportReceiptReader,
  leadReportTransferReceiptReader,
} from "../../../packages/backend/src/message-lead-reports";
import {
  leadReportRequestId,
  leadReportWithdrawalId,
} from "../../../packages/backend/src/orchestration/lead-report-identities";
import {
  leadReportDeliveryArgs,
  reportDeliveryBoundary,
} from "../../../packages/backend/src/orchestration/lead-report-wait";
import { agyReportControlFingerprint } from "../../../packages/backend/src/orchestration/report-sources";
import { queuedLeadReportAuthority } from "../../../packages/backend/src/orchestration/queued-lead-report";
import type { ReportDelivery } from "../../../packages/backend/src/report-delivery";
import {
  bindWorkerReportMessage,
  rememberWorkerReport,
  transferWorkerReportViews,
} from "../../../packages/backend/src/worker-report-ledger";
import { ProviderPolicy } from "../../../packages/backend/src/sessions/provider-policy";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { serialQueueKey } from "../../../packages/backend/src/sessions/serial-queue-requests";
import {
  SessionProviderRegistry,
  type SessionProviders,
} from "../../../packages/backend/src/session-provider";
import { antigravityAcpEnabled } from "../../../packages/backend/src/agents/antigravity/acp-enabled";
import { disabledSessionProviderReader } from "../electron/main/web/disabled-session-providers";

let dir: string | undefined;
function dataDir() {
  return (dir = mkdtempSync(path.join(tmpdir(), "agentkib-provider-policy-")));
}

const fixtureLaneId = "fixture-lane";
function fixtureAgyCanSend() {
  return Object.assign(() => true, {
    queueRouting: { sourceLaneIds: [fixtureLaneId] },
  });
}

function rememberAgyWorkerReport(
  root: string,
  sessionId: string,
  delivery: Parameters<typeof rememberWorkerReport>[2],
) {
  return rememberWorkerReport(root, sessionId, {
    ...delivery,
    sourceLaneIds: delivery.sourceLaneIds ?? [fixtureLaneId],
  });
}

function addFixtureAgyLane(
  registry: LeadRegistry,
  sessionId: string,
  createdAt = "2026-12-01T00:00:00.000Z",
) {
  seedLeadFixture(registry, sessionId, (lead) => {
    lead.lanes = [
      {
        id: fixtureLaneId,
        name: "Fixture Worker",
        sessionId: "fixture-worker-session",
        agent: "antigravity",
        workspaceId: "ws",
        policyId: null,
        title: null,
        createdAt,
        reportedTurns: [],
        lastReport: null,
      },
    ];
  });
}

function productionAgyReportHarness(root: string, report?: ReportDelivery) {
  const leadId = "production-report-lead";
  const workerSession = "fixture-worker-session";
  const deviceId = "fixture-device";
  const boot = "production-report-boot";
  const createdAt = "2026-12-01T00:00:00.000Z";
  const live = async (sessionId: string) => ({
    sessionId,
    workspaceId: "ws",
    status: "idle",
    revision: 4,
    runtimeBootId: boot,
  });
  const control = vi.fn(async (request: Record<string, unknown>, dispatch?: LeadReportDispatch) => {
    dispatch?.beforeDispatch();
    const requestId = String(request.requestId);
    const text = String(request.text ?? "");
    claimManagedCommand(
      root,
      requestId,
      leadId,
      reportCommandFingerprint(leadId, requestId, deviceId, text, "send", {
        ...reportCommandProof,
        runtimeBootId: boot,
      }),
      deviceId,
      {
        operation: "send",
        executionMode: "antigravity-acp-managed",
        expectedRevision: 4,
        runtimeBootId: boot,
        workspaceId: "ws",
        projectAgentLeadCreatedAt: createdAt,
      },
    );
    const reply = {
      requestId,
      sessionId: leadId,
      runtimeBootId: boot,
      accepted: true,
      controlOutcome: "accepted",
      completed: true,
      completionObserved: true,
    };
    finishManagedCommand(root, requestId, reply);
    return reply;
  });
  const reports = new MessageLeadReports({
    dataDir: () => root,
    live,
    queue: async () => ({ data: [] }),
    control,
    receipt: leadReportReceiptReader(() => root),
  });
  const lanes: LaneHost = {
    projectAgentPlatform: "darwin",
    antigravityAcpEnabled: true,
    session: (sessionId) =>
      sessionId === workerSession
        ? { agent: "antigravity", workspaceId: "ws", title: "Fixture Worker" }
        : sessionId === leadId
          ? { agent: "claude-code", workspaceId: "ws", title: "Fixture Lead" }
          : null,
    live,
    events: async () => [],
    workspaces: () => [{ id: "ws", name: "Fixture Workspace" }],
    control: async () => ({ accepted: true, controlOutcome: "accepted" }),
  };
  const sendReport: OrchestrationService["sendReport"] = (
    sessionId,
    device,
    text,
    canSend,
    reportId,
    _timing,
    options,
  ) => reports.send(sessionId, device, text, canSend, reportId, options, true);
  const service = new OrchestrationService(
    root,
    boot,
    lanes,
    (sessionId) => sessionId === leadId,
    sendReport,
  );
  createLeadWithStoredReports(service.registry, {
    sessionId: leadId,
    deviceId,
    createdAt,
    paused: false,
    reason: null,
    scope: defaultLeadScope(["ws"]),
    reportDeliveries: report ? [report] : [],
  });
  addFixtureAgyLane(service.registry, leadId, createdAt);
  return { service, control, leadId, workerSession };
}

it("locks AGY lane provenance at the real orchestration report entry", async () => {
  const root = dataDir();
  const harness = productionAgyReportHarness(root);
  try {
    await harness.service.laneTurnEnded(
      harness.workerSession,
      "production-turn",
      "completed",
      null,
      undefined,
      "Worker reply",
    );
    await harness.service.catchUp();

    expect(harness.control).toHaveBeenCalledOnce();
    expect(harness.service.registry.get(harness.leadId)?.reportDeliveries).toEqual([]);
    const database = openManagedLedger(root, true)!;
    try {
      expect(
        database
          .prepare(
            "SELECT lane_id FROM worker_report_lane_bindings WHERE session_id=? ORDER BY report_id",
          )
          .all(harness.leadId),
      ).toEqual([{ lane_id: fixtureLaneId }]);
    } finally {
      database.close();
    }
  } finally {
    await harness.service.close();
  }
});

it("rejects a missing lane at the real AGY report delivery entry", async () => {
  const root = dataDir();
  const report = { reportId: randomUUID(), text: "Missing lane report", attempted: true };
  const harness = productionAgyReportHarness(root, report);
  try {
    await harness.service.catchUp();

    expect(harness.control).not.toHaveBeenCalled();
    expect(harness.service.registry.get(harness.leadId)?.reportDeliveries).toMatchObject([
      {
        reportId: report.reportId,
        failure: { code: "control-outcome-unconfirmed" },
      },
    ]);
  } finally {
    await harness.service.close();
  }
});

function createLeadWithStoredReports(
  registry: LeadRegistry,
  { reportDeliveries, providerParkedReports, ...identity }: Parameters<LeadRegistry["create"]>[0],
) {
  const { sessionId } = registry.create(identity);
  seedLeadFixture(registry, sessionId, (lead) => {
    if (reportDeliveries !== undefined) lead.reportDeliveries = reportDeliveries;
    if (providerParkedReports !== undefined) lead.providerParkedReports = providerParkedReports;
  });
  return registry.observeLead(sessionId)!;
}

function openPolicyFixture(root: string): DatabaseSync {
  openManagedLedger(root, true)!.close();
  return new DatabaseSync(managedLedgerPath(root));
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  vi.useRealTimers();
});

const reportCommandProof = { expectedRevision: 4, runtimeBootId: "prior-runtime" };
function reportCommandFingerprint(
  sessionId: string,
  requestId: string,
  deviceId: string,
  text: string,
  operation = "send",
  proof = reportCommandProof,
) {
  return agyReportControlFingerprint(
    { sessionId, requestId, deviceId, text, operation, ...proof, experimentalEnabled: true },
    "ws",
  );
}

describe("Provider master switch policy", () => {
  it("is independent of ACP eligibility and only affects the two providers in this release", () => {
    const home = dataDir();
    const environment = { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "0" };
    const policy = new ProviderPolicy(home, environment);
    expect(antigravityAcpEnabled(environment)).toBe(false);
    expect(policy.disabledSessionProviders()).toEqual({});
    expect(
      new ProviderPolicy(home, {
        AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
        AGENTKIB_DISABLED_SESSION_PROVIDERS: " antigravity, unknown, codex ",
      }).disabledSessionProviders(),
    ).toEqual({ antigravity: "session-unavailable" });
  });

  it("keeps disablement across reboot and honors forced disablement on reopen", () => {
    const root = dataDir();
    const policy = new ProviderPolicy(root, {});
    const park = vi.fn();
    policy.change("devin", false, park);
    expect(park).toHaveBeenCalledExactlyOnceWith(expect.anything(), 1);
    const forced = new ProviderPolicy(root, { AGENTKIB_DISABLED_SESSION_PROVIDERS: "devin" });
    expect(forced.disabledSessionProviders()).toEqual({ devin: "session-unavailable" });
    expect(() => forced.change("devin", true, park)).toThrow("session-unavailable");
    const rebooted = new ProviderPolicy(root, {});
    expect(rebooted.isEnabled("devin")).toBe(false);
    rebooted.change("devin", true, park);
    expect(park).toHaveBeenLastCalledWith(expect.anything(), 2);
    expect(new ProviderPolicy(root, {}).isEnabled("devin")).toBe(true);
  });

  it("rolls back both settings and work when lifecycle persistence fails", () => {
    const root = dataDir();
    const policy = new ProviderPolicy(root, {});
    policy.change("antigravity", false, () => {});
    expect(() =>
      policy.change("antigravity", true, (db) => {
        db.exec("CREATE TABLE should_rollback(id INTEGER PRIMARY KEY)");
        throw new Error("fixture lifecycle write failed");
      }),
    ).toThrow("fixture lifecycle write failed");
    expect(policy.isEnabled("antigravity")).toBe(false);
    const reloaded = new ProviderPolicy(root, {});
    expect(reloaded.isEnabled("antigravity")).toBe(false);
    reloaded.change("antigravity", true, (db, revision) => {
      expect(revision).toBe(2);
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name = 'should_rollback'").get(),
      ).toBeUndefined();
    });
  });

  it("keeps the emergency gate closed when startup cannot park work", () => {
    const root = dataDir();
    new ProviderPolicy(root, {}).change("devin", false, () => {});
    const policy = new ProviderPolicy(root, { AGENTKIB_DISABLED_SESSION_PROVIDERS: "devin" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(() =>
        policy.parkForced((database) => {
          database.exec("CREATE TABLE rolled_back(id INTEGER PRIMARY KEY)");
          throw new Error("simulated startup parking failure");
        }),
      ).not.toThrow();
      expect(warn).toHaveBeenCalledOnce();
      expect(policy.launchRevision("devin")).toBeUndefined();
      policy.parkForced((database) => {
        expect(
          database.prepare("SELECT 1 FROM sqlite_master WHERE name='rolled_back'").get(),
        ).toBeUndefined();
      });
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it("does not treat a damaged policy as an enabled provider", () => {
    const root = dataDir();
    mkdirSync(path.join(root, "codex-managed"), { mode: 0o700 });
    writeFileSync(path.join(root, "codex-managed/executions.sqlite"), "invalid db", {
      mode: 0o600,
    });
    expect(new ProviderPolicy(root, {}).disabledSessionProviders()).toEqual({
      antigravity: "session-unavailable",
      devin: "session-unavailable",
    });
  });

  it("retries a failed settings read after backoff without accidentally enabling a disabled provider", () => {
    vi.useFakeTimers();
    const root = dataDir();
    const directory = path.join(root, "codex-managed");
    const file = path.join(directory, "executions.sqlite");
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(file, "invalid db", { mode: 0o600 });
    const recovering = new ProviderPolicy(root, {});
    expect(recovering.isEnabled("antigravity")).toBe(false);
    rmSync(file);
    new ProviderPolicy(root, {}).change("devin", false, () => {});
    expect(recovering.isEnabled("antigravity")).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(recovering.isEnabled("antigravity")).toBe(true);
    expect(recovering.isEnabled("devin")).toBe(false);
  });

  it("gates registered controls but preserves resident turns for shutdown", () => {
    const policy = new ProviderPolicy(dataDir(), {});
    const providers = {
      antigravity: { agent: "antigravity" },
      devin: { agent: "devin", runningSessionIds: () => ["resident"] },
    } as SessionProviders;
    const registry = new SessionProviderRegistry(providers, (id) => policy.isEnabled(id));
    expect(registry.get("antigravity")).toBe(providers.antigravity);
    expect(registry.require("devin")).toBe(providers.devin);
    policy.change("antigravity", false, () => {});
    policy.change("devin", false, () => {});
    expect(registry.get("antigravity")).toBeUndefined();
    expect(registry.typed("devin")).toBeUndefined();
    expect(registry.creatable("devin")).toBeUndefined();
    expect(registry.runningSessionIds()).toEqual(new Set(["resident"]));
  });
});

describe("local Provider policy settings", () => {
  it("projects changes under the existing access capability and preserves the last result on read failure", async () => {
    const policy = new ProviderPolicy(dataDir(), {});
    const nativeGate = { antigravity: "antigravity-acp-disabled" };
    const request = vi.fn(async () => ({ status: "ok", providers: policy.rows() }));
    const read = disabledSessionProviderReader({
      disabledSessionProviders: nativeGate,
      historyRequest: request,
    });
    expect(await read()).toEqual(nativeGate);
    policy.change("devin", false, () => {});
    policy.change("antigravity", false, () => {});
    const disabled = { antigravity: "session-unavailable", devin: "session-unavailable" };
    expect(await read()).toEqual(disabled);
    request.mockRejectedValueOnce(new Error("read failed"));
    expect(await read()).toEqual(disabled);
    policy.change("devin", true, () => {});
    policy.change("antigravity", true, () => {});
    expect(await read()).toEqual(nativeGate);
  });
  it("returns five rows with two writable values and gives an environment override priority", () => {
    const root = dataDir();
    new ProviderPolicy(root, {}).change("devin", false, () => {});
    const policy = new ProviderPolicy(root, {
      AGENTKIB_DISABLED_SESSION_PROVIDERS: "antigravity,codex",
    });
    const control = new ProviderPolicyControl(root, policy, {
      capture: vi.fn(),
      park: vi.fn(),
      committed: vi.fn(),
    });
    expect(control.request({ action: "status" })).toEqual({
      status: "ok",
      providers: [
        {
          agent: "codex",
          savedEnabled: true,
          enabled: true,
          canChange: false,
          forcedOff: false,
          revision: 0,
        },
        {
          agent: "claude-code",
          savedEnabled: true,
          enabled: true,
          canChange: false,
          forcedOff: false,
          revision: 0,
        },
        {
          agent: "deepseek-harness",
          savedEnabled: true,
          enabled: true,
          canChange: false,
          forcedOff: false,
          revision: 0,
        },
        {
          agent: "devin",
          savedEnabled: false,
          enabled: false,
          canChange: true,
          forcedOff: false,
          revision: 1,
        },
        {
          agent: "antigravity",
          savedEnabled: true,
          enabled: false,
          canChange: false,
          forcedOff: true,
          revision: 0,
        },
      ],
    });
    expect(
      control.request({ action: "change", agent: "codex", enabled: false, expectedRevision: 0 })
        .status,
    ).toBe("stale");
    expect(
      control.request({
        action: "change",
        agent: "antigravity",
        enabled: true,
        expectedRevision: 0,
      }).status,
    ).toBe("stale");
    expect(() => providerPolicyRequest({ action: "status", confirmed: true })).toThrow();
  });

  it("binds confirmation to the runtime, version, and undisplayed identities", () => {
    const root = dataDir();
    const policy = new ProviderPolicy(root, {});
    const active = new Map([
      ["a", "a1"],
      ["b", "b1"],
      ["c", "c1"],
      ["d", "d1"],
    ]);
    const work = {
      capture: () => captureProviderWork(undefined, "devin", () => null, active),
      park: vi.fn(),
      committed: vi.fn(),
    };
    const control = new ProviderPolicyControl(root, policy, work);
    const change = {
      action: "change",
      agent: "devin",
      enabled: false,
      expectedRevision: 0,
    } as const;
    const before = control.request(change);
    expect(before).toMatchObject({
      status: "confirmation-required",
      impact: {
        total: 4,
        objects: [
          { id: "a", kind: "running" },
          { id: "b", kind: "running" },
          { id: "c", kind: "running" },
        ],
      },
    });
    if (before.status !== "confirmation-required") throw new Error("missing confirmation");
    const confirm = { ...change, confirmationToken: before.impact.confirmationToken };
    expect(new ProviderPolicyControl(root, policy, work).request(confirm).status).toBe(
      "confirmation-required",
    );
    active.set("d", "d2");
    const after = control.request(confirm);
    expect(after.status).toBe("confirmation-required");
    expect(policy.isEnabled("devin")).toBe(true);
    expect(work.park).not.toHaveBeenCalled();
    if (after.status !== "confirmation-required") throw new Error("missing confirmation");
    expect(
      control.request({ ...confirm, confirmationToken: after.impact.confirmationToken }).status,
    ).toBe("ok");
    expect(work.park).toHaveBeenCalledTimes(1);
    expect(work.committed).toHaveBeenCalledExactlyOnceWith("devin", false);
    expect(control.request({ ...change, enabled: true }).status).toBe("stale");
    expect(new ProviderPolicy(root, {}).isEnabled("devin")).toBe(false);
  });

  it("parks owner delegation, admitted queues, holds and old report IDs in the policy transaction", () => {
    const root = dataDir();
    const visited = new Map([
      ["lead", { agent: "devin", title: "Lead", workspace_id: "ws" }],
      ["worker", { agent: "devin", title: "Worker", workspace_id: "ws" }],
      ["other", { agent: "antigravity", title: "Other", workspace_id: "ws" }],
    ]);
    const session = (id: string) => visited.get(id);
    const database = openPolicyFixture(root);
    database.exec(
      "CREATE TABLE orchestration_leads (session_id TEXT PRIMARY KEY, record TEXT); CREATE TABLE claude_host_states (session_id TEXT PRIMARY KEY, record TEXT); CREATE TABLE managed_usage_limits (session_id TEXT PRIMARY KEY, record TEXT);",
    );
    const queue = [
      { id: "a", requestId: "req-a", status: "dispatched" },
      { id: "b", requestId: "req-b", status: "claimed" },
      { id: "c", requestId: "req-c", status: "pending" },
    ];
    try {
      for (const id of ["worker", "other"]) {
        database
          .prepare("INSERT INTO claude_host_states VALUES (?,?)")
          .run(
            `serial-session-queue:${id}:key`,
            JSON.stringify({ version: 1, revision: 1, paused: false, work: queue }),
          );
        database
          .prepare("INSERT INTO managed_usage_limits VALUES (?,?)")
          .run(id, JSON.stringify({ continueAt: 5_000, resetsAt: 4_000 }));
      }
      for (const id of ["lead", "other"]) {
        database.prepare("INSERT INTO orchestration_leads VALUES (?,?)").run(
          id,
          JSON.stringify({
            sessionId: id,
            revision: 4,
            paused: true,
            reason: "user-paused",
            resumeOnMessage: true,
            lanes: id === "other" ? [{ id: "lane", sessionId: "worker", agent: "devin" }] : [],
            pendingReports: [],
            reportDeliveries:
              id === "other"
                ? [
                    {
                      reportId: "original-receipt",
                      sourceLaneIds: ["lane"],
                      text: "old report",
                      attempted: true,
                    },
                    { reportId: "unrelated", text: "other work" },
                  ]
                : [],
          }),
        );
      }
    } finally {
      database.close();
    }
    const policy = new ProviderPolicy(root, {});
    policy.change("devin", false, (db) => parkProviderWork(db, "devin", session));
    new ProviderPolicy(root, {}).change("devin", true, () => {});
    const forced = new ProviderPolicy(root, { AGENTKIB_DISABLED_SESSION_PROVIDERS: "devin" });
    forced.parkForced((db) => parkProviderWork(db, "devin", session));
    const reopened = openManagedLedger(root)!;
    try {
      const read = (table: string, id: string) =>
        JSON.parse(
          String(
            reopened.prepare(`SELECT record FROM ${table} WHERE session_id=?`).get(id)?.record,
          ),
        );
      const lead = read("orchestration_leads", "lead");
      expect(lead).toMatchObject({ paused: true, reason: "user-paused", revision: 5 });
      expect(lead).not.toHaveProperty("resumeOnMessage");
      expect(lead).not.toHaveProperty("scope");
      expect(
        reopened.prepare("SELECT 1 FROM lead_report_submit_gates WHERE session_id=?").get("lead"),
      ).toBeUndefined();
      const other: Lead = read("orchestration_leads", "other");
      expect(other.reportDeliveries?.map(({ reportId }) => reportId)).toEqual(["unrelated"]);
      expect(other.providerParkedReports).toMatchObject([
        { reportId: "original-receipt", attempted: true },
      ]);
      restoreParkedProviderReports(other, () => false);
      expect(other.providerParkedReports).toHaveLength(1);
      restoreParkedProviderReports(other, () => true);
      expect(other.reportDeliveries?.map(({ reportId }) => reportId)).toEqual([
        "original-receipt",
        "unrelated",
      ]);
      expect(other.providerParkedReports).toBeUndefined();
      expect(read("claude_host_states", "serial-session-queue:worker:key")).toMatchObject({
        paused: true,
        reason: "user-paused",
        revision: 2,
        work: [queue[0], { ...queue[1], status: "pending" }, queue[2]],
      });
      expect(read("claude_host_states", "serial-session-queue:other:key").work).toEqual(queue);
      expect(read("managed_usage_limits", "worker")).toEqual({
        continueAt: null,
        manual: "cancelled",
        resetsAt: 4_000,
      });
      expect(read("managed_usage_limits", "other")).toEqual({ continueAt: 5_000, resetsAt: 4_000 });
    } finally {
      reopened.close();
    }
  });

  it("rolls back activation and report parking on a failed startup or commit, then retains only verifiably unsent reports for explicit recovery", () => {
    const root = dataDir();
    const session = (id: string) => ({
      agent: id === "lead" ? "antigravity" : "codex",
      title: null,
      workspace_id: "ws",
    });
    const mixed = {
      reportId: "mixed",
      text: "Original mixed batch",
      sourceLaneIds: ["agy", "other"],
    };
    const reports = [
      { reportId: "accepted", text: "Already sent", sourceLaneIds: ["agy"], attempted: true },
      {
        reportId: "unknown",
        text: "With unknown outcome",
        sourceLaneIds: ["agy"],
        attempted: true,
      },
      mixed,
    ];
    const original = {
      sessionId: "lead",
      createdAt: "legacy-lead",
      revision: 4,
      reason: "user-paused",
      paused: true,
      resumeOnMessage: true,
      deviceId: "device-a",
      lanes: [
        { id: "agy", agent: "antigravity", sessionId: "worker" },
        { id: "other", agent: "codex", sessionId: "other-worker" },
      ],
      pendingReports: [],
      reportDeliveries: reports,
    };
    const db = openPolicyFixture(root);
    try {
      db.exec("CREATE TABLE orchestration_leads (session_id TEXT PRIMARY KEY, record TEXT)");
      db.prepare("INSERT INTO orchestration_leads VALUES (?,?)").run(
        "lead",
        JSON.stringify(original),
      );
    } finally {
      db.close();
    }
    claimManagedCommand(
      root,
      "accepted",
      "lead",
      reportCommandFingerprint("lead", "accepted", "device-a", "Already sent"),
      "device-a",
      { operation: "send", ...reportCommandProof },
    );
    finishManagedCommand(root, "accepted", { accepted: true });
    const read = (): Lead => {
      const db = openManagedLedger(root)!;
      try {
        return JSON.parse(
          String(
            db.prepare("SELECT record FROM orchestration_leads WHERE session_id='lead'").get()
              ?.record,
          ),
        );
      } finally {
        db.close();
      }
    };
    const store = { sessions: { get: vi.fn(session) }, close: vi.fn() };
    initializeProviderWork(root, store, { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "0" });
    expect(store.sessions.get).not.toHaveBeenCalled();
    expect(read()).toEqual(original);
    const crash = openManagedLedger(root)!;
    try {
      crash.exec(
        `CREATE TRIGGER abort_activation BEFORE UPDATE ON orchestration_leads BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END;`,
      );
      expect(() =>
        initializeProviderWork(root, store, { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" }),
      ).toThrow("fixture interruption");
      expect(store.close).toHaveBeenCalledOnce();
      expect(read()).toEqual(original);
      expect(
        crash.prepare("SELECT 1 FROM sqlite_master WHERE name='provider_activation_work'").get(),
      ).toBeUndefined();
      crash.exec("DROP TRIGGER abort_activation");
      crash.exec(`
        CREATE TABLE fixture_parent(id INTEGER PRIMARY KEY);
        CREATE TABLE fixture_deferred(id INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER fail_activation_commit AFTER UPDATE ON orchestration_leads
        BEGIN INSERT INTO fixture_deferred VALUES (1); END;
      `);
      expect(() => parkAntigravityActivationWork(root, session)).toThrow("FOREIGN KEY");
      expect(read()).toEqual(original);
      expect(crash.prepare("SELECT * FROM fixture_deferred").all()).toEqual([]);
      expect(
        crash.prepare("SELECT 1 FROM sqlite_master WHERE name='provider_activation_work'").get(),
      ).toBeUndefined();
      crash.exec("DROP TRIGGER fail_activation_commit");
    } finally {
      crash.close();
    }
    parkAntigravityActivationWork(root, session);
    const parked = read();
    expect(parked).toMatchObject({ paused: true, reason: "user-paused", reportDeliveries: [] });
    expect(parked).not.toHaveProperty("resumeOnMessage");
    expect(parked.providerParkedReports).toMatchObject([
      { reportId: "unknown", failure: { code: "legacy-outcome-unknown" } },
      mixed,
    ]);
    parkAntigravityActivationWork(root, session);
    expect(read()).toEqual(parked);
    restoreParkedProviderReports(parked, () => false);
    expect(parked.reportDeliveries).toEqual([]);
    restoreParkedProviderReports(parked, () => true);
    expect(parked.reportDeliveries).toEqual([mixed]);
    expect(parked.providerParkedReports?.map(({ reportId }) => reportId)).toEqual(["unknown"]);
    restoreParkedProviderReports(parked, () => true);
    expect(parked.reportDeliveries).toEqual([mixed]);
  });
});

it.each(["a-ok", "z-ok", "a-denied", "a-unknown", "z-completed", "a-wrong-id"])(
  "Decision Report %s",
  (kind) => {
    const root = dataDir();
    const session = (id: string) => ({
      agent: id === "lead" ? "antigravity" : "codex",
      title: null,
      workspace_id: "ws",
    });
    const mixed = {
      reportId: "mixed",
      text: "Original mixed batch",
      sourceLaneIds: ["agy", "other"],
    };
    const reports = [
      { reportId: "accepted", text: "Already sent", sourceLaneIds: ["agy"], attempted: true },
      {
        reportId: "unknown",
        text: "With unknown outcome",
        sourceLaneIds: ["agy"],
        attempted: true,
      },
      mixed,
    ];
    const original = {
      sessionId: "lead",
      createdAt: "legacy-lead",
      revision: 4,
      reason: "user-paused",
      paused: true,
      resumeOnMessage: true,
      deviceId: "device-a",
      lanes: [
        { id: "agy", agent: "antigravity", sessionId: "worker" },
        { id: "other", agent: "codex", sessionId: "other-worker" },
      ],
      pendingReports: [],
      reportDeliveries: reports,
    };
    const db = openPolicyFixture(root);
    try {
      db.exec("CREATE TABLE orchestration_leads (session_id TEXT PRIMARY KEY, record TEXT)");
      db.prepare("INSERT INTO orchestration_leads VALUES (?,?)").run(
        "lead",
        JSON.stringify(original),
      );
    } finally {
      db.close();
    }

    const acceptance = kind.startsWith("a-");
    const evidence: Record<string, unknown> = { operation: "send", ...reportCommandProof };
    if (kind === "a-denied") evidence.controlOutcome = "not-dispatched";
    if (kind === "a-unknown") evidence.controlOutcome = "unknown";
    if (kind === "z-completed") evidence.completionObserved = true;
    if (kind === "a-wrong-id") evidence.requestId = "other";
    claimManagedCommand(
      root,
      "accepted",
      "lead",
      reportCommandFingerprint("lead", "accepted", "device-a", "Already sent"),
      "device-a",
      evidence,
    );
    finishManagedCommand(
      root,
      "accepted",
      acceptance ? { accepted: true } : { accepted: false, controlOutcome: "not-dispatched" },
    );
    const read = (): Lead => {
      const db = openManagedLedger(root)!;
      try {
        return JSON.parse(
          String(
            db.prepare("SELECT record FROM orchestration_leads WHERE session_id='lead'").get()
              ?.record,
          ),
        );
      } finally {
        db.close();
      }
    };
    parkAntigravityActivationWork(root, session);
    const park = read();
    parkAntigravityActivationWork(root, session);
    const twice = read();
    expect(twice).toEqual(park);
    restoreParkedProviderReports(twice, () => true);
    const preserved = twice.providerParkedReports?.find((i) => i.reportId === "accepted");
    const replay = twice.reportDeliveries?.some((i) => i.reportId === "accepted");
    expect.soft(replay).toBe(kind === "z-ok");
    expect.soft(preserved?.text === reports[0].text).toBe(!kind.endsWith("-ok"));
  },
);

it.each([
  { differentLead: false, matchingReceipt: "send" },
  { differentLead: true, matchingReceipt: "send" },
  { differentLead: null, matchingReceipt: "queue-add" },
  { differentLead: null, matchingReceipt: "queue-update" },
])(
  "keeps reports with incomplete transfer evidence ($differentLead, $matchingReceipt)",
  ({ differentLead, matchingReceipt }) => {
    const root = dataDir();
    const registry = new LeadRegistry(root, "previous");
    const target = { requestId: randomUUID(), sessionId: "previous-lead" };
    const bodies =
      differentLead === null ? ["Original report"] : ["Original report", "Unrelated report"];
    const reports: ReportDelivery[] = bodies.map((text, index) => ({
      text,
      reportId: index === 0 ? target.requestId : randomUUID(),
      attempted: true,
      verifyTarget: target,
    }));
    for (const [sessionId, deliveries] of differentLead
      ? ([
          ["lead-a", reports.slice(0, 1)],
          ["lead-b", reports.slice(1)],
        ] as const)
      : ([["lead-a", reports]] as const)) {
      createLeadWithStoredReports(registry, {
        sessionId,
        deviceId: "device-a",
        createdAt: "2026-12-01T00:00:00.000Z",
        paused: true,
        reason: "user-paused",
        scope: defaultLeadScope(["ws"]),
        reportDeliveries: deliveries,
      });
    }
    claimManagedCommand(root, target.requestId, target.sessionId, "legacy-report", "device-a", {
      operation: matchingReceipt,
    });
    finishManagedCommand(root, target.requestId, { ...target, accepted: true });
    parkAntigravityActivationWork(root, () => ({
      agent: "antigravity",
      title: null,
      workspace_id: "ws",
    }));
    const parked = registry.list().flatMap((lead) => lead.providerParkedReports ?? []);
    expect(parked).toEqual(
      expect.arrayContaining(
        reports.map((report) =>
          expect.objectContaining({
            ...report,
            failure: { phase: "confirmation", code: "legacy-outcome-unknown" },
          }),
        ),
      ),
    );
  },
);

describe("Antigravity report activation evidence", () => {
  const origins = ["current", "moved", "merged", "stale-generation", "same-number"] as const;
  const receipts = ["none", "prepared", "accepted", "unwritten", "unknown"] as const;
  const claimStates = [
    "matching",
    "wrong-device",
    "unknown",
    "accepted",
    "not-dispatched",
    "completion",
  ] as const;
  const cases = origins.flatMap((origin) =>
    receipts.flatMap((receipt) =>
      (receipt === "none" ? (["matching"] as const) : claimStates).map((claim) => ({
        origin,
        receipt,
        claim,
      })),
    ),
  );

  it.each(cases)("$origin report with $receipt receipt and $claim claim", async (test) => {
    const root = dataDir();
    const leadId = "fixture-lead";
    const deviceId = "fixture-device";
    const createdAt = "2026-12-01T00:00:00.000Z";
    const transferred = test.origin === "moved" || test.origin === "merged";
    const sourceId = transferred ? "previous-lead" : leadId;
    const report: ReportDelivery = {
      reportId: randomUUID(),
      text: "Fixture report body",
      ...(test.receipt !== "none" && { attempted: true }),
    };
    const siblings: ReportDelivery[] = [];
    if (test.origin === "same-number") {
      siblings.push({ ...report, text: "Another report body" });
    }
    const oldLead = new LeadRegistry(root, "before-boot");
    const lead = oldLead.create({
      sessionId: leadId,
      deviceId,
      createdAt,
      paused: false,
      reason: null,
      scope: defaultLeadScope(["ws"]),
      ...(transferred && { transferredAt: createdAt, previousLeadSessionId: sourceId }),
      reportDeliveries: [],
    });
    const requestId = transferred ? report.reportId : leadReportRequestId(report.reportId, lead);
    if (transferred) {
      report.verifyTarget = {
        sessionId: sourceId,
        requestId,
        ...(test.origin === "merged" && { reportIds: [report.reportId, randomUUID()] }),
      };
    }
    if (report.verifyTarget?.reportIds) {
      for (const id of report.verifyTarget.reportIds)
        rememberWorkerReport(root, sourceId, { reportId: id, text: "Fixture part" });
      expect(
        bindWorkerReportMessage(
          root,
          sourceId,
          { type: "request", id: requestId },
          report.verifyTarget.reportIds,
          report.text,
        ),
      ).toBe(true);
    }
    seedLeadFixture(oldLead, leadId, (current) => {
      current.reportDeliveries = [report];
      current.providerParkedReports = siblings;
    });
    if (test.receipt !== "none") {
      const evidence = {
        operation: "send",
        ...reportCommandProof,
        ...(test.origin === "stale-generation" && { projectAgentLeadCreatedAt: "previous-gen" }),
        ...(test.claim === "unknown" && { controlOutcome: "unknown" }),
        ...(test.claim === "accepted" && { controlOutcome: "accepted" }),
        ...(test.claim === "not-dispatched" && { controlOutcome: "not-dispatched" }),
        ...(test.claim === "completion" && { completionObserved: true }),
      };
      claimManagedCommand(
        root,
        requestId,
        sourceId,
        reportCommandFingerprint(sourceId, requestId, deviceId, report.text),
        test.claim === "wrong-device" ? "other-device" : deviceId,
        evidence,
      );
      if (test.receipt !== "prepared") {
        const outcome =
          test.receipt === "accepted"
            ? { accepted: true }
            : {
                accepted: false,
                controlOutcome: test.receipt === "unwritten" ? "not-dispatched" : "unknown",
              };
        finishManagedCommand(root, requestId, { ...outcome, requestId, sessionId: sourceId });
      }
    }

    const policyStore = {
      sessions: { get: () => ({ agent: "antigravity", title: null, workspace_id: "ws" }) },
      close: vi.fn(),
    };
    const readCommands = () => {
      const db = openManagedLedger(root)!;
      try {
        return db.prepare("SELECT * FROM managed_commands ORDER BY request_id").all();
      } finally {
        db.close();
      }
    };
    const initialCommands = readCommands();
    const environment = { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" };
    initializeProviderWork(root, policyStore, environment);
    const first = oldLead.get(leadId)!;
    initializeProviderWork(root, policyStore, environment);
    expect(oldLead.get(leadId)).toEqual(first);
    expect(readCommands()).toEqual(initialCommands);
    expect(policyStore.close).not.toHaveBeenCalled();

    const verifiedOrigin = test.origin !== "stale-generation" && test.origin !== "same-number";
    const accepted =
      verifiedOrigin &&
      test.receipt === "accepted" &&
      ["matching", "accepted", "completion"].includes(test.claim);
    const eligible =
      test.origin !== "same-number" &&
      ((test.receipt === "none" && !transferred) ||
        (verifiedOrigin &&
          test.receipt === "unwritten" &&
          ["matching", "not-dispatched"].includes(test.claim)));
    const parked = first.providerParkedReports ?? [];
    expect(first.reportDeliveries).toEqual([]);
    expect(first.paused).toBe(true);
    expect(
      parked.map(({ reportId, text, verifyTarget, failure }) => [
        reportId,
        text,
        verifyTarget,
        failure?.code,
      ]),
    ).toEqual(
      accepted
        ? []
        : [...siblings, report].map((item) => [
            item.reportId,
            item.text,
            item.verifyTarget,
            eligible ? undefined : "legacy-outcome-unknown",
          ]),
    );

    const send = vi.fn<OrchestrationService["sendReport"]>(() => true);
    const service = new OrchestrationService(
      root,
      "after-boot",
      {
        projectAgentPlatform: "darwin",
        antigravityAcpEnabled: true,
        control: vi.fn(async () => ({ accepted: true })),
        session: () => ({ agent: "antigravity", title: null, workspaceId: "ws" }),
        live: async () => ({ status: "idle", revision: 1, runtimeBootId: "after-boot" }),
        events: async () => [],
        workspaces: () => [{ id: "ws", name: "Workspace" }],
      },
      () => true,
      send,
    );
    try {
      await service.catchUp();
      expect(send).not.toHaveBeenCalled();
      service.resume(leadId, deviceId, ["ws"]);
      await service.catchUp();
      const offer = eligible && !report.verifyTarget;
      expect(send.mock.calls.map(([, , text, , id]) => [text, id])).toEqual(
        offer ? [[report.text, report.reportId]] : [],
      );
      const afterResume = service.registry.get(leadId)!;
      expect(afterResume.providerParkedReports ?? []).toEqual(eligible ? [] : parked);
      expect(afterResume.reportDeliveries ?? []).toEqual(
        eligible && report.verifyTarget ? parked : [],
      );
      service.resume(leadId, deviceId, ["ws"]);
      await service.catchUp();
      expect(send).toHaveBeenCalledTimes(offer ? 1 : 0);
      expect(readCommands()).toEqual(initialCommands);
    } finally {
      await service.close();
    }
  });
});

it.each(["exact", "appended", "wrong-body", "wrong-member", "malformed-proof", "no-proof"])(
  "settles a transferred batch only with matching archived report proof ($0)",
  (proof) => {
    const root = dataDir();
    const registry = new LeadRegistry(root, "previous");
    const reportId = randomUUID();
    const target = { requestId: randomUUID(), sessionId: "previous-lead" };
    const ids = [reportId, randomUUID()];
    const report: ReportDelivery = {
      text: "First part\n\nSecond part",
      reportId,
      attempted: true,
      verifyTarget: { ...target, reportIds: ids },
    };
    const lead = createLeadWithStoredReports(registry, {
      sessionId: "fixture-lead",
      deviceId: "device-a",
      createdAt: "2026-12-01T00:00:00.000Z",
      paused: true,
      reason: "user-paused",
      scope: defaultLeadScope(["ws"]),
      reportDeliveries: [report],
    });
    if (proof !== "no-proof") {
      const members = proof === "wrong-member" ? [reportId, randomUUID()] : ids;
      for (const id of members)
        rememberWorkerReport(root, target.sessionId, { reportId: id, text: "Fixture part" });
      const bind = (body: string, reportIds: string[]) =>
        bindWorkerReportMessage(
          root,
          target.sessionId,
          { type: "request", id: target.requestId },
          reportIds,
          body,
        );
      if (proof === "appended") expect(bind("First part", [reportId])).toBe(true);
      expect(bind(proof === "wrong-body" ? "An unrelated body" : report.text, members)).toBe(true);
      if (proof === "malformed-proof") {
        const db = openManagedLedger(root)!;
        try {
          db.prepare("UPDATE worker_report_messages SET report_ids='[' WHERE proof_id=?").run(
            target.requestId,
          );
        } finally {
          db.close();
        }
      }
    }
    claimManagedCommand(
      root,
      target.requestId,
      target.sessionId,
      reportCommandFingerprint(target.sessionId, target.requestId, "device-a", report.text),
      "device-a",
      { operation: "send", ...reportCommandProof },
    );
    finishManagedCommand(root, target.requestId, { ...target, accepted: true });
    parkAntigravityActivationWork(root, () => ({
      agent: "antigravity",
      title: null,
      workspace_id: "ws",
    }));
    const parked = registry.get(lead.sessionId)?.providerParkedReports ?? [];
    if (proof === "exact" || proof === "appended") expect(parked).toEqual([]);
    else
      expect(parked).toEqual([
        { ...report, failure: { phase: "confirmation", code: "legacy-outcome-unknown" } },
      ]);
  },
);

it.each([
  { operation: "send", evidence: "accepted", queueStatus: "empty", expectedState: "delivered" },
  { operation: "send", evidence: "not-dispatched", queueStatus: "empty", expectedState: "unknown" },
  { operation: "send", evidence: "wrong-body", queueStatus: "empty", expectedState: "unknown" },
  { operation: "send", evidence: "missing-both", queueStatus: "empty", expectedState: "unknown" },
  { operation: "send", evidence: "refusal", queueStatus: "empty", expectedState: "clear" },
  { operation: "queue-add", evidence: "accepted", queueStatus: "empty", expectedState: "unknown" },
  {
    operation: "queue-add",
    evidence: "accepted",
    queueStatus: "partial",
    expectedState: "unknown",
  },
  {
    operation: "queue-add",
    evidence: "accepted",
    queueStatus: "present",
    expectedState: "withdrawable",
  },
  {
    operation: "queue-add",
    evidence: "accepted",
    queueStatus: "two owners",
    expectedState: "unknown",
  },
  {
    operation: "queue-add",
    evidence: "not-dispatched",
    queueStatus: "present",
    expectedState: "unknown",
  },
])("AGY report transfer checks $operation with $evidence and $queueStatus queue", async (test) => {
  const root = dataDir();
  const requestId = randomUUID();
  const sessionId = "previous-lead";
  const deviceId = "fixture-device";
  const text = "Fixture batch to retain during transfer";
  const id = randomUUID();
  const attemptId = randomUUID();
  const device = { requestId, sessionId, runtimeBootId: "old-boot" };
  if (test.evidence === "missing-both") openManagedLedger(root, true)!.close();
  else {
    rememberWorkerReport(root, sessionId, { reportId: requestId, text });
    expect(
      bindWorkerReportMessage(
        root,
        sessionId,
        { type: "request", id: requestId },
        [requestId],
        test.evidence === "wrong-body" ? "Wrong version of the report" : text,
      ),
    ).toBe(true);
    claimManagedCommand(
      root,
      requestId,
      sessionId,
      reportCommandFingerprint(sessionId, requestId, deviceId, text, test.operation, {
        ...reportCommandProof,
        runtimeBootId: device.runtimeBootId,
      }),
      deviceId,
      {
        operation: test.operation,
        ...reportCommandProof,
        workspaceId: "ws",
        executionMode: "antigravity-acp-managed",
        runtimeBootId: device.runtimeBootId,
        ...(test.evidence === "not-dispatched" && { controlOutcome: "not-dispatched" }),
      },
    );
    finishManagedCommand(root, requestId, {
      ...device,
      accepted: test.evidence !== "refusal",
      controlOutcome: test.evidence === "refusal" ? "not-dispatched" : "accepted",
      ...(test.operation === "queue-add" && {
        queuedSubmission: {
          id,
          requestId: attemptId,
          clientUserMessageId: requestId,
          status: "pending",
        },
      }),
    });
  }
  const control = vi.fn(async () => ({ accepted: true, controlOutcome: "accepted" }));
  const queued = {
    id,
    requestId: attemptId,
    input: text,
    clientUserMessageId: requestId,
    status: "pending",
  };
  const queue = vi.fn(async () => ({
    data:
      test.queueStatus === "two owners"
        ? [queued, { ...queued, id: randomUUID() }]
        : test.queueStatus === "present"
          ? [queued]
          : [],
    ...(test.queueStatus === "partial" && { complete: false }),
  }));
  const reports = new MessageLeadReports({
    dataDir: () => root,
    transferReceipt: leadReportTransferReceiptReader(() => root),
    live: async () => ({ revision: 1, runtimeBootId: "new-boot" }),
    control,
    queue,
  });
  const target = { sessionId, requestId };
  const batch = { id: requestId, text };
  const adapter = leadReportTransferAdapter(() => ({
    kind: "message",
    reports,
    antigravity: true,
  }));
  expect(await adapter.check(target, requestId, deviceId, false, batch)).toBe(test.expectedState);
  expect(control).not.toHaveBeenCalled();
  if (test.expectedState === "withdrawable")
    expect(await adapter.check(target, requestId, deviceId, true, batch)).toBe("unknown");
});

it.each(
  (["clear", "delivered"] as const).flatMap((result) =>
    (
      [
        "same",
        "already held",
        "hold after decision",
        "ordinary delay after hold",
        "unrelated hold",
        "body",
        "device",
        "routing",
        "first member",
        "last member",
        "active copy",
        "parked copy",
        "other lead",
      ] as const
    ).map((change) => ({ result, change })),
  ),
)("AGY report transfer transition $result / $change", async ({ result, change }) => {
  const root = dataDir();
  const registry = new LeadRegistry(root, "previous");
  const reportId = randomUUID();
  const target = {
    requestId: reportId,
    sessionId: "previous-lead",
    reportIds: [reportId, randomUUID()],
  };
  const lead = createLeadWithStoredReports(registry, {
    sessionId: "next-lead",
    deviceId: "device-a",
    createdAt: "2026-12-01T00:00:00.000Z",
    paused: true,
    reason: "user-paused",
    scope: defaultLeadScope(["ws"]),
    reportDeliveries: [{ reportId, text: "Before checking", verifyTarget: target }],
  });
  const entered = Promise.withResolvers<void>();
  const checked = Promise.withResolvers<typeof result>();
  const ready = vi.fn();
  const transfer = new LeadReportTransfers(
    registry,
    {
      queued: async () => [],
      check: vi.fn(() => {
        entered.resolve();
        return checked.promise;
      }),
    },
    ready,
  );
  const hold = { phase: "confirmation", code: "legacy-outcome-unknown" } as const;
  const retain = () =>
    expect(registry.delayReportDelivery(lead, lead.reportDeliveries![0]!, Date.now(), hold)).toBe(
      true,
    );
  if (change === "already held") {
    retain();
    const held = registry.observeLead(lead.sessionId)!;
    await transfer.recheck(held);
    expect(registry.observeLead(lead.sessionId)).toEqual(held);
    expect(ready).not.toHaveBeenCalled();
    return;
  }
  const recheck = transfer.recheck(lead);
  await entered.promise;
  if (change === "hold after decision" || change === "ordinary delay after hold") {
    retain();
    if (change === "ordinary delay after hold") {
      const retained = registry.observeLead(lead.sessionId)!;
      registry.delayReportDelivery(lead, lead.reportDeliveries![0]!, Date.now(), {
        phase: "availability",
        code: "session-unavailable",
      });
      expect.soft(registry.observeLead(lead.sessionId)).toEqual(retained);
    }
  } else if (change === "unrelated hold") {
    seedLeadFixture(registry, lead.sessionId, (current) => {
      current.reportDeliveries!.push({
        reportId: randomUUID(),
        text: "Independent hold",
        failure: hold,
      });
    });
  } else if (change === "other lead")
    createLeadWithStoredReports(registry, { ...lead, sessionId: "second-current-owner" });
  else if (change !== "same")
    seedLeadFixture(registry, lead.sessionId, (current) => {
      const report = current.reportDeliveries![0]!;
      switch (change) {
        case "body":
          report.text = "A newer body under one report identity";
          break;
        case "device":
          current.deviceId = "other-device";
          break;
        case "routing":
          report.sourceLaneIds = ["remaining-lane"];
          break;
        case "first member":
          report.verifyTarget!.reportIds = [randomUUID(), target.reportIds[1]!];
          break;
        case "last member":
          report.verifyTarget!.reportIds = [reportId, randomUUID()];
          break;
        case "active copy":
          current.reportDeliveries!.push(structuredClone(report));
          break;
        case "parked copy":
          current.providerParkedReports = [structuredClone(report)];
          break;
      }
    });
  const before = registry.observeLead(lead.sessionId)!;
  checked.resolve(result);
  await recheck;
  const after = registry.observeLead(lead.sessionId)!;
  if (change === "same" || change === "unrelated hold") {
    expect(after.reportDeliveries).toEqual([
      ...(result === "clear" ? [{ reportId, text: "Before checking" }] : []),
      ...(change === "unrelated hold" ? before.reportDeliveries!.slice(1) : []),
    ]);
    expect(ready).toHaveBeenCalledOnce();
  } else {
    expect(after).toEqual(before);
    expect(ready).not.toHaveBeenCalled();
  }
});

it.each(["ordinary", "busy send refused", "first batch"])(
  "AGY report scope delivers independent new reports: %s",
  async (scenario) => {
    const root = dataDir();
    const sessionId = "source-lead";
    const workspaceId = "ws";
    const deviceId = "device-a";
    const boot = "boot";
    const createdAt = "2026-12-01T00:00:00.000Z";
    const registry = new LeadRegistry(root, boot);
    registry.create({
      sessionId,
      deviceId,
      createdAt,
      scope: defaultLeadScope([workspaceId]),
      paused: false,
      reason: null,
    });
    const live = async () => ({
      sessionId,
      workspaceId,
      status: scenario === "busy send refused" ? "idle" : "running",
      revision: 4,
      runtimeBootId: boot,
    });
    const native = vi.fn(async () => ({ accepted: true }));
    const queue = new SerialSessionQueue(
      root,
      boot,
      () => ({ agent: "antigravity", workspaceId, nativeId: sessionId }),
      live,
      native,
    );
    const control = vi.fn(async (request: Record<string, unknown>, report?: LeadReportDispatch) => {
      if (request.operation !== "send") return queue.control(request, false, report);
      claimManagedCommand(
        root,
        String(request.requestId),
        sessionId,
        agyReportControlFingerprint(request, workspaceId),
        deviceId,
        {
          operation: "send",
          workspaceId,
          executionMode: "antigravity-acp-managed",
          runtimeBootId: boot,
          expectedRevision: 4,
          projectAgentLeadCreatedAt: createdAt,
        },
      );
      const reply = {
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "session-busy",
        requestId: request.requestId,
        sessionId,
        runtimeBootId: boot,
        completed: false,
      };
      finishManagedCommand(root, String(request.requestId), reply);
      return reply;
    });
    const producer = new MessageLeadReports({
      dataDir: () => root,
      live,
      queue: async () => queue.list(sessionId),
      control,
    });
    const reports = [randomUUID(), randomUUID(), randomUUID()];
    for (const [index, id] of reports.entries())
      rememberAgyWorkerReport(root, sessionId, {
        reportId: id,
        text: ["First", "Second", "Third"][index]!,
      });
    const [first, second, third] = reports;
    const batched = scenario === "first batch";
    const firstText = batched ? "First\n\nSecond" : "First";
    const firstMembers = batched ? [first!, second!] : [first!];
    await expect(
      producer.send(
        sessionId,
        deviceId,
        firstText,
        fixtureAgyCanSend(),
        first,
        {
          reportIds: firstMembers,
        },
        true,
      ),
    ).resolves.toBe(false);
    const original = queue.list(sessionId).data[0];
    const next = batched ? third : second;
    const text = batched ? "Third" : "Second";
    await expect(
      producer.send(sessionId, deviceId, text, fixtureAgyCanSend(), next, undefined, true),
    ).resolves.toBe(false);
    expect(control.mock.calls.map(([request]) => request.operation)).toEqual(
      scenario === "busy send refused"
        ? ["send", "queue-add", "queue-add"]
        : ["queue-add", "queue-add"],
    );
    expect(control.mock.calls.at(-1)?.[0]).toMatchObject({ requestId: next, text });
    expect(queue.list(sessionId).data).toEqual([original, expect.objectContaining({ text })]);
    const db = openManagedLedger(root)!;
    try {
      const views = db
        .prepare("SELECT report_ids FROM worker_report_messages WHERE session_id=? ORDER BY rowid")
        .all(sessionId);
      expect(views.map(({ report_ids }) => JSON.parse(String(report_ids)))).toEqual(
        scenario === "busy send refused"
          ? [firstMembers, firstMembers, [next]]
          : [firstMembers, [next]],
      );
    } finally {
      db.close();
    }
    expect(native).not.toHaveBeenCalled();
  },
);

it.each([
  {
    source: "replay",
    durable: "accepted",
    privateClaim: "clean",
    immediate: "unused",
    success: true,
    calls: 0,
  },
  {
    source: "replay",
    durable: "accepted",
    privateClaim: "unknown",
    immediate: "unused",
    success: false,
    calls: 0,
  },
  {
    source: "replay",
    durable: "accepted",
    privateClaim: "wrong-body",
    immediate: "unused",
    success: false,
    calls: 0,
  },
  {
    source: "replay",
    durable: "refused",
    privateClaim: "completion",
    immediate: "unused",
    success: false,
    calls: 0,
  },
  {
    source: "replay",
    durable: "refused",
    privateClaim: "clean",
    immediate: "accepted",
    success: true,
    calls: 1,
  },
  {
    source: "replay",
    durable: "missing",
    privateClaim: "clean",
    immediate: "unused",
    success: false,
    calls: 0,
  },
  {
    source: "live",
    durable: "accepted",
    privateClaim: "clean",
    immediate: "accepted",
    success: true,
    calls: 1,
  },
  {
    source: "live",
    durable: "accepted",
    privateClaim: "unknown",
    immediate: "accepted",
    success: false,
    calls: 1,
  },
  {
    source: "live",
    durable: "missing",
    privateClaim: "clean",
    immediate: "accepted",
    success: false,
    calls: 1,
  },
  {
    source: "live",
    durable: "refused",
    privateClaim: "clean",
    immediate: "accepted",
    success: false,
    calls: 1,
  },
  {
    source: "live",
    durable: "accepted",
    privateClaim: "clean",
    immediate: "refused",
    success: false,
    calls: 1,
  },
])("checks $source AGY report against $durable / $privateClaim / $immediate", async (test) => {
  const root = dataDir();
  const sessionId = "current-lead";
  const deviceId = "fixture-device";
  const reportId = randomUUID();
  const text = "Exact report body";
  const boot = "test-boot";
  rememberAgyWorkerReport(root, sessionId, { reportId, text });
  const ack = (kind: string, requestId: string) => ({
    requestId,
    sessionId,
    runtimeBootId: boot,
    accepted: kind === "accepted",
    ...(kind === "refused" && { controlOutcome: "not-dispatched" }),
  });
  const persist = (id: string, request?: Record<string, unknown>) => {
    if (test.durable === "missing") return;
    claimManagedCommand(
      root,
      id,
      sessionId,
      request
        ? controlReceiptFingerprint(stableJson(request))
        : reportCommandFingerprint(sessionId, id, deviceId, text, "send", {
            ...reportCommandProof,
            runtimeBootId: boot,
          }),
      deviceId,
      {
        operation: "send",
        executionMode: "antigravity-acp-managed",
        runtimeBootId: boot,
        expectedRevision: request?.expectedRevision ?? reportCommandProof.expectedRevision,
        ...(test.privateClaim === "unknown" && { controlOutcome: "unknown" }),
        ...(test.privateClaim === "completion" && { completionObserved: true }),
      },
    );
    finishManagedCommand(root, id, ack(test.durable, id));
  };
  if (test.source === "replay") {
    expect(
      bindWorkerReportMessage(
        root,
        sessionId,
        { type: "request", id: reportId },
        [reportId],
        test.privateClaim === "wrong-body" ? "A different version" : text,
      ),
    ).toBe(true);
    persist(reportId);
  }
  const control = vi.fn(async (request: Record<string, unknown>) => {
    const id = String(request.requestId);
    if (test.source === "live") persist(id, request);
    else if (test.success && test.calls === 1) {
      expect(id).not.toBe(reportId);
      claimManagedCommand(
        root,
        id,
        sessionId,
        controlReceiptFingerprint(stableJson(request)),
        deviceId,
        {
          operation: "send",
          executionMode: "antigravity-acp-managed",
          runtimeBootId: boot,
        },
      );
      finishManagedCommand(root, id, ack("accepted", id));
    }
    return ack(test.immediate, id);
  });
  const reports = new MessageLeadReports({
    dataDir: () => root,
    live: async () => ({ status: "idle", revision: 4, runtimeBootId: boot }),
    queue: async () => ({ data: [] }),
    control,
    receipt: leadReportReceiptReader(() => root),
  });
  const result = reports.send(
    sessionId,
    deviceId,
    text,
    fixtureAgyCanSend(),
    reportId,
    undefined,
    true,
  );
  if (test.success) await expect(result).resolves.toBe(false);
  else await expect(result).rejects.toThrow("control-outcome-unconfirmed");
  expect(control).toHaveBeenCalledTimes(test.calls);
});

it.each(["same-process", "reopen", "guard-reached", "new-body"])(
  "limits an unclaimed AGY report refusal to $0",
  async (scenario) => {
    const root = dataDir();
    const sessionId = "current-lead";
    const deviceId = "device-a";
    const reportId = randomUUID();
    const text = "Report reviewed by the write guard";
    const boot = "test-boot";
    rememberAgyWorkerReport(root, sessionId, { reportId, text });
    const control = vi.fn(
      async (request: Record<string, unknown>, guard?: { beforeDispatch(): void }) => {
        const requestId = String(request.requestId);
        if (control.mock.calls.length === 1) {
          if (scenario === "guard-reached") guard?.beforeDispatch();
          return {
            requestId,
            sessionId,
            runtimeBootId: boot,
            accepted: false,
            controlOutcome: "not-dispatched",
            reason: "synthetic preflight refusal",
          };
        }
        guard?.beforeDispatch();
        const answer = { requestId, sessionId, runtimeBootId: boot, accepted: true };
        claimManagedCommand(
          root,
          requestId,
          sessionId,
          controlReceiptFingerprint(stableJson(request)),
          deviceId,
          {
            operation: "send",
            executionMode: "antigravity-acp-managed",
            runtimeBootId: boot,
          },
        );
        finishManagedCommand(root, requestId, answer);
        return answer;
      },
    );
    const open = () =>
      new MessageLeadReports({
        dataDir: () => root,
        live: async () => ({ status: "idle", revision: 4, runtimeBootId: boot }),
        queue: async () => ({ data: [] }),
        control,
      });
    const reports = open();
    await expect(
      reports.send(sessionId, deviceId, text, fixtureAgyCanSend(), reportId, undefined, true),
    ).rejects.toThrow(
      scenario === "guard-reached" ? "control-outcome-unconfirmed" : "synthetic preflight refusal",
    );
    const next = scenario === "reopen" ? open() : reports;
    const result = next.send(
      sessionId,
      deviceId,
      scenario === "new-body" ? "Replaced body" : text,
      fixtureAgyCanSend(),
      reportId,
      undefined,
      true,
    );
    if (scenario === "same-process") await expect(result).resolves.toBe(false);
    else await expect(result).rejects.toThrow("control-outcome-unconfirmed");
    expect(control.mock.calls.map(([call]) => call.requestId)).toEqual(
      scenario === "same-process" ? [reportId, reportId] : [reportId],
    );
  },
);

it("does not offer the AGY prompt when the staged report proof is lost before the write", async () => {
  const root = dataDir();
  const sessionId = "current-lead";
  const reportId = randomUUID();
  const text = "Report with original proof";
  const prompt = vi.fn();
  rememberAgyWorkerReport(root, sessionId, { reportId, text });
  const reports = new MessageLeadReports({
    dataDir: () => root,
    live: async () => ({ status: "idle", revision: 4, runtimeBootId: "boot" }),
    queue: async () => ({ data: [] }),
    control: async (request, report) => {
      const db = openManagedLedger(root)!;
      try {
        db.prepare("DELETE FROM worker_report_messages WHERE proof_id=?").run(reportId);
      } finally {
        db.close();
      }
      report!.beforeDispatch();
      prompt(request);
      return { accepted: true };
    },
  });
  await expect(
    reports.send(sessionId, "device-a", text, fixtureAgyCanSend(), reportId, undefined, true),
  ).rejects.toThrow("control-outcome-unconfirmed");
  expect(prompt).not.toHaveBeenCalled();
});

it.each([
  "legacy omitted",
  "legacy revision missing",
  "matching",
  "claim mode",
  "result mode",
  "workspace",
  "null boot",
  "other boot",
  "lead generation",
])(
  "AGY legacy report transition preserves only unverified scope after re-initialization: %s",
  (variant) => {
    const root = dataDir();
    const registry = new LeadRegistry(root, "old-instance");
    const sessionId = "fixture-lead";
    const deviceId = "device";
    const createdAt = "2026-12-01T00:00:00.000Z";
    const report = {
      reportId: randomUUID(),
      text: "Original legacy body",
      sourceLaneIds: [fixtureLaneId],
      attempted: true,
    } as const;
    createLeadWithStoredReports(registry, {
      sessionId,
      deviceId,
      createdAt,
      scope: defaultLeadScope(["ws"]),
      paused: false,
      reason: null,
      reportDeliveries: [report],
    });
    const chosen =
      variant === "legacy omitted"
        ? {}
        : {
            ...(variant !== "legacy revision missing" && {
              expectedRevision: reportCommandProof.expectedRevision,
            }),
            runtimeBootId: variant === "null boot" ? null : "prior-runtime",
            executionMode: variant === "claim mode" ? "devin-print" : "antigravity-acp-managed",
            workspaceId: variant === "workspace" ? "wrong-workspace" : "ws",
            projectAgentLeadCreatedAt: variant === "lead generation" ? "prior-lead" : createdAt,
          };
    claimManagedCommand(
      root,
      report.reportId,
      sessionId,
      reportCommandFingerprint(sessionId, report.reportId, deviceId, report.text),
      deviceId,
      { operation: "send", ...chosen },
    );
    finishManagedCommand(root, report.reportId, {
      accepted: true,
      ...(variant !== "legacy omitted" && {
        runtimeBootId: variant === "other boot" ? "wrong-runtime" : chosen.runtimeBootId,
        executionMode: variant === "result mode" ? "devin-print" : "antigravity-acp-managed",
      }),
    });
    const store = {
      sessions: { get: () => ({ agent: "antigravity", title: null, workspace_id: "ws" }) },
      close: vi.fn(),
    };
    const environment = { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" };
    const keep = variant !== "matching";
    for (const boot of ["first-start", "second-start"]) {
      initializeProviderWork(root, store, environment);
      const current = new LeadRegistry(root, boot).observeLead(sessionId)!;
      expect(current.reportDeliveries).toEqual([]);
      expect(current.providerParkedReports ?? []).toEqual(
        keep
          ? [{ ...report, failure: { phase: "confirmation", code: "legacy-outcome-unknown" } }]
          : [],
      );
    }
  },
);

it.each(
  (["before control", "before settlement"] as const).flatMap((point) =>
    (["none", "parked", "other lead", "unrelated"] as const).map((owner) => ({ point, owner })),
  ),
)("AGY report ownership at $point with $owner", async ({ point, owner }) => {
  const root = dataDir();
  const sessionId = "lead";
  const deviceId = "device";
  const boot = "boot";
  const original = {
    reportId: randomUUID(),
    text: "Current report",
    sourceLaneIds: [fixtureLaneId],
  };
  const duplicate = owner === "unrelated" ? { ...original, reportId: randomUUID() } : original;
  const live = () =>
    Promise.resolve({ status: "idle", revision: 4, runtimeBootId: boot, workspaceId: "ws" });
  const control = vi.fn(
    async (request: Record<string, unknown>, guard: { beforeDispatch(): void }) => {
      guard.beforeDispatch();
      const id = String(request.requestId);
      const reply = { accepted: true, requestId: id, sessionId, runtimeBootId: boot };
      claimManagedCommand(
        root,
        id,
        sessionId,
        controlReceiptFingerprint(stableJson(request)),
        deviceId,
        {
          operation: "send",
          runtimeBootId: boot,
        },
      );
      finishManagedCommand(root, id, reply);
      if (point === "before settlement") placeDuplicate();
      return reply;
    },
  );
  const reports = new MessageLeadReports({
    dataDir: () => root,
    live,
    queue: async () => ({ data: [] }),
    control,
  });
  const service = new OrchestrationService(
    root,
    boot,
    {
      projectAgentPlatform: "darwin",
      antigravityAcpEnabled: true,
      control: vi.fn(async () => ({ accepted: true })),
      session: () => ({ agent: "antigravity", title: null, workspaceId: "ws" }),
      live,
      events: async () => [],
      workspaces: () => [{ id: "ws", name: "Workspace" }],
    },
    (id) => id === sessionId,
    (s, d, body, guard, id, options) => reports.send(s, d, body, guard, id, options, true),
  );
  const specification = {
    sessionId,
    deviceId,
    createdAt: "2026-12-01T00:00:00.000Z",
    paused: false,
    reason: null,
    scope: defaultLeadScope(["ws"]),
    reportDeliveries: [original],
  };
  function placeDuplicate() {
    if (owner === "none") return;
    if (owner === "parked")
      seedLeadFixture(service.registry, sessionId, (lead) => {
        lead.providerParkedReports = [duplicate];
      });
    else {
      createLeadWithStoredReports(service.registry, {
        ...specification,
        sessionId: "other-lead",
        paused: true,
        reason: "user-paused",
        reportDeliveries: [duplicate],
      });
      addFixtureAgyLane(service.registry, "other-lead", specification.createdAt);
    }
  }
  createLeadWithStoredReports(service.registry, specification);
  addFixtureAgyLane(service.registry, sessionId, specification.createdAt);
  if (point === "before control") placeDuplicate();
  try {
    await service.catchUp();
  } finally {
    await service.close();
  }
  const retained = owner === "parked" || owner === "other lead";
  const after = service.registry.observeLead(sessionId)!;
  expect(after.reportDeliveries).toMatchObject(retained ? [original] : []);
  expect(after.autoTurns).toBe(retained ? 0 : 1);
  expect(control).toHaveBeenCalledTimes(retained && point === "before control" ? 0 : 1);
  if (owner === "parked") expect(after.providerParkedReports).toEqual([duplicate]);
  if (owner === "other lead" || owner === "unrelated")
    expect(service.registry.observeLead("other-lead")?.reportDeliveries).toEqual([duplicate]);
});

it.each([
  { durable: true, immediate: true, variant: "none", settled: true, calls: 1 },
  { durable: false, immediate: false, variant: "none", settled: true, calls: 2 },
  { durable: true, immediate: false, variant: "none", settled: false, calls: 1 },
  { durable: false, immediate: true, variant: "none", settled: false, calls: 1 },
  { durable: true, immediate: false, variant: "attempt write blocked", settled: false, calls: 1 },
  { durable: true, immediate: true, variant: "other mode", settled: false, calls: 1 },
  { durable: true, immediate: true, variant: "other boot", settled: false, calls: 1 },
  { durable: true, immediate: true, variant: "other workspace", settled: false, calls: 1 },
  { durable: true, immediate: true, variant: "immediate workspace", settled: false, calls: 1 },
  { durable: true, immediate: true, variant: "old lead", settled: false, calls: 1 },
  ...[true, false].flatMap((accepted) =>
    ["stored revision", "result revision", "immediate revision", "different body"].map(
      (variant) => ({
        durable: accepted,
        immediate: accepted,
        variant,
        settled: false,
        calls: 1,
      }),
    ),
  ),
  { durable: true, immediate: true, variant: "advanced live", settled: true, calls: 1 },
  { durable: true, immediate: true, variant: "after verified reply", settled: false, calls: 1 },
  { durable: false, immediate: false, variant: "predecessor changed", settled: false, calls: 2 },
  {
    durable: true,
    immediate: true,
    variant: "stale transfer after conflict",
    settled: false,
    calls: 1,
  },
  { durable: true, immediate: true, variant: "hold during callback", settled: false, calls: 1 },
])(
  "AGY live report transition durable=$durable immediate=$immediate scope=$variant",
  async ({ durable, immediate, variant, settled, calls }) => {
    const root = dataDir();
    const sessionId = "current-lead";
    const deviceId = "fixture-device";
    const createdAt = "2026-12-01T00:00:00.000Z";
    const reportId = randomUUID();
    const text = "Exact report body";
    const boot = "test-boot";
    const currentBoot = variant === "other boot" ? "other-boot" : boot;
    const releaseReply = Promise.withResolvers<void>();
    const enteredControl = Promise.withResolvers<void>();
    const alterClaim = (sql: string, id = reportId) => {
      const database = openManagedLedger(root)!;
      try {
        expect(database.prepare(sql).run(id).changes).toBe(1);
      } finally {
        database.close();
      }
    };
    let revision = 4;
    const live = async () => ({
      status: "idle",
      revision,
      runtimeBootId: currentBoot,
      workspaceId: "ws",
    });
    const answer = (requestId: string, accepted: boolean) => ({
      requestId,
      sessionId,
      runtimeBootId: boot,
      accepted,
      ...(!accepted && { controlOutcome: "not-dispatched", reason: "session-unavailable" }),
    });
    const control = vi.fn(
      async (request: Record<string, unknown>, guard: { beforeDispatch(): void }) => {
        const id = String(request.requestId);
        guard.beforeDispatch();
        expect(request.expectedRevision).toBe(4);
        expect(request.text).toBe(text);
        const fingerprint = controlReceiptFingerprint(
          stableJson(variant === "different body" ? { ...request, text: "Another body" } : request),
        );
        claimManagedCommand(root, id, sessionId, fingerprint, deviceId, {
          expectedRevision: variant === "stored revision" ? 3 : request.expectedRevision,
          operation: "send",
          executionMode: "antigravity-acp-managed",
          runtimeBootId: boot,
          workspaceId: variant === "other workspace" ? "another-workspace" : "ws",
          projectAgentLeadCreatedAt: variant === "old lead" ? "previous-lead" : createdAt,
        });
        finishManagedCommand(root, id, {
          ...answer(id, id === reportId ? durable : true),
          ...(variant === "result revision" && { expectedRevision: 3 }),
          ...(variant === "other mode" && { executionMode: "devin-print" }),
        });
        if (variant === "predecessor changed" && id !== reportId)
          alterClaim("UPDATE managed_commands SET fingerprint='other-request' WHERE request_id=?");
        if (variant === "attempt write blocked") {
          const db = openManagedLedger(root)!;
          try {
            db.exec(`CREATE TRIGGER reject_report_attempt_note BEFORE UPDATE OF evidence ON managed_commands
              WHEN json_extract(NEW.evidence,'$.outcome')='unknown'
              BEGIN SELECT RAISE(ABORT,'fixture busy report evidence'); END;`);
          } finally {
            db.close();
          }
        }
        if (variant === "advanced live") revision++;
        if (variant === "hold during callback") {
          const registry = new LeadRegistry(root, "report-host");
          const current = registry.observeLead(sessionId)!;
          expect(
            registry.delayReportDelivery(current, current.reportDeliveries![0]!, Date.now(), {
              phase: "confirmation",
              code: "legacy-outcome-unknown",
            }),
          ).toBe(true);
        }
        if (variant === "stale transfer after conflict") {
          enteredControl.resolve();
          await releaseReply.promise;
        }
        return {
          ...answer(id, id === reportId ? immediate : true),
          ...((variant === "immediate revision" || variant === "stale transfer after conflict") && {
            expectedRevision: 3,
          }),
          ...(variant === "immediate workspace" && { workspaceId: "another-workspace" }),
        };
      },
    );
    const adapter = () =>
      new MessageLeadReports({
        dataDir: () => root,
        live,
        queue: async () => ({ data: [] }),
        control,
      });
    const open = () => {
      const reports = adapter();
      return new OrchestrationService(
        root,
        "report-host",
        {
          projectAgentPlatform: "darwin",
          antigravityAcpEnabled: true,
          control: vi.fn(async () => ({ accepted: true })),
          session: () => ({ agent: "antigravity", title: null, workspaceId: "ws" }),
          live,
          events: async () => [],
          workspaces: () => [{ id: "ws", name: "Workspace" }],
        },
        () => true,
        async (s, d, body, guard, id, options) => {
          const merged = await reports.send(s, d, body, guard, id, options, true);
          if (variant === "after verified reply")
            alterClaim(
              "UPDATE managed_commands SET fingerprint='other-request' WHERE request_id=?",
            );
          return merged;
        },
      );
    };
    const first = open();
    createLeadWithStoredReports(first.registry, {
      sessionId,
      deviceId,
      createdAt,
      paused: false,
      reason: null,
      scope: defaultLeadScope(["ws"]),
      reportDeliveries: [{ reportId, text, sourceLaneIds: [fixtureLaneId] }],
    });
    addFixtureAgyLane(first.registry, sessionId, createdAt);
    const transferReady = vi.fn();
    const catchUp = first.catchUp();
    if (variant === "stale transfer after conflict") {
      await enteredControl.promise;
      const source = { sessionId, requestId: reportId };
      const real = leadReportTransferAdapter(() => ({
        kind: "message",
        antigravity: true,
        reports: adapter(),
      }));
      // The source leaves before the original callback returns, then the report
      // copy at the recipient checks the original request. It must preserve the
      // contradiction attached to the original request even though ownership moved.
      seedLeadFixture(first.registry, sessionId, (lead) => {
        lead.reportDeliveries = [];
      });
      const recipient = createLeadWithStoredReports(first.registry, {
        sessionId: "next-lead",
        deviceId,
        createdAt,
        paused: true,
        reason: "user-paused",
        scope: defaultLeadScope(["ws"]),
        reportDeliveries: [
          { reportId, text, sourceLaneIds: [fixtureLaneId], verifyTarget: source },
        ],
      });
      addFixtureAgyLane(first.registry, "next-lead", createdAt);
      const observed = Promise.withResolvers<void>();
      let checkedBefore = false;
      const transfer = new LeadReportTransfers(
        first.registry,
        {
          ...real,
          async check(...args) {
            const stale = await real.check(...args);
            if (checkedBefore) return stale;
            checkedBefore = true;
            expect(stale).toBe("delivered");
            observed.resolve();
            await catchUp;
            expect(await real.check(...args)).toBe("unknown");
            return stale;
          },
        },
        transferReady,
      );
      const recheck = transfer.recheck(recipient);
      await observed.promise;
      releaseReply.resolve();
      await recheck;
      const after = new LeadRegistry(root, "reopened").observeLead(recipient.sessionId);
      expect(after?.reportDeliveries).toEqual(recipient.reportDeliveries);
      expect(after?.autoTurns).toBe(0);
      await transfer.recheck(after ?? null);
      expect(transferReady).not.toHaveBeenCalled();
      expect(control).toHaveBeenCalledOnce();
      await first.close();
      return;
    }
    await catchUp;
    await first.close();
    const assertRetained = (lead: Lead | null) => {
      expect(lead?.reportDeliveries).toMatchObject([{ reportId, text }]);
      expect(lead?.autoTurns).toBe(0);
    };
    expect(control).toHaveBeenCalledOnce();
    if (!settled || calls === 2) assertRetained(first.registry.observeLead(sessionId));
    const reopened = open();
    try {
      await reopened.catchUp(Date.now() + 60_000);
    } finally {
      await reopened.close();
    }
    if (settled) {
      expect(reopened.registry.observeLead(sessionId)?.reportDeliveries).toEqual([]);
      expect(reopened.registry.observeLead(sessionId)?.autoTurns).toBe(1);
    } else assertRetained(reopened.registry.observeLead(sessionId));
    expect(control).toHaveBeenCalledTimes(calls);
    if (calls === 2) expect(control.mock.calls[1]?.[0].requestId).not.toBe(reportId);
    const batch = { id: reportId, text };
    const transfer = leadReportTransferAdapter(() => ({
      kind: "message",
      reports: adapter(),
      antigravity: true,
    }));
    expect(
      await transfer.check({ sessionId, requestId: reportId }, reportId, deviceId, false, batch),
    ).toBe(settled ? "delivered" : "unknown");
    expect(control).toHaveBeenCalledTimes(calls);
    if (!settled && variant !== "predecessor changed" && variant !== "after verified reply") {
      const read = openManagedLedger(root)!;
      try {
        const row = read
          .prepare("SELECT result,evidence FROM managed_commands WHERE request_id=?")
          .get(reportId)!;
        expect(JSON.parse(String(row.result))).toMatchObject(answer(reportId, durable));
        expect(JSON.parse(String(row.evidence)).outcome).toBe(
          variant === "attempt write blocked" ? undefined : "unknown",
        );
      } finally {
        read.close();
      }
    }
  },
);

it.each(
  ["active", "parked"].flatMap((storage) =>
    ["complete", "no queue segment", "no reply ID", "no queue row"].map((loss) => ({
      storage,
      loss,
    })),
  ),
)(
  "AGY report scope preserves $storage queue custody after two restarts: $loss",
  async ({ storage, loss }) => {
    const root = dataDir();
    const sessionId = "agy-lead";
    const workspaceId = "ws";
    const deviceId = "device-a";
    const boot = "boot";
    const reportId = randomUUID();
    const text = "Original report";
    const report = { reportId, text, sourceLaneIds: [fixtureLaneId], attempted: true };
    const registry = new LeadRegistry(root, boot);
    createLeadWithStoredReports(registry, {
      deviceId,
      sessionId,
      createdAt: "2026-12-01T00:00:00.000Z",
      scope: defaultLeadScope([workspaceId]),
      paused: false,
      reason: null,
      ...(storage === "active"
        ? { reportDeliveries: [report] }
        : { providerParkedReports: [report] }),
    });
    const live = async () => ({
      sessionId,
      workspaceId,
      status: "running",
      revision: 4,
      runtimeBootId: boot,
    });
    const native = vi.fn(async () => ({ accepted: true }));
    const queue = new SerialSessionQueue(
      root,
      boot,
      () => ({ agent: "antigravity", workspaceId, nativeId: sessionId }),
      live,
      native,
    );
    const control = vi.fn((request: Record<string, unknown>, guard?: LeadReportDispatch) =>
      queue.control(request, false, guard),
    );
    const producer = new MessageLeadReports({
      dataDir: () => root,
      live,
      queue: async () => queue.list(sessionId),
      control,
    });
    rememberAgyWorkerReport(root, sessionId, report);
    await producer.send(sessionId, deviceId, text, fixtureAgyCanSend(), reportId, undefined, true);
    const db = new DatabaseSync(managedLedgerPath(root));
    try {
      if (loss === "no queue row") db.prepare("DELETE FROM claude_host_states").run();
      if (loss === "no queue segment" || loss === "no reply ID") {
        const paths =
          loss === "no queue segment"
            ? "'$.queuedSubmission'"
            : "'$.queuedSubmission', '$.requestId'";
        expect(
          db
            .prepare(
              `UPDATE managed_commands SET result=json_remove(result,${paths}) WHERE request_id=?`,
            )
            .run(reportId).changes,
        ).toBe(1);
      }
    } finally {
      db.close();
    }
    const store = {
      sessions: { get: () => ({ agent: "antigravity", title: null, workspace_id: workspaceId }) },
      close: vi.fn(),
    };
    for (const generation of ["new", "newer"]) {
      initializeProviderWork(root, store, { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" });
      const current = new LeadRegistry(root, generation).observeLead(sessionId)!;
      expect(current.reportDeliveries ?? []).toEqual([]);
      expect(current.providerParkedReports).toMatchObject([
        {
          ...report,
          failure: { code: "legacy-outcome-unknown" },
        },
      ]);
      expect(current.providerParkedReports).toHaveLength(1);
      expect(current.autoTurns).toBe(0);
    }
    expect(control).toHaveBeenCalledTimes(1);
    expect(native).not.toHaveBeenCalled();
  },
);

it("AGY report scope preserves an attempted departed report and lets an unrelated report send", async () => {
  const root = dataDir();
  const leadId = "lead";
  const deviceId = "device-a";
  const createdAt = "2026-12-01T00:00:00.000Z";
  const old = {
    reportId: randomUUID(),
    text: "Retained",
    sourceLaneIds: ["departed"],
    attempted: true,
  };
  const recent = { reportId: randomUUID(), text: "Independent" };
  const offer = vi.fn(async () => false);
  const orchestrator = new OrchestrationService(
    root,
    "host",
    {
      projectAgentPlatform: "darwin",
      antigravityAcpEnabled: true,
      control: vi.fn(async () => ({ accepted: true })),
      session: () => ({ agent: "antigravity", title: null, workspaceId: "ws" }),
      live: async () => ({}),
      events: async () => [],
      workspaces: () => [{ id: "ws", name: "Workspace" }],
    },
    () => true,
    offer,
  );
  const lead = createLeadWithStoredReports(orchestrator.registry, {
    sessionId: leadId,
    deviceId,
    createdAt,
    paused: false,
    reason: null,
    scope: defaultLeadScope(["ws"]),
    reportDeliveries: [old, recent],
  });
  orchestrator.registry.noteReportRefusal(old);
  try {
    await orchestrator.catchUp();
    const current = orchestrator.registry.observeLead(lead.sessionId)!;
    expect(current.reportDeliveries).toEqual([
      {
        ...old,
        failure: { phase: "confirmation", code: "legacy-outcome-unknown" },
      },
    ]);
    expect(offer.mock.calls).toHaveLength(1);
    expect(offer).toHaveBeenCalledWith(
      leadId,
      deviceId,
      recent.text,
      expect.any(Function),
      recent.reportId,
    );
    await orchestrator.catchUp(Date.now() + 5 * 60_000);
    expect(offer).toHaveBeenCalledTimes(1);
  } finally {
    await orchestrator.close();
  }
});

it("stores ordinary report delay and cannot overwrite a hard hold", () => {
  const root = dataDir();
  const registry = new LeadRegistry(root, "host");
  const report = { reportId: randomUUID(), text: "Original" };
  const lead = createLeadWithStoredReports(registry, {
    sessionId: "lead",
    deviceId: "device-a",
    createdAt: "2026-12-01T00:00:00.000Z",
    paused: false,
    reason: null,
    scope: defaultLeadScope(["ws"]),
    reportDeliveries: [report],
  });
  const now = Date.now();
  const failure = { phase: "availability", code: "session-unavailable" } as const;
  expect(registry.delayReportDelivery(lead, report, now, failure)).toBe(true);
  expect(registry.observeLead(lead.sessionId)?.reportDeliveries?.[0]).toMatchObject({
    attempts: 1,
    retryAt: expect.any(Number),
    failure,
  });
  expect(registry.observeLead(lead.sessionId)!.reportDeliveries![0]!.retryAt).toBeGreaterThan(now);
  expect(
    registry.delayReportDelivery(lead, report, now, {
      phase: "confirmation",
      code: "legacy-outcome-unknown",
    }),
  ).toBe(true);
  const held = registry.observeLead(lead.sessionId)!.reportDeliveries;
  expect(registry.delayReportDelivery(lead, report, now, failure)).toBe(false);
  expect(registry.observeLead(lead.sessionId)?.reportDeliveries).toEqual(held);
});

it.each(
  (["live", "reopened"] as const).flatMap((source) =>
    (["complete", "queueProofV1", "queueTailV1"] as const).map((evidence) => ({
      source,
      evidence,
    })),
  ),
)(
  "settles an AGY queued report only with complete custody: $source $evidence",
  async ({ source, evidence }) => {
    const root = dataDir();
    const sessionId = "agy-lead";
    const workspaceId = "ws";
    const deviceId = "device-a";
    const boot = "boot";
    const report = {
      reportId: randomUUID(),
      text: "Original report",
      sourceLaneIds: [fixtureLaneId],
    };
    const registry = new LeadRegistry(root, boot);
    const lead = createLeadWithStoredReports(registry, {
      sessionId,
      deviceId,
      createdAt: "2026-12-01T00:00:00.000Z",
      scope: defaultLeadScope([workspaceId]),
      paused: false,
      reason: null,
      reportDeliveries: [report],
    });
    let running = true;
    const live = async () => ({
      sessionId,
      workspaceId,
      status: running ? "running" : "idle",
      sendEnabled: !running,
      executionLocation: "agentkib",
      revision: 4,
      runtimeBootId: boot,
    });
    const native = vi.fn(async () => ({ accepted: true }));
    const authority = queuedLeadReportAuthority({
      registry: () => registry,
      enabled: () => true,
      ready: () => false,
      wake: () => {},
    });
    const makeQueue = () =>
      new SerialSessionQueue(
        root,
        boot,
        () => ({ agent: "antigravity", workspaceId, nativeId: sessionId }),
        live,
        native,
        undefined,
        undefined,
        undefined,
        () => authority,
      );
    const queue = makeQueue();
    const control = vi.fn((request: Record<string, unknown>, guard?: LeadReportDispatch) =>
      queue.control(request, false, guard),
    );
    const open = () =>
      new MessageLeadReports({
        dataDir: () => root,
        live,
        queue: async () => queue.list(sessionId),
        control,
      });
    const boundary = () => reportDeliveryBoundary(registry, lead, report, countLeadAutoTurn);
    const deliver = (reports: MessageLeadReports, guard: ReturnType<typeof boundary>) =>
      reports.send(
        sessionId,
        deviceId,
        report.text,
        Object.assign(fixtureAgyCanSend(), guard, { leadCreatedAt: lead.createdAt }),
        report.reportId,
        undefined,
        true,
      );
    expect(registry.beginReportAttempt(lead, report)).toMatchObject({ fresh: true });
    rememberAgyWorkerReport(root, sessionId, report);
    const originalBoundary = boundary();
    await deliver(open(), originalBoundary);
    running = false;
    const initialQueue = queue.list(sessionId).data;
    const database = openManagedLedger(root)!;
    try {
      if (evidence !== "complete")
        expect(
          database
            .prepare(
              "UPDATE managed_commands SET evidence=json_remove(evidence,?) WHERE request_id=? AND json_type(evidence,?) IS NOT NULL",
            )
            .run(`$.${evidence}`, report.reportId, `$.${evidence}`).changes,
        ).toBe(1);
    } finally {
      database.close();
    }
    const settle = async () => {
      if (source === "live") return originalBoundary.settle(true);
      const newBoundary = boundary();
      await deliver(open(), newBoundary);
      return newBoundary.settle(true);
    };
    if (evidence === "complete") await expect(settle()).resolves.toBe("delivered");
    else await expect(settle()).rejects.toThrow("control-outcome-unconfirmed");

    const current = registry.observeLead(sessionId)!;
    expect(current.reportDeliveries).toMatchObject(evidence === "complete" ? [] : [report]);
    expect(current.autoTurns).toBe(evidence === "complete" ? 1 : 0);
    expect(queue.list(sessionId).data).toEqual(initialQueue);
    expect(initialQueue[0]?.text).toBe(report.text);
    expect((await makeQueue().scheduleList()).flatMap(({ next }) => next ?? [])).toHaveLength(
      evidence === "complete" ? 1 : 0,
    );
    expect(control).toHaveBeenCalledOnce();
    expect(native).not.toHaveBeenCalled();
  },
);

it("never settles an old AGY queue admission from projection alone", async () => {
  const root = dataDir();
  const sessionId = "old-lead";
  const workspaceId = "ws";
  const deviceId = "old-device";
  const runtimeBootId = "old-host";
  const reportId = randomUUID();
  const requestId = randomUUID();
  const itemId = randomUUID();
  const text = "Legacy report";
  const request = {
    sessionId,
    deviceId,
    runtimeBootId,
    requestId: reportId,
    operation: "queue-add",
    expectedRevision: 4,
    experimentalEnabled: true,
    text,
  };
  rememberAgyWorkerReport(root, sessionId, { reportId, text });
  expect(
    bindWorkerReportMessage(root, sessionId, { type: "request", id: reportId }, [reportId], text),
  ).toBe(true);
  claimManagedCommand(
    root,
    reportId,
    sessionId,
    agyReportControlFingerprint(request, workspaceId),
    deviceId,
    {
      operation: request.operation,
      workspaceId,
      runtimeBootId,
      expectedRevision: request.expectedRevision,
      executionMode: "antigravity-acp-managed",
    },
  );
  finishManagedCommand(root, reportId, {
    sessionId,
    requestId: reportId,
    runtimeBootId,
    accepted: true,
    completed: false,
    controlOutcome: "accepted",
    queuedSubmission: { id: itemId, requestId, clientUserMessageId: reportId, status: "pending" },
  });
  const live = async () => ({ sessionId, workspaceId, runtimeBootId, revision: 4, status: "idle" });
  const native = vi.fn(async () => ({ accepted: true }));
  const queue = new SerialSessionQueue(
    root,
    runtimeBootId,
    () => ({ agent: "antigravity", workspaceId, nativeId: sessionId }),
    live,
    native,
  );
  // Initialize the real queue table before restoring the old item.
  const seedRequest = { ...request, requestId: randomUUID(), text: "Seed" };
  expect(await queue.control(seedRequest)).toMatchObject({ accepted: true });
  const database = new DatabaseSync(managedLedgerPath(root));
  try {
    // A v4 first reservation cannot be distinguished from an old claim by its
    // body/receipt alone. Include the real mutable pre-proof queue shape.
    const key = serialQueueKey(sessionId, {
      agent: "antigravity",
      workspaceId,
      nativeId: sessionId,
    });
    expect(
      database
        .prepare(
          "UPDATE claude_host_states SET record=json_set(record,'$.work',json(?)) WHERE session_id=?",
        )
        .run(
          JSON.stringify([
            {
              id: itemId,
              requestId,
              originRequestId: reportId,
              deviceId,
              originDeviceId: deviceId,
              kind: "queue",
              status: "pending",
              input: text,
              requiresAttachments: false,
              createdAt: "2026-12-01T00:00:00.000Z",
              report: null,
              usage: null,
            },
          ]),
          key,
        ).changes,
    ).toBe(1);
  } finally {
    database.close();
  }
  const control = vi.fn(async () => ({ accepted: true }));
  const reports = new MessageLeadReports({
    dataDir: () => root,
    live,
    queue: async () => queue.list(sessionId),
    control,
  });
  await expect(
    reports.send(sessionId, deviceId, text, fixtureAgyCanSend(), reportId, undefined, true),
  ).rejects.toThrow("control-outcome-unconfirmed");
  expect(queue.list(sessionId).data[0]?.text).toBe(text);
  expect(control).not.toHaveBeenCalled();
  expect(native).not.toHaveBeenCalled();
});

it.each([
  "single",
  "legacy edit",
  "legacy middle missing",
  "legacy withdrawal",
  "legacy update refused",
])("AGY report scope reads %s without withdrawing or waking", async (scenario) => {
  const root = dataDir();
  const sessionId = "source-lead";
  const workspaceId = "ws";
  const deviceId = "device-a";
  const boot = "boot";
  const first = randomUUID();
  const other = randomUUID();
  const editId = randomUUID();
  const third = randomUUID();
  const lastEdit = randomUUID();
  const withdrawal = leadReportWithdrawalId(first);
  const live = async () => ({
    sessionId,
    workspaceId,
    status: "running",
    revision: 4,
    runtimeBootId: boot,
  });
  const native = vi.fn(async () => ({ accepted: true }));
  const registry = new LeadRegistry(root, boot);
  const lead = {
    deviceId,
    createdAt: "2026-12-01T00:00:00.000Z",
    scope: defaultLeadScope([workspaceId]),
    paused: false,
    reason: null,
  };
  registry.create({ ...lead, sessionId });
  const queue = new SerialSessionQueue(
    root,
    boot,
    () => ({ agent: "antigravity", workspaceId, nativeId: sessionId }),
    live,
    native,
  );
  const control = vi.fn((request: Record<string, unknown>, report?: LeadReportDispatch) =>
    queue.control(request, false, report),
  );
  const open = () =>
    new MessageLeadReports({
      dataDir: () => root,
      live,
      queue: async () => queue.list(sessionId),
      control,
    });
  rememberAgyWorkerReport(root, sessionId, { reportId: first, text: "First" });
  await open().send(sessionId, deviceId, "First", fixtureAgyCanSend(), first, undefined, true);
  const item = queue.list(sessionId).data[0]!;
  const edited = scenario.startsWith("legacy m") || scenario === "legacy edit";
  const removed = scenario === "legacy withdrawal";
  const receipt = (
    requestId: string,
    operation: "queue-update" | "queue-delete",
    text: string,
    accepted = true,
  ) => {
    const request = {
      operation,
      requestId,
      sessionId,
      deviceId,
      expectedRevision: 4,
      runtimeBootId: boot,
      experimentalEnabled: true,
      queuedSubmissionId: item.id,
      ...(operation === "queue-update" && { text }),
    };
    claimManagedCommand(
      root,
      requestId,
      sessionId,
      agyReportControlFingerprint(request, workspaceId),
      deviceId,
      {
        operation,
        workspaceId,
        executionMode: "antigravity-acp-managed",
        expectedRevision: 4,
        runtimeBootId: boot,
        projectAgentLeadCreatedAt: lead.createdAt,
      },
    );
    const result = {
      requestId,
      sessionId,
      runtimeBootId: boot,
      accepted,
      controlOutcome: accepted ? "accepted" : "not-dispatched",
      ...(!accepted && { completed: false, reason: "queue-item-unavailable" }),
      ...(operation === "queue-update" &&
        accepted && {
          completed: false,
          queuedSubmission: {
            id: item.id,
            requestId: item.requestId,
            clientUserMessageId: requestId,
            status: "pending",
          },
        }),
    };
    if (operation === "queue-delete") {
      // This is a pre-upgrade receipt in an already released report's history.
      const database = openManagedLedger(root)!;
      try {
        expect(
          database
            .prepare(
              "UPDATE managed_commands SET phase='resolved',result=? WHERE request_id=? AND phase='prepared'",
            )
            .run(JSON.stringify(result), requestId).changes,
        ).toBe(1);
      } finally {
        database.close();
      }
    } else finishManagedCommand(root, requestId, result);
  };
  if (scenario === "legacy update refused") {
    rememberAgyWorkerReport(root, sessionId, { reportId: other, text: "Second" });
    expect(
      bindWorkerReportMessage(root, sessionId, { type: "request", id: other }, [other], "Second"),
    ).toBe(true);
    receipt(other, "queue-update", "First\n\nSecond", false);
    const database = openManagedLedger(root)!;
    try {
      const projection = () =>
        database
          .prepare("SELECT proof_id, report_ids FROM worker_report_messages ORDER BY proof_id")
          .all();
      const before = projection();
      const original = queue.list(sessionId);
      for (let replay = 0; replay < 2; replay++) {
        await expect(
          open().send(sessionId, deviceId, "Second", fixtureAgyCanSend(), other, undefined, true),
        ).rejects.toThrow("control-outcome-unconfirmed");
        expect(projection()).toEqual(before);
        expect(queue.list(sessionId)).toEqual(original);
        expect(
          control.mock.calls.map(([request]) => [request.operation, request.requestId]),
        ).toEqual([["queue-add", first]]);
      }
      expect(native).not.toHaveBeenCalled();
    } finally {
      database.close();
    }
    return;
  }
  const text = edited ? "First\n\nSecond\n\nThird" : "First";
  if (edited) {
    rememberAgyWorkerReport(root, sessionId, { reportId: other, text: "Second" });
    rememberAgyWorkerReport(root, sessionId, { reportId: third, text: "Third" });
    if (scenario !== "legacy middle missing") receipt(editId, "queue-update", "First\n\nSecond");
    receipt(lastEdit, "queue-update", text);
    expect(
      bindWorkerReportMessage(
        root,
        sessionId,
        { type: "request", id: lastEdit },
        [first, other, third],
        text,
      ),
    ).toBe(true);
  }
  if (removed) receipt(withdrawal, "queue-delete", "");
  if (edited || removed) {
    const db = new DatabaseSync(managedLedgerPath(root));
    try {
      const stored = db
        .prepare(
          "SELECT session_id, record FROM claude_host_states WHERE json_array_length(record,'$.work')>0",
        )
        .get()!;
      const state = JSON.parse(String(stored.record));
      if (edited) Object.assign(state.work[0], { originRequestId: lastEdit, input: text });
      if (removed) state.work = [];
      db.prepare("UPDATE claude_host_states SET record=? WHERE session_id=?").run(
        JSON.stringify(state),
        stored.session_id,
      );
    } finally {
      db.close();
    }
  }
  if (edited) {
    await expect(
      open().send(sessionId, deviceId, "Third", fixtureAgyCanSend(), lastEdit, undefined, true),
    ).rejects.toThrow("control-outcome-unconfirmed");
  }
  const target = { sessionId, requestId: first };
  const members = edited ? [first, other, third] : [first];
  const batch = { id: first, text, mergedIds: members.slice(1) };
  const recipient = createLeadWithStoredReports(registry, {
    ...lead,
    sessionId: "recipient",
    reportDeliveries: [{ reportId: first, text, verifyTarget: { ...target, reportIds: members } }],
  });
  const adapter = leadReportTransferAdapter(() => ({
    kind: "message",
    reports: open(),
    antigravity: true,
  }));
  const ready = vi.fn();
  const edges = [];
  for (let restart = 0; restart < 2; restart++) {
    const reopened = new LeadRegistry(root, boot);
    const before = reopened.observeLead(recipient.sessionId)!;
    const priorQueue = queue.list(sessionId);
    const priorControls = control.mock.calls.length;
    const priorPrompts = native.mock.calls.length;
    const actions = {
      observe: () => adapter.check(target, first, deviceId, false, batch),
      recheck: () => new LeadReportTransfers(reopened, adapter, ready).recheck(before),
      withdraw: () => open().checkTransferredReport(target, first, deviceId, true, batch, true),
    };
    for (const [action, next] of Object.entries(actions)) {
      const result = await next();
      if (action === "observe")
        expect(result).toBe(scenario === "single" ? "withdrawable" : "unknown");
      if (action === "withdraw") expect(result).toBe("unknown");
      const after = reopened.observeLead(recipient.sessionId)!;
      const effects = {
        controls: control.mock.calls.length - priorControls,
        nativeWrites: native.mock.calls.length - priorPrompts,
        notifications: ready.mock.calls.length,
        queueChanged: JSON.stringify(queue.list(sessionId)) !== JSON.stringify(priorQueue),
        reportChanged:
          JSON.stringify(after.reportDeliveries) !== JSON.stringify(before.reportDeliveries),
        turns: after.autoTurns - before.autoTurns,
      };
      expect(effects).toEqual({
        controls: 0,
        nativeWrites: 0,
        notifications: 0,
        queueChanged: false,
        reportChanged: false,
        turns: 0,
      });
      edges.push({ restart, from: scenario, action, to: scenario, effects });
    }
  }
  expect(queue.list(sessionId).data.map(({ text }) => text)).toEqual(removed ? [] : [text]);
  expect(control.mock.calls.map(([request]) => request.operation)).toEqual(["queue-add"]);
  expect(ready).not.toHaveBeenCalled();
  const graphDirectory = process.env.AGENTKIB_REPORT_TRANSITION_RECORD;
  if (graphDirectory)
    writeFileSync(
      path.join(graphDirectory, `${scenario.replaceAll(" ", "-")}.json`),
      JSON.stringify(edges),
    );
  expect(native).not.toHaveBeenCalled();
});
