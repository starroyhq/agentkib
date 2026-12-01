// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from "vitest";
import { initializeI18n, tr } from "@/core/i18n";
import type { WorkspaceSummary } from "@/core/types";
import { workspaceSourceLabel } from "./workspace-source-label";

const workspace = (sources: WorkspaceSummary["sources"]) =>
  ({ id: "w", name: "w", path: "/w", sources }) as unknown as WorkspaceSummary;

describe("workspace source", () => {
  beforeAll(() => initializeI18n("zh-CN"));

  it("reads the same in the list and the details", () => {
    expect(workspaceSourceLabel(workspace([]), tr)).toBe(tr("workspace.source.manual"));
    expect(workspaceSourceLabel(workspace([{ evidence: "manual", session_count: 0 }]), tr)).toBe(
      tr("workspace.source.manual"),
    );
    expect(
      workspaceSourceLabel(workspace([{ evidence: "scan-marker", session_count: 0 }]), tr),
    ).toBe(tr("workspace.source.scan"));
    expect(
      workspaceSourceLabel(
        workspace([{ evidence: "session-cwd", agent: "codex", session_count: 2 }]),
        tr,
      ),
    ).toBe("Codex");
  });
});
