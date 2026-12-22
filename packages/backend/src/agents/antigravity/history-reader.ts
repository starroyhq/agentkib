import type {
  SessionHistoryContext,
  SessionHistoryProvider,
} from "../../sessions/history-provider";

import { sharedAntigravityHistory } from "./shared-history";
import { AntigravityBindingCatalog } from "./binding-catalog";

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
    events: ({ native, workspace, offset, count }) =>
      source(store.id("antigravity", native.native_ref))
        ? shared().events(native.native_ref, offset, count, workspace)
        : antigravity.readEvents(native.native_ref, offset, count, workspace),
    document: ({ native, summary, workspace }) =>
      source(store.id("antigravity", native.native_ref))
        ? shared().document(native.native_ref, { ...summary, agent: native.agent }, workspace)
        : antigravity.readDocument(
            native.native_ref,
            { ...summary, agent: native.agent },
            workspace,
          ),
  };
}
