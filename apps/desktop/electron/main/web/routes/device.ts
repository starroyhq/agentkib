import { randomInt } from "node:crypto";
import {
  approvalRequiresFullCard,
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ROUTE,
  type ConversationReadStateUpdate,
} from "@agentkib/runtime-protocol";
import { hasPushContext, requestedPushSubscription, type Credential } from "../access-state";
import { isReadStateUpdateBody } from "../read-state-request";
import { HttpError, WebAdmissionBusyError } from "../http-error";
import { AttachmentError } from "../attachments";
import { settleClaudeAttachments } from "../claude-attachment-receipts";
import { tryPairingCode } from "../pairing-code";
import * as sessionReads from "../session-read-routes";
import { confirmedReadResultId, type ConversationResponse } from "../conversation-transport";
import { RuntimeRequestError } from "../../runtime-host";
import { catalogReadRequest, snapshotField } from "../catalog-stream";
import type { PushSendInput, PushSendResult } from "../relay/manager";
import {
  LEAD_REPORT_TIMEOUT_MS,
  leadReportSummary,
  type LeadReportNoticeWait,
} from "../../push/lead-report-wait";
import type { PushAlertContext, PushAlertKind, PushTarget } from "../../push/notifier";
import { projectNotificationActivity, type NotificationActivitySession } from "../../push/activity";
import {
  token,
  MAX_AGE,
  CODE_ACCESS_PERMISSIONS,
  type RouteContext,
  type PostRouteContext,
  type DevicePostRouteContext,
  type RouteHandler,
} from "../service-types";
import {
  bindAccount,
  accountLoginRequired,
  officialRelayConfigured,
  cloudLoginContext,
  requireCloudLoginContext,
  validCloudBinding,
  changeAuthorization,
} from "../accounts-admin";
import {
  codexScope,
  sessionScope,
  historyAccessScope,
  checkPairedHostScope,
  pendingInteractionDescriptions,
  sessionReadAccess,
} from "../session-history";
import type { WebAccessService } from "../service";

export function pushTargets(svc: WebAccessService): PushTarget[] {
  const context = cloudLoginContext(svc);
  return context && accountLoginRequired(svc) ? subscribedPushTargets(svc, context.accountId) : [];
}

export function pushRecoveringTargets(svc: WebAccessService): PushTarget[] {
  if (!officialRelayConfigured(svc) || cloudLoginContext(svc)) return [];
  return subscribedPushTargets(svc);
}

function subscribedPushTargets(svc: WebAccessService, accountId?: string): PushTarget[] {
  if (svc.disposed || !svc.server) return [];
  const now = Date.now();
  const targets = new Map<string, PushTarget>();
  for (const credential of svc.credentials) {
    const { account, push } = credential;
    if (
      !push ||
      !account?.id ||
      svc.credentialExpired(credential, now) ||
      typeof account.expiresAt !== "number" ||
      account.expiresAt <= now ||
      (accountId !== undefined && account.accountId !== accountId)
    )
      continue;
    const session = account.sessionId;
    const earlier = targets.get(session);
    if (!earlier || earlier.updatedAt < push.updatedAt)
      targets.set(session, {
        session,
        publicKey: push.publicKey,
        ref: push.ref,
        alerts: push.alerts,
        liveActivity: push.liveActivity,
        ...(push.approvalActions === 1 ? { approvalActions: 1 } : {}),
        ...(push.activityDetails === 1 ? { activityDetails: 1 } : {}),
        ...(push.activityEnvelopeVersion === 2 ? { activityEnvelopeVersion: 2 } : {}),
        updatedAt: push.updatedAt,
      });
  }
  return [...targets.values()];
}

export function pushDeviceId(svc: WebAccessService): string | undefined {
  return svc.options.mode === "lan" ? undefined : cloudLoginContext(svc)?.deviceId;
}

export function pushSend(svc: WebAccessService, input: PushSendInput): Promise<PushSendResult> {
  if (
    svc.options.mode === "lan" ||
    !svc.relay ||
    (officialRelayConfigured(svc) && !cloudLoginContext(svc))
  )
    return Promise.resolve({ delivered: false, error: REMOTE_ERROR_CODES.relayUnavailable });
  return svc.relay.pushSend(input);
}

