import type { ManagedBinding } from "../../sessions/managed-bindings";
import {
  traceAntigravityAdmission,
  traceAntigravityStoreCheck,
  type AntigravityAdmissionCheck,
} from "./admission-trace";
import { AcpUndispatchedError } from "./antigravity-acp";
import {
  AntigravityTrajectoryScanLimit,
  type AntigravityLocalStore,
  type AntigravityTrajectoryVersion,
} from "./antigravity-local-store";

export class AntigravityDispatchStore {
  constructor(
    private readonly local: AntigravityLocalStore,
    private readonly shared: (binding?: ManagedBinding) => AntigravityLocalStore | undefined,
    private readonly checkWritable: (shared: boolean) => Promise<void>,
  ) {}

  version(
    nativeId: string,
    creating = false,
    binding?: ManagedBinding,
    check?: AntigravityAdmissionCheck,
    requireUniqueCli = false,
  ) {
    const unavailable = (error?: unknown) => {
      if (check)
        traceAntigravityAdmission(
          { stage: "store-evidence", result: "unverified", check },
          performance.now(),
        );
      return new AcpUndispatchedError(
        error instanceof AntigravityTrajectoryScanLimit ? error.message : "session-unavailable",
      );
    };
    let version;
    try {
      version = (this.shared(binding) ?? this.local).trajectoryVersion(
        nativeId,
        true,
        requireUniqueCli,
      );
    } catch (error) {
      throw unavailable(error);
    }
    if (version.appIde !== null) {
      if (check)
        traceAntigravityAdmission(
          {
            stage: "store-evidence",
            result: version.cli === null ? "read-only" : "source-conflict",
            check,
          },
          performance.now(),
        );
      throw new AcpUndispatchedError("session-read-only");
    }
    if (version.cli === null && !creating) throw unavailable();
    return version;
  }

  async admitPrompt(nativeId: string, creating = false, binding?: ManagedBinding) {
    await this.checkWritable(binding?.storageScope === "shared-slot");
    const version = this.version(nativeId, creating, binding, "dispatch-check");
    return {
      version,
      verify: () => {
        const current = this.version(nativeId, creating, binding, "dispatch-check");
        if (
          current.cli !== version.cli ||
          current.cliDatabaseIdentity !== version.cliDatabaseIdentity
        ) {
          traceAntigravityStoreCheck(version, current, "dispatch-check");
          throw new AcpUndispatchedError("session-open-elsewhere");
        }
      },
    };
  }

  verifyAttachmentSource(
    nativeId: string,
    binding: ManagedBinding | undefined,
    baseline: AntigravityTrajectoryVersion,
    phase: "attach" | "attached",
  ) {
    // ACP may update the verified database once it attaches. At every action, the
    // default library must still have one physical owner for this native ID.
    const current = this.version(nativeId, false, binding, "dispatch-check", !binding);
    if (
      current.cliDatabaseIdentity !== baseline.cliDatabaseIdentity ||
      (phase === "attach" && current.cli !== baseline.cli)
    ) {
      traceAntigravityStoreCheck(baseline, current, "dispatch-check");
      throw new AcpUndispatchedError("session-open-elsewhere");
    }
    return current;
  }

  appIdePresent(nativeId: string) {
    return this.local.trajectoryVersion(nativeId, false).appIde !== null;
  }
}
