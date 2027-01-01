import { readFromSession, type SessionReadDelivery } from "./read-delivery";
import { randomUUID } from "node:crypto";
import {
  HISTORY_SEARCH_METHODS,
  REMOTE_CAPABILITIES,
  REMOTE_CONTROL_OUTCOMES,
  parseRemoteErrorCode,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  sessionProviderCapabilities,
  sessionResumeCommandScope,
  type HistoryReference,
  type ManagedAgent,
  type SessionApprovalAuditContext,
  type ResolvedHistoryReference,
} from "@agentkib/runtime-protocol";
import {
  historyInputHash,
  historyLocation,
  historyReferences,
  historyText,
} from "./history-references";
import * as readRequestErrors from "./read-request-errors";
import { approvalAuditEvidence } from "@agentkib/backend/approval-audit-decisions";
import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
  hasPendingRows,
  interactionFor,
  refusedReceiptReason,
  sendModelReceiptRefusal,
} from "./session-control-reasons";
import { HttpError } from "./http-error";
import type { QueueEntry } from "./session-capability-projection";
import {
  describePendingInteractions,
  resolvePendingInteractionDecision,
} from "./pending-interactions";
import type { ConversationResponse } from "./conversation-transport";
import { RuntimeRequestError } from "../runtime-host";
import type { ReadCatalogWorkspaces } from "./catalog-read";
import { snapshotField } from "./catalog-stream";
import { type WebDevice, digest } from "./service-types";
import { registeredWorkspaces } from "./server-lifecycle";
import type { WebAccessService } from "./service";

export { queueEntryHasAttachments } from "./session-capability-projection";

export function isOwnerWaitQueueEntry(item: QueueEntry, workspaceId: string) {
  return (
    item?.ownerWait === true &&
    typeof item.id === "string" &&
    typeof item.ownerWaitDeviceId === "string" &&
    item.ownerWaitWorkspaceId === workspaceId &&
    ((item.status === "pending" &&
      (item.reason === "codex-waiting-for-owner" || item.reason === "codex-owner-wait-paused")) ||
      (item.status === "unknown" && item.reason === REMOTE_ERROR_CODES.controlOutcomeUnconfirmed))
  );
}

export async function codexScope(
  svc: WebAccessService,
  sessionId: string,
  hash: string,
  codexOnly = true,
) {
  return (await sessionScope(svc, sessionId, hash, codexOnly)).workspace_id;
}

export async function sessionScope(
  svc: WebAccessService,
  sessionId: string,
  hash: string,
  codexOnly: boolean,
) {
  const session = await svc.catalogSession(sessionId);
  const device = svc.grant(hash);
  if (
    !session ||
    (codexOnly && session.agent !== "codex") ||
    (!(session.workspaceRegistered === true && svc.isFullAccess(device)) &&
      !(await svc.workspaceAllowed(session.workspace_id, device)))
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  return session;
}

export async function lanCodexScopeAllowed(
  svc: WebAccessService,
  sessionId: string,
  workspaceId: string,
) {
  // LAN has no workspace allowlist; retain its existing registered-session
  // boundary without granting file access or managed lifecycle permissions.
  const session = await svc.catalogSession(sessionId);
  if (session?.agent !== "codex" || session.workspace_id !== workspaceId) return false;
  return (await registeredWorkspaces(svc)).some((row) => row.id === workspaceId);
}

export async function queueScope(
  svc: WebAccessService,
  sessionId: string,
  hash: string,
  codexOnly = true,
) {
  if (svc.options.mode !== "lan") return codexScope(svc, sessionId, hash, codexOnly);
  // Use the same registered Codex scope as LAN send. LAN has no workspace allowlist.
  const session = await svc.catalogSession(sessionId);
  const workspaceId = session?.workspace_id;
  if (
    session?.agent !== "codex" ||
    !workspaceId ||
    !(await registeredWorkspaces(svc)).some(({ id }) => id === workspaceId)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  svc.grant(hash, REMOTE_CAPABILITIES.device.send);
  return workspaceId;
}

export async function ownerWaitQueue(
  svc: WebAccessService,
  sessionId: string,
  workspaceId: string,
  delivery?: SessionReadDelivery,
) {
  const result = (await readFromSession(
    svc,
    { operation: "queue-list", sessionId, ownerWaitOnly: true },
    delivery,
    undefined,
    true,
  )) as { data?: QueueEntry[] };
  return (result.data ?? []).filter((row) => isOwnerWaitQueueEntry(row, workspaceId));
}

function historyFields<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new HttpError(
      400,
      error instanceof Error
        ? (parseRemoteErrorCode(error.message) ?? REMOTE_ERROR_CODES.requestFailed)
        : REMOTE_ERROR_CODES.invalidHistoryReference,
    );
  }
}

