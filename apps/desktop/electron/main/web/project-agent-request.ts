import {
  PROJECT_AGENT_ASSIGN_BATCH_MAX,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES as codes,
  REMOTE_ERROR_CONTRACT as errors,
  REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT as assignment,
  REMOTE_PROJECT_AGENT_RESUME_GUARD_CONTRACT as resume,
  REMOTE_WORKER_ROLE_CONTRACT,
  isProjectAgentProtectedResumeOperation,
  parseProjectAgentResumeGuard,
  parseRemoteErrorCode,
  readProjectAgentResumeEvidence,
  type ProjectAgentAssignmentOptions,
} from "@agentkib/runtime-protocol";
import type { ProjectAgentState } from "@agentkib/web-client";
import { RuntimeRequestError } from "../runtime-host";
import { snapshotField } from "./catalog-stream";
import type { disabledSessionProviderReader } from "./disabled-session-providers";
import { HttpError } from "./http-error";
import { CLAUDE_LOCAL_OWNER } from "./local-claude";
import { projectAgentOperations } from "./project-agent-operations";
import type { projectAgentResumeAuthorization } from "./project-agent-resume-authorization";
import {
  protectedProjectAgentResumeRefusal,
  projectAgentResponseError,
} from "./project-agent-response-error";
import type { WebDevice } from "./service";
import {
  assignmentCatalog,
  assertAssignmentWorkers,
  workerAssignmentProject,
} from "./worker-assignment";

type DeviceGrant = "send" | "manage" | "advancedControl" | "settings" | "approve";
const guardedResumeDispatchBudgetMs = 2_000;
type SessionScope = { workspace_id: string };
type ProjectAgentRequests = {
  request: (params: Record<string, unknown>) => Promise<unknown>;
  local: boolean;
  grant: (permission?: DeviceGrant) => WebDevice;
  fullAccess: () => WebDevice;
  supportsResumeGuard: () => boolean;
  resumeAuthorization: () => ReturnType<typeof projectAgentResumeAuthorization>;
  workspaceAllowed: (id: string, device: WebDevice) => boolean | Promise<boolean>;
  scope: () => Promise<{ workspaces: string[]; token: string }>;
  catalog: () => Promise<unknown>;
  freshCatalog: () => Promise<unknown>;
  readDisabledSessionProviders: ReturnType<typeof disabledSessionProviderReader>;
  replyScope: (ids: string[]) => Promise<unknown>;
  scopeAllows: (id: string, device: WebDevice) => boolean;
  accessIdentity: () => string;
  session: (id: string) => Promise<SessionScope>;
  worker: (id: string) => Promise<SessionScope>;
  field: (value: unknown, max?: number) => string;
};

function assignmentRefusal(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  const data = error instanceof RuntimeRequestError ? error.data : undefined;
  const reason =
    parseRemoteErrorCode(snapshotField(data, "reason")) ??
    parseRemoteErrorCode(snapshotField(data, "detail")) ??
    parseRemoteErrorCode(error instanceof Error ? error.message : undefined) ??
    codes.projectAgentFailed;
  const registered = Object.values(errors).find((entry) => entry.code === reason);
  return registered && "http" in registered
    ? HttpError.fromContract(registered, reason)
    : HttpError.fromContract(errors.projectAgentFailed, reason);
}

function assignmentProbe(project: ReturnType<typeof workerAssignmentProject>) {
  const rows = project.candidates.slice(0, 20_000);
  const ids = rows.map(({ id }) => id);
  const aliases = new Map<string, string[]>();
  for (const { id } of rows) {
    for (const alias of project.aliases.get(id) ?? []) {
      if (ids.length === 20_000) break;
      ids.push(alias);
      const linked = aliases.get(id) ?? [];
      linked.push(alias);
      aliases.set(id, linked);
    }
  }
  return { ids, rows, aliases, projectKey: project.projectKey };
}

