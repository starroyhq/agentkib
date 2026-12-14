// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  ApiError,
  WebClient,
  type ConversationClientBridge,
  type Live,
  type SessionCapabilities,
} from "@agentkib/web-client";
import * as conversationBridge from "@/core/conversation-bridge";
import { deferred } from "@/test/deferred";
import { DesktopConversationWindowProvider } from "./DesktopConversationWindow";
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
  options: {
    file?: "with-text" | "only" | "pair" | "image";
    rejectSecond?: boolean;
    timed?: boolean;
    windowDrafts?: boolean;
    scopedQueue?: boolean;
  } = {},
) {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const ack = deferred<void>();
  const history = deferred<void>();
  const reads = vi.fn(() => history.promise);
  const queued = vi.fn(() => false);
  const sends = vi.fn();
  const mayAttach = vi.fn(() => true);
  type QueueKinds = NonNullable<SessionCapabilities["features"]["queue-add"]>["attachmentKinds"];
  const queueKinds = vi.fn<() => QueueKinds>(() => ({ image: true, files: true }));
  let pendingLive: { read: () => void; release: Promise<void> } | undefined;
  const deleted = vi.fn();
  const uploads: File[] = [];
  let catalogSeq = 0;
  let row = {
    id: "s",
    workspace_id: "w",
    agent,
    availability: "readable",
    sidechain: false,
    archived: false,
  };
  let catalogEvent = (_payload: string) => {};
  const writeStarted = new Map<number, ReturnType<typeof deferred<void>>>();
  async function clickWrite(target: Element, count: number) {
    const entered = deferred<void>();
    writeStarted.set(count, entered);
    fireEvent.click(target);
    await act(async () => entered.promise);
    writeStarted.delete(count);
    expect(sends).toHaveBeenCalledTimes(count);
  }
  let delivered = false;
  const receipt = vi.fn<(id: string) => unknown>(() => ({ found: false }));
  let notify = () => {};
  const live = {
    sessionId: "s",
    executionMode,
    status: running ? "running" : "idle",
    turnId: running ? "turn" : undefined,
    ...(options.scopedQueue && { runtimeBootId: "runtime", queueAppendScope: "queue-scope" }),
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
            sessions: [row],
          });
        case "live":
          pendingLive?.read();
          await pendingLive?.release;
          return respond(live);
        case "managed/capabilities": {
          const kinds = queueKinds();
          return respond({
            ...live,
            features: {
              attachments: { available: mayAttach() },
              send: { available: !running },
              "queue-add": { available: running, ...(kinds && { attachmentKinds: kinds }) },
              steer: { available: running },
            },
          });
        }
        case "managed/queue":
          return respond({ sessionId: "s", data: [] });
        case "attachments/delete":
          deleted(body);
          return respond({});
        case "managed/action":
        case "send":
          writeStarted.get(sends.mock.calls.length + 1)?.resolve();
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
      else catalogEvent = (payload) => handlers.event("session-event", payload);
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
    async uploadAttachment(_, file) {
      uploads.push(file);
      return {
        id: `file-${uploads.length}`,
        name: file.name,
        mime: file.type,
        size: 3,
        version: "v1",
      };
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
  if (options.windowDrafts)
    vi.spyOn(conversationBridge, "createDesktopConversationClient").mockReturnValue(client);
  const { rerender } = await act(async () =>
    render(
      options.windowDrafts ? (
        <DesktopConversationWindowProvider>{pane(0)}</DesktopConversationWindowProvider>
      ) : (
        pane(0)
      ),
    ),
  );
  async function availability(value: "readable" | "metadata-only") {
    row = { ...row, availability: value };
    await act(async () =>
      catalogEvent(
        JSON.stringify({
          protocolVersion: 2,
          sessionId: "",
          subscriptionId: "catalog",
          runtimeBootId: "runtime",
          epoch: "epoch",
          seq: ++catalogSeq,
          cursor: `catalog-${catalogSeq}`,
          type: "invalidate",
          payload: {
            domains: ["catalog"],
            catalogPatch: {
              updates: [{ sessionId: "s", workspaceId: "w", auxiliary: false, row }],
            },
          },
        }),
      ),
    );
  }
  const input = screen.getByRole("textbox", { name: "Send a message" });
  const button = () => document.querySelector('[data-slot="composer-primary-action"]')!;
  async function attach(name: string, mime = "text/plain") {
    expect(screen.getByLabelText("Add attachments")).toBeEnabled();
    const file = Object.assign(new File(["abc"], name, { type: mime }), {
      arrayBuffer: async () => new TextEncoder().encode("abc").buffer,
    });
    await act(async () =>
      fireEvent.change(document.querySelector('input[type="file"]')!, {
        target: { files: [file] },
      }),
    );
    expect(screen.getByRole("button", { name: `Remove attachment: ${name}` })).toBeVisible();
  }
  if (options.file === "image") await attach("figure.png", "image/png");
  else if (options.file) await attach("report.txt");
  if (options.file === "pair") await attach("second.txt");
  if (options.file !== "only") fireEvent.change(input, { target: { value: text } });
  expect(button()).toBeEnabled();
  if (options.timed) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => fireEvent.click(button()));
  expect(sends).toHaveBeenCalledTimes(1);
  return {
    input,
    uploads,
    availability,
    button,
    ack,
    history,
    sends,
    attach,
    clickWrite,
    deleted,
    reads,
    receipt,
    queued,
    mayAttach,
    queueKinds,
    holdLive: () => {
      const read = deferred<void>();
      const release = deferred<void>();
      pendingLive = { read: () => read.resolve(), release: release.promise };
      return {
        started: read.promise,
        release: () => {
          pendingLive = undefined;
          release.resolve();
        },
      };
    },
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
    const { input, ack, history, sends, receipt, notify } = await open(
      "devin",
      "devin-print",
      false,
      { timed: true },
    );
    await act(async () => ack.reject(new ApiError(504, "outcome_unknown", "unknown")));
    expect(input).toHaveValue("");
    expect(input).toBeEnabled();
    await act(async () => history.resolve());
    act(() => {
      vi.advanceTimersByTime(300);
    });
    const checking = screen.getByText("Checking");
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
    expect(screen.queryByText("Checking")).toBeNull();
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
  const { input, button, ack, history, reads, sends, refresh, clickWrite } = await open(
    "devin",
    "devin-print",
  );
  await act(async () => ack.resolve());
  expect(reads).toHaveBeenCalledTimes(1);
  const started = deferred<void>();
  reads.mockImplementationOnce(async () => started.resolve());
  refresh();
  await act(async () => started.promise);
  expect(reads).toHaveBeenCalledTimes(2);
  const next = deferred<void>();
  sends.mockReturnValueOnce(next.promise);
  fireEvent.change(input, { target: { value: "Second send" } });
  expect(button()).toBeEnabled();
  await clickWrite(button(), 2);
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
  expect(screen.getByText("Not sent")).toBeVisible();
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
    const retry = screen.getByRole("button", { name: "Retry" });
    if (newer) {
      fireEvent.click(retry);
      expect(sends).toHaveBeenCalledTimes(1);
      expect(input).toHaveValue(file === "only" ? "" : text);
      expect(screen.getByRole("button", { name: "Remove attachment: report.txt" })).toBeVisible();
      await f.clickWrite(button(), 2);
    } else await f.clickWrite(retry, 2);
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
  await f.clickWrite(button(), 2);
  expect(screen.getAllByText("Not sent")).toHaveLength(2);
  expect(input).toHaveValue("Next draft");
  const retries = screen.getAllByRole("button", { name: "Retry" });
  expect(retries).toHaveLength(2);
  await f.clickWrite(
    retries.find((b) => !b.closest('[data-message-role="user"]'))!,
    3,
  );
  expect(sends.mock.calls[2][0].text).toBe("Next draft");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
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
    await f.clickWrite(button(), 2);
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
  await act(async () => f.refresh());
  expect(screen.getByLabelText("Add attachments")).toBeDisabled();
  fireEvent.change(f.input, { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(f.input).toHaveValue(text);
  expect(screen.getByLabelText(/report.txt.*upload failed/i, { selector: "li" })).toBeVisible();
  expect(f.button()).toBeDisabled();
  fireEvent.keyDown(f.input, { key: "Enter" });
  expect(f.sends).toHaveBeenCalledTimes(1);
});

async function rejectedQueue(
  original: "single" | "pair" | "text" = "single",
  windowDrafts = false,
) {
  const file = original === "single" ? "with-text" : original === "pair" ? "pair" : undefined;
  const f = await open("devin", "devin-print", true, { file, windowDrafts });
  await act(async () => f.ack.reject(new ApiError(409, "startup_failed", "not-dispatched")));
  await act(async () => f.history.resolve());
  expect(f.input).toHaveValue(text);
  expect(f.sends.mock.calls[0][0].operation).toBe("queue-add");
  return f;
}

const retryButton = () => screen.getByRole("button", { name: "Retry" });
const removeFile = (name: string) =>
  screen.getByRole("button", { name: `Remove attachment: ${name}` });

it.each(["never", "before retry", "after unknown"])(
  "restores the original file on late queue refusal when the composer remounts %s",
  async (when) => {
    const f = await rejectedQueue("single", true);
    const editor = { name: "Send a message" };
    let input = f.input;
    async function remount() {
      await f.availability("metadata-only");
      expect(screen.queryByRole("textbox", editor)).toBeNull();
      await f.availability("readable");
      input = screen.getByRole("textbox", editor);
      expect(input).not.toBe(f.input);
    }
    if (when === "before retry") await remount();
    expect(input).toHaveValue(text);
    expect(removeFile("report.txt")).toBeVisible();
    f.sends.mockRejectedValueOnce(new ApiError(504, "outcome_unknown", "unknown"));
    await f.clickWrite(retryButton(), 2);
    if (when === "after unknown") await remount();
    expect(input).toHaveValue("");
    fireEvent.change(input, { target: { value: "Next draft" } });
    f.receipt.mockReturnValue({
      found: true,
      requestId: f.sends.mock.calls[1][0].requestId,
      sessionId: "s",
      operation: "queue-add",
      status: "not-dispatched",
      completionObserved: false,
    });
    await act(async () => f.notify());
    expect(input).toHaveValue("Next draft");
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => fireEvent.click(retryButton()));
    expect(input).toHaveValue(text);
    expect(f.sends).toHaveBeenCalledTimes(2);
    expect(removeFile("report.txt")).toBeVisible();
    await f.clickWrite(f.button(), 3);
    const last = when === "never" ? 1 : 2;
    expect(f.sends.mock.calls.map(([body]) => body)).toEqual(
      [1, 1, last].map((id) =>
        expect.objectContaining({ operation: "queue-add", text, attachmentIds: [`file-${id}`] }),
      ),
    );
    expect(f.uploads).toHaveLength(last);
    const file = f.uploads[last - 1];
    expect(file).toBe(f.uploads[0]);
    expect(file.name).toBe("report.txt");
    const bytes = await new Promise<string | ArrayBuffer | null>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsText(file);
    });
    expect(bytes).toBe("abc");
  },
);

