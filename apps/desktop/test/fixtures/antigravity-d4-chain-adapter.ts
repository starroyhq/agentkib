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

export type AntigravityD4Root = D4RootEvidence &
  Readonly<{
    rootId: string;
    workspaceId: string;
    runtimeBootId: string;
    deviceId: string;
  }>;

export type AntigravityD4GateIdentity = Readonly<{
  requestId: string;
  physicalRoot: string;
  workspaceId: string;
  runtimeBootId: string;
  deviceId: string;
  serialQueueBound: string;
  workerDispatchCard: string;
  leadTransferRevision: string;
  rootId: string;
}>;

export type AntigravityFirstWriteObservation = Readonly<
  AntigravityD4GateIdentity & {
    source: "antigravity-first-write";
    nativeId: string;
  }
>;

type AgyGateEvent = Readonly<
  Partial<AntigravityD4GateIdentity> & {
    gate: AntigravityD4Gate;
    seq: number;
    intentId: string;
    nativeId?: string;
    frameId?: string;
    status?: string;
  }
>;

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

const gateOrder: readonly AntigravityD4Gate[] = [
  "launch",
  "handshake",
  "session",
  "prompt",
  "receipt",
  "settlement",
];
const identityFields = [
  "requestId",
  "physicalRoot",
  "workspaceId",
  "runtimeBootId",
  "deviceId",
  "serialQueueBound",
  "workerDispatchCard",
  "leadTransferRevision",
  "rootId",
] as const;
const firstBrokenNode: Record<AntigravityD4Gate, D4ChainEvent["node"]> = {
  launch: "d-root",
  handshake: "request",
  session: "request",
  prompt: "native-frame",
  receipt: "receipt",
  settlement: "settlement",
};

