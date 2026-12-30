import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  REMOTE_ERROR_CODES,
  WebClient,
  type ConversationEventPage,
  type ConversationSessionSummary,
  type Live,
  type ResolvedHistoryReference,
  type SessionQueue,
  type SessionCapabilities,
} from "@agentkib/web-client";
import { useSessionController } from "@/features/conversation/web-session-controller";
import { useQueueReadBoundary } from "../../../../../packages/session-ui/src/conversation/sessions/queue-read-access";
import { nextQueueObservationOrder } from "../../../../../packages/session-ui/src/conversation/sessions/queue-read-order";
import {
  bindQueueAction,
  queueWriteAllowed,
  queueWriteGrant,
} from "../../../../../packages/session-ui/src/conversation/sessions/queue-write-grant";
import { useRetryableSessionAction } from "../../../../../packages/session-ui/src/conversation/sessions/use-retryable-session-action";
import { EmbeddedConversation } from "@/features/conversation/web-embedded-conversation";
import {
  publishSessionInvalidation,
  subscribeSessionInvalidation,
} from "@agentkib/conversation-state";
import { sessionDisplayState } from "@/features/conversation/web-session-display";
import {
  pendingScope,
  readPending,
  rememberPending,
  SessionDetailsDialog,
  SessionPlatformProvider,
} from "@agentkib/session-ui";
import { webSessionPlatform } from "@/features/conversation/session-platform";

vi.mock("../../../../../packages/session-ui/src/conversation/preferences/use-appearance", () => ({
  useAppearance: () => {},
}));
const streamFixture = vi.hoisted(() => ({ ready: true }));
vi.mock("../../../../../packages/session-ui/src/conversation/sessions/use-session-live", () => ({
  useSessionLive: ({
    selected,
    streamReady,
    refreshRequired,
    setControlReady,
  }: {
    selected: string;
    streamReady: { current: boolean };
    refreshRequired: { current: boolean };
    setControlReady: (ready: boolean) => void;
  }) => {
    useEffect(() => {
      streamReady.current = !!selected && streamFixture.ready;
      setControlReady(streamReady.current && !refreshRequired.current);
    }, [selected, streamReady, refreshRequired, setControlReady]);
  },
}));

const history: ConversationEventPage = { events: [], warnings: [] };
type Agent = "codex" | "claude-code" | "deepseek-harness";
const summary = (id: string, agent: Agent = "codex"): ConversationSessionSummary => ({
  id,
  agent,
  title: id,
  workspace_id: "workspace",
  availability: "readable",
  archived: false,
  sidechain: false,
});
const baseIdle = (sessionId: string, agent: Agent = "codex"): Live => ({
  sessionId,
  revision: 1,
  status: "idle",
  executionMode:
    agent === "codex"
      ? "codex-managed"
      : agent === "claude-code"
        ? "claude-managed"
        : "dsh-follower",
  sendEnabled: true,
  approvals: [],
  questions: [],
});
const baseOccupied = (sessionId: string, agent: "codex" | "claude-code" = "codex"): Live => ({
  ...baseIdle(sessionId, agent),
  status: "unsupported",
  sendEnabled: false,
  reason: agent === "codex" ? "codex-owner-busy" : "claude-owner-busy",
  ownershipReason: agent === "codex" ? "codex-owner-busy" : "claude-owner-busy",
});

function baseFixture(initial: Live, agent: Agent, client = new WebClient()) {
  const scope = pendingScope(client.origin, "device");
  const sessions = [summary("original", agent), summary("other", agent)];
  const liveById = new Map<string, Live>([["original", initial]]);
  vi.spyOn(client, "access").mockResolvedValue({
    status: "approved",
    protocolVersion: 2,
    csrfToken: "synthetic-test",
    bootId: "boot",
    experimentalEnabled: true,
    device: {
      id: "device",
      name: "Browser",
      send: true,
      approve: true,
      manage: true,
      accessMode: "full",
    },
  });
  vi.spyOn(client, "catalog").mockImplementation(async () => ({
    indexEnabled: true,
    sessions: [...sessions],
  }));
  const events = vi.spyOn(client, "events").mockResolvedValue(history);
  const live = vi
    .spyOn(client, "live")
    .mockImplementation(async (id) => liveById.get(id) ?? baseIdle(id, agent));
  vi.spyOn(client, "stream").mockImplementation(() => () => {});
  const receipt = vi
    .spyOn(client, "receipt")
    .mockImplementation(async (requestId) => ({ found: false, requestId }));
  vi.spyOn(client, "sessionCapabilities").mockImplementation(async (sessionId) => ({
    sessionId,
    executionMode:
      liveById.get(sessionId)?.executionMode ?? baseIdle(sessionId, agent).executionMode!,
    status: "idle",
    features: { fork: { available: true } },
  }));
  const request = vi.spyOn(client, "request").mockImplementation(async (path, body) => {
    if (path === "managed/action" && (body as { operation?: unknown })?.operation === "fork") {
      sessions.push(summary("forked", agent));
      return { accepted: true, sessionId: "forked" };
    }
    return { accepted: true };
  });
  return { client, scope, sessions, liveById, events, live, receipt, request };
}

async function open(host: ReturnType<typeof baseFixture>) {
  const view = renderHook(() => useSessionController({ client: host.client }));
  await act(async () => {});
  expect(view.result.current.sessions).toHaveLength(2);
  await act(async () => view.result.current.choose("original"));
  await act(async () => {});
  expect(view.result.current.capabilities?.features.fork?.available).toBe(true);
  return view;
}

it("refreshes the queue and clears the send preview as soon as the host queues the input", async () => {
  const host = baseFixture(baseIdle("original", "claude-code"), "claude-code");
  vi.mocked(host.client.access).mockResolvedValue({
    ...(await host.client.access()),
    sendQueueVersion: 1,
  });
  const { result } = await open(host);
  const invalidated = vi.fn();
  const stop = subscribeSessionInvalidation(host.client, invalidated);
  try {
    await act(async () => result.current.setMessage("Behind the waiting messages"));
    host.request.mockImplementationOnce(async (_path, input) => ({
      accepted: true,
      completed: false,
      status: "queued",
      queuedSubmission: {
        id: "queue-entry",
        status: "pending",
        clientUserMessageId: (input as { requestId: string }).requestId,
      },
    }));
    await act(async () => result.current.control("send"));
    expect(result.current.message).toBe("");
    expect(result.current.pendingSend).toBeUndefined();
    expect(result.current.notice).toBe("accepted");
    expect(readPending(host.scope)).toEqual([]);
    expect(invalidated).toHaveBeenCalledWith("original", ["queue"]);
    expect(host.request).toHaveBeenCalledExactlyOnceWith(
      "send",
      expect.objectContaining({ allowQueue: true }),
    );
  } finally {
    stop();
  }
});

it.each([undefined, 1] as const)(
  "handles the ordinary send acknowledgement with or without queue version %s",
  async (sendQueueVersion) => {
    const host = baseFixture(baseIdle("original"), "codex");
    vi.mocked(host.client.access).mockResolvedValue({
      ...(await host.client.access()),
      sendQueueVersion,
    });
    const { result } = await open(host);
    const invalidated = vi.fn();
    const stop = subscribeSessionInvalidation(host.client, invalidated);
    try {
      await act(async () => result.current.setMessage("Send normally"));
      host.request.mockResolvedValueOnce({ accepted: true });
      await act(async () => result.current.control("send"));
      expect(result.current.message).toBe("");
      expect(result.current.pendingSend).toBeUndefined();
      expect(result.current.notice).toBe("accepted");
      expect(readPending(host.scope)).toEqual([]);
      expect(invalidated).not.toHaveBeenCalledWith("original", ["queue"]);
      expect(host.request).toHaveBeenCalledTimes(1);
      const [path, body] = host.request.mock.calls[0]!;
      expect(path).toBe("send");
      if (sendQueueVersion) expect(body).toHaveProperty("allowQueue", true);
      else expect(body).not.toHaveProperty("allowQueue");
    } finally {
      stop();
    }
  },
);

function queuePage(id: string, sessionId = "original"): SessionQueue {
  return {
    sessionId,
    data: [
      { id, text: `Queued ${id}`, status: "pending", actions: { delete: { available: true } } },
    ],
  };
}

function deleteFromObservedQueue(client: WebClient, id: string) {
  const { result } = renderHook(() => useQueueReadBoundary({ client, selected: "original" }));
  const scope = result.current;
  const observation = queueWriteGrant(
    scope,
    "original",
    0,
    1,
    new AbortController().signal,
    queuePage(id),
  );
  return bindQueueAction("queue-delete", observation, { queuedSubmissionId: id });
}

it("binds archived discard to its granted row and excludes it from follow-up retries", async () => {
  const client = new WebClient();
  const { result } = renderHook(() => useQueueReadBoundary({ client, selected: "original" }));
  const deletable = { available: true };
  const grant = queueWriteGrant(result.current, "original", 0, 1, new AbortController().signal, {
    sessionId: "original",
    data: [
      {
        id: "archive",
        archived: true,
        status: "unknown",
        actions: { update: deletable, reorder: deletable, steer: deletable, delete: deletable },
      },
      { id: "foreign", archived: true, status: "unknown" },
      { id: "next", status: "pending" },
    ],
  });
  const allowed = (
    action: "queue-update" | "queue-delete" | "queue-reorder" | "queue-steer",
    fields: { queuedSubmissionId?: string; queuedSubmissionIds?: string[] },
  ) => queueWriteAllowed(action, bindQueueAction(action, grant, fields)!, "original", client);
  expect(allowed("queue-delete", { queuedSubmissionId: "archive" })).toBe(true);
  expect(allowed("queue-delete", { queuedSubmissionId: "foreign" })).toBe(false);
  expect(allowed("queue-update", { queuedSubmissionId: "archive" })).toBe(false);
  expect(allowed("queue-steer", { queuedSubmissionId: "archive" })).toBe(false);
  expect(allowed("queue-reorder", { queuedSubmissionIds: ["next", "archive"] })).toBe(false);
  expect(allowed("queue-reorder", { queuedSubmissionIds: ["next"] })).toBe(true);

  const { result: retry } = renderHook(() => useRetryableSessionAction());
  const recordRefusal = (queuedSubmissionId: string) =>
    retry.current[1].sync(true, {
      sessionId: "original",
      generation: 1,
      action: "queue-delete",
      fields: bindQueueAction("queue-delete", grant, { queuedSubmissionId })!,
    });
  const run = vi.fn();
  act(() => recordRefusal("archive"));
  expect(retry.current[0]).toBe(false);
  await retry.current[1].runCurrent("original", 1, run);
  expect(run).not.toHaveBeenCalled();
  act(() => recordRefusal("next"));
  expect(retry.current[0]).toBe(true);
  await retry.current[1].runCurrent("original", 1, run);
  expect(run).toHaveBeenCalledExactlyOnceWith(
    "queue-delete",
    { queuedSubmissionId: "next" },
    undefined,
  );
});