it.each([
  ["none", "none", "single"],
  ["after", "remove", "single"],
  ["before", "remove", "single"],
  ["before", "submit", "single"],
  ["before second refusal", "submit", "single"],
  ["after", "submit", "single"],
  ["before", "submit", "pair"],
  ["before", "submit", "text"],
] as const)(
  "restores only the retried queue request after a late refusal (add %s, %s, %s)",
  async (when, next, original) => {
    const f = await rejectedQueue(original);
    const ids =
      original === "single" ? ["file-1"] : original === "pair" ? ["file-1", "file-2"] : [];
    const nextId = `file-${ids.length + 1}`;
    const { input, button, sends, receipt, clickWrite, attach } = f;
    if (when === "before" || when === "before second refusal") await attach("next.txt");
    const attempts = when === "before second refusal" ? 3 : 2;
    if (attempts === 3) {
      sends.mockRejectedValueOnce(new ApiError(409, "startup_failed", "not-dispatched"));
      await clickWrite(retryButton(), 2);
      expect(input).toHaveValue(text);
    }
    sends.mockRejectedValueOnce(new ApiError(504, "outcome_unknown", "unknown"));
    await clickWrite(retryButton(), attempts);
    expect(input).toHaveValue("");
    for (const [body] of sends.mock.calls) {
      expect(body).toMatchObject({ operation: "queue-add", text });
      expect(body.attachmentIds ?? []).toEqual(ids);
    }
    fireEvent.change(input, { target: { value: "Next draft" } });
    if (when === "after") await attach("next.txt");
    receipt.mockImplementation(() => ({
      found: true,
      requestId: sends.mock.calls[attempts - 1][0].requestId,
      sessionId: "s",
      operation: "queue-add",
      status: "not-dispatched",
      completionObserved: false,
    }));
    await act(async () => f.notify());
    expect(input).toHaveValue("Next draft");
    expect(screen.getByText("Not sent").closest('[data-message-role="user"]')).toHaveTextContent(
      text,
    );
    if (next === "submit") {
      await clickWrite(button(), attempts + 1);
      expect(sends.mock.calls[attempts][0]).toMatchObject({
        operation: "queue-add",
        text: "Next draft",
        attachmentIds: [nextId],
      });
    } else {
      if (next === "remove") {
        await act(async () => fireEvent.click(removeFile("next.txt")));
        expect(f.deleted).toHaveBeenCalledWith(expect.objectContaining({ attachmentId: "file-2" }));
      }
      fireEvent.change(input, { target: { value: "" } });
    }
    expect(input).toHaveValue("");
    fireEvent.click(retryButton());
    expect(input).toHaveValue(text);
    if (ids.length) expect(removeFile("report.txt")).toBeVisible();
    const prior = next === "submit" ? attempts + 1 : attempts;
    expect(sends).toHaveBeenCalledTimes(prior);
    await clickWrite(button(), prior + 1);
    const recovered = sends.mock.calls[prior][0];
    expect(recovered).toMatchObject({ operation: "queue-add", text });
    expect(recovered.attachmentIds ?? []).toEqual(ids);
    const requests = sends.mock.calls.map(([body]) => body.requestId);
    expect(requests).toEqual(Array(prior + 1).fill(expect.any(String)));
    expect(new Set(requests).size).toBe(prior + 1);
  },
);

