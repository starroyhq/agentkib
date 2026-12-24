import type { DatabaseSync } from "node:sqlite";
import type { EvidenceAxis } from "./evidence-adjudication";
import { serialQueuePrefix } from "./serial-queue-requests";
import { dshQueueDispatchAnchor } from "./dsh-queue-origin";

import { queueFact, readQueueFact, type Fact, type QueueEvidenceRow } from "./queue-evidence-row";
import { validReplacementVersion, walkDispatchLineage } from "./queue-dispatch-lineage";
import { replacementDispatchId } from "./scheduled-send-proof";

export { queueFact, readQueueFact, type QueueEvidenceRow } from "./queue-evidence-row";

type Scope = { sessionId: string; workspaceId: string; key?: string };

/** Keep raw JSON types for result evidence without selecting command inputs. */
const admissionFlags = (column: "result" | "evidence") =>
  `json_array(${["accepted", "completed", "completionObserved", "outcome", "controlOutcome"]
    .map((name) => `json_type(${jsonObject(column)},'$.${name}')`)
    .join(", ")}, json_extract(${jsonObject(column)},'$.controlOutcome'))`;

function admissionEvidence(value: string): EvidenceAxis {
  const [accepted, completed, observed, prior, outcomeType, outcome] = JSON.parse(value);
  if (accepted === "false" || outcome === "not-dispatched") return "X";
  if (
    prior !== null ||
    (outcomeType !== null && outcome !== "accepted") ||
    [accepted, completed, observed].some(
      (type) => type !== null && type !== "true" && type !== "false",
    )
  )
    return "M";
  return accepted === "true" ? "P" : "F";
}

const asId = (value: unknown) => (typeof value === "string" && value ? value : undefined);
type QueueMigrationOwner = { scope: string; requestId: string };

type Association = {
  item?: string;
  ids: string[];
  origin?: string;
  attempt?: string;
  predecessor?: string;
  binding: EvidenceAxis;
  session: string;
};
type LineageAnchor = {
  source: "admission" | "edit";
  item: string;
  attempt: string;
  device: string;
  scope: { sessionId: string; workspaceId: string; executionMode: string };
};
type Withdrawal = { requestId: string };
const jsonObject = (name: "result" | "evidence" | "record") =>
  `CASE WHEN json_valid(${name}) THEN ${name} ELSE '{}' END`;
const privateProofFields = [
  "itemId",
  "previousRequestId",
  "editionRequestId",
  "originRequestId",
  "attemptRequestId",
] as const;
const withdrawalFields = [
  "originRequestId",
  "itemId",
  "initialRequestId",
  "attemptRequestId",
] as const;
// Even an incomplete edge retains its number. Recognizing an exact reference
// reserves that number but does not prove the referenced command's authority.
const privateNumberPaths = [
  "$.queueTailV1.requestId",
  ...privateProofFields.map((field) => `$.queueProofV1.${field}`),
  ...withdrawalFields.map((field) => `$.queuedWithdrawal.${field}`),
  "$.queuedSubmission.withdrawalRequestId",
];
const hostResultNumberPaths = [
  "$.queuedSubmission.id",
  "$.queuedSubmission.requestId",
  "$.queuedSubmission.clientUserMessageId",
] as const;
const hostEvidenceNumberPaths = ["$.queuedSubmission.id", "$.queuedSubmission.requestId"] as const;

function queueReceiptNumberRoles(result: string, evidence: string) {
  const hostReceipt = `coalesce(json_extract(${evidence},'$.executionMode'),'') NOT IN ('claude-managed','codex-managed')
    AND (
      (json_type(${result},'$.queuedSubmission')='object'
        AND json_type(${result},'$.queuedSubmission.requestId')='text'
        AND json_extract(${result},'$.queuedSubmission.requestId')<>'')
      OR json_type(${evidence},'$.queuedSubmission')='object'
      OR (json_type(${result},'$.queuedSubmission')='object'
        AND json_extract(${evidence},'$.nativeId') IS NULL)
    )`;
  return {
    privateEvidence: privateNumberPaths.map((path) => ({
      path,
      value: `json_extract(${evidence},'${path}')`,
    })),
    hostResult: hostResultNumberPaths.map((path) => ({
      path,
      value: `json_extract(${result},'${path}')`,
    })),
    hostEvidence: hostEvidenceNumberPaths.map((path) => `json_extract(${evidence},'${path}')`),
    hostReceipt,
  };
}

