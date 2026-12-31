import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CONVERSATION_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  REMOTE_CAPABILITIES,
  REMOTE_CONTRACT_VERSION,
  REMOTE_CONVERSATION_BLOCK_IDENTITY_CONTRACT,
  REMOTE_CONVERSATION_EVENTS,
  REMOTE_CONVERSATION_INPUT_CORRELATION,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ERROR_RETRY_POLICIES,
  REMOTE_FEATURE_VERSIONS,
  REMOTE_LEGACY_CODEX,
  REMOTE_MANAGED_ACTION_OPERATIONS,
  REMOTE_MODEL_AVAILABILITY_CONTRACT,
  REMOTE_NOTIFICATION_POLICY_CONTRACT,
  REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT,
  REMOTE_PROJECT_AGENT_RESUME_GUARD_CONTRACT,
  REMOTE_PROJECT_AGENT_OVERVIEW_CONTRACT,
  REMOTE_PROJECT_AGENT_TEAM_TEMPLATE_CONTRACT,
  REMOTE_PROJECT_AGENT_TRANSFER_CONTRACT,
  REMOTE_PROJECT_AGENT_REVIEWS_CONTRACT,
  REMOTE_USER_TODO_CONTRACT,
  REMOTE_READ_STATE_UPDATE_CONTRACT,
  REMOTE_RECEIPT_ROUTE,
  REMOTE_REQUEST_PATH,
  REMOTE_ROUTE,
  REMOTE_ROUTE_BASE,
  REMOTE_ROUTE_SPECS,
  REMOTE_SENT_ATTACHMENT_CONTRACT,
  REMOTE_SEND_QUEUE_CONTRACT,
  REMOTE_SEND_SCOPE_CONTRACT,
  REMOTE_SESSION_ACTIVITIES_CONTRACT,
  REMOTE_SESSION_HISTORY_PROJECTION_CONTRACT,
  REMOTE_SESSION_QUESTION_CONTRACT,
  REMOTE_SESSION_STATE_CONTRACT,
  REMOTE_VERSIONS,
  REMOTE_WORKER_DISPATCH_CONTRACT,
  REMOTE_WORKER_REPORT_CONTRACT,
  REMOTE_WORKER_ROLE_CONTRACT,
  SESSION_HISTORY_LIMITS,
  SESSION_MESSAGE_LIMITS,
  parseSendScope,
  parseSessionState,
  type ConversationBlockIdentity,
  type ProjectAgentNotice,
  type ProjectAgentProtectedResumeInput,
  type ProjectAgentResumeGuard,
  type QueuedSendAck,
  type SendQueueRequestFields,
  type RemoteErrorRetry,
  type SessionQuestionReplyFields,
  type SessionState,
  type UserTodoHistoryPage,
  type UserTodoMutationRequest,
  type UserTodoMutationResult,
  type WorkerReportView,
} from "../src/generated/remote-contract.ts";
import { checkContractSchemaRefs } from "../scripts/check-contract-schema-refs.mjs";
import { checkRemoteErrorRetry } from "../scripts/check-remote-error-retry.mjs";
import type { ConversationQuestionnaire } from "../src/conversation-tools.ts";
import { SESSION_ATTACHMENT_RASTER_TYPES } from "../src/session-attachments.ts";
import type { SessionActivity } from "../src/session-providers.ts";
import type {
  ProjectAgentAssignmentOptions,
  ProjectAgentAssignWorkersInput,
} from "../src/project-agent-eligibility.ts";
import type { SessionInteractionQuestion } from "../src/session-interactions.ts";
import type {
  ConversationEvent,
  ConversationEventPage,
} from "../../web-client/src/conversation-event.ts";
import type {
  Access,
  ControlReceipt,
  Live,
  ManagedOptions,
  ProjectAgentState,
  SessionCapabilities,
  SessionActionBody,
  SessionActionResult,
  SessionQueue,
  SessionSettings,
  UploadedAttachment,
} from "../../web-client/src/index.ts";
import type { ConversationTaskSummary } from "../../web-client/src/task-summary.ts";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/remote-contract.json", import.meta.url), "utf8"),
);

test("negotiates protected delegation operations and preserves the displayed pause witness", () => {
  const contract = REMOTE_PROJECT_AGENT_RESUME_GUARD_CONTRACT;
  const access: Pick<Access, "projectAgentResumeGuardVersion"> =
    fixture.access.approvedWithProjectAgentResumeGuard;
  const accessField = REMOTE_CAPABILITIES.access.projectAgentResumeGuardVersion;
  assert.equal(access[accessField], REMOTE_FEATURE_VERSIONS.projectAgentResumeGuardVersion);
  assert.equal(fixture.access.approved[accessField], undefined);
  assert.ok(REMOTE_CAPABILITIES.runtime.includes(contract.runtimeCapability));

  const example: {
    status: {
      resumeGuardVersion: 1;
      lead: { sessionId: string; resumeGuard: ProjectAgentResumeGuard };
    };
    resume: ProjectAgentProtectedResumeInput;
    conflict: { error: typeof REMOTE_ERROR_CODES.staleState };
  } = fixture.projectAgentResumeGuard;
  const guard = example.status.lead[contract.guardField];
  assert.equal(example.status[contract.statusField], guard.version);
  assert.match(guard.pauseId, new RegExp(contract.proof.properties.pauseId.pattern));
  assert.match(guard.context, new RegExp(contract.proof.properties.context.pattern));
  assert.equal(
    contract.input.properties.expectedPauseId.pattern,
    contract.proof.properties.pauseId.pattern,
  );
  assert.equal(
    contract.input.properties.expectedContext.pattern,
    contract.proof.properties.context.pattern,
  );
  assert.deepEqual(contract.input.properties.operation.enum, [
    contract.resumeOperation,
    contract.reauthorizeOperation,
  ]);
  assert.deepEqual(example.resume, {
    sessionId: example.status.lead.sessionId,
    operation: contract.resumeOperation,
    expectedPauseId: guard.pauseId,
    expectedContext: guard.context,
  });
  assert.equal(example.conflict.error, contract.staleRefusal);
  assert.equal(REMOTE_ERROR_CONTRACT.staleState.http.status, 409);
  assert.equal(REMOTE_ERROR_CONTRACT.staleState.ipc.field, "error");
});

test("only host queues with the declared stop behavior opt into the P31 controls", () => {
  const samples = JSON.parse(
    readFileSync(new URL("./fixtures/queue-pause-on-person-stop.json", import.meta.url), "utf8"),
  ) as {
    runningHostQueue: SessionCapabilities;
    stoppedHostQueue: {
      capabilities: SessionCapabilities;
      queue: { paused: boolean; requiresResume: boolean; reason: string };
    };
    unconfirmedHostQueue: {
      capabilities: SessionCapabilities;
      queue: { paused: boolean; requiresResume: boolean; reason: string };
    };
    olderHost: SessionCapabilities;
    unsupportedMode: SessionCapabilities;
  };
  const key = REMOTE_CAPABILITIES.session.stopPausesQueue;
  assert.equal(samples.runningHostQueue.features[key]?.available, true);
  assert.equal(samples.runningHostQueue.features["queue-resume"]?.available, false);
  assert.equal(samples.stoppedHostQueue.capabilities.features[key]?.available, true);
  assert.equal(samples.stoppedHostQueue.capabilities.features["queue-resume"]?.available, true);
  assert.equal(samples.stoppedHostQueue.queue.paused, true);
  assert.equal(samples.stoppedHostQueue.queue.requiresResume, true);
  assert.equal(samples.stoppedHostQueue.queue.reason, "cancelled");
  assert.equal(samples.unconfirmedHostQueue.capabilities.features[key]?.available, true);
  assert.equal(samples.unconfirmedHostQueue.queue.paused, true);
  assert.equal(
    samples.unconfirmedHostQueue.capabilities.features["queue-resume"]?.available,
    false,
  );
  assert.equal(samples.olderHost.features[key], undefined);
  assert.equal(samples.olderHost.features["queue-pause"]?.available, true);
  assert.equal(samples.unsupportedMode.features[key], undefined);
});

test("ACP queues declare attachment kinds separately from upload and direct send", () => {
  const { filesOnly, imageOnly, olderHost } = JSON.parse(
    readFileSync(new URL("./fixtures/acp-queue-attachments.json", import.meta.url), "utf8"),
  ) as {
    filesOnly: {
      capabilities: SessionCapabilities;
      uploads: Pick<UploadedAttachment, "id" | "mime">[];
      queueAdd: SessionActionBody & { operation: "queue-add" };
      queue: SessionQueue;
    };
    imageOnly: SessionCapabilities;
    olderHost: SessionCapabilities;
  };
  const { capabilities, uploads, queueAdd, queue } = filesOnly;
  assert.equal(queueAdd.operation, "queue-add");
  assert.equal(olderHost.features.attachments?.available, true);
  assert.deepEqual(olderHost.features.attachments?.attachmentKinds, { image: true, files: true });
  assert.deepEqual(olderHost.features[queueAdd.operation], { available: true });

  for (const [sample, kinds] of [
    [capabilities, { image: false, files: true }],
    [imageOnly, { image: true, files: false }],
  ] as const) {
    assert.equal(sample.status, "running");
    assert.equal(sample.features.send?.available, false);
    const feature = { available: true, attachmentKinds: kinds };
    assert.deepEqual(sample.features.attachments, feature);
    assert.deepEqual(sample.features[queueAdd.operation], feature);
  }
  assert.equal(queueAdd.sessionId, capabilities.sessionId);
  assert.equal(queue.sessionId, queueAdd.sessionId);
  assert.deepEqual(
    queueAdd.attachmentIds,
    uploads.map(({ id }) => id),
  );
  assert.deepEqual(
    uploads.map(({ mime }) => SESSION_ATTACHMENT_RASTER_TYPES.includes(mime)),
    [true, false],
  );
  assert.equal(queue.data.length, 1);
  const { id, ...preview } = queue.data[0]!;
  assert.ok(id && !queueAdd.attachmentIds.includes(id));
  assert.deepEqual(preview, {
    status: "pending",
    text: queueAdd.text,
    hasAttachments: true,
    actions: {
      update: { available: false, reason: REMOTE_ERROR_CODES.queueItemUnavailableDetail },
      delete: { available: true },
    },
  });
});

