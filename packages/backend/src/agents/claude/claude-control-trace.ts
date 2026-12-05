import {
  controlDeliveryTrace,
  type ClaudeAdmissionTraceCheck,
  type ClaudeBridgeTraceState,
} from "../../control-delivery-trace";
import { localRuntimeTraceActive, recordLocalRuntimeTrace } from "../../local-runtime-activity";

export function traceClaudeAdmissionRefusal(
  request: Record<string, unknown> | undefined,
  check: ClaudeAdmissionTraceCheck,
) {
  if (!request || !localRuntimeTraceActive()) return;
  const event = controlDeliveryTrace(request.requestId, {
    stage: "claude-admission",
    operation: request.operation,
    check,
  });
  if (event) recordLocalRuntimeTrace(event);
}

export function traceClaudeBridgeDelivery(
  pending: { requestId: string; command: { kind: string } },
  state: ClaudeBridgeTraceState,
  nativeReason?: unknown,
) {
  if (!localRuntimeTraceActive()) return;
  const { kind } = pending.command;
  const operation = kind === "queue" ? "queue-add" : kind === "cancel" ? "queue-delete" : kind;
  const event = controlDeliveryTrace(pending.requestId, {
    stage: "bridge",
    operation,
    state,
    ...(nativeReason === "revision-conflict" && { revisionChanged: true }),
  });
  if (event) recordLocalRuntimeTrace(event);
}
