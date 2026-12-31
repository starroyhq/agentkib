import {
  REMOTE_ERROR_CODES,
  type LiveSessionAgent,
  type ProviderPolicyRow,
} from "@agentkib/runtime-protocol";
import { EffectEpoch } from "../managed/effect-permission";
import { stageEffectEpochChanges } from "../managed/managed-write-epoch";
import type { DatabaseSync } from "node:sqlite";
import { PROJECT_AGENT_HOST_PLATFORM } from "../project-agent-platform";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
  withManagedLedgerReader,
} from "../managed-ledger";

export const providerPolicyAgents = [
  "codex",
  "claude-code",
  "deepseek-harness",
  "devin",
  "antigravity",
] as const satisfies readonly LiveSessionAgent[];
export const switchableProviders = ["antigravity", "devin"] as const satisfies LiveSessionAgent[];
export type SwitchableProvider = (typeof switchableProviders)[number];

type ProviderSetting = { enabled: boolean; revision: number };
type InactiveProviders = Partial<Record<LiveSessionAgent, string>>;
const ENVIRONMENT_KEY = "AGENTKIB_DISABLED_SESSION_PROVIDERS";
const unavailable = REMOTE_ERROR_CODES.sessionUnavailable;

export function isSwitchableProvider(value: unknown): value is SwitchableProvider {
  return switchableProviders.some((provider) => provider === value);
}

function readSettings(database: DatabaseSync) {
  const present = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get("provider_policy_v1");
  const settings = new Map<SwitchableProvider, ProviderSetting>();
  if (!present) return settings;
  for (const row of database
    .prepare("SELECT provider_id, enabled, revision FROM provider_policy_v1")
    .all()) {
    if (!isSwitchableProvider(row.provider_id)) continue;
    if (
      (row.enabled !== 0 && row.enabled !== 1) ||
      typeof row.revision !== "number" ||
      !Number.isSafeInteger(row.revision) ||
      row.revision < 1
    )
      throw new Error("invalid-provider-policy");
    settings.set(row.provider_id, { enabled: row.enabled === 1, revision: row.revision });
  }
  return settings;
}

/** Runtime policy snapshot. Only the owner that also manages work suspension may change it. */
export class ProviderPolicy {
  readonly #epochs = new Map<SwitchableProvider, EffectEpoch>();
  readonly #forced: ReadonlySet<string>;
  #settings: ReadonlyMap<SwitchableProvider, ProviderSetting> | null = null;
  #retryReadAt = 0;

  constructor(
    readonly dataDir: string,
    environment: NodeJS.ProcessEnv,
    readonly projectAgentPlatform = PROJECT_AGENT_HOST_PLATFORM,
  ) {
    this.#forced = new Set(environment[ENVIRONMENT_KEY]?.split(",").map((id) => id.trim()));
    this.#refresh();
  }

  #refresh(): void {
    try {
      this.#settings = withManagedLedgerReader(this.dataDir, readSettings) ?? new Map();
    } catch {
      this.#settings = null;
      this.#retryReadAt = Date.now() + 5_000;
    }
  }

  isEnabled(agent: unknown): boolean {
    if (!isSwitchableProvider(agent)) return true;
    return this.launchRevision(agent) !== undefined;
  }

  captureEffect(agent: unknown): () => boolean {
    if (!isSwitchableProvider(agent)) return () => true;
    if (!this.isEnabled(agent)) return () => false;
    let epoch = this.#epochs.get(agent);
    if (!epoch) this.#epochs.set(agent, (epoch = new EffectEpoch()));
    return epoch.capture();
  }

  launchRevision(agent: SwitchableProvider): number | undefined {
    if (this.#settings === null && Date.now() >= this.#retryReadAt) this.#refresh();
    const entry = this.#settings?.get(agent);
    if (this.#settings === null || this.#forced.has(agent) || entry?.enabled === false)
      return undefined;
    return entry?.revision ?? 0;
  }

  parkForced(park: (database: DatabaseSync, agent: SwitchableProvider) => void): void {
    const forced = switchableProviders.filter((agent) => this.#forced.has(agent));
    if (!forced.length) return;
    try {
      const database = openManagedLedger(this.dataDir);
      if (!database) return;
      try {
        beginManagedLedgerWrite(database);
        for (const agent of forced) park(database, agent);
        database.exec("COMMIT");
      } finally {
        database.close();
      }
    } catch {
      // The environment gate still rejects launches if parking cannot be persisted.
      console.warn("Could not persist emergency Provider suspension");
    }
  }

  rows(): ProviderPolicyRow[] {
    if (this.#settings === null) this.#refresh();
    if (this.#settings === null) throw new Error(unavailable);
    return providerPolicyAgents.map((agent) => {
      const selectable = isSwitchableProvider(agent);
      const saved = selectable ? this.#settings?.get(agent) : undefined;
      const forcedOff = selectable && this.#forced.has(agent);
      const savedEnabled = saved?.enabled ?? true;
      return {
        agent,
        enabled: savedEnabled && !forcedOff,
        savedEnabled,
        forcedOff,
        canChange: selectable && !forcedOff,
        revision: saved?.revision ?? 0,
      };
    });
  }

  disabledSessionProviders(): InactiveProviders {
    return Object.fromEntries(
      switchableProviders.filter((id) => !this.isEnabled(id)).map((id) => [id, unavailable]),
    );
  }

  /**
   * The lifecycle callback runs inside the same transaction as a policy change. It must park
   * affected work without emitting events or consulting native state. The owner publishes
   * invalidation only after this returns.
   */
  change(
    agent: LiveSessionAgent,
    enabled: boolean,
    park: (database: DatabaseSync, revision: number) => void,
    canChange?: (database: DatabaseSync, previous: Readonly<ProviderSetting>) => boolean,
  ): boolean {
    if (!isSwitchableProvider(agent) || this.#forced.has(agent)) throw new Error(unavailable);
    const database = openManagedLedger(this.dataDir, true)!;
    try {
      beginManagedLedgerWrite(database);
      const settings = readSettings(database);
      const previous = settings.get(agent) ?? { enabled: true, revision: 0 };
      if (canChange && !canChange(database, previous)) {
        database.exec("ROLLBACK");
        this.#settings = settings;
        return false;
      }
      if (previous.enabled === enabled) {
        database.exec("COMMIT");
        this.#settings = settings;
        return true;
      }
      const revision = previous.revision + 1;
      if (!Number.isSafeInteger(revision)) throw new Error("invalid-provider-policy");
      database.exec(`CREATE TABLE IF NOT EXISTS provider_policy_v1 (
        provider_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, revision INTEGER NOT NULL
      )`);
      database
        .prepare(
          `INSERT INTO provider_policy_v1 (provider_id, enabled, revision) VALUES (?, ?, ?)
        ON CONFLICT(provider_id) DO UPDATE SET enabled=excluded.enabled, revision=excluded.revision`,
        )
        .run(agent, enabled ? 1 : 0, revision);
      park(database, revision);
      const epoch = this.#epochs.get(agent);
      if (epoch) stageEffectEpochChanges(database, [epoch]);
      database.exec("COMMIT");
      settings.set(agent, { enabled, revision });
      this.#settings = settings;
      return true;
    } finally {
      try {
        if (database.isTransaction) database.exec("ROLLBACK");
      } finally {
        database.close();
      }
    }
  }
}
