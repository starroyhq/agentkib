import { messageText } from "../../session-events";
import { claudeUsageLimitHit, type UsageLimitHit } from "../../usage-limit";

const fiveHourMessage =
  /^You['’]ve hit your 5-hour limit · resets (1[0-2]|[1-9])(?::([0-5][0-9]))?(am|pm) \(([A-Za-z_\d+/-]{1,80})\)$/i;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

/** Resolve the named local reset only when it occurs once in the next five hours. */
function fiveHourReset(text: RegExpExecArray, timestamp: unknown): number | null {
  if (typeof timestamp !== "string" || !/Z$|[+-]\d{2}:\d{2}$/.test(timestamp)) return null;
  const observedAt = Date.parse(timestamp);
  if (!Number.isFinite(observedAt)) return null;
  const hour = (Number(text[1]) % 12) + (text[3]?.toLowerCase() === "pm" ? 12 : 0);
  const minute = Number(text[2] ?? 0);
  try {
    const format = new Intl.DateTimeFormat("en-GB", {
      timeZone: text[4],
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit",
    });
    const target = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    const step = 60_000;
    let resetsAt: number | null = null;
    for (let at = Math.ceil(observedAt / step) * step; at <= observedAt + 300 * step; at += step) {
      if (format.format(at) !== target) continue;
      if (resetsAt !== null) return null;
      resetsAt = at;
    }
    return resetsAt;
  } catch {
    // An unsupported zone or ambiguous clock must not open the send gate early.
    return null;
  }
}

export function claudeNativeFailure(
  row: Record<string, unknown>,
): { usageLimit?: UsageLimitHit } | undefined {
  const message = record(row.message);
  if (
    row.entrypoint !== "sdk-cli" ||
    row.type !== "assistant" ||
    message?.role !== "assistant" ||
    row.parent_tool_use_id != null ||
    (row.isApiErrorMessage !== true &&
      row.api_error !== "usage_limit_reached" &&
      row.error !== "rate_limit")
  )
    return;
  const raw = messageText(message.content)?.trim() ?? "";
  const text = fiveHourMessage.exec(raw);
  if (row.error !== "rate_limit" && row.api_error !== "usage_limit_reached" && !text) return {};
  const hit = claudeUsageLimitHit(
    record(row.api_error_params)?.rate_limit_info,
    text ? raw : "Claude usage limit reached",
  );
  return {
    usageLimit: {
      ...hit,
      kind: hit.kind ?? (text ? "five-hour" : null),
      resetsAt: hit.resetsAt ?? (text ? fiveHourReset(text, row.timestamp) : null),
    },
  };
}
