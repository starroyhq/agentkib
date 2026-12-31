import { projectAntigravityQuota } from "./usage-limit-state";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../../managed-ledger";
import type { WorkerReadSnapshot } from "../../orchestration/lane-host";
import type { SerialSessionQueue } from "../../sessions/serial-session-queue";
import {
  readableRunner,
  type AntigravityRunnerRecord,
  type AntigravityTargets,
} from "./session-target";
import type { AntigravitySharedBindings } from "./shared-binding";
import type { AntigravitySessionHost } from "./session-host";
import { AcpUndispatchedError } from "./antigravity-acp";
import { projectAntigravitySettings } from "./session-options";

function unresolvedCommand(dataDir: string, sessionId: string): boolean | null {
  try {
    return withManagedLedgerReader(
      dataDir,
      (database) => {
        if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='managed_commands'").get())
          return null;
        return (
          database
            .prepare(
              "SELECT 1 FROM managed_commands WHERE session_id=? AND phase='dispatched' LIMIT 1",
            )
            .get(sessionId) !== undefined
        );
      },
      "no-wait",
    );
  } catch {
    return null;
  }
}

export type WorkerReadHost = {
  dataDir: string;
  runtimeBootId: string;
  observeWorkerQueuePause: SerialSessionQueue["observeAcpWorkerQueuePause"];
};

function observeQueue(host: WorkerReadHost, sessionId: string) {
  try {
    return host.observeWorkerQueuePause(sessionId);
  } catch {
    return null;
  }
}

/** The durable queue can prove a pause even when no transport has been attached. */
export function readAntigravityWorkerQueue(
  host: WorkerReadHost,
  sessionId: string,
  workspaceId: string,
  verify: () => void,
): WorkerReadSnapshot | undefined {
  const refresh = (): WorkerReadSnapshot | undefined => {
    try {
      verify();
      const queue = observeQueue(host, sessionId);
      verify();
      return {
        sessionId,
        workspaceId,
        runtimeBootId: host.runtimeBootId,
        ...(queue && { queue }),
        live: null,
        replies: [],
        historyComplete: false,
      };
    } catch {
      return;
    }
  };
  const initial = refresh();
  return initial && { ...initial, refresh };
}

export function readAntigravityWorkerSnapshot(
  host: WorkerReadHost,
  record: AntigravityRunnerRecord,
  sessionId: string,
  limit: number,
  verify: { binding(): void; source(): void },
): WorkerReadSnapshot | undefined {
  const identity = {
    sessionId,
    workspaceId: record.workspaceId,
    runtimeBootId: host.runtimeBootId,
  };
  const refresh = (): WorkerReadSnapshot | undefined => {
    try {
      verify.binding();
    } catch {
      return;
    }
    const queue = observeQueue(host, sessionId);
    const unavailable = (): WorkerReadSnapshot | undefined =>
      queue ? { ...identity, queue, live: null, replies: [], historyComplete: false } : undefined;
    try {
      verify.source();
    } catch {
      return unavailable();
    }
    const existing = record.runner.snapshot();
    const current = readableRunner(record, record);
    const pending = unresolvedCommand(host.dataDir, sessionId);
    const unknown = pending === true || existing.status === "outcome-unknown";
    const snapshot =
      !unknown && (!current || pending === null || queue === null)
        ? null
        : {
            ...existing,
            ...(queue && { workerQueue: queue }),
            ...(unknown && {
              status: "outcome-unknown",
              preservationState: "unknown-unproven",
              recheckAvailable: true,
              explicitNewIntentAvailable: true,
              sendEnabled: false,
              stopEnabled: false,
              reason: codes.controlOutcomeUnconfirmed,
            }),
            ...identity,
          };
    const replies = limit > 0 ? record.runner.recentWorkerReplies(limit) : [];
    const historyComplete = limit > 0 && !!current && record.runner.workerHistoryComplete();
    try {
      verify.binding();
    } catch {
      return;
    }
    try {
      verify.source();
    } catch {
      return unavailable();
    }
    const live =
      snapshot &&
      projectAntigravityQuota(
        host.dataDir,
        sessionId,
        record,
        record.idleCliVersion.cliDatabaseIdentity,
        snapshot,
        {
          cold: false,
          worker: record.quotaWorkerAuthority ?? null,
          verifySource: () => {
            verify.source();
            return true;
          },
        },
      );
    return {
      ...identity,
      live,
      ...(queue && { queue }),
      ...(current && { settings: { ...projectAntigravitySettings(current), writable: {} } }),
      replies,
      historyComplete,
    };
  };
  const initial = refresh();
  return initial && { ...initial, refresh };
}

export function readAntigravityWorkerState(
  host: AntigravitySessionHost,
  sessionId: string,
  workspaceId: string,
  limit: number,
  {
    enabled,
    deleting,
    record,
    targets,
    shared,
  }: {
    enabled: () => boolean;
    deleting: () => boolean;
    record?: AntigravityRunnerRecord;
    targets: AntigravityTargets;
    shared: AntigravitySharedBindings;
  },
) {
  if (!enabled()) return;
  if (!record) {
    const verify = targets.captureWorkerQueueBinding(sessionId, workspaceId);
    return (
      verify &&
      readAntigravityWorkerQueue(host, sessionId, workspaceId, () => {
        if (!enabled() || deleting()) throw new AcpUndispatchedError("session-unavailable");
        verify();
      })
    );
  }
  if (record.workspaceId !== workspaceId) return;
  return readAntigravityWorkerSnapshot(host, record, sessionId, limit, {
    binding: () => {
      if (deleting()) throw new AcpUndispatchedError("session-unavailable");
      targets.verifyBinding(sessionId, record);
    },
    source: () => {
      if (record.launchRevision !== host.launchRevision?.())
        throw new AcpUndispatchedError("session-unavailable");
      targets.verifyWorkerRead(sessionId, record, shared);
    },
  });
}
