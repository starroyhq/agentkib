import { WebAdmissionBusyError } from "./http-error";
import {
  controlDeliveryTrace,
  controlReceiptTraceState,
  type ControlDeliveryDetail,
  type ControlDeliveryTransport,
  type HostQueueAdmissionTraceCheck,
} from "@agentkib/backend/control-delivery-trace";
import {
  isTraceHostOperation,
  LOCAL_RUNTIME_TRACE_HOST_METHOD,
  localRuntimeTraceReason,
  type LocalRuntimeTraceEvent,
  type LocalRuntimeTraceLockHolder,
  type LocalRuntimeTraceResult,
} from "@agentkib/backend/local-runtime-trace";
import {
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  REMOTE_ROUTE,
  REMOTE_ROUTE_BASE,
  REMOTE_ROUTE_PREFIXES,
  type RemoteErrorCode,
} from "@agentkib/runtime-protocol";
import {
  codexPostOperation,
  isControlRequest,
  isConversationReceiptPath,
  type ConversationResponse,
} from "./conversation-transport";
import type { ConversationDispatchControl } from "./managed-websocket";
import { RuntimeRequestError, RuntimeUnavailableError } from "../runtime-host";
import type { WebAccessService } from "./service";

const routeNames = new Map(
  Object.entries(REMOTE_ROUTE).map(([name, path]): [string, string] => [path, name]),
);

function webTracePath(url: string | undefined) {
  const pathname = url?.split("?", 1)[0];
  if (pathname?.startsWith(`${REMOTE_ROUTE_BASE}/`))
    return pathname.slice(REMOTE_ROUTE_BASE.length);
}

function webTraceOperation(method: string | undefined, path: string) {
  if (isConversationReceiptPath(path)) return "receipt";
  return (
    (method === "POST" ? codexPostOperation(path) : undefined) ?? routeNames.get(path) ?? "other"
  );
}

function fields(data: unknown) {
  return data && typeof data === "object" ? (data as Record<string, unknown>) : undefined;
}

type TraceRecorder = (event: LocalRuntimeTraceEvent) => void;

function recordControlDelivery(
  record: TraceRecorder | undefined,
  requestId: unknown,
  detail: ControlDeliveryDetail,
) {
  if (!record) return;
  try {
    const event = controlDeliveryTrace(requestId, detail);
    if (event) record(event);
  } catch {
    // Diagnostics must not change how the request completes.
  }
}

export function traceHostControlReceived(
  svc: WebAccessService,
  hash: string,
  operation: unknown,
  requestId: unknown,
  response?: ConversationResponse,
) {
  const source =
    hash === "desktop-local" ? "desktop" : svc.options.mode === "lan" ? "lan" : "paired";
  recordControlDelivery(svc.options.traceRequest, requestId, {
    stage: "host-received",
    operation,
    source,
    transport: response && svc.requestTraces.get(response)?.transport,
  });
}

export function traceHostReceipt(
  record: TraceRecorder | undefined,
  requestId: string | undefined,
  receipt: unknown,
  transport?: ControlDeliveryTransport,
) {
  if (!record || !requestId || fields(receipt)?.requestId !== requestId) return;
  const state = controlReceiptTraceState(receipt);
  if (state) recordControlDelivery(record, requestId, { stage: "receipt", state, transport });
}

export function traceHostQueueAdmission(
  svc: WebAccessService,
  requestId: string,
  check: HostQueueAdmissionTraceCheck,
) {
  recordControlDelivery(svc.options.traceRequest, requestId, {
    stage: "host-queue-admission",
    operation: "queue-add",
    check,
  });
}

export class WebRequestTraces extends WeakMap<ConversationResponse, WebRequestTrace> {
  constructor(private readonly record?: TraceRecorder) {
    super();
  }

  observe(
    method: string | undefined,
    url: string | undefined,
    res: ConversationResponse,
    control: ConversationDispatchControl,
    transport?: ControlDeliveryTransport,
  ) {
    const path = this.record ? webTracePath(url) : undefined;
    if (!this.record || !path) return;
    const operation = webTraceOperation(method, path);
    const receiptRequestId =
      operation === "receipt" ? path.slice(REMOTE_ROUTE_PREFIXES.requests.length) : undefined;
    const trace = new WebRequestTrace(operation, this.record, receiptRequestId, transport);
    this.set(res, trace);
    let finished = false;
    res.once("finish", () => {
      finished = true;
      queueMicrotask(() => trace.respond(res.statusCode));
    });
    res.once("close", () => {
      if (!finished) trace.disconnect(control.request || isControlRequest(method, path));
    });
    return trace;
  }

