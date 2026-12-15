import path from "node:path";
import { userHome } from "../../mcp-config-read";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import { finishDocument } from "../../session-document-providers";
import type { SessionHistoryContext } from "../../sessions/history-provider";
import { managedBindingHostId } from "../../sessions/managed-bindings";
import { createHash } from "node:crypto";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { AntigravityBindingCatalog } from "./binding-catalog";
import { AntigravityPaging, type AntigravityHistory } from "./antigravity-paging";
import { parseAntigravityReplay } from "./antigravity-replay";
import { antigravitySharedProcess } from "./shared-process-host";

export function sharedAntigravityHistory(
  { store, providerEnvironment, antigravity }: SessionHistoryContext,
  catalog: AntigravityBindingCatalog,
) {
  if (!providerEnvironment) throw new Error("session-unavailable");
  const { dataDir, environment, launchRevision } = providerEnvironment;
  const authBase = canonicalize(path.join(userHome(environment), ".gemini"));
  const source = (nativeId: string, workspace: string) => {
    const read = catalog.sharedSource(store, store.id("antigravity", nativeId));
    if (!read || !read.binding.slotId) throw new Error("session-unavailable");
    const { binding, native: indexed } = read;
    if (
      lexicalPathIdentity(canonicalize(workspace)) !==
      lexicalPathIdentity(binding.workspaceRoot ?? binding.verifiedCwd)
    )
      throw new Error("session-unavailable");
    return {
      binding,
      version: read.version,
      session: {
        id: nativeId,
        workspace: binding.verifiedCwd,
        title: indexed.title,
        created_at: indexed.created_at,
        updated_at: indexed.updated_at,
      },
    };
  };
  const replay = async (initial: ReturnType<typeof source>, verify: () => void) => {
    const nativeId = initial.session.id;
    verify();
    const executable = antigravity.controlExecutable();
    const owner = antigravitySharedProcess({
      authBase,
      dataDir: canonicalize(dataDir),
      executable,
      bindingHostId: managedBindingHostId(store.identitySalt()),
      environment: { ...process.env, ...environment },
      launchRevision,
    });
    const updates = await owner.history({
      nativeId,
      workspace: initial.session.workspace,
      slotId: initial.binding.slotId!,
      beforeDispatch: verify,
    });
    verify();
    return { session: initial.session, updates };
  };
  const scoped = (id: string, workspace: string, cursor: string | null = null) => {
    const initial = source(id, workspace);
    const identity = (current: ReturnType<typeof source>) =>
      createHash("sha256")
        .update(
          JSON.stringify([
            current.binding,
            current.version.cliDatabaseIdentity,
            launchRevision?.(),
          ]),
        )
        .digest("hex");
    const key = identity(initial);
    const verify = () => {
      if (identity(source(id, workspace)) !== key)
        throw new Error(cursor ? REMOTE_ERROR_CODES.transcriptCursorStale : "session-unavailable");
    };
    const history: AntigravityHistory = {
      executable: () => `shared:${dataDir}:${key}`,
      strictSnapshot: true,
      resolve: async () => {
        verify();
        return initial.session;
      },
      replay: () => replay(initial, verify),
    };
    return history;
  };
  return {
    async events(id: string, cursor: string | null, limit: number, workspace: string) {
      return new AntigravityPaging(scoped(id, workspace, cursor)).readEvents(
        id,
        cursor,
        limit,
        workspace,
      );
    },
    async document(id: string, summary: Parameters<typeof finishDocument>[0], workspace: string) {
      const deadline = performance.now() + 15_000;
      const { updates } = await scoped(id, workspace).replay(id, deadline, workspace, false);
      const parsed = parseAntigravityReplay(updates, deadline);
      return finishDocument(
        { ...summary, title: parsed.title ?? summary.title },
        parsed.turns,
        parsed.losses,
      );
    },
  };
}