export function historyWorkspaceAllowed(svc: WebAccessService, id: string, device: WebDevice) {
  return (
    svc.isFullAccess(device) ||
    svc.options.mode === "lan" ||
    svc.config.allowedWorkspaceIds?.includes(id) === true
  );
}

export async function historyAccessScope(
  svc: WebAccessService,
  hash: string,
  catalogWorkspaces?: ReadCatalogWorkspaces,
) {
  const device = svc.grant(hash);
  const identity = JSON.stringify(device);
  const boot = svc.bootId;
  // Registration can change while a catalog snapshot awaits aliases, without changing device grants.
  // LAN already grants reads over registered workspaces; its config has no workspace list.
  const registrations = await (catalogWorkspaces?.() ?? registeredWorkspaces(svc));
  const workspaces = registrations
    .filter(({ id }) => historyWorkspaceAllowed(svc, id, device))
    .map(({ id }) => id)
    .sort();
  const current = svc.grant(hash);
  if (boot !== svc.bootId || JSON.stringify(current) !== identity)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
      REMOTE_ERROR_CODES.accessChanged,
    );
  return { workspaces, registrations, token: digest(JSON.stringify([boot, current, workspaces])) };
}

export async function historyScope(svc: WebAccessService, hash: string) {
  const access = await historyAccessScope(svc, hash);
  const catalog = (await svc.scopeCatalog()) as {
    sessions?: { id: string; workspace_id: string; indexedSessionIds?: string[] }[];
  };
  if ((await historyAccessScope(svc, hash)).token !== access.token)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
      REMOTE_ERROR_CODES.accessChanged,
    );
  const allowedSessionIds = [
    ...new Set(
      (catalog.sessions ?? [])
        .filter((item) => access.workspaces.includes(item.workspace_id))
        .flatMap((item) => item.indexedSessionIds ?? [item.id]),
    ),
  ].sort();
  const targetSessionIds = (catalog.sessions ?? [])
    .filter((item) => access.workspaces.includes(item.workspace_id))
    .map((item) => item.id)
    .sort();
  return {
    workspaces: access.workspaces,
    token: access.token,
    allowedSessionIds,
    targetSessionIds,
    key: digest(JSON.stringify([access.token, allowedSessionIds, targetSessionIds])),
  };
}

export function checkPairedHostScope(svc: WebAccessService, hash: string) {
  svc.grant(hash);
  if (svc.options.acceptanceSessionId && hash !== "desktop-local")
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionControlNotAllowed);
}

export function approvalAuditSource(
  svc: WebAccessService,
  hash: string,
  device: WebDevice,
  client: unknown,
): SessionApprovalAuditContext {
  const credential = svc.credentials.find((row) => row.hash === hash);
  // Client kind is presentation metadata. Identity and control grants still come from pairing.
  const phone = client === "mobile" || !!credential?.account?.sessionId;
  return {
    source: {
      kind: hash === "desktop-local" ? "desktop" : phone ? "phone" : "web",
      deviceId: device.id,
    },
  };
}

