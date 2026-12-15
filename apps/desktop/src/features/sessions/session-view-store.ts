import { create } from "zustand";
import type { AgentKind, ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import type { ConversationPanel } from "./conversation-panel-commands";
import { sessionCollection } from "@agentkib/runtime-protocol";
import { isSessionListed } from "./session-catalog";
import type { HostSessionProjectAgent } from "./worker-drawer-dnd";

export type RequestedConversationPanel = { sessionId: string; panel: ConversationPanel };
export type HistoryContinuationRequest = {
  workspace: WorkspaceSummary;
  session: ConversationSessionSummary;
};
export type TerminalEntryRegistration = {
  sessionId: string;
  title: string;
  disabledReason?: string;
  open: () => void;
};

export type SessionRecordFilter = "current" | "archived" | "metadata" | "all";

const SESSION_DIRECTORY_ORDER_STORAGE_KEY = "agentkib.session-directory-order";
const RETIRED_COLLAPSED_LEADS_STORAGE_KEY = "agentkib.session-directory-collapsed-leads";
const WORKER_DRAWER_HEIGHT_STORAGE_KEY = "agentkib.worker-drawer-height";
const MIN_SAVED_DRAWER_HEIGHT = 120;
const MAX_SAVED_DRAWER_HEIGHT = 600;

export function normalizeDirectoryOrder(savedOrder: string[], availableIds: string[]) {
  const available = new Set(availableIds);
  const seen = new Set<string>();
  const normalized = savedOrder.filter((id) => {
    if (!available.has(id) || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return [...normalized, ...availableIds.filter((id) => !seen.has(id))];
}

export function normalizeSessionDirectoryOrder(savedOrder: string[], availableIds: string[]) {
  const available = new Set(availableIds);
  const saved = new Set(savedOrder.filter((id) => available.has(id)));
  const normalized = normalizeDirectoryOrder(savedOrder, availableIds);
  return [
    ...availableIds.filter((id) => !saved.has(id)),
    ...normalized.filter((id) => saved.has(id)),
  ];
}

function isLocalDirectoryId(id: string): boolean {
  // Peer records have a reserved prefix. Repository groups without a main checkout encode
  // the host first, using an empty host for local workspaces.
  return (
    !id.startsWith("remote:") && (!id.startsWith("repository:") || id.startsWith('repository:["",'))
  );
}

type DirectoryOrder = { workspaceOrder: string[]; sessionOrder: Record<string, string[]> };

function storedDirectoryOrder({ workspaceOrder, sessionOrder }: DirectoryOrder): DirectoryOrder {
  return {
    workspaceOrder: workspaceOrder.filter(isLocalDirectoryId),
    sessionOrder: Object.fromEntries(
      Object.entries(sessionOrder)
        .filter(([workspaceId]) => isLocalDirectoryId(workspaceId))
        .map(([workspaceId, ids]) => [workspaceId, ids.filter(isLocalDirectoryId)]),
    ),
  };
}

function storeDirectoryPreference(key: string, value: unknown) {
  try {
    localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Sidebar preferences are best-effort in restricted webviews.
  }
}

function initialSessionDirectoryOrder(): DirectoryOrder {
  try {
    const value = localStorage?.getItem(SESSION_DIRECTORY_ORDER_STORAGE_KEY);
    if (!value) return { workspaceOrder: [], sessionOrder: {} };
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object") return { workspaceOrder: [], sessionOrder: {} };
    const record = parsed as Record<string, unknown>;
    const order: DirectoryOrder = {
      workspaceOrder: Array.isArray(record.workspaceOrder)
        ? record.workspaceOrder.filter((id): id is string => typeof id === "string")
        : [],
      sessionOrder:
        record.sessionOrder && typeof record.sessionOrder === "object"
          ? Object.fromEntries(
              Object.entries(record.sessionOrder).flatMap(([workspaceId, ids]) =>
                Array.isArray(ids)
                  ? [[workspaceId, ids.filter((id): id is string => typeof id === "string")]]
                  : [],
              ),
            )
          : {},
    };
    const stored = storedDirectoryOrder(order);
    // Scrub legacy sidebar preferences containing remote record IDs.
    if (
      stored.workspaceOrder.length !== order.workspaceOrder.length ||
      Object.entries(order.sessionOrder).some(
        ([id, sessions]) => stored.sessionOrder[id]?.length !== sessions.length,
      )
    )
      storeDirectoryPreference(SESSION_DIRECTORY_ORDER_STORAGE_KEY, stored);
    return stored;
  } catch {
    return { workspaceOrder: [], sessionOrder: {} };
  }
}

function persistSessionDirectoryOrder(
  workspaceOrder: string[],
  sessionOrder: Record<string, string[]>,
) {
  storeDirectoryPreference(
    SESSION_DIRECTORY_ORDER_STORAGE_KEY,
    storedDirectoryOrder({ workspaceOrder, sessionOrder }),
  );
}

function initialWorkerDrawerHeight(): number | undefined {
  try {
    const value = localStorage?.getItem(WORKER_DRAWER_HEIGHT_STORAGE_KEY);
    if (!value) return undefined;
    const parsed = Number(JSON.parse(value));
    if (!Number.isFinite(parsed)) return undefined;
    return Math.max(MIN_SAVED_DRAWER_HEIGHT, Math.min(MAX_SAVED_DRAWER_HEIGHT, Math.round(parsed)));
  } catch {
    return undefined;
  }
}

function persistWorkerDrawerHeight(height: number) {
  const clamped = Math.max(
    MIN_SAVED_DRAWER_HEIGHT,
    Math.min(MAX_SAVED_DRAWER_HEIGHT, Math.round(height)),
  );
  storeDirectoryPreference(WORKER_DRAWER_HEIGHT_STORAGE_KEY, clamped);
}

// Compatibility: Remove legacy collapsed-leads preference key after P29 retired sidebar subtrees.
function removeRetiredCollapsedLeads() {
  try {
    localStorage?.removeItem(RETIRED_COLLAPSED_LEADS_STORAGE_KEY);
  } catch {
    // Best-effort cleanup of retired desktop worker-tree preference.
  }
}

removeRetiredCollapsedLeads();
const initialDirectoryOrder = initialSessionDirectoryOrder();
const initialDrawerHeight = initialWorkerDrawerHeight();

// View-only state survives navigation, but never persists transcript content to disk.
export const useSessionViewStore = create<{
  agent: AgentKind | "all";
  host: string;
  filter: SessionRecordFilter;
  unreadOnly: boolean;
  /** Also list sessions a program started (SDK and `-p` runs, Codex `exec`). */
  execution: boolean;
  /** Also list conversation-only sessions with no project folder (Codex projectless/rootless). */
  collections: boolean;
  collapsed: Record<string, boolean>;
  expandedProjects: Record<string, boolean>;
  workspaceOrder: string[];
  sessionOrder: Record<string, string[]>;
  scrollTop: number;
  creatingConversation: boolean;
  newSessionFocus: number;
  /** The session or workspace a new one was started from; defaults to its workspace and Agent. */
  creatingFrom?: { workspaceId: string; agent?: string; remote?: true };
  requestedPanel?: RequestedConversationPanel;
  historyContinuation?: HistoryContinuationRequest;
  workerDrawerOpen: boolean;
  workerDrawerHeight?: number;
  workerDrawerFocusTick: number;
  workerDrawerAvailability?: { sessionId: string; visible: boolean };
  activeSessionProjectAgent?: HostSessionProjectAgent;
  requestHistoryContinuation: (request: HistoryContinuationRequest) => void;
  closeHistoryContinuation: (request: HistoryContinuationRequest) => void;
  terminalEntry?: TerminalEntryRegistration;
  requestPanel: (sessionId: string, panel: ConversationPanel) => void;
  consumePanel: (request: RequestedConversationPanel) => void;
  registerTerminalEntry: (entry: TerminalEntryRegistration) => void;
  unregisterTerminalEntry: (entry: TerminalEntryRegistration) => void;
  setCreatingConversation: (
    creating: boolean,
    from?: { workspaceId: string; agent?: string; remote?: true },
  ) => void;
  setWorkerDrawerOpen: (open: boolean) => void;
  openWorkerDrawer: (options?: { focus?: boolean }) => void;
  setWorkerDrawerHeight: (height: number) => void;
  setWorkerDrawerAvailability: (
    availability: { sessionId: string; visible: boolean } | undefined,
  ) => void;
  setActiveSessionProjectAgent: (info: HostSessionProjectAgent | undefined) => void;
  updateActiveSessionLeadStatus: (
    sessionId: string,
    status: { leadCapable?: boolean; leadUnavailableReason?: string | null },
  ) => void;
  revealSession: (session: ConversationSessionSummary) => void;
  setAgent: (agent: AgentKind | "all") => void;
  setHost: (host: string) => void;
  setFilter: (filter: SessionRecordFilter) => void;
  setUnreadOnly: (unreadOnly: boolean) => void;
  setExecution: (execution: boolean) => void;
  setCollections: (collections: boolean) => void;
  toggleWorkspace: (id: string) => void;
  toggleProjectSessions: (id: string) => void;
  /** A session the directory still has to reveal; its group may be its repository's. */
  revealedSessionId?: string;
  expandRevealed: (groupId: string) => void;
  setWorkspaceOrder: (workspaceOrder: string[]) => void;
  setSessionOrder: (workspaceId: string, sessionOrder: string[]) => void;
  setScrollTop: (scrollTop: number) => void;
  resetFilters: () => void;
}>((set, get) => ({
  agent: "all",
  host: "all",
  filter: "current",
  unreadOnly: false,
  execution: false,
  collections: false,
  collapsed: {},
  expandedProjects: {},
  ...initialDirectoryOrder,
  scrollTop: 0,
  creatingConversation: false,
  newSessionFocus: 0,
  workerDrawerOpen: false,
  workerDrawerHeight: initialDrawerHeight,
  workerDrawerFocusTick: 0,
  workerDrawerAvailability: undefined,
  activeSessionProjectAgent: undefined,
  requestHistoryContinuation: (historyContinuation) => set({ historyContinuation }),
  closeHistoryContinuation: (request) =>
    set((state) =>
      state.historyContinuation === request ? { historyContinuation: undefined } : {},
    ),
  requestPanel: (sessionId, panel) => set({ requestedPanel: { sessionId, panel } }),
  consumePanel: (request) =>
    set((state) => (state.requestedPanel === request ? { requestedPanel: undefined } : {})),
  registerTerminalEntry: (terminalEntry) => set({ terminalEntry }),
  unregisterTerminalEntry: (entry) =>
    set((state) => (state.terminalEntry === entry ? { terminalEntry: undefined } : {})),
  setCreatingConversation: (creatingConversation, creatingFrom) =>
    set({ creatingConversation, creatingFrom }),
  setWorkerDrawerOpen: (workerDrawerOpen) => set({ workerDrawerOpen }),
  openWorkerDrawer: (options) =>
    set((state) => ({
      workerDrawerOpen: true,
      workerDrawerFocusTick: options?.focus
        ? state.workerDrawerFocusTick + 1
        : state.workerDrawerFocusTick,
    })),
  setWorkerDrawerHeight: (height) => {
    const clamped = Math.max(
      MIN_SAVED_DRAWER_HEIGHT,
      Math.min(MAX_SAVED_DRAWER_HEIGHT, Math.round(height)),
    );
    persistWorkerDrawerHeight(clamped);
    set({ workerDrawerHeight: clamped });
  },
  setWorkerDrawerAvailability: (next) =>
    set((state) => {
      const current = state.workerDrawerAvailability;
      if (current?.sessionId === next?.sessionId && current?.visible === next?.visible) {
        return state;
      }
      return { workerDrawerAvailability: next };
    }),
  setActiveSessionProjectAgent: (next) =>
    set((state) => {
      if (!next) return { activeSessionProjectAgent: undefined };
      const current = state.activeSessionProjectAgent;
      if (current?.sessionId === next.sessionId) {
        return {
          activeSessionProjectAgent: {
            ...current,
            ...next,
          },
        };
      }
      return { activeSessionProjectAgent: next };
    }),
  updateActiveSessionLeadStatus: (sessionId, status) =>
    set((state) => {
      const current = state.activeSessionProjectAgent;
      if (current?.sessionId === sessionId) {
        if (
          current.leadCapable === status.leadCapable &&
          current.leadUnavailableReason === status.leadUnavailableReason
        ) {
          return state;
        }
        return {
          activeSessionProjectAgent: {
            ...current,
            leadCapable: status.leadCapable,
            leadUnavailableReason: status.leadUnavailableReason,
          },
        };
      }
      return {
        activeSessionProjectAgent: {
          sessionId,
          leadCapable: status.leadCapable,
          leadUnavailableReason: status.leadUnavailableReason,
        },
      };
    }),
  revealSession: (session) => {
    if (!isSessionListed(session, { execution: get().execution })) return;
    if (!get().collections && sessionCollection(session.workspace_id)) return;
    set((state) => {
      const isWorker = session.orchestration?.role === "worker";
      return {
        host:
          state.host === "all" || state.host === (session.remote?.host_id ?? "local")
            ? state.host
            : "all",
        agent: state.agent === "all" || state.agent === session.agent ? state.agent : "all",
        filter:
          (state.filter === "current" &&
            (session.archived || session.availability !== "readable")) ||
          (state.filter === "archived" && !session.archived) ||
          (state.filter === "metadata" && session.availability !== "metadata-only")
            ? "all"
            : state.filter,
        unreadOnly: state.unreadOnly && session.readState?.status === "unread",
        collapsed: { ...state.collapsed, [session.workspace_id]: false },
        workerDrawerOpen: isWorker ? true : state.workerDrawerOpen,
        revealedSessionId: session.id,
      };
    });
  },
  setAgent: (agent) => set({ agent }),
  setHost: (host) => set({ host }),
  setFilter: (filter) => set({ filter }),
  setUnreadOnly: (unreadOnly) => set({ unreadOnly }),
  setExecution: (execution) => set({ execution }),
  setCollections: (collections) => set({ collections }),
  toggleWorkspace: (id) =>
    set((state) => ({ collapsed: { ...state.collapsed, [id]: !state.collapsed[id] } })),
  toggleProjectSessions: (id) =>
    set((state) => ({
      expandedProjects: { ...state.expandedProjects, [id]: !state.expandedProjects[id] },
    })),
  expandRevealed: (groupId) =>
    set((state) => ({
      revealedSessionId: undefined,
      collapsed: state.collapsed[groupId]
        ? { ...state.collapsed, [groupId]: false }
        : state.collapsed,
    })),
  setWorkspaceOrder: (workspaceOrder) =>
    set((state) => {
      persistSessionDirectoryOrder(workspaceOrder, state.sessionOrder);
      return { workspaceOrder };
    }),
  setSessionOrder: (workspaceId, order) =>
    set((state) => {
      const sessionOrder = { ...state.sessionOrder };
      if (order.length) sessionOrder[workspaceId] = order;
      else delete sessionOrder[workspaceId];
      if (isLocalDirectoryId(workspaceId))
        persistSessionDirectoryOrder(state.workspaceOrder, sessionOrder);
      return { sessionOrder };
    }),
  setScrollTop: (scrollTop) => set({ scrollTop }),
  resetFilters: () =>
    set({
      agent: "all",
      filter: "current",
      host: "all",
      unreadOnly: false,
      execution: false,
      collections: false,
    }),
}));

/** Make a deep-linked session visible without discarding already compatible filters. */
export function prepareSessionNavigation(session: ConversationSessionSummary) {
  const view = useSessionViewStore.getState();
  view.revealSession(session);
  view.setCreatingConversation(false);
}
