// The 250ms pump skips these ticks before retrying: about 1/2/4/8s.
export const RECONNECT_BACKOFF_TICKS = [3, 7, 15, 31];
const INITIAL_SNAPSHOT_TIMEOUT_MS = 2_000;
const MAX_PENDING_SNAPSHOT_REQUESTS = 2;

export function backOffReconnect(state) {
  state.reconnectFailures = Math.min(state.reconnectFailures + 1, RECONNECT_BACKOFF_TICKS.length);
  state.reconnectDelayTicks = RECONNECT_BACKOFF_TICKS[state.reconnectFailures - 1];
}

export async function fetchInitialSnapshot($, connection, fetch) {
  // A native fetch can outlive the waiting deadline. Allow one overlapping retry.
  if (connection.pendingSnapshotRequests >= MAX_PENDING_SNAPSHOT_REQUESTS)
    throw new Error("bridge-unavailable");
  connection.pendingSnapshotRequests++;
  const pending = fetch().finally(() => {
    connection.pendingSnapshotRequests--;
  });
  return Promise.race([pending, $.clock.sleep(INITIAL_SNAPSHOT_TIMEOUT_MS)]);
}

export function safeAbsolute(path) {
  return (
    typeof path === "string" &&
    path.startsWith("/") &&
    !path.includes("\0") &&
    !path.split("/").includes("..")
  );
}

/** AgentKib's 0600 discovery files, production first. Missing or invalid files are skipped. */
export async function discoverAgentKib($) {
  const roots = [];
  try {
    const custom = await $.env.get("AGENTKIB_HOME");
    if (safeAbsolute(custom)) roots.push(custom);
    const home = await $.env.get("HOME");
    if (safeAbsolute(home)) roots.push(`${home}/.agentkib`, `${home}/.agentkib-dev`);
  } catch {
    return [];
  }
  const found = [];
  for (const root of roots) {
    const file = `${root.replace(/\/+$/, "")}/claude-bridge/auto-v1.json`;
    try {
      if (!(await $.fs.exists(file))) continue;
      const value = JSON.parse(await $.fs.read(file));
      if (
        value?.protocol === 1 &&
        safeSocket(value.socketPath) &&
        typeof value.autoKey === "string" &&
        /^[a-f0-9]{64}$/.test(value.autoKey) &&
        !found.some((item) => item.socketPath === value.socketPath)
      )
        found.push({ socketPath: value.socketPath, autoKey: value.autoKey });
    } catch {
      // An unreadable discovery file means that AgentKib is not available here.
    }
  }
  return found;
}

/**
 * Whether an AgentKib Runtime answers on this socket. Any reply counts; a missing socket, or one
 * a closed Runtime left behind, refuses the connection. The probe it saves reads the session's
 * whole history and rewrites the plugin store, which used to happen every few seconds for as
 * long as AgentKib stayed closed. It never goes through `request`, which would take the
 * Runtime's refusal of this request as a revoked binding.
 */
export async function runtimeReachable($, socketPath) {
  if (!safeSocket(socketPath)) return false;
  try {
    await $.http.fetch("http://localhost/v1/ping", { socketPath, method: "GET" });
    return true;
  } catch {
    return false;
  }
}

export function safeSocket(path) {
  return (
    typeof path === "string" &&
    path.startsWith("/") &&
    !path.includes("\0") &&
    !path.split("/").includes("..") &&
    new TextEncoder().encode(path).length <= 100
  );
}

// Compatibility: Older hosts do not mark managed processes.
export function isManagedChild($, state) {
  // Host environment is fixed for the native process, across /clear and /resume.
  return (state.managedChild ??= (async () => {
    try {
      // The native validator requires the environment name to be a literal.
      return (await $.env.get("AGENTKIB_CLAUDE_MANAGED")) === "1";
    } catch {
      return false;
    }
  })());
}

// Compatibility: A missing credential can use v1 automatic pairing.
export async function savedCredentialMissing($, path) {
  if (!safeAbsolute(path)) return false;
  try {
    return (await $.fs.exists(path)) === false;
  } catch {
    return false;
  }
}

export async function savedCredentialStillMissing($, nativeId, path) {
  return (
    (await $.store.get(`credentialPath:${nativeId}`)) === path &&
    (await savedCredentialMissing($, path))
  );
}
