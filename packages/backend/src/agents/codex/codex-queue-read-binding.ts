import { statSync } from "node:fs";
import path from "node:path";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { canonicalize, pathIdentity } from "../../paths";
import { readManagedRecord, managedSessionHasUnknownCommands } from "../../managed-ledger";
import type { QueueReadWitness } from "../../sessions/queue-read-world";
import type { BackendStore } from "../../store";
import { managedRecordInWorkspace, type ManagedRecord } from "./managed-records";

type QueueReadHost = { dataDir: string; store: BackendStore; indexGeneration(): bigint };

export type QueueDirectoryChecks = {
  assertHome(record: Pick<ManagedRecord, "home">): string;
  cwd(record: ManagedRecord): string;
  homeEntry(): string;
};

function codexQueueDirectoryIdentity(directory: string, reason: string): string {
  try {
    const physical = canonicalize(directory);
    const info = statSync(physical, { bigint: true });
    if (info.isDirectory() && canonicalize(directory) === physical)
      return JSON.stringify([
        physical,
        String(info.dev),
        String(info.ino),
        String(info.birthtimeNs),
      ]);
  } catch {
    // The caller supplies a public reason. Do not surface paths from filesystem errors.
  }
  throw new Error(reason);
}

export function codexPhysicalHome(home: string) {
  return codexQueueDirectoryIdentity(home, REMOTE_ERROR_CODES.codexHomeUnavailable);
}

export function codexQueueHome(record: Pick<ManagedRecord, "home">, checks: QueueDirectoryChecks) {
  const homeEntry = path.resolve(checks.homeEntry());
  const home = checks.assertHome(record);
  const homeIdentity = codexPhysicalHome(home);
  if (codexPhysicalHome(homeEntry) !== homeIdentity)
    throw new Error(REMOTE_ERROR_CODES.codexHomeChanged);
  return { home, homeEntry, homeIdentity };
}

export function codexQueueLocation(
  host: Pick<QueueReadHost, "store">,
  record: ManagedRecord,
  checks: QueueDirectoryChecks,
) {
  const { home, homeEntry, homeIdentity } = codexQueueHome(record, checks);
  const cwd = checks.cwd({ ...record });
  const workspace = canonicalize(host.store.workspacePath(record.workspace_id));
  if (pathIdentity(workspace) !== pathIdentity(record.workspace))
    throw new Error("session-workspace-mismatch");
  const key = JSON.stringify([
    homeIdentity,
    codexQueueDirectoryIdentity(cwd, REMOTE_ERROR_CODES.codexSessionDirectoryUnverified),
    codexQueueDirectoryIdentity(workspace, "session-workspace-mismatch"),
  ]);
  return { home, homeEntry, cwd, workspace, homeIdentity, key };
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
      if (
        current.homeIdentity !== location.homeIdentity ||
        codexPhysicalHome(location.homeEntry) !== location.homeIdentity
      )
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

export function observeCodexQueueTarget(
  host: QueueReadHost,
  id: string,
  witness: QueueReadWitness,
) {
  witness.observe("index", () => JSON.stringify(host.store.sessions.queueReadFacts(id)));
  witness.observe("registry", () => {
    const indexed = host.store.sessions.get(id);
    const managed = readManagedRecord(host.dataDir, id);
    return JSON.stringify(
      [indexed?.workspace_id, managed?.workspace_id].map((workspace) =>
        typeof workspace === "string" ? host.store.workspacePath(workspace) : null,
      ),
    );
  });
  witness.observe("ledger", () => {
    const row = readManagedRecord(host.dataDir, id);
    return JSON.stringify([
      row && [
        row.workspace_id,
        row.workspace,
        row.cwd,
        row.home,
        row.native_id,
        row.released,
        row.archived,
      ],
      managedSessionHasUnknownCommands(host.dataDir, id),
    ]);
  });
}

export function indexedCodexQueueSource(store: BackendStore, id: string) {
  const facts = store.sessions.queueReadFacts(id);
  if (facts === undefined) return false;
  if (facts) {
    return (
      facts.visible &&
      facts.agent === "codex" &&
      !facts.archived &&
      !facts.sidechain &&
      facts.availability === "readable"
    );
  }
  // SessionStore hides ambiguous and unverified index rows from the ordinary lookup.
  const row = store.sessions.get(id);
  return (
    row?.agent === "codex" && !row.archived && !row.sidechain && row.availability === "readable"
  );
}
