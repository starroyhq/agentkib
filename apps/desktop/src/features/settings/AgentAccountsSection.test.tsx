// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import { deferred } from "@/test/deferred";
import { toast } from "sonner";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  LocalAgentAccountLaunch,
  LocalAgentAccountProvider,
  LocalAgentAccountRequest,
} from "@agentkib/backend/local-runtime-ipc";
import { initializeI18n } from "@/core/i18n";
import type { ConversationSessionSummary } from "@/core/types";
import {
  agentAccountKeys,
  AGENT_ACCOUNT_PROFILES,
  type AgentAccountStatusSnapshot,
} from "./agent-account-query";
import { AgentAccountsSection } from "./AgentAccountsSection";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
const foregroundListeners = vi.hoisted(() => new Set<() => void>());
vi.mock("@agentkib/session-ui", async (original) => ({
  ...(await original<typeof import("@agentkib/session-ui")>()),
  subscribeSessionForegroundRefresh: (listener: () => void) => {
    foregroundListeners.add(listener);
    return () => {
      foregroundListeners.delete(listener);
    };
  },
}));

vi.mock("@/features/agents/AgentIcon", () => ({ AgentIcon: () => null }));

function session(
  id: string,
  agent: ConversationSessionSummary["agent"],
  status = "running",
): ConversationSessionSummary {
  return {
    id,
    agent,
    workspace_id: "ws-1",
    title: id,
    availability: "readable",
    created_at: "2026-12-13T00:00:00Z",
    updated_at: "2026-12-13T00:00:00Z",
    continuation: { status },
  } as ConversationSessionSummary;
}

function defaultStatuses(): Record<LocalAgentAccountProvider, AgentAccountStatusSnapshot> {
  return {
    codex: { state: "signed-out", loginAvailable: true },
    "claude-code": { state: "signed-in", loginAvailable: true },
    devin: { state: "external", loginAvailable: true },
    antigravity: { state: "unsupported", loginAvailable: true },
    "deepseek-harness": { state: "unsupported", loginAvailable: true },
  };
}

function setupDesktopMock(
  statuses: Record<LocalAgentAccountProvider, AgentAccountStatusSnapshot> = defaultStatuses(),
) {
  const agentAccount = vi.fn(
    async (
      request: LocalAgentAccountRequest,
    ): Promise<AgentAccountStatusSnapshot | LocalAgentAccountLaunch> => {
      if (request.action === "status") return statuses[request.agent];
      return {
        started: AGENT_ACCOUNT_PROFILES[request.agent].launcher,
      };
    },
  );
  vi.stubGlobal("agentkibDesktop", {
    home: { agentAccount },
  });
  return { agentAccount, statuses };
}

function renderSection(props: Parameters<typeof AgentAccountsSection>[0] = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <AgentAccountsSection
          sessions={props.sessions ?? []}
          disabledProviders={props.disabledProviders ?? new Set()}
        />
      </QueryClientProvider>,
    ),
  };
}

