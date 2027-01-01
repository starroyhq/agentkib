// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import {
  acceptNativeControlReceipt,
  readControlReceipt,
} from "../../../packages/backend/src/control-receipt";
import {
  beginManagedLedgerWrite,
  finishManagedCommand,
  observeManagedCommandCompletion,
  openManagedLedger,
  resolvePreparedManagedCommand,
} from "../../../packages/backend/src/managed-ledger";
import {
  bindLocalControlReceiptInTransaction,
  finishControlReceiptInTransaction,
  type ControlReceiptWrite,
} from "../../../packages/backend/src/sessions/control-receipts";

const owner = {
  requestId: "1ba566d5-290a-4042-bcc1-0c132d3f37b8",
  sessionId: "session",
  deviceId: "device-a",
  fingerprint: "original-input",
};

const accepted = {
  accepted: true,
  completed: true,
  controlOutcome: "accepted",
  requestId: owner.requestId,
  sessionId: owner.sessionId,
  runtimeBootId: "original-boot",
};
const declined = {
  ...accepted,
  accepted: false,
  completed: false,
  controlOutcome: "not-dispatched",
  reason: "control-outcome-unconfirmed",
};
const waiting = {
  ...accepted,
  completed: false,
  status: "waiting-for-owner",
};
const ordinaryEvidence = { operation: "send", runtimeBootId: "original-boot" };
const scheduledEvidence = { ...ordinaryEvidence, deviceId: owner.deviceId };
const archiveEvidence = {
  operation: "queue-delete",
  executionMode: "antigravity-acp-managed",
  archivedQueueDiscard: { itemId: "kept-archive" },
};
const withdrawalEvidence = {
  operation: "queue-delete",
  executionMode: "antigravity-acp-managed",
  queueProofV1: { kind: "withdraw" },
};
const serialEvidence = { operation: "queue-delete", executionMode: "devin-print" };
const nativeDshEvidence = {
  operation: "queue-delete",
  executionMode: "dsh-follower",
  runtimeBootId: "original-boot",
  commandId: "native-command",
  runtimeId: "native-runtime",
  nativeId: "native-session",
  itemId: "native-queue-item",
};
const nativeCodexEvidence = {
  operation: "queue-delete",
  executionMode: "codex-managed",
  workspaceId: "native-workspace",
  runtimeBootId: "original-boot",
  expectedRevision: 4,
  turnId: null,
  nativeRequestId: null,
};
const nativeCodexAccepted = {
  accepted: true,
  completed: true,
  requestId: owner.requestId,
  sessionId: owner.sessionId,
  runtimeBootId: "original-boot",
};

const rows = [
  { row: "absent", phase: undefined, result: null, evidence: ordinaryEvidence, durable: false },
  { row: "prepared", phase: "prepared", result: null, evidence: ordinaryEvidence, durable: false },
  {
    row: "dispatched",
    phase: "dispatched",
    result: null,
    evidence: ordinaryEvidence,
    durable: false,
  },
  {
    row: "refinable result",
    phase: "resolved",
    result: waiting,
    evidence: ordinaryEvidence,
    durable: false,
  },
  {
    row: "archive discard",
    phase: "resolved",
    result: accepted,
    evidence: archiveEvidence,
    durable: true,
  },
  {
    row: "proved withdrawal",
    phase: "resolved",
    result: accepted,
    evidence: withdrawalEvidence,
    durable: true,
  },
  {
    row: "serial withdrawal without private proof",
    phase: "resolved",
    result: accepted,
    evidence: serialEvidence,
    durable: true,
  },
  {
    row: "DSH-shaped private withdrawal",
    phase: "resolved",
    result: accepted,
    evidence: { ...nativeDshEvidence, queueProofV1: { kind: "withdraw" } },
    durable: true,
  },
] as const;

const payloads = [
  { payload: "identical result", evidence: ordinaryEvidence, requiresQueueEffect: false },
  { payload: "new refusal", evidence: ordinaryEvidence, requiresQueueEffect: false },
  { payload: "archive evidence", evidence: archiveEvidence, requiresQueueEffect: true },
  { payload: "withdrawal evidence", evidence: withdrawalEvidence, requiresQueueEffect: true },
  { payload: "serial acceptance", evidence: serialEvidence, requiresQueueEffect: true },
  {
    payload: "serial contradictory acceptance",
    evidence: { operation: "queue-delete", executionMode: "antigravity-acp-managed" },
    requiresQueueEffect: true,
  },
  {
    payload: "withdrawal missing execution mode",
    evidence: { operation: "queue-delete", runtimeBootId: "old-boot" },
    requiresQueueEffect: true,
  },
  {
    payload: "native Codex acceptance",
    evidence: { operation: "queue-delete", executionMode: "codex-managed" },
    requiresQueueEffect: true,
  },
  {
    payload: "independent Claude acceptance",
    evidence: { operation: "queue-delete", executionMode: "claude-managed" },
    requiresQueueEffect: false,
  },
  {
    payload: "terminal Claude acceptance",
    evidence: { operation: "queue-delete", executionMode: "claude-follower" },
    requiresQueueEffect: false,
  },
  {
    payload: "unknown result",
    evidence: ordinaryEvidence,
    requiresQueueEffect: false,
  },
] as const;

const routes = ["direct", "prebound", "scheduled refusal"] as const;
const ownership = [
  { identity: "matching", fields: {} },
  { identity: "other device", fields: { deviceId: "device-b" } },
  { identity: "other session", fields: { sessionId: "other-session" } },
  { identity: "other input", fields: { fingerprint: "other-input" } },
] as const;

function loadReceipt(database: DatabaseSync) {
  return database.prepare("SELECT * FROM managed_commands WHERE request_id=?").get(owner.requestId);
}

function observedWrites(database: DatabaseSync) {
  return database.prepare("SELECT count(*) AS count FROM receipt_matrix_writes").get()?.count;
}

type MatrixFact = Record<string, unknown>;

type StoredReceipt = {
  phase: string | undefined;
  result: MatrixFact | null;
  evidence: MatrixFact | null;
  claimVersion?: 0 | 1 | 2;
  encodedEvidence?: string;
  encodedResult?: string;
};

