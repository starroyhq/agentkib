// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useEffect } from "react";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { render } from "@/features/conversation/web-reader-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composerAddCopy, useSendWhileRunningSetting } from "@agentkib/session-ui";
import {
  WebClient,
  sessionProviderDeclaration,
  type Access,
  type ConversationClientBridge,
  type Live,
  type UploadedAttachment,
} from "@agentkib/web-client";
import { SessionProvider, useSession } from "@/features/conversation/web-session-context";
import { SessionComposer } from "@/features/conversation/web-session-composer";
import { sessionCopy } from "@/features/conversation/session-copy";
import { composerLayoutCopy } from "@agentkib/session-ui";
import { managedControlCopy } from "@agentkib/session-ui";

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
const labels = [
  ["zh-CN", "选择附件文件"],
  ["zh-Hant", "選取附件檔案"],
  ["en-US", "Choose attachment files"],
  ["ja-JP", "添付ファイルを選択"],
] as const;
type Locale = (typeof labels)[number][0];
type RunningFixture = {
  compacting: boolean;
  queueAdd: boolean;
  preference: "queue" | "steer";
  omitPanelSlots?: boolean;
};
function fixture(attachments = true, send = true, full = true, running?: RunningFixture) {
  const summary = {
    id: "session",
    workspace_id: "workspace",
    agent: "codex" as const,
    title: "Attachment copy",
    availability: "readable" as const,
    archived: false,
    sidechain: false,
  };
  const access: Access = {
    status: "approved",
    protocolVersion: 2,
    csrfToken: "test",
    bootId: "boot",
    experimentalEnabled: true,
    device: {
      id: "paired-browser",
      name: "Test access",
      ...(full ? { accessMode: "full" as const } : {}),
      send,
      approve: send,
      attachments,
      advancedControl: send,
      ...(running ? { settings: true } : {}),
    },
  };
  const live: Live = {
    sessionId: "session",
    status: running ? "running" : "idle",
    revision: 1,
    sendEnabled: running ? false : send,
    ...(running
      ? {
          turnId: "active-turn",
          executionLocation: "agentkib" as const,
          ...(running.compacting ? { activity: "compacting" as const } : {}),
        }
      : {}),
    executionMode: "codex-managed",
    approvals: [],
    questions: [],
  };
  const upload = vi.fn(async (_id: string, file: File): Promise<UploadedAttachment> => ({
    id: "attachment",
    name: file.name,
    mime: file.type,
    size: file.size,
    version: "1",
  }));
  const request = vi.fn(async (path: string, body?: unknown) => {
    const operation = path.split("?")[0];
    if (operation === "access") return access;
    if (operation === "catalog")
      return {
        indexEnabled: true,
        sessions: [summary],
        workspaces: [{ id: "workspace", name: "Project", path: "/project" }],
      };
    if (operation === "events") return { events: [], warnings: [] };
    if (operation === "live") return live;
    if (running && operation === "settings/send-while-running")
      return { preference: running.preference };
    if (running && operation === "codex/queue")
      return { sessionId: "session", paused: false, data: [] };
    if (running && operation === "managed/action")
      return {
        sessionId: "session",
        requestId: (body as { requestId: string }).requestId,
        accepted: true,
        completed: true,
      };
    if (operation === "managed/capabilities")
      return {
        sessionId: "session",
        status: live.status,
        executionMode: "codex-managed",
        ...(running?.omitPanelSlots
          ? { provider: { ...sessionProviderDeclaration("codex"), composer: undefined } }
          : {}),
        features: {
          attachments: { available: attachments },
          send: { available: !running && send },
          context: { available: true },
          ...(running
            ? {
                "settings-state": { available: true },
                settings: { available: !running.compacting },
                ...(running.omitPanelSlots ? {} : { goal: { available: true } }),
                "queue-list": { available: true },
                "queue-add": { available: running.queueAdd },
                steer: { available: !running.compacting },
              }
            : {}),
        },
      };
    if (operation === "managed/settings")
      return {
        sessionId: "session",
        revision: 1,
        available: !!running,
        current: running ? { modelId: "model", effort: "low" } : { mode: "default" },
        defaults: running ? { modelId: "model", effort: "low" } : {},
        writable: {
          model: { available: !!running && !running.compacting },
          effort: { available: !!running && !running.compacting },
          mode: { available: false },
        },
        options: {
          models: running ? [{ id: "model", name: "Fixture Model", efforts: ["low", "high"] }] : [],
          collaborationModes: [],
          policies: [],
          serviceTiers: [],
        },
      };
    if (operation === "codex/goals")
      return { sessionId: "session", revision: 1, available: false, actions: {} };
    if (operation === "codex/context-options")
      return {
        sessionId: "session",
        revision: 1,
        resources: [{ id: "readme", kind: "file", name: "README.md", available: true }],
      };
    return { available: false, data: [] };
  });
  const bridge: ConversationClientBridge = {
    async request<T>(path: string, body?: unknown) {
      return (await request(path, body)) as T;
    },
    uploadAttachment: async (id, file, progress) => {
      const result = await upload(id, file);
      progress(100);
      return result;
    },
    stream(id, handlers) {
      let closed = false;
      queueMicrotask(() => {
        if (closed) return;
        handlers.open();
        if (id)
          handlers.event(
            "session-event",
            JSON.stringify({
              protocolVersion: 2,
              subscriptionId: id,
              sessionId: id,
              runtimeBootId: "runtime",
              epoch: "epoch",
              seq: 0,
              cursor: "cursor",
              type: "snapshot",
              payload: { live },
            }),
          );
        if (running) handlers.event("session-ready", JSON.stringify({ cursor: "cursor" }));
      });
      return () => {
        closed = true;
      };
    },
  };
  return {
    client: new WebClient(undefined, { type: "same-origin" }, bridge),
    request,
    upload,
    access,
  };
}
function Composer({ onReady }: { onReady?: () => void }) {
  const { access, sessions, selected, choose, page, controlReady, capabilities } = useSession();
  const { ready: preferenceReady } = useSendWhileRunningSetting();
  useEffect(() => {
    if (access?.status === "approved" && sessions.length && !selected) void choose("session");
  }, [access?.status, sessions.length, selected, choose]);
  useEffect(() => {
    if (page && controlReady && capabilities?.sessionId === selected && preferenceReady)
      onReady?.();
  }, [page, controlReady, capabilities?.sessionId, selected, preferenceReady, onReady]);
  return page ? <SessionComposer /> : null;
}

