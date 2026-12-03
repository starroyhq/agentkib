import { knownAgentName } from "@agentkib/agent-identity/names";
import { REMOTE_ERROR_CODES as codes, type QuitWorkDecision } from "@agentkib/runtime-protocol";
import type { MessageBoxOptions, MessageBoxReturnValue } from "electron";
import type { SupportedLocale } from "../../src/core/types";
import type { QuitRequest } from "../api";
import { translateNativeShell } from "./native-shell-copy";

export function createNativeQuitConfirmation(
  locale: () => SupportedLocale,
  show: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>,
) {
  let open = false;
  const confirm = async (
    request: QuitRequest,
    signal?: AbortSignal,
  ): Promise<{ resume: boolean } | undefined> => {
    if (open || signal?.aborted) return;
    open = true;
    const tr = (key: string) => translateNativeShell(locale(), key);
    const canResume = Boolean(request.ticket && request.work.some((item) => item.resumable));
    try {
      const { response, checkboxChecked } = await show({
        type: "warning",
        message: tr(
          request.reason === codes.deadlineExceeded
            ? "dialog.quit.prepareTimeout"
            : request.reason
              ? "dialog.quit.prepareFailed"
              : "dialog.quit.workTitle",
        ),
        detail: request.work
          .map(
            ({ title, agent }) =>
              title.replace(/\s+/g, " ").trim() || knownAgentName(agent) || agent,
          )
          .join("\n"),
        buttons: [tr("dialog.close.cancel"), tr("dialog.quit.quitAnyway")],
        defaultId: 0,
        cancelId: 0,
        ...(canResume && {
          checkboxLabel: tr("dialog.quit.resumeWork"),
          checkboxChecked: request.resumeByDefault !== false,
        }),
        signal,
      });
      if (response === 1 && !signal?.aborted) return { resume: canResume && checkboxChecked };
    } finally {
      open = false;
    }
  };
  return Object.assign(confirm, { isOpen: () => open });
}

/** Only a known, ticketed list can be confirmed when the renderer cannot answer. */
export function rendererQuitNeedsConfirmation(request: QuitRequest): boolean {
  return Boolean(
    request.ticket && request.work.some(({ reason }) => reason === codes.quitWorkQueueUnconfirmed),
  );
}

export async function quitWithoutRenderer(
  initial: QuitRequest,
  read: () => Promise<QuitRequest>,
  confirm: (request: QuitRequest) => Promise<{ resume: boolean } | undefined>,
  approve: (decision: QuitWorkDecision | undefined, allowUnconfirmed: boolean) => Promise<void>,
): Promise<void> {
  let request = initial;
  for (;;) {
    const mustConfirm = rendererQuitNeedsConfirmation(request);
    const answer = mustConfirm ? await confirm(request) : { resume: false };
    if (!answer) return;
    const decision =
      mustConfirm && request.ticket ? { ticket: request.ticket, resume: answer.resume } : undefined;
    try {
      await approve(decision, !mustConfirm || request.reason !== undefined);
      return;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== codes.quitWorkQueueUnconfirmed)
        throw error;
      request = await read();
      // A refusal followed by another failed read must not loop without user input.
      if (!rendererQuitNeedsConfirmation(request)) throw error;
    }
  }
}
