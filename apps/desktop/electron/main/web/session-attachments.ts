import {
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CONTRACT,
  type SessionAttachmentKinds,
} from "@agentkib/runtime-protocol";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import type { AttachmentFormat } from "./attachments";
import { queuedAttachmentSettlement, serialAttachmentResult } from "./claude-attachment-receipts";
import { codexScope } from "./session-history";
import { HttpError } from "./http-error";
import { registeredWorkspaces } from "./server-lifecycle";
import type { WebAccessService } from "./service";

/**
 * The form each executor takes attachments in, by execution mode. Whether a session takes them
 * now is its `attachments` capability; a mode missing here takes none.
 */
export const ATTACHMENT_FORMATS: Readonly<Record<string, AttachmentFormat>> = {
  "codex-managed": "codex",
  "codex-follower": "codex",
  "claude-managed": "claude",
  "claude-follower": "claude-terminal",
  "dsh-follower": "dsh",
  "devin-print": "acp",
  "acp-managed": "acp",
};

export type AttachmentAvailability = {
  available: boolean;
  reason?: string;
  attachmentKinds?: SessionAttachmentKinds;
};

export function attachmentInputFormat(
  format: AttachmentFormat | undefined,
  feature: AttachmentAvailability | undefined,
): AttachmentFormat | undefined {
  return format === "dsh" && feature?.attachmentKinds?.image === false ? "link" : format;
}

async function terminalAttachmentInput(
  svc: WebAccessService,
  hash: string,
  workspaceId: string,
  input: {
    deviceId: string;
    sessionId: string;
    ids: unknown;
    text: string;
    requestId: string;
    limitBytes: number;
  },
) {
  // Resolve the bound session's own root, which can be below the registered workspace.
  const context = (await svc.runtime({
    operation: "context",
    sessionId: input.sessionId,
    experimentalEnabled: true,
  })) as { available?: boolean; cwd?: string; executionMode?: string };
  if (
    context?.available !== true ||
    context.executionMode !== "claude-follower" ||
    typeof context.cwd !== "string" ||
    !isAbsolute(context.cwd)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.attachmentsUnavailable);
  const workspace = (await registeredWorkspaces(svc)).find(({ id }) => id === workspaceId);
  if (!workspace) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  const [root, cwd] = await Promise.all([
    realpath(workspace.path).catch(() => undefined),
    realpath(context.cwd).catch(() => undefined),
  ]);
  if (!root || !cwd || cwd !== context.cwd)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.attachmentsUnavailable);
  const within = relative(root, cwd);
  if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  const device = svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
  if (
    device.id !== input.deviceId ||
    !(await svc.workspaceAllowed(workspaceId, device)) ||
    device !== svc.grant(hash, REMOTE_CAPABILITIES.device.attachments)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  return [
    await svc.attachmentStore.inputForTerminal(
      input.deviceId,
      input.sessionId,
      input.ids,
      input.text,
      cwd,
      input.requestId,
      input.limitBytes,
    ),
  ];
}

export function assertQueueAttachmentGrant(
  svc: WebAccessService,
  hash: string,
  deviceId: string,
  stamp: string,
) {
  if (svc.options.mode === "lan")
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.attachmentsRequireSameOrigin);
  for (const permission of ["send", "advancedControl", "attachments"] as const) {
    if (svc.grant(hash, permission).id !== deviceId)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
  }
  if (stamp !== svc.grantStamp(hash))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
}

