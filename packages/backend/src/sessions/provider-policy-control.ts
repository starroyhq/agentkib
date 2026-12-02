import { createHmac, randomBytes } from "node:crypto";
import type {
  ProviderDisableImpact,
  ProviderPolicyReply,
  ProviderPolicyRequest,
} from "@agentkib/runtime-protocol";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { withManagedLedgerReader } from "../managed-ledger";
import { parameters } from "../rpc";
import {
  ProviderPolicy,
  isSwitchableProvider,
  providerPolicyAgents,
  type SwitchableProvider,
} from "./provider-policy";

const agent = z.enum(providerPolicyAgents);
const requestSchema: z.ZodType<ProviderPolicyRequest> = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("status") }),
  z.strictObject({ action: z.literal("disable-impact"), agent }),
  z.strictObject({
    action: z.literal("change"),
    agent,
    enabled: z.boolean(),
    expectedRevision: z.number().int().nonnegative(),
    confirmationToken: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
]);

export function providerPolicyRequest(value: unknown): ProviderPolicyRequest {
  return parameters(requestSchema, value);
}

type Entry = ProviderDisableImpact["objects"][number] & { binding: string };
type ProviderWork = {
  capture(database: DatabaseSync | undefined, agent: SwitchableProvider): Entry[];
  park(database: DatabaseSync, agent: SwitchableProvider): void;
  committed(agent: SwitchableProvider, enabled: boolean): void;
};
const priority = { lead: 0, running: 1, worker: 2 };

export class ProviderPolicyControl {
  readonly #secret = randomBytes(32);

  constructor(
    private readonly dataDir: string,
    private readonly policy: ProviderPolicy,
    private readonly work: ProviderWork,
  ) {}

  #summary(
    database: DatabaseSync | undefined,
    agent: SwitchableProvider,
    revision: number,
  ): ProviderDisableImpact {
    const entries = this.work
      .capture(database, agent)
      .sort(
        (a, b) =>
          priority[a.kind] - priority[b.kind] ||
          a.id.localeCompare(b.id) ||
          a.binding.localeCompare(b.binding),
      );
    // Stable across streamed output and title changes. Binds every object, including those
    // beyond the three displayed rows, and cannot be replayed after a runtime restart.
    const confirmationToken = createHmac("sha256", this.#secret)
      .update(
        JSON.stringify([
          agent,
          revision,
          entries.map(({ id, kind, binding }) => [kind, id, binding]),
        ]),
      )
      .digest("hex");
    return {
      agent,
      revision,
      objects: entries.slice(0, 3).map(({ id, title, kind }) => ({ id, title, kind })),
      total: entries.length,
      confirmationToken,
    };
  }

  request(request: ProviderPolicyRequest): ProviderPolicyReply {
    const providers = this.policy.rows();
    if (request.action === "status") return { status: "ok", providers };
    const row = providers.find(({ agent }) => agent === request.agent);
    if (!row?.canChange || !isSwitchableProvider(request.agent))
      return { status: "stale", providers };
    const agent = request.agent;
    if (request.action === "disable-impact") {
      if (!row.enabled) return { status: "ok", providers };
      const impact =
        withManagedLedgerReader(this.dataDir, (database) =>
          this.#summary(database, agent, row.revision),
        ) ?? this.#summary(undefined, agent, row.revision);
      return { status: "ok", providers, impact };
    }

    let impact: ProviderDisableImpact | undefined;
    let changed = false;
    const committed = this.policy.change(
      agent,
      request.enabled,
      (database) => {
        if (!request.enabled) this.work.park(database, agent);
        changed = true;
      },
      (database, current) => {
        if (request.expectedRevision !== current.revision) return false;
        if (request.enabled || !current.enabled) return true;
        const actual = this.#summary(database, agent, current.revision);
        if (actual.total === 0 || actual.confirmationToken === request.confirmationToken)
          return true;
        impact = actual;
        return false;
      },
    );
    if (changed) this.work.committed(agent, request.enabled);
    const latest = this.policy.rows();
    if (impact) return { status: "confirmation-required", providers: latest, impact };
    return { status: committed ? "ok" : "stale", providers: latest };
  }
}