function assignmentOptions(
  value: unknown,
  { rows, aliases, projectKey }: ReturnType<typeof assignmentProbe>,
  latest: ReturnType<typeof workerAssignmentProject>,
  disabledProviders: Awaited<ReturnType<ProjectAgentRequests["readDisabledSessionProviders"]>>,
): ProjectAgentAssignmentOptions {
  if (latest.projectKey !== projectKey) throw HttpError.fromContract(errors.accessChanged);
  const result = value as Partial<ProjectAgentAssignmentOptions> | undefined;
  if (
    typeof result?.capable !== "boolean" ||
    typeof result.remaining !== "number" ||
    !Number.isSafeInteger(result.remaining) ||
    result.remaining < 0 ||
    !result.eligibility ||
    !Array.isArray(result.candidates)
  )
    throw HttpError.fromContract(errors.projectAgentFailed);
  const candidates = new Map(
    result.candidates.map((candidate) => [candidate.sessionId, candidate]),
  );
  const reason = parseRemoteErrorCode(result.reason);
  const currentRows = new Map(latest.candidates.map((row) => [row.id, row]));
  const disabled = new Set(
    Object.entries(disabledProviders ?? {})
      .filter(([, reason]) => reason === codes.sessionUnavailable)
      .map(([agent]) => agent),
  );
  return {
    capable: result.capable,
    remaining: result.remaining,
    ...(reason && { reason }),
    eligibility: result.eligibility,
    candidates: rows.flatMap(({ id, workspace_id }) => {
      const row = currentRows.get(id);
      if (!row || row.workspace_id !== workspace_id || disabled.has(row.agent)) return [];
      const current = candidates.get(id);
      if (!current) return [];
      // Old assignments may still use the native index ID for this conversation.
      const assigned = (aliases.get(id) ?? [])
        .filter((alias) => latest.aliases.get(id)?.has(alias))
        .map((alias) => candidates.get(alias))
        .find(
          (candidate) =>
            candidate?.reason === codes.sessionIsAWorker ||
            candidate?.reason === codes.sessionIsAProjectAgent,
        );
      const view =
        current.reason === codes.sessionIsAWorker || current.reason === codes.sessionIsAProjectAgent
          ? current
          : (assigned ?? current);
      return [
        {
          sessionId: id,
          agent: row.agent,
          reason:
            view.reason === null
              ? null
              : (parseRemoteErrorCode(view.reason) ?? codes.workerProbeFailed),
          ...(view.assigned === true && { assigned: true as const }),
          ...(view.eligibility && { eligibility: view.eligibility }),
        },
      ];
    }),
  };
}

const leadState = (value: unknown) =>
  (snapshotField(value, "lead") as ProjectAgentState | undefined) ?? null;

function projectAgentView(
  value: unknown,
  resumeRead?: { sessionId: string; mayPresentGuard: boolean },
) {
  const hostNow = snapshotField(value, "hostNow");
  const resumeOutcome = snapshotField(value, "resumeOutcome");
  const pauseScope = snapshotField(value, "pauseScope");
  const reason = snapshotField(value, "reason");
  const recovery = snapshotField(value, "recovery");
  const lead = leadState(value);
  const resumeGuardVersion =
    resumeRead && snapshotField(value, resume.statusField) === 1 ? 1 : undefined;
  const publicLead =
    lead && projectLeadResumeGuard(lead, resumeGuardVersion ? resumeRead : undefined);
  return {
    lead: publicLead,
    capable: snapshotField(value, "capable") === true,
    eligibility: snapshotField(value, "eligibility"),
    ...(resumeGuardVersion && { resumeGuardVersion }),
    ...(typeof resumeOutcome === "string"
      ? {
          resumeOutcome,
          ...(typeof pauseScope === "string" && { pauseScope }),
          ...(typeof reason === "string" && { reason }),
          ...(typeof recovery === "string" && { recovery }),
        }
      : {}),
    ...(typeof hostNow === "number" &&
      Number.isSafeInteger(hostNow) &&
      hostNow >= 0 && { hostNow }),
  };
}

