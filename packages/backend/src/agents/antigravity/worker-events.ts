import {
  readableRunner,
  type AntigravityTargets,
  type AntigravityRunnerRecord,
} from "./session-target";

export async function readAntigravityWorkerEvents(
  targets: AntigravityTargets,
  sessionId: string,
  limit: number,
  resident: AntigravityRunnerRecord | undefined,
): Promise<Record<string, unknown>[] | null> {
  try {
    return await targets.read(sessionId, true, (target) => {
      const runner = readableRunner(target.residentRead ?? resident, target);
      const replies = runner?.recentWorkerReplies(limit);
      return replies?.length ? replies : null;
    });
  } catch {
    return null;
  }
}
