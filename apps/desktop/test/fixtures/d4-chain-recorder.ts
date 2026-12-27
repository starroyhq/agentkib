import { createHash } from "node:crypto";

export type D4Action = "direct-send" | "queue-add" | "queue-dispatch" | "retry";
export type D4Node =
  | "intent"
  | "prepared-claim"
  | "d-root"
  | "queue-admission"
  | "queue-item"
  | "request"
  | "dispatch-attempt"
  | "native-frame"
  | "receipt"
  | "settlement"
  | "manual-hold";
export type D4Phase =
  | "intent"
  | "prepared-claim"
  | "launch"
  | "queue-admission"
  | "queue-item"
  | "request"
  | "dispatch-attempt"
  | "native-frame"
  | "receipt"
  | "settlement"
  | "manual-hold";
export type D4ObservationWindow =
  | "read-to-bind"
  | "bind-to-first-write"
  | "first-write-to-commit"
  | "commit-to-receipt";
export type D4Terminal = "success" | "queued" | "rollback" | "unknown" | "manual-hold";

export type D4RootEvidence = Readonly<{
  serialQueueBound: string;
  physicalRoot: string;
  workerDispatchCard: string;
  leadTransferRevision: string;
}>;

export type D4ChainEvent = Readonly<{
  seq: number;
  node: D4Node;
  phase: D4Phase;
  intentId: string;
  action?: D4Action;
  rootId?: string;
  requestId?: string;
  originRequestId?: string;
  queueItemId?: string;
  attemptId?: string;
  frameId?: string;
  payloadHash?: string;
  status?: string;
  reason?: string;
  window?: D4ObservationWindow;
  mutation?: string;
  rootEvidence?: Partial<D4RootEvidence>;
  runtimeBootId?: string;
  fingerprint?: string;
  deviceId?: string;
  workspaceId?: string;
  executionMode?: string;
}>;

type D4Identity = Pick<
  D4ChainEvent,
  "runtimeBootId" | "fingerprint" | "deviceId" | "workspaceId" | "executionMode"
>;

export type D4ChainReport = Readonly<{
  ok: boolean;
  firstBrokenNode?: D4Node;
  reason?: string;
  events: readonly D4ChainEvent[];
  missing: readonly D4Node[];
  mismatches: readonly {
    node: D4Node;
    field: string;
    expected: unknown;
    actual: unknown;
  }[];
}>;

type D4Intent = D4ChainEvent & {
  node: "intent";
  action: D4Action;
  payloadHash: string;
};

const rootFields: (keyof D4RootEvidence)[] = [
  "serialQueueBound",
  "physicalRoot",
  "workerDispatchCard",
  "leadTransferRevision",
];
const identityFields: (keyof D4Identity)[] = [
  "runtimeBootId",
  "deviceId",
  "workspaceId",
  "executionMode",
];
const identityNodes = new Set<D4Node>([
  "queue-admission",
  "queue-item",
  "request",
  "dispatch-attempt",
  "native-frame",
  "receipt",
  "settlement",
]);

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function mismatch(
  node: D4Node,
  field: string,
  expected: unknown,
  actual: unknown,
): D4ChainReport["mismatches"][number] {
  return { node, field, expected, actual };
}

function validateNodeIdentity(
  event: D4ChainEvent,
  claim: D4ChainEvent,
  mismatches: D4ChainReport["mismatches"],
) {
  const fields = claim.fingerprint ? [...identityFields, "fingerprint" as const] : identityFields;
  for (const field of fields) {
    const expected = claim[field];
    const actual = event[field];
    if (!actual) mismatches.push(mismatch(event.node, field, "present", actual));
    else if (expected !== actual) mismatches.push(mismatch(event.node, field, expected, actual));
  }
}

export class D4ChainRecorder {
  #events: D4ChainEvent[] = [];
  #seq = 0;
  #manualHoldReason?: string;

