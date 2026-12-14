// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { OrchestrationIcon, orchestrationText } from "@agentkib/session-ui";

afterEach(cleanup);

describe("catalog orchestration marks and labels", () => {
  it.each([
    ["zh-CN", "项目 Agent · 已暂停", "Worker · 委派自 发布计划"],
    ["zh-Hant", "專案 Agent · 已暫停", "Worker · 委派自 发布计划"],
    ["en-US", "Project Agent · Paused", "Worker · Delegated by 发布计划"],
    ["ja-JP", "プロジェクト Agent · 一時停止中", "ワーカー · 委任元 发布计划"],
  ] as const)(
    "names both roles in %s without exposing worker slot names",
    (locale, lead, worker) => {
      expect(orchestrationText({ role: "lead", workers: 2, paused: true }, null, locale)).toBe(
        lead,
      );
      const workerLine = orchestrationText(
        { role: "worker", leadId: "l", name: "worker-3" },
        "发布计划",
        locale,
      );
      expect(workerLine).toBe(worker);
      expect(workerLine).not.toContain("worker-3");
    },
  );

  it.each(["usage-limit", "report-undelivered"])(
    "shows only the Project Agent role during automatic %s recovery",
    (reason) => {
      expect(
        orchestrationText(
          { role: "lead", workers: 2, paused: true, recovering: true, reason },
          null,
          "zh-CN",
        ),
      ).toBe("项目 Agent");
    },
  );

  it("says only Project Agent while delegation runs, omits slot name when lead is unlisted, and marks paused Lead icon", () => {
    expect(orchestrationText({ role: "lead", workers: 0, paused: false }, null, "zh-CN")).toBe(
      "项目 Agent",
    );
    expect(
      orchestrationText({ role: "worker", leadId: "gone", name: "worker-3" }, null, "zh-CN"),
    ).toBe("Worker · 委派自 项目 Agent");

    const { container } = render(<OrchestrationIcon role="lead" paused />);
    expect(container.querySelector('[data-paused="true"]')).not.toBeNull();
  });
});