it("cannot revive an earlier queue read after another surface observes A → B → A", () => {
  const client = new WebClient();
  const { result } = renderHook(() => useQueueReadBoundary({ client, selected: "original" }));
  const scope = result.current;
  const read = (id: string, started: number) => {
    const grant = queueWriteGrant(
      scope,
      "original",
      0,
      started,
      new AbortController().signal,
      queuePage(id),
    );
    return bindQueueAction("queue-delete", grant, { queuedSubmissionId: id })!;
  };
  const allowed = (fields: ReturnType<typeof read>) =>
    queueWriteAllowed("queue-delete", fields, "original", client);
  const first = read("A", 1);
  expect(allowed(first)).toBe(true);
  const other = read("B", 3);
  expect(allowed(first)).toBe(false);
  expect(allowed(other)).toBe(true);
  const current = read("A", 4);
  const late = read("A", 2);
  expect(allowed(first)).toBe(false);
  expect(allowed(other)).toBe(false);
  expect(allowed(late)).toBe(false);
  expect(allowed(current)).toBe(true);
});

it.each(["stale_state", "queue_item_unavailable"])(
  "only offers retry of a refused removal for its original read (%s)",
  async (code) => {
    const host = baseFixture(baseIdle("original"), "codex");
    const { client, request } = host;
    const access = await client.access();
    vi.mocked(client.access).mockResolvedValue({
      ...access,
      device: { ...access.device!, advancedControl: true },
    });
    vi.mocked(client.sessionCapabilities).mockResolvedValue({
      sessionId: "original",
      status: "idle",
      executionMode: "codex-managed",
      features: {
        send: { available: true },
        "queue-list": { available: true },
        "queue-delete": { available: true },
      },
    });
    const writeIds: string[] = [];
    request.mockImplementation(async (path, body) => {
      if (path === "managed/action") {
        writeIds.push((body as { queuedSubmissionId: string }).queuedSubmissionId);
        throw new ApiError(409, code, "not-dispatched");
      }
      throw new Error(`Unexpected fixture request ${path}`);
    });
    let finish!: (page: SessionQueue) => void;
    const refreshed = new Promise<SessionQueue>((resolve) => {
      finish = resolve;
    });
    const read = vi
      .spyOn(client, "sessionQueue")
      .mockResolvedValueOnce(queuePage("A"))
      .mockReturnValue(refreshed);
    await act(async () => {
      render(
        <EmbeddedConversation
          client={client}
          locale="zh-CN"
          sessionId="original"
          onSessionChange={vi.fn()}
        />,
      );
    });
    const remove = screen.getByRole("button", { name: "移除" });
    await act(async () => fireEvent.click(remove));
    const retry = screen.getByRole("button", { name: "重试" });
    expect(writeIds).toEqual(["A"]);
    await act(async () => fireEvent.click(retry));
    expect(writeIds).toEqual(["A", "A"]);
    const latestRetry = screen.getByRole("button", { name: "重试" });
    act(() => {
      publishSessionInvalidation(client, "original", ["queue"]);
      fireEvent.click(latestRetry);
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(writeIds).toEqual(["A", "A"]);
    await act(async () => finish(queuePage("B")));
    expect(screen.getByText("Queued B")).toBeVisible();
    expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "移除" })));
    expect(writeIds).toEqual(["A", "A", "B"]);
  },
);

it("keeps the LAN operations queue locked on the invalidation tick and after a mismatched reply", async () => {
  const host = baseFixture(
    baseIdle("original"),
    "codex",
    new WebClient(vi.fn().mockRejectedValue(new Error("No external fixture requests")), {
      type: "lan-http",
      origin: "http://192.168.1.20:1422",
    }),
  );
  const { client, request } = host;
  const access = await client.access();
  vi.mocked(client.access).mockResolvedValue({
    ...access,
    device: { ...access.device!, accessMode: undefined, advancedControl: false },
  });
  host.events.mockResolvedValue({
    warnings: [],
    events: [
      {
        id: "fixture-turn",
        kind: "agent-message",
        content: "LAN queue fixture",
        attachment_count: 0,
        truncated: false,
      },
    ],
  });
  vi.mocked(client.sessionCapabilities).mockResolvedValue({
    sessionId: "original",
    status: "idle",
    executionMode: "codex-managed",
    features: { "queue-list": { available: true }, "queue-delete": { available: true } },
  });
  let finishWrong!: (page: SessionQueue) => void;
  const wrong = new Promise<SessionQueue>((resolve) => {
    finishWrong = resolve;
  });
  let finishFresh!: (page: SessionQueue) => void;
  const fresh = new Promise<SessionQueue>((resolve) => {
    finishFresh = resolve;
  });
  const read = vi
    .spyOn(client, "sessionQueue")
    .mockResolvedValueOnce(queuePage("A"))
    .mockReturnValueOnce(wrong)
    .mockReturnValue(fresh);
  const writeIds: string[] = [];
  request.mockImplementation(async (path, body) => {
    if (path === "codex/queue-delete") {
      writeIds.push((body as { queuedSubmissionId: string }).queuedSubmissionId);
      throw new ApiError(409, "queue_item_unavailable", "not-dispatched");
    }
    throw new Error(`Unexpected fixture request ${path}`);
  });
  await act(async () => {
    render(
      <EmbeddedConversation
        client={client}
        locale="zh-CN"
        sessionId="original"
        onSessionChange={vi.fn()}
      />,
    );
  });
  expect(screen.getByText("LAN queue fixture")).toBeVisible();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "会话操作" })));
  const removeA = screen.getByRole("button", { name: "移除" });
  expect(removeA).toBeEnabled();
  act(() => {
    publishSessionInvalidation(client, "original", ["queue"]);
    fireEvent.click(removeA);
  });
  expect(read).toHaveBeenCalledTimes(2);
  expect(writeIds).toEqual([]);
  await act(async () => finishWrong(queuePage("Foreign", "other")));
  expect(screen.queryByText("Queued Foreign")).not.toBeInTheDocument();
  expect(removeA).toBeDisabled();
  fireEvent.click(removeA);
  expect(writeIds).toEqual([]);
  act(() => publishSessionInvalidation(client, "original", ["queue"]));
  await act(async () => finishFresh(queuePage("B")));
  expect(screen.getByText("Queued B")).toBeVisible();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "移除" })));
  expect(writeIds).toEqual(["B"]);
});

async function withAdvancedQueueAccess(host: ReturnType<typeof baseFixture>) {
  const access = await host.client.access();
  vi.mocked(host.client.access).mockResolvedValue({
    ...access,
    device: { ...access.device!, advancedControl: true },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function removalWrites(request: ReturnType<typeof baseFixture>["request"]) {
  return request.mock.calls.flatMap(([path, body]) =>
    path === "managed/action" || path === "codex/queue-delete"
      ? [(body as { queuedSubmissionId: string }).queuedSubmissionId]
      : [],
  );
}

it.each(["queue", "receipts", "no invalidation"] as const)(
  "rechecks a removal after its in-flight capability read (%s)",
  async (domain) => {
    const host = baseFixture(baseIdle("original"), "codex");
    const { client, request } = host;
    await withAdvancedQueueAccess(host);
    const capability = {
      sessionId: "original",
      status: "idle",
      executionMode: "codex-managed",
      features: { "queue-list": { available: true }, "queue-delete": { available: true } },
    } as const;
    const capabilities = vi.mocked(client.sessionCapabilities).mockResolvedValue(capability);
    const reads = vi
      .spyOn(client, "sessionQueue")
      .mockResolvedValueOnce(queuePage("A"))
      .mockResolvedValue(queuePage("B"));
    await act(async () => {
      render(
        <EmbeddedConversation
          client={client}
          locale="zh-CN"
          sessionId="original"
          onSessionChange={vi.fn()}
        />,
      );
    });
    expect(screen.getByText("Queued A")).toBeVisible();
    const verifying = deferred<void>();
    const verified = deferred<typeof capability>();
    capabilities.mockImplementationOnce(() => {
      verifying.resolve();
      return verified.promise;
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "移除" }));
      await verifying.promise;
    });
    expect(removalWrites(request)).toEqual([]);
    if (domain !== "no invalidation") {
      await act(async () => publishSessionInvalidation(client, "original", [domain]));
      expect(reads).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Queued B")).toBeVisible();
      expect(screen.queryByText("Queued A")).not.toBeInTheDocument();
    }
    await act(async () => {
      verified.resolve(capability);
      await verified.promise;
    });
    expect(removalWrites(request)).toEqual(domain === "no invalidation" ? ["A"] : []);
  },
);

it.each(["preflight refusal", "stale_state", "queue_item_unavailable"] as const)(
  "requires a fresh follower list after capabilities recover from %s",
  async (firstFailure) => {
    const state: Live = {
      ...baseIdle("original"),
      revision: 4,
      executionMode: "codex-follower",
      executionLocation: "external",
      runtimeBootId: "runtime",
      connectionGeneration: "follower-connection",
    };
    const host = baseFixture(state, "codex");
    const { client, request } = host;
    await withAdvancedQueueAccess(host);
    const available = { available: true };
    const refused = { available: false, reason: "follower-operation-unverified" };
    const projection = {
      sessionId: state.sessionId,
      status: state.status,
      executionMode: state.executionMode!,
      runtimeBootId: state.runtimeBootId,
      features: { "queue-list": available, "queue-delete": available },
    };
    let feature = available;
    const capabilities = vi.mocked(client.sessionCapabilities).mockImplementation(async () => ({
      ...projection,
      features: { "queue-list": feature, "queue-delete": feature },
    }));
    const read = vi
      .spyOn(client, "sessionQueue")
      .mockResolvedValueOnce(queuePage("A"))
      .mockResolvedValue(queuePage("B"));
    request.mockImplementation(async (path, body) => {
      if (
        (path === "managed/action" || path === "codex/queue-delete") &&
        (body as { queuedSubmissionId?: string }).queuedSubmissionId === "A"
      )
        throw new ApiError(
          409,
          firstFailure === "queue_item_unavailable" ? firstFailure : "stale_state",
          "not-dispatched",
        );
      return { accepted: true };
    });
    await act(async () => {
      render(
        <EmbeddedConversation
          client={client}
          locale="zh-CN"
          sessionId="original"
          onSessionChange={vi.fn()}
        />,
      );
    });
    const open = () =>
      act(async () => fireEvent.click(screen.getByRole("button", { name: "会话操作" })));
    await open();
    expect(screen.getByText("Queued A")).toBeVisible();
    if (firstFailure === "preflight refusal") feature = refused;
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "移除" })));
    const firstWrites = firstFailure === "preflight refusal" ? [] : ["A"];
    expect(removalWrites(request)).toEqual(firstWrites);
    await act(async () => fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    const notify = () =>
      act(async () =>
        publishSessionInvalidation(client, "original", ["capabilities", "ownership"]),
      );
    const previousReads = capabilities.mock.calls.length;
    if (firstFailure !== "preflight refusal") {
      feature = refused;
      await notify();
      expect(capabilities).toHaveBeenCalledTimes(previousReads + 1);
    }
    feature = available;
    const readsWhileClosed = capabilities.mock.calls.length;
    await notify();
    expect(capabilities).toHaveBeenCalledTimes(readsWhileClosed + 1);
    expect(read).toHaveBeenCalledTimes(1);
    const staleRetry = screen.queryByRole("button", { name: "重试" });
    if (staleRetry) await act(async () => fireEvent.click(staleRetry));
    expect(removalWrites(request)).toEqual(firstWrites);

    await open();
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Queued B")).toBeVisible();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "移除" })));
    expect(removalWrites(request)).toEqual([...firstWrites, "B"]);
  },
);

