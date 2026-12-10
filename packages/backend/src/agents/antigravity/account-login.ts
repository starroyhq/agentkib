import { prepareAntigravityTerminalLaunch } from "../acp/native-launch";
import { AntigravitySessions } from "./antigravity-sessions";
import { antigravityLoginGate } from "../../sessions/native-login-handoff";
import type { Commands } from "../../commands";
import { userHome } from "../../mcp-config-read";
import { launchAccountTerminal } from "../../sessions/interactive-terminal";

export function antigravityAccountLoginAvailable(
  environment: NodeJS.ProcessEnv,
  permit: () => number | undefined,
): boolean {
  if (process.platform !== "darwin" || permit() === undefined) return false;
  try {
    const login = antigravityLoginGate(environment);
    return (
      login.gate.available(login) &&
      !!new AntigravitySessions(environment, permit).controlExecutable()
    );
  } catch {
    return false;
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
  permit: () => number | undefined,
) {
  if (process.platform !== "darwin") throw new Error("platform-unsupported");
  const login = antigravityLoginGate(environment);
  await login.gate.launch(login, (pending) =>
    launchAccountTerminal(commands, environment, async () => ({
      ...(await prepareAntigravityAccountLogin(environment, permit)),
      arguments: [],
      cwd: userHome(environment),
      lease: { file: login.file, pending },
    })),
  );
}
