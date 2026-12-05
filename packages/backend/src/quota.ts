import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { LocalCostProvider } from "@agentkib/runtime-protocol";
import { createClaudeQuotaReader } from "./agents/claude/claude-quota-reader";
import { createCodexQuotaReader } from "./agents/codex/codex-quota-reader";
import type { Commands } from "./commands";
import { LocalCosts, costScope } from "./local-costs";
import type { NativeQuotaReader } from "./native-quota";
import {
  migrateQuotaSelectors,
  nativeQuotaIds,
  nativeQuotaProviders,
  projectNativeQuota,
  quotaRecords,
  type NativeQuotaProvider,
  type QuotaRecord,
} from "./quota-projection";
import type { BackendStore } from "./store";
import { utcNow } from "./workspaces";

const costBackend = process.platform === "win32" ? "win-codex-bar" : "codex-bar-cli";
const freshSeconds = 15 * 60;
const maxBackoffMs = 15 * 60_000;
const readFailed = "errors.quotaUnavailable";
const refreshFailed = "Native quota read failed";

export class QuotaOwner {
  #active = new Map<
    NativeQuotaProvider,
    { controller: AbortController; result: Promise<boolean> }
  >();
  #stopped = false;
  readonly #costs: LocalCosts;

  constructor(
    readonly store: BackendStore,
    readonly commands: Commands,
    readonly dataDir: string,
    readonly environment: NodeJS.ProcessEnv,
    readonly notify: (method: string, params: unknown) => void = () => {},
    readonly readers: Record<NativeQuotaProvider, NativeQuotaReader> = {
      claude: createClaudeQuotaReader(commands, environment),
      codex: createCodexQuotaReader(environment),
    },
  ) {
    this.#costs = new LocalCosts(
      store,
      commands,
      costBackend,
      async () => {
        const environment = { ...process.env, ...this.environment };
        for (const name of Object.keys(environment))
          if (name.toUpperCase() === "CODEXBAR_CONFIG") delete environment[name];
        const scope = await costScope(environment);
        return {
          ...scope,
          environment: {
            ...environment,
            AGENTKIB_COST_CACHE: path.join(this.dataDir, "quota", "local-costs", scope.scope_key),
          },
          executable: await this.#sidecar(),
        };
      },
      notify,
    );
    for (const id of nativeQuotaIds) {
      const status = this.store.quotaProviderStatus(id);
      if (status.state === "queued" || status.state === "running")
        this.store.saveQuotaProviderStatus(id, { ...status, state: "cancelled" });
    }
  }

  costSnapshot(provider: LocalCostProvider) {
    return this.#costs.snapshot(provider);
  }
  costStatus(provider: LocalCostProvider) {
    return this.#costs.status(provider);
  }
  refreshCost(provider: LocalCostProvider, force = false) {
    return this.#costs.refresh(provider, force);
  }
  observeCosts(provider: LocalCostProvider | null, autoRefresh: boolean) {
    return this.#costs.observe(provider, autoRefresh);
  }
  setCostAutoRefresh(enabled: boolean): void {
    this.#costs.setAutomatic(enabled);
  }

  stop(): void {
    this.#stopped = true;
    this.#costs.stop();
    for (const { controller } of this.#active.values()) controller.abort();
  }

  snapshot(): unknown {
    const cached = this.#saved();
    if (cached?.backend !== "native") return;
    return {
      ...cached,
      providers: nativeQuotaIds.flatMap((id) =>
        quotaRecords(cached.providers).filter((item) => item.id === id && item.source === "native"),
      ),
    };
  }

  async status(): Promise<unknown> {
    const providers = Object.fromEntries(
      nativeQuotaIds.map((id) => {
        const status = this.store.quotaProviderStatus(id);
        if (status.source !== "native") return [id, { state: "idle" }];
        const published = { ...status };
        delete published.selector_migration;
        return [id, published];
      }),
    );
    const active = Object.values(providers);
    const last = (field: "last_attempt_at" | "last_success_at") =>
      active
        .map((status) => (status as QuotaRecord)[field])
        .filter((value): value is string => typeof value === "string")
        .sort()
        .at(-1);
    return {
      backend: "native",
      platform_supported: true,
      sidecar_available: (await this.#sidecar()) !== null,
      config_source: "native",
      last_attempt_at: last("last_attempt_at"),
      last_success_at: last("last_success_at"),
      running: this.#active.size > 0,
      providers,
    };
  }

  async refresh(provider?: string): Promise<unknown> {
    if (this.#stopped) throw new Error("quota collector is stopped");
    if (provider !== undefined && !Object.hasOwn(nativeQuotaProviders, provider))
      throw new Error("invalid quota provider");
    const ids = provider === undefined ? nativeQuotaIds : [provider as NativeQuotaProvider];
    const at = utcNow();
    const results = await Promise.allSettled(ids.map((id) => this.#refreshProvider(id)));
    if (this.#stopped) throw new Error("quota collection cancelled");
    const failed = results.some(({ status }) => status === "rejected");
    if (provider !== undefined && failed) throw new Error(refreshFailed);
    const completed = results.filter((entry) => entry.status === "fulfilled" && entry.value).length;
    const state = completed > 0 ? "succeeded" : failed ? "failed" : "backoff";
    const nextAllowed =
      completed === 0
        ? ids
            .map((id) => this.store.quotaProviderStatus(id).next_allowed_at)
            .filter((time): time is string => typeof time === "string")
            .sort()[0]
        : undefined;
    const requestId = `${Date.parse(at)}-electron`;
    return {
      kind: "quota",
      disposition: state === "backoff" ? "backoff" : "queued",
      request_id: requestId,
      status: {
        kind: "quota",
        state,
        request_id: requestId,
        queued_at: at,
        started_at: at,
        finished_at: utcNow(),
        progress_current: completed,
        progress_total: ids.length,
        error: state === "failed" ? refreshFailed : null,
        next_allowed_at: nextAllowed ?? null,
      },
    };
  }

  #refreshProvider(id: NativeQuotaProvider): Promise<boolean> {
    const active = this.#active.get(id);
    if (active) return active.result;
    const saved = this.store.quotaProviderStatus(id);
    const previous = saved.source === "native" ? saved : {};
    const next = Date.parse(String(previous.next_allowed_at ?? ""));
    if (next > Date.now()) return Promise.resolve(false);
    const controller = new AbortController();
    this.store.saveQuotaProviderStatus(id, {
      ...previous,
      source: "native",
      state: "running",
      last_attempt_at: utcNow(),
    });
    const result = this.#collect(id, controller.signal, previous)
      .then(() => true)
      .finally(() => this.#active.delete(id));
    this.#active.set(id, { controller, result });
    return result;
  }

  async #collect(id: NativeQuotaProvider, signal: AbortSignal, previous: QuotaRecord) {
    let read;
    try {
      read = await this.readers[id](signal);
    } catch {
      read = { state: "unavailable", reason: "read-failed" } as const;
    }
    signal.throwIfAborted();
    const at = utcNow();
    const lastAttempt = this.store.quotaProviderStatus(id).last_attempt_at;
    if (read.state === "unavailable" && read.reason === "read-failed") {
      const failures = typeof previous.failures === "number" ? previous.failures + 1 : 1;
      const delay = Math.min(maxBackoffMs, 30_000 * 2 ** Math.min(failures - 1, 5));
      this.store.saveQuotaProviderStatus(id, {
        ...previous,
        source: "native",
        state: "failed",
        last_attempt_at: lastAttempt,
        failures,
        next_allowed_at: new Date(Date.now() + delay).toISOString(),
        error_key: readFailed,
      });
      this.notify("quota.updated", this.snapshot());
      throw new Error(refreshFailed);
    }

    const saved = this.#saved();
    const dataVersion = randomUUID();
    const sample = read.state === "ready" ? projectNativeQuota(id, read.sample) : undefined;
    const prior = quotaRecords(saved?.providers).find((item) => item.id === id);
    const migration = migrateQuotaSelectors(
      this.dataDir,
      id,
      prior,
      previous.selector_migration,
      sample,
    );
    const provider = sample ?? {
      id,
      name: nativeQuotaProviders[id],
      source: "native",
      enabled: true,
      native_state: read.state === "unavailable" ? read.reason : undefined,
      accounts: [],
      windows: [],
    };
    this.store.sql.transaction(() => {
      this.store.saveQuotaProvider(
        {
          schema_version: 1,
          backend: "native",
          backend_version: null,
          generated_at:
            read.state === "ready"
              ? new Date(read.sample.sampledAtMs).toISOString()
              : saved?.backend === "native"
                ? saved.generated_at
                : at,
          fetched_at: at,
          stale_after_seconds: freshSeconds,
        },
        {
          ...provider,
          fetched_at: at,
          refresh_state: "succeeded",
          data_version: dataVersion,
        },
      );
      this.store.saveQuotaProviderStatus(id, {
        source: "native",
        state: "succeeded",
        last_attempt_at: lastAttempt,
        last_success_at: at,
        data_version: dataVersion,
        ...(migration && { selector_migration: migration }),
      });
    });
    this.notify("quota.updated", this.snapshot());
  }

  #saved(): QuotaRecord | undefined {
    return this.store.quotaSnapshot() as QuotaRecord | undefined;
  }

  async #sidecar(): Promise<string | null> {
    for (const candidate of [
      this.environment.AGENTKIB_QUOTA_SIDECAR,
      path.join(
        path.dirname(process.execPath),
        process.platform === "win32" ? "agentkib-quota-sidecar.exe" : "agentkib-quota-sidecar",
      ),
    ]) {
      if (!candidate) continue;
      if ((await stat(candidate).catch(() => undefined))?.isFile()) return candidate;
    }
    return null;
  }
}
