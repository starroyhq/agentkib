import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { ClaudeSessionProvider } from "../agents/claude/session-provider";
import type { CodexSessionProvider } from "../agents/codex/session-provider";
import type { DshSessionProvider } from "../agents/dsh/session-provider";
import type { QuitWorkDependencies } from "./quit-work";

type WithProvider = <T>(
  agent: string,
  run: (provider: ClaudeSessionProvider | CodexSessionProvider | DshSessionProvider) => T,
) => Promise<Awaited<T> | undefined>;

type Assignment = NonNullable<ReturnType<QuitWorkDependencies["assignment"]>>;

function codexQuitSource({
  id,
  sourceWitness,
}: Parameters<NonNullable<QuitWorkDependencies["beforeDispatch"]>>[0]) {
  return sourceWitness ? { requestId: id, witness: sourceWitness } : undefined;
}

export function quitWorkProviderWiring(
  withProvider: WithProvider,
  canContinueWorker: (sessionId: string, assignment?: Assignment) => boolean,
): Pick<QuitWorkDependencies, "interrupt" | "check" | "beforeDispatch" | "dispatch"> {
  return {
    interrupt: ({ id, sessionId, agent }, turnId, retainSource, upgrade) =>
      withProvider(agent, (provider) =>
        "quitModelPreflight" in provider
          ? provider.interruptForQuit(
              sessionId,
              turnId,
              retainSource ? { requestId: id, upgrade: upgrade === true } : undefined,
            )
          : provider.interruptForQuit(sessionId, turnId),
      ),
    check: async ({ sessionId, agent, evidence, upgrade, assignment }, note) =>
      (await withProvider(agent, (provider) => {
        if ("quitModelPreflight" in provider && !canContinueWorker(sessionId, assignment)) {
          note(REMOTE_ERROR_CODES.accessChanged);
          return false;
        }
        return provider.checkAfterQuit(sessionId, evidence, note, upgrade);
      })) ?? false,
    beforeDispatch: (entry, note) =>
      withProvider(entry.agent, (provider) => {
        if (!("quitModelPreflight" in provider)) return;
        const source = codexQuitSource(entry);
        if (!canContinueWorker(entry.sessionId, entry.assignment)) {
          note(REMOTE_ERROR_CODES.accessChanged);
          return "skipped" as const;
        }
        return provider.quitModelPreflight(
          entry.sessionId,
          entry.evidence,
          entry.upgrade === true,
          note,
          source,
        );
      }),
    dispatch: async (entry, text, note) =>
      (await withProvider(entry.agent, (provider) =>
        "quitModelPreflight" in provider
          ? provider.resumeAfterQuit(
              entry.sessionId,
              entry.evidence,
              entry.id,
              text,
              entry.upgrade,
              note,
              codexQuitSource(entry),
              () => {
                if (!canContinueWorker(entry.sessionId, entry.assignment))
                  throw new Error(REMOTE_ERROR_CODES.accessChanged);
              },
            )
          : provider.resumeAfterQuit(
              entry.sessionId,
              entry.evidence,
              entry.id,
              text,
              entry.upgrade,
              note,
            ),
      )) ?? "skipped",
  };
}
