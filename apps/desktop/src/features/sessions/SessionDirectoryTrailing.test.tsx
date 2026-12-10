// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readStateCopy, sessionContinuationCopy } from "@agentkib/session-ui";
import { initializeI18n, tr } from "@/core/i18n";
import type { ConversationSessionSummary } from "@/core/types";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import { SessionDirectoryEntry } from "./SessionDirectoryEntry";
import { SessionDirectoryTrailing } from "./SessionDirectoryTrailing";
import { worktreeLabel } from "./session-labels";
import { sessionCopy } from "./conversation/session-copy";

const { client, select, changed, deleted } = vi.hoisted(() => ({
  client: {
    sessionCapabilities: vi.fn(),
    codexResumeCommand: vi.fn().mockResolvedValue({ available: false }),
    managedResumeCommand: vi.fn().mockResolvedValue({ available: false }),
    access: vi.fn(),
    live: vi.fn(),
    sessionAction: vi.fn(),
  },
  select: vi.fn(),
  changed: vi.fn(),
  deleted: vi.fn(),
}));
vi.mock("@/core/conversation-bridge", () => ({
  createDesktopConversationClient: () => client,
}));

const worktree = {
  repository_group_id: "repository",
  name: "feature",
  path: "/projects/worktrees/feature",
  branch: "feature/status",
  status: "present" as const,
};
const unread = {
  source: "codex-native" as const,
  status: "unread" as const,
  freshness: "current" as const,
  version: "native:1",
  firstUnread: { type: "result" as const, resultId: "result", turnId: "turn" },
  latestResult: {
    id: "result",
    turnId: "turn",
    itemId: null,
    outcome: "completed" as const,
    completedAt: null,
  },
};
const summary = (fields: Partial<ConversationSessionSummary> = {}) =>
  ({
    id: "session",
    agent: "codex",
    title: "Synthetic session",
    workspace_id: "workspace",
    availability: "readable",
    archived: false,
    sidechain: false,
    ...fields,
  }) as ConversationSessionSummary;

function Row({
  session,
  sessions = [session],
  local = true,
  selected = false,
}: {
  session: ConversationSessionSummary;
  sessions?: ConversationSessionSummary[];
  local?: boolean;
  selected?: boolean;
}) {
  return (
    <AppDialogProvider>
      <div className="session-directory-row group/session" data-session-menu-row>
        <button
          type="button"
          aria-current={selected ? "page" : undefined}
          onClick={() => select(session.id)}
        >
          <SessionDirectoryEntry session={session} sessions={sessions} hideIndicators />
        </button>
        <SessionDirectoryTrailing
          session={session}
          sessions={sessions}
          workerSessions={sessions}
          local={local}
          onChanged={changed}
          onDeleted={deleted}
          onRemovedFromList={changed}
          onConnectTerminal={() => {}}
        />
      </div>
    </AppDialogProvider>
  );
}

function visualIndicator(container: HTMLElement) {
  return container.querySelector<HTMLElement>(".session-directory-indicator")!;
}

beforeEach(() => {
  initializeI18n("en-US");
  vi.clearAllMocks();
  client.sessionCapabilities.mockResolvedValue({
    sessionId: "session",
    features: { rename: { available: true } },
  });
  client.access.mockResolvedValue({ status: "approved", bootId: "boot", csrfToken: "" });
  client.live.mockResolvedValue({ sessionId: "session", revision: 1, status: "idle" });
  client.sessionAction.mockResolvedValue({ accepted: true });
});
afterEach(cleanup);

