// The bridge only starts host-owned queue entries through a current, revocable permit.
const MAX_PERMIT_MS = 15_000;
const result = (status) => ({ status });
const refused = (reason) => ({ status: "not-dispatched", reason });
const uncertainStarts = new WeakMap();
const receiptIndexes = new WeakMap();
const EVENTS_PER_SLICE = 1024;

export function createIdlePromptPermits(generation, now = Date.now) {
  let current;
  const outcomes = new Map();
  const valid = (permit) => {
    const connection = generation();
    if (connection !== current) {
      current = connection;
      outcomes.clear();
    }
    const at = now();
    return (
      !!connection &&
      permit?.generation === connection &&
      typeof permit.id === "string" &&
      Number.isSafeInteger(permit.expiresAt) &&
      permit.expiresAt > at &&
      permit.expiresAt <= at + MAX_PERMIT_MS
    );
  };
  const outcome = (permit) =>
    valid(permit) ? outcomes.get(permit.id)?.outcome : result("revoked");
  function remember(permit, value) {
    if (!valid(permit)) return;
    const at = now();
    for (const [id, entry] of outcomes) if (entry.expiresAt <= at) outcomes.delete(id);
    outcomes.set(permit.id, { outcome: value, expiresAt: permit.expiresAt });
  }
  return {
    outcome,
    remember,
    revoke(permit) {
      const value = outcome(permit) ?? result("revoked");
      remember(permit, value);
      return value;
    },
  };
}

export function supportsIdlePrompt(service) {
  const controller = service("sessionController");
  return (
    typeof controller?.resolveAgent === "function" &&
    typeof service("attachments")?.admitPromptContent === "function" &&
    typeof service("agents")?.get === "function"
  );
}

const isRequest = (message, requestId) =>
  message?.source?.kind === "user" && message.source.rpcId === requestId;

function promptMessages(event) {
  return event?.type === "agent/inbox/spliced"
    ? event.data?.inserted
    : event?.type === "user/message"
      ? [event.data]
      : null;
}

export function idlePromptRecorded(event, requestId, source) {
  const rpcId = source?.requestId ?? requestId;
  const messages = promptMessages(event);
  return (
    Array.isArray(messages) &&
    messages.some(
      (message) =>
        isRequest(message, rpcId) &&
        (message.id === (source?.messageId ?? requestId) ||
          (source?.reclaimed && event.type === "user/message")),
    )
  );
}

function startedMessageKey(message) {
  return JSON.stringify([message.source.rpcId, message.id]);
}

function updateIndex(session, index, through) {
  while (index.offset < through) {
    const event = session.eventAt(index.offset);
    if (!event || event.seq !== index.offset) return false;
    const messages = promptMessages(event);
    if (Array.isArray(messages))
      for (const message of messages)
        if (message?.source?.kind === "user" && typeof message.source.rpcId === "string") {
          index.requests.add(message.source.rpcId);
          index.started.add(startedMessageKey(message));
          if (event.type === "user/message") index.users.add(message.source.rpcId);
        }
    index.offset++;
  }
  return true;
}

async function prepareReceiptIndex(session, interrupted) {
  let index = receiptIndexes.get(session);
  if (!index) {
    // A fork does not own the request IDs inherited from its parent.
    index = {
      offset: session.inheritedEventCount ?? 0,
      requests: new Set(),
      started: new Set(),
      users: new Set(),
    };
    receiptIndexes.set(session, index);
  }
  const through = session.seq;
  if (!Number.isSafeInteger(through) || index.offset > through) return null;
  while (index.offset < through) {
    if (
      interrupted() ||
      !updateIndex(session, index, Math.min(through, index.offset + EVENTS_PER_SLICE))
    )
      return null;
    if (index.offset < through) await new Promise((resolve) => setImmediate(resolve));
  }
  return index;
}

function sameModel(left, right) {
  return left?.provider === right?.provider && left?.model === right?.model;
}

function preflightRefusal(error) {
  const reason = error?.details?.reason ?? error?.code;
  if (reason === "MODEL_DOES_NOT_SUPPORT_IMAGES") return refused("model-images-unsupported");
  if (reason === "session/attachment-invalid" || error?.name === "AttachmentError")
    return refused("attachment-invalid");
  const message = error?.message;
  return refused(
    [
      "attachment-changed",
      "attachment-unavailable",
      "attachment-invalid",
      "invalid-prompt",
    ].includes(message)
      ? message
      : "dsh-idle-prompt-unavailable",
  );
}

