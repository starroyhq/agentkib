import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import {
  ClaudeManagedRunnerProcess,
  type ClaudeRunnerOptionsSnapshot,
} from "./claude-managed-runner";

const AUTO_PERMISSION_TTL_MS = 10 * 60_000;
const MAX_CATALOG_PROCESSES = 2;
const CATALOG_CLEANUP_RETRY_MS = 5_000;

type AutoPermissionObservation = {
  workspace: string;
  available: boolean;
  expiresAt: number;
  listeners?: Map<string, () => void>;
};

type QuarantinedCatalog = {
  runner: ClaudeManagedRunnerProcess;
  retryAt: number;
  retry?: Promise<boolean>;
};

/** Reuse bounded, initialize-only workers across reads for a workspace and launch selection. */
export class ClaudeStartupDiscovery {
  #newSessionCatalogs = new Map<string, { at: number; snapshot: ClaudeRunnerOptionsSnapshot }>();
  #autoPermissions = new Map<string, AutoPermissionObservation>();
  #catalogProbe?: {
    key: string;
    runner: ClaudeManagedRunnerProcess;
    result: Promise<ClaudeRunnerOptionsSnapshot>;
  };
  #quarantinedCatalogs = new Map<string, QuarantinedCatalog>();
  #shuttingDown = false;

  async shutdown(): Promise<void> {
    this.#shuttingDown = true;
    this.#autoPermissions.clear();
    const runners = Array.from(this.#quarantinedCatalogs.values(), ({ runner }) => runner);
    if (this.#catalogProbe) runners.push(this.#catalogProbe.runner);
    const results = await Promise.allSettled(runners.map((runner) => runner.shutdown()));
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length) throw new AggregateError(failures, "Claude catalog shutdown failed");
  }

  #retryCatalogCleanup(probe: QuarantinedCatalog): Promise<boolean> {
    if (probe.retry) return probe.retry;
    if (Date.now() < probe.retryAt) return Promise.resolve(false);
    const retry = probe.runner
      .shutdown()
      .catch(() => undefined)
      .then(() => {
        if (probe.runner.hasWorker) {
          probe.retryAt = Date.now() + CATALOG_CLEANUP_RETRY_MS;
          return false;
        }
        this.#quarantinedCatalogs.delete(probe.runner.sessionId);
        return true;
      })
      .finally(() => {
        delete probe.retry;
      });
    probe.retry = retry;
    return retry;
  }

  #newSessionCatalogKey(
    workspace: string,
    executable: string,
    cliVersion: string,
    home: string,
    autoModel?: string | null,
    resumeSession?: string,
  ) {
    return JSON.stringify([
      workspace,
      executable,
      cliVersion,
      home,
      autoModel === undefined ? ["catalog", resumeSession] : ["auto", autoModel],
    ]);
  }

  cached(
    workspace: string,
    executable: string,
    cliVersion: string,
    home: string,
    autoModel?: string | null,
    resumeSession?: string,
  ) {
    const key = this.#newSessionCatalogKey(
      workspace,
      executable,
      cliVersion,
      home,
      autoModel,
      resumeSession,
    );
    const cached = this.#newSessionCatalogs.get(key);
    if (!cached || Date.now() - cached.at >= 30_000) return;
    this.#newSessionCatalogs.delete(key);
    this.#newSessionCatalogs.set(key, cached);
    return cached.snapshot;
  }

  invalidateAutoPermission(workspace: string): void {
    for (const [key, observation] of this.#autoPermissions)
      if (observation.workspace === workspace) this.#autoPermissions.delete(key);
  }

  observeAutoPermission(
    workspace: string,
    executable: string,
    cliVersion: string,
    home: string,
    environment: NodeJS.ProcessEnv,
    model: string | null,
    sessionId: string,
    changed: () => void,
  ): boolean {
    if (this.#shuttingDown) return false;
    const key = this.#newSessionCatalogKey(workspace, executable, cliVersion, home, model);
    const current = this.#autoPermissions.get(key);
    if (current?.listeners) {
      current.listeners.set(sessionId, changed);
      return current.available;
    }
    const now = Date.now();
    if (current && now < current.expiresAt) return current.available;
    // Keep the last observation visible while a background probe refreshes it.
    const listeners = new Map([[sessionId, changed]]);
    const observation = {
      workspace,
      available: current?.available ?? false,
      expiresAt: 0,
      listeners,
    };
    for (const [staleKey, entry] of this.#autoPermissions)
      if (!entry.listeners && now - entry.expiresAt >= AUTO_PERMISSION_TTL_MS)
        this.#autoPermissions.delete(staleKey);
    this.#autoPermissions.set(key, observation);
    void setImmediate()
      .then(async () => {
        if (this.#autoPermissions.get(key) !== observation) return false;
        const proof = await this.read(
          workspace,
          executable,
          cliVersion,
          home,
          environment,
          true,
          model,
        );
        return proof?.autoPermissionAvailable === true;
      })
      .catch(() => false)
      .then((available) => {
        if (this.#autoPermissions.get(key) !== observation) return;
        this.#autoPermissions.set(key, {
          workspace,
          available,
          expiresAt: Date.now() + AUTO_PERMISSION_TTL_MS,
        });
        if (available !== observation.available) for (const notify of listeners.values()) notify();
      })
      .catch(() => undefined);
    return observation.available;
  }

  async read(
    workspace: string,
    executable: string,
    cliVersion: string,
    home: string,
    environment: NodeJS.ProcessEnv,
    revalidate: boolean,
    autoModel?: string | null,
    resumeSession?: string,
  ) {
    const key = this.#newSessionCatalogKey(
      workspace,
      executable,
      cliVersion,
      home,
      autoModel,
      resumeSession,
    );
    // Overlapping requests share the initialize, including during rapid workspace changes.
    while (!this.#shuttingDown) {
      const cached =
        !revalidate && autoModel === undefined
          ? this.cached(workspace, executable, cliVersion, home, undefined, resumeSession)
          : undefined;
      if (cached) return cached;
      const probe = this.#catalogProbe;
      if (probe) {
        if (probe.key === key && (!revalidate || autoModel === undefined)) return probe.result;
        await probe.result.catch(() => undefined);
        continue;
      }
      const quarantined = [...this.#quarantinedCatalogs.values()];
      const reusedSession = resumeSession
        ? this.#quarantinedCatalogs.get(resumeSession)
        : undefined;
      // Keep unconfirmed runners owned. One such runner must leave room for an unrelated probe.
      if (reusedSession || quarantined.length >= MAX_CATALOG_PROCESSES) {
        const recovered = await Promise.all(
          (reusedSession ? [reusedSession] : quarantined).map((entry) =>
            this.#retryCatalogCleanup(entry),
          ),
        );
        if (!recovered.some(Boolean)) return;
        continue;
      }
      if (quarantined[0]) void this.#retryCatalogCleanup(quarantined[0]);
      const runner = new ClaudeManagedRunnerProcess(
        workspace,
        resumeSession ?? randomUUID(),
        resumeSession === undefined,
        0,
        environment,
        () => undefined,
        false,
        undefined,
        {
          catalogOnly: autoModel === undefined ? true : "auto-permission",
          ...(autoModel === undefined
            ? {}
            : { permissionMode: "auto", model: autoModel ?? undefined }),
          controlTimeoutMs: 4_000,
          cliVersion,
        },
      );
      const result = runner
        .prepare(executable)
        .then(async (snapshot) =>
          autoModel === undefined
            ? snapshot
            : {
                ...snapshot,
                autoPermissionAvailable: await runner.confirmsAutoPermission().catch(() => false),
              },
        )
        .then((snapshot) => {
          // A confirmed catalog can validate drafts before process cleanup finishes.
          // The runner retains its native session lease until cleanup is confirmed.
          if (autoModel === undefined && snapshot.settingsAcknowledged) {
            this.#newSessionCatalogs.delete(key);
            this.#newSessionCatalogs.set(key, { at: Date.now(), snapshot });
            for (const oldest of this.#newSessionCatalogs.keys()) {
              if (this.#newSessionCatalogs.size <= 32) break;
              this.#newSessionCatalogs.delete(oldest);
            }
          }
          return snapshot;
        })
        .finally(() => runner.shutdown())
        .finally(() => {
          if (runner.hasWorker)
            this.#quarantinedCatalogs.set(runner.sessionId, { runner, retryAt: 0 });
          if (this.#catalogProbe?.runner === runner) this.#catalogProbe = undefined;
        });
      this.#catalogProbe = { key, runner, result };
      return result;
    }
  }
}
