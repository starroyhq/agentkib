// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import activitySamples from "../../../../../packages/runtime-protocol/test/fixtures/session-activities.json";
import {
  SessionActivitiesProvider,
  SessionActivityButton,
  SessionActivitySidebar,
} from "@agentkib/session-ui";
import { render } from "./conversation/desktop-reader-test-utils";
import {
  type ArtifactEntry,
  type SessionActivity,
  type SessionActivityCapabilities,
  WebClient,
} from "@agentkib/web-client";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button } from "@agentkib/ui/button";
import { deferred } from "@/test/deferred";

const parentId = "parent";
const childId = "a".repeat(64);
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
  files = false,
  filesOpen = false,
  modal = false,
}: Partial<Omit<React.ComponentProps<typeof SessionActivityButton>, "capabilities" | "Button">> & {
  client?: WebClient;
  files?: boolean;
  filesOpen?: boolean;
  modal?: boolean;
  capabilities?: SessionActivityCapabilities | null;
} = {}) {
  const source = { sessionId, locale, capabilities: declared ?? undefined, live };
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
    access: {
      status: "approved" as const,
      protocolVersion: 2,
      bootId: "boot",
      csrfToken: "fixture",
      experimentalEnabled: true,
      device: { id: "owner", name: "Desktop", send: true, approve: true, files },
    },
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
    <SessionActivitiesProvider session={session}>
      <SessionActivityButton {...source} Button={Button} onStop={onStop} />
      <SessionActivitySidebar session={session} open={filesOpen} />
      <div aria-label="Transcript" tabIndex={0}>
        <textarea aria-label="Composer" />
      </div>
    </SessionActivitiesProvider>
  );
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
  vi.unstubAllGlobals();
});

describe("session activities", () => {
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