type QueueSuccessor = LineageAnchor["scope"] & {
  key: string;
  id: string;
  deviceId: string;
  predecessor: string;
  attempt: string;
};

const hasQueueMigrationJournal = (db: DatabaseSync) =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE name='dsh_queue_migrations'").get() !== undefined;

/** Admission and edit receipts outlive the current queue and its bounded settled-ID cache. */
export function queueEvidenceSnapshot(
  db: DatabaseSync,
  work: readonly Fact[],
  scope: Scope,
  successorOfThisEffect?: QueueSuccessor,
) {
  // No session, mode or completeness filter before joining positive ownership references.
  const rows = db
    .prepare(`SELECT request_id,session_id,device_id,fingerprint,claim_version,phase,
      ${admissionFlags("result")} AS result_flag, ${admissionFlags("evidence")} AS evidence_flag,
      CASE WHEN json_type(${jsonObject("result")},'$.queuedSubmission')='object' THEN
        json_object('queuedSubmission',json_extract(result,'$.queuedSubmission'),
          'sessionId',json_extract(result,'$.sessionId'),'status',json_extract(result,'$.status')) END AS result,
      CASE WHEN json_valid(evidence) THEN json_object(
        'queuedWithdrawal',json_extract(evidence,'$.queuedWithdrawal'),
        'queuedSubmission',json_extract(evidence,'$.queuedSubmission'),
        'workspaceId',json_extract(evidence,'$.workspaceId'),
        'executionMode',json_extract(evidence,'$.executionMode'),
        'operation',json_extract(evidence,'$.operation'),
        'nativeId',json_extract(evidence,'$.nativeId'),
        'queueProofV1',json_extract(evidence,'$.queueProofV1'),
        'queueTailV1',json_extract(evidence,'$.queueTailV1')) END AS evidence
      FROM managed_commands
      WHERE json_type(${jsonObject("result")},'$.queuedSubmission')='object'
         OR json_type(${jsonObject("evidence")},'$.queuedWithdrawal')='object'
         OR json_type(${jsonObject("evidence")},'$.queuedSubmission')='object'
         OR json_type(${jsonObject("evidence")},'$.queueProofV1')='object'
         OR json_type(${jsonObject("evidence")},'$.queueTailV1')='object'`)
    .iterate() as Iterable<QueueEvidenceRow & { result_flag: string; evidence_flag: string }>;
  const readClaim = db.prepare(
    "SELECT session_id,evidence FROM managed_commands WHERE request_id=?",
  );
  const readEnvelope = db.prepare("SELECT * FROM managed_commands WHERE request_id=?");
  const edges = new Map<string, Association[]>();
  const terminals = new Map<string, Set<string>>();
  const historyTerminals = new Map<string, Set<string>>();
  const anchors: LineageAnchor[] = [];
  const admissionDevices = new Map<string, Set<string>>();
  const ownerKey = (item: string, scope: LineageAnchor["scope"]) =>
    JSON.stringify([item, scope.sessionId, scope.workspaceId, scope.executionMode]);
  const rememberAdmission = (item: string, scope: LineageAnchor["scope"], device: string) => {
    const key = ownerKey(item, scope);
    const devices = admissionDevices.get(key) ?? new Set<string>();
    devices.add(device);
    admissionDevices.set(key, devices);
  };
  const lineageIds = new Set<string>();
  const withdrawals = new Map<string, Withdrawal[]>();
  const submissions = new Map<string, string[]>();
  const append = <T>(index: Map<string, T[]>, key: string, entry: T) => {
    const entries = index.get(key);
    if (entries) entries.push(entry);
    else index.set(key, [entry]);
  };
  const connect = (
    item: unknown,
    references: readonly unknown[],
    origin?: string,
    attempt?: unknown,
    binding: EvidenceAxis = "P",
    session = scope.sessionId,
    predecessor?: string,
  ) => {
    const id = asId(item);
    const ids = [
      ...new Set([id, ...references, origin, attempt].flatMap((value) => asId(value) ?? [])),
    ];
    const entry = { item: id, ids, origin, attempt: asId(attempt), predecessor, binding, session };
    for (const key of ids) append(edges, key, entry);
  };
  const addTerminal = (index: Map<string, Set<string>>, item: unknown, attempt: unknown) => {
    if (typeof item !== "string" || typeof attempt !== "string") return;
    const set = index.get(item) ?? new Set<string>();
    set.add(attempt);
    index.set(item, set);
  };

  for (const item of work) {
    if (item.kind !== "queue") continue;
    const binding = asId(item.id) && asId(item.requestId) ? "P" : "M";
    connect(item.id, [item.originRequestId], undefined, item.requestId, binding);
    addTerminal(terminals, item.id, item.requestId);
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_host_states'").get()) {
    const peers = db
      .prepare(`SELECT session_id, CASE WHEN work.type='object' THEN json_object(
          'kind',json_extract(work.value,'$.kind'),
          'id',json_extract(work.value,'$.id'),
          'originRequestId',json_extract(work.value,'$.originRequestId'),
          'requestId',json_extract(work.value,'$.requestId')) END AS item
      FROM claude_host_states,
      json_each(${jsonObject("record")}, '$.work') AS work
      WHERE session_id>=? AND session_id<?
        AND work.type='object'`)
      .iterate(serialQueuePrefix, `${serialQueuePrefix}\uffff`);
    for (const peer of peers) {
      const key = String(peer.session_id);
      const session = key.slice(serialQueuePrefix.length, key.lastIndexOf(":"));
      if (scope.key ? key === scope.key : session === scope.sessionId) continue;
      const item = readQueueFact(String(peer.item));
      if (item?.kind === "queue") {
        const binding =
          session === scope.sessionId ? "X" : asId(item.id) && asId(item.requestId) ? "P" : "M";
        connect(item.id, [item.originRequestId], undefined, item.requestId, binding, session);
        addTerminal(terminals, item.id, item.requestId);
      }
    }
  }
  if (hasQueueMigrationJournal(db)) {
    const copies = db
      .prepare(`SELECT scope,migration.request_id,
      json_extract(${jsonObject("record")},'$.queueId') AS item,
      json_extract(${jsonObject("record")},'$.requestId') AS origin,
      json_extract(${jsonObject("record")},'$.phase') AS phase,
      json_extract(${jsonObject("record")},'$.deviceId') AS device,
      CASE WHEN json_valid(evidence) THEN json_extract(evidence,'$.workspaceId') END AS workspace
      FROM dsh_queue_migrations AS migration
      LEFT JOIN managed_commands AS claim ON claim.request_id=migration.request_id`)
      .iterate();
    for (const copy of copies) {
      const key = String(copy.scope);
      const session = key.slice(serialQueuePrefix.length, key.lastIndexOf(":"));
      const origin = String(copy.request_id);
      const item = asId(copy.item);
      const binding =
        copy.origin !== origin || !item || copy.phase !== "reclaimed"
          ? "M"
          : session === scope.sessionId && scope.key && scope.key !== key
            ? "X"
            : "P";
      connect(item, [origin], origin, undefined, binding, session);
      if (
        copy.phase === "reclaimed" &&
        copy.origin === origin &&
        item &&
        typeof copy.device === "string" &&
        typeof copy.workspace === "string"
      ) {
        const ownerScope = {
          sessionId: session,
          workspaceId: copy.workspace,
          executionMode: "dsh-follower",
        };
        if (binding === "P") rememberAdmission(item, ownerScope, copy.device);
        const attempt = dshQueueDispatchAnchor(item, origin);
        // A recomputable first host ID is only live on modern rows. Historical v4
        // rows are owned through their actual item or saved editing receipts.
        if (terminals.get(item)?.has(attempt) || readClaim.get(attempt)) {
          connect(item, [], undefined, attempt, "P", session);
          anchors.push({
            source: "admission",
            item,
            attempt,
            device: copy.device,
            scope: ownerScope,
          });
        }
      }
    }
  }
  for (const row of rows) {
    const evidence = readQueueFact(row.evidence);
    const result = readQueueFact(row.result);
    const submission = queueFact(result?.queuedSubmission);
    const proof = queueFact(evidence?.queueProofV1);
    const tail = asId(queueFact(evidence?.queueTailV1)?.requestId);
    if (proof || tail) {
      const tailClaim = tail && tail !== row.request_id ? readClaim.get(tail) : undefined;
      const targetEvidence =
        tailClaim &&
        readQueueFact(typeof tailClaim.evidence === "string" ? tailClaim.evidence : null);
      const targetProof = queueFact(targetEvidence?.queueProofV1);
      const targetItem = asId(targetProof?.itemId);
      // A proven origin from a released writer can have a new tail without a v1 root event.
      const item = asId(proof?.itemId) ?? asId(submission?.id);
      let binding: EvidenceAxis = item ? "P" : "M";
      if (tail && tail !== row.request_id) {
        if (
          tailClaim &&
          (tailClaim.session_id !== row.session_id ||
            (item !== undefined && targetItem !== undefined && targetItem !== item))
        )
          binding = "X";
        else if (!targetItem) binding = "M";
      }
      connect(
        item,
        [row.request_id, tail, ...privateProofFields.map((field) => proof?.[field])],
        proof?.kind === "root" ? row.request_id : undefined,
        proof?.kind === "dispatch" ? row.request_id : proof?.attemptRequestId,
        binding,
        row.session_id,
      );
    }
    const withdrawal = queueFact(evidence?.queuedWithdrawal);

    if (withdrawal) {
      const references = withdrawalFields.map((field) => withdrawal[field]);
      const binding =
        references.every(asId) && row.claim_version === 1 && row.phase === "resolved" ? "P" : "M";
      connect(
        withdrawal.itemId,
        [row.request_id, ...references],
        undefined,
        withdrawal.attemptRequestId,
        binding,
        row.session_id,
      );
      const entry = { requestId: row.request_id };
      addTerminal(historyTerminals, withdrawal.itemId, withdrawal.attemptRequestId);
      for (const key of new Set([withdrawal.originRequestId, withdrawal.itemId]))
        if (typeof key === "string") append(withdrawals, key, entry);
    }
    const custody = queueFact(evidence?.queuedSubmission);
    if (!submission && !custody) continue;
    const operation = evidence?.operation;
    const attempt = asId(submission?.requestId);
    const edit =
      operation === "queue-update" ||
      (!evidence &&
        work.some(
          (item) =>
            item.editedByDeviceId != null &&
            item.originRequestId === row.request_id &&
            item.id === submission?.id &&
            item.requestId === attempt,
        ));
    // Compatibility: DSH native queue acknowledgements lack a host attempt ID.
    // A native item alone, without a host envelope, has no host-attempt ownership.
    if (
      !attempt &&
      !custody &&
      (evidence?.nativeId != null || (evidence?.executionMode == null && result?.sessionId == null))
    )
      continue;
    if (!isHostQueueReceipt(evidence, result)) continue;
    const origin = !edit ? row.request_id : undefined;
    const stableId = asId(submission?.id) ?? asId(custody?.id);
    if (stableId) append(submissions, stableId, row.request_id);
    if (custody) addTerminal(historyTerminals, stableId, custody.requestId);
    const resultAcceptance = admissionEvidence(row.result_flag);
    const privateAcceptance = admissionEvidence(row.evidence_flag);
    const contradictsSubmission = resultAcceptance === "X" || privateAcceptance === "X";
    const missingAcceptance = resultAcceptance !== "P" || privateAcceptance === "M";
    const identity =
      contradictsSubmission ||
      (result?.sessionId != null && result.sessionId !== row.session_id) ||
      (row.session_id === scope.sessionId &&
        evidence?.workspaceId != null &&
        evidence.workspaceId !== scope.workspaceId)
        ? "X"
        : missingAcceptance ||
            row.claim_version !== 1 ||
            row.phase !== "resolved" ||
            (!edit &&
              operation !== "queue-add" &&
              !(operation === "send" && result?.status === "queued")) ||
            !asId(submission?.id) ||
            !attempt
          ? "M"
          : "P";
    connect(
      submission?.id ?? custody?.id,
      [
        row.request_id,
        submission?.clientUserMessageId,
        custody?.requestId,
        custody?.withdrawalRequestId,
      ],
      origin,
      attempt ?? custody?.requestId,
      identity,
      row.session_id,
    );
    if (
      stableId &&
      attempt &&
      row.device_id &&
      typeof evidence?.workspaceId === "string" &&
      typeof evidence.executionMode === "string"
    ) {
      const anchorScope = {
        sessionId: row.session_id,
        workspaceId: evidence.workspaceId,
        executionMode: evidence.executionMode,
      };
      if (identity === "P" && !edit) rememberAdmission(stableId, anchorScope, row.device_id);
      anchors.push({
        source: edit ? "edit" : "admission",
        item: stableId,
        attempt,
        device: row.device_id,
        scope: anchorScope,
      });
    }
  }

  const recordedIds = new Set(edges.keys());
  for (const { item, attempt, device, source, scope: anchorScope } of anchors) {
    const current = terminals.get(item);
    const historical = historyTerminals.get(item);
    const ends = current ?? historical;
    if (ends && ends.size > 1)
      connect(item, [...ends], undefined, undefined, "X", anchorScope.sessionId);
    const candidate = ends?.size === 1 ? [...ends][0] : undefined;
    const target =
      candidate && (candidate === attempt || validReplacementVersion(candidate))
        ? candidate
        : undefined;
    // A v4 link is known only when its terminal is anchored by a current item or withdrawal.
    // Otherwise a retired attempt can grow a v8 edge only by consuming a stored refusal.
    // An edit identifies an item and suffix. The admitting device still owns dispatch.
    const owners = admissionDevices.get(ownerKey(item, anchorScope));
    const dispatchDevice =
      source === "admission" ? device : owners?.size === 1 ? [...owners][0] : undefined;
    const complete =
      dispatchDevice !== undefined &&
      walkDispatchLineage(
        db,
        item,
        attempt,
        target,
        anchorScope,
        dispatchDevice,
        (predecessor, successor) => {
          lineageIds.add(predecessor);
          if (
            !successorOfThisEffect ||
            successorOfThisEffect.id !== item ||
            successorOfThisEffect.predecessor !== predecessor ||
            successorOfThisEffect.attempt !== successor ||
            successorOfThisEffect.deviceId !== dispatchDevice ||
            successorOfThisEffect.sessionId !== anchorScope.sessionId ||
            successorOfThisEffect.workspaceId !== anchorScope.workspaceId ||
            successorOfThisEffect.executionMode !== anchorScope.executionMode
          )
            lineageIds.add(successor);
          connect(
            item,
            [predecessor],
            undefined,
            successor,
            "P",
            anchorScope.sessionId,
            predecessor,
          );
        },
        {
          inferPendingSuccessor: !!ends,
          alreadyReferenced: (requestId) => recordedIds.has(requestId),
        },
      );
    if (target?.[14] === "4" && !complete)
      connect(item, [target], undefined, undefined, "M", anchorScope.sessionId);
  }

  function ownership(
    references: readonly unknown[],
    { checkClaimRoles = true, requireOrigin = false } = {},
  ): EvidenceAxis {
    const pending = references.flatMap((value) => asId(value) ?? []);
    const visited = new Set<string>();
    const seen = new Set<Association>();
    const owners = new Set<string>();
    const items = new Set<string>();
    const attempts = new Set<string>();
    const sessions = new Set<string>();
    const successors = new Map<string, string>();
    const predecessors = new Map<string, string>();
    let missing = false;
    while (pending.length) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      for (const edge of edges.get(id) ?? []) {
        if (seen.has(edge)) continue;
        seen.add(edge);
        pending.push(...edge.ids);
        if (edge.item) items.add(edge.item);
        sessions.add(edge.session);
        if (edge.origin) owners.add(edge.origin);
        if (edge.binding === "X") return "X";
        if (edge.binding === "M") missing = true;
        if (edge.attempt) attempts.add(edge.attempt);
        if (edge.predecessor && edge.attempt) {
          const next = successors.get(edge.predecessor);
          const prior = predecessors.get(edge.attempt);
          if (next && next !== edge.attempt) return "X";
          // Independent edit anchors reconnect to an existing suffix. A v8 cannot have two parents.
          if (edge.attempt[14] === "8" && prior && prior !== edge.predecessor) return "X";
          successors.set(edge.predecessor, edge.attempt);
          predecessors.set(edge.attempt, edge.predecessor);
        }
      }
    }
    if (items.size > 1 || owners.size > 1 || sessions.size > 1) return "X";
    const walked = new Set<string>();
    for (const first of successors.keys()) {
      const pending = new Set<string>();
      for (let id: string | undefined = first; id && !walked.has(id); id = successors.get(id)) {
        if (pending.has(id)) return "X";
        pending.add(id);
      }
      for (const id of pending) walked.add(id);
    }
    for (const attempt of attempts) {
      if (owners.has(attempt) || items.has(attempt)) return "X";
      const claim = checkClaimRoles ? readClaim.get(attempt) : undefined;
      if (
        claim &&
        (claim.session_id !== scope.sessionId ||
          readQueueFact(typeof claim.evidence === "string" ? claim.evidence : null)?.operation !==
            "send")
      )
        return "X";
    }
    return missing || (requireOrigin && owners.size === 0) ? "M" : "P";
  }

  return {
    ownership,
    lineageOwns: (requestId: string) => lineageIds.has(requestId),
    submissionsFor(itemId: string) {
      return (submissions.get(itemId) ?? []).map(
        (requestId) => readEnvelope.get(requestId) as QueueEvidenceRow,
      );
    },
    withdrawalsFor(origin: string, item: unknown) {
      const matches = new Set([
        ...(withdrawals.get(origin) ?? []),
        ...(typeof item === "string" ? (withdrawals.get(item) ?? []) : []),
      ]);
      // Only the affected withdrawal needs its full envelope.
      return [...matches].map(({ requestId }) => ({
        row: readEnvelope.get(requestId) as QueueEvidenceRow,
      }));
    },
  };
}

