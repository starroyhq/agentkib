import path from "node:path";
import { statSync } from "node:fs";
import {
  commandEnvironment,
  commandFileNames,
  commandSearchDirectories,
  resolveCommand,
  resolveCommands,
} from "../../command-resolution";
import { canonicalize, pathIdentity } from "../../paths";

/**
 * Where the Codex desktop app keeps the CLI it runs, inside its bundle. ChatGPT.app 26.1106
 * ships `Contents/Resources/codex-cli/bin/codex`, a launcher for the `CodexCLI.app` beside
 * it; standalone Codex.app builds kept a single `Contents/Resources/codex`.
 */
const DESKTOP_CLIS = [
  "ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
  "Codex.app/Contents/Resources/codex-cli/bin/codex",
  "Codex.app/Contents/Resources/codex",
];

function executableFile(file: string): boolean {
  try {
    const info = statSync(file);
    return info.isFile() && (info.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** Folders macOS installs apps into: the system one, then the user's own. */
export function applicationDirectories(environment: NodeJS.ProcessEnv): string[] {
  return [
    "/Applications",
    ...(environment.HOME ? [path.join(environment.HOME, "Applications")] : []),
  ];
}

/** The CLIs the Codex desktop app ships on this Mac; none elsewhere. */
export function codexDesktopExecutables(
  environment: NodeJS.ProcessEnv,
  directories = applicationDirectories(environment),
): string[] {
  if (process.platform !== "darwin") return [];
  return directories
    .flatMap((directory) => DESKTOP_CLIS.map((file) => path.join(directory, file)))
    .filter(executableFile);
}

/**
 * Every Codex CLI AgentKib may run, in the order it tries them: the one PATH finds, other
 * installs in the usual places, then the copies the desktop app ships. The first that can
 * write is used, so an old or missing CLI on PATH no longer leaves Codex sessions read-only
 * while the desktop app has a current one.
 */
export function codexExecutables(environment: NodeJS.ProcessEnv): string[] {
  const seen = new Set<string>();
  return [...resolveCommands("codex", environment), ...codexDesktopExecutables(environment)].filter(
    (file) => {
      const identity = pathIdentity(file);
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    },
  );
}

/** A version search also depends on possible winners that did not exist at observation time. */
export function codexExecutableLookup(environment: NodeJS.ProcessEnv) {
  const names = commandFileNames("codex", environment);
  const entries = commandSearchDirectories(environment).flatMap((root) =>
    names.map((name) => path.resolve(root, name)),
  );
  if (process.platform === "darwin")
    for (const directory of applicationDirectories(environment))
      entries.push(...DESKTOP_CLIS.map((file) => path.resolve(directory, file)));
  return entries;
}

/** On Linux a new Node installation can add a lookup location absent from the initial PATH. */
export function codexDynamicLookupRoot(environment: NodeJS.ProcessEnv) {
  const home = commandEnvironment(environment, "HOME");
  return process.platform === "linux" && home !== undefined
    ? [path.resolve(home, ".nvm/versions/node")]
    : [];
}

/** The installed desktop launcher can stay unchanged while its bundled binary is replaced. */
export function codexBundledExecutableEntries(candidates: readonly string[]): string[] {
  if (process.platform !== "darwin") return [];
  return candidates.flatMap((entry) => {
    try {
      const executable = canonicalize(entry);
      return executable.endsWith("/codex-cli/bin/codex")
        ? [path.resolve(path.dirname(executable), "../CodexCLI.app/Contents/MacOS/codex")]
        : [];
    } catch {
      return [];
    }
  });
}

/**
 * A Codex CLI for reads, which any version serves, without running anything: the one PATH
 * finds, else the desktop app's.
 */
export function codexExecutable(environment: NodeJS.ProcessEnv): string | null {
  return resolveCommand("codex", environment) ?? codexDesktopExecutables(environment)[0] ?? null;
}

// Revalidate lookup locations before the next five-second native observation.
// Use monotonic time so a clock adjustment cannot extend the reuse window.
const READ_PROBE_INTERVAL_MS = 1_000;
const commandEnvironmentKeys = [
  "PATH",
  "HOME",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_DATA_HOME",
  "PNPM_HOME",
  "NVM_BIN",
  "ASDF_DATA_DIR",
  "MISE_DATA_DIR",
  "npm_config_prefix",
];

function fileStamp(file: string): string {
  const info = statSync(file, { bigint: true, throwIfNoEntry: false });
  return info
    ? `${info.dev}:${info.ino}:${info.mode}:${info.birthtimeNs}:${info.ctimeNs}:${info.mtimeNs}`
    : "-";
}

function readLookupStamp(environment: NodeJS.ProcessEnv): string {
  const roots = [
    ...new Set(commandSearchDirectories(environment).map((root) => path.resolve(root))),
  ];
  const names = commandFileNames("codex", environment);
  const paths = roots.flatMap((root) => [root, ...names.map((name) => path.join(root, name))]);
  if (process.platform === "darwin") {
    for (const root of applicationDirectories(environment))
      paths.push(root, ...DESKTOP_CLIS.map((file) => path.join(root, file)));
  }
  // Include the candidate files as well as directories: chmod and a changed
  // symlink target can change the winner without changing the directory entry.
  return JSON.stringify(
    paths.map((file) => {
      try {
        return [file, fileStamp(file)];
      } catch {
        return [file, "?"];
      }
    }),
  );
}

type ReadLookup = { key: string; stamp: string; until: number; value: string | null };
const readLookups = new WeakMap<NodeJS.ProcessEnv, ReadLookup>();

/** Fast lookup for read projections only. Process startup uses the original resolver. */
export function cachedCodexReadExecutable(environment: NodeJS.ProcessEnv): string | null {
  const key = JSON.stringify([
    process.cwd(),
    ...commandEnvironmentKeys.map((name) => commandEnvironment(environment, name)),
  ]);
  const now = performance.now();
  const cached = readLookups.get(environment);
  if (cached?.key === key && now < cached.until) return cached.value;
  const stamp = readLookupStamp(environment);
  const value =
    cached?.key === key && cached.stamp === stamp ? cached.value : codexExecutable(environment);
  readLookups.set(environment, { key, stamp, until: now + READ_PROBE_INTERVAL_MS, value });
  return value;
}
