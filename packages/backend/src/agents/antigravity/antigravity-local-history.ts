import { AntigravityLocalStore, type AntigravityLocalRecord } from "./antigravity-local-store";
import { pathIdentity } from "../../paths";
import { readEventDocument, type DocumentSource } from "../../session-document-providers";
import { ANTIGRAVITY_ACP_DISABLED } from "./acp-enabled";
import { readAntigravityCliDirectory } from "./cli-directory";
import { readCliDocument, readCliEvents, type CliHistorySource } from "./shared-local-history";

export const PREFIX = "antigravity-local-v1-";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function antigravityLocalRef(surface: "app" | "ide", id: string): string {
  return `${PREFIX}${surface}-${id.toLowerCase()}`;
}
export function parseRef(ref: string) {
  const match =
    /^antigravity-local-v1-(app|ide)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(
      ref,
    );
  if (!match) throw new Error("Invalid Antigravity local reference");
  return { surface: match[1] as "app" | "ide", id: match[2]! };
}
/** Prefer more recent local metadata, then App when migration left equivalent copies. */
export function preferLocalRecord(
  record: AntigravityLocalRecord,
  previous?: AntigravityLocalRecord,
) {
  if (!previous) return true;
  const at = record.updated_at ? Date.parse(record.updated_at) : 0;
  const previousAt = previous.updated_at ? Date.parse(previous.updated_at) : 0;
  return at > previousAt || (at === previousAt && record.surface === "app");
}

/** Read-only access to Antigravity's local sources. */
export class AntigravityLocalHistory {
  readonly #local: AntigravityLocalStore;

  constructor(env: NodeJS.ProcessEnv) {
    this.#local = new AntigravityLocalStore(env);
  }

  async records(workspace: string, id?: string, includeCli = false) {
    const listing = this.#local.list(workspace, id);
    return {
      ...listing,
      issues: listing.issues ?? [],
      ...(includeCli && { cli: await readAntigravityCliDirectory(this.#local, workspace) }),
    };
  }

  async cliEvents(input: CliHistorySource, cursor: string | null, limit: number) {
    return readCliEvents(input, cursor, limit);
  }

  cliDocument(input: CliHistorySource, source: DocumentSource) {
    return readCliDocument(input, source);
  }

  async #resolveRecord(ref: string, workspace: string, acpEnabled: boolean) {
    const prefixed = ref.startsWith(PREFIX);
    if (!prefixed && !UUID.test(ref)) throw new Error(ANTIGRAVITY_ACP_DISABLED);
    const identity = prefixed ? parseRef(ref) : { id: ref.toLowerCase(), surface: undefined };
    let record: AntigravityLocalRecord | undefined;
    for (const candidate of (await this.records(workspace, identity.id)).records) {
      if (
        candidate.id === identity.id &&
        (!acpEnabled || candidate.surface === identity.surface) &&
        preferLocalRecord(candidate, record)
      )
        record = candidate;
    }
    if (!record)
      throw new Error(
        prefixed ? "Antigravity local session workspace changed" : ANTIGRAVITY_ACP_DISABLED,
      );
    return record;
  }
  /**
   * The local read still finds this record in this workspace and has no readable body for it,
   * and nothing failed in the sources it depends on: its own surface, and the other surface
   * when that one's summary proved the workspace. A failure in an unrelated surface does not
   * hide an otherwise proven title-only record.
   */
  #titleOnly(record: AntigravityLocalRecord, workspace: string) {
    const listing = this.#local.list(workspace, record.id);
    const workspaceKey = pathIdentity(workspace);
    const found = listing.records.find(
      (value) =>
        value.surface === record.surface &&
        value.id === record.id &&
        pathIdentity(value.workspace) === workspaceKey,
    );
    if (found?.availability !== "metadata-only") return false;
    const sources = new Set([found.surface, found.evidenceSurface]);
    return !listing.issues?.some((issue) => !issue.surface || sources.has(issue.surface));
  }
  /** Local pages; a session with only its title left reads as empty rather than failing. */
  #localEvents(
    record: AntigravityLocalRecord,
    workspace: string,
    cursor: string | null,
    limit: number,
  ) {
    if (!cursor && this.#titleOnly(record, workspace))
      return { events: [], next_cursor: null, warnings: [] };
    return this.#local.events(record.surface, record.id, workspace, cursor, limit);
  }
  async readDocument(ref: string, source: DocumentSource, workspace?: string) {
    if (!workspace) throw new Error("Antigravity local workspace is required");
    const record = await this.#resolveRecord(ref, workspace, false);
    return readEventDocument(source, async (cursor, count) =>
      this.#localEvents(record, workspace, cursor, count),
    );
  }

  async readEvents(
    ref: string,
    cursor: string | null,
    limit: number,
    workspace: string | undefined,
    acpEnabled: boolean,
  ) {
    if (!workspace) throw new Error("Antigravity local workspace is required");
    const record = await this.#resolveRecord(ref, workspace, acpEnabled);
    return this.#localEvents(record, workspace, cursor, limit);
  }
}
