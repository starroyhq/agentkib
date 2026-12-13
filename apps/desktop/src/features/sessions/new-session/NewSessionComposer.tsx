import { sessionProviderPolicyDisabled } from "@agentkib/session-ui";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { Popover } from "@base-ui/react/popover";
import {
  Check,
  ChevronDown,
  CircleX,
  Folder,
  FolderPlus,
  Hourglass,
  Layers,
  Search,
  Shield,
  SlidersHorizontal,
  TriangleAlert,
} from "lucide-react";
import {
  newSessionProvider,
  sessionProviderCapabilities,
  type ManagedAgent,
} from "@agentkib/web-client";
import {
  composerAttachmentCopy,
  ComposerAttachmentStrip,
  composerGoalCopy,
  ComposerGoalFields,
  ComposerPrimaryAction,
  continuedFirstMessageCopy,
  DEFAULT_NEW_SESSION_AGENT,
  HistoryReferenceChips,
  SessionPlatformProvider,
  SessionComposerToolbar,
  fillCopy,
  NEW_SESSION_AGENTS,
  NewSessionAddDraftChips,
  newSessionCopy,
  newSessionCreateFields,
  useLocalComposerAttachments,
  useNewSessionModel,
  sessionCreationDescription,
  sessionDegradationEntry,
  isNewSessionPermissionFailure,
  useNewSessionPermission,
  newSessionPermissionFallbackTitle,
  newSessionPresetChoices,
  newSessionAddCapabilities,
  planSlashOption,
  SessionComposerInput,
  slashCommandCopy,
  useNewSessionAdd,
  useNewSessionComposerDraft,
  useSessionContinuationBlocked,
  claimSessionContinuation,
  useSlashCommandMenu,
  offerNewSessionDraft,
  keepNewSessionDraftUnsent,
  type NewSessionOpenResult,
  readNewSessionTarget,
  rememberNewSessionTarget,
  type NewSessionDraft,
  type NewSessionDraftStore,
  type NewSessionTarget,
} from "@agentkib/session-ui";
import { Button } from "@agentkib/ui/button";
import { Disclosure, DisclosureSummary } from "@agentkib/ui/disclosure";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@agentkib/ui/dropdown-menu";
import { Input } from "@agentkib/ui/input";
import { AGENT_LABELS } from "@/core/agents";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { AgentIcon } from "@/features/agents/AgentIcon";
import {
  AGENT_ACCOUNT_PROFILES,
  loginRefusalAgent,
} from "@/features/settings/agent-account-login-reasons";
import { useAgentAccountLogin } from "@/features/settings/useAgentAccountLogin";
import { recentContinuationWorkspaces } from "@/features/home/home-continuations";
import { cn } from "cn";
import { sessionCopy, sessionReason } from "../conversation/session-copy";
import { composerLayoutCopy, DelayedSpinner } from "@agentkib/session-ui";
import { Dialog } from "../conversation/components/dialog";
import {
  readDesktopClipboardFiles,
  useDesktopSessionPlatform,
} from "../conversation/session-platform";
import { sessionMessageFits, sessionMessageLimit } from "@agentkib/runtime-protocol";
import { desktopNewSessionDraft } from "./desktop-new-session-draft";
import { defaultDesktopNewSessionAgent } from "./desktop-new-session-entry";
import { useDesktopNewSessionAccess } from "./desktop-new-session-access";
import { failureOf, useNewSession } from "./use-new-session";

const MAX_FILES = 10;
const NO_STARTUP_COMMANDS = [] as const;
const chip =
  "h-8 min-w-0 gap-1.5 rounded-full px-2.5 text-sm font-normal text-muted-foreground hover:text-foreground";

export interface NewSessionComposerProps {
  workspaces: Pick<WorkspaceSummary, "id" | "name" | "last_active_at">[];
  /** Agents this computer is known not to have; they stay listed, greyed, with the reason. */
  notInstalled?: ReadonlySet<string>;
  /** The workspace and Agent to start from; otherwise the ones the last new session used. */
  initial?: Partial<NewSessionTarget>;
  continuedDraft?: NewSessionDraftStore;
  onContinuedDraftConsumed?: () => void;
  editorRef?: Ref<HTMLTextAreaElement>;
  /** Opens the new session, or reports why the wait ended. */
  onCreated: (sessionId: string) => Promise<NewSessionOpenResult | void> | void;
  /** Adds a workspace without leaving this page; resolves to its id, or nothing when cancelled. */
  onAddWorkspace: () => Promise<string | undefined>;
  /** Local sessions used to enforce running-session hard blocks before inline login. */
  sessions?: readonly ConversationSessionSummary[];
  onOpenSettings: (target?: "tools-accounts") => void;
}

