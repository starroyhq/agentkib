import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  SESSION_OUTCOME_GRACE_MS,
  sessionProviderCapabilities,
  type Access,
  type ManagedActionResult,
  type ManagedAgent,
  type ManagedOptions,
  type NewSessionResources,
  type WebClient,
} from "@agentkib/web-client";
import {
  composerAddCopy,
  composerGoalCopy,
  composerModelCopy,
  newSessionCopy,
  openSessionContinuation,
  planModeCopy,
  pendingScope,
  takeNewSessionDraft,
  type SessionDegradationDraft,
} from "@agentkib/session-ui";
import { composerLayoutCopy } from "@agentkib/session-ui";
import { publishSessionInvalidation } from "@agentkib/conversation-state";
import { NewSessionComposer } from "./new-session-composer";
import { webNewSessionDraft } from "./web-new-session-draft";

const fixture = vi.hoisted(() => ({ session: undefined as unknown as Record<string, unknown> }));
const planLabel = planModeCopy("en-US").title;
const addCopy = composerAddCopy("en-US");
const goalCopy = composerGoalCopy("en-US");
vi.mock("@/features/conversation/web-session-context", () => ({
  useSession: () => fixture.session,
}));

const options: Record<ManagedAgent, ManagedOptions> = {
  antigravity: {
    available: true,
    models: [
      { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", efforts: ["low", "medium", "high"] },
    ],
    permissionModes: [
      { id: "default", name: "Default" },
      { id: "accept-edits", name: "Accept edits" },
      { id: "auto", name: "Auto" },
      { id: "plan", name: "Plan" },
    ],
    workspaces: [],
  },
  codex: {
    available: true,
    models: [
      { id: "gpt-6.1-sol", name: "gpt-6.1-sol", efforts: ["low", "medium", "high"] },
      { id: "gpt-6.1-mini", name: "gpt-6.1-mini", efforts: ["low", "medium"] },
    ],
    defaults: {
      model: "gpt-6.1-sol",
      effort: "medium",
      modelAvailability: { available: true, verification: "prechecked" },
    },
    policies: [
      { id: "workspace-write-on-request", name: "On request" },
      { id: "workspace-write-auto-review", name: "Auto review" },
      { id: "full-access-on-request", name: "Full access" },
    ],
    workspaces: [],
  },
  "claude-code": {
    available: true,
    permissionModes: [
      { id: "default", name: "default" },
      { id: "plan", name: "plan" },
      { id: "acceptEdits", name: "acceptEdits" },
    ],
    workspaces: [],
  },
  devin: {
    available: true,
    models: [],
    permissionModes: [
      { id: "auto", name: "auto" },
      { id: "accept-edits", name: "accept-edits" },
    ],
    workspaces: [],
  },
  "deepseek-harness": {
    available: true,
    agentPresets: [
      { id: "general", name: "General", description: null, isDefault: true, broken: null },
      { id: "ptc", name: "PTC", description: "Tool calls in code", isDefault: false, broken: null },
    ],
    workspaces: [],
  },
};

type ContinuationFixture = ReturnType<typeof continuedDraftFixture>;
function continuedDraftFixture(draft: SessionDegradationDraft, sourceId = "continue-source") {
  return (client: WebClient, access: Access) => {
    const store = openSessionContinuation(
      client,
      {
        id: sourceId,
        agent: "antigravity",
        workspace_id: "north",
        archived: false,
        sidechain: false,
        availability: "readable",
      },
      access,
      draft,
    );
    if (!store) throw new Error("Missing continuation draft fixture");
    return store;
  };
}

let origin = 0;
function setup({
  full = true,
  attachments = true,
  advancedControl = true,
  created = "created",
  disabled = false,
  onRender,
  codexOptions = options.codex,
  disabledSessionProviders,
  continuation,
  onContinuedDraftConsumed,
}: {
  full?: boolean;
  attachments?: boolean;
  advancedControl?: boolean;
  created?: string;
  disabled?: boolean;
  onRender?: () => void;
  codexOptions?: ManagedOptions;
  disabledSessionProviders?: Access["disabledSessionProviders"];
  continuation?: ContinuationFixture;
  onContinuedDraftConsumed?: () => void;
} = {}) {
  const client = {
    managedOptions: vi.fn(
      async (agent: ManagedAgent, _signal?: AbortSignal, _workspaceId?: string) =>
        agent === "codex" ? codexOptions : options[agent],
    ),
    managedAction: vi.fn(
      async (_operation: string, body: Record<string, unknown>): Promise<ManagedActionResult> => ({
        accepted: true,
        controlOutcome: "accepted",
        requestId: body.requestId as string,
        sessionId: created,
      }),
    ),
    newSessionResources: vi.fn(),
    receipt: vi.fn(async (requestId: string) => ({ found: false, requestId })),
  };
  const access: Access = {
    status: "approved",
    csrfToken: "csrf",
    bootId: "boot",
    protocolVersion: 2,
    experimentalEnabled: true,
    disabledSessionProviders,
    device: {
      id: "browser",
      name: "Browser",
      send: true,
      approve: true,
      manage: true,
      attachments,
      advancedControl,
      ...(full ? { accessMode: "full" } : {}),
    },
  };
  const continuedDraft = continuation?.(client as unknown as WebClient, access);
  fixture.session = {
    locale: "en-US",
    // A fresh origin keeps each test's cached options and saved identities apart.
    origin: `http://127.0.0.1:${2000 + ++origin}`,
    client,
    access,
    sessions: [
      {
        id: "s1",
        workspace_id: "atlas",
        agent: "codex",
        updated_at: "2026-11-11T10:00:00.000Z",
        archived: false,
        sidechain: false,
        availability: "readable",
      },
    ],
    workspaces: [
      { id: "north", name: "northstar-api", path: "/demo/northstar-api" },
      { id: "atlas", name: "atlas-studio", path: "/demo/atlas-studio" },
    ],
  };
  const onCreated = vi.fn();
  const composer = (
    <NewSessionComposer
      onCreated={onCreated}
      disabled={disabled}
      continuedDraft={continuedDraft}
      onContinuedDraftConsumed={onContinuedDraftConsumed}
    />
  );
  const view = render(
    onRender ? (
      <Profiler id="new session" onRender={onRender}>
        {composer}
      </Profiler>
    ) : (
      composer
    ),
  );
  return { client, continuedDraft, onCreated, view, access };
}
const message = () => screen.getByRole("textbox", { name: "First message" });
const send = () => screen.getByRole("button", { name: "Send" });
const modelCopy = composerModelCopy["en-US"];
const settingLabel = (name: string) => `${modelCopy.chooseEffort}: ${name}`;
const effortControl = () => screen.findByRole("slider", { name: modelCopy.chooseEffort });
async function highestEffort() {
  const thumb = await effortControl();
  fireEvent.keyDown(thumb, { key: "End" });
  await waitFor(() => expect(thumb).toHaveAttribute("aria-valuetext", "High"));
}
async function write(text: string) {
  fireEvent.change(message(), { target: { value: text } });
  await waitFor(() => expect(send()).toBeEnabled());
}

describe("Web NewSessionComposer", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    // The shared slider measures the control and thumb, which have no size in jsdom.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return new DOMRect(0, 0, this.hasAttribute("data-index") ? 28 : 240, 28);
      },
    );
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("keeps the first message and attachment when the new session dialog closes and reopens", async () => {
    const { onCreated, view } = setup();
    await write("Continue after closing");
    fireEvent.change(screen.getByLabelText("Add files", { selector: "input" }), {
      target: { files: [new File(["screenshot"], "screen.png", { type: "image/png" })] },
    });
    expect(screen.getByRole("button", { name: "Remove screen.png" })).toBeVisible();

    view.rerender(<></>);
    view.rerender(<NewSessionComposer onCreated={onCreated} />);
    expect(message()).toHaveValue("Continue after closing");
    expect(screen.getByRole("button", { name: "Remove screen.png" })).toBeVisible();
  });

  it("settles the original create after reopening without clearing a newer draft", async () => {
    const { client, onCreated, view } = setup();
    client.managedAction.mockRejectedValueOnce(new ApiError(504, "request_timeout"));
    await write("Original draft");
    fireEvent.click(send());
    await screen.findByText("Outcome unconfirmed");
    const requestId = String(client.managedAction.mock.calls[0]![1].requestId);

    view.rerender(<></>);
    client.receipt.mockResolvedValue({
      found: true,
      requestId,
      operation: "create",
      status: "accepted",
      workspaceId: "atlas",
      sessionId: "created-after-reopen",
    } as Awaited<ReturnType<typeof client.receipt>>);
    view.rerender(<NewSessionComposer onCreated={onCreated} />);
    expect(message()).toHaveValue("Original draft");
    fireEvent.change(message(), { target: { value: "Newer draft" } });
    await waitFor(() => expect(send()).toBeEnabled());
    expect(message()).toHaveValue("Newer draft");
    expect(onCreated).not.toHaveBeenCalled();
    expect(client.managedAction).toHaveBeenCalledOnce();
    expect(takeNewSessionDraft("created-after-reopen")).toBeUndefined();
    expect(
      takeNewSessionDraft("created-after-reopen", Date.now(), pendingScope("", "browser")),
    ).toMatchObject({
      text: "Original draft",
      send: false,
    });
  });

  it.each([59_999, 60_000])(
    "measures first-send consent from the create gesture (%d ms)",
    async (elapsed) => {
      const { client, onCreated } = setup();
      await write("Draft awaiting creation");
      let acceptCreation!: () => void;
      const creation = new Promise<void>((resolve) => {
        acceptCreation = resolve;
      });
      client.managedAction.mockImplementationOnce(
        async (_operation: string, body: Record<string, unknown>) => {
          await creation;
          return {
            accepted: true,
            controlOutcome: "accepted" as const,
            requestId: body.requestId as string,
            sessionId: "created",
          };
        },
      );
      const clickedAt = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(clickedAt);
      try {
        await act(async () => fireEvent.click(send()));
        expect(client.managedAction).toHaveBeenCalledOnce();
        expect(onCreated).not.toHaveBeenCalled();
        clock.mockReturnValue(clickedAt + elapsed);
        await act(async () => acceptCreation());
        expect(onCreated).toHaveBeenCalledExactlyOnceWith("created");
        expect(takeNewSessionDraft("created")).toEqual({
          text: "Draft awaiting creation",
          files: [],
          ...(elapsed < 60_000 ? { send: true, sendBefore: clickedAt + 60_000 } : { send: false }),
        });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("starts in the most recent workspace and hands the new session its first message", async () => {
    const { client, onCreated } = setup();
    expect(screen.getByRole("button", { name: "Workspace: atlas-studio" })).toBeVisible();
    await write("Add rate limiting to login");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Ask for approval/ }));
    await user.click(await screen.findByRole("menuitem", { name: /Full access/ }));
    fireEvent.click(send());

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("created"));
    expect(client.managedAction).toHaveBeenCalledExactlyOnceWith("create", {
      bootId: "boot",
      requestId: expect.any(String),
      workspaceId: "atlas",
      policyId: "full-access-on-request",
    });
    expect(takeNewSessionDraft("created")).toEqual({
      text: "Add rate limiting to login",
      files: [],
      send: true,
      sendBefore: expect.any(Number),
    });
    expect(JSON.parse(localStorage.getItem("agentkib.newSession.target")!)).toEqual({
      workspaceId: "atlas",
      agent: "codex",
    });
  });

  it("starts Codex with its offered Fast tier", async () => {
    const { client } = setup({
      codexOptions: {
        ...options.codex,
        provider: sessionProviderCapabilities("codex"),
        models: options.codex.models?.map((model) => ({ ...model, serviceTierIds: ["priority"] })),
        serviceTiers: [{ id: "priority", name: "Fast" }],
      },
    });
    const user = userEvent.setup();
    const picker = await screen.findByRole("button", {
      name: settingLabel("gpt-6.1-sol · Medium"),
    });
    expect(picker.querySelector('svg[fill="currentColor"]')).toBeNull();
    await user.click(picker);
    await user.click(
      await within(await screen.findByRole("dialog")).findByRole("button", {
        name: modelCopy.fast,
      }),
    );
    const fastPicker = screen.getByRole("button", {
      name: settingLabel(`gpt-6.1-sol · Medium · ${modelCopy.fast}`),
    });
    expect(fastPicker).toHaveTextContent(/^gpt-6\.1-sol Medium$/);
    await user.keyboard("{Escape}");

    await write("Review the routes");
    fireEvent.click(send());
    await waitFor(() => expect(client.managedAction).toHaveBeenCalledOnce());
    expect(client.managedAction.mock.calls[0]![1]).toMatchObject({
      workspaceId: "atlas",
      model: "gpt-6.1-sol",
      serviceTierId: "priority",
    });
  });

  it("offers a browser without full access only the policies the host takes from it", async () => {
    const { client } = setup({ full: false });
    await write("Tidy the logs");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Ask for approval/ }));
    expect(await screen.findAllByRole("menuitem")).toHaveLength(1);
    await user.keyboard("{Escape}");
    fireEvent.click(send());
    await waitFor(() => expect(client.managedAction).toHaveBeenCalledOnce());
    expect(client.managedAction.mock.calls[0]![1]).toMatchObject({
      policyId: "workspace-write-on-request",
    });
  });

  it("reserves the new agent's controls while loading and mounts the warm catalog in its first render", async () => {
    const renders: { agent: string | null; model: string | null }[] = [];
    const label = (prefix: string) =>
      document.querySelector(`button[aria-label^="${prefix}:"]`)?.getAttribute("aria-label") ??
      null;
    const { client } = setup({
      full: false,
      onRender: () =>
        renders.push({
          agent: label("Agent"),
          model: label(modelCopy.chooseEffort) ?? label("Model"),
        }),
    });
    let resolveDevin!: (value: ManagedOptions) => void;
    const devinCatalog = new Promise<ManagedOptions>((resolve) => {
      resolveDevin = resolve;
    });
    client.managedOptions.mockImplementation((agent) =>
      agent === "devin" ? devinCatalog : Promise.resolve(options[agent]),
    );

    const user = userEvent.setup();
    await screen.findByRole("button", { name: settingLabel("gpt-6.1-sol · Medium") });
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: "Devin" }));

    const modelPlaceholder = screen.getByRole("button", { name: "Model" });
    const permissionPlaceholder = screen.getByRole("button", {
      name: "Permissions",
    });
    expect(modelPlaceholder).toHaveAttribute("aria-disabled", "true");
    expect(modelPlaceholder).toHaveTextContent(/^$/);
    expect(permissionPlaceholder).toHaveAttribute("aria-disabled", "true");
    expect(permissionPlaceholder).toHaveTextContent(/^$/);
    await user.hover(modelPlaceholder);
    expect(await screen.findByRole("tooltip", { name: "Model" })).toBeVisible();
    await user.unhover(modelPlaceholder);
    modelPlaceholder.focus();
    expect(modelPlaceholder).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ask for approval/ })).not.toBeInTheDocument();
    fireEvent.change(message(), { target: { value: "Check the parser" } });
    expect(send()).toBeDisabled();

    await act(async () =>
      resolveDevin({
        ...options.devin,
        models: [{ id: "opus", name: "Claude Opus", efforts: ["high"] }],
        defaults: { model: "opus", effort: "high" },
        permissionModes: [
          { id: "accept-edits", name: "accept-edits" },
          { id: "dangerous", name: "dangerous" },
        ],
      }),
    );
    expect(screen.getByRole("button", { name: settingLabel("Claude Opus · High") })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: /Accept edits/ }));
    expect(await screen.findAllByRole("menuitem")).toHaveLength(1);
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Agent: Devin" }));
    await user.click(await screen.findByRole("menuitem", { name: "Codex" }));
    const start = renders.length;
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: "Devin" }));
    expect(renders.slice(start).find(({ agent }) => agent === "Agent: Devin")?.model).toBe(
      settingLabel("Claude Opus · High"),
    );
    expect(client.managedOptions.mock.calls.filter(([agent]) => agent === "devin")).toHaveLength(1);
  });

  it("keeps supported startup actions visible but disabled while a new agent's options load", async () => {
    const { client } = setup();
    let resolveOptions!: (value: ManagedOptions) => void;
    const pending = new Promise<ManagedOptions>((resolve) => {
      resolveOptions = resolve;
    });
    client.managedOptions.mockImplementation((agent) =>
      agent === "claude-code" ? pending : Promise.resolve(options[agent]),
    );
    const user = userEvent.setup();
    await screen.findByRole("button", { name: settingLabel("gpt-6.1-sol · Medium") });
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: "Claude Code" }));
    await user.click(screen.getByRole("button", { name: "Add context" }));
    const menu = await screen.findByRole("dialog", { name: "Add context" });
    const actions = [addCopy.filesAndFolders, goalCopy.title, planLabel].map((name) =>
      within(menu).getByRole("button", { name }),
    );
    for (const action of actions) {
      expect(action).toBeDisabled();
      expect(action).not.toHaveAttribute("title");
      await user.click(action);
    }
    expect(client.newSessionResources).not.toHaveBeenCalled();
    expect(client.managedAction).not.toHaveBeenCalled();

    await act(async () => {
      resolveOptions({
        ...options["claude-code"],
        provider: sessionProviderCapabilities("claude-code"),
      });
    });
    for (const action of actions) expect(action).toBeEnabled();
    expect(screen.getByRole("button", { name: "Tool permissions" })).toBeEnabled();
    expect(client.newSessionResources).not.toHaveBeenCalled();
    expect(client.managedAction).not.toHaveBeenCalled();
  });

  it("keeps a catalog from the previous host boot out of the new controls", async () => {
    const { client, onCreated, view } = setup();
    await screen.findByRole("button", { name: settingLabel("gpt-6.1-sol · Medium") });
    client.managedOptions.mockImplementationOnce(() => new Promise(() => {}));
    const access = fixture.session.access as Access;
    fixture.session = { ...fixture.session, access: { ...access, bootId: "rebooted" } };
    view.rerender(<NewSessionComposer onCreated={onCreated} />);

    expect(screen.getByRole("button", { name: "Model" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("button", { name: /gpt-6.1-sol/ })).not.toBeInTheDocument();
    expect(client.managedOptions).toHaveBeenCalledTimes(2);
  });

  it("keeps cached options during a background refresh but clears them if access is refused", async () => {
    const { client, onCreated, view } = setup({
      codexOptions: { ...options.codex, provider: sessionProviderCapabilities("codex") },
    });
    const model = settingLabel("gpt-6.1-sol · Medium");
    await screen.findByRole("button", { name: model });
    const stale = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000 + 1);
    try {
      let rejectRefresh!: (error: Error) => void;
      const refresh = new Promise<ManagedOptions>((_, reject) => {
        rejectRefresh = reject;
      });
      client.managedOptions.mockReturnValueOnce(refresh);
      view.unmount();
      const refreshed = render(<NewSessionComposer onCreated={onCreated} />);
      expect(screen.getByRole("button", { name: model })).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Add context" }));
      const menu = await screen.findByRole("dialog", { name: "Add context" });
      for (const name of [addCopy.filesAndFolders, goalCopy.title, planLabel])
        expect(within(menu).getByRole("button", { name })).toBeEnabled();
      await act(async () => rejectRefresh(new Error("temporarily offline")));
      expect(screen.getByRole("button", { name: model })).toBeEnabled();

      client.managedOptions.mockRejectedValueOnce(new ApiError(403, "workspace_not_authorized"));
      refreshed.unmount();
      render(<NewSessionComposer onCreated={onCreated} />);
      expect(await screen.findByRole("button", { name: "Model" })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      expect(screen.queryByRole("button", { name: model })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Add context" }));
      const deniedMenu = await screen.findByRole("dialog", { name: "Add context" });
      for (const name of [addCopy.filesAndFolders, goalCopy.title, planLabel])
        expect(within(deniedMenu).getByRole("button", { name })).toBeDisabled();
      expect(client.newSessionResources).not.toHaveBeenCalled();
      expect(client.managedAction).not.toHaveBeenCalled();
    } finally {
      stale.mockRestore();
    }
  });

  it("names the model when only the effort changes, as Codex needs", async () => {
    const { client } = setup();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: settingLabel("gpt-6.1-sol · Medium") }),
    );
    await highestEffort();
    await user.keyboard("{Escape}");
    await write("Tidy the logs");
    fireEvent.click(send());
    await waitFor(() => expect(client.managedAction).toHaveBeenCalledOnce());
    expect(client.managedAction.mock.calls[0]![1]).toMatchObject({
      model: "gpt-6.1-sol",
      effort: "high",
    });
  });

  it("verifies Claude startup choices against the selected workspace and hands off its first message", async () => {
    const { client, onCreated } = setup();
    let resolveOld!: (value: ManagedOptions) => void;
    const oldCatalog = new Promise<ManagedOptions>((resolve) => {
      resolveOld = resolve;
    });
    const claudeOptions = {
      ...options["claude-code"],
      provider: sessionProviderCapabilities("claude-code"),
    };
    client.managedOptions.mockImplementation(async (agent, _signal, workspaceId) => {
      if (agent !== "claude-code") return options[agent];
      if (workspaceId === "atlas") return oldCatalog;
      return {
        ...claudeOptions,
        models: [{ id: "north-claude", name: "North Claude", efforts: ["medium", "high"] }],
        defaults: { model: "north-claude", effort: "medium" },
      };
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: "Claude Code" }));
    const oldRequest = client.managedOptions.mock.calls.find(([agent]) => agent === "claude-code");
    expect(oldRequest).toEqual(["claude-code", expect.any(AbortSignal), "atlas"]);
    await user.click(screen.getByRole("button", { name: "Workspace: atlas-studio" }));
    await user.click(await screen.findByRole("button", { name: "northstar-api" }));
    expect(client.managedOptions).toHaveBeenCalledWith(
      "claude-code",
      expect.any(AbortSignal),
      "north",
    );
    expect(oldRequest?.[1]?.aborted).toBe(true);
    await act(async () =>
      resolveOld({
        ...claudeOptions,
        models: [{ id: "old", name: "Old Claude", efforts: ["low"] }],
        defaults: { model: "old", effort: "low" },
      }),
    );

    await user.click(
      await screen.findByRole("button", { name: settingLabel("North Claude · Medium") }),
    );
    const overview = await screen.findByRole("dialog");
    expect(
      within(overview).queryByRole("button", { name: modelCopy.fast }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(overview).getByRole("button", { name: `${modelCopy.chooseModel}: North Claude` }),
    );
    const models = await screen.findByRole("dialog", { name: modelCopy.model });
    expect(within(models).queryByRole("button", { name: "Old Claude" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: settingLabel("North Claude · Medium") }));
    await highestEffort();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Tool permissions" }));
    expect(screen.queryByRole("menuitem", { name: /Plan mode/ })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("menuitem", { name: /^Accept edits/ }));
    await user.click(screen.getByRole("button", { name: "Add context" }));
    expect(await screen.findByRole("button", { name: addCopy.attachment })).toBeEnabled();
    await user.click(await screen.findByRole("button", { name: planLabel }));
    const attachment = new File(["notes"], "notes.txt", { type: "text/plain" });
    fireEvent.paste(message(), { clipboardData: { files: [attachment] } });
    await write("Review the startup path");
    fireEvent.click(send());
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("created"));
    expect(client.managedAction).toHaveBeenCalledExactlyOnceWith("create", {
      agent: "claude-code",
      bootId: "boot",
      requestId: expect.any(String),
      workspaceId: "north",
      model: "north-claude",
      effort: "high",
      permissionMode: "plan",
      verifyStartupModel: true,
    });
    expect(takeNewSessionDraft("created")).toEqual({
      text: "Review the startup path",
      files: [attachment],
      send: true,
      sendBefore: expect.any(Number),
    });
  });

  it("stages a DSH goal without offering unsupported Plan or workspace resources", async () => {
    const { client, onCreated } = setup();
    client.managedOptions.mockImplementation(async (agent) =>
      agent === "deepseek-harness"
        ? { ...options[agent], provider: sessionProviderCapabilities(agent) }
        : options[agent],
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: "DeepSeek Harness" }));
    await screen.findByRole("button", { name: /General/ });
    await user.click(screen.getByRole("button", { name: "Add context" }));
    const menu = await screen.findByRole("dialog", { name: "Add context" });
    expect(within(menu).queryByRole("button", { name: planLabel })).not.toBeInTheDocument();
    expect(
      within(menu).queryByRole("button", { name: addCopy.filesAndFolders }),
    ).not.toBeInTheDocument();
    await user.click(within(menu).getByRole("button", { name: goalCopy.title }));
    const editor = await screen.findByRole("dialog", { name: goalCopy.title });
    expect(within(editor).queryByRole("spinbutton")).not.toBeInTheDocument();
    await user.type(
      within(editor).getByRole("textbox", { name: goalCopy.objective }),
      "Organize docs",
    );
    await user.click(within(editor).getByRole("button", { name: goalCopy.saveDraft }));
    expect(client.newSessionResources).not.toHaveBeenCalled();
    expect(client.managedAction).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Start goal" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("created"));
    expect(client.managedAction).toHaveBeenCalledExactlyOnceWith("create", {
      agent: "deepseek-harness",
      bootId: "boot",
      requestId: expect.any(String),
      workspaceId: "atlas",
    });
    expect(takeNewSessionDraft("created")).toEqual({
      text: "",
      files: [],
      goal: { objective: "Organize docs" },
      send: true,
      sendBefore: expect.any(Number),
    });
  });

  it("keeps Plan and its goal after reopening and waits for a first message", async () => {
    const { client, onCreated, view } = setup({
      codexOptions: { ...options.codex, provider: sessionProviderCapabilities("codex") },
    });
    const user = userEvent.setup();
    await screen.findByRole("button", { name: /gpt-6.1-sol/ });
    await user.click(screen.getByRole("button", { name: "Add context" }));
    const menu = await screen.findByRole("dialog", { name: "Add context" });
    await user.click(within(menu).getByRole("button", { name: goalCopy.title }));
    const editor = await screen.findByRole("dialog", { name: goalCopy.title });
    await user.type(
      within(editor).getByRole("textbox", { name: goalCopy.objective }),
      "Review docs",
    );
    await user.click(within(editor).getByRole("button", { name: goalCopy.saveDraft }));

    fireEvent.change(message(), { target: { value: "/plan" } });
    expect(screen.getByRole("listbox").parentElement).toHaveClass("top-full", "mt-2");
    expect(fireEvent.keyDown(message(), { key: "Enter" })).toBe(false);
    view.rerender(<></>);
    view.rerender(<NewSessionComposer onCreated={onCreated} />);
    expect(screen.getByRole("button", { name: "Exit Plan mode" })).toBeInTheDocument();
    expect(message()).toHaveValue("");
    const startGoal = screen.getByRole("button", { name: "Start goal" });
    expect(startGoal).toBeDisabled();
    expect(startGoal).not.toHaveAttribute("title");
    expect(screen.queryByText(goalCopy.planNeedsMessage)).not.toBeInTheDocument();
    expect(client.managedAction).not.toHaveBeenCalled();

    await write("Check the setup guide");
    await user.click(send());
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("created"));
    expect(client.managedAction).toHaveBeenCalledExactlyOnceWith(
      "create",
      expect.objectContaining({ mode: "plan", workspaceId: "atlas" }),
    );
    expect(takeNewSessionDraft("created")).toEqual({
      text: "Check the setup guide",
      files: [],
      goal: { objective: "Review docs" },
      send: true,
      sendBefore: expect.any(Number),
    });
  });

  it("cancels selected Plan and goal drafts from the toolbar without creating a session", async () => {
    const { client } = setup({
      codexOptions: { ...options.codex, provider: sessionProviderCapabilities("codex") },
    });
    const user = userEvent.setup();
    await screen.findByRole("button", { name: /gpt-6.1-sol/ });
    const add = screen.getByRole("button", { name: "Add context" });
    await user.click(add);
    await user.click(await screen.findByRole("button", { name: planLabel }));
    await user.click(add);
    await user.click(await screen.findByRole("button", { name: goalCopy.title }));
    const editor = within(await screen.findByRole("dialog", { name: goalCopy.title }));
    await user.type(editor.getByRole("textbox", { name: goalCopy.objective }), "Review docs");
    await user.click(editor.getByRole("button", { name: goalCopy.saveDraft }));

    await user.click(screen.getByRole("button", { name: "Exit Plan mode" }));
    await user.click(screen.getByRole("button", { name: goalCopy.clearDraft }));
    expect(screen.queryByRole("button", { name: "Exit Plan mode" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: goalCopy.title })).not.toBeInTheDocument();
    expect(send()).toBeDisabled();
    expect(client.managedAction).not.toHaveBeenCalled();
  });

  it("rejects references from a previous workspace visit or runtime boot", async () => {
    const { client, view, onCreated } = setup({
      codexOptions: { ...options.codex, provider: sessionProviderCapabilities("codex") },
    });
    let finishOldRead!: (page: NewSessionResources) => void;
    client.newSessionResources
      .mockReturnValueOnce(new Promise<NewSessionResources>((resolve) => (finishOldRead = resolve)))
      .mockResolvedValueOnce({
        workspaceId: "north",
        revision: 0,
        resources: [{ id: "new", name: "Current.md", kind: "file", available: true }],
      });
    const user = userEvent.setup();
    const browse = async () => {
      await user.click(screen.getByRole("button", { name: "Add context" }));
      await user.click(await screen.findByRole("button", { name: addCopy.filesAndFolders }));
    };
    await screen.findByRole("button", { name: /gpt-6.1-sol/ });
    await browse();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Workspace: atlas-studio" }));
    await user.click(await screen.findByRole("button", { name: "northstar-api" }));
    await browse();
    expect(await screen.findByRole("checkbox", { name: /Current.md/ })).toBeVisible();
    expect(client.newSessionResources.mock.calls[0]?.[3]?.aborted).toBe(true);
    await act(async () =>
      finishOldRead({
        workspaceId: "atlas",
        revision: 0,
        resources: [{ id: "old", name: "Previous.md", kind: "file", available: true }],
      }),
    );
    expect(screen.queryByRole("checkbox", { name: /Previous.md/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: /Current.md/ }));
    await user.click(screen.getByRole("button", { name: "Done" }));
    const resourceNeedsMessage = composerLayoutCopy["en-US"].resourceNeedsMessage;
    expect(send()).toBeDisabled();
    expect(send()).not.toHaveAttribute("title");
    expect(screen.queryByText(resourceNeedsMessage)).not.toBeInTheDocument();
    await write("Review the current file");

    fixture.session.access = { ...(fixture.session.access as Access), bootId: "new-boot" };
    view.rerender(<NewSessionComposer onCreated={onCreated} />);
    expect(
      await screen.findByText("This resource is no longer valid. Select it again."),
    ).toBeVisible();
    expect(send()).toBeDisabled();
    expect(send()).not.toHaveAttribute("title");
    expect(client.managedAction).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Remove Current.md/ }));
    await waitFor(() => expect(send()).toBeEnabled());
  });

  it("withholds workspace resources and goal writes without advanced control", async () => {
    const { client } = setup({
      advancedControl: false,
      codexOptions: { ...options.codex, provider: sessionProviderCapabilities("codex") },
    });
    await screen.findByRole("button", { name: /gpt-6.1-sol/ });
    fireEvent.click(screen.getByRole("button", { name: "Add context" }));
    const menu = await screen.findByRole("dialog", { name: "Add context" });
    expect(within(menu).getByRole("button", { name: addCopy.attachment })).toBeEnabled();
    expect(
      within(menu).queryByRole("button", { name: addCopy.filesAndFolders }),
    ).not.toBeInTheDocument();
    expect(within(menu).queryByRole("button", { name: goalCopy.title })).not.toBeInTheDocument();
    expect(client.newSessionResources).not.toHaveBeenCalled();
  });

  it("keeps Claude Plan explicit when switching to a workspace that offers only Execute", async () => {
    const { client, onCreated } = setup();
    client.managedOptions.mockImplementation(async (agent, _signal, workspaceId) =>
      agent === "claude-code" && workspaceId === "north"
        ? {
            ...options[agent],
            permissionModes: options[agent].permissionModes?.filter(({ id }) => id !== "plan"),
          }
        : options[agent],
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: "Claude Code" }));
    await user.click(await screen.findByRole("button", { name: "Tool permissions" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Accept edits/ }));
    await user.click(screen.getByRole("button", { name: "Add context" }));
    await user.click(await screen.findByRole("button", { name: planLabel }));
    await user.click(screen.getByRole("button", { name: "Tool permissions: Accept edits" }));
    expect(await screen.findByRole("menuitem", { name: /^Accept edits/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Workspace: atlas-studio" }));
    await user.click(await screen.findByRole("button", { name: "northstar-api" }));
    fireEvent.change(message(), { target: { value: "Review before making changes" } });
    expect(
      await screen.findByRole("button", { name: "Tool permissions: Accept edits" }),
    ).toBeEnabled();
    expect(send()).toBeDisabled();
    expect(client.managedAction).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Add context" }));
    await user.click(await screen.findByRole("button", { name: planLabel }));
    await waitFor(() => expect(send()).toBeEnabled());
    fireEvent.click(send());
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("created"));
    expect(client.managedAction).toHaveBeenCalledExactlyOnceWith("create", {
      agent: "claude-code",
      bootId: "boot",
      requestId: expect.any(String),
      workspaceId: "north",
      permissionMode: "acceptEdits",
    });
  });

  it("keeps the other startup entries when the device has no attachment grant", async () => {
    const { client } = setup({
      attachments: false,
      codexOptions: { ...options.codex, provider: sessionProviderCapabilities("codex") },
    });
    await screen.findByRole("button", { name: /gpt-6.1-sol/ });
    const add = screen.getByRole("button", { name: "Add context" });
    expect(add).toBeEnabled();
    fireEvent.click(add);
    const menu = await screen.findByRole("dialog", { name: "Add context" });
    expect(within(menu).getByRole("button", { name: addCopy.attachment })).toBeDisabled();
    for (const name of [addCopy.filesAndFolders, goalCopy.title, planLabel])
      expect(within(menu).getByRole("button", { name })).toBeEnabled();
    expect(client.newSessionResources).not.toHaveBeenCalled();
    expect(client.managedAction).not.toHaveBeenCalled();
  });

  it("holds source files in the pinned Antigravity draft until the user removes them", async () => {
    const file = new File(["image data"], "fixture.png", { type: "image/png" });
    const onContinuedDraftConsumed = vi.fn();
    const { client, continuedDraft, onCreated } = setup({
      continuation: continuedDraftFixture({
        text: "User's unsent text",
        files: [file],
        references: [],
      }),
      onContinuedDraftConsumed,
    });
    const separateDraft = webNewSessionDraft(
      client as unknown as import("@agentkib/web-client").WebClient,
      "browser",
    );
    separateDraft.update(() => ({
      text: "Existing draft",
      target: { agent: "codex", workspaceId: "atlas" },
    }));
    expect(message()).toHaveValue("User's unsent text");
    expect(screen.getByText("northstar-api")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Agent:/ })).not.toBeInTheDocument();
    expect(screen.getByText("The first message supports text only")).toBeVisible();
    expect(continuedDraft!.read().draft.files[0]).toBe(file);
    expect(send()).toBeDisabled();
    expect(client.managedAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove fixture.png" }));
    await waitFor(() => expect(send()).toBeEnabled());
    fireEvent.click(send());
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("created"));
    expect(client.managedAction).toHaveBeenCalledExactlyOnceWith(
      "create",
      expect.objectContaining({
        agent: "antigravity",
        workspaceId: "north",
        prompt: "User's unsent text",
      }),
    );
    expect(onContinuedDraftConsumed).toHaveBeenCalledOnce();
    expect(continuedDraft!.read().draft.target).toBeUndefined();
    expect(separateDraft.read().draft.text).toBe("Existing draft");
  });

  it.each(["accepted", "not-dispatched"])(
    "keeps a continued create bound to its original request through an unrelated %s reply",
    async (outcome) => {
      const { client, onCreated } = setup({
        continuation: continuedDraftFixture({
          text: "Recovered unsent draft",
          files: [],
          references: [],
        }),
      });
      if (outcome === "accepted") {
        client.managedAction.mockResolvedValueOnce({
          accepted: true,
          controlOutcome: "accepted",
          requestId: "different-request",
          sessionId: "unrelated-session",
        });
      } else {
        const error = new ApiError(409, "session-busy", "not-dispatched");
        error.controlBinding = { requestId: "different-request" };
        client.managedAction.mockRejectedValueOnce(error);
      }
      await waitFor(() => expect(send()).toBeEnabled());
      await act(async () => fireEvent.click(send()));

      expect(onCreated).not.toHaveBeenCalled();
      expect(message()).toHaveValue("Recovered unsent draft");
      expect(send()).toBeDisabled();
      const requestId = client.managedAction.mock.calls[0]![1].requestId as string;

      client.receipt.mockResolvedValue({
        found: true,
        requestId,
        status: "not-dispatched",
        recovery: "legacy-prepared",
        completionObserved: false,
      } as never);
      await act(async () => publishSessionInvalidation(client, "", ["receipts"]));
      expect(send()).toBeDisabled();
      expect(client.managedAction).toHaveBeenCalledTimes(1);

      const confirmedRefusal = {
        found: true,
        requestId,
        operation: "create",
        workspaceId: "north",
        sessionId: `antigravity-create:${requestId}`,
        executionMode: "antigravity-acp-managed",
        runtimeBootId: "runtime-one",
        status: "not-dispatched",
        completionObserved: false,
        ack: {
          accepted: false,
          requestId,
          runtimeBootId: "runtime-one",
          executionMode: "acp-managed",
          controlOutcome: "not-dispatched",
        },
      } as const;
      for (const conflict of [
        { sessionId: "different-pending-create" },
        { ack: { ...confirmedRefusal.ack, sessionId: "different-session" } },
        { executionMode: "devin-print" },
        {
          executionMode: "devin-print",
          status: "accepted",
          sessionId: "a".repeat(64),
          ack: {
            ...confirmedRefusal.ack,
            accepted: true,
            completed: true,
            controlOutcome: "accepted",
            executionMode: "devin-print",
            sessionId: "a".repeat(64),
          },
        },
      ]) {
        client.receipt.mockResolvedValue({ ...confirmedRefusal, ...conflict } as never);
        await act(async () => publishSessionInvalidation(client, "", ["receipts"]));
        expect(send()).toBeDisabled();
        expect(message()).toHaveValue("Recovered unsent draft");
        expect(onCreated).not.toHaveBeenCalled();
        fireEvent.click(send());
        expect(client.managedAction).toHaveBeenCalledTimes(1);
      }

      client.receipt.mockResolvedValue(confirmedRefusal as never);
      await act(async () => publishSessionInvalidation(client, "", ["receipts"]));
      expect(send()).toBeEnabled();
      expect(message()).toHaveValue("Recovered unsent draft");
      expect(onCreated).not.toHaveBeenCalled();
      expect(client.managedAction).toHaveBeenCalledTimes(1);

      client.managedAction.mockImplementationOnce(async (_operation, body) => ({
        accepted: true,
        controlOutcome: "accepted",
        requestId: body.requestId as string,
        sessionId: "new-session",
      }));
      await act(async () => fireEvent.click(send()));
      expect(client.managedAction.mock.calls[1]![1]).toMatchObject({
        prompt: "Recovered unsent draft",
        agent: "antigravity",
        workspaceId: "north",
      });
      expect(client.managedAction.mock.calls[1]![1].requestId).not.toBe(requestId);
      expect(onCreated).toHaveBeenCalledExactlyOnceWith("new-session");
    },
  );

  it("settles a late create receipt without leaving the other continued draft", async () => {
    const {
      client,
      continuedDraft: originalDraft,
      onCreated,
      view,
      access,
    } = setup({
      continuation: continuedDraftFixture({ text: "First draft", files: [], references: [] }),
    });
    let resolveCreate!: (result: ManagedActionResult) => void;
    client.managedAction.mockReturnValueOnce(
      new Promise<ManagedActionResult>((resolve) => {
        resolveCreate = resolve;
      }),
    );
    await waitFor(() => expect(send()).toBeEnabled());
    fireEvent.click(send());
    const requestId = client.managedAction.mock.calls[0]![1].requestId as string;

    const otherDraft = continuedDraftFixture(
      { text: "Other draft", files: [], references: [] },
      "other-source",
    )(client as unknown as WebClient, access);
    view.rerender(<NewSessionComposer continuedDraft={otherDraft} onCreated={onCreated} />);
    expect(message()).toHaveValue("Other draft");

    await act(async () =>
      resolveCreate({
        accepted: true,
        controlOutcome: "accepted",
        requestId,
        sessionId: "first-created",
      }),
    );
    expect(onCreated).not.toHaveBeenCalled();
    expect(message()).toHaveValue("Other draft");
    expect(originalDraft!.read().draft.target).toBeUndefined();
    expect(client.managedAction).toHaveBeenCalledOnce();
  });

  it.each([
    ["session-busy", "Antigravity is busy"],
    ["control-outcome-unconfirmed", "Outcome unconfirmed"],
  ])(
    "keeps the continuation draft and explains a %s without an internal detail",
    async (reason, explanation) => {
      const { client, onCreated } = setup({
        continuation: continuedDraftFixture({ text: "Keep this draft", files: [], references: [] }),
      });
      client.managedAction.mockRejectedValue(new ApiError(409, reason, "not-dispatched"));
      await waitFor(() => expect(send()).toBeEnabled());
      fireEvent.click(send());
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(explanation);
      expect(within(alert).queryByText("Details")).not.toBeInTheDocument();
      expect(alert).not.toHaveTextContent(reason);
      expect(message()).toHaveValue("Keep this draft");
      expect(client.managedAction).toHaveBeenCalledOnce();
      expect(onCreated).not.toHaveBeenCalled();
    },
  );

  it("starts Antigravity with the chosen model, thought level, mode and first message", async () => {
    const { client, onCreated } = setup({ created: "antigravity-created" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: "Antigravity" }));
    const defaultModel = `${modelCopy.chooseModel}: ${modelCopy.defaultModel}`;
    await user.click(await screen.findByRole("button", { name: defaultModel }));
    const modelSettings = await screen.findByRole("dialog", { name: modelCopy.modelSettings });
    await user.click(within(modelSettings).getByRole("button", { name: defaultModel }));
    const models = await screen.findByRole("dialog", { name: modelCopy.model });
    await user.click(within(models).getByRole("button", { name: "Gemini 3.8 Flash" }));
    await highestEffort();
    await user.keyboard("{Escape}");
    await user.click(await screen.findByRole("button", { name: /^Tool permissions/ }));
    await user.click(await screen.findByRole("menuitem", { name: /^Accept edits/ }));
    await write("Update the parser");
    fireEvent.click(send());

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("antigravity-created"));
    expect(client.managedAction).toHaveBeenCalledExactlyOnceWith(
      "create",
      expect.objectContaining({
        agent: "antigravity",
        workspaceId: "atlas",
        model: "gemini-3.8-flash",
        effort: "high",
        permissionMode: "accept-edits",
        prompt: "Update the parser",
      }),
    );
    expect(takeNewSessionDraft("antigravity-created")).toBeUndefined();
  });

  it("uses the target Antigravity model's effort range and keeps native Auto", async () => {
    const { client, onCreated } = setup();
    const catalogs = {
      ...options,
      antigravity: {
        ...options.antigravity,
        models: [
          { id: "wide", name: "Wide", efforts: ["low", "medium", "high", "xhigh"] },
          { id: "narrow", name: "Narrow", efforts: ["low", "medium", "high"] },
        ],
        defaults: { model: "wide", effort: "high", permissionMode: "default" },
      },
    };
    client.managedOptions.mockImplementation(async (agent) => catalogs[agent]);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: "Antigravity" }));
    await user.click(await screen.findByRole("button", { name: settingLabel("Wide · High") }));
    const thumb = await effortControl();
    fireEvent.keyDown(thumb, { key: "End" });
    await waitFor(() => expect(thumb).toHaveAttribute("aria-valuetext", "Extra high"));
    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: `${modelCopy.chooseModel}: Wide`,
      }),
    );
    await user.click(
      within(await screen.findByRole("dialog", { name: modelCopy.model })).getByRole("button", {
        name: "Narrow",
      }),
    );
    await highestEffort();
    await user.keyboard("{Escape}");
    await user.click(await screen.findByRole("button", { name: /^Tool permissions/ }));
    await user.click(await screen.findByRole("menuitem", { name: /^Auto/ }));
    await write("Update the parser");
    fireEvent.click(send());
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("created"));
    expect(client.managedAction).toHaveBeenCalledExactlyOnceWith(
      "create",
      expect.objectContaining({
        agent: "antigravity",
        model: "narrow",
        effort: "high",
        permissionMode: "auto",
      }),
    );
  });

  it("drops a saved selection of an Agent disabled by the host policy", async () => {
    localStorage.setItem("agentkib.newSession.target", JSON.stringify({ agent: "devin" }));
    const { client } = setup({ disabledSessionProviders: { devin: "session-unavailable" } });
    await userEvent.setup().click(await screen.findByRole("button", { name: "Agent: Codex" }));
    expect(await screen.findByRole("menuitem", { name: "Codex" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Devin" })).toBeNull();
    expect(client.managedOptions.mock.calls.map(([id]) => id)).not.toContain("devin");
  });

  it("skips an unavailable saved Agent and never requests its creation options", async () => {
    localStorage.setItem("agentkib.newSession.target", JSON.stringify({ agent: "antigravity" }));
    const { client } = setup({
      disabledSessionProviders: { antigravity: "antigravity-acp-disabled" },
    });
    expect(message()).toBeEnabled();
    expect(send()).toBeDisabled();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.submit(message().closest("form")!);
    await userEvent.setup().click(screen.getByRole("button", { name: "Agent: Codex" }));
    expect(await screen.findByRole("menuitem", { name: "Codex" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Antigravity" })).not.toBeInTheDocument();
    expect(new Set(client.managedOptions.mock.calls.map(([agent]) => agent))).toEqual(
      new Set(["codex"]),
    );
    expect(client.managedAction).not.toHaveBeenCalled();
  });

  it("starts Devin with an offered effort and Fast pair and never hands off its dispatched prompt", async () => {
    const { client, onCreated } = setup();
    client.managedOptions.mockImplementation(async (agent) =>
      agent === "devin"
        ? {
            ...options.devin,
            provider: sessionProviderCapabilities("devin"),
            models: [
              {
                id: "opus",
                name: "Claude Opus",
                efforts: ["low", "high"],
                serviceTierIds: ["fast"],
                variants: [
                  { id: "opus-low", effort: "low" },
                  { id: "opus-high", effort: "high" },
                  { id: "opus-high-fast", effort: "high", serviceTierId: "fast" },
                ],
              },
            ],
            serviceTiers: [{ id: "fast", name: "Fast" }],
          }
        : options[agent],
    );
    client.managedAction.mockRejectedValue(new ApiError(504, "request_timeout"));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: "Devin" }));
    expect(client.managedOptions).toHaveBeenCalledWith("devin", expect.any(AbortSignal), "atlas");
    expect(screen.getByRole("button", { name: "Add context" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: addCopy.attachment })).not.toBeInTheDocument();
    await user.click(
      await screen.findByRole("button", {
        name: `${modelCopy.chooseModel}: ${modelCopy.defaultModel}`,
      }),
    );
    const startSettings = within(
      await screen.findByRole("dialog", { name: modelCopy.modelSettings }),
    );
    expect(startSettings.queryByRole("button", { name: "Claude Opus" })).not.toBeInTheDocument();
    await user.click(
      startSettings.getByRole("button", {
        name: `${modelCopy.chooseModel}: ${modelCopy.defaultModel}`,
      }),
    );
    const models = await screen.findByRole("dialog", { name: modelCopy.model });
    await user.click(within(models).getByRole("button", { name: "Claude Opus" }));
    const overview = await screen.findByRole("dialog");
    const thumb = await effortControl();
    fireEvent.keyDown(thumb, { key: "Home" });
    await waitFor(() => expect(thumb).toHaveAttribute("aria-valuetext", "Low"));
    const fast = within(overview).getByRole("button", { name: modelCopy.fast });
    expect(fast).toBeDisabled();
    await highestEffort();
    expect(fast).toBeEnabled();
    await user.click(fast);
    expect(
      screen.getByRole("button", { name: settingLabel(`Claude Opus · High · ${modelCopy.fast}`) }),
    ).toBeVisible();
    expect(within(overview).queryByRole("slider")).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    await write("Check the parser");
    fireEvent.click(send());
    await screen.findByText("Outcome unconfirmed");
    const request = client.managedAction.mock.calls[0]![1];
    expect(request).toMatchObject({
      agent: "devin",
      workspaceId: "atlas",
      model: "opus",
      effort: "high",
      serviceTierId: "fast",
      prompt: "Check the parser",
    });
    expect(request).not.toHaveProperty("permissionMode");
    client.receipt.mockResolvedValue({
      found: true,
      requestId: request.requestId,
      operation: "create",
      status: "accepted",
      sessionId: "made",
    } as never);
    await act(async () => publishSessionInvalidation(client, "", ["receipts"]));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("made"));
    expect(client.managedAction).toHaveBeenCalledOnce();
    expect(takeNewSessionDraft("made")).toBeUndefined();
  });

  it.each(["direct", "receipt"])("keeps a busy first turn as a draft via %s", async (via) => {
    localStorage.setItem(
      "agentkib.newSession.target",
      JSON.stringify({ workspaceId: "atlas", agent: "antigravity" }),
    );
    const { client, onCreated } = setup();
    client.managedAction.mockRejectedValue(
      via === "direct"
        ? new ApiError(409, "session-busy", "not-dispatched")
        : new ApiError(504, "request_timeout"),
    );
    await write("Third turn");
    fireEvent.click(send());
    if (via === "receipt") {
      await screen.findByText("Outcome unconfirmed");
      const requestId = client.managedAction.mock.calls[0]![1].requestId as string;
      client.receipt.mockImplementation(async () => ({
        found: true,
        operation: "create",
        requestId,
        status: "not-dispatched",
        ack: { reason: "session-busy" },
      }));
      await act(async () => publishSessionInvalidation(client, "", ["receipts"]));
    }
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Antigravity is busy");
    expect(alert).toHaveTextContent("Check the session list");
    expect(alert).not.toHaveTextContent("The session was not created");
    expect(message()).toHaveValue("Third turn");
    expect(onCreated).not.toHaveBeenCalled();
    expect(client.managedAction).toHaveBeenCalledOnce();
    expect(send()).toBeEnabled();
  });

  it("keeps the draft and says why when nothing was created", async () => {
    const { client, onCreated } = setup();
    client.managedAction.mockRejectedValue(
      new ApiError(403, "workspace_not_authorized", "not-dispatched"),
    );
    await write("Add rate limiting");
    fireEvent.click(send());
    expect(await screen.findByRole("alert")).toHaveTextContent("The session was not created:");
    expect(message()).toHaveValue("Add rate limiting");
    expect(onCreated).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });

  it("blocks creation while an explicitly chosen policy is absent from the workspace catalog", async () => {
    const { client, onCreated } = setup();
    client.managedAction.mockImplementation(async (_operation, fields) => ({
      accepted: true,
      sessionId: "created",
      policyId: typeof fields.policyId === "string" ? fields.policyId : undefined,
    }));
    const provider = sessionProviderCapabilities("deepseek-harness")!;
    client.managedOptions.mockImplementation(async (agent, _signal, workspaceId) =>
      agent === "deepseek-harness"
        ? {
            ...options[agent],
            provider: { ...provider, create: { ...provider.create, permissionPicker: true } },
            policies:
              workspaceId === "atlas"
                ? [{ id: "team-policy", name: "Team policy" }]
                : [{ id: "read-only", name: "Read only" }],
          }
        : options[agent],
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: "DeepSeek Harness" }));
    await user.click(await screen.findByRole("button", { name: "Permissions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Team policy" }));
    await write("Keep the draft and its selected policy");
    await user.click(screen.getByRole("button", { name: "Workspace: atlas-studio" }));
    await user.click(await screen.findByRole("button", { name: "northstar-api" }));
    const permission = await screen.findByRole("button", { name: "Permissions: Team policy" });
    await waitFor(() => expect(permission).toBeEnabled());
    expect(send()).toBeDisabled();
    expect(message()).toHaveValue("Keep the draft and its selected policy");
    expect(client.managedAction).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();

    await user.click(permission);
    await user.click(await screen.findByRole("menuitem", { name: /^Read Only/ }));
    await user.click(send());
    expect(client.managedAction).toHaveBeenCalledExactlyOnceWith(
      "create",
      expect.objectContaining({
        workspaceId: "north",
        agent: "deepseek-harness",
        policyId: "read-only",
      }),
    );
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("created"));
  });

  it("keeps the draft when a recovered DSH create lacks policy confirmation", async () => {
    const { client, onCreated } = setup();
    const provider = sessionProviderCapabilities("deepseek-harness")!;
    client.managedOptions.mockImplementation(async (agent) =>
      agent === "deepseek-harness"
        ? {
            ...options[agent],
            provider: { ...provider, create: { ...provider.create, permissionPicker: true } },
            policies: [{ id: "team-policy", name: "Team policy" }],
          }
        : options[agent],
    );
    client.managedAction.mockRejectedValue(new ApiError(504, "request_timeout"));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: "DeepSeek Harness" }));
    await user.click(await screen.findByRole("button", { name: "Permissions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Team policy" }));
    await write("Only send with the team policy");
    await user.click(send());
    await waitFor(() => expect(client.receipt).toHaveBeenCalled());
    client.receipt.mockResolvedValue({
      found: true,
      requestId: client.managedAction.mock.calls[0]![1].requestId,
      operation: "create",
      status: "accepted",
      sessionId: "unconfirmed-session",
    } as never);
    await act(async () => publishSessionInvalidation(client, "", ["receipts"]));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not confirm the permissions for the new session. Your first message is still a draft.",
    );
    expect(message()).toHaveValue("Only send with the team policy");
    expect(onCreated).not.toHaveBeenCalled();
    expect(takeNewSessionDraft("unconfirmed-session")).toBeUndefined();
  });

  it.each(["on-use", "legacy-default", "legacy-row"] as const)(
    "does not prefill a Codex candidate without prechecked access (%s)",
    async (source) => {
      const { client } = setup({
        codexOptions: {
          ...options.codex,
          models: [
            {
              id: "candidate-a",
              isDefault: true,
              availability:
                source === "on-use" ? { available: true, verification: "on-use" } : undefined,
            },
            { id: "candidate-b", availability: { available: true, verification: "on-use" } },
            { id: "denied", availability: { available: false, reason: "account-restricted" } },
          ],
          defaults:
            source === "legacy-row" ? undefined : { model: "candidate-a", effort: "medium" },
        },
      });
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: modelCopy.modelSettings }));
      const overview = await screen.findByRole("dialog", { name: modelCopy.modelSettings });
      await user.click(within(overview).getByRole("button", { name: modelCopy.chooseModel }));
      const candidate = await screen.findByRole("button", {
        name: /candidate-b.*account access checked on use/i,
      });
      expect(screen.getByRole("button", { name: "denied" })).toBeDisabled();
      await user.click(candidate);
      await user.keyboard("{Escape}");
      expect(client.managedAction).not.toHaveBeenCalled();
      await write("Use the model I chose");
      await user.click(send());
      expect(client.managedAction).toHaveBeenCalledWith(
        "create",
        expect.objectContaining({ model: "candidate-b" }),
      );
    },
  );

  it("disables the fixed permission slot when a host explicitly does not support it", async () => {
    const provider = sessionProviderCapabilities("codex")!;
    const { client } = setup({
      codexOptions: {
        ...options.codex,
        provider: { ...provider, create: { ...provider.create, permissionPicker: false } },
      },
    });
    expect(await screen.findByRole("button", { name: "Permissions" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await write("Start with the native default");
    await userEvent.setup().click(send());
    expect(client.managedAction.mock.calls[0]?.[1]).not.toHaveProperty("policyId");
  });

  it.each([true, false])(
    "keeps an explicit new-session model when a background catalog refresh drops it (%s)",
    async (dropped) => {
      const model = (id: string) => ({
        id,
        availability: { available: true as const, verification: "on-use" as const },
      });
      const catalog = {
        ...options.codex,
        defaults: undefined,
        models: [model("candidate-a"), model("candidate-b")],
      };
      const { client, onCreated, view } = setup({ codexOptions: catalog });
      await screen.findByRole("button", { name: modelCopy.modelSettings });
      const stale = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000 + 1);
      try {
        let finishRefresh!: (options: ManagedOptions) => void;
        const refresh = new Promise<ManagedOptions>((resolve) => {
          finishRefresh = resolve;
        });
        client.managedOptions.mockReturnValueOnce(refresh);
        view.unmount();
        render(<NewSessionComposer onCreated={onCreated} />);
        const user = userEvent.setup();
        await user.click(await screen.findByRole("button", { name: modelCopy.modelSettings }));
        await user.click(screen.getByRole("button", { name: modelCopy.chooseModel }));
        await user.click(
          await screen.findByRole("button", {
            name: /candidate-b.*account access checked on use/i,
          }),
        );
        await user.keyboard("{Escape}");
        await write("Keep this draft on the model I picked");
        await act(async () =>
          finishRefresh(dropped ? { ...catalog, models: [model("candidate-a")] } : catalog),
        );
        expect(message()).toHaveValue("Keep this draft on the model I picked");
        if (dropped) {
          expect(send()).toBeDisabled();
          expect(screen.getByText(/refresh the list and choose a model/i)).toBeVisible();
          fireEvent.click(send());
          expect(client.managedAction).not.toHaveBeenCalled();
          await user.click(screen.getByRole("button", { name: /candidate-b/ }));
          await user.click(screen.getByRole("button", { name: /select model: candidate-b/i }));
          await user.click(
            await screen.findByRole("button", {
              name: /candidate-a.*account access checked on use/i,
            }),
          );
          await user.keyboard("{Escape}");
        }
        await user.click(send());
        expect(client.managedAction).toHaveBeenCalledExactlyOnceWith(
          "create",
          expect.objectContaining({ model: dropped ? "candidate-a" : "candidate-b" }),
        );
      } finally {
        stale.mockRestore();
      }
    },
  );

  it.each([true, false])(
    "preserves the selected reasoning effort when the catalog refresh changes its options (%s)",
    async (narrowed) => {
      const model = {
        id: "candidate-b",
        efforts: ["low", "high"],
        defaultEffort: "low",
        availability: { available: true as const, verification: "on-use" as const },
      };
      const catalog = { ...options.codex, defaults: undefined, models: [model] };
      const { client, onCreated, view } = setup({ codexOptions: catalog });
      await screen.findByRole("button", { name: modelCopy.modelSettings });
      const stale = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000 + 1);
      try {
        let finishRefresh!: (value: ManagedOptions) => void;
        const refresh = new Promise<ManagedOptions>((resolve) => {
          finishRefresh = resolve;
        });
        client.managedOptions.mockReturnValueOnce(refresh);
        view.unmount();
        render(<NewSessionComposer onCreated={onCreated} />);
        const user = userEvent.setup();
        await user.click(await screen.findByRole("button", { name: modelCopy.modelSettings }));
        await user.click(screen.getByRole("button", { name: modelCopy.chooseModel }));
        await user.click(
          screen.getByRole("button", { name: /candidate-b.*account access checked on use/i }),
        );
        const slider = await screen.findByRole("slider");
        fireEvent.keyDown(slider, { key: "End" });
        await user.keyboard("{Escape}");
        await write("Prepared for the selected reasoning effort");
        await act(async () =>
          finishRefresh(
            narrowed ? { ...catalog, models: [{ ...model, efforts: ["low"] }] } : catalog,
          ),
        );
        expect(message()).toHaveValue("Prepared for the selected reasoning effort");
        if (narrowed) {
          expect(send()).toBeDisabled();
          fireEvent.click(send());
          expect(client.managedAction).not.toHaveBeenCalled();
        } else {
          await user.click(send());
          expect(client.managedAction).toHaveBeenCalledExactlyOnceWith(
            "create",
            expect.objectContaining({ model: "candidate-b", effort: "high" }),
          );
        }
      } finally {
        stale.mockRestore();
      }
    },
  );

  it("keeps an offered DSH startup permission disabled on a restricted device", async () => {
    const { client } = setup({ full: false });
    client.managedOptions.mockImplementation(async (agent) =>
      agent === "deepseek-harness"
        ? { ...options[agent], policies: [{ id: "read-only", name: "Read Only" }] }
        : options[agent],
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: "DeepSeek Harness" }));
    expect(await screen.findByRole("button", { name: "Permissions" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await write("Start without an explicit policy");
    await user.click(send());
    expect(client.managedAction.mock.calls[0]?.[1]).not.toHaveProperty("policyId");
  });

  it.each([
    { agent: "claude-code", takenInSession: false, keepsDraft: true },
    { agent: "claude-code", takenInSession: true, keepsDraft: false },
    { agent: "antigravity", takenInSession: false, keepsDraft: false },
  ] as const)(
    "shows the catalog failure for $agent and only keeps unsent draft text (taken: $takenInSession)",
    async ({ agent, takenInSession, keepsDraft }) => {
      const sessionId = `missing-${agent}-${takenInSession}`;
      const prompt = "Update the parser";
      localStorage.setItem(
        "agentkib.newSession.target",
        JSON.stringify({ workspaceId: "atlas", agent }),
      );
      const { client, onCreated } = setup({ created: sessionId });
      onCreated.mockImplementation(async (id: string) => {
        if (takenInSession) expect(takeNewSessionDraft(id)).toMatchObject({ text: prompt });
        return "timed-out";
      });
      await write(prompt);
      fireEvent.click(send());
      expect(await screen.findByText(newSessionCopy("en-US").notListed)).toBeVisible();
      expect(message()).toHaveValue(keepsDraft ? prompt : "");
      expect(send()).toHaveProperty("disabled", !keepsDraft);
      expect(client.managedAction).toHaveBeenCalledExactlyOnceWith(
        "create",
        agent === "antigravity"
          ? expect.objectContaining({ agent, prompt })
          : expect.not.objectContaining({ prompt }),
      );
      expect(takeNewSessionDraft(sessionId)).toBeUndefined();
    },
  );

  it("never sends again while a create's outcome is unknown, and opens what it made", async () => {
    const { client, onCreated } = setup();
    client.managedAction.mockRejectedValue(new ApiError(504, "request_timeout"));
    await write("Add rate limiting");
    fireEvent.click(send());
    expect(await screen.findByText("Outcome unconfirmed")).toBeVisible();
    expect(send()).toBeDisabled();
    const requestId = (client.managedAction.mock.calls[0] as unknown[])[1] as {
      requestId: string;
    };
    client.receipt.mockResolvedValue({
      found: true,
      requestId: requestId.requestId,
      operation: "create",
      status: "accepted",
      sessionId: "made",
    } as never);
    await act(async () => publishSessionInvalidation(client, "", ["receipts"]));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("made"));
    expect(client.managedAction).toHaveBeenCalledOnce();
    expect(takeNewSessionDraft("made")).toMatchObject({ text: "Add rate limiting", send: true });
  });

  it("polls an unknown workspace creation without offering Continue or replaying the create", async () => {
    const { client, onCreated } = setup();
    client.managedAction.mockRejectedValue(new ApiError(504, "request_timeout"));
    await write("Keep the message for the new session");
    vi.useFakeTimers();
    try {
      await act(async () => fireEvent.click(send()));
      const requestId = client.managedAction.mock.calls[0]![1].requestId;
      expect(client.receipt.mock.calls.map(([id]) => id)).toEqual([requestId]);
      await act(() => vi.advanceTimersByTimeAsync(999));
      expect(client.receipt).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(client.receipt.mock.calls.map(([id]) => id)).toEqual([requestId, requestId]);
      await act(() => vi.advanceTimersByTimeAsync(SESSION_OUTCOME_GRACE_MS));
      expect(send()).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
      expect(onCreated).not.toHaveBeenCalled();

      client.receipt.mockResolvedValue({
        found: true,
        requestId,
        operation: "create",
        status: "accepted",
        workspaceId: "atlas",
        sessionId: "created-after-polling",
      } as never);
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(onCreated).toHaveBeenCalledExactlyOnceWith("created-after-polling");
      expect(client.managedAction).toHaveBeenCalledOnce();
      expect(takeNewSessionDraft("created-after-polling")).toMatchObject({
        text: "Keep the message for the new session",
        send: false,
      });
      const settledReads = client.receipt.mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(client.receipt).toHaveBeenCalledTimes(settledReads);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves Claude creation available while Codex awaits a receipt in the same workspace", async () => {
    const { client, onCreated } = setup();
    client.managedAction.mockRejectedValueOnce(new ApiError(504, "request_timeout"));
    await write("Work in Codex");
    fireEvent.click(send());
    await screen.findByText("Outcome unconfirmed");
    expect(send()).toBeDisabled();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: "Claude Code" }));
    await write("Work in Claude");
    await waitFor(() => expect(send()).toBeEnabled());
    fireEvent.click(send());
    await waitFor(() => expect(onCreated).toHaveBeenCalledExactlyOnceWith("created"));
    expect(client.managedAction.mock.calls[1]![1]).toMatchObject({
      agent: "claude-code",
      workspaceId: "atlas",
    });
    expect(takeNewSessionDraft("created")).toMatchObject({ text: "Work in Claude" });

    await user.click(screen.getByRole("button", { name: "Agent: Claude Code" }));
    await user.click(await screen.findByRole("menuitem", { name: "Codex" }));
    fireEvent.change(message(), { target: { value: "Check the original target" } });
    expect(await screen.findByText("Outcome unconfirmed")).toBeVisible();
    expect(send()).toBeDisabled();
    expect(client.managedAction).toHaveBeenCalledTimes(2);
  });

  it("sends Claude's mode only when chosen and a DeepSeek Harness preset only when not the default", async () => {
    const { client } = setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: /Claude Code/ }));
    await user.click(await screen.findByRole("button", { name: "Tool permissions" }));
    const menu = within(await screen.findByRole("menu", { name: "Tool permissions" }));
    expect(menu.getAllByRole("menuitem")).toHaveLength(2);
    expect(menu.getByRole("menuitem", { name: /^Manual approval/ })).not.toHaveAttribute(
      "aria-current",
    );
    expect(menu.getByRole("menuitem", { name: /^Accept edits/ })).not.toHaveAttribute(
      "aria-current",
    );
    await user.keyboard("{Escape}");
    await write("Map the routes");
    fireEvent.click(send());
    await waitFor(() => expect(client.managedAction).toHaveBeenCalledOnce());
    expect(client.managedAction.mock.calls[0]![1]).toEqual({
      agent: "claude-code",
      bootId: "boot",
      requestId: expect.any(String),
      workspaceId: "atlas",
    });

    cleanup();
    // The last session's Agent is remembered; start this one from Codex again.
    localStorage.clear();
    const dsh = setup();
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: /DeepSeek Harness/ }));
    const defaultPreset = await screen.findByRole("button", { name: "Preset: General" });
    expect(defaultPreset).toHaveTextContent(/^General$/);
    await user.click(defaultPreset);
    await user.click(await screen.findByRole("menuitem", { name: /PTC/ }));
    expect(screen.getByRole("button", { name: "Preset: PTC" })).toHaveTextContent(/^PTC$/);
    await write("Profile the parser");
    fireEvent.click(send());
    await waitFor(() => expect(dsh.client.managedAction).toHaveBeenCalledOnce());
    expect(dsh.client.managedAction.mock.calls[0]![1]).toMatchObject({
      agent: "deepseek-harness",
      agentPreset: "ptc",
    });
  });

  it("reads the current DSH workspace catalog and sends only its offered startup choices", async () => {
    const { client, onCreated } = setup();
    const dshOptions = options["deepseek-harness"];
    let resolveNorth!: (value: ManagedOptions) => void;
    const northCatalog = new Promise<ManagedOptions>((resolve) => {
      resolveNorth = resolve;
    });
    client.managedOptions.mockImplementation(async (agent, _signal, workspaceId) => {
      if (agent !== "deepseek-harness") return options[agent];
      if (workspaceId === "atlas") return dshOptions;
      return northCatalog;
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: "DeepSeek Harness" }));
    await user.click(await screen.findByRole("button", { name: /Preset/ }));
    await user.click(await screen.findByRole("menuitem", { name: /PTC/ }));
    expect(client.managedOptions).toHaveBeenCalledWith(
      "deepseek-harness",
      expect.any(AbortSignal),
      "atlas",
    );
    await user.click(screen.getByRole("button", { name: "Workspace: atlas-studio" }));
    await user.click(await screen.findByRole("button", { name: "northstar-api" }));
    expect(client.managedOptions).toHaveBeenCalledWith(
      "deepseek-harness",
      expect.any(AbortSignal),
      "north",
    );
    const loadingPreset = screen.getByRole("button", { name: "Preset" });
    expect(loadingPreset).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Model" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Permissions" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await act(async () =>
      resolveNorth({
        available: true,
        provider: sessionProviderCapabilities("deepseek-harness"),
        models: [{ id: "deepseek/chat", name: "DeepSeek Chat", efforts: ["low", "high"] }],
        defaults: { model: "deepseek/chat", effort: "low" },
        workspaces: [],
      }),
    );

    await user.click(
      await screen.findByRole("button", { name: settingLabel("DeepSeek Chat · Low") }),
    );
    expect(screen.queryByRole("button", { name: modelCopy.fast })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preset" })).toHaveAttribute("aria-disabled", "true");
    await highestEffort();
    await user.keyboard("{Escape}");
    await write("Profile the parser");
    fireEvent.click(send());
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("created"));
    expect(client.managedAction).toHaveBeenCalledExactlyOnceWith("create", {
      agent: "deepseek-harness",
      bootId: "boot",
      requestId: expect.any(String),
      workspaceId: "north",
      model: "deepseek/chat",
      effort: "high",
    });
    expect(takeNewSessionDraft("created")).toMatchObject({
      text: "Profile the parser",
      send: true,
    });
  });

  it("explains an Agent that cannot start sessions here", async () => {
    const { client } = setup();
    client.managedOptions.mockResolvedValue({
      available: false,
      reason: "codex-cli-version-too-old",
      workspaces: [],
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Agent: Codex" }));
    await user.click(await screen.findByRole("menuitem", { name: /Claude Code/ }));
    fireEvent.change(message(), { target: { value: "Add rate limiting" } });
    expect(await screen.findByText("Unavailable")).toBeVisible();
    expect(screen.queryByText(/Choose another Agent/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open Settings" })).not.toBeInTheDocument();
    expect(send()).toBeDisabled();
  });

  it("waits while the connection is lost", async () => {
    setup({ disabled: true });
    fireEvent.change(message(), { target: { value: "Add rate limiting" } });
    await screen.findByRole("button", { name: /Ask for approval/ });
    expect(send()).toBeDisabled();
  });
});
