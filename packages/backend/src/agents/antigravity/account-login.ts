import { prepareAntigravityTerminalLaunch } from "../acp/native-launch";
import { AntigravitySessions } from "./antigravity-sessions";

export function antigravityAccountLoginAvailable(
  environment: NodeJS.ProcessEnv,
  permit: () => number | undefined,
): boolean {
  if (process.platform !== "darwin" || permit() === undefined) return false;
  try {
    return !!new AntigravitySessions(environment, permit).controlExecutable();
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
