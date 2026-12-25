import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { canonicalize, pathIdentity } from "../../paths";
import { within } from "../../files";
import { beginReadDeliveryDirectoryRelations } from "../../sessions/read-delivery-directory-relations";
import { captureReadDeliveryDirectoryRelations } from "../../sessions/read-delivery-observation";
import type { ManagedRecord } from "./managed-records";

export function physicalCodexExecutionDirectory(value: string | undefined) {
  if (!value || !path.isAbsolute(value))
    throw new HostReadRefusal(REMOTE_ERROR_CODES.codexSessionDirectoryUnverified, "ineligible");
  try {
    const cwd = canonicalize(value);
    if (!statSync(cwd).isDirectory())
      throw new HostReadRefusal(REMOTE_ERROR_CODES.codexSessionDirectoryNotDirectory, "ineligible");
    return cwd;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR")
      throw new HostReadRefusal(REMOTE_ERROR_CODES.codexSessionDirectoryMissing, "ineligible");
    if (code === "EACCES" || code === "EPERM")
      throw new HostReadRefusal("codex-session-directory-unavailable", "ineligible");
    throw error;
  }
}

export function checkedCodexExecutionDirectory(
  value: string | undefined,
  environment: NodeJS.ProcessEnv,
  observeSafety = false,
) {
  const cwd = physicalCodexExecutionDirectory(value);
  const userHomes = [homedir(), environment.HOME, environment.USERPROFILE].filter(
    (home): home is string => typeof home === "string" && path.isAbsolute(home),
  );
  const root = path.parse(cwd).root;
  let unsafe: boolean;
  if (observeSafety) {
    const relations = beginReadDeliveryDirectoryRelations();
    const matchesHome = (home: string) => {
      const relation = relations.compare("execution-directory-is-user-home", value ?? cwd, home);
      if (relation.left.state !== "directory" || relation.left.canonical !== cwd)
        throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
      return relation.matches;
    };
    unsafe = matchesHome(root) || userHomes.some(matchesHome);
    captureReadDeliveryDirectoryRelations({ proof: relations.proof(), current: () => true });
  } else {
    unsafe = [root, ...userHomes].some((home) => pathIdentity(cwd) === pathIdentity(home));
  }
  if (unsafe)
    throw new HostReadRefusal(REMOTE_ERROR_CODES.codexSessionDirectoryUnsafe, "ineligible");
  return cwd;
}

export function checkedCodexManagedHome(entry: () => string, recorded: string): string {
  let home: string;
  try {
    home = canonicalize(entry());
  } catch {
    throw new HostReadRefusal(REMOTE_ERROR_CODES.codexHomeUnavailable);
  }
  let recordedHome: string;
  try {
    recordedHome = canonicalize(recorded);
  } catch {
    throw new HostReadRefusal(REMOTE_ERROR_CODES.codexHomeChanged);
  }
  if (pathIdentity(home) !== pathIdentity(recordedHome))
    throw new HostReadRefusal(REMOTE_ERROR_CODES.codexHomeChanged);
  return home;
}

export function managedCodexExecutionDirectory(
  record: ManagedRecord,
  context: {
    workspacePath(id: string): string;
    indexedDirectory(id: string): { id: string; cwd: string } | undefined;
    environment: NodeJS.ProcessEnv;
  },
  observeEntry?: (entry: string | undefined) => void,
  observeSafety = false,
): string {
  const workspace = canonicalize(context.workspacePath(record.workspace_id));
  if (pathIdentity(workspace) !== pathIdentity(canonicalize(record.workspace)))
    throw new HostReadRefusal("session-workspace-mismatch", "workspace-mismatch");
  let entry = record.cwd;
  if (entry === undefined && record.native_id) {
    // Old ledger rows require proof of the native directory, even inside the registered root.
    const identity = context.indexedDirectory(record.native_id);
    if (!identity || identity.id !== record.native_id.toLowerCase())
      throw new HostReadRefusal(REMOTE_ERROR_CODES.codexSessionDirectoryUnverified, "ineligible");
    entry = identity.cwd;
  } else if (entry === undefined && !record.adopted) {
    entry = record.workspace;
  }
  observeEntry?.(entry);
  const cwd = checkedCodexExecutionDirectory(entry, context.environment, observeSafety);
  if (!within(cwd, workspace))
    throw new HostReadRefusal(REMOTE_ERROR_CODES.codexContextOutsideWorkspace, "ineligible");
  record.cwd = cwd;
  return cwd;
}
