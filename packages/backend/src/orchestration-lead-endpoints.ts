import { openLeadEndpoint, type LeadEndpoint } from "./orchestration-endpoint";
import { workerRefusal } from "./orchestration-tool-results";

type Endpoint = { opening: Promise<LeadEndpoint>; owner?: object };
type Options = Parameters<typeof openLeadEndpoint>[0];
const closeEndpoint = (endpoint: Endpoint) =>
  endpoint.opening.then((open) => open.close()).catch(() => undefined);

/** Hosted MCP URLs and terminal leases belong to the current host process. */
export class LeadEndpointRegistry {
  #current = new Map<string, Endpoint>();
  #retired = new Map<string, Endpoint[]>();
  #epochs = new Map<string, object>();

  retire(id: string): void {
    const endpoint = this.#current.get(id);
    this.#current.delete(id);
    if (endpoint) this.#retired.set(id, [...(this.#retired.get(id) ?? []), endpoint]);
  }

  owns(id: string, owner: object): boolean {
    return this.#current.get(id)?.owner === owner;
  }

  async open(id: string, configure: () => Options, owner?: object): Promise<LeadEndpoint | null> {
    let endpoint = this.#current.get(id);
    if (owner && endpoint && endpoint.owner !== owner) {
      // Invalidate the previous epoch synchronously before starting the replacement.
      void this.revoke(id);
      endpoint = undefined;
    }
    if (!endpoint) {
      for (const retired of this.#takeRetired(id)) void closeEndpoint(retired);
      const epoch = this.#epochs.get(id) ?? {};
      this.#epochs.set(id, epoch);
      const options = configure();
      const opening = openLeadEndpoint({
        ...options,
        call: (name, input, callerWait) =>
          this.#epochs.get(id) === epoch
            ? options.call(name, input, callerWait)
            : Promise.resolve(workerRefusal("lead-unavailable")),
      });
      endpoint = { opening, owner };
      this.#current.set(id, endpoint);
      void opening.catch(() => {
        if (this.#current.get(id) === endpoint) this.#current.delete(id);
      });
    }
    const open = await endpoint.opening;
    return this.#epochs.has(id) && this.#current.get(id) === endpoint ? open : null;
  }

  async revoke(id: string, owner?: object): Promise<void> {
    if (owner && !this.owns(id, owner)) return;
    this.#epochs.delete(id);
    this.retire(id);
    await Promise.all(this.#takeRetired(id).map(closeEndpoint));
  }

  async close(): Promise<void> {
    const ids = new Set([...this.#current.keys(), ...this.#retired.keys(), ...this.#epochs.keys()]);
    await Promise.all([...ids].map((id) => this.revoke(id)));
  }

  #takeRetired(id: string): Endpoint[] {
    const endpoints = this.#retired.get(id) ?? [];
    this.#retired.delete(id);
    return endpoints;
  }
}
