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
  vi.useRealTimers();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

const text = "An isolated send";
async function open(
  agent: string,
  executionMode: Live["executionMode"],
  running = false,
  options: { file?: "with-text" | "only"; rejectSecond?: boolean; timed?: boolean } = {},
) {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const ack = deferred<void>();
  const history = deferred<void>();
  const reads = vi.fn(() => history.promise);
  const queued = vi.fn(() => false);
  const sends = vi.fn();
  const mayAttach = vi.fn(() => true);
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
              attachments: true,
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
              attachments: { available: mayAttach() },
              send: { available: !running },
              "queue-add": { available: running, attachmentKinds: { files: true } },
              steer: { available: running },
            },
          });
        case "managed/queue":
          return respond({ sessionId: "s", data: [] });
        case "managed/action":
        case "send":
          await sends(body);
          if (sends.mock.calls.length === 1) await ack.promise;
          else if (options.rejectSecond && sends.mock.calls.length === 2)
            throw new ApiError(409, "startup_failed", "not-dispatched");
          if (queued())
            return respond({
              accepted: true,
              completed: false,
              status: "queued",
              queuedSubmission: {
                id: "queued-a",
                status: "pending",
                clientUserMessageId: (body as { requestId: string }).requestId,
              },
            });
          delivered = !running;
          return respond({ status: "accepted", accepted: true, completed: false });
        case "events":
          if (!sends.mock.calls.length) return respond({ events: [], warnings: [] });
          await reads();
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
    async uploadAttachment() {
      return { id: "file-1", name: "report.txt", mime: "text/plain", size: 3, version: "v1" };
    },
  };
  const client = new WebClient(undefined, { type: "same-origin" }, bridge);
  const pane = (refreshRevision: number) => (
    <EmbeddedConversation
      refreshRevision={refreshRevision}
      client={client}
      sessionId="s"
      locale="en-US"
      onSessionChange={vi.fn()}
    />
  );
  const { rerender } = render(pane(0));
  const input = await screen.findByRole("textbox", { name: "Send a message" });
  const button = () => document.querySelector('[data-slot="composer-primary-action"]')!;
  if (options.file) {
    await waitFor(() => expect(screen.getByLabelText("Add attachments")).toBeEnabled());
    const file = Object.assign(new File(["abc"], "report.txt", { type: "text/plain" }), {
      arrayBuffer: async () => new TextEncoder().encode("abc").buffer,
    });
    await act(async () =>
      fireEvent.change(document.querySelector('input[type="file"]')!, {
        target: { files: [file] },
      }),
    );
    expect(
      await screen.findByRole("button", { name: "Remove attachment: report.txt" }),
    ).toBeVisible();
  }
  if (options.file !== "only") fireEvent.change(input, { target: { value: text } });
  await waitFor(() => expect(button()).toBeEnabled());
  if (options.timed) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => fireEvent.click(button()));
  expect(sends).toHaveBeenCalledTimes(1);
  return {
    input,
    button,
    ack,
    history,
    sends,
    reads,
    receipt,
    queued,
    mayAttach,
    refresh: () => rerender(pane(1)),
    notify: () => notify(),
  };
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
  const { input, button, ack, history } = await open("devin", "devin-print", false, {
    timed: true,
  });
  act(() => {
    vi.advanceTimersByTime(299);
  });
  expect(button()).not.toHaveAttribute("aria-busy");
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(button()).toHaveAttribute("aria-busy", "true");
  await act(async () => ack.resolve());
  expect(button()).not.toHaveAttribute("aria-busy");
  expect(input).toBeEnabled();
  await act(async () => history.resolve());
});

