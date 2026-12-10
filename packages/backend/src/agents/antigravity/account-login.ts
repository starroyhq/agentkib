import type { Commands } from "../../commands";
import { resolveTerminal } from "../../sessions/interactive-terminal";
import { prepareAntigravityTerminalLaunch } from "../acp/native-launch";
import { AntigravitySessions } from "./antigravity-sessions";

export async function antigravityAccountLoginAvailable(
  commands: Commands,
  environment: NodeJS.ProcessEnv,
  permit: () => number | undefined,
): Promise<boolean> {
  if (process.platform !== "darwin" || permit() === undefined) return false;
  try {
    await resolveTerminal(commands, environment);
    await prepareAntigravityAccountLogin(environment, permit);
    return true;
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
