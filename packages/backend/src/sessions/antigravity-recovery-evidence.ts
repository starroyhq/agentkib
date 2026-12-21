import type { AntigravityUpgradeBlockers } from "../agents/antigravity/upgrade-blocker-evidence";

export const antigravityRecoveryBlockReasons = [
  "binding-unverified",
  "native-store-unverified",
  "ledger-unavailable",
  "old-binding-unverified",
  "old-outcome-unconfirmed",
  "derived-work-unverified",
  "first-write-unverified",
  "repair-unconfirmed",
  "settings-unverified",
  "antigravity-login-required",
  "session-unavailable",
  "slot-startup-unverified",
  "connection-unverified",
] as const;

export type AntigravityRecoveryBlocker = {
  reason: (typeof antigravityRecoveryBlockReasons)[number];
  blockingRequestId?: string;
  outcomeUnconfirmed?: true;
};

export type AntigravityRecoveryCheck =
  | {
      status: "blocked";
      blocker: AntigravityRecoveryBlocker;
      evidence?: AntigravityUpgradeBlockers;
    }
  | { status: "verified"; attachment: "resident" | "eligible-for-recovery" };
