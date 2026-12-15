// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import activitySamples from "../../../../../packages/runtime-protocol/test/fixtures/session-activities.json";
import {
  ArtifactWorkspace,
  SessionActivitiesProvider,
  SessionActivityButton,
  SessionActivitySidebar,
} from "@agentkib/session-ui";
import { render } from "./conversation/desktop-reader-test-utils";
import {
  type ArtifactEntry,
  type Live,
  type SessionActivity,
  type SessionActivityCapabilities,
  WebClient,
} from "@agentkib/web-client";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button } from "@agentkib/ui/button";
import { deferred } from "@/test/deferred";
import { ShortcutHelpDialog } from "@/features/app/ShortcutHelpDialog";

const parentId = "parent";
const childId = "a".repeat(64);
const dockPreference = "agentkib.session-activity-dock.preferred";
const panelOpenKey = "agentkib.session-activities.open";
const label = "Session activities";
const defaultClient = new WebClient();
const capabilities: SessionActivityCapabilities = {
  kinds: ["background-task", "subagent", "terminal"],
  canOpenSubagentHistory: true,
  canStopIndividually: false,
};
const task: SessionActivity = {
  id: "task",
  kind: "background-task",
  title: "Generate index",
  status: "completed",
  startedAt: "2026-11-20T01:00:00Z",
  endedAt: "2026-11-20T01:00:42Z",
};
const child: SessionActivity = {
  id: "activity",
  kind: "subagent",
  childId,
  title: "Check references",
  status: "running",
};

function activities({
  sessionId = parentId,
  locale = "en-US",
  capabilities: declared = capabilities,
  live,
  client = defaultClient,
  onStop,
  approved = true,
  files = false,
  filesOpen = false,
  modal = false,
}: Partial<Pick<React.ComponentProps<typeof SessionActivityButton>, "sessionId" | "locale">> & {
  live?: Pick<Live, "sessionId" | "activities" | "subagents">;
  onStop?: (activityId: string) => void;
  client?: WebClient;
  approved?: boolean;
  files?: boolean;
  filesOpen?: boolean;
  modal?: boolean;
  capabilities?: SessionActivityCapabilities | null;
} = {}) {
  const session = {
    client,
    locale,
    live: live && {
      ...live,
      revision: 1,
      status: "idle" as const,
      sendEnabled: true,
      approvals: [],
    },
    online: true,
    modal,
    selected: sessionId,
    access: approved
      ? {
          status: "approved" as const,
          protocolVersion: 2,
          bootId: "boot",
          csrfToken: "fixture",
          experimentalEnabled: true,
          device: { id: "owner", name: "Desktop", send: true, approve: true, files },
        }
      : null,
    current: {
      id: sessionId,
      agent: "claude-code",
      workspace_id: "workspace",
      availability: "readable",
      sidechain: false,
      archived: false,
    } as const,
  };
  return (
    <SessionActivitiesProvider session={session} capabilities={declared} onStop={onStop}>
      <SessionActivityButton sessionId={sessionId} locale={locale} Button={Button} />
      <ArtifactWorkspace browser={<SessionActivitySidebar session={session} open={filesOpen} />}>
        <div aria-label="Transcript" tabIndex={0}>
          <textarea aria-label="Composer" />
        </div>
      </ArtifactWorkspace>
    </SessionActivitiesProvider>
  );
}

function measureConversation() {
  type Notify = (
    entries: Pick<ResizeObserverEntry, "target" | "contentRect" | "borderBoxSize">[],
  ) => void;
  const observers = new Set<Notify>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly notify: Notify) {}
      observe(element: Element) {
        if (element.id === "conversation") observers.add(this.notify);
      }
      unobserve() {}
      disconnect() {
        observers.delete(this.notify);
      }
    },
  );
  return (width: number) => {
    const target = document.getElementById("conversation")!;
    Object.defineProperty(target, "clientWidth", { configurable: true, value: width });
    act(() => {
      for (const notify of [...observers])
        notify([
          {
            target,
            contentRect: new DOMRect(0, 0, width, 700),
            borderBoxSize: [{ inlineSize: width, blockSize: 700 }],
          },
        ]);
    });
    return target;
  };
}

function childPage(content: string, sessionId = parentId) {
  return Response.json({
    version: 1,
    sessionId,
    subagentId: childId,
    epoch: "fixture-epoch",
    events: [
      { id: "event", kind: "agent-message", content, attachment_count: 0, truncated: false },
    ],
    next_cursor: null,
    warnings: [],
  });
}

