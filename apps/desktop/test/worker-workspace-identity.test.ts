import { describe, expect, it } from "vitest";
import { matchesAssignedWorkspace } from "../../../packages/backend/src/orchestration/worker-admission-observation";
import {
  canonicalWorkerWorkspaceIdentity,
  sameWorkerWorkspaceIdentity,
} from "../../../packages/backend/src/orchestration/worker-workspace-identity";

describe("worker workspace identity", () => {
  it("uses one canonical identity for registration and native cwd", () => {
    const assigned = canonicalWorkerWorkspaceIdentity({
      sessionId: "session",
      workspaceId: "workspace",
      registeredPath: process.cwd(),
      nativeCwd: process.cwd(),
    });
    const current = canonicalWorkerWorkspaceIdentity({
      sessionId: "session",
      workspaceId: "workspace",
      registeredPath: `${process.cwd()}/`,
      nativeCwd: `${process.cwd()}/`,
    });
    expect(sameWorkerWorkspaceIdentity(assigned, current)).toBe(true);
    expect(
      sameWorkerWorkspaceIdentity(assigned, {
        ...current,
        nativeCwd: "/var",
      }),
    ).toBe(false);
  });

  it("rejects a live worker whose native cwd leaves the registered workspace", () => {
    const lanes = {
      session: () => ({ agent: "claude-code", workspaceId: "workspace", title: null }),
      workspacePath: () => "/private/tmp",
      workerNativeCwd: () => "/var",
      providerEnabled: () => true,
    };
    expect(
      matchesAssignedWorkspace(lanes, {
        id: "lane",
        createdAt: "now",
        sessionId: "session",
        workspaceId: "workspace",
        agent: "claude-code",
      }),
    ).toBe(false);
  });

  it("keeps a missing native source fenced instead of changing assignment", () => {
    const lane = {
      id: "lane",
      createdAt: "now",
      sessionId: "session",
      workspaceId: "workspace",
      agent: "claude-code" as const,
    };
    const lanes = {
      session: () => ({ agent: "claude-code", workspaceId: "workspace", title: null }),
      workspacePath: () => "/private/tmp",
      workerNativeCwd: () => "/private/tmp",
      providerEnabled: () => true,
    };
    expect(matchesAssignedWorkspace(lanes, lane)).toBe(true);
    expect(lane.workspaceId).toBe("workspace");
  });
});