/**
 * Test-only translation from AGY lifecycle callbacks to the D4 recorder.
 * `session/new` is a target observation on the request node. `session/prompt`
 * is the only business native frame. Missing facts enter an irreversible hold.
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
  #manualHoldNode?: D4ChainEvent["node"];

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

  observePreparedClaim(input: {
    requestId: string;
    runtimeBootId: string;
    deviceId: string;
    workspaceId: string;
    executionMode: string;
  }) {
    const intent = this.#requireIntent("prepared-claim");
    return this.recorder.recordPreparedClaim(intent, input);
  }

  observeLaunch(input: AntigravityD4Root) {
    if (this.#manualHoldReason) return;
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
    this.#appendGate({ gate: "launch", ...input });
    return this.#root;
  }

  observeHandshake(
    input: AntigravityD4GateIdentity & { payloadHash?: string; executionMode?: string },
  ) {
    if (!this.#requireGateIdentity("handshake", input)) return;
    const intent = this.#requireIntent("handshake");
    const root = this.#requireRoot();
    const request = this.recorder.recordRequest(root, {
      requestId: input.requestId,
      payloadHash: input.payloadHash ?? intent.payloadHash!,
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode,
    });
    this.#request = request;
    this.#appendGate({
      gate: "handshake",
      ...input,
      status: input.executionMode ?? "handshaken",
    });
    return request;
  }

  observeSession(input: AntigravityD4GateIdentity & { nativeId: string }) {
    if (!this.#requireGateIdentity("session", input)) return;
    const request = this.#requireRequest("session");
    this.#appendGate({ gate: "session", ...input, status: "session-ready" });
    return request;
  }

  observePrompt(input: AntigravityD4GateIdentity & { frameId: string; payloadHash?: string }) {
    if (!this.#requireGateIdentity("prompt", input)) return;
    const intent = this.#requireIntent("prompt");
    const request = this.#requireRequest("prompt");
    const frame = this.recorder.recordNativeFrame(request, {
      requestId: input.requestId,
      frameId: input.frameId,
      payloadHash: input.payloadHash ?? intent.payloadHash!,
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode,
    });
    this.#frame = frame;
    this.#appendGate({ gate: "prompt", ...input, status: "native-frame" });
    return frame;
  }

  observeReceipt(
    input: AntigravityD4GateIdentity & {
      frameId?: string;
      payloadHash?: string;
      status?: string;
    },
  ) {
    if (!this.#requireGateIdentity("receipt", input)) return;
    this.#requireIntent("receipt");
    const request = this.#requireRequest("receipt");
    if (!input.status) {
      this.#hold("receipt", "receipt-not-observed", input);
      return;
    }
    const receipt = this.recorder.recordReceipt(this.#frame ?? request, {
      requestId: input.requestId,
      frameId: input.frameId,
      payloadHash: input.payloadHash ?? this.#intent!.payloadHash,
      status: input.status,
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode,
    });
    this.#receipt = receipt;
    this.#appendGate({ gate: "receipt", ...input });
    return receipt;
  }

  observeSettlement(
    input: AntigravityD4GateIdentity & {
      status: "committed" | "rolled-back" | "unknown";
      queueItemId?: string;
    },
  ) {
    if (this.#manualHoldReason) return;
    if (!this.#requireGateIdentity("settlement", input)) return;
    const request = this.#requireRequest("settlement");
    if (input.status === "unknown") {
      this.#appendGate({ gate: "settlement", ...input, status: "withheld" });
      return;
    }
    const parent = this.#receipt ?? request;
    const settlement = this.recorder.recordSettlement(parent, {
      requestId: input.requestId,
      status: input.status,
      ...(input.queueItemId ? { queueItemId: input.queueItemId } : {}),
      runtimeBootId: input.runtimeBootId,
      deviceId: input.deviceId,
      workspaceId: input.workspaceId,
      executionMode: input.executionMode,
    });
    this.#appendGate({ gate: "settlement", ...input });
    return settlement;
  }

  /** Consumes the #1256 first-write evidence envelope without creating IDs. */
  observeFirstWrite(input: AntigravityFirstWriteObservation) {
    if (input.source !== "antigravity-first-write")
      throw new Error("AGY D4 first-write source is not production evidence");
    const intent = this.#requireIntent("handshake");
    const root = this.#rootEvidence;
    if (!root || root.rootId !== input.rootId)
      throw new Error("AGY D4 first-write root does not match launch");
    const request = this.observeHandshake({
      ...input,
      payloadHash: intent.payloadHash,
    });
    if (!request) return;
    this.observeSession({ ...input });
    return request;
  }

  recordManualHold(reason: string) {
    this.#requireIntent("launch");
    this.#hold("launch", reason);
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
      } else if (actual.gate !== expectedGate) {
        gateMismatches.push({
          gate: expectedGate,
          field: "order",
          expected: expectedGate,
          actual: actual.gate,
        });
      }
    }
    const root = this.#rootEvidence;
    for (const event of gates)
      for (const field of ["physicalRoot", ...identityFields.slice(1)] as const) {
        const expectedValue = root?.[field];
        if (expectedValue !== undefined && event[field] !== expectedValue)
          gateMismatches.push({
            gate: event.gate,
            field,
            expected: expectedValue,
            actual: event[field],
          });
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
        firstBrokenNode: this.#manualHoldNode ?? "receipt",
        reason: `manual-hold: ${this.#manualHoldReason}`,
        agyGates: gates,
        gateMismatches,
      };
    const firstGate = gateMismatches[0];
    if (!firstGate) return { ...report, agyGates: gates, gateMismatches };
    return {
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
      agyGates: gates,
      gateMismatches,
    };
  }

  gateEvents() {
    return [...this.#gates];
  }

  #requireGateIdentity(gate: AntigravityD4Gate, input: Partial<AntigravityD4GateIdentity>) {
    if (this.#manualHoldReason) return false;
    const missing = identityFields.filter((field) => {
      const value = input[field];
      return typeof value !== "string" || value.length === 0;
    });
    if (missing.length) {
      this.#hold(gate, `missing-identity:${missing.join(",")}`, input);
      return false;
    }
    return true;
  }

  #hold(gate: AntigravityD4Gate, reason: string, input: Partial<AntigravityD4GateIdentity> = {}) {
    if (this.#manualHoldReason) return;
    this.#manualHoldReason = reason;
    this.#manualHoldNode = firstBrokenNode[gate];
    if (this.#intent) {
      this.#appendGate({ gate, ...input, status: "manual-hold" });
      this.recorder.recordManualHold(this.#intent, reason);
    }
  }

  #appendGate(input: Omit<AgyGateEvent, "seq" | "intentId">) {
    if (!this.#intent) throw new Error("AGY D4 intent is missing");
    this.#gates.push(
      Object.freeze({ seq: ++this.#gateSeq, intentId: this.#intent.intentId, ...input }),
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
