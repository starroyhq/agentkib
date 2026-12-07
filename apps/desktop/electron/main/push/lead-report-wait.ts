import { isSessionVisible, type HomeSession } from "@agentkib/session-catalog";

export const LEAD_REPORT_TIMEOUT_MS = 10 * 60_000;

export function leadReportWait(session: HomeSession | undefined) {
  if (
    !session ||
    session.remote ||
    session.archived ||
    session.availability !== "readable" ||
    !isSessionVisible(session) ||
    session.orchestration?.role !== "lead"
  )
    return;
  return session.orchestration.reportWait;
}

export const leadReportCopy = {
  "zh-CN": (count: number) => `${count} 条汇报待投`,
  "zh-Hant": (count: number) => `${count} 條回報待投`,
  "en-US": (count: number) => `${count} ${count === 1 ? "report" : "reports"} pending`,
  "ja-JP": (count: number) => `未送信の報告 ${count} 件`,
};

export const projectAgentNoticeCopy = {
  "zh-CN": {
    lead: "主控不可达",
    leadOpenElsewhere: "主控在别处打开",
    todo: (count: number) => `待办 · ${count} 条正挡着活`,
  },
  "zh-Hant": {
    lead: "主控無法連線",
    leadOpenElsewhere: "主控已在別處開啟",
    todo: (count: number) => `待辦 · ${count} 條阻礙工作`,
  },
  "en-US": {
    lead: "Lead unreachable",
    leadOpenElsewhere: "Lead open elsewhere",
    todo: (count: number) => `To-dos · ${count} blocking`,
  },
  "ja-JP": {
    lead: "主担当に接続できません",
    leadOpenElsewhere: "主担当が別で開かれています",
    todo: (count: number) => `対応が必要 · ${count} 件`,
  },
};

export type LeadReportNoticeWait = NonNullable<ReturnType<typeof leadReportWait>>;

export function leadReportSummary(wait: LeadReportNoticeWait): string {
  const pending = leadReportCopy["en-US"](wait.count);
  return wait.openElsewhere
    ? `${projectAgentNoticeCopy["en-US"].leadOpenElsewhere} · ${pending}`
    : pending;
}
