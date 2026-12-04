import { setTimeout as delay } from "node:timers/promises";

/** The signed host can invalidate an in-flight directory snapshot while indexing. */
export async function readPairedPersistenceCatalog(read, signal) {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      if (attempt >= 3 || error?.status !== 409 || error.code !== "catalog_stale") throw error;
      await delay(100, undefined, { signal });
    }
  }
}
