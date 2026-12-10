type CatalogAliasFields = { indexedSessionId?: unknown; indexedSessionIds?: unknown };
type CatalogAliasRow = CatalogAliasFields & Record<string, unknown> & { id: string };

export function isCatalogAliasRow(row: unknown): row is CatalogAliasRow {
  return row !== null && typeof row === "object" && "id" in row && typeof row.id === "string";
}

const isAlias = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export function indexedSessionAliases(row: CatalogAliasFields): string[] {
  const { indexedSessionId, indexedSessionIds } = row;
  const aliases = Array.isArray(indexedSessionIds) ? indexedSessionIds.filter(isAlias) : [];
  if (isAlias(indexedSessionId)) aliases.unshift(indexedSessionId);
  return aliases;
}

/** Null marks a claimed alias that cannot identify a session. */
export function catalogAliasOwners(rows: readonly unknown[]): ReadonlyMap<string, string | null> {
  const canonical = new Set<string>();
  const owners = new Map<string, string | null>();
  for (const row of rows) {
    if (!isCatalogAliasRow(row)) continue;
    canonical.add(row.id);
    for (const alias of indexedSessionAliases(row)) {
      const owner = owners.get(alias);
      owners.set(alias, owner === undefined || owner === row.id ? row.id : null);
    }
  }
  for (const alias of owners.keys()) if (canonical.has(alias)) owners.set(alias, null);
  return owners;
}

export function retainCatalogAliases<Row extends CatalogAliasRow>(
  row: Row,
  owners: ReadonlyMap<string, string | null>,
): Row {
  if (!("indexedSessionId" in row) && !("indexedSessionIds" in row)) return row;
  const { indexedSessionId, indexedSessionIds, ...projected } = row;
  const owned = (alias: unknown): alias is string => isAlias(alias) && owners.get(alias) === row.id;
  const aliases = Array.isArray(indexedSessionIds) ? indexedSessionIds.filter(owned) : [];
  return {
    ...projected,
    ...(owned(indexedSessionId) && { indexedSessionId }),
    ...(aliases.length > 0 && { indexedSessionIds: aliases }),
  } as Row;
}
