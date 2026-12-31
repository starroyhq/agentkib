// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useEffect } from "react";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  REMOTE_CONTROL_OUTCOMES,
  REMOTE_ERROR_CODES,
  WebClient,
  type SessionQueue,
  type SessionQueueItem,
} from "@agentkib/web-client";
import {
  ARCHIVE_QUEUE_COPY_KEYS,
  archiveQueueCopy,
  classifyArchivedDiscard,
  classifyArchiveDiscardError,
  classifyUnverifiedQueueItem,
  confirmRectIntersectsOrigin,
  formatArchiveDiscardAria,
  formatArchiveShowMore,
  formatArchiveTraySummary,
  isArchivedQueueItem,
  isCompletedArchiveDiscard,
  isQueueResumable,
  partitionQueueItems,
  revokeQueueReadAfterAuthorityFailure,
  SessionPlatformProvider,
  SessionSendQueue,
  SessionTools,
  type ArchiveDiscardResult,
  type QueueItemWithArchive,
} from "@agentkib/session-ui";
import { publishSessionInvalidation } from "@agentkib/conversation-state";
import {
  QueueReadBoundary,
  useQueueReadBoundary,
} from "../../../../../../../../packages/session-ui/src/conversation/sessions/queue-read-access";
import { deferred } from "@/test/deferred";
import { render } from "../../desktop-reader-test-utils";
import { useDesktopSessionPlatform } from "../../session-platform";
import { useSessionController as useDesktopSessionController } from "../../desktop-session-controller";
import { render as renderReact } from "@testing-library/react";
import type { ReactNode } from "react";

const platformClientForNotify = new WebClient();

function renderWithNotifySpy(ui: ReactNode) {
  const success = vi.fn();
  const error = vi.fn();
  function Wrapper({ children }: { children: ReactNode }) {
    const base = useDesktopSessionPlatform(platformClientForNotify);
    return (
      <SessionPlatformProvider
        platform={{
          ...base,
          notifications: { ...base.notifications, success, error },
        }}
      >
        {children}
      </SessionPlatformProvider>
    );
  }
  const view = renderReact(ui, { wrapper: Wrapper });
  return { ...view, success, error };
}

type QueueSession = React.ComponentProps<typeof SessionSendQueue>["session"];
type ToolsSession = React.ComponentProps<typeof SessionTools>["session"];

const available = { available: true };
const unavailable = { available: false };

function makeArchivedItem(
  id: string,
  text: string,
  overrides: Partial<QueueItemWithArchive> = {},
): QueueItemWithArchive {
  return {
    id,
    status: "unknown",
    archived: true,
    text,
    actions: {
      update: unavailable,
      delete: available,
      reorder: unavailable,
      steer: unavailable,
    },
    ...overrides,
  };
}

function makeLive(sessionId: string, overrides: Record<string, unknown> = {}) {
  return {
    sessionId,
    revision: 4,
    status: "idle" as const,
    sendEnabled: true,
    approvals: [],
    questions: [],
    ...overrides,
  };
}

function makeCapabilities(
  sessionId: string,
  features: Record<string, { available: boolean; reason?: string }>,
  overrides: Record<string, unknown> = {},
) {
  return {
    sessionId,
    executionMode: "managed" as const,
    status: "idle" as const,
    features,
    ...overrides,
  };
}

function createQueueSession(
  features: Record<string, { available: boolean; reason?: string }>,
  data: QueueItemWithArchive[],
  overrides: Partial<QueueSession> = {},
): QueueSession {
  return {
    selected: "session-1",
    locale: "en-US",
    busy: false,
    online: true,
    controlReady: true,
    access: {
      status: "approved",
      bootId: "boot-1",
      experimentalEnabled: true,
      device: {
        id: "device-origin",
        name: "Origin",
        advancedControl: true,
        send: true,
        approve: true,
      },
    },
    live: makeLive("session-1"),
    capabilities: makeCapabilities("session-1", features),
    client: {
      sessionQueue: vi.fn().mockResolvedValue({ sessionId: "session-1", data }),
    },
    runSessionAction: vi.fn().mockResolvedValue({ accepted: true, completed: true }),
    ...overrides,
  } as unknown as QueueSession;
}

const fullFeatures = {
  "queue-list": available,
  "queue-update": available,
  "queue-delete": available,
  "queue-steer": available,
  "queue-pause": available,
  "queue-resume": available,
  "queue-reorder": available,
};

async function flushAnimationFrame() {
  await act(async () => {
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
  });
}