test("session activity samples separate host order and stable panel grouping", () => {
  const samples = JSON.parse(
    readFileSync(new URL("./fixtures/session-activities.json", import.meta.url), "utf8"),
  ) as Record<
    "legacy" | "legacyWithActivities" | "clear" | "claude-code" | "codex" | "deepseek-harness",
    { live: Live }
  > & {
    "claude-code": { panelOrder: string[] };
    statePatches: { type: "state"; payload: Partial<Live> }[];
  };
  const contract = REMOTE_SESSION_ACTIVITIES_CONTRACT;
  const {
    container,
    field,
    legacyField,
    optional,
    kinds,
    activeStatuses,
    finishedStatuses,
    unprovenStatus,
  } = contract;
  const active = new Set<SessionActivity["status"]>(activeStatuses);
  const statuses = new Set<SessionActivity["status"]>([
    ...activeStatuses,
    ...finishedStatuses,
    unprovenStatus,
  ]);
  assert.equal(container, "live");
  assert.equal(field, "activities");
  assert.equal(optional, true);
  assert.equal(Object.hasOwn(samples.legacy[container], field), false);
  assert.equal(samples.legacy.live[legacyField]?.sessionId, samples.legacy.live.sessionId);
  assert.deepEqual(
    samples.legacy.live[legacyField]?.agents.map(({ readable }) => readable),
    [true, false],
  );
  assert.equal(samples.legacyWithActivities.live[field]?.[0]?.startedAt, null);
  assert.ok(samples.legacyWithActivities.live[legacyField]?.agents.length);
  assert.equal(Object.hasOwn(samples.statePatches[0]!.payload, field), false);
  assert.deepEqual(samples.statePatches[1]!.payload[field], []);
  assert.deepEqual(samples.clear[container][field], []);
  assert.equal(samples.clear.live.sessionId, samples["claude-code"].live.sessionId);
  assert.ok(samples.clear.live.revision > samples["claude-code"].live.revision);

  for (const agent of ["claude-code", "codex", "deepseek-harness"] as const) {
    const activities = samples[agent][container][field];
    assert.ok(activities?.length, agent);
    assert.equal(new Set(activities.map(({ id }) => id)).size, activities.length, agent);
    let previous = { running: true, time: Infinity };
    for (const { kind, id, title, status, startedAt, endedAt, childId } of activities) {
      assert.ok(id && kinds.includes(kind), agent);
      assert.equal(title.trim(), title, agent);
      assert.ok(statuses.has(status), status);
      if (childId !== undefined) assert.equal(kind, "subagent");
      const running = active.has(status);
      const time = Date.parse(endedAt ?? startedAt ?? "");
      assert.ok(previous.running || !running, agent);
      if (running === previous.running)
        assert.ok((Number.isNaN(time) ? -Infinity : time) <= previous.time, agent);
      previous = { running, time: Number.isNaN(time) ? -Infinity : time };
    }
  }

  const claude = samples["claude-code"].live.activities!;
  assert.deepEqual(
    claude.map(({ kind, title, status }) => [kind, title, status]),
    [
      ["background-task", "pnpm test", "running"],
      ["subagent", "Review test evidence", "running"],
      ["subagent", "Explore", "failed"],
      ["background-task", "Build index", "completed"],
      ["subagent", "Compare the two plans", "completed"],
      ["subagent", contract.unnamedTitle, unprovenStatus],
    ],
  );
  const hostOrder = claude.map(({ id }) => id);
  const { panelOrder } = samples["claude-code"];
  assert.notDeepEqual(panelOrder, hostOrder);
  assert.deepEqual(
    panelOrder,
    [
      ...claude.filter(({ kind }) => kind === "subagent"),
      ...claude.filter(({ kind }) => kind !== "subagent"),
    ].map(({ id }) => id),
  );
  assert.equal(claude.at(-1)?.childId, undefined);
  const [first, second] = samples.codex.live.activities!;
  assert.ok(first && second);
  assert.equal(first.title, second.title);
  assert.notEqual(first.id, second.id);
  const dsh = samples["deepseek-harness"].live.activities!;
  assert.equal(dsh.at(-1)?.title, contract.unnamedTitle);
  assert.equal(dsh.at(-1)?.status, unprovenStatus);
  assert.equal(dsh[0]?.endedAt, undefined);
});

const teamFixture = JSON.parse(
  readFileSync(new URL("./fixtures/project-agent-team-template.json", import.meta.url), "utf8"),
);

test("team templates negotiate independently from existing Worker assignment", () => {
  const contract = REMOTE_PROJECT_AGENT_TEAM_TEMPLATE_CONTRACT;
  const key = REMOTE_CAPABILITIES.access.projectAgentTeamTemplateVersion;
  assert.ok(contract.optional);
  assert.equal(
    teamFixture.capableHost[key],
    REMOTE_FEATURE_VERSIONS.projectAgentTeamTemplateVersion,
  );
  assert.equal(Object.hasOwn(teamFixture.oldHost.access, key), false);
  const { [contract.overviewField]: team, ...lead } = teamFixture.freeOverview.lead;
  assert.deepEqual(lead, teamFixture.oldHost.overview.lead);
  assert.deepEqual(team, { revision: 0, teamRevision: 0, templateId: null, positions: [] });
  assert.equal(teamFixture.readQuery.operation, contract.readOperation);
  for (const input of [teamFixture.assignExisting, teamFixture.assignNewSession]) {
    assert.equal(input.operation, REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT.assignOperation);
    assert.equal(input.workers.length, 1);
    assert.equal(input[contract.assignmentField].positionId, "pos-qa");
    assert.equal(Object.hasOwn(input, "model"), false);
  }
  assert.equal(teamFixture.saveTier.operation, contract.saveOperation);
  assert.equal(teamFixture.setCover.operation, contract.coverOperation);
  assert.ok(
    teamFixture.saveTier.confirmedRemovals.every(({ sessionId, positionId }) =>
      teamFixture.configuredOverview.lead.team.positions.some(
        (position) => position.sessionId === sessionId && position.positionId === positionId,
      ),
    ),
  );
});

test("peer history uses shared message, page and controller cache budgets", () => {
  assert.equal(SESSION_MESSAGE_LIMITS.bytes, 640 * 1024);
  assert.equal(SESSION_HISTORY_LIMITS.pageBytes, 2 * 1024 * 1024);
  assert.equal(SESSION_HISTORY_LIMITS.cacheBytes, 32 * 1024 * 1024);
});

const historyProjection = JSON.parse(
  readFileSync(new URL("./fixtures/history-projection.json", import.meta.url), "utf8"),
);
const historyProjectionContract = REMOTE_SESSION_HISTORY_PROJECTION_CONTRACT;

test("history projections use independent opt-in capabilities and reserve read-only routes", () => {
  const { outline, summary } = historyProjectionContract;
  for (const route of [outline, summary]) {
    assert.equal(route.method, "GET");
    assert.equal(route.lan, true);
    assert.equal(REMOTE_CAPABILITIES.access[route.capability], route.capability);
    assert.equal(historyProjection.legacyAccess[route.capability], undefined);
    assert.equal(historyProjection.capableAccess[route.capability], true);
    assert.equal(Reflect.has(REMOTE_ROUTE_SPECS.GET, route.path), false);
    assert.equal(Reflect.has(REMOTE_ROUTE_SPECS.POST, route.path), false);
  }
  assert.deepEqual(Object.keys(historyProjection.features), [
    outline.feature,
    ...Object.values(summary.features),
  ]);
  assert.equal(outline.path, "/history/outline");
  assert.equal(summary.path, "/history/summary");
});

test("history outline keeps an issued jump cursor valid across append and uses the existing history queries", () => {
  const { outline, outlineAfterAppend, summary, parentJump, childJump } = historyProjection;
  const row = outline.response.items[0];
  const anchor = summary.response.changes.rows[0].fileRows[0].anchor;
  assert.equal(outline.response.complete, false);
  assert.equal(outlineAfterAppend.complete, true);
  assert.notEqual(outline.response.historyVersion, outlineAfterAppend.historyVersion);
  assert.deepEqual(outlineAfterAppend.items[0], row);
  assert.notEqual(outline.response.nextCursor, row.pageCursor);
  for (const { userPreview, assistantPreview, pageCursor } of outlineAfterAppend.items) {
    for (const [preview, limit] of [
      [userPreview, historyProjectionContract.outline.userPreview],
      [assistantPreview, historyProjectionContract.outline.assistantPreview],
    ] as const) {
      if (preview === undefined) continue;
      assert.ok([...preview].length <= limit.characters);
      assert.ok(preview.split("\n").length <= limit.lines);
    }
    assert.ok(pageCursor.startsWith(historyProjectionContract.jumpCursorPrefix));
    assert.ok(Buffer.byteLength(pageCursor) <= historyProjectionContract.cursorBytes);
  }
  assert.equal(parentJump.path, REMOTE_ROUTE.events);
  assert.deepEqual(parentJump.query, {
    sessionId: outline.request.sessionId,
    cursor: row.pageCursor,
  });
  assert.ok(parentJump.response.events.some(({ id }) => id === row.eventId));
  assert.equal(childJump.path, REMOTE_ROUTE.subagentEvents);
  assert.deepEqual(childJump.query, {
    sessionId: anchor.sessionId,
    subagentId: anchor.subagentId,
    cursor: anchor.pageCursor,
  });
  assert.ok(childJump.response.events.some(({ id }) => id === anchor.eventId));
});

test("history outline represents the same group of reports as its event page", () => {
  const { outlineAfterAppend, reportJump } = historyProjection;
  const report = outlineAfterAppend.items.find(({ kind }) => kind === "report");
  assert.equal(reportJump.path, REMOTE_ROUTE.events);
  assert.equal(reportJump.query.cursor, report.pageCursor);
  const event = reportJump.response.events.find(({ id }) => id === report.eventId);
  const parts = event.worker_reports.parts;
  const { workerName, kind, requiresUser, outcome } = parts[2];
  assert.equal(workerName, "Worker C");
  assert.deepEqual(report.report, {
    workerName,
    kind,
    requiresUser,
    ...(outcome && { outcome }),
    count: parts.length,
  });
  assert.equal(report.userPreview, undefined);
});

test("history sources resolve only the indexed image through their event page", () => {
  const { outlineAfterAppend, summary, imageJump, unavailableImageReferences } = historyProjection;
  const image = summary.response.sources.rows.find(({ kind }) => kind === "image");
  const row = outlineAfterAppend.items.find(({ eventId }) => eventId === image.anchor.eventId);
  assert.equal(row.userPreview, "screenshot.png");
  assert.equal(image.title, "");
  assert.equal(image.imageId, undefined);
  assert.deepEqual(imageJump.query, { sessionId: image.anchor.sessionId, cursor: row.pageCursor });
  const event = imageJump.response.events.find(({ id }) => id === image.anchor.eventId);
  assert.equal(image.imageIndex, 1);
  assert.equal(
    event.images[image.imageIndex].id,
    "session-image-v1-18c19ecb-0833-46d1-a97f-cbb29f9a1322",
  );
  for (const { imageIndex, images } of unavailableImageReferences) {
    assert.ok(images[0].id);
    assert.equal(images[imageIndex]?.id, undefined);
  }
});

test("history summary distinguishes groups outside Git and missing worktrees with deletion counts", () => {
  const { summary, changesWithDeletedFiles } = historyProjection;
  const { changes } = changesWithDeletedFiles;
  const [outside, missing] = changes.rows;
  assert.deepEqual(
    changes.rows.map(({ rootStatus }) => rootStatus),
    historyProjectionContract.summary.rootStatuses,
  );
  assert.equal(outside.root, "");
  assert.equal(outside.branch, null);
  assert.deepEqual([outside.files, outside.added, outside.removed], [1, 0, 0]);
  assert.ok(missing.root && missing.branch);
  assert.deepEqual([missing.files, missing.added, missing.removed], [1, 0, 12]);
  assert.ok(
    missing.fileRows[0].anchor.pageCursor.startsWith(historyProjectionContract.jumpCursorPrefix),
  );
  for (const group of changes.rows) {
    assert.equal(group.files, group.fileRows.length);
    assert.deepEqual(
      group.fileRows.map(({ deleted, added, removed }) => [deleted, added, removed]),
      [[true, group.added, group.removed]],
    );
  }
  assert.equal(changes.total, 2);
  assert.equal(summary.response.changes.rows[0].rootStatus, undefined);
  assert.equal(summary.response.changes.rows[0].fileRows[0].deleted, undefined);
});

