import path from "node:path";
import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { canonicalize } from "../../paths";
import {
  readManagedRecord,
  managedSessionHasUnknownCommands,
  readUnknownManagedCommands,
} from "../../managed-ledger";
import type { QueueReadWitness } from "../../sessions/queue-read-world";
import { directoryDeliveryIdentity } from "../../sessions/read-delivery-ipc";
import {
  captureReadDeliveryDirectories,
  captureReadDeliveryDirectoryRelations,
  captureReadDeliveryScope,
  captureReadDeliveryStorage,
  readDeliveryObservation,
} from "../../sessions/read-delivery-observation";
import {
  assertReadDeliveryDirectory,
  observeReadDeliveryDirectory,
  requireReadDeliveryDirectory,
} from "../../sessions/read-delivery-source";
import { beginReadDeliveryDirectoryRelations } from "../../sessions/read-delivery-directory-relations";
import {
  assertReadDeliveryDatabase,
  managedLedgerPath,
  observeReadDeliveryDatabase,
} from "../../sessions/read-delivery-database";
import type { BackendStore } from "../../store";
import { codexGoalCapabilityFacts } from "./codex-goal-capabilities";
import { hasCodexPolicyReselection } from "./managed-policy";
import { managedRecordInWorkspace, type ManagedRecord } from "./managed-records";

type QueueReadHost = { dataDir: string; store: BackendStore; indexGeneration(): bigint };

export type QueueDirectoryChecks = {
  assertHome(record: Pick<ManagedRecord, "home">): string;
  cwd(record: ManagedRecord, observeEntry?: (entry: string | undefined) => void): string;
  homeEntry(): string;
  userHomeEntries(): readonly string[];
};

export function codexPhysicalHome(home: string) {
  return directoryDeliveryIdentity(home, REMOTE_ERROR_CODES.codexHomeUnavailable, "conflict");
}

export function codexQueueHome(
  record: Pick<ManagedRecord, "home">,
  checks: QueueDirectoryChecks,
  observe = false,
) {
  const homeEntry = path.resolve(checks.homeEntry());
  if (observe)
    captureReadDeliveryDirectories(
      observeReadDeliveryDirectory("home", homeEntry),
      observeReadDeliveryDirectory("registered-home", record.home),
    );
  const home = checks.assertHome(record);
  const homeIdentity = codexPhysicalHome(home);
  const directory = requireReadDeliveryDirectory("home", homeEntry);
  const registeredHome = requireReadDeliveryDirectory("registered-home", record.home);
  if (directory.identity !== homeIdentity || registeredHome.identity !== homeIdentity)
    throw new HostReadRefusal(REMOTE_ERROR_CODES.codexHomeChanged);
  return { home, homeEntry, homeIdentity, directory };
}

export function codexQueueLocation(
  host: Pick<QueueReadHost, "store">,
  record: ManagedRecord,
  checks: QueueDirectoryChecks,
  observe = false,
) {
  const workspaceEntry = host.store.workspacePath(record.workspace_id);
  const workspaceDirectory = requireReadDeliveryDirectory("workspace", workspaceEntry);
  const registeredWorkspace = requireReadDeliveryDirectory(
    "registered-workspace",
    record.workspace,
  );
  if (workspaceDirectory.identity !== registeredWorkspace.identity)
    throw new HostReadRefusal(
      REMOTE_ERROR_CODES.nativeSessionWorkspaceMismatch,
      "workspace-mismatch",
    );
  if (observe) {
    captureReadDeliveryScope(record.id, record.workspace_id);
    captureReadDeliveryDirectories(workspaceDirectory, registeredWorkspace);
  }
  const workspace = canonicalize(workspaceEntry);
  const { home, homeEntry, homeIdentity, directory } = codexQueueHome(record, checks, observe);
  let cwdEntry: string | undefined;
  const cwd = checks.cwd({ ...record }, (entry) => {
    cwdEntry = entry;
    if (observe && entry)
      captureReadDeliveryDirectories(observeReadDeliveryDirectory("execution-directory", entry));
  });
  const execution = requireReadDeliveryDirectory("execution-directory", cwdEntry ?? cwd);
  if (execution.identity !== requireReadDeliveryDirectory("execution-directory", cwd).identity)
    throw new HostReadRefusal(REMOTE_ERROR_CODES.codexSessionDirectoryUnverified, "ineligible");
  if (observe) captureReadDeliveryDirectories(execution);
  const homeRelations = beginReadDeliveryDirectoryRelations();
  for (const userHome of checks.userHomeEntries()) {
    homeRelations.compare("execution-directory-not-user-home", execution.entry, userHome);
  }
  const homeProof = homeRelations.proof();
  if (homeProof.some((relation) => !relation.matches))
    throw new HostReadRefusal(REMOTE_ERROR_CODES.codexSessionDirectoryUnsafe, "ineligible");
  if (observe && readDeliveryObservation.getStore()?.capabilityRequired)
    captureReadDeliveryDirectoryRelations({
      proof: homeProof,
      current: () => true,
    });
  const key = JSON.stringify([homeIdentity, execution.identity, workspaceDirectory.identity]);
  return { home, homeEntry, cwd, workspace, homeIdentity, directory, execution, key };
}

