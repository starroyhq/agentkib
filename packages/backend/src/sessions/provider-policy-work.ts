import { isHeldAgyDraft, usesHeldAgyDrafts } from "./agy-legacy-queue-hold";
import { commitQueueStoreChange } from "./queue-store-commit";
import { withQueueWriteAction } from "./queue-write-action";
import { readQueuePrivateEvidence } from "./queue-private-evidence";
import { randomUUID } from "node:crypto";
import {
  authorizeReportSetEffect,
  commitLeadReportEffect,
  openLeadReportDraft,
  saveLeadWithReportCommit,
} from "../orchestration/lead-report-commit";
import { observeAttempt, permits } from "./evidence-adjudication";
import { transitionAuthority } from "./transition-authority";
import { queueIdsAvailable } from "./queue-evidence-snapshot";
import { requeueUnwrittenAttempt } from "./queue-dispatch-attempt";
import {
  queuedSendRequest,
  replacementDispatchId,
  scheduledSendFingerprint,
} from "./scheduled-send-proof";
import { assertQueuedAcpAttachments } from "./serial-queue-input";
import type { ControlAttemptScope } from "./control-attempt-facts";
import { personalQueueClaim } from "./queue-dispatch-lineage";
import {
  serialPersonalQueueIsVerified,
  serialQueueReplacementIsVerifiable,
} from "./personal-queue-attempt-facts";
import type { DatabaseSync } from "node:sqlite";
import type { ProviderDisableImpact } from "@agentkib/runtime-protocol";
import { agyReportHasWithdrawal } from "../orchestration/agy-report-custody";
import { antigravityAcpEnabled } from "../agents/antigravity/acp-enabled";
import type { ClaudeHostState, ClaudeHostWork } from "../agents/claude/claude-host-state";
import {
  active,
  receiptObject,
  retireScheduleWork,
} from "../agents/claude/claude-schedule-recovery";
import { beginManagedLedgerWrite, openManagedLedger } from "../managed-ledger";
import { addLeadRecord, syncLeadReportSubmitGate, type Lead } from "../orchestration-registry";
import { leadReportIdentityKeys, leadReportRequestId } from "../orchestration/report-request-id";
import {
  matchesHistoricalAgyReportCommand,
  reportAttemptScopeMatches,
} from "../orchestration/report-sources";
import {
  awaitsProviderResume,
  retainReportTexts,
  takeHeldReports,
  type ReportDelivery,
} from "../report-delivery";
import type { UsageLimit } from "../usage-limit";
import { workerReportAttemptProof } from "../worker-report-ledger";
import {
  activationQueueKey,
  activationReportKey,
  activationWorkTable,
  knowsActivationWork,
  recordActivationWork,
} from "./provider-activation-work";
import { switchableProviders, type SwitchableProvider } from "./provider-policy";
import { serialQueueExecutionModes } from "./serial-queue-requests";

import { serialQueuePrefix as SERIAL_QUEUE_PREFIX } from "./worker-queue-withdrawal";

type StoredSession = { agent: string; title: string | null; workspace_id: string };
type SessionSummary = (id: string) => StoredSession | null | undefined;
type StoredRow = { session_id: string; record: string };

function hasTable(db: DatabaseSync, name: string) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function leads(db?: DatabaseSync) {
  if (!db || !hasTable(db, "orchestration_leads")) return [];
  return (db.prepare("SELECT record FROM orchestration_leads").all() as { record: string }[]).map(
    ({ record }) => JSON.parse(record) as Lead,
  );
}

