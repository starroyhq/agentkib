import type {
  ProjectAgentTeamOverview,
  ProjectAgentTeamPosition,
  ProjectAgentTeamTemplate,
} from "@agentkib/web-client";
import { ArrowDown } from "lucide-react";
import type { ReactNode } from "react";
import type { projectAgentTeamCopy } from "./project-agent-team-copy";

type ProjectAgentTeamTier = ProjectAgentTeamTemplate["tiers"][number];
type Copy = ReturnType<typeof projectAgentTeamCopy>;

function tierStages(template: ProjectAgentTeamTemplate, tier: ProjectAgentTeamTier) {
  const positions = tier.positions.flatMap((id) => {
    const position = template.positions.find(({ positionId }) => positionId === id);
    return position ? [position] : [];
  });
  const roleIds = new Set(positions.map(({ roleId }) => roleId));
  const coverage = (rule: ProjectAgentTeamTemplate["rules"][number]) =>
    new Set(rule.stages.flatMap(({ roles }) => roles.filter((role) => roleIds.has(role)))).size;
  const rule = template.rules.reduce<ProjectAgentTeamTemplate["rules"][number] | undefined>(
    (widest, candidate) => (!widest || coverage(candidate) > coverage(widest) ? candidate : widest),
    undefined,
  );
  const placed = new Set<string>();
  const stages = (rule?.stages ?? []).flatMap(({ roles, userApproval }) => {
    const members = positions.filter(
      ({ roleId, positionId }) => roles.includes(roleId) && !placed.has(positionId),
    );
    for (const { positionId } of members) placed.add(positionId);
    return members.length || userApproval ? [members] : [];
  });
  return [
    ...stages,
    ...positions.filter(({ positionId }) => !placed.has(positionId)).map((p) => [p]),
  ];
}

export function ProjectAgentTeamDiagram({
  template,
  tier,
  team,
  leadDisplay,
  text,
  roleLabel,
  renderPosition,
}: {
  template: ProjectAgentTeamTemplate;
  tier: ProjectAgentTeamTier;
  team: ProjectAgentTeamOverview;
  leadDisplay?: string;
  text: Copy;
  roleLabel(roleId: string): string;
  renderPosition(position: ProjectAgentTeamPosition): ReactNode;
}) {
  const cover = team.templateId === template.templateId && team.boundary?.cover;
  return (
    <div className="grid gap-2 rounded-lg border bg-muted/35 p-3">
      <div className="rounded-md border bg-background p-2 sm:flex sm:justify-between sm:gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <p className="font-medium">{text.lead}</p>
          {leadDisplay && <span className="text-sm text-muted-foreground">{leadDisplay}</span>}
        </div>
        {cover && cover.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span>{text.cover}</span>
            {cover.map(({ roleId }) => (
              <span key={roleId} className="rounded-md bg-muted px-1.5">
                {roleLabel(roleId)}
              </span>
            ))}
          </div>
        )}
      </div>
      <ol aria-label={text.roster} className="grid gap-2">
        {tierStages(template, tier).map((members, index) => (
          <li key={members[0]?.positionId ?? `approval-${index}`} className="grid gap-1">
            <ArrowDown aria-hidden className="mx-auto size-4 text-muted-foreground" />
            {members.length === 0 ? (
              <span className="rounded-md border bg-background px-2 py-1.5 text-center text-sm">
                {text.userApproval}
              </span>
            ) : members.length === 1 ? (
              renderPosition(members[0])
            ) : (
              <div className="rounded-md border border-dashed p-1.5">
                <p className="px-1 pb-1 text-xs text-muted-foreground">{text.parallel} ∥</p>
                <ul className="grid gap-1.5 sm:grid-cols-2">
                  {members.map((member) => (
                    <li key={member.positionId}>{renderPosition(member)}</li>
                  ))}
                </ul>
              </div>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
