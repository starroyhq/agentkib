import { createHmac, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { initializeManagedAffiliationEpochs, withManagedLedgerReader } from "../managed-ledger";
import type { Lead, LeadRegistry } from "../orchestration-registry";
import type { LeadAffiliationProof, LeadResumeAffiliations } from "./lead-resume-affiliation";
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

export function initializeLeadResumePersistence(
  registry: LeadRegistry,
  affiliationEnabled: boolean,
) {
  try {
    registry.syncMissingResumeGates();
  } catch {
    // An unverified persisted pause gets a guard only after a trusted registry write.
  }
  if (affiliationEnabled) {
    try {
      initializeManagedAffiliationEpochs(registry.dataDir);
    } catch {
      // An unverified affiliation store cannot sign protected resumes.
    }
  }
}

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
    registry: LeadRegistry,
    lead: Lead,
    affiliation: LeadAffiliationProof,
    scope: LeadScope,
    authority: LeadResumeAuthority,
    action = pauseAction(lead),
  ) {
    if (!database.isTransaction || !action || !registry.resumeMembershipVerified(lead, database))
      return;
    const gate = readLeadResumeGate(database, lead.sessionId);
    const policy = leadResumePolicy(lead);
    if (!gate?.pauseId || policy === undefined) return;
    const context = createHmac("sha256", this.#key)
      .update(
        JSON.stringify([
          1,
          action,
          registry.bootId,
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
          affiliation.workspaceId,
          affiliation.stamp,
          leadScopePolicy(scope),
          policy,
        ]),
      )
      .digest("hex");
    return { version: 1 as const, pauseId: gate.pauseId, context };
  }

  /** Bracket the ledger snapshot with two fresh observations of its directory dependencies. */
  observe(
    registry: LeadRegistry,
    sessionId: string,
    authority: LeadResumeAuthority,
    affiliations: LeadResumeAffiliations | undefined,
    resolve: (lead: Lead, workspaceId: string) => LeadScope | undefined,
  ) {
    return affiliations?.observe((before) =>
      withManagedLedgerReader(
        registry.dataDir,
        (database) => {
          if (database.isTransaction) return null;
          database.exec("BEGIN");
          try {
            const lead = registry.observeLead(sessionId, database);
            if (!lead) return { lead };
            const initial = affiliations.prove(before, database, lead);
            if (!initial) return { lead };
            const scope = resolve(lead, initial.workspaceId);
            if (!scope) return { lead };
            const current = affiliations.observe((after) =>
              affiliations.prove(after, database, lead),
            );
            if (current?.stamp !== initial.stamp) return { lead };
            try {
              requireCurrentAuthority(authority, scope);
            } catch {
              return { lead };
            }
            return {
              lead,
              scope,
              affiliation: current.stamp,
              guard: this.#prove(database, registry, lead, current, scope, authority),
            };
          } finally {
            database.exec("ROLLBACK");
          }
        },
        "no-wait",
      ),
    );
  }

  require(
    database: DatabaseSync,
    registry: LeadRegistry,
    lead: Lead,
    affiliation: LeadAffiliationProof | undefined,
    scope: LeadScope,
    request: ProtectedLeadResume,
  ) {
    requireCurrentAuthority(request.authority, scope);
    if (!affiliation || pauseAction(lead) !== request.action) throw new Error(codes.staleState);
    const proof = this.#prove(database, registry, lead, affiliation, scope, request.authority);
    if (
      !proof ||
      proof.pauseId !== request.expectedPauseId ||
      proof.context !== request.expectedContext
    )
      throw new Error(codes.staleState);
  }
}
