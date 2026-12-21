import type { AcpPermission } from "../acp/permission-request";
import { recordLocalRuntimeTrace } from "../../local-runtime-activity";
import type { AntigravityApprovalPhase } from "../../local-runtime-trace";

// The managed runner and transport share this request object. Identity stays in memory.
const lifecycle = new WeakMap<AcpPermission, "pending" | "ended">();

export function traceAntigravityApprovalRequested(request: AcpPermission) {
  if (lifecycle.has(request)) return;
  lifecycle.set(request, "pending");
  recordLocalRuntimeTrace({ kind: "antigravity-approval", phase: "requested" });
}

export function traceAntigravityApprovalEnd(
  request: AcpPermission,
  phase: Exclude<AntigravityApprovalPhase, "requested">,
) {
  if (lifecycle.get(request) !== "pending") return;
  lifecycle.set(request, "ended");
  recordLocalRuntimeTrace({ kind: "antigravity-approval", phase });
}