export function captureProviderWork(
  db: DatabaseSync | undefined,
  agent: SwitchableProvider,
  session: SessionSummary,
  activeTurns: Iterable<readonly [string, string]>,
) {
  const entries: Array<ProviderDisableImpact["objects"][number] & { binding: string }> = [];
  for (const lead of leads(db)) {
    const indexed = session(lead.sessionId);
    const identity = [lead.sessionId, lead.deviceId, lead.createdAt, indexed?.workspace_id];
    if (indexed?.agent === agent)
      entries.push({
        kind: "lead",
        id: lead.sessionId,
        title: indexed.title ?? lead.sessionId,
        binding: JSON.stringify([identity, lead.scope]),
      });
    for (const lane of lead.lanes) {
      if (lane.agent !== agent) continue;
      const worker = session(lane.sessionId);
      entries.push({
        kind: "worker",
        id: lane.sessionId,
        title: worker?.title ?? lane.name,
        binding: JSON.stringify([
          identity,
          lane.id,
          lane.workspaceId,
          lane.createdAt,
          worker?.workspace_id,
        ]),
      });
    }
  }
  for (const [id, turnId] of activeTurns) {
    const indexed = session(id);
    entries.push({
      kind: "running",
      id,
      title: indexed?.title ?? id,
      binding: JSON.stringify([indexed?.workspace_id, turnId]),
    });
  }
  return entries;
}

const providerReportNames = { antigravity: "Antigravity", devin: "Devin" };

function matchesGeneratedReport(text: string, agent: SwitchableProvider): boolean {
  const pattern = new RegExp(
    `^\\[AgentKib report\\] Worker ".*" \\(${providerReportNames[agent]}\\) ·`,
    "m",
  );
  return pattern.test(text);
}

/** Matches structured attribution, with the old generated envelope as a conservative fallback. */
function belongsToProvider(
  report: ReportDelivery,
  lanes: ReadonlySet<string>,
  agent: SwitchableProvider,
) {
  return (
    (report.quitLaneId !== undefined && lanes.has(report.quitLaneId)) ||
    report.sourceLaneIds?.some((id) => lanes.has(id)) ||
    report.parts?.some(({ meta }) => meta?.agent === agent) ||
    (!report.sourceLaneIds?.length && matchesGeneratedReport(report.text, agent))
  );
}

export function restoreParkedProviderReports(
  lead: Lead,
  enabled: (agent: SwitchableProvider) => boolean,
): void {
  if (!lead.providerParkedReports?.length) return;
  const disabled = switchableProviders
    .filter((agent) => !enabled(agent))
    .map((agent) => ({
      agent,
      lanes: new Set(lead.lanes.filter((lane) => lane.agent === agent).map(({ id }) => id)),
    }));
  const parked: ReportDelivery[] = [];
  const ready: ReportDelivery[] = [];
  for (const report of lead.providerParkedReports) {
    const target =
      !awaitsProviderResume(report) ||
      disabled.some(({ agent, lanes }) => belongsToProvider(report, lanes, agent))
        ? parked
        : ready;
    target.push(report);
  }
  (lead.reportDeliveries ??= []).unshift(...ready);
  if (parked.length) lead.providerParkedReports = parked;
  else delete lead.providerParkedReports;
}

export function reportAllowedWithoutProviderControl(
  lead: Lead,
  {
    text,
    quitLaneId,
    sourceLaneIds,
  }: Pick<ReportDelivery, "text" | "quitLaneId" | "sourceLaneIds">,
  agent: SwitchableProvider,
): boolean {
  return !(
    lead.lanes.some(
      (lane) =>
        lane.agent === agent && (quitLaneId === lane.id || sourceLaneIds?.includes(lane.id)),
    ) || matchesGeneratedReport(text, agent)
  );
}

/** Compatibility: seal pre-activation ACP work before publishing a writable runtime. */
export function parkAntigravityActivationWork(dataDir: string, session: SessionSummary): void {
  const database = openManagedLedger(dataDir, true)!;
  try {
    beginManagedLedgerWrite(database);
    database.exec(activationWorkTable);
    parkProviderWork(database, "antigravity", session, true);
    database.exec("COMMIT");
  } finally {
    database.close();
  }
}

