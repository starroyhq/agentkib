const TASK_HEADING = "Task from your Project Agent:\n";
const CONTEXT_TAG = "<agentkib-worker-context>";
const CONTEXT_END = "\n</agentkib-worker-context>";

export const DELEGATION_AUTHORIZATION =
  "Leave irreversible or authorization-required actions to the user: publishing, deploying, deleting data, sending externally, and changing user settings (including model and reasoning effort). Edit project configuration as authorized by the task.";
export const DELEGATION_DEFAULT =
  "For other uncertain decisions, choose a default using existing project rules and conventions. Wait only if choosing wrong at a design fork would require substantial rework. Keep advancing independent work while you wait.";

// This wording is part of the native task envelope. Keep recognizing it in saved history
// when writing a different version.
export const WORKER_DECISION_DEFAULTS = `Worker task from your Project Agent. ${DELEGATION_AUTHORIZATION} ${DELEGATION_DEFAULT} Record decisions in your PR description or final report and continue.`;

const CONTEXT_START = `\n\n${CONTEXT_TAG}\n${WORKER_DECISION_DEFAULTS}`;

export function workerTaskWithContext(
  body: string,
  role?: { label: string; description: string },
): string {
  // Some native clients treat a leading slash as a command. Delegation sends a task.
  const task = /^\s*\//u.test(body) ? TASK_HEADING + body : body;
  const roleText = role
    ? `\n\nWorker role: ${JSON.stringify(role.label)}\n${JSON.stringify(role.description)}`
    : "";
  return `${task}${CONTEXT_START}${roleText}${CONTEXT_END}`;
}

/** Presentation only. Dispatch, proof and replay continue to use the exact native input. */
export function workerTaskDisplayText(value: string): string {
  if (!value.endsWith(CONTEXT_END)) return value;
  const index = value.lastIndexOf(CONTEXT_START);
  if (index === -1) return value;
  const role = value.slice(index + CONTEXT_START.length, -CONTEXT_END.length);
  if (role && !role.startsWith('\n\nWorker role: "')) return value;
  const body = value.slice(0, index);
  return body.startsWith(TASK_HEADING) && /^\s*\//u.test(body.slice(TASK_HEADING.length))
    ? body.slice(TASK_HEADING.length)
    : body;
}

/** An automatically derived native title can already be flattened or truncated. */
export function workerTaskDisplayTitle(value: string): string {
  const body = workerTaskDisplayText(value);
  if (body !== value) return body;
  const index = value.lastIndexOf(CONTEXT_TAG);
  if (index <= 0 || !/\s/u.test(value[index - 1]!)) return value;
  const tail = value.slice(index + CONTEXT_TAG.length).trimStart();
  if (
    tail &&
    !WORKER_DECISION_DEFAULTS.startsWith(tail) &&
    !tail.startsWith(WORKER_DECISION_DEFAULTS)
  )
    return value;
  const title = value.slice(0, index).trimEnd();
  return title.replace(/^Task from your Project Agent:\s+(?=\/)/u, "");
}

export function projectWorkerTaskMessage<T extends Record<string, unknown>>(event: T): T {
  if (event.kind !== "user-message" || typeof event.content !== "string") return event;
  const content = workerTaskDisplayText(event.content);
  return content === event.content ? event : { ...event, content };
}

export function projectWorkerQueue(value: unknown): unknown {
  const record = (item: unknown): item is Record<string, unknown> =>
    !!item && typeof item === "object" && !Array.isArray(item);
  if (!record(value) || !Array.isArray(value.data)) return value;
  return {
    ...value,
    data: value.data.map((item: unknown) =>
      record(item) && Array.isArray(item.input)
        ? {
            ...item,
            input: item.input.map((part: unknown) =>
              record(part) && part.type === "text" && typeof part.text === "string"
                ? { ...part, text: workerTaskDisplayText(part.text) }
                : part,
            ),
          }
        : item,
    ),
  };
}
