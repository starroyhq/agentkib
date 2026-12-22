import { stableJson } from "../../sessions/control-admission";
import type { ManagedCodexState } from "./managed-codex-state";

/** A resume-local guard; public revisions and native settings ACKs stay intact. */
export function managedControlState(state: ManagedCodexState): string {
  const live = state.snapshot("", true);
  delete live.revision;
  delete live.tokenUsage;
  delete live.usage;
  delete live.streamText;
  delete live.apiRetry;
  delete live.turnStartError;
  const record = { ...state.record };
  delete record.snapshot;
  delete record.token_usage;
  return stableJson({ live, record, mutationRevision: state.mutationRevision });
}
