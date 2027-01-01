import { channel } from "node:diagnostics_channel";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setImmediate } from "node:timers/promises";
import { expect, vi } from "vitest";
import type { LeadCallerWait } from "../../../../packages/backend/src/orchestration/caller-wait";

type Reply = { text: string; isError?: boolean };

/** Release a fake provider's write gate only after the actual bridge sees the socket close. */
export async function checkBridgeCallerWait(
  route: string,
  interruption: "disconnect" | "after-reply",
  connect: (
    call: (callerWait?: LeadCallerWait) => Promise<Reply>,
  ) => Promise<(signal: AbortSignal) => Promise<Reply>>,
): Promise<void> {
  const entered = Promise.withResolvers<LeadCallerWait | undefined>();
  const closed = Promise.withResolvers<boolean>();
  const beforeDispatch = Promise.withResolvers<void>();
  const outcome = Promise.withResolvers<Reply>();
  const nativeWrite = vi.fn();
  const deferredReply = {
    text: JSON.stringify({
      accepted: true,
      status: "waiting-for-owner",
      reason: "codex-waiting-for-owner",
    }),
  };
  const send = await connect(async (callerWait) => {
    entered.resolve(callerWait);
    await beforeDispatch.promise;
    let reply: Reply = deferredReply;
    try {
      callerWait?.assertWaiting();
      if (interruption === "disconnect") nativeWrite();
    } catch (error) {
      reply = {
        text: JSON.stringify({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: error instanceof Error ? error.message : String(error),
        }),
        isError: true,
      };
    }
    outcome.resolve(reply);
    return reply;
  });
  const requests = channel("http.server.request.start");
  const observe = (event: unknown) => {
    const { request, response } = event as { request: IncomingMessage; response: ServerResponse };
    if (request.url === route)
      response.once("close", () => closed.resolve(response.writableFinished));
  };
  requests.subscribe(observe);
  const caller = new AbortController();
  const response = send(caller.signal);
  // Observe a premature transport failure without leaving its rejection unhandled.
  void response.catch(() => {});
  try {
    const wait = await Promise.race([
      entered.promise,
      response.then(() => {
        throw new Error("lead-call returned before entering the controlled write gate");
      }),
    ]);
    expect(wait).toBeDefined();
    if (interruption === "disconnect") {
      caller.abort();
      await expect(response).rejects.toThrow();
      expect(await closed.promise).toBe(false);
      beforeDispatch.resolve();
      const reply = await outcome.promise;
      expect(nativeWrite).not.toHaveBeenCalled();
      expect(JSON.parse(reply.text)).toEqual({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "lead-unavailable",
      });
    } else {
      expect(wait?.abandoned()).toBe(false);
      beforeDispatch.resolve();
      expect(await response).toMatchObject(deferredReply);
      expect(await closed.promise).toBe(true);
      caller.abort();
    }
    // Drain the async handler's finally after the fake provider has returned.
    await setImmediate();
    expect(wait?.abandoned()).toBe(true);
    expect(() => wait?.assertWaiting()).toThrow("lead-unavailable");
    expect(nativeWrite).not.toHaveBeenCalled();
  } finally {
    caller.abort();
    beforeDispatch.resolve();
    requests.unsubscribe(observe);
  }
}
