import { createHash } from "node:crypto";
import path from "node:path";
import type { SkillSyncPolicy, SkillSynchronizationState } from "@agentkib/runtime-protocol";
import type { SkillManager, SkillSyncLocation } from "./skill-manager";
import type { SkillSyncLibraryHooks } from "./skill-sync";
import type { SkillStateStore } from "./skill-state";
import { skillFileStamp, skillTreeFingerprint } from "./skill-sync-fingerprint";
import { safeSkillDirectoryName } from "./skill-sync-journal";
import { currentTask } from "./task-executor";

export type FollowSchedule = {
  blocked_targets?: Record<string, string>;
  target_retry?: Record<string, { fingerprint: string; next_at: string; failures: number }>;
};
type Deployment = Awaited<ReturnType<SkillManager["scheduledSyncDeployments"]>>[number];

export function skillSynchronizationState(
  base: string | null,
  library: string | null,
  target: string | null,
): SkillSynchronizationState {
  if (!library || !target) return "missing";
  if (!base) return "unverified";
  if (library === target) return library === base ? "current" : "converged";
  if (target === base) return "outgoing";
  if (library === base) return "incoming";
  return "conflict";
}

/** Filesystem observations can only exclude work. Prospective writes get fresh verified reads. */
export class SkillFollowObserver {
  #cache = new Map<
    string,
    { metadata: string; state: SkillSynchronizationState; fingerprint: string }
  >();

  constructor(
    readonly root: string,
    readonly store: SkillStateStore,
    readonly manager: SkillManager,
    readonly hooks: SkillSyncLibraryHooks,
  ) {}

  scan(policy: SkillSyncPolicy, stored: FollowSchedule) {
    const ids = new Set(
      Object.keys(policy.deployments).filter((id) => policy.deployments[id]?.mode === "follow"),
    );
    for (const id of this.#cache.keys()) if (!ids.has(id)) this.#cache.delete(id);
    const stamps = new Map<string, Promise<string | null>>();
    const stamp = (file: string, boundary: string) => {
      if (!stamps.has(file)) stamps.set(file, skillTreeFingerprint(file, boundary));
      return stamps.get(file)!;
    };
    const lock = ids.size ? skillFileStamp(path.join(this.root, "skills.lock.json")) : null;
    return {
      deployments: ids.size ? this.manager.scheduledSyncDeployments(ids) : [],
      observe: async (row: Deployment) => {
        const grant = policy.deployments[row.id]!;
        const base = row.base_snapshot_hash ?? row.package_hash;
        const lockStamp = await lock;
        const parts =
          lockStamp &&
          row.library_root &&
          /^[a-f0-9]{64}$/.test(base) &&
          safeSkillDirectoryName(row.library_id)
            ? await Promise.all([
                stamp(row.target, row.scope_root),
                stamp(path.join(this.root, "skills", row.library_id), this.root),
                stamp(this.store.snapshotPath(base), this.root),
              ])
            : [];
        const metadata =
          parts.length && parts.every((entry) => entry !== null)
            ? JSON.stringify([policy.revision, grant, row, lockStamp, parts])
            : null;
        const cached = this.#cache.get(row.id);
        const deferred = (fingerprint: string) => {
          const retry = stored.target_retry?.[row.id];
          return (
            stored.blocked_targets?.[row.id] === fingerprint ||
            (retry?.fingerprint === fingerprint && Date.parse(retry.next_at) > Date.now())
          );
        };
        if (
          metadata &&
          cached?.metadata === metadata &&
          (cached.state === "current" || deferred(cached.fingerprint))
        )
          return null;
        this.#cache.delete(row.id);
        let location: SkillSyncLocation | null = null;
        try {
          location = await this.manager.syncLocation({ deployment_id: row.id });
        } catch {
          currentTask()?.checkpoint();
        }
        const receipt = location?.receipt ?? row;
        const library =
          receipt.library_root && safeSkillDirectoryName(receipt.library_id)
            ? await this.hooks.get(receipt.library_id)
            : null;
        const baseline = location ? await this.manager.syncBaseline(location) : null;
        const state = !receipt.library_root
          ? "unverified"
          : !location
            ? "blocked"
            : !baseline
              ? "unverified"
              : receipt.status === "recovery-required" ||
                  !library?.valid ||
                  library.observed_hash !== library.hash
                ? "blocked"
                : skillSynchronizationState(
                    receipt.package_hash,
                    library.observed_hash,
                    location.target_hash,
                  );
        const fingerprint = createHash("sha256")
          .update(
            JSON.stringify([
              state,
              library?.observed_hash ?? null,
              location?.target_hash ?? null,
              receipt.package_hash,
              grant,
              policy.revision,
            ]),
          )
          .digest("hex");
        const authorized =
          grant.owner_key === location?.owner_key &&
          grant.target_key === location.target_key &&
          (receipt.scope !== "personal" || grant.approve_home);
        if (metadata && authorized && baseline && library?.valid)
          this.#cache.set(row.id, { metadata, state, fingerprint });
        return { state, fingerprint, authorized };
      },
    };
  }
}
