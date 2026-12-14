// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  ApiError,
  WebClient,
  type ConversationClientBridge,
  type Live,
} from "@agentkib/web-client";
import { deferred } from "@/test/deferred";
import { EmbeddedConversation } from "./conversation/desktop-embedded-conversation";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

const text = "An isolated send";
async function open(agent: string, executionMode: Live["executionMode"], running = false) {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const ack = deferred<void>();
  const history = deferred<void>();
  const reads = vi.fn();
  const sends = vi.fn();
  let delivered = false;
  const receipt = vi.fn<(id: string) => unknown>(() => ({ found: false }));
  let notify = () => {};
  const live = {
    sessionId: "s",
    executionMode,
    status: running ? "running" : "idle",
    turnId: running ? "turn" : undefined,
    sendEnabled: !running,
    stopEnabled: running,
    revision: 1,
    approvals: [],
    questions: [],
  };
  const bridge: ConversationClientBridge = {
    async request<Result>(path: string, body?: unknown) {
      const respond = (value: unknown) => value as Result;
      if (path.startsWith("requests/")) return respond(receipt(path.slice("requests/".length)));
      switch (path.split("?")[0]) {
        case "access":
          return respond({
            status: "approved",
            protocolVersion: 2,
            csrfToken: "test",
            bootId: "boot",
            experimentalEnabled: true,
            device: {
              id: "local",
              name: "Desktop",
              send: true,
              approve: true,
              accessMode: "full",
              advancedControl: running,
            },
          });
        case "catalog":
          return respond({
            indexEnabled: true,
            sessions: [
              {
                id: "s",
                workspace_id: "w",
                agent,
                availability: "readable",
                sidechain: false,
                archived: false,
              },
            ],
          });
        case "live":
          return respond(live);
        case "managed/capabilities":
          return respond({
            ...live,
            features: {
              send: { available: !running },
              "queue-add": { available: running },
              steer: { available: running },
            },
          });
        case "managed/queue":
          return respond({ sessionId: "s", data: [] });
        case "managed/action":
        case "send":
          sends(body);
          await ack.promise;
          delivered = !running;
          return respond({ status: "accepted", accepted: true, completed: false });
        case "events":
          if (!sends.mock.calls.length) return respond({ events: [], warnings: [] });
          reads();
          await history.promise;
          return respond({
            events: delivered
              ? [
                  {
                    id: "native",
                    clientUserMessageId: sends.mock.calls[0][0].requestId,
                    kind: "user-message",
                    content: text,
                    attachment_count: 0,
                  },
                ]
              : [],
            warnings: [],
          });
        default:
          return respond({ available: false });
      }
    },
    stream(id, handlers) {
      let closed = false;
      if (id) notify = () => handlers.event("control-changed", JSON.stringify({ sessionId: id }));
      queueMicrotask(() => {
        if (closed) return;
        handlers.open();
        if (id)
          handlers.event(
            "session-event",
            JSON.stringify({
              protocolVersion: 2,
              subscriptionId: "stream",
              sessionId: id,
              runtimeBootId: "runtime",
              epoch: "epoch",
              seq: 0,
              cursor: "cursor",
              type: "snapshot",
              payload: { live },
            }),
          );
      });
      return () => {
        closed = true;
      };
    },
    uploadAttachment: vi.fn(),
  };
  const client = new WebClient(undefined, { type: "same-origin" }, bridge);
  render(
    <EmbeddedConversation client={client} sessionId="s" locale="en-US" onSessionChange={vi.fn()} />,
  );
  const input = await screen.findByRole("textbox", { name: "Send a message" });
  const button = () => document.querySelector('[data-slot="composer-primary-action"]')!;
  fireEvent.change(input, { target: { value: text } });
  await waitFor(() => expect(button()).toBeEnabled());
  fireEvent.click(button());
  await waitFor(() => expect(sends).toHaveBeenCalledTimes(1));
  return { input, button, ack, history, sends, reads, receipt, notify: () => notify() };
}

