// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppDialogProvider } from "@/components/AppDialogProvider";
import { api } from "@/core/api";
import { initializeI18n, tr } from "@/core/i18n";
import type { WorkspaceSummary } from "@/core/types";
import { GlobalSettings, type GlobalSettingsProps } from "./GlobalSettings";

// 隐私页还会渲染其它设置块；未显式配置的 api 方法统一返回 undefined。
vi.mock("@/core/api", () => {
  const calls: Record<string, ReturnType<typeof vi.fn>> = {};
  return {
    api: new Proxy(calls, {
      get: (target, key: string) => (target[key] ??= vi.fn(async () => undefined)),
    }),
  };
});

const noop = async () => undefined;
const props: GlobalSettingsProps = {
  section: "privacy",
  workspaces: [
    { id: "a", name: "A", path: "/a" },
    { id: "b", name: "B", path: "/b" },
  ] as WorkspaceSummary[],
  remoteGateways: [],
  scanRoots: [],
  excluded: [],
  activity: [],
  onAddRoot: noop,
  onRemoveRoot: noop,
  onRestore: noop,
  onCloseBehaviorChanged: noop,
  onLocaleChanged: () => undefined,
  onSessionIndexCleared: () => undefined,
  onOnboardingRestarted: noop,
  onRemoteGatewaysChanged: noop,
  onRefreshDiagnostics: noop,
};
function renderPrivacy() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AppDialogProvider>
        <GlobalSettings {...props} />
      </AppDialogProvider>
    </QueryClientProvider>,
  );
}

describe("GlobalSettings privacy data", () => {
  beforeAll(() => initializeI18n("en-US"));
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it("counts indexed workspaces once per workspace set", async () => {
    vi.mocked(api.workspaceSessionStatus).mockImplementation(async (id) =>
      id === "a" ? [{ last_success_at: "2026-09-01T00:00:00Z" } as never] : [],
    );
    renderPrivacy();
    expect(screen.queryByRole("heading", { name: tr("settings.gitIdentity") })).toBeNull();
    await waitFor(() => expect(api.workspaceSessionStatus).toHaveBeenCalledTimes(2));
    expect(api.gitIdentities).not.toHaveBeenCalled();
    expect(vi.mocked(api.workspaceSessionStatus).mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
  });
});