export type QueueEvidenceSnapshot = ReturnType<typeof queueEvidenceSnapshot>;

/** The outer command owns its receipt only after accounting for still-reserved attempts. */
export function queueAttemptReserved(
  db: DatabaseSync,
  requestId: string,
  item?: WrittenQueueReceipt["item"],
): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='claude_host_states'").get())
    return false;
  return !!db
    .prepare(`SELECT 1 FROM claude_host_states,
    json_each(${jsonObject("record")}, '$.work') AS work
    WHERE session_id >= ? AND session_id < ?
      AND CASE WHEN work.type='object' THEN
        (json_extract(work.value,'$.requestId')=?5 AND NOT (session_id IS ?3 AND
          json_extract(work.value,'$.id') IS ?4 AND json_extract(work.value,'$.requestId') IS ?6)) OR
        (json_extract(work.value,'$.kind')='queue' AND (
          json_extract(work.value,'$.id')=?5 AND NOT (session_id IS ?3 AND json_extract(work.value,'$.id') IS ?4) OR
          json_extract(work.value,'$.originRequestId')=?5 AND NOT (session_id IS ?3 AND
            json_extract(work.value,'$.id') IS ?4 AND json_extract(work.value,'$.originRequestId') IS ?7)
        )) END
    LIMIT 1`)
    .get(
      serialQueuePrefix,
      `${serialQueuePrefix}\uffff`,
      item?.key ?? null,
      item?.id ?? null,
      requestId,
      item?.attempt ?? null,
      item?.origin ?? null,
    );
}