  error(res: ConversationResponse, error: unknown, status: number, body: unknown) {
    const trace = this.get(res);
    if (!trace) return;
    const runtimeError = error instanceof RuntimeRequestError;
    trace.respond(
      status,
      body,
      runtimeError || error instanceof RuntimeUnavailableError,
      runtimeError ? fields(error.data)?.detail : undefined,
      error instanceof WebAdmissionBusyError ? error.lockHolder : undefined,
    );
  }

  streamTerminated(res: ConversationResponse, reason: RemoteErrorCode) {
    this.get(res)?.streamTerminated(reason);
  }
}

export class WebRequestTrace {
  readonly #started = performance.now();
  #finished = false;
  #dispatched = false;
  #streamTerminated = false;
  cancelled = false;

  constructor(
    private operation: string,
    private readonly record: TraceRecorder,
    private readonly receiptRequestId?: string,
    readonly transport?: ControlDeliveryTransport,
  ) {}

  markDispatched() {
    this.#dispatched = true;
  }

  setOperation(operation: unknown) {
    if (this.operation === "managedAction" && isTraceHostOperation(operation))
      this.operation = operation;
  }

  respond(
    status: number,
    data?: unknown,
    dispatchFailure = false,
    detail?: unknown,
    lockHolder?: LocalRuntimeTraceLockHolder,
  ) {
    if (this.#finished) return;
    if (status === 200) traceHostReceipt(this.record, this.receiptRequestId, data, this.transport);
    const body = fields(data);
    const reply = fields(body?.ack) ?? body;
    const code =
      localRuntimeTraceReason(reply?.reason) ??
      localRuntimeTraceReason(detail) ??
      localRuntimeTraceReason(reply?.error);
    const timeout =
      (status === 408 && code === REMOTE_ERROR_CODES.historyReadTimeout) ||
      (status === 504 &&
        (code === REMOTE_ERROR_CODES.catalogReadTimeout ||
          code === REMOTE_ERROR_CODES.runtimeReadTimeout ||
          code === REMOTE_ERROR_CODES.outcomeUnknown));
    const stage =
      dispatchFailure || timeout
        ? "host-dispatch"
        : this.#dispatched || status < 400
          ? "host-response"
          : "host-admission";
    if (reply?.controlOutcome === REMOTE_CONTROL_OUTCOMES.unknown) {
      this.finish({
        stage,
        outcome: "unknown",
        reason: code ?? REMOTE_ERROR_CODES.outcomeUnknown,
        ...(code === REMOTE_ERROR_CODES.operationBusy && lockHolder && { lockHolder }),
      });
    } else if (
      !timeout &&
      (this.cancelled || code === REMOTE_ERROR_CODES.historyRequestCancelled)
    ) {
      this.finish({
        stage,
        outcome: "cancelled",
        reason: REMOTE_ERROR_CODES.historyRequestCancelled,
      });
    } else if (
      reply?.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched ||
      status >= 400 ||
      reply?.accepted === false
    ) {
      const refused =
        reply?.controlOutcome === REMOTE_CONTROL_OUTCOMES.notDispatched ||
        (!timeout && status < 500);
      this.finish({
        stage,
        outcome: refused ? "refused" : "failed",
        reason: code ?? REMOTE_ERROR_CODES.requestFailed,
        ...(code === REMOTE_ERROR_CODES.operationBusy && lockHolder && { lockHolder }),
      });
    } else {
      this.finish({
        stage,
        outcome: reply?.accepted === true && reply.completed !== true ? "accepted" : "completed",
      });
    }
  }

  streamTerminated(reason: RemoteErrorCode) {
    if (this.#streamTerminated) return;
    this.#streamTerminated = true;
    if (!this.#finished) {
      this.respond(503, { error: reason }, true);
      return;
    }
    this.write({ stage: "host-stream-close", outcome: "failed", reason });
  }

  disconnect(control: boolean) {
    if (this.#finished) return;
    if (this.cancelled) {
      this.finish({
        stage: "host-dispatch",
        outcome: "cancelled",
        reason: REMOTE_ERROR_CODES.historyRequestCancelled,
      });
    } else if (control) {
      // A browser disconnect does not cancel a command the server may still dispatch.
      this.finish({
        stage: "host-dispatch",
        outcome: "unknown",
        reason: REMOTE_ERROR_CODES.connectionFailed,
      });
    } else {
      this.finish({
        stage: "host-dispatch",
        outcome: "failed",
        reason: REMOTE_ERROR_CODES.connectionFailed,
      });
    }
  }

  finish(result: LocalRuntimeTraceResult) {
    if (this.#finished) return;
    this.#finished = true;
    this.write(result);
  }

  private write(result: LocalRuntimeTraceResult) {
    try {
      this.record({
        kind: "request",
        method: LOCAL_RUNTIME_TRACE_HOST_METHOD,
        operation: this.operation,
        durationMs: performance.now() - this.#started,
        ...result,
      });
    } catch {
      // Diagnostics may be unavailable even when the host can serve the request.
    }
  }
}
