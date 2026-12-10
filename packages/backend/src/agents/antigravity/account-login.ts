import type { Commands } from "../../commands";
import { userHome } from "../../mcp-config-read";
import { launchAccountTerminal, resolveTerminal } from "../../sessions/interactive-terminal";
import { antigravityLoginGate } from "../../sessions/native-login-handoff";
import { prepareAntigravityTerminalLaunch } from "../acp/native-launch";
import { AntigravitySessions } from "./antigravity-sessions";

export async function antigravityAccountLoginAvailable(
  commands: Commands,
  environment: NodeJS.ProcessEnv,
  permit: () => number | undefined,
): Promise<boolean> {
  if (process.platform !== "darwin" || permit() === undefined) return false;
  try {
    const login = antigravityLoginGate(environment);
    if (!login.gate.available(login)) return false;
    await resolveTerminal(commands, environment);
    if (!login.gate.available(login)) return false;
    await prepareAntigravityAccountLogin(environment, permit);
    return login.gate.available(login);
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
