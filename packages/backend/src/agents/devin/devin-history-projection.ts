import { statSync } from "node:fs";
import path from "node:path";
import { REMOTE_ERROR_CODES, type SubagentCatalog } from "@agentkib/runtime-protocol";
import { MAX_PAGE_BYTES, type ConversationEvent } from "../../session-events";
import { toolEventBytes } from "../../conversation-tools";
import { isHistoryJump } from "../../session-history-projection";
import { projectWorkerReports } from "../../worker-report-ledger";
import {
  buildHistoryProjection,
  historyProjectionPage,
  HistoryProjectionCache,
  HistoryProjectionCursors,
  projectionFingerprint,
  type ProjectionRequest,
  type ProjectionEvent,
} from "../../session-history-projection";
import { historyProjectionLocation } from "../../session-history-projection-location";
import { DevinSessions, type Item, type History, type Session } from "./devin-sessions";
import { columns, type Source } from "./devin-history-source";

function projectionEvidence(items: Item[]) {
  return items.map((item) => [item.id, item.node.node, item.turn, item.node.time]);
}

function reportSourceVersion(dataDir?: string) {
  if (!dataDir) return [];
  return ["executions.sqlite", "executions.sqlite-wal"].map((file) => {
    const stat = statSync(path.join(dataDir, "codex-managed", file), {
      bigint: true,
      throwIfNoEntry: false,
    });
    return stat ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String) : null;
  });
}

export function projectDevinHistory(options: {
  source: Source;
  session: Session;
  workspace: string;
  history: History;
  request: ProjectionRequest;
  secret: string;
  workspaceId: string;
  dataDir?: string;
  cache: HistoryProjectionCache;
  readHistory(branch: Session): History;
  items(history: History): Item[];
  event(item: Item): ProjectionEvent;
}) {
  const { source, session, workspace, history, request, secret, workspaceId, dataDir } = options;
  const binding = { sessionId: request.sessionId, secret, workspaceId };
  const cursors = projectionCursors(source, session, workspace, binding);
  const version = projectionFingerprint([
    source.identity,
    workspace,
    workspaceId,
    request.sessionId,
    secret,
    session.head,
    session.updated,
    reportSourceVersion(dataDir),
  ]);
  const snapshot = options.cache.read(version, () => {
    const rows = projectionChain(source, session, workspace, options.items(history), binding);
    const children = subagentHeads(source, session.id, true);
    let childPartial = children.length > 64;
    const seen = new Set(rows.map(({ item }) => item.id));
    for (const child of children.slice(0, 64)) {
      if (!child.readable || rows.length >= 20_000) {
        childPartial = true;
        continue;
      }
      const subagentId = DevinSessions.subagentId(request.sessionId, child.agent);
      const branch = { ...session, head: child.head };
      const childHistory = options.readHistory(branch);
      for (const row of projectionChain(source, branch, workspace, options.items(childHistory), {
        ...binding,
        subagentId,
      })) {
        if (seen.has(row.item.id)) continue;
        seen.add(row.item.id);
        rows.push(row);
      }
      childPartial ||= childHistory.partial;
    }
    const projection = buildHistoryProjection({
      sessionId: request.sessionId,
      version,
      count: rows.length,
      partial: history.partial,
      read: projectionEventReader(options.event, request.sessionId, rows, dataDir),
      locate: historyProjectionLocation(workspace),
    });
    if (childPartial) projection.warnings.push("subagent-history-partial");
    return projection;
  });
  return historyProjectionPage(snapshot, request, cursors);
}

export type ProjectionJump = {
  sessionId: string;
  secret: string;
  workspaceId: string;
  subagentId?: string;
};

function projectionCursors(
  source: Source,
  session: Session,
  workspace: string,
  jump: ProjectionJump,
) {
  return new HistoryProjectionCursors(
    jump.secret,
    JSON.stringify([
      source.fileIdentity,
      session.id,
      workspace,
      jump.workspaceId,
      jump.sessionId,
      jump.subagentId,
    ]),
  );
}

function projectionChain(
  source: Source,
  session: Session,
  workspace: string,
  items: Item[],
  binding: ProjectionJump,
) {
  const cursors = projectionCursors(source, session, workspace, binding);
  const evidence = projectionEvidence(items);
  const proof = projectionFingerprint(evidence);
  return items.map((item, index) => ({
    item,
    cursor: () => cursors.jump(index + 1, evidence.length, proof),
    subagentId: binding.subagentId,
  }));
}

