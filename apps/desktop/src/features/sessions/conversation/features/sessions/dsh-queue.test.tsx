// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  SESSION_MESSAGE_LIMITS,
  sessionMessageLimit,
  sessionProviderCapabilities,
  sessionProviderDeclaration,
  WebClient,
  type SessionQueue,
} from "@agentkib/web-client";
import {
  dispatchSessionAction,
  resolveSessionProvider,
  sessionQueuePanel,
  SessionSendQueue,
  useSessionCapabilities,
  useBasicSendQueue,
} from "@agentkib/session-ui";
import { deferred } from "@/test/deferred";
import { render } from "../../desktop-reader-test-utils";
import { publishSessionInvalidation } from "@agentkib/conversation-state";
import { InlineQueueRecoveryContext } from "../../../../../../../../packages/session-ui/src/conversation/sessions/dsh-queue";

import {
  nextQueueObservationOrder,
  recordCapabilityRead,
} from "../../../../../../../../packages/session-ui/src/conversation/sessions/queue-read-order";

type Session = React.ComponentProps<typeof SessionSendQueue>["session"];
let state: Session;
const available = { available: true };
function session(
  features: Record<string, { available: boolean; reason?: string }>,
  data: SessionQueue["data"] = [{ id: "item-1", status: "pending", text: "run the tests next" }],
) {
  return {
    selected: "session",
    locale: "en-US",
    busy: false,
    online: true,
    controlReady: true,
    access: {
      status: "approved",
      experimentalEnabled: true,
      device: { id: "device", advancedControl: true, send: true },
    },
    live: { sessionId: "session", revision: 4 },
    capabilities: { sessionId: "session", features },
    client: { sessionQueue: vi.fn().mockResolvedValue({ sessionId: "session", data }) },
    runSessionAction: vi.fn().mockResolvedValue({ ok: true }),
  } as unknown as Session;
}

beforeEach(() => {
  state = session({
    "queue-list": available,
    "queue-update": available,
    "queue-delete": available,
    "queue-steer": available,
  });
});
afterEach(cleanup);

it("stops on a released read, keeps only read-only rows, and refreshes after a new capability grant", async () => {
  const features = {
    "queue-list": available,
    "queue-delete": available,
    "queue-resume": available,
    "stop-pauses-queue": available,
  };
  state = session(features);
  state.live = { ...state.live!, executionMode: "codex-managed" };
  const read = vi.mocked(state.client.sessionQueue);
  const first = deferred<SessionQueue>();
  const denied = deferred<SessionQueue>();
  const recovered = deferred<SessionQueue>();
  read
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(denied.promise)
    .mockReturnValueOnce(recovered.promise);
  const capability = () => ({ ...state.capabilities!, features });
  const grant = deferred<ReturnType<typeof capability>>();
  const oldGrant = deferred<ReturnType<typeof capability>>();
  const newGrant = deferred<ReturnType<typeof capability>>();
  state.client.sessionCapabilities = vi
    .fn()
    .mockReturnValueOnce(grant.promise)
    .mockReturnValueOnce(oldGrant.promise)
    .mockReturnValueOnce(newGrant.promise);
  function Reader({ epoch }: { epoch: number }) {
    const { capabilityView } = useSessionCapabilities({
      client: state.client,
      selected: state.selected,
      agent: "codex",
      live: undefined,
      access: state.access ?? undefined,
      epoch,
    });
    return <SessionSendQueue session={{ ...state, ...capabilityView }} agent="codex" />;
  }
  const view = render(<Reader epoch={0} />);
  await act(async () => grant.resolve(capability()));
  await act(async () =>
    first.resolve({
      sessionId: "session",
      paused: true,
      data: [
        { id: "previous", status: "pending", text: "Previous waiting turn" },
        { id: "unconfirmed", status: "unknown", text: "Needs reconciliation" },
      ],
    }),
  );
  expect(screen.getByText("Previous waiting turn")).toBeVisible();
  view.rerender(<Reader epoch={1} />);
  act(() => publishSessionInvalidation(state.client, "session", ["queue"]));
  await act(async () => denied.reject(new ApiError(409, "session-released")));
  expect(screen.getByText(/handed back/)).toBeVisible();
  expect(screen.getByText("Previous waiting turn")).toBeVisible();
  expect(screen.getByText("Outcome unconfirmed")).toBeVisible();
  expect(screen.getAllByRole("button", { name: "Remove" })[0]).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  act(() => {
    publishSessionInvalidation(state.client, "session", ["queue", "receipts", "ownership"]);
    publishSessionInvalidation(state.client, "session", ["queue"]);
  });
  expect(read).toHaveBeenCalledTimes(2);

  await act(async () => oldGrant.resolve(capability()));
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByText(/handed back/)).toBeVisible();
  view.rerender(<Reader epoch={2} />);
  await act(async () => newGrant.resolve(capability()));
  expect(read).toHaveBeenCalledTimes(3);
  const remove = screen.getAllByRole("button", { name: "Remove" })[0]!;
  expect(remove).toBeDisabled();
  const edit = screen.getAllByRole("button", { name: "Edit message" })[0]!;
  expect(edit).toBeDisabled();
  fireEvent.click(remove);
  fireEvent.click(edit);
  expect(state.runSessionAction).not.toHaveBeenCalled();
  expect(screen.queryByRole("textbox", { name: "Message text" })).not.toBeInTheDocument();
  await act(async () =>
    recovered.resolve({
      sessionId: "session",
      data: [{ id: "next", status: "pending", text: "Current queue" }],
    }),
  );
  expect(screen.getByText("Current queue")).toBeVisible();
  expect(screen.queryByText("Previous waiting turn")).not.toBeInTheDocument();
  expect(state.runSessionAction).not.toHaveBeenCalled();
});