function notificationTarget(svc: WebAccessService, target: PushTarget): Credential | undefined {
  const matches = (row: { session: string; publicKey: string; updatedAt: number }) =>
    row.session === target.session &&
    row.publicKey === target.publicKey &&
    row.updatedAt === target.updatedAt;
  if (!svc.pushTargets().some(matches)) return;
  return svc.credentials.find(
    (entry) =>
      entry.account?.sessionId === target.session &&
      entry.push?.publicKey === target.publicKey &&
      entry.push.updatedAt === target.updatedAt &&
      !svc.credentialExpired(entry) &&
      pushReady(svc, entry),
  );
}

export function pushActionSubscription(svc: WebAccessService, hash: string) {
  const credential = svc.credentials.find((entry) => entry.hash === hash);
  const push = credential?.push;
  if (!credential?.account || !push?.alerts || push.approvalActions !== 1) return;
  const target = { ...push, session: credential.account.sessionId };
  if (notificationTarget(svc, target) !== credential) return;
  return push;
}

export async function notificationAlertContext(
  svc: WebAccessService,
  target: PushTarget,
  session: NotificationActivitySession,
  kind: PushAlertKind,
  forActivity = false,
): Promise<PushAlertContext | undefined> {
  const credential = notificationTarget(svc, target);
  if (!credential?.push || !hasPushContext(credential.push, forActivity) || !session.workspace_id)
    return;
  const workspaceId = session.workspace_id;
  const { hash, device } = credential;
  const boot = svc.bootId;
  const readerScope = svc.readerScope();
  const scopeGeneration = svc.options.conversationHub?.scopeGeneration;
  if (!(await svc.workspaceAllowed(workspaceId, svc.grant(hash)))) return;
  const isCurrent = () =>
    svc.bootId === boot &&
    svc.readerScope() === readerScope &&
    svc.options.conversationHub?.scopeGeneration === scopeGeneration &&
    notificationTarget(svc, target) === credential &&
    svc.grant(hash) === device &&
    (svc.isFullAccess(device) || svc.config.allowedWorkspaceIds?.includes(workspaceId) === true);
  if (!isCurrent()) return;
  const context = { isCurrent };
  if (kind === "lead-unreachable") {
    const wait = (await svc
      .runtime({
        operation: "notification-lead-report-wait",
        sessionId: session.indexedSessionId ?? session.id,
        ...(svc.isFullAccess(device) ? {} : { workspaceIds: svc.config.allowedWorkspaceIds ?? [] }),
      })
      .catch(() => undefined)) as LeadReportNoticeWait | undefined;
    if (!isCurrent() || !wait?.count || Date.now() < wait.since + LEAD_REPORT_TIMEOUT_MS) return;
    return { ...context, summary: leadReportSummary(wait) };
  }
  if (
    (!forActivity && credential.push.approvalActions !== 1) ||
    (kind !== "approval" && kind !== "question") ||
    (session.agent === "claude-code" && session.continuation?.executionLocation === "terminal")
  )
    return context;
  const live = await svc
    .runtime({
      operation: "live",
      sessionId: session.id,
      experimentalEnabled: svc.controlsEnabled(session.id, device),
    })
    .catch(() => undefined);
  if (!isCurrent()) return;
  if (
    snapshotField(live, "sessionId") !== session.id ||
    snapshotField(live, "workspaceId") !== workspaceId
  )
    return context;
  const enabled = await svc.controlsEnabledForSnapshot(session.id, live, device);
  const matching = (
    await pendingInteractionDescriptions(svc, session.id, live, device, enabled)
  )?.filter((interaction) => interaction.kind === kind);
  if (!(await svc.workspaceAllowed(workspaceId, svc.grant(hash))) || !isCurrent()) return;
  if (matching?.length !== 1) return context;
  const [interaction] = matching;
  if (!interaction) return context;
  const approvals = snapshotField(live, "approvals");
  const { binding } = interaction;
  if (
    kind === "approval" &&
    Array.isArray(approvals) &&
    approvals.some(
      (approval) =>
        approval?.requestId === binding.requestId &&
        approval.turnId === binding.turnId &&
        approvalRequiresFullCard(approval),
    )
  )
    interaction.decisions = [];
  if (forActivity) return { ...context, interaction };
  return {
    ...svc.pushApprovalActions.project(interaction, device.id, boot, undefined, target.updatedAt),
    ...context,
  };
}

