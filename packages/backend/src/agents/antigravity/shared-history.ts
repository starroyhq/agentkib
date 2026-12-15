import path from "node:path";
import { userHome } from "../../mcp-config-read";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import { finishDocument } from "../../session-document-providers";
import type { SessionHistoryContext } from "../../sessions/history-provider";
import { managedBindingHostId } from "../../sessions/managed-bindings";
import { digest } from "../../sessions/worker-restart-budget";
import { waitForAntigravityAttachment } from "./attachment-gate";
import type { AntigravityBindingCatalog } from "./binding-catalog";
import { AntigravityPaging } from "./antigravity-paging";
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
  const replay = async (nativeId: string, _deadline: number, workspace?: string) => {
    if (!workspace) throw new Error("session-unavailable");
    await waitForAntigravityAttachment(dataDir, store.id("antigravity", nativeId));
    const initial = source(nativeId, workspace);
    const revision = launchRevision?.();
    const scope = ({ binding, version }: ReturnType<typeof source>) =>
      digest([binding, version.cliDatabaseIdentity, revision]);
    const coldScope = scope(initial);
    const verify = () => {
      if (launchRevision?.() !== revision || scope(source(nativeId, workspace)) !== coldScope)
        throw new Error("session-unavailable");
    };
    const executable = antigravity.controlExecutable();
    const owner = antigravitySharedProcess({
      authBase,
      runtimeBootId: antigravity.recoveryBootId,
      dataDir: canonicalize(dataDir),
      executable,
      bindingHostId: managedBindingHostId(store.identitySalt()),
      environment: { ...process.env, ...environment },
      launchRevision,
    });
    const recover = antigravity.recoverColdHistory;
    const updates = await owner.history({
      nativeId,
      workspace: initial.session.workspace,
      slotId: initial.binding.slotId!,
      beforeDispatch: verify,
      checkReplay: () => antigravity.checkHistoryReplay?.(initial.binding),
      coldScope,
      recovery: recover && {
        check: () => recover.check(initial.binding),
        writable: recover.writable,
        writeGuard: (lease, verify) => recover.writeGuard(initial.binding, lease, verify),
        close: (lease, expired, close) => recover.close(initial.binding, lease, expired, close),
      },
    });
    verify();
    return { session: initial.session, updates };
  };
  const paging = new AntigravityPaging({
    // Prevent a cursor from crossing into the user's default library.
    executable: () => `shared:${dataDir}`,
    resolve: async (id, _deadline, workspace) => source(id, workspace!).session,
    replay,
  });
  return {
    events: paging.readEvents.bind(paging),
    async document(id: string, summary: Parameters<typeof finishDocument>[0], workspace: string) {
      const deadline = performance.now() + 15_000;
      const { updates } = await replay(id, deadline, workspace);
      const parsed = parseAntigravityReplay(updates, deadline);
      return finishDocument(
        { ...summary, title: parsed.title ?? summary.title },
        parsed.turns,
        parsed.losses,
      );
    },
  };
}