function projectLeadResumeGuard(
  { resumeGuard, ...lead }: ProjectAgentState,
  read?: { sessionId: string; mayPresentGuard: boolean },
) {
  const proof =
    read?.mayPresentGuard &&
    lead.sessionId === read.sessionId &&
    lead.paused === true &&
    (lead.reason === "user-paused" || lead.reason === "authorization-changed")
      ? parseProjectAgentResumeGuard(resumeGuard)
      : undefined;
  return proof ? { ...lead, resumeGuard: proof } : lead;
}

const hasResumeGrants = (device: WebDevice) =>
  device.accessMode === "full" &&
  device.send === true &&
  device.manage === true &&
  device.advancedControl === true;

async function requestProtectedResume(
  deps: ProjectAgentRequests,
  sessionId: string,
  operation: string,
  body: Record<string, unknown>,
  authorizedDevice: () => WebDevice,
) {
  const evidence = readProjectAgentResumeEvidence(body);
  if (!evidence) throw HttpError.fromContract(errors.invalidInput);
  if (!deps.supportsResumeGuard()) throw HttpError.fromContract(errors.capabilityUnavailable);
  const device = authorizedDevice();
  const before = deps.resumeAuthorization();
  if (!deps.local && !before) throw HttpError.fromContract(errors.accessEnded);
  const session = await deps.session(sessionId);
  const scope = deps.local ? undefined : await deps.scope();
  if (scope && !scope.workspaces.includes(session.workspace_id))
    throw HttpError.fromContract(errors.workspaceNotAuthorized);
  if (authorizedDevice().id !== device.id) throw HttpError.fromContract(errors.accessEnded);
  const current = deps.resumeAuthorization();
  if (current?.resumeAuthorizationEpoch !== before?.resumeAuthorizationEpoch)
    throw HttpError.fromContract(errors.accessChanged);
  if (!deps.supportsResumeGuard()) throw HttpError.fromContract(errors.capabilityUnavailable);
  try {
    const value = await deps.request({
      operation,
      sessionId,
      deviceId: deps.local ? CLAUDE_LOCAL_OWNER : device.id,
      ...evidence,
      ...current,
      ...(current && {
        resumeAuthorizationDispatchUntil: Date.now() + guardedResumeDispatchBudgetMs,
      }),
      ...(scope && { authorizedWorkspaceIds: scope.workspaces }),
    });
    return projectAgentView(value);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const refusal = protectedProjectAgentResumeRefusal(error);
    if (refusal) {
      if (refusal !== errors.controlOutcomeUnconfirmed) authorizedDevice();
      throw HttpError.fromContract(refusal);
    }
    const { status, code, reason } = projectAgentResponseError(error, false);
    throw new HttpError(status, code, undefined, reason);
  }
}

function assignmentWorkers(selected: unknown, field: ProjectAgentRequests["field"]) {
  if (
    !Array.isArray(selected) ||
    selected.length < 1 ||
    selected.length > PROJECT_AGENT_ASSIGN_BATCH_MAX
  )
    throw HttpError.fromContract(errors.invalidInput);
  const workers = selected.map((value) => field(value));
  if (new Set(workers).size !== workers.length) throw HttpError.fromContract(errors.invalidInput);
  return workers;
}

type AssignmentScope = Awaited<ReturnType<ProjectAgentRequests["scope"]>>;
type AssignmentContext = {
  sessionId: string;
  admission?: { device: WebDevice; scope: AssignmentScope };
  sessionWorkspaceId?: string;
  probe?: ReturnType<typeof assignmentProbe>;
  targets?: Map<string, string>;
  workers?: string[];
};
type AssignmentOutcome = { ok: true; value: unknown } | { ok: false; error: unknown };

