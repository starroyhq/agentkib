// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { initializeI18n, changeLocale } from "@/core/i18n";
import type { AppliedWorkspaceChanges } from "./workspace-store";
import { AppliedChangesNotice } from "./AppliedChangesNotice";
import { toast } from "sonner";
import { appliedChangeCopy } from "./applied-change-copy";

const result: AppliedWorkspaceChanges = {
  workspaceId: "example",
  project: "/sandbox/project",
  origin: "standard",
  changeSet: {
    id: "applied",
    project_root: "/sandbox/project",
    created_at: "",
    changes: [],
    requires_home_approval: false,
  },
  applied: ["/sandbox/project/AGENTS.md"],
  backupDir: "/sandbox/project/.agentkib/backups/example",
  diagnosis: {
    status: "complete",
    resolved: 1,
    issues: [
      {
        id: "import",
        code: "context.warning",
        severity: "warning",
        repairable: false,
        evidence: [
          {
            path: "/sandbox/project/CLAUDE.md",
            detail:
              "DeepSeek Harness reads @AGENTS.md in CLAUDE.md as literal text, not as a Claude Code import",
          },
        ],
      },
    ],
  },
};

describe("applied changes diagnosis", () => {
  beforeAll(() => initializeI18n("en-US"));
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });
  it("keeps handoff archive bodies out of the applied file view", async () => {
    await changeLocale("en-US");
    const archive = {
      target: "/fixture/continuations/document.json",
      scope: "application-data" as const,
      risk: "high" as const,
      validator: "json",
      before: "",
      after: '{"reason":"control-outcome-unconfirmed"}',
    };
    const exported = {
      ...archive,
      target: "/fixture/handoff.md",
      scope: "project" as const,
      after: "Outcome unconfirmed",
    };
    render(
      <AppliedChangesNotice
        result={{
          ...result,
          origin: "handoff",
          applied: [archive.target, exported.target],
          changeSet: { ...result.changeSet, changes: [archive, exported] },
        }}
        onDismiss={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /view applied/i }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(archive.target);
    expect(dialog).toHaveTextContent("Outcome unconfirmed");
    expect(dialog).not.toHaveTextContent("control-outcome-unconfirmed");
  });

  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "renders the real result and localized warning in %s",
    async (locale) => {
      await changeLocale(locale);
      const copy = appliedChangeCopy(locale);
      const onDoctor = vi.fn();
      const onDismiss = vi.fn();
      render(<AppliedChangesNotice result={result} onDismiss={onDismiss} onDoctor={onDoctor} />);
      expect(screen.getByText(copy.applied(1))).toBeVisible();
      expect(screen.getByText(copy.complete(1))).toBeVisible();
      expect(screen.getByText(copy.newIssues(1))).toBeVisible();
      expect(screen.getByRole("status")).not.toHaveTextContent("reads @AGENTS.md");
      expect(copy.applied(1)).not.toMatch(/[。.]$/);
      fireEvent.click(screen.getByRole("button", { name: copy.doctor }));
      expect(onDoctor).toHaveBeenCalledOnce();
      const close = screen.getAllByRole("button").at(-1)!;
      fireEvent.click(close);
      expect(onDismiss).toHaveBeenCalledOnce();
    },
  );

  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "reports no new problems without inventing a zero-resolved claim in %s",
    async (locale) => {
      await changeLocale(locale);
      const copy = appliedChangeCopy(locale);
      const success = vi.spyOn(toast, "success");
      render(
        <AppliedChangesNotice
          result={{
            ...result,
            diagnosis: { status: "complete", resolved: 0, remaining: 0, issues: [] },
          }}
          onDismiss={() => {}}
        />,
      );
      expect(screen.queryByText(copy.noNewIssues)).toBeNull();
      expect(success).toHaveBeenCalledWith(copy.noNewIssues, { duration: 3000, id: "applied" });
      expect(screen.queryByText(copy.complete(0))).toBeNull();
      expect(screen.queryByText(copy.newIssues(0))).toBeNull();
    },
  );

  it.each(["zh-CN", "zh-Hant", "en-US", "ja-JP"] as const)(
    "keeps unresolved original problems visible in %s",
    async (locale) => {
      await changeLocale(locale);
      const copy = appliedChangeCopy(locale);
      const onDoctor = vi.fn();
      render(
        <AppliedChangesNotice
          result={{
            ...result,
            diagnosis: { status: "complete", resolved: 0, remaining: 2, issues: [] },
          }}
          onDismiss={() => {}}
          onDoctor={onDoctor}
        />,
      );
      expect(screen.getByText(copy.remainingIssues(2))).toBeVisible();
      expect(screen.queryByText(copy.complete(0))).toBeNull();
      expect(screen.queryByText(copy.noNewIssues)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: copy.doctor }));
      expect(onDoctor).toHaveBeenCalledOnce();
    },
  );

  it("shows both genuinely resolved and still-present issues rather than presenting only the new findings", async () => {
    await changeLocale("en-US");
    const copy = appliedChangeCopy("en-US");
    render(
      <AppliedChangesNotice
        result={{ ...result, diagnosis: { ...result.diagnosis!, remaining: 2 } }}
        onDismiss={() => {}}
      />,
    );
    expect(screen.getByText(copy.complete(1))).toBeVisible();
    expect(screen.getByText(copy.remainingIssues(2))).toBeVisible();
    expect(screen.getByText(copy.newIssues(1))).toBeVisible();
  });

  it.each(["checking", "failed"] as const)(
    "retains the applied result with only the %s diagnosis state",
    async (status) => {
      await changeLocale("en-US");
      const copy = appliedChangeCopy("en-US");
      render(
        <AppliedChangesNotice
          result={{ ...result, diagnosis: { status, issues: [] } }}
          onDismiss={() => {}}
        />,
      );
      expect(screen.getByText(copy.applied(1))).toBeVisible();
      if (status === "checking") {
        expect(screen.getByRole("status", { name: copy.checking })).toBeVisible();
        expect(screen.queryByText(copy.checking)).toBeNull();
      } else expect(screen.getByText(copy.failed)).toBeVisible();
      expect(screen.queryByText(copy.complete(0))).toBeNull();
    },
  );
});
