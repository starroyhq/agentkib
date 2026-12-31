// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { StrictMode, useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MANAGED_AGENTS, sessionResumeCommandScope } from "@agentkib/runtime-protocol";
import {
  createSessionMenuCapabilitiesCache,
  devinTerminalCopy,
  sessionContinuationRegistration,
  SessionMenuCapabilitiesCacheProvider,
} from "@agentkib/session-ui";
import { ApiError, WebClient, sessionProviderDeclaration } from "@agentkib/web-client";
import {
  createDesktopConversationAdapter,
  type DesktopConversationBridge,
} from "@/core/conversation-bridge";
import { initializeI18n } from "@/core/i18n";
import { resetLiquidGlassStoreForTests } from "@/core/liquid-glass";
import {
  setUiDefaultNativeActionMenuSource,
  type UiNativeActionMenuSource,
} from "@agentkib/ui/config";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import type { ConversationSessionSummary } from "@/core/types";
import { sessionCopy, sessionReason } from "./conversation/session-copy";
import {
  DesktopConversationWindowProvider,
  useDesktopConversationWindow,
} from "./DesktopConversationWindow";
import {
  invalidateRemoteHost,
  useRemoteCatalogStore,
} from "@/features/remote/remote-catalog-store";
import { useRemoteStore } from "@/features/remote/remote-store";
import { SessionRowMenu } from "./SessionRowMenu";
import { SessionWorkerAssignmentDialog } from "./SessionWorkerAssignmentDialog";

