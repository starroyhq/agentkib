import type { NativeQuotaSample, NativeQuotaWindow } from "./native-quota";
import {
  normalizeQuotaPreferences,
  parseQuotaPreferences,
  readPreferences,
  writePreference,
  type QuotaPreferences,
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

type QuotaSelector = QuotaPreferences["hidden_windows"][number];

function selectorKey({ account_id, kind, label }: QuotaSelector): string {
  return JSON.stringify([account_id ?? null, kind, label]);
}

/** Compatibility: Old collector selectors can reference an opaque account ID. */
export function migrateQuotaSelectors(
  dataDir: string,
  id: NativeQuotaProvider,
  previous: QuotaRecord | undefined,
  storedMigration: unknown,
  sample: ReturnType<typeof projectNativeQuota> | undefined,
) {
  const previousWasNative = previous?.source === "native";
  if (previousWasNative && !storedMigration) return;
  const prefs = parseQuotaPreferences(readPreferences(dataDir).quota_popover);
  if (!prefs) return;
  const selectors = prefs.hidden_windows.filter(({ provider_id }) => provider_id === id);
  if (!selectors.length) return;

  const migration = storedMigration as QuotaRecord | undefined;
  const pendingKeys = new Set(Array.isArray(migration?.windows) ? migration.windows : []);
  const pending = previousWasNative
    ? selectors.filter((selector) => pendingKeys.has(selectorKey(selector)))
    : selectors;
  const accounts = quotaRecords(
    previousWasNative ? migration?.accounts : previous?.accounts,
  ).flatMap((account) => {
    const email = previousWasNative ? account.email : profileEmail(account);
    return typeof account.id === "string" && typeof email === "string" && email
      ? [{ id: account.id, email }]
      : [];
  });
  const emailCounts = new Map<string, number>();
  for (const { email } of accounts) emailCounts.set(email, (emailCounts.get(email) ?? 0) + 1);
  const eligible = accounts.filter(({ email }) => emailCounts.get(email) === 1);
  const eligibleIds = new Set(eligible.map(({ id }) => id));
  const email = profileEmail(sample);
  const matching = eligible.find((account) => account.email === email);

  const aliases: QuotaSelector[] = [];
  const remaining = pending.filter((selector) => {
    const account = selector.account_id;
    if (account !== undefined && !eligibleIds.has(account)) return false;
    if (!sample || (account !== undefined && account !== matching?.id)) return true;
    const windows = sample.windows.filter(
      ({ kind, label }) =>
        selectorSlot(kind, label) === selectorSlot(selector.kind, selector.label),
    );
    if (windows.length !== 1) return true;
    const [{ kind, label }] = windows;
    aliases.push({ provider_id: id, kind, label });
    return false;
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
  if (!remaining.length) return;
  const remainingAccounts = new Set(remaining.map(({ account_id }) => account_id));
  return {
    accounts: eligible.filter(({ id }) => remainingAccounts.has(id)),
    windows: remaining.map(selectorKey),
  };
}
