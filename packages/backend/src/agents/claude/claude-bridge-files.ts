import { AUTO_STATE_LIMIT } from "./claude-bridge-schema";
import { CLAUDE_BRIDGE_CLI_VERSION, CLAUDE_BRIDGE_COMPATIBILITY } from "@agentkib/runtime-protocol";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";

export function privatePath(value: string, directory = false): void {
  if (!path.isAbsolute(value) || path.normalize(value) !== value)
    throw new Error("unsafe-Claude-bridge-path");
  for (let current = value; ; current = path.dirname(current)) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink())
      throw new Error("unsafe-Claude-bridge-path");
    if (path.dirname(current) === current) break;
  }
  if (directory) {
    mkdirSync(value, { recursive: true, mode: 0o700 });
    const stat = lstatSync(value);
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()))
      throw new Error("unsafe-Claude-bridge-owner");
    chmodSync(value, 0o700);
  }
}
export function privateJson(file: string, value: unknown, beforePublish?: () => void): void {
  privatePath(path.dirname(file), true);
  privatePath(file);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    beforePublish?.();
    renameSync(temporary, file);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Retain the write error. No cleanup runs after a successful atomic replacement.
    }
    throw error;
  }
}

export function readPrivateBridgeJson(file: string, maxBytes: number): unknown {
  privatePath(file);
  const stat = lstatSync(file);
  if (
    !stat.isFile() ||
    stat.size > maxBytes ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw new Error("unsafe-Claude-bridge-path");
  return JSON.parse(readFileSync(file, "utf8"));
}

export function writeBridgeDiscovery(
  file: string | undefined,
  socket: string | undefined,
  autoKey: string,
): void {
  if (!file || !socket) return;
  try {
    privateJson(file, { protocol: 1, socketPath: socket, autoKey });
  } catch {
    // Without discovery, terminals simply fall back to one-time codes.
  }
}

export function removeBridgeDiscovery(file: string | undefined, autoKey: string): void {
  if (!file) return;
  try {
    // Another AgentKib instance may own the file by now; remove only our own key.
    if (JSON.parse(readFileSync(file, "utf8"))?.autoKey === autoKey) rmSync(file, { force: true });
  } catch {
    /* Missing or foreign discovery files are left alone. */
  }
}
const uuid = z.string().uuid();
export const targetSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    nativeId: uuid,
    workspaceId: z.string().min(1),
    workspace: z.string().min(1),
    registeredWorkspace: z.string().min(1),
  })
  .strict();
export type ClaudeBridgeTarget = z.infer<typeof targetSchema>;
const bindingSchema = z
  .object({
    version: z.literal(1),
    bindingId: uuid,
    target: targetSchema,
    token: z.string().regex(/^[a-f0-9]{64}$/),
    revoked: z.boolean(),
    cliVersion: z.string().max(64).optional(),
    inflight: z
      .object({ requestId: uuid, commandId: uuid, turnId: uuid.nullable() })
      .strict()
      .nullable(),
  })
  .strict();
export type TerminalBridgeBinding = z.infer<typeof bindingSchema>;
export const bindingRegistrySchema = z
  .object({ version: z.literal(1), bindings: z.array(bindingSchema).max(64) })
  .strict();

export function writeTerminalBridgeCredential(
  file: string,
  socketPath: string | undefined,
  row: TerminalBridgeBinding,
): void {
  privateJson(file, {
    protocol: 1,
    socketPath,
    bindingId: row.bindingId,
    token: row.token,
    nativeId: row.target.nativeId,
    cwd: row.target.workspace,
    // Installations before B2 could contain only the pinned CLI. The oldest
    // supported plugin also checks its own version in this credential.
    cliVersion: row.cliVersion ?? CLAUDE_BRIDGE_CLI_VERSION,
    pluginVersion: CLAUDE_BRIDGE_COMPATIBILITY.minimumPluginVersion,
  });
}

export function saveTerminalBridgeAutoState(
  root: string,
  bindings: ReadonlyMap<string, TerminalBridgeBinding>,
  autoBindings: Set<string>,
  disabledWorkspaces: ReadonlySet<string>,
  declined: ReadonlySet<string>,
): void {
  const bound = new Set([...bindings.values()].map((row) => row.bindingId));
  for (const id of autoBindings) if (!bound.has(id)) autoBindings.delete(id);
  const recent = (values: ReadonlySet<string>) => [...values].slice(-AUTO_STATE_LIMIT);
  privateJson(path.join(root, "auto-v1.json"), {
    version: 1,
    disabledWorkspaces: recent(disabledWorkspaces),
    declined: recent(declined),
    autoBindings: [...autoBindings],
  });
}
