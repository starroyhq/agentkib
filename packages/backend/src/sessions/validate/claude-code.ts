import { CLAUDE_PERMISSION_MODES, claudeModelOption } from "@agentkib/runtime-protocol";
import { validateProviderSettings } from "./settings";
import type { ProviderControlValidator } from "./types";

export const validateClaudeControl: ProviderControlValidator = (request, context) => {
  const { operation, legacyCodex, settings } = request;
  if (legacyCodex) return { available: false };

  if (operation === "adopt-terminal")
    return { available: context.executionMode === "claude-managed", publicReceipt: true };
  if (operation === "handover-terminal")
    return {
      available: context.executionMode === "claude-follower",
      publicReceipt: true,
      requiresSend: true,
    };

  if (context.executionMode === "claude-follower") {
    if (operation === "rename") return { available: true, publicReceipt: true };
    // A connected terminal accepts inbox operations and can open its own model selector.
    if (operation === "open-model-picker")
      return {
        available: context.verifiedClaudeManaged,
        publicReceipt: true,
        idleExecutionMode: "claude-follower",
      };
    if (operation === "queue-delete")
      return { available: true, publicReceipt: true, queueItem: "pending-or-unknown" };
    const sendingToInbox = operation === "steer" || operation === "queue-add";
    return {
      available: sendingToInbox,
      publicReceipt: sendingToInbox,
      ...(sendingToInbox ? { inputFormat: "claude-terminal" } : {}),
    };
  }
  if (context.executionMode !== "claude-managed" || operation === "open-model-picker")
    return { available: false };

  return {
    available: true,
    publicReceipt: true,
    inputFormat: "claude",
    ...(operation === "queue-add" ? { appendToCurrentQueue: true } : {}),
    ...(["queue-steer", "queue-delete"].includes(operation) ? { requiresSend: true } : {}),
    ...(["queue-update", "queue-delete", "queue-steer"].includes(operation)
      ? { queueItem: "pending" }
      : {}),
    ...(operation === "settings" && settings
      ? {
          settings: validateProviderSettings(
            settings.body,
            settings.state,
            {
              clearEffort: true,
              resolvedModel: true,
              permissionModes: CLAUDE_PERMISSION_MODES,
              matchModel: (name, models) =>
                claudeModelOption(
                  models.flatMap((model) => (model.id ? [{ ...model, value: model.id }] : [])),
                  name,
                )?.value ?? name,
            },
            context.requireFullAccess,
          ),
        }
      : {}),
  };
};
