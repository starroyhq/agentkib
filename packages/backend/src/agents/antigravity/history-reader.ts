import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import type {
  SessionHistoryContext,
  SessionHistoryProvider,
} from "../../sessions/history-provider";

import { checkHistoryCursor } from "./antigravity-paging";
import { sharedAntigravityHistory } from "./shared-history";
import { AntigravityBindingCatalog } from "./binding-catalog";
import { isAntigravityResolvedHistorySource } from "./antigravity-history";

export function createAntigravityHistoryReader(
  context: SessionHistoryContext,
): SessionHistoryProvider {
  const { antigravity, providerEnvironment, store } = context;
  const bindings =
    providerEnvironment &&
    new AntigravityBindingCatalog(providerEnvironment.dataDir, providerEnvironment.environment);
  const shared = bindings && sharedAntigravityHistory(context, bindings);
  const resolve = (id: string, workspace: string, cursor?: string | null) => {
    try {
      const bound = bindings?.sharedSource(store, id);
      checkHistoryCursor(cursor, bound !== undefined);
      if (!bound || !shared) return;
      if (lexicalPathIdentity(canonicalize(workspace)) !== lexicalPathIdentity(bound.root))
        throw new Error("session-unavailable");
      return { native: bound.native, workspace, proof: shared.identity(bound) };
    } catch (error) {
      if (!cursor) throw error;
      throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
    }
  };
  return {
    resolve,
    resolveHostDocument: (id, workspace) => resolve(id, workspace),
    reconcileCatalog: bindings?.reconcile.bind(bindings),
    assertCatalogReadable:
      bindings && ((id, summary) => bindings.assertReadable(store, id, summary.workspace_id)),
    projectListing: bindings?.projectListing.bind(bindings),
    list: (workspace, matches) => antigravity.list(workspace, matches),
    events: ({ native, workspace, proof, offset, count, retain }) => {
      const id = native.native_ref;
      const resolved = isAntigravityResolvedHistorySource(proof) ? proof : undefined;
      const sharedProof = resolved ? undefined : proof;
      const verified =
        sharedProof ?? resolve(store.id("antigravity", id), workspace, offset)?.proof;
      if (verified && shared) {
        if (resolved) throw new Error(REMOTE_ERROR_CODES.transcriptCursorStale);
        return shared.events(id, offset, count, workspace, verified, retain);
      }
      return antigravity.readEvents(id, offset, count, workspace, resolved);
    },
    document: ({ native, summary, workspace, proof, existingSharedOwnerOnly }) => {
      const id = native.native_ref;
      const source = { ...summary, agent: native.agent };
      const resolved = isAntigravityResolvedHistorySource(proof) ? proof : undefined;
      const sharedProof = resolved ? undefined : proof;
      const verified = sharedProof ?? resolve(store.id("antigravity", id), workspace)?.proof;
      if (verified && shared) {
        if (resolved) throw new Error(REMOTE_ERROR_CODES.transcriptUnreadable);
        return shared.document(id, source, workspace, verified, existingSharedOwnerOnly);
      }
      return antigravity.readDocument(id, source, workspace, resolved);
    },
  };
}