/** Both entry points must bind exactly the same host-owned references before dispatch. */
export async function prepareControlAttachments(
  svc: WebAccessService,
  hash: string,
  workspaceId: string,
  input: Parameters<typeof terminalAttachmentInput>[3] & {
    format: AttachmentFormat;
    queueKinds?: SessionAttachmentKinds;
    priorClaudeRequest?: boolean;
  },
) {
  const { format, deviceId, sessionId, requestId, ids, text, limitBytes, queueKinds } = input;
  const pinned = format === "claude" || format === "claude-terminal" || !!queueKinds;
  const alreadyPinned =
    pinned &&
    !queueKinds &&
    (input.priorClaudeRequest ??
      (await svc.attachmentStore.pendingRequests(sessionId)).some(
        (item) => item.deviceId === deviceId && item.requestId === requestId,
      ));
  const parts =
    format === "claude-terminal"
      ? await terminalAttachmentInput(svc, hash, workspaceId, input)
      : pinned
        ? await svc.attachmentStore.inputForAgent(
            deviceId,
            sessionId,
            ids,
            text,
            format,
            requestId,
            limitBytes,
            queueKinds,
          )
        : await svc.attachmentStore.input(deviceId, sessionId, ids, text, format, limitBytes);
  if (queueKinds) svc.uploadRecovery?.schedule();
  return { input: parts, newlyPinnedDevice: pinned && !alreadyPinned ? deviceId : undefined };
}

/** A missing receipt after a restart does not prove an existing pin was never dispatched. */
export async function assertNoPriorAttachment(
  svc: WebAccessService,
  deviceId: string,
  sessionId: string,
  requestId: string,
  control: { priorUncertain: boolean },
) {
  const state = await svc.attachmentStore.requestState(deviceId, sessionId, requestId);
  if (state === "settled") throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.requestIdConflict);
  if (state === "pending") {
    control.priorUncertain = true;
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.outcomeUnknown);
  }
}

/** Compare the original device's input without reopening an upload that may already be gone. */
export async function replayQueuedAttachments(
  svc: WebAccessService,
  prior: Record<string, unknown>,
  input: {
    hash: string;
    stamp: string;
    deviceId: string;
    sessionId: string;
    requestId: string;
    operation: "send" | "queue-add";
    body: Record<string, unknown>;
    control: { priorUncertain: boolean };
    publicInputHash?: string;
  },
) {
  const { hash, stamp, deviceId, sessionId, requestId, operation, body, control } = input;
  if (body.attachmentIds !== undefined) assertQueueAttachmentGrant(svc, hash, deviceId, stamp);
  const bound = await svc.attachmentStore.verifyReplay(
    deviceId,
    sessionId,
    body.attachmentIds,
    typeof body.text === "string" ? body.text : "",
    "acp",
    requestId,
  );
  if (!bound && body.attachmentIds === undefined) return;
  const workspaceId = await codexScope(svc, sessionId, hash, false);
  assertQueueAttachmentGrant(svc, hash, deviceId, stamp);
  if (prior.workspaceId && prior.workspaceId !== workspaceId)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  if (
    !bound ||
    prior.requestId !== requestId ||
    prior.sessionId !== sessionId ||
    prior.operation !== operation ||
    (body.text !== undefined && typeof body.text !== "string") ||
    body.historyReferences !== undefined ||
    body.resourceIds !== undefined ||
    (operation === "queue-add"
      ? !input.publicInputHash || prior.publicInputHash !== input.publicInputHash
      : prior.expectedRevision !== body.expectedRevision)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.requestIdConflict);
  const outcome = serialAttachmentResult(
    operation,
    prior.ack,
    requestId,
    sessionId,
    prior.runtimeBootId,
  );
  if (prior.status === "not-dispatched" && outcome === "not-dispatched") {
    await svc.attachmentStore.settleUndispatched(deviceId, sessionId, requestId);
    control.priorUncertain = false;
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.controlPreflightRejected);
  }
  if (prior.status !== "accepted" || (outcome !== "queued" && outcome !== "direct")) {
    control.priorUncertain = true;
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.outcomeUnknown);
  }
  const terminal = outcome === "queued" ? queuedAttachmentSettlement(prior) : undefined;
  if (outcome === "direct" || terminal) {
    if (terminal === "withdrawn")
      await svc.attachmentStore.settleUndispatched(deviceId, sessionId, requestId);
    else if (terminal === "sent")
      await svc.attachmentStore.settleQueued(deviceId, sessionId, requestId, String(prior.turnId));
    else await svc.attachmentStore.settle(deviceId, sessionId, requestId);
    assertQueueAttachmentGrant(svc, hash, deviceId, stamp);
  }
  control.priorUncertain = false;
  return prior.ack;
}