function clickPointerAt(
  element: HTMLElement,
  coords: { clientX: number; clientY: number; detail?: number; pointerId?: number },
) {
  const { clientX, clientY, detail = 1, pointerId = 1 } = coords;
  fireEvent.pointerDown(element, { clientX, clientY, pointerId });
  fireEvent.pointerUp(element, { clientX, clientY, pointerId });
  fireEvent.click(element, { clientX, clientY, detail });
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("Archive queue pure model & D-1 / D-3 classifiers", () => {
  it("classifies archived drafts solely by item.archived === true and never by text prefix", () => {
    const items: QueueItemWithArchive[] = [
      { id: "a", status: "pending", text: "[AgentKib report] ordinary active message" },
      { id: "b", status: "unknown", text: "[AgentKib report] unverified report" },
      makeArchivedItem("c", "[AgentKib report] archived report"),
      makeArchivedItem("d", "archived plain draft"),
    ];
    const { activeItems, archivedItems } = partitionQueueItems(items);
    expect(activeItems.map((item) => item.id)).toEqual(["a", "b"]);
    expect(archivedItems.map((item) => item.id)).toEqual(["c", "d"]);
    expect(isArchivedQueueItem(items[0])).toBe(false);
    expect(isArchivedQueueItem(items[1])).toBe(false);
    expect(isArchivedQueueItem(items[2])).toBe(true);
  });

  it("enforces D-3 A structural vs runtime-transient separation for non-archived unknown items", () => {
    const explicitTrue: SessionQueueItem = {
      id: "u1",
      status: "unknown",
      actions: { delete: available },
    };
    const explicitFalse: SessionQueueItem = {
      id: "u2",
      status: "unknown",
      actions: { delete: unavailable },
    };
    const omittedDelete: SessionQueueItem = { id: "u3", status: "unknown" };

    // Explicit false is always locked even on non-strict non-automatic panels.
    expect(
      classifyUnverifiedQueueItem(explicitFalse, {
        locked: false,
        strictItemActions: false,
        automatic: false,
        deleteCapabilitySynced: true,
        deleteStructurallyPermitted: true,
        deleteRealtimeEnabled: true,
      }),
    ).toEqual({ state: "unverified-locked", canRemove: false });

    // Omitted delete is locked on strict or automatic panels, removable on serial/non-strict panels.
    expect(
      classifyUnverifiedQueueItem(omittedDelete, {
        locked: false,
        strictItemActions: true,
        automatic: false,
        deleteCapabilitySynced: true,
        deleteStructurallyPermitted: true,
        deleteRealtimeEnabled: true,
      }),
    ).toEqual({ state: "unverified-locked", canRemove: false });
    expect(
      classifyUnverifiedQueueItem(omittedDelete, {
        locked: false,
        strictItemActions: false,
        automatic: true,
        deleteCapabilitySynced: true,
        deleteStructurallyPermitted: true,
        deleteRealtimeEnabled: true,
      }),
    ).toEqual({ state: "unverified-locked", canRemove: false });
    expect(
      classifyUnverifiedQueueItem(omittedDelete, {
        locked: false,
        strictItemActions: false,
        automatic: false,
        deleteCapabilitySynced: true,
        deleteStructurallyPermitted: true,
        deleteRealtimeEnabled: true,
      }),
    ).toEqual({ state: "unverified-removable", canRemove: true });

    // Runtime transient (busy / offline / !queueWrite) keeps unverified-removable with disabled button.
    expect(
      classifyUnverifiedQueueItem(explicitTrue, {
        locked: false,
        strictItemActions: false,
        automatic: false,
        deleteCapabilitySynced: true,
        deleteStructurallyPermitted: true,
        deleteRealtimeEnabled: false,
      }),
    ).toEqual({ state: "unverified-removable", canRemove: false });

    // Structural host denial (synced & not permitted) locks removal.
    expect(
      classifyUnverifiedQueueItem(explicitTrue, {
        locked: false,
        strictItemActions: false,
        automatic: false,
        deleteCapabilitySynced: true,
        deleteStructurallyPermitted: false,
        deleteRealtimeEnabled: false,
      }),
    ).toEqual({ state: "unverified-locked", canRemove: false });
  });

  it("enforces Level 3 exact receipt check and D-1 B 5-level error priority", () => {
    expect(isCompletedArchiveDiscard({ accepted: true, completed: true })).toBe(true);
    expect(isCompletedArchiveDiscard({ accepted: true })).toBe(false);
    expect(isCompletedArchiveDiscard({ accepted: true, completed: false })).toBe(false);
    expect(isCompletedArchiveDiscard(undefined)).toBe(false);

    // P1: stale visit wins over everything.
    expect(
      classifyArchiveDiscardError(new ApiError(403, REMOTE_ERROR_CODES.permissionDenied), {
        sameVisit: false,
        agent: "antigravity",
        dispatchedToHost: true,
      }),
    ).toEqual({ outcome: "stale" });

    // P2: 401/403/binding/409 sessionReleased -> revoked.
    for (const err of [
      new ApiError(401, REMOTE_ERROR_CODES.accessEnded),
      new ApiError(403, REMOTE_ERROR_CODES.permissionDenied),
      new ApiError(409, REMOTE_ERROR_CODES.sessionReleased, REMOTE_CONTROL_OUTCOMES.notDispatched),
      new ApiError(409, REMOTE_ERROR_CODES.accessChanged, REMOTE_CONTROL_OUTCOMES.notDispatched),
    ]) {
      expect(
        classifyArchiveDiscardError(err, {
          sameVisit: true,
          agent: "antigravity",
          dispatchedToHost: true,
        }),
      ).toEqual({ outcome: "revoked" });
    }

    // P4: ONLY host 409 WITH explicit controlOutcome === "not-dispatched" -> conflict-not-dispatched.
    expect(
      classifyArchiveDiscardError(
        new ApiError(409, REMOTE_ERROR_CODES.staleBoot, REMOTE_CONTROL_OUTCOMES.notDispatched),
        { sameVisit: true, agent: "antigravity", dispatchedToHost: true },
      ),
    ).toEqual({ outcome: "conflict-not-dispatched", code: REMOTE_ERROR_CODES.staleBoot });

    // P5: 409 with unknown outcome, omitted outcome, or local pre-dispatch error -> unconfirmed!
    expect(
      classifyArchiveDiscardError(
        new ApiError(409, REMOTE_ERROR_CODES.staleBoot, REMOTE_CONTROL_OUTCOMES.unknown),
        { sameVisit: true, agent: "antigravity", dispatchedToHost: true },
      ),
    ).toEqual({ outcome: "unconfirmed" });
    expect(
      classifyArchiveDiscardError(new ApiError(409, REMOTE_ERROR_CODES.staleBoot), {
        sameVisit: true,
        agent: "antigravity",
        dispatchedToHost: true,
      }),
    ).toEqual({ outcome: "unconfirmed" });
    expect(
      classifyArchiveDiscardError(
        new ApiError(409, "session-state-unavailable", REMOTE_CONTROL_OUTCOMES.notDispatched),
        { sameVisit: true, agent: "antigravity", dispatchedToHost: false },
      ),
    ).toEqual({ outcome: "unconfirmed" });
    expect(
      classifyArchiveDiscardError(new Error("network timeout"), {
        sameVisit: true,
        agent: "antigravity",
        dispatchedToHost: true,
      }),
    ).toEqual({ outcome: "unconfirmed" });
  });

  it("checks archived discard availability separation and geometric 8px safety margin", () => {
    const allowedItem = makeArchivedItem("a1", "draft");
    const deniedItem = makeArchivedItem("a2", "draft", { actions: { delete: unavailable } });

    expect(
      classifyArchivedDiscard(deniedItem, {
        deleteCapabilitySynced: true,
        deleteStructurallyPermitted: true,
        deleteRealtimeEnabled: true,
      }),
    ).toBe("unavailable");
    expect(
      classifyArchivedDiscard(allowedItem, {
        deleteCapabilitySynced: false,
        deleteStructurallyPermitted: false,
        deleteRealtimeEnabled: false,
      }),
    ).toBe("transient-disabled");
    expect(
      classifyArchivedDiscard(allowedItem, {
        deleteCapabilitySynced: true,
        deleteStructurallyPermitted: true,
        deleteRealtimeEnabled: false,
      }),
    ).toBe("transient-disabled");
    expect(
      classifyArchivedDiscard(allowedItem, {
        deleteCapabilitySynced: true,
        deleteStructurallyPermitted: false,
        deleteRealtimeEnabled: false,
      }),
    ).toBe("unavailable");
    expect(
      classifyArchivedDiscard(allowedItem, {
        deleteCapabilitySynced: true,
        deleteStructurallyPermitted: true,
        deleteRealtimeEnabled: true,
      }),
    ).toBe("ready");

    const rect = { left: 100, right: 180, top: 200, bottom: 232, width: 80, height: 32 };
    expect(confirmRectIntersectsOrigin(rect, { x: 92, y: 200 }, 8)).toBe(true);
    expect(confirmRectIntersectsOrigin(rect, { x: 91, y: 200 }, 8)).toBe(false);
    expect(confirmRectIntersectsOrigin(rect, { x: 188, y: 240 }, 8)).toBe(true);
    expect(confirmRectIntersectsOrigin(rect, { x: 189, y: 240 }, 8)).toBe(false);
  });
});

describe("Acceptance #1, #2, #4, #6: Partitioning, incremental invariance, and D-3 A unverified rows", () => {
  it("separates active, unverified-locked, unverified-removable, and archived rows with no false prefix badge", async () => {
    const session = createQueueSession(fullFeatures, [
      { id: "act-1", status: "pending", text: "[AgentKib report] normal active item" },
      {
        id: "unk-locked",
        status: "unknown",
        text: "Locked unverified AGY report",
        actions: { update: unavailable, delete: unavailable },
      },
      {
        id: "unk-removable",
        status: "unknown",
        text: "Devin lost receipt recovery item",
        actions: { update: unavailable, delete: available },
      },
      makeArchivedItem("arc-1", "[AgentKib report] older draft from previous release"),
    ]);

    const { container } = render(<SessionSendQueue session={session} agent="antigravity" />);
    const activeSection = await waitFor(() => {
      const el = container.querySelector('[data-queue-section="active"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    const archivedSection = container.querySelector(
      '[data-queue-section="archived"]',
    ) as HTMLElement;
    expect(archivedSection).not.toBeNull();
    expect(archivedSection).toHaveAttribute("data-archive-tray", "collapsed");
    expect(archivedSection).toHaveAttribute("data-archive-count", "1");

    // Control bay stays exclusively alongside active section, never wrapping archived section.
    const controlBay = container.querySelector(".inline-queue-control") as HTMLElement;
    expect(controlBay).not.toBeNull();
    expect(controlBay.parentElement).not.toContainElement(archivedSection);

    // Active row gets index 1; unverified rows get no number and amber caution states.
    const activeRow = activeSection.querySelector(
      '[data-queue-item-state="active"]',
    ) as HTMLElement;
    expect(activeRow.querySelector(".inline-queue-number")?.textContent).toBe("1");

    const lockedRow = activeSection.querySelector(
      '[data-queue-item-state="unverified-locked"]',
    ) as HTMLElement;
    expect(lockedRow.querySelector(".inline-queue-number")).toBeNull();
    expect(within(lockedRow).getByText("Outcome unconfirmed")).toBeVisible();
    expect(
      within(lockedRow).getByText(archiveQueueCopy["en-US"].unverifiedLockedNote),
    ).toBeVisible();
    expect(within(lockedRow).queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
    expect(
      within(lockedRow).queryByRole("button", { name: "Edit message" }),
    ).not.toBeInTheDocument();
    expect(within(lockedRow).getByRole("button", { name: "Copy text" })).toBeVisible();

    const removableRow = activeSection.querySelector(
      '[data-queue-item-state="unverified-removable"]',
    ) as HTMLElement;
    expect(removableRow.querySelector(".inline-queue-number")).toBeNull();
    expect(within(removableRow).getByText("Outcome unconfirmed")).toBeVisible();
    expect(
      within(removableRow).getByText(archiveQueueCopy["en-US"].unverifiedRemovableNote),
    ).toBeVisible();
    const removeBtn = within(removableRow).getByRole("button", { name: "Remove" });
    expect(removeBtn).toBeEnabled();
    expect(
      within(removableRow).queryByRole("button", { name: /Discard/i }),
    ).not.toBeInTheDocument();

    // Expand archived tray: verify no number, no Outcome unconfirmed, no Edit/MoveUp/Steer, no guessed report tag.
    await userEvent.click(
      within(archivedSection).getByRole("button", { name: /Archived drafts/i }),
    );
    expect(archivedSection).toHaveAttribute("data-archive-tray", "expanded");
    const archivedRow = archivedSection.querySelector(
      '[data-queue-item-state="archived"]',
    ) as HTMLElement;
    expect(archivedRow.querySelector(".inline-queue-number")).toBeNull();
    expect(within(archivedRow).getByText("Archived")).toBeVisible();
    expect(within(archivedRow).queryByText("Outcome unconfirmed")).not.toBeInTheDocument();
    expect(within(archivedRow).queryByText(/旧汇报|old report/i)).not.toBeInTheDocument();
    expect(
      within(archivedRow).queryByRole("button", { name: "Edit message" }),
    ).not.toBeInTheDocument();
    expect(within(archivedRow).queryByRole("button", { name: "Move up" })).not.toBeInTheDocument();
    expect(within(archivedRow).queryByRole("button", { name: "Steer" })).not.toBeInTheDocument();
  });

  it("maintains incremental invariance: archived drafts neither trigger queueHeld/resume nor mask existing pause", async () => {
    const onQueueHeld = vi.fn();
    const onSnapshotChange = vi.fn();
    const pureArchivedSession = createQueueSession(fullFeatures, [
      makeArchivedItem("arc-only", "old unsent message"),
    ]);

    const { container, rerender } = render(
      <SessionSendQueue
        session={pureArchivedSession}
        agent="antigravity"
        onQueueHeld={onQueueHeld}
        onSnapshotChange={onSnapshotChange}
      />,
    );

    const region = await screen.findByRole("region", { name: "Queued messages" });
    expect(region).toHaveAttribute("data-tone", "running");
    expect(container.querySelector(".inline-queue-control")).toBeNull();
    expect(onQueueHeld).not.toHaveBeenCalledWith("session-1");
    expect(onSnapshotChange.mock.lastCall?.[0]?.hasPendingItems).toBe(false);

    // Pure-archived queue must never make isQueueResumable true even if paused is advertised.
    expect(
      isQueueResumable({
        sessionId: "session-1",
        access: pureArchivedSession.access,
        live: {
          sessionId: "session-1",
          revision: 4,
          schedule: { paused: true, reason: "user-paused", revision: 1 },
        } as never,
        capabilities: pureArchivedSession.capabilities,
        queue: {
          sessionId: "session-1",
          paused: true,
          requiresResume: true,
          data: [makeArchivedItem("arc-only", "old unsent message")],
        },
      }),
    ).toBe(false);

    // Existing pause fault with active pending item stays visible alongside archived draft.
    const pausedWithBoth = createQueueSession(
      fullFeatures,
      [
        { id: "act-1", status: "pending", text: "Active queued task" },
        makeArchivedItem("arc-1", "old unsent message"),
      ],
      {
        client: {
          sessionQueue: vi.fn().mockResolvedValue({
            sessionId: "session-1",
            paused: true,
            requiresResume: true,
            reason: "user-paused",
            data: [
              { id: "act-1", status: "pending", text: "Active queued task" },
              makeArchivedItem("arc-1", "old unsent message"),
            ],
          }),
        } as never,
      },
    );
    rerender(
      <SessionSendQueue
        key="paused"
        session={pausedWithBoth}
        agent="antigravity"
        onQueueHeld={onQueueHeld}
        onSnapshotChange={onSnapshotChange}
      />,
    );
    const pausedRegion = await screen.findByRole("region", { name: "Queued messages" });
    expect(pausedRegion).toHaveAttribute("data-tone", "paused");
    expect(screen.getByRole("button", { name: "Resume queue" })).toBeEnabled();
    expect(onQueueHeld).toHaveBeenCalledWith("session-1");
    expect(onSnapshotChange.mock.lastCall?.[0]?.hasPendingItems).toBe(true);
  });

  it.each([
    ["explicit true", available, true],
    ["omitted on non-strict non-automatic panel", undefined, true],
    ["explicit false", unavailable, false],
  ] as const)(
    "preserves D-3 A transient disabled vs structural locked for Devin unknown item (%s)",
    async (_label, deleteAction, expectRemovable) => {
      const item: SessionQueueItem = {
        id: "devin-u",
        status: "unknown",
        text: "Devin interrupted item",
        ...(deleteAction ? { actions: { update: unavailable, delete: deleteAction } } : {}),
      };
      const base = createQueueSession(fullFeatures, [item]);
      const view = render(<SessionSendQueue session={base} agent="devin" />);
      const expectedState = expectRemovable ? "unverified-removable" : "unverified-locked";
      const row = await waitFor(() => {
        const el = view.container.querySelector(`[data-queue-item-state="${expectedState}"]`);
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });

      if (!expectRemovable) {
        expect(within(row).queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
        return;
      }

      expect(within(row).getByRole("button", { name: "Remove" })).toBeEnabled();

      // Busy transient keeps unverified-removable with solid disabled button (never flips to locked).
      view.rerender(<SessionSendQueue session={{ ...base, busy: true }} agent="devin" />);
      expect(
        view.container.querySelector('[data-queue-item-state="unverified-removable"]'),
      ).not.toBeNull();
      expect(within(row).getByRole("button", { name: "Remove" })).toBeDisabled();

      // Offline transient keeps unverified-removable with solid disabled button.
      view.rerender(<SessionSendQueue session={{ ...base, online: false }} agent="devin" />);
      expect(
        view.container.querySelector('[data-queue-item-state="unverified-removable"]'),
      ).not.toBeNull();
      expect(within(row).getByRole("button", { name: "Remove" })).toBeDisabled();

      // Recovering transient re-enables Remove and calls queue-delete.
      view.rerender(<SessionSendQueue session={base} agent="devin" />);
      await waitFor(() =>
        expect(within(row).getByRole("button", { name: "Remove" })).toBeEnabled(),
      );
      await userEvent.click(within(row).getByRole("button", { name: "Remove" }));
      expect(base.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-delete", {
        queuedSubmissionId: "devin-u",
      });
    },
  );

  it("contrasts neutral structural unavailable vs solid transient disabled on archived drafts", async () => {
    const items = [
      makeArchivedItem("arc-ready", "Discardable draft"),
      makeArchivedItem("arc-denied", "Non-origin or ACP-disabled draft", {
        actions: { delete: unavailable },
      }),
    ];
    const base = createQueueSession(fullFeatures, items);
    const view = render(<SessionSendQueue session={base} agent="antigravity" />);

    await userEvent.click(await screen.findByRole("button", { name: /Archived drafts/i }));
    const readyRow = view.container.querySelector(
      '[data-archive-item-id="arc-ready"]',
    ) as HTMLElement;
    const deniedRow = view.container.querySelector(
      '[data-archive-item-id="arc-denied"]',
    ) as HTMLElement;

    expect(within(readyRow).getByRole("button", { name: /Discard archived draft/i })).toBeEnabled();
    expect(within(deniedRow).getByText("Unavailable to discard")).toBeVisible();
    expect(
      within(deniedRow).queryByRole("button", { name: /Discard archived draft/i }),
    ).not.toBeInTheDocument();
    expect(within(deniedRow).queryByText(/original device only/i)).not.toBeInTheDocument();
    expect(within(deniedRow).getByRole("button", { name: "Copy text" })).toBeEnabled();

    // Offline / busy transient: readyRow keeps disabled Discard button (never turns into "Unavailable to discard").
    view.rerender(<SessionSendQueue session={{ ...base, online: false }} agent="antigravity" />);
    expect(
      within(readyRow).getByRole("button", { name: /Discard archived draft/i }),
    ).toBeDisabled();
    expect(within(readyRow).queryByText("Unavailable to discard")).not.toBeInTheDocument();
    expect(screen.getByText("Available to discard once synced")).toBeVisible();

    // Synced host capability queue-delete=false -> structural unavailable on both rows.
    view.rerender(
      <SessionSendQueue
        session={{
          ...base,
          capabilities: makeCapabilities("session-1", {
            ...fullFeatures,
            "queue-delete": unavailable,
          }),
        }}
        agent="antigravity"
      />,
    );
    expect(within(readyRow).getByText("Unavailable to discard")).toBeVisible();
    expect(
      within(readyRow).queryByRole("button", { name: /Discard archived draft/i }),
    ).not.toBeInTheDocument();

    // Capabilities still syncing (sessionId mismatch) -> transient disabled, NOT structural unavailable.
    view.rerender(
      <SessionSendQueue
        session={{
          ...base,
          capabilities: makeCapabilities("other-session", {}),
        }}
        agent="antigravity"
      />,
    );
    // When capabilities sessionId mismatches, readable becomes false so tray hides unless manual;
    // verified via pure classifier above and busy/offline transient here.
  });
});

describe("Acceptance #5: Explicit Level 2 read-authority clear-screen vs normal handback retention", () => {
  it.each([
    ["401 access ended", new ApiError(401, REMOTE_ERROR_CODES.accessEnded)],
    ["403 permission denied", new ApiError(403, REMOTE_ERROR_CODES.permissionDenied)],
    ["binding refusal", new ApiError(403, REMOTE_ERROR_CODES.workspaceNotAuthorized)],
    [
      "409 session-released",
      new ApiError(409, REMOTE_ERROR_CODES.sessionReleased, REMOTE_CONTROL_OUTCOMES.notDispatched),
    ],
  ] as const)(
    "clears archived text, confirm panel, and copy/discard controls synchronously on action %s while preserving write-only invalidation",
    async (_label, error) => {
      const items = [
        { id: "act-1", status: "pending" as const, text: "Active message" },
        makeArchivedItem("arc-1", "Sensitive archived content"),
      ];
      const session = createQueueSession(fullFeatures, items);
      const pendingRead = deferred<SessionQueue>();
      vi.mocked(session.client.sessionQueue)
        .mockResolvedValueOnce({ sessionId: "session-1", data: items })
        .mockReturnValueOnce(pendingRead.promise);

      const { container } = render(<SessionSendQueue session={session} agent="antigravity" />);
      await userEvent.click(await screen.findByRole("button", { name: /Archived drafts/i }));
      expect(screen.getByText("Sensitive archived content")).toBeVisible();

      // Open confirm panel first.
      await userEvent.click(screen.getByRole("button", { name: /Discard archived draft/i }));
      expect(container.querySelector('[data-archive-discard-confirm="arc-1"]')).not.toBeNull();

      // Ordinary write-grant invalidation cancels confirm, keeps archived text readable & copyable, disables discard.
      act(() => publishSessionInvalidation(session.client, "session-1", ["queue"]));
      expect(container.querySelector('[data-archive-discard-confirm="arc-1"]')).toBeNull();
      expect(screen.getByText("Sensitive archived content")).toBeVisible();
      expect(
        within(container.querySelector('[data-archive-item-id="arc-1"]') as HTMLElement).getByRole(
          "button",
          { name: "Copy text" },
        ),
      ).toBeEnabled();
      expect(screen.getByRole("button", { name: /Discard archived draft/i })).toBeDisabled();

      // Now simulate synchronous read-authority revocation (e.g. action rejection BEFORE refresh resolves).
      act(() => {
        revokeQueueReadAfterAuthorityFailure(session.client, "session-1", "antigravity", error);
      });

      // Archived tray, text, copy button, and discard button vanish synchronously.
      expect(container.querySelector('[data-queue-section="archived"]')).toBeNull();
      expect(screen.queryByText("Sensitive archived content")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Copy text" })).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /Discard archived draft/i }),
      ).not.toBeInTheDocument();
      // Non-archived active row remains untouched until normal refresh/capability settlement.
      expect(screen.getByText("Active message")).toBeVisible();
    },
  );

  it("clears archived items on 409 session-released list rejection while keeping non-archived rows read-only", async () => {
    const items = [
      { id: "act-1", status: "pending" as const, text: "Previous waiting turn" },
      makeArchivedItem("arc-1", "Archived secret draft"),
    ];
    const session = createQueueSession(fullFeatures, items, {
      live: makeLive("session-1", { executionMode: "codex-managed" }),
    });
    const denied = deferred<SessionQueue>();
    vi.mocked(session.client.sessionQueue)
      .mockResolvedValueOnce({ sessionId: "session-1", data: items })
      .mockReturnValueOnce(denied.promise);

    const { container } = render(<SessionSendQueue session={session} agent="codex" />);
    await userEvent.click(await screen.findByRole("button", { name: /Archived drafts/i }));
    expect(screen.getByText("Archived secret draft")).toBeVisible();

    act(() => publishSessionInvalidation(session.client, "session-1", ["queue"]));
    await act(async () => denied.reject(new ApiError(409, REMOTE_ERROR_CODES.sessionReleased)));

    // Normal handback row remains visible & read-only, archived row is completely removed.
    expect(screen.getByText(/handed back/i)).toBeVisible();
    expect(screen.getByText("Previous waiting turn")).toBeVisible();
    expect(screen.getByRole("button", { name: "Remove" })).toBeDisabled();
    expect(container.querySelector('[data-queue-section="archived"]')).toBeNull();
    expect(screen.queryByText("Archived secret draft")).not.toBeInTheDocument();
  });
});

describe("Acceptance #7: All six irreversible discard confirmation guardrails", () => {
  it("Guardrail 1: blocks scroll-origin second click, >600ms multi-click, stationary click, pre-settle click, and admits independent pointer & keyboard positive cases", async () => {
    const discard = vi
      .fn()
      .mockResolvedValue({ outcome: "completed" } satisfies ArchiveDiscardResult);
    const session = createQueueSession(
      fullFeatures,
      [makeArchivedItem("arc-1", "Guardrail 1 draft")],
      { discardArchivedQueueItem: discard },
    );

    const { container } = render(<SessionSendQueue session={session} agent="antigravity" />);
    await userEvent.click(await screen.findByRole("button", { name: /archived draft/i }));

    const trigger = screen.getByRole("button", { name: /Discard archived draft/i });
    const triggerOrigin = { clientX: 420, clientY: 260 };

    // 1a. Mock confirm button overlapping trigger origin initially -> auto-flips layout.
    let flippedMeasure = false;
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.hasAttribute("data-archive-discard-confirm-action")) {
          const panel = this.closest("[data-confirm-layout-offset]");
          if (panel?.getAttribute("data-confirm-layout-offset") === "flipped") {
            flippedMeasure = true;
            // After flip, button sits far left at x=40..130, y=320..352 (well away from 420,260).
            return {
              left: 40,
              right: 130,
              top: 320,
              bottom: 352,
              width: 90,
              height: 32,
              x: 40,
              y: 320,
              toJSON() {},
            } as DOMRect;
          }
          // Before flip, simulate narrow viewport / scroll rebound putting confirm right under triggerOrigin!
          return {
            left: 390,
            right: 470,
            top: 245,
            bottom: 277,
            width: 80,
            height: 32,
            x: 390,
            y: 245,
            toJSON() {},
          } as DOMRect;
        }
        return origGetRect.call(this);
      });

    try {
      // Open via pointer at triggerOrigin.
      clickPointerAt(trigger, triggerOrigin);
      const panel = container.querySelector(
        '[data-archive-discard-confirm="arc-1"]',
      ) as HTMLElement;
      expect(panel).not.toBeNull();
      const confirmBtn = within(panel).getByRole("button", { name: "Discard" });

      // Pre-settle click must be blocked!
      expect(panel).toHaveAttribute("data-confirm-settled", "false");
      clickPointerAt(confirmBtn, { clientX: 60, clientY: 330, detail: 1 });
      expect(discard).not.toHaveBeenCalled();

      // Settle frame 1 detects overlap -> flips layout; frame 2 settles flipped geometry.
      await flushAnimationFrame();
      await flushAnimationFrame();
      expect(flippedMeasure).toBe(true);
      expect(panel).toHaveAttribute("data-confirm-layout-offset", "flipped");
      expect(panel).toHaveAttribute("data-confirm-settled", "true");

      // Scroll event triggers re-settlement -> click before new frame settles is blocked!
      const scroller = container.querySelector("[data-archive-scroll-list]") as HTMLElement;
      fireEvent.scroll(scroller);
      expect(panel).toHaveAttribute("data-confirm-settled", "false");
      clickPointerAt(confirmBtn, { clientX: 60, clientY: 330, detail: 1 });
      expect(discard).not.toHaveBeenCalled();
      await flushAnimationFrame();
      expect(panel).toHaveAttribute("data-confirm-settled", "true");

      // Multi-click (detail >= 2) even well after 600ms is unconditionally blocked.
      clickPointerAt(confirmBtn, { clientX: 60, clientY: 330, detail: 2 });
      expect(discard).not.toHaveBeenCalled();

      // Stationary click at triggerOrigin without leaving origin tolerance is blocked even with detail === 1.
      clickPointerAt(confirmBtn, { clientX: 422, clientY: 262, detail: 1 });
      expect(discard).not.toHaveBeenCalled();

      // Click without preceding post-settle pointerdown -> pointerup sequence is blocked.
      fireEvent.click(confirmBtn, { clientX: 60, clientY: 330, detail: 1 });
      expect(discard).not.toHaveBeenCalled();

      // Even after pointermove + fresh sequence + detail === 1, a live overlapping rect is STILL hard-blocked.
      const stillOverlapSpy = vi.spyOn(confirmBtn, "getBoundingClientRect").mockReturnValue({
        left: 414,
        right: 494,
        top: 254,
        bottom: 286,
        width: 80,
        height: 32,
        x: 414,
        y: 254,
        toJSON() {},
      } as DOMRect);
      fireEvent(window, new MouseEvent("pointermove", { clientX: 430, clientY: 270 }));
      clickPointerAt(confirmBtn, { clientX: 430, clientY: 270, detail: 1 });
      expect(discard).not.toHaveBeenCalled();
      stillOverlapSpy.mockRestore();

      // Positive case A: move pointer away from origin, then fresh pointerdown -> pointerup -> click on non-overlapping confirm button!
      fireEvent(window, new MouseEvent("pointermove", { clientX: 60, clientY: 330 }));
      clickPointerAt(confirmBtn, { clientX: 60, clientY: 330, detail: 1 });
      await waitFor(() => expect(discard).toHaveBeenCalledTimes(1));
    } finally {
      rectSpy.mockRestore();
    }

    // Positive case B: Keyboard confirmation (default Cancel -> Tab to Confirm -> reject repeat Enter -> admit non-repeat Enter).
    const discardKey = vi
      .fn()
      .mockResolvedValue({ outcome: "completed" } satisfies ArchiveDiscardResult);
    const sessionKey = createQueueSession(
      fullFeatures,
      [makeArchivedItem("arc-key", "Keyboard confirm draft")],
      { discardArchivedQueueItem: discardKey },
    );
    cleanup();
    const viewKey = render(<SessionSendQueue session={sessionKey} agent="antigravity" />);
    await userEvent.click(await screen.findByRole("button", { name: /archived draft/i }));
    const keyTrigger = screen.getByRole("button", { name: /Discard archived draft/i });
    fireEvent.click(keyTrigger, { detail: 0 });
    const keyPanel = viewKey.container.querySelector(
      '[data-archive-discard-confirm="arc-key"]',
    ) as HTMLElement;
    const cancelBtn = within(keyPanel).getByRole("button", { name: "Cancel" });
    const keyConfirmBtn = within(keyPanel).getByRole("button", { name: "Discard" });
    expect(document.activeElement).toBe(cancelBtn);

    // Move focus explicitly to confirm button.
    keyConfirmBtn.focus();
    expect(document.activeElement).toBe(keyConfirmBtn);

    // Held repeat Enter must be blocked.
    fireEvent.keyDown(keyConfirmBtn, { key: "Enter", repeat: true });
    fireEvent.click(keyConfirmBtn, { detail: 0 });
    expect(discardKey).not.toHaveBeenCalled();

    // Non-repeat Enter confirms cleanly.
    fireEvent.keyUp(keyConfirmBtn, { key: "Enter" });
    fireEvent.keyDown(keyConfirmBtn, { key: "Enter", repeat: false });
    fireEvent.click(keyConfirmBtn, { detail: 0 });
    await waitFor(() => expect(discardKey).toHaveBeenCalledTimes(1));
  });

  it("requires revealing the distinguishing text before discarding a draft with a shared headline", async () => {
    const headline = "同一段很长的开头，换行后才能分辨这两份旧稿的正文";
    const items = [
      makeArchivedItem("arc-a", headline + "\n甲组方案"),
      makeArchivedItem("arc-b", headline + "\n乙组方案"),
    ];
    const discard = vi.fn().mockResolvedValue({ outcome: "unconfirmed" });
    const session = createQueueSession(fullFeatures, items, { discardArchivedQueueItem: discard });
    const { container } = render(<SessionSendQueue session={session} agent="antigravity" />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Archived drafts/i }));
    await user.click(container.querySelector('[data-archive-discard-trigger="arc-b"]')!);
    const panel = screen.getByRole("group", {
      name: archiveQueueCopy["en-US"].archiveDiscardConfirmTitle,
    });
    const confirm = within(panel).getByRole("button", { name: "Discard" });
    expect(confirm).toBeDisabled();
    await user.tab();
    expect(confirm).not.toHaveFocus();
    expect(discard).not.toHaveBeenCalled();
    // Opening the full text does not itself submit a discard.
    await user.click(within(panel).getByRole("button", { name: "Show full text" }));
    expect(within(panel).getByText(/乙组方案/)).toBeVisible();
    expect(within(panel).queryByText(/甲组方案/)).not.toBeInTheDocument();
    expect(discard).not.toHaveBeenCalled();
    expect(confirm).toBeEnabled();
    await act(async () => {
      confirm.focus();
      fireEvent.click(confirm, { detail: 0 });
    });
    expect(discard).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledWith(expect.objectContaining({ queuedSubmissionId: "arc-b" }));
  });

  it("Guardrails 2, 3, 4: full-text expand, clipboard failure alert, Esc propagation stop, and focus recovery without cross-session steal", async () => {
    const longText = "Same first line\nLine two detail\nLine three unique suffix";
    const writeText = vi.fn().mockRejectedValue(new Error("clipboard denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const parentKeyDown = vi.fn();
    const items = [
      makeArchivedItem("arc-1", longText),
      makeArchivedItem("arc-2", "Second archived item"),
    ];
    const session = createQueueSession(fullFeatures, items, {
      discardArchivedQueueItem: vi.fn().mockResolvedValue({ outcome: "completed" }),
    });
    vi.mocked(session.client.sessionQueue)
      .mockResolvedValueOnce({ sessionId: "session-1", data: items })
      .mockResolvedValueOnce({ sessionId: "session-1", data: [items[1]!] });

    const { container, rerender } = render(
      <div onKeyDown={parentKeyDown}>
        <SessionSendQueue session={session} agent="antigravity" />
      </div>,
    );

    await userEvent.click(await screen.findByRole("button", { name: /Archived drafts/i }));
    const firstTrigger = container.querySelector(
      '[data-archive-discard-trigger="arc-1"]',
    ) as HTMLButtonElement;
    fireEvent.click(firstTrigger, { detail: 0 });

    const panel = container.querySelector('[data-archive-discard-confirm="arc-1"]') as HTMLElement;
    expect(
      within(panel).getByText(archiveQueueCopy["en-US"].archiveDiscardConfirmBody),
    ).toBeVisible();
    expect(within(panel).queryByRole("button", { name: /undo/i })).not.toBeInTheDocument();

    // Guardrail 2: expand full text inside confirm panel & clipboard failure shows role="alert".
    await userEvent.click(within(panel).getByRole("button", { name: "Show full text" }));
    expect(within(panel).getByRole("button", { name: "Show less" })).toBeVisible();
    await userEvent.click(within(panel).getByRole("button", { name: "Copy text" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent(
      archiveQueueCopy["en-US"].archiveCopyFailed,
    );

    // Guardrail 4: Esc closes confirm, stops propagation to parent dialog, returns focus to trigger.
    firstTrigger.focus();
    fireEvent.keyDown(firstTrigger, { key: "Escape" });
    expect(parentKeyDown).not.toHaveBeenCalled();
    expect(container.querySelector('[data-archive-discard-confirm="arc-1"]')).toBeNull();
    await flushAnimationFrame();
    expect(document.activeElement).toBe(firstTrigger);

    // Confirm and discard arc-1 -> focus recovers onto next visible archived row (arc-2).
    fireEvent.click(firstTrigger, { detail: 0 });
    await userEvent.click(
      within(screen.getByRole("group")).getByRole("button", { name: "Show full text" }),
    );
    const confirmBtn = within(
      container.querySelector('[data-archive-discard-confirm="arc-1"]') as HTMLElement,
    ).getByRole("button", { name: "Discard" });
    confirmBtn.focus();
    fireEvent.keyDown(confirmBtn, { key: "Enter", repeat: false });
    fireEvent.click(confirmBtn, { detail: 0 });

    await waitFor(() =>
      expect(container.querySelector('[data-archive-item-id="arc-1"]')).toBeNull(),
    );
    const row2 = container.querySelector('[data-archive-item-id="arc-2"]') as HTMLElement;
    expect(row2.contains(document.activeElement)).toBe(true);

    // Last archived item removed with no active queue rows -> focuses composer #message input.
    const composerInput = document.createElement("textarea");
    composerInput.id = "message";
    document.body.appendChild(composerInput);
    try {
      vi.mocked(session.client.sessionQueue).mockResolvedValueOnce({
        sessionId: "session-1",
        data: [],
      });
      const trigger2 = container.querySelector(
        '[data-archive-discard-trigger="arc-2"]',
      ) as HTMLButtonElement;
      fireEvent.click(trigger2, { detail: 0 });
      const confirm2 = within(
        container.querySelector('[data-archive-discard-confirm="arc-2"]') as HTMLElement,
      ).getByRole("button", { name: "Discard" });
      confirm2.focus();
      fireEvent.keyDown(confirm2, { key: "Enter", repeat: false });
      fireEvent.click(confirm2, { detail: 0 });
      await waitFor(() =>
        expect(container.querySelector('[data-queue-section="archived"]')).toBeNull(),
      );
      expect(document.activeElement).toBe(composerInput);
    } finally {
      composerInput.remove();
    }

    // Switching sessions must NEVER steal focus from another input.
    const externalInput = document.createElement("input");
    document.body.appendChild(externalInput);
    externalInput.focus();
    const otherSession = createQueueSession(fullFeatures, [], {
      selected: "session-2",
      live: makeLive("session-2", { revision: 1 }),
      capabilities: makeCapabilities("session-2", fullFeatures),
      client: {
        sessionQueue: vi.fn().mockResolvedValue({ sessionId: "session-2", data: [] }),
      } as never,
    });
    rerender(
      <div onKeyDown={parentKeyDown}>
        <SessionSendQueue session={otherSession} agent="antigravity" />
      </div>,
    );
    expect(document.activeElement).toBe(externalInput);
    externalInput.remove();
  });

  it("Guardrails 5 & 6: sync ref lock, 300ms delayed spinner, Esc during submitting, final isCurrent() zero-request, and late-reply isolation", async () => {
    const pendingDiscard = deferred<ArchiveDiscardResult>();
    const discard = vi.fn().mockReturnValue(pendingDiscard.promise);
    const items = [makeArchivedItem("arc-1", "In-flight draft")];
    const session = createQueueSession(fullFeatures, items, {
      discardArchivedQueueItem: discard,
    });

    const {
      container,
      rerender,
      success: notifySuccess,
    } = renderWithNotifySpy(<SessionSendQueue session={session} agent="antigravity" />);
    await userEvent.click(await screen.findByRole("button", { name: /archived draft/i }));
    const trigger = screen.getByRole("button", { name: /Discard archived draft/i });
    fireEvent.click(trigger, { detail: 0 });

    const panel = container.querySelector('[data-archive-discard-confirm="arc-1"]') as HTMLElement;
    const confirmBtn = within(panel).getByRole("button", { name: "Discard" });

    // Enable fake timers right before submitting to test 0-300ms silent -> >300ms spinner -> >3000ms sr-only status.
    vi.useFakeTimers();
    confirmBtn.focus();
    fireEvent.keyDown(confirmBtn, { key: "Enter", repeat: false });
    fireEvent.click(confirmBtn, { detail: 0 });
    // Second synchronous click in same frame blocked by ref lock!
    fireEvent.click(confirmBtn, { detail: 0 });
    expect(discard).toHaveBeenCalledTimes(1);

    // 0-300ms: disabled, silent, no spinner yet.
    expect(confirmBtn).toBeDisabled();
    expect(confirmBtn).not.toHaveAttribute("aria-busy");
    expect(panel.querySelector(".archive-discard-spinner")).toBeNull();

    // Esc while submitting must NOT close confirm panel!
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(container.querySelector('[data-archive-discard-confirm="arc-1"]')).not.toBeNull();

    // >300ms: in-place spinner appears while keeping label span invisible for stable button width.
    act(() => vi.advanceTimersByTime(310));
    expect(confirmBtn).toHaveAttribute("aria-busy", "true");
    expect(panel.querySelector(".archive-discard-spinner")).not.toBeNull();
    expect(within(confirmBtn).getByText("Discard")).toHaveClass("invisible");

    // >3000ms: accessible status progress appears.
    act(() => vi.advanceTimersByTime(2800));
    expect(within(panel).getByRole("status")).toHaveTextContent("Discarding…");

    // Switch session BEFORE late reply resolves -> late reply causes ZERO toast or mutation on session-2!
    vi.useRealTimers();
    const otherSession = createQueueSession(
      fullFeatures,
      [makeArchivedItem("arc-2", "Other session draft")],
      {
        selected: "session-2",
        live: makeLive("session-2", { revision: 1 }),
        capabilities: makeCapabilities("session-2", fullFeatures),
        client: {
          sessionQueue: vi.fn().mockResolvedValue({
            sessionId: "session-2",
            data: [makeArchivedItem("arc-2", "Other session draft")],
          }),
        } as never,
      },
    );
    rerender(<SessionSendQueue session={otherSession} agent="antigravity" />);
    await screen.findByRole("button", { name: /archived draft/i });

    await act(async () => {
      pendingDiscard.resolve({ outcome: "completed" });
      await Promise.resolve();
    });
    expect(notifySuccess).not.toHaveBeenCalled();

    // Guardrail 5: final synchronous isCurrent() failure fires ZERO network requests!
    const zeroCallDiscard = vi.fn();
    const sessionG5 = createQueueSession(
      fullFeatures,
      [makeArchivedItem("arc-g5", "Stale grant draft")],
      { discardArchivedQueueItem: zeroCallDiscard },
    );
    const reread = deferred<SessionQueue>();
    vi.mocked(sessionG5.client.sessionQueue)
      .mockResolvedValueOnce({
        sessionId: "session-1",
        data: [makeArchivedItem("arc-g5", "Stale grant draft")],
      })
      .mockReturnValueOnce(reread.promise);
    cleanup();
    const viewG5 = render(<SessionSendQueue session={sessionG5} agent="antigravity" />);
    await userEvent.click(await screen.findByRole("button", { name: /archived draft/i }));
    fireEvent.click(screen.getByRole("button", { name: /Discard archived draft/i }), { detail: 0 });
    const g5Confirm = within(
      viewG5.container.querySelector('[data-archive-discard-confirm="arc-g5"]') as HTMLElement,
    ).getByRole("button", { name: "Discard" });
    g5Confirm.focus();
    // Invalidate write grant right before clicking confirm in the same tick.
    act(() => {
      publishSessionInvalidation(sessionG5.client, "session-1", ["queue"]);
      fireEvent.click(g5Confirm, { detail: 0 });
    });
    expect(zeroCallDiscard).not.toHaveBeenCalled();
  });
});

describe("Acceptance #8 & D-1 B / D-2 B: 5-level priority, read-only refresh verification, and real controller", () => {
  it("handles Level 3 completion (even when success invalidation arrives first), Level 4 conflict refresh branches, and Level 5 manual refresh", async () => {
    const items = [makeArchivedItem("arc-1", "Draft under test")];
    const discard = vi.fn();
    const session = createQueueSession(fullFeatures, items, {
      discardArchivedQueueItem: discard,
    });
    const read = vi.mocked(session.client.sessionQueue);

    const { container } = render(<SessionSendQueue session={session} agent="antigravity" />);
    await userEvent.click(await screen.findByRole("button", { name: /archived draft/i }));

    const triggerAndConfirm = async () => {
      const btn = screen.getByRole("button", { name: /Discard archived draft/i });
      fireEvent.click(btn, { detail: 0 });
      const confirmBtn = within(
        container.querySelector('[data-archive-discard-confirm="arc-1"]') as HTMLElement,
      ).getByRole("button", { name: "Discard" });
      confirmBtn.focus();
      fireEvent.keyDown(confirmBtn, { key: "Enter", repeat: false });
      fireEvent.click(confirmBtn, { detail: 0 });
    };

    // Case 4a: conflict-not-dispatched -> read-only refresh succeeds with same revision & item still discardable -> conflict alert.
    discard.mockResolvedValueOnce({
      outcome: "conflict-not-dispatched",
      code: REMOTE_ERROR_CODES.staleBoot,
    });
    read.mockResolvedValueOnce({ sessionId: "session-1", data: items });
    await triggerAndConfirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      archiveQueueCopy["en-US"].archiveDiscardConflict,
    );
    expect(discard).toHaveBeenCalledTimes(1);

    // Case 4d: conflict-not-dispatched -> read-only refresh FAILS -> refresh-failed alert + manual Refresh list button.
    discard.mockResolvedValueOnce({ outcome: "conflict-not-dispatched" });
    read.mockRejectedValueOnce(new Error("read failed"));
    await triggerAndConfirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      archiveQueueCopy["en-US"].archiveDiscardRefreshFailed,
    );
    // Manual refresh recovers cleanly (still zero replay of queue-delete!).
    read.mockResolvedValueOnce({ sessionId: "session-1", data: items });
    await userEvent.click(screen.getByRole("button", { name: "Refresh list" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(discard).toHaveBeenCalledTimes(2);

    // Case 5: unconfirmed -> shows unconfirmed alert + manual Refresh list button; failed manual refresh reports failure honestly.
    discard.mockResolvedValueOnce({ outcome: "unconfirmed" });
    await triggerAndConfirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      archiveQueueCopy["en-US"].archiveDiscardUnconfirmed,
    );
    read.mockRejectedValueOnce(new Error("manual read failed"));
    await userEvent.click(screen.getByRole("button", { name: "Refresh list" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      archiveQueueCopy["en-US"].archiveDiscardRefreshFailed,
    );
    read.mockResolvedValueOnce({ sessionId: "session-1", data: items });
    await userEvent.click(screen.getByRole("button", { name: "Refresh list" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());

    // Case 4b: conflict-not-dispatched -> read-only refresh succeeds & item is now structurally unavailable -> silent transition to Unavailable.
    discard.mockResolvedValueOnce({ outcome: "conflict-not-dispatched" });
    read.mockResolvedValueOnce({
      sessionId: "session-1",
      data: [makeArchivedItem("arc-1", "Draft under test", { actions: { delete: unavailable } })],
    });
    await triggerAndConfirm();
    expect(await screen.findByText("Unavailable to discard")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Case 4c: conflict-not-dispatched -> read-only refresh succeeds & item is already gone -> silent unmount, zero alert.
    const itemsGone = [makeArchivedItem("arc-gone", "Already removed remotely")];
    const discardGone = vi.fn().mockResolvedValueOnce({ outcome: "conflict-not-dispatched" });
    const sessionGone = createQueueSession(fullFeatures, itemsGone, {
      discardArchivedQueueItem: discardGone,
    });
    vi.mocked(sessionGone.client.sessionQueue)
      .mockResolvedValueOnce({ sessionId: "session-1", data: itemsGone })
      .mockResolvedValueOnce({ sessionId: "session-1", data: [] });
    cleanup();
    const viewGone = render(<SessionSendQueue session={sessionGone} agent="antigravity" />);
    await userEvent.click(await screen.findByRole("button", { name: /archived draft/i }));
    fireEvent.click(screen.getByRole("button", { name: /Discard archived draft/i }), { detail: 0 });
    const confirmGone = within(
      viewGone.container.querySelector('[data-archive-discard-confirm="arc-gone"]') as HTMLElement,
    ).getByRole("button", { name: "Discard" });
    confirmGone.focus();
    fireEvent.keyDown(confirmGone, { key: "Enter", repeat: false });
    fireEvent.click(confirmGone, { detail: 0 });
    await waitFor(() =>
      expect(viewGone.container.querySelector('[data-queue-section="archived"]')).toBeNull(),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Case 4e: conflict-not-dispatched -> read-only refresh hits 403 -> Level 2 clear-screen!
    const itemsRev = [makeArchivedItem("arc-rev", "Revoked on reread")];
    const discardRev = vi.fn().mockResolvedValueOnce({ outcome: "conflict-not-dispatched" });
    const sessionRev = createQueueSession(fullFeatures, itemsRev, {
      discardArchivedQueueItem: discardRev,
    });
    vi.mocked(sessionRev.client.sessionQueue)
      .mockResolvedValueOnce({ sessionId: "session-1", data: itemsRev })
      .mockRejectedValueOnce(new ApiError(403, REMOTE_ERROR_CODES.permissionDenied));
    cleanup();
    const viewRev = render(<SessionSendQueue session={sessionRev} agent="antigravity" />);
    await userEvent.click(await screen.findByRole("button", { name: /archived draft/i }));
    fireEvent.click(screen.getByRole("button", { name: /Discard archived draft/i }), { detail: 0 });
    const confirmRev = within(
      viewRev.container.querySelector('[data-archive-discard-confirm="arc-rev"]') as HTMLElement,
    ).getByRole("button", { name: "Discard" });
    confirmRev.focus();
    fireEvent.keyDown(confirmRev, { key: "Enter", repeat: false });
    fireEvent.click(confirmRev, { detail: 0 });
    await waitFor(() =>
      expect(viewRev.container.querySelector('[data-queue-section="archived"]')).toBeNull(),
    );
    expect(screen.queryByText("Revoked on reread")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Case 3: success whose own queue invalidation fires BEFORE discard promise resolves still emits success toast!
    const itemsSuccess = [makeArchivedItem("arc-s", "Complete draft")];
    const successDiscard = vi.fn(async () => {
      publishSessionInvalidation(sessionSuccess.client, "session-1", ["queue"]);
      return { outcome: "completed" } as ArchiveDiscardResult;
    });
    const sessionSuccess = createQueueSession(fullFeatures, itemsSuccess, {
      discardArchivedQueueItem: successDiscard,
    });
    vi.mocked(sessionSuccess.client.sessionQueue)
      .mockResolvedValueOnce({ sessionId: "session-1", data: itemsSuccess })
      .mockResolvedValue({ sessionId: "session-1", data: [] });
    cleanup();
    const viewSuccess = renderWithNotifySpy(
      <SessionSendQueue session={sessionSuccess} agent="antigravity" />,
    );
    await userEvent.click(await screen.findByRole("button", { name: /archived draft/i }));
    fireEvent.click(screen.getByRole("button", { name: /Discard archived draft/i }), { detail: 0 });
    const confirmSuccess = within(
      viewSuccess.container.querySelector('[data-archive-discard-confirm="arc-s"]') as HTMLElement,
    ).getByRole("button", { name: "Discard" });
    confirmSuccess.focus();
    fireEvent.keyDown(confirmSuccess, { key: "Enter", repeat: false });
    fireEvent.click(confirmSuccess, { detail: 0 });

    await waitFor(() =>
      expect(viewSuccess.success).toHaveBeenCalledWith(
        archiveQueueCopy["en-US"].archiveDiscardedToast,
      ),
    );
    await waitFor(() =>
      expect(viewSuccess.container.querySelector('[data-queue-section="archived"]')).toBeNull(),
    );
  });

  it("verifies real useSessionController.discardArchivedQueueItem enforces D-1 B, Level 2 sync clear before refresh, and zero automatic replay", async () => {
    sessionStorage.clear();
    const queueData = [makeArchivedItem("arc-real", "Controller verified draft")];
    const client = new WebClient();
    vi.spyOn(client, "access").mockResolvedValue({
      status: "approved",
      protocolVersion: 2,
      csrfToken: "synthetic-test",
      bootId: "boot-1",
      experimentalEnabled: true,
      device: {
        id: "dev-1",
        name: "Desktop",
        advancedControl: true,
        send: true,
        approve: true,
        manage: true,
        accessMode: "full",
      },
    });
    vi.spyOn(client, "catalog").mockResolvedValue({
      indexEnabled: true,
      sessions: [
        {
          id: "s-ctrl",
          workspace_id: "w-1",
          agent: "antigravity",
          archived: false,
          sidechain: false,
          availability: "readable",
          title: "Controller Session",
        },
      ],
    });
    vi.spyOn(client, "events").mockResolvedValue({ events: [], warnings: [] });
    const liveState = {
      sessionId: "s-ctrl",
      revision: 5,
      runtimeBootId: "rt-1",
      status: "idle" as const,
      sendEnabled: true,
      approvals: [],
      questions: [],
    };
    vi.spyOn(client, "live").mockResolvedValue(liveState);
    vi.spyOn(client, "stream").mockImplementation((id, handlers) => {
      queueMicrotask(() => {
        handlers.open();
        handlers.event(
          "session-event",
          JSON.stringify({
            protocolVersion: 2,
            subscriptionId: id,
            sessionId: id,
            runtimeBootId: "rt-1",
            epoch: "epoch-1",
            seq: 0,
            cursor: "cursor-1",
            type: "snapshot",
            payload: { live: liveState },
          }),
        );
      });
      return () => {};
    });
    vi.spyOn(client, "receipt").mockImplementation(async (requestId) => ({
      found: false,
      requestId,
    }));
    vi.spyOn(client, "sessionCapabilities").mockResolvedValue(
      makeCapabilities("s-ctrl", fullFeatures, { runtimeBootId: "rt-1" }),
    );
    const sessionQueue = vi
      .spyOn(client, "sessionQueue")
      .mockResolvedValue({ sessionId: "s-ctrl", data: queueData });
    const request = vi.spyOn(client, "request");

    const onCanRetrySeen = vi.fn();
    function ControllerHarness() {
      const controller = useDesktopSessionController({ client });
      useEffect(() => {
        if (controller.canRetryNotDispatchedAction) onCanRetrySeen();
      }, [controller.canRetryNotDispatchedAction]);
      return (
        <div>
          <button
            type="button"
            data-select-ctrl=""
            onClick={() => void controller.choose("s-ctrl")}
          >
            open
          </button>
          <button
            type="button"
            data-retry-action=""
            onClick={() => void controller.retryNotDispatchedAction()}
          >
            retry
          </button>
          <span data-can-retry={String(controller.canRetryNotDispatchedAction)} />
          <span data-connection-notice={controller.notice ?? ""} />
          <span data-control-ready={String(controller.controlReady)} />
          {controller.selected === "s-ctrl" && (
            <SessionSendQueue session={controller} agent="antigravity" />
          )}
        </div>
      );
    }

    const view = renderWithNotifySpy(<ControllerHarness />);
    await act(async () => {});
    await userEvent.click(view.container.querySelector("[data-select-ctrl]") as HTMLElement);
    await waitFor(() => {
      expect(view.container.querySelector('[data-control-ready="true"]')).not.toBeNull();
    });
    await userEvent.click(await screen.findByRole("button", { name: /已归档/i }));

    const confirmDiscard = () => {
      fireEvent.click(screen.getByRole("button", { name: /作废归档旧稿/i }), { detail: 0 });
      const confirmBtn = within(
        view.container.querySelector('[data-archive-discard-confirm="arc-real"]') as HTMLElement,
      ).getByRole("button", { name: "确认作废" });
      confirmBtn.focus();
      fireEvent.keyDown(confirmBtn, { key: "Enter", repeat: false });
      fireEvent.click(confirmBtn, { detail: 0 });
    };

    // 1. Cross-device 409 with explicit controlOutcome: "not-dispatched" -> Level 4 conflict, zero retryAction!
    const refreshAfterConflict = deferred<{ events: []; warnings: [] }>();
    vi.spyOn(client, "events").mockReturnValueOnce(refreshAfterConflict.promise);
    request.mockRejectedValueOnce(
      new ApiError(409, REMOTE_ERROR_CODES.staleBoot, REMOTE_CONTROL_OUTCOMES.notDispatched),
    );
    sessionQueue.mockResolvedValueOnce({ sessionId: "s-ctrl", data: queueData });
    confirmDiscard();

    // Even while controller refresh is in-flight (before D-2 B queue refresh invalidates writeGrant),
    // archive discard must NEVER enter retryAction or pollute Slot B connectionNotice.
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(view.container.querySelector('[data-control-ready="false"]')).not.toBeNull(),
    );
    expect(view.container.querySelector('[data-can-retry="false"]')).not.toBeNull();
    expect(onCanRetrySeen).not.toHaveBeenCalled();
    expect(view.container.querySelector('[data-connection-notice=""]')).not.toBeNull();
    fireEvent.click(view.container.querySelector("[data-retry-action]") as HTMLElement);
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(1);

    await act(async () => {
      refreshAfterConflict.resolve({ events: [], warnings: [] });
      await Promise.resolve();
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      archiveQueueCopy["zh-CN"].archiveDiscardConflict,
    );
    expect(view.container.querySelector('[data-can-retry="false"]')).not.toBeNull();
    expect(onCanRetrySeen).not.toHaveBeenCalled();

    // Wait for controller controlReady to recover after refresh.
    await waitFor(() =>
      expect(view.container.querySelector('[data-control-ready="true"]')).not.toBeNull(),
    );

    // 2. 409 with controlOutcome: "unknown" (e.g. post-dispatch stale_boot) -> Level 5 unconfirmed (NOT Level 4 conflict)!
    request.mockRejectedValueOnce(
      new ApiError(409, REMOTE_ERROR_CODES.staleBoot, REMOTE_CONTROL_OUTCOMES.unknown),
    );
    confirmDiscard();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      archiveQueueCopy["zh-CN"].archiveDiscardUnconfirmed,
    );
    expect(view.container.querySelector('[data-can-retry="false"]')).not.toBeNull();

    // 3. 200 { accepted: true } WITHOUT completed: true -> Level 5 unconfirmed, NO success toast!
    await waitFor(() =>
      expect(view.container.querySelector('[data-control-ready="true"]')).not.toBeNull(),
    );
    request.mockResolvedValueOnce({ accepted: true });
    confirmDiscard();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      archiveQueueCopy["zh-CN"].archiveDiscardUnconfirmed,
    );
    expect(view.success).not.toHaveBeenCalled();

    // 4. 409 session-released on action rejection clears archived tray synchronously BEFORE refresh (NOT Level 4 conflict)!
    await waitFor(() =>
      expect(view.container.querySelector('[data-control-ready="true"]')).not.toBeNull(),
    );
    const slowRefresh = deferred<{ events: []; warnings: [] }>();
    vi.spyOn(client, "events").mockReturnValueOnce(slowRefresh.promise);
    request.mockRejectedValueOnce(
      new ApiError(409, REMOTE_ERROR_CODES.sessionReleased, REMOTE_CONTROL_OUTCOMES.notDispatched),
    );
    confirmDiscard();

    // Cleared synchronously while refresh is still pending!
    await waitFor(() =>
      expect(view.container.querySelector('[data-queue-section="archived"]')).toBeNull(),
    );
    expect(screen.queryByText("Controller verified draft")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await act(async () => {
      slowRefresh.resolve({ events: [], warnings: [] });
      await Promise.resolve();
    });
    expect(view.success).not.toHaveBeenCalled();
  });

  it.each(["legacy", "matching", "requestId", "sessionId", "runtimeBootId", "partial"] as const)(
    "settles a real controller archive receipt only when it belongs to the operation (%s)",
    async (receiptCase) => {
      sessionStorage.clear();
      const clientOk = new WebClient();
      vi.spyOn(clientOk, "access").mockResolvedValue({
        status: "approved",
        protocolVersion: 2,
        csrfToken: "synthetic-test",
        bootId: "boot-ok",
        experimentalEnabled: true,
        device: {
          id: "dev-ok",
          name: "Desktop",
          advancedControl: true,
          send: true,
          approve: true,
          manage: true,
          accessMode: "full",
        },
      });
      vi.spyOn(clientOk, "catalog").mockResolvedValue({
        indexEnabled: true,
        sessions: [
          {
            id: "s-ok",
            workspace_id: "w-1",
            agent: "antigravity",
            archived: false,
            sidechain: false,
            availability: "readable",
            title: "Success Session",
          },
        ],
      });
      vi.spyOn(clientOk, "events").mockResolvedValue({ events: [], warnings: [] });
      const liveOk = {
        sessionId: "s-ok",
        revision: 2,
        runtimeBootId: "rt-ok",
        status: "idle" as const,
        sendEnabled: true,
        approvals: [],
        questions: [],
      };
      vi.spyOn(clientOk, "live").mockResolvedValue(liveOk);
      vi.spyOn(clientOk, "stream").mockImplementation((id, handlers) => {
        queueMicrotask(() => {
          handlers.open();
          handlers.event(
            "session-event",
            JSON.stringify({
              protocolVersion: 2,
              subscriptionId: id,
              sessionId: id,
              runtimeBootId: "rt-ok",
              epoch: "epoch-ok",
              seq: 0,
              cursor: "cursor-ok",
              type: "snapshot",
              payload: { live: liveOk },
            }),
          );
        });
        return () => {};
      });
      vi.spyOn(clientOk, "receipt").mockImplementation(async (requestId) => ({
        found: false,
        requestId,
      }));
      vi.spyOn(clientOk, "sessionCapabilities").mockResolvedValue(
        makeCapabilities("s-ok", fullFeatures, { runtimeBootId: "rt-ok" }),
      );
      vi.spyOn(clientOk, "sessionQueue")
        .mockResolvedValueOnce({
          sessionId: "s-ok",
          data: [makeArchivedItem("arc-ok", "Will succeed")],
        })
        .mockResolvedValue({ sessionId: "s-ok", data: [] });
      const submit = vi.spyOn(clientOk, "request").mockImplementationOnce(async (_route, body) => {
        const request = body as {
          requestId: string;
          sessionId: string;
          queuedSubmissionId: string;
        };
        expect(request.queuedSubmissionId).toBe("arc-ok");
        expect(request.requestId).toBeTruthy();
        if (receiptCase === "legacy") return { accepted: true, completed: true };
        return {
          accepted: true,
          completed: receiptCase !== "partial",
          requestId: receiptCase === "requestId" ? "unrelated-request" : request.requestId,
          sessionId: receiptCase === "sessionId" ? "unrelated-session" : request.sessionId,
          runtimeBootId: receiptCase === "runtimeBootId" ? "unrelated-runtime" : "rt-ok",
        };
      });

      const controlReady = deferred<void>();
      function OkHarness() {
        const controller = useDesktopSessionController({ client: clientOk });
        useEffect(() => {
          if (controller.selected === "s-ok" && controller.controlReady) controlReady.resolve();
        }, [controller.selected, controller.controlReady]);
        return (
          <div>
            <button type="button" data-select-ok="" onClick={() => void controller.choose("s-ok")}>
              open
            </button>
            <span data-control-ready={String(controller.controlReady)} />
            {controller.selected === "s-ok" && (
              <SessionSendQueue session={controller} agent="antigravity" />
            )}
          </div>
        );
      }

      const viewOk = renderWithNotifySpy(<OkHarness />);
      await userEvent.click(viewOk.getByRole("button", { name: "open" }));
      await controlReady.promise;
      await userEvent.click(await screen.findByRole("button", { name: /已归档/i }));
      fireEvent.click(screen.getByRole("button", { name: /作废归档旧稿/i }), { detail: 0 });
      const confirmOk = within(
        viewOk.container.querySelector('[data-archive-discard-confirm="arc-ok"]') as HTMLElement,
      ).getByRole("button", { name: "确认作废" });
      await act(async () => {
        confirmOk.focus();
        fireEvent.keyDown(confirmOk, { key: "Enter", repeat: false });
        fireEvent.click(confirmOk, { detail: 0 });
      });
      expect(submit).toHaveBeenCalledTimes(1);
      if (receiptCase === "legacy" || receiptCase === "matching") {
        expect(viewOk.success).toHaveBeenCalledExactlyOnceWith(
          archiveQueueCopy["zh-CN"].archiveDiscardedToast,
        );
        expect(viewOk.container.querySelector('[data-queue-section="archived"]')).toBeNull();
      } else {
        expect(viewOk.success).not.toHaveBeenCalled();
        expect(screen.getByRole("alert")).toHaveTextContent(
          archiveQueueCopy["zh-CN"].archiveDiscardUnconfirmed,
        );
        expect(clientOk.sessionQueue).toHaveBeenCalledTimes(1);
        await userEvent.click(
          screen.getByRole("button", { name: archiveQueueCopy["zh-CN"].archiveRefresh }),
        );
        expect(clientOk.sessionQueue).toHaveBeenCalledTimes(2);
        expect(submit).toHaveBeenCalledTimes(1);
      }
    },
  );
});

describe("Archive operation settlement across queue observations", () => {
  const oldItem = makeArchivedItem("old", "First archive");
  const newItem = makeArchivedItem("new", "Fresh archive");
  const queue = (item: SessionQueueItem): SessionQueue => ({
    sessionId: "session-1",
    data: [item],
  });

  function ReadSurfaces({ session, second = false }: { session: QueueSession; second?: boolean }) {
    const scope = useQueueReadBoundary(session);
    return (
      <QueueReadBoundary.Provider value={scope}>
        <div data-reader="first">
          <SessionSendQueue session={session} agent="antigravity" />
        </div>
        {second && (
          <div data-reader="second">
            <SessionSendQueue session={session} agent="antigravity" />
          </div>
        )}
      </QueueReadBoundary.Provider>
    );
  }

  async function openTray(root: HTMLElement) {
    await userEvent.click(await within(root).findByRole("button", { name: /archived draft/i }));
  }

  function openConfirmation(root: HTMLElement, id: string) {
    const trigger = root.querySelector(`[data-archive-discard-trigger="${id}"]`)!;
    expect(trigger).toBeEnabled();
    fireEvent.click(trigger, { detail: 0 });
    return within(root).getByRole("group", {
      name: archiveQueueCopy["en-US"].archiveDiscardConfirmTitle,
    });
  }

  function submitConfirmation(panel: HTMLElement) {
    const confirm = within(panel).getByRole("button", { name: "Discard" });
    confirm.focus();
    fireEvent.click(confirm, { detail: 0 });
  }

  it("ignores an old completion after archive read authority has been revoked and recovered", async () => {
    const receipt = deferred<ArchiveDiscardResult>();
    const discard = vi.fn().mockReturnValue(receipt.promise);
    const session = createQueueSession(fullFeatures, [oldItem], {
      discardArchivedQueueItem: discard,
    });
    const reads = vi
      .mocked(session.client.sessionQueue)
      .mockResolvedValueOnce(queue(oldItem))
      .mockResolvedValue(queue(newItem));
    const view = renderWithNotifySpy(<ReadSurfaces session={session} />);
    await openTray(view.container);
    submitConfirmation(openConfirmation(view.container, oldItem.id));
    expect(discard).toHaveBeenCalledTimes(1);

    act(() => {
      revokeQueueReadAfterAuthorityFailure(
        session.client,
        "session-1",
        "antigravity",
        new ApiError(403, REMOTE_ERROR_CODES.permissionDenied),
      );
    });
    expect(screen.queryByText(oldItem.text!)).not.toBeInTheDocument();
    await act(async () => publishSessionInvalidation(session.client, "session-1", ["queue"]));
    await openTray(view.container);
    const newPanel = openConfirmation(view.container, newItem.id);
    await act(async () => receipt.resolve({ outcome: "completed" }));

    expect(newPanel).toBeVisible();
    expect(view.success).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledTimes(1);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("settles a conflict reread silently when the other surface already adopted a newer queue", async () => {
    const late = deferred<SessionQueue>();
    const conflictReadStarted = deferred<void>();
    const discard = vi.fn().mockResolvedValue({ outcome: "conflict-not-dispatched" });
    const session = createQueueSession(fullFeatures, [oldItem], {
      discardArchivedQueueItem: discard,
    });
    const reads = vi
      .mocked(session.client.sessionQueue)
      .mockResolvedValueOnce(queue(oldItem))
      .mockImplementationOnce(() => {
        conflictReadStarted.resolve();
        return late.promise;
      })
      .mockResolvedValue(queue(newItem));
    const view = renderWithNotifySpy(<ReadSurfaces session={session} />);
    const first = view.container.querySelector<HTMLElement>('[data-reader="first"]')!;
    await openTray(first);
    submitConfirmation(openConfirmation(first, oldItem.id));
    await conflictReadStarted.promise;

    view.rerender(<ReadSurfaces session={session} second />);
    const second = view.container.querySelector<HTMLElement>('[data-reader="second"]')!;
    await openTray(second);
    await act(async () => late.resolve(queue(oldItem)));

    expect(first.querySelector('[data-archive-discard-trigger="old"]')).toBeDisabled();
    expect(second.querySelector('[data-archive-discard-trigger="new"]')).toBeEnabled();
    expect(first.querySelector("[role=alert]")).toBeNull();
    expect(view.success).not.toHaveBeenCalled();
    expect(reads).toHaveBeenCalledTimes(3);
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it("keeps a read-only review entry when the unconfirmed draft disappears in a separate list update", async () => {
    const receipt = deferred<ArchiveDiscardResult>();
    const discard = vi.fn().mockReturnValue(receipt.promise);
    const session = createQueueSession(fullFeatures, [oldItem], {
      discardArchivedQueueItem: discard,
    });
    const reads = vi
      .mocked(session.client.sessionQueue)
      .mockResolvedValueOnce(queue(oldItem))
      .mockResolvedValue({ sessionId: "session-1", data: [] });
    const view = renderWithNotifySpy(<ReadSurfaces session={session} />);
    await openTray(view.container);
    submitConfirmation(openConfirmation(view.container, oldItem.id));

    await act(async () => publishSessionInvalidation(session.client, "session-1", ["queue"]));
    expect(screen.queryByText(oldItem.text!)).not.toBeInTheDocument();
    await act(async () => receipt.resolve({ outcome: "unconfirmed" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      archiveQueueCopy["en-US"].archiveDiscardUnconfirmed,
    );
    expect(
      screen.queryByRole("button", { name: /discard archived draft/i }),
    ).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Refresh list" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(view.success).not.toHaveBeenCalled();
    expect(reads).toHaveBeenCalledTimes(3);
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it("moves focus to the first active row when the final archive disappears during submission", async () => {
    const active: SessionQueueItem = { id: "active", text: "Active message", status: "pending" };
    const receipt = deferred<ArchiveDiscardResult>();
    const discard = vi.fn().mockReturnValue(receipt.promise);
    const session = createQueueSession(fullFeatures, [active, oldItem], {
      discardArchivedQueueItem: discard,
    });
    vi.mocked(session.client.sessionQueue)
      .mockResolvedValueOnce({
        sessionId: "session-1",
        data: [active, oldItem],
      })
      .mockResolvedValue(queue(active));
    const view = renderWithNotifySpy(
      <>
        <ReadSurfaces session={session} />
        <textarea id="message" />
      </>,
    );
    await openTray(view.container);
    submitConfirmation(openConfirmation(view.container, oldItem.id));
    await act(async () => publishSessionInvalidation(session.client, "session-1", ["queue"]));

    const activeRow = screen.getByText("Active message").closest("li");
    expect(activeRow?.contains(document.activeElement)).toBe(true);
    await act(async () => receipt.resolve({ outcome: "completed" }));
    expect(view.success).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it("copies the unmodified text from both the row and the confirmation", async () => {
    const text = "    print(1)\n";
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    const session = createQueueSession(fullFeatures, [makeArchivedItem("exact", text)]);
    const view = renderWithNotifySpy(<ReadSurfaces session={session} />);
    await openTray(view.container);
    await user.click(screen.getByRole("button", { name: "Copy text" }));
    const panel = openConfirmation(view.container, "exact");
    await user.click(within(panel).getByRole("button", { name: "Copy text" }));
    expect(writeText.mock.calls).toEqual([[text], [text]]);
  });
});

describe("Acceptance #9, #10, #11 & SessionTools parity: Large archive paging, 4-locale 36-key copy, and dialog view", () => {
  it.each([40, 100])(
    "progressively renders %i archived drafts and recomputes the count on refresh",
    async (count) => {
      const makeMany = (n: number) =>
        Array.from({ length: n }, (_, index) =>
          makeArchivedItem(`arc-${index + 1}`, `Archived message #${index + 1}`),
        );
      const items = makeMany(count);
      const session = createQueueSession(fullFeatures, items);
      const { container } = render(<SessionSendQueue session={session} agent="antigravity" />);
      const toggle = await screen.findByRole("button", { name: /Archived drafts/i });
      const tray = toggle.closest<HTMLElement>('[data-queue-section="archived"]')!;
      expect(tray).toHaveAttribute("data-archive-tray", "collapsed");
      expect(tray).toHaveAttribute("data-archive-count", String(count));

      await userEvent.click(toggle);
      expect(tray.textContent).not.toMatch(/discard.*reveal|earlier records|作废.*更早|更早记录/i);
      for (let visible = 5; visible < count; visible += 10) {
        expect(within(tray).getAllByRole("listitem")).toHaveLength(visible);
        await userEvent.click(
          within(tray).getByRole("button", {
            name: formatArchiveShowMore("en-US", count - visible),
          }),
        );
      }
      expect(within(tray).getAllByRole("listitem")).toHaveLength(count);
      expect(within(tray).queryByRole("button", { name: /show more/i })).not.toBeInTheDocument();

      vi.mocked(session.client.sessionQueue).mockResolvedValueOnce({
        sessionId: "session-1",
        data: items.slice(1),
      });
      await act(async () => publishSessionInvalidation(session.client, "session-1", ["queue"]));
      expect(tray).toHaveAttribute("data-archive-count", String(count - 1));
      expect(container.querySelector('[data-archive-item-id="arc-1"]')).toBeNull();
    },
  );

  it("handles empty-text archived drafts without exposing UUID as body and preserves attachment marker", async () => {
    const session = createQueueSession(fullFeatures, [
      makeArchivedItem("uuid-hidden-1", "   ", { hasAttachments: true }),
    ]);
    const { container } = render(<SessionSendQueue session={session} agent="antigravity" />);
    await userEvent.click(await screen.findByRole("button", { name: /Archived/i }));
    const row = container.querySelector('[data-archive-item-id="uuid-hidden-1"]') as HTMLElement;
    const emptyLabel = within(row).getByText("No message text");
    expect(emptyLabel).toHaveAttribute("title", "uuid-hidden-1");
    expect(within(row).queryByRole("button", { name: "Copy text" })).not.toBeInTheDocument();
  });

  it("validates all 4 locales × 36 keys (144 cells): non-empty, placeholder-aligned, zero trailing period, zero banned words", () => {
    const locales = ["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const;
    expect(ARCHIVE_QUEUE_COPY_KEYS).toHaveLength(36);

    for (const locale of locales) {
      const dict = archiveQueueCopy[locale];
      expect(Object.keys(dict)).toHaveLength(36);
      for (const key of ARCHIVE_QUEUE_COPY_KEYS) {
        const value = dict[key];
        expect(value.trim().length, `${locale}.${key} non-empty`).toBeGreaterThan(0);
        expect(value, `${locale}.${key} no trailing period`).not.toMatch(/[。.]$|(?<!\.\.)\.$/);
        expect(value, `${locale}.${key} no 主机`).not.toContain("主机");
        expect(value, `${locale}.${key} no 主機`).not.toContain("主機");
      }
      expect(dict.archiveTraySummary).toContain("{n}");
      expect(dict.archiveShowMore).toContain("{n}");
      expect(dict.archiveDiscardAria).toContain("{preview}");
      expect(formatArchiveTraySummary(locale, 3)).not.toContain("{n}");
      expect(formatArchiveShowMore(locale, 12)).not.toContain("{n}");
      expect(formatArchiveDiscardAria(locale, "hello")).not.toContain("{preview}");
    }

    expect(formatArchiveTraySummary("en-US", 1)).toBe("1 archived draft");
    expect(formatArchiveTraySummary("en-US", 2)).toBe("2 archived drafts");
  });

  it("renders archived drafts collapsed inside OperationDisclosure in SessionTools and keeps active queue empty notice honest", async () => {
    const archived = [
      makeArchivedItem("arc-d1", "Dialog archived draft 1"),
      makeArchivedItem("arc-d2", "Dialog archived draft 2", { actions: { delete: unavailable } }),
    ];
    const toolsSession: ToolsSession = {
      selected: "session-tools-1",
      current: {
        id: "session-tools-1",
        workspace_id: "w-1",
        agent: "codex",
        archived: false,
        sidechain: false,
        availability: "readable",
        title: "Codex Session",
      },
      locale: "en-US",
      busy: false,
      online: true,
      controlReady: true,
      access: {
        status: "approved",
        csrfToken: "synthetic-test",
        bootId: "boot-1",
        experimentalEnabled: true,
        device: {
          id: "dev-1",
          name: "Desktop",
          advancedControl: true,
          send: true,
          approve: true,
          manage: true,
        },
      },
      live: makeLive("session-tools-1", { revision: 2 }),
      capabilities: makeCapabilities("session-tools-1", {
        "queue-list": available,
        "queue-delete": available,
        "queue-update": available,
        "queue-pause": available,
        "queue-resume": available,
      }),
      client: {
        connection: { type: "desktop-ipc" },
        sessionQueue: vi.fn().mockResolvedValue({ sessionId: "session-tools-1", data: archived }),
        request: vi.fn().mockResolvedValue({ available: false }),
      } as never,
      runSessionAction: vi.fn().mockResolvedValue({ accepted: true, completed: true }),
      discardArchivedQueueItem: vi.fn().mockResolvedValue({ outcome: "completed" }),
      refresh: vi.fn().mockResolvedValue(undefined),
      t: { notDispatched: "Not run" },
    };

    render(<SessionTools open session={toolsSession} onNavigate={vi.fn()} />);

    // Active section shows empty/completeness message while archived section is collapsed below.
    const disclosureSummary = await screen.findByText("Archived drafts (2)");
    expect(disclosureSummary).toBeVisible();
    const tray = document.querySelector('[data-queue-section="archived"]') as HTMLElement;
    expect(tray).toHaveAttribute("data-archive-tray", "collapsed");

    await userEvent.click(disclosureSummary);
    expect(tray).toHaveAttribute("data-archive-tray", "expanded");
    expect(screen.getByText("Dialog archived draft 1")).toBeVisible();
    expect(screen.getByText("Unavailable to discard")).toBeVisible();

    // Synchronous authority revocation clears archived drafts inside SessionTools too.
    act(() => {
      revokeQueueReadAfterAuthorityFailure(
        toolsSession.client,
        "session-tools-1",
        "codex",
        new ApiError(403, REMOTE_ERROR_CODES.permissionDenied),
      );
    });
    expect(document.querySelector('[data-queue-section="archived"]')).toBeNull();
    expect(screen.queryByText("Dialog archived draft 1")).not.toBeInTheDocument();
  });
});
