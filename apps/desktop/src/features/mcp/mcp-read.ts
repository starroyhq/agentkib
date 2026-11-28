import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { api } from "@/core/api";
import { busyReadQueryOptions } from "@/core/read-query";

export function isMcpReadQueueFull(error: unknown): boolean {
  return (
    error instanceof Error && error.message.replace(/^Error: /, "") === REMOTE_ERROR_CODES.queueFull
  );
}

export const mcpReadQueryOptions = {
  ...busyReadQueryOptions,
  retry: (attempt: number, error: unknown) =>
    isMcpReadQueueFull(error) && busyReadQueryOptions.retry(attempt, error),
};

// Leave headroom under the runtime's eight slots for other MCP readers.
const scopeReadConcurrency = 4;
let activeScopeReads = 0;
const waitingScopeReads: Array<() => void> = [];

export async function readMcpManagementScope(project: string | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  if (activeScopeReads < scopeReadConcurrency) activeScopeReads++;
  else
    await new Promise<void>((resolve, reject) => {
      const admit = () => {
        signal.removeEventListener("abort", remove);
        resolve();
      };
      const remove = () => {
        const index = waitingScopeReads.indexOf(admit);
        if (index >= 0) waitingScopeReads.splice(index, 1);
        reject(signal.reason);
      };
      waitingScopeReads.push(admit);
      signal.addEventListener("abort", remove, { once: true });
    });
  try {
    signal.throwIfAborted();
    return await api.mcpManagementState({ project });
  } finally {
    const next = waitingScopeReads.shift();
    if (next) next();
    else activeScopeReads--;
  }
}