export function initializeProviderWork(
  dataDir: string,
  store: { sessions: { get: SessionSummary }; close: () => void },
  environment: NodeJS.ProcessEnv,
) {
  if (!antigravityAcpEnabled(environment)) return;
  try {
    parkAntigravityActivationWork(dataDir, (id) => store.sessions.get(id));
  } catch (error) {
    store.close();
    throw error;
  }
}

function activationReportConflicts(leads: Lead[]): ReadonlySet<string> {
  const owned = new Set<string>();
  const conflicts = new Set<string>();
  for (const lead of leads) {
    for (const report of [
      ...(lead.reportDeliveries ?? []),
      ...(lead.providerParkedReports ?? []),
    ]) {
      for (const id of leadReportIdentityKeys(lead, report)) {
        if (owned.has(id)) conflicts.add(id);
        else owned.add(id);
      }
    }
  }
  return conflicts;
}

function settleActivationReport(
  db: DatabaseSync,
  lead: Lead,
  report: ReportDelivery,
  conflicts: ReadonlySet<string>,
  session: SessionSummary,
) {
  if (!awaitsProviderResume(report)) return true;
  const ownId = leadReportRequestId(report.reportId, lead);
  const target = report.verifyTarget ?? { sessionId: lead.sessionId, requestId: ownId };
  const exclusive = ![...leadReportIdentityKeys(lead, report)].some((id) => conflicts.has(id));
  const targetValid = typeof target.requestId === "string" && typeof target.sessionId === "string";
  const members = report.verifyTarget?.reportIds;
  const validMembers =
    members === undefined ||
    (Array.isArray(members) &&
      members[0] === report.reportId &&
      members.every((id) => typeof id === "string" && id.length > 0) &&
      new Set(members).size === members.length);
  const row = targetValid ? personalQueueClaim(db, target.requestId) : undefined;
  const evidence = receiptObject(row?.evidence ?? null);
  const result = receiptObject(row?.result ?? null);
  const submission = result?.queuedSubmission as { id?: unknown } | undefined;
  const withdrawn =
    targetValid &&
    agyReportHasWithdrawal(
      db,
      target.sessionId,
      target.requestId,
      typeof submission?.id === "string" ? submission.id : undefined,
    );
  if (
    exclusive &&
    !row &&
    !withdrawn &&
    !report.verifyTarget &&
    !report.attempted &&
    !report.failure &&
    !report.attempts
  )
    return true;
  const sameLead = target.sessionId === lead.sessionId;
  const scope: ControlAttemptScope = {
    requestId: target.requestId,
    sessionId: target.sessionId,
    deviceId: lead.deviceId,
    operation: evidence?.operation,
    executionMode: "antigravity-acp-managed",
  };
  const validEnvelope =
    row?.phase === "resolved" &&
    row.claim_version === 1 &&
    row.session_id === target.sessionId &&
    row.device_id === lead.deviceId &&
    (evidence?.operation === "send" || evidence?.operation === "queue-add") &&
    reportAttemptScopeMatches(evidence ?? undefined, result ?? undefined, {
      workspaceId: session(target.sessionId)?.workspace_id,
      createdAt: sameLead ? lead.createdAt : undefined,
    }) &&
    matchesHistoricalAgyReportCommand(
      evidence,
      result ?? undefined,
      { ...target, deviceId: lead.deviceId, fingerprint: row.fingerprint },
      report.text,
    );
  const proof =
    targetValid && validMembers && row
      ? workerReportAttemptProof(db, target.sessionId, target.requestId, report)
      : "missing";
  // A merged/renumbered transfer requires its original request-to-body relationship.
  const hasSingleReportIdentity =
    !report.verifyTarget || (target.requestId === report.reportId && members === undefined);
  const verdict = transitionAuthority({
    kind: "attempt",
    observations: [
      observeAttempt(result ?? undefined, evidence ?? undefined, scope, validEnvelope ? "P" : "M"),
    ],
    action: "handoff",
    facts: {
      ...permits,
      H:
        !exclusive || !validMembers || proof === "conflict"
          ? "X"
          : proof === "matches" || hasSingleReportIdentity
            ? "P"
            : "M",
    },
  }).verdict!;
  // An old lead's queue admission can still own this batch. Only the transfer
  // verifier can reconcile that queue; its acceptance alone does not settle delivery.
  if (!withdrawn && verdict === "accepted" && evidence?.operation === "send") return false;
  if (
    !withdrawn &&
    verdict === "replace" &&
    (evidence?.operation === "send" || evidence?.operation === "queue-add") &&
    !report.attempts
  )
    return true;
  report.failure = { phase: "confirmation", code: "legacy-outcome-unknown" };
  return true;
}

