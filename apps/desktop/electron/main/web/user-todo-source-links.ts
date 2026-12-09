import type { UserTodoEntry } from "@agentkib/runtime-protocol";
import type { WebAccessService } from "./service";
import { prepareSessionSourceLinks } from "./session-source-links";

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
  const known = await prepareSessionSourceLinks(svc, hash, ids);
  return () => projectLinks(entries, known());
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