export async function notificationActivityForTarget(
  svc: WebAccessService,
  target: PushTarget,
  sessions: readonly NotificationActivitySession[],
  observedStart?: (id: string) => number | undefined,
) {
  const credential = notificationTarget(svc, target);
  if (!credential?.push?.liveActivity) return;
  const scope = svc.readerScope();
  const generation = svc.options.conversationHub?.scopeGeneration;
  const isCurrent = () =>
    svc.readerScope() === scope &&
    svc.options.conversationHub?.scopeGeneration === generation &&
    notificationTarget(svc, target) === credential;
  const result = await notificationActivity(svc, credential.hash, sessions, observedStart);
  if (isCurrent()) return { ...result, isCurrent };
}

export async function terminalInteractionPushSummary(
  svc: WebAccessService,
  target: PushTarget,
  sessionId: string,
  kind: "approval" | "question",
  forActivity = false,
): Promise<string | undefined> {
  const credential = notificationTarget(svc, target);
  if (!credential || !hasPushContext(credential.push, forActivity)) return;
  const device = svc.grant(credential.hash);
  const scope = svc.readerScope();
  const session = await sessionScope(svc, sessionId, credential.hash, false);
  if (session.agent !== "claude-code") return;
  const live = await svc.runtime({ operation: "live", sessionId });
  if (!(await svc.workspaceAllowed(session.workspace_id, device))) return;
  if (
    svc.grant(credential.hash) !== device ||
    svc.readerScope() !== scope ||
    notificationTarget(svc, target) !== credential ||
    credential.push?.updatedAt !== target.updatedAt ||
    snapshotField(live, "sessionId") !== sessionId ||
    snapshotField(live, "workspaceId") !== session.workspace_id ||
    snapshotField(live, "executionMode") !== "claude-follower"
  )
    return;
  if (kind === "question" && snapshotField(live, "status") === "waiting-input") {
    const summary = snapshotField(live, "terminalQuestionSummary");
    return typeof summary === "string" ? summary : undefined;
  }
  if (kind !== "approval" || snapshotField(live, "status") !== "awaiting-approval") return;
  const approvals = snapshotField(live, "approvals");
  if (!Array.isArray(approvals) || approvals.length !== 1) return;
  const [approval] = approvals;
  const description = snapshotField(snapshotField(approval, "input"), "description");
  const tool = snapshotField(approval, "toolName");
  return typeof description === "string" && description.trim()
    ? description
    : typeof tool === "string"
      ? tool
      : undefined;
}

export function onPushChanged(
  svc: WebAccessService,
  listener: (resubscribed?: PushTarget) => void,
): () => void {
  svc.pushEvents.on("changed", listener);
  return () => svc.pushEvents.off("changed", listener);
}

/** Only a phone bound to this computer's account login over the relay can be notified. */
export function pushReady(svc: WebAccessService, credential: Credential) {
  return (
    svc.options.mode !== "lan" &&
    accountLoginRequired(svc) &&
    !!cloudLoginContext(svc) &&
    validCloudBinding(svc, credential.account)
  );
}

/**
 * A phone asks for notifications: alerts encrypted to its key, and a Live Activity while
 * sessions work. They go through the relay to the phone's account login only, and end with
 * the pairing. An identical subscription allows this phone to try again without changing its epoch.
 */
async function subscribePush(svc: WebAccessService, hash: string, body: Record<string, unknown>) {
  const push = requestedPushSubscription(body);
  if (!push) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidPushSubscription);
  svc.grant(hash);
  svc.rate(`push:${hash}`, 12);
  const work = svc.adminQueue.then(async () => {
    const credential = svc.credentials.find((row) => row.hash === hash);
    if (!credential || svc.browsers.get(hash)?.ended)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    if (!pushReady(svc, credential))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.pushUnavailable);
    const earlier = credential.push;
    if (
      earlier?.publicKey === push.publicKey &&
      earlier.ref === push.ref &&
      earlier.alerts === push.alerts &&
      earlier.liveActivity === push.liveActivity &&
      earlier.approvalActions === push.approvalActions &&
      earlier.activityDetails === push.activityDetails &&
      earlier.activityEnvelopeVersion === push.activityEnvelopeVersion
    )
      return { ...earlier, session: credential.account!.sessionId };
    // An unsubscribe followed by a same-clock resubscribe must not restore old action tokens.
    svc.pushSubscriptionAt = Math.max(
      svc.pushSubscriptionAt + 1,
      push.updatedAt,
      (earlier?.updatedAt ?? 0) + 1,
    );
    const nextPush = { ...push, updatedAt: svc.pushSubscriptionAt };
    const next = svc.credentials.map((row) =>
      row === credential ? { ...row, push: nextPush } : row,
    );
    await changeAuthorization(svc, { credentials: next, persist: "before" });
  });
  svc.adminQueue = work.catch(() => undefined);
  svc.pushEvents.emit("changed", await work);
  return { subscribed: true };
}

