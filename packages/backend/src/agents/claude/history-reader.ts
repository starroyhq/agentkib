import {
  claudeTranscriptReadBytes,
  claudeTranscriptReadUnstable,
} from "../../sessions/claude-read-scope";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { catalogClaudeTranscripts } from "./claude-sessions";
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
      const matches = (source: { session: { native_ref: string } }) =>
        store.id("claude-code", source.session.native_ref) === id;
      const hint = store.nativeRefHint?.(id);
      const target = claude.targetedSource(
        hint ?? ((nativeRef) => store.id("claude-code", nativeRef) === id),
        workspace,
      );
      const source =
        (target && matches(target) ? target : undefined) ??
        claude.list(workspace).sessions.find(matches);
      return source
        ? { native: withSessionDirectory(source), workspace, transcript: source.transcript }
        : undefined;
    },
    imageSource: verifiedClaudeImageSource,
    nativeWorkspaceSource: verifiedClaudeNativeSource,
    events({ native, workspace, offset, count, transcript, retain, imageScanBudget }) {
      let file = transcript;
      if (!file) {
        const source = claude
          .list(null)
          .sessions.find((value) => value.session.native_ref === native.native_ref);
        if (!source) throw new Error("Claude session is no longer available");
        file = source.transcript;
      }
      if (claudeTranscriptReadUnstable(file))
        throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
      return paging.readTranscript(
        file,
        offset,
        count,
        "claude-code",
        {
          workspace,
          cwd: native.cwd ?? workspace,
          claudeSourceReadBytes: offset === null ? claudeTranscriptReadBytes(file) : undefined,
        },
        retain,
        imageScope(native, workspace),
        imageScanBudget,
        native.sidechain ? undefined : native.native_ref,
      );
    },
    image({ native, workspace, imageId, transcript }) {
      if (!transcript) throw new Error(REMOTE_ERROR_CODES.sessionImageUnavailable);
      return paging.image(transcript, imageId, imageScope(native, workspace));
    },
    document({ native, summary, transcript, options }) {
      if (!transcript) throw new Error("Claude session is no longer available");
      return readClaudeDocument(
        summary as Parameters<typeof readClaudeDocument>[0],
        transcript,
        native.sidechain,
        options,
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
