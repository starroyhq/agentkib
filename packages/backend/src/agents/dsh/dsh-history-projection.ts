import { REMOTE_ERROR_CODES as errors } from "@agentkib/runtime-protocol";
import type { ConversationEventPage } from "../../session-events";
import {
  buildHistoryProjection,
  historyProjectionCache,
  historyProjectionPage,
  HistoryProjectionCursors,
  projectionFingerprint,
  type ProjectionRequest,
} from "../../session-history-projection";
import { historyProjectionLocation } from "../../session-history-projection-location";
import { projectWorkerReports } from "../../worker-report-ledger";
import { CURSOR_PREFIX, dshConversationEvents } from "./dsh-bridge";
import { collectDshProjectionTools } from "./dsh-history-projection-tools";
import { localDshHistoryWindow, scanLocalDshHistory } from "./dsh-local-history";
import { dshSessionDirectory } from "./dsh-writer";

type DshProjectionSource = {
  home: string;
  nativeId: string;
  cwd: string;
  workspace: string;
  workspaceId: string;
  secret: string;
};

async function verifiedLog(
  source: DshProjectionSource,
  observe?: Parameters<typeof scanLocalDshHistory>[3],
) {
  const { home, nativeId, cwd } = source;
  const directory = dshSessionDirectory(nativeId, cwd, home);
  return directory ? scanLocalDshHistory(directory, nativeId, cwd, observe) : null;
}

function sourceBinding(source: DshProjectionSource, fileIdentity: unknown, sessionId: string) {
  const { home, nativeId, cwd, workspace, workspaceId } = source;
  return JSON.stringify([home, nativeId, cwd, workspace, workspaceId, fileIdentity, sessionId]);
}

export async function projectDshHistory(
  options: DshProjectionSource & { request: ProjectionRequest; dataDir?: string },
) {
  const { request, workspace } = options;
  const { sessionId } = request;
  const tools = collectDshProjectionTools(options);
  const log = await verifiedLog(options, tools.observe);
  if (!log) throw new Error(errors.historyProjectionUnavailable);
  const binding = sourceBinding(options, log.fileIdentity, sessionId);
  const proof = projectionFingerprint(log.evidence);
  const cursors = new HistoryProjectionCursors(options.secret, binding);
  const { events } = projectWorkerReports(options.dataDir, sessionId, {
    events: dshConversationEvents(log.records),
  });
  const version = projectionFingerprint([
    [binding, options.secret, proof, log.partial, tools.partial()],
    ...events.flatMap((event) => event.worker_reports?.parts ?? []),
  ]);
  const snapshot = historyProjectionCache.read(version, () => {
    const positions = new Map(log.evidence.map(([seq], index) => [seq, index + 1]));
    const toolPositions = new Map<string, number>();
    for (const record of log.records) {
      if (record.kind === "tool-call" || record.kind === "tool-result")
        toolPositions.set(`dsh-tool:${record.callId}`, record.seq);
    }
    const anchored = events.flatMap((event) => {
      const tool = tools.mapped.get(event.id);
      const seq =
        event.kind === "tool-summary"
          ? toolPositions.get(event.id)
          : /^dsh:\d+$/.test(event.id)
            ? Number(event.id.slice("dsh:".length))
            : undefined;
      const position = seq === undefined ? undefined : positions.get(seq);
      if (position === undefined) return [];
      const matched = tool?.seq === seq && event.tool_status === "completed";
      return [
        {
          event:
            event.kind === "tool-summary"
              ? {
                  ...event,
                  tool: matched ? tool?.tool : tool?.tool && { kind: tool.tool.kind },
                  content: matched ? (tool?.links?.join("\n") ?? null) : null,
                }
              : event,
          query: matched ? tool?.query : undefined,
          editConfirmed: matched ? tool?.editConfirmed : undefined,
          coverageReduced:
            tool?.coverageReduced ||
            Boolean(!matched && (tool?.editConfirmed || tool?.links || tool?.query)),
          pageCursor: cursors.jump(position, log.evidence.length, proof),
        },
      ];
    });
    return buildHistoryProjection({
      sessionId,
      version,
      count: anchored.length,
      partial: log.partial || tools.partial() || anchored.length !== events.length,
      read: (index) => anchored[index]!,
      locate: historyProjectionLocation(workspace),
    });
  });
  return historyProjectionPage(snapshot, request, cursors);
}

export async function readDshProjectionJump(
  options: DshProjectionSource & { sessionId: string; cursor: string; limit: number },
): Promise<ConversationEventPage> {
  const log = await verifiedLog(options);
  if (!log) throw new Error(errors.historySourceStale);
  const binding = sourceBinding(options, log.fileIdentity, options.sessionId);
  const cursors = new HistoryProjectionCursors(options.secret, binding);
  const position = cursors.readJump(options.cursor, log.evidence);
  const seq = log.evidence[position - 1]![0];
  const page = localDshHistoryWindow(log.records, seq, options.limit);
  if (!page.records.some((record) => record.seq === seq))
    throw new Error(errors.historySourceStale);
  return {
    events: dshConversationEvents(page.records),
    next_cursor: page.nextBefore === null ? null : `${CURSOR_PREFIX}${page.nextBefore}`,
    warnings: [],
  };
}
