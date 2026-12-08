import type { SessionActivity, SubagentCatalog, SubagentStatus } from "@agentkib/runtime-protocol";
import { redactToolText } from "./conversation-tools";

export type ActivityTimes = { startedAt?: string; endedAt?: string };
export type ActivityChildEvidence = ActivityTimes & {
  id?: string;
  title: string;
  status?: SubagentStatus;
};
export type ActivityBackgroundEvidence = { toolId: string; activity: SessionActivity };
export type ActivityEvidence = {
  children: ReadonlyMap<string, ActivityChildEvidence>;
  background?: readonly ActivityBackgroundEvidence[];
};

// Internal only: existing /subagents callers keep their original response shape.
export const activityEvidence = new WeakMap<SubagentCatalog, ActivityEvidence>();

export function activityTime(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 128 && Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}

export function activityTitle(value: unknown): string {
  return typeof value === "string"
    ? [...redactToolText(value.slice(0, 8192)).replace(/\s+/gu, " ").trim()].slice(0, 120).join("")
    : "";
}

export function firstActivitySentence(value: unknown): string {
  if (typeof value !== "string") return "";
  const firstLine = value.trimStart().split(/\r?\n/, 1)[0] ?? "";
  const sentence = /^.*?(?:[。！？]|[.!?](?=\s|$))/u.exec(firstLine)?.[0] ?? firstLine;
  return activityTitle(sentence);
}

export function backgroundCommandTitle(value: unknown): string {
  if (typeof value !== "string") return "";
  const command = value.slice(0, 8192);
  // Delimit shell clauses only outside quotes and escapes. Never send the later clauses.
  let quote = "";
  let escaped = false;
  for (let index = 0; index < command.length; index++) {
    const character = command[index];
    if (escaped) {
      escaped = false;
    } else if (character === "\\" && quote !== "'") {
      escaped = true;
    } else if (quote) {
      if (character === quote) quote = "";
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (
      ";|\n".includes(character) ||
      (character === "&" && !/[<>]/.test(command[index - 1] ?? "") && command[index + 1] !== ">")
    ) {
      return activityTitle(command.slice(0, index));
    }
  }
  return activityTitle(command);
}

export function isActiveActivity(status: SubagentStatus): boolean {
  return ["starting", "running", "waiting-input", "waiting-approval"].includes(status);
}