async function unsubscribePush(svc: WebAccessService, hash: string, body: Record<string, unknown>) {
  if (Object.keys(body).length)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidPushSubscription);
  svc.grant(hash);
  svc.rate(`push:${hash}`, 12);
  const work = svc.adminQueue.then(async () => {
    const credential = svc.credentials.find((row) => row.hash === hash);
    if (!credential?.push) return false;
    svc.pushSubscriptionAt = Math.max(svc.pushSubscriptionAt, credential.push.updatedAt);
    const next = svc.credentials.map((row) =>
      row === credential ? { ...row, push: undefined } : row,
    );
    await changeAuthorization(svc, { credentials: next, persist: "before" });
    return true;
  });
  svc.adminQueue = work.catch(() => undefined);
  if (await work) svc.pushEvents.emit("changed");
  return { subscribed: false };
}

async function notificationActivity(
  svc: WebAccessService,
  hash: string,
  sessions?: readonly NotificationActivitySession[],
  observedStart?: (id: string) => number | undefined,
) {
  checkPairedHostScope(svc, hash);
  const device = svc.grant(hash);
  const readerScope = svc.readerScope();
  const boot = svc.bootId;
  const catalog = sessions ? undefined : await svc.runtime(catalogReadRequest("task-summary"));
  const catalogRows = snapshotField(catalog, "sessions") as
    | NotificationActivitySession[]
    | undefined;
  const access = await historyAccessScope(svc, hash);
  if (boot !== svc.bootId || readerScope !== svc.readerScope() || svc.grant(hash) !== device)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
      REMOTE_ERROR_CODES.accessChanged,
    );
  if (snapshotField(catalog, "orchestrationUnavailable") === true)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.orchestrationUnavailable);
  return projectNotificationActivity(sessions ?? catalogRows ?? [], {
    workspaceIds: access.workspaces,
    observedStart,
    versionScope: JSON.stringify([access.token, readerScope]),
  });
}

async function notificationPolicy(
  svc: WebAccessService,
  hash: string,
  patch?: Record<string, unknown>,
) {
  const store = svc.options.notificationPolicy;
  if (!store)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.capabilityUnavailable.http.overrides.handlerUnavailable,
      REMOTE_ERROR_CODES.capabilityUnavailable,
    );
  checkPairedHostScope(svc, hash);
  if (patch === undefined) return { policy: store.read() };
  const device = svc.fullAccess(hash, "settings");
  const boot = svc.bootId;
  const policy = await store
    .update(patch, () => {
      if (svc.fullAccess(hash, "settings") !== device || svc.bootId !== boot)
        throw new HttpError(
          REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
          REMOTE_ERROR_CODES.accessChanged,
        );
    })
    .catch((error: unknown) => {
      if (error instanceof HttpError) throw error;
      if (error instanceof Error && error.message === REMOTE_ERROR_CODES.invalidNotificationPolicy)
        throw new HttpError(400, REMOTE_ERROR_CODES.invalidNotificationPolicy);
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.notificationPolicyUnavailable);
    });
  svc.pushEvents.emit("changed");
  return { policy };
}

