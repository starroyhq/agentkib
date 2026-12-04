import type { SessionOrchestration } from "@agentkib/web-client";
import type { InteractionLocale } from "../../interaction-model";

const impact = {
  "zh-CN": {
    lead: "同时取消项目 Agent",
    worker: "同时从项目 Agent 移出。",
    workers: (n: number) => `${n} 个 Worker 变回普通会话（未开跑的派活撤回）`,
    reports: (n: number) => `${n} 条待投汇报会丢弃`,
  },
  "zh-Hant": {
    lead: "同時取消專案 Agent",
    worker: "同時從專案 Agent 移出。",
    workers: (n: number) => `${n} 個 Worker 變回一般對話（尚未執行的派工會撤回）`,
    reports: (n: number) => `${n} 則待投回報會丟棄`,
  },
  "ja-JP": {
    lead: "プロジェクト Agent も解除されます。",
    worker: "プロジェクト Agent からも外されます。",
    workers: (n: number) =>
      `ワーカー ${n} 件は通常の会話に戻ります（未実行のタスクは取り消されます）。`,
    reports: (n: number) => `未配信の報告 ${n} 件は破棄されます。`,
  },
  "en-US": {
    lead: "This also stops it from being a Project Agent.",
    worker: "It is also removed from its Project Agent.",
    workers: (n: number) =>
      `${n === 1 ? "1 worker returns" : `${n} workers return`} to ordinary sessions (unstarted tasks are withdrawn).`,
    reports: (n: number) =>
      `${n === 1 ? "1 pending report is" : `${n} pending reports are`} discarded.`,
  },
};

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
  const copy = impact[locale];
  let text = copy.worker;
  if (orchestration.role === "lead") {
    const { workers, reports, reportsUnavailable } = orchestration;
    const known = !reportsUnavailable && reports !== undefined;
    const parts = [copy.lead];
    if (known && workers > 0) parts.push(copy.workers(workers));
    if (known && reports > 0) parts.push(copy.reports(reports));
    text = locale.startsWith("zh-")
      ? `${parts.join("，")}。`
      : parts.join(locale === "en-US" ? " " : "");
  }
  return (
    <p
      id={id}
      className={
        inline
          ? "text-xs font-semibold leading-5"
          : orchestration.role === "lead"
            ? "rounded-lg border border-red-600/20 bg-red-500/10 px-3 py-2 text-sm text-red-800 dark:text-red-300"
            : "rounded-lg bg-muted px-3 py-2 text-sm"
      }
    >
      {text}
    </p>
  );
}
