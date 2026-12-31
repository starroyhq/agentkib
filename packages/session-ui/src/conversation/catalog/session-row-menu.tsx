import {
  permanentDeleteButtonClassName,
  SessionDeleteImpact,
} from "../sessions/session-delete-impact";
import { useKeepWindowedSessionRow } from "../../windowed-session-rows";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  Archive,
  ArchiveRestore,
  ClipboardCopy,
  FolderOpen,
  GitBranch,
  Mail,
  MailOpen,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Terminal,
  Trash2,
} from "lucide-react";
import { publishSessionInvalidation } from "@agentkib/conversation-state";
import {
  ApiError,
  REMOTE_ERROR_CODES,
  managedAgentOf,
  runSessionManagement,
  sessionDetailCapabilities,
  sessionManagementCapabilities,
  sessionManagementFeatures,
  type ConversationReadState,
  type ConversationReadStateMark,
  type ConversationSessionSummary,
  type SessionCapabilities,
  type SessionManagementAction,
  type SessionManagementFeatures,
  type WebClient,
} from "@agentkib/web-client";
import { sessionResumeCommandLoader } from "../../agents/session-continuation";
import { useDelayedBusy } from "../../delayed-busy";
import { CLAUDE_MISSING_HISTORY_REASON } from "../../reason-code-presentation";
import type { InteractionLocale } from "../../interaction-model";
import type { SessionPlatform } from "../../session-platform";
import { retryBusyRead } from "../../session-read-retry";
import {
  MenuCapabilitySkeleton,
  createSessionMenuCapabilitiesCache,
  runSharedMenuRead,
  sessionMenuCapabilityKey,
  useSessionMenuCapabilitiesCache,
  type SessionMenuCapabilitiesCache,
  type SessionMenuCapabilityView,
} from "./session-menu-capabilities";

function isResumeCommandScopeRefusal(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 403 &&
    (error.code === REMOTE_ERROR_CODES.workspaceNotAuthorized ||
      error.code === REMOTE_ERROR_CODES.accessChanged)
  );
}

const pinCopy = {
  "zh-CN": {
    pin: "置顶会话",
    unpin: "取消置顶",
    pinned: "已置顶",
    failed: "无法更改会话的置顶状态。",
  },
  "zh-Hant": {
    pin: "釘選對話",
    unpin: "取消釘選",
    pinned: "已釘選",
    failed: "無法變更對話的釘選狀態。",
  },
  "en-US": {
    pin: "Pin session",
    unpin: "Unpin session",
    pinned: "Pinned",
    failed: "Couldn't change the session's pin status.",
  },
  "ja-JP": {
    pin: "セッションをピン留め",
    unpin: "ピン留めを解除",
    pinned: "ピン留め済み",
    failed: "セッションのピン留めを変更できませんでした。",
  },
};

const sidebarCopy = {
  "zh-CN": {
    id: "复制 AgentKib 会话 ID",
    resume: "复制恢复命令",
    workspace: "在访达中打开工作区",
    workspaceOther: "打开工作区文件夹",
    failed: "操作未能完成。",
  },
  "zh-Hant": {
    id: "複製 AgentKib 對話 ID",
    resume: "複製恢復命令",
    workspace: "在 Finder 中打開工作區",
    workspaceOther: "打開工作區資料夾",
    failed: "無法完成操作。",
  },
  "en-US": {
    id: "Copy AgentKib session ID",
    resume: "Copy resume command",
    workspace: "Open workspace in Finder",
    workspaceOther: "Open workspace folder",
    failed: "The action could not be completed.",
  },
  "ja-JP": {
    id: "AgentKib セッション ID をコピー",
    resume: "再開コマンドをコピー",
    workspace: "Finder でワークスペースを開く",
    workspaceOther: "ワークスペースフォルダーを開く",
    failed: "操作を完了できませんでした。",
  },
};

const readStateMarkCopy = {
  "zh-CN": {
    markRead: "标为已读",
    markUnread: "标为未读",
    failed: "操作未完成",
  },
  "zh-Hant": {
    markRead: "標為已讀",
    markUnread: "標為未讀",
    failed: "操作未完成",
  },
  "en-US": {
    markRead: "Mark as read",
    markUnread: "Mark as unread",
    failed: "Action incomplete",
  },
  "ja-JP": {
    markRead: "既読にする",
    markUnread: "未読にする",
    failed: "操作を完了できませんでした",
  },
};

const capabilityStatusCopy: Record<InteractionLocale, { failed: string; retry: string }> = {
  "zh-CN": { failed: "读取失败", retry: "重试" },
  "zh-Hant": { failed: "讀取失敗", retry: "重試" },
  "en-US": { failed: "Failed to load", retry: "Retry" },
  "ja-JP": { failed: "読み込み失敗", retry: "再試行" },
};

const staleMenuCopy: Record<InteractionLocale, string> = {
  "zh-CN": "会话状态已更新，请重新打开菜单后再试",
  "zh-Hant": "對話狀態已更新，請重新開啟選單後再試",
  "en-US": "Session state changed while the menu was open; reopen the menu to try again",
  "ja-JP":
    "メニュー表示中にセッションの状態が更新されたため、もう一度メニューを開いて選択してください",
};