export async function recordExpiredApproval(
  svc: WebAccessService,
  context: SessionApprovalAuditContext,
  snapshot: unknown,
  params: Record<string, unknown>,
  pairedChoice?: { id: string; device: WebDevice },
) {
  const { operation, sessionId, requestId } = params;
  if (!svc.options.sessionRequest || (operation !== "approve" && operation !== "answer")) return;
  if (pairedChoice && typeof sessionId === "string") {
    const descriptions = await pendingInteractionDescriptions(
      svc,
      sessionId,
      snapshot,
      pairedChoice.device,
      true,
    ).catch(() => undefined);
    const nativeId = operation === "approve" ? params.approvalId : params.questionId;
    const interaction = interactionFor(
      descriptions,
      operation === "approve" ? "approval" : "question",
      nativeId,
      params.turnId,
    );
    if (!interaction) return;
    const approvals = snapshotField(snapshot, "approvals");
    const nativeApproval = Array.isArray(approvals)
      ? approvals.find(
          (item) =>
            snapshotField(item, "requestId") === nativeId &&
            snapshotField(item, "turnId") === params.turnId,
        )
      : undefined;
    const selected = resolvePendingInteractionDecision(
      interaction,
      nativeApproval,
      pairedChoice.id,
    );
    if (!selected?.decision.available) return;
    params = {
      ...params,
      decision: selected.nativeChoice,
      nativeDecision: selected.nativeDecision,
    };
  }
  // A stale request alone is not proof an approval existed. Bind the record to native evidence.
  const evidence = await readApprovalEvidence(svc, snapshot, params);
  if (!evidence.risk || !evidence.decision) return;
  await svc
    .requestSession(
      {
        operation: "approval-audit-expired",
        sessionId,
        requestId,
        deviceId: context.source.deviceId,
        interactionKind: operation === "approve" ? "approval" : "question",
      },
      undefined,
      false,
      { ...context, ...evidence },
    )
    .catch(() => undefined);
}

export async function readApprovalEvidence(
  svc: WebAccessService,
  snapshot: unknown,
  params: Record<string, unknown>,
) {
  try {
    const workspaceId = snapshotField(snapshot, "workspaceId");
    const workspace =
      typeof workspaceId === "string"
        ? (await registeredWorkspaces(svc)).find((item) => item.id === workspaceId)
        : undefined;
    return await approvalAuditEvidence(snapshot, params, workspace?.path);
  } catch {
    // Audit evidence is optional and must not alter dispatch authorization or the decision.
    return {};
  }
}

export async function recordStaleClientApproval(
  svc: WebAccessService,
  hash: string,
  context: SessionApprovalAuditContext,
  params: Record<string, unknown> & { sessionId: string },
  permission: "approve" | "send",
  decisionId?: string,
) {
  const boot = svc.bootId;
  const { sessionId } = params;
  const snapshot = await svc.runtime({
    operation: "live",
    sessionId,
    experimentalEnabled: true,
  });
  const device = svc.grant(hash, permission);
  if (
    boot !== svc.bootId ||
    device.id !== context.source.deviceId ||
    !snapshotField(snapshot, "runtimeBootId") ||
    !(await svc.controlsEnabledForSnapshot(sessionId, snapshot, device))
  )
    return;
  if (boot === svc.bootId && svc.grant(hash, permission) === device)
    await recordExpiredApproval(
      svc,
      context,
      snapshot,
      params,
      decisionId ? { id: decisionId, device } : undefined,
    );
}

