const CONFIG_ID = /^[A-Za-z0-9._:@/+-]{1,128}$/;
const MAX_CONFIG_CONTROLS = 64;
const MAX_CONFIG_CHOICES = 2_048;

const devinOptionIds = ["model", "thought_level", "speed", "mode"] as const;
export type DevinOptionId = (typeof devinOptionIds)[number];
export type DevinEvidenceCompleteness =
  | "missing"
  | "empty"
  | "complete"
  | "partial"
  | "invalid"
  | "truncated";

export type DevinOption = {
  current?: string;
  preferred?: string;
  choices: ReadonlySet<string>;
  completeness: DevinEvidenceCompleteness;
};

export type DevinConfig = Partial<Record<DevinOptionId, DevinOption>> & {
  completeness?: Exclude<DevinEvidenceCompleteness, "missing">;
};

function configString(value: unknown): string | undefined {
  return typeof value === "string" && CONFIG_ID.test(value) ? value : undefined;
}

function configRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readOption(entry: Record<string, unknown>): DevinOption {
  const current = configString(entry.currentValue);
  const preferred = configString(entry.defaultValue);
  const facts = { ...(current && { current }), ...(preferred && { preferred }) };
  const choices = new Set<string>();
  const { options } = entry;
  const option = (completeness: DevinEvidenceCompleteness): DevinOption => ({
    ...facts,
    choices,
    completeness,
  });
  let damaged =
    (Object.hasOwn(entry, "currentValue") && current === undefined) ||
    (Object.hasOwn(entry, "defaultValue") && preferred === undefined);
  if (!Object.hasOwn(entry, "options")) {
    if (!damaged) return option("missing");
    return option(current || preferred ? "partial" : "invalid");
  }
  if (!Array.isArray(options)) return option("invalid");

  let remaining = MAX_CONFIG_CHOICES;
  const addChoice = (item: Record<string, unknown> | undefined) => {
    const choice = configString(item?.value);
    if (choice) choices.add(choice);
    else damaged = true;
  };
  for (const value of options) {
    if (remaining-- === 0) return option("truncated");
    const item = configRecord(value);
    if (item && Object.hasOwn(item, "options")) {
      // ACP allows a group with one level of select options.
      if (!Array.isArray(item.options)) {
        damaged = true;
        continue;
      }
      for (const member of item.options) {
        if (remaining-- === 0) return option("truncated");
        addChoice(configRecord(member));
      }
    } else {
      addChoice(item);
    }
  }
  if (damaged) return option(choices.size || current || preferred ? "partial" : "invalid");
  return option(choices.size ? "complete" : "empty");
}

/** Retain the latest ACP declaration and identify which missing facts can be used as evidence. */
export function devinConfigOptions(result: Record<string, unknown>): DevinConfig | undefined {
  if (!Object.hasOwn(result, "configOptions")) return;
  const { configOptions } = result;
  if (!Array.isArray(configOptions)) return { completeness: "invalid" };
  if (!configOptions.length) return { completeness: "empty" };
  const config: DevinConfig = { completeness: "complete" };
  for (const value of configOptions.slice(0, MAX_CONFIG_CONTROLS)) {
    const entry = configRecord(value);
    if (!entry || !configString(entry.id)) {
      config.completeness = "partial";
      continue;
    }
    const id = devinOptionIds.find((candidate) => candidate === entry.id);
    if (!id) continue;
    if (config[id]) {
      // A second declaration cannot resolve which control owns the choices.
      config[id] = { choices: new Set(), completeness: "invalid" };
      config.completeness = "partial";
    } else {
      config[id] = readOption(entry);
    }
  }
  if (configOptions.length > MAX_CONFIG_CONTROLS) config.completeness = "truncated";
  return config;
}
