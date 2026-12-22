import { statSync } from "node:fs";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { canonicalize, pathIdentity } from "../../paths";
import type { BackendStore } from "../../store";
import { managedRecordInWorkspace, type ManagedRecord } from "./managed-records";

type QueueReadHost = { dataDir: string; store: BackendStore; indexGeneration(): bigint };

export type QueueDirectoryChecks = {
  assertHome(record: Pick<ManagedRecord, "home">): string;
  cwd(record: ManagedRecord): string;
};

function codexQueueDirectoryIdentity(directory: string, reason: string): string {
  try {
    const info = statSync(directory, { bigint: true });
    if (info.isDirectory())
      return JSON.stringify([
        pathIdentity(directory),
        String(info.dev),
        String(info.ino),
        String(info.birthtimeNs),
      ]);
  } catch {
    // The caller supplies a public reason. Do not surface paths from filesystem errors.
  }
  throw new Error(reason);
}

export function codexQueueHome(record: Pick<ManagedRecord, "home">, checks: QueueDirectoryChecks) {
  const home = checks.assertHome(record);
  return {
    home,
    homeIdentity: codexQueueDirectoryIdentity(home, REMOTE_ERROR_CODES.codexHomeUnavailable),
  };
}

export function codexQueueLocation(
  host: Pick<QueueReadHost, "store">,
  record: ManagedRecord,
  checks: QueueDirectoryChecks,
) {
  const { home, homeIdentity } = codexQueueHome(record, checks);
  const cwd = checks.cwd({ ...record });
  const workspace = canonicalize(host.store.workspacePath(record.workspace_id));
  if (pathIdentity(workspace) !== pathIdentity(record.workspace))
    throw new Error("session-workspace-mismatch");
  const key = JSON.stringify([
    homeIdentity,
    codexQueueDirectoryIdentity(cwd, REMOTE_ERROR_CODES.codexSessionDirectoryUnverified),
    codexQueueDirectoryIdentity(workspace, "session-workspace-mismatch"),
  ]);
  return { home, cwd, workspace, homeIdentity, key };
}

export function captureCodexQueueRead(
  host: QueueReadHost,
  record: ManagedRecord,
  checks: QueueDirectoryChecks,
  indexedGeneration?: bigint,
) {
  const location = codexQueueLocation(host, record, checks);
  const nativeId = record.native_id;
  if (!nativeId) throw new Error("native-session-unconfirmed");
  const key = JSON.stringify([record.id, record.workspace_id, nativeId, location.key]);
  return {
    ...location,
    nativeId,
    key,
    assertCurrent() {
      const latest = managedRecordInWorkspace(host.dataDir, host.store, record.id);
      if (
        (!latest &&
          (indexedGeneration === undefined || indexedGeneration !== host.indexGeneration())) ||
        (latest &&
          (latest.native_id !== nativeId ||
            latest.workspace_id !== record.workspace_id ||
            latest.archived !== record.archived))
      )
        throw new Error(REMOTE_ERROR_CODES.sessionUnavailable);
      const current = codexQueueLocation(host, latest ?? record, checks);
      if (current.homeIdentity !== location.homeIdentity)
        throw new Error(REMOTE_ERROR_CODES.codexHomeChanged);
      if (current.key !== location.key) throw new Error(REMOTE_ERROR_CODES.sessionUnavailable);
      if (latest && latest.released !== record.released)
        throw new Error(
          latest.released
            ? REMOTE_ERROR_CODES.sessionReleased
            : REMOTE_ERROR_CODES.sessionUnavailable,
        );
    },
  };
}

export type CodexQueueReadBinding = ReturnType<typeof captureCodexQueueRead>;
