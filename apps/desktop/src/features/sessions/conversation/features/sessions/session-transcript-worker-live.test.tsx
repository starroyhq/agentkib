// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SessionTranscript } from "@agentkib/session-ui";
import { afterEach, expect, it } from "vitest";
import { claudeBridgeToolEvent } from "../../../../../../../../packages/backend/src/agents/claude/claude-bridge-tool-detail";

afterEach(cleanup);

const props = {
  labels: {
    process: "Process",
    tools: "tools",
    failed: "failed",
    incomplete: "incomplete",
    details: "Details",
    attachments: "attachments",
    truncated: "truncated",
    unknownTool: "Tool",
  },
  locale: "en-US",
  earlierLabel: "Earlier",
};

it("projects completed bridge output while preserving authored text in a live Worker read", () => {
  const code = "control-outcome-unconfirmed";
  const note = `Investigate ${code} later.`;
  const output = {
    worker: "Fixture",
    agent: "antigravity",
    status: "unsupported",
    reason: code,
    waitingForUser: [],
    replies: [{ turn: null, text: note }],
  };
  const event = claudeBridgeToolEvent(
    "tool-call",
    {
      id: "tool-call",
      name: "mcp__agentkib-bridge__worker_read",
      status: "completed",
      input: JSON.stringify({ worker: "Fixture", authored: note }),
      output: JSON.stringify({
        result: { content: [{ type: "text", text: JSON.stringify(output) }] },
      }),
    },
    "turn",
    "/fixture/workspace",
  );
  expect(event).toMatchObject({
    kind: "tool-summary",
    ephemeral: true,
    tool: { mcp: { server: "agentkib-bridge", tool: "worker_read" } },
  });
  const { container } = render(
    <SessionTranscript {...props} events={[{ ...event, kind: "tool-summary" }]} />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Process/ }));
  fireEvent.click(screen.getByRole("button", { name: /Details.*worker_read/i }));

  expect(container).toHaveTextContent("Outcome unconfirmed");
  expect(container).toHaveTextContent(note);
  expect(container).not.toHaveTextContent(/"reason"\s*:\s*"control-outcome-unconfirmed"/);
  expect(screen.getByRole("button", { name: "Raw parameters" })).toBeVisible();
});

it("does not use a bare live event body as evidence of a completed Worker read", () => {
  const body = JSON.stringify({
    worker: "Fixture",
    agent: "antigravity",
    status: "unsupported",
    reason: "control-outcome-unconfirmed",
    waitingForUser: [],
    replies: [],
  });
  const { container } = render(
    <SessionTranscript
      {...props}
      events={[
        {
          id: "without-output-proof",
          kind: "tool-summary",
          ephemeral: true,
          content: body,
          tool_name: "mcp__agentkib-bridge__worker_read",
          tool_status: "completed",
          attachment_count: 0,
          truncated: false,
        },
      ]}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Process/ }));
  const detail = screen.getByRole("button", { name: /Details.*worker_read/i });
  fireEvent.click(detail);
  expect(container).not.toHaveTextContent("Outcome unconfirmed");
  expect(screen.queryByRole("button", { name: "Raw parameters" })).not.toBeInTheDocument();
});