function hasActivationSendFingerprint(
  row: ReturnType<typeof personalQueueClaim>,
  scope: ControlAttemptScope,
  item: ClaudeHostWork,
  sessionId: string,
): boolean {
  if (!row) return false;
  const evidence = receiptObject(row.evidence);
  const result = receiptObject(row.result);
  const runtimeBootId = evidence?.runtimeBootId;
  const expectedRevision = evidence?.expectedRevision;
  if (
    typeof runtimeBootId !== "string" ||
    !runtimeBootId ||
    typeof expectedRevision !== "number" ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0 ||
    (result?.runtimeBootId !== undefined && result.runtimeBootId !== runtimeBootId)
  )
    return false;
  let input;
  try {
    input = assertQueuedAcpAttachments(item.input, item.requiresAttachments) ?? item.input;
  } catch {
    return false;
  }
  const request = queuedSendRequest(
    {
      sessionId,
      requestId: item.requestId,
      deviceId: item.deviceId,
      runtimeBootId,
      expectedRevision,
    },
    input,
  );
  return row.fingerprint === scheduledSendFingerprint(request, scope.executionMode);
}

function retireActivationQueue(
  db: DatabaseSync,
  queue: ClaudeHostState,
  key: string,
  id: string,
  workspaceId: string | undefined,
  unseen: ClaudeHostWork[],
) {
  queue.settledRequests ??= [];
  for (const item of unseen) {
    const row = personalQueueClaim(db, item.requestId);
    // A cold reservation is only eligible again if no command could have reached
    // ACP. Keep the old receipt and queue identity when using a new native attempt.
    const evidence = receiptObject(row?.evidence ?? null);
    const result =
      row?.phase === "resolved" &&
      row.claim_version === 1 &&
      row.session_id === id &&
      row.device_id === item.deviceId &&
      evidence?.operation === "send" &&
      evidence.executionMode === "antigravity-acp-managed" &&
      !!workspaceId &&
      evidence.workspaceId === workspaceId &&
      typeof row.result === "string"
        ? receiptObject(row.result)
        : null;
    const scope: ControlAttemptScope = {
      operation: "send",
      requestId: item.requestId,
      sessionId: id,
      deviceId: item.deviceId,
      executionMode: "antigravity-acp-managed",
      workspaceId,
    };
    const revision = evidence?.expectedRevision;
    const boot = evidence?.runtimeBootId;
    const hasEnvelope =
      revision !== undefined ||
      boot !== undefined ||
      result?.runtimeBootId !== undefined ||
      /^[a-f0-9]{64}$/.test(row?.fingerprint ?? "");
    const consistent = !hasEnvelope || hasActivationSendFingerprint(row, scope, item, id);
    // Compatibility: pre-activation receipts can omit the current request envelope.
    // Their associated receipt still needs a resolved, matching claim and no native counterevidence.
    const queueScope = {
      historicalSettlement: true as const,
      key,
      sessionId: id,
      workspaceId,
      executionMode: "antigravity-acp-managed",
    };
    const personalOriginVerified =
      typeof queueScope.workspaceId === "string" &&
      serialPersonalQueueIsVerified(db, queue.work, item, {
        ...queueScope,
        workspaceId: queueScope.workspaceId,
      });
    const nextId = replacementDispatchId(item.id, item.requestId);
    const observation = observeAttempt(
      result ?? undefined,
      evidence ?? undefined,
      scope,
      consistent ? "P" : "M",
    );
    const queuePrivateEvidence =
      typeof workspaceId === "string"
        ? readQueuePrivateEvidence(db, item, { ...queueScope, workspaceId })
        : undefined;
    const canReplace =
      observation.result !== "unwritten" ||
      (queuePrivateEvidence?.status === "verified" &&
        queuePrivateEvidence.latestAttempt === item.requestId &&
        typeof queueScope.workspaceId === "string" &&
        serialQueueReplacementIsVerifiable(db, queue.work, item, {
          ...queueScope,
          workspaceId: queueScope.workspaceId,
        }) &&
        queueIdsAvailable(db, [nextId]));
    const verdict = transitionAuthority({
      kind: "attempt",
      observations: [observation],
      action: "recover",
      facts: {
        ...permits,
        H: personalOriginVerified ? "P" : "X",
        G: item.dispatchedAt === undefined && !item.outcomeUnconfirmed ? "P" : "M",
      },
      proposalValid: canReplace,
    }).verdict!;
    if (
      verdict === "replace" ||
      (!row &&
        personalOriginVerified &&
        item.status === "pending" &&
        item.dispatchedAt === undefined &&
        !item.outcomeUnconfirmed)
    ) {
      requeueUnwrittenAttempt(item, verdict === "replace" ? nextId : false);
      item.requiresUpgradeResume = true;
      continue;
    }
    retireScheduleWork(queue, item, verdict === "accepted", { retainUnconfirmedInput: true });
  }
}

