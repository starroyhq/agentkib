import { mkdirSync } from "node:fs";
import path from "node:path";
import { codexWriterLockPath } from "./owner-wait";
import { managedRecordSchema } from "./managed-session-catalog";
import type { ManagedRecord } from "./managed-records";
import { readManagedRecord } from "../../managed-ledger";
import { registerUnownedManagedRecord } from "../../managed/managed-ledger-registration";
import { acquireManagedSessionLease, existingFileLeaseBusy } from "../../managed-session-lock";
import { canonicalize, pathIdentity } from "../../paths";
import type { SessionReaders } from "../../session-readers";
import type { BackendStore } from "../../store";

type IndexedHost = { store: BackendStore; sessions: SessionReaders };

export async function indexedCodexSource({ store, sessions }: IndexedHost, sessionId: string) {
  const summary = store.sessions.get(sessionId);
  if (!summary || summary.agent !== "codex" || summary.sidechain)
    throw new Error("session-not-adoptable");
  const resolved = await sessions.resolve(sessionId);
  const nativeId = resolved.native.native_ref;
  if (
    resolved.summary.agent !== "codex" ||
    resolved.native.agent !== "codex" ||
    !sessions.verifiedCodexControlIds([nativeId]).has(nativeId.toLowerCase())
  )
    throw new Error("unverified-session-identity");
  const workspace = canonicalize(resolved.workspace);
  if (
    pathIdentity(canonicalize(store.workspacePath(summary.workspace_id))) !==
    pathIdentity(workspace)
  )
    throw new Error("session-workspace-mismatch");
  const transcript = "transcript" in resolved ? resolved.transcript : undefined;
  return { summary, nativeId, workspace, transcript, native: resolved.native };
}

/** Local registration only. The eventual send still has to acquire the native writer. */
export async function registerCodexInPlace(
  host: IndexedHost & { dataDir: string; assertOpen(): void; catalogChanged?(): void },
  sessionId: string,
  workspaceId: string,
  verify: (record: ManagedRecord) => void,
) {
  host.assertOpen();
  const indexed = host.store.sessions.get(sessionId);
  if (!indexed || indexed.agent !== "codex") throw new Error("session-not-adoptable");
  if (indexed.workspace_id !== workspaceId) throw new Error("session-workspace-mismatch");
  const { summary, nativeId, native, workspace } = await indexedCodexSource(host, sessionId);
  host.assertOpen();
  if (summary.workspace_id !== workspaceId) throw new Error("session-workspace-mismatch");
  if (summary.archived || native.archived) throw new Error("session-archived");
  if (
    summary.availability !== "readable" ||
    native.sidechain === true ||
    native.origin === "auxiliary" ||
    host.store.sessions.id("codex", nativeId) !== sessionId
  )
    throw new Error("session-not-adoptable");

  mkdirSync(path.join(host.dataDir, "codex-managed"), { recursive: true, mode: 0o700 });
  const release = acquireManagedSessionLease(host.dataDir, sessionId);
  try {
    const { sessions, dataDir } = host;
    const home = canonicalize(sessions.codexHome());
    const cwd = sessions.verifiedCodexControlDirectory(nativeId)?.cwd;
    const previous = readManagedRecord(dataDir, sessionId);
    const updatedAt = native.updated_at ?? null;
    const result = { sessionId, updatedAt };
    if (previous) {
      const stored = managedRecordSchema.parse(previous);
      if (stored.workspace_id !== workspaceId || stored.workspace !== workspace)
        throw new Error("session-workspace-mismatch");
      if (stored.native_id !== nativeId || stored.home !== home)
        throw new Error("unverified-session-identity");
      if (stored.archived) throw new Error("session-archived");
      if (stored.released) throw new Error("session-released");
      return result;
    }

    const createdAt = native.created_at ?? updatedAt;
    if (!createdAt || !cwd) throw new Error("unverified-session-identity");
    const record = {
      id: sessionId,
      workspace_id: workspaceId,
      workspace,
      cwd,
      home,
      native_id: nativeId,
      title: native.title ?? summary.title ?? "Codex",
      created_at: createdAt,
      adopted: true,
      released: false,
      archived: false,
      snapshot: { revision: 0 },
    };
    verify(record);
    const { transcript } = sessions.verifiedCodexSubagentParent(sessionId, nativeId, workspace);
    const writerLock = codexWriterLockPath(home, nativeId, transcript);
    const verifyWriter = () => {
      let busy: boolean;
      try {
        busy = existingFileLeaseBusy(writerLock);
      } catch {
        throw new Error("codex-owner-check-unavailable");
      }
      if (busy) throw new Error("codex-owner-busy");
    };
    verifyWriter();
    registerUnownedManagedRecord(dataDir, record, verifyWriter);
    host.catalogChanged?.();
    return result;
  } finally {
    release();
  }
}