it.each([true, false])(
  "retires queue actions across two busy transitions (manual retry: %s)",
  async (manual) => {
    const denied = { available: false, reason: "codex-owner-busy" };
    state = session({ "queue-list": denied, "queue-delete": denied, "queue-resume": denied });
    state.live = { ...state.live!, status: "idle", executionMode: "codex-managed" };
    const list = vi.mocked(state.client.sessionQueue);
    const failedRetry = deferred<SessionQueue>();
    if (manual) list.mockReturnValueOnce(failedRetry.promise);
    const first = deferred<SessionQueue>();
    const second = deferred<SessionQueue>();
    list.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const view = render(<SessionSendQueue session={state} agent="codex" />);
    if (manual) {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await act(async () => failedRetry.reject(new ApiError(500, "request_failed")));
    }
    const change = (feature: typeof available) => {
      state = {
        ...state,
        capabilities: {
          ...state.capabilities!,
          features: { "queue-list": feature, "queue-delete": feature, "queue-resume": feature },
        },
      };
      view.rerender(<SessionSendQueue session={state} agent="codex" />);
    };
    change(available);
    await act(async () =>
      first.resolve({
        sessionId: "session",
        paused: true,
        requiresResume: true,
        data: [{ id: "wait-A", status: "pending", text: "Waiting item A" }],
      }),
    );
    expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled();
    change(denied);
    act(() => publishSessionInvalidation(state.client, "session", ["queue", "receipts"]));
    expect(list).toHaveBeenCalledTimes(manual ? 2 : 1);
    expect(screen.queryByText("Waiting item A")).not.toBeInTheDocument();

    change(available);
    expect(list).toHaveBeenCalledTimes(manual ? 3 : 2);
    for (const button of screen.queryAllByRole("button", { name: /^(Remove|Resume queue)$/ })) {
      fireEvent.click(button);
      expect(button).toBeDisabled();
    }
    expect(state.runSessionAction).not.toHaveBeenCalled();

    await act(async () =>
      second.resolve({
        sessionId: "session",
        data: [{ id: "wait-B", status: "pending", text: "Waiting item B" }],
      }),
    );
    expect(screen.queryByText("Waiting item A")).not.toBeInTheDocument();
    expect(screen.getByText("Waiting item B")).toBeVisible();
    const remove = screen.getByRole("button", { name: "Remove" });
    expect(remove).toBeEnabled();
    await act(async () => fireEvent.click(remove));
    expect(state.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-delete", {
      queuedSubmissionId: "wait-B",
    });
  },
);

it("replaces the write grant on a new physical read even when the queue key is unchanged", async () => {
  const first = deferred<SessionQueue>();
  const pending = deferred<SessionQueue>();
  const cleared = deferred<SessionQueue>();
  const list = vi
    .mocked(state.client.sessionQueue)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(pending.promise)
    .mockReturnValueOnce(cleared.promise);
  const view = render(<SessionSendQueue session={state} agent="devin" />);
  await act(async () =>
    first.resolve({ data: [{ id: "old", status: "pending", text: "Same-binding snapshot" }] }),
  );
  expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled();
  view.rerender(<SessionSendQueue session={{ ...state, locale: "zh-CN" }} agent="devin" />);
  expect(list).toHaveBeenCalledOnce();
  view.rerender(<SessionSendQueue session={{ ...state, online: false }} agent="devin" />);
  view.rerender(<SessionSendQueue session={state} agent="devin" />);
  expect(list).toHaveBeenCalledTimes(2);
  const stale = screen.getByRole("button", { name: "Remove" });
  fireEvent.click(stale);
  expect(stale).toBeDisabled();
  expect(state.runSessionAction).not.toHaveBeenCalled();

  await act(async () =>
    pending.resolve({ data: [{ id: "fresh", status: "pending", text: "New physical read" }] }),
  );
  const revalidated = screen.getByRole("button", { name: "Remove" });
  expect(revalidated).toBeEnabled();
  act(() => {
    publishSessionInvalidation(state.client, "session", ["queue"]);
    fireEvent.click(revalidated);
  });
  expect(state.runSessionAction).not.toHaveBeenCalled();
  expect(list).toHaveBeenCalledTimes(3);
  await act(async () => cleared.resolve({ data: [] }));
});

it.each(["codex-home-changed", "codex-home-unavailable", "session-archived"])(
  "clears a displayed manual read when authority is lost to %s",
  async (reason) => {
    state = session({ "queue-list": { available: false, reason: "codex-owner-busy" } });
    state.live = { ...state.live!, executionMode: "codex-managed" };
    const first = deferred<SessionQueue>();
    const read = vi.mocked(state.client.sessionQueue).mockReturnValue(first.promise);
    const view = render(<SessionSendQueue session={state} agent="codex" />);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await act(async () =>
      first.resolve({ data: [{ id: "old", text: "Previous workspace data" }] }),
    );
    expect(screen.getByText("Previous workspace data")).toBeVisible();
    act(() => publishSessionInvalidation(state.client, "session", ["queue", "receipts"]));
    expect(read).toHaveBeenCalledOnce();
    state = {
      ...state,
      capabilities: {
        ...state.capabilities!,
        features: { "queue-list": { available: false, reason } },
      },
    };
    view.rerender(<SessionSendQueue session={state} agent="codex" />);
    expect(screen.queryByText("Previous workspace data")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    act(() => publishSessionInvalidation(state.client, "session", ["queue", "receipts"]));
    expect(read).toHaveBeenCalledOnce();
  },
);

it("blocks an in-flight queue after projected handback and clears retained rows on a binding change", async () => {
  state.live = {
    ...state.live!,
    executionMode: "codex-managed",
    runtimeBootId: "runtime",
    sendScope: { runtimeBootId: "runtime", workspaceId: "workspace", bindingId: "first" },
  };
  const oldRead = deferred<SessionQueue>();
  const newRead = deferred<SessionQueue>();
  const read = vi
    .mocked(state.client.sessionQueue)
    .mockReturnValueOnce(oldRead.promise)
    .mockReturnValueOnce(newRead.promise);
  const view = render(<SessionSendQueue session={state} agent="codex" />);
  state = {
    ...state,
    capabilities: {
      ...state.capabilities!,
      features: { "queue-list": { available: false, reason: "session-released" } },
    },
  };
  view.rerender(<SessionSendQueue session={state} agent="codex" />);
  await act(async () => oldRead.resolve({ data: [{ id: "old", text: "Late old reply" }] }));
  expect(screen.getByText(/handed back/)).toBeVisible();
  expect(screen.queryByText("Late old reply")).not.toBeInTheDocument();
  expect(read).toHaveBeenCalledOnce();

  const recovered = { ...state.capabilities!, features: { "queue-list": available } };
  recordCapabilityRead(recovered, nextQueueObservationOrder());
  state = { ...state, capabilities: recovered };
  view.rerender(<SessionSendQueue session={state} agent="codex" />);
  await act(async () => newRead.resolve({ data: [{ id: "new", text: "run the tests next" }] }));
  expect(screen.getByText("run the tests next")).toBeVisible();
  state = {
    ...state,
    live: { ...state.live!, sendScope: { ...state.live!.sendScope!, bindingId: "second" } },
    capabilities: {
      ...state.capabilities!,
      features: { "queue-list": { available: false, reason: "session-released" } },
    },
  };
  view.rerender(<SessionSendQueue session={state} agent="codex" />);
  expect(screen.queryByText("run the tests next")).not.toBeInTheDocument();
  expect(read).toHaveBeenCalledTimes(2);
});

it("keeps queue read resolution ordered across reader remounts", async () => {
  const snapshots =
    vi.fn<NonNullable<React.ComponentProps<typeof SessionSendQueue>["onSnapshotChange"]>>();
  const view = render(
    <SessionSendQueue key="before" session={state} agent="devin" onSnapshotChange={snapshots} />,
  );
  await screen.findByText("run the tests next");
  const first = snapshots.mock.lastCall?.[0];
  expect(first?.fresh).toBe(true);

  view.rerender(
    <SessionSendQueue key="after" session={state} agent="devin" onSnapshotChange={snapshots} />,
  );
  await screen.findByText("run the tests next");
  const second = snapshots.mock.lastCall?.[0];
  expect(second?.fresh).toBe(true);
  expect(second?.readVersion).toBeGreaterThan(first!.readVersion!);
});

it("previews a queued Worker task without the project notice and saves its edited multiline message", async () => {
  const user = userEvent.setup();
  const text =
    'Project Agent notice:\nRelease notice\n\nA second paragraph.\n\nWorker role: "Reviewer"\nReview changes.\n\nTask from your Project Agent:\nRun the queue tests.';
  state = session(state.capabilities!.features, [
    { id: "assigned", status: "pending", text },
    { id: "manual", status: "pending", text: "Project Agent notice:\nAn ordinary draft." },
  ]);
  render(<SessionSendQueue session={state} agent="deepseek-harness" />);
  const [assigned, manual] = await screen.findAllByRole("listitem");
  expect(within(assigned!).getByText("Run the queue tests.")).toHaveAttribute(
    "title",
    "Run the queue tests.",
  );
  expect(assigned).not.toHaveTextContent("Release notice");
  expect(manual).toHaveTextContent("An ordinary draft.");
  await user.click(within(assigned!).getByRole("button", { name: "Edit message" }));
  const editor = within(assigned!).getByRole("textbox", { name: "Message text" });
  await user.type(editor, "!", {
    initialSelectionStart: text.length,
    initialSelectionEnd: text.length,
  });
  await user.click(within(assigned!).getByRole("button", { name: "Save" }));
  expect(state.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-update", {
    queuedSubmissionId: "assigned",
    text: text + "!",
  });
});