describe("the desktop directory's shared trailing status slot", () => {
  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "shows unread, then the running turn, then the worktree in %s",
    (locale) => {
      initializeI18n(locale);
      const session = summary({
        readState: unread,
        worktree,
        continuation: { status: "running", executionLocation: "agentkib" },
      });
      const view = render(<Row session={session} />);
      const indicator = visualIndicator(view.container);
      expect(indicator.querySelector("[data-unread]")).toHaveAttribute(
        "title",
        expect.stringContaining(readStateCopy(locale).unread),
      );
      expect(indicator.querySelector("[data-worktree-mark]")).toBeNull();
      const entry = screen.getByRole("button", { name: /^Synthetic session/ });
      expect(entry).toHaveAccessibleName(
        expect.stringContaining(sessionContinuationCopy(locale).running),
      );
      expect(entry).toHaveAccessibleName(expect.stringContaining(worktreeLabel(worktree, tr)));
      expect(indicator).toHaveAttribute("aria-hidden", "true");

      view.rerender(<Row session={{ ...session, readState: { ...unread, status: "read" } }} />);
      const afterRead = visualIndicator(view.container);
      expect(afterRead.querySelector("[data-unread]")).toBeNull();
      expect(afterRead.querySelector("[data-worktree-mark]")).toBeNull();
      expect(afterRead.querySelector(".animate-spin")).toBeInTheDocument();

      view.rerender(
        <Row
          session={{
            ...session,
            readState: { ...unread, status: "read" },
            continuation: { status: "idle", executionLocation: "agentkib" },
          }}
        />,
      );
      const afterTurn = visualIndicator(view.container);
      expect(afterTurn.querySelector("[data-worktree-mark]")).toHaveAttribute(
        "title",
        worktreeLabel(worktree, tr),
      );
      expect(afterTurn.querySelector(".animate-spin")).toBeNull();
    },
  );

  it("still shows native manual unread for a metadata-only session", () => {
    const view = render(
      <Row
        session={summary({
          availability: "metadata-only",
          readState: { ...unread, firstUnread: { type: "threadStart" }, latestResult: null },
        })}
      />,
    );
    expect(visualIndicator(view.container).querySelector("[data-unread]")).toHaveAttribute(
      "title",
      readStateCopy("en-US").manualUnread,
    );
    expect(screen.getByRole("button", { name: /^Synthetic session/ })).toHaveAccessibleName(
      expect.stringContaining(readStateCopy("en-US").manualUnread),
    );
  });

  it.each([
    { agent: "codex", local: false },
    { agent: "opencode", local: true },
  ] as const)("retains unread and allows copying the session ID for %j", ({ agent, local }) => {
    const view = render(<Row session={summary({ agent, readState: unread })} local={local} />);
    const slot = view.container.querySelector(".session-directory-trailing")!;
    expect(slot).toHaveAttribute("data-has-menu", "true");
    expect(slot).toHaveAttribute("data-has-indicator", "true");
    expect(visualIndicator(view.container).querySelector("[data-unread]")).not.toBeNull();
    expect(screen.getByRole("button", { name: sessionCopy["en-US"].rowMenu })).toBeInTheDocument();
  });

  it("falls back to runtime state when there is no unread result or worktree", () => {
    const view = render(
      <Row
        session={summary({ continuation: { status: "running", executionLocation: "agentkib" } })}
      />,
    );
    expect(visualIndicator(view.container).querySelector(".animate-spin")).toHaveAttribute(
      "title",
      sessionContinuationCopy("en-US").running,
    );
  });

  it("keeps the running indicator and opens the selected row's menu on right click", async () => {
    const view = render(
      <Row
        session={summary({ continuation: { status: "running", executionLocation: "agentkib" } })}
        selected
      />,
    );
    const entry = screen.getByRole("button", { name: /^Synthetic session/, current: "page" });
    expect(visualIndicator(view.container).querySelector(".animate-spin")).toBeInTheDocument();
    expect(fireEvent.contextMenu(entry, { clientX: 91, clientY: 57 })).toBe(false);
    expect(await screen.findByRole("menu")).toBeVisible();
    expect(screen.getByRole("menuitem", { name: sessionCopy["en-US"].rename })).toBeVisible();
    expect(select).not.toHaveBeenCalled();
  });

  it.each(["{Shift>}{F10}{/Shift}", "{ContextMenu}"])(
    "opens the focused row's menu with %s without selecting it",
    async (shortcut) => {
      const user = userEvent.setup();
      render(<Row session={summary()} />);
      await user.tab();
      const entry = screen.getByRole("button", { name: /^Synthetic session/ });
      expect(entry).toHaveFocus();
      await user.keyboard(shortcut);
      expect(await screen.findByRole("menu")).toBeVisible();
      expect(select).not.toHaveBeenCalled();
    },
  );

  it("allows a keyboard user to open an empty slot's menu without selecting the session", async () => {
    const user = userEvent.setup();
    const view = render(<Row session={summary()} />);
    const slot = view.container.querySelector(".session-directory-trailing")!;
    expect(slot).toHaveAttribute("data-has-menu", "true");
    expect(slot).not.toHaveAttribute("data-has-indicator");
    await user.tab();
    expect(screen.getByRole("button", { name: /^Synthetic session/ })).toHaveFocus();
    await user.tab();
    const menuButton = screen.getByRole("button", { name: sessionCopy["en-US"].rowMenu });
    expect(menuButton).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(await screen.findByRole("menu")).toBeVisible();
    expect(menuButton).toHaveAttribute("data-popup-open");
    expect(
      await screen.findByRole("menuitem", { name: sessionCopy["en-US"].rename }),
    ).toBeEnabled();
    expect(select).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(menuButton).toHaveFocus();
    expect(changed).not.toHaveBeenCalled();
    expect(deleted).not.toHaveBeenCalled();
  });

  it("shows whom a session works for next to its title, whatever the status slot shows", () => {
    const lead = summary({
      id: "lead",
      title: "Plan the release",
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const worker = summary({
      readState: unread,
      orchestration: { role: "worker", leadId: "lead", name: "api" },
    });
    const view = render(<Row session={worker} sessions={[lead, worker]} />);
    const mark = view.container.querySelector<HTMLElement>('[data-orchestration="worker"]')!;
    // Not in the part of the row kept for screen readers only: it is there to be seen.
    expect(mark.closest(".sr-only")).toBeNull();
    const expectedWorkerOf = tr("sessions.workerOf", { lead: "Plan the release" });
    expect(expectedWorkerOf).not.toContain("api");
    expect(expectedWorkerOf).not.toContain("{{");
    expect(mark).toHaveAttribute("title", expectedWorkerOf);
    expect(visualIndicator(view.container).querySelector("[data-unread]")).not.toBeNull();
    expect(visualIndicator(view.container).querySelector("[data-orchestration]")).toBeNull();

    view.rerender(<Row session={lead} sessions={[lead, worker]} />);
    const leadMark = view.container.querySelector<HTMLElement>('[data-orchestration="lead"]')!;
    expect(leadMark.closest(".sr-only")).toBeNull();
    expect(leadMark).toHaveAttribute("title", tr("sessions.projectAgent"));
  });

  it("keeps the workspace entry's default indicators unchanged", () => {
    const session = summary({ readState: unread, worktree });
    const view = render(
      <button type="button">
        <SessionDirectoryEntry session={session} sessions={[session]} />
      </button>,
    );
    expect(view.container.querySelector("[data-unread]")).not.toBeNull();
    expect(screen.getByRole("img", { name: worktreeLabel(worktree, tr) })).toBeVisible();
  });

  it("shows Copy resume command on right click for a local Devin row and hides it when not local", async () => {
    const writeText = vi.fn(async () => {});
    const clipboardBefore = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      const command =
        "cd -- '/fixture/project' && DEVIN_SESSIONS_DIR='/fixture/sessions' '/fixture/bin/devin' --resume 'brisk-otter'";
      client.managedResumeCommand.mockResolvedValueOnce({
        available: true,
        command,
        shell: "posix",
        runOn: "host",
      });
      const devin = summary({ agent: "devin" });
      render(<Row session={devin} local />);
      const entry = screen.getByRole("button", { name: /^Synthetic session/ });
      expect(fireEvent.contextMenu(entry, { clientX: 91, clientY: 57 })).toBe(false);
      const copyItem = await screen.findByRole("menuitem", { name: "Copy resume command" });
      await waitFor(() => expect(copyItem).not.toHaveAttribute("aria-busy"));
      fireEvent.click(copyItem);
      await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(command));

      cleanup();
      client.managedResumeCommand.mockClear();
      render(<Row session={devin} local={false} />);
      const nonLocalEntry = screen.getByRole("button", { name: /^Synthetic session/ });
      expect(fireEvent.contextMenu(nonLocalEntry, { clientX: 91, clientY: 57 })).toBe(false);
      expect(await screen.findByRole("menu")).toBeVisible();
      expect(
        screen.queryByRole("menuitem", { name: "Copy resume command" }),
      ).not.toBeInTheDocument();
      expect(client.managedResumeCommand).not.toHaveBeenCalled();
    } finally {
      if (clipboardBefore) Object.defineProperty(navigator, "clipboard", clipboardBefore);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("keeps the lead Network icon strictly neutral gray even when delegation is paused and applies 6-tier priority to the single trailing slot", () => {
    const leadPaused = summary({
      id: "lead-1",
      title: "Release lead",
      orchestration: { role: "lead", workers: 2, paused: true },
      continuation: { status: "running", executionLocation: "agentkib" },
      readState: unread,
    });
    const view = render(<Row session={leadPaused} />);
    const networkMark = view.container.querySelector<HTMLElement>('[data-orchestration="lead"]')!;
    expect(networkMark).not.toBeNull();
    expect(networkMark.className).toContain("text-muted-foreground");
    expect(networkMark.className).not.toMatch(/amber/);
    // Tier 1: paused lead outranks running & unread -> single amber dot, zero spinners.
    const tier1 = visualIndicator(view.container);
    expect(tier1.querySelector('[data-status-tone="waiting"]')).not.toBeNull();
    expect(tier1.querySelector(".animate-spin")).toBeNull();

    // Tier 2: error/offline outranks running, unread & terminal -> red dot.
    view.rerender(
      <Row
        session={summary({
          id: "lead-err",
          orchestration: { role: "lead", workers: 1, paused: false },
          continuation: { status: "failed", executionLocation: "agentkib" },
          readState: unread,
        })}
      />,
    );
    expect(
      visualIndicator(view.container).querySelector('[data-status-tone="error"]'),
    ).not.toBeNull();

    // Tier 2: offline remote session -> red dot.
    view.rerender(
      <Row
        session={summary({
          id: "remote-off",
          remote: {
            host_id: "h1",
            host_name: "Peer",
            original_id: "orig",
            online: false,
            last_synced_at: "",
          },
          readState: unread,
        })}
      />,
    );
    expect(
      visualIndicator(view.container).querySelector('[data-status-tone="error"]'),
    ).not.toBeNull();

    // Tier 3: running outranks unread -> single spinner.
    view.rerender(
      <Row
        session={summary({
          id: "lead-run",
          orchestration: { role: "lead", workers: 2, paused: false },
          continuation: { status: "running", executionLocation: "agentkib" },
          readState: unread,
        })}
      />,
    );
    expect(visualIndicator(view.container).querySelectorAll(".animate-spin")).toHaveLength(1);

    // Tier 5: terminal attached -> 8px hollow emerald ring.
    view.rerender(
      <Row
        session={summary({
          id: "lead-term",
          agent: "claude-code",
          orchestration: { role: "lead", workers: 1, paused: false },
          continuation: { status: "idle", executionLocation: "terminal" },
        })}
      />,
    );
    expect(visualIndicator(view.container).querySelector('[data-terminal="true"]')).not.toBeNull();

    // Tier 6: all idle -> completely blank.
    view.rerender(
      <Row
        session={summary({
          id: "lead-idle",
          orchestration: { role: "lead", workers: 2, paused: false },
          continuation: { status: "idle", executionLocation: "agentkib" },
        })}
      />,
    );
    expect(view.container.querySelector(".session-directory-trailing")).not.toHaveAttribute(
      "data-has-indicator",
    );
  });
});
