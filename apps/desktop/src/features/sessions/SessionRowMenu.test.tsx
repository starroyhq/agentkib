// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@agentkib/web-client";
import { initializeI18n } from "@/core/i18n";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import type { ConversationSessionSummary } from "@/core/types";
import { sessionCopy, sessionReason } from "./conversation/session-copy";
import { SessionRowMenu } from "./SessionRowMenu";
import { SessionWorkerAssignmentDialog } from "./SessionWorkerAssignmentDialog";

const { client, claudeRequest, createConversationClient, getDesktop } = vi.hoisted(() => ({
  client: {
    sessionCapabilities: vi.fn(),
    access: vi.fn(),
    live: vi.fn(),
    sessionAction: vi.fn(),
    setSessionPinned: vi.fn(),
  },
  claudeRequest: vi.fn(),
  createConversationClient: vi.fn(),
  getDesktop: vi.fn(),
}));
vi.mock("@/core/conversation-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/conversation-bridge")>()),
  createDesktopConversationClient: createConversationClient,
}));
vi.mock("@/core/desktop", () => ({
  desktopApi: getDesktop,
}));
const copy = sessionCopy["en-US"];
const summary = (agent: string, archived = false) =>
  ({
    id: "session",
    agent,
    title: "Synthetic session",
    workspace_id: "workspace",
    archived,
    sidechain: false,
    availability: "readable",
  }) as ConversationSessionSummary;
const features = (value: Record<string, { available: boolean; reason?: string }>) =>
  client.sessionCapabilities.mockResolvedValue({ sessionId: "session", features: value });

