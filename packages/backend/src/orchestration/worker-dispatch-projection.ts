import { parseRemoteErrorCode, type WorkerDispatchView } from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../managed-ledger";
import { isObject } from "../orchestration-worker-state";
import {
  projectPublicToolResult,
  isProtectedToolPreview,
  publicDispatchMcpSource,
  publicDispatchToolSource,
} from "./worker-dispatch-public";
import { workerDispatchProof, type WorkerDispatchAdapter } from "./worker-dispatch-proof";
import { projectWorkerUnknownPreservation } from "./worker-unknown-preservation-projection";

function sentDispatch(dispatchId: string, row: unknown): WorkerDispatchView | undefined {
  if (!isObject(row) || typeof row.label !== "string" || !row.label) return;
  const { worker_id: workerId, role, title, status } = row;
  if (
    status !== "sent" &&
    status !== "queued" &&
    status !== "not-dispatched" &&
    status !== "unknown"
  )
    return;
  const reason = parseRemoteErrorCode(row.reason);
  const preservation =
    status === "unknown" && typeof row.managed_result === "string"
      ? projectWorkerUnknownPreservation(row.managed_result, dispatchId)
      : undefined;
  const operation =
    row.operation === "send" || row.operation === "steer" || row.operation === "queue-add"
      ? row.operation
      : undefined;
  return {
    dispatchId,
    direction: "sent",
    source: "worker-send",
    peer: {
      label: row.label,
      ...(typeof role === "string" && { role }),
      ...(typeof workerId === "string" && workerId && { sessionId: workerId }),
    },
    ...(operation && { operation }),
    status,
    ...(typeof title === "string" && { title }),
    ...(reason && { reason }),
    ...(status === "unknown" && { requestId: dispatchId }),
    ...(preservation && { ...preservation }),
  };
}

function publicDispatchTool(
  event: Record<string, unknown>,
  nativeProof: boolean,
): Record<string, unknown> {
  if (event.kind !== "tool-summary") return event;
  const tool = isObject(event.tool) ? event.tool : undefined;
  const mcp = tool && isObject(tool.mcp) ? tool.mcp : undefined;
  const name = typeof event.tool_name === "string" ? event.tool_name : undefined;
  const source = mcp
    ? publicDispatchMcpSource(mcp.server, mcp.tool)
    : nativeProof
      ? "worker-send"
      : publicDispatchToolSource(name);
  if (source === "ordinary") return event;
  const body =
    typeof event.content === "string"
      ? projectPublicToolResult(event.content, source, event.truncated !== true)
      : undefined;
  const blocks: unknown[] | undefined = Array.isArray(tool?.content) ? tool.content : undefined;
  const outputCount = blocks?.filter((entry) => isObject(entry) && entry.label === "output").length;
  const outputs = blocks?.map((value: unknown) => {
    if (
      !isObject(value) ||
      isProtectedToolPreview(value) ||
      value.label !== "output" ||
      typeof value.text !== "string"
    )
      return value;
    const complete = outputCount === 1 && event.truncated !== true && value.truncated !== true;
    const projected = projectPublicToolResult(value.text, source, complete);
    return projected.text !== value.text
      ? {
          ...value,
          text: projected.text,
          truncated: projected.omitted ? undefined : value.truncated,
        }
      : value;
  });
  if (!body && (!outputs || outputs.every((entry, index) => entry === blocks![index])))
    return event;
  return {
    ...event,
    ...(body && { content: body.text }),
    ...(outputs && { tool: { ...tool, content: outputs } }),
  };
}

function projectItems(
  dataDir: string | undefined,
  sessionId: string,
  items: unknown[],
  adapter?: WorkerDispatchAdapter,
): unknown[] {
  const proofs = items.map((event) =>
    isObject(event) ? workerDispatchProof(event, adapter) : undefined,
  );
  const wanted = new Set(proofs.flatMap((proof) => (proof ? [proof.requestId] : [])));
  const cards = new Map<string, { operation: unknown; view: WorkerDispatchView }>();
  if (dataDir && wanted.size > 0) {
    try {
      withManagedLedgerReader(dataDir, (db) => {
        const lookup = db.prepare(
          `SELECT dispatch.worker_id,dispatch.label,dispatch.role,dispatch.title,dispatch.status,
             dispatch.reason,dispatch.operation,command.result AS managed_result
           FROM worker_dispatches AS dispatch
           JOIN orchestration_leads AS lead ON lead.session_id=dispatch.lead_id
           JOIN json_each(lead.record,'$.lanes') AS lane
             ON lane.type='object'
            AND json_extract(lane.value,'$.id')=dispatch.lane_id
            AND json_extract(lane.value,'$.sessionId')=dispatch.worker_id
           LEFT JOIN managed_commands AS command
             ON command.request_id=dispatch.request_id
            AND command.session_id=dispatch.worker_id
            AND command.device_id=dispatch.device_id
           WHERE dispatch.request_id=? AND dispatch.lead_id=? AND dispatch.lane_id IS NOT NULL
             AND dispatch.source='worker-send'`,
        );
        for (const id of wanted) {
          const row = lookup.get(id, sessionId);
          if (!row) continue;
          const view = sentDispatch(id, row);
          if (view) cards.set(id, { operation: row.operation, view });
        }
      });
    } catch {
      // Older or unreadable ledgers supply no evidence for a card.
      cards.clear();
    }
  }

  return items.map((item, index) => {
    if (!isObject(item)) return item;
    const proof = proofs[index];
    const entry = proof && cards.get(proof.requestId);
    const card = entry && entry.operation === proof.operation ? entry.view : undefined;
    const publiclyVisible = publicDispatchTool(item, !!proof);
    if (!card && !Object.hasOwn(publiclyVisible, "worker_dispatch")) return publiclyVisible;
    const { worker_dispatch: _, ...event } = publiclyVisible;
    return card ? { ...event, worker_dispatch: card } : event;
  });
}

export function projectWorkerDispatches<T>(
  dataDir: string | undefined,
  sessionId: unknown,
  value: T,
  adapter?: WorkerDispatchAdapter,
): T {
  if (typeof sessionId !== "string" || !isObject(value)) return value;
  if (Array.isArray(value.events))
    return { ...value, events: projectItems(dataDir, sessionId, value.events, adapter) };
  if (Array.isArray(value.items))
    return { ...value, items: projectItems(dataDir, sessionId, value.items, adapter) };
  if (typeof value.kind === "string")
    return projectItems(dataDir, sessionId, [value], adapter)[0] as T;
  return value;
}
