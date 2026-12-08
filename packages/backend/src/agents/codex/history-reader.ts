import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { lstatSync } from "node:fs";
import type { SessionCollection } from "@agentkib/runtime-protocol";
import { within } from "../../files";
import { readManagedEventIdentities } from "../../managed-ledger";
import type { ConversationEvent } from "../../session-events";
import { canonicalize, pathIdentity } from "../../paths";
import { readCodexDocument } from "../../session-document-providers";
import { currentTask } from "../../task-executor";
import {
  withSessionDirectory,
  type SessionHistoryContext,
  type SessionHistoryProvider,
} from "../../sessions/history-provider";
import { codexRollouts } from "./codex-rollout-files";

async function withPlainRollout<T>(
  file: string,
  read: (plain: string) => T | Promise<T>,
): Promise<T> {
  const task = currentTask();
  task?.checkpoint();
  const plain = await codexRollouts.plain(file, task?.signal);
  task?.checkpoint();
  return read(plain);
}

/** Keep the rollout's content and metadata, projecting only a verified managed ID. */
export function projectManagedCodexHistory(
  dataDir: string,
  sessionId: string,
  rows: ConversationEvent[],
) {
  const candidates = rows.flatMap(({ codexManagedMessage }) =>
    codexManagedMessage ? [codexManagedMessage.itemId] : [],
  );
  const managed = candidates.length
    ? new Map(
        readManagedEventIdentities(dataDir, sessionId, candidates).map((row) => [
          row.event_id,
          row,
        ]),
      )
    : undefined;
  return rows.map(({ codexManagedMessage, ...event }) => {
    if (!codexManagedMessage || codexManagedMessage.turnId !== event.turn_id) return event;
    const identity = managed?.get(codexManagedMessage.itemId);
    return identity?.turn_id === event.turn_id && identity?.kind === event.kind
      ? { ...event, id: identity.event_id }
      : event;
  });
}

