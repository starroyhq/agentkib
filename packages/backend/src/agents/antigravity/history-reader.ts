import type {
  SessionHistoryContext,
  SessionHistoryProvider,
} from "../../sessions/history-provider";

import { sharedAntigravityHistory } from "./shared-history";
import { AntigravityBindingCatalog } from "./binding-catalog";
import { AntigravitySharedLocalHistory } from "./shared-local-history";
import path from "node:path";
import { canonicalize } from "../../paths";
import { userHome } from "../../mcp-config-read";
import { readSharedSlotLease } from "../../sessions/shared-slot-leases";

export function createAntigravityHistoryReader(
  context: SessionHistoryContext,
): SessionHistoryProvider {
  const { antigravity, providerEnvironment, store } = context;
  const bindings =
    providerEnvironment &&
    new AntigravityBindingCatalog(providerEnvironment.dataDir, providerEnvironment.environment);
  const source = (id: string) => bindings?.sharedSource(store, id);
  const shared = () =>
    sharedAntigravityHistory(context, bindings!, () => providerEnvironment?.runtimeBootId?.());
  const sharedLocal = (id: string, workspace: string) => {
    const read = source(store.id("antigravity", id));
    if (!read || !read.binding.slotId) throw new Error("session-unavailable");
    if (
      read.binding.verifiedCwd !== workspace &&
      canonicalize(read.binding.verifiedCwd) !== canonicalize(workspace)
    )
      throw new Error("session-unavailable");
    const authBase = canonicalize(path.join(userHome(providerEnvironment!.environment), ".gemini"));
    const lease = readSharedSlotLease(providerEnvironment!.dataDir, authBase);
    if (!lease) throw new Error("control-outcome-unconfirmed");
    if (lease.slotId !== read.binding.slotId || lease.bindingHostId !== read.binding.hostId)
      throw new Error("control-outcome-unconfirmed");
    if (lease.state === "active") return undefined;
    if (lease.state !== "retired") throw new Error("control-outcome-unconfirmed");
    return new AntigravitySharedLocalHistory(
      providerEnvironment!.environment,
      providerEnvironment!.dataDir,
      read.binding.slotId,
    );
  };
  return {
    resolve: (id, workspace) => {
      const bound = source(id);
      return bound && { native: bound.native, workspace };
    },
    reconcileCatalog: bindings?.reconcile.bind(bindings),
    assertCatalogReadable:
      bindings && ((id, summary) => bindings.assertReadable(store, id, summary.workspace_id)),
    projectListing: bindings?.projectListing.bind(bindings),
    list: (workspace, matches) => antigravity.list(workspace, matches),
    events: ({ native, workspace, offset, count }) => {
      const binding = source(store.id("antigravity", native.native_ref));
      if (!binding) return antigravity.readEvents(native.native_ref, offset, count, workspace);
      const authBase = canonicalize(
        path.join(userHome(providerEnvironment!.environment), ".gemini"),
      );
      const lease = readSharedSlotLease(providerEnvironment!.dataDir, authBase);
      if (lease?.state === "active") {
        return shared().events(native.native_ref, offset, count, workspace);
      }
      if (!lease || lease.state !== "retired") throw new Error("control-outcome-unconfirmed");
      const local = sharedLocal(native.native_ref, workspace);
      if (!local || !local.supports(native.native_ref))
        throw new Error("control-outcome-unconfirmed");
      return local.events(native.native_ref, offset, count, workspace);
    },
    document: ({ native, summary, workspace }) => {
      const binding = source(store.id("antigravity", native.native_ref));
      if (!binding)
        return antigravity.readDocument(
          native.native_ref,
          { ...summary, agent: native.agent },
          workspace,
        );
      const authBase = canonicalize(
        path.join(userHome(providerEnvironment!.environment), ".gemini"),
      );
      const lease = readSharedSlotLease(providerEnvironment!.dataDir, authBase);
      if (lease?.state === "active") {
        return shared().document(native.native_ref, { ...summary, agent: native.agent }, workspace);
      }
      if (!lease || lease.state !== "retired") throw new Error("control-outcome-unconfirmed");
      const local = sharedLocal(native.native_ref, workspace);
      if (!local || !local.supports(native.native_ref))
        throw new Error("control-outcome-unconfirmed");
      return local.document(native.native_ref, { ...summary, agent: native.agent }, workspace);
    },
  };
}
