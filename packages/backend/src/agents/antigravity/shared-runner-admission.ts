import { AcpUndispatchedError } from "./antigravity-acp";
import { antigravityResumeBlocker } from "./upgrade-work";

type SharedRunnerAdmissionHost = Parameters<typeof antigravityResumeBlocker>[0];
type SharedRunnerBinding = Parameters<typeof antigravityResumeBlocker>[1];

/** Recheck the durable AGY fence before reusing a shared runner fast path. */
export function assertSharedRunnerResumeAdmission(
  host: SharedRunnerAdmissionHost,
  binding: SharedRunnerBinding,
  cliDatabaseIdentity: string | null,
  operation: "send" | "read",
): void {
  const blocker = antigravityResumeBlocker(host, binding, cliDatabaseIdentity ?? "", operation);
  if (blocker && ["first-write-unverified", "native-store-unverified"].includes(blocker.reason))
    throw new AcpUndispatchedError("control-outcome-unconfirmed");
}
