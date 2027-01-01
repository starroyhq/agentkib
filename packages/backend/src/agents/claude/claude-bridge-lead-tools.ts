import { EffectEpoch, type EffectClock } from "../../managed/effect-permission";
import type { TerminalUsageObservation } from "../../orchestration/lead-usage-cycles";
import type { TerminalReportSubmissionAuthority } from "./claude-bridge-report-submit";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { OPTIONAL_LEAD_TOOLS, type ClaudeBridgeCommandsRequest } from "@agentkib/runtime-protocol";
import {
  withLeadCallerWaitForResponse,
  type LeadCallerWait,
} from "../../orchestration/caller-wait";
import { workerToolReadOnly } from "../../orchestration-tools";
import { bridgeWorkerReadReply } from "../../orchestration/worker-read-delivery";
import type { ClaudeBridge } from "./claude-bridge";
import type { Connection } from "./claude-bridge-connection";
import type { ClaudeBridgeTarget } from "./claude-bridge-files";
import type { ReturnedTerminalReport, StoreReturnedTerminalReports } from "./claude-bridge-reports";
import { bridgeLeadCallSchema } from "./claude-bridge-schema";

/** A Project Agent in a terminal (docs/agents/project-agent.md); `orchestration-service.ts`. */
export interface BridgeLead {
  reportSubmission?: TerminalReportSubmissionAuthority;
  /** Its worker tools, or null when the session directs none. */
  tools(sessionId: string): Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }> | null;
  call(
    sessionId: string,
    name: string,
    input: Record<string, unknown>,
    hostResources?: boolean,
    callerWait?: LeadCallerWait,
  ): Promise<{ text: string; isError?: boolean }>;
  /** A person wrote to it. Resuming delegation requires a current source lease when supplied. */
  userSpoke(sessionId: string, assertSource?: () => void): void;
  /**
   * Its CLI began a turn by itself (background work woke it). Past the Project Agent's automatic
   * turns it names the device to stop that turn as; null lets it run.
   */
  selfTurn?(sessionId: string, assertSource?: () => void): { stopAs: string } | null;
  /** Why its delegation is paused, or null; the terminal tells the person. */
  paused?(sessionId: string): string | null;
  reportUnconfirmed?(sessionId: string, reportIds: readonly string[]): void;
  reportPauseChanged?(sessionId: string, paused: boolean): void | Promise<void>;
  reportUsageObserved?(sessionId: string, source: TerminalUsageObservation): void | Promise<void>;
  ownedReportIds?(sessionId: string): ReadonlySet<string>;
  drainReturnedReports?(
    sessionId: string,
    save: StoreReturnedTerminalReports,
    toolsOnly: boolean,
  ): boolean;
  restoreManagedReports?(
    target: ClaudeBridgeTarget,
    reports: readonly ReturnedTerminalReport[],
  ): boolean;
  canAttachBound?(target: ClaudeBridgeTarget): boolean;
  endpointAttached?(sessionId: string): void;
}

export function updateClaudeLeadToolSources(
  connection: Connection,
  input: Partial<ClaudeBridgeCommandsRequest> & {
    leadTools?: boolean;
    leadToolsRegistration?: string | null;
  },
  supportsLead: boolean,
) {
  const enabled = supportsLead ? (input.leadTools ?? connection.leadTools) : connection.leadTools;
  const optional = ClaudeLeadToolsRegistration.optional(input);
  for (const [name, source] of connection.leadOptionalToolSources ?? [])
    if (!ClaudeLeadToolsRegistration.allows(name, optional)) source.invalidate();
  if (connection.leadTools && !enabled) {
    connection.leadToolsSource?.invalidate();
    connection.leadQuota = undefined;
    connection.leadReportsRecovery = undefined;
  }
  connection.leadTools = enabled;
  connection.leadOptionalTools = optional;
  if (input.leadToolsRegistration !== undefined && supportsLead)
    (connection.leadToolsRegistration ??= new ClaudeLeadToolsRegistration()).acknowledge(
      input.leadToolsRegistration,
    );
  if (input.leadTools === false) connection.leadToolsRegistration?.offer(null);
}

export async function callClaudeBridgeLead(
  host: Pick<ConstructorParameters<typeof ClaudeBridge>[0], "lead" | "validate">,
  connection: Pick<
    Connection,
    "leadTools" | "leadOptionalTools" | "leadOnly" | "leadToolsSource" | "leadOptionalToolSources"
  >,
  binding: { target: ClaudeBridgeTarget; bindingId: string; revoked: boolean },
  {
    value,
    response,
    reply,
    current: leaseCurrent,
  }: {
    value: unknown;
    response: ServerResponse;
    reply(status: number, value: unknown): void;
    current(clock?: EffectClock): boolean;
  },
) {
  const input = bridgeLeadCallSchema.parse(value);
  const { lead } = host;
  const { target, bindingId } = binding;
  if (
    !connection.leadTools ||
    !lead ||
    !ClaudeLeadToolsRegistration.allows(input.name, connection.leadOptionalTools)
  )
    throw new Error("bridge-feature-unavailable");
  const sameTools = (connection.leadToolsSource ??= new EffectEpoch()).capture();
  let sameOptionalTool: (() => boolean) | undefined;
  if (Object.hasOwn(OPTIONAL_LEAD_TOOLS, input.name)) {
    const sources = (connection.leadOptionalToolSources ??= new Map());
    let source = sources.get(input.name);
    if (!source) sources.set(input.name, (source = new EffectEpoch()));
    sameOptionalTool = source.capture();
  }
  const current = (clock?: EffectClock) =>
    sameTools() && (sameOptionalTool?.() ?? true) && leaseCurrent(clock);
  if (!connection.leadOnly) host.validate(target, true, bindingId);
  const readOnly = workerToolReadOnly(input.name, input.input);
  if (!readOnly && !current()) return reply(409, { error: "bridge-lease-expired" });
  const answer = await withLeadCallerWaitForResponse(
    response,
    (callerWait) =>
      lead.call(
        target.sessionId,
        input.name,
        input.input,
        input.name === "worker_list" && input.leadHostResources === true,
        callerWait,
      ),
    { current },
  );
  const projected = bridgeWorkerReadReply(answer);
  if (readOnly) {
    // The captured terminal lease can lose authority after the tool service has resolved.
    const leaseError = () =>
      binding.revoked ? "bridge-binding-revoked" : !current() ? "stale-bridge-lease" : undefined;
    let error = leaseError();
    if (!error) {
      if (connection.leadOnly) {
        host.validate(target, false, bindingId, true);
        if (lead.canAttachBound?.(target) !== true) throw new Error("bridge-feature-unavailable");
      } else host.validate(target, true, bindingId);
      error = leaseError();
    }
    if (error) return reply(410, { error });
  }
  return reply(200, projected);
}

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

export function connectedBridgeLeadTools(
  lead: BridgeLead | undefined,
  id: string,
  connection: Connection,
) {
  return offeredLeadTools(
    connection.leadTools ? lead : undefined,
    id,
    connection.leadOptionalTools,
  );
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
