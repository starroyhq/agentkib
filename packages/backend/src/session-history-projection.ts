import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  REMOTE_ERROR_CODES as errors,
  REMOTE_SESSION_HISTORY_PROJECTION_CONTRACT as contract,
  SESSION_HISTORY_LIMITS,
  type HistoryOutlineItem,
  type HistoryOutlinePage,
  type HistoryProjectionFeatures,
  type HistorySummaryChangeGroup,
  type HistorySummaryFile,
  type HistorySummaryPage,
  type HistorySummarySource,
  type WorkerReportPart,
} from "@agentkib/runtime-protocol";
import type { ConversationEvent } from "./session-events";
import { redactToolText } from "./conversation-tools";

export type ProjectionRequest =
  | { operation: "history-outline"; sessionId: string; cursor?: string }
  | {
      operation: "history-summary";
      sessionId: string;
      cursor?: string;
      section?: "changes" | "sources";
    };

export const historyProjectionFeatures = {
  [contract.outline.feature]: { available: true },
  [contract.summary.features.changes]: { available: true },
  [contract.summary.features.sources]: { available: true },
} satisfies HistoryProjectionFeatures;

const unavailable = { available: false, reason: errors.historyProjectionUnavailable } as const;
export const unavailableHistoryProjectionFeatures = {
  [contract.outline.feature]: unavailable,
  [contract.summary.features.changes]: unavailable,
  [contract.summary.features.sources]: unavailable,
} satisfies HistoryProjectionFeatures;

export function parseProjectionRequest(value: Record<string, unknown>): ProjectionRequest {
  const { operation, sessionId, cursor, section } = value;
  if (typeof sessionId !== "string" || !sessionId || sessionId.length > 256)
    throw new Error(errors.invalidRequestDetail);
  if (
    cursor !== undefined &&
    (typeof cursor !== "string" || !cursor || Buffer.byteLength(cursor) > cursorLimit)
  )
    throw new Error(errors.transcriptCursorInvalid);
  if (operation === "history-outline" && section === undefined)
    return { operation, sessionId, cursor };
  if (
    operation === "history-summary" &&
    (section === "changes" ||
      section === "sources" ||
      (section === undefined && cursor === undefined))
  )
    return { operation, sessionId, cursor, section };
  throw new Error(errors.invalidRequestDetail);
}

const pagePrefix = "hp1-";
const jumpPrefix = contract.jumpCursorPrefix;
const cursorLimit = contract.cursorBytes;
const rowLimit = contract.pageRows;
const copyLimit = 16 * 1024 * 1024;
const itemLimit = 20_000;

export function isHistoryProjection(operation: unknown) {
  return operation === "history-outline" || operation === "history-summary";
}

export function isHistoryJump(cursor: unknown): cursor is `${typeof jumpPrefix}${string}` {
  return typeof cursor === "string" && cursor.startsWith(jumpPrefix);
}

export function projectionFingerprint(rows: readonly unknown[]): string {
  const hash = createHash("sha256");
  for (const row of rows) hash.update(JSON.stringify(row) + "\n");
  return hash.digest("base64url");
}

type Snapshot = Pick<HistoryOutlinePage, "complete" | "warnings" | "historyVersion"> & {
  items: HistoryOutlineItem[];
  changes: HistorySummaryChangeGroup[];
  sources: HistorySummarySource[];
};

type Cursor = [number, number, string] | [number, string, string];
export class HistoryProjectionCursors {
  constructor(
    private readonly secret: string,
    private readonly binding: string,
  ) {}