it("does not retry a removed upload or substitute a same-name replacement", async () => {
  const f = await rejectedQueue();
  await act(async () => fireEvent.click(removeFile("report.txt")));
  expect(f.deleted).toHaveBeenCalledWith(expect.objectContaining({ attachmentId: "file-1" }));
  await f.attach("report.txt");
  await act(async () => fireEvent.click(retryButton()));
  expect(f.sends).toHaveBeenCalledTimes(1);
  expect(screen.getByText("An attachment can no longer be read")).toBeVisible();
  expect(f.input).toHaveValue(text);
  await f.clickWrite(f.button(), 2);
  expect(f.sends.mock.calls[1][0].attachmentIds).toEqual(["file-2"]);
});

it("settles only submitted files when a queue retry is immediately accepted", async () => {
  const f = await rejectedQueue();
  await f.attach("next.txt");
  await f.clickWrite(retryButton(), 2);
  expect(f.sends.mock.calls[1][0].attachmentIds).toEqual(["file-1"]);
  expect(f.input).toHaveValue("");
  fireEvent.change(f.input, { target: { value: "Next draft" } });
  await f.clickWrite(f.button(), 3);
  expect(f.sends.mock.calls[2][0]).toMatchObject({ text: "Next draft", attachmentIds: ["file-2"] });
});

