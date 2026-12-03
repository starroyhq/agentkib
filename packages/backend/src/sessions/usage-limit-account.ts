import { createHmac } from "node:crypto";

export function usageLimitAccountKey(
  salt: string,
  agent: "claude-code" | "codex",
  account: readonly string[],
): string {
  return createHmac("sha256", salt)
    .update(JSON.stringify([agent, ...account]))
    .digest("hex");
}

export function usageLimitAccountChanged(
  held: string | null | undefined,
  current: string | null | undefined,
): boolean {
  return !!held && !!current && held !== current;
}
