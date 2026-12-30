import { lstatSync, statSync } from "node:fs";
import path from "node:path";
import type { Commands } from "../../commands";
import type { LocalAgentAccountStatus } from "../../local-runtime-ipc";
import { userHome } from "../../mcp-config-read";
import { canonicalize } from "../../paths";
import { AccountLoginBlocked, type AccountLoginIntent } from "../../sessions/account-blocking";
import { launchAccountTerminal, resolveTerminal } from "../../sessions/interactive-terminal";
import { antigravityLoginGate } from "../../sessions/native-login-handoff";
import { prepareAntigravityTerminalLaunch } from "../acp/native-launch";
import { AntigravitySessions } from "./antigravity-sessions";
import { readAntigravityLoginLease } from "./shared-process-ownership";

// K5 passes this canonical default root to --gemini-dir. A first login may
// create it, but a missing directory does not prove the absence of a lease.
function inspectRoot(environment: NodeJS.ProcessEnv, dataDir: string) {
  const directory = path.join(canonicalize(userHome(environment)), ".gemini");
  const present = !!lstatSync(directory, { throwIfNoEntry: false });
  const authBase = present ? canonicalize(directory) : directory;
  if (present && !statSync(authBase).isDirectory()) throw new Error("account_unavailable");
  const leaseState = readAntigravityLoginLease(dataDir, authBase)?.state ?? "none";
  return { present, source: "default-gemini-dir", leaseState } as const;
}

function leaseBlock(root: ReturnType<typeof inspectRoot>) {
  if (root.leaseState === "active") return "active-lease";
  if (root.leaseState === "intent") return "intent-unsettled";
}

export async function antigravityAccountStatus(
  commands: Commands,
  environment: NodeJS.ProcessEnv,
  dataDir: string,
  permit: () => number | undefined,
): Promise<LocalAgentAccountStatus> {
  const unavailable = { state: "unsupported", loginAvailable: false } as const;
  if (process.platform !== "darwin" || permit() === undefined) return unavailable;
  try {
    const login = antigravityLoginGate(environment);
    const inspect = (ready: boolean): LocalAgentAccountStatus => {
      const authRoot = inspectRoot(environment, dataDir);
      const reason = leaseBlock(authRoot) ?? login.gate.blockingReason(login);
      return reason
        ? { ...unavailable, authRoot, blocking: { reason } }
        : { ...unavailable, authRoot, loginAvailable: ready };
    };
    const initial = inspect(false);
    if (initial.blocking) return initial;
    try {
      await resolveTerminal(commands, environment);
      if (!login.gate.available(login)) return inspect(false);
      await prepareAntigravityAccountLogin(environment, permit);
    } catch {
      return inspect(false);
    }
    return inspect(true);
  } catch {
    return unavailable;
  }
}

export async function prepareAntigravityAccountLogin(
  environment: NodeJS.ProcessEnv,
  permit: () => number | undefined,
) {
  if (process.platform !== "darwin") throw new Error("platform-unsupported");
  let candidate: string;
  try {
    candidate = new AntigravitySessions(environment, permit).controlExecutable();
  } catch {
    throw new Error("antigravity-cli-unavailable");
  }
  return prepareAntigravityTerminalLaunch(candidate, permit);
}

export async function launchAntigravityAccountLogin(
  commands: Commands,
  environment: NodeJS.ProcessEnv,
  dataDir: string,
  permit: () => number | undefined,
  check?: () => void,
  loginIntent?: AccountLoginIntent,
) {
  if (process.platform !== "darwin") throw new Error("platform-unsupported");
  const login = antigravityLoginGate(environment);
  const blocked = leaseBlock(inspectRoot(environment, dataDir)) ?? login.gate.blockingReason(login);
  if (blocked) throw new AccountLoginBlocked(blocked);
  await login.gate.launch(login, (pending) =>
    launchAccountTerminal(
      commands,
      environment,
      async () => {
        const launch = await prepareAntigravityAccountLogin(environment, permit);
        check?.();
        // The gate now holds our own exclusive terminal reservation.
        const reason = leaseBlock(inspectRoot(environment, dataDir));
        if (reason) throw new AccountLoginBlocked(reason);
        return {
          ...launch,
          arguments: [],
          cwd: userHome(environment),
          lease: { file: login.file, pending },
        };
      },
      undefined,
      loginIntent,
    ),
  );
}
