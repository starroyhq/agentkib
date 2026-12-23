import type { ProjectAgentLeadEligibility } from "@agentkib/runtime-protocol";
import { isObject } from "../orchestration-worker-state";

/** The deadline stays monotonic while provider and workspace reads are outstanding. */
export const workerAdmissionDeadline = Symbol("worker-admission-deadline");
export type WorkerAdmissionDeadline = number | (() => number | undefined);
type WorkerRow = { [workerAdmissionDeadline]?: WorkerAdmissionDeadline; admissionRetryAt?: number };

export function withWorkerAdmissionClock<T extends Record<string, unknown>>(overview: T): T {
  const hostNow = Date.now();
  const monotonic = performance.now();
  return {
    ...overview,
    hostNow,
    workers: Array.isArray(overview.workers)
      ? overview.workers.map((row) => {
          if (!isObject(row)) return row;
          const retry = (row as WorkerRow)[workerAdmissionDeadline];
          if (retry === undefined) return row;
          const deadline = typeof retry === "function" ? retry() : retry;
          const { admissionRetryAt: _previous, ...worker } = row;
          return deadline !== undefined && deadline > monotonic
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