it.each([
  {
    title: "workspace refusal during preflight",
    error: new ApiError(403, "workspace_not_authorized"),
    moment: "preflight",
  },
  {
    title: "workspace refusal after closing",
    error: new ApiError(403, "workspace_not_authorized"),
    moment: "closed",
  },
  {
    title: "permission denied",
    error: new ApiError(403, "permission_denied"),
    moment: "preflight",
  },
  { title: "pairing ended", error: new ApiError(401, "access_ended"), moment: "preflight" },
  { title: "access changed", error: new ApiError(409, "access_changed"), moment: "preflight" },
  {
    title: "native home changed",
    error: new ApiError(409, "stale_state", undefined, REMOTE_ERROR_CODES.codexHomeChanged),
    moment: "preflight",
  },
  {
    title: "a future capability refusal",
    error: new ApiError(409, "new-precondition"),
    moment: "preflight",
  },
  {
    title: "structured list refusal without a reason",
    error: undefined,
    moment: "structured",
  },
  {
    title: "unverifiable capability response",
    error: undefined,
    moment: "malformed",
  },
  {
    title: "control refusal",
    error: new ApiError(403, "workspace_not_authorized", "not-dispatched"),
    moment: "dispatch",
  },
  {
    title: "temporary preflight error",
    error: new ApiError(500, "request_failed"),
    moment: "transient",
  },
] as const)("$title requires current list evidence", async ({ error, moment }) => {
  const host = baseFixture(
    {
      ...baseIdle("original"),
      revision: 4,
      executionMode: "codex-follower",
      executionLocation: "external",
    },
    "codex",
  );
  const { client, request } = host;
  await withAdvancedQueueAccess(host);
  let fail = false;
  const capabilities = vi.mocked(client.sessionCapabilities).mockImplementation(async () => {
    if (fail && error) throw error;
    if (fail && moment === "malformed") return null as unknown as SessionCapabilities;
    return {
      sessionId: "original",
      status: "idle",
      executionMode: "codex-follower",
      features: {
        "queue-list": { available: !fail },
        "queue-delete": { available: true },
        "queue-update": { available: false, reason: "follower-operation-unverified" },
      },
    };
  });
  const read = vi
    .spyOn(client, "sessionQueue")
    .mockResolvedValueOnce(queuePage("A"))
    .mockResolvedValue(queuePage("B"));
  request.mockImplementation(async (path, body) => {
    if (
      path === "managed/action" &&
      (body as { queuedSubmissionId?: string }).queuedSubmissionId === "A"
    )
      throw moment === "dispatch" ? error : new ApiError(409, "stale_state", "not-dispatched");
    return { accepted: true };
  });
  const renderSession = (refreshRevision?: number) => (
    <EmbeddedConversation
      client={client}
      locale="zh-CN"
      sessionId="original"
      refreshRevision={refreshRevision}
      onSessionChange={vi.fn()}
    />
  );
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(renderSession());
  });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "会话操作" })));
  expect(screen.getByText("Queued A")).toBeVisible();
  fail = moment !== "closed" && moment !== "dispatch";
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "移除" })));
  const firstWrites = moment === "closed" || moment === "dispatch" ? ["A"] : [];
  expect(removalWrites(request)).toEqual(firstWrites);
  await act(async () => fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" }));

  let revision = 0;
  const refresh = async () => {
    const previous = capabilities.mock.calls.length;
    await act(async () => view.rerender(renderSession(++revision)));
    expect(capabilities).toHaveBeenCalledTimes(previous + 1);
  };
  if (moment === "closed") {
    fail = true;
    await refresh();
  }
  fail = false;
  await refresh();
  expect(read).toHaveBeenCalledTimes(1);
  const retry = screen.queryByRole("button", { name: "重试" });
  if (retry) await act(async () => fireEvent.click(retry));
  const expected = moment === "transient" ? ["A"] : firstWrites;
  expect(removalWrites(request)).toEqual(expected);

  await act(async () => fireEvent.click(screen.getByRole("button", { name: "会话操作" })));
  expect(screen.getByText("Queued B")).toBeVisible();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "移除" })));
  expect(removalWrites(request)).toEqual([...expected, "B"]);
});

it.each(["queue", "receipts", "capabilities", "ownership", "settings", "catalog", "future-domain"])(
  "revokes both issued and in-flight list evidence on a %s invalidation",
  (domain) => {
    const client = new WebClient();
    const { result } = renderHook(() => useQueueReadBoundary({ client, selected: "original" }));
    const scope = result.current;
    const confirm = (id: string, started: number) =>
      bindQueueAction(
        "queue-delete",
        queueWriteGrant(scope, "original", 0, started, new AbortController().signal, queuePage(id)),
        { queuedSubmissionId: id },
      )!;
    const allowed = (fields: ReturnType<typeof confirm>) =>
      queueWriteAllowed("queue-delete", fields, "original", client);
    const original = confirm("A", nextQueueObservationOrder());
    const inFlight = nextQueueObservationOrder();
    expect(allowed(original)).toBe(true);
    act(() => publishSessionInvalidation(client, "other", [domain]));
    expect(allowed(original)).toBe(true);
    act(() => publishSessionInvalidation(client, "original", [domain]));
    expect(allowed(original)).toBe(false);
    expect(allowed(confirm("A", inFlight))).toBe(false);
    const fresh = confirm("B", nextQueueObservationOrder());
    expect(allowed(original)).toBe(false);
    expect(allowed(fresh)).toBe(true);
  },
);

it("dispatches locked queue deletion while an earlier write is still being reconciled", async () => {
  streamFixture.ready = false;
  const live: Live = {
    ...baseIdle("original", "claude-code"),
    status: "outcome-unknown",
    sendEnabled: false,
  };
  const host = baseFixture(live, "claude-code");
  const access = await host.client.access();
  vi.mocked(host.client.access).mockResolvedValue({
    ...access,
    device: { ...access.device!, advancedControl: true },
  });
  const requestId = crypto.randomUUID();
  rememberPending(host.scope, { requestId, sessionId: "original", kind: "release" });
  vi.mocked(host.client.sessionCapabilities).mockResolvedValue({
    sessionId: "original",
    executionMode: "claude-managed",
    status: "outcome-unknown",
    features: { fork: { available: true }, "queue-delete": { available: true } },
  });
  const { result } = await open(host);
  expect(result.current.controlReady).toBe(false);

  await act(async () =>
    result.current.runSessionAction("queue-delete", { queuedSubmissionId: "pending-item" }),
  );
  expect(host.request).not.toHaveBeenCalled();
  const observed = deleteFromObservedQueue(host.client, "pending-item");
  await act(async () => result.current.runSessionAction("queue-delete", observed));
  expect(host.request).toHaveBeenCalledExactlyOnceWith(
    "managed/action",
    expect.objectContaining({
      agent: "claude-code",
      operation: "queue-delete",
      sessionId: "original",
      queuedSubmissionId: "pending-item",
      expectedRevision: live.revision,
    }),
  );
  expect(readPending(host.scope)).toEqual([expect.objectContaining({ requestId })]);
});

