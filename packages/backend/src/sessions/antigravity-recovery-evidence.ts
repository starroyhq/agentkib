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
  "slot-startup-unverified",
  "connection-unverified",
  "shallow-support-operation-disabled",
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
  | { status: "verified"; attachment: "resident" | "eligible-for-send" };
