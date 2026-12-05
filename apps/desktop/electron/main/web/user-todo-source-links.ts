import type { ScopeStamp, UserTodoEntry } from "@agentkib/runtime-protocol";
import type { WebAccessService } from "./service";
import { scopedSessionRead } from "./routes/session-reads";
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

/** Prepare link metadata by the same admission path used by the session detail route. */
export async function prepareTodoSourceLinks(
  svc: WebAccessService,
  hash: string,
  entries: UserTodoEntry[],
) {
  const ids = [
    ...new Set(
      entries.flatMap(({ source }) =>
        [source.sessionId, source.onBehalfOf?.sessionId].filter((id): id is string => !!id),
      ),
    ),
  ];
  if (!ids.length) return () => entries;
  const replica = svc.options.scopeReplica?.();
  if (!replica) return () => projectLinks(entries, new Set());
  const grant = svc.grantStamp(hash);
  const before = replica.watermark();
  const proofs = await inBatches(ids, async (id): Promise<SourceProof | undefined> => {
    try {
      const scoped = await scopedSessionRead(svc, undefined, hash, id, true);
      if (scoped)
        return await scoped.execute((claim) =>
          svc.runtime({ operation: "catalog-scope", sessionId: id }, undefined, claim),
        );
      if (await sessionScope(svc, id, hash, false)) return "catalog";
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
    const sameHostVersion = sameStamp(before, replica.watermark());
    if (confirmed && grant === svc.grantStamp(hash)) {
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
          // Keep the todo and omit links whose proof has expired.
        }
      }
    }
    return projectLinks(entries, known);
  };
}

function projectLinks(entries: UserTodoEntry[], known: ReadonlySet<string>): UserTodoEntry[] {
  return entries.map((todo) => {
    const { sessionId, turnId, onBehalfOf, ...source } = todo.source;
    return {
      ...todo,
      source: {
        ...source,
        ...(sessionId && known.has(sessionId) && { sessionId, turnId }),
        ...(onBehalfOf && {
          onBehalfOf: {
            label: onBehalfOf.label,
            ...(onBehalfOf.sessionId &&
              known.has(onBehalfOf.sessionId) && { sessionId: onBehalfOf.sessionId }),
          },
        }),
      },
    };
  });
}