it("loads and edits the Antigravity queue through the managed session routes only", async () => {
  const client = new WebClient();
  const request = vi.spyOn(client, "request").mockResolvedValue({ data: [] });
  const body = { sessionId: "session", requestId: "request", bootId: "boot", expectedRevision: 4 };
  await client.sessionQueue("session", "antigravity");
  expect(request).toHaveBeenLastCalledWith(
    "managed/queue?sessionId=session&agent=antigravity",
    undefined,
    undefined,
  );
  await dispatchSessionAction(client, "antigravity", "queue-update", {
    ...body,
    queuedSubmissionId: "item",
    text: "New text",
  });
  expect(request).toHaveBeenLastCalledWith("managed/action", {
    ...body,
    agent: "antigravity",
    operation: "queue-update",
    queuedSubmissionId: "item",
    text: "New text",
  });
  // Antigravity is a managed Agent: the host decides whether it can steer (it cannot).
  await dispatchSessionAction(client, "antigravity", "steer", body);
  expect(request).toHaveBeenLastCalledWith(
    "managed/action",
    expect.objectContaining({ agent: "antigravity", operation: "steer" }),
  );
  await expect(dispatchSessionAction(client, "cursor", "steer", body)).rejects.toThrow(
    "operation_unavailable",
  );
  expect(request).toHaveBeenCalledTimes(3);
});

it("shows an archived Antigravity draft and explicitly discards only that row", async () => {
  const user = userEvent.setup();
  const archived = {
    id: "archive",
    status: "unknown" as const,
    text: "Archived report body\nwith its original second line",
    archived: true as const,
    actions: { delete: available, update: available, reorder: available, steer: available },
  };
  const next = { id: "next", status: "pending" as const, text: "Independent message" };
  state = session(
    {
      "queue-list": available,
      "queue-delete": available,
      "queue-update": available,
      "queue-reorder": available,
      "queue-pause": available,
      "queue-resume": available,
    },
    [archived, next],
  );
  const list = vi.mocked(state.client.sessionQueue);
  render(<SessionSendQueue session={state} agent="antigravity" />);
  await user.click(await screen.findByRole("button", { name: /archived draft/i }));
  const row = screen.getByText("Archived report body with its original second line").closest("li")!;
  expect(within(row).getByText("Archived")).toBeVisible();
  expect(within(row).queryByText("Outcome unconfirmed")).not.toBeInTheDocument();
  const discard = within(row).getByRole("button", { name: /Discard archived draft:/ });
  expect(within(row).getAllByRole("button")).toEqual([
    within(row).getByRole("button", { name: "Copy text" }),
    discard,
  ]);
  expect(discard).toBeEnabled();
  const nextRow = screen.getByText("Independent message").closest("li")!;
  expect(row.querySelector(".inline-queue-number")).toBeNull();
  expect(nextRow.querySelector(".inline-queue-number")).toHaveTextContent("1");
  expect(within(nextRow).getByRole("button", { name: "Edit message" })).toBeEnabled();
  expect(within(nextRow).getByRole("button", { name: "Move up" })).toBeDisabled();
  expect(state.runSessionAction).not.toHaveBeenCalled();

  const refreshed = deferred<SessionQueue>();
  list.mockReturnValueOnce(refreshed.promise);
  vi.mocked(state.runSessionAction).mockResolvedValueOnce({ accepted: true, completed: true });
  await user.click(discard);
  expect(state.runSessionAction).not.toHaveBeenCalled();
  await user.tab();
  await user.keyboard(" ");
  expect(state.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-delete", {
    queuedSubmissionId: archived.id,
  });
  await act(async () => refreshed.resolve({ sessionId: "session", data: [next] }));
  expect(screen.queryByText("Archived")).not.toBeInTheDocument();
  expect(screen.getByText("Independent message")).toBeVisible();
});

it("does not let an archive-only Antigravity queue hold new input or offer queue actions", async () => {
  state = session(
    {
      "queue-list": available,
      "queue-delete": available,
      "queue-update": available,
      "queue-pause": available,
      "queue-resume": available,
    },
    [{ id: "archive", status: "unknown", text: "Archived text", archived: true }],
  );
  const onQueueHeld = vi.fn();
  const onSnapshotChange = vi.fn();
  render(
    <SessionSendQueue
      session={state}
      agent="antigravity"
      onQueueHeld={onQueueHeld}
      onSnapshotChange={onSnapshotChange}
    />,
  );
  await userEvent.click(await screen.findByRole("button", { name: /archived draft/i }));
  expect(screen.getByText("Archived text", { selector: "li div" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Pause queue" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Edit message" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Discard archived draft:/ })).not.toBeInTheDocument();
  expect(screen.getByText("Unavailable to discard")).toBeVisible();
  expect(onQueueHeld).not.toHaveBeenCalled();
  expect(onSnapshotChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ hasPendingItems: false }),
  );
  expect(state.runSessionAction).not.toHaveBeenCalled();
});