function managementFeaturesFromCapabilities(
  session: { id: string; agent: string },
  capabilities: SessionCapabilities | undefined,
): SessionManagementFeatures | undefined {
  if (!capabilities || capabilities.sessionId !== session.id || !capabilities.features)
    return undefined;
  const agent = managedAgentOf(session.agent);
  if (!agent) return undefined;
  const features: SessionManagementFeatures = {};
  if (capabilities.reason) features.sessionReason = capabilities.reason;
  if (capabilities.provider?.projectAgent)
    features.projectAgent = capabilities.provider.projectAgent;
  for (const action of sessionManagementCapabilities(agent, capabilities)) {
    const feature = capabilities.features[action];
    if (feature) features[action] = feature;
  }
  return features;
}

export interface ManualReadStateTarget {
  mark: ConversationReadStateMark;
  expectedVersion: string;
  seenResultId: string | null;
}

export function manualReadStateTarget(
  readState: ConversationReadState | undefined,
): ManualReadStateTarget | null {
  if (!readState || readState.freshness !== "current") return null;
  if (readState.status !== "read" && readState.status !== "unread") return null;
  const expectedVersion = readState.manualVersion || readState.version;
  if (!expectedVersion) return null;
  return {
    mark: readState.status === "unread" ? "read" : "unread",
    expectedVersion,
    seenResultId: readState.latestResult?.id ?? null,
  };
}

export function hasSessionPinning(session: Pick<ConversationSessionSummary, "pinningAvailable">) {
  return session.pinningAvailable !== undefined;
}

export function SessionPinnedMark({ locale }: { locale: InteractionLocale }) {
  return (
    <Pin
      size={12}
      className="shrink-0 text-muted-foreground"
      role="img"
      aria-label={pinCopy[locale].pinned}
    />
  );
}

const readStateMarkRegistrationCache = new WeakMap<object, Map<string, boolean>>();

function readCachedReadStateMarkRegistration(host: object, scopeKey: string): boolean | undefined {
  return readStateMarkRegistrationCache.get(host)?.get(scopeKey);
}

function writeCachedReadStateMarkRegistration(host: object, scopeKey: string, registered: boolean) {
  let scoped = readStateMarkRegistrationCache.get(host);
  if (!scoped) {
    scoped = new Map<string, boolean>();
    readStateMarkRegistrationCache.set(host, scoped);
  }
  scoped.set(scopeKey, registered);
}

export type ReadStateMarkDispatch = {
  scopeKey?: string;
  version: string | null | undefined;
  manualVersion: string | null | undefined;
};

export type SessionManagementRowMenuProps = {
  session: ConversationSessionSummary;
  client: WebClient;
  locale: InteractionLocale;
  canPin?: boolean;
  pinOnly?: boolean;
  canManage?: boolean;
  readStateMark?: {
    supported?: boolean;
    available?: boolean;
    scopeKey?: string;
    getScopeKey?: () => string | undefined;
    cacheHost?: object;
    submit?: (
      expectedVersion: string,
      seenResultId: string | null,
      mark: ConversationReadStateMark,
    ) => Promise<{ readState: ConversationReadState; acknowledged: boolean; conflict?: true }>;
    onUpdated?: (readState: ConversationReadState, dispatch: ReadStateMarkDispatch) => void;
  };
  sidebar?: {
    local?: boolean;
    isMacOS?: boolean;
    onOpenWorkspace?: () => Promise<void>;
    onOpenFork?: () => void;
    workerMenu?: {
      label: string;
      open: boolean;
      onOpenChange: (open: boolean) => void;
      items: ReactNode;
    };
  };
  copy: Record<
    | "rowMenu"
    | "rename"
    | "archive"
    | "removeFromList"
    | "unarchive"
    | "fork"
    | "delete"
    | "deleteTitle"
    | "deleteConfirm"
    | "close"
    | "cancel"
    | "name",
    string
  >;
  sessionTitle: string;
  deleteDescription: string;
  components: Pick<
    SessionPlatform["components"],
    | "Button"
    | "Input"
    | "DropdownMenu"
    | "DropdownMenuTrigger"
    | "DropdownMenuContent"
    | "DropdownMenuItem"
    | "DropdownMenuSeparator"
    | "SessionDialog"
  >;
  triggerClassName: string;
  triggerSize?: "sm";
  iconSize: number;
  currentCapabilities?: SessionCapabilities;
  capabilitiesCache?: SessionMenuCapabilitiesCache;
  capabilitiesCacheScope?: string;
  extraMenuItems?: (
    features: SessionManagementFeatures | undefined,
    state: SessionMenuCapabilityView,
  ) => ReactNode;
  RenameDialog?: SessionPlatform["components"]["SessionDialog"];
  RenameFooter?: ComponentType<{ children: ReactNode }>;
  DeleteDialog?: SessionPlatform["components"]["SessionDialog"];
  prewarmOnHover?: boolean;
  errorMessage(action: SessionManagementAction, code: string): string;
  onArchiveError?(message: string): void | Promise<void>;
  onChanged?(): void;
  onDeleted?(): void;
  onRemovedFromList?(): void;
};

