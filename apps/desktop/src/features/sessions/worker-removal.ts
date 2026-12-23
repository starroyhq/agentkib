import { useSyncExternalStore } from "react";
import { desktopApi } from "@/core/desktop";

type RemovalPhase = "confirming" | "removing";
type LeadRemovalSnapshot = {
  revision: number;
  active: ReadonlyMap<string, RemovalPhase>;
  invalidatedAt: ReadonlyMap<string, number>;
};

const emptyLead: LeadRemovalSnapshot = { revision: 0, active: new Map(), invalidatedAt: new Map() };

export function workerRemovalBlocked(
  lead: LeadRemovalSnapshot,
  workerId: string,
  candidateRevision = lead.revision,
): boolean {
  return lead.active.has(workerId) || (lead.invalidatedAt.get(workerId) ?? 0) > candidateRevision;
}

function createWorkerRemovalStore() {
  let snapshot = new Map<string, LeadRemovalSnapshot>();
  const listeners = new Set<() => void>();
  const getLead = (leadId: string) => snapshot.get(leadId) ?? emptyLead;
  const publish = (leadId: string, lead: LeadRemovalSnapshot) => {
    snapshot = new Map(snapshot).set(leadId, lead);
    for (const listener of listeners) listener();
  };

  function setPhase(leadId: string, workerId: string, phase?: RemovalPhase) {
    const lead = getLead(leadId);
    const active = new Map(lead.active);
    if (phase) active.set(workerId, phase);
    else active.delete(workerId);
    publish(leadId, { ...lead, active });
  }

  return {
    getLead,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async run({
      leadId,
      workerId,
      confirm,
      submit,
      canSubmit,
      candidateRevision,
    }: {
      leadId: string;
      workerId: string;
      confirm: () => Promise<boolean>;
      submit: (invalidateCandidates: () => void) => Promise<void>;
      canSubmit: () => boolean;
      candidateRevision?: number;
    }) {
      if (workerRemovalBlocked(getLead(leadId), workerId, candidateRevision)) return;
      setPhase(leadId, workerId, "confirming");
      let submitted = false;
      let invalidated = false;
      const invalidateCandidates = () => {
        if (invalidated) return;
        invalidated = true;
        // A failed receipt can follow a completed removal. Require a later candidate read.
        const lead = getLead(leadId);
        const revision = lead.revision + 1;
        publish(leadId, {
          ...lead,
          revision,
          invalidatedAt: new Map(lead.invalidatedAt).set(workerId, revision),
        });
      };
      try {
        if (!(await confirm()) || !canSubmit()) return;
        setPhase(leadId, workerId, "removing");
        submitted = true;
        await submit(invalidateCandidates);
      } finally {
        if (submitted) invalidateCandidates();
        setPhase(leadId, workerId);
      }
    },
  };
}

const stores = new WeakMap<
  ReturnType<typeof desktopApi>,
  ReturnType<typeof createWorkerRemovalStore>
>();
const emptyStore = createWorkerRemovalStore();

export function getDesktopWorkerRemoval() {
  let bridge: ReturnType<typeof desktopApi>;
  try {
    bridge = desktopApi();
  } catch {
    return emptyStore;
  }
  const existing = stores.get(bridge);
  if (existing) return existing;
  const store = createWorkerRemovalStore();
  stores.set(bridge, store);
  return store;
}

export function useWorkerRemoval() {
  const store = getDesktopWorkerRemoval();
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return { store, lead: (leadId: string) => snapshot.get(leadId) ?? emptyLead };
}
