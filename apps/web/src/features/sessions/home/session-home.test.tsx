import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  WebClient,
  type Access,
  type Approval,
  type ConversationSessionSummary,
  type ConversationTaskSummary,
  type Live,
  type UserTodoEntry,
} from "@agentkib/web-client";
import {
  catalogCopy,
  homeSessionCopy,
  interactionCardCopy,
  readStateCopy,
  pendingScope,
  readPending,
  rememberPending,
  sessionContinuationListState,
  UserTodoProvider,
} from "@agentkib/session-ui";
import { dictionaries } from "@/features/conversation/i18n";
import { publishSessionInvalidation } from "@agentkib/conversation-state";
import { HomeAttentionProvider } from "./home-attention";
import { HomeViewContext, SessionHome } from "./session-home";

const fixture = vi.hoisted(() => ({
  navigate: vi.fn(),
  session: undefined as unknown as Record<string, unknown>,
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => fixture.navigate }));
vi.mock("@/features/conversation/web-session-context", () => ({
  useSession: () => fixture.session,
}));
vi.mock("../new-session/new-session-composer", () => ({
  NewSessionComposer: ({ disabled }: { disabled?: boolean }) => (
    <section aria-label="composer" data-disabled={disabled || undefined} />
  ),
}));

const home = homeSessionCopy("en-US");
const card = interactionCardCopy("en-US");
const approval: Approval = {
  requestId: 42,
  turnId: "turn",
  method: "item/commandExecution/requestApproval",
  command: "pnpm test",
  cwd: "/demo/northstar-api",
  availableDecisions: ["accept", "decline"],
  supported: true,
};
const waiting: Live = {
  sessionId: "login",
  status: "waiting-approval",
  revision: 5,
  sendEnabled: false,
  approvals: [approval],
  questions: [],
  executionMode: "codex-managed",
};
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
function session(
  id: string,
  title: string,
  extra: Partial<ConversationSessionSummary> = {},
): ConversationSessionSummary {
  return {
    id,
    workspace_id: "north",
    agent: "codex",
    title,
    updated_at: minutesAgo(30),
    archived: false,
    sidechain: false,
    availability: "readable",
    ...extra,
  };
}
const unread = (outcome: "completed" | "failed"): ConversationSessionSummary["readState"] => ({
  source: "agentkib",
  status: "unread",
  freshness: "current",
  version: "1",
  firstUnread: { type: "result", resultId: "r", turnId: "t" },
  latestResult: { id: "r", turnId: "t", itemId: null, outcome, completedAt: null },
});
const sessions = [
  session("login", "Fix the login timeout", {
    updated_at: minutesAgo(2),
    continuation: { status: "awaiting-approval" },
  }),
  session("retry", "Check the nightly retries", {
    updated_at: minutesAgo(12),
    readState: unread("completed"),
  }),
  session("canvas", "Refactor the canvas drag", {
    updated_at: minutesAgo(4),
    continuation: { status: "running", executionLocation: "terminal" },
  }),
  session("a11y", "Check button accessibility", { updated_at: minutesAgo(60) }),
  session("routes", "Map the routes", { agent: "claude-code", updated_at: minutesAgo(1500) }),
  session("tests", "Add regression tests", { updated_at: minutesAgo(3000) }),
  session("older", "Older work", { updated_at: minutesAgo(5000) }),
];

