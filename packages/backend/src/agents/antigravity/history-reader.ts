import type {
  SessionHistoryContext,
  SessionHistoryProvider,
} from "../../sessions/history-provider";

import { sharedAntigravityHistory } from "./shared-history";
import { AntigravityBindingCatalog } from "./binding-catalog";
import { antigravityCatalogScopeIdentity } from "./created-session-scope";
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
  store.catalogScopeIdentitySource?.("antigravity", (index, id, workspace) =>
    providerEnvironment
      ? antigravityCatalogScopeIdentity(index, providerEnvironment, id, workspace)
      : null,
  );
  const source = (id: string) => bindings?.sharedSource(store, id);
  const shared = () =>
    sharedAntigravityHistory(context, bindings!, () => providerEnvironment?.runtimeBootId?.());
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
      // Retired shared slots use the shared cold-read evidence gate without
      // creating an ACP owner. Calling the local reader directly would bypass
      // receipt/identity checks and expose unproven steps as ordinary history.
      return shared().coldEvents(native.native_ref, offset, count, workspace);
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
      return shared().coldDocument(
        native.native_ref,
        { ...summary, agent: native.agent },
        workspace,
      );
    },
  };
}
