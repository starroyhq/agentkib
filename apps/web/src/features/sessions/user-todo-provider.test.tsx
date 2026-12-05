import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  publishUserTodoUpdate,
  UserTodoHome,
  UserTodoList,
  UserTodoProvider,
} from "@agentkib/session-ui";
import {
  WebClient,
  type Access,
  type ConversationTaskSummary,
  type UserTodoEntry,
  type UserTodoMutationRequest,
} from "@agentkib/web-client";

const todo: UserTodoEntry = {
  id: "decision",
  workspaceId: "workspace",
  number: 1,
  revision: 1,
  title: "Choose a plan",
  kind: "decision",
  body: "The source text",
  leadNote: "The lead note",
  options: [
    { id: "a", label: "Plan A" },
    { id: "b", label: "Plan B" },
  ],
  urgency: "blocking",
  source: { state: "active" },
  state: "open",
  deferred: false,
  createdAt: "2026-12-05T01:00:00.000Z",
  updatedAt: "2026-12-05T01:00:00.000Z",
};

const access = {
  status: "approved",
  taskSummaryVersion: 1,
  protocolVersion: 2,
  device: { id: "fixture", send: true },
} as Access;

function projection(entries: UserTodoEntry[], version = "initial"): ConversationTaskSummary {
  const empty = { entries: [], count: 0 };
  return {
    version,
    coverage: { complete: true, sources: [] },
    groups: {
      pendingApproval: empty,
      pendingAnswer: empty,
      running: empty,
      needsReview: empty,
      failed: empty,
      completed: empty,
    },
    userTodos: { entries, count: entries.filter((entry) => entry.state === "open").length },
  };
}

async function prepare(
  dispatch: (input: UserTodoMutationRequest) => Promise<Response>,
  initial = projection([todo]),
  history = vi.fn(),
) {
  const received = vi.fn(dispatch);
  let snapshot = initial;
  const transport = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(typeof url === "string" ? url : url.toString(), "https://fixture.test");
    if (path.pathname.endsWith("/access")) return Response.json(access);
    if (path.pathname.endsWith("/catalog")) return Response.json({ taskSummary: snapshot });
    if (path.pathname.endsWith("/user-todo")) {
      return init?.method === "POST"
        ? received(JSON.parse(String(init.body)))
        : history(path.searchParams);
    }
    throw new Error("Unexpected route");
  });
  const client = new WebClient(transport);
  await client.access();
  return {
    client,
    received,
    view: (rights = access, online = true) => (
      <UserTodoProvider client={client} access={rights} online={online}>
        <UserTodoList locale="en-US" />
      </UserTodoProvider>
    ),
    advance(entries: UserTodoEntry[], version: string) {
      snapshot = projection(entries, version);
      act(() => publishUserTodoUpdate(client, { taskSummary: snapshot }));
    },
  };
}

async function chooseFirst() {
  fireEvent.click(await screen.findByRole("button", { name: /Plan A/ }));
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
}

afterEach(cleanup);

it("removes an accepted decision and sends an authorized revision and request id", async () => {
  const host = await prepare(async () => {
    host.advance([], "done");
    return Response.json({ accepted: true, todo: { ...todo, state: "done" } });
  });
  render(host.view());
  await chooseFirst();
  await waitFor(() => expect(screen.queryByText(todo.title)).not.toBeInTheDocument());
  expect(host.received).toHaveBeenCalledExactlyOnceWith({
    action: "choose",
    id: todo.id,
    revision: todo.revision,
    optionId: "a",
    requestId: expect.any(String),
  });
});

