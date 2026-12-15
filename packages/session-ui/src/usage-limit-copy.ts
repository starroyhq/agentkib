import type { Live } from "@agentkib/web-client";
import type { InteractionLocale } from "./interaction-model";

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/** The reset time in the reader's time zone: the time alone today, with the date otherwise. */
export function usageLimitTime(locale: InteractionLocale, at: number, now = Date.now()): string {
  const date = new Date(at);
  const english = locale === "en-US";
  // 15:30 and 11月19日 in Chinese and Japanese; 3:30 PM and Nov 19 in English.
  const time: Intl.DateTimeFormatOptions = english
    ? { hour: "numeric", minute: "2-digit" }
    : { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  return new Intl.DateTimeFormat(
    locale,
    sameDay(date, new Date(now))
      ? time
      : {
          ...time,
          month: english ? "short" : "long",
          day: "numeric",
          ...(date.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }),
        },
  ).format(date);
}

const TURN_STATUS = {
  "zh-CN": { waiting: "等待额度", exhausted: "额度已用完", retrying: "重试中" },
  "zh-Hant": { waiting: "等待額度", exhausted: "額度已用完", retrying: "重試中" },
  "ja-JP": { waiting: "利用枠の回復待ち", exhausted: "利用枠切れ", retrying: "再試行中" },
  "en-US": { waiting: "Waiting for quota", exhausted: "Quota exhausted", retrying: "Retrying" },
} satisfies Record<InteractionLocale, { waiting: string; exhausted: string; retrying: string }>;

export type SessionTurnStatus = Pick<Live, "status" | "usageLimit"> &
  Partial<Pick<Live, "apiRetry" | "executionMode" | "sessionId">>;

export function usageLimitContinueAt(limit: Live["usageLimit"]): number | null {
  return limit?.manual === null &&
    typeof limit.continueAt === "number" &&
    Number.isFinite(limit.continueAt)
    ? limit.continueAt
    : null;
}

export function hasUsageLimitHold(limit: Live["usageLimit"]): boolean {
  // An automatic continuation can retain a record solely for its retry counter.
  return (
    limit?.manual !== "stale" && (limit?.manual != null || usageLimitContinueAt(limit) !== null)
  );
}

export function sessionTurnStatusLabel(
  locale: InteractionLocale,
  live: SessionTurnStatus | null | undefined,
  { mayContinue = true, now = Date.now() } = {},
): string | null {
  const copy = TURN_STATUS[locale];
  // A managed turn the CLI is retrying: the detail stays in the conversation.
  if (
    live &&
    live.status !== "idle" &&
    live.apiRetry &&
    (live.executionMode === "claude-managed" || live.executionMode === "codex-managed")
  )
    return copy.retrying;
  if (live?.status !== "idle" || !hasUsageLimitHold(live.usageLimit)) return null;
  const continueAt = usageLimitContinueAt(live.usageLimit);
  if (mayContinue && continueAt !== null && continueAt > now)
    return `${copy.waiting} · ${usageLimitTime(locale, continueAt, now)}`;
  // An elapsed deadline is not evidence that the provider removed the hold.
  return copy.exhausted;
}
