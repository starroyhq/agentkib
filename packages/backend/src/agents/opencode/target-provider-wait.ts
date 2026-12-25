export const OPEN_CODE_PROVIDER_WAIT = {
  control: 5_000,
  snapshot: 20_000,
  command: 60_000,
} as const;

/** Bound the caller's observation. Cancelling that observation does not settle remote ownership. */
export function waitForOpenCodeProvider<Result>(
  phase: keyof typeof OPEN_CODE_PROVIDER_WAIT,
  start: (signal: AbortSignal) => PromiseLike<Result>,
): Promise<Result> {
  const controller = new AbortController();
  const deadline = performance.now() + OPEN_CODE_PROVIDER_WAIT[phase];
  let reply: PromiseLike<Result>;
  try {
    // The import's first native effect must be called here synchronously inside the write gate.
    reply = start(controller.signal);
  } catch (error) {
    controller.abort();
    throw error;
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(expire, Math.max(0, Math.ceil(deadline - performance.now())));
    function expire() {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(new Error("outcome-unknown"));
      controller.abort();
    }
    function finish(deliver: () => void) {
      if (settled) return;
      if (performance.now() >= deadline) return expire();
      settled = true;
      clearTimeout(timeout);
      deliver();
    }
    Promise.resolve(reply).then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}
