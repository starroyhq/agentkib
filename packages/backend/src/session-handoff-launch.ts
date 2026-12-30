import { readHandoff, handoffCheckpoint, handoffCommit } from "./handoff-work";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { Commands } from "./commands";
import { isReparseOrSymlink } from "./native-files";
import { canonicalize, pathIdentity } from "./paths";
import { validateSessionArchive } from "./session-archive";
import type { HandoffFileBridge, NativeHandoffExpectation } from "./sessions/handoff-provider";
import { getSessionProviderReader } from "./sessions/providers";
import type { BackendStore } from "./store";
import { withinLexical } from "./files";
import { markNativeImportLaunched, nativeImportLaunchInfo } from "./session-native-import-owner";
import { openClawInteractive } from "./openclaw-native-import";
import { requireUniqueContinuationWorkspace } from "./workspace-identity";
import {
  launchAccountTerminal,
  openTerminal,
  resolveTerminal,
  terminalName,
  type InteractiveCommand,
  type Terminal,
} from "./sessions/interactive-terminal";
import type { AccountLoginIntent } from "./sessions/account-blocking";

export { dshHandoffMessage } from "./agents/dsh/handoff-provider";

const agentSchema = z.enum([
  "codex",
  "claude-code",
  "antigravity",
  "cursor",
  "opencode",
  "open-claw",
  "hermes",
  "grok-build",
  "deepseek-harness",
  "devin",
]);
export const sessionHandoffLaunchRequest = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("native-import"),
    operation_id: z.string(),
    workspace_id: z.string(),
    target_agent: z.enum(["opencode", "open-claw", "hermes", "cursor", "deepseek-harness"]),
    plan_hash: z.string(),
    binding_id: z.string().uuid().optional(),
    capabilities: z.unknown().optional(),
  }),
  z.object({
    mode: z.literal("native-session"),
    workspace_id: z.string(),
    target_agent: agentSchema,
    target_session_id: z.string(),
    target_path: z.string(),
    archive_id: z.string().optional(),
    archive_hash: z.string().optional(),
    capabilities: z.unknown().optional(),
  }),
  z.object({
    mode: z.literal("handoff-file"),
    workspace_id: z.string(),
    filename: z.string(),
    target_agent: agentSchema,
    archive_id: z.string().optional(),
    archive_hash: z.string().optional(),
    capabilities: z.unknown().optional(),
  }),
]);

type LaunchRequest = z.infer<typeof sessionHandoffLaunchRequest>;
export interface PreparedHandoffLaunch {
  request: LaunchRequest;
  terminal: Terminal;
  command: InteractiveCommand;
  workspace: string;
  validateOwnership: () => void;
}

function readRegularFile(file: string, maxBytes: number): string {
  const metadata = lstatSync(file);
  if (!metadata.isFile() || isReparseOrSymlink(file, metadata))
    throw new Error("Continuation file is invalid");
  if (metadata.size > maxBytes) throw new Error("Continuation file exceeds its read limit");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > maxBytes)
      throw new Error("Continuation file exceeds its read limit");
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

export function verifyNativeSession(
  file: string,
  agent: string,
  expected?: NativeHandoffExpectation,
): void {
  const content = readRegularFile(file, 256 * 1024 * 1024);
  const readback = getSessionProviderReader(agent)?.handoff?.terminal?.native?.readback;
  if (readback?.kind === "text") return readback.verify(file, content, expected);
  const records = content
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  if (!records.length) throw new Error("Native session is empty");
  readback?.verify(records);
}