it("keeps the refused queue draft without resending after its attachment grant is withdrawn", async () => {
  const f = await rejectedQueue();
  f.mayAttach.mockReturnValue(false);
  await act(async () => f.refresh());
  expect(screen.getByLabelText("Add attachments")).toBeDisabled();
  await act(async () => fireEvent.click(retryButton()));
  expect(f.sends).toHaveBeenCalledTimes(1);
  expect(f.input).toHaveValue(text);
  expect(removeFile("report.txt")).toBeVisible();
  expect(screen.getByText("An attachment can no longer be read")).toBeVisible();
});

it.each([
  ["devin", "devin-print", "text only"],
  ["devin", "devin-print", "images only"],
  ["antigravity", "acp-managed", "text only"],
  ["antigravity", "acp-managed", "images only"],
] as const)(
  "keeps the complete %s queue draft when Retry in %s can queue %s",
  async (agent, mode, allowed) => {
    const f = await open(agent, mode, true, { file: "with-text" });
    await act(async () => f.ack.reject(new ApiError(409, "startup_failed", "not-dispatched")));
    await act(async () => f.history.resolve());
    expect(f.sends.mock.calls[0][0]).toMatchObject({
      operation: "queue-add",
      attachmentIds: ["file-1"],
    });

    f.queueKinds.mockReturnValue(
      allowed === "text only" ? undefined : { image: true, files: false },
    );
    await act(async () => f.refresh());
    expect(screen.getByLabelText("Add attachments")).toBeEnabled();
    await act(async () => fireEvent.click(retryButton()));
    expect(f.sends).toHaveBeenCalledTimes(1);
    expect(f.input).toHaveValue(text);
    expect(removeFile("report.txt")).toBeVisible();
    expect(f.deleted).not.toHaveBeenCalled();
    expect(screen.getByText("This session cannot accept the selected attachments.")).toBeVisible();

    f.queueKinds.mockReturnValue({ image: true, files: true });
    await act(async () => f.refresh());
    await f.clickWrite(retryButton(), 2);
    expect(f.sends.mock.calls[1][0]).toMatchObject({
      operation: "queue-add",
      text,
      attachmentIds: ["file-1"],
    });
  },
);