  #seal(prefix: string, fields: Cursor): string {
    const body = Buffer.from(JSON.stringify(fields)).toString("base64url");
    return prefix + body + "." + this.#tag(prefix, body).toString("base64url");
  }

  #tag(prefix: string, body: string) {
    return createHmac("sha256", this.secret)
      .update(JSON.stringify([prefix, this.binding, body]))
      .digest();
  }

  #open(prefix: string, cursor: string): unknown[] {
    const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(cursor.slice(prefix.length));
    if (!cursor.startsWith(prefix) || Buffer.byteLength(cursor) > cursorLimit || !match)
      throw new Error(errors.transcriptCursorInvalid);
    let result: unknown;
    try {
      result = JSON.parse(Buffer.from(match[1]!, "base64url").toString());
    } catch {
      throw new Error(errors.transcriptCursorInvalid);
    }
    if (!Array.isArray(result) || result.length !== 3)
      throw new Error(errors.transcriptCursorInvalid);
    const [position, second, third] = result;
    const fingerprint = /^[A-Za-z0-9_-]{43}$/u;
    const coordinates =
      prefix === jumpPrefix
        ? Number.isSafeInteger(second) && second >= position && fingerprint.test(third)
        : typeof second === "string" &&
          fingerprint.test(second) &&
          (third === "outline" || third === "changes" || third === "sources");
    if (
      !Number.isSafeInteger(position) ||
      position < (prefix === jumpPrefix ? 1 : 0) ||
      typeof third !== "string" ||
      !coordinates
    )
      throw new Error(errors.transcriptCursorInvalid);
    if (!timingSafeEqual(this.#tag(prefix, match[1]!), Buffer.from(match[2]!, "base64url")))
      throw new Error(errors.historySourceStale);
    return result;
  }

  jump(end: number, count: number, proof: string) {
    return this.#seal(jumpPrefix, [end, count, proof]);
  }

  readJump(cursor: string, evidence: readonly unknown[]) {
    const [end, count, proof] = this.#open(jumpPrefix, cursor) as [number, number, string];
    if (
      end < 1 ||
      end > count ||
      count > evidence.length ||
      proof !== projectionFingerprint(evidence.slice(0, count))
    )
      throw new Error(errors.historySourceStale);
    return end;
  }

  page(start: number, version: string, section: string) {
    return this.#seal(pagePrefix, [start, version, section]);
  }

  readPage(cursor: string | undefined, version: string, section: string) {
    if (!cursor) return 0;
    const [start, expected, kind] = this.#open(pagePrefix, cursor) as [number, string, string];
    if (expected !== version || kind !== section) throw new Error(errors.historySourceStale);
    return start;
  }
}

function preview(text: string, { lines, characters }: { lines: number; characters: number }) {
  const visible = redactToolText(text).replace(/[\p{Cc}\p{Bidi_Control}]/gu, (char) =>
    char === "\n" || char === "\t" ? char : "",
  );
  return [...visible.split("\n").slice(0, lines).join("\n").trim()].slice(0, characters).join("");
}

function linkTargets(text: string) {
  const links = text.match(/https?:\/\/[^\s<>"`]+/giu) ?? [];
  return [...new Set(links.map((link) => link.replace(/[)\]，。.,;]+$/u, "")))];
}

function cleanUrl(input: string) {
  if (input.length > 1024) return;
  try {
    const url = new URL(input);
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    // Keep the same token masking as tool text, including sensitive path components.
    return redactToolText(url.toString());
  } catch {
    return;
  }
}

export type ProjectionEvent = {
  event: ConversationEvent;
  editConfirmed?: boolean;
  query?: string;
  url?: string;
  coverageReduced?: boolean;
  subagentId?: string;
};

type Location = Pick<HistorySummaryChangeGroup, "root" | "branch" | "rootStatus"> & {
  path: string;
};

type OutlineReportGroup = {
  row: Extract<HistoryOutlineItem, { kind: "report" }>;
  parts: WorkerReportPart[];
};

function outlineReport(parts: readonly WorkerReportPart[]): OutlineReportGroup["row"]["report"] {
  const first = [...parts].sort(
    (a, b) =>
      Number(b.requiresUser) - Number(a.requiresUser) ||
      Date.parse(a.occurredAt) - Date.parse(b.occurredAt),
  )[0]!;
  return {
    workerName: preview(first.workerName, contract.outline.userPreview),
    kind: first.kind,
    requiresUser: first.requiresUser,
    count: parts.length,
    ...(first.outcome && { outcome: first.outcome }),
  };
}