it.each([
  ["devin", "devin-print"],
  ["antigravity", "acp-managed"],
  ["codex", "codex-managed"],
  ["deepseek-harness", "dsh-follower"],
  ["claude-code", "claude-managed"],
] as const)(
  "releases the %s editor on acceptance before history catches up",
  async (agent, mode) => {
    const { input, button, ack, history, sends, reads } = await open(agent, mode);
    expect(screen.getByText(text, { selector: "p" })).toBeVisible();
    expect(input).toHaveValue("");
    if (mode !== "claude-managed") expect(input).toBeDisabled();
    expect(document.querySelector("[data-message-receipt-status]")).toBeVisible();
    await act(async () => ack.resolve());
    expect(document.querySelector("[data-message-receipt-status]")).toBeNull();
    expect(reads).toHaveBeenCalled();
    expect(input).toHaveValue("");
    expect(input).toBeEnabled();
    expect(button()).not.toHaveAttribute("aria-busy", "true");
    fireEvent.change(input, { target: { value: "Next draft" } });
    expect(button()).toBeDisabled();
    expect(screen.getByText(text)).toBeVisible();
    await act(async () => history.resolve());
    expect(screen.getAllByText(text)).toHaveLength(1);
    expect(input).toHaveValue("Next draft");
    expect(sends).toHaveBeenCalledTimes(1);
  },
);

it("stops the send spinner at acceptance, before a slow history refresh", async () => {
  const { input, button, ack, history } = await open("devin", "devin-print");
  await waitFor(() => expect(button()).toHaveAttribute("aria-busy", "true"));
  await act(async () => ack.resolve());
  expect(button()).not.toHaveAttribute("aria-busy");
  expect(input).toBeEnabled();
  await act(async () => history.resolve());
});

it("puts the submitted text back when the host refuses dispatch", async () => {
  const { input, ack, history, sends } = await open("devin", "devin-print");
  await act(async () => ack.reject(new ApiError(409, "startup_failed", "not-dispatched")));
  expect(input).toHaveValue(text);
  expect(input).toBeEnabled();
  expect(document.querySelector("[data-message-receipt-status]")).toBeNull();
  await act(async () => history.resolve());
  expect(sends).toHaveBeenCalledTimes(1);
});

it.each(["accepted", "not-dispatched"] as const)(
  "does not replay a lost reply or replace a new draft on late %s",
  async (status) => {
    const { input, ack, history, sends, receipt, notify } = await open("devin", "devin-print");
    await act(async () => ack.reject(new ApiError(504, "outcome_unknown", "unknown")));
    expect(input).toHaveValue("");
    expect(input).toBeEnabled();
    await act(async () => history.resolve());
    const checking = await screen.findByText("Checking");
    expect(checking.closest('[data-message-role="user"]')).toHaveTextContent(text);
    fireEvent.change(input, { target: { value: "Next draft" } });
    const requestId = sends.mock.calls[0][0].requestId;
    receipt.mockImplementation(() => ({
      found: true,
      requestId,
      sessionId: "s",
      operation: "send",
      status,
      completionObserved: false,
    }));
    await act(async () => notify());
    await waitFor(() => expect(screen.queryByText("Checking")).toBeNull());
    expect(input).toHaveValue("Next draft");
    if (status === "not-dispatched") {
      expect(screen.getByText("Not sent").closest('[data-message-role="user"]')).toHaveTextContent(
        text,
      );
      fireEvent.change(input, { target: { value: "" } });
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(input).toHaveValue(text);
    }
    expect(sends).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["devin", "devin-print", "queue-add"],
  ["deepseek-harness", "dsh-follower", "steer"],
] as const)(
  "releases the %s (%s) editor on %s admission even when history stalls",
  async (agent, mode, operation) => {
    const { input, ack, history, sends, reads } = await open(agent, mode, true);
    expect(sends).toHaveBeenCalledWith(expect.objectContaining({ operation, text }));
    await act(async () => ack.resolve());
    expect(reads).toHaveBeenCalled();
    expect(input).toHaveValue("");
    expect(input).toBeEnabled();
    fireEvent.change(input, { target: { value: "Next draft" } });
    await act(async () => history.resolve());
    expect(input).toHaveValue("Next draft");
    expect(sends).toHaveBeenCalledTimes(1);
  },
);
