import { randomUUID } from "node:crypto";
import { OPTIONAL_LEAD_TOOLS, type ClaudeBridgeCommandsRequest } from "@agentkib/runtime-protocol";
import type { BridgeLead } from "./claude-bridge";

export function offeredLeadTools(
  lead: BridgeLead | undefined,
  sessionId: string,
  tools: readonly string[] | undefined,
) {
  try {
    return (
      lead
        ?.tools(sessionId)
        ?.filter(({ name }) => ClaudeLeadToolsRegistration.allows(name, tools))
        .sort(
          (a, b) => Number(a.name === "worker_restart") - Number(b.name === "worker_restart"),
        ) ?? null
    );
  } catch {
    // Losing a tool source must not prevent the terminal from getting its commands.
    return null;
  }
}

/** A lease can acknowledge only the complete tool list this host offered to it. */
export class ClaudeLeadToolsRegistration {
  static optional(input: Partial<ClaudeBridgeCommandsRequest>): string[] {
    return Object.entries(OPTIONAL_LEAD_TOOLS)
      .filter(([, { field }]) => input[field] === true)
      .map(([name]) => name);
  }

  static allows(name: string, tools?: readonly string[]): boolean {
    // Compatibility: A terminal lease can only call the optional tools it declared.
    return !Object.hasOwn(OPTIONAL_LEAD_TOOLS, name) || tools?.includes(name) === true;
  }

  #offer?: { key: string; id: string };
  #acknowledged?: string;

  acknowledge(id: string | null): void {
    this.#acknowledged = id && id === this.#offer?.id ? id : undefined;
  }

  offer(tools: ReturnType<BridgeLead["tools"]>): string | undefined {
    if (!tools?.length) {
      this.#offer = undefined;
      return;
    }
    const key = JSON.stringify(tools);
    if (key !== this.#offer?.key) this.#offer = { key, id: randomUUID() };
    return this.#offer.id;
  }

  ready(tools: ReturnType<BridgeLead["tools"]>): true | null {
    const id = this.offer(tools);
    return id !== undefined && this.#acknowledged === id ? true : null;
  }
}
