import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Lead } from "../orchestration-registry";
import { truncateUtf8 } from "../session-event-values";
import { userTodoChoiceLabel } from "./user-todo-actions";
import { commitLeadReportEffect } from "./lead-report-commit";
import { recentUserTodoDecisions, type StoredUserTodo } from "./user-todo-store";
import { reportTransitionFacts } from "./report-transition-authority";
import { transitionAuthority } from "../sessions/transition-authority";

type BriefingRecord = { text: string; at?: number };
export type BriefingEvidence = {
  tasks: readonly BriefingRecord[];
  reviews: readonly BriefingRecord[];
  pendingReports: number;
  unconfirmedReports: readonly BriefingRecord[];
  historyReference?: string;
  cutoffAt?: number;
};

function briefingId(requestId: string): string {
  const hex = createHash("sha256")
    .update("agentkib-lead-briefing\0" + requestId)
    .digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "4" + hex.slice(13, 16),
    "a" + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
}

function publicText(value: string): string {
  return truncateUtf8(value.replace(/\s+/g, " ").trim(), 480).content;
}

const MAX_BRIEFING_ROWS = 8;

function list(label: string, rows: readonly string[]): string {
  const shown = rows.slice(0, MAX_BRIEFING_ROWS).map((row) => "- " + publicText(row));
  if (rows.length > shown.length) shown.push(`- 另有 ${rows.length - shown.length} 项`);
  return [label, ...shown].join("\n");
}

function todoBriefingRows(active: readonly StoredUserTodo[], recent: readonly StoredUserTodo[]) {
  const claimed: string[] = [];
  const reopened: string[] = [];
  const blockers: string[] = [];
  const otherOpen: string[] = [];
  for (const todo of active) {
    const prefix = `待办 #${todo.number}：`;
    if (todo.state === "chosen" && todo.reply?.operation) {
      const selected = userTodoChoiceLabel(todo);
      claimed.push(
        `${prefix}${selected ? `用户选了 ${selected}，` : ""}已发给前任主控，送达待核对`,
      );
    } else if (todo.state === "chosen" && todo.reply) {
      reopened.push(`${prefix}用户刚才的选择没有发出，已退回待选`);
    } else if (todo.state === "open") {
      if (todo.urgency === "blocking") blockers.push(`${prefix}阻塞 · ${todo.title}`);
      else otherOpen.push(prefix + todo.title);
    }
  }
  const decisions = recent.map((todo) => {
    const choice = userTodoChoiceLabel(todo) ?? todo.title;
    const delivery =
      todo.delivery?.state === "accepted"
        ? todo.delivery.queued
          ? "已入队"
          : "已受理"
        : todo.delivery?.state === "skipped"
          ? "未回写"
          : "送达待核对";
    return `待办 #${todo.number}：已结清 · ${choice} · ${delivery}`;
  });
  return [...claimed, ...reopened, ...blockers, ...otherOpen, ...decisions];
}

/** Add one sealed item. The input contains only the authorized projection of host records. */
export function prependLeadTransferBriefing(
  lead: Lead,
  requestId: string,
  source: Readonly<Lead>,
  evidence: BriefingEvidence,
  database: DatabaseSync,
  todos: readonly StoredUserTodo[],
  authorizedWorkspaceIds?: readonly string[],
): void {
  const reportId = briefingId(requestId);
  if (lead.reportDeliveries?.some((report) => report.reportId === reportId)) return;
  const later = ({ at }: Pick<BriefingRecord, "at">) =>
    evidence.cutoffAt === undefined || (at !== undefined && at > evidence.cutoffAt);
  const lanesById = new Map(source.lanes.map((lane) => [lane.id, lane.name]));
  const recent = source.records
    .filter(({ kind, at }) => kind === "send" && later({ at: Date.parse(at) }))
    .slice(-8)
    .reverse()
    .map(
      ({ laneId, outcome, at }) =>
        `${lanesById.get(laneId ?? "") ?? "Worker"} · ${outcome} · ${at}`,
    );
  const recentDecisions = recentUserTodoDecisions(
    database,
    { leadSessionId: source.sessionId, leadCreatedAt: source.createdAt },
    evidence.cutoffAt,
    authorizedWorkspaceIds,
    MAX_BRIEFING_ROWS,
  );
  const sections = [
    evidence.cutoffAt === undefined ? "主控交接摘要" : "主控交接摘要（分叉点之后）",
    list("职责和范围", [
      "负责团队的任务分派、审查和汇报。",
      `工作区 ${source.scope.workspaceIds.join("、")}`,
    ]),
    list(
      "Worker",
      source.lanes.map((lane) =>
        [lane.name, lane.role?.label, lane.role?.description].filter(Boolean).join(" · "),
      ),
    ),
    list(
      "在途任务",
      evidence.tasks.filter(later).map(({ text }) => text),
    ),
    list(
      "进行中的闭环",
      evidence.reviews.map(({ text }) => text),
    ),
    list("近期派活和结果", recent),
    `待投汇报 ${evidence.pendingReports} 条`,
    list(
      "旧会话送达待核对",
      evidence.unconfirmedReports.filter(later).map(({ text }) => text),
    ),
    list("给用户的待办和近期拍板", todoBriefingRows(todos, recentDecisions)),
    ...(evidence.historyReference ? [list("旧会话历史", [evidence.historyReference])] : []),
  ];
  const { content, truncated } = truncateUtf8(sections.join("\n\n"), 12_000);
  const briefing = {
    reportId,
    kind: "lead-briefing" as const,
    text: content + (truncated ? "\n\n部分详情已省略。" : ""),
  };
  const writes = ["report:briefing:insert"];
  const facts = reportTransitionFacts({
    action: "briefing",
    currentGeneration: lead.createdAt,
    report: briefing,
    expectedReportId: briefingId(requestId),
    expectedReportIds: [reportId],
    hasIndependentSource:
      database.isTransaction &&
      lead.previousLeadSessionId === source.sessionId &&
      lead.revision === source.revision + 1,
    scope: [
      source.sessionId,
      source.createdAt,
      source.revision,
      lead.sessionId,
      lead.createdAt,
      lead.deviceId,
      requestId,
    ],
    writes,
  });
  const decision = transitionAuthority({ kind: "report", ...facts });
  if (decision.effect !== "allow-briefing") throw new Error("control-outcome-unconfirmed");
  commitLeadReportEffect(
    lead,
    "briefing",
    { permit: decision.permit, objectId: facts.objectId, writes },
    () => (lead.reportDeliveries ??= []).unshift(briefing),
  );
}