export function createCodexHistoryReader({
  codex,
  nativeHistory,
  store,
  paging,
  imageScope,
  codexRefHint,
  verifiedCodexControlDirectory,
  verifiedCodexSubagentParent,
}: SessionHistoryContext): SessionHistoryProvider {
  async function indexedSource(
    id: string,
    workspace: string | null,
    collection?: SessionCollection,
  ) {
    const matches = (nativeRef: string) => store.id("codex", nativeRef) === id;
    const hint =
      store.nativeRefHint?.(id) ?? codex.knownIndexedRef(id) ?? (await codexRefHint?.(id));
    const source = codex
      .list(workspace, {
        ...(collection === undefined ? {} : { collection }),
        nativeRef: hint,
        matches,
      })
      .sessions.find(
        (candidate) =>
          (collection === undefined || candidate.collection === collection) &&
          matches(candidate.session.native_ref),
      );
    if (source) codex.rememberIndexedRef(id, source.session.native_ref);
    return source;
  }

  return {
    list(workspace, matches) {
      const listing = codex.list(workspace, { matches });
      return {
        sessions: listing.sessions.map(withSessionDirectory),
        incomplete: listing.incomplete,
      };
    },
    catalogListing() {
      const listing = codex.list(null);
      return {
        sessions: listing.sessions.map((source) => ({
          ...withSessionDirectory(source),
          collection: source.collection,
        })),
        incomplete: listing.incomplete,
      };
    },
    observeCatalog: nativeHistory
      ? (generation, workspaces, sweep) => {
          const { HOME, USERPROFILE, TMPDIR, TEMP, TMP } = codex.environment;
          const environment = { CODEX_HOME: codex.home(), HOME, USERPROFILE, TMPDIR, TEMP, TMP };
          return nativeHistory.observeCodexCatalog({
            generation: JSON.stringify([generation, environment, workspaces]),
            environment,
            workspaces,
            sweep,
          });
        }
      : undefined,
    listCollection(collection, matches) {
      const listing = codex.list(null, { collection, matches });
      return {
        sessions: listing.sessions.map(withSessionDirectory),
        incomplete: listing.incomplete,
      };
    },
    async resolve(id, workspace) {
      const source = await indexedSource(id, workspace);
      return source
        ? { native: withSessionDirectory(source), workspace, transcript: source.transcript }
        : undefined;
    },
    async resolveCollection(id, collection) {
      const source = await indexedSource(id, null, collection);
      return source
        ? { native: source.session, workspace: source.cwd, transcript: source.transcript }
        : undefined;
    },
    nativeDirectorySource(nativeRef, workspace, directory, unavailable) {
      const cwd = canonicalize(directory);
      if (!lstatSync(cwd).isDirectory() || !within(cwd, canonicalize(workspace)))
        throw new Error("session-workspace-mismatch");
      const verify = () => {
        const identity = verifiedCodexControlDirectory(nativeRef);
        if (
          !identity ||
          identity.id !== nativeRef.toLowerCase() ||
          pathIdentity(canonicalize(identity.cwd)) !== pathIdentity(cwd)
        )
          throw new Error("unverified-session-identity");
      };
      verify();
      const source = codex
        .list(null, { nativeRefs: [nativeRef] })
        .sessions.find(
          (candidate) =>
            candidate.session.native_ref.toLowerCase() === nativeRef.toLowerCase() &&
            candidate.session.origin !== "auxiliary",
        );
      if (!source) throw new Error(unavailable);
      return { native: source.session, transcript: source.transcript, cwd, verify };
    },
    async events({
      native,
      workspace,
      offset,
      count,
      transcript,
      retain,
      imageScanBudget,
      codexManagedMessageIds,
    }) {
      let file = transcript;
      if (!file) {
        currentTask()?.checkpoint();
        const source = codex
          .list(null)
          .sessions.find((value) => value.session.native_ref === native.native_ref);
        if (!source) throw new Error("Codex session is no longer available");
        file = source.transcript;
      }
      // Extract a plain rollout for backwards pages with the original transcript offsets.
      return withPlainRollout(file, (plain) =>
        paging.readTranscript(
          plain,
          offset,
          count,
          "codex",
          { workspace, cwd: native.cwd ?? workspace, codexManagedMessageIds },
          retain,
          imageScope(native, workspace),
          imageScanBudget,
        ),
      );
    },
    async image({ native, workspace, imageId, transcript }) {
      if (!transcript) throw new Error(REMOTE_ERROR_CODES.sessionImageUnavailable);
      return withPlainRollout(transcript, (plain) =>
        paging.image(plain, imageId, imageScope(native, workspace)),
      );
    },
    async document({ summary, transcript }) {
      if (!transcript) throw new Error("Codex session is no longer available");
      return withPlainRollout(transcript, (plain) =>
        readCodexDocument(summary as Parameters<typeof readCodexDocument>[0], plain),
      );
    },
    subagentParent({ native, workspace }, sessionId) {
      return verifiedCodexSubagentParent(sessionId, native.native_ref, workspace);
    },
    collectSubagentCandidates(parent, candidates) {
      const seen = new Set([parent.nativeId]);
      let parents = new Set([parent.nativeId]);
      for (let depth = 0; depth < 8 && candidates.length < 128; depth++) {
        const listing = codex.list(parent.workspace, { parents, limit: 128 - candidates.length });
        const next = new Set<string>();
        for (const source of listing.sessions) {
          if (seen.has(source.session.native_ref) || !source.session.spawned_by_session_id)
            continue;
          seen.add(source.session.native_ref);
          next.add(source.session.native_ref);
          candidates.push({
            nativeId: source.session.native_ref,
            parentNativeId: source.session.spawned_by_session_id,
            name: source.session.title ?? "",
            transcript: source.transcript,
            startedAt: source.session.created_at ?? undefined,
          });
        }
        if (!next.size) break;
        parents = next;
      }
    },
    clear: () => codex.clearIndexedRefs(),
  };
}
