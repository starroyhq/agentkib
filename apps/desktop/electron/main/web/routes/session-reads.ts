import {
  bindReadRefusal,
  deliverSessionJson,
  hasStagedRead,
  observeReadDelivery,
  readFromSession,
  sessionRequiresReadDelivery,
} from "../read-delivery";
import {
  HISTORY_SEARCH_METHODS,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ROUTE,
  REMOTE_ROUTE_PREFIXES,
  SESSION_ATTACHMENT_LIMITS,
  SESSION_ATTACHMENT_VIDEO_TYPES,
  managedAgentOf,
  sessionProviderDeclaration,
  claudeUpdateSummariesRequested,
  withoutClaudeUpdateSummaries,
  type RemoteErrorCode,
  type SessionScopeClaim,
} from "@agentkib/runtime-protocol";
import { projectQueueActionAck } from "../session-control-reasons";
import { isFinishedReceipt, type OutcomeReceipt } from "../control-receipt-observation";
import { HttpError } from "../http-error";
import { runtimeReadDetail } from "../read-request-errors";
import { beginScopedSessionRead, supportsScopedHttpReads } from "../session-read-exit";
import * as sessionReads from "../session-read-routes";
import {
  canDeleteOwnerWait,
  codexPermission,
  isCodexMode,
  publicQueuePauseReason,
  queueEntryText,
  type QueueEntry,
} from "../session-capability-projection";
import {
  correlatedControlOutcome,
  LocalConversationResponse,
  type ConversationResponse,
} from "../conversation-transport";
import { beginShadowRead } from "../session-scope-shadow-http";
import { catalogReadRequest, snapshotField } from "../catalog-stream";
import {
  queueEntryHasAttachments,
  isOwnerWaitQueueEntry,
  codexScope,
  sessionScope,
  lanCodexScopeAllowed,
  queueScope,
  ownerWaitQueue,
  historyScope,
  approvalAuditPage,
  approvalRuleRequest,
  resumeCommandScope,
  historyCall,
  assertHistoryScope,
  historyRead,
  sessionCreationOptions,
  sessionReadAccess,
} from "../session-history";
import { settleOutcome } from "../local-desktop";
import { files } from "../server-lifecycle";
import {
  projectSessionProvider,
  projectNewSessionOptions,
  projectSettings,
  projectGoal,
  contextResources,
  newSessionResources,
  readSessionCapabilities,
} from "../session-projection";
import { projectAgent } from "../session-actions";
import type { RouteContext, PostRouteContext, RouteHandler } from "../service-types";
import type { WebAccessService } from "../service";
import { ServerResponse } from "node:http";

export function shadowSessionRead(
  svc: WebAccessService,
  res: ConversationResponse,
  path: string,
  url: URL,
  hash: string,
  codexOnly: boolean,
) {
  if (svc.options.acceptanceSessionId) return;
  const lan = svc.options.mode === "lan";
  beginShadowRead(svc.options.scopeShadow, res, path, url, () => {
    const device = svc.grant(hash, undefined, true);
    return {
      stamp: svc.grantStamp(hash),
      workspaces: svc.config.allowedWorkspaceIds,
      allRegistered: svc.isFullAccess(device),
      codexOnly,
      lan,
    };
  });
}

export function claimedSessionRead(
  svc: WebAccessService,
  params: unknown,
  scope: SessionScopeClaim,
) {
  const { terminalDisplay, ...request } = params as Record<string, unknown>;
  return svc.options.sessionRequest!({
    host: { request, scope, ...(terminalDisplay === true && { terminalDisplay: true }) },
  });
}

