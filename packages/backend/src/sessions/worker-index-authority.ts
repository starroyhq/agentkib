import type { DatabaseSync } from "node:sqlite";
import { EffectEpoch } from "../managed/effect-permission";
import { pathIdentity } from "../paths";
import {
  readSessionAffiliationIndex,
  type SessionAffiliationIndex,
} from "./session-affiliation-epoch";

type Identity = { sessionId: string; workspaceId: string };

type Watch = {
  identity: Identity;
  value: string | undefined;
  epoch: EffectEpoch;
};

const watches = new Map<string, Map<string, WeakRef<Watch>>>();

function affiliation(
  index: SessionAffiliationIndex | undefined,
  { sessionId, workspaceId }: Identity,
) {
  const session = index?.session(sessionId);
  const workspace = index?.workspace(workspaceId);
  return session && workspace && (session.kind === "absent" || session.workspaceId === workspaceId)
    ? JSON.stringify([index!.epoch, session, workspace])
    : undefined;
}

export function captureWorkerIndexAuthority(
  file: string,
  identity: Identity,
  read: (sample: (index: SessionAffiliationIndex) => string | undefined) => string | undefined,
  verifyInstallation = false,
): () => boolean {
  const sample = (index: SessionAffiliationIndex) => affiliation(index, identity);
  const value = read(sample);
  if (!value) return () => false;
  const path = pathIdentity(file);
  const key = JSON.stringify([identity.sessionId, identity.workspaceId]);
  let owners = watches.get(path);
  if (!owners) watches.set(path, (owners = new Map()));
  let watch = owners.get(key)?.deref();
  if (watch?.epoch.blocked) return () => false;
  if (watch && watch.value !== value) watch.epoch.invalidate();
  if (!watch || watch.value !== value) {
    watch = { identity, value, epoch: new EffectEpoch() };
    owners.set(key, new WeakRef(watch));
  }
  const current = watch.epoch.capture();
  // Confirm the original sample once the watch exists. A publication reentered
  // while obtaining the first sample must not install a current witness.
  if (verifyInstallation && read(sample) !== value) return () => false;
  return () => watch.value === value && current();
}

/** Compare the existing affiliation witnesses while their new values are still staged. */
export function beginWorkerIndexCommit(database: DatabaseSync) {
  if (!watches.size) return;
  const file = database.location();
  if (!file) return;
  const path = pathIdentity(file);
  const owners = watches.get(path);
  if (!owners) return;
  const index = readSessionAffiliationIndex(database);
  const changes: Array<{
    watch: Watch;
    next: string | undefined;
    finish: ReturnType<EffectEpoch["beginChange"]>;
  }> = [];
  for (const [key, reference] of owners) {
    const watch = reference.deref();
    if (!watch) {
      owners.delete(key);
      continue;
    }
    const next = affiliation(index, watch.identity);
    if (next !== watch.value) changes.push({ watch, next, finish: watch.epoch.beginChange() });
  }
  if (!owners.size) watches.delete(path);
  return (outcome: "committed" | "rolled-back" | "unknown") => {
    for (const { watch, next, finish } of changes) {
      if (outcome === "committed") watch.value = next;
      finish(outcome);
    }
  };
}
