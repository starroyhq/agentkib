// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/core/api";
import { initializeI18n, tr } from "@/core/i18n";
import { deferred } from "@/test/deferred";
import { Route } from "./insights";

const navigation = vi.hoisted(() => ({ search: {} as { insightsSection?: string } }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: unknown) => ({ options }),
  useSearch: () => navigation.search,
  useNavigate: () => vi.fn(),
}));
vi.mock("@/features/home/home-query", () => ({ useHomeWorkspaces: () => ({ data: [] }) }));
vi.mock("@/features/insights/InsightsPage", () => ({ InsightsPage: () => null }));
vi.mock("@/core/api", () => ({
  api: { requestRefresh: vi.fn(), refreshStatus: vi.fn(async () => []) },
}));

afterEach(cleanup);

it("requests usage once on entry, skips tab changes, and keeps manual refresh", async () => {
  await initializeI18n("en-US");
  const request = vi.mocked(api.requestRefresh);
  let started = deferred<void>();
  request.mockImplementation(async () => {
    started.resolve();
    return {
      kind: "insights",
      disposition: "queued",
      request_id: "fixture",
      status: { kind: "insights", state: "succeeded" },
    };
  });
  const client = new QueryClient();
  const Insights = Route.options.component!;
  if ("preload" in Insights && typeof Insights.preload === "function") await Insights.preload();
  const page = () => (
    <StrictMode>
      <QueryClientProvider client={client}>
        <Insights />
      </QueryClientProvider>
    </StrictMode>
  );
  const { unmount, rerender } = render(page());
  await act(() => started.promise);
  expect(request.mock.calls).toEqual([["insights", false]]);
  expect(screen.queryByRole("tab", { name: tr("insights.section.commits") })).toBeNull();

  navigation.search = { insightsSection: "tokens" };
  rerender(page());
  expect(
    screen.getByRole("tab", { name: tr("insights.section.tokens") }).getAttribute("aria-selected"),
  ).toBe("true");
  expect(request).toHaveBeenCalledTimes(1);

  started = deferred<void>();
  fireEvent.click(screen.getByRole("button", { name: tr("insights.refresh") }));
  await act(() => started.promise);
  expect(request.mock.calls).toEqual([
    ["insights", false],
    ["insights", true],
  ]);
  unmount();

  navigation.search = {};
  started = deferred<void>();
  render(page());
  await act(() => started.promise);
  expect(request.mock.calls).toEqual([
    ["insights", false],
    ["insights", true],
    ["insights", false],
  ]);
});
