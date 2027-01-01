import path from "node:path";
import { readUnknownManagedCommands } from "../../managed-ledger";
import { assertClaudeBridgeUnclaimed } from "./claude-execution";
import { canonicalize } from "../../paths";
import type { BackendStore } from "../../store";
import type { SessionReaders } from "../../session-readers";
import type { ClaudeBridgeTarget } from "./claude-bridge-files";
import type { ClaudeRecord } from "./claude-managed-record";

export async function discoverClaudeNativeBridgeTarget(
  { store, sessions }: { store: BackendStore; sessions: SessionReaders },
  id: string,
  nativeId?: string,
  activeWorkspace?: string,
): Promise<ClaudeBridgeTarget> {
  const indexed = store.sessions.get(id);
  if (!indexed || indexed.agent !== "claude-code" || indexed.sidechain)
    throw new Error("session-not-controllable");
  if (nativeId && store.sessions.id("claude-code", nativeId) !== id)
    throw new Error("unverified-session-identity");
  const registeredWorkspace = canonicalize(store.workspacePath(indexed.workspace_id));
  if (!nativeId) {
    const listing = await sessions.observeClaudeLookup(
      id,
      registeredWorkspace,
      true,
      () => sessions.list("claude-code", registeredWorkspace),
      false,
    );
    nativeId = listing.sessions.find(
      (candidate) =>
        store.sessions.id("claude-code", candidate.native_ref) === id && !candidate.sidechain,
    )?.native_ref;
  }
  if (!nativeId) throw new Error("session-unavailable");
  const sourceWorkspace = sessions.claudeControlWorkspace(nativeId, registeredWorkspace);
  const workspace = activeWorkspace ?? sourceWorkspace;
  sessions.verifiedClaudeBridgeTranscript(nativeId, sourceWorkspace, workspace);
  return {
    sessionId: id,
    nativeId,
    workspaceId: indexed.workspace_id,
    workspace,
    registeredWorkspace,
  };
}

export function verifyClaudeNativeBridgeTarget(
  target: ClaudeBridgeTarget,
  forControl: boolean,
  record: ClaudeRecord | null,
  { store, sessions }: { store: BackendStore; sessions: SessionReaders },
  validate: (record: ClaudeRecord) => void,
): string | undefined {
  if (record) {
    validate(record);
    if (
      record.nativeId !== target.nativeId ||
      record.workspaceId !== target.workspaceId ||
      record.workspace !== target.workspace ||
      canonicalize(store.workspacePath(record.workspaceId)) !== target.registeredWorkspace
    )
      throw new Error("unverified-session-identity");
    return forControl
      ? sessions.verifiedClaudeControlTarget(target.nativeId, target.workspace)
      : undefined;
  }
  const indexed = store.sessions.get(target.sessionId);
  if (
    !indexed ||
    indexed.agent !== "claude-code" ||
    indexed.sidechain ||
    indexed.workspace_id !== target.workspaceId ||
    store.sessions.id("claude-code", target.nativeId) !== target.sessionId ||
    canonicalize(store.workspacePath(target.workspaceId)) !== target.registeredWorkspace ||
    canonicalize(target.workspace) !== target.workspace
  )
    throw new Error("unverified-session-identity");
  if (forControl) {
    const sourceWorkspace = sessions.claudeControlWorkspace(
      target.nativeId,
      target.registeredWorkspace,
    );
    return sessions.verifiedClaudeBridgeTranscript(
      target.nativeId,
      sourceWorkspace,
      target.workspace,
    );
  }
}

export function verifyClaudeBridgeAliases(
  id: string,
  record: ClaudeRecord | null,
  nativeId: string | undefined,
  workspace: string | undefined,
  binding: { bindingId: string; workspaceId: string } | undefined,
  allowOwnHandback: boolean,
  dataDir: string,
  records: () => ClaudeRecord[],
  home: () => string,
  hasWriter: (id: string) => boolean,
): void {
  const aliases = new Map([[id, record]]);
  if (nativeId)
    for (const other of records())
      if (
        other.nativeId === nativeId &&
        (other.workspace === workspace ||
          (workspace !== undefined &&
            path.dirname(workspace) === path.join(other.workspace, ".claude", "worktrees"))) &&
        other.home === home()
      )
        aliases.set(other.id, other);
  for (const [alias, candidate] of aliases) {
    if (allowOwnHandback && alias === id) continue;
    assertClaudeBridgeUnclaimed(
      candidate,
      hasWriter(alias),
      () => readUnknownManagedCommands(dataDir, alias),
      binding && alias === id ? { ...binding, nativeId } : undefined,
    );
  }
}

export function verifiedClaudeHandoverTranscript(
  sessions: SessionReaders,
  target: ClaudeBridgeTarget,
) {
  const historyWorkspace = sessions.claudeControlWorkspace(
    target.nativeId,
    target.registeredWorkspace,
  );
  // A migrated worktree sometimes still has its history under the opening cwd.
  // Resume there would silently change the session's working directory.
  if (historyWorkspace !== target.workspace)
    throw new Error("claude-terminal-handover-workspace-unavailable");
  return sessions.verifiedClaudeControlTarget(target.nativeId, target.workspace);
}
