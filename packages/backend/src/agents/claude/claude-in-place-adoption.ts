import { canonicalize, pathIdentity } from "../../paths";
import type { ClaudeControlMetadataShare, SessionReaders } from "../../session-readers";
import type { BackendStore } from "../../store";
import { managedClaudeConfigDirectory } from "./claude-config";
import {
  claudeAdoptedRecord,
  type ClaudeAdoptionTarget,
  type ClaudeRecord,
} from "./claude-managed-record";
import { claudeHasPendingOwnership } from "./claude-receipt-scope";

export function claudeBridgeClaimsRecord(
  record: ClaudeRecord,
  indexedId: string,
  records: readonly ClaudeRecord[],
  claimed: (id: string, ignoreManagedReceipts?: boolean) => boolean,
  ignoreManagedReceipts: boolean,
): boolean {
  const aliases = new Set([record.id, indexedId]);
  for (const other of records)
    if (
      other.nativeId === record.nativeId &&
      other.home === record.home &&
      other.workspace === record.workspace
    )
      aliases.add(other.id);
  return [...aliases].some((id) => claimed(id, ignoreManagedReceipts && id === record.id));
}

type ClaudeRegistrationOwner = {
  dataDir: string;
  store: BackendStore;
  sessions: SessionReaders;
  environment: NodeJS.ProcessEnv;
  managedNativeIds(): Set<string>;
};

export function readClaudeAdoptionMetadata(
  sessions: SessionReaders,
  nativeId: string,
  workspace: string,
  share?: ClaudeControlMetadataShare,
) {
  try {
    return sessions.verifiedClaudeControlMetadata(nativeId, workspace, share);
  } catch {
    // Only verified history lends title and activity time to the record.
    return undefined;
  }
}

export function prepareClaudeAdoptedRecord(
  owner: Pick<ClaudeRegistrationOwner, "store" | "sessions" | "environment">,
  id: string,
  existing: ClaudeRecord | null,
  target: ClaudeAdoptionTarget,
  revision: number,
  nativeTitle = () =>
    readClaudeAdoptionMetadata(owner.sessions, target.nativeId, target.workspace)?.title,
) {
  return claudeAdoptedRecord(id, existing, target, revision, {
    registeredWorkspace: () => canonicalize(owner.store.workspacePath(target.workspaceId)),
    home: () => managedClaudeConfigDirectory(owner.environment),
    nativeTitle,
  });
}

/** Registration does not grant writer ownership. A cold send must run the normal owner probe. */
export function registerClaudeInPlace(
  owner: ClaudeRegistrationOwner,
  id: string,
  workspaceId: string,
  options: {
    lock: () => (() => void) | null;
    read: () => ClaudeRecord | null;
    fingerprint: (nativeId: string, workspace: string) => string | null;
    busy: (record: ClaudeRecord) => boolean;
    save: (record: ClaudeRecord) => void;
  },
) {
  const indexed = owner.store.sessions.get(id);
  if (!indexed || indexed.agent !== "claude-code") throw new Error("session-not-adoptable");
  if (indexed.workspace_id !== workspaceId) throw new Error("session-workspace-mismatch");
  const release = options.lock();
  if (!release) throw new Error("session-managed-by-another-runtime");
  try {
    const source = owner.sessions.verifiedClaudeReadSource(id);
    if (source.workspaceId !== workspaceId) throw new Error("session-workspace-mismatch");
    const { native, nativeId, workspace } = source;
    if (source.directoryMissing) throw new Error("session-directory-missing");
    if (indexed.archived || native.archived) throw new Error("session-archived");
    if (
      indexed.availability !== "readable" ||
      owner.store.sessions.id("claude-code", nativeId) !== id
    )
      throw new Error("session-not-adoptable");
    const home = managedClaudeConfigDirectory(owner.environment);
    const updatedAt = native.updated_at ?? null;
    const result = { sessionId: id, updatedAt };
    const previous = options.read();
    if (previous) {
      if (
        previous.workspaceId !== workspaceId ||
        pathIdentity(previous.workspace) !== pathIdentity(workspace)
      )
        throw new Error("session-workspace-mismatch");
      if (previous.nativeId !== nativeId || previous.home !== home)
        throw new Error("unverified-session-identity");
      if (previous.released) throw new Error("session-released");
      return result;
    }

    const createdAt = native.created_at ?? updatedAt;
    if (!createdAt) throw new Error("unverified-session-identity");
    if (owner.managedNativeIds().has(nativeId.toLowerCase()))
      throw new Error("session-not-adoptable");
    if (claudeHasPendingOwnership(owner.dataDir, id, true))
      throw new Error("control-outcome-unconfirmed");
    const record = prepareClaudeAdoptedRecord(
      owner,
      id,
      null,
      { workspaceId, workspace, nativeId, fingerprint: options.fingerprint(nativeId, workspace) },
      0,
      () => native.title,
    );
    if (options.busy(record)) throw new Error("claude-owner-busy");
    options.save({ ...record, createdAt });
    return result;
  } finally {
    release();
  }
}