async function finishAssignmentReply(
  deps: ProjectAgentRequests,
  context: AssignmentContext,
  outcome: AssignmentOutcome,
  checkIdentity: () => void,
) {
  const { admission, sessionId, sessionWorkspaceId, probe, targets, workers } = context;
  if (!admission) {
    // Parsing, initial grants and registration lookup cannot have observed any qualification.
    if (!outcome.ok) throw assignmentRefusal(outcome.error);
    throw HttpError.fromContract(errors.accessChanged);
  }
  const {
    device,
    scope: { workspaces },
  } = admission;
  const accessChanged = () => HttpError.fromContract(errors.accessChanged);
  checkIdentity();
  const [latest, disabledProviders] = await Promise.all([
    deps.freshCatalog(),
    outcome.ok && probe && !deps.local ? deps.readDisabledSessionProviders() : undefined,
  ]).catch(() => {
    throw accessChanged();
  });
  const visible = assignmentCatalog(latest, workspaces);
  const view = outcome.ok && workers ? projectAgentView(outcome.value) : undefined;
  const ids = new Set([
    sessionId,
    ...(probe?.ids ?? []),
    ...(targets?.keys() ?? []),
    ...(view?.lead?.workers.map((worker) => worker.sessionId) ?? []),
    ...(view?.lead?.roleChanges?.map((change) => change.workerSessionId) ?? []),
  ]);
  // The last asynchronous read returns registration and ownership together. Device
  // grants are host state and can be checked synchronously before projecting either outcome.
  const scope = await deps.replyScope([...ids]).catch(() => {
    throw accessChanged();
  });
  checkIdentity();
  const registered = snapshotField(scope, "workspaces");
  if (!Array.isArray(registered)) throw accessChanged();
  const allowed = new Set(
    registered.filter((id) => typeof id === "string" && deps.scopeAllows(id, device)),
  );
  if (allowed.size !== workspaces.length || workspaces.some((id) => !allowed.has(id)))
    throw accessChanged();
  const current = assignmentCatalog(
    {
      workspaces: registered.map((id) => ({ id })),
      sessions: snapshotField(scope, "sessions"),
    },
    workspaces,
  );
  const survives = (id: string) =>
    visible.workspaceById.has(id) &&
    current.workspaceById.get(id) === visible.workspaceById.get(id);
  const sessions = visible.sessions
    .filter(({ id }) => current.visibleIds.has(id) && survives(id))
    .map((row) => ({
      ...row,
      indexedSessionId: undefined,
      indexedSessionIds: [...(visible.aliases.get(row.id) ?? [])].filter(
        (alias) => current.aliases.get(row.id)?.has(alias) && survives(alias),
      ),
    }));
  const verifiedCatalog = { sessions, workspaces: visible.workspaces };
  const verified = assignmentCatalog(verifiedCatalog, workspaces);
  if (!sessionWorkspaceId && !verified.visibleIds.has(sessionId))
    throw HttpError.fromContract(errors.workspaceNotAuthorized);
  if (
    !verified.visibleIds.has(sessionId) ||
    (sessionWorkspaceId && verified.workspaceById.get(sessionId) !== sessionWorkspaceId) ||
    [...(targets ?? [])].some(([id, workspace]) => verified.workspaceById.get(id) !== workspace)
  )
    throw accessChanged();

  if (!outcome.ok) {
    // A qualification failure can refer to any candidate or its native alias.
    if (
      probe?.rows.some(
        ({ id, workspace_id }) =>
          verified.workspaceById.get(id) !== workspace_id ||
          probe.aliases.get(id)?.some((alias) => !verified.aliases.get(id)?.has(alias)),
      )
    )
      throw accessChanged();
    throw assignmentRefusal(outcome.error);
  }
  if (probe)
    return assignmentOptions(
      outcome.value,
      probe,
      workerAssignmentProject(verifiedCatalog, sessionId, workspaces),
      disabledProviders,
    );
  if (
    !view ||
    view.lead?.scope?.workspaceIds.some((id) => !allowed.has(id)) ||
    view.lead?.workers.some(({ sessionId }) => !verified.workspaceById.has(sessionId))
  )
    throw accessChanged();
  const assigned = new Set(view.lead?.workers.map(({ sessionId }) => sessionId));
  if (view.lead?.sessionId !== sessionId || workers?.some((id) => !assigned.has(id)))
    throw HttpError.fromContract(errors.outcomeUnknown);
  const roleChanges = view.lead.roleChanges?.filter(({ workerSessionId }) =>
    verified.workspaceById.has(workerSessionId),
  );
  return { ...view, lead: { ...view.lead, ...(roleChanges && { roleChanges }) } };
}

