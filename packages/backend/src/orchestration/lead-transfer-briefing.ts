import { createHash } from "node:crypto";
import type { Lead } from "../orchestration-registry";
import { truncateUtf8 } from "../session-event-values";

type BriefingRecord = { text: string; at?: number };
export type BriefingEvidence = {
  tasks: readonly BriefingRecord[];
  reviews: readonly BriefingRecord[];
  pendingReports: number;
  unconfirmedReports: readonly BriefingRecord[];
  todos: readonly BriefingRecord[];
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

function list(label: string, rows: readonly string[]): string {
  const shown = rows.slice(0, 8).map((row) => "- " + publicText(row));
  if (rows.length > shown.length) shown.push(`- 另有 ${rows.length - shown.length} 项`);
  return [label, ...shown].join("\n");
}

/** Add one sealed item. The input contains only the authorized projection of host records. */
export function prependLeadTransferBriefing(
  lead: Lead,
  requestId: string,
  source: Readonly<Lead>,
  evidence: BriefingEvidence,
): void {
  const reportId = briefingId(requestId);
  const deliveries = (lead.reportDeliveries ??= []);
  if (deliveries.some((report) => report.reportId === reportId)) return;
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
    list(
      "给用户的待办和近期拍板",
      evidence.todos.map(({ text }) => text),
    ),
    ...(evidence.historyReference ? [list("旧会话历史", [evidence.historyReference])] : []),
  ];
  const { content, truncated } = truncateUtf8(sections.join("\n\n"), 12_000);
  deliveries.unshift({
    reportId,
    kind: "lead-briefing",
    text: content + (truncated ? "\n\n部分详情已省略。" : ""),
  });
}
