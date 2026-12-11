import { acquireManagedSessionLease } from "../../managed-session-lock";
import { AcpUndispatchedError } from "./antigravity-acp";
import { AntigravityManagedRunner } from "./antigravity-managed-runner";

export async function connectAntigravityWithLease(
  dataDir: string,
  sessionId: string | undefined,
  verify: () => void,
  ...args: Parameters<typeof AntigravityManagedRunner.connect>
) {
  if (!sessionId) return AntigravityManagedRunner.connect(...args);
  let release: () => void;
  try {
    release = acquireManagedSessionLease(dataDir, sessionId);
  } catch (error) {
    throw new AcpUndispatchedError(
      error instanceof Error && error.message === "session-managed-by-another-runtime"
        ? error.message
        : "session-unavailable",
    );
  }
  const [executable, workspace, nativeId, env, publish, recover, revision, observe, options] = args;
  let ownsLease = true;
  try {
    verify();
    return await AntigravityManagedRunner.connect(
      executable,
      workspace,
      nativeId,
      env,
      publish,
      recover,
      revision,
      observe,
      {
        ...options,
        lease: {
          release,
          transfer: () => {
            ownsLease = false;
          },
        },
      },
    );
  } finally {
    if (ownsLease) release();
  }
}