it.each(["devin", "antigravity"] as const)(
  "uses the shared session queue for %s and respects item status",
  async (agent) => {
    const user = userEvent.setup();
    state = session(
      {
        "queue-list": available,
        "queue-update": available,
        "queue-delete": available,
        "queue-steer": available,
        "queue-pause": available,
        "queue-resume": available,
      },
      [
        { id: "item-1", status: "pending", text: "run the tests next" },
        { id: "item-2", status: "dispatched", text: "already sent" },
      ],
    );
    state = {
      ...state,
      access: {
        ...state.access!,
        status: "approved",
        device: { advancedControl: true, send: true },
      },
    } as unknown as Session;
    const read = vi.mocked(state.client.sessionQueue);
    render(<SessionSendQueue session={state} agent={agent} />);
    const list = await screen.findByRole("list", { name: "Queued messages" });
    expect(list).toHaveTextContent("run the tests next");
    expect(screen.queryByText("Queued messages")).not.toBeInTheDocument();
    const pause = screen.getByRole("button", { name: "Pause queue" });
    expect(pause).toBeEnabled();
    expect(pause).toHaveTextContent("Pause queue");
    expect(pause).toHaveAttribute("title", "Pause queue");
    expect(list).not.toContainElement(pause);
    const region = screen.getByRole("region", { name: "Queued messages" });
    expect(region).toContainElement(list);
    expect(pause.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((row) => row.firstElementChild?.textContent),
    ).toEqual(["1", "2"]);
    expect(read).toHaveBeenCalledWith("session", agent, expect.any(AbortSignal));
    expect(screen.getAllByRole("button", { name: /Steer/ })[0]).toBeDisabled();
    expect(screen.getAllByRole("button", { name: "Remove" })[1]).toBeDisabled();
    await user.click(screen.getAllByRole("button", { name: "Edit message" })[0]!);
    const input = screen.getByRole("textbox", { name: "Message text" });
    expect(pause).toBeVisible();
    expect(list).not.toContainElement(pause);
    await user.clear(input);
    await user.type(input, "run tests first");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(state.runSessionAction).toHaveBeenLastCalledWith("queue-update", {
      queuedSubmissionId: "item-1",
      text: "run tests first",
    });
    read.mockResolvedValue({
      sessionId: "session",
      paused: true,
      requiresResume: true,
      reason: "user-paused",
      data: [{ id: "item-u", status: "unknown", text: "retired uncertain item" }],
    });
    await user.click(screen.getByRole("button", { name: "Pause queue" }));
    expect(state.runSessionAction).toHaveBeenLastCalledWith("queue-pause", {});
    const resume = await screen.findByRole("button", { name: "Resume queue" });
    expect(resume).toHaveTextContent("Resume queue");
    expect(region).toHaveAttribute("data-tone", "paused");
    expect(resume).toHaveAttribute("title", "Resume queue");
    expect(list).not.toContainElement(resume);
    expect(screen.queryByText("Queue paused")).not.toBeInTheDocument();
    expect(screen.getByText("Outcome unconfirmed")).toBeVisible();
    expect(screen.queryByText(/Check the previous outcome/i)).not.toBeInTheDocument();
    await user.click(resume);
    expect(state.runSessionAction).toHaveBeenLastCalledWith("queue-resume", {});
  },
);

it("removes a dispatched Claude attachment from the inline queue during its turn", async () => {
  const item = {
    id: "attached",
    status: "pending",
    text: "With two images",
    hasAttachments: true,
  } as const;
  state = session({ "queue-list": available, "queue-pause": available }, [item]);
  state.live = { ...state.live!, executionMode: "claude-managed", status: "running" };
  const read = vi.mocked(state.client.sessionQueue);
  render(<SessionSendQueue session={state} agent="claude-code" />);
  expect(await screen.findByText(item.text)).toBeVisible();
  expect(screen.getByRole("button", { name: "Pause queue" })).toBeEnabled();

  read.mockResolvedValue({ sessionId: "session", data: [{ ...item, status: "dispatched" }] });
  act(() => publishSessionInvalidation(state.client, "session", ["queue"]));
  await waitFor(() => expect(screen.queryByRole("list")).not.toBeInTheDocument());
  expect(screen.queryByRole("button", { name: "Pause queue" })).not.toBeInTheDocument();

  read.mockResolvedValue({ sessionId: "session", data: [{ ...item, status: "unknown" }] });
  act(() => publishSessionInvalidation(state.client, "session", ["queue"]));
  expect(await screen.findByText(item.text)).toBeVisible();
  expect(screen.getByText("Outcome unconfirmed")).toBeVisible();
});

