import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultLeadScope,
  LeadRegistry,
} from "../../../packages/backend/src/orchestration-registry";
import type { LaneHost } from "../../../packages/backend/src/orchestration/lane-host";
import { readActiveWorkerSnapshot } from "../../../packages/backend/src/orchestration/active-worker-snapshot";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function registry() {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-active-worker-"));
  roots.push(root);
  const value = new LeadRegistry(root, "registry-boot");
  value.create({
    sessionId: "lead",
    deviceId: "device",
    createdAt: new Date().toISOString(),
    paused: false,
    reason: null,
    scope: defaultLeadScope(["workspace"]),
  });
  value.registerWorkers(
    "lead",
    () => [
      {
        id: "lane-generation",
        name: "worker-session",
        sessionId: "worker-session",
        agent: "codex",
        workspaceId: "workspace",
        policyId: null,
        title: "task",
        role: {
          label: "Backend worker",
          description: "test",
          updatedBy: "user",
          updatedAt: new Date().toISOString(),
        },
        createdAt: new Date().toISOString(),
        reportedTurns: [],
        lastReport: null,
      },
    ],
    null,
  );
  return value;
}

function lanes(live: Record<string, unknown> | (() => Promise<Record<string, unknown>>)): LaneHost {
  return {
    live: typeof live === "function" ? live : async () => live,
  } as LaneHost;
}

describe("active worker upgrade snapshot", () => {
  it("projects active role, workspace and runtime binding without writing", async () => {
    const snapshot = await readActiveWorkerSnapshot(
      registry(),
      lanes({ sessionId: "worker-session", status: "running", runtimeBootId: "runtime-1" }),
    );
    expect(snapshot).toMatchObject({
      known: true,
      count: 1,
      runtimeBootId: "runtime-1",
      workers: [
        {
          label: "Backend worker",
          status: "running",
          workspaceId: "workspace",
          runtimeBootId: "runtime-1",
        },
      ],
    });
  });

  it("returns a known zero for an idle worker", async () => {
    const snapshot = await readActiveWorkerSnapshot(
      registry(),
      lanes({ sessionId: "worker-session", status: "idle", runtimeBootId: "runtime-1" }),
    );
    expect(snapshot).toMatchObject({ known: true, count: 0, workers: [] });
  });

  it("never turns a live-read failure or missing runtime binding into zero", async () => {
    await expect(
      readActiveWorkerSnapshot(
        registry(),
        lanes(async () => {
          throw new Error("runtime unavailable");
        }),
      ),
    ).resolves.toEqual({ known: false, reason: "runtime-unavailable" });
    await expect(
      readActiveWorkerSnapshot(
        registry(),
        lanes({ sessionId: "worker-session", status: "running" }),
      ),
    ).resolves.toEqual({ known: false, reason: "runtime-unavailable" });
  });

  it("merges a host-only read-only summary when no catalog lane covers it", async () => {
    const host = lanes(async () => ({
      sessionId: "worker-session",
      status: "idle",
      runtimeBootId: "runtime-1",
    }));
    host.activeWorkerSummary = async () => [
      {
        sessionId: "host-only-worker",
        label: "External worker",
        status: "running",
        workspaceId: "workspace",
        runtimeBootId: "runtime-1",
      },
    ];
    const snapshot = await readActiveWorkerSnapshot(registry(), host);
    expect(snapshot).toMatchObject({
      known: true,
      count: 1,
      workers: [{ label: "External worker", status: "running" }],
    });
  });
});