export function captureCodexQueueRead(
  host: QueueReadHost,
  record: ManagedRecord,
  checks: QueueDirectoryChecks,
  indexedGeneration?: bigint,
) {
  const location = codexQueueLocation(host, record, checks, true);
  const nativeId = record.native_id;
  if (!nativeId) throw new HostReadRefusal("native-session-unconfirmed", "ineligible");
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
        throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
      const current = codexQueueLocation(host, latest ?? record, checks);
      if (
        current.homeIdentity !== location.homeIdentity ||
        codexPhysicalHome(location.homeEntry) !== location.homeIdentity
      )
        throw new HostReadRefusal(REMOTE_ERROR_CODES.codexHomeChanged);
      assertReadDeliveryDirectory(location.execution);
      if (current.key !== location.key)
        throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
      if (latest && latest.released !== record.released) {
        if (latest.released)
          throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionReleased, "released");
        throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
      }
    },
  };
}

export type CodexQueueReadBinding = ReturnType<typeof captureCodexQueueRead>;

export function observeCodexQueueTarget(
  host: QueueReadHost,
  id: string,
  witness: QueueReadWitness,
  capabilities = false,
) {
  if (readDeliveryObservation.getStore()) {
    const index = host.store.readDeliveryIndex;
    if (!index?.database)
      throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
    const ledger = observeReadDeliveryDatabase(
      "managed-ledger",
      managedLedgerPath(path.resolve(host.dataDir)),
    );
    witness.observe("index", () => {
      assertReadDeliveryDatabase(index);
      return true;
    });
    witness.observe("ledger", () => {
      assertReadDeliveryDatabase(ledger);
      return true;
    });
    captureReadDeliveryStorage([index, ledger]);
  }
  witness.observe("index", () => JSON.stringify(host.store.sessions.queueReadFacts(id)));
  witness.observe("registry", () => {
    const indexed = host.store.sessions.get(id);
    const managed = readManagedRecord(host.dataDir, id, "no-wait");
    return JSON.stringify(
      [indexed?.workspace_id, managed?.workspace_id].map((workspace) =>
        typeof workspace === "string" ? host.store.workspacePath(workspace) : null,
      ),
    );
  });
  witness.observe("ledger", () => {
    const row = readManagedRecord(host.dataDir, id, "no-wait");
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
      managedSessionHasUnknownCommands(host.dataDir, id, "no-wait"),
    ]);
  });
  if (capabilities) {
    witness.observe("ledger", () => {
      const row = readManagedRecord(host.dataDir, id, "no-wait") as ManagedRecord | null;
      return JSON.stringify([
        row?.adopted === true,
        row?.snapshot?.status === "starting",
        row?.snapshot?.settingsStaged === true,
        row?.snapshot?.confirmedTurnPolicy,
        codexGoalCapabilityFacts(row?.goal),
        readUnknownManagedCommands(host.dataDir, id, "no-wait").some(
          (command) => command.evidence?.operation !== "delete",
        ),
      ]);
    });
  }
}

/** Read the effective local choice only once this branch needs it. */
export function readCodexPolicyReselection(
  dataDir: string,
  record: ManagedRecord,
  witness?: QueueReadWitness,
): boolean {
  if (!witness) return hasCodexPolicyReselection(record);
  return witness.read(
    "ledger",
    () => hasCodexPolicyReselection(readManagedRecord(dataDir, record.id, "no-wait")),
    (value) => value,
  );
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
