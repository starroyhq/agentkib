// @vitest-environment jsdom

import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/core/api";
import { initializeI18n, tr } from "@/core/i18n";
import type { InsightsStatus, RefreshReceipt } from "@/core/types";
import { deferred } from "@/test/deferred";
import { Route } from "./settings";

const fixture = vi.hoisted(() => ({
  section: "general",
  status: undefined as InsightsStatus | undefined,
  refetch: vi.fn(async () => undefined),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: unknown) => ({ options }),
  useNavigate: () => vi.fn(),
  useSearch: () => ({ settingsSection: fixture.section }),
}));
vi.mock("@/features/home/home-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/home/home-query")>()),
  useHomeWorkspaces: () => ({ data: [] }),
  useHomeDiscovery: () => ({}),
  useHomeInsightsStatus: () => ({ data: fixture.status }),
  useHomeRemoteGateways: () => ({}),
  useHomeScanRoots: () => ({}),
  useHomeExcluded: () => ({}),
  useHomeActivity: () => ({}),
}));
vi.mock("@/features/quota/quota-query", () => ({
  useQuotaStatus: () => ({
    refetch: fixture.refetch,
    data: {
      backend: "codex-bar-cli",
      platform_supported: true,
      sidecar_available: true,
      config_source: "bundled",
      running: false,
    },
  }),
}));
vi.mock("@/features/agents/ConnectedAgents", () => ({ ConnectedAgents: () => null }));
vi.mock("@/features/settings/useSettingsTargetFocus", () => ({
  useSettingsTargetFocus: () => undefined,
}));
vi.mock("@/core/api", () => ({
  api: {
    requestRefresh: vi.fn(),
    refreshStatus: vi.fn(async () => [{ kind: "insights", state: "idle" }]),
  },
}));

afterEach(cleanup);

it("collects once when diagnostics opens with an unread provider and includes insights on retry", async () => {
  await initializeI18n("en-US");
  const request = vi.mocked(api.requestRefresh);
  const initial = deferred<RefreshReceipt>();
  const manualStarted = deferred<void>();
  request.mockImplementation((kind, force) => {
    if (kind === "insights" && !force) return initial.promise;
    if (kind === "insights") manualStarted.resolve();
    return Promise.resolve({
      kind,
      disposition: "queued",
      request_id: "fixture",
      status: { kind, state: "succeeded" },
    });
  });
  const client = new QueryClient();
  const Settings = Route.options.component!;
  if ("preload" in Settings && typeof Settings.preload === "function") await Settings.preload();
  const page = () => (
    <StrictMode>
      <QueryClientProvider client={client}>
        <Settings />
      </QueryClientProvider>
    </StrictMode>
  );
  const { rerender } = render(page());
  expect(request).not.toHaveBeenCalled();

  fixture.section = "diagnostics";
  rerender(page());
  expect(request).not.toHaveBeenCalled();

  const provider = {
    agent: "codex" as const,
    available: false,
    imported_events: 0,
    quality: "incomplete" as const,
    refreshed_at: null,
  };
  fixture.status = { running: false, providers: [provider] };
  rerender(page());
  expect(request).toHaveBeenCalledExactlyOnceWith("insights", false);
  expect(screen.queryByText(tr("settings.diagnostics.needsAttention"))).toBeNull();
  expect(screen.queryByRole("button", { name: tr("sessions.retry") })).toBeNull();
  expect(
    screen.getAllByRole("status").some((status) => status.textContent === tr("common.loading")),
  ).toBe(true);

  await act(async () => {
    fixture.status = {
      running: false,
      providers: [{ ...provider, refreshed_at: new Date().toISOString(), error: "read failed" }],
    };
    initial.resolve({
      kind: "insights",
      disposition: "queued",
      request_id: "fixture",
      status: { kind: "insights", state: "succeeded" },
    });
    rerender(page());
  });
  expect(screen.getByText(tr("settings.diagnostics.needsAttention"))).toBeTruthy();
  fixture.section = "general";
  rerender(page());
  fixture.section = "diagnostics";
  rerender(page());
  expect(request).toHaveBeenCalledExactlyOnceWith("insights", false);

  fireEvent.click(screen.getByRole("button", { name: tr("sessions.retry") }));
  await act(() => manualStarted.promise);
  expect(request.mock.calls.slice(1)).toEqual([
    ["discovery", true],
    ["gateways", true],
    ["quota", true],
    ["insights", true],
  ]);
});
