import { useEffect, useRef, useState, type ComponentType } from "react";
import {
  type Access,
  type ConversationSessionSummary,
  type ProjectAgentAssignWorkersInput,
  type ProjectAgentAssignmentOptions,
  type ProjectAgentTeamCoverInput,
  type ProjectAgentTeamSaveInput,
  type ProjectAgentState,
  type ProjectAgentTeamOverview,
  type ProjectAgentTeamRosterEntry,
  type ProjectAgentTeamPosition,
  type ProjectAgentTeamSettings,
  type ProjectAgentTeamTemplate,
} from "@agentkib/web-client";
import { Minus, Plus } from "lucide-react";
import { extractProjectAgentFailure } from "../../project-agent-reasons";
import { useSessionPlatform } from "../../session-platform";
import { workerRolePresets } from "../../worker-role-presets";
import {
  createNewSessionDraftStore,
  type NewSessionDraftStore,
} from "../../new-session-composer-draft";
import { NEW_SESSION_AGENTS, newSessionAgentOf } from "../../agents/session-creation";
import type { NewSessionAgent } from "../../new-session";
import { keepNewSessionDraftUnsent, type NewSessionTarget } from "./new-session-draft";
import type { NewSessionOpenResult } from "./use-open-when-listed";
import { OperationCopy, OperationRow, TOUCH_TARGET } from "./operation-layout";
import { projectAgentTeamCopy } from "./project-agent-team-copy";
import { ProjectAgentTeamDiagram } from "./project-agent-team-diagram";
import {
  forkTeamTemplate,
  ProjectAgentTeamEditor,
  validTeamTemplate,
} from "./project-agent-team-editor";

export type ProjectAgentTeamClient = {
  read(sessionId: string, signal: AbortSignal): Promise<ProjectAgentTeamSettings>;
  save(input: ProjectAgentTeamSaveInput): Promise<ProjectAgentTeamSettings>;
  cover(input: ProjectAgentTeamCoverInput): Promise<ProjectAgentState>;
  candidates(sessionId: string, signal: AbortSignal): Promise<ProjectAgentAssignmentOptions>;
  assign(input: ProjectAgentAssignWorkersInput): Promise<unknown>;
};

export type NewTeamWorkerComposerProps = {
  target: NewSessionTarget;
  draftStore: NewSessionDraftStore;
  model?: string;
  effort?: string;
  onCreated(id: string): Promise<NewSessionOpenResult>;
};

export type RenderNewTeamWorker = ComponentType<NewTeamWorkerComposerProps>;

type TeamConfigDraft = {
  templateId: string | null;
  tier?: number;
  base: ProjectAgentTeamOverview;
  definition?: ProjectAgentTeamTemplate;
};

export function closingTeamPositions(draft: TeamConfigDraft, template?: ProjectAgentTeamTemplate) {
  if (!template) return [];
  const next = template.tiers.find(({ workers }) => workers === draft.tier);
  if (!next) return [];
  return draft.base.positions.flatMap(({ positionId, roleId, sessionId, worker }) =>
    sessionId && !next.positions.includes(positionId)
      ? [{ positionId, roleId, sessionId, worker }]
      : [],
  );
}