function validateNativePath(file: string, root: string): void {
  if (!path.isAbsolute(file) || !withinLexical(file, root) || path.extname(file) !== ".jsonl")
    throw new Error("Native session escapes the target Agent Home");
  const parts = process.platform === "win32" ? file.split(/[\\/]/) : file.split("/");
  if (parts.includes(".") || parts.includes(".."))
    throw new Error("Native session path contains an unsafe component");
  const canonicalRoot = canonicalize(root);
  let current = path.dirname(file);
  for (;;) {
    try {
      const metadata = lstatSync(current);
      if (isReparseOrSymlink(current, metadata) || !metadata.isDirectory())
        throw new Error("Native session directory is invalid");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (pathIdentity(current) === pathIdentity(canonicalRoot)) break;
    const parent = path.dirname(current);
    if (parent === current || !withinLexical(parent, canonicalRoot))
      throw new Error("Native session parent is invalid");
    current = parent;
  }
}

export function validateHandoffFile(workspace: string, filename: string): string {
  if (
    !filename ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("..") ||
    !(filename.endsWith(".md") || filename.endsWith(".json"))
  )
    throw new Error("handoff filename must be a Markdown or JSON basename");
  const project = canonicalize(workspace);
  const directory = path.join(project, ".agentkib", "handoffs");
  for (const folder of [path.join(project, ".agentkib"), directory]) {
    const metadata = lstatSync(folder);
    if (!metadata.isDirectory() || isReparseOrSymlink(folder, metadata))
      throw new Error("handoff directory is invalid");
  }
  const target = path.join(directory, filename);
  readRegularFile(target, 256 * 1024 * 1024);
  const resolvedDirectory = canonicalize(directory);
  const resolvedTarget = canonicalize(target);
  if (pathIdentity(path.dirname(resolvedTarget)) !== pathIdentity(resolvedDirectory))
    throw new Error("handoff file escapes its managed directory");
  return resolvedTarget;
}

async function validateArchive(request: LaunchRequest, dataDir: string): Promise<void> {
  if (request.mode === "native-import") return;
  if (Boolean(request.archive_id) !== Boolean(request.archive_hash))
    throw new Error("Session archive launch metadata is incomplete");
  if (!request.archive_id || !request.archive_hash) return;
  const manifest = await readHandoff(
    "validate-archive",
    [dataDir, request.workspace_id, request.archive_id],
    () => validateSessionArchive(dataDir, request.workspace_id, request.archive_id!),
  );
  if (manifest.document_sha256 !== request.archive_hash)
    throw new Error("Session archive hash does not match its launch request");
}

export async function prepareHandoffLaunch(
  value: unknown,
  store: BackendStore,
  commands: Commands,
  environment: NodeJS.ProcessEnv,
  dataDir?: string,
): Promise<PreparedHandoffLaunch> {
  const request = sessionHandoffLaunchRequest.parse(value);
  const identity = requireUniqueContinuationWorkspace(store, request.workspace_id);
  if (identity.archiveWorkspaceId !== request.workspace_id)
    throw new Error("Handoff operation workspace identity changed");
  const workspace = identity.project;
  const validateOwnership = () => {
    handoffCheckpoint();
    const current = requireUniqueContinuationWorkspace(store, request.workspace_id, workspace);
    if (
      current.registeredId !== identity.registeredId ||
      current.archiveWorkspaceId !== request.workspace_id
    )
      throw new Error("Handoff workspace changed before launch");
  };
  const terminal = await resolveTerminal(commands, environment);
  validateOwnership();
  if (request.mode === "native-import") {
    if (!dataDir) throw new Error("Native import data directory is unavailable");
    const imported = await nativeImportLaunchInfo(
      dataDir,
      request,
      commands,
      environment,
      validateOwnership,
    );
    if (
      imported.plan.workspace !== workspace ||
      imported.plan.target_agent !== request.target_agent
    )
      throw new Error("Native import workspace or target mismatch");
    const restored = { ...environment };
    for (const [key, value] of Object.entries(imported.environment)) {
      if (value === null) delete restored[key];
      else restored[key] = value;
    }
    const command =
      request.target_agent === "open-claw"
        ? openClawInteractive(
            {
              openclaw: imported.plan.openclaw,
              target_session_id: imported.targetSessionId,
              executable: imported.plan.executable,
              workspace,
              environment: imported.plan.environment,
            },
            environment,
          )
        : {
            executable: imported.plan.executable,
            arguments:
              request.target_agent === "hermes"
                ? ["--profile", imported.plan.target_profile!, "--resume", imported.targetSessionId]
                : [
                    "--session",
                    imported.targetSessionId,
                    "--model",
                    `${imported.plan.model!.provider_id}/${imported.plan.model!.model_id}`,
                  ],
            cwd: workspace,
            env: restored,
          };
    return {
      request,
      terminal,
      command: { ...command, environment: imported.environment },
      workspace,
      validateOwnership,
    };
  }
  const provider = getSessionProviderReader(request.target_agent)?.handoff?.terminal;
  const argumentsFor =
    request.mode === "native-session" ? provider?.native?.arguments : provider?.fileArguments;
  if (!provider || !argumentsFor)
    throw new Error("target Agent does not support interactive continuation");
  const cli = provider.executable(environment);
  if (!cli || !path.isAbsolute(cli)) throw new Error(`${provider.cliName} CLI is not available`);
  const args = argumentsFor(
    request.mode === "native-session" ? request.target_session_id : request.filename,
    workspace,
  );
  const command = { executable: cli, arguments: args, cwd: workspace };
  for (const value of [command.executable, ...command.arguments, command.cwd])
    if (/[\0\r\n]/.test(value))
      throw new Error("interactive command contains an unsafe control character");
  validateOwnership();
  return { request, terminal, command, workspace, validateOwnership };
}

/** Starts a DSH session for a handoff in the running DSH. */
export type DshHandoffLauncher = HandoffFileBridge;

/**
 * Continues a written handoff file in a new DSH session, which AgentKib then opens; DSH has no
 * terminal command to start one with. Trying again reuses the session the first try started.
 */
export async function launchDshHandoff(
  value: unknown,
  store: BackendStore,
  dsh: DshHandoffLauncher | undefined,
): Promise<{ target_agent: "deepseek-harness"; session_id: string }> {
  const request = sessionHandoffLaunchRequest.parse(value);
  const targetAgent = request.target_agent;
  if (request.mode !== "handoff-file" || targetAgent !== "deepseek-harness")
    throw new Error("target Agent does not support interactive continuation");
  const launch = getSessionProviderReader(targetAgent)?.handoff?.fileBridge;
  if (!launch) throw new Error("target Agent does not support interactive continuation");
  // An archive is read through AgentKib's MCP tools, which DSH is not set up with.
  if (request.archive_id) throw new Error("target Agent does not support windowed continuation");
  const identity = requireUniqueContinuationWorkspace(store, request.workspace_id);
  if (identity.archiveWorkspaceId !== request.workspace_id)
    throw new Error("Handoff operation workspace identity changed");
  await readHandoff("validate-handoff-file", [identity.project, request.filename], () =>
    validateHandoffFile(identity.project, request.filename),
  );
  if (!dsh) throw new Error("dsh-runtime-offline");
  return handoffCommit(async () => {
    const { sessionId } = await launch(dsh, {
      archiveWorkspaceId: request.workspace_id,
      workspaceId: identity.registeredId,
      filename: request.filename,
    });
    return { target_agent: targetAgent, session_id: sessionId };
  });
}

export async function launchPreparedHandoff(
  prepared: PreparedHandoffLaunch,
  dataDir: string,
  env: NodeJS.ProcessEnv,
): Promise<{ target_agent: string; terminal: string }> {
  const { request, workspace, command, terminal, validateOwnership } = prepared;
  validateOwnership();
  if (request.mode === "handoff-file")
    await readHandoff("validate-handoff-file", [workspace, request.filename], () =>
      validateHandoffFile(workspace, request.filename),
    );
  else if (request.mode === "native-session") {
    const native = getSessionProviderReader(request.target_agent)?.handoff?.terminal?.native;
    if (!native) throw new Error("target Agent does not support native continuation");
    const root = native.root(env);
    validateNativePath(request.target_path, root);
    if (!path.basename(request.target_path).includes(request.target_session_id))
      throw new Error("Native session ID does not match its file");
    const expected =
      native.readback.kind === "text"
        ? native.readback.expectation(root, workspace, request.target_session_id, env)
        : undefined;
    await readHandoff(
      "validate-native-session",
      [request.target_path, request.target_agent, expected],
      () => verifyNativeSession(request.target_path, request.target_agent, expected),
    );
  }
  await validateArchive(request, dataDir);
  validateOwnership();
  return handoffCommit(async () => {
    validateOwnership();
    const folder = await openTerminal(terminal, command, env);
    try {
      if (request.mode === "native-import")
        await markNativeImportLaunched(dataDir, request, terminalName(terminal), validateOwnership);
      return { target_agent: request.target_agent, terminal: terminalName(terminal) };
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
  });
}

/**
 * Runs one of Devin CLI's own interactive commands in a terminal for the person to complete:
 * `devin auth login`, which stores the CLI's login itself, or `devin` in a workspace, which asks
 * whether to trust it. AgentKib only starts the command; it never sees what is typed.
 */
export async function launchDevinTerminal(
  action: "login" | "trust",
  executable: string,
  cwd: string,
  commands: Commands,
  env: NodeJS.ProcessEnv,
  loginIntent?: AccountLoginIntent,
): Promise<{ terminal: string }> {
  return launchAccountTerminal(
    commands,
    env,
    () => ({
      executable,
      arguments: action === "login" ? ["auth", "login"] : [],
      cwd,
      // A CLI under an ACP host ignores its own login; this terminal has no such host.
      environment: { ACP_BACKEND: null },
    }),
    undefined,
    loginIntent,
  );
}

/** Starts the official login for the configuration directory selected by the host. */
export async function launchClaudeLoginTerminal(
  executable: string,
  configDirectory: string | null,
  cwd: string,
  commands: Commands,
  env: NodeJS.ProcessEnv,
  check?: () => void,
  loginIntent?: AccountLoginIntent,
): Promise<{ terminal: string }> {
  return launchAccountTerminal(
    commands,
    env,
    () => {
      check?.();
      return {
        executable,
        arguments: ["auth", "login"],
        cwd,
        environment: { CLAUDE_CONFIG_DIR: configDirectory },
      };
    },
    undefined,
    loginIntent,
  );
}
