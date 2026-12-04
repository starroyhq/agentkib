import { createHash } from "node:crypto";
import { REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import { HttpError } from "./http-error";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left === right ? 0 : 1))
      .map(([key, child]) => [key, canonical(child)]),
  );
}

export function workspaceResumeIntent(input: Record<string, unknown>, operation = input.operation) {
  if (!["send", "lead-designate", "lead-assign-workers"].includes(String(operation)))
    throw new Error("invalid_request");
  return createHash("sha256")
    .update(
      JSON.stringify(
        canonical({
          operation,
          sessionId: input.sessionId,
          requestId: input.requestId,
          expectedRevision: input.expectedRevision,
          text: input.text,
          attachmentIds: input.attachmentIds,
          resourceIds: input.resourceIds,
          historyReferences: input.historyReferences,
          workers: input.workers,
          scope: input.scope,
        }),
      ),
    )
    .digest("hex");
}

export function workspaceResumeConfirmation(
  input: Record<string, unknown>,
  operation: string,
  local: boolean,
) {
  const tickets = input.workspaceResumeTickets;
  if (tickets === undefined) return;
  if (!local) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.permissionDenied);
  if (!tickets || typeof tickets !== "object" || Array.isArray(tickets))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidInput);
  return {
    intent: workspaceResumeIntent(input, operation),
    tickets,
    ...(operation === "send" && { requestId: input.requestId }),
  };
}

export function canSendWithWorkspaceResume(
  snapshot: {
    status?: string;
    sendDisabledReason?: string;
    executionMode?: string;
    sendEnabled?: boolean;
  },
  consent: ReturnType<typeof workspaceResumeConfirmation>,
) {
  if (!consent) return snapshot.sendEnabled === true;
  return (
    snapshot.executionMode === "codex-managed" &&
    snapshot.status === "idle" &&
    (snapshot.sendDisabledReason === "native-policy-sandbox-tmpdir-mismatch" ||
      snapshot.sendDisabledReason === "native-policy-sandbox-slash-tmp-mismatch")
  );
}
