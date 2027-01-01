import {
  isLiveSessionAgent,
  sessionProviderDeclaration,
  type Access,
  type ConversationSessionSummary,
  type WebClient,
  type Live,
  type LiveSessionAgent,
  type SessionCapabilities,
  type SessionProviderDeclaration,
  type SessionQueue,
  type SessionQueueAction,
  type SessionQueueItem,
  type SessionSchedule,
} from "@agentkib/web-client";
import type { InteractionLocale } from "../interaction-model";
import { claudeCodeQueuePanel } from "./claude-code/queue-panel";
import { codexQueuePanel } from "./codex/queue-panel";
import { deepSeekHarnessQueuePanel } from "./deepseek-harness/queue-panel";

export type SessionQueuePanelAgent = LiveSessionAgent;

export function hasPersonStopQueueEvidence(
  live: Live | undefined,
  capabilities: SessionCapabilities | undefined,
  schedule: SessionSchedule | undefined,
) {
  const mode = live?.executionMode ?? capabilities?.executionMode;
  // Claude also reports "cancelled" for a queue held through an upgrade.
  return (
    mode !== undefined &&
    (mode !== "claude-managed" || schedule?.workerQueueRequiresResume === true)
  );
}

export type QueuePanelDescriptor = {
  connection?: NonNullable<SessionProviderDeclaration["connection"]>["kind"];
  match?: SessionQueueAction;
  surface: "operations" | "managed" | "basic";
  inlineExecutionMode?: Live["executionMode"];
  serial: boolean;
  pendingWithoutStatus: boolean;
  legacyRead?: "approved" | "features";
  /** This registered queue accepts attachments and history references. */
  structuredInput?: true;
  automatic?: boolean;
  /** Apply the same item-level action gates as the operations queue. */
  strictItemActions?: true;
  hideDispatchedInline?: true;
  runningSteer?: boolean;
  preferInlineQueue?: true;
  partialReads?: true;
  readBindingRefusals?: readonly string[];
  itemStatusReasons?: readonly string[];
  title?(locale: InteractionLocale): string;
};

type SessionQueuePanel = QueuePanelDescriptor & {
  agent: SessionQueuePanelAgent;
  actions: readonly SessionQueueAction[];
};

const queuePanels: readonly QueuePanelDescriptor[] = [
  codexQueuePanel,
  claudeCodeQueuePanel,
  deepSeekHarnessQueuePanel,
];

/** Direct steering is a composer action, separate from inserting a specific queued item. */
export function registeredRunningSteer(provider?: SessionProviderDeclaration) {
  return queuePanels.some(
    (panel) => panel.connection === provider?.connection?.kind && panel.runningSteer,
  );
}

export function registeredSessionQueue(
  agent: string | undefined,
  provider = sessionProviderDeclaration(agent),
  executionMode?: Live["executionMode"],
): SessionQueuePanel | undefined {
  if (!isLiveSessionAgent(agent) || !provider) return;
  const actions = provider.queue?.actions;
  if (!actions?.includes("list")) return;
  const panel = queuePanels.find(
    (entry) =>
      entry.connection === provider.connection?.kind &&
      (!entry.match || actions.includes(entry.match)),
  );
  if (panel) {
    const surface =
      panel.inlineExecutionMode && panel.inlineExecutionMode === executionMode
        ? "managed"
        : panel.surface;
    return { ...panel, surface, agent, actions };
  }
  if (provider.operations.execution || !actions.includes("pause") || !actions.includes("resume"))
    return;
  return {
    agent,
    surface: basicComposer(provider) ? "basic" : "managed",
    serial: true,
    pendingWithoutStatus: true,
    actions,
  };
}

/** Composer queue registration is also used by the basic action transport adapter. */
export function sessionQueuePanel(
  agent: string | undefined,
  provider?: SessionProviderDeclaration,
  executionMode?: Live["executionMode"],
) {
  const panel = registeredSessionQueue(agent, provider, executionMode);
  return panel?.surface === "operations" ? undefined : panel;
}

export function sessionQueuePlacement(
  {
    selected,
    current,
    live,
    client,
  }: {
    selected: string;
    current?: ConversationSessionSummary;
    live?: Live;
    client?: WebClient;
  },
  provider: SessionProviderDeclaration | undefined,
  hasComposer: boolean,
  resumeInComposer = true,
) {
  if (current?.id !== selected) return;
  const mode = hasComposer && live?.sessionId === selected ? live.executionMode : undefined;
  const personalOnly =
    client?.connection?.type === "lan-http" && provider?.connection?.kind === "native-app";
  const panel = registeredSessionQueue(current.agent, provider, personalOnly ? undefined : mode);
  return mode && !resumeInComposer && !panel?.preferInlineQueue
    ? registeredSessionQueue(current.agent, provider)
    : panel;
}

