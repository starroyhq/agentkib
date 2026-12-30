import type { LaneEndedTurn } from "../orchestration-service";

type WorkerEndedTurnOwner = {
  endedTurns(sessionId: string): Promise<LaneEndedTurn[]>;
  devinEndedTurns(sessionId: string): Promise<LaneEndedTurn[]>;
};

type WorkerEndedTurnReader = {
  dsh(sessionId: string): { endedTurns(sessionId: string): Promise<LaneEndedTurn[]> } | null;
  isClaude(sessionId: string): boolean;
  isDevin(sessionId: string): boolean;
  isAntigravity(sessionId: string): boolean;
  claude?: { endedTurns(sessionId: string): Promise<LaneEndedTurn[]> };
  web<T>(read: (owner: WorkerEndedTurnOwner) => T): Promise<Awaited<T>>;
};

export function workerEndedTurns(reader: WorkerEndedTurnReader) {
  return async (sessionId: string): Promise<LaneEndedTurn[]> => {
    const bridge = reader.dsh(sessionId);
    if (bridge) return bridge.endedTurns(sessionId);
    if (reader.isClaude(sessionId)) return (await reader.claude?.endedTurns(sessionId)) ?? [];
    if (reader.isDevin(sessionId)) return reader.web((owner) => owner.devinEndedTurns(sessionId));
    if (reader.isAntigravity(sessionId)) return [];
    return reader.web((owner) => owner.endedTurns(sessionId));
  };
}