export type WrittenQueueReceipt = Pick<QueueEvidenceRow, "request_id" | "result" | "evidence"> & {
  item?: { key: string; id: string; origin?: string; attempt?: string };
};

function isHostQueueReceipt(evidence: Fact | undefined, result: Fact | undefined) {
  const mode = evidence?.executionMode;
  // Proven Claude and Codex native queues have distinct ownership protocols.
  if (mode === "claude-managed" || mode === "codex-managed") return false;
  const submission = queueFact(result?.queuedSubmission);
  return (
    asId(submission?.requestId) !== undefined ||
    queueFact(evidence?.queuedSubmission) !== undefined ||
    (submission !== undefined && evidence?.nativeId == null)
  );
}

export type QueueTailReference = { rootRequestId: string; requestId: string; digest: string };
export type QueueAttachmentReference = { origin: string; item: string; attempt: string };

function queueCommandNumberReferenced(
  db: DatabaseSync,
  id: string,
  tail?: QueueTailReference,
  receipt?: WrittenQueueReceipt,
  attachment?: QueueAttachmentReference,
) {
  const proposed = [
    receipt?.request_id ?? null,
    receipt?.result ?? null,
    receipt?.evidence ?? null,
  ] as const;
  const result = "result_json";
  const evidence = "evidence_json";
  // A JSON string equal to a single identifier contains its raw text, an
  // escaped code point, or an escaped delimiter. Limit this cheap filter to
  // unescaped identifier alphabets and still compare decoded roles below.
  const plainId = /^[A-Za-z0-9_:-]+$/u.test(id);
  // One pass over command evidence, with field-specific exceptions for our own committed links.
  const numbers = queueReceiptNumberRoles(result, evidence);
  const privateClaims = numbers.privateEvidence
    .map(({ path, value }) => {
      if (path === "$.queueTailV1.requestId")
        return `CASE WHEN (request_id=?2 AND json_extract(${evidence},'$.queueTailV1.digest')=?3)
        OR (request_id IS ?4 AND result IS ?5 AND evidence IS ?6
          AND json_extract(${evidence},'$.queueProofV1.kind')='root')
        THEN NULL ELSE ${value} END`;
      if (path === "$.queueProofV1.itemId")
        return `CASE WHEN request_id IS ?4 AND result IS ?5 AND evidence IS ?6
        AND json_extract(${evidence},'$.queueProofV1.kind')='root'
        AND ${value}=json_extract(${result},'$.queuedSubmission.id')
        THEN NULL ELSE ${value} END`;
      if (path === "$.queuedSubmission.withdrawalRequestId")
        return `CASE WHEN request_id IS ?7 AND json_extract(${evidence},'$.queuedSubmission.id') IS ?8
        AND json_extract(${evidence},'$.queuedSubmission.requestId') IS ?9
        AND json_extract(${evidence},'$.queuedSubmission.status')='cancelled'
        THEN NULL ELSE ${value} END`;
      return value;
    })
    .join(", ");
  const hostClaims = numbers.hostResult
    .map(({ path, value }) => {
      if (path === "$.queuedSubmission.id")
        return `CASE WHEN request_id IS ?4 AND result IS ?5 AND evidence IS ?6
          AND json_extract(${result},'$.queuedSubmission.clientUserMessageId')=?1 THEN NULL
          ELSE ${value} END`;
      if (path === "$.queuedSubmission.clientUserMessageId")
        return `CASE WHEN request_id IS ?4 AND result IS ?5 AND evidence IS ?6 THEN NULL ELSE ${value} END`;
      return value;
    })
    .concat(numbers.hostEvidence)
    .join(", ");
  return !!db
    .prepare(`SELECT 1 FROM (
    SELECT request_id,result,evidence,${jsonObject("result")} AS result_json,${jsonObject("evidence")} AS evidence_json
    FROM managed_commands
  ) WHERE CASE WHEN NOT ?10 OR
      instr(coalesce(result,''),?1)>0 OR instr(coalesce(evidence,''),?1)>0 OR
      instr(coalesce(result,''),char(92))>0 OR instr(coalesce(evidence,''),char(92))>0
    THEN (?1 IN (${privateClaims}) OR (${numbers.hostReceipt} AND ?1 IN (${hostClaims})))
    END LIMIT 1`)
    .get(
      id,
      tail?.rootRequestId ?? null,
      tail?.digest ?? null,
      ...proposed,
      attachment?.origin ?? null,
      attachment?.item ?? null,
      attachment?.attempt ?? null,
      Number(plainId),
    );
}

