import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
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
    await waitFor(() => expect(row(/Fix the login timeout/)).toHaveTextContent(home.verifyResult));
    expect(fake.request).toHaveBeenCalledOnce();
    expect(row(/Fix the login timeout/)).not.toHaveAttribute("aria-expanded");
    fireEvent.click(row(/Fix the login timeout/));
    expect(fixture.navigate).toHaveBeenCalledWith({
      to: "/sessions/$sessionId",
      params: { sessionId: "login" },
    });
  });

  it("settles a kept decision once the host's receipt says it ran", async () => {
    const scope = pendingScope("http://127.0.0.1:1423", "browser");
    const requestId = "00000000-0000-4000-8000-000000000001";
    rememberPending(scope, { requestId, sessionId: "login", kind: "approve" });
    const { fake } = setup();
    expect(row(/Fix the login timeout/)).toHaveTextContent(home.verifyResult);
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