it("retries a supported image without evaluating an unrelated new draft attachment", async () => {
  const f = await open("antigravity", "acp-managed", true, { file: "image" });
  await act(async () => f.ack.reject(new ApiError(409, "startup_failed", "not-dispatched")));
  await act(async () => f.history.resolve());
  await f.attach("extra.txt");
  f.queueKinds.mockReturnValue({ image: true, files: false });
  await act(async () => f.refresh());
  await f.clickWrite(retryButton(), 2);
  expect(f.sends.mock.calls[1][0]).toMatchObject({
    operation: "queue-add",
    text,
    attachmentIds: ["file-1"],
  });
  expect(removeFile("extra.txt")).toBeVisible();
});

it("rechecks the queue attachment types after reading a fresh live revision", async () => {
  const f = await open("antigravity", "acp-managed", true, {
    file: "with-text",
    scopedQueue: true,
  });
  await act(async () => f.ack.reject(new ApiError(409, "startup_failed", "not-dispatched")));
  await act(async () => f.history.resolve());
  const second = deferred<void>();
  const liveRead = f.holdLive();
  f.sends.mockImplementationOnce(() => second.promise);
  await f.clickWrite(retryButton(), 2);
  await act(async () => {
    second.reject(new ApiError(409, "stale_state", "not-dispatched"));
    await liveRead.started;
  });
  f.queueKinds.mockReturnValue({ image: true, files: false });
  await act(async () => liveRead.release());

  expect(f.sends).toHaveBeenCalledTimes(2);
  expect(f.input).toHaveValue(text);
  expect(removeFile("report.txt")).toBeVisible();
  expect(screen.getByText("This session cannot accept the selected attachments.")).toBeVisible();
});
