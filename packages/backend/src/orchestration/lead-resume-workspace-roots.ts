import path from "node:path";
import { sampleReadDeliveryDirectory } from "../sessions/read-delivery-directory-relations";

export type LeadResumeWorkspaceRoot = {
  canonical: string;
  generation: number;
  current(): boolean;
};

type Observation = { identity?: string; generation: number };

/** Root identity is external to the catalog transaction. Retain observed loss for this runtime. */
export class LeadResumeWorkspaceRoots {
  #observed = new Map<string, Observation>();

  capture(workspaceId: string, entry: string): LeadResumeWorkspaceRoot | undefined {
    const observation = this.#sample(workspaceId, entry);
    if (!observation.canonical) return;
    return {
      canonical: observation.canonical,
      generation: observation.generation,
      current: () => {
        const latest = this.#sample(workspaceId, entry);
        return latest.canonical !== undefined && latest.generation === observation.generation;
      },
    };
  }

  #sample(workspaceId: string, entry: string) {
    let root: { canonical: string; identity: string } | undefined;
    try {
      const sample = path.isAbsolute(entry) ? sampleReadDeliveryDirectory(entry) : undefined;
      if (sample?.state === "directory") root = sample;
    } catch {
      // Missing or uninspectable roots end the previous observation, including on read-only paths.
    }
    const identity = root?.identity;
    const previous = this.#observed.get(workspaceId);
    const generation =
      previous && previous.identity === identity
        ? previous.generation
        : (previous?.generation ?? 0) + 1;
    if (previous?.generation !== generation)
      this.#observed.set(workspaceId, { identity, generation });
    return { canonical: root?.canonical, generation };
  }
}
