export type Fact = Record<string, unknown>;
export type QueueEvidenceRow = {
  request_id: string;
  session_id: string;
  device_id: string | null;
  fingerprint: string;
  claim_version: number;
  phase: string;
  result: string | null;
  evidence: string | null;
};

export function queueFact(value: unknown): Fact | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Fact) : undefined;
}

export function readQueueFact(value: string | null) {
  try {
    return value === null ? undefined : queueFact(JSON.parse(value));
  } catch {
    return undefined;
  }
}
