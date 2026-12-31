import { createHmac, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { initializeManagedAffiliationEpochs, withManagedLedgerReader } from "../managed-ledger";
import type { Lead, LeadRegistry } from "../orchestration-registry";
import type { LeadAffiliationProof, LeadResumeAffiliations } from "./lead-resume-affiliation";
import { sampleLeadResumeClock, type LeadResumeClockSample } from "./lead-resume-clock";
import { readLeadResumeGate } from "./lead-report-submit-store";
import {
  effectiveLeadScope,
  type LeadScope,
  leadResumeMembership,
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
    received?: LeadResumeClockSample;
    mayDelegateApprovals: boolean;
  };
};
export type ProtectedLeadResume = {
  action: ProtectedLeadResumeAction;
  expectedPauseId: string;
  expectedContext: string;
  authority: LeadResumeAuthority;
};

export type ProtectedReportWrite = {
  database: DatabaseSync;
  authorize(lead: Lead): { scope: LeadScope; beforeCommit(database: DatabaseSync): void };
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

function requireAuthorityTime(
  paired: LeadResumeAuthority["paired"],
  clock: LeadResumeClockSample,
  before?: LeadResumeClockSample,
) {
  if (!paired) return;
  const { received } = paired;
  const reached = (deadline: number) =>
    clock.wall >= deadline ||
    (received && clock.monotonic - received.monotonic >= deadline - received.wall);
  if (reached(paired.expiresAt)) throw new Error(codes.accessEnded);
  if (paired.dispatchUntil !== undefined && reached(paired.dispatchUntil))
    throw new Error(codes.staleState);
  const movedBack = (other: LeadResumeClockSample) =>
    clock.wall < other.wall || clock.monotonic < other.monotonic;
  if ((received && movedBack(received)) || (before && movedBack(before)))
    throw new Error(codes.staleState);
}

function requireCurrentAuthority(authority: LeadResumeAuthority, scope: LeadScope) {
  authority.admission?.throwIfAborted();
  if (!authority.paired) return;
  const clock = sampleLeadResumeClock();
  requireAuthorityTime(authority.paired, clock);
  if (scope.approvals?.length && !authority.paired.mayDelegateApprovals)
    throw new Error(codes.permissionDenied);
  requireLeadWorkspaces(scope, authority.paired.workspaces);
  return clock;
}

/** Future-format assignments may be preserved on disk but absent from the displayed Lead. */
function resumeMembershipVerified(lead: Lead, database: DatabaseSync): boolean {
  const row = database
    .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
    .get(lead.sessionId);
  if (typeof row?.record !== "string") return false;
  const { lanes } = JSON.parse(row.record) as { lanes?: unknown };
  if (!Array.isArray(lanes)) return false;
  const membership = leadResumeMembership(lanes);
  return membership !== undefined && membership === leadResumeMembership(lead.lanes);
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
    if (!database.isTransaction || !action || !resumeMembershipVerified(lead, database)) return;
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
    const { authority } = request;
    const before = requireCurrentAuthority(authority, scope);
    if (!affiliation || pauseAction(lead) !== request.action) throw new Error(codes.staleState);
    const generation = this.#deviceGenerations.get(authority.deviceId);
    const proof = this.#prove(database, registry, lead, affiliation, scope, authority);
    if (
      !proof ||
      proof.pauseId !== request.expectedPauseId ||
      proof.context !== request.expectedContext
    )
      throw new Error(codes.staleState);

    const { admission, deviceId } = authority;
    const paired = authority.paired && { ...authority.paired };
    let consumed = false;
    return (committing: DatabaseSync) => {
      if (consumed || committing !== database || !database.isTransaction)
        throw new Error(codes.staleState);
      consumed = true;
      // Physical identity inspection must precede the final in-memory checks and clock sample.
      const current = affiliation.validateSources();
      admission?.throwIfAborted();
      if (generation !== this.#deviceGenerations.get(deviceId))
        throw new Error(codes.accessChanged);
      const clock = sampleLeadResumeClock();
      requireAuthorityTime(paired, clock, before);
      if (!current || !affiliation.sourcesLiveAt(clock.wall)) throw new Error(codes.staleState);
    };
  }

  commit<T>(
    registry: LeadRegistry,
    affiliations: LeadResumeAffiliations | undefined,
    request: ProtectedLeadResume,
    workspaceCurrent: (lead: Lead, workspace: string) => boolean,
    write: (protectedWrite: ProtectedReportWrite) => T,
  ): T {
    if (!affiliations) throw new Error(codes.staleState);
    return affiliations.commit(registry, (index, database) =>
      write({
        database,
        authorize: (lead) => {
          const affiliation = affiliations.prove(index, database, lead);
          const scope = effectiveLeadScope(lead, affiliation?.workspaceId, []);
          const current = affiliation && workspaceCurrent(lead, affiliation.workspaceId);
          const beforeCommit = this.require(
            database,
            registry,
            lead,
            current ? affiliation : undefined,
            scope,
            request,
          );
          return { scope, beforeCommit };
        },
      }),
    );
  }
}
