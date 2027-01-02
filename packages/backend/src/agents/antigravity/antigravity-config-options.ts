import { AcpUndispatchedError } from "../acp/prompt-dispatch";
import {
  antigravityPermissionRequiresFullAccess,
  isAntigravityPermissionMode,
} from "@agentkib/runtime-protocol";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The ACP options (`configOptions`) a session response or update carries. */
export function antigravityConfigOptionsOf(value: unknown): Record<string, unknown>[] | undefined {
  if (!object(value) || !Array.isArray(value.configOptions)) return undefined;
  return value.configOptions.filter(
    (option): option is Record<string, unknown> => object(option) && typeof option.id === "string",
  );
}

export function antigravityModeUpdate(
  options: readonly Record<string, unknown>[],
  mode: unknown,
): Record<string, unknown>[] {
  const updated = options.filter(({ id }) => id !== "mode");
  if (isAntigravityPermissionMode(mode)) updated.push({ id: "mode", currentValue: mode });
  return updated;
}

export function antigravityAdoptNativeMode(
  expected: Record<string, string> | undefined,
  mode: unknown,
  changed?: (mode: string) => void,
): void {
  if (expected && isAntigravityPermissionMode(mode) && mode !== expected.mode) {
    expected.mode = mode;
    changed?.(mode);
  }
}

export function antigravityAttachmentSettings(
  option: (key: string) => string | undefined,
  config?: Record<string, string>,
): Record<string, string> {
  const model = config?.model ?? option("model");
  const mode = config?.mode ?? option("mode");
  if (!model || !mode) throw new AcpUndispatchedError("session-unavailable");
  return { model, mode, ...config };
}

export function antigravitySettingsInOrder(values: Record<string, string>): [string, string][] {
  // Model selection can reset options that belong to the model.
  return ["model", "thought_level", "mode"].flatMap((id): [string, string][] =>
    values[id] === undefined ? [] : [[id, values[id]]],
  );
}

export function antigravityOptionChoices(options: readonly Record<string, unknown>[], id: string) {
  const choices = options.find((entry) => entry.id === id)?.options;
  if (!Array.isArray(choices)) return [];
  const distinct = new Set<string>();
  return choices.slice(0, 256).flatMap((entry: unknown) => {
    if (!object(entry)) return [];
    const entries =
      typeof entry.group === "string" && Array.isArray(entry.options)
        ? entry.options.slice(0, 256)
        : [entry];
    return entries.flatMap((choice: unknown) => {
      if (
        !object(choice) ||
        !isAntigravityPermissionMode(choice.value) ||
        distinct.has(choice.value) ||
        distinct.size >= 256
      )
        return [];
      distinct.add(choice.value);
      const name =
        typeof choice.name === "string" && choice.name.trim() && choice.name.length <= 128
          ? choice.name
          : choice.value;
      const description =
        typeof choice.description === "string" && choice.description.length <= 1024
          ? choice.description
          : undefined;
      return [{ id: choice.value, name, ...(description && { description }) }];
    });
  });
}

export function antigravityChoices(options: readonly Record<string, unknown>[]) {
  const efforts = antigravityOptionChoices(options, "thought_level").map((entry) => entry.id);
  return {
    models: antigravityOptionChoices(options, "model").map((entry) => ({
      id: entry.id,
      displayName: entry.name,
      efforts,
      serviceTierIds: [],
    })),
    serviceTiers: [],
    permissionModes: antigravityOptionChoices(options, "mode").map((entry) => {
      const risky = antigravityPermissionRequiresFullAccess(entry.id);
      return { ...entry, risky, fullAccessOnly: risky };
    }),
  };
}

export type AntigravityOptionWrite = { id: string; value: string; modelEchoSeen?: true };

export function antigravityObserveModelEcho(
  update: Record<string, unknown>,
  confirmedModel: string | undefined,
  own?: AntigravityOptionWrite,
): boolean {
  const model = update.currentModelId;
  if (update.sessionUpdate !== "current_model_update" || typeof model !== "string") return false;
  if (own?.id === "model" && model === own.value) {
    own.modelEchoSeen = true;
    return true;
  }
  // A return to the previously confirmed model contradicts an already observed target echo.
  return !own?.modelEchoSeen && model === confirmedModel;
}

export function antigravityOptionsChanged(
  before: readonly Record<string, unknown>[],
  after: readonly Record<string, unknown>[],
  own?: AntigravityOptionWrite,
): boolean {
  const current = (options: readonly Record<string, unknown>[], id: string) =>
    options.find((entry) => entry.id === id)?.currentValue ?? null;
  const confirmedWrite = own && current(after, own.id) === own.value ? own.id : undefined;
  const confirmedModelChange =
    confirmedWrite === "model" && current(before, "model") !== current(after, "model");
  return ["model", "thought_level", "mode"].some((id) => {
    // Only the frame that confirms the model change can also reset its reasoning effort.
    if (id === confirmedWrite || (id === "thought_level" && confirmedModelChange)) return false;
    return current(before, id) !== current(after, id);
  });
}