async function fixture(row: StoredReceipt) {
  const directory = await mkdtemp(join(tmpdir(), "ak-control-receipt-shape-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const open = () => openManagedLedger(directory, true)!;
  const database = open();
  try {
    if (row.phase)
      database
        .prepare(
          "INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,result,device_id,evidence,claim_version) VALUES(?,?,?,?,?,?,?,?)",
        )
        .run(
          owner.requestId,
          owner.sessionId,
          owner.fingerprint,
          row.phase,
          row.encodedResult ?? (row.result ? JSON.stringify(row.result) : null),
          owner.deviceId,
          row.encodedEvidence ?? (row.evidence === null ? null : JSON.stringify(row.evidence)),
          row.claimVersion ?? 1,
        );
    database.exec(`
      CREATE TABLE receipt_matrix_writes(sequence INTEGER PRIMARY KEY);
      CREATE TRIGGER observe_receipt_insert AFTER INSERT ON managed_commands
        BEGIN INSERT INTO receipt_matrix_writes VALUES(NULL); END;
      CREATE TRIGGER observe_receipt_update AFTER UPDATE OF result ON managed_commands
        BEGIN INSERT INTO receipt_matrix_writes VALUES(NULL); END;
    `);
    return { directory, open, before: loadReceipt(database) };
  } finally {
    database.close();
  }
}

const localEdges = rows.flatMap((row) =>
  payloads.flatMap((payload) =>
    routes.flatMap((route) =>
      ownership.map((identity) => ({ ...row, ...payload, ...identity, route })),
    ),
  ),
);

// Receipt-only APIs carry no independently sourced current boot. The original boot
// remains in the proposed and persisted results, and the queue-effect path checks it.
it.each(localEdges)(
  "receipt edge $route / $row / $payload / $identity",
  async ({
    row,
    phase,
    result,
    durable,
    route,
    evidence,
    payload,
    requiresQueueEffect,
    identity,
    fields,
  }) => {
    // The expected disposition is calculated from named axes, independently of the writer.
    const { open, before } = await fixture(rows.find((state) => state.row === row)!);
    const proposed =
      payload === "identical result"
        ? Object.fromEntries(Object.entries(result ?? accepted).reverse())
        : payload === "new refusal"
          ? declined
          : payload === "unknown result"
            ? { ...declined, controlOutcome: "unknown" }
            : {
                ...accepted,
                ...(payload === "serial contradictory acceptance" && {
                  accepted: false,
                  completed: false,
                }),
                auditSequence: 2,
              };
    const boundOwner = { ...owner, ...fields };
    const proposedEvidence =
      route === "scheduled refusal" ? { ...evidence, deviceId: boundOwner.deviceId } : evidence;
    const failed =
      requiresQueueEffect ||
      (route === "scheduled refusal" &&
        (phase !== undefined || payload !== "new refusal" || identity === "other session"))
        ? "control-outcome-unconfirmed"
        : phase && identity !== "matching"
          ? "request-id-reused-with-different-input"
          : durable && payload !== "identical result"
            ? "control-outcome-unconfirmed"
            : undefined;
    const writes = failed || durable ? 0 : 1;

    const database = open();
    try {
      beginManagedLedgerWrite(database);
      database.exec("SAVEPOINT receipt_attempt");
      const finish = () => {
        if (route === "prebound") {
          const binding = bindLocalControlReceiptInTransaction(
            database,
            boundOwner,
            "different-boot",
          );
          expect(binding.refusal).toBeUndefined();
          binding.finish!({ result: proposed, evidence });
        } else {
          finishControlReceiptInTransaction(
            database,
            { ...boundOwner, result: proposed, evidence: proposedEvidence },
            route === "scheduled refusal" ? "scheduled-refusal" : "command",
          );
        }
      };
      if (failed) expect(finish).toThrow(failed);
      else expect(finish).not.toThrow();
      expect(observedWrites(database)).toBe(writes);
      database.exec("RELEASE receipt_attempt");
      database.exec("COMMIT");
    } finally {
      database.close();
    }

    const reopened = open();
    try {
      const after = loadReceipt(reopened);
      expect(observedWrites(reopened)).toBe(writes);
      if (!writes) expect(after).toEqual(before);
      else {
        expect(after).toMatchObject({
          session_id: boundOwner.sessionId,
          device_id: boundOwner.deviceId,
          fingerprint: boundOwner.fingerprint,
          phase: "resolved",
          result: JSON.stringify(proposed),
          evidence: before?.evidence ?? JSON.stringify(proposedEvidence),
        });
      }
    } finally {
      reopened.close();
    }
  },
);

it.each(rows.flatMap((row) => [false, true].map((same) => ({ ...row, same }))))(
  "ledger finish $row / identical=$same",
  async ({ row, phase, durable, result, same }) => {
    const { directory, open, before } = await fixture(rows.find((state) => state.row === row)!);
    const proposed = same
      ? Object.fromEntries(Object.entries(result ?? accepted).reverse())
      : declined;
    const finish = () => finishManagedCommand(directory, owner.requestId, proposed);
    if (durable && !same) expect(finish).toThrow("control-outcome-unconfirmed");
    else expect(finish).not.toThrow();
    const reopened = open();
    try {
      if (!phase || durable) {
        expect(loadReceipt(reopened)).toEqual(before);
        expect(observedWrites(reopened)).toBe(0);
      } else {
        expect(loadReceipt(reopened)).toMatchObject({
          phase: "resolved",
          result: JSON.stringify(proposed),
          evidence: before?.evidence,
        });
        expect(observedWrites(reopened)).toBe(1);
      }
    } finally {
      reopened.close();
    }
  },
);

const q7HostEvidence = [
  { origin: "AGY", evidence: { ...serialEvidence, executionMode: "antigravity-acp-managed" } },
  { origin: "Devin", evidence: serialEvidence },
  { origin: "DSH host", evidence: { ...serialEvidence, executionMode: "dsh-follower" } },
  { origin: "Codex host", evidence: { ...serialEvidence, executionMode: "codex-managed" } },
];

it.each(
  q7HostEvidence.flatMap((source) =>
    (["direct", "prebound", "ledger", "scheduled refusal"] as const).flatMap((route) =>
      [false, true].map((same) => ({ ...source, route, same })),
    ),
  ),
)("Q7 retained $origin refusal / $route / identical=$same", async ({ route, evidence, same }) => {
  const { directory, open, before } = await fixture({
    ...rows[3],
    evidence,
    result: declined,
  });
  const result = same
    ? Object.fromEntries(Object.entries(declined).reverse())
    : nativeCodexAccepted;
  const database = open();
  try {
    const finish = () => {
      if (route === "ledger") return finishManagedCommand(directory, owner.requestId, result);
      if (route === "prebound")
        return bindLocalControlReceiptInTransaction(database, owner, "original-boot").finish!({
          result,
          evidence: ordinaryEvidence,
        });
      finishControlReceiptInTransaction(
        database,
        { ...owner, result, evidence: scheduledEvidence },
        route === "scheduled refusal" ? "scheduled-refusal" : "command",
      );
    };
    if (route !== "ledger") beginManagedLedgerWrite(database);
    if (same && route !== "scheduled refusal") expect(finish).not.toThrow();
    else expect(finish).toThrow("control-outcome-unconfirmed");
    if (route !== "ledger") database.exec("COMMIT");
  } finally {
    database.close();
  }
  const reopened = open();
  try {
    expect(loadReceipt(reopened)).toEqual(before);
    expect(observedWrites(reopened)).toBe(0);
  } finally {
    reopened.close();
  }
  expect(
    readControlReceipt(directory, { requestId: owner.requestId, deviceId: owner.deviceId }),
  ).toMatchObject({
    status: "not-dispatched",
    ack: declined,
  });
});

it.each(["prepared", "dispatched", "native recovery"] as const)(
  "Q7 $0 completion cannot manufacture a host withdrawal",
  async (route) => {
    const { directory, open, before } = await fixture({
      ...rows[1],
      phase: route === "prepared" ? "prepared" : "dispatched",
      evidence: { ...serialEvidence, workspaceId: "workspace", runtimeBootId: "original-boot" },
    });
    const database = open();
    try {
      if (route === "prepared") {
        beginManagedLedgerWrite(database);
        expect(() =>
          resolvePreparedManagedCommand(database, owner.sessionId, {
            requestId: owner.requestId,
            result: accepted,
          }),
        ).toThrow("control-outcome-unconfirmed");
        database.exec("COMMIT");
      } else {
        expect(() =>
          route === "dispatched"
            ? observeManagedCommandCompletion(
                directory,
                owner.sessionId,
                { permitMissingRequestId: false },
                serialEvidence,
                accepted,
              )
            : acceptNativeControlReceipt(directory, owner.deviceId, {
                found: true,
                requestId: owner.requestId,
                sessionId: owner.sessionId,
                workspaceId: "workspace",
                operation: "queue-delete",
                status: "unknown",
                runtimeBootId: "original-boot",
              }),
        ).toThrow("control-outcome-unconfirmed");
      }
      expect(loadReceipt(database)).toEqual(before);
      expect(observedWrites(database)).toBe(0);
    } finally {
      database.close();
    }
  },
);

it("settles a prepared managed command through the registered settlement root", async () => {
  const { open, before } = await fixture({ ...rows[1], evidence: serialEvidence });
  const database = open();
  try {
    beginManagedLedgerWrite(database);
    expect(() =>
      resolvePreparedManagedCommand(database, owner.sessionId, {
        requestId: owner.requestId,
        result: declined,
      }),
    ).not.toThrow();
    database.exec("COMMIT");
    expect(loadReceipt(database)).toMatchObject({
      request_id: owner.requestId,
      phase: "resolved",
      result: JSON.stringify(declined),
    });
  } finally {
    database.close();
  }
  expect(before).toMatchObject({ phase: "prepared" });
});

it("withholds an unproven prepared managed command at the registered settlement root", async () => {
  const { open, before } = await fixture({ ...rows[1], evidence: serialEvidence });
  const database = open();
  try {
    beginManagedLedgerWrite(database);
    expect(() =>
      resolvePreparedManagedCommand(database, owner.sessionId, {
        requestId: owner.requestId,
        result: accepted,
      }),
    ).toThrow("control-outcome-unconfirmed");
    database.exec("COMMIT");
    expect(loadReceipt(database)).toEqual(before);
  } finally {
    database.close();
  }
});

const nativeReceiptStyles = { codex: "implicit", dsh: "explicit" } as const;

type EvidenceFixture = Pick<StoredReceipt, "evidence" | "encodedEvidence"> & {
  label: string;
  kind: "ordinary" | "atomic" | "host" | "codex" | "dsh";
};

const retainedEvidenceAxes: EvidenceFixture[] = [
  { label: "send", evidence: ordinaryEvidence, kind: "ordinary" },
  { label: "SQL null", evidence: null, kind: "ordinary" },
  { label: "non-object JSON", evidence: null, encodedEvidence: "[]", kind: "ordinary" },
  { label: "malformed JSON", evidence: null, encodedEvidence: "{", kind: "ordinary" },
  { label: "missing operation", evidence: {}, kind: "ordinary" },
  ...["claude-managed", "claude-follower"].map((executionMode): EvidenceFixture => ({
    label: executionMode,
    evidence: { operation: "queue-delete", executionMode },
    kind: "ordinary",
  })),
  ...q7HostEvidence.map(({ origin, evidence }): EvidenceFixture => ({
    label: origin,
    evidence,
    kind: "host",
  })),
  { label: "host without mode", evidence: { operation: "queue-delete" }, kind: "host" },
  { label: "archive marker", evidence: archiveEvidence, kind: "atomic" },
  { label: "private withdraw proof", evidence: withdrawalEvidence, kind: "atomic" },
  {
    label: "attachment withdrawal marker",
    evidence: { ...serialEvidence, queuedWithdrawal: { itemId: "attachment-item" } },
    kind: "atomic",
  },
  { label: "native Codex", evidence: nativeCodexEvidence, kind: "codex" },
  { label: "native DSH", evidence: nativeDshEvidence, kind: "dsh" },
  {
    label: "native DSH with private marker",
    evidence: { ...nativeDshEvidence, queueProofV1: { kind: "withdraw" } },
    kind: "atomic",
  },
  {
    label: "native Codex with private marker",
    evidence: { ...nativeCodexEvidence, queuedWithdrawal: null },
    kind: "atomic",
  },
  ...["commandId", "runtimeId", "nativeId", "itemId"].map((key): EvidenceFixture => ({
    label: "native DSH missing " + key,
    evidence: { ...nativeDshEvidence, [key]: "" },
    kind: "host",
  })),
  ...[
    { field: "workspaceId", value: null },
    { field: "runtimeBootId", value: "" },
    { field: "expectedRevision", value: -1 },
    { field: "expectedRevision", value: Number.MAX_SAFE_INTEGER + 1 },
    { field: "turnId", value: false },
    { field: "nativeRequestId", value: "not-a-delete" },
  ].map(({ field, value }): EvidenceFixture => ({
    label: "native Codex invalid " + field + "=" + String(value),
    evidence: { ...nativeCodexEvidence, [field]: value },
    kind: "host",
  })),
];

const proposedEvidenceAxes = [
  { evidenceName: "ordinary", evidence: ordinaryEvidence, kind: "ordinary" },
  { evidenceName: "host withdrawal", evidence: serialEvidence, kind: "host" },
  { evidenceName: "native Codex", evidence: nativeCodexEvidence, kind: "codex" },
  { evidenceName: "native DSH", evidence: nativeDshEvidence, kind: "dsh" },
  { evidenceName: "protected withdrawal", evidence: archiveEvidence, kind: "atomic" },
] as const;

const receiptPhases = [
  { phase: "prepared", label: "prepared" },
  { phase: "dispatched", label: "dispatched" },
  { phase: "resolved", label: "resolved" },
] as const;

const uncertain = { ...declined, controlOutcome: "unknown" };
const storedResultAxes = [
  { oldName: "SQL null", result: null, state: "unsettled" },
  { oldName: "not dispatched", result: declined, state: "terminal" },
  { oldName: "ack unknown", result: uncertain, state: "unknown" },
  { oldName: "explicit accepted", result: accepted, state: "terminal", style: "explicit" },
  { oldName: "native accepted", result: nativeCodexAccepted, state: "terminal", style: "implicit" },
  {
    oldName: "contradictory status",
    result: { ...declined, status: "accepted" },
    state: "terminal",
    style: "contradictory",
  },
  { oldName: "malformed result", result: null, encodedResult: "{", state: "unsettled" },
] as const;

const proposalAxes = [
  { proposal: "canonical replay", changes: false },
  { proposal: "host accepted", result: accepted, style: "explicit" },
  { proposal: "native accepted", result: nativeCodexAccepted, style: "implicit" },
  { proposal: "status-only accepted", result: { status: "accepted" }, style: "contradictory" },
  {
    proposal: "contradictory accepted",
    result: { ...accepted, accepted: false },
    style: "contradictory",
  },
  { proposal: "late refusal", result: { ...declined, reason: "access-changed" }, style: "neutral" },
  { proposal: "still unknown", result: uncertain, style: "neutral" },
] as const;

function proposalFor(edge: (typeof proposalAxes)[number], original: MatrixFact | null): MatrixFact {
  if ("result" in edge) return edge.result;
  return Object.fromEntries(Object.entries(original ?? waiting).reverse());
}

// These two blocks keep retained and incoming evidence axes independent. The
// first block samples the persisted identity at each effective result class.
// The second crosses all incoming classes where insertion or an update can
// use them. Independent completion has no evidence input of its own.
const retainedEdges = retainedEvidenceAxes.flatMap((shape) =>
  receiptPhases.flatMap(({ phase }) =>
    storedResultAxes.flatMap((previous) =>
      proposalAxes.flatMap((proposal) =>
        (["direct", "prebound", "ledger"] as const).map((route) => ({
          retained: shape.label,
          shape,
          phase,
          previous,
          oldName: previous.oldName,
          next: proposal,
          proposal: proposal.proposal,
          route,
          incoming: proposedEvidenceAxes[0],
          evidenceName: proposedEvidenceAxes[0].evidenceName,
        })),
      ),
    ),
  ),
);

const incomingEdges = [
  undefined,
  ...retainedEvidenceAxes.filter(({ label }) => label === "send" || label === "Devin"),
].flatMap((shape) =>
  proposedEvidenceAxes.flatMap((incoming) =>
    proposalAxes
      .filter((proposal) => "result" in proposal)
      .flatMap((proposal) =>
        (["direct", "prebound", "scheduled refusal"] as const)
          .filter(
            (route) => !shape || incoming.kind !== "ordinary" || route === "scheduled refusal",
          )
          .map((route) => ({
            retained: shape?.label ?? "absent",
            shape,
            phase: shape ? "resolved" : undefined,
            previous: storedResultAxes[1],
            oldName: shape ? "not dispatched" : "absent",
            next: proposal,
            proposal: proposal.proposal,
            route,
            incoming,
            evidenceName: incoming.evidenceName,
          })),
      ),
  ),
);

it("enumerates each receipt census tuple once", () => {
  const edges = [...retainedEdges, ...incomingEdges];
  const keys = edges.map(({ route, retained, phase, oldName, evidenceName, proposal }) =>
    JSON.stringify([route, retained, phase, oldName, evidenceName, proposal]),
  );
  expect(new Set(keys).size).toBe(edges.length);
  expect(edges).toHaveLength(13035);
});

function predictedEffect(
  {
    shape,
    previous,
    phase,
    route,
    incoming,
    next,
  }: (typeof retainedEdges)[number] | (typeof incomingEdges)[number],
  identical: boolean,
): "blocked" | "read" | "write" {
  const style =
    "style" in next
      ? next.style
      : "style" in previous
        ? previous.style
        : previous.result === null
          ? "contradictory" // An absent result falls back to the in-flight owner-wait observation.
          : "neutral";
  if (route === "scheduled refusal")
    return !shape && incoming.kind === "ordinary" && next.proposal === "late refusal"
      ? "write"
      : "blocked";
  if (incoming.kind === "atomic" || (incoming.kind !== "ordinary" && style !== "neutral"))
    return "blocked";
  if (!shape || shape.kind === "ordinary") return "write";
  if (shape.kind === "atomic" || previous.state === "terminal")
    return phase === "resolved" && identical ? "read" : "blocked";
  if (style === "neutral") return "write";
  if (
    route === "ledger" &&
    (phase !== "resolved" || previous.state === "unknown") &&
    shape.kind in nativeReceiptStyles &&
    style === nativeReceiptStyles[shape.kind as keyof typeof nativeReceiptStyles]
  )
    return "write";
  return "blocked";
}

it.each([...retainedEdges, ...incomingEdges])(
  "Q7 census $route / $retained / $phase / $oldName / $evidenceName / $proposal",
  async (edge) => {
    const { shape, phase, previous, next, route, incoming } = edge;
    const result = proposalFor(next, previous.result);
    // The values have distinct reasons for a refusal and equivalent field order on replay.
    const identical =
      previous.result !== null &&
      Object.entries(previous.result).length === Object.entries(result).length &&
      Object.entries(previous.result).every(([key, value]) => result[key] === value);
    const effect = predictedEffect(edge, identical);
    const { directory, open, before } = await fixture({
      phase,
      evidence: shape?.evidence ?? null,
      encodedEvidence: shape?.encodedEvidence,
      result: previous.result,
      encodedResult: "encodedResult" in previous ? previous.encodedResult : undefined,
    });
    const database = open();
    try {
      const evidence =
        route === "scheduled refusal"
          ? { ...incoming.evidence, deviceId: owner.deviceId }
          : incoming.evidence;
      const finish = () => {
        if (route === "ledger") return finishManagedCommand(directory, owner.requestId, result);
        if (route === "prebound")
          return bindLocalControlReceiptInTransaction(database, owner, "original-boot").finish!({
            result,
            evidence,
          });
        finishControlReceiptInTransaction(
          database,
          { ...owner, result, evidence },
          route === "scheduled refusal" ? "scheduled-refusal" : "command",
        );
      };
      if (route !== "ledger") beginManagedLedgerWrite(database);
      if (effect === "blocked") expect(finish).toThrow("control-outcome-unconfirmed");
      else expect(finish).not.toThrow();
      if (route !== "ledger") database.exec("COMMIT");
      const reopened = open();
      try {
        expect(observedWrites(reopened)).toBe(effect === "write" ? 1 : 0);
        if (effect !== "write") expect(loadReceipt(reopened)).toEqual(before);
        else
          expect(loadReceipt(reopened)).toMatchObject({
            phase: "resolved",
            result: JSON.stringify(result),
            evidence: before ? before.evidence : JSON.stringify(evidence),
          });
      } finally {
        reopened.close();
      }
    } finally {
      database.close();
    }
  },
);

it.each(["prepared", "dispatched"] as const)(
  "native Codex completes its own %s withdrawal and later generic callbacks cannot rewrite it",
  async (phase) => {
    const row = {
      phase,
      result: null,
      evidence: nativeCodexEvidence,
    };
    const { directory, open } = await fixture(row);
    expect(() =>
      finishManagedCommand(directory, owner.requestId, nativeCodexAccepted),
    ).not.toThrow();
    expect(() => finishManagedCommand(directory, owner.requestId, declined)).toThrow(
      "control-outcome-unconfirmed",
    );
    expect(() =>
      finishManagedCommand(
        directory,
        owner.requestId,
        Object.fromEntries(Object.entries(nativeCodexAccepted).reverse()),
      ),
    ).not.toThrow();
    const reopened = open();
    try {
      expect(loadReceipt(reopened)).toMatchObject({
        phase: "resolved",
        evidence: JSON.stringify(row.evidence),
        result: JSON.stringify(nativeCodexAccepted),
      });
      expect(observedWrites(reopened)).toBe(1);
    } finally {
      reopened.close();
    }
  },
);

it.each([
  { shape: "current boot without an observation", generation: "original-boot", proof: "none" },
  { shape: "new boot without an observation", generation: "new-boot", proof: "none" },
  { shape: "new boot with the exact claim", generation: "new-boot", proof: "exact" },
  { shape: "new boot with a replaced native item", generation: "new-boot", proof: "wrong item" },
] as const)("binds native withdrawal recovery: $shape", async ({ generation, proof }) => {
  const { directory, open, before } = await fixture({
    phase: "dispatched",
    result: null,
    evidence: nativeDshEvidence,
  });
  const result = { ...accepted, runtimeBootId: generation };
  const observed =
    proof === "none"
      ? undefined
      : proof === "exact"
        ? nativeDshEvidence
        : { ...nativeDshEvidence, itemId: "replaced-item" };
  const allowed = generation === "original-boot" || proof === "exact";
  const finish = () => finishManagedCommand(directory, owner.requestId, result, observed);
  if (allowed) expect(finish).not.toThrow();
  else expect(finish).toThrow("control-outcome-unconfirmed");
  const reopened = open();
  try {
    expect(observedWrites(reopened)).toBe(allowed ? 1 : 0);
    if (allowed)
      expect(loadReceipt(reopened)).toMatchObject({
        phase: "resolved",
        result: JSON.stringify(result),
      });
    else expect(loadReceipt(reopened)).toEqual(before);
  } finally {
    reopened.close();
  }
});

const nativeClaimVersions = ([0, 1, 2] as const).flatMap((claimVersion) => [
  {
    claimVersion,
    mode: "Codex completes",
    evidence: nativeCodexEvidence,
    previous: null,
    result: nativeCodexAccepted,
  },
  {
    claimVersion,
    mode: "DSH completes",
    evidence: nativeDshEvidence,
    previous: null,
    result: accepted,
  },
  {
    claimVersion,
    mode: "DSH refreshes",
    evidence: nativeDshEvidence,
    previous: accepted,
    result: { ...accepted, live: { revision: 2 } },
  },
]);

it.each(nativeClaimVersions)(
  "requires the known native claim format when $mode (version $claimVersion)",
  async ({ claimVersion, evidence, previous, result }) => {
    const { directory, open, before } = await fixture({
      phase: previous ? "resolved" : "dispatched",
      result: previous,
      evidence,
      claimVersion,
    });
    if (previous)
      expect(() => finishManagedCommand(directory, owner.requestId, previous)).not.toThrow();
    const write = () => finishManagedCommand(directory, owner.requestId, result);
    if (claimVersion === 1) expect(write).not.toThrow();
    else expect(write).toThrow("control-outcome-unconfirmed");
    const reopened = open();
    try {
      expect(observedWrites(reopened)).toBe(claimVersion === 1 ? 1 : 0);
      expect(loadReceipt(reopened)).toEqual(
        claimVersion === 1
          ? {
              ...before,
              phase: "resolved",
              result: JSON.stringify(result),
              prune_after: expect.any(Number),
            }
          : before,
      );
    } finally {
      reopened.close();
    }
  },
);

const nativeResultEvidence = [
  { fact: "coherent acceptance", extra: {}, allowed: true },
  { fact: "legacy unknown", extra: { outcome: "unknown" }, allowed: false },
  {
    fact: "local queue acknowledgement",
    extra: { queuedSubmission: { id: "other" } },
    allowed: false,
  },
  { fact: "malformed completion", extra: { completionObserved: "yes" }, allowed: false },
  { fact: "wrong mode", extra: { executionMode: "acp-managed" }, allowed: false },
  { fact: "declined status", extra: { status: "not-dispatched" }, allowed: false },
] as const;

it.each([
  ...nativeResultEvidence.map((entry) => ({
    ...entry,
    mode: "Codex",
    evidence: nativeCodexEvidence,
    accepted: nativeCodexAccepted,
  })),
  ...nativeResultEvidence.map((entry) => ({
    ...entry,
    mode: "DSH",
    evidence: nativeDshEvidence,
    accepted,
  })),
])(
  "rejects counterevidence in the native $mode receipt: $fact",
  async ({ evidence, accepted, extra, allowed }) => {
    const { directory, open, before } = await fixture({
      phase: "dispatched",
      result: null,
      evidence,
    });
    const result = { ...accepted, ...extra };
    const write = () => finishManagedCommand(directory, owner.requestId, result);
    if (allowed) expect(write).not.toThrow();
    else expect(write).toThrow("control-outcome-unconfirmed");
    const reopened = open();
    try {
      expect(observedWrites(reopened)).toBe(allowed ? 1 : 0);
      expect(loadReceipt(reopened)).toEqual(
        allowed
          ? {
              ...before,
              phase: "resolved",
              result: JSON.stringify(result),
              prune_after: expect.any(Number),
            }
          : before,
      );
    } finally {
      reopened.close();
    }
  },
);

it.each([
  { fact: "accepted", previous: accepted, allowed: true },
  { fact: "not-dispatched", previous: declined, allowed: true },
  { fact: "mixed outcome", previous: { ...accepted, outcome: "unknown" }, allowed: false },
  { fact: "another boot", previous: { ...accepted, runtimeBootId: "other" }, allowed: false },
  { fact: "another request", previous: { ...accepted, requestId: "other" }, allowed: false },
  { fact: "another session", previous: { ...accepted, sessionId: "other" }, allowed: false },
])("refreshes only a bound terminal DSH result: $fact", async ({ previous, allowed }) => {
  const { directory, open, before } = await fixture({
    phase: "resolved",
    result: previous,
    evidence: nativeDshEvidence,
  });
  expect(() => finishManagedCommand(directory, owner.requestId, previous)).not.toThrow();
  const result = { ...previous, live: { revision: 2 } };
  const refresh = () => finishManagedCommand(directory, owner.requestId, result);
  if (allowed) expect(refresh).not.toThrow();
  else expect(refresh).toThrow("control-outcome-unconfirmed");
  const reopened = open();
  try {
    expect(observedWrites(reopened)).toBe(allowed ? 1 : 0);
    if (!allowed) expect(loadReceipt(reopened)).toEqual(before);
    else
      expect(loadReceipt(reopened)).toMatchObject({
        result: JSON.stringify(result),
        evidence: before?.evidence,
      });
  } finally {
    reopened.close();
  }
});

const retainedNativeFacts = [
  { fact: "coherent claim", extra: {}, allowed: true },
  { fact: "legacy unknown", extra: { outcome: "unknown" }, allowed: false },
  { fact: "claimed by another request", extra: { requestId: "other" }, allowed: false },
  { fact: "explicit refusal", extra: { controlOutcome: "not-dispatched" }, allowed: false },
] as const;

it.each([
  ...retainedNativeFacts.map((entry) => ({
    ...entry,
    mode: "Codex",
    evidence: nativeCodexEvidence,
    reply: nativeCodexAccepted,
  })),
  ...retainedNativeFacts.map((entry) => ({
    ...entry,
    mode: "DSH",
    evidence: nativeDshEvidence,
    reply: accepted,
  })),
])(
  "does not use a retained native $mode claim with $fact to confirm withdrawal",
  async ({ evidence, reply, extra, allowed }) => {
    const { directory, open, before } = await fixture({
      phase: "dispatched",
      result: null,
      evidence: { ...evidence, ...extra },
    });
    const write = () => finishManagedCommand(directory, owner.requestId, reply);
    if (allowed) expect(write).not.toThrow();
    else expect(write).toThrow("control-outcome-unconfirmed");
    const reopened = open();
    try {
      expect(observedWrites(reopened)).toBe(allowed ? 1 : 0);
      expect(loadReceipt(reopened)).toEqual(
        allowed
          ? {
              ...before,
              phase: "resolved",
              result: JSON.stringify(reply),
              prune_after: expect.any(Number),
            }
          : before,
      );
    } finally {
      reopened.close();
    }
  },
);

it("native DSH publishes a new snapshot after a legitimate queue completion", async () => {
  const row = { ...rows[1], evidence: nativeDshEvidence };
  const { directory, open } = await fixture(row);
  expect(() => finishManagedCommand(directory, owner.requestId, accepted)).not.toThrow();
  const published = { ...accepted, live: { revision: 2, status: "idle" } };
  expect(() => finishManagedCommand(directory, owner.requestId, published)).not.toThrow();
  const reopened = open();
  try {
    expect(loadReceipt(reopened)).toMatchObject({
      phase: "resolved",
      evidence: JSON.stringify(nativeDshEvidence),
      result: JSON.stringify(published),
    });
    expect(observedWrites(reopened)).toBe(2);
  } finally {
    reopened.close();
  }
});

it.each(routes.flatMap((route) => [false, true].map((rollback) => ({ route, rollback }))))(
  "late $route completion after the receipt first appears in the same transaction (rollback=$rollback)",
  async ({ route, rollback }) => {
    const { open } = await fixture(rows[0]);
    const database = open();
    try {
      beginManagedLedgerWrite(database);
      // Bind while the request is absent. The durable classification is sampled at finish.
      const bound = bindLocalControlReceiptInTransaction(database, owner, "original-boot");
      database.exec("SAVEPOINT first_effect");
      database
        .prepare(
          "INSERT INTO managed_commands(request_id,session_id,fingerprint,phase,result,device_id,evidence,claim_version) VALUES(?,?,?,'resolved',?,?,?,1)",
        )
        .run(
          owner.requestId,
          owner.sessionId,
          owner.fingerprint,
          JSON.stringify(accepted),
          owner.deviceId,
          JSON.stringify(archiveEvidence),
        );
      const committedPair = loadReceipt(database);
      const finish = (result: typeof accepted | typeof declined) => {
        if (route === "prebound") bound.finish!({ result, evidence: ordinaryEvidence });
        else
          finishControlReceiptInTransaction(
            database,
            {
              ...owner,
              result,
              evidence: route === "scheduled refusal" ? scheduledEvidence : ordinaryEvidence,
            },
            route === "scheduled refusal" ? "scheduled-refusal" : "command",
          );
      };
      database.exec("SAVEPOINT late_completion");
      expect(() => finish(declined)).toThrow("control-outcome-unconfirmed");
      if (route === "scheduled refusal")
        expect(() => finish(accepted)).toThrow("control-outcome-unconfirmed");
      else expect(() => finish(accepted)).not.toThrow();
      expect(loadReceipt(database)).toEqual(committedPair);
      expect(observedWrites(database)).toBe(1);
      database.exec("RELEASE late_completion");
      if (rollback) database.exec("ROLLBACK TO first_effect");
      database.exec("RELEASE first_effect");
      database.exec("COMMIT");
      const reopened = open();
      try {
        expect(loadReceipt(reopened)).toEqual(rollback ? undefined : committedPair);
        expect(observedWrites(reopened)).toBe(rollback ? 0 : 1);
      } finally {
        reopened.close();
      }
    } finally {
      database.close();
    }
  },
);

it.each(
  (["absent", "prepared"] as const).flatMap((row) =>
    (["ignore", "rewrite"] as const).flatMap((fault) =>
      routes
        .filter((route) => row === "absent" || route !== "scheduled refusal")
        .map((route) => ({ row, fault, route })),
    ),
  ),
)("receipt effect must survive SQLite $fault / $row / $route", async ({ row, fault, route }) => {
  const { open, before } = await fixture(rows.find((state) => state.row === row)!);
  const database = open();
  try {
    const sql =
      fault === "ignore"
        ? "SELECT RAISE(IGNORE)"
        : "UPDATE managed_commands SET result='{}' WHERE request_id=NEW.request_id";
    const timing = fault === "ignore" ? "BEFORE" : "AFTER";
    // UPDATE is needed for conflicts that have already entered the ledger.
    database.exec(`
        CREATE TEMP TRIGGER injected_receipt_insert ${timing} INSERT ON main.managed_commands
          BEGIN ${sql}; END;
        CREATE TEMP TRIGGER injected_receipt_update ${timing} UPDATE OF result ON main.managed_commands
          BEGIN ${sql}; END;
      `);
    const finish = () => {
      const facts =
        route === "scheduled refusal"
          ? { evidence: scheduledEvidence, result: declined }
          : { evidence: ordinaryEvidence, result: accepted };
      if (route === "prebound")
        bindLocalControlReceiptInTransaction(database, owner, "original-boot").finish!(facts);
      else
        finishControlReceiptInTransaction(
          database,
          { ...owner, ...facts },
          route === "scheduled refusal" ? "scheduled-refusal" : "command",
        );
    };
    beginManagedLedgerWrite(database);
    expect(finish).toThrow("control-outcome-unconfirmed");
    database.exec("ROLLBACK");
    expect(loadReceipt(database)).toEqual(before);
    expect(observedWrites(database)).toBe(0);
    database.exec("DROP TRIGGER injected_receipt_insert; DROP TRIGGER injected_receipt_update");
    beginManagedLedgerWrite(database);
    expect(finish).not.toThrow();
    database.exec("COMMIT");
    const reopened = open();
    try {
      expect(JSON.parse(String(loadReceipt(reopened)?.result))).toEqual(
        route === "scheduled refusal" ? declined : accepted,
      );
      expect(observedWrites(reopened)).toBe(1);
    } finally {
      reopened.close();
    }
  } finally {
    database.close();
  }
});

it.each(
  (["absent", "prepared"] as const).flatMap((row) =>
    routes
      .filter((route) => row === "absent" || route !== "scheduled refusal")
      .map((route) => ({ row, route })),
  ),
)(
  "rolls back a rewritten receipt when the caller commits anyway / $row / $route",
  async ({ row, route }) => {
    const { open, before } = await fixture(rows.find((state) => state.row === row)!);
    const database = open();
    try {
      const comparison =
        route === "scheduled refusal"
          ? { evidence: scheduledEvidence, result: declined }
          : { evidence: ordinaryEvidence, result: accepted };
      const event = row === "absent" ? "INSERT" : "UPDATE OF result";
      database.exec(`
      CREATE TABLE receipt_matrix_unrelated(timing TEXT PRIMARY KEY);
      CREATE TEMP TRIGGER injected_rewrite AFTER ${event} ON main.managed_commands
        BEGIN UPDATE managed_commands SET result='{}' WHERE request_id=NEW.request_id; END;
    `);

      const finish = () => {
        if (route === "prebound")
          bindLocalControlReceiptInTransaction(database, owner, "original-boot").finish!(
            comparison,
          );
        else
          finishControlReceiptInTransaction(
            database,
            { ...owner, ...comparison },
            route === "scheduled refusal" ? "scheduled-refusal" : "command",
          );
      };
      beginManagedLedgerWrite(database);
      database.exec("INSERT INTO receipt_matrix_unrelated VALUES('before')");
      expect(finish).toThrow("control-outcome-unconfirmed");
      expect(database.isTransaction).toBe(true);
      database.exec("INSERT INTO receipt_matrix_unrelated VALUES('after'); COMMIT");
      const reopened = open();
      try {
        expect(loadReceipt(reopened)).toEqual(before);
        expect(observedWrites(reopened)).toBe(0);
        expect(
          reopened.prepare("SELECT timing FROM receipt_matrix_unrelated ORDER BY rowid").all(),
        ).toEqual([{ timing: "before" }, { timing: "after" }]);
      } finally {
        reopened.close();
      }

      database.exec("DROP TRIGGER injected_rewrite");
      beginManagedLedgerWrite(database);
      expect(finish).not.toThrow();
      database.exec("COMMIT");
      expect(loadReceipt(database)?.result).toBe(JSON.stringify(comparison.result));
      expect(observedWrites(database)).toBe(1);
    } finally {
      database.close();
    }
  },
);

it.each(
  (["prebound", "direct", "rebind"] as const).flatMap((route) =>
    (["none", "submission", "tail", "rolled-back", "new-transaction"] as const).map((claim) => ({
      route,
      claim,
    })),
  ),
)("receipt ownership at the final write / $route / $claim", async ({ route, claim }) => {
  const { open } = await fixture(rows[0]);
  const database = open();
  try {
    beginManagedLedgerWrite(database);
    const bound = bindLocalControlReceiptInTransaction(database, owner, "original-boot");
    expect(bound.finish).toBeDefined();
    if (claim === "new-transaction") {
      database.exec("ROLLBACK");
      beginManagedLedgerWrite(database);
    }
    const peerId = "de04320d-0d14-43f1-8031-c0c61e966abb";
    const itemId = "556ce9b1-52d8-48b3-b3cc-73e539a5f681";
    const peer = {
      ...owner,
      requestId: peerId,
      sessionId: "other-session",
      result: {
        ...accepted,
        requestId: peerId,
        sessionId: "other-session",
        queuedSubmission: {
          id: itemId,
          requestId: claim === "tail" ? itemId : owner.requestId,
        },
      },
      evidence: {
        ...ordinaryEvidence,
        executionMode: "devin-print",
        ...(claim === "tail" && { queueTailV1: { requestId: owner.requestId, digest: "peer" } }),
      },
    };
    database.exec("SAVEPOINT peer");
    if (claim !== "none" && claim !== "new-transaction")
      finishControlReceiptInTransaction(database, peer);
    if (claim === "rolled-back") database.exec("ROLLBACK TO peer");
    database.exec("RELEASE peer");
    const facts = { result: accepted, evidence: ordinaryEvidence };
    try {
      if (route === "direct") finishControlReceiptInTransaction(database, { ...owner, ...facts });
      else {
        const receipt =
          route === "prebound"
            ? bound
            : bindLocalControlReceiptInTransaction(database, owner, "original-boot");
        receipt.finish?.(facts);
      }
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
    }
    database.exec("COMMIT");
    const reopened = open();
    try {
      const conflicts = claim === "submission" || claim === "tail";
      const expired = route === "prebound" && claim === "new-transaction";
      expect(loadReceipt(reopened)?.result ?? null).toBe(
        conflicts || expired ? null : JSON.stringify(accepted),
      );
      expect(
        reopened.prepare("SELECT request_id FROM managed_commands WHERE request_id=?").get(peerId),
      ).toEqual(conflicts ? { request_id: peerId } : undefined);
    } finally {
      reopened.close();
    }
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
});

it.each([
  "batch",
  "prepared",
  "outer savepoint",
  "shadowed savepoint",
  "quoted savepoint",
] as const)("verifies receipt ownership at the actual parent commit / %s", async (boundary) => {
  const { open } = await fixture(rows[0]);
  const database = open();
  try {
    const savepoint = boundary === "quoted savepoint" ? '"A""b"' : "outer_step";
    if (boundary.includes("savepoint")) database.exec(`SAVEPOINT ${savepoint}`);
    else beginManagedLedgerWrite(database);
    const finish = bindLocalControlReceiptInTransaction(database, owner, "original-boot");
    finish.finish!({ evidence: ordinaryEvidence, result: accepted });
    const peerId = "de04320d-0d14-43f1-8031-c0c61e966abb";
    const insert = () =>
      database
        .prepare(`INSERT INTO managed_commands(request_id,session_id,phase,fingerprint,result,evidence)
          VALUES(?,'other-session','resolved','peer',?,?)`)
        .run(
          peerId,
          JSON.stringify({
            queuedSubmission: { id: "another-item", requestId: owner.requestId },
          }),
          JSON.stringify({ ...ordinaryEvidence, executionMode: "devin-print" }),
        );
    if (boundary === "shadowed savepoint") {
      database.exec("SAVEPOINT outer_step");
      insert();
      database.exec("RELEASE outer_step");
    } else insert();
    const commit = () =>
      boundary === "prepared"
        ? database.prepare("COMMIT").run()
        : database.exec(
            boundary.includes("savepoint")
              ? `RELEASE ${boundary === "quoted savepoint" ? '[a"B]' : savepoint}`
              : "SELECT 1; COMMIT",
          );
    expect(commit).toThrow("request-id-reused-with-different-input");
    expect(database.isTransaction).toBe(true);
    database.exec("ROLLBACK");
    expect(loadReceipt(database)).toBeUndefined();
    expect(observedWrites(database)).toBe(0);
    expect(
      database.prepare("SELECT 1 FROM managed_commands WHERE request_id=?").get(peerId),
    ).toBeUndefined();
    beginManagedLedgerWrite(database);
    finishControlReceiptInTransaction(database, {
      ...owner,
      evidence: ordinaryEvidence,
      result: accepted,
    });
    database.exec("COMMIT");
    expect(loadReceipt(database)?.result).toBe(JSON.stringify(accepted));
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
});

it.each(["literal", "escaped value", "escaped field", "unrelated field", "invalid JSON"] as const)(
  "resolves only decoded queue references when scanning receipt numbers / %s",
  async (form) => {
    const { open } = await fixture(rows[0]);
    const database = open();
    try {
      beginManagedLedgerWrite(database);
      const binding = bindLocalControlReceiptInTransaction(database, owner, "original-boot");
      const number = owner.requestId;
      const encode = (value: string) => "\\u" + value.charCodeAt(0).toString(16).padStart(4, "0");
      const raw = {
        literal: JSON.stringify({ queueTailV1: { requestId: number } }),
        "escaped value": '{"queueTailV1":{"requestId":"' + [...number].map(encode).join("") + '"}}',
        "escaped field": '{"queueTailV1":{"\\u0072equestId":' + JSON.stringify(number) + "}}",
        "unrelated field": JSON.stringify({ another: number }),
        "invalid JSON": '{"queueTailV1": "' + number,
      }[form];
      database
        .prepare(`INSERT INTO managed_commands(request_id,session_id,phase,fingerprint,evidence)
        VALUES('unrelated-row','other-session','resolved','peer',?)`)
        .run(raw);
      const finish = () => binding.finish!({ evidence: ordinaryEvidence, result: accepted });
      if (["literal", "escaped value", "escaped field"].includes(form))
        expect(finish).toThrow("request-id-reused-with-different-input");
      else finish();
      database.exec("COMMIT");
      expect(loadReceipt(database)?.result ?? null).toBe(
        ["literal", "escaped value", "escaped field"].includes(form)
          ? null
          : JSON.stringify(accepted),
      );
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
    }
  },
);

it.each(["minimal", "same", "requestId", "sessionId", "fingerprint", "deviceId", "all"] as const)(
  "persists only the exact bound receipt identity / %s",
  async (shape) => {
    const { open } = await fixture(rows[0]);
    const candidate = { ...owner };
    for (const key of Object.keys(owner) as (keyof typeof owner)[]) {
      if (shape === key || shape === "all") candidate[key] = `different-${key}`;
    }
    const fields: ControlReceiptWrite = {
      ...candidate,
      result: { ...accepted, sessionId: candidate.sessionId, requestId: candidate.requestId },
      evidence: ordinaryEvidence,
    };
    const matches = shape === "minimal" || shape === "same";
    const database = open();
    try {
      beginManagedLedgerWrite(database);
      const bound = bindLocalControlReceiptInTransaction(database, owner, accepted.runtimeBootId);
      if (!bound.finish) throw new Error("fixture binding refused");
      const write = () =>
        bound.finish(
          shape === "minimal" ? { evidence: fields.evidence, result: fields.result } : fields,
        );
      if (matches) write();
      else expect(write).toThrow("control-outcome-unconfirmed");
      database.exec("COMMIT");
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
    }
    const reopened = open();
    try {
      expect(
        reopened
          .prepare(
            "SELECT request_id AS requestId, session_id AS sessionId, fingerprint, device_id AS deviceId FROM managed_commands WHERE phase='resolved'",
          )
          .all(),
      ).toEqual(matches ? [owner] : []);
    } finally {
      reopened.close();
    }
  },
);
