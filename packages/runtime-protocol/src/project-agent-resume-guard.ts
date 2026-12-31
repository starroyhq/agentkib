import {
  REMOTE_PROJECT_AGENT_RESUME_GUARD_CONTRACT,
  type ProjectAgentResumeGuard,
} from "./generated/remote-contract";

const proof = REMOTE_PROJECT_AGENT_RESUME_GUARD_CONTRACT.proof;
const pauseIdPattern = new RegExp(proof.properties.pauseId.pattern, "u");
const contextPattern = new RegExp(proof.properties.context.pattern, "u");

export function isProjectAgentProtectedResumeOperation(value: unknown) {
  return (
    value === REMOTE_PROJECT_AGENT_RESUME_GUARD_CONTRACT.resumeOperation ||
    value === REMOTE_PROJECT_AGENT_RESUME_GUARD_CONTRACT.reauthorizeOperation
  );
}

export function isProjectAgentProtectedResumeControlOperation(value: unknown) {
  return (
    value === REMOTE_PROJECT_AGENT_RESUME_GUARD_CONTRACT.resumeControlOperation ||
    value === REMOTE_PROJECT_AGENT_RESUME_GUARD_CONTRACT.reauthorizeControlOperation
  );
}

export function parseProjectAgentResumeGuard(value: unknown): ProjectAgentResumeGuard | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { version, pauseId, context } = value as Record<string, unknown>;
  if (
    version === proof.properties.version.const &&
    typeof pauseId === "string" &&
    pauseId.length === 36 &&
    pauseIdPattern.test(pauseId) &&
    typeof context === "string" &&
    context.length === 64 &&
    contextPattern.test(context) &&
    Object.keys(value).length === proof.required.length &&
    proof.required.every((field) => Object.hasOwn(value, field))
  )
    return { version, pauseId, context };
}

export function readProjectAgentResumeEvidence(input: Record<string, unknown>) {
  const guard = parseProjectAgentResumeGuard({
    version: proof.properties.version.const,
    pauseId: input.expectedPauseId,
    context: input.expectedContext,
  });
  return guard && { expectedPauseId: guard.pauseId, expectedContext: guard.context };
}