beforeAll(() => initializeI18n("en-US"));
beforeEach(() => {
  for (const mock of Object.values(client)) mock.mockReset();
  claudeRequest.mockReset();
  getDesktop.mockReset().mockReturnValue({ claude: { request: claudeRequest } });
  createConversationClient.mockReset().mockReturnValue(client);
  client.access.mockResolvedValue({ status: "approved", bootId: "boot", csrfToken: "" });
  client.live.mockResolvedValue({ sessionId: "session", revision: 7, status: "idle" });
  client.sessionAction.mockResolvedValue({ accepted: true });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function open(session: ConversationSessionSummary, handlers = {}) {
  render(
    <AppDialogProvider>
      <SessionRowMenu session={session} {...handlers} />
    </AppDialogProvider>,
  );
  const trigger = screen.getByRole("button", { name: copy.rowMenu });
  expect(trigger).toHaveAccessibleDescription(session.title!);
  fireEvent.click(trigger);
}

describe("a session row's menu on the desktop", () => {
  it.each(["codex", "claude-code", "deepseek-harness"])(
    "keeps registered %s actions visible while the provider capability is unresolved",
    async (agent) => {
      const pending = deferred<{ features: Record<string, { available: boolean }> }>();
      client.sessionCapabilities.mockReturnValue(pending.promise);
      open(summary(agent), { sidebar: {} });
      const rename = screen.getByRole("menuitem", { name: copy.rename });
      expect(rename).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByRole("menuitem", { name: `${copy.fork}…` })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      await act(async () => pending.resolve({ features: { rename: { available: true } } }));
      expect(rename).not.toHaveAttribute("aria-disabled");
      fireEvent.keyDown(rename, { key: "r" });
      expect(screen.getByRole("dialog", { name: copy.rename })).toBeVisible();
    },
  );

  it("keeps registered management items disabled when the capability read fails", async () => {
    const pending = deferred<never>();
    client.sessionCapabilities.mockReturnValue(pending.promise);
    open(summary("codex"), { sidebar: {} });
    await act(async () => pending.reject(new Error("unavailable")));
    for (const name of [copy.rename, `${copy.fork}…`, copy.archive, copy.delete]) {
      expect(screen.getByRole("menuitem", { name })).toHaveAttribute("aria-disabled", "true");
    }
  });

  it("opens the existing session actions for a supported fork without dispatching it", async () => {
    features({ fork: { available: true } });
    const onOpenFork = vi.fn();
    open(summary("codex"), { sidebar: { onOpenFork } });
    await act(async () => {
      await client.sessionCapabilities.mock.results.at(-1)?.value;
    });
    fireEvent.click(screen.getByRole("menuitem", { name: `${copy.fork}…` }));
    expect(onOpenFork).toHaveBeenCalledOnce();
    expect(client.sessionAction).not.toHaveBeenCalled();
  });

  describe("with a new desktop conversation client", () => {
    const request = vi.fn();

    beforeEach(async () => {
      const { createDesktopConversationClient } = await vi.importActual<
        typeof import("@/core/conversation-bridge")
      >("@/core/conversation-bridge");
      createConversationClient.mockImplementation(createDesktopConversationClient);
      request.mockReset();
      vi.stubGlobal("desktopConversation", { request });
    });

    it.each([
      [false, "Pin session"],
      [true, "Unpin session"],
    ] as const)("updates a DSH row (initially pinned: %s)", async (pinned, label) => {
      const onChanged = vi.fn();
      request
        .mockResolvedValueOnce({
          status: 200,
          body: { status: "approved", csrfToken: "desktop-local", protocolVersion: 2 },
        })
        .mockResolvedValueOnce({ status: 200, body: { pinned: !pinned } });
      open({ ...summary("dsh"), pinned, pinningAvailable: true }, { onChanged, pinOnly: true });

      fireEvent.click(screen.getByRole("menuitem", { name: label }));

      await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
      expect(request.mock.calls).toEqual([
        ["access", undefined],
        ["session-pin", { sessionId: "session", pinned: !pinned }],
      ]);
    });

    it.each([
      ["approved", 1],
      ["ended", 2],
    ] as const)("refuses to pin with access %s on protocol %s", async (status, protocolVersion) => {
      const onChanged = vi.fn();
      request.mockResolvedValue({
        status: 200,
        body: { status, csrfToken: "desktop-local", protocolVersion },
      });
      open(
        { ...summary("dsh"), pinned: false, pinningAvailable: true },
        { onChanged, pinOnly: true },
      );

      fireEvent.click(screen.getByRole("menuitem", { name: "Pin session" }));

      expect(await screen.findByRole("alert")).toBeInTheDocument();
      expect(request).toHaveBeenCalledExactlyOnceWith("access", undefined);
      expect(onChanged).not.toHaveBeenCalled();
    });
  });

  it("pins sessions without requesting provider management capabilities for a pin-only row", async () => {
    const onChanged = vi.fn();
    client.setSessionPinned.mockResolvedValue({ pinned: true });
    open(
      { ...summary("opencode"), pinned: false, pinningAvailable: true },
      { onChanged, pinOnly: true },
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Pin session" }));
    expect(client.setSessionPinned).toHaveBeenCalledExactlyOnceWith("session", true);
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(client.sessionCapabilities).not.toHaveBeenCalled();
  });

  it("unpins an existing pin and refreshes the same catalog", async () => {
    const onChanged = vi.fn();
    client.setSessionPinned.mockResolvedValue({ pinned: false });
    open(
      { ...summary("codex"), pinned: true, pinningAvailable: true },
      { onChanged, pinOnly: true },
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Unpin session" }));
    expect(client.setSessionPinned).toHaveBeenCalledExactlyOnceWith("session", false);
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
  });

  it("keeps old-host menus unchanged and cannot mutate a paired host's cached pin", () => {
    features({});
    open(summary("codex"));
    expect(screen.getByRole("menuitem", { name: copy.rename })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /pin session/i })).not.toBeInTheDocument();
    cleanup();
    open(
      { ...summary("codex"), pinned: false, pinningAvailable: true },
      { canPin: false, pinOnly: true },
    );
    const pin = screen.getByRole("menuitem", { name: "Pin session" });
    expect(pin).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(pin);
    expect(client.setSessionPinned).not.toHaveBeenCalled();
  });

  it("reports a failed pin and leaves the catalog unchanged", async () => {
    const onChanged = vi.fn();
    client.setSessionPinned.mockRejectedValue(new Error("provider unavailable"));
    open(
      { ...summary("codex"), pinned: false, pinningAvailable: true },
      { onChanged, pinOnly: true },
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Pin session" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't change the session's pin status.",
    );
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("keeps an unavailable pin action disabled on a host that advertises it", () => {
    features({});
    open({ ...summary("codex"), pinned: true, pinningAvailable: false });
    const unpin = screen.getByRole("menuitem", { name: "Unpin session" });
    expect(unpin).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(unpin);
    expect(client.setSessionPinned).not.toHaveBeenCalled();
  });

  it.each([
    ["devin", "antigravity"],
    ["antigravity", "devin"],
  ] as const)("offers %s as a lead with a %s Worker", async (leadAgent, workerAgent) => {
    features({});
    const session = { ...summary(leadAgent), id: "lead" };
    const sessions = [
      session,
      { ...summary(workerAgent), id: "worker", title: "ACP Worker" },
      { ...summary(workerAgent), id: "busy", title: "Assigned Worker" },
      { ...summary("unknown"), id: "unsupported", title: "Unsupported Worker" },
    ];
    claudeRequest.mockResolvedValue({
      capable: true,
      remaining: 2,
      candidates: [
        { sessionId: "worker", reason: null },
        { sessionId: "busy", reason: "session-is-a-worker" },
      ],
    });
    open(session, { sessions });
    const assignWorkers = await screen.findByRole("menuitem", { name: "Assign Workers" });
    await waitFor(() => expect(assignWorkers).not.toHaveAttribute("aria-disabled"));
    fireEvent.click(assignWorkers);
    const worker = await screen.findByRole("button", { name: "ACP Worker" });
    expect(worker).toBeEnabled();
    expect(screen.getByRole("button", { name: "Assigned Worker" })).toBeDisabled();
    expect(claudeRequest).toHaveBeenCalledExactlyOnceWith({
      operation: "lead-assignment-options",
      sessionId: "lead",
      candidateIds: ["busy", "worker"],
    });
    fireEvent.click(worker);
    fireEvent.click(screen.getByRole("button", { name: "Assign" }));
    await waitFor(() =>
      expect(claudeRequest).toHaveBeenLastCalledWith({
        operation: "lead-assign-workers",
        sessionId: "lead",
        workers: ["worker"],
      }),
    );
  });

  it("keeps the registered assignment action disabled for an archived session", async () => {
    features({});
    open(summary("antigravity", true));
    const assign = await screen.findByRole("menuitem", { name: "Assign Workers" });
    expect(assign).toHaveAttribute("aria-disabled", "true");
    expect(assign).not.toHaveAttribute("title");
    fireEvent.click(assign);
    expect(claudeRequest).not.toHaveBeenCalled();
  });

  it("keeps assignment unavailable for a disabled Antigravity lead or Worker", async () => {
    client.sessionCapabilities.mockResolvedValue({
      sessionId: "session",
      reason: "antigravity-acp-disabled",
      features: {},
    });
    open(summary("antigravity"));
    const assignWorkers = screen.getByRole("menuitem", { name: "Assign Workers" });
    await act(async () => {});
    expect(assignWorkers).toHaveAttribute("aria-disabled", "true");
    expect(assignWorkers).not.toHaveAttribute("title");
    fireEvent.click(assignWorkers);
    expect(claudeRequest).not.toHaveBeenCalled();

    cleanup();
    features({});
    const lead = { ...summary("devin"), id: "lead" };
    claudeRequest.mockResolvedValue({
      capable: true,
      remaining: 1,
      candidates: [{ sessionId: "session", reason: "worker-agent-unsupported" }],
    });
    open(lead, { sessions: [lead, summary("antigravity")] });
    fireEvent.click(screen.getByRole("menuitem", { name: "Assign Workers" }));
    const worker = await screen.findByRole("button", { name: "Synthetic session" });
    expect(worker).toBeDisabled();
    fireEvent.click(worker);
    expect(screen.getByRole("button", { name: "Assign" })).toBeDisabled();
    expect(claudeRequest).toHaveBeenCalledTimes(1);
  });

  it("names an untitled session as its row does", () => {
    render(
      <AppDialogProvider>
        <SessionRowMenu session={{ ...summary("codex"), title: undefined }} />
      </AppDialogProvider>,
    );
    expect(screen.getByRole("button", { name: copy.rowMenu })).toHaveAccessibleDescription(
      "Untitled session",
    );
  });
  it("deletes only after the destructive confirmation, against the current revision", async () => {
    features({ rename: { available: true }, delete: { available: true } });
    const onDeleted = vi.fn();
    open(summary("codex"), { onDeleted });
    await act(async () => {
      await client.sessionCapabilities.mock.results.at(-1)?.value;
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: copy.delete }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(copy.deleteCodexDetail);
    expect(client.sessionAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: copy.deleteConfirm }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledOnce());
    expect(client.sessionAction).toHaveBeenCalledExactlyOnceWith(
      "delete",
      expect.objectContaining({ sessionId: "session", bootId: "boot", expectedRevision: 7 }),
      "codex",
    );
  });

  it("does nothing when the confirmation is cancelled", async () => {
    features({ delete: { available: true } });
    open(summary("claude-code"));
    await act(async () => {
      await client.sessionCapabilities.mock.results.at(-1)?.value;
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: copy.delete }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(copy.deleteClaudeDetail);
    fireEvent.click(screen.getByRole("button", { name: copy.cancel }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(client.sessionAction).not.toHaveBeenCalled();
  });

  it("offers archive for registered providers such as Codex", async () => {
    features({ rename: { available: true }, archive: { available: true } });
    const onChanged = vi.fn();
    open(summary("codex"), { onChanged });
    await act(async () => {
      await client.sessionCapabilities.mock.results.at(-1)?.value;
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: copy.archive }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(client.sessionAction).toHaveBeenCalledWith(
      "archive",
      expect.objectContaining({ sessionId: "session" }),
      "codex",
    );
    cleanup();
    features({ rename: { available: true }, delete: { available: true } });
    open(summary("claude-code"));
    await screen.findByRole("menuitem", { name: copy.delete });
    expect(screen.queryByRole("menuitem", { name: copy.archive })).not.toBeInTheDocument();
  });

  it("keeps the typed name in the rename dialog after failure and retries there", async () => {
    features({ rename: { available: true } });
    client.sessionAction.mockRejectedValueOnce(
      new ApiError(409, "follower-operation-unverified", "not-dispatched"),
    );
    const onChanged = vi.fn();
    open(summary("codex"), { onChanged });
    await act(async () => {
      await client.sessionCapabilities.mock.results.at(-1)?.value;
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: copy.rename }));
    const dialog = await screen.findByRole("dialog", { name: copy.rename });
    const input = within(dialog).getByRole("textbox", { name: copy.name });
    const save = within(dialog).getByRole("button", { name: copy.rename });
    fireEvent.change(input, { target: { value: "  Renamed  " } });
    fireEvent.click(save);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      sessionReason("en-US", "follower-operation-unverified").text,
    );
    expect(input).toHaveValue("  Renamed  ");
    expect(onChanged).not.toHaveBeenCalled();
    expect(client.sessionAction).toHaveBeenCalledExactlyOnceWith(
      "rename",
      expect.objectContaining({ name: "Renamed" }),
      "codex",
    );
    fireEvent.click(save);
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(screen.queryByRole("dialog", { name: copy.rename })).not.toBeInTheDocument();
  });

  it.each([
    ["codex", ["rename", "archive", "delete"]],
    ["claude-code", ["rename", "delete"]],
    ["deepseek-harness", ["rename", "archive"]],
  ] as const)("shows only disabled action labels for %s", (agent, actions) => {
    features(
      Object.fromEntries(
        actions.map((action) => [
          action,
          { available: false, reason: "follower-operation-unverified" },
        ]),
      ),
    );
    open(summary(agent));
    const items = actions.map((action) => screen.getByRole("menuitem", { name: copy[action] }));
    for (const item of items) {
      expect(item).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(item);
    }
    expect(screen.queryByText(copy.deleteOwnerBusy)).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(client.sessionAction).not.toHaveBeenCalled();
  });

  it("keeps the destructive confirmation open on failure and retries there", async () => {
    features({ delete: { available: true } });
    client.sessionAction.mockRejectedValueOnce(
      new ApiError(409, "claude-desktop-session", "not-dispatched"),
    );
    const onDeleted = vi.fn();
    open(summary("claude-code"), { onDeleted });
    await act(async () => {
      await client.sessionCapabilities.mock.results.at(-1)?.value;
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: copy.delete }));
    const dialog = await screen.findByRole("alertdialog");
    const confirm = within(dialog).getByRole("button", { name: copy.deleteConfirm });
    fireEvent.click(confirm);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      sessionReason("en-US", "claude-desktop-session").text,
    );
    expect(onDeleted).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    await waitFor(() => expect(onDeleted).toHaveBeenCalledOnce());
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("shows pending Project Agent reports in the sidebar delete confirmation", async () => {
    features({ delete: { available: true } });
    open({
      ...summary("claude-code"),
      orchestration: { role: "lead", workers: 0, reports: 2, paused: false },
    });
    await act(async () => {
      await client.sessionCapabilities.mock.results.at(-1)?.value;
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: copy.delete }));
    const dialog = await screen.findByRole("alertdialog");
    const consequence =
      "This also stops it from being a Project Agent, and 2 pending reports are discarded.";
    expect(within(dialog).getByText(consequence)).toBeVisible();
    expect(dialog).toHaveAccessibleDescription(`${copy.deleteClaudeDetail} ${consequence}`);
    expect(
      within(dialog)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual([copy.cancel, copy.deleteConfirm]);
    expect(client.sessionAction).not.toHaveBeenCalled();
  });

  it("is not offered for agents AgentKib does not manage", () => {
    render(
      <AppDialogProvider>
        <SessionRowMenu session={summary("opencode")} />
      </AppDialogProvider>,
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("confirms only the Worker that needs workspace resume before assigning the entire selection", async () => {
    const user = userEvent.setup();
    const session = { ...summary("claude-code"), id: "lead" };
    const sessions = [
      session,
      { ...summary("codex"), id: "resume", title: "Resume Worker" },
      { ...summary("codex"), id: "ordinary", title: "Ordinary Worker" },
    ];
    const intent = {
      operation: "lead-assign-workers",
      sessionId: "lead",
      workers: ["resume", "ordinary"],
    };
    claudeRequest.mockImplementation(async ({ operation, sessionId }) => {
      if (operation === "lead-assignment-options")
        return {
          capable: true,
          remaining: 2,
          candidates: [
            { sessionId: "resume", reason: "native-policy-sandbox-slash-tmp-mismatch" },
            { sessionId: "ordinary", reason: null },
          ],
        };
      if (operation === "codex-workspace-resume-preview")
        return {
          sessionId,
          ticket: "synthetic-ticket",
          expiresAt: Date.now() + 120_000,
          restriction: "workspace-only",
        };
      return { capable: true };
    });
    const onClose = vi.fn();
    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog session={session} sessions={sessions} onClose={onClose} />
      </AppDialogProvider>,
    );
    await user.click(await screen.findByRole("button", { name: "Resume Worker" }));
    await user.click(screen.getByRole("button", { name: "Ordinary Worker" }));
    const assign = screen.getByRole("button", { name: "Assign" });
    await user.click(assign);
    let dialog = await screen.findByRole("alertdialog", { name: "Resume in workspace" });
    expect(dialog).toHaveTextContent("Resume Worker");
    expect(dialog).not.toHaveTextContent("Ordinary Worker");
    expect(claudeRequest).toHaveBeenCalledWith({
      operation: "codex-workspace-resume-preview",
      sessionId: "resume",
      intent,
    });
    expect(claudeRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "lead-assign-workers" }),
    );
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.click(assign);
    dialog = await screen.findByRole("alertdialog", { name: "Resume in workspace" });
    await user.click(within(dialog).getByRole("button", { name: "Resume in workspace" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(
      claudeRequest.mock.calls.filter(([call]) => call.operation === "lead-assign-workers"),
    ).toEqual([[{ ...intent, workspaceResumeTickets: { resume: "synthetic-ticket" } }]]);
  });

  it("assigns existing Workers from the row and shows only a short inline status word for unavailable candidates", async () => {
    const user = userEvent.setup();
    const session = { ...summary("claude-code"), id: "lead" };
    const sessions = [
      session,
      { ...summary("codex"), id: "available", title: "Available Worker" },
      { ...summary("codex"), id: "coordinator", title: "Project coordinator" },
      { ...summary("deepseek-harness"), id: "occupied", title: "Existing Worker" },
      { ...summary("codex", true), id: "archived" },
      { ...summary("codex"), id: "sidechain", sidechain: true },
      { ...summary("codex"), id: "metadata-only", availability: "metadata-only" as const },
      {
        ...summary("codex"),
        id: "remote",
        remote: {
          host_id: "host",
          host_name: "Remote host",
          original_id: "remote",
          online: true,
          last_synced_at: "",
        },
      },
    ];
    claudeRequest
      .mockResolvedValueOnce({
        capable: true,
        remaining: 10,
        eligibility: {
          executionSide: "agentkib",
          availability: { available: true },
          toolsReady: true,
        },
        candidates: [
          {
            sessionId: "available",
            reason: null,
            eligibility: {
              executionSide: "agentkib",
              actions: { send: true, stop: true },
              availability: { available: true },
            },
          },
          { sessionId: "coordinator", reason: "session-is-a-project-agent" },
          { sessionId: "occupied", reason: "session-is-a-worker" },
          { sessionId: "missing", reason: "session-is-a-worker" },
        ],
      })
      .mockResolvedValueOnce({ lead: { sessionId: "lead" } });
    features({});
    const onChanged = vi.fn();
    open(session, { sessions, onChanged });
    await user.click(await screen.findByRole("menuitem", { name: "Assign Workers" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Assign Workers to “Synthetic session”",
    });
    const eligible = await within(dialog).findByRole("button", { name: "Available Worker" });
    const otherLead = within(dialog).getByRole("button", { name: "Project coordinator" });
    const existingWorker = within(dialog).getByRole("button", { name: "Existing Worker" });
    expect(within(dialog).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Untitled session")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Codex")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("DeepSeek Harness")).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/Worker slots? remaining/)).not.toBeInTheDocument();
    expect(
      within(dialog).queryByText("More than 10 Workers may affect computer performance"),
    ).not.toBeInTheDocument();
    expect(dialog.querySelector("[data-lead-tools-ready]")).toBeNull();
    expect(otherLead).toBeDisabled();
    expect(existingWorker).toBeDisabled();
    expect(within(otherLead).getByText("Already Project Agent")).toBeVisible();
    expect(within(existingWorker).getByText("Already assigned")).toBeVisible();
    expect(otherLead).not.toHaveAttribute("aria-description");
    expect(otherLead).not.toHaveAttribute("title");
    await user.hover(within(dialog).getByText("Project coordinator"));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    act(() => eligible.focus());
    await user.keyboard(" ");
    expect(eligible).toHaveAttribute("aria-pressed", "true");
    expect(within(dialog).queryByText(/Worker slots? remaining/)).not.toBeInTheDocument();
    expect(
      within(dialog).queryByText("More than 10 Workers may affect computer performance"),
    ).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    expect(claudeRequest.mock.calls).toEqual([
      [
        {
          operation: "lead-assignment-options",
          sessionId: "lead",
          candidateIds: ["available", "coordinator", "occupied"],
        },
      ],
      [{ operation: "lead-assign-workers", sessionId: "lead", workers: ["available"] }],
    ]);
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
  });

  it.each(["devin-workspace-untrusted", "devin-workspace-trust-unverified"] as const)(
    "shows a blocked Devin Worker as not controllable for %s",
    async (reason) => {
      const user = userEvent.setup();
      const lead = { ...summary("claude-code"), id: "lead" };
      const worker = { ...summary("devin"), id: "worker", title: "Devin Worker" };
      claudeRequest.mockResolvedValueOnce({
        capable: true,
        remaining: 1,
        candidates: [
          {
            sessionId: worker.id,
            reason,
            eligibility: {
              executionSide: "agentkib",
              actions: { send: false },
              availability: { available: false, reason },
            },
          },
        ],
      });
      features({});
      open(lead, { sessions: [lead, worker] });
      await user.click(await screen.findByRole("menuitem", { name: "Assign Workers" }));
      const candidate = await screen.findByRole("button", { name: worker.title });
      expect(candidate).toBeDisabled();
      expect(within(candidate).getByText("Not controllable")).toBeVisible();
    },
  );

  it.each([
    ["lead-claude-terminal-disconnected", "Disconnected"],
    ["delegation-paused", "Paused"],
    [undefined, "Not controllable"],
  ])(
    "shows short lead status for %s without disabled tooltips and offers recovery only when applicable",
    async (reason, expectedStatus) => {
      const user = userEvent.setup();
      const session = { ...summary("claude-code"), id: "lead" };
      const sessions = [
        session,
        { ...summary("codex"), id: "available", title: "Available Worker" },
        { ...summary("codex"), id: "coordinator", title: "Project coordinator" },
      ];
      claudeRequest.mockResolvedValueOnce({
        capable: false,
        remaining: 0,
        reason,
        eligibility: {
          executionSide: "terminal",
          availability: {
            available: false,
            reason: reason ?? "lead-not-controllable",
          },
          toolsReady: null,
        },
        candidates: [
          {
            sessionId: "available",
            reason: null,
            eligibility: {
              executionSide: "agentkib",
              actions: { send: true },
              availability: { available: true },
            },
          },
          { sessionId: "coordinator", reason: "session-is-a-project-agent" },
        ],
      });
      const onConnectTerminal = vi.fn();
      features({});
      open(session, { sessions, onConnectTerminal });
      await user.click(await screen.findByRole("menuitem", { name: "Assign Workers" }));
      const dialog = await screen.findByRole("dialog");
      const candidate = await within(dialog).findByRole("button", { name: "Available Worker" });
      expect(candidate).toBeDisabled();
      expect(candidate).not.toHaveAttribute("aria-description");
      expect(within(dialog).getByText(expectedStatus)).toBeVisible();
      expect(dialog.querySelector("[data-lead-tools-ready]")).toBeNull();
      expect(within(dialog).getByRole("button", { name: "Assign" })).toBeDisabled();
      const coordinatorBtn = await within(dialog).findByRole("button", {
        name: "Project coordinator",
      });
      expect(within(coordinatorBtn).getByText("Already Project Agent")).toBeVisible();
      await user.hover(within(dialog).getByText("Available Worker"));
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
      const connect = within(dialog).queryByRole("button", {
        name: /^Connect terminal$/i,
      });
      if (reason === "lead-claude-terminal-disconnected") {
        expect(connect).toBeEnabled();
        await user.click(connect!);
        expect(onConnectTerminal).toHaveBeenCalledOnce();
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      } else {
        expect(connect).not.toBeInTheDocument();
        expect(onConnectTerminal).not.toHaveBeenCalled();
      }
    },
  );

  it("renders candidate eligibility status words and extracts [reason=...] failures with recovery buttons", async () => {
    const user = userEvent.setup();
    const session = { ...summary("codex"), id: "lead", title: "Codex Lead" };
    const sessions = [
      session,
      { ...summary("claude-code"), id: "w-term", title: "Terminal Claude" },
      { ...summary("devin"), id: "w-devin", title: "Devin Worker" },
      { ...summary("codex"), id: "w-busy", title: "Busy Codex" },
      { ...summary("antigravity"), id: "w-off", title: "Disabled AG" },
      { ...summary("codex"), id: "w-ok", title: "Ready Codex" },
    ];
    claudeRequest
      .mockResolvedValueOnce({
        capable: true,
        remaining: 4,
        eligibility: {
          executionSide: "agentkib",
          availability: { available: true },
          toolsReady: false,
        },
        candidates: [
          {
            sessionId: "w-term",
            reason: "worker-terminal-disconnected",
            eligibility: {
              executionSide: "terminal",
              actions: {},
              availability: { available: false, reason: "worker-terminal-disconnected" },
            },
          },
          {
            sessionId: "w-devin",
            reason: "devin-login-required",
            eligibility: {
              executionSide: "agentkib",
              actions: {},
              availability: { available: false, reason: "devin-login-required" },
            },
          },
          {
            sessionId: "w-busy",
            reason: "codex-owner-busy",
            eligibility: {
              executionSide: "external",
              actions: {},
              availability: { available: false, reason: "codex-owner-busy" },
            },
          },
          {
            sessionId: "w-off",
            reason: "antigravity-acp-disabled",
            eligibility: {
              executionSide: null,
              actions: {},
              availability: { available: false, reason: "antigravity-acp-disabled" },
            },
          },
          {
            sessionId: "w-ok",
            reason: null,
            eligibility: {
              executionSide: "agentkib",
              actions: { send: true, stop: true },
              availability: { available: true },
            },
          },
        ],
      })
      .mockRejectedValueOnce(
        new Error("AgentKib command failed: worker-unavailable [reason=worker-assignment-changed]"),
      )
      .mockResolvedValueOnce({
        capable: true,
        remaining: 4,
        candidates: [{ sessionId: "w-ok", reason: null }],
      })
      .mockRejectedValueOnce(new Error("unexpected-unregistered-code"))
      .mockResolvedValueOnce({
        capable: true,
        remaining: 4,
        candidates: [{ sessionId: "w-ok", reason: null }],
      });

    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog session={session} sessions={sessions} onClose={() => {}} />
      </AppDialogProvider>,
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Tools not ready")).toBeVisible();
    expect(
      within(within(dialog).getByRole("button", { name: "Terminal Claude" })).getByText(
        "Disconnected",
      ),
    ).toBeVisible();
    expect(
      within(within(dialog).getByRole("button", { name: "Devin Worker" })).getByText(
        "Not signed in",
      ),
    ).toBeVisible();
    expect(
      within(within(dialog).getByRole("button", { name: "Busy Codex" })).getByText("In use"),
    ).toBeVisible();
    expect(
      within(within(dialog).getByRole("button", { name: "Disabled AG" })).getByText("View only"),
    ).toBeVisible();

    await user.click(within(dialog).getByRole("button", { name: "Ready Codex" }));
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("Assignment changed");
    expect(within(alert).getByRole("button", { name: "Refresh" })).toBeEnabled();

    await user.click(within(dialog).getByRole("button", { name: "Ready Codex" }));
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Action did not complete");
  });

  it("requests eligibility once in Strict Mode and uses updated directory titles locally", async () => {
    const user = userEvent.setup();
    const session = { ...summary("codex"), id: "lead" };
    const worker = { ...summary("codex"), id: "worker", title: "Original title" };
    claudeRequest.mockImplementation(async ({ candidateIds }: { candidateIds: string[] }) => ({
      capable: true,
      remaining: 10,
      candidates: candidateIds.map((sessionId) => ({ sessionId, reason: null })),
    }));
    const content = (sessions: ConversationSessionSummary[]) => (
      <StrictMode>
        <AppDialogProvider>
          <SessionWorkerAssignmentDialog session={session} sessions={sessions} onClose={() => {}} />
        </AppDialogProvider>
      </StrictMode>
    );
    const { rerender } = render(content([session, worker]));
    await user.click(await screen.findByRole("button", { name: "Original title" }));
    rerender(content([{ ...worker, title: "Updated title" }, session]));
    expect(screen.getByRole("button", { name: "Updated title" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(claudeRequest).toHaveBeenCalledTimes(1);
    rerender(content([session]));
    expect(screen.getByRole("button", { name: "Assign" })).toBeDisabled();
    expect(await screen.findByText("There are no other sessions in this project.")).toBeVisible();
    expect(claudeRequest).toHaveBeenLastCalledWith({
      operation: "lead-assignment-options",
      sessionId: "lead",
      candidateIds: [],
    });
  });

  it("shows known candidates and footer before assignment eligibility returns", async () => {
    const close = vi.fn();
    type Options = {
      capable: boolean;
      remaining: number;
      candidates: { sessionId: string; reason: null }[];
    };
    let resolve!: (options: Options) => void;
    claudeRequest.mockReturnValue(new Promise<Options>((done) => (resolve = done)));
    const session = { ...summary("claude-code"), id: "lead" };
    const worker = { ...summary("codex"), id: "worker", title: "Ready Worker" };
    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog session={session} sessions={[worker]} onClose={close} />
      </AppDialogProvider>,
    );
    const dialog = within(screen.getByRole("dialog"));
    const row = dialog.getByRole("button", { name: worker.title });
    const assign = dialog.getByRole("button", { name: "Assign" });
    const cancel = dialog.getByRole("button", { name: "Cancel" });
    expect(row).toBeDisabled();
    expect(assign).toBeDisabled();
    expect(cancel).toBeEnabled();
    expect(dialog.queryByText("Loading…")).not.toBeInTheDocument();
    await act(async () => {
      resolve({
        capable: true,
        remaining: 1,
        candidates: [{ sessionId: worker.id, reason: null }],
      });
    });
    expect(dialog.getByRole("button", { name: worker.title })).toBe(row);
    expect(row).toBeEnabled();
    fireEvent.click(row);
    expect(assign).toBeEnabled();
  });

  it("reuses the last qualification on reopen and replaces it with the new result", async () => {
    const session = { ...summary("codex"), id: "lead" };
    const worker = { ...summary("codex"), id: "worker", title: "Original title" };
    const unavailable = { ...summary("codex"), id: "unavailable", title: "Occupied Worker" };
    const removed = { ...summary("codex"), id: "removed", title: "Removed Worker" };
    const added = { ...summary("codex"), id: "new", title: "New Worker" };
    const options = {
      capable: true,
      remaining: 1,
      candidates: [
        { sessionId: worker.id, reason: null },
        { sessionId: unavailable.id, reason: "session-is-a-worker" },
        { sessionId: removed.id, reason: null },
      ],
    };
    const refresh = deferred<typeof options>();
    claudeRequest.mockResolvedValueOnce(options).mockReturnValueOnce(refresh.promise);
    const dialog = (sessions: ConversationSessionSummary[]) => (
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog session={session} sessions={sessions} onClose={() => {}} />
      </AppDialogProvider>
    );
    const first = render(dialog([worker, unavailable, removed]));
    await waitFor(() => expect(screen.getByRole("button", { name: worker.title })).toBeEnabled());
    first.unmount();
    render(dialog([{ ...worker, title: "Current title" }, unavailable, added]));

    const cached = screen.getByRole("button", { name: "Current title" });
    expect(cached).toBeEnabled();
    const unavailableRow = screen.getByRole("button", { name: unavailable.title });
    expect(unavailableRow).toBeDisabled();
    expect(within(unavailableRow).getByText("Already assigned")).toBeVisible();
    expect(screen.getByRole("button", { name: added.title })).toBeDisabled();
    expect(screen.queryByRole("button", { name: removed.title })).not.toBeInTheDocument();
    expect(claudeRequest).toHaveBeenCalledTimes(2);
    fireEvent.click(cached);
    expect(screen.getByRole("button", { name: "Assign" })).toBeEnabled();

    await act(async () => {
      refresh.resolve({
        ...options,
        candidates: [
          { sessionId: worker.id, reason: "session-is-a-worker" },
          { sessionId: unavailable.id, reason: "session-is-a-worker" },
          { sessionId: added.id, reason: null },
        ],
      });
    });
    expect(cached).toBeDisabled();
    expect(cached).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: added.title })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Assign" })).toBeDisabled();
  });

  it("does not reuse qualification or selection for a different lead or workspace", async () => {
    const session = { ...summary("codex"), id: "lead" };
    const worker = { ...summary("codex"), id: "worker", title: "Ready Worker" };
    claudeRequest
      .mockResolvedValueOnce({
        capable: true,
        remaining: 1,
        candidates: [{ sessionId: worker.id, reason: null }],
      })
      .mockReturnValue(deferred<never>().promise);
    const dialog = (lead: ConversationSessionSummary) => (
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog session={lead} sessions={[worker]} onClose={() => {}} />
      </AppDialogProvider>
    );
    const { rerender } = render(dialog(session));
    await waitFor(() => expect(screen.getByRole("button", { name: worker.title })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: worker.title }));
    expect(screen.getByRole("button", { name: "Assign" })).toBeEnabled();

    rerender(dialog({ ...session, workspace_id: "other-workspace" }));
    expect(screen.getByRole("button", { name: worker.title })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Assign" })).toBeDisabled();
    rerender(dialog({ ...session, id: "other-lead" }));
    expect(screen.getByRole("button", { name: worker.title })).toBeDisabled();
  });

  it("preserves cached candidates across a read timeout and refreshes after recovery", async () => {
    const session = { ...summary("codex"), id: "lead" };
    const worker = { ...summary("codex"), id: "worker", title: "Ready Worker" };
    const options = {
      capable: true,
      remaining: 1,
      candidates: [{ sessionId: worker.id, reason: null as string | null }],
    };
    const content = (
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog session={session} sessions={[worker]} onClose={() => {}} />
      </AppDialogProvider>
    );
    claudeRequest.mockResolvedValueOnce(options);
    const first = render(content);
    await waitFor(() => expect(screen.getByRole("button", { name: worker.title })).toBeEnabled());
    first.unmount();
    vi.useFakeTimers();
    try {
      const refresh = deferred<typeof options>();
      claudeRequest.mockReturnValueOnce(refresh.promise).mockResolvedValueOnce({
        ...options,
        candidates: [{ sessionId: worker.id, reason: "session-is-a-worker" }],
      });
      render(content);
      await act(async () => refresh.reject(new Error("runtime timed out")));
      expect(screen.getByRole("alert")).toBeVisible();
      expect(screen.getByRole("button", { name: worker.title })).toBeEnabled();
      expect(claudeRequest).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(claudeRequest).toHaveBeenCalledTimes(3);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: worker.title })).toBeDisabled();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("keeps the assigned alias for removal and offers the canonical Worker after it", async () => {
    const user = userEvent.setup();
    const session = { ...summary("codex"), id: "lead" };
    const sessions = [
      session,
      { ...summary("codex"), id: "worker", title: "My Worker", indexedSessionIds: ["indexed"] },
    ];
    claudeRequest
      .mockResolvedValueOnce({
        capable: true,
        remaining: 0,
        candidates: [
          { sessionId: "worker", reason: null },
          { sessionId: "indexed", reason: "session-is-a-worker", assigned: true },
        ],
      })
      .mockResolvedValueOnce({ lead: { sessionId: "lead" } })
      .mockResolvedValueOnce({
        capable: true,
        remaining: 1,
        candidates: [{ sessionId: "worker", reason: null }],
      });
    features({});
    const onChanged = vi.fn();
    open(session, { sessions, onChanged });
    await user.click(await screen.findByRole("menuitem", { name: "Assign Workers" }));
    const assigned = await screen.findByRole("button", { name: "My Worker", pressed: true });
    expect(assigned).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
    expect(claudeRequest).toHaveBeenCalledExactlyOnceWith({
      operation: "lead-assignment-options",
      sessionId: "lead",
      candidateIds: ["indexed", "worker"],
    });
    await user.click(assigned);
    const canceled = await screen.findByRole("alertdialog");
    await user.click(within(canceled).getByRole("button", { name: "Cancel" }));
    expect(claudeRequest).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "My Worker", pressed: true }));
    const confirmation = await screen.findByRole("alertdialog");
    await user.click(within(confirmation).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(claudeRequest).toHaveBeenCalledWith({
      operation: "lead-worker-remove",
      sessionId: "lead",
      worker: "indexed",
    });
    expect(await screen.findByRole("button", { name: "My Worker", pressed: false })).toBeEnabled();
  });

  it("opens the conflicting Worker's actual Project Agent lead panel after stale assignment rejection", async () => {
    const user = userEvent.setup();
    const secondLead = {
      ...summary("claude-code"),
      id: "second-lead",
      title: "NEON477-SECOND-LEAD",
    };
    const actualLead = {
      ...summary("claude-code"),
      id: "c02-lead",
      title: "C02-LEAD-SEED",
      orchestration: { role: "lead" as const, workers: 1, paused: false },
    };
    const freeWorker = {
      ...summary("claude-code"),
      id: "free-worker",
      title: "NEON477-FREE-WORKER",
    };
    const sessions = [secondLead, actualLead, freeWorker];
    const onOpenLeadPanel = vi.fn();
    const onClose = vi.fn();
    const onChanged = vi.fn();

    const prevBridge = window.desktopConversation;
    window.desktopConversation = {
      request: vi.fn(async (path: string) => {
        if (path === "catalog") {
          return {
            status: 200,
            body: {
              indexEnabled: true,
              complete: true,
              workspaces: [{ id: "ws-1", name: "workspace", path: "/workspace" }],
              sessions: [
                secondLead,
                {
                  ...actualLead,
                  orchestration: { role: "lead", workers: 2, paused: false },
                },
                {
                  ...freeWorker,
                  orchestration: { role: "worker", leadId: "c02-lead" },
                },
              ],
            },
          };
        }
        return { status: 200, body: {} };
      }),
      upload: vi.fn(async () => ({ status: 400, body: {} })),
      subscribe: vi.fn(async () => ({ subscriptionId: "sub", events: [], cursor: "0" })),
      acknowledge: vi.fn(async () => {}),
      unsubscribe: vi.fn(async () => {}),
      onEvent: () => () => {},
      onUnavailable: () => () => {},
      onControlChanged: () => () => {},
    };

    try {
      claudeRequest
        .mockResolvedValueOnce({
          capable: true,
          remaining: 10,
          eligibility: {
            executionSide: "terminal",
            availability: { available: true },
            toolsReady: null,
          },
          candidates: [
            { sessionId: "c02-lead", reason: "session-is-a-project-agent" },
            { sessionId: "free-worker", reason: null },
          ],
        })
        .mockRejectedValueOnce(new Error("AgentKib command failed: session-is-a-worker"))
        .mockResolvedValueOnce({
          capable: true,
          remaining: 10,
          eligibility: {
            executionSide: "terminal",
            availability: { available: true },
            toolsReady: null,
          },
          candidates: [
            { sessionId: "c02-lead", reason: "session-is-a-project-agent" },
            { sessionId: "free-worker", reason: "session-is-a-worker" },
          ],
        });

      render(
        <AppDialogProvider>
          <SessionWorkerAssignmentDialog
            session={secondLead}
            sessions={sessions}
            onClose={onClose}
            onChanged={onChanged}
            onOpenLeadPanel={onOpenLeadPanel}
          />
        </AppDialogProvider>,
      );

      const dialog = await screen.findByRole("dialog");
      await user.click(await within(dialog).findByRole("button", { name: "NEON477-FREE-WORKER" }));
      expect(dialog.querySelector("[data-lead-tools-ready]")).toBeNull();
      await user.click(within(dialog).getByRole("button", { name: "Assign" }));

      const alert = await within(dialog).findByRole("alert");
      expect(alert).toHaveTextContent("Already assigned");
      const openLead = await within(alert).findByRole("button", { name: "Project Agent panel" });
      await user.click(openLead);

      expect(onClose).toHaveBeenCalledOnce();
      expect(onOpenLeadPanel).toHaveBeenCalledExactlyOnceWith("c02-lead");
      expect(onChanged).toHaveBeenCalledOnce();
    } finally {
      window.desktopConversation = prevBridge;
    }
  });

  it("omits the lead panel button when no owner can be resolved and routes project-agent conflicts to that candidate", async () => {
    const user = userEvent.setup();
    const secondLead = { ...summary("claude-code"), id: "second-lead", title: "Second Lead" };
    const candidate = { ...summary("codex"), id: "cand-1", title: "Candidate One" };
    const onOpenLeadPanel = vi.fn();
    const onClose = vi.fn();

    claudeRequest
      .mockResolvedValueOnce({
        capable: true,
        remaining: 5,
        candidates: [{ sessionId: "cand-1", reason: null }],
      })
      .mockRejectedValueOnce(new Error("AgentKib command failed: session-is-a-worker"))
      .mockResolvedValueOnce({
        capable: true,
        remaining: 5,
        candidates: [{ sessionId: "cand-1", reason: null }],
      })
      .mockRejectedValueOnce(new Error("AgentKib command failed: session-is-a-project-agent"))
      .mockResolvedValueOnce({
        capable: true,
        remaining: 5,
        candidates: [{ sessionId: "cand-1", reason: "session-is-a-project-agent" }],
      });

    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={secondLead}
          sessions={[secondLead, candidate]}
          onClose={onClose}
          onOpenLeadPanel={onOpenLeadPanel}
        />
      </AppDialogProvider>,
    );

    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("button", { name: "Candidate One" }));
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));

    const unresolvedAlert = await within(dialog).findByRole("alert");
    expect(unresolvedAlert).toHaveTextContent("Already assigned");
    expect(
      within(unresolvedAlert).queryByRole("button", { name: "Project Agent panel" }),
    ).not.toBeInTheDocument();

    await user.click(await within(dialog).findByRole("button", { name: "Candidate One" }));
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));

    const leadConflictAlert = await within(dialog).findByRole("alert");
    expect(leadConflictAlert).toHaveTextContent("Already Project Agent");
    await user.click(
      await within(leadConflictAlert).findByRole("button", { name: "Project Agent panel" }),
    );
    expect(onOpenLeadPanel).toHaveBeenCalledExactlyOnceWith("cand-1");
  });

  it("updates a candidate's row while the dialog stays open, without clearing other choices", async () => {
    const lead = { ...summary("claude-code"), id: "lead", title: "Lead Session" };
    const worker = { ...summary("codex"), id: "w-1", title: "Busy Worker" };
    const other = { ...summary("codex"), id: "w-2", title: "Free Worker" };
    const reply = (reason: string | null) => ({
      capable: true,
      remaining: 4,
      eligibility: {
        executionSide: "agentkib",
        availability: { available: true },
        toolsReady: null,
      },
      candidates: [
        { sessionId: "w-1", reason },
        { sessionId: "w-2", reason: null },
      ],
    });
    claudeRequest.mockResolvedValue(reply("session-in-use"));
    const view = render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={lead}
          sessions={[lead, worker, other]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    const dialog = await screen.findByRole("dialog");
    const busy = await within(dialog).findByRole("button", { name: /Busy Worker/ });
    await waitFor(() => expect(busy).toBeDisabled());
    fireEvent.click(within(dialog).getByRole("button", { name: /Free Worker/ }));
    // The terminal exits: the catalog reports the session idle and the read says it can be chosen.
    claudeRequest.mockResolvedValue(reply(null));
    const exited = { ...worker, continuation: { status: "idle" as const } };
    view.rerender(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={lead}
          sessions={[lead, exited, other]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: /Busy Worker/ })).toBeEnabled(),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: /Busy Worker/ }));
    expect(within(dialog).getByRole("button", { name: /Free Worker/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // Taken again: its row goes back to disabled and is unchosen; the other choice stays.
    claudeRequest.mockResolvedValue(reply("session-in-use"));
    const taken = { ...worker, continuation: { status: "running" as const } };
    view.rerender(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={lead}
          sessions={[lead, taken, other]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: /Busy Worker/ })).toBeDisabled(),
    );
    expect(within(dialog).getByRole("button", { name: /Busy Worker/ })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(within(dialog).getByRole("button", { name: /Free Worker/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("re-reads candidates only when their state changes, and drops a session deleted while open", async () => {
    const lead = { ...summary("claude-code"), id: "lead", title: "Lead Session" };
    const first = { ...summary("codex"), id: "w-1", title: "First Worker" };
    const second = { ...summary("codex"), id: "w-2", title: "Second Worker" };
    const third = { ...summary("codex"), id: "w-3", title: "Third Worker" };
    claudeRequest.mockImplementation(async (params: { candidateIds?: string[] }) => ({
      capable: true,
      remaining: 4,
      eligibility: {
        executionSide: "agentkib",
        availability: { available: true },
        toolsReady: null,
      },
      candidates: (params.candidateIds ?? []).map((sessionId) => ({ sessionId, reason: null })),
    }));
    const reads = () =>
      claudeRequest.mock.calls.filter(
        ([params]) => (params as { operation?: string }).operation === "lead-assignment-options",
      ).length;
    const dialogWith = (sessions: ConversationSessionSummary[]) => (
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog session={lead} sessions={sessions} onClose={() => {}} />
      </AppDialogProvider>
    );
    const view = render(dialogWith([lead, first, second, third]));
    const dialog = await screen.findByRole("dialog");
    const row = (name: RegExp) => within(dialog).getByRole("button", { name });
    await waitFor(() => expect(row(/Third Worker/)).toBeEnabled());
    expect(reads()).toBe(1);
    fireEvent.click(row(/Second Worker/));
    fireEvent.click(row(/Third Worker/));
    const list = row(/First Worker/).closest<HTMLElement>(".overflow-y-auto")!;
    list.scrollTop = 48;

    // A title change does not affect eligibility: no new read.
    view.rerender(dialogWith([lead, { ...first, title: "First Worker renamed" }, second, third]));
    await act(async () => {});
    expect(reads()).toBe(1);

    // A candidate's live state changes: exactly one new read.
    const running = {
      ...first,
      title: "First Worker renamed",
      continuation: { status: "running" as const },
    };
    view.rerender(dialogWith([lead, running, second, third]));
    await waitFor(() => expect(reads()).toBe(2));
    await act(async () => {});
    expect(reads()).toBe(2);

    // The third session is deleted while the dialog is open.
    view.rerender(dialogWith([lead, running, second]));
    await waitFor(() =>
      expect(within(dialog).queryByRole("button", { name: /Third Worker/ })).toBeNull(),
    );
    await act(async () => {});
    expect(reads()).toBe(3);
    expect(claudeRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({ candidateIds: ["w-1", "w-2"] }),
    );
    expect(row(/Second Worker/)).toHaveAttribute("aria-pressed", "true");
    expect(row(/First Worker renamed/)).toHaveAttribute("aria-pressed", "false");
    expect(row(/First Worker renamed/).closest(".overflow-y-auto")).toBe(list);
    expect(list.scrollTop).toBe(48);
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });

  it.each([null, false, true] as const)(
    "shows a tools label in the assignment dialog only when toolsReady=%s is false",
    async (toolsReady) => {
      const session = { ...summary("claude-code"), id: "lead", title: "Lead Session" };
      claudeRequest.mockResolvedValueOnce({
        capable: true,
        remaining: 4,
        eligibility: {
          executionSide: "terminal",
          availability: { available: true },
          toolsReady,
        },
        candidates: [],
      });

      render(
        <AppDialogProvider>
          <SessionWorkerAssignmentDialog
            session={session}
            sessions={[session]}
            onClose={() => {}}
          />
        </AppDialogProvider>,
      );

      const dialog = await screen.findByRole("dialog");
      await within(dialog).findByText("There are no other sessions in this project.");
      expect(within(dialog).queryByText(/Worker slots? remaining/)).not.toBeInTheDocument();
      const labels = dialog.querySelectorAll("[data-lead-tools-ready]");
      if (toolsReady === false) {
        expect([...labels].map((label) => label.textContent)).toEqual(["Tools not ready"]);
        expect(labels[0]).toHaveAttribute("data-lead-tools-ready", "not-ready");
      } else expect(labels).toHaveLength(0);
      expect(within(dialog).queryByText("Tools ready")).not.toBeInTheDocument();
      expect(within(dialog).queryByText("Tools unconfirmed")).not.toBeInTheDocument();
    },
  );

  it("shows the performance notice only when assigned plus selected exceeds 10 and never blocks submit", async () => {
    const user = userEvent.setup();
    const lead = {
      ...summary("claude-code"),
      id: "lead",
      title: "Release lead",
      orchestration: { role: "lead" as const, workers: 10, paused: false },
    };
    const assignedWorkers = Array.from({ length: 10 }, (_, index) => ({
      ...summary("codex"),
      id: `assigned-${index + 1}`,
      title: `Assigned ${index + 1}`,
      orchestration: { role: "worker" as const, leadId: "lead", name: `w${index + 1}` },
    }));
    const eleventh = { ...summary("codex"), id: "candidate-11", title: "Candidate 11" };
    const twelfth = { ...summary("codex"), id: "candidate-12", title: "Candidate 12" };
    claudeRequest
      .mockResolvedValueOnce({
        capable: true,
        remaining: 10,
        eligibility: {
          executionSide: "agentkib",
          availability: { available: true },
          toolsReady: true,
        },
        candidates: [
          ...assignedWorkers.map((row) => ({
            sessionId: row.id,
            reason: "session-is-a-worker",
            assigned: true,
          })),
          { sessionId: eleventh.id, reason: null },
          { sessionId: twelfth.id, reason: null },
        ],
      })
      .mockResolvedValueOnce({ lead: { sessionId: "lead" } });

    const onClose = vi.fn();
    const onChanged = vi.fn();
    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={lead}
          sessions={[lead, ...assignedWorkers, eleventh, twelfth]}
          onClose={onClose}
          onChanged={onChanged}
        />
      </AppDialogProvider>,
    );

    const dialog = await screen.findByRole("dialog");
    const eleventhButton = await within(dialog).findByRole("button", { name: "Candidate 11" });
    await waitFor(() => expect(eleventhButton).toBeEnabled());

    // 10 assigned + 0 selected = 10 -> notice hidden, old remaining count absent.
    expect(within(dialog).queryByText(/Worker slots? remaining/)).not.toBeInTheDocument();
    expect(
      within(dialog).queryByText("More than 10 Workers may affect computer performance"),
    ).not.toBeInTheDocument();

    // 10 assigned + 1 selected = 11 -> notice visible, no confirm dialog, submit enabled.
    await user.click(eleventhButton);
    const notice = within(dialog).getByRole("status");
    expect(notice).toHaveTextContent("More than 10 Workers may affect computer performance");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    const submit = within(dialog).getByRole("button", { name: "Assign" });
    expect(submit).toBeEnabled();

    // Uncheck -> back to 10 -> notice hides again.
    await user.click(eleventhButton);
    expect(
      within(dialog).queryByText("More than 10 Workers may affect computer performance"),
    ).not.toBeInTheDocument();

    // Re-check and submit directly without any extra confirmation dialog.
    await user.click(eleventhButton);
    await user.click(submit);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(claudeRequest).toHaveBeenCalledWith({
      operation: "lead-assign-workers",
      sessionId: "lead",
      workers: ["candidate-11"],
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("counts Workers assigned outside this project and updates after in-dialog removal", async () => {
    const user = userEvent.setup();
    const lead = {
      ...summary("claude-code"),
      id: "lead",
      title: "Cross-project lead",
      orchestration: { role: "lead" as const, workers: 10, paused: false },
    };
    // 8 assigned in this project + 2 outside this project = 10 total.
    const projectAssigned = Array.from({ length: 8 }, (_, index) => ({
      ...summary("codex"),
      id: `local-${index + 1}`,
      title: `Local Worker ${index + 1}`,
      orchestration: { role: "worker" as const, leadId: "lead", name: `l${index + 1}` },
    }));
    const candidate = { ...summary("codex"), id: "extra", title: "Extra Worker" };
    claudeRequest
      .mockResolvedValueOnce({
        capable: true,
        remaining: 10,
        eligibility: {
          executionSide: "agentkib",
          availability: { available: true },
          toolsReady: true,
        },
        candidates: [
          ...projectAssigned.map((row) => ({
            sessionId: row.id,
            reason: "session-is-a-worker",
            assigned: true,
          })),
          { sessionId: candidate.id, reason: null },
        ],
      })
      .mockResolvedValueOnce({ lead: { sessionId: "lead" } })
      .mockResolvedValueOnce({
        capable: true,
        remaining: 10,
        eligibility: {
          executionSide: "agentkib",
          availability: { available: true },
          toolsReady: true,
        },
        candidates: [
          { sessionId: projectAssigned[0]!.id, reason: null },
          ...projectAssigned.slice(1).map((row) => ({
            sessionId: row.id,
            reason: "session-is-a-worker",
            assigned: true,
          })),
          { sessionId: candidate.id, reason: null },
        ],
      });

    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={lead}
          sessions={[lead, ...projectAssigned, candidate]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );

    const dialog = await screen.findByRole("dialog");
    const extraButton = await within(dialog).findByRole("button", { name: "Extra Worker" });
    await waitFor(() => expect(extraButton).toBeEnabled());

    // 10 total + 1 selected = 11 -> notice visible.
    await user.click(extraButton);
    expect(
      within(dialog).getByText("More than 10 Workers may affect computer performance"),
    ).toBeVisible();

    // Remove one local Worker (total drops to 9 before the catalog prop refreshes).
    await user.click(within(dialog).getByRole("button", { name: "Local Worker 1" }));
    const confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Local Worker 1" })).toHaveAttribute(
        "aria-pressed",
        "false",
      ),
    );

    // 9 total + 1 selected = 10 -> notice stays hidden.
    await user.click(within(dialog).getByRole("button", { name: "Extra Worker" }));
    expect(
      within(dialog).queryByText("More than 10 Workers may affect computer performance"),
    ).not.toBeInTheDocument();
  });

  it("hides the notice at 0 assigned plus 10 selected, shows it when already over 10, and keeps Worker limit reached at remaining=0", async () => {
    const user = userEvent.setup();
    const freshLead = { ...summary("claude-code"), id: "fresh-lead", title: "Fresh lead" };
    const elevenCandidates = Array.from({ length: 11 }, (_, index) => ({
      ...summary("codex"),
      id: `c-${index + 1}`,
      title: `Fresh Worker ${index + 1}`,
    }));
    claudeRequest.mockResolvedValueOnce({
      capable: true,
      remaining: 10,
      eligibility: {
        executionSide: "agentkib",
        availability: { available: true },
        toolsReady: true,
      },
      candidates: elevenCandidates.map((row) => ({ sessionId: row.id, reason: null })),
    });

    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={freshLead}
          sessions={[freshLead, ...elevenCandidates]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    const freshDialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(within(freshDialog).getByRole("button", { name: "Fresh Worker 1" })).toBeEnabled(),
    );
    for (let index = 1; index <= 10; index += 1) {
      await user.click(within(freshDialog).getByRole("button", { name: `Fresh Worker ${index}` }));
    }
    // 0 + 10 = 10 -> hidden, 11th disabled by batch cap without extra notice.
    expect(
      within(freshDialog).queryByText("More than 10 Workers may affect computer performance"),
    ).not.toBeInTheDocument();
    expect(within(freshDialog).queryByText("Limit reached")).not.toBeInTheDocument();
    expect(within(freshDialog).getByRole("button", { name: "Fresh Worker 11" })).toBeDisabled();
    cleanup();

    // Already 11 assigned with remaining > 0 -> notice visible immediately.
    const bigLead = {
      ...summary("claude-code"),
      id: "big-lead",
      title: "Big lead",
      orchestration: { role: "lead" as const, workers: 11, paused: false },
    };
    const nextWorker = { ...summary("codex"), id: "next-w", title: "Next Worker" };
    claudeRequest.mockResolvedValueOnce({
      capable: true,
      remaining: 10,
      eligibility: {
        executionSide: "agentkib",
        availability: { available: true },
        toolsReady: true,
      },
      candidates: [{ sessionId: nextWorker.id, reason: null }],
    });
    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={bigLead}
          sessions={[bigLead, nextWorker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    const bigDialog = await screen.findByRole("dialog");
    expect(
      await within(bigDialog).findByText("More than 10 Workers may affect computer performance"),
    ).toBeVisible();
    cleanup();

    // Hard cap reached (remaining === 0) -> keep "Worker limit reached", not the >10 notice.
    const fullLead = {
      ...summary("claude-code"),
      id: "full-lead",
      title: "Full lead",
      orchestration: { role: "lead" as const, workers: 32, paused: false },
    };
    claudeRequest.mockResolvedValueOnce({
      capable: true,
      remaining: 0,
      eligibility: {
        executionSide: "agentkib",
        availability: { available: true },
        toolsReady: true,
      },
      candidates: [{ sessionId: nextWorker.id, reason: null }],
    });
    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={fullLead}
          sessions={[fullLead, nextWorker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    const fullDialog = await screen.findByRole("dialog");
    expect(await within(fullDialog).findByText("Limit reached")).toBeVisible();
    expect(
      within(fullDialog).queryByText("More than 10 Workers may affect computer performance"),
    ).not.toBeInTheDocument();
  });

  it.each([
    ["zh-CN", "超过 10 个 Worker 可能影响电脑性能"],
    ["zh-Hant", "超過 10 個 Worker 可能影響電腦效能"],
    ["ja-JP", "ワーカーが 10 件を超えるとコンピューターの性能に影響する場合があります"],
    ["en-US", "More than 10 Workers may affect computer performance"],
  ] as const)("shows exact U290 over-10 performance notice in %s", async (locale, expected) => {
    await initializeI18n(locale);
    try {
      const lead = {
        ...summary("claude-code"),
        id: `lead-${locale}`,
        title: "Lead",
        orchestration: { role: "lead" as const, workers: 11, paused: false },
      };
      const candidate = { ...summary("codex"), id: `w-${locale}`, title: "Worker" };
      claudeRequest.mockResolvedValueOnce({
        capable: true,
        remaining: 10,
        eligibility: {
          executionSide: "agentkib",
          availability: { available: true },
          toolsReady: true,
        },
        candidates: [{ sessionId: candidate.id, reason: null }],
      });
      render(
        <AppDialogProvider>
          <SessionWorkerAssignmentDialog
            session={lead}
            sessions={[lead, candidate]}
            onClose={() => {}}
          />
        </AppDialogProvider>,
      );
      const dialog = await screen.findByRole("dialog");
      expect(await within(dialog).findByText(expected)).toBeVisible();
    } finally {
      cleanup();
      await initializeI18n("en-US");
    }
  });
});
