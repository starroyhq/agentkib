import { registeredWorkspaces } from "./server-lifecycle";
import type { WebAccessService } from "./service";
import { prepareSessionSourceLinks } from "./session-source-links";
import type { ScopedSessionReadPlan } from "./routes/session-reads";

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function dispatchPeer(item: unknown) {
  if (!object(item) || !object(item.worker_dispatch) || !object(item.worker_dispatch.peer)) return;
  return item.worker_dispatch.peer;
}

function projectLinks<T>(value: T, known: ReadonlySet<string>): T {
  const project = (item: unknown) => {
    const peer = dispatchPeer(item);
    if (!peer || !object(item) || !object(item.worker_dispatch)) return item;
    const { sessionId, messageId: _messageId, ...caption } = peer;
    if (typeof sessionId === "string" && known.has(sessionId)) return item;
    return { ...item, worker_dispatch: { ...item.worker_dispatch, peer: caption } };
  };
  if (!object(value)) return value;
  if (Array.isArray(value.events)) return { ...value, events: value.events.map(project) };
  if (Array.isArray(value.items)) return { ...value, items: value.items.map(project) };
  return project(value) as T;
}

export async function prepareWorkerDispatchLinks<T>(
  svc: WebAccessService,
  hash: string,
  value: T,
  readPlan?: ScopedSessionReadPlan,
): Promise<() => T> {
  if (!object(value)) return () => value;
  const items = Array.isArray(value.events)
    ? value.events
    : Array.isArray(value.items)
      ? value.items
      : [value];
  const ids = new Set<string>();
  let hasLink = false;
  for (const item of items) {
    const peer = dispatchPeer(item);
    if (peer && typeof peer.sessionId === "string") ids.add(peer.sessionId);
    if (peer && ("sessionId" in peer || "messageId" in peer)) hasLink = true;
  }
  if (!hasLink) return () => value;
  // The LAN history grant covers registered workspaces. It has no paired-workspace allowlist.
  let registered: ReturnType<typeof registeredWorkspaces> | undefined;
  const readLanSession = async (id: string) => {
    const session = await svc.catalogSession(id);
    if (session?.id !== id) return false;
    registered ??= registeredWorkspaces(svc);
    return (await registered).some(({ id }) => id === session.workspace_id);
  };
  const known = await prepareSessionSourceLinks(
    svc,
    hash,
    [...ids],
    svc.options.mode === "lan" ? readLanSession : undefined,
    readPlan,
  );
  return () => projectLinks(value, known());
}
