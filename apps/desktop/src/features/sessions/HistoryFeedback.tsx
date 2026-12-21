import { CircleAlert, Info } from "lucide-react";
import {
  lookupRegisteredReasonPhrase,
  presentHistoryFailure,
  presentReasonCode,
} from "@agentkib/session-ui";
import { ApiError, REMOTE_ERROR_CONTRACT } from "@agentkib/web-client";
import { Button } from "@agentkib/ui/button";
import { useI18n } from "@/core/useI18n";

function extractHistoryErrorCode(error: unknown): string | undefined {
  if (error instanceof ApiError) {
    if (error.unregisteredReason) return undefined;
    return error.reason || error.code;
  }
  const detail =
    error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
  if (!detail) return undefined;
  if (/TRANSCRIPT_CURSOR_INVALID|invalid.*cursor/i.test(detail)) return "TRANSCRIPT_CURSOR_INVALID";
  if (/TRANSCRIPT_CURSOR_STALE|stale.*cursor/i.test(detail)) return "TRANSCRIPT_CURSOR_STALE";
  if (/Transcript exceeds the 256 MiB read limit/.test(detail)) return "transcript-size-limit";
  if (/TRANSCRIPT_SCAN_STATE_LIMIT/.test(detail)) return "TRANSCRIPT_SCAN_STATE_LIMIT";
  if (/REMOTE_SESSION_NOT_FOUND/.test(detail)) return "REMOTE_SESSION_NOT_FOUND";
  if (/TRANSCRIPT_UNREADABLE|Transcript is no longer available/.test(detail))
    return "TRANSCRIPT_UNREADABLE";
  return detail.trim().match(/(?:^|:\s*)([a-z][a-z0-9_.-]*)$/i)?.[1];
}

export function HistoryError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { locale } = useI18n();
  const code = extractHistoryErrorCode(error);
  const { code: busy, retry } = REMOTE_ERROR_CONTRACT.sessionBusy;
  const history =
    code === busy ? presentHistoryFailure({ reason: busy, retry }, locale) : undefined;
  const presented = history ?? presentReasonCode(code, locale);
  const showAction = !!onRetry && presented.action !== "none" && !!presented.actionLabel;
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-xl border border-destructive/25 bg-destructive/5 p-4 text-sm text-destructive-text"
    >
      <CircleAlert size={17} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <p>{presented.phrase}</p>
        {showAction && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="mt-2 h-[26px] rounded-[7px] px-2.5 text-xs font-medium"
            onClick={onRetry}
          >
            {presented.actionLabel}
          </Button>
        )}
      </div>
    </div>
  );
}

export function HistoryWarning({ warning }: { warning: string }) {
  const { locale, tr } = useI18n();
  const known: Record<string, string> = {
    TRANSCRIPT_SCAN_BUDGET: "history.warning.scanBudget",
    TRANSCRIPT_OVERSIZED_LINES: "history.warning.oversized",
    TRANSCRIPT_DAMAGED_LINES: "conversations.damagedLines",
    TRANSCRIPT_ASSOCIATION_WINDOW: "history.warning.associationWindow",
    "source-content-truncated": "history.warning.responseBudget",
  };
  const phrase = known[warning]
    ? tr(known[warning])
    : (lookupRegisteredReasonPhrase(warning, locale) ?? tr("history.warning.partial"));
  return (
    <div
      role="status"
      className="flex items-start gap-2 rounded-xl border border-border bg-muted/40 p-4 text-sm text-muted-foreground"
    >
      <Info size={17} className="mt-0.5 shrink-0" />
      <div className="min-w-0">
        <p>{phrase}</p>
      </div>
    </div>
  );
}