it("keeps a single item visible through an automatic reread and retries a failed read from the whole queue control", async () => {
  state = session({ ...state.capabilities!.features, "queue-pause": available });
  const read = vi.mocked(state.client.sessionQueue);
  render(<SessionSendQueue session={state} agent="devin" />);
  const list = await screen.findByRole("list", { name: "Queued messages" });
  expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Pause queue" })).toBeEnabled();

  let rejectRead!: (reason: Error) => void;
  const pending = new Promise<SessionQueue>((_resolve, reject) => (rejectRead = reject));
  read.mockReturnValueOnce(pending);
  act(() => publishSessionInvalidation(state.client, state.selected, ["queue"]));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(list).toHaveTextContent("run the tests next");
  const pause = screen.getByRole("button", { name: "Pause queue" });
  expect(pause).toBeDisabled();
  expect(pause).not.toHaveAttribute("title");
  expect(screen.queryByRole("button", { name: /refresh|retry/i })).not.toBeInTheDocument();

  await act(async () => rejectRead(new Error("queue read failed")));
  const retry = await screen.findByRole("button", { name: "Retry" });
  expect(retry).toBeEnabled();
  expect(retry).toHaveAttribute("title", "Retry");
  expect(screen.getByRole("region", { name: "Queued messages" })).toHaveAttribute(
    "data-tone",
    "retry",
  );
  expect(list).not.toContainElement(retry);
  expect(
    within(list)
      .getAllByRole("button")
      .every((button) => button.hasAttribute("disabled")),
  ).toBe(true);
  read.mockResolvedValueOnce({
    data: [{ id: "item-2", status: "pending", text: "updated queue" }],
  });
  await userEvent.click(retry);
  expect(await within(list).findByText("updated queue")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Pause queue" })).toBeEnabled();
  expect(state.runSessionAction).not.toHaveBeenCalled();
});

it.each([
  ["zh-CN", "暂停队列", "队列"],
  ["zh-Hant", "暫停佇列", "佇列"],
  ["en-US", "Pause queue", "Queue"],
  ["ja-JP", "キューを一時停止", "キュー"],
] as const)(
  "keeps the full queue action name with the compact label in %s",
  async (locale, label, short) => {
    state = session({ ...state.capabilities!.features, "queue-pause": available });
    state.locale = locale;
    render(<SessionSendQueue session={state} agent="devin" />);
    const pause = await screen.findByRole("button", { name: label });
    expect(pause).toHaveAttribute("title", label);
    expect(within(pause).getByText(short, { exact: true })).toHaveAttribute("aria-hidden", "true");
    expect(within(pause).getByText(label, { exact: true })).toHaveAttribute("aria-hidden", "true");
  },
);

it("offers retry beside the short error when the first queue read fails", async () => {
  vi.mocked(state.client.sessionQueue).mockRejectedValueOnce(new Error("queue read failed"));
  render(<SessionSendQueue session={state} agent="devin" />);
  const retry = await screen.findByRole("button", { name: "Retry" });
  expect(retry).toBeEnabled();
  expect(within(retry).getAllByText("Retry", { exact: true })).toHaveLength(2);
  expect(screen.getByRole("status")).toBeVisible();
  expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
  await userEvent.click(retry);
  expect(await screen.findByRole("listitem")).toHaveTextContent("run the tests next");
});

it("paints the paused tone when a paused host schedule offers resume", async () => {
  state = session({
    ...state.capabilities!.features,
    "queue-pause": available,
    "queue-resume": available,
  });
  state.live = {
    ...state.live!,
    schedule: { paused: true, reason: "user-paused", revision: 3 },
  } as NonNullable<Session["live"]>;
  const { rerender } = render(<SessionSendQueue session={state} agent="devin" />);
  expect(await screen.findByRole("button", { name: "Resume queue" })).toBeEnabled();
  const region = screen.getByRole("region", { name: "Queued messages" });
  expect(region).toHaveAttribute("data-tone", "paused");

  rerender(<SessionSendQueue session={state} agent="devin" composerLocked />);
  expect(within(region).queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();
  expect(region).toHaveAttribute("data-tone", "paused");
});

it.each([
  ["resume unavailable", { available: false }, "pending"],
  ["only dispatched items remain", available, "dispatched"],
] as const)(
  "keeps both actions hidden for an unverified paused host schedule (%s)",
  async (_case, resume, status) => {
    state = session(
      { ...state.capabilities!.features, "queue-pause": available, "queue-resume": resume },
      [{ id: "item", text: "run the tests next", status }],
    );
    state.live = {
      ...state.live!,
      schedule: { paused: true, reason: "user", revision: 3 },
    } as NonNullable<Session["live"]>;
    render(<SessionSendQueue session={state} agent="devin" />);
    expect(await screen.findByText("run the tests next")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Pause queue" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();
    expect(state.runSessionAction).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Queued messages" })).toHaveAttribute(
      "data-tone",
      "paused",
    );
  },
);

it("keeps both actions hidden during scheduled quota recovery", async () => {
  state = session({ ...state.capabilities!.features, "queue-pause": available });
  state.live = {
    ...state.live!,
    schedule: { paused: true, reason: "usage-limit", revision: 3 },
    usageLimit: { continueAt: Date.now() + 60_000 },
  } as NonNullable<Session["live"]>;
  render(<SessionSendQueue session={state} agent="devin" />);
  expect(await screen.findByText("run the tests next")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Pause queue" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();
});

it.each(["devin", "antigravity"] as const)(
  "hides the empty unpaused queue bar for %s",
  async (agent) => {
    state = session(
      {
        "queue-list": available,
        "queue-pause": available,
        "queue-resume": available,
      },
      [],
    );
    const { container } = render(<SessionSendQueue session={state} agent={agent} />);
    await vi.waitFor(() => {
      expect(state.client.sessionQueue).toHaveBeenCalledWith(
        "session",
        agent,
        expect.any(AbortSignal),
      );
    });
    expect(container).toBeEmptyDOMElement();
  },
);

it("moves a serial queued message up with a complete pending permutation", async () => {
  const user = userEvent.setup();
  state = session(
    {
      "queue-list": available,
      "queue-reorder": available,
    },
    [
      { id: "first", status: "pending", text: "First message" },
      { id: "sent", status: "dispatched", text: "Already sent" },
      { id: "second", status: "pending", text: "Second message" },
    ],
  );
  const provider = sessionProviderDeclaration("devin")!;
  state.capabilities!.provider = {
    ...provider,
    queue: { actions: ["list", "reorder", "pause", "resume"] },
  };
  render(<SessionSendQueue session={state} agent="devin" />);
  const [first, dispatched, second] = await screen.findAllByRole("button", { name: "Move up" });
  expect(first).toBeDisabled();
  expect(dispatched).toBeDisabled();
  expect(second).toBeEnabled();
  await user.click(second!);
  expect(state.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-reorder", {
    queuedSubmissionIds: ["second", "first"],
  });
});

it("routes a reorder from the basic composer to the managed queue", async () => {
  const client = new WebClient();
  const request = vi.spyOn(client, "request").mockResolvedValue({ accepted: true });
  const body = {
    sessionId: "session",
    requestId: "request",
    bootId: "boot",
    expectedRevision: 4,
    queuedSubmissionIds: ["second", "first"],
  };
  await dispatchSessionAction(client, "devin", "queue-reorder", body);
  expect(request).toHaveBeenCalledExactlyOnceWith("managed/action", {
    ...body,
    agent: "devin",
    operation: "queue-reorder",
  });
});

it.each([false, true])(
  "keeps an oversized basic queue message unsent and its edit intact (host limit advertised: %s)",
  async (advertised) => {
    state.capabilities!.features["queue-add"] = available;
    state.capabilities!.provider = {
      composer: { surface: "basic" },
      history: { readState: false },
      operations: { execution: false },
      controls: ["send"],
      contextUsage: "unsupported",
      queue: { actions: ["list", "add", "update", "pause", "resume"] },
    } as unknown as NonNullable<Session["capabilities"]>["provider"];
    if (advertised) {
      state.access!.messageTextLimitBytes = SESSION_MESSAGE_LIMITS.bytes;
      state.live!.messageTextLimitBytes = sessionMessageLimit(undefined);
    }
    const limit = sessionMessageLimit(
      state.access!.messageTextLimitBytes,
      state.live!.messageTextLimitBytes,
    );
    const oversized = "中".repeat(Math.floor(limit / 3) + 1);
    const setMessage = vi.fn();
    function BasicQueue({ message }: { message: string }) {
      const { action, list } = useBasicSendQueue({
        ...state,
        current: {
          id: state.selected,
          workspace_id: "workspace",
          agent: "devin",
          archived: false,
          sidechain: false,
          availability: "readable",
        },
        message,
        setMessage,
      });
      return (
        <>
          {action}
          {list}
        </>
      );
    }
    const view = render(<BasicQueue message={oversized} />);
    const add = screen.getByRole("button", { name: "Queue for automatic execution" });
    expect(add).toBeDisabled();
    fireEvent.click(add);
    expect(setMessage).not.toHaveBeenCalled();
    expect(state.runSessionAction).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole("button", { name: "Edit message" }));
    const input = screen.getByRole("textbox", { name: "Message text" });
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.change(input, { target: { value: oversized } });
    expect(input).toHaveValue(oversized);
    expect(save).toBeDisabled();
    fireEvent.submit(input.closest("form")!);
    expect(state.runSessionAction).not.toHaveBeenCalled();
    expect(input).toHaveValue(oversized);

    const queued = "中".repeat(Math.floor(limit / 3));
    fireEvent.change(input, { target: { value: queued } });
    expect(save).toBeEnabled();
    await userEvent.click(save);
    expect(state.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-update", {
      queuedSubmissionId: "item-1",
      text: queued,
    });
    view.rerender(<BasicQueue message={queued} />);
    expect(add).toBeEnabled();
    await userEvent.click(add);
    expect(state.runSessionAction).toHaveBeenLastCalledWith("queue-add", { text: queued });
    expect(setMessage).toHaveBeenCalledExactlyOnceWith("");
  },
);

