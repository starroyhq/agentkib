import type { ScopeStamp } from "@agentkib/runtime-protocol";
import type { WebAccessService } from "./service";
import { createScopedSessionReadPlan, type ScopedSessionReadPlan } from "./routes/session-reads";
import { sessionScope } from "./session-history";

const sourceReadBatchSize = 8;
let sourceReadQueue = Promise.resolve();
type SourceProof = { assertCurrent(): void } | "catalog";

function sameStamp(before: ScopeStamp | undefined, after: ScopeStamp | undefined) {
  return (
    !!before &&
    before.boot === after?.boot &&
    before.registry === after.registry &&
    before.attribution === after.attribution
  );
}

async function inBatches<T>(ids: string[], read: (id: string) => Promise<T>) {
  const results = new Map<string, T>();
  for (let index = 0; index < ids.length; index += sourceReadBatchSize) {
    const batch = ids.slice(index, index + sourceReadBatchSize);
    // All desktop and paired requests share the same runtime connection.
    const done = sourceReadQueue.then(() =>
      Promise.all(batch.map(async (id) => results.set(id, await read(id)))),
    );
    sourceReadQueue = done.then(
      () => undefined,
      () => undefined,
    );
    await done;
  }
  return results;
}

/** Obtain session read proofs and recheck them when the response is written. */
export async function prepareSessionSourceLinks(
  svc: WebAccessService,
  hash: string,
  ids: string[],
  catalogRead = (id: string): Promise<unknown> => sessionScope(svc, id, hash, false),
  readPlan?: ScopedSessionReadPlan,
): Promise<() => ReadonlySet<string>> {
  if (!ids.length) return () => new Set();
  const replica = svc.options.scopeReplica?.();
  if (!replica) return () => new Set();
  const grant = svc.grantStamp(hash);
  const selectScope = readPlan ?? createScopedSessionReadPlan(svc, hash);
  const before =
    replica.watermark() ?? (await replica.verifiedCatalogScope().catch(() => undefined));
  const proofs = await inBatches(ids, async (id): Promise<SourceProof | undefined> => {
    try {
      const scoped = await selectScope(undefined, id, true);
      if (scoped)
        return await scoped.execute((claim) =>
          svc.runtime({ operation: "catalog-scope", sessionId: id }, undefined, claim),
        );
      if (await catalogRead(id)) return "catalog";
    } catch {
      // A scoped refusal cannot fall back to an unclaimed read.
    }
  });
  const confirmed = await replica.verifiedCatalogScope().then(
    () => true,
    () => false,
  );

  // Evaluate at the response boundary, after any workspace/grant checks have completed.
  return () => {
    const known = new Set<string>();
    if (confirmed && grant === svc.grantStamp(hash)) {
      const sameHostVersion = sameStamp(before, replica.watermark());
      for (const [id, proof] of proofs) {
        if (!proof) continue;
        if (proof === "catalog") {
          if (sameHostVersion) known.add(id);
          continue;
        }
        try {
          proof.assertCurrent();
          known.add(id);
        } catch {
          // A link whose proof expired is omitted.
        }
      }
    }
    return known;
  };
}