test("history summary pages keep group totals and distinguish coverage warnings from route errors", () => {
  const { summary, changesNextPage, partiallyAvailable, antigravityWithoutAcp } = historyProjection;
  const first = summary.response;
  const next = changesNextPage.response;
  assert.equal(changesNextPage.request.section, "changes");
  assert.equal(changesNextPage.request.cursor, first.changes.nextCursor);
  assert.equal(first.historyVersion, next.historyVersion);
  assert.equal(next.sources, undefined);
  assert.equal(next.changes.nextCursor, null);
  const [{ fileRows, ...group }] = first.changes.rows;
  const [{ fileRows: moreFiles, ...nextGroup }] = next.changes.rows;
  assert.deepEqual(group, nextGroup);
  const files = [...fileRows, ...moreFiles];
  assert.equal(fileRows[0].sessions.length, 2);
  assert.equal(new Set(files.map(({ path }) => path)).size, first.changes.total);
  assert.equal(
    files.reduce((sum, file) => sum + file.added, 0),
    group.added,
  );
  assert.equal(
    files.reduce((sum, file) => sum + file.removed, 0),
    group.removed,
  );
  assert.deepEqual(
    first.sources.rows.map(({ kind }) => kind),
    historyProjectionContract.summary.sourceKinds,
  );
  for (const page of [first, next, partiallyAvailable]) {
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= SESSION_HISTORY_LIMITS.pageBytes);
    assert.ok(
      page.warnings.every((warning: string) =>
        historyProjectionContract.warnings.some((registered) => registered === warning),
      ),
    );
  }
  assert.deepEqual(partiallyAvailable.sources, {
    available: false,
    reason: REMOTE_ERROR_CODES.historyProjectionUnavailable,
    total: 0,
    rows: [],
    nextCursor: null,
  });
  assert.equal(
    historyProjectionContract.unavailableError,
    REMOTE_ERROR_CODES.historyProjectionUnavailable,
  );
  assert.equal(
    antigravityWithoutAcp.status,
    REMOTE_ERROR_CONTRACT.historyProjectionUnavailable.http.status,
  );
  assert.equal(antigravityWithoutAcp.body.error, historyProjectionContract.unavailableError);
  assert.equal(historyProjectionContract.staleError, REMOTE_ERROR_CODES.historySourceStale);
  for (const result of [
    historyProjection.stalePage,
    historyProjection.staleJumpAfterBranchSwitch,
    historyProjection.staleJumpAfterRestart,
  ]) {
    assert.equal(result.status, REMOTE_ERROR_CONTRACT.historySourceStale.http.status);
    assert.equal(result.body.error, historyProjectionContract.staleError);
  }
});

test("history jump examples distinguish a stale signed cursor from malformed input", () => {
  const { parentJump, staleJumpAfterRestart, invalidJumpFormat } = historyProjection;
  assert.deepEqual(staleJumpAfterRestart.query, parentJump.query);
  assert.ok(invalidJumpFormat.query.cursor.startsWith(historyProjectionContract.jumpCursorPrefix));
  assert.equal(invalidJumpFormat.status, REMOTE_ERROR_CONTRACT.invalidCursor.http.status);
  assert.equal(invalidJumpFormat.body.error, REMOTE_ERROR_CODES.invalidCursor);
});

type SessionStateSample = {
  access: { status: string; sessionStateVersion?: 1; sessionStateProviders?: string[] };
  live: { status: string; sendEnabled: boolean; state?: unknown };
};

const sessionStateSamples = JSON.parse(
  readFileSync(new URL("./fixtures/session-state.json", import.meta.url), "utf8"),
) as Record<
  | "legacy"
  | "managedWorker"
  | "unconfirmedSettings"
  | "terminalWaitingForSendAck"
  | "workspaceMismatchWithFork"
  | "writerCleanupUnconfirmed"
  | "writerCleanupHostRestartWithFork"
  | "writerCleanupHostRestartOnly",
  SessionStateSample
>;

test("shared live examples preserve the legacy payload and opt into a closed session state", () => {
  const samples = sessionStateSamples;
  const { container, field, optional, capability, providerCoverage } =
    REMOTE_SESSION_STATE_CONTRACT;
  assert.equal(container, "live");
  assert.equal(optional, true);
  assert.equal(capability, REMOTE_CAPABILITIES.access.sessionStateVersion);
  assert.equal(providerCoverage, REMOTE_CAPABILITIES.access.sessionStateProviders);
  assert.equal(samples.legacy.access[capability], undefined);
  assert.equal(samples.legacy[container][field], undefined);
  assert.equal(samples.legacy.live.sendEnabled, true);
  for (const [key, sample] of Object.entries(samples)) {
    if (key === "legacy") continue;
    assert.equal(sample.access[capability], REMOTE_FEATURE_VERSIONS[capability]);
    assert.deepEqual(sample.access[providerCoverage], ["claude-code"]);
    assert.ok(parseSessionState(sample[container][field]), key);
  }

  const worker = parseSessionState(samples.managedWorker.live.state)!;
  assert.deepEqual(worker.role, { kind: "worker", leadId: "opaque-lead-id" });
  assert.deepEqual(worker.lease, { state: "held", reason: null });
  assert.equal(worker.modelEntry, "agentkib");

  const unconfirmed = parseSessionState(samples.unconfirmedSettings.live.state)!;
  assert.equal(unconfirmed.turn.phase, "idle");
  assert.equal(unconfirmed.controls.send.state, "enabled");
  assert.equal(unconfirmed.controls.assign.state, "enabled");
  assert.deepEqual(unconfirmed.controls.settings, { state: "enabled" });
  assert.deepEqual(unconfirmed.reconciliation, { phase: "unconfirmed" });
  assert.equal(Object.hasOwn(unconfirmed.controls, "reconcile"), false);

  const terminal = parseSessionState(samples.terminalWaitingForSendAck.live.state)!;
  assert.equal(terminal.turn.phase, "idle");
  assert.deepEqual(terminal.reconciliation, { phase: "reconciling" });
  assert.deepEqual(terminal.controls.send, {
    state: "disabled",
    reason: "awaiting-send-ack",
    recoveries: [{ kind: "automatic", signal: "control-readiness" }],
  });

  const mismatch = parseSessionState(samples.workspaceMismatchWithFork.live.state)!;
  assert.deepEqual(mismatch.controls.send, {
    state: "disabled",
    reason: "handover-workspace-mismatch",
    recoveries: [{ kind: "terminal" }, { kind: "action", action: "fork" }],
  });
  assert.equal(mismatch.controls.fork.state, "enabled");

  const cleanup = parseSessionState(samples.writerCleanupUnconfirmed.live.state)!;
  assert.equal(cleanup.reconciliation, null);
  assert.deepEqual(cleanup.controls.send, {
    state: "disabled",
    reason: "writer-unconfirmed",
    recoveries: [
      { kind: "action", action: "end-process" },
      { kind: "action", action: "fork" },
    ],
  });
  for (const [sample, mayFork] of [
    [samples.writerCleanupHostRestartWithFork, true],
    [samples.writerCleanupHostRestartOnly, false],
  ] as const) {
    const state = parseSessionState(sample.live.state)!;
    assert.deepEqual(state.controls.send, {
      state: "disabled",
      reason: "writer-unconfirmed",
      recoveries: [
        ...(mayFork ? [{ kind: "action", action: "fork" }] : []),
        { kind: "automatic", signal: "host-restart" },
      ],
    });
    assert.equal(state.controls.fork.state, mayFork ? "enabled" : "disabled");
  }
});

