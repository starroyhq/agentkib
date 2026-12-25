import { createHash } from "node:crypto";
import { posix as path } from "node:path";
import { OpenCodeBindingError } from "./binding-errors";

export interface OpenCodeConfigurationReader {
  // Supplied by the caller for the selected library. Static observation never opens SQLite.
  readonly noActiveOrganization?: boolean;
  readonly username?: string;
  observe(file: string): { kind: "file" | "directory"; identity: string } | null;
  read(file: string, maxBytes: number): { identity: string; bytes: Uint8Array } | null;
}

export interface OpenCodeConfigurationInput {
  environment: Readonly<Record<string, string | undefined>>;
  cwd: string;
  project: string;
  configRoot: string;
  dataRoot: string;
}

type SourceRole = "boundary" | "config" | "instruction" | "unsupported";
type FingerprintSource = "always" | "present" | "never";
type ObserveOptions = { required?: boolean; compare?: FingerprintSource };

interface ConfigurationSource {
  readonly path: string;
  readonly role: SourceRole;
  readonly kind: "file" | "directory" | "missing";
  readonly identity?: string;
  readonly digest?: string;
}

const RULE_VERSION = "opencode-1.18.32-static-config/1";
const MAX_FILE_BYTES = 64 * 1024;
const MAX_SOURCES = 256;
const CONFIG_FILES = ["opencode.json", "opencode.jsonc"] as const;
const DISCOVERED_CONFIG = [
  "agent",
  "agents",
  "command",
  "commands",
  "mode",
  "modes",
  "plugin",
  "plugins",
] as const;
const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "CONTEXT.md"] as const;
const FORBIDDEN_ENV = [
  "OPENCODE_AUTH_CONTENT",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_DISABLE_CLAUDE_CODE",
  "OPENCODE_DISABLE_CLAUDE_CODE_PROMPT",
  "OPENCODE_DISABLE_PROJECT_CONFIG",
  "OPENCODE_FAKE_VCS",
  "OPENCODE_PERMISSION",
  "OPENCODE_TEST_MANAGED_CONFIG_DIR",
] as const;

function unverified(): never {
  throw new OpenCodeBindingError("configuration-unverified");
}

function absolute(value: string | undefined): string {
  if (
    !value ||
    /[\0\r\n]/u.test(value) ||
    !path.isAbsolute(value) ||
    path.normalize(value) !== value
  ) {
    return unverified();
  }
  return value;
}

