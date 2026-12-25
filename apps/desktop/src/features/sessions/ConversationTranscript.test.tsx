// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeI18n, tr } from "@/core/i18n";
import type { ConversationEvent, ConversationSessionSummary } from "@/core/types";
import { remoteRecordId } from "@/features/remote/remote-catalog-store";
import { ConversationTranscript } from "./ConversationTranscript";

function event(
  id: string,
  kind: ConversationEvent["kind"],
  metadata: Partial<{ turn_id: string | null; message_phase: "commentary" | "final_answer" }> = {},
  extra: Partial<ConversationEvent> = {},
): ConversationEvent {
  return {
    id,
    kind,
    content: id,
    attachment_count: 0,
    truncated: false,
    ...metadata,
    ...extra,
  } as ConversationEvent;
}

describe("ConversationTranscript", () => {
  beforeAll(() => initializeI18n("en-US"));
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders a Claude visible update as an ordinary reply between its tools and before the final answer", () => {
    const turn = { turn_id: "claude-turn" };
    const rows = [
      event("prompt", "user-message", turn),
      event("first-tool", "tool-summary", turn, { tool_name: "Read" }),
      event(
        "visible update",
        "agent-message",
        { ...turn, message_phase: "commentary" },
        {
          claude_update_summary: true,
        },
      ),
      event("second-tool", "tool-summary", turn, { tool_name: "Write" }),
      event(
        "answer",
        "agent-message",
        { ...turn, message_phase: "final_answer" },
        {
          turn_meta: { outcome: "completed" },
        },
      ),
    ];
    const { container, rerender } = render(
      <ConversationTranscript events={rows} sessionKey="claude-summary" />,
    );
    const update = container.querySelector<HTMLElement>('[data-event-id="visible update"]')!;
    const answer = container.querySelector<HTMLElement>('[data-event-id="answer"]')!;
    expect(update).toHaveTextContent("visible update");
    expect(container.querySelector("[data-claude-update-summary]")).toBeNull();
    expect(update.className).toBe(answer.className);
    expect(update.className).not.toContain("text-muted-foreground");
    expect(screen.queryByText(/·\s*(Summary|摘要|要約)/)).not.toBeInTheDocument();
    expect(
      within(update.parentElement!).getByRole("button", { name: "Copy message" }),
    ).toBeInTheDocument();
    const order = Array.from(container.querySelectorAll("[data-process-tools], [data-event-id]"));
    expect(
      order.map(
        (node) => node.getAttribute("data-process-tools") ?? node.getAttribute("data-event-id"),
      ),
    ).toEqual(["prompt", "Read", "visible update", "Write", "answer"]);

    rerender(
      <ConversationTranscript
        events={rows.filter(({ id }) => id !== "visible update")}
        sessionKey="claude-summary"
      />,
    );
    expect(container.querySelector('[data-event-id="visible update"]')).toBeNull();
    expect(screen.getByText("answer")).toBeVisible();
  });

  it("folds complete process segments, keeps final visible, and removes hub role duplication", () => {
    const timestamp = "2026-09-07T03:04:05Z";
    const events = [
      event("user", "user-message", { turn_id: "turn-1" }, { timestamp }),
      event("commentary", "agent-message", { turn_id: "turn-1", message_phase: "commentary" }),
      event("tool", "tool-summary", { turn_id: "turn-1" }, { tool_status: "completed" }),
      event(
        "final",
        "agent-message",
        { turn_id: "turn-1", message_phase: "final_answer" },
        { turn_meta: { outcome: "completed", duration_ms: 129_000 } },
      ),
    ];

    const { container } = render(<ConversationTranscript events={events} sessionKey="session-1" />);
    const trigger = screen.getByRole("button", { name: "Worked 2m 9s" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("user")).toBeVisible();
    expect(screen.getByText("final")).toBeVisible();
    expect(screen.queryByText("commentary")).toBeNull();
    expect(screen.queryByText(tr("conversations.agent"))).toBeNull();
    expect(screen.queryByText(tr("conversations.you"))).toBeNull();

    const user = screen.getByText("user").closest("article")!;
    const time = user.querySelector("time")!;
    const body = user.querySelector("[data-message-body]")!;
    expect(time).toHaveAttribute("datetime", timestamp);
    expect(body.compareDocumentPosition(time) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(body).toHaveClass("select-text");

    fireEvent.click(screen.getByRole("button", { name: "Worked 2m 9s" }));
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("commentary")).toBeVisible();
    expect(screen.queryByText(tr("sessions.partialTurn"))).not.toBeInTheDocument();
    expect(container.querySelector('[data-event-id="tool"]')).toBeTruthy();
  });

  it("retains an opened process when earlier pagination extends its turn", () => {
    const initial = [
      event("commentary", "agent-message", { turn_id: "turn-page", message_phase: "commentary" }),
      event("tool", "tool-summary", { turn_id: "turn-page" }),
      event(
        "final",
        "agent-message",
        { turn_id: "turn-page", message_phase: "final_answer" },
        { turn_meta: { outcome: "completed" } },
      ),
    ];
    const { rerender } = render(
      <ConversationTranscript events={initial} sessionKey="session-page" />,
    );
    const trigger = screen.getByRole("button", { name: "Execution process" });
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    rerender(
      <ConversationTranscript
        events={[
          event("user", "user-message", { turn_id: "turn-page" }),
          event("older", "agent-message", {
            turn_id: "turn-page",
            message_phase: "commentary",
          }),
          ...initial,
        ]}
        sessionKey="session-page"
      />,
    );
    expect(screen.getByRole("button", { name: "Execution process" })).toBe(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("older")).toBeVisible();
  });

  it("keeps read-only file summaries scoped by turn as earlier history loads", () => {
    const edit = (id: string, turn_id: string, added: number) =>
      event(
        id,
        "tool-summary",
        { turn_id },
        {
          tool_status: "completed",
          tool: {
            kind: "edit",
            content: [{ type: "diff", path: "src/app.ts", change: "update", added, removed: 0 }],
          },
        },
      );
    const current = [
      edit("first-edit", "first", 2),
      event(
        "first-reply",
        "agent-message",
        { turn_id: "first", message_phase: "final_answer" },
        { turn_meta: { outcome: "completed" } },
      ),
      event("second-user", "user-message", { turn_id: "second" }),
      edit("second-edit", "second", 7),
      event(
        "codex-turn-end:second",
        "agent-message",
        { turn_id: "second" },
        { content: undefined, turn_meta: { outcome: "aborted" } },
      ),
    ];
    const view = render(<ConversationTranscript events={current} sessionKey="changes" />);
    const cards = () => view.container.querySelectorAll("[data-turn-file-changes]");
    expect(cards()).toHaveLength(2);
    const [firstCard, secondCard] = cards();
    expect(firstCard).toHaveTextContent("Partial history");
    expect(firstCard).toHaveTextContent("+2");
    expect(firstCard.nextElementSibling).toHaveAttribute("data-message-actions");
    expect(secondCard).toHaveTextContent("+7");
    expect(screen.getByRole("button", { name: "Interrupted" })).toBeVisible();

    view.rerender(
      <ConversationTranscript
        events={[
          event("first-user", "user-message", { turn_id: "first" }),
          edit("earlier-edit", "first", 3),
          ...current,
        ]}
        sessionKey="changes"
      />,
    );
    expect(cards()).toHaveLength(2);
    expect(cards()[0]).toBe(firstCard);
    expect(firstCard).not.toHaveTextContent("Partial history");
    expect(firstCard).toHaveTextContent("+5");
    expect(cards()[1]).toBe(secondCard);
    expect(secondCard).toHaveTextContent("+7");
  });

  it("resets disclosure state when the externally-owned session key changes", () => {
    const events = [
      event("user", "user-message", { turn_id: "turn-reset" }),
      event("commentary", "agent-message", { turn_id: "turn-reset", message_phase: "commentary" }),
      event(
        "final",
        "agent-message",
        { turn_id: "turn-reset", message_phase: "final_answer" },
        { turn_meta: { outcome: "completed" } },
      ),
    ];
    const { rerender } = render(<ConversationTranscript events={events} sessionKey="session-a" />);
    const trigger = screen.getByRole("button", { name: "Execution process" });
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    rerender(<ConversationTranscript events={events} sessionKey="session-b" />);
    expect(screen.getByRole("button", { name: /^Execution process/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByText("commentary")).toBeNull();
  });

  it("folds failed tools and keeps incomplete commentary visible", () => {
    const events = [
      event("user", "user-message", { turn_id: "turn-failed" }),
      event("commentary", "agent-message", {
        turn_id: "turn-failed",
        message_phase: "commentary",
      }),
      event("failed-tool", "tool-summary", { turn_id: "turn-failed" }, { tool_status: "failed" }),
    ];
    const { container } = render(
      <ConversationTranscript events={events} sessionKey="session-failed" incomplete />,
    );
    const trigger = screen.getByRole("button", { name: /^Execution process/ });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("commentary")).toBeVisible();
    expect(container.querySelector('[data-event-id="failed-tool"]')).toBeNull();
    fireEvent.click(trigger);
    expect(container.querySelector('[data-event-id="failed-tool"]')).toBeVisible();
    expect(trigger).toHaveAccessibleName(/1 failed/);
  });

  it("keeps the default disclosure closed when pagination reveals a failed tool", () => {
    const initial = [
      event("user", "user-message", { turn_id: "turn-late-failure" }),
      event("tool", "tool-summary", { turn_id: "turn-late-failure" }, { tool_status: "completed" }),
    ];
    const { rerender } = render(
      <ConversationTranscript events={initial} sessionKey="session-late-failure" />,
    );
    expect(screen.getByRole("button", { name: /^Execution process/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );

    rerender(
      <ConversationTranscript
        events={[
          event("user", "user-message", { turn_id: "turn-late-failure" }),
          event(
            "tool",
            "tool-summary",
            { turn_id: "turn-late-failure" },
            { tool_status: "failed" },
          ),
        ]}
        sessionKey="session-late-failure"
      />,
    );
    expect(screen.getByRole("button", { name: /^Execution process/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("copies the visible user text and the complete final reply without process output", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const turn_id = "reply-turn";
    const timestamp = "2026-09-07T03:04:05Z";
    const events = [
      event(
        "user",
        "user-message",
        { turn_id },
        {
          content:
            '<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>\n\nRead this.',
          timestamp,
        },
      ),
      event("commentary", "agent-message", { turn_id, message_phase: "commentary" }),
      event("tool", "tool-summary", { turn_id }),
      event(
        "reply-1",
        "agent-message",
        { turn_id, message_phase: "final_answer" },
        {
          content: "**First**",
        },
      ),
      event(
        "reply-2",
        "agent-message",
        { turn_id, message_phase: "final_answer" },
        {
          content: "\x60\x60\x60sh\nprintf x\n\x60\x60\x60",
          timestamp,
          turn_meta: { outcome: "completed" },
        },
      ),
    ];
    render(<ConversationTranscript events={events} sessionKey="session-copy" />);
    const user = screen.getByText("Read this.").closest("article")!;
    const copyUser = within(user).getByRole("button", { name: "Copy message" });
    const userTime = user.querySelector("time")!;
    expect(
      userTime.compareDocumentPosition(copyUser) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.click(copyUser);
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith("Read this."));
    const answer = screen.getByText("First").closest("article")!;
    const copyAnswer = within(answer).getByRole("button", { name: "Copy message" });
    const answerTime = answer.querySelector("time")!;
    expect(answerTime).toHaveAttribute("datetime", timestamp);
    expect(
      copyAnswer.compareDocumentPosition(answerTime) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.click(copyAnswer);
    await waitFor(() =>
      expect(writeText).toHaveBeenLastCalledWith(
        "**First**\n\n\x60\x60\x60sh\nprintf x\n\x60\x60\x60",
      ),
    );
    expect(screen.queryByText("commentary")).toBeNull();
  });

  it("keeps the timestamp available for an attachment-only message without a copy action", () => {
    const timestamp = "2026-09-07T03:04:05Z";
    const attachment = event(
      "attachment",
      "user-message",
      {},
      { content: "", attachment_count: 1, timestamp },
    );
    const { container } = render(
      <ConversationTranscript events={[attachment]} sessionKey="session-attachment" />,
    );
    expect(container.querySelector("time")).toHaveAttribute("datetime", timestamp);
    expect(container.querySelector("[data-message-body]")).toBeNull();
    expect(screen.queryByRole("button", { name: /copy/i })).toBeNull();
  });

  it("keeps the line breaks and placeholders of text Claude Code wrote itself", () => {
    // Replies CLI 2.1.311 wrote for bare /usage and /model, run offline against a local API
    // stub; shortened.
    const usage =
      "Total cost:            $0.0000\nTotal duration (API):  0s\nTotal duration (wall): 0s";
    const model =
      "Current model: `Haiku 5.5`\nUsage: /model <name>. Available: sonnet, opus, or a full model ID.";
    const events = [
      event("usage", "agent-message", {}, { content: usage, cli_output: true }),
      event("model", "agent-message", {}, { content: model, cli_output: true }),
      event("nested", "agent-message", {}, { content: "**two\nlines**", cli_output: true }),
      event("reply", "agent-message", {}, { content: usage }),
    ];
    const { container } = render(
      <ConversationTranscript events={events} sessionKey="session-commands" />,
    );
    const body = (id: string) =>
      container.querySelector(`[data-event-id="${id}"] [data-message-body]`)!;
    expect(body("usage").querySelectorAll("br")).toHaveLength(2);
    expect(body("model").querySelectorAll("br")).toHaveLength(1);
    expect(body("model").querySelector("code")).toHaveTextContent("Haiku 5.5");
    expect(body("model")).toHaveTextContent("Usage: /model <name>. Available:");
    // Inside emphasis too.
    expect(body("nested").querySelectorAll("strong > br")).toHaveLength(1);
    // A model's reply is Markdown as before.
    expect(body("reply").querySelectorAll("br")).toHaveLength(0);
  });

  it("unifies remote host ID namespaces for same-team disambiguation, isolates identical original IDs across hosts, and syncs when sidebar rows are dropped", () => {
    const remoteMeta = (hostId: string, originalId: string) => ({
      host_id: hostId,
      host_name: hostId === "host-a" ? "Studio Mac" : "Office Mac",
      original_id: originalId,
      online: true,
      last_synced_at: "2026-12-08T10:00:00Z",
    });
    const makeRemoteSession = (
      hostId: string,
      originalId: string,
      title: string,
      extra: Partial<ConversationSessionSummary> = {},
    ): ConversationSessionSummary => ({
      id: remoteRecordId(hostId, originalId),
      workspace_id: remoteRecordId(hostId, "ws-1"),
      agent: "codex",
      title,
      availability: "readable",
      archived: false,
      sidechain: false,
      remote: remoteMeta(hostId, originalId),
      ...extra,
    });
    const hostALead = makeRemoteSession("host-a", "lead-1", "A 主控", {
      orchestration: { role: "lead", workers: 2, paused: false },
    });
    const hostBLead = makeRemoteSession("host-b", "lead-1", "B 主控", {
      orchestration: { role: "lead", workers: 1, paused: false },
    });
    const localLead: ConversationSessionSummary = {
      id: "lead-1",
      workspace_id: "ws-1",
      agent: "codex",
      title: "本机主控",
      availability: "readable",
      archived: false,
      sidechain: false,
      orchestration: { role: "lead", workers: 1, paused: false },
    };
    const sessions: ConversationSessionSummary[] = [
      hostALead,
      makeRemoteSession("host-a", "worker-82aa", "对接支付", {
        indexedSessionIds: [remoteRecordId("host-a", "old-worker-82")],
        orchestration: {
          role: "worker",
          leadId: remoteRecordId("host-a", "lead-1"),
          name: "worker-1",
        },
      }),
      makeRemoteSession("host-a", "worker-41bb", "对接支付", {
        orchestration: {
          role: "worker",
          leadId: remoteRecordId("host-a", "lead-1"),
          name: "worker-2",
        },
      }),
      hostBLead,
      // Identical original IDs on host-b and local computer must never leak into host-a.
      makeRemoteSession("host-b", "worker-82aa", "B 机日志排查", {
        orchestration: {
          role: "worker",
          leadId: remoteRecordId("host-b", "lead-1"),
          name: "worker-1",
        },
      }),
      localLead,
      {
        id: "worker-82aa",
        workspace_id: "ws-1",
        agent: "codex",
        title: "本机独立会话",
        availability: "readable",
        archived: false,
        sidechain: false,
        orchestration: { role: "worker", leadId: "lead-1", name: "worker-1" },
      },
    ];
    const reportEvent = (
      id: string,
      workerSessionId: string,
      workerName: string,
    ): ConversationEvent => ({
      id,
      kind: "user-message",
      content: "",
      attachment_count: 0,
      truncated: false,
      worker_reports: {
        reportId: id,
        parts: [
          {
            kind: "turn-ended",
            workerSessionId,
            workerName,
            agent: "codex",
            outcome: "completed",
            occurredAt: "2026-12-08T10:00:00Z",
            requiresUser: false,
          },
        ],
      },
    });
    const events: ConversationEvent[] = [
      reportEvent("rep-1", "old-worker-82", "worker-1"),
      event("mid", "user-message", {}, { content: "下一步" }),
      reportEvent("rep-2", "worker-41bb", "worker-2"),
    ];

    // 1. Host A: prefixed orchestration.leadId matches host A's selected lead -> same-team disambiguation works.
    const { container, rerender } = render(
      <ConversationTranscript
        events={events}
        sessionKey="host-a:lead-1"
        selected={hostALead}
        sessions={sessions}
      />,
    );
    expect(
      screen.getByRole("region", { name: "Worker report: 对接支付 · 82aa" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Worker report: 对接支付 · 41bb" }),
    ).toBeInTheDocument();
    expect(container.textContent).not.toContain("B 机日志排查");
    expect(container.textContent).not.toContain("本机独立会话");

    // 2. Host B with the exact same original worker ID "worker-82aa": shows host B's title, never host A or local.
    rerender(
      <ConversationTranscript
        events={[reportEvent("rep-b", "worker-82aa", "worker-1")]}
        sessionKey="host-b:lead-1"
        selected={hostBLead}
        sessions={sessions}
      />,
    );
    expect(screen.getByRole("region", { name: "Worker report: B 机日志排查" })).toBeInTheDocument();
    expect(container.querySelector("[data-worker-disambiguator]")).toBeNull();
    expect(container.textContent).not.toContain("对接支付");
    expect(container.textContent).not.toContain("本机独立会话");

    // 3. Local computer with the exact same ID "worker-82aa": shows local title only.
    rerender(
      <ConversationTranscript
        events={[reportEvent("rep-local", "worker-82aa", "worker-1")]}
        sessionKey="local:lead-1"
        selected={localLead}
        sessions={sessions}
      />,
    );
    expect(screen.getByRole("region", { name: "Worker report: 本机独立会话" })).toBeInTheDocument();
    expect(container.textContent).not.toContain("对接支付");
    expect(container.textContent).not.toContain("B 机日志排查");

    // 4. When host-a's rows disappear from sidebar sessions (e.g. authorization narrowed or peer revoked), falls back to worker-N.
    rerender(
      <ConversationTranscript
        events={[reportEvent("rep-revoked", "worker-82aa", "worker-1")]}
        sessionKey="host-a:lead-1:revoked"
        selected={hostALead}
        sessions={sessions.filter((item) => item.remote?.host_id !== "host-a")}
      />,
    );
    expect(screen.getByRole("region", { name: "Worker report: worker-1" })).toBeInTheDocument();
    expect(container.textContent).not.toContain("对接支付");
  });

  it("keeps transcript report cards in the supplied chronological order", () => {
    const report = (id: string, occurredAt: string): ConversationEvent => ({
      id,
      kind: "user-message",
      content: "",
      attachment_count: 0,
      truncated: false,
      turn_id: id,
      worker_reports: {
        reportId: id,
        parts: [
          {
            kind: "turn-ended",
            workerSessionId: "worker-8",
            workerName: "worker-8",
            agent: "codex",
            outcome: "completed",
            occurredAt,
            requiresUser: false,
          },
        ],
      },
    });
    const { container } = render(
      <ConversationTranscript
        sessionKey="lead-order"
        events={[
          report("report-1186-r2", "2026-12-25T12:00:00.000Z"),
          report("report-d2", "2026-12-25T12:10:00.000Z"),
        ]}
      />,
    );
    expect(
      Array.from(container.querySelectorAll("[data-worker-report]")).map((node) =>
        node.getAttribute("data-worker-report"),
      ),
    ).toEqual(["report-1186-r2", "report-d2"]);
  });
});
