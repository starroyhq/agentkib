import type { NativeQuotaSample, NativeQuotaWindow } from "./native-quota";
import {
  normalizeQuotaPreferences,
  parseQuotaPreferences,
  readPreferences,
  writePreference,
} from "./preferences";

export type QuotaRecord = Record<string, unknown>;
export const nativeQuotaProviders = { codex: "Codex", claude: "Claude Code" } as const;
export type NativeQuotaProvider = keyof typeof nativeQuotaProviders;
export const nativeQuotaIds = Object.keys(nativeQuotaProviders) as NativeQuotaProvider[];

export function quotaRecords(value: unknown): QuotaRecord[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is QuotaRecord =>
          item !== null && typeof item === "object" && !Array.isArray(item),
      )
    : [];
}

function iso(ms: number | null) {
  return ms !== null && Number.isFinite(new Date(ms).valueOf())
    ? new Date(ms).toISOString()
    : undefined;
}

function windowLabel({ kind, scope, durationMinutes }: NativeQuotaWindow) {
  if (kind === "session") return "Session";
  if (kind === "weekly") return "Weekly";
  return durationMinutes && durationMinutes < 24 * 60 ? `Session · ${scope}` : (scope ?? "Weekly");
}

export function projectNativeQuota(id: NativeQuotaProvider, sample: NativeQuotaSample) {
  const { identity, windows, credits, extraUsage } = sample;
  return {
    id,
    name: nativeQuotaProviders[id],
    source: "native",
    enabled: true,
    native_state: "ready",
    ...(identity && {
      identity: {
        ...(identity.accountEmail && { account_email: identity.accountEmail }),
        ...(identity.plan && { plan: identity.plan }),
      },
    }),
    updated_at: iso(sample.sampledAtMs),
    windows: windows.map((entry) => {
      const used = entry.usedPercent;
      const reset = iso(entry.resetAtMs);
      return {
        kind: entry.kind,
        label: windowLabel(entry),
        ...(entry.scope && { scope: entry.scope }),
        ...(entry.durationMinutes && { duration_minutes: entry.durationMinutes }),
        used_percent: used,
        remaining_percent: used === null ? null : Math.max(0, 100 - used),
        usage_known: used !== null,
        ...(reset && { reset_at: reset }),
      };
    }),
    accounts: [],
    ...(credits && {
      credits_unlimited: credits.unlimited,
      ...(credits.remaining !== null && {
        credits: { remaining: credits.remaining, unit: "credits" },
      }),
    }),
    ...(extraUsage && {
      extra_usage: {
        spent: extraUsage.spent,
        limit: extraUsage.limit,
        currency: extraUsage.currency,
      },
    }),
  };
}

function selectorSlot(kind: string, label: string) {
  const normalized = label.trim().toLowerCase();
  if (kind === "weekly_scoped" || kind === "tertiary") {
    // Older collectors may label the same scoped window "Opus weekly" or "Weekly (Opus)".
    return [
      "scoped",
      normalized.replace(/\b(?:claude|weekly|week|7.day)\b/g, "").replace(/[^a-z0-9]+/g, ""),
    ].join(":");
  }
  return kind;
}

function profileEmail(record: QuotaRecord | undefined) {
  const identity = record?.identity as QuotaRecord | undefined;
  return typeof identity?.account_email === "string"
    ? identity.account_email.trim().toLowerCase()
    : undefined;
}

/** Keep old keys for downgrade. Migrate only the old account whose email matches this sample. */
export function migrateQuotaSelectors(
  dataDir: string,
  provider: ReturnType<typeof projectNativeQuota>,
  previous: QuotaRecord | undefined,
) {
  // Compatibility: Old collector selectors can reference an opaque account ID.
  if (previous?.source === "native") return;
  const prefs = parseQuotaPreferences(readPreferences(dataDir).quota_popover);
  if (!prefs) return;
  const email = profileEmail(provider);
  const accounts = email
    ? quotaRecords(previous?.accounts).filter((account) => profileEmail(account) === email)
    : [];
  const aliases = prefs.hidden_windows.flatMap((selector) => {
    if (selector.provider_id !== provider.id) return [];
    if (
      selector.account_id !== undefined &&
      (accounts.length !== 1 || accounts[0]?.id !== selector.account_id)
    )
      return [];
    const matches = provider.windows.filter(
      ({ kind, label }) =>
        selectorSlot(kind, label) === selectorSlot(selector.kind, selector.label),
    );
    if (matches.length !== 1) return [];
    const [{ kind, label }] = matches;
    return [{ provider_id: provider.id, kind, label }];
  });
  if (aliases.length)
    writePreference(
      dataDir,
      "quota_popover",
      normalizeQuotaPreferences({
        ...prefs,
        hidden_windows: [...prefs.hidden_windows, ...aliases],
      }),
    );
}
