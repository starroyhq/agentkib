import type { LiveSessionAgent } from "./session-providers";

/** Local desktop settings. The remote API has its own capability projection. */
export type ProviderPolicyRow = {
  agent: LiveSessionAgent;
  savedEnabled: boolean;
  enabled: boolean;
  forcedOff: boolean;
  canChange: boolean;
  revision: number;
};

export type ProviderDisableImpact = {
  agent: LiveSessionAgent;
  revision: number;
  objects: Array<{ id: string; title: string; kind: "lead" | "running" | "worker" }>;
  total: number;
  confirmationToken: string;
};

export type ProviderPolicyRequest =
  | { action: "status" }
  | { action: "disable-impact"; agent: LiveSessionAgent }
  | {
      action: "change";
      agent: LiveSessionAgent;
      enabled: boolean;
      expectedRevision: number;
      confirmationToken?: string;
    };

export type ProviderPolicyReply =
  | { status: "ok"; providers: ProviderPolicyRow[]; impact?: ProviderDisableImpact }
  | { status: "stale"; providers: ProviderPolicyRow[] }
  | {
      status: "confirmation-required";
      providers: ProviderPolicyRow[];
      impact: ProviderDisableImpact;
    };