function projectionEventReader(
  readItem: (item: Item) => ProjectionEvent,
  sessionId: string,
  rows: ReturnType<typeof projectionChain>,
  dataDir?: string,
) {
  let batch: ProjectionEvent[] = [];
  return (index: number) => {
    const offset = index % 32;
    if (!offset) {
      const slice = rows.slice(index, index + 32);
      batch = slice.map(({ item }) => readItem(item));
      const parentIndexes = slice.flatMap(({ subagentId }, at) => (subagentId ? [] : [at]));
      const result = projectWorkerReports(dataDir, sessionId, {
        events: parentIndexes.map((at) => batch[at]!.event),
      });
      parentIndexes.forEach((at, slot) => {
        batch[at]!.event = result.events[slot]!;
      });
    }
    const row = rows[index]!;
    return { ...batch[offset]!, pageCursor: row.cursor(), subagentId: row.subagentId };
  };
}

export function subagentHeads(source: Source, ref: string, verifyReadable: boolean) {
  if (!columns(source.db, "subagent_heads").has("chain_node_id")) return [];
  const chainHead =
    verifyReadable && source.history
      ? source.db.prepare("SELECT 1 FROM message_nodes WHERE session_id=? AND node_id=?")
      : undefined;
  const rows = source.db
    .prepare(
      "SELECT agent_id, chain_node_id, updated_at FROM subagent_heads WHERE session_id=? ORDER BY updated_at DESC LIMIT 65",
    )
    .all(ref);
  return rows.flatMap((row) =>
    typeof row.agent_id === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/.test(row.agent_id) &&
    typeof row.chain_node_id === "number" &&
    Number.isSafeInteger(row.chain_node_id)
      ? [
          {
            agent: row.agent_id,
            head: row.chain_node_id,
            updated: typeof row.updated_at === "number" ? row.updated_at : null,
            readable: !verifyReadable || !!chainHead?.get(ref, row.chain_node_id),
          },
        ]
      : [],
  );
}

export function devinHistoryEventPage(
  source: Source,
  session: Session,
  workspace: string,
  items: Item[],
  partial: boolean,
  cursor: string | null,
  limit: number,
  jump: ProjectionJump | undefined,
  read: (item: Item) => ConversationEvent,
) {
  const cursorPrefix = "devin-v1:";
  let end = items.length;
  if (isHistoryJump(cursor)) {
    if (!jump) throw new Error(REMOTE_ERROR_CODES.historySourceStale);
    end = projectionCursors(source, session, workspace, jump).readJump(
      cursor,
      projectionEvidence(items),
    );
  } else if (cursor !== null) {
    if (!cursor.startsWith(cursorPrefix)) throw new Error("Invalid Devin history cursor");
    end = items.findIndex((item) => item.id === cursor.slice(cursorPrefix.length));
    if (end < 0) throw new Error("Devin history changed while it was being read");
  }
  const slice = items.slice(Math.max(0, end - Math.min(100, Math.max(1, limit))), end);
  const events: ConversationEvent[] = [];
  let bytes = 0;
  let start = end;
  // Fill from the newest item back, within the page budget; a page keeps at least one item.
  for (let index = slice.length - 1; index >= 0; index--) {
    const event = read(slice[index]!);
    bytes += Buffer.byteLength(event.content ?? "") + toolEventBytes(event) + 256;
    if (events.length && bytes > MAX_PAGE_BYTES) break;
    events.unshift(event);
    start = end - events.length;
  }
  return {
    events,
    next_cursor: start > 0 ? `${cursorPrefix}${items[start]!.id}` : null,
    warnings: partial ? ["DEVIN_HISTORY_PARTIAL"] : [],
  };
}

export function projectDevinSubagentCatalog(
  sessionId: string,
  heads: ReturnType<typeof subagentHeads>,
  read: (head: number) => { events: readonly ConversationEvent[] },
  verifyReadable: boolean,
): SubagentCatalog {
  const agents: SubagentCatalog["agents"] = heads.slice(0, 64).map((head) => {
    let name = "Devin";
    let readable = head.readable;
    if (readable) {
      try {
        const page = read(head.head);
        const task = page.events.find((event) => event.kind === "user-message")?.content;
        const line = task
          ?.split("\n")
          .find((value) => value.trim())
          ?.trim();
        if (line) name = line.length > 80 ? `${line.slice(0, 79)}…` : line;
      } catch {
        // Keep the child listed so opening it can explain the failure.
        readable = !verifyReadable;
      }
    }
    return {
      id: DevinSessions.subagentId(sessionId, head.agent),
      name,
      agent: "devin",
      // Devin does not record whether a subagent is still running.
      status: "unknown",
      ...(head.updated !== null ? { updatedAt: new Date(head.updated * 1000).toISOString() } : {}),
      readable,
    };
  });
  return { version: 1, sessionId, agents, truncated: heads.length > 64 };
}