export async function approvalAuditPage(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  url: URL,
) {
  if (!svc.options.sessionRequest)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.capabilityUnavailable.http.overrides.handlerUnavailable,
      REMOTE_ERROR_CODES.capabilityUnavailable,
    );
  if (
    [...url.searchParams.keys()].some((key) => key !== "before" && key !== "limit") ||
    url.searchParams.getAll("before").length > 1 ||
    url.searchParams.getAll("limit").length > 1
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidApprovalAuditQuery);
  const before = url.searchParams.get("before");
  if (before !== null && !/^[A-Za-z0-9_-]{1,160}$/.test(before))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidApprovalAuditQuery);
  const limit = Number(url.searchParams.get("limit") ?? "30");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidApprovalAuditQuery);
  const scope = async (captureLease = false) => {
    checkPairedHostScope(svc, hash);
    const boot = svc.bootId;
    const device = svc.grant(hash);
    const readerScope = svc.readerScope();
    const lease =
      captureLease && hash !== "desktop-local" ? await svc.workspaceFileLease(true) : undefined;
    const workspaces =
      hash === "desktop-local"
        ? undefined
        : (lease?.workspaces ?? (await registeredWorkspaces(svc)))
            .filter(
              (item) =>
                svc.isFullAccess(device) ||
                svc.options.mode === "lan" ||
                svc.config.allowedWorkspaceIds?.includes(item.id),
            )
            .map(({ id, path }) => ({ id, path }))
            .sort((a, b) => a.id.localeCompare(b.id));
    if (svc.bootId !== boot || svc.grant(hash) !== device || svc.readerScope() !== readerScope)
      throw new HttpError(
        REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
        REMOTE_ERROR_CODES.accessChanged,
      );
    return { snapshot: { boot, readerScope, device, workspaces }, lease };
  };
  const { snapshot: initial, lease } = await scope(true);
  const result = await svc
    .requestSession({
      operation: "approval-audit-list",
      ...(before !== null ? { before } : {}),
      limit,
      ...(initial.workspaces ? { workspaces: initial.workspaces } : {}),
    })
    .catch((error: unknown) => {
      const detail =
        error instanceof RuntimeRequestError ? snapshotField(error.data, "detail") : undefined;
      if (detail === REMOTE_ERROR_CODES.invalidApprovalAuditCursor)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidApprovalAuditQuery);
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.approvalAuditUnavailable);
    });
  if (lease) await lease.confirm();
  if (JSON.stringify(initial) !== JSON.stringify((await scope()).snapshot))
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
      REMOTE_ERROR_CODES.accessChanged,
    );
  return svc.json(res, 200, result);
}

async function approvalRuleScope(
  svc: WebAccessService,
  hash: string,
  workspaceId: string | undefined,
  write = false,
) {
  checkPairedHostScope(svc, hash);
  const device =
    write || workspaceId === undefined ? svc.fullAccess(hash, "settings") : svc.grant(hash);
  const boot = svc.bootId;
  const allowsWorkspace = (caller: WebDevice) =>
    !workspaceId ||
    svc.isFullAccess(caller) ||
    svc.options.mode === "lan" ||
    svc.config.allowedWorkspaceIds?.includes(workspaceId);
  if (!allowsWorkspace(device))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  const lease = workspaceId ? await svc.workspaceFileLease(true) : undefined;
  const workspace = workspaceId
    ? (lease?.workspaces ?? (await registeredWorkspaces(svc))).find(
        (item) => item.id === workspaceId,
      )
    : undefined;
  if (workspaceId && !workspace)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  const canonical = workspace ? await realpath(workspace.path).catch(() => undefined) : undefined;
  if (lease) await lease.confirm();
  const pathKey = (path: string) =>
    process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
  const current =
    write || workspaceId === undefined ? svc.fullAccess(hash, "settings") : svc.grant(hash);
  if (current !== device || boot !== svc.bootId)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
      REMOTE_ERROR_CODES.accessChanged,
    );
  const full = svc.isFullAccess(current);
  if (
    !allowsWorkspace(current) ||
    (workspace && (!canonical || pathKey(canonical) !== pathKey(workspace.path)))
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  return {
    canonical,
    canRevoke: full && current.settings === true && svc.controlsEnabled(undefined, current),
    device,
    boot,
  };
}

