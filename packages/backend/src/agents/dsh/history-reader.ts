import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { handoffActive, handoffCheckpoint } from "../../handoff-work";
import type {
  HistoryProjectionSource,
  SessionHistoryContext,
  SessionHistoryProvider,
} from "../../sessions/history-provider";
import { dshHome } from "./dsh-managed-runtime";

export function createDshHistoryReader({
  dsh,
  environment,
  nativeHistory,
  resolveSession,
  store,
}: SessionHistoryContext): SessionHistoryProvider {
  const home = dshHome({ ...process.env, ...environment });
  const localProjection = process.platform === "darwin" || process.platform === "linux";
  const projectionInput = (source: HistoryProjectionSource, unavailable: string) => {
    if (!source.native.cwd) throw new Error(unavailable);
    return {
      home,
      nativeId: source.native.native_ref,
      cwd: source.native.cwd,
      workspace: source.workspace,
      workspaceId: source.workspaceId,
      secret: source.secret,
      dataDir: source.dataDir,
    };
  };
  return {
    projection:
      dsh && nativeHistory && localProjection
        ? {
            page: (source, request) =>
              nativeHistory.projectHistory("dsh-historyProjection", {
                ...projectionInput(source, REMOTE_ERROR_CODES.historyProjectionUnavailable),
                request,
              }),
            jump: (source) =>
              nativeHistory.read("dsh-historyJump", {
                ...projectionInput(source, REMOTE_ERROR_CODES.historySourceStale),
                sessionId: source.sessionId,
                cursor: source.cursor,
                limit: source.limit,
              }),
          }
        : undefined,
    // Workers without a bridge list nothing rather than a stale or partial set.
    list: (workspace) => (dsh ? dsh.list(workspace) : { sessions: [], incomplete: false }),
    events: ({ native, offset, count }) => {
      if (!dsh) throw new Error("Conversation provider is unavailable");
      return dsh.events(native.native_ref, offset, count);
    },
    image: ({ native, imageId }) => {
      if (!dsh) throw new Error(REMOTE_ERROR_CODES.sessionImageUnavailable);
      return dsh.image(native.native_ref, imageId);
    },
    async hostDocument(sessionId, summary, options) {
      if (!dsh) throw new Error("Conversation provider is unavailable");
      const { native } = await resolveSession(sessionId);
      const document = await dsh.document(
        native.native_ref,
        {
          agent: "deepseek-harness",
          workspace_id: summary.workspace_id,
          title: summary.title,
          created_at: summary.created_at,
          updated_at: summary.updated_at,
          git_branch: summary.git_branch,
        },
        options,
      );
      if (handoffActive()) {
        handoffCheckpoint();
        if (JSON.stringify(store.get(sessionId)) !== JSON.stringify(summary))
          throw new Error("Conversation ownership changed while reading history");
      }
      return document;
    },
  };
}
