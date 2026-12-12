import { projectContextUsage, type ContextUsage } from "../../context-usage";
import { AcpCompactionState } from "./antigravity-acp";

type JsonRecord = Record<string, unknown>;

export class AntigravityRunnerUpdates {
  compactions = new AcpCompactionState();
  liveCompactions = new Set<string>();
  usage: ContextUsage = { available: false, state: "unavailable" };
  reportId = 0;
  awaitingBoundary = false;

  apply(
    update: JsonRecord,
    replay: boolean,
    input: {
      pendingUsage(): void;
    },
  ): boolean {
    const wasCompacting = this.liveCompactions.size > 0;
    if (this.compactions.apply(update)) {
      if (replay) return true;
      const id = String(update.compactionId);
      if (update.sessionUpdate === "compaction_update") {
        if (this.compactions.isTerminal(id)) this.liveCompactions.delete(id);
        else this.liveCompactions.add(id);
      }
      if (this.liveCompactions.size) input.pendingUsage();
      else if (wasCompacting) {
        this.awaitingBoundary = true;
        this.usage = {
          ...this.usage,
          state: this.usage.available ? "stale" : "unavailable",
          reason: "compaction-completed",
        };
      }
      return true;
    }
    if (update.sessionUpdate === "current_model_update") {
      this.awaitingBoundary = true;
      this.usage = {
        ...this.usage,
        state: this.usage.available ? "stale" : "unavailable",
        reason: "model-context-changed",
      };
      return true;
    }
    if (update.sessionUpdate === "usage_update") {
      // ACP has no usage-to-call identity. A report after terminal compaction may
      // still belong to compaction; require a normal prompt/output boundary first.
      // A later active compaction can still replace the pending candidate without
      // confirming ordinary context or promoting that report to ready.
      if (this.awaitingBoundary && !this.liveCompactions.size) return true;
      const report = projectContextUsage({
        available: true,
        state: replay ? "stale" : this.liveCompactions.size ? "pending" : "ready",
        usedTokens: update.used,
        contextWindow: update.size,
        reportId: ++this.reportId,
        updatedAt: new Date().toISOString(),
      })!;
      this.usage =
        report.usedTokens === undefined || report.contextWindow === undefined
          ? {
              available: false,
              state: "unavailable",
              reason: "invalid-context-report",
              reportId: this.reportId,
            }
          : report;
      return true;
    }
    return false;
  }
}
