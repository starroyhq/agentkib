import { createHash } from "node:crypto";

// 24 maximum-size rows fit under the bridge's 8 MiB envelope.
const MAX_REQUESTS = 24;
const MAX_CONTENT_BYTES = 256 * 1024;
const MAX_CHECK_EVENTS = 4096;

export function supportsQueueMigration(service, version) {
  return (
    version === "0.2.3-alpha.3" &&
    typeof service("agents")?.get === "function" &&
    typeof service("sessionController")?.updateQueue === "function" &&
    typeof service("sessionPersistence")?.flush === "function" &&
    typeof service("sessionPersistence")?.open === "function"
  );
}

function owner(service, sessionId) {
  if (typeof sessionId !== "string" || !sessionId) return null;
  const agent = service("agents")?.get(sessionId);
  const session = agent?.session;
  if (
    agent?.id !== sessionId ||
    session?.header?.id !== sessionId ||
    session.header.origin ||
    service("workspaceRegistry")?.archivedSessionIds?.includes(sessionId) ||
    typeof session.header.cwd !== "string" ||
    !Number.isSafeInteger(session.seq) ||
    typeof session.eventAt !== "function" ||
    !Array.isArray(agent.inbox?.nextTurn) ||
    !Array.isArray(agent.inbox?.nextStep)
  )
    return null;
  return { agent, session };
}

function rpcId(message) {
  return message?.source?.kind === "user" ? message.source.rpcId : null;
}

function migrationItem(item, position, cursor) {
  if (typeof item.id !== "string" || !item.id || item.id.length > 256) return null;
  if (!Array.isArray(item.content) || !item.content.length || item.content.length > 32) return null;
  // The native inbox already holds admitted durable attachments. Staging receipts and inline
  // image bytes do not survive a queue edit or restart and must stay in the original queue.
  const content = item.content.map((part) => {
    if (part?.type === "text" && typeof part.text === "string")
      return { type: "text", text: part.text };
    if (
      ["image", "file"].includes(part?.type) &&
      /^sha256:[a-f0-9]{64}$/.test(part.attachment?.attachmentId ?? "") &&
      typeof part.attachment.mediaType === "string"
    )
      return { type: part.type, attachment: part.attachment };
    return null;
  });
  if (content.includes(null)) return null;
  const encoded = JSON.stringify(content);
  if (Buffer.byteLength(encoded) > MAX_CONTENT_BYTES) return null;
  const requestId = rpcId(item);
  const signature = createHash("sha256")
    .update(JSON.stringify([item.id, requestId, ...content]))
    .digest("hex");
  return { id: item.id, requestId, position, cursor, signature, content: JSON.parse(encoded) };
}

export function readQueueMigration(service, { sessionId, requestIds }) {
  const current = owner(service, sessionId);
  if (!current || !Array.isArray(requestIds) || requestIds.length > MAX_REQUESTS) return null;
  const requested = new Set(requestIds);
  const items = [];
  const occurrences = new Map();
  for (const [position, entry] of current.agent.inbox.nextTurn.entries()) {
    const id = rpcId(entry);
    if (!requested.has(id)) continue;
    occurrences.set(id, (occurrences.get(id) ?? 0) + 1);
    const item = migrationItem(entry, position, current.session.seq);
    if (item) items.push(item);
  }
  return items.filter((item) => occurrences.get(item.requestId) === 1);
}

export function pendingQueueMigrationRequests(service, { sessionId }) {
  const current = owner(service, sessionId);
  if (!current || current.agent.inbox.nextTurn.length > 4096) return null;
  return current.agent.inbox.nextTurn
    .map(rpcId)
    .filter((id) => typeof id === "string" && id.length <= 256);
}

export function checkQueueMigration(service, { sessionId, requestId, cursor }) {
  const current = owner(service, sessionId);
  if (!current || !Number.isSafeInteger(cursor) || cursor < 0) return "unknown";
  const { agent, session } = current;
  if (agent.inbox.nextTurn.some((item) => rpcId(item) === requestId)) return "queued";
  if (
    agent.inbox.nextStep.some((item) => rpcId(item) === requestId) ||
    session.seq < cursor ||
    session.seq - cursor > MAX_CHECK_EVENTS
  )
    return "unknown";
  for (let sequence = cursor; sequence < session.seq; sequence++) {
    const event = session.eventAt(sequence);
    if (event?.seq !== sequence) return "unknown";
    if (event.type === "user/message" && rpcId(event.data) === requestId) return "consumed";
  }
  return agent.status === "idle" ? "absent" : "unknown";
}

export async function cutQueueMigration(
  service,
  { sessionId, item, generation },
  currentGeneration,
) {
  const current = owner(service, sessionId);
  if (!current || !generation || currentGeneration() !== generation)
    return { status: "unavailable" };
  if (typeof item?.id !== "string" || typeof item.requestId !== "string")
    return { status: "unavailable" };
  const { agent, session } = current;
  const matches = agent.inbox.nextTurn.filter((entry) => rpcId(entry) === item.requestId);
  if (!matches.length) return { status: "missing" };
  const actual = matches.length === 1 ? migrationItem(matches[0], 0, session.seq) : null;
  if (actual?.id !== item.id || actual.signature !== item.signature) return { status: "changed" };
  const sequence = session.seq;
  const cwd = session.header.cwd;
  let update;
  try {
    // Alpha 3 mutates the inbox synchronously. A pre-step or a native UI edit cannot run
    // between this check and the remove. Never resume a session to do this operation.
    update = service("sessionController").updateQueue({
      sessionId,
      itemId: item.id,
      action: { kind: "remove" },
    });
  } catch {
    // Check the inbox below even if an event listener threw after removal.
  }
  const removed = !agent.inbox.nextTurn.some((entry) => entry.id === item.id);
  const event = session.eventAt(sequence);
  const evidence =
    event?.seq === sequence &&
    event.type === "agent/inbox/spliced" &&
    event.data?.outcome === "canceled" &&
    JSON.stringify(event);
  try {
    await update;
  } catch {
    // Whether the write took effect is determined by the native inbox and event.
  }
  if (!removed) return { status: "unchanged" };
  if (!evidence) return { status: "unknown" };
  try {
    const persistence = service("sessionPersistence");
    await persistence.flush();
    const handle = await persistence.open(sessionId, "read");
    try {
      const { events } = await handle.read(sequence, 1);
      if (
        handle.header?.id === sessionId &&
        handle.header.cwd === cwd &&
        JSON.stringify(events[0]) === evidence
      )
        return { status: "removed", cursor: sequence + 1 };
    } finally {
      await handle.close();
    }
  } catch {
    // The host keeps the durable copy paused when the cancellation cannot be verified.
  }
  return { status: "unknown" };
}
