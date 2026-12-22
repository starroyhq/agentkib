import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import path from "node:path";
import { userHome } from "../../mcp-config-read";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import { finishDocument } from "../../session-document-providers";
import type { SessionHistoryContext } from "../../sessions/history-provider";
import { managedBindingHostId } from "../../sessions/managed-bindings";
import type { AntigravityBindingCatalog } from "./binding-catalog";
import { AcpUndispatchedError } from "./antigravity-acp";
import { AntigravityPaging } from "./antigravity-paging";
import { parseAntigravityReplay } from "./antigravity-replay";
import { antigravitySharedProcess } from "./shared-process-host";
import { assertNoPendingAntigravityRepair } from "./resident-repair";
import {
  assertAntigravityOrdinaryAttachment,
  assertAntigravityUpgradeAdmission,
} from "./upgrade-work";
import { managedSessionHasUnknownCommands } from "../../managed-ledger";
import { readActiveAntigravitySlotBindings } from "./shared-binding";

export function sharedAntigravityHistory(
  { store, providerEnvironment, antigravity }: SessionHistoryContext,
  catalog: AntigravityBindingCatalog,
  runtimeBootId: () => string | undefined,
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
    const initial = source(nativeId, workspace);
    const revision = launchRevision?.();
    const boot = runtimeBootId();
    const verify = () => {
      const { binding, version } = source(nativeId, workspace);
      assertNoPendingAntigravityRepair(dataDir, binding.sessionId);
      const host = { dataDir, runtimeBootId: boot };
      assertAntigravityUpgradeAdmission(host, binding);
      assertAntigravityOrdinaryAttachment(host, binding, version.cliDatabaseIdentity, false);
      if (
        runtimeBootId() !== boot ||
        launchRevision?.() !== revision ||
        binding.createdAt !== initial.binding.createdAt ||
        binding.slotId !== initial.binding.slotId ||
        version.cliDatabaseIdentity !== initial.version.cliDatabaseIdentity
      )
        throw new Error("session-unavailable");
    };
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
    const updates = await owner
      .history({
        nativeId,
        workspace: initial.session.workspace,
        slotId: initial.binding.slotId!,
        beforeDispatch: verify,
        beforeStart: () => {
          verify();
          for (const neighbor of readActiveAntigravitySlotBindings(dataDir, initial.binding)) {
            const candidate = source(neighbor.nativeId, neighbor.verifiedCwd);
            if (
              candidate.binding.sessionId !== neighbor.sessionId ||
              candidate.binding.createdAt !== neighbor.createdAt ||
              candidate.binding.slotId !== neighbor.slotId ||
              managedSessionHasUnknownCommands(dataDir, neighbor.sessionId)
            )
              throw new AcpUndispatchedError("control-outcome-unconfirmed");
            const host = { dataDir, runtimeBootId: boot };
            assertAntigravityUpgradeAdmission(host, neighbor);
            assertAntigravityOrdinaryAttachment(
              host,
              neighbor,
              candidate.version.cliDatabaseIdentity,
              false,
            );
          }
        },
      })
      .catch((error: unknown) => {
        if (error instanceof AcpUndispatchedError && error.reason === "operation-busy")
          throw new Error(REMOTE_ERROR_CODES.operationBusy, { cause: error });
        throw error;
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
