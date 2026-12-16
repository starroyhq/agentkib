// D1 7-tier preview diagram aligned with the projectAgentTeamTemplate contract in
// packages/runtime-protocol/remote-contract.json (and fixture
// packages/runtime-protocol/test/fixtures/project-agent-team-template.json): fixed workflow rule
// staging (no coverage-based tier jumping) and draft boundary separated from saved presence.
// Internal product design notes are maintained outside this repository.
import { ArrowDown } from "lucide-react";
import type { ProjectAgentTeamSuggestion } from "@agentkib/web-client";
import { normalizeProjectAgentLocale } from "../../project-agent-reasons";
import { usageLimitTime } from "../../usage-limit-copy";
import {
  resolveWorkerDisplayName,
  useWorkerDisplayNames,
  type WorkerDisplayCandidate,
} from "../../worker-display-name";
import type { ProjectAgentTeamCopy } from "./project-agent-team-copy";
import type {
  TeamClosingPosition,
  TeamPreviewNode,
  TeamPreviewProjection,
} from "./project-agent-team-preview-model";
import "./project-agent-team-preview.css";

function formatSuggestion(
  suggestion: ProjectAgentTeamSuggestion,
  agentName: (agent: string) => string,
): string {
  return [agentName(suggestion.agent), suggestion.model, suggestion.effort]
    .filter(Boolean)
    .join(" · ");
}

function presenceStatusLabel(
  node: TeamPreviewNode,
  text: ProjectAgentTeamCopy,
  locale: string,
): string {
  if (node.presence.kind === "vacant") return text.vacant;
  const { status, resetsAt } = node.presence;
  if (status === "assigned") return text.assigned;
  if (status === "offline") return text.offline;
  if (status === "paused") return text.paused;
  if (typeof resetsAt === "number" && Number.isFinite(resetsAt)) {
    return `${text.quota} · ${usageLimitTime(normalizeProjectAgentLocale(locale), resetsAt)}`;
  }
  return text.quota;
}

function SuggestionBadge({
  node,
  agentName,
}: {
  node: TeamPreviewNode;
  agentName: (agent: string) => string;
}) {
  // U140: unregistered providers are not displayed at all (no disabled shell).
  if (node.suggestionStatus === "agent-unregistered") return null;

  const unavailable =
    node.suggestionStatus === "agent-unavailable" || node.suggestionStatus === "model-unavailable";
  const label = formatSuggestion(node.suggestion, agentName);
  if (!label) return null;

  return (
    <span
      className="team-preview-suggestion-chip"
      data-suggestion-status={node.suggestionStatus ?? "suggested"}
      data-suggestion-unavailable={unavailable ? "true" : undefined}
    >
      {label}
    </span>
  );
}