export async function approvalRuleRequest(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  workspaceId?: string,
  revoke?: { agent: ManagedAgent; ruleId: string },
) {
  const service = svc.options.approvalRules;
  if (!service)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.capabilityUnavailable.http.overrides.handlerUnavailable,
      REMOTE_ERROR_CODES.capabilityUnavailable,
    );
  const scope = await approvalRuleScope(svc, hash, workspaceId, revoke !== undefined);
  const recheck = async () => {
    const next = await approvalRuleScope(svc, hash, workspaceId, revoke !== undefined);
    if (
      next.device !== scope.device ||
      next.boot !== scope.boot ||
      next.canonical !== scope.canonical
    )
      throw new HttpError(
        REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
        REMOTE_ERROR_CODES.accessChanged,
      );
  };
  const context = {
    ...(scope.canonical ? { workspace: scope.canonical } : {}),
    includeGlobal: workspaceId === undefined,
    dataDir: svc.options.dataDir,
    authorizeWrite: recheck,
  };
  if (revoke) {
    try {
      await service.revoke(context, revoke.agent, revoke.ruleId);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const reason = error instanceof Error ? error.message : "";
      if (reason === "approval-rule-read-only")
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.approvalRuleReadOnly);
      if (reason === "approval-rule-stale")
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.approvalRuleStale);
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.approvalRuleRevokeFailed);
    }
    return svc.json(res, 200, { revoked: true });
  }
  const result = await service.list(context).catch(() => {
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.approvalRulesUnavailable);
  });
  await recheck();
  return svc.json(res, 200, {
    providers: result.providers,
    rules: result.rules
      .filter((rule) => (rule.scope === "global") === (workspaceId === undefined))
      .map((rule) => ({ ...rule, revocable: rule.revocable && scope.canRevoke })),
  });
}

export async function historyTargetScope(svc: WebAccessService, sessionId: string, hash: string) {
  if (svc.options.mode !== "lan") return codexScope(svc, sessionId, hash, false);
  const scope = await historyScope(svc, hash);
  if (!scope.targetSessionIds.includes(sessionId))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
}

export async function resumeCommandScope(svc: WebAccessService, sessionId: string, hash: string) {
  const access = await historyAccessScope(svc, hash);
  const catalog = (await svc.scopeCatalog()) as {
    sessions?: { id: string; workspace_id: string; agent: string; availability: string }[];
  };
  const session = catalog.sessions?.find(
    (item) => item.id === sessionId && item.availability === "readable",
  );
  const scope = sessionResumeCommandScope(session?.agent);
  if (!session || !scope || (scope === "desktop-local" && hash !== "desktop-local"))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  const workspace = (await registeredWorkspaces(svc)).find(
    (item) => item.id === session.workspace_id && access.workspaces.includes(item.id),
  );
  if (!workspace) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  let directory: string;
  let identity: string;
  try {
    directory = await realpath(workspace.path);
    const info = await stat(directory);
    if (!info.isDirectory()) throw new Error("not_directory");
    identity = JSON.stringify([session.agent, workspace.id, directory, info.dev, info.ino]);
  } catch {
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  }
  if ((await historyAccessScope(svc, hash)).token !== access.token)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
      REMOTE_ERROR_CODES.accessChanged,
    );
  return digest(JSON.stringify([access.token, identity]));
}

export async function historyCall(
  svc: WebAccessService,
  method: string,
  params: Record<string, unknown>,
  res?: ConversationResponse,
): Promise<unknown> {
  if (!svc.options.historyRequest)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.capabilityUnavailable.http.overrides.handlerUnavailable,
      REMOTE_ERROR_CODES.capabilityUnavailable,
    );
  if (res?.destroyed) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.historyRequestCancelled);
  const requestId = randomUUID();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let dispatched = false;
  let rejectCancelled: ((error: Error) => void) | undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancelled = reject;
  });
  const cancel = (timedOut = false) => {
    if (cancelled) return;
    cancelled = true;
    const deadline = REMOTE_ERROR_CONTRACT.historyReadTimeout;
    rejectCancelled?.(
      timedOut
        ? new HttpError(deadline.http.status, deadline.http.reasonFor, undefined, deadline.code)
        : HttpError.fromContract(REMOTE_ERROR_CONTRACT.historyRequestCancelled),
    );
    if (dispatched)
      void svc.options.historyRequest!(HISTORY_SEARCH_METHODS.cancel, { requestId }).catch(
        () => {},
      );
  };
  const disconnect = () => cancel();
  res?.once("close", disconnect);
  try {
    timer = setTimeout(() => cancel(true), 20_000);
    dispatched = true;
    return await Promise.race([
      svc.options.historyRequest(method, { ...params, requestId }),
      cancellation,
    ]);
  } catch (error) {
    const mapped = readRequestErrors.historyReadFailure(error);
    if (mapped)
      throw new HttpError(
        mapped.status,
        mapped.code,
        undefined,
        mapped.reason,
        mapped.category,
        mapped.retry,
      );
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    res?.removeListener("close", disconnect);
  }
}