const { client, claudeRequest, createConversationClient, getDesktop } = vi.hoisted(() => ({
  client: {
    sessionCapabilities: vi.fn(),
    managedResumeCommand: vi.fn(),
    markReadState: vi.fn(),
    access: vi.fn(),
    live: vi.fn(),
    sessionAction: vi.fn(),
    setSessionPinned: vi.fn(),
    devinTerminal: vi.fn(),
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
  setUiDefaultNativeActionMenuSource(null);
  resetLiquidGlassStoreForTests();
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
    "keeps registered %s actions readable without graying out while capabilities load, adding a trailing skeleton after 300ms",
    async (agent) => {
      vi.useFakeTimers();
      try {
        const pending = deferred<{
          sessionId: string;
          features: Record<string, { available: boolean }>;
        }>();
        client.sessionCapabilities.mockReturnValue(pending.promise);
        open(summary(agent), { sidebar: { onOpenFork: vi.fn() } });
        const rename = screen.getByRole("menuitem", { name: copy.rename });
        const fork = screen.getByRole("menuitem", { name: `${copy.fork}…` });
        expect(rename).not.toHaveAttribute("aria-disabled", "true");
        expect(fork).not.toHaveAttribute("aria-disabled", "true");
        expect(rename).toHaveAttribute("aria-busy", "true");
        expect(fork).toHaveAttribute("aria-busy", "true");
        expect(rename.querySelector("[data-menu-capability-skeleton]")).toBeNull();

        fireEvent.click(rename);
        fireEvent.keyDown(rename, { key: "r" });
        expect(screen.queryByRole("dialog", { name: copy.rename })).not.toBeInTheDocument();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(299);
        });
        expect(rename.querySelector("[data-menu-capability-skeleton]")).toBeNull();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(rename.querySelector('[data-menu-capability-skeleton="true"]')).toBeInTheDocument();
        expect(fork.querySelector('[data-menu-capability-skeleton="true"]')).toBeInTheDocument();
        expect(rename).not.toHaveAttribute("aria-disabled", "true");

        await act(async () =>
          pending.resolve({
            sessionId: "session",
            features: { rename: { available: true }, fork: { available: false } },
          }),
        );
        expect(rename).not.toHaveAttribute("aria-disabled");
        expect(rename).not.toHaveAttribute("aria-busy");
        expect(rename.querySelector("[data-menu-capability-skeleton]")).toBeNull();
        expect(fork).toHaveAttribute("aria-disabled", "true");
        fireEvent.keyDown(rename, { key: "r" });
        expect(screen.getByRole("dialog", { name: copy.rename })).toBeVisible();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("separates capability read errors and timeouts from confirmed unavailable items and retries in place", async () => {
    vi.useFakeTimers();
    try {
      const failed = deferred<never>();
      client.sessionCapabilities.mockReturnValueOnce(failed.promise);
      open(summary("codex"), { sidebar: { onOpenFork: vi.fn() } });
      await act(async () => failed.reject(new Error("unavailable")));

      const errorItem = screen.getByRole("menuitem", { name: /Retry/ });
      expect(errorItem).toHaveAttribute("data-menu-capability-error", "true");
      expect(within(errorItem).getByRole("alert")).toHaveTextContent("Failed to load");
      for (const name of [copy.rename, `${copy.fork}…`, copy.archive, copy.delete]) {
        const item = screen.getByRole("menuitem", { name });
        expect(item).not.toHaveAttribute("aria-disabled", "true");
        fireEvent.click(item);
      }
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(client.sessionAction).not.toHaveBeenCalled();

      const hanging = deferred<{
        sessionId: string;
        features: Record<string, { available: boolean }>;
      }>();
      client.sessionCapabilities.mockReturnValueOnce(hanging.promise);
      fireEvent.click(screen.getByRole("menuitem", { name: /Retry/ }));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      const timeoutRow = screen.getByRole("alert");
      expect(timeoutRow).toHaveTextContent("Failed to load");

      client.sessionCapabilities.mockResolvedValueOnce({
        sessionId: "session",
        features: { rename: { available: true }, archive: { available: false } },
      });
      fireEvent.click(screen.getByRole("menuitem", { name: /Retry/ }));
      await act(async () => {
        await client.sessionCapabilities.mock.results.at(-1)?.value;
      });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute(
        "aria-disabled",
      );
      expect(screen.getByRole("menuitem", { name: copy.archive })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("reuses cached capabilities on reopen and refreshes silently in the background", async () => {
    client.sessionCapabilities.mockResolvedValueOnce({
      sessionId: "session",
      features: { rename: { available: true }, archive: { available: false } },
    });
    render(
      <AppDialogProvider>
        <SessionRowMenu session={summary("codex")} sidebar={{}} />
      </AppDialogProvider>,
    );
    const trigger = screen.getByRole("button", { name: copy.rowMenu });
    fireEvent.click(trigger);
    await act(async () => {
      await client.sessionCapabilities.mock.results.at(-1)?.value;
    });
    expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute(
      "aria-disabled",
    );
    expect(screen.getByRole("menuitem", { name: copy.archive })).toHaveAttribute(
      "aria-disabled",
      "true",
    );

    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    const refresh = deferred<{
      sessionId: string;
      features: Record<string, { available: boolean }>;
    }>();
    client.sessionCapabilities.mockReturnValueOnce(refresh.promise);
    fireEvent.click(trigger);
    const rename = screen.getByRole("menuitem", { name: copy.rename });
    expect(rename).not.toHaveAttribute("aria-disabled");
    expect(rename).not.toHaveAttribute("aria-busy");
    expect(screen.getByRole("menuitem", { name: copy.archive })).toHaveAttribute(
      "aria-disabled",
      "true",
    );

    await act(async () =>
      refresh.resolve({
        sessionId: "session",
        features: { rename: { available: false }, archive: { available: true } },
      }),
    );
    expect(rename).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("menuitem", { name: copy.archive })).not.toHaveAttribute(
      "aria-disabled",
    );
  });

  it("keeps cached capabilities when silent background refresh fails", async () => {
    client.sessionCapabilities.mockResolvedValueOnce({
      sessionId: "session",
      features: { rename: { available: true }, delete: { available: false } },
    });
    render(
      <AppDialogProvider>
        <SessionRowMenu session={summary("codex")} sidebar={{ onOpenFork: vi.fn() }} />
      </AppDialogProvider>,
    );
    const trigger = screen.getByRole("button", { name: copy.rowMenu });
    fireEvent.click(trigger);
    await act(async () => {
      await client.sessionCapabilities.mock.results.at(-1)?.value;
    });
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    client.sessionCapabilities.mockRejectedValueOnce(new Error("transient failure"));
    fireEvent.click(trigger);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute(
      "aria-disabled",
    );
    expect(screen.getByRole("menuitem", { name: copy.delete })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("shows a trailing skeleton on Antigravity Assign Workers after 300ms instead of graying out", async () => {
    vi.useFakeTimers();
    try {
      const pending = deferred<{
        sessionId: string;
        reason?: string;
        features: Record<string, { available: boolean }>;
      }>();
      client.sessionCapabilities.mockReturnValueOnce(pending.promise);
      open(summary("antigravity"));
      const assign = screen.getByRole("menuitem", { name: "Assign Workers" });
      expect(assign).not.toHaveAttribute("aria-disabled", "true");
      expect(assign).toHaveAttribute("aria-busy", "true");
      expect(assign.querySelector("[data-menu-capability-skeleton]")).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(assign.querySelector('[data-menu-capability-skeleton="true"]')).toBeInTheDocument();
      expect(assign).not.toHaveAttribute("aria-disabled", "true");
      await act(async () =>
        pending.resolve({
          sessionId: "session",
          reason: "antigravity-acp-disabled",
          features: {},
        }),
      );
      expect(assign).toHaveAttribute("aria-disabled", "true");
      expect(assign.querySelector("[data-menu-capability-skeleton]")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reuses active Desktop conversation capabilities without an extra request and shares cache across row remounts", async () => {
    let windowRef: ReturnType<typeof useDesktopConversationWindow> = null;
    function CaptureWindow() {
      windowRef = useDesktopConversationWindow();
      return null;
    }
    const view = render(
      <AppDialogProvider>
        <DesktopConversationWindowProvider>
          <CaptureWindow />
          <SessionRowMenu session={summary("codex")} sidebar={{ onOpenFork: vi.fn() }} />
        </DesktopConversationWindowProvider>
      </AppDialogProvider>,
    );
    act(() => {
      windowRef!.publishCapabilities({
        sessionId: "session",
        executionMode: "codex-managed",
        status: "idle",
        features: { rename: { available: true }, delete: { available: false } },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));
    expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute(
      "aria-disabled",
    );
    expect(screen.getByRole("menuitem", { name: copy.delete })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(client.sessionCapabilities).not.toHaveBeenCalled();

    // Unmount and remount the row after switching active conversation: shared directory cache still hits immediately.
    act(() => {
      windowRef!.publishCapabilities(undefined);
    });
    view.rerender(
      <AppDialogProvider>
        <DesktopConversationWindowProvider>
          <CaptureWindow />
        </DesktopConversationWindowProvider>
      </AppDialogProvider>,
    );
    // Keep same provider instance by toggling child row inside it.
    cleanup();

    function RemountableRow({ show }: { show: boolean }) {
      return show ? (
        <SessionRowMenu session={summary("codex")} sidebar={{ onOpenFork: vi.fn() }} />
      ) : null;
    }
    client.sessionCapabilities.mockResolvedValueOnce({
      sessionId: "session",
      features: { rename: { available: true }, archive: { available: false } },
    });
    const shared = render(
      <AppDialogProvider>
        <DesktopConversationWindowProvider>
          <RemountableRow show />
        </DesktopConversationWindowProvider>
      </AppDialogProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));
    await act(async () => {
      await client.sessionCapabilities.mock.results.at(-1)?.value;
    });
    shared.rerender(
      <AppDialogProvider>
        <DesktopConversationWindowProvider>
          <RemountableRow show={false} />
        </DesktopConversationWindowProvider>
      </AppDialogProvider>,
    );
    const pendingRefresh = deferred<{
      sessionId: string;
      features: Record<string, { available: boolean }>;
    }>();
    client.sessionCapabilities.mockReturnValueOnce(pendingRefresh.promise);
    shared.rerender(
      <AppDialogProvider>
        <DesktopConversationWindowProvider>
          <RemountableRow show />
        </DesktopConversationWindowProvider>
      </AppDialogProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));
    expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute(
      "aria-disabled",
    );
    expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute("aria-busy");
    expect(screen.getByRole("menuitem", { name: copy.archive })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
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
    await waitFor(() => {
      expect(assignWorkers).not.toHaveAttribute("aria-disabled");
      expect(assignWorkers).not.toHaveAttribute("aria-busy");
    });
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

  it("reads host-projected projectAgent on desktop without checking platform and keeps release-only for an existing Lead", async () => {
    features({});
    // Normal Antigravity session with host-projected projectAgent.lead === false: hides Assign Workers and release.
    open({
      ...summary("antigravity"),
      id: "agy-regular",
      projectAgent: { lead: false, worker: false },
    });
    expect(screen.queryByRole("menuitem", { name: "Assign Workers" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: "Stop being a Project Agent" }),
    ).not.toBeInTheDocument();

    // Existing Antigravity Lead with host-projected projectAgent.lead === false: hides Assign Workers, keeps release-only.
    cleanup();
    features({});
    const onChanged = vi.fn();
    claudeRequest.mockResolvedValue({ lead: null });
    open(
      {
        ...summary("antigravity"),
        id: "agy-lead",
        projectAgent: { lead: false, worker: false },
        orchestration: { role: "lead", workers: 1, paused: true },
      },
      { onChanged },
    );
    expect(screen.queryByRole("menuitem", { name: "Assign Workers" })).not.toBeInTheDocument();
    const releaseItem = screen.getByRole("menuitem", { name: "Stop being a Project Agent" });
    fireEvent.click(releaseItem);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("The workers stay as ordinary sessions.");
    // Cancel leaves the lead untouched.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(claudeRequest).not.toHaveBeenCalled();

    // Confirm sends lead-release and refreshes.
    fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Stop being a Project Agent" }));
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Stop being a Project Agent" }),
    );
    await waitFor(() =>
      expect(claudeRequest).toHaveBeenCalledExactlyOnceWith({
        operation: "lead-release",
        sessionId: "agy-lead",
      }),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());

    // Host capabilities provider.projectAgent also overrides static declaration when row omits projectAgent.
    cleanup();
    client.sessionCapabilities.mockResolvedValue({
      sessionId: "agy-cap-lead",
      features: {},
      provider: { projectAgent: { lead: false, worker: false } },
    });
    open({
      ...summary("antigravity"),
      id: "agy-cap-lead",
      orchestration: { role: "lead", workers: 1, paused: true },
    });
    await waitFor(() =>
      expect(screen.queryByRole("menuitem", { name: "Assign Workers" })).not.toBeInTheDocument(),
    );
    expect(
      screen.getByRole("menuitem", { name: "Stop being a Project Agent" }),
    ).toBeInTheDocument();

    // Worker assignment dialog excludes candidates whose host-projected projectAgent.worker is false.
    cleanup();
    features({});
    const codexLead = {
      ...summary("codex"),
      id: "codex-lead",
      projectAgent: { lead: true, worker: true },
    };
    const agyUnsupported = {
      ...summary("antigravity"),
      id: "agy-worker",
      title: "Antigravity Worker",
      projectAgent: { lead: false, worker: false },
    };
    const devinWorker = {
      ...summary("devin"),
      id: "devin-worker",
      title: "Devin Worker",
      projectAgent: { lead: true, worker: true },
    };
    claudeRequest.mockReset().mockResolvedValue({
      capable: true,
      remaining: 2,
      candidates: [{ sessionId: "devin-worker", reason: null }],
    });
    open(codexLead, { sessions: [codexLead, agyUnsupported, devinWorker] });
    fireEvent.click(screen.getByRole("menuitem", { name: "Assign Workers" }));
    await waitFor(() =>
      expect(claudeRequest).toHaveBeenCalledExactlyOnceWith({
        operation: "lead-assignment-options",
        sessionId: "codex-lead",
        candidateIds: ["devin-worker"],
      }),
    );
    expect(screen.queryByRole("button", { name: "Antigravity Worker" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Devin Worker" })).toBeVisible();
  });

  it("omits an empty leading separator on ordinary sidebar rows when extraMenuItems returns null", () => {
    features({});
    open(
      {
        ...summary("antigravity"),
        id: "agy-ordinary",
        projectAgent: { lead: false, worker: false },
      },
      { canPin: false, sidebar: {} },
    );
    const menu = screen.getByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "Assign Workers" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Stop being a Project Agent" })).toBeNull();
    expect(within(menu).queryByRole("separator")).toBeNull();
    expect(
      within(menu).getByRole("menuitem", { name: "Copy AgentKib session ID" }),
    ).toBeInTheDocument();
  });

  it.each([true, false])(
    "shows AGY deletion only when the host advertises it (available=%s)",
    async (available) => {
      features({ delete: { available } });
      open(
        { ...summary("antigravity"), projectAgent: { lead: false, worker: false } },
        { canPin: false, sidebar: {} },
      );
      expect(screen.queryByRole("menuitem", { name: copy.delete })).toBeNull();
      await act(async () => {
        await client.sessionCapabilities.mock.results.at(-1)?.value;
      });
      const item = screen.getByRole("menuitem", { name: copy.delete });
      if (available) expect(item).not.toHaveAttribute("aria-disabled", "true");
      else expect(item).toHaveAttribute("aria-disabled", "true");
    },
  );

  it("carries host provider.projectAgent when reusing active Desktop capabilities without refetching", () => {
    const capture: { current: ReturnType<typeof useDesktopConversationWindow> } = { current: null };
    function CaptureWindow() {
      const value = useDesktopConversationWindow();
      useEffect(() => {
        capture.current = value;
      }, [value]);
      return null;
    }
    render(
      <AppDialogProvider>
        <DesktopConversationWindowProvider>
          <CaptureWindow />
          <SessionRowMenu
            session={{
              ...summary("antigravity"),
              id: "agy-active-lead",
              orchestration: { role: "lead", workers: 1, paused: true },
            }}
          />
        </DesktopConversationWindowProvider>
      </AppDialogProvider>,
    );
    act(() => {
      capture.current!.publishCapabilities({
        sessionId: "agy-active-lead",
        executionMode: "antigravity-managed",
        status: "idle",
        features: {},
        provider: {
          ...sessionProviderDeclaration("antigravity")!,
          projectAgent: { lead: false, worker: false },
        },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));
    expect(client.sessionCapabilities).not.toHaveBeenCalled();
    expect(screen.queryByRole("menuitem", { name: "Assign Workers" })).not.toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Stop being a Project Agent" }),
    ).toBeInTheDocument();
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
  ] as const)("shows only disabled action labels for %s", async (agent, actions) => {
    features(
      Object.fromEntries(
        actions.map((action) => [
          action,
          { available: false, reason: "follower-operation-unverified" },
        ]),
      ),
    );
    open(summary(agent));
    await act(async () => {
      await client.sessionCapabilities.mock.results.at(-1)?.value;
    });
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
    expect(within(dialog).getByText("10 Worker slots remaining")).toBeVisible();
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
    expect(within(dialog).getByText("9 Worker slots remaining")).toBeVisible();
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

  it("gates Devin workspace trust behind access handshake, blocks duplicate clicks, shows opened/failed feedback alongside refusal, and omits button when unverified", async () => {
    const devinLead = { ...summary("devin"), id: "devin-lead", title: "Devin Lead" };
    const worker = { ...summary("codex"), id: "worker-1", title: "Codex Worker" };
    const optionsDeferred = deferred<unknown>();
    const access1 = deferred<{ status: string; bootId: string; csrfToken: string }>();
    const trust1Dispatched = deferred<void>();
    const trust1 = deferred<{ terminal: string }>();
    const access2 = deferred<{ status: string; bootId: string; csrfToken: string }>();
    const trust2Dispatched = deferred<void>();
    const trust2 = deferred<{ terminal: string }>();

    claudeRequest.mockReturnValueOnce(optionsDeferred.promise);
    client.access.mockReturnValueOnce(access1.promise).mockReturnValueOnce(access2.promise);
    client.devinTerminal
      .mockImplementationOnce(() => {
        trust1Dispatched.resolve();
        return trust1.promise;
      })
      .mockImplementationOnce(() => {
        trust2Dispatched.resolve();
        return trust2.promise;
      });

    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, worker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );

    await act(async () => {
      optionsDeferred.resolve({
        capable: false,
        remaining: 0,
        reason: "devin-workspace-untrusted",
        eligibility: {
          executionSide: "agentkib",
          availability: { available: false, reason: "devin-workspace-untrusted" },
          toolsReady: true,
        },
        candidates: [{ sessionId: worker.id, reason: null }],
      });
      await optionsDeferred.promise;
    });

    const dialog = screen.getByRole("dialog");
    const trustCopy = devinTerminalCopy("en-US");
    expect(within(dialog).getByText("Devin does not trust this project folder")).toBeVisible();
    const trustBtn = within(dialog).getByRole("button", { name: trustCopy.trust });
    expect(trustBtn).toBeEnabled();

    // Clicking twice while handshake is pending dispatches only one access() and zero devinTerminal().
    fireEvent.click(trustBtn);
    fireEvent.click(trustBtn);
    expect(client.access).toHaveBeenCalledTimes(1);
    expect(client.devinTerminal).toHaveBeenCalledTimes(0);
    expect(trustBtn).toBeDisabled();

    // Handshake completes -> dispatches devinTerminal once with Lead's sessionId.
    await act(async () => {
      access1.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await trust1Dispatched.promise;
    });
    expect(client.devinTerminal).toHaveBeenCalledTimes(1);
    expect(client.devinTerminal).toHaveBeenCalledWith({
      action: "trust",
      sessionId: devinLead.id,
    });

    // Terminal opens -> displays opened feedback while keeping refusal phrase visible and re-enables button.
    await act(async () => {
      trust1.resolve({ terminal: "Terminal.app" });
      await trust1.promise;
    });
    expect(within(dialog).getByRole("status")).toHaveTextContent(
      trustCopy.opened.replace("{terminal}", "Terminal.app"),
    );
    expect(within(dialog).getByText("Devin does not trust this project folder")).toBeVisible();
    expect(trustBtn).toBeEnabled();

    // Second attempt fails -> displays failed feedback alongside refusal and re-enables button.
    fireEvent.click(trustBtn);
    expect(client.access).toHaveBeenCalledTimes(2);
    await act(async () => {
      access2.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await trust2Dispatched.promise;
    });
    await act(async () => {
      trust2.reject(new Error("terminal launch failed"));
      await trust2.promise.catch(() => undefined);
    });
    expect(within(dialog).getByRole("status")).toHaveTextContent(trustCopy.failed);
    expect(within(dialog).getByText("Devin does not trust this project folder")).toBeVisible();
    expect(trustBtn).toBeEnabled();

    cleanup();

    const unverifiedDeferred = deferred<unknown>();
    claudeRequest.mockReturnValueOnce(unverifiedDeferred.promise);
    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, worker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );

    await act(async () => {
      unverifiedDeferred.resolve({
        capable: false,
        remaining: 0,
        reason: "devin-workspace-trust-unverified",
        eligibility: {
          executionSide: "agentkib",
          availability: { available: false, reason: "devin-workspace-trust-unverified" },
          toolsReady: true,
        },
        candidates: [{ sessionId: worker.id, reason: null }],
      });
      await unverifiedDeferred.promise;
    });

    const unverifiedDialog = screen.getByRole("dialog");
    expect(
      within(unverifiedDialog).getByText("Unable to verify Devin workspace trust"),
    ).toBeVisible();
    expect(
      within(unverifiedDialog).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();
  });

  it("does not dispatch devinTerminal when the assignment dialog closes or its trust target changes before access() settles", async () => {
    const devinLead = { ...summary("devin"), id: "devin-lead-close", title: "Devin Lead" };
    const worker = { ...summary("codex"), id: "worker-close", title: "Codex Worker" };
    const optionsDeferred = deferred<unknown>();
    const accessOnClose = deferred<{ status: string; bootId: string; csrfToken: string }>();
    claudeRequest.mockReturnValueOnce(optionsDeferred.promise);
    client.access.mockReturnValueOnce(accessOnClose.promise);

    const onClose = vi.fn();
    const { unmount } = render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, worker]}
          onClose={onClose}
        />
      </AppDialogProvider>,
    );

    await act(async () => {
      optionsDeferred.resolve({
        capable: false,
        remaining: 0,
        reason: "devin-workspace-untrusted",
        eligibility: {
          executionSide: "agentkib",
          availability: { available: false, reason: "devin-workspace-untrusted" },
          toolsReady: true,
        },
        candidates: [{ sessionId: worker.id, reason: null }],
      });
      await optionsDeferred.promise;
    });

    const trustCopy = devinTerminalCopy("en-US");
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: trustCopy.trust }));
    expect(client.access).toHaveBeenCalledTimes(1);

    // Close and unmount while access() is still pending -> resolving access() MUST NOT call devinTerminal.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();

    await act(async () => {
      accessOnClose.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await accessOnClose.promise;
    });
    expect(client.devinTerminal).not.toHaveBeenCalled();

    // Target changes while access() is pending (lead becomes available via fresh options reload) -> MUST NOT dispatch.
    const optionsInitial = deferred<unknown>();
    const optionsRecovered = deferred<unknown>();
    const accessOnChange = deferred<{ status: string; bootId: string; csrfToken: string }>();
    claudeRequest
      .mockReturnValueOnce(optionsInitial.promise)
      .mockReturnValueOnce(optionsRecovered.promise);
    client.access.mockReturnValueOnce(accessOnChange.promise);

    const { rerender } = render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, worker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );

    await act(async () => {
      optionsInitial.resolve({
        capable: false,
        remaining: 0,
        reason: "devin-workspace-untrusted",
        eligibility: {
          executionSide: "agentkib",
          availability: { available: false, reason: "devin-workspace-untrusted" },
          toolsReady: true,
        },
        candidates: [{ sessionId: worker.id, reason: null }],
      });
      await optionsInitial.promise;
    });

    fireEvent.click(screen.getByRole("button", { name: trustCopy.trust }));
    expect(client.access).toHaveBeenCalledTimes(2);

    // Trigger options re-read where the lead is now available (no longer untrusted).
    const updatedWorker = {
      ...worker,
      continuation: { status: "running", executionLocation: "agentkib" as const },
    };
    rerender(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, updatedWorker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    await act(async () => {
      optionsRecovered.resolve({
        capable: true,
        remaining: 4,
        eligibility: {
          executionSide: "agentkib",
          availability: { available: true },
          toolsReady: true,
        },
        candidates: [{ sessionId: worker.id, reason: null }],
      });
      await optionsRecovered.promise;
    });

    await act(async () => {
      accessOnChange.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await accessOnChange.promise;
    });
    expect(client.devinTerminal).not.toHaveBeenCalled();
  });

  it("does not authorize devinTerminal from cached eligibility while fresh options read is pending on reopen", async () => {
    const devinLead = { ...summary("devin"), id: "devin-lead-cache", title: "Devin Lead Cache" };
    const worker = { ...summary("codex"), id: "worker-cache", title: "Codex Worker" };
    const trustCopy = devinTerminalCopy("en-US");
    const options1 = deferred<unknown>();
    const options2 = deferred<unknown>();
    const options3 = deferred<unknown>();
    const access3 = deferred<{ status: string; bootId: string; csrfToken: string }>();
    const trust3Dispatched = deferred<void>();
    const trust3 = deferred<{ terminal: string }>();

    claudeRequest
      .mockReturnValueOnce(options1.promise)
      .mockReturnValueOnce(options2.promise)
      .mockReturnValueOnce(options3.promise);
    client.access.mockReturnValueOnce(access3.promise);
    client.devinTerminal.mockImplementationOnce(() => {
      trust3Dispatched.resolve();
      return trust3.promise;
    });

    // First open populates assignmentCache with devin-workspace-untrusted.
    const first = render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, worker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    await act(async () => {
      options1.resolve({
        capable: false,
        remaining: 0,
        reason: "devin-workspace-untrusted",
        eligibility: {
          executionSide: "agentkib",
          availability: { available: false, reason: "devin-workspace-untrusted" },
          toolsReady: true,
        },
        candidates: [{ sessionId: worker.id, reason: null }],
      });
      await options1.promise;
    });
    expect(
      within(screen.getByRole("dialog")).getByRole("button", { name: trustCopy.trust }),
    ).toBeVisible();
    first.unmount();

    // Reopen with fresh options2 still pending -> cached eligibility must NOT authorize trust button or terminal dispatch.
    const second = render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, worker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    const reopenedDialog = screen.getByRole("dialog");
    expect(
      within(reopenedDialog).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();
    expect(client.access).not.toHaveBeenCalled();
    expect(client.devinTerminal).not.toHaveBeenCalled();

    // Fresh options2 returns unverified -> still no trust button and zero terminal calls.
    await act(async () => {
      options2.resolve({
        capable: false,
        remaining: 0,
        reason: "devin-workspace-trust-unverified",
        eligibility: {
          executionSide: "agentkib",
          availability: { available: false, reason: "devin-workspace-trust-unverified" },
          toolsReady: true,
        },
        candidates: [{ sessionId: worker.id, reason: null }],
      });
      await options2.promise;
    });
    expect(
      within(reopenedDialog).getByText("Unable to verify Devin workspace trust"),
    ).toBeVisible();
    expect(
      within(reopenedDialog).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();
    expect(client.devinTerminal).not.toHaveBeenCalled();
    second.unmount();

    // Reopen again -> fresh options3 confirms untrusted -> button appears only after fresh read completes.
    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, worker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    const thirdDialog = screen.getByRole("dialog");
    expect(
      within(thirdDialog).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();

    await act(async () => {
      options3.resolve({
        capable: false,
        remaining: 0,
        reason: "devin-workspace-untrusted",
        eligibility: {
          executionSide: "agentkib",
          availability: { available: false, reason: "devin-workspace-untrusted" },
          toolsReady: true,
        },
        candidates: [{ sessionId: worker.id, reason: null }],
      });
      await options3.promise;
    });
    fireEvent.click(within(thirdDialog).getByRole("button", { name: trustCopy.trust }));
    await act(async () => {
      access3.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await trust3Dispatched.promise;
    });
    expect(client.devinTerminal).toHaveBeenCalledTimes(1);
    expect(client.devinTerminal).toHaveBeenCalledWith({
      action: "trust",
      sessionId: devinLead.id,
    });
    await act(async () => {
      trust3.resolve({ terminal: "Terminal.app" });
      await trust3.promise;
    });
    expect(within(thirdDialog).getByRole("status")).toHaveTextContent(
      trustCopy.opened.replace("{terminal}", "Terminal.app"),
    );
  });

  it("invalidates prior trust clicks and late feedback when eligibility is revoked and later re-confirmed for the same sessionId", async () => {
    const devinLead = { ...summary("devin"), id: "devin-lead-aba", title: "Devin Lead ABA" };
    const worker = { ...summary("codex"), id: "worker-aba", title: "Codex Worker" };
    const trustCopy = devinTerminalCopy("en-US");
    const options1 = deferred<unknown>();
    const options2 = deferred<unknown>();
    const options3 = deferred<unknown>();
    const options4 = deferred<unknown>();
    const options5 = deferred<unknown>();
    const access1 = deferred<{ status: string; bootId: string; csrfToken: string }>();
    const access2 = deferred<{ status: string; bootId: string; csrfToken: string }>();
    const trust2Dispatched = deferred<void>();
    const trust2 = deferred<{ terminal: string }>();

    claudeRequest
      .mockReturnValueOnce(options1.promise)
      .mockReturnValueOnce(options2.promise)
      .mockReturnValueOnce(options3.promise)
      .mockReturnValueOnce(options4.promise)
      .mockReturnValueOnce(options5.promise);
    client.access.mockReturnValueOnce(access1.promise).mockReturnValueOnce(access2.promise);
    client.devinTerminal.mockImplementationOnce(() => {
      trust2Dispatched.resolve();
      return trust2.promise;
    });

    const untrustedPayload = () => ({
      capable: false,
      remaining: 0,
      reason: "devin-workspace-untrusted",
      eligibility: {
        executionSide: "agentkib",
        availability: { available: false, reason: "devin-workspace-untrusted" },
        toolsReady: true,
      },
      candidates: [{ sessionId: worker.id, reason: null }],
    });
    const unverifiedPayload = () => ({
      capable: false,
      remaining: 0,
      reason: "devin-workspace-trust-unverified",
      eligibility: {
        executionSide: "agentkib",
        availability: { available: false, reason: "devin-workspace-trust-unverified" },
        toolsReady: true,
      },
      candidates: [{ sessionId: worker.id, reason: null }],
    });

    const { rerender } = render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, worker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );

    // Gen 1: confirmed untrusted -> click starts access1.
    await act(async () => {
      options1.resolve(untrustedPayload());
      await options1.promise;
    });
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: trustCopy.trust }));
    expect(client.access).toHaveBeenCalledTimes(1);
    expect(client.devinTerminal).toHaveBeenCalledTimes(0);

    // Revoke via fresh read #2 (unverified).
    rerender(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[
            devinLead,
            { ...worker, continuation: { status: "running", executionLocation: "agentkib" } },
          ]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    await act(async () => {
      options2.resolve(unverifiedPayload());
      await options2.promise;
    });
    expect(within(dialog).queryByRole("button", { name: trustCopy.trust })).not.toBeInTheDocument();

    // Re-confirm same sessionId via fresh read #3 (untrusted) while access1 is still unsettled.
    rerender(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[
            devinLead,
            { ...worker, continuation: { status: "idle", executionLocation: "agentkib" } },
          ]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    await act(async () => {
      options3.resolve(untrustedPayload());
      await options3.promise;
    });
    const reconfirmedBtn = within(dialog).getByRole("button", { name: trustCopy.trust });
    expect(reconfirmedBtn).toBeEnabled();

    // Resolving old access1 MUST NOT resurrect dispatch or show stale feedback.
    await act(async () => {
      access1.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await access1.promise;
    });
    expect(client.devinTerminal).toHaveBeenCalledTimes(0);
    expect(within(dialog).queryByRole("status")).not.toBeInTheDocument();

    // User clicks again under the re-confirmed generation -> dispatches once.
    fireEvent.click(reconfirmedBtn);
    expect(client.access).toHaveBeenCalledTimes(2);
    await act(async () => {
      access2.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await trust2Dispatched.promise;
    });
    expect(client.devinTerminal).toHaveBeenCalledTimes(1);
    expect(client.devinTerminal).toHaveBeenCalledWith({
      action: "trust",
      sessionId: devinLead.id,
    });

    // While trust2 is still pending, revoke (#4) and re-confirm (#5) -> late trust2 result must NOT display feedback on the new generation.
    rerender(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[
            devinLead,
            {
              ...worker,
              continuation: { status: "waiting_approval", executionLocation: "agentkib" },
            },
          ]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    await act(async () => {
      options4.resolve(unverifiedPayload());
      await options4.promise;
    });
    rerender(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[
            devinLead,
            { ...worker, continuation: { status: "completed", executionLocation: "agentkib" } },
          ]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    await act(async () => {
      options5.resolve(untrustedPayload());
      await options5.promise;
    });
    expect(within(dialog).getByRole("button", { name: trustCopy.trust })).toBeEnabled();

    await act(async () => {
      trust2.resolve({ terminal: "Terminal.app" });
      await trust2.promise;
    });
    expect(within(dialog).queryByRole("status")).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: trustCopy.trust })).toBeEnabled();
  });

  it("invalidates trust eligibility across A -> B -> A candidate state round-trips while intermediate reads are pending", async () => {
    const devinLead = { ...summary("devin"), id: "devin-lead-roundtrip", title: "Devin Lead RT" };
    const idleWorker = {
      ...summary("codex"),
      id: "worker-rt",
      title: "Codex Worker RT",
      continuation: { status: "idle", executionLocation: "agentkib" as const },
    };
    const runningWorker = {
      ...idleWorker,
      continuation: { status: "running", executionLocation: "agentkib" as const },
    };
    const trustCopy = devinTerminalCopy("en-US");
    const optionsA1 = deferred<unknown>();
    const optionsB1 = deferred<unknown>();
    const optionsA2 = deferred<unknown>();
    const optionsB2 = deferred<unknown>();
    const optionsA3 = deferred<unknown>();
    const accessFresh = deferred<{ status: string; bootId: string; csrfToken: string }>();
    const trustDispatched = deferred<void>();
    const trustResult = deferred<{ terminal: string }>();

    claudeRequest
      .mockReturnValueOnce(optionsA1.promise)
      .mockReturnValueOnce(optionsB1.promise)
      .mockReturnValueOnce(optionsA2.promise)
      .mockReturnValueOnce(optionsB2.promise)
      .mockReturnValueOnce(optionsA3.promise);
    client.access.mockReturnValueOnce(accessFresh.promise);
    client.devinTerminal.mockImplementationOnce(() => {
      trustDispatched.resolve();
      return trustResult.promise;
    });

    const untrustedPayload = () => ({
      capable: false,
      remaining: 0,
      reason: "devin-workspace-untrusted",
      eligibility: {
        executionSide: "agentkib",
        availability: { available: false, reason: "devin-workspace-untrusted" },
        toolsReady: true,
      },
      candidates: [{ sessionId: idleWorker.id, reason: null }],
    });
    const unverifiedPayload = () => ({
      capable: false,
      remaining: 0,
      reason: "devin-workspace-trust-unverified",
      eligibility: {
        executionSide: "agentkib",
        availability: { available: false, reason: "devin-workspace-trust-unverified" },
        toolsReady: true,
      },
      candidates: [{ sessionId: idleWorker.id, reason: null }],
    });

    const { rerender } = render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, idleWorker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );

    // State A (#1): fresh read confirms untrusted -> trust button appears.
    await act(async () => {
      optionsA1.resolve(untrustedPayload());
      await optionsA1.promise;
    });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: trustCopy.trust })).toBeVisible();

    // State B (#1): candidate switches to running, read stays pending -> trust button disappears.
    rerender(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, runningWorker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    expect(within(dialog).queryByRole("button", { name: trustCopy.trust })).not.toBeInTheDocument();

    // Return to State A (#2) while B (#1) is still pending -> new read A (#2) is pending;
    // stale response from A (#1) MUST NOT re-authorize the trust button or dispatch requests.
    rerender(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, idleWorker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    expect(within(dialog).queryByRole("button", { name: trustCopy.trust })).not.toBeInTheDocument();
    expect(client.access).toHaveBeenCalledTimes(0);
    expect(client.devinTerminal).toHaveBeenCalledTimes(0);

    // Late settlement of superseded B (#1) while A (#2) is pending must also stay ignored.
    await act(async () => {
      optionsB1.resolve(untrustedPayload());
      await optionsB1.promise;
    });
    expect(within(dialog).queryByRole("button", { name: trustCopy.trust })).not.toBeInTheDocument();
    expect(client.access).toHaveBeenCalledTimes(0);
    expect(client.devinTerminal).toHaveBeenCalledTimes(0);

    // Fresh A (#2) settles with unverified -> still no trust button and zero requests.
    await act(async () => {
      optionsA2.resolve(unverifiedPayload());
      await optionsA2.promise;
    });
    expect(within(dialog).getByText("Unable to verify Devin workspace trust")).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: trustCopy.trust })).not.toBeInTheDocument();
    expect(client.access).toHaveBeenCalledTimes(0);
    expect(client.devinTerminal).toHaveBeenCalledTimes(0);

    // Second round-trip B (#2, pending) -> A (#3, pending) -> fresh A (#3) settles with untrusted.
    rerender(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, runningWorker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    rerender(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, idleWorker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    expect(within(dialog).queryByRole("button", { name: trustCopy.trust })).not.toBeInTheDocument();
    expect(client.access).toHaveBeenCalledTimes(0);
    expect(client.devinTerminal).toHaveBeenCalledTimes(0);

    await act(async () => {
      optionsA3.resolve(untrustedPayload());
      await optionsA3.promise;
    });
    const freshBtn = within(dialog).getByRole("button", { name: trustCopy.trust });
    expect(freshBtn).toBeEnabled();
    fireEvent.click(freshBtn);
    expect(client.access).toHaveBeenCalledTimes(1);
    await act(async () => {
      accessFresh.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await trustDispatched.promise;
    });
    expect(client.devinTerminal).toHaveBeenCalledTimes(1);
    expect(client.devinTerminal).toHaveBeenCalledWith({
      action: "trust",
      sessionId: devinLead.id,
    });
    await act(async () => {
      trustResult.resolve({ terminal: "Terminal.app" });
      await trustResult.promise;
    });
    expect(within(dialog).getByRole("status")).toHaveTextContent(
      trustCopy.opened.replace("{terminal}", "Terminal.app"),
    );
    expect(within(dialog).getByText("Devin does not trust this project folder")).toBeVisible();
  });

  it("does not re-read assignment eligibility when locale syncs, while translating refusal phrases, errors, and trust feedback live", async () => {
    const devinLead = { ...summary("devin"), id: "devin-lead-locale", title: "Devin Lead Locale" };
    const worker = { ...summary("codex"), id: "worker-locale", title: "Codex Worker Locale" };
    const zhTrust = devinTerminalCopy("zh-CN");
    const enTrust = devinTerminalCopy("en-US");
    const untrustedPayload = () => ({
      capable: false,
      remaining: 0,
      reason: "devin-workspace-untrusted",
      eligibility: {
        executionSide: "agentkib",
        availability: { available: false, reason: "devin-workspace-untrusted" },
        toolsReady: true,
      },
      candidates: [{ sessionId: worker.id, reason: null }],
    });

    try {
      // Case 1: confirmed untrusted in zh-CN -> runtime syncs locale to en-US without issuing a second host read.
      await act(async () => {
        await initializeI18n("zh-CN");
      });
      const options1 = deferred<unknown>();
      const strayReread = deferred<unknown>();
      const access1 = deferred<{ status: string; bootId: string; csrfToken: string }>();
      const trust1Dispatched = deferred<void>();
      const trust1 = deferred<{ terminal: string }>();
      claudeRequest.mockReturnValueOnce(options1.promise).mockReturnValueOnce(strayReread.promise);
      client.access.mockReturnValueOnce(access1.promise);
      client.devinTerminal.mockImplementationOnce(() => {
        trust1Dispatched.resolve();
        return trust1.promise;
      });

      const first = render(
        <AppDialogProvider>
          <SessionWorkerAssignmentDialog
            session={devinLead}
            sessions={[devinLead, worker]}
            onClose={() => {}}
          />
        </AppDialogProvider>,
      );

      await act(async () => {
        options1.resolve(untrustedPayload());
        await options1.promise;
      });
      const dialog1 = screen.getByRole("dialog");
      expect(within(dialog1).getByText("Devin 未信任这个项目目录")).toBeVisible();
      expect(within(dialog1).getByRole("button", { name: zhTrust.trust })).toBeVisible();
      expect(claudeRequest).toHaveBeenCalledTimes(1);

      await act(async () => {
        await initializeI18n("en-US");
      });
      expect(claudeRequest).toHaveBeenCalledTimes(1);
      expect(within(dialog1).getByText("Devin does not trust this project folder")).toBeVisible();
      const enTrustBtn = within(dialog1).getByRole("button", { name: enTrust.trust });
      expect(enTrustBtn).toBeEnabled();

      fireEvent.click(enTrustBtn);
      expect(client.access).toHaveBeenCalledTimes(1);
      await act(async () => {
        access1.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
        await trust1Dispatched.promise;
      });
      await act(async () => {
        trust1.resolve({ terminal: "Terminal.app" });
        await trust1.promise;
      });
      expect(within(dialog1).getByRole("status")).toHaveTextContent(
        enTrust.opened.replace("{terminal}", "Terminal.app"),
      );
      first.unmount();

      // Case 2: locale sync while an access() handshake is already in flight -> no extra read, feedback uses new locale.
      claudeRequest.mockReset();
      client.access.mockReset();
      client.devinTerminal.mockReset();
      await act(async () => {
        await initializeI18n("zh-CN");
      });
      const lead2 = { ...devinLead, id: "devin-lead-locale-inflight" };
      const options2 = deferred<unknown>();
      const access2 = deferred<{ status: string; bootId: string; csrfToken: string }>();
      const trust2Dispatched = deferred<void>();
      const trust2 = deferred<{ terminal: string }>();
      claudeRequest.mockReturnValueOnce(options2.promise);
      client.access.mockReturnValueOnce(access2.promise);
      client.devinTerminal.mockImplementationOnce(() => {
        trust2Dispatched.resolve();
        return trust2.promise;
      });

      const second = render(
        <AppDialogProvider>
          <SessionWorkerAssignmentDialog
            session={lead2}
            sessions={[lead2, worker]}
            onClose={() => {}}
          />
        </AppDialogProvider>,
      );
      await act(async () => {
        options2.resolve(untrustedPayload());
        await options2.promise;
      });
      const dialog2 = screen.getByRole("dialog");
      fireEvent.click(within(dialog2).getByRole("button", { name: zhTrust.trust }));
      expect(client.access).toHaveBeenCalledTimes(1);
      expect(client.devinTerminal).toHaveBeenCalledTimes(0);

      await act(async () => {
        await initializeI18n("en-US");
      });
      expect(claudeRequest).toHaveBeenCalledTimes(1);

      await act(async () => {
        access2.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
        await trust2Dispatched.promise;
      });
      await act(async () => {
        trust2.resolve({ terminal: "Terminal.app" });
        await trust2.promise;
      });
      expect(client.devinTerminal).toHaveBeenCalledTimes(1);
      expect(within(dialog2).getByRole("status")).toHaveTextContent(
        enTrust.opened.replace("{terminal}", "Terminal.app"),
      );
      second.unmount();

      // Case 3: locale sync while a read failure alert is displayed translates the alert without re-reading.
      claudeRequest.mockReset();
      await act(async () => {
        await initializeI18n("zh-CN");
      });
      const lead3 = { ...devinLead, id: "devin-lead-locale-error" };
      const options3 = deferred<unknown>();
      claudeRequest.mockReturnValueOnce(options3.promise);

      render(
        <AppDialogProvider>
          <SessionWorkerAssignmentDialog
            session={lead3}
            sessions={[lead3, worker]}
            onClose={() => {}}
          />
        </AppDialogProvider>,
      );
      await act(async () => {
        options3.reject(new ApiError(409, "lead-not-controllable"));
        await options3.promise.catch(() => undefined);
      });
      const dialog3 = screen.getByRole("dialog");
      expect(within(dialog3).getByRole("alert")).toHaveTextContent("不可控制");
      expect(claudeRequest).toHaveBeenCalledTimes(1);

      await act(async () => {
        await initializeI18n("en-US");
      });
      expect(claudeRequest).toHaveBeenCalledTimes(1);
      expect(within(dialog3).getByRole("alert")).toHaveTextContent("Not controllable");
    } finally {
      await act(async () => {
        await initializeI18n("en-US");
      });
    }
  });

  it("invalidates in-flight trust handshakes and hides the trust button while a reload or state re-read is still pending", async () => {
    const devinLead = { ...summary("devin"), id: "devin-lead-pending-hs", title: "Devin Lead HS" };
    const assignedWorker = {
      ...summary("codex"),
      id: "worker-assigned-hs",
      title: "Assigned Worker HS",
      orchestration: { role: "worker" as const, leadId: devinLead.id, name: "worker-1" },
    };
    const trustCopy = devinTerminalCopy("en-US");
    const untrustedWithAssigned = () => ({
      capable: false,
      remaining: 0,
      reason: "devin-workspace-untrusted",
      eligibility: {
        executionSide: "agentkib",
        availability: { available: false, reason: "devin-workspace-untrusted" },
        toolsReady: true,
      },
      candidates: [{ sessionId: assignedWorker.id, reason: null, assigned: true }],
    });
    const unverifiedPayload = () => ({
      capable: false,
      remaining: 0,
      reason: "devin-workspace-trust-unverified",
      eligibility: {
        executionSide: "agentkib",
        availability: { available: false, reason: "devin-workspace-trust-unverified" },
        toolsReady: true,
      },
      candidates: [{ sessionId: assignedWorker.id, reason: null }],
    });

    // Case 1: removing an assigned worker while an access() handshake is in flight revokes trust
    // immediately while the mutation is busy and keeps it revoked while the reload read is pending.
    const opts1 = deferred<unknown>();
    const removeResult = deferred<unknown>();
    const opts2 = deferred<unknown>();
    const opts3 = deferred<unknown>();
    const removeResult2 = deferred<unknown>();
    const opts4 = deferred<unknown>();
    const accessDuringBusy = deferred<{ status: string; bootId: string; csrfToken: string }>();
    const accessDuringReload = deferred<{ status: string; bootId: string; csrfToken: string }>();
    claudeRequest
      .mockReturnValueOnce(opts1.promise)
      .mockReturnValueOnce(removeResult.promise)
      .mockReturnValueOnce(opts2.promise)
      .mockReturnValueOnce(opts3.promise)
      .mockReturnValueOnce(removeResult2.promise)
      .mockReturnValueOnce(opts4.promise);
    client.access
      .mockReturnValueOnce(accessDuringBusy.promise)
      .mockReturnValueOnce(accessDuringReload.promise);

    const first = render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={devinLead}
          sessions={[devinLead, assignedWorker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    await act(async () => {
      opts1.resolve(untrustedWithAssigned());
      await opts1.promise;
    });
    const dialog1 = screen.getByRole("dialog");
    fireEvent.click(within(dialog1).getByRole("button", { name: trustCopy.trust }));
    expect(client.access).toHaveBeenCalledTimes(1);
    expect(client.devinTerminal).toHaveBeenCalledTimes(0);

    fireEvent.click(within(dialog1).getByRole("button", { name: assignedWorker.title }));
    const confirmDialog1 = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog1).getByRole("button", { name: "Remove" }));

    // While lead-worker-remove is still in flight (busy=true), settling access() must not dispatch.
    await act(async () => {
      accessDuringBusy.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await accessDuringBusy.promise;
    });
    expect(client.devinTerminal).toHaveBeenCalledTimes(0);

    await act(async () => {
      removeResult.resolve({ lead: { sessionId: devinLead.id } });
      await removeResult.promise;
    });
    expect(
      within(dialog1).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();
    await act(async () => {
      opts2.resolve(unverifiedPayload());
      await opts2.promise;
    });
    expect(
      within(dialog1).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();
    expect(client.devinTerminal).toHaveBeenCalledTimes(0);
    first.unmount();

    // Case 1b: settling old access() while the post-remove reload read is still pending must not dispatch.
    const leadReload = { ...devinLead, id: "devin-lead-pending-reload-hs" };
    const workerReload = {
      ...assignedWorker,
      id: "worker-assigned-reload-hs",
      orchestration: { role: "worker" as const, leadId: leadReload.id, name: "worker-2" },
    };
    const secondMount = render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={leadReload}
          sessions={[leadReload, workerReload]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    await act(async () => {
      opts3.resolve({
        ...untrustedWithAssigned(),
        candidates: [{ sessionId: workerReload.id, reason: null, assigned: true }],
      });
      await opts3.promise;
    });
    const dialog1b = screen.getByRole("dialog");
    fireEvent.click(within(dialog1b).getByRole("button", { name: trustCopy.trust }));
    expect(client.access).toHaveBeenCalledTimes(2);
    fireEvent.click(within(dialog1b).getByRole("button", { name: workerReload.title }));
    const confirmDialog2 = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog2).getByRole("button", { name: "Remove" }));
    await act(async () => {
      removeResult2.resolve({ lead: { sessionId: leadReload.id } });
      await removeResult2.promise;
    });
    expect(
      within(dialog1b).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();
    await act(async () => {
      accessDuringReload.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await accessDuringReload.promise;
    });
    expect(client.devinTerminal).toHaveBeenCalledTimes(0);
    await act(async () => {
      opts4.resolve({
        ...unverifiedPayload(),
        candidates: [{ sessionId: workerReload.id, reason: null }],
      });
      await opts4.promise;
    });
    expect(
      within(dialog1b).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();
    expect(client.devinTerminal).toHaveBeenCalledTimes(0);
    secondMount.unmount();

    // Case 2: candidate state change triggers pending re-read while access() is in flight ->
    // resolving old access() while re-read is still pending dispatches 0 times; fresh confirmation allows a new click.
    claudeRequest.mockReset();
    client.access.mockReset();
    client.devinTerminal.mockReset();
    const lead2 = { ...devinLead, id: "devin-lead-pending-state-hs" };
    const idleWorker = {
      ...summary("codex"),
      id: "worker-state-hs",
      title: "State Worker HS",
      continuation: { status: "idle", executionLocation: "agentkib" as const },
    };
    const runningWorker = {
      ...idleWorker,
      continuation: { status: "running", executionLocation: "agentkib" as const },
    };
    const stateOpts1 = deferred<unknown>();
    const stateOpts2 = deferred<unknown>();
    const stateOpts3 = deferred<unknown>();
    const accessOld = deferred<{ status: string; bootId: string; csrfToken: string }>();
    const accessFresh = deferred<{ status: string; bootId: string; csrfToken: string }>();
    const trustFreshDispatched = deferred<void>();
    const trustFresh = deferred<{ terminal: string }>();
    claudeRequest
      .mockReturnValueOnce(stateOpts1.promise)
      .mockReturnValueOnce(stateOpts2.promise)
      .mockReturnValueOnce(stateOpts3.promise);
    client.access.mockReturnValueOnce(accessOld.promise).mockReturnValueOnce(accessFresh.promise);
    client.devinTerminal.mockImplementationOnce(() => {
      trustFreshDispatched.resolve();
      return trustFresh.promise;
    });

    const { rerender } = render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={lead2}
          sessions={[lead2, idleWorker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    await act(async () => {
      stateOpts1.resolve({
        capable: false,
        remaining: 0,
        reason: "devin-workspace-untrusted",
        eligibility: {
          executionSide: "agentkib",
          availability: { available: false, reason: "devin-workspace-untrusted" },
          toolsReady: true,
        },
        candidates: [{ sessionId: idleWorker.id, reason: null }],
      });
      await stateOpts1.promise;
    });
    const dialog2 = screen.getByRole("dialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: trustCopy.trust }));
    expect(client.access).toHaveBeenCalledTimes(1);

    rerender(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={lead2}
          sessions={[lead2, runningWorker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    expect(
      within(dialog2).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();

    await act(async () => {
      accessOld.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await accessOld.promise;
    });
    expect(client.devinTerminal).toHaveBeenCalledTimes(0);

    rerender(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={lead2}
          sessions={[lead2, idleWorker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    expect(
      within(dialog2).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();

    await act(async () => {
      stateOpts3.resolve({
        capable: false,
        remaining: 0,
        reason: "devin-workspace-untrusted",
        eligibility: {
          executionSide: "agentkib",
          availability: { available: false, reason: "devin-workspace-untrusted" },
          toolsReady: true,
        },
        candidates: [{ sessionId: idleWorker.id, reason: null }],
      });
      await stateOpts3.promise;
    });
    fireEvent.click(within(dialog2).getByRole("button", { name: trustCopy.trust }));
    await act(async () => {
      accessFresh.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await trustFreshDispatched.promise;
    });
    expect(client.devinTerminal).toHaveBeenCalledTimes(1);
    expect(client.devinTerminal).toHaveBeenCalledWith({
      action: "trust",
      sessionId: lead2.id,
    });
    await act(async () => {
      trustFresh.resolve({ terminal: "Terminal.app" });
      await trustFresh.promise;
    });
    expect(within(dialog2).getByRole("status")).toHaveTextContent(
      trustCopy.opened.replace("{terminal}", "Terminal.app"),
    );
  });

  it("does not trigger a redundant same-key eligibility re-read when canceling workspace resume confirmation in Strict Mode", async () => {
    const user = userEvent.setup();
    const lead = { ...summary("claude-code"), id: "lead-cancel-resume-strict" };
    const resumable = { ...summary("codex"), id: "worker-cancel-resume", title: "Resume Worker" };
    claudeRequest.mockImplementation(async ({ operation, sessionId }) => {
      if (operation === "lead-assignment-options") {
        return {
          capable: true,
          remaining: 2,
          candidates: [
            { sessionId: resumable.id, reason: "native-policy-sandbox-slash-tmp-mismatch" },
          ],
        };
      }
      if (operation === "codex-workspace-resume-preview") {
        return {
          sessionId,
          ticket: "synthetic-ticket",
          expiresAt: Date.now() + 120_000,
          restriction: "workspace-only",
        };
      }
      return { capable: true };
    });

    render(
      <StrictMode>
        <AppDialogProvider>
          <SessionWorkerAssignmentDialog
            session={lead}
            sessions={[lead, resumable]}
            onClose={() => {}}
          />
        </AppDialogProvider>
      </StrictMode>,
    );

    const row = await screen.findByRole("button", { name: resumable.title });
    expect(
      claudeRequest.mock.calls.filter(([call]) => call.operation === "lead-assignment-options"),
    ).toHaveLength(1);

    await user.click(row);
    await user.click(screen.getByRole("button", { name: "Assign" }));
    const confirmDialog = await screen.findByRole("alertdialog", { name: "Resume in workspace" });
    await user.click(within(confirmDialog).getByRole("button", { name: "Cancel" }));

    expect(
      claudeRequest.mock.calls.filter(([call]) => call.operation === "lead-assignment-options"),
    ).toHaveLength(1);
  });

  it("never passes lead sessionId on cross-workspace assign refusal; hides button when attribution is unclear and targets the confirmed Worker sessionId when identified", async () => {
    const leadInA = {
      ...summary("claude-code"),
      id: "lead-ws-a",
      workspace_id: "ws-a",
      title: "Lead A",
    };
    const devinWorkerInB = {
      ...summary("devin"),
      id: "worker-ws-b",
      workspace_id: "ws-b",
      title: "Devin Worker B",
    };
    const trustCopy = devinTerminalCopy("en-US");

    // Case 1: cross-workspace submit fails with devin-workspace-untrusted, reload does NOT attribute a single untrusted member -> keep refusal phrase, hide trust button!
    const opts1 = deferred<unknown>();
    const assignFail1 = deferred<unknown>();
    const reloadAmbiguous = deferred<unknown>();
    claudeRequest
      .mockReturnValueOnce(opts1.promise)
      .mockReturnValueOnce(assignFail1.promise)
      .mockReturnValueOnce(reloadAmbiguous.promise);

    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={leadInA}
          sessions={[leadInA, devinWorkerInB]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );

    await act(async () => {
      opts1.resolve({
        capable: true,
        remaining: 4,
        eligibility: {
          executionSide: "agentkib",
          availability: { available: true },
          toolsReady: true,
        },
        candidates: [
          {
            sessionId: devinWorkerInB.id,
            reason: null,
            eligibility: {
              executionSide: "agentkib",
              actions: { send: true },
              availability: { available: true },
            },
          },
        ],
      });
      await opts1.promise;
    });

    const dialog1 = screen.getByRole("dialog");
    fireEvent.click(within(dialog1).getByRole("button", { name: devinWorkerInB.title }));
    fireEvent.click(within(dialog1).getByRole("button", { name: "Assign" }));

    await act(async () => {
      assignFail1.reject(new ApiError(409, "devin-workspace-untrusted"));
      await assignFail1.promise.catch(() => undefined);
    });
    // Before reload settles, attribution is unknown -> refusal phrase shown, NO trust button.
    const alert1 = within(dialog1).getByRole("alert");
    expect(alert1).toHaveTextContent("Devin does not trust this project folder");
    expect(
      within(dialog1).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();

    // Reload still does not confirm which member is untrusted -> still NO trust button.
    await act(async () => {
      reloadAmbiguous.resolve({
        capable: true,
        remaining: 4,
        eligibility: {
          executionSide: "agentkib",
          availability: { available: true },
          toolsReady: true,
        },
        candidates: [
          {
            sessionId: devinWorkerInB.id,
            reason: null,
            eligibility: {
              executionSide: "agentkib",
              actions: { send: true },
              availability: { available: true },
            },
          },
        ],
      });
      await reloadAmbiguous.promise;
    });
    expect(within(dialog1).getByRole("alert")).toHaveTextContent(
      "Devin does not trust this project folder",
    );
    expect(
      within(dialog1).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();
    expect(client.devinTerminal).not.toHaveBeenCalled();

    cleanup();

    // Case 2: cross-workspace submit fails with devin-workspace-untrusted, reload confirms ONLY Devin Worker B is untrusted -> button targets worker-ws-b, NOT lead-ws-a!
    const opts2 = deferred<unknown>();
    const assignFail2 = deferred<unknown>();
    const reloadConfirmedWorker = deferred<unknown>();
    const accessWorker = deferred<{ status: string; bootId: string; csrfToken: string }>();
    const trustWorkerDispatched = deferred<void>();
    const trustWorkerResult = deferred<{ terminal: string }>();
    claudeRequest
      .mockReturnValueOnce(opts2.promise)
      .mockReturnValueOnce(assignFail2.promise)
      .mockReturnValueOnce(reloadConfirmedWorker.promise);
    client.access.mockReturnValueOnce(accessWorker.promise);
    client.devinTerminal.mockImplementationOnce(() => {
      trustWorkerDispatched.resolve();
      return trustWorkerResult.promise;
    });

    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={leadInA}
          sessions={[leadInA, devinWorkerInB]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );

    await act(async () => {
      opts2.resolve({
        capable: true,
        remaining: 4,
        eligibility: {
          executionSide: "agentkib",
          availability: { available: true },
          toolsReady: true,
        },
        candidates: [
          {
            sessionId: devinWorkerInB.id,
            reason: null,
            eligibility: {
              executionSide: "agentkib",
              actions: { send: true },
              availability: { available: true },
            },
          },
        ],
      });
      await opts2.promise;
    });

    const dialog2 = screen.getByRole("dialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: devinWorkerInB.title }));
    fireEvent.click(within(dialog2).getByRole("button", { name: "Assign" }));

    await act(async () => {
      assignFail2.reject(new ApiError(409, "devin-workspace-untrusted"));
      await assignFail2.promise.catch(() => undefined);
    });
    await act(async () => {
      reloadConfirmedWorker.resolve({
        capable: true,
        remaining: 4,
        eligibility: {
          executionSide: "agentkib",
          availability: { available: true },
          toolsReady: true,
        },
        candidates: [
          {
            sessionId: devinWorkerInB.id,
            reason: "devin-workspace-untrusted",
            eligibility: {
              executionSide: "agentkib",
              actions: { send: false },
              availability: { available: false, reason: "devin-workspace-untrusted" },
            },
          },
        ],
      });
      await reloadConfirmedWorker.promise;
    });

    const alert2 = within(dialog2).getByRole("alert");
    expect(alert2).toHaveTextContent("Devin does not trust this project folder");
    const workerTrustBtn = within(alert2).getByRole("button", { name: trustCopy.trust });
    fireEvent.click(workerTrustBtn);
    await act(async () => {
      accessWorker.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await trustWorkerDispatched.promise;
    });
    expect(client.devinTerminal).toHaveBeenCalledTimes(1);
    expect(client.devinTerminal).toHaveBeenCalledWith({
      action: "trust",
      sessionId: devinWorkerInB.id,
    });
    await act(async () => {
      trustWorkerResult.resolve({ terminal: "iTerm2" });
      await trustWorkerResult.promise;
    });
    expect(within(dialog2).getByRole("status")).toHaveTextContent(
      trustCopy.opened.replace("{terminal}", "iTerm2"),
    );
  });

  it("revokes Worker trust eligibility and in-flight handshakes when a same-ID Worker moves to another workspace while keeping title-only updates valid", async () => {
    const trustCopy = devinTerminalCopy("en-US");
    const leadInA = {
      ...summary("claude-code"),
      id: "lead-ws-a-move",
      workspace_id: "ws-a",
      title: "Lead A",
    };
    const makeWorker = (workspaceId: string, title = "Devin Worker B") => ({
      ...summary("devin"),
      id: "worker-ws-b",
      indexedSessionIds: ["worker-ws-b-alias"],
      workspace_id: workspaceId,
      title,
      continuation: { status: "idle", executionLocation: "agentkib" as const },
    });
    const availableOptions = (workerId: string) => ({
      capable: true,
      remaining: 4,
      eligibility: {
        executionSide: "agentkib",
        availability: { available: true },
        toolsReady: true,
      },
      candidates: [
        {
          sessionId: workerId,
          reason: null,
          eligibility: {
            executionSide: "agentkib",
            actions: { send: true },
            availability: { available: true },
          },
        },
      ],
    });
    const workerUntrustedOptions = (workerId: string) => ({
      capable: true,
      remaining: 4,
      eligibility: {
        executionSide: "agentkib",
        availability: { available: true },
        toolsReady: true,
      },
      candidates: [
        {
          sessionId: workerId,
          reason: "devin-workspace-untrusted",
          eligibility: {
            executionSide: "agentkib",
            actions: { send: false },
            availability: { available: false, reason: "devin-workspace-untrusted" },
          },
        },
      ],
    });
    const eligibilityCalls = () =>
      claudeRequest.mock.calls.filter(([call]) => call.operation === "lead-assignment-options");

    const mountConfirmedUntrustedWorker = async (
      leadId: string,
      worker: ConversationSessionSummary,
    ) => {
      claudeRequest.mockReset();
      client.access.mockReset();
      client.devinTerminal.mockReset();
      const lead = { ...leadInA, id: leadId };
      const initialRead = deferred<unknown>();
      const assignRejected = deferred<unknown>();
      const postSubmitRead = deferred<unknown>();
      claudeRequest
        .mockReturnValueOnce(initialRead.promise)
        .mockReturnValueOnce(assignRejected.promise)
        .mockReturnValueOnce(postSubmitRead.promise);

      const renderDialog = (sessions: ConversationSessionSummary[]) => (
        <AppDialogProvider>
          <SessionWorkerAssignmentDialog session={lead} sessions={sessions} onClose={() => {}} />
        </AppDialogProvider>
      );
      const view = render(renderDialog([lead, worker]));
      await act(async () => {
        initialRead.resolve(availableOptions(worker.id));
        await initialRead.promise;
      });
      const dialog = screen.getByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: worker.title }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Assign" }));
      await act(async () => {
        assignRejected.reject(new ApiError(409, "devin-workspace-untrusted"));
        await assignRejected.promise.catch(() => undefined);
      });
      await act(async () => {
        postSubmitRead.resolve(workerUntrustedOptions(worker.id));
        await postSubmitRead.promise;
      });
      expect(eligibilityCalls()).toHaveLength(2);
      expect(within(dialog).getByRole("button", { name: trustCopy.trust })).toBeEnabled();
      return {
        lead,
        dialog,
        rerender: (sessions: ConversationSessionSummary[]) => view.rerender(renderDialog(sessions)),
        unmount: view.unmount,
      };
    };

    // Case 1: same-ID Worker changes workspace_id before click -> immediately hides old trust button,
    // triggers a fresh 3rd read with pure ID/alias candidateIds, and never calls access() or devinTerminal().
    const workerInB1 = makeWorker("ws-b");
    const case1 = await mountConfirmedUntrustedWorker("lead-ws-move-before-click", workerInB1);
    const rereadAfterMove1 = deferred<unknown>();
    claudeRequest.mockReturnValueOnce(rereadAfterMove1.promise);
    case1.rerender([case1.lead, makeWorker("ws-c")]);
    expect(eligibilityCalls()).toHaveLength(3);
    expect(eligibilityCalls()[2]?.[0].candidateIds).toEqual(["worker-ws-b", "worker-ws-b-alias"]);
    expect(
      within(case1.dialog).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();
    expect(client.access).not.toHaveBeenCalled();
    expect(client.devinTerminal).not.toHaveBeenCalled();

    // Resolving the new read as trusted keeps the trust button hidden.
    await act(async () => {
      rereadAfterMove1.resolve(availableOptions(workerInB1.id));
      await rereadAfterMove1.promise;
    });
    expect(
      within(case1.dialog).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();
    expect(client.devinTerminal).not.toHaveBeenCalled();

    // Moving to another workspace whose fresh read explicitly confirms untrusted re-enables trust.
    const rereadConfirmedWsD = deferred<unknown>();
    const accessWsD = deferred<{ status: string; bootId: string; csrfToken: string }>();
    const trustWsDDispatched = deferred<void>();
    const trustWsDResult = deferred<{ terminal: string }>();
    claudeRequest.mockReturnValueOnce(rereadConfirmedWsD.promise);
    client.access.mockReturnValueOnce(accessWsD.promise);
    client.devinTerminal.mockImplementationOnce(() => {
      trustWsDDispatched.resolve();
      return trustWsDResult.promise;
    });
    case1.rerender([case1.lead, makeWorker("ws-d")]);
    expect(eligibilityCalls()).toHaveLength(4);
    expect(
      within(case1.dialog).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();
    await act(async () => {
      rereadConfirmedWsD.resolve(workerUntrustedOptions(workerInB1.id));
      await rereadConfirmedWsD.promise;
    });
    fireEvent.click(within(case1.dialog).getByRole("button", { name: trustCopy.trust }));
    await act(async () => {
      accessWsD.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await trustWsDDispatched.promise;
    });
    expect(client.devinTerminal).toHaveBeenCalledExactlyOnceWith({
      action: "trust",
      sessionId: workerInB1.id,
    });
    await act(async () => {
      trustWsDResult.resolve({ terminal: "Ghostty" });
      await trustWsDResult.promise;
    });
    case1.unmount();

    // Case 2: same-ID Worker changes workspace_id while access() handshake is in flight -> revokes
    // authorization, hides old button, triggers 3rd read, and settling access() dispatches 0 times;
    // a late stale ws-c response after bouncing back to ws-b must not re-authorize trust.
    const workerInB2 = makeWorker("ws-b");
    const case2 = await mountConfirmedUntrustedWorker("lead-ws-move-in-flight", workerInB2);
    const accessInFlight = deferred<{ status: string; bootId: string; csrfToken: string }>();
    const rereadWsC = deferred<unknown>();
    const rereadBackToWsB = deferred<unknown>();
    client.access.mockReturnValueOnce(accessInFlight.promise);
    claudeRequest
      .mockReturnValueOnce(rereadWsC.promise)
      .mockReturnValueOnce(rereadBackToWsB.promise);

    fireEvent.click(within(case2.dialog).getByRole("button", { name: trustCopy.trust }));
    expect(client.access).toHaveBeenCalledTimes(1);
    case2.rerender([case2.lead, makeWorker("ws-c")]);
    expect(eligibilityCalls()).toHaveLength(3);
    expect(
      within(case2.dialog).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();

    await act(async () => {
      accessInFlight.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await accessInFlight.promise;
    });
    expect(client.devinTerminal).not.toHaveBeenCalled();

    // Bounce back ws-c -> ws-b while ws-c read is still pending; late ws-c untrusted result is ignored.
    case2.rerender([case2.lead, makeWorker("ws-b")]);
    expect(eligibilityCalls()).toHaveLength(4);
    await act(async () => {
      rereadWsC.resolve(workerUntrustedOptions(workerInB2.id));
      await rereadWsC.promise;
    });
    expect(
      within(case2.dialog).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();
    await act(async () => {
      rereadBackToWsB.resolve(availableOptions(workerInB2.id));
      await rereadBackToWsB.promise;
    });
    expect(
      within(case2.dialog).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();
    expect(client.devinTerminal).not.toHaveBeenCalled();
    case2.unmount();

    // Control 1: title-only update on Worker B keeps the same workspace_id -> no extra read,
    // old button remains enabled, and handshake dispatches once to worker-ws-b.
    const workerInB3 = makeWorker("ws-b");
    const case3 = await mountConfirmedUntrustedWorker("lead-ws-title-only", workerInB3);
    const accessTitleOnly = deferred<{ status: string; bootId: string; csrfToken: string }>();
    const trustTitleDispatched = deferred<void>();
    const trustTitleResult = deferred<{ terminal: string }>();
    client.access.mockReturnValueOnce(accessTitleOnly.promise);
    client.devinTerminal.mockImplementationOnce(() => {
      trustTitleDispatched.resolve();
      return trustTitleResult.promise;
    });

    case3.rerender([case3.lead, makeWorker("ws-b", "Renamed Devin Worker B")]);
    expect(eligibilityCalls()).toHaveLength(2);
    fireEvent.click(within(case3.dialog).getByRole("button", { name: trustCopy.trust }));
    await act(async () => {
      accessTitleOnly.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await trustTitleDispatched.promise;
    });
    expect(client.devinTerminal).toHaveBeenCalledExactlyOnceWith({
      action: "trust",
      sessionId: workerInB3.id,
    });
    await act(async () => {
      trustTitleResult.resolve({ terminal: "iTerm2" });
      await trustTitleResult.promise;
    });
    case3.unmount();

    // Control 2: removing Worker B from the project group mid-handshake revokes authorization and dispatches 0 times.
    const workerInB4 = makeWorker("ws-b");
    const case4 = await mountConfirmedUntrustedWorker("lead-ws-removed", workerInB4);
    const accessRemoved = deferred<{ status: string; bootId: string; csrfToken: string }>();
    const rereadAfterRemove = deferred<unknown>();
    client.access.mockReturnValueOnce(accessRemoved.promise);
    claudeRequest.mockReturnValueOnce(rereadAfterRemove.promise);

    fireEvent.click(within(case4.dialog).getByRole("button", { name: trustCopy.trust }));
    expect(client.access).toHaveBeenCalledTimes(1);
    case4.rerender([case4.lead]);
    expect(eligibilityCalls()).toHaveLength(3);
    expect(
      within(case4.dialog).queryByRole("button", { name: trustCopy.trust }),
    ).not.toBeInTheDocument();
    await act(async () => {
      accessRemoved.resolve({ status: "approved", bootId: "boot", csrfToken: "" });
      await accessRemoved.promise;
    });
    expect(client.devinTerminal).not.toHaveBeenCalled();
    await act(async () => {
      rereadAfterRemove.resolve({ ...availableOptions(workerInB4.id), candidates: [] });
      await rereadAfterRemove.promise;
    });
    case4.unmount();
  });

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
      { ...summary("codex"), id: "w-unsupported", title: "Unsupported Worker" },
      { ...summary("codex"), id: "w-outcome", title: "Unconfirmed Worker" },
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
            sessionId: "w-unsupported",
            reason: "worker-agent-unsupported",
            eligibility: {
              executionSide: null,
              actions: {},
              availability: { available: false, reason: "worker-agent-unsupported" },
            },
          },
          {
            sessionId: "w-outcome",
            reason: "control-outcome-unconfirmed",
            eligibility: {
              executionSide: "agentkib",
              actions: {},
              availability: { available: false, reason: "control-outcome-unconfirmed" },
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
    expect(
      within(within(dialog).getByRole("button", { name: "Unsupported Worker" })).getByText(
        "Role unavailable",
      ),
    ).toBeVisible();
    expect(
      within(within(dialog).getByRole("button", { name: "Unconfirmed Worker" })).getByText(
        "Outcome unconfirmed",
      ),
    ).toBeVisible();
    for (const name of [
      "Terminal Claude",
      "Devin Worker",
      "Busy Codex",
      "Disabled AG",
      "Unsupported Worker",
      "Unconfirmed Worker",
    ]) {
      expect(within(dialog).getByRole("button", { name })).toBeDisabled();
    }

    await user.click(within(dialog).getByRole("button", { name: "Ready Codex" }));
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("Assignment changed");
    expect(within(alert).getByRole("button", { name: "Refresh" })).toBeEnabled();

    await user.click(within(dialog).getByRole("button", { name: "Ready Codex" }));
    await user.click(within(dialog).getByRole("button", { name: "Assign" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Action did not complete");
  });

  it("does not authorize a candidate when the live eligibility projection is missing", async () => {
    const session = { ...summary("codex"), id: "lead", title: "Codex Lead" };
    const worker = { ...summary("codex"), id: "worker", title: "Unproven Worker" };
    claudeRequest.mockResolvedValueOnce({
      capable: true,
      remaining: 1,
      eligibility: {
        executionSide: "agentkib",
        availability: { available: true },
        toolsReady: true,
      },
      // A static Worker declaration and a null legacy reason are not live proof.
      candidates: [{ sessionId: worker.id, reason: null }],
    });

    render(
      <AppDialogProvider>
        <SessionWorkerAssignmentDialog
          session={session}
          sessions={[session, worker]}
          onClose={() => {}}
        />
      </AppDialogProvider>,
    );
    const dialog = await screen.findByRole("dialog");
    const candidate = await within(dialog).findByRole("button", { name: worker.title });
    expect(candidate).toBeDisabled();
    expect(within(candidate).getByText("Disconnected")).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Assign" })).toBeDisabled();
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
            {
              sessionId: "free-worker",
              reason: null,
              eligibility: {
                executionSide: "agentkib",
                actions: { send: true },
                availability: { available: true },
              },
            },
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
        candidates: [
          {
            sessionId: "cand-1",
            reason: null,
            eligibility: {
              executionSide: "agentkib",
              actions: { send: true },
              availability: { available: true },
            },
          },
        ],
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
        {
          sessionId: "w-1",
          reason,
          ...(reason === null
            ? {
                eligibility: {
                  executionSide: "agentkib" as const,
                  actions: { send: true },
                  availability: { available: true },
                },
              }
            : {}),
        },
        {
          sessionId: "w-2",
          reason: null,
          eligibility: {
            executionSide: "agentkib" as const,
            actions: { send: true },
            availability: { available: true },
          },
        },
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
      candidates: (params.candidateIds ?? []).map((sessionId) => ({
        sessionId,
        reason: null,
        eligibility: {
          executionSide: "agentkib" as const,
          actions: { send: true },
          availability: { available: true },
        },
      })),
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
      await within(dialog).findByText("4 Worker slots remaining");
      const labels = dialog.querySelectorAll("[data-lead-tools-ready]");
      if (toolsReady === false) {
        expect([...labels].map((label) => label.textContent)).toEqual(["Tools not ready"]);
        expect(labels[0]).toHaveAttribute("data-lead-tools-ready", "not-ready");
      } else expect(labels).toHaveLength(0);
      expect(within(dialog).queryByText("Tools ready")).not.toBeInTheDocument();
      expect(within(dialog).queryByText("Tools unconfirmed")).not.toBeInTheDocument();
    },
  );

  it("offers inline confirmed desktop sign-in for login-refused worker candidates, keeps rechecking across premature foreground returns until eligible, and never auto-assigns", async () => {
    const user = userEvent.setup();
    let statusCalls = 0;
    const statusDone: Promise<unknown>[] = [];
    let launchDeferred = deferred<{ started: "terminal" }>();
    const agentAccount = vi.fn(({ action }: { agent: string; action: string }) => {
      if (action === "status") {
        statusCalls += 1;
        const p = Promise.resolve({ state: "signed-out", loginAvailable: true });
        statusDone.push(p);
        return p;
      }
      return launchDeferred.promise;
    });
    vi.stubGlobal("agentkibDesktop", { home: { agentAccount } });
    try {
      const lead = { ...summary("claude-code"), id: "lead-login", title: "Lead Session" };
      const agyWorker = {
        ...summary("antigravity"),
        id: "w-agy-login",
        title: "AGY Worker",
      };
      const devinWorker = {
        ...summary("devin"),
        id: "w-devin-login",
        title: "Devin Worker",
      };
      const runningDevin = {
        ...summary("devin"),
        id: "w-devin-busy",
        title: "Busy Devin",
        continuation: { status: "running" },
      };

      const options1 = deferred<unknown>();
      const options2 = deferred<unknown>();
      const options3 = deferred<unknown>();
      claudeRequest
        .mockReturnValueOnce(options1.promise)
        .mockReturnValueOnce(options2.promise)
        .mockReturnValueOnce(options3.promise);

      render(
        <AppDialogProvider>
          <SessionWorkerAssignmentDialog
            session={lead}
            sessions={[lead, agyWorker, devinWorker, runningDevin]}
            onClose={() => {}}
          />
        </AppDialogProvider>,
      );

      await act(async () => {
        options1.resolve({
          capable: true,
          remaining: 4,
          candidates: [
            {
              sessionId: "w-agy-login",
              reason: "antigravity-login-required",
              eligibility: {
                executionSide: "agentkib",
                actions: {},
                availability: { available: false, reason: "antigravity-login-required" },
              },
            },
            {
              sessionId: "w-devin-login",
              reason: "devin-login-required",
              eligibility: {
                executionSide: "agentkib",
                actions: {},
                availability: { available: false, reason: "devin-login-required" },
              },
            },
          ],
        });
        await options1.promise;
        await Promise.all(statusDone);
      });

      const dialog = screen.getByRole("dialog");
      const agyRowBtn = within(dialog).getByRole("button", { name: "AGY Worker" });
      expect(agyRowBtn).toBeDisabled();

      const devinSignIn = within(dialog).getByRole("button", { name: "Sign in · Devin" });
      expect(devinSignIn).toBeDisabled();
      expect(devinSignIn).toHaveAttribute("data-account-guard", "running");

      const agySignIn = within(dialog).getByRole("button", { name: "Sign in · Antigravity" });
      expect(agySignIn).toBeEnabled();
      await user.click(agySignIn);

      const confirm = screen.getByRole("alertdialog");
      expect(within(confirm).getByText(/While agy stays open in the terminal/)).toBeVisible();
      expect(confirm.querySelectorAll("input, textarea, [contenteditable]")).toHaveLength(0);
      await user.click(within(confirm).getByRole("button", { name: "Open terminal to sign in" }));
      await act(async () => {
        launchDeferred.resolve({ started: "terminal" });
        await launchDeferred.promise;
      });
      expect(agentAccount).toHaveBeenCalledWith({ agent: "antigravity", action: "login" });

      let nowMs = 10_000;
      const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
      try {
        // F2: 1st premature foreground return before sign-in completes still reports login-required.
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          options2.resolve({
            capable: true,
            remaining: 4,
            candidates: [
              { sessionId: "w-agy-login", reason: "antigravity-login-required" },
              { sessionId: "w-devin-login", reason: "devin-login-required" },
            ],
          });
          await options2.promise;
        });
        expect(claudeRequest).toHaveBeenCalledTimes(2);
        expect(within(dialog).getByRole("button", { name: "AGY Worker" })).toBeDisabled();
        expect(within(dialog).getByRole("button", { name: "Sign in · Antigravity" })).toBeVisible();

        // F2: 2nd foreground return after completing sign-in re-checks eligibility and enables candidate.
        nowMs += 6_000;
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          options3.resolve({
            capable: true,
            remaining: 4,
            candidates: [
              { sessionId: "w-agy-login", reason: null },
              { sessionId: "w-devin-login", reason: "devin-login-required" },
            ],
          });
          await options3.promise;
        });
        expect(claudeRequest).toHaveBeenCalledTimes(3);
        const recoveredAgyBtn = within(dialog).getByRole("button", { name: "AGY Worker" });
        expect(recoveredAgyBtn).toBeEnabled();
        expect(recoveredAgyBtn).toHaveAttribute("aria-pressed", "false");
        expect(within(dialog).queryByRole("button", { name: "Sign in · Antigravity" })).toBeNull();
        expect(claudeRequest).not.toHaveBeenCalledWith(
          expect.objectContaining({ operation: "lead-assign-workers" }),
        );

        // Once recovered, subsequent foreground returns stop re-reading eligibility.
        nowMs += 6_000;
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          await Promise.resolve();
        });
        expect(claudeRequest).toHaveBeenCalledTimes(3);
        expect(statusCalls).toBeGreaterThanOrEqual(1);
      } finally {
        nowSpy.mockRestore();
      }

      // Lead-level login refusal also exposes confirmed inline sign-in in the dialog footer.
      cleanup();
      claudeRequest.mockReset();
      const leadOptions = deferred<unknown>();
      claudeRequest.mockReturnValueOnce(leadOptions.promise);
      agentAccount.mockClear();
      statusDone.length = 0;
      launchDeferred = deferred<{ started: "terminal" }>();

      const devinLead = { ...summary("devin"), id: "lead-devin-login", title: "Devin Lead" };
      render(
        <AppDialogProvider>
          <SessionWorkerAssignmentDialog
            session={devinLead}
            sessions={[devinLead]}
            onClose={() => {}}
          />
        </AppDialogProvider>,
      );
      await act(async () => {
        leadOptions.resolve({
          capable: false,
          reason: "devin-login-required",
          remaining: 0,
          candidates: [],
        });
        await leadOptions.promise;
        await Promise.all(statusDone);
      });

      const leadSignIn = screen.getByRole("button", { name: "Sign in · Devin" });
      expect(leadSignIn).toBeEnabled();
      await user.click(leadSignIn);
      const leadConfirm = screen.getByRole("alertdialog");
      await user.click(
        within(leadConfirm).getByRole("button", { name: "Open terminal to sign in" }),
      );
      await act(async () => {
        launchDeferred.resolve({ started: "terminal" });
        await launchDeferred.promise;
      });
      expect(agentAccount).toHaveBeenCalledWith({ agent: "devin", action: "login" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("F6: preserves other valid candidate selections across foreground returns when sign-in is cancelled, fails to launch, or stays incomplete, and revokes tracking on launch failure", async () => {
    const user = userEvent.setup();
    const lead = { ...summary("claude-code"), id: "lead-f6", title: "Project Lead" };
    const devinWorker = { ...summary("devin"), id: "w-devin-f6", title: "Devin Candidate" };
    const codexWorker = { ...summary("codex"), id: "w-codex-f6", title: "Codex Candidate" };

    const incompleteOptions = {
      capable: true,
      remaining: 4,
      candidates: [
        { sessionId: "w-devin-f6", reason: "devin-login-required" },
        { sessionId: "w-codex-f6", reason: null },
      ],
    };

    const runScenario = async (mode: "cancel" | "launch-fail" | "incomplete-login") => {
      cleanup();
      claudeRequest.mockReset();

      const launchDeferred = deferred<{ started: "terminal" }>();
      const statusDone: Promise<unknown>[] = [];
      const agentAccount = vi.fn(({ action }: { agent: string; action: string }) => {
        if (action === "status") {
          const p = Promise.resolve({ state: "signed-out", loginAvailable: true });
          statusDone.push(p);
          return p;
        }
        return launchDeferred.promise;
      });
      vi.stubGlobal("agentkibDesktop", { home: { agentAccount } });

      try {
        const opt1 = deferred<unknown>();
        const opt2 = deferred<unknown>();
        const opt3 = deferred<unknown>();
        claudeRequest
          .mockReturnValueOnce(opt1.promise)
          .mockReturnValueOnce(opt2.promise)
          .mockReturnValueOnce(opt3.promise);

        render(
          <AppDialogProvider>
            <SessionWorkerAssignmentDialog
              session={lead}
              sessions={[lead, devinWorker, codexWorker]}
              onClose={() => {}}
            />
          </AppDialogProvider>,
        );

        await act(async () => {
          opt1.resolve(incompleteOptions);
          await opt1.promise;
          await Promise.all(statusDone);
        });

        const dialog = screen.getByRole("dialog");
        const devinSignIn = within(dialog).getByRole("button", { name: "Sign in · Devin" });
        await user.click(devinSignIn);
        const confirm = screen.getByRole("alertdialog");

        if (mode === "cancel") {
          await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
        } else {
          await user.click(
            within(confirm).getByRole("button", { name: "Open terminal to sign in" }),
          );
          await act(async () => {
            if (mode === "launch-fail") {
              launchDeferred.reject(new Error("spawn failed"));
              await launchDeferred.promise.catch(() => undefined);
            } else {
              launchDeferred.resolve({ started: "terminal" });
              await launchDeferred.promise;
            }
          });
        }

        // Manually select the eligible Codex candidate.
        const codexBtn = within(dialog).getByRole("button", { name: "Codex Candidate" });
        await user.click(codexBtn);
        expect(codexBtn).toHaveAttribute("aria-pressed", "true");
        expect(within(dialog).getByRole("button", { name: "Assign" })).toBeEnabled();

        let nowMs = 10_000;
        const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
        try {
          // 1st foreground return (10s later)
          nowMs += 10_000;
          await act(async () => {
            window.dispatchEvent(new Event("focus"));
            if (mode === "incomplete-login") {
              opt2.resolve(incompleteOptions);
              await opt2.promise;
            } else {
              await Promise.resolve();
            }
          });
          expect(within(dialog).getByRole("button", { name: "Codex Candidate" })).toHaveAttribute(
            "aria-pressed",
            "true",
          );
          expect(within(dialog).getByRole("button", { name: "Assign" })).toBeEnabled();

          // 2nd foreground return (another 10s later)
          nowMs += 10_000;
          await act(async () => {
            window.dispatchEvent(new Event("focus"));
            if (mode === "incomplete-login") {
              opt3.resolve(incompleteOptions);
              await opt3.promise;
            } else {
              await Promise.resolve();
            }
          });
          expect(within(dialog).getByRole("button", { name: "Codex Candidate" })).toHaveAttribute(
            "aria-pressed",
            "true",
          );
          expect(within(dialog).getByRole("button", { name: "Assign" })).toBeEnabled();
          expect(claudeRequest).not.toHaveBeenCalledWith(
            expect.objectContaining({ operation: "lead-assign-workers" }),
          );

          if (mode === "incomplete-login") {
            expect(claudeRequest).toHaveBeenCalledTimes(3);
          } else {
            // Cancel and launch-fail must NOT leave stale foreground re-reads behind.
            expect(claudeRequest).toHaveBeenCalledTimes(1);
          }
        } finally {
          nowSpy.mockRestore();
        }
      } finally {
        vi.unstubAllGlobals();
      }
    };

    await runScenario("cancel");
    await runScenario("launch-fail");
    await runScenario("incomplete-login");
  });

  it.each(["codex", "deepseek-harness", "claude-code"] as const)(
    "omits the pin item on a paired host %s sidebar row without pinningAvailable",
    (agent) => {
      features({});
      open(
        {
          ...summary(agent),
          remote: {
            host_id: "peer-1",
            host_name: "Studio Mac",
            original_id: "remote-1",
            online: true,
            last_synced_at: "",
          },
        },
        {
          canPin: false,
          pinOnly: true,
          remoteReadStateMarkSupported: false,
          sidebar: { local: false },
        },
      );
      const menu = screen.getByRole("menu");
      expect(within(menu).queryByRole("menuitem", { name: /pin session/i })).toBeNull();
      expect(within(menu).queryByRole("separator")).toBeNull();
      expect(
        within(menu).getByRole("menuitem", { name: "Copy AgentKib session ID" }),
      ).toBeInTheDocument();
    },
  );

  it.each(["codex", "deepseek-harness", "claude-code"] as const)(
    "omits the pin item when a local %s sidebar row lacks pinningAvailable, even if pinned is present",
    (agent) => {
      features({});
      open({ ...summary(agent), pinned: false }, { sidebar: {} });
      expect(screen.queryByRole("menuitem", { name: /pin session/i })).toBeNull();
    },
  );

  it.each([
    ["codex", false, "Pin session"],
    ["codex", true, "Unpin session"],
    ["deepseek-harness", false, "Pin session"],
  ] as const)(
    "shows a disabled pin item for %s (pinned=%s) when pinningAvailable is false",
    (agent, pinned, label) => {
      features({});
      open({ ...summary(agent), pinned, pinningAvailable: false }, { sidebar: {} });
      const item = screen.getByRole("menuitem", { name: label });
      expect(item).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(item);
      expect(client.setSessionPinned).not.toHaveBeenCalled();
    },
  );

  it("focuses the Retry menuitem with arrow keys and retries on Enter without closing the menu", async () => {
    const user = userEvent.setup();
    client.sessionCapabilities.mockRejectedValueOnce(new Error("host offline"));
    open(summary("codex"), { sidebar: {} });
    const retryItem = await screen.findByRole("menuitem", { name: /Retry/ });
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("alert")).toHaveTextContent("Failed to load");

    act(() => menu.focus());
    await user.keyboard("{ArrowDown}");
    expect(retryItem).toHaveFocus();

    client.sessionCapabilities.mockResolvedValueOnce({
      sessionId: "session",
      features: { rename: { available: true }, delete: { available: false } },
    });
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    const openMenu = screen.getByRole("menu");
    expect(openMenu).toBeInTheDocument();
    expect(openMenu.contains(document.activeElement)).toBe(true);
    expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute(
      "aria-disabled",
    );
    expect(screen.getByRole("menuitem", { name: copy.delete })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(client.sessionCapabilities).toHaveBeenCalledTimes(2);
  });

  it("invalidates cached capabilities after a successful rename so reopening does a first-time read", async () => {
    const user = userEvent.setup();
    client.sessionCapabilities.mockResolvedValueOnce({
      sessionId: "session",
      features: { rename: { available: true }, delete: { available: false } },
    });
    render(
      <AppDialogProvider>
        <DesktopConversationWindowProvider>
          <SessionRowMenu session={summary("codex")} sidebar={{}} />
        </DesktopConversationWindowProvider>
      </AppDialogProvider>,
    );
    const trigger = screen.getByRole("button", { name: copy.rowMenu });
    await user.click(trigger);
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute("aria-busy"),
    );

    await user.click(screen.getByRole("menuitem", { name: copy.rename }));
    const dialog = await screen.findByRole("dialog");
    const input = within(dialog).getByRole("textbox");
    await user.clear(input);
    await user.type(input, "Renamed session");
    await user.click(within(dialog).getByRole("button", { name: copy.rename }));
    await waitFor(() => expect(client.sessionAction).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    const pending = deferred<{
      sessionId: string;
      features: Record<string, { available: boolean }>;
    }>();
    client.sessionCapabilities.mockReturnValueOnce(pending.promise);
    await user.click(screen.getByRole("button", { name: copy.rowMenu }));
    const rename = await screen.findByRole("menuitem", { name: copy.rename });
    expect(rename).toHaveAttribute("aria-busy", "true");
    expect(rename).not.toHaveAttribute("aria-disabled", "true");
  });

  it("clears Desktop capability cache when the read scope changes", async () => {
    let statusListener: ((status: unknown) => void) | undefined;
    getDesktop.mockReturnValue({
      claude: { request: claudeRequest },
      account: {
        onStatus: vi.fn((listener: (status: unknown) => void) => {
          statusListener = listener;
          return () => {
            statusListener = undefined;
          };
        }),
        request: vi.fn().mockResolvedValue({
          phase: "signed-in",
          account: { id: "acct-1" },
          device: { deviceId: "dev-1", ownership: "self" },
        }),
      },
    });
    client.sessionCapabilities.mockResolvedValueOnce({
      sessionId: "session",
      features: { rename: { available: true }, delete: { available: false } },
    });
    render(
      <AppDialogProvider>
        <DesktopConversationWindowProvider>
          <SessionRowMenu session={summary("codex")} sidebar={{}} />
        </DesktopConversationWindowProvider>
      </AppDialogProvider>,
    );
    await waitFor(() => expect(statusListener).toBeDefined());
    const trigger = screen.getByRole("button", { name: copy.rowMenu });
    fireEvent.click(trigger);
    await act(async () => {
      await client.sessionCapabilities.mock.results.at(-1)?.value;
    });
    expect(screen.getByRole("menuitem", { name: copy.delete })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    act(() => {
      statusListener?.({
        phase: "signed-in",
        account: { id: "acct-2" },
        device: { deviceId: "dev-2", ownership: "self" },
      });
    });

    const pending = deferred<{
      sessionId: string;
      features: Record<string, { available: boolean }>;
    }>();
    client.sessionCapabilities.mockReturnValueOnce(pending.promise);
    fireEvent.click(trigger);
    expect(screen.getByRole("menuitem", { name: copy.rename })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(screen.getByRole("menuitem", { name: copy.delete })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // Switching back to the previous scope must still do a first-time read because
    // DesktopConversationWindow.clearPresentation() cleared the shared cache on scope change.
    act(() => {
      statusListener?.({
        phase: "signed-in",
        account: { id: "acct-1" },
        device: { deviceId: "dev-1", ownership: "self" },
      });
    });
    const pendingReturn = deferred<{
      sessionId: string;
      features: Record<string, { available: boolean }>;
    }>();
    client.sessionCapabilities.mockReturnValueOnce(pendingReturn.promise);
    fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));
    expect(screen.getByRole("menuitem", { name: copy.rename })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(screen.getByRole("menuitem", { name: copy.delete })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("keeps an open paired remote menu steady and reuses cache across catalog version refreshes and other-host invalidations", async () => {
    const previousRemoteCatalog = useRemoteCatalogStore.getState();
    const previousRemoteStore = useRemoteStore.getState();
    try {
      useRemoteCatalogStore.setState({
        catalogs: {
          "peer-1": {
            workspaces: [],
            sessions: [],
            catalogVersion: "aa".repeat(32),
            syncedAt: "2026-12-07T00:00:00Z",
          },
          "peer-2": {
            workspaces: [],
            sessions: [],
            catalogVersion: "11".repeat(32),
            syncedAt: "2026-12-07T00:00:00Z",
          },
        },
        errors: {},
        revision: 1,
      });
      const remoteSession = {
        ...summary("codex"),
        remote: {
          host_id: "peer-1",
          host_name: "Studio Mac",
          original_id: "remote-1",
          online: true,
          last_synced_at: "2026-12-07T00:00:00Z",
        },
      };
      client.sessionCapabilities.mockResolvedValueOnce({
        sessionId: "session",
        features: { rename: { available: true }, delete: { available: false } },
      });
      render(
        <AppDialogProvider>
          <DesktopConversationWindowProvider>
            <SessionRowMenu session={remoteSession} />
          </DesktopConversationWindowProvider>
        </AppDialogProvider>,
      );
      const trigger = screen.getByRole("button", { name: copy.rowMenu });
      fireEvent.click(trigger);
      await act(async () => {
        await client.sessionCapabilities.mock.results.at(-1)?.value;
      });
      expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute("aria-busy");
      expect(screen.getByRole("menuitem", { name: copy.delete })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(client.sessionCapabilities).toHaveBeenCalledTimes(1);

      // While the menu stays open, peer-1's catalogVersion changes on a periodic refresh
      // and another paired host (peer-2) is invalidated, bumping global revision.
      act(() => {
        useRemoteCatalogStore.setState((state) => ({
          catalogs: {
            ...state.catalogs,
            "peer-1": {
              workspaces: [],
              sessions: [],
              catalogVersion: "bb".repeat(32),
              syncedAt: "2026-12-07T00:00:10Z",
            },
          },
        }));
        invalidateRemoteHost("peer-2");
      });

      expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute("aria-busy");
      expect(screen.getByRole("menuitem", { name: copy.delete })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(client.sessionCapabilities).toHaveBeenCalledTimes(1);

      // Reopening after catalogVersion changed still reuses the cached capabilities immediately
      // while silently refreshing in the background.
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      const silentRefresh = deferred<{
        sessionId: string;
        features: Record<string, { available: boolean }>;
      }>();
      client.sessionCapabilities.mockReturnValueOnce(silentRefresh.promise);
      fireEvent.click(trigger);
      expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute("aria-busy");
      expect(screen.getByRole("menuitem", { name: copy.delete })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(client.sessionCapabilities).toHaveBeenCalledTimes(2);
    } finally {
      useRemoteCatalogStore.setState(previousRemoteCatalog, true);
      useRemoteStore.setState(previousRemoteStore, true);
    }
  });

  it("invalidates a paired remote host's capability cache when that host reconnects or is invalidated", async () => {
    const previousRemoteCatalog = useRemoteCatalogStore.getState();
    const previousRemoteStore = useRemoteStore.getState();
    const remoteSnapshot = (status: "online" | "offline") => ({
      local: { id: "local", name: "This Mac", enabled: false, address: null },
      interfaces: [],
      discovered: [],
      pending: [],
      authorized: [],
      connections: [
        {
          id: "peer-1",
          name: "Studio Mac",
          address: "192.168.1.20:43100",
          status,
          last_seen: 1_700_000_000,
          error: null,
        },
      ],
      pairing_code: null,
      pairing_expires_at: null,
    });
    try {
      useRemoteStore.setState({ snapshot: remoteSnapshot("online") });
      useRemoteCatalogStore.setState({
        catalogs: {
          "peer-1": {
            workspaces: [],
            sessions: [],
            catalogVersion: "aa".repeat(32),
            syncedAt: "2026-12-07T00:00:00Z",
          },
        },
        errors: {},
        revision: 1,
      });
      const remoteSession = {
        ...summary("codex"),
        remote: {
          host_id: "peer-1",
          host_name: "Studio Mac",
          original_id: "remote-1",
          online: true,
          last_synced_at: "2026-12-07T00:00:00Z",
        },
      };
      client.sessionCapabilities.mockResolvedValueOnce({
        sessionId: "session",
        features: { rename: { available: true }, delete: { available: false } },
      });
      render(
        <AppDialogProvider>
          <DesktopConversationWindowProvider>
            <SessionRowMenu session={remoteSession} />
          </DesktopConversationWindowProvider>
        </AppDialogProvider>,
      );
      const trigger = screen.getByRole("button", { name: copy.rowMenu });
      fireEvent.click(trigger);
      await act(async () => {
        await client.sessionCapabilities.mock.results.at(-1)?.value;
      });
      expect(screen.getByRole("menuitem", { name: copy.delete })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

      // Peer goes offline and reconnects (e.g. peer restarted): cached capabilities must not be reused.
      act(() => {
        useRemoteStore.setState({ snapshot: remoteSnapshot("offline") });
        useRemoteStore.setState({ snapshot: remoteSnapshot("online") });
      });

      const pendingAfterReconnect = deferred<{
        sessionId: string;
        features: Record<string, { available: boolean }>;
      }>();
      client.sessionCapabilities.mockReturnValueOnce(pendingAfterReconnect.promise);
      fireEvent.click(trigger);
      expect(screen.getByRole("menuitem", { name: copy.rename })).toHaveAttribute(
        "aria-busy",
        "true",
      );
      expect(screen.getByRole("menuitem", { name: copy.delete })).not.toHaveAttribute(
        "aria-disabled",
        "true",
      );
      await act(async () => {
        pendingAfterReconnect.resolve({
          sessionId: "session",
          features: { rename: { available: true }, delete: { available: false } },
        });
        await pendingAfterReconnect.promise;
      });
      expect(screen.getByRole("menuitem", { name: copy.delete })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

      // Explicit host invalidation also invalidates cached capabilities for that host.
      act(() => {
        invalidateRemoteHost("peer-1");
      });
      const pendingAfterInvalidate = deferred<{
        sessionId: string;
        features: Record<string, { available: boolean }>;
      }>();
      client.sessionCapabilities.mockReturnValueOnce(pendingAfterInvalidate.promise);
      fireEvent.click(trigger);
      expect(screen.getByRole("menuitem", { name: copy.rename })).toHaveAttribute(
        "aria-busy",
        "true",
      );
      expect(screen.getByRole("menuitem", { name: copy.delete })).not.toHaveAttribute(
        "aria-disabled",
        "true",
      );
    } finally {
      useRemoteCatalogStore.setState(previousRemoteCatalog, true);
      useRemoteStore.setState(previousRemoteStore, true);
    }
  });

  it("loads and copies a local Devin session's resume command from /managed/resume-command", async () => {
    const writeText = vi.fn(async () => {});
    const clipboardBefore = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      const command =
        "cd -- '/fixture/project' && DEVIN_SESSIONS_DIR='/fixture/sessions' '/fixture/bin/devin' --resume 'brisk-otter'";
      features({ rename: { available: true }, delete: { available: true } });
      client.managedResumeCommand.mockResolvedValueOnce({
        available: true,
        command,
        shell: "posix",
        runOn: "host",
      });
      open(summary("devin"), { sidebar: { local: true } });

      const resumeItem = await screen.findByRole("menuitem", { name: "Copy resume command" });
      await waitFor(() => expect(resumeItem).not.toHaveAttribute("aria-busy"));
      expect(resumeItem).not.toHaveAttribute("aria-disabled", "true");
      expect(client.managedResumeCommand).toHaveBeenCalledExactlyOnceWith(
        "session",
        expect.any(AbortSignal),
      );
      expect(screen.getByRole("menuitem", { name: copy.rename })).not.toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(screen.getByRole("menuitem", { name: copy.delete })).not.toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(screen.queryByRole("menuitem", { name: copy.archive })).not.toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: `${copy.fork}…` })).not.toBeInTheDocument();

      fireEvent.click(resumeItem);
      await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(command));
    } finally {
      if (clipboardBefore) Object.defineProperty(navigator, "clipboard", clipboardBefore);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("retries failed Devin resume command reads and disables the item when unavailable", async () => {
    const writeText = vi.fn(async () => {});
    const clipboardBefore = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      const powershellCommand = String.raw`try { Set-Location -LiteralPath 'C:\User''s workspace' -ErrorAction Stop; $env:DEVIN_SESSIONS_DIR = 'D:\Devin''s sessions'; & 'C:\Program Files\Editor''s Devin\devin.exe' --resume 'brisk-otter' } catch { Write-Error $_ }`;
      features({ rename: { available: true }, delete: { available: false } });
      client.managedResumeCommand
        .mockRejectedValueOnce(new ApiError(503, "codex_context_unavailable", "not-dispatched"))
        .mockResolvedValueOnce({
          available: true,
          command: powershellCommand,
          shell: "powershell",
          runOn: "host",
        });

      open(summary("devin"), { sidebar: { local: true } });
      const retryItem = await screen.findByRole("menuitem", { name: /Retry/ });
      expect(screen.getByRole("menuitem", { name: "Copy resume command" })).toHaveAttribute(
        "data-capability-error",
        "true",
      );

      fireEvent.click(retryItem);
      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
      const resumeItem = screen.getByRole("menuitem", { name: "Copy resume command" });
      expect(resumeItem).not.toHaveAttribute("aria-disabled", "true");
      fireEvent.click(resumeItem);
      await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(powershellCommand));

      cleanup();
      client.managedResumeCommand.mockResolvedValueOnce({
        available: false,
        command: "",
        shell: "posix",
        runOn: "host",
      });
      open(summary("devin"), { sidebar: { local: true } });
      const unavailableItem = await screen.findByRole("menuitem", {
        name: "Copy resume command",
      });
      await waitFor(() => expect(unavailableItem).toHaveAttribute("aria-disabled", "true"));
      fireEvent.click(unavailableItem);
      expect(writeText).toHaveBeenCalledTimes(1);
    } finally {
      if (clipboardBefore) Object.defineProperty(navigator, "clipboard", clipboardBefore);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it.each([false, true] as const)(
    "omits Copy resume command for a remote Devin session (sidebar.local=%s)",
    (localFlag) => {
      const clipboardBefore = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: vi.fn(async () => {}) },
      });
      try {
        features({ rename: { available: true }, delete: { available: false } });
        const remoteDevin = {
          ...summary("devin"),
          remote: {
            host_id: "peer-1",
            host_name: "Studio Mac",
            original_id: "remote-devin-1",
            online: true,
            last_synced_at: "2026-12-08T00:00:00Z",
          },
        };
        open(remoteDevin, { sidebar: { local: localFlag } });
        expect(
          screen.queryByRole("menuitem", { name: "Copy resume command" }),
        ).not.toBeInTheDocument();
        expect(client.managedResumeCommand).not.toHaveBeenCalled();
      } finally {
        if (clipboardBefore) Object.defineProperty(navigator, "clipboard", clipboardBefore);
        else Reflect.deleteProperty(navigator, "clipboard");
      }
    },
  );

  it.each(["workspace_not_authorized", "access_changed"] as const)(
    "disables Copy resume command on 403 %s and clears cached commands without blocking transient retry",
    async (refusalCode) => {
      type ResumeResponse = {
        available: boolean;
        command: string;
        shell: "posix";
        runOn: "host";
      };
      const writeText = vi.fn(async () => {});
      const clipboardBefore = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      try {
        // 1. Initial read returns 403 refusal -> item disables without retry alert.
        features({ rename: { available: true }, delete: { available: false } });
        const initialRefusal = deferred<ResumeResponse>();
        client.managedResumeCommand.mockReturnValueOnce(initialRefusal.promise);
        open(summary("devin"), { sidebar: { local: true } });

        const firstItem = screen.getByRole("menuitem", { name: "Copy resume command" });
        await act(async () => {
          initialRefusal.reject(new ApiError(403, refusalCode));
          await Promise.resolve();
        });
        expect(firstItem).toHaveAttribute("aria-disabled", "true");
        expect(firstItem).not.toHaveAttribute("aria-busy");
        expect(firstItem).not.toHaveAttribute("data-capability-error");
        expect(screen.queryByRole("menuitem", { name: /Retry/ })).not.toBeInTheDocument();
        fireEvent.click(firstItem);
        expect(writeText).not.toHaveBeenCalled();

        // 2. Previously cached command -> reopen gets 403 refusal -> disables and evicts cache.
        cleanup();
        const cache = createSessionMenuCapabilitiesCache();
        const command = "cd '/workspace/devin' && devin --resume 'brisk-otter'";
        const initialRead = deferred<ResumeResponse>();
        const revokedRead = deferred<ResumeResponse>();
        const transientRead = deferred<ResumeResponse>();
        client.managedResumeCommand
          .mockReturnValueOnce(initialRead.promise)
          .mockReturnValueOnce(revokedRead.promise)
          .mockReturnValueOnce(transientRead.promise);

        render(
          <AppDialogProvider>
            <SessionMenuCapabilitiesCacheProvider value={cache}>
              <SessionRowMenu session={summary("devin")} sidebar={{ local: true }} />
            </SessionMenuCapabilitiesCacheProvider>
          </AppDialogProvider>,
        );

        const trigger = screen.getByRole("button", { name: copy.rowMenu });
        act(() => {
          fireEvent.click(trigger);
        });
        const cachedItem = screen.getByRole("menuitem", { name: "Copy resume command" });
        await act(async () => {
          initialRead.resolve({
            available: true,
            command,
            shell: "posix",
            runOn: "host",
          });
          await Promise.resolve();
        });
        expect(cachedItem).not.toHaveAttribute("aria-busy");
        expect(cachedItem).not.toHaveAttribute("aria-disabled", "true");
        await act(async () => {
          fireEvent.click(cachedItem);
          await Promise.resolve();
        });
        expect(writeText).toHaveBeenCalledExactlyOnceWith(command);

        // Reopen after workspace/access change -> 403 disables item and clears cached command.
        act(() => {
          fireEvent.click(trigger);
        });
        const revokedItem = screen.getByRole("menuitem", { name: "Copy resume command" });
        await act(async () => {
          revokedRead.reject(new ApiError(403, refusalCode));
          await Promise.resolve();
        });
        expect(revokedItem).toHaveAttribute("aria-disabled", "true");
        expect(screen.queryByRole("menuitem", { name: /Retry/ })).not.toBeInTheDocument();
        await act(async () => {
          fireEvent.click(revokedItem);
          await Promise.resolve();
        });
        expect(writeText).toHaveBeenCalledTimes(1);

        // Close and reopen when host has a transient 503 -> stale command must not return from cache; retry path shows.
        act(() => {
          fireEvent.keyDown(revokedItem, { key: "Escape" });
        });
        expect(
          screen.queryByRole("menuitem", { name: "Copy resume command" }),
        ).not.toBeInTheDocument();

        act(() => {
          fireEvent.click(trigger);
        });
        await act(async () => {
          transientRead.reject(new ApiError(503, "codex_context_unavailable", "not-dispatched"));
          await Promise.resolve();
        });
        expect(screen.getByRole("menuitem", { name: /Retry/ })).toBeInTheDocument();
        const transientItem = screen.getByRole("menuitem", { name: "Copy resume command" });
        expect(transientItem).toHaveAttribute("data-capability-error", "true");
        await act(async () => {
          fireEvent.click(transientItem);
          await Promise.resolve();
        });
        expect(writeText).toHaveBeenCalledTimes(1);
      } finally {
        if (clipboardBefore) Object.defineProperty(navigator, "clipboard", clipboardBefore);
        else Reflect.deleteProperty(navigator, "clipboard");
      }
    },
  );

  it("aligns continuation resume command scopes with the host provider policy", () => {
    for (const agent of MANAGED_AGENTS) {
      expect(sessionContinuationRegistration(agent)?.resumeCommandScope).toBe(
        sessionResumeCommandScope(agent),
      );
    }
  });

  it("pops native NSMenu once across skeleton and 650ms capability arrivals, dispatching the first Pin choice immediately (F2)", async () => {
    vi.useFakeTimers();
    try {
      const capRead = deferred<{
        sessionId: string;
        features: Record<string, { available: boolean }>;
      }>();
      client.sessionCapabilities.mockReturnValue(capRead.promise);
      client.setSessionPinned.mockResolvedValue({ pinned: true });
      const popupWaiter = deferred<string | null>();
      const popup = vi.fn<UiNativeActionMenuSource["popup"]>(() => popupWaiter.promise);
      setUiDefaultNativeActionMenuSource({ isActive: () => true, popup });

      render(
        <AppDialogProvider>
          <SessionRowMenu
            session={{ ...summary("codex"), pinningAvailable: true, pinned: false }}
          />
        </AppDialogProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));

      // 120ms snapshot budget expires -> single popup opens with Pin enabled and unconfirmed actions disabled.
      await act(async () => {
        vi.advanceTimersByTime(125);
        await Promise.resolve();
      });
      expect(popup).toHaveBeenCalledTimes(1);
      const items = popup.mock.calls[0]![0].items;
      const pinItem = items.find((entry) => entry.label === "Pin session");
      expect(pinItem?.enabled).toBe(true);
      expect(items.find((entry) => entry.label === copy.rename)?.enabled).toBe(false);

      // Skeleton timer at 300ms and capability arrival at 650ms re-render SessionRowMenu without re-popping.
      await act(async () => {
        vi.advanceTimersByTime(200);
        await Promise.resolve();
        vi.advanceTimersByTime(330);
        capRead.resolve({
          sessionId: "session",
          features: {
            rename: { available: true },
            archive: { available: true },
            delete: { available: true },
          },
        });
        await Promise.resolve();
      });
      expect(popup).toHaveBeenCalledTimes(1);

      // User picks Pin from that first popup at 870ms -> dispatches once immediately.
      await act(async () => {
        vi.advanceTimersByTime(220);
        popupWaiter.resolve(pinItem?.id ?? null);
        await Promise.resolve();
      });
      expect(popup).toHaveBeenCalledTimes(1);
      expect(client.setSessionPinned).toHaveBeenCalledExactlyOnceWith("session", true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("disables capability-dependent native actions on read failure and completes Retry into a refreshed popup (F3)", async () => {
    client.sessionCapabilities
      .mockRejectedValueOnce(new Error("transient read failure"))
      .mockResolvedValueOnce({
        sessionId: "session",
        features: {
          rename: { available: true },
          archive: { available: true },
          delete: { available: true },
        },
      });

    const popup = vi.fn<UiNativeActionMenuSource["popup"]>(async (request) => {
      const retry = request.items.find((entry) => entry.label?.includes("Retry"));
      if (retry) return retry.id ?? null;
      return request.items.find((entry) => entry.label === copy.rename)?.id ?? null;
    });
    setUiDefaultNativeActionMenuSource({ isActive: () => true, popup });

    open(summary("codex"));

    await waitFor(() => expect(popup).toHaveBeenCalledTimes(2));
    const firstItems = popup.mock.calls[0]![0].items;
    expect(firstItems.find((entry) => entry.label?.includes("Retry"))?.enabled).toBe(true);
    expect(firstItems.find((entry) => entry.label === copy.rename)?.enabled).toBe(false);
    expect(firstItems.find((entry) => entry.label === copy.archive)?.enabled).toBe(false);
    expect(firstItems.find((entry) => entry.label === copy.delete)?.enabled).toBe(false);

    expect(client.sessionCapabilities).toHaveBeenCalledTimes(2);
    const secondItems = popup.mock.calls[1]![0].items;
    expect(secondItems.find((entry) => entry.label === copy.rename)?.enabled).toBe(true);
    expect(await screen.findByRole("dialog", { name: copy.rename })).toBeInTheDocument();
  });

  it("blocks stale Pin and Mark-as-read submissions with zero RPCs and prompts re-selection when the row refreshes while native NSMenu is open (F2b)", async () => {
    vi.useFakeTimers();
    try {
      client.sessionCapabilities.mockResolvedValue({
        sessionId: "session",
        features: { rename: { available: true } },
      });
      client.access.mockResolvedValue({
        status: "approved",
        csrfToken: "csrf",
        bootId: "boot-1",
        readStateMarkVersion: 1,
        experimentalEnabled: false,
      });

      // 1) Visible "Pin session" -> row updates to pinned:true at 460ms -> click at 870ms -> 0 RPCs + notice dialog.
      const pinPopup = deferred<string | null>();
      const popup = vi.fn<UiNativeActionMenuSource["popup"]>(() => pinPopup.promise);
      setUiDefaultNativeActionMenuSource({ isActive: () => true, popup });

      const baseSession = {
        ...summary("codex"),
        pinningAvailable: true,
        pinned: false,
      };
      const pinView = render(
        <AppDialogProvider>
          <SessionRowMenu session={baseSession} />
        </AppDialogProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));
      await act(async () => {
        vi.advanceTimersByTime(50);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(popup).toHaveBeenCalledTimes(1);
      const stagedPin = popup.mock.calls[0]![0].items.find(
        (entry) => entry.label === "Pin session",
      );
      expect(stagedPin?.enabled).toBe(true);

      // Row refreshes to pinned:true at 460ms while NSMenu is still open.
      await act(async () => {
        vi.advanceTimersByTime(410);
        pinView.rerender(
          <AppDialogProvider>
            <SessionRowMenu session={{ ...baseSession, pinned: true }} />
          </AppDialogProvider>,
        );
        await Promise.resolve();
      });
      expect(popup).toHaveBeenCalledTimes(1);

      await act(async () => {
        vi.advanceTimersByTime(410);
        pinPopup.resolve(stagedPin?.id ?? null);
        await Promise.resolve();
      });
      expect(client.setSessionPinned).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog", { name: "Pin session" })).toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent(/Session state changed/);
      pinView.unmount();

      // 2) Visible "Mark as read" (unread v1/r1) -> row updates to read v2/r2 -> click -> 0 RPCs + notice dialog.
      // 3) Visible "Mark as read" (unread v1/r1) -> row updates to new unread result v2/r2 -> click -> 0 RPCs + notice dialog.
      for (const refreshedStatus of ["read", "unread"] as const) {
        cleanup();
        client.markReadState.mockClear();
        const readPopup = deferred<string | null>();
        popup.mockReset().mockImplementation(() => readPopup.promise);
        const unreadV1: ConversationSessionSummary = {
          ...summary("codex"),
          readState: {
            source: "agentkib",
            status: "unread",
            freshness: "current",
            version: "v1",
            firstUnread: null,
            latestResult: {
              id: "r1",
              turnId: "t1",
              itemId: "i1",
              outcome: "completed",
              completedAt: "2026-12-31T00:00:00Z",
            },
          },
        };
        const readView = render(
          <AppDialogProvider>
            <SessionRowMenu session={unreadV1} />
          </AppDialogProvider>,
        );
        fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));
        await act(async () => {
          vi.advanceTimersByTime(50);
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(popup).toHaveBeenCalledTimes(1);
        const stagedRead = popup.mock.calls[0]![0].items.find(
          (entry) => entry.label === "Mark as read",
        );
        expect(stagedRead?.enabled).toBe(true);

        await act(async () => {
          vi.advanceTimersByTime(410);
          readView.rerender(
            <AppDialogProvider>
              <SessionRowMenu
                session={{
                  ...unreadV1,
                  readState: {
                    source: "agentkib",
                    status: refreshedStatus,
                    freshness: "current",
                    version: "v2",
                    firstUnread: null,
                    latestResult: {
                      id: "r2",
                      turnId: "t2",
                      itemId: "i2",
                      outcome: "completed",
                      completedAt: "2026-12-31T00:01:00Z",
                    },
                  },
                }}
              />
            </AppDialogProvider>,
          );
          await Promise.resolve();
        });
        expect(popup).toHaveBeenCalledTimes(1);

        await act(async () => {
          vi.advanceTimersByTime(410);
          readPopup.resolve(stagedRead?.id ?? null);
          await Promise.resolve();
        });
        expect(client.markReadState).not.toHaveBeenCalled();
        expect(screen.getByRole("dialog", { name: "Mark as read" })).toBeInTheDocument();
        expect(screen.getByRole("alert")).toHaveTextContent(/Session state changed/);
        readView.unmount();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains late capability failures (>120ms) for the next open and shows 300ms in-place spinner feedback during a 900ms Retry (F3b)", async () => {
    vi.useFakeTimers();
    try {
      const firstRead = deferred<never>();
      const secondAutoRead = deferred<never>();
      const thirdRetryRead = deferred<{
        sessionId: string;
        features: Record<string, { available: boolean }>;
      }>();
      client.sessionCapabilities
        .mockReturnValueOnce(firstRead.promise)
        .mockReturnValueOnce(secondAutoRead.promise)
        .mockReturnValueOnce(thirdRetryRead.promise);

      const firstOpenPopup = deferred<string | null>();
      const secondOpenPopup = deferred<string | null>();
      const thirdRetriedPopup = deferred<string | null>();
      const popups = [firstOpenPopup, secondOpenPopup, thirdRetriedPopup];
      let popupIdx = 0;
      const popup = vi.fn<UiNativeActionMenuSource["popup"]>(() => {
        const next = popups[popupIdx]!;
        popupIdx += 1;
        return next.promise;
      });
      setUiDefaultNativeActionMenuSource({ isActive: () => true, popup });

      render(
        <AppDialogProvider>
          <SessionRowMenu session={summary("codex")} />
        </AppDialogProvider>,
      );
      const trigger = screen.getByRole("button", { name: copy.rowMenu });

      // Open #1: 120ms snapshot pops with disabled items; capability read fails late at 235ms; user closes Open #1.
      fireEvent.click(trigger);
      await act(async () => {
        vi.advanceTimersByTime(122);
        await Promise.resolve();
      });
      expect(popup).toHaveBeenCalledTimes(1);
      expect(
        popup.mock.calls[0]![0].items.find((entry) => entry.label?.includes("Retry")),
      ).toBeUndefined();

      await act(async () => {
        vi.advanceTimersByTime(115);
        firstRead.reject(new Error("late failure at 235ms"));
        await Promise.resolve();
      });
      await act(async () => {
        firstOpenPopup.resolve(null);
        await Promise.resolve();
      });

      // Open #2: Immediately stages "Failed to load · Retry" in visible native NSMenu even when background re-read also rejects at 235ms!
      fireEvent.click(trigger);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(popup).toHaveBeenCalledTimes(2);
      const retryEntry = popup.mock.calls[1]![0].items.find((entry) =>
        entry.label?.includes("Retry"),
      );
      expect(retryEntry?.enabled).toBe(true);
      expect(retryEntry?.label).toBe("Failed to load · Retry");

      await act(async () => {
        vi.advanceTimersByTime(235);
        secondAutoRead.reject(new Error("second late failure at 235ms"));
        await Promise.resolve();
      });

      // User clicks Retry -> retry read takes 900ms -> spinner appears after 300ms -> refreshed popup opens at 900ms.
      await act(async () => {
        secondOpenPopup.resolve(retryEntry?.id ?? null);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(trigger).toHaveAttribute("aria-busy", "true");
      expect(trigger.querySelector("[data-native-menu-retry-spinner]")).toBeNull();

      await act(async () => {
        vi.advanceTimersByTime(310);
      });
      expect(trigger.querySelector("[data-native-menu-retry-spinner]")).not.toBeNull();
      expect(popup).toHaveBeenCalledTimes(2);

      await act(async () => {
        vi.advanceTimersByTime(590);
        thirdRetryRead.resolve({
          sessionId: "session",
          features: { rename: { available: true } },
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(popup).toHaveBeenCalledTimes(3);
      const renameEntry = popup.mock.calls[2]![0].items.find(
        (entry) => entry.label === copy.rename,
      );
      expect(renameEntry?.enabled).toBe(true);
      expect(trigger.querySelector("[data-native-menu-retry-spinner]")).toBeNull();

      await act(async () => {
        thirdRetriedPopup.resolve(renameEntry?.id ?? null);
        await Promise.resolve();
      });
      expect(screen.getByRole("dialog", { name: copy.rename })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds prewarm concurrency slots until non-cancellable IPC service requests settle across WebClient -> conversation-bridge, capping service in-flight at 2 across 10 Codex rows (F5)", async () => {
    vi.useFakeTimers();
    try {
      let inFlightOnService = 0;
      let peakInFlightOnService = 0;
      let totalDispatchedToService = 0;
      let cancelReadCalls = 0;
      const dispatchedRoutes: string[] = [];
      const serviceResolvers: Array<() => void> = [];

      // Models preload ipcRenderer.invoke("agentkib:conversation:request") -> registerConversationIpc -> service.localRequest,
      // where managed/capabilities and managed/resume-command are non-history GET routes that run without cancelRead.
      const realIpcBridge: DesktopConversationBridge = {
        request: (route: string, _body?: unknown, requestId?: string) => {
          expect(requestId).toBeUndefined();
          dispatchedRoutes.push(route);
          inFlightOnService += 1;
          totalDispatchedToService += 1;
          peakInFlightOnService = Math.max(peakInFlightOnService, inFlightOnService);
          return new Promise<{ status: number; body: unknown }>((resolve) => {
            serviceResolvers.push(() => {
              inFlightOnService -= 1;
              const response = route.includes("access")
                ? {
                    status: 200,
                    body: { status: "approved", bootId: "boot", csrfToken: "" },
                  }
                : route.includes("resume-command")
                  ? { status: 200, body: { available: true, command: "codex resume s" } }
                  : {
                      status: 200,
                      body: { sessionId: "s", features: { rename: { available: true } } },
                    };
              resolve(response);
            });
          });
        },
        cancelRead: async () => {
          cancelReadCalls += 1;
        },
        upload: vi.fn(),
        subscribe: vi.fn(),
        acknowledge: vi.fn(),
        unsubscribe: vi.fn(),
        onEvent: () => () => undefined,
        onUnavailable: () => () => undefined,
        onControlChanged: () => () => undefined,
      };
      createConversationClient.mockImplementation(
        () =>
          new WebClient(
            undefined,
            { type: "same-origin" },
            createDesktopConversationAdapter(() => realIpcBridge, true),
            { claudeUpdates: true },
          ),
      );

      let pushGlassListener:
        | ((settings: { supported: boolean; enabled: boolean; active: boolean }) => void)
        | undefined;
      getDesktop.mockReturnValue({
        claude: { request: claudeRequest },
        events: {
          onLiquidGlassChanged: (
            listener: (settings: { supported: boolean; enabled: boolean; active: boolean }) => void,
          ) => {
            pushGlassListener = listener;
            return () => {
              pushGlassListener = undefined;
            };
          },
        },
        shell: {
          liquidGlass: async () => ({ supported: true, enabled: false, active: false }),
        },
      });

      const cache = createSessionMenuCapabilitiesCache();
      const { container } = render(
        <AppDialogProvider>
          <SessionMenuCapabilitiesCacheProvider value={cache}>
            {Array.from({ length: 10 }, (_, index) => (
              <div key={index} data-session-menu-row={`s-${index}`}>
                <SessionRowMenu
                  session={{ ...summary("codex"), id: `s-${index}`, title: `Row ${index}` }}
                  sidebar={{ local: true }}
                />
              </div>
            ))}
          </SessionMenuCapabilitiesCacheProvider>
        </AppDialogProvider>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const rows = [...container.querySelectorAll<HTMLElement>("[data-session-menu-row]")];

      // 1) With Liquid Glass inactive: sweeping all 10 rows dispatches 0 prewarm requests to service.localRequest.
      for (let i = 0; i < 10; i += 1) {
        fireEvent.pointerEnter(rows[i]!);
        await act(async () => {
          vi.advanceTimersByTime(120);
        });
        fireEvent.pointerLeave(rows[i]!);
        await act(async () => {
          vi.advanceTimersByTime(16);
        });
      }
      expect(totalDispatchedToService).toBe(0);

      // 2) Enable Liquid Glass and sweep all 10 local Codex rows (120ms hover, 16ms gap, no menu opened):
      //    service.localRequest peak in-flight stays strictly 2 (never 4, 6, ..., 20).
      act(() => {
        pushGlassListener?.({ supported: true, enabled: true, active: true });
      });
      expect(document.documentElement.dataset.liquidGlass).toBe("true");

      for (let i = 0; i < 10; i += 1) {
        fireEvent.pointerEnter(rows[i]!);
        await act(async () => {
          vi.advanceTimersByTime(120);
          await Promise.resolve();
        });
        fireEvent.pointerLeave(rows[i]!);
        await act(async () => {
          vi.advanceTimersByTime(16);
          await Promise.resolve();
        });
      }

      expect(peakInFlightOnService).toBe(2);
      expect(inFlightOnService).toBe(2);
      expect(totalDispatchedToService).toBe(2);
      expect(cancelReadCalls).toBe(0);

      // Once the 2 in-flight service.localRequest calls settle, abandoned rows 1..9 do NOT fire retroactively.
      await act(async () => {
        while (serviceResolvers.length > 0) {
          serviceResolvers.shift()?.();
        }
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(inFlightOnService).toBe(0);
      expect(totalDispatchedToService).toBe(2);

      // Hovering row 9 dispatches its 2 service reads (capabilities + resume-command), and clicking row 9 reuses both with 0 duplicates (only adding the foreground access probe).
      dispatchedRoutes.length = 0;
      fireEvent.pointerEnter(rows[9]!);
      await act(async () => {
        await Promise.resolve();
      });
      expect(totalDispatchedToService).toBe(4);
      expect(inFlightOnService).toBe(2);
      expect(dispatchedRoutes.filter((r) => r.includes("capabilities"))).toHaveLength(1);
      expect(dispatchedRoutes.filter((r) => r.includes("resume-command"))).toHaveLength(1);

      fireEvent.click(within(rows[9]!).getByRole("button", { name: copy.rowMenu }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(dispatchedRoutes.filter((r) => r.includes("capabilities"))).toHaveLength(1);
      expect(dispatchedRoutes.filter((r) => r.includes("resume-command"))).toHaveLength(1);

      await act(async () => {
        while (serviceResolvers.length > 0) {
          serviceResolvers.shift()?.();
        }
        await Promise.resolve();
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
