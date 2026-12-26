import {
  D4ChainRecorder,
  type D4ChainEvent,
  type D4ChainReport,
  type D4Intent,
  type D4RootEvidence,
  type D4Terminal,
} from "./d4-chain-recorder";

export type AntigravityD4Gate =
  | "launch"
  | "handshake"
  | "session"
  | "prompt"
  | "receipt"
  | "settlement";

type AgyGateEvent = Readonly<{
  gate: AntigravityD4Gate;
  seq: number;
  intentId: string;
  requestId?: string;
  nativeId?: string;
  frameId?: string;
  physicalRoot?: string;
  workspaceId?: string;
  runtimeBootId?: string;
  deviceId?: string;
  serialQueueBound?: string;
  workerDispatchCard?: string;
  leadTransferRevision?: string;
  rootId?: string;
  status?: string;
}>;

export type AntigravityD4Report = D4ChainReport &
  Readonly<{
    agyGates: readonly AgyGateEvent[];
    gateMismatches: readonly {
      gate: AntigravityD4Gate;
      field: string;
      expected: unknown;
      actual: unknown;
    }[];
  }>;

export type AntigravityD4Root = D4RootEvidence &
  Readonly<{
    rootId: string;
    workspaceId: string;
    runtimeBootId: string;
    deviceId: string;
  }>;

export type AntigravityFirstWriteObservation = Readonly<{
  source: "antigravity-first-write";
  requestId: string;
  nativeId: string;
  rootId: string;
  workspaceId: string;
  runtimeBootId: string;
  deviceId: string;
  physicalRoot: string;
  serialQueueBound: string;
  workerDispatchCard: string;
  leadTransferRevision: string;
}>;

const gateOrder: readonly AntigravityD4Gate[] = [
  "launch",
  "handshake",
  "session",
  "prompt",
  "receipt",
  "settlement",
];

const firstBrokenNode: Record<AntigravityD4Gate, D4ChainEvent["node"]> = {
  launch: "d-root",
  handshake: "request",
  session: "request",
  prompt: "native-frame",
  receipt: "receipt",
  settlement: "settlement",
};

/**
 * Test-only translation from the AGY lifecycle to the D4 recorder.
 *
 * `session` is an AGY target-enrichment observation on the same D4 request node.
 * It is intentionally not a second D4 node. `session/new` establishes the native
 * target, while `session/prompt` is the business frame represented by `native-frame`.
 */
export class AntigravityD4ChainAdapter {
  readonly recorder = new D4ChainRecorder();
  #intent?: D4Intent;
  #root?: D4ChainEvent;
  #request?: D4ChainEvent;
  #frame?: D4ChainEvent;
  #receipt?: D4ChainEvent;
  #rootEvidence?: AntigravityD4Root;
  #gates: AgyGateEvent[] = [];
  #gateSeq = 0;
  #manualHoldReason?: string;