export function buildHistoryProjection(options: {
  sessionId: string;
  version: string;
  count: number;
  partial: boolean;
  read(index: number): ProjectionEvent & { pageCursor: string };
  locate(path: string): Location | undefined;
}): Snapshot {
  const { sessionId, version, count } = options;
  const warnings = new Set<Snapshot["warnings"][number]>();
  const items: HistoryOutlineItem[] = [],
    sources: HistorySummarySource[] = [];
  const turns = new Map<string, HistoryOutlineItem>();
  const groups = new Map<
    string,
    { group: HistorySummaryChangeGroup; files: Map<string, HistorySummaryFile> }
  >();
  const seen = new Set<string>();
  let reportGroup: OutlineReportGroup | undefined;
  const closeReport = () => {
    if (reportGroup) reportGroup.row.report = outlineReport(reportGroup.parts);
    reportGroup = undefined;
  };
  let bytes = 0,
    index = 0;
  for (; index < Math.min(count, itemLimit); index++) {
    const { event, editConfirmed, query, url, coverageReduced, subagentId, pageCursor } =
      options.read(index);
    bytes += Buffer.byteLength(JSON.stringify(event));
    if (bytes > copyLimit) break;
    if (coverageReduced) warnings.add("source-records-partial");
    const key = event.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const anchor = { sessionId, eventId: event.id, pageCursor, ...(subagentId && { subagentId }) };
    const parts =
      event.kind === "user-message" && !subagentId ? (event.worker_reports?.parts ?? []) : [];
    if (!parts.length) closeReport();
    if (event.kind === "user-message" && !subagentId) {
      const fields = {
        eventId: event.id,
        turnId: event.turn_id ?? null,
        timestamp: event.timestamp ?? null,
        pageCursor,
      };
      let row: HistoryOutlineItem;
      if (reportGroup) {
        reportGroup.parts.push(...parts);
        row = reportGroup.row;
      } else if (parts.length) {
        row = { ...fields, kind: "report", report: outlineReport(parts) };
        reportGroup = { row, parts: [...parts] };
        items.push(row);
      } else {
        const userText =
          event.content?.trim() || event.attachments?.[0]?.name || event.images?.[0]?.name || "";
        row = {
          ...fields,
          kind: "user",
          userPreview: preview(userText, contract.outline.userPreview),
        };
        items.push(row);
      }
      if (event.turn_id) turns.set(event.turn_id, row);
    }
    if (
      event.kind === "agent-message" &&
      !subagentId &&
      event.turn_id &&
      event.message_phase !== "commentary" &&
      !event.claude_update_summary &&
      !event.cli_output &&
      !event.questionnaire &&
      event.content
    ) {
      const row = turns.get(event.turn_id);
      if (row) {
        const reply = row.assistantPreview
          ? `${row.assistantPreview}
${event.content}`
          : event.content;
        row.assistantPreview = preview(reply, contract.outline.assistantPreview);
      }
    }
    if (!subagentId) {
      for (const [imageIndex, image] of (event.images ?? []).entries())
        sources.push({
          kind: "image",
          title: preview(image.name ?? "", contract.outline.userPreview),
          imageIndex,
          anchor,
        });
      for (const link of new Set([
        ...linkTargets(event.worker_reports ? "" : (event.content ?? "")),
        ...(url ? [url] : []),
      ])) {
        const target = cleanUrl(link);
        if (target) sources.push({ kind: "link", title: target, url: target, anchor });
      }
      if (query) {
        const title = preview(query, contract.outline.userPreview);
        if (title) sources.push({ kind: "search", title, anchor });
      }
    }
    const tool = event.tool;
    if (tool?.kind === "execute") warnings.add("shell-edits-untracked");
    if (!tool || !["edit", "move", "delete"].includes(tool.kind)) continue;
    const diffs = tool.content?.filter((entry) => entry.type === "diff") ?? [];
    if (editConfirmed !== true) {
      if (event.tool_status !== "failed") warnings.add("edit-result-unverified");
      continue;
    }
    if (diffs.length === 0 && tool.kind === "delete") {
      // A confirmed deletion can have a path but no saved original contents.
      for (const { path } of tool.locations ?? [])
        diffs.push({ type: "diff", path, change: "delete", added: 0, removed: 0 });
    }
    if (diffs.length === 0) warnings.add("edit-result-unverified");
    for (const diff of diffs) {
      const location = options.locate(diff.move_path ?? diff.path);
      if (!location) {
        warnings.add("history-partial");
        continue;
      }
      const { root, branch, path, rootStatus } = location;
      const id = projectionFingerprint([[root, branch, rootStatus]]);
      let stored = groups.get(id);
      if (!stored) {
        stored = {
          group: {
            id,
            root,
            branch,
            ...(rootStatus && { rootStatus }),
            files: 0,
            added: 0,
            removed: 0,
            fileRows: [],
          },
          files: new Map(),
        };
        groups.set(id, stored);
      }
      const { group, files } = stored;
      const previousLocation = diff.move_path ? options.locate(diff.path) : undefined;
      const previous =
        previousLocation?.root === root ? files.get(previousLocation.path) : undefined;
      if (previousLocation && previous) files.delete(previousLocation.path);
      const file = files.get(path) ??
        previous ?? {
          path,
          added: 0,
          removed: 0,
          sessions: [],
          anchor,
        };
      if (previous && file !== previous) {
        file.added += previous.added;
        file.removed += previous.removed;
        file.sessions.push(
          ...previous.sessions.filter(
            (old) => !file.sessions.some((owner) => owner.subagentId === old.subagentId),
          ),
        );
      }
      file.path = path;
      if (diff.change === "delete") file.deleted = true;
      else delete file.deleted;
      if (!file.sessions.some((owner) => owner.subagentId === subagentId))
        file.sessions.push({ sessionId, ...(subagentId && { subagentId }) });
      file.added += diff.added;
      file.removed += diff.removed;
      group.added += diff.added;
      group.removed += diff.removed;
      files.set(path, file);
    }
  }
  closeReport();
  if (index < count) warnings.add("scan-budget-exceeded");
  if (options.partial) warnings.add("history-partial");
  const changes = [...groups.values()].map(({ group, files }) => ({
    ...group,
    files: files.size,
    fileRows: [...files.values()],
  }));
  return {
    items,
    changes,
    sources,
    complete: index === count && !options.partial,
    warnings: [...warnings],
    historyVersion: version,
  };
}

