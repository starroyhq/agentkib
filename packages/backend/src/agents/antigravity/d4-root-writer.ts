import { observeD4RootWrite, type AntigravityD4RootObserver } from "./d4-root-observer";
import type { AntigravityRunnerRecord } from "./session-target";
import type { AntigravitySessionHost } from "./session-host";
export function observeCreateRoot(
  host: AntigravitySessionHost,
  boot: string,
  request: { deviceId: string; workspaceId: string; requestId: string },
  record: AntigravityRunnerRecord,
  session?: string,
) {
  observeD4RootWrite(
    host.observeD4Root,
    "create",
    boot,
    request.deviceId,
    request.workspaceId,
    record.idleCliVersion.cliDatabaseIdentity ?? "",
    record.nativeId,
    request.requestId,
    session,
  );
}
export function observeSendRoot(
  host: AntigravitySessionHost,
  boot: string,
  request: { deviceId?: string; workspaceId?: string; requestId: string; sessionId: string },
  record: AntigravityRunnerRecord,
  physical: string,
) {
  observeD4RootWrite(
    host.observeD4Root,
    "send",
    boot,
    request.deviceId ?? "",
    request.workspaceId ?? record.workspaceId,
    physical,
    record.nativeId,
    request.requestId,
    request.sessionId,
  );
}
export function observeFinalSendRoot(
  host: AntigravitySessionHost,
  boot: string,
  request: { deviceId?: string; workspaceId?: string; requestId: string; sessionId: string },
  record: AntigravityRunnerRecord,
) {
  const physical = record.idleCliVersion.cliDatabaseIdentity;
  if (physical) observeSendRoot(host, boot, request, record, physical);
}
export function observeAttachRoot(
  host: AntigravitySessionHost,
  session: string,
  workspace: string,
  nativeId: string,
  physical: string,
) {
  observeD4RootWrite(
    host.observeD4Root,
    "attach",
    host.runtimeBootId ?? "",
    "managed-attachment",
    workspace,
    physical,
    nativeId,
    undefined,
    session,
  );
}
