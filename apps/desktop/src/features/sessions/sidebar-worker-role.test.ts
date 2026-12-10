import { describe, expect, it } from "vitest";
import type { ConversationSessionSummary } from "@/core/types";
import {
  countWorkerTeamActivity,
  formatWorkerTeamActivitySummary,
  resolveSidebarWorkerInlineRole,
  resolveWorkerDisplayStatus,
  SIDEBAR_WORKER_ROLE_DISPLAY_MODE,
  type WorkerStatusDetail,
} from "./sidebar-worker-role";
import { workerDrawerCopy } from "./worker-drawer-copy";

function makeWorker(
  id: string,
  title: string,
  extra: Partial<ConversationSessionSummary> = {},
): ConversationSessionSummary {
  return {
    id,
    agent: "codex",
    workspace_id: "ws-1",
    title,
    archived: false,
    sidechain: false,
    updated_at: "2026-12-10T10:00:00.000Z",
    availability: "readable",
    orchestration: { role: "worker", leadId: "lead-1", name: id },
    ...extra,
  };
}

function makeDetail(
  sessionId: string,
  name: string,
  status: string,
  roleLabel?: string,
): WorkerStatusDetail {
  return {
    sessionId,
    name,
    status,
    title: null,
    lastReportAt: null,
    ...(roleLabel
      ? {
          role: {
            label: roleLabel,
            description: "",
            updatedBy: "user",
            updatedAt: "2026-12-10T10:00:00.000Z",
          },
        }
      : {}),
  };
}

const tr = (key: string) => (key === "conversations.untitled" ? "未命名会话" : key);

