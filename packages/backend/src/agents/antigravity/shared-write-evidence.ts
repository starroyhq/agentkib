import { lstatSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { AcpUndispatchedError } from "../acp/prompt-dispatch";
import { AntigravityLocalStore } from "./antigravity-local-store";

export type SharedActionCheck = (database?: DatabaseSync) => void;
export type PrepareSharedFrame = (nativeId: string | null) => SharedActionCheck;

function fileIdentity(filename: string, directory = false) {
  const stat = lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (directory ? !stat.isDirectory() : !stat.isFile())
    throw new AcpUndispatchedError("session-unavailable");
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

/** Capture objects the frame may change, including slot-wide state. */
export function prepareSharedWriteEvidence(
  environment: NodeJS.ProcessEnv,
  slot: string,
  authBase: string,
): PrepareSharedFrame {
  const store = new AntigravityLocalStore(environment, undefined, { sharedSlot: slot });
  return (nativeId) => {
    const sample = () => {
      const slotIdentity = fileIdentity(slot, true);
      const authIdentity = fileIdentity(authBase, true);
      if (!slotIdentity || !authIdentity) throw new AcpUndispatchedError("session-unavailable");
      const directories = [
        slotIdentity,
        authIdentity,
        fileIdentity(path.join(slot, "conversations"), true),
      ];
      const databases = [path.join(slot, "conversation_summaries.db")];
      if (nativeId) {
        const version = store.trajectoryVersion(nativeId);
        if (version.appIde !== null) throw new AcpUndispatchedError("session-read-only");
        databases.push(path.join(slot, "conversations", `${nativeId.toLowerCase()}.db`));
      }
      const objects = databases.flatMap((base) =>
        ["", "-wal", "-shm", "-journal"].map((suffix) => fileIdentity(base + suffix)),
      );
      return JSON.stringify([directories, objects]);
    };
    const observe = () => {
      try {
        return sample();
      } catch (error) {
        if (error instanceof AcpUndispatchedError) throw error;
        throw new AcpUndispatchedError("session-unavailable");
      }
    };
    const before = observe();
    return () => {
      if (observe() !== before) throw new AcpUndispatchedError("session-open-elsewhere");
    };
  };
}