export async function assertHistoryScope(svc: WebAccessService, hash: string, key: string) {
  if ((await historyScope(svc, hash)).key !== key)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
      REMOTE_ERROR_CODES.accessChanged,
    );
}

export async function resolveHistoryInput(
  svc: WebAccessService,
  body: Record<string, unknown>,
  hash: string,
  operation: string,
) {
  const references = historyFields(() => historyReferences(body.historyReferences));
  const inputHash = historyFields(() => historyInputHash(body, operation));
  const scope = await historyScope(svc, hash);
  if (references.some((item) => !scope.allowedSessionIds.includes(item.sessionId)))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  const resolved = (await historyCall(svc, HISTORY_SEARCH_METHODS.references, {
    references,
    allowedSessionIds: scope.allowedSessionIds,
  })) as { references: ResolvedHistoryReference[] };
  await assertHistoryScope(svc, hash, scope.key);
  const text = historyFields(() =>
    historyText(String(body.text ?? ""), references, resolved.references),
  );
  return { text, references, inputHash, scopeKey: scope.key };
}

/** A receipt freezes the accepted text. Replays compare reviewed input without re-reading sources. */
export function replayHistoryRequest(
  prior: Record<string, unknown> | undefined,
  body: Record<string, unknown>,
  operation: string,
  control: { priorUncertain: boolean },
): unknown | undefined {
  if (prior?.found !== true || (body.historyReferences === undefined && !prior.historyInputHash))
    return undefined;
  if (
    prior.sessionId !== body.sessionId ||
    prior.operation !== operation ||
    prior.historyInputHash !== historyFields(() => historyInputHash(body, operation))
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.requestIdConflict);
  if (prior.status === "accepted" && prior.ack && typeof prior.ack === "object") {
    control.priorUncertain = false;
    return prior.ack;
  }
  control.priorUncertain = prior.status !== REMOTE_CONTROL_OUTCOMES.notDispatched;
  const reason = refusedReceiptReason(prior, body.requestId, body.sessionId);
  const modelRefusal = sendModelReceiptRefusal(operation, reason);
  if (modelRefusal) throw modelRefusal;
  throw new HttpError(
    409,
    control.priorUncertain
      ? REMOTE_ERROR_CODES.outcomeUnknown
      : REMOTE_ERROR_CODES.controlPreflightRejected,
    undefined,
    reason,
  );
}

export async function historyRead(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  kind: string,
  body: Record<string, unknown>,
) {
  const scope = await historyScope(svc, hash);
  let params: Record<string, unknown>;
  let method: string;
  if (kind === "search") {
    const fields = ["query", "workspaceIds", "agents", "kinds", "archived", "cursor", "limit"];
    if (Object.keys(body).some((key) => !fields.includes(key)) || typeof body.query !== "string")
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidHistoryQuery);
    if (
      body.workspaceIds !== undefined &&
      (!Array.isArray(body.workspaceIds) ||
        body.workspaceIds.some((id) => typeof id !== "string" || !scope.workspaces.includes(id)))
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    params = { ...body };
    method = HISTORY_SEARCH_METHODS.query;
  } else if (kind === "locate") {
    params = historyFields(() => historyLocation(body)) as unknown as Record<string, unknown>;
    if (!scope.allowedSessionIds.includes(String(params.sessionId)))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    method = HISTORY_SEARCH_METHODS.locate;
  } else {
    if (Object.keys(body).some((key) => key !== "references"))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidHistoryReferences);
    const references = historyFields(() => historyReferences(body.references));
    if (references.some((item) => !scope.allowedSessionIds.includes(item.sessionId)))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    params = { references };
    method = HISTORY_SEARCH_METHODS.references;
  }
  const result = await historyCall(
    svc,
    method,
    { ...params, allowedSessionIds: scope.allowedSessionIds },
    res,
  );
  await assertHistoryScope(svc, hash, scope.key);
  if (kind === "references") {
    const resolved = result as { references: ResolvedHistoryReference[] };
    const text = historyFields(() =>
      historyText("", params.references as HistoryReference[], resolved.references),
    );
    return svc.json(res, 200, { references: resolved.references, text });
  }
  return svc.json(res, 200, result);
}