async function start(locale: Locale, f = fixture()) {
  render(
    <SessionProvider client={f.client} embedded initialLocale={locale}>
      <Composer />
    </SessionProvider>,
  );
  await screen.findByRole("textbox");
  await waitFor(() => expect(screen.getByRole("textbox")).toBeEnabled());
  return f;
}
function writes(f: ReturnType<typeof fixture>) {
  return f.request.mock.calls.filter(([, body]) => body !== undefined);
}
beforeEach(() => {
  sessionStorage.clear();
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
describe("paired Web commands during compaction", () => {
  const commands = ["/effort", "/model", "/goal"] as const;
  const entries = ["click", "Enter", "reverse"] as const;
  const hostModes = [
    { queueAdd: true, omitPanelSlots: false },
    { queueAdd: false, omitPanelSlots: false },
    { queueAdd: true, omitPanelSlots: true },
  ];
  const cases = commands.flatMap((command) =>
    hostModes.flatMap((mode) => entries.map((entry) => ({ command, entry, ...mode }))),
  );

  async function openComposer(running: RunningFixture) {
    const f = fixture(true, true, true, running);
    let onReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      onReady = resolve;
    });
    render(
      <SessionProvider client={f.client} embedded initialLocale="en-US">
        <Composer onReady={onReady} />
      </SessionProvider>,
    );
    await ready;
    return f;
  }

  function enterDraft(text: string) {
    const draft = screen.getByRole("textbox", { name: "Send a message" });
    fireEvent.change(draft, { target: { value: text } });
    fireEvent.keyDown(draft, { key: "Escape" });
    return draft;
  }

  async function submit(draft: HTMLElement, entry: (typeof entries)[number]) {
    const primary = draft.closest("form")!.querySelector('[data-slot="composer-primary-action"]')!;
    await act(async () => {
      if (entry === "click") fireEvent.click(primary);
      else fireEvent.keyDown(draft, { key: "Enter", ctrlKey: entry === "reverse" });
    });
    return primary;
  }

  it.each(cases)(
    "keeps $command local on $entry (queue $queueAdd, panel slots omitted $omitPanelSlots)",
    async ({ command, queueAdd, omitPanelSlots, entry }) => {
      const f = await openComposer({
        compacting: true,
        queueAdd,
        preference: entry === "reverse" ? "steer" : "queue",
        omitPanelSlots,
      });
      const draft = enterDraft(command);
      const primary = await submit(draft, entry);
      expect(writes(f)).toEqual([]);
      expect(draft).toHaveValue(command);
      expect(primary).toBeDisabled();
      expect(screen.queryByText("This panel is unavailable during context compaction")).toBeNull();
      expect(primary.closest('[data-slot="composer-primary-action-shell"]')).toHaveAttribute(
        "title",
        "This panel is unavailable during context compaction",
      );
    },
  );

  it.each(entries)("queues ordinary text through %s during compaction", async (entry) => {
    const f = await openComposer({
      compacting: true,
      queueAdd: true,
      preference: entry === "reverse" ? "steer" : "queue",
    });
    const draft = enterDraft("Keep this text");
    await submit(draft, entry);
    expect(writes(f)).toEqual([
      [
        "managed/action",
        expect.objectContaining({
          operation: "queue-add",
          text: "Keep this text",
        }),
      ],
    ]);
    expect(draft).toHaveValue("");
  });

  it.each(commands)(
    "still opens the local %s panel during a regular running turn",
    async (command) => {
      const f = await openComposer({ compacting: false, queueAdd: true, preference: "queue" });
      const draft = enterDraft(command);
      await submit(draft, "Enter");
      expect(screen.getByRole("dialog")).toBeVisible();
      expect(writes(f)).toEqual([]);
      expect(draft).toHaveValue("");
    },
  );
});