/** A later receipt must respect previously committed withdrawal ownership. */
export function assertQueueReceiptReferencesAvailable(
  db: DatabaseSync,
  receipt: WrittenQueueReceipt,
): void {
  const numbers = queueReceiptNumberRoles("proposed.result", "proposed.evidence");
  const hostClaims = numbers.hostResult
    .map(({ value }) => value)
    .concat(numbers.hostEvidence)
    .join(", ");
  const privateClaims = numbers.privateEvidence.map(({ value }) => value).join(", ");
  if (
    db
      .prepare(`WITH proposed AS (
      SELECT ?1 AS result, CASE WHEN json_valid(?2) THEN ?2 ELSE '{}' END AS evidence
    ), refs AS (
      SELECT value,type FROM proposed, json_each(json_array(${privateClaims}))
      UNION ALL
      SELECT value,type FROM proposed, json_each(json_array(${hostClaims})) WHERE ${numbers.hostReceipt}
    )
    SELECT 1 FROM refs JOIN managed_commands AS stored ON stored.request_id=refs.value
    WHERE refs.type='text' AND stored.request_id<>?3 AND stored.phase='resolved' AND stored.claim_version=1
      AND CASE WHEN json_valid(stored.evidence) AND json_valid(stored.result)
        THEN json_extract(stored.evidence,'$.operation')='queue-delete'
        AND json_extract(stored.result,'$.controlOutcome')='accepted' END LIMIT 1`)
      .get(receipt.result, receipt.evidence, receipt.request_id)
  )
    throw new Error("request-id-reused-with-different-input");
}

