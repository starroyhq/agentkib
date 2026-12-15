// @vitest-environment jsdom

import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import { api } from "@/core/api";
import { initializeI18n, tr } from "@/core/i18n";
import type { InsightsStatus, RefreshReceipt } from "@/core/types";
import { insightsKeys } from "@/features/insights/insights-query";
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

beforeEach(() => {
  fixture.section = "general";
  fixture.status = undefined;
  vi.mocked(api.requestRefresh).mockReset();
  vi.mocked(api.refreshStatus)
    .mockReset()
    .mockResolvedValue([{ kind: "insights", state: "idle" }]);
});
afterEach(cleanup);

async function renderSettings(client = new QueryClient()) {
  await initializeI18n("en-US");
  const Settings = Route.options.component!;
  if ("preload" in Settings && typeof Settings.preload === "function") await Settings.preload();
  const page = () => (
    <StrictMode>
      <QueryClientProvider client={client}>
        <AppDialogProvider>
          <Settings />
        </AppDialogProvider>
      </QueryClientProvider>
    </StrictMode>
  );
  const view = render(page());
  return () => view.rerender(page());
}

it("collects once when diagnostics opens with an unread provider and includes insights on retry", async () => {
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
  const rerender = await renderSettings();
  expect(request).not.toHaveBeenCalled();

  fixture.section = "diagnostics";
  rerender();
  expect(request).not.toHaveBeenCalled();

  const provider = {
    agent: "codex" as const,
    available: false,
    imported_events: 0,
    quality: "incomplete" as const,
    refreshed_at: null,
  };
  fixture.status = { running: false, providers: [provider] };
  rerender();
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
    rerender();
  });
  expect(screen.getByText(tr("settings.diagnostics.needsAttention"))).toBeTruthy();
  fixture.section = "general";
  rerender();
  fixture.section = "diagnostics";
  rerender();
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

it("skips refresh in privacy with unread insights already loaded", async () => {
  fixture.section = "privacy";
  fixture.status = {
    running: false,
    providers: [
      {
        agent: "codex",
        available: false,
        imported_events: 0,
        quality: "incomplete",
        refreshed_at: null,
      },
    ],
  };
  // A resolved request lets the assertion catch the unintended call without a fixture-side error.
  vi.mocked(api.requestRefresh).mockResolvedValue({
    kind: "insights",
    disposition: "queued",
    request_id: "fixture",
    status: { kind: "insights", state: "succeeded" },
  });
  await act(async () => {
    await renderSettings();
  });
  expect(screen.getByRole("heading", { name: tr("settings.section.workspaces") })).toBeTruthy();
  expect(api.requestRefresh).not.toHaveBeenCalled();
});

it("shows attention and retry when the refresh job fails without provider errors", async () => {
  fixture.section = "diagnostics";
  fixture.status = {
    running: false,
    providers: [
      {
        agent: "codex",
        available: true,
        imported_events: 1,
        quality: "exact",
        refreshed_at: new Date().toISOString(),
      },
    ],
  };
  const status = deferred<Awaited<ReturnType<typeof api.refreshStatus>>>();
  vi.mocked(api.refreshStatus).mockReturnValue(status.promise);
  const client = new QueryClient();
  const rerender = await renderSettings(client);
  const completed = client.getQueryCache().find({ queryKey: insightsKeys.refreshJob() })?.promise;
  expect(completed).toBeDefined();
  await act(async () => {
    status.resolve([{ kind: "insights", state: "failed", error: "fixture scan failed" }]);
    await completed;
    rerender();
  });
  expect(screen.getByText(tr("settings.diagnostics.needsAttention"))).toBeTruthy();
  expect(screen.getByRole("button", { name: tr("sessions.retry") })).toHaveProperty(
    "disabled",
    false,
  );
  expect(api.requestRefresh).not.toHaveBeenCalled();
});
