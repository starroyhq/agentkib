import { REMOTE_LEGACY_CODEX, REMOTE_REQUEST_PATH } from "@agentkib/runtime-protocol";

const textActions = new Set(["queue-add", "queue-update", "steer"]);

export function sessionMessageRequestText(path: string, body: unknown): string | undefined {
  if (!body || typeof body !== "object") return;
  const value = body as Record<string, unknown>;
  if (path === REMOTE_REQUEST_PATH.managedCreate)
    return typeof value.prompt === "string" ? value.prompt : undefined;
  const codexAlias = REMOTE_LEGACY_CODEX.prefix.slice(1);
  const action = path.startsWith(codexAlias) ? path.slice(codexAlias.length) : value.operation;
  if (
    typeof value.text === "string" &&
    (path === REMOTE_REQUEST_PATH.send ||
      ((path === REMOTE_REQUEST_PATH.managedAction || path.startsWith(codexAlias)) &&
        typeof action === "string" &&
        textActions.has(action)))
  )
    return value.text;
}