function queueMigrationNumberReserved(
  db: DatabaseSync,
  id: string,
  excluding?: QueueMigrationOwner,
): boolean {
  if (!hasQueueMigrationJournal(db)) return false;
  return !!db
    .prepare(`SELECT 1 FROM dsh_queue_migrations
      WHERE (?1=request_id OR CASE WHEN json_valid(record) THEN ?1 IN (
        json_extract(record,'$.queueId'),json_extract(record,'$.requestId')
      ) END)
        AND (?2 IS NULL OR NOT (scope=?2 AND request_id=?3)) LIMIT 1`)
    .get(id, excluding?.scope ?? null, excluding?.requestId ?? null);
}

/** A removed serial item can still own a number. Claude's native schedule has its own claim path. */
export function queueAttemptOwned(
  db: DatabaseSync,
  requestId: string,
  tail?: QueueTailReference,
  receipt?: WrittenQueueReceipt,
  attachment?: QueueAttachmentReference,
): boolean {
  return (
    queueAttemptReserved(db, requestId, receipt?.item) ||
    queueCommandNumberReferenced(
      db,
      requestId,
      tail?.requestId === requestId ? tail : undefined,
      receipt?.request_id === requestId ? receipt : undefined,
      attachment,
    ) ||
    queueMigrationNumberReserved(db, requestId) ||
    (requestId[14] === "8" &&
      queueEvidenceSnapshot(db, [], { sessionId: "", workspaceId: "" }).lineageOwns(requestId))
  );
}