/** Share the first rollout choice across every read contributing to one response. */
export function createScopedSessionReadPlan(svc: WebAccessService, hash: string) {
  const { scopeRuntime, scopeReplica, scopedSessionReads, sessionRequest } = svc.options;
  const runtime = scopeRuntime?.();
  const boot = runtime?.boot;
  const supportsScopedReads = supportsScopedHttpReads(runtime);
  let rollout: Promise<boolean> | undefined;
  return (
    res: ConversationResponse | undefined,
    sessionId: string,
    registeredLan = false,
    codexOnly = false,
    acceptGrantChange?: (stamp: string) => boolean,
  ) => {
    if (!sessionRequest || !scopedSessionReads || !scopeRuntime || !supportsScopedReads) return;
    const authorize = () => {
      const device = svc.grant(hash, undefined, true);
      return {
        stamp: svc.grantStamp(hash),
        claim: {
          workspaces:
            svc.isFullAccess(device) || (registeredLan && svc.options.mode === "lan")
              ? ("registered" as const)
              : (svc.config.allowedWorkspaceIds ?? []),
          ...(codexOnly && { agents: ["codex"] }),
        },
      };
    };
    svc.grant(hash);
    const requestedGrant = svc.grantStamp(hash);
    rollout ??= scopedSessionReads();
    return rollout.then((enabled) => {
      if (!enabled && !acceptGrantChange) return;
      // Only responses admitted by the old path can count toward observation.
      if (enabled && res) svc.options.scopeShadow?.cancel(res);
      svc.grant(hash);
      const current = scopeRuntime();
      if (current?.boot !== boot || !supportsScopedHttpReads(current))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
      const currentGrant = svc.grantStamp(hash);
      if (requestedGrant !== currentGrant && !acceptGrantChange?.(currentGrant))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
      if (!enabled) return;
      const selection = beginScopedSessionRead({
        enabled,
        sessionId,
        authorize,
        runtime: scopeRuntime,
        watermark: () => scopeReplica?.()?.watermark(),
        observe: (stamp) => scopeReplica?.()?.observeProof(stamp),
      });
      if (!selection) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
      return selection;
    });
  };
}

export type ScopedSessionReadPlan = ReturnType<typeof createScopedSessionReadPlan>;

export function scopedSessionRead(
  svc: WebAccessService,
  res: ConversationResponse | undefined,
  hash: string,
  sessionId: string,
  registeredLan = false,
  codexOnly = false,
  acceptGrantChange?: (stamp: string) => boolean,
) {
  return createScopedSessionReadPlan(svc, hash)(
    res,
    sessionId,
    registeredLan,
    codexOnly,
    acceptGrantChange,
  );
}

export async function catalogSession(svc: WebAccessService, sessionId: string) {
  type Scope = { id: string; agent: string; workspace_id: string; workspaceRegistered?: true };
  if (svc.options.supportsCatalogScope) {
    const result = (await svc.runtime({ operation: "catalog-scope", sessionId })) as
      | { handled: false }
      | { handled: true; session: Scope | null };
    if (result.handled) return result.session;
  }
  const catalog = (await svc.scopeCatalog()) as { sessions?: Scope[] };
  const row = catalog.sessions?.find((row) => row.id === sessionId);
  return row && { ...row, workspaceRegistered: undefined };
}

export async function scopeCatalog(svc: WebAccessService): Promise<unknown> {
  const flight = svc.catalogFlight;
  if (!flight || flight.boot !== svc.bootId || flight.readerScope !== svc.readerScope())
    return svc.runtime(catalogReadRequest("scope-fallback"));
  return svc.runtime({ operation: "catalog" }, flight.read);
}

async function conversationSessionImage(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  sessionId: string,
  imageId: string,
) {
  const request = { operation: "session-image", sessionId, imageId };
  const pending = svc.scopedSessionRead(res, hash, sessionId);
  const scoped = pending && (await pending);
  let result: unknown;
  let assertCurrent: (() => void) | undefined;
  if (scoped) {
    try {
      const reply = await scoped.execute((claim) => svc.runtime(request, undefined, claim));
      reply.assertCurrent();
      result = reply.result;
    } catch (error) {
      sessionReads.mapSessionImageFailure(
        sessionReads.mapScopeFailure(
          error,
          sessionReads.imageScopeChanged(),
          svc.options.mode !== "lan" && !svc.isFullAccess(svc.grant(hash)),
        ),
      );
    }
  } else {
    const reply = await sessionReads.legacySessionImage(
      sessionReadAccess(svc, hash, sessionId),
      request,
    );
    result = reply.result;
    assertCurrent = reply.assertCurrent;
  }
  // Only this separately bounded media route may exceed the usual 4 MiB JSON reply.
  const image = sessionReads.sessionImage(result);
  assertCurrent?.();
  return svc.json(res, 200, image, { maxBytes: 12 * 1024 * 1024 });
}