function digest(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

function projectDirectories(project: string, cwd: string): string[] {
  const directories = [cwd];
  for (let current = cwd; current !== project;) {
    const parent = path.dirname(current);
    if (parent === current || directories.length === 32) return unverified();
    directories.push(parent);
    current = parent;
  }
  return directories;
}

function assertGitBoundary(contents: string): void {
  const entries = contents.trim().split(/\r?\n/u);
  if (entries.shift()?.trim() !== "[core]") return unverified();
  const settings = new Map<string, string>();
  for (const line of entries) {
    const entry = /^\s*([a-z]+)\s*=\s*(\w+)\s*$/u.exec(line);
    if (!entry || settings.has(entry[1])) return unverified();
    settings.set(entry[1], entry[2]);
  }
  if (settings.get("repositoryformatversion") !== "0" || settings.get("bare") !== "false") {
    return unverified();
  }
  settings.delete("repositoryformatversion");
  settings.delete("bare");
  for (const [key, value] of settings) {
    if (
      !["filemode", "logallrefupdates", "ignorecase", "precomposeunicode", "symlinks"].includes(
        key,
      ) ||
      (value !== "true" && value !== "false")
    ) {
      return unverified();
    }
  }
}

function parseConfiguration(bytes: Uint8Array): { model?: string; instructions: string[] } {
  const source = decode(bytes);
  if (/\{(?:env|file):/u.test(source)) return unverified();
  const value: unknown = JSON.parse(source);
  if (!value || typeof value !== "object" || Array.isArray(value)) return unverified();

  // Inspect strict JSON property tokens before JSON.parse's last-key-wins result can hide a duplicate.
  const keys = new Set<string>();
  for (const token of source.matchAll(/"(?:[^"\\]|\\.)*"/gsu)) {
    if (
      !source
        .slice(token.index + token[0].length)
        .trimStart()
        .startsWith(":")
    )
      continue;
    const key: string = JSON.parse(token[0]);
    if (keys.has(key)) return unverified();
    keys.add(key);
  }

  let model: string | undefined;
  const instructions: string[] = [];
  for (const [key, field] of Object.entries(value)) {
    switch (key) {
      case "$schema":
        if (field !== "https://opencode.ai/config.json") return unverified();
        break;
      case "autoupdate":
        if (field !== false) return unverified();
        break;
      case "model":
        if (
          typeof field !== "string" ||
          !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(field)
        ) {
          return unverified();
        }
        model = field;
        break;
      case "plugin":
        if (!Array.isArray(field) || field.length > 0) return unverified();
        break;
      case "instructions":
        if (!Array.isArray(field) || field.length > 16) return unverified();
        for (const reference of field) {
          if (
            typeof reference !== "string" ||
            !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.md$/u.test(reference)
          ) {
            return unverified();
          }
          instructions.push(reference);
        }
        break;
      default:
        return unverified();
    }
  }
  return { model, instructions };
}

function observeConfiguration(
  input: OpenCodeConfigurationInput,
  reader: OpenCodeConfigurationReader,
) {
  const { environment } = input;
  if (
    reader.noActiveOrganization !== true ||
    FORBIDDEN_ENV.some((key) => environment[key] !== undefined) ||
    environment.OPENCODE_DISABLE_AUTOUPDATE !== "true" ||
    environment.OPENCODE_DISABLE_DEFAULT_PLUGINS !== "true" ||
    environment.OPENCODE_DISABLE_MODELS_FETCH !== "true" ||
    environment.GIT_CONFIG_NOSYSTEM !== "1" ||
    environment.GIT_CONFIG_GLOBAL !== "/dev/null"
  ) {
    return unverified();
  }
  const home = absolute(environment.HOME);
  if (environment.OPENCODE_TEST_HOME !== undefined && environment.OPENCODE_TEST_HOME !== home) {
    return unverified();
  }
  const cwd = absolute(input.cwd);
  const project = absolute(input.project);
  const configRoot = absolute(environment.XDG_CONFIG_HOME || path.join(home, ".config"));
  // The pinned build resolves relative XDG data from the actual launch directory.
  const dataRoot = absolute(
    path.resolve(cwd, environment.XDG_DATA_HOME || path.join(home, ".local", "share")),
  );
  if (configRoot !== input.configRoot || dataRoot !== input.dataRoot) return unverified();
  const globalConfig = path.join(configRoot, "opencode");
  const customConfig =
    environment.OPENCODE_CONFIG === undefined ? undefined : absolute(environment.OPENCODE_CONFIG);
  const customDirectory =
    environment.OPENCODE_CONFIG_DIR === undefined
      ? undefined
      : absolute(environment.OPENCODE_CONFIG_DIR);
  const fromCwd = projectDirectories(project, cwd);
  const sources: ConfigurationSource[] = [];
  const comparedSources: ConfigurationSource[] = [];

  const record = (source: ConfigurationSource, compare: FingerprintSource) => {
    sources.push(Object.freeze(source));
    if (compare === "always" || (compare === "present" && source.kind !== "missing")) {
      comparedSources.push(source);
    }
  };

  const observe = (
    file: string,
    role: SourceRole,
    expected?: "file" | "directory",
    options: ObserveOptions = {},
  ) => {
    const { required, compare = "always" } = options;
    if (sources.length === MAX_SOURCES) return unverified();
    const identity = reader.observe(file);
    if (!identity) {
      if (required) return unverified();
      record({ path: file, role, kind: "missing" }, compare);
      return;
    }
    if (!expected || identity.kind !== expected || !identity.identity) return unverified();
    const read = expected === "file" ? reader.read(file, MAX_FILE_BYTES) : null;
    if (
      expected === "file" &&
      (!read || read.identity !== identity.identity || read.bytes.byteLength > MAX_FILE_BYTES)
    ) {
      return unverified();
    }
    const bytes = read ? Uint8Array.from(read.bytes) : undefined;
    record(
      {
        path: file,
        role,
        kind: expected,
        identity: identity.identity,
        ...(bytes ? { digest: digest(bytes) } : {}),
      },
      compare,
    );
    return bytes;
  };

  for (const directory of fromCwd) {
    if (directory === project) {
      observe(directory, "boundary", "directory", { required: true });
      observe(path.join(directory, ".git"), "boundary", "directory", { required: true });
    } else {
      // Traversal and absent child candidates prove the same effective project configuration.
      observe(directory, "boundary", "directory", { required: true, compare: "never" });
      observe(path.join(directory, ".git"), "unsupported", undefined, { compare: "never" });
    }
  }
  const gitDirectory = path.join(project, ".git");
  for (const file of ["commondir", "gitdir", "config.worktree"]) {
    observe(path.join(gitDirectory, file), "unsupported");
  }
  for (const entry of ["objects", "refs"]) {
    observe(path.join(gitDirectory, entry), "boundary", "directory", { required: true });
  }
  const head = observe(path.join(gitDirectory, "HEAD"), "boundary", "file");
  const gitConfig = observe(path.join(gitDirectory, "config"), "boundary", "file");
  if (!head || !/^(?:ref: refs\/heads\/[a-zA-Z0-9_-]+|[0-9a-f]{40})\r?\n?$/u.test(decode(head))) {
    return unverified();
  }
  if (!gitConfig) return unverified();
  assertGitBoundary(decode(gitConfig));

  // These sources can introduce preferences outside the verified local merge. Only absence is supported.
  observe(path.join(dataRoot, "opencode", "auth.json"), "unsupported");
  observe("/Library/Application Support/opencode", "unsupported");
  const managedPreferences = "/Library/Managed Preferences";
  observe(managedPreferences, "boundary", "directory");
  if (sources.at(-1)?.kind === "directory") {
    const username = reader.username;
    if (!username || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/u.test(username)) return unverified();
    for (const directory of [path.join(managedPreferences, username), managedPreferences]) {
      observe(path.join(directory, "ai.opencode.managed.plist"), "unsupported");
    }
  }

  const configBytes: Uint8Array[] = [];
  const configFile = (file: string, options?: ObserveOptions) => {
    const bytes = observe(file, "config", "file", options);
    if (bytes) configBytes.push(bytes);
  };
  const projectCandidate = (directory: string): ObserveOptions => ({
    compare: directory === project ? "always" : "present",
  });
  observe(path.join(globalConfig, "config"), "unsupported");
  for (const file of ["config.json", ...CONFIG_FILES]) configFile(path.join(globalConfig, file));
  if (customConfig) configFile(customConfig, { required: true });
  for (const directory of [...fromCwd].reverse()) {
    for (const file of CONFIG_FILES)
      configFile(path.join(directory, file), projectCandidate(directory));
  }

  // ConfigPaths.directories uses cwd-to-root discovery, then home, then the explicit directory.
  const discoveryDirectories = new Set([
    globalConfig,
    ...fromCwd.map((directory) => path.join(directory, ".opencode")),
    path.join(home, ".opencode"),
    ...(customDirectory ? [customDirectory] : []),
  ]);
  for (const directory of discoveryDirectories) {
    const fixed =
      directory === customDirectory ||
      directory === globalConfig ||
      directory === path.join(home, ".opencode");
    const options = projectCandidate(fixed ? project : path.dirname(directory));
    observe(directory, "boundary", "directory", {
      ...options,
      required: directory === customDirectory,
    });
    if (directory !== globalConfig || directory === customDirectory) {
      for (const file of CONFIG_FILES) configFile(path.join(directory, file), options);
    }
    for (const entry of DISCOVERED_CONFIG) {
      observe(path.join(directory, entry), "unsupported", undefined, options);
    }
  }

  let model: string | undefined;
  const references = new Set<string>();
  for (const bytes of configBytes) {
    const config = parseConfiguration(bytes);
    if (model && config.model && config.model !== model) return unverified();
    model ??= config.model;
    for (const reference of config.instructions) references.add(reference);
  }
  if (!model) return unverified();

  // Track the automatic candidates as well as literal project-relative references. No glob or URL input.
  observe(path.join(customDirectory ?? globalConfig, "AGENTS.md"), "instruction", "file");
  // OpenCode 1.18.32 discovers this instruction file relative to its own HOME.
  observe(path.join(home, ".claude", "CLAUDE.md"), "instruction", "file");
  for (const file of INSTRUCTION_FILES) {
    for (const directory of fromCwd) {
      observe(path.join(directory, file), "instruction", "file", projectCandidate(directory));
    }
  }
  for (const reference of references) {
    let found = false;
    for (const directory of fromCwd) {
      const bytes = observe(
        path.join(directory, reference),
        "instruction",
        "file",
        projectCandidate(directory),
      );
      found ||= Boolean(bytes);
    }
    if (!found) return unverified();
  }

  for (const source of sources) {
    const current = reader.observe(source.path);
    if (
      source.kind === "missing"
        ? current
        : current?.kind !== source.kind || current.identity !== source.identity
    ) {
      return unverified();
    }
    if (source.digest !== undefined) {
      const read = reader.read(source.path, MAX_FILE_BYTES);
      if (
        !read ||
        read.identity !== source.identity ||
        read.bytes.byteLength > MAX_FILE_BYTES ||
        digest(read.bytes) !== source.digest
      ) {
        return unverified();
      }
    }
  }
  const [providerId, modelId] = model.split("/");
  const fingerprint = digest(
    JSON.stringify([
      RULE_VERSION,
      providerId,
      modelId,
      comparedSources.map((source) => [
        source.role,
        source.path,
        source.kind,
        source.identity,
        source.digest,
      ]),
    ]),
  );
  return Object.freeze({
    model: Object.freeze({ providerId, modelId }),
    fingerprint,
    sources: Object.freeze(sources),
  });
}

export function observeOpenCodeConfiguration(
  input: OpenCodeConfigurationInput,
  reader: OpenCodeConfigurationReader,
) {
  try {
    return observeConfiguration(input, reader);
  } catch {
    // Observations and parse errors can contain local paths or configuration bytes.
    return unverified();
  }
}
