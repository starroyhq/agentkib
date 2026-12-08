import { antigravityWorkerDispatchProof } from "../agents/antigravity/worker-dispatch-proof";
import { dshWorkerDispatchProof } from "../agents/dsh/worker-dispatch-proof";
import { SessionSentAttachments } from "../session-sent-attachments";

export type { SessionSentAttachments } from "../session-sent-attachments";

export function createSentAttachments(dataDir: string, environment: NodeJS.ProcessEnv) {
  return new SessionSentAttachments(
    dataDir,
    environment,
    (event) => dshWorkerDispatchProof(event) ?? antigravityWorkerDispatchProof(event),
  );
}
