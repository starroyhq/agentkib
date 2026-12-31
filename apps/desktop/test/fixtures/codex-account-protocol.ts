/** Standard v2 response shapes checked against codex-cli 0.177.1. */
export const apiKeyAccount = { account: { type: "apiKey" }, requiresOpenaiAuth: true };

export function chatgptAccount(userId: string, workspaceId?: string) {
  return {
    account: { type: "chatgpt", email: "fixture@example.invalid", planType: "plus" },
    requiresOpenaiAuth: true,
    userId,
    workspaceRouting: workspaceId
      ? {
          chatgptAccountId: workspaceId,
          backendOrigin: "https://fixture.example.invalid",
          accountRoutingOverride: "NO_CONSTRAINT",
        }
      : null,
  };
}

export function listedCodexModel(model: string, isDefault = true) {
  return {
    id: model,
    model,
    displayName: model,
    description: "Fixture model",
    hidden: false,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Fixture effort" }],
    isDefault,
  };
}
