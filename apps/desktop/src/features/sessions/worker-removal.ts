import { useSyncExternalStore } from "react";
import { desktopApi } from "@/core/desktop";
import type { ConversationSessionSummary } from "@/core/types";

type RemovalPhase = "confirming" | "removing";
type LeadRemovalSnapshot = {
  revision: number;
  active: ReadonlyMap<string, RemovalPhase>;
  invalidatedAt: ReadonlyMap<string, number>;
  status?: { revision: number; members: ReadonlySet<string> };
  statusFailed?: boolean;
};

const emptyLead: LeadRemovalSnapshot = { revision: 0, active: new Map(), invalidatedAt: new Map() };

export function workerRemovalBlocked(
  lead: LeadRemovalSnapshot,
  workerId: string,
  candidateRevision: number,
): boolean {
  return lead.active.has(workerId) || (lead.invalidatedAt.get(workerId) ?? 0) > candidateRevision;
}

export function workerRemovalAliases(sessions: readonly ConversationSessionSummary[]) {
  const local = sessions.filter((session) => !session.remote);
  const canonical = new Set(local.map((row) => row.id));
  const owners = new Map<string, string | null>();
  for (const row of local) {
    for (const id of row.indexedSessionIds ?? []) {
      if (canonical.has(id)) continue;
      const owner = owners.get(id);
      owners.set(id, owner === undefined || owner === row.id ? row.id : null);
    }
  }
  return owners;
}

type AliasOwners = ReturnType<typeof workerRemovalAliases>;

export function workerRemovalIds(row: ConversationSessionSummary, aliases: AliasOwners) {
  return [
    row.id,
    ...new Set((row.indexedSessionIds ?? []).filter((id) => aliases.get(id) === row.id)),
  ];
}

/** The catalog supplies aliases. The host's assignment supplies the request target. */
export function assignedRemovalLead(
  lead: ConversationSessionSummary,
  sessions: readonly ConversationSessionSummary[],
  aliases: AliasOwners,
): string | undefined {
  const ids = workerRemovalIds(lead, aliases);
  const owners = new Set<string>();
  for (const row of sessions) {
    if (
      !row.remote &&
      row.orchestration?.role === "worker" &&
      ids.includes(row.orchestration.leadId)
    )
      owners.add(row.orchestration.leadId);
  }
  return owners.size > 1 ? undefined : (owners.values().next().value ?? lead.id);
}

export function drawerRemovalTarget(
  snapshot: LeadRemovalSnapshot,
  leadId: string,
  row: ConversationSessionSummary,
  aliases: AliasOwners,
) {
  if (row.remote || row.orchestration?.role !== "worker" || row.orchestration.leadId !== leadId)
    return;
  if (snapshot.status) {
    if (snapshot.statusFailed) return;
    const { revision, members } = snapshot.status;
    const assigned = workerRemovalIds(row, aliases).filter((id) => members.has(id));
    const [workerId] = assigned;
    if (workerId !== undefined && assigned.length === 1) return { workerId, revision };
    return;
  }
  // An unaliased role projected by the host supplies the initial target. It cannot
  // rearm any row after a removal attempt, including a row with a different ID.
  if (snapshot.revision === 0 && !row.indexedSessionIds?.length)
    return { workerId: row.id, revision: 0 };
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
    observeStatus(leadId: string, revision: number, members?: string[]) {
      const lead = getLead(leadId);
      if (revision !== lead.revision) return;
      publish(leadId, {
        ...lead,
        status: members ? { revision, members: new Set(members) } : lead.status,
        statusFailed: !members,
      });
    },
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
      candidateRevision: number;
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