export async function startIdlePrompt(
  command,
  { permits, service, resolveAgent, readContent, authorize },
) {
  const { permit, sessionId, requestId, source } = command;
  const rpcId = source?.requestId ?? requestId;
  const messageId = source?.messageId ?? requestId;
  const messageKey = JSON.stringify([rpcId, messageId]);
  const known = permits.outcome(permit);
  if (known) return known;
  const agents = service("agents");

  let attempted = false;
  try {
    const agent = await resolveAgent(sessionId);
    const changed = permits.outcome(permit);
    if (changed) return changed;
    if (
      typeof agent.runMaintenance !== "function" ||
      typeof agent.followup !== "function" ||
      typeof agent.session?.eventAt !== "function"
    )
      return refused("dsh-idle-prompt-unavailable");
    const parts = await readContent(command.content);
    const uploads = parts.some((part) => part.type === "file" && part.receiptId)
      ? service("fileUploads")
      : null;
    const receipts = [];
    const content = parts.map((part) => {
      if (part.type !== "file" || !part.receiptId) return part;
      const resolved = uploads?.resolve(agent, part.receiptId);
      if (!resolved) throw new Error("attachment-invalid");
      receipts.push(part.receiptId);
      return resolved;
    });
    const hasImage = content.some((part) => part.type === "image");
    const admit = async () => {
      const selection = hasImage ? agent.model.current() : null;
      if (selection) {
        const model = await service("llm").resolveModelInfo(selection.provider, selection.model);
        if (model.inputModalities && !model.inputModalities.includes("image"))
          return refused("model-images-unsupported");
      }
      const prepared = await service("attachments").admitPromptContent(content);
      const session = agent.session;
      const index = await prepareReceiptIndex(session, () => permits.outcome(permit));
      const changed = permits.outcome(permit);
      if (changed) return changed;
      if (!index) return refused("dsh-idle-prompt-unavailable");
      if (!(await authorize())) return result("revoked");
      let entered = false;
      try {
        return await agent.runMaintenance((signal) => {
          entered = true;
          const changed = permits.outcome(permit);
          if (changed) return changed;
          if (
            signal.aborted ||
            agents.get(sessionId) !== agent ||
            agent.id !== sessionId ||
            agent.session !== session ||
            agent.session?.header?.id !== sessionId ||
            agent.session.header.origin ||
            service("workspaceRegistry")?.archivedSessionIds?.includes(sessionId) ||
            !Array.isArray(agent.inbox?.nextTurn) ||
            !Array.isArray(agent.inbox?.nextStep)
          )
            return refused("dsh-idle-prompt-unavailable");
          if (session.seq - index.offset > EVENTS_PER_SLICE) return result("busy");
          if (session.seq < index.offset || !updateIndex(session, index, session.seq))
            return refused("dsh-idle-prompt-unavailable");
          const matches = (message) =>
            isRequest(message, rpcId) && (!source || message.id === messageId);
          const recorded = source
            ? index.started.has(messageKey) || (source.reclaimed && index.users.has(rpcId))
            : index.requests.has(rpcId);
          if (
            recorded ||
            agent.inbox.nextTurn.some(matches) ||
            agent.inbox.nextStep.some(matches)
          ) {
            uncertainStarts.get(agent.session)?.delete(rpcId);
            const accepted = result("accepted");
            permits.remember(permit, accepted);
            return accepted;
          }
          if (uncertainStarts.get(agent.session)?.has(rpcId)) return result("unknown");
          if (
            agent.inbox.nextTurn.length ||
            agent.inbox.nextStep.length ||
            (hasImage && !sameModel(selection, agent.model.current()))
          )
            return result("busy");

          const binding = receipts.length ? uploads.bindPrompt(agent, receipts, messageId) : null;
          const uncertain = uncertainStarts.get(agent.session) ?? new Set();
          uncertainStarts.set(agent.session, uncertain);
          try {
            // No await between checking the connection, Agent and inboxes and submitting.
            attempted = true;
            uncertain.add(rpcId);
            agent.followup({
              id: messageId,
              role: "user",
              content: prepared,
              source: { kind: "user", rpcId },
            });
            binding?.commit();
          } finally {
            binding?.[Symbol.dispose]();
          }
          uncertain.delete(rpcId);
          const accepted = result("accepted");
          permits.remember(permit, accepted);
          return accepted;
        });
      } catch (error) {
        if (entered) throw error;
        // DSH refuses the maintenance slot synchronously when its own work holds it.
        return result("busy");
      }
    };
    return await admit();
  } catch (error) {
    if (!attempted) return preflightRefusal(error);
    // Insertion and its listeners are synchronous, and a listener can fail after insertion.
    const unknown = result("unknown");
    permits.remember(permit, unknown);
    return unknown;
  }
}