function client() {
  return {
    live: vi.fn(async () => waiting),
    sessionCapabilities: vi.fn(async (sessionId: string) => ({
      sessionId,
      supportTier: undefined as "shallow" | undefined,
      executionMode: "codex-managed",
      status: "idle" as const,
      features: { send: { available: true }, stop: { available: true } },
    })),
    request: vi.fn(async () => ({ accepted: true })),
    access: vi.fn(async () => fixture.session.access),
    receipt: vi.fn(async (requestId: string) => ({ found: false, requestId })),
  };
}
function setup({
  wide = true,
  device = { send: true, manage: true },
  error,
  list = sessions,
  answerNotesVersion,
  catalogStatus = "ready",
  todoSnapshot,
}: {
  wide?: boolean;
  device?: { send: boolean; manage: boolean };
  error?: string;
  list?: ConversationSessionSummary[];
  answerNotesVersion?: 1;
  catalogStatus?: "ready" | "error";
  todoSnapshot?: ConversationTaskSummary;
} = {}) {
  const fake = client();
  window.matchMedia = vi.fn(() => ({
    matches: wide,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  fixture.session = {
    t: dictionaries["en-US"],
    locale: "en-US",
    sessions: list,
    workspaces: [{ id: "north", name: "northstar-api", path: "/demo/northstar-api" }],
    access: {
      status: "approved",
      csrfToken: "csrf",
      bootId: "boot",
      protocolVersion: 2,
      experimentalEnabled: true,
      ...(answerNotesVersion ? { answerNotesVersion } : {}),
      device: { id: "browser", name: "Browser", approve: true, ...device },
    },
    origin: "http://127.0.0.1:1423",
    client: fake,
    indexEnabled: true,
    catalogStatus,
    error,
    choose: vi.fn(),
    refresh: vi.fn(),
  };
  const showAll = vi.fn();
  const view = (
    <HomeAttentionProvider>
      <HomeViewContext value={{ showAll }}>
        <SessionHome />
      </HomeViewContext>
    </HomeAttentionProvider>
  );
  if (todoSnapshot) {
    const todoClient = new WebClient(undefined, { type: "same-origin" });
    vi.spyOn(todoClient, "taskSummary").mockResolvedValue(todoSnapshot);
    render(
      <UserTodoProvider
        client={todoClient}
        access={{ ...(fixture.session.access as Access), taskSummaryVersion: 1 }}
      >
        {view}
      </UserTodoProvider>,
    );
  } else {
    render(view);
  }
  return { fake, showAll };
}
const row = (name: RegExp) => screen.getByRole("button", { name });

describe("Web home", () => {
  beforeEach(() => {
    sessionStorage.clear();
    fixture.navigate.mockReset();
  });
  afterEach(cleanup);

  it("disables shallow approval actions in the real Home interaction tree", async () => {
    const shallow = session("shallow", "Approve the shallow task", {
      agent: "antigravity",
      continuation: { status: "awaiting-approval" },
    });
    const { fake } = setup({ list: [shallow] });
    fake.live.mockResolvedValue({
      ...waiting,
      sessionId: shallow.id,
      executionMode: "acp-managed",
    });
    fake.sessionCapabilities.mockResolvedValue({
      sessionId: shallow.id,
      supportTier: "shallow",
      executionMode: "acp-managed",
      status: "idle",
      features: { send: { available: true }, stop: { available: false } },
    });
    fireEvent.click(row(/Approve the shallow task/));
    const cardRegion = await screen.findByRole("region", {
      name: interactionCardCopy("en-US").waitingApproval,
    });
    expect(within(cardRegion).getByRole("button", { name: /Allow once/ })).toBeDisabled();
  });

  it("puts a read-only to-do group between waiting sessions and running turns", async () => {
    const todo: UserTodoEntry = {
      id: "todo",
      workspaceId: "north",
      number: 1,
      revision: 1,
      kind: "decision",
      title: "Decide the fixture plan",
      body: "Original request from the test Lead",
      urgency: "blocking",
      options: [
        { id: "a", label: "Keep both groups" },
        { id: "b", label: "Use one group" },
      ],
      source: { state: "active", sessionId: "lead-outside-directory", turnId: "source-turn" },
      state: "open",
      deferred: false,
      createdAt: minutesAgo(2),
      updatedAt: minutesAgo(1),
    };
    const empty = { count: 0, entries: [] };
    setup({
      device: { send: false, manage: false },
      todoSnapshot: {
        version: "1",
        groups: {
          pendingApproval: empty,
          pendingAnswer: empty,
          running: empty,
          needsReview: empty,
          failed: empty,
          completed: empty,
        },
        coverage: { complete: true, sources: [] },
        userTodos: { count: 1, entries: [todo] },
      },
    });
    const needsYou = screen.getByRole("region", { name: home.needsYou });
    const todos = await screen.findByRole("region", { name: /To-dos/ });
    const running = screen.getByRole("region", { name: home.inProgress });
    expect(screen.getAllByRole("region").slice(0, 3)).toEqual([needsYou, todos, running]);
    expect(within(todos).getByText(todo.body)).toBeInTheDocument();
    expect(within(todos).getByRole("button", { name: /Keep both groups/ })).toBeDisabled();
    fireEvent.click(within(todos).getByRole("button", { name: /View thread/ }));
    expect(fixture.navigate).toHaveBeenCalledWith({
      to: "/sessions/$sessionId",
      params: { sessionId: "lead-outside-directory" },
    });
    expect(fixture.session.refresh).toHaveBeenCalledWith(false, true);
  });

  it("shows the three groups on a wide home, with no inline composer or recent sessions", () => {
    setup();
    expect(screen.queryByRole("region", { name: "composer" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: home.needsYou })).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: readStateCopy("en-US").pending }),
    ).toBeInTheDocument();
    expect(screen.getByRole("region", { name: home.inProgress })).toBeInTheDocument();
    expect(row(/Fix the login timeout/)).toHaveTextContent("Codex · northstar-api · 2 minutes ago");
    expect(row(/Fix the login timeout/)).toHaveTextContent("Needs you");
    expect(screen.queryByText(home.recentSessions)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Check button accessibility/ })).toBeNull();
  });

  it("hides the composer from a visit that cannot send", () => {
    setup({ device: { send: false, manage: true } });
    expect(screen.queryByRole("region", { name: "composer" })).not.toBeInTheDocument();
  });

  it("puts the state first on the second line at phone width and lists three recent sessions", () => {
    const { showAll } = setup({ wide: false });
    expect(screen.queryByRole("region", { name: "composer" })).not.toBeInTheDocument();
    expect(row(/Fix the login timeout/)).toHaveTextContent(
      `Fix the login timeout${"Needs you"} · Codex · northstar-api`,
    );
    expect(row(/Check the nightly retries/)).toHaveTextContent(
      `${readStateCopy("en-US").completed} · Codex · 12 minutes ago`,
    );
    const recent = screen.getByRole("region", { name: home.recentSessions });
    expect(within(recent).getAllByRole("listitem")).toHaveLength(3);
    expect(within(recent).queryByText("Older work")).toBeNull();
    fireEvent.click(within(recent).getByRole("button", { name: home.allSessions }));
    expect(showAll).toHaveBeenCalledOnce();
  });

  it("is all caught up when nothing waits, runs or is unread", () => {
    setup({ list: sessions.slice(3) });
    expect(screen.getByRole("heading", { name: home.allClear })).toBeInTheDocument();
    expect(screen.getByText(home.allClearHint)).toBeInTheDocument();
  });

  it("prioritizes controllable sessions over the same view-only history shown in the directory", () => {
    const history = session("native", "Read a Claude transcript", {
      agent: "claude-code",
      updated_at: minutesAgo(1),
      continuation: { status: "idle", reason: "claude-cli-unavailable" },
    });
    const { fake } = setup({
      wide: false,
      list: [history, session("idle", "Continue from Codex", { updated_at: minutesAgo(50) })],
    });
    const recent = screen.getByRole("region", { name: home.recentSessions });
    const rows = within(recent).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Continue from Codex");
    expect(rows[1]).toHaveTextContent("Read a Claude transcript");
    expect(sessionContinuationListState(history, "en-US")?.label).toBe("View only");
    expect(rows[1]).toHaveTextContent("View only");
    fireEvent.click(within(rows[1]).getByRole("button", { name: /Read a Claude transcript/ }));
    expect(fixture.navigate).toHaveBeenCalledWith({
      to: "/sessions/$sessionId",
      params: { sessionId: "native" },
    });
    expect(fake.live).not.toHaveBeenCalled();
    expect(fake.request).not.toHaveBeenCalled();
  });

  it("never says all caught up when the catalog could not be read", () => {
    setup({ list: [], catalogStatus: "error", error: "request_failed" });
    expect(screen.queryByRole("heading", { name: home.allClear })).not.toBeInTheDocument();
    expect(screen.getByText(catalogCopy["en-US"].catalogNotUpdated)).toBeInTheDocument();
  });

  it("answers an approval in its row through the shared checks and drops the row", async () => {
    const { fake } = setup();
    fake.live.mockResolvedValueOnce(waiting).mockResolvedValueOnce(waiting);
    fake.live.mockResolvedValue({ ...waiting, revision: 6, approvals: [] });
    fireEvent.click(row(/Fix the login timeout/));
    const region = await screen.findByRole("region", { name: card.waitingApproval });
    expect(region).toHaveTextContent("pnpm test");
    fireEvent.click(within(region).getByRole("button", { name: /Allow once/ }));
    await waitFor(() =>
      expect(fake.request).toHaveBeenCalledWith("approve", {
        sessionId: "login",
        bootId: "boot",
        expectedRevision: 5,
        requestId: expect.any(String),
        turnId: "turn",
        approvalId: 42,
        decision: "accept",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Fix the login timeout/ })).toBeNull(),
    );
    expect(readPending(pendingScope("http://127.0.0.1:1423", "browser"))).toEqual([]);
    expect(fixture.navigate).not.toHaveBeenCalled();
  });

  it("never sends again when the outcome is unknown and lists the session to verify", async () => {
    const { fake } = setup();
    fake.request.mockRejectedValue(new TypeError("Failed to fetch"));
    fireEvent.click(row(/Fix the login timeout/));
    const region = await screen.findByRole("region", { name: card.waitingApproval });
    fireEvent.click(within(region).getByRole("button", { name: /Allow once/ }));
    const unconfirmed = await screen.findByRole("region", { name: home.verifyResult });
    expect(screen.queryByRole("region", { name: home.needsYou })).toBeNull();
    expect(
      within(unconfirmed).getByRole("button", { name: /Fix the login timeout/ }),
    ).toBeVisible();
    expect(fake.request).toHaveBeenCalledOnce();
    expect(row(/Fix the login timeout/)).not.toHaveAttribute("aria-expanded");
    fireEvent.click(row(/Fix the login timeout/));
    expect(fixture.navigate).toHaveBeenCalledWith({
      to: "/sessions/$sessionId",
      params: { sessionId: "login" },
    });
  });

  it("opens an unavailable approval from its information group without dispatching a decision", () => {
    const { fake } = setup({
      list: [
        session("blocked", "Publish branch", {
          agent: "antigravity",
          continuation: { status: "awaiting-approval", reason: "interaction-not-actionable" },
        }),
      ],
    });
    expect(screen.queryByRole("region", { name: home.needsYou })).toBeNull();
    const entry = within(screen.getByRole("region", { name: "Approval unavailable" })).getByRole(
      "button",
      { name: /Publish branch/ },
    );
    expect(entry).not.toHaveAttribute("aria-expanded");
    fireEvent.click(entry);
    expect(fixture.navigate).toHaveBeenCalledWith({
      to: "/sessions/$sessionId",
      params: { sessionId: "blocked" },
    });
    expect(fake.request).not.toHaveBeenCalled();
  });

  it("settles a kept decision once the host's receipt says it ran", async () => {
    const scope = pendingScope("http://127.0.0.1:1423", "browser");
    const requestId = "00000000-0000-4000-8000-000000000001";
    rememberPending(scope, { requestId, sessionId: "login", kind: "approve" });
    const { fake } = setup();
    expect(
      within(screen.getByRole("region", { name: home.verifyResult })).getByRole("button", {
        name: /Fix the login timeout/,
      }),
    ).toBeVisible();
    fake.receipt.mockResolvedValue({
      found: true,
      requestId,
      sessionId: "login",
      operation: "approve",
      status: "accepted",
      completionObserved: false,
    } as never);
    await act(async () => publishSessionInvalidation(fake, "login", ["receipts"]));
    await waitFor(() => expect(row(/Fix the login timeout/)).toHaveTextContent("Needs you"));
    expect(screen.queryByRole("region", { name: home.verifyResult })).toBeNull();
    expect(readPending(scope)).toEqual([]);
  });

  it("keeps the lists readable while disconnected, without answering or starting sessions", async () => {
    const { fake } = setup({ error: "Connection lost" });
    expect(screen.queryByRole("region", { name: "composer" })).not.toBeInTheDocument();
    fireEvent.click(row(/Fix the login timeout/));
    const region = await screen.findByRole("region", { name: card.waitingApproval });
    expect(screen.getByText(home.disconnected)).toBeInTheDocument();
    expect(within(region).getByRole("button", { name: /Allow once/ })).toBeDisabled();
    expect(fake.request).not.toHaveBeenCalled();
  });

  it.each([undefined, 1] as const)(
    "gates preview question notes in the home row on host answerNotesVersion=%s",
    async (answerNotesVersion) => {
      const previewLive: Live = {
        sessionId: "login",
        status: "waiting-input",
        revision: 5,
        sendEnabled: false,
        approvals: [],
        questions: [
          {
            requestId: "q-home",
            turnId: "turn",
            supported: true,
            questions: [
              {
                id: "grouping",
                question: "How should entries be grouped?",
                options: [
                  { label: "By status", preview: "Open\n  Review draft" },
                  { label: "By date" },
                ],
                multiSelect: false,
                allowCustom: true,
              },
            ],
          },
        ],
        executionMode: "claude-managed",
      };
      const { fake } = setup({ answerNotesVersion });
      fake.live.mockResolvedValueOnce(previewLive).mockResolvedValueOnce(previewLive);
      fake.live.mockResolvedValue({ ...previewLive, revision: 6, questions: [] });
      fireEvent.click(row(/Fix the login timeout/));
      const region = await screen.findByRole("region", { name: card.waitingAnswer });
      fireEvent.click(within(region).getByRole("button", { name: "By status" }));
      expect(region.querySelector("pre")?.textContent).toBe("Open\n  Review draft");
      if (answerNotesVersion === 1) {
        fireEvent.change(
          within(region).getByLabelText("How should entries be grouped? · Add a note (optional)"),
          { target: { value: "Put open entries first." } },
        );
      } else {
        expect(
          within(region).queryByLabelText("How should entries be grouped? · Add a note (optional)"),
        ).not.toBeInTheDocument();
      }
      fireEvent.click(within(region).getByRole("button", { name: "Send" }));
      await waitFor(() =>
        expect(fake.request).toHaveBeenCalledWith("answer", {
          sessionId: "login",
          bootId: "boot",
          expectedRevision: 5,
          requestId: expect.any(String),
          turnId: "turn",
          questionId: "q-home",
          answers: { grouping: ["By status"] },
          ...(answerNotesVersion === 1
            ? { answerNotes: { grouping: "Put open entries first." } }
            : {}),
        }),
      );
    },
  );

  it("shows Handled elsewhere vs Expired on Web HomeInteraction for interaction_expired refusals", async () => {
    const { fake } = setup();
    fake.live.mockResolvedValueOnce(waiting).mockResolvedValueOnce(waiting);
    fake.live.mockResolvedValue({ ...waiting, revision: 6, approvals: [] });
    fake.request.mockRejectedValueOnce(
      new ApiError(409, "interaction_expired", "not-dispatched", "interaction-handled-elsewhere"),
    );
    fireEvent.click(row(/Fix the login timeout/));
    const region = await screen.findByRole("region", { name: card.waitingApproval });
    fireEvent.click(within(region).getByRole("button", { name: /Allow once/ }));
    expect(await screen.findByText("Handled elsewhere")).toBeVisible();
    expect(screen.queryByText("Not delivered")).not.toBeInTheDocument();

    cleanup();
    const expiredRun = setup();
    expiredRun.fake.live.mockResolvedValueOnce(waiting).mockResolvedValueOnce(waiting);
    expiredRun.fake.live.mockResolvedValue({ ...waiting, revision: 6, approvals: [] });
    expiredRun.fake.request.mockRejectedValueOnce(
      new ApiError(409, "interaction_expired", "not-dispatched", "interaction-state-changed"),
    );
    fireEvent.click(row(/Fix the login timeout/));
    const expiredRegion = await screen.findByRole("region", { name: card.waitingApproval });
    fireEvent.click(within(expiredRegion).getByRole("button", { name: /Allow once/ }));
    expect(await screen.findByText("Expired")).toBeVisible();
    expect(screen.queryByText("Not delivered")).not.toBeInTheDocument();
  });

  it("locks submitted Web question A for 5s without retry when refresh still contains A", async () => {
    vi.useFakeTimers();
    try {
      const questionLive: Live = {
        ...waiting,
        status: "waiting-input",
        approvals: [],
        questions: [
          {
            requestId: "q-stale",
            turnId: "turn",
            supported: true,
            questions: [
              {
                id: "grouping",
                question: "How should entries be grouped?",
                options: [{ label: "By status" }, { label: "By date" }],
                multiSelect: false,
                allowCustom: false,
              },
            ],
          },
        ],
      };
      const { fake } = setup({
        list: [
          session("login", "Fix the login timeout", {
            updated_at: minutesAgo(2),
            continuation: { status: "waiting-input" },
          }),
        ],
      });
      // Initial load, replyToInteraction pre-check, and post-refusal refresh all still contain A.
      fake.live.mockResolvedValue(questionLive);
      fake.request.mockRejectedValueOnce(
        new ApiError(409, "interaction_expired", "not-dispatched", "interaction-handled-elsewhere"),
      );

      const sessionRow = row(/Fix the login timeout/);
      fireEvent.click(sessionRow);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const region = screen.getByRole("region", { name: card.waitingAnswer });
      fireEvent.click(within(region).getByRole("button", { name: "By status" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const stalePill = within(region).getByText("Handled elsewhere");
      expect(stalePill).toHaveAttribute("data-interaction-stale");
      expect(within(region).queryByText("Not delivered")).not.toBeInTheDocument();
      expect(region.querySelector("[data-interaction-failure]")).toBeNull();
      const optionButton = within(region).getByRole("button", { name: "By status" });
      expect(optionButton).toBeDisabled();
      fireEvent.click(optionButton);
      expect(fake.request).toHaveBeenCalledOnce();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4900);
      });
      expect(screen.getByText("Handled elsewhere")).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByText("Handled elsewhere")).not.toBeInTheDocument();
      expect(sessionRow).toHaveAttribute("aria-expanded", "false");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps vanished request A locked for 5s on Web Home while request B stays clean and actionable", async () => {
    vi.useFakeTimers();
    try {
      const approvalB: Approval = {
        ...approval,
        requestId: 43,
        command: "pnpm lint",
      };
      const bothWaiting: Live = { ...waiting, approvals: [approval, approvalB] };
      const onlyBWaiting: Live = { ...waiting, revision: 6, approvals: [approvalB] };
      const emptyLive: Live = { ...waiting, revision: 7, approvals: [] };
      const { fake } = setup();
      fake.live
        .mockResolvedValueOnce(bothWaiting) // initial load
        .mockResolvedValueOnce(bothWaiting) // pre-check for A
        .mockResolvedValueOnce(onlyBWaiting) // refresh after A gone -> only B remains
        .mockResolvedValueOnce(onlyBWaiting) // pre-check for B
        .mockResolvedValue(emptyLive); // refresh after B accepted
      fake.request
        .mockRejectedValueOnce(
          new ApiError(409, "interaction_expired", "not-dispatched", "interaction-state-changed"),
        )
        .mockResolvedValueOnce({ accepted: true });

      fireEvent.click(row(/Fix the login timeout/));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const regionA = screen.getByRole("region", { name: card.waitingApproval });
      expect(regionA).toHaveTextContent("pnpm test");
      fireEvent.click(within(regionA).getByRole("button", { name: /Allow once/ }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const lockedA = screen.getByRole("region", { name: card.waitingApproval });
      expect(lockedA).toHaveTextContent("pnpm test");
      const stalePill = within(lockedA).getByText("Expired");
      expect(stalePill).toHaveAttribute("data-interaction-stale");
      expect(within(lockedA).getByRole("button", { name: /Allow once/ })).toBeDisabled();
      expect(within(lockedA).queryByText("Not delivered")).not.toBeInTheDocument();
      expect(lockedA.querySelector("[data-interaction-failure]")).toBeNull();

      fireEvent.click(within(lockedA).getByRole("button", { name: card.next }));
      const regionB = screen.getByRole("region", { name: card.waitingApproval });
      expect(regionB).toHaveTextContent("pnpm lint");
      expect(within(regionB).queryByText("Expired")).not.toBeInTheDocument();
      expect(within(regionB).queryByText("Not delivered")).not.toBeInTheDocument();
      expect(within(regionB).getByRole("button", { name: /Allow once/ })).toBeEnabled();

      fireEvent.click(within(regionB).getByRole("button", { name: card.previous }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4900);
      });
      expect(screen.getByText("Expired")).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByText("Expired")).not.toBeInTheDocument();
      const remainingB = screen.getByRole("region", { name: card.waitingApproval });
      expect(remainingB).toHaveTextContent("pnpm lint");
      fireEvent.click(within(remainingB).getByRole("button", { name: /Allow once/ }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fake.request).toHaveBeenCalledTimes(2);
      expect(fake.request).toHaveBeenLastCalledWith(
        "approve",
        expect.objectContaining({ approvalId: 43, decision: "accept" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps request A blocked on Web Home after collapsing during 5s window and reopening when stale live still returns A", async () => {
    vi.useFakeTimers();
    try {
      const questionLive: Live = {
        ...waiting,
        status: "waiting-input",
        approvals: [],
        questions: [
          {
            requestId: "q-stale-reopen",
            turnId: "turn",
            supported: true,
            questions: [
              {
                id: "grouping",
                question: "How should entries be grouped?",
                options: [{ label: "By status" }, { label: "By date" }],
                multiSelect: false,
                allowCustom: false,
              },
            ],
          },
        ],
      };
      const { fake } = setup({
        list: [
          session("login", "Fix the login timeout", {
            updated_at: minutesAgo(2),
            continuation: { status: "waiting-input" },
          }),
        ],
      });
      fake.live.mockResolvedValue(questionLive);
      fake.request.mockRejectedValueOnce(
        new ApiError(409, "interaction_expired", "not-dispatched", "interaction-handled-elsewhere"),
      );

      const sessionRow = row(/Fix the login timeout/);
      fireEvent.click(sessionRow);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByRole("button", { name: "By status" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("Handled elsewhere")).toBeVisible();
      expect(fake.request).toHaveBeenCalledTimes(1);

      // Manually collapse while badge is still active, then reopen -> stays locked, submit count remains 1.
      fireEvent.click(sessionRow);
      expect(sessionRow).toHaveAttribute("aria-expanded", "false");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      fireEvent.click(sessionRow);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("Handled elsewhere")).toBeVisible();
      const lockedOption = screen.getByRole("button", { name: "By status" });
      expect(lockedOption).toBeDisabled();
      fireEvent.click(lockedOption);
      expect(fake.request).toHaveBeenCalledTimes(1);

      // Wait for original 5s window to expire -> auto-collapses.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4100);
      });
      expect(sessionRow).toHaveAttribute("aria-expanded", "false");

      // Reopen after 5s while live STILL returns stale A -> no actionable controls, submit count remains 1.
      fireEvent.click(sessionRow);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.queryByRole("button", { name: "By status" })).not.toBeInTheDocument();
      expect(screen.queryByText("Not delivered")).not.toBeInTheDocument();
      expect(fake.request).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps request A's 5s terminal window visible on Web Home when request B is submitted early", async () => {
    vi.useFakeTimers();
    try {
      const approvalB: Approval = {
        ...approval,
        requestId: 43,
        command: "pnpm lint",
      };
      const bothWaiting: Live = { ...waiting, approvals: [approval, approvalB] };
      const onlyBWaiting: Live = { ...waiting, revision: 6, approvals: [approvalB] };
      const emptyLive: Live = { ...waiting, revision: 7, approvals: [] };
      const { fake } = setup();
      fake.live
        .mockResolvedValueOnce(bothWaiting)
        .mockResolvedValueOnce(bothWaiting)
        .mockResolvedValueOnce(onlyBWaiting)
        .mockResolvedValueOnce(onlyBWaiting)
        .mockResolvedValue(emptyLive);
      fake.request
        .mockRejectedValueOnce(
          new ApiError(409, "interaction_expired", "not-dispatched", "interaction-state-changed"),
        )
        .mockResolvedValueOnce({ accepted: true });

      const sessionRow = row(/Fix the login timeout/);
      fireEvent.click(sessionRow);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByRole("button", { name: /Allow once/ }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("Expired")).toBeVisible();

      // Within 5s (at t=1s), switch to B and accept B.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      fireEvent.click(screen.getByRole("button", { name: card.next }));
      expect(screen.getByText("pnpm lint")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: /Allow once/ }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // A's terminal window stays open for the remaining 4s.
      expect(row(/Fix the login timeout/)).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText("Expired")).toBeVisible();
      expect(screen.getByText("pnpm test")).toBeVisible();
      expect(screen.getByRole("button", { name: /Allow once/ })).toBeDisabled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3900);
      });
      expect(screen.getByText("Expired")).toBeVisible();

      // Once 5s expires, A's badge disappears and the answered row clears from needsYou.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByText("Expired")).not.toBeInTheDocument();
      expect(screen.queryByText("Fix the login timeout")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    "uses D22 semantic status tokens on waiting, failed, completed and running Web home rows (wide=%s)",
    (wide) => {
      setup({
        wide,
        list: [
          session("wait", "Approve deploy", { continuation: { status: "awaiting-approval" } }),
          session("run", "Build packages", {
            continuation: { status: "running", executionLocation: "agentkib" },
          }),
          session("fail", "Nightly job failed", { readState: unread("failed") }),
          session("done", "Release notes ready", { readState: unread("completed") }),
        ],
      });

      const cases = [
        {
          label: /Approve deploy/,
          soft: "bg-status-waiting-soft",
          text: "text-status-waiting-text",
        },
        {
          label: /Build packages/,
          soft: "bg-status-running-soft",
          text: "text-status-running-text",
        },
        {
          label: /Nightly job failed/,
          soft: "bg-status-failed-soft",
          text: "text-status-failed-text",
        },
        {
          label: /Release notes ready/,
          soft: "bg-status-completed-soft",
          text: "text-status-completed-text",
        },
      ] as const;

      for (const { label, soft, text } of cases) {
        const button = row(label);
        const iconCircle = button.querySelector("span.rounded-full")!;
        expect(iconCircle.className).toContain(soft);
        expect(iconCircle.className).toContain(text);
        if (wide) {
          const pill = button.querySelector("span.rounded-md")!;
          expect(pill.className).toContain(soft);
          expect(pill.className).toContain(text);
        } else {
          expect(button.innerHTML).toContain(text);
        }
        expect(button.innerHTML).not.toMatch(
          /bg-amber-500\/10|bg-emerald-500\/10|bg-destructive\/10/,
        );
        expect(button.innerHTML).not.toMatch(/text-amber-700|text-emerald-700/);
      }
    },
  );
});
