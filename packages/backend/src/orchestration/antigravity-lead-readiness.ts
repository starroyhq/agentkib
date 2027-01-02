import { REMOTE_ERROR_CODES as codes, type RemoteErrorCode } from "@agentkib/runtime-protocol";
import type { EndpointResult, LeadEndpoint, LeadToolRegistration } from "../orchestration-endpoint";
import type { LeadEndpointRegistry } from "../orchestration-lead-endpoints";
import type { Lead, LeadRegistry } from "../orchestration-registry";
import { workerRefusal } from "../orchestration-tool-results";
import { workerTools } from "../orchestration-tools";
import type { LeadCallerWait } from "./caller-wait";
import type { LaneHost } from "./lane-host";
import { authorizeWorkerRead } from "./worker-read-delivery";
import { workerReadLaneMatches } from "./worker-reads";
import { stageLeadMcpReadWitness } from "./lead-mcp-delivery";

type Proof<T> =
  | { readonly kind: "verified"; readonly value: T }
  | { readonly kind: "withheld"; readonly reason: RemoteErrorCode };

/**
 * Current C3 source, I2 scope, and committed role. Stamps remain stable only while their
 * authority is continuous, including current attachment ownership and effective membership.
 * Rebinding, revocation followed by same-value regrant, and a new attachment owner need new stamps.
 */
export type AntigravityLeadEvidence = {
  readonly source: Proof<{
    readonly sessionId: string;
    readonly workspaceId: string;
    readonly bindingGeneration: symbol;
    readonly runtimeGeneration: symbol;
  }>;
  readonly scope: Proof<{
    readonly deviceId: string;
    readonly workspaceId: string;
    readonly generation: symbol;
  }>;
  readonly role:
    | { readonly kind: "ordinary" | "worker" }
    | { readonly kind: "lead"; readonly generation: symbol };
};

type ReadTool = "worker_list" | "worker_read";
type Grant = {
  source: Extract<AntigravityLeadEvidence["source"], { kind: "verified" }>["value"];
  scope: Extract<AntigravityLeadEvidence["scope"], { kind: "verified" }>["value"];
  registration: symbol;
  lead: Lead;
};

export type AntigravityLeadReadStatus =
  | { state: "unavailable"; reason: RemoteErrorCode }
  | { state: "candidate" | "registered-pending" | "mounted" | "read-ready" };

/** The integration may add this branch only after proving a separate write authorization. */
export type AntigravityLeadStatus = AntigravityLeadReadStatus | { state: "write-ready" };
export type AntigravityLeadAttachment = { end(): Promise<void> };

type Dependencies = {
  registry: LeadRegistry;
  lanes: LaneHost;
  endpoints: LeadEndpointRegistry;
  serverName: string;
  observe(): AntigravityLeadEvidence;
  /**
   * Stage a read-only projection for the original request. At delivery, filter by the current
   * lead and I2 scope and verify the source synchronously. Incomplete reads cannot prove readiness.
   */
  read(
    lead: Lead,
    tool: ReadTool,
    input: Record<string, unknown>,
    callerWait: LeadCallerWait,
  ): Promise<(current: Lead) => { result: EndpointResult; verified: boolean }>;
};

type Attempt = {
  grant: Grant;
  pending?: Promise<LeadEndpoint | null>;
  endpoint?: LeadEndpoint;
  attachment?: AntigravityLeadAttachment;
  witnessed: Set<ReadTool>;
};

const readOnlyTools = workerTools({ approvals: [], answers: false }).filter(
  ({ name }) => name === "worker_list" || name === "worker_read",
);

function sameGrant(a: Grant, b: Grant) {
  return (
    a.registration === b.registration &&
    a.source.bindingGeneration === b.source.bindingGeneration &&
    a.source.runtimeGeneration === b.source.runtimeGeneration &&
    a.source.workspaceId === b.source.workspaceId &&
    a.scope.deviceId === b.scope.deviceId &&
    a.scope.generation === b.scope.generation &&
    a.lead.createdAt === b.lead.createdAt
  );
}

/** One AGY session. Registration never starts an endpoint or an ACP operation. */
export class AntigravityLeadReadiness {
  #attempt?: Attempt;

  constructor(
    private readonly sessionId: string,
    private readonly deps: Dependencies,
  ) {}

  status(): AntigravityLeadReadStatus {
    const current = this.#observe();
    if ("state" in current) return current;
    const attempt = this.#attempt;
    if (
      !attempt?.attachment ||
      !this.deps.endpoints.owns(this.sessionId, attempt) ||
      !sameGrant(attempt.grant, current)
    )
      return { state: "registered-pending" };
    return { state: attempt.witnessed.size === readOnlyTools.length ? "read-ready" : "mounted" };
  }

