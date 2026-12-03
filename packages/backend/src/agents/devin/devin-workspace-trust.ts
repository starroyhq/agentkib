import { lstat } from "node:fs/promises";
import path from "node:path";
import { devinDataHome } from "./devin-sessions";

/** Observe only the trust store's identity. Devin alone interprets or writes its contents. */
async function trustGeneration(environment: NodeJS.ProcessEnv): Promise<string | null> {
  const file = path.join(devinDataHome(environment), "trusted_workspaces.json");
  try {
    const stat = await lstat(file, { bigint: true });
    if (!stat.isFile()) return null;
    return JSON.stringify([
      file,
      ...[stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String),
    ]);
  } catch {
    return null;
  }
}

/** Positive evidence is scoped to the workspace, executable and unchanged native trust store. */
export class DevinWorkspaceTrust {
  #known = new Map<string, string>();

  async confirmed(workspace: string, executable: string, environment: NodeJS.ProcessEnv) {
    const generation = await trustGeneration(environment);
    const key = JSON.stringify([workspace, executable]);
    return generation !== null && this.#known.get(key) === generation;
  }

  async observe(workspace: string, executable: string, environment: NodeJS.ProcessEnv) {
    const generation = await trustGeneration(environment);
    const key = JSON.stringify([workspace, executable]);
    return async (success: boolean) => {
      this.#known.delete(key);
      if (success && generation !== null && (await trustGeneration(environment)) === generation) {
        if (this.#known.size >= 128) this.#known.delete(this.#known.keys().next().value!);
        this.#known.set(key, generation);
      }
    };
  }
}