async function requestAssignment(
  deps: ProjectAgentRequests,
  sessionId: string,
  operation: typeof assignment.optionsOperation | typeof assignment.assignOperation,
  selected: unknown,
  authorizedDevice: () => WebDevice,
) {
  const context: AssignmentContext = { sessionId };
  let identity: string | undefined;
  const checkIdentity = () => {
    if (
      deps.accessIdentity() !== identity ||
      authorizedDevice().id !== context.admission?.device.id
    )
      throw HttpError.fromContract(errors.accessChanged);
  };

  let outcome: AssignmentOutcome;
  try {
    const workers =
      operation === assignment.assignOperation
        ? assignmentWorkers(selected, deps.field)
        : undefined;
    context.workers = workers;
    const device = authorizedDevice();
    identity = deps.accessIdentity();
    const scope = await deps.scope();
    context.admission = { device, scope };
    const { workspaces, token } = scope;
    const session = await deps.session(sessionId);
    const sessionWorkspaceId = session.workspace_id;
    context.sessionWorkspaceId = sessionWorkspaceId;
    if (!workspaces.includes(sessionWorkspaceId))
      throw HttpError.fromContract(errors.workspaceNotAuthorized);

    const catalog = await deps.catalog();
    const project = workerAssignmentProject(catalog, sessionId, workspaces);
    if (project.lead.workspace_id !== sessionWorkspaceId)
      throw HttpError.fromContract(errors.accessChanged);
    let approvedWorkers: Array<{ sessionId: string; workspaceId: string }> | undefined;
    if (workers) {
      const { workspaceById } = assignmentCatalog(catalog, workspaces);
      context.targets = new Map(
        workers.flatMap((id) => (project.visibleIds.has(id) ? [[id, workspaceById.get(id)!]] : [])),
      );
      assertAssignmentWorkers(project, workers, true);
      approvedWorkers = workers.map((id) => ({
        sessionId: id,
        workspaceId: context.targets!.get(id)!,
      }));
      const current = leadState(
        await deps.request({ operation: "lead-status", sessionId, deviceId: device.id }),
      );
      if (current?.scope?.workspaceIds.some((id) => !workspaces.includes(id)))
        throw HttpError.fromContract(errors.workspaceNotAuthorized);
      if (current?.scope?.approvals?.length) deps.grant("approve");
      if ((await deps.scope()).token !== token) throw HttpError.fromContract(errors.accessChanged);
      checkIdentity();
    } else {
      context.probe = assignmentProbe(project);
    }
    const value = await deps.request({
      operation,
      sessionId,
      deviceId: device.id,
      authorizedWorkspaceIds: workspaces,
      ...(workers && {
        workers,
        assignmentProject: {
          leadWorkspaceId: sessionWorkspaceId,
          projectKey: project.projectKey,
          workers: approvedWorkers,
        },
        mayDelegateApprovals: device.approve === true,
      }),
      ...(context.probe && { candidateIds: context.probe.ids }),
    });
    outcome = { ok: true, value };
  } catch (error) {
    outcome = { ok: false, error };
  }
  return finishAssignmentReply(deps, context, outcome, checkIdentity);
}

