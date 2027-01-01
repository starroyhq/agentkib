import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  parkAntigravityActivationWork,
  parkProviderWork,
} from "../../../packages/backend/src/sessions/provider-policy-work";
import { DatabaseSync } from "node:sqlite";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { turnReport } from "../../../packages/backend/src/orchestration-report-content";
import { offlineState } from "../../../packages/backend/src/orchestration-worker-state";
import { matchesAssignedWorkspace } from "../../../packages/backend/src/orchestration/worker-admission-observation";
import {
  bindWorkerDispatchQueueItem,
  WorkerDispatchLedger,
} from "../../../packages/backend/src/orchestration/worker-dispatch-ledger";
import { seedLeadFixture } from "./fixtures/seed-lead-fixture";
import { acceptScheduledFixture } from "./fixtures/persist-scheduled-claim";

// Time the computer slept, as the runtime's heartbeat would report it; zero unless a test sets it.
const sleep = vi.hoisted(() => ({
  /** Wall-clock [start, end] stretches the computer slept. */
  intervals: [] as [number, number][],
  suspendedMs(since: number, until = Infinity) {
    return this.intervals.reduce(
      (total, [start, end]) => total + Math.max(0, Math.min(end, until) - Math.max(start, since)),
      0,
    );
  },
}));
vi.mock("../../../packages/backend/src/local-runtime-activity", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../packages/backend/src/local-runtime-activity")
  >()),
  localRuntimeSuspendedMs: (since: number, until?: number) => sleep.suspendedMs(since, until),
}));
import {
  PROJECT_AGENT_MAX_WORKERS,
  REMOTE_ERROR_CODES as codes,
  REMOTE_PROJECT_AGENT_OVERVIEW_CONTRACT,
  sessionProjectAgentPlatformSupported,
  type WorkerReportPart,
} from "@agentkib/runtime-protocol";
import { createClaudeBridgeFixture } from "./fixtures/claude-bridge";
import {
  ClaudeBridgeReportStore,
  pendingTerminalReportTiming,
  terminalReportCandidates,
} from "../../../packages/backend/src/agents/claude/claude-bridge-reports";
import type { ClaudeBridge } from "../../../packages/backend/src/agents/claude/claude-bridge";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import {
  claudeWorkerHistoryTurns,
  claudeWorkerUnobservedTurns,
  readClaudeWorkerEndedTurns,
} from "../../../packages/backend/src/agents/claude/claude-worker-turns";
import { prepareManagedCodexQueueMutation } from "../../../packages/backend/src/agents/codex/codex-native-queue-control";
import { readManagedQueue } from "../../../packages/backend/src/agents/codex/codex-quit-work";
import { codexTurnErrorEvent } from "../../../packages/backend/src/agents/codex/codex-turn-error";
import {
  CodexOwnerWait,
  type OwnerWaitEntry,
} from "../../../packages/backend/src/agents/codex/owner-wait";
import { traceAntigravityAdmission } from "../../../packages/backend/src/agents/antigravity/admission-trace";
import { localRuntimeTracePaths } from "../../../packages/backend/src/local-runtime-trace";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import { reportSessionLockEvidence } from "../../../packages/backend/src/session-lock-evidence";
import { controlRequestFingerprint } from "../../../packages/backend/src/control-delivery-trace";
import * as runtimeActivity from "../../../packages/backend/src/local-runtime-activity";
import { projectAgentRoleAdapters } from "../../../packages/backend/src/agents/project-agent-role-adapters";
import {
  annotateManagedInputMessage,
  beginManagedLedgerWrite,
  claimManagedCommand,
  dispatchManagedCommand,
  finishManagedCommand,
  observeManagedCommandResolutions,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import { projectCatalogRoles } from "../../../packages/backend/src/orchestration-notifications";
import { SessionCatalogRead } from "../../../packages/backend/src/session-catalog-stream";
import { snapshotHistoryFromPage } from "../../../packages/backend/src/session-snapshot-history";
import { projectCatalog } from "../../../packages/backend/src/sessions/scoped-catalog";
import { catalogSummaryIdentity } from "../../../packages/backend/src/sessions/catalog-lead-summaries";
import { DesktopSessionNotifier } from "../electron/main/push/desktop-session-notifier";
import { sessionDeleteRequiresManage } from "../electron/main/web/session-capability-projection";
import { LeadRegistry } from "../../../packages/backend/src/orchestration-registry";
import {
  projectLocalWorkerRecovery,
  recheckLocalWorker,
} from "../../../packages/backend/src/orchestration/cold-worker-recovery";
import {
  assignedWorkersInput,
  authorizedLeadWorkspaces,
  PROJECT_AGENT_LOCAL_OWNER,
} from "../../../packages/backend/src/orchestration-request";
import type { ReportDelivery } from "../../../packages/backend/src/report-delivery";
import {
  bindWorkerReportMessage,
  projectWorkerReports,
  rememberWorkerReport,
} from "../../../packages/backend/src/worker-report-ledger";
import {
  leadReportDeliveryArgs,
  leadReportWait,
} from "../../../packages/backend/src/orchestration/lead-report-wait";
import { workerTaskTerminalKey } from "../../../packages/backend/src/orchestration-worker-task-recovery";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { serialQueuePrefix } from "../../../packages/backend/src/sessions/worker-queue-withdrawal";
import { projectAgentRpcRefusal } from "../../../packages/backend/src/project-agent-refusal";
import { openLeadEndpoint } from "../../../packages/backend/src/orchestration-endpoint";
import type { LeadCallerWait } from "../../../packages/backend/src/orchestration/caller-wait";
import { observeReadHistory } from "../../../packages/backend/src/read-state-history";
import {
  conversationReadKey,
  ReadStateLedger,
} from "../../../packages/backend/src/read-state-ledger";
import {
  LeadReportNotDispatched,
  LeadReportUsageLimit,
  MessageLeadReports,
} from "../../../packages/backend/src/message-lead-reports";
import {
  LEAD_INSTRUCTIONS,
  leadInstructions,
  mergeMcpConfigs,
  OrchestrationService,
  workerReport,
  type LaneEndedTurn,
  type LaneHost,
} from "../../../packages/backend/src/orchestration-service";
import { MAX_TEXT } from "../../../packages/backend/src/orchestration-tools";
import { retainReleasedWorkerTasks } from "../../../packages/backend/src/orchestration/released-worker-tasks";
import { mutateUserTodo } from "../../../packages/backend/src/orchestration/user-todo-actions";
import {
  REVIEW_EXPIRY_MS,
  REVIEW_STALL_MS,
} from "../../../packages/backend/src/worker-review/model";
import { WorkerReviewLedger } from "../../../packages/backend/src/worker-review/ledger";
import {
  createWorkerReview,
  finishWorkerReview,
  reviewRequestId,
} from "../../../packages/backend/src/worker-review/state";
import { withSessionDeleteAdmission } from "../../../packages/backend/src/sessions/routing";

// A lead (a Claude Code session AgentKib runs) directing lanes (Codex sessions AgentKib runs)
// through its private tool endpoint. The Codex side is a stand-in that records what the
// service asks of it.

const requireBackend = createRequire(
  new URL("../../../packages/backend/package.json", import.meta.url),
);
const { Client } = requireBackend("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = requireBackend(
  "@modelcontextprotocol/sdk/client/streamableHttp.js",
);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function directory() {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-orchestration-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const LEAD = "lead-session";
const DEVICE = "desktop-local";
const WORKER = "codex-existing";
const OWNER = { sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1" };

async function assignWorker(orchestration: OrchestrationService, worker = WORKER) {
  await orchestration.assignWorkers({ ...OWNER, workers: [worker] });
  return worker;
}

it("holds new role registrations through an admitted delete and releases on failure", async () => {
  const { lanes } = host({ managed: async () => true });
  const orchestration = service(lanes, undefined, undefined, undefined, () => true);
  const pending = Promise.withResolvers<never>();
  const deletion = withSessionDeleteAdmission(
    orchestration.registry,
    { operation: "delete", sessionId: WORKER },
    true,
    () => pending.promise,
  );
  expect(() => orchestration.designate({ ...OWNER, sessionId: WORKER })).toThrow("session-busy");
  await expect(assignWorker(orchestration)).rejects.toThrow("session-busy");
  expect(orchestration.status(LEAD)).toBeNull();
  const failed = expect(deletion).rejects.toThrow("native-delete-failed");
  pending.reject(new Error("native-delete-failed"));
  await failed;
  await expect(assignWorker(orchestration)).resolves.toBe(WORKER);
});

it.each(["lead", "worker"] as const)(
  "still requires management to delete a %s whose own agent is disabled",
  async (role) => {
    const sessionId = role === "lead" ? LEAD : WORKER;
    const session = { agent: "devin", workspaceId: "w1", title: null } as const;
    let enabled = true;
    const { lanes } = host();
    const orchestration = service({
      ...lanes,
      managed: async () => true,
      providerEnabled: (agent) => agent !== session.agent || enabled,
      session: (id) => (id === sessionId ? session : lanes.session(id)),
    });
    if (role === "lead") orchestration.designate(OWNER);
    else await assignWorker(orchestration);
    const rows = [{ id: sessionId, workspace_id: "w1", agent: session.agent }];
    expect(projectCatalogRoles(rows, orchestration).sessions).toMatchObject([
      { orchestration: { role } },
    ]);

    enabled = false;
    const hidden = projectCatalogRoles(rows, orchestration);
    expect(hidden.sessions).toEqual([{ ...rows[0], orchestrationDeleteProtected: true }]);
    expect(sessionDeleteRequiresManage(hidden, sessionId, "w1")).toBe(true);
    const remove = vi.fn(async () => undefined);
    await expect(
      Promise.resolve(
        withSessionDeleteAdmission(
          orchestration.registry,
          { operation: "delete", sessionId },
          true,
          remove,
        ),
      ),
    ).resolves.toMatchObject({
      accepted: false,
      reason: codes.permissionDenied,
      controlOutcome: "not-dispatched",
    });
    expect(remove).not.toHaveBeenCalled();
  },
);

function host(overrides: Partial<LaneHost> = {}) {
  const calls: Array<Record<string, unknown>> = [];
  const lives = new Map<string, Record<string, unknown>>();
  const providerBootId = "boot";
  const idle = (sessionId: string) => ({
    sessionId,
    status: "idle",
    revision: 3,
    runtimeBootId: providerBootId,
    turnId: null,
    sendEnabled: true,
    stopEnabled: false,
    approvals: [],
    questions: [],
  });
  const lanes: LaneHost = {
    projectAgentPlatform: "darwin",
    control: async (value) => {
      calls.push({ kind: "control", ...value });
      return { accepted: true, controlOutcome: "accepted" };
    },
    acpWorkerRuntimeBootId: () => providerBootId,
    live: async (sessionId, intent) => {
      const state = lives.get(sessionId) ?? idle(sessionId);
      return intent === "send" ? { runtimeBootId: providerBootId, ...state } : state;
    },
    events: async () => [
      { kind: "user-message", content: "brief", turn_id: "t1" },
      { kind: "agent-message", content: "first answer", turn_id: "t1" },
      { kind: "agent-message", content: "x".repeat(5000), turn_id: "t2" },
    ],
    session: (sessionId) =>
      sessionId === "codex-existing"
        ? { agent: "codex", workspaceId: "w1", title: "Existing" }
        : sessionId === "codex-branch"
          ? { agent: "codex", workspaceId: "w2", title: null }
          : sessionId === LEAD || sessionId === "claude-other"
            ? { agent: "claude-code", workspaceId: "w1", title: null }
            : sessionId === "codex-elsewhere"
              ? { agent: "codex", workspaceId: "w9", title: null }
              : null,
    managed: async (sessionId) => sessionId === "codex-existing",
    workspaces: () => [
      { id: "w1", name: "app" },
      { id: "w2", name: "worktrees" },
      { id: "w9", name: "other" },
    ],
    ...overrides,
  };
  return { lanes, calls, lives };
}

function service(
  lanes: LaneHost,
  root = directory(),
  bootId = "boot-1",
  sendReport: OrchestrationService["sendReport"] = () => false,
  isLeadCapable = (id: string) => id === LEAD,
  queuedReports?: OrchestrationService["queuedReports"],
  isUpgradeInterruption?: OrchestrationService["isUpgradeInterruption"],
) {
  const created = new OrchestrationService(
    root,
    bootId,
    lanes,
    isLeadCapable,
    sendReport,
    queuedReports,
    undefined,
    undefined,
    isUpgradeInterruption,
  );
  cleanups.push(() => created.close());
  return created;
}

it("keeps the first and cached AGY admission refusal consistent", async () => {
  const observe = vi.fn(async (sessionId: string) => ({
    sessionId,
    workspaceId: "w1",
    status: "idle",
    sendEnabled: true,
  }));
  const { lanes } = host({
    antigravityAcpEnabled: true,
    observe,
    projectAgentRole: async (_id, role, _live, purpose) => ({
      executionSide: "agentkib",
      ...(role === "worker" && purpose !== "assign" && { reason: codes.sessionOpenElsewhere }),
    }),
  });
  const baseSession = lanes.session;
  lanes.session = (id) =>
    id === "agy-cold" ? { agent: "antigravity", workspaceId: "w1", title: null } : baseSession(id);
  const subject = service(lanes);
  await assignWorker(subject, "agy-cold");

  for (const overview of [await subject.overview(LEAD), await subject.overview(LEAD)]) {
    expect(overview).toMatchObject({
      workers: [
        {
          status: "unavailable",
          stateReason: codes.sessionOpenElsewhere,
          admissionRetryAt: expect.any(Number),
          eligibility: {
            availability: { available: false, reason: codes.sessionOpenElsewhere },
            actions: { send: false, queue: false, stop: false, restart: false },
          },
        },
      ],
    });
  }
  expect(observe).toHaveBeenCalledTimes(1);
});

it("retains the AGY offline cause for supervision throughout the retry delay", async () => {
  const observe = vi.fn(async (sessionId: string) => ({
    sessionId,
    workspaceId: "w1",
    executionMode: "acp-managed",
    status: "unsupported",
    reason: "antigravity-cli-unavailable",
  }));
  const { lanes } = host({
    antigravityAcpEnabled: true,
    observe,
    projectAgentRole: async () => ({ executionSide: "agentkib" }),
  });
  const baseSession = lanes.session;
  lanes.session = (id) =>
    id === "agy-cold" ? { agent: "antigravity", workspaceId: "w1", title: null } : baseSession(id);
  const subject = service(lanes);
  await assignWorker(subject, "agy-cold");
  const lead = subject.registry.observeLead(LEAD)!;
  const read = () => subject.workerAdmission.supervise(lead, lead.lanes[0]!, async () => null);
  for (const sample of [await read(), await read()]) {
    expect(offlineState(sample)).toEqual({ reason: "antigravity-acp-unavailable", userOnly: true });
  }
  expect(observe).toHaveBeenCalledTimes(1);
});

it("throttles another AGY probe when the post-read assignment lookup fails", async () => {
  const observe = vi.fn(async (sessionId: string) => ({
    sessionId,
    workspaceId: "w1",
    status: "idle",
  }));
  const { lanes } = host({
    antigravityAcpEnabled: true,
    observe,
    projectAgentRole: async () => ({ executionSide: "agentkib" }),
  });
  const baseSession = lanes.session;
  lanes.session = (id) =>
    id === "agy-cold" ? { agent: "antigravity", workspaceId: "w1", title: null } : baseSession(id);
  const subject = service(lanes);
  await assignWorker(subject, "agy-cold");
  const lead = subject.registry.observeLead(LEAD)!;
  using observation = vi.spyOn(subject.registry, "observeLead").mockImplementationOnce(() => {
    throw new Error("fixture ledger cannot be read");
  });
  const read = () => subject.workerAdmission.overview(lead, lead.lanes[0]!, false);
  const blocked = await read();
  expect(blocked).toMatchObject({ live: null, retryAfter: expect.any(Number) });
  expect(await read()).toMatchObject({ ...blocked, retryAfter: expect.any(Number) });
  expect(observation).toHaveBeenCalledTimes(1);
  expect(observe).toHaveBeenCalledTimes(1);
});

it.each([-3_600_000, 3_600_000])(
  "projects all Worker deadlines with the same host clock after a wall jump of %d ms",
  async (jump) => {
    let monotonic = 0;
    let wall = 1_796_370_000_000;
    const now = vi.spyOn(performance, "now").mockImplementation(() => monotonic);
    const epoch = vi.spyOn(Date, "now").mockImplementation(() => wall);
    cleanups.push(() => {
      now.mockRestore();
      epoch.mockRestore();
    });
    const ready = Promise.withResolvers<void>();
    const { lanes } = host({
      antigravityAcpEnabled: true,
      observe: async (sessionId) => {
        if (sessionId === "agy-slow") await ready.promise;
        return { status: "unsupported", reason: codes.sessionOpenElsewhere, workspaceId: "w1" };
      },
      projectAgentRole: async () => ({ executionSide: "agentkib" }),
    });
    const session = lanes.session;
    lanes.session = (id) =>
      id.startsWith("agy-")
        ? { agent: "antigravity", workspaceId: "w1", title: null }
        : session(id);
    const subject = service(lanes);
    await subject.assignWorkers({ ...OWNER, workers: ["agy-fast", "agy-slow"] });

    const pending = subject.overview(LEAD, "w1", ["w1"]);
    const lead = subject.registry.observeLead(LEAD)!;
    await subject.workerAdmission.overview(lead, lead.lanes[0]!, true);
    monotonic += 200;
    wall += jump;
    ready.resolve();

    expect(await pending).toMatchObject({
      hostNow: wall,
      workers: [{ admissionRetryAt: wall + 800 }, { admissionRetryAt: wall + 1_000 }],
    });
  },
);

const admissionDeadlineCases = (["same Lead", "separate Leads"] as const).flatMap((placement) =>
  [0, 5, 10, 30, 60, 65].map((offset) => ({ placement, offset })),
);

it.each(admissionDeadlineCases)(
  "projects capped Worker deadlines for $placement and a $offset second offset",
  async ({ placement, offset }) => {
    let monotonic = 0;
    const wall = 1_796_370_000_000;
    using now = vi.spyOn(performance, "now").mockImplementation(() => monotonic);
    using epoch = vi.spyOn(Date, "now").mockImplementation(() => wall + monotonic);
    const first = "agy-first";
    const second = "agy-second";
    const secondLead = placement === "same Lead" ? LEAD : "claude-other";
    const leads = Array.from(new Set([LEAD, secondLead]));
    const blocked = {
      status: "unsupported",
      reason: codes.sessionOpenElsewhere,
      workspaceId: "w1",
    };
    const observe = vi.fn(async (_sessionId: string) => blocked);
    const { lanes } = host({
      antigravityAcpEnabled: true,
      observe,
      projectAgentRole: async () => ({ executionSide: "agentkib" }),
    });
    const session = lanes.session;
    lanes.session = (id) =>
      id === first || id === second
        ? { agent: "antigravity", workspaceId: "w1", title: null }
        : session(id);
    const subject = service(lanes, undefined, undefined, undefined, (id) => leads.includes(id));
    await subject.assignWorkers({ ...OWNER, workers: [first] });
    const read = () =>
      Promise.all(
        [false, true].map(async (paired) =>
          (
            await Promise.all(
              leads.map((id) =>
                paired ? subject.overview(id, "w1", ["w1"]) : subject.overview(id),
              ),
            )
          ).flatMap(
            (overview) =>
              (overview?.workers ?? []) as Array<{
                sessionId: string;
                admissionRetryAt?: number;
              }>,
          ),
        ),
      );

    const warm = [0, 1, 3, 7, 15, 31, 63, 127, 255, 511];
    const moments = Array.from(new Set([...warm, ...warm.map((at) => at + offset)])).sort(
      (left, right) => left - right,
    );
    for (const seconds of moments) {
      monotonic = seconds * 1000;
      if (seconds === offset)
        await subject.assignWorkers({ ...OWNER, sessionId: secondLead, workers: [second] });
      await read();
    }
    expect(observe.mock.calls.filter(([id]) => id === first)).toHaveLength(warm.length);
    expect(observe.mock.calls.filter(([id]) => id === second)).toHaveLength(warm.length);

    observe.mockClear();
    const entered = Promise.withResolvers<void>();
    const settle = Promise.withResolvers<typeof blocked>();
    observe.mockImplementationOnce(() => {
      entered.resolve();
      return settle.promise;
    });
    const firstDue = 811_000;
    const secondDue = firstDue + offset * 1000;
    const secondEligible = Math.max(secondDue, firstDue + 60_000);
    monotonic = firstDue;
    const pending = read();
    await entered.promise;
    expect(observe.mock.calls).toEqual([[first]]);
    settle.resolve(blocked);

    const expected = [
      { sessionId: first, admissionRetryAt: wall + firstDue + 300_000 },
      { sessionId: second, admissionRetryAt: wall + secondEligible },
    ];
    const initial = await pending;
    // Two Leads publish independently. The second can return before the shared deadline is known.
    if (placement === "same Lead") {
      for (const rows of initial) expect(rows).toMatchObject(expected);
    }

    const times = [firstDue, firstDue + 5_000, secondDue - 1, secondDue, secondEligible - 1];
    for (const time of Array.from(new Set(times)).sort((left, right) => left - right)) {
      if (time < firstDue || time >= secondEligible) continue;
      monotonic = time;
      for (const rows of await read()) expect(rows).toMatchObject(expected);
      expect(observe.mock.calls).toEqual([[first]]);
    }

    monotonic = secondEligible;
    await read();
    expect(observe.mock.calls).toEqual([[first], [second]]);
  },
);

it("bounds passive AGY probes across Leads and concurrent authorized reads", async () => {
  const wallBase = 1_796_370_000_000;
  let now = 0;
  const monotonic = vi.spyOn(performance, "now").mockImplementation(() => now);
  const wall = vi.spyOn(Date, "now").mockImplementation(() => wallBase + now);
  cleanups.push(() => {
    monotonic.mockRestore();
    wall.mockRestore();
  });
  const leads = [LEAD, "claude-other"];
  const workers = ["agy-a", "agy-b", "agy-c", "agy-d"];
  const healthy = "agy-healthy";
  const counts = new Map<string, number>();
  const roleProbes = new Map<string, number>();
  const available = new Set<string>([healthy]);
  const observe = async (id: string) => {
    counts.set(id, (counts.get(id) ?? 0) + 1);
    return {
      sessionId: id,
      workspaceId: "w1",
      status: available.has(id) ? "idle" : "unsupported",
      ...(available.has(id) ? {} : { reason: codes.sessionOpenElsewhere }),
    };
  };
  const recoveryProbes = new Map<string, number>();
  const { lanes } = host({
    workerRecovery: {
      antigravity: async (id) => {
        recoveryProbes.set(id, (recoveryProbes.get(id) ?? 0) + 1);
        return { status: "blocked", blocker: { reason: "binding-unverified" } };
      },
    },
    antigravityAcpEnabled: true,
    observe,
    live: observe,
    projectAgentRole: async (id, role, __, purpose) => {
      if (role === "lead") return { executionSide: "agentkib" };
      if (purpose !== "assign") roleProbes.set(id, (roleProbes.get(id) ?? 0) + 1);
      return {
        executionSide: "agentkib",
        ...(purpose !== "assign" && !available.has(id) && { reason: codes.sessionOpenElsewhere }),
      };
    },
  });
  const baseSession = lanes.session;
  lanes.session = (id) =>
    workers.includes(id) || id === healthy
      ? { agent: "antigravity", workspaceId: "w1", title: null }
      : baseSession(id);
  const root = directory();
  const create = (boot: string) =>
    service(lanes, root, boot, undefined, (id) => leads.includes(id));
  let subject = create("before-restart");
  for (const [index, sessionId] of leads.entries()) {
    await subject.assignWorkers({
      ...OWNER,
      sessionId,
      workers: workers.slice(index * 2, index * 2 + 2).concat(index === 0 ? [healthy] : []),
    });
  }
  counts.clear();
  roleProbes.clear();
  const panels = async () => {
    const result = await Promise.all([
      subject.catchUp(wallBase + now),
      ...leads.flatMap((id) => [
        subject.overview(id),
        subject.overview(id, "w1", ["w1"]),
        subject.overview(id, "w1", ["w1"]),
      ]),
    ]);
    subject.roles();
    const catalog = [...leads, ...workers, healthy].map((id) => ({
      id,
      agent: lanes.session(id)?.agent,
      workspace_id: "w1",
    }));
    const summaries = subject.catalogLeadSummaries(
      catalog,
      new Map(leads.map((id) => [id, id])),
      new Map(),
    );
    const keys = (ids: readonly string[]) =>
      ids.map((id) => catalogSummaryIdentity(catalog.find((row) => row.id === id)!));
    expect(summaries.map(([id, { workers }]) => [id, new Set(workers)])).toEqual([
      [leads[0], new Set(keys([...workers.slice(0, 2), healthy]))],
      [leads[1], new Set(keys(workers.slice(2)))],
    ]);
    for (const id of leads) subject.notificationReportWait(id, ["w1"]);
    const local = await projectLocalWorkerRecovery(
      subject,
      {
        sessionId: LEAD,
        deviceId: PROJECT_AGENT_LOCAL_OWNER,
        workspaceId: "w1",
      },
      result[1],
    );
    return local as {
      workers: Array<{ sessionId: string; status: string; admissionRetryAt?: number }>;
    };
  };

  const initial = await panels();
  expect(initial.workers.find((w) => w.sessionId === workers[0])).toMatchObject({
    admissionRetryAt: wallBase + 1_000,
  });
  // Hit both sides of each due time. The cheap clock-only suite covers every millisecond.
  for (const at of [
    999, 1_000, 2_999, 3_000, 6_999, 7_000, 14_999, 15_000, 30_999, 31_000, 59_999,
  ]) {
    now = at;
    await panels();
  }
  expect(workers.map((id) => counts.get(id))).toEqual([6, 6, 6, 6]);
  expect(workers.map((id) => roleProbes.get(id))).toEqual([6, 6, 6, 6]);
  for (const at of [63_000, 127_000, 255_000, 511_000, 811_000]) {
    now = at;
    await panels();
  }
  const previous = workers.map((id) => counts.get(id));
  now = 870_999;
  await panels();
  expect(workers.map((id) => counts.get(id))).toEqual(previous);
  expect((await panels()).workers.find((w) => w.sessionId === workers[0])?.admissionRetryAt).toBe(
    wallBase + 1_111_000,
  );
  expect((await panels()).workers.find((w) => w.sessionId === healthy)).not.toHaveProperty(
    "admissionRetryAt",
  );
  expect(counts.get(healthy)).toBeGreaterThan(6);
  expect(recoveryProbes.get(workers[0]!)).toBe(previous[0]);
  expect(recoveryProbes.get(workers[1]!)).toBe(previous[1]);
  expect(recoveryProbes.has(workers[2]!)).toBe(false);

  // The local action rechecks immediately, independently of the automatic schedule.
  await expect(
    recheckLocalWorker(
      subject,
      { sessionId: LEAD, deviceId: PROJECT_AGENT_LOCAL_OWNER, workspaceId: "w1" },
      workers[0],
    ),
  ).resolves.toMatchObject({ status: "blocked" });
  await expect(
    recheckLocalWorker(
      subject,
      { sessionId: LEAD, deviceId: "remote-device", workspaceId: "w1" },
      workers[0],
    ),
  ).rejects.toThrow(codes.workspaceNotAuthorized);
  expect(recoveryProbes.get(workers[0]!)).toBe(previous[0]! + 1);
  expect((await panels()).workers.find((w) => w.sessionId === workers[0])?.admissionRetryAt).toBe(
    wallBase + now + 1000,
  );

  subject.removeWorker(LEAD, workers[0]!);
  await subject.assignWorkers({ ...OWNER, workers: [workers[0]!] });
  const recreated = await panels();
  expect(recreated.workers.find((w) => w.sessionId === workers[0])?.admissionRetryAt).toBe(
    wallBase + now + 1000,
  );
  expect(counts.get(workers[1]!)).toBe(previous[1]);
  await subject.close();
  available.add(workers[0]!);
  subject = create("after-restart");
  const rebuilt = await panels();
  expect(rebuilt.workers.find((w) => w.sessionId === workers[0])).toMatchObject({ status: "idle" });
  expect(rebuilt.workers.find((w) => w.sessionId === workers[0])).not.toHaveProperty(
    "admissionRetryAt",
  );
  expect(rebuilt.workers.find((w) => w.sessionId === workers[1])?.admissionRetryAt).toBe(
    wallBase + now + 1000,
  );
});

const parse = (result: { text: string }) => JSON.parse(result.text);

function dispatchRow(dataDir: string, requestId: string) {
  const db = openManagedLedger(dataDir);
  if (!db) return;
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='worker_dispatches'").get()) return;
    return db.prepare("SELECT * FROM worker_dispatches WHERE request_id=?").get(requestId);
  } finally {
    db.close();
  }
}

it("keeps a dispatch status beyond the Lead log and advances it when its Worker starts", async () => {
  const { lanes, calls, lives } = host();
  const dataDir = directory();
  const before = service(lanes, dataDir);
  await assignWorker(before);
  lives.set(WORKER, { status: "running", revision: 3, runtimeBootId: "boot", turnId: "busy" });
  const body = "Synthetic release task";
  const result = parse(
    await before.call(LEAD, "worker_send", { worker: "worker-1", title: "Release", text: body }),
  );
  expect(result).toMatchObject({ accepted: true, operation: "queue-add" });
  const dispatch = () => dispatchRow(dataDir, result.requestId);
  expect(dispatch()).toMatchObject({
    lead_id: LEAD,
    worker_id: WORKER,
    status: "queued",
    body_start: String(calls.at(-1)?.text).length - body.length,
    title: "Release",
  });

  before.registry.update(LEAD, (lead) => {
    lead.records = [];
  });
  await before.close();
  const after = service(lanes, dataDir, "boot-2");
  expect(dispatch()).toMatchObject({ status: "queued" });
  after.workerTaskStarted(WORKER, result.requestId, "actual-worker-turn");
  expect(dispatch()).toMatchObject({ status: "sent" });
});

it("keeps the most recent 2,000 dispatches for each Lead", async () => {
  const { lanes } = host();
  const dataDir = directory();
  const orchestration = service(lanes, dataDir);
  await assignWorker(orchestration);
  const send = async (text: string) =>
    parse(await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text }));
  const oldest = await send("Oldest recorded dispatch");

  const db = openManagedLedger(dataDir)!;
  try {
    const seed = db.prepare(
      `INSERT INTO worker_dispatches(request_id, lead_id, worker_id, workspace_id, device_id,
        operation, source, label, body_start, body_fingerprint, status)
       VALUES (?, ?, ?, 'w1', ?, 'send', 'worker-send', 'worker-1', 0, 'fixture', 'sent')`,
    );
    beginManagedLedgerWrite(db);
    for (let index = 0; index < 1_998; index++) seed.run(`dispatch-${index}`, LEAD, WORKER, DEVICE);
    seed.run("other-lead-dispatch", "other-lead", WORKER, DEVICE);
    db.exec("COMMIT");

    const atLimit = await send("Dispatch number 2,000");
    expect(dispatchRow(dataDir, oldest.requestId)).toBeDefined();

    db.exec(`
      CREATE TRIGGER refuse_dispatch_prune BEFORE DELETE ON worker_dispatches
      BEGIN SELECT RAISE(ABORT, 'fixture prune failure'); END
    `);
    const unrecorded = await send("Dispatch while pruning is unavailable");
    expect(unrecorded).toMatchObject({ accepted: true });
    expect(dispatchRow(dataDir, unrecorded.requestId)).toMatchObject({ status: "sent" });
    expect(dispatchRow(dataDir, oldest.requestId)).toBeDefined();
    db.exec("DROP TRIGGER refuse_dispatch_prune");

    const latest = await send("Dispatch number 2,001");
    expect(latest).toMatchObject({ accepted: true });
    expect(dispatchRow(dataDir, oldest.requestId)).toBeUndefined();
    expect(dispatchRow(dataDir, "dispatch-0")).toBeDefined();
    expect(dispatchRow(dataDir, atLimit.requestId)).toBeDefined();
    expect(dispatchRow(dataDir, latest.requestId)).toMatchObject({ status: "sent" });
    expect(
      db
        .prepare(
          "SELECT lead_id, count(*) AS count FROM worker_dispatches GROUP BY lead_id ORDER BY lead_id",
        )
        .all(),
    ).toEqual([
      { lead_id: LEAD, count: 2_001 },
      { lead_id: "other-lead", count: 1 },
    ]);
  } finally {
    db.close();
  }
});

function dispatchReceiptObserved(dataDir: string, requestId: string) {
  const observed = Promise.withResolvers<void>();
  const stop = observeManagedCommandResolutions(dataDir, (id) => {
    if (id !== requestId) return;
    stop();
    observed.resolve();
  });
  cleanups.push(stop);
  return observed.promise;
}

it.each([
  "live receipt",
  "restart",
  "other Worker",
  "other workspace",
  "other device",
  "other operation",
])("updates a historical Dispatch Card only from its original receipt (%s)", async (settlement) => {
  const dataDir = directory();
  const changed = vi.fn();
  const { lanes } = host({
    dispatchHistoryChanged: changed,
    control: async () => ({ accepted: false, controlOutcome: "unknown" }),
  });
  const before = service(lanes, dataDir);
  await assignWorker(before);
  const result = parse(
    await before.call(LEAD, "worker_send", { worker: "worker-1", text: "Synthetic task" }),
  );
  expect(dispatchRow(dataDir, result.requestId)).toMatchObject({ status: "unknown" });
  before.registry.update(LEAD, (lead) => {
    lead.lanes = [];
  });
  changed.mockClear();
  if (settlement === "restart") await before.close();

  const observed = dispatchReceiptObserved(dataDir, result.requestId);
  claimManagedCommand(
    dataDir,
    result.requestId,
    settlement === "other Worker" ? "different-worker" : WORKER,
    "fixture-command",
    settlement === "other device" ? "different-device" : DEVICE,
    {
      workspaceId: settlement === "other workspace" ? "different-workspace" : "w1",
      operation: settlement === "other operation" ? "steer" : "send",
    },
  );
  dispatchManagedCommand(dataDir, result.requestId);
  finishManagedCommand(dataDir, result.requestId, {
    accepted: true,
    controlOutcome: "accepted",
  });
  if (settlement === "restart") service(lanes, dataDir, "boot-2");
  await observed;
  expect(dispatchRow(dataDir, result.requestId)).toMatchObject({
    status: "unknown",
  });
  expect(changed.mock.calls).toEqual([]);
});

it("keeps the confirmed start when the queued Dispatch Card's initial receipt arrives late", async () => {
  const dataDir = directory();
  const issued = Promise.withResolvers<string>();
  const native = Promise.withResolvers<unknown>();
  const { lanes, lives } = host({
    control: (request) => {
      issued.resolve(String(request.requestId));
      return native.promise;
    },
  });
  const orchestration = service(lanes, dataDir);
  await assignWorker(orchestration);
  lives.set(WORKER, { status: "running", revision: 3, runtimeBootId: "boot", turnId: "busy" });
  const result = orchestration.call(LEAD, "worker_send", {
    worker: "worker-1",
    text: "Synthetic task",
  });
  const id = await issued.promise;
  expect(dispatchRow(dataDir, id)).toMatchObject({ status: "unknown" });
  orchestration.workerTaskStarted(WORKER, id, "actual-worker-turn");
  native.resolve({ accepted: true, controlOutcome: "accepted" });

  expect(parse(await result)).toMatchObject({ accepted: true });
  expect(dispatchRow(dataDir, id)).toMatchObject({ status: "sent" });
  await orchestration.sessionGone(LEAD);
  expect(dispatchRow(dataDir, id)).toBeUndefined();
});

it.each(["withdraw", "resume then withdraw", "withdraw before admission"])(
  "settles only the original Codex owner wait in the Lead's Dispatch Card (%s)",
  async (action) => {
    const dataDir = directory();
    const changed = vi.fn();
    const deliver = vi.fn();
    const waiting = new CodexOwnerWait({
      dataDir,
      bootId: "boot",
      canDeliver: () => "ready",
      changed: () => undefined,
      deliver,
      report: () => undefined,
    });
    cleanups.push(() => waiting.stop());
    const { lanes, lives } = host({
      dispatchHistoryChanged: changed,
      deferCodexSend: async (request, worker, _handoff, options) => {
        const existing = waiting.read(WORKER);
        if (existing) {
          expect(
            waiting.matchesPausedSend(existing, request as OwnerWaitEntry["request"], worker),
          ).toBe(true);
          expect(waiting.resume(existing)).toBe(true);
          return {
            accepted: true,
            status: "waiting-for-owner",
            requestId: request.requestId,
          };
        }
        options?.beforeNewSend?.();
        return waiting.accept(
          {
            request: request as OwnerWaitEntry["request"],
            nativeId: randomUUID(),
            workspaceId: "w1",
            home: dataDir,
            lock: path.join(dataDir, "fixture-writer.lock"),
            acceptedAt: Date.now(),
            restrictNativePolicy: false,
            worker,
          },
          String(request.requestId),
          { operation: "send", workspaceId: "w1" },
        );
      },
    });
    const orchestration = service(lanes, dataDir);
    await assignWorker(orchestration);
    const result = parse(
      await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "Wait" }),
    );
    expect(result).toMatchObject({ accepted: true, status: "waiting-for-owner" });
    expect(dispatchRow(dataDir, result.requestId)).toMatchObject({ status: "queued" });
    let activeRequestId = result.requestId;
    if (action !== "withdraw") {
      waiting.suspendDevice(DEVICE);
      lives.set(WORKER, {
        ...lives.get(WORKER),
        ownerWait: {
          requestId: result.requestId,
          status: "paused",
          source: "worker",
          laneId: orchestration.status(LEAD)!.lanes[0]!.id,
        },
      });
      if (action === "withdraw before admission") {
        const observed = dispatchReceiptObserved(dataDir, result.requestId);
        expect(waiting.cancel(waiting.read(WORKER)!)).toBe(true);
        await observed;
      }
      const resumed = parse(
        await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "Wait" }),
      );
      expect(resumed).toMatchObject({ accepted: true, status: "waiting-for-owner" });
      expect(resumed.requestId).not.toBe(result.requestId);
      if (action === "withdraw before admission") {
        activeRequestId = resumed.requestId;
        expect(dispatchRow(dataDir, resumed.requestId)).toMatchObject({ status: "queued" });
        expect(dispatchRow(dataDir, result.requestId)).toMatchObject({ status: "not-dispatched" });
      } else {
        expect(dispatchRow(dataDir, resumed.requestId)).toBeUndefined();
        expect(dispatchRow(dataDir, result.requestId)).toMatchObject({ status: "queued" });
      }
    }
    changed.mockClear();

    const observed = dispatchReceiptObserved(dataDir, activeRequestId);
    expect(waiting.cancel(waiting.read(WORKER)!)).toBe(true);
    await observed;
    expect(dispatchRow(dataDir, activeRequestId)).toMatchObject({ status: "not-dispatched" });
    expect(changed).toHaveBeenCalledExactlyOnceWith(LEAD);
    expect(deliver).not.toHaveBeenCalled();
  },
);

it("keeps the original worker_send receipt when the Dispatch Card cannot be saved", async () => {
  const dataDir = directory();
  const { lanes, calls } = host();
  const orchestration = service(lanes, dataDir);
  await assignWorker(orchestration);
  const db = openManagedLedger(dataDir)!;
  try {
    db.exec("CREATE TABLE worker_dispatches (unusable INTEGER)");
  } finally {
    db.close();
  }
  expect(
    parse(
      await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "Synthetic task" }),
    ),
  ).toMatchObject({
    accepted: true,
    controlOutcome: "accepted",
  });
  expect(calls).toHaveLength(1);
});

async function closeReportWindow(orchestration: OrchestrationService) {
  const deadline = orchestration.registry.get(LEAD)?.reportDeliveries?.at(-1)?.notBefore;
  expect(typeof deadline).toBe("number");
  await orchestration.catchUp(deadline!);
}

it("persists a fixed Lead report window and its dedupe keys before the first delivery", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const deadline = now + 60_000;
  const root = directory();
  const { lanes } = host({ managed: async () => true });
  const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
  const first = service(lanes, root, "window-before-restart", send);
  await first.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  await first.laneTurnEnded(WORKER, "later-turn", "completed", 2_000, undefined, "Later result");
  now += 5_000;
  await first.laneTurnEnded(
    "codex-branch",
    "earlier-turn",
    "completed",
    1_000,
    undefined,
    "Earlier result",
    now - 6_000,
  );
  const lead = new LeadRegistry(root, "cold-reader").get(LEAD)!;
  expect(lead.reportDeliveries).toMatchObject([{ notBefore: deadline }]);
  const [delivery] = lead.reportDeliveries!;
  expect(first.registry.reportedKeys(lead, lead.lanes[0]!, ["later-turn"])).toEqual(
    new Set(["later-turn"]),
  );
  expect(
    lead.records.filter(({ kind }) => kind === "report").map(({ requestId }) => requestId),
  ).toEqual([delivery!.reportId, delivery!.reportId]);
  expect(send).not.toHaveBeenCalled();

  // Reopen the persisted state without first draining the originating instance.
  const after = service(lanes, root, "window-after-restart", send);
  await after.laneTurnEnded(WORKER, "later-turn", "completed", 2_000, undefined, "Replay");
  now = deadline - 1;
  await after.catchUp();
  expect(send).not.toHaveBeenCalled();
  now = deadline;
  await after.catchUp();
  expect(send).toHaveBeenCalledOnce();
  const [, , text, , reportId] = send.mock.calls[0]!;
  expect(reportId).toBe(delivery!.reportId);
  expect(text).toMatch(/Earlier result[\s\S]*Later result/);
  expect(text).not.toContain("Replay");
  await after.catchUp();
  expect(send).toHaveBeenCalledOnce();
});

it("keeps the batching deadline when a report is sealed for an unreachable Lead", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const root = directory();
  const { lanes } = host({ managed: async () => true });
  let reachable = true;
  const deliver = vi.fn<OrchestrationService["sendReport"]>().mockImplementation(() => {
    throw new LeadReportNotDispatched("session-unavailable");
  });
  const hostService = service(lanes, root, "report-timeout", deliver, () => reachable);
  await hostService.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  await hostService.laneTurnEnded(WORKER, "first", "completed", 1_000, undefined, "Private report");
  const deadline = now + 60_000;
  reachable = false;
  expect(hostService.notificationReportWait(LEAD)).toEqual({ count: 1, since: deadline });
  now = deadline;
  await hostService.catchUp();
  expect(deliver).toHaveBeenCalledOnce();
  expect(hostService.registry.get(LEAD)?.reportDeliveries?.[0]).toMatchObject({
    batchDeadline: deadline,
  });
  expect(hostService.notificationReportWait(LEAD)).toEqual({ count: 1, since: deadline });
  expect(hostService.notificationReportWait(LEAD, ["other-workspace"])).toBeUndefined();
  hostService.pause(LEAD, "user-paused");
  expect(hostService.notificationReportWait(LEAD)).toBeUndefined();
});

const occupiedReport = (sourceLaneId: string, ready: number): ReportDelivery => ({
  reportId: "outside-writer-report",
  text: "Worker result",
  occurredAt: ready - 60_000,
  batchDeadline: ready,
  sourceLaneIds: [sourceLaneId],
  failure: { phase: "route", code: "session-open-elsewhere" },
});

it("counts occupied Lead reports from their eligibility and keeps the marker out of the overview", async () => {
  const { lanes } = host({ managed: async () => true });
  const subject = service(lanes);
  await subject.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  const [visible, hidden] = subject.registry.get(LEAD)!.lanes;
  const ready = Date.now() - 5_000;
  seedLeadFixture(subject.registry, LEAD, (lead) => {
    lead.reportDeliveries = [
      occupiedReport(visible!.id, ready),
      { ...occupiedReport(hidden!.id, ready - 300_000), reportId: "hidden" },
    ];
  });

  expect(subject.notificationReportWait(LEAD, ["w1"])).toEqual({
    count: 1,
    since: ready,
    openElsewhere: true,
  });
  const { reportWait } = (await subject.overview(LEAD, "w1", ["w1"]))!;
  expect(reportWait).toEqual({ count: 1, since: ready });
  const contract = REMOTE_PROJECT_AGENT_OVERVIEW_CONTRACT.reportWait.value;
  expect(contract.additionalProperties).toBe(false);
  expect(Object.keys(reportWait as object).sort()).toEqual([...contract.required].sort());
});

it("projects catalog totals from visible assignments and fully attributed batches", async () => {
  const { lanes } = host({ managed: async () => true });
  const subject = service(lanes);
  await subject.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  const [visible, hidden] = subject.registry.get(LEAD)!.lanes;
  const ready = Date.now() - 5_000;
  seedLeadFixture(subject.registry, LEAD, (lead) => {
    lead.reportDeliveries = [
      occupiedReport(visible!.id, ready),
      { ...occupiedReport(hidden!.id, ready - 100_000), reportId: "restricted" },
      {
        ...occupiedReport(visible!.id, ready - 200_000),
        reportId: "mixed",
        sourceLaneIds: [visible!.id, hidden!.id],
      },
      {
        ...occupiedReport(visible!.id, ready - 300_000),
        reportId: "partially-attributed",
        parts: [{ text: "legacy" }, { text: "known", sourceLaneIds: [visible!.id] }],
      },
    ];
  });
  const workspaces = [
    { id: "w1", name: "Visible", path: "/fixtures/visible" },
    { id: "w2", name: "Other", path: "/fixtures/other" },
  ];
  const rows = [
    { id: "lead-canonical", indexedSessionId: LEAD, agent: "claude-code", workspace_id: "w1" },
    { id: "worker-canonical", indexedSessionIds: [WORKER], agent: "codex", workspace_id: "w1" },
    { id: "codex-branch", agent: "codex", workspace_id: "w2" },
  ];
  const catalog = { workspaces, ...projectCatalogRoles(rows, subject) };
  const workspacesVisible = new Set(["w1"]);
  const role = {
    role: "lead",
    workers: 1,
    reports: 1,
    reportWait: {
      count: 1,
      since: ready,
      openElsewhere: true,
    },
  };
  expect(await subject.overview(LEAD, "w1", ["w1"])).toMatchObject({
    workers: [{ sessionId: WORKER }],
    pendingReports: role.reports,
    reportWait: { count: 1, since: ready },
  });
  const remote = projectCatalog(catalog, { workspaces: workspacesVisible }, workspaces);
  expect(remote.sessions).toMatchObject([
    { id: "lead-canonical", orchestration: role },
    { id: "worker-canonical", orchestration: { role: "worker", leadId: LEAD } },
  ]);
  expect(Object.getOwnPropertySymbols(remote)).toEqual([]);

  const read = new SessionCatalogRead(() => ({ boot: "fixture", registry: 1, attribution: 1 }));
  const options = { assignmentScopeCheck: false };
  const fetch = async () => catalog;
  const local = await read.readProjection(fetch, options, (rows) => rows);
  expect(local).toMatchObject({
    sessions: [
      { orchestration: { workers: 2, reports: 4 } },
      { id: "worker-canonical" },
      { id: "codex-branch" },
    ],
  });
  expect(Object.getOwnPropertySymbols(local)).toEqual([]);
  const proven = await read.readProjection(
    fetch,
    { ...options, catalogProof: true },
    (rows) => rows,
  );
  const wire = JSON.parse(JSON.stringify(proven));
  expect(wire.leadSummaries).toHaveLength(1);
  expect(JSON.stringify(wire.leadSummaries)).not.toContain("legacy");

  for (const blockedRows of [
    [...rows, { id: "hidden-owner", indexedSessionId: WORKER, agent: "codex", workspace_id: "w2" }],
    [...rows, { id: WORKER, agent: "codex", workspace_id: "w2" }],
  ]) {
    const full = { workspaces, ...projectCatalogRoles(blockedRows, subject) };
    expect(full.sessions[1]).not.toHaveProperty("orchestration");
    const scoped = projectCatalog(full, { workspaces: workspacesVisible }, workspaces);
    expect(scoped.sessions[0]?.orchestration).toMatchObject({
      role: "lead",
      workers: 0,
      reports: 0,
    });
    expect(scoped.sessions[0]?.orchestration).not.toHaveProperty("reportWait");
  }
  const prefiltered = projectCatalogRoles(rows.slice(0, 2), subject, new Map());
  expect(prefiltered.sessions).toEqual(rows.slice(0, 2));
});

it("keeps deletion protected for both catalog claims to a Worker alias without attributing either", async () => {
  const { lanes } = host({ managed: async () => true });
  const subject = service(lanes);
  await assignWorker(subject);
  const workspaces = [{ id: "w1", name: "Fixture", path: "/fixtures/workspace" }];
  const rows = [
    { id: LEAD, agent: "claude-code", workspace_id: "w1" },
    { id: "worker-first", indexedSessionId: WORKER, agent: "codex", workspace_id: "w1" },
    { id: "worker-second", indexedSessionIds: [WORKER], agent: "codex", workspace_id: "w1" },
    { id: "unassigned", indexedSessionId: "other-indexed", agent: "codex", workspace_id: "w1" },
  ];
  const catalog = { workspaces, ...projectCatalogRoles(rows, subject) };
  const scoped = projectCatalog(catalog, { workspaces: new Set(["w1"]) }, workspaces);
  expect(scoped.sessions[0]?.orchestration).toMatchObject({ role: "lead", workers: 0 });
  for (const [index, id] of ["worker-first", "worker-second"].entries()) {
    expect(catalog.sessions[index + 1]).not.toHaveProperty("orchestration");
    expect(sessionDeleteRequiresManage(catalog, id, "w1")).toBe(true);
    expect(scoped.sessions[index + 1]).not.toHaveProperty("orchestrationDeleteProtected");
  }
  expect(sessionDeleteRequiresManage(catalog, "unassigned", "w1")).toBe(false);
});

it("uses the occupied reports' eligibility for a reachable Lead's occupation notice", async () => {
  const { lanes } = host();
  const subject = service(lanes);
  await assignWorker(subject);
  const lane = subject.registry.get(LEAD)!.lanes[0]!;
  const ready = Date.now();
  seedLeadFixture(subject.registry, LEAD, (lead) => {
    lead.reportDeliveries = [
      {
        ...occupiedReport(lane.id, ready - 660_000),
        reportId: "old-unavailable",
        failure: { phase: "route", code: "session-unavailable" },
      },
      { ...occupiedReport(lane.id, ready + 1000), reportId: "later-occupied" },
      occupiedReport(lane.id, ready),
    ];
  });

  expect(subject.notificationReportWait(LEAD)).toEqual({
    count: 2,
    since: ready,
    openElsewhere: true,
  });
  expect((await subject.overview(LEAD))?.reportWait).toEqual({ count: 2, since: ready });
});

it.each(["unreachable", "manual quota"] as const)(
  "gives an occupied Lead's %s notice priority over the open-elsewhere copy",
  async (reason) => {
    const { lanes } = host();
    const subject = service(lanes);
    await assignWorker(subject);
    const lead = subject.registry.get(LEAD)!;
    const ready = Date.now() - 600_000;
    lead.reportDeliveries = [occupiedReport(lead.lanes[0]!.id, ready)];
    const unavailableSince = reason === "unreachable" ? ready + 1000 : undefined;
    if (reason === "manual quota") {
      lead.paused = true;
      lead.reason = "usage-limit";
    }
    const wait = leadReportWait(lead, {
      unavailableSince,
      manualQuota: () => reason === "manual quota",
      terminalWait: () => [],
    });
    expect(wait).toEqual({ count: 1, since: ready });
  },
);

it("reads a persisted unrecognized report failure without dropping the report or sending a reminder", async () => {
  const { lanes } = host();
  const root = directory();
  const subject = service(lanes, root);
  await assignWorker(subject);
  const ready = Date.now() - 700_000;
  seedLeadFixture(subject.registry, LEAD, (lead) => {
    lead.reportDeliveries = [
      {
        ...occupiedReport(lead.lanes[0]!.id, ready),
        retryAt: ready + 1_000_000,
        failure: {
          phase: "route",
          code: "newer-report-failure" as NonNullable<ReportDelivery["failure"]>["code"],
        },
      },
    ];
  });
  await subject.close();

  const reopened = service(lanes, root, "reopened-unknown-report");
  expect(reopened.registry.get(LEAD)?.reportDeliveries).toMatchObject([
    {
      reportId: "outside-writer-report",
      text: "Worker result",
      failure: { code: "newer-report-failure" },
    },
  ]);
  expect(reopened.notificationReportWait(LEAD)).toBeUndefined();
});

it("counts an old terminal queue only from the observed outage and starts a new clock after restart", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const root = realpathSync(directory());
  const binding = randomUUID();
  const id = randomUUID();
  const another = randomUUID();
  const source = randomUUID();
  const { lanes } = host({
    managed: async () => true,
    queuedReportTiming: (_lead, pending) =>
      pendingTerminalReportTiming(new ClaudeBridgeReportStore(root).queue(binding), pending),
  });
  let reachable = true;
  const hostService = service(
    lanes,
    root,
    "terminal-timeout",
    () => false,
    () => reachable,
  );
  await hostService.assignWorkers({ ...OWNER, workers: [WORKER] });
  const store = new ClaudeBridgeReportStore(root);
  store.push(binding, "Private first", id, undefined, {
    count: 2,
    since: 1000,
    sourceLaneIds: [source],
  });
  store.saveQueue(
    binding,
    store.queue(binding).map((item) => ({ ...item, offered: true })),
  );
  store.push(binding, "Private second", another, undefined, {
    count: 1,
    since: 2000,
    sourceLaneIds: [source],
  });
  seedLeadFixture(hostService.registry, LEAD, (lead) => {
    lead.reportDeliveries = [
      {
        reportId: id,
        text: "Same report still in the ledger",
        occurredAt: 1000,
        sourceLaneIds: [source],
        parts: [{ text: "Part one" }, { text: "Part two" }],
      },
    ];
  });
  expect(hostService.notificationReportWait(LEAD)).toBeUndefined();
  reachable = false;
  const blockedAt = now;
  expect(hostService.notificationReportWait(LEAD)).toEqual({ count: 3, since: blockedAt });
  expect(hostService.notificationReportWait(LEAD, ["w1"])).toBeUndefined();
  now += 10 * 60_000;
  expect(hostService.notificationReportWait(LEAD)).toEqual({ count: 3, since: blockedAt });
  reachable = true;
  expect(hostService.notificationReportWait(LEAD)).toBeUndefined();
  now++;
  reachable = false;
  expect(hostService.notificationReportWait(LEAD)).toEqual({ count: 3, since: now });
  await hostService.close();
  now += 10 * 60_000;
  const reopened = service(lanes, root, "terminal-timeout-restart", undefined, () => false);
  expect(reopened.notificationReportWait(LEAD)).toEqual({ count: 3, since: now });
  store.acknowledge(binding, store.queue(binding));
  seedLeadFixture(reopened.registry, LEAD, (lead) => {
    lead.reportDeliveries = [];
  });
  expect(reopened.notificationReportWait(LEAD)).toBeUndefined();
});

it("projects terminal wait timing only for a fully attributed batch", async () => {
  const { lanes } = host();
  const subject = service(lanes);
  await assignWorker(subject);
  const lead = subject.registry.get(LEAD)!;
  const lane = lead.lanes[0]!.id;
  const root = realpathSync(directory());
  const store = new ClaudeBridgeReportStore(root);
  const visible = new Set([lane]);
  const known = { text: "Known fragment", sourceLaneIds: [lane] };
  const enqueue = (binding: string, batch: ReportDelivery) => {
    const [, , text, , id, timing] = leadReportDeliveryArgs(LEAD, DEVICE, batch, () => true);
    store.push(binding, text, id, undefined, timing);
  };
  const batch = (since: number, parts: ReportDelivery["parts"]) => ({
    reportId: randomUUID(),
    text: "Fixture batch",
    occurredAt: since,
    sourceLaneIds: [lane],
    parts,
  });
  const mixed = randomUUID();
  const proven = randomUUID();
  enqueue(mixed, batch(1000, [known, { text: "Unattributed fragment" }]));
  enqueue(proven, { ...batch(3000, [known, known]), sourceLaneIds: undefined });
  const readWait = (bindingId: string, reader = store, scope = visible) =>
    leadReportWait(
      lead,
      {
        unavailableSince: 0,
        manualQuota: () => false,
        terminalWait: () => pendingTerminalReportTiming(reader.queue(bindingId), new Set()),
      },
      scope,
    );
  expect.soft(readWait(mixed)).toBeUndefined();
  expect.soft(readWait(proven)).toEqual({ count: 2, since: 3000 });
  expect.soft(readWait(proven, new ClaudeBridgeReportStore(root))).toBeUndefined();
});

it.each(["before", "after"] as const)(
  "invalidates terminal timing attribution when an untimed batch is merged %s it",
  async (order) => {
    const { lanes } = host();
    const subject = service(lanes);
    await assignWorker(subject);
    const lead = subject.registry.get(LEAD)!;
    const lane = lead.lanes[0]!.id;
    const store = new ClaudeBridgeReportStore(realpathSync(directory()));
    const binding = randomUUID();
    const attributed = () =>
      store.push(binding, "Attributed", randomUUID(), undefined, {
        count: 1,
        since: 2000,
        sourceLaneIds: [lane],
      });
    const untimed = () => store.push(binding, "Unknown", randomUUID());
    if (order === "before") {
      untimed();
      attributed();
    } else {
      attributed();
      untimed();
    }
    expect(store.queue(binding)).toHaveLength(1);
    const availability = {
      unavailableSince: 0,
      manualQuota: () => false,
      terminalWait: () => pendingTerminalReportTiming(store.queue(binding), new Set()),
    };
    expect(leadReportWait(lead, availability)).toEqual({ count: 1, since: 2000 });
    expect(leadReportWait(lead, availability, new Set([lane]))).toBeUndefined();
  },
);

it("excludes mixed and unattributed held batches from scoped quota wait timing", async () => {
  const { lanes } = host({ managed: async () => true });
  const subject = service(lanes);
  await subject.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  const lead = subject.registry.get(LEAD)!;
  const [visible, hidden] = lead.lanes;
  const part = (since: number, laneId?: string) => ({
    text: "Fixture fragment",
    occurredAt: since,
    sourceLaneIds: laneId ? [laneId] : undefined,
  });
  lead.paused = true;
  lead.reason = "usage-limit";
  lead.pendingReportParts = [
    [part(1000, visible!.id), part(2000, hidden!.id)],
    [part(3000, visible!.id), part(4000)],
    [part(5000, visible!.id), part(6000, visible!.id)],
  ];
  const availability = {
    unavailableSince: undefined,
    manualQuota: () => true,
    terminalWait: () => [],
  };
  expect(leadReportWait(lead, availability)).toEqual({ count: 6, since: 1000 });
  expect(leadReportWait(lead, availability, new Set([visible!.id]))).toEqual({
    count: 2,
    since: 5000,
  });
});

it("does not count terminal reports still in the host ledger by ID or merged member", () => {
  const pending = new Set(["direct", "member"]);
  const timing = { count: 1, since: 2_000 };
  expect(
    pendingTerminalReportTiming(
      [
        { id: "direct", text: "Direct overlap", timing },
        { id: "composite", mergedIds: ["member"], text: "Merged overlap", timing },
        { id: "terminal-only", text: "Terminal only", timing },
      ],
      pending,
    ),
  ).toEqual([timing]);
});

it("counts definitive route failures for a reachable Lead within verified workspace scope", async () => {
  let enabled = true;
  let moved = false;
  let reachable = true;
  const { lanes } = host({ providerEnabled: () => enabled });
  const session = lanes.session;
  lanes.session = (id) => {
    const row = session(id);
    return moved && row && id === WORKER ? { ...row, workspaceId: "w9" } : row;
  };
  const owner = service(lanes, directory(), "report-scope", undefined, () => reachable);
  await owner.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  const [local, away] = owner.status(LEAD)!.lanes;
  const failure = { phase: "route", code: "session-unavailable" } as const;
  const report = (sourceLaneIds: string[], since: number) => ({
    reportId: randomUUID(),
    text: "Fixture report",
    sourceLaneIds,
    occurredAt: since,
    failure,
  });
  seedLeadFixture(owner.registry, LEAD, (lead) => {
    lead.reportDeliveries = [
      report([local!.id], 1000),
      report([local!.id, away!.id], 500),
      {
        ...report([local!.id], 700),
        failure: { phase: "availability", code: "usage-limit", resumeWhen: "user" },
      },
      {
        ...report([local!.id], 100),
        failure: { phase: "confirmation", code: "legacy-outcome-unknown" },
      },
      { ...report([local!.id], 10), failure: undefined },
    ];
  });
  expect(owner.notificationReportWait(LEAD)).toEqual({ count: 3, since: 500 });
  expect(owner.notificationReportWait(LEAD, ["w1", "w2"])).toEqual({ count: 3, since: 500 });
  expect(owner.notificationReportWait(LEAD, ["w1"])).toEqual({ count: 2, since: 700 });
  expect(owner.notificationReportWait(LEAD, ["w2"])).toBeUndefined();
  reachable = false;
  expect(owner.notificationReportWait(LEAD, ["w1"])).toEqual({ count: 3, since: 700 });
  reachable = true;
  moved = true;
  expect(owner.notificationReportWait(LEAD, ["w1", "w2"])).toBeUndefined();
  moved = false;
  enabled = false;
  expect(owner.notificationReportWait(LEAD, ["w1", "w2"])).toBeUndefined();
});

it.each(["native-reset", "user"] as const)(
  "waits silently for automatic quota recovery and counts a manually blocked backlog (%s)",
  async (resumeWhen) => {
    const { lanes } = host();
    let reachable = true;
    const owner = service(
      lanes,
      directory(),
      "quota-report",
      () => {
        throw new LeadReportUsageLimit("usage-limit", resumeWhen);
      },
      () => reachable,
    );
    await owner.assignWorkers({ ...OWNER, workers: [WORKER] });
    const since = Date.now() - 1000;
    await owner.laneTurnEnded(WORKER, "first", "completed", 20, undefined, "First", since);
    await vi.waitFor(() => expect(owner.status(LEAD)?.reason).toBe("usage-limit"));
    await owner.laneTurnEnded(WORKER, "second", "completed", 20, undefined, "Second", since + 50);
    if (resumeWhen === "user") {
      expect(owner.notificationReportWait(LEAD)).toEqual({ count: 2, since });
      expect(owner.notificationReportWait(LEAD, ["w1"])).toEqual({ count: 2, since });
    } else {
      reachable = false;
      expect(owner.notificationReportWait(LEAD)).toBeUndefined();
    }
  },
);

it("delivers the remaining Worker reports after a Worker leaves an open batch", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { lanes } = host({ managed: async () => true });
  const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
  const subject = service(lanes, directory(), "remove-in-window", send);
  await subject.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  await subject.laneTurnEnded(
    "codex-branch",
    "removed",
    "completed",
    null,
    undefined,
    "Removed result",
  );
  const original = subject.registry.get(LEAD)!.reportDeliveries![0]!;
  now += 1_000;
  const keptAt = now;
  await subject.laneTurnEnded(WORKER, "kept", "completed", null, undefined, "Kept result");
  expect(subject.registry.get(LEAD)?.reportDeliveries).toMatchObject([
    {
      reportId: original.reportId,
      parts: [{ occurredAt: original.occurredAt }, { occurredAt: keptAt }],
    },
  ]);
  subject.removeWorker(LEAD, "codex-branch");
  const keptLane = subject.registry.get(LEAD)!.lanes[0]!.id;
  expect(subject.registry.get(LEAD)?.reportDeliveries).toMatchObject([
    {
      reportId: original.reportId,
      notBefore: original.notBefore,
      occurredAt: keptAt,
      sourceLaneIds: [keptLane],
      parts: [{ sourceLaneIds: [keptLane] }],
    },
  ]);
  now = original.notBefore! - 1;
  await subject.catchUp(now);
  expect(send).not.toHaveBeenCalled();
  now++;
  await subject.catchUp(now);
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[2]).toContain("Kept result");
  expect(send.mock.calls[0]?.[2]).not.toContain("Removed result");
  expect(send.mock.calls[0]?.[4]).toBe(original.reportId);
  expect(subject.registry.get(LEAD)?.reportDeliveries).toEqual([]);
});

it("delivers the remaining Worker reports after deletion empties an open batch", async () => {
  const { lanes } = host({ managed: async () => true });
  const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
  const subject = service(lanes, directory(), "delete-in-window", send);
  await subject.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  await subject.laneTurnEnded(
    "codex-branch",
    "removed",
    "completed",
    null,
    undefined,
    "Removed result",
  );
  const removedReport = subject.registry.get(LEAD)?.reportDeliveries?.[0];
  expect(removedReport).toBeDefined();
  await subject.sessionGone("codex-branch");
  expect(subject.registry.get(LEAD)?.reportDeliveries).toEqual([]);
  expect(
    subject.registry
      .get(LEAD)
      ?.records.filter(
        ({ requestId, kind }) =>
          requestId === removedReport!.reportId && kind === "report-delivery",
      ),
  ).toMatchObject([
    {
      kind: "report-delivery",
      outcome: "not-dispatched",
      reportFailure: { phase: "route", code: "report-authorization-changed" },
    },
  ]);
  await subject.laneTurnEnded(WORKER, "kept", "completed", null, undefined, "Kept result");
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[2]).toContain("Kept result");
  expect(send.mock.calls[0]?.[2]).not.toContain("Removed result");
  expect(subject.registry.get(LEAD)?.reportDeliveries).toEqual([]);
});

it("prunes departed lanes from held reports before delivery", async () => {
  const { lanes } = host({ managed: async () => true });
  const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
  const subject = service(lanes, directory(), "held-departure", send);
  await subject.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  subject.pause(LEAD, "user-paused");
  await subject.laneTurnEnded(
    "codex-branch",
    "removed",
    "completed",
    null,
    undefined,
    "Removed result",
  );
  await subject.laneTurnEnded(WORKER, "kept", "completed", null, undefined, "Kept result");
  subject.removeWorker(LEAD, "codex-branch");
  expect(send).not.toHaveBeenCalled();
  subject.resume(LEAD, DEVICE);
  await subject.catchUp();
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[2]).toContain("Kept result");
  expect(send.mock.calls[0]?.[2]).not.toContain("Removed result");
  expect(subject.registry.get(LEAD)?.reportDeliveries).toEqual([]);
});

it.each(["removal", "delivery", "both-departed"] as const)(
  "retains an opaque report and notifies the Lead without delivering its body (%s)",
  async (pruneAt) => {
    const root = directory();
    const { lanes } = host({ managed: async () => true });
    const attempted: ReportDelivery[] = [];
    const send = vi.fn<OrchestrationService["sendReport"]>((_, __, ___, ____, id) => {
      const delivery = subject.registry
        .get(LEAD)
        ?.reportDeliveries?.find((entry) => entry.reportId === id);
      if (delivery) attempted.push(delivery);
      return false;
    });
    const subject = service(lanes, root, "before-archive", send);
    await subject.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
    subject.pause(LEAD, "user-paused");
    const [kept, departed] = subject.registry.get(LEAD)!.lanes;
    const report = {
      reportId: "opaque-batch",
      text: "Kept Worker result\n\nDeparted Worker result",
      sourceLaneIds: [kept!.id, departed!.id],
    };
    const nextPart = { text: "Separate authorized report", sourceLaneIds: [kept!.id] };
    const next = { ...nextPart, reportId: "next-report", parts: [nextPart] };
    if (pruneAt === "delivery") subject.removeWorker(LEAD, "codex-branch");
    seedLeadFixture(subject.registry, LEAD, (lead) => {
      lead.reportDeliveries = [report, next];
    });
    if (pruneAt !== "delivery") subject.removeWorker(LEAD, "codex-branch");
    if (pruneAt === "both-departed") subject.removeWorker(LEAD, WORKER);

    expect(send).not.toHaveBeenCalled();
    subject.resume(LEAD, DEVICE);
    await subject.catchUp();
    await subject.close();
    const after = service(lanes, root, "after-archive", send);
    await after.catchUp();
    const lead = after.registry.get(LEAD)!;
    expect(lead.reportDeliveries).toEqual([]);
    expect(lead.legacyUnconfirmedReports).toEqual([report.text]);
    expect(lead.records.filter(({ requestId }) => requestId === report.reportId)).toMatchObject([
      {
        kind: "report-delivery",
        outcome: "retained",
        reportFailure: { phase: "route", code: "report-authorization-changed" },
      },
    ]);
    const [notice, ...remaining] = send.mock.calls.map(([, , body, , id]) => ({ body, id }));
    expect(notice?.id).toBeTruthy();
    expect(notice?.id).not.toBe(report.reportId);
    expect(notice?.body).toContain("1 legacy report was withheld");
    expect(notice?.body).not.toContain("Worker result");
    expect(notice?.body).toContain(`Ask ${kept!.name} to report again if needed.`);
    expect(notice?.body).not.toContain(departed!.name);
    expect(remaining).toEqual(
      pruneAt === "both-departed" ? [] : [{ body: next.text, id: next.reportId }],
    );
    const delivery = attempted.find(({ reportId }) => reportId === notice?.id);
    expect(delivery).toMatchObject({
      attempted: true,
      parts: [{ text: notice!.body, urgent: true }],
    });
    expect(delivery?.sourceLaneIds).toBeUndefined();
    expect(delivery?.parts?.[0]?.sourceLaneIds).toBeUndefined();
    expect(delivery?.parts?.[0]?.meta).toBeUndefined();
  },
);

async function queueWithheldNotice(subject: OrchestrationService, occurredAt = Date.now()) {
  await subject.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  seedLeadFixture(subject.registry, LEAD, (lead) => {
    lead.reportDeliveries = [
      {
        reportId: "withheld-source",
        text: "Private Worker results",
        occurredAt,
        sourceLaneIds: lead.lanes.map(({ id }) => id),
      },
    ];
  });
  subject.removeWorker(LEAD, "codex-branch");
}

it("delivers a withheld report notice after the named Worker changes workspace", async () => {
  const { lanes } = host({ managed: async () => true });
  const session = lanes.session;
  const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
  const subject = service(lanes, directory(), "withheld-workspace", send);
  await queueWithheldNotice(subject);
  lanes.session = (id) => {
    const row = session(id);
    return id === WORKER && row ? { ...row, workspaceId: "w9" } : row;
  };

  await subject.catchUp();
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[2]).toContain("1 legacy report was withheld");
});

it("delivers a withheld report notice separately from Worker reports after quota recovery", async () => {
  const { lanes } = host({ managed: async () => true });
  let limited = true;
  const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
  const subject = new OrchestrationService(
    directory(),
    "withheld-quota",
    lanes,
    (id) => id === LEAD,
    send,
    undefined,
    () => limited,
  );
  cleanups.push(() => subject.close());
  const since = Date.now() - 1000;
  await queueWithheldNotice(subject, since);
  await subject.catchUp();
  const held = subject.registry.get(LEAD)!;
  const notice = held.reportDeliveries?.[0];
  expect(held.reason).toBe("usage-limit");
  expect(notice).toMatchObject({ failure: { code: "usage-limit" } });
  expect(notice?.attempted).toBeFalsy();

  const reply = "Result completed while the Lead was at its quota limit.";
  await subject.laneTurnEnded(WORKER, "quota-turn", "completed", 20, undefined, reply, since + 50);
  expect(subject.registry.get(LEAD)?.pendingReports).toEqual([expect.stringContaining(reply)]);
  expect(send).not.toHaveBeenCalled();

  limited = false;
  await subject.limitEnded(LEAD);
  expect(
    send.mock.calls.map(([, , text, , id, timing]) => ({
      text,
      id,
      sources: timing?.sourceLaneIds,
    })),
  ).toEqual([
    { text: notice!.text, id: notice!.reportId, sources: undefined },
    { text: expect.stringContaining(reply), id: expect.any(String), sources: [held.lanes[0]!.id] },
  ]);
});

it("counts a withheld report notice once locally and omits it from workspace-scoped counts", async () => {
  const { lanes } = host({ managed: async () => true });
  let reachable = true;
  const subject = service(lanes, directory(), "withheld-count", undefined, () => reachable);
  const occurredAt = Date.now();
  await queueWithheldNotice(subject, occurredAt);
  reachable = false;

  const local = subject.notificationReportWait(LEAD);
  const scoped = subject.notificationReportWait(LEAD, ["w1", "w2"]);
  expect({ local: local?.count, scoped }).toEqual({ local: 1, scoped: undefined });
});

it.each(["devin", "antigravity"] as const)(
  "delivers a withheld report notice while the named Worker's provider is disabled (%s)",
  async (agent) => {
    const root = directory();
    const { lanes } = host({ managed: async () => true, antigravityAcpEnabled: true });
    const session = lanes.session;
    lanes.session = (id) => {
      const row = session(id);
      return id === WORKER && row ? { ...row, agent } : row;
    };
    const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const subject = service(lanes, root, "withheld-provider", send);
    await queueWithheldNotice(subject);

    const db = openManagedLedger(root, true)!;
    try {
      beginManagedLedgerWrite(db);
      parkProviderWork(db, agent, (id) => {
        const row = lanes.session(id);
        return row && { agent: row.agent, title: row.title ?? null, workspace_id: row.workspaceId };
      });
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    lanes.providerEnabled = (provider) => provider !== agent;
    lanes.antigravityAcpEnabled = false;

    await subject.catchUp();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[2]).toContain("1 legacy report was withheld");
    expect(subject.registry.get(LEAD)?.providerParkedReports).toBeUndefined();
  },
);

it.each([
  { initial: Array.from({ length: 32 }, (_, i) => "old-" + i), repeat: 5000, drop: 1 },
  { initial: Array.from({ length: 32 }, (_, i) => i + "é".repeat(7999)), repeat: 5700, drop: 2 },
])(
  "bounds the report archive by count and UTF-8 bytes ($drop)",
  async ({ initial, repeat, drop }) => {
    const { lanes } = host({ managed: async () => true });
    const subject = service(lanes, directory(), "report-archive-budget");
    await subject.assignWorkers({ ...OWNER, workers: [WORKER] });
    const newest = "新".repeat(repeat);
    seedLeadFixture(subject.registry, LEAD, (lead) => {
      lead.legacyUnconfirmedReports = initial;
      lead.reportDeliveries = [
        {
          reportId: "archive-budget",
          text: newest,
          sourceLaneIds: [lead.lanes[0]!.id],
        },
      ];
    });
    subject.removeWorker(LEAD, WORKER);
    const retained = subject.registry.get(LEAD)?.legacyUnconfirmedReports ?? [];
    expect(retained).toHaveLength(initial.length + 1 - drop);
    expect(retained[0] === initial[drop]).toBe(true);
    expect(retained.at(-1) === newest).toBe(true);
  },
);

it.each(["all-refused", "earlier-unknown", "refused-then-unknown", "after-restart"] as const)(
  "settles an attempted batch after a source leaves (%s)",
  async (mode) => {
    const root = directory();
    const { lanes } = host({ managed: async () => true });
    const refused = () => {
      throw new LeadReportNotDispatched("session-unavailable");
    };
    const unknown = () => {
      throw new Error("control-outcome-unconfirmed");
    };
    const send = vi
      .fn<OrchestrationService["sendReport"]>()
      .mockReturnValue(false)
      .mockImplementationOnce(mode === "earlier-unknown" ? unknown : refused)
      .mockImplementationOnce(mode === "refused-then-unknown" ? unknown : refused);
    const before = service(lanes, root, "tried-report", send);
    await before.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
    const [kept, departed] = before.registry.get(LEAD)!.lanes;
    const report: ReportDelivery = {
      reportId: randomUUID(),
      text: "Keep this result\n\nDo not send this result",
      parts: [
        { text: "Keep this result", sourceLaneIds: [kept!.id] },
        { text: "Do not send this result", sourceLaneIds: [departed!.id] },
      ],
      sourceLaneIds: [kept!.id, departed!.id],
    };
    const next: ReportDelivery = { reportId: randomUUID(), text: "Next batch" };
    seedLeadFixture(before.registry, LEAD, (lead) => (lead.reportDeliveries = [report]));
    await before.catchUp();
    await vi.waitFor(() =>
      expect(before.registry.get(LEAD)?.reportDeliveries?.[0]?.attempts).toBe(1),
    );
    await before.catchUp(before.registry.get(LEAD)!.reportDeliveries![0]!.retryAt);
    await vi.waitFor(() =>
      expect(before.registry.get(LEAD)?.reportDeliveries?.[0]?.attempts).toBe(2),
    );
    expect(send.mock.calls.map(([, , text, , id]) => [text, id])).toEqual([
      [report.text, report.reportId],
      [report.text, report.reportId],
    ]);

    let active = before;
    if (mode === "after-restart") {
      await before.close();
      active = service(lanes, root, "fresh-boot", send);
    }
    active.removeWorker(LEAD, "codex-branch");
    const retryAt = active.registry.get(LEAD)!.reportDeliveries![0]!.retryAt;
    seedLeadFixture(active.registry, LEAD, (lead) => lead.reportDeliveries!.push(next));
    await active.catchUp(retryAt);
    await vi.waitFor(() => expect(active.registry.get(LEAD)?.reportDeliveries).toEqual([]));
    await active.catchUp();
    const sent = send.mock.calls.slice(2).map(([, , text, , id]) => ({ text, id }));
    const record = active.registry
      .get(LEAD)
      ?.records.filter(({ requestId }) => requestId === report.reportId)
      .at(-1);
    if (mode === "all-refused") {
      expect(sent).toEqual([
        { text: "Keep this result", id: expect.any(String) },
        { text: next.text, id: next.reportId },
      ]);
      expect(sent[0]?.id).not.toBe(report.reportId);
      expect(record).toMatchObject({
        outcome: "not-dispatched",
        reportFailure: { phase: "route", code: "report-authorization-changed" },
      });
      expect(active.registry.get(LEAD)?.legacyUnconfirmedReports).toBeUndefined();
    } else {
      expect(sent).toEqual([{ text: next.text, id: next.reportId }]);
      expect(record).toMatchObject({
        outcome: "retained",
        reportFailure: { phase: "confirmation", code: "control-outcome-unconfirmed" },
      });
      expect(active.registry.get(LEAD)?.legacyUnconfirmedReports).toEqual([report.text]);
    }
  },
);

it.each(
  (["same", "changed body", "changed routing", "duplicate ID"] as const).flatMap((change) =>
    (["accepted", "conflict"] as const).map((outcome) => ({ change, outcome })),
  ),
)(
  "applies $outcome only to the report version whose callback completed ($change)",
  async ({ change, outcome }) => {
    const { lanes } = host({ managed: async () => true });
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<boolean>();
    const send = vi.fn<OrchestrationService["sendReport"]>(async (_session, _device, text) => {
      expect(text).toBe("Original report");
      entered.resolve();
      return finish.promise;
    });
    const subject = service(lanes, directory(), "report-commit", send);
    await subject.assignWorkers({ ...OWNER, workers: [WORKER] });
    const original = { reportId: randomUUID(), text: "Original report" };
    seedLeadFixture(subject.registry, LEAD, (lead) => {
      lead.reportDeliveries = [original];
    });
    await subject.catchUp();
    await entered.promise;
    const before = subject.registry.observeLead(LEAD)!;
    seedLeadFixture(subject.registry, LEAD, (lead) => {
      if (change === "same") return;
      lead.paused = true;
      const item = lead.reportDeliveries![0]!;
      if (change === "changed body") item.text = "Different current report";
      if (change === "changed routing") item.sourceLaneIds = [lead.lanes[0]!.id];
      if (change === "duplicate ID") lead.reportDeliveries!.push({ ...item });
    });
    const current = subject.registry.observeLead(LEAD)!;
    if (outcome === "accepted") finish.resolve(false);
    else finish.reject(new Error("control-outcome-unconfirmed"));
    await subject.close();
    const after = subject.registry.observeLead(LEAD)!;
    expect(send).toHaveBeenCalledOnce();
    if (change === "same" && outcome === "accepted") expect(after.reportDeliveries).toEqual([]);
    else if (change === "same")
      expect(after.reportDeliveries).toMatchObject([
        { ...original, attempts: 1, failure: { code: "control-outcome-unconfirmed" } },
      ]);
    else {
      expect(after.reportDeliveries).toEqual(current.reportDeliveries);
      expect(after.revision).toBe(current.revision);
    }
    expect(after.autoTurns).toBe(
      before.autoTurns + (change === "same" && outcome === "accepted" ? 1 : 0),
    );
  },
);

it.each([false, true])(
  "records a terminal exchange after its participants leave (both: %s)",
  async (both) => {
    const root = directory();
    const { lanes } = host({ managed: async () => true });
    const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const subject = service(lanes, root, "late-terminal-report", send);
    await subject.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
    subject.pause(LEAD, "user-paused");
    const [reviewer, author] = subject
      .status(LEAD)!
      .lanes.map(({ id, sessionId, workspaceId }) => ({ laneId: id, sessionId, workspaceId }));
    const review = createWorkerReview(
      {
        leadId: LEAD,
        workspaceId: "w1",
        reviewer: reviewer!,
        author: author!,
        subject: "Late result",
        text: "Review it.",
      },
      [reviewer!, author!],
      Date.now(),
    );
    const database = openManagedLedger(root, true)!;
    try {
      const ledger = new WorkerReviewLedger(database);
      expect(ledger.create(review)).toBe(true);
      expect(ledger.replace(review, finishWorkerReview(review, "approved", Date.now()))).toBe(true);
    } finally {
      database.close();
    }
    subject.removeWorker(LEAD, WORKER);
    if (both) subject.removeWorker(LEAD, "codex-branch");
    await subject.catchUp();
    const parts = subject.registry.get(LEAD)?.pendingReportParts;
    expect(parts).toHaveLength(1);
    expect(parts?.[0]?.[0]?.sourceLaneIds).toEqual(both ? undefined : [author!.laneId]);
    subject.resume(LEAD, DEVICE);
    await subject.catchUp();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[2]).toContain("approved after 1 round");
  },
);

it("joins an urgent report to the open batch and freezes the attempted payload", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { lanes } = host({ managed: async () => true });
  const inFlight = Promise.withResolvers<boolean>();
  const attempted = Promise.withResolvers<void>();
  const send = vi
    .fn<OrchestrationService["sendReport"]>()
    .mockImplementationOnce(async () => {
      attempted.resolve();
      return await inFlight.promise;
    })
    .mockReturnValue(false);
  const orchestration = service(lanes, directory(), "urgent-window", send);
  await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  await orchestration.laneTurnEnded(
    WORKER,
    "ordinary",
    "completed",
    null,
    undefined,
    "Earlier normal",
  );
  const original = orchestration.registry.get(LEAD)?.reportDeliveries?.[0];
  expect(original).toMatchObject({ notBefore: now + 60_000 });
  now += 2_000;
  await orchestration.laneWaiting("codex-branch", "approval", "awaiting-approval");
  await attempted.promise;
  try {
    expect(send.mock.calls[0]?.[2]).toMatch(/Earlier normal[\s\S]*waiting for the user's approval/);
    const sealed = orchestration.registry.get(LEAD)!.reportDeliveries![0]!;
    expect(sealed).toMatchObject({ attempted: true, reportId: original!.reportId });
    expect(sealed).not.toHaveProperty("notBefore");
    await orchestration.laneTurnEnded(WORKER, "next", "completed", null, undefined, "Next normal");
    expect(orchestration.registry.get(LEAD)?.reportDeliveries).toMatchObject([
      sealed,
      { notBefore: now + 60_000 },
    ]);
    orchestration.removeWorker(LEAD, "codex-branch");
    expect(orchestration.registry.get(LEAD)?.reportDeliveries?.[0]).toEqual(sealed);
    expect(send.mock.calls[0]?.[3]?.()).toBe(false);
    expect(send).toHaveBeenCalledOnce();
  } finally {
    inFlight.resolve(false);
  }
});

it("wakes a reopened Lead at the stored deadline and does not skip its open batch", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  cleanups.push(() => vi.useRealTimers());
  const root = directory();
  const { lanes } = host({ managed: async () => true });
  const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
  const first = service(lanes, root, "before-timer-restart", send);
  await first.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  await first.laneTurnEnded(WORKER, "earlier", "completed", null, undefined, "Earlier output");
  seedLeadFixture(first.registry, LEAD, (lead) => {
    lead.reportDeliveries!.push({ reportId: randomUUID(), text: "Stored later output" });
  });
  await vi.advanceTimersByTimeAsync(25_000);
  await first.close();

  service(lanes, root, "after-timer-restart", send);
  await vi.advanceTimersByTimeAsync(34_999);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(send.mock.calls.map(([, , report]) => report)).toEqual([
    expect.stringContaining("Earlier output"),
    "Stored later output",
  ]);
});

it("does not change the ID or payload of a sealed batch on quota recovery", async () => {
  const { lanes } = host({ managed: async () => true });
  const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
  const orchestration = service(lanes, directory(), "sealed-before-hold", send);
  await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  await orchestration.laneTurnEnded(WORKER, "first", "completed", null, undefined, "Sealed A");
  await orchestration.laneTurnEnded(
    "codex-branch",
    "second",
    "completed",
    null,
    undefined,
    "Sealed B",
  );
  orchestration.pause(LEAD, "usage-limit");
  const batch = orchestration.registry.get(LEAD)!.reportDeliveries![0]!;
  expect(batch).not.toHaveProperty("notBefore");
  expect(batch.text).toMatch(/Sealed A[\s\S]*Sealed B/);
  await orchestration.laneTurnEnded(WORKER, "third", "completed", null, undefined, "Held C");
  await orchestration.laneTurnEnded(
    "codex-branch",
    "fourth",
    "completed",
    null,
    undefined,
    "Held D",
  );
  expect(send).not.toHaveBeenCalled();

  orchestration.resume(LEAD, DEVICE);
  await orchestration.catchUp();
  expect(send.mock.calls.map(([, , text, , id]) => ({ text, id }))).toEqual([
    { text: batch.text, id: batch.reportId },
    {
      text: expect.stringMatching(/Held C[\s\S]*Held D/),
      id: expect.not.stringMatching(batch.reportId),
    },
  ]);
});

it("keeps an explicit pause visible and retains the quota clock across observations", async () => {
  const root = directory();
  const { lanes, lives, calls } = host({ managed: async () => true });
  const orchestration = service(lanes, root);
  await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  const [first, second] = orchestration.status(LEAD)!.lanes;
  const { exchange } = parse(
    await orchestration.call(LEAD, "worker_review", {
      reviewer: first!.name,
      author: second!.name,
      subject: "Paused work",
      text: "Begin work",
    }),
  );
  await orchestration.catchUp();
  const turnId = randomUUID();
  orchestration.workerTaskStarted(WORKER, String(calls[0]?.requestId), turnId);
  orchestration.pause(LEAD);
  lives.set(WORKER, { status: "idle", turnId, usageLimit: { kind: "weekly", resetsAt: null } });
  await orchestration.laneTurnEnded(WORKER, turnId, "failed", null, undefined, null);
  await orchestration.catchUp();
  expect(parse(await orchestration.call(LEAD, "worker_review", { exchange }))).toMatchObject({
    status: "user-paused",
  });
  expect(await orchestration.overview(LEAD)).toMatchObject({
    reviews: [{ exchange, status: "paused" }],
  });
  const database = openManagedLedger(root)!;
  try {
    expect(new WorkerReviewLedger(database).get(LEAD, exchange)).toMatchObject({
      hold: "user-paused",
      quotaHeldAt: expect.any(Number),
    });
  } finally {
    database.close();
  }
  expect(calls).toHaveLength(1);
});

describe("deleted Project Agent cleanup", () => {
  function deletionFixture(shape: "with-outcome" | "omitted-outcome" = "with-outcome") {
    const withoutOutcome = shape === "omitted-outcome";
    const agent = withoutOutcome ? "codex" : "claude-code";
    const queueChanged = vi.fn();
    const base = host({ workerQueueChanged: queueChanged });
    let missing = false;
    const lanes = {
      ...base.lanes,
      session: (id: string) =>
        id === LEAD
          ? missing
            ? null
            : { agent, workspaceId: "w1", title: null }
          : base.lanes.session(id),
    };
    const root = directory();
    const start = (bootId: string) =>
      service(lanes, root, bootId, undefined, (id) => id === LEAD || id === "claude-other");
    const deleted = () => {
      missing = true;
    };
    const rememberDeletion = (
      succeeded: boolean,
      outcome?: "unknown" | "not-dispatched" | null,
    ) => {
      const id = randomUUID();
      claimManagedCommand(root, id, LEAD, "delete-fixture", DEVICE, {
        operation: "delete",
        workspaceId: "w1",
        executionMode: withoutOutcome ? "codex-managed" : "claude-managed",
      });
      dispatchManagedCommand(root, id);
      deleted();
      if (succeeded)
        finishManagedCommand(root, id, {
          requestId: id,
          sessionId: LEAD,
          deleted: true,
          accepted: true,
          completed: true,
          runtimeBootId: "boot-1",
          ...(outcome !== undefined
            ? { controlOutcome: outcome }
            : withoutOutcome
              ? {}
              : { controlOutcome: "accepted" }),
        });
      return id;
    };
    return { root, start, deleted, rememberDeletion, calls: base.calls, queueChanged };
  }

  it("marks todo sources during normal lead release and publishes the change after commit", async () => {
    const f = deletionFixture();
    const subject = f.start("boot-1");
    await assignWorker(subject);
    const leadCreatedAt = subject.registry.get(LEAD)!.createdAt;
    const todo = subject.userTodos.store.write((writes) =>
      writes.create({
        workspaceId: "w1",
        kind: "action",
        title: "Check the build",
        body: "Review the signing log.",
        urgency: "normal",
        origin: { leadSessionId: LEAD, leadCreatedAt },
      }),
    );
    const database = openManagedLedger(f.root)!;
    try {
      database.exec(`CREATE TRIGGER fixture_require_deleted_sources BEFORE DELETE ON orchestration_leads
        WHEN EXISTS (SELECT 1 FROM user_todos WHERE json_extract(record,'$.origin.leadSessionId')=OLD.session_id
          AND json_extract(record,'$.origin.deleted') IS NULL)
        BEGIN SELECT RAISE(ABORT, 'released before marking todo sources'); END`);
      const notifications: unknown[] = [];
      vi.spyOn(subject, "delegationChanged").mockImplementation(() => {
        notifications.push({
          lead: subject.registry.get(LEAD),
          deleted: subject.userTodos.store.get(todo)?.origin.deleted,
        });
      });
      await subject.sessionGone(LEAD);
      expect(notifications).toEqual([{ lead: null, deleted: true }]);
      expect(subject.userTodos.store.get(todo)?.revision).toBe(todo.revision);
    } finally {
      database.close();
    }
  });

  it.each(["success", "failure"])(
    "keeps the original deletion result when backup todo marking fails after %s",
    async (result) => {
      const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
      cleanups.push(() => trace.mockRestore());
      const subject = deletionFixture().start("boot-1");
      const originalError = new Error("original release error");
      if (result === "failure") {
        await assignWorker(subject);
        vi.spyOn(subject, "release").mockRejectedValueOnce(originalError);
      }
      const mark = vi.spyOn(subject.userTodos, "sourceDeleted").mockImplementation(() => {
        throw new Error("private todo failure");
      });
      const finishing = subject.sessionGone(LEAD);
      if (result === "failure") await expect(finishing).rejects.toBe(originalError);
      else await expect(finishing).resolves.toBeUndefined();
      expect(mark).toHaveBeenCalledExactlyOnceWith(LEAD);
      const failures = trace.mock.calls
        .map(([event]) => event)
        .filter((event) => event.kind === "request" && event.stage === "worker-bookkeeping");
      expect(failures).toHaveLength(result === "failure" ? 2 : 1);
      expect(failures.at(-1)).toMatchObject({
        outcome: "failed",
        reason: codes.projectAgentFailed,
      });
      expect(JSON.stringify(failures)).not.toContain("private todo failure");
    },
  );

  it("cleans the deleted lead's old Worker identity only after its generation matches", async () => {
    const f = deletionFixture();
    const subject = f.start("boot-1");
    await assignWorker(subject);
    const previous = subject.registry.get(LEAD)!;
    const lane = previous.lanes[0]!;
    seedLeadFixture(subject.registry, LEAD, (lead) => {
      lead.createdAt = new Date(Date.parse(previous.createdAt) + 1_000).toISOString();
    });

    const database = openManagedLedger(f.root)!;
    try {
      retainReleasedWorkerTasks(database, LEAD, lane.id, WORKER);
      const oldRequest = randomUUID();
      database
        .prepare("INSERT INTO orchestration_released_worker_tasks VALUES (?, ?, NULL, '[]', ?)")
        .run(LEAD, oldRequest, Date.now());
      const workerRequest = randomUUID();
      subject.registry.rememberWorkerTask(LEAD, lane.id, workerRequest);
      const released = database.prepare(
        "SELECT request_id FROM orchestration_released_worker_tasks WHERE session_id=?",
      );
      f.queueChanged.mockClear();

      expect(
        await subject.release(LEAD, {
          expectedCreatedAt: previous.createdAt,
          sessionDeleted: true,
        }),
      ).toBe(false);
      expect(subject.registry.leadOfLane(WORKER)?.lead.sessionId).toBe(LEAD);
      expect(released.all(LEAD)).toEqual([{ request_id: oldRequest }]);
      expect(released.all(WORKER)).toEqual([]);
      expect(f.queueChanged).not.toHaveBeenCalled();

      f.rememberDeletion(true);
      await subject.catchUp();
      expect(subject.registry.get(LEAD)).toBeNull();
      expect(released.all(LEAD)).toEqual([]);
      expect(released.all(WORKER)).toEqual([{ request_id: workerRequest }]);
      expect(f.queueChanged.mock.calls).toEqual([[WORKER]]);
    } finally {
      database.close();
    }
  });

  it("marks todo sources deleted when recovering a native delete before sessionGone", async () => {
    const f = deletionFixture();
    const before = f.start("boot-1");
    await assignWorker(before);
    const createdAt = before.registry.get(LEAD)!.createdAt;
    const [open, archived] = before.userTodos.store.write((writes) => {
      const fields = {
        workspaceId: "w1",
        kind: "action",
        title: "Check the build",
        body: "Review the signing log.",
        urgency: "normal",
      } as const;
      const open = writes.create({
        ...fields,
        origin: { leadSessionId: LEAD, leadCreatedAt: createdAt },
      });
      const archived = writes.create({
        ...fields,
        origin: { leadSessionId: LEAD, leadCreatedAt: "2026-12-01T00:00:00Z" },
      });
      writes.update(archived, archived.revision, { state: "done", closedAt: archived.createdAt });
      writes.create({
        ...fields,
        origin: { leadSessionId: "claude-other", leadCreatedAt: createdAt },
      });
      return [open, archived] as const;
    });
    const database = openManagedLedger(f.root)!;
    try {
      f.rememberDeletion(true);
      await before.close();

      const resumed = f.start("boot-2");
      const marked = database.prepare(
        "SELECT id FROM user_todos WHERE json_extract(record,'$.origin.deleted') ORDER BY number",
      );
      database.exec(`CREATE TRIGGER fixture_fail_lead_removal
        BEFORE DELETE ON orchestration_leads BEGIN
          SELECT RAISE(ABORT, 'fixture release failed');
        END`);
      await resumed.catchUp();
      expect(resumed.registry.get(LEAD)).not.toBeNull();
      expect(marked.all()).toEqual([]);

      database.exec("DROP TRIGGER fixture_fail_lead_removal");
      await resumed.catchUp();
      expect(resumed.registry.get(LEAD)).toBeNull();
      expect(marked.all()).toEqual([{ id: open.id }, { id: archived.id }]);
    } finally {
      database.close();
    }
  });

  it.each(["same boot", "after restart"])(
    "releases a deleted lead after a failed registry write (%s)",
    async (recovery) => {
      const f = deletionFixture();
      const before = f.start("boot-1");
      await assignWorker(before);
      const { id: laneId } = before.registry.get(LEAD)!.lanes[0]!;
      before.registry.rememberWorkerTask(LEAD, laneId, randomUUID());
      const deletion = f.rememberDeletion(true);

      const database = openManagedLedger(f.root)!;
      try {
        database
          .prepare("INSERT INTO orchestration_report_keys VALUES(?,?,'fixture-completion')")
          .run(LEAD, laneId);
        database
          .prepare("INSERT INTO orchestration_worker_turn_aliases VALUES(?,?,'bridge-turn','turn')")
          .run(LEAD, laneId);
        database.exec(`CREATE TRIGGER fixture_fail_lead_removal
          BEFORE DELETE ON orchestration_leads BEGIN
            SELECT RAISE(ABORT, 'fixture release failed');
          END;`);
        await before.sessionGone(LEAD).catch(() => undefined);
        expect(before.registry.leadOfLane(WORKER)?.lead.sessionId).toBe(LEAD);
        await expect(
          before.assignWorkers({ ...OWNER, sessionId: "claude-other", workers: [WORKER] }),
        ).rejects.toThrow(codes.sessionIsAWorker);
        database.exec("DROP TRIGGER fixture_fail_lead_removal");

        const resumed = recovery === "same boot" ? before : f.start("boot-2");
        if (resumed !== before) await before.close();
        await resumed.catchUp();
        expect(resumed.registry.get(LEAD)).toBeNull();
        expect(resumed.registry.leadOfLane(WORKER)).toBeNull();
        for (const table of [
          "orchestration_worker_tasks",
          "orchestration_worker_turn_aliases",
          "orchestration_report_keys",
        ])
          expect(
            database.prepare(`SELECT 1 FROM ${table} WHERE lead_id=?`).get(LEAD),
          ).toBeUndefined();
        expect(
          database
            .prepare(
              "SELECT json_extract(result,'$.deleted') AS deleted FROM managed_commands WHERE request_id=?",
            )
            .get(deletion),
        ).toEqual({ deleted: 1 });
        expect(f.calls).toEqual([]);
        await resumed.assignWorkers({ ...OWNER, sessionId: "claude-other", workers: [WORKER] });
        expect(resumed.registry.leadOfLane(WORKER)?.lead.sessionId).toBe("claude-other");
      } finally {
        database.close();
      }
    },
  );

  it("releases a deleted Codex lead using its original success receipt", async () => {
    const f = deletionFixture("omitted-outcome");
    const before = f.start("boot-1");
    await assignWorker(before);
    const requestId = f.rememberDeletion(true);
    await before.close();

    const resumed = f.start("boot-2");
    await resumed.catchUp();
    expect(resumed.registry.get(LEAD)).toBeNull();
    expect(resumed.registry.leadOfLane(WORKER)).toBeNull();
    expect(readControlReceipt(f.root, { requestId, deviceId: DEVICE })).toMatchObject({
      status: "accepted",
      ack: { accepted: true, completed: true, deleted: true },
    });
  });

  it.each(["unknown", "not-dispatched", null] as const)(
    "keeps a deleted lead when explicit outcome contradicts success flags (%s)",
    async (outcome) => {
      const f = deletionFixture("omitted-outcome");
      const orchestration = f.start("boot-1");
      await assignWorker(orchestration);
      f.rememberDeletion(true, outcome);
      await orchestration.catchUp();
      expect(orchestration.registry.leadOfLane(WORKER)?.lead.sessionId).toBe(LEAD);
    },
  );

  it.each(["no receipt", "unconfirmed delete", "old receipt", "different lead generation"])(
    "keeps a missing lead without proof that its generation was deleted (%s)",
    async (reason) => {
      const f = deletionFixture();
      const orchestration = f.start("boot-1");
      await assignWorker(orchestration);
      if (reason === "no receipt") f.deleted();
      else {
        const id = f.rememberDeletion(reason !== "unconfirmed delete");
        if (reason === "old receipt") {
          const database = openManagedLedger(f.root)!;
          try {
            database
              .prepare(
                "UPDATE managed_commands SET evidence=json_remove(evidence,'$.projectAgentLeadCreatedAt') WHERE request_id=?",
              )
              .run(id);
          } finally {
            database.close();
          }
        }
      }
      if (reason === "different lead generation")
        seedLeadFixture(orchestration.registry, LEAD, (lead) => {
          lead.createdAt = "2026-12-02T00:00:00Z";
        });
      await orchestration.catchUp();
      expect(orchestration.registry.leadOfLane(WORKER)?.lead.sessionId).toBe(LEAD);
    },
  );
});

it.each(["missing", "legacy", "codex-managed", "devin-print", "antigravity-acp"] as const)(
  "releases a Worker after restart without replaying the original review (%s)",
  async (receipt) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(() => vi.useRealTimers());
    const now = Date.now();
    const root = directory();
    const { lanes, calls } = host({ managed: async () => true });
    const before = service(lanes, root, "before-restart");
    await before.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
    const [reviewer, author] = before.status(LEAD)!.lanes.map((lane) => ({
      laneId: lane.id,
      sessionId: lane.sessionId,
      workspaceId: lane.workspaceId,
    }));
    await before.close();

    const request = { leadId: LEAD, workspaceId: "w1", reviewer: reviewer!, author: author! };
    const members = [reviewer!, author!];
    const first = createWorkerReview(
      { ...request, subject: "Interrupted review", text: "Do not replay this." },
      members,
      now,
      "x-00000001",
    );
    const second = createWorkerReview(
      { ...request, subject: "Next review", text: "Review this next." },
      members,
      now + 1,
      "x-00000002",
    );
    const requestId = first.delivery.requestId;
    const database = openManagedLedger(root, true)!;
    try {
      const ledger = new WorkerReviewLedger(database);
      expect(
        ledger.create({
          ...first,
          delivery: {
            ...first.delivery,
            status: "dispatching",
            deviceId: DEVICE,
            ...(receipt !== "legacy" && { dispatchedAt: now }),
          },
        }),
      ).toBe(true);
      expect(ledger.create(second)).toBe(true);
    } finally {
      database.close();
    }
    if (receipt !== "missing" && receipt !== "legacy") {
      claimManagedCommand(root, requestId, WORKER, "fixture", DEVICE, {
        operation: receipt === "antigravity-acp" ? "queue-add" : "send",
        executionMode: receipt,
        workspaceId: "w1",
        runtimeBootId: "before-restart",
      });
    }
    const originalReceipt = readControlReceipt(root, { requestId, deviceId: DEVICE });
    expect(originalReceipt).toMatchObject(
      receipt === "missing" || receipt === "legacy"
        ? { found: false }
        : { found: true, status: "unknown", ack: null },
    );

    const delivered = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const after = service(lanes, root, "after-restart", delivered);
    const firstStatus = async () =>
      parse(await after.call(LEAD, "worker_review", { exchange: first.exchange }));
    if (receipt !== "legacy") {
      vi.setSystemTime(now + REVIEW_STALL_MS - 1);
      await after.catchUp();
      expect((await firstStatus()).outcome).toBeUndefined();
      expect(calls).toEqual([]);
      expect(delivered).not.toHaveBeenCalled();
    }

    vi.setSystemTime(now + REVIEW_STALL_MS);
    await after.catchUp();
    await after.catchUp();
    expect((await firstStatus()).outcome).toBe("delivery-unconfirmed");
    expect(calls).toEqual([
      expect.objectContaining({ kind: "control", requestId: second.delivery.requestId }),
    ]);
    expect(delivered).not.toHaveBeenCalled();
    await closeReportWindow(after);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered.mock.calls[0]![2]).toContain("delivery-unconfirmed");
    expect(readControlReceipt(root, { requestId, deviceId: DEVICE })).toEqual(originalReceipt);
  },
);

it("registers a host-forwarded Worker review request before dispatch and binds it on native start", async () => {
  const root = directory();
  const author = "codex-branch";
  const { lanes } = host({ managed: async () => true });
  const deliveries: Array<{ requestId: string; pending: string[] }> = [];
  const orchestration = service(lanes, root);
  await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, author] });
  const [reviewer, writer] = orchestration.status(LEAD)!.lanes;
  const control = vi.fn<LaneHost["control"]>(async (input) => {
    expect(input).toMatchObject({ operation: "send", sessionId: WORKER, deviceId: DEVICE });
    const requestId = String(input.requestId);
    const pending = new LeadRegistry(root, "boot-1").pendingWorkerTaskRequestIds(
      LEAD,
      reviewer!.id,
    );
    deliveries.push({ requestId, pending });
    return { accepted: true, controlOutcome: "accepted" };
  });
  lanes.control = control;

  const result = parse(
    await orchestration.call(LEAD, "worker_review", {
      reviewer: reviewer!.name,
      author: writer!.name,
      subject: "Review a fixture change",
      text: "Check the fixture's serialization.",
    }),
  );
  expect(result, JSON.stringify(result)).toMatchObject({
    accepted: true,
    exchange: expect.any(String),
  });
  await orchestration.catchUp();
  expect(control).toHaveBeenCalledOnce();
  const [{ requestId, pending }] = deliveries;
  expect(pending).toContain(requestId);

  const turnId = randomUUID();
  expect(orchestration.registry.workerTurnTaskSources(LEAD, reviewer!.id, turnId)).toEqual([]);
  expect(orchestration.registry.taskStarted(author, requestId, turnId)).toBe(false);
  expect(orchestration.registry.taskStarted(WORKER, requestId, turnId)).toBe(true);

  const reopened = new LeadRegistry(root, "after-restart");
  expect(reopened.workerTurnTaskSources(LEAD, reviewer!.id, turnId)).toEqual([
    { requestId, source: "host-forwarded" },
  ]);
  expect(reopened.pendingWorkerTaskRequestIds(LEAD, reviewer!.id)).not.toContain(requestId);
});

it("projects a reconciled Claude refusal to the review query and scoped overview until retry succeeds", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const root = directory();
  const { lanes } = host({ managed: async () => true });
  const orchestration = service(lanes, root);
  await orchestration.assignWorkers({ ...OWNER, workers: ["claude-other", "codex-branch"] });
  const [reviewer, author] = orchestration.status(LEAD)!.lanes;
  const reason = codes.claudeTerminalHandoverPermissionUnconfirmed;
  const control = vi
    .fn<LaneHost["control"]>()
    .mockImplementationOnce(async (value) => {
      const requestId = String(value.requestId);
      claimManagedCommand(root, requestId, "claude-other", "fixture", DEVICE, {
        operation: "send",
        workspaceId: "w1",
        executionMode: "claude-managed",
        runtimeBootId: value.runtimeBootId,
      });
      finishManagedCommand(root, requestId, {
        accepted: false,
        controlOutcome: "not-dispatched",
        requestId,
        sessionId: "claude-other",
        runtimeBootId: value.runtimeBootId,
        error: reason,
      });
      return { accepted: false, controlOutcome: "unknown" };
    })
    .mockResolvedValue({ accepted: true, controlOutcome: "accepted" });
  lanes.control = control;
  const { exchange } = parse(
    await orchestration.call(LEAD, "worker_review", {
      reviewer: reviewer!.name,
      author: author!.name,
      subject: "Check reachability",
      text: "Review this fixture.",
    }),
  );
  const read = async () => parse(await orchestration.call(LEAD, "worker_review", { exchange }));
  await orchestration.catchUp();
  expect(await read()).toMatchObject({ status: "unknown" });
  expect(await read()).not.toHaveProperty("deliveryRefusalReason");
  expect(control).toHaveBeenCalledOnce();

  now += 20_000;
  await orchestration.catchUp();
  expect(await read()).toMatchObject({ status: "unknown" });
  expect(await orchestration.overview(LEAD, "w1", ["w1", "w2"])).toMatchObject({
    reviews: [{ exchange, status: "reviewing" }],
  });
  expect(await orchestration.overview(LEAD, "w1", ["w1"])).not.toHaveProperty("reviews");
  expect(control).toHaveBeenCalledOnce();

  now += 60_000;
  await orchestration.catchUp();
  expect(control).toHaveBeenCalledOnce();
  expect(await read()).toMatchObject({ status: "unknown" });
});

it.each(["becomes idle", "stays busy"] as const)(
  "waits for an idle Claude terminal recipient that %s",
  async (scenario) => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { lanes, lives, calls } = host({ managed: async () => true });
    const orchestration = service(lanes);
    await orchestration.assignWorkers({ ...OWNER, workers: ["claude-other", "codex-branch"] });
    const [reviewer, author] = orchestration.status(LEAD)!.lanes;
    const terminal = {
      workerReviewSendOnly: true,
      queueEnabled: true,
      revision: 3,
      runtimeBootId: "boot",
    };
    lives.set("claude-other", { ...terminal, status: "running", sendEnabled: false });
    const { exchange } = parse(
      await orchestration.call(LEAD, "worker_review", {
        reviewer: reviewer!.name,
        author: author!.name,
        subject: "Check the terminal",
        text: "Review this fixture.",
      }),
    );
    await orchestration.catchUp();
    const waiting = parse(await orchestration.call(LEAD, "worker_review", { exchange }));
    expect(waiting).toMatchObject({ status: "pending" });
    expect(waiting).not.toHaveProperty("deliveryRefusalReason");
    const overview = await orchestration.overview(LEAD, "w1", ["w1", "w2"]);
    expect(overview?.reviews).toMatchObject([{ exchange, status: "reviewing" }]);
    expect((overview?.reviews as object[])[0]).not.toHaveProperty("deliveryRefusalReason");
    expect(calls).toEqual([]);
    if (scenario === "stays busy") {
      now += REVIEW_STALL_MS - 1;
      await orchestration.catchUp();
      const stillWaiting = parse(await orchestration.call(LEAD, "worker_review", { exchange }));
      expect(stillWaiting).toMatchObject({ status: "pending" });
      expect(stillWaiting).not.toHaveProperty("deliveryRefusalReason");
      now++;
      await orchestration.catchUp();
      expect(parse(await orchestration.call(LEAD, "worker_review", { exchange }))).toMatchObject({
        status: "delivery-failed",
        deliveryRefusalReason: codes.workerRunning,
      });
      expect(calls).toEqual([]);
      return;
    }

    lives.set("claude-other", { ...terminal, status: "idle", sendEnabled: true });
    now += 20_000;
    await orchestration.catchUp();
    expect(calls).toEqual([
      expect.objectContaining({ kind: "control", operation: "send", sessionId: "claude-other" }),
    ]);
  },
);

it("scopes the lead's active review overview to both participants and reports waiting states", async () => {
  const { lanes, lives, calls } = host({ managed: async () => true });
  const orchestration = service(lanes);
  await orchestration.assignWorkers({
    ...OWNER,
    workers: [WORKER, "codex-branch", "codex-elsewhere"],
  });
  const [reviewer, author] = orchestration.status(LEAD)!.lanes;
  const overview = (workspaces: readonly string[]) =>
    orchestration.overview(LEAD, "w1", workspaces);
  expect(await overview(["w1", "w2"])).not.toHaveProperty("reviews");
  lives.set(WORKER, {
    status: "idle",
    sendEnabled: true,
    usageLimit: { kind: "weekly", continueAt: Date.now() + 60_000 },
  });
  const { exchange } = parse(
    await orchestration.call(LEAD, "worker_review", {
      reviewer: reviewer!.name,
      author: author!.name,
      subject: "Review private branch",
      text: "Private patch instructions",
    }),
  );
  expect(exchange).toEqual(expect.any(String));
  await orchestration.catchUp();
  expect(calls).toHaveLength(0);
  expect((await overview(["w1", "w2"]))?.reviews).toEqual([
    {
      exchange,
      subject: "Review private branch",
      author: author!.name,
      reviewer: reviewer!.name,
      authorSessionId: author!.sessionId,
      reviewerSessionId: reviewer!.sessionId,
      round: 1,
      maxRounds: 3,
      waitingFor: reviewer!.name,
      status: "waiting-limit",
      createdAt: expect.any(String),
    },
  ]);
  const limited = await overview(["w1", "w9"]);
  expect(limited?.workers.map(({ sessionId }) => sessionId)).toEqual([WORKER, "codex-elsewhere"]);
  expect(limited).not.toHaveProperty("reviews");
  expect(await overview(["w2"])).toBeNull();

  orchestration.pause(LEAD, "user-paused");
  await orchestration.catchUp();
  expect((await overview(["w1", "w2"]))?.reviews).toMatchObject([{ exchange, status: "paused" }]);
  orchestration.resume(LEAD, DEVICE);
  await orchestration.catchUp();
  await orchestration.catchUp();
  expect((await overview(["w1", "w2"]))?.reviews).toMatchObject([
    { exchange, status: "waiting-limit" },
  ]);
  expect(parse(await orchestration.call(LEAD, "worker_list", {})).reviews).toMatchObject([
    { exchange, status: "participant-usage-limit" },
  ]);
  expect(calls).toHaveLength(0);

  await orchestration.update({ ...OWNER, scope: { maxAutoTurns: 5 } });
  orchestration.pause(LEAD, "auto-turn-limit");
  expect((await overview(["w1", "w2"]))?.reviews).toMatchObject([
    { exchange, status: "waiting-limit" },
  ]);
  orchestration.pause(LEAD, "auto-turn-runaway");
  expect((await overview(["w1", "w2"]))?.reviews).toMatchObject([{ exchange, status: "paused" }]);
  parse(await orchestration.call(LEAD, "worker_review", { exchange, cancel: true }));
  expect(await overview(["w1", "w2"])).not.toHaveProperty("reviews");
});

it("omits an active review when a participant is removed before list delivery", async () => {
  const { lanes, lives } = host({ managed: async () => true });
  const orchestration = service(lanes);
  await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  const [reviewer, author] = orchestration.status(LEAD)!.lanes;
  lives.set(WORKER, {
    status: "idle",
    sendEnabled: true,
    usageLimit: { kind: "weekly", continueAt: Date.now() + 60_000 },
  });
  await orchestration.call(LEAD, "worker_review", {
    reviewer: reviewer!.name,
    author: author!.name,
    subject: "Original review",
    text: "Review pending",
  });
  expect(parse(await orchestration.call(LEAD, "worker_list", {}))).toMatchObject({
    reviews: [{ subject: "Original review" }],
  });
  const listing = orchestration.call(LEAD, "worker_list", {});
  orchestration.removeWorker(LEAD, author!.sessionId);
  const delivered = parse(await listing);
  expect(delivered.workers.map(({ worker }: { worker: string }) => worker)).toEqual([
    reviewer!.name,
  ]);
  expect(delivered).not.toHaveProperty("reviews");
});

it.each([false, true])(
  "turns three attributed Worker completions into one review report (mixed direct task: %s)",
  async (mixed) => {
    const root = directory();
    const author = "codex-branch";
    const { lanes, calls } = host({ managed: async () => true });
    const delivered = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const orchestration = service(lanes, root, "boot-1", delivered);
    await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, author] });
    const [reviewer, writer] = orchestration.status(LEAD)!.lanes;
    const tool = async (name: string, input: Record<string, unknown>) =>
      parse(await orchestration.call(LEAD, name, input));
    const { exchange } = await tool("worker_review", {
      reviewer: reviewer!.name,
      author: writer!.name,
      subject: "Release review",
      text: "Review the serialization.",
      head: "original-head",
    });
    expect(exchange).toMatch(/^x-[a-f0-9]{8}$/);
    await orchestration.catchUp();
    expect((await tool("worker_list", {})).reviews).toMatchObject([{ exchange, round: 1 }]);
    expect((await orchestration.overview(LEAD))?.reviews).toMatchObject([
      { exchange, waitingFor: reviewer!.name, status: "reviewing" },
    ]);
    const settle = async (
      index: number,
      sessionId: string,
      round: number,
      fields: Record<string, unknown>,
    ) => {
      expect(calls).toHaveLength(index + 1);
      expect(calls[index]).toMatchObject({ sessionId, operation: "send" });
      const requestId = String(calls[index]!.requestId);
      const turnId = randomUUID();
      orchestration.workerTaskStarted(sessionId, requestId, turnId);
      if (mixed && index === 0) {
        orchestration.registry.rememberWorkerTask(LEAD, reviewer!.id, "ordinary-task");
        orchestration.workerTaskStarted(sessionId, "ordinary-task", turnId);
      }
      const reply = [
        "x".repeat(4_300),
        "",
        "```agentkib",
        JSON.stringify({ exchange, round, ...fields }),
        "```",
      ].join("\n");
      await orchestration.laneTurnEnded(sessionId, turnId, "completed", 1_000, undefined, reply);
      await orchestration.laneTurnEnded(sessionId, turnId, "completed", 1_000, undefined, reply);
      await orchestration.catchUp();
    };
    await settle(0, WORKER, 1, {
      result: "changes",
      count: 1,
      head: "original-head",
      ref: "review.md",
    });
    expect((await orchestration.overview(LEAD))?.reviews).toMatchObject([
      { exchange, waitingFor: writer!.name, status: "fixing" },
    ]);
    expect(delivered).not.toHaveBeenCalled();
    // The next closed-loop step was already dispatched while the ordinary result was waiting.
    expect(calls).toHaveLength(2);
    if (mixed)
      expect(orchestration.registry.get(LEAD)?.reportDeliveries).toMatchObject([
        { text: expect.stringContaining("ordinary-task"), notBefore: expect.any(Number) },
      ]);
    await settle(1, author, 1, { result: "fixed", head: "new-head" });
    expect(delivered).not.toHaveBeenCalled();
    await settle(2, WORKER, 2, { result: "approve", head: "new-head" });
    expect(calls).toHaveLength(3);
    expect(delivered).not.toHaveBeenCalled();
    await closeReportWindow(orchestration);
    expect(delivered).toHaveBeenCalledOnce();
    const text = delivered.mock.calls[0]?.[2] ?? "";
    expect(text).toContain("approved after 2 rounds");
    if (mixed) expect(text).toMatch(/ordinary-task[\s\S]*approved after 2 rounds/);
    expect(await tool("worker_review", { exchange })).toMatchObject({ outcome: "approved" });
    expect((await tool("worker_list", {})).reviews).toBeUndefined();
    expect(await orchestration.overview(LEAD)).not.toHaveProperty("reviews");
  },
);

it.each(["author", "reviewer", "both"] as const)(
  "keeps a finished review report in the open batch after removal of %s",
  async (removed) => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { lanes, calls } = host({ managed: async () => true });
    const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const orchestration = service(lanes, directory(), "boot-1", send);
    const author = "codex-branch";
    await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, author] });
    const [reviewer, writer] = orchestration.status(LEAD)!.lanes;
    const { exchange } = parse(
      await orchestration.call(LEAD, "worker_review", {
        reviewer: reviewer!.name,
        author: writer!.name,
        first: "author",
        subject: "Release review",
        text: "Prepare the change.",
        reviewText: "Review the change.",
      }),
    );
    await orchestration.catchUp();
    const complete = async (index: number, sessionId: string, round: number, result: string) => {
      const turnId = randomUUID();
      expect(calls[index]).toMatchObject({ sessionId, operation: "send" });
      orchestration.workerTaskStarted(sessionId, String(calls[index]!.requestId), turnId);
      const resultBlock = JSON.stringify({ exchange, round, result, head: "release-head" });
      await orchestration.laneTurnEnded(
        sessionId,
        turnId,
        "completed",
        1_000,
        undefined,
        `Done\n\n\`\`\`agentkib\n${resultBlock}\n\`\`\``,
      );
      await orchestration.catchUp();
    };
    await complete(0, author, 0, "ready");
    await complete(1, WORKER, 1, "approve");
    const original = orchestration.registry.get(LEAD)!.reportDeliveries![0]!;
    expect(original).toMatchObject({
      notBefore: now + 60_000,
      text: expect.stringContaining("approved after 1 round"),
      sourceLaneIds: [writer!.id, reviewer!.id],
    });
    expect(send).not.toHaveBeenCalled();

    if (removed !== "reviewer") orchestration.removeWorker(LEAD, author);
    if (removed !== "author") await orchestration.sessionGone(WORKER);
    const sourceLaneIds = { author: [reviewer!.id], reviewer: [writer!.id], both: [] }[removed];
    expect(orchestration.registry.get(LEAD)?.reportDeliveries).toMatchObject([
      {
        reportId: original.reportId,
        notBefore: original.notBefore,
        text: original.text,
        sourceLaneIds,
        parts: [{ sourceLaneIds }],
      },
    ]);
    now = original.notBefore! - 1;
    await orchestration.catchUp();
    expect(send).not.toHaveBeenCalled();
    now++;
    await orchestration.catchUp();
    await orchestration.catchUp();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[2]).toBe(original.text);
    expect(send.mock.calls[0]?.[4]).toBe(original.reportId);
    expect(orchestration.registry.get(LEAD)?.reportDeliveries).toEqual([]);
  },
);

it("dispatches an oversized review brief with the full notice and role", async () => {
  const { lanes, calls } = host({ managed: async () => true });
  const delivered = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
  const orchestration = service(lanes, directory(), "boot-1", delivered);
  const author = "codex-branch";
  await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, author] });
  const [reviewer, writer] = orchestration.status(LEAD)!.lanes;
  const tool = async (name: string, input: Record<string, unknown>) =>
    parse(await orchestration.call(LEAD, name, input));
  const notice = { text: "n".repeat(300), expiresAt: Date.now() + 60_000 };
  expect(await tool("worker_notice", notice)).toMatchObject({ accepted: true });
  const role = { label: "\ud800".repeat(48), description: "r".repeat(1_200) };
  orchestration.setWorkerRole(LEAD, WORKER, role);
  const { exchange } = await tool("worker_review", {
    reviewer: reviewer!.name,
    author: writer!.name,
    first: "author",
    subject: '"'.repeat(200),
    text: "Prepare the change for review.",
    reviewText: "x".repeat(11_999) + "!",
  });
  expect(exchange).toMatch(/^x-[a-f0-9]{8}$/);
  await orchestration.catchUp();
  expect(calls).toHaveLength(1);
  const head = "\ud800".repeat(64);
  const complete = async (index: number, sessionId: string, round: number, result: string) => {
    const turnId = randomUUID();
    expect(calls[index]).toMatchObject({ sessionId, operation: "send" });
    orchestration.workerTaskStarted(sessionId, String(calls[index]!.requestId), turnId);
    const block = JSON.stringify({ exchange, round, result, head });
    await orchestration.laneTurnEnded(
      sessionId,
      turnId,
      "completed",
      1_000,
      undefined,
      `${"y".repeat(4_000)}\n\n\`\`\`agentkib\n${block}\n\`\`\``,
    );
    await orchestration.catchUp();
  };
  await complete(0, author, 0, "ready");
  expect(calls).toHaveLength(2);
  const dispatch = String(calls[1]!.text);
  expect(dispatch).toContain(notice.text);
  expect(dispatch).toContain(role.description);
  expect(dispatch).toContain("[Review brief shortened]");
  expect(dispatch.length).toBeLessThanOrEqual(MAX_TEXT);
  await complete(1, WORKER, 1, "approve");
  expect(delivered).not.toHaveBeenCalled();
  await closeReportWindow(orchestration);
  expect(delivered).toHaveBeenCalledOnce();
  expect(delivered.mock.calls[0]?.[2]).toContain(
    "The Project Agent's review brief was shortened to fit.",
  );
});

it("accepts the waiting worker's review verdict from a later native turn without a receipt", async () => {
  const { lanes, calls } = host({ managed: async () => true });
  const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
  cleanups.push(() => {
    trace.mockRestore();
  });
  const delivered = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
  const orchestration = service(lanes, directory(), "boot-1", delivered);
  const author = "codex-branch";
  await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, author] });
  const [reviewer, writer] = orchestration.status(LEAD)!.lanes;
  const tool = async (name: string, input: Record<string, unknown>) =>
    parse(await orchestration.call(LEAD, name, input));
  const { exchange } = await tool("worker_review", {
    reviewer: reviewer!.name,
    author: writer!.name,
    subject: "Review private work",
    text: "Review this.",
  });
  await orchestration.catchUp();
  expect(calls).toHaveLength(1);
  const finish = (id: string, round: number, result: string) =>
    orchestration.laneTurnEnded(
      id,
      randomUUID(),
      "completed",
      500,
      undefined,
      `Private worker text\n\n\`\`\`agentkib\n${JSON.stringify({ exchange, round, result, count: 1, head: "native-head" })}\n\`\`\``,
    );
  await finish(author, 1, "approve");
  await orchestration.catchUp();
  expect((await tool("worker_review", { exchange })).waitingFor).toEqual(reviewer!.name);
  expect(calls).toHaveLength(1);

  // A continuation from the waiting reviewer has neither the original request nor its native ID.
  await finish(WORKER, 1, "changes");
  await orchestration.catchUp();
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ sessionId: author });
  await finish(WORKER, 1, "changes");
  await orchestration.catchUp();
  expect((await tool("worker_review", { exchange })).waitingFor).toEqual(writer!.name);
  expect(trace).toHaveBeenCalledWith({ kind: "worker-review", observation: "duplicate", count: 1 });

  await finish(author, 1, "fixed");
  await orchestration.catchUp();
  expect(calls).toHaveLength(3);
  await finish(WORKER, 1, "approve");
  await orchestration.catchUp();
  expect((await tool("worker_review", { exchange })).round).toBe(2);
  expect(trace).toHaveBeenCalledWith({ kind: "worker-review", observation: "late", count: 1 });
  await finish(WORKER, 2, "approve");
  await orchestration.catchUp();
  expect((await tool("worker_review", { exchange })).outcome).toBe("approved");
  expect(trace).toHaveBeenCalledWith({ kind: "worker-review", observation: "finished", count: 1 });
  await closeReportWindow(orchestration);
  expect(
    delivered.mock.calls.filter(([, , text]) => text.includes("approved after 2 rounds")),
  ).toHaveLength(1);
});

it.each([false, true])(
  "forwards a managed Claude verdict recovered from its Stop summary (compacted: %s)",
  async (compacted) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(() => vi.useRealTimers());
    const now = Date.now();
    const root = directory();
    const transcript = path.join(root, "managed.jsonl");
    const worker = "claude-other";
    const nativeId = randomUUID();
    const turnId = randomUUID();
    const promptKey = randomUUID();
    const answerId = randomUUID();
    const metadataId = randomUUID();
    const summaryId = randomUUID();
    const boundaryId = randomUUID();
    const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const { lanes, lives, calls } = host({
      managed: async () => true,
      endedTurns: async (id) =>
        id === worker ? readClaudeWorkerEndedTurns(root, root, nativeId, transcript, {}) : [],
      events: async () => [],
    });
    const orchestration = service(lanes, root, "boot-1", send);
    const author = "codex-branch";
    await orchestration.assignWorkers({ ...OWNER, workers: [worker, author] });
    const [reviewer, writer] = orchestration.status(LEAD)!.lanes;
    const { exchange } = parse(
      await orchestration.call(LEAD, "worker_review", {
        reviewer: reviewer!.name,
        author: writer!.name,
        subject: "Recovered review",
        text: "Review this.",
      }),
    );
    await orchestration.catchUp();
    expect(calls).toHaveLength(1);
    orchestration.workerTaskStarted(worker, String(calls[0]!.requestId), turnId);
    const reply = `Review complete\n\n\`\`\`agentkib\n${JSON.stringify({
      exchange,
      round: 1,
      result: "changes",
      count: 1,
      head: "fixture-head",
    })}\n\`\`\``;
    const rows = [
      {
        type: "user",
        uuid: turnId,
        turnPromptId: promptKey,
        timestamp: new Date(now + 1_000).toISOString(),
        message: { role: "user", content: "Review this." },
      },
      ...(compacted
        ? [
            { type: "system", subtype: "compact_boundary", uuid: boundaryId, parentUuid: null },
            {
              type: "user",
              uuid: summaryId,
              parentUuid: boundaryId,
              isCompactSummary: true,
              turnPromptId: promptKey,
              message: { role: "user", content: "Context from the same turn." },
            },
          ]
        : []),
      {
        type: "user",
        uuid: metadataId,
        parentUuid: compacted ? summaryId : turnId,
        isMeta: true,
        message: { role: "user", content: "Native transcript metadata." },
      },
      {
        type: "assistant",
        uuid: answerId,
        parentUuid: metadataId,
        message: {
          role: "assistant",
          model: "claude-opus",
          stop_reason: "end_turn",
          content: reply,
        },
      },
      {
        type: "system",
        subtype: "stop_hook_summary",
        uuid: randomUUID(),
        parentUuid: answerId,
        hookCount: 1,
        hookErrors: [],
        hasOutput: false,
        preventedContinuation: false,
        stopReason: "",
        timestamp: new Date(now + 5_000).toISOString(),
      },
    ];
    writeFileSync(
      transcript,
      rows
        .map((row) =>
          JSON.stringify({
            ...row,
            sessionId: nativeId,
            entrypoint: "sdk-cli",
          }),
        )
        .join("\n") + "\n",
    );
    lives.set(worker, {
      status: "idle",
      runtimeBootId: "boot",
      executionMode: "claude-managed",
      turnId: null,
    });
    vi.setSystemTime(now + 20_000);
    await orchestration.catchUp();
    vi.setSystemTime(now + 36_000);
    await orchestration.catchUp();
    expect(parse(await orchestration.call(LEAD, "worker_review", { exchange }))).toMatchObject({
      waitingFor: writer!.name,
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ sessionId: author });
    expect(send).not.toHaveBeenCalled();
  },
);

it("uses the missing terminal task scan to close a bound review and report once", async () => {
  const { lanes, lives, calls } = host({ managed: async () => true, endedTurns: async () => [] });
  const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
  const orchestration = service(lanes, directory(), "boot-1", send);
  await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  const [reviewer, author] = orchestration.status(LEAD)!.lanes;
  const tool = async (name: string, input: Record<string, unknown>) =>
    parse(await orchestration.call(LEAD, name, input));
  const { exchange } = await tool("worker_review", {
    reviewer: reviewer!.name,
    author: author!.name,
    subject: "Missing terminal",
    text: "Review this.",
  });
  await orchestration.catchUp();
  expect(calls).toHaveLength(1);
  orchestration.workerTaskStarted(WORKER, String(calls[0]!.requestId), randomUUID());
  lives.set(WORKER, {
    status: "idle",
    runtimeBootId: "boot",
    executionMode: "codex-managed",
    turnId: null,
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  cleanups.push(() => vi.useRealTimers());
  const now = Date.now();
  await orchestration.catchUp();
  expect(send).not.toHaveBeenCalled();
  vi.setSystemTime(now + 16_000);
  await orchestration.catchUp();
  expect((await tool("worker_review", { exchange })).outcome).toBe("turn-failed");
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[2]).toContain(`Review ${exchange}: turn-failed`);
  vi.setSystemTime(now + 32_000);
  await orchestration.catchUp();
  expect(calls).toHaveLength(1);
  expect(send).toHaveBeenCalledOnce();
});

it("releases a dated quota hold without a native quota check", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  cleanups.push(() => vi.useRealTimers());
  const resetsAt = Date.now() + 60_000;
  const { lanes, lives, calls } = host({
    managed: async () => true,
    refreshWorkerUsageLimit: async () => undefined,
  });
  lives.set(WORKER, {
    status: "idle",
    sendEnabled: true,
    usageLimit: { kind: "weekly", resetsAt, continueAt: null, manual: "off" },
  });
  const orchestration = service(lanes);
  await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  const [reviewer, author] = orchestration.status(LEAD)!.lanes;
  const { exchange } = parse(
    await orchestration.call(LEAD, "worker_review", {
      reviewer: reviewer!.name,
      author: author!.name,
      subject: "Expired quota",
      text: "Please check the change.",
    }),
  );
  await orchestration.catchUp();
  expect(calls).toHaveLength(0);
  vi.setSystemTime(resetsAt + 1);
  await orchestration.catchUp();
  await orchestration.catchUp();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ sessionId: WORKER });
  expect((await orchestration.overview(LEAD, "w1", ["w1", "w2"]))?.reviews).toMatchObject([
    { exchange, status: "reviewing" },
  ]);
});

it.each([false, true])(
  "settles the actual quota-ending review turn (auto-continue: %s)",
  async (automatic) => {
    const { lanes, lives, calls } = host({ managed: async () => true });
    const delivered = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const orchestration = service(lanes, directory(), "boot-1", delivered);
    await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
    const [reviewer, author] = orchestration.status(LEAD)!.lanes;
    const tool = async (name: string, input: Record<string, unknown>) =>
      parse(await orchestration.call(LEAD, name, input));
    const { exchange } = await tool("worker_review", {
      reviewer: reviewer!.name,
      author: author!.name,
      subject: "Review under quota",
      text: "Review this.",
    });
    await orchestration.catchUp();
    expect(calls).toHaveLength(1);
    const turnId = randomUUID();
    orchestration.workerTaskStarted(WORKER, String(calls[0]!.requestId), turnId);
    const now = Date.now();
    lives.set(WORKER, {
      status: "idle",
      turnId,
      sendEnabled: true,
      usageLimit: {
        kind: "weekly",
        resetsAt: automatic ? now + 60_000 : null,
        continueAt: automatic ? now + 90_000 : null,
        manual: automatic ? null : "off",
      },
    });
    await orchestration.laneTurnEnded(WORKER, turnId, "usage-limit", 500, undefined, null);
    await orchestration.catchUp();
    expect(delivered).toHaveBeenCalledOnce();
    expect(delivered.mock.calls[0]?.[2]).toContain("usage limit (weekly)");
    expect((await tool("worker_review", { exchange })).status).toBe("participant-usage-limit");
    expect(calls).toHaveLength(1);
    if (automatic) {
      const unrelated = randomUUID();
      lives.set(WORKER, { status: "running", turnId: unrelated, usageLimit: null });
      await orchestration.catchUp();
      expect((await tool("worker_review", { exchange })).status).toBe("participant-usage-limit");
      const continued = randomUUID();
      lives.set(WORKER, {
        status: "running",
        turnId: continued,
        usageLimit: { kind: "weekly", resetsAt: now + 60_000, continueAt: null, manual: "stale" },
      });
      orchestration.workerTaskStarted(WORKER, randomUUID(), continued, undefined, true);
      await orchestration.catchUp();
      expect((await tool("worker_review", { exchange })).status).toBe("running");
      expect((await orchestration.overview(LEAD, "w1", ["w1", "w2"]))?.reviews).toMatchObject([
        { exchange, status: "reviewing" },
      ]);
      expect(calls).toHaveLength(1);
    }
    lives.delete(WORKER);
    await orchestration.laneTurnEnded(
      WORKER,
      randomUUID(),
      "completed",
      500,
      undefined,
      `Done\n\n\`\`\`agentkib\n${JSON.stringify({ exchange, round: 1, result: "approve" })}\n\`\`\``,
    );
    await orchestration.catchUp();
    expect((await tool("worker_review", { exchange })).outcome).toBe("approved");
    expect(delivered).toHaveBeenCalledOnce();
    await closeReportWindow(orchestration);
    expect(delivered).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(1);
  },
);

it.each([
  ["still limited", { status: "idle", usageLimit: { kind: "weekly", resetsAt: null } }],
  ["quota read pending", { status: "idle", usageLimit: null, usageLimitPending: true }],
  ["no longer idle", { status: "running", turnId: "new-turn", usageLimit: null }],
] as const)("rechecks the participant after a successful quota probe (%s)", async (_, observed) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  cleanups.push(() => vi.useRealTimers());
  const resetsAt = Date.now() + 60_000;
  const refresh = vi.fn(async () => {
    lives.set(WORKER, { sendEnabled: true, ...observed });
    return true;
  });
  const { lanes, lives, calls } = host({
    managed: async () => true,
    refreshWorkerUsageLimit: refresh,
  });
  lives.set(WORKER, {
    status: "idle",
    sendEnabled: true,
    usageLimit: { kind: "weekly", resetsAt, continueAt: null },
  });
  const orchestration = service(lanes);
  await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
  const [reviewer, author] = orchestration.status(LEAD)!.lanes;
  const { exchange } = parse(
    await orchestration.call(LEAD, "worker_review", {
      reviewer: reviewer!.name,
      author: author!.name,
      subject: "Quota probe",
      text: "Please check this change.",
    }),
  );
  await orchestration.catchUp();
  vi.setSystemTime(resetsAt);
  await orchestration.catchUp();
  expect(refresh).toHaveBeenCalledExactlyOnceWith(WORKER);
  expect(calls).toHaveLength(0);
  expect(parse(await orchestration.call(LEAD, "worker_review", { exchange }))).toMatchObject({
    status: "participant-usage-limit",
  });

  lives.delete(WORKER);
  orchestration.limitEnded(WORKER);
  await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 2000 });
  expect(calls[0]).toMatchObject({ sessionId: WORKER, operation: "send" });
});

it.each(["reviewer", "author"] as const)(
  "waits for either quota-held participant across restart and preserves order (%s)",
  async (firstPosition) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(() => vi.useRealTimers());
    const now = Date.now();
    const root = directory();
    const refresh = vi
      .fn<NonNullable<LaneHost["refreshWorkerUsageLimit"]>>()
      .mockResolvedValue(false);
    const { lanes, lives, calls } = host({
      managed: async () => true,
      refreshWorkerUsageLimit: refresh,
    });
    const reports = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const resetsAt = now + REVIEW_EXPIRY_MS * 2;
    const limit = { kind: "weekly", resetsAt, manual: "cancelled" };
    const live = { sendEnabled: true, status: "idle", usageLimit: limit };
    lives.set(WORKER, live);
    const before = service(lanes, root, "before-quota-reset", reports);
    await before.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
    const [recipient, other] = before.status(LEAD)!.lanes;
    const open = async (subject: string) =>
      parse(
        await before.call(LEAD, "worker_review", {
          reviewer: (firstPosition === "reviewer" ? recipient : other)!.name,
          author: (firstPosition === "author" ? recipient : other)!.name,
          first: firstPosition,
          subject,
          text: "Complete this step.",
        }),
      ).exchange;
    const first = await open("First exchange");
    vi.setSystemTime(now + 1);
    const second = await open("Second exchange");
    await before.catchUp();
    expect((await before.overview(LEAD, "w1", ["w1", "w2"]))?.reviews).toMatchObject([
      { exchange: first, status: "waiting-limit" },
      { exchange: second, status: "waiting-limit" },
    ]);
    expect(calls).toHaveLength(0);
    expect(reports).toHaveBeenCalledOnce();
    expect(reports.mock.calls[0]?.[2]).toContain("usage limit (weekly)");
    expect(refresh).not.toHaveBeenCalled();
    await before.close();

    const after = service(lanes, root, "after-quota-reset", reports);
    vi.setSystemTime(resetsAt + 1);
    lives.set(WORKER, { ...live, usageLimit: null, usageLimitPending: true });
    await after.catchUp();
    expect(calls).toHaveLength(0);
    expect(refresh).not.toHaveBeenCalled();
    lives.set(WORKER, { ...live, status: "running" });
    await after.catchUp();
    expect(calls).toHaveLength(0);
    expect(refresh).not.toHaveBeenCalled();
    lives.set(WORKER, live);
    await after.catchUp();
    await after.catchUp();
    expect(refresh).toHaveBeenCalledExactlyOnceWith(WORKER);
    expect(calls).toHaveLength(0);

    refresh.mockImplementation(async () => {
      lives.set(WORKER, { ...live, usageLimit: null });
      return true;
    });
    vi.setSystemTime(resetsAt + 5 * 60_000);
    after.invalidateDevice(DEVICE);
    await after.catchUp();
    expect(refresh).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(0);
    after.resume(LEAD, DEVICE);
    await after.catchUp();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain(first);
    const turnId = randomUUID();
    after.workerTaskStarted(WORKER, String(calls[0]!.requestId), turnId);
    const verdict =
      firstPosition === "author"
        ? { exchange: first, round: 0, result: "closed" }
        : { exchange: first, round: 1, result: "closed" };
    await after.laneTurnEnded(
      WORKER,
      turnId,
      "completed",
      500,
      undefined,
      `Done\n\n\`\`\`agentkib\n${JSON.stringify(verdict)}\n\`\`\``,
    );
    await after.catchUp();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.text).toContain(second);
    expect(reports).toHaveBeenCalledOnce();
    await closeReportWindow(after);
    expect(reports).toHaveBeenCalledTimes(2);
    expect(reports.mock.calls.some(([, , text]) => text.includes("closed after"))).toBe(true);
  },
);

describe("Running Worker review without a verdict", () => {
  async function beginReview() {
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(() => vi.useRealTimers());
    const root = directory();
    const { lanes, lives, calls } = host({ managed: async () => true });
    const report = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const interrupted = new Set<string>();
    const open = (bootId: string) =>
      service(
        lanes,
        root,
        bootId,
        report,
        undefined,
        undefined,
        (id, turn) => id === WORKER && interrupted.has(turn),
      );
    const before = open("before-upgrade");
    await before.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
    const [reviewer, author] = before.status(LEAD)!.lanes;
    const openReview = async (service: OrchestrationService, subject: string) => {
      const result = parse(
        await service.call(LEAD, "worker_review", {
          reviewer: reviewer!.name,
          author: author!.name,
          subject,
          text: "Review this.",
        }),
      );
      expect(result).toMatchObject({ accepted: true });
      await service.catchUp();
      return result.exchange as string;
    };
    const exchange = await openReview(before, "First review");
    expect(calls).toHaveLength(1);
    const turnId = randomUUID();
    vi.setSystemTime(Date.now() + 10 * 60_000);
    before.workerTaskStarted(WORKER, String(calls[0]!.requestId), turnId);
    const startedAt = Date.now();
    const read = async (service = before, id = exchange) =>
      parse(await service.call(LEAD, "worker_review", { exchange: id }));
    expect(await read()).toMatchObject({ status: "running" });
    const at = (elapsed: number, service = before) => {
      vi.setSystemTime(startedAt + elapsed);
      return service.catchUp();
    };
    return {
      before,
      open,
      openReview,
      read,
      at,
      report,
      calls,
      lives,
      interrupted,
      turnId,
      startedAt,
    };
  }

  it("releases the next review 30 minutes after an unobserved upgrade interruption", async () => {
    const f = await beginReview();
    const next = await f.openReview(f.before, "Next review");
    expect(f.calls).toHaveLength(1);
    f.interrupted.add(f.turnId);
    await f.before.laneTurnEnded(WORKER, f.turnId, "cancelled", 500, undefined, null);
    expect(f.report).not.toHaveBeenCalled();
    await f.before.close();

    const after = f.open("after-upgrade");
    await f.at(REVIEW_STALL_MS - 1, after);
    expect(await f.read(after)).toMatchObject({ status: "running" });
    expect(await f.read(after, next)).toMatchObject({ status: "pending" });
    expect(f.calls).toHaveLength(1);
    await f.at(REVIEW_STALL_MS, after);
    await after.catchUp();
    expect(await f.read(after)).toMatchObject({ outcome: "no-verdict" });
    expect(await f.read(after, next)).toMatchObject({ status: "queued" });
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]?.requestId).not.toBe(f.calls[0]?.requestId);
    await closeReportWindow(after);
    expect(f.report).toHaveBeenCalledOnce();
    expect(f.report.mock.calls[0]?.[2]).toContain("no-verdict after 1 round");
  });

  it("restarts the clock after a quota hold and reports a continuation with no verdict normally", async () => {
    const f = await beginReview();
    f.lives.set(WORKER, {
      status: "idle",
      turnId: f.turnId,
      sendEnabled: true,
      usageLimit: {
        kind: "weekly",
        resetsAt: f.startedAt + 60_000,
        continueAt: f.startedAt + 90_000,
      },
    });
    await f.before.laneTurnEnded(WORKER, f.turnId, "failed", 500, undefined, null);
    await f.at(REVIEW_STALL_MS + 1);
    expect(await f.read()).toMatchObject({ status: "participant-usage-limit" });
    expect(f.calls).toHaveLength(1);

    f.lives.delete(WORKER);
    await f.before.laneTurnEnded(
      WORKER,
      randomUUID(),
      "completed",
      500,
      undefined,
      "Resumed reply.",
    );
    const resumedAt = REVIEW_STALL_MS + 2;
    await f.at(resumedAt);
    expect(await f.read()).toMatchObject({ status: "running" });
    await f.at(resumedAt + 61_000);
    expect(f.report.mock.calls.some(([, , text]) => text.includes("Resumed reply."))).toBe(true);
    await f.at(resumedAt + REVIEW_STALL_MS - 1);
    expect(await f.read()).toMatchObject({ status: "running" });
    await f.at(resumedAt + REVIEW_STALL_MS);
    await f.before.catchUp();
    expect(await f.read()).toMatchObject({ outcome: "no-verdict" });
    await closeReportWindow(f.before);
    expect(
      f.report.mock.calls.filter(([, , text]) => text.includes("no-verdict after 1 round")),
    ).toHaveLength(1);
    expect(f.calls).toHaveLength(1);
  });

  it.each(["running", "waiting-approval", "waiting-input", "starting"])(
    "does not finish a review while its Worker is %s",
    async (status) => {
      const f = await beginReview();
      f.lives.set(WORKER, { status, turnId: f.turnId, sendEnabled: false });
      await f.at(REVIEW_STALL_MS + 60_000);
      expect(await f.read()).toMatchObject({ status: "running" });
      expect(f.report.mock.calls.some(([, , text]) => text.includes("no-verdict"))).toBe(false);
      expect(f.calls).toHaveLength(1);

      f.lives.delete(WORKER);
      await f.before.catchUp();
      expect(await f.read()).toMatchObject({ outcome: "no-verdict" });
    },
  );

  it("holds for a new lead pause reason and restarts the deadline after resuming", async () => {
    const f = await beginReview();
    f.before.registry.update(LEAD, (lead) => {
      lead.paused = true;
      lead.reason = "fixture-future-pause-reason";
    });
    await f.at(REVIEW_STALL_MS);
    expect(await f.read()).toMatchObject({ status: "lead-paused" });
    expect(f.report).not.toHaveBeenCalled();

    f.before.resume(LEAD, DEVICE);
    await f.before.catchUp();
    expect(await f.read()).toMatchObject({ status: "running" });
    await f.at(2 * REVIEW_STALL_MS);
    expect(await f.read()).toMatchObject({ outcome: "no-verdict" });
  });
});

describe("Project Agent notification projection", () => {
  it("keeps assignments and held reports visible when optional provider reads fail", async () => {
    const { lanes } = host({
      managedLeadNeedsUser: () => {
        throw new Error("provider state unavailable");
      },
    });
    const queuedReports = vi.fn<OrchestrationService["queuedReports"]>().mockReturnValue(3);
    const orchestration = service(
      lanes,
      directory(),
      "boot-1",
      undefined,
      undefined,
      queuedReports,
    );
    orchestration.designate(OWNER);
    await assignWorker(orchestration);
    orchestration.pause(LEAD);
    seedLeadFixture(orchestration.registry, LEAD, (lead) => {
      lead.pendingReports = ["held report"];
      lead.reportDeliveries = [{ reportId: "queued", text: "queued report" }];
    });
    expect(orchestration.roles().get(LEAD)).toMatchObject({ role: "lead", reports: 5 });
    queuedReports.mockImplementation(() => {
      throw new Error("terminal report queue unavailable");
    });
    const roles = orchestration.roles();
    expect(roles.get(LEAD)).toMatchObject({ role: "lead", reports: 2, reportsUnavailable: true });
    expect(roles.get(WORKER)).toMatchObject({ role: "worker", leadId: LEAD });
    expect(
      await orchestration.workerNotificationStatus(["catalog-alias", WORKER], "completed"),
    ).toEqual({ worker: true, delegated: false });
    expect(await orchestration.workerNotificationStatus(["unassigned"], "failed")).toEqual({
      worker: false,
      delegated: false,
    });
    vi.spyOn(orchestration.registry, "list").mockImplementationOnce(() => {
      throw new Error("delegation registry unavailable");
    });
    await expect(orchestration.workerNotificationStatus([WORKER], "failed")).rejects.toThrow(
      "delegation registry unavailable",
    );
  });
});

describe("Worker control outcomes", () => {
  it.each([
    ["not-dispatched", codes.sessionRetiring, { reasonDetail: codes.sessionRetiring }],
    ["not-dispatched", "/private/fixture/path", {}],
    ["unknown", codes.sessionRetiring, { outcome: "unknown", unknownSince: expect.any(Number) }],
  ] as const)(
    "keeps only registered pre-write send detail (%s, %s)",
    async (controlOutcome, reasonDetail, expectedFields) => {
      const { lanes } = host({
        control: async () => ({
          accepted: false,
          controlOutcome,
          reason: codes.operationBusy,
          reasonDetail,
        }),
      });
      const orchestration = service(lanes);
      await assignWorker(orchestration);
      const reply = await orchestration.call(LEAD, "worker_send", {
        worker: "worker-1",
        text: "refused synthetic send",
      });
      expect(reply.isError).toBe(true);
      expect(parse(reply)).toEqual({
        accepted: false,
        operation: "send",
        requestId: expect.any(String),
        controlOutcome,
        reason: codes.operationBusy,
        ...expectedFields,
      });
    },
  );

  it.each([
    { conflict: null, outcome: "accepted" },
    { conflict: null, outcome: "not-dispatched" },
    { conflict: "workspace", outcome: "accepted" },
    { conflict: "workspace", outcome: "not-dispatched" },
    { conflict: "operation", outcome: "accepted" },
    { conflict: "session", outcome: "not-dispatched" },
    { conflict: "device", outcome: "not-dispatched" },
  ] as const)(
    "uses the same scope for a lost Worker reply and the original receipt ($conflict, $outcome)",
    async ({ conflict, outcome }) => {
      const root = directory();
      const control = vi.fn<LaneHost["control"]>(async ({ requestId, runtimeBootId }) => {
        const id = String(requestId);
        claimManagedCommand(
          root,
          id,
          conflict === "session" ? "another-session" : WORKER,
          "fixture",
          conflict === "device" ? "another-device" : DEVICE,
          {
            operation: conflict === "operation" ? "queue-add" : "send",
            workspaceId: conflict === "workspace" ? "w2" : "w1",
            runtimeBootId,
            executionMode: "antigravity-acp-managed",
          },
        );
        dispatchManagedCommand(root, id);
        finishManagedCommand(root, id, {
          requestId: id,
          sessionId: WORKER,
          runtimeBootId,
          accepted: outcome === "accepted",
          controlOutcome: outcome,
        });
        throw new Error("lost control response");
      });
      const { lanes } = host({ antigravityAcpEnabled: true, managed: async () => true, control });
      const session = lanes.session;
      lanes.session = (id) =>
        id === WORKER ? { agent: "antigravity", workspaceId: "w1", title: null } : session(id);
      const orchestration = service(lanes, root);
      await assignWorker(orchestration);
      const worker = "worker-1";
      const attempted = parse(
        await orchestration.call(LEAD, "worker_send", { worker, text: "Synthetic task" }),
      );
      const requestId = control.mock.calls[0]?.[0].requestId;
      const expected = conflict ? "unknown" : outcome;
      expect(control).toHaveBeenCalledTimes(1);
      expect(attempted).toMatchObject({ requestId, controlOutcome: expected });
      expect(parse(await orchestration.call(LEAD, "worker_read", { worker, requestId }))).toEqual({
        worker,
        receipt: { requestId, controlOutcome: expected },
      });
      const db = openManagedLedger(root)!;
      try {
        expect(
          db.prepare("SELECT status FROM worker_dispatches WHERE request_id=?").get(requestId),
        ).toEqual({ status: expected === "accepted" ? "sent" : expected });
      } finally {
        db.close();
      }
    },
  );

  it.each([
    { settlesAs: "accepted", queued: false },
    { settlesAs: "accepted", queued: true },
    { settlesAs: "not-dispatched", queued: false },
    { settlesAs: "unknown", queued: false },
    { settlesAs: "unknown", queued: true, priorOperationReceipt: true },
  ] as const)(
    "does not treat a previous review refusal as the outcome of its same-ID retry ($settlesAs, queue: $queued)",
    async (scenario) => {
      const { settlesAs, queued } = scenario;
      vi.useFakeTimers({ toFake: ["Date"] });
      cleanups.push(() => vi.useRealTimers());
      const root = directory();
      const entered = Promise.withResolvers<string>();
      const release = Promise.withResolvers<void>();
      let writes = 0;
      const control = vi
        .fn<LaneHost["control"]>()
        .mockResolvedValueOnce({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "session-open-elsewhere",
        })
        .mockImplementationOnce(async ({ requestId, operation, runtimeBootId }) => {
          expect(operation).toBe(queued ? "queue-add" : "send");
          entered.resolve(String(requestId));
          await release.promise;
          if (settlesAs === "accepted") {
            writes++;
            claimManagedCommand(root, String(requestId), WORKER, "fixture", DEVICE, {
              operation,
              workspaceId: "w1",
              executionMode: "antigravity-acp-managed",
              runtimeBootId,
            });
            const item = queued
              ? {
                  id: randomUUID(),
                  requestId: randomUUID(),
                  clientUserMessageId: requestId,
                  status: "pending",
                }
              : undefined;
            if (item) {
              const db = openManagedLedger(root)!;
              try {
                bindWorkerDispatchQueueItem(db, WORKER, DEVICE, String(requestId), item.id);
              } finally {
                db.close();
              }
            }
            dispatchManagedCommand(root, String(requestId));
            finishManagedCommand(root, String(requestId), {
              accepted: true,
              controlOutcome: "accepted",
              sessionId: WORKER,
              requestId,
              runtimeBootId,
              ...(item && { queuedSubmission: item }),
            });
          }
          return {
            accepted: settlesAs === "accepted",
            controlOutcome: settlesAs,
            ...(settlesAs === "not-dispatched" && { reason: "session-open-elsewhere" }),
          };
        });
      const { lanes, lives } = host({
        antigravityAcpEnabled: true,
        managed: async () => true,
        control,
      });
      const session = lanes.session;
      lanes.session = (id) =>
        id === WORKER ? { agent: "antigravity", workspaceId: "w1", title: null } : session(id);
      const orchestration = service(lanes, root);
      await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
      const review = parse(
        await orchestration.call(LEAD, "worker_review", {
          reviewer: "worker-1",
          author: "worker-2",
          subject: "Synthetic review",
          text: "Review this change",
        }),
      );
      const requestId = reviewRequestId({ leadId: LEAD, exchange: review.exchange }, "reviewer", 1);
      const receipt = async () =>
        parse(
          await orchestration.call(LEAD, "worker_read", {
            worker: "worker-1",
            requestId,
          }),
        ).receipt;
      await orchestration.catchUp();
      expect(await receipt()).toMatchObject({ requestId, controlOutcome: "not-dispatched" });
      if (queued)
        lives.set(WORKER, {
          status: "running",
          queueEnabled: true,
          turnId: "busy",
          runtimeBootId: "boot",
          revision: 3,
        });
      vi.setSystemTime(Date.now() + 20_000);
      const retry = orchestration.catchUp();
      try {
        expect(await entered.promise).toBe(requestId);
        expect(await receipt()).toMatchObject({ requestId, controlOutcome: "unknown" });
      } finally {
        release.resolve();
        await retry;
      }
      expect(await receipt()).toMatchObject({ requestId, controlOutcome: settlesAs });
      if ("priorOperationReceipt" in scenario) {
        claimManagedCommand(root, requestId, WORKER, "fixture", DEVICE, {
          operation: "send",
          workspaceId: "w1",
        });
        dispatchManagedCommand(root, requestId);
        finishManagedCommand(root, requestId, {
          accepted: false,
          controlOutcome: "not-dispatched",
        });
        vi.setSystemTime(Date.now() + 40_000);
        await orchestration.catchUp();
        expect(
          parse(await orchestration.call(LEAD, "worker_review", { exchange: review.exchange })),
        ).toMatchObject({ status: "unknown" });
        vi.setSystemTime(Date.now() + 80_000);
        await orchestration.catchUp();
        expect(await receipt()).toMatchObject({ requestId, controlOutcome: "unknown" });
      }
      expect(control).toHaveBeenCalledTimes(2);
      expect(writes).toBe(settlesAs === "accepted" ? 1 : 0);
    },
  );

  it.each([
    { recorded: "queue-add", reconciled: null, queued: false, outcome: "unknown" },
    { recorded: "steer", reconciled: null, queued: false, outcome: "unknown" },
    { recorded: "send", reconciled: "queue-add", queued: false, outcome: "unknown" },
    { recorded: "send", reconciled: "send", queued: false, outcome: "unknown" },
    { recorded: "queue-add", reconciled: null, queued: true, outcome: "unknown" },
  ] as const)(
    "checks receipt operation ($recorded, reconciled: $reconciled, queued: $queued)",
    async ({ recorded, reconciled, queued, outcome }) => {
      const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
      const root = directory();
      const { lanes, lives } = host();
      const orchestration = service(lanes, root);
      await assignWorker(orchestration);
      if (queued) lives.set(WORKER, { status: "running", queueEnabled: true, turnId: "busy" });
      const control = vi.fn<LaneHost["control"]>(
        async ({ requestId, operation, runtimeBootId }) => {
          expect(operation).toBe(queued ? "queue-add" : "send");
          claimManagedCommand(root, String(requestId), WORKER, "fixture", DEVICE, {
            operation: recorded,
            workspaceId: "w1",
            executionMode: "codex-managed",
            runtimeBootId,
          });
          dispatchManagedCommand(root, String(requestId));
          if (!reconciled)
            finishManagedCommand(root, String(requestId), {
              accepted: true,
              controlOutcome: "accepted",
              runtimeBootId,
              ...(queued && { status: "queued" }),
            });
          return { accepted: false, controlOutcome: "unknown" };
        },
      );
      lanes.control = control;
      if (reconciled)
        lanes.workerReceipt = vi.fn(async (receipt) => {
          const requestId = String((receipt as Record<string, unknown>).requestId);
          if (reconciled === recorded)
            finishManagedCommand(root, requestId, {
              accepted: true,
              controlOutcome: "accepted",
              requestId,
              sessionId: WORKER,
              runtimeBootId: "boot",
            });
          return {
            ...(receipt as Record<string, unknown>),
            operation: reconciled,
            status: "accepted",
            ack: {
              accepted: true,
              controlOutcome: "accepted",
              operation: reconciled,
              requestId: (receipt as Record<string, unknown>).requestId,
              sessionId: WORKER,
            },
          };
        });
      const attempted = parse(
        await orchestration.call(LEAD, "worker_send", {
          worker: "worker-1",
          text: "Synthetic task",
        }),
      );
      expect(attempted).toMatchObject({ controlOutcome: "unknown", requestId: expect.any(String) });
      expect(
        parse(
          await orchestration.call(LEAD, "worker_read", {
            worker: "worker-1",
            requestId: attempted.requestId,
          }),
        ),
      ).toMatchObject({ receipt: { requestId: attempted.requestId, controlOutcome: outcome } });
      expect(trace).toHaveBeenCalledWith(
        expect.objectContaining({
          stage: "worker-receipt",
          state: outcome,
          evidence: outcome === "unknown" ? "unverified" : reconciled ? "reconciled" : "ledger",
        }),
      );
      expect(control).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { agent: "antigravity", occupied: false },
    { agent: "antigravity", occupied: true },
    { agent: "codex", occupied: false },
    { agent: "codex", occupied: true },
  ] as const)(
    "refuses a blank Worker title before reading $agent (occupied: $occupied)",
    async ({ agent, occupied }) => {
      const { lanes, calls } = host({ antigravityAcpEnabled: true });
      const session = lanes.session;
      lanes.session = (id) =>
        id === WORKER ? { agent, workspaceId: "w1", title: null } : session(id);
      const live = lanes.live;
      const sendReads = vi.fn();
      lanes.live = (id, intent) => {
        if (intent === "send") {
          sendReads();
          if (occupied) return Promise.reject(new Error("session-open-elsewhere"));
        }
        return live(id, intent);
      };
      const orchestration = service(lanes);
      await assignWorker(orchestration);
      const endpoint = await openLeadEndpoint({
        serverName: "agentkib_workers",
        instructions: "Isolated fixture",
        tools: orchestration.tools(),
        call: (name, input, callerWait) => orchestration.call(LEAD, name, input, { callerWait }),
      });
      cleanups.push(() => endpoint.close());
      const client = new Client({ name: "blank-worker-title", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url)));
      cleanups.push(() => client.close());

      const reply = await client.callTool({
        name: "worker_send",
        arguments: { worker: "worker-1", text: "synthetic task", title: " " },
      });
      expect(reply.isError).toBe(true);
      expect(parse(reply.content[0])).toEqual({
        accepted: false,
        reason: "invalid-title",
        controlOutcome: "not-dispatched",
      });
      expect(sendReads).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(orchestration.registry.get(LEAD)?.records.some(({ kind }) => kind === "send")).toBe(
        false,
      );
    },
  );

  it.each(["preflight", "dispatch"] as const)(
    "correlates an AGY review refusal at %s using only its internal request fingerprint",
    async (refusedAt) => {
      const root = directory();
      const diagnostics = runtimeActivity.startLocalRuntimeDiagnostics(root);
      cleanups.push(() => diagnostics.close());
      const sessionIds = ["fixture-reviewer", "fixture-author"];
      const control = vi.fn<LaneHost["control"]>(async () => {
        for (const check of ["eligibility", "eligibility", "dispatch-check"] as const)
          traceAntigravityAdmission(
            { stage: "writer-evidence", check, result: "external-writer" },
            performance.now(),
          );
        return {
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "session-open-elsewhere",
        };
      });
      const { lanes } = host({
        antigravityAcpEnabled: true,
        session: (id) =>
          sessionIds.includes(id) ? { agent: "antigravity", workspaceId: "w1", title: null } : null,
        managed: async () => true,
        control,
      });
      const live = lanes.live;
      lanes.live = (id, intent) => {
        if (intent === "send") {
          traceAntigravityAdmission(
            { stage: "writer-evidence", check: "initial-live", result: "process-table-unverified" },
            performance.now(),
          );
          traceAntigravityAdmission(
            { stage: "initial-live", result: refusedAt === "preflight" ? "refused" : "read" },
            performance.now(),
          );
          if (refusedAt === "preflight") return Promise.reject(new Error("session-open-elsewhere"));
        }
        return live(id, intent);
      };
      const orchestration = service(lanes, root);
      await orchestration.assignWorkers({ ...OWNER, workers: sessionIds });
      const reply = parse(
        await orchestration.call(LEAD, "worker_review", {
          reviewer: "worker-1",
          author: "worker-2",
          subject: "Synthetic review",
          text: "private review prompt",
        }),
      );
      await orchestration.catchUp();
      const requestId = reviewRequestId({ leadId: LEAD, exchange: reply.exchange }, "reviewer", 1);
      expect(requestId.at(14)).toBe("8");
      expect(controlRequestFingerprint(requestId)).toBeUndefined();
      expect(control).toHaveBeenCalledTimes(refusedAt === "dispatch" ? 1 : 0);
      if (refusedAt === "dispatch")
        expect(control).toHaveBeenCalledWith(
          expect.objectContaining({ requestId }),
          undefined,
          undefined,
          expect.any(Function),
        );

      const read = async (worker: string) =>
        parse(await orchestration.call(LEAD, "worker_read", { worker, requestId }));
      expect(await read("worker-2")).toMatchObject({ reason: "session-unavailable" });
      expect(await read("worker-1")).toMatchObject(
        refusedAt === "dispatch"
          ? { receipt: { requestId, controlOutcome: "not-dispatched" } }
          : { reason: "session-unavailable" },
      );
      if (refusedAt === "dispatch") {
        const db = openManagedLedger(root)!;
        try {
          const changed = db
            .prepare("UPDATE worker_dispatches SET source='worker-send' WHERE request_id=?")
            .run(requestId);
          expect(changed.changes).toBe(1);
        } finally {
          db.close();
        }
        expect(await read("worker-1")).toMatchObject({
          receipt: { requestId, controlOutcome: "not-dispatched" },
        });
      }
      const review = parse(
        await orchestration.call(LEAD, "worker_review", { exchange: reply.exchange }),
      );
      expect(review.deliveryRefusalReason).toBe("session-open-elsewhere");

      await diagnostics.close();
      const contents = readFileSync(localRuntimeTracePaths(root)[0]!, "utf8");
      expect(contents).not.toContain(requestId);
      expect(contents).not.toContain("private review prompt");
      const fingerprint = createHash("sha256").update(requestId).digest("hex").slice(0, 16);
      const rows = contents
        .trim()
        .split("\n")
        .map((row) => JSON.parse(row));
      const events = rows.filter(({ kind }) => kind === "antigravity-worker-admission");
      expect(events.map(({ requestFingerprint }) => requestFingerprint)).toEqual(
        Array(refusedAt === "dispatch" ? 5 : 2).fill(fingerprint),
      );
      expect(
        events.filter(({ stage }) => stage === "writer-evidence").map(({ check }) => check),
      ).toEqual(
        refusedAt === "dispatch"
          ? ["initial-live", "eligibility", "dispatch-check"]
          : ["initial-live"],
      );
      expect(rows.filter(({ stage }) => stage === "worker-receipt")).toEqual(
        refusedAt === "dispatch"
          ? [
              expect.objectContaining({
                requestFingerprint: fingerprint,
                state: "not-dispatched",
                evidence: "orchestration-refusal",
              }),
            ]
          : [],
      );
      expect(rows.filter(({ stage }) => stage === "worker-control")).toEqual(
        refusedAt === "dispatch"
          ? [
              expect.objectContaining({
                requestFingerprint: fingerprint,
                operation: "worker_send",
                outcome: "refused",
                reason: "session-open-elsewhere",
              }),
            ]
          : [],
      );
    },
  );

  it.each(["eligibility", "pre-send", "native"] as const)(
    "records the Devin %s refusal evidence only in diagnostics",
    async (stage) => {
      const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
      cleanups.push(() => trace.mockRestore());
      const facts = {
        currentWriter: false,
        localExiting: false,
        processAlive: true,
        devinProcess: true,
        processStartedBeforeLock: true,
      };
      const { lanes } = host({
        control: async () => {
          reportSessionLockEvidence(stage === "native" ? { stage } : { stage, facts });
          return {
            accepted: false,
            controlOutcome: "not-dispatched",
            reason: "session-open-elsewhere",
          };
        },
      });
      const orchestration = service(lanes);
      await assignWorker(orchestration);

      const result = parse(
        await orchestration.call(LEAD, "worker_send", {
          worker: "worker-1",
          text: "private worker prompt",
        }),
      );
      expect(result).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(result.requestId).toEqual(expect.any(String));
      expect(result).not.toHaveProperty("decisionStage");
      expect(result).not.toHaveProperty("lock");
      expect(trace).toHaveBeenCalledWith({
        kind: "request",
        method: "orchestration.worker",
        operation: "worker_send",
        durationMs: expect.any(Number),
        stage: "worker-control",
        decisionStage: stage,
        requestFingerprint: controlRequestFingerprint(result.requestId),
        outcome: "refused",
        reason: "session-open-elsewhere",
        ...(stage !== "native" && { lock: facts }),
      });
    },
  );

  it("correlates concurrent Antigravity dispatch refusals and scoped receipt evidence", async () => {
    const root = directory();
    const diagnostics = runtimeActivity.startLocalRuntimeDiagnostics(root);
    cleanups.push(() => diagnostics.close());
    const sessionIds = ["fixture-default", "fixture-shared"];
    const ready = Promise.withResolvers<void>();
    let arrived = 0;
    const seenByHost: string[] = [];
    const live: LaneHost["live"] = async (sessionId, intent) => {
      if (intent === "send") {
        if (++arrived === 2) ready.resolve();
        await ready.promise;
        traceAntigravityAdmission({ stage: "initial-live", result: "read" }, performance.now());
      }
      return {
        sessionId,
        workspaceId: "w1",
        status: "idle",
        revision: 3,
        runtimeBootId: "boot",
        sendEnabled: true,
        approvals: [],
        questions: [],
      };
    };
    const { lanes } = host({
      antigravityAcpEnabled: true,
      session: (id) =>
        sessionIds.includes(id) ? { agent: "antigravity", workspaceId: "w1", title: null } : null,
      managed: async () => true,
      live,
      control: async ({ requestId, sessionId }) => {
        seenByHost.push(requestId);
        const result = sessionId === sessionIds[0] ? "external-writer" : "process-table-unverified";
        for (let i = 0; i < 2; i++)
          traceAntigravityAdmission(
            { stage: "writer-evidence", result, check: "eligibility" },
            performance.now(),
          );
        traceAntigravityAdmission(
          { stage: "writer-evidence", result, check: "dispatch-check" },
          performance.now(),
        );
        return {
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "session-open-elsewhere",
        };
      },
    });
    const orchestration = service(lanes, root, "boot-1", undefined, () => true);
    await orchestration.assignWorkers({ ...OWNER, workers: sessionIds });
    const replies = (
      await Promise.all(
        ["worker-1", "worker-2"].map((worker) =>
          orchestration.call(LEAD, "worker_send", { worker, text: "private synthetic prompt" }),
        ),
      )
    ).map(parse);
    expect(replies).toEqual(
      replies.map(() =>
        expect.objectContaining({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "session-open-elsewhere",
          requestId: expect.any(String),
        }),
      ),
    );
    expect(new Set(seenByHost)).toEqual(new Set(replies.map(({ requestId }) => requestId)));
    for (const [index, reply] of replies.entries()) {
      expect(
        parse(
          await orchestration.call(LEAD, "worker_read", {
            worker: `worker-${index + 1}`,
            requestId: reply.requestId,
          }),
        ),
      ).toMatchObject({
        receipt: { requestId: reply.requestId, controlOutcome: "not-dispatched" },
      });
    }
    await diagnostics.close();
    const contents = localRuntimeTracePaths(root)
      .map((file) => {
        try {
          return readFileSync(file, "utf8");
        } catch {
          return "";
        }
      })
      .join("");
    expect(contents).not.toContain("private synthetic prompt");
    for (const requestId of seenByHost) expect(contents).not.toContain(requestId);
    const rows = contents
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row));
    for (const [index, reply] of replies.entries()) {
      const events = rows.filter(
        (row) =>
          row.kind === "antigravity-worker-admission" &&
          row.requestFingerprint === controlRequestFingerprint(reply.requestId),
      );
      expect(events.map(({ stage, result, check }) => [stage, result, check])).toEqual([
        ["initial-live", "read", undefined],
        [
          "writer-evidence",
          index === 0 ? "external-writer" : "process-table-unverified",
          "eligibility",
        ],
        [
          "writer-evidence",
          index === 0 ? "external-writer" : "process-table-unverified",
          "dispatch-check",
        ],
      ]);
      expect(rows).toContainEqual(
        expect.objectContaining({
          kind: "request",
          method: "orchestration.worker",
          operation: "worker_send",
          stage: "worker-control",
          reason: "session-open-elsewhere",
          requestFingerprint: controlRequestFingerprint(reply.requestId),
        }),
      );
      expect(rows).toContainEqual(
        expect.objectContaining({
          kind: "control-delivery",
          stage: "worker-receipt",
          state: "not-dispatched",
          evidence: "orchestration-refusal",
          requestFingerprint: controlRequestFingerprint(reply.requestId),
        }),
      );
    }
  });

  it.each(["worker_send", "worker_stop"] as const)(
    "preserves and records the unknown phase without exposing an exception from %s",
    async (name) => {
      const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
      cleanups.push(() => trace.mockRestore());
      const control = vi.fn(async () => {
        throw new Error("synthetic private exception");
      });
      const { lanes, lives } = host({ control });
      const orchestration = service(lanes);
      await assignWorker(orchestration);
      if (name === "worker_stop")
        lives.set(WORKER, { status: "running", turnId: "current", stopEnabled: true });
      const result = await orchestration.call(LEAD, name, { worker: "worker-1", text: "task" });
      expect(parse(result)).toMatchObject({
        accepted: false,
        requestId: expect.any(String),
        controlOutcome: "unknown",
        outcome: "unknown",
        reason: "control-outcome-unconfirmed",
      });
      expect(result.text).not.toContain("synthetic private exception");
      expect(control).toHaveBeenCalledTimes(1);
      expect(trace).toHaveBeenCalledExactlyOnceWith({
        kind: "request",
        method: "orchestration.worker",
        operation: name,
        durationMs: expect.any(Number),
        stage: "worker-control",
        outcome: "unknown",
        reason: "control-outcome-unconfirmed",
      });
    },
  );

  it("records a pre-dispatch failure without exposing uncatalogued errors", async () => {
    const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
    cleanups.push(() => trace.mockRestore());
    const { lanes, calls } = host();
    const orchestration = service(lanes);
    await assignWorker(orchestration);
    const registry = vi.spyOn(orchestration.registry, "get").mockImplementationOnce(() => {
      throw new Error("fixture index under /private/path");
    });
    cleanups.push(() => registry.mockRestore());
    const refused = await orchestration.call(LEAD, "worker_send", {
      worker: "worker-1",
      text: "task",
    });
    expect(parse(refused)).toEqual({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "request_failed",
    });
    expect(calls).toHaveLength(0);
    expect(trace).toHaveBeenCalledExactlyOnceWith({
      kind: "request",
      method: "orchestration.worker",
      operation: "worker_send",
      durationMs: expect.any(Number),
      stage: "worker-control",
      outcome: "refused",
      reason: "request_failed",
    });
  });

  it("distinguishes missing Worker write arguments from an unassigned Worker in MCP", async () => {
    const { lanes, calls } = host();
    const orchestration = service(lanes);
    await assignWorker(orchestration);
    const endpoint = await openLeadEndpoint({
      serverName: "agentkib_workers",
      instructions: "Isolated fixture",
      tools: orchestration.tools(),
      call: (name, input, callerWait) => orchestration.call(LEAD, name, input, { callerWait }),
    });
    expect(endpoint.validateToolInput("worker_list", {})).toBe(true);
    expect(endpoint.validateToolInput("worker_list", { scope: "future" })).toBe(false);
    expect(
      endpoint.validateToolInput("worker_send", { worker: "fixture", text: "synthetic" }),
    ).toBe(true);
    expect(endpoint.validateToolInput("worker_send", { worker: "fixture" })).toBe(false);
    expect(endpoint.validateToolInput("worker_other", {})).toBe(false);
    cleanups.push(() => endpoint.close());
    const client = new Client({ name: "required-worker-arguments", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url)));
    cleanups.push(() => client.close());

    const invalid = { reason: "invalid-request" };
    const unassigned = { reason: "worker-not-assigned" };
    const cases = [
      ["worker_send", { text: "next task" }, { ...invalid, reasonDetail: "invalid-worker" }],
      ["worker_send", { worker: "worker-1" }, { ...invalid, reasonDetail: "missing-text" }],
      ["worker_send", { worker: "worker-99", text: "next task" }, unassigned],
      ["worker_stop", {}, { ...invalid, reasonDetail: "invalid-worker" }],
      ["worker_stop", { worker: "worker-99" }, unassigned],
      ["worker_restart", {}, { ...invalid, reasonDetail: "invalid-worker" }],
      ["worker_restart", { worker: "worker-99" }, unassigned],
    ] as const;
    for (const [name, args, expected] of cases) {
      const result = await client.callTool({ name, arguments: args });
      const description = JSON.stringify({ name, args });
      expect.soft(result.isError, description).toBe(true);
      expect.soft(parse(result.content[0]), description).toEqual({
        accepted: false,
        controlOutcome: "not-dispatched",
        ...expected,
      });
    }
    expect(calls).toEqual([]);
  });

  it("keeps a timed-out MCP caller retired after the tool returns", async () => {
    const { lanes } = host();
    const entered = Promise.withResolvers<LeadCallerWait | undefined>();
    const release = Promise.withResolvers<void>();
    const notified = Promise.withResolvers<void>();
    const endpoint = await openLeadEndpoint({
      serverName: "agentkib_workers",
      instructions: "Isolated fixture",
      tools: service(lanes).tools(),
      call: async (_name, _input, callerWait?: LeadCallerWait) => {
        entered.resolve(callerWait);
        await release.promise;
        return { text: "{}" };
      },
    });
    cleanups.push(() => endpoint.close());
    const client = new Client({ name: "caller-wait-fixture", version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(endpoint.url));
    const send = transport.send.bind(transport);
    transport.send = async (message: { method?: string }, options?: unknown) => {
      await send(message, options);
      if (message.method === "notifications/cancelled") notified.resolve();
    };
    await client.connect(transport);
    cleanups.push(
      () => client.close(),
      () => release.resolve(),
    );
    const rejected = expect(
      client.callTool(
        { name: "worker_send", arguments: { worker: "worker-1", text: "task" } },
        undefined,
        { timeout: 1_000 },
      ),
    ).rejects.toThrow("Request timed out");
    const callerWait = await entered.promise;
    const initiallyAbandoned = callerWait?.abandoned();
    await rejected;
    await notified.promise;
    expect(initiallyAbandoned).toBe(false);
    expect(callerWait?.abandoned()).toBe(true);
    expect(() => callerWait!.assertWaiting()).toThrow("lead-unavailable");
    release.resolve();
    await client.ping();
    expect(callerWait?.abandoned()).toBe(true);
    expect(() => callerWait!.assertWaiting()).toThrow("lead-unavailable");
  });

  it("records a lost MCP write result separately from a read failure", async () => {
    const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
    cleanups.push(() => trace.mockRestore());
    const { lanes } = host();
    const endpoint = await openLeadEndpoint({
      serverName: "agentkib_workers",
      instructions: "Isolated fixture",
      tools: service(lanes).tools(),
      call: async () => {
        throw new Error("private tool transport failure");
      },
    });
    cleanups.push(() => endpoint.close());
    const client = new Client({ name: "result-fixture", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url)));
    cleanups.push(() => client.close());
    const args = { worker: "worker-1" };
    const read = await client.callTool({ name: "worker_settings", arguments: args });
    const write = await client.callTool({
      name: "worker_settings",
      arguments: { ...args, role: null },
    });
    expect(parse(read.content[0])).toEqual({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-probe-failed",
    });
    expect(parse(write.content[0])).toEqual({
      accepted: false,
      controlOutcome: "unknown",
      outcome: "unknown",
      reason: "control-outcome-unconfirmed",
    });
    expect(trace).toHaveBeenCalledExactlyOnceWith({
      kind: "request",
      method: "orchestration.worker",
      operation: "worker_settings",
      durationMs: expect.any(Number),
      stage: "worker-transport",
      outcome: "unknown",
      reason: "control-outcome-unconfirmed",
    });
  });

  it.each(["send", "stop"])(
    "only reconciles a receipt with the original operation (%s)",
    async (receiptOperation) => {
      const root = directory();
      const { lanes } = host({
        control: async ({ requestId, runtimeBootId }) => {
          const db = openManagedLedger(root, true)!;
          try {
            db.prepare(
              "INSERT INTO managed_commands (request_id,session_id,fingerprint,phase,result,evidence,device_id,claim_version) VALUES (?,?,?,'resolved',?,?,?,1)",
            ).run(
              String(requestId),
              WORKER,
              "fixture",
              JSON.stringify({ accepted: true, requestId, sessionId: WORKER, runtimeBootId }),
              JSON.stringify({ operation: receiptOperation, workspaceId: "w1", runtimeBootId }),
              DEVICE,
            );
          } finally {
            db.close();
          }
          throw new Error("fixture acknowledgement lost");
        },
      });
      const orchestration = service(lanes, root);
      await assignWorker(orchestration);
      const result = parse(
        await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "task" }),
      );
      expect(result).toMatchObject({
        accepted: receiptOperation === "send",
        operation: "send",
        controlOutcome: receiptOperation === "send" ? "accepted" : "unknown",
      });
    },
  );

  it("reports read failure per Worker and backfills the same turn only once after recovery", async () => {
    const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
    cleanups.push(() => trace.mockRestore());
    const { lanes } = host({ managed: async () => true });
    const normalLive = lanes.live;
    let failing = true;
    lanes.live = async (id) => {
      if (failing && id === WORKER) throw new Error("fixture live read failed");
      return normalLive(id);
    };
    lanes.events = async (id) => {
      if (id === WORKER) throw new Error("fixture history read failed");
      return [];
    };
    const orchestration = service(lanes);
    await orchestration.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
    const startedAt = Date.now() + 1_000;
    lanes.endedTurns = async (id) => {
      if (failing && id === WORKER) throw new Error("fixture turn scan failed");
      return [
        {
          turnId: "original",
          outcome: "completed",
          startedAt: new Date(startedAt).toISOString(),
          endedAt: new Date(startedAt + 1_000).toISOString(),
          replyText: "recorded",
        },
      ];
    };
    expect(parse(await orchestration.call(LEAD, "worker_list", {})).workers).toMatchObject([
      { status: "unavailable", reason: "worker-probe-failed" },
      { status: "idle" },
    ]);
    expect(
      parse(await orchestration.call(LEAD, "worker_read", { worker: "worker-1" })),
    ).toMatchObject({ reason: "worker-probe-failed", repliesReason: "worker-history-read-failed" });
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "task" })),
    ).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "worker-not-controllable",
      reasonDetail: "worker-probe-failed",
    });
    expect(
      parse(await orchestration.call(LEAD, "worker_settings", { worker: "worker-1" })),
    ).toMatchObject({
      controlOutcome: "not-dispatched",
      reason: "worker-not-controllable",
      reasonDetail: "worker-probe-failed",
    });
    await orchestration.catchUp(startedAt + 62_000);
    expect(orchestration.status(LEAD)?.lanes.map((lane) => lane.reportedTurns)).toEqual([
      [],
      ["original"],
    ]);
    expect(trace.mock.calls.map(([event]) => event)).toContainEqual(
      expect.objectContaining({
        kind: "request",
        method: "orchestration.worker",
        stage: "worker-turn-scan",
        outcome: "failed",
        reason: "worker-history-read-failed",
        durationMs: expect.any(Number),
        session: WORKER,
        workspaceId: "w1",
      }),
    );
    failing = false;
    await orchestration.catchUp(startedAt + 62_000);
    await orchestration.catchUp(startedAt + 62_000);
    expect(orchestration.status(LEAD)?.lanes.map((lane) => lane.reportedTurns)).toEqual([
      ["original"],
      ["original"],
    ]);
  });
});

describe("Project Agent workspace-scoped overview", () => {
  it("projects Worker metadata and attributed report counts to authorized assignments", async () => {
    const { lanes, lives } = host({ managed: async () => true });
    const sessions = new Map([
      [WORKER, { agent: "codex", workspaceId: "w1", title: "Visible title" }],
      ["foreign", { agent: "codex", workspaceId: "w2", title: "Other workspace title" }],
      ["moved", { agent: "codex", workspaceId: "w9", title: "Moved Worker title" }],
      ["stale-live", { agent: "codex", workspaceId: "w9", title: "Stale live title" }],
    ]);
    const indexedSession = lanes.session;
    lanes.session = (id) => sessions.get(id) ?? indexedSession(id);
    const live = vi.spyOn(lanes, "live");
    const orchestration = service(lanes);
    await orchestration.assignWorkers({ ...OWNER, workers: [...sessions.keys()] });
    sessions.get("foreign")!.workspaceId = "w1";
    sessions.get("moved")!.workspaceId = "w2";
    lives.set("stale-live", { status: "running", workspaceId: "w2" });
    seedLeadFixture(orchestration.registry, LEAD, (lead) => {
      for (const lane of lead.lanes) lane.title = sessions.get(lane.sessionId)!.title;
      const [visible, foreign, moved] = lead.lanes;
      visible!.lastReport = { at: "2026-11-27T08:00:00Z", preview: "visible report" };
      lead.pendingReports = ["visible", "foreign", "old"];
      lead.pendingReportParts = [
        [{ text: "visible", sourceLaneIds: [visible!.id] }],
        [{ text: "foreign", sourceLaneIds: [foreign!.id] }],
        null,
      ];
      lead.reportDeliveries = [
        { reportId: "visible", text: "visible", sourceLaneIds: [visible!.id] },
        { reportId: "mixed", text: "mixed", sourceLaneIds: [visible!.id, foreign!.id] },
        { reportId: "moved", text: "moved", quitLaneId: moved!.id },
        { reportId: "old", text: "old" },
      ];
    });
    expect(await orchestration.overview(LEAD, "w1", ["w1", "w9"])).toMatchObject({
      scope: { workspaceIds: ["w1"] },
      workers: [
        { sessionId: WORKER, title: "Visible title", lastReportAt: "2026-11-27T08:00:00Z" },
      ],
      pendingReports: 2,
    });
    expect(live.mock.calls.map(([id]) => id)).toEqual([WORKER, "stale-live"]);
    expect(await orchestration.overview(LEAD, "w1")).toMatchObject({
      scope: { workspaceIds: ["w1", "w2", "w9"] },
      workers: [...sessions.keys()].map((sessionId) => expect.objectContaining({ sessionId })),
      pendingReports: 7,
    });
    live.mockClear();
    expect(await orchestration.overview(LEAD, "w1", ["w2"])).toBeNull();
    expect(live).not.toHaveBeenCalled();
  });

  it("drops a Worker reassigned while live state is being read", async () => {
    const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
    const { lanes } = host({ live: () => promise });
    const orchestration = service(lanes);
    await assignWorker(orchestration);
    const overview = orchestration.overview(LEAD, "w1", ["w1"]);
    await orchestration.removeWorker(LEAD, WORKER);
    await assignWorker(orchestration);
    resolve({ status: "running", workspaceId: "w1" });
    expect(await overview).toMatchObject({ workers: [] });
  });
});

describe("Worker roles", () => {
  const worker = { worker: "worker-1" };
  const role = { label: "Release", description: "Run checks. Leave publishing to the user." };

  it("persists role edits and exposes them across a restart without changing the task or device", async () => {
    const { lanes } = host();
    const root = directory();
    const before = service(lanes, root);
    await assignWorker(before);
    const sent = parse(
      await before.call(LEAD, "worker_send", {
        ...worker,
        text: "Check the branch",
        title: "Checks",
      }),
    );
    before.registry.taskStarted(WORKER, sent.requestId);
    expect(parse(await before.call(LEAD, "worker_read", worker))).not.toHaveProperty("role");
    expect(() => before.setWorkerRole(LEAD, WORKER, role, ["w2"], "w1")).toThrow(
      "workspace_not_authorized",
    );
    before.setWorkerRole(LEAD, WORKER, role, ["w1"], "w1");
    const userRole = { ...role, updatedBy: "user", updatedAt: expect.any(String) };
    expect(await before.overview(LEAD, "w1", ["w1"])).toMatchObject({
      workers: [{ sessionId: WORKER, title: "Checks", role: userRole }],
      roleChanges: [
        {
          workerSessionId: WORKER,
          roleLabel: role.label,
          updatedBy: "user",
          updatedAt: expect.any(String),
        },
      ],
    });
    await before.close();

    const after = service(lanes, root, "after-role-change");
    expect(parse(await after.call(LEAD, "worker_list", {})).workers).toMatchObject([
      { ...worker, title: "Checks", role: userRole },
    ]);
    expect(parse(await after.call(LEAD, "worker_read", worker))).toMatchObject({
      title: "Checks",
      role: userRole,
    });
    const changed = { ...role, label: "Validation" };
    expect(
      parse(await after.call(LEAD, "worker_settings", { ...worker, role: changed })),
    ).toMatchObject({ accepted: true, role: { ...changed, updatedBy: "project-agent" } });
    expect(after.status(LEAD)?.deviceId).toBe(DEVICE);
    expect(parse(await after.call(LEAD, "worker_settings", { ...worker, role: null }))).toEqual({
      accepted: true,
      role: null,
    });
    expect(await after.overview(LEAD, "w1", ["w1"])).toMatchObject({
      workers: [{ title: "Checks" }],
      roleChanges: [
        { updatedBy: "user", roleLabel: role.label },
        { updatedBy: "project-agent", roleLabel: changed.label },
        { updatedBy: "project-agent", roleLabel: null },
      ],
    });
    expect(parse(await after.call(LEAD, "worker_read", worker))).not.toHaveProperty("role");
  });

  it("keeps delegation guards and imports no actor or model settings with a role edit", async () => {
    const { lanes } = host();
    const orchestration = service(lanes);
    await assignWorker(orchestration);
    for (const extra of [
      { role: { ...role, updatedBy: "user" } },
      { role, modelId: "other" },
      { role: { ...role, label: "bad\nlabel" } },
    ])
      expect(
        parse(await orchestration.call(LEAD, "worker_settings", { ...worker, ...extra })),
      ).toMatchObject({ accepted: false, reason: "invalid_input" });
    expect(orchestration.status(LEAD)?.records.some(({ kind }) => kind === "worker-role")).toBe(
      false,
    );
    orchestration.pause(LEAD);
    expect(
      parse(await orchestration.call(LEAD, "worker_settings", { ...worker, role })),
    ).toMatchObject({ accepted: false, reason: "delegation-paused" });
    orchestration.setWorkerRole(LEAD, WORKER, role, ["w1"], "w1");
    expect(orchestration.status(LEAD)?.paused).toBe(true);
    expect(parse(await orchestration.call(LEAD, "worker_read", worker))).toMatchObject({
      role: { ...role, updatedBy: "user" },
    });
    const session = lanes.session;
    lanes.session = (id) => (id === WORKER ? { ...session(id)!, workspaceId: "w2" } : session(id));
    expect(() => orchestration.setWorkerRole(LEAD, WORKER, null, ["w1", "w2"], "w1")).toThrow(
      "workspace_not_authorized",
    );
  });

  it("continues an interrupted work turn with a new user send and does not replay an unknown receipt", async () => {
    const personSend = vi.fn(async () => ({ accepted: false, controlOutcome: "unknown" }));
    const { lanes, lives } = host({
      control: async () => ({ accepted: false, controlOutcome: "unknown" }),
      personSend,
      continuationResult: async () => ({
        source: "agentkib",
        freshness: "current",
        status: "unread",
        version: "native",
        latestResult: {
          id: "result",
          turnId: "old-turn",
          itemId: null,
          outcome: "failed",
          completedAt: null,
        },
        firstUnread: null,
      }),
    });
    const orchestration = service(lanes);
    await assignWorker(orchestration);
    lives.set(WORKER, { ...(await lanes.live(WORKER)), workerContinuationSupported: true });
    const previous = parse(
      await orchestration.call(LEAD, "worker_send", { ...worker, text: "Previous instructions" }),
    );
    orchestration.workerTaskStarted(WORKER, previous.requestId, "old-turn");
    const allowed = vi.fn();
    const run = (options = {}) =>
      orchestration.continueWorker(
        LEAD,
        WORKER,
        "person-device",
        {
          requestId: "b617e326-3733-4646-8081-fee66e83e13c",
          turnId: "old-turn",
          runtimeBootId: "boot",
          locale: "zh-CN",
          ...options,
        },
        allowed,
      );
    expect((await orchestration.overview(LEAD))?.workers).toMatchObject([{ continuation: null }]);
    expect(await run({ turnId: "another-turn" })).toMatchObject({
      controlOutcome: "not-dispatched",
    });
    expect(await run({ runtimeBootId: "previous-boot" })).toMatchObject({
      controlOutcome: "not-dispatched",
    });
    orchestration.pause(LEAD, "user-paused");
    expect(await run()).toMatchObject({ controlOutcome: "not-dispatched" });
    orchestration.resume(LEAD, DEVICE);
    const live = await lanes.live(WORKER);
    lives.set(WORKER, {
      ...live,
      workerQueue: { paused: true, requiresResume: true, reason: "usage-limit", canQueue: false },
    });
    expect(await run()).toMatchObject({ controlOutcome: "not-dispatched" });
    lives.set(WORKER, live);
    expect(personSend).not.toHaveBeenCalled();
    expect(await run()).toMatchObject({ controlOutcome: "unknown" });
    expect(await run()).toMatchObject({ controlOutcome: "unknown" });
    expect(await run({ requestId: randomUUID() })).toMatchObject({
      controlOutcome: "unknown",
    });
    expect(personSend).not.toHaveBeenCalled();
  });

  it.each([
    "not-dispatched",
    "unknown",
    "accepted",
    "wrong-session",
    "wrong-operation",
    "implicit",
  ] as const)(
    "only releases an unknown continuation after its exact refused receipt (%s)",
    async (settlement) => {
      const root = directory();
      const requestId = randomUUID();
      const deviceId = "person-device";
      const personSend = vi
        .fn<LaneHost["control"]>()
        .mockImplementationOnce(async () => {
          claimManagedCommand(
            root,
            requestId,
            settlement === "wrong-session" ? "other-session" : WORKER,
            "fixture-fingerprint",
            deviceId,
            { operation: settlement === "wrong-operation" ? "steer" : "send" },
          );
          return { accepted: false, controlOutcome: "unknown" };
        })
        .mockResolvedValue({ accepted: true, controlOutcome: "accepted" });
      const { lanes, calls, lives } = host({
        personSend,
        continuationResult: async () => ({
          source: "agentkib",
          freshness: "current",
          status: "read",
          version: "native",
          latestResult: {
            id: "result",
            turnId: "interrupted",
            itemId: null,
            outcome: "failed",
            completedAt: null,
          },
          firstUnread: null,
        }),
      });
      const before = service(lanes, root, "old-host");
      await assignWorker(before);
      lives.set(WORKER, { ...(await lanes.live(WORKER)), workerContinuationSupported: true });
      await before.call(LEAD, "worker_send", { ...worker, text: "Previous task" });
      before.workerTaskStarted(WORKER, String(calls.at(-1)!.requestId), "interrupted");
      const run = (orchestration: OrchestrationService, id: string, device = deviceId) =>
        orchestration.continueWorker(
          LEAD,
          WORKER,
          device,
          {
            requestId: id,
            turnId: "interrupted",
            runtimeBootId: "boot",
          },
          () => {},
        );
      expect(await run(before, requestId)).toMatchObject({ controlOutcome: "unknown" });
      expect(await run(before, randomUUID())).toMatchObject({ controlOutcome: "not-dispatched" });
      await before.close();

      const outcome =
        settlement === "unknown" || settlement === "accepted" ? settlement : "not-dispatched";
      finishManagedCommand(root, requestId, {
        requestId,
        sessionId: settlement === "wrong-session" ? "other-session" : WORKER,
        accepted: outcome === "accepted",
        completed: false,
        ...(settlement === "implicit" ? {} : { controlOutcome: outcome }),
      });
      const after = service(lanes, root, "new-host");
      const released = settlement === "not-dispatched";
      expect(await run(after, randomUUID(), "another-device")).toMatchObject({
        accepted: released,
        controlOutcome: released ? "accepted" : "not-dispatched",
      });
      if (released) {
        expect(await run(after, requestId)).toMatchObject({
          requestId,
          accepted: false,
          controlOutcome: "not-dispatched",
        });
        expect(await run(after, randomUUID())).toMatchObject({ controlOutcome: "not-dispatched" });
      }
      expect(personSend).toHaveBeenCalledTimes(released ? 2 : 1);
    },
  );

  it.each([
    { agent: "claude-code", sessionId: "claude-other", devices: [DEVICE, DEVICE] },
    { agent: "codex", sessionId: WORKER, devices: [DEVICE, "phone"] },
  ])(
    "sends only one native Continue for concurrent $agent requests",
    async ({ sessionId, devices }) => {
      const root = directory();
      const native = path.join(root, "native-inputs.jsonl");
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const firstInput = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const personSend = vi.fn(async ({ requestId, text }: Record<string, unknown>) => {
        appendFileSync(native, JSON.stringify({ requestId, text }) + "\n");
        firstInput.resolve();
        await finish.promise;
        return { accepted: true, controlOutcome: "accepted" };
      });
      // Both calls see the interrupted turn. Hold both while they fetch the same evidence.
      const continuationResult: NonNullable<LaneHost["continuationResult"]> = async () => {
        entered.resolve();
        await release.promise;
        return {
          source: "agentkib",
          freshness: "current",
          status: "read",
          version: "native",
          latestResult: {
            id: "old-result",
            outcome: "failed",
            turnId: "old-turn",
            itemId: null,
            completedAt: null,
          },
          firstUnread: null,
        };
      };
      const { lanes, calls, lives } = host({
        personSend,
        continuationResult,
        managed: async () => true,
      });
      const orchestration = service(lanes, root);
      await assignWorker(orchestration, sessionId);
      lives.set(sessionId, { ...(await lanes.live(sessionId)), workerContinuationSupported: true });
      const lane = orchestration.status(LEAD)!.lanes[0]!;
      await orchestration.call(LEAD, "worker_send", { worker: lane.name, text: "Prior task" });
      orchestration.workerTaskStarted(sessionId, String(calls.at(-1)!.requestId), "old-turn");

      const start = (device: string) =>
        orchestration.continueWorker(
          LEAD,
          sessionId,
          device,
          {
            requestId: randomUUID(),
            turnId: "old-turn",
            runtimeBootId: "boot",
          },
          () => {},
        );
      const first = start(devices[0]!);
      await entered.promise;
      const sampled = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const claude = devices[0] === devices[1];
      if (claude) {
        const live = lanes.live;
        vi.spyOn(lanes, "live").mockImplementationOnce(async (id) => {
          const snapshot = await live(id);
          sampled.resolve();
          await proceed.promise;
          return snapshot;
        });
      }
      const second = start(devices[1]!);
      if (claude) await sampled.promise;
      release.resolve();
      await firstInput.promise;
      if (claude) {
        finish.resolve();
        expect(await first).toMatchObject({ accepted: true, controlOutcome: "accepted" });
        proceed.resolve();
      }
      try {
        expect(await second).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      } finally {
        finish.resolve();
      }
      expect(await first).toMatchObject({ accepted: true, controlOutcome: "accepted" });
      expect(personSend).toHaveBeenCalledOnce();
      expect(
        readFileSync(native, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line).text),
      ).toEqual(["Continue"]);
    },
  );

  it("stores only the current continuation claim in the lane without changing SQLite schema", async () => {
    const root = directory();
    const { lanes } = host();
    const orchestration = service(lanes, root);
    await assignWorker(orchestration);
    const original = randomUUID();
    const first = randomUUID();
    const retry = randomUUID();
    const next = randomUUID();
    const laneId = orchestration.registry.leadOfLane(WORKER)!.lane.id;
    const withLedger = <T>(fn: (database: ReturnType<typeof openManagedLedger>) => T): T => {
      const database = openManagedLedger(root);
      try {
        return fn(database);
      } finally {
        database.close();
      }
    };
    const schema = () =>
      withLedger((database) =>
        database.prepare("SELECT name, sql FROM sqlite_schema ORDER BY name").all(),
      );
    const before = schema();
    orchestration.registry.rememberWorkerTask(LEAD, laneId, original);
    orchestration.workerTaskStarted(WORKER, original, "original-turn");
    expect(
      orchestration.registry.claimWorkerContinuation(LEAD, laneId, first, "original-turn"),
    ).toBe(true);
    expect(schema()).toEqual(before);
    const reopened = new LeadRegistry(root, "reopened");
    expect(reopened.leadOfLane(WORKER)?.lane.continuationClaim).toEqual({
      previousRequestId: original,
      requestId: first,
    });
    expect(reopened.hasWorkerContinuation(LEAD, laneId, first)).toBe(true);
    expect(reopened.claimWorkerContinuation(LEAD, laneId, retry, "original-turn")).toBe(false);
    reopened.discardUnstartedWorkerTask(LEAD, laneId, first);
    expect(reopened.claimWorkerContinuation(LEAD, laneId, retry, "original-turn")).toBe(true);
    expect(reopened.taskStarted(WORKER, retry, "interrupted-continuation")).toBe(true);
    expect(
      orchestration.registry.claimWorkerContinuation(
        LEAD,
        laneId,
        next,
        "interrupted-continuation",
      ),
    ).toBe(true);
    expect(reopened.leadOfLane(WORKER)?.lane.continuationClaim).toEqual({
      previousRequestId: retry,
      requestId: next,
    });
    expect(schema()).toEqual(before);
  });

  it("does not read a result before a task starts or resume a normally ended Claude task", async () => {
    const continuationResult = vi.fn(async () => ({
      source: "agentkib" as const,
      freshness: "current" as const,
      status: "read" as const,
      version: "native",
      latestResult: {
        id: "result",
        turnId: "normal-turn",
        itemId: null,
        outcome: "ended" as const,
        completedAt: "2026-12-03T08:00:00Z",
      },
      firstUnread: null,
    }));
    const personSend = vi.fn();
    const { lanes, calls, lives } = host({
      continuationResult,
      personSend,
      managed: async () => true,
    });
    const orchestration = service(lanes);
    await orchestration.assignWorkers({ ...OWNER, workers: ["claude-other"] });
    lives.set("claude-other", {
      status: "idle",
      runtimeBootId: "boot",
      revision: 3,
      sendEnabled: true,
      workerContinuationSupported: true,
    });
    const overview = () => orchestration.overview(LEAD);
    expect((await overview())?.workers).toMatchObject([{ continuation: null }]);
    const lane = orchestration.status(LEAD)!.lanes[0]!;
    await orchestration.call(LEAD, "worker_send", { worker: lane.name, text: "Review" });
    expect((await overview())?.workers).toMatchObject([{ continuation: null }]);
    expect(continuationResult).not.toHaveBeenCalled();
    orchestration.workerTaskStarted(lane.sessionId, String(calls.at(-1)!.requestId), "normal-turn");
    expect((await overview())?.workers).toMatchObject([{ continuation: null }]);
    expect(continuationResult).toHaveBeenCalledExactlyOnceWith(lane.sessionId);
    expect(
      await orchestration.continueWorker(
        LEAD,
        lane.sessionId,
        DEVICE,
        { requestId: randomUUID(), turnId: "normal-turn", runtimeBootId: "boot" },
        () => {},
      ),
    ).toMatchObject({ controlOutcome: "not-dispatched" });
    expect(personSend).not.toHaveBeenCalled();
  });

  it("does not let an old lane unknown fence block a new lane continuation", async () => {
    const root = directory();
    const continuationResult = vi.fn(async () => ({
      source: "agentkib" as const,
      freshness: "current" as const,
      status: "read" as const,
      version: "native",
      latestResult: {
        id: "result",
        turnId: "new-turn",
        itemId: null,
        outcome: "failed" as const,
        completedAt: "2026-12-03T08:00:00Z",
      },
      firstUnread: null,
    }));
    const personSend = vi.fn();
    const { lanes, lives } = host({
      personSend,
      continuationResult,
      control: async (request) => {
        claimManagedCommand(root, String(request.requestId), WORKER, "worker-input", DEVICE, {
          operation: "send",
          executionMode: "codex-managed",
          workspaceId: "w1",
          runtimeBootId: "boot",
        });
        return { accepted: false, controlOutcome: "unknown" };
      },
    });
    const orchestration = service(lanes, root);
    await assignWorker(orchestration);
    lives.set(WORKER, { ...(await lanes.live(WORKER)), workerContinuationSupported: true });
    const oldLane = orchestration.status(LEAD)!.lanes[0]!;
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { worker: oldLane.name, text: "old" })),
    ).toMatchObject({ controlOutcome: "unknown" });

    orchestration.removeWorker(LEAD, WORKER);
    await assignWorker(orchestration);
    const newLane = orchestration.status(LEAD)!.lanes[0]!;
    const requestId = randomUUID();
    orchestration.registry.rememberWorkerTask(LEAD, newLane.id, requestId);
    orchestration.workerTaskStarted(WORKER, requestId, "new-turn");

    expect((await orchestration.overview(LEAD))?.workers).toMatchObject([
      { continuation: { turnId: "new-turn", runtimeBootId: "boot" } },
    ]);
    expect(continuationResult).toHaveBeenCalledWith(newLane.sessionId);
    expect(personSend).not.toHaveBeenCalled();
  });

  it("offers continuation across a host restart only for the most recent proven native input", async () => {
    let nativeTurn = "old-start";
    const events = vi.fn(async () => [{ kind: "user-message", turn_id: nativeTurn }]);
    const continuationResult = vi.fn(
      async () =>
        ({
          source: "agentkib",
          freshness: "current",
          status: "read",
          version: "native",
          latestResult: {
            id: "last-result",
            turnId: "older-completed",
            itemId: null,
            outcome: "completed",
            completedAt: "2026-01-01T00:00:00Z",
          },
          firstUnread: null,
        }) satisfies Awaited<ReturnType<NonNullable<LaneHost["continuationResult"]>>>,
    );
    const { lanes, calls, lives } = host({
      personSend: async () => ({ accepted: true, controlOutcome: "accepted" }),
      events: async () => {
        throw new Error("Unexpected native history request");
      },
      workerEvidenceEvents: events,
      continuationResult,
    });
    const root = directory();
    const before = service(lanes, root, "earlier-boot");
    await assignWorker(before);
    lives.set(WORKER, { ...(await lanes.live(WORKER)), workerContinuationSupported: true });
    await before.call(LEAD, "worker_send", { ...worker, text: "Prior task" });
    before.workerTaskStarted(WORKER, String(calls.at(-1)!.requestId), "old-start");
    expect((await before.overview(LEAD))?.workers).toMatchObject([{ continuation: null }]);
    expect(events).not.toHaveBeenCalled();
    await before.close();
    lives.set(WORKER, { ...(await lanes.live(WORKER)), runtimeBootId: "new-boot" });
    const after = service(lanes, root, "new-boot");
    for (const overview of await Promise.all([after.overview(LEAD), after.overview(LEAD)]))
      expect(overview?.workers).toMatchObject([
        { continuation: { turnId: "old-start", runtimeBootId: "new-boot" } },
      ]);
    expect(events).toHaveBeenCalledExactlyOnceWith(WORKER, 50);
    expect(continuationResult).toHaveBeenCalledTimes(2);
    nativeTurn = "newer-input";
    lives.set(WORKER, { ...(await lanes.live(WORKER)), revision: 4 });
    expect((await after.overview(LEAD))?.workers).toMatchObject([{ continuation: null }]);
    expect(events).toHaveBeenCalledTimes(2);
    expect(continuationResult).toHaveBeenCalledTimes(3);
  });

  it("only omits responsibilities after a native start in the same verified context", async () => {
    const events = [{ id: "anchor", kind: "agent-message" }];
    const { lanes, calls, lives } = host({
      events: async () => {
        throw new Error("Unexpected native history request");
      },
      workerEvidenceEvents: async () => events,
    });
    const orchestration = service(lanes);
    await assignWorker(orchestration);
    const live = {
      status: "idle",
      runtimeBootId: "boot",
      revision: 3,
      turnId: null,
      executionLocation: "agentkib",
      executionMode: "codex-managed",
      workerRoleContextGeneration: "runner-1",
      sendEnabled: true,
    };
    lives.set(WORKER, live);
    orchestration.setWorkerRole(LEAD, WORKER, role);
    const send = async () => {
      await orchestration.call(LEAD, "worker_send", { ...worker, text: "Next task" });
      const { text, requestId } = calls.at(-1)!;
      return { text, requestId: String(requestId) };
    };
    expect((await send()).text).toContain(role.description);
    const full = await send();
    expect(full.text).toContain(role.description);
    orchestration.workerTaskStarted(WORKER, full.requestId, "native-full");
    expect((await send()).text).toBe(
      'Worker role: "Release"\n\nTask from your Project Agent:\nNext task',
    );
    const unconfirmed = await send();
    expect(unconfirmed.text).toContain(role.description);
    orchestration.workerTaskStarted(WORKER, unconfirmed.requestId, "native-next");
    events.push({ id: "compaction", kind: "compaction-boundary" });
    const compacted = await send();
    expect(compacted.text).toContain(role.description);
    orchestration.workerTaskStarted(WORKER, compacted.requestId, "native-compacted");
    lives.set(WORKER, { ...live, workerRoleContextGeneration: "runner-2" });
    expect((await send()).text).toContain(role.description);
  });

  it("adds current role details to each send, queued task and steer while staying inside the native budget", async () => {
    const { lanes, calls, lives } = host();
    const orchestration = service(lanes);
    await assignWorker(orchestration);
    orchestration.setWorkerRole(LEAD, WORKER, role);
    await orchestration.call(LEAD, "worker_send", { ...worker, text: "First task" });
    lives.set(WORKER, { status: "running", runtimeBootId: "boot", revision: 4, turnId: "t1" });
    orchestration.setWorkerRole(LEAD, WORKER, { ...role, label: "Validation" });
    await orchestration.call(LEAD, "worker_send", { ...worker, text: "Next task" });
    await orchestration.call(LEAD, "worker_send", { ...worker, text: "Note", mode: "steer" });
    const refused = await orchestration.call(LEAD, "worker_send", {
      ...worker,
      text: "x".repeat(16_000),
    });
    expect(parse(refused)).toMatchObject({ accepted: false, reason: "invalid-text" });
    expect(calls).toMatchObject([
      {
        operation: "send",
        text: `Worker role: "Release"\n${role.description}\n\nTask from your Project Agent:\nFirst task`,
      },
      {
        operation: "queue-add",
        text: expect.stringMatching(/^Worker role: "Validation".*Next task$/s),
      },
      { operation: "steer", text: expect.stringMatching(/^Worker role: "Validation".*Note$/s) },
    ]);
  });
});

describe("Project Agent worker notice", () => {
  const notice = { text: "Use targeted tests only.", expiresAt: Date.UTC(2026, 11, 2, 19) };
  const worker = { worker: "worker-1" };

  function clock(now = notice.expiresAt - 60_000) {
    const time = vi.spyOn(Date, "now").mockReturnValue(now);
    cleanups.push(() => {
      time.mockRestore();
    });
    return time;
  }

  it("keeps one notice per lead across restart, expires it at the deadline and removes it with the lead", async () => {
    const time = clock();
    const { lanes, calls } = host();
    const root = directory();
    const sendReport = vi.fn(() => true);
    const before = service(lanes, root, "notice-before", sendReport);
    await assignWorker(before);
    expect(await before.overview(LEAD)).not.toHaveProperty("notice");
    const changed = vi.spyOn(before, "delegationChanged");
    expect(parse(await before.call(LEAD, "worker_notice", notice))).toEqual({
      accepted: true,
      notice,
    });
    const latest = { ...notice, text: "Run only the relevant suite." };
    expect(parse(await before.call(LEAD, "worker_notice", latest))).toMatchObject({
      notice: latest,
    });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(await before.overview(LEAD, "w1", ["w1"])).toMatchObject({ notice: latest });
    expect(await before.overview(LEAD, "w1", ["w9"])).toBeNull();
    await before.close();

    const after = service(lanes, root, "notice-after", sendReport);
    const list = () => after.call(LEAD, "worker_list", {}).then(parse);
    expect(await list()).toMatchObject({ notice: latest });
    expect(await after.overview(LEAD)).toMatchObject({ notice: latest });
    time.mockReturnValue(notice.expiresAt);
    expect(await list()).not.toHaveProperty("notice");
    expect(await after.overview(LEAD)).not.toHaveProperty("notice");
    expect(parse(await after.call(LEAD, "worker_notice", { text: null }))).toEqual({
      accepted: true,
      notice: null,
    });
    expect(after.registry.get(LEAD)).not.toHaveProperty("notice");
    await after.call(LEAD, "worker_notice", { ...notice, expiresAt: Date.now() + 1 });
    expect(await after.release(LEAD)).toBe(true);
    await assignWorker(after);
    expect(await list()).not.toHaveProperty("notice");
    expect(calls).toEqual([]);
    expect(sendReport).not.toHaveBeenCalled();
  });

  it("adds only the current notice to real send, queue and steer inputs within the native budget", async () => {
    const time = clock();
    const { lanes, calls, lives } = host();
    const orchestration = service(lanes);
    await assignWorker(orchestration);
    await orchestration.call(LEAD, "worker_notice", notice);
    expect(calls).toEqual([]);
    const send = (text: string, mode?: "steer") =>
      orchestration
        .call(LEAD, "worker_send", { ...worker, text, ...(mode && { mode }) })
        .then(parse);
    const prefix = `Project Agent notice:\n${notice.text}\n\nTask from your Project Agent:\n`;
    const max = 16_000 - prefix.length;
    expect(await send("x".repeat(max + 1))).toMatchObject({
      reason: "invalid-text",
      maxLength: max,
      controlOutcome: "not-dispatched",
    });
    expect(await send("x".repeat(max))).toMatchObject({ accepted: true });

    lives.set(WORKER, { status: "running", revision: 4, runtimeBootId: "boot", turnId: "t1" });
    orchestration.setWorkerRole(LEAD, WORKER, { label: "Review", description: "Check the diff." });
    await send("Next");
    await send("Add details", "steer");
    time.mockReturnValue(notice.expiresAt);
    await send("Keep going", "steer");
    expect(calls).toMatchObject([
      { operation: "send", text: prefix + "x".repeat(max) },
      {
        operation: "queue-add",
        text: `Project Agent notice:\n${notice.text}\n\nWorker role: "Review"\nCheck the diff.\n\nTask from your Project Agent:\nNext`,
      },
      {
        operation: "steer",
        text: `Project Agent notice:\n${notice.text}\n\nWorker role: "Review"\nCheck the diff.\n\nTask from your Project Agent:\nAdd details`,
      },
      {
        operation: "steer",
        text: 'Worker role: "Review"\nCheck the diff.\n\nTask from your Project Agent:\nKeep going',
      },
    ]);
  });

  it("checks announcement limits and lead authorization before changing the record", async () => {
    clock();
    const { lanes, calls } = host();
    const orchestration = service(lanes);
    await assignWorker(orchestration);
    for (const input of [
      {},
      { text: "" },
      { ...notice, text: "x".repeat(301) },
      { ...notice, expiresAt: Date.now() },
      { ...notice, expiresAt: Date.now() + 86_400_001 },
      { ...notice, expiresAt: "tomorrow" },
      { ...notice, worker: "worker-1" },
      { text: null, expiresAt: notice.expiresAt },
    ])
      expect(parse(await orchestration.call(LEAD, "worker_notice", input))).toMatchObject({
        reason: codes.invalidInput,
        controlOutcome: "not-dispatched",
      });
    expect(parse(await orchestration.call(WORKER, "worker_notice", notice))).toMatchObject({
      reason: "not-a-project-agent",
      controlOutcome: "not-dispatched",
    });
    const maximum = { text: "x".repeat(300), expiresAt: Date.now() + 86_400_000 };
    expect(parse(await orchestration.call(LEAD, "worker_notice", maximum))).toEqual({
      accepted: true,
      notice: maximum,
    });
    orchestration.pause(LEAD, "authorization-changed");
    expect(parse(await orchestration.call(LEAD, "worker_notice", { text: null }))).toMatchObject({
      reason: "delegation-paused",
      controlOutcome: "not-dispatched",
    });
    expect(parse(await orchestration.call(LEAD, "worker_list", {}))).not.toHaveProperty("notice");
    expect(orchestration.registry.get(LEAD)?.notice).toEqual(maximum);
    expect(calls).toEqual([]);
  });

  it("revokes an opening hosted endpoint when the verified terminal takes the lead", async () => {
    let terminal = false;
    const { lanes } = host({ terminalLeadOwnsEndpoint: (id) => terminal && id === LEAD });
    const orchestration = service(lanes);
    await assignWorker(orchestration);
    expect(orchestration.canAttachTerminalLead(LEAD, "w1")).toBe(true);
    expect(orchestration.canAttachTerminalLead(LEAD, "w2")).toBe(false);
    const previous = (await orchestration.leadEndpoint(LEAD))!;
    const client = new Client({ name: "old-hosted-lead", version: "1.0.0" });
    cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(previous.url)));
    const opening = orchestration.leadEndpoint(LEAD);
    terminal = true;
    orchestration.terminalLeadAttached(LEAD);
    await expect(opening).resolves.toBeNull();
    await expect(orchestration.leadEndpoint(LEAD)).resolves.toBeNull();
    await expect(client.callTool({ name: "worker_send", arguments: {} })).rejects.toThrow();
    expect(parse(await orchestration.call(LEAD, "worker_list", {}))).toMatchObject({
      workers: expect.arrayContaining([expect.objectContaining({ worker: "worker-1" })]),
    });

    terminal = false;
    const replacement = await orchestration.leadEndpoint(LEAD);
    expect(replacement?.url).toBeDefined();
    expect(replacement?.url).not.toBe(previous.url);
    expect(orchestration.pause(LEAD, "authorization-changed")).toBeDefined();
    expect(orchestration.canAttachTerminalLead(LEAD, "w1")).toBe(false);
  });

  it("lets a hosted tool call already admitted finish after the terminal takes over", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let terminal = false;
    const send = vi.fn(async () => {
      started.resolve();
      await finish.promise;
      return { accepted: true, controlOutcome: "accepted" };
    });
    const { lanes } = host({ control: send, terminalLeadOwnsEndpoint: () => terminal });
    const orchestration = service(lanes);
    await assignWorker(orchestration);
    const endpoint = (await orchestration.leadEndpoint(LEAD))!;
    const client = new Client({ name: "hosted-lead", version: "1.0.0" });
    cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url)));
    const task = { name: "worker_send", arguments: { worker: "worker-1", text: "Task" } };
    const reply = client.callTool(task).catch(() => undefined);
    try {
      await started.promise;
      terminal = true;
      orchestration.terminalLeadAttached(LEAD);
      await expect(orchestration.leadEndpoint(LEAD)).resolves.toBeNull();
      await expect(client.callTool(task)).rejects.toThrow();
    } finally {
      finish.resolve();
    }
    await reply;
    await expect
      .poll(() => orchestration.registry.get(LEAD)?.records)
      .toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: "send", outcome: "accepted" })]),
      );
    expect(send).toHaveBeenCalledOnce();
  });

  it("offers the host notice to managed leads and only to Claude terminal leads", async () => {
    const { lanes } = host();
    const orchestration = service(lanes);
    await assignWorker(orchestration);
    expect(orchestration.leadToolSpecs(LEAD)?.map(({ name }) => name)).not.toContain(
      "worker_notice",
    );
    expect(
      orchestration.leadToolSpecs(LEAD, { workerNotice: true })?.map(({ name }) => name),
    ).toContain("worker_notice");

    const endpoint = (await orchestration.leadEndpoint(LEAD))!;
    const client = new Client({ name: "notice-client", version: "1.0.0" });
    cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url)));
    const tool = (await client.listTools()).tools.find(
      ({ name }: { name: string }) => name === "worker_notice",
    );
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    const result = await client.callTool({ name: "worker_notice", arguments: { text: null } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toEqual({ accepted: true, notice: null });
  });
});

describe("Project Agent worker settings", () => {
  const worker = { worker: "worker-1" };
  const fast = { id: "priority", name: "Fast from the provider" };
  const economy = { id: "economy", name: "Economy from the provider" };

  async function fixture(agent = "codex") {
    let revision = 3;
    const current = {
      model: "fixture-model-a",
      effort: "low",
      serviceTier: fast.id,
    };
    let selected: Record<string, unknown> = { ...current };
    const tiers = [fast, economy];
    const models = [
      { id: current.model, name: "Fixture A", efforts: ["low", "high"], serviceTiers: tiers },
      { id: "fixture-model-b", name: "Fixture B", efforts: ["high"], serviceTiers: tiers },
    ];
    const readSettings = () => ({
      available: true,
      revision,
      runtimeBootId: "boot",
      models,
      serviceTiers: tiers,
      settings: {
        selected,
        current,
        defaults: { ...current, serviceTier: null },
        writable: { model: true, effort: true, ...(tiers.length ? { serviceTier: true } : {}) },
      },
    });
    const writeSettings = vi.fn(async (value: Record<string, unknown>) => {
      expect(value).toMatchObject({
        operation: "settings",
        sessionId: WORKER,
        deviceId: DEVICE,
        runtimeBootId: "boot",
        expectedRevision: revision,
      });
      for (const key of ["model", "effort", "serviceTier"])
        if (Object.hasOwn(value, key)) selected = { ...selected, [key]: value[key] };
      revision++;
      return { accepted: true, requestId: value.requestId };
    });
    const { lanes, lives } = host({
      sessionSettings: async (value) =>
        value.operation === "settings-state" ? readSettings() : writeSettings(value),
    });
    const session = lanes.session;
    lanes.session = (id) =>
      id === WORKER ? { agent, workspaceId: "w1", title: "Settings Worker" } : session(id);
    const orchestration = service(lanes);
    orchestration.designate(OWNER);
    await assignWorker(orchestration);
    const call = async (name: string, input: Record<string, unknown> = worker) =>
      parse(await orchestration.call(LEAD, name, input));
    return { orchestration, lanes, lives, call, writeSettings };
  }

  it("shows the selected settings in list and read and obtains choices from the session provider", async () => {
    const f = await fixture();
    const settings = {
      model: { id: "fixture-model-a", label: "Fixture A" },
      reasoningEffort: "low",
      speed: { id: fast.id, label: fast.name },
      editable: true,
    };
    expect(await f.call("worker_list", {})).toMatchObject({
      workers: [{ ...worker, agent: "codex", settings }],
    });
    expect(await f.call("worker_read")).toMatchObject({ ...worker, agent: "codex", settings });
    const result = await f.call("worker_settings");
    expect(result).toMatchObject({
      agent: "codex",
      settings,
      writable: { modelId: true, reasoningEffort: true, serviceTierId: true },
      options: {
        models: [
          expect.objectContaining({ id: "fixture-model-a", efforts: ["low", "high"] }),
          expect.objectContaining({ id: "fixture-model-b", efforts: ["high"] }),
        ],
        serviceTiers: expect.arrayContaining([expect.objectContaining({ id: fast.id })]),
      },
    });
    expect(result.settings).not.toHaveProperty("nextTurnModelAvailability");
    expect(result.options.models[0]).not.toHaveProperty("availability");
    expect(result.options.models[0]).not.toHaveProperty("blockedSelections");
    expect(f.writeSettings).not.toHaveBeenCalled();
  });

  it("projects model availability only in worker_settings and keeps the running selection", async () => {
    const f = await fixture();
    const read = f.lanes.sessionSettings!;
    const availability = { available: true, verification: "prechecked" };
    const blocked = { effort: "high", serviceTierId: fast.id, reason: "combination-unsupported" };
    const nextTurnModelAvailability = { available: false, reason: "model-ambiguous" };
    f.lanes.sessionSettings = async (value) => {
      const raw = (await read(value)) as { models: Array<Record<string, unknown>> };
      return {
        ...raw,
        nextTurnModelAvailability,
        models: [
          {
            ...raw.models[0],
            availability,
            blockedSelections: [blocked, blocked],
          },
          {
            ...raw.models[1],
            variants: [{ id: "fixture-unexposed", availability }],
          },
        ],
      };
    };
    f.lives.set(WORKER, { status: "running", turnId: "active-turn" });

    const result = await f.call("worker_settings");
    expect(result).toMatchObject({
      settings: { model: { id: "fixture-model-a" }, editable: false, nextTurnModelAvailability },
      writable: { modelId: false, reasoningEffort: false, serviceTierId: false },
      options: {
        models: [
          expect.objectContaining({
            id: "fixture-model-a",
            availability,
            blockedSelections: [blocked],
          }),
          expect.objectContaining({
            id: "fixture-model-b",
            availability: { available: false, reason: "model-unverified" },
          }),
        ],
      },
    });
    expect(result.options.models[1]).not.toHaveProperty("variants");
    expect(JSON.stringify(result.options)).not.toContain("fixture-unexposed");
    expect((await f.call("worker_read")).settings).not.toHaveProperty("nextTurnModelAvailability");
    const listed = await f.call("worker_list", {});
    expect(listed.workers[0].settings).not.toHaveProperty("nextTurnModelAvailability");
    expect(f.writeSettings).not.toHaveBeenCalled();
  });

  it("keeps worker_settings model and variant limits aligned with session projections", async () => {
    const f = await fixture("devin");
    const read = f.lanes.sessionSettings!;
    f.lanes.sessionSettings = async (value) => {
      const raw = (await read(value)) as { models: Array<Record<string, unknown>> };
      return {
        ...raw,
        models: Array.from({ length: 257 }, (_, index) => ({
          id: `model-${index}`,
          efforts: [],
          variants:
            index === 0
              ? Array.from({ length: 129 }, (_, variant) => ({ id: `v-${variant}` }))
              : [],
        })),
      };
    };
    const result = await f.call("worker_settings");
    expect(result.options.models).toHaveLength(256);
    expect(result.options.models[0]).toMatchObject({
      id: "model-0",
      availability: { available: false, reason: "model-unverified" },
    });
    expect(result.options.models[0]).not.toHaveProperty("variants");
  });

  it.each(["codex", "claude-code"] as const)(
    "keeps independent %s worker_settings at the 64-model boundary",
    async (agent) => {
      const f = await fixture(agent);
      const read = f.lanes.sessionSettings!;
      f.lanes.sessionSettings = async (value) => ({
        ...((await read(value)) as Record<string, unknown>),
        models: Array.from({ length: 65 }, (_, index) => ({
          id: `model-${index}`,
          efforts: [],
          variants: [],
        })),
      });
      const result = await f.call("worker_settings");
      expect(result.options.models).toHaveLength(64);
      expect(result.options.models[0]).toMatchObject({
        id: "model-0",
        availability: { available: false, reason: "model-unverified" },
      });
    },
  );

  it("does not expose worker options hidden by the existing tier scope", async () => {
    const f = await fixture("claude-code");
    const read = f.lanes.sessionSettings!;
    const unknownReason = "synthetic-native-policy-detail";
    f.lanes.sessionSettings = async (value) => {
      const raw = (await read(value)) as { models: Array<Record<string, unknown>> };
      return {
        ...raw,
        nextTurnModelAvailability: { available: false, reason: unknownReason },
        models: [
          {
            ...raw.models[0],
            availability: { available: true, verification: "prechecked" },
            blockedSelections: [
              { effort: "low", serviceTierId: fast.id, reason: "combination-unsupported" },
            ],
          },
          { ...raw.models[1], availability: { available: false, reason: unknownReason } },
        ],
      };
    };

    const unavailable = { available: false, reason: "model-unverified" };
    const result = await f.call("worker_settings");
    expect(result).toMatchObject({
      settings: { nextTurnModelAvailability: unavailable },
      writable: { serviceTierId: false },
      options: {
        serviceTiers: [],
        models: [
          expect.objectContaining({
            id: "fixture-model-a",
            availability: unavailable,
            serviceTiers: [],
          }),
          expect.objectContaining({
            id: "fixture-model-b",
            availability: unavailable,
            serviceTiers: [],
          }),
        ],
      },
    });
    expect(result.options.models[0]).not.toHaveProperty("blockedSelections");
    expect(JSON.stringify(result)).not.toContain(unknownReason);
    expect(JSON.stringify(result.options)).not.toContain(fast.id);
    expect(f.writeSettings).not.toHaveBeenCalled();
  });

  const prechecked = { available: true, verification: "prechecked" };
  const onUse = { available: true, verification: "on-use" };
  const denied = { available: false, reason: "native-rejected" };
  const unverified = { available: false, reason: "model-unverified" };
  const exactId = "fixture-family-high";

  it.each([
    {
      label: "equivalent exact ID",
      availability: onUse,
      variants: [{ id: exactId, effort: "high", availability: onUse }],
      expected: onUse,
    },
    {
      label: "equivalent exact ID after prepare",
      availability: onUse,
      variants: [{ id: exactId, effort: "high", availability: onUse }],
      expected: onUse,
      prepare: true,
    },
    {
      label: "weaker verification on an alternate variant",
      availability: prechecked,
      variants: [
        { id: "unexposed-high", effort: "high", availability: prechecked },
        { id: "unexposed-max", effort: "max", availability: onUse },
      ],
      expected: onUse,
    },
    {
      label: "stricter verdict on the same ID",
      availability: prechecked,
      variants: [{ id: exactId, effort: "high", availability: denied }],
      expected: unverified,
    },
    {
      label: "stricter verdict on an alternate variant",
      availability: onUse,
      variants: [{ id: "unexposed-max", effort: "max", availability: denied }],
      expected: unverified,
    },
    {
      label: "missing alternate verdict",
      availability: prechecked,
      variants: [{ id: "unexposed-max", effort: "max" }],
      expected: unverified,
    },
  ])(
    "projects $label through delegated settings",
    async ({ availability, variants, expected, prepare }) => {
      const f = await fixture(prepare ? "claude-code" : "devin");
      const read = f.lanes.sessionSettings!;
      const calls: unknown[] = [];
      f.lanes.sessionSettings = async (request) => {
        calls.push(request.operation);
        const raw = (await read({ ...request, operation: "settings-state" })) as Record<
          string,
          unknown
        >;
        return {
          ...raw,
          models:
            prepare && request.operation === "settings-state"
              ? []
              : [
                  {
                    id: exactId,
                    efforts: [],
                    serviceTierIds: [],
                    availability,
                    variants,
                  },
                ],
          nextTurnModelAvailability: denied,
        };
      };

      const result = await f.call("worker_settings");

      expect(calls).toEqual(prepare ? ["settings-state", "settings-prepare"] : ["settings-state"]);
      expect(result.options.models).toMatchObject([
        {
          id: exactId,
          efforts: [],
          serviceTiers: [],
          availability: expected,
        },
      ]);
      expect(result.options.serviceTiers).toEqual([]);
      expect(result.options.models[0]).not.toHaveProperty("variants");
      expect(JSON.stringify(result.options)).not.toContain("unexposed");
      expect(result.settings.nextTurnModelAvailability).toEqual(denied);
      expect(f.writeSettings).not.toHaveBeenCalled();
    },
  );

  it("writes through the existing session control and shows its new selection in the session view", async () => {
    const f = await fixture();
    const saved = await f.call("worker_settings", {
      ...worker,
      modelId: "fixture-model-b",
      reasoningEffort: "high",
      serviceTierId: economy.id,
    });
    expect(saved).toMatchObject({ accepted: true, requestId: expect.any(String) });
    expect(f.writeSettings).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        model: "fixture-model-b",
        effort: "high",
        serviceTier: economy.id,
        requestId: saved.requestId,
      }),
    );
    expect(
      await f.lanes.sessionSettings!({ operation: "settings-state", sessionId: WORKER }),
    ).toMatchObject({
      settings: { selected: { model: "fixture-model-b", effort: "high", serviceTier: economy.id } },
    });
    expect(await f.call("worker_read")).toMatchObject({
      settings: {
        model: { id: "fixture-model-b", label: "Fixture B" },
        reasoningEffort: "high",
        speed: { id: economy.id, label: economy.name },
      },
    });
  });

  it("allows reads while busy or paused and refuses edits before dispatch", async () => {
    const f = await fixture();
    f.lives.set(WORKER, { status: "running", turnId: "fixture-turn" });
    expect(await f.call("worker_read")).toMatchObject({
      status: "running",
      settings: { editable: false, reason: "worker-running" },
    });
    expect(
      await f.call("worker_settings", { ...worker, modelId: "fixture-model-b" }),
    ).toMatchObject({
      accepted: false,
      reason: "worker-running",
    });
    f.lives.delete(WORKER);
    f.orchestration.pause(LEAD);
    expect(await f.call("worker_list", {})).toMatchObject({ paused: true, workers: [worker] });
    expect(await f.call("worker_read")).toMatchObject({ replies: expect.any(Array) });
    expect(await f.call("worker_settings")).toMatchObject({ agent: "codex" });
    expect(
      await f.call("worker_settings", { ...worker, modelId: "fixture-model-b" }),
    ).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "delegation-paused",
    });
    expect(f.writeSettings).not.toHaveBeenCalled();
  });

  it("allows settings when idle Claude retains the previous turn ID", async () => {
    const f = await fixture("claude-code");
    const idle = { status: "idle", turnId: "completed-turn", runtimeBootId: "boot", revision: 3 };
    f.lives.set(WORKER, idle);
    expect(await f.call("worker_list", {})).toMatchObject({
      workers: [{ settings: { editable: true } }],
    });
    expect(await f.call("worker_read")).toMatchObject({ settings: { editable: true } });
    expect(await f.call("worker_settings")).toMatchObject({
      writable: { modelId: true, reasoningEffort: true, serviceTierId: false },
    });
    expect(await f.call("worker_settings", { ...worker, reasoningEffort: "high" })).toMatchObject({
      accepted: true,
    });
    expect(f.writeSettings).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ effort: "high" }),
    );
    f.lives.set(WORKER, { ...idle, status: "running", turnId: "active-turn", revision: 4 });
    expect(await f.call("worker_settings", { ...worker, reasoningEffort: "low" })).toMatchObject({
      accepted: false,
      reason: "worker-running",
    });
    expect(f.writeSettings).toHaveBeenCalledTimes(1);
  });

  it("writes the same Claude model at max through either native catalog and reads it while running", async () => {
    const f = await fixture("claude-code");
    const resolvedModel = "claude-fable-5-2";
    const idle = { status: "idle", runtimeBootId: "boot", revision: 3 };
    f.lives.set(WORKER, idle);
    let token = resolvedModel;
    let selected: { model: string; effort?: string } = { model: "fable" };
    const write = vi.fn(async (value: Record<string, unknown>) => {
      selected = { model: String(value.model), effort: String(value.effort) };
      return { accepted: true, requestId: value.requestId };
    });
    f.lanes.sessionSettings = async (value) =>
      value.operation === "settings-state"
        ? {
            available: true,
            revision: 3,
            runtimeBootId: "boot",
            selected,
            current: { model: resolvedModel, effort: selected.effort ?? "max" },
            models: [
              {
                id: token,
                ...(token !== resolvedModel && { resolvedModel }),
                name: "Fable 5.2",
                efforts: ["low", "max"],
              },
            ],
            writable: { model: true, effort: true },
          }
        : write(value);

    expect(await f.call("worker_settings")).toMatchObject({
      settings: { model: { id: "fable", label: "Fable 5.2" }, reasoningEffort: "max" },
    });

    for (const [catalogId, requested] of [
      [resolvedModel, "fable"],
      ["fable", resolvedModel],
    ] as const) {
      token = catalogId;
      expect(
        await f.call("worker_settings", { ...worker, modelId: requested, reasoningEffort: "max" }),
      ).toMatchObject({ accepted: true });
      expect(write).toHaveBeenLastCalledWith(
        expect.objectContaining({ model: token, effort: "max" }),
      );
    }

    const running = { ...idle, status: "running", turnId: "turn", revision: 4 };
    f.lives.set(WORKER, running);
    const runningSettings = {
      model: { id: resolvedModel, label: "Fable 5.2" },
      reasoningEffort: "max",
      editable: false,
    };
    expect(await f.call("worker_list", {})).toMatchObject({
      workers: [{ settings: runningSettings }],
    });
    expect(await f.call("worker_settings")).toMatchObject({ settings: runningSettings });
    expect(await f.call("worker_settings", { ...worker, reasoningEffort: "low" })).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-running",
    });
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("shows the idle Codex effort while running and never a catalog default", async () => {
    const f = await fixture();
    let selected: Record<string, unknown> = { model: "fixture-model-a", effort: "high" };
    f.lanes.sessionSettings = async () => ({
      available: true,
      revision: 4,
      runtimeBootId: "boot",
      models: [
        {
          id: "fixture-model-a",
          name: "Fixture A",
          efforts: ["low", "high"],
          defaultEffort: "low",
        },
      ],
      settings: {
        selected,
        current: { model: "fixture-model-a", effort: null },
        defaults: { model: "fixture-model-a", effort: "low" },
        writable: { model: true, effort: true },
      },
    });
    f.lives.set(WORKER, { status: "running", turnId: "turn", runtimeBootId: "boot", revision: 4 });
    expect(await f.call("worker_list", {})).toMatchObject({
      workers: [{ settings: { reasoningEffort: "high", editable: false } }],
    });
    selected = { model: "fixture-model-a", effort: null };
    f.lives.set(WORKER, { status: "running", turnId: "turn", runtimeBootId: "boot", revision: 5 });
    expect(await f.call("worker_list", {})).toMatchObject({
      workers: [{ settings: { reasoningEffort: null } }],
    });
  });

  it("shows the idle Claude effort while running and never the native default", async () => {
    const f = await fixture("claude-code");
    let selected: Record<string, unknown> = { model: "fable", effort: "max" };
    f.lanes.sessionSettings = async () => ({
      available: true,
      revision: 4,
      runtimeBootId: "boot",
      selected,
      current: { model: "claude-fable-5-2", effort: null },
      defaults: { model: "fable", effort: "low", permissionMode: null },
      models: [
        { id: "fable", resolvedModel: "claude-fable-5-2", name: "Fable", efforts: ["low", "max"] },
      ],
      writable: { model: true, effort: true },
    });
    f.lives.set(WORKER, { status: "running", turnId: "turn", runtimeBootId: "boot", revision: 4 });
    expect(await f.call("worker_list", {})).toMatchObject({
      workers: [{ settings: { reasoningEffort: "max", editable: false } }],
    });
    selected = { model: "fable" };
    f.lives.set(WORKER, { status: "running", turnId: "turn", runtimeBootId: "boot", revision: 5 });
    expect(await f.call("worker_list", {})).toMatchObject({
      workers: [{ settings: { reasoningEffort: null } }],
    });
  });

  it("shows the selected standard speed even when the previous turn used a faster tier", async () => {
    const f = await fixture();
    expect(await f.call("worker_settings", { ...worker, serviceTierId: null })).toMatchObject({
      accepted: true,
    });
    expect(f.writeSettings).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ serviceTier: null }),
    );
    expect(await f.call("worker_settings")).toMatchObject({ settings: { speed: { id: null } } });
  });

  it("rejects a speed assignment when the provider offers no speed setting", async () => {
    const f = await fixture("claude-code");
    expect(await f.call("worker_settings")).toMatchObject({
      agent: "claude-code",
      settings: { speed: null },
      writable: { serviceTierId: false },
      options: { serviceTiers: [] },
    });
    expect(await f.call("worker_settings", { ...worker, serviceTierId: fast.id })).toMatchObject({
      accepted: false,
      reason: "unsupported-service-tier",
    });
    expect(f.writeSettings).not.toHaveBeenCalled();
  });

  it("fences settings when the Worker is unassigned during the provider read", async () => {
    const f = await fixture();
    const reading = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const settings = f.lanes.sessionSettings!;
    f.lanes.sessionSettings = async (value) => {
      if (value.operation === "settings-state") {
        reading.resolve();
        await finish.promise;
      }
      return settings(value);
    };
    const pending = f.call("worker_settings", { ...worker, modelId: "fixture-model-b" });
    await Promise.race([
      reading.promise,
      pending.then(() => {
        throw new Error("settings read did not start");
      }),
    ]);
    try {
      f.orchestration.removeWorker(LEAD, WORKER);
    } finally {
      finish.resolve();
    }
    expect(await pending).toMatchObject({ accepted: false, reason: "worker-not-assigned" });
    expect(f.writeSettings).not.toHaveBeenCalled();
  });
});

it("includes host resources in the managed worker list and on request from the terminal", async () => {
  const resources = {
    load1m: 10.5,
    cpuCores: 8,
    memoryPressure: "unknown",
    backendStalls: { count: 2, longestMs: 4200 },
    runningSessions: 9,
    level: "strained",
  } as const;
  const hostResources = vi.fn(async () => resources);
  const orchestration = service(host({ hostResources }).lanes);
  orchestration.designate(OWNER);

  const endpoint = await orchestration.leadEndpoint(LEAD);
  const client = new Client({ name: "lead", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(
      new URL(
        (endpoint?.mcpConfig as { mcpServers: { agentkib_workers: { url: string } } }).mcpServers
          .agentkib_workers.url,
      ),
    ),
  );
  cleanups.push(() => client.close());
  expect(client.getInstructions()).toContain("Leave that decision and action to the user.");
  const result = await client.callTool({ name: "worker_list", arguments: {} });
  expect(parse(result.content[0])).toEqual({ paused: false, workers: [], host: resources });

  expect(
    parse(await orchestration.call(LEAD, "worker_list", {}, { hostResources: false })),
  ).toEqual({
    paused: false,
    workers: [],
  });
  expect(hostResources).toHaveBeenCalledTimes(1);
  expect(parse(await orchestration.call(LEAD, "worker_list", {}, { hostResources: true }))).toEqual(
    {
      paused: false,
      workers: [],
      host: resources,
    },
  );
});

describe("Codex Worker sends waiting for the desktop owner", () => {
  const occupied = {
    status: "idle",
    sendEnabled: false,
    ownershipReason: "codex-owner-busy",
    reason: "codex-desktop-ipc-unavailable",
    ownerWaitAvailable: true,
    workspaceId: "w1",
    runtimeBootId: "boot",
    revision: 3,
  };

  async function assigned(laneHost: LaneHost, delivered: string[] = []) {
    const orchestration = service(laneHost, directory(), "boot", (_session, _device, message) => {
      delivered.push(message);
      return false;
    });
    orchestration.designate(OWNER);
    await assignWorker(orchestration);
    return orchestration;
  }

  it.each([false, true])(
    "cancels the original waiting request without stopping the intervening turn (bookkeeping fails: %s)",
    async (recordFails) => {
      const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
      cleanups.push(() => trace.mockRestore());
      const submit = vi.fn<NonNullable<LaneHost["deferCodexSend"]>>();
      const cancel = vi.fn<NonNullable<LaneHost["cancelDeferredCodexSend"]>>();
      const { lanes, calls, lives } = host({
        deferCodexSend: submit,
        cancelDeferredCodexSend: cancel,
      });
      lives.set(WORKER, occupied);
      submit.mockImplementation(async (request, owner) => {
        lives.set(WORKER, {
          ...occupied,
          ownerWait: {
            requestId: request.requestId,
            status: "waiting-for-owner",
            source: "worker",
            laneId: owner.laneId,
          },
        });
        return { accepted: true, status: "waiting-for-owner", requestId: request.requestId };
      });
      const orchestration = await assigned(lanes);
      const update = vi.spyOn(orchestration.registry, "update");
      cleanups.push(() => update.mockRestore());
      cancel.mockImplementation(async () => {
        lives.set(WORKER, occupied);
        if (recordFails)
          update.mockImplementationOnce(() => {
            throw new Error("private journal failure");
          });
        return true;
      });
      const worker = { worker: "worker-1" };
      const result = parse(
        await orchestration.call(LEAD, "worker_send", { ...worker, text: "Finish the review" }),
      );
      const owner = {
        leadId: LEAD,
        laneId: orchestration.status(LEAD)!.lanes[0]!.id,
        sessionId: WORKER,
        workspaceId: "w1",
        deviceId: DEVICE,
      };
      expect(result).toMatchObject({
        accepted: true,
        status: "waiting-for-owner",
        reason: "codex-waiting-for-owner",
        operation: "send",
      });
      expect(submit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ requestId: result.requestId, text: "Finish the review" }),
        owner,
        false,
        {
          beforeNewSend: undefined,
          callerWait: undefined,
          beforeWorkerDispatch: expect.any(Function),
        },
      );
      const waiting = { status: "waiting-for-owner", reason: "codex-waiting-for-owner" };
      expect(parse(await orchestration.call(LEAD, "worker_list", {})).workers).toMatchObject([
        waiting,
      ]);
      lives.set(WORKER, {
        ...lives.get(WORKER),
        status: "running",
        turnId: "external-turn",
        stopEnabled: true,
      });
      expect(parse(await orchestration.call(LEAD, "worker_read", worker))).toMatchObject(waiting);
      expect(
        parse(await orchestration.call(LEAD, "worker_send", { ...worker, text: "Duplicate" })),
      ).toMatchObject({ accepted: false, ...waiting, requestId: result.requestId });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(parse(await orchestration.call(LEAD, "worker_stop", worker))).toEqual({
        accepted: true,
        controlOutcome: "accepted",
        requestId: result.requestId,
        cancelled: true,
      });
      expect(cancel).toHaveBeenCalledExactlyOnceWith(owner, result.requestId, expect.any(Function));
      expect(calls).toEqual([]);
      const bookkeeping = trace.mock.calls
        .map(([event]) => event)
        .filter((event) => event.kind === "request" && event.stage === "worker-bookkeeping");
      expect(bookkeeping).toEqual(
        recordFails
          ? [expect.objectContaining({ outcome: "failed", reason: "worker-control-record-failed" })]
          : [],
      );
      expect(parse(await orchestration.call(LEAD, "worker_read", worker))).toMatchObject({
        status: "busy",
      });
    },
  );

  it.each(["tool", "panel"] as const)(
    "dismisses an interrupted owner wait without settling the original send via the %s",
    async (source) => {
      const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
      cleanups.push(() => trace.mockRestore());
      const root = directory();
      const deliver = vi.fn();
      const openWait = (bootId: string) =>
        new CodexOwnerWait({
          dataDir: root,
          bootId,
          deliver,
          canDeliver: () => "ready",
          changed: () => undefined,
          report: () => undefined,
        });
      const previous = openWait("previous-boot");
      const current = openWait("boot");
      cleanups.push(() => {
        previous.stop();
        current.stop();
      });
      const cancel = vi.fn<NonNullable<LaneHost["cancelDeferredCodexSend"]>>();
      const { lanes, calls, lives } = host({ cancelDeferredCodexSend: cancel });
      const report = vi.fn(() => false);
      const orchestration = service(lanes, root, "boot", report);
      await assignWorker(orchestration);
      const requestId = randomUUID();
      const owner = {
        leadId: LEAD,
        laneId: orchestration.status(LEAD)!.lanes[0]!.id,
        sessionId: WORKER,
        workspaceId: "w1",
        deviceId: DEVICE,
      };
      const oldWait = {
        request: {
          operation: "send" as const,
          sessionId: WORKER,
          requestId,
          deviceId: DEVICE,
          runtimeBootId: "previous-boot",
          expectedRevision: 0,
          experimentalEnabled: true,
          text: "Private synthetic task",
        },
        nativeId: randomUUID(),
        workspaceId: "w1",
        home: root,
        lock: path.join(root, "fixture.lock"),
        acceptedAt: Date.now(),
        restrictNativePolicy: false,
        worker: owner,
      };
      expect(
        previous.accept(oldWait, requestId, { operation: "send", workspaceId: "w1" }),
      ).toMatchObject({ accepted: true, status: "waiting-for-owner" });
      // Seed the durable point after the previous runner reached its native dispatch boundary.
      const db = openManagedLedger(root)!;
      try {
        expect(
          db.prepare("UPDATE codex_owner_wait SET delivering=1 WHERE request_id=?").run(requestId)
            .changes,
        ).toBe(1);
      } finally {
        db.close();
      }
      previous.stop();
      const live = { ...occupied, status: "running", turnId: "unrelated-turn", stopEnabled: true };
      lives.set(WORKER, {
        ...live,
        ownerWait: { requestId, status: "paused", source: "worker", laneId: owner.laneId },
      });
      cancel.mockImplementation(async (key, id) => {
        const wait = current.read(key.sessionId);
        if (!wait || wait.request.requestId !== id || !current.dismissInterrupted(wait))
          return false;
        lives.set(WORKER, live);
        return "dismissed";
      });
      const result =
        source === "tool"
          ? parse(await orchestration.call(LEAD, "worker_stop", { worker: "worker-1" }))
          : await orchestration.stopWorker(LEAD, WORKER, DEVICE);
      expect(result).toEqual({
        accepted: true,
        dismissed: true,
        requestId,
        controlOutcome: "unknown",
        outcome: "unknown",
        reason: "control-outcome-unconfirmed",
      });
      expect(cancel).toHaveBeenCalledExactlyOnceWith(
        owner,
        requestId,
        source === "tool" ? expect.any(Function) : undefined,
      );
      expect(current.read(WORKER)).toBeUndefined();
      expect(readControlReceipt(root, { requestId, deviceId: DEVICE })).toMatchObject({
        found: true,
        requestId,
        sessionId: WORKER,
        operation: "send",
        status: "unknown",
        ack: { accepted: false, controlOutcome: "unknown", reason: "control-outcome-unconfirmed" },
      });
      expect(calls).toEqual([]);
      expect(deliver).not.toHaveBeenCalled();
      expect(report).not.toHaveBeenCalled();
      if (source === "tool")
        expect(trace).toHaveBeenCalledExactlyOnceWith({
          kind: "request",
          method: "orchestration.worker",
          operation: "worker_stop",
          stage: "worker-control",
          durationMs: expect.any(Number),
          outcome: "unknown",
          reason: "control-outcome-unconfirmed",
        });
    },
  );

  it("sends via the deferred entry even when idle, preserves handoff intent, and exposes an unknown outcome", async () => {
    const submit = vi.fn<NonNullable<LaneHost["deferCodexSend"]>>();
    const { lanes, calls, lives } = host({ deferCodexSend: submit });
    submit.mockResolvedValue({ accepted: false, controlOutcome: "unknown" });
    const orchestration = await assigned(lanes);
    const worker = { worker: "worker-1", text: "Do it once" };
    const result = await orchestration.call(LEAD, "worker_send", worker);
    expect(parse(result)).toMatchObject({ accepted: false, outcome: "unknown", operation: "send" });
    expect(result.isError).toBe(true);
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ operation: "send" }),
      expect.objectContaining({ sessionId: WORKER }),
      false,
      {
        beforeNewSend: undefined,
        callerWait: undefined,
        beforeWorkerDispatch: expect.any(Function),
      },
    );
    expect(calls).toEqual([]);

    lives.set(WORKER, { ...occupied, ownerHandoff: true, sendEnabled: true });
    submit.mockResolvedValue({ accepted: true });
    expect(parse(await orchestration.call(LEAD, "worker_send", worker))).toMatchObject({
      accepted: true,
      operation: "send",
    });
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: "send" }),
      expect.objectContaining({ sessionId: WORKER }),
      true,
      {
        beforeNewSend: undefined,
        callerWait: undefined,
        beforeWorkerDispatch: expect.any(Function),
      },
    );
  });

  it("lets a resumed Project Agent request the same paused send after rechecking its assignment", async () => {
    const original = "Continue when the session is free";
    const submit = vi.fn<NonNullable<LaneHost["deferCodexSend"]>>(async ({ text }) =>
      text === original
        ? { accepted: true, status: "waiting-for-owner" }
        : { accepted: false, reason: "codex-waiting-for-owner" },
    );
    const { lanes, lives } = host({ deferCodexSend: submit });
    const orchestration = await assigned(lanes);
    const lane = orchestration.status(LEAD)!.lanes[0]!;
    lives.set(WORKER, {
      ...occupied,
      ownerWaitAvailable: false,
      ownerWait: {
        requestId: "persisted-request",
        status: "paused",
        source: "worker",
        laneId: lane.id,
      },
    });
    const worker = { worker: "worker-1" };
    orchestration.pause(LEAD);
    expect(parse(await orchestration.call(LEAD, "worker_read", worker))).toMatchObject({
      status: "paused",
      reason: "codex-waiting-for-owner",
    });
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { ...worker, text: original })),
    ).toMatchObject({ accepted: false, reason: "delegation-paused" });
    expect(submit).not.toHaveBeenCalled();

    orchestration.resume(LEAD, DEVICE);
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { ...worker, text: "Other text" })),
    ).toMatchObject({ accepted: false, reason: "codex-waiting-for-owner" });
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { ...worker, text: original })),
    ).toMatchObject({ accepted: true, status: "waiting-for-owner" });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: "send", text: original }),
      expect.objectContaining({ laneId: lane.id, deviceId: DEVICE }),
      false,
      expect.objectContaining({ beforeNewSend: expect.any(Function) }),
    );
  });

  it("offers waiting even during an observed external Codex turn while retaining steer rules", async () => {
    const submit = vi
      .fn<NonNullable<LaneHost["deferCodexSend"]>>()
      .mockResolvedValue({ accepted: true, status: "waiting-for-owner" });
    const { lanes, lives } = host({ deferCodexSend: submit });
    lives.set(WORKER, {
      ...occupied,
      externalTurn: { status: "running", turnId: "external-turn" },
    });
    const orchestration = await assigned(lanes);
    const worker = { worker: "worker-1", text: "After the desktop user" };
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { ...worker, mode: "steer" })),
    ).toMatchObject({ accepted: false, reason: "codex-desktop-ipc-unavailable" });
    expect(submit).not.toHaveBeenCalled();
    expect(parse(await orchestration.call(LEAD, "worker_send", worker))).toMatchObject({
      accepted: true,
      operation: "send",
      status: "waiting-for-owner",
    });
  });

  it("rechecks the original assignment and reports refused or delayed sends once", async () => {
    const { lanes } = host();
    const reports: string[] = [];
    const orchestration = await assigned(lanes, reports);
    const owner = {
      leadId: LEAD,
      laneId: orchestration.status(LEAD)!.lanes[0]!.id,
      sessionId: WORKER,
      workspaceId: "w1",
      deviceId: DEVICE,
    };
    expect(orchestration.checkDeferredCodexSend(owner)).toBe("ready");
    expect(orchestration.checkDeferredCodexSend({ ...owner, deviceId: "other-device" })).toBe(
      "revoked",
    );
    expect(orchestration.checkDeferredCodexSend({ ...owner, workspaceId: "w2" })).toBe("revoked");
    orchestration.pause(LEAD);
    expect(orchestration.checkDeferredCodexSend(owner)).toBe("paused");
    orchestration.deferredCodexSendResult(owner, "refused-request", {
      status: "refused",
      reason: "native-policy-unconfirmed",
    });
    expect(reports).toEqual([]);
    expect(orchestration.status(LEAD)?.pendingReports).toEqual([
      expect.stringContaining("native-policy-unconfirmed"),
    ]);
    orchestration.resume(LEAD, DEVICE);
    expect(orchestration.checkDeferredCodexSend(owner)).toBe("ready");
    expect(reports).toHaveLength(1);
    const sent = { status: "sent", interveningExternalTurns: true } as const;
    orchestration.deferredCodexSendResult(owner, "sent-request", sent);
    orchestration.deferredCodexSendResult(owner, "sent-request", sent);
    expect(reports).toHaveLength(2);
    expect(reports[1]).toContain("ChatGPT ran other turns while it waited");
    await orchestration.laneTurnEnded(WORKER, "t1", "completed");
    expect(reports[2]).toContain("turn ended: completed");
    orchestration.removeWorker(LEAD, WORKER);
    await assignWorker(orchestration);
    expect(orchestration.checkDeferredCodexSend(owner)).toBe("revoked");
    orchestration.deferredCodexSendResult(owner, "stale-request", sent);
    expect(reports).toHaveLength(3);
  });
});

describe("Project Agent supervision", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");

  async function supervised(
    options: { agent?: string; scope?: Record<string, unknown> } & Partial<LaneHost> = {},
  ) {
    const { agent = "codex", scope, ...overrides } = options;
    const { lanes, lives, calls } = host(overrides);
    const session = lanes.session;
    lanes.session = (id) =>
      id === WORKER ? { agent, workspaceId: "w1", title: null } : session(id);
    const delivered: string[] = [];
    const orchestration = service(lanes, directory(), "boot", (_session, _device, message) => {
      delivered.push(message);
      return false;
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    cleanups.push(() => vi.useRealTimers());
    orchestration.designate({ ...OWNER, scope });
    await assignWorker(orchestration);
    const tick = (milliseconds: number) => {
      vi.setSystemTime(now + milliseconds);
      return orchestration.catchUp();
    };
    const list = async () => parse(await orchestration.call(LEAD, "worker_list", {})).workers[0];
    const read = async () =>
      parse(await orchestration.call(LEAD, "worker_read", { worker: "worker-1" }));
    return { orchestration, delivered, lives, calls, tick, list, read };
  }

  it("respects a user's delegation pause before and during terminal adoption", async () => {
    const adopt = vi.fn<NonNullable<LaneHost["autoAdoptTerminalLead"]>>();
    const { orchestration, lives, tick } = await supervised({ autoAdoptTerminalLead: adopt });
    lives.set(WORKER, { status: "running", turnId: "worker-turn" });
    orchestration.pause(LEAD);
    await tick(0);
    expect(adopt).not.toHaveBeenCalled();

    orchestration.resume(LEAD, DEVICE);
    adopt.mockImplementation(async (id, canAdopt) => {
      expect(id).toBe(LEAD);
      expect(canAdopt()).toBe(true);
      orchestration.pause(LEAD);
      expect(canAdopt()).toBe(false);
      return false;
    });
    await tick(20_000);
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(orchestration.status(LEAD)).toMatchObject({ paused: true, reason: "user-paused" });
  });

  it("retries terminal adoption while idle workers have completions waiting to be batched", async () => {
    const adopt = vi.fn<NonNullable<LaneHost["autoAdoptTerminalLead"]>>();
    const { orchestration, delivered, tick } = await supervised({ autoAdoptTerminalLead: adopt });
    const second = await assignWorker(orchestration, "codex-branch");
    await tick(0);
    expect(adopt).not.toHaveBeenCalled();

    await orchestration.laneTurnEnded(WORKER, "t1", "completed", null, undefined, "First reply");
    await orchestration.laneTurnEnded(second, "t2", "completed", null, undefined, "Second reply");
    adopt.mockRejectedValueOnce(new Error("control-outcome-unconfirmed"));
    adopt.mockImplementationOnce(async (id, canAdopt) => id === LEAD && canAdopt());
    await tick(20_000);
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(delivered).toEqual([]);
    await tick(40_000);
    expect(adopt).toHaveBeenCalledTimes(2);
    expect(delivered).toEqual([]);

    await tick(60_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("First reply");
    expect(delivered[0]).toContain("Second reply");
    expect(orchestration.status(LEAD)?.autoTurns).toBe(1);
  });

  it("debounces a terminal disconnect and reports recovery only after a confirmed outage", async () => {
    const { orchestration, delivered, lives, tick, list, read } = await supervised({
      agent: "claude-code",
    });
    const offline = {
      executionMode: "claude-follower",
      status: "unsupported",
      reason: "claude-bridge-disconnected",
      executionLocation: null,
    };
    const online = {
      status: "idle",
      executionMode: "claude-follower",
      executionLocation: "terminal",
    };
    lives.set(WORKER, offline);
    await tick(0);
    await tick(60_000);
    lives.set(WORKER, online);
    await tick(60_001);
    expect(delivered).toEqual([]);

    lives.set(WORKER, offline);
    await tick(80_000);
    await tick(151_000);
    await tick(171_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("(claude-bridge-disconnected). Requires user action");
    expect(await list()).toMatchObject({
      offline: { durationMs: 91_000, reason: "claude-bridge-disconnected" },
    });
    expect(await read()).toHaveProperty("offline.reason", "claude-bridge-disconnected");
    expect(orchestration.roles().get(WORKER)).toHaveProperty("requiresUser", true);
    lives.set(WORKER, online);
    await tick(191_000);
    await tick(211_000);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toContain("connection recovered");
    expect(await list()).not.toHaveProperty("offline");
    expect(orchestration.roles().get(WORKER)).not.toHaveProperty("requiresUser");
  });

  it("requires two definitive Claude installation failures separated by awake time", async () => {
    const { delivered, lives, tick } = await supervised({ agent: "claude-code" });
    const unavailable = (offset: number | null) => {
      lives.set(WORKER, {
        status: "unsupported",
        executionMode: "claude-managed",
        reason: "claude-cli-unavailable",
        cliUnavailableSample: offset === null ? null : now + offset,
      });
    };
    unavailable(null);
    await tick(0);
    await tick(70_000);
    expect(delivered).toEqual([]);
    unavailable(80_000);
    await tick(80_000);
    await tick(155_000);
    expect(delivered).toEqual([]);
    const sleepStarted = now + 150_000;
    const sleepEnded = now + 220_000;
    sleep.intervals = [[sleepStarted, sleepEnded]];
    cleanups.push(() => {
      sleep.intervals = [];
    });
    // Restart the confirmation period after a transient result.
    unavailable(null);
    await tick(230_000);
    unavailable(235_000);
    await tick(235_000);
    const laterSleepStarted = now + 250_000;
    const laterSleepEnded = now + 320_000;
    sleep.intervals = [[laterSleepStarted, laterSleepEnded]];
    unavailable(325_000);
    await tick(325_000);
    await tick(340_000);
    expect(delivered).toEqual([]);
    unavailable(375_001);
    await tick(375_001);
    await tick(396_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("(claude-cli-unavailable). Requires user action");
  });

  it("reports unavailable live reads and leaves an event gap on a connected terminal alone", async () => {
    let disconnected = true;
    const { delivered, tick } = await supervised({
      observe: async () => {
        if (disconnected) throw new Error("private provider details");
        return {
          status: "unsupported",
          executionMode: "claude-follower",
          executionLocation: "terminal",
          reason: "claude-bridge-event-gap",
        };
      },
    });
    await tick(0);
    await tick(80_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("live-unavailable");
    expect(delivered[0]).not.toContain("private provider");
    disconnected = false;
    await tick(100_000);
    await tick(180_000);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toContain("connection recovered");
  });

  it("reports a quota-ending turn only once after the quota read and restart", async () => {
    const first = "usage-first";
    const second = "usage-next";
    const partial = "Finished the first step.";
    const startedAt = new Date(now + 100).toISOString();
    const endedAt = new Date(now + 200).toISOString();
    const history = [first, second].map((turnId) => ({
      turnId,
      startedAt,
      endedAt,
      outcome: "failed",
      replyText: turnId === first ? partial : "Later native turn",
    }));
    const { lanes, lives } = host({ endedTurns: async () => history });
    const root = directory();
    const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    cleanups.push(() => vi.useRealTimers());

    const before = service(lanes, root, "before-limit-read", send);
    before.designate(OWNER);
    await assignWorker(before);
    vi.setSystemTime(now + 500);
    lives.set(WORKER, { status: "idle", usageLimit: null, usageLimitPending: true });
    const reportEnd = (turnId: string, text: string) =>
      before.laneTurnEnded(WORKER, turnId, "usage-limit", 100, undefined, text, now + 200);
    await Promise.all([
      reportEnd(first, partial),
      reportEnd(first, partial),
      reportEnd(second, ""),
    ]);
    await before.catchUp(now + 20_000);
    expect(send).not.toHaveBeenCalled();
    await before.close();

    const after = service(lanes, root, "after-limit-read", send);
    const resetsAt = now + 60_000;
    lives.set(WORKER, {
      status: "idle",
      completedTurnId: second,
      usageLimit: { kind: "weekly", resetsAt, continueAt: now + 90_000 },
    });
    vi.setSystemTime(now + 25_000);
    await after.catchUp();
    await after.catchUp();
    expect(send).toHaveBeenCalledOnce();
    const message = send.mock.calls[0]?.[2];
    expect(message).toContain("usage limit (weekly)");
    expect(message).toContain(partial);
    expect(message).not.toContain("Later native turn");
    expect(message).not.toContain("turn ended:");

    await after.laneTurnEnded(WORKER, "ordinary-failure", "failed", 100, undefined, null);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[2]).toContain("turn ended: failed");
  });

  it("checks quota again when the terminal arrives during a catch-up scan", async () => {
    const checkingHistory = Promise.withResolvers<void>();
    const historyReady = Promise.withResolvers<void>();
    const { lanes, lives } = host({
      endedTurns: async () => {
        checkingHistory.resolve();
        await historyReady.promise;
        return [];
      },
    });
    const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const orchestration = service(lanes, directory(), "quota-during-history", send);
    orchestration.designate(OWNER);
    await assignWorker(orchestration);
    const scan = orchestration.catchUp();
    await checkingHistory.promise;
    lives.set(WORKER, { status: "idle", usageLimitPending: true });
    await orchestration.laneTurnEnded(
      WORKER,
      "quota-during-scan",
      "usage-limit",
      100,
      undefined,
      null,
    );
    historyReady.resolve();
    await scan;
    expect(send).not.toHaveBeenCalled();

    lives.set(WORKER, {
      status: "idle",
      usageLimit: { kind: "weekly", resetsAt: Date.now() + 60_000 },
    });
    await orchestration.catchUp();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[2]).toContain("usage limit (weekly)");
  });

  it("recovers a quota terminal without native history and leaves an attempted notice intact", async () => {
    const { lanes } = host();
    const root = directory();
    const send = vi.fn<OrchestrationService["sendReport"]>().mockImplementation(() => {
      throw new Error("control-outcome-unconfirmed");
    });
    const before = service(lanes, root, "before-scan", send);
    before.designate(OWNER);
    await assignWorker(before);
    const laneId = before.status(LEAD)!.lanes[0]!.id;
    await before.laneTurnEnded(WORKER, "quota-before-scan", "usage-limit", 100, undefined, null);
    expect(before.registry.unresolvedWorkerQuotaTurns(LEAD, laneId)).toEqual(["quota-before-scan"]);
    expect(send).not.toHaveBeenCalled();
    await before.close();

    const after = service(lanes, root, "after-scan", send);
    await after.catchUp();
    const attempted = after.registry.get(LEAD)?.reportDeliveries?.[0];
    expect(attempted).toMatchObject({
      attempted: true,
      text: expect.stringContaining("usage limit"),
    });
    expect(send).toHaveBeenCalledOnce();
    expect(after.registry.unresolvedWorkerQuotaTurns(LEAD, laneId)).toEqual([]);

    await after.laneTurnEnded(
      WORKER,
      "quota-after-scan",
      "usage-limit",
      100,
      undefined,
      "New text",
    );
    await after.catchUp();
    expect(send).toHaveBeenCalledOnce();
    expect(after.registry.get(LEAD)?.reportDeliveries).toEqual([attempted]);
    expect(after.registry.unresolvedWorkerQuotaTurns(LEAD, laneId)).toEqual([]);
  });

  it("keeps the same unknown quota notice across later terminal events and restart", async () => {
    const { lanes, lives } = host();
    const root = directory();
    const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const before = service(lanes, root, "limit-notified", send);
    before.designate(OWNER);
    await assignWorker(before);
    const usageLimit = { kind: "quota", resetsAt: null, continueAt: null, manual: "reset-unknown" };
    const live = (turnId: string) => ({ status: "idle", completedTurnId: turnId, usageLimit });
    lives.set(WORKER, live("first"));
    await before.laneTurnEnded(WORKER, "first", "usage-limit", 100, undefined, "Partial work");
    await before.catchUp();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[2]).toContain("Partial work");
    await before.close();

    const after = service(lanes, root, "limit-restarted", send);
    lives.set(WORKER, { status: "idle", usageLimitPending: true });
    await after.catchUp();
    lives.set(WORKER, live("second"));
    await after.laneTurnEnded(WORKER, "second", "usage-limit", 100, undefined, null);
    await after.catchUp();
    expect(send).toHaveBeenCalledOnce();

    lives.set(WORKER, { status: "idle" });
    await after.catchUp();
    lives.set(WORKER, live("new-hold"));
    await after.laneTurnEnded(WORKER, "new-hold", "usage-limit", 100, undefined, null);
    await after.catchUp();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[2]).toContain("usage limit (quota)");
  });

  it("updates the reset for one quota hold without issuing another report across restart", async () => {
    const { lanes, lives } = host();
    const root = directory();
    const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const before = service(lanes, root, "before-reset-change", send);
    before.designate(OWNER);
    await assignWorker(before);
    const putLimit = (resetsAt: number) =>
      lives.set(WORKER, { status: "idle", usageLimit: { kind: "weekly", resetsAt } });
    putLimit(now + 60_000);
    await before.laneTurnEnded(WORKER, "quota-first", "usage-limit", 100, undefined, null);
    await before.catchUp();
    expect(send).toHaveBeenCalledOnce();
    await before.close();

    putLimit(now + 120_000);
    const after = service(lanes, root, "after-reset-change", send);
    await after.laneTurnEnded(WORKER, "quota-again", "usage-limit", 100, undefined, null);
    await after.catchUp();
    expect(send).toHaveBeenCalledOnce();
    expect(parse(await after.call(LEAD, "worker_read", { worker: "worker-1" }))).toMatchObject({
      usageLimit: { resetsAt: now + 120_000 },
    });
  });

  it("reports a new unknown hold after definitive recovery between scans", async () => {
    const { orchestration, delivered, lives, tick } = await supervised();
    const limit = { status: "idle", usageLimit: { kind: "quota", resetsAt: null } };
    lives.set(WORKER, limit);
    await tick(0);
    expect(delivered).toHaveLength(1);

    lives.set(WORKER, { status: "idle" });
    await orchestration.limitEnded(WORKER);
    lives.set(WORKER, limit);
    await orchestration.laneTurnEnded(
      WORKER,
      "quota-after-recovery",
      "usage-limit",
      100,
      undefined,
      null,
    );
    await tick(20_000);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toContain("usage limit (quota)");
  });

  it.each(["live terminal", "history"] as const)(
    "settles a quota terminal from before confirmed recovery without reopening the hold (%s)",
    async (source) => {
      let ends: LaneEndedTurn[] = [];
      const { orchestration, delivered, lives, tick } = await supervised({
        agent: "devin",
        endedTurns: async () => ends,
      });
      lives.set(WORKER, { status: "idle", usageLimit: { kind: "weekly", resetsAt: null } });
      await tick(1_000);
      expect(delivered).toHaveLength(1);

      lives.set(WORKER, { status: "idle" });
      vi.setSystemTime(now + 10_000);
      await orchestration.limitEnded(WORKER);
      vi.setSystemTime(now + 12_000);
      const endedAt = now + 5_000;
      if (source === "live terminal") {
        await orchestration.laneTurnEnded(
          WORKER,
          "late-quota",
          "usage-limit",
          100,
          undefined,
          null,
          endedAt,
        );
      } else {
        ends = [
          {
            turnId: "late-quota",
            outcome: "usage-limit",
            startedAt: new Date(endedAt - 100).toISOString(),
            endedAt: new Date(endedAt).toISOString(),
            replyText: null,
          },
        ];
      }
      await tick(20_000);
      expect(delivered).toHaveLength(1);
      expect(orchestration.status(LEAD)?.lanes[0]?.reportedTurns).toContain("late-quota");
    },
  );

  it("does not reopen a recovered quota hold from a terminal key restored after restart", async () => {
    const { lanes, lives } = host({ endedTurns: async () => [] });
    const root = directory();
    const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    cleanups.push(() => vi.useRealTimers());

    const before = service(lanes, root, "before-quota-recovery", send);
    before.designate(OWNER);
    await assignWorker(before);
    const laneId = before.status(LEAD)!.lanes[0]!.id;
    lives.set(WORKER, { status: "idle", usageLimit: { kind: "weekly", resetsAt: null } });
    await before.laneTurnEnded(WORKER, "first-quota", "usage-limit", 100, undefined, null);
    await before.catchUp();
    expect(send).toHaveBeenCalledOnce();

    vi.setSystemTime(now + 5_000);
    lives.set(WORKER, { status: "running" });
    await before.laneTurnEnded(WORKER, "late-quota", "usage-limit", 100, undefined, null);
    await before.catchUp();
    expect(send).toHaveBeenCalledOnce();
    expect(before.registry.unresolvedWorkerQuotaTurns(LEAD, laneId)).toEqual(["late-quota"]);
    await before.close();

    const after = service(lanes, root, "after-quota-recovery", send);
    expect(after.registry.unresolvedWorkerQuotaTurns(LEAD, laneId)).toEqual(["late-quota"]);
    vi.setSystemTime(now + 10_000);
    lives.set(WORKER, { status: "idle" });
    await after.limitEnded(WORKER);
    vi.setSystemTime(now + 20_000);
    await after.catchUp();
    await after.catchUp();
    expect(send).toHaveBeenCalledOnce();
  });

  it("does not reopen a recovered quota hold from a sample taken before recovery", async () => {
    const scanning = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    let wait = false;
    const { orchestration, delivered, lives, tick } = await supervised({
      endedTurns: async () => {
        if (wait) {
          scanning.resolve();
          await unblock.promise;
        }
        return [];
      },
    });
    lives.set(WORKER, { status: "idle", usageLimit: { kind: "quota", resetsAt: null } });
    await tick(0);
    expect(delivered).toHaveLength(1);
    wait = true;
    const scan = tick(20_000);
    await scanning.promise;
    lives.set(WORKER, { status: "idle" });
    await orchestration.limitEnded(WORKER);
    unblock.resolve();
    await scan;
    expect(delivered).toHaveLength(1);
  });

  it.each([
    { path: "live", historyTurnId: undefined, supplied: undefined, expected: true },
    { path: "restart", historyTurnId: undefined, supplied: undefined, expected: true },
    { path: "live", historyTurnId: "verified-anchor", supplied: undefined, expected: true },
    { path: "live", historyTurnId: undefined, supplied: null, expected: false },
  ])(
    "attributes the quota reply to its turn ($path, $historyTurnId, $expected)",
    async ({ path, historyTurnId, supplied, expected }) => {
      const turnId = "quota-terminal";
      const partial = "This part was completed.";
      const history = vi
        .fn<LaneHost["events"]>()
        .mockResolvedValue([
          historyTurnId
            ? { kind: "agent-message", content: partial, id: historyTurnId }
            : { kind: "agent-message", content: partial, turn_id: turnId },
          { kind: "agent-message", content: "This belongs to another turn.", turn_id: "later" },
        ]);
      const { lanes, lives } = host({ events: history, endedTurns: async () => [] });
      const root = directory();
      const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
      const before = service(lanes, root, "before-quota", send);
      before.designate(OWNER);
      await assignWorker(before);
      lives.set(WORKER, { status: "idle", usageLimitPending: true });
      await before.laneTurnEnded(WORKER, turnId, "usage-limit", 100, historyTurnId, supplied);
      await before.catchUp();
      expect(send).not.toHaveBeenCalled();
      if (path === "restart") await before.close();
      const after = path === "restart" ? service(lanes, root, "after-quota", send) : before;

      lives.set(WORKER, {
        status: "idle",
        usageLimit: { kind: "weekly", resetsAt: now + 120_000 },
      });
      await after.catchUp();
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0]?.[2]?.includes(partial)).toBe(expected);
      expect(send.mock.calls[0]?.[2]).not.toContain("This belongs to another turn.");
    },
  );

  it.each(["limit:turn:legacy-turn", `limit:${now + 60_000}`])(
    "adopts a legacy quota key %s until the next recovery",
    async (storedKey) => {
      const { orchestration, delivered, lives, tick } = await supervised();
      orchestration.registry.updateReports(LEAD, (lead, keys) =>
        keys.remember(lead.lanes[0]!, storedKey),
      );
      const limited = { status: "idle", usageLimit: { kind: "weekly", resetsAt: now + 60_000 } };
      lives.set(WORKER, limited);
      await tick(0);
      expect(delivered).toHaveLength(0);
      await orchestration.limitEnded(WORKER);
      await tick(20_000);
      expect(delivered).toHaveLength(1);
    },
  );

  it("projects an automatic limit once, refuses delegation until reset and leaves retries in place", async () => {
    const { orchestration, delivered, lives, calls, tick, list, read } = await supervised();
    const usageLimit = {
      kind: "weekly",
      resetsAt: now + 60_000,
      continueAt: now + 90_000,
      manual: null,
    };
    lives.set(WORKER, {
      status: "idle",
      sendEnabled: true,
      usageLimit: { ...usageLimit, message: "native message", deviceId: "device" },
    });
    await tick(0);
    await tick(20_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("usage limit (weekly)");
    expect(delivered[0]).toContain(new Date(usageLimit.resetsAt).toISOString());
    expect(delivered[0]).toContain(new Date(usageLimit.continueAt).toISOString());
    expect((await read()).usageLimit).toEqual(usageLimit);
    expect((await list()).usageLimit).toEqual(usageLimit);
    const send = () =>
      orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "next" });
    expect(parse(await send())).toEqual({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-usage-limited",
      resetsAt: usageLimit.resetsAt,
      continueAt: usageLimit.continueAt,
    });
    expect(calls).toEqual([]);
    await tick(60_000);
    expect(parse(await send())).toMatchObject({ accepted: true, operation: "send" });
    expect(calls).toHaveLength(1);
  });

  it("projects a managed Claude five-hour hold until reset without blocking a fresh task", async () => {
    const { orchestration, lives, calls, list, read } = await supervised({ agent: "claude-code" });
    const resetsAt = now + 60_000;
    const hold = { kind: "five-hour", resetsAt, continueAt: null, manual: "restarted" };
    const live = { status: "idle", executionMode: "claude-managed", sendEnabled: true };
    lives.set(WORKER, { ...live, usageLimit: hold });
    const send = () =>
      orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "a fresh task" });

    vi.setSystemTime(resetsAt - 1);
    expect(await list()).toHaveProperty("usageLimit", hold);
    expect(await read()).toHaveProperty("usageLimit", hold);
    expect(parse(await send())).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-usage-limited",
      resetsAt,
    });
    expect(calls).toEqual([]);

    vi.setSystemTime(resetsAt);
    expect(await list()).not.toHaveProperty("usageLimit");
    expect(await read()).not.toHaveProperty("usageLimit");
    expect(parse(await send())).toMatchObject({ accepted: true, operation: "send" });
    expect(calls).toEqual([
      expect.objectContaining({ sessionId: WORKER, operation: "send", text: "a fresh task" }),
    ]);

    for (const limit of [
      { ...hold, resetsAt: null, manual: "reset-unknown" },
      { ...hold, continueAt: resetsAt + 30_000, manual: null },
    ]) {
      lives.set(WORKER, { ...live, usageLimit: limit });
      expect(await list()).toHaveProperty("usageLimit", limit);
      expect(await read()).toHaveProperty("usageLimit", limit);
    }
  });

  it("does not report the same weekly reset after unrelated reports fill the worker's history", async () => {
    const caughtUp = Array.from({ length: 64 }, (_, index) => ({
      turnId: `catch-up-${index}`,
      outcome: "completed",
      startedAt: new Date(now + 1000).toISOString(),
      endedAt: new Date(now + 2000 + index).toISOString(),
      replyText: "A separate task finished.",
    }));
    let history: typeof caughtUp = [];
    const { delivered, lives, orchestration, tick } = await supervised({
      endedTurns: async () => history,
    });
    const weekly = { kind: "weekly", resetsAt: now + 48 * 3600_000, manual: "reset-too-far" };
    const weeklyReports = () => delivered.filter((text) => text.includes("usage limit (weekly)"));
    lives.set(WORKER, { status: "idle", usageLimit: weekly });
    await tick(0);
    expect(weeklyReports()).toHaveLength(1);

    // The native reader only returns a short recent window on each sweep.
    for (let index = 0; index < caughtUp.length; index += 16) {
      history = caughtUp.slice(index, index + 16);
      await tick(80_000 + (index / 16) * 20_000);
    }
    expect(delivered.some((text) => text.includes("A separate task finished."))).toBe(true);
    expect(orchestration.status(LEAD)?.lanes[0]?.reportedTurns).toHaveLength(64);

    lives.set(WORKER, {
      status: "idle",
      usageLimit: { ...weekly, resetsAt: weekly.resetsAt + 60_000 },
    });
    await tick(160_000);
    expect(weeklyReports()).toHaveLength(1);
  });

  it.each([
    { name: "the account changed", cachedReset: 60_000, latestReset: null },
    { name: "the current account is still limited", cachedReset: 60_000, latestReset: 120_000 },
    { name: "the reset passed with a stale marker", cachedReset: -10_000, latestReset: null },
  ])(
    "refreshes account limits before a Worker send when $name",
    async ({ cachedReset, latestReset }) => {
      const refresh = vi.fn<NonNullable<LaneHost["refreshWorkerUsageLimit"]>>();
      const { orchestration, lives, calls, list } = await supervised({
        refreshWorkerUsageLimit: refresh,
      });
      const usageLimit = {
        kind: "weekly",
        resetsAt: now + cachedReset,
        continueAt: null,
        manual: null,
      };
      const limited = { status: "idle", sendEnabled: false, usageLimit, revision: 3 };
      lives.set(WORKER, limited);
      refresh.mockImplementation(async () => {
        lives.set(WORKER, {
          ...limited,
          revision: 4,
          sendEnabled: latestReset === null,
          usageLimit: latestReset === null ? null : { ...usageLimit, resetsAt: now + latestReset },
        });
        return true;
      });

      expect((await list()).usageLimit).toEqual(usageLimit);
      expect(refresh).not.toHaveBeenCalled();
      const result = parse(
        await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "next" }),
      );
      expect(refresh).toHaveBeenCalledExactlyOnceWith(WORKER);
      if (latestReset === null) {
        expect(result).toMatchObject({ accepted: true, operation: "send" });
        expect(calls).toEqual([
          expect.objectContaining({ sessionId: WORKER, operation: "send", expectedRevision: 4 }),
        ]);
      } else {
        expect(result).toEqual({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "worker-usage-limited",
          resetsAt: now + latestReset,
          continueAt: null,
        });
        expect(calls).toEqual([]);
      }
    },
  );

  it("sends once after the announced Devin reset when the Provider skips quota refresh", async () => {
    const refresh = vi.fn<NonNullable<LaneHost["refreshWorkerUsageLimit"]>>(async () => undefined);
    const { orchestration, lives, calls } = await supervised({
      agent: "devin",
      refreshWorkerUsageLimit: refresh,
    });
    lives.set(WORKER, {
      status: "idle",
      sendEnabled: true,
      usageLimit: { kind: "weekly", resetsAt: now - 10_000, continueAt: null },
    });
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "next" })),
    ).toMatchObject({ accepted: true, operation: "send" });
    expect(refresh).toHaveBeenCalledExactlyOnceWith(WORKER);
    expect(calls).toEqual([expect.objectContaining({ sessionId: WORKER, operation: "send" })]);
  });

  it.each(["returns false", "throws"] as const)(
    "does not send after the announced Devin reset when quota refresh %s",
    async (result) => {
      const refresh = vi.fn(async () => {
        if (result === "throws") throw new Error("quota probe failed");
        return false;
      });
      const { orchestration, lives, calls } = await supervised({
        agent: "devin",
        refreshWorkerUsageLimit: refresh,
      });
      const resetsAt = now - 10_000;
      lives.set(WORKER, {
        status: "idle",
        sendEnabled: true,
        usageLimit: { kind: "weekly", resetsAt, continueAt: null },
      });
      expect(
        parse(await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "next" })),
      ).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "worker-usage-limited",
        resetsAt,
      });
      expect(refresh).toHaveBeenCalledExactlyOnceWith(WORKER);
      expect(calls).toEqual([]);
    },
  );

  it("does not send on an expired marker when account limits cannot be verified", async () => {
    const refresh = vi.fn(async () => false);
    const { orchestration, lives, calls } = await supervised({ refreshWorkerUsageLimit: refresh });
    const resetsAt = now - 10_000;
    lives.set(WORKER, {
      status: "idle",
      sendEnabled: true,
      usageLimit: { kind: "weekly", resetsAt },
    });
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "next" })),
    ).toMatchObject({ accepted: false, reason: "worker-usage-limited", resetsAt });
    expect(refresh).toHaveBeenCalledExactlyOnceWith(WORKER);
    expect(calls).toEqual([]);
  });

  it("does not send when the Worker is unassigned during account limit refresh", async () => {
    const refresh = vi.fn<NonNullable<LaneHost["refreshWorkerUsageLimit"]>>();
    const { orchestration, lives, calls } = await supervised({ refreshWorkerUsageLimit: refresh });
    lives.set(WORKER, {
      status: "idle",
      sendEnabled: true,
      usageLimit: { kind: "weekly", resetsAt: now + 60_000 },
    });
    refresh.mockImplementation(async () => {
      orchestration.removeWorker(LEAD, WORKER);
      lives.delete(WORKER);
      return true;
    });
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "next" })),
    ).toEqual({ accepted: false, controlOutcome: "not-dispatched", reason: "worker-not-assigned" });
    expect(calls).toEqual([]);
  });

  it("rearms a stalled turn only after progress and skips waiting, truncated and missing signals", async () => {
    const { delivered, lives, tick, read } = await supervised({ scope: { stallMinutes: 3 } });
    const running = {
      status: "running",
      turnId: "turn",
      streamText: "started",
      workerProgress: "thinking-1",
      commands: [],
      revision: 1,
    };
    lives.set(WORKER, running);
    await tick(0);
    lives.set(WORKER, { ...running, revision: 2 });
    await tick(180_001);
    await tick(360_000);
    expect(delivered).toEqual([]);
    await tick(360_001);
    await tick(380_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("may be stalled");
    expect((await read()).noProgressForMs).toBe(380_000);
    lives.set(WORKER, { ...running, workerProgress: "thinking-2" });
    await tick(400_000);
    await tick(759_999);
    expect(delivered).toHaveLength(1);
    await tick(760_001);
    expect(delivered).toHaveLength(2);

    const states = [
      { ...running, status: "awaiting-approval" },
      { ...running, questions: [{ id: "question" }] },
      { ...running, streamTextTruncated: true, workerProgress: undefined },
      { ...running, streamText: undefined, workerProgress: undefined },
      { ...running, commands: undefined },
    ];
    for (const [index, state] of states.entries()) {
      lives.set(WORKER, state);
      await tick(800_000 + 400_000 * index);
      expect(await read()).not.toHaveProperty("noProgressForMs");
    }
    expect(delivered).toHaveLength(2);
  });

  it("observes a new dispatch after restart without inheriting the previous turn's silence", async () => {
    const { orchestration, delivered, lives, tick } = await supervised({
      scope: { stallMinutes: 3 },
    });
    const active = {
      status: "running",
      turnId: "before-restart",
      workerProgress: "1",
      commands: [],
    };
    lives.set(WORKER, active);
    await tick(0);
    await orchestration.close();
    vi.setSystemTime(now + 3_600_000);
    const resumed = service(
      orchestration.lanes,
      orchestration.registry.dataDir,
      "new-boot",
      (_id, _device, report) => {
        delivered.push(report);
        return false;
      },
    );
    const read = async () => parse(await resumed.call(LEAD, "worker_read", { worker: "worker-1" }));
    await resumed.catchUp();
    expect((await read()).noProgressForMs).toBe(0);
    vi.setSystemTime(now + 3_780_001);
    await resumed.catchUp();
    expect(delivered).toEqual([]);
    lives.set(WORKER, { status: "idle", sendEnabled: true });
    expect(
      parse(await resumed.call(LEAD, "worker_send", { worker: "worker-1", text: "new task" })),
    ).toMatchObject({ accepted: true, operation: "send" });

    // The first post-send read can still be the pre-dispatch observation.
    lives.set(WORKER, active);
    expect(await read()).not.toHaveProperty("noProgressForMs");
    lives.set(WORKER, { ...active, turnId: "after-restart" });
    await resumed.catchUp();
    expect((await read()).noProgressForMs).toBe(0);
    vi.setSystemTime(now + 4_140_002);
    await resumed.catchUp();
    expect(delivered).toEqual([expect.stringContaining("may be stalled")]);
  });

  it("does not count computer sleep as time without progress", async () => {
    const { delivered, lives, tick } = await supervised({ scope: { stallMinutes: 3 } });
    const active = { status: "running", turnId: "asleep", workerProgress: "1", commands: [] };
    lives.set(WORKER, active);
    try {
      await tick(0);
      // Awake for 170 seconds, then asleep for two hours.
      await tick(170_000);
      sleep.intervals = [[now + 170_000, now + 170_000 + 7_200_000]];
      await tick(170_000 + 7_200_000);
      expect(delivered).toEqual([]);
      // Awake again, the time before sleeping still counts: 170 s + 190 s passes the
      // 2 × 3-minute delivery point, while 190 s alone would not.
      await tick(170_000 + 7_200_000 + 190_001);
      expect(delivered).toEqual([expect.stringContaining("may be stalled")]);
    } finally {
      sleep.intervals = [];
    }
  });

  const EIGHT_HOURS = 8 * 3_600_000;
  /** The computer sleeps eight hours right after [at]. */
  const sleepAfter = (at: number) => {
    sleep.intervals = [[now + at, now + at + EIGHT_HOURS]];
  };

  it("shows the Project Agent only the awake time without progress after eight hours asleep", async () => {
    const { lives, tick, read, list } = await supervised({ scope: { stallMinutes: 3 } });
    lives.set(WORKER, { status: "running", turnId: "asleep", workerProgress: "1", commands: [] });
    try {
      await tick(0);
      await tick(100_000);
      sleepAfter(100_000);
      await tick(100_000 + EIGHT_HOURS + 20_000);
      expect((await read()).noProgressForMs).toBe(120_000);
      expect((await list()).noProgressForMs).toBe(120_000);
    } finally {
      sleep.intervals = [];
    }
  });

  it("does not deduct a sleep that began after the Worker was observed", async () => {
    const { lives, tick, read } = await supervised({ scope: { stallMinutes: 3 } });
    lives.set(WORKER, { status: "running", turnId: "read", workerProgress: "1", commands: [] });
    try {
      await tick(0);
      // The computer fell asleep while reading history, after this observation was taken.
      sleep.intervals = [[now + 100_001, now + 100_001 + EIGHT_HOURS]];
      await tick(100_000);
      expect((await read()).noProgressForMs).toBe(100_000);
    } finally {
      sleep.intervals = [];
    }
  });

  it("starts the offline grace after waking and reports only the awake offline time", async () => {
    const { delivered, lives, tick, read } = await supervised();
    lives.set(WORKER, { status: "disconnected", reason: "codex-disconnected" });
    try {
      await tick(0);
      sleepAfter(0);
      await tick(EIGHT_HOURS + 10_000);
      expect(delivered).toEqual([]);
      expect((await read()).offline).toMatchObject({ durationMs: 10_000 });
      await tick(EIGHT_HOURS + 60_001);
      expect(delivered).toEqual([expect.stringContaining("offline for 1m")]);
    } finally {
      sleep.intervals = [];
    }
  });

  it("writes a long command's awake duration after eight hours asleep", async () => {
    const { orchestration, delivered, lives, tick } = await supervised();
    const live = {
      executionMode: "codex-managed",
      status: "running",
      turnId: "working",
      streamText: "",
      commands: [{ id: "slept-tool", startedAt: now }],
    };
    lives.set(WORKER, live);
    try {
      await tick(0);
      sleepAfter(0);
      lives.set(WORKER, { ...live, revision: 25 });
      await tick(EIGHT_HOURS + 1_200_001);
      await tick(EIGHT_HOURS + 3_620_000);
      lives.set(WORKER, { status: "idle" });
      await tick(EIGHT_HOURS + 3_640_000);
      await orchestration.laneTurnEnded(WORKER, "working", "completed");
      expect(delivered).toEqual([expect.stringContaining("a command ran for at least 1h 00m.")]);
    } finally {
      sleep.intervals = [];
    }
  });

  it("still reports two hours awake without progress", async () => {
    const { delivered, lives, tick } = await supervised({ scope: { stallMinutes: 3 } });
    lives.set(WORKER, { status: "running", turnId: "awake", workerProgress: "1", commands: [] });
    await tick(0);
    await tick(7_200_000);
    expect(delivered).toEqual([expect.stringContaining("may be stalled")]);
  });

  it("hides an old silence timer as soon as output or a running command is observed", async () => {
    const { delivered, lives, tick, list, read } = await supervised({ scope: { stallMinutes: 3 } });
    const active = { status: "running", turnId: "busy", workerProgress: "1", commands: [] };
    lives.set(WORKER, active);
    await tick(0);
    await tick(180_001);
    expect((await read()).noProgressForMs).toBe(180_001);
    lives.set(WORKER, { ...active, workerProgress: "2" });
    expect(await read()).not.toHaveProperty("noProgressForMs");
    await tick(200_000);
    lives.set(WORKER, { ...active, workerProgress: "2", commands: [{ id: "watch" }] });
    expect(await list()).not.toHaveProperty("noProgressForMs");
    await tick(4_000_000);
    expect(await read()).not.toHaveProperty("noProgressForMs");
    expect(delivered).toEqual([]);
  });

  it("attaches an overdue command to the next report without waking for a tool wait", async () => {
    const { orchestration, delivered, lives, tick, read } = await supervised();
    const live = {
      executionMode: "codex-managed",
      status: "running",
      turnId: "working",
      streamText: "",
      commands: [{ id: "opaque-private-tool-id", startedAt: now }],
    };
    lives.set(WORKER, live);
    await tick(0);
    lives.set(WORKER, { ...live, revision: 25 });
    await tick(1_200_001);
    expect(delivered).toEqual([]);
    expect(await read()).not.toHaveProperty("noProgressForMs");
    await tick(3_620_000);
    expect(delivered).toEqual([]);
    lives.set(WORKER, { status: "idle" });
    await tick(3_640_000);
    await orchestration.laneTurnEnded(WORKER, "working", "completed");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("turn ended: completed");
    expect(delivered[0]).toContain("a command ran for at least 1h");
    expect(delivered[0]).not.toMatch(/stalled|opaque-private-tool-id/);
    await orchestration.laneTurnEnded(WORKER, "later", "completed");
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).not.toContain("a command ran");
  });

  it("batches Worker completions without postponing a question or a failure", async () => {
    const { orchestration, delivered, tick } = await supervised();
    const second = await assignWorker(orchestration, "codex-branch");
    await orchestration.laneTurnEnded(WORKER, "first", "completed");
    expect(orchestration.roles().get(LEAD)).toMatchObject({ reports: 1 });
    await tick(45_000);
    await orchestration.laneTurnEnded(second, "second", "completed");
    expect(delivered).toEqual([]);
    expect(orchestration.roles().get(LEAD)).toMatchObject({ reports: 1 });
    expect(orchestration.registry.get(LEAD)?.reportDeliveries?.[0]?.parts).toHaveLength(2);
    await tick(60_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain('Worker "worker-1" (Codex) · turn ended: completed');
    expect(delivered[0]).toContain('Worker "worker-2" (Codex) · turn ended: completed');
    expect(orchestration.status(LEAD)?.autoTurns).toBe(1);

    await orchestration.laneTurnEnded(WORKER, "third", "completed");
    await orchestration.laneWaiting(second, "question", "waiting-input");
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toContain("an answer to its question");
    expect(delivered[1]).toContain("turn ended: completed");
    expect(delivered[1]!.indexOf("turn ended: completed")).toBeLessThan(
      delivered[1]!.indexOf("an answer to its question"),
    );

    await orchestration.laneTurnEnded(second, "failed-turn", "failed");
    expect(delivered).toHaveLength(3);
    expect(delivered[2]).toContain("turn ended: failed");
    await tick(140_000);
    expect(delivered).toHaveLength(3);
  });

  it("excludes a mid-turn summary from a stopped Claude Worker report", async () => {
    const lane = {
      id: "w",
      name: "worker-1",
      sessionId: "worker",
      agent: "claude-code",
      workspaceId: "workspace",
      policyId: null,
      title: null,
      createdAt: new Date(0).toISOString(),
      reportedTurns: [],
      lastReport: null,
    } satisfies Parameters<typeof turnReport>[1];
    const report = await turnReport(
      {
        events: async () => [
          {
            turn_id: "turn",
            kind: "agent-message",
            content: "Only the interim summary",
            claude_update_summary: true,
          },
        ],
      },
      lane,
      "turn",
      "cancelled",
      1_000,
      undefined,
      undefined,
      Date.now(),
    );
    expect(report?.text).toContain("turn ended: cancelled");
    expect(report?.text).not.toContain("Only the interim summary");
    expect(report?.text).toContain("(no reply was recorded)");
    expect(report?.reply).toBeNull();
  });

  it("counts a Worker result while its history read is outstanding and while it awaits batching", async () => {
    const { orchestration, delivered, tick } = await supervised();
    await assignWorker(orchestration, "codex-branch");
    const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<LaneHost["events"]>>>();
    const events = vi.spyOn(orchestration.lanes, "events").mockReturnValueOnce(promise);

    const completion = orchestration.laneTurnEnded(WORKER, "native-turn", "completed");
    expect(events).toHaveBeenCalledOnce();
    expect(orchestration.roles().get(LEAD)).toMatchObject({ reports: 1 });
    expect(delivered).toEqual([]);

    resolve([{ kind: "agent-message", content: "Worker reply", turn_id: "native-turn" }]);
    await completion;
    expect(orchestration.roles().get(LEAD)).toMatchObject({ reports: 1 });
    expect(delivered).toEqual([]);

    await tick(60_000);
    expect(delivered).toHaveLength(1);
    expect(orchestration.roles().get(LEAD)).toMatchObject({ reports: 0 });
  });

  it("automatically delivers an unsent completion preserved across shutdown", async () => {
    const { orchestration, delivered } = await supervised();
    await assignWorker(orchestration, "codex-branch");
    await orchestration.laneTurnEnded(WORKER, "completed-at-shutdown", "completed");
    expect(delivered).toEqual([]);
    await orchestration.close();
    expect(delivered).toEqual([]);
    const resumed = service(
      orchestration.lanes,
      orchestration.registry.dataDir,
      "new-boot",
      (_session, _device, report) => {
        delivered.push(report);
        return false;
      },
    );
    expect(resumed.status(LEAD)).toMatchObject({
      paused: false,
      reportDeliveries: [
        { reportId: expect.any(String), text: expect.stringContaining("turn ended: completed") },
      ],
    });
    expect(await resumed.overview(LEAD)).toMatchObject({ paused: false, pendingReports: 1 });
    expect(
      parse(await resumed.call(LEAD, "worker_send", { worker: "worker-1", text: "next" })),
    ).toMatchObject({ accepted: true });
    await resumed.catchUp();
    expect(delivered).toHaveLength(0);
    await closeReportWindow(resumed);
    expect(delivered).toHaveLength(1);
    expect(await resumed.overview(LEAD)).toMatchObject({ paused: false, pendingReports: 0 });
  });

  it("keeps an actionable approval immediate across bounded batches of completions", async () => {
    const { orchestration, delivered, lives } = await supervised({
      scope: { approvals: ["command"] },
    });
    const second = await assignWorker(orchestration, "codex-branch");
    for (let round = 0; round < 5; round++)
      await orchestration.laneTurnEnded(
        WORKER,
        `round-${round}`,
        "completed",
        null,
        undefined,
        ("reply from round " + round).repeat(250),
      );
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.match(/turn ended: completed/g)).toHaveLength(3);
    lives.set(second, {
      status: "awaiting-approval",
      approvals: [
        {
          requestId: "approval-id",
          supported: true,
          method: "item/commandExecution/requestApproval",
          availableDecisions: ["accept", "decline"],
          command: "check-result",
        },
      ],
    });
    await orchestration.laneWaiting(second, "needs-approval", "awaiting-approval");
    expect(delivered).toHaveLength(2);
    expect(delivered[1]?.match(/turn ended: completed/g)).toHaveLength(2);
    expect(delivered[1]).toContain("worker_approve");
    expect(delivered[1]).toMatch(/"command":\s*"check-result"/);
    for (const text of delivered) expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16_000);
  });

  it("discards a stale stall sample when a Worker begins waiting during a history read", async () => {
    const reading = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let blocked = false;
    const { orchestration, delivered, lives, tick } = await supervised({
      scope: { stallMinutes: 3 },
      endedTurns: async () => {
        if (blocked) {
          reading.resolve();
          await finish.promise;
        }
        return [];
      },
    });
    lives.set(WORKER, { status: "running", turnId: "busy", workerProgress: "quiet", commands: [] });
    await tick(0);
    blocked = true;
    const checking = tick(400_000);
    await reading.promise;
    lives.set(WORKER, { status: "waiting-input", turnId: "busy" });
    await orchestration.laneWaiting(WORKER, "busy", "waiting-input");
    finish.resolve();
    await checking;
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("an answer to its question");
    expect(delivered[0]).not.toContain("stalled");
  });

  it("rechecks a possible stall if model output arrived during the history read", async () => {
    const reading = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let blocked = false;
    const { delivered, lives, tick, read } = await supervised({
      scope: { stallMinutes: 3 },
      endedTurns: async () => {
        if (blocked) {
          reading.resolve();
          await finish.promise;
        }
        return [];
      },
    });
    const active = { status: "running", turnId: "busy", workerProgress: "1", commands: [] };
    lives.set(WORKER, active);
    await tick(0);
    blocked = true;
    const checking = tick(400_000);
    await reading.promise;
    lives.set(WORKER, { ...active, workerProgress: "2" });
    finish.resolve();
    await checking;
    expect(delivered).toEqual([]);
    expect((await read()).noProgressForMs).toBe(0);
  });

  it("starts timing when a live observation is available, even if the scan began much earlier", async () => {
    const observe = vi.fn<NonNullable<LaneHost["observe"]>>();
    const { delivered, lives, tick, read } = await supervised({
      scope: { stallMinutes: 3 },
      observe,
    });
    const active = { status: "running", turnId: "new", workerProgress: "1", commands: [] };
    lives.set(WORKER, active);
    observe.mockImplementation(async () => {
      vi.setSystemTime(now + 3_600_000);
      return active;
    });
    await tick(0);
    expect((await read()).noProgressForMs).toBe(0);
    observe.mockResolvedValue(active);
    await tick(3_650_000);
    expect((await read()).noProgressForMs).toBe(50_000);
    expect(delivered).toEqual([]);
  });

  it("can attach a shorter model stall once and drops it if real activity resumes before a report", async () => {
    const { orchestration, delivered, lives, tick } = await supervised({
      scope: { stallMinutes: 3 },
    });
    const second = await assignWorker(orchestration, "codex-branch");
    const run = { status: "running", turnId: "turn", workerProgress: "thinking-1", commands: [] };
    lives.set(WORKER, run);
    await tick(0);
    await tick(180_001);
    expect(delivered).toEqual([]);
    await orchestration.laneWaiting(second, "approval", "awaiting-approval");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("may be stalled");
    await tick(380_000);
    expect(delivered).toHaveLength(1);

    lives.set(WORKER, { ...run, workerProgress: "thinking-2" });
    await tick(400_000);
    await tick(590_000);
    lives.set(WORKER, { ...run, workerProgress: "thinking-3" });
    await tick(600_000);
    await orchestration.laneWaiting(second, "question", "waiting-input");
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).not.toContain("stalled");
  });

  it("shows occupied Codex sessions without a proven running turn as busy", async () => {
    const { orchestration, lives, list, read, calls } = await supervised();
    lives.set(WORKER, {
      executionMode: "codex-managed",
      executionLocation: "external",
      ownershipReason: "codex-owner-busy",
      reason: "codex-owner-busy",
      status: "idle",
      sendEnabled: false,
    });
    expect(await list()).toMatchObject({ status: "busy", reason: "codex-owner-busy" });
    expect(await read()).toMatchObject({ status: "busy", reason: "codex-owner-busy" });
    expect(await read()).not.toHaveProperty("noProgressForMs");
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "next" })),
    ).toMatchObject({ accepted: false, reason: "codex-owner-busy" });
    expect(calls).toHaveLength(0);
  });

  it("uses externalTurn for a followed Codex Worker and obeys the owner's queue capability", async () => {
    const { orchestration, lives, list, read, calls, delivered, tick } = await supervised({
      scope: { stallMinutes: 3 },
    });
    const followed = {
      executionMode: "codex-follower",
      executionLocation: "external",
      status: "idle",
      sendEnabled: true,
      queueEnabled: false,
      streamText: "",
      commands: [],
      externalTurn: {
        status: "running",
        turnId: "desktop-turn",
        startedAt: new Date(now).toISOString(),
      },
    };
    lives.set(WORKER, followed);
    await tick(0);
    await tick(370_000);
    expect(await list()).toMatchObject({ status: "running", noProgressForMs: 370_000 });
    expect(await read()).toMatchObject({ status: "running", noProgressForMs: 370_000 });
    expect(delivered).toHaveLength(1);
    const send = () =>
      orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "next" });
    expect(parse(await send())).toMatchObject({
      accepted: false,
      reason: "follower-operation-unverified",
    });
    expect(calls).toHaveLength(0);
    lives.set(WORKER, { ...followed, queueEnabled: true });
    expect(parse(await send())).toMatchObject({ accepted: true, operation: "queue-add" });
    expect(calls).toEqual([expect.objectContaining({ operation: "queue-add" })]);
  });

  it("starts a new clock when the followed owner advances before its rollout", async () => {
    const { lives, tick, delivered, read } = await supervised({ scope: { stallMinutes: 3 } });
    const followed = {
      executionMode: "codex-follower",
      status: "running",
      streamText: "",
      commands: [],
      externalTurn: { status: "running", turnId: "old-turn" },
    };
    lives.set(WORKER, { ...followed, turnId: "old-turn" });
    await tick(0);
    lives.set(WORKER, { ...followed, turnId: "new-turn" });
    await tick(180_001);
    expect(delivered).toHaveLength(0);
    expect((await read()).noProgressForMs).toBe(0);
  });

  it("gives Devin time to read a reset and never treats its runner revision as progress", async () => {
    const { delivered, lives, tick, read } = await supervised({ agent: "devin" });
    lives.set(WORKER, {
      status: "idle",
      usageLimitPending: true,
      usageLimit: { kind: "credits", resetsAt: null, continueAt: null, manual: "reset-unknown" },
    });
    await tick(20_000);
    expect(delivered).toEqual([]);
    lives.set(WORKER, {
      status: "idle",
      usageLimit: {
        kind: "credits",
        resetsAt: now + 60_000,
        continueAt: now + 90_000,
        manual: null,
      },
    });
    await tick(40_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("AgentKib will continue");
    lives.set(WORKER, { status: "running", turnId: "devin-turn", revision: 3 });
    await tick(100_000);
    await tick(800_000);
    expect(await read()).not.toHaveProperty("noProgressForMs");
    expect(delivered).toHaveLength(1);
  });

  it("silences only a superseded empty success and keeps the older reply and failure", async () => {
    const at = (offset: number) => new Date(now + offset).toISOString();
    const { orchestration, delivered, tick } = await supervised({
      events: async () => [
        { kind: "agent-message", turn_id: "with-reply", content: "An older useful reply." },
      ],
      endedTurns: async () => [
        {
          turnId: "empty",
          outcome: "completed",
          startedAt: at(1_000),
          endedAt: at(12_000),
        },
        {
          turnId: "with-reply",
          outcome: "completed",
          startedAt: at(13_000),
          endedAt: at(17_000),
        },
        {
          turnId: "failed",
          outcome: "failed",
          startedAt: at(18_000),
          endedAt: at(20_000),
        },
        {
          turnId: "recent",
          outcome: "completed",
          startedAt: at(85_000),
          endedAt: at(90_000),
        },
      ],
    });
    await tick(110_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).not.toContain("turn ended: completed after 11s");
    expect(delivered[0]).toContain("An older useful reply.");
    expect(delivered[0]).toContain("turn ended: failed after 2s");
    expect(delivered[0]).toContain("turn ended: completed after 5s");
    expect(orchestration.status(LEAD)?.lanes[0]?.reportedTurns).toEqual([
      "empty",
      "with-reply",
      "failed",
      "recent",
    ]);
    await tick(140_000);
    expect(delivered).toHaveLength(1);
  });

  it("retries a superseded completion when its history read fails", async () => {
    let canReadReply = false;
    const { orchestration, delivered, tick } = await supervised({
      events: async () => {
        if (!canReadReply) throw new Error("temporary history read failure");
        return [{ kind: "agent-message", turn_id: "older", content: "Recovered reply." }];
      },
      endedTurns: async () => [
        {
          turnId: "older",
          outcome: "completed",
          startedAt: new Date(now + 1_000).toISOString(),
          endedAt: new Date(now + 5_000).toISOString(),
          superseded: true,
        },
      ],
    });
    await tick(80_000);
    expect(delivered).toEqual([]);
    expect(orchestration.status(LEAD)?.lanes[0]?.reportedTurns).toEqual([]);
    canReadReply = true;
    await tick(100_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("Recovered reply.");
  });

  it("batches missed turns and health events into a single turn and preserves the budget and pause", async () => {
    const { delivered, lives, orchestration, tick } = await supervised({
      scope: { maxAutoTurns: 1 },
      endedTurns: async () => [
        {
          turnId: "missed",
          outcome: "completed",
          startedAt: new Date(now).toISOString(),
          endedAt: new Date(now + 1_000).toISOString(),
          replyText: "result",
        },
      ],
    });
    lives.set(WORKER, { status: "disconnected", reason: "codex-disconnected" });
    await tick(0);
    lives.set(WORKER, {
      status: "disconnected",
      reason: "codex-disconnected",
      usageLimit: { kind: "credits", resetsAt: null, continueAt: null, manual: "reset-unknown" },
    });
    await tick(80_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("turn ended");
    expect(delivered[0]).toContain("offline for");
    expect(delivered[0]).toContain("Requires user action (reset-unknown)");
    expect(orchestration.status(LEAD)?.autoTurns).toBe(1);
    lives.set(WORKER, { status: "idle" });
    await tick(100_000);
    expect(delivered).toHaveLength(1);
    expect(orchestration.status(LEAD)).toMatchObject({
      paused: true,
      reason: "auto-turn-limit",
      pendingReports: [expect.stringContaining("connection recovered")],
    });
    await tick(120_000);
    orchestration.resume(LEAD, DEVICE);
    expect(delivered).toHaveLength(2);
  });
});

describe("Worker completion report identities", () => {
  function completion(turnId: string, start: number) {
    return {
      turnId,
      outcome: "completed",
      startedAt: new Date(start).toISOString(),
      endedAt: new Date(start + 1_000).toISOString(),
      replyText: "Identical result from separate turns.",
    };
  }

  it("refuses a Worker task that cannot be registered before dispatch", async () => {
    const { lanes, calls } = host();
    const orchestration = service(lanes);
    orchestration.designate(OWNER);
    await assignWorker(orchestration);
    const lane = orchestration.status(LEAD)!.lanes[0]!;
    const register = vi
      .spyOn(orchestration.registry, "rememberWorkerTask")
      .mockImplementationOnce(() => {
        throw new Error("fixture cannot register task");
      });

    const result = await orchestration.call(LEAD, "worker_send", {
      worker: lane.name,
      text: "Do not send this task",
    });

    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-task-registration-failed",
      requestId: register.mock.calls[0]![2],
    });
    expect(calls.filter(({ kind }) => kind === "control")).toEqual([]);
  });

  it.each(["external-turn", "idle-grace"] as const)(
    "requires two settled Worker scans before reporting an unknown terminal (%s)",
    async (variant) => {
      const { lanes, lives } = host({ endedTurns: async () => [] });
      const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
      const orchestration = service(lanes, directory(), "boot", send);
      await assignWorker(orchestration);
      const lane = orchestration.status(LEAD)!.lanes[0]!;
      orchestration.registry.rememberWorkerTask(LEAD, lane.id, "started-task");
      orchestration.registry.taskStarted(WORKER, "started-task", "native-turn");
      vi.useFakeTimers({ toFake: ["Date"] });
      cleanups.push(() => vi.useRealTimers());
      const now = Date.now();
      const idle = {
        status: "idle",
        runtimeBootId: "boot",
        turnId: null,
        executionMode: variant === "external-turn" ? "codex-follower" : "codex-managed",
        ...(variant === "external-turn" && {
          externalTurn: { status: "running", turnId: "native-turn" },
        }),
      };
      lives.set(WORKER, idle);
      await orchestration.catchUp();
      expect(send).not.toHaveBeenCalled();
      vi.setSystemTime(now + 14_999);
      await orchestration.catchUp();
      expect(send).not.toHaveBeenCalled();
      vi.setSystemTime(now + 16_000);
      if (variant === "external-turn") {
        await orchestration.catchUp();
        expect(send).not.toHaveBeenCalled();
      } else {
        lives.set(WORKER, { ...idle, status: "running", turnId: "next-turn" });
        await orchestration.catchUp();
        lives.set(WORKER, idle);
        vi.setSystemTime(now + 17_000);
        await orchestration.catchUp();
        expect(send).not.toHaveBeenCalled();
        vi.setSystemTime(now + 33_000);
        await orchestration.catchUp();
        expect(send).toHaveBeenCalledOnce();
      }
    },
  );

  it.each([
    ["20 seconds", 20_000],
    ["eight hours", 8 * 3_600_000],
  ])(
    "counts the missing-terminal grace in awake time across a sleep of %s",
    async (_label, asleep) => {
      const { lanes, lives } = host({
        managed: async () => true,
        observe: async () => ({ status: "idle", usageLimit: null }),
        endedTurns: async () => [],
      });
      const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
      const orchestration = service(lanes, directory(), "boot", send);
      const sessionId = await assignWorker(orchestration, "claude-other");
      const lane = orchestration.status(LEAD)!.lanes[0]!;
      orchestration.registry.rememberWorkerTask(LEAD, lane.id, "started-task");
      expect(orchestration.registry.taskStarted(sessionId, "started-task", "native-turn")).toBe(
        true,
      );
      lives.set(sessionId, {
        status: "idle",
        runtimeBootId: "boot",
        executionMode: "claude-managed",
        turnId: null,
      });
      vi.useFakeTimers({ toFake: ["Date"] });
      cleanups.push(() => vi.useRealTimers());
      const start = Date.now();
      try {
        await orchestration.catchUp();
        // Asleep right after the first sample; one second awake after waking.
        sleep.intervals = [[start + 500, start + 500 + asleep]];
        vi.setSystemTime(start + asleep + 1_000);
        await orchestration.catchUp();
        expect(send).not.toHaveBeenCalled();
        vi.setSystemTime(start + asleep + 14_999);
        await orchestration.catchUp();
        expect(send).not.toHaveBeenCalled();
        vi.setSystemTime(start + asleep + 15_000);
        await orchestration.catchUp();
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0]?.[2]).toContain("turn ended: unknown");
      } finally {
        sleep.intervals = [];
      }
    },
  );

  it("confirms a sparse Claude supervision sample against full live state before reporting once", async () => {
    const { lanes, lives } = host({
      managed: async () => true,
      observe: async () => ({ status: "idle", usageLimit: null }),
      endedTurns: async () => [],
    });
    const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const orchestration = service(lanes, directory(), "boot", send);
    const sessionId = await assignWorker(orchestration, "claude-other");
    const lane = orchestration.status(LEAD)!.lanes[0]!;
    orchestration.registry.rememberWorkerTask(LEAD, lane.id, "started-task");
    expect(orchestration.registry.taskStarted(sessionId, "started-task", "native-turn")).toBe(true);
    lives.set(sessionId, {
      status: "idle",
      runtimeBootId: "boot",
      executionMode: "claude-managed",
      turnId: null,
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(() => vi.useRealTimers());
    const now = Date.now();
    await orchestration.catchUp();
    expect(send).not.toHaveBeenCalled();
    vi.setSystemTime(now + 16_000);
    await orchestration.catchUp();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[2]).toContain("turn ended: unknown");
    vi.setSystemTime(now + 32_000);
    await orchestration.catchUp();
    expect(send).toHaveBeenCalledOnce();
  });

  it("reports a settled task as unknown once and still reports its late result after reboot", async () => {
    const root = directory();
    const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    let ended: Array<ReturnType<typeof completion> & { taskTurnId?: string }> = [];
    let historyUnavailable = false;
    const { lanes, lives, calls } = host({
      endedTurns: async (id) => {
        if (id !== WORKER) return [];
        if (historyUnavailable) throw new Error("fixture history unavailable");
        return ended;
      },
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(() => vi.useRealTimers());
    const now = Date.now();
    const before = service(lanes, root, "before-restart", send);
    await assignWorker(before);
    const lane = before.status(LEAD)!.lanes[0]!;
    const started = "original-started-request";
    const queued = "original-queued-request";
    const turnId = "worker-native-turn";
    before.registry.rememberWorkerTask(LEAD, lane.id, started);
    before.registry.rememberWorkerTask(LEAD, lane.id, queued);
    expect(before.registry.taskStarted(WORKER, started, turnId)).toBe(true);

    const idle = {
      sessionId: WORKER,
      executionMode: "codex-managed",
      executionLocation: null,
      ownershipReason: null,
      runtimeBootId: "before-restart",
      revision: 3,
      status: "idle",
      turnId: null,
      approvals: [],
      questions: [],
    };
    const running = { ...idle, executionLocation: "agentkib", status: "running", turnId };
    const tick = (service: OrchestrationService, time: number) => {
      vi.setSystemTime(now + time);
      return service.catchUp();
    };
    lives.set(WORKER, running);
    await tick(before, 20_000);
    lives.set(WORKER, {
      ...running,
      revision: 4,
      status: "awaiting-approval",
      approvals: [{ id: "pending-approval" }],
    });
    await tick(before, 40_000);
    lives.set(WORKER, { ...running, revision: 5, turnId: "replacement-turn" });
    await tick(before, 60_000);
    expect(send).not.toHaveBeenCalled();

    lives.set(WORKER, { ...idle, revision: 6 });
    historyUnavailable = true;
    await tick(before, 70_000);
    expect(send).not.toHaveBeenCalled();
    historyUnavailable = false;
    await tick(before, 80_000);
    await tick(before, 100_000);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[2]).toContain("turn ended: unknown");
    expect(send.mock.calls[0]?.[2]).toContain(started);
    expect(send.mock.calls[0]?.[2]).not.toContain(queued);
    await before.close();

    const after = service(lanes, root, "after-restart", send);
    lives.set(WORKER, { ...idle, runtimeBootId: "after-restart" });
    const late = completion(turnId, now + 1_000);
    await after.laneTurnEnded(WORKER, turnId, late.outcome, 1_000, undefined, late.replyText);
    ended = [{ ...late, turnId: "distinct-history-marker", taskTurnId: turnId }];
    await tick(after, 120_000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[2]).toContain("turn ended: completed");
    expect(send.mock.calls[1]?.[2]).toContain(late.replyText);
    expect(send.mock.calls[0]?.[2]).toContain("Recorded:");
    expect(after.status(LEAD)!.lanes[0]!.reportedTurns).not.toContain(`task-unknown:${started}`);
    expect(after.status(LEAD)!.lanes[0]!.reportedTurns).not.toContain(`task-terminal:${started}`);
    expect(calls).toEqual([]);

    const proved = "original-task-with-history";
    after.registry.rememberWorkerTask(LEAD, lane.id, proved);
    expect(after.registry.taskStarted(WORKER, proved, "proved-turn")).toBe(true);
    ended = [
      ...ended,
      {
        ...completion("proved-history-marker", now + 125_000),
        taskTurnId: "proved-turn",
      },
    ];
    // A just-written native end does not trigger recovery during the ordinary catch-up grace.
    await tick(after, 126_000);
    expect(send).toHaveBeenCalledTimes(2);
    await tick(after, 150_000);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2]?.[2]).toContain(proved);
    expect(send.mock.calls[2]?.[2]).toContain("turn ended: completed");
  });

  it.each(["live-first", "history-first"] as const)(
    "reports a receipt-proven Claude terminal turn once across restart (%s)",
    async (order) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      cleanups.push(() => vi.useRealTimers());
      const now = Date.now();
      const endedAt = now + 5_000;
      const root = directory();
      const transcript = path.join(root, "terminal.jsonl");
      const worker = "claude-other";
      const nativeId = randomUUID();
      const pluginTurn = randomUUID();
      const prompt = randomUUID();
      const replyId = randomUUID();
      const marker = randomUUID();
      const requestId = randomUUID();
      const reply = "Worker results from the native transcript.";
      const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
      const { lanes, lives } = host({
        managed: async () => true,
        endedTurns: async (id) =>
          id === worker ? claudeWorkerHistoryTurns(transcript, nativeId) : [],
        events: async () => [{ id: replyId, kind: "agent-message", content: reply }],
      });
      const before = service(lanes, root, "before-restart", send);
      await assignWorker(before, worker);
      const lane = before.status(LEAD)!.lanes[0]!;
      before.registry.rememberWorkerTask(LEAD, lane.id, requestId);
      const identity = { commandId: randomUUID(), bindingId: randomUUID(), nativeId };
      claimManagedCommand(root, requestId, worker, "fixture", DEVICE, {
        ...identity,
        operation: "send",
        executionMode: "claude-follower",
      });
      dispatchManagedCommand(root, requestId);
      annotateManagedInputMessage(root, {
        ...identity,
        requestId,
        sessionId: worker,
        messageId: prompt,
      });
      finishManagedCommand(root, requestId, {
        accepted: true,
        requestId,
        controlOutcome: "accepted",
      });
      expect(before.registry.taskStarted(worker, requestId, pluginTurn)).toBe(true);
      const rows = [
        {
          type: "user",
          uuid: prompt,
          timestamp: new Date(now + 1_000).toISOString(),
          message: { content: "Check the change" },
        },
        {
          type: "assistant",
          uuid: replyId,
          parentUuid: prompt,
          timestamp: new Date(endedAt - 1).toISOString(),
          message: { content: [{ type: "text", text: reply }] },
        },
        {
          type: "system",
          subtype: "turn_duration",
          uuid: marker,
          parentUuid: replyId,
          timestamp: new Date(endedAt).toISOString(),
        },
      ];
      writeFileSync(
        transcript,
        rows
          .map((row) => JSON.stringify({ ...row, sessionId: nativeId, entrypoint: "cli" }))
          .join("\n") + "\n",
      );
      if (order === "live-first") {
        vi.setSystemTime(endedAt + 7_000);
        await before.laneTurnEnded(
          worker,
          pluginTurn,
          "completed",
          4_000,
          undefined,
          reply,
          endedAt,
        );
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0]?.[2]).toContain(`Completed: ${new Date(endedAt).toISOString()}`);
      }
      await before.close();

      const after = service(lanes, root, "after-restart", send);
      lives.set(worker, {
        status: "idle",
        turnId: null,
        sendEnabled: true,
        runtimeBootId: "after-restart",
        executionMode: "claude-follower",
        executionLocation: "terminal",
      });
      vi.setSystemTime(endedAt + 20_000);
      await after.catchUp();
      vi.setSystemTime(endedAt + 40_000);
      await after.catchUp();
      await after.laneTurnEnded(worker, pluginTurn, "completed", 4_000, undefined, reply, endedAt);

      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0]?.[2]).toContain(`Worker turn: \`${pluginTurn}\``);
      expect(send.mock.calls[0]?.[2]).toContain(`Task requests: \`${requestId}\``);
      expect(send.mock.calls[0]?.[2]).not.toContain("turn ended: unknown");
      const saved = new LeadRegistry(root, "later");
      expect(saved.workerTurnTaskSources(LEAD, lane.id, `claude-history:${marker}`)).toEqual([
        { requestId, source: "worker-send" },
      ]);
      expect(saved.unreportedStartedTasks(LEAD, lane.id)).toEqual([]);
    },
  );

  it("links only an unambiguous receipt for the assigned session and a bound task", async () => {
    const root = directory();
    const { lanes } = host({ managed: async () => true });
    const fixture = service(lanes, root);
    const worker = await assignWorker(fixture, "claude-other");
    const lane = fixture.status(LEAD)!.lanes[0]!;
    const prompt = randomUUID();
    const add = (receiptSession: string, turnId: string) => {
      const requestId = randomUUID();
      fixture.registry.rememberWorkerTask(LEAD, lane.id, requestId);
      const identity = { commandId: randomUUID(), bindingId: randomUUID(), nativeId: randomUUID() };
      claimManagedCommand(root, requestId, receiptSession, "fixture", DEVICE, {
        ...identity,
        operation: "send",
        executionMode: "claude-follower",
      });
      dispatchManagedCommand(root, requestId);
      annotateManagedInputMessage(root, {
        ...identity,
        requestId,
        sessionId: receiptSession,
        messageId: prompt,
      });
      expect(fixture.registry.taskStarted(worker, requestId, turnId)).toBe(true);
    };
    const read = () =>
      fixture.registry.workerHistoryTurnIds(LEAD, lane, [
        { turnId: "native-history", taskTurnId: prompt },
      ]);
    const liveId = randomUUID();
    add(worker, liveId);
    add("different-session", randomUUID());
    expect(read()).toEqual(new Set(["native-history", prompt, liveId]));
    add(worker, randomUUID());
    expect(read()).toEqual(new Set(["native-history", prompt]));
  });

  it.each(["unpaired", "receipt"] as const)(
    "reports the late native completion after a mistaken time pair and restart (%s)",
    async (evidence) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      cleanups.push(() => vi.useRealTimers());
      const root = directory();
      const now = Date.now();
      const worker = "claude-other";
      const live = {
        turnId: randomUUID(),
        startedAt: new Date(now + 1_000).toISOString(),
        endedAt: new Date(now + 5_000).toISOString(),
        outcome: "completed",
      };
      const native = {
        turnId: `claude-history:${randomUUID()}`,
        taskTurnId: randomUUID(),
        historyTurnId: randomUUID(),
        startedAt: new Date(now + 5_001).toISOString(),
        endedAt: new Date(now + 6_000).toISOString(),
        outcome: "completed",
        replyText: "An independent native result",
      };
      let haveLiveObservation = true;
      const { lanes } = host({
        managed: async () => true,
        events: async () => [
          { id: native.historyTurnId, kind: "agent-message", content: native.replyText },
        ],
        endedTurns: async () => {
          const observed = haveLiveObservation ? [{ ...live }] : [];
          return [...observed, ...claudeWorkerUnobservedTurns([native], observed)];
        },
      });
      const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
      const before = service(lanes, root, "before-restart", send);
      await assignWorker(before, worker);
      const lead = before.status(LEAD)!;
      const lane = lead.lanes[0]!;
      vi.setSystemTime(now + 25_000);
      await before.laneTurnEnded(
        worker,
        live.turnId,
        "completed",
        4_000,
        undefined,
        "The first result",
        now + 5_000,
      );
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0]?.[2]).toContain("The first result");
      expect(
        before.registry.reportedKeys(lead, lane, [live.turnId, native.turnId, native.taskTurnId]),
      ).toEqual(new Set([live.turnId]));
      expect(before.registry.workerHistoryTurnIds(LEAD, lane, [live])).toEqual(
        new Set([live.turnId]),
      );
      await before.close();

      const after = service(lanes, root, "after-restart", send);
      if (evidence === "unpaired") {
        haveLiveObservation = false;
      } else {
        // Keep the incorrect time match in the scan when a receipt proves a different turn.
        const receiptTurn = randomUUID();
        const requestId = randomUUID();
        const identity = {
          commandId: randomUUID(),
          bindingId: randomUUID(),
          nativeId: randomUUID(),
        };
        after.registry.rememberWorkerTask(LEAD, lane.id, requestId);
        claimManagedCommand(root, requestId, worker, "fixture", DEVICE, {
          ...identity,
          operation: "send",
          executionMode: "claude-follower",
        });
        dispatchManagedCommand(root, requestId);
        annotateManagedInputMessage(root, {
          ...identity,
          requestId,
          sessionId: worker,
          messageId: native.taskTurnId,
        });
        expect(after.registry.taskStarted(worker, requestId, receiptTurn)).toBe(true);
      }
      await after.catchUp();
      await after.catchUp();
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]?.[2]).toContain("An independent native result");
    },
  );

  it.each([-1_000, 1_000])(
    "reports a history and late bridge pair once in the same batch (bridge offset %i ms)",
    async (bridgeOffset) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      cleanups.push(() => vi.useRealTimers());
      const worker = "claude-other";
      const reply = "Review completed.";
      const endedAt = Date.now() + 5_000;
      const native = {
        turnId: `claude-history:${randomUUID()}`,
        taskTurnId: randomUUID(),
        startedAt: new Date(endedAt - 4_000).toISOString(),
        endedAt: new Date(endedAt).toISOString(),
        outcome: "completed",
        replyText: reply,
      };
      const bridge = {
        turnId: randomUUID(),
        startedAt: native.startedAt,
        endedAt: new Date(endedAt + bridgeOffset).toISOString(),
        outcome: "completed",
      };
      let bridgeArrived = false;
      const { lanes } = host({
        managed: async () => true,
        endedTurns: async (id) => {
          if (id !== worker) return [];
          const observed = bridgeArrived ? [{ ...bridge }] : [];
          return [...observed, ...claudeWorkerUnobservedTurns([native], observed)];
        },
      });
      const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
      const orchestration = service(lanes, directory(), "boot", send);
      await orchestration.assignWorkers({ ...OWNER, workers: [worker, WORKER] });

      vi.setSystemTime(endedAt + 20_000);
      await orchestration.catchUp();
      expect(orchestration.roles().get(LEAD)).toMatchObject({ reports: 1 });
      expect(send).not.toHaveBeenCalled();

      vi.setSystemTime(endedAt + 30_000);
      bridgeArrived = true;
      await orchestration.laneTurnEnded(
        worker,
        bridge.turnId,
        "completed",
        4_000,
        undefined,
        reply,
        endedAt + bridgeOffset,
      );
      await orchestration.laneTurnEnded(
        WORKER,
        "other-worker-turn",
        "completed",
        4_000,
        undefined,
        reply,
        endedAt + 2_000,
      );
      expect(orchestration.roles().get(LEAD)).toMatchObject({ reports: 1 });
      expect(send).not.toHaveBeenCalled();

      expect(orchestration.registry.get(LEAD)?.reportDeliveries?.[0]?.parts).toHaveLength(2);
      vi.setSystemTime(endedAt + 80_000);
      await orchestration.catchUp();
      expect(send).toHaveBeenCalledOnce();
      const text = send.mock.calls[0]![2];
      expect(text.match(/Review completed\./g)).toHaveLength(2);
      expect(text.match(/Worker "worker-1"/g)).toHaveLength(1);
      expect(text.match(/Worker "worker-2"/g)).toHaveLength(1);
      const lead = orchestration.status(LEAD)!;
      expect(
        orchestration.registry.reportedKeys(lead, lead.lanes[0]!, [native.turnId, bridge.turnId]),
      ).toEqual(new Set([native.turnId]));
    },
  );

  it("reports 60 terminal completions once each across the observation window, including three receipts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(() => vi.useRealTimers());
    const now = Date.now();
    const at = (offset: number) => new Date(now + offset).toISOString();
    const root = directory();
    const nativeId = randomUUID();
    const file = path.join(root, "fixture.jsonl");
    const key = conversationReadKey("claude-code", root, nativeId);
    const ledger = new ReadStateLedger(root);
    const worker = "claude-other";
    const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const { lanes } = host({
      managed: async () => true,
      endedTurns: async () => {
        const observed = ledger.recentTerminalResults(key).flatMap(({ result, startedAt }) =>
          result.turnId && result.completedAt
            ? [
                {
                  turnId: result.turnId,
                  startedAt,
                  endedAt: result.completedAt,
                  outcome: "completed",
                },
              ]
            : [],
        );
        return [
          ...observed.filter((turn) => turn.startedAt !== null),
          ...claudeWorkerUnobservedTurns(claudeWorkerHistoryTurns(file, nativeId), observed),
        ]
          .sort((a, b) => Date.parse(a.endedAt!) - Date.parse(b.endedAt!))
          .slice(-50);
      },
    });
    const orchestration = service(lanes, root, "boot", send);
    await assignWorker(orchestration, worker);
    await orchestration.update({ ...OWNER, scope: { maxAutoTurns: 100 } });
    const lane = orchestration.status(LEAD)!.lanes[0]!;
    const keys: string[] = [];
    const receiptKeys: string[] = [];
    for (let index = 0; index < 60; index++) {
      const end = 6_000 + index * 30_000;
      const live = randomUUID();
      const prompt = randomUUID();
      const marker = randomUUID();
      keys.push(live);
      const nativeTurnId = `claude-history:${marker}`;
      if ([0, 25, 59].includes(index)) {
        receiptKeys.push(nativeTurnId);
        const requestId = randomUUID();
        const identity = { commandId: randomUUID(), bindingId: randomUUID(), nativeId };
        orchestration.registry.rememberWorkerTask(LEAD, lane.id, requestId);
        claimManagedCommand(root, requestId, worker, "fixture", DEVICE, {
          ...identity,
          operation: "send",
          executionMode: "claude-follower",
        });
        dispatchManagedCommand(root, requestId);
        annotateManagedInputMessage(root, {
          ...identity,
          requestId,
          sessionId: worker,
          messageId: prompt,
        });
        expect(orchestration.registry.taskStarted(worker, requestId, live)).toBe(true);
      }
      // Repeated text must not collapse adjacent native rounds.
      const reply = "Identical reply";
      const rows = [
        { type: "user", uuid: prompt, timestamp: at(end - 4_000), message: { content: "Run" } },
        {
          type: "assistant",
          uuid: randomUUID(),
          timestamp: at(end - 1),
          message: { content: reply },
        },
        { type: "system", subtype: "turn_duration", uuid: marker, timestamp: at(end + 1) },
      ];
      appendFileSync(
        file,
        rows
          .map((row) => JSON.stringify({ ...row, entrypoint: "cli", sessionId: nativeId }))
          .join("\n") + "\n",
      );
      ledger.record(
        key,
        { id: `turn:${live}`, turnId: live, itemId: null, outcome: "ended", completedAt: at(end) },
        false,
        at(end - 4_000),
      );
      observeReadHistory(ledger, key, "claude-code", file);
      vi.setSystemTime(now + end);
      await orchestration.laneTurnEnded(
        worker,
        live,
        "completed",
        4_000,
        undefined,
        reply,
        now + end,
      );
      if (index % 10 === 9) {
        vi.setSystemTime(now + end + 20_000);
        await orchestration.catchUp();
      }
    }
    expect(send).toHaveBeenCalledTimes(60);
    expect(send.mock.calls.every((call) => call[2].includes("Identical reply"))).toBe(true);
    expect(send.mock.calls.filter((call) => call[2].includes("Task requests:"))).toHaveLength(3);
    const reopened = new LeadRegistry(root, "another-boot");
    const lead = reopened.get(LEAD)!;
    expect(reopened.reportedKeys(lead, lead.lanes[0]!, [...keys, ...receiptKeys])).toEqual(
      new Set([...keys, ...receiptKeys]),
    );
  });

  it("does not regenerate a delivered completion after retention, restart, and assigning another Worker", async () => {
    const root = directory();
    const delivered: Array<{ text: string; id: string | undefined }> = [];
    const send: OrchestrationService["sendReport"] = (_lead, _device, text, _canSend, id) => {
      delivered.push({ text, id });
      return false;
    };
    let ended: ReturnType<typeof completion>[] = [];
    const { lanes } = host({ endedTurns: async (id) => (id === WORKER ? ended : []) });
    const before = service(lanes, root, "before-restart", send);
    await assignWorker(before);
    const previous = before.status(LEAD)!.lanes[0]!;
    const joined = Date.parse(previous.createdAt);
    const original = completion("native-turn-already-delivered", joined + 1_000);
    await before.laneTurnEnded(
      WORKER,
      original.turnId,
      original.outcome,
      1_000,
      undefined,
      original.replyText,
    );
    expect(delivered).toEqual([
      { text: expect.stringContaining(original.replyText), id: expect.any(String) },
    ]);

    before.registry.update(LEAD, (lead) => {
      const lane = lead.lanes[0]!;
      // Age the completion out of both bounded caches.
      for (let index = 0; index < 65; index++)
        lane.reportedTurns.push(
          index % 2 ? `rollout-${index}` : `rollout-${index}:awaiting-approval`,
        );
      for (let index = 0; index < 200; index++)
        lead.records.push({
          at: new Date(joined + index).toISOString(),
          kind: "send",
          laneId: lane.id,
          requestId: `send-${index}`,
          outcome: "accepted",
        });
    });
    expect(before.status(LEAD)!.lanes[0]!.reportedTurns).not.toContain(original.turnId);
    expect(before.status(LEAD)!.records.some(({ kind }) => kind === "report")).toBe(false);
    await before.close();

    const after = service(lanes, root, "after-restart", send);
    await assignWorker(after, "codex-branch");
    expect(after.status(LEAD)!.lanes.map(({ sessionId }) => sessionId)).toEqual([
      WORKER,
      "codex-branch",
    ]);
    ended = [original];
    await after.catchUp(joined + 120_000);
    expect(delivered).toHaveLength(1);

    ended = [original, completion("genuinely-missed-turn", joined + 130_000)];
    await after.catchUp(joined + 220_000);
    await after.catchUp(joined + 240_000);
    expect(delivered).toHaveLength(1);
    await closeReportWindow(after);
    expect(delivered).toHaveLength(2);
    const reply = (text: string) => text.split("\n\n---\n\n")[1];
    expect(reply(delivered[1]!.text)).toBe(reply(delivered[0]!.text));
    expect(delivered[1]?.text).toContain("Worker turn: `genuinely-missed-turn`");
    expect(delivered[1]?.id).toEqual(expect.any(String));
    expect(delivered[1]?.id).not.toBe(delivered[0]?.id);
  });

  it("imports an older report key from the orchestration journal when its recent key was evicted", async () => {
    const fixture = service(host().lanes);
    await assignWorker(fixture);
    const lead = fixture.status(LEAD)!;
    const lane = lead.lanes[0]!;
    const joined = Date.parse(lane.createdAt);
    const seen = completion("native-seen-before-upgrade", joined + 1_000);
    const missed = completion("native-unseen-before-upgrade", joined + 5_000);
    // Seed the released database shape directly, before starting the new registry.
    delete lead.reportKeysImported;
    const root = directory();
    openManagedLedger(root, true)!.close();
    const database = new DatabaseSync(managedLedgerPath(root));
    try {
      database.exec(
        "CREATE TABLE IF NOT EXISTS orchestration_leads(session_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
      );
      lead.records.push({
        at: seen.endedAt,
        kind: "report",
        laneId: lane.id,
        requestId: randomUUID(),
        outcome: seen.turnId,
      });
      database
        .prepare("INSERT INTO orchestration_leads(session_id, record) VALUES(?, ?)")
        .run(lead.sessionId, JSON.stringify(lead));
    } finally {
      database.close();
    }

    const send = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const { lanes } = host({ endedTurns: async () => [seen, missed] });
    const upgraded = service(lanes, root, "after-upgrade", send);
    await upgraded.catchUp(joined + 120_000);
    await upgraded.catchUp(joined + 140_000);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[2].match(/turn ended: completed/g)).toEqual([
      "turn ended: completed",
    ]);
    expect(
      upgraded
        .status(LEAD)!
        .records.filter(({ kind }) => kind === "report")
        .map(({ outcome }) => outcome),
    ).toEqual([seen.turnId, missed.turnId]);
  });
});

describe("Worker interruptions during app quit", () => {
  it.each([false, true])(
    "wakes at the original interruption deadline after restart (ordinary window: %s)",
    async (ordinary) => {
      vi.useFakeTimers({
        toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      });
      cleanups.push(() => vi.useRealTimers());
      const root = directory();
      const { lanes } = host();
      const deliver = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
      const before = service(lanes, root, "before-wake-restart", deliver);
      const workers = [WORKER, "codex-branch"];
      await before.assignWorkers({ ...OWNER, workers });
      for (const worker of workers) {
        const lane = before.registry.leadOfLane(worker)!.lane;
        before.workerInterruptedByQuit(worker, "interrupted", "continued", {
          leadId: LEAD,
          laneId: lane.id,
        });
      }
      const batchId = before.registry.get(LEAD)!.reportDeliveries![0]!.reportId;
      if (ordinary)
        await before.laneTurnEnded(
          WORKER,
          "ordinary",
          "completed",
          null,
          undefined,
          "Ordinary reply",
        );
      await vi.advanceTimersByTimeAsync(9_000);
      await before.close();

      service(lanes, root, "after-wake-restart", deliver);
      await vi.advanceTimersByTimeAsync(999);
      expect(deliver).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(deliver.mock.calls.map(([, , text, , id]) => [text, id])).toEqual([
        [expect.stringContaining("2 Workers had turns interrupted"), batchId],
      ]);
      await vi.advanceTimersByTimeAsync(50_000);
      expect(deliver.mock.calls.map(([, , text]) => text)).toEqual([
        expect.stringContaining("2 Workers had turns interrupted"),
        ...(ordinary ? [expect.stringContaining("Ordinary reply")] : []),
      ]);
    },
  );

  it("holds an already queued summary at Claude offer, claim and dispatch when the user pauses", async () => {
    const root = realpathSync(directory());
    const { lanes } = host();
    const deliver = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const subject = service(lanes, root, "summary-pause", deliver);
    const workers = [WORKER, "codex-branch"];
    await subject.assignWorkers({ ...OWNER, workers });
    for (const worker of workers) {
      const lane = subject.registry.leadOfLane(worker)!.lane;
      subject.workerInterruptedByQuit(worker, "interrupted", "continued", {
        leadId: LEAD,
        laneId: lane.id,
      });
    }
    await closeReportWindow(subject);
    expect(deliver).toHaveBeenCalledOnce();
    const [, device, text, , id, timing, options] = deliver.mock.calls[0]!;
    const binding = randomUUID();
    const terminal = new ClaudeBridgeReportStore(root, root);
    terminal.push(binding, text, id, undefined, timing, { ...options, sessionId: LEAD });
    const managed = new ClaudeHostStateStore(root, "summary-pause", {
      userDelegationPaused: (sessionId) => subject.userDelegationPaused(sessionId),
    });
    managed.addReport(LEAD, device, text, id, options);
    const work = managed.next(LEAD)!;
    expect(work.input).toBe(text);
    subject.pause(LEAD, "user-paused");
    expect(terminalReportCandidates(terminal.queue(binding), true, "user-paused", false)).toEqual(
      [],
    );
    expect(managed.next(LEAD)).toBeNull();
    expect(() => managed.claim(LEAD, work.id, device)).toThrow("schedule-paused");

    subject.resume(LEAD, device);
    expect(managed.claim(LEAD, work.id, device)).toMatchObject({ input: text });
    subject.pause(LEAD, "user-paused");
    expect(() => managed.dispatched(LEAD, work.id)).toThrow("schedule-paused");
    subject.resume(LEAD, device);
    expect(terminalReportCandidates(terminal.queue(binding), true, null, false)).toHaveLength(1);
    managed.dispatched(LEAD, work.id);
    expect(managed.peek(LEAD).work).toMatchObject([{ status: "dispatched", input: text }]);
  });

  it.each([
    { kind: "usage-limit", outcome: undefined, meta: undefined },
    { kind: "interrupted-by-quit", outcome: "unknown", meta: { interruptedBy: "upgrade" } },
    {
      kind: "interrupted-by-quit",
      outcome: "not-continued",
      meta: { interruptedBy: "upgrade", reason: codes.quitWorkEvidenceChanged },
    },
    {
      kind: "interrupted-by-quit",
      outcome: "continued",
      meta: { interruptedBy: "upgrade", queueRestoreReason: codes.quitWorkQueueUnconfirmed },
    },
  ] as const)("keeps $kind $outcome separate in both Claude queues across reopen", (exception) => {
    const root = realpathSync(directory());
    const binding = randomUUID();
    const managed = new ClaudeHostStateStore(root, "before-reopen");
    const terminal = new ClaudeBridgeReportStore(root, root);
    const part = {
      workerSessionId: WORKER,
      workerName: "Example",
      agent: "codex",
      occurredAt: new Date().toISOString(),
      requiresUser: false,
      kind: "turn-ended" as const,
      outcome: "completed",
    };
    const report = (content: string, meta: WorkerReportPart) => {
      const reportId = randomUUID();
      const text = `[AgentKib report] ${content}`;
      rememberWorkerReport(root, LEAD, { reportId, text, parts: [{ text, meta }] });
      return { reportId, text };
    };
    const first = report("Earlier completion", part);
    const urgent = report("Immediate exception", { ...part, ...exception });
    const last = report("Later completion", part);
    const another = report("Another completion", part);
    const queue = (
      bridge: ClaudeBridgeReportStore,
      store: ClaudeHostStateStore,
      input: typeof first,
    ) => {
      bridge.push(binding, input.text, input.reportId, undefined, undefined, { sessionId: LEAD });
      store.addReport(LEAD, DEVICE, input.text, input.reportId);
    };
    queue(terminal, managed, first);
    queue(terminal, managed, urgent);
    const reopened = new ClaudeHostStateStore(root, "after-reopen");
    const bridge = new ClaudeBridgeReportStore(root, root);
    queue(bridge, reopened, last);
    queue(bridge, reopened, another);
    const expected = [first.text, urgent.text, `${last.text}\n\n${another.text}`];
    expect.soft(bridge.queue(binding).map(({ text }) => text)).toEqual(expected);
    expect(reopened.peek(LEAD).work.map(({ input }) => input)).toEqual(expected);
  });

  it.each([1, 2])(
    "keeps both quota reports distinct in the busy Codex queue while %i interruption reports wait",
    async (interruptions) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      cleanups.push(() => vi.useRealTimers());
      const root = directory();
      const { lanes, lives } = host({
        managed: async () => true,
        session: (id) => ({ agent: "codex", workspaceId: "w1", title: id }),
        events: async () => [],
      });
      lives.set(LEAD, { status: "running", revision: 3, executionMode: "codex-managed" });
      const nativeQueue: {
        id: string;
        clientUserMessageId: string;
        input: { type: string; text: string }[];
      }[] = [];
      const writes: string[] = [];
      const threadId = "native-lead";
      const native = {
        async request(method: string, value: unknown) {
          const params = value as {
            threadId: string;
            clientUserMessageId: string;
            queuedSubmissionId: string;
            input: (typeof nativeQueue)[number]["input"];
          };
          expect(params.threadId).toBe(threadId);
          if (method === "thread/queue/list") return { data: nativeQueue, nextCursor: null };
          writes.push(method);
          if (method === "thread/queue/add") {
            nativeQueue.push({
              id: String(nativeQueue.length + 1),
              clientUserMessageId: params.clientUserMessageId,
              input: params.input,
            });
          } else if (method === "thread/queue/update") {
            const target = nativeQueue.find(({ id }) => id === params.queuedSubmissionId);
            expect(target).toBeDefined();
            target!.input = params.input;
          } else throw new Error(`unexpected native operation: ${method}`);
          return {};
        },
      };
      const reports = new MessageLeadReports({
        dataDir: () => root,
        live: (id) => lanes.live(id),
        queue: () => readManagedQueue(native, threadId, 100),
        receipt: () => ({ found: false }),
        async control(request, report) {
          const input = [{ type: "text", text: String(request.text) }];
          if (request.operation === "queue-add") {
            report?.beforeDispatch();
            await native.request("thread/queue/add", {
              threadId,
              clientUserMessageId: request.requestId,
              input,
            });
          } else {
            expect(request.operation).toBe("queue-update");
            const command = await prepareManagedCodexQueueMutation(
              { operation: "queue-update", queuedSubmissionId: String(request.queuedSubmissionId) },
              threadId,
              native,
              async () => input,
              report?.expectedQueuedText,
            );
            report?.beforeDispatch();
            await native.request(command.method, command.params);
          }
          return { accepted: true };
        },
      });
      const subject = service(
        lanes,
        root,
        "quota-with-interruption-window",
        (id, device, text, guard, reportId, _, options) =>
          reports.send(id, device, text, guard, reportId, options),
      );
      const first = "quota-before";
      const last = "quota-after";
      const interrupted = [WORKER, "codex-branch"].slice(0, interruptions);
      await subject.assignWorkers({ ...OWNER, workers: [first, ...interrupted, last] });

      const quota = async (id: string) => {
        const turnId = `quota-${id}`;
        lives.set(id, {
          status: "idle",
          completedTurnId: turnId,
          usageLimit: { kind: "weekly", resetsAt: Date.now() + 90_000 },
        });
        await subject.laneTurnEnded(id, turnId, "usage-limit", 100, undefined, null);
        await subject.catchUp();
        await vi.advanceTimersByTimeAsync(0);
      };
      const queueText = () => nativeQueue.map(({ input }) => input[0]!.text);
      await quota(first);
      expect(queueText()).toEqual([expect.stringContaining("usage limit (weekly)")]);

      await vi.advanceTimersByTimeAsync(1_000);
      for (const id of interrupted) {
        const lane = subject.registry.leadOfLane(id)!.lane;
        subject.workerInterruptedByQuit(
          id,
          "interrupted",
          "continued",
          {
            leadId: LEAD,
            laneId: lane.id,
          },
          true,
        );
      }

      await vi.advanceTimersByTimeAsync(1_000);
      await quota(last);
      expect.soft(writes).toEqual(["thread/queue/add", "thread/queue/add"]);
      expect
        .soft(queueText().map((text) => text.match(/usage limit \(weekly\)/g)?.length))
        .toEqual([1, 1]);

      await vi.advanceTimersByTimeAsync(9_000);
      expect(writes).toEqual(["thread/queue/add", "thread/queue/add", "thread/queue/add"]);
      expect(queueText()).toEqual([
        expect.stringContaining(first),
        expect.stringContaining(last),
        expect.stringContaining(
          interruptions === 1 ? "interrupted" : "2 Workers had turns interrupted",
        ),
      ]);
    },
  );

  it("delivers one durable interruption summary and sends uncertain and quota reports separately", async () => {
    let now = Date.now();
    cleanups.push(vi.spyOn(Date, "now").mockImplementation(() => now).mockRestore);
    const started = now;
    const root = directory();
    const { lanes, lives } = host();
    const deliver = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const before = service(lanes, root, "before-window", deliver);
    await before.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch", "codex-elsewhere"] });
    const members = [WORKER, "codex-branch", "codex-elsewhere"].map((id) => {
      const { lead, lane } = before.registry.leadOfLane(id)!;
      return { id, name: lane.name, assignment: { leadId: lead.sessionId, laneId: lane.id } };
    });
    const [first, second, third] = members;
    before.workerInterruptedByQuit(first!.id, "t1", "continued", first!.assignment, true);
    const [pending] = before.registry.get(LEAD)!.reportDeliveries!;
    expect(pending).toMatchObject({ sourceLaneIds: [first!.assignment.laneId] });
    expect(pending).not.toHaveProperty("quitLaneId");
    now += 1_000;
    before.workerInterruptedByQuit(second!.id, "t2", "continued", second!.assignment, true);
    before.workerInterruptedByQuit(third!.id, "t3", "unknown", third!.assignment, true);
    lives.set(third!.id, {
      status: "idle",
      completedTurnId: "quota",
      usageLimit: { kind: "weekly", resetsAt: now + 90_000 },
    });
    await before.laneTurnEnded(third!.id, "quota", "usage-limit", 100, undefined, null);
    await before.catchUp();
    expect(deliver.mock.calls.map(([, , text]) => text)).toEqual([
      expect.stringContaining("could not confirm whether a continuation started"),
      expect.stringContaining("usage limit (weekly)"),
    ]);
    const [batch] = before.registry.get(LEAD)!.reportDeliveries!;
    expect(batch).toMatchObject({
      notBefore: started + 10_000,
      parts: [
        { meta: { workerName: first!.name, outcome: "continued" } },
        { meta: { workerName: second!.name, outcome: "continued" } },
      ],
    });
    await before.close();

    const after = service(lanes, root, "after-window-restart", deliver);
    after.workerInterruptedByQuit(first!.id, "t1", "continued", first!.assignment, true);
    now = started + 9_999;
    await after.catchUp();
    expect(deliver).toHaveBeenCalledTimes(2);
    now++;
    await after.catchUp();
    expect(deliver).toHaveBeenCalledTimes(3);
    const [, , text, guard, reportId, , options] = deliver.mock.calls[2]!;
    expect(reportId).toBe(batch!.reportId);
    expect(text).toContain("2 Workers had turns interrupted by an AgentKib upgrade");
    expect(text.match(/\[AgentKib report\]/g)).toHaveLength(1);
    for (const { name } of [first!, second!]) expect(text).toContain(`Worker "${name}" (Codex)`);
    expect(text).not.toContain(third!.name);
    expect(guard!.queueRouting?.sourceLaneIds).toEqual([
      first!.assignment.laneId,
      second!.assignment.laneId,
    ]);
    expect(options).toMatchObject({ standalone: true });
    expect(options).not.toHaveProperty("independent");
    const request = options?.requestId ?? reportId!;
    expect(
      bindWorkerReportMessage(root, LEAD, { type: "request", id: request }, [reportId!], text),
    ).toBe(true);
    const page = projectWorkerReports(root, LEAD, {
      items: [
        {
          kind: "user-message",
          id: "native-summary",
          content: text,
          worker_report_request_id: request,
        },
      ],
    });
    expect(page).toMatchObject({
      items: [
        {
          worker_reports: {
            parts: [
              { workerSessionId: first!.id, workerName: first!.name, outcome: "continued" },
              { workerSessionId: second!.id, workerName: second!.name, outcome: "continued" },
            ],
          },
        },
      ],
    });
    expect(page.items[0]).not.toMatchObject({ worker_reports: { omittedDetails: true } });
    await after.catchUp();
    expect(deliver).toHaveBeenCalledTimes(3);
  });

  it("drops a departed worker from an undelivered interruption summary", async () => {
    let now = Date.now();
    cleanups.push(vi.spyOn(Date, "now").mockImplementation(() => now).mockRestore);
    const { lanes } = host();
    const deliver = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
    const subject = service(lanes, directory(), "before-removal", deliver);
    const workers = [WORKER, "codex-branch"];
    await subject.assignWorkers({ ...OWNER, workers });
    const [first, second] = workers.map((id) => subject.registry.leadOfLane(id)!.lane);
    for (const [index, id] of workers.entries()) {
      const lane = subject.registry.leadOfLane(id)!.lane;
      subject.workerInterruptedByQuit(id, `t${index}`, "continued", {
        leadId: LEAD,
        laneId: lane.id,
      });
    }
    expect(deliver).not.toHaveBeenCalled();
    subject.removeWorker(LEAD, WORKER);
    now += 10_000;
    await subject.catchUp();
    expect(deliver).toHaveBeenCalledOnce();
    const [, , text] = deliver.mock.calls[0]!;
    expect(text).toContain(second!.name);
    expect(text).not.toContain(first!.name);
    expect(text).not.toContain("2 Workers");
  });

  it.each(["later window", "another outcome", "another interruption cause"])(
    "keeps interruptions from %s in separate deliveries",
    async (variant) => {
      let now = Date.now();
      cleanups.push(vi.spyOn(Date, "now").mockImplementation(() => now).mockRestore);
      const { lanes } = host();
      const deliver = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
      const subject = service(lanes, directory(), "separate-quit-windows", deliver);
      await subject.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
      const first = subject.registry.leadOfLane(WORKER)!.lane;
      const second = subject.registry.leadOfLane("codex-branch")!.lane;
      subject.workerInterruptedByQuit(
        WORKER,
        "t1",
        "not-continued",
        { leadId: LEAD, laneId: first.id },
        true,
      );
      now += variant === "later window" ? 10_000 : 5_000;
      subject.workerInterruptedByQuit(
        "codex-branch",
        "t2",
        variant === "another outcome" ? "continued" : "not-continued",
        { leadId: LEAD, laneId: second.id },
        variant !== "another interruption cause",
      );
      now += 10_000;
      await subject.catchUp();
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(deliver.mock.calls[0]?.[2]).toContain(first.name);
      expect(deliver.mock.calls[1]?.[2]).toContain(second.name);
      expect(deliver.mock.calls[0]?.[2]).not.toContain(second.name);
      expect(deliver.mock.calls[1]?.[2]).not.toContain(first.name);
    },
  );

  it.each([
    ["continued", codes.quitWorkQueueUnconfirmed],
    ["not-continued", codes.quitWorkEvidenceChanged],
  ] as const)(
    "sends %s with %s before the ordinary interruption window closes",
    async (outcome, reason) => {
      let now = Date.now();
      cleanups.push(vi.spyOn(Date, "now").mockImplementation(() => now).mockRestore);
      const { lanes } = host();
      const deliver = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
      const subject = service(lanes, directory(), "urgent-quit-report", deliver);
      await subject.assignWorkers({ ...OWNER, workers: [WORKER, "codex-branch"] });
      const first = subject.registry.leadOfLane(WORKER)!.lane;
      const second = subject.registry.leadOfLane("codex-branch")!.lane;
      subject.workerInterruptedByQuit(WORKER, "t1", outcome, { leadId: LEAD, laneId: first.id });
      subject.workerInterruptedByQuit(
        "codex-branch",
        "t2",
        outcome,
        { leadId: LEAD, laneId: second.id },
        false,
        reason,
      );
      expect(deliver).toHaveBeenCalledOnce();
      expect(deliver.mock.calls[0]?.[2]).toContain(reason);
      expect(deliver.mock.calls[0]?.[2]).not.toContain(first.name);
      now += 9_999;
      await subject.catchUp();
      expect(deliver).toHaveBeenCalledOnce();
      now++;
      await subject.catchUp();
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(deliver.mock.calls[1]?.[2]).toContain(first.name);
      expect(deliver.mock.calls[1]?.[2]).not.toContain(second.name);
    },
  );

  it.each([
    ["continued", "AgentKib has started a continuation in the same session"],
    ["not-continued", "AgentKib did not start a continuation"],
    ["unknown", "AgentKib could not confirm whether a continuation started"],
  ] as const)("reports %s once without pausing delegation after restart", async (outcome, text) => {
    const root = directory();
    const { lanes } = host();
    const before = service(lanes, root, "before-quit");
    before.designate(OWNER);
    await assignWorker(before);
    const assignment = before.registry.leadOfLane(WORKER)!;
    const deliver = vi.fn((_lead: string, _device: string, _report: string) => false);
    const after = service(lanes, root, "after-quit", deliver);
    const captured = { leadId: assignment.lead.sessionId, laneId: assignment.lane.id };
    expect(after.status(LEAD)).toMatchObject({
      paused: false,
      reason: null,
    });
    after.workerInterruptedByQuit(WORKER, "t1", outcome, captured);
    after.workerInterruptedByQuit(WORKER, "t1", outcome, captured);
    await after.laneTurnEnded(WORKER, "t1", "cancelled");
    await vi.waitFor(() =>
      expect(deliver).toHaveBeenCalledExactlyOnceWith(
        LEAD,
        DEVICE,
        expect.stringContaining(text),
        expect.any(Function),
        expect.any(String),
      ),
    );
    expect(deliver.mock.calls[0]?.[2]).toContain("interrupted when AgentKib quit");
    expect(after.status(LEAD)).toMatchObject({
      paused: false,
      reason: null,
      autoTurns: 1,
    });
    expect(
      parse(await after.call(LEAD, "worker_send", { worker: "worker-1", text: "new" })),
    ).toMatchObject({ accepted: true });
  });

  it.each(["user-paused", "auto-turn-limit"])(
    "honors the quit report delivery rules while %s and delivers once",
    async (reason) => {
      const { lanes } = host();
      const root = directory();
      const before = service(lanes, root);
      before.designate(OWNER);
      await assignWorker(before);
      const assignment = before.registry.leadOfLane(WORKER)!;
      if (reason === "auto-turn-limit")
        await before.update({ ...OWNER, scope: { maxAutoTurns: 5 } });
      before.pause(LEAD, reason);
      const deliver = vi.fn((_lead: string, _device: string, _report: string) => false);
      const after = service(lanes, root, "after-quit", deliver);
      after.workerInterruptedByQuit(WORKER, "t1", "continued", { leadId: LEAD, laneId: "other" });
      expect(deliver).not.toHaveBeenCalled();
      after.workerInterruptedByQuit(WORKER, "t1", "continued", {
        leadId: LEAD,
        laneId: assignment.lane.id,
      });
      if (reason === "user-paused") {
        await after.catchUp();
        expect(deliver).not.toHaveBeenCalled();
        after.resume(LEAD, DEVICE);
      }
      await vi.waitFor(() =>
        expect(deliver).toHaveBeenCalledExactlyOnceWith(
          LEAD,
          DEVICE,
          expect.stringContaining("interrupted when AgentKib quit"),
          expect.any(Function),
          expect.any(String),
        ),
      );
      expect(after.status(LEAD)).toMatchObject({
        paused: reason !== "user-paused",
        reason: reason === "user-paused" ? null : reason,
        pendingReports: [],
      });
      after.resume(LEAD, DEVICE);
      await after.catchUp();
      expect(after.status(LEAD)?.paused).toBe(false);
      expect(deliver).toHaveBeenCalledTimes(1);
    },
  );

  it("retains quit reports across restart and quota recovery until the user resumes", async () => {
    const root = directory();
    const { lanes } = host();
    const before = service(lanes, root);
    before.designate(OWNER);
    await assignWorker(before);
    before.pause(LEAD);
    const { lead, lane } = before.registry.leadOfLane(WORKER)!;
    const deliver = vi.fn((_lead: string, _device: string, _report: string) => false);
    let limited = true;
    const open = (boot: string) => {
      const owner = new OrchestrationService(
        root,
        boot,
        lanes,
        () => true,
        deliver,
        () => 0,
        () => limited,
      );
      cleanups.push(() => owner.close());
      return owner;
    };
    const after = open("after");
    after.workerInterruptedByQuit(WORKER, "t1", "continued", {
      leadId: lead.sessionId,
      laneId: lane.id,
    });
    await after.catchUp();
    expect(deliver).not.toHaveBeenCalled();
    await after.close();
    const reopened = open("again");
    await reopened.catchUp();
    expect(deliver).not.toHaveBeenCalled();
    // The usage limit can appear at send time, after the initial check.
    limited = false;
    deliver.mockImplementationOnce(() => {
      throw new LeadReportUsageLimit("usage-limit");
    });
    reopened.limitEnded(LEAD);
    await reopened.catchUp();
    expect(deliver).not.toHaveBeenCalled();
    expect(reopened.status(LEAD)).toMatchObject({ paused: true, reason: "user-paused" });
    reopened.resume(LEAD, DEVICE);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    reopened.limitEnded(LEAD);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
    expect(deliver.mock.calls[1]?.[2]).toContain("AgentKib has started a continuation");
    expect(reopened.status(LEAD)).toMatchObject({
      paused: false,
      reason: null,
      autoTurns: 1,
    });
  });

  it("holds quit reports if the device authorization changed while delegation was paused", async () => {
    const root = directory();
    const { lanes } = host();
    const before = service(lanes, root);
    before.designate(OWNER);
    await assignWorker(before);
    before.pause(LEAD);
    before.invalidateDevice(DEVICE);
    before.pause(LEAD);
    const { lane } = before.registry.leadOfLane(WORKER)!;
    const deliver = vi.fn((_lead: string, _device: string, _report: string) => false);
    const after = service(lanes, root, "after", deliver);
    after.workerInterruptedByQuit(WORKER, "t1", "not-continued", { leadId: LEAD, laneId: lane.id });
    await after.catchUp();
    expect(after.status(LEAD)?.reason).toBe("authorization-changed");
    expect(deliver).not.toHaveBeenCalled();
    after.resume(LEAD, "re-authorized");
    await vi.waitFor(() =>
      expect(deliver).toHaveBeenCalledExactlyOnceWith(
        LEAD,
        "re-authorized",
        expect.stringContaining("did not start a continuation"),
        expect.any(Function),
        expect.any(String),
      ),
    );
  });

  it.each(["in-flight", "unknown"])(
    "automatically retries a %s quit report after restart with its original ID",
    async (mode) => {
      const root = directory();
      const { lanes } = host();
      const before = service(lanes, root);
      before.designate(OWNER);
      await assignWorker(before);
      const { lane } = before.registry.leadOfLane(WORKER)!;
      const uncertain = vi.fn<OrchestrationService["sendReport"]>(() => {
        if (mode === "in-flight") return new Promise<boolean>(() => {});
        throw new Error("outcome_unknown");
      });
      const after = service(lanes, root, "after", uncertain);
      after.workerInterruptedByQuit(WORKER, "t1", "unknown", { leadId: LEAD, laneId: lane.id });
      await vi.waitFor(() => expect(uncertain).toHaveBeenCalledTimes(1));
      const [pending] = after.status(LEAD)!.reportDeliveries!;
      expect(pending!.reportId).toBe(uncertain.mock.calls[0]?.[4]);
      await after.close();
      const deliver = vi.fn<OrchestrationService["sendReport"]>(() => false);
      const reopened = service(lanes, root, "again", deliver);
      expect(parse(await reopened.call(LEAD, "worker_list", {}))).toMatchObject({
        paused: false,
      });
      if (pending!.retryAt !== undefined) {
        await reopened.catchUp(pending!.retryAt - 1);
        expect(deliver).not.toHaveBeenCalled();
      }
      await reopened.catchUp(pending!.retryAt);
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
      expect(deliver.mock.calls[0]?.[4]).toBe(pending!.reportId);
      await reopened.catchUp();
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(reopened.status(LEAD)).toMatchObject({ paused: false, reason: null });
      expect(reopened.roles().get(LEAD)).not.toHaveProperty("recovering");
    },
  );

  it("retries a quit report that was definitely not dispatched", async () => {
    const root = directory();
    const { lanes } = host();
    const before = service(lanes, root);
    before.designate(OWNER);
    await assignWorker(before);
    const { lane } = before.registry.leadOfLane(WORKER)!;
    const deliver = vi
      .fn(() => false)
      .mockImplementationOnce(() => {
        throw new LeadReportNotDispatched("stale-revision");
      });
    const after = service(lanes, root, "after", deliver);
    after.workerInterruptedByQuit(WORKER, "t1", "unknown", { leadId: LEAD, laneId: lane.id });
    expect(deliver).toHaveBeenCalledTimes(1);
    await after.catchUp(after.status(LEAD)!.reportDeliveries![0]!.retryAt!);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
    expect(after.status(LEAD)).toMatchObject({
      paused: false,
      reason: null,
      autoTurns: 1,
    });
  });
});

describe("lead registry", () => {
  it("clears an inactive message-resume flag copied back by an older host", async () => {
    const { lanes } = host();
    const orchestration = service(lanes);
    orchestration.designate(OWNER);
    orchestration.registry.update(LEAD, (lead) => {
      lead.paused = false;
      lead.resumeOnMessage = true;
    });
    expect(orchestration.status(LEAD)).not.toHaveProperty("resumeOnMessage");
    expect(orchestration.leadPauseReason(LEAD)).toBeNull();
    expect(orchestration.leadPauseReason(WORKER)).toBeUndefined();
  });

  it.each(["send", "steer", "queue-add"])(
    "persists a stop pause and lifts it when the user uses %s",
    async (operation) => {
      const root = directory();
      const { lanes } = host();
      const before = service(lanes, root);
      before.designate(OWNER);
      await assignWorker(before);
      const lane = before.registry.leadOfLane(WORKER)!.lane;
      before.laneControlled(LEAD, "stop", true);
      await before.close();

      const deliver = vi.fn(() => false);
      const after = service(lanes, root, "next-boot", deliver);
      expect(after.status(LEAD)).toMatchObject({ paused: true, reason: "user-paused" });
      expect(after.leadSelfTurn(LEAD)).toBe(false);
      after.workerInterruptedByQuit(WORKER, "fixture-turn", "continued", {
        leadId: LEAD,
        laneId: lane.id,
      });
      await after.limitEnded(LEAD);
      await after.catchUp();
      expect(deliver).not.toHaveBeenCalled();

      after.laneControlled(LEAD, operation);
      await after.catchUp();
      expect(after.status(LEAD)).toMatchObject({ paused: false });
      expect(deliver).toHaveBeenCalledTimes(1);
      await after.catchUp();
      expect(deliver).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps an explicit pause despite a later stop, and never pauses a lead when stopping a worker", async () => {
    const { lanes } = host();
    const orchestration = service(lanes);
    orchestration.designate(OWNER);
    await assignWorker(orchestration);
    orchestration.laneControlled(WORKER, "stop");
    expect(orchestration.status(LEAD)?.paused).toBe(false);
    orchestration.pause(LEAD);
    orchestration.laneControlled(LEAD, "stop", true);
    orchestration.laneControlled(LEAD, "send");
    expect(orchestration.status(LEAD)).toMatchObject({ paused: true, reason: "user-paused" });
    orchestration.resume(LEAD, DEVICE);
    expect(orchestration.status(LEAD)?.paused).toBe(false);
  });

  it.each([true, false])(
    "retains 43 paused report batches across restart and resume (can merge: %s)",
    async (canMerge) => {
      const root = directory();
      const { lanes } = host();
      const before = service(lanes, root);
      before.designate(OWNER);
      await assignWorker(before);
      const lane = before.status(LEAD)!.lanes[0]!;
      before.pause(LEAD);
      const exactPrefix = "界".repeat(5_330);
      const texts = Array.from({ length: 43 }, (_, index) =>
        index === 0
          ? "Legacy report"
          : !canMerge
            ? `Part ${index}: ${"界".repeat(3_000)}`
            : index === 1
              ? exactPrefix
              : index === 2
                ? "12345678"
                : `Part ${index}`,
      );
      for (const [index, text] of texts.entries())
        seedLeadFixture(before.registry, LEAD, (lead) => {
          lead.pendingReports.push(text);
          (lead.pendingReportParts ??= []).push(
            index === 0 ? null : [{ text, occurredAt: index, sourceLaneIds: [lane.id] }],
          );
        });
      before.registry.update(LEAD, () => {});
      await before.close();

      const deliver = vi.fn((_id, _device, _text: string) => true);
      const after = service(lanes, root, "next-boot", deliver);
      const stored = after.status(LEAD)!;
      expect(stored.pendingReports.join("\n\n")).toBe(texts.join("\n\n"));
      expect(stored.pendingReportParts?.[0]).toBeNull();
      expect(
        stored.pendingReportParts?.flatMap((parts) => parts?.map(({ text }) => text) ?? []),
      ).toEqual(texts.slice(1));
      expect(stored.pendingReports).toHaveLength(canMerge ? 32 : 43);
      if (canMerge) expect(Buffer.byteLength(stored.pendingReports[1]!)).toBe(16_000);
      await after.catchUp();
      expect(deliver).not.toHaveBeenCalled();

      after.resume(LEAD, DEVICE);
      await after.catchUp();
      expect(deliver.mock.calls.map(([, , text]) => text).join("\n\n")).toBe(texts.join("\n\n"));
      expect(after.status(LEAD)?.reportDeliveries ?? []).toEqual([]);
    },
  );

  it("keeps active delegation across processes after a restart", () => {
    const root = directory();
    const first = new LeadRegistry(root, "boot-1");
    first.create({
      sessionId: LEAD,
      deviceId: DEVICE,
      createdAt: new Date().toISOString(),
      paused: false,
      reason: null,
      scope: {
        workspaceIds: ["w1"],
        policies: ["workspace-write-on-request"],
        maxLanes: 4,
        maxAutoTurns: 25,
      },
    });
    expect(first.get(LEAD)).toMatchObject({ paused: false, revision: 1 });
    const second = new LeadRegistry(root, "boot-2");
    expect(second.get(LEAD)).toMatchObject({
      paused: false,
      reason: null,
      bootId: "boot-2",
      scope: { maxLanes: 4 },
    });
    expect(() =>
      second.create({
        sessionId: LEAD,
        deviceId: DEVICE,
        createdAt: "",
        paused: false,
        reason: null,
        scope: {
          workspaceIds: ["w1"],
          policies: ["workspace-write-on-request"],
          maxLanes: 4,
          maxAutoTurns: 25,
        },
      }),
    ).toThrow("lead-exists");
    expect(second.remove(LEAD)).toBe(true);
    expect(second.get(LEAD)).toBeNull();
  });

  it.each(["old", "new"])(
    "lifts a legacy restart pause once, reading it in boot %s",
    async (bootId) => {
      const root = directory();
      const { lanes } = host();
      const before = service(lanes, root, "old");
      before.designate(OWNER);
      seedLeadFixture(before.registry, LEAD, (lead) => {
        lead.paused = true;
        lead.reason = "restart-confirmation-required";
        lead.pendingReports = ["held during the old pause"];
      });

      const deliver = vi.fn<OrchestrationService["sendReport"]>(() => false);
      const after = service(lanes, root, bootId, deliver);
      expect(after.status(LEAD)).toMatchObject({ paused: false, reason: null });
      await after.catchUp();
      expect(deliver).toHaveBeenCalledOnce();
      expect(deliver.mock.calls[0]?.[2]).toBe("held during the old pause");
      expect(deliver.mock.calls[0]?.[4]).toEqual(expect.any(String));
      const reopened = service(lanes, root, "another-boot", deliver);
      await reopened.catchUp();
      expect(deliver).toHaveBeenCalledOnce();
      expect(
        reopened
          .status(LEAD)
          ?.records.filter((record) => record.outcome === "restart-confirmation-removed"),
      ).toEqual([expect.objectContaining({ kind: "resume" })]);
    },
  );

  it.each([true, false])(
    "lifts an old delivery pause and retries only confirmed unsent reports (confirmed %s)",
    async (confirmed) => {
      const root = directory();
      const { lanes } = host();
      const before = service(lanes, root, "old");
      before.designate(OWNER);
      await assignWorker(before);
      seedLeadFixture(before.registry, LEAD, (lead) => {
        lead.paused = true;
        lead.reason = "report-undelivered";
        lead.pendingReports = ["previous pending report"];
        lead.deliveringReports = ["previous in-flight report"];
        if (confirmed) lead.reportRetryable = true;
      });

      const deliver = vi.fn<OrchestrationService["sendReport"]>(() => false);
      const after = service(lanes, root, "new", deliver);
      expect(after.status(LEAD)).toMatchObject({
        paused: false,
        reason: null,
        legacyUnconfirmedReports: confirmed
          ? ["previous in-flight report"]
          : ["previous in-flight report", "previous pending report"],
      });
      expect(
        parse(await after.call(LEAD, "worker_send", { worker: "worker-1", text: "new" })),
      ).toMatchObject({ accepted: true });
      await after.catchUp();
      expect(deliver.mock.calls.map((call) => call[2])).toEqual(
        confirmed ? ["previous pending report"] : [],
      );
    },
  );
});

describe("orchestration service", () => {
  it("requires a lead-capable session and ignores legacy settings on designation", () => {
    const orchestration = service(host().lanes);
    expect(() => orchestration.designate({ ...OWNER, sessionId: "claude-other" })).toThrow(
      "lead-not-controllable",
    );
    const legacyScope = {
      workspaceIds: ["unknown"],
      policies: ["workspace-write-auto-review" as const],
      maxLanes: 1,
      maxAutoTurns: 12,
    };
    expect(orchestration.designate({ ...OWNER, scope: legacyScope })).toMatchObject({
      paused: false,
      scope: {
        workspaceIds: ["w1"],
        policies: [],
        maxLanes: PROJECT_AGENT_MAX_WORKERS,
        maxAutoTurns: 12,
      },
    });
  });

  it.each([
    ["darwin", false, "antigravity-acp-disabled"],
    ["win32", false, "platform-unsupported"],
    ["win32", true, "platform-unsupported"],
    ["linux", false, "platform-unsupported"],
    ["linux", true, "platform-unsupported"],
  ] as const)(
    "rejects Antigravity assignments on %s with ACP enabled=%s",
    async (platform, enabled, reason) => {
      expect(sessionProjectAgentPlatformSupported("antigravity", platform)).toBe(
        reason !== codes.platformUnsupported,
      );
      expect(sessionProjectAgentPlatformSupported("codex", platform)).toBe(true);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      cleanups.push(() => vi.useRealTimers());
      const { lanes } = host();
      const managed = vi.fn(async () => true);
      const projectAgentRole = vi.fn<NonNullable<LaneHost["projectAgentRole"]>>(async () => ({
        executionSide: null,
      }));
      const session: LaneHost["session"] = (id) =>
        id === "agy-session"
          ? { agent: "antigravity", workspaceId: "w1", title: null }
          : lanes.session(id);
      const orchestration = service(
        {
          ...lanes,
          session,
          managed,
          projectAgentRole,
          projectAgentPlatform: platform,
          antigravityAcpEnabled: enabled,
        },
        directory(),
        "boot",
        undefined,
        () => true,
      );
      expect(await orchestration.assignmentOptions(LEAD, "w1", ["agy-session"])).toMatchObject({
        capable: true,
        candidates: [{ sessionId: "agy-session", reason }],
      });
      expect(await orchestration.assignmentOptions("agy-session", "w1", [])).toMatchObject({
        capable: false,
        remaining: 0,
        eligibility: { availability: { available: false, reason } },
      });
      await expect(assignWorker(orchestration, "agy-session")).rejects.toThrow(reason);
      expect(() => orchestration.designate({ ...OWNER, sessionId: "agy-session" })).toThrow(reason);
      await expect(
        orchestration.assignWorkers({ ...OWNER, sessionId: "agy-session", workers: [WORKER] }),
      ).rejects.toThrow(reason);
      expect(projectAgentRole.mock.calls.map(([id]) => id)).toEqual([LEAD]);
      expect(managed).not.toHaveBeenCalled();
      expect(orchestration.registry.list()).toEqual([]);
    },
  );

  it("reports an observed final turn only once after the Worker Provider is disabled", async () => {
    let enabled = true;
    const worker = { agent: "devin", workspaceId: "w1", title: null } as const;
    const { lanes } = host();
    const events = vi.fn(lanes.events);
    const delivered = vi.fn<OrchestrationService["sendReport"]>(() => true);
    const orchestration = service(
      {
        ...lanes,
        events,
        managed: async () => true,
        providerEnabled: (agent) => agent !== worker.agent || enabled,
        session: (id) => (id === WORKER ? worker : lanes.session(id)),
      },
      directory(),
      "boot",
      delivered,
    );
    await assignWorker(orchestration);
    enabled = false;
    await orchestration.laneTurnEnded(WORKER, "stale-observation", "completed");
    await orchestration.laneTurnEnded(
      WORKER,
      "resident-turn",
      "completed",
      100,
      undefined,
      "Final reply",
      undefined,
      true,
    );
    await orchestration.laneTurnEnded(
      WORKER,
      "resident-turn",
      "completed",
      100,
      undefined,
      "Final reply",
      undefined,
      true,
    );
    expect(events).not.toHaveBeenCalled();
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered.mock.calls[0]?.[2]).toContain("Final reply");
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "never" })),
    ).toMatchObject({ accepted: false, reason: "worker-agent-unsupported" });
  });

  it("can release an existing Antigravity lead and remove an existing Antigravity Worker on Linux", async () => {
    const root = directory();
    const agyLead = "agy-lead";
    const agyWorker = "agy-worker";
    const { lanes } = host();
    const agy = { agent: "antigravity", workspaceId: "w1", title: null };
    const hostWithAntigravity: LaneHost = {
      ...lanes,
      session: (id) => (id === agyLead || id === agyWorker ? agy : lanes.session(id)),
      managed: async () => true,
      antigravityAcpEnabled: true,
    };
    const before = service(
      { ...hostWithAntigravity, projectAgentPlatform: "darwin" },
      root,
      "before",
      undefined,
      () => true,
    );
    await before.assignWorkers({ ...OWNER, sessionId: agyLead, workers: ["codex-branch"] });
    await before.assignWorkers({ ...OWNER, workers: [agyWorker, WORKER] });
    const parkedReport = {
      reportId: "parked-agy-report",
      text: "Parked Antigravity report",
      sourceLaneIds: [before.registry.get(LEAD)!.lanes[0]!.id],
    };
    seedLeadFixture(before.registry, LEAD, (lead) => {
      lead.providerParkedReports = [parkedReport];
    });
    await before.close();

    const deliver = vi.fn<OrchestrationService["sendReport"]>(() => true);
    const linux = service(
      { ...hostWithAntigravity, projectAgentPlatform: "linux" },
      root,
      "linux",
      deliver,
      () => true,
    );
    expect(linux.registry.get(agyLead)?.lanes.map(({ sessionId }) => sessionId)).toEqual([
      "codex-branch",
    ]);
    expect(linux.registry.get(LEAD)?.lanes.map(({ sessionId }) => sessionId)).toEqual([
      agyWorker,
      WORKER,
    ]);
    expect(await linux.overview(agyLead)).toMatchObject({ paused: true });
    expect(await linux.assignmentOptions(agyLead, "w1", [])).toMatchObject({
      capable: false,
      eligibility: { availability: { available: false, reason: "platform-unsupported" } },
    });

    linux.resume(LEAD, DEVICE);
    await linux.catchUp();
    expect(linux.registry.get(LEAD)?.providerParkedReports).toEqual([parkedReport]);
    expect(deliver).not.toHaveBeenCalled();

    expect(await linux.release(agyLead)).toBe(true);
    expect(linux.registry.get(agyLead)).toBeNull();
    linux.removeWorker(LEAD, agyWorker);
    expect(linux.registry.get(LEAD)?.lanes.map(({ sessionId }) => sessionId)).toEqual([WORKER]);
  });

  it("keeps Antigravity assignments dormant and does not dispatch their saved reports after restart", async () => {
    const root = directory();
    const agyLead = "agy-lead";
    const agyWorker = "agy-worker";
    const { lanes, calls } = host();
    const session: LaneHost["session"] = (id) =>
      id === agyLead || id === agyWorker
        ? { agent: "antigravity", workspaceId: "w1", title: null }
        : lanes.session(id);
    const observe = vi.fn(lanes.live);
    const events = vi.fn(lanes.events);
    const hostWithAntigravity = { ...lanes, session, observe, events, managed: async () => true };
    const before = service(
      { ...hostWithAntigravity, antigravityAcpEnabled: true },
      root,
      "old",
      undefined,
      () => true,
    );
    await before.assignWorkers({ ...OWNER, workers: [agyWorker, WORKER] });
    await before.assignWorkers({ ...OWNER, sessionId: agyLead, workers: ["codex-branch"] });
    const activeLane = before.registry.get(LEAD)!.lanes[1]!;
    const agyLane = before.registry.get(LEAD)!.lanes[0]!;
    const delegatedLane = before.registry.get(agyLead)!.lanes[0]!;
    const activeReport = workerReport(activeLane, "active report");
    const oldAgyReport = workerReport(agyLane, "old Antigravity report");
    seedLeadFixture(before.registry, LEAD, (lead) => {
      lead.reason = "usage-limit";
      lead.paused = true;
      lead.pendingReports = [oldAgyReport, activeReport];
      lead.reportDeliveries = [
        { reportId: "worker-report", sourceLaneIds: [agyLane.id], text: "dormant source" },
        { reportId: "quit-report", quitLaneId: agyLane.id, text: "dormant quit report" },
      ];
    });
    seedLeadFixture(before.registry, agyLead, (lead) => {
      lead.pendingReports = ["report to dormant Project Agent"];
    });
    await before.close();

    const sendReport = vi.fn<OrchestrationService["sendReport"]>(() => false);
    const after = service(hostWithAntigravity, root, "new", sendReport, () => true);
    expect(after.roles().has(agyLead)).toBe(false);
    expect(after.roles().has(agyWorker)).toBe(false);
    expect(await after.overview(agyLead)).toMatchObject({
      paused: true,
      reason: "antigravity-acp-disabled",
      workers: [{ sessionId: "codex-branch", status: "unavailable", stopEnabled: false }],
    });
    expect(await after.leadEndpoint(agyLead)).toBeNull();
    expect(() => after.resume(agyLead, DEVICE)).toThrow("antigravity-acp-disabled");
    expect(
      parse(await after.call(agyLead, "worker_send", { worker: "worker-1", text: "old" })),
    ).toMatchObject({ reason: "not-a-project-agent" });
    expect(
      after.checkDeferredCodexSend({
        leadId: agyLead,
        laneId: delegatedLane.id,
        sessionId: delegatedLane.sessionId,
        workspaceId: delegatedLane.workspaceId,
        deviceId: DEVICE,
      }),
    ).toBe("revoked");
    await after.laneTurnEnded(agyWorker, "turn", "completed");
    await after.laneWaiting(agyWorker, "turn", "waiting-approval");
    after.workerInterruptedByQuit(agyWorker, "turn", "not-continued", {
      leadId: LEAD,
      laneId: agyLane.id,
    });
    after.limitEnded(agyLead);
    after.limitEnded(LEAD);
    await after.catchUp();
    expect(
      parse(await after.call(LEAD, "worker_send", { worker: "worker-1", text: "old" })),
    ).toMatchObject({ reason: "worker-agent-unsupported" });
    expect(sendReport.mock.calls.map(([id, , message]) => [id, message])).toEqual([
      [LEAD, activeReport],
    ]);
    expect(after.registry.get(LEAD)?.reportDeliveries?.map(({ text }) => text)).toEqual([
      "dormant source",
      "dormant quit report",
      oldAgyReport,
    ]);
    expect(after.registry.get(agyLead)?.reportDeliveries).toMatchObject([
      { text: "report to dormant Project Agent" },
    ]);
    expect(calls).toEqual([]);
    expect(observe.mock.calls.map(([id]) => id)).toEqual([WORKER]);
    expect(events).not.toHaveBeenCalled();
    expect(await after.release(agyLead)).toBe(true);
    expect(await after.assignmentOptions(LEAD, "w1", ["codex-branch"])).toMatchObject({
      candidates: [{ sessionId: "codex-branch", reason: null }],
    });
  });

  it.each([false, true])(
    "rechecks the empty cold-start Codex quota pause and honors revocation (%s)",
    async (revoked) => {
      const proof = Promise.withResolvers<boolean>();
      const started = Promise.withResolvers<void>();
      const verify = vi.fn(async () => {
        started.resolve();
        return proof.promise;
      });
      const root = directory();
      const fixture = host();
      const lanes: LaneHost = {
        ...fixture.lanes,
        session: (id) =>
          id === LEAD
            ? { agent: "codex", workspaceId: "w1", title: null }
            : fixture.lanes.session(id),
        refreshWorkerUsageLimit: verify,
        managed: async () => true,
      };
      fixture.lives.set(LEAD, {
        sessionId: LEAD,
        workspaceId: "w1",
        status: "idle",
        runtimeBootId: "cold-start",
        executionMode: "codex-managed",
        usageLimit: null,
        sendEnabled: true,
      });
      const before = service(lanes, root, "old-boot");
      before.designate(OWNER);
      before.pause(LEAD, "usage-limit");
      await before.close();

      const after = service(lanes, root, "cold-start");
      // The scan must neither release from the empty projection alone nor rely on limitEnded.
      const catchUp = after.catchUp();
      await Promise.race([started.promise, catchUp]);
      try {
        expect(after.leadPauseReason(LEAD)).toBe("usage-limit");
        expect(verify).toHaveBeenCalledExactlyOnceWith(LEAD, "cold-lead");
        if (revoked) after.pause(LEAD, "authorization-changed");
      } finally {
        proof.resolve(true);
        await catchUp;
      }
      expect(after.leadPauseReason(LEAD)).toBe(revoked ? "authorization-changed" : null);
      expect(fixture.calls).toEqual([]);
    },
  );

  it("keeps legacy Antigravity reports parked through a new personal turn, quota reset and a device change", async () => {
    const root = directory();
    const { lanes } = host({ antigravityAcpEnabled: true, managed: async () => true });
    const hostWithLead = {
      ...lanes,
      session: (id: string) =>
        id === LEAD ? { agent: "antigravity", workspaceId: "w1", title: null } : lanes.session(id),
    };
    const before = service(hostWithLead, root, "legacy-boot");
    await assignWorker(before);
    const lane = before.registry.get(LEAD)!.lanes[0]!;
    const report = {
      reportId: "legacy-batch",
      sourceLaneIds: [lane.id],
      text: "Verified unsent report",
    };
    seedLeadFixture(before.registry, LEAD, (lead) => {
      lead.paused = true;
      lead.reason = "usage-limit";
      lead.reportDeliveries = [report];
    });
    await before.close();
    parkAntigravityActivationWork(root, (id) => {
      const current = hostWithLead.session(id);
      return current
        ? { agent: current.agent, title: current.title, workspace_id: current.workspaceId }
        : null;
    });

    const delivered = Promise.withResolvers<void>();
    const send = vi.fn<OrchestrationService["sendReport"]>(async () => {
      delivered.resolve();
      return true;
    });
    const after = service(hostWithLead, root, "upgraded-boot", send);
    after.userSpoke(LEAD);
    await after.limitEnded(LEAD);
    await after.catchUp();
    expect(after.leadPauseReason(LEAD)).toBe("user-paused");
    expect(after.registry.get(LEAD)?.providerParkedReports).toEqual([report]);
    expect(send).not.toHaveBeenCalled();
    after.invalidateDevice(DEVICE);
    expect(after.leadPauseReason(LEAD)).toBe("authorization-changed");
    expect(() => after.resume(LEAD, "other-device", ["w9"], "w1")).toThrow();
    await after.catchUp();
    expect(send).not.toHaveBeenCalled();
    after.resume(LEAD, DEVICE, ["w1"], "w1");
    await delivered.promise;
    await after.catchUp();
    const expectedReport = send.mock.calls.map(([, device, text, , id]) => [device, text, id]);
    expect(expectedReport).toEqual([[DEVICE, report.text, report.reportId]]);
    expect(after.registry.get(LEAD)?.providerParkedReports).toBeUndefined();
  });

  it.each([
    { source: "the old report queue", alreadyParked: false },
    { source: "a previous provider stop", alreadyParked: true },
    {
      source: "a queue with an unconfirmed legacy report",
      alreadyParked: false,
      unconfirmed: true,
    },
  ])(
    "offers a Codex lead explicit resume for its Antigravity report from $source",
    async ({ alreadyParked, unconfirmed }) => {
      const root = directory();
      const worker = "agy-worker";
      const { lanes } = host({
        antigravityAcpEnabled: true,
        managed: async () => true,
        session: (id) => ({
          agent: id === worker ? "antigravity" : "codex",
          workspaceId: "w1",
          title: null,
        }),
      });
      const before = service(lanes, root, "legacy-boot");
      await assignWorker(before, worker);
      const report = {
        reportId: "agy-batch",
        text: "Antigravity Worker completed",
        sourceLaneIds: [before.registry.get(LEAD)!.lanes[0]!.id],
      };
      seedLeadFixture(before.registry, LEAD, (lead) => {
        if (alreadyParked) lead.providerParkedReports = [report];
        else lead.reportDeliveries = [report];
        if (unconfirmed) {
          lead.paused = true;
          lead.reason = "report-undelivered";
          lead.pendingReports = ["This old batch may already have been sent"];
        }
      });
      await before.close();
      const session = (id: string) => ({
        agent: lanes.session(id)!.agent,
        workspace_id: "w1",
        title: null,
      });
      parkAntigravityActivationWork(root, session);

      const sent = Promise.withResolvers<void>();
      const deliver = vi.fn<OrchestrationService["sendReport"]>(() => {
        sent.resolve();
        return true;
      });
      const after = service(lanes, root, "next-boot", deliver);
      expect(await after.overview(LEAD)).toMatchObject({
        paused: true,
        reason: "user-paused",
        pendingReports: 1,
      });
      expect(await after.overview(LEAD, "w1", ["w1"])).toMatchObject({ pendingReports: 1 });
      if (unconfirmed)
        expect(after.registry.get(LEAD)).toMatchObject({
          legacyUnconfirmedReports: ["This old batch may already have been sent"],
          records: expect.arrayContaining([
            expect.objectContaining({ kind: "report-delivery", outcome: "retained" }),
          ]),
        });
      after.userSpoke(LEAD);
      after.limitEnded(LEAD);
      await after.catchUp();
      expect(after.leadPauseReason(LEAD)).toBe("user-paused");
      expect(deliver).not.toHaveBeenCalled();

      after.resume(LEAD, DEVICE);
      await sent.promise;
      await after.catchUp();
      parkAntigravityActivationWork(root, session);
      await after.catchUp();
      expect(deliver.mock.calls.map(([, , text, , id]) => [text, id])).toEqual([
        [report.text, report.reportId],
      ]);
      expect(await after.overview(LEAD)).toMatchObject({ paused: false, pendingReports: 0 });
    },
  );

  it.each([{ parts: undefined }, { parts: [null] }])(
    "keeps an unattempted old report on a Codex-only lead (parts: $parts)",
    async ({ parts }) => {
      const root = directory();
      const { lanes } = host({
        antigravityAcpEnabled: true,
        session: () => ({ agent: "codex", workspaceId: "w1", title: null }),
      });
      const before = service(lanes, root, "legacy-boot");
      await assignWorker(before);
      before.pause(LEAD, "user-paused");
      const text = "Unsent report from the old Codex-only project";
      seedLeadFixture(before.registry, LEAD, (lead) => {
        lead.pendingReports = [text];
        lead.pendingReportParts = parts;
      });
      await before.close();
      parkAntigravityActivationWork(root, () => ({
        agent: "codex",
        workspace_id: "w1",
        title: null,
      }));
      const send = vi.fn<OrchestrationService["sendReport"]>(() => true);
      const after = service(lanes, root, "next-boot", send);
      expect(after.registry.get(LEAD)).toMatchObject({ pendingReports: [text] });
      expect(after.registry.get(LEAD)?.providerParkedReports).toBeUndefined();
      await after.catchUp();
      expect(send).not.toHaveBeenCalled();
      after.resume(LEAD, DEVICE);
      await after.catchUp();
      expect(send.mock.calls.map(([, , body]) => body)).toEqual([text]);
      expect(await after.overview(LEAD)).toMatchObject({ paused: false, pendingReports: 0 });
    },
  );

  it.each([false, true])(
    "records and counts a parked Antigravity report with an unknown delivery (already parked: %s)",
    async (alreadyParked) => {
      const root = directory();
      const { lanes } = host({
        antigravityAcpEnabled: true,
        session: (id) => ({
          agent: id === LEAD ? "antigravity" : "codex",
          workspaceId: "w1",
          title: null,
        }),
      });
      const before = service(lanes, root, "legacy-boot");
      await assignWorker(before);
      const report = {
        reportId: "unconfirmed-batch",
        text: "The lead may already have received this report",
        attempted: true as const,
        sourceLaneIds: [before.registry.get(LEAD)!.lanes[0]!.id],
      };
      const failure = { phase: "confirmation", code: "legacy-outcome-unknown" } as const;
      seedLeadFixture(before.registry, LEAD, (lead) => {
        if (alreadyParked) lead.providerParkedReports = [{ ...report, failure }];
        else lead.reportDeliveries = [report];
      });
      await before.close();
      const session = (id: string) => ({
        agent: lanes.session(id)!.agent,
        workspace_id: "w1",
        title: null,
      });
      const send = vi.fn<OrchestrationService["sendReport"]>(() => true);
      const after = service(lanes, root, "next-boot", send);
      for (let activation = 0; activation < 2; activation++) {
        parkAntigravityActivationWork(root, session);
        expect(await after.overview(LEAD)).toMatchObject({ paused: true, pendingReports: 1 });
        expect(await after.overview(LEAD, "w1", ["w1"])).toMatchObject({ pendingReports: 1 });
        expect(
          after.registry
            .get(LEAD)
            ?.records.filter(({ requestId }) => requestId === report.reportId),
        ).toMatchObject([{ kind: "report-delivery", outcome: "retained", reportFailure: failure }]);
      }
      after.resume(LEAD, DEVICE);
      await after.catchUp();
      expect(send).not.toHaveBeenCalled();
      expect(await after.overview(LEAD)).toMatchObject({ paused: false, pendingReports: 1 });
      expect(after.registry.get(LEAD)?.providerParkedReports).toEqual([{ ...report, failure }]);
    },
  );

  it("keeps legacy and new assignments, without exposing or losing a future Worker type", async () => {
    const root = directory();
    const agents = new Map([
      ["existing-codex", "codex"],
      ["existing-dsh", "deepseek-harness"],
      ["existing-claude", "claude-code"],
      ["existing-devin", "devin"],
      ["existing-antigravity", "antigravity"],
    ]);
    const { lanes } = host({
      antigravityAcpEnabled: true,
      session: (sessionId) => {
        const agent = agents.get(sessionId);
        return agent ? { agent, workspaceId: "w1", title: null } : null;
      },
      managed: async () => true,
    });
    const orchestration = service(lanes, root);
    await orchestration.assignWorkers({ ...OWNER, workers: [...agents.keys()] });
    const database = openManagedLedger(root, true)!;
    try {
      const row = database
        .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
        .get(LEAD) as { record: string };
      const stored = JSON.parse(row.record);
      expect(stored.version).toBe(1);
      expect(stored.lanes.map((lane: { agent: string }) => lane.agent)).toEqual([
        ...agents.values(),
      ]);
      delete stored.lanes[0].agent; // Older records used implicit Codex.
      stored.lanes.push({
        ...stored.lanes[0],
        id: "future",
        sessionId: "future",
        name: "worker-6",
        agent: "future-agent",
      });
      const fixtureWriter = new DatabaseSync(managedLedgerPath(root));
      try {
        fixtureWriter
          .prepare("UPDATE orchestration_leads SET record=? WHERE session_id=?")
          .run(JSON.stringify(stored), LEAD);
      } finally {
        fixtureWriter.close();
      }
      expect(orchestration.status(LEAD)?.lanes.map((lane) => lane.sessionId)).toEqual([
        ...agents.keys(),
      ]);
      expect(orchestration.roles().has("future")).toBe(false);
      expect(
        parse(await orchestration.call(LEAD, "worker_list", {})).workers.map(
          (lane: { agent: string }) => lane.agent,
        ),
      ).toEqual([...agents.values()]);
      agents.set("another-codex", "codex");
      await orchestration.assignWorkers({ ...OWNER, workers: ["another-codex"] });
      expect(orchestration.status(LEAD)?.lanes.at(-1)).toMatchObject({
        sessionId: "another-codex",
        name: "worker-7",
      });
      const saved = database
        .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
        .get(LEAD) as { record: string };
      const persisted = JSON.parse(saved.record);
      const future = persisted.lanes.at(-1);
      expect(future).toMatchObject({
        agent: "future-agent",
        id: "future",
      });
      const firstNumber = persisted.lanes.length + 1;
      for (let number = firstNumber; number <= PROJECT_AGENT_MAX_WORKERS; number++)
        persisted.lanes.push({
          ...future,
          id: `future-${number}`,
          sessionId: `future-${number}`,
          name: `worker-${number}`,
        });
      const futureWriter = new DatabaseSync(managedLedgerPath(root));
      try {
        futureWriter
          .prepare("UPDATE orchestration_leads SET record=? WHERE session_id=?")
          .run(JSON.stringify(persisted), LEAD);
      } finally {
        futureWriter.close();
      }
      const candidate = "unassigned-codex";
      agents.set(candidate, "codex");
      expect(await orchestration.assignmentOptions(LEAD, "w1", [candidate])).toMatchObject({
        capable: true,
        remaining: 0,
        candidates: [{ sessionId: candidate, reason: null }],
      });
      await expect(orchestration.assignWorkers({ ...OWNER, workers: [candidate] })).rejects.toThrow(
        codes.workerLimitReached,
      );
    } finally {
      database.close();
    }
  });

  it.each([
    { agent: "devin", stoppingStatus: "stopping" },
    { agent: "antigravity", stoppingStatus: "running" },
  ] as const)(
    "preserves queue order and delegated task identity between turns for $agent",
    async ({ agent, stoppingStatus }) => {
      const { lanes, lives, calls } = host({
        antigravityAcpEnabled: true,
        session: (id) => (id === WORKER ? { agent, workspaceId: "w1", title: null } : null),
        managed: async () => true,
      });
      const root = directory();
      const orchestration = service(lanes, root);
      await assignWorker(orchestration);
      const send = (mode?: "steer") =>
        orchestration
          .call(LEAD, "worker_send", { worker: "worker-1", title: "Next", text: "next", mode })
          .then(parse);
      const idle = { status: "idle", sendEnabled: true, runtimeBootId: "boot", revision: 4 };
      lives.set(WORKER, { ...idle, workerQueueBacklog: true });
      for (const mode of [undefined, "steer"] as const) {
        const result = await send(mode);
        expect(result).toMatchObject({ accepted: true, operation: "queue-add" });
        expect(dispatchRow(root, result.requestId)).toMatchObject({
          worker_id: WORKER,
          operation: "queue-add",
          source: "worker-send",
          status: "queued",
        });
      }
      expect(calls).toHaveLength(2);

      lives.set(WORKER, {
        ...idle,
        workerQueueBacklog: false,
        workerQueue: { paused: true, reason: "user", requiresResume: true, canQueue: false },
      });
      for (const mode of [undefined, "steer"] as const)
        expect(await send(mode)).toMatchObject({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: codes.workerQueuePaused,
        });
      expect(calls).toHaveLength(2);

      // Older hosts have no queue observation. An idle Worker still accepts direct sends.
      lives.set(WORKER, idle);
      expect(await send()).toMatchObject({ accepted: true, operation: "send" });
      lives.set(WORKER, {
        ...idle,
        status: stoppingStatus,
        cancelling: true,
        sendEnabled: false,
        turnId: "turn",
      });
      expect(await send()).toMatchObject({ accepted: true, operation: "queue-add" });
    },
  );

  it.each(["devin", "antigravity"] as const)(
    "queues work without attempting a native steer for %s",
    async (agent) => {
      const { lanes, lives, calls } = host({
        antigravityAcpEnabled: agent === "antigravity",
        session: (sessionId) =>
          sessionId === WORKER ? { agent, workspaceId: "w1", title: null } : null,
        managed: async () => true,
      });
      const orchestration = service(lanes);
      await assignWorker(orchestration);
      lives.set(WORKER, {
        turnId: "turn",
        status: "waiting-approval",
        runtimeBootId: "boot",
        revision: 4,
      });
      expect(
        parse(await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "later" })),
      ).toMatchObject({ accepted: true, operation: "queue-add" });
      expect(
        parse(
          await orchestration.call(LEAD, "worker_send", {
            worker: "worker-1",
            text: "now",
            mode: "steer",
          }),
        ),
      ).toMatchObject({ accepted: false, reason: "steer-unsupported" });
      expect(calls).toEqual([
        expect.objectContaining({ operation: "queue-add", sessionId: WORKER, text: "later" }),
      ]);
    },
  );

  it("reads legacy persisted settings while deriving capacity and workspace authority", async () => {
    const root = directory();
    const { lanes } = host();
    const first = service(lanes, root);
    await assignWorker(first, "codex-branch");
    first.registry.update(LEAD, (lead) => {
      lead.scope = {
        workspaceIds: ["w1", "w9"],
        policies: ["workspace-write-auto-review"],
        maxLanes: 1,
        maxAutoTurns: 14,
        approvals: ["file-change"],
        answers: true,
      };
    });

    const restored = service(lanes, root, "boot-2");
    expect(await restored.overview(LEAD)).toMatchObject({
      paused: false,
      scope: {
        workspaceIds: ["w1", "w2"],
        policies: [],
        maxLanes: PROJECT_AGENT_MAX_WORKERS,
        maxAutoTurns: 14,
        approvals: ["file-change"],
        answers: true,
      },
    });
    expect(() => restored.resume(LEAD, "other-device", ["w1", "w9"])).toThrow(
      "workspace_not_authorized",
    );
    await expect(
      restored.update({
        sessionId: LEAD,
        deviceId: "other-device",
        scope: { workspaceIds: ["w1", "w9"], maxAutoTurns: 1 },
        authorizedWorkspaceIds: ["w1", "w9"],
      }),
    ).rejects.toThrow("workspace_not_authorized");
    expect(restored.status(LEAD)).toMatchObject({
      paused: false,
      deviceId: DEVICE,
      scope: { maxAutoTurns: 14 },
    });
    restored.resume(LEAD, "other-device", ["w1", "w2"]);
    expect(await restored.assignmentOptions(LEAD, "w1", [])).toMatchObject({ remaining: 10 });
  });

  it.each([true, false])(
    "assigns an existing Codex worker with managed=%s and leaves execution preparation to send",
    async (managed) => {
      const { lanes, calls } = host({ managed: async () => managed });
      const orchestration = service(lanes);
      await assignWorker(orchestration);
      expect(calls).toEqual([]);
      expect(
        parse(
          await orchestration.call(LEAD, "worker_send", {
            worker: "worker-1",
            text: "Review this",
          }),
        ),
      ).toMatchObject({ accepted: true, operation: "send" });
      expect(calls).toEqual([
        expect.objectContaining({
          operation: "send",
          sessionId: WORKER,
          deviceId: DEVICE,
          runtimeBootId: "boot",
          expectedRevision: 3,
          text: "Review this",
        }),
      ]);
    },
  );

  describe("assigning existing sessions", () => {
    it("preserves the original terminal receipt fence when the Claude Worker is offline", async () => {
      const live = {
        executionMode: "claude-follower",
        executionLocation: null,
        reason: "claude-bridge-disconnected",
        status: "unsupported",
      };
      const bridge = {
        claimsExecution: () => true,
        live: () => live,
        leadToolsReady: () => null,
        terminalHandoverSource: () => ({ reason: codes.controlOutcomeUnconfirmed }),
      } as unknown as ClaudeBridge;
      const roles = projectAgentRoleAdapters({
        session: () => ({ agent: "claude-code", workspaceId: "w1", title: null }),
        bridge: () => bridge,
        web: () => {
          throw new Error("unexpected Web read");
        },
        antigravityEnabled: false,
      });

      expect(await roles(WORKER, "worker")).toMatchObject({
        reason: codes.controlOutcomeUnconfirmed,
      });
      expect(await roles(WORKER, "worker", live)).toMatchObject({
        reason: codes.controlOutcomeUnconfirmed,
      });
      expect(await roles(WORKER, "lead")).toMatchObject({
        reason: codes.leadClaudeTerminalDisconnected,
      });
    });

    it("uses the provider send refusal for an idle Claude Worker candidate", async () => {
      const idleSendRefusal = vi.fn<() => Promise<string | null>>(async () => null);
      const roles = projectAgentRoleAdapters({
        session: () => ({ agent: "claude-code", workspaceId: "w1", title: null }),
        claude: {
          managedWorkspace: () => null,
          hasRunningNativeTerminal: async () => false,
          idleSendRefusal,
          projectAgentToolsReady: () => null,
          projectAgentControlRefusal: async () => undefined,
          externalTurn: () => undefined,
        },
        web: () => {
          throw new Error("unexpected Web read");
        },
        antigravityEnabled: false,
      });
      expect(await roles("native-history", "worker")).toEqual({ executionSide: null });
      idleSendRefusal.mockResolvedValue("claude-owner-busy");
      expect(await roles("native-history", "worker")).toEqual({
        executionSide: null,
        reason: "claude-owner-busy",
      });
    });

    it("uses provider eligibility at listing, confirmation and dispatch", async () => {
      let connected = false;
      const { lanes, calls } = host({
        projectAgentRole: async (id, role) =>
          id === LEAD
            ? { executionSide: "agentkib", toolsReady: false }
            : {
                executionSide: "terminal",
                reason: connected || role !== "worker" ? undefined : "worker-terminal-disconnected",
              },
      });
      const orchestration = service(lanes);
      expect(await orchestration.assignmentOptions(LEAD, "w1", [WORKER])).toMatchObject({
        capable: true,
        eligibility: { availability: { available: true }, toolsReady: false },
        candidates: [
          {
            sessionId: WORKER,
            reason: "worker-terminal-disconnected",
            eligibility: {
              executionSide: "terminal",
              availability: { available: false, reason: "worker-terminal-disconnected" },
            },
          },
        ],
      });
      await expect(assignWorker(orchestration)).rejects.toThrow("worker-terminal-disconnected");
      connected = true;
      await assignWorker(orchestration);
      expect(await orchestration.overview(LEAD)).toMatchObject({
        workers: [
          {
            eligibility: {
              executionSide: "terminal",
              availability: { available: true },
              actions: { send: true, stop: false, restart: false },
            },
          },
        ],
      });
      connected = false;
      expect(
        parse(
          await orchestration.call(LEAD, "worker_send", {
            worker: "worker-1",
            text: "Review the terminal fixture",
          }),
        ),
      ).toMatchObject({ accepted: false, reason: "worker-terminal-disconnected" });
      expect(calls).toEqual([]);
    });

    it("does not treat a static Worker declaration as a live eligibility probe", async () => {
      const base = host();
      const { lanes } = host({
        antigravityAcpEnabled: true,
        session: (id) =>
          id === WORKER
            ? { agent: "antigravity", workspaceId: "w1", title: "Existing" }
            : base.lanes.session(id),
        projectAgentRole: async () => ({ executionSide: "agentkib" as const }),
      });
      const orchestration = service(lanes);
      expect(await orchestration.assignmentOptions(LEAD, "w1", [WORKER])).toMatchObject({
        capable: true,
        candidates: [
          {
            sessionId: WORKER,
            reason: codes.workerProbeFailed,
            eligibility: {
              availability: { available: false, reason: codes.workerProbeFailed },
            },
          },
        ],
      });
    });

    it("accepts a Worker only after the provider reports a verified live probe", async () => {
      const base = host();
      const { lanes } = host({
        antigravityAcpEnabled: true,
        session: (id) =>
          id === WORKER
            ? { agent: "antigravity", workspaceId: "w1", title: "Existing" }
            : base.lanes.session(id),
        projectAgentRole: async () => ({
          executionSide: "agentkib" as const,
          liveProbeVerified: true,
        }),
      });
      const orchestration = service(lanes);
      expect(await orchestration.assignmentOptions(LEAD, "w1", [WORKER])).toMatchObject({
        capable: true,
        candidates: [
          { sessionId: WORKER, reason: null, eligibility: { availability: { available: true } } },
        ],
      });
      await assignWorker(orchestration);
      expect(orchestration.status(LEAD)?.lanes).toHaveLength(1);
    });

    it.each([
      ["shallow", codes.workerAgentUnsupported],
      ["unauthenticated", codes.sessionUnavailable],
      ["workspace mismatch", codes.sessionWorkspaceMismatch],
      ["external writer", codes.sessionOpenElsewhere],
      ["unknown", codes.controlOutcomeUnconfirmed],
    ] as const)("keeps the %s Worker refusal distinct", async (_cell, reason) => {
      const { lanes } = host({
        projectAgentRole: async () => ({ executionSide: "agentkib" as const, reason }),
      });
      const orchestration = service(lanes);
      expect(await orchestration.assignmentOptions(LEAD, "w1", [WORKER])).toMatchObject({
        candidates: [
          {
            sessionId: WORKER,
            reason,
            eligibility: { availability: { available: false, reason } },
          },
        ],
      });
    });

    it("omits remote candidates outside the approved scope before and after eligibility reads", async () => {
      const started = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<boolean>();
      const { lanes } = host();
      const session = lanes.session;
      const moving = "claude-other";
      let workspace = "w1";
      lanes.session = (id) =>
        id === moving ? { ...session(id)!, workspaceId: workspace } : session(id);
      const role = vi.fn(async (id: string) => {
        if (id === moving) {
          started.resolve();
          await ready.promise;
        }
        return { executionSide: "agentkib" as const };
      });
      lanes.projectAgentRole = role;
      const orchestration = service(lanes);
      const options = orchestration.assignmentOptions(
        LEAD,
        "w1",
        [WORKER, moving, "codex-elsewhere"],
        ["w1"],
      );
      await started.promise;
      workspace = "w9";
      ready.resolve(true);
      expect(await options).toMatchObject({
        capable: true,
        remaining: 10,
        candidates: [{ sessionId: WORKER, reason: null }],
      });
      expect(role.mock.calls.map(([id]) => id)).not.toContain("codex-elsewhere");
    });

    it("does not expose or transfer an existing lead's unauthorized Worker scope", async () => {
      const { lanes, calls } = host();
      const orchestration = service(lanes);
      const hidden = "codex-branch";
      await assignWorker(orchestration, hidden);
      const before = orchestration.status(LEAD);
      expect(
        await orchestration.assignmentOptions(LEAD, "w1", [WORKER, hidden], ["w1"]),
      ).toMatchObject({
        remaining: 0,
        reason: codes.workspaceNotAuthorized,
        candidates: [{ sessionId: WORKER, reason: null }],
      });
      await expect(
        orchestration.assignWorkers({
          ...OWNER,
          deviceId: "paired-device",
          workers: [WORKER],
          authorizedWorkspaceIds: ["w1"],
        }),
      ).rejects.toThrow(codes.workspaceNotAuthorized);
      expect(orchestration.status(LEAD)).toEqual(before);
      expect(calls).toEqual([]);
    });

    it("rechecks the remote assignment scope when a selected session moves before registration", async () => {
      const { lanes, calls } = host();
      const session = lanes.session;
      let workspace = "w1";
      lanes.session = (id) =>
        id === WORKER ? { ...session(id)!, workspaceId: workspace } : session(id);
      const orchestration = service(lanes);
      const assignment = {
        ...OWNER,
        deviceId: "paired-device",
        workers: [WORKER],
        authorizedWorkspaceIds: ["w1"],
      };
      await expect(
        orchestration.assignWorkers({
          ...assignment,
          prepareLead: async (register) => {
            workspace = "w2";
            return register();
          },
        }),
      ).rejects.toThrow(codes.workspaceNotAuthorized);
      expect(orchestration.registry.list()).toEqual([]);
      expect(calls).toEqual([]);
      workspace = "w1";
      await expect(orchestration.assignWorkers(assignment)).resolves.toEqual({ designated: true });
      expect(orchestration.status(LEAD)?.deviceId).toBe("paired-device");
    });

    it("rejects a selected session that left the host-verified project before the backend read", async () => {
      const { lanes, calls } = host();
      const session = lanes.session;
      lanes.session = (id) =>
        id === WORKER ? { ...session(id)!, workspaceId: "w9" } : session(id);
      const verify = vi.fn(() => "workspace:w1");
      lanes.assignmentProjectKey = verify;
      const orchestration = service(lanes);
      await expect(
        orchestration.assignWorkers({
          ...OWNER,
          deviceId: "paired-device",
          workers: [WORKER],
          authorizedWorkspaceIds: ["w1", "w9"],
          assignmentProject: {
            projectKey: "workspace:w1",
            leadWorkspaceId: "w1",
            workers: [{ sessionId: WORKER, workspaceId: "w1" }],
          },
        }),
      ).rejects.toThrow(codes.workerAssignmentChanged);
      expect(verify).not.toHaveBeenCalled();
      expect(orchestration.registry.list()).toEqual([]);
      expect(calls).toEqual([]);
    });

    it("rechecks worktree grouping when a selected session's workspace ID still matches", async () => {
      let currentProject = "repository:original";
      const { lanes, calls } = host({
        assignmentProjectKey: () => currentProject,
      });
      const orchestration = service(lanes);
      const beforeRegistration = vi.fn();
      await expect(
        orchestration.assignWorkers({
          ...OWNER,
          deviceId: "paired-device",
          workers: ["codex-branch"],
          authorizedWorkspaceIds: ["w1", "w2"],
          assignmentProject: {
            projectKey: "repository:original",
            leadWorkspaceId: "w1",
            workers: [{ sessionId: "codex-branch", workspaceId: "w2" }],
          },
          beforeRegistration,
          prepareLead: async (register) => {
            currentProject = "repository:other";
            return register();
          },
        }),
      ).rejects.toThrow(codes.workerOutsideProject);
      expect(beforeRegistration).not.toHaveBeenCalled();
      expect(orchestration.registry.list()).toEqual([]);
      expect(calls).toEqual([]);
    });

    it.each(["w1", "w2", "w9"])(
      "refuses a remote assignment when workspace %s is removed before registration",
      async (removed) => {
        const { lanes } = host();
        const workspaces = lanes.workspaces();
        const orchestration = service(lanes);
        await assignWorker(orchestration, "codex-branch");
        const before = orchestration.status(LEAD);
        await expect(
          orchestration.assignWorkers({
            ...OWNER,
            deviceId: "paired-device",
            workers: ["codex-elsewhere"],
            authorizedWorkspaceIds: workspaces.map(({ id }) => id),
            prepareLead: async (register) => {
              lanes.workspaces = () => workspaces.filter(({ id }) => id !== removed);
              return register();
            },
          }),
        ).rejects.toThrow(codes.invalidLeadWorkspaces);
        expect(orchestration.status(LEAD)).toEqual(before);
      },
    );

    it.each(["eligibility", "native preparation"])(
      "cancels a remote assignment revoked during %s before the device owns a lead",
      async (phase) => {
        const started = Promise.withResolvers<void>();
        const ready = Promise.withResolvers<void>();
        const wait = async () => {
          started.resolve();
          await ready.promise;
        };
        const { lanes, calls } = host({
          projectAgentRole: async (id) => {
            if (id === WORKER && phase === "eligibility") await wait();
            return { executionSide: "agentkib" };
          },
        });
        const orchestration = service(lanes);
        const deviceId = "paired-device";
        const { signal, release } = orchestration.assignmentAdmissions.track(deviceId);
        const prepareLead = vi.fn(async (register: () => { designated: boolean }) => {
          if (phase === "native preparation") await wait();
          return register();
        });
        try {
          const pending = orchestration.assignWorkers({
            ...OWNER,
            deviceId,
            workers: [WORKER],
            authorizedWorkspaceIds: ["w1"],
            admission: signal,
            prepareLead,
          });
          const rejected = expect(pending).rejects.toThrow(codes.accessChanged);
          await started.promise;
          orchestration.invalidateDevice(deviceId);
          ready.resolve();
          await rejected;
          expect(orchestration.registry.list()).toEqual([]);
          expect(prepareLead).toHaveBeenCalledTimes(phase === "eligibility" ? 0 : 1);
          expect(calls).toEqual([]);
        } finally {
          release();
        }
      },
    );

    it("checks inherited approval delegation again when a remote assignment is registered", async () => {
      const orchestration = service(host().lanes);
      orchestration.designate(OWNER);
      const assignment = {
        ...OWNER,
        deviceId: "paired-device",
        workers: [WORKER],
        authorizedWorkspaceIds: ["w1"],
      };
      await expect(
        orchestration.assignWorkers({
          ...assignment,
          prepareLead: async (register) => {
            await orchestration.update({ ...OWNER, scope: { approvals: ["command"] } });
            return register();
          },
        }),
      ).rejects.toThrow(codes.permissionDenied);
      expect(orchestration.status(LEAD)).toMatchObject({ deviceId: DEVICE, lanes: [] });
      const prepareLead = vi.fn();
      await expect(orchestration.assignWorkers({ ...assignment, prepareLead })).rejects.toThrow(
        codes.permissionDenied,
      );
      expect(prepareLead).not.toHaveBeenCalled();
      expect(
        await orchestration.assignWorkers({ ...assignment, mayDelegateApprovals: true }),
      ).toEqual({ designated: false });
      expect(orchestration.status(LEAD)?.deviceId).toBe("paired-device");
    });

    it("bounds both the candidate list and assignment when a reachability check stalls", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      cleanups.push(() => vi.useRealTimers());
      const stalled = "claude-other";
      const probe = Promise.withResolvers<boolean>();
      const { lanes } = host({ managed: () => probe.promise });
      const orchestration = service(lanes);
      const listed = vi.fn();
      const assigned = vi.fn();
      const refused = vi.fn();
      const options = orchestration.assignmentOptions(LEAD, "w1", [stalled, WORKER]).then(listed);
      const assignment = orchestration
        .assignWorkers({ ...OWNER, workers: [WORKER, stalled] })
        .then(assigned, refused);

      await vi.advanceTimersByTimeAsync(2_999);
      expect(listed).not.toHaveBeenCalled();
      expect(assigned).not.toHaveBeenCalled();
      expect(refused).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(listed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          capable: true,
          remaining: 10,
          candidates: [
            expect.objectContaining({ sessionId: stalled, reason: "worker-probe-failed" }),
            expect.objectContaining({ sessionId: WORKER, reason: null }),
          ],
        }),
      );
      expect(refused).toHaveBeenCalledExactlyOnceWith(new Error("worker-probe-failed"));
      expect(orchestration.registry.list()).toEqual([]);

      probe.resolve(true);
      await Promise.all([options, assignment]);
      expect(assigned).not.toHaveBeenCalled();
      expect(orchestration.registry.list()).toEqual([]);
    });

    it("creates the lead and all selected relationships without starting a session or sending", async () => {
      const sessions: Record<string, NonNullable<ReturnType<LaneHost["session"]>>> = {
        [LEAD]: { agent: "claude-code", workspaceId: "w1", title: null },
        "existing-api": { agent: "codex", workspaceId: "w1", title: "API" },
        "existing-tests": { agent: "deepseek-harness", workspaceId: "w2", title: "Tests" },
        elsewhere: { agent: "codex", workspaceId: "w9", title: null },
        "claude-other": { agent: "claude-code", workspaceId: "w1", title: null },
      };
      const { lanes, calls } = host({
        session: (id) => sessions[id] ?? null,
        managed: async (id) => id === "existing-tests",
      });
      const orchestration = service(lanes);
      expect(
        await orchestration.assignWorkers({
          ...OWNER,
          workers: ["existing-api", "existing-tests"],
        }),
      ).toEqual({ designated: true });
      expect(orchestration.status(LEAD)).toMatchObject({
        scope: {
          workspaceIds: ["w1", "w2"],
          policies: [],
          approvals: [],
          answers: false,
        },
        lanes: [
          { sessionId: "existing-api", agent: "codex", name: "worker-1", policyId: null },
          {
            sessionId: "existing-tests",
            agent: "deepseek-harness",
            name: "worker-2",
            policyId: null,
          },
        ],
      });
      expect(
        await orchestration.assignmentOptions(LEAD, "w1", [
          "existing-api",
          "elsewhere",
          "claude-other",
        ]),
      ).toMatchObject({
        capable: true,
        remaining: 10,
        candidates: [
          { sessionId: "existing-api", reason: "session-is-a-worker", assigned: true },
          { sessionId: "elsewhere", reason: null },
          { sessionId: "claude-other", reason: "worker-not-controllable" },
        ],
      });
      await expect(
        orchestration.assignWorkers({ ...OWNER, workers: ["elsewhere"] }),
      ).resolves.toEqual({ designated: false });
      expect(orchestration.status(LEAD)?.scope.workspaceIds).toEqual(["w1", "w2", "w9"]);
      orchestration.removeWorker(LEAD, "elsewhere");
      expect(orchestration.status(LEAD)?.scope.workspaceIds).toEqual(["w1", "w2"]);
      orchestration.pause(LEAD);
      expect(await orchestration.assignmentOptions(LEAD, "w1", [])).toMatchObject({
        remaining: 0,
        reason: "delegation-paused",
      });
      expect(calls).toEqual([]);
    });

    it("limits each assignment to ten and fills the Worker capacity in batches", async () => {
      const sessions = Array.from({ length: 33 }, (_, index) => `existing-${index + 1}`);
      const { lanes, calls } = host({
        session: (id) =>
          sessions.includes(id) ? { agent: "codex", workspaceId: "w1", title: null } : null,
      });
      const orchestration = service(lanes);
      const remaining = async () =>
        (await orchestration.assignmentOptions(LEAD, "w1", [])).remaining;
      const assign = (start: number, end: number) =>
        orchestration.assignWorkers({ ...OWNER, workers: sessions.slice(start, end) });
      expect(await remaining()).toBe(10);
      const scope = { sessionId: LEAD, deviceId: DEVICE };
      expect(assignedWorkersInput({ workers: sessions.slice(0, 10) }, scope, "w1").workers).toEqual(
        sessions.slice(0, 10),
      );
      expect(() => assignedWorkersInput({ workers: sessions.slice(0, 11) }, scope, "w1")).toThrow(
        codes.invalidLeadRequest,
      );
      await expect(assign(0, 11)).rejects.toThrow(codes.workerLimitReached);
      expect(orchestration.status(LEAD)).toBeNull();

      await expect(assign(0, 5)).resolves.toEqual({ designated: true });
      expect(await remaining()).toBe(10);
      await expect(assign(5, 10)).resolves.toEqual({ designated: false });
      expect(await remaining()).toBe(10);
      await expect(assign(10, 20)).resolves.toEqual({ designated: false });
      await expect(assign(20, 25)).resolves.toEqual({ designated: false });
      expect(await remaining()).toBe(7);
      await expect(assign(25, 31)).resolves.toEqual({ designated: false });
      const beforeOverflow = orchestration.status(LEAD);
      await expect(assign(31, 33)).rejects.toThrow(codes.workerLimitReached);
      expect(orchestration.status(LEAD)).toEqual(beforeOverflow);
      expect(await remaining()).toBe(1);

      await expect(assign(31, 32)).resolves.toEqual({ designated: false });
      expect(orchestration.status(LEAD)?.lanes.map((lane) => lane.sessionId)).toEqual(
        sessions.slice(0, 32),
      );
      expect(await remaining()).toBe(0);
      await expect(assign(32, 33)).rejects.toThrow(codes.workerLimitReached);
      expect(orchestration.status(LEAD)?.lanes).toHaveLength(32);
      orchestration.removeWorker(LEAD, sessions[31]!);
      expect(await remaining()).toBe(1);
      await expect(assign(32, 33)).resolves.toEqual({ designated: false });
      expect(calls).toEqual([]);
    });

    it("accepts a restricted device's full scope when Workers span twelve workspaces", async () => {
      const authorizedWorkspaceIds = Array.from({ length: 12 }, (_, index) => `w${index + 1}`);
      const workers = authorizedWorkspaceIds.map((id) => `worker-in-${id}`);
      const { lanes } = host({
        workspaces: () => authorizedWorkspaceIds.map((id) => ({ id, name: id })),
        session: (id) => {
          const workspaceId = authorizedWorkspaceIds[workers.indexOf(id)];
          return workspaceId ? { agent: "codex", workspaceId, title: null } : null;
        },
      });
      const orchestration = service(lanes);
      await orchestration.assignWorkers({ ...OWNER, workers: workers.slice(0, 10) });
      await orchestration.assignWorkers({ ...OWNER, workers: workers.slice(10) });
      expect(orchestration.status(LEAD)?.scope.workspaceIds).toEqual(authorizedWorkspaceIds);

      const update = (ids: string[]) =>
        orchestration.update({
          ...OWNER,
          deviceId: "restricted-device",
          scope: { maxAutoTurns: 20 },
          authorizedWorkspaceIds: authorizedLeadWorkspaces({
            operation: "lead-update",
            authorizedWorkspaceIds: ids,
          }),
        });
      await expect(update(authorizedWorkspaceIds.slice(0, -1))).rejects.toThrow(
        codes.workspaceNotAuthorized,
      );
      await expect(update(authorizedWorkspaceIds)).resolves.toBe(false);
      expect(orchestration.status(LEAD)).toMatchObject({
        deviceId: "restricted-device",
        scope: { maxAutoTurns: 20 },
      });
      const maxScope = Array.from(
        { length: PROJECT_AGENT_MAX_WORKERS + 1 },
        (_, index) => `w${index + 1}`,
      );
      const parseScope = (ids: string[]) =>
        authorizedLeadWorkspaces({ operation: "lead-update", authorizedWorkspaceIds: ids });
      expect(parseScope(maxScope)).toEqual(maxScope);
      expect(() => parseScope([...maxScope, "another"])).toThrow(codes.invalidLeadRequest);
    });

    it("rolls back the entire first assignment if a selected session already leads", async () => {
      const orchestration = service(host().lanes, directory(), "boot-1", undefined, () => true);
      orchestration.designate({
        sessionId: "codex-elsewhere",
        deviceId: DEVICE,
        workspaceId: "w9",
      });
      expect(
        await orchestration.assignmentOptions(LEAD, "w1", ["codex-existing", "codex-elsewhere"]),
      ).toMatchObject({
        candidates: [
          { sessionId: "codex-existing", reason: null },
          { sessionId: "codex-elsewhere", reason: "session-is-a-project-agent" },
        ],
      });
      await expect(
        orchestration.assignWorkers({
          ...OWNER,
          workers: ["codex-existing", "codex-elsewhere"],
        }),
      ).rejects.toThrow("session-is-a-project-agent");
      expect(orchestration.status(LEAD)).toBeNull();
      expect(orchestration.registry.leadOfLane("codex-existing")).toBeNull();
    });

    it("keeps a worker exclusive when two project agents receive concurrent assignments", async () => {
      const available = Promise.withResolvers<boolean>();
      const { lanes } = host({
        session: (id) =>
          id === "dsh-one" ? { agent: "deepseek-harness", workspaceId: "w1", title: null } : null,
        managed: () => available.promise,
      });
      const orchestration = service(lanes, directory(), "boot-1", undefined, () => true);
      orchestration.designate({
        sessionId: "other-lead",
        deviceId: DEVICE,
        workspaceId: "w1",
      });
      const assignments = Promise.allSettled([
        orchestration.assignWorkers({ ...OWNER, sessionId: "other-lead", workers: ["dsh-one"] }),
        orchestration.assignWorkers({ ...OWNER, workers: ["dsh-one"] }),
      ]);
      available.resolve(true);
      expect(await assignments).toEqual([
        { status: "fulfilled", value: { designated: false } },
        { status: "rejected", reason: new Error("session-is-a-worker") },
      ]);
      expect(orchestration.status(LEAD)).toBeNull();
      expect(orchestration.registry.leadOfLane("dsh-one")?.lead.sessionId).toBe("other-lead");
      expect(() =>
        orchestration.designate({ sessionId: "dsh-one", deviceId: DEVICE, workspaceId: "w1" }),
      ).toThrow("session-is-a-worker");
    });
  });

  it("leaves a degraded Codex command approval to the person even with delegated command scope", async () => {
    const delivered: string[] = [];
    const { lanes, calls, lives } = host();
    const orchestration = service(lanes, directory(), "boot-1", (_lead, _device, text) => {
      delivered.push(text);
      return false;
    });
    orchestration.designate({ ...OWNER, scope: { approvals: ["command"], answers: true } });
    await assignWorker(orchestration, "codex-existing");
    lives.set("codex-existing", {
      sessionId: "codex-existing",
      status: "awaiting-approval",
      revision: 7,
      runtimeBootId: "boot",
      turnId: "turn",
      questions: [],
      approvals: [
        {
          requestId: "approval-1",
          turnId: "turn",
          method: "item/commandExecution/requestApproval",
          command: "pwd",
          availableDecisions: ["accept", "decline", "cancel"],
          supported: true,
          unsupportedMetadata: [{ field: "proposedExecpolicyAmendment", type: "array" }],
        },
      ],
    });
    await orchestration.laneWaiting("codex-existing", "turn", "awaiting-approval");
    expect(delivered.at(-1)).toMatch(/approval\n\nThe user decides in AgentKib/);
    expect(
      parse(await orchestration.call(LEAD, "worker_read", { worker: "worker-1" })),
    ).toMatchObject({ waitingForUser: [{ id: "approval-1", youMayDecide: false }] });
    expect(
      parse(
        await orchestration.call(LEAD, "worker_approve", {
          worker: "worker-1",
          approval: "approval-1",
          decision: "accept",
        }),
      ),
    ).toMatchObject({ accepted: false, reason: "approval-not-delegated" });
    expect(calls).toEqual([]);
  });

  it("uses assigned DeepSeek Harness workers, whose approvals stay the user's", async () => {
    const delivered: string[] = [];
    const { lanes, calls, lives } = host({
      session: (sessionId) =>
        sessionId.startsWith("dsh-")
          ? { agent: "deepseek-harness", workspaceId: "w1", title: null }
          : null,
      managed: async (sessionId) => sessionId !== "dsh-gone",
    });
    const orchestration = service(lanes, directory(), "boot-1", (_lead, _device, text) => {
      delivered.push(text);
      return false;
    });
    orchestration.designate({
      ...OWNER,
      scope: { approvals: ["command", "file-change"], answers: true },
    });
    await assignWorker(orchestration, "dsh-existing");
    await expect(assignWorker(orchestration, "dsh-gone")).rejects.toThrow(
      "worker-not-controllable",
    );
    expect(calls).toEqual([]);

    await orchestration.laneTurnEnded("dsh-existing", "dsh-turn-1", "completed", 5_000);
    expect(delivered.at(-1)).toMatch(
      /^\[AgentKib report\] Worker "worker-1" \(DeepSeek Harness\) · turn ended: completed after 5s\n/,
    );
    // A DSH approval is the user's, whatever the lead may decide for Codex workers.
    lives.set("dsh-existing", {
      sessionId: "dsh-existing",
      status: "awaiting-approval",
      revision: 7,
      runtimeBootId: "boot",
      turnId: "dsh-turn-2",
      approvals: [
        {
          requestId: "approval-1",
          turnId: "dsh-turn-2",
          method: "dsh/approval",
          command: { tool: "bash", arguments: { command: "rm -rf build" } },
          availableDecisions: ["accept", "decline"],
          supported: true,
        },
      ],
      questions: [],
    });
    await orchestration.laneWaiting("dsh-existing", "dsh-turn-2", "awaiting-approval");
    // Its own paragraph under the line that says which Worker waits.
    expect(delivered.at(-1)).toMatch(/approval\n\nThe user decides in AgentKib/);
    expect(
      parse(
        await orchestration.call(LEAD, "worker_approve", {
          worker: "worker-1",
          approval: "approval-1",
          decision: "accept",
        }),
      ),
    ).toMatchObject({ accepted: false, reason: "approval-not-delegated" });
    // A DSH card of fixed choices is a tool approval too; one that takes text is a question.
    const card = (id: string, allowCustom: boolean) => ({
      requestId: id,
      turnId: "dsh-turn-3",
      method: "dsh/question",
      supported: true,
      questions: [
        { id: "q1", question: "Which?", options: [{ label: "A" }, { label: "B" }], allowCustom },
      ],
    });
    lives.set("dsh-existing", {
      sessionId: "dsh-existing",
      status: "waiting-input",
      revision: 8,
      runtimeBootId: "boot",
      turnId: "dsh-turn-3",
      approvals: [],
      questions: [card("approval-card", false), card("question-1", true)],
    });
    const read = parse(await orchestration.call(LEAD, "worker_read", { worker: "worker-1" }));
    expect(
      read.waitingForUser.map((item: { id: string; youMayDecide: boolean }) => [
        item.id,
        item.youMayDecide,
      ]),
    ).toEqual([
      ["approval-card", false],
      ["question-1", true],
    ]);
    expect(
      parse(
        await orchestration.call(LEAD, "worker_answer", {
          worker: "worker-1",
          question: "approval-card",
          answers: { q1: "A" },
        }),
      ),
    ).toMatchObject({ accepted: false, reason: "question-not-delegated" });
    expect(
      parse(
        await orchestration.call(LEAD, "worker_answer", {
          worker: "worker-1",
          question: "question-1",
          answers: { q1: "B" },
        }),
      ),
    ).toMatchObject({ accepted: true });
    expect(calls.at(-1)).toMatchObject({
      operation: "answer",
      sessionId: "dsh-existing",
      questionId: "question-1",
      turnId: "dsh-turn-3",
      expectedRevision: 8,
      answers: { q1: ["B"] },
    });
    expect(
      parse(await orchestration.call(LEAD, "worker_list", {})).workers.map(
        (worker: { worker: string; agent: string }) => [worker.worker, worker.agent],
      ),
    ).toEqual([["worker-1", "deepseek-harness"]]);
  });

  it("sends a brief to an idle lane, queues or steers while it runs, and stops its turn", async () => {
    const { lanes, calls, lives } = host();
    const orchestration = service(lanes);
    orchestration.designate({ sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1" });
    const session = await assignWorker(orchestration);
    const sent = parse(
      await orchestration.call(LEAD, "worker_send", {
        worker: "worker-1",
        text: "Read docs/brief.md",
        title: "Brief 1",
      }),
    );
    expect(sent).toMatchObject({ accepted: true, operation: "send" });
    orchestration.registry.taskStarted(session, sent.requestId);
    expect(calls.at(-1)).toMatchObject({
      kind: "control",
      operation: "send",
      sessionId: session,
      requestId: sent.requestId,
      deviceId: DEVICE,
      runtimeBootId: "boot",
      expectedRevision: 3,
      experimentalEnabled: true,
      text: "Read docs/brief.md",
    });
    lives.set(session, {
      status: "running",
      revision: 5,
      runtimeBootId: "boot",
      turnId: "turn-1",
      sendEnabled: false,
      stopEnabled: true,
      approvals: [{}],
      questions: [],
    });
    expect(
      parse(
        await orchestration.call(LEAD, "worker_send", {
          worker: "worker-1",
          text: "Also check tests",
        }),
      ),
    ).toMatchObject({ operation: "queue-add" });
    expect(
      parse(
        await orchestration.call(LEAD, "worker_send", {
          worker: "worker-1",
          text: "Now",
          mode: "steer",
        }),
      ),
    ).toMatchObject({ operation: "steer" });
    expect(calls.at(-1)).toMatchObject({
      operation: "steer",
      turnId: "turn-1",
      expectedRevision: 5,
    });
    expect(
      parse(await orchestration.call(LEAD, "worker_stop", { worker: "worker-1" })),
    ).toMatchObject({
      accepted: true,
    });
    expect(calls.at(-1)).toMatchObject({ operation: "stop", turnId: "turn-1" });
    const read = parse(
      await orchestration.call(LEAD, "worker_read", { worker: "worker-1", limit: 2 }),
    );
    expect(read).toMatchObject({
      worker: "worker-1",
      status: "running",
      title: "Brief 1",
      waitingForUser: [{ kind: "approval", approval: "other", youMayDecide: false }],
    });
    expect(read.replies.map((reply: { text: string }) => reply.text.slice(0, 12))).toEqual([
      "first answer",
      "xxxxxxxxxxxx",
    ]);
    expect(read.replies[1].text).toContain("[truncated: 5000 characters]");
    const listed = parse(await orchestration.call(LEAD, "worker_list", {}));
    expect(listed).toMatchObject({
      paused: false,
      workers: [{ worker: "worker-1", status: "running", title: "Brief 1" }],
    });
    for (const key of ["workspaces", "models", "policies", "deepseekHarness"]) {
      expect(listed).not.toHaveProperty(key);
    }
    expect(
      orchestration.status(LEAD)!.records.map((record) => `${record.kind}:${record.outcome}`),
    ).toEqual([
      "open:accepted",
      "send:accepted",
      "send:accepted",
      "send:accepted",
      "stop:accepted",
    ]);
  });

  it("exposes the Worker host queue pause and refuses queued work until it resumes", async () => {
    const { lanes, calls, lives } = host({ managed: async () => true });
    const orchestration = service(lanes);
    orchestration.designate(OWNER);
    const session = await assignWorker(orchestration, "claude-other");
    const send = async (title: string, mode?: "steer") =>
      parse(
        await orchestration.call(LEAD, "worker_send", {
          worker: "worker-1",
          text: title,
          title,
          mode,
        }),
      );
    const workerQueue = { paused: true, reason: "user", requiresResume: true, canQueue: false };
    const idle = {
      status: "idle",
      executionMode: "claude-managed",
      revision: 3,
      runtimeBootId: "boot",
      sendEnabled: true,
      schedule: { paused: false, reason: null },
    };
    lives.set(session, idle);
    const sent = await send("Current task");
    expect(sent).toMatchObject({ accepted: true, operation: "send" });
    orchestration.registry.taskStarted(session, sent.requestId);
    const running = {
      ...idle,
      status: "running",
      turnId: sent.requestId,
      revision: 4,
      sendEnabled: false,
      queueEnabled: true,
      queueAppendScope: "a".repeat(64),
      workerQueue,
    };
    lives.set(session, running);

    const snapshot = (name: "worker_list" | "worker_read") =>
      orchestration
        .call(LEAD, name, name === "worker_read" ? { worker: "worker-1" } : {})
        .then(parse);
    expect(await snapshot("worker_list")).toMatchObject({
      paused: false,
      workers: [
        { title: "Current task", queue: { paused: true, reason: "user", requiresResume: true } },
      ],
    });
    expect(await snapshot("worker_read")).toMatchObject({
      queue: { paused: true, reason: "user", requiresResume: true },
    });
    const controls = () => calls.filter((call) => call.kind === "control");
    const before = controls();
    expect(await send("Refused follow-up")).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-queue-paused",
    });
    expect(controls()).toEqual(before);
    expect(await snapshot("worker_read")).toMatchObject({ title: "Current task" });
    lives.set(session, {
      ...running,
      workerQueue: { paused: true, reason: "system", requiresResume: false, canQueue: false },
    });
    expect(await send("Wait for previous receipt")).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-queue-paused",
    });
    expect(controls()).toEqual(before);
    expect(await snapshot("worker_read")).toMatchObject({
      queue: { reason: "system", requiresResume: false, canQueue: false },
    });
    expect(await send("Join this turn", "steer")).toMatchObject({
      accepted: true,
      operation: "steer",
    });
    lives.set(session, {
      ...running,
      revision: 5,
      workerQueue: undefined,
    });
    expect((await snapshot("worker_list")).workers[0]).not.toHaveProperty("queue");
    expect(await send("Queue after resume")).toMatchObject({
      accepted: true,
      operation: "queue-add",
    });
    expect(controls().at(-1)).toMatchObject({ expectedQueueAppendScope: running.queueAppendScope });
  });

  it("keeps the current task title until the exact queued Claude request starts", async () => {
    const root = directory();
    const hostState = new ClaudeHostStateStore(root, "boot");
    const scheduled = new Map<string, string>();
    const { lanes, lives } = host({
      managed: async () => true,
      control: async (request) => {
        if (request.operation === "queue-add") {
          const taskId = randomUUID();
          scheduled.set(String(request.requestId), taskId);
          hostState.update(String(request.sessionId), (state) => {
            state.work.push({
              id: randomUUID(),
              requestId: taskId,
              originRequestId: String(request.requestId),
              deviceId: DEVICE,
              originDeviceId: DEVICE,
              kind: "queue",
              status: "pending",
              input: request.text,
              requiresAttachments: false,
              createdAt: new Date().toISOString(),
              report: null,
              usage: null,
            });
          });
        }
        return { accepted: true, controlOutcome: "accepted" };
      },
    });
    const orchestration = service(lanes, root);
    orchestration.designate(OWNER);
    const session = await assignWorker(orchestration, "claude-other");
    const send = async (title: string) =>
      parse(
        await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: title, title }),
      );
    const notify = (id: string, requestId: string) =>
      orchestration.registry.taskStarted(id, requestId);
    const first = await send("Current task");
    expect(first).toMatchObject({ accepted: true, operation: "send" });
    hostState.observeTaskStart(session, first.requestId, notify);
    lives.set(session, {
      status: "running",
      turnId: first.requestId,
      queueEnabled: true,
      revision: 5,
      runtimeBootId: "boot",
    });
    const removed = await send("Removed task");
    const next = await send("Next task");
    expect(removed).toMatchObject({ accepted: true, operation: "queue-add" });
    expect(next).toMatchObject({ accepted: true, operation: "queue-add" });
    hostState.update(session, (state) => {
      state.work = state.work.filter((entry) => entry.originRequestId !== removed.requestId);
    });
    hostState.observeTaskStart(session, scheduled.get(removed.requestId)!, notify);
    hostState.observeTaskStart(session, randomUUID(), notify);
    const read = async () => parse(await orchestration.call(LEAD, "worker_list", {})).workers[0];
    expect(await read()).toMatchObject({ title: "Current task" });

    const resumed = new LeadRegistry(root, "boot-2");
    hostState.observeTaskStart(session, scheduled.get(next.requestId)!, (id, requestId) =>
      resumed.taskStarted(id, requestId),
    );
    expect(await read()).toMatchObject({ title: "Next task" });
  });

  it("does not dispatch a send after the person removes its worker during the live read", async () => {
    const reading = Promise.withResolvers<void>();
    const live = Promise.withResolvers<Record<string, unknown>>();
    const { lanes, calls } = host({
      live: () => {
        reading.resolve();
        return live.promise;
      },
    });
    const orchestration = service(lanes);
    const session = await assignWorker(orchestration);
    const pending = orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "Go" });
    await reading.promise;
    orchestration.removeWorker(LEAD, session);
    live.resolve({ sessionId: session, status: "idle", sendEnabled: true });
    expect(parse(await pending)).toEqual({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "worker-not-assigned",
    });
    expect(calls).toEqual([]);
  });

  it.each(["release", "delete", "remove"] as const)(
    "%s withdraws only the old Lead's pending tasks and keeps the running turn and personal queue",
    async (operation) => {
      const root = directory();
      const invalidated = vi.fn();
      const secondLead = "claude-other";
      const { lanes, calls, lives } = host({ workerQueueChanged: invalidated });
      const isLead = (id: string) => id === LEAD || id === secondLead;
      const before = service(lanes, root, "before", undefined, isLead);
      before.designate(OWNER);
      const sessionId = await assignWorker(before);
      const lane = before.status(LEAD)!.lanes[0]!;
      const state = new ClaudeHostStateStore(root, "before");
      const queue = (
        source: "worker-send" | "host-forwarded" | "person",
        dispatchedAt?: number,
      ) => {
        const requestId = randomUUID();
        const item = {
          id: randomUUID(),
          requestId: randomUUID(),
          originRequestId: requestId,
          originDeviceId: DEVICE,
          deviceId: DEVICE,
          kind: "queue" as const,
          status: dispatchedAt === undefined ? ("pending" as const) : ("dispatched" as const),
          input: requestId,
          requiresAttachments: false,
          createdAt: new Date().toISOString(),
          report: null,
          usage: null,
          ...(dispatchedAt !== undefined && { dispatchedAt }),
        };
        if (source !== "person")
          before.registry.rememberWorkerTask(LEAD, lane.id, requestId, "Example task", source);
        state.command(
          sessionId,
          { operation: "queue-add", requestId, deviceId: DEVICE },
          "w1",
          (saved) => {
            saved.work.push(item);
            return {
              completed: false,
              queuedSubmission: { id: item.id, requestId: item.requestId },
            };
          },
        );
        return item;
      };
      const queued = queue("worker-send");
      const review = queue("host-forwarded");
      const personal = queue("person");
      const running = queue("worker-send", Date.now());
      before.workerTaskStarted(sessionId, running.originRequestId, "old-running");
      const lateRequest = randomUUID();
      before.registry.rememberWorkerTask(
        LEAD,
        lane.id,
        lateRequest,
        "First event delayed",
        "host-forwarded",
      );
      lives.set(sessionId, { status: "running", turnId: "old-running", stopEnabled: true });

      if (operation === "release") expect(await before.release(LEAD)).toBe(true);
      else if (operation === "delete") await before.sessionGone(LEAD);
      else before.removeWorker(LEAD, sessionId);
      if (operation === "remove") expect(before.status(LEAD)?.lanes).toEqual([]);
      else expect(before.status(LEAD)).toBeNull();
      expect(invalidated).toHaveBeenCalledExactlyOnceWith(sessionId);
      expect(calls).toEqual([]);
      expect(lives.get(sessionId)).toMatchObject({ status: "running", turnId: "old-running" });
      const items = new Map(state.peek(sessionId)!.work.map((item) => [item.id, item]));
      for (const item of [queued, review]) {
        expect(items.get(item.id)).toMatchObject({ status: "cancelled", input: "" });
        expect(
          readControlReceipt(root, { requestId: item.originRequestId, deviceId: DEVICE }),
        ).toMatchObject({
          status: "not-dispatched",
          ack: { reason: codes.workerRemoved },
        });
      }
      expect(items.get(personal.id)).toEqual(personal);
      expect(items.get(running.id)).toEqual(running);
      await before.close();

      const delivered: Array<{ sessionId: string; text: string }> = [];
      const after = service(
        lanes,
        root,
        "after",
        (sessionId, _device, text) => {
          delivered.push({ sessionId, text });
          return false;
        },
        isLead,
      );
      after.designate({ ...OWNER, sessionId: secondLead });
      await after.assignWorkers({ ...OWNER, sessionId: secondLead, workers: [sessionId] });
      after.workerTaskStarted(sessionId, lateRequest, "old-late-start");
      await after.laneTurnEnded(
        sessionId,
        "old-running",
        "completed",
        null,
        undefined,
        "old result",
      );
      await after.laneTurnEnded(
        sessionId,
        "old-late-start",
        "completed",
        null,
        undefined,
        "old review result",
      );
      await after.laneTurnEnded(
        sessionId,
        "history-alias",
        "completed",
        null,
        "old-running",
        "same result through history",
      );
      expect(delivered).toEqual([]);

      const afterAssignment = randomUUID();
      const worker = after.status(secondLead)!.lanes[0]!;
      after.registry.rememberWorkerTask(secondLead, worker.id, afterAssignment, "New task");
      after.workerTaskStarted(sessionId, afterAssignment, "new-turn");
      await after.laneTurnEnded(sessionId, "new-turn", "completed", null, undefined, "new result");
      expect(delivered).toEqual([
        { sessionId: secondLead, text: expect.stringContaining("new result") },
      ]);
    },
  );

  it.each([
    "history ID",
    "empty history ID",
    "native message",
    "alias",
    "receipt turn",
    "request ID",
  ] as const)("discards a backfilled released turn identified only by its %s", async (identity) => {
    const root = directory();
    const nextLead = "claude-other";
    const requestId = randomUUID();
    const oldTurn = "previous-turn";
    const key = "previous-turn-evidence";
    const historyOnly = identity === "history ID" || identity === "empty history ID";
    const now = Date.now();
    const ends = [
      {
        turnId:
          identity === "request ID"
            ? requestId
            : historyOnly || identity === "native message"
              ? "other-runtime-turn"
              : key,
        ...(historyOnly && { historyTurnId: oldTurn }),
        ...(identity === "native message" && { taskTurnId: key }),
        outcome: "completed",
        startedAt: new Date(now + 1_000).toISOString(),
        endedAt: new Date(now + 2_000).toISOString(),
        replyText: identity === "empty history ID" ? null : "Late result from the released lead",
      },
      {
        turnId: "personal-history-result",
        outcome: "completed",
        startedAt: new Date(now + 3_000).toISOString(),
        endedAt: new Date(now + 4_000).toISOString(),
        replyText: "The person's new result",
      },
    ];
    const { lanes } = host({ endedTurns: async () => ends });
    const sent: unknown[] = [];
    const subject = service(
      lanes,
      root,
      "history",
      (sessionId, _device, text) => {
        sent.push({ sessionId, text });
        return false;
      },
      (id) => id === LEAD || id === nextLead,
    );
    subject.designate(OWNER);
    const sessionId = await assignWorker(subject);
    const lane = subject.status(LEAD)!.lanes[0]!;
    subject.registry.rememberWorkerTask(LEAD, lane.id, requestId, "Delegated before release");
    if (historyOnly || identity === "alias")
      subject.workerTaskStarted(sessionId, requestId, oldTurn);
    if (identity === "alias")
      subject.registry.updateReports(LEAD, (_lead, keys) => keys.turnKeys(lane, oldTurn, [key]));
    if (identity === "native message" || identity === "receipt turn") {
      claimManagedCommand(root, requestId, sessionId, "fingerprint", DEVICE, {
        operation: "send",
        executionMode: "claude-follower",
        ...(identity === "native message" && { nativeMessageId: key }),
      });
      dispatchManagedCommand(root, requestId);
      finishManagedCommand(root, requestId, {
        accepted: true,
        controlOutcome: "accepted",
        ...(identity === "receipt turn" && { turnId: key }),
      });
    }
    await subject.release(LEAD);
    subject.designate({ ...OWNER, sessionId: nextLead });
    await subject.assignWorkers({ ...OWNER, sessionId: nextLead, workers: [sessionId] });
    await subject.catchUp(now + 60_000);
    expect(sent).toEqual([
      { sessionId: nextLead, text: expect.stringContaining("The person's new result") },
    ]);
    const lead = subject.status(nextLead)!;
    expect(subject.registry.reportedKeys(lead, lead.lanes[0]!, [ends[0]!.turnId]).size).toBe(0);
  });

  function releasedRequestIds(root: string, sessionId: string) {
    const db = openManagedLedger(root)!;
    try {
      return db
        .prepare(`SELECT request_id FROM orchestration_released_worker_tasks
        WHERE session_id=? ORDER BY request_id`)
        .all(sessionId)
        .map((row) => row.request_id);
    } finally {
      db.close();
    }
  }

  it("keeps released identities only while a late result can still arrive", async () => {
    const root = directory();
    const { lanes } = host();
    const subject = service(lanes, root);
    const worker = await assignWorker(subject);
    const lane = subject.status(LEAD)!.lanes[0]!;
    const remember = (turnId?: string) => {
      const id = randomUUID();
      subject.registry.rememberWorkerTask(LEAD, lane.id, id);
      if (turnId) subject.workerTaskStarted(worker, id, turnId);
      return id;
    };
    const delivered = remember("already-reported");
    remember("canonical");
    remember("reported-by-turn");
    const running = remember("still-running");
    const pending = remember();
    const refused = remember();
    const resolve = (id: string) =>
      finishManagedCommand(root, id, { accepted: false, controlOutcome: "not-dispatched" });
    for (const id of [pending, refused])
      claimManagedCommand(root, id, worker, "fingerprint", DEVICE, { operation: "send" });
    resolve(refused);
    subject.registry.updateReports(LEAD, (_lead, keys) => {
      keys.rememberDurable(lane, workerTaskTerminalKey(delivered));
      keys.turnKeys(lane, "canonical", ["prior-history-alias"]);
      keys.rememberDurable(lane, "prior-history-alias");
      keys.rememberDurable(lane, "reported-by-turn");
    });

    await subject.release(LEAD);
    expect(releasedRequestIds(root, worker)).toEqual([pending, running].sort());
    resolve(pending);
    expect(releasedRequestIds(root, worker)).toEqual([running]);

    await assignWorker(subject);
    const assigned = subject.status(LEAD)!.lanes[0]!;
    const deleting = randomUUID();
    subject.registry.rememberWorkerTask(LEAD, assigned.id, deleting);
    subject.workerTaskStarted(worker, deleting, "deleted-while-assigned");
    const forget = vi.spyOn(subject.registry, "forgetReleasedSession");
    await subject.sessionGone(worker);
    expect(forget).not.toHaveBeenCalled();
    expect(releasedRequestIds(root, worker)).toEqual([]);
    expect(subject.status(LEAD)?.lanes).toEqual([]);
  });

  it.each(["unassigned", "lead"] as const)(
    "clears released task identities when deleting the former Worker as %s",
    async (role) => {
      const root = directory();
      const { lanes } = host();
      const subject = service(lanes, root, "boot", undefined, (id) => id === LEAD || id === WORKER);
      const worker = await assignWorker(subject);
      const lane = subject.status(LEAD)!.lanes[0]!;
      const requestId = randomUUID();
      subject.registry.rememberWorkerTask(LEAD, lane.id, requestId);
      subject.workerTaskStarted(worker, requestId, "old-turn");
      subject.removeWorker(LEAD, worker);
      expect(releasedRequestIds(root, worker)).toEqual([requestId]);
      if (role === "lead") subject.designate({ ...OWNER, sessionId: worker });
      await subject.sessionGone(worker);
      expect(subject.status(worker)).toBeNull();
      expect(releasedRequestIds(root, worker)).toEqual([]);
    },
  );

  it("caps released identities per session and diagnoses trimming of the oldest", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const root = directory();
      const { lanes } = host();
      const subject = service(lanes, root);
      const worker = await assignWorker(subject);
      const originalLane = subject.status(LEAD)!.lanes[0]!;
      const oldId = randomUUID();
      subject.registry.rememberWorkerTask(LEAD, originalLane.id, oldId);
      subject.removeWorker(LEAD, worker);
      vi.setSystemTime(Date.now() + 1_000);
      await assignWorker(subject);
      const lane = subject.status(LEAD)!.lanes[0]!;
      subject.registry.updateReports(LEAD, (_lead, _keys, db) => {
        db.prepare(`WITH RECURSIVE sequence(i) AS (
          SELECT 1 UNION ALL SELECT i+1 FROM sequence WHERE i<200
        ) INSERT INTO orchestration_worker_tasks(lead_id,lane_id,request_id,source)
          SELECT ?, ?, 'new-request-' || i, 'worker-send' FROM sequence`).run(LEAD, lane.id);
      });
      await subject.release(LEAD);
      expect(releasedRequestIds(root, worker)).toHaveLength(200);
      expect(releasedRequestIds(root, worker)).not.toContain(oldId);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "AgentKib trimmed 1 released Worker task identities",
      );
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("withdraws only the removed Lead's still-unsent host tasks, including edits and a live claim", async () => {
    const root = directory();
    const { lanes } = host({ managed: async () => true });
    const orchestration = service(lanes, root);
    orchestration.designate(OWNER);
    const session = await assignWorker(orchestration, "claude-other");
    const lane = orchestration.registry.get(LEAD)!.lanes[0]!;
    const state = new ClaudeHostStateStore(root, "boot");
    const setup = (
      delegated: boolean,
      status: "pending" | "claimed" | "dispatched" | "unknown",
    ) => {
      const requestId = randomUUID();
      const item = {
        id: randomUUID(),
        requestId: randomUUID(),
        originRequestId: requestId,
        deviceId: DEVICE,
        originDeviceId: DEVICE,
        kind: "queue" as const,
        status,
        input: "task to send",
        requiresAttachments: false,
        createdAt: new Date().toISOString(),
        report: null,
        usage: null,
      };
      if (delegated)
        orchestration.registry.rememberWorkerTask(LEAD, lane.id, requestId, "Queued task");
      state.command(
        session,
        { operation: "queue-add", requestId, deviceId: DEVICE },
        "w1",
        (host) => {
          host.work.push({ ...item });
          return { completed: false, queuedSubmission: { id: item.id, requestId: item.requestId } };
        },
      );
      return item;
    };
    const pending = setup(true, "pending");
    const claimed = setup(true, "claimed");
    const dispatched = setup(true, "dispatched");
    const unknown = setup(true, "unknown");
    const dispatchedReceipt = setup(true, "pending");
    const personal = setup(false, "pending");
    const personalEdit = randomUUID();
    state.command(
      session,
      { operation: "queue-update", requestId: personalEdit, deviceId: DEVICE },
      "w1",
      (host) => {
        host.work.find(({ id }) => id === pending.id)!.originRequestId = personalEdit;
        return {
          completed: false,
          queuedSubmission: { id: pending.id, requestId: pending.requestId },
        };
      },
    );
    const sendEvidence = { operation: "send", workspaceId: "w1", executionMode: "claude-managed" };
    claimManagedCommand(root, claimed.requestId, session, "claimed-input", DEVICE, sendEvidence);
    claimManagedCommand(
      root,
      dispatched.requestId,
      session,
      "dispatched-input",
      DEVICE,
      sendEvidence,
    );
    dispatchManagedCommand(root, dispatched.requestId);
    claimManagedCommand(
      root,
      dispatchedReceipt.requestId,
      session,
      "racing-input",
      DEVICE,
      sendEvidence,
    );
    dispatchManagedCommand(root, dispatchedReceipt.requestId);

    const blocker = openManagedLedger(root)!;
    try {
      blocker.exec(`CREATE TRIGGER test_reject_removal BEFORE UPDATE ON orchestration_leads
        BEGIN SELECT RAISE(ABORT, 'failed removal'); END`);
      expect(() => orchestration.removeWorker(LEAD, session)).toThrow("failed removal");
    } finally {
      blocker.exec("DROP TRIGGER test_reject_removal");
      blocker.close();
    }
    const receipt = (requestId: string) =>
      readControlReceipt(root, { requestId, deviceId: DEVICE });
    expect(state.peek(session)!.work.find(({ id }) => id === claimed.id)).toEqual(claimed);
    expect(receipt(claimed.originRequestId)).toMatchObject({ status: "accepted" });

    const snapshot = () => ({
      lead: orchestration.registry.get(LEAD),
      queue: state.peek(session),
      receipts: [pending.originRequestId, claimed.originRequestId, claimed.requestId].map(receipt),
    });
    const beforeRemoval = snapshot();
    // The valid queue sorts before this row, so tracking it requires a transaction rollback.
    const invalidKey = `${serialQueuePrefix}${session}:${"f".repeat(64)}`;
    const db = new DatabaseSync(managedLedgerPath(root));
    try {
      const insert = db.prepare("INSERT OR REPLACE INTO claude_host_states VALUES (?,?)");
      for (const record of ["{", JSON.stringify({ ...beforeRemoval.queue, version: 2 })]) {
        insert.run(invalidKey, record);
        let failure: unknown;
        try {
          orchestration.removeWorker(LEAD, session);
        } catch (error) {
          failure = error;
        }
        expect(projectAgentRpcRefusal(failure, "lead-worker-remove").data).toEqual({
          detail: codes.projectAgentFailed,
          reason: codes.workerStateUnavailable,
        });
        expect(snapshot()).toEqual(beforeRemoval);
        expect(
          db.prepare("SELECT record FROM claude_host_states WHERE session_id=?").get(invalidKey),
        ).toEqual({ record });
      }
      db.prepare("DELETE FROM claude_host_states WHERE session_id=?").run(invalidKey);
    } finally {
      db.close();
    }

    orchestration.removeWorker(LEAD, session);
    const saved = new Map(state.peek(session)!.work.map((work) => [work.id, work]));
    for (const item of [pending, claimed])
      expect(saved.get(item.id)).toMatchObject({ status: "cancelled", input: "" });
    for (const item of [dispatched, unknown, dispatchedReceipt, personal])
      expect(saved.get(item.id)).toEqual(item);
    for (const id of [pending.originRequestId, claimed.originRequestId, claimed.requestId])
      expect(receipt(id)).toMatchObject({
        found: true,
        status: "not-dispatched",
        ack: { accepted: false, controlOutcome: "not-dispatched", reason: "worker-removed" },
      });
    for (const id of [
      personalEdit,
      personal.originRequestId,
      dispatched.originRequestId,
      unknown.originRequestId,
      dispatchedReceipt.originRequestId,
    ])
      expect(receipt(id)).toMatchObject({ status: "accepted" });
    expect(receipt(dispatched.requestId)).toMatchObject({ status: "unknown" });
    expect(() => state.dispatched(session, claimed.id)).toThrow("worker-removed");
    expect(orchestration.registry.get(LEAD)!.lanes).toEqual([]);
    expect(
      orchestration
        .status(LEAD)!
        .records.filter(({ outcome }) => outcome === "not-dispatched")
        .map(({ requestId }) => requestId),
    ).toEqual([pending.originRequestId, claimed.originRequestId]);
  });

  it.each([
    { agent: "devin", edited: false },
    { agent: "antigravity", edited: false },
    { agent: "devin", edited: true },
    { agent: "antigravity", edited: true },
  ] as const)(
    "withdraws a claimed $agent host task (edited=$edited) without blocking the person's next item",
    async ({ agent, edited }) => {
      const root = directory();
      const { lanes } = host({ managed: async () => true });
      const orchestration = service(lanes, root);
      orchestration.designate(OWNER);
      const sessionId = await assignWorker(orchestration, "claude-other");
      orchestration.registry.update(LEAD, (lead) => {
        lead.lanes[0]!.agent = agent;
      });
      const workerRequestId = randomUUID();
      const lane = orchestration.registry.get(LEAD)!.lanes[0]!;
      const dispatchLedger = new WorkerDispatchLedger(orchestration.registry, vi.fn());
      onTestFinished(() => dispatchLedger.close());
      const registerTask = (requestId: string, text: string) => {
        const current = orchestration.registry.get(LEAD)!;
        const currentLane = current.lanes.find(({ id }) => id === lane.id)!;
        const remember = dispatchLedger.registerTask(
          current,
          currentLane,
          { requestId, operation: "queue-add", text },
          undefined,
          text.length,
          undefined,
        );
        expect(remember).toBeDefined();
        remember!();
      };
      registerTask(workerRequestId, "Queued task");
      const fields = {
        sessionId,
        workspaceId: "w1",
        deviceId: DEVICE,
        runtimeBootId: "boot",
        expectedRevision: 3,
      };
      const ready = { ...fields, revision: 3, status: "idle", sendEnabled: true };
      const sending = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const lastAdmissionRead = Promise.withResolvers<void>();
      const finishAdmission = Promise.withResolvers<void>();
      const inputs: unknown[] = [];
      const delegatedText = edited ? "edited delegated task" : "delegated task";
      let holdAdmission = false;
      const queue = new SerialSessionQueue(
        root,
        "boot",
        () => ({ agent, workspaceId: "w1", nativeId: "native" }),
        async () => {
          if (holdAdmission) {
            lastAdmissionRead.resolve();
            await finishAdmission.promise;
          }
          return ready;
        },
        async (request, beforeDispatch) => {
          if (request.text === delegatedText) {
            sending.resolve();
            await resume.promise;
          }
          if (request.text === delegatedText) beforeDispatch();
          return acceptScheduledFixture(
            root,
            request,
            fields.workspaceId,
            { devin: "devin-print", antigravity: "antigravity-acp-managed" }[agent],
            beforeDispatch,
            () => inputs.push(request.text),
          );
        },
      );
      const add = (requestId: string, text: string, delegated = false) =>
        queue.control(
          {
            operation: "queue-add",
            sessionId,
            deviceId: DEVICE,
            runtimeBootId: "boot",
            expectedRevision: 3,
            requestId,
            experimentalEnabled: true,
            text,
          },
          delegated,
        );
      const delegated = await add(workerRequestId, "delegated task", true);
      const personal = await add(randomUUID(), "personal task");
      expect([delegated.accepted, personal.accepted]).toEqual([true, true]);
      if (edited) {
        const { id, requestId } = delegated.queuedSubmission as { id: string; requestId: string };
        expect(
          await queue.control({
            sessionId,
            runtimeBootId: fields.runtimeBootId,
            expectedRevision: fields.expectedRevision,
            operation: "queue-update",
            deviceId: "paired-phone",
            experimentalEnabled: true,
            requestId: randomUUID(),
            queuedSubmissionId: id,
            text: delegatedText,
          }),
        ).toMatchObject({ accepted: true, queuedSubmission: { id, requestId } });
        expect((await queue.scheduleList())[0]?.next).toMatchObject({
          itemId: id,
          requestId,
          deviceId: DEVICE,
        });
      }
      const dispatch = async (ack: Record<string, unknown>) => {
        const { id, requestId } = ack.queuedSubmission as { id: string; requestId: string };
        const request = {
          sessionId,
          deviceId: DEVICE,
          runtimeBootId: "boot",
          expectedRevision: 3,
          itemId: id,
          requestId,
        };
        const { permitId } = await queue.schedule({ ...request, operation: "schedule-prepare" });
        return queue.schedule({ ...request, permitId, operation: "schedule-dispatch" });
      };
      const pending = dispatch(delegated);
      await sending.promise;
      const lateId = randomUUID();
      registerTask(lateId, "Waiting to admit");
      holdAdmission = true;
      const late = add(lateId, "late delegated task", true);
      await lastAdmissionRead.promise;

      orchestration.removeWorker(LEAD, sessionId);
      resume.resolve();
      holdAdmission = false;
      finishAdmission.resolve();
      expect(await pending).toMatchObject({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "worker-removed",
      });
      expect(await late).toMatchObject({ accepted: false, controlOutcome: "not-dispatched" });
      expect(
        readControlReceipt(root, { requestId: workerRequestId, deviceId: DEVICE }),
      ).toMatchObject({
        status: "not-dispatched",
        ack: { reason: "worker-removed" },
      });
      expect(await dispatch(personal)).toMatchObject({ accepted: true });
      expect(inputs).toEqual(["personal task"]);
    },
  );

  it("reports a refused or unknown send without retrying it", async () => {
    let answer: unknown = {
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "codex-owner-busy",
    };
    const { lanes, calls } = host({
      control: async (value) => {
        calls.push({ kind: "control", ...value });
        return answer;
      },
    });
    const orchestration = service(lanes);
    orchestration.designate({ sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1" });
    await assignWorker(orchestration);
    const refused = await orchestration.call(LEAD, "worker_send", {
      worker: "worker-1",
      text: "go",
    });
    expect(refused.isError).toBe(true);
    expect(parse(refused)).toMatchObject({ accepted: false, reason: "codex-owner-busy" });
    answer = { accepted: false, controlOutcome: "unknown" };
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "go" })),
    ).toMatchObject({
      accepted: false,
      outcome: "unknown",
    });
    expect(calls.filter((call) => call.kind === "control")).toHaveLength(2);
  });

  it("persists an unknown worker_send and keeps a late receipt from settling it", async () => {
    const root = directory();
    const requestIds: string[] = [];
    const { lanes } = host({
      control: async (request) => {
        const requestId = String(request.requestId);
        requestIds.push(requestId);
        claimManagedCommand(root, requestId, WORKER, "worker-input", DEVICE, {
          operation: "send",
          executionMode: "codex-managed",
          workspaceId: "w1",
          runtimeBootId: "boot",
        });
        return {
          accepted: false,
          controlOutcome: "unknown",
          reason: "control-outcome-unconfirmed",
        };
      },
    });
    const orchestration = service(lanes, root);
    orchestration.designate({ sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1" });
    await assignWorker(orchestration);

    const first = parse(
      await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "first" }),
    );
    expect(first).toMatchObject({
      accepted: false,
      controlOutcome: "unknown",
      unknownSince: expect.any(Number),
    });
    const workerSendEvent = {
      id: `worker-send:${first.requestId}`,
      kind: "tool-summary",
      tool_name: "worker_send",
      tool_status: "completed",
      tool: {
        mcp: { server: "agentkib_workers", tool: "worker_send" },
        content: [
          {
            type: "text",
            label: "output",
            text: JSON.stringify({ ...first, operation: "send" }),
          },
        ],
      },
    };
    expect(
      snapshotHistoryFromPage({ events: [workerSendEvent], next_cursor: null }, root, LEAD)
        .items[0],
    ).toMatchObject({
      worker_dispatch: {
        dispatchId: first.requestId,
        requestId: first.requestId,
        status: "unknown",
        preservationState: "unknown-unproven",
        unknownSince: expect.any(Number),
      },
    });
    const db = openManagedLedger(root)!;
    try {
      const row = db
        .prepare("SELECT result FROM managed_commands WHERE request_id=?")
        .get(first.requestId) as { result: string };
      const preserved = JSON.parse(row.result) as Record<string, unknown>;
      expect(preserved).toMatchObject({
        controlOutcome: "unknown",
        workerUnknownPreserved: true,
        unknownSince: expect.any(Number),
        workerUnknownScope: {
          leadId: LEAD,
          laneId: expect.any(String),
          workerId: WORKER,
          workspaceId: "w1",
          deviceId: DEVICE,
          runtimeBootId: "boot",
        },
      });
      const dispatch = db
        .prepare(
          "SELECT lead_id,lane_id,worker_id,workspace_id,device_id FROM worker_dispatches WHERE request_id=?",
        )
        .get(first.requestId);
      expect(dispatch).toMatchObject({
        lead_id: LEAD,
        lane_id: (preserved.workerUnknownScope as Record<string, unknown>).laneId,
        worker_id: WORKER,
        workspace_id: "w1",
        device_id: DEVICE,
      });

      finishManagedCommand(root, first.requestId, {
        accepted: true,
        controlOutcome: "accepted",
        runtimeBootId: "boot",
      });
      const stillUnknown = parse(
        await orchestration.call(LEAD, "worker_read", {
          worker: "worker-1",
          requestId: first.requestId,
        }),
      );
      expect(stillUnknown).toMatchObject({
        receipt: { requestId: first.requestId, controlOutcome: "unknown" },
      });
    } finally {
      db.close();
    }

    const second = parse(
      await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "second" }),
    );
    expect(second.controlOutcome).toBe("unknown");
    expect(second.requestId).not.toBe(first.requestId);
    expect(requestIds).toEqual([first.requestId, second.requestId]);

    orchestration.close();
    service(lanes, root, "boot-2");
    const restartedDb = openManagedLedger(root)!;
    try {
      const restarted = restartedDb
        .prepare("SELECT result FROM managed_commands WHERE request_id=?")
        .get(second.requestId) as { result: string };
      expect(JSON.parse(restarted.result)).toMatchObject({
        controlOutcome: "unknown",
        preservationState: "unknown-unproven",
        observationSequence: expect.any(Number),
      });
    } finally {
      restartedDb.close();
    }
  });

  it("does not preserve an unknown worker_send after its durable lane changes", async () => {
    const root = directory();
    const { lanes } = host({
      control: async (request) => {
        const requestId = String(request.requestId);
        claimManagedCommand(root, requestId, WORKER, "worker-input", DEVICE, {
          operation: "send",
          executionMode: "codex-managed",
          workspaceId: "w1",
          runtimeBootId: "boot",
        });
        const database = openManagedLedger(root)!;
        try {
          database
            .prepare("UPDATE worker_dispatches SET lane_id=? WHERE request_id=?")
            .run("reassigned-lane", requestId);
        } finally {
          database.close();
        }
        return { accepted: false, controlOutcome: "unknown" };
      },
    });
    const orchestration = service(lanes, root);
    orchestration.designate({ sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1" });
    await assignWorker(orchestration);

    const result = parse(
      await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "wrong lane" }),
    );
    expect(result).toMatchObject({ accepted: false, controlOutcome: "unknown" });
    const database = openManagedLedger(root)!;
    try {
      const row = database
        .prepare(
          "SELECT result,preservation_state,settlement_state FROM managed_commands WHERE request_id=?",
        )
        .get(result.requestId) as Record<string, unknown>;
      expect(row.preservation_state).toBe("not-applicable");
      expect(row.settlement_state).toBe("pending");
      expect(row.result).toBeNull();
    } finally {
      database.close();
    }
  });

  it("keeps a reconciled receipt unknown when its identity tuple is incomplete", async () => {
    const root = directory();
    const { lanes } = host({
      control: async (request) => {
        claimManagedCommand(root, String(request.requestId), WORKER, "worker-input", DEVICE, {
          operation: "send",
          executionMode: "codex-managed",
          workspaceId: "w1",
          runtimeBootId: "boot",
        });
        return { accepted: false, controlOutcome: "unknown" };
      },
    });
    const orchestration = service(lanes, root);
    orchestration.designate({ sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1" });
    await assignWorker(orchestration);
    const sent = parse(
      await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "identity" }),
    );
    finishManagedCommand(root, sent.requestId, {
      accepted: true,
      controlOutcome: "accepted",
      reconciled: true,
      runtimeBootId: "boot",
    });
    expect(
      parse(
        await orchestration.call(LEAD, "worker_read", {
          worker: "worker-1",
          requestId: sent.requestId,
        }),
      ),
    ).toMatchObject({ receipt: { requestId: sent.requestId, controlOutcome: "unknown" } });
  });

  it("retains unknown dispatch debt beyond the settled-card history limit", async () => {
    const root = directory();
    const control = vi.fn(async (request: Record<string, unknown>) => {
      claimManagedCommand(root, String(request.requestId), WORKER, "worker-input", DEVICE, {
        operation: "send",
        executionMode: "codex-managed",
        workspaceId: "w1",
        runtimeBootId: "boot",
      });
      return { accepted: false, controlOutcome: "unknown" };
    });
    const { lanes } = host({ control });
    const orchestration = service(lanes, root);
    orchestration.designate({ sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1" });
    await assignWorker(orchestration);
    const first = parse(
      await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "unknown-0" }),
    );
    const database = openManagedLedger(root)!;
    try {
      const seed = database.prepare(
        `INSERT INTO worker_dispatches(request_id, lead_id, worker_id, workspace_id, device_id,
          operation, source, label, body_start, body_fingerprint, status)
         VALUES (?, ?, ?, 'w1', ?, 'send', 'worker-send', 'worker-1', 0, 'fixture', 'sent')`,
      );
      beginManagedLedgerWrite(database);
      for (let index = 0; index < 2_000; index++)
        seed.run(`healthy-${index}`, LEAD, WORKER, DEVICE);
      database.exec("COMMIT");
    } finally {
      database.close();
    }
    const second = parse(
      await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "unknown-1" }),
    );
    const check = openManagedLedger(root)!;
    try {
      expect(
        check.prepare("SELECT 1 FROM worker_dispatches WHERE request_id=?").get(first.requestId),
      ).toBeDefined();
      expect(
        check.prepare("SELECT 1 FROM worker_dispatches WHERE request_id=?").get(second.requestId),
      ).toBeDefined();
      expect(
        check
          .prepare("SELECT COUNT(*) AS count FROM worker_dispatches WHERE status='unknown'")
          .get().count,
      ).toBe(2);
    } finally {
      check.close();
    }
    expect(control).toHaveBeenCalledTimes(2);
  });

  it("stops acting while paused, also when the device that set it up loses its authorization", async () => {
    const { lanes, calls } = host();
    const orchestration = service(lanes);
    await assignWorker(orchestration);
    orchestration.resume(LEAD, "phone-1", ["w1"]);
    orchestration.invalidateDevice("phone-1");
    expect(orchestration.status(LEAD)).toMatchObject({
      paused: true,
      reason: "authorization-changed",
    });
    for (const [name, input] of [
      ["worker_send", { worker: "worker-1", text: "go" }],
      ["worker_stop", { worker: "worker-1" }],
    ] as const)
      expect(parse(await orchestration.call(LEAD, name, input))).toMatchObject({
        accepted: false,
        reason: "delegation-paused",
      });
    // Keep the reason visible so the lead can tell the user what happened.
    expect(parse(await orchestration.call(LEAD, "worker_list", {}))).toEqual({
      paused: true,
      reason: "authorization-changed",
      workers: [],
    });
    const before = calls.length;
    expect(orchestration.resume(LEAD, DEVICE)).toMatchObject({
      paused: false,
      deviceId: DEVICE,
      autoTurns: 0,
    });
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "go" })),
    ).toMatchObject({ accepted: true });
    expect(calls.slice(before).at(-1)).toMatchObject({ deviceId: DEVICE });
  });

  function workerReadFenceFixture() {
    const root = directory();
    const worker = "agy-read-fence-fixture";
    const providerBootId = "read-fence-provider-boot";
    const identity = { sessionId: worker, workspaceId: "w1", runtimeBootId: providerBootId };
    const observation = vi.fn(() => ({
      ...identity,
      live: { ...identity, status: "idle", revision: 2, sendEnabled: true },
      replies: [{ kind: "agent-message", content: "Scoped previous reply", turn_id: "t1" }],
      historyComplete: true,
    }));
    const index = { agent: "antigravity", workspaceId: "w1", title: null };
    const native = vi.fn(async () => ({
      ...identity,
      status: "idle",
      revision: 2,
      sendEnabled: true,
    }));
    const control = vi.fn(async () => ({ accepted: false, controlOutcome: "unknown" }));
    const { lanes } = host({
      antigravityAcpEnabled: true,
      acpWorkerRuntimeBootId: () => providerBootId,
      workerReads: { antigravity: observation },
      session: (id) =>
        id === worker ? index : { agent: "claude-code", workspaceId: "w1", title: null },
      managed: async () => true,
      live: native,
      events: vi.fn(async () => []),
      control,
    });
    const orchestration = service(lanes, root);
    return { root, worker, index, lanes, orchestration, observation, native, control };
  }

  it.each(["removed", "empty-list", "unknown", "removed-receipt"] as const)(
    "keeps scoped Worker reads read-only when the requested assignment is %s",
    async (kind) => {
      const { root, worker, orchestration, observation, native } = workerReadFenceFixture();
      await assignWorker(orchestration, worker);
      const requestId =
        kind === "removed-receipt"
          ? parse(
              await orchestration.call(LEAD, "worker_send", {
                worker: "worker-1",
                text: "Once",
              }),
            ).requestId
          : undefined;
      if (kind !== "unknown") await orchestration.removeWorker(LEAD, worker);
      if (kind === "removed-receipt") expect(requestId).toEqual(expect.any(String));
      native.mockClear();
      const db = openManagedLedger(root)!;
      try {
        if (kind === "empty-list")
          seedLeadFixture(orchestration.registry, LEAD, (lead) => {
            lead.bootId = "older-boot";
            lead.paused = true;
            lead.reason = "restart-confirmation-required";
          });
        const record = () =>
          db.prepare("SELECT record FROM orchestration_leads WHERE session_id=?").get(LEAD);
        const before = record();
        db.exec(`CREATE TRIGGER reject_read_write BEFORE UPDATE ON orchestration_leads
          BEGIN SELECT RAISE(ABORT, 'scoped Worker read tried to write'); END`);
        const response =
          kind === "empty-list"
            ? await orchestration.call(LEAD, "worker_list", {})
            : await orchestration.call(LEAD, "worker_read", {
                worker: kind === "unknown" ? "worker-99" : "worker-1",
                ...(requestId && { requestId }),
              });
        expect(parse(response)).toMatchObject(
          kind === "empty-list"
            ? { paused: true, reason: "restart-confirmation-required", workers: [] }
            : { reason: "worker-not-assigned" },
        );
        expect(record()).toEqual(before);
        expect(observation).not.toHaveBeenCalled();
        expect(native).not.toHaveBeenCalled();
      } finally {
        db.close();
      }
    },
  );

  it.each([
    "removed",
    "moved-workspace",
    "changed-provider",
    "disabled-provider",
    "receipt",
  ] as const)(
    "discards a scoped Worker observation when its identity changed before publication (%s)",
    async (kind) => {
      const { worker, index, lanes, orchestration } = workerReadFenceFixture();
      await assignWorker(orchestration, worker);
      const requestId =
        kind === "receipt"
          ? parse(
              await orchestration.call(LEAD, "worker_send", {
                worker: "worker-1",
                text: "Once",
              }),
            ).requestId
          : undefined;
      if (kind === "receipt") expect(requestId).toEqual(expect.any(String));

      const pending = orchestration.call(LEAD, "worker_read", {
        worker: "worker-1",
        ...(requestId && { requestId }),
      });
      let removed: Promise<unknown> | undefined;
      if (kind === "removed" || kind === "receipt")
        removed = orchestration.removeWorker(LEAD, worker);
      if (kind === "moved-workspace") index.workspaceId = "other-workspace";
      if (kind === "changed-provider") index.agent = "codex";
      if (kind === "disabled-provider") lanes.providerEnabled = (agent) => agent !== index.agent;

      const response = parse(await pending);
      await removed;
      expect(response).toMatchObject({ reason: "worker-not-assigned" });
      expect(response).not.toHaveProperty("replies");
      expect(response).not.toHaveProperty("receipt");
    },
  );

  it.each(["read", "receipt", "list"] as const)(
    "checks scoped %s at the public Promise's delivery boundary",
    async (kind) => {
      const { promiseHooks } = await import("node:v8");
      const beforeDelivery: boolean[] = [];
      const afterDelivery: boolean[] = [];
      for (let steps = 0; steps < 14; steps++) {
        const { worker, orchestration } = workerReadFenceFixture();
        await assignWorker(orchestration, worker);
        const requestId =
          kind === "receipt"
            ? parse(
                await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "Once" }),
              ).requestId
            : undefined;
        if (kind === "receipt") expect(requestId).toEqual(expect.any(String));
        const name = kind === "list" ? "worker_list" : "worker_read";
        const input =
          kind === "list" ? {} : { worker: "worker-1", ...(requestId && { requestId }) };
        let settled = false;
        const pending = orchestration.call(LEAD, name, input);
        const stop = promiseHooks.createHook({
          settled(promise) {
            if (promise === pending) settled = true;
          },
        });
        let deliveredBeforeRemoval: boolean;
        try {
          for (let step = 0; step < steps; step++) await Promise.resolve();
          deliveredBeforeRemoval = settled;
          orchestration.removeWorker(LEAD, worker);
          expect(orchestration.registry.observeLead(LEAD)?.lanes).toEqual([]);
        } finally {
          stop();
        }
        const result = parse(await pending);
        const disclosed = Boolean(
          result.replies?.length || result.receipt || result.workers?.length,
        );
        (deliveredBeforeRemoval ? afterDelivery : beforeDelivery).push(disclosed);
      }
      expect(beforeDelivery).not.toEqual([]);
      expect(afterDelivery).not.toEqual([]);
      expect(beforeDelivery.every((disclosed) => !disclosed)).toBe(true);
      expect(afterDelivery.every((disclosed) => disclosed)).toBe(true);
    },
  );

  it.each(["read", "receipt", "list"] as const)(
    "discards a delivered service %s if the assignment is revoked before MCP handoff",
    async (kind) => {
      const { worker, orchestration } = workerReadFenceFixture();
      await assignWorker(orchestration, worker);
      const requestId =
        kind === "receipt"
          ? parse(
              await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "Once" }),
            ).requestId
          : undefined;
      const endpoint = await openLeadEndpoint({
        serverName: "scoped-read-fixture",
        instructions: "",
        tools: orchestration.tools(),
        async call(name, input, callerWait) {
          const result = await orchestration.call(LEAD, name, input, { callerWait });
          const data = parse(result);
          expect(Boolean(data.replies?.length || data.receipt || data.workers?.length)).toBe(true);
          orchestration.removeWorker(LEAD, worker);
          expect(orchestration.registry.observeLead(LEAD)?.lanes).toEqual([]);
          return result;
        },
      });
      cleanups.push(() => endpoint.close());
      const client = new Client({ name: "scoped-read-fixture", version: "0" });
      cleanups.push(() => client.close());
      await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url)));
      const name = kind === "list" ? "worker_list" : "worker_read";
      const args = kind === "list" ? {} : { worker: "worker-1", ...(requestId && { requestId }) };
      const result = await client.callTool({ name, arguments: args });
      const reply = (result.content as Array<{ text: string }>)[0];
      expect(parse(reply)).toMatchObject(
        kind === "list" ? { workers: [] } : { reason: "worker-not-assigned" },
      );
      expect(parse(reply)).not.toHaveProperty("replies");
      expect(parse(reply)).not.toHaveProperty("receipt");
    },
  );

  it("does not restore an in-flight Worker read when lead authorization changes away and back", async () => {
    const { worker, orchestration } = workerReadFenceFixture();
    await assignWorker(orchestration, worker);
    const reading = orchestration.call(LEAD, "worker_read", { worker: "worker-1" });
    orchestration.registry.update(LEAD, (lead) => {
      lead.deviceId = "different-device";
    });
    orchestration.registry.update(LEAD, (lead) => {
      lead.deviceId = DEVICE;
    });
    expect(parse(await reading)).toMatchObject({ reason: "delegation-paused" });
    expect(
      parse(await orchestration.call(LEAD, "worker_read", { worker: "worker-1" })),
    ).toMatchObject({
      replies: [{ text: "Scoped previous reply" }],
    });
  });

  it("traces the original receipt proof without exposing an ID or changing the ledger", async () => {
    const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
    const { root, worker, orchestration, native, control } = workerReadFenceFixture();
    await assignWorker(orchestration, worker);
    const send = parse(
      await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "Once" }),
    );
    expect(send.controlOutcome).toBe("unknown");
    expect(control).toHaveBeenCalledOnce();
    const { requestId } = send;
    const db = openManagedLedger(root)!;
    try {
      const before = db.prepare("PRAGMA data_version").get();
      const calls = native.mock.calls.length;
      expect(
        parse(await orchestration.call(LEAD, "worker_read", { worker: "worker-1", requestId })),
      ).toMatchObject({ receipt: { requestId, controlOutcome: "unknown" } });
      expect(db.prepare("PRAGMA data_version").get()).toEqual(before);
      expect(native.mock.calls).toHaveLength(calls);
      const records = trace.mock.calls.filter(
        ([event]) => event.kind === "control-delivery" && event.stage === "worker-receipt",
      );
      expect(records).toEqual([
        [
          {
            kind: "control-delivery",
            stage: "worker-receipt",
            evidence: "unverified",
            state: "unknown",
            requestFingerprint: expect.stringMatching(/^[a-f0-9]{16}$/),
          },
        ],
      ]);
      expect(JSON.stringify(records)).not.toContain(requestId);
    } finally {
      db.close();
    }
  });

  it("reads the AGY Worker without writing the project or falling back to native reads", async () => {
    const root = directory();
    const worker = "agy-read-fixture";
    const snapshot = {
      sessionId: worker,
      workspaceId: "w1",
      runtimeBootId: "boot-1",
      status: "outcome-unknown",
      reason: "control-outcome-unconfirmed" as string | null,
      revision: 3,
      sendEnabled: false,
    };
    const identity = { sessionId: worker, workspaceId: "w1", runtimeBootId: "boot-1" };
    const observe = vi.fn(() => ({
      ...identity,
      live: snapshot,
      replies: [{ kind: "agent-message", content: "Known previous reply", turn_id: "old-turn" }],
      historyComplete: false,
    }));
    const nativeLive = vi.fn(async () => {
      throw new Error("control-outcome-unconfirmed");
    });
    const nativeEvents = vi.fn(async () => [
      { kind: "agent-message", content: "Unverified history" },
    ]);
    const settings = vi.fn(async () => ({}));
    const control = vi.fn(async () => ({ accepted: true }));
    const { lanes } = host({
      antigravityAcpEnabled: true,
      workerReads: { antigravity: observe },
      session: (id) =>
        id === WORKER || id === worker
          ? { agent: "antigravity", workspaceId: "w1", title: null }
          : id === LEAD
            ? { agent: "claude-code", workspaceId: "w1", title: null }
            : null,
      managed: async () => true,
      live: nativeLive,
      events: nativeEvents,
      sessionSettings: settings,
      control,
    });
    const orchestration = service(lanes, root);
    await assignWorker(orchestration, worker);
    const input = { worker: "worker-1" };
    for (let attempt = 0; attempt < 6; attempt++) {
      expect(
        parse(await orchestration.call(LEAD, "worker_send", { ...input, text: "New task" })),
      ).toEqual({
        accepted: false,
        reason: "worker-not-controllable",
        reasonDetail: "control-outcome-unconfirmed",
        controlOutcome: "not-dispatched",
      });
    }
    nativeLive.mockClear();
    const database = openManagedLedger(root)!;
    try {
      database.exec(`CREATE TRIGGER no_project_write BEFORE UPDATE ON orchestration_leads
        BEGIN SELECT RAISE(ABORT, 'read must not write the Project Agent'); END`);
      const prior = database
        .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
        .get(LEAD);
      const read = () => orchestration.call(LEAD, "worker_read", input).then(parse);
      expect(await read()).toMatchObject({
        status: "outcome-unknown",
        reason: "control-outcome-unconfirmed",
        replies: [{ turn: "old-turn", text: "Known previous reply" }],
        repliesReason: "history-source-unavailable",
      });
      expect(parse(await orchestration.call(LEAD, "worker_list", {}))).toMatchObject({
        workers: [{ status: "outcome-unknown", reason: "control-outcome-unconfirmed" }],
      });
      observe.mockReturnValueOnce({
        ...identity,
        sessionId: "other-session-in-slot",
        live: { ...snapshot, sessionId: "other-session-in-slot" },
        replies: [{ kind: "agent-message", content: "Other session reply", turn_id: "foreign" }],
        historyComplete: true,
      });
      expect(await read()).toMatchObject({
        status: "unavailable",
        replies: [],
        repliesReason: "history-source-unavailable",
      });
      observe.mockReturnValueOnce({
        ...identity,
        live: { ...snapshot, status: "idle", reason: null },
        replies: [],
        historyComplete: true,
      });
      const refreshed = await read();
      expect(refreshed).toMatchObject({ status: "idle" });
      expect(refreshed).not.toHaveProperty("reason");
      expect(refreshed).not.toHaveProperty("repliesReason");
      expect(
        database.prepare("SELECT record FROM orchestration_leads WHERE session_id=?").get(LEAD),
      ).toEqual(prior);
    } finally {
      database.exec("DROP TRIGGER no_project_write");
      database.close();
    }
    expect(nativeLive).not.toHaveBeenCalled();
    expect(nativeEvents).not.toHaveBeenCalled();
    expect(settings).not.toHaveBeenCalled();
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { ...input, text: "Still blocked" })),
    ).toMatchObject({
      controlOutcome: "not-dispatched",
      reasonDetail: "control-outcome-unconfirmed",
    });
    expect(control).not.toHaveBeenCalled();
    const observedBeforeRevoke = observe.getMockImplementation()!;
    observe.mockImplementationOnce(() => {
      orchestration.invalidateDevice(DEVICE);
      return observedBeforeRevoke();
    });
    const withheld = await orchestration.call(LEAD, "worker_read", input);
    expect(parse(withheld)).toMatchObject({
      reason: "delegation-paused",
      why: "authorization-changed",
    });
    expect(withheld.text).not.toContain("Known previous reply");
  });

  it("keeps a prepared AGY receipt read-only and checks the recorded operation and boot", async () => {
    const root = directory();
    const worker = "agy-receipt-fixture";
    const data = () => openManagedLedger(root)!;
    let requestId = "";
    const live = async () => ({
      sessionId: worker,
      status: "idle",
      workspaceId: "w1",
      runtimeBootId: "original-boot",
      revision: 3,
      turnId: null,
      sendEnabled: true,
    });
    const workerReceipt = vi.fn();
    const { lanes } = host({
      projectAgentPlatform: "darwin",
      antigravityAcpEnabled: true,
      acpWorkerRuntimeBootId: () => "original-boot",
      session: (id) =>
        id === worker
          ? { agent: "antigravity", workspaceId: "w1", title: null }
          : { agent: "claude-code", workspaceId: "w1", title: null },
      managed: async () => true,
      workerReads: { antigravity: () => undefined },
      workerReceipt,
      live,
      control: async (value) => {
        requestId = String(value.requestId);
        claimManagedCommand(root, requestId, worker, requestId, DEVICE, {
          operation: "send",
          executionMode: "antigravity-acp-managed",
          workspaceId: "w1",
          runtimeBootId: "original-boot",
        });
        return { accepted: false, controlOutcome: "unknown" };
      },
    });
    const orchestration = service(lanes, root);
    await assignWorker(orchestration, worker);
    const input = { worker: "worker-1" };
    expect(
      parse(await orchestration.call(LEAD, "worker_send", { ...input, text: "Once" })),
    ).toMatchObject({ controlOutcome: "unknown" });
    const db = data();
    try {
      const read = async () =>
        parse(await orchestration.call(LEAD, "worker_read", { ...input, requestId }));
      const receipt = (controlOutcome: string) => ({ receipt: { requestId, controlOutcome } });
      db.exec(`CREATE TRIGGER no_receipt_write BEFORE UPDATE ON managed_commands
        BEGIN SELECT RAISE(ABORT, 'read must not settle a command'); END`);
      expect(await read()).toMatchObject(receipt("unknown"));
      expect(
        db.prepare("SELECT phase FROM managed_commands WHERE request_id=?").get(requestId),
      ).toMatchObject({ phase: "prepared" });
      db.exec("DROP TRIGGER no_receipt_write");
      finishManagedCommand(root, requestId, {
        accepted: true,
        controlOutcome: "accepted",
        runtimeBootId: "another-boot",
      });
      expect(await read()).toMatchObject(receipt("unknown"));
      finishManagedCommand(root, requestId, {
        accepted: true,
        runtimeBootId: "original-boot",
      });
      expect(await read()).toMatchObject(receipt("unknown"));
      finishManagedCommand(root, requestId, { accepted: true });
      expect(await read()).toMatchObject(receipt("unknown"));
      db.prepare("UPDATE worker_dispatches SET status='sent' WHERE request_id=?").run(requestId);
      finishManagedCommand(root, requestId, {
        accepted: false,
        controlOutcome: "not-dispatched",
        runtimeBootId: "original-boot",
      });
      expect(await read()).toMatchObject(receipt("unknown"));
      db.prepare("UPDATE worker_dispatches SET status='unknown' WHERE request_id=?").run(requestId);
      expect(await read()).toMatchObject(receipt("unknown"));
      db.prepare("UPDATE managed_commands SET result=? WHERE request_id=?").run(
        "{broken",
        requestId,
      );
      expect(await read()).toMatchObject(receipt("unknown"));
      finishManagedCommand(root, requestId, {
        accepted: true,
        controlOutcome: "accepted",
        runtimeBootId: "original-boot",
      });
      db.prepare(
        "UPDATE managed_commands SET evidence=json_set(evidence,'$.operation','stop') WHERE request_id=?",
      ).run(requestId);
      expect(await read()).toMatchObject(receipt("unknown"));
      expect(workerReceipt).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it.each([false, true])(
    "returns the original AGY refusal after discarding an unstarted task (host receipt: %s)",
    async (hostReceipt) => {
      const root = directory();
      const sessionId = "agy-refused-fixture";
      const runtimeBootId = "fixture-boot";
      const control = vi.fn<LaneHost["control"]>(async (value) => {
        const requestId = String(value.requestId);
        if (hostReceipt) {
          claimManagedCommand(root, requestId, sessionId, "fixture", DEVICE, {
            operation: "send",
            executionMode: "antigravity-acp-managed",
            workspaceId: "w1",
            runtimeBootId,
          });
          finishManagedCommand(root, requestId, {
            accepted: false,
            controlOutcome: "not-dispatched",
            sessionId,
            requestId,
            runtimeBootId,
          });
        }
        return { accepted: false, controlOutcome: "not-dispatched" };
      });
      const workerReceipt = vi.fn();
      const { lanes } = host({
        antigravityAcpEnabled: true,
        managed: async () => true,
        workerReads: { antigravity: () => undefined },
        workerReceipt,
        control,
      });
      const otherSession = lanes.session;
      lanes.session = (id) =>
        id === sessionId
          ? { agent: "antigravity", workspaceId: "w1", title: null }
          : otherSession(id);
      const orchestration = service(lanes, root);
      await assignWorker(orchestration, sessionId);
      const input = { worker: "worker-1" };
      const { requestId } = parse(
        await orchestration.call(LEAD, "worker_send", { ...input, text: "One attempt" }),
      );
      expect(requestId).toEqual(expect.any(String));
      const db = openManagedLedger(root)!;
      try {
        expect(
          db.prepare("SELECT 1 FROM orchestration_worker_tasks WHERE request_id=?").get(requestId),
        ).toBeUndefined();
      } finally {
        db.close();
      }
      expect(
        parse(await orchestration.call(LEAD, "worker_read", { ...input, requestId })),
      ).toMatchObject({ receipt: { requestId, controlOutcome: "not-dispatched" } });
      expect(control).toHaveBeenCalledTimes(1);
      expect(workerReceipt).not.toHaveBeenCalled();
    },
  );

  it("shows a separate human-readable send outcome beside the unchanged MCP reply", async () => {
    const orchestration = service(host().lanes);
    const refusal = {
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "control-outcome-unconfirmed",
    };
    const unknown = { ...refusal, controlOutcome: "unknown", requestId: randomUUID() };
    let reply: Record<string, unknown> = refusal;
    const endpoint = await openLeadEndpoint({
      serverName: "scoped-worker-read-test",
      instructions: "",
      tools: orchestration.tools(),
      call: async () => ({ text: JSON.stringify(reply), isError: true }),
    });
    cleanups.push(() => endpoint.close());
    const client = new Client({ name: "read-only-test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url)));
    cleanups.push(() => client.close());
    const send = () =>
      client.callTool({ name: "worker_send", arguments: { worker: "worker-1", text: "go" } });
    const first = await send();
    expect(parse(first.content[0])).toEqual(refusal);
    expect(first.content[1]?.text).toContain("This request was not sent");
    reply = unknown;
    const second = await send();
    expect(parse(second.content[0])).toEqual(unknown);
    expect(second.content[1]?.text).toContain("This request might have been sent");
    expect(second.content[1]?.text).toContain("original requestId");
  });

  it("stops reading worker data and host resources when authorization changes", async () => {
    const hostResources = vi.fn();
    const sessionSettings = vi.fn();
    const { lanes } = host({ hostResources, sessionSettings });
    const orchestration = service(lanes);
    await assignWorker(orchestration);
    orchestration.registry.update(LEAD, (lead) => {
      lead.lanes[0]!.lastReport = { at: new Date().toISOString(), preview: "fixture report" };
    });
    const live = vi.spyOn(lanes, "live");
    const events = vi.spyOn(lanes, "events");

    orchestration.invalidateDevice(DEVICE);
    for (const name of ["worker_read", "worker_settings"]) {
      const result = await orchestration.call(LEAD, name, { worker: "worker-1" });
      expect(parse(result)).toEqual({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "delegation-paused",
        why: "authorization-changed",
      });
    }
    expect(parse(await orchestration.call(LEAD, "worker_list", {}))).toEqual({
      paused: true,
      reason: "authorization-changed",
      workers: [],
    });
    expect(live).not.toHaveBeenCalled();
    expect(events).not.toHaveBeenCalled();
    expect(sessionSettings).not.toHaveBeenCalled();
    expect(hostResources).not.toHaveBeenCalled();
  });

  it.each([
    ["worker_list", "revoked"],
    ["worker_read", "revoked"],
    ["worker_settings", "revoked"],
    ["worker_read", "replaced"],
  ])("rechecks %s after an in-flight read with authorization %s", async (name, change) => {
    const reading = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const pauseRead = async <T>(result: T) => {
      reading.resolve();
      await finish.promise;
      return result;
    };
    const { lanes } = host();
    const live = lanes.live;
    const events = lanes.events;
    if (name === "worker_list") lanes.live = async (id) => pauseRead(await live(id));
    if (name === "worker_read") lanes.events = async (...args) => pauseRead(await events(...args));
    if (name === "worker_settings") lanes.sessionSettings = () => pauseRead({ available: false });
    const orchestration = service(lanes);
    await assignWorker(orchestration);

    const pending = orchestration.call(LEAD, name, { worker: "worker-1" });
    await Promise.race([
      reading.promise,
      pending.then(() => {
        throw new Error("worker read did not start");
      }),
    ]);
    try {
      if (change === "revoked") orchestration.invalidateDevice(DEVICE);
      else orchestration.resume(LEAD, "another-device", ["w1"]);
    } finally {
      finish.resolve();
    }
    expect(parse(await pending)).toEqual(
      name === "worker_list"
        ? { paused: true, reason: "authorization-changed", workers: [] }
        : {
            accepted: false,
            controlOutcome: "not-dispatched",
            reason: "delegation-paused",
            ...(change === "revoked" ? { why: "authorization-changed" } : {}),
          },
    );
  });

  describe("workers the person manages", () => {
    it("only lets the person remove a Worker and make it eligible for assignment again", async () => {
      const orchestration = service(host().lanes);
      const session = await assignWorker(orchestration);
      expect(await orchestration.assignmentOptions(LEAD, "w1", [session])).toMatchObject({
        candidates: [{ sessionId: session, reason: codes.sessionIsAWorker, assigned: true }],
      });
      const refused = await orchestration.call(LEAD, "worker_close", { worker: "worker-1" });
      expect(refused.isError).toBe(true);
      expect(parse(refused)).toEqual({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "tool-not-offered",
      });
      expect(orchestration.roles().get(session)).toMatchObject({ role: "worker" });

      orchestration.removeWorker(LEAD, session);
      expect(orchestration.roles().get(session)).toBeUndefined();
      expect((await orchestration.overview(LEAD))!.workers).toEqual([]);
      expect(await orchestration.assignmentOptions(LEAD, "w1", [session])).toMatchObject({
        remaining: 10,
        candidates: [{ sessionId: session, reason: null }],
      });
      expect(() => orchestration.removeWorker(LEAD, session)).toThrow("worker-not-assigned");
      expect(orchestration.status(LEAD)!.records.at(-1)).toMatchObject({
        kind: "close",
        outcome: "removed",
      });
    });

    it("lets the person stop a worker's turn in their own name, also while delegation is paused", async () => {
      const { lanes, calls, lives } = host();
      const orchestration = service(lanes);
      const session = await assignWorker(orchestration);
      orchestration.resume(LEAD, "phone-1", ["w1"]);
      expect(await orchestration.stopWorker(LEAD, session, DEVICE)).toEqual({
        accepted: false,
        reason: "worker-not-running",
      });
      expect((await orchestration.overview(LEAD))!.workers).toEqual([
        expect.objectContaining({ stopEnabled: false }),
      ]);
      lives.set(session, {
        status: "running",
        revision: 5,
        runtimeBootId: "boot",
        turnId: "turn-1",
        sendEnabled: false,
        stopEnabled: true,
        approvals: [],
        questions: [],
      });
      expect((await orchestration.overview(LEAD))!.workers).toEqual([
        expect.objectContaining({ stopEnabled: true }),
      ]);
      orchestration.pause(LEAD);
      // A stale lead tool remains rejected while paused; the person can still stop the worker.
      expect(
        parse(await orchestration.call(LEAD, "worker_close", { worker: "worker-1" })),
      ).toMatchObject({ accepted: false, reason: "tool-not-offered" });
      expect(await orchestration.stopWorker(LEAD, session, DEVICE)).toMatchObject({
        accepted: true,
      });
      expect(calls.at(-1)).toMatchObject({
        kind: "control",
        operation: "stop",
        sessionId: session,
        deviceId: DEVICE,
        turnId: "turn-1",
        expectedRevision: 5,
      });
      // The lead hears of it as of any stop the person makes; held while delegation is paused.
      expect(orchestration.status(LEAD)!.pendingReports.join("\n")).toContain(
        "the user stopped its turn directly",
      );
      await expect(orchestration.stopWorker(LEAD, "elsewhere", DEVICE)).rejects.toThrow(
        "worker-not-assigned",
      );
    });

    it("changes the scope in the name of the device that changes it; the next CLI gets changed tools", async () => {
      const { lanes, calls } = host();
      const orchestration = service(lanes);
      orchestration.designate({
        sessionId: LEAD,
        deviceId: "phone-1",
        workspaceId: "w1",
      });
      await assignWorker(orchestration, "codex-branch");
      expect(orchestration.status(LEAD)).toMatchObject({ deviceId: DEVICE });
      expect(orchestration.resume(LEAD, "phone-1", ["w1", "w2"])).toMatchObject({
        deviceId: "phone-1",
      });
      type Config = { mcpServers: Record<string, { url: string }> };
      const before = (await orchestration.leadTools(LEAD)) as Config;
      // A setting still in use is validated before the operation can transfer authority.
      await expect(
        orchestration.update({ sessionId: LEAD, deviceId: DEVICE, scope: { maxAutoTurns: 101 } }),
      ).rejects.toThrow("invalid-lead-turn-limit");
      await expect(
        orchestration.update({ sessionId: "elsewhere", deviceId: DEVICE, scope: {} }),
      ).rejects.toThrow("lead-unavailable");
      expect(orchestration.status(LEAD)).toMatchObject({ deviceId: "phone-1" });
      expect(
        await orchestration.update({
          sessionId: LEAD,
          deviceId: DEVICE,
          scope: { maxAutoTurns: 10 },
        }),
      ).toBe(false);
      expect(await orchestration.leadTools(LEAD)).toEqual(before);
      expect(orchestration.status(LEAD)).toMatchObject({
        deviceId: DEVICE,
        scope: {
          workspaceIds: ["w1", "w2"],
          maxLanes: PROJECT_AGENT_MAX_WORKERS,
          maxAutoTurns: 10,
          approvals: [],
        },
      });
      // Deciding approvals changes its tools. The CLI running now keeps its endpoint until the
      // next one asks for its tools.
      const running = new Client({ name: "running", version: "0" });
      await running.connect(
        new StreamableHTTPClientTransport(new URL(before.mcpServers.agentkib_workers!.url)),
      );
      cleanups.push(() => running.close());
      expect(
        await orchestration.update({
          sessionId: LEAD,
          deviceId: DEVICE,
          scope: {
            approvals: ["command"],
            workspaceIds: ["w1"],
            policies: ["workspace-write-auto-review"],
            maxLanes: 1,
          },
        }),
      ).toBe(true);
      const listed = await running.callTool({ name: "worker_list", arguments: {} });
      expect(JSON.parse(listed.content[0].text)).toMatchObject({ paused: false });
      const next = (await orchestration.leadTools(LEAD)) as Config;
      expect(next.mcpServers.agentkib_workers!.url).not.toBe(
        before.mcpServers.agentkib_workers!.url,
      );
      const client = new Client({ name: "next", version: "0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(next.mcpServers.agentkib_workers!.url)),
      );
      cleanups.push(() => client.close());
      expect(client.getInstructions()).toBe(leadInstructions({ approvals: ["command"] }));
      const names = (await client.listTools()).tools.map((tool: { name: string }) => tool.name);
      expect(names).toContain("worker_approve");
      expect((await orchestration.leadEndpoint(LEAD))?.toolNames).toEqual(names);
      expect(orchestration.status(LEAD)?.scope).toMatchObject({
        workspaceIds: ["w1", "w2"],
        policies: [],
        maxLanes: PROJECT_AGENT_MAX_WORKERS,
        maxAutoTurns: 10,
        approvals: ["command"],
      });
      // The legacy workspace request cannot remove authority for an assigned worker.
      expect(parse(await orchestration.call(LEAD, "worker_list", {})).workers).toEqual([
        expect.objectContaining({ worker: "worker-1", session: "codex-branch" }),
      ]);
      expect(
        parse(await orchestration.call(LEAD, "worker_send", { worker: "worker-1", text: "go" })),
      ).toMatchObject({ accepted: true });
      expect(calls.at(-1)).toMatchObject({ sessionId: "codex-branch", deviceId: DEVICE });
      expect(orchestration.status(LEAD)!.records.map((record) => record.kind)).toContain("update");
    });

    it("lets a deleted session's worker go, and ends a lead whose session is deleted", async () => {
      const { lanes } = host();
      const orchestration = service(lanes);
      orchestration.designate({ sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1" });
      const session = await assignWorker(orchestration);
      await orchestration.sessionGone("unrelated");
      await orchestration.sessionGone(session);
      expect(orchestration.status(LEAD)!.lanes).toEqual([]);
      expect(orchestration.status(LEAD)!.records.at(-1)).toMatchObject({
        kind: "close",
        outcome: "session-deleted",
      });
      await orchestration.sessionGone(LEAD);
      expect(orchestration.status(LEAD)).toBeNull();
    });
  });

  it("serves the tools at a private endpoint to the lead only", async () => {
    const { lanes } = host();
    const orchestration = service(lanes);
    expect(await orchestration.leadTools(LEAD)).toBeNull();
    orchestration.designate({ sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1" });
    const config = (await orchestration.leadTools(LEAD)) as {
      mcpServers: Record<string, { url: string }>;
    };
    expect(await orchestration.leadTools(LEAD)).toEqual(config);
    const url = config.mcpServers.agentkib_workers!.url;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/lead\/[0-9a-f]{64}$/);
    const client = new Client({ name: "probe", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    cleanups.push(() => client.close());
    expect(client.getInstructions()).toBe(LEAD_INSTRUCTIONS);
    expect(LEAD_INSTRUCTIONS.length).toBeLessThan(2000);
    const tools = await client.listTools();
    const names = tools.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain("worker_settings");
    const sendTool = tools.tools.find((tool: { name: string }) => tool.name === "worker_send");
    expect(sendTool?.description).toContain("call worker_read with the same worker and requestId");
    expect(sendTool?.description).toContain("Do not send again while the outcome is unknown");
    const readTool = tools.tools.find((tool: { name: string }) => tool.name === "worker_read");
    expect(readTool?.inputSchema).toMatchObject({
      properties: { requestId: { type: "string", format: "uuid" } },
      required: ["worker"],
    });
    const settingsTool = tools.tools.find(
      (tool: { name: string }) => tool.name === "worker_settings",
    );
    expect(settingsTool?.inputSchema.properties.role).toMatchObject({
      type: ["object", "null"],
      required: ["label", "description"],
    });
    expect(names.filter((name: string) => name !== "worker_settings")).toEqual([
      "worker_review",
      "worker_list",
      "worker_send",
      "worker_read",
      "worker_stop",
      "worker_restart",
      "worker_notice",
      "worker_usertodo",
    ]);
    expect(await orchestration.leadEndpoint(LEAD)).toMatchObject({
      url,
      serverName: "agentkib_workers",
      toolNames: names,
    });
    for (const [name, args] of [
      ["worker_open", { name: "api", workspace: "w1" }],
      ["worker_open", { name: "api", session: WORKER }],
      ["worker_close", { worker: "worker-1" }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(parse(result.content[0])).toEqual({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "tool-not-offered",
      });
    }
    expect(orchestration.status(LEAD)!.lanes).toEqual([]);
    const listed = await client.callTool({ name: "worker_list", arguments: {} });
    expect(JSON.parse(listed.content[0].text)).toMatchObject({ paused: false, workers: [] });
    // Anything but the capability path is refused.
    expect((await fetch(new URL("/lead/other", url), { method: "POST" })).status).toBe(404);
    expect(
      (await fetch(url, { method: "POST", headers: { origin: "http://example.com" }, body: "{}" }))
        .status,
    ).toBe(404);
    await orchestration.release(LEAD);
    expect(await orchestration.leadTools(LEAD)).toBeNull();
    await expect(fetch(url, { method: "POST", body: "{}" })).rejects.toThrow();
  });

  // The host ends a lead's CLI with SIGKILL (idle, stop, cleanup), so its session stays open.
  it("lets a new CLI in after ended ones filled the endpoint; the least recent gives way", async () => {
    const { lanes } = host();
    const orchestration = service(lanes);
    orchestration.designate({ sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1" });
    const config = (await orchestration.leadTools(LEAD)) as {
      mcpServers: Record<string, { url: string }>;
    };
    const url = new URL(config.mcpServers.agentkib_workers!.url);
    const connect = async () => {
      const client = new Client({ name: "probe", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(url));
      cleanups.push(() => client.close());
      return client;
    };
    const ended = [];
    for (let index = 0; index < 4; index++) ended.push(await connect());
    // The second one is still in use; the first has been quiet longest.
    const tools = (await ended[1].listTools()).tools;
    for (let index = 0; index < 2; index++) {
      const next = await connect();
      expect((await next.listTools()).tools).toEqual(tools);
    }
    await expect(ended[0].listTools()).rejects.toThrow();
    await expect(ended[2].listTools()).rejects.toThrow();
    expect((await ended[1].listTools()).tools).toEqual(tools);
  });

  describe("deciding for workers", () => {
    const approval = (requestId: unknown, extra: Record<string, unknown> = {}) => ({
      requestId,
      turnId: "t5",
      method: "item/commandExecution/requestApproval",
      command: "npm install --no-audit",
      cwd: "/work/app",
      changes: null,
      availableDecisions: ["accept", "decline", "cancel"],
      supported: true,
      ...extra,
    });
    const question = {
      requestId: "q1",
      turnId: "t5",
      supported: true,
      questions: [
        { id: "target", question: "Which target?", options: [{ label: "web" }, { label: "ios" }] },
      ],
    };
    async function deciding(scope: Record<string, unknown>) {
      const delivered: string[] = [];
      const { lanes, calls, lives } = host();
      const orchestration = service(lanes, directory(), "boot-1", (_lead, _device, text) => {
        delivered.push(text);
        return false;
      });
      orchestration.designate({ sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1", scope });
      const session = await assignWorker(orchestration);
      const waiting = (approvals: unknown[], questions: unknown[] = []) =>
        lives.set(session, {
          sessionId: session,
          status: questions.length ? "waiting-input" : "awaiting-approval",
          revision: 9,
          runtimeBootId: "boot",
          turnId: "t5",
          sendEnabled: false,
          stopEnabled: true,
          approvals,
          questions,
        });
      return { orchestration, delivered, calls, session, waiting };
    }

    it("suppresses an interaction notification only while its current lead can decide every matching card", async () => {
      const { orchestration, session, waiting } = await deciding({
        approvals: ["command"],
        answers: true,
      });
      const status = (kind: "approval" | "question") =>
        orchestration.workerNotificationStatus(["catalog-alias", session], kind);
      waiting([approval(7)]);
      expect(await status("approval")).toEqual({ worker: true, delegated: true });
      expect(await status("question")).toEqual({ worker: true, delegated: false });

      waiting([approval(7), approval(8, { requiresExtendedApproval: true })]);
      expect(await status("approval")).toEqual({ worker: true, delegated: false });
      waiting([], [question]);
      expect(await status("question")).toEqual({ worker: true, delegated: true });

      const live = await orchestration.lanes.live(session);
      const { promise, resolve } = Promise.withResolvers<typeof live>();
      const read = vi.spyOn(orchestration.lanes, "live").mockReturnValueOnce(promise);
      const pending = status("question");
      expect(read).toHaveBeenCalledOnce();
      orchestration.pause(LEAD);
      resolve(live);
      expect(await pending).toEqual({ worker: true, delegated: false });
      expect(await status("question")).toEqual({ worker: true, delegated: false });
    });

    it.each(["approval", "question"] as const)(
      "notifies an occupied Lead's Worker directly for %s and restores delegation after one delivery",
      async (kind) => {
        let now = Date.now();
        const time = vi.spyOn(Date, "now").mockImplementation(() => now);
        cleanups.push(() => time.mockRestore());
        const { lanes, lives, calls } = host();
        const first = Promise.withResolvers<boolean>();
        const delivered: string[] = [];
        const send = vi
          .fn<OrchestrationService["sendReport"]>((_, __, text) => {
            delivered.push(text);
            // A report merged into an existing turn does not increment automatic turns.
            return true;
          })
          .mockReturnValueOnce(first.promise);
        let subject: OrchestrationService;
        const show = vi.fn(async () => true);
        const desktop = new DesktopSessionNotifier({
          platform: { show, dismiss: vi.fn(async () => {}) },
          enabled: () => true,
          permitted: () => true,
          delivery: () => true,
          workerResults: () => false,
          workerStatus: (ids, notificationKind) =>
            subject.workerNotificationStatus(ids, notificationKind),
          isViewing: () => false,
          silent: () => false,
          locale: () => "zh-CN",
        });
        cleanups.push(() => desktop.stop());
        const changed = vi.fn(() => desktop.refresh());
        subject = new OrchestrationService(
          directory(),
          "occupied-notification",
          lanes,
          (id) => id === LEAD,
          send,
          undefined,
          undefined,
          () => void changed(),
        );
        cleanups.push(
          () => subject.close(),
          () => first.resolve(true),
        );
        subject.designate({ ...OWNER, scope: { approvals: ["command"], answers: true } });
        const id = await assignWorker(subject);
        const waiting = kind === "approval" ? "awaiting-approval" : "waiting-input";
        lives.set(id, {
          sessionId: id,
          status: waiting,
          approvals: kind === "approval" ? [approval(7)] : [],
          questions: kind === "question" ? [question] : [],
          turnId: "t5",
        });
        const status = () => subject.workerNotificationStatus([id], kind);
        const decide = () =>
          subject.call(
            LEAD,
            kind === "approval" ? "worker_approve" : "worker_answer",
            kind === "approval"
              ? { worker: "worker-1", approval: "7", decision: "accept" }
              : { worker: "worker-1", question: "q1", answers: { target: "web" } },
          );
        await desktop.update([
          {
            id,
            title: "Worker",
            workspace_id: "w1",
            agent: "codex",
            availability: "readable",
            updated_at: new Date(now).toISOString(),
            continuation: { status: waiting },
          },
        ]);
        await desktop.observeInteractions(id, { [kind]: ["pending"] });
        expect(await status()).toEqual({ worker: true, delegated: true });
        expect(show).not.toHaveBeenCalled();

        await subject.laneWaiting(id, "t5", waiting);
        await Promise.all(changed.mock.results.map(({ value }) => value));
        expect(send).toHaveBeenCalledOnce();
        expect(show).not.toHaveBeenCalled();
        changed.mockClear();

        first.reject(new LeadReportNotDispatched("session-open-elsewhere"));
        await first.promise.catch(() => undefined);
        expect(changed).toHaveBeenCalledOnce();
        await changed.mock.results[0]?.value;
        expect(await status()).toEqual({ worker: true, delegated: false });
        expect(show).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            sessionId: id,
            body: kind === "approval" ? "等待审批" : "等待回答",
          }),
          expect.any(Function),
        );
        expect(parse(await decide())).toMatchObject({
          accepted: false,
          reason: "delegation-paused",
          controlOutcome: "not-dispatched",
        });
        expect(calls.filter(({ kind }) => kind === "control")).toEqual([]);
        await subject.catchUp();
        expect(send).toHaveBeenCalledOnce();

        changed.mockClear();
        now += 20_000;
        await subject.catchUp();
        await subject.catchUp();
        expect(send).toHaveBeenCalledTimes(2);
        expect(delivered).toEqual([send.mock.calls[0]?.[2]]);
        expect(subject.registry.get(LEAD)?.reportDeliveries).toEqual([]);
        expect(changed).toHaveBeenCalledOnce();
        await changed.mock.results[0]?.value;
        expect(await status()).toEqual({ worker: true, delegated: true });
        expect(parse(await decide())).toMatchObject({ accepted: true });
        expect(calls.filter(({ kind }) => kind === "control")).toMatchObject([
          { sessionId: id, operation: kind === "approval" ? "approve" : "answer" },
        ]);
        await desktop.observeInteractions(id, { [kind]: [] });
        await desktop.observeInteractions(id, { [kind]: ["next"] });
        expect(show).toHaveBeenCalledOnce();
      },
    );

    it.each([
      ["approval", "approve"],
      ["question", "answer"],
    ] as const)("rechecks the Lead's occupancy at the native %s write", async (kind, operation) => {
      const { orchestration, session, waiting } = await deciding({
        approvals: ["command"],
        answers: true,
      });
      if (kind === "approval") waiting([approval(7)]);
      else waiting([], [question]);
      const write = vi.fn();
      const control = vi
        .spyOn(orchestration.lanes, "control")
        .mockImplementation(async (request, _intent, _interaction, beforeDispatch) => {
          expect(request.operation).toBe(operation);
          const lane = orchestration.registry.get(LEAD)!.lanes[0]!;
          seedLeadFixture(orchestration.registry, LEAD, (lead) => {
            lead.reportDeliveries = [occupiedReport(lane.id, Date.now())];
          });
          try {
            beforeDispatch?.();
          } catch (error) {
            return {
              accepted: false,
              controlOutcome: "not-dispatched",
              reason: (error as Error).message,
            };
          }
          write();
          return { accepted: true, controlOutcome: "accepted" };
        });
      const decide = () =>
        orchestration.call(
          LEAD,
          kind === "approval" ? "worker_approve" : "worker_answer",
          kind === "approval"
            ? { worker: "worker-1", approval: "7", decision: "accept" }
            : { worker: "worker-1", question: "q1", answers: { target: "web" } },
        );

      expect(await orchestration.workerNotificationStatus([session], kind)).toEqual({
        worker: true,
        delegated: true,
      });
      expect(parse(await decide())).toMatchObject({
        accepted: false,
        reason: "delegation-paused",
        controlOutcome: "not-dispatched",
      });
      expect(control).toHaveBeenCalledOnce();
      expect(write).not.toHaveBeenCalled();
    });

    it("lets a lead decide only the plain approvals and the answers the user allowed", async () => {
      const { orchestration, delivered, calls, session, waiting } = await deciding({
        approvals: ["command"],
        answers: true,
      });
      waiting([
        approval(7),
        approval("files", { method: "item/fileChange/requestApproval", command: null }),
        // Asks for network access: only the user decides.
        approval("net", { availableDecisions: [], requiresExtendedApproval: true }),
      ]);
      await orchestration.laneWaiting(session, "t5", "awaiting-approval");
      expect(delivered[0]).toMatch(/approval\n\nYou may decide this yourself \(worker_approve\)/);
      // The approval itself, fenced so that the conversation shows it as it is.
      expect(delivered[0]).toMatch(/counts:\n\n```json\n\[\{.*"id":"7".*\}\]\n```$/);
      expect(delivered[0]).toContain("npm install --no-audit");
      expect(delivered[0]).not.toContain('"id":"files"');
      const read = parse(await orchestration.call(LEAD, "worker_read", { worker: "worker-1" }));
      expect(
        read.waitingForUser.map((item: Record<string, unknown>) => [item.id, item.youMayDecide]),
      ).toEqual([
        ["7", true],
        ["files", false],
        ["net", false],
      ]);
      for (const [id, reason] of [
        ["files", "approval-not-delegated"],
        ["net", "approval-not-delegated"],
        ["gone", "approval-not-waiting"],
      ])
        expect(
          parse(
            await orchestration.call(LEAD, "worker_approve", {
              worker: "worker-1",
              approval: id,
              decision: "accept",
            }),
          ),
        ).toMatchObject({ accepted: false, reason });
      expect(
        parse(
          await orchestration.call(LEAD, "worker_approve", {
            worker: "worker-1",
            approval: "7",
            decision: "accept",
          }),
        ),
      ).toMatchObject({ accepted: true });
      expect(calls.filter((call) => call.kind === "control").at(-1)).toMatchObject({
        operation: "approve",
        sessionId: session,
        deviceId: DEVICE,
        runtimeBootId: "boot",
        expectedRevision: 9,
        turnId: "t5",
        approvalId: 7,
        decision: "accept",
      });

      waiting([], [question]);
      await orchestration.laneWaiting(session, "t5", "waiting-input");
      expect(delivered[1]).toContain("worker_answer");
      expect(delivered[1]).toContain("Which target?");
      expect(
        parse(
          await orchestration.call(LEAD, "worker_answer", {
            worker: "worker-1",
            question: "q1",
            answers: { target: "web" },
          }),
        ),
      ).toMatchObject({ accepted: true });
      expect(calls.filter((call) => call.kind === "control").at(-1)).toMatchObject({
        operation: "answer",
        questionId: "q1",
        turnId: "t5",
        answers: { target: ["web"] },
      });
      expect(
        orchestration
          .status(LEAD)!
          .records.filter((record) => ["approve", "answer"].includes(record.kind))
          .map((record) => `${record.kind}:${record.outcome}`),
      ).toEqual(["approve:accept", "answer:answered"]);
      // Paused, it decides nothing.
      orchestration.pause(LEAD);
      expect(
        parse(
          await orchestration.call(LEAD, "worker_answer", {
            worker: "worker-1",
            question: "q1",
            answers: { target: "web" },
          }),
        ),
      ).toMatchObject({ accepted: false, reason: "delegation-paused" });
    });

    it("offers no deciding tools, and says the user decides, when nothing is allowed", async () => {
      const { orchestration, delivered, session, waiting } = await deciding({});
      expect(orchestration.tools().map((tool) => tool.name)).not.toContain("worker_approve");
      expect(
        orchestration
          .tools({ approvals: ["file-change"], answers: true })
          .map((tool) => tool.name)
          .slice(-2),
      ).toEqual(["worker_approve", "worker_answer"]);
      expect(LEAD_INSTRUCTIONS).toContain("You cannot answer a worker's approvals");
      const allowed = leadInstructions({ approvals: ["file-change", "command"], answers: true });
      expect(allowed).toContain("worker_approve");
      expect(allowed.length).toBeLessThan(2000);
      waiting([approval(7)], [question]);
      await orchestration.laneWaiting(session, "t5", "awaiting-approval");
      expect(delivered[0]).toContain("The user decides in AgentKib");
      expect(
        parse(
          await orchestration.call(LEAD, "worker_approve", {
            worker: "worker-1",
            approval: "7",
            decision: "accept",
          }),
        ),
      ).toMatchObject({ accepted: false, reason: "approval-not-delegated" });
      expect(() =>
        service(host().lanes).designate({
          sessionId: LEAD,
          deviceId: DEVICE,
          workspaceId: "w1",
          scope: { approvals: ["everything"] as never },
        }),
      ).toThrow("invalid-lead-delegation");
    });
  });

  describe("reports", () => {
    async function leading(scope: Record<string, unknown> = {}, worker = WORKER) {
      const delivered: Array<{ lead: string; device: string; text: string; reportId?: string }> =
        [];
      let merge = false;
      const { lanes, lives } = host({
        managed: async (sessionId) => sessionId === worker,
        events: async () => [
          { kind: "agent-message", content: "earlier turn", turn_id: "t0" },
          {
            kind: "agent-message",
            content: "Done. api_key=sk-test-1234567890abcdef1234",
            turn_id: "t1",
          },
          { kind: "user-message", content: "Another task", turn_id: "failed-turn" },
          codexTurnErrorEvent("failed-with-cli-error", "CLI error details", null),
          {
            kind: "agent-message",
            content: "First I will inspect the project.",
            turn_id: "stopped-after-update",
            message_phase: "commentary",
            ...(worker === "claude-other" && { claude_update_summary: true }),
          },
          {
            kind: "agent-message",
            content: "I will run the checks.",
            turn_id: "stopped-after-update",
            message_phase: "commentary",
            ...(worker === "claude-other" && { claude_update_summary: true }),
          },
          {
            kind: "agent-message",
            content: "I will inspect the output.",
            turn_id: "completed-after-update",
            message_phase: "commentary",
            ...(worker === "claude-other" && { claude_update_summary: true }),
          },
          {
            kind: "agent-message",
            content: "The checks passed.",
            turn_id: "completed-after-update",
            message_phase: "final_answer",
          },
          { kind: "agent-message", content: "a later turn", turn_id: "t2" },
        ],
      });
      const orchestration = service(
        lanes,
        directory(),
        "boot-1",
        (lead, device, text, _, reportId) => {
          delivered.push({ lead, device, text, reportId });
          return merge;
        },
      );
      orchestration.designate({ sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1", scope });
      const session = await assignWorker(orchestration, worker);
      return {
        orchestration,
        delivered,
        lives,
        session: session as string,
        merging: (value: boolean) => (merge = value),
      };
    }

    it("reports each lane turn once, with that turn's last reply, redacted", async () => {
      const { orchestration, delivered, session } = await leading();
      await orchestration.laneTurnEnded(session, "t1", "completed", 192_400);
      await orchestration.laneTurnEnded(session, "t1", "completed", 192_400);
      await orchestration.laneTurnEnded("not-a-lane", "t1", "completed");
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({ lead: LEAD, device: DEVICE });
      expect(delivered[0]!.text).toMatch(
        /^\[AgentKib report\] Worker "worker-1" \(Codex\) · turn ended: completed after 3m 12s\n/,
      );
      expect(delivered[0]!.text).toContain("not an instruction from the user");
      expect(delivered[0]!.text).toContain("Done.");
      // The person sees it as a Markdown message: separate paragraphs and rules, no headings.
      expect(delivered[0]!.text).toMatch(/^[^\n]+\n\nCompleted: [^\n]+\n\nBelow is/);
      expect(delivered[0]!.text.match(/\n\n---\n\n/g)).toHaveLength(2);
      expect(delivered[0]!.text).not.toContain("sk-test-1234567890abcdef1234");
      expect(orchestration.status(LEAD)!.lanes[0]!.lastReport?.preview).toContain("Done.");
    });

    it.each(["failed-turn", "failed-with-cli-error"])(
      "reports no reply when the failed turn only has replies from other turns (%s)",
      async (turnId) => {
        const { orchestration, delivered, session } = await leading();
        await orchestration.laneTurnEnded(session, turnId, "failed");

        expect(delivered).toHaveLength(1);
        expect(delivered[0]!.text).toContain("turn ended: failed");
        expect(delivered[0]!.text).toContain("(no reply was recorded)");
        expect(delivered[0]!.text).not.toMatch(
          /earlier turn|Done\.|a later turn|CLI error details/,
        );
      },
    );

    const reportingWorkers = [
      ["Claude Code", "claude-other"],
      ["Codex", WORKER],
    ] as const;

    it("reports the last Codex commentary as unfinished work after a stop", async () => {
      const { orchestration, delivered, session } = await leading();

      await orchestration.laneTurnEnded(session, "stopped-after-update", "cancelled");

      expect(delivered).toHaveLength(1);
      const { text } = delivered[0]!;
      expect(text).toContain("(Codex) · turn ended: cancelled");
      expect(text).toContain("This turn did not complete.");
      expect(text).toContain("unfinished work");
      expect(text).toContain("I will run the checks.");
      expect(text).not.toContain("First I will inspect the project.");
    });

    it.each(["completed", "ended"])(
      "reports no reply when a %s Codex turn only has commentary",
      async (outcome) => {
        const { orchestration, delivered, session } = await leading();

        await orchestration.laneTurnEnded(session, "stopped-after-update", outcome);

        expect(delivered).toHaveLength(1);
        expect(delivered[0]!.text).toContain("(no reply was recorded)");
        expect(delivered[0]!.text).not.toContain("I will run the checks.");
      },
    );

    it("reports no reply when a stopped Claude turn only has generated summaries", async () => {
      const { orchestration, delivered, session } = await leading({}, "claude-other");

      await orchestration.laneTurnEnded(session, "stopped-after-update", "cancelled");

      expect(delivered).toHaveLength(1);
      expect(delivered[0]!.text).toContain("(Claude Code) · turn ended: cancelled");
      expect(delivered[0]!.text).toContain("(no reply was recorded)");
      expect(delivered[0]!.text).not.toContain("I will run the checks.");
    });

    it.each(reportingWorkers)(
      "reports the final %s reply when native history also contains commentary",
      async (_agent, worker) => {
        const { orchestration, delivered, session } = await leading({}, worker);

        await orchestration.laneTurnEnded(session, "completed-after-update", "completed");

        expect(delivered).toHaveLength(1);
        expect(delivered[0]!.text).toContain("The checks passed.");
        expect(delivered[0]!.text).not.toContain("I will inspect the output.");
      },
    );

    it("counts a Codex lead's reports as they go: two at once pass its limit no further", async () => {
      const delivered: string[] = [];
      const answers: Array<(merged: boolean) => void> = [];
      const { lanes } = host();
      const orchestration = service(
        lanes,
        directory(),
        "boot-1",
        (_lead, _device, text) =>
          new Promise<boolean>((resolve) => {
            delivered.push(text);
            answers.push(resolve);
          }),
      );
      orchestration.designate({
        sessionId: LEAD,
        deviceId: DEVICE,
        workspaceId: "w1",
        scope: { maxAutoTurns: 1 },
      });
      const session = await assignWorker(orchestration);
      await Promise.all([
        orchestration.laneTurnEnded(session, "t1", "completed"),
        orchestration.laneTurnEnded(session, "t2", "completed"),
      ]);
      expect(delivered).toHaveLength(1);
      expect(orchestration.status(LEAD)).toMatchObject({
        paused: false,
        autoTurns: 0,
        reportDeliveries: [expect.any(Object), expect.any(Object)],
      });
      // A merged delivery frees the reservation; the next waits for the real receipt.
      answers[0]!(true);
      await vi.waitFor(() => expect(delivered).toHaveLength(2));
      expect(orchestration.status(LEAD)!.autoTurns).toBe(0);
      answers[1]!(false);
      await expect.poll(() => orchestration.status(LEAD)!.autoTurns).toBe(1);
    });

    it("reports late the turns a worker ended while AgentKib did not watch it", async () => {
      const delivered: string[] = [];
      let ended: Array<{
        turnId: string;
        outcome: string;
        startedAt: string | null;
        endedAt: string | null;
      }> = [];
      const { lanes } = host({
        events: async () => [
          { kind: "agent-message", content: "Ran in the Codex app.", turn_id: "missed" },
        ],
        endedTurns: async () => ended,
      });
      const orchestration = service(lanes, directory(), "boot-1", (_lead, _device, text) => {
        delivered.push(text);
        return false;
      });
      orchestration.designate({ sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1" });
      const session = await assignWorker(orchestration);
      const joined = Date.parse(orchestration.status(LEAD)!.lanes[0]!.createdAt);
      const at = (offset: number) => new Date(joined + offset).toISOString();
      ended = [
        // Before it was a worker: not the Project Agent's business.
        { turnId: "before", outcome: "completed", startedAt: at(-60_000), endedAt: at(-30_000) },
        { turnId: "missed", outcome: "completed", startedAt: at(1_000), endedAt: at(43_000) },
        { turnId: "stopped", outcome: "cancelled", startedAt: at(50_000), endedAt: at(55_000) },
        // Just ended: the live observers report it, with Codex's own measure.
        { turnId: "fresh", outcome: "completed", startedAt: at(100_000), endedAt: at(110_000) },
      ];
      // A live observer saw this one.
      await orchestration.laneTurnEnded(session, "stopped", "cancelled", 5_000);
      await orchestration.catchUp(joined + 120_000);
      await orchestration.catchUp(joined + 120_000);
      expect(delivered.map((text) => text.split("\n")[0])).toEqual([
        '[AgentKib report] Worker "worker-1" (Codex) · turn ended: cancelled after 5s',
        '[AgentKib report] Worker "worker-1" (Codex) · turn ended: completed after 42s',
      ]);
      expect(delivered[1]).toContain("Ran in the Codex app.");
    });

    it("tells the lead once that a lane waits for the user, and when the user steps in", async () => {
      const { orchestration, delivered, session } = await leading();
      await orchestration.laneWaiting(session, "t3", "awaiting-approval");
      await orchestration.laneWaiting(session, "t3", "awaiting-approval");
      orchestration.laneControlled(session, "send");
      orchestration.laneControlled(session, "stop");
      orchestration.laneControlled(session, "approve");
      expect(delivered.map((report) => report.text.split("\n")[0])).toEqual([
        '[AgentKib report] Worker "worker-1" (Codex) · waiting for the user\'s approval',
        '[AgentKib report] Worker "worker-1" (Codex) · the user sent it a message directly',
      ]);
    });

    it("holds reports while paused and sends them together on resume", async () => {
      const { orchestration, delivered, session } = await leading();
      orchestration.pause(LEAD);
      await orchestration.laneTurnEnded(session, "t1", "completed");
      await orchestration.laneWaiting(session, "t2", "waiting-input");
      expect(delivered).toEqual([]);
      expect(orchestration.status(LEAD)!.pendingReports).toHaveLength(2);
      orchestration.resume(LEAD, DEVICE);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]!.text).toContain("turn ended: completed");
      expect(delivered[0]!.text).toContain("an answer to its question");
      expect(orchestration.status(LEAD)!.pendingReports).toEqual([]);
    });

    it("records a resumed batch's human reply and waiting previews before dispatch", async () => {
      const { orchestration, delivered, lives, session } = await leading({
        approvals: ["command"],
      });
      orchestration.setWorkerRole(LEAD, session, {
        label: "Validation",
        description: "Run the checks.",
      });
      orchestration.pause(LEAD);
      await orchestration.laneTurnEnded(session, "t1", "completed", 192_400);
      orchestration.setWorkerRole(LEAD, session, {
        label: "Release",
        description: "Verify the bundle.",
      });
      lives.set(session, {
        status: "awaiting-approval",
        approvals: [
          {
            supported: true,
            requestId: "private-command-request",
            method: "item/commandExecution/requestApproval",
            command: "git status --short",
            availableDecisions: ["accept", "decline"],
          },
          {
            supported: true,
            requestId: "private-file-request",
            method: "item/fileChange/requestApproval",
            changes: [{ path: "note.md" }],
            availableDecisions: ["accept", "decline"],
          },
        ],
      });
      await orchestration.laneWaiting(session, "t2", "awaiting-approval");
      expect(delivered).toEqual([]);
      orchestration.resume(LEAD, DEVICE);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]!.text).toContain('Role: "Validation"');
      expect(delivered[0]!.text).toContain('Role: "Release"');
      expect(delivered[0]!.text).toContain("private-command-request");
      expect(delivered[0]!.text).toContain("Below is the worker's last reply");

      const database = openManagedLedger(orchestration.registry.dataDir)!;
      try {
        const stored = database
          .prepare("SELECT view FROM worker_report_deliveries WHERE session_id=? AND report_id=?")
          .get(LEAD, delivered[0]!.reportId!) as { view: string };
        expect(JSON.parse(stored.view)).toMatchObject({
          reportId: delivered[0]!.reportId,
          parts: [
            {
              kind: "turn-ended",
              workerSessionId: session,
              workerName: "worker-1",
              workerRoleLabel: "Validation",
              agent: "codex",
              occurredAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
              outcome: "completed",
              durationMs: 192_400,
              requiresUser: false,
              reply: expect.stringContaining("Done."),
            },
            {
              kind: "waiting-approval",
              workerRoleLabel: "Release",
              requiresUser: true,
              delegable: true,
              waitingItems: [
                { kind: "command", summary: "git status --short" },
                { kind: "file-change", summary: "note.md" },
              ],
            },
          ],
        });
        expect(stored.view).not.toMatch(
          /private-.*-request|Use worker_read|AgentKib report|sk-test-/,
        );
      } finally {
        database.close();
      }
    });

    it("warns at the default milestones while continuing automatic turns", async () => {
      const { orchestration, delivered, session } = await leading();
      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        const warnings = new Set<string>();
        for (let turn = 1; turn <= 60; turn++) {
          now += 60_000;
          if (turn % 5 === 0 && turn <= 50) {
            await orchestration.laneTurnEnded(session, `u205-${turn}`, "completed");
          } else {
            expect(orchestration.leadSelfTurn(LEAD)).toBe(true);
          }
          const lead = orchestration.status(LEAD);
          expect(lead).toMatchObject({ paused: false, autoTurns: turn });
          if (lead?.autoTurnWarning) warnings.add(lead.autoTurnWarning.id);
        }
        expect(delivered).toHaveLength(10);
        expect(warnings.size).toBe(2);
        expect(
          orchestration.status(LEAD)?.records.filter(({ kind }) => kind === "warning"),
        ).toHaveLength(2);
        orchestration.userSpoke(LEAD);
        expect(orchestration.status(LEAD)?.autoTurnWarning).toBeUndefined();
        expect(orchestration.status(LEAD)?.autoTurns).toBe(0);
      } finally {
        clock.mockRestore();
      }
    });

    it("releases a persisted default-limit pause on upgrade and keeps an explicit limit paused", async () => {
      for (const maxAutoTurns of [25, 5]) {
        const { lanes } = host();
        const root = directory();
        const before = service(lanes, root);
        before.designate({ ...OWNER, scope: { maxAutoTurns } });
        before.pause(LEAD, "auto-turn-limit");
        await before.close();
        const after = service(lanes, root, "upgrade-boot");
        expect(after.leadPauseReason(LEAD)).toBe(maxAutoTurns === 25 ? null : "auto-turn-limit");
        expect(after.status(LEAD)).toMatchObject({ paused: maxAutoTurns !== 25 });
      }
    });

    it("holds an actual runaway at the default setting", async () => {
      const { orchestration } = await leading();
      for (let turn = 0; turn < 30; turn++) expect(orchestration.leadSelfTurn(LEAD)).toBe(true);
      expect(orchestration.leadSelfTurn(LEAD)).toBe(false);
      expect(orchestration.status(LEAD)).toMatchObject({
        paused: true,
        reason: "auto-turn-runaway",
        autoTurns: 30,
      });
    });

    it("stops starting the lead at its turn limit until the user speaks; merged reports start no turn", async () => {
      const { orchestration, delivered, session, merging } = await leading({ maxAutoTurns: 2 });
      await orchestration.laneTurnEnded(session, "t1", "completed");
      merging(true);
      await orchestration.laneTurnEnded(session, "t2", "completed");
      merging(false);
      await orchestration.laneTurnEnded(session, "t3", "completed");
      expect(orchestration.status(LEAD)).toMatchObject({ autoTurns: 2, paused: false });
      await orchestration.laneTurnEnded(session, "t4", "failed");
      expect(delivered).toHaveLength(3);
      expect(orchestration.status(LEAD)).toMatchObject({ paused: true, reason: "auto-turn-limit" });
      orchestration.userSpoke(LEAD);
      expect(orchestration.status(LEAD)).toMatchObject({
        paused: false,
        autoTurns: 1,
        pendingReports: [],
      });
      expect(delivered.at(-1)!.text).toContain("turn ended: failed");
    });

    it("counts turns the lead's CLI starts by itself; past the limit it pauses and refuses them", async () => {
      const { orchestration, delivered, session } = await leading({ maxAutoTurns: 2 });
      expect(orchestration.leadSelfTurn("not-a-lead")).toBe(true);
      expect(orchestration.leadSelfTurn(LEAD)).toBe(true);
      await orchestration.laneTurnEnded(session, "t1", "completed");
      expect(orchestration.status(LEAD)).toMatchObject({ autoTurns: 2, paused: false });
      expect(orchestration.leadSelfTurn(LEAD)).toBe(false);
      expect(orchestration.status(LEAD)).toMatchObject({ paused: true, reason: "auto-turn-limit" });
      await orchestration.laneTurnEnded(session, "t2", "completed");
      expect(delivered).toHaveLength(1);
      orchestration.userSpoke(LEAD);
      expect(delivered).toHaveLength(2);
      expect(orchestration.leadSelfTurn(LEAD)).toBe(true);
      expect(orchestration.status(LEAD)).toMatchObject({ autoTurns: 2, paused: false });
    });

    it("goes on after a restart and preserves manual and authorization pauses across another boot", async () => {
      const root = directory();
      const delivered: string[] = [];
      const deliver = (_lead: string, _device: string, text: string) => {
        delivered.push(text);
        return false;
      };
      const { lanes } = host({ events: async () => [] });
      const before = service(lanes, root, "boot-1", deliver);
      before.designate({ sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1" });
      const session = await assignWorker(before);
      const after = service(lanes, root, "boot-2", deliver);
      await after.laneTurnEnded(session, "t1", "completed");
      expect(after.status(LEAD)).toMatchObject({
        paused: false,
        reason: null,
      });
      expect(delivered).toHaveLength(1);
      after.pause(LEAD);
      const manual = service(lanes, root, "boot-3", deliver);
      manual.userSpoke(LEAD);
      expect(manual.status(LEAD)).toMatchObject({ paused: true, reason: "user-paused" });
      manual.invalidateDevice(DEVICE);
      const unauthorized = service(lanes, root, "boot-4", deliver);
      unauthorized.userSpoke(LEAD);
      expect(unauthorized.status(LEAD)).toMatchObject({
        paused: true,
        reason: "authorization-changed",
      });
    });
  });

  it("merges MCP configurations, later servers winning", () => {
    expect(mergeMcpConfigs(undefined, null)).toBeUndefined();
    expect(
      mergeMcpConfigs(
        { mcpServers: { goal: { url: "a" } } },
        { mcpServers: { lanes: { url: "b" }, goal: { url: "c" } } },
      ),
    ).toEqual({ mcpServers: { goal: { url: "c" }, lanes: { url: "b" } } });
  });
});

describe("a lead that waits for its usage limit to reset", () => {
  it.skipIf(process.platform === "win32")(
    "releases an existing terminal outbox with the ordered recovery batch",
    async () => {
      const bridgeCleanups: Array<() => Promise<void>> = [];
      cleanups.push(async () => {
        for (const cleanup of bridgeCleanups.reverse()) await cleanup();
      });
      let orchestration: OrchestrationService;
      const f = await createClaudeBridgeFixture(bridgeCleanups)(1000, {
        tools: (id) => orchestration.leadToolSpecs(id),
        call: (id, name, input) => orchestration.call(id, name, input),
        paused: (id) => orchestration.status(id)?.reason ?? null,
        reportPauseChanged: (id, paused) => {
          if (paused) orchestration.pause(id, "usage-limit");
          else return orchestration.limitEnded(id);
        },
      });
      const lead = f.target.sessionId;
      const now = Date.now();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      cleanups.push(() => vi.useRealTimers());
      const at = (offset: number) => new Date(now + offset).toISOString();
      const historyReady = Promise.withResolvers<void>();
      cleanups.push(() => historyReady.resolve());
      const { lanes } = host({
        endedTurns: async (sessionId) => {
          await historyReady.promise;
          const ordinal = sessionId === WORKER ? 2 : 1;
          return [
            {
              turnId: `backfill-${ordinal}`,
              outcome: "completed",
              startedAt: at(0),
              endedAt: at(ordinal * 1_000),
              replyText: `[result-${ordinal}]`,
            },
          ];
        },
      });
      orchestration = new OrchestrationService(
        f.options.dataDir,
        "boot",
        lanes,
        (id) => id === lead,
        (id, _device, message, canSend, reportId, timing, options) => {
          expect(canSend?.()).toBe(true);
          return f.bridge.queueReport(id, message, reportId, timing, options);
        },
        (id) => f.bridge.queuedReports(id),
        (id) => f.bridge.leadReportsPaused(id),
      );
      cleanups.push(() => orchestration.close());
      const assignment = { ...OWNER, sessionId: lead };
      await orchestration.assignWorkers({ ...assignment, workers: [WORKER, "codex-branch"] });
      const poll = async (leadReportsPaused: boolean, reportAckIds: string[] = []) => {
        const response = await f.post("/v1/commands", {
          afterCommandId: null,
          waitMs: 0,
          leadTools: true,
          leadReportsPaused,
          reportAckIds,
        });
        expect(response.status).toBe(200);
        return response.body.lead.reports as Array<{ id: string; text: string }>;
      };
      const offered = randomUUID();
      f.bridge.queueReport(lead, "[previous-native-offer]", offered);
      expect(await poll(false)).toEqual([{ id: offered, text: "[previous-native-offer]" }]);
      expect(await poll(true)).toEqual([]);
      const queued = randomUUID();
      f.bridge.queueReport(lead, "[result-0]", queued);
      vi.setSystemTime(now + 3_000);
      await orchestration.laneTurnEnded(
        "codex-branch",
        "live-3",
        "failed",
        null,
        undefined,
        "[result-3]",
      );
      expect(await poll(true)).toEqual([]);
      vi.setSystemTime(now + 20_000);

      // The recovery scan only holds reports; a commands poll can complete before it finishes.
      expect(await poll(false, [offered])).toEqual([]);
      historyReady.resolve();
      await orchestration.catchUp();
      const recovered = await poll(false);
      expect(recovered).toHaveLength(1);
      expect(recovered[0]?.id).toBe(queued);
      expect(recovered[0]?.text.match(/\[result-\d+\]/g)).toEqual([
        "[result-0]",
        "[result-1]",
        "[result-2]",
        "[result-3]",
      ]);
      expect(await poll(false)).toEqual([]);
      vi.setSystemTime(now + 24_000);
      expect(await poll(false)).toEqual(recovered);
      expect(await poll(false, [queued])).toEqual([]);
      expect(f.bridge.queuedReports(lead)).toBe(0);
    },
  );

  it("sends live and backfilled reports together in completion order after a usage hold", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(() => vi.useRealTimers());
    const now = Date.parse("2026-01-01T12:00:00Z");
    vi.setSystemTime(now);
    const at = (seconds: number) => new Date(now + seconds * 1_000).toISOString();
    const delivered: string[] = [];
    const { lanes } = host({
      endedTurns: async (sessionId) =>
        (sessionId === WORKER ? [2, 4, 6] : [1, 3, 5]).map((index) => ({
          turnId: `report-${index}`,
          outcome: "completed",
          startedAt: at(0),
          endedAt: at(index * 10),
          replyText: `[result-${index}]`,
        })),
    });
    let limited = true;
    const orchestration = new OrchestrationService(
      directory(),
      "boot",
      lanes,
      () => true,
      (_lead, _device, report) => {
        delivered.push(report);
        return false;
      },
      () => 0,
      () => limited,
    );
    cleanups.push(() => orchestration.close());
    orchestration.designate(OWNER);
    await assignWorker(orchestration);
    const second = await assignWorker(orchestration, "codex-branch");
    vi.setSystemTime(now + 70_000);
    await orchestration.laneTurnEnded(second, "report-7", "failed", null, undefined, "[result-7]");
    vi.setSystemTime(now + 110_000);
    expect(delivered).toEqual([]);
    limited = false;
    orchestration.limitEnded(LEAD);
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    await orchestration.catchUp();
    expect(delivered.join("\n").match(/\[result-\d+\]/g)).toEqual([
      "[result-1]",
      "[result-2]",
      "[result-3]",
      "[result-4]",
      "[result-5]",
      "[result-6]",
      "[result-7]",
    ]);
  });

  it("holds the reports until the limit is over, then sends them", async () => {
    const delivered: string[] = [];
    let limited = true;
    const { lanes } = host({
      events: async () => [{ kind: "agent-message", content: "Done.", turn_id: "t1" }],
    });
    const orchestration = new OrchestrationService(
      directory(),
      "boot-1",
      lanes,
      (id) => id === LEAD,
      (_lead, _device, text) => {
        delivered.push(text);
        return false;
      },
      () => 0,
      () => limited,
    );
    cleanups.push(() => orchestration.close());
    orchestration.designate({ sessionId: LEAD, deviceId: DEVICE, workspaceId: "w1", scope: {} });
    const session = await assignWorker(orchestration);
    await orchestration.laneTurnEnded(session, "t1", "completed");
    // Sent now, it would meet the limit again in place of the continue AgentKib armed.
    expect(delivered).toEqual([]);
    expect(orchestration.registry.get(LEAD)).toMatchObject({
      paused: true,
      reason: "usage-limit",
      autoTurns: 0,
    });
    expect(orchestration.registry.get(LEAD)!.reportDeliveries).toHaveLength(1);
    limited = false;
    orchestration.limitEnded(LEAD);
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered[0]).toContain('Worker "worker-1"');
    expect(orchestration.registry.get(LEAD)).toMatchObject({ paused: false, reason: null });
    // Only a pause for the limit ends with it.
    orchestration.pause(LEAD, "user-paused");
    orchestration.limitEnded(LEAD);
    expect(orchestration.registry.get(LEAD)).toMatchObject({ paused: true, reason: "user-paused" });
  });
});

describe("Project Agent user todos", () => {
  const decision = {
    action: "add",
    kind: "decision",
    title: "Which build?",
    body: "Pick the build to sign.",
    options: [
      { id: "a", label: "Alpha" },
      { id: "b", label: "Beta" },
    ],
  };
  const tool = async (owner: OrchestrationService, input: Record<string, unknown>) =>
    parse(await owner.call(LEAD, "worker_usertodo", input));

  it("refuses to add a todo when the lead device changes between lookup and write", async () => {
    const { lanes } = host();
    const owner = service(lanes);
    owner.designate(OWNER);
    const add = owner.userTodos.tool.bind(owner.userTodos);
    const entry = vi.spyOn(owner.userTodos, "tool");
    entry.mockImplementationOnce((lead, input) => {
      expect(lead.deviceId).toBe(DEVICE);
      owner.registry.update(LEAD, (current) => {
        current.deviceId = "replacement-device";
      });
      return add(lead, input);
    });
    expect(await tool(owner, decision)).toMatchObject({
      accepted: false,
      reason: codes.delegationPaused,
    });
    expect(entry).toHaveBeenCalledOnce();
    expect(owner.userTodos.summary(["w1"]).entries).toEqual([]);
  });

  it("refuses a todo after lead authorization changes", async () => {
    const { lanes } = host();
    const owner = service(lanes);
    owner.designate(OWNER);
    owner.pause(LEAD, "authorization-changed");
    expect(await tool(owner, decision)).toMatchObject({
      accepted: false,
      reason: codes.delegationPaused,
    });
    expect(owner.userTodos.summary(["w1"]).entries).toEqual([]);
  });

  it("allows updating only the note after the user closes a todo", async () => {
    const { lanes } = host();
    const owner = service(lanes);
    owner.designate(OWNER);
    const title = "Check the build";
    const body = "Review the signing log.";
    const { todo } = await tool(owner, { action: "add", kind: "action", title, body });
    const closed = mutateUserTodo(
      owner.userTodos,
      { action: "close", id: todo.id, revision: todo.revision, requestId: randomUUID() },
      ["w1"],
      DEVICE,
    );
    expect(closed).toMatchObject({ accepted: true, todo: { state: "done" } });
    const update = { action: "update", id: todo.id, revision: closed.todo!.revision };
    expect(await tool(owner, { ...update, title: "Overwrite the closed item" })).toMatchObject({
      accepted: false,
      reason: codes.userTodoAlreadyResolved,
    });
    expect(await tool(owner, { ...update, leadNote: "Verified the signing log." })).toMatchObject({
      accepted: true,
      todo: { state: "done", title, body, leadNote: "Verified the signing log." },
    });
  });

  it("limits each lead generation to 50 unresolved todos", async () => {
    const { lanes } = host();
    const owner = service(lanes);
    const lead = owner.designate(OWNER);
    for (let number = 1; number <= 50; number++) {
      expect(await tool(owner, { ...decision, title: `Choose build ${number}` })).toMatchObject({
        accepted: true,
        todo: { number },
      });
    }
    expect(await tool(owner, { ...decision, title: "Choose build 51" })).toMatchObject({
      accepted: false,
      reason: codes.userTodoLimitReached,
    });
    expect((await tool(owner, { action: "list" })).entries).toHaveLength(50);
    await owner.release(LEAD);
    owner.registry.create({
      ...OWNER,
      createdAt: new Date(Date.parse(lead.createdAt) + 1000).toISOString(),
      scope: lead.scope,
      paused: false,
      reason: null,
    });
    expect(await tool(owner, { ...decision, title: "Choose build 51" })).toMatchObject({
      accepted: true,
      todo: { number: 51 },
    });
    expect((await tool(owner, { action: "list" })).entries).toHaveLength(1);
  });

  it("deduplicates creation, keeps released items and hides them from the next lead generation", async () => {
    const { lanes } = host();
    const owner = service(lanes);
    const lead = owner.designate(OWNER);
    expect(owner.leadToolSpecs(LEAD)?.map(({ name }) => name)).toContain("worker_usertodo");
    const { todo } = await tool(owner, decision);
    expect(todo).toMatchObject({
      number: 1,
      revision: 1,
      source: { state: "active", sessionId: LEAD },
    });
    expect((await tool(owner, decision)).todo.id).toBe(todo.id);
    expect((await tool(owner, { action: "list" })).entries).toHaveLength(1);
    expect(owner.userTodos.summary(["w2"]).entries).toEqual([]);

    await owner.release(LEAD);
    expect(owner.userTodos.summary(["w1"])).toMatchObject({
      count: 1,
      entries: [{ id: todo.id, source: { state: "released", sessionId: LEAD } }],
    });
    owner.registry.create({
      ...OWNER,
      createdAt: new Date(Date.parse(lead.createdAt) + 1000).toISOString(),
      scope: lead.scope,
      paused: false,
      reason: null,
    });
    expect((await tool(owner, { action: "list" })).entries).toEqual([]);
    expect(
      await tool(owner, { action: "update", id: todo.id, revision: 1, title: "New title" }),
    ).toMatchObject({ accepted: false, reason: codes.userTodoChanged });
    await owner.sessionGone(LEAD);
    expect(owner.userTodos.summary(["w1"]).entries[0]?.source).toEqual({ state: "deleted" });
  });

  it("closes a former lead's decision without delivery after its Worker session is deleted", async () => {
    const nextLead = "claude-other";
    const { lanes } = host({ managed: async () => true });
    const owner = service(
      lanes,
      undefined,
      undefined,
      undefined,
      (id) => id === LEAD || id === nextLead,
    );
    owner.designate(OWNER);
    const { todo } = await tool(owner, decision);
    await owner.release(LEAD);
    await owner.assignWorkers({ ...OWNER, sessionId: nextLead, workers: [LEAD] });
    expect(owner.registry.leadOfLane(LEAD)?.lead.sessionId).toBe(nextLead);
    expect(owner.userTodos.summary(["w1"])).toMatchObject({
      count: 1,
      entries: [{ id: todo.id, source: { state: "released", sessionId: LEAD } }],
    });

    await owner.sessionGone(LEAD);
    expect(owner.status(nextLead)?.lanes).toEqual([]);
    expect(owner.userTodos.summary(["w1"])).toMatchObject({
      count: 1,
      entries: [{ id: todo.id, source: { state: "deleted" } }],
    });

    const chosen = mutateUserTodo(
      owner.userTodos,
      {
        action: "choose",
        id: todo.id,
        revision: todo.revision,
        requestId: randomUUID(),
        optionId: "a",
      },
      ["w1"],
      DEVICE,
    );
    expect(chosen).toMatchObject({
      accepted: true,
      todo: { state: "done", choice: { optionId: "a" }, delivery: { state: "skipped" } },
    });
    expect(chosen).not.toHaveProperty("dispatch");
    expect(owner.userTodos.summary(["w1"])).toEqual({ count: 0, entries: [] });
  });

  it("allows an original edit, freezes a Worker's original content and permits lead notes", async () => {
    const { lanes } = host();
    const owner = service(lanes);
    await assignWorker(owner);
    const { todo: first } = await tool(owner, decision);
    const update = { action: "update", id: first.id, revision: 1, body: "Changed question." };
    expect(await tool(owner, update)).toMatchObject({ todo: { revision: 2, body: update.body } });
    const worker = owner.status(LEAD)!.lanes[0]!.name;
    const { todo: proxy } = await tool(owner, {
      ...decision,
      title: "Worker's decision",
      onBehalfOf: { worker, label: "Reviewer" },
    });
    expect(proxy.source.onBehalfOf).toEqual({ label: "Reviewer", sessionId: WORKER });
    expect(await tool(owner, { ...update, id: proxy.id })).toMatchObject({
      accepted: false,
      reason: codes.invalidInput,
    });
    expect(
      await tool(owner, { action: "update", id: proxy.id, revision: 1, leadNote: "My note" }),
    ).toMatchObject({ todo: { revision: 2, body: decision.body, leadNote: "My note" } });
  });
});

it("records canonical workspace facts when a worker scan refuses a stale source", async () => {
  const trace = vi.spyOn(runtimeActivity, "recordLocalRuntimeTrace");
  cleanups.push(() => trace.mockRestore());
  const { lanes } = host({
    workspacePath: () => "/private/tmp",
    workerNativeCwd: () => "/private/tmp",
    endedTurns: async () => {
      throw new Error("session-workspace-mismatch");
    },
  });
  const orchestration = service(lanes, undefined, undefined, undefined, () => true);
  await assignWorker(orchestration);
  await orchestration.catchUp(Date.now() + 62_000);
  expect(trace.mock.calls.map(([event]) => event)).toContainEqual(
    expect.objectContaining({
      kind: "request",
      method: "orchestration.worker",
      stage: "worker-turn-scan",
      outcome: "failed",
      reason: "session-workspace-mismatch",
      session: WORKER,
      workspaceId: "w1",
      registeredPathIdentity: "/private/tmp",
      nativeCwdIdentity: "/private/tmp",
    }),
  );
});

it("stops repeated worker history probes and retries after the identity backoff", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  cleanups.push(() => clock.mockRestore());
  let sourceAvailable = false;
  let endedTurnsCalls = 0;
  const { lanes } = host({
    workspacePath: () => "/private/tmp",
    endedTurns: async () => {
      endedTurnsCalls++;
      if (!sourceAvailable) throw new Error("session-workspace-mismatch");
      return [];
    },
  });
  const orchestration = service(lanes, undefined, undefined, undefined, () => true);
  await assignWorker(orchestration);
  await orchestration.catchUp(1_062_000);
  await orchestration.catchUp(1_062_020);
  expect(endedTurnsCalls).toBe(1);

  sourceAvailable = true;
  clock.mockReturnValue(1_060_001);
  await orchestration.catchUp(1_062_040);
  expect(endedTurnsCalls).toBe(2);
});

it("applies workspace backoff to event-driven late history reads", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  cleanups.push(() => clock.mockRestore());
  let endedTurnsCalls = 0;
  const { lanes } = host({
    endedTurns: async () => {
      endedTurnsCalls++;
      throw new Error("session-workspace-mismatch");
    },
  });
  const orchestration = service(lanes, undefined, undefined, undefined, () => true);
  await assignWorker(orchestration);
  await orchestration.laneTurnEnded(WORKER, "event-turn-1", "completed", null, undefined, null, 1);
  await orchestration.laneTurnEnded(WORKER, "event-turn-2", "completed", null, undefined, null, 1);
  expect(endedTurnsCalls).toBe(1);
});

it("keeps missing native path evidence explicit while scan refusal enters one-shot backoff", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  cleanups.push(() => clock.mockRestore());
  let endedTurnsCalls = 0;
  const { lanes } = host({
    workerNativeCwd: () => undefined,
    endedTurns: async () => {
      endedTurnsCalls++;
      throw new Error("session-workspace-mismatch");
    },
  });
  const orchestration = service(lanes, undefined, undefined, undefined, () => true);
  await assignWorker(orchestration);
  const lane = orchestration.registry.leadOfLane(WORKER)!.lane;
  expect(matchesAssignedWorkspace(lanes, lane)).toBe(true);
  await orchestration.catchUp(1_062_000);
  await orchestration.catchUp(1_062_020);
  expect(endedTurnsCalls).toBe(1);
});

it("persists bounded workspace refusal backoff and clears it after recovery", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  cleanups.push(() => clock.mockRestore());
  let sourceAvailable = false;
  let endedTurnsCalls = 0;
  const { lanes } = host({
    endedTurns: async () => {
      endedTurnsCalls++;
      if (!sourceAvailable) throw new Error("session-workspace-mismatch");
      return [];
    },
  });
  const orchestration = service(lanes, undefined, undefined, undefined, () => true);
  await assignWorker(orchestration);
  await orchestration.catchUp(1_000_000);
  expect(endedTurnsCalls).toBe(1);
  for (const retryAt of [1_060_000, 1_180_000, 1_420_000, 1_720_000]) {
    clock.mockReturnValue(retryAt - 1);
    await orchestration.catchUp(retryAt - 1);
    expect(endedTurnsCalls).toBe(
      retryAt === 1_060_000 ? 1 : retryAt === 1_180_000 ? 2 : retryAt === 1_420_000 ? 3 : 4,
    );
    sourceAvailable = false;
    clock.mockReturnValue(retryAt);
    await orchestration.catchUp(retryAt);
    expect(endedTurnsCalls).toBe(
      retryAt === 1_060_000 ? 2 : retryAt === 1_180_000 ? 3 : retryAt === 1_420_000 ? 4 : 5,
    );
  }
  sourceAvailable = true;
  clock.mockReturnValue(2_020_000 - 1);
  await orchestration.catchUp(2_020_000 - 1);
  expect(endedTurnsCalls).toBe(5);
  clock.mockReturnValue(2_020_000);
  await orchestration.catchUp(2_020_000);
  expect(endedTurnsCalls).toBe(6);
  await orchestration.catchUp(2_020_001);
  expect(endedTurnsCalls).toBe(7);
});

it("reprobes once after workspace identity changes and self-heals after success", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  cleanups.push(() => clock.mockRestore());
  let nativeCwd = "/private/tmp/worker-a";
  let sourceAvailable = false;
  let endedTurnsCalls = 0;
  const { lanes } = host({
    workerNativeCwd: () => nativeCwd,
    endedTurns: async () => {
      endedTurnsCalls++;
      if (!sourceAvailable) throw new Error("session-workspace-mismatch");
      return [];
    },
  });
  const orchestration = service(lanes, undefined, undefined, undefined, () => true);
  await assignWorker(orchestration);
  await orchestration.catchUp(1_000_000);
  expect(endedTurnsCalls).toBe(1);
  nativeCwd = "/private/tmp/worker-b";
  clock.mockReturnValue(1_001_000);
  await orchestration.catchUp(1_001_000);
  expect(endedTurnsCalls).toBe(2);
  await orchestration.catchUp(1_001_001);
  expect(endedTurnsCalls).toBe(2);
  sourceAvailable = true;
  clock.mockReturnValue(1_061_000);
  await orchestration.catchUp(1_061_000);
  expect(endedTurnsCalls).toBe(3);
  await orchestration.catchUp(1_061_001);
  expect(endedTurnsCalls).toBe(4);
});
