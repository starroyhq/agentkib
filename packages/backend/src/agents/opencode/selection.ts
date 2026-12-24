import { posix } from "node:path";
import { OpenCodeBindingError } from "./binding-errors";

export type OpenCodeEnvironment = Readonly<Record<string, string | undefined>>;

export interface OpenCodeDatabaseSelection {
  readonly path: string;
  readonly branch: "absolute" | "xdg" | "home";
  readonly database: string;
  readonly dataRoot: string | null;
  readonly cwd: string | null;
}

const pathEnvironment = [
  "HOME",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "TMPDIR",
  "OPENCODE_DB",
  "OPENCODE_TEST_HOME",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CHANNEL",
  "OPENCODE_DISABLE_CHANNEL_DB",
] as const;

/** Sample each value once, and require a complete inventory before publishing the copy. */
export function captureOpenCodeEnvironment(read: () => OpenCodeEnvironment): OpenCodeEnvironment {
  const reason = "environment-changed";
  try {
    const source = read();
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      throw new OpenCodeBindingError(reason);
    }
    const keys = Object.getOwnPropertyNames(source);
    const snapshot: Record<string, string | undefined> = Object.create(null);
    for (const key of keys) {
      const value = source[key];
      if (typeof value !== "string" && !(value === undefined && Object.hasOwn(source, key))) {
        throw new OpenCodeBindingError(reason);
      }
      snapshot[key] = value;
    }
    const currentKeys = Object.getOwnPropertyNames(source);
    if (
      keys.length !== currentKeys.length ||
      currentKeys.some((key) => !Object.hasOwn(snapshot, key)) ||
      pathEnvironment.some((key) => !Object.hasOwn(snapshot, key) && key in source)
    ) {
      throw new OpenCodeBindingError(reason);
    }
    return Object.freeze(snapshot);
  } catch {
    // The source may contain private values or throw while only part of it has been read.
    throw new OpenCodeBindingError(reason);
  }
}

// The static config subset and launch policy use the same fixed O1b controls.
const launchPolicy = Object.freeze({
  PATH: "/usr/bin:/bin",
  OPENCODE_DISABLE_AUTOUPDATE: "true",
  OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
  OPENCODE_DISABLE_MODELS_FETCH: "true",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "en_US.UTF-8",
  NO_COLOR: "1",
  CI: "1",
});

function checkedEnvironmentValue(value: string | undefined): string | undefined {
  if (value !== undefined && /[\0\r\n]/.test(value)) {
    throw new OpenCodeBindingError("environment-changed");
  }
  return value;
}

function absoluteDirectory(value: string | undefined): string {
  if (!value || !posix.isAbsolute(value) || /[\0\r\n]/.test(value)) {
    throw new OpenCodeBindingError("environment-changed");
  }
  return posix.resolve(value);
}

export function assertOpenCodeDatabasePathOptions(pathOptions: readonly string[] = []): void {
  if (pathOptions.length > 0) {
    throw new OpenCodeBindingError("physical-target-unverified");
  }
}

// Fixed OpenCode 1.18.32 selection only. The binding observer verifies paths
// and authority after this calculation, including relative database overrides.
export function selectOpenCodeDatabase(
  environment: OpenCodeEnvironment,
  cwd: string,
  pathOptions?: readonly string[],
): OpenCodeDatabaseSelection {
  assertOpenCodeDatabasePathOptions(pathOptions);
  const database = checkedEnvironmentValue(environment.OPENCODE_DB) || "opencode.db";
  // A creation candidate must name a file even when normalization would erase its terminal dot.
  const lastComponent = database.slice(database.lastIndexOf("/") + 1);
  if (
    database === ":memory:" ||
    !lastComponent ||
    lastComponent === "." ||
    lastComponent === ".."
  ) {
    throw new OpenCodeBindingError("physical-target-unverified");
  }
  if (posix.isAbsolute(database)) {
    // SQLite receives the absolute branch verbatim, so intermediate dot segments are unproved.
    if (database.split("/").some((part) => part === "." || part === "..")) {
      throw new OpenCodeBindingError("physical-target-unverified");
    }
    return Object.freeze({
      path: posix.normalize(database),
      branch: "absolute",
      database,
      dataRoot: null,
      cwd: null,
    });
  }
  const xdgData = checkedEnvironmentValue(environment.XDG_DATA_HOME);
  const dataRoot = xdgData || posix.join(absoluteDirectory(environment.HOME), ".local/share");
  const joined = posix.join(dataRoot, "opencode", database);
  const actualCwd = posix.isAbsolute(joined) ? null : absoluteDirectory(cwd);
  return Object.freeze({
    path: actualCwd === null ? joined : posix.join(actualCwd, joined),
    branch: xdgData ? "xdg" : "home",
    database,
    dataRoot,
    cwd: actualCwd,
  });
}

export function openCodeEffectiveRoots(environment: OpenCodeEnvironment, cwd: string) {
  const home = absoluteDirectory(environment.HOME);
  function xdg(value: string | undefined, defaultSubdirectory: string): string {
    const root = checkedEnvironmentValue(value);
    if (!root) return posix.join(home, defaultSubdirectory);
    return posix.isAbsolute(root)
      ? posix.resolve(root)
      : posix.resolve(absoluteDirectory(cwd), root);
  }
  return Object.freeze({
    home,
    data: xdg(environment.XDG_DATA_HOME, ".local/share"),
    config: xdg(environment.XDG_CONFIG_HOME, ".config"),
    state: xdg(environment.XDG_STATE_HOME, ".local/state"),
    cache: xdg(environment.XDG_CACHE_HOME, ".cache"),
  });
}

export function openCodeLaunchEnvironment(
  environment: OpenCodeEnvironment,
): Readonly<Record<string, string>> {
  const passedKeys = new Set<string>(pathEnvironment);
  for (const [key, value] of Object.entries(environment)) {
    if (!value || passedKeys.has(key) || Object.hasOwn(launchPolicy, key)) continue;
    if (
      key.startsWith("OPENCODE_") ||
      /^(?:NODE_OPTIONS|DYLD_.*|LD_.*|BUN_.*|(?:HTTP|HTTPS|ALL)_PROXY)$/i.test(key) ||
      /_(?:API_KEY|API_TOKEN|AUTH_TOKEN|BASE_URL|ENDPOINT)$/.test(key)
    ) {
      throw new OpenCodeBindingError("configuration-unverified");
    }
  }
  const launch: Record<string, string> = { ...launchPolicy };
  for (const key of pathEnvironment) {
    const value = checkedEnvironmentValue(environment[key]);
    if (value !== undefined) launch[key] = value;
  }
  return Object.freeze(launch);
}
