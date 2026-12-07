import { claudeNativeContext } from "./claude-code/native-context";
import { codexNativeContext } from "./codex/native-context";

type SessionNativeContextEntry = { creationBranch: boolean };

const entries = new Map<string, SessionNativeContextEntry>([
  ["claude-code", claudeNativeContext],
  ["codex", codexNativeContext],
]);

/** Agents whose provider answers `managed/context`; `creationBranch` puts the branch at creation in the summary, so it is read when the panel opens. */
export function sessionNativeContext(
  agent: string | undefined,
): SessionNativeContextEntry | undefined {
  return agent ? entries.get(agent) : undefined;
}
