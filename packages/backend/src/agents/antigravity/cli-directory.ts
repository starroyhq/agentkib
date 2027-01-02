import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import path from "node:path";
import { pathIdentity } from "../../paths";
import type { NativeSession } from "../../session-store";
import type { SessionListingIssue } from "../../sessions/history-provider";
import { timestamp } from "../../timestamps";
import {
  ANTIGRAVITY_NATIVE_ID_PATTERN,
  AntigravityTrajectoryScanLimit,
  MAX_METADATA,
  MAX_RECORDS,
  MAX_TOTAL,
  databaseWorkspaces,
  openHistoryDatabase,
  trajectoryDirectoryState,
  type AntigravityLocalStore,
} from "./antigravity-local-store";

type CliDirectory = {
  sessions: NativeSession[];
  issues: SessionListingIssue[];
  /** A missing trajectory can still leave a native ID reserved by its summary. */
  claimedIds: Set<string>;
  state: "absent" | "complete" | "not-scanned" | "list-partial" | "list-failed";
};

function directoryVersion(root: string) {
  const directory = path.join(root, "conversations");
  try {
    return trajectoryDirectoryState(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** A summary supplies labels and ownership only. The detail reader must prove the file again. */
export async function readAntigravityCliDirectory(
  local: AntigravityLocalStore,
  workspace: string,
): Promise<CliDirectory> {
  const claimedIds = new Set<string>();
  const issues: SessionListingIssue[] = [];
  const sessions = new Map<string, NativeSession>();
  const missing = (): CliDirectory => ({
    sessions: [],
    issues,
    claimedIds,
    state: claimedIds.size ? "not-scanned" : "absent",
  });
  try {
    const root = local.cliRoot();
    if (!root) return missing();
    const version = directoryVersion(root);
    const files = await local.cliTrajectorySnapshot();
    const identities = new Set<string>();
    const ambiguous = new Set<string>();
    for (const [id, file] of files) {
      claimedIds.add(id);
      if (file?.cliDatabaseIdentity) {
        if (identities.has(file.cliDatabaseIdentity)) ambiguous.add(file.cliDatabaseIdentity);
        identities.add(file.cliDatabaseIdentity);
      }
    }
    const source = openHistoryDatabase(root);
    if (!source) return missing();
    const seen = new Set<string>();
    let pending = false;
    const project = pathIdentity(workspace);
    try {
      const columns = new Set(
        source.db
          .prepare("PRAGMA table_info(conversation_summaries)")
          .all()
          .map((row) => row.name),
      );
      const rows = source.db
        .prepare(
          `SELECT substr(conversation_id,1,37) AS id,
          substr(CAST(workspace_uris AS BLOB),1,${MAX_METADATA + 1}) AS workspace_uris,
          ${columns.has("title") ? "substr(title,1,512)" : "NULL"} AS title,
          ${columns.has("last_modified_time") ? "substr(last_modified_time,1,64)" : "NULL"} AS modified
        FROM conversation_summaries LIMIT ${MAX_RECORDS + 1}`,
        )
        .iterate();
      let bytes = 0,
        count = 0;
      for (const row of rows) {
        const value = row.workspace_uris;
        bytes += value instanceof Uint8Array ? value.byteLength : 0;
        // Stopping early could miss another summary claiming the same native identity.
        if (++count > MAX_RECORDS || bytes > MAX_TOTAL) throw new AntigravityTrajectoryScanLimit();
        const id =
          typeof row.id === "string" && ANTIGRAVITY_NATIVE_ID_PATTERN.test(row.id)
            ? row.id.toLowerCase()
            : undefined;
        const duplicate = id !== undefined && seen.has(id);
        if (id) {
          seen.add(id);
          claimedIds.add(id);
        }
        const previous = id !== undefined && duplicate && sessions.delete(id);
        let directories: string[];
        let strict = true;
        try {
          directories = databaseWorkspaces(row, true);
        } catch {
          // A malformed multi-URI row may still identify the affected workspace.
          // Its contents must never grant access.
          strict = false;
          try {
            directories = databaseWorkspaces(row);
          } catch {
            directories = [];
          }
        }
        if (
          !previous &&
          directories.length &&
          !directories.some((cwd) => pathIdentity(cwd) === project)
        )
          continue;
        if (!strict || !id || duplicate || directories.length !== 1) {
          if (!directories.length && id && files.has(id)) pending = true;
          issues.push({
            code: REMOTE_ERROR_CODES.antigravityDatabaseRecord,
            scope: previous || directories.length ? "workspace" : "unattributed",
            id,
          });
          continue;
        }
        const initial = files.get(id);
        try {
          const current = local.trajectoryVersion(id);
          if (
            !initial?.cliDatabaseIdentity ||
            ambiguous.has(initial.cliDatabaseIdentity) ||
            initial.cliDatabaseIdentity !== current.cliDatabaseIdentity ||
            initial.cli !== current.cli ||
            current.appIde !== null
          )
            throw new Error("session-unavailable");
        } catch {
          issues.push({
            code: REMOTE_ERROR_CODES.antigravityTrajectoryRecord,
            scope: "workspace",
            id,
          });
          continue;
        }
        sessions.set(id, {
          native_ref: id,
          agent: "antigravity",
          title: typeof row.title === "string" ? row.title : null,
          origin: "interactive",
          created_at: null,
          updated_at: timestamp(row.modified, true),
          message_count: null,
          git_branch: null,
          archived: false,
          sidechain: false,
          cwd: workspace,
          availability: "readable",
        });
      }
      source.verify(true);
      if (local.cliRoot() !== root || directoryVersion(root) !== version)
        throw new Error(REMOTE_ERROR_CODES.historySourceChanged);
    } finally {
      source.db.close();
    }
    // A new trajectory can precede its summary. Never assign it a guessed workspace.
    pending ||= [...files.keys()].some((id) => !seen.has(id));
    return {
      sessions: [...sessions.values()],
      issues,
      claimedIds,
      state: issues.some((issue) => issue.scope !== "unattributed")
        ? "list-partial"
        : pending
          ? "not-scanned"
          : "complete",
    };
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === REMOTE_ERROR_CODES.operationBusy ||
        error.message === REMOTE_ERROR_CODES.historySourceChanged)
    )
      return { sessions: [], claimedIds, issues: [], state: "not-scanned" };
    const code =
      error instanceof AntigravityTrajectoryScanLimit
        ? REMOTE_ERROR_CODES.antigravityLocalLimit
        : REMOTE_ERROR_CODES.antigravityDatabaseSource;
    return { sessions: [], claimedIds, issues: [{ code, scope: "source" }], state: "list-failed" };
  }
}
