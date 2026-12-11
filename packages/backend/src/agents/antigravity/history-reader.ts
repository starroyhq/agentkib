import type {
  SessionHistoryContext,
  SessionHistoryProvider,
} from "../../sessions/history-provider";

import { AntigravityBindingCatalog } from "./binding-catalog";

export function createAntigravityHistoryReader({
  antigravity,
  providerEnvironment,
  store,
}: SessionHistoryContext): SessionHistoryProvider {
  const bindings =
    providerEnvironment &&
    new AntigravityBindingCatalog(providerEnvironment.dataDir, providerEnvironment.environment);
  return {
    reconcileCatalog: bindings?.reconcile.bind(bindings),
    assertCatalogReadable:
      bindings && ((id, summary) => bindings.assertReadable(store, id, summary.workspace_id)),
    projectListing: bindings?.projectListing.bind(bindings),
    list: (workspace, matches) => antigravity.list(workspace, matches),
    events: ({ native, workspace, offset, count }) =>
      antigravity.readEvents(native.native_ref, offset, count, workspace),
    document: ({ native, summary, workspace }) =>
      antigravity.readDocument(native.native_ref, { ...summary, agent: native.agent }, workspace),
  };
}