export function queueAccessGranted(access?: Access | null) {
  return access?.status === "approved" && access.device?.advancedControl === true;
}

export function lockedClaudeQueue(live?: Live) {
  return live?.executionMode === "claude-managed" && live.status === "outcome-unknown";
}

export function canDeleteLockedQueue(
  live?: Live,
  capabilities?: SessionCapabilities,
  access?: Access | null,
) {
  return (
    lockedClaudeQueue(live) &&
    !live?.ownershipReason &&
    capabilities?.sessionId === live?.sessionId &&
    capabilities?.features["queue-delete"]?.available === true &&
    queueAccessGranted(access) &&
    access?.device?.send === true
  );
}

export function queueActionGranted(
  panel: SessionQueuePanel | undefined,
  action: SessionQueueAction,
  access?: Access | null,
) {
  return (
    panel?.actions.includes(action) === true &&
    queueAccessGranted(access) &&
    (!panel.serial ||
      !["add", "update", "resume"].includes(action) ||
      access?.device?.send === true)
  );
}

export async function readQueueAppendGrant(
  agent: string | undefined,
  live: Live,
  access: Access,
  read: (agent: LiveSessionAgent) => Promise<SessionCapabilities | undefined>,
) {
  if (
    !isLiveSessionAgent(agent) ||
    !queueActionGranted(registeredSessionQueue(agent), "add", access)
  )
    return;
  const grants = await read(agent);
  const queue = registeredSessionQueue(agent, grants?.provider, live.executionMode);
  const add = grants?.features["queue-add"];
  if (
    grants?.sessionId === live.sessionId &&
    grants.executionMode === live.executionMode &&
    (grants.runtimeBootId === undefined || grants.runtimeBootId === live.runtimeBootId) &&
    queueActionGranted(queue, "add", access) &&
    add?.available === true
  )
    return { queue, add, grants };
}

/** Device grant for per-session host-advertised `queue-resume` on a managed inline queue. */
export function queueResumeAccessGranted(
  panel: SessionQueuePanel | undefined,
  access?: Access | null,
) {
  return (
    panel?.surface === "managed" &&
    queueAccessGranted(access) &&
    (!panel.serial || access?.device?.send === true)
  );
}

export function canReadSessionQueue(
  panel: SessionQueuePanel | undefined,
  selected: string,
  capabilities?: SessionCapabilities,
  access?: Access | null,
) {
  if (!panel || !queueAccessGranted(access) || capabilities?.sessionId !== selected) return false;
  const features = capabilities.features;
  if (features["queue-list"]) return features["queue-list"].available === true;
  // Old hosts did not publish queue-list. Keep each operations queue's original fallback.
  if (capabilities.provider?.queue) return false;
  return (
    panel.legacyRead === "approved" ||
    (panel.legacyRead === "features" &&
      (features["queue-add"]?.available === true ||
        features["queue-resume"]?.available === true ||
        features["queue-pause"]?.available === true))
  );
}

export function sessionQueueNeedsResume(queue?: SessionQueue) {
  return queue?.requiresResume === true || queue?.paused === true;
}

export function queueItemPending(item: SessionQueueItem, panel: SessionQueuePanel) {
  return (
    item.archived !== true &&
    (item.status === "pending" || (item.status === undefined && panel.pendingWithoutStatus))
  );
}

export function queueItemOutstanding(item: SessionQueueItem) {
  return item.archived !== true && item.status !== "dispatched";
}

const workerTaskSeparator = "\n\nTask from your Project Agent:\n";

/** Queue readers receive the existing Worker message envelope as plain text. */
export function queueItemPreview(text?: string) {
  if (!text?.startsWith("Project Agent notice:\n") && !text?.startsWith('Worker role: "'))
    return text;
  const task = text.indexOf(workerTaskSeparator);
  if (task < 0) return text;
  return text.slice(task + workerTaskSeparator.length).trimStart() || text;
}

export function reorderableQueueItems(
  items: readonly SessionQueueItem[] | undefined,
  panel: SessionQueuePanel,
) {
  return (
    items?.filter(
      (item) => queueItemPending(item, panel) && item.actions?.reorder?.available !== false,
    ) ?? []
  );
}

export function moveQueuedItemUp(items: readonly SessionQueueItem[], index: number) {
  const ids = items.map((item) => item.id);
  [ids[index - 1], ids[index]] = [ids[index]!, ids[index - 1]!];
  return ids;
}

function basicComposer(provider: SessionProviderDeclaration) {
  return (
    provider.composer && "surface" in provider.composer && provider.composer.surface === "basic"
  );
}
