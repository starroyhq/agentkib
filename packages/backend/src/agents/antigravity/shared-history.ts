import path from "node:path";
import { userHome } from "../../mcp-config-read";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import { finishDocument, readEventDocument } from "../../session-document-providers";
import { UNRETAINED_CURSOR } from "../../session-paging";
import type { SessionHistoryContext } from "../../sessions/history-provider";
import { managedBindingHostId } from "../../sessions/managed-bindings";
import { createHash } from "node:crypto";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { AntigravityBindingCatalog } from "./binding-catalog";
import {
  AntigravityPaging,
  formatSharedIndexCursor,
  isSharedIndexCursor,
  sharedIndexCursorOffset,
  type AntigravityHistory,
} from "./antigravity-paging";
import { parseAntigravityReplay } from "./antigravity-replay";
import { antigravitySharedProcess, existingAntigravitySharedProcess } from "./shared-process-host";
import { recoverableAntigravityProcess, sharedAntigravityStore } from "./shared-binding";
import { AcpUndispatchedError } from "./antigravity-acp";
import { ANTIGRAVITY_ACP_DISABLED } from "./acp-enabled";

export function sharedAntigravityHistory(
  { store, providerEnvironment, antigravity }: SessionHistoryContext,
  catalog: AntigravityBindingCatalog,
) {
  if (!providerEnvironment) throw new Error("session-unavailable");
  const { dataDir, environment, launchRevision } = providerEnvironment;
  const local = (slotId: string) => sharedAntigravityStore(environment, dataDir, slotId);
  const source = (nativeId: string, workspace: string) => {
    const read = catalog.sharedSource(store, store.id("antigravity", nativeId));
    if (!read) throw new Error("session-unavailable");
    const { binding, native: indexed } = read;
    const { slotId } = binding;
    const { cliDatabaseIdentity } = read.version;
    if (
      !slotId ||
      !cliDatabaseIdentity ||
      lexicalPathIdentity(canonicalize(workspace)) !== lexicalPathIdentity(read.root)
    )
      throw new Error("session-unavailable");
    return {
      slotId,
      cliDatabaseIdentity,
      evidence: read,
      session: {
        id: nativeId,
        workspace: binding.verifiedCwd,
        title: indexed.title,
        created_at: indexed.created_at,
        updated_at: indexed.updated_at,
      },
    };
  };
  const identity = (current: NonNullable<ReturnType<AntigravityBindingCatalog["sharedSource"]>>) =>
    createHash("sha256")
      .update(
        JSON.stringify([
          current.binding,
          current.root,
          current.version.cliDatabaseIdentity,
          launchRevision?.(),
        ]),
      )
      .digest("hex");
  const replay = async (
    initial: ReturnType<typeof source>,
    verify: () => void,
    existingOnly?: true,
  ) => {
    const { slotId, session } = initial;
    const nativeId = session.id;
    verify();
    const executable = antigravity.controlExecutable();
    const options = {
      authBase: canonicalize(path.join(userHome(environment), ".gemini")),
      dataDir: canonicalize(dataDir),
      executable,
      bindingHostId: managedBindingHostId(store.identitySalt()),
      environment: { ...process.env, ...environment },
      launchRevision,
    };
    const owner = existingOnly
      ? existingAntigravitySharedProcess(options)
      : antigravitySharedProcess(options);
    if (!owner) throw new Error("session-unavailable");
    const target = {
      nativeId,
      workspace: session.workspace,
      slotId,
      verifyRead: verify,
      async beforeNative() {
        if (!antigravity.canReadAcp) throw new AcpUndispatchedError(ANTIGRAVITY_ACP_DISABLED);
        const refusal = await antigravity.writer.sharedRefusal((pid, executable) =>
          recoverableAntigravityProcess(dataDir, options.authBase, pid, executable),
        );
        if (refusal) throw new AcpUndispatchedError(refusal);
      },
      beforeDispatch() {
        verify();
        if (!antigravity.canReadAcp) throw new AcpUndispatchedError(ANTIGRAVITY_ACP_DISABLED);
        const current = local(slotId).trajectoryVersion(nativeId);
        if (current.cliDatabaseIdentity !== initial.cliDatabaseIdentity)
          throw new AcpUndispatchedError("session-unavailable");
        if (current.appIde !== null) throw new AcpUndispatchedError("session-read-only");
      },
    };
    const updates = await owner.history(
      target,
      existingOnly ? { existingConnectionOnly: true } : undefined,
    );
    verify();
    return { session, updates };
  };
  const scoped = (
    id: string,
    workspace: string,
    proof: string,
    cursor: string | null,
    existingOnly?: true,
  ) => {
    const verify = () => {
      try {
        const current = source(id, workspace);
        if (identity(current.evidence) === proof) return current;
      } catch (error) {
        if (!cursor) throw error;
      }
      throw new Error(cursor ? REMOTE_ERROR_CODES.transcriptCursorStale : "session-unavailable");
    };
    const initial = verify();
    const history: AntigravityHistory = {
      executable: () => `shared:${dataDir}:${proof}`,
      strictSnapshot: true,
      resolve: async () => verify().session,
      replay: () => replay(initial, verify, existingOnly),
    };
    const index = (cursor: string | null, limit: number) => {
      const offset = cursor === null ? null : sharedIndexCursorOffset(proof, cursor);
      let page;
      try {
        page = local(initial.slotId).sharedIndexedEvents(
          id,
          initial.session.workspace,
          initial.cliDatabaseIdentity,
          offset,
          limit,
        );
      } catch (error) {
        throw new Error(
          cursor
            ? REMOTE_ERROR_CODES.transcriptCursorStale
            : REMOTE_ERROR_CODES.historySourceUnavailable,
          { cause: error },
        );
      }
      verify();
      if (page?.next_cursor) page.next_cursor = formatSharedIndexCursor(proof, page.next_cursor);
      return page;
    };
    return { history, verify, index };
  };
  return {
    identity,
    async events(
      id: string,
      cursor: string | null,
      limit: number,
      workspace: string,
      proof: string,
      retain: boolean,
    ) {
      const { history, verify, index } = scoped(id, workspace, proof, cursor);
      if (!cursor || isSharedIndexCursor(cursor)) {
        if (!Number.isInteger(limit) || limit < 1 || limit > 500)
          throw new Error("Invalid event page size");
        const page = index(cursor, limit);
        if (page)
          return !retain && page.next_cursor ? { ...page, next_cursor: UNRETAINED_CURSOR } : page;
        if (cursor) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
      }
      const page = await new AntigravityPaging(history).readEvents(
        id,
        cursor,
        limit,
        workspace,
        retain,
      );
      verify();
      return page;
    },
    async document(
      id: string,
      summary: Parameters<typeof finishDocument>[0],
      workspace: string,
      proof: string,
      existingOnly?: true,
    ) {
      const deadline = performance.now() + 15_000;
      const { history, verify, index } = scoped(id, workspace, proof, null, existingOnly);
      const indexed = index(null, 100);
      if (indexed) {
        const document = await readEventDocument(summary, async (cursor, limit) => {
          if (!cursor) return indexed;
          const page = index(cursor, limit);
          if (!page) throw new Error(REMOTE_ERROR_CODES.historySourceUnavailable);
          return page;
        });
        verify();
        if (!document.losses.some(({ code }) => code === "source-content-truncated"))
          document.losses.push({ code: "source-content-truncated", count: 1 });
        return document;
      }
      const { updates } = await history.replay(id, deadline, workspace, false);
      const parsed = parseAntigravityReplay(updates, deadline);
      const document = finishDocument(
        { ...summary, title: parsed.title ?? summary.title },
        parsed.turns,
        parsed.losses,
      );
      verify();
      return document;
    },
  };
}