function buildParkedReportProposal(
  db: DatabaseSync,
  lead: Lead,
  agent: SwitchableProvider,
  session: SessionSummary,
  activation: boolean,
  assigned: Set<string>,
  reportConflicts: ReadonlySet<string>,
): boolean {
  const unconfirmedPending = lead.reason === "report-undelivered" && !lead.reportRetryable;
  const owner = session(lead.sessionId)?.agent === agent;
  const lanes = new Set(
    lead.lanes
      .filter((lane) => lane.agent === agent)
      .map((lane) => {
        assigned.add(lane.sessionId);
        return lane.id;
      }),
  );
  if (owner) assigned.add(lead.sessionId);
  const parkLead =
    owner && (!activation || !knowsActivationWork(db, "lead", lead.sessionId, lead.createdAt));
  if (parkLead && activation) recordActivationWork(db, "lead", lead.sessionId, lead.createdAt);
  const deliveryBelongs = (report: ReportDelivery) =>
    (belongsToProvider(report, lanes, agent) || (activation && owner)) &&
    (!activation ||
      !knowsActivationWork(db, "report", lead.sessionId, activationReportKey(report)));
  let retiredQuitReport = false;
  if (activation && lead.pendingQuitReports?.length) {
    lead.pendingQuitReports = lead.pendingQuitReports.filter((report) => {
      const delivery = { reportId: randomUUID(), quitLaneId: report.laneId, text: report.text };
      if (!deliveryBelongs(delivery)) return true;
      if (report.attempted) {
        retainReportTexts(lead, [report.text]);
        retiredQuitReport = true;
      } else (lead.reportDeliveries ??= []).push(delivery);
      return false;
    });
  }
  const pending = takeHeldReports(lead);
  if (activation && unconfirmedPending)
    for (const report of pending)
      if (deliveryBelongs(report))
        report.failure = { phase: "confirmation", code: "legacy-outcome-unknown" };
  const parked = [...(lead.reportDeliveries ?? []), ...pending].filter(deliveryBelongs);
  let settledParked = false;
  let needsReportResume = false;
  let recordedRetained = false;
  const retainedIds = new Set(
    lead.records
      ?.filter(({ kind, outcome }) => kind === "report-delivery" && outcome === "retained")
      .map(({ requestId }) => requestId),
  );
  const settle = (report: ReportDelivery) => {
    const keep = settleActivationReport(db, lead, report, reportConflicts, session);
    if (!keep) return false;
    if (awaitsProviderResume(report)) needsReportResume = true;
    else if (!retainedIds.has(report.reportId)) {
      lead.records ??= [];
      addLeadRecord(lead, "report-delivery", null, report.reportId, "retained", report.failure);
      retainedIds.add(report.reportId);
      recordedRetained = true;
    }
    return keep;
  };
  if (activation && lead.providerParkedReports?.length) {
    lead.providerParkedReports = lead.providerParkedReports.filter((report) => {
      if (!deliveryBelongs(report)) return true;
      const before = report.failure?.code;
      const keep = settle(report);
      settledParked ||= !keep || before !== report.failure?.code;
      return keep;
    });
  }
  const keep = activation ? parked.filter(settle) : parked;
  const pauseChanged =
    (parkLead || needsReportResume) &&
    lead.reason !== "authorization-changed" &&
    (!lead.paused || lead.reason !== "user-paused" || lead.resumeOnMessage === true);
  if (
    !(activation && parkLead) &&
    !parked.length &&
    !retiredQuitReport &&
    !settledParked &&
    !pauseChanged &&
    !recordedRetained
  )
    return false;
  if (pauseChanged) {
    lead.paused = true;
    lead.reason = "user-paused";
    delete lead.resumeOnMessage;
  }
  if (keep.length) (lead.providerParkedReports ??= []).push(...keep);
  lead.reportDeliveries = (lead.reportDeliveries ?? []).filter(
    (report) => !deliveryBelongs(report),
  );
  let retainedPending = false;
  for (const report of pending) {
    if (deliveryBelongs(report)) continue;
    // Changing an old pause reason must not bypass the registry's unconfirmed-report migration.
    if (unconfirmedPending && pauseChanged) {
      retainReportTexts(lead, [report.text]);
      retainedPending = true;
      continue;
    }
    lead.pendingReports.push(report.text);
    (lead.pendingReportParts ??= []).push(report.parts ?? null);
  }
  if (retiredQuitReport || retainedPending) {
    lead.records ??= [];
    addLeadRecord(lead, "report-delivery", null, null, "retained", {
      phase: "confirmation",
      code: "legacy-outcome-unknown",
    });
  }
  return true;
}

