import { isDeepStrictEqual } from "node:util";
import { pathIdentity } from "../../paths";
import type { NativeCatalogListing } from "../../sessions/history-provider";
import type { Row } from "../../sql";
import { CodexSessionOwnership } from "./codex-session-ownership";
import { CodexSessions } from "./codex-sessions";

export const CODEX_CATALOG_SWEEP_INTERVAL_MS = 5_000;
// At a five-second cadence the 6,105-row fixture takes at most 240 seconds.
// This slice executes on the read worker. Busy or suspended hosts can take longer.
const SWEEP_ROWS = 128;

export type CatalogWorkspace = { id: string; root: string };
type Snapshot = {
  databases: string[];
  roots: CatalogWorkspace[];
  rows: Map<string, Row>;
  ownership: CodexSessionOwnership;
};
export type CodexCatalogObservationInput = {
  generation: string;
  environment: NodeJS.ProcessEnv;
  workspaces: CatalogWorkspace[];
  sweep: boolean;
};
export type CodexCatalogObservationResult = NativeCatalogListing & {
  /** Only delta listings include already resolved workspace roots. */
  placement?: {
    roots: CatalogWorkspace[];
    directories: Map<string, string>;
  };
};
export class CodexCatalogObservation {
  #previous?: Snapshot;
  #sweepAfter = "";

  constructor(private readonly reader: CodexSessions) {}

  read(input: CodexCatalogObservationInput): CodexCatalogObservationResult {
    const previous = this.#previous;
    // A failed read cannot be used as a baseline for the next delta.
    this.#previous = undefined;
    const { databases, rows, incomplete } = this.reader.catalogThreadRows();
    const ownership = new CodexSessionOwnership(this.reader.home(), this.reader.environment);
    const roots =
      !previous || input.sweep
        ? input.workspaces.map(({ id, root }) => ({ id, root: pathIdentity(root) }))
        : previous.roots;
    const full =
      !previous ||
      incomplete ||
      !isDeepStrictEqual(previous.databases, databases) ||
      !isDeepStrictEqual(previous.roots, roots);
    const changed = new Map<string, Row>();
    const deleted: string[] = [];
    if (full) this.#sweepAfter = "";
    else {
      const sweep = input.sweep ? this.#sweep(rows) : new Set<string>();
      for (const [id, row] of rows) {
        const prior = previous.rows.get(id);
        if (
          !prior ||
          !sameThread(prior, row) ||
          previous.ownership.membership(id) !== ownership.membership(id) ||
          sweep.has(id)
        )
          changed.set(id, row);
      }
      for (const id of previous.rows.keys()) if (!rows.has(id)) deleted.push(id);
    }
    const directories = new Map<string, string>();
    const sessions = this.reader
      .catalogThreadSources(full ? rows.values() : changed.values(), ownership)
      .map(({ session, cwd, collection }) => {
        if (!full && !collection) directories.set(cwd, ownership.identity(cwd));
        return { ...session, cwd, collection };
      });
    if (!incomplete) this.#previous = { databases, roots, rows, ownership };
    return {
      sessions,
      incomplete,
      ...(full
        ? {}
        : { nativeRefs: [...changed.keys(), ...deleted], placement: { roots, directories } }),
    };
  }

  #sweep(rows: Map<string, Row>): Set<string> {
    const tail = [...rows.keys()].filter((id) => id > this.#sweepAfter).sort();
    const slice = tail.slice(0, SWEEP_ROWS);
    this.#sweepAfter = tail.length > SWEEP_ROWS ? slice[SWEEP_ROWS - 1]! : "";
    return new Set(slice);
  }
}

function sameThread(prior: Row, current: Row): boolean {
  // Include every selected SQLite scalar, including title, timestamps, raw rollout,
  // cwd, collection project, origin and parent/fork metadata.
  for (const field in current) if (prior[field] !== current[field]) return false;
  return true;
}