it.each(["accepted", "refused", "interrupted-upload", "attachment-grant-revoked"] as const)(
  "moves a locked draft only after a confirmed fork (%s)",
  async (outcome) => {
    const host = baseFixture(baseIdle("original", "claude-code"), "claude-code");
    const access = await host.client.access();
    vi.mocked(host.client.access).mockResolvedValue({
      ...access,
      device: { ...access.device!, attachments: true },
    });
    let interrupted: AbortSignal | undefined;
    const upload = vi
      .spyOn(host.client, "uploadAttachment")
      .mockImplementation(async (id, file, _progress, signal) => {
        if (outcome === "interrupted-upload" && id === "forked" && signal && !interrupted) {
          interrupted = signal;
          await new Promise<void>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
          );
        }
        return {
          id: `${id}-${file.name}`,
          name: file.name,
          mime: file.type,
          size: file.size,
          version: "1",
        };
      });
    const capabilities = vi.mocked(host.client.sessionCapabilities);
    const readCapabilities = capabilities.getMockImplementation()!;
    capabilities.mockImplementation(async (id, agent, signal) => {
      const caps = await readCapabilities(id, agent, signal);
      const locked = host.liveById.get(id)?.status === "outcome-unknown";
      return {
        ...caps,
        features: {
          ...caps.features,
          attachments: { available: true },
          "writer-cleanup-restart": { available: locked },
          "recovery-fork": { available: locked },
        },
      };
    });
    if (outcome === "refused")
      host.request.mockRejectedValueOnce(new ApiError(403, "permission_denied", "not-dispatched"));
    if (outcome === "accepted") {
      const request = host.request.getMockImplementation()!;
      host.request.mockImplementation(async (path, body) => {
        if (path === "attachments/delete") throw new ApiError(409, "attachment_in_use");
        return request(path, body);
      });
    }
    const onSessionChange = vi.fn();
    const conversation = (sessionId: string, refreshRevision = 0) => (
      <EmbeddedConversation
        client={host.client}
        locale="en-US"
        sessionId={sessionId}
        refreshRevision={refreshRevision}
        onSessionChange={onSessionChange}
      />
    );
    const view = render(conversation("original"));
    const editor = await screen.findByPlaceholderText("Continue this session…");
    await waitFor(() => expect(screen.getByLabelText("Add attachments")).toBeEnabled());
    fireEvent.change(editor, { target: { value: "  Unsent text  " } });
    const file = new File(["draft contents"], "draft.txt", { type: "text/plain" });
    fireEvent.paste(editor, { clipboardData: { files: [file] } });
    await waitFor(() =>
      expect(upload).toHaveBeenCalledWith(
        "original",
        file,
        expect.any(Function),
        expect.any(AbortSignal),
      ),
    );
    if (outcome === "attachment-grant-revoked") {
      vi.mocked(host.client.access).mockResolvedValue({
        ...access,
        device: { ...access.device!, attachments: false },
      });
      view.rerender(conversation("original", 1));
      await waitFor(() => expect(screen.getByLabelText("Add attachments")).toBeDisabled());
    }
    host.liveById.set("original", {
      ...baseIdle("original", "claude-code"),
      status: "outcome-unknown",
      sendEnabled: false,
    });
    view.rerender(conversation("original", 2));
    fireEvent.click(await screen.findByRole("button", { name: "Fork session" }));
    await waitFor(() =>
      expect(host.request).toHaveBeenCalledWith(
        "managed/action",
        expect.objectContaining({ operation: "fork" }),
      ),
    );
    if (outcome === "refused") {
      fireEvent.click(await screen.findByRole("button", { name: "Draft saved" }));
      const draft = screen.getByRole("dialog", { name: "Draft saved" });
      expect(draft).toHaveTextContent("Unsent text");
      expect(draft).toHaveTextContent("draft.txt");
      expect(upload).toHaveBeenCalledTimes(1);
      expect(host.request.mock.calls.map(([path]) => path)).toEqual(["managed/action"]);
      return;
    }
    await waitFor(() => expect(onSessionChange).toHaveBeenCalledWith("forked"));
    expect(await screen.findByPlaceholderText("Continue this session…")).toHaveValue(
      "  Unsent text  ",
    );
    if (outcome === "attachment-grant-revoked") {
      expect(screen.queryByRole("button", { name: "Remove attachment: draft.txt" })).toBeNull();
      view.rerender(conversation("forked", 2));
      host.liveById.set("original", baseIdle("original", "claude-code"));
      view.rerender(conversation("original", 3));
      await waitFor(() => {
        expect(screen.getByPlaceholderText("Continue this session…")).toHaveValue("");
        expect(screen.getByRole("button", { name: "Remove attachment: draft.txt" })).toBeVisible();
      });
      fireEvent.change(screen.getByPlaceholderText("Continue this session…"), {
        target: { value: "Another draft" },
      });
      expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
      expect(upload).toHaveBeenCalledTimes(1);
      expect(host.request.mock.calls.map(([path]) => path)).toEqual(["managed/action"]);
      return;
    }
    await waitFor(() =>
      expect(upload).toHaveBeenCalledWith(
        "forked",
        file,
        expect.any(Function),
        expect.any(AbortSignal),
      ),
    );
    expect(await screen.findByPlaceholderText("Continue this session…")).toHaveValue(
      "  Unsent text  ",
    );
    view.rerender(conversation("forked", 1));
    if (outcome === "accepted") {
      const branchEditor = await screen.findByPlaceholderText("Continue this session…");
      await waitFor(() => expect(screen.getByLabelText("Add attachments")).toBeEnabled());
      const ordinary = new File(["new contents"], "added-in-fork.txt", { type: "text/plain" });
      fireEvent.paste(branchEditor, { clipboardData: { files: [ordinary] } });
      expect(
        await screen.findByRole("button", { name: "Remove attachment: added-in-fork.txt" }),
      ).toBeVisible();
    }
    view.rerender(conversation("original", 1));
    await screen.findByText("Writes locked · Restart computer");
    view.rerender(conversation("forked", 1));
    await waitFor(() => {
      const branchEditor = screen.getByPlaceholderText("Continue this session…");
      expect(branchEditor).toBeVisible();
      expect(branchEditor).toHaveValue("  Unsent text  ");
    });
    expect(
      await screen.findByRole("button", { name: "Remove attachment: draft.txt" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Remove attachment: added-in-fork.txt" }),
    ).not.toBeInTheDocument();
    if (outcome === "interrupted-upload") expect(interrupted?.aborted).toBe(true);
    await waitFor(() =>
      expect(upload.mock.calls.map(([id, file]) => [id, file.name])).toEqual([
        ["original", "draft.txt"],
        ["forked", "draft.txt"],
        ["forked", outcome === "accepted" ? "added-in-fork.txt" : "draft.txt"],
      ]),
    );
    expect(host.request.mock.calls.map(([path]) => path)).toEqual([
      "managed/action",
      "attachments/delete",
    ]);
    expect(host.request).toHaveBeenCalledWith("attachments/delete", {
      sessionId: "original",
      attachmentId: "original-draft.txt",
      version: "1",
    });
  },
);

describe("stable capability observation", () => {
  it.each(["fork", "settings", "rename"] as const)(
    "checks current host capabilities before %s after the display read has settled",
    async (action) => {
      const host = baseFixture(baseIdle("original"), "codex");
      const capabilities = (available: boolean) => ({
        sessionId: "original",
        status: "idle",
        executionMode: "codex-managed",
        features: {
          fork: { available, reason: available ? undefined : "permission_denied" },
          settings: { available, reason: available ? undefined : "permission_denied" },
          rename: { available, reason: available ? undefined : "permission_denied" },
        },
      });
      vi.mocked(host.client.sessionCapabilities).mockResolvedValue(capabilities(true));
      const { result } = await open(host);
      const reads = vi.mocked(host.client.sessionCapabilities).mock.calls.length;
      vi.mocked(host.client.sessionCapabilities).mockResolvedValue(capabilities(false));
      const fields = action === "settings" ? { mode: "plan" as const } : { name: "new name" };
      await act(async () => result.current.runSessionAction(action, fields));
      expect(host.request).not.toHaveBeenCalled();
      expect(host.client.sessionCapabilities).toHaveBeenCalledTimes(reads + 1);
      if (action === "settings") {
        expect(result.current.settingsNotice).toMatchObject({
          target: "permissions",
          status: "notDispatched",
          reason: "permission_denied",
        });
        expect(result.current.notice).toBeUndefined();
      } else expect(result.current.notice).toBe("notDispatched");
      expect(result.current.settingsChangedHere).toBe(false);
    },
  );

  it.each([true, false])(
    "preserves a prior unknown receipt when attachment recheck allows sending: %s",
    async (available) => {
      const host = baseFixture(baseIdle("original"), "codex");
      const caps = (sessionId: string, attachments = true) => ({
        sessionId,
        status: "idle",
        executionMode: "codex-managed",
        features: { fork: { available: true }, attachments: { available: attachments } },
      });
      vi.mocked(host.client.sessionCapabilities).mockImplementation(async (id) => caps(id));
      const access = await host.client.access();
      vi.mocked(host.client.access).mockResolvedValue({
        ...access,
        device: { ...access.device!, attachments: true },
      });
      const { result } = await open(host);
      await act(async () => result.current.setMessage("with an attachment"));
      let finish!: (value: ReturnType<typeof caps>) => void;
      vi.mocked(host.client.sessionCapabilities).mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      await act(async () => result.current.refresh(true));
      let sending!: Promise<unknown>;
      act(() => {
        sending = result.current.control("send", undefined, undefined, undefined, undefined, {
          attachmentIds: ["synthetic-file"],
        });
      });
      const requestId = crypto.randomUUID();
      rememberPending(host.scope, { requestId, sessionId: "original", kind: "send" });
      host.receipt.mockResolvedValue({
        found: true,
        requestId,
        sessionId: "original",
        operation: "send",
        status: "unknown",
        completionObserved: false,
      });
      await act(async () => result.current.refresh());
      await act(async () => finish(caps("original", available)));
      await sending;
      if (available) {
        expect(result.current.notice).toBe("accepted");
        expect(host.request).toHaveBeenCalledExactlyOnceWith(
          "send",
          expect.objectContaining({
            text: "with an attachment",
            attachmentIds: ["synthetic-file"],
          }),
        );
        expect(host.request.mock.calls[0]?.[1]).not.toMatchObject({ requestId });
      } else {
        expect(result.current.notice).toBe("notDispatched");
        expect(result.current.message).toBe("with an attachment");
        expect(host.request).not.toHaveBeenCalled();
      }
      expect(readPending(host.scope)).toEqual([
        expect.objectContaining({ requestId, kind: "send" }),
      ]);
    },
  );

  it("retains the old send receipt and lets an authorized fork proceed while the native owner is busy", async () => {
    const host = baseFixture(baseOccupied("original"), "codex");
    const { result } = await open(host);
    let finish!: (value: Awaited<ReturnType<WebClient["sessionCapabilities"]>>) => void;
    vi.mocked(host.client.sessionCapabilities).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await act(async () => result.current.refresh(true));
    let forking!: Promise<string | undefined>;
    act(() => {
      forking = result.current.forkContinuation();
    });
    const requestId = crypto.randomUUID();
    host.receipt.mockResolvedValue({
      found: true,
      requestId,
      sessionId: "original",
      operation: "send",
      status: "unknown",
      completionObserved: false,
    });
    await act(async () => {
      rememberPending(host.scope, { requestId, sessionId: "original", kind: "send" });
      publishSessionInvalidation(host.client, "original", ["receipts"]);
    });
    expect(result.current.selectedOutcomes).toEqual([
      expect.objectContaining({ requestId, kind: "send" }),
    ]);
    expect(result.current.blocksOutcome("send")).toBe(false);
    expect(result.current.canSend).toBe(false);
    expect(result.current.blocksOutcome("fork")).toBe(false);
    await act(async () =>
      finish({
        sessionId: "original",
        status: "idle",
        executionMode: "codex-managed",
        features: { fork: { available: true } },
      }),
    );
    await expect(forking).resolves.toBe("forked");
    expect(result.current.selected).toBe("forked");
    expect(result.current.actionUnavailableReason).toBeUndefined();
    expect(host.request).toHaveBeenCalledExactlyOnceWith(
      "managed/action",
      expect.objectContaining({ operation: "fork", sessionId: "original" }),
    );
    expect(readPending(host.scope)).toEqual([expect.objectContaining({ requestId, kind: "send" })]);
  });

  it.each(["selection", "boot"] as const)(
    "discards a late capability read after %s changes",
    async (change) => {
      const host = baseFixture(baseOccupied("original"), "codex");
      const { result } = await open(host);
      let finish!: (value: Awaited<ReturnType<WebClient["sessionCapabilities"]>>) => void;
      vi.mocked(host.client.sessionCapabilities).mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      await act(async () => result.current.refresh(true));
      if (change === "selection") await act(async () => result.current.choose("other"));
      else {
        const access = await host.client.access();
        vi.mocked(host.client.access).mockResolvedValue({ ...access, bootId: "replacement-boot" });
        await act(async () => result.current.refresh());
      }
      await act(async () =>
        finish({
          sessionId: "original",
          status: "idle",
          executionMode: "codex-managed",
          features: { fork: { available: true } },
        }),
      );
      expect(result.current.capabilities?.sessionId).not.toBe("original");
      expect(result.current.settingsChangedHere).toBe(false);
      expect(host.request).not.toHaveBeenCalled();
    },
  );

  it("follows host fork capability instead of client-blocking when the native outcome is unknown", async () => {
    const host = baseFixture(
      {
        ...baseOccupied("original"),
        status: "outcome-unknown",
        reason: "control-outcome-unconfirmed",
      },
      "codex",
    );
    const { result } = await open(host);
    // U118: Unknown outcome never artificially blocks host-advertised capabilities on the client.
    expect(result.current.forkCheckAvailable).toBe(true);
  });

  it("keeps a terminal follower's read-only presentation through a turn boundary", async () => {
    const initial: Live = {
      ...baseIdle("original", "claude-code"),
      executionMode: "claude-follower",
      executionLocation: "terminal",
      sendEnabled: false,
      terminalSend: false,
    };
    const host = baseFixture(initial, "claude-code");
    const { result } = await open(host);
    let finish!: (value: Awaited<ReturnType<WebClient["sessionCapabilities"]>>) => void;
    vi.mocked(host.client.sessionCapabilities).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    host.liveById.set("original", { ...initial, status: "running", turnId: "native-turn" });
    await act(async () => result.current.refresh());
    expect(sessionDisplayState(result.current).continuation).toBe("terminal-watch");
    expect(result.current.canSend).toBe(false);
    await act(async () =>
      finish({
        sessionId: "original",
        status: "running",
        executionMode: "claude-follower",
        features: { fork: { available: true } },
      }),
    );
  });

  it("scopes actual settings intent to this page binding", async () => {
    const host = baseFixture(baseIdle("original"), "codex");
    vi.mocked(host.client.sessionCapabilities).mockImplementation(async (sessionId) => ({
      sessionId,
      status: "idle",
      executionMode: "codex-managed",
      features: { settings: { available: true }, fork: { available: true } },
    }));
    const { result } = await open(host);
    expect(result.current.settingsChangedHere).toBe(false);
    await act(async () => result.current.runSessionAction("settings", { effort: "low" }));
    expect(result.current.settingsChangedHere).toBe(true);
    await act(async () => result.current.choose("other"));
    expect(result.current.settingsChangedHere).toBe(false);
    await act(async () => result.current.choose("original"));
    expect(result.current.settingsChangedHere).toBe(false);
  });
  it("keeps the fork check entry during occupancy polling and waits for that read", async () => {
    const host = baseFixture(baseOccupied("original"), "codex");
    const { result } = await open(host);
    let finish!: (value: Live) => void;
    host.live.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    let checking!: Promise<void>;
    act(() => {
      checking = result.current.checkContinuation();
    });
    await act(async () => {});
    expect(result.current.forkCheckAvailable).toBe(true);
    let forking!: Promise<string | undefined>;
    act(() => {
      forking = result.current.forkContinuation();
    });
    expect(host.request).not.toHaveBeenCalled();
    await act(async () => finish(baseOccupied("original")));
    await act(async () => {
      await checking;
      await forking;
    });
    expect(host.request).toHaveBeenCalledOnce();
  });

  it("renders a visible related session title without showing unresolved IDs in details", async () => {
    const host = baseFixture(baseIdle("original"), "codex");
    host.sessions[0] = {
      ...host.sessions[0]!,
      forked_from_session_id: "private-parent",
      spawned_by_session_id: "other",
    };
    host.sessions[1] = { ...host.sessions[1]!, title: "Visible source" };
    const { result } = await open(host);
    const details = () => (
      <SessionPlatformProvider platform={webSessionPlatform}>
        <SessionDetailsDialog
          session={result.current}
          onClose={vi.fn()}
          agentName={() => "Codex"}
        />
      </SessionPlatformProvider>
    );
    const { rerender } = render(details());
    expect(screen.getByText("Visible source")).toBeTruthy();
    expect(screen.queryByText("private-parent")).toBeNull();

    host.sessions.pop();
    await act(async () => publishSessionInvalidation(host.client, "other", ["catalog"]));
    rerender(details());
    expect(screen.queryByText("Visible source")).toBeNull();
    expect(screen.queryByText("other")).toBeNull();
  });

  it("refreshes list metadata after a different session's catalog invalidation", async () => {
    const host = baseFixture(baseIdle("original"), "codex");
    const { result } = await open(host);
    host.sessions[1] = {
      ...host.sessions[1],
      title: "Newest native turn",
      updated_at: "2026-10-20T03:00:00Z",
    };
    await act(async () => publishSessionInvalidation(host.client, "other", ["catalog"]));
    expect(result.current.sessions.find((item) => item.id === "other")?.title).toBe(
      "Newest native turn",
    );
  });

  it("retains the current binding while a read is pending and waits before forking", async () => {
    const host = baseFixture(baseOccupied("original"), "codex");
    const { result } = await open(host);
    let finish!: (value: Awaited<ReturnType<WebClient["sessionCapabilities"]>>) => void;
    vi.mocked(host.client.sessionCapabilities).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await act(async () => result.current.refresh(true));
    expect(result.current.capabilities?.features.fork?.available).toBe(true);
    let task!: Promise<string | undefined>;
    act(() => {
      task = result.current.forkContinuation();
    });
    expect(host.request).not.toHaveBeenCalled();
    await act(async () =>
      finish({
        sessionId: "original",
        status: "idle",
        executionMode: "codex-managed",
        features: { fork: { available: false, reason: "permission_denied" } },
      }),
    );
    await task;
    expect(host.request).not.toHaveBeenCalled();
    expect(result.current.notice).toBe("notDispatched");
  });

  it("does not restore an old binding or dispatch after permission revocation", async () => {
    const host = baseFixture(baseOccupied("original"), "codex");
    const { result } = await open(host);
    let finish!: (value: Awaited<ReturnType<WebClient["sessionCapabilities"]>>) => void;
    vi.mocked(host.client.sessionCapabilities).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await act(async () => result.current.refresh(true));
    vi.mocked(host.client.sessionCapabilities).mockResolvedValue({
      sessionId: "original",
      status: "idle",
      executionMode: "codex-managed",
      features: { fork: { available: false, reason: "permission_denied" } },
    });
    const granted = await host.client.access();
    vi.mocked(host.client.access).mockResolvedValue({
      ...granted,
      device: { ...granted.device!, manage: false },
    });
    await act(async () => result.current.refresh());
    await act(async () =>
      finish({
        sessionId: "original",
        status: "idle",
        executionMode: "codex-managed",
        features: { fork: { available: true } },
      }),
    );
    expect(result.current.capabilities?.features.fork?.available).toBe(false);
    await act(async () => result.current.forkContinuation());
    expect(host.request).not.toHaveBeenCalled();
  });
});

beforeEach(() => {
  streamFixture.ready = true;
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Image refusals", () => {
  it.each(["codex", "claude-code", "deepseek-harness"] as const)(
    "explains an image a %s session refused instead of the generic rejection",
    async (agent) => {
      const host = baseFixture(baseIdle("original", agent), agent);
      const { result } = await open(host);
      await act(async () => result.current.setMessage("What is in this picture?"));
      host.request.mockRejectedValueOnce(
        new ApiError(409, "model-images-unsupported", "not-dispatched"),
      );
      await act(async () => result.current.control("send"));
      expect(result.current.notice).toBe("notDispatched");
      expect(result.current.noticeReason).toBe("model-images-unsupported");
      expect(result.current.message).toBe("What is in this picture?");
    },
  );
});

describe("Codex next-turn settings recovery", () => {
  it.each(["native-model-unconfirmed", "native-effort-unconfirmed"] as const)(
    "retains a definite fork rejection's source-settings reason: %s",
    async (reason) => {
      const host = baseFixture(baseIdle("original"), "codex");
      const { result } = await open(host);
      await act(async () => result.current.setMessage("Keep source draft"));
      host.request.mockRejectedValueOnce(new ApiError(409, reason, "not-dispatched"));
      await act(async () => result.current.forkContinuation());
      expect(result.current.selected).toBe("original");
      expect(result.current.notice).toBe("notDispatched");
      expect(result.current.noticeReason).toBe(reason);
      expect(result.current.message).toBe("Keep source draft");
      expect(readPending(host.scope)).toEqual([]);
      expect(host.request).toHaveBeenCalledOnce();
    },
  );
  it.each(["unsupported-model", "unsupported-effort"] as const)(
    "keeps the draft and exposes the explicit %s rejection until the next request",
    async (reason) => {
      const host = baseFixture(baseIdle("original"), "codex");
      const { result } = await open(host);
      await act(async () => result.current.setMessage("  Keep model recovery draft  "));
      host.request.mockRejectedValueOnce(new ApiError(409, reason, "not-dispatched"));

      await act(async () => result.current.control("send"));

      expect(result.current.notice).toBe("notDispatched");
      expect(result.current.noticeReason).toBe(reason);
      expect(result.current.message).toBe("  Keep model recovery draft  ");
      expect(readPending(host.scope)).toEqual([]);
      expect(host.request).toHaveBeenCalledOnce();
      let finish!: (value: { accepted: true }) => void;
      host.request.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      let sending!: Promise<boolean | undefined>;
      await act(async () => {
        sending = result.current.control("send");
      });
      expect(result.current.noticeReason).toBeUndefined();
      await act(async () => finish({ accepted: true }));
      await sending;
      expect(result.current.noticeReason).toBeUndefined();
    },
  );

  it("clears a recoverable reason after changing sessions or losing access", async () => {
    const host = baseFixture(baseIdle("original"), "codex");
    const { result } = await open(host);
    await act(async () => result.current.setMessage("Draft"));
    host.request.mockRejectedValueOnce(new ApiError(409, "unsupported-model", "not-dispatched"));
    await act(async () => result.current.control("send"));
    expect(result.current.noticeReason).toBe("unsupported-model");
    await act(async () => result.current.choose("other"));
    expect(result.current.noticeReason).toBeUndefined();
    await act(async () => result.current.setMessage("Another draft"));
    host.request.mockRejectedValueOnce(new ApiError(409, "unsupported-effort", "not-dispatched"));
    await act(async () => result.current.control("send"));
    expect(result.current.noticeReason).toBe("unsupported-effort");
    vi.mocked(host.client.access).mockRejectedValueOnce(new Error("offline"));
    await act(async () => result.current.refresh());
    expect(result.current.online).toBe(true);
    expect(result.current.noticeReason).toBeUndefined();
    await act(async () => result.current.refresh());
    await act(async () => result.current.setMessage("Final draft"));
    host.request.mockRejectedValueOnce(new ApiError(409, "unsupported-effort", "not-dispatched"));
    await act(async () => result.current.control("send"));
    expect(result.current.noticeReason).toBe("unsupported-effort");
    vi.mocked(host.client.access).mockRejectedValueOnce(new ApiError(401, "access_ended"));
    await act(async () => result.current.refresh());
    expect(result.current.online).toBe(false);
    expect(result.current.noticeReason).toBeUndefined();
  });

  it.each(["reason", "error"] as const)(
    "recovers a matching not-dispatched receipt's ack.%s",
    async (field) => {
      const host = baseFixture(baseIdle("original"), "codex");
      const { result } = await open(host);
      const requestId = crypto.randomUUID();
      rememberPending(host.scope, { requestId, sessionId: "original", kind: "send" });
      host.receipt.mockResolvedValue({
        found: true,
        requestId,
        sessionId: "original",
        operation: "send",
        status: "not-dispatched",
        completionObserved: false,
        ack: { [field]: "unsupported-model" },
      });
      await act(async () => result.current.refresh());
      expect(result.current.notice).toBe("notDispatched");
      expect(result.current.noticeReason).toBe("unsupported-model");
      expect(readPending(host.scope)).toEqual([]);
      expect(host.request).not.toHaveBeenCalled();
    },
  );

  it.each(["unknown", "wrong-session", "wrong-operation"])(
    "keeps the original receipt pending without attributing a %s receipt's model error",
    async (variant) => {
      const host = baseFixture(baseIdle("original"), "codex");
      const requestId = crypto.randomUUID();
      rememberPending(host.scope, { requestId, sessionId: "original", kind: "send" });
      host.receipt.mockResolvedValue({
        found: true,
        requestId,
        sessionId: variant === "wrong-session" ? "other" : "original",
        operation: variant === "wrong-operation" ? "stop" : "send",
        status: variant === "unknown" ? "unknown" : "not-dispatched",
        completionObserved: false,
        ack: { error: "unsupported-model" },
      });
      const { result } = await open(host);
      expect(result.current.selectedOutcomes).toEqual([
        expect.objectContaining({ requestId, kind: "send" }),
      ]);
      expect(result.current.blocksOutcome("send")).toBe(false);
      expect(result.current.noticeReason).toBeUndefined();
      expect(result.current.canSend).toBe(true);
      expect(readPending(host.scope)).toEqual([expect.objectContaining({ requestId })]);
      expect(host.request).not.toHaveBeenCalled();
    },
  );

  it.each(["codex", "claude-code"] as const)(
    "does not advertise model recovery for an uncertain %s request",
    async (agent) => {
      const host = baseFixture(baseIdle("original", agent), agent);
      const { result } = await open(host);
      await act(async () => result.current.setMessage("Uncertain draft"));
      host.request.mockRejectedValueOnce(new ApiError(409, "unsupported-model", "unknown"));
      await act(async () => result.current.control("send"));
      expect(result.current.notice).toBe("uncertain");
      expect(result.current.noticeReason).toBeUndefined();
      expect(readPending(host.scope)).toHaveLength(1);
      expect(result.current.message).toBe("Uncertain draft");
      expect(result.current.blocksOutcome("send")).toBe(false);
      const [pending] = readPending(host.scope);
      expect(result.current.canContinueOutcome(pending)).toBe(false);
      await act(async () => result.current.control("send"));
      expect(host.request).toHaveBeenCalledTimes(2);
      expect(host.request).toHaveBeenNthCalledWith(
        2,
        "send",
        expect.objectContaining({ text: "Uncertain draft" }),
      );
      expect(host.request.mock.calls[1]?.[1]).not.toMatchObject({ requestId: pending.requestId });
      await act(async () => result.current.setMessage("A different message"));
      expect(result.current.canSend).toBe(true);
      await act(async () => result.current.control("send"));
      expect(host.request).toHaveBeenCalledTimes(3);
      expect(host.request).toHaveBeenNthCalledWith(
        3,
        "send",
        expect.objectContaining({
          text: "A different message",
        }),
      );
      expect(readPending(host.scope)).toEqual([
        expect.objectContaining({ requestId: pending.requestId }),
      ]);
    },
  );

  it("keeps Claude not-dispatched errors out of Codex recovery", async () => {
    const host = baseFixture(baseIdle("original", "claude-code"), "claude-code");
    const { result } = await open(host);
    await act(async () => result.current.setMessage("Claude draft"));
    host.request.mockRejectedValueOnce(new ApiError(409, "session-busy", "not-dispatched"));
    await act(async () => result.current.control("send"));
    expect(result.current.notice).toBe("notDispatched");
    expect(result.current.noticeReason).toBeUndefined();
  });

  // The Service answers 400 with its own codes before the backend checks; the backend answers 409.
  it.each([
    [409, "unsupported-model", "claude-model-unsupported"],
    [409, "unsupported-effort", "claude-effort-unsupported"],
    [400, "unsupported_model", "claude-model-unsupported"],
    [400, "unsupported_effort", "claude-effort-unsupported"],
  ] as const)(
    "names a Claude settings change refused (%i %s) with Claude's own reason",
    async (status, code, reason) => {
      const host = baseFixture(baseIdle("original", "claude-code"), "claude-code");
      vi.mocked(host.client.sessionCapabilities).mockImplementation(async (sessionId) => ({
        sessionId,
        executionMode: "claude-managed",
        status: "idle",
        features: { fork: { available: true }, settings: { available: true } },
      }));
      const { result } = await open(host);
      host.request.mockRejectedValueOnce(new ApiError(status, code, "not-dispatched"));
      await act(async () =>
        result.current.runSessionAction("settings", { model: "no-such-model" }),
      );
      expect(host.request).toHaveBeenCalledWith(
        "managed/action",
        expect.objectContaining({ operation: "settings", model: "no-such-model" }),
      );
      expect(result.current.settingsNotice).toMatchObject({
        target: "model",
        status: "notDispatched",
        reason,
      });
      expect(result.current.notice).toBeUndefined();
    },
  );

  it("retains the message when the executor loses goal support before dispatch", async () => {
    const host = baseFixture(baseIdle("original", "claude-code"), "claude-code");
    let supported = true;
    vi.mocked(host.client.sessionCapabilities).mockImplementation(async (sessionId) => ({
      sessionId,
      executionMode: "claude-managed",
      status: "idle",
      features: { fork: { available: true }, "goal-draft": { available: supported } },
    }));
    const { result } = await open(host);
    await act(async () => result.current.setMessage("Start with this objective"));
    supported = false;
    await act(async () =>
      result.current.control("send", undefined, undefined, undefined, undefined, {
        requiresGoal: true,
      }),
    );
    expect(host.request).not.toHaveBeenCalled();
    expect(readPending(host.scope)).toEqual([]);
    expect(result.current.message).toBe("Start with this objective");
  });

  it("sends a command button's message and leaves the draft and quotes as they are", async () => {
    const host = baseFixture(baseIdle("original", "claude-code"), "claude-code");
    // Quotes survive the refresh after a send only while history search stays granted. The
    // device may attach files and context, so only the command rule stops those below.
    const approved = await host.client.access();
    vi.mocked(host.client.access).mockResolvedValue({
      ...approved,
      historySearch: true,
      historySearchScope: "quotes",
      device: { ...approved.device!, attachments: true },
    });
    vi.mocked(host.client.sessionCapabilities).mockImplementation(async (sessionId) => ({
      sessionId,
      executionMode: "claude-managed",
      status: "idle",
      features: {
        fork: { available: true },
        attachments: { available: true },
        context: { available: true },
      },
    }));
    const { result } = await open(host);
    const reference: ResolvedHistoryReference = {
      reference: {
        sessionId: "original",
        recordId: "record",
        chunkId: "chunk",
        sourceRevision: "revision",
        start: 0,
        end: 5,
        contentHash: "hash",
      },
      title: "Quoted history",
      agent: "claude-code",
      kind: "assistant",
      toolName: null,
      content: "quote",
    };
    await act(async () => {
      result.current.setMessage("Keep this draft");
      result.current.setHistoryReferences([reference]);
    });
    await act(async () =>
      result.current.control("send", undefined, undefined, undefined, undefined, {
        command: "/compact",
      }),
    );
    expect(host.request).toHaveBeenCalledExactlyOnceWith(
      "send",
      expect.objectContaining({ sessionId: "original", text: "/compact" }),
    );
    expect(host.request.mock.lastCall?.[1]).not.toHaveProperty("historyReferences");
    expect(result.current.notice).toBe("accepted");
    expect(result.current.message).toBe("Keep this draft");
    expect(result.current.historyReferences).toEqual([reference]);
    // Only a slash command, with nothing attached, goes this way.
    host.request.mockClear();
    for (const extra of [
      { command: "hello" },
      { command: "/compact", attachmentIds: ["attachment"] },
      { command: "/compact", resourceIds: ["resource"] },
    ])
      await act(async () =>
        result.current.control("send", undefined, undefined, undefined, undefined, extra),
      );
    expect(host.request).not.toHaveBeenCalled();
  });

  it("sends a message AgentKib wrote for a Codex command in place of the draft", async () => {
    const host = baseFixture(baseIdle("original"), "codex");
    // The device may attach files and context, so only the message rule stops those below.
    const approved = await host.client.access();
    vi.mocked(host.client.access).mockResolvedValue({
      ...approved,
      historySearch: true,
      historySearchScope: "quotes",
      device: { ...approved.device!, attachments: true },
    });
    vi.mocked(host.client.sessionCapabilities).mockImplementation(async (sessionId) => ({
      sessionId,
      executionMode: "codex-managed",
      status: "idle",
      features: {
        fork: { available: true },
        attachments: { available: true },
        context: { available: true },
      },
    }));
    const { result } = await open(host);
    const reference: ResolvedHistoryReference = {
      reference: {
        sessionId: "original",
        recordId: "record",
        chunkId: "chunk",
        sourceRevision: "revision",
        start: 0,
        end: 5,
        contentHash: "hash",
      },
      title: "Quoted history",
      agent: "codex",
      kind: "assistant",
      toolName: null,
      content: "quote",
    };
    await act(async () => {
      result.current.setMessage("/review");
      result.current.setHistoryReferences([reference]);
    });
    expect(result.current.historyReferences).toEqual([reference]);
    await act(async () =>
      result.current.control("send", undefined, undefined, undefined, undefined, {
        prompt: "Review the uncommitted changes.",
      }),
    );
    expect(host.request).toHaveBeenCalledExactlyOnceWith(
      "send",
      expect.objectContaining({ sessionId: "original", text: "Review the uncommitted changes." }),
    );
    expect(host.request.mock.lastCall?.[1]).not.toHaveProperty("historyReferences");
    expect(result.current.notice).toBe("accepted");
    expect(result.current.message).toBe("");
    host.request.mockClear();
    for (const extra of [
      { prompt: " " },
      { prompt: "Review", attachmentIds: ["attachment"] },
      { prompt: "Review", resourceIds: ["resource"] },
    ])
      await act(async () =>
        result.current.control("send", undefined, undefined, undefined, undefined, extra),
      );
    expect(host.request).not.toHaveBeenCalled();
  });

  it("names the slash-command rule the host refused a Claude message with", async () => {
    const host = baseFixture(baseIdle("original", "claude-code"), "claude-code");
    const { result } = await open(host);
    await act(async () => result.current.setMessage("/fixture-new"));
    host.request.mockRejectedValueOnce(
      new ApiError(409, "claude-command-owner-only", "not-dispatched"),
    );
    await act(async () => result.current.control("send"));
    expect(result.current.notice).toBe("notDispatched");
    expect(result.current.noticeReason).toBe("claude-command-owner-only");
    expect(result.current.message).toBe("/fixture-new");
    expect(readPending(host.scope)).toEqual([]);
    // Codex never receives these codes; they stay out of its recovery.
    const codex = baseFixture(baseIdle("original"), "codex");
    const other = await open(codex);
    await act(async () => other.result.current.setMessage("Draft"));
    codex.request.mockRejectedValueOnce(
      new ApiError(409, "claude-command-owner-only", "not-dispatched"),
    );
    await act(async () => other.result.current.control("send"));
    expect(other.result.current.noticeReason).toBeUndefined();
  });
});

describe("Codex queued send receipts", () => {
  const ownerTurn = (sessionId: string): Live => ({
    ...baseIdle(sessionId),
    status: "running",
    turnId: "chatgpt-turn",
    sendEnabled: false,
  });

  it("allows the queue reader to reload as soon as the host accepts an append", async () => {
    const host = baseFixture(ownerTurn("original"), "codex");
    const access = await host.client.access();
    vi.mocked(host.client.access).mockResolvedValue({
      ...access,
      device: { ...access.device!, advancedControl: true },
    });
    vi.mocked(host.client.sessionCapabilities).mockResolvedValue({
      sessionId: "original",
      status: "running",
      executionMode: "codex-managed",
      features: {
        fork: { available: true },
        "queue-list": { available: true },
        "queue-add": { available: true },
      },
    });
    const { result } = await open(host);
    const readQueue = vi.spyOn(host.client, "sessionQueue").mockResolvedValue({
      sessionId: "original",
      data: [{ id: "queued", text: "Next task" }],
    });
    const stop = subscribeSessionInvalidation(host.client, (id, domains) => {
      if (id === "original" && domains.includes("queue"))
        void host.client.sessionQueue(id, "codex");
    });
    try {
      let accept!: (result: { accepted: true }) => void;
      host.request.mockImplementationOnce(() => new Promise((resolve) => (accept = resolve)));
      let append!: Promise<unknown>;
      await act(async () => {
        append = result.current.runSessionAction("queue-add", { text: "Next task" });
      });
      expect(host.request).toHaveBeenCalledExactlyOnceWith(
        "managed/action",
        expect.objectContaining({
          operation: "queue-add",
          sessionId: "original",
          text: "Next task",
        }),
      );
      expect(readQueue).not.toHaveBeenCalled();

      let finishRefresh!: (result: typeof access) => void;
      vi.mocked(host.client.access).mockImplementationOnce(
        () => new Promise((resolve) => (finishRefresh = resolve)),
      );
      await act(async () => accept({ accepted: true }));
      expect(result.current.busy).toBe(true);
      expect(readQueue).toHaveBeenCalledExactlyOnceWith("original", "codex");
      await act(async () => {
        finishRefresh(access);
        await append;
      });
    } finally {
      stop();
    }
  });

  it.each([{ status: "waiting-for-owner" }, { reason: "codex-waiting-for-owner" }])(
    "accepts a waiting message without following the owner's turn (%j)",
    async (ack) => {
      const host = baseFixture(baseIdle("original"), "codex");
      const { result } = await open(host);
      await act(async () => result.current.setMessage("Queued for after ChatGPT"));
      host.request.mockResolvedValueOnce({ accepted: true, ...ack });
      await act(async () => result.current.control("send"));
      expect(result.current.message).toBe("");
      expect(result.current.notice).toBe("accepted");
      expect(result.current.pendingSend).toBeUndefined();
      expect(readPending(host.scope)).toEqual([]);

      host.liveById.set("original", ownerTurn("original"));
      await act(async () => result.current.refresh());
      expect(result.current.live?.turnId).toBe("chatgpt-turn");
      host.liveById.set("original", baseIdle("original"));
      await act(async () => result.current.refresh());
      expect(result.current.live?.status).toBe("idle");
      expect(result.current.notice).toBe("accepted");
      expect(host.request).toHaveBeenCalledOnce();
    },
  );

  it("dispatches host-authorized queue-delete entries without client outcome-unknown fences", async () => {
    const initial: Live = {
      ...baseIdle("original"),
      reason: "control-outcome-unconfirmed",
      sendEnabled: false,
      ownerWait: {
        requestId: "interrupted",
        source: "user",
        status: "paused",
        dismissible: true,
      },
    };
    const host = baseFixture(initial, "codex");
    const access = await host.client.access();
    vi.mocked(host.client.access).mockResolvedValue({
      ...access,
      device: { ...access.device!, advancedControl: true },
    });
    vi.mocked(host.client.sessionCapabilities).mockResolvedValue({
      sessionId: "original",
      status: "idle",
      executionMode: "codex-managed",
      reason: "control-outcome-unconfirmed",
      features: {
        fork: { available: true },
        "queue-delete": { available: true },
      },
    });
    const { result } = await open(host);
    const observed = deleteFromObservedQueue(host.client, "interrupted");
    await act(async () => result.current.runSessionAction("queue-delete", observed));
    expect(host.request).toHaveBeenCalledExactlyOnceWith(
      "managed/action",
      expect.objectContaining({
        sessionId: "original",
        operation: "queue-delete",
        queuedSubmissionId: "interrupted",
      }),
    );
  });

  it("recovers an accepted queued send without changing a newer draft or following the owner's turn", async () => {
    const host = baseFixture(baseIdle("original"), "codex");
    const { result } = await open(host);
    await act(async () => result.current.setMessage("New draft"));
    const requestId = crypto.randomUUID();
    rememberPending(host.scope, { requestId, sessionId: "original", kind: "send" });
    host.receipt.mockResolvedValue({
      found: true,
      requestId,
      sessionId: "original",
      operation: "send",
      status: "accepted",
      completionObserved: false,
      ack: { accepted: true, reason: "codex-waiting-for-owner" },
    });
    host.liveById.set("original", ownerTurn("original"));
    await act(async () => result.current.refresh());
    expect(result.current.notice).toBe("accepted");
    expect(result.current.live?.turnId).toBe("chatgpt-turn");
    expect(result.current.message).toBe("New draft");
    expect(readPending(host.scope)).toEqual([]);

    host.liveById.set("original", baseIdle("original"));
    await act(async () => result.current.refresh());
    expect(result.current.live?.status).toBe("idle");
    expect(result.current.notice).toBe("accepted");
    expect(host.request).not.toHaveBeenCalled();
  });
});

describe.each(["codex", "claude-code"] as const)(
  "%s continuation in the production controller",
  (agent) => {
    const idle = (id: string) => baseIdle(id, agent);
    const occupied = (id: string) => baseOccupied(id, agent);
    const fixture = (initial = idle("original")) => baseFixture(initial, agent);
    const ownerReason = agent === "codex" ? "codex-owner-busy" : "claude-owner-busy";
    it("shows the first message while the host starts and detaches the managed Claude draft", async () => {
      const host = fixture();
      const { result } = await open(host);
      await act(async () => result.current.setMessage("First continued message"));
      let accept!: (value: { accepted: true }) => void;
      host.request.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            accept = resolve;
          }),
      );
      let sending!: Promise<boolean | undefined>;
      await act(async () => {
        sending = result.current.control("send");
      });
      expect(result.current.pendingSend).toMatchObject({
        sessionId: "original",
        text: "First continued message",
      });
      const detaches = host.liveById.get("original")?.executionMode === "claude-managed";
      expect(result.current.message).toBe(detaches ? "" : "First continued message");
      expect(result.current.canSend).toBe(false);
      expect(readPending(host.scope)).toEqual([
        expect.objectContaining({ sessionId: "original", kind: "send" }),
      ]);
      await act(async () => accept({ accepted: true }));
      await expect(sending).resolves.toBe(true);
      expect(result.current.pendingSend).toBeUndefined();
      expect(result.current.message).toBe("");
      expect(readPending(host.scope)).toEqual([]);
      expect(host.request).toHaveBeenCalledOnce();
    });
    it("preserves a rejected draft and clears its receipt after a not-dispatched writer conflict", async () => {
      const host = fixture();
      const { result } = await open(host);
      await act(async () => result.current.setMessage("  Keep this draft  "));
      host.request.mockImplementation(async (path) => {
        expect(path).toBe("send");
        expect(readPending(host.scope)).toEqual([
          expect.objectContaining({ sessionId: "original", kind: "send" }),
        ]);
        host.liveById.set("original", occupied("original"));
        throw new ApiError(409, ownerReason, "not-dispatched");
      });

      await act(async () => result.current.control("send"));

      expect(host.request).toHaveBeenCalledExactlyOnceWith(
        "send",
        expect.objectContaining({ sessionId: "original", text: "Keep this draft" }),
      );
      expect(result.current.message).toBe("  Keep this draft  ");
      expect(result.current.notice).toBe("notDispatched");
      expect(result.current.pendingSend).toBeUndefined();
      expect(result.current.live?.ownershipReason).toBe(ownerReason);
      expect(result.current.canSend).toBe(false);
      expect(readPending(host.scope)).toEqual([]);
    });

    it("checks an occupied session every four seconds and restores sending when its owner leaves", async () => {
      vi.useFakeTimers();
      const host = fixture(occupied("original"));
      const { result } = await open(host);
      expect(result.current.canSend).toBe(false);
      host.live.mockClear();
      host.liveById.set("original", idle("original"));

      await act(async () => vi.advanceTimersByTimeAsync(3999));
      expect(host.live).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(1));

      expect(host.live).toHaveBeenCalledExactlyOnceWith("original");
      expect(result.current.live?.ownershipReason).not.toBe(ownerReason);
      expect(result.current.canSend).toBe(true);
      expect(host.request).not.toHaveBeenCalled();
    });

    it("checks the new selection while an older session's occupancy read is still pending", async () => {
      const host = fixture(occupied("original"));
      host.liveById.set("other", occupied("other"));
      const { result } = await open(host);
      let finishOldRead!: (state: Live) => void;
      host.live.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOldRead = resolve;
          }),
      );
      let oldCheck!: Promise<void>;
      await act(async () => {
        oldCheck = result.current.checkContinuation();
      });
      expect(host.live).toHaveBeenLastCalledWith("original");
      await act(async () => result.current.choose("other"));
      expect(result.current.canSend).toBe(false);
      host.live.mockClear();
      host.liveById.set("other", idle("other"));

      await act(async () => result.current.checkContinuation());

      expect(host.live).toHaveBeenCalledExactlyOnceWith("other");
      expect(result.current.canSend).toBe(true);
      await act(async () => finishOldRead(occupied("original")));
      await oldCheck;
      expect(result.current.selected).toBe("other");
      expect(result.current.live?.sessionId).toBe("other");
      expect(result.current.canSend).toBe(true);
    });

    it("forks with the original draft and preserves edits made while the new branch loads", async () => {
      const host = fixture(occupied("original"));
      const { result } = await open(host);
      let finishHistory!: (page: ConversationEventPage) => void;
      host.events.mockImplementation(async (id) =>
        id === "forked"
          ? new Promise((resolve) => {
              finishHistory = resolve;
            })
          : history,
      );
      await act(async () => result.current.setMessage("  Original draft A  "));
      let completion!: Promise<string | undefined>;
      await act(async () => {
        completion = result.current.forkContinuation();
      });
      expect(result.current.selected).toBe("forked");
      expect(result.current.message).toBe("  Original draft A  ");
      expect(host.request).toHaveBeenCalledExactlyOnceWith(
        "managed/action",
        expect.objectContaining({
          agent,
          operation: "fork",
          sessionId: "original",
          requestId: expect.any(String),
        }),
      );
      await act(async () => result.current.setMessage("New branch draft B"));
      await act(async () => finishHistory(history));
      await expect(completion).resolves.toBe("forked");
      expect(result.current.message).toBe("New branch draft B");
      expect(readPending(host.scope)).toEqual([]);
    });

    it("transfers quoted history and file drafts once with the selected branch generation", async () => {
      const host = fixture(occupied("original"));
      const { result } = await open(host);
      const reference: ResolvedHistoryReference = {
        reference: {
          sessionId: "original",
          recordId: "record",
          chunkId: "chunk",
          sourceRevision: "revision",
          start: 0,
          end: 5,
          contentHash: "hash",
        },
        title: "Quoted history",
        agent,
        kind: "assistant",
        toolName: null,
        content: "quote",
      };
      const file = new File(["private draft"], "draft.txt");
      await act(async () => {
        result.current.setHistoryReferences([reference]);
        result.current.setMessage("");
      });
      await act(async () =>
        result.current.forkContinuation({
          files: [file],
          resources: [{ id: "source-only", name: "README", kind: "file", available: true }],
        }),
      );
      expect(result.current.selected).toBe("forked");
      expect(result.current.message).toBe("");
      expect(result.current.historyReferences).toEqual([reference]);
      expect(result.current.takeContinuationDraft("other")).toBeUndefined();
      const restored = result.current.takeContinuationDraft("forked");
      expect(restored?.files).toEqual([file]);
      expect(restored?.historyReferences).toEqual([reference]);
      expect(result.current.takeContinuationDraft("forked")).toBeUndefined();
      expect(host.request).toHaveBeenCalledOnce();
      expect(sessionStorage.getItem(host.scope) ?? "").not.toContain("private draft");
    });
    it("discards an unconsumed bundle when navigating away instead of restoring it on a later visit", async () => {
      const host = fixture(occupied("original"));
      const { result } = await open(host);
      const file = new File(["draft"], "old.txt");
      await act(async () => result.current.forkContinuation({ files: [file], resources: [] }));
      await act(async () => result.current.choose("other"));
      await act(async () => result.current.choose("forked"));
      expect(result.current.takeContinuationDraft("forked")).toBeUndefined();
    });
    it("navigates before branch reads and preserves a later visit while the first read settles", async () => {
      const host = fixture(occupied("original"));
      const { result } = await open(host);
      let finishFirstRead!: (page: ConversationEventPage) => void;
      let branchReads = 0;
      host.events.mockImplementation(async (id) =>
        id === "forked" && ++branchReads === 1
          ? new Promise((resolve) => {
              finishFirstRead = resolve;
            })
          : history,
      );
      await act(async () => result.current.setMessage("Original draft A"));
      let completion!: Promise<string | undefined>;
      await act(async () => {
        completion = result.current.forkContinuation();
      });
      expect(result.current.selected).toBe("forked");
      await expect(completion).resolves.toBe("forked");
      await act(async () => result.current.choose("other"));
      await act(async () => result.current.choose("forked"));
      await act(async () => result.current.setMessage("New selection draft B"));
      await act(async () => finishFirstRead(history));

      expect(result.current.selected).toBe("forked");
      expect(result.current.message).toBe("New selection draft B");
      expect(host.request).toHaveBeenCalledOnce();
    });

    it("can check occupancy and fork without resending an unresolved send", async () => {
      const host = fixture(occupied("original"));
      const requestId = crypto.randomUUID();
      rememberPending(host.scope, { requestId, sessionId: "original", kind: "send" });
      const { result } = await open(host);
      await act(async () => result.current.setMessage("Keep the draft"));
      host.live.mockClear();

      await act(async () => result.current.checkContinuation());
      expect(host.live).toHaveBeenCalledExactlyOnceWith("original");
      expect(result.current.selectedOutcomes).toEqual([
        expect.objectContaining({ requestId, sessionId: "original", kind: "send" }),
      ]);
      expect(result.current.blocksOutcome("send")).toBe(false);
      expect(result.current.canSend).toBe(false);
      expect(result.current.blocksOutcome("fork")).toBe(false);
      expect(host.request).not.toHaveBeenCalled();
      await act(async () => result.current.forkContinuation());

      expect(host.receipt).toHaveBeenCalledWith(requestId);
      expect(host.request).toHaveBeenCalledExactlyOnceWith(
        "managed/action",
        expect.objectContaining({ agent, operation: "fork", sessionId: "original" }),
      );
      expect(result.current.selected).toBe("forked");
      expect(result.current.message).toBe("Keep the draft");
      expect(result.current.blocksOutcome("send")).toBe(false);
      expect(result.current.canSend).toBe(true);
      expect(readPending(host.scope)).toEqual([
        expect.objectContaining({ requestId, sessionId: "original", kind: "send" }),
      ]);
    });
  },
);

