import type { SessionOrchestration } from "@agentkib/web-client";
import type { InteractionLocale } from "../../interaction-model";

const englishWorkerImpact = (workers: number) =>
  `${workers === 1 ? "1 worker returns" : `${workers} workers return`} to ordinary sessions (unstarted tasks are withdrawn)`;
const englishReportImpact = (reports: number) =>
  `${reports === 1 ? "1 pending report is" : `${reports} pending reports are`} discarded`;

const impact = {
  "zh-CN": {
    leadOnly: "同时取消项目 Agent。",
    worker: "同时从项目 Agent 移出。",
    workers: (workers: number) =>
      `同时取消项目 Agent，${workers} 个 Worker 变回普通会话（未开跑的派活撤回）。`,
    reports: (reports: number) => `同时取消项目 Agent，${reports} 条待投汇报会丢弃。`,
    workersAndReports: (workers: number, reports: number) =>
      `同时取消项目 Agent，${workers} 个 Worker 变回普通会话（未开跑的派活撤回），${reports} 条待投汇报会丢弃。`,
  },
  "zh-Hant": {
    leadOnly: "同時取消專案 Agent。",
    worker: "同時從專案 Agent 移出。",
    workers: (workers: number) =>
      `同時取消專案 Agent，${workers} 個 Worker 變回一般對話（尚未執行的派工會撤回）。`,
    reports: (reports: number) => `同時取消專案 Agent，${reports} 則待投回報會丟棄。`,
    workersAndReports: (workers: number, reports: number) =>
      `同時取消專案 Agent，${workers} 個 Worker 變回一般對話（尚未執行的派工會撤回），${reports} 則待投回報會丟棄。`,
  },
  "ja-JP": {
    leadOnly: "プロジェクト Agent も解除されます。",
    worker: "プロジェクト Agent からも外されます。",
    workers: (workers: number) =>
      `プロジェクト Agent も解除され、ワーカー ${workers} 件は通常の会話に戻ります（未実行のタスクは取り消されます）。`,
    reports: (reports: number) =>
      `プロジェクト Agent も解除され、未配信の報告 ${reports} 件は破棄されます。`,
    workersAndReports: (workers: number, reports: number) =>
      `プロジェクト Agent も解除され、ワーカー ${workers} 件は通常の会話に戻ります（未実行のタスクは取り消されます）。未配信の報告 ${reports} 件は破棄されます。`,
  },
  "en-US": {
    leadOnly: "This also stops it from being a Project Agent.",
    worker: "It is also removed from its Project Agent.",
    workers: (workers: number) =>
      `This also stops it from being a Project Agent. ${englishWorkerImpact(workers)}.`,
    reports: (reports: number) =>
      `This also stops it from being a Project Agent, and ${englishReportImpact(reports)}.`,
    workersAndReports: (workers: number, reports: number) =>
      `This also stops it from being a Project Agent. ${englishWorkerImpact(workers)}, and ${englishReportImpact(reports)}.`,
  },
};

export const permanentDeleteButtonClassName = "bg-[#dc2626] text-white hover:bg-[#b91c1c]";

function deleteImpact(orchestration: SessionOrchestration, locale: InteractionLocale) {
  const copy = impact[locale];
  if (orchestration.role === "worker") return copy.worker;
  const { workers, reports, reportsUnavailable } = orchestration;
  if (reportsUnavailable || reports === undefined) return copy.leadOnly;
  if (workers > 0 && reports > 0) return copy.workersAndReports(workers, reports);
  if (workers > 0) return copy.workers(workers);
  if (reports > 0) return copy.reports(reports);
  return copy.leadOnly;
}

export function SessionDeleteImpact({
  orchestration,
  locale,
  inline = false,
  id,
}: {
  orchestration?: SessionOrchestration;
  locale: InteractionLocale;
  inline?: boolean;
  id?: string;
}) {
  if (!orchestration) return null;
  return (
    <span
      id={id}
      className={
        inline
          ? "block text-xs font-semibold leading-5 text-foreground"
          : orchestration.role === "lead"
            ? "mt-4 block rounded-lg border border-[#dc2626]/[0.22] bg-[#fef2f2] px-3 py-2 text-left text-sm leading-5 text-[#991b1b] dark:border-[#ef4444]/[0.22] dark:bg-[#ef4444]/[0.12] dark:text-[#fca5a5]"
            : "mt-4 block rounded-lg border bg-muted px-3 py-2 text-left text-sm leading-5 text-foreground"
      }
    >
      {deleteImpact(orchestration, locale)}
    </span>
  );
}