/** Called under the policy write lock. Changes only owned state, never the native session. */
export function parkProviderWork(
  db: DatabaseSync,
  agent: SwitchableProvider,
  session: SessionSummary,
  activation = false,
) {
  withQueueWriteAction(db, () => parkProviderWorkChanges(db, agent, session, activation));
}

function parkProviderWorkChanges(
  db: DatabaseSync,
  agent: SwitchableProvider,
  session: SessionSummary,
  activation: boolean,
) {
  const assigned = new Set<string>();
  const storedRows = hasTable(db, "orchestration_leads")
    ? (db.prepare("SELECT record FROM orchestration_leads").all() as { record: string }[])
    : [];
  const storedLeads = storedRows.map(({ record }) => JSON.parse(record) as Lead);
  // Claims refer to deliverable work. A transferred report's archived views are evidence,
  // and only its live ownership participates. Check before moving or settling any report.
  const reportConflicts = activation ? activationReportConflicts(storedLeads) : new Set<string>();
  for (const [index, previous] of storedLeads.entries()) {
    const lead = structuredClone(previous);
    const proposal = structuredClone(previous);
    const changed = buildParkedReportProposal(
      db,
      proposal,
      agent,
      session,
      activation,
      assigned,
      reportConflicts,
    );
    if (!changed) continue;
    const writes = ["report:provider:park-or-retain"];
    const sourceIdentity = [
      previous.sessionId,
      previous.createdAt,
      previous.revision,
      agent,
      activation,
    ];
    openLeadReportDraft(db, lead);
    const permit = authorizeReportSetEffect(
      db,
      lead,
      {
        action: "park",
        identity: "match",
        source: db.isTransaction ? "independent" : "missing",
        attempted: false,
        hasTarget: false,
        writeSet: writes,
      },
      sourceIdentity,
      proposal,
    );
    if (!permit) throw new Error("control-outcome-unconfirmed");
    commitLeadReportEffect(lead, "park", permit, () =>
      Object.assign(lead, proposal, { resumeOnMessage: proposal.resumeOnMessage }),
    );
    lead.revision++;
    saveLeadWithReportCommit(db, lead.sessionId, storedRows[index]!.record, lead, lead);
    syncLeadReportSubmitGate(db, lead.sessionId, lead);
  }
  const matches = (id: string) => assigned.has(id) || session(id)?.agent === agent;
  if (hasTable(db, "claude_host_states")) {
    const rows = db
      .prepare(
        "SELECT session_id,record FROM claude_host_states WHERE session_id>=? AND session_id<?",
      )
      .all(SERIAL_QUEUE_PREFIX, `${SERIAL_QUEUE_PREFIX}\uffff`) as StoredRow[];
    for (const { session_id, record } of rows) {
      const id = session_id.slice(SERIAL_QUEUE_PREFIX.length, session_id.lastIndexOf(":"));
      if (!matches(id)) continue;
      const queue = JSON.parse(record) as ClaudeHostState;
      const workspaceId = session(id)?.workspace_id;
      const scope = {
        key: session_id,
        sessionId: id,
        workspaceId: workspaceId ?? "",
        executionMode: serialQueueExecutionModes[agent],
      };
      const archived = (item: ClaudeHostWork) =>
        usesHeldAgyDrafts(scope) && !!workspaceId && isHeldAgyDraft(db, queue.work, item, scope);
      const unseen = queue.work.filter(
        (item) =>
          active(item) &&
          !archived(item) &&
          (!activation || !knowsActivationWork(db, "queue", session_id, activationQueueKey(item))),
      );
      if (!unseen.length) continue;
      const needsPause = !queue.paused || queue.reason === "usage-limit";
      if (!activation && !needsPause && !unseen.some(({ status }) => status === "claimed"))
        continue;
      if (needsPause) {
        queue.paused = true;
        queue.reason = "user-paused";
      }
      // A native dispatch already recorded in the ledger must still settle on its own receipt.
      if (activation) {
        const previousReason = queue.reason;
        for (const item of unseen)
          recordActivationWork(db, "queue", session_id, activationQueueKey(item));
        // An exact legacy draft may enter archival custody on first activation.
        // Keep its original status so it remains visible and explicitly disposable.
        const actionable = unseen.filter((item) => !archived(item));
        retireActivationQueue(db, queue, session_id, id, workspaceId, actionable);
        queue.reason = previousReason;
      } else for (const item of queue.work) if (item.status === "claimed") item.status = "pending";
      queue.revision++;
      commitQueueStoreChange(
        db,
        session_id,
        record,
        queue,
        activation
          ? { action: "activate", itemIds: new Set(unseen.map(({ id }) => id)) }
          : { action: "pause" },
      );
    }
  }
  if (hasTable(db, "managed_usage_limits")) {
    const rows = db
      .prepare("SELECT session_id,record FROM managed_usage_limits")
      .all() as StoredRow[];
    const update = db.prepare("UPDATE managed_usage_limits SET record=? WHERE session_id=?");
    for (const { session_id, record } of rows) {
      if (!matches(session_id)) continue;
      const hold = JSON.parse(record) as UsageLimit;
      if (hold.continueAt === null) continue;
      update.run(JSON.stringify({ ...hold, continueAt: null, manual: "cancelled" }), session_id);
    }
  }
}