export function sessionProviderOperation(
  svc: WebAccessService,
  agent: ManagedAgent,
  operation: "options" | "create",
) {
  if (
    !(svc.options.sessionRequest || svc.options.sessionProviderRequest) ||
    !sessionProviderCapabilities(agent)
  )
    return;
  return (params: unknown) =>
    svc.requestSession({
      ...(params as Record<string, unknown>),
      agent,
      operation: `provider-${operation}`,
    });
}

export async function sessionCreationOptions(
  svc: WebAccessService,
  agent: ManagedAgent,
  workspaceId: string | undefined,
) {
  const unsupported = { available: false, reason: REMOTE_ERROR_CODES.unsupportedHost };
  if (agent === "devin" || agent === "deepseek-harness") {
    const verified =
      agent === "devin" ? svc.options.verifiedDevinManaged : svc.options.verifiedDshFollower;
    if (verified !== true) return unsupported;
  }
  const registered = sessionProviderOperation(svc, agent, "options");
  if (registered) {
    const workspaceScoped =
      sessionProviderCapabilities(agent)?.create.catalogScope === "workspace" &&
      (agent !== "claude-code" || svc.options.verifiedClaudeManaged === true);
    return svc.runtime(
      { operation: "provider-options" },
      registered(workspaceScoped && workspaceId ? { workspaceId } : {}),
    );
  }

  switch (agent) {
    case "codex":
      return svc.codexSessionRequest?.({ operation: "options" }) ?? unsupported;
    case "claude-code":
      return (
        svc.claudeSessionRequest?.({
          operation: "options",
          ...(workspaceId && svc.options.verifiedClaudeManaged ? { workspaceId } : {}),
        }) ?? unsupported
      );
    case "deepseek-harness":
      return svc.runtime({
        operation: "dsh-options",
        ...(workspaceId ? { includeModels: true } : {}),
      });
    case "devin":
      return svc.runtime({ operation: "devin-options" });
    default:
      return unsupported;
  }
}

export async function pendingInteractionDescriptions(
  svc: WebAccessService,
  sessionId: string | undefined,
  snapshot: unknown,
  device: WebDevice,
  enabled: boolean,
) {
  const workspaceId = snapshotField(snapshot, "workspaceId");
  const workspaceRoot =
    hasPendingRows(snapshot, "approvals") && typeof workspaceId === "string"
      ? (await registeredWorkspaces(svc)).find((item) => item.id === workspaceId)?.path
      : undefined;
  return describePendingInteractions(snapshot, {
    sessionId,
    workspaceRoot,
    approve: device.approve,
    send: device.send,
    extendedApproval: device.extendedApproval === true,
    enabled,
  });
}

export function sessionReadAccess(svc: WebAccessService, hash: string, sessionId: string) {
  return {
    grant: () => svc.grant(hash),
    boot: () => svc.bootId,
    readerScope: () => svc.readerScope(),
    workspace: () => codexScope(svc, sessionId, hash, false),
    allowed: (workspace: string, device: WebDevice) =>
      svc.isFullAccess(device) || svc.config.allowedWorkspaceIds?.includes(workspace) === true,
    request: (params: unknown) => svc.runtime(params),
  };
}