export function matchHistoryPost(
  svc: WebAccessService,
  { res, url, path, hash, trustedLocal, lan, body }: PostRouteContext,
): RouteHandler | undefined {
  if (path.startsWith(REMOTE_ROUTE_PREFIXES.history))
    return async () => {
      if (url.search) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidHistoryRequest);
      const kind = path.slice(REMOTE_ROUTE_PREFIXES.history.length);
      if (["search", "locate", "references"].includes(kind))
        return historyRead(svc, res, hash, kind, body);
      if (!trustedLocal || lan) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.ownerRequired);
      if (!svc.options.historyRequest)
        throw new HttpError(
          REMOTE_ERROR_CONTRACT.capabilityUnavailable.http.overrides.handlerUnavailable,
          REMOTE_ERROR_CODES.capabilityUnavailable,
        );
      let method: string;
      if (kind === "configure") {
        if (Object.keys(body).some((key) => key !== "enabled") || typeof body.enabled !== "boolean")
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidHistoryConfiguration);
        method = HISTORY_SEARCH_METHODS.configure;
      } else {
        if (Object.keys(body).length)
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidHistoryRequest);
        if (kind !== "clear" && kind !== "rebuild")
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.notFound);
        method = kind === "clear" ? HISTORY_SEARCH_METHODS.clear : HISTORY_SEARCH_METHODS.refresh;
      }
      return svc.json(res, 200, await svc.options.historyRequest(method, body));
    };
}

export function matchApprovalRead(
  svc: WebAccessService,
  { res, url, path, hash }: RouteContext,
): RouteHandler | undefined {
  if (path === REMOTE_ROUTE.approvalAudit) return () => approvalAuditPage(svc, res, hash, url);
  if (path === REMOTE_ROUTE.approvalRules)
    return () => {
      if (
        [...url.searchParams.keys()].some((key) => key !== "workspaceId") ||
        url.searchParams.getAll("workspaceId").length > 1
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidApprovalRuleRequest);
      const workspaceId = url.searchParams.get("workspaceId");
      return approvalRuleRequest(
        svc,
        res,
        hash,
        workspaceId === null ? undefined : svc.field(workspaceId),
      );
    };
}

export function matchSessionImage(
  svc: WebAccessService,
  { res, url, path, hash }: RouteContext,
): RouteHandler | undefined {
  if (path === REMOTE_ROUTE.sessionImages)
    return () => {
      if (
        [...url.searchParams.keys()].some((key) => !["sessionId", "imageId"].includes(key)) ||
        url.searchParams.getAll("sessionId").length !== 1 ||
        url.searchParams.getAll("imageId").length !== 1
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidImageRequest);
      return conversationSessionImage(
        svc,
        res,
        hash,
        svc.field(url.searchParams.get("sessionId")),
        svc.field(url.searchParams.get("imageId"), 512),
      );
    };
}

export function matchSessionMedia(
  svc: WebAccessService,
  { req, res, url, path, hash, trustedLocal }: RouteContext,
): RouteHandler | undefined {
  if (path !== REMOTE_ROUTE.sessionMedia) return;
  return async () => {
    const desktop = trustedLocal && res instanceof LocalConversationResponse;
    if (!desktop && !(res instanceof ServerResponse))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.notFound);
    if (
      [...url.searchParams.keys()].some(
        (key) => !["sessionId", "mediaId", ...(desktop ? ["range"] : [])].includes(key),
      ) ||
      url.searchParams.getAll("sessionId").length !== 1 ||
      url.searchParams.getAll("mediaId").length !== 1 ||
      url.searchParams.getAll("range").length > 1 ||
      !url.searchParams.get("sessionId") ||
      !url.searchParams.get("mediaId")
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionMediaInvalid);
    const sessionId = svc.field(url.searchParams.get("sessionId"));
    const mediaId = svc.field(url.searchParams.get("mediaId"), 512);
    const range = desktop ? (url.searchParams.get("range") ?? undefined) : req.headers.range;
    const request = {
      operation: "session-media",
      sessionId,
      mediaId,
      ...(range !== undefined && { range }),
    };
    const pending = svc.scopedSessionRead(res, hash, sessionId);
    const scoped = pending && (await pending);
    let result: unknown;
    let assertCurrent: (() => void) | undefined;
    if (scoped) {
      try {
        const reply = await scoped.execute((claim) => svc.runtime(request, undefined, claim));
        assertCurrent = reply.assertCurrent;
        result = reply.result;
      } catch (error) {
        sessionReads.mapSessionMediaFailure(
          sessionReads.mapScopeFailure(
            error,
            sessionReads.imageScopeChanged(),
            svc.options.mode !== "lan" && !svc.isFullAccess(svc.grant(hash)),
          ),
        );
      }
    } else {
      const reply = await sessionReads.legacySessionMedia(
        sessionReadAccess(svc, hash, sessionId),
        request,
      );
      result = reply.result;
      assertCurrent = reply.assertCurrent;
    }
    const body = result as
      | {
          mimeType?: unknown;
          base64?: unknown;
          start?: unknown;
          end?: unknown;
          total?: unknown;
        }
      | undefined;
    if (
      typeof body?.mimeType !== "string" ||
      !SESSION_ATTACHMENT_VIDEO_TYPES.includes(body.mimeType) ||
      typeof body.base64 !== "string" ||
      typeof body.start !== "number" ||
      typeof body.end !== "number" ||
      typeof body.total !== "number" ||
      ![body.start, body.end, body.total].every(Number.isSafeInteger) ||
      body.start < 0 ||
      body.end < body.start ||
      body.total <= body.end ||
      body.total > SESSION_ATTACHMENT_LIMITS.fileBytes ||
      body.base64.length !== Math.ceil((body.end - body.start + 1) / 3) * 4
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionMediaUnavailable);
    const { start, end, total, mimeType } = body;
    const bytes = Buffer.from(body.base64, "base64");
    if (bytes.length !== end - start + 1 || bytes.toString("base64") !== body.base64)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionMediaUnavailable);
    const status = range === undefined ? 200 : 206;
    assertCurrent?.();
    if (desktop) return res.endMedia(status, mimeType, Uint8Array.from(bytes).buffer);
    const headers = {
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "Content-Length": String(bytes.length),
      "Content-Type": mimeType,
      "Access-Control-Expose-Headers": "Retry-After, Accept-Ranges, Content-Range",
      ...(status === 206 && { "Content-Range": `bytes ${start}-${end}/${total}` }),
    };
    res.writeHead(status, headers);
    res.end(bytes);
  };
}

