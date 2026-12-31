// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { agentName } from "@agentkib/agent-identity";
import { REMOTE_ERROR_CODES as codes, type UserTodoEntry } from "@agentkib/runtime-protocol";
import {
  formatShortRelativeTime,
  ProjectAgentPanel,
  SessionPlatformProvider,
  UserTodoProvider,
  WorkerDisplayNameProvider,
  validateWorkerRoleDraft,
  workerRolePresets,
  type ProjectAgentPanelClient,
  type SessionPlatform,
  type WorkerDisplaySession,
} from "@agentkib/session-ui";
import {
  ApiError,
  WebClient,
  type Access,
  type ProjectAgentReviewSummary,
} from "@agentkib/web-client";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { cn } from "cn";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "@agentkib/ui/button";
import { Disclosure, DisclosureSummary } from "@agentkib/ui/disclosure";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@agentkib/ui/dropdown-menu";
import { Input } from "@agentkib/ui/input";
import { NativeCheckbox } from "@agentkib/ui/native-checkbox";
import { desktopProjectAgentClient } from "./project-agent-adapter";

const request = vi.fn();
const choose = vi.fn();
vi.mock("@/core/desktop", () => ({ desktopApi: () => ({ claude: { request } }) }));

const projectAgent = vi.fn();
const manageProjectAgent = vi.fn();
const client = { projectAgent, manageProjectAgent };
const components = {
  Button,
  Disclosure,
  DisclosureSummary,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  NativeCheckbox,
  mergeClassNames: cn,
  agentMark: (agent: string) => <span data-mock-agent-mark={agent}>{agent}</span>,
};
const historySearch = { agentName };
type DeviceGrants = Partial<NonNullable<Access["device"]>>;

function openWorkerMenu(workerName: string) {
  fireEvent.click(screen.getByRole("button", { name: `More actions for ${workerName}` }));
}

function openLeadMenu() {
  fireEvent.click(screen.getByRole("button", { name: "Project Agent actions" }));
}

function DesktopPanel({
  locale = "en-US",
  sessions,
  providerDisabled,
  compactDrawerMode,
  recoveryAccess,
  platformComponents,
}: {
  locale?: string;
  sessions?: { id: string; agent: string }[];
  providerDisabled?: boolean;
  compactDrawerMode?: boolean;
  recoveryAccess?: Access;
  platformComponents?: Partial<typeof components>;
}) {
  return (
    <SessionPlatformProvider
      platform={
        {
          kind: "desktop",
          components: platformComponents ? { ...components, ...platformComponents } : components,
          historySearch,
        } as unknown as SessionPlatform
      }
    >
      <ProjectAgentPanel
        locale={locale}
        selected="lead-1"
        choose={choose}
        formatCatalogTime={() => "2026/12/07 13:51:04"}
        client={desktopProjectAgentClient}
        allowWorkerRecheck
        workerRecheckAccess={recoveryAccess}
        device={recoveryAccess?.device}
        providerDisabled={providerDisabled}
        compactDrawerMode={compactDrawerMode}
        sessions={sessions}
      />
    </SessionPlatformProvider>
  );
}

function WebPanel({
  device,
  panelClient = client,
  todoSource,
  releaseOnly,
  sessions,
  onOpenTodos,
}: {
  device: DeviceGrants;
  panelClient?: ProjectAgentPanelClient;
  todoSource?: { id: string; title?: string };
  releaseOnly?: boolean;
  sessions?: { id: string; agent: string }[];
  onOpenTodos?: () => void;
}) {
  return (
    <SessionPlatformProvider
      platform={{ kind: "web", components, historySearch } as unknown as SessionPlatform}
    >
      <ProjectAgentPanel
        locale="en-US"
        selected="lead-1"
        choose={choose}
        formatCatalogTime={() => "2026/12/07 13:51:04"}
        client={panelClient}
        device={{ id: "test", name: "Test", send: false, approve: false, ...device }}
        resumeGuardVersion={1}
        todoSource={todoSource}
        releaseOnly={releaseOnly}
        sessions={sessions}
        onOpenTodos={onOpenTodos}
      />
    </SessionPlatformProvider>
  );
}

const agent = (overrides: Record<string, unknown> = {}) => ({
  lead: {
    sessionId: "lead-1",
    paused: false,
    reason: null,
    scope: {
      workspaceIds: ["w1"],
      policies: ["workspace-write-on-request"],
      maxLanes: 4,
      maxAutoTurns: 25,
    },
    pendingReports: 0,
    workers: [],
    ...overrides,
  },
});

const pauseGuards = {
  first: { version: 1, pauseId: "5cf092fe-7baf-4e6e-9fac-2c03e2c7af01", context: "1".repeat(64) },
  second: { version: 1, pauseId: "5cf092fe-7baf-4e6e-9fac-2c03e2c7af02", context: "2".repeat(64) },
  denied: { version: 1, pauseId: "5cf092fe-7baf-4e6e-9fac-2c03e2c7af03", context: "3".repeat(64) },
};
const guardedPause = (proof: keyof typeof pauseGuards = "first", reason = "user-paused") => ({
  resumeGuardVersion: 1,
  ...agent({ paused: true, reason, resumeGuard: pauseGuards[proof] }),
});
const applied = { resumeOutcome: "applied" };

const lead = {
  sessionId: "lead-1",
  paused: false,
  reason: null,
  scope: { workspaceIds: ["w1"], policies: [], maxLanes: 4, maxAutoTurns: 25 },
  pendingReports: 0,
  workers: [],
};
const full = {
  accessMode: "full",
  send: true,
  approve: true,
  manage: true,
  advancedControl: true,
} as const;

beforeEach(() => {
  for (const guard of Object.values(pauseGuards)) guard.pauseId = crypto.randomUUID();
  request.mockReset();
  choose.mockReset();
  projectAgent.mockReset();
  manageProjectAgent.mockReset();
  projectAgent.mockResolvedValue({ lead: null });
});
afterEach(cleanup);

const review = (overrides: Partial<ProjectAgentReviewSummary> = {}): ProjectAgentReviewSummary => ({
  exchange: "exchange",
  subject: "Review the export",
  author: "Alex",
  reviewer: "Sam",
  round: 0,
  maxRounds: 3,
  waitingFor: "Alex",
  status: "fixing",
  createdAt: "2026-12-02T08:00:00Z",
  ...overrides,
});

it("lists only the current active Lead's to-dos for a read-only pairing", async () => {
  projectAgent.mockResolvedValue(agent());
  const source = { id: "lead-1", title: "Current Lead" };
  const approved: Access = {
    status: "approved",
    experimentalEnabled: true,
    csrfToken: "csrf",
    bootId: "boot",
    taskSummaryVersion: 1,
    device: { id: "test", name: "Test", send: false, approve: false },
  };
  const todo: UserTodoEntry = {
    id: "active",
    workspaceId: "w1",
    number: 1,
    revision: 1,
    kind: "action",
    title: "Current Lead action",
    body: "Copy this test text",
    urgency: "blocking",
    source: { state: "active", sessionId: source.id },
    state: "open",
    deferred: false,
    createdAt: "2026-12-05T12:00:00Z",
    updatedAt: "2026-12-05T12:01:00Z",
  };
  const todoClient = new WebClient(undefined, { type: "same-origin" });
  const empty = { count: 0, entries: [] };
  vi.spyOn(todoClient, "taskSummary").mockResolvedValue({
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
    userTodos: {
      count: 3,
      entries: [
        todo,
        {
          ...todo,
          id: "released",
          number: 2,
          title: "Previous Lead action",
          source: { state: "released", sessionId: source.id },
        },
        {
          ...todo,
          id: "other",
          number: 3,
          title: "Another Lead action",
          source: { state: "active", sessionId: "other-lead" },
        },
      ],
    },
  });
  render(
    <UserTodoProvider client={todoClient} access={approved}>
      <WebPanel device={approved.device ?? {}} todoSource={source} />
    </UserTodoProvider>,
  );
  // P28 deduplicates the expanded card wall into a compact 1-line jump row counting only active Lead to-dos.
  const jump = await screen.findByRole("button", { name: /To-dos.*1/ });
  expect(jump).toBeVisible();
  expect(screen.queryByRole("article", { name: todo.title })).not.toBeInTheDocument();
  fireEvent.click(jump);
  const section = await screen.findByRole("region", { name: "To-dos" });
  expect(within(section).getByRole("article", { name: todo.title })).toBeInTheDocument();
  expect(
    within(section).queryByRole("article", { name: "Previous Lead action" }),
  ).not.toBeInTheDocument();
  expect(
    within(section).queryByRole("article", { name: "Another Lead action" }),
  ).not.toBeInTheDocument();
  expect(within(section).getByRole("button", { name: "Done" })).toBeDisabled();
  expect(within(section).getByRole("button", { name: "Copy" })).toBeEnabled();
});

it.each([
  { platform: "desktop", read: request, panel: <DesktopPanel /> },
  { platform: "Web", read: projectAgent, panel: <WebPanel device={full} /> },
])(
  "keeps review order, participant identities, and Worker labels on $platform",
  async ({ read, panel }) => {
    read.mockResolvedValue(
      agent({
        workers: [
          { name: "Alex", sessionId: "alex-1", status: "idle" },
          { name: "Alex", sessionId: "alex-2", status: "idle" },
          { name: "Sam", sessionId: "sam", status: "idle" },
        ],
        reviews: [
          review({
            exchange: "paused",
            subject: "Paused review",
            status: "paused",
            createdAt: "2026-12-02T08:03:00Z",
          }),
          review({
            exchange: "limited",
            subject: "Waiting review",
            status: "waiting-limit",
            waitingFor: "Sam",
            createdAt: "2026-12-02T08:02:00Z",
          }),
          review({ authorSessionId: "alex-2" }),
          review({
            exchange: "reviewing",
            subject: "Second review",
            status: "reviewing",
            round: 2,
            waitingFor: "Sam",
            createdAt: "2026-12-02T08:01:00Z",
          }),
        ],
      }),
    );
    render(panel);

    const group = await screen.findByRole("region", { name: "Review loops" });
    const items = within(group).getAllByRole("listitem");
    expect(items.map((item) => item.querySelector("[title]")?.getAttribute("title"))).toEqual([
      "Review the export",
      "Second review",
      "Waiting review",
      "Paused review",
    ]);
    expect(within(items[0]).getByText("Fixing")).toBeVisible();
    expect(within(items[0]).queryByText("0/3")).not.toBeInTheDocument();
    expect(within(items[1]).getByText("2/3")).toBeVisible();
    expect(within(items[1]).getByText("Reviewing")).toBeVisible();
    expect(within(items[2]).getByText("Waiting on limit")).toBeVisible();
    expect(within(items[3]).getByText("Paused")).toBeVisible();
    expect(within(items[3]).queryByRole("button", { name: "Alex" })).not.toBeInTheDocument();
    expect(within(items[3]).getByText("Alex")).toBeVisible();
    fireEvent.click(within(items[0]).getByRole("button", { name: "Alex" }));
    fireEvent.click(within(items[1]).getByRole("button", { name: "Sam" }));
    expect(choose.mock.calls).toEqual([["alex-2"], ["sam"]]);
    expect(screen.getAllByText("Fixing")).toHaveLength(2);
    expect(screen.getAllByText("Reviewing")).toHaveLength(2);
    expect(screen.queryByText("In review")).not.toBeInTheDocument();
    expect(within(group).queryByRole("button", { name: /stop review/i })).not.toBeInTheDocument();
  },
);

it("omits optional sections for an older host, and hides the read-only notice at expiry", async () => {
  request.mockResolvedValue(agent());
  const view = render(<DesktopPanel />);
  await screen.findByRole("button", { name: "Pause delegation" });
  expect(screen.queryByText("Review loops")).not.toBeInTheDocument();
  expect(screen.queryByText("Current notice")).not.toBeInTheDocument();
  view.unmount();

  vi.useFakeTimers();
  try {
    const now = new Date("2026-12-02T08:00:00Z");
    vi.setSystemTime(now);
    request.mockResolvedValue(
      agent({
        reviews: [],
        notice: { text: "Keep the release checks targeted.", expiresAt: now.getTime() + 90_000 },
      }),
    );
    render(<DesktopPanel />);
    await act(async () => {});
    expect(screen.getByText("Current notice")).toBeVisible();
    expect(screen.getByText("1m left")).toBeVisible();
    expect(screen.getByText("Keep the release checks targeted.")).toBeVisible();
    expect(screen.queryByText("Review loops")).not.toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByText("Ending soon")).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.queryByText("Current notice")).not.toBeInTheDocument();
    expect(manageProjectAgent).not.toHaveBeenCalled();
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});

