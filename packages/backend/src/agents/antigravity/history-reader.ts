import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { canonicalize, pathIdentity } from "../../paths";
import type { NativeSession } from "../../session-store";
import type {
  HistorySource,
  SessionHistoryContext,
  SessionHistoryProvider,
} from "../../sessions/history-provider";
import { AntigravityLocalStore, ANTIGRAVITY_NATIVE_ID_PATTERN } from "./antigravity-local-store";
import { AntigravityBindingCatalog } from "./binding-catalog";
import { privateCreateConfigured } from "./private-create";
import { privateHistorySource } from "./private-history-source";
import { sharedHistorySource } from "./shared-history";
import { cliHistorySource, cliSourceIdentity, type CliHistorySource } from "./shared-local-history";

export function createAntigravityHistoryReader(
  context: SessionHistoryContext,
): SessionHistoryProvider {
  const { antigravity, providerEnvironment: host, store } = context;
  const bindings = host && new AntigravityBindingCatalog(host.dataDir, host.environment);
  const local = new AntigravityLocalStore(host?.environment ?? antigravity.environment);
  const key = (nativeId: string) => store.id("antigravity", nativeId);
  const sourceChanged = () => new Error(REMOTE_ERROR_CODES.historySourceOwnerChanged);
  const resolve = (id: string, workspace: string, listed?: NativeSession) => {
    const target = bindings?.historyBinding(store, id);
    const binding = target?.binding;
    const native = target?.native ?? listed;
    if (!native) return;
    const ref = native.native_ref;
    if (key(ref) !== id || (listed && listed.native_ref !== ref)) throw sourceChanged();
    if (
      binding &&
      pathIdentity(canonicalize(workspace)) !==
        pathIdentity(binding.workspaceRoot ?? binding.verifiedCwd)
    )
      throw sourceChanged();
    if (binding?.storageScope === "shared-slot")
      return { native, input: sharedHistorySource(host!, binding, antigravity.observeTurn) };
    if (!ANTIGRAVITY_NATIVE_ID_PATTERN.test(ref)) return;
    if (binding?.originRequestId || (host && privateCreateConfigured(host.environment))) {
      if (!binding || !host) throw new Error("control-outcome-unconfirmed");
      const { version, root } = privateHistorySource(host.dataDir, host.environment, binding, key);
      if (local.cliRoot() !== root) throw sourceChanged();
      return { native, input: cliHistorySource(local, ref, version, binding) };
    }
    const version = local.trajectoryVersion(ref);
    if (!version.cliDatabaseIdentity && !binding) return;
    if (version.appIde) throw sourceChanged();
    const proven = local.proveHistoryWorkspace(ref, binding?.verifiedCwd ?? workspace);
    return {
      native,
      input: cliHistorySource(local, ref, proven, binding ?? [id, pathIdentity(workspace)]),
    };
  };
  // Keep the source selected by resolve across the async worker hop. Never put the
  // physical path or capability-bearing state on the public session projection.
  const selected = new WeakMap<NativeSession, CliHistorySource>();
  const read = async <T>(
    source: HistorySource,
    consume: (input: CliHistorySource | undefined) => Promise<T>,
  ) => {
    const { native, workspace } = source;
    const id = key(native.native_ref);
    const boot = host?.runtimeBootId?.(),
      revision = host?.launchRevision?.();
    const before = selected.get(native) ?? resolve(id, workspace, native)?.input;
    const result = await consume(before);
    const after = resolve(id, workspace, native)?.input;
    if (before?.scope !== after?.scope) throw sourceChanged();
    if (
      host?.runtimeBootId?.() !== boot ||
      host?.launchRevision?.() !== revision ||
      (before && after && cliSourceIdentity(before) !== cliSourceIdentity(after))
    )
      throw new Error(REMOTE_ERROR_CODES.historySourceChanged);
    return result;
  };
  return {
    resolve: (id, workspace, listed) => {
      const proof = resolve(id, workspace, listed);
      if (!proof) return;
      const { native, input } = proof;
      selected.set(native, input);
      return {
        native,
        workspace,
        historySourceIdentity: input.scope,
        historySourceRevision: cliSourceIdentity(input),
      };
    },
    reconcileCatalog: bindings?.reconcile.bind(bindings),
    assertCatalogReadable:
      bindings && ((id, summary) => bindings.assertReadable(store, id, summary.workspace_id)),
    projectListing: bindings?.projectListing.bind(bindings),
    list: (workspace, matches) => antigravity.list(workspace, matches),
    events: (source) =>
      read(source, (input) =>
        input
          ? antigravity.cliEvents(input, source.offset, source.count)
          : antigravity.readEvents(
              source.native.native_ref,
              source.offset,
              source.count,
              source.workspace,
            ),
      ),
    document: (source) =>
      read(source, (input) =>
        input
          ? antigravity.cliDocument(input, source.summary)
          : antigravity.readDocument(source.native.native_ref, source.summary, source.workspace),
      ),
  };
}