test("skips future recovery choices without hiding the state or enabling a control", () => {
  const samples = JSON.parse(
    readFileSync(
      new URL("./fixtures/session-state-future-recoveries.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, { send: object; expected: object[] }>;
  const worker = parseSessionState(sessionStateSamples.managedWorker.live.state)!;
  for (const [name, { send, expected }] of Object.entries(samples)) {
    const input = { ...worker, controls: { ...worker.controls, send } };
    const snapshot = structuredClone(input);
    const parsed = parseSessionState(input);
    assert.deepEqual(
      parsed,
      { ...worker, controls: { ...worker.controls, send: { ...send, recoveries: expected } } },
      name,
    );
    assert.deepEqual(input, snapshot, name);
  }
});

test("rejects malformed session state combinations from the shared TS and Dart fixtures", () => {
  const invalid = JSON.parse(
    readFileSync(new URL("./fixtures/session-state-invalid.json", import.meta.url), "utf8"),
  ) as Record<string, Partial<Omit<SessionState, "controls">> & { controls?: object }>;
  const worker = parseSessionState(sessionStateSamples.managedWorker.live.state)!;
  for (const [name, fields] of Object.entries(invalid)) {
    assert.equal(
      parseSessionState({
        ...worker,
        ...fields,
        controls: { ...worker.controls, ...fields.controls },
      }),
      null,
      name,
    );
  }
});

test("shared event examples cover the optional Worker report contract", () => {
  const samples = JSON.parse(
    readFileSync(new URL("./fixtures/worker-reports.json", import.meta.url), "utf8"),
  ) as {
    events: Array<{ id: string; kind: string; content: string; worker_reports?: WorkerReportView }>;
  };
  const { schema, field, eventKind, optional } = REMOTE_WORKER_REPORT_CONTRACT;
  const { WorkerReportKind, WorkerReportPart, WorkerReportWaitingItem } = schema.$defs;
  assert.equal(optional, true);
  assert.equal(field, "worker_reports");
  const covered = new Set<string>();
  const deliveries = new Set<string>();
  for (const event of samples.events) {
    const report = event[field];
    if (!report) {
      assert.equal(event.id, "message-without-delivery");
      continue;
    }
    assert.equal(event.kind, eventKind);
    assert.ok(!deliveries.has(report.reportId));
    deliveries.add(report.reportId);
    assert.ok(report.parts.length >= schema.properties.parts.minItems);
    assert.doesNotMatch(JSON.stringify(report), /\[AgentKib report(?:\]| ID:)|Use worker_read/);
    for (const part of report.parts) {
      covered.add(part.kind);
      for (const key of WorkerReportPart.required) assert.ok(key in part, `${event.id}.${key}`);
      assert.equal(typeof part.requiresUser, "boolean");
      assert.ok(Number.isFinite(Date.parse(part.occurredAt)));
      if (part.durationMs !== undefined)
        assert.ok(Number.isSafeInteger(part.durationMs) && part.durationMs >= 0);
      for (const item of part.waitingItems ?? [])
        assert.ok(WorkerReportWaitingItem.properties.kind.enum.includes(item.kind));
    }
  }
  assert.deepEqual([...covered].sort(), [...WorkerReportKind.enum].sort());
  const batch = samples.events.find(({ id }) => id === "batch-mixed")?.[field];
  assert.ok(batch?.omittedDetails);
  assert.ok(batch.parts.length > 1 && batch.parts.some(({ requiresUser }) => requiresUser));
  assert.ok(
    samples.events
      .find(({ id }) => id === "turn-ended-completed")
      ?.content.includes("[AgentKib report ID:"),
  );
  assert.ok(samples.events.some((event) => !Object.hasOwn(event, field)));
  const withRole = samples.events.find(({ id }) => id === "turn-ended-completed")?.[field]
    ?.parts[0];
  assert.equal(withRole?.workerRoleLabel, "Validation");
  assert.ok(!WorkerReportPart.required.some((key: string) => key === "workerRoleLabel"));
  assert.equal(WorkerReportPart.properties.workerRoleLabel.type, "string");
});

test("Worker dispatch events share a strict optional contract across outgoing and received cards", () => {
  const { field, eventKind, optional, schema } = REMOTE_WORKER_DISPATCH_CONTRACT;
  const { events } = JSON.parse(
    readFileSync(new URL("./fixtures/worker-dispatches.json", import.meta.url), "utf8"),
  ) as { events: ConversationEvent[] };
  const hasDispatchShape = (value: unknown) => matchesBodySchema(value, schema, schema.$defs);
  assert.equal(field, "worker_dispatch");
  assert.equal(optional, true);
  assert.deepEqual(eventKind, ["tool-summary", "user-message"]);

  const statuses = new Set<string>();
  for (const event of events) {
    const dispatch = event[field];
    if (!dispatch) continue;
    assert.ok(hasDispatchShape(dispatch), event.id);
    if (dispatch.direction === "sent") {
      assert.equal(event.kind, "tool-summary");
      assert.equal(event.tool_name, "worker_send");
      assert.ok(dispatch.status, event.id);
      statuses.add(dispatch.status);
    } else {
      assert.equal(event.kind, "user-message");
    }
  }
  assert.deepEqual([...statuses].sort(), ["not-dispatched", "queued", "sent", "unknown"]);
  assert.deepEqual(
    events.filter((event) => !Object.hasOwn(event, field)).map(({ id }) => id),
    ["legacy-tool-result", "legacy-user-message"],
  );

  const sent = events.find(({ id }) => id === "sent-dispatch")?.[field];
  const receivedEvent = events.find(({ id }) => id === "received-dispatch");
  assert.ok(receivedEvent);
  const received = receivedEvent[field];
  assert.ok(sent?.direction === "sent");
  assert.ok(received?.direction === "received");
  assert.equal(sent.dispatchId, received.dispatchId);
  assert.equal(sent.peer.messageId, receivedEvent.id);
  assert.equal(receivedEvent.content?.slice(received.bodyStart), "Check the isolated package.");
  const queued = events.find(({ id }) => id === "queued-dispatch")?.[field];
  assert.deepEqual(queued?.peer, { label: "worker-3" });
  assert.equal(
    events.find(({ id }) => id === "forwarded-dispatch")?.[field]?.source,
    "host-forwarded",
  );

  for (const invalid of [
    { ...sent, source: "host-forwarded" },
    { ...sent, bodyStart: 0 },
    { ...sent, status: "running" },
    { ...sent, internal: true },
    { ...sent, peer: { ...sent.peer, workspaceId: "internal" } },
    { ...sent, peer: { label: sent.peer.label, messageId: receivedEvent.id } },
    { ...received, status: "queued" },
    { ...received, reason: "control-outcome-unconfirmed" },
    { ...received, bodyStart: -1 },
    { ...received, bodyStart: 3.5 },
  ]) {
    assert.equal(hasDispatchShape(invalid), false, JSON.stringify(invalid));
  }
});

test("lead transfer is optional and confirms the original request and new generation", () => {
  const transfer = REMOTE_PROJECT_AGENT_TRANSFER_CONTRACT;
  const samples = JSON.parse(
    readFileSync(new URL("./fixtures/lead-transfer.json", import.meta.url), "utf8"),
  );
  assert.equal(REMOTE_ROUTE[transfer.route], "/managed/project-agent");
  assert.equal(samples.previousOverview.features[transfer.feature], undefined);
  assert.equal(samples.previousOverview.lead[transfer.revisionField], undefined);
  assert.equal(samples.overview.features[transfer.feature].available, true);
  assert.equal(samples.input.operation, transfer.operation);
  assert.deepEqual(Object.keys(samples.input).sort(), [...transfer.input.required].sort());
  assert.deepEqual(
    Object.keys(samples.acknowledgement).sort(),
    [...transfer.result.required].sort(),
  );
  assert.equal(samples.acknowledgement.requestId, samples.input.requestId);
  assert.equal(samples.acknowledgement.sessionId, samples.input.sessionId);
  assert.equal(samples.acknowledgement.targetSessionId, samples.input.targetSessionId);
  assert.equal(samples.acknowledgement.revision, samples.input.expectedRevision + 1);
  assert.equal(REMOTE_ERROR_CONTRACT.leadTransferred.retry, "after-user-action");
});

test("user todos extend the optional task summary without changing the previous groups", () => {
  const { field, container, optional, operation, tool, schema } = REMOTE_USER_TODO_CONTRACT;
  const samples = JSON.parse(
    readFileSync(new URL("./fixtures/user-todos.json", import.meta.url), "utf8"),
  ) as Record<"legacy" | "empty" | "current", { taskSummary: ConversationTaskSummary }> & {
    actions: Record<"chooseOption" | "chooseText" | "defer", UserTodoMutationRequest>;
    replyLengthCases: Array<{ scalar: string; count: number; accepted: boolean }>;
    results: Record<
      "accepted" | "stale" | "sourceDeleted" | "notDispatched" | "alreadyResolved",
      UserTodoMutationResult
    >;
    http: { stale: { status: number; body: UserTodoMutationResult } };
    history: { page: UserTodoHistoryPage };
  };
  assert.equal(optional, true);
  for (const { scalar, count, accepted } of samples.replyLengthCases)
    assert.equal(
      matchesBodySchema(
        { ...samples.actions.chooseText, text: scalar.repeat(count) },
        schema.$defs.UserTodoChooseRequest,
      ),
      accepted,
    );
  assert.equal(operation, "user-todo");
  assert.equal(tool, "worker_usertodo");
  assert.match(tool, /^worker_[a-z]{1,16}$/);
  assert.equal(Object.hasOwn(samples.legacy[container], field), false);
  assert.deepEqual(samples.empty[container][field], { count: 0, entries: [] });
  const current = samples.current[container];
  assert.deepEqual(current.groups, samples.legacy[container].groups);
  const todos = current[field]!;
  assert.deepEqual(
    todos.entries.map(({ kind }) => kind),
    schema.$defs.UserTodoKind.enum,
  );
  assert.equal(
    todos.count,
    todos.entries.filter(({ state, deferred }) => state === "open" && !deferred).length,
  );
  assert.equal(todos.entries[1]?.delivery?.state, "unknown");
  assert.equal(todos.entries[1]?.source.sessionId, undefined);
  assert.equal(samples.actions.chooseText.action, "choose");
  assert.ok("text" in samples.actions.chooseText && !("optionId" in samples.actions.chooseText));
  assert.ok(
    "optionId" in samples.actions.chooseOption && !("text" in samples.actions.chooseOption),
  );
  assert.equal(samples.actions.defer.action, "defer");
  const { stale, sourceDeleted, notDispatched, alreadyResolved } = samples.results;
  assert.equal(stale.accepted, false);
  assert.equal(stale.reason, REMOTE_ERROR_CODES.userTodoChanged);
  assert.equal(stale.error, stale.reason);
  assert.deepEqual(samples.http.stale, fixture.errors.userTodoChanged.http);
  for (const result of Object.values(samples.results))
    assert.ok(
      matchesBodySchema(result, schema.$defs.UserTodoMutationResult),
      JSON.stringify(result),
    );
  assert.ok(
    matchesBodySchema(
      { accepted: false, reason: stale.reason },
      schema.$defs.UserTodoMutationResult,
    ),
  );
  assert.ok(
    !matchesBodySchema({ accepted: true, error: stale.error }, schema.$defs.UserTodoMutationResult),
  );
  assert.ok(!matchesBodySchema({ accepted: false }, schema.$defs.UserTodoMutationResult));
  assert.ok(
    !matchesBodySchema(
      { ...stale, error: REMOTE_ERROR_CODES.userTodoAlreadyResolved },
      schema.$defs.UserTodoMutationResult,
    ),
  );
  assert.ok(
    !matchesBodySchema(
      { ...stale, reason: REMOTE_ERROR_CODES.userTodoLimitReached },
      schema.$defs.UserTodoMutationResult,
    ),
  );
  assert.equal(samples.results.accepted.todo?.delivery?.queued, true);
  assert.equal(sourceDeleted.accepted, true);
  assert.equal(sourceDeleted.todo?.state, "done");
  assert.equal(sourceDeleted.todo?.source.state, "deleted");
  assert.equal(sourceDeleted.todo?.source.sessionId, undefined);
  assert.equal(sourceDeleted.todo?.source.turnId, undefined);
  assert.deepEqual(sourceDeleted.todo?.delivery, { state: "skipped" });
  assert.equal(notDispatched.accepted, true);
  assert.equal(notDispatched.todo?.state, "open");
  assert.equal(notDispatched.todo?.choice, undefined);
  assert.deepEqual(notDispatched.todo?.delivery, {
    state: "not-dispatched",
    reason: REMOTE_ERROR_CODES.requestInterrupted,
  });
  assert.equal(alreadyResolved.accepted, false);
  assert.equal(alreadyResolved.reason, REMOTE_ERROR_CODES.userTodoAlreadyResolved);
  assert.equal(alreadyResolved.error, alreadyResolved.reason);
  assert.deepEqual(alreadyResolved.todo, samples.results.accepted.todo);
  assert.deepEqual(samples.history.page.entries, [samples.results.accepted.todo]);
  assert.equal(samples.history.page.nextCursor, "fixture-next-page");
});

test("Worker role editing shares limits, authorship and activity fields across clients", () => {
  const { controlOperation, operation, input, view, change } = REMOTE_WORKER_ROLE_CONTRACT;
  assert.equal(controlOperation, "lead-worker-role");
  assert.equal(operation, "worker-role");
  assert.deepEqual(input.required, ["label", "description"]);
  assert.ok(!input.additionalProperties);
  assert.deepEqual(view.properties.updatedBy.enum, ["user", "project-agent"]);
  assert.deepEqual(change.properties.roleLabel.type, ["string", "null"]);
});

test("Project Agent review overview keeps navigation IDs optional and exposes four display states", () => {
  const { container, field, optional, schema } = REMOTE_PROJECT_AGENT_REVIEWS_CONTRACT;
  const rows = JSON.parse(
    readFileSync(new URL("./fixtures/project-agent-reviews.json", import.meta.url), "utf8"),
  ) as Record<"legacy" | "withoutParticipantIds" | "current", { lead: ProjectAgentState }>;
  assert.equal(optional, true);
  assert.equal(Object.hasOwn(rows.legacy[container], field), false);
  const olderReview = rows.withoutParticipantIds[container][field]?.[0];
  assert.ok(olderReview);
  assert.deepEqual(Object.keys(olderReview).sort(), [...schema.required].sort());
  assert.equal(schema.properties.authorSessionId.type, "string");
  assert.equal(schema.properties.reviewerSessionId.type, "string");
  assert.equal(schema.properties.deliveryRefusalReason.type, "string");
  const current = rows.current[container];
  const reviews = current[field];
  assert.ok(reviews);
  assert.deepEqual(
    reviews.map(({ status }) => status),
    schema.properties.status.enum,
  );
  for (const review of reviews) {
    const keys = Object.keys(review);
    assert.ok(schema.required.every((key) => keys.includes(key)));
    assert.ok(keys.every((key) => Object.hasOwn(schema.properties, key)));
    assert.equal(
      current.workers.find(({ sessionId }) => sessionId === review.authorSessionId)?.name,
      review.author,
    );
    assert.equal(
      current.workers.find(({ sessionId }) => sessionId === review.reviewerSessionId)?.name,
      review.reviewer,
    );
    assert.ok([review.author, review.reviewer].includes(review.waitingFor));
    assert.ok(schema.properties.maxRounds.enum.includes(review.maxRounds));
    assert.ok(Number.isFinite(Date.parse(review.createdAt)));
  }
  assert.equal(reviews[0]?.deliveryRefusalReason, undefined);
  assert.equal(
    reviews[3]?.deliveryRefusalReason,
    REMOTE_ERROR_CODES.claudeTerminalHandoverPermissionUnconfirmed,
  );
});

test("Claude body identity examples keep fields optional and preserve the legacy wire data", () => {
  type Example = {
    live: {
      executionMode: string;
      streamText: string;
      blockIdentityProjection?: true;
    };
    delta: {
      itemId: string;
      offset: number;
      text: string;
      ephemeral: true;
      block_identity?: ConversationBlockIdentity | null;
    };
    history: ConversationEventPage;
    snapshot: { blockSourceScope?: string; items: unknown[] };
  };
  const { legacy, managed } = JSON.parse(
    readFileSync(new URL("./fixtures/conversation-block-identity.json", import.meta.url), "utf8"),
  ) as { legacy: Example; managed: Example & { withdrawal: Example["delta"] } };
  const { field, locations, optional, projection, schema, sourceScope } =
    REMOTE_CONVERSATION_BLOCK_IDENTITY_CONTRACT;
  const capability = REMOTE_CAPABILITIES.live.blockIdentityProjection;

  assert.equal(optional, true);
  assert.deepEqual(locations, ["history.events", "snapshot.items", "item-upsert", "text-delta"]);
  assert.equal(legacy.live[capability], undefined);
  assert.equal(legacy.delta[field], undefined);
  assert.equal(legacy.history.events[0]?.[field], undefined);
  assert.equal(sourceScope.optional, true);
  assert.equal(sourceScope.location, "history");
  assert.equal(legacy.history[sourceScope.field], undefined);
  assert.equal(legacy.snapshot[sourceScope.snapshotField], undefined);
  assert.ok(managed.history[sourceScope.field]);
  assert.match(managed.history[sourceScope.field], new RegExp(schema.properties.scope.pattern));
  assert.equal(managed.snapshot[sourceScope.snapshotField], managed.history[sourceScope.field]);
  assert.deepEqual(managed.snapshot.items, []);
  assert.equal(managed.live[capability], projection.value);
  assert.equal(managed.live.executionMode, projection.executionMode);
  assert.equal(managed.live.streamText, legacy.live.streamText);
  assert.equal(managed.delta.itemId, legacy.delta.itemId);
  assert.equal(managed.withdrawal.itemId, managed.delta.itemId);
  assert.equal(managed.withdrawal.offset, managed.delta.text.length);
  assert.equal(managed.withdrawal[field], null);
  assert.deepEqual(managed.delta[field], managed.history.events[0]?.[field]);
  for (const row of managed.history.events) {
    const identity = row[field];
    assert.ok(identity);
    assert.deepEqual(Object.keys(identity).sort(), [...schema.required].sort());
    assert.equal(identity.scope, managed.history[sourceScope.field]);
    assert.match(identity.message, new RegExp(schema.properties.message.pattern));
    assert.ok(Number.isSafeInteger(identity.index));
    assert.ok(identity.index >= schema.properties.index.minimum);
    assert.ok(identity.index <= schema.properties.index.maximum);
    assert.ok(schema.properties.kind.enum.includes(identity.kind));
  }
});

test("sent attachments add metadata and reuse image references without changing native images", () => {
  const pages = JSON.parse(
    readFileSync(new URL("./fixtures/conversation-sent-attachments.json", import.meta.url), "utf8"),
  ) as { current: ConversationEventPage; previous: ConversationEventPage };
  const { field, eventKind, optional, schema } = REMOTE_SENT_ATTACHMENT_CONTRACT;
  const item = schema.$defs.ConversationSentAttachment;
  assert.equal(field, "attachments");
  assert.equal(optional, true);

  const [sent, native] = pages.current.events;
  const [previous] = pages.previous.events;
  assert.ok(sent && native && previous);
  assert.equal(sent.kind, eventKind);
  assert.doesNotMatch(sent.content ?? "", /User attached file|file:\/\//);
  const attachments = sent[field];
  assert.ok(attachments && attachments.length >= schema.minItems);
  assert.equal(sent.attachment_count, attachments.length);
  assert.deepEqual(
    attachments.map(({ kind, available, imageId }) => [kind, available, Boolean(imageId)]),
    [
      ["image", true, true],
      ["file", true, false],
      ["image", false, false],
    ],
  );
  for (const attachment of attachments) {
    assert.ok(item.properties.kind.enum.includes(attachment.kind));
    assert.ok(Number.isSafeInteger(attachment.size));
    assert.ok(attachment.size >= item.properties.size.minimum);
    for (const key of item.required) assert.ok(Object.hasOwn(attachment, key), key);
    for (const key of Object.keys(attachment)) assert.ok(Object.hasOwn(item.properties, key), key);
  }
  assert.equal(native[field], undefined);
  assert.equal(native.attachment_count, native.images?.length);
  assert.equal(native.images?.[0]?.mimeType, "image/png");
  assert.equal(previous[field], undefined);
  assert.equal(previous.kind, eventKind);
  assert.match(previous.content ?? "", /User attached file/);
});

test("the shared question examples add preview and notes without requiring either", () => {
  const examples = JSON.parse(
    readFileSync(new URL("./fixtures/session-question-preview.json", import.meta.url), "utf8"),
  ) as {
    live: { supported: boolean; questions: SessionInteractionQuestion[] };
    answerWithNotes: SessionQuestionReplyFields;
    answerWithoutNotes: SessionQuestionReplyFields;
    history: ConversationQuestionnaire;
  };
  const { option, reply } = REMOTE_SESSION_QUESTION_CONTRACT;
  assert.deepEqual(option.required, ["label"]);
  assert.equal(option.properties.preview.type, "string");
  assert.deepEqual(reply.required, ["answers"]);
  assert.equal(reply.properties.answerNotes.additionalProperties.type, "string");
  assert.ok(examples.live.supported);

  const [question] = examples.live.questions;
  const [historicalQuestion] = examples.history.questions;
  assert.ok(question && historicalQuestion);
  assert.deepEqual(historicalQuestion.options, question.options);
  assert.equal(historicalQuestion.answer?.preview, question.options[0]?.preview);
  assert.equal(Object.hasOwn(question.options[1]!, "preview"), false);
  assert.deepEqual(examples.answerWithoutNotes.answers, examples.answerWithNotes.answers);
  assert.equal(examples.answerWithoutNotes.answerNotes, undefined);
  assert.deepEqual(
    examples.answerWithoutNotes.answers[question.id],
    historicalQuestion.answer?.selected,
  );
  assert.equal(
    examples.answerWithNotes.answerNotes?.[question.id],
    historicalQuestion.answer?.notes,
  );
});

test("the shared info and access responses negotiate current and legacy hosts", () => {
  assert.equal(fixture.contractVersion, REMOTE_CONTRACT_VERSION);
  assert.equal(PROTOCOL_VERSION, REMOTE_VERSIONS.runtime.minimum);
  assert.equal(CONVERSATION_PROTOCOL_VERSION, REMOTE_VERSIONS.conversation.minimum);
  for (const transport of ["local", "lan"]) {
    const info = fixture.info[transport];
    assert.equal(info.transport, transport);
    assert.equal(info.protocolVersion, REMOTE_VERSIONS.hostDiscovery.advertised);
    assert.ok(REMOTE_VERSIONS.hostDiscovery.accepted.includes(info.protocolVersion));
    assert.equal(info.conversationProtocolVersion, CONVERSATION_PROTOCOL_VERSION);
    assert.equal(info.capabilities[REMOTE_CAPABILITIES.info.read], true);
    assert.equal(typeof info.capabilities[REMOTE_CAPABILITIES.info.send], "boolean");
    assert.equal(typeof info.capabilities[REMOTE_CAPABILITIES.info.approve], "boolean");
  }
  for (const example of ["unpaired", "approved", "approvedWithAnswerNotes"]) {
    const access = fixture.access[example];
    assert.equal(access.status, example === "unpaired" ? "unpaired" : "approved");
    assert.ok(access.csrfToken);
    assert.ok(access.bootId);
    assert.equal(access.protocolVersion, CONVERSATION_PROTOCOL_VERSION);
    assert.equal(
      access[REMOTE_CAPABILITIES.access.readStateVersion],
      REMOTE_FEATURE_VERSIONS.readStateVersion,
    );
  }
  assert.equal(
    fixture.access.approved[REMOTE_CAPABILITIES.access.pendingInteractions].version,
    REMOTE_FEATURE_VERSIONS.pendingInteractions,
  );
  assert.equal(
    fixture.access.approved[REMOTE_CAPABILITIES.access.taskSummaryVersion],
    REMOTE_FEATURE_VERSIONS.taskSummaryVersion,
  );
  const sendAdmission = REMOTE_CAPABILITIES.access.sendAdmissionVersion;
  assert.equal(
    fixture.access.approvedWithAnswerNotes[sendAdmission],
    REMOTE_FEATURE_VERSIONS.sendAdmissionVersion,
  );
  assert.equal(fixture.access.approved[sendAdmission], undefined);
  assert.equal(fixture.access.unpaired[sendAdmission], undefined);
  const notesCapability = REMOTE_CAPABILITIES.access.answerNotesVersion;
  assert.equal(
    fixture.access.approvedWithAnswerNotes[notesCapability],
    REMOTE_FEATURE_VERSIONS.answerNotesVersion,
  );
  assert.equal(fixture.access.approved[notesCapability], undefined);
  assert.equal(fixture.access.unpaired[notesCapability], undefined);
});

test("approved hosts may advertise the shared UTF-8 message budget", () => {
  const key = REMOTE_CAPABILITIES.access.messageTextLimitBytes;
  assert.equal(fixture.access.approvedWithMessageTextLimit[key], SESSION_MESSAGE_LIMITS.bytes);
  assert.equal(fixture.access.unpaired[key], undefined);
  assert.equal(fixture.access.approved[key], undefined);
  assert.ok(Buffer.byteLength("长篇报告".repeat(50_000)) <= SESSION_MESSAGE_LIMITS.bytes);
  assert.ok(6 * SESSION_MESSAGE_LIMITS.bytes < SESSION_MESSAGE_LIMITS.requestBodyBytes);
});

test("Project Agent notice is an optional field on the existing lead overview", () => {
  const {
    leadField,
    noticeField,
    noticeOptional,
    notice: schema,
  } = REMOTE_PROJECT_AGENT_OVERVIEW_CONTRACT;
  const { withNotice, beforeNoticeSupport } = fixture.projectAgentOverview;
  const { [noticeField]: notice, ...lead }: { notice: ProjectAgentNotice } = withNotice[leadField];
  assert.equal(noticeOptional, true);
  assert.deepEqual({ ...withNotice, [leadField]: lead }, beforeNoticeSupport);
  assert.deepEqual(Object.keys(notice).sort(), [...schema.required].sort());
  assert.ok(notice.text.length > 0 && notice.text.length <= schema.properties.text.maxLength);
  assert.ok(
    Number.isSafeInteger(notice.expiresAt) &&
      notice.expiresAt >= schema.properties.expiresAt.minimum,
  );
});

test("Worker continuation is optional, and carries the exact turn and runtime boot", () => {
  const { continuation } = REMOTE_PROJECT_AGENT_OVERVIEW_CONTRACT;
  const { request, worker, disabled, oldHost, receipt } =
    fixture.projectAgentOverview.withContinuation;
  assert.equal(continuation.optional, true);
  assert.equal(request.operation, continuation.operation);
  const { operation: _operation, ...fields } = request;
  assert.deepEqual(Object.keys(fields).sort(), [...continuation.requestFields].sort());
  assert.deepEqual(worker[continuation.workerField], {
    turnId: request.turnId,
    runtimeBootId: request.runtimeBootId,
  });
  assert.equal(disabled[continuation.workerField], null);
  assert.equal(Object.hasOwn(oldHost, continuation.workerField), false);
  assert.equal(receipt.requestId, request.requestId);
  assert.equal(receipt.controlOutcome, "accepted");
});

test("paired Worker assignment is an additive versioned operation on the existing route", () => {
  const key = REMOTE_CAPABILITIES.access.projectAgentAssignmentVersion;
  assert.equal(
    fixture.access.approvedWithProjectAgentAssignment[key],
    REMOTE_FEATURE_VERSIONS.projectAgentAssignmentVersion,
  );
  assert.equal(fixture.access.approved[key], undefined);
  assert.equal(fixture.access.unpaired[key], undefined);

  const { optionsOperation, assignOperation, assignSuccessOutcome } =
    REMOTE_PROJECT_AGENT_ASSIGNMENT_CONTRACT;
  const {
    optionsQuery,
    options,
    optionsWithBatchRoom,
    assignQuery,
    assign,
    assigned,
    refused,
    unconfirmed,
  } = fixture.projectAgentAssignment as {
    optionsQuery: { operation: string; sessionId: string };
    options: ProjectAgentAssignmentOptions;
    optionsWithBatchRoom: ProjectAgentAssignmentOptions;
    assignQuery: { operation: string };
    assign: ProjectAgentAssignWorkersInput;
    assigned: {
      controlOutcome: string;
      lead: { workers: { sessionId: string }[]; scope: { maxLanes: number } };
    };
    refused: { error: string; controlOutcome: string };
    unconfirmed: { error: string; controlOutcome: string };
  };
  assert.equal(REMOTE_ROUTE.managedProjectAgent, "/managed/project-agent");
  for (const method of ["GET", "POST"] as const)
    assert.deepEqual(REMOTE_ROUTE_SPECS[method][REMOTE_ROUTE.managedProjectAgent], {});
  assert.deepEqual(optionsQuery, { operation: optionsOperation, sessionId: assign.sessionId });
  assert.deepEqual(assignQuery, { operation: assignOperation });
  assert.equal(assign.operation, assignOperation);
  assert.equal(assigned.controlOutcome, assignSuccessOutcome);
  assert.equal(assigned.lead.scope.maxLanes, 32);
  assert.deepEqual(
    assigned.lead.workers.map(({ sessionId }) => sessionId),
    assign.workers,
  );
  assert.deepEqual(refused, {
    error: REMOTE_ERROR_CODES.permissionDenied,
    controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
  });
  assert.deepEqual(unconfirmed, {
    error: REMOTE_ERROR_CODES.accessChanged,
    controlOutcome: REMOTE_CONTROL_OUTCOMES.unknown,
  });
  assert.equal(options.capable, options.eligibility.availability.available);
  assert.ok(Number.isSafeInteger(options.remaining) && options.remaining >= assign.workers.length);
  assert.equal(optionsWithBatchRoom.remaining, 10);
  const available = options.candidates.find((candidate) => candidate.reason === null);
  const disconnected = options.candidates.find(
    (candidate) => candidate.reason === REMOTE_ERROR_CODES.workerTerminalDisconnected,
  );
  assert.deepEqual(assign.workers, [available?.sessionId]);
  assert.equal(available?.eligibility?.actions.send, null);
  assert.deepEqual(disconnected?.eligibility?.availability, {
    available: false,
    reason: REMOTE_ERROR_CODES.workerTerminalDisconnected,
  });
  assert.ok(
    options.candidates.some(
      ({ assigned, reason }) => assigned && reason === REMOTE_ERROR_CODES.sessionIsAWorker,
    ),
  );
  for (const error of [
    REMOTE_ERROR_CONTRACT.devinWorkspaceUntrusted,
    REMOTE_ERROR_CONTRACT.devinWorkspaceTrustUnverified,
  ]) {
    const reason = error.code;
    const candidate = options.candidates.find((item) => item.reason === reason);
    assert.equal(candidate?.agent, "devin");
    assert.deepEqual(candidate?.eligibility?.availability, { available: false, reason });
    assert.equal(candidate?.eligibility?.actions.send, false);
    assert.equal(error.retry, "after-user-action");
    assert.equal(error.http.status, 409);
  }
});

test("manual read-state updates are optional and only advertised to approved readers", () => {
  const capability = REMOTE_CAPABILITIES.access.readStateMarkVersion;
  const updates = fixture.readStateUpdates;
  const { properties, required } = REMOTE_READ_STATE_UPDATE_CONTRACT;
  assert.equal(fixture.access.unpaired[capability], undefined);
  assert.equal(fixture.access.approved[capability], REMOTE_FEATURE_VERSIONS.readStateMarkVersion);
  assert.deepEqual(Object.keys(updates.acknowledge), required);
  assert.deepEqual([updates.markRead.mark, updates.markUnread.mark], properties.mark.enum);
  for (const request of Object.values(updates) as object[]) {
    assert.ok(required.every((key) => Object.hasOwn(request, key)));
    assert.ok(Object.keys(request).every((key) => Object.hasOwn(properties, key)));
  }
  assert.equal(updates.markUnread.seenResultId, null);
});

test("an explicit version request adds Worker results while legacy notification settings remain available", () => {
  const { legacyVersion, requestVersionQuery, workerResults } = REMOTE_NOTIFICATION_POLICY_CONTRACT;
  const { pushPolicyVersion } = REMOTE_FEATURE_VERSIONS;
  const capability = REMOTE_CAPABILITIES.access.pushPolicyVersion;
  const { legacy, workerResults: current } = fixture.notificationPolicy;
  assert.equal(legacy.accessRequest, REMOTE_ROUTE.access);
  assert.equal(legacy.accessResponse[capability], legacyVersion);
  assert.equal(
    current.accessRequest,
    `${REMOTE_ROUTE.access}?${requestVersionQuery}=${pushPolicyVersion}`,
  );
  assert.equal(current.accessResponse[capability], pushPolicyVersion);
  assert.equal(Object.hasOwn(legacy.policyPatch, workerResults.field), false);
  assert.equal(current.policyPatch[workerResults.field], true);
  assert.equal(workerResults.default, false);
});

type IpcShape =
  | { kind: "none" | "transport" }
  | { kind: "rpc"; rpcCode: number; detail?: string }
  | { kind: "result"; field: string; reason: string; status?: number };

function assertIpc(shape: IpcShape, sample: unknown, code: string) {
  if (shape.kind === "none") {
    assert.equal(sample, undefined);
  } else if (shape.kind === "transport") {
    assert.deepEqual(sample, { error: code });
  } else {
    assert.ok(sample && typeof sample === "object");
    if (shape.kind === "rpc") {
      assert.ok("error" in sample && sample.error && typeof sample.error === "object");
      assert.ok("code" in sample.error);
      assert.equal(sample.error.code, shape.rpcCode);
      if (shape.detail) {
        assert.ok("data" in sample.error);
        assert.deepEqual(sample.error.data, { detail: shape.detail });
      }
    } else if (shape.kind === "result") {
      assert.ok("result" in sample);
      assert.deepEqual(sample.result, {
        [shape.field]: shape.reason,
        ...(shape.status === undefined ? {} : { status: shape.status }),
      });
    }
  }
}

test("queue opt-in is negotiated and a queued acknowledgement settles the original request", () => {
  const wire = fixture.sendQueue as {
    oldHostAccess: { sendQueueVersion?: never };
    newHostAccess: { sendQueueVersion: typeof REMOTE_FEATURE_VERSIONS.sendQueueVersion };
    oldClientSend: SessionActionBody & { allowQueue?: never };
    optedInSend: SessionActionBody & SendQueueRequestFields;
    oldClientAck: SessionActionResult;
    queuedAck: QueuedSendAck;
    replayedAck: QueuedSendAck;
    receipt: ControlReceipt;
  };
  const { operations, requestFields, queuedAck } = REMOTE_SEND_QUEUE_CONTRACT;
  const capability = REMOTE_CAPABILITIES.access.sendQueueVersion;
  assert.equal(wire.oldHostAccess[capability], undefined);
  assert.equal(wire.newHostAccess[capability], REMOTE_FEATURE_VERSIONS.sendQueueVersion);
  assert.equal(fixture.access.unpaired[capability], undefined);
  assert.deepEqual(operations, ["send", "queue-add"]);
  const { allowQueue, ...originalRequest } = wire.optedInSend;
  assert.deepEqual(originalRequest, wire.oldClientSend);
  assert.equal(wire.oldClientSend.allowQueue, undefined);
  assert.ok(matchesBodySchema({}, requestFields));
  assert.ok(matchesBodySchema({ allowQueue }, requestFields));
  assert.ok(!matchesBodySchema({ allowQueue: false }, requestFields));
  assert.ok(!matchesBodySchema({ allowQueue: "true" }, requestFields));

  assert.ok(matchesBodySchema(wire.queuedAck, queuedAck));
  assert.ok(!matchesBodySchema(wire.oldClientAck, queuedAck));
  assert.ok(!matchesBodySchema({ ...wire.queuedAck, completed: true }, queuedAck));
  assert.ok(!matchesBodySchema({ ...wire.queuedAck, queuedSubmission: null }, queuedAck));
  const { queuedSubmission, ...ackWithoutSubmission } = wire.queuedAck;
  assert.ok(!matchesBodySchema(ackWithoutSubmission, queuedAck));
  assert.ok(
    !matchesBodySchema(
      { ...wire.queuedAck, queuedSubmission: { ...queuedSubmission, status: "dispatched" } },
      queuedAck,
    ),
  );
  assert.equal(wire.queuedAck.requestId, wire.optedInSend.requestId);
  assert.equal(wire.queuedAck.queuedSubmission.clientUserMessageId, wire.optedInSend.requestId);
  assert.deepEqual(wire.replayedAck, wire.queuedAck);
  const receipt = wire.receipt;
  assert.ok(receipt.found && receipt.recovery === undefined);
  assert.equal(receipt.operation, "send");
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.completionObserved, false);
  assert.equal(receipt.sessionId, wire.optedInSend.sessionId);
  assert.equal(receipt.requestId, wire.optedInSend.requestId);
  assert.deepEqual(receipt.ack, wire.queuedAck);
});

test("model availability is optional in settings, creation options and Worker settings", () => {
  const { fields, optional, reasons, verification } = REMOTE_MODEL_AVAILABILITY_CONTRACT;
  assert.equal(optional, true);
  assert.deepEqual(fields, {
    option: "availability",
    blockedSelections: "blockedSelections",
    nextTurn: "nextTurnModelAvailability",
    default: "modelAvailability",
  });
  assert.deepEqual(verification, ["prechecked", "on-use"]);
  assert.deepEqual(reasons, [
    "managed-mode-unsupported",
    "account-restricted",
    "model-not-offered",
    "model-ambiguous",
    "combination-unsupported",
    "native-rejected",
    "model-unverified",
  ]);

  type CreationModel = NonNullable<ManagedOptions["models"]>[number];
  type SettingsModel = SessionSettings["options"]["models"][number];
  const modelWithoutAvailability = {
    id: "fixture-family",
    efforts: ["medium", "max"],
    serviceTierIds: ["priority"],
    variants: [{ id: "fixture-family-medium", effort: "medium" }],
  } satisfies CreationModel & SettingsModel;
  const creation = {
    models: [
      {
        ...modelWithoutAvailability,
        availability: { available: true, verification: "prechecked" },
        blockedSelections: [
          { effort: "max", serviceTierId: "priority", reason: "combination-unsupported" },
        ],
        variants: [
          {
            ...modelWithoutAvailability.variants[0],
            availability: { available: false, reason: "managed-mode-unsupported" },
          },
        ],
      },
    ],
    defaults: {
      model: "fixture-family",
      modelAvailability: { available: true, verification: "on-use" },
    },
  } satisfies Pick<ManagedOptions, "models" | "defaults">;
  const settings = {
    options: { models: creation.models, policies: [], serviceTiers: [] },
    nextTurnModelAvailability: { available: false, reason: "model-ambiguous" },
  } satisfies Pick<SessionSettings, "options" | "nextTurnModelAvailability">;
  const { variants: _variants, ...workerModel } = creation.models[0];
  const workerSettings = {
    options: { models: [workerModel] },
    settings: { nextTurnModelAvailability: settings.nextTurnModelAvailability },
  };
  const { variants: _unusedVariants, ...workerModelWithoutAvailability } = modelWithoutAvailability;
  const withoutAvailability = {
    creation: {
      models: [modelWithoutAvailability],
      defaults: { model: modelWithoutAvailability.id },
    },
    settings: { options: { ...settings.options, models: [modelWithoutAvailability] } },
    workerSettings: { options: { models: [workerModelWithoutAvailability] }, settings: {} },
  };

  const wire = JSON.parse(
    JSON.stringify({ withoutAvailability, creation, settings, workerSettings }),
  );
  assert.equal(Object.hasOwn(wire.withoutAvailability.creation.models[0], fields.option), false);
  assert.equal(
    Object.hasOwn(wire.withoutAvailability.creation.models[0], fields.blockedSelections),
    false,
  );
  assert.equal(
    Object.hasOwn(wire.withoutAvailability.creation.models[0].variants[0], fields.option),
    false,
  );
  assert.equal(Object.hasOwn(wire.withoutAvailability.creation.defaults, fields.default), false);
  assert.equal(Object.hasOwn(wire.withoutAvailability.settings, fields.nextTurn), false);
  assert.equal(
    Object.hasOwn(wire.withoutAvailability.workerSettings.settings, fields.nextTurn),
    false,
  );

  assert.deepEqual(wire.creation.models[0][fields.option], creation.models[0].availability);
  assert.deepEqual(
    wire.creation.models[0][fields.blockedSelections],
    creation.models[0].blockedSelections,
  );
  assert.deepEqual(
    wire.creation.models[0].variants[0][fields.option],
    creation.models[0].variants[0].availability,
  );
  assert.deepEqual(wire.creation.defaults[fields.default], creation.defaults.modelAvailability);
  assert.deepEqual(wire.settings.options.models[0], creation.models[0]);
  assert.deepEqual(wire.workerSettings.options.models[0], workerModel);
  assert.deepEqual(wire.settings[fields.nextTurn], settings.nextTurnModelAvailability);
  assert.deepEqual(
    wire.workerSettings.settings[fields.nextTurn],
    settings.nextTurnModelAvailability,
  );
});

test("send scope is optional, strict, and limited to send and queue-add", () => {
  const samples = JSON.parse(
    readFileSync(new URL("./fixtures/send-scope.json", import.meta.url), "utf8"),
  ) as {
    legacy: {
      access: Pick<Access, "sendScopeVersion">;
      live: Pick<Live, "sessionId" | "sendScope">;
      send: Pick<SessionActionBody, "expectedSendScope">;
      queueAdd: Pick<SessionActionBody, "expectedSendScope">;
    };
    scoped: {
      access: Required<Pick<Access, "sendScopeVersion">>;
      live: Required<Pick<Live, "sessionId" | "sendScope">>;
      send: Required<Pick<SessionActionBody, "expectedSendScope">>;
      queueAdd: Required<Pick<SessionActionBody, "expectedSendScope">>;
    };
    invalid: unknown[];
  };
  const contract = REMOTE_SEND_SCOPE_CONTRACT;
  const capability = REMOTE_CAPABILITIES.access.sendScopeVersion;
  assert.equal(samples.legacy.access[capability], undefined);
  assert.equal(samples.scoped.access[capability], REMOTE_FEATURE_VERSIONS.sendScopeVersion);
  assert.equal(REMOTE_FEATURE_VERSIONS.sendScopeVersion, 1);
  assert.equal(fixture.access.unpaired[capability], undefined);
  assert.deepEqual(contract.operations, ["send", "queue-add"]);

  const { accessField, liveField, requestFields, schema } = contract;
  assert.equal(accessField, capability);
  assert.equal(liveField, REMOTE_CAPABILITIES.live.sendScope);
  assert.deepEqual(requestFields.required, []);
  assert.deepEqual(requestFields.$defs.SendScope, schema);
  assert.equal(parseSendScope(samples.legacy.live[liveField]), undefined);
  const scope = samples.scoped.live[liveField];
  assert.ok(matchesBodySchema(scope, schema));
  const parsed = parseSendScope(scope);
  assert.deepEqual(parsed, scope);
  assert.notEqual(parsed, scope);

  const requestField = "expectedSendScope";
  for (const operation of ["send", "queueAdd"] as const) {
    assert.equal(samples.legacy[operation][requestField], undefined);
    assert.ok(matchesBodySchema({}, requestFields));
    assert.deepEqual(samples.scoped[operation][requestField], scope);
    assert.ok(matchesBodySchema({ [requestField]: scope }, requestFields));
  }
  for (const key of Object.keys(schema.properties)) {
    const maxLength = schema.properties[key as keyof typeof schema.properties].maxLength;
    assert.equal(maxLength, 256);
    const atLimit = { ...scope, [key]: "𐐀".repeat(maxLength) };
    assert.ok(matchesBodySchema(atLimit, schema));
    assert.deepEqual(parseSendScope(atLimit), atLimit);
    samples.invalid.push({ ...scope, [key]: "𐐀".repeat(maxLength + 1) });
  }
  for (const value of samples.invalid) {
    assert.ok(!matchesBodySchema({ [requestField]: value }, requestFields));
    assert.equal(parseSendScope(value), undefined);
  }
  const inheritedScope = Object.assign(Object.create(scope), { first: 1, second: 2, third: 3 });
  assert.equal(parseSendScope(inheritedScope), undefined);
  assert.equal(parseSendScope({ ...scope, [Symbol("extra")]: true }), undefined);
});

test("remote-contract JSON Schema $ref pointers resolve inside their own schema $defs", () => {
  const rawContract = JSON.parse(
    readFileSync(new URL("../remote-contract.json", import.meta.url), "utf8"),
  ) as {
    sendScope: {
      requestFields: BodySchema;
      schema: BodySchema;
    };
  };
  checkContractSchemaRefs(rawContract);
  const { requestFields, schema } = rawContract.sendScope;
  assert.equal(requestFields.properties?.expectedSendScope?.$ref, "#/$defs/SendScope");
  assert.deepEqual(requestFields.$defs?.SendScope, schema);
  const validScope = {
    workspaceId: "workspace-1",
    runtimeBootId: "boot-1",
    bindingId: "binding-1",
  };
  assert.ok(matchesBodySchema({ expectedSendScope: validScope }, requestFields, {}));
  assert.ok(
    !matchesBodySchema({ expectedSendScope: { ...validScope, bindingId: "" } }, requestFields, {}),
  );
  const dangling: BodySchema = {
    type: "object",
    required: [],
    properties: { expectedSendScope: { $ref: "#/$defs/MissingScope" } },
  };
  assert.throws(() => matchesBodySchema({ expectedSendScope: validScope }, dangling, {}), {
    message: /#\/\$defs\/MissingScope/,
  });
  const missingDefs = structuredClone(rawContract);
  delete missingDefs.sendScope.requestFields.$defs;
  assert.throws(() => checkContractSchemaRefs(missingDefs), /Dangling JSON Schema \$ref/);
  const driftedDefs = structuredClone(rawContract);
  driftedDefs.sendScope.requestFields.$defs = {
    SendScope: { ...schema, required: ["workspaceId"] },
  };
  assert.throws(() => checkContractSchemaRefs(driftedDefs), /must match sendScope\.schema/);
});

type BodySchema = {
  $defs?: Readonly<Record<string, BodySchema>>;
  $ref?: string;
  oneOf?: readonly BodySchema[];
  const?: unknown;
  enum?: readonly unknown[];
  type?: string;
  required?: readonly string[];
  properties?: Readonly<Record<string, BodySchema>>;
  additionalProperties?: boolean;
  dependentRequired?: Readonly<Record<string, readonly string[]>>;
  items?: BodySchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  format?: string;
};

const httpBodySchemas: Readonly<Record<string, BodySchema>> =
  REMOTE_USER_TODO_CONTRACT.schema.$defs;

function matchesBodySchema(
  value: unknown,
  schema: BodySchema,
  definitions: Readonly<Record<string, BodySchema>> = httpBodySchemas,
): boolean {
  const activeDefinitions = schema.$defs ?? definitions;
  const matches = (item: unknown, shape: BodySchema) =>
    matchesBodySchema(item, shape, activeDefinitions);
  if (schema.$ref) {
    const name = schema.$ref.slice("#/$defs/".length);
    assert.ok(
      schema.$ref.startsWith("#/$defs/") && Object.hasOwn(activeDefinitions, name),
      schema.$ref,
    );
    return matches(value, activeDefinitions[name]!);
  }
  if (schema.oneOf) return schema.oneOf.filter((variant) => matches(value, variant)).length === 1;
  if (Object.hasOwn(schema, "const")) return Object.is(value, schema.const);
  if (schema.enum) return schema.enum.includes(value);
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    if (!schema.required?.every((key) => Object.hasOwn(value, key))) return false;
    if (
      Object.entries(schema.dependentRequired ?? {}).some(
        ([key, required]) =>
          Object.hasOwn(value, key) &&
          required.some((dependency) => !Object.hasOwn(value, dependency)),
      )
    )
      return false;
    return Object.entries(value).every(([key, field]) => {
      const property = schema.properties?.[key];
      return property ? matches(field, property) : schema.additionalProperties !== false;
    });
  }
  if (schema.type === "array") {
    assert.ok(schema.items);
    return (
      Array.isArray(value) &&
      value.length >= (schema.minItems ?? 0) &&
      value.length <= (schema.maxItems ?? Infinity) &&
      value.every((item) => matches(item, schema.items!))
    );
  }
  if (schema.type === "integer")
    return (
      typeof value === "number" && Number.isInteger(value) && value >= (schema.minimum ?? -Infinity)
    );
  if (schema.type === "boolean") return typeof value === "boolean";
  if (schema.type === "string") {
    if (typeof value !== "string") return false;
    if (schema.format === "uuid" && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value))
      return false;
    if (schema.format === "date-time" && !Number.isFinite(Date.parse(value))) return false;
    const length = [...value].length;
    return length >= (schema.minLength ?? 0) && length <= (schema.maxLength ?? Infinity);
  }
  throw new Error(`Unsupported HTTP body schema: ${schema.type}`);
}

function assertErrorHttp(
  http: { status: number; reasonFor?: string; body?: string },
  sample: { status: number; body: Record<string, unknown> },
  code: string,
) {
  if (!http.body) {
    assert.deepEqual(
      sample,
      {
        status: http.status,
        body: http.reasonFor ? { error: http.reasonFor, reason: code } : { error: code },
      },
      code,
    );
    return;
  }
  assert.deepEqual(sample, { status: http.status, body: sample.body }, code);
  assert.equal(sample.body.error, http.reasonFor ?? code, code);
  assert.ok(Object.hasOwn(httpBodySchemas, http.body), http.body);
  assert.ok(matchesBodySchema(sample.body, httpBodySchemas[http.body]!), code);
}

test("every error has a shared response example for its HTTP and IPC representations", () => {
  const codes = Object.values(REMOTE_ERROR_CODES);
  assert.equal(new Set(codes).size, codes.length);
  assert.deepEqual(Object.keys(fixture.errors).sort(), Object.keys(REMOTE_ERROR_CONTRACT).sort());
  for (const key of Object.keys(REMOTE_ERROR_CONTRACT) as (keyof typeof REMOTE_ERROR_CONTRACT)[]) {
    const error = REMOTE_ERROR_CONTRACT[key];
    const sample = fixture.errors[key];
    assert.equal(error.code, REMOTE_ERROR_CODES[key]);
    if ("http" in error) {
      const primaryCode = "reasonFor" in error.http ? error.http.reasonFor : undefined;
      if (primaryCode) assert.ok(codes.includes(primaryCode), key);
      assertErrorHttp(error.http, sample.http, error.code);
      const overrides = "overrides" in error.http ? error.http.overrides : undefined;
      assert.deepEqual(sample.httpStatusOverrides, overrides, key);
      const additional = "additional" in error.http ? error.http.additional : {};
      assert.deepEqual(Object.keys(sample.additionalHttp ?? {}), Object.keys(additional), key);
      for (const [name, shape] of Object.entries(additional)) {
        assert.ok(codes.includes(shape.reasonFor), name);
        assert.deepEqual(sample.additionalHttp[name], {
          status: shape.status,
          body: {
            error: shape.reasonFor,
            reason: error.code,
            ...("readOnly" in shape ? {} : { controlOutcome: "not-dispatched" }),
          },
        });
      }
    } else {
      assert.equal(sample.http, undefined, key);
    }
    assertIpc(error.ipc, sample.ipc, error.code);
    if ("additional" in error.ipc) {
      assert.deepEqual(Object.keys(sample.additionalIpc), Object.keys(error.ipc.additional));
      for (const [name, shape] of Object.entries(error.ipc.additional)) {
        assertIpc(shape, sample.additionalIpc[name], error.code);
      }
    }
  }
});

const { scenarios: interactionRefusals } = JSON.parse(
  readFileSync(new URL("./fixtures/interaction-refusals.json", import.meta.url), "utf8"),
) as {
  scenarios: {
    id: string;
    response: { httpStatus: number; error: string; reason: string | null };
    expected: { automaticRetries: number };
  }[];
};

test("shared interaction refusals use registered HTTP error and reason pairs", () => {
  const errors = Object.values(REMOTE_ERROR_CONTRACT);
  for (const { id, response, expected } of interactionRefusals) {
    const { httpStatus, error, reason } = response;
    assert.ok(
      errors.some(({ code }) => code === error),
      `${id}: ${error}`,
    );
    const registered = errors.find(({ code }) => code === (reason ?? error));
    assert.ok(registered && "http" in registered, `${id}: ${reason ?? error}`);
    const { http } = registered;
    const statusOverrides = "overrides" in http ? Object.values(http.overrides) : [];
    const primary = "reasonFor" in http ? http.reasonFor : null;
    const additional = "additional" in http ? Object.values(http.additional) : [];
    assert.ok(
      (primary === (reason === null ? null : error) &&
        [http.status, ...statusOverrides].includes(httpStatus)) ||
        (reason !== null &&
          additional.some((shape) => shape.reasonFor === error && shape.status === httpStatus)),
      `${id}: HTTP ${httpStatus} ${error}${reason ? ` / ${reason}` : ""}`,
    );
    assert.equal(expected.automaticRetries, 0, id);
  }
});

test("an interaction known to be handled elsewhere stays an expired, unreplayed write", () => {
  assert.deepEqual(REMOTE_ERROR_CONTRACT.interactionHandledElsewhere, {
    code: "interaction-handled-elsewhere",
    retry: "after-refresh",
    http: { status: 409, reasonFor: "interaction_expired" },
    ipc: { kind: "none" },
  });

  const handledElsewhere = interactionRefusals.find(({ id }) => id === "expired-handled-elsewhere");
  assert.deepEqual(handledElsewhere?.response, {
    httpStatus: REMOTE_ERROR_CONTRACT.interactionHandledElsewhere.http.status,
    error: REMOTE_ERROR_CODES.interactionExpired,
    reason: REMOTE_ERROR_CODES.interactionHandledElsewhere,
    controlOutcome: REMOTE_CONTROL_OUTCOMES.notDispatched,
  });
  assert.deepEqual(handledElsewhere?.expected, {
    cardState: "handled-elsewhere",
    automaticRetries: 0,
    retryable: false,
    reconcileOnly: false,
  });
});

test("shared retry examples exercise every policy without changing response bodies", () => {
  const examples = Object.entries(fixture.errorRetryExamples) as [
    keyof typeof REMOTE_ERROR_CONTRACT,
    RemoteErrorRetry,
  ][];
  assert.deepEqual(
    [...new Set(examples.map(([, retry]) => retry))].sort(),
    [...REMOTE_ERROR_RETRY_POLICIES].sort(),
  );
  for (const [name, retry] of examples) {
    const contract = REMOTE_ERROR_CONTRACT[name];
    const sample = fixture.errors[name];
    assert.equal(contract.retry, retry, name);
    if ("http" in contract) {
      assertErrorHttp(contract.http, sample.http, contract.code);
    } else {
      assert.equal(sample.http, undefined, name);
    }
    assertIpc(contract.ipc, sample.ipc, contract.code);
  }
});

const retryExample = {
  code: "example",
  http: { status: 409 },
  ipc: { kind: "none" },
};
const unclassifiedExample = { ...retryExample, retry: "unclassified" };
const classifiedExample = { ...retryExample, retry: "after-refresh" };

test("the retry gate requires a valid policy on every entry", () => {
  for (const entry of [retryExample, { ...retryExample, retry: "retry-later" }]) {
    assert.throws(
      () => checkRemoteErrorRetry(REMOTE_ERROR_RETRY_POLICIES, { example: entry }),
      /example must declare a valid retry policy/,
    );
  }
});

test("the retry gate allows unclassified only on unchanged legacy entries", () => {
  for (const base of [retryExample, unclassifiedExample]) {
    assert.doesNotThrow(() =>
      checkRemoteErrorRetry(
        REMOTE_ERROR_RETRY_POLICIES,
        { example: unclassifiedExample },
        { example: base },
      ),
    );
  }
  for (const entries of [
    { renamed: unclassifiedExample },
    { example: { ...unclassifiedExample, code: "renamed" } },
    { example: { ...unclassifiedExample, http: { status: 400 } } },
    { example: { ...unclassifiedExample, ipc: { kind: "transport" } } },
  ]) {
    assert.throws(
      () =>
        checkRemoteErrorRetry(REMOTE_ERROR_RETRY_POLICIES, entries, {
          example: unclassifiedExample,
        }),
      /cannot be unclassified/,
    );
  }
  assert.doesNotThrow(() =>
    checkRemoteErrorRetry(
      REMOTE_ERROR_RETRY_POLICIES,
      { example: classifiedExample },
      { example: unclassifiedExample },
    ),
  );
  assert.throws(
    () =>
      checkRemoteErrorRetry(
        REMOTE_ERROR_RETRY_POLICIES,
        { example: unclassifiedExample },
        { example: classifiedExample },
      ),
    /cannot be unclassified/,
  );
});

test("route declarations preserve LAN preflight and legacy Codex boundaries", () => {
  assert.equal(REMOTE_ROUTE_BASE, `/api/web/v${REMOTE_VERSIONS.remoteApi.major}`);
  for (const key of Object.keys(REMOTE_ROUTE) as (keyof typeof REMOTE_ROUTE)[]) {
    assert.equal("/" + REMOTE_REQUEST_PATH[key], REMOTE_ROUTE[key]);
  }
  assert.deepEqual(REMOTE_ROUTE_SPECS.GET[REMOTE_ROUTE.info], { lan: true });
  assert.deepEqual(REMOTE_ROUTE_SPECS.POST[REMOTE_ROUTE.managedAction], { control: true });
  assert.deepEqual(REMOTE_ROUTE_SPECS.POST[REMOTE_ROUTE.codexQueueDelete], {
    lan: true,
    control: true,
  });
  assert.deepEqual(REMOTE_ROUTE_SPECS.POST[REMOTE_ROUTE.abandonRequest], {
    lan: true,
    control: true,
  });
  assert.equal(REMOTE_RECEIPT_ROUTE.lan, true);
  assert.equal(REMOTE_LEGACY_CODEX.nonControlPath, REMOTE_ROUTE.codexInspect);
  assert.equal(REMOTE_LEGACY_CODEX.postTarget, REMOTE_ROUTE.managedAction);
  assert.ok(REMOTE_LEGACY_CODEX.postOperations.includes("queue-delete"));
  for (const path of Object.keys(REMOTE_LEGACY_CODEX.getAliases)) {
    assert.ok(REMOTE_ROUTE_SPECS.GET[path]);
    assert.ok(REMOTE_ROUTE_SPECS.GET[REMOTE_LEGACY_CODEX.getAliases[path]!]);
  }
  for (const operation of [
    "delete",
    "compact",
    "terminals-clean",
    "usage-limit-cancel",
    "usage-limit-continue",
  ]) {
    assert.ok(REMOTE_MANAGED_ACTION_OPERATIONS.includes(operation));
    assert.ok(!REMOTE_LEGACY_CODEX.postOperations.includes(operation));
  }
});

test("the compaction boundary examples use the generated timeline contract", () => {
  const examples = JSON.parse(
    readFileSync(
      new URL("./fixtures/conversation-compaction-boundaries.json", import.meta.url),
      "utf8",
    ),
  );
  const { kind, timestampField, triggerField, triggers } =
    REMOTE_CONVERSATION_EVENTS.compactionBoundary;
  const boundaries: unknown[] = [];
  for (const page of [examples.claudeCode, examples.codex]) {
    const events = page.events as Record<string, unknown>[];
    assert.ok(
      events.every((event) =>
        Object.values(REMOTE_CONVERSATION_EVENTS).some((declared) => declared.kind === event.kind),
      ),
    );
    for (const [index, event] of events.entries()) {
      if (event.kind !== kind) {
        assert.ok(!(triggerField in event));
        continue;
      }
      const at = Date.parse(String(event[timestampField]));
      assert.ok(Date.parse(String(events[index - 1]?.[timestampField])) < at);
      assert.ok(at < Date.parse(String(events[index + 1]?.[timestampField])));
      assert.equal(event.content, null);
      assert.equal(event.attachment_count, 0);
      assert.equal(event.truncated, false);
      boundaries.push(event[triggerField]);
    }
  }
  assert.deepEqual(boundaries, triggers);
});

test("native input correlation distinguishes a matching row, retirement and missing evidence", () => {
  type FoundReceipt = Extract<ControlReceipt, { found: true; sessionId: string }>;
  const { managedInsertion, terminalReceipt, exitedWriterReceipt, pendingReceipt } = JSON.parse(
    readFileSync(
      new URL("./fixtures/conversation-input-correlation.json", import.meta.url),
      "utf8",
    ),
  ) as {
    managedInsertion: ConversationEvent;
    terminalReceipt: FoundReceipt;
    exitedWriterReceipt: FoundReceipt;
    pendingReceipt: FoundReceipt;
  };
  const { eventField, receiptField, optional, receiptNull } = REMOTE_CONVERSATION_INPUT_CORRELATION;
  assert.ok(optional);
  assert.ok(managedInsertion[eventField]);
  assert.notEqual(managedInsertion[eventField], managedInsertion.id);
  assert.ok(terminalReceipt.ack?.[receiptField]);
  assert.notEqual(terminalReceipt.ack?.[receiptField], terminalReceipt.requestId);
  assert.equal(receiptNull, "stop-waiting-for-native-row");
  assert.equal(exitedWriterReceipt.ack?.[receiptField], null);
  assert.equal(exitedWriterReceipt.status, "unknown");
  assert.equal(pendingReceipt.ack?.[receiptField], undefined);
});

test("uses an optional count and eligibility timestamp for blocked Lead reports", () => {
  const { withReportWait, beforeReportWait } = fixture.projectAgentOverview;
  assert.deepEqual(withReportWait.lead.reportWait, { count: 2, since: 1796370000000 });
  assert.equal("reportWait" in beforeReportWait.lead, false);
});

test("separates terminal submission confirmation from the Project Agent pause reason", () => {
  const { field, requestField, version, optional, value } =
    REMOTE_PROJECT_AGENT_OVERVIEW_CONTRACT.terminalReportPause;
  const { request, checking, confirmed, withoutVerification } =
    fixture.projectAgentOverview.withTerminalReportPause;
  assert.equal(request[requestField], version);
  assert.equal(optional, true);
  assert.deepEqual(value.enum, [checking.lead[field], confirmed.lead[field]]);
  assert.deepEqual(
    [checking, confirmed, withoutVerification].map(({ lead }) => [lead.paused, lead.reason]),
    [
      [true, "user-paused"],
      [true, "user-paused"],
      [true, "user-paused"],
    ],
  );
  assert.equal(Object.hasOwn(withoutVerification.lead, field), false);
});

test("projects an optional Worker verification deadline and permits old hosts to omit it", () => {
  const { withAdmissionRetry, beforeAdmissionRetry } = fixture.projectAgentOverview;
  const { workerField, optional, value } = REMOTE_PROJECT_AGENT_OVERVIEW_CONTRACT.admissionRetryAt;
  assert.equal(workerField, "admissionRetryAt");
  assert.equal(optional, true);
  assert.equal(value.type, "integer");
  assert.equal(withAdmissionRetry.lead.workers[0][workerField], 1796370000000);
  assert.equal(workerField in beforeAdmissionRetry.lead.workers[0], false);
  const { sessionId, status } = withAdmissionRetry.lead.workers[0];
  assert.deepEqual({ sessionId, status }, beforeAdmissionRetry.lead.workers[0]);
});
