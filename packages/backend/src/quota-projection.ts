import { createHash } from "node:crypto";
import type { NativeQuotaSample, NativeQuotaWindow } from "./native-quota";
import {
  normalizeQuotaPreferences,
  parseQuotaPreferences,
  readPreferences,
  writePreference,
  type QuotaPreferences,
} from "./preferences";
import type { Sql } from "./sql";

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
type SelectorEvidence = { id: string; email: string } | { providerWindows: true };

function selectorKey({ account_id, kind, label }: QuotaSelector): string {
  // Key the existing preference selector, independently of native account identity.
  return createHash("sha256")
    .update(JSON.stringify([account_id ?? null, kind, label]))
    .digest("hex");
}

function uniqueCollectorEmails(previous: QuotaRecord | undefined): Map<string, string> {
  const accounts = quotaRecords(previous?.accounts).flatMap((account) => {
    const email = profileEmail(account);
    return typeof account.id === "string" && email ? [{ id: account.id, email }] : [];
  });
  const emailCounts = new Map<string, number>();
  for (const { email } of accounts) emailCounts.set(email, (emailCounts.get(email) ?? 0) + 1);
  return new Map(
    accounts
      .filter(({ email }) => emailCounts.get(email) === 1)
      .map(({ id, email }) => [id, email]),
  );
}

/** Compatibility: Old collector selectors can reference an opaque account ID. */
export function migrateQuotaSelectors(
  sql: Sql,
  dataDir: string,
  id: NativeQuotaProvider,
  previous: QuotaRecord | undefined,
  sample: ReturnType<typeof projectNativeQuota> | undefined,
): void {
  const hasTable = Boolean(
    sql.one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='quota_selector_migration'"),
  );
  const previousWasNative = previous?.source === "native";
  const row =
    previousWasNative && hasTable
      ? sql.one("SELECT evidence_json FROM quota_selector_migration WHERE provider=?", id)
      : undefined;
  if (previousWasNative && !row) return;

  const stored =
    typeof row?.evidence_json === "string"
      ? (JSON.parse(row.evidence_json) as Record<string, QuotaRecord>)
      : undefined;
  const accounts = previousWasNative ? undefined : uniqueCollectorEmails(previous);
  const prefs = parseQuotaPreferences(readPreferences(dataDir).quota_popover);
  const selectors = prefs?.hidden_windows.filter(({ provider_id }) => provider_id === id) ?? [];
  const entries = new Map(selectors.map((selector) => [selectorKey(selector), selector]));
  const currentEmail = profileEmail(sample);
  const aliases: QuotaSelector[] = [];
  const pending: [string, SelectorEvidence][] = [];
  for (const [key, selector] of entries) {
    const account = selector.account_id;
    let evidence: SelectorEvidence;
    if (account === undefined) {
      if (previousWasNative && stored?.[key]?.providerWindows !== true) continue;
      evidence = { providerWindows: true };
    } else {
      const saved = stored?.[key];
      const email =
        previousWasNative && saved?.id === account ? saved.email : accounts?.get(account);
      if (typeof email !== "string" || !email) continue;
      evidence = { id: account, email };
    }
    const windows =
      sample && (!("email" in evidence) || evidence.email === currentEmail)
        ? sample.windows.filter(
            ({ kind, label }) =>
              selectorSlot(kind, label) === selectorSlot(selector.kind, selector.label),
          )
        : [];
    if (windows.length !== 1) {
      pending.push([key, evidence]);
      continue;
    }
    const [{ kind, label }] = windows;
    const alias = { provider_id: id, kind, label };
    if (!entries.has(selectorKey(alias))) aliases.push(alias);
  }

  if (prefs && aliases.length)
    writePreference(
      dataDir,
      "quota_popover",
      normalizeQuotaPreferences({
        ...prefs,
        hidden_windows: [...prefs.hidden_windows, ...aliases],
      }),
    );
  if (pending.length) {
    if (!hasTable)
      sql.run(
        "CREATE TABLE IF NOT EXISTS quota_selector_migration(provider TEXT PRIMARY KEY, evidence_json TEXT NOT NULL)",
      );
    sql.run(
      "INSERT INTO quota_selector_migration(provider,evidence_json) VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET evidence_json=excluded.evidence_json",
      id,
      JSON.stringify(Object.fromEntries(pending)),
    );
  } else if (hasTable) {
    sql.run("DELETE FROM quota_selector_migration WHERE provider=?", id);
  }
}
