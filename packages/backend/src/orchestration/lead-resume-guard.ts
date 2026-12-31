import { createHmac, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { withManagedLedgerReader } from "../managed-ledger";
import type { Lead, LeadRegistry } from "../orchestration-registry";
import { readLeadResumeGate } from "./lead-report-submit-store";
import {
  type LeadScope,
  leadResumePolicy,
  leadScopePolicy,
  requireLeadWorkspaces,
} from "./lead-scope";

export type ProtectedLeadResumeAction = "lead-resume-if-paused" | "lead-reauthorize-if-paused";
export type LeadResumeAuthority = {
  deviceId: string;
  admission?: AbortSignal;
  paired?: {
    workspaces: readonly string[];
    epoch: string;
    expiresAt: number;
    dispatchUntil?: number;
    mayDelegateApprovals: boolean;
  };
};
export type ProtectedLeadResume = {
  action: ProtectedLeadResumeAction;
  expectedPauseId: string;
  expectedContext: string;
  authority: LeadResumeAuthority;
};

function pauseAction(lead: Lead): ProtectedLeadResumeAction | undefined {
  if (!lead.paused) return;
  if (lead.reason === "user-paused") return "lead-resume-if-paused";
  if (lead.reason === codes.authorizationChanged) return "lead-reauthorize-if-paused";
}

function requireCurrentAuthority(authority: LeadResumeAuthority, scope: LeadScope) {
  authority.admission?.throwIfAborted();
  if (!authority.paired) return;
  const now = Date.now();
  if (authority.paired.expiresAt <= now) throw new Error(codes.accessEnded);
  if (authority.paired.dispatchUntil !== undefined && authority.paired.dispatchUntil <= now)
    throw new Error(codes.staleState);
  if (scope.approvals?.length && !authority.paired.mayDelegateApprovals)
    throw new Error(codes.permissionDenied);
  requireLeadWorkspaces(scope, authority.paired.workspaces);
}

export class LeadResumeGuards {
  readonly #key = randomBytes(32);
  readonly #deviceGenerations = new Map<string, number>();

  invalidate(deviceId: string) {
    this.#deviceGenerations.set(deviceId, (this.#deviceGenerations.get(deviceId) ?? 0) + 1);
  }

  #prove(
    database: DatabaseSync,
    bootId: string,
    lead: Lead,
    workspaceId: string,
    scope: LeadScope,
    authority: LeadResumeAuthority,
    action = pauseAction(lead),
  ) {
    if (!database.isTransaction || !action) return;
    const gate = readLeadResumeGate(database, lead.sessionId);
    if (!gate?.pauseId) return;
    const context = createHmac("sha256", this.#key)
      .update(
        JSON.stringify([
          1,
          action,
          bootId,
          lead.sessionId,
          gate.registrationId,
          gate.generation,
          gate.pauseId,
          lead.deviceId,
          authority.deviceId,
          authority.paired?.epoch,
          authority.paired?.expiresAt,
          authority.paired?.mayDelegateApprovals,
          this.#deviceGenerations.get(authority.deviceId) ?? 0,
          workspaceId,
          leadScopePolicy(scope),
          leadResumePolicy(lead),
        ]),
      )
      .digest("hex");
    return { version: 1 as const, pauseId: gate.pauseId, context };
  }

  /** The displayed Lead, its scope and its gate come from the final short SQLite read snapshot. */
  observe(
    registry: LeadRegistry,
    sessionId: string,
    authority: LeadResumeAuthority,
    resolve: (lead: Lead) => { workspaceId: string; scope: LeadScope } | undefined,
  ) {
    return withManagedLedgerReader(
      registry.dataDir,
      (database) => {
        const owned = !database.isTransaction;
        if (owned) database.exec("BEGIN");
        try {
          const lead = registry.observeLead(sessionId, database);
          const current = lead && resolve(lead);
          if (!lead || !current) return { lead };
          try {
            requireCurrentAuthority(authority, current.scope);
          } catch {
            return { lead };
          }
          return {
            lead,
            guard: this.#prove(
              database,
              registry.bootId,
              lead,
              current.workspaceId,
              current.scope,
              authority,
            ),
          };
        } finally {
          if (owned) database.exec("ROLLBACK");
        }
      },
      "no-wait",
    );
  }

  require(
    database: DatabaseSync,
    bootId: string,
    lead: Lead,
    workspaceId: string | undefined,
    scope: LeadScope,
    request: ProtectedLeadResume,
  ) {
    requireCurrentAuthority(request.authority, scope);
    if (!workspaceId || pauseAction(lead) !== request.action) throw new Error(codes.staleState);
    const proof = this.#prove(database, bootId, lead, workspaceId, scope, request.authority);
    if (
      !proof ||
      proof.pauseId !== request.expectedPauseId ||
      proof.context !== request.expectedContext
    )
      throw new Error(codes.staleState);
  }
}