async function conversationReadState(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  sessionId: string,
  update?: Omit<ConversationReadStateUpdate, "operation" | "sessionId" | "readerScope">,
) {
  const pending = !update && svc.scopedSessionRead(res, hash, sessionId);
  const scoped = pending && (await pending);
  const operation = update ? "read-state-update" : "read-state";
  const request = { operation, sessionId, readerScope: svc.readerScope(), ...update };
  if (scoped) {
    try {
      const reply = await scoped.execute((claim) => svc.runtime(request, undefined, claim));
      reply.assertCurrent();
      return svc.json(res, 200, reply.result);
    } catch (error) {
      sessionReads.mapReadStateFailure(
        sessionReads.mapScopeFailure(
          error,
          HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized),
        ),
      );
    }
  }
  const { result, assertCurrent } = await sessionReads.legacyReadState(
    sessionReadAccess(svc, hash, sessionId),
    request,
    !!update,
  );
  const resultId = update && confirmedReadResultId(result);
  if (resultId !== undefined) svc.options.onNotificationRead?.(sessionId, resultId);
  assertCurrent();
  return svc.json(res, 200, result);
}

async function sessionPin(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  sessionId: string,
  pinned: boolean,
  trustedLocal: boolean,
) {
  const device = svc.grant(hash, REMOTE_CAPABILITIES.device.organize);
  const boot = svc.bootId;
  const check = () => {
    if (svc.grant(hash, REMOTE_CAPABILITIES.device.organize).id !== device.id)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    if (svc.bootId !== boot) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  };
  const workspaceId = await codexScope(svc, sessionId, hash, false).catch((error) => {
    if (
      trustedLocal &&
      error instanceof HttpError &&
      error.message === REMOTE_ERROR_CODES.workspaceNotAuthorized
    )
      return undefined;
    throw error;
  });
  check();
  let result: unknown;
  try {
    result = await svc.runtime({
      operation: "session-pin",
      sessionId,
      ...(workspaceId ? { workspaceId } : {}),
      pinned,
    });
  } catch (error) {
    const detail =
      error instanceof RuntimeRequestError ? snapshotField(error.data, "detail") : undefined;
    const code = detail ?? (error instanceof Error ? error.message : undefined);
    if (code === "session-not-found")
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionNotFound);
    if (code === "session-pin-busy")
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionPinBusy);
    if (code === "session-pin-unavailable")
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionPinUnavailable);
    throw error;
  }
  check();
  if (workspaceId && (await codexScope(svc, sessionId, hash, false)) !== workspaceId)
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
  check();
  if (snapshotField(result, "pinned") !== pinned)
    throw new HttpError(
      REMOTE_ERROR_CONTRACT.outcomeUnknown.http.overrides.runtimeResponseTimedOut,
      REMOTE_ERROR_CODES.outcomeUnknown,
    );
  return svc.json(res, 200, { pinned });
}

export function matchAttachmentUpload(
  svc: WebAccessService,
  { req, res, url, path, hash, lan }: RouteContext,
): RouteHandler | undefined {
  if (path === REMOTE_ROUTE.attachments)
    return async () => {
      if (lan) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.attachmentsRequireSameOrigin);
      const device = svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
      const sessionId = svc.field(url.searchParams.get("sessionId"));
      const workspaceId = await codexScope(svc, sessionId, hash, false);
      if (svc.admission) throw new WebAdmissionBusyError(svc.admissionHolder);
      const capabilities = (await svc.runtime({
        operation: "capabilities",
        sessionId,
        experimentalEnabled: true,
      })) as { features?: Record<string, { available: boolean }> };
      if (capabilities.features?.attachments?.available !== true)
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.attachmentsUnavailable);
      const result = await svc.attachmentStore.upload(
        req,
        { deviceId: device.id, sessionId },
        svc.field(url.searchParams.get("name"), 255),
        svc.field(url.searchParams.get("mime") || "application/octet-stream"),
        () => {
          svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
          if (!svc.isFullAccess(device) && !svc.config.allowedWorkspaceIds?.includes(workspaceId))
            throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
        },
      );
      svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
      if (!(await svc.workspaceAllowed(workspaceId, device)))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
      return svc.json(res, 201, result);
    };
}