it.each([-300_000, 300_000])(
  "uses the host clock when the paired browser is skewed by %d ms",
  async (offset) => {
    vi.useFakeTimers();
    try {
      const hostStart = Date.parse("2026-12-02T08:00:00Z");
      vi.setSystemTime(hostStart + offset);
      const panelClient = new WebClient(async () =>
        Response.json(
          {
            ...agent({
              notice: { text: "Host announcement.", expiresAt: hostStart + 90_000 },
            }),
            hostNow: hostStart + performance.now(),
          },
          offset < 0
            ? undefined
            : { headers: { Date: new Date(hostStart + offset).toUTCString() } },
        ),
      );
      render(<WebPanel device={full} panelClient={panelClient} />);
      await act(async () => {});
      expect(screen.getByText("1m left")).toBeVisible();
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(screen.getByText("Ending soon")).toBeVisible();
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(screen.queryByText("Current notice")).not.toBeInTheDocument();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  },
);

it("keeps the host notice visible without a countdown when the overview has no host time", async () => {
  const panelClient = new WebClient(async () =>
    Response.json(agent({ notice: { text: "Host announcement.", expiresAt: 1 } })),
  );
  render(<WebPanel device={full} panelClient={panelClient} />);
  expect(await screen.findByText("Host announcement.")).toBeVisible();
  expect(screen.getByText("Current notice").parentElement).toHaveTextContent(/^Current notice$/);
});

it.each([
  [false, "usage-limit", /usage limit/i],
  [true, "usage-limit", /usage limit/i],
  [false, "authorization-changed", /device’s access changed/i],
  [true, "authorization-changed", /device’s access changed/i],
] as const)(
  "shows %s compact panel restrictions for %s without ordinary resume",
  async (compactDrawerMode, reason, label) => {
    request.mockResolvedValue(agent({ paused: true, reason }));
    render(<DesktopPanel compactDrawerMode={compactDrawerMode} />);
    expect(await screen.findByText(label)).toBeVisible();
    const resume = screen.queryByRole("button", { name: "Resume delegation" });
    if (resume) fireEvent.click(resume);
    expect(resume).toBeNull();
    expect(request.mock.calls.map(([body]) => body.operation)).not.toContain("lead-resume");
  },
);

it.each([false, true])(
  "requires a new click when the displayed pause is replaced in the %s compact panel",
  async (compactDrawerMode) => {
    const newProof = compactDrawerMode
      ? { ...pauseGuards.second, pauseId: pauseGuards.first.pauseId }
      : pauseGuards.second;
    const next = {
      resumeGuardVersion: 1,
      ...agent({ paused: true, reason: "user-paused", resumeGuard: newProof }),
    };
    request
      .mockResolvedValueOnce(guardedPause("first"))
      .mockResolvedValueOnce(next)
      .mockResolvedValueOnce(next)
      .mockResolvedValueOnce(next)
      .mockResolvedValueOnce(applied)
      .mockResolvedValueOnce(agent());
    render(<DesktopPanel compactDrawerMode={compactDrawerMode} />);
    await userEvent.click(await screen.findByRole("button", { name: "Resume delegation" }));
    expect(request.mock.calls.map(([body]) => body.operation)).toEqual([
      "lead-status",
      "lead-status",
      "lead-status",
    ]);
    expect(await screen.findByRole("alert")).toHaveTextContent("Delegation state changed");
    await userEvent.click(screen.getByRole("button", { name: "Resume delegation" }));
    expect(request).toHaveBeenCalledWith({
      operation: "lead-resume-if-paused",
      sessionId: "lead-1",
      expectedPauseId: newProof.pauseId,
      expectedContext: newProof.context,
    });
  },
);

it.each([false, true])(
  "requires explicit reauthorization instead of ordinary resume in the %s compact panel",
  async (compactDrawerMode) => {
    request
      .mockResolvedValueOnce(guardedPause("denied", "authorization-changed"))
      .mockResolvedValueOnce(guardedPause("denied", "authorization-changed"))
      .mockResolvedValueOnce(applied)
      .mockResolvedValueOnce(agent());
    render(<DesktopPanel compactDrawerMode={compactDrawerMode} />);
    const authorize = await screen.findByRole("button", { name: "Reauthorize delegation" });
    expect(screen.queryByRole("button", { name: "Resume delegation" })).toBeNull();
    await userEvent.click(authorize);
    expect(request).toHaveBeenCalledWith({
      operation: "lead-reauthorize-if-paused",
      sessionId: "lead-1",
      expectedPauseId: pauseGuards.denied.pauseId,
      expectedContext: pauseGuards.denied.context,
    });
  },
);

it("explains an older host's manual pause without submitting an unguarded resume", async () => {
  request.mockResolvedValue(agent({ paused: true, reason: "user-paused" }));
  render(<DesktopPanel />);
  expect(
    await screen.findByText("Update AgentKib on the host to resume delegation here."),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Resume delegation" })).toBeNull();
  expect(request.mock.calls.map(([body]) => body.operation)).toEqual(["lead-status"]);
});

it.each(["read failed", "wrong session", "malformed overview"] as const)(
  "withdraws the rendered resume when the next Project Agent status is %s",
  async (mode) => {
    const current = guardedPause();
    request.mockResolvedValueOnce(current);
    if (mode === "read failed") request.mockRejectedValueOnce(new Error("Status unavailable"));
    if (mode === "wrong session")
      request.mockResolvedValueOnce({ ...current, lead: { ...current.lead, sessionId: "other" } });
    if (mode === "malformed overview")
      request.mockResolvedValueOnce({ ...current, lead: { ...current.lead, workers: null } });
    vi.useFakeTimers();
    try {
      render(<DesktopPanel />);
      await act(async () => {});
      expect(screen.getByRole("button", { name: "Resume delegation" })).toBeEnabled();
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(screen.queryByRole("button", { name: "Resume delegation" })).toBeNull();
      expect(request.mock.calls.map(([body]) => body.operation)).toEqual([
        "lead-status",
        "lead-status",
      ]);
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([
  ["a lost IPC response", () => Promise.reject(new TypeError("IPC response lost"))],
  ["an unclassified gateway failure", () => Promise.reject(new ApiError(502, "request_failed"))],
  ["contradictory evidence", () => Promise.resolve({ ...applied, controlOutcome: "unknown" })],
] as const)("only reads the same pause back after %s", async (_label, dispatch) => {
  request
    .mockResolvedValueOnce(guardedPause())
    .mockResolvedValueOnce(guardedPause())
    .mockImplementationOnce(dispatch)
    .mockResolvedValueOnce(guardedPause());
  render(<DesktopPanel />);
  await userEvent.click(await screen.findByRole("button", { name: "Resume delegation" }));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Outcome unconfirmed");
  expect(screen.queryByRole("button", { name: "Resume delegation" })).toBeNull();
  expect(request.mock.calls.map(([body]) => body.operation)).toEqual([
    "lead-status",
    "lead-status",
    "lead-resume-if-paused",
    "lead-status",
  ]);
});

it.each([false, true])(
  "retires ordinary resume when authorization changes under a %s compact panel",
  async (compactDrawerMode) => {
    request
      .mockResolvedValueOnce(guardedPause())
      .mockResolvedValueOnce(agent({ paused: true, reason: "authorization-changed" }));
    render(<DesktopPanel compactDrawerMode={compactDrawerMode} />);
    const resume = await screen.findByRole("button", { name: "Resume delegation" });
    await userEvent.click(resume);
    expect(request.mock.calls.map(([body]) => body.operation)).toEqual([
      "lead-status",
      "lead-status",
      "lead-status",
    ]);
    expect(await screen.findByText(/access changed/i)).toBeVisible();
    expect(screen.getByText(/Delegation state changed/i)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Resume delegation" })).not.toBeInTheDocument();
  },
);

it("keeps a stale resume notice visible when the former Lead is no longer assigned", async () => {
  request.mockResolvedValueOnce(guardedPause()).mockResolvedValueOnce({ lead: null });
  render(<DesktopPanel compactDrawerMode />);
  await userEvent.click(await screen.findByRole("button", { name: "Resume delegation" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Delegation state changed");
  expect(request.mock.calls.map(([body]) => body.operation)).toEqual([
    "lead-status",
    "lead-status",
  ]);
});

it("binds desktop designation to the scope that was previewed and does not offer it on Web", async () => {
  const status = {
    lead: null,
    eligibility: {
      executionSide: "external",
      toolsReady: false,
      availability: { available: false, reason: codes.nativePolicySandboxTmpdirMismatch },
    },
  };
  request.mockResolvedValue(status);
  projectAgent.mockResolvedValue(status);
  const confirmWorkspaceResume = vi.fn().mockResolvedValue({ "lead-1": "synthetic-ticket" });
  render(
    <SessionPlatformProvider
      platform={
        {
          kind: "desktop",
          components,
          desktop: { confirmWorkspaceResume },
        } as unknown as SessionPlatform
      }
    >
      <ProjectAgentPanel
        locale="en-US"
        selected="lead-1"
        choose={choose}
        formatCatalogTime={String}
        client={desktopProjectAgentClient}
        device={{ id: "test", name: "Test", ...full }}
      />
    </SessionPlatformProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Make Project Agent…" }));
  fireEvent.click(screen.getByRole("button", { name: "Make Project Agent" }));
  await act(async () => {});
  expect(confirmWorkspaceResume).toHaveBeenCalledOnce();
  const [intent] = confirmWorkspaceResume.mock.calls[0];
  expect(intent).toMatchObject({
    operation: "lead-designate",
    sessionId: "lead-1",
    scope: expect.any(Object),
  });
  expect(request).toHaveBeenCalledWith({
    ...intent,
    workspaceResumeTickets: { "lead-1": "synthetic-ticket" },
  });
  cleanup();
  render(<WebPanel device={full} />);
  expect(await screen.findByRole("button", { name: "Make Project Agent…" })).toBeDisabled();
  expect(manageProjectAgent).not.toHaveBeenCalled();
});

it.each([
  { platform: "desktop", read: request, panel: <DesktopPanel /> },
  { platform: "Web", read: projectAgent, panel: <WebPanel device={full} /> },
])(
  "moves model, effort, and speed off the primary row into expandable Worker details on $platform",
  async ({ read, panel }) => {
    read.mockResolvedValueOnce(
      agent({
        workers: [
          {
            name: "api",
            sessionId: "worker-1",
            status: "running",
            title: null,
            lastReportAt: null,
            settings: {
              model: { id: "gpt-fixture", label: "GPT Fixture" },
              reasoningEffort: "xhigh",
              speed: { id: "ultrafast" },
              editable: false,
              reason: "worker-running",
            },
          },
          {
            name: "docs",
            sessionId: "worker-2",
            status: "idle",
            title: null,
            lastReportAt: null,
            settings: {
              model: { id: "other-fixture", label: "Other Fixture" },
              reasoningEffort: "low",
              speed: null,
              editable: true,
            },
          },
        ],
      }),
    );
    render(panel);
    const label = "GPT Fixture · Extra high · Ultrafast";
    expect(await screen.findByText("api")).toBeInTheDocument();
    // Primary compact row hides low-frequency model configuration until expanded or hovered.
    expect(screen.queryByText(label)).not.toBeInTheDocument();
    expect(screen.queryByText("Other Fixture · Low")).not.toBeInTheDocument();

    openWorkerMenu("api");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Details" }));
    expect(screen.getByText(label)).toBeVisible();
    expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
    expect(screen.queryByText("worker-running")).not.toBeInTheDocument();
    expect(choose).not.toHaveBeenCalled();

    openWorkerMenu("docs");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Details" }));
    expect(screen.getByText("Other Fixture · Low")).toBeVisible();
    expect(choose).not.toHaveBeenCalled();
  },
);

const claudeWorkerRefusals = [
  {
    reasons: [
      codes.claudeOwnerBusy,
      codes.claudeBackgroundSessionRunning,
      codes.ownerOpenedElsewhere,
    ],
    "zh-CN": "使用中",
    "zh-Hant": "使用中",
    "en-US": "In use",
    "ja-JP": "使用中",
  },
  {
    reasons: [codes.claudeOwnerCheckUnavailable],
    "zh-CN": "状态未确认",
    "zh-Hant": "狀態未確認",
    "en-US": "Status unconfirmed",
    "ja-JP": "状態未確認",
  },
  {
    reasons: [codes.controlOutcomeUnconfirmed, codes.claudeTerminalReportUnconfirmed],
    "zh-CN": "结果未确认",
    "zh-Hant": "結果未確認",
    "en-US": "Outcome unconfirmed",
    "ja-JP": "結果未確認",
  },
  {
    reasons: [
      codes.workerTerminalDisconnected,
      codes.claudeTerminalHandoverUnavailable,
      codes.claudeTerminalHandoverPermissionUnconfirmed,
      codes.claudeHandoverInitializeUnconfirmed,
      codes.claudeHandoverSettingsUnconfirmed,
      codes.claudeTerminalHandoverModelUnconfirmed,
      codes.claudeTerminalHandoverWorkspaceUnavailable,
      codes.claudeTerminalReportOwnerUnavailable,
      codes.sessionAlreadyManaged,
      codes.sessionManagedByAnotherRuntime,
      codes.unverifiedSessionIdentity,
      codes.claudeSessionFingerprintChanged,
      codes.sessionUnavailable,
    ],
    "zh-CN": "未连接",
    "zh-Hant": "未連線",
    "en-US": "Disconnected",
    "ja-JP": "未接続",
  },
  {
    reasons: [codes.nativeSessionWorkspaceMismatch],
    "zh-CN": "工作区不匹配",
    "zh-Hant": "工作區不符",
    "en-US": "Workspace mismatch",
    "ja-JP": "ワークスペース不一致",
  },
  {
    reasons: [codes.claudeTerminalHandoverNotResumed],
    "zh-CN": "交还后未重开终端",
    "zh-Hant": "交還後未重開終端",
    "en-US": "Terminal not reopened",
    "ja-JP": "引き渡し後に未再開",
  },
  {
    reasons: [codes.claudeTerminalHandoverResumeUnconfirmed],
    "zh-CN": "终端续跑未核实",
    "zh-Hant": "終端續跑未核實",
    "en-US": "Terminal resume unverified",
    "ja-JP": "ターミナルの再開を未確認",
  },
  {
    reasons: [codes.claudeCliUnavailable],
    "zh-CN": "未安装",
    "zh-Hant": "未安裝",
    "en-US": "Not installed",
    "ja-JP": "未インストール",
  },
  {
    reasons: [codes.claudeCliTooOld],
    "zh-CN": "版本过低",
    "zh-Hant": "版本過低",
    "en-US": "Version too old",
    "ja-JP": "バージョンが古い",
  },
  {
    reasons: [codes.platformUnsupported],
    "zh-CN": "平台不支持",
    "zh-Hant": "平台不支援",
    "en-US": "Unsupported platform",
    "ja-JP": "プラットフォーム非対応",
  },
  {
    reasons: [codes.staleClaudeRevision],
    "zh-CN": "状态已变化",
    "zh-Hant": "狀態已變更",
    "en-US": "State changed",
    "ja-JP": "状態変更済み",
  },
  {
    reasons: [codes.sessionBusy],
    "zh-CN": "会话忙碌",
    "zh-Hant": "對話忙碌",
    "en-US": "Session busy",
    "ja-JP": "処理中",
  },
];

it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
  "localizes Claude Worker refusal reasons in the panel for %s",
  async (locale) => {
    const refusals = claudeWorkerRefusals.flatMap(({ reasons, ...labels }) =>
      reasons.map((reason) => ({ reason, label: labels[locale] })),
    );
    request.mockResolvedValueOnce(
      agent({
        workers: refusals.map(({ reason }, index) => ({
          name: `fixture-${index}`,
          sessionId: `worker-${index}`,
          status: "unavailable",
          title: null,
          lastReportAt: null,
          eligibility: {
            executionSide: "terminal",
            availability: { available: false, reason },
          },
        })),
      }),
    );
    const { container } = render(<DesktopPanel locale={locale} />);
    await screen.findByText("fixture-0");
    expect(
      [...container.querySelectorAll("[data-worker-availability-reason]")].map(
        (chip) => chip.textContent,
      ),
    ).toEqual(refusals.map(({ label }) => label));
  },
);

it.each([
  { platform: "desktop", read: request, panel: <DesktopPanel /> },
  { platform: "paired Web", read: projectAgent, panel: <WebPanel device={full} /> },
])(
  "keeps every live Worker refusal visible and non-actionable in $platform",
  async ({ read, panel }) => {
    const cases = [
      ["unsupported", "worker-agent-unsupported", "Role unavailable"],
      ["elsewhere", "session-open-elsewhere", "In use"],
      ["workspace", "session-workspace-mismatch", "Workspace mismatch"],
      ["missing", "session-unavailable", "Disconnected"],
      ["unknown", "control-outcome-unconfirmed", "Outcome unconfirmed"],
    ] as const;
    read.mockResolvedValueOnce(
      agent({
        workers: cases.map(([id, reason]) => ({
          sessionId: `worker-${id}`,
          name: `Worker ${id}`,
          status: "unavailable",
          stopEnabled: false,
          eligibility: {
            executionSide: "agentkib",
            actions: { send: false, stop: false },
            availability: { available: false, reason },
          },
        })),
      }),
    );
    const { container } = render(panel);
    await screen.findByText("Worker unsupported");
    for (const [id, , label] of cases) {
      const row = container.querySelector<HTMLElement>(`[data-worker-row="worker-${id}"]`);
      expect(row).not.toBeNull();
      expect(within(row!).getByText(label)).toBeVisible();
      expect(within(row!).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    }
  },
);

it("shows the Worker recheck time in desktop and paired Web, filtering expired and missing hints", async () => {
  const now = Date.now();
  const status = {
    ...agent({
      workers: [
        {
          sessionId: "waiting",
          name: "Waiting Worker",
          status: "unavailable",
          admissionRetryAt: now + 300_000,
        },
        {
          sessionId: "expired",
          name: "Expired Worker",
          status: "unavailable",
          admissionRetryAt: now - 300_000,
        },
        { sessionId: "old-host", name: "Old Host Worker", status: "unavailable" },
      ],
    }),
    hostNow: now,
  };
  request.mockResolvedValueOnce(status);
  const desktop = render(<DesktopPanel />);
  expect(await screen.findByText("Check again in 5 minutes")).toBeVisible();
  expect(desktop.container.querySelectorAll("[data-worker-admission-retry]")).toHaveLength(1);
  desktop.unmount();
  projectAgent.mockResolvedValueOnce(status);
  const web = render(<WebPanel device={{ accessMode: "full", manage: true }} />);
  expect(await screen.findByText("Check again in 5 minutes")).toBeVisible();
  expect(web.container.querySelectorAll("[data-worker-admission-retry]")).toHaveLength(1);
});

it.each([
  { platform: "desktop", read: request, panel: <DesktopPanel /> },
  { platform: "paired Web", read: projectAgent, panel: <WebPanel device={full} /> },
])(
  "renders matched current-turn and unavailable evidence independently in $platform",
  async ({ read, panel }) => {
    read.mockResolvedValueOnce({
      ...agent({
        paused: true,
        workers: [
          {
            sessionId: "own-turn",
            name: "Own turn",
            status: "awaiting-approval",
            stopEnabled: true,
            admissionRetryAt: 61_000,
            eligibility: { actions: { stop: true }, availability: { available: true } },
          },
          {
            sessionId: "blocked",
            name: "Blocked",
            status: "unavailable",
            stopEnabled: false,
            admissionRetryAt: 61_000,
            eligibility: {
              actions: { stop: false },
              availability: { available: false, reason: "session-open-elsewhere" },
            },
          },
          {
            sessionId: "unconfirmed",
            name: "Unconfirmed",
            status: "running",
            stopEnabled: true,
            eligibility: { actions: { stop: null }, availability: { available: true } },
          },
        ],
      }),
      hostNow: 1_000,
    });
    const { container } = render(panel);
    await screen.findByText("Own turn");
    const worker = (id: string) =>
      container.querySelector<HTMLElement>(`[data-worker-row="${id}"]`)!;
    expect(within(worker("own-turn")).getByRole("button", { name: "Stop" })).toBeEnabled();
    expect(worker("own-turn").querySelector("[data-worker-admission-retry]")).toBeNull();
    expect(worker("own-turn").querySelector("[data-worker-availability-reason]")).toBeNull();
    expect(within(worker("blocked")).queryByRole("button", { name: "Stop" })).toBeNull();
    expect(worker("blocked").querySelector("[data-worker-availability-reason]")).toBeVisible();
    expect(worker("blocked").querySelector("[data-worker-admission-retry]")).toBeVisible();
    expect(within(worker("unconfirmed")).getByRole("button", { name: "Stop" })).toBeDisabled();
  },
);

it.each([-300_000, 300_000])(
  "counts down Worker rechecks on the host clock with browser skew %d ms",
  async (offset) => {
    vi.useFakeTimers();
    try {
      const hostStart = Date.parse("2026-12-23T08:00:00Z");
      vi.setSystemTime(hostStart + offset);
      const panelClient = new WebClient(async () =>
        Response.json({
          ...agent({
            workers: [
              {
                sessionId: "waiting",
                name: "Waiting Worker",
                status: "unavailable",
                admissionRetryAt: hostStart + 2_000,
              },
            ],
          }),
          hostNow: hostStart + performance.now(),
        }),
      );
      render(<WebPanel device={full} panelClient={panelClient} />);
      await act(async () => {});
      expect(screen.getByText("Check again in 2 seconds")).toBeVisible();
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(screen.getByText("Check again in 1 second")).toBeVisible();
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(screen.queryByText(/Check again/)).not.toBeInTheDocument();
      expect(screen.getByText("Waiting Worker")).toBeVisible();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  },
);

it.each([-3_600_000, 3_600_000])(
  "commits paired command retry deadlines and host time together after a host clock jump of %d ms",
  async (jump) => {
    vi.useFakeTimers();
    try {
      const hostStart = Date.parse("2026-12-23T08:00:00Z");
      const status = (hostNow: number, paused: boolean) => ({
        ...agent({
          paused,
          reason: paused ? "user-paused" : null,
          ...(paused ? { resumeGuard: pauseGuards.first } : {}),
          workers: [
            {
              sessionId: "waiting",
              name: "Waiting Worker",
              status: "unavailable",
              admissionRetryAt: hostNow + 300_000,
            },
          ],
        }),
        resumeGuardVersion: 1,
        hostNow,
      });
      let paused = false;
      const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/access"))
          return Response.json({ status: "approved", csrfToken: "fixture", protocolVersion: 2 });
        if (init?.method === "POST") paused = true;
        return Response.json(status(paused ? hostStart + jump : hostStart, paused));
      });
      const panelClient = new WebClient(transport);
      await panelClient.access();
      render(<WebPanel device={full} panelClient={panelClient} />);
      await act(async () => {});
      expect(screen.getByText("Check again in 5 minutes")).toBeVisible();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Pause delegation" }));
      });
      expect(screen.getByRole("button", { name: "Resume delegation" })).toBeVisible();
      expect(screen.getByText("Check again in 5 minutes")).toBeVisible();
      expect(
        transport.mock.calls
          .filter(([path]) => String(path).includes("/managed/project-agent"))
          .map(([, init]) => init?.method),
      ).toEqual(["GET", "POST", "GET"]);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  },
);

it.each([-3_600_000, 3_600_000])(
  "keeps an accepted desktop retry deadline on monotonic time after a wall-clock jump of %d ms",
  async (jump) => {
    vi.useFakeTimers();
    try {
      const hostNow = Date.parse("2026-12-23T08:00:00Z");
      vi.setSystemTime(hostNow);
      request.mockResolvedValueOnce({
        ...agent({
          workers: [
            {
              sessionId: "waiting",
              name: "Waiting Worker",
              status: "unavailable",
              admissionRetryAt: hostNow + 4_000,
            },
          ],
        }),
        hostNow,
      });
      render(<DesktopPanel />);
      await act(async () => {});
      expect(screen.getByText("Check again in 4 seconds")).toBeVisible();
      vi.setSystemTime(hostNow + jump);
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(screen.getByText("Check again in 3 seconds")).toBeVisible();
      await act(async () => vi.advanceTimersByTimeAsync(3_000));
      expect(screen.queryByText(/Check again/)).not.toBeInTheDocument();
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  },
);

it("hides an unclocked command deadline and ignores a command clock superseded by a newer overview", async () => {
  vi.useFakeTimers();
  try {
    const hostStart = Date.parse("2026-12-23T08:00:00Z");
    const status = (hostNow: number, label: string, delay: number) =>
      agent({
        workers: [
          {
            sessionId: "waiting",
            name: label,
            status: "unavailable",
            admissionRetryAt: hostNow + delay,
          },
        ],
      });
    const original = { ...status(hostStart, "Original Worker", 300_000), hostNow: hostStart };
    const fresh = {
      ...status(hostStart + 3_600_000, "Refreshed Worker", 2_000),
      hostNow: hostStart + 3_600_000,
    };
    let resolveDelayed!: (value: typeof original) => void;
    const delayed = new Promise<typeof original>((resolve) => {
      resolveDelayed = resolve;
    });
    projectAgent.mockResolvedValueOnce(original).mockResolvedValueOnce(fresh);
    manageProjectAgent
      .mockResolvedValueOnce(status(hostStart, "Clockless Worker", 300_000))
      .mockReturnValueOnce(delayed);
    render(<WebPanel device={full} />);
    await act(async () => {});
    expect(screen.getByText("Check again in 5 minutes")).toBeVisible();
    const pause = () => fireEvent.click(screen.getByRole("button", { name: "Pause delegation" }));
    await act(async () => {
      pause();
    });
    expect(screen.getByText("Clockless Worker")).toBeVisible();
    expect(screen.queryByText(/Check again/)).not.toBeInTheDocument();

    pause();
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.getByText("Check again in 2 seconds")).toBeVisible();
    await act(async () => resolveDelayed(original));
    expect(screen.getByText("Refreshed Worker")).toBeVisible();
    expect(screen.getByText("Check again in 2 seconds")).toBeVisible();
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});

it("keeps recovery controls local to the full desktop management card", async () => {
  const status = agent({
    workers: [
      {
        sessionId: "w-recovery",
        name: "Isolated",
        status: "unavailable",
        stateReason: "worker-state-unavailable",
        recoveryRecheck: true,
        recoveryEvidence: { status: "blocked", blocker: { reason: "native-store-unverified" } },
      },
    ],
  });
  request.mockResolvedValueOnce(status).mockResolvedValueOnce({ status: "unsupported" });
  const desktop = render(<DesktopPanel />);
  expect(
    await screen.findByText("The source of the original session history is unverified."),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  await screen.findByText("The source of the original session history is unverified.");
  expect(request).toHaveBeenCalledWith({
    operation: "lead-worker-recheck",
    sessionId: "lead-1",
    worker: "w-recovery",
  });
  expect(choose).not.toHaveBeenCalled();
  desktop.unmount();

  projectAgent.mockResolvedValueOnce(status);
  render(<WebPanel device={{ accessMode: "full", manage: true }} />);
  expect(await screen.findByText("Unable to read state")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
  expect(
    screen.queryByText("The source of the original session history is unverified."),
  ).toBeNull();
});

it("discards an older overview after a newer response removes the worker", async () => {
  vi.useFakeTimers();
  try {
    let resolveEarlier!: (value: unknown) => void;
    const earlier = new Promise((resolve) => {
      resolveEarlier = resolve;
    });
    const workers = [
      {
        sessionId: "w-recovery",
        name: "Isolated",
        status: "unavailable",
        recoveryRecheck: true,
        recoveryEvidence: { status: "blocked", blocker: { reason: "native-store-unverified" } },
      },
    ];
    request
      .mockResolvedValueOnce(agent({ workers }))
      .mockReturnValueOnce(earlier)
      .mockResolvedValueOnce(agent({ workers: [] }));
    render(<DesktopPanel />);
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    await act(() => resolveEarlier(agent({ workers })));
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("honors completed removal over a poll delivered during the command", async () => {
  vi.useFakeTimers();
  try {
    let finishRemoval!: (value: unknown) => void;
    const removal = new Promise((resolve) => {
      finishRemoval = resolve;
    });
    const workers = [
      {
        sessionId: "w-recovery",
        name: "Isolated",
        status: "unavailable",
        recoveryRecheck: true,
        recoveryEvidence: { status: "blocked", blocker: { reason: "native-store-unverified" } },
      },
    ];
    request
      .mockResolvedValueOnce(agent({ workers }))
      .mockReturnValueOnce(removal)
      .mockResolvedValueOnce(agent({ workers }));
    render(<DesktopPanel />);
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
    openWorkerMenu("Isolated");
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove" })));
    expect(request.mock.lastCall?.[0]).toMatchObject({ operation: "lead-worker-remove" });
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    await act(() => finishRemoval(agent({ workers: [] })));
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

const recoveryRequestId = "63e07cad-1e35-499f-896d-953cd7a298ee";
const recoveryWorker = {
  sessionId: "w-recovery",
  name: "Isolated",
  status: "unavailable",
  recoveryRecheck: true,
  recoveryScope: "first-assignment",
  recoveryEvidence: {
    status: "blocked",
    blocker: { reason: "old-binding-unverified", blockingRequestId: recoveryRequestId },
  },
};

function recoveryDeferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

it("withdraws the original request when a removal is rejected as already removed", async () => {
  userEvent.setup();
  const fresh = recoveryDeferred();
  request
    .mockResolvedValueOnce(agent({ workers: [recoveryWorker] }))
    .mockRejectedValueOnce(new Error("worker-not-assigned"))
    .mockReturnValue(fresh.promise);
  render(<DesktopPanel />);
  expect(await screen.findByRole("button", { name: "Copy original request ID" })).toBeVisible();
  openWorkerMenu("Isolated");
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove" })));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("button", { name: "Copy original request ID" })).toBeNull();
  expect(request.mock.calls.map(([input]) => input.operation)).toEqual([
    "lead-status",
    "lead-worker-remove",
    "lead-status",
  ]);
  await act(() => fresh.resolve(agent({ workers: [] })));
  expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
});

it.each(["overview-during-check", "overview-before-check", "check-before-overview-reply"] as const)(
  "keeps recovery authority in request order in the full card: %s",
  async (order) => {
    userEvent.setup();
    vi.useFakeTimers();
    try {
      const overview = recoveryDeferred();
      const check = recoveryDeferred();
      const fresh = recoveryDeferred();
      const nextAssignment = recoveryDeferred();
      const status = agent({ workers: [recoveryWorker] });
      let statusReads = 0;
      request.mockImplementation(({ operation }) => {
        if (operation === "lead-worker-recheck") return check.promise;
        return [Promise.resolve(status), overview.promise, fresh.promise, nextAssignment.promise][
          statusReads++
        ];
      });
      render(<DesktopPanel />);
      await act(async () => {});
      expect(screen.getByRole("button", { name: "Copy original request ID" })).toBeVisible();
      const clickRecheck = async () =>
        act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
      if (order === "overview-during-check") await clickRecheck();
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(statusReads).toBe(2);
      if (order !== "overview-during-check") await clickRecheck();
      if (order === "check-before-overview-reply") {
        await act(() =>
          check.resolve({ status: "blocked", blocker: { reason: "derived-work-unverified" } }),
        );
        expect(screen.queryByRole("button", { name: "Copy original request ID" })).toBeNull();
        await act(() => overview.resolve(agent({ workers: [recoveryWorker] })));
      } else {
        await act(() => overview.resolve(agent({ workers: [recoveryWorker] })));
        await act(() => check.reject(new Error("worker-not-assigned")));
      }
      expect(screen.queryByRole("button", { name: "Copy original request ID" })).toBeNull();
      if (order === "check-before-overview-reply") {
        expect(screen.getByText(/related work/i)).toBeVisible();
        await act(async () => vi.advanceTimersByTimeAsync(5_000));
      }
      expect(statusReads).toBe(3);
      await act(() =>
        fresh.resolve(
          agent({
            workers: [
              order === "check-before-overview-reply"
                ? { ...recoveryWorker }
                : {
                    ...recoveryWorker,
                    recoveryEvidence: {
                      status: "blocked",
                      blocker: { reason: "native-store-unverified" },
                    },
                  },
            ],
          }),
        ),
      );
      if (order === "check-before-overview-reply") {
        expect(screen.getByRole("button", { name: "Copy original request ID" })).toBeVisible();
      } else {
        expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
        expect(screen.queryByRole("button", { name: "Copy original request ID" })).toBeNull();
        await act(async () => vi.advanceTimersByTimeAsync(5_000));
        await act(() =>
          nextAssignment.resolve(
            agent({ workers: [{ ...recoveryWorker, recoveryScope: "new-assignment" }] }),
          ),
        );
        expect(screen.getByRole("button", { name: "Copy original request ID" })).toBeVisible();
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([
  "blocked before confirming",
  "denied during confirmation",
  "offline during confirmation",
] as const)(
  "preserves withdrawn recovery evidence when cancelling removal: %s",
  async (outcome) => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    try {
      const check = recoveryDeferred();
      const fresh = recoveryDeferred();
      request
        .mockResolvedValueOnce(agent({ workers: [recoveryWorker] }))
        .mockReturnValueOnce(check.promise)
        .mockReturnValue(fresh.promise);
      render(<DesktopPanel />);
      await user.click(await screen.findByRole("button", { name: "Copy original request ID" }));
      expect(writeText).toHaveBeenCalledExactlyOnceWith(recoveryRequestId);
      writeText.mockClear();
      await user.click(screen.getByRole("button", { name: "Check again" }));
      if (outcome === "blocked before confirming") {
        await act(() =>
          check.resolve({ status: "blocked", blocker: { reason: "native-store-unverified" } }),
        );
        expect(screen.queryByRole("button", { name: "Copy original request ID" })).toBeNull();
      }
      openWorkerMenu("Isolated");
      fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
      expect(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
      expect(screen.queryByRole("button", { name: "Copy original request ID" })).toBeNull();
      if (outcome === "denied during confirmation") {
        await act(async () => check.reject(new Error("worker-not-assigned")));
      } else if (outcome === "offline during confirmation") {
        await act(async () => check.reject(new Error("offline")));
      }
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("button", { name: "Copy original request ID" })).toBeNull();
      expect(writeText).not.toHaveBeenCalled();
      expect(request.mock.calls.map(([input]) => input.operation)).not.toContain(
        "lead-worker-remove",
      );
    } finally {
      writeText.mockRestore();
    }
  },
);

it.each([
  ["settings", "already withheld"],
  ["role", "already withheld"],
  ["settings", "worker-not-assigned"],
  ["role", "access_changed"],
] as const)(
  "waits for a new overview after cancelling %s when recovery is %s",
  async (editor, result) => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const check = recoveryDeferred();
    const fresh = recoveryDeferred();
    const status = agent({ workers: [recoveryWorker], roleChanges: [] });
    const newRequestId = "dc73308c-eb28-4442-b728-c3fdc0dc755a";
    request
      .mockResolvedValueOnce(status)
      .mockReturnValueOnce(check.promise)
      .mockReturnValue(fresh.promise);
    try {
      render(<DesktopPanel />);
      await user.click(await screen.findByRole("button", { name: "Copy original request ID" }));
      expect(writeText).toHaveBeenCalledExactlyOnceWith(recoveryRequestId);
      writeText.mockClear();
      await user.click(screen.getByRole("button", { name: "Check again" }));
      if (result === "already withheld") {
        await act(() =>
          check.resolve({ status: "blocked", blocker: { reason: "native-store-unverified" } }),
        );
        expect(screen.queryByRole("button", { name: "Copy original request ID" })).toBeNull();
      }
      if (editor === "settings") openLeadMenu();
      else openWorkerMenu("Isolated");
      await user.click(
        screen.getByRole("menuitem", {
          name: editor === "settings" ? "Change settings…" : "Set role…",
        }),
      );
      if (result !== "already withheld") await act(async () => check.reject(new Error(result)));
      expect(screen.queryByRole("button", { name: "Copy original request ID" })).toBeNull();
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("button", { name: "Copy original request ID" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
      expect(writeText).not.toHaveBeenCalled();
      expect(request.mock.calls.map(([input]) => input.operation)).toEqual([
        "lead-status",
        "lead-worker-recheck",
        "lead-status",
      ]);
      await act(() =>
        fresh.resolve(
          agent({
            workers: [
              {
                ...recoveryWorker,
                recoveryEvidence: {
                  status: "blocked",
                  blocker: { reason: "old-binding-unverified", blockingRequestId: newRequestId },
                },
              },
            ],
          }),
        ),
      );
      await user.click(screen.getByRole("button", { name: "Copy original request ID" }));
      expect(writeText).toHaveBeenCalledExactlyOnceWith(newRequestId);
    } finally {
      writeText.mockRestore();
    }
  },
);

it("does not restore recovery from an overview started inside the settings editor", async () => {
  userEvent.setup();
  vi.useFakeTimers();
  try {
    const editing = recoveryDeferred();
    const fresh = recoveryDeferred();
    const status = agent({ workers: [recoveryWorker] });
    request
      .mockResolvedValueOnce(status)
      .mockReturnValueOnce(editing.promise)
      .mockReturnValueOnce(fresh.promise);
    render(<DesktopPanel />);
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Copy original request ID" })).toBeVisible();
    openLeadMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Change settings…" }));
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    await act(() => editing.resolve(status));
    expect(screen.queryByRole("button", { name: "Copy original request ID" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    await act(() => fresh.resolve(status));
    expect(screen.getByRole("button", { name: "Copy original request ID" })).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

it("never reuses the removed assignment even after a later overview", async () => {
  userEvent.setup();
  vi.useFakeTimers();
  try {
    const status = agent({ workers: [recoveryWorker] });
    request
      .mockResolvedValueOnce(status)
      .mockResolvedValueOnce(agent({ workers: [] }))
      .mockResolvedValueOnce(status)
      .mockResolvedValueOnce(
        agent({ workers: [{ ...recoveryWorker, recoveryScope: "new-assignment" }] }),
      );
    render(<DesktopPanel />);
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Copy original request ID" })).toBeVisible();
    openWorkerMenu("Isolated");
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove" })));
    expect(screen.queryByRole("button", { name: "Copy original request ID" })).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.getByRole("button", { name: "Copy original request ID" })).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

it("refreshes a rejected removal without permanently retiring the assignment", async () => {
  userEvent.setup();
  const fresh = recoveryDeferred();
  request
    .mockResolvedValueOnce(agent({ workers: [recoveryWorker] }))
    .mockRejectedValueOnce(new Error("worker-not-assigned"))
    .mockReturnValue(fresh.promise);
  render(<DesktopPanel />);
  expect(await screen.findByRole("button", { name: "Copy original request ID" })).toBeVisible();
  openWorkerMenu("Isolated");
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove" })));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("button", { name: "Copy original request ID" })).toBeNull();
  await act(() =>
    fresh.resolve(
      agent({
        workers: [
          {
            ...recoveryWorker,
            recoveryEvidence: {
              status: "blocked",
              blocker: { reason: "native-store-unverified" },
            },
          },
        ],
      }),
    ),
  );
  expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Copy original request ID" })).toBeNull();
});

it("ignores a removed response for a prior assignment after reassigning the same session", async () => {
  userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  vi.useFakeTimers();
  try {
    const check = recoveryDeferred();
    const overview = recoveryDeferred();
    const newRequestId = "dc73308c-eb28-4442-b728-c3fdc0dc755a";
    request
      .mockResolvedValueOnce(agent({ workers: [recoveryWorker] }))
      .mockReturnValueOnce(check.promise)
      .mockReturnValueOnce(overview.promise);
    render(<DesktopPanel />);
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Copy original request ID" })).toBeVisible();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    await act(() =>
      overview.resolve(
        agent({
          workers: [
            {
              ...recoveryWorker,
              recoveryScope: "new-assignment",
              recoveryEvidence: {
                status: "blocked",
                blocker: { reason: "old-binding-unverified", blockingRequestId: newRequestId },
              },
            },
          ],
        }),
      ),
    );
    await act(() => check.reject(new Error("worker-not-assigned")));
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "Copy original request ID" })),
    );
    expect(writeText).toHaveBeenCalledExactlyOnceWith(newRequestId);
  } finally {
    writeText.mockRestore();
    vi.useRealTimers();
  }
});

it("withdraws recovery after overview access is denied", async () => {
  vi.useFakeTimers();
  try {
    request
      .mockResolvedValueOnce(
        agent({
          workers: [
            {
              sessionId: "w-recovery",
              name: "Isolated",
              status: "unavailable",
              recoveryRecheck: true,
              recoveryEvidence: {
                status: "blocked",
                blocker: { reason: "native-store-unverified" },
              },
            },
          ],
        }),
      )
      .mockRejectedValueOnce(new Error("access_changed"));
    render(<DesktopPanel />);
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["boot", "device", "worker provider"] as const)(
  "rechecks before showing recovery after a change of %s",
  async (changed) => {
    let complete!: (value: unknown) => void;
    const next = new Promise((resolve) => {
      complete = resolve;
    });
    const workers = [
      {
        sessionId: "w-recovery",
        name: "Isolated",
        status: "unavailable",
        recoveryRecheck: true,
        recoveryEvidence: { status: "blocked", blocker: { reason: "native-store-unverified" } },
      },
    ];
    request.mockResolvedValueOnce(agent({ workers })).mockReturnValue(next);
    const device = { id: "desktop", name: "Desktop", send: true, approve: true, manage: true };
    const original: Access = {
      status: "approved",
      experimentalEnabled: true,
      csrfToken: "csrf",
      bootId: "first",
      device,
    };
    const sessions = [{ id: "w-recovery", agent: "antigravity" }];
    const view = render(<DesktopPanel recoveryAccess={original} sessions={sessions} />);
    expect(await screen.findByRole("button", { name: "Check again" })).toBeVisible();
    const updated: Access = { ...original };
    if (changed === "boot") updated.bootId = "second";
    if (changed === "device") updated.device = { ...device, id: "new" };
    if (changed === "worker provider")
      updated.disabledSessionProviders = { antigravity: codes.sessionUnavailable };
    view.rerender(<DesktopPanel recoveryAccess={updated} sessions={sessions} />);
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    if (changed === "worker provider") {
      view.rerender(<DesktopPanel recoveryAccess={original} sessions={sessions} />);
      expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    }
    await act(() => complete(agent({ workers })));
    expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
  },
);

it("renders unified Worker status marks: plain muted idle, amber dot for waiting/unavailable, and spinner for running", async () => {
  request.mockResolvedValueOnce(
    agent({
      workers: [
        {
          name: "wait",
          sessionId: "w-1",
          status: "awaiting-approval",
          title: null,
          lastReportAt: null,
        },
        { name: "run", sessionId: "w-2", status: "running", title: null, lastReportAt: null },
        {
          name: "unknown",
          sessionId: "w-3",
          status: "unavailable",
          stateReason: "worker-state-unavailable",
          title: null,
          lastReportAt: null,
        },
        { name: "idle", sessionId: "w-4", status: "idle", title: null, lastReportAt: null },
      ],
    }),
  );
  const { container } = render(<DesktopPanel />);
  expect(await screen.findByText("Waiting for your approval")).toBeInTheDocument();
  expect(container.querySelectorAll('[data-worker-status-tone="waiting"]')).toHaveLength(1);
  expect(container.querySelectorAll('[data-worker-status-tone="running"]')).toHaveLength(1);
  const unavailable = container.querySelectorAll('[data-worker-status-tone="unavailable"]');
  expect(unavailable).toHaveLength(1);
  expect(unavailable[0]).toHaveClass("bg-amber-500");
  expect(unavailable[0]).not.toHaveClass("bg-destructive-icon");
  expect(screen.getByText("Unable to read state")).toBeVisible();
  expect(container.querySelector('[data-worker-status-tone="idle"]')).toBeNull();
  expect(container.querySelector('[data-worker-status-tone="error"]')).toBeNull();
  expect(container.querySelectorAll("[data-worker-status-slot]")).toHaveLength(4);
});

describe("Project Agent panel on desktop", () => {
  it("leaves first-time assignment to the session row", async () => {
    request.mockResolvedValueOnce({ lead: null, capable: true });
    const { container } = render(<DesktopPanel />);
    await act(async () => undefined);
    expect(request).toHaveBeenLastCalledWith({ operation: "lead-status", sessionId: "lead-1" });
    expect(container).toBeEmptyDOMElement();
  });

  it("lists workers, opens one by whole-row click, and pauses, resumes or releases delegation", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-13T08:03:00.000Z"));
      request.mockResolvedValueOnce(
        agent({
          pendingReports: 1,
          workers: [
            {
              name: "api",
              sessionId: "codex-1",
              status: "awaiting-approval",
              title: "Fix login",
              lastReportAt: "2026-11-13T08:00:00.000Z",
            },
          ],
        }),
      );
      render(<DesktopPanel sessions={[{ id: "codex-1", agent: "codex" }]} />);
      await act(async () => undefined);
      expect(screen.getByText("1 worker")).toBeInTheDocument();
      expect(screen.getByText("1 report waiting")).toBeInTheDocument();
      expect(screen.getByText("api")).toBeInTheDocument();
      expect(screen.getByText("Waiting for your approval")).toBeInTheDocument();
      expect(screen.getByText("Fix login")).toBeInTheDocument();
      expect(screen.getByText("3m")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Open" })).not.toBeInTheDocument();
      expect(document.querySelector('[data-mock-agent-mark="codex"]')).not.toBeNull();

      const row = document.querySelector<HTMLElement>('[data-worker-row="codex-1"]')!;
      fireEvent.click(row);
      expect(choose).toHaveBeenCalledWith("codex-1");

      request.mockResolvedValueOnce(guardedPause()).mockResolvedValueOnce(guardedPause());
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Pause delegation" }));
      });
      expect(request.mock.calls.slice(-2).map(([body]) => body)).toEqual([
        { operation: "lead-pause", sessionId: "lead-1" },
        { operation: "lead-status", sessionId: "lead-1" },
      ]);
      expect(screen.getByText("Delegation is paused.")).toBeInTheDocument();
      request
        .mockResolvedValueOnce(guardedPause())
        .mockResolvedValueOnce(applied)
        .mockResolvedValueOnce(agent());
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Resume delegation" }));
      });
      expect(request).toHaveBeenCalledWith({
        operation: "lead-resume-if-paused",
        sessionId: "lead-1",
        expectedPauseId: pauseGuards.first.pauseId,
        expectedContext: pauseGuards.first.context,
      });

      openLeadMenu();
      fireEvent.click(screen.getByRole("menuitem", { name: "Stop being a Project Agent" }));
      expect(
        screen.getByText("Stop being a Project Agent? The workers stay as ordinary sessions."),
      ).toBeInTheDocument();
      request.mockResolvedValueOnce({ lead: null });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Stop being a Project Agent" }));
      });
      expect(request).toHaveBeenLastCalledWith({ operation: "lead-release", sessionId: "lead-1" });
      expect(screen.queryByText("Project Agent")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a worker's turn without opening it, removes via solid overflow menu, and changes settings", async () => {
    const working = {
      name: "api",
      sessionId: "codex-1",
      status: "running",
      stopEnabled: true,
      title: "Fix login",
      lastReportAt: null,
    };
    request.mockResolvedValueOnce(
      agent({
        workers: [
          working,
          { ...working, name: "docs", sessionId: "codex-2", status: "idle", stopEnabled: false },
        ],
      }),
    );
    render(<DesktopPanel />);
    await act(async () => undefined);
    expect(screen.getByText("2 workers · 1 running")).toBeInTheDocument();
    // Only a worker whose turn runs offers to stop it.
    expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(1);
    request.mockResolvedValueOnce(agent({ workers: [{ ...working, stopEnabled: false }] }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    });
    expect(choose).not.toHaveBeenCalled();
    expect(request).toHaveBeenLastCalledWith({
      operation: "lead-worker-stop",
      worker: "codex-1",
      sessionId: "lead-1",
    });
    // Letting one go is tucked at the bottom of the overflow menu and confirms inline.
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
    openWorkerMenu("api");
    const removeItem = await screen.findByRole("menuitem", { name: "Remove" });
    expect(removeItem).toHaveAttribute("data-variant", "destructive");
    fireEvent.click(removeItem);
    expect(choose).not.toHaveBeenCalled();
    expect(
      screen.getByText(
        "Remove api from this Project Agent? Its session stays as an ordinary session, it no longer reports here, and its place is free.",
      ),
    ).toBeInTheDocument();
    const scope = {
      workspaceIds: ["w1"],
      policies: ["workspace-write-on-request", "workspace-write-auto-review"],
      maxLanes: 4,
      maxAutoTurns: 25,
      approvals: ["file-change"],
      answers: false,
    };
    request.mockResolvedValueOnce(agent({ scope }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    });
    expect(request).toHaveBeenLastCalledWith({
      operation: "lead-worker-remove",
      worker: "codex-1",
      sessionId: "lead-1",
    });
    expect(
      screen.getByText("Assign workers from the desktop session directory."),
    ).toBeInTheDocument();
    // Only delegation settings are editable via the lead overflow menu.
    openLeadMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Change settings…" }));
    expect(screen.queryByRole("group", { name: "Workspaces workers may use" })).toBeNull();
    expect(
      screen.queryByRole("checkbox", { name: "Let workers use Codex auto-review" }),
    ).toBeNull();
    expect(screen.queryByRole("spinbutton", { name: "Most workers" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Workers' file change approvals" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Workers' questions" })).not.toBeChecked();
    const automaticTurns = screen.getByRole("spinbutton", {
      name: "Most automatic turns in a row",
    });
    expect(automaticTurns).toHaveValue(25);
    fireEvent.change(automaticTurns, { target: { value: "101" } });
    expect(automaticTurns).toHaveValue(100);
    const stallThreshold = screen.getByRole("spinbutton", {
      name: "Model inactivity threshold (minutes)",
    });
    expect(stallThreshold).toHaveValue(10);
    expect(stallThreshold).toHaveAttribute("min", "3");
    expect(stallThreshold).toHaveAttribute("max", "120");
    fireEvent.change(stallThreshold, { target: { value: "1" } });
    expect(stallThreshold).toHaveValue(1);
    fireEvent.change(stallThreshold, { target: { value: "12" } });
    fireEvent.blur(stallThreshold);
    expect(stallThreshold).toHaveValue(12);
    fireEvent.change(stallThreshold, { target: { value: "2" } });
    fireEvent.blur(stallThreshold);
    expect(stallThreshold).toHaveValue(3);
    fireEvent.change(stallThreshold, { target: { value: "121" } });
    fireEvent.blur(stallThreshold);
    expect(stallThreshold).toHaveValue(120);
    fireEvent.change(stallThreshold, { target: { value: "42.9" } });
    fireEvent.blur(stallThreshold);
    expect(stallThreshold).toHaveValue(42);
    fireEvent.click(screen.getByRole("checkbox", { name: "Workers' questions" }));
    const update = {
      approvals: ["file-change"],
      answers: true,
      maxAutoTurns: 100,
      stallMinutes: 42,
    };
    request.mockResolvedValueOnce(agent({ scope: { ...scope, ...update } }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(request).toHaveBeenLastCalledWith({
      operation: "lead-update",
      sessionId: "lead-1",
      scope: update,
    });
    expect(screen.getByRole("button", { name: "Project Agent actions" })).toBeInTheDocument();
  });

  it("shows unreadable queue state when Worker removal rolls back", async () => {
    request.mockResolvedValueOnce(
      agent({
        workers: [{ name: "api", sessionId: "codex-1", title: "Fix login", status: "idle" }],
      }),
    );
    render(<DesktopPanel />);
    await act(async () => undefined);
    openWorkerMenu("api");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
    request.mockRejectedValueOnce(
      Object.assign(new Error("AgentKib command failed"), {
        data: { detail: codes.projectAgentFailed, reason: codes.workerStateUnavailable },
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    });
    expect(screen.getByText("Unable to read state")).toBeInTheDocument();
    expect(screen.getByText("1 worker")).toBeInTheDocument();
  });

  it("explains a refusal with short phrases, handles unknown reasons, and hides when host fails initial read", async () => {
    request.mockResolvedValueOnce(agent());
    render(<DesktopPanel />);
    await act(async () => undefined);
    request.mockRejectedValueOnce(new Error("AgentKib command failed: session-is-a-worker"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Pause delegation" }));
    });
    expect(screen.getByText("Already assigned")).toBeInTheDocument();
    request.mockRejectedValueOnce(
      new Error(
        "AgentKib command failed: lead-requires-managed-claude [reason=native-policy-sandbox-type-mismatch]",
      ),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Pause delegation" }));
    });
    expect(screen.getByText("Permission settings mismatch")).toBeInTheDocument();
    request.mockRejectedValueOnce(new Error("something-unknown"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Pause delegation" }));
    });
    expect(screen.getByText("Action did not complete")).toBeInTheDocument();
    cleanup();
    request.mockReset();
    request.mockRejectedValueOnce(new Error("claude-managed-unavailable"));
    const { container } = render(<DesktopPanel />);
    await act(async () => undefined);
    expect(container).toBeEmptyDOMElement();
  });

  it("separates lead availability from toolsReady, honors worker eligibility actions, and edits/clears Worker roles with formal presets and activity log", async () => {
    const worker = {
      name: "api",
      sessionId: "codex-1",
      status: "running",
      stopEnabled: true,
      title: "Fix login",
      lastReportAt: "2026-11-28T01:00:00.000Z",
      role: {
        label: "Backend Engineer",
        description: "Owns backend services.",
        updatedBy: "user" as const,
        updatedAt: "2026-11-28T00:30:00.000Z",
      },
      eligibility: {
        executionSide: "terminal" as const,
        actions: { send: true, stop: null },
        availability: { available: false, reason: "worker-terminal-disconnected" },
      },
    };
    request.mockResolvedValueOnce({
      ...agent({
        workers: [worker],
        roleChanges: [
          {
            workerSessionId: "codex-1",
            roleLabel: "Backend Engineer",
            updatedBy: "project-agent",
            updatedAt: "2026-11-28T00:30:00.000Z",
          },
        ],
      }),
      eligibility: {
        executionSide: "agentkib",
        availability: { available: true },
        toolsReady: null,
      },
    });
    render(<DesktopPanel sessions={[{ id: "codex-1", agent: "codex" }]} />);
    expect(await screen.findByText("Backend Engineer")).toBeInTheDocument();
    expect(document.querySelector("[data-lead-tools-ready]")).toBeNull();
    expect(screen.getByText("Fix login")).toBeInTheDocument();
    // Terminal location is tucked inside expandable details rather than cluttering the primary row.
    expect(screen.queryByText(/Terminal/)).not.toBeInTheDocument();
    expect(screen.getByText("Disconnected")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop" })).toBeDisabled();

    // Expand Worker details via overflow menu to inspect Terminal location and full report timestamp.
    openWorkerMenu("api");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Details" }));
    const detailPanel = document.querySelector<HTMLElement>(
      '[data-worker-detail-panel="codex-1"]',
    )!;
    expect(within(detailPanel).getByText("Terminal (Codex)")).toBeVisible();
    expect(within(detailPanel).getByText("2026/12/07 13:51:04")).toBeVisible();

    // Role changes start collapsed inside a 1-line disclosure.
    const roleChangesSummary = screen.getByText("Role changes (1)");
    fireEvent.click(roleChangesSummary);
    expect(
      screen.getByText("Project Agent set api's role to “Backend Engineer”"),
    ).toBeInTheDocument();

    openWorkerMenu("api");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Set role…" }));
    expect(screen.getByRole("button", { name: "Software Architect" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Frontend Engineer" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Backend Engineer" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "QA Engineer" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Release Engineer" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Code Reviewer" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Product Manager" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "UI/UX Designer" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Frontend Engineer" }));
    const labelInput = screen.getByLabelText(/Label/);
    const descInput = screen.getByLabelText(/Description/);
    expect(labelInput).toHaveValue("Frontend Engineer");
    fireEvent.change(descInput, { target: { value: "Implements UI and tests." } });

    request.mockResolvedValueOnce(
      agent({
        workers: [
          {
            ...worker,
            role: {
              label: "Frontend Engineer",
              description: "Implements UI and tests.",
              updatedBy: "user",
              updatedAt: "2026-11-28T01:05:00.000Z",
            },
          },
        ],
        roleChanges: [
          {
            workerSessionId: "codex-1",
            roleLabel: "Frontend Engineer",
            updatedBy: "user",
            updatedAt: "2026-11-28T01:05:00.000Z",
          },
        ],
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(request).toHaveBeenLastCalledWith({
      operation: "lead-worker-role",
      sessionId: "lead-1",
      worker: "codex-1",
      role: { label: "Frontend Engineer", description: "Implements UI and tests." },
    });
    fireEvent.click(screen.getByText("Role changes (1)"));
    expect(screen.getByText("You set api's role to “Frontend Engineer”")).toBeInTheDocument();

    openWorkerMenu("api");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Set role…" }));
    request.mockResolvedValueOnce(
      agent({
        workers: [{ ...worker, role: undefined }],
        roleChanges: [
          {
            workerSessionId: "codex-1",
            roleLabel: null,
            updatedBy: "user",
            updatedAt: "2026-11-28T01:06:00.000Z",
          },
        ],
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Clear role" }));
    });
    expect(request).toHaveBeenLastCalledWith({
      operation: "lead-worker-role",
      sessionId: "lead-1",
      worker: "codex-1",
      role: null,
    });
    fireEvent.click(screen.getByText("Role changes (1)"));
    expect(screen.getByText("You cleared api's role")).toBeInTheDocument();
  });

  it("resolves role-change worker names via the 3-step display-name order without suffixes", async () => {
    const sessions: WorkerDisplaySession[] = [
      {
        id: "canon-a",
        title: "鉴权改造",
        indexedSessionId: "alias-a",
        orchestration: { role: "worker", leadId: "lead-1", name: "worker-1" },
      },
      {
        id: "canon-b",
        title: "鉴权改造",
        orchestration: { role: "worker", leadId: "lead-1", name: "worker-2" },
      },
      {
        id: "canon-d",
        title: "历史排障",
        indexedSessionIds: ["removed-alias-d"],
      },
      {
        id: "canon-e",
        title: "",
        indexedSessionId: "removed-untitled-e",
      },
      {
        id: "new-worker-1",
        title: "新接手任务",
        orchestration: { role: "worker", leadId: "lead-1", name: "worker-4" },
      },
    ];
    request.mockResolvedValueOnce(
      agent({
        workers: [
          { sessionId: "alias-a", name: "worker-1", status: "idle" },
          { sessionId: "canon-b", name: "worker-2", status: "idle" },
          { sessionId: "missing-current-9999", name: "worker-3", status: "idle" },
          { sessionId: "new-worker-1", name: "worker-4", status: "idle" },
        ],
        roleChanges: [
          {
            workerSessionId: "canon-a",
            roleLabel: "后端工程师",
            updatedBy: "project-agent",
            updatedAt: "2026-11-28T00:30:00.000Z",
          },
          {
            workerSessionId: "canon-b",
            roleLabel: "后端工程师",
            updatedBy: "user",
            updatedAt: "2026-11-28T00:31:00.000Z",
          },
          {
            workerSessionId: "missing-current-9999",
            roleLabel: null,
            updatedBy: "user",
            updatedAt: "2026-11-28T00:32:00.000Z",
          },
          {
            workerSessionId: "removed-alias-d",
            roleLabel: "测试工程师",
            updatedBy: "project-agent",
            updatedAt: "2026-11-28T00:33:00.000Z",
          },
          {
            workerSessionId: "removed-untitled-e",
            roleLabel: null,
            updatedBy: "user",
            updatedAt: "2026-11-28T00:34:00.000Z",
          },
        ],
      }),
    );

    render(
      <WorkerDisplayNameProvider sessions={sessions} leadId="lead-1" untitled="未命名会话">
        <DesktopPanel locale="zh-CN" />
      </WorkerDisplayNameProvider>,
    );

    const history = await screen.findByText("职责变更记录（5）");
    fireEvent.click(history);
    const container = history.closest("[data-role-changes]") as HTMLElement;
    expect(
      within(container).getByText("项目 Agent 将 鉴权改造 的职责设为「后端工程师」"),
    ).toBeInTheDocument();
    expect(
      within(container).getByText("你将 鉴权改造 的职责设为「后端工程师」"),
    ).toBeInTheDocument();
    expect(within(container).getByText("你清除了 worker-3 的职责")).toBeInTheDocument();
    expect(
      within(container).getByText("项目 Agent 将 历史排障 的职责设为「测试工程师」"),
    ).toBeInTheDocument();
    expect(within(container).getByText("你清除了 未命名会话 的职责")).toBeInTheDocument();

    const text = container.textContent ?? "";
    for (const leaked of [
      "canon-a",
      "alias-a",
      "canon-b",
      "missing-current-9999",
      "removed-alias-d",
      "removed-untitled-e",
      "canon-d",
      "canon-e",
      "worker-1",
      "worker-2",
      "已删除",
      "已移出",
      "·",
    ]) {
      expect(text).not.toContain(leaked);
    }
  });

  it.each([
    [
      "zh-CN",
      "职责变更记录（2）",
      "后端工程师",
      "项目 Agent 将 Worker 的职责设为「后端工程师」",
      "你清除了 Worker 的职责",
    ],
    [
      "zh-Hant",
      "職責變更紀錄（2）",
      "後端工程師",
      "專案 Agent 將 Worker 的職責設為「後端工程師」",
      "你清除了 Worker 的職責",
    ],
    [
      "en-US",
      "Role changes (2)",
      "Backend Engineer",
      "Project Agent set Worker's role to “Backend Engineer”",
      "You cleared Worker's role",
    ],
    [
      "ja-JP",
      "役割の変更履歴（2）",
      "バックエンド",
      "プロジェクト Agentが ワーカー の役割を「バックエンド」に設定",
      "あなたが ワーカー の役割をクリア",
    ],
  ])(
    "uses the localized generic Worker label in %s when a removed member is missing or its alias is ambiguous",
    async (locale, heading, roleLabel, expectedSet, expectedCleared) => {
      const sessions: WorkerDisplaySession[] = [
        { id: "row-1", title: "会话甲", indexedSessionId: "ambiguous-alias-9999" },
        { id: "row-2", title: "会话乙", indexedSessionIds: ["ambiguous-alias-9999"] },
      ];
      request.mockResolvedValueOnce(
        agent({
          workers: [{ sessionId: "current-slot-1", name: "worker-1", status: "idle" }],
          roleChanges: [
            {
              workerSessionId: "deleted-worker-abcd1234",
              roleLabel,
              updatedBy: "project-agent",
              updatedAt: "2026-11-28T00:30:00.000Z",
            },
            {
              workerSessionId: "ambiguous-alias-9999",
              roleLabel: null,
              updatedBy: "user",
              updatedAt: "2026-11-28T00:31:00.000Z",
            },
          ],
        }),
      );

      render(
        <WorkerDisplayNameProvider sessions={sessions} leadId="lead-1" untitled="Untitled">
          <DesktopPanel locale={locale} />
        </WorkerDisplayNameProvider>,
      );

      const history = await screen.findByText(heading);
      fireEvent.click(history);
      const container = history.closest("[data-role-changes]") as HTMLElement;
      expect(within(container).getByText(expectedSet)).toBeInTheDocument();
      expect(within(container).getByText(expectedCleared)).toBeInTheDocument();

      const text = container.textContent ?? "";
      for (const forbidden of [
        "deleted-worker-abcd1234",
        "ambiguous-alias-9999",
        "1234",
        "9999",
        "worker-1",
        "会话甲",
        "会话乙",
        "已删除",
        "已移出",
        "已刪除",
        "削除",
        "deleted",
        "removed",
      ]) {
        expect(text.toLowerCase()).not.toContain(forbidden.toLowerCase());
      }
    },
  );

  it("never exposes a raw workerSessionId in role changes even without a catalog provider", async () => {
    request.mockResolvedValueOnce(
      agent({
        workers: [{ sessionId: "blank-name-worker-7777", name: "   ", status: "idle" }],
        roleChanges: [
          {
            workerSessionId: "removed-raw-deadbeef",
            roleLabel: "Code Reviewer",
            updatedBy: "project-agent",
            updatedAt: "2026-11-28T00:30:00.000Z",
          },
          {
            workerSessionId: "blank-name-worker-7777",
            roleLabel: null,
            updatedBy: "user",
            updatedAt: "2026-11-28T00:31:00.000Z",
          },
        ],
      }),
    );

    render(<DesktopPanel locale="en-US" />);

    const history = await screen.findByText("Role changes (2)");
    fireEvent.click(history);
    const container = history.closest("[data-role-changes]") as HTMLElement;
    expect(
      within(container).getByText("Project Agent set Worker's role to “Code Reviewer”"),
    ).toBeInTheDocument();
    expect(within(container).getByText("You cleared Worker's role")).toBeInTheDocument();
    expect(container.textContent).not.toContain("removed-raw-deadbeef");
    expect(container.textContent).not.toContain("blank-name-worker-7777");
  });
});

it.each([
  ["zh-CN", "代码审查工程师", "产品经理", "UI/UX 设计师"],
  ["zh-Hant", "程式碼審查工程師", "產品經理", "UI/UX 設計師"],
  ["en-US", "Code Reviewer", "Product Manager", "UI/UX Designer"],
  ["ja-JP", "コードレビュアー", "プロダクトマネージャー", "UI/UX デザイナー"],
])("includes eight valid Worker role presets for %s", (locale, ...labels) => {
  const presets = workerRolePresets(locale);
  expect(presets.map(({ id }) => id)).toEqual([
    "architect",
    "frontend",
    "backend",
    "qa",
    "release",
    "reviewer",
    "product",
    "designer",
  ]);
  expect(presets.slice(5).map(({ label }) => label)).toEqual(labels);
  for (const { label, description } of presets)
    expect(validateWorkerRoleDraft(label, description)).toEqual({
      valid: true,
      input: { label, description },
    });
});

describe("Project Agent panel on Web", () => {
  it.each(["usage-limit", "report-undelivered"])(
    "shows automatic %s recovery without asking for a manual resume",
    async (reason) => {
      projectAgent.mockResolvedValueOnce(agent({ paused: true, recovering: true, reason }));
      render(<WebPanel device={full} />);
      await screen.findByText("0 workers · Delegation paused");
      expect(screen.queryByRole("button", { name: "Resume delegation" })).toBeNull();
      expect(manageProjectAgent).not.toHaveBeenCalled();
      expect(screen.queryByText("Resuming delegation…")).not.toBeInTheDocument();
      expect(screen.queryByText(/desktop session directory/)).not.toBeInTheDocument();
    },
  );

  it("sets one up from a device with full access, in the host's own operation names", async () => {
    projectAgent.mockResolvedValueOnce({ lead: null });
    render(<WebPanel device={full} />);
    await act(async () => undefined);
    fireEvent.click(screen.getByRole("button", { name: "Make Project Agent…" }));
    expect(screen.queryByRole("group", { name: "Workspaces workers may use" })).toBeNull();
    expect(screen.queryByRole("spinbutton", { name: "Most workers" })).toBeNull();
    expect(screen.getByRole("spinbutton", { name: "Most automatic turns in a row" })).toHaveValue(
      25,
    );
    expect(
      screen.getByRole("spinbutton", { name: "Model inactivity threshold (minutes)" }),
    ).toHaveValue(10);
    manageProjectAgent.mockResolvedValueOnce({ lead });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Make Project Agent" }));
    });
    expect(manageProjectAgent).toHaveBeenLastCalledWith({
      operation: "designate",
      sessionId: "lead-1",
      scope: { approvals: [], answers: false, maxAutoTurns: 25, stallMinutes: 10 },
    });
    expect(screen.getByRole("button", { name: "Pause delegation" })).toBeInTheDocument();
  });

  it("hides all write controls for a device without full access while keeping read-only inspection and opening (U140)", async () => {
    const device = { send: true, approve: true, manage: true };
    projectAgent.mockResolvedValueOnce({ lead: null });
    const { unmount } = render(<WebPanel device={device} />);
    await act(async () => undefined);
    const designate = screen.getByRole("button", { name: "Make Project Agent…" });
    expect(designate).toBeDisabled();
    expect(designate).not.toHaveAttribute("title");
    fireEvent.click(designate);
    expect(manageProjectAgent).not.toHaveBeenCalled();
    unmount();
    projectAgent.mockResolvedValueOnce({
      lead: {
        ...lead,
        workers: [
          {
            name: "api",
            sessionId: "codex-1",
            status: "running",
            stopEnabled: true,
            title: "Fix login",
            lastReportAt: null,
          },
        ],
      },
    });
    render(<WebPanel device={device} />);
    await act(async () => undefined);
    expect(screen.getByText("1 worker · 1 running")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pause delegation" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Project Agent actions" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(screen.queryByRole("spinbutton")).toBeNull();

    // Overflow menu on read-only device offers only Details and Open session.
    openWorkerMenu("api");
    expect(await screen.findByRole("menuitem", { name: "Details" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Open session" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Set role…" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Remove" })).toBeNull();

    // Whole-row click still opens the worker session.
    const row = document.querySelector<HTMLElement>('[data-worker-row="codex-1"]')!;
    fireEvent.click(row);
    expect(choose).toHaveBeenCalledWith("codex-1");
    expect(manageProjectAgent).not.toHaveBeenCalled();
  });

  it("disables the threshold and saving if permission is revoked while editing", async () => {
    projectAgent.mockResolvedValueOnce({ lead });
    const { rerender } = render(<WebPanel device={full} />);
    await act(async () => undefined);
    openLeadMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Change settings…" }));
    const stallThreshold = screen.getByRole("spinbutton", {
      name: "Model inactivity threshold (minutes)",
    });
    fireEvent.change(stallThreshold, { target: { value: "25" } });
    rerender(<WebPanel device={{ ...full, manage: false }} />);
    expect(
      screen.getByRole("spinbutton", { name: "Model inactivity threshold (minutes)" }),
    ).toBeDisabled();
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(manageProjectAgent).not.toHaveBeenCalled();
  });

  it("stops a worker's turn, lets one go and changes the settings, as the device may", async () => {
    const worker = {
      name: "api",
      sessionId: "codex-1",
      status: "running",
      stopEnabled: true,
      title: null,
      lastReportAt: null,
    };
    // May stop a turn, but neither let a worker go nor take the Project Agent over.
    const scope = { ...lead.scope, stallMinutes: 42 };
    projectAgent.mockResolvedValueOnce({ lead: { ...lead, workers: [worker] } });
    const { unmount } = render(<WebPanel device={{ accessMode: "full", send: true }} />);
    await act(async () => undefined);
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Project Agent actions" })).toBeNull();
    openWorkerMenu("api");
    expect(screen.queryByRole("menuitem", { name: "Remove" })).toBeNull();
    unmount();
    projectAgent.mockResolvedValueOnce({ lead: { ...lead, scope, workers: [worker] } });
    render(<WebPanel device={full} />);
    await act(async () => undefined);
    manageProjectAgent.mockResolvedValueOnce({ lead: { ...lead, workers: [worker] } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    });
    expect(manageProjectAgent).toHaveBeenLastCalledWith({
      operation: "stop-worker",
      worker: "codex-1",
      sessionId: "lead-1",
    });
    openWorkerMenu("api");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
    manageProjectAgent.mockResolvedValueOnce({ lead: { ...lead, scope } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    });
    expect(manageProjectAgent).toHaveBeenLastCalledWith({
      operation: "remove-worker",
      worker: "codex-1",
      sessionId: "lead-1",
    });
    openLeadMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Change settings…" }));
    expect(
      screen.queryByRole("checkbox", { name: "Let workers use Codex auto-review" }),
    ).toBeNull();
    const automaticTurns = screen.getByRole("spinbutton", {
      name: "Most automatic turns in a row",
    });
    expect(automaticTurns).toHaveValue(25);
    fireEvent.change(automaticTurns, { target: { value: "5" } });
    const stallThreshold = screen.getByRole("spinbutton", {
      name: "Model inactivity threshold (minutes)",
    });
    expect(stallThreshold).toBeEnabled();
    expect(stallThreshold).toHaveValue(42);
    fireEvent.change(stallThreshold, { target: { value: "26.9" } });
    manageProjectAgent.mockResolvedValueOnce({
      lead: { ...lead, scope: { ...scope, maxAutoTurns: 5, stallMinutes: 26 } },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(manageProjectAgent).toHaveBeenLastCalledWith({
      operation: "update",
      sessionId: "lead-1",
      scope: { approvals: [], answers: false, maxAutoTurns: 5, stallMinutes: 26 },
    });
    openLeadMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Change settings…" }));
    expect(
      screen.getByRole("spinbutton", { name: "Model inactivity threshold (minutes)" }),
    ).toHaveValue(26);
  });

  it("renders the resume button label centered without an empty spinner slot until busy", async () => {
    projectAgent.mockResolvedValue(guardedPause());
    render(<WebPanel device={full} />);
    const resume = await screen.findByRole("button", { name: "Resume delegation" });
    expect(resume).toHaveAttribute("aria-busy", "false");
    expect(resume.querySelector("[data-resume-spinner]")).toBeNull();

    let resolveResume!: (value: unknown) => void;
    manageProjectAgent.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveResume = resolve;
        }),
    );
    vi.useFakeTimers();
    try {
      fireEvent.click(resume);
      expect(resume).toHaveAttribute("aria-busy", "true");
      expect(resume.querySelector("[data-resume-spinner]")).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      expect(resume.querySelector("[data-resume-spinner]")).not.toBeNull();
      expect(screen.getByRole("button", { name: "Resume delegation" })).toBe(resume);
      await act(async () => {
        resolveResume(applied);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("gates Worker role editing on Web by Change settings permission and reconciles unknown outcomes without replaying", async () => {
    const worker = {
      name: "api",
      sessionId: "codex-1",
      status: "idle",
      title: "Implement panel",
      lastReportAt: null,
    };
    projectAgent.mockResolvedValueOnce(agent({ workers: [worker], roleChanges: [] }));
    const { unmount } = render(<WebPanel device={{ accessMode: "full", send: true }} />);
    await act(async () => undefined);
    openWorkerMenu("api");
    expect(screen.queryByRole("menuitem", { name: "Set role…" })).toBeNull();
    unmount();
    projectAgent.mockClear();

    projectAgent.mockResolvedValueOnce(agent({ workers: [worker], roleChanges: [] }));
    render(<WebPanel device={full} />);
    await act(async () => undefined);
    openWorkerMenu("api");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Set role…" }));
    fireEvent.click(screen.getByRole("button", { name: "QA Engineer" }));
    manageProjectAgent.mockRejectedValueOnce(
      new ApiError(500, "project_agent_failed", "unknown", "control-outcome-unconfirmed"),
    );
    projectAgent.mockResolvedValueOnce(agent({ workers: [worker], roleChanges: [] }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(manageProjectAgent).toHaveBeenCalledTimes(1);
    expect(projectAgent).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Outcome unconfirmed")).toBeInTheDocument();
  });

  it("renders only the release control in releaseOnly mode and hides panel without manage permission or when already released", async () => {
    const worker = {
      name: "api",
      sessionId: "codex-1",
      status: "idle",
      title: "Legacy Worker",
      lastReportAt: null,
    };
    // Without manage permission, releaseOnly renders nothing and skips reading.
    const noManage = render(<WebPanel device={{ accessMode: "full", send: true }} releaseOnly />);
    expect(screen.queryByRole("heading", { name: "Project Agent" })).not.toBeInTheDocument();
    expect(projectAgent).not.toHaveBeenCalled();
    noManage.unmount();

    // With manage permission on an existing Lead, only release is offered.
    projectAgent.mockResolvedValueOnce(agent({ paused: true, workers: [worker] }));
    render(<WebPanel device={full} releaseOnly />);
    const release = await screen.findByRole("button", { name: "Stop being a Project Agent" });
    expect(release).toBeVisible();
    expect(screen.queryByRole("button", { name: "Resume delegation" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Change settings…" })).toBeNull();
    expect(screen.queryByText("Legacy Worker")).toBeNull();
    manageProjectAgent.mockResolvedValueOnce({ lead: null });
    fireEvent.click(release);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop being a Project Agent" }));
    });
    expect(manageProjectAgent).toHaveBeenCalledExactlyOnceWith({
      operation: "release",
      sessionId: "lead-1",
    });
    expect(screen.queryByRole("heading", { name: "Project Agent" })).not.toBeInTheDocument();
  });

  it("formats compact relative times in all four locales", () => {
    const now = Date.parse("2026-12-07T14:00:00Z");
    const samples = [
      [
        "2026-12-07T13:59:35Z",
        { "zh-CN": "刚刚", "zh-Hant": "剛剛", "ja-JP": "たった今", "en-US": "now" },
      ],
      ["2026-12-07T13:57:00Z", { "zh-CN": "3m", "zh-Hant": "3m", "ja-JP": "3分", "en-US": "3m" }],
      ["2026-12-07T12:00:00Z", { "zh-CN": "2h", "zh-Hant": "2h", "ja-JP": "2時間", "en-US": "2h" }],
      ["2026-12-05T14:00:00Z", { "zh-CN": "2d", "zh-Hant": "2d", "ja-JP": "2日", "en-US": "2d" }],
    ] as const;
    for (const [iso, expected] of samples) {
      for (const [locale, text] of Object.entries(expected)) {
        expect(formatShortRelativeTime(locale, iso, now)).toBe(text);
      }
    }
    expect(formatShortRelativeTime("en-US", "invalid-date", now)).toBe("");
  });

  it("opens a Worker via Enter key, collapses empty subtitle to 1 line, and shows desktop 350ms hover details", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-07T14:00:00Z"));
      request.mockResolvedValueOnce(
        agent({
          workers: [
            {
              name: "worker-1",
              sessionId: "w-1",
              status: "running",
              stopEnabled: true,
              title: "Verify right panel",
              lastReportAt: "2026-12-07T13:55:00Z",
              role: { label: "Frontend", description: "Owns UI polish" },
              settings: {
                model: { id: "gpt-6.2", label: "gpt-6.2" },
                reasoningEffort: "high",
                speed: { id: "fast" },
              },
              eligibility: {
                executionSide: "external",
                availability: { available: true },
              },
            },
            {
              name: "worker-6",
              sessionId: "w-6",
              status: "idle",
              title: null,
              lastReportAt: null,
            },
          ],
        }),
      );
      render(<DesktopPanel sessions={[{ id: "w-1", agent: "codex" }]} />);
      await act(async () => undefined);

      // worker-6 has no subtitle and no report time -> collapses to 1 line with neutral default icon.
      const row6 = document.querySelector<HTMLElement>('[data-worker-row="w-6"]')!;
      expect(row6.querySelector('[data-worker-agent-icon="default"]')).not.toBeNull();
      expect(row6.querySelector("[data-worker-relative-time]")).toBeNull();
      fireEvent.keyDown(row6, { key: "Enter" });
      expect(choose).toHaveBeenCalledWith("w-6");

      // worker-1 shows catalog-resolved Agent mark and triggers solid hover card after 350ms.
      const row1 = document.querySelector<HTMLElement>('[data-worker-row="w-1"]')!;
      expect(row1.querySelector('[data-mock-agent-mark="codex"]')).not.toBeNull();
      fireEvent.mouseEnter(row1);
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(document.querySelector("[data-worker-hover-card]")).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(60);
      });
      const hoverCard = document.querySelector("[data-worker-hover-card]")!;
      expect(hoverCard).not.toBeNull();
      expect(hoverCard).toHaveTextContent("gpt-6.2 · High · Fast");
      expect(hoverCard).toHaveTextContent("External (Codex)");
      expect(hoverCard).toHaveTextContent("Owns UI polish");

      fireEvent.mouseLeave(row1);
      expect(document.querySelector("[data-worker-hover-card]")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits the Details menu item when a Worker has no supplementary details", async () => {
    request.mockResolvedValueOnce(
      agent({
        workers: [
          {
            name: "worker-empty",
            sessionId: "w-empty",
            status: "idle",
            title: null,
            lastReportAt: null,
          },
        ],
      }),
    );
    render(<DesktopPanel />);
    await act(async () => undefined);

    openWorkerMenu("worker-empty");
    expect(await screen.findByRole("menuitem", { name: "Open session" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Details" })).toBeNull();
    expect(screen.queryByText(/No additional details|暂无补充详情/)).not.toBeInTheDocument();
  });

  it("renders waiting-approval as awaiting approval and unknown Worker statuses as status unknown instead of idle", async () => {
    request.mockResolvedValueOnce(
      agent({
        workers: [
          {
            name: "ag-worker",
            sessionId: "ag-1",
            status: "waiting-approval",
            title: "Approve file patch",
            lastReportAt: null,
          },
          {
            name: "mystery-worker",
            sessionId: "m-1",
            status: "unexpected-host-state",
            title: null,
            lastReportAt: null,
          },
          {
            name: "idle-worker",
            sessionId: "i-1",
            status: "idle",
            title: null,
            lastReportAt: null,
          },
        ],
      }),
    );
    render(<DesktopPanel />);
    await act(async () => undefined);

    const agSlot = document.querySelector<HTMLElement>(
      '[data-worker-row="ag-1"] [data-worker-status-slot]',
    )!;
    expect(agSlot).toHaveTextContent("Waiting for your approval");
    expect(agSlot.querySelector('[data-worker-status-tone="waiting"]')).not.toBeNull();

    const mysterySlot = document.querySelector<HTMLElement>(
      '[data-worker-row="m-1"] [data-worker-status-slot]',
    )!;
    expect(mysterySlot).toHaveTextContent("Status unknown");
    expect(mysterySlot.querySelector('[data-worker-status-tone="unavailable"]')).not.toBeNull();

    const idleSlot = document.querySelector<HTMLElement>(
      '[data-worker-row="i-1"] [data-worker-status-slot]',
    )!;
    expect(idleSlot).toHaveTextContent("Idle");
  });

  it("keeps keyboard focus on the original control when the 350ms Worker hover card opens and closes", async () => {
    vi.useFakeTimers();
    try {
      request.mockResolvedValueOnce(
        agent({
          workers: [
            {
              name: "worker-1",
              sessionId: "w-1",
              status: "running",
              stopEnabled: true,
              title: "Verify hover focus preservation",
              lastReportAt: "2026-12-07T13:55:00Z",
              role: { label: "Frontend", description: "Owns UI polish" },
            },
          ],
        }),
      );
      render(<DesktopPanel sessions={[{ id: "w-1", agent: "codex" }]} />);
      await act(async () => undefined);

      const pauseButton = screen.getByRole("button", { name: "Pause delegation" });
      pauseButton.focus();
      expect(pauseButton).toHaveFocus();

      const row1 = document.querySelector<HTMLElement>('[data-worker-row="w-1"]')!;
      fireEvent.mouseEnter(row1);
      await act(async () => {
        vi.advanceTimersByTime(360);
      });
      await act(async () => {
        vi.advanceTimersByTime(50);
      });
      const hoverCard = document.querySelector("[data-worker-hover-card]");
      expect(hoverCard).not.toBeNull();
      expect(pauseButton).toHaveFocus();
      expect(hoverCard?.contains(document.activeElement)).toBe(false);

      fireEvent.mouseLeave(row1);
      await act(async () => {
        vi.advanceTimersByTime(50);
      });
      expect(document.querySelector("[data-worker-hover-card]")).toBeNull();
      expect(pauseButton).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["platform-dropdown", "shared-menu"] as const)(
    "styles disabled Set role… menu items with solid disabled foreground instead of opacity-50 (%s)",
    async (menuKind) => {
      request.mockResolvedValueOnce(
        agent({
          roleChanges: [],
          workers: [
            {
              name: "worker-1",
              sessionId: "w-1",
              status: "idle",
              title: "Task",
              lastReportAt: null,
            },
          ],
        }),
      );
      render(
        <DesktopPanel
          providerDisabled
          platformComponents={
            menuKind === "shared-menu"
              ? {
                  DropdownMenu: undefined,
                  DropdownMenuTrigger: undefined,
                  DropdownMenuContent: undefined,
                  DropdownMenuItem: undefined,
                  DropdownMenuSeparator: undefined,
                }
              : undefined
          }
        />,
      );
      await act(async () => undefined);

      openWorkerMenu("worker-1");
      const setRoleItem = await screen.findByRole("menuitem", { name: "Set role…" });
      expect(setRoleItem).toHaveAttribute("aria-disabled", "true");
      expect(setRoleItem.className).not.toContain("data-disabled:opacity-50");
      expect(setRoleItem.className).toContain("data-disabled:opacity-100");
      expect(setRoleItem.className).toContain("data-disabled:text-muted-foreground");
    },
  );
});