function TeamSeatCard({
  node,
  peers,
  locale,
  text,
  agentName,
  workerModels,
}: {
  node: TeamPreviewNode;
  peers: readonly WorkerDisplayCandidate[];
  locale: string;
  text: ProjectAgentTeamCopy;
  agentName: (agent: string) => string;
  workerModels?: ReadonlyMap<string, string>;
}) {
  const resolver = useWorkerDisplayNames();
  const occupied = node.presence.kind === "occupied" ? node.presence : undefined;
  const resolvedWorker = occupied
    ? resolveWorkerDisplayName(
        resolver,
        {
          sessionId: occupied.sessionId,
          recordedName: occupied.worker ?? occupied.sessionId,
          roleLabel: node.roleLabel,
        },
        peers,
        { scope: resolver.teamMemberIds.size > 0 ? "team" : "batch" },
      )
    : undefined;
  const actualModel = occupied ? workerModels?.get(occupied.sessionId) : undefined;
  const statusLabel = presenceStatusLabel(node, text, locale);

  return (
    <div
      className="team-preview-seat-card transition-colors duration-150 motion-reduce:transition-none"
      data-position-id={node.positionId}
      data-seat-change={node.change}
      data-seat-status={occupied ? occupied.status : "vacant"}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-sm font-medium text-foreground">{node.roleLabel}</span>
          {node.interimDualDuties.map((duty) => (
            <span
              key={duty.roleId}
              data-dual-duty={duty.roleId}
              className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] leading-4 text-muted-foreground"
            >
              {text.dualDuty(duty.roleLabel)}
            </span>
          ))}
          {node.change === "added" && (
            <span
              data-seat-added="true"
              className="rounded-md bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium leading-4 text-primary-text"
            >
              {text.added}
            </span>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          <span
            className={
              occupied?.status === "quota"
                ? "rounded-md border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium leading-4 text-amber-800 dark:text-amber-300"
                : "rounded-md bg-muted px-1.5 py-0.5 text-[11px] leading-4 text-muted-foreground"
            }
          >
            {statusLabel}
          </span>
          {occupied?.temporaryCover && (
            <span className="rounded-md border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium leading-4 text-amber-800 dark:text-amber-300">
              {text.temporary}
            </span>
          )}
        </div>
      </div>

      {node.roleDescription && (
        <p className="text-xs leading-relaxed text-muted-foreground">{node.roleDescription}</p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-xs">
        {occupied && resolvedWorker ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span
              data-seat-worker-name=""
              className="max-w-full truncate font-medium text-foreground"
            >
              {resolvedWorker.fullName}
            </span>
            {actualModel && (
              <span data-seat-actual-model="" className="text-muted-foreground">
                {actualModel}
              </span>
            )}
          </div>
        ) : (
          <SuggestionBadge node={node} agentName={agentName} />
        )}
      </div>
    </div>
  );
}

export function TeamClosingPositionsCallout({
  closingPositions,
  text,
}: {
  closingPositions: readonly TeamClosingPosition[];
  text: ProjectAgentTeamCopy;
}) {
  const resolver = useWorkerDisplayNames();
  if (closingPositions.length === 0) return null;

  const hasOccupied = closingPositions.some((item) => item.occupied);
  const peers: WorkerDisplayCandidate[] = closingPositions.flatMap((item) =>
    item.sessionId
      ? [
          {
            sessionId: item.sessionId,
            recordedName: item.worker ?? item.sessionId,
            roleLabel: item.roleLabel,
          },
        ]
      : [],
  );

  return (
    <section
      aria-label={text.closingPositions}
      data-closing-positions=""
      data-has-occupied={hasOccupied ? "true" : "false"}
      className="team-preview-closing-callout"
    >
      <p className="text-xs font-semibold">{text.closingPositions}</p>
      <ul className="grid gap-1.5 text-xs">
        {closingPositions.map((item) => {
          const resolved = item.sessionId
            ? resolveWorkerDisplayName(
                resolver,
                {
                  sessionId: item.sessionId,
                  recordedName: item.worker ?? item.sessionId,
                  roleLabel: item.roleLabel,
                },
                peers,
                { scope: resolver.teamMemberIds.size > 0 ? "team" : "batch" },
              )
            : undefined;
          return (
            <li
              key={item.positionId}
              data-closing-position-id={item.positionId}
              data-closing-occupied={item.occupied ? "true" : "false"}
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <span className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium">{item.roleLabel}</span>
                {resolved ? (
                  <span>{resolved.fullName}</span>
                ) : (
                  <span className="opacity-75">{text.vacant}</span>
                )}
              </span>
              <span className="rounded bg-background/80 px-1.5 py-0.5 text-[11px]">
                {text.closing}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function ProjectAgentTeamDiagram({
  projection,
  locale,
  text,
  leadDisplay,
  agentName,
  workerModels,
}: {
  projection: TeamPreviewProjection;
  locale: string;
  text: ProjectAgentTeamCopy;
  leadDisplay?: string;
  agentName: (agent: string) => string;
  workerModels?: ReadonlyMap<string, string>;
}) {
  if (projection.mode !== "template" || !projection.template || !projection.tier) {
    return null;
  }

  const allNodes = projection.stages.flatMap((stage) =>
    stage.kind === "positions" ? stage.nodes : [],
  );
  const peers: WorkerDisplayCandidate[] = allNodes.flatMap((node) =>
    node.presence.kind === "occupied"
      ? [
          {
            sessionId: node.presence.sessionId,
            recordedName: node.presence.worker ?? node.presence.sessionId,
            roleLabel: node.roleLabel,
          },
        ]
      : [],
  );

  const { plannedOutsideTierRoles, actualDelegatedRoles, actualAwaitingSpecialistRoles } =
    projection.leadSummary;
  const leadSuggestionLabel = projection.template.leadSuggestion
    ? formatSuggestion(projection.template.leadSuggestion, agentName)
    : undefined;

  return (
    <div
      className="team-preview-diagram"
      data-team-preview-diagram=""
      data-preview-tier={projection.tier.workers}
      data-preview-rule={projection.selectedRule?.ruleId ?? ""}
    >
      <div className="team-preview-lead-card" data-team-preview-lead="">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <p className="text-sm font-semibold text-foreground">{text.lead}</p>
            <span className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] leading-4 text-muted-foreground">
              {text.leadNotCounted}
            </span>
            {leadDisplay && (
              <span className="truncate text-xs text-muted-foreground">{leadDisplay}</span>
            )}
          </div>
          {leadSuggestionLabel && (
            <span className="team-preview-suggestion-chip">{leadSuggestionLabel}</span>
          )}
        </div>

        <div className="grid gap-1.5 text-xs">
          <div
            data-lead-planned-division=""
            className="flex flex-wrap items-center gap-1.5 text-muted-foreground"
          >
            <span className="font-medium text-foreground">{text.plannedDivision}</span>
            <span>·</span>
            <span>{text.leadOutsideTier}</span>
            {plannedOutsideTierRoles.length > 0 ? (
              plannedOutsideTierRoles.map((role) => (
                <span
                  key={role.roleId}
                  className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-foreground"
                >
                  {role.roleLabel}
                </span>
              ))
            ) : (
              <span className="rounded-md bg-muted px-1.5 py-0.5 text-[11px]">
                {text.allRolesStaffed}
              </span>
            )}
          </div>

          <div
            data-lead-actual-presence=""
            className="flex flex-wrap items-center gap-1.5 text-muted-foreground"
          >
            <span className="font-medium text-foreground">{text.actualPresence}</span>
            {actualDelegatedRoles.length > 0 && (
              <>
                <span>·</span>
                <span>{text.delegate}</span>
                {actualDelegatedRoles.map((role) => (
                  <span
                    key={role.roleId}
                    className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-foreground"
                  >
                    {role.roleLabel}
                  </span>
                ))}
              </>
            )}
            {actualAwaitingSpecialistRoles.length > 0 && (
              <>
                <span>·</span>
                <span>{text.awaitingSpecialist}</span>
                {actualAwaitingSpecialistRoles.map((role) => (
                  <span
                    key={role.roleId}
                    className="rounded-md border border-border bg-background px-1.5 py-0.5 text-[11px]"
                  >
                    {role.roleLabel}
                  </span>
                ))}
              </>
            )}
          </div>
        </div>
      </div>

      <ol aria-label={text.roster} className="grid gap-2">
        {projection.stages.map((stage) => (
          <li key={stage.key} className="grid gap-1.5">
            <ArrowDown aria-hidden="true" className="mx-auto size-4 text-muted-foreground" />
            {stage.kind === "approval" ? (
              <span className="rounded-md border border-border bg-card px-2.5 py-1.5 text-center text-xs font-medium text-foreground">
                {text.userApproval}
              </span>
            ) : stage.parallel ? (
              <div className="team-preview-parallel-group" data-parallel-stage="true">
                <p className="px-1 text-xs font-medium text-muted-foreground">{text.parallel} ∥</p>
                <ul className="grid gap-2 sm:grid-cols-2">
                  {stage.nodes.map((node) => (
                    <li key={node.positionId}>
                      <TeamSeatCard
                        node={node}
                        peers={peers}
                        locale={locale}
                        text={text}
                        agentName={agentName}
                        workerModels={workerModels}
                      />
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <TeamSeatCard
                node={stage.nodes[0]!}
                peers={peers}
                locale={locale}
                text={text}
                agentName={agentName}
                workerModels={workerModels}
              />
            )}
          </li>
        ))}
      </ol>

      <TeamClosingPositionsCallout closingPositions={projection.closingPositions} text={text} />
    </div>
  );
}