  /** Called by the host when the user is about to attach this registered session. */
  async open(): Promise<LeadToolRegistration | null> {
    const grant = this.#observe();
    if ("state" in grant) {
      if (this.#attempt) await this.#retireAttempt(this.#attempt);
      return null;
    }

    let attempt = this.#attempt;
    if (!attempt || !sameGrant(attempt.grant, grant)) {
      if (attempt) void this.#retireAttempt(attempt);
      attempt = { grant, witnessed: new Set() };
      this.#attempt = attempt;
      const opening = attempt;
      attempt.pending = this.deps.endpoints
        .open(
          this.sessionId,
          () => ({
            serverName: this.deps.serverName,
            instructions: "Read the current project's assigned workers and dispatch receipts.",
            tools: readOnlyTools,
            call: (name, input, callerWait) => this.#call(opening, name, input, callerWait),
          }),
          opening,
        )
        .catch(() => null);
    }

    const endpoint = await attempt.pending;
    if (endpoint && this.#current(attempt)) {
      attempt.endpoint = endpoint;
      return endpoint;
    }
    await this.#retireAttempt(attempt);
    return null;
  }

  /** Consume only the endpoint carried by the acknowledged native attachment. */
  acknowledgeAttachment(registration: LeadToolRegistration): AntigravityLeadAttachment | null {
    const attempt = this.#attempt;
    if (
      !attempt ||
      attempt.attachment ||
      !this.#current(attempt) ||
      attempt.endpoint !== registration
    )
      return null;
    const attachment = { end: () => this.#retireAttempt(attempt) };
    attempt.attachment = attachment;
    return attachment;
  }

  /** Role-wide revocation. Native attachment end uses its own handle. */
  revoke(): Promise<void> {
    this.#attempt = undefined;
    return this.deps.endpoints.revoke(this.sessionId);
  }

  #retireAttempt(attempt: Attempt): Promise<void> {
    if (this.#attempt !== attempt) return Promise.resolve();
    this.#attempt = undefined;
    return this.deps.endpoints.revoke(this.sessionId, attempt);
  }

  #observe(): AntigravityLeadReadStatus | Grant {
    const { source, scope, role } = this.deps.observe();
    if (role.kind === "worker") return { state: "unavailable", reason: codes.sessionIsAWorker };
    if (source.kind === "withheld") return { state: "unavailable", reason: source.reason };
    if (scope.kind === "withheld") return { state: "unavailable", reason: scope.reason };
    if (
      source.value.sessionId !== this.sessionId ||
      source.value.workspaceId !== scope.value.workspaceId
    )
      return { state: "unavailable", reason: codes.workspaceNotAuthorized };
    if (role.kind !== "lead") return { state: "candidate" };
    const lead = this.deps.registry.observeLead(this.sessionId);
    if (!lead || lead.deviceId !== scope.value.deviceId || lead.reason === "authorization-changed")
      return { state: "unavailable", reason: codes.workspaceNotAuthorized };
    return {
      source: { ...source.value },
      scope: { ...scope.value },
      registration: role.generation,
      lead,
    };
  }

  #current(attempt: Attempt) {
    if (this.#attempt !== attempt || !this.deps.endpoints.owns(this.sessionId, attempt))
      return false;
    const current = this.#observe();
    return !("state" in current) && sameGrant(attempt.grant, current);
  }

  async #call(
    attempt: Attempt,
    name: string,
    input: Record<string, unknown>,
    callerWait: LeadCallerWait,
  ): Promise<EndpointResult> {
    if (name !== "worker_list" && name !== "worker_read") return workerRefusal("tool-not-offered");
    const attachment = attempt.attachment;
    const current = () => attachment !== undefined && this.#current(attempt);
    if (!current()) return workerRefusal("lead-unavailable");
    if (!attempt.endpoint?.validateToolInput?.(name, input))
      return workerRefusal(codes.invalidRequestDetail);

    const lead = this.deps.registry.observeLead(this.sessionId);
    const lane =
      name === "worker_read" ? lead?.lanes.find(({ name }) => name === input.worker) : undefined;
    if (!lead || (name === "worker_read" && !lane)) return workerRefusal("worker-not-assigned");

    // The MCP transport consumes this staged projection through deliverWorkerRead.
    return authorizeWorkerRead(
      this.deps,
      current,
      lead,
      name,
      async () => {
        const project = await this.deps.read(lead, name, input, callerWait);
        return (latest) => {
          const { result, verified } = project(latest);
          if (!verified || result.isError) return result;
          return stageLeadMcpReadWitness(result, () => {
            if (!current()) return;
            const settledLead = this.deps.registry.observeLead(this.sessionId);
            if (settledLead && (!lane || workerReadLaneMatches(this.deps.lanes, settledLead, lane)))
              attempt.witnessed.add(name);
          });
        };
      },
      true,
      input.worker,
    );
  }
}
