/** Only normalized aggregates cross the runtime boundary; never include log/project paths. */
export type LocalCostProvider = "codex" | "claude";
export type LocalCostRefreshState =
  | "idle"
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface LocalCostModel {
  model: string;
  cost_usd: number | null;
  tokens: number | null;
  partial: boolean;
}

export interface LocalCostDay {
  date: string;
  cost_usd: number | null;
  tokens: number | null;
  partial: boolean;
  models: LocalCostModel[];
}

export interface LocalCostTotal {
  cost_usd: number | null;
  tokens: number | null;
  partial: boolean;
}

export interface LocalCostSnapshot {
  schema_version: 1;
  provider: LocalCostProvider;
  scope_key: string;
  data_version: string;
  source: "native-local";
  currency: "USD";
  timezone: string;
  period_days: 30;
  range_start: string;
  range_end: string;
  /** Collector measurement time, independent of the quota snapshot. */
  updated_at: string;
  fetched_at: string;
  today: LocalCostDay;
  last_30_days: LocalCostTotal;
  daily: LocalCostDay[];
  models: LocalCostModel[];
  history_complete: boolean;
  unpriced_models: string[];
}

export interface LocalCostStatus {
  provider: LocalCostProvider;
  scope_key: string;
  state: LocalCostRefreshState;
  data_version?: string;
  last_attempt_at?: string;
  last_success_at?: string;
  error_key?: string;
  error_detail?: string;
}

export interface LocalCostUpdate {
  provider: LocalCostProvider;
  snapshot?: LocalCostSnapshot;
  status: LocalCostStatus;
}

/** Local desktop IPC projection for native subscription quota. */
export type QuotaBackend = "native" | "codex-bar-cli" | "win-codex-bar";
export type QuotaFreshness = "fresh" | "stale" | "unavailable";
export interface QuotaIdentity {
  account_email?: string;
  plan?: string;
}
export interface QuotaWindow {
  kind: string;
  label: string;
  used_percent: number | null;
  remaining_percent: number | null;
  usage_known?: boolean;
  scope?: string;
  duration_minutes?: number;
  reset_at?: string;
}
export interface QuotaCredits {
  remaining: number;
  unit: string;
}
export interface QuotaAccount {
  id: string;
  label: string;
  active: boolean;
  identity?: QuotaIdentity;
  windows: QuotaWindow[];
  error?: string;
  updated_at?: string;
}
export interface QuotaProviderStatus {
  level: string;
  label: string;
  updated_at?: string;
}
export interface QuotaProvider {
  id: string;
  name: string;
  enabled: boolean;
  source?: string;
  status?: QuotaProviderStatus;
  identity?: QuotaIdentity;
  windows: QuotaWindow[];
  credits?: QuotaCredits;
  credits_unlimited?: boolean;
  extra_usage?: { spent: number | null; limit: number | null; currency: string | null };
  native_state?: "ready" | "not-installed" | "not-signed-in" | "unsupported";
  error?: string;
  updated_at?: string;
  accounts: QuotaAccount[];
  fetched_at?: string;
  refresh_state?: LocalCostRefreshState;
  data_version?: string;
}
export interface QuotaSnapshot {
  schema_version: number;
  backend: QuotaBackend;
  backend_version?: string;
  generated_at: string;
  fetched_at: string;
  stale_after_seconds: number;
  freshness: QuotaFreshness;
  providers: QuotaProvider[];
}
export interface QuotaCollectorStatus {
  backend: QuotaBackend;
  backend_version?: string;
  platform_supported: boolean;
  sidecar_available: boolean;
  config_source: string;
  last_attempt_at?: string;
  last_success_at?: string;
  running: boolean;
  error_key?: string;
  error_detail?: string;
  providers?: Record<string, QuotaProviderCollectionStatus>;
}
export interface QuotaProviderCollectionStatus {
  state: LocalCostRefreshState;
  last_attempt_at?: string;
  last_success_at?: string;
  error_key?: string;
  error_detail?: string;
  data_version?: string;
  next_allowed_at?: string;
}
export interface QuotaWindowSelector {
  provider_id: string;
  account_id?: string;
  kind: string;
  label: string;
}
export interface QuotaPopoverPreferences {
  hidden_providers: string[];
  hidden_windows: QuotaWindowSelector[];
}
