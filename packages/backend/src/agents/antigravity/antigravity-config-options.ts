import {
  antigravityPermissionRequiresFullAccess,
  isAntigravityPermissionMode,
} from "@agentkib/runtime-protocol";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
