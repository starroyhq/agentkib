// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { ProjectAgentWorkerRecovery } from "@agentkib/session-ui";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

afterEach(cleanup);

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const blocked = {
  status: "blocked",
  blocker: { reason: "old-binding-unverified", outcomeUnconfirmed: true },
};

it("shows why an isolated worker is blocked even when the surface cannot check it", () => {
  render(<ProjectAgentWorkerRecovery locale="zh-CN" evidence={blocked} />);
  expect(screen.getByText(/旧任务的会话和原槽/)).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
});

it("checks only on an explicit click, deduplicates pending clicks and hides an unsupported action", async () => {
  const response = deferred();
  const request = vi.fn(() => response.promise);
  render(
    <ProjectAgentWorkerRecovery
      locale="zh-CN"
      evidence={blocked}
      action={{ scope: "assignment-a", request, refresh: vi.fn() }}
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
  const firstAction = { scope: "assignment-a", request: () => old.promise, refresh: vi.fn() };
  const nextAction = { scope: "assignment-b", request: () => current.promise, refresh: vi.fn() };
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

  await act(() => current.resolve({ status: "verified", attachment: "eligible-for-recovery" }));
  expect(screen.getByRole("status")).toHaveTextContent("原连接已核实，等待接回。");
  expect(screen.getByRole("button", { name: "重新核验" })).toBeEnabled();
});