it("puts the submitted text back when the host refuses dispatch", async () => {
  const { input, ack, history, sends } = await open("devin", "devin-print", false, {
    file: "with-text",
  });
  await act(async () => ack.reject(new ApiError(409, "startup_failed", "not-dispatched")));
  expect(screen.getByRole("button", { name: "Remove attachment: report.txt" })).toBeVisible();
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
    } else expect(screen.queryByText(text, { selector: "p" })).toBeNull();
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

it("drops the direct-send bubble on host queue admission before history resolves", async () => {
  const { input, ack, history, reads, queued, sends } = await open("devin", "devin-print");
  expect(screen.getByText(text, { selector: "p" })).toBeVisible();
  queued.mockReturnValue(true);
  await act(async () => ack.resolve());
  expect(reads).toHaveBeenCalled();
  expect(input).toBeEnabled();
  expect(screen.queryByText(text, { selector: "p" })).toBeNull();
  await act(async () => history.resolve());
  expect(sends).toHaveBeenCalledTimes(1);
});

it("keeps a newer pending bubble when the older send's history resolves last", async () => {
  const { input, button, ack, history, reads, sends, refresh } = await open("devin", "devin-print");
  await act(async () => ack.resolve());
  expect(reads).toHaveBeenCalledTimes(1);
  reads.mockResolvedValueOnce(undefined);
  refresh();
  await waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
  const next = deferred<void>();
  sends.mockReturnValueOnce(next.promise);
  fireEvent.change(input, { target: { value: "Second send" } });
  await waitFor(() => expect(button()).toBeEnabled());
  fireEvent.click(button());
  await waitFor(() => expect(sends).toHaveBeenCalledTimes(2));
  expect(screen.getByText("Second send", { selector: "p" })).toBeVisible();
  await act(async () => history.resolve());
  expect(screen.getByText("Second send", { selector: "p" })).toBeVisible();
  expect(input).toHaveValue("");
  await act(async () => next.resolve());
  expect(sends).toHaveBeenCalledTimes(2);
});

async function refuseLate(
  { input, ack, history, sends, receipt, notify }: Awaited<ReturnType<typeof open>>,
  operation: string,
  newer: boolean,
) {
  await act(async () => ack.reject(new ApiError(504, "outcome_unknown", "unknown")));
  await act(async () => history.resolve());
  expect(input).toHaveValue("");
  expect(input).toBeEnabled();
  if (newer) fireEvent.change(input, { target: { value: "Next draft" } });
  const requestId = sends.mock.calls[0][0].requestId;
  receipt.mockImplementation(() => ({
    found: true,
    requestId,
    sessionId: "s",
    operation,
    status: "not-dispatched",
    completionObserved: false,
  }));
  await act(async () => notify());
  await screen.findByText("Not sent");
  expect(sends).toHaveBeenCalledTimes(1);
}

it.each([
  ["with-text", false],
  ["only", false],
  ["with-text", true],
  ["only", true],
] as const)(
  "keeps the original attachment through late refusal and retry (%s, newer=%s)",
  async (file, newer) => {
    const f = await open("devin", "devin-print", false, { file });
    const { input, button, sends } = f;
    expect(sends.mock.calls[0][0].attachmentIds).toEqual(["file-1"]);
    await refuseLate(f, "send", newer);
    if (newer) {
      expect(input).toHaveValue("Next draft");
      fireEvent.change(input, { target: { value: "" } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    if (newer) {
      expect(sends).toHaveBeenCalledTimes(1);
      expect(input).toHaveValue(file === "only" ? "" : text);
      expect(screen.getByRole("button", { name: "Remove attachment: report.txt" })).toBeVisible();
      fireEvent.click(button());
    }
    await waitFor(() => expect(sends).toHaveBeenCalledTimes(2));
    const [first, second] = sends.mock.calls;
    expect(second[0].attachmentIds).toEqual(["file-1"]);
    expect(second[0].text).toBe(first[0].text);
    expect(second[0].requestId).not.toBe(first[0].requestId);
  },
);

it("offers independent retries for a late refusal and a newer immediate refusal", async () => {
  const f = await open("devin", "devin-print", false, { rejectSecond: true });
  const { input, button, sends } = f;
  await refuseLate(f, "send", true);
  expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1);
  fireEvent.click(button());
  await waitFor(() => expect(sends).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getAllByText("Not sent")).toHaveLength(2));
  expect(input).toHaveValue("Next draft");
  const retries = screen.getAllByRole("button", { name: "Retry" });
  expect(retries).toHaveLength(2);
  fireEvent.click(retries.find((b) => !b.closest('[data-message-role="user"]'))!);
  await waitFor(() => expect(sends).toHaveBeenCalledTimes(3));
  expect(sends.mock.calls[2][0].text).toBe("Next draft");
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  expect(input).toHaveValue(text);
  expect(sends).toHaveBeenCalledTimes(3);
});

it.each([
  ["devin", "devin-print", "queue-add", "with-text"],
  ["devin", "devin-print", "queue-add", "only"],
  ["deepseek-harness", "dsh-follower", "steer", undefined],
] as const)(
  "recovers %s (%s) refused %s alongside a newer draft (%s)",
  async (agent, mode, operation, file) => {
    const f = await open(agent, mode, true, { file });
    const { input, sends, button } = f;
    expect(sends.mock.calls[0][0].operation).toBe(operation);
    await refuseLate(f, operation, true);
    expect(input).toHaveValue("Next draft");
    const bubble = screen.getByText("Not sent").closest('[data-message-role="user"]');
    expect(bubble).toHaveTextContent(file === "only" ? "report.txt" : text);
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(input).toHaveValue(file === "only" ? "" : text);
    expect(sends).toHaveBeenCalledTimes(1);
    fireEvent.click(button());
    await waitFor(() => expect(sends).toHaveBeenCalledTimes(2));
    expect(sends.mock.calls[1][0]).toMatchObject({
      operation,
      text: file === "only" ? "" : text,
      ...(file && { attachmentIds: ["file-1"] }),
    });
  },
);

it("cannot retry only the text after a file grant is withdrawn", async () => {
  const f = await open("devin", "devin-print", false, { file: "with-text" });
  await refuseLate(f, "send", true);
  f.mayAttach.mockReturnValue(false);
  f.refresh();
  await waitFor(() => expect(screen.getByLabelText("Add attachments")).toBeDisabled());
  fireEvent.change(f.input, { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(f.input).toHaveValue(text);
  expect(screen.getByLabelText(/report.txt.*upload failed/i, { selector: "li" })).toBeVisible();
  expect(f.button()).toBeDisabled();
  fireEvent.keyDown(f.input, { key: "Enter" });
  expect(f.sends).toHaveBeenCalledTimes(1);
});
