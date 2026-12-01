// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/core/api";
import { initializeI18n } from "@/core/i18n";
import type { RefreshJobStatus, StorageOverview } from "@/core/types";
import { homeKeys } from "@/features/home/home-query";
import { WorkspaceStoragePage } from "./WorkspaceStoragePage";

vi.mock("@/core/api", () => ({ api: { storageOverview: vi.fn(), requestRefresh: vi.fn() } }));

describe("WorkspaceStoragePage", () => {
  beforeAll(() => initializeI18n("en-US"));
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it("keeps the inspected item open when the metric changes (U167)", async () => {
    const node = (id: string, name: string, bytes: number) => ({
      id,
      name,
      relative_path: name,
      kind: "directory" as const,
      allocated_bytes: bytes,
      logical_bytes: bytes,
      regenerable_bytes: bytes / 2,
      agent_asset_bytes: bytes / 4,
      file_count: 1,
      directory_count: 0,
      child_count: 0,
      children: [],
      expandable: false,
      partial: false,
    });
    const root = {
      ...node("root", "trailmap", 3000),
      kind: "workspace" as const,
      child_count: 2,
      children: [node("src", "src", 2000), node("docs", "docs", 1000)],
    };
    vi.mocked(api.storageOverview).mockResolvedValue({
      total_workspace_count: 1,
      scanned_workspace_count: 1,
      allocated_bytes: 3000,
      logical_bytes: 3000,
      regenerable_bytes: 1500,
      agent_asset_bytes: 750,
      workspaces: [
        {
          workspace_id: "w1",
          name: "trailmap",
          path: "/fixture/trailmap",
          snapshot_version: 1,
          root,
          allocated_bytes: 3000,
          logical_bytes: 3000,
          regenerable_bytes: 1500,
          agent_asset_bytes: 750,
          file_count: 2,
          directory_count: 2,
          breakdown: [],
        },
      ],
    } as unknown as StorageOverview);
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    try {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <WorkspaceStoragePage
            workspaces={[{ id: "w1", name: "trailmap", sources: [] } as never]}
            job={undefined as RefreshJobStatus | undefined}
          />
        </QueryClientProvider>,
      );
      fireEvent.click(await screen.findByRole("treeitem", { name: /^trailmap,/ }));
      expect(await screen.findByRole("heading", { name: "trailmap" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Regenerable" }));
      expect(screen.queryByRole("heading", { name: "trailmap" })).toBeTruthy();
    } finally {
      width.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("reads the overview through the shared home query so storage job events can refresh it", async () => {
    vi.mocked(api.storageOverview).mockImplementation(async () => {
      throw new Error("storage unavailable");
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <WorkspaceStoragePage workspaces={[]} job={undefined as RefreshJobStatus | undefined} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/storage unavailable/)).toBeTruthy();
    expect(api.storageOverview).toHaveBeenCalledOnce();

    vi.mocked(api.storageOverview).mockResolvedValue({
      workspaces: [],
    } as unknown as StorageOverview);
    await client.invalidateQueries({ queryKey: homeKeys.all });
    await waitFor(() => expect(api.storageOverview).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText(/storage unavailable/)).toBeNull());
  });
});