export class HistoryProjectionCache {
  #entries = new Map<string, { snapshot: Snapshot; bytes: number }>();
  #bytes = 0;

  read(key: string, load: () => Snapshot) {
    const cached = this.#entries.get(key);
    if (cached) {
      this.#entries.delete(key);
      this.#entries.set(key, cached);
      return cached.snapshot;
    }
    const snapshot = load();
    const bytes = Buffer.byteLength(JSON.stringify(snapshot));
    const limit = 64 * 1024 * 1024;
    if (bytes > limit) return snapshot;
    this.#entries.set(key, { snapshot, bytes });
    this.#bytes += bytes;
    while (this.#bytes > limit || this.#entries.size > 32) {
      const oldest = this.#entries.keys().next().value!;
      this.#bytes -= this.#entries.get(oldest)!.bytes;
      this.#entries.delete(oldest);
    }
    return snapshot;
  }
}

export const historyProjectionCache = new HistoryProjectionCache();

export function historyProjectionPage(
  snapshot: Snapshot,
  request: ProjectionRequest,
  cursors: HistoryProjectionCursors,
) {
  const { historyVersion, complete, warnings, items, changes, sources } = snapshot;
  const common = { historyVersion, complete, warnings };
  const section = request.operation === "history-outline" ? "outline" : (request.section ?? "both");
  const start = cursors.readPage(request.cursor, historyVersion, section);
  const files = changes.flatMap((group) => group.fileRows.map((file) => ({ group, file })));
  const build = (limit: number): HistoryOutlinePage | HistorySummaryPage => {
    if (section === "outline") {
      const rows = items.slice(start, start + limit);
      const next = start + rows.length;
      return {
        ...common,
        items: rows,
        nextCursor: next < items.length ? cursors.page(next, historyVersion, section) : null,
      };
    }
    const selection =
      section === "sources"
        ? []
        : files.slice(start, start + (section === "both" ? Math.ceil(limit / 2) : limit));
    const groups: HistorySummaryChangeGroup[] = [];
    for (const { group, file } of selection) {
      if (groups.at(-1)?.id !== group.id) groups.push({ ...group, fileRows: [] });
      groups.at(-1)!.fileRows.push(file);
    }
    const nextFile = start + selection.length;
    const nextSourceStart = section === "sources" ? start : 0;
    const sourceRows =
      section === "changes"
        ? []
        : sources.slice(nextSourceStart, nextSourceStart + limit - selection.length);
    const nextSource = nextSourceStart + sourceRows.length;
    const changePage = {
      available: true as const,
      rows: groups,
      total: new Set(files.map(({ group, file }) => JSON.stringify([group.root, file.path]))).size,
      nextCursor:
        nextFile < files.length ? cursors.page(nextFile, historyVersion, "changes") : null,
    };
    const sourcePage = {
      available: true as const,
      rows: sourceRows,
      total: sources.length,
      nextCursor:
        nextSource < sources.length ? cursors.page(nextSource, historyVersion, "sources") : null,
    };
    if (section === "changes") return { ...common, changes: changePage };
    if (section === "sources") return { ...common, sources: sourcePage };
    return { ...common, changes: changePage, sources: sourcePage };
  };
  for (let limit: number = rowLimit; limit > 0; limit = Math.floor(limit / 2)) {
    const page = build(limit);
    if (Buffer.byteLength(JSON.stringify(page)) <= SESSION_HISTORY_LIMITS.pageBytes) return page;
  }
  throw new Error(errors.historyProjectionUnavailable);
}
