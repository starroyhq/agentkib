import type { ManagedBinding } from "../../sessions/managed-bindings";
import {
  traceAntigravityAdmission,
  traceAntigravityStoreCheck,
  type AntigravityAdmissionCheck,
} from "./admission-trace";
import { AcpUndispatchedError } from "./antigravity-acp";
import type { AntigravityLocalStore } from "./antigravity-local-store";
import { observeAntigravityPromptSource } from "./control-command";
import type { AntigravityRunnerRecord } from "./session-target";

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
  ) {
    const unavailable = () => {
      if (check)
        traceAntigravityAdmission(
          { stage: "store-evidence", result: "unverified", check },
          performance.now(),
        );
      return new AcpUndispatchedError("session-unavailable");
    };
    let version;
    try {
      version = (this.shared(binding) ?? this.local).trajectoryVersion(nativeId);
    } catch {
      throw unavailable();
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

  observePromptSource(requestId: string, record: AntigravityRunnerRecord) {
    observeAntigravityPromptSource(
      requestId,
      record,
      () => this.version(record.nativeId, false, record.binding).cliDatabaseIdentity,
    );
  }

  appIdePresent(nativeId: string) {
    return this.local.trajectoryVersion(nativeId, false).appIde !== null;
  }
}
