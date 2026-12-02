import { workspaceResumeCopy, type ConfirmWorkspaceResume } from "@agentkib/session-ui";
import { ApiError, REMOTE_ERROR_CODES } from "@agentkib/web-client";
import type { useAppDialogs } from "@/components/AppDialogProvider";

export function createWorkspaceResumeConfirmation(
  request: (input: Record<string, unknown>) => Promise<unknown>,
  confirm: ReturnType<typeof useAppDialogs>["confirm"],
): ConfirmWorkspaceResume {
  return async (intent, sessions, locale, stillCurrent) => {
    const previews = [];
    for (const { id } of sessions) {
      if (!stillCurrent()) return;
      const result = await request({
        operation: "codex-workspace-resume-preview",
        sessionId: id,
        intent,
      });
      if (!stillCurrent()) return;
      if (
        !result ||
        typeof result !== "object" ||
        !("restriction" in result) ||
        result.restriction !== "workspace-only" ||
        !("sessionId" in result) ||
        result.sessionId !== id ||
        !("ticket" in result) ||
        typeof result.ticket !== "string" ||
        !result.ticket ||
        !("expiresAt" in result) ||
        typeof result.expiresAt !== "number" ||
        !Number.isFinite(result.expiresAt) ||
        result.expiresAt <= Date.now()
      )
        throw new ApiError(409, REMOTE_ERROR_CODES.staleState, "not-dispatched");
      previews.push({ id, ticket: result.ticket, expiresAt: result.expiresAt });
    }
    if (!previews.length) return;
    const { confirm: label } = workspaceResumeCopy(locale);
    const titles = sessions.filter(({ title }) => title);
    const accepted = await confirm({
      title: label,
      confirmLabel: label,
      ...(titles.length > 0 && {
        body: (
          <ul className="list-inside list-disc text-sm">
            {titles.map(({ id, title }) => (
              <li key={id}>{title}</li>
            ))}
          </ul>
        ),
      }),
    });
    if (!accepted || !stillCurrent()) return;
    if (previews.some(({ expiresAt }) => expiresAt <= Date.now()))
      throw new ApiError(409, REMOTE_ERROR_CODES.staleState, "not-dispatched");
    return Object.fromEntries(previews.map(({ id, ticket }) => [id, ticket]));
  };
}