/** Paired reads are scoped by the current grants; assignment uses the same grants as settings. */
export async function requestProjectAgent(
  method: "GET" | "POST",
  body: Record<string, unknown>,
  deps: ProjectAgentRequests,
) {
  const listing = body.operation === assignment.optionsOperation;
  const assigning = body.operation === assignment.assignOperation;
  const continuing = body.operation === "continue-worker";
  const protectedResume = isProjectAgentProtectedResumeOperation(body.operation);
  const fields: readonly string[] = protectedResume
    ? resume.input.required
    : continuing
      ? ["sessionId", "operation", "worker", "requestId", "runtimeBootId", "turnId", "locale"]
      : listing
        ? ["sessionId", "operation"]
        : assigning
          ? ["sessionId", "operation", "workers"]
          : [
              "sessionId",
              "operation",
              "scope",
              "worker",
              "role",
              ...(body.operation === "pause" ? ["terminalReportPauseVersion"] : []),
            ];
  if (Object.keys(body).some((key) => !fields.includes(key)))
    throw HttpError.fromContract(errors.invalidInput);
  const sessionId = deps.field(body.sessionId);
  const operation = deps.field(body.operation, 32);
  const spec =
    Object.hasOwn(projectAgentOperations, operation) && projectAgentOperations[operation];
  if (
    !spec ||
    (listing && method !== "GET") ||
    (method === "GET" && !listing && operation !== "status")
  )
    throw HttpError.fromContract(errors.invalidOperation);
  const editingRole = operation === REMOTE_WORKER_ROLE_CONTRACT.operation;
  if (editingRole !== Object.hasOwn(body, "role"))
    throw HttpError.fromContract(errors.invalidInput);
  const authorizedDevice = () => {
    if (!spec.grants.length) return deps.grant();
    const device = deps.fullAccess();
    for (const permission of spec.grants) deps.grant(permission);
    return device;
  };
  if (listing || assigning)
    return requestAssignment(
      deps,
      sessionId,
      assigning ? assignment.assignOperation : assignment.optionsOperation,
      body.workers,
      authorizedDevice,
    );
  if (protectedResume)
    return requestProtectedResume(deps, sessionId, spec.backend, body, authorizedDevice);

  const device = authorizedDevice();
  const resumeStatus = operation === "status" && deps.supportsResumeGuard();
  const authorizedResumeStatus = resumeStatus && hasResumeGrants(device);
  const readAuthorization = authorizedResumeStatus ? deps.resumeAuthorization() : undefined;
  const session = await deps.session(sessionId);
  const worker = spec.needsWorker ? deps.field(body.worker) : undefined;
  if (worker) await deps.worker(worker);
  let scope: Record<string, unknown> | undefined;
  if (operation === "designate" || operation === "update") {
    if (!body.scope || typeof body.scope !== "object" || Array.isArray(body.scope))
      throw HttpError.fromContract(errors.invalidInput);
    scope = Object.fromEntries(
      Object.entries(body.scope).filter(([key]) =>
        ["approvals", "answers", "maxAutoTurns", "stallMinutes"].includes(key),
      ),
    );
  }
  const statusScope = operation === "status" && !deps.local ? await deps.scope() : undefined;
  let authorizedWorkspaceIds = statusScope?.workspaces;
  if (statusScope && !statusScope.workspaces.includes(session.workspace_id))
    throw HttpError.fromContract(errors.workspaceNotAuthorized);
  if (spec.checkCurrent) {
    const current = leadState(
      await deps.request({ operation: "lead-status", sessionId, deviceId: device.id }),
    );
    if (!current) throw HttpError.fromContract(errors.leadUnavailable);
    authorizedWorkspaceIds = [];
    for (const id of current.scope?.workspaceIds ?? []) {
      if (typeof id !== "string" || !(await deps.workspaceAllowed(id, device)))
        throw HttpError.fromContract(errors.workspaceNotAuthorized);
      authorizedWorkspaceIds.push(id);
    }
    const approvals = Array.isArray(scope?.approvals) ? scope.approvals : current.scope?.approvals;
    if (approvals?.length) deps.grant("approve");
  } else if (Array.isArray(scope?.approvals) && scope.approvals.length) {
    deps.grant("approve");
  }

  if (continuing) {
    const access = deps.accessIdentity();
    const { workspaces, token } = await deps.scope();
    const target = await deps.worker(worker!);
    if (!workspaces.includes(session.workspace_id) || !workspaces.includes(target.workspace_id))
      throw HttpError.fromContract(errors.workspaceNotAuthorized);
    const currentScope = await deps.scope();
    if (
      authorizedDevice().id !== device.id ||
      deps.accessIdentity() !== access ||
      currentScope.token !== token
    )
      throw HttpError.fromContract(errors.accessChanged);
    const requestId = deps.field(body.requestId, 128);
    const receipt = await deps.request({
      operation: spec.backend,
      sessionId,
      deviceId: device.id,
      worker,
      requestId,
      runtimeBootId: deps.field(body.runtimeBootId, 256),
      turnId: deps.field(body.turnId, 256),
      locale: body.locale === undefined ? undefined : deps.field(body.locale, 24),
      authorizedWorkspaceIds: workspaces,
    });
    const outcome = snapshotField(receipt, "controlOutcome");
    if (
      snapshotField(receipt, "requestId") !== requestId ||
      (outcome !== "accepted" &&
        outcome !== REMOTE_CONTROL_OUTCOMES.notDispatched &&
        outcome !== REMOTE_CONTROL_OUTCOMES.unknown)
    ) {
      return {
        accepted: false,
        requestId,
        controlOutcome: REMOTE_CONTROL_OUTCOMES.unknown,
        reason: codes.controlOutcomeUnconfirmed,
      };
    }
    const reason = parseRemoteErrorCode(snapshotField(receipt, "reason"));
    return {
      accepted: outcome === "accepted",
      requestId,
      controlOutcome: outcome,
      ...(reason && { reason }),
    };
  }
  const result = await deps
    .request({
      operation: spec.backend,
      sessionId,
      deviceId: resumeStatus && deps.local ? CLAUDE_LOCAL_OWNER : device.id,
      ...readAuthorization,
      ...(scope && { scope }),
      ...(authorizedWorkspaceIds && { authorizedWorkspaceIds }),
      ...(worker && { worker }),
      ...(editingRole && { role: body.role }),
      ...(operation === "pause" && body.resumeOnMessage === true && { resumeOnMessage: true }),
      ...(operation === "pause" &&
        body.terminalReportPauseVersion === 1 && { terminalReportPauseVersion: 1 }),
    })
    .catch((error: unknown) => {
      const { status, code, reason } = projectAgentResponseError(error, editingRole);
      throw new HttpError(status, code, undefined, reason);
    });
  if (
    statusScope &&
    ((await deps.session(sessionId)).workspace_id !== session.workspace_id ||
      (await deps.scope()).token !== statusScope.token)
  )
    throw HttpError.fromContract(errors.accessChanged);
  const currentDevice = deps.grant();
  if (currentDevice.id !== device.id) throw HttpError.fromContract(errors.accessEnded);
  const view = projectAgentView(
    result,
    resumeStatus && deps.supportsResumeGuard()
      ? {
          sessionId,
          mayPresentGuard:
            authorizedResumeStatus &&
            hasResumeGrants(currentDevice) &&
            (deps.local ||
              (readAuthorization !== undefined &&
                readAuthorization.resumeAuthorizationEpoch ===
                  deps.resumeAuthorization()?.resumeAuthorizationEpoch)),
        }
      : undefined,
  );
  // Compatibility: Older runtimes omit the Project Agent overview clock.
  const timedWorkers =
    Array.isArray(view.lead?.workers) &&
    view.lead.workers.some(
      (worker) => typeof snapshotField(worker, "admissionRetryAt") === "number",
    );
  return method === "GET" && view.hostNow === undefined && !timedWorkers
    ? { ...view, hostNow: Date.now() }
    : view;
}
