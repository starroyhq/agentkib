import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { catalogClaudeTranscripts } from "./claude-sessions";
import {
  claudeHistoryReadError,
  readClaudeHistorySource,
} from "../../sessions/claude-history-errors";
import { lstat } from "node:fs/promises";
import { sessionLogIdentity } from "../../session-log-reader";
import { readClaudeDocument } from "../../session-document-providers";
import {
  withSessionDirectory,
  type SessionHistoryContext,
  type SessionHistoryProvider,
} from "../../sessions/history-provider";

export function createClaudeHistoryReader({
  claude,
  nativeHistory,
  store,
  paging,
  imageScope,
  verifiedClaudeImageSource,
  verifiedClaudeNativeSource,
}: SessionHistoryContext): SessionHistoryProvider {
  return {
    sourceOwnerChangedReason: REMOTE_ERROR_CODES.historySourceOwnerChanged,
    list(workspace) {
      const listing = claude.list(workspace);
      return {
        sessions: listing.sessions.map(withSessionDirectory),
        incomplete: listing.incomplete,
      };
    },
    catalogListing(paths) {
      if (!paths) {
        const listing = claude.list(null);
        return {
          sessions: listing.sessions.map(withSessionDirectory),
          incomplete: listing.incomplete,
          retainUnobservedTitles: true,
        };
      }
      const projects = claude.projects();
      return nativeHistory
        ? nativeHistory.read("claude-catalog-transcripts", [projects, paths])
        : catalogClaudeTranscripts(projects, paths);
    },
    resolve(id, workspace) {
      const matches = (nativeRef: string) => store.id("claude-code", nativeRef) === id;
      const hint = store.nativeRefHint?.(id);
      const source = claude.historySource(
        hint ? (nativeRef) => nativeRef.toLowerCase() === hint.toLowerCase() : matches,
        workspace,
        () => {
          const target = claude.targetedSource(hint ?? matches, workspace);
          if (target && matches(target.session.native_ref)) return target;
          return claude.list(workspace).sessions.find(({ session }) => matches(session.native_ref));
        },
      );
      readClaudeHistorySource(() => claude.verifyIndexedHistory(source, workspace));
      return { native: withSessionDirectory(source), workspace, transcript: source.transcript };
    },
    imageSource: verifiedClaudeImageSource,
    nativeWorkspaceSource: verifiedClaudeNativeSource,
    async events({ native, workspace, offset, count, transcript, retain, imageScanBudget }) {
      const matches = (ref: string) => ref === native.native_ref;
      const file =
        transcript ??
        claude.historySource(matches, workspace, () =>
          claude.list(workspace).sessions.find(({ session }) => matches(session.native_ref)),
        ).transcript;
      const before = await lstat(file, { bigint: true }).catch((error: unknown) => {
        throw claudeHistoryReadError(error);
      });
      const verifySource = async () => {
        const after = await lstat(file, { bigint: true }).catch((error: unknown) => {
          const reason = claudeHistoryReadError(error);
          if (reason instanceof Error && reason.message === REMOTE_ERROR_CODES.historyReadMissing)
            return undefined;
          throw reason;
        });
        if (!after || sessionLogIdentity(after) !== sessionLogIdentity(before))
          throw new Error(
            offset === null
              ? REMOTE_ERROR_CODES.historySourceChanged
              : REMOTE_ERROR_CODES.transcriptCursorStale,
          );
      };
      const page = await paging
        .readTranscript(
          file,
          offset,
          count,
          "claude-code",
          { workspace, cwd: native.cwd ?? workspace },
          retain,
          imageScope(native, workspace),
          imageScanBudget,
          native.sidechain ? undefined : native.native_ref,
          claudeHistoryReadError,
        )
        .catch(async (error: unknown) => {
          if (
            error instanceof Error &&
            error.message === REMOTE_ERROR_CODES.transcriptCursorStale &&
            offset === null
          )
            await verifySource();
          throw claudeHistoryReadError(error);
        });
      await verifySource();
      if (
        offset === null &&
        page.events.length === 0 &&
        page.next_cursor === null &&
        page.warnings.includes("TRANSCRIPT_DAMAGED_LINES")
      )
        throw new Error(REMOTE_ERROR_CODES.transcriptUnreadable);
      return page;
    },
    image({ native, workspace, imageId, transcript }) {
      if (!transcript) throw new Error(REMOTE_ERROR_CODES.sessionImageUnavailable);
      return paging.image(transcript, imageId, imageScope(native, workspace));
    },
    document({ native, summary, transcript, options }) {
      if (!transcript) throw new Error(REMOTE_ERROR_CODES.historyReadMissing);
      return readClaudeHistorySource(() =>
        readClaudeDocument(
          summary as Parameters<typeof readClaudeDocument>[0],
          transcript,
          native.sidechain,
          options,
        ),
      );
    },
    subagentParent({ native, workspace, transcript }, sessionId) {
      return {
        sessionId,
        nativeId: native.native_ref,
        workspace,
        transcript,
        agent: "claude-code",
      };
    },
  };
}
