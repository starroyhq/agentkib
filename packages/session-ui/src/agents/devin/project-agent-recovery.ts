import { devinTerminalCopy } from "../../devin-terminal";
import {
  normalizeProjectAgentLocale,
  type ProjectAgentRecoveryKind,
} from "../../project-agent-reasons";

/** Maps Project Agent recovery kinds that resolve in Devin CLI to terminal actions. */
export function terminalRecoveryAction(
  recovery: ProjectAgentRecoveryKind,
): "login" | "trust" | undefined {
  if (recovery === "devin-login") return "login";
  if (recovery === "devin-trust") return "trust";
  return undefined;
}

export function terminalRecoveryCopy(locale: string) {
  return devinTerminalCopy(normalizeProjectAgentLocale(locale));
}