export function ProjectAgentTeamPanel({
  client,
  sessionId,
  overview,
  locale,
  editable,
  sessions,
  leadDisplay,
  workerModels,
  disabledAgents,
  agentName = (id) => id,
  renderNewWorker,
  choose,
  onChanged,
}: {
  client: ProjectAgentTeamClient;
  sessionId: string;
  overview: ProjectAgentTeamOverview;
  locale: string;
  editable: boolean;
  sessions?: readonly ConversationSessionSummary[];
  leadDisplay?: string;
  workerModels?: ReadonlyMap<string, string>;
  disabledAgents?: Access["disabledSessionProviders"];
  agentName?: (id: string) => string;
  renderNewWorker?: RenderNewTeamWorker;
  choose(sessionId: string): unknown;
  onChanged(): void;
}) {
  const {
    kind,
    components: { Button, SessionDialog },
  } = useSessionPlatform();
  const touch = kind === "web" ? TOUCH_TARGET : undefined;
  const text = projectAgentTeamCopy(locale);
  const [settings, setSettings] = useState<ProjectAgentTeamSettings>();
  const [draft, setDraft] = useState<TeamConfigDraft>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [retry, setRetry] = useState(0);
  const [overridePosition, setOverridePosition] = useState<string>();
  const [newWorker, setNewWorker] = useState<{
    position: ProjectAgentTeamPosition;
    target: NewSessionTarget;
    base: ProjectAgentTeamOverview;
    role: string;
  }>();
  const [assignment, setAssignment] = useState<{
    position: ProjectAgentTeamRosterEntry;
    base: ProjectAgentTeamOverview;
  }>();
  useEffect(() => {
    const abort = new AbortController();
    void client.read(sessionId, abort.signal).then(
      (value) => {
        if (abort.signal.aborted) return;
        setSettings(value);
        setError(undefined);
      },
      () => {
        if (!abort.signal.aborted) setError(text.failed);
      },
    );
    return () => abort.abort();
  }, [client, sessionId, overview.revision, overview.teamRevision, retry, text.failed]);
  const team =
    settings &&
    (settings.team.revision > overview.revision ||
      (settings.team.revision === overview.revision &&
        settings.team.teamRevision > overview.teamRevision))
      ? settings.team
      : overview;
  const current = settings?.templates.find(({ templateId }) => templateId === team.templateId);
  const roleLabel = (template: ProjectAgentTeamTemplate, roleId: string) =>
    (template.builtin && workerRolePresets(locale).find(({ id }) => id === roleId)?.label) ||
    template.roles.find((role) => role.roleId === roleId)?.label ||
    roleId;
  const templateLabel = (template: ProjectAgentTeamTemplate) =>
    template.builtin ? text.software : template.label;
  const builtin = settings?.templates.find(({ builtin }) => builtin);
  const choice =
    draft?.definition ??
    settings?.templates.find(({ templateId }) => templateId === draft?.templateId);
  const tiers = choice?.tiers.map(({ workers }) => workers) ?? [];
  const selectedTier = choice?.tiers.find(({ workers }) => workers === draft?.tier);
  const closing = draft && choice ? closingTeamPositions(draft, choice) : [];
  const changed =
    draft &&
    (draft.definition ||
      draft.templateId !== draft.base.templateId ||
      draft.tier !== draft.base.tier);
  const maySave =
    editable &&
    !busy &&
    draft &&
    changed &&
    (!draft.templateId || !!selectedTier) &&
    (!draft.definition || validTeamTemplate(draft.definition));
  const updateDraft = (value: TeamConfigDraft) => {
    setConfirmed(false);
    setDraft(value);
  };
  const run = async (change: ProjectAgentTeamSaveInput | ProjectAgentTeamCoverInput) => {
    if (!editable || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (change.operation === "lead-team-template-save") setSettings(await client.save(change));
      else {
        const { team } = await client.cover(change);
        if (team) setSettings((previous) => previous && { ...previous, team });
      }
      setDraft(undefined);
      setConfirmed(false);
      onChanged();
    } catch (failure) {
      setError(extractProjectAgentFailure(failure, locale).phrase);
      onChanged();
    } finally {
      setBusy(false);
    }
  };
  const updateTier = (tier: number) => {
    if (draft && tiers.includes(tier)) updateDraft({ ...draft, tier });
  };
  const setCover = ({
    positionId,
    sessionId: workerSessionId,
    temporaryCover,
  }: ProjectAgentTeamRosterEntry) => {
    if (!workerSessionId) return;
    void run({
      operation: "lead-team-template-cover",
      sessionId,
      workerSessionId,
      positionId,
      expectedRevision: team.revision,
      expectedTeamRevision: team.teamRevision,
      enabled: temporaryCover !== true,
    });
  };
  const startNewWorker = (positionId: string, manualAgent?: NewSessionAgent) => {
    if (!settings || !current || !team.boundary) return;
    const position = current.positions.find((item) => item.positionId === positionId);
    const agent = manualAgent ?? newSessionAgentOf(position?.suggestion.agent);
    if (!position || !agent || disabledAgents?.[agent]) return;
    setOverridePosition(undefined);
    setNewWorker({
      position: manualAgent ? { ...position, suggestion: { agent } } : position,
      target: { agent, workspaceId: settings.workspaceId },
      base: team,
      role: roleLabel(current, position.roleId),
    });
  };
  const save = () => {
    if (!draft || !maySave) return;
    if (closing.length && !confirmed) {
      setConfirmed(true);
      return;
    }
    void run({
      operation: "lead-team-template-save",
      sessionId,
      expectedRevision: draft.base.revision,
      expectedTeamRevision: draft.base.teamRevision,
      templateId: draft.templateId,
      ...(draft.templateId && draft.tier && { tier: draft.tier }),
      ...(draft.definition && { template: draft.definition }),
      ...(closing.length > 0 && {
        confirmedRemovals: closing.map(({ positionId, sessionId }) => ({ positionId, sessionId })),
      }),
    });
  };

  const actionLocked = !editable || busy || !team.boundary;
  const positionActions = (position: ProjectAgentTeamRosterEntry) => {
    const placement = current?.positions.find(
      ({ positionId }) => positionId === position.positionId,
    );
    const suggestedAgent = newSessionAgentOf(placement?.suggestion.agent);
    const offerNew = !position.sessionId && !!renderNewWorker && placement;
    const available =
      suggestedAgent &&
      !disabledAgents?.[suggestedAgent] &&
      settings?.suggestions.some(
        (item) =>
          item.templateId === current?.templateId &&
          item.positionId === position.positionId &&
          item.status === "available",
      );
    return (
      <div className="flex flex-wrap items-center gap-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={touch}
          disabled={actionLocked}
          onClick={() => {
            setDraft(undefined);
            setAssignment({ position, base: team });
          }}
        >
          {position.sessionId ? text.change : text.add}
        </Button>
        {offerNew && (
          <>
            {!available && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={text.suggestion}
                className={`opacity-60 ${touch ?? ""}`}
                disabled={
                  actionLocked || !NEW_SESSION_AGENTS.some((agent) => !disabledAgents?.[agent])
                }
                onClick={() => {
                  setDraft(undefined);
                  setOverridePosition(position.positionId);
                }}
              >
                {[
                  agentName(offerNew.suggestion.agent),
                  offerNew.suggestion.model,
                  offerNew.suggestion.effort,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={touch}
              disabled={actionLocked || !available}
              onClick={() => {
                setDraft(undefined);
                startNewWorker(position.positionId);
              }}
            >
              {text.create}
            </Button>
          </>
        )}
        {position.sessionId &&
          (position.temporaryCover || ["quota", "offline", "paused"].includes(position.status)) && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={touch}
              disabled={actionLocked}
              aria-pressed={position.temporaryCover === true}
              onClick={() => setCover(position)}
            >
              {text.temporary}
            </Button>
          )}
      </div>
    );
  };

  return (
    <>
      <OperationRow className="items-start">
        <OperationCopy title={text.title}>
          <span className="rounded-md bg-primary/10 px-2 py-0.5 text-primary-text">
            {current && team.tier !== undefined
              ? `${templateLabel(current)} · ${text.tier(team.tier)}`
              : !team.templateId
                ? text.free
                : null}
          </span>
          {current &&
            team.boundary &&
            (
              [
                ["delegate", text.delegate],
                ["cover", text.cover],
              ] as const
            ).map(
              ([key, label]) =>
                team.boundary![key].length > 0 && (
                  <div key={key} className="mt-2 flex flex-wrap items-center gap-1">
                    <span>{label}</span>
                    {team.boundary![key].map(({ roleId }) => (
                      <span key={roleId} className="rounded-md bg-muted px-1.5">
                        {roleLabel(current, roleId)}
                      </span>
                    ))}
                  </div>
                ),
            )}
        </OperationCopy>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={touch}
          disabled={!settings || !editable || busy}
          onClick={() => updateDraft({ templateId: team.templateId, tier: team.tier, base: team })}
        >
          {text.configure}
        </Button>
      </OperationRow>
      {error && !draft && (
        <OperationRow>
          <p role="alert" className="min-w-0 flex-1 text-sm text-destructive-text">
            {error}
          </p>
          {!settings && (
            <Button
              type="button"
              variant="outline"
              className={touch}
              onClick={() => setRetry((count) => count + 1)}
            >
              {text.retry}
            </Button>
          )}
        </OperationRow>
      )}
      {current && team.positions.length > 0 && (
        <OperationRow className="block space-y-2">
          <p className="text-sm font-medium">{text.roster}</p>
          <ul className="grid gap-2">
            {team.positions.map((position) => (
              <li
                key={position.positionId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2 py-1.5"
              >
                <span>{roleLabel(current, position.roleId)}</span>
                <div className="flex flex-wrap items-center gap-1 text-xs">
                  <span
                    className={
                      position.status === "quota"
                        ? "text-amber-800 dark:text-amber-300"
                        : "text-muted-foreground"
                    }
                  >
                    {text[position.status]}
                    {position.status === "quota" && position.resetsAt !== undefined
                      ? ` · ${new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(position.resetsAt)}`
                      : ""}
                  </span>
                  {position.sessionId && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={touch}
                      onClick={() => choose(position.sessionId!)}
                    >
                      {position.worker ?? text.locate}
                    </Button>
                  )}
                  {position.sessionId && workerModels?.get(position.sessionId) && (
                    <span className="text-muted-foreground">
                      {workerModels.get(position.sessionId)}
                    </span>
                  )}
                  {positionActions(position)}
                </div>
              </li>
            ))}
          </ul>
        </OperationRow>
      )}
      {overridePosition && (
        <SessionDialog
          title={text.suggestion}
          closeLabel={text.cancel}
          onClose={() => setOverridePosition(undefined)}
          bodyClassName="flex flex-wrap items-center gap-2"
        >
          {NEW_SESSION_AGENTS.filter((agent) => !disabledAgents?.[agent]).map((agent) => (
            <Button
              key={agent}
              type="button"
              variant="outline"
              className={touch}
              disabled={actionLocked}
              onClick={() => startNewWorker(overridePosition, agent)}
            >
              {agentName(agent)}
            </Button>
          ))}
        </SessionDialog>
      )}
      {newWorker && renderNewWorker && (
        <NewTeamWorker
          client={client}
          sessionId={sessionId}
          locale={locale}
          editable={editable}
          {...newWorker}
          render={renderNewWorker}
          onClose={() => setNewWorker(undefined)}
          onChanged={onChanged}
          choose={choose}
        />
      )}
      {assignment && (
        <AssignTeamPosition
          client={client}
          sessionId={sessionId}
          locale={locale}
          position={assignment.position}
          base={assignment.base}
          editable={editable}
          sessions={sessions}
          onClose={() => setAssignment(undefined)}
          onChanged={onChanged}
        />
      )}
      {draft && settings && (
        <SessionDialog
          title={text.title}
          closeLabel={text.cancel}
          onClose={() => !busy && setDraft(undefined)}
          className="md:max-w-2xl"
          bodyClassName="space-y-4"
        >
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label={text.title}>
            <Button
              type="button"
              variant={draft.templateId === null ? "default" : "outline"}
              className={touch}
              disabled={busy}
              onClick={() => updateDraft({ base: draft.base, templateId: null })}
            >
              {text.free}
            </Button>
            {settings.templates.map((template) => (
              <Button
                key={template.templateId}
                type="button"
                variant={draft.templateId === template.templateId ? "default" : "outline"}
                className={touch}
                disabled={busy}
                onClick={() =>
                  updateDraft({
                    base: draft.base,
                    templateId: template.templateId,
                    tier:
                      template.tiers.find(({ workers }) => workers === draft.tier)?.workers ??
                      template.tiers.find(({ workers }) => workers === 5)?.workers ??
                      template.tiers[0]?.workers,
                  })
                }
              >
                {templateLabel(template)}
              </Button>
            ))}
            {builtin && (
              <Button
                type="button"
                variant="outline"
                className={touch}
                disabled={busy}
                onClick={() => {
                  const source = choice ?? builtin;
                  const definition = forkTeamTemplate(source, (id) => roleLabel(source, id));
                  updateDraft({
                    base: draft.base,
                    templateId: definition.templateId,
                    tier:
                      selectedTier?.workers ??
                      source.tiers.find(({ workers }) => workers === 5)?.workers ??
                      source.tiers[0]?.workers,
                    definition,
                  });
                }}
              >
                {text.custom}
              </Button>
            )}
            {choice && !choice.builtin && !draft.definition && (
              <Button
                type="button"
                variant="outline"
                className={touch}
                disabled={busy}
                onClick={() => updateDraft({ ...draft, definition: choice })}
              >
                {text.edit}
              </Button>
            )}
          </div>
          {draft.definition && (
            <ProjectAgentTeamEditor
              text={text}
              template={draft.definition}
              disabled={busy}
              onChange={(definition) => updateDraft({ ...draft, definition })}
            />
          )}
          {choice && selectedTier && (
            <>
              <div
                className="flex flex-wrap items-center gap-2"
                role="group"
                aria-label={text.count}
              >
                <span>{text.count}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  className={touch}
                  disabled={busy || !tiers.includes(selectedTier.workers - 1)}
                  aria-label={text.fewer}
                  onClick={() => updateTier(selectedTier.workers - 1)}
                >
                  <Minus aria-hidden />
                </Button>
                <output>{selectedTier.workers}</output>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  className={touch}
                  disabled={busy || !tiers.includes(selectedTier.workers + 1)}
                  aria-label={text.more}
                  onClick={() => updateTier(selectedTier.workers + 1)}
                >
                  <Plus aria-hidden />
                </Button>
                {[2, 5, 8]
                  .filter((tier) => tiers.includes(tier))
                  .map((tier) => (
                    <Button
                      key={tier}
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={touch}
                      aria-pressed={tier === selectedTier.workers}
                      disabled={busy}
                      onClick={() => updateTier(tier)}
                    >
                      {tier}
                    </Button>
                  ))}
              </div>
              <ProjectAgentTeamDiagram
                template={choice}
                tier={selectedTier}
                team={team}
                leadDisplay={leadDisplay}
                text={text}
                roleLabel={(id) => roleLabel(choice, id)}
                renderPosition={(position) => {
                  const occupant =
                    !changed &&
                    team.positions.find((item) => item.positionId === position.positionId);
                  const prior = draft.base.positions.find(
                    (item) => item.positionId === position.positionId,
                  );
                  return (
                    <div className="grid gap-1 rounded-md border bg-background px-2 py-1.5 text-sm">
                      <span>
                        {roleLabel(choice, position.roleId)}
                        <span className="ms-2 text-muted-foreground">
                          {prior?.worker ?? text.vacant}
                        </span>
                      </span>
                      {occupant && positionActions(occupant)}
                    </div>
                  );
                }}
              />
            </>
          )}
          {confirmed && closing.length > 0 && (
            <div
              role="group"
              aria-label={text.removed}
              className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2"
            >
              <p className="font-medium">{text.removed}</p>
              <ul>
                {closing.map(({ positionId, roleId, worker }) => (
                  <li key={positionId}>
                    {current ? roleLabel(current, roleId) : roleId}
                    {worker && ` · ${worker}`}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive-text">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              className={touch}
              disabled={busy}
              onClick={() => (confirmed ? setConfirmed(false) : setDraft(undefined))}
            >
              {text.cancel}
            </Button>
            <Button
              type="button"
              variant={confirmed ? "destructive" : "default"}
              className={touch}
              disabled={!maySave}
              onClick={save}
            >
              {confirmed ? text.remove : text.save}
            </Button>
          </div>
        </SessionDialog>
      )}
    </>
  );
}

function AssignTeamPosition({
  client,
  sessionId,
  locale,
  position,
  base,
  editable,
  sessions,
  onClose,
  onChanged,
}: {
  client: ProjectAgentTeamClient;
  sessionId: string;
  locale: string;
  position: ProjectAgentTeamRosterEntry;
  base: ProjectAgentTeamOverview;
  editable: boolean;
  sessions?: readonly ConversationSessionSummary[];
  onClose(): void;
  onChanged(): void;
}) {
  const {
    kind,
    components: { Button, SessionDialog },
  } = useSessionPlatform();
  const touch = kind === "web" ? TOUCH_TARGET : undefined;
  const text = projectAgentTeamCopy(locale);
  const [options, setOptions] = useState<ProjectAgentAssignmentOptions>();
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    void client.candidates(sessionId, abort.signal).then(
      (value) => {
        if (!abort.signal.aborted) {
          setOptions(value);
          setError(undefined);
        }
      },
      (failure) => {
        if (!abort.signal.aborted) setError(extractProjectAgentFailure(failure, locale).phrase);
      },
    );
    return () => abort.abort();
  }, [client, sessionId, locale, retry]);
  const occupied = new Set(
    base.positions.flatMap((item) => (item.sessionId ? [item.sessionId] : [])),
  );
  const candidates = options?.candidates.flatMap((candidate) => {
    if (occupied.has(candidate.sessionId)) return [];
    const row = sessions?.find(({ id }) => id === candidate.sessionId);
    return row ? [{ candidate, row }] : [];
  });
  const candidate = candidates?.find(({ row }) => row.id === selected)?.candidate;
  const canAssign = editable && !busy && !!options?.capable && !!candidate && !candidate.reason;
  const assign = async () => {
    if (!candidate || !canAssign) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.assign({
        operation: "lead-assign-workers",
        sessionId,
        workers: [candidate.sessionId],
        teamPosition: {
          positionId: position.positionId,
          expectedRevision: base.revision,
          expectedTeamRevision: base.teamRevision,
          ...(position.sessionId && { replaceSessionId: position.sessionId }),
        },
      });
      if (
        !result ||
        typeof result !== "object" ||
        !("controlOutcome" in result) ||
        result.controlOutcome !== "accepted"
      )
        throw new Error("outcome_unknown");
      onChanged();
      onClose();
    } catch (failure) {
      setError(extractProjectAgentFailure(failure, locale).phrase);
      onChanged();
    } finally {
      setBusy(false);
    }
  };
  return (
    <SessionDialog
      title={position.sessionId ? text.change : text.add}
      closeLabel={text.cancel}
      onClose={() => !busy && onClose()}
      bodyClassName="space-y-3"
    >
      {position.worker && (
        <p className="rounded-lg bg-amber-500/10 p-2">
          {text.remove} · {position.worker}
        </p>
      )}
      <fieldset className="grid gap-2">
        {candidates?.map(({ candidate, row }) => (
          <label
            key={row.id}
            className="flex min-w-0 items-center gap-2 rounded-md border p-2 has-disabled:opacity-50"
          >
            <input
              type="radio"
              name="team-position-candidate"
              value={row.id}
              checked={selected === row.id}
              disabled={!editable || busy || !!candidate.reason}
              onChange={() => setSelected(row.id)}
            />
            <span className="truncate">{row.title || row.agent}</span>
          </label>
        ))}
      </fieldset>
      {error && (
        <p role="alert" className="text-sm text-destructive-text">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        {error && !options && (
          <Button
            type="button"
            variant="outline"
            className={touch}
            onClick={() => setRetry((count) => count + 1)}
          >
            {text.retry}
          </Button>
        )}
        <Button type="button" variant="outline" className={touch} disabled={busy} onClick={onClose}>
          {text.cancel}
        </Button>
        <Button type="button" className={touch} disabled={!canAssign} onClick={() => void assign()}>
          {position.sessionId ? text.change : text.add}
        </Button>
      </div>
    </SessionDialog>
  );
}

function NewTeamWorker({
  client,
  sessionId,
  position,
  target,
  role,
  base,
  render: Composer,
  locale,
  editable,
  onClose,
  onChanged,
  choose,
}: {
  client: ProjectAgentTeamClient;
  sessionId: string;
  position: ProjectAgentTeamPosition;
  target: NewSessionTarget;
  role: string;
  base: ProjectAgentTeamOverview;
  render: RenderNewTeamWorker;
  locale: string;
  editable: boolean;
  onClose(): void;
  onChanged(): void;
  choose(id: string): unknown;
}) {
  const {
    kind,
    components: { Button, SessionDialog },
  } = useSessionPlatform();
  const touch = kind === "web" ? TOUCH_TARGET : undefined;
  const text = projectAgentTeamCopy(locale);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [createdId, setCreatedId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [store] = useState(() => {
    const store = createNewSessionDraftStore();
    store.update(() => ({ text: position.openingMessage ?? text.opening(role), target }));
    return store;
  });
  const assign = async (id: string, retry = false): Promise<NewSessionOpenResult> => {
    setCreatedId(id);
    setBusy(true);
    setError(undefined);
    try {
      if (!editable) throw new Error("permission_denied");
      const active = retry ? (await client.read(sessionId, AbortSignal.timeout(8000))).team : base;
      const entry = active.positions.find(({ positionId }) => positionId === position.positionId);
      if (
        active.templateId !== base.templateId ||
        !entry ||
        (entry.sessionId && entry.sessionId !== id)
      )
        throw new Error("stale_state");
      if (entry.sessionId !== id) {
        const result = await client.assign({
          operation: "lead-assign-workers",
          sessionId,
          workers: [id],
          teamPosition: {
            positionId: position.positionId,
            expectedRevision: active.revision,
            expectedTeamRevision: active.teamRevision,
          },
        });
        if (
          !result ||
          typeof result !== "object" ||
          !("controlOutcome" in result) ||
          result.controlOutcome !== "accepted"
        )
          throw new Error("outcome_unknown");
      }
      if (!mounted.current) {
        keepNewSessionDraftUnsent(id);
        return "cancelled";
      }
      onChanged();
      onClose();
      await choose(id);
      return "opened";
    } catch (failure) {
      keepNewSessionDraftUnsent(id);
      setError(extractProjectAgentFailure(failure, locale).phrase);
      return "cancelled";
    } finally {
      setBusy(false);
    }
  };
  return (
    <SessionDialog
      title={`${text.create} · ${role}`}
      closeLabel={text.cancel}
      onClose={() => !busy && onClose()}
      className="md:max-w-2xl"
      bodyClassName="space-y-3"
    >
      {!createdId && editable && (
        <Composer
          target={target}
          draftStore={store}
          model={position.suggestion.model}
          effort={position.suggestion.effort}
          onCreated={assign}
        />
      )}
      {error && (
        <>
          <p role="alert" className="text-sm text-destructive-text">
            {error}
          </p>
          {createdId && (
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                className={touch}
                disabled={busy}
                onClick={() => choose(createdId)}
              >
                {text.locate}
              </Button>
              <Button
                type="button"
                className={touch}
                disabled={busy || !editable}
                onClick={() => void assign(createdId, true)}
              >
                {text.retry}
              </Button>
            </div>
          )}
        </>
      )}
    </SessionDialog>
  );
}