export function matchDeviceSessionWrite(
  svc: WebAccessService,
  { res, url, path, hash, trustedLocal, body }: PostRouteContext,
): RouteHandler | undefined {
  if (path === REMOTE_ROUTE.sessionPin)
    return () => {
      if (
        url.search ||
        Object.keys(body).some((key) => !["sessionId", "pinned"].includes(key)) ||
        typeof body.pinned !== "boolean"
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidSessionPinRequest);
      return sessionPin(svc, res, hash, svc.field(body.sessionId, 256), body.pinned, trustedLocal);
    };
  if (path === REMOTE_ROUTE.readState)
    return () => {
      if (url.search || !isReadStateUpdateBody(body))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidReadStateRequest);
      return conversationReadState(svc, res, hash, svc.field(body.sessionId), {
        expectedVersion: svc.field(body.expectedVersion, 4096),
        seenResultId: body.seenResultId === null ? null : svc.field(body.seenResultId, 4096),
        ...(body.mark === undefined ? {} : { mark: body.mark }),
      });
    };
}

export function matchDevicePost(
  svc: WebAccessService,
  { res, url, path, hash, lan, body, browser, external, cookieName }: DevicePostRouteContext,
): RouteHandler | undefined {
  if (path === REMOTE_ROUTE.attachmentsDelete)
    return async () => {
      if (lan) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.attachmentsRequireSameOrigin);
      const device = svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
      const sessionId = svc.field(body.sessionId);
      const attachmentId = svc.field(body.attachmentId);
      const version = svc.field(body.version);
      const remove = () => svc.attachmentStore.remove(device.id, sessionId, attachmentId, version);
      try {
        await remove();
      } catch (error) {
        if (
          !(error instanceof AttachmentError) ||
          error.code !== REMOTE_ERROR_CODES.attachmentInUse ||
          !svc.options.receiptRequest
        )
          throw error;
        // Recover a settled pin even when no scheduler observed the last turn (e.g. restart).
        const settled = await settleClaudeAttachments(
          svc.attachmentStore,
          svc.options.receiptRequest,
          sessionId,
          { target: { deviceId: device.id, attachmentId } },
        ).catch(() => false);
        if (!settled) throw error;
        if (svc.grant(hash, REMOTE_CAPABILITIES.device.attachments).id !== device.id)
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
        await remove();
      }
      return svc.json(res, 200, { ok: true });
    };
  if (path === REMOTE_ROUTE.pair)
    return async () => {
      svc.rate(`pair:${hash}`, 5);
      svc.rate("pair", 20);
      const pairingBrowser = browser;
      const pairing = svc.adminQueue.then(async () => {
        const checkBrowser = async () => {
          svc.expire();
          await svc.expireCredentials();
          if (pairingBrowser.ended || svc.credentials.some((c) => c.hash === hash))
            throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.alreadyPaired);
          if (svc.browsers.get(hash) !== pairingBrowser || !svc.server)
            throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
        };
        await checkBrowser();
        const binding = pairingBrowser.account;
        if (accountLoginRequired(svc)) {
          const { deviceId } = requireCloudLoginContext(svc);
          const relay = svc.relay!;
          if (!binding?.id || !validCloudBinding(svc, binding))
            throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accountLoginRequired);
          let verified;
          try {
            verified = await relay.verifyAccountLogins([binding.id]);
          } catch {
            throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accountLoginUnavailable);
          }
          await checkBrowser();
          if (
            requireCloudLoginContext(svc).deviceId !== deviceId ||
            svc.relay !== relay ||
            pairingBrowser.account !== binding ||
            !validCloudBinding(svc, binding) ||
            !verified[0]?.active
          )
            throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accountLoginRequired);
        }
        const name = svc.field(body.name, 80);
        const code = svc.code;
        if (!tryPairingCode(code, hash, body.code))
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidPairingCode);
        if (!lan) {
          if (svc.credentials.length >= 128)
            throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.deviceLimit);
          const credential: Credential = {
            hash,
            expiresAt: Date.now() + MAX_AGE,
            ...(accountLoginRequired(svc) ? { account: { ...pairingBrowser.account! } } : {}),
            device: {
              id: token(),
              name,
              accessMode: "full",
              createdAt: Date.now(),
              ...CODE_ACCESS_PERMISSIONS[code.access],
            },
          };
          // Publish neither the grant nor consumption until the atomic file replacement succeeds.
          // A failed save leaves the one-time code available for an explicit retry.
          await changeAuthorization(svc, {
            credentials: [...svc.credentials, credential],
            devices: [credential],
            persist: "before",
          });
          pairingBrowser.pending = undefined;
          pairingBrowser.expiresAt = credential.expiresAt;
          svc.code = undefined;
          return { status: "approved", device: credential.device };
        }
        if ([...svc.browsers.values()].filter((b) => b.pending).length >= 8)
          throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.pendingLimit);
        pairingBrowser.pending = {
          id: token(),
          name,
          verification: randomInt(0, 100_000_000).toString().padStart(8, "0"),
          expiresAt: code.expiresAt,
        };
        pairingBrowser.expiresAt = Date.now() + MAX_AGE;
        svc.code = undefined;
        try {
          svc.options.onPairingRequested?.();
        } catch {
          // A desktop attention failure must not turn a valid pairing into an unknown result.
        }
        return { pending: pairingBrowser.pending };
      });
      svc.adminQueue = pairing.catch(() => undefined);
      return svc.json(res, 200, await pairing);
    };
  if (path === REMOTE_ROUTE.pairCancel)
    return () => {
      browser.pending = undefined;
      return svc.json(res, 200, { ok: true });
    };
  if (path === REMOTE_ROUTE.accountBinding)
    return async () => svc.json(res, 200, await bindAccount(svc, hash, body));
  if (path === REMOTE_ROUTE.pushSubscribe)
    return async () => svc.json(res, 200, await subscribePush(svc, hash, body));
  if (path === REMOTE_ROUTE.pushUnsubscribe)
    return async () => svc.json(res, 200, await unsubscribePush(svc, hash, body));
  if (path === REMOTE_ROUTE.pushPolicy)
    return async () => {
      if (url.search) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidNotificationPolicy);
      return svc.json(res, 200, await notificationPolicy(svc, hash, body));
    };
  if (path === REMOTE_ROUTE.logout)
    return async () => {
      // Share the config transaction queue: a logout captured during a provider
      // switch must not overwrite the new config with an old persistence snapshot.
      const logout = svc.adminQueue.then(async () => {
        browser.ended = true;
        svc.endStreams(hash);
        const revoked = svc.credentials.filter((c) => c.hash === hash);
        await svc.revokeCredentials(revoked, "pairing-ended");
      });
      svc.adminQueue = logout.catch(() => undefined);
      await logout;
      if (!lan)
        res.setHeader(
          "Set-Cookie",
          `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${external ? "; Secure" : ""}`,
        );
      return svc.json(res, 200, { ok: true });
    };
}