describe("Web access attachment and permission copy", () => {
  it.each(labels)(
    "uses general file copy and the real attachment picker in %s",
    async (locale, chooseLabel) => {
      const f = await start(locale);
      const resourceHint = composerLayoutCopy[locale].resourceNeedsMessage;
      const c = sessionCopy[locale];
      const input = screen.getByLabelText(c.attachment, { selector: "input" });
      await waitFor(() => expect(input).toBeEnabled());
      const picker = vi.spyOn(input, "click");
      fireEvent.click(screen.getByRole("button", { name: c.addContext }));
      const dialog = await screen.findByRole("dialog", { name: c.addContext });
      const choose = within(dialog).getByRole("button", { name: chooseLabel });
      expect(choose).toBeEnabled();
      expect(dialog).not.toHaveTextContent(/手机|手機|phone|スマートフォン/);
      fireEvent.click(
        within(dialog).getByRole("button", { name: composerAddCopy(locale).filesAndFolders }),
      );
      fireEvent.click(await within(dialog).findByRole("checkbox", { name: /README.md/ }));
      fireEvent.click(
        within(dialog).getByRole("button", { name: composerLayoutCopy[locale].done }),
      );
      expect(screen.queryByText(resourceHint)).not.toBeInTheDocument();
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
      expect(screen.getByText(resourceHint)).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: c.addContext }));
      fireEvent.click(await screen.findByRole("button", { name: chooseLabel }));
      expect(picker).toHaveBeenCalledOnce();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      const file = new File(["note"], "notes.txt", { type: "text/plain" });
      fireEvent.change(input, { target: { files: [file] } });
      await waitFor(() => expect(f.upload).toHaveBeenCalledExactlyOnceWith("session", file));
      expect(await screen.findByText("notes.txt")).toBeVisible();
      await waitFor(() =>
        expect(
          screen.getByRole("textbox").closest("form")!.querySelector('button[type="submit"]'),
        ).toBeEnabled(),
      );
      expect(screen.queryByText(resourceHint)).not.toBeInTheDocument();
      expect(screen.queryByText(managedControlCopy[locale].send)).not.toBeInTheDocument();
      expect(writes(f)).toEqual([]);
    },
  );
  it.each(labels)("keeps unsupported attachments disabled in %s", async (locale, chooseLabel) => {
    const f = await start(locale, fixture(false));
    const c = sessionCopy[locale];
    const input = screen.getByLabelText(c.attachment, { selector: "input" });
    expect(input).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: c.addContext }));
    const choose = await screen.findByRole("button", { name: chooseLabel });
    expect(choose).toBeDisabled();
    fireEvent.click(choose);
    fireEvent.change(input, { target: { files: [new File(["note"], "notes.txt")] } });
    expect(f.upload).not.toHaveBeenCalled();
    expect(writes(f)).toEqual([]);
  });
  it.each(labels)(
    "shows the actual read-only send permission notice without requiring handoff in %s",
    async (locale) => {
      const f = await start(locale, fixture(false, false));
      const expected = {
        "zh-CN": "当前访问没有发送权限。请在运行 AgentKib 的电脑上检查此访问的权限。",
        "zh-Hant": "目前存取沒有傳送權限。請在執行 AgentKib 的電腦上檢查此存取的權限。",
        "en-US":
          "This access does not include permission to send. Check its permissions on the computer running AgentKib.",
        "ja-JP":
          "現在のアクセスでは送信できません。AgentKib を実行しているコンピューターで、このアクセスの権限を確認してください。",
      }[locale];
      // No action here, so no floating reason: the send control is disabled instead (U16).
      const input = await screen.findByRole("textbox");
      expect(screen.queryByText(expected)).toBeNull();
      fireEvent.change(input, { target: { value: "Preserve this draft" } });
      const send = input.closest("form")!.querySelector('button[type="submit"]');
      expect(send).toBeDisabled();
      fireEvent.submit(input.closest("form")!);
      expect(input).toHaveValue("Preserve this draft");
      expect(f.upload).not.toHaveBeenCalled();
      expect(writes(f)).toEqual([]);
    },
  );
  it.each(labels)(
    "disables Add for a restricted device without explanatory tooltip in %s",
    async (locale) => {
      const f = await start(locale, fixture(false, true, false));
      const button = screen.getByRole("button", { name: sessionCopy[locale].addContext });
      expect(button).toBeDisabled();
      expect(button).toHaveAttribute("title", sessionCopy[locale].addContext);
      fireEvent.click(button);
      expect(f.upload).not.toHaveBeenCalled();
      expect(writes(f)).toEqual([]);
    },
  );
});
