import { performance } from "node:perf_hooks";
import type { AntigravityAcp } from "../antigravity/antigravity-acp";

/** Read only the handshake. Callers verify their native identity and close the probe client. */
export async function initializeAcpProbe(
  client: Pick<AntigravityAcp, "initialize" | "nextEvent">,
  timeout: number,
): Promise<unknown> {
  const deadline = performance.now() + timeout;
  const request = await client.initialize();
  for (let count = 0; count < 64 && performance.now() < deadline; count++) {
    const event = await client.nextEvent(Math.max(0, deadline - performance.now()));
    if (event?.type === "response" && event.id === request) {
      if (event.method === "initialize" && !event.error) return event.result;
      break;
    }
    if (event?.type !== "notification") break;
  }
  throw new Error("ACP attachment capability probe did not initialize");
}
