import { parseRemoteErrorCode, type WorkerDispatchView } from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../managed-ledger";
import { isObject } from "../orchestration-worker-state";
import { workerDispatchRequestId } from "./worker-dispatch-proof";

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
  return {
    dispatchId,
    direction: "sent",
    source: "worker-send",
    peer: {
      label: row.label,
      ...(typeof role === "string" && { role }),
      ...(typeof workerId === "string" && workerId && { sessionId: workerId }),
    },
    status,
    ...(typeof title === "string" && { title }),
    ...(reason && { reason }),
  };
}

function projectItems(dataDir: string | undefined, sessionId: string, items: unknown[]): unknown[] {
  const ids = items.map((event) => (isObject(event) ? workerDispatchRequestId(event) : undefined));
  const wanted = new Set(ids.filter((id): id is string => !!id));
  const cards = new Map<string, WorkerDispatchView>();
  if (dataDir && wanted.size > 0) {
    try {
      withManagedLedgerReader(dataDir, (db) => {
        const lookup = db.prepare(
          `SELECT worker_id,label,role,title,status,reason FROM worker_dispatches
           WHERE request_id=? AND lead_id=? AND source='worker-send'`,
        );
        for (const id of wanted) {
          const card = sentDispatch(id, lookup.get(id, sessionId));
          if (card) cards.set(id, card);
        }
      });
    } catch {
      // Older or unreadable ledgers supply no evidence for a card.
      cards.clear();
    }
  }

  return items.map((item, index) => {
    if (!isObject(item)) return item;
    const dispatchId = ids[index];
    const card = dispatchId && cards.get(dispatchId);
    if (!card && !Object.hasOwn(item, "worker_dispatch")) return item;
    const { worker_dispatch: _, ...event } = item;
    return card ? { ...event, worker_dispatch: card } : event;
  });
}

export function projectWorkerDispatches<T>(
  dataDir: string | undefined,
  sessionId: unknown,
  value: T,
): T {
  if (typeof sessionId !== "string" || !isObject(value)) return value;
  if (Array.isArray(value.events))
    return { ...value, events: projectItems(dataDir, sessionId, value.events) };
  if (Array.isArray(value.items))
    return { ...value, items: projectItems(dataDir, sessionId, value.items) };
  if (typeof value.kind === "string") return projectItems(dataDir, sessionId, [value])[0] as T;
  return value;
}
