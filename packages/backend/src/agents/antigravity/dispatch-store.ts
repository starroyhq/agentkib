import type { DatabaseSync } from "node:sqlite";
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
import { observeAntigravityPromptSource } from "./control-command";
import type { AntigravityRunnerRecord } from "./session-target";

export class AntigravityDispatchStore {
  constructor(
    private readonly local: AntigravityLocalStore,
    private readonly shared: (binding?: ManagedBinding) => AntigravityLocalStore | undefined,
    private readonly checkWritable: (
      shared: boolean,
      check?: AntigravityAdmissionCheck,
    ) => Promise<void>,
    private readonly verifyOrigin: (
      binding: ManagedBinding,
      version: AntigravityTrajectoryVersion,
      database?: DatabaseSync,
    ) => void,
  ) {}

  version(
    nativeId: string,
    creating = false,
    binding?: ManagedBinding,
    check?: AntigravityAdmissionCheck,
    requireUniqueCli = false,
    database?: DatabaseSync,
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
    const defaultBinding = binding?.storageScope === "provider-default";
    try {
      version = (this.shared(binding) ?? this.local).trajectoryVersion(
        nativeId,
        true,
        requireUniqueCli || defaultBinding,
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
    if (defaultBinding) {
      try {
        this.verifyOrigin(binding, version, database);
      } catch (error) {
        throw unavailable(error);
      }
    }
    return version;
  }

  quotaSourceCurrent(
    target: Pick<AntigravityRunnerRecord, "nativeId" | "workspace" | "binding">,
    library: string | null | undefined,
  ): boolean {
    try {
      if (!library || target.binding?.storageScope !== "shared-slot") return false;
      const source = this.shared(target.binding);
      return (
        source?.proveSharedWorkspace(target.nativeId, target.workspace).cliDatabaseIdentity ===
        library
      );
    } catch {
      return false;
    }
  }

  async admitPrompt(nativeId: string, creating = false, binding?: ManagedBinding) {
    await this.checkWritable(binding?.storageScope === "shared-slot");
    // A published attachment does not prove ownership of the next default-library write.
    const requireUniqueCli = !creating && !binding;
    const sample = (database?: DatabaseSync) =>
      this.version(nativeId, creating, binding, "dispatch-check", requireUniqueCli, database);
    const version = sample();
    return {
      version,
      verify: (database?: DatabaseSync) => {
        const current = sample(database);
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

  rememberIdleVersion(record: AntigravityRunnerRecord) {
    try {
      const version = this.version(record.nativeId, false, record.binding);
      const attachedDatabase = record.idleCliVersion.cliDatabaseIdentity;
      if (attachedDatabase !== null && attachedDatabase !== version.cliDatabaseIdentity)
        record.reloadBeforeNextTurn = true;
      else record.idleCliVersion = version;
    } catch {
      record.reloadBeforeNextTurn = true;
    }
  }

  async observeDispatch(record: AntigravityRunnerRecord) {
    try {
      await this.checkWritable(record.binding?.storageScope === "shared-slot", "post-dispatch");
      if (this.appIdePresent(record.nativeId)) record.reloadBeforeNextTurn = true;
    } catch {
      record.reloadBeforeNextTurn = true;
    }
  }

  observePromptSource(requestId: string, record: AntigravityRunnerRecord) {
    observeAntigravityPromptSource(
      requestId,
      record,
      () =>
        this.version(record.nativeId, false, record.binding, "dispatch-check", !record.binding)
          .cliDatabaseIdentity,
    );
  }

  canRememberSettings(
    nativeId: string,
    binding: ManagedBinding | undefined,
    baseline: AntigravityTrajectoryVersion,
  ): boolean {
    try {
      if (binding && binding.storageScope !== "provider-default") return true;
      this.verifyAttachmentSource(nativeId, binding, baseline, "attached");
      return true;
    } catch (error) {
      if (error instanceof AcpUndispatchedError) return false;
      throw error;
    }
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