export function matchHistoryStatus(
  svc: WebAccessService,
  { res, url, path, hash }: RouteContext,
): RouteHandler | undefined {
  if (path === REMOTE_ROUTE.historyStatus)
    return async () => {
      if (url.search) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidHistoryRequest);
      const scope = await historyScope(svc, hash);
      const result = await historyCall(
        svc,
        HISTORY_SEARCH_METHODS.status,
        {
          allowedSessionIds: scope.allowedSessionIds,
        },
        res,
      );
      await assertHistoryScope(svc, hash, scope.key);
      return svc.json(res, 200, result);
    };
}

export function matchSessionRead(
  svc: WebAccessService,
  { res, url, path, hash, lan, legacyCodex }: RouteContext,
): RouteHandler | undefined {
  if (!legacyCodex && path === REMOTE_ROUTE.managedResources && url.searchParams.has("workspaceId"))
    return async () => svc.json(res, 200, await newSessionResources(svc, hash, url));
  if (
    path === REMOTE_ROUTE.managedSettings ||
    path === REMOTE_ROUTE.managedGoals ||
    path === REMOTE_ROUTE.managedResources
  )
    return async () => {
      const sessionId = svc.field(url.searchParams.get("sessionId"));
      // 与 projectCapabilities 一致：settings-state/usage/goal/context 都属于 advancedControl，
      // 只读设备即便是 full 模式也不能读取。
      const device = svc.fullAccess(hash, "advancedControl");
      const scope = await sessionScope(svc, sessionId, hash, legacyCodex);
      const workspaceId = scope.workspace_id;
      let result: unknown;
      if (path === REMOTE_ROUTE.managedSettings) {
        const settings = await svc.runtime({
          operation: "settings-state",
          sessionId,
          ...(scope.agent === "codex" ? { includeHistorical: true } : {}),
        });
        svc.fullAccess(hash, "advancedControl");
        const provider = projectSessionProvider(snapshotField(settings, "provider"));
        const usage =
          provider?.contextUsage === "last-request"
            ? undefined
            : await svc.runtime({ operation: "usage", sessionId }).catch((error) => {
                // Keep any history already returned with the settings.
                if (
                  !settings ||
                  typeof settings !== "object" ||
                  (!("historicalSettings" in settings) && !("historicalUsage" in settings))
                )
                  throw error;
                return undefined;
              });
        result = {
          sessionId,
          ...projectSettings(settings, usage, svc.isFullAccess(svc.grant(hash))),
        };
      } else if (path === REMOTE_ROUTE.managedGoals) {
        const goal = await svc.runtime({ operation: "goal", sessionId });
        svc.fullAccess(hash, "advancedControl");
        const capabilities = await svc.runtime({
          operation: "capabilities",
          sessionId,
          experimentalEnabled: true,
        });
        result = {
          sessionId,
          ...projectGoal(goal, capabilities),
        };
      } else {
        const directoryId = url.searchParams.get("directoryId") ?? undefined;
        if (directoryId && directoryId.length > 128)
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidDirectoryId);
        result = (await contextResources(svc, sessionId, device, workspaceId, directoryId))
          .response;
      }
      if (svc.fullAccess(hash, "advancedControl").id !== device.id)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
      await codexScope(svc, sessionId, hash, legacyCodex);
      return svc.json(res, 200, result);
    };
  if (path === REMOTE_ROUTE.managedProjectAgent)
    return () =>
      projectAgent(svc, res, hash, "GET", {
        operation: url.searchParams.get("operation") ?? "status",
        sessionId: url.searchParams.get("sessionId"),
      });
  if (path === REMOTE_ROUTE.managedCapabilities)
    return () => readSessionCapabilities(svc, res, hash, url, legacyCodex);
  if (path === REMOTE_ROUTE.managedQueue)
    return async () => {
      if (!legacyCodex && svc.options.mode === "lan")
        throw new HttpError(
          REMOTE_ERROR_CONTRACT.capabilityUnavailable.http.overrides.routeDenied,
          REMOTE_ERROR_CODES.capabilityUnavailable,
        );
      const sessionId = svc.field(url.searchParams.get("sessionId"));
      const permission = lan ? "send" : "advancedControl";
      const device = svc.grant(hash, permission);
      const grantStamp = svc.grantStamp(hash);
      const currentQueueGrant = (observeOnly = false) => {
        const current = svc.grant(hash, permission, observeOnly);
        if (current.id !== device.id)
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
        if (grantStamp !== svc.grantStamp(hash))
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
        return current;
      };
      bindReadRefusal(res, () => currentQueueGrant(true));
      const resolveQueueScope = (codexOnly: boolean) =>
        sessionReads.withCurrentReadGrant(currentQueueGrant, async () =>
          lan
            ? { agent: "codex", workspace_id: await queueScope(svc, sessionId, hash, codexOnly) }
            : sessionScope(svc, sessionId, hash, codexOnly),
        );
      const scope = await resolveQueueScope(legacyCodex);
      const workspaceId = scope.workspace_id;
      const delivery = observeReadDelivery(svc, {
        sessionId,
        workspaceId,
        role: lan ? "owner-wait" : "queue",
      });
      res.once("close", () => delivery?.close());
      try {
        const verifyQueueWorkspace = async (codexOnly = legacyCodex) => {
          const latest = await resolveQueueScope(codexOnly);
          currentQueueGrant();
          if (latest.workspace_id !== workspaceId || latest.agent !== scope.agent)
            throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
        };
        const read = lan
          ? ownerWaitQueue(svc, sessionId, workspaceId, delivery).then((entries) => ({
              data: entries.filter((item) => item.ownerWaitDeviceId === device.id),
            }))
          : readFromSession(
              svc,
              {
                operation: "queue-list",
                sessionId,
                ...(svc.options.verifiedAntigravityManaged === true &&
                  sessionProviderDeclaration(scope.agent)?.connection?.kind === "acp" && {
                    deviceId: device.id,
                  }),
              },
              delivery,
              undefined,
              sessionRequiresReadDelivery(scope.agent),
            );
        const result = (await read.catch(async (error: unknown) => {
          currentQueueGrant();
          const reason =
            error instanceof HttpError
              ? (error.responseBody().reason ?? error.code)
              : runtimeReadDetail(error);
          const homeChanged =
            reason === REMOTE_ERROR_CODES.codexHomeChanged ||
            reason === REMOTE_ERROR_CODES.codexHomeUnavailable;
          if (homeChanged || reason === REMOTE_ERROR_CODES.sessionReleased) {
            await verifyQueueWorkspace(true);
            currentQueueGrant();
            if (!(error instanceof HttpError)) {
              if (homeChanged)
                throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleState, reason);
              throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionReleased);
            }
          }
          throw error;
        })) as { data?: QueueEntry[]; reason?: string; unconfirmedItemIds?: string[] };
        await verifyQueueWorkspace();
        const current = currentQueueGrant();
        if ("reason" in result && result.reason === "queue-too-large")
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.queueTooLarge);
        const protectedRead =
          !!svc.options.readDelivery && sessionRequiresReadDelivery(scope.agent);
        if (protectedRead) delivery?.assertProtected();
        delivery?.stage(res, () => {
          currentQueueGrant(true);
        });
        const entries = result.data ?? [];
        const paused = snapshotField(result, "paused") === true;
        const requiresResume = snapshotField(result, "requiresResume") === true;
        const pauseReason = lan ? undefined : publicQueuePauseReason(result);

        return await deliverSessionJson(
          svc,
          res,
          200,
          {
            sessionId,
            ...(pauseReason && { reason: pauseReason }),
            ...(!legacyCodex
              ? {
                  paused,
                  requiresResume,
                  ...("unconfirmedItemIds" in result
                    ? { unconfirmedItemIds: result.unconfirmedItemIds }
                    : {}),
                }
              : !lan
                ? {
                    ...(paused && { paused }),
                    ...(requiresResume && { requiresResume }),
                  }
                : {}),
            data: entries.map((item) => ({
              id: item.id,
              ...(item.status &&
              ["pending", "claimed", "dispatched", "unknown"].includes(item.status)
                ? { status: item.status }
                : {}),
              ...(!legacyCodex && item.archived === true && { archived: true }),
              ...(isOwnerWaitQueueEntry(item, workspaceId)
                ? {
                    reason: item.reason,
                    actions: {
                      update: { available: false, reason: item.reason },
                      delete: { available: canDeleteOwnerWait(item, current.id) },
                      ...(!lan
                        ? { reorder: { available: false }, steer: { available: false } }
                        : {}),
                    },
                  }
                : !legacyCodex && item.actions
                  ? {
                      actions: {
                        ...item.actions,
                        ...(item.actions.steer
                          ? {
                              steer: {
                                available:
                                  item.actions.steer.available &&
                                  current.send === true &&
                                  (item.queueSteerDeviceId === undefined ||
                                    item.queueSteerDeviceId === current.id),
                              },
                            }
                          : {}),
                      },
                    }
                  : {}),
              hasAttachments: queueEntryHasAttachments(item),
              text: queueEntryText(item),
            })),
          },
          { protected: protectedRead },
        );
      } finally {
        if (!hasStagedRead(res)) delivery?.close();
      }
    };
  if (path.startsWith(REMOTE_ROUTE_PREFIXES.requests))
    return async () => {
      const device = svc.grant(hash);
      const requestId = svc.field(path.slice(REMOTE_ROUTE_PREFIXES.requests.length), 128);
      if (!/^[a-f0-9-]{36}$/i.test(requestId))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
      if (!svc.options.receiptRequest)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.receiptUnavailable);
      const result = (await svc.runtime(
        { operation: "receipt" },
        svc.options.receiptRequest({ requestId, deviceId: device.id }),
      )) as OutcomeReceipt & { recovery?: unknown };
      svc.grant(hash);
      if (result.recovery !== undefined) {
        if (
          result.found !== true ||
          result.requestId !== requestId ||
          result.status !== REMOTE_CONTROL_OUTCOMES.notDispatched ||
          result.recovery !== "legacy-prepared" ||
          result.completionObserved !== false
        )
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.receiptUnavailable);
        const observed = svc.receiptObservation.get(requestId);
        if (observed?.deviceId === device.id && !svc.active.has(observed.sessionId))
          settleOutcome(svc, observed.sessionId, requestId);
        // Old prepared claims may lack ownership and operation metadata. Expose
        // only the durable non-dispatch proof, never runtime metadata or an ack.
        return svc.json(res, 200, {
          found: true,
          requestId,
          status: REMOTE_CONTROL_OUTCOMES.notDispatched,
          recovery: "legacy-prepared",
          completionObserved: false,
        });
      }
      if (result.found) {
        if (result.operation?.startsWith("goal-")) svc.fullAccess(hash);
        const ownWaitDelete =
          lan &&
          result.operation === "queue-delete" &&
          isCodexMode(result.executionMode) &&
          snapshotField(result.ack, "ownerWaitOnly") === true;
        const permission = ownWaitDelete
          ? "send"
          : result.operation === "approve"
            ? "approve"
            : ["create", "adopt", "release", "reconcile"].includes(result.operation ?? "")
              ? "manage"
              : [
                    "steer",
                    "queue-add",
                    "queue-update",
                    "queue-delete",
                    "queue-steer",
                    "queue-reorder",
                    "queue-start",
                    "queue-pause",
                    "queue-resume",
                    "rename",
                    "archive",
                    "unarchive",
                    "delete",
                    "fork",
                    "settings",
                    "open-model-picker",
                    "goal-set",
                    "goal-pause",
                    "goal-resume",
                    "goal-clear",
                    "resume",
                  ].includes(result.operation ?? "")
                ? codexPermission(result.operation!)
                : "send";
        svc.grant(hash, permission);
        // Receipt recovery enforces the same workspace boundary as managed controls.
        if (
          result.workspaceId &&
          !(svc.options.mode === "lan" && isCodexMode(result.executionMode) && result.sessionId
            ? await lanCodexScopeAllowed(svc, result.sessionId, result.workspaceId)
            : await svc.workspaceAllowed(result.workspaceId, device))
        )
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
        const current = svc.grant(hash, permission);
        const observed = svc.receiptObservation.get(requestId);
        const finished =
          current.id === device.id && isFinishedReceipt(result, observed, requestId, current.id);
        if (finished && result.status === "accepted" && observed.deletedUploads) {
          await observed.deletedUploads.remove();
          svc.grant(hash, permission);
        }
        if (
          result.operation === "open-model-picker" &&
          result.status === "accepted" &&
          (result.requestId !== requestId ||
            !result.sessionId ||
            correlatedControlOutcome(
              snapshotField(result, "ack"),
              requestId,
              result.sessionId,
              snapshotField(result, "runtimeBootId"),
            ) !== "accepted")
        )
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.receiptUnavailable);
        if (finished && !svc.active.has(observed.sessionId)) {
          settleOutcome(svc, observed.sessionId, requestId);
        }
        if (
          result.operation === "create" &&
          result.status === "accepted" &&
          result.requestId === requestId &&
          ((result.executionMode === "devin-print" &&
            result.sessionId === `devin-create:${requestId}`) ||
            (result.executionMode === "antigravity-acp-managed" &&
              result.sessionId === `antigravity-create:${requestId}`))
        ) {
          // Devin and Antigravity claim the request before a native session exists.
          // Reconciliation uses the outer session ID, so expose the confirmed ID from the
          // stored acknowledgement.
          const ack = snapshotField(result, "ack");
          const sessionId = snapshotField(ack, "sessionId");
          if (
            snapshotField(ack, "requestId") === requestId &&
            snapshotField(ack, "accepted") === true &&
            snapshotField(ack, "completed") === true &&
            typeof sessionId === "string" &&
            /^[a-f0-9]{64}$/.test(sessionId)
          )
            return svc.json(res, 200, { ...result, sessionId });
        }
      }
      return svc.json(
        res,
        200,
        result.ack === undefined ? result : { ...result, ack: projectQueueActionAck(result.ack) },
      );
    };
  if (path === REMOTE_ROUTE.managedOptions)
    return async () => {
      const requestedWorkspace = url.searchParams.get("workspaceId");
      const workspaceId = requestedWorkspace === null ? undefined : svc.field(requestedWorkspace);
      const permission =
        workspaceId !== undefined || svc.grant(hash).manage === true ? "manage" : "settings";
      const caller = svc.grant(hash, permission);
      const bootId = svc.bootId;
      const agent = managedAgentOf(url.searchParams.get("agent") ?? "codex");
      if (!agent) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidAgent);
      if (workspaceId) {
        if (svc.options.acceptanceSessionId)
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionControlNotAllowed);
        if (!(await svc.workspaceAllowed(workspaceId, caller)))
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
        svc.grant(hash, permission);
        if (svc.bootId !== bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
      }
      const options = await sessionCreationOptions(svc, agent, workspaceId);
      const device = svc.grant(hash, permission);
      const workspaces = device.manage === true ? await svc.workspaceDetails() : [];
      const current = svc.grant(hash, permission);
      const allowed = workspaces.filter(
        (w) => svc.isFullAccess(current) || svc.config.allowedWorkspaceIds?.includes(w.id),
      );
      if (workspaceId) {
        if (svc.bootId !== bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
        if (!allowed.some((workspace) => workspace.id === workspaceId))
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
      }
      return svc.json(res, 200, {
        ...projectNewSessionOptions(svc, options, current, agent),
        workspaces: allowed.map(({ id, name }) => ({ id, name })),
      });
    };
  if (path === REMOTE_ROUTE.managedInspect)
    return () => readSessionCapabilities(svc, res, hash, url, false, "inspect");
  if (path === REMOTE_ROUTE.managedResumeCommand)
    return async () => {
      const sessionId = svc.field(url.searchParams.get("sessionId"));
      const scope = await resumeCommandScope(svc, sessionId, hash);
      const result = (await svc.runtime({ operation: "resume-command", sessionId })) as {
        available?: unknown;
        command?: unknown;
        shell?: unknown;
        runOn?: unknown;
      } | null;
      if ((await resumeCommandScope(svc, sessionId, hash)) !== scope)
        throw new HttpError(
          REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
          REMOTE_ERROR_CODES.accessChanged,
        );
      if (
        result?.available !== true ||
        typeof result.command !== "string" ||
        !result.command ||
        result.command.length > 32768 ||
        !["posix", "powershell"].includes(String(result.shell)) ||
        result.runOn !== "host"
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.codexContextUnavailable);
      return svc.json(res, 200, {
        available: true,
        command: result.command,
        shell: result.shell,
        runOn: "host",
      });
    };
  if (path === REMOTE_ROUTE.managedContext)
    return async () => {
      const id = svc.field(url.searchParams.get("sessionId"));
      const device = svc.grant(hash);
      const boot = svc.bootId;
      const readerScope = svc.readerScope();
      const checkAccess = () => {
        if (svc.grant(hash).id !== device.id)
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
        if (svc.bootId !== boot) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
        if (svc.readerScope() !== readerScope)
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
      };
      const session = await sessionScope(svc, id, hash, false);
      if (!["codex", "claude-code"].includes(session.agent))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
      checkAccess();
      const result = await svc.runtime({ operation: "context", sessionId: id });
      const current = await sessionScope(svc, id, hash, false);
      checkAccess();
      if (current.agent !== session.agent || current.workspace_id !== session.workspace_id)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
      return svc.json(res, 200, result);
    };
  if (
    path.startsWith(REMOTE_ROUTE_PREFIXES.files) ||
    path === REMOTE_ROUTE.artifacts ||
    path === REMOTE_ROUTE.artifactsResolve ||
    path === REMOTE_ROUTE.diff
  )
    return () => files(svc, res, hash, path, url);
  if (path === REMOTE_ROUTE.subagents || path === REMOTE_ROUTE.subagentEvents)
    return async () => {
      const parentId = svc.field(url.searchParams.get("sessionId"));
      const boot = svc.bootId;
      const device = svc.grant(hash);
      // Children are accessible only through a visible, authorized parent.
      // This does not make auxiliary records normal, controllable sessions.
      const parentScope = async () => {
        const catalog = (await svc.scopeCatalog()) as {
          sessions?: {
            id: string;
            agent: string;
            workspace_id: string;
            origin?: string;
            sidechain?: boolean;
          }[];
        };
        const parent = catalog.sessions?.find(
          (entry) =>
            entry.id === parentId &&
            managedAgentOf(entry.agent) &&
            !["auxiliary", "execution"].includes(entry.origin ?? "") &&
            entry.sidechain !== true,
        );
        if (!parent || !(await svc.workspaceAllowed(parent.workspace_id, svc.grant(hash))))
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
        return `${parent.agent}:${parent.workspace_id}`;
      };
      const scope = await parentScope();
      const params: Record<string, unknown> = {
        operation: path === REMOTE_ROUTE.subagents ? "subagents" : "subagent-events",
        sessionId: parentId,
      };
      if (path === REMOTE_ROUTE.subagentEvents) {
        const childId = svc.field(url.searchParams.get("subagentId"));
        if (!/^[a-f0-9]{64}$/.test(childId))
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidSubagentId);
        params.subagentId = childId;
        const limit = Number(url.searchParams.get("limit") || 50);
        if (!Number.isInteger(limit) || limit < 1 || limit > 50)
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidLimit);
        const cursor = url.searchParams.get("cursor");
        if (cursor && cursor.length > 1024)
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidCursor);
        params.limit = limit;
        params.cursor = cursor;
      }
      if (svc.grant(hash).id !== device.id)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
      let result: unknown;
      try {
        result = await svc.runtime(params);
      } catch (error) {
        // Only these read errors are public; never expose native paths or arbitrary
        // runtime exception messages. A missing child does not disable the catalog.
        const errors: Record<string, [number, RemoteErrorCode]> = {
          [REMOTE_ERROR_CODES.invalidRequestDetail]: [400, REMOTE_ERROR_CODES.invalidInput],
          TRANSCRIPT_CURSOR_INVALID: [400, REMOTE_ERROR_CODES.invalidCursor],
          TRANSCRIPT_CURSOR_STALE: [409, REMOTE_ERROR_CODES.staleCursor],
          [REMOTE_ERROR_CODES.subagentUnavailableDetail]: [
            404,
            REMOTE_ERROR_CODES.subagentUnavailable,
          ],
        };
        const mapped =
          error instanceof Error && Object.hasOwn(errors, error.message)
            ? errors[error.message]
            : undefined;
        if (mapped && (path === REMOTE_ROUTE.subagentEvents || mapped[0] !== 404))
          throw new HttpError(...mapped);
        throw error;
      }
      if (svc.grant(hash).id !== device.id)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
      if (scope !== (await parentScope()))
        throw new HttpError(
          REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
          REMOTE_ERROR_CODES.accessChanged,
        );
      // parentScope may await both catalog and workspace registration. Revocation
      // during either wait must still close this final response window.
      if (svc.grant(hash).id !== device.id)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
      if (boot !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
      return svc.json(
        res,
        200,
        claudeUpdateSummariesRequested(url.searchParams)
          ? result
          : withoutClaudeUpdateSummaries(result),
      );
    };
}
