export type NativeQuotaWindow = {
  kind: "session" | "weekly" | "weekly_scoped";
  scope?: string;
  durationMinutes?: number;
  usedPercent: number | null;
  resetAtMs: number | null;
};

export type NativeQuotaIdentity = {
  accountEmail?: string;
  organizationId?: string;
  plan?: string;
};

export type NativeQuotaSample = {
  sampledAtMs: number;
  /** Opaque identity for matching snapshots, or null if the source cannot verify it. */
  accountKey: string | null;
  identity?: NativeQuotaIdentity;
  windows: NativeQuotaWindow[];
  credits?: { remaining: number | null; unlimited: boolean };
  /** Spend and cap are in minor units. A null cap can also mean there is no account-level cap. */
  extraUsage?: { spent: number | null; limit: number | null; currency: string | null };
};

export type NativeQuotaReadResult =
  | { state: "ready"; sample: NativeQuotaSample }
  | {
      state: "unavailable";
      reason: "not-installed" | "not-signed-in" | "unsupported" | "read-failed";
    };

export type NativeQuotaReader = (signal: AbortSignal) => Promise<NativeQuotaReadResult>;
