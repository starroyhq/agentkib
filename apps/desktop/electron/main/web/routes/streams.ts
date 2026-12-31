import {
  CONVERSATION_PROTOCOL_VERSION,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ROUTE,
  SEND_WHILE_RUNNING_CHANGED,
  claudeUpdateSummariesRequested,
  withoutClaudeUpdateStreamSummary,
  withoutClaudeUpdateSummaries,
  type SessionPendingInteraction,
} from "@agentkib/runtime-protocol";
import * as readRequestErrors from "../read-request-errors";
import { hasPendingRows } from "../session-control-reasons";
import { HttpError } from "../http-error";
import { ScopedSessionReadError, type ScopedSessionReadResult } from "../session-read-exit";
import * as sessionReads from "../session-read-routes";
import { unavailableLive, projectMessageTextLimit } from "../conversation-transport";
import { RuntimeRequestError } from "../../runtime-host";
import {
  closeStreamResponse,
  makeRoomForStream,
  streamFailureReason,
  streamTerminationReason,
  writeStreamHeaders,
  type StreamTermination,
} from "../stream-termination";
import type { ConversationTaskSummary } from "@agentkib/web-client";
import { readUserTodos } from "./user-todos";
import { prepareWorkerDispatchLinks } from "../worker-dispatch-links";
import { createScopedSessionReadPlan } from "./session-reads";
import { projectTaskSummary } from "../task-summary";
import { catalogDeadline, type CatalogHttpProjection } from "../catalog-read";
import {
  acceptsGzip,
  CatalogChanges,
  catalogReadRequest,
  projectCatalogReadScope,
  catalogNeedsRegistration,
  projectCatalogForClient,
  scopeCatalogPatch,
  snapshotField,
} from "../catalog-stream";
import type { SessionStreamEvent } from "../../../generated/runtime-protocol";
import { projectUsageFields, projectPermissionField, projectLive } from "../session-projection";
import { codexScope, historyAccessScope, pendingInteractionDescriptions } from "../session-history";
import type { RouteContext } from "../service-types";
import type { WebAccessService } from "../service";

const TASK_CATALOG_MAX_BYTES = 32 * 1024 * 1024;

