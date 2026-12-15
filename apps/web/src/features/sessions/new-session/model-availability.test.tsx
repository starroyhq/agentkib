// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ManagedOptions } from "@agentkib/web-client";
import { NewSessionComposer } from "./new-session-composer";

const mockSession = vi.hoisted(() => ({
  locale: "zh-CN" as const,
  sessions: [],
  workspaces: [{ id: "w1", name: "Workspace 1" }],
  access: {
    status: "approved" as const,
    bootId: "boot-1",
    device: { id: "dev-1", accessMode: "full" as const, advancedControl: true, attachments: true },
  },
  client: {
    origin: "http://127.0.0.1:4123",
  },
}));

const mockNewSession = vi.hoisted(() => ({
  ready: true,
  busy: false,
  unknown: false,
  optionsLoading: false,
  optionsError: undefined as unknown,
  failure: undefined as unknown,
  providerDisabled: false,
  options: undefined as ManagedOptions | undefined,
  create: vi.fn(),
}));

vi.mock("@/features/conversation/web-session-context", () => ({
  useSession: () => mockSession,
}));

vi.mock("./use-new-session", () => ({
  useNewSession: () => mockNewSession,
  failureOf: () => ({ reason: "failed" }),
}));

afterEach(() => {
  cleanup();
  mockNewSession.create.mockReset();
  mockNewSession.options = undefined;
});

describe("Web NewSessionComposer model availability admission", () => {
  it("blocks sending when native default is unavailable, preserves draft text, and lets user switch to a prechecked alternative without auto-sending", async () => {
    mockNewSession.options = {
      available: true,
      models: [
        {
          id: "m-blocked",
          name: "Blocked Model",
          efforts: ["medium"],
          defaultEffort: "medium",
          availability: { available: false, reason: "model-ambiguous" },
        },
        {
          id: "m-ok",
          name: "Verified Model",
          efforts: ["medium"],
          defaultEffort: "medium",
          availability: { available: true, verification: "prechecked" },
        },
      ],
      defaults: {
        model: "m-blocked",
        effort: "medium",
        modelAvailability: { available: false, reason: "model-ambiguous" },
      },
      workspaces: [{ id: "w1", name: "Workspace 1" }],
    };

    render(
      <NewSessionComposer initial={{ agent: "devin", workspaceId: "w1" }} onCreated={vi.fn()} />,
    );

    const textarea = screen.getByRole("textbox", { name: "第一条消息" });
    fireEvent.change(textarea, { target: { value: "保留这条新建草稿" } });

    expect(screen.getByRole("status")).toHaveTextContent("无法确定具体模型");
    const sendBtn = screen.getByRole("button", { name: "发送" });
    expect(sendBtn).toBeDisabled();

    // One-click switch to prechecked alternative updates draft only — never auto-sends
    fireEvent.click(screen.getByRole("button", { name: "改用 Verified Model" }));
    expect(mockNewSession.create).not.toHaveBeenCalled();
    expect(textarea).toHaveValue("保留这条新建草稿");
    await waitFor(() => expect(sendBtn).toBeEnabled());
  });
});
