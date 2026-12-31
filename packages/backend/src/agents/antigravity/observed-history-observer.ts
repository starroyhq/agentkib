import * as observedHistory from "./observed-history";
import { observeD4History } from "../../d4/receipt-observer";
import type { AntigravitySessionHost } from "./session-host";
import { recordAntigravityPromptTerminal } from "./prompt-terminal";
import { anchorWorkerReportMessage } from "../../worker-report-ledger";
import type { AntigravityRunnerRecord } from "./session-target";

type RecordLike = AntigravityRunnerRecord;

/** Keeps the history projection and D4 diagnostic observation on one read-only boundary. */
export function observeAntigravityHistory(
  attachments: { get(id: string): RecordLike | undefined },
  sessionId: string,
  live: Record<string, unknown>,
  runtimeBootId: string,
  verify: (id: string, record: RecordLike) => void,
) {
  const record = attachments.get(sessionId);
  const observation =
    record &&
    observedHistory.providerObservedRecord(record, live, runtimeBootId, () =>
      verify(sessionId, record),
    );
  observeD4History(
    observation,
    record?.runner.policyActiveTurn,
    sessionId,
    record?.nativeId,
    runtimeBootId,
  );
  return observation;
}

type SessionObservation = NonNullable<AntigravitySessionHost["observeD4Session"]>;

export function observeAntigravitySession(
  observe: AntigravitySessionHost["observeD4Session"],
  sessionId: () => string | undefined,
  workspaceId: string,
) {
  return (event: Parameters<SessionObservation>[0]) => {
    const id = sessionId();
    observe?.({ ...event, ...(id ? { sessionId: id } : {}), workspaceId });
  };
}

type PromptTerminalArgs = Parameters<typeof recordAntigravityPromptTerminal>;

export const observeAntigravityPromptTerminal = (...args: PromptTerminalArgs) =>
  recordAntigravityPromptTerminal(...args);

export const observeAntigravityNativeMessage = (
  dataDir: string,
  sessionId: string,
  requestId: string,
  id: string,
) =>
  anchorWorkerReportMessage(dataDir, sessionId, requestId, {
    type: "native-message",
    id,
  });

type PromptTerminalClaim = Parameters<typeof recordAntigravityPromptTerminal>[1];
type PromptTerminalIdentity = Omit<PromptTerminalClaim, "evidence"> & { evidence: unknown };
type PromptTerminalRecord = Parameters<typeof recordAntigravityPromptTerminal>[2];
type PromptTerminal = Parameters<typeof recordAntigravityPromptTerminal>[3];

export function antigravityPromptTerminalHandler(
  dataDir: string,
  identity: PromptTerminalIdentity,
  record: PromptTerminalRecord,
  currentRuntimeBootId?: string,
  verifyQuotaSource?: () => boolean,
  queuedTerminal?: () => Parameters<typeof recordAntigravityPromptTerminal>[6],
  quotaAuthority?: () => Parameters<typeof recordAntigravityPromptTerminal>[7],
) {
  return (terminal: PromptTerminal) =>
    recordAntigravityPromptTerminal(
      dataDir,
      { ...identity, evidence: JSON.stringify(identity.evidence) },
      record,
      terminal,
      currentRuntimeBootId,
      verifyQuotaSource,
      queuedTerminal?.(),
      quotaAuthority?.(),
    );
}

export function antigravityNativeMessageHandler(
  dataDir: string,
  sessionId: string,
  requestId: string,
) {
  return (id: string) => observeAntigravityNativeMessage(dataDir, sessionId, requestId, id);
}
