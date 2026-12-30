import { within } from "../files";
import { pathIdentity } from "../paths";

/** The path facts used by worker assignment and background supervision. */
export type WorkerWorkspaceIdentity = {
  sessionId: string;
  workspaceId: string;
  registeredPath?: string;
  nativeCwd?: string;
  launchRevision?: number;
  runtimeBootId?: string;
};

export function canonicalWorkerWorkspaceIdentity(
  facts: WorkerWorkspaceIdentity,
): WorkerWorkspaceIdentity {
  return {
    ...facts,
    ...(facts.registeredPath !== undefined && {
      registeredPath: pathIdentity(facts.registeredPath),
    }),
    ...(facts.nativeCwd !== undefined && {
      nativeCwd: pathIdentity(facts.nativeCwd),
    }),
  };
}

export function sameWorkerWorkspaceIdentity(
  assigned: WorkerWorkspaceIdentity,
  current: WorkerWorkspaceIdentity,
): boolean {
  const left = canonicalWorkerWorkspaceIdentity(assigned);
  const right = canonicalWorkerWorkspaceIdentity(current);
  return (
    left.sessionId === right.sessionId &&
    left.workspaceId === right.workspaceId &&
    (left.registeredPath === undefined ||
      right.registeredPath === undefined ||
      left.registeredPath === right.registeredPath) &&
    (left.nativeCwd === undefined ||
      right.nativeCwd === undefined ||
      left.nativeCwd === right.nativeCwd) &&
    (left.registeredPath === undefined ||
      left.nativeCwd === undefined ||
      within(left.nativeCwd, left.registeredPath))
  );
}
