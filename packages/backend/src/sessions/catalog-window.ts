import { catalogAliasOwners, isCatalogAliasRow, retainCatalogAliases } from "./catalog-aliases";

const MAX_ROWS_PER_WORKSPACE = 128;
const MAX_ROWS = 768;
// Reserve room under the 4 MiB transports for workspace metadata and host-added fields.
const MAX_SESSION_BYTES = 2 * 1024 * 1024;

const active = new Set(["running", "starting", "awaiting-approval", "waiting-input"]);

/** Keep visible orchestration and pinned rows ahead of ordinary history and auxiliary sessions. */
function priority(row: Record<string, unknown>): number {
  const continuation = row.continuation;
  if (
    row.orchestration ||
    row.orchestrationDeleteProtected === true ||
    row.pinned === true ||
    row.externalTurn ||
    (continuation &&
      typeof continuation === "object" &&
      "status" in continuation &&
      typeof continuation.status === "string" &&
      active.has(continuation.status))
  )
    return 0;
  return row.origin === "auxiliary" ? 2 : 1;
}

export function recentCatalogRows<Row>(rows: Row[]): Row[] {
  const ranked = rows.map((row, index) => {
    const fields: Record<string, unknown> = isCatalogAliasRow(row) ? row : {};
    const date = fields.updated_at ?? fields.created_at;
    return {
      index,
      workspace: fields.workspace_id,
      priority: priority(fields),
      recency: (typeof date === "string" && Date.parse(date)) || 0,
    };
  });
  ranked.sort((a, b) => a.priority - b.priority || b.recency - a.recency || a.index - b.index);

  const selected = new Set<number>();
  const workspaceCounts = new Map<unknown, number>();
  let bytes = 0;
  for (const { index, workspace } of ranked) {
    const count = workspaceCounts.get(workspace) ?? 0;
    if (count >= MAX_ROWS_PER_WORKSPACE) continue;
    const rowBytes = Buffer.byteLength(JSON.stringify(rows[index]) ?? "null") + 1;
    if (bytes + rowBytes > MAX_SESSION_BYTES) continue;
    selected.add(index);
    workspaceCounts.set(workspace, count + 1);
    bytes += rowBytes;
    if (selected.size === MAX_ROWS) break;
  }
  if (selected.size === rows.length) return rows;

  // An omitted row must not make an ambiguous alias look unique to the client.
  const aliases = catalogAliasOwners(rows);
  return rows
    .filter((_, index) => selected.has(index))
    .map((row) => (isCatalogAliasRow(row) ? retainCatalogAliases(row, aliases) : row));
}
