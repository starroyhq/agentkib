import { AsyncLocalStorage } from "node:async_hooks";
import type { ServerResponse } from "node:http";
import type { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { EndpointResult } from "../orchestration-endpoint";

type RequestId = number | string;
type Call = { response: ServerResponse; id: RequestId; reply?: Reply };
type Reply = { text: string; signal: AbortSignal; written(): void };
const witnesses = new WeakMap<EndpointResult, () => void>();

function matchesReadReply(result: Record<string, unknown>, text: string) {
  const { content } = result;
  return (
    result.isError !== true &&
    Array.isArray(content) &&
    content.length === 1 &&
    content[0]?.type === "text" &&
    content[0]?.text === text
  );
}

/** Attach host-only evidence to one result, even if the source reuses its projection object. */
export function stageLeadMcpReadWitness(
  result: EndpointResult,
  written: () => void,
): EndpointResult {
  const staged = { ...result };
  witnesses.set(staged, written);
  return staged;
}

/** Correlate one generated tool result with the SDK send and the original HTTP response. */
export class LeadMcpDelivery {
  readonly #calls = new AsyncLocalStorage<Call>();

  serve<T>(body: unknown, response: ServerResponse, action: () => T): T {
    if (
      !body ||
      typeof body !== "object" ||
      !("method" in body) ||
      body.method !== "tools/call" ||
      !("id" in body) ||
      (typeof body.id !== "string" && typeof body.id !== "number")
    )
      return action();
    return this.#calls.run({ response, id: body.id }, action);
  }

  reply(result: EndpointResult, id: RequestId, signal: AbortSignal) {
    const written = witnesses.get(result);
    const call = this.#calls.getStore();
    if (written && call?.id === id) call.reply = { signal, written, text: result.text };
  }

  observe(transport: StreamableHTTPServerTransport) {
    const send = transport.send.bind(transport);
    transport.send = async (message, options) => {
      const call = this.#calls.getStore();
      const reply = call?.reply;
      // The SDK schema validates into a copy before send. Compare the actual response content.
      if (
        !reply ||
        !("result" in message) ||
        call.id !== message.id ||
        !matchesReadReply(message.result, reply.text)
      )
        return send(message, options);

      call.reply = undefined;
      const { response } = call;
      const { signal } = reply;
      if (response.destroyed || response.writableFinished) return send(message, options);
      let sent = false;
      let finished = false;
      const markWritten = () => {
        if (!sent || !finished || signal.aborted || response.statusCode !== 200) return;
        try {
          reply.written();
        } catch {
          // Read verification failure cannot invalidate an already-written reply.
        }
      };
      const onFinish = () => {
        finished = true;
        markWritten();
      };
      const cleanup = () => response.off("finish", onFinish);
      response.once("finish", onFinish);
      response.once("close", cleanup);
      try {
        await send(message, options);
        sent = true;
        markWritten();
      } finally {
        if (!sent) {
          cleanup();
          response.off("close", cleanup);
        }
      }
    };
  }
}