/** Manage a visible row with the current host grant and revision, without selecting it. */
export function SessionManagementRowMenu({
  session,
  client,
  locale,
  canPin = false,
  pinOnly = false,
  canManage: managementAllowed = true,
  readStateMark,
  sidebar,
  copy,
  sessionTitle,
  deleteDescription,
  components,
  triggerClassName,
  triggerSize,
  iconSize,
  currentCapabilities,
  capabilitiesCache,
  capabilitiesCacheScope,
  extraMenuItems,
  RenameDialog = components.SessionDialog,
  RenameFooter,
  DeleteDialog = components.SessionDialog,
  prewarmOnHover = false,
  errorMessage,
  onArchiveError,
  onChanged,
  onDeleted,
  onRemovedFromList,
}: SessionManagementRowMenuProps) {
  const {
    Button,
    Input,
    DropdownMenu,
    DropdownMenuTrigger,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    SessionDialog,
  } = components;
  const triggerId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  // When opening the confirmation, the menu must hand focus to Cancel.
  const deleteCancel = useRef<HTMLButtonElement>(null);
  const openingDelete = useRef(false);
  const retryFocusMenu = useRef<HTMLElement | null>(null);
  const workerMenu = sidebar?.workerMenu;
  const [rowOpen, setRowOpen] = useState(false);
  const open = workerMenu?.open ?? rowOpen;
  const setOpen = workerMenu?.onOpenChange ?? setRowOpen;
  const [pointerAnchor, setPointerAnchor] = useState<{ x: number; y: number }>();
  const [prewarmKey, setPrewarmKey] = useState<string>();
  const cacheHost = readStateMark?.cacheHost ?? client;
  const cacheScopeKey = readStateMark?.scopeKey ?? "";
  const latestScopeKey = useRef(readStateMark?.scopeKey);
  latestScopeKey.current = readStateMark?.scopeKey;
  const contextCache = useSessionMenuCapabilitiesCache();
  const [localCache] = useState(createSessionMenuCapabilitiesCache);
  const effectiveCache = capabilitiesCache ?? contextCache ?? localCache;
  const [probeState, setProbeState] = useState<{
    host: object;
    scopeKey: string;
    registered?: boolean;
    available: boolean;
  }>(() => ({
    host: cacheHost,
    scopeKey: cacheScopeKey,
    registered: readCachedReadStateMarkRegistration(cacheHost, cacheScopeKey),
    available: true,
  }));
  const [dialog, setDialog] = useState<
    "rename" | "delete" | "notice" | "pin-notice" | "action-notice" | null
  >(null);
  useKeepWindowedSessionRow(open || dialog !== null);
  const [noticeTitle, setNoticeTitle] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const inFlight = useRef(false);
  const { id, agent, archived, title } = session;
  const capKey = sessionMenuCapabilityKey(
    capabilitiesCacheScope ?? cacheScopeKey,
    agent,
    id,
    !!archived,
  );
  const [capState, setCapState] = useState<{
    key: string;
    status: "idle" | "loading" | "ready" | "error";
    features?: SessionManagementFeatures;
  }>({ key: capKey, status: "idle" });
  const [capRetry, setCapRetry] = useState(0);
  const [resumeState, setResumeState] = useState<{
    key: string;
    status: "idle" | "loading" | "ready" | "error";
    command?: string | null;
  }>({ key: capKey, status: "idle" });
  const [resumeRetry, setResumeRetry] = useState(0);
  const showPin = !workerMenu && hasSessionPinning(session);
  const canManage = !pinOnly && !!managedAgentOf(agent);
  const currentFeatures =
    canManage && managementAllowed
      ? managementFeaturesFromCapabilities({ id, agent }, currentCapabilities)
      : undefined;
  const cachedEntry = effectiveCache.get(capKey);
  const sameCapKey = capState.key === capKey;
  const features =
    currentFeatures ?? (sameCapKey ? capState.features : undefined) ?? cachedEntry?.features;
  const capFailed =
    open &&
    canManage &&
    managementAllowed &&
    !features &&
    sameCapKey &&
    capState.status === "error";
  const capFirstLoading = open && canManage && managementAllowed && !features && !capFailed;
  const showCapSkeleton = useDelayedBusy(capFirstLoading, 300);
  const registered = sessionManagementCapabilities(
    agent,
    managementAllowed ? { reason: features?.sessionReason, features } : undefined,
  );
  const readStateProvider = !workerMenu && sessionDetailCapabilities(agent).history.readState;
  const sameProbeScope = probeState.host === cacheHost && probeState.scopeKey === cacheScopeKey;
  const cachedRegistration = readCachedReadStateMarkRegistration(cacheHost, cacheScopeKey);
  const detectedReadStateMark =
    (sameProbeScope ? probeState.registered : undefined) ?? cachedRegistration ?? false;
  const probeAvailable = sameProbeScope ? probeState.available : true;
  const readStateMarkSupported = readStateMark?.supported ?? detectedReadStateMark;
  const showReadStateMark = readStateProvider && readStateMarkSupported;
  const loadResume = sidebar?.local
    ? sessionResumeCommandLoader(agent, { local: true })
    : undefined;
  const hasClipboard = typeof navigator !== "undefined" && !!navigator.clipboard?.writeText;
  const sameResumeKey = resumeState.key === capKey;
  const resumeCommand =
    (sameResumeKey ? resumeState.command : undefined) !== undefined
      ? resumeState.command
      : cachedEntry?.resumeCommand;
  const resumeFailed =
    open &&
    !!loadResume &&
    hasClipboard &&
    resumeCommand === undefined &&
    sameResumeKey &&
    resumeState.status === "error";
  const resumeFirstLoading =
    open && !!loadResume && hasClipboard && resumeCommand === undefined && !resumeFailed;
  const showResumeSkeleton = useDelayedBusy(resumeFirstLoading, 300);
  const pin = pinCopy[locale];
  const readMark = readStateMarkCopy[locale];
  const rowCopy = sidebarCopy[locale];
  const capCopy = capabilityStatusCopy[locale];
  const pinLabel = session.pinned ? pin.unpin : pin.pin;
  const pinEnabled = canPin && session.pinningAvailable === true;
  const readTarget = manualReadStateTarget(session.readState);
  const readStateLabel =
    session.readState?.status === "read" ? readMark.markUnread : readMark.markRead;
  const readStateEnabled =
    showReadStateMark &&
    !busy &&
    readStateMark?.available !== false &&
    (readStateMark?.supported !== undefined || probeAvailable) &&
    readTarget !== null;
  const sidebarMenu = !!sidebar;
  const shouldProbeReadStateMark =
    readStateProvider && readStateMark?.supported === undefined && !pinOnly;
  useEffect(() => {
    if (!open || !shouldProbeReadStateMark || typeof client.access !== "function") return;
    const abort = new AbortController();
    client
      .access(abort.signal)
      .then((access) => {
        if (abort.signal.aborted) return;
        if (access.status === "approved") {
          const isRegistered = access.readStateMarkVersion === 1;
          writeCachedReadStateMarkRegistration(cacheHost, cacheScopeKey, isRegistered);
          setProbeState({
            host: cacheHost,
            scopeKey: cacheScopeKey,
            registered: isRegistered,
            available: true,
          });
        } else {
          setProbeState({
            host: cacheHost,
            scopeKey: cacheScopeKey,
            registered: readCachedReadStateMarkRegistration(cacheHost, cacheScopeKey),
            available: false,
          });
        }
      })
      .catch(() => {
        if (abort.signal.aborted) return;
        setProbeState({
          host: cacheHost,
          scopeKey: cacheScopeKey,
          registered: readCachedReadStateMarkRegistration(cacheHost, cacheScopeKey),
          available: false,
        });
      });
    return () => abort.abort();
  }, [open, shouldProbeReadStateMark, client, cacheHost, cacheScopeKey]);
  useEffect(() => {
    if (currentFeatures) effectiveCache.setFeatures(capKey, currentFeatures);
  }, [effectiveCache, capKey, currentFeatures]);

  const warming = open || (prewarmOnHover && prewarmKey === capKey);

  useEffect(() => {
    if (!warming || !canManage || !managementAllowed || currentFeatures) return;
    const cached = effectiveCache.get(capKey)?.features;
    if (!open && cached !== undefined) return;
    const closeAbort = new AbortController();
    runSharedMenuRead({
      scope: effectiveCache,
      flightKey: `features:${capKey}`,
      prewarm: !open,
      signal: closeAbort.signal,
      execute: (requestSignal) =>
        retryBusyRead(
          () => sessionManagementFeatures(client, { id, agent }, requestSignal),
          requestSignal,
        ),
      onSettledValue: (value) => {
        effectiveCache.setFeatures(capKey, value);
      },
    })
      .then((value) => {
        if (closeAbort.signal.aborted) return;
        setCapState({ key: capKey, status: "ready", features: value });
      })
      .catch(() => {
        if (closeAbort.signal.aborted || !open) return;
        if (cached) return;
        setCapState({ key: capKey, status: "error" });
      });
    return () => {
      closeAbort.abort();
    };
  }, [
    open,
    warming,
    canManage,
    managementAllowed,
    currentFeatures,
    client,
    id,
    agent,
    capKey,
    effectiveCache,
    capRetry,
  ]);

  useEffect(() => {
    if (!warming || !loadResume || !hasClipboard) return;
    const cached = effectiveCache.get(capKey)?.resumeCommand;
    if (!open && cached !== undefined) return;
    const closeAbort = new AbortController();
    runSharedMenuRead({
      scope: effectiveCache,
      flightKey: `resume:${capKey}`,
      prewarm: !open,
      signal: closeAbort.signal,
      execute: (requestSignal) => loadResume(client, id, requestSignal),
      onSettledValue: (result) => {
        const command = result.available && result.command.trim() ? result.command : null;
        effectiveCache.setResumeCommand(capKey, command);
      },
    }).then(
      (result) => {
        if (closeAbort.signal.aborted) return;
        const command = result.available && result.command.trim() ? result.command : null;
        setResumeState({ key: capKey, status: "ready", command });
      },
      (error) => {
        if (closeAbort.signal.aborted) return;
        if (isResumeCommandScopeRefusal(error)) {
          effectiveCache.delete(capKey);
          setResumeState({ key: capKey, status: "ready", command: null });
          return;
        }
        if (!open || cached !== undefined) return;
        setResumeState({ key: capKey, status: "error" });
      },
    );
    return () => {
      closeAbort.abort();
    };
  }, [open, warming, loadResume, hasClipboard, client, id, capKey, effectiveCache, resumeRetry]);

  useEffect(() => {
    if (!prewarmOnHover) return;
    const button = trigger.current;
    const row = button?.closest<HTMLElement>("[data-session-menu-row]");
    const warm = () => setPrewarmKey(capKey);
    const cool = () => setPrewarmKey((current) => (current === capKey ? undefined : current));
    const coolButton = () => {
      if (row?.matches?.(":hover")) return;
      cool();
    };
    row?.addEventListener("pointerenter", warm, { passive: true });
    row?.addEventListener("pointerleave", cool, { passive: true });
    button?.addEventListener("pointerenter", warm, { passive: true });
    button?.addEventListener("pointerleave", coolButton, { passive: true });
    button?.addEventListener("focus", warm, { passive: true });
    button?.addEventListener("blur", coolButton, { passive: true });
    return () => {
      row?.removeEventListener("pointerenter", warm);
      row?.removeEventListener("pointerleave", cool);
      button?.removeEventListener("pointerenter", warm);
      button?.removeEventListener("pointerleave", coolButton);
      button?.removeEventListener("focus", warm);
      button?.removeEventListener("blur", coolButton);
    };
  }, [prewarmOnHover, capKey]);

  useEffect(() => {
    const row = trigger.current?.closest<HTMLElement>("[data-session-menu-row]");
    if (!sidebarMenu || !row) return;
    const onContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      returnFocus.current = null;
      setPointerAnchor({ x: event.clientX, y: event.clientY });
      setOpen(true);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
      event.preventDefault();
      returnFocus.current = event.target instanceof HTMLElement ? event.target : null;
      setPointerAnchor(undefined);
      setOpen(true);
    };
    row.addEventListener("contextmenu", onContextMenu);
    row.addEventListener("keydown", onKeyDown);
    return () => {
      row.removeEventListener("contextmenu", onContextMenu);
      row.removeEventListener("keydown", onKeyDown);
    };
  }, [sidebarMenu, setOpen]);
  if (!canManage && !showPin && !sidebar && !showReadStateMark) return null;

  const close = () => setDialog(null);
  const archiveAction = archived ? "unarchive" : "archive";
  const removesMissingHistory =
    !archived && features?.sessionReason === CLAUDE_MISSING_HISTORY_REASON;
  const archiveLabel = removesMissingHistory
    ? copy.removeFromList
    : archived
      ? copy.unarchive
      : copy.archive;
  const offers = (action: SessionManagementAction) =>
    canManage &&
    registered.includes(action) &&
    (!workerMenu || action === "rename" || action === "fork");
  const capDeferred = canManage && managementAllowed && !features;
  const confirmedUnavailable = (action: SessionManagementAction) =>
    busy || !managementAllowed || (features !== undefined && features[action]?.available !== true);
  const resumeDeferred = !!loadResume && hasClipboard && resumeCommand === undefined;
  const resumeConfirmedUnavailable = busy || !hasClipboard || resumeCommand === null;

  const latestMenuGuardRef = useRef({
    sessionId: id,
    title,
    pinned: Boolean(session.pinned),
    pinEnabled,
    readStateEnabled,
    readTarget,
    archiveAction,
    removesMissingHistory,
    confirmedUnavailable,
    resumeCommand,
    resumeConfirmedUnavailable,
  });
  latestMenuGuardRef.current = {
    sessionId: id,
    title,
    pinned: Boolean(session.pinned),
    pinEnabled,
    readStateEnabled,
    readTarget,
    archiveAction,
    removesMissingHistory,
    confirmedUnavailable,
    resumeCommand,
    resumeConfirmedUnavailable,
  };

  const notifyStaleMenuAction = (actionTitle: string) => {
    setFailure(staleMenuCopy[locale]);
    setNoticeTitle(actionTitle);
    setDialog("action-notice");
  };

  async function toggleReadState(
    expectedSessionId: string,
    expectedTarget: ManualReadStateTarget | null,
    actionTitle: string,
  ) {
    if (!expectedTarget || inFlight.current) return;
    const latest = latestMenuGuardRef.current;
    if (
      latest.sessionId !== expectedSessionId ||
      !latest.readStateEnabled ||
      !latest.readTarget ||
      latest.readTarget.mark !== expectedTarget.mark ||
      latest.readTarget.expectedVersion !== expectedTarget.expectedVersion ||
      latest.readTarget.seenResultId !== expectedTarget.seenResultId
    ) {
      notifyStaleMenuAction(actionTitle);
      return;
    }
    inFlight.current = true;
    setBusy(true);
    const dispatchScopeKey = readStateMark?.getScopeKey?.() ?? readStateMark?.scopeKey;
    const dispatch: ReadStateMarkDispatch = {
      scopeKey: dispatchScopeKey,
      version: session.readState?.version,
      manualVersion: session.readState?.manualVersion,
    };
    const isSameScope = () =>
      dispatchScopeKey === undefined ||
      (readStateMark?.getScopeKey?.() ?? latestScopeKey.current) === dispatchScopeKey;
    try {
      const result = readStateMark?.submit
        ? await readStateMark.submit(
            expectedTarget.expectedVersion,
            expectedTarget.seenResultId,
            expectedTarget.mark,
          )
        : await client.markReadState(
            expectedSessionId,
            expectedTarget.expectedVersion,
            expectedTarget.seenResultId,
            expectedTarget.mark,
          );
      if (!isSameScope()) return;
      readStateMark?.onUpdated?.(result.readState, dispatch);
      publishSessionInvalidation(client, expectedSessionId, ["catalog", "read-state"]);
      onChanged?.();
    } catch {
      if (!isSameScope()) return;
      onChanged?.();
      setFailure(readMark.failed);
      setNoticeTitle(actionTitle);
      setDialog("action-notice");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function togglePin(expectedSessionId: string, targetPinned: boolean, actionTitle: string) {
    if (inFlight.current) return;
    const latest = latestMenuGuardRef.current;
    if (
      latest.sessionId !== expectedSessionId ||
      !latest.pinEnabled ||
      !latest.pinned !== targetPinned
    ) {
      notifyStaleMenuAction(actionTitle);
      return;
    }
    inFlight.current = true;
    setBusy(true);
    try {
      await client.setSessionPinned(expectedSessionId, targetPinned);
      onChanged?.();
    } catch {
      setFailure(pin.failed);
      setDialog("pin-notice");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function run(
    action: Exclude<SessionManagementAction, "fork">,
    fields: { name?: string } = {},
  ) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setFailure("");
    try {
      const result = await runSessionManagement(client, session, action, fields);
      if (action === "archive" && removesMissingHistory && result.accepted !== true)
        throw new ApiError(409, "outcome_unknown", "unknown");
      effectiveCache.delete(capKey);
      if (action === "delete") onDeleted?.();
      else if (action === "archive" && removesMissingHistory && onRemovedFromList)
        onRemovedFromList();
      else onChanged?.();
      setDialog(null);
    } catch (error) {
      const message = errorMessage(
        action,
        error instanceof ApiError ? error.code : "session-state-unavailable",
      );
      if (action === "rename" || action === "delete") setFailure(message);
      else if (onArchiveError) await onArchiveError(message);
      else {
        setFailure(message);
        setDialog("notice");
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const capabilityView: SessionMenuCapabilityView = {
    features,
    loading: capFirstLoading,
    showSkeleton: showCapSkeleton,
    failed: capFailed,
  };
  const retryCapabilities = (event?: { currentTarget?: HTMLElement | null }) => {
    const target = event?.currentTarget;
    retryFocusMenu.current =
      target && document.activeElement && target.contains(document.activeElement)
        ? target.closest<HTMLElement>('[role="menu"]')
        : null;
    if (capFailed) {
      setCapState({ key: capKey, status: "loading" });
      setCapRetry((count) => count + 1);
    }
    if (resumeFailed) {
      setResumeState({ key: capKey, status: "loading" });
      setResumeRetry((count) => count + 1);
    }
  };
  useLayoutEffect(() => {
    if (!open || capFailed || resumeFailed) return;
    const menu = retryFocusMenu.current;
    if (!menu) return;
    retryFocusMenu.current = null;
    if (!menu.isConnected) return;
    const nextFocus =
      menu.querySelector<HTMLElement>('[role="menuitem"]:not([data-menu-capability-retry])') ??
      menu;
    nextFocus.focus({ preventScroll: true });
  }, [open, capFailed, resumeFailed]);
  const shortcut = (key: string) => (
    <span aria-hidden="true" className="ms-auto ps-4 text-xs text-muted-foreground">
      {key.toUpperCase()}
    </span>
  );
  const action = async (label: string, perform: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await perform();
    } catch {
      setFailure(rowCopy.failed);
      setNoticeTitle(label);
      setDialog("action-notice");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const error = failure && (
    <p role="alert" className="text-sm text-destructive-text">
      {failure}
    </p>
  );
  const cancel = (
    <Button
      ref={dialog === "delete" ? deleteCancel : undefined}
      type="button"
      variant="outline"
      onClick={close}
    >
      {copy.cancel}
    </Button>
  );
  const extraItems = canManage && !workerMenu ? extraMenuItems?.(features, capabilityView) : null;
  const renameActions = (
    <>
      {cancel}
      <Button type="submit" disabled={busy || !name.trim()}>
        {copy.rename}
      </Button>
    </>
  );
  return (
    <>
      <DropdownMenu
        open={open}
        triggerId={triggerId}
        onOpenChange={(value, details) => {
          const related = (details.event as { relatedTarget?: unknown } | undefined)?.relatedTarget;
          if (
            !value &&
            details.reason === "focus-out" &&
            related instanceof Element &&
            related.hasAttribute("data-menu-capability-retry") &&
            !related.isConnected
          ) {
            details.cancel();
            return;
          }
          if (value) {
            setPointerAnchor(undefined);
            returnFocus.current = null;
            openingDelete.current = false;
            retryFocusMenu.current = null;
          } else {
            retryFocusMenu.current = null;
            // Retain late capability/resume failures (>120ms) across close so the next open immediately exposes the error and Retry.
            setCapState((prev) =>
              prev.key === capKey && prev.status === "error"
                ? prev
                : { key: capKey, status: "idle" },
            );
            setResumeState((prev) =>
              prev.key === capKey && prev.status === "error"
                ? prev
                : { key: capKey, status: "idle" },
            );
          }
          setOpen(value);
        }}
      >
        <DropdownMenuTrigger
          id={triggerId}
          ref={trigger}
          render={
            <Button
              variant={workerMenu ? "bare" : "ghost"}
              size={workerMenu ? "content" : triggerSize}
              className={triggerClassName}
            />
          }
          aria-label={workerMenu?.label ?? copy.rowMenu}
          title={workerMenu?.label ?? sessionTitle}
        >
          <MoreHorizontal size={iconSize} aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          aria-label={workerMenu?.label ?? copy.rowMenu}
          data-solid-action-menu={workerMenu ? "" : undefined}
          data-worker-drawer-menu={workerMenu ? "" : undefined}
          className={
            workerMenu
              ? "z-80 w-max min-w-48 border border-border bg-popover text-popover-foreground shadow-lg"
              : "w-max min-w-48"
          }
          anchor={
            pointerAnchor && {
              getBoundingClientRect: () => new DOMRect(pointerAnchor.x, pointerAnchor.y, 0, 0),
              contextElement: trigger.current ?? undefined,
            }
          }
          align={pointerAnchor ? "start" : "end"}
          side={workerMenu && !pointerAnchor ? "top" : undefined}
          sideOffset={pointerAnchor ? 0 : workerMenu ? 4 : undefined}
          finalFocus={() =>
            openingDelete.current ? (deleteCancel.current ?? false) : (returnFocus.current ?? true)
          }
          onKeyDown={(event) => {
            if (
              event.defaultPrevented ||
              event.altKey ||
              event.ctrlKey ||
              event.metaKey ||
              event.shiftKey ||
              event.repeat ||
              event.nativeEvent.isComposing
            )
              return;
            const key = event.key.toLowerCase();
            if (!["r", "p", "a"].includes(key)) return;
            const item = event.currentTarget.querySelector<HTMLElement>(
              `[data-shortcut="${key}"]:not([aria-disabled="true"]):not([aria-busy="true"]):not([data-capability-error="true"])`,
            );
            if (item) {
              event.preventDefault();
              item.click();
            }
          }}
        >
          {(capFailed || resumeFailed) && (
            <>
              <DropdownMenuItem
                closeOnClick={false}
                data-menu-capability-error="true"
                data-menu-capability-retry="true"
                aria-label={`${capCopy.failed} · ${capCopy.retry}`}
                className="justify-between gap-2 py-1 text-xs"
                onClick={(event) => retryCapabilities(event)}
              >
                <span role="alert" className="truncate text-destructive-text">
                  {capCopy.failed}
                </span>
                <span className="ms-auto shrink-0 font-medium text-foreground">
                  {capCopy.retry}
                </span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          {offers("rename") && (
            <DropdownMenuItem
              disabled={confirmedUnavailable("rename")}
              aria-busy={capFirstLoading || undefined}
              data-capability-error={capFailed || undefined}
              closeOnClick={capDeferred ? false : undefined}
              data-shortcut="r"
              aria-keyshortcuts="R"
              onClick={() => {
                if (capDeferred) return;
                const latest = latestMenuGuardRef.current;
                if (latest.sessionId !== id || latest.confirmedUnavailable("rename")) {
                  notifyStaleMenuAction(copy.rename);
                  return;
                }
                setName(latest.title ?? "");
                setFailure("");
                setDialog("rename");
              }}
            >
              <Pencil aria-hidden="true" />
              {copy.rename}
              {showCapSkeleton ? <MenuCapabilitySkeleton /> : shortcut("r")}
            </DropdownMenuItem>
          )}
          {showPin && (
            <DropdownMenuItem
              disabled={busy || !pinEnabled}
              data-shortcut="p"
              aria-keyshortcuts="P"
              onClick={() => void togglePin(id, !session.pinned, pinLabel)}
            >
              {session.pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
              {pinLabel}
              {shortcut("p")}
            </DropdownMenuItem>
          )}
          {showReadStateMark && (
            <DropdownMenuItem
              disabled={!readStateEnabled}
              onClick={() => void toggleReadState(id, readTarget, readStateLabel)}
            >
              {session.readState?.status === "read" ? (
                <Mail aria-hidden="true" />
              ) : (
                <MailOpen aria-hidden="true" />
              )}
              {readStateLabel}
            </DropdownMenuItem>
          )}
          {extraItems}
          {sidebar && (
            <>
              {(offers("rename") || showPin || showReadStateMark || Boolean(extraItems)) && (
                <DropdownMenuSeparator />
              )}
              {offers("fork") && (
                <DropdownMenuItem
                  disabled={confirmedUnavailable("fork") || !sidebar.onOpenFork}
                  aria-busy={(!!sidebar.onOpenFork && capFirstLoading) || undefined}
                  data-capability-error={(!!sidebar.onOpenFork && capFailed) || undefined}
                  closeOnClick={capDeferred ? false : undefined}
                  onClick={() => {
                    if (capDeferred) return;
                    const latest = latestMenuGuardRef.current;
                    if (latest.sessionId !== id || latest.confirmedUnavailable("fork")) {
                      notifyStaleMenuAction(copy.fork);
                      return;
                    }
                    sidebar.onOpenFork?.();
                  }}
                >
                  <GitBranch aria-hidden="true" />
                  {copy.fork}…
                  {!!sidebar.onOpenFork && showCapSkeleton && <MenuCapabilitySkeleton />}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                disabled={busy || !hasClipboard}
                onClick={() => {
                  if (latestMenuGuardRef.current.sessionId !== id) {
                    notifyStaleMenuAction(rowCopy.id);
                    return;
                  }
                  void action(rowCopy.id, () => navigator.clipboard.writeText(id));
                }}
              >
                <ClipboardCopy aria-hidden="true" />
                {rowCopy.id}
              </DropdownMenuItem>
              {loadResume && (
                <DropdownMenuItem
                  disabled={resumeConfirmedUnavailable}
                  aria-busy={resumeFirstLoading || undefined}
                  data-capability-error={resumeFailed || undefined}
                  closeOnClick={resumeDeferred ? false : undefined}
                  onClick={() => {
                    if (resumeDeferred || !resumeCommand) return;
                    const latest = latestMenuGuardRef.current;
                    if (
                      latest.sessionId !== id ||
                      latest.resumeConfirmedUnavailable ||
                      latest.resumeCommand !== resumeCommand
                    ) {
                      notifyStaleMenuAction(rowCopy.resume);
                      return;
                    }
                    void action(rowCopy.resume, () => navigator.clipboard.writeText(resumeCommand));
                  }}
                >
                  <Terminal aria-hidden="true" />
                  {rowCopy.resume}
                  {showResumeSkeleton && <MenuCapabilitySkeleton />}
                </DropdownMenuItem>
              )}
              {sidebar.onOpenWorkspace && (
                <DropdownMenuItem
                  disabled={busy}
                  onClick={() =>
                    sidebar.onOpenWorkspace &&
                    void action(
                      sidebar.isMacOS ? rowCopy.workspace : rowCopy.workspaceOther,
                      sidebar.onOpenWorkspace,
                    )
                  }
                >
                  <FolderOpen aria-hidden="true" />
                  {sidebar.isMacOS ? rowCopy.workspace : rowCopy.workspaceOther}
                </DropdownMenuItem>
              )}
              {(workerMenu || offers(archiveAction) || offers("delete")) && (
                <DropdownMenuSeparator />
              )}
              {workerMenu?.items}
            </>
          )}
          {offers(archiveAction) && (
            <DropdownMenuItem
              disabled={confirmedUnavailable(archiveAction)}
              aria-busy={capFirstLoading || undefined}
              data-capability-error={capFailed || undefined}
              closeOnClick={capDeferred ? false : undefined}
              data-shortcut="a"
              aria-keyshortcuts="A"
              onClick={() => {
                if (capDeferred) return;
                const latest = latestMenuGuardRef.current;
                if (
                  latest.sessionId !== id ||
                  latest.archiveAction !== archiveAction ||
                  latest.removesMissingHistory !== removesMissingHistory ||
                  latest.confirmedUnavailable(archiveAction)
                ) {
                  notifyStaleMenuAction(archiveLabel);
                  return;
                }
                void run(archiveAction);
              }}
            >
              {archived ? <ArchiveRestore aria-hidden="true" /> : <Archive aria-hidden="true" />}
              {archiveLabel}
              {showCapSkeleton ? <MenuCapabilitySkeleton /> : shortcut("a")}
            </DropdownMenuItem>
          )}
          {offers("delete") && (
            <>
              {(!sidebar || offers(archiveAction)) && <DropdownMenuSeparator />}
              <DropdownMenuItem
                disabled={confirmedUnavailable("delete")}
                aria-busy={capFirstLoading || undefined}
                data-capability-error={capFailed || undefined}
                closeOnClick={capDeferred ? false : undefined}
                variant="destructive"
                onClick={() => {
                  if (capDeferred) return;
                  const latest = latestMenuGuardRef.current;
                  if (latest.sessionId !== id || latest.confirmedUnavailable("delete")) {
                    notifyStaleMenuAction(copy.delete);
                    return;
                  }
                  openingDelete.current = true;
                  setFailure("");
                  setDialog("delete");
                }}
              >
                <Trash2 aria-hidden="true" />
                {copy.delete}
                {showCapSkeleton && <MenuCapabilitySkeleton />}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {(dialog === "notice" || dialog === "pin-notice" || dialog === "action-notice") && (
        <SessionDialog
          title={
            dialog === "action-notice"
              ? noticeTitle
              : dialog === "pin-notice"
                ? pinLabel
                : archiveLabel
          }
          closeLabel={copy.close}
          onClose={close}
        >
          <p role="alert" className="text-sm">
            {failure}
          </p>
        </SessionDialog>
      )}
      {dialog === "rename" && (
        <RenameDialog title={copy.rename} closeLabel={copy.close} onClose={close}>
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              const value = name.trim();
              if (value) void run("rename", { name: value });
            }}
          >
            <label className="grid gap-1.5 text-sm">
              {copy.name}
              <Input
                value={name}
                maxLength={200}
                autoFocus
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            {error}
            {RenameFooter ? (
              <RenameFooter>{renameActions}</RenameFooter>
            ) : (
              <div className="flex justify-end gap-2">{renameActions}</div>
            )}
          </form>
        </RenameDialog>
      )}
      {dialog === "delete" && (
        <DeleteDialog
          title={copy.deleteTitle}
          description={
            session.orchestration ? (
              <>
                <span className="block">{deleteDescription}</span>{" "}
                <SessionDeleteImpact orchestration={session.orchestration} locale={locale} />
              </>
            ) : (
              deleteDescription
            )
          }
          closeLabel={copy.close}
          onClose={close}
          footer={
            <>
              {cancel}
              <Button
                type="button"
                variant="destructive"
                className={permanentDeleteButtonClassName}
                disabled={busy}
                onClick={() => void run("delete")}
              >
                {copy.deleteConfirm}
              </Button>
            </>
          }
        >
          {error}
        </DeleteDialog>
      )}
    </>
  );
}
