import { bindWorkerQuotaAuthority } from "../../sessions/lane-observer";
import type { AcpPromptAttachmentSupport } from "../../acp-prompt-attachments";
import type { AntigravitySessionHost } from "./session-host";
import { antigravityLiveState } from "./control-capabilities";
import { AntigravityAttachmentLifecycle } from "./attachment-lifecycle";
import { AntigravityListRecovery } from "./list-recovery";
import { AntigravityOptions } from "./session-options";
import { AntigravityTargets, readableRunner, type AntigravityTarget } from "./session-target";
import { managedSessionHasUnknownCommands } from "../../managed-ledger";
import { projectAntigravityQuota, recheckAntigravityQueueQuota } from "./usage-limit-state";
import { bindSerialProviderQuota } from "../../sessions/serial-queue-provider-state";

export async function antigravityLiveRead(
  host: AntigravitySessionHost,
  targets: AntigravityTargets,
  attachments: AntigravityAttachmentLifecycle,
  options: AntigravityOptions,
  listRecovery: AntigravityListRecovery,
  acpEnabled: boolean,
  sessionId: string,
  supervision: boolean,
  withAttachments = false,
  onTarget?: (target: AntigravityTarget) => void,
  verifyQuotaSource?: (target: AntigravityTarget, library: string | null | undefined) => boolean,
): Promise<Record<string, unknown> & { promptAttachments?: AcpPromptAttachmentSupport }> {
  try {
    return await targets.read(sessionId, true, async (target) => {
      onTarget?.(target);
      const executable = host.sessions.antigravityControlExecutable();
      const cached = target.residentRead ?? attachments.get(sessionId);
      const unknown =
        cached?.runner.snapshot().status === "outcome-unknown" ||
        managedSessionHasUnknownCommands(host.dataDir, sessionId);
      const current = readableRunner(cached, target);
      const { snapshot, canAttach } = antigravityLiveState(current, {
        inactiveRevision: () => attachments.inactiveRevision(sessionId, cached),
        supervision,
        unknown,
        currentLaunch: cached?.launchRevision === host.launchRevision?.(),
      });
      const library =
        target.attachmentVersion?.cliDatabaseIdentity ?? cached?.idleCliVersion.cliDatabaseIdentity;
      const live = projectAntigravityQuota(host.dataDir, sessionId, target, library, snapshot, {
        cold: !current,
        verifySource: () => verifyQuotaSource?.(target, library) === true,
        ...(supervision && { worker: cached?.quotaWorkerAuthority ?? null }),
      });
      let promptAttachments: AcpPromptAttachmentSupport | undefined;
      if (withAttachments && canAttach && !live.usageLimit && live.usageLimitPending !== true) {
        if (current) promptAttachments = current.client.compatibility?.promptAttachments;
        else if (!cached?.runner.policyActiveTurn)
          promptAttachments = await options.probeAttachments(
            executable,
            Boolean(target.binding?.slotId),
          );
      }
      const result = {
        ...live,
        ...(promptAttachments && { promptAttachments }),
        sessionId,
        runtimeBootId: host.runtimeBootId,
        workspaceId: target.workspaceId,
      };
      if (!supervision)
        bindSerialProviderQuota(result, (database) =>
          recheckAntigravityQueueQuota(
            database,
            sessionId,
            target,
            library,
            () =>
              host.store.sessions.get(sessionId)?.workspace_id === target.workspaceId &&
              verifyQuotaSource?.(target, library) === true,
            () => {
              const resident = attachments.get(sessionId);
              const current = readableRunner(resident, target)?.snapshot();
              return (
                live.usageLimit != null ||
                current?.usageLimitPending === true ||
                current?.usageLimit != null
              );
            },
          ),
        );
      if (supervision && live.usageLimit && cached?.quotaWorkerAuthority)
        bindWorkerQuotaAuthority(result, cached.quotaWorkerAuthority.current);
      return result;
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "open-in-original-client";
    listRecovery.observe(sessionId, reason);
    return Promise.resolve({
      sessionId,
      executionMode: "acp-managed",
      runtimeBootId: host.runtimeBootId,
      workspaceId: host.store.sessions.get(sessionId)?.workspace_id ?? null,
      status: "unsupported",
      revision: 0,
      turnId: null,
      sendEnabled: false,
      stopEnabled: false,
      approvals: [],
      reason,
    });
  }
}
