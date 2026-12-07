import path from "node:path";
import { userHome } from "../../mcp-config-read";

const absolute = (value: string | undefined) => (value && path.isAbsolute(value) ? value : null);
const appData = (environment: NodeJS.ProcessEnv) =>
  absolute(environment.APPDATA) ?? path.join(userHome(environment), "AppData", "Roaming");

/** Devin's configuration: `~/.config/devin`, `%APPDATA%\devin` on Windows. */
export function devinConfigHome(environment: NodeJS.ProcessEnv): string {
  if (process.platform === "win32") return path.join(appData(environment), "devin");
  return path.join(
    absolute(environment.XDG_CONFIG_HOME) ?? path.join(userHome(environment), ".config"),
    "devin",
  );
}
/** The CLI data directory; Devin Desktop runs the same CLI and keeps its sessions here too. */
export function devinDataHome(environment: NodeJS.ProcessEnv): string {
  if (process.platform === "win32") return path.join(appData(environment), "devin", "cli");
  return path.join(
    absolute(environment.XDG_DATA_HOME) ?? path.join(userHome(environment), ".local", "share"),
    "devin",
    "cli",
  );
}
/**
 * `DEVIN_SESSIONS_DIR` moves the session store: Devin then keeps `cli/sessions.db` and
 * `cli/session_locks/` under it, as in its data directory (seen with Devin CLI 3000.12.59).
 */
export function devinSessionDatabase(environment: NodeJS.ProcessEnv): string {
  const moved = absolute(environment.DEVIN_SESSIONS_DIR);
  return path.join(moved ? path.join(moved, "cli") : devinDataHome(environment), "sessions.db");
}
/** Where Devin keeps its sessions: with a session's ID, what names its read state. */
export function devinSessionHome(environment: NodeJS.ProcessEnv): string {
  return path.dirname(devinSessionDatabase(environment));
}