describe("AgentAccountsSection", () => {
  beforeAll(() => initializeI18n("en-US"));
  beforeEach(() => {
    vi.clearAllMocks();
    foregroundListeners.clear();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders nothing outside desktop when home.agentAccount is unavailable", () => {
    vi.stubGlobal("agentkibDesktop", undefined);
    const { container } = renderSection();
    expect(container).toBeEmptyDOMElement();
  });

  it("displays all five providers with official states and never renders credential inputs", async () => {
    setupDesktopMock();
    const { container } = renderSection();

    const list = await screen.findByTestId("agent-accounts-list");
    expect(within(list).getByText("Codex")).toBeVisible();
    expect(within(list).getByText("Claude Code")).toBeVisible();
    expect(within(list).getByText("Devin")).toBeVisible();
    expect(within(list).getByText("Antigravity")).toBeVisible();
    expect(within(list).getByText("DeepSeek Harness")).toBeVisible();

    expect(await within(list).findByText("Not signed in")).toBeVisible();
    expect(within(list).getByText("Signed in")).toBeVisible();
    expect(within(list).getByText("External credentials")).toBeVisible();
    expect(within(list).getByText("Check in terminal")).toBeVisible();
    expect(within(list).getByText("Managed in app")).toBeVisible();

    // Credential boundary red line: zero text, key, or rich-text input fields.
    expect(container.querySelectorAll("input, textarea, [contenteditable]")).toHaveLength(0);
  });

  it("hard-blocks sign-in when an Agent has running sessions or an active AGY shared-slot lease", async () => {
    const statuses = defaultStatuses();
    statuses.antigravity = {
      state: "unsupported",
      loginAvailable: false,
      authRoot: { present: true, source: "default-gemini-dir", leaseState: "active" },
    };
    const { agentAccount } = setupDesktopMock(statuses);

    renderSection({
      sessions: [
        session("codex-turn-1", "codex", "running"),
        session("claude-turn-1", "claude-code", "awaiting-approval"),
      ],
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Sign in · Codex" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Sign in · Claude Code" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Sign in · Antigravity" })).toBeDisabled();
    });

    const codexRow = document.querySelector('[data-agent-account-row="codex"]')!;
    const agyRow = document.querySelector('[data-agent-account-row="antigravity"]')!;
    expect(codexRow.getAttribute("data-account-guard")).toBe("running");
    expect(agyRow.getAttribute("data-account-guard")).toBe("running");
    expect(within(codexRow as HTMLElement).getByText(/1 session running/)).toBeVisible();
    expect(within(agyRow as HTMLElement).getByText(/Shared slot lease is active/)).toBeVisible();

    // Idle providers remain actionable.
    expect(screen.getByRole("button", { name: "Sign in · Devin" })).toBeEnabled();
    expect(agentAccount).not.toHaveBeenCalledWith(expect.objectContaining({ action: "login" }));
  });

  it("requires explicit idle confirmation before launching official login and refreshes on foreground return", async () => {
    const user = userEvent.setup();
    const { agentAccount, statuses } = setupDesktopMock();
    renderSection();

    const codexButton = await screen.findByRole("button", { name: "Sign in · Codex" });
    await waitFor(() => expect(codexButton).toBeEnabled());

    await user.click(codexButton);
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Sign in to Codex")).toBeVisible();
    expect(
      within(dialog).getByText(/AgentKib does not read, store, or relay tokens or keys/),
    ).toBeVisible();
    expect(dialog.querySelectorAll("input, textarea, [contenteditable]")).toHaveLength(0);

    // Cancelling does not invoke login.
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(agentAccount).not.toHaveBeenCalledWith({ agent: "codex", action: "login" });

    // Confirming invokes official login with strict payload shape.
    await user.click(codexButton);
    const confirmDialog = await screen.findByRole("alertdialog");
    await user.click(
      within(confirmDialog).getByRole("button", { name: "Open terminal to sign in" }),
    );
    await waitFor(() =>
      expect(agentAccount).toHaveBeenCalledWith({ agent: "codex", action: "login" }),
    );

    // Returning to foreground after completing login refreshes Codex to Signed in.
    statuses.codex = { state: "signed-in", loginAvailable: true };
    act(() => {
      for (const listener of foregroundListeners) listener();
    });

    const codexRow = document.querySelector('[data-agent-account-row="codex"]') as HTMLElement;
    await waitFor(() => expect(within(codexRow).getByText("Signed in")).toBeVisible());
  });

  it("shows Antigravity process exclusion warning in confirmation and opens DSH as an app", async () => {
    const user = userEvent.setup();
    const { agentAccount } = setupDesktopMock();
    renderSection();

    const agyButton = await screen.findByRole("button", { name: "Sign in · Antigravity" });
    await waitFor(() => expect(agyButton).toBeEnabled());
    await user.click(agyButton);
    const agyDialog = await screen.findByRole("alertdialog");
    expect(within(agyDialog).getByText(/While agy stays open in the terminal/)).toBeVisible();
    await user.click(within(agyDialog).getByRole("button", { name: "Cancel" }));

    const dshButton = screen.getByRole("button", { name: "Open app · DeepSeek Harness" });
    await user.click(dshButton);
    const dshDialog = await screen.findByRole("alertdialog");
    await user.click(within(dshDialog).getByRole("button", { name: "Open app" }));
    await waitFor(() =>
      expect(agentAccount).toHaveBeenCalledWith({
        agent: "deepseek-harness",
        action: "login",
      }),
    );
  });

  it("checks the latest lease again when confirming an idle dialog", async () => {
    const user = userEvent.setup();
    const { agentAccount } = setupDesktopMock();
    const { client } = renderSection();
    await screen.findByText("Check in terminal");
    await user.click(screen.getByRole("button", { name: "Sign in · Antigravity" }));
    const dialog = screen.getByRole("alertdialog");
    client.setQueryData(agentAccountKeys.provider("antigravity"), {
      state: "unsupported",
      loginAvailable: false,
      authRoot: { present: true, source: "default-gemini-dir", leaseState: "intent" },
    });
    await user.click(within(dialog).getByRole("button", { name: "Open terminal to sign in" }));
    expect(agentAccount).not.toHaveBeenCalledWith({ agent: "antigravity", action: "login" });
    expect(toast.warning).toHaveBeenCalledWith(expect.stringMatching(/unsettled shared slot/i));
  });

  it("finishing one provider cannot release a different pending login", async () => {
    const user = userEvent.setup();
    const { agentAccount } = setupDesktopMock();
    renderSection();
    await screen.findByText("Not signed in");
    const first = deferred<LocalAgentAccountLaunch>();
    agentAccount.mockReturnValueOnce(first.promise);
    const signIn = (name: string) => screen.getByRole("button", { name: "Sign in · " + name });
    for (const provider of ["Codex", "Devin"]) {
      await user.click(signIn(provider));
      await user.click(screen.getByRole("button", { name: "Open terminal to sign in" }));
    }
    try {
      expect(agentAccount).toHaveBeenCalledWith({ agent: "devin", action: "login" });
      expect(signIn("Codex")).toBeDisabled();
      expect(signIn("Devin")).toBeEnabled();
    } finally {
      await act(async () => first.resolve({ started: "terminal" }));
    }
    expect(signIn("Codex")).toBeEnabled();
  });

  it.each([true, false])("settles a login under StrictMode, success=%s", async (success) => {
    const user = userEvent.setup();
    const { agentAccount, statuses } = setupDesktopMock();
    render(
      <StrictMode>
        <QueryClientProvider client={new QueryClient()}>
          <AgentAccountsSection sessions={[]} disabledProviders={new Set()} />
        </QueryClientProvider>
      </StrictMode>,
    );
    await screen.findByText("Check in terminal");
    const signIn = screen.getByRole("button", { name: "Sign in · Antigravity" });
    await user.click(signIn);
    const result = deferred<LocalAgentAccountLaunch>();
    agentAccount.mockImplementation(async ({ agent, action }) =>
      action === "status" ? statuses[agent] : result.promise,
    );
    await user.click(screen.getByRole("button", { name: "Open terminal to sign in" }));
    expect(signIn).toBeDisabled();
    await act(async () => {
      if (success) result.resolve({ started: "terminal" });
      else result.reject(new Error("login-in-progress"));
    });
    expect(signIn).toBeEnabled();
    if (!success) {
      expect(toast.error).toHaveBeenCalledWith("An official sign-in flow is already in progress.");
      expect(agentAccount).toHaveBeenLastCalledWith({ agent: "antigravity", action: "status" });
    }
  });

  it("re-checks running sessions at confirm time and aborts if a turn started while dialog was open", async () => {
    const user = userEvent.setup();
    const { agentAccount } = setupDesktopMock();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={client}>
        <AgentAccountsSection sessions={[]} disabledProviders={new Set()} />
      </QueryClientProvider>,
    );

    const codexButton = await screen.findByRole("button", { name: "Sign in · Codex" });
    await waitFor(() => expect(codexButton).toBeEnabled());
    await user.click(codexButton);
    const dialog = await screen.findByRole("alertdialog");

    // A Codex session starts running before the user confirms.
    view.rerender(
      <QueryClientProvider client={client}>
        <AgentAccountsSection
          sessions={[session("codex-late-turn", "codex", "running")]}
          disabledProviders={new Set()}
        />
      </QueryClientProvider>,
    );

    await user.click(within(dialog).getByRole("button", { name: "Open terminal to sign in" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(agentAccount).not.toHaveBeenCalledWith({ agent: "codex", action: "login" });
  });
});