describe("sidebar-worker-role", () => {
  it("defaults to Scheme A disambiguation mode", () => {
    expect(SIDEBAR_WORKER_ROLE_DISPLAY_MODE).toBe("disambiguate");
  });

  it("applies containment deduplication and Scheme A disambiguation rules", () => {
    const arch = makeWorker("w-arch", "架构设计");
    const unique = makeWorker("w-unique", "修复登录鉴权超时问题");
    const untitled = makeWorker("w-untitled", "");
    const workerSlot = makeWorker("w-slot", "worker-3");
    const dupA = makeWorker("w-dup-a", "代码审查");
    const dupB = makeWorker("w-dup-b", "代码审查");
    const dupSameA = makeWorker("w-same-a", "集成测试");
    const dupSameB = makeWorker("w-same-b", "集成测试");
    const team = [arch, unique, untitled, workerSlot, dupA, dupB, dupSameA, dupSameB];
    const details = new Map<string, WorkerStatusDetail>([
      [arch.id, makeDetail(arch.id, "w1", "idle", "架构")],
      [unique.id, makeDetail(unique.id, "w2", "idle", "前端")],
      [untitled.id, makeDetail(untitled.id, "w3", "idle", "测试")],
      [workerSlot.id, makeDetail(workerSlot.id, "w4", "idle", "架构")],
      [dupA.id, makeDetail(dupA.id, "w5", "idle", "主审")],
      [dupB.id, makeDetail(dupB.id, "w6", "idle", "复审")],
      [dupSameA.id, makeDetail(dupSameA.id, "w7", "idle", "QA")],
      [dupSameB.id, makeDetail(dupSameB.id, "w8", "idle", "QA")],
    ]);

    // Contained role omitted even in Scheme B.
    expect(
      resolveSidebarWorkerInlineRole({
        worker: arch,
        title: "架构设计",
        roleLabel: "架构",
        teamWorkers: team,
        workerDetails: details,
        tr,
        mode: "always",
      }),
    ).toBeUndefined();

    // Unique custom title hides role in Scheme A, exposes trailing muted role in Scheme B.
    expect(
      resolveSidebarWorkerInlineRole({
        worker: unique,
        title: "修复登录鉴权超时问题",
        roleLabel: "前端",
        teamWorkers: team,
        workerDetails: details,
        tr,
        mode: "disambiguate",
      }),
    ).toBeUndefined();
    expect(
      resolveSidebarWorkerInlineRole({
        worker: unique,
        title: "修复登录鉴权超时问题",
        roleLabel: "前端",
        teamWorkers: team,
        workerDetails: details,
        tr,
        mode: "always",
      }),
    ).toEqual({ placement: "trailing", label: "前端" });

    // Catalog default untitled displays inline role in Scheme A.
    expect(
      resolveSidebarWorkerInlineRole({
        worker: untitled,
        title: "未命名会话",
        fromCatalog: true,
        roleLabel: "测试",
        teamWorkers: team,
        workerDetails: details,
        tr,
      }),
    ).toEqual({ placement: "inline", label: "测试" });

    // Real catalog title that happens to be `worker-3` (fromCatalog: true) stays clean in Scheme A.
    expect(
      resolveSidebarWorkerInlineRole({
        worker: workerSlot,
        title: "worker-3",
        fromCatalog: true,
        roleLabel: "架构",
        teamWorkers: team,
        workerDetails: details,
        tr,
      }),
    ).toBeUndefined();

    // Missing from catalog (fromCatalog: false) disambiguates with inline role in Scheme A.
    expect(
      resolveSidebarWorkerInlineRole({
        worker: workerSlot,
        title: "worker-3",
        fromCatalog: false,
        roleLabel: "架构",
        teamWorkers: team,
        workerDetails: details,
        tr,
      }),
    ).toEqual({ placement: "inline", label: "架构" });

    // Duplicate title with distinct roles disambiguates both rows; identical roles omit inline role.
    expect(
      resolveSidebarWorkerInlineRole({
        worker: dupA,
        title: "代码审查",
        roleLabel: "主审",
        teamWorkers: team,
        workerDetails: details,
        tr,
      }),
    ).toEqual({ placement: "inline", label: "主审" });
    expect(
      resolveSidebarWorkerInlineRole({
        worker: dupB,
        title: "代码审查",
        roleLabel: "复审",
        teamWorkers: team,
        workerDetails: details,
        tr,
      }),
    ).toEqual({ placement: "inline", label: "复审" });
    expect(
      resolveSidebarWorkerInlineRole({
        worker: dupSameA,
        title: "集成测试",
        roleLabel: "QA",
        teamWorkers: team,
        workerDetails: details,
        tr,
      }),
    ).toBeUndefined();
  });

  it("counts running, waiting, and unavailable workers and formats 4-locale header summaries", () => {
    const running = makeWorker("w-1", "A", {
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    const waiting = makeWorker("w-2", "B", {
      continuation: { status: "awaiting-approval", executionLocation: "agentkib" },
    });
    const unavail = makeWorker("w-3", "C");
    const idle = makeWorker("w-4", "D");
    const details = new Map<string, WorkerStatusDetail>([
      [unavail.id, makeDetail(unavail.id, "w3", "unavailable")],
    ]);

    const counts = countWorkerTeamActivity([running, waiting, unavail, idle], details);
    expect(counts).toEqual({ running: 1, waiting: 2, unavailable: 1 });

    expect(formatWorkerTeamActivitySummary(counts, workerDrawerCopy["zh-CN"])).toBe(
      "2 待处理 · 1 运行",
    );
    expect(formatWorkerTeamActivitySummary(counts, workerDrawerCopy["zh-Hant"])).toBe(
      "2 待處理 · 1 執行",
    );
    expect(formatWorkerTeamActivitySummary(counts, workerDrawerCopy["ja-JP"])).toBe(
      "2 対応待ち · 1 実行",
    );
    expect(formatWorkerTeamActivitySummary(counts, workerDrawerCopy["en-US"])).toBe(
      "2 waiting · 1 running",
    );

    expect(
      formatWorkerTeamActivitySummary(
        { running: 1, waiting: 0, unavailable: 0 },
        workerDrawerCopy["zh-CN"],
      ),
    ).toBe("1 运行中");
    expect(
      formatWorkerTeamActivitySummary(
        { running: 0, waiting: 1, unavailable: 0 },
        workerDrawerCopy["ja-JP"],
      ),
    ).toBe("1 対応待ち");
    expect(
      formatWorkerTeamActivitySummary(
        { running: 0, waiting: 0, unavailable: 0 },
        workerDrawerCopy["en-US"],
      ),
    ).toBe("");
  });

  it("prioritizes waiting and unavailable eligibility over running or external turns", () => {
    const runningWorker = makeWorker("w-run", "A", {
      continuation: { status: "running", executionLocation: "agentkib" },
    });
    const externalRunningWorker = makeWorker("w-ext", "B", {
      externalTurn: { status: "running", startedAt: "2026-12-10T10:00:00.000Z" },
    });
    const waitingWorker = makeWorker("w-wait", "C", {
      continuation: { status: "awaiting-approval", executionLocation: "agentkib" },
    });

    const unavailableDetail: WorkerStatusDetail = {
      ...makeDetail("w-run", "w1", "running"),
      eligibility: {
        executionSide: "agentkib",
        actions: { send: false },
        availability: { available: false, reason: "worker-not-controllable" },
      },
    };
    const unavailableExternalDetail: WorkerStatusDetail = {
      ...makeDetail("w-ext", "w2", "idle"),
      eligibility: {
        executionSide: "external",
        actions: { send: false },
        availability: { available: false, reason: "worker-not-controllable" },
      },
    };
    const staleRunningDetail = makeDetail("w-wait", "w3", "running");

    expect(resolveWorkerDisplayStatus(runningWorker, unavailableDetail)).toBe("unavailable");
    expect(resolveWorkerDisplayStatus(externalRunningWorker, unavailableExternalDetail)).toBe(
      "unavailable",
    );
    expect(resolveWorkerDisplayStatus(waitingWorker, staleRunningDetail)).toBe("waiting");

    const counts = countWorkerTeamActivity(
      [runningWorker, externalRunningWorker, waitingWorker],
      new Map([
        [runningWorker.id, unavailableDetail],
        [externalRunningWorker.id, unavailableExternalDetail],
        [waitingWorker.id, staleRunningDetail],
      ]),
    );
    expect(counts).toEqual({ running: 0, waiting: 3, unavailable: 2 });
  });
});
