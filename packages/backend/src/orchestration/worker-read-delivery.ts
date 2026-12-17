import type { EndpointResult } from "../orchestration-endpoint";
import { workerCallRefusal, workerRefusal } from "../orchestration-tool-results";
import type { Lead, LeadRegistry } from "../orchestration-registry";
import type { LaneHost } from "./lane-host";
import { workerReadLaneMatches } from "./worker-reads";
import { captureLeadReadAuthority } from "./role-changes";

type ReadTool = "worker_list" | "worker_read" | "worker_settings" | "worker_review";
type Projection = EndpointResult | ((current: Lead) => EndpointResult);
const pending = new WeakMap<EndpointResult, () => EndpointResult>();

/** Called synchronously at each host-controlled delivery, including transport handoff. */
export function deliverWorkerRead(result: EndpointResult): EndpointResult {
  const deliver = pending.get(result);
  if (!deliver) return result;
  const delivered = Object.freeze(deliver());
  pending.set(delivered, deliver);
  return delivered;
}

export function bridgeWorkerReadReply(result: EndpointResult) {
  const { text, isError } = deliverWorkerRead(result);
  return { text, isError: isError === true };
}

export async function authorizeWorkerRead(
  reader: { registry: LeadRegistry; lanes: LaneHost },
  enabled: () => boolean,
  lead: Lead,
  name: ReadTool,
  read: () => Promise<Projection>,
  scoped = false,
  worker?: unknown,
): Promise<EndpointResult> {
  const revoked = () =>
    name === "worker_list"
      ? { text: JSON.stringify({ paused: true, reason: "authorization-changed", workers: [] }) }
      : workerRefusal("delegation-paused", { why: "authorization-changed" });
  if (lead.reason === "authorization-changed") return revoked();
  if (!scoped) {
    const candidate = await read().catch(workerCallRefusal);
    const current = reader.registry.get(lead.sessionId);
    if (!current || current.createdAt !== lead.createdAt || !enabled())
      return workerRefusal("not-a-project-agent");
    if (current.deviceId !== lead.deviceId) return workerRefusal("delegation-paused");
    if (current.reason === "authorization-changed") return revoked();
    return typeof candidate === "function" ? candidate(current) : candidate;
  }
  const lane = name === "worker_read" ? lead.lanes.find((row) => row.name === worker) : undefined;
  const authorityCurrent = captureLeadReadAuthority(reader.registry.dataDir, lead.sessionId);
  const candidate = await read().catch(workerCallRefusal);
  const staged: EndpointResult = { text: "" };
  let denied: EndpointResult | undefined;
  pending.set(staged, () => {
    if (denied) return denied;
    try {
      const current = reader.registry.observeLead(lead.sessionId);
      if (!current || current.createdAt !== lead.createdAt || !enabled())
        return (denied = workerRefusal("not-a-project-agent"));
      if (
        !authorityCurrent() ||
        current.deviceId !== lead.deviceId ||
        current.reason === "authorization-changed"
      )
        return (denied = revoked());
      if (lane && !workerReadLaneMatches(reader.lanes, current, lane))
        return (denied = workerRefusal("worker-not-assigned"));
      return typeof candidate === "function" ? candidate(current) : candidate;
    } catch (error) {
      return (denied = workerCallRefusal(error));
    }
  });
  return staged;
}
