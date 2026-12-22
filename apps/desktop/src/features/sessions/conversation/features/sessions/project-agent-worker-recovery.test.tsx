// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { ProjectAgentWorkerRecovery } from "@agentkib/session-ui";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

afterEach(cleanup);

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const recoveryOrder = { snapshot: 0, issue: () => 0, withdraw: vi.fn() };

const blocked = {
  status: "blocked",
  blocker: { reason: "old-binding-unverified", outcomeUnconfirmed: true },
};

it("shows why an isolated worker is blocked even when the surface cannot check it", () => {
  render(<ProjectAgentWorkerRecovery locale="zh-CN" evidence={blocked} />);
  expect(screen.getByText(/旧任务的会话和原槽/)).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
});

it("presents only supported missing evidence and copies the host-approved request without rechecking", async () => {
  const user = userEvent.setup();
  const request = vi.fn();
  render(
    <ProjectAgentWorkerRecovery
      locale="zh-CN"
      evidence={{
        ...blocked,
        blocker: { ...blocked.blocker, blockingRequestId: "8c90942b-0319-41df-8327-d708e8f6267f" },
        evidence: {
          waitFor: ["parent-terminal", "private-path-token", "parent-terminal"],
        },
      }}
      action={{ ...recoveryOrder, scope: "assignment-a", request, refresh: vi.fn() }}
    />,
  );
  fireEvent.click(screen.getByText("待核实的证据"));
  expect(screen.getAllByText("旧任务的结束状态")).toHaveLength(1);
  expect(screen.queryByText("private-path-token")).toBeNull();
  await user.click(screen.getByRole("button", { name: "复制原请求号" }));
  expect(await navigator.clipboard.readText()).toBe("8c90942b-0319-41df-8327-d708e8f6267f");
  expect(request).not.toHaveBeenCalled();
});

it("checks only on an explicit click, deduplicates pending clicks and hides an unsupported action", async () => {
  const response = deferred();
  const request = vi.fn(() => response.promise);
  render(
    <ProjectAgentWorkerRecovery
      locale="zh-CN"
      evidence={blocked}
      action={{ ...recoveryOrder, scope: "assignment-a", request, refresh: vi.fn() }}
    />,
  );

  const button = screen.getByRole("button", { name: "重新核验" });
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(request).toHaveBeenCalledTimes(1);
  expect(button).toBeDisabled();
  await act(() => response.resolve({ status: "unsupported" }));
  expect(screen.queryByRole("button", { name: "重新核验" })).toBeNull();
  expect(screen.getByText(/旧任务的会话和原槽/)).toBeVisible();
});

it("drops an earlier assignment's response after the target changes", async () => {
  const old = deferred();
  const current = deferred();
  const firstAction = {
    ...recoveryOrder,
    scope: "assignment-a",
    request: () => old.promise,
    refresh: vi.fn(),
  };
  const nextAction = {
    ...recoveryOrder,
    scope: "assignment-b",
    request: () => current.promise,
    refresh: vi.fn(),
  };
  const view = render(<ProjectAgentWorkerRecovery locale="zh-CN" action={firstAction} />);
  fireEvent.click(screen.getByRole("button", { name: "重新核验" }));
  view.rerender(<ProjectAgentWorkerRecovery locale="zh-CN" action={nextAction} />);
  fireEvent.click(screen.getByRole("button", { name: "重新核验" }));

  await act(() =>
    old.resolve({
      status: "blocked",
      blocker: { reason: "ledger-unavailable", blockingRequestId: "old" },
    }),
  );
  expect(screen.getByRole("button", { name: "重新核验" })).toBeDisabled();
  expect(screen.queryByText("暂时无法读取恢复所需的记录。")).toBeNull();
  expect(screen.queryByRole("button", { name: "复制原请求号" })).toBeNull();

  await act(() => current.resolve({ status: "verified", attachment: "eligible-for-send" }));
  expect(screen.getByRole("status")).toHaveTextContent("核验通过，可在发送时接回原会话。");
  expect(screen.getByRole("button", { name: "重新核验" })).toBeEnabled();
});