it("retains a definitively refused choice and uses a new request id on the next explicit submit", async () => {
  const failed: UserTodoEntry = {
    ...todo,
    revision: 3,
    updatedAt: "2026-12-05T01:05:00.000Z",
    delivery: { state: "not-dispatched" },
  };
  const host = await prepare(async () => {
    host.advance([failed], "failed");
    return Response.json({ accepted: true, todo: failed });
  });
  render(host.view());
  await chooseFirst();
  await screen.findByText("Not delivered");
  await waitFor(() => expect(screen.getByRole("button", { name: "Submit" })).toBeEnabled());
  expect(screen.getByRole("button", { name: /Plan A/ })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  await waitFor(() => expect(host.received).toHaveBeenCalledTimes(2));
  expect(host.received.mock.calls[1]?.[0]).toMatchObject({ revision: 3, optionId: "a" });
  expect(host.received.mock.calls[1]?.[0].requestId).not.toBe(
    host.received.mock.calls[0]?.[0].requestId,
  );
});

it("holds a lost response as unconfirmed through an open snapshot without retrying", async () => {
  const host = await prepare(async () => {
    throw new TypeError("connection lost");
  });
  render(host.view());
  await chooseFirst();
  await screen.findByText("Chosen · Delivery unconfirmed");
  host.advance([todo], "refreshed-open");
  const send = screen.queryByRole("button", { name: "Submit" });
  if (send) {
    expect(send).toBeDisabled();
    fireEvent.click(send);
  }
  expect(host.received).toHaveBeenCalledTimes(1);
});

it("keeps an open decision readable and preserves its selection while the device is offline", async () => {
  const host = await prepare(async () => Response.json({ accepted: true }));
  const view = render(host.view());
  fireEvent.click(await screen.findByRole("button", { name: /Plan A/ }));
  expect(screen.getByRole("button", { name: "Submit" })).toBeEnabled();

  view.rerender(host.view(access, false));
  expect(screen.getByText(todo.body)).toBeVisible();
  expect(screen.getByRole("button", { name: /Plan A/ })).toHaveAttribute("aria-pressed", "true");
  const submit = screen.getByRole("button", { name: "Submit" });
  expect(submit).toBeDisabled();
  expect(screen.getByRole("button", { name: "Defer" })).toBeDisabled();
  fireEvent.click(submit);
  expect(host.received).not.toHaveBeenCalled();

  view.rerender(host.view());
  expect(submit).toBeEnabled();
});

it.each([true, false])(
  "unlocks a decision after the host confirms a lost defer(%s) response",
  async (on) => {
    const before = { ...todo, deferred: !on };
    const host = await prepare(
      async () => {
        throw new TypeError("connection lost");
      },
      projection([before]),
    );
    render(host.view());
    const defer = await screen.findByRole("button", { name: "Defer" });
    fireEvent.click(defer);
    await screen.findByText("Outcome unconfirmed");
    expect(defer).toBeDisabled();
    expect(host.received).toHaveBeenCalledExactlyOnceWith({
      action: "defer",
      on,
      id: todo.id,
      revision: todo.revision,
      requestId: expect.any(String),
    });

    host.advance([{ ...before, deferred: on, updatedAt: "2026-12-05T01:01:00.000Z" }], "confirmed");
    expect(screen.queryByText("Outcome unconfirmed")).not.toBeInTheDocument();
    expect(defer).toHaveAttribute("aria-pressed", String(on));
    expect(defer).toBeEnabled();
    expect(screen.getByRole("button", { name: /Plan A/ })).toBeEnabled();
    expect(host.received).toHaveBeenCalledTimes(1);
  },
);

it("clears an authorization-bound open item immediately, without remounting its surrounding UI", async () => {
  const host = await prepare(async () => Response.json({ accepted: true }));
  const view = (rights: Access) => (
    <UserTodoProvider client={host.client} access={rights}>
      <input aria-label="Draft" defaultValue="old draft" />
      <UserTodoList locale="en-US" />
    </UserTodoProvider>
  );
  const result = render(view(access));
  await screen.findByRole("article", { name: todo.title });
  fireEvent.change(screen.getByRole("textbox", { name: "Draft" }), {
    target: { value: "preserve draft" },
  });
  result.rerender(view({ ...access, taskSummaryVersion: undefined }));
  expect(screen.queryByText(todo.title)).not.toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Draft" })).toHaveValue("preserve draft");
});

it("reads archived items on demand and paginates with the original workspace", async () => {
  const done = { ...todo, title: "Archived first", state: "done" };
  const history = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ entries: [done], nextCursor: "cursor" }))
    .mockResolvedValueOnce(
      Response.json({ entries: [{ ...done, id: "second", title: "Archived second" }] }),
    );
  const host = await prepare(
    async () => Response.json({ accepted: true }),
    projection([]),
    history,
  );
  render(
    <UserTodoProvider client={host.client} access={access}>
      <UserTodoHome locale="en-US" workspaces={[{ id: "workspace", name: "Sandbox" }]} />
    </UserTodoProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Resolved" }));
  const section = within(screen.getByRole("region", { name: "To-dos" }));
  await section.findByRole("article", { name: "Archived first" });
  fireEvent.click(section.getByRole("button", { name: "Load more" }));
  await section.findByRole("article", { name: "Archived second" });
  expect(history.mock.calls.map(([query]) => [...query.entries()])).toEqual([
    [["workspaceId", "workspace"]],
    [
      ["workspaceId", "workspace"],
      ["cursor", "cursor"],
    ],
  ]);
});

it("refreshes a stale archived action before accepting another explicit reopen", async () => {
  const archived: UserTodoEntry = {
    ...todo,
    kind: "action",
    state: "done",
    title: "Archived action",
    urgency: "normal",
  };
  const fresh = { ...archived, revision: 2, body: "Updated action body" };
  let resolvePage!: (page: Response) => void;
  const nextPage = new Promise<Response>((resolve) => {
    resolvePage = resolve;
  });
  let signalRefresh!: () => void;
  const refreshStarted = new Promise<void>((resolve) => {
    signalRefresh = resolve;
  });
  const history = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ entries: [archived] }))
    .mockImplementationOnce(() => {
      signalRefresh();
      return nextPage;
    });
  const host = await prepare(
    async ({ revision }) => {
      if (revision === 1) {
        return Response.json(
          { accepted: false, error: "todo-changed", reason: "todo-changed", todo: fresh },
          { status: 409 },
        );
      }
      const open = { ...fresh, state: "open" as const, revision: 3 };
      host.advance([open], "reopened");
      return Response.json({ accepted: true, todo: open });
    },
    projection([]),
    history,
  );
  render(
    <UserTodoProvider client={host.client} access={access}>
      <UserTodoHome locale="en-US" workspaces={[{ id: "workspace", name: "Sandbox" }]} />
    </UserTodoProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Resolved" }));
  const card = await screen.findByRole("article", { name: archived.title });
  fireEvent.click(within(card).getByRole("button", { name: new RegExp(archived.title) }));
  const reopen = within(card).getByRole("button", { name: "Reopen" });
  fireEvent.click(reopen);
  await refreshStarted;
  expect(history).toHaveBeenCalledTimes(2);
  expect(reopen).toBeDisabled();
  expect(host.received).toHaveBeenCalledTimes(1);

  await act(async () => resolvePage(Response.json({ entries: [fresh] })));
  expect(within(card).getByText(fresh.body)).toBeVisible();
  expect(reopen).toBeEnabled();
  fireEvent.click(reopen);
  await screen.findByText("No to-dos");
  expect(host.received.mock.calls.map(([input]) => input.revision)).toEqual([1, 2]);
  expect(host.received.mock.calls[1]?.[0].requestId).not.toBe(
    host.received.mock.calls[0]?.[0].requestId,
  );
});