afterEach(() => {
  cleanup();
  localStorage.removeItem(panelOpenKey);
  localStorage.removeItem(dockPreference);
  vi.unstubAllGlobals();
});

describe("session activities", () => {
  it("docks by default at 840px, stays through 816px, and never opens a float on shrink", async () => {
    const resize = measureConversation();
    const user = userEvent.setup();
    render(activities({ live: { sessionId: parentId, activities: [child] } }));
    const composer = screen.getByRole("textbox", { name: "Composer" });
    const toggle = screen.getByRole("button", { name: label });
    await user.click(composer);
    const conversation = resize(839);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    resize(840);
    const dock = screen.getByRole("complementary", { name: label });
    expect(conversation).toContainElement(dock);
    expect(toggle).toHaveAttribute("aria-controls", dock.id);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(composer).toHaveFocus();
    resize(816);
    await user.click(composer);
    await user.keyboard("{Escape}abc");
    expect(dock).toBeVisible();
    resize(815);
    expect(dock).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: label })).toBeNull();
    resize(839);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    resize(840);
    expect(screen.getByRole("complementary", { name: label })).toBeVisible();
    expect(composer).toHaveFocus();
    expect(composer).toHaveValue("abc");
    expect(localStorage.getItem(dockPreference)).toBeNull();
  });

  it("promotes an open float inside the conversation without remounting its focused row", async () => {
    const resize = measureConversation();
    const user = userEvent.setup();
    localStorage.setItem(dockPreference, "false");
    render(activities({ live: { sessionId: parentId, activities: [child] } }));
    const conversation = resize(760);
    await user.click(screen.getByRole("button", { name: label }));
    const popup = screen.getByRole("dialog", { name: label });
    expect(conversation).toContainElement(popup);
    expect(popup).toHaveAttribute("aria-modal", "false");
    const row = within(popup).getByRole("button", { name: "View history · Check references" });
    const list = popup.querySelector("section")!.parentElement!;
    list.scrollTop = 72;
    act(() => row.focus());
    resize(840);
    const dock = screen.getByRole("complementary", { name: label });
    expect(dock).toContainElement(row);
    expect(dock).toContainElement(list);
    expect(list.scrollTop).toBe(72);
    expect(row).toHaveFocus();
    expect(localStorage.getItem(dockPreference)).toBe("true");
  });

  it("shares explicit wide toggles across sessions and remounts but ignores temporary floating opens", async () => {
    const resize = measureConversation();
    const user = userEvent.setup();
    const first = activities({ live: { sessionId: parentId, activities: [child] } });
    const second = activities({
      sessionId: "second",
      live: { sessionId: "second", activities: [task] },
    });
    const view = render(first);
    resize(900);
    const toggle = () => screen.getByRole("button", { name: label });
    toggle().focus();
    await user.keyboard("{Enter}");
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(localStorage.getItem(dockPreference)).toBe("false");
    view.rerender(second);
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    view.unmount();
    render(first);
    resize(900);
    expect(screen.queryByRole("complementary", { name: label })).toBeNull();
    resize(700);
    await user.click(toggle());
    expect(screen.getByRole("dialog", { name: label })).toBeVisible();
    await user.keyboard("{Escape}");
    resize(900);
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(localStorage.getItem(dockPreference)).toBe("false");
    await user.keyboard(" ");
    expect(screen.getByRole("complementary", { name: label })).toBeVisible();
    expect(localStorage.getItem(dockPreference)).toBe("true");
  });

  it("applies layout changes from another window without moving focus or reviving an empty dock", () => {
    const resize = measureConversation();
    const live = { sessionId: parentId, activities: [child] };
    const { rerender } = render(activities({ live }));
    resize(940);
    const composer = screen.getByRole("textbox", { name: "Composer" });
    act(() => composer.focus());
    const change = (value: string) => {
      localStorage.setItem(dockPreference, value);
      fireEvent(window, new StorageEvent("storage", { key: dockPreference, newValue: value }));
    };
    change("false");
    expect(screen.queryByRole("complementary", { name: label })).toBeNull();
    rerender(activities());
    change("true");
    expect(screen.queryByRole("complementary", { name: label })).toBeNull();
    rerender(activities({ live }));
    expect(screen.getByRole("complementary", { name: label })).toBeVisible();
    expect(composer).toHaveFocus();
  });

  it("drops the entire dock on a stale live snapshot, empty content, or lost access", () => {
    const resize = measureConversation();
    const live = { sessionId: parentId, activities: [child] };
    const { rerender } = render(activities());
    resize(900);
    const composer = screen.getByRole("textbox", { name: "Composer" });
    act(() => composer.focus());
    for (const inactive of [
      activities({ sessionId: "second", live }),
      activities({ live: { ...live, activities: [] } }),
      activities({ approved: false, live }),
    ]) {
      rerender(activities({ live }));
      const dock = screen.getByRole("complementary", { name: label });
      expect(composer).toHaveFocus();
      rerender(inactive);
      expect(dock).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: label })).toBeNull();
      expect(screen.queryByText(child.title)).toBeNull();
    }
    expect(localStorage.getItem(dockPreference)).toBeNull();
  });

  it("discards the floating view when a modal opens without changing the wide preference", () => {
    const resize = measureConversation();
    const live = { sessionId: parentId, activities: [child] };
    const { rerender } = render(activities({ live }));
    resize(680);
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(screen.getByRole("dialog", { name: label })).toBeInTheDocument();
    rerender(activities({ live, modal: true }));
    expect(screen.queryByRole("dialog", { name: label })).toBeNull();
    rerender(activities({ live }));
    expect(screen.queryByRole("dialog", { name: label })).toBeNull();
    resize(900);
    expect(screen.getByRole("complementary", { name: label })).toBeVisible();
    expect(localStorage.getItem(dockPreference)).toBeNull();
  });

  it("lets the global shortcut dialog handle its first Escape without refocusing the activity button", async () => {
    const resize = measureConversation();
    const onOpenChange = vi.fn();
    const view = (help: boolean) => (
      <>
        {activities({ live: { sessionId: parentId, activities: [child] } })}
        <ShortcutHelpDialog open={help} onOpenChange={onOpenChange} />
      </>
    );
    localStorage.setItem(dockPreference, "false");
    const { rerender } = render(view(false));
    resize(760);
    const toggle = screen.getByRole("button", { name: label });
    fireEvent.click(toggle);
    expect(screen.getByRole("dialog", { name: label })).toBeVisible();

    await act(async () => {
      rerender(view(true));
    });
    const dialog = document.querySelector<HTMLElement>('[data-slot="dialog-content"][data-open]')!;
    const close = dialog.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]')!;
    act(() => close.focus());
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(
      false,
      expect.objectContaining({ reason: "escape-key" }),
    );
    expect(toggle).not.toHaveFocus();
    rerender(view(false));
    expect(screen.queryByRole("dialog", { name: label })).toBeNull();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(localStorage.getItem(dockPreference)).toBe("false");
  });

  it("marks the selected row while detail fits, then restores the dock after a narrow detail closes", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(min-width: 1280px)",
      addEventListener() {},
      removeEventListener() {},
    }));
    const resize = measureConversation();
    const client = new WebClient(
      vi.fn<typeof fetch>().mockResolvedValue(childPage("References checked")),
    );
    render(activities({ client, live: { sessionId: parentId, activities: [child] } }));
    resize(1300);
    const row = () => screen.getByRole("button", { name: "View history · Check references" });
    fireEvent.click(row());
    const detail = await screen.findByText("References checked");
    resize(940);
    expect(screen.getByRole("complementary", { name: label })).toContainElement(row());
    expect(row()).toHaveAttribute("aria-current", "true");
    resize(815);
    expect(screen.queryByRole("complementary", { name: label })).toBeNull();
    expect(screen.queryByRole("dialog", { name: label })).toBeNull();
    expect(detail).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    resize(1300);
    expect(row()).not.toHaveAttribute("aria-current", "true");
    expect(localStorage.getItem(dockPreference)).toBeNull();
  });

  it("toggles the list with titles, statuses and observed durations", async () => {
    const entry = { ...task, actions: { stop: { available: true } } };
    render(activities({ live: { sessionId: parentId, activities: [entry, child] } }));

    const button = screen.getByRole("button", { name: label });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog", { name: label })).not.toBeInTheDocument();
    fireEvent.click(button, { detail: 1 });
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(button).toHaveAttribute("aria-controls", screen.getByRole("dialog", { name: label }).id);
    expect(screen.getByText("Generate index")).toBeInTheDocument();
    expect(screen.getByText("Completed")).toBeInTheDocument();
    expect(screen.getByText("42 sec")).toBeInTheDocument();
    expect(screen.getByText("Check references")).toBeInTheDocument();
    // A running row turns a spinner instead of a word; no close button and no "View history" text.
    expect(screen.getByLabelText("Running")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close session activities" })).toBeNull();
    expect(screen.queryByText("View history")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull();
    fireEvent.click(button, { detail: 1 });
    expect(button).toHaveAttribute("aria-expanded", "false");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: label })).not.toBeInTheDocument(),
    );
  });

  it("follows the shared panel order for an interleaved host snapshot", () => {
    const { live, panelOrder } = activitySamples["claude-code"];
    const activitiesLive = { ...live, activities: live.activities as SessionActivity[] };
    render(activities({ sessionId: live.sessionId, live: activitiesLive }));
    fireEvent.click(screen.getByRole("button", { name: label }));
    const panel = within(screen.getByRole("dialog", { name: label }));
    const list = within(panel.getByRole("list"));
    const titlesById = new Map(live.activities.map(({ id, title }) => [id, title || "Subagent"]));
    expect(list.getAllByRole("listitem")).toEqual(
      panelOrder.map((id) => list.getByText(titlesById.get(id)!, { exact: true }).closest("li")),
    );
  });

  it("keeps the host order within each group and de-duplicates each activity", () => {
    const older = { ...task, id: "older", title: "Older", endedAt: "2026-11-20T00:00:00Z" };
    const unknown: SessionActivity = {
      id: "u",
      kind: "subagent",
      title: "Explore",
      status: "unknown",
    };
    render(
      activities({
        live: { sessionId: parentId, activities: [older, task, child, task, unknown] },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: label }));
    const rows = within(screen.getByRole("dialog", { name: label }))
      .getAllByRole("listitem")
      .map((row) => row.textContent ?? "");
    expect(rows[0]).toContain("Check references");
    expect(rows.filter((row) => row.includes("Generate index"))).toHaveLength(1);
    expect(rows.indexOf(rows.find((row) => row.includes("Generate index"))!)).toBeGreaterThan(
      rows.indexOf(rows.find((row) => row.includes("Older"))!),
    );
    expect(screen.queryByText("Unknown")).toBeNull();
  });

  it("keeps the panel through scrolling and live updates, then preserves typing on outside close", async () => {
    const user = userEvent.setup();
    const { rerender } = render(activities({ live: { sessionId: parentId, activities: [task] } }));
    const button = screen.getByRole("button", { name: label });
    await user.click(button);
    fireEvent.scroll(screen.getByLabelText("Transcript"));
    expect(screen.getByRole("dialog", { name: label })).toBeInTheDocument();
    rerender(activities({ live: { sessionId: parentId, activities: [task, child] } }));
    expect(screen.getByText(child.title)).toBeInTheDocument();

    const composer = screen.getByRole("textbox", { name: "Composer" });
    await user.click(composer);
    expect(button).toHaveAttribute("aria-expanded", "false");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: label })).not.toBeInTheDocument(),
    );
    await user.keyboard("abc");
    expect(composer).toHaveFocus();
    expect(composer).toHaveValue("abc");
  });

  it("keeps the trigger hidden for empty or unrelated activities and only opens on request", () => {
    const { rerender } = render(activities());
    expect(screen.queryByRole("button", { name: label })).toBeNull();

    rerender(activities({ live: { sessionId: "another-parent", activities: [child] } }));
    expect(screen.queryByRole("button", { name: label })).toBeNull();
    rerender(activities({ live: { sessionId: parentId, activities: [] } }));
    expect(screen.queryByRole("button", { name: label })).toBeNull();
    rerender(activities({ live: { sessionId: parentId, activities: [child] } }));
    const button = screen.getByRole("button", { name: label });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog", { name: label })).toBeNull();
    fireEvent.click(button);
    expect(screen.getByText(child.title)).toBeInTheDocument();
  });

  it("uses the old child listing only when activities are omitted", () => {
    const live = {
      sessionId: parentId,
      subagents: {
        version: 1 as const,
        sessionId: parentId,
        truncated: false,
        agents: [
          {
            id: childId,
            name: child.title,
            status: "running" as const,
            agent: "claude-code" as const,
            readable: true,
          },
        ],
      },
    };
    const { rerender } = render(activities({ live }));
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(screen.getByText(child.title)).toBeInTheDocument();
    rerender(activities({ live: { ...live, activities: [] } }));
    expect(screen.queryByRole("button", { name: label })).toBeNull();
    expect(screen.queryByRole("dialog", { name: label })).toBeNull();
  });

  it("shows status for only in-progress activities of supported kinds", () => {
    const terminal: SessionActivity = {
      id: "terminal",
      kind: "terminal",
      title: "Run checks",
      status: "waiting-approval",
    };
    const live = { sessionId: parentId, activities: [task, child, terminal] };
    const { rerender } = render(activities({ live }));
    const button = screen.getByRole("button", { name: label });
    expect(button).toHaveAttribute("aria-description", "In progress · 2 activities");
    rerender(activities({ live, capabilities: { ...capabilities, kinds: ["background-task"] } }));
    expect(button).not.toHaveAttribute("aria-description");
    rerender(activities({ live, capabilities: { ...capabilities, kinds: ["subagent"] } }));
    expect(button).toHaveAttribute("aria-description", "In progress · 1 subagent");
    rerender(activities({ live: { ...live, sessionId: "another-parent" } }));
    expect(screen.queryByRole("button", { name: label })).toBeNull();
  });

  it("shows the terminal handover in the activity list without an active badge", () => {
    const handover: SessionActivity = {
      id: "handover",
      kind: "terminal",
      event: "terminal-auto-adopted",
      title: "",
      status: "completed",
    };
    render(
      activities({
        capabilities: { ...capabilities, kinds: ["terminal"] },
        live: { sessionId: parentId, activities: [handover] },
      }),
    );
    const button = screen.getByRole("button", { name: label });
    expect(button).not.toHaveAttribute("aria-description");
    expect(screen.queryByText("AgentKib took over after the terminal exited")).toBeNull();
    fireEvent.click(button);
    expect(screen.getByText("AgentKib took over after the terminal exited")).toBeInTheDocument();
  });

  it("starts closed when switching between sessions with activities or remounting", () => {
    const live = { sessionId: parentId, activities: [child] };
    const another = { sessionId: "another-parent", activities: [task] };
    const first = render(activities({ live }));
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(screen.getByRole("button", { name: label })).toHaveAttribute("aria-expanded", "true");
    first.rerender(activities({ sessionId: another.sessionId, live: another }));
    expect(screen.getByRole("button", { name: label })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog", { name: label })).not.toBeInTheDocument();
    first.rerender(activities({ live }));
    expect(screen.getByRole("button", { name: label })).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByRole("button", { name: label }));
    first.unmount();
    render(activities({ live }));
    expect(screen.queryByRole("dialog", { name: label })).not.toBeInTheDocument();
  });

  it.each(["cleared activities", "old saved state"] as const)(
    "keeps the composer focused when activities arrive after %s",
    (initial) => {
      if (initial === "old saved state") localStorage.setItem(panelOpenKey, "true");
      const live = { sessionId: parentId, activities: [child] };
      const empty = { sessionId: parentId, activities: [] };
      const { rerender } = render(
        activities({ live: initial === "old saved state" ? empty : live }),
      );
      if (initial === "cleared activities") {
        fireEvent.click(screen.getByRole("button", { name: label }));
        rerender(activities({ live: empty }));
      }
      expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
      const composer = screen.getByRole("textbox", { name: "Composer" });
      act(() => composer.focus());
      rerender(activities({ live }));
      expect(screen.getByRole("button", { name: label })).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("dialog", { name: label })).not.toBeInTheDocument();
      expect(composer).toHaveFocus();
    },
  );

  it.each(["Escape", "trigger"] as const)(
    "restores trigger focus after closing with %s",
    async (close) => {
      const user = userEvent.setup();
      render(activities({ live: { sessionId: parentId, activities: [child] } }));
      const button = screen.getByRole("button", { name: label });
      button.focus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.getByRole("dialog", { name: label })).toHaveFocus());
      if (close === "Escape") await user.keyboard("{Escape}");
      else await user.click(button);
      await waitFor(() => expect(button).toHaveFocus());
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: label })).not.toBeInTheDocument(),
      );
    },
  );

  it("keeps the closing panel inert until its exit animation completes", async () => {
    const user = userEvent.setup();
    render(activities({ live: { sessionId: parentId, activities: [child] } }));
    const button = screen.getByRole("button", { name: label });
    await user.click(button);
    const popup = screen.getByRole("dialog", { name: label });
    const animation = deferred<void>();
    const started = deferred<void>();
    Object.defineProperty(popup, "getAnimations", {
      value: () => {
        started.resolve();
        return [{ finished: animation.promise }];
      },
    });
    await user.keyboard("{Escape}");
    await started.promise;
    expect(popup).toBeInTheDocument();
    expect(popup).toHaveAttribute("inert");
    await act(async () => animation.resolve());
    expect(popup).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });

  it("uses the activity kind when the title is blank", () => {
    render(activities({ live: { sessionId: parentId, activities: [{ ...task, title: "  " }] } }));
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(screen.getByText("Background task", { exact: true })).toBeInTheDocument();
  });

  it("offers stop only on a running activity that can be stopped", () => {
    const onStop = vi.fn();
    const entry = { ...task, actions: { stop: { available: false, reason: "operation_busy" } } };
    const running = { ...child, actions: { stop: { available: true } } };
    render(
      activities({
        capabilities: { ...capabilities, canStopIndividually: true },
        live: { sessionId: parentId, activities: [entry, running] },
        onStop,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(screen.queryByRole("button", { name: "Stop · Generate index" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop · Check references" }));
    expect(onStop).toHaveBeenCalledExactlyOnceWith(child.id);
  });

  it("only lists session outputs under the existing file grant", async () => {
    const entry = {
      id: "report",
      name: "report.txt",
      kind: "file",
      mime: "text/plain",
      size: 6,
      modifiedAt: "2026-12-01T00:00:00Z",
      revision: "report-1",
      previewKind: "text",
    } satisfies ArtifactEntry;
    const client = new WebClient();
    const request = vi.spyOn(client, "request").mockResolvedValue({ artifacts: [entry] });
    const view = render(activities({ client, files: true }));
    fireEvent.click(await screen.findByRole("button", { name: label }));
    expect(screen.getByText("Output")).toBeInTheDocument();
    expect(screen.getByText(entry.name)).toBeInTheDocument();
    expect(request).toHaveBeenCalledExactlyOnceWith(
      "artifacts?workspaceId=workspace&sessionId=parent",
      undefined,
      expect.any(AbortSignal),
    );
    view.rerender(activities({ client, files: false }));
    expect(screen.queryByText(entry.name)).toBeNull();
    expect(screen.queryByRole("button", { name: label })).toBeNull();
  });

  it("opens the child's read-only history within the current parent", async () => {
    const fetchHistory = vi.fn<typeof fetch>().mockResolvedValue(childPage("References checked"));
    const client = new WebClient(fetchHistory);
    render(activities({ client, live: { sessionId: parentId, activities: [child] } }));

    fireEvent.click(screen.getByRole("button", { name: label }));
    fireEvent.click(screen.getByRole("button", { name: "View history · Check references" }));
    expect(await screen.findByText("References checked")).toBeInTheDocument();
    expect(fetchHistory).toHaveBeenCalledExactlyOnceWith(
      `/api/web/v1/subagent/events?sessionId=${parentId}&subagentId=${childId}&claudeUpdates=1`,
      expect.objectContaining({ method: "GET" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.queryByText("References checked")).toBeNull();
    expect(screen.queryByRole("dialog", { name: label })).toBeNull();
  });

  it.each([0, 240, 600])(
    "keeps the current child record in view after a delayed prepend at scrollTop %s",
    async (position) => {
      const started = deferred<void>();
      const older = deferred<Response>();
      const response = (first: number, count: number, cursor: string | null) =>
        Response.json({
          version: 1,
          sessionId: parentId,
          subagentId: childId,
          epoch: "fixture-epoch",
          events: Array.from({ length: count }, (_, index) => ({
            id: `row-${first + index}`,
            kind: "agent-message",
            content: `History row ${first + index}`,
            attachment_count: 0,
            truncated: false,
          })),
          next_cursor: cursor,
          warnings: [],
        });
      const fetchHistory = vi.fn<typeof fetch>().mockImplementation(async (url) => {
        if (String(url).includes("cursor=c1")) {
          started.resolve();
          return older.promise;
        }
        return response(100, 20, "c1");
      });
      const client = new WebClient(fetchHistory);
      render(activities({ client, live: { sessionId: parentId, activities: [child] } }));
      fireEvent.click(screen.getByRole("button", { name: label }));
      fireEvent.click(screen.getByRole("button", { name: "View history · Check references" }));
      const oldest = await screen.findByText("History row 100");
      const viewport = oldest.closest<HTMLElement>("section[aria-label]")!;
      const row = screen
        .getByText(`History row ${100 + Math.floor(position / 80)}`)
        .closest<HTMLElement>("[data-event-id]")!;
      const originalRect = HTMLElement.prototype.getBoundingClientRect;
      const measure = vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          if (this === viewport) return new DOMRect(0, 0, 760, 460);
          const rows = [...viewport.querySelectorAll("[data-event-id]")];
          const index = rows.indexOf(this);
          if (index >= 0) return new DOMRect(0, 12 + index * 80 - viewport.scrollTop, 760, 80);
          return originalRect.call(this);
        });
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      try {
        fireEvent.wheel(viewport, { deltaY: -50 });
        await act(async () => vi.advanceTimersByTimeAsync(180));
        await started.promise;
        await act(async () => vi.advanceTimersByTimeAsync(710));
        if (position > 0) {
          fireEvent.wheel(viewport, { deltaY: position });
          viewport.scrollTop = position;
          fireEvent.scroll(viewport);
        }
        const before = row.getBoundingClientRect().top;
        await act(async () => older.resolve(response(96, 4, "c2")));

        expect(screen.getByText("History row 96")).toBeVisible();
        expect(row.getBoundingClientRect().top).toBe(before);
        expect(viewport.scrollTop).toBe(position + 320);
        await act(async () => vi.advanceTimersByTimeAsync(500));
        expect(fetchHistory).toHaveBeenCalledTimes(2);
      } finally {
        measure.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("restores the same child history after a session modal closes", async () => {
    const client = new WebClient(
      vi.fn<typeof fetch>().mockImplementation(async () => childPage("References checked")),
    );
    const props = { client, live: { sessionId: parentId, activities: [child] } };
    const { rerender } = render(activities(props));

    fireEvent.click(screen.getByRole("button", { name: label }));
    fireEvent.click(screen.getByRole("button", { name: "View history · Check references" }));
    expect(await screen.findByText("References checked")).toBeVisible();

    rerender(activities({ ...props, modal: true }));
    expect(screen.queryByText("References checked")).not.toBeInTheDocument();

    rerender(activities(props));
    expect(await screen.findByText("References checked")).toBeVisible();
  });

  it("restores the same file browser and selected tab when returning from a child record", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(min-width: 1280px)",
      addEventListener() {},
      removeEventListener() {},
    }));
    const client = new WebClient(
      vi.fn<typeof fetch>().mockResolvedValue(childPage("References checked")),
    );
    const request = client.request.bind(client);
    vi.spyOn(client, "request").mockImplementation(async (path, body, signal) => {
      if (path === "files/workspaces")
        return { workspaces: [{ id: "workspace", name: "Project" }] };
      if (path.startsWith("files/list?")) return { directoryId: "root", entries: [] };
      if (path.startsWith("artifacts?")) return { artifacts: [] };
      return request(path, body, signal);
    });
    render(
      activities({
        client,
        files: true,
        filesOpen: true,
        live: { sessionId: parentId, activities: [child] },
      }),
    );
    const files = await screen.findByRole("tab", { name: "Project files" });
    fireEvent.click(files);
    expect(files).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("button", { name: label }));
    fireEvent.click(screen.getByRole("button", { name: "View history · Check references" }));
    expect(await screen.findByText("References checked")).toBeInTheDocument();
    expect(files).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.queryByText("References checked")).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Project files", selected: true })).toBe(files);
  });

  it("discards late child history when the parent changes", async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const fetchHistory = vi.fn<typeof fetch>().mockReturnValue(pending);
    const client = new WebClient(fetchHistory);
    const { rerender } = render(
      activities({ client, live: { sessionId: parentId, activities: [child] } }),
    );

    fireEvent.click(screen.getByRole("button", { name: label }));
    fireEvent.click(screen.getByRole("button", { name: "View history · Check references" }));
    await waitFor(() => expect(fetchHistory).toHaveBeenCalled());
    const signal = fetchHistory.mock.calls[0]?.[1]?.signal;
    rerender(activities({ client, sessionId: "another-parent" }));
    expect(signal?.aborted).toBe(true);
    await act(async () => finish(childPage("Previous child's output")));
    expect(screen.queryByText("Previous child's output")).toBeNull();
  });
});
