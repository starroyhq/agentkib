import {
  AcpUndispatchedError,
  type AcpEvent,
  type AcpId,
  type AntigravityAcp,
} from "./antigravity-acp";
import { antigravityAttachFailure } from "./antigravity-turn-failure";

export async function waitForAntigravityAttachmentResponse(
  client: AntigravityAcp,
  id: AcpId,
  method: string,
  deadline: number,
  apply: (event: AcpEvent) => void,
): Promise<unknown> {
  while (performance.now() < deadline) {
    const event = await client.nextEvent(Math.max(0, deadline - performance.now()));
    if (!event) break;
    if (event.type === "response" && event.id === id) {
      if (event.method !== method) throw new Error("Antigravity ACP response method mismatch");
      if (event.error) {
        const refusal = antigravityAttachFailure(method, event.error.code);
        if (refusal) throw new AcpUndispatchedError(refusal);
        throw new Error(`Antigravity ACP ${method} failed: ${event.error.message}`);
      }
      return event.result;
    }
    apply(event);
  }
  throw new Error(`Antigravity ACP ${method} timed out`);
}