function verifyReadAccess(
  svc: WebAccessService,
  hash: string,
  boot: string,
  readerScope: string,
): void {
  svc.grant(hash);
  if (boot !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  if (readerScope !== svc.readerScope())
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
}

export async function taskSummary(
  svc: WebAccessService,
  hash: string,
  catalog?: Omit<CatalogHttpProjection, "shared">,
): Promise<() => ConversationTaskSummary | undefined> {
  const boot = svc.bootId;
  const readerScope = svc.readerScope();
  const device = svc.grant(hash);
  // A stream invalidation must observe a read started after that notification.
  const source = catalog ? catalog.result : await svc.runtime(catalogReadRequest("task-summary"));
  const access = await historyAccessScope(svc, hash, catalog?.workspaces);
  const userTodos = await readUserTodos(svc, access.workspaces, hash);
  if (userTodos && access.token !== (await historyAccessScope(svc, hash)).token)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
  const current = svc.grant(hash);
  if (boot !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  if (readerScope !== svc.readerScope() || current !== device)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
  return () =>
    projectTaskSummary(
      source,
      access.workspaces,
      svc.isFullAccess(current) || svc.options.mode === "lan",
      JSON.stringify([access.token, readerScope]),
      userTodos?.(),
    );
}

export async function handleStreams(
  svc: WebAccessService,
  { req, res, url, path, hash, trustedLocal, lan }: RouteContext,
) {
  const claudeUpdates = claudeUpdateSummariesRequested(url.searchParams);
  const sessionId =
    path === REMOTE_ROUTE.catalog ||
    (path === REMOTE_ROUTE.stream && !url.searchParams.has("sessionId"))
      ? undefined
      : svc.field(url.searchParams.get("sessionId"));
  const eventsRead = path === REMOTE_ROUTE.events;
  const localEvents = trustedLocal && eventsRead;
  const liveRead = path === REMOTE_ROUTE.live;
  const detailRead = liveRead || path === REMOTE_ROUTE.stream;
  const eventsLimit = Number(url.searchParams.get("limit") || 50);
  const eventsCursor = url.searchParams.get("cursor");
  const validLimit = Number.isInteger(eventsLimit) && eventsLimit >= 1 && eventsLimit <= 50;
  const readPlan =
    sessionId && (liveRead || (eventsRead && validLimit && (eventsCursor?.length ?? 0) <= 1024))
      ? createScopedSessionReadPlan(svc, hash)
      : undefined;
  const pendingRead = sessionId && readPlan?.(res, sessionId, true);
  const scopedRead = pendingRead && (await pendingRead);
  const scopedDenial = (error: unknown) => {
    if (
      error instanceof HttpError &&
      error.code === REMOTE_ERROR_CODES.workspaceNotAuthorized &&
      detailRead &&
      !svc.isFullAccess(svc.grant(hash))
    )
      return null;
    throw error;
  };
  const streamWorkspaceId =
    sessionId && !scopedRead && !localEvents && !lan
      ? await codexScope(svc, sessionId, hash, false).catch(scopedDenial)
      : undefined;
  if (liveRead && streamWorkspaceId === null)
    return svc.json(res, 200, unavailableLive(sessionId!));
  const recheckReadScope =
    sessionId && streamWorkspaceId
      ? async (verifyFull = false) => {
          if (!verifyFull && svc.isFullAccess(svc.grant(hash))) return;
          const workspaceId = await codexScope(svc, sessionId, hash, false);
          if (workspaceId !== streamWorkspaceId)
            throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
        }
      : undefined;
  if (path === REMOTE_ROUTE.stream) {
    if (
      url.searchParams.get("protocolVersion") !== String(CONVERSATION_PROTOCOL_VERSION) ||
      !svc.options.conversationHub
    )
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.incompatibleProtocol);
    if (streamWorkspaceId === null) {
      // Older mobile clients treat a detail handshake 403 as device revocation.
      writeStreamHeaders(res);
      return closeStreamResponse(res, "unavailable");
    }
    const watchTaskSummary = sessionId === undefined && url.searchParams.get("taskSummary") === "1";
    const patchVersion = url.searchParams.get("catalogPatch");
    const watchCatalogPatch =
      sessionId === undefined &&
      !watchTaskSummary &&
      (patchVersion === "1" || patchVersion === "2");
    const afterCursor =
      url.searchParams.get("afterCursor") ||
      String(req.headers["last-event-id"] ?? "") ||
      undefined;
    if (afterCursor && afterCursor.length > 1024)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidCursor);
    if (!makeRoomForStream(svc.streams, hash, sessionId)) {
      res.setHeader("Retry-After", "3");
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.streamLimit);
    }
    writeStreamHeaders(res);
    const hub = svc.options.conversationHub;
    let subscriptionId: string | undefined;
    let closed = false;
    let ready = false;
    let processing = false;
    let readyCursor: string | undefined;
    let controlChangedPending = false;
    let followUpChangedPending = false;
    const catalogChanges = new CatalogChanges();
    let taskSummaryVersion: string | undefined;
    let queuedBytes = 0;
    let cancelDrain: (() => void) | undefined;
    let controlContext: { executionMode?: unknown; workspaceId?: unknown } = {};
    const pendingContext: Record<string, unknown> = {};
    const pendingFields = [
      "approvals",
      "questions",
      "revision",
      "turnId",
      "runtimeBootId",
    ] as const;
    let hasPendingProjection = false;
    const controlMetadata = (live: unknown) => {
      if (!live || typeof live !== "object") return {};
      return {
        executionMode: "executionMode" in live ? live.executionMode : undefined,
        workspaceId: "workspaceId" in live ? live.workspaceId : undefined,
      };
    };
    const queue: SessionStreamEvent[] = [];
    const cleanup = () => {
      if (closed) return;
      closed = true;
      queue.length = 0;
      queuedBytes = 0;
      controlChangedPending = false;
      catalogChanges.clear();
      const blocked = cancelDrain !== undefined;
      cancelDrain?.();
      cancelDrain = undefined;
      if (blocked && !res.destroyed) res.destroy();
      clearInterval(heartbeat);
      clearTimeout(expiration);
      hub.off("catalog-invalidated", catalogChanged);
      hub.off("unavailable", unavailable);
      svc.controlEvents.off("changed", controlChanged);
      svc.controlEvents.off(SEND_WHILE_RUNNING_CHANGED, followUpChanged);
      svc.streams.delete(res);
      if (subscriptionId) void hub.unsubscribe(subscriptionId).catch(() => undefined);
    };
    const authorized = () => {
      const device = svc.grant(hash);
      if (
        streamWorkspaceId &&
        !svc.isFullAccess(device) &&
        !svc.config.allowedWorkspaceIds?.includes(streamWorkspaceId)
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
      return device;
    };
    const unavailable = (
      reason: StreamTermination = REMOTE_ERROR_CODES.streamUnavailable,
      force = false,
    ) => {
      if (closed) return;
      svc.requestTraces.streamTerminated(res, streamTerminationReason(reason));
      const blocked = force || cancelDrain !== undefined;
      cleanup();
      closeStreamResponse(res, reason, blocked);
    };
    const failed = (error: unknown) => {
      const hostError = error instanceof HttpError ? error : undefined;
      const code = hostError?.code;
      if (
        sessionId &&
        (code === REMOTE_ERROR_CODES.workspaceNotAuthorized ||
          code === REMOTE_ERROR_CODES.accessChanged)
      )
        return unavailable("unavailable");
      unavailable(streamFailureReason(error, hostError));
    };
    const stopBackpressure = () => unavailable(REMOTE_ERROR_CODES.streamBackpressure, true);
    svc.streams.set(res, { hash, sessionId, evict: unavailable });
    const write = async (frame: string | (() => string)) => {
      let notice: Promise<void> | undefined;
      while ((notice = svc.options.scopeReplica?.()?.pendingRegistrationNotice)) await notice;
      authorized();
      if (closed || res.destroyed || res.writableEnded) return;
      if (res.write(typeof frame === "string" ? frame : frame())) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(stopBackpressure, 30_000);
        const drained = () => {
          clearTimeout(timer);
          res.off("drain", drained);
          res.off("close", drained);
          if (cancelDrain === drained) cancelDrain = undefined;
          resolve();
        };
        cancelDrain = drained;
        res.once("drain", drained);
        res.once("close", drained);
      });
    };
    const writeCatalogEvent = async (
      type: "session-ready" | "catalog-invalidated",
      payload: { cursor?: string; catalogPatch?: unknown },
    ): Promise<boolean> => {
      let data = JSON.stringify(payload);
      if (watchTaskSummary) {
        const device = authorized();
        const boot = svc.bootId;
        const readerScope = svc.readerScope();
        const summaryAtWrite = await svc.taskSummary(hash);
        if (closed || res.destroyed || res.writableEnded) {
          cleanup();
          return false;
        }
        if (boot !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
        if (authorized() !== device || readerScope !== svc.readerScope())
          throw new HttpError(
            REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
            REMOTE_ERROR_CODES.accessChanged,
          );
        const summary = summaryAtWrite();
        if (summary && summary.version !== taskSummaryVersion) {
          taskSummaryVersion = summary.version;
          const snapshot = JSON.stringify({ ...payload, taskSummary: summary });
          // LAN's SSE parser caps JSON data at 4 MiB. The version lets the
          // subscriber recover larger snapshots from the catalog endpoint.
          data =
            Buffer.byteLength(snapshot) <= 4 * 1024 * 1024
              ? snapshot
              : JSON.stringify({ ...payload, taskSummaryVersion });
        }
      }
      await write(`event: ${type}\ndata: ${data}\n\n`);
      return true;
    };
    const project = async (event: SessionStreamEvent): Promise<SessionStreamEvent> => {
      let device = authorized();
      if (event.type === "snapshot") {
        controlContext = controlMetadata(event.payload.live);
        for (const key of pendingFields)
          pendingContext[key] = snapshotField(event.payload.live, key);
        const live = await projectLive(svc, sessionId, event.payload.live, device);
        if (device !== authorized())
          throw new HttpError(
            REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
            REMOTE_ERROR_CODES.accessChanged,
          );
        hasPendingProjection = snapshotField(live, "pendingInteractions") !== undefined;
        return {
          ...event,
          payload: {
            ...event.payload,
            live,
          },
        };
      }
      if (event.type !== "state") return event;
      // Keep only authorization metadata, never manufacture absent patch fields
      // or refresh chat state while projecting a native notification.
      const patch = projectPermissionField(
        projectUsageFields(svc, projectMessageTextLimit(event.payload, true), device),
      );
      const changedSource =
        (pendingContext.runtimeBootId !== undefined &&
          pendingContext.runtimeBootId !== event.runtimeBootId) ||
        ("executionMode" in patch && controlContext.executionMode !== patch.executionMode) ||
        ("workspaceId" in patch && controlContext.workspaceId !== patch.workspaceId);
      if (changedSource) {
        for (const key of pendingFields) delete pendingContext[key];
      }
      if ("executionMode" in patch) controlContext.executionMode = patch.executionMode;
      if ("workspaceId" in patch) controlContext.workspaceId = patch.workspaceId;
      const permitted =
        svc.controlsEnabledForProvider(sessionId, controlContext, device) &&
        svc.controlWorkspaceAllowed(sessionId, controlContext, device, streamWorkspaceId ?? null);
      let enabled = typeof permitted === "boolean" ? permitted : await permitted;
      device = authorized();
      enabled = enabled && svc.controlsEnabledForProvider(sessionId, controlContext, device);
      let pendingInteractions: SessionPendingInteraction[] | undefined;
      if (changedSource || pendingFields.some((key) => key in patch)) {
        for (const key of pendingFields) if (key in patch) pendingContext[key] = patch[key];
        pendingContext.runtimeBootId = event.runtimeBootId;
        const projectedDevice = device;
        if (
          hasPendingRows(pendingContext, "approvals") ||
          hasPendingRows(pendingContext, "questions")
        )
          pendingInteractions = await pendingInteractionDescriptions(
            svc,
            sessionId,
            { ...controlContext, ...pendingContext },
            device,
            enabled,
          );
        device = authorized();
        if (device !== projectedDevice)
          throw new HttpError(
            REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
            REMOTE_ERROR_CODES.accessChanged,
          );
        if (pendingInteractions?.length || hasPendingProjection)
          patch.pendingInteractions = pendingInteractions ?? [];
        hasPendingProjection = !!pendingInteractions?.length;
      }
      if (Array.isArray(patch.approvals))
        patch.approvals = patch.approvals.map((value) => {
          const approval = value as Record<string, unknown>;
          return {
            ...approval,
            supported:
              approval.supported === true &&
              enabled &&
              device.approve &&
              (!approval.requiresExtendedApproval || device.extendedApproval === true),
            decisionOptions: device.extendedApproval ? approval.decisionOptions : undefined,
            ...(!enabled && controlContext.executionMode !== "claude-follower"
              ? { availableDecisions: [] }
              : {}),
          };
        });
      if (!device.send || !enabled) {
        if ("sendEnabled" in patch) patch.sendEnabled = false;
        if ("stopEnabled" in patch) patch.stopEnabled = false;
        if (Array.isArray(patch.questions))
          patch.questions = patch.questions.map((question) => ({
            ...question,
            supported: false,
          }));
      }
      return { ...event, payload: patch };
    };
    const flush = async () => {
      if (processing || !ready || closed) return;
      processing = true;
      try {
        while (queue.length && !closed) {
          const event = queue.shift()!;
          queuedBytes -= Buffer.byteLength(JSON.stringify(event));
          const value = await project(
            claudeUpdates ? event : withoutClaudeUpdateStreamSummary(event),
          );
          const payloadAtWrite =
            sessionId &&
            !trustedLocal &&
            (value.type === "snapshot" || value.type === "item-upsert")
              ? await prepareWorkerDispatchLinks(svc, hash, value.payload)
              : () => value.payload;
          await write(
            () =>
              `id: ${value.cursor}\nevent: session-event\ndata: ${JSON.stringify({ ...value, payload: payloadAtWrite() })}\n\n`,
          );
          // Backpressure can append newer notifications while replay drains.
          // Readiness must name the last frame preceding the marker.
          if (readyCursor) readyCursor = value.cursor;
        }
        if (followUpChangedPending && !closed) {
          followUpChangedPending = false;
          const device = authorized();
          if (svc.isFullAccess(device) && device.settings && svc.controlsEnabled(undefined, device))
            await write(`event: ${SEND_WHILE_RUNNING_CHANGED}\ndata: {}\n\n`);
        }
        if (controlChangedPending && !closed) {
          controlChangedPending = false;
          // A global receipt wakeup must not disclose another session's id.
          await write(
            `event: control-changed\ndata: ${JSON.stringify(sessionId ? { sessionId } : {})}\n\n`,
          );
        }
        if ((watchTaskSummary || watchCatalogPatch) && readyCursor && !closed) {
          // Install the new connection's baseline before any invalidation that
          // arrived while subscribing. Changes during this read stay pending.
          if (await writeCatalogEvent("session-ready", { cursor: readyCursor }))
            readyCursor = undefined;
        }
        if (catalogChanges.pending && !closed) {
          const patch = catalogChanges.take();
          const scoped =
            patch &&
            scopeCatalogPatch(
              patch,
              (await historyAccessScope(svc, hash)).workspaces,
              trustedLocal,
              patchVersion === "2" ? 2 : 1,
              svc.options.projectAgentPlatform,
            );
          if (
            (!scoped || scoped.updates.length) &&
            !(await writeCatalogEvent(
              "catalog-invalidated",
              scoped ? { catalogPatch: scoped } : {},
            )) &&
            !closed
          )
            catalogChanges.add();
        }
        if (!watchTaskSummary && !watchCatalogPatch && readyCursor && !closed) {
          const cursor = readyCursor;
          readyCursor = undefined;
          await writeCatalogEvent("session-ready", { cursor });
        }
      } catch (error) {
        failed(error);
      } finally {
        processing = false;
        if (
          !closed &&
          (queue.length ||
            controlChangedPending ||
            followUpChangedPending ||
            catalogChanges.pending ||
            readyCursor)
        )
          void flush();
      }
    };
    const enqueue = (event: SessionStreamEvent) => {
      if (closed) return;
      queuedBytes += Buffer.byteLength(JSON.stringify(event));
      if (queue.length >= 512 || queuedBytes > 4 * 1024 * 1024) {
        unavailable(REMOTE_ERROR_CODES.streamBackpressure);
        return;
      }
      queue.push(event);
      void flush();
    };
    const controlChanged = (changedSessionId: string) => {
      if (closed || (sessionId && changedSessionId !== sessionId)) return;
      controlChangedPending = true;
      void flush();
    };
    const followUpChanged = () => {
      if (closed || !ready || sessionId) return;
      followUpChangedPending = true;
      void flush();
    };
    const catalogChanged = (event?: SessionStreamEvent) => {
      if (closed || sessionId) return;
      catalogChanges.add(
        watchCatalogPatch && event?.type === "invalidate" ? event.payload : undefined,
      );
      void flush();
    };
    const heartbeat = setInterval(() => {
      try {
        authorized();
        if (!closed && !processing && !res.write(": heartbeat\n\n")) stopBackpressure();
      } catch (error) {
        failed(error);
      }
    }, 15_000);
    let expiration: ReturnType<typeof setTimeout>;
    const checkExpiry = () => {
      const credential = svc.credentials.find((c) => c.hash === hash);
      const remaining = (credential?.expiresAt ?? Date.now()) - Date.now();
      if (remaining <= 0 || (credential && svc.credentialExpired(credential))) {
        svc.checkCredentialExpiry();
        svc.endStreams(hash);
        cleanup();
      } else expiration = setTimeout(checkExpiry, Math.min(remaining, 2_147_483_647));
    };
    checkExpiry();
    res.once("close", cleanup);
    res.once("finish", cleanup);
    hub.on("unavailable", unavailable);
    svc.controlEvents.on("changed", controlChanged);
    svc.controlEvents.on(SEND_WHILE_RUNNING_CHANGED, followUpChanged);

    try {
      const subscription = await hub.subscribe(
        sessionId ?? "",
        afterCursor,
        sessionId ? enqueue : catalogChanged,
      );
      subscriptionId = subscription.subscriptionId;
      if (closed) {
        void hub.unsubscribe(subscriptionId).catch(() => undefined);
        return;
      }
      if (sessionId && subscription.events[0]?.type !== "snapshot") {
        // A replay (including an empty one) may omit provider/workspace fields.
        // Resolve them once for this connection without replacing its replay or
        // exposing a newer live state under an older transport cursor.
        controlContext = controlMetadata(
          await svc.runtime({ operation: "live", sessionId, experimentalEnabled: true }),
        );
        if (closed) return;
      }
      if (recheckReadScope) await recheckReadScope();
      if (closed) return;
      authorized();
      const pending = queue.splice(0);
      queuedBytes = 0;
      if (sessionId) for (const event of [...subscription.events, ...pending]) enqueue(event);
      readyCursor = subscription.cursor;
      ready = true;
      svc.requestTraces.get(res)?.finish({ stage: "host-response", outcome: "accepted" });
      if (!sessionId) res.write(": connected\n\n");
      void flush();
    } catch (error) {
      failed(error);
    }
    return;
  }
  let params: Record<string, unknown>;
  if (path === REMOTE_ROUTE.catalog) params = { operation: "catalog" };
  else if (path === REMOTE_ROUTE.events) {
    if (!validLimit) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidLimit);
    if (eventsCursor && eventsCursor.length > 1024)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidCursor);
    params = { operation: "events", sessionId, cursor: eventsCursor, limit: eventsLimit };
  } else if (liveRead)
    params = {
      operation: "live",
      sessionId,
      experimentalEnabled: svc.controlsEnabled(sessionId, svc.grant(hash)),
      terminalDisplay: true,
    };
  else throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.notFound);
  const boot = svc.bootId;
  const readerScope = svc.readerScope();
  let result: unknown;
  let proof: ScopedSessionReadResult | undefined;
  const readCatalog =
    path === REMOTE_ROUTE.catalog
      ? catalogDeadline(() => verifyReadAccess(svc, hash, boot, readerScope))
      : undefined;
  const wantsTaskSummary = !!readCatalog && url.searchParams.get("taskSummary") === "1";
  const registry = readCatalog && !trustedLocal ? svc.options.catalogRegistry?.() : undefined;
  let catalogProjection: CatalogHttpProjection | undefined;
  let historyFailure: { error: unknown } | undefined;
  const mapReadFailure = (error: unknown) =>
    sessionReads.mapTimelineScopeFailure(
      error,
      liveRead,
      lan,
      !lan && !svc.isFullAccess(svc.grant(hash)),
    );
  try {
    if (scopedRead) {
      const request = localEvents ? { ...params, operation: "desktop-events" } : params;
      proof = await scopedRead.execute((claim) => svc.runtime(request, undefined, claim));
      result = proof.result;
      if (localEvents) {
        if (snapshotField(result, "handled") === true) result = snapshotField(result, "page");
        else {
          proof.assertCurrent();
          const workspaceId = proof.binding.workspaceId;
          proof = await scopedRead.execute((claim) =>
            svc.runtime(params, undefined, {
              ...claim,
              expect: { workspaceId },
            }),
          );
          if (proof.binding.workspaceId !== workspaceId)
            throw new ScopedSessionReadError("scope-changed");
          result = proof.result;
        }
      }
      const returnedWorkspace = liveRead && snapshotField(result, "workspaceId");
      const returnedSession = liveRead && snapshotField(result, "sessionId");
      if (
        (returnedWorkspace && returnedWorkspace !== proof.binding.workspaceId) ||
        (returnedSession && returnedSession !== sessionId)
      )
        throw new ScopedSessionReadError("scope-changed");
    } else if (localEvents) {
      svc.grant(hash);
      // The same runtime that owns workspace registration verifies the selected
      // indexed record before and after reading it.
      const direct = (await svc.runtime({ ...params, operation: "desktop-events" })) as
        | { handled: true; page: unknown }
        | { handled: false };
      svc.requestTraces.get(res)?.markDispatched();
      svc.grant(hash);
      if (boot !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
      if (readerScope !== svc.readerScope())
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
      if (direct?.handled === true) result = direct.page;
      else {
        await codexScope(svc, sessionId!, hash, false);
        result = await svc.runtime(params);
      }
    } else if (readCatalog) {
      catalogProjection = await svc.catalogHttpReads.read(
        hash,
        !wantsTaskSummary,
        trustedLocal,
        registry,
        readCatalog,
        hash === "desktop-local" ? "ui-refresh" : "remote",
      );
      result = catalogProjection.result;
    } else result = await svc.runtime(params);
  } catch (failure) {
    const error = scopedRead ? mapReadFailure(failure) : failure;
    if (scopedRead && liveRead && scopedDenial(error) === null)
      return svc.json(res, 200, unavailableLive(sessionId!));
    if (!readCatalog && !eventsRead) throw error;
    if (error instanceof RuntimeRequestError) svc.requestTraces.get(res)?.markDispatched();
    if (!readCatalog) verifyReadAccess(svc, hash, boot, readerScope);
    if (eventsRead) historyFailure = { error };
    else if (readRequestErrors.runtimeReadDetail(error) === REMOTE_ERROR_CODES.catalogStaleDetail)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.catalogStale);
    else throw error;
  }
  if (!historyFailure) svc.requestTraces.get(res)?.markDispatched();
  const device = svc.grant(hash);
  const remoteCatalog = path === REMOTE_ROUTE.catalog && !trustedLocal;
  // Resolve alias conflicts before hiding other workspaces or auxiliary rows.
  if (readCatalog && !wantsTaskSummary)
    result = projectCatalogForClient(result, remoteCatalog, svc.options.projectAgentPlatform);
  if (
    readCatalog &&
    !wantsTaskSummary &&
    (!trustedLocal || catalogNeedsRegistration(result, lan, catalogProjection?.shared))
  ) {
    const { workspaces, registrations } = await readCatalog(() =>
      historyAccessScope(svc, hash, catalogProjection?.workspaces),
    );
    result = projectCatalogReadScope(
      result,
      workspaces,
      !lan,
      trustedLocal ? undefined : registrations,
      catalogProjection?.leadSummaries,
    );
  }
  if (liveRead) {
    const projection = projectLive(svc, sessionId, result, device, proof?.binding.workspaceId);
    if (proof) {
      try {
        result = await projection.finally(proof.assertCurrent);
      } catch (error) {
        if (scopedDenial(mapReadFailure(error)) === null)
          return svc.json(res, 200, unavailableLive(sessionId!));
      }
    } else {
      result = await projection;
    }
    if (device !== svc.grant(hash) || readerScope !== svc.readerScope())
      throw new HttpError(
        REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
        REMOTE_ERROR_CODES.accessChanged,
      );
  }
  const taskSummary =
    readCatalog && wantsTaskSummary
      ? await readCatalog(() => svc.taskSummary(hash, catalogProjection ?? { result }))
      : undefined;
  if (eventsRead && !claudeUpdates) result = withoutClaudeUpdateSummaries(result);
  const dispatchLinksAtWrite =
    eventsRead && !localEvents && !historyFailure
      ? await prepareWorkerDispatchLinks(svc, hash, result, readPlan)
      : undefined;
  if (recheckReadScope && (await recheckReadScope(!!historyFailure).catch(scopedDenial)) === null)
    return svc.json(res, 200, unavailableLive(sessionId!));
  const current = svc.grant(hash);
  if (
    streamWorkspaceId &&
    !svc.isFullAccess(current) &&
    !svc.config.allowedWorkspaceIds?.includes(streamWorkspaceId)
  ) {
    if (liveRead) return svc.json(res, 200, unavailableLive(sessionId!));
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  }
  if (boot !== svc.bootId) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  if ((path === REMOTE_ROUTE.catalog || eventsRead) && readerScope !== svc.readerScope())
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
  if (historyFailure) {
    const { error } = historyFailure;
    if (error instanceof HttpError) throw error;
    const failure = readRequestErrors.sessionEventsFailure(error, !!params.cursor);
    throw new HttpError(
      failure.status,
      failure.code,
      undefined,
      failure.reason,
      failure.category,
      failure.retry,
    );
  }
  try {
    proof?.assertCurrent();
  } catch (error) {
    if (liveRead && scopedDenial(mapReadFailure(error)) === null)
      return svc.json(res, 200, unavailableLive(sessionId!));
    throw mapReadFailure(error);
  }
  const gzip = remoteCatalog && acceptsGzip(req.headers["accept-encoding"]);
  // Large task snapshots remain readable independently of the legacy directory size.
  if (wantsTaskSummary) {
    const options = { compress: gzip, maxBytes: TASK_CATALOG_MAX_BYTES };
    return svc.json(res, 200, { taskSummary: taskSummary?.() }, options);
  }
  return svc.json(res, 200, dispatchLinksAtWrite ? dispatchLinksAtWrite() : result, {
    compress: gzip,
  });
}
