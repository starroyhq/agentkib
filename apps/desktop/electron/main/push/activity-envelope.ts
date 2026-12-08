import {
  NOTIFICATION_ACTIVITY_LIMITS as limits,
  type NotificationActivityEnvelopeV2,
  type NotificationActivitySnapshot,
  type SessionPendingInteraction,
} from "@agentkib/runtime-protocol";
import { displayCommand } from "./actions";

function inline(value: string | undefined, budget: number): string | undefined {
  const clean = value?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  if (!clean || Buffer.byteLength(clean) <= budget) return clean || undefined;
  let prefix = "";
  let used = Buffer.byteLength("…");
  for (const point of clean) {
    used += Buffer.byteLength(point);
    if (used > budget) break;
    prefix += point;
  }
  return prefix.trimEnd() + "…";
}

export function activitySummary(
  kind: "approval" | "question",
  context: { summary?: string; interaction?: SessionPendingInteraction },
) {
  if (kind === "question")
    return inline(
      context.summary ?? context.interaction?.questions?.[0]?.question,
      limits.summaryBytes,
    );
  const command = displayCommand(context.interaction?.command);
  const text = context.summary ?? (Array.isArray(command) ? JSON.stringify(command) : command);
  // A prefix is insufficient when the text represents a pending command.
  if (
    typeof text === "string" &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text) &&
    Buffer.byteLength(text.trim()) <= limits.summaryBytes
  )
    return text.trim() || undefined;
}

export function activityV2(
  snapshot: Pick<
    NotificationActivitySnapshot,
    "computer" | "priority" | "runningItems" | "runningMore"
  >,
): NotificationActivityEnvelopeV2 {
  const c = inline(snapshot.computer, limits.computerBytes);
  const priority = snapshot.priority;
  const time = Date.parse(priority?.time ?? "");
  const p = priority && {
    id: priority.sessionId,
    a: priority.agent,
    k: priority.category,
    t: inline(priority.title, limits.priorityTitleBytes),
    s: Number.isFinite(time) ? Math.floor(time / 1000) : undefined,
    m: priority.summary,
  };
  const r = snapshot.runningItems?.slice(0, limits.runningItems).map((row) => ({
    id: row.sessionId,
    a: row.agent,
    t: inline(row.title, limits.runningTitleBytes),
    s: Math.floor(row.startedAt / 1000),
    w: row.activeWorkers,
  }));
  const rm = (snapshot.runningMore ?? 0) + (snapshot.runningItems?.length ?? 0) - (r?.length ?? 0);
  return { v: 2, ...(c && { c }), ...(p && { p }), ...(r?.length && { r }), ...(rm && { rm }) };
}

export function fitActivityV2<Content extends object>(
  content: Content,
  detail: NotificationActivityEnvelopeV2,
  seal: (message: NotificationActivityEnvelopeV2) => string,
  contentLimit: number = limits.contentStateBytes,
): Content & { activityEnvelope?: string } {
  const rows = [...(detail.r ?? [])];
  let priority = detail.p && { ...detail.p };
  let more = detail.rm ?? 0;
  for (;;) {
    const outgoing: NotificationActivityEnvelopeV2 = {
      v: 2,
      ...(detail.c && { c: detail.c }),
      ...(priority && { p: priority }),
      ...(rows.length && { r: rows }),
      ...(more && { rm: more }),
    };
    try {
      const payload = { ...content, activityEnvelope: seal(outgoing) };
      if (Buffer.byteLength(JSON.stringify(payload)) <= contentLimit) return payload;
    } catch {
      return content;
    }
    if (rows.length) {
      rows.pop();
      more++;
    } else if (priority?.m !== undefined) {
      const { m: _summary, ...rest } = priority;
      priority = rest;
    } else if (priority?.t !== undefined) {
      const { t: _title, ...rest } = priority;
      priority = rest;
    } else return content;
  }
}

/** Detail lookups are optional; their budget cannot hold up a push. */
export async function activityDetailWithin<T>(read: () => Promise<T>) {
  let expire!: () => void;
  const deadline = new Promise<undefined>((resolve) => {
    expire = () => resolve(undefined);
  });
  const timer = setTimeout(expire, 250);
  try {
    return await Promise.race([
      Promise.resolve()
        .then(read)
        .catch(() => undefined),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