it.each([
  ["zh-CN", "待发队列"],
  ["zh-Hant", "待發佇列"],
  ["en-US", "Queued messages"],
  ["ja-JP", "送信待ちキュー"],
] as const)("names the Codex queue without a visible heading in %s", async (locale, label) => {
  state.locale = locale;
  state.live = { ...state.live!, executionMode: "codex-managed" };
  render(<SessionSendQueue session={state} agent="codex" />);
  const list = await screen.findByRole("list", { name: label });
  expect(within(list).getByRole("listitem")).toHaveTextContent("run the tests next");
  expect(within(list).queryByText("1", { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByText(label)).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /Pause queue|Resume queue/ }),
  ).not.toBeInTheDocument();
});

describe("DSH queued messages above the composer", () => {
  it("lists what waits for the next turn, steers one in or withdraws it", async () => {
    const user = userEvent.setup();
    render(<SessionSendQueue session={state} agent="deepseek-harness" />);
    const list = await screen.findByRole("list", { name: "Queued messages" });
    expect(list).toHaveTextContent("run the tests next");
    expect(screen.queryByText("Queued messages")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pause queue" })).not.toBeInTheDocument();
    expect(state.client.sessionQueue).toHaveBeenCalledWith(
      "session",
      "deepseek-harness",
      expect.any(AbortSignal),
    );
    const steer = screen.getByRole("button", { name: "Steer" });
    expect(steer).toHaveAttribute("title", "Steer");
    await user.click(steer);
    expect(state.runSessionAction).toHaveBeenLastCalledWith("queue-steer", {
      queuedSubmissionId: "item-1",
    });
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(state.runSessionAction).toHaveBeenLastCalledWith("queue-delete", {
      queuedSubmissionId: "item-1",
    });
  });

  it("uses the same Japanese name for the steer button and its tooltip", async () => {
    state.locale = "ja-JP";
    render(<SessionSendQueue session={state} agent="deepseek-harness" />);
    const steer = await screen.findByRole("button", { name: "今すぐ反映" });
    expect(steer).toBeEnabled();
    expect(steer).toHaveAttribute("title", "今すぐ反映");
  });

  it("announces an oversized queue as a short status without offering retry", async () => {
    render(<SessionSendQueue session={state} agent="deepseek-harness" />);
    await screen.findByText("run the tests next");
    vi.mocked(state.client.sessionQueue).mockRejectedValueOnce(
      new ApiError(409, "queue_too_large"),
    );
    act(() => publishSessionInvalidation(state.client, state.selected, ["queue"]));
    expect(await screen.findByRole("status")).toHaveTextContent(/^Queue too large$/);
    expect(screen.getByText("run the tests next")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("keeps declared item actions visible when the host fences them", async () => {
    const user = userEvent.setup();
    state = session(
      {
        "queue-list": available,
        "queue-update": available,
        "queue-delete": { available: false, reason: "session-busy" },
        "queue-steer": available,
      },
      [
        {
          id: "item-1",
          text: "run the tests next",
          actions: { steer: { available: false, reason: "dsh-runtime-offline" } },
        },
      ],
    );
    render(<SessionSendQueue session={state} agent="deepseek-harness" />);
    await screen.findByText("run the tests next");
    const steer = screen.getByRole("button", { name: /Steer/ });
    const remove = screen.getByRole("button", { name: "Remove" });
    expect(steer).toBeDisabled();
    expect(steer).not.toHaveAttribute("title");
    expect(remove).toBeDisabled();
    expect(remove).not.toHaveAttribute("title");
    await user.click(steer);
    await user.click(remove);
    expect(state.runSessionAction).not.toHaveBeenCalled();
  });

  it("uses the declared queue actions and falls back when a legacy host omits them", () => {
    const declared = sessionProviderDeclaration("deepseek-harness")!;
    const selected = { id: "session", agent: "deepseek-harness" } as const;
    const legacy = sessionProviderCapabilities("deepseek-harness");
    const resolved = resolveSessionProvider(selected, { sessionId: selected.id, provider: legacy });
    expect(sessionQueuePanel(selected.agent, resolved)?.actions).toContain("steer");
    expect(sessionQueuePanel(selected.agent, { ...declared, queue: undefined })).toBeUndefined();
    expect(
      sessionQueuePanel("deepseek-harness", { ...declared, queue: { actions: ["list"] } }),
    ).toBeUndefined();
    expect(sessionQueuePanel("claude-code")).toBeUndefined();
  });

  it("saves the queued edit on Enter and keeps Shift+Enter newlines", async () => {
    const user = userEvent.setup();
    render(<SessionSendQueue session={state} agent="deepseek-harness" />);
    await user.click(await screen.findByRole("button", { name: "Edit message" }));
    const input = screen.getByRole("textbox", { name: "Message text" });
    await user.clear(input);
    await user.keyboard("run the tests{Shift>}{Enter}{/Shift}then send the report");
    const text = "run the tests\nthen send the report";
    expect(input).toHaveValue(text);
    expect(state.runSessionAction).not.toHaveBeenCalled();

    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Enter", repeat: true });
    expect(state.runSessionAction).not.toHaveBeenCalled();

    await user.keyboard("{Enter}");
    expect(state.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-update", {
      queuedSubmissionId: "item-1",
      text,
    });
  });

  it.each([
    ["mouse and keyboard", false, "run the tests next", 1],
    ["touch", true, "run the tests next\n", 0],
  ] as const)("handles Enter in the queued editor on %s", async (_surface, coarse, text, calls) => {
    const pointer = new EventTarget() as MediaQueryList;
    Object.defineProperty(pointer, "matches", { value: coarse });
    const nativeMatchMedia = window.matchMedia.bind(window);
    const matchMedia = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) =>
        query === "(pointer: coarse)" ? pointer : nativeMatchMedia(query),
      );
    // Keep the editor open so the Enter key's default behavior is observable.
    vi.mocked(state.runSessionAction).mockResolvedValue(undefined);
    try {
      const user = userEvent.setup();
      render(<SessionSendQueue session={state} agent="deepseek-harness" />);
      await user.click(await screen.findByRole("button", { name: "Edit message" }));
      const input = screen.getByRole("textbox", { name: "Message text" });

      await user.keyboard("{End}{Enter}");

      expect(input).toHaveValue(text);
      expect(state.runSessionAction).toHaveBeenCalledTimes(calls);
    } finally {
      matchMedia.mockRestore();
    }
  });

  it("marks a message with images and keeps it out of editing", async () => {
    const user = userEvent.setup();
    state = session(
      {
        "queue-list": available,
        "queue-update": available,
        "queue-delete": available,
        "queue-steer": available,
      },
      [{ id: "item-1", status: "pending", text: "", hasAttachments: true }],
    );
    render(<SessionSendQueue session={state} agent="deepseek-harness" />);
    expect(await screen.findByRole("img", { name: /cannot be edited/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit message" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(state.runSessionAction).toHaveBeenLastCalledWith("queue-delete", {
      queuedSubmissionId: "item-1",
    });
  });

  it("reads the queue again when the host reports a queue change, not on every live update", async () => {
    const { rerender } = render(<SessionSendQueue session={state} agent="deepseek-harness" />);
    await screen.findByRole("list", { name: "Queued messages" });
    expect(state.client.sessionQueue).toHaveBeenCalledTimes(1);
    // Streamed text changes the live revision many times a second.
    state = { ...state, live: { sessionId: "session", revision: 99 } } as unknown as Session;
    rerender(<SessionSendQueue session={state} agent="deepseek-harness" />);
    expect(state.client.sessionQueue).toHaveBeenCalledTimes(1);
    publishSessionInvalidation(state.client, "session", ["queue"]);
    await vi.waitFor(() => expect(state.client.sessionQueue).toHaveBeenCalledTimes(2));
  });

  it("shows a message queued while the host still turned reads away", async () => {
    state = session({ "queue-list": available }, []);
    const { container } = render(<SessionSendQueue session={state} agent="deepseek-harness" />);
    await vi.waitFor(() => expect(state.client.sessionQueue).toHaveBeenCalledTimes(1));
    expect(container).toBeEmptyDOMElement();
    // DSH reports the new message while the control that queued it is still being admitted.
    const read = vi.mocked(state.client.sessionQueue);
    read.mockRejectedValueOnce(new ApiError(409, "operation_busy"));
    read.mockResolvedValue({
      sessionId: "session",
      data: [{ id: "item-1", status: "pending", text: "run the tests next" }],
    } as never);
    publishSessionInvalidation(state.client, "session", ["queue"]);
    expect(await screen.findByRole("list", { name: "Queued messages" })).toHaveTextContent(
      "run the tests next",
    );
    // A settled control on this session is read again as well.
    publishSessionInvalidation(state.client, "session", ["receipts"]);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4));
  });

  it("explains a transient queue read failure and lets the host be retried", async () => {
    state = session({ "queue-list": available }, []);
    const { container, rerender } = render(
      <SessionSendQueue session={state} agent="deepseek-harness" />,
    );
    await vi.waitFor(() => expect(state.client.sessionQueue).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    state = session({ "queue-list": { available: false, reason: "dsh-runtime-offline" } });
    rerender(<SessionSendQueue session={state} agent="deepseek-harness" />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "The send queue is temporarily unavailable.",
    );
    const retry = screen.getByRole("button", { name: "Retry" });
    const read = vi.mocked(state.client.sessionQueue);
    read.mockResolvedValue({
      sessionId: "session",
      data: [{ id: "item-1", status: "pending", text: "retried queue" }],
    });
    await userEvent.click(retry);
    expect(await screen.findByText("retried queue")).toBeVisible();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("uses a quiet explanation when the host does not provide a queue", async () => {
    state = session({});
    const { container } = render(<SessionSendQueue session={state} agent="deepseek-harness" />);
    await vi.waitFor(() => expect(state.client.sessionQueue).not.toHaveBeenCalled());
    expect(container).toHaveTextContent("This session's host does not provide a send queue.");
    expect(screen.queryByRole("button", { name: /queue/i })).not.toBeInTheDocument();
  });

  it("hides an already loaded queue immediately when the device loses queue access", async () => {
    const { container, rerender } = render(
      <SessionSendQueue session={state} agent="deepseek-harness" />,
    );
    expect(await screen.findByText("run the tests next")).toBeVisible();
    const read = vi.mocked(state.client.sessionQueue);
    state = {
      ...state,
      access: { ...state.access!, device: { ...state.access!.device!, advancedControl: false } },
    };
    rerender(<SessionSendQueue session={state} agent="deepseek-harness" />);
    expect(screen.queryByText("run the tests next")).not.toBeInTheDocument();
    expect(container).toBeEmptyDOMElement();
    expect(read).toHaveBeenCalledOnce();
  });
});

describe("P31 inline queue without whole-queue bay when stop-pauses-queue is available", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    return { promise, resolve, reject };
  }

  it("removes the left pause/resume control bay while keeping numbered rows, per-item actions, and amber paused styling", async () => {
    const reportRecovery = vi.fn();
    const firstRead = deferred<SessionQueue>();
    state = session({
      "queue-list": available,
      "queue-update": available,
      "queue-delete": available,
      "queue-steer": available,
      "queue-reorder": available,
      "queue-pause": available,
      "queue-resume": available,
      "stop-pauses-queue": available,
    });
    vi.mocked(state.client.sessionQueue).mockReturnValueOnce(firstRead.promise);

    const { container, rerender } = render(
      <InlineQueueRecoveryContext value={reportRecovery}>
        <SessionSendQueue session={state} agent="devin" />
      </InlineQueueRecoveryContext>,
    );
    await act(async () => {
      firstRead.resolve({
        sessionId: "session",
        paused: false,
        data: [
          { id: "item-1", status: "pending", text: "First queued task" },
          { id: "item-2", status: "pending", text: "Second queued task" },
        ],
      });
      await Promise.resolve();
    });

    const region = screen.getByRole("region", { name: "Queued messages" });
    expect(region).toHaveAttribute("data-tone", "running");
    expect(container.querySelector(".inline-queue-control")).toBeNull();
    expect(screen.queryByRole("button", { name: "Pause queue" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();
    const list = screen.getByRole("list", { name: "Queued messages" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((row) => row.querySelector(".inline-queue-number")?.textContent),
    ).toEqual(["1", "2"]);
    expect(within(list).getAllByRole("button", { name: "Remove" })).toHaveLength(2);
    expect(within(list).getAllByRole("button", { name: "Edit message" })).toHaveLength(2);

    // Paused state paints amber tone (left stripe + amber indices) with zero whole-queue buttons
    // and leaves InlineQueueRecoveryContext ownership to the composer.
    const pausedRead = deferred<SessionQueue>();
    vi.mocked(state.client.sessionQueue).mockReturnValueOnce(pausedRead.promise);
    state = {
      ...state,
      live: {
        ...state.live!,
        status: "idle",
        schedule: { paused: true, reason: "cancelled", revision: 5 },
      } as NonNullable<Session["live"]>,
    };
    rerender(
      <InlineQueueRecoveryContext value={reportRecovery}>
        <SessionSendQueue session={state} agent="devin" />
      </InlineQueueRecoveryContext>,
    );
    await act(async () => {
      pausedRead.resolve({
        sessionId: "session",
        paused: true,
        requiresResume: true,
        data: [
          { id: "item-1", status: "pending", text: "First queued task" },
          { id: "item-2", status: "pending", text: "Second queued task" },
        ],
      });
      await Promise.resolve();
    });

    expect(region).toHaveAttribute("data-tone", "paused");
    expect(container.querySelector(".inline-queue-control")).toBeNull();
    expect(screen.queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pause queue" })).not.toBeInTheDocument();
    expect(reportRecovery).not.toHaveBeenCalledWith("session");

    // Composer-locked standalone card keeps amber paused tone without a left bay (spec §1.2 / §4.2 Row D).
    rerender(
      <InlineQueueRecoveryContext value={reportRecovery}>
        <SessionSendQueue session={state} agent="devin" composerLocked />
      </InlineQueueRecoveryContext>,
    );
    expect(region).toHaveAttribute("data-tone", "paused");
    expect(container.querySelector(".inline-queue-control")).toBeNull();
  });

  it("keeps amber paused visuals on usage-limit auto-continue without showing whole-queue controls", async () => {
    const read = deferred<SessionQueue>();
    state = session({
      "queue-list": available,
      "queue-delete": available,
      "queue-pause": available,
      "queue-resume": available,
      "stop-pauses-queue": available,
    });
    state.live = {
      ...state.live!,
      status: "idle",
      schedule: { paused: true, reason: "usage-limit", revision: 6 },
      usageLimit: { continueAt: Date.now() + 60_000 },
    } as NonNullable<Session["live"]>;
    vi.mocked(state.client.sessionQueue).mockReturnValueOnce(read.promise);

    const { container } = render(<SessionSendQueue session={state} agent="devin" />);
    await act(async () => {
      read.resolve({
        sessionId: "session",
        paused: true,
        data: [{ id: "item-1", status: "pending", text: "Wait for quota reset" }],
      });
      await Promise.resolve();
    });

    const region = screen.getByRole("region", { name: "Queued messages" });
    expect(region).toHaveAttribute("data-tone", "paused");
    expect(container.querySelector(".inline-queue-control")).toBeNull();
    expect(screen.queryByRole("button", { name: "Pause queue" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resume queue" })).not.toBeInTheDocument();
  });

  it("uses lightweight inline retry without a left control bay when reading the queue fails", async () => {
    const initialFail = deferred<SessionQueue>();
    const recovered = deferred<SessionQueue>();
    const rereadFail = deferred<SessionQueue>();
    state = session({
      "queue-list": available,
      "queue-delete": available,
      "queue-pause": available,
      "queue-resume": available,
      "stop-pauses-queue": available,
    });
    vi.mocked(state.client.sessionQueue)
      .mockReturnValueOnce(initialFail.promise)
      .mockReturnValueOnce(recovered.promise)
      .mockReturnValueOnce(rereadFail.promise);

    const { container } = render(<SessionSendQueue session={state} agent="devin" />);
    await act(async () => {
      initialFail.reject(new Error("network failed"));
      await Promise.resolve();
    });

    // Empty snapshot failure: single row short status + inline Retry button, NO left control bay.
    expect(container.querySelector(".inline-queue-control")).toBeNull();
    expect(screen.getByRole("status")).toBeVisible();
    const emptyRetry = screen.getByRole("button", { name: "Retry" });
    expect(emptyRetry).toBeEnabled();

    act(() => {
      fireEvent.click(emptyRetry);
    });
    await act(async () => {
      recovered.resolve({
        sessionId: "session",
        data: [{ id: "item-1", status: "pending", text: "Recovered row" }],
      });
      await Promise.resolve();
    });
    expect(screen.getByText("Recovered row")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();

    // Cached rows failure: rows stay visible with disabled item buttons + lightweight Retry icon, NO left bay.
    act(() => {
      publishSessionInvalidation(state.client, state.selected, ["queue"]);
    });
    await act(async () => {
      rereadFail.reject(new Error("reread failed"));
      await Promise.resolve();
    });
    expect(container.querySelector(".inline-queue-control")).toBeNull();
    expect(screen.getByText("Recovered row")).toBeVisible();
    expect(screen.getByRole("button", { name: "Remove" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
    expect(screen.getByRole("status")).toHaveClass("sr-only");
  });

  it("retains the left pause/resume control bay when talking to an older host without stop-pauses-queue", async () => {
    const read = deferred<SessionQueue>();
    state = session({
      "queue-list": available,
      "queue-delete": available,
      "queue-pause": available,
      "queue-resume": available,
      "stop-pauses-queue": { available: false },
    });
    vi.mocked(state.client.sessionQueue).mockReturnValueOnce(read.promise);

    const { container } = render(<SessionSendQueue session={state} agent="devin" />);
    await act(async () => {
      read.resolve({
        sessionId: "session",
        data: [{ id: "item-1", status: "pending", text: "Older host row" }],
      });
      await Promise.resolve();
    });

    expect(container.querySelector(".inline-queue-control")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Pause queue" })).toBeEnabled();
  });

  it("keeps paused amber tone and disabled Resume queue button on older hosts when experimentalEnabled is false", async () => {
    const read = deferred<SessionQueue>();
    state = session({
      "queue-list": available,
      "queue-delete": available,
      "queue-pause": available,
      "queue-resume": available,
    });
    state.access = { ...state.access!, experimentalEnabled: false };
    state.live = {
      ...state.live!,
      status: "idle",
      schedule: { paused: true, reason: "user-paused", revision: 2 },
    } as Session["live"];
    vi.mocked(state.client.sessionQueue).mockReturnValueOnce(read.promise);

    const { container } = render(<SessionSendQueue session={state} agent="devin" />);
    const payload: SessionQueue = {
      sessionId: "session",
      paused: true,
      requiresResume: true,
      data: [{ id: "item-1", status: "pending", text: "Paused older host row" }],
    };
    await act(async () => {
      read.resolve(payload);
      await read.promise;
    });

    const region = screen.getByRole("region", { name: "Queued messages" });
    expect(region).toHaveAttribute("data-tone", "paused");
    expect(container.querySelector(".inline-queue-control")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Resume queue" })).toBeDisabled();
  });
});