  beginIntent(input: {
    intentId: string;
    prompt: string;
    action?: "direct-send" | "queue-dispatch";
  }) {
    this.#intent = this.recorder.recordIntent({
      intentId: input.intentId,
      action: input.action ?? "direct-send",
      payload: input.prompt,
    });
    return this.#intent;
  }

  observeLaunch(input: AntigravityD4Root) {
    const intent = this.#requireIntent("launch");
    this.#rootEvidence = input;
    this.#root = this.recorder.recordRoot(intent, {
      rootId: input.rootId,
      evidence: {
        serialQueueBound: input.serialQueueBound,
        physicalRoot: input.physicalRoot,
        workerDispatchCard: input.workerDispatchCard,
        leadTransferRevision: input.leadTransferRevision,
      },
    });
    this.#appendGate({
      gate: "launch",
      physicalRoot: input.physicalRoot,
      workspaceId: input.workspaceId,
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      serialQueueBound: input.serialQueueBound,
      workerDispatchCard: input.workerDispatchCard,
      leadTransferRevision: input.leadTransferRevision,
      rootId: input.rootId,
    });
    return this.#root;
  }

  observeHandshake(input: {
    requestId: string;
    payloadHash?: string;
    physicalRoot?: string;
    executionMode?: string;
    runtimeBootId?: string;
    workspaceId?: string;
    deviceId?: string;
    serialQueueBound?: string;
    workerDispatchCard?: string;
    leadTransferRevision?: string;
    rootId?: string;
  }) {
    const intent = this.#requireIntent("handshake");
    const root = this.#requireRoot();
    const request = this.recorder.recordRequest(root, {
      requestId: input.requestId,
      payloadHash: input.payloadHash ?? intent.payloadHash!,
    });
    this.#request = request;
    this.#appendGate({
      gate: "handshake",
      requestId: input.requestId,
      physicalRoot: input.physicalRoot ?? this.#rootEvidence?.physicalRoot,
      workspaceId: input.workspaceId ?? this.#rootEvidence?.workspaceId,
      runtimeBootId: input.runtimeBootId ?? this.#rootEvidence?.runtimeBootId,
      deviceId: input.deviceId ?? this.#rootEvidence?.deviceId,
      serialQueueBound: input.serialQueueBound ?? this.#rootEvidence?.serialQueueBound,
      workerDispatchCard: input.workerDispatchCard ?? this.#rootEvidence?.workerDispatchCard,
      leadTransferRevision: input.leadTransferRevision ?? this.#rootEvidence?.leadTransferRevision,
      rootId: input.rootId ?? this.#rootEvidence?.rootId,
      status: input.executionMode ?? "handshaken",
    });
    return request;
  }

  observeSession(input: {
    nativeId: string;
    requestId?: string;
    physicalRoot?: string;
    workspaceId?: string;
    runtimeBootId?: string;
    deviceId?: string;
    rootId?: string;
  }) {
    const request = this.#requireRequest("session");
    this.#appendGate({
      gate: "session",
      requestId: input.requestId ?? request.requestId,
      nativeId: input.nativeId,
      physicalRoot: input.physicalRoot ?? this.#rootEvidence?.physicalRoot,
      workspaceId: input.workspaceId ?? this.#rootEvidence?.workspaceId,
      runtimeBootId: input.runtimeBootId ?? this.#rootEvidence?.runtimeBootId,
      deviceId: input.deviceId ?? this.#rootEvidence?.deviceId,
      serialQueueBound: this.#rootEvidence?.serialQueueBound,
      workerDispatchCard: this.#rootEvidence?.workerDispatchCard,
      leadTransferRevision: this.#rootEvidence?.leadTransferRevision,
      rootId: input.rootId ?? this.#rootEvidence?.rootId,
      status: "session-ready",
    });
    return request;
  }

  observePrompt(input: {
    requestId?: string;
    frameId: string;
    payloadHash?: string;
    physicalRoot?: string;
    workspaceId?: string;
    runtimeBootId?: string;
    deviceId?: string;
    rootId?: string;
  }) {
    const intent = this.#requireIntent("prompt");
    const request = this.#requireRequest("prompt");
    const frame = this.recorder.recordNativeFrame(request, {
      requestId: input.requestId ?? request.requestId!,
      frameId: input.frameId,
      payloadHash: input.payloadHash ?? intent.payloadHash!,
    });
    this.#frame = frame;
    this.#appendGate({
      gate: "prompt",
      requestId: input.requestId ?? request.requestId,
      frameId: input.frameId,
      physicalRoot: input.physicalRoot ?? this.#rootEvidence?.physicalRoot,
      workspaceId: input.workspaceId ?? this.#rootEvidence?.workspaceId,
      runtimeBootId: input.runtimeBootId ?? this.#rootEvidence?.runtimeBootId,
      deviceId: input.deviceId ?? this.#rootEvidence?.deviceId,
      serialQueueBound: this.#rootEvidence?.serialQueueBound,
      workerDispatchCard: this.#rootEvidence?.workerDispatchCard,
      leadTransferRevision: this.#rootEvidence?.leadTransferRevision,
      rootId: input.rootId ?? this.#rootEvidence?.rootId,
      status: "native-frame",
    });
    return frame;
  }

  observeReceipt(input: {
    requestId?: string;
    frameId?: string;
    payloadHash?: string;
    status?: string;
    physicalRoot?: string;
    workspaceId?: string;
    runtimeBootId?: string;
    deviceId?: string;
    rootId?: string;
  }) {
    this.#requireIntent("receipt");
    const request = this.#requireRequest("receipt");
    if (!input.status) {
      this.#appendGate({
        gate: "receipt",
        requestId: input.requestId ?? request.requestId,
        frameId: input.frameId,
        physicalRoot: input.physicalRoot ?? this.#rootEvidence?.physicalRoot,
        workspaceId: input.workspaceId ?? this.#rootEvidence?.workspaceId,
        runtimeBootId: input.runtimeBootId ?? this.#rootEvidence?.runtimeBootId,
        deviceId: input.deviceId ?? this.#rootEvidence?.deviceId,
        serialQueueBound: this.#rootEvidence?.serialQueueBound,
        workerDispatchCard: this.#rootEvidence?.workerDispatchCard,
        leadTransferRevision: this.#rootEvidence?.leadTransferRevision,
        rootId: input.rootId ?? this.#rootEvidence?.rootId,
        status: "manual-hold",
      });
      this.#manualHoldReason = "receipt-not-observed";
      return;
    }
    const intent = this.#requireIntent("receipt");
    const receipt = this.recorder.recordReceipt(this.#frame ?? request, {
      requestId: input.requestId ?? request.requestId!,
      frameId: input.frameId,
      payloadHash: input.payloadHash ?? intent.payloadHash,
      status: input.status,
    });
    this.#receipt = receipt;
    this.#appendGate({
      gate: "receipt",
      requestId: input.requestId ?? request.requestId,
      frameId: input.frameId,
      physicalRoot: input.physicalRoot ?? this.#rootEvidence?.physicalRoot,
      workspaceId: input.workspaceId ?? this.#rootEvidence?.workspaceId,
      runtimeBootId: input.runtimeBootId ?? this.#rootEvidence?.runtimeBootId,
      deviceId: input.deviceId ?? this.#rootEvidence?.deviceId,
      serialQueueBound: this.#rootEvidence?.serialQueueBound,
      workerDispatchCard: this.#rootEvidence?.workerDispatchCard,
      leadTransferRevision: this.#rootEvidence?.leadTransferRevision,
      rootId: input.rootId ?? this.#rootEvidence?.rootId,
      status: input.status,
    });
    return receipt;
  }

  observeSettlement(input: {
    requestId?: string;
    status: "committed" | "rolled-back" | "unknown";
    queueItemId?: string;
    physicalRoot?: string;
    workspaceId?: string;
    runtimeBootId?: string;
    deviceId?: string;
    rootId?: string;
  }) {
    const request = this.#requireRequest("settlement");
    if (input.status === "unknown") {
      // The AGY lifecycle still has a settlement observation, but D4 must not
      // create a settlement node for an unknown result.
      this.#appendGate({
        gate: "settlement",
        requestId: input.requestId ?? request.requestId,
        physicalRoot: input.physicalRoot ?? this.#rootEvidence?.physicalRoot,
        workspaceId: input.workspaceId ?? this.#rootEvidence?.workspaceId,
        runtimeBootId: input.runtimeBootId ?? this.#rootEvidence?.runtimeBootId,
        deviceId: input.deviceId ?? this.#rootEvidence?.deviceId,
        serialQueueBound: this.#rootEvidence?.serialQueueBound,
        workerDispatchCard: this.#rootEvidence?.workerDispatchCard,
        leadTransferRevision: this.#rootEvidence?.leadTransferRevision,
        rootId: input.rootId ?? this.#rootEvidence?.rootId,
        status: "withheld",
      });
      return;
    }
    const parent = this.#receipt ?? request;
    const settlement = this.recorder.recordSettlement(parent, {
      requestId: input.requestId ?? request.requestId!,
      status: input.status,
      ...(input.queueItemId ? { queueItemId: input.queueItemId } : {}),
    });
    this.#appendGate({
      gate: "settlement",
      requestId: input.requestId ?? request.requestId,
      physicalRoot: input.physicalRoot ?? this.#rootEvidence?.physicalRoot,
      workspaceId: input.workspaceId ?? this.#rootEvidence?.workspaceId,
      runtimeBootId: input.runtimeBootId ?? this.#rootEvidence?.runtimeBootId,
      deviceId: input.deviceId ?? this.#rootEvidence?.deviceId,
      serialQueueBound: this.#rootEvidence?.serialQueueBound,
      workerDispatchCard: this.#rootEvidence?.workerDispatchCard,
      leadTransferRevision: this.#rootEvidence?.leadTransferRevision,
      rootId: this.#rootEvidence?.rootId,
      status: input.status,
    });
    return settlement;
  }

  /**
   * Adapts the first-write evidence already persisted by #1256. This method
   * only accepts the production-shaped evidence envelope; it does not create
   * a claim, frame or receipt when a caller cannot provide the envelope.
   */
  observeFirstWrite(input: AntigravityFirstWriteObservation) {
    if (input.source !== "antigravity-first-write")
      throw new Error("AGY D4 first-write source is not production evidence");
    const intent = this.#requireIntent("handshake");
    const root = this.#rootEvidence;
    if (!root || root.rootId !== input.rootId)
      throw new Error("AGY D4 first-write root does not match launch");
    const request = this.observeHandshake({
      requestId: input.requestId,
      physicalRoot: input.physicalRoot,
      workspaceId: input.workspaceId,
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      serialQueueBound: input.serialQueueBound,
      workerDispatchCard: input.workerDispatchCard,
      leadTransferRevision: input.leadTransferRevision,
      rootId: input.rootId,
      payloadHash: intent.payloadHash,
    });
    this.observeSession({
      nativeId: input.nativeId,
      requestId: request.requestId,
      physicalRoot: input.physicalRoot,
      workspaceId: input.workspaceId,
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      rootId: input.rootId,
    });
    return request;
  }

  recordManualHold(reason: string) {
    const intent = this.#requireIntent("launch");
    this.#manualHoldReason = reason;
    this.recorder.recordManualHold(intent, reason);
  }

  assertSixGateChain(
    expected: { terminal: D4Terminal; action?: "direct-send" | "queue-dispatch" } = {
      terminal: "success",
    },
  ): AntigravityD4Report {
    const intentId = this.#intent?.intentId ?? "";
    const report = this.recorder.assertChain(intentId, expected);
    const gateMismatches: AntigravityD4Report["gateMismatches"] = [];
    const gates = this.#gates;
    for (const [index, expectedGate] of gateOrder.entries()) {
      const actual = gates[index];
      if (!actual) {
        gateMismatches.push({
          gate: expectedGate,
          field: "presence",
          expected: expectedGate,
          actual: undefined,
        });
        continue;
      }
      if (actual.gate !== expectedGate)
        gateMismatches.push({
          gate: expectedGate,
          field: "order",
          expected: expectedGate,
          actual: actual.gate,
        });
    }
    const root = this.#rootEvidence?.physicalRoot;
    const identity = this.#rootEvidence;
    for (const event of gates) {
      if (root && event.physicalRoot !== root)
        gateMismatches.push({
          gate: event.gate,
          field: "physicalRoot",
          expected: root,
          actual: event.physicalRoot,
        });
      for (const field of [
        "workspaceId",
        "runtimeBootId",
        "deviceId",
        "serialQueueBound",
        "workerDispatchCard",
        "leadTransferRevision",
        "rootId",
      ] as const) {
        const expected = identity?.[field];
        if (expected !== undefined && event[field] !== expected)
          gateMismatches.push({
            gate: event.gate,
            field,
            expected,
            actual: event[field],
          });
      }
    }
    const requestId = this.#request?.requestId;
    for (const event of gates)
      if (requestId && event.requestId && event.requestId !== requestId)
        gateMismatches.push({
          gate: event.gate,
          field: "requestId",
          expected: requestId,
          actual: event.requestId,
        });
    if (this.#manualHoldReason)
      return {
        ...report,
        ok: false,
        firstBrokenNode: "receipt",
        reason: `manual-hold: ${this.#manualHoldReason}`,
        agyGates: gates,
        gateMismatches,
      };
    const firstGate = gateMismatches[0];
    if (!firstGate) {
      return { ...report, agyGates: gates, gateMismatches };
    }
    const gateReport: D4ChainReport = {
      ...report,
      ok: false,
      firstBrokenNode: firstBrokenNode[firstGate.gate],
      reason: `AGY ${firstGate.gate} gate mismatch`,
      mismatches: [
        ...report.mismatches,
        {
          node: firstBrokenNode[firstGate.gate],
          field: `agy.${firstGate.field}`,
          expected: firstGate.expected,
          actual: firstGate.actual,
        },
      ],
    };
    return { ...gateReport, agyGates: gates, gateMismatches };
  }

  gateEvents() {
    return [...this.#gates];
  }

  #appendGate(input: Omit<AgyGateEvent, "seq" | "intentId">) {
    if (!this.#intent) throw new Error("AGY D4 intent is missing");
    this.#gates.push(
      Object.freeze({
        seq: ++this.#gateSeq,
        intentId: this.#intent.intentId,
        ...input,
      }),
    );
  }

  #requireIntent(gate: AntigravityD4Gate) {
    if (!this.#intent) throw new Error(`AGY D4 ${gate} requires intent`);
    return this.#intent;
  }

  #requireRoot() {
    if (!this.#root) throw new Error("AGY D4 handshake requires launch");
    return this.#root;
  }

  #requireRequest(gate: AntigravityD4Gate) {
    if (!this.#request) throw new Error(`AGY D4 ${gate} requires handshake`);
    return this.#request;
  }
}
