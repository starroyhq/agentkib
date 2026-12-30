// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import { deferred } from "@/test/deferred";
import { toast } from "sonner";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  LocalAgentAccountLaunch,
  LocalAgentAccountProvider,
  LocalAgentAccountRequest,
} from "@agentkib/backend/local-runtime-ipc";
import { initializeI18n } from "@/core/i18n";
import type { AgentInstallation, ConversationSessionSummary } from "@/core/types";
import {
  agentAccountKeys,
  AGENT_ACCOUNT_PROFILES,
  type AgentAccountStatusSnapshot,
} from "./agent-account-query";
import { AgentAccountsSection } from "./AgentAccountsSection";
import { InlineAccountLoginButton, useAgentAccountLogin } from "./useAgentAccountLogin";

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
  options: { installations?: AgentInstallation[] } = {},
) {
  const inflight = new Set<Promise<unknown>>();
  const track = <T,>(promise: Promise<T>): Promise<T> => {
    inflight.add(promise);
    void promise.finally(() => inflight.delete(promise));
    return promise;
  };
  const agentAccount = vi.fn(
    (
      request: LocalAgentAccountRequest,
    ): Promise<AgentAccountStatusSnapshot | LocalAgentAccountLaunch> =>
      track(
        Promise.resolve(
          request.action === "status"
            ? statuses[request.agent]
            : { started: AGENT_ACCOUNT_PROFILES[request.agent].launcher },
        ),
      ),
  );
  const agentInstallations = options.installations
    ? vi.fn(() => track(Promise.resolve(options.installations!)))
    : undefined;
  vi.stubGlobal("agentkibDesktop", {
    home: {
      agentAccount,
      ...(agentInstallations ? { agentInstallations } : {}),
    },
  });
  const drain = async () => {
    // Wait on real tracked promises until no further microtask-chained bridge calls remain.
    for (let pass = 0; pass < 8; pass += 1) {
      if (inflight.size > 0) {
        await Promise.allSettled([...inflight]);
      }
      await Promise.resolve();
      if (inflight.size === 0) break;
    }
  };
  return { agentAccount, agentInstallations, statuses, drain };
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
    const { drain } = setupDesktopMock();
    const { container } = renderSection();
    await act(drain);

    const list = screen.getByTestId("agent-accounts-list");
    expect(within(list).getByText("Codex")).toBeVisible();
    expect(within(list).getByText("Claude Code")).toBeVisible();
    expect(within(list).getByText("Devin")).toBeVisible();
    expect(within(list).getByText("Antigravity")).toBeVisible();
    expect(within(list).getByText("DeepSeek Harness")).toBeVisible();

    expect(within(list).getByText("Not signed in")).toBeVisible();
    expect(within(list).getByText("Signed in")).toBeVisible();
    expect(within(list).getByText("External credentials")).toBeVisible();
    expect(within(list).getByText("Check in terminal")).toBeVisible();
    expect(within(list).getByText("Managed in app")).toBeVisible();

    // Credential boundary red line: zero text, key, or rich-text input fields.
    expect(container.querySelectorAll("input, textarea, [contenteditable]")).toHaveLength(0);
  });

  it("hard-blocks sign-in with accessible blocking descriptions when running or under active AGY lease", async () => {
    const statuses = defaultStatuses();
    statuses.antigravity = {
      state: "unsupported",
      loginAvailable: false,
      authRoot: { present: true, source: "default-gemini-dir", leaseState: "active" },
    };
    const { agentAccount, drain } = setupDesktopMock(statuses);

    renderSection({
      sessions: [
        session("codex-turn-1", "codex", "running"),
        session("claude-turn-1", "claude-code", "awaiting-approval"),
      ],
    });
    await act(drain);

    const codexBtn = screen.getByRole("button", { name: "Sign in · Codex" });
    const claudeBtn = screen.getByRole("button", { name: "Sign in · Claude Code" });
    const agyBtn = screen.getByRole("button", { name: "Sign in · Antigravity" });
    expect(codexBtn).toBeDisabled();
    expect(claudeBtn).toBeDisabled();
    expect(agyBtn).toBeDisabled();

    // F4: hard-blocked action buttons expose their visible blocking reason as accessible description.
    expect(codexBtn).toHaveAccessibleDescription(/1 session running/);
    expect(claudeBtn).toHaveAccessibleDescription(/1 session running/);
    expect(agyBtn).toHaveAccessibleDescription(/Shared slot lease is active/);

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

  it("shows a generic retryable hint instead of CLI-missing when a signed-in provider reports loginAvailable=false without blocking (F3)", async () => {
    const statuses = defaultStatuses();
    // Queue recheck failure preserves signed-in and sets loginAvailable=false with no blocking field.
    statuses.codex = { state: "signed-in", loginAvailable: false };
    // Missing CLI with explicit installation evidence (installed: false).
    statuses.devin = { state: "unknown", loginAvailable: false };
    const { drain } = setupDesktopMock(statuses, {
      installations: [
        { agent: "codex", installed: true, configured: true, warnings: [] },
        { agent: "devin", installed: false, configured: false, warnings: [] },
      ],
    });

    renderSection();
    await act(drain);

    const codexRow = document.querySelector('[data-agent-account-row="codex"]') as HTMLElement;
    expect(within(codexRow).getByText("Signed in")).toBeVisible();
    expect(within(codexRow).queryByText(/CLI not found/i)).toBeNull();
    const codexBtn = within(codexRow).getByRole("button", { name: "Sign in · Codex" });
    expect(codexBtn).toBeDisabled();
    expect(codexBtn).toHaveAccessibleDescription(/Sign-in is currently unavailable/i);

    const devinRow = document.querySelector('[data-agent-account-row="devin"]') as HTMLElement;
    const devinBtn = within(devinRow).getByRole("button", { name: "Sign in · Devin" });
    expect(devinBtn).toBeDisabled();
    expect(within(devinRow).getByText(/CLI not found/i)).toBeVisible();
    expect(devinBtn).toHaveAccessibleDescription(/CLI not found/i);
  });

  it("requires explicit idle confirmation before launching official login and refreshes on foreground return", async () => {
    const user = userEvent.setup();
    const { agentAccount, statuses, drain } = setupDesktopMock();
    renderSection();
    await act(drain);

    const codexButton = screen.getByRole("button", { name: "Sign in · Codex" });
    expect(codexButton).toBeEnabled();

    await user.click(codexButton);
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText("Sign in to Codex")).toBeVisible();
    expect(
      within(dialog).getByText(/AgentKib does not read, store, or relay tokens or keys/),
    ).toBeVisible();
    expect(dialog.querySelectorAll("input, textarea, [contenteditable]")).toHaveLength(0);

    // Cancelling does not invoke login.
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(agentAccount).not.toHaveBeenCalledWith({ agent: "codex", action: "login" });

    // Confirming invokes official login with strict payload shape.
    await user.click(codexButton);
    const confirmDialog = screen.getByRole("alertdialog");
    await user.click(
      within(confirmDialog).getByRole("button", { name: "Open terminal to sign in" }),
    );
    await act(drain);
    expect(agentAccount).toHaveBeenCalledWith({ agent: "codex", action: "login" });

    // Returning to foreground after completing login refreshes Codex to Signed in.
    statuses.codex = { state: "signed-in", loginAvailable: true };
    await act(async () => {
      for (const listener of foregroundListeners) listener();
      await drain();
    });

    const codexRow = document.querySelector('[data-agent-account-row="codex"]') as HTMLElement;
    expect(within(codexRow).getByText("Signed in")).toBeVisible();
  });

  it("does not drop post-login foreground refresh when another provider's slow status read is still in flight (F1)", async () => {
    const user = userEvent.setup();
    const statuses = defaultStatuses();
    statuses["claude-code"] = { state: "signed-out", loginAvailable: true };
    const { agentAccount, drain } = setupDesktopMock(statuses);

    renderSection();
    await act(drain);

    // Trigger manual refresh of all 5 providers; hang Codex's 2nd status read while Claude settles.
    const slowCodexRead = deferred<AgentAccountStatusSnapshot>();
    const statusCalls: Record<LocalAgentAccountProvider, number> = {
      codex: 1,
      "claude-code": 1,
      devin: 1,
      antigravity: 1,
      "deepseek-harness": 1,
    };
    let claudeReadStartedAfterReturn = false;
    let returnedToForeground = false;
    const statusHandlers: Partial<
      Record<LocalAgentAccountProvider, () => Promise<AgentAccountStatusSnapshot>>
    > = {
      codex: () =>
        statusCalls.codex === 2 ? slowCodexRead.promise : Promise.resolve(statuses.codex),
      "claude-code": () => {
        if (returnedToForeground) claudeReadStartedAfterReturn = true;
        return Promise.resolve(statuses["claude-code"]);
      },
    };

    agentAccount.mockImplementation((request: LocalAgentAccountRequest) => {
      if (request.action === "login") {
        return Promise.resolve({ started: AGENT_ACCOUNT_PROFILES[request.agent].launcher });
      }
      statusCalls[request.agent] += 1;
      const custom = statusHandlers[request.agent];
      return custom ? custom() : Promise.resolve(statuses[request.agent]);
    });

    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(statusCalls.codex).toBe(2);
    expect(statusCalls["claude-code"]).toBe(2);

    // Claude Code settled as signed-out while Codex's 2nd read is still hanging; launch Claude login.
    const claudeBtn = screen.getByRole("button", { name: "Sign in · Claude Code" });
    expect(claudeBtn).toBeEnabled();
    await user.click(claudeBtn);
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Open terminal to sign in",
      }),
    );
    expect(agentAccount).toHaveBeenCalledWith({ agent: "claude-code", action: "login" });

    // Complete Claude login and return to foreground BEFORE Codex's slow 2nd read finishes.
    statuses["claude-code"] = { state: "signed-in", loginAvailable: true };
    returnedToForeground = true;
    await act(async () => {
      for (const listener of foregroundListeners) listener();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Claude Code must refresh and display Signed in immediately without waiting for slow Codex.
    const claudeRow = document.querySelector(
      '[data-agent-account-row="claude-code"]',
    ) as HTMLElement;
    expect(claudeReadStartedAfterReturn).toBe(true);
    expect(statusCalls["claude-code"]).toBe(3);
    expect(within(claudeRow).getByText("Signed in")).toBeVisible();

    // Release slow Codex read and verify Codex runs its queued post-return follow-up refresh.
    await act(async () => {
      slowCodexRead.resolve({ state: "signed-out", loginAvailable: true });
      await slowCodexRead.promise;
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(statusCalls.codex).toBe(3);
  });

  it("shows Antigravity process exclusion warning in confirmation and opens DSH as an app", async () => {
    const user = userEvent.setup();
    const { agentAccount, drain } = setupDesktopMock();
    renderSection();
    await act(drain);

    const agyButton = screen.getByRole("button", { name: "Sign in · Antigravity" });
    expect(agyButton).toBeEnabled();
    await user.click(agyButton);
    const agyDialog = screen.getByRole("alertdialog");
    expect(within(agyDialog).getByText(/While agy stays open in the terminal/)).toBeVisible();
    await user.click(within(agyDialog).getByRole("button", { name: "Cancel" }));

    const dshButton = screen.getByRole("button", { name: "Open app · DeepSeek Harness" });
    await user.click(dshButton);
    const dshDialog = screen.getByRole("alertdialog");
    await user.click(within(dshDialog).getByRole("button", { name: "Open app" }));
    await act(drain);
    expect(agentAccount).toHaveBeenCalledWith({
      agent: "deepseek-harness",
      action: "login",
    });
  });

  it("checks the latest lease again when confirming an idle dialog", async () => {
    const user = userEvent.setup();
    const { agentAccount, drain } = setupDesktopMock();
    const { client } = renderSection();
    await act(drain);
    expect(screen.getByText("Check in terminal")).toBeVisible();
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
    const { agentAccount, drain } = setupDesktopMock();
    renderSection();
    await act(drain);
    expect(screen.getByText("Not signed in")).toBeVisible();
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
    const { agentAccount, statuses, drain } = setupDesktopMock();
    render(
      <StrictMode>
        <QueryClientProvider client={new QueryClient()}>
          <AgentAccountsSection sessions={[]} disabledProviders={new Set()} />
        </QueryClientProvider>
      </StrictMode>,
    );
    await act(drain);
    expect(screen.getByText("Check in terminal")).toBeVisible();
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
      expect(toast.error).toHaveBeenCalledWith("An official sign-in flow is already in progress");
      expect(agentAccount).toHaveBeenLastCalledWith({ agent: "antigravity", action: "status" });
    }
  });

  it("re-checks running sessions at confirm time and aborts if a turn started while dialog was open", async () => {
    const user = userEvent.setup();
    const { agentAccount, drain } = setupDesktopMock();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={client}>
        <AgentAccountsSection sessions={[]} disabledProviders={new Set()} />
      </QueryClientProvider>,
    );
    await act(drain);

    const codexButton = screen.getByRole("button", { name: "Sign in · Codex" });
    expect(codexButton).toBeEnabled();
    await user.click(codexButton);
    const dialog = screen.getByRole("alertdialog");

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
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(agentAccount).not.toHaveBeenCalledWith({ agent: "codex", action: "login" });
  });

  it("F5: invalidates stale login availability when status recheck rejects (manual refresh, open confirm dialog, post-login return) and recovers on next success", async () => {
    const user = userEvent.setup();
    const statuses = defaultStatuses();
    const { agentAccount, drain } = setupDesktopMock(statuses);
    const { client } = renderSection();
    await act(drain);

    const codexRow = document.querySelector('[data-agent-account-row="codex"]') as HTMLElement;
    const codexButton = within(codexRow).getByRole("button", { name: "Sign in · Codex" });
    expect(within(codexRow).getByText("Not signed in")).toBeVisible();
    expect(codexButton).toBeEnabled();

    // 1) Manual refresh rejects Codex status -> must NOT keep showing Signed out or allow login.
    const statusErrors: Partial<Record<LocalAgentAccountProvider, Error>> = {
      codex: new Error("account_unavailable"),
    };
    const trackedCalls = new Set<Promise<unknown>>();
    const track = <T,>(p: Promise<T>): Promise<T> => {
      trackedCalls.add(p);
      void p.then(
        () => trackedCalls.delete(p),
        () => trackedCalls.delete(p),
      );
      return p;
    };
    const drainCustom = async () => {
      for (let pass = 0; pass < 8; pass += 1) {
        if (trackedCalls.size > 0) await Promise.allSettled([...trackedCalls]);
        await Promise.resolve();
        if (trackedCalls.size === 0) break;
      }
    };
    agentAccount.mockImplementation((request: LocalAgentAccountRequest) => {
      if (request.action === "login") {
        return track(Promise.resolve({ started: AGENT_ACCOUNT_PROFILES[request.agent].launcher }));
      }
      const err = statusErrors[request.agent];
      return track(err ? Promise.reject(err) : Promise.resolve(statuses[request.agent]));
    });

    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    await act(drainCustom);
    expect(within(codexRow).getByText("Status unconfirmed")).toBeVisible();
    expect(within(codexRow).queryByText("Not signed in")).toBeNull();
    expect(codexButton).toBeDisabled();
    expect(codexButton).toHaveAccessibleDescription(
      "Sign-in is currently unavailable. Refresh to try again",
    );
    expect(agentAccount).not.toHaveBeenCalledWith({ agent: "codex", action: "login" });

    // 2) Next refresh recovers Codex -> Signed out + button enabled again.
    delete statusErrors.codex;
    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    await act(drainCustom);
    expect(within(codexRow).getByText("Not signed in")).toBeVisible();
    expect(codexButton).toBeEnabled();

    // 3) Confirm dialog is already open when a status recheck fails -> confirming MUST NOT launch!
    await user.click(codexButton);
    const openDialog = screen.getByRole("alertdialog");
    statusErrors.codex = new Error("account_unavailable");
    await act(async () => {
      await client.refetchQueries({ queryKey: agentAccountKeys.provider("codex"), exact: true });
      await drainCustom();
    });
    await user.click(within(openDialog).getByRole("button", { name: "Open terminal to sign in" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(agentAccount).not.toHaveBeenCalledWith({ agent: "codex", action: "login" });
    expect(within(codexRow).getByText("Status unconfirmed")).toBeVisible();
    expect(codexButton).toBeDisabled();

    // 4) Recover, launch login once, return to foreground where recheck fails -> cannot launch a 2nd time until recovery!
    delete statusErrors.codex;
    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    await act(drainCustom);
    expect(codexButton).toBeEnabled();

    await user.click(codexButton);
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Open terminal to sign in",
      }),
    );
    await act(drainCustom);
    expect(agentAccount.mock.calls.filter(([req]) => req.action === "login")).toHaveLength(1);

    statusErrors.codex = new Error("account_unavailable");
    await act(async () => {
      for (const listener of foregroundListeners) listener();
      await drainCustom();
    });
    expect(within(codexRow).getByText("Status unconfirmed")).toBeVisible();
    expect(codexButton).toBeDisabled();

    // Recovery refresh shows Signed in and re-enables the button.
    delete statusErrors.codex;
    statuses.codex = { state: "signed-in", loginAvailable: true };
    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    await act(drainCustom);
    expect(within(codexRow).getByText("Signed in")).toBeVisible();
    expect(codexButton).toBeEnabled();
  });

  it("F5 + coalescing: disables inline login button when status recheck rejects and coalesces multiple same-provider inline buttons on a single foreground return", async () => {
    const statuses = defaultStatuses();
    let devinError: Error | undefined;
    let devinStatusCalls = 0;
    const tracked = new Set<Promise<unknown>>();
    const track = <T,>(p: Promise<T>): Promise<T> => {
      tracked.add(p);
      void p.then(
        () => tracked.delete(p),
        () => tracked.delete(p),
      );
      return p;
    };
    const drainLocal = async () => {
      for (let pass = 0; pass < 8; pass += 1) {
        if (tracked.size > 0) await Promise.allSettled([...tracked]);
        await Promise.resolve();
        if (tracked.size === 0) break;
      }
    };
    const agentAccount = vi.fn((request: LocalAgentAccountRequest) => {
      if (request.action === "status") {
        devinStatusCalls += 1;
        return track(
          devinError ? Promise.reject(devinError) : Promise.resolve(statuses[request.agent]),
        );
      }
      return track(Promise.resolve({ started: "terminal" as const }));
    });
    vi.stubGlobal("agentkibDesktop", { home: { agentAccount } });

    function MultipleInlineButtons() {
      const login = useAgentAccountLogin({ sessions: [] });
      return (
        <div>
          <InlineAccountLoginButton agent="devin" login={login} />
          <InlineAccountLoginButton agent="devin" login={login} />
          <InlineAccountLoginButton agent="devin" login={login} />
          <InlineAccountLoginButton agent="devin" login={login} />
          {login.dialog}
        </div>
      );
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MultipleInlineButtons />
      </QueryClientProvider>,
    );
    await act(drainLocal);

    const buttons = screen.getAllByRole("button", { name: "Sign in · Devin" });
    expect(buttons).toHaveLength(4);
    for (const btn of buttons) expect(btn).toBeEnabled();
    expect(devinStatusCalls).toBe(1);

    // Single foreground return across 4 mounted same-provider buttons must coalesce to 1 status call,
    // and when that recheck rejects, all 4 inline buttons must disable immediately.
    devinError = new Error("account_unavailable");
    await act(async () => {
      for (const listener of foregroundListeners) listener();
      await drainLocal();
    });
    expect(devinStatusCalls).toBe(2);
    for (const btn of buttons) expect(btn).toBeDisabled();

    // Subsequent foreground recovery re-enables all 4 inline buttons with 1 coalesced status call.
    devinError = undefined;
    await act(async () => {
      for (const listener of foregroundListeners) listener();
      await drainLocal();
    });
    expect(devinStatusCalls).toBe(3);
    for (const btn of buttons) expect(btn).toBeEnabled();
  });
});
