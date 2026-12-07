import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UserTodoCard } from "../../../../../packages/session-ui/src/user-todo/user-todo-card";

type UserTodoEntry = Parameters<typeof UserTodoCard>[0]["todo"];

const decision: UserTodoEntry = {
  id: "todo",
  workspaceId: "workspace",
  number: 12,
  revision: 1,
  kind: "decision",
  title: "Choose a name",
  body: "Worker's original question",
  leadNote: "Lead's note",
  options: [
    { id: "violet", label: "Violet", detail: "Use the existing name" },
    { id: "plum", label: "Plum" },
  ],
  recommended: { optionId: "violet", reason: "Already in use" },
  source: { state: "active", sessionId: "lead", onBehalfOf: { label: "Worker 1" } },
  state: "open",
  urgency: "blocking",
  deferred: false,
  createdAt: "2026-12-05T00:00:00Z",
  updatedAt: "2026-12-05T00:00:00Z",
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("user todo cards", () => {
  it("separates the original and lead note, and only sends an option on explicit submission", () => {
    const onAction = vi.fn();
    render(
      <UserTodoCard todo={decision} locale="en-US" canWrite defaultExpanded onAction={onAction} />,
    );
    const note = screen.getByRole("complementary");
    expect(within(note).getByText("Lead's note")).toBeVisible();
    expect(within(note).queryByText("Worker's original question")).not.toBeInTheDocument();
    expect(screen.getByText("Worker 1 · Original")).toBeVisible();
    expect(screen.getByText("Use the existing name")).toBeVisible();
    expect(screen.getByText("Already in use")).toBeVisible();

    const submit = screen.getByRole("button", { name: "Submit" });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Violet/ }));
    expect(onAction).not.toHaveBeenCalled();
    fireEvent.click(submit);
    expect(onAction).toHaveBeenCalledExactlyOnceWith({ action: "choose", optionId: "violet" });
  });

  it("keeps a custom decision after a definite rejection and never resends an unknown one", () => {
    const onAction = vi.fn();
    const card = (todo: UserTodoEntry) => (
      <UserTodoCard todo={todo} locale="en-US" canWrite defaultExpanded onAction={onAction} />
    );
    const { rerender } = render(card(decision));
    fireEvent.click(screen.getByRole("button", { name: /Violet/ }));
    const custom = screen.getByRole("textbox", { name: "Custom decision" });
    fireEvent.change(custom, { target: { value: "Use both\nRevisit later" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(onAction).toHaveBeenCalledExactlyOnceWith({
      action: "choose",
      text: "Use both\nRevisit later",
    });

    rerender(card({ ...decision, revision: 3, delivery: { state: "not-dispatched" } }));
    expect(screen.getByRole("status")).toHaveTextContent("Not delivered");
    expect(screen.getByRole("textbox")).toHaveValue("Use both\nRevisit later");
    expect(screen.getByRole("button", { name: "Submit" })).toBeEnabled();

    rerender(
      card({
        ...decision,
        revision: 4,
        state: "chosen",
        choice: { text: "Use both\nRevisit later" },
        delivery: { state: "unknown" },
      }),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Chosen · Delivery unconfirmed");
    expect(screen.queryByRole("button", { name: "Submit" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /undo|change|retry/i })).not.toBeInTheDocument();
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it("drops the old selection when decision content changes", () => {
    const onAction = vi.fn();
    const card = (todo: UserTodoEntry) => (
      <UserTodoCard todo={todo} locale="en-US" canWrite defaultExpanded onAction={onAction} />
    );
    const { rerender } = render(card(decision));
    fireEvent.click(screen.getByRole("button", { name: /Violet/ }));
    rerender(card({ ...decision, revision: 2, body: "Current question" }));
    expect(screen.getByRole("button", { name: "Submit" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Violet/ })).toHaveAttribute("aria-pressed", "false");
  });

  it("lets a read-only device copy an action and view an authorized source", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      "navigator",
      Object.assign(Object.create(navigator), { clipboard: { writeText } }),
    );
    const onAction = vi.fn();
    const onOpenSource = vi.fn();
    render(
      <UserTodoCard
        todo={{ ...decision, kind: "action", body: "run-command\nthen-check" }}
        locale="en-US"
        canWrite={false}
        defaultExpanded
        onAction={onAction}
        onOpenSource={onOpenSource}
      />,
    );
    expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Defer" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "View thread" }));
    expect(onOpenSource).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeEnabled();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("run-command\nthen-check");
    expect(onAction).not.toHaveBeenCalled();
  });

  it("shows a recorded choice after source deletion without offering navigation", () => {
    const onAction = vi.fn();
    render(
      <UserTodoCard
        todo={{
          ...decision,
          source: { state: "deleted" },
          state: "done",
          choice: { optionId: "plum" },
          delivery: { state: "skipped" },
        }}
        locale="zh-CN"
        canWrite
        defaultExpanded
        onAction={onAction}
        sourceTitle="Restricted source"
        onOpenSource={vi.fn()}
      />,
    );
    expect(screen.getByText("Plum")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("未回写");
    expect(screen.queryByText("Restricted source")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "看原对话" })).not.toBeInTheDocument();
  });
});
