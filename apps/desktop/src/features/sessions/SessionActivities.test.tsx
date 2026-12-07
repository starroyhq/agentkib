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
}: Partial<Omit<React.ComponentProps<typeof SessionActivityButton>, "capabilities" | "Button">> & {
  client?: WebClient;
  files?: boolean;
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
      <SessionActivitySidebar session={session} open={false} />
      <div aria-label="Transcript" tabIndex={0}>
        <button type="button">Outside</button>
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

  it("closes on Esc or an outside click and stays open through scrolling and live updates", async () => {
    const user = userEvent.setup();
    const { rerender } = render(activities({ live: { sessionId: parentId, activities: [task] } }));
    const button = screen.getByRole("button", { name: label });
    await user.click(button);
    fireEvent.scroll(screen.getByLabelText("Transcript"));
    expect(screen.getByRole("dialog", { name: label })).toBeInTheDocument();
    rerender(activities({ live: { sessionId: parentId, activities: [task, child] } }));
    expect(screen.getByText(child.title)).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(button).toHaveAttribute("aria-expanded", "false");
    await waitFor(() => expect(button).toHaveFocus());
    await user.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    await user.click(screen.getByRole("button", { name: "Outside" }));
    expect(button).toHaveAttribute("aria-expanded", "false");
    await waitFor(() => expect(button).toHaveFocus());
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

  it("persists both open and closed states across session switches and remounts", () => {
    const live = { sessionId: parentId, activities: [child] };
    const first = render(activities({ live }));
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(localStorage.getItem(panelOpenKey)).toBe("true");
    first.rerender(activities({ sessionId: "another-parent" }));
    expect(screen.queryByRole("button", { name: label })).toBeNull();
    expect(screen.queryByText(child.title)).not.toBeInTheDocument();
    first.unmount();

    const second = render(activities({ live }));
    expect(screen.getByRole("dialog", { name: label })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog", { name: label }), { key: "Escape" });
    expect(localStorage.getItem(panelOpenKey)).toBe("false");
    second.rerender(activities({ sessionId: "another-parent" }));
    expect(screen.queryByRole("button", { name: label })).toBeNull();
    second.unmount();

    render(activities({ live }));
    expect(screen.queryByRole("dialog", { name: label })).not.toBeInTheDocument();
  });

  it("moves focus into the panel and back to the trigger when opened and closed by keyboard", async () => {
    const user = userEvent.setup();
    render(activities({ live: { sessionId: parentId, activities: [child] } }));
    const button = screen.getByRole("button", { name: label });
    button.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("dialog", { name: label })).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(button).toHaveFocus());
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: label })).not.toBeInTheDocument(),
    );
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