it("clears the previous response and hides the original request on loss of access", async () => {
  const user = userEvent.setup();
  const first = deferred();
  const denied = deferred();
  const request = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(denied.promise);
  const refresh = vi.fn();
  render(
    <ProjectAgentWorkerRecovery
      locale="zh-CN"
      evidence={blocked}
      action={{ ...recoveryOrder, scope: "assignment-a", request, refresh }}
    />,
  );
  await user.click(screen.getByRole("button", { name: "重新核验" }));
  await act(() =>
    first.resolve({
      status: "blocked",
      blocker: {
        reason: "ledger-unavailable",
        blockingRequestId: "e868b302-ddd6-42a0-aac8-b3928784798e",
      },
    }),
  );
  await user.click(screen.getByRole("button", { name: "复制原请求号" }));
  expect(await navigator.clipboard.readText()).toBe("e868b302-ddd6-42a0-aac8-b3928784798e");
  expect(screen.queryByText("e868b302-ddd6-42a0-aac8-b3928784798e")).toBeNull();

  await user.click(screen.getByRole("button", { name: "重新核验" }));
  expect(screen.queryByRole("button", { name: "复制原请求号" })).toBeNull();
  await act(() => denied.resolve(Promise.reject(new Error("access_changed"))));
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: "重新核验" })).toBeNull();
  expect(screen.queryByText(/旧任务的会话和原槽/)).toBeNull();
});

it("invalidates both an answered check and a pending check when the overview advances", async () => {
  const later = deferred();
  const request = vi
    .fn()
    .mockResolvedValueOnce({ status: "verified", attachment: "resident" })
    .mockReturnValueOnce(later.promise);
  const refresh = vi.fn();
  const view = render(
    <ProjectAgentWorkerRecovery
      locale="zh-CN"
      evidence={blocked}
      action={{
        ...recoveryOrder,
        scope: "assignment-a",
        snapshot: 1,
        issue: () => 1,
        request,
        refresh,
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "重新核验" }));
  expect(await screen.findByText("已确认会话连接。")).toBeVisible();
  view.rerender(
    <ProjectAgentWorkerRecovery
      locale="zh-CN"
      evidence={blocked}
      action={{
        ...recoveryOrder,
        scope: "assignment-a",
        snapshot: 2,
        issue: () => 2,
        request,
        refresh,
      }}
    />,
  );
  expect(screen.queryByText("已确认会话连接。")).toBeNull();
  expect(screen.getByText(/旧任务的会话和原槽/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "重新核验" }));
  view.rerender(
    <ProjectAgentWorkerRecovery
      locale="zh-CN"
      evidence={blocked}
      action={{ ...recoveryOrder, scope: "assignment-a", snapshot: 3, request, refresh }}
    />,
  );
  await act(() => later.resolve({ status: "verified", attachment: "resident" }));
  expect(screen.queryByText("已确认会话连接。")).toBeNull();
  expect(screen.getByRole("button", { name: "重新核验" })).toBeEnabled();
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("does not restore an earlier receipt after a later recheck fails", async () => {
  userEvent.setup();
  const request = vi
    .fn()
    .mockResolvedValueOnce(blocked)
    .mockRejectedValueOnce(new Error("offline"));
  render(
    <ProjectAgentWorkerRecovery
      locale="zh-CN"
      evidence={{
        ...blocked,
        blocker: { ...blocked.blocker, blockingRequestId: "77e9ffd9-2fa5-4bcb-988e-351b22f101ec" },
      }}
      action={{ ...recoveryOrder, scope: "assignment-a", request, refresh: vi.fn() }}
    />,
  );
  expect(screen.getByRole("button", { name: "复制原请求号" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "重新核验" }));
  await act(async () => {});
  expect(screen.queryByRole("button", { name: "复制原请求号" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重新核验" }));
  expect(await screen.findByText("暂时无法核验工位状态。")).toBeVisible();
  expect(screen.queryByRole("button", { name: "复制原请求号" })).toBeNull();
});

it.each([
  ["truncated", "仅核实了部分记录。"],
  ["unavailable", "暂时无法读取待核实的记录。"],
])("explains the %s coverage of the evidence list", (status, text) => {
  render(
    <ProjectAgentWorkerRecovery
      locale="zh-CN"
      evidence={{
        ...blocked,
        evidence: { status, waitFor: [], problem: "private-path-token" },
      }}
    />,
  );
  expect(screen.getByText(text)).toBeVisible();
  expect(screen.queryByText("private-path-token")).toBeNull();
});
