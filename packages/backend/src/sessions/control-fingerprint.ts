import { createHash } from "node:crypto";

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function stableClaudeHostValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableClaudeHostValue).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableClaudeHostValue((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export function claudeCommandFingerprintInput(value: Record<string, unknown>): string {
  const { runtimeBootId: _runtimeBootId, ...command } = value;
  return stableClaudeHostValue(command);
}

export function stableDshWireValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableDshWireValue).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableDshWireValue(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export function controlReceiptFingerprint(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}