/** Validate the complete proposed set before claiming any of these IDs. */
export function queueIdsAvailable(
  db: DatabaseSync,
  ids: readonly string[],
  excluding?: QueueMigrationOwner,
): boolean {
  if (new Set(ids).size !== ids.length) return false;
  const commands = db.prepare("SELECT 1 FROM managed_commands WHERE request_id=?");
  const unoccupied = ids.every(
    (id) =>
      !commands.get(id) &&
      !queueAttemptReserved(db, id) &&
      !queueCommandNumberReferenced(db, id) &&
      !queueMigrationNumberReserved(db, id, excluding),
  );
  // A reconstructible old number can be reserved even once its queue row has gone.
  if (!unoccupied) return false;
  const derived = ids.filter((id) => id[14] === "8");
  if (!derived.length) return true;
  const history = queueEvidenceSnapshot(db, [], { sessionId: "", workspaceId: "" });
  return derived.every((id) => !history.lineageOwns(id));
}

/** After our write, only the exact item reservation and its own D → D′ link may occupy D′. */
export function queueSuccessorUnclaimed(db: DatabaseSync, owner: QueueSuccessor): boolean {
  const { attempt, id, predecessor } = owner;
  return (
    attempt === replacementDispatchId(id, predecessor) &&
    !db.prepare("SELECT 1 FROM managed_commands WHERE request_id=?").get(attempt) &&
    !queueAttemptReserved(db, attempt, { key: owner.key, id, attempt }) &&
    !queueCommandNumberReferenced(db, attempt) &&
    !queueMigrationNumberReserved(db, attempt) &&
    !queueEvidenceSnapshot(db, [], { sessionId: "", workspaceId: "" }, owner).lineageOwns(attempt)
  );
}
