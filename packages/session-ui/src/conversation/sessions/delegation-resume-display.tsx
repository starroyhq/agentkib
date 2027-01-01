import { projectAgentCopy, projectAgentLocale } from "../../project-agent-copy";
import { webLayoutCopy } from "./web-layout-copy";

export type DelegationDisplay = {
  members: readonly { sessionId: string; label: string }[];
  workspaceIds: readonly string[];
  approvals: readonly ("file-change" | "command")[];
  answers: boolean;
};

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function distinctIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return;
  const ids = value.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  if (ids.length === value.length && new Set(ids).size === ids.length) return ids;
}

export function readDelegationDisplay(
  status: unknown,
  sessionId: string,
): DelegationDisplay | undefined {
  const lead = record(record(status)?.lead);
  const scope = record(lead?.scope);
  if (!scope || lead?.sessionId !== sessionId || !Array.isArray(lead.workers)) return;
  const workspaceIds = distinctIds(scope.workspaceIds);
  const approvals = distinctIds(scope.approvals === undefined ? [] : scope.approvals);
  if (
    !workspaceIds ||
    !approvals ||
    !approvals.every(
      (grant): grant is "file-change" | "command" => grant === "file-change" || grant === "command",
    ) ||
    (scope.answers !== undefined && typeof scope.answers !== "boolean")
  )
    return;
  const members = lead.workers.map(record);
  const memberIds = distinctIds(members.map((member) => member?.sessionId));
  if (!memberIds) return;
  return {
    members: memberIds.map((id, index) => {
      const name = members[index]?.name;
      const title = members[index]?.title;
      return {
        sessionId: id,
        label:
          (typeof name === "string" && name.trim()) ||
          (typeof title === "string" && title.trim()) ||
          id,
      };
    }),
    workspaceIds,
    approvals,
    answers: scope.answers === true,
  };
}

export function delegationDisplayKey(display: DelegationDisplay | undefined): string | undefined {
  if (!display) return;
  return JSON.stringify([
    display.members.map(({ sessionId }) => sessionId).sort(),
    [...display.workspaceIds].sort(),
    [...display.approvals].sort(),
    display.answers,
  ]);
}

/** The action can cover only the actual rendered assignments, including when the list is empty. */
export function completeDelegationDisplay(
  display: DelegationDisplay | undefined,
  shownSessionIds: readonly string[],
  allowedWorkspaceIds?: ReadonlySet<string>,
): boolean {
  if (!display) return false;
  const shown = new Set(shownSessionIds);
  return (
    shown.size === shownSessionIds.length &&
    shown.size === display.members.length &&
    display.members.every(({ sessionId }) => shown.has(sessionId)) &&
    (!allowedWorkspaceIds || display.workspaceIds.every((id) => allowedWorkspaceIds.has(id)))
  );
}

export function DelegationResumeScopeDetails({
  locale,
  display,
  workspaces,
  showMembers = true,
}: {
  locale: string;
  display: DelegationDisplay;
  workspaces?: readonly { id: string; name: string }[];
  showMembers?: boolean;
}) {
  const copy = projectAgentCopy(locale);
  const workspaceLabel = webLayoutCopy[projectAgentLocale(locale)].workspace;
  const names = new Map(workspaces?.map(({ id, name }) => [id, name]));
  const permissions = [
    ...display.approvals.map((type) =>
      type === "file-change" ? copy.approveFiles : copy.approveCommands,
    ),
    ...(display.answers ? [copy.answers] : []),
  ];
  return (
    <div
      data-delegation-resume-scope=""
      className="min-w-0 space-y-1 text-xs wrap-anywhere text-muted-foreground"
    >
      {showMembers &&
        (display.members.length ? (
          <ul className="flex flex-wrap gap-x-2 gap-y-1" aria-label={copy.workersSectionTitle}>
            {display.members.map(({ sessionId, label }) => (
              <li key={sessionId} data-delegation-member={sessionId}>
                {display.members.some(
                  (other) => other.sessionId !== sessionId && other.label === label,
                )
                  ? `${label} (${sessionId})`
                  : label}
              </li>
            ))}
          </ul>
        ) : (
          <p>{copy.membersCount(0)}</p>
        ))}
      {display.workspaceIds.length > 0 && (
        <div className="flex flex-wrap gap-x-2 gap-y-1">
          <span>{workspaceLabel}</span>
          <ul className="flex flex-wrap gap-x-2" aria-label={workspaceLabel}>
            {display.workspaceIds.map((id) => (
              <li key={id} data-delegation-workspace={id}>
                {names.get(id) || id}
              </li>
            ))}
          </ul>
        </div>
      )}
      {permissions.length > 0 && <p>{permissions.join(" · ")}</p>}
    </div>
  );
}