/**
 * Starts a session: the workspace and Agent above, the first message with its files, permissions,
 * model and effort below. The session is created first; its own composer then sends the message,
 * so a message that cannot go out stays there as the draft.
 */
export function NewSessionComposer(props: NewSessionComposerProps) {
  const { workspaces, notInstalled, onCreated, onAddWorkspace, onOpenSettings, continuedDraft } =
    props;
  const { locale, localizeMessage, tr } = useI18n();
  const copy = newSessionCopy(locale);
  const store = continuedDraft ?? desktopNewSessionDraft;
  const {
    snapshot,
    setText,
    setFiles,
    setPlanning: setStartupPlanning,
  } = useNewSessionComposerDraft(store);
  const continuationBlocked = useSessionContinuationBlocked(continuedDraft);
  const [savedTarget] = useState(readNewSessionTarget);
  const [initial] = useState(props.initial);
  const target = snapshot.draft.target;
  const connection = useDesktopNewSessionAccess();
  const platform = useDesktopSessionPlatform(connection.client);
  const agent = continuedDraft
    ? (target?.agent ?? DEFAULT_NEW_SESSION_AGENT)
    : defaultDesktopNewSessionAgent(
        [target?.agent, initial?.agent, savedTarget?.agent],
        notInstalled,
        connection.access?.disabledSessionProviders,
      );
  const agentNotInstalled = notInstalled?.has(agent) === true;
  const missingAgentReason = NEW_SESSION_AGENTS.every((item) => notInstalled?.has(item))
    ? copy.noInstalledAgent
    : `${AGENT_LABELS[agent]} · ${copy.notInstalled}`;
  const workspace = continuedDraft
    ? workspaces.find((item) => item.id === target?.workspaceId)
    : ([target?.workspaceId, initial?.workspaceId, savedTarget?.workspaceId]
        .map((candidate) => workspaces.find((item) => item.id === candidate))
        .find(Boolean) ?? recentContinuationWorkspaces(workspaces as WorkspaceSummary[], 1)[0]);
  const { text, files, historyReferences, additions, planning = false } = snapshot.draft;
  useLayoutEffect(() => {
    if (
      connection.access === undefined ||
      target ||
      !workspace ||
      (!text && !files.length && !additions && !planning)
    )
      return;
    const defaultTarget = { agent, workspaceId: workspace.id };
    store.update(({ target }) => (target ? {} : { target: defaultTarget }));
  }, [connection.access, store, target, workspace, agent, text, files.length, additions, planning]);
  const [terminalNote, setTerminalNote] = useState<{ detail: string; text: string }>();
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [agentPreset, setAgentPreset] = useState<string>();
  const [sending, setSending] = useState(false);
  const [sessionNotListed, setSessionNotListed] = useState(false);
  type Submission = {
    store: NewSessionDraftStore;
    snapshot: typeof snapshot;
    draft: NewSessionDraft;
    submittedAt: number;
    promptAtCreate: boolean;
    target: NewSessionTarget;
  };
  function consume(submission: Submission) {
    submission.store.consume(submission.snapshot, submission.draft);
    if (submission.store === continuedDraft && !submission.store.read().draft.target)
      props.onContinuedDraftConsumed?.();
  }
  // The composer stays busy until the new session opens.
  const handOff = async (sessionId: string, submission: Submission, active: boolean) => {
    rememberNewSessionTarget(submission.target);
    const reclaimDraft = submission.promptAtCreate
      ? undefined
      : offerNewSessionDraft(sessionId, submission.draft, submission.submittedAt);
    if (!active) {
      keepNewSessionDraftUnsent(sessionId);
      consume(submission);
      return;
    }
    setSending(true);
    try {
      const timedOut = (await onCreated(sessionId)) === "timed-out";
      setSessionNotListed(timedOut);
      if (!timedOut || !reclaimDraft?.()) consume(submission);
    } finally {
      setSending(false);
    }
  };
  const session = useNewSession({
    connection,
    agent,
    workspaceId: workspace?.id,
    locale,
    continuedDraft,
    readOptions: !agentNotInstalled,
  });
  const options = session.optionsData;
  const provider = newSessionProvider(agent, options);
  const showModel = provider?.create.modelPicker === true;
  const showPresets = provider?.create.agentPresets === true;
  const promptAtCreate = provider?.create.mode === "with-first-message";
  const locked = sending || session.busy;
  const {
    resourcesOffered,
    resourcesAllowed,
    goalsOffered,
    goalsAllowed,
    hideGoalBudget,
    planField,
    planOffered,
    offersPlan,
  } = newSessionAddCapabilities(
    options,
    sessionProviderCapabilities(agent)?.create,
    session.advancedAccess,
  );
  const goalCopy = composerGoalCopy(locale);
  const add = useNewSessionAdd({
    agent,
    workspaceId: workspace?.id,
    client: session.client,
    draft: snapshot.draft,
    store,
    resourceAuthority: session.resourceAuthority,
    resourcesAllowed,
    resourcesOffered,
    locked,
    resourceError: (error) => failureOf(error, locale).reason,
    resourceReason: (code) => sessionReason(locale, code).text,
  });
  const { resources, goal } = add;
  // The create request can carry the first message's text. Attachments use the opened session.
  const acceptsAttachments = (provider?.create.attachments ?? true) && !promptAtCreate;
  const addActionsScope = JSON.stringify([agent, workspace?.id, session.resourceAuthority]);
  const workspaceCatalog = provider?.create.catalogScope !== "host";
  const fileInput = useRef<HTMLInputElement>(null);
  const [fileLimit, setFileLimit] = useState(false);
  const localAttachments = useLocalComposerAttachments(files);
  const side = "bottom";

  const selectWorkspace = (id: string) => {
    if (id !== workspace?.id) {
      setAddMenuOpen(false);
      if (workspaceCatalog) {
        sessionModel.reset();
        setAgentPreset(undefined);
      }
    }
    if (id !== workspace?.id) store.selectTarget({ agent, workspaceId: id });
  };

  const [addError, setAddError] = useState("");
  // A workspace added from the menu is chosen; until the list has it, the last one stays shown.
  const addWorkspace = async () => {
    setAddError("");
    try {
      const id = await onAddWorkspace();
      if (id) selectWorkspace(id);
    } catch (error) {
      setAddError(localizeMessage(error));
    }
  };

  const sessionModel = useNewSessionModel({
    agent,
    workspaceId: workspace?.id,
    authority: session.resourceAuthority,
    options,
    provider,
  });
  const { settings: modelSettings, modelId, shownEffort, shownTier } = sessionModel;
  const verifiedOptions = options?.available ? options : undefined;
  const permission = useNewSessionPermission(agent, options, locale, session.fullAccess);
  const { permissions, selected: selectedPermission, shown: shownPermission } = permission;
  const permissionChoices = permissions?.choices ?? [];
  const permissionUnavailable =
    permission.unavailable && !(planning && planField === "permissionMode");
  const planOption = useMemo(() => planSlashOption(locale), [locale]);
  const slash = useSlashCommandMenu({
    value: text,
    options: NO_STARTUP_COMMANDS,
    enabled: offersPlan && !locked,
    catalogKnown: true,
    locale,
    side,
    label: agent === "codex" ? slashCommandCopy(locale).codexLabel : undefined,
    plan: offersPlan
      ? {
          option: planOption,
          enter: () => {
            setStartupPlanning(true);
            return true;
          },
        }
      : undefined,
    onChoose: setText,
  });
  const { presets, defaultId: defaultPreset } = newSessionPresetChoices(
    agent,
    verifiedOptions,
    locale,
    provider?.create,
  );
  const preset = presets.find((item) => item.id === (agentPreset ?? defaultPreset));

  const unavailableReason =
    !session.providerDisabled && session.options.isError && !options
      ? failureOf(session.options.error, locale).reason
      : options && !options.available
        ? sessionReason(locale, options.reason).text
        : undefined;
  const hasMessage = !!text.trim() || (acceptsAttachments && files.length > 0);
  const resourceNeedsMessage = resources.length > 0 && !hasMessage;
  const resourceNeedsReselection = resources.some((item) => !item.available);
  const goalNeedsMessage = !!goal && !hasMessage && planning && planField === "mode";
  const sendLabel = goal && !hasMessage ? sessionCopy[locale].goalCreate : copy.send;
  const canSend =
    (!continuedDraft || (!!target?.agent && promptAtCreate && !continuationBlocked)) &&
    !agentNotInstalled &&
    sessionMessageFits(
      text.trim(),
      sessionMessageLimit(session.messageTextLimitBytes, options?.messageTextLimitBytes),
    ) &&
    session.ready &&
    !!options?.available &&
    !!workspace &&
    !locked &&
    !session.unknown &&
    !permissionUnavailable &&
    (!planning || offersPlan) &&
    (!resources.length ||
      (resourcesAllowed && !resourceNeedsMessage && !resourceNeedsReselection)) &&
    (!goal || goalsAllowed) &&
    !goalNeedsMessage &&
    (acceptsAttachments || files.length === 0) &&
    !historyReferences?.length &&
    (hasMessage || !!goal);

  async function send() {
    if (!canSend || !workspace) return;
    const fields = newSessionCreateFields(
      {
        agent,
        workspaceId: workspace.id,
        model: sessionModel.model,
        effort: sessionModel.effort,
        serviceTierId: sessionModel.chosenTier,
        shownModel: modelId,
        permission: permission.requested,
        planning,
        preset: agentPreset,
        fullAccess: session.fullAccess,
      },
      options,
      provider?.create,
    );
    const submission: Submission = {
      store,
      snapshot,
      submittedAt: Date.now(),
      promptAtCreate,
      target: { workspaceId: workspace.id, agent },
      draft: {
        text,
        files,
        ...(resources.length ? { resources } : {}),
        ...(goal ? { goal } : {}),
      },
    };
    const continuation = continuedDraft
      ? claimSessionContinuation(continuedDraft, snapshot, submission.target)
      : undefined;
    if (continuedDraft && !continuation) return;
    setSending(true);
    setSessionNotListed(false);
    try {
      await session.create(
        promptAtCreate ? { ...fields, prompt: text } : fields,
        (sessionId, active) => handOff(sessionId, submission, active),
        continuation,
      );
    } finally {
      continuation?.cancelUnsent();
      setSending(false);
    }
  }

  function addFiles(list: File[]) {
    if (!acceptsAttachments) return;
    const room = MAX_FILES - files.length;
    setFileLimit(list.length > room);
    if (room > 0) setFiles((current) => [...current, ...list.slice(0, room)]);
  }

  const accountLogin = useAgentAccountLogin({ sessions: props.sessions });
  const terminalDetail = session.failure?.detail?.replaceAll("_", "-");
  const creation = sessionCreationDescription(agent);
  const loginFailureAgent = accountLogin.available
    ? loginRefusalAgent(agent, terminalDetail)
    : undefined;
  const failureLoginRunningCount = loginFailureAgent
    ? accountLogin.runningCountFor(loginFailureAgent)
    : 0;
  const unavailableLoginAgent =
    !agentNotInstalled && accountLogin.available
      ? loginRefusalAgent(agent, options?.reason)
      : undefined;
  const unavailableLoginRunningCount = unavailableLoginAgent
    ? accountLogin.runningCountFor(unavailableLoginAgent)
    : 0;
  const terminalAction = loginFailureAgent
    ? undefined
    : creation?.terminalAction?.(terminalDetail, locale);
  const openTerminal = async () => {
    if (!terminalAction || !terminalDetail || !workspace) return;
    try {
      const result = await terminalAction.open(session.client, workspace.id);
      setTerminalNote({
        detail: terminalDetail,
        text: terminalAction.opened.replace("{terminal}", result.terminal),
      });
    } catch {
      setTerminalNote({ detail: terminalDetail, text: terminalAction.failed });
    }
  };

  const renderInlineAccountLogin = (
    targetAgent: NonNullable<typeof loginFailureAgent>,
    runningCount: number,
  ) => {
    const isApp = AGENT_ACCOUNT_PROFILES[targetAgent].launcher === "application";
    const label = isApp ? tr("settings.accounts.openApp") : tr("settings.accounts.signIn");
    const blocked = runningCount > 0;
    return (
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-account-guard={blocked ? "running" : undefined}
        disabled={blocked || accountLogin.launchingAgent === targetAgent}
        title={
          blocked
            ? tr("settings.accounts.blocked.runningCount", { count: runningCount })
            : undefined
        }
        aria-label={tr("settings.accounts.actionAria", {
          action: label,
          agent: AGENT_LABELS[targetAgent],
        })}
        onClick={(event) =>
          accountLogin.requestLogin(targetAgent, { trigger: event.currentTarget })
        }
      >
        {label}
      </Button>
    );
  };

  const notice = session.unknown ? (
    <Notice tone="warning" icon={<Hourglass className="size-3.5" />}>
      {copy.unknown}
    </Notice>
  ) : session.failure ? (
    <Notice
      tone="error"
      icon={<CircleX className="size-3.5" />}
      action={
        loginFailureAgent ? (
          renderInlineAccountLogin(loginFailureAgent, failureLoginRunningCount)
        ) : terminalAction ? (
          <Button type="button" size="sm" variant="outline" onClick={() => void openTerminal()}>
            {terminalAction.label}
          </Button>
        ) : undefined
      }
    >
      {session.failure.detail === "session-busy" && creation?.busy
        ? creation.busy[locale]
        : session.failure.detail === "dsh-create-model-not-applied" ||
            isNewSessionPermissionFailure(session.failure.detail)
          ? session.failure.reason
          : fillCopy(copy.notCreated, { reason: session.failure.reason })}
      {loginFailureAgent && failureLoginRunningCount > 0 && (
        <span className="mt-1 block">
          {tr("settings.accounts.blocked.runningCount", { count: failureLoginRunningCount })}
        </span>
      )}
      {terminalNote && terminalNote.detail === terminalDetail && (
        <span className="mt-1 block">{terminalNote.text}</span>
      )}
      {session.failure.detail && !sessionDegradationEntry(agent) && (
        <Disclosure className="mt-1">
          <DisclosureSummary>{copy.details}</DisclosureSummary>
          <code className="break-all">{session.failure.detail}</code>
        </Disclosure>
      )}
    </Notice>
  ) : sessionNotListed ? (
    <Notice tone="error" icon={<CircleX className="size-3.5" />}>
      {copy.notListed}
    </Notice>
  ) : agentNotInstalled || unavailableReason ? (
    <Notice
      tone="warning"
      icon={<TriangleAlert className="size-3.5" />}
      action={
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {unavailableLoginAgent &&
            renderInlineAccountLogin(unavailableLoginAgent, unavailableLoginRunningCount)}
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0 text-xs"
            onClick={() =>
              unavailableLoginAgent ? onOpenSettings("tools-accounts") : onOpenSettings()
            }
          >
            {agentNotInstalled ? tr("settings.section.tools") : copy.openSettings}
          </Button>
        </div>
      }
    >
      {agentNotInstalled
        ? missingAgentReason
        : fillCopy(copy.agentUnavailable, { reason: unavailableReason ?? "" })}
      {unavailableLoginAgent && unavailableLoginRunningCount > 0 && (
        <span className="mt-1 block">
          {tr("settings.accounts.blocked.runningCount", { count: unavailableLoginRunningCount })}
        </span>
      )}
    </Notice>
  ) : addError ? (
    <Notice tone="error" icon={<CircleX className="size-3.5" />}>
      {addError}
    </Notice>
  ) : fileLimit ? (
    <Notice tone="muted">{sessionCopy[locale].limit}</Notice>
  ) : null;

  if (!workspaces.length && !continuedDraft)
    return (
      <section className="grid justify-items-start gap-2 rounded-2xl border border-dashed border-border bg-card p-5">
        <FolderPlus className="size-5 text-muted-foreground" aria-hidden />
        <h2 className="text-sm font-semibold">{copy.noWorkspace}</h2>
        {addError && (
          <p role="alert" className="text-xs text-destructive-text">
            {addError}
          </p>
        )}
        <Button variant="outline" onClick={() => void addWorkspace()}>
          <FolderPlus size={15} aria-hidden />
          {copy.addWorkspaceButton}
        </Button>
      </section>
    );

  return (
    <section aria-label={copy.newSession} className="@container grid w-full gap-2">
      {notice}
      <div className="flex min-w-0 items-center gap-1">
        {continuedDraft ? (
          <span className="flex min-w-0 items-center gap-1.5 px-2.5 text-sm text-muted-foreground">
            <Folder className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{workspace?.name ?? copy.workspace}</span>
            <AgentIcon agent={agent} compact />
            <span>{AGENT_LABELS[agent]}</span>
          </span>
        ) : (
          <>
            <WorkspacePicker
              workspaces={workspaces}
              selected={workspace?.id}
              side={side}
              disabled={locked}
              onSelect={selectWorkspace}
              onAdd={() => void addWorkspace()}
            />
            <DropdownMenu>
              <DropdownMenuTrigger
                render={<Button variant="ghost" className={chip} disabled={locked} />}
                aria-label={`${copy.agent}: ${AGENT_LABELS[agent]}`}
              >
                <AgentIcon agent={agent} compact />
                <span className="truncate @max-[28rem]:sr-only">{AGENT_LABELS[agent]}</span>
                {unavailableReason && (
                  <TriangleAlert className="size-3.5 shrink-0 text-amber-600" aria-hidden />
                )}
                <ChevronDown className="size-3.5 shrink-0" aria-hidden />
              </DropdownMenuTrigger>
              <DropdownMenuContent className="w-60">
                {NEW_SESSION_AGENTS.filter(
                  (item) => !sessionProviderPolicyDisabled(session, item),
                ).map((item) => (
                  <DropdownMenuItem
                    key={item}
                    disabled={notInstalled?.has(item) || !!session.disabledSessionProviders?.[item]}
                    onClick={() => {
                      if (item === agent) return;
                      store.selectTarget({ agent: item, workspaceId: workspace?.id ?? "" });
                      sessionModel.reset();
                      permission.reset();
                      setStartupPlanning(false);
                      setAgentPreset(undefined);
                      setAddMenuOpen(false);
                    }}
                  >
                    <AgentIcon agent={item} compact />
                    <span className="min-w-0 flex-1 truncate">{AGENT_LABELS[item]}</span>
                    {item === agent && <Check className="size-4" aria-hidden />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
        {showPresets && presets.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant="ghost" className={chip} disabled={locked} />}
            >
              <Layers className="size-3.5 shrink-0" aria-hidden />
              <span className="@max-[28rem]:sr-only">{copy.preset}</span>
              <span className="truncate text-foreground">{preset?.name ?? ""}</span>
              <ChevronDown className="size-3.5 shrink-0" aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent className="w-64">
              {presets.map((item) => (
                <DropdownMenuItem
                  key={item.id}
                  disabled={!!item.disabledReason}
                  onClick={() => setAgentPreset(item.id)}
                >
                  <span className="grid min-w-0 flex-1">
                    <span className="truncate">{item.name}</span>
                    {item.description && (
                      <span className="text-xs text-muted-foreground">{item.description}</span>
                    )}
                  </span>
                  {item.id === preset?.id && <Check className="size-4" aria-hidden />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {showPresets && presets.length === 0 && (
          <UnavailableOptionButton
            label={copy.preset}
            loading={session.optionsLoading}
            className={chip}
            icon={<Layers className="size-3.5 shrink-0" aria-hidden />}
          />
        )}
      </div>
      <SessionComposerInput
        editor={{
          "aria-label": copy.message,
          ref: props.editorRef,
          value: text,
          placeholder: planning ? sessionCopy[locale].planPlaceholder : copy.placeholder,
          disabled: locked || session.providerDisabled,
          onChange: (event) => setText(event.target.value),
          ...slash.inputProps,
        }}
        onSubmit={() => void send()}
        onEditorKeyDown={slash.onKeyDown}
        canSubmitFromKeyboard={() => canSend}
        attachments={{
          inputRef: fileInput,
          label: copy.attach,
          disabled: locked || !acceptsAttachments,
          scope: addActionsScope,
          onFiles: addFiles,
        }}
        readClipboardFiles={
          globalThis.document?.documentElement.dataset.platform === "macos"
            ? readDesktopClipboardFiles
            : undefined
        }
        afterEditor={slash.menu}
        beforeEditor={
          <>
            {continuedDraft && (!!files.length || !!historyReferences?.length) && (
              <p role="status" className="px-2 text-xs text-muted-foreground">
                {continuedFirstMessageCopy(locale)}
              </p>
            )}
            {!!historyReferences?.length && (
              <SessionPlatformProvider platform={platform}>
                <HistoryReferenceChips
                  access={connection.access ?? undefined}
                  locale={locale}
                  references={historyReferences}
                  message={text}
                  disabled={locked}
                  onRemove={(removed) =>
                    store.update((draft) => ({
                      historyReferences: draft.historyReferences?.filter(
                        (entry) => entry !== removed,
                      ),
                    }))
                  }
                />
              </SessionPlatformProvider>
            )}
            <ComposerAttachmentStrip
              items={localAttachments.items}
              copy={{
                listLabel: composerAttachmentCopy(locale).listLabel,
                preview: sessionCopy[locale].previewAttachment,
                uploading: sessionCopy[locale].uploading,
                uploadFailed: sessionCopy[locale].uploadFailed,
                retry: composerLayoutCopy[locale].retry,
                remove: (name) => fillCopy(copy.removeFile, { name }),
              }}
              removeDisabled={locked || session.unknown}
              onPreview={(item) => localAttachments.setPreviewKey(item.key)}
              onPreviewError={(item) => localAttachments.markPreviewUnavailable(item.key)}
              onRemove={(item) => {
                const index = localAttachments.items.findIndex((entry) => entry.key === item.key);
                if (index < 0) return;
                setFileLimit(false);
                setFiles((current) => current.filter((_, at) => at !== index));
              }}
            />
            <NewSessionAddDraftChips
              locale={locale}
              resources={resources}
              disabled={locked}
              onRemoveResource={(id) =>
                add.setResources(resources.filter((item) => item.id !== id))
              }
            />
            {resourceNeedsReselection && (
              <p className="px-2 text-xs text-muted-foreground">
                {sessionCopy[locale].resourceRemoved}
              </p>
            )}
          </>
        }
        toolbar={
          <SessionComposerToolbar
            locale={locale}
            add={{
              scope: addActionsScope,
              label: sessionCopy[locale].addContext,
              disabled: locked,
              side: side,
              open: addMenuOpen && !locked,
              onOpenChange: setAddMenuOpen,
              attachment: {
                disabled: !acceptsAttachments || files.length >= MAX_FILES,
                onPick: () => fileInput.current?.click(),
              },
              resources: add.resourceBrowser,
              goal: goalsOffered
                ? {
                    selected: !!goal,
                    disabled: !goalsAllowed,
                    onOpen: add.openGoal,
                  }
                : undefined,
              plan:
                planOffered || planning
                  ? {
                      active: planning,
                      disabled: !planning && !offersPlan,
                      onToggle: () => setStartupPlanning(!planning),
                    }
                  : undefined,
            }}
            permission={
              permissions
                ? {
                    label: shownPermission?.name,
                    title: permissions.title,
                    risky: shownPermission?.risky,
                    disabled: locked,
                    side: side,
                    items:
                      planning && planField === "permissionMode"
                        ? permissionChoices.map((item) => ({ ...item, disabled: true }))
                        : permissionChoices,
                    selected: selectedPermission?.id,
                    onSelect: permission.select,
                  }
                : undefined
            }
            permissionFallback={
              provider && !permissions ? (
                <UnavailableOptionButton
                  label={
                    shownPermission?.name ??
                    newSessionPermissionFallbackTitle(agent, locale) ??
                    copy.permission
                  }
                  loading={session.optionsLoading}
                  className="h-11 min-w-11 rounded-full px-2.5 text-sm font-normal text-muted-foreground"
                  icon={<Shield className="size-3.5 shrink-0" aria-hidden />}
                />
              ) : undefined
            }
            plan={
              planning
                ? {
                    disabled: locked,
                    onRemove: () => setStartupPlanning(false),
                  }
                : undefined
            }
            goal={
              goal
                ? {
                    detail: goal.objective,
                    disabled: locked,
                    onOpen: add.openGoal,
                    onRemove: add.clearGoal,
                  }
                : undefined
            }
            model={
              showModel && modelSettings
                ? {
                    scope: sessionModel.scope,
                    settings: modelSettings,
                    selection: { modelId, effort: shownEffort, serviceTierId: shownTier },
                    disabled: locked,
                    saving: false,
                    side: side,
                    modelDefault: provider?.models.modelDefault ?? true,
                    clearEffort: sessionModel.canClearEffort,
                    onOpen: () => undefined,
                    onChange: sessionModel.change,
                  }
                : undefined
            }
            modelFallback={
              showModel && !modelSettings ? (
                <UnavailableOptionButton
                  label={copy.model}
                  loading={session.optionsLoading}
                  className="h-9 min-w-9 max-w-64 rounded-full px-2 text-sm font-normal"
                  icon={<SlidersHorizontal className="size-3.5 shrink-0" aria-hidden />}
                />
              ) : undefined
            }
            action={
              <ComposerPrimaryAction label={sendLabel} disabled={!canSend} loading={locked} />
            }
          />
        }
      />
      {localAttachments.preview?.previewUrl && (
        <Dialog
          title={`${sessionCopy[locale].previewAttachment}: ${localAttachments.preview.name}`}
          closeLabel={sessionCopy[locale].close}
          onClose={() => localAttachments.setPreviewKey(undefined)}
        >
          <img
            src={localAttachments.preview.previewUrl}
            alt={localAttachments.preview.name}
            className="mx-auto max-h-[65dvh] max-w-full object-contain"
            onError={() =>
              localAttachments.preview &&
              localAttachments.markPreviewUnavailable(localAttachments.preview.key)
            }
          />
        </Dialog>
      )}
      {add.goalEditor && (
        <Dialog
          panel
          title={goalCopy.title}
          closeLabel={goalCopy.close}
          onClose={add.closeGoal}
          footer={
            <Button
              type="button"
              disabled={locked || !goalsAllowed || !add.goalValid}
              onClick={add.saveGoal}
            >
              {goalCopy.saveDraft}
            </Button>
          }
        >
          <ComposerGoalFields
            locale={locale}
            objective={add.goalEditor.objective}
            budget={add.goalEditor.budget}
            hideBudget={hideGoalBudget}
            disabled={locked || !goalsAllowed}
            onObjectiveChange={(objective) => add.editGoal({ objective })}
            onBudgetChange={(budget) => add.editGoal({ budget })}
          />
        </Dialog>
      )}
      {accountLogin.dialog}
    </section>
  );
}

function UnavailableOptionButton({
  label,
  loading,
  className,
  icon,
}: {
  label: string;
  loading: boolean;
  className: string;
  icon: ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      className={cn(className, "gap-1.5 aria-disabled:opacity-45 disabled:opacity-45")}
      disabled
      focusableWhenDisabled
      aria-label={label}
      aria-busy={loading || undefined}
    >
      {icon}
      <span className="truncate @max-[28rem]:sr-only">{label}</span>
      {loading ? (
        <span className="grid size-3.5 shrink-0 place-items-center">
          <DelayedSpinner active={loading} />
        </span>
      ) : (
        <ChevronDown className="size-3.5 shrink-0" aria-hidden />
      )}
    </Button>
  );
}

function Notice({
  tone,
  icon,
  action,
  children,
}: {
  tone: "warning" | "error" | "muted";
  icon?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "flex min-w-0 items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-5",
        tone === "error" && "border-destructive/30 bg-destructive/5 text-destructive-text",
        tone === "warning" &&
          "border-amber-500/30 bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
        tone === "muted" && "bg-card text-muted-foreground",
      )}
    >
      {icon && <span className="mt-0.5 shrink-0">{icon}</span>}
      <div className="min-w-0 flex-1">{children}</div>
      {action}
    </div>
  );
}

function WorkspacePicker({
  workspaces,
  selected,
  disabled,
  side,
  onSelect,
  onAdd,
}: {
  workspaces: NewSessionComposerProps["workspaces"];
  selected?: string;
  disabled: boolean;
  side: "top" | "bottom";
  onSelect: (id: string) => void;
  onAdd: () => void;
}) {
  const copy = newSessionCopy(useI18n().locale);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const name = workspaces.find((item) => item.id === selected)?.name ?? "";
  const recent = recentContinuationWorkspaces(workspaces as WorkspaceSummary[], 3);
  const search = query.trim().toLocaleLowerCase();
  const groups = search
    ? [
        {
          label: undefined,
          items: workspaces.filter((item) => item.name.toLocaleLowerCase().includes(search)),
        },
      ]
    : [
        { label: copy.recentWorkspaces, items: recent },
        {
          label: copy.allWorkspaces,
          items: workspaces
            .filter((item) => !recent.some((entry) => entry.id === item.id))
            .sort((left, right) => left.name.localeCompare(right.name)),
        },
      ].filter((group) => group.items.length > 0);
  const choose = (id: string) => {
    onSelect(id);
    setOpen(false);
  };
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <Popover.Trigger
        render={<Button variant="ghost" className={chip} disabled={disabled} />}
        aria-label={`${copy.workspace}: ${name}`}
      >
        <Folder className="size-3.5 shrink-0" aria-hidden />
        <span className="max-w-48 truncate text-foreground @max-[28rem]:max-w-24">{name}</span>
        <ChevronDown className="size-3.5 shrink-0" aria-hidden />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner align="start" sideOffset={6} className="z-50">
          <Popover.Popup className="grid w-64 gap-1 rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-none">
            <label className="flex items-center gap-2 rounded-md border border-border px-2">
              <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <Input
                autoFocus
                className="h-8 min-w-0 flex-1 border-0 bg-transparent px-0 text-sm shadow-none focus-visible:ring-0 dark:bg-transparent"
                placeholder={copy.searchWorkspaces}
                aria-label={copy.searchWorkspaces}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  const first = groups[0]?.items[0];
                  if (event.key === "Enter" && first) {
                    event.preventDefault();
                    choose(first.id);
                  }
                }}
              />
            </label>
            <div className="max-h-72 overflow-y-auto">
              {groups.length === 0 && (
                <p className="px-2 py-2 text-xs text-muted-foreground">{copy.noWorkspaceMatch}</p>
              )}
              {groups.map((group) => (
                <div key={group.label ?? "matches"} role="group" aria-label={group.label}>
                  {group.label && (
                    <p className="px-2 pt-2 pb-1 text-xs text-muted-foreground">{group.label}</p>
                  )}
                  {group.items.map((item) => (
                    <Button
                      key={item.id}
                      variant="ghost"
                      className="h-auto w-full justify-start gap-2 rounded-md px-2 py-1.5 text-left text-sm font-normal"
                      aria-pressed={item.id === selected}
                      onClick={() => choose(item.id)}
                    >
                      <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">{item.name}</span>
                      {item.id === selected && <Check className="size-4" aria-hidden />}
                    </Button>
                  ))}
                </div>
              ))}
            </div>
            <Button
              variant="ghost"
              className="h-9 w-full justify-start rounded-none border-t border-border px-2 text-muted-foreground"
              onClick={() => {
                setOpen(false);
                onAdd();
              }}
            >
              <FolderPlus className="size-3.5" aria-hidden />
              {copy.addWorkspace}
            </Button>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