export function matchNotificationRead(
  svc: WebAccessService,
  { res, url, path, hash }: RouteContext,
): RouteHandler | undefined {
  if (path === REMOTE_ROUTE.pushPolicy || path === REMOTE_ROUTE.pushActivity)
    return async () => {
      if (url.search) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidNotificationQuery);
      if (!svc.options.notificationPolicy)
        throw new HttpError(
          REMOTE_ERROR_CONTRACT.capabilityUnavailable.http.overrides.handlerUnavailable,
          REMOTE_ERROR_CODES.capabilityUnavailable,
        );
      const payload =
        path === REMOTE_ROUTE.pushPolicy
          ? await notificationPolicy(svc, hash)
          : { activity: (await notificationActivity(svc, hash)).snapshot };
      return svc.json(res, 200, payload);
    };
}

export function matchReadState(
  svc: WebAccessService,
  { res, url, path, hash }: RouteContext,
): RouteHandler | undefined {
  if (path === REMOTE_ROUTE.readState)
    return () => {
      if (
        [...url.searchParams.keys()].some((key) => key !== "sessionId") ||
        url.searchParams.getAll("sessionId").length !== 1
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidReadStateRequest);
      return conversationReadState(svc, res, hash, svc.field(url.searchParams.get("sessionId")));
    };
}

export function matchAttachmentList(
  svc: WebAccessService,
  { res, url, path, hash, lan }: RouteContext,
): RouteHandler | undefined {
  if (path === REMOTE_ROUTE.attachments)
    return async () => {
      if (lan) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.attachmentsRequireSameOrigin);
      const device = svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
      const attachments = await svc.attachmentStore.list(
        device.id,
        svc.field(url.searchParams.get("sessionId")),
      );
      svc.grant(hash, REMOTE_CAPABILITIES.device.attachments);
      return svc.json(res, 200, { attachments });
    };
}