  recordIntent(input: {
    intentId: string;
    action: D4Action;
    payload?: string;
    payloadHash?: string;
  }): D4Intent {
    const event = this.#append({
      node: "intent",
      phase: "intent",
      intentId: input.intentId,
      action: input.action,
      payloadHash: input.payloadHash ?? hash(input.payload ?? "synthetic payload"),
    }) as D4Intent;
    return event;
  }

  recordPreparedClaim(
    intent: D4Intent,
    input: {
      requestId?: string;
      fingerprint?: string;
      runtimeBootId?: string;
      deviceId?: string;
      workspaceId?: string;
      executionMode?: string;
    },
  ) {
    return this.#append({
      node: "prepared-claim",
      phase: "prepared-claim",
      intentId: intent.intentId,
      requestId: input.requestId,
      fingerprint: input.fingerprint,
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode,
      payloadHash: intent.payloadHash,
    });
  }

  recordRoot(intent: D4Intent, input: { rootId: string; evidence: Partial<D4RootEvidence> }) {
    return this.#append({
      node: "d-root",
      phase: "launch",
      intentId: intent.intentId,
      rootId: input.rootId,
      payloadHash: intent.payloadHash,
      rootEvidence: input.evidence,
    });
  }

  recordQueueAdmission(
    root: D4ChainEvent,
    input: { queueItemId: string; originRequestId: string; edition: string } & Partial<D4Identity>,
  ) {
    return this.#append({
      node: "queue-admission",
      phase: "queue-admission",
      intentId: root.intentId,
      rootId: root.rootId,
      queueItemId: input.queueItemId,
      originRequestId: input.originRequestId,
      status: "accepted",
      mutation: input.edition,
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode,
    });
  }

  recordQueueItem(
    admission: D4ChainEvent,
    input: { queueItemId: string; edition: string } & Partial<D4Identity>,
  ) {
    return this.#append({
      node: "queue-item",
      phase: "queue-item",
      intentId: admission.intentId,
      rootId: admission.rootId,
      queueItemId: input.queueItemId,
      originRequestId: admission.originRequestId,
      mutation: input.edition,
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode,
    });
  }

  recordRequest(
    root: D4ChainEvent,
    input: { requestId: string; payloadHash: string } & Partial<D4Identity>,
  ) {
    return this.#append({
      node: "request",
      phase: "request",
      intentId: root.intentId,
      rootId: root.rootId,
      requestId: input.requestId,
      payloadHash: input.payloadHash,
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode,
    });
  }

  recordDispatchAttempt(
    parent: D4ChainEvent,
    input: { attemptId: string; requestId: string; payloadHash: string } & Partial<D4Identity>,
  ) {
    return this.#append({
      node: "dispatch-attempt",
      phase: "dispatch-attempt",
      intentId: parent.intentId,
      action: "queue-dispatch",
      rootId: parent.rootId,
      queueItemId: parent.queueItemId,
      originRequestId: parent.originRequestId,
      requestId: input.requestId,
      attemptId: input.attemptId,
      payloadHash: input.payloadHash,
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode,
    });
  }

  recordNativeFrame(
    parent: D4ChainEvent,
    input: { requestId: string; frameId: string; payloadHash: string } & Partial<D4Identity>,
  ) {
    return this.#append({
      node: "native-frame",
      phase: "native-frame",
      intentId: parent.intentId,
      rootId: parent.rootId,
      requestId: input.requestId,
      attemptId: parent.attemptId,
      frameId: input.frameId,
      payloadHash: input.payloadHash,
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode,
    });
  }

  recordReceipt(
    parent: D4ChainEvent,
    input: {
      requestId: string;
      frameId?: string;
      payloadHash?: string;
      status: string;
    } & Partial<D4Identity>,
  ) {
    return this.#append({
      node: "receipt",
      phase: "receipt",
      intentId: parent.intentId,
      rootId: parent.rootId,
      requestId: input.requestId,
      attemptId: parent.attemptId,
      frameId: input.frameId,
      payloadHash: input.payloadHash,
      status: input.status,
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode,
    });
  }

  recordSettlement(
    parent: D4ChainEvent,
    input: {
      requestId: string;
      status: "committed" | "rolled-back" | "unknown";
      queueItemId?: string;
    } & Partial<D4Identity>,
  ) {
    return this.#append({
      node: "settlement",
      phase: "settlement",
      intentId: parent.intentId,
      rootId: parent.rootId,
      requestId: input.requestId,
      attemptId: parent.attemptId,
      queueItemId: input.queueItemId,
      status: input.status,
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode,
    });
  }

  recordObservationWindow(intent: D4Intent, window: D4ObservationWindow, mutation: string) {
    return this.#append({
      node: "manual-hold",
      phase: "manual-hold",
      intentId: intent.intentId,
      window,
      mutation,
      status: "observation-window",
    });
  }

  recordManualHold(intent: D4Intent, reason: string) {
    if (this.#manualHoldReason) return;
    this.#manualHoldReason = reason;
    this.#events.push(
      Object.freeze({
        seq: ++this.#seq,
        node: "manual-hold",
        phase: "manual-hold" as const,
        intentId: intent.intentId,
        reason,
        status: "manual-hold",
      }),
    );
  }

  events(intentId?: string) {
    return this.#events.filter((event) => !intentId || event.intentId === intentId);
  }

  assertChain(
    intentId: string,
    expected: { terminal: D4Terminal; action?: D4Action } = { terminal: "success" },
  ): D4ChainReport {
    const events = this.events(intentId);
    const mismatches: D4ChainReport["mismatches"] = [];
    const missing: D4Node[] = [];
    const first = events.find((event) => event.node === "intent") as D4Intent | undefined;
    if (!first) return this.#failure(events, "intent", "missing intent");
    if (!first.intentId) mismatches.push(mismatch("intent", "intentId", "present", first.intentId));
    if (!first.payloadHash)
      mismatches.push(mismatch("intent", "payloadHash", "present", first.payloadHash));
    if (expected.action && first.action !== expected.action)
      mismatches.push(mismatch("intent", "action", expected.action, first.action));
    if (expected.terminal === "manual-hold") {
      const writes = events.filter((event) =>
        [
          "prepared-claim",
          "d-root",
          "queue-admission",
          "queue-item",
          "request",
          "dispatch-attempt",
          "native-frame",
          "settlement",
        ].includes(event.node),
      );
      if (writes.length) mismatches.push(mismatch("manual-hold", "writes", 0, writes.length));
      return this.#finish(events, missing, mismatches, "manual-hold");
    }
    const hasQueue = events.some((event) => ["queue-admission", "queue-item"].includes(event.node));
    const preparedClaim = events.find((event) => event.node === "prepared-claim");
    const hasRequest = events.some((event) => event.node === "request");
    const hasAttempt = events.some((event) => event.node === "dispatch-attempt");
    const required: D4Node[] = ["intent", "d-root"];
    if (hasQueue) required.push("queue-admission", "queue-item");
    if (hasQueue) {
      if (expected.terminal !== "queued")
        required.push("dispatch-attempt", "native-frame", "receipt");
    } else required.push("request", "native-frame", "receipt");
    if (expected.terminal === "success" || expected.terminal === "rollback")
      required.push("settlement");
    for (const node of required)
      if (!events.some((event) => event.node === node)) missing.push(node);
    if (!preparedClaim) missing.push("prepared-claim");

    for (const node of [
      "intent",
      "prepared-claim",
      "d-root",
      "queue-admission",
      "queue-item",
      "request",
      "dispatch-attempt",
      "native-frame",
      "receipt",
      "settlement",
    ] as D4Node[]) {
      const count = events.filter((event) => event.node === node).length;
      if (count > 1) mismatches.push(mismatch(node, "count", 1, count));
    }

    if (expected.terminal === "queued" && !hasQueue)
      mismatches.push(mismatch("queue-admission", "branch", "queue", "direct"));
    if (hasQueue && hasRequest)
      mismatches.push(mismatch("request", "branch", "queue dispatch", "direct request"));
    if (!hasQueue && hasAttempt)
      mismatches.push(mismatch("dispatch-attempt", "branch", "direct request", "queue attempt"));
    if (hasQueue && expected.terminal === "queued" && hasAttempt)
      mismatches.push(
        mismatch("dispatch-attempt", "terminal", "queued without dispatch", "dispatched"),
      );
    if (first.action === "queue-dispatch" && expected.terminal === "queued")
      mismatches.push(mismatch("dispatch-attempt", "terminal", "queue dispatch", "queued"));
    if (first.action === "queue-add" && expected.terminal !== "queued")
      mismatches.push(mismatch("intent", "action", "queue-dispatch", first.action));
    if (expected.terminal === "queued") {
      const firstForbidden = events.find((event) =>
        ["request", "dispatch-attempt", "native-frame", "receipt", "settlement"].includes(
          event.node,
        ),
      );
      if (firstForbidden)
        mismatches.push(
          mismatch(firstForbidden.node, "branch", "queued without dispatch", "dispatched"),
        );
    }

    const root = events.find((event) => event.node === "d-root");
    if (preparedClaim) {
      const requiredClaimFields = [
        "requestId",
        "runtimeBootId",
        "deviceId",
        "workspaceId",
        "executionMode",
        ...(preparedClaim.fingerprint ? ["fingerprint"] : []),
      ] as const;
      for (const field of requiredClaimFields) {
        if (!preparedClaim[field])
          mismatches.push(mismatch("prepared-claim", field, "present", undefined));
      }
    }
    if (root) {
      if (!root.rootId) mismatches.push(mismatch("d-root", "rootId", "present", root.rootId));
      for (const field of rootFields) {
        if (!root.rootEvidence?.[field])
          mismatches.push(mismatch("d-root", `evidence.${field}`, "present", undefined));
      }
    }
    const payloadHash = first.payloadHash;
    for (const event of events) {
      if (
        event.node !== "intent" &&
        ["d-root", "request", "dispatch-attempt", "native-frame", "receipt"].includes(event.node)
      ) {
        if (!event.payloadHash)
          mismatches.push(mismatch(event.node, "payloadHash", "present", event.payloadHash));
        else if (event.payloadHash !== payloadHash)
          mismatches.push(mismatch(event.node, "payloadHash", payloadHash, event.payloadHash));
      }
      if (
        event.node !== "intent" &&
        event.node !== "manual-hold" &&
        event.node !== "prepared-claim"
      ) {
        if (!event.rootId) mismatches.push(mismatch(event.node, "rootId", "present", event.rootId));
        else if (root?.rootId && event.rootId !== root.rootId)
          mismatches.push(mismatch(event.node, "rootId", root.rootId, event.rootId));
      }
    }
    const request = events.find(
      (event) => event.node === "request" || event.node === "dispatch-attempt",
    );
    if (preparedClaim) {
      const linkedRequest =
        request?.requestId ??
        events.find((event) => event.node === "queue-admission")?.originRequestId;
      for (const field of identityFields)
        if (!preparedClaim[field])
          mismatches.push(mismatch("prepared-claim", field, "present", preparedClaim[field]));
      if (!preparedClaim.requestId)
        mismatches.push(mismatch("prepared-claim", "requestId", "present", undefined));
      else if (linkedRequest && preparedClaim.requestId !== linkedRequest)
        mismatches.push(
          mismatch("prepared-claim", "requestId", linkedRequest, preparedClaim.requestId),
        );
      for (const event of events)
        if (identityNodes.has(event.node)) validateNodeIdentity(event, preparedClaim, mismatches);
    }
    for (const event of events.filter((item) =>
      ["request", "dispatch-attempt", "native-frame", "receipt", "settlement"].includes(item.node),
    )) {
      if (!event.requestId)
        mismatches.push(mismatch(event.node, "requestId", "present", event.requestId));
      else if (request?.requestId && event.requestId !== request.requestId)
        mismatches.push(mismatch(event.node, "requestId", request!.requestId, event.requestId));
    }
    const nativeFrame = events.find((event) => event.node === "native-frame");
    const frames = events.filter((event) => event.node === "native-frame");
    if (frames.length > 1) mismatches.push(mismatch("native-frame", "count", 1, frames.length));
    const receipts = events.filter((event) => event.node === "receipt");
    const receipt = receipts[0];
    for (const event of receipts) {
      if (!event.status) mismatches.push(mismatch("receipt", "status", "present", event.status));
    }
    const settlement = events.find((event) => event.node === "settlement");
    const sequenceEdges: readonly [D4Node, D4Node][] = [
      ...(preparedClaim
        ? ([
            ["intent", "prepared-claim"],
            ["prepared-claim", "d-root"],
          ] as const)
        : (["intent", "d-root"] as const)),
      ...(hasQueue
        ? [
            ["d-root", "queue-admission"],
            ["queue-admission", "queue-item"],
            ...(expected.terminal !== "queued"
              ? [
                  ["queue-item", "dispatch-attempt"],
                  ["dispatch-attempt", "native-frame"],
                ]
              : []),
          ]
        : [
            ["d-root", "request"],
            ["request", "native-frame"],
          ]),
      ...(expected.terminal !== "queued" ? [["native-frame", "receipt"]] : []),
      ...(expected.terminal === "success" || expected.terminal === "rollback"
        ? [["receipt", "settlement"]]
        : []),
    ];
    for (const [beforeNode, afterNode] of sequenceEdges) {
      const before = events.find((event) => event.node === beforeNode);
      const after = events.find((event) => event.node === afterNode);
      if (before && after && before.seq >= after.seq)
        mismatches.push(
          mismatch(afterNode, "sequence", `${beforeNode} before ${afterNode}`, {
            beforeSeq: before.seq,
            afterSeq: after.seq,
          }),
        );
    }
    if (nativeFrame && !nativeFrame.frameId)
      mismatches.push(mismatch("native-frame", "frameId", "present", nativeFrame.frameId));
    if (nativeFrame && receipt && receipt.frameId !== nativeFrame.frameId)
      mismatches.push(mismatch("receipt", "frameId", nativeFrame.frameId, receipt.frameId));
    if (receipts.length > 1) mismatches.push(mismatch("receipt", "count", 1, receipts.length));
    const queueEvents = events.filter(
      (event) =>
        ["queue-admission", "queue-item", "dispatch-attempt"].includes(event.node) ||
        (hasQueue && event.node === "settlement"),
    );
    const queueItem = queueEvents.find((event) => event.queueItemId)?.queueItemId;
    const originRequest = events.find((event) => event.originRequestId)?.originRequestId;
    const edition = queueEvents.find((event) => event.mutation)?.mutation;
    for (const event of queueEvents) {
      if (!event.queueItemId)
        mismatches.push(mismatch(event.node, "queueItemId", "present", event.queueItemId));
      else if (queueItem && event.queueItemId !== queueItem)
        mismatches.push(mismatch(event.node, "queueItemId", queueItem, event.queueItemId));
      if (["queue-admission", "queue-item", "dispatch-attempt"].includes(event.node)) {
        if (!event.originRequestId)
          mismatches.push(
            mismatch(event.node, "originRequestId", "present", event.originRequestId),
          );
        else if (originRequest && event.originRequestId !== originRequest)
          mismatches.push(
            mismatch(event.node, "originRequestId", originRequest, event.originRequestId),
          );
      }
      if (["queue-admission", "queue-item"].includes(event.node)) {
        if (!event.mutation)
          mismatches.push(mismatch(event.node, "edition", "present", event.mutation));
        else if (edition && event.mutation !== edition)
          mismatches.push(mismatch(event.node, "edition", edition, event.mutation));
      }
    }
    const attempts = events.filter((event) =>
      ["dispatch-attempt", "native-frame", "receipt", "settlement"].includes(event.node),
    );
    const attempt = attempts.find((event) => event.attemptId)?.attemptId;
    if (events.some((event) => event.node === "dispatch-attempt")) {
      for (const event of attempts) {
        if (!event.attemptId)
          mismatches.push(mismatch(event.node, "attemptId", "present", event.attemptId));
        else if (attempt && event.attemptId !== attempt)
          mismatches.push(mismatch(event.node, "attemptId", attempt, event.attemptId));
      }
    }
    if (expected.terminal === "unknown") {
      if (!receipt || !["unknown", "outcome-unknown"].includes(receipt.status ?? ""))
        mismatches.push(mismatch("receipt", "status", "unknown", receipt?.status));
      if (settlement) mismatches.push(mismatch("settlement", "count", 0, 1));
    }
    if (
      (expected.terminal === "success" || expected.terminal === "rollback") &&
      (!receipt || ["unknown", "outcome-unknown"].includes(receipt.status ?? ""))
    )
      mismatches.push(mismatch("receipt", "status", "known outcome", receipt?.status));
    if (expected.terminal === "rollback" && settlement?.status !== "rolled-back")
      mismatches.push(mismatch("settlement", "status", "rolled-back", settlement?.status));
    if (expected.terminal === "success" && settlement?.status !== "committed")
      mismatches.push(mismatch("settlement", "status", "committed", settlement?.status));
    return this.#finish(events, missing, mismatches);
  }

  #append(event: Omit<D4ChainEvent, "seq">) {
    if (this.#manualHoldReason)
      throw new Error(`D4 recorder is in manual-hold: ${this.#manualHoldReason}`);
    const recorded = Object.freeze({ seq: ++this.#seq, ...event });
    this.#events.push(recorded);
    return recorded;
  }

  #failure(events: readonly D4ChainEvent[], node: D4Node, reason: string): D4ChainReport {
    return { ok: false, firstBrokenNode: node, reason, events, missing: [node], mismatches: [] };
  }

  #finish(
    events: readonly D4ChainEvent[],
    missing: D4Node[],
    mismatches: D4ChainReport["mismatches"],
    reason?: string,
  ): D4ChainReport {
    const firstBrokenNode =
      missing.find((node) => node !== "prepared-claim") ?? mismatches[0]?.node ?? missing[0];
    return {
      ok: !missing.length && !mismatches.length,
      ...(firstBrokenNode ? { firstBrokenNode } : {}),
      ...(reason ? { reason } : firstBrokenNode ? { reason: "chain evidence mismatch" } : {}),
      events,
      missing,
      mismatches,
    };
  }
}
