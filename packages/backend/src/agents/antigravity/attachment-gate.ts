import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";

const HISTORY_WAIT_MS = 250;
const attachments = new Map<string, Promise<unknown>>();

function key(dataDir: string, sessionId: string) {
  return JSON.stringify([dataDir, sessionId]);
}

/** A history load may borrow a stable attachment, never the gap after its close. */
export function duringAntigravityAttachment<T>(
  dataDir: string,
  sessionId: string,
  replacing: boolean,
  run: () => Promise<T>,
): Promise<T> {
  if (!replacing) return Promise.resolve().then(run);
  const scoped = key(dataDir, sessionId);
  if (attachments.has(scoped)) return Promise.reject(new Error(REMOTE_ERROR_CODES.operationBusy));
  const pending = Promise.resolve().then(run);
  attachments.set(scoped, pending);
  return pending.finally(() => attachments.delete(scoped));
}

export async function waitForAntigravityAttachment(dataDir: string, sessionId: string) {
  const pending = attachments.get(key(dataDir, sessionId));
  if (!pending) return;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(REMOTE_ERROR_CODES.operationBusy)),
          HISTORY_WAIT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
