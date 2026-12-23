import type { ProjectAgentLeadEligibility } from "@agentkib/runtime-protocol";
import { isObject } from "../orchestration-worker-state";

/** The deadline stays monotonic while provider and workspace reads are outstanding. */
export const workerAdmissionDeadline = Symbol("worker-admission-deadline");
type WorkerRow = { [workerAdmissionDeadline]?: number; admissionRetryAt?: number };

export function withWorkerAdmissionClock<T extends Record<string, unknown>>(overview: T): T {
  const hostNow = Date.now();
  const monotonic = performance.now();
  return {
    ...overview,
    hostNow,
    workers: Array.isArray(overview.workers)
      ? overview.workers.map((row) => {
          if (!isObject(row)) return row;
          const deadline = (row as WorkerRow)[workerAdmissionDeadline];
          if (deadline === undefined) return row;
          const { admissionRetryAt: _previous, ...worker } = row;
          return deadline > monotonic
            ? { ...worker, admissionRetryAt: Math.ceil(hostNow + (deadline - monotonic)) }
            : worker;
        })
      : overview.workers,
  };
}

export function projectAgentOverviewResponse(
  overview: Record<string, unknown> | null,
  eligibility: ProjectAgentLeadEligibility,
) {
  const { hostNow = Date.now(), ...lead } = overview ?? {};
  return {
    lead: overview ? lead : null,
    capable: eligibility.availability.available,
    eligibility,
    hostNow,
  };
}