describe.each(["codex", "claude-code"] as const)("%s completed fork navigation", (agent) => {
  const fixture = () =>
    baseFixture({ ...baseOccupied("original", agent), runtimeBootId: "runtime" }, agent);
  const ack = (requestId: string) => ({
    accepted: true,
    completed: true,
    requestId,
    sessionId: "forked",
  });
  const acceptedReceipt = (requestId: string) => ({
    found: true as const,
    requestId,
    sessionId: "original",
    operation: "fork",
    runtimeBootId: "runtime",
    status: "accepted" as const,
    completionObserved: false,
    ack: ack(requestId),
  });
  const startUnknown = async (
    host: ReturnType<typeof baseFixture>,
    result: ReturnType<
      typeof renderHook<ReturnType<typeof useSessionController>, unknown>
    >["result"],
  ) => {
    let requestId = "";
    host.request.mockImplementationOnce(async (_path, body) => {
      requestId = (body as { requestId: string }).requestId;
      throw new ApiError(504, "outcome_unknown", "unknown");
    });
    let completion!: Promise<string | undefined>;
    await act(async () => {
      completion = result.current.forkContinuation();
    });
    expect(requestId).not.toBe("");
    expect(result.current.notice).toBe("uncertain");
    expect(result.current.busy).toBe(false);
    return { requestId, completion };
  };

  it("returns the confirmed child for navigation before its history or live read completes", async () => {
    const host = fixture();
    const { result } = await open(host);
    let finishHistory!: (page: ConversationEventPage) => void;
    host.events.mockImplementation(async (id) =>
      id === "forked"
        ? new Promise((resolve) => {
            finishHistory = resolve;
          })
        : history,
    );
    await act(async () => result.current.setMessage("Keep the source draft"));
    let completion!: Promise<string | undefined>;
    let navigated: string | undefined;
    await act(async () => {
      completion = result.current.forkContinuation();
      void completion.then((id) => {
        navigated = id;
      });
    });
    expect(result.current.selected).toBe("forked");
    expect(navigated).toBe("forked");
    expect(result.current.message).toBe("Keep the source draft");
    expect(host.request).toHaveBeenCalledOnce();
    await act(async () => finishHistory(history));
    await expect(completion).resolves.toBe("forked");
  });

  it("opens one late completed fork receipt and transfers its in-memory draft without resubmitting", async () => {
    const host = fixture();
    const { result } = await open(host);
    await act(async () => result.current.setMessage("Late fork draft"));
    const { requestId, completion } = await startUnknown(host, result);
    expect(readPending(host.scope)).toHaveLength(1);
    host.sessions.push(summary("forked", agent));
    host.receipt.mockResolvedValue(acceptedReceipt(requestId));
    await act(async () => result.current.refresh());
    await expect(completion).resolves.toBe("forked");
    expect(result.current.selected).toBe("forked");
    expect(result.current.message).toBe("Late fork draft");
    expect(readPending(host.scope)).toEqual([]);
    expect(host.request).toHaveBeenCalledOnce();
  });

  it("restores the confirmed branch while the previous source refresh is still loading", async () => {
    const host = fixture();
    const { result } = await open(host);
    let finishSource!: (page: ConversationEventPage) => void;
    let held = false;
    host.events.mockImplementation(async (id) => {
      if (id !== "original" || held) return history;
      held = true;
      return new Promise((resolve) => {
        finishSource = resolve;
      });
    });
    const { requestId, completion } = await startUnknown(host, result);
    expect(finishSource).toBeTypeOf("function");
    host.sessions.push(summary("forked", agent));
    host.receipt.mockResolvedValue(acceptedReceipt(requestId));
    await act(async () => result.current.refresh());
    await expect(completion).resolves.toBe("forked");
    expect(result.current.selected).toBe("forked");
    await act(async () => finishSource(history));
    expect(result.current.selected).toBe("forked");
    expect(host.request).toHaveBeenCalledOnce();
  });

  it("waits for the confirmed child to become readable in the catalog without forking twice", async () => {
    const host = fixture();
    const { result } = await open(host);
    host.request.mockImplementationOnce(async (_path, body) =>
      ack((body as { requestId: string }).requestId),
    );
    let completion!: Promise<string | undefined>;
    let navigated: string | undefined;
    await act(async () => {
      completion = result.current.forkContinuation();
      void completion.then((id) => {
        navigated = id;
      });
    });
    expect(result.current.selected).toBe("original");
    expect(navigated).toBeUndefined();
    let duplicate!: Promise<string | undefined>;
    await act(async () => {
      duplicate = result.current.forkContinuation();
    });
    expect(host.request).toHaveBeenCalledOnce();
    host.sessions.push(summary("forked", agent));
    await act(async () => result.current.refresh());
    await expect(completion).resolves.toBe("forked");
    await expect(duplicate).resolves.toBe("forked");
    expect(result.current.selected).toBe("forked");
    expect(host.request).toHaveBeenCalledOnce();
  });

  it.each([
    "ack-request",
    "ack-accepted",
    "ack-completed",
    "ack-child",
    "source-child",
    "receipt-request",
    "receipt-source",
    "receipt-operation",
    "runtime-boot",
    "unknown",
  ] as const)(
    "keeps an unconfirmed %s fork receipt fenced without navigating or resubmitting",
    async (variant) => {
      const host = fixture();
      const { result } = await open(host);
      const { requestId } = await startUnknown(host, result);
      host.sessions.push(summary("forked", agent));
      const receipt = acceptedReceipt(requestId);
      const malformed =
        variant === "ack-request"
          ? { ...receipt, ack: { ...receipt.ack, requestId: crypto.randomUUID() } }
          : variant === "ack-accepted"
            ? { ...receipt, ack: { ...receipt.ack, accepted: false } }
            : variant === "ack-completed"
              ? { ...receipt, ack: { ...receipt.ack, completed: false } }
              : variant === "ack-child"
                ? { ...receipt, ack: { ...receipt.ack, sessionId: "" } }
                : variant === "source-child"
                  ? { ...receipt, ack: { ...receipt.ack, sessionId: "original" } }
                  : variant === "receipt-request"
                    ? { ...receipt, requestId: crypto.randomUUID() }
                    : variant === "receipt-source"
                      ? { ...receipt, sessionId: "other" }
                      : variant === "receipt-operation"
                        ? { ...receipt, operation: "send" }
                        : variant === "runtime-boot"
                          ? { ...receipt, runtimeBootId: "other-runtime" }
                          : { ...receipt, status: "unknown" as const };
      host.receipt.mockResolvedValue(malformed);
      await act(async () => result.current.refresh());
      expect(result.current.selected).toBe("original");
      expect(result.current.notice).toBe("uncertain");
      expect(readPending(host.scope)).toHaveLength(1);
      expect(host.request).toHaveBeenCalledOnce();
    },
  );

  it("does not navigate an old fork intent after the backend runtime changes under the same access boot", async () => {
    const host = fixture();
    const { result } = await open(host);
    const { requestId, completion } = await startUnknown(host, result);
    host.liveById.set("original", {
      ...baseOccupied("original", agent),
      runtimeBootId: "new-runtime",
    });
    await act(async () => result.current.refresh());
    expect(result.current.access?.bootId).toBe("boot");
    expect(result.current.live?.runtimeBootId).toBe("new-runtime");
    expect(result.current.notice).toBe("uncertain");
    expect(readPending(host.scope)).toHaveLength(1);
    host.sessions.push(summary("forked", agent));
    host.receipt.mockResolvedValue(acceptedReceipt(requestId));
    await act(async () => result.current.refresh());
    await expect(completion).resolves.toBeUndefined();
    expect(result.current.selected).toBe("original");
    expect(readPending(host.scope)).toEqual([]);
    expect(host.request).toHaveBeenCalledOnce();
  });

  it.each(["selection", "access-boot"] as const)(
    "does not restore late fork navigation after changing %s",
    async (change) => {
      const host = fixture();
      const { result } = await open(host);
      const { requestId, completion } = await startUnknown(host, result);
      if (change === "selection") {
        await act(async () => result.current.choose("other"));
        await act(async () => result.current.choose("original"));
      } else {
        const access = await host.client.access();
        vi.mocked(host.client.access).mockResolvedValue({ ...access, bootId: "new-boot" });
        await act(async () => result.current.refresh());
        await act(async () => result.current.choose("original"));
      }
      host.sessions.push(summary("forked", agent));
      host.receipt.mockResolvedValue(acceptedReceipt(requestId));
      await act(async () => result.current.refresh());
      await expect(completion).resolves.toBeUndefined();
      expect(result.current.selected).toBe("original");
      expect(host.request).toHaveBeenCalledOnce();
    },
  );
});
