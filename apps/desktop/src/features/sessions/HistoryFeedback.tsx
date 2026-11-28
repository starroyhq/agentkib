import { CircleAlert, Info } from "lucide-react";
import {
  lookupRegisteredReasonPhrase,
  presentReasonCode,
  type ReasonCodePresentation,
} from "@agentkib/session-ui";
import { ApiError } from "@agentkib/web-client";
import { Button } from "@agentkib/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useI18n } from "@/core/useI18n";
import type { SupportedLocale } from "@/core/types";

function diagnosticText(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function historyErrorKey(detail: string) {
  if (/TRANSCRIPT_CURSOR_(?:INVALID|STALE)|invalid.*cursor|stale.*cursor/i.test(detail)) {
    return "history.error.cursor";
  }
  if (/Transcript exceeds the 256 MiB read limit/.test(detail)) {
    return "history.error.legacyLimit";
  }
  if (
    /TRANSCRIPT_UNREADABLE|REMOTE_SESSION_NOT_FOUND|Transcript is no longer available/.test(detail)
  ) {
    return "history.error.unavailable";
  }
  if (detail.includes("TRANSCRIPT_SCAN_STATE_LIMIT")) return "history.error.scanState";
  return undefined;
}

function registeredHistoryError(
  error: unknown,
  detail: string,
  locale: SupportedLocale,
): ReasonCodePresentation | undefined {
  const apiCode = error instanceof ApiError ? error.reason || error.code : undefined;
  const code = apiCode ?? detail.trim().match(/(?:^|:\s*)([a-z][a-z0-9_.-]*)$/i)?.[1];
  if (!code || !lookupRegisteredReasonPhrase(code, locale)) return undefined;
  return presentReasonCode(code, locale);
}

export function HistoryError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { locale, tr } = useI18n();
  const detail = diagnosticText(error);
  const translatedKey = historyErrorKey(detail);
  const registered = translatedKey ? undefined : registeredHistoryError(error, detail, locale);
  const message = translatedKey
    ? tr(translatedKey)
    : (registered?.phrase ?? tr("history.error.read"));
  const showAction = !!onRetry && (!registered || registered.action !== "none");
  const actionLabel = registered?.actionLabel ?? tr("sessions.retry");
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-xl border border-destructive/25 bg-destructive/5 p-4 text-sm text-destructive-text"
    >
      <CircleAlert size={17} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <p>{message}</p>
        {showAction && (
          <Button variant="ghost" onClick={onRetry}>
            {actionLabel}
          </Button>
        )}
        <Collapsible className="mt-2 text-xs">
          <CollapsibleTrigger className="cursor-pointer bg-transparent text-left">
            {tr("errors.details")}
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all">
              {detail.slice(0, 4096)}
            </pre>
          </CollapsibleContent>
        </Collapsible>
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
