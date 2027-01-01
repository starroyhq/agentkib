// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { deferred } from "@/test/deferred";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  sessionProviderCapabilities,
  type ManagedAgent,
  type ManagedOptions,
  type WebClient,
} from "@agentkib/web-client";
import {
  composerAddCopy,
  createNewSessionDraftStore,
  composerGoalCopy,
  composerModelCopy,
  NEW_SESSION_AGENTS,
  newSessionCopy,
  openSessionContinuation,
  planModeCopy,
  rememberNewSessionTarget,
  takeNewSessionDraft,
  type SessionDegradationDraft,
} from "@agentkib/session-ui";
import { initializeI18n } from "@/core/i18n";
import type { ConversationSessionSummary } from "@/core/types";
import { composerLayoutCopy } from "@agentkib/session-ui";
import { desktopNewSessionDraft } from "./desktop-new-session-draft";
import { NewSessionComposer, type NewSessionComposerProps } from "./NewSessionComposer";
import { useOpenWhenListed } from "./use-open-when-listed";

const doubles = vi.hoisted(() => ({
  client: {
    origin: "",
    access: vi.fn(),
    managedOptions: vi.fn(),
    newSessionResources: vi.fn(),
    managedAction: vi.fn(),
    receipt: vi.fn(),
    devinTerminal: vi.fn(),
  },
  controlChanged: undefined as (() => void) | undefined,
}));
vi.mock("@/core/conversation-bridge", () => ({
  createDesktopConversationClient: () => doubles.client,
}));
vi.mock("@/features/agents/AgentIcon", () => ({ AgentIcon: () => null }));
vi.mock("../conversation-catalog", () => ({
  refreshConversationCatalog: async () => undefined,
}));

const workspaces = [
  { id: "north", name: "northstar-api", last_active_at: "2026-11-09T10:00:00.000Z" },
  { id: "atlas", name: "atlas-studio", last_active_at: "2026-11-08T10:00:00.000Z" },
];
const options: Record<ManagedAgent, ManagedOptions> = {
  antigravity: {
    available: true,
    models: [{ id: "gemini-3.8-flash", efforts: ["low", "medium", "high"] }],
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
    models: [{ id: "gpt-6.1-sol", efforts: ["low", "medium", "high"], defaultEffort: "medium" }],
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
    models: [],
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
      { id: "smart", name: "smart" },
      { id: "dangerous", name: "dangerous" },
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
const modelCopy = composerModelCopy["en-US"];
const copy = newSessionCopy("en-US");
const addCopy = composerAddCopy("en-US");
const goalCopy = composerGoalCopy("en-US");
const pickerName = new RegExp(`^${modelCopy.chooseEffort}`);
const anyPickerName = new RegExp(`^(?:${modelCopy.chooseModel}|${modelCopy.chooseEffort}):`);
const claudeCatalog: ManagedOptions = {
  ...options["claude-code"],
  models: [
    { id: "default", name: "Default (recommended)", efforts: ["low", "high"] },
    { id: "sonnet", resolvedModel: "sonnet-native", name: "Sonnet", efforts: ["low", "high"] },
    { id: "opus", name: "Opus", efforts: ["low", "high"] },
  ],
  defaults: { model: "sonnet-native", effort: null },
};
const dshCatalog: ManagedOptions = {
  ...options["deepseek-harness"],
  provider: sessionProviderCapabilities("deepseek-harness"),
  models: [
    { id: "official/flash", name: "Flash", group: "Official", efforts: ["low", "high"] },
    {
      id: "local/pro",
      name: "Pro",
      group: "Local",
      efforts: ["low", "high"],
      defaultEffort: "low",
    },
  ],
  defaults: { model: "official/flash", effort: null },
};

function renderComposer(
  extra: Partial<NewSessionComposerProps> = {},
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  const props: NewSessionComposerProps = {
    workspaces,
    onCreated: vi.fn(),
    onAddWorkspace: vi.fn(),
    onOpenSettings: vi.fn(),
    ...extra,
  };
  render(
    <QueryClientProvider client={client}>
      <NewSessionComposer {...props} />
    </QueryClientProvider>,
  );
  return props;
}
async function openContinuedDraft(draft: SessionDegradationDraft) {
  const client = { ...doubles.client } as unknown as WebClient;
  const access = await doubles.client.access();
  const store = openSessionContinuation(
    client,
    {
      id: "continue-source",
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
}

const message = () => screen.getByRole("textbox", { name: "First message" });
const send = () => screen.getByRole("button", { name: "Send" });
const addContext = () => screen.getByRole("button", { name: "Add context" });
const planLabel = () => planModeCopy("en-US").title;
const optionSlot = (label: string) => screen.getByRole("button", { name: label });
async function write(text: string) {
  fireEvent.change(message(), { target: { value: text } });
  await waitFor(() => expect(send()).toBeEnabled());
}

async function openModelPicker() {
  fireEvent.click(await screen.findByRole("button", { name: pickerName }));
  return screen.findByRole("dialog", { name: pickerName });
}

async function openModels(currentName: string) {
  const picker = await openModelPicker();
  fireEvent.click(
    within(picker).getByRole("button", { name: `${modelCopy.chooseModel}: ${currentName}` }),
  );
  return screen.findByRole("dialog", { name: modelCopy.model });
}

async function openDefaultModelList() {
  const modelButton = `${modelCopy.chooseModel}: ${modelCopy.defaultModel}`;
  fireEvent.click(await screen.findByRole("button", { name: modelButton }));
  const overview = await screen.findByRole("dialog", { name: modelCopy.modelSettings });
  fireEvent.click(within(overview).getByRole("button", { name: modelButton }));
  return screen.findByRole("dialog", { name: modelCopy.model });
}

async function chooseHighestEffort() {
  const picker = await screen.findByRole("dialog", { name: pickerName });
  const thumb = await within(picker).findByRole("slider", { name: modelCopy.chooseEffort });
  fireEvent.keyDown(thumb, { key: "End" });
  await waitFor(() => expect(thumb).toHaveAttribute("aria-valuetext", "High"));
  fireEvent.keyDown(thumb, { key: "Escape" });
}

describe("NewSessionComposer", () => {
  beforeAll(() => initializeI18n("en-US"));
  beforeEach(() => {
    vi.resetAllMocks();
    desktopNewSessionDraft.update(() => ({
      text: "",
      files: [],
      additions: undefined,
      target: undefined,
    }));
    // BaseUI measures the slider before it exposes the thumb; jsdom has no layout.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const width = this.hasAttribute("data-index") ? 28 : 240;
        return new DOMRect(0, 0, width, 28);
      },
    );
    localStorage.clear();
    sessionStorage.clear();
    doubles.client.access.mockResolvedValue({
      status: "approved",
      bootId: "boot",
      csrfToken: "",
      protocolVersion: 2,
      experimentalEnabled: true,
      device: {
        id: "desktop",
        name: "Desktop",
        accessMode: "full",
        send: true,
        approve: true,
        manage: true,
        advancedControl: true,
      },
    });
    doubles.client.managedOptions.mockImplementation(async (agent: ManagedAgent) => options[agent]);
    doubles.client.receipt.mockResolvedValue({ found: false });
    Object.defineProperty(window, "desktopConversation", {
      configurable: true,
      value: {
        onControlChanged: (listener: () => void) => {
          doubles.controlChanged = listener;
          return () => undefined;
        },
      },
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("uses an installed Agent when detection rules out the default, keeping the draft", () => {
    const props: NewSessionComposerProps = {
      workspaces,
      onCreated: vi.fn(),
      onAddWorkspace: vi.fn(),
      onOpenSettings: vi.fn(),
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={client}>
        <NewSessionComposer {...props} />
      </QueryClientProvider>,
    );
    fireEvent.change(message(), { target: { value: "Keep my first message" } });
    view.rerender(
      <QueryClientProvider client={client}>
        <NewSessionComposer {...props} notInstalled={new Set(["codex"])} />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button", { name: "Agent: Claude Code" })).toBeVisible();
    expect(message()).toHaveValue("Keep my first message");
  });

  it("keeps sending disabled and opens the tools settings when no creation Agent is installed", () => {
    const props = renderComposer({ notInstalled: new Set(NEW_SESSION_AGENTS) });
    fireEvent.change(message(), { target: { value: "Keep this draft" } });

    expect(send()).toBeDisabled();
    expect(screen.getByText(copy.noInstalledAgent)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Tools & updates" }));
    expect(props.onOpenSettings).toHaveBeenCalledOnce();
    expect(message()).toHaveValue("Keep this draft");
  });

  it("reserves the selected Agent's slots while loading and reuses its cached options immediately", async () => {
    let resolveDevin!: (value: ManagedOptions) => void;
    const devinCatalog = new Promise<ManagedOptions>((resolve) => {
      resolveDevin = resolve;
    });
    doubles.client.managedOptions.mockImplementation((agent: ManagedAgent) =>
      agent === "devin" ? devinCatalog : Promise.resolve(options[agent]),
    );
    renderComposer();
    const chooseAgent = async (from: string, to: string) => {
      fireEvent.click(screen.getByRole("button", { name: `Agent: ${from}` }));
      fireEvent.click(await screen.findByRole("menuitem", { name: to }));
    };
    await write("Keep this draft while switching");
    await chooseAgent("Codex", "Devin");
    for (const label of [copy.permission, copy.model]) {
      expect(optionSlot(label)).toHaveAttribute("aria-disabled", "true");
      expect(optionSlot(label)).toHaveAttribute("aria-busy", "true");
      expect(optionSlot(label)).toHaveTextContent(label);
    }
    const user = userEvent.setup();
    await user.hover(optionSlot(copy.model));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ask for approval/ })).not.toBeInTheDocument();
    expect(addContext()).toBeDisabled();
    expect(send()).toBeDisabled();
    expect(message()).toHaveValue("Keep this draft while switching");

    await act(async () => {
      resolveDevin({
        ...options.devin,
        permissionModes: [{ id: "accept-edits", name: "Accept edits" }],
        models: [{ id: "devin-native", name: "Devin native model", efforts: ["high"] }],
        defaults: { model: "devin-native", effort: "high" },
      });
    });
    expect(await screen.findByRole("button", { name: /Devin native model/ })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /Accept edits/ }));
    const choices = await screen.findAllByRole("menuitem");
    expect(choices).toHaveLength(1);
    fireEvent.click(choices[0]!);
    await chooseAgent("Devin", "Codex");
    expect(screen.getByRole("button", { name: /gpt-6\.1-sol/ })).toBeEnabled();
    await chooseAgent("Codex", "Devin");
    expect(screen.getByRole("button", { name: /Devin native model/ })).toBeEnabled();
    expect(doubles.client.managedOptions).toHaveBeenCalledTimes(2);
    expect(doubles.client.managedAction).not.toHaveBeenCalled();
  });

  it("keeps supported startup actions visible but disabled until the host options arrive", async () => {
    let resolveOptions!: (value: ManagedOptions) => void;
    doubles.client.managedOptions.mockReturnValue(
      new Promise<ManagedOptions>((resolve) => {
        resolveOptions = resolve;
      }),
    );
    renderComposer();
    await waitFor(() => expect(doubles.client.managedOptions).toHaveBeenCalledOnce());
    const user = userEvent.setup();
    await user.click(addContext());
    const menu = await screen.findByRole("dialog", { name: "Add context" });
    const actions = [addCopy.filesAndFolders, goalCopy.title, planLabel()].map((name) =>
      within(menu).getByRole("button", { name }),
    );
    for (const action of actions) {
      expect(action).toBeDisabled();
      expect(action).not.toHaveAttribute("title");
      await user.click(action);
    }
    expect(doubles.client.newSessionResources).not.toHaveBeenCalled();
    expect(doubles.client.managedAction).not.toHaveBeenCalled();

    await act(async () => {
      resolveOptions({ ...options.codex, provider: sessionProviderCapabilities("codex") });
    });
    await waitFor(() => {
      for (const action of actions) expect(action).toBeEnabled();
    });
    expect(screen.getByRole("button", { name: /gpt-6\.1-sol/ })).toBeEnabled();
    expect(doubles.client.newSessionResources).not.toHaveBeenCalled();
    expect(doubles.client.managedAction).not.toHaveBeenCalled();
  });

  it.each(["saved", "directory"] as const)(
    "skips a disabled Devin from the %s target",
    async (source) => {
      doubles.client.access.mockResolvedValue({
        status: "approved",
        bootId: "boot",
        protocolVersion: 2,
        experimentalEnabled: true,
        disabledSessionProviders: { devin: "session-unavailable" },
        device: {
          id: "desktop",
          accessMode: "full",
          send: true,
          manage: true,
          advancedControl: true,
        },
      });
      if (source === "saved") rememberNewSessionTarget({ agent: "devin", workspaceId: "north" });
      renderComposer(source === "directory" ? { initial: { agent: "devin" } } : {});
      await screen.findByRole("button", { name: "Agent: Codex" });
      await write("Start with an enabled Agent");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(doubles.client.managedOptions).not.toHaveBeenCalledWith("devin", expect.anything());
      expect(doubles.client.managedAction).not.toHaveBeenCalled();
    },
  );

  it("omits a policy-disabled Agent from the new-session menu", async () => {
    doubles.client.access.mockResolvedValue({
      status: "approved",
      bootId: "boot",
      protocolVersion: 2,
      experimentalEnabled: true,
      disabledSessionProviders: { devin: "session-unavailable" },
      device: { id: "desktop", accessMode: "full", send: true, manage: true },
    });
    renderComposer();
    await write("Start a session");
    await userEvent.setup().click(screen.getByRole("button", { name: "Agent: Codex" }));
    expect(await screen.findByRole("menuitem", { name: "Codex" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Devin" })).toBeNull();
  });

  it("shows no selectable permissions or model when this device cannot create sessions", async () => {
    doubles.client.access.mockResolvedValue({
      status: "approved",
      bootId: "boot",
      csrfToken: "",
      protocolVersion: 2,
      experimentalEnabled: true,
      device: { id: "desktop", name: "Desktop", send: true, approve: false, manage: false },
    });
    renderComposer();
    await screen.findByRole("button", { name: copy.permission });
    expect(optionSlot(copy.permission)).toHaveAttribute("aria-disabled", "true");
    expect(optionSlot(copy.model)).toHaveAttribute("aria-disabled", "true");
    expect(doubles.client.managedOptions).not.toHaveBeenCalled();
    fireEvent.change(message(), { target: { value: "Draft only" } });
    expect(send()).toBeDisabled();
    fireEvent.click(send());
    expect(doubles.client.managedAction).not.toHaveBeenCalled();
  });

  it("keeps a warm catalogue through a transient error and removes it after access is refused", async () => {
    doubles.client.managedOptions.mockResolvedValue({
      ...options.codex,
      provider: sessionProviderCapabilities("codex"),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderComposer({}, client);
    await write("Keep this draft");
    const refresh = () => client.invalidateQueries({ queryKey: ["new-session-options"] });
    let resolveRefresh!: (value: ManagedOptions) => void;
    doubles.client.managedOptions.mockReturnValueOnce(
      new Promise<ManagedOptions>((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    let refreshing!: Promise<void>;
    act(() => {
      refreshing = refresh();
    });
    await waitFor(() => expect(doubles.client.managedOptions).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: /gpt-6\.1-sol/ })).toBeEnabled();
    fireEvent.click(addContext());
    const menu = await screen.findByRole("dialog", { name: "Add context" });
    for (const name of [addCopy.filesAndFolders, goalCopy.title, planLabel()])
      expect(within(menu).getByRole("button", { name })).toBeEnabled();
    await act(async () => {
      resolveRefresh({ ...options.codex, provider: sessionProviderCapabilities("codex") });
      await refreshing;
    });

    doubles.client.managedOptions.mockRejectedValueOnce(new ApiError(503, "host_offline"));
    await act(refresh);
    expect(screen.getByRole("button", { name: /gpt-6\.1-sol/ })).toBeEnabled();
    expect(send()).toBeEnabled();

    doubles.client.managedOptions.mockRejectedValueOnce(new ApiError(403, "permission_denied"));
    await act(refresh);
    await waitFor(() => expect(optionSlot(copy.model)).toHaveAttribute("aria-disabled", "true"));
    expect(optionSlot(copy.permission)).toHaveAttribute("aria-disabled", "true");
    for (const name of [addCopy.filesAndFolders, goalCopy.title, planLabel()])
      expect(within(menu).getByRole("button", { name })).toBeDisabled();
    expect(doubles.client.newSessionResources).not.toHaveBeenCalled();
    expect(send()).toBeDisabled();
    expect(message()).toHaveValue("Keep this draft");
    doubles.client.managedOptions.mockRejectedValueOnce(new ApiError(503, "host_offline"));
    await act(refresh);
    expect(optionSlot(copy.model)).toHaveAttribute("aria-disabled", "true");
    expect(send()).toBeDisabled();
  });

  it("keeps the first message, attachment, resource and goal when moving from home to sessions", async () => {
    doubles.client.managedOptions.mockResolvedValue({
      ...options.codex,
      provider: sessionProviderCapabilities("codex"),
    });
    doubles.client.newSessionResources.mockResolvedValue({
      workspaceId: "north",
      revision: 0,
      resources: [{ id: "guide", kind: "file", name: "Guide.md", available: true }],
    });
    renderComposer();
    const user = userEvent.setup();
    await write("Continue on the sessions page");
    const file = new File(["screenshot"], "screen.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("Add files", { selector: "input" }), {
      target: { files: [file] },
    });
    await user.click(addContext());
    await user.click(await screen.findByRole("button", { name: goalCopy.title }));
    await user.type(screen.getByRole("textbox", { name: goalCopy.objective }), "Improve docs");
    await user.click(screen.getByRole("button", { name: goalCopy.saveDraft }));
    await user.click(addContext());
    await user.click(await screen.findByRole("button", { name: addCopy.filesAndFolders }));
    await user.click(await screen.findByRole("checkbox", { name: /Guide.md/ }));
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.getByText("Guide.md")).toBeVisible();

    cleanup();
    renderComposer();
    expect(message()).toHaveValue("Continue on the sessions page");
    expect(screen.getByRole("button", { name: "Remove screen.png" })).toBeVisible();
    expect(screen.getByText("Guide.md")).toBeVisible();
    expect(screen.getByRole("button", { name: goalCopy.title })).toHaveAttribute(
      "title",
      "Improve docs",
    );
  });

  it("keeps the draft target when the next entry point offers a different default", async () => {
    renderComposer({ initial: { agent: "claude-code", workspaceId: "north" } });
    await write("Continue in the original workspace");
    cleanup();
    renderComposer({ initial: { agent: "codex", workspaceId: "south" } });
    expect(message()).toHaveValue("Continue in the original workspace");
    expect(screen.getByRole("button", { name: "Agent: Claude Code" })).toBeVisible();
    expect(desktopNewSessionDraft.read().draft.target).toEqual({
      agent: "claude-code",
      workspaceId: "north",
    });
  });

  it("shares a live draft with a later window and preserves edits when an older submission completes", async () => {
    const channelName = "new session draft " + crypto.randomUUID();
    const mainChannel = new BroadcastChannel(channelName);
    const menuChannel = new BroadcastChannel(channelName);
    try {
      const mainDraft = createNewSessionDraftStore(mainChannel);
      mainDraft.update(() => ({ text: "Original draft" }));
      const submitted = mainDraft.read();
      const menuDraft = createNewSessionDraftStore(menuChannel);
      await waitFor(() => expect(menuDraft.read().draft.text).toBe("Original draft"));

      menuDraft.update(() => ({ text: "Edited in the other window" }));
      await waitFor(() => expect(mainDraft.read().draft.text).toBe("Edited in the other window"));
      mainDraft.consume(submitted);
      expect(mainDraft.read().draft.text).toBe("Edited in the other window");
    } finally {
      mainChannel.close();
      menuChannel.close();
    }
  });

  it.each([59_999, 60_000])(
    "measures first-send consent from the create gesture (%d ms)",
    async (elapsed) => {
      const { onCreated } = renderComposer();
      await write("Draft awaiting creation");
      let acceptCreation!: () => void;
      const creation = new Promise<void>((resolve) => {
        acceptCreation = resolve;
      });
      doubles.client.managedAction.mockImplementationOnce(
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
        expect(doubles.client.managedAction).toHaveBeenCalledOnce();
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

  it("starts a Codex session with the chosen permission and hands it the first message", async () => {
    localStorage.setItem(
      "agentkib.newSession.target",
      JSON.stringify({ workspaceId: "atlas", agent: "codex" }),
    );
    doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
    const props = renderComposer();
    expect(screen.getByRole("button", { name: "Workspace: atlas-studio" })).toBeVisible();
    await write("Add rate limiting to login");
    const user = userEvent.setup();
    const fileInput = screen.getByLabelText("Add files", { selector: "input" });
    const chooseFile = vi.spyOn(fileInput, "click");
    await user.click(addContext());
    const addMenu = await screen.findByRole("dialog", { name: "Add context" });
    expect(within(addMenu).getByRole("button", { name: planLabel() })).toBeDisabled();
    await user.click(within(addMenu).getByRole("button", { name: addCopy.attachment }));
    expect(chooseFile).toHaveBeenCalledOnce();
    const file = new File(["spec"], "spec.md", { type: "text/markdown" });
    fireEvent.change(fileInput, { target: { files: [file] } });
    expect(screen.getByText("spec.md")).toBeVisible();
    await user.click(screen.getByRole("button", { name: /Ask for approval/ }));
    await user.click(await screen.findByRole("menuitem", { name: /Full access/ }));
    fireEvent.click(send());

    await waitFor(() => expect(props.onCreated).toHaveBeenCalledWith("created"));
    expect(doubles.client.managedAction).toHaveBeenCalledExactlyOnceWith("create", {
      bootId: "boot",
      requestId: expect.any(String),
      workspaceId: "atlas",
      policyId: "full-access-on-request",
    });
    expect(takeNewSessionDraft("created")).toEqual({
      text: "Add rate limiting to login",
      files: [file],
      send: true,
      sendBefore: expect.any(Number),
    });
    expect(JSON.parse(localStorage.getItem("agentkib.newSession.target")!)).toEqual({
      workspaceId: "atlas",
      agent: "codex",
    });
  });

  it("stages workspace references, Plan, and a goal before creating a native thread", async () => {
    const folder = {
      id: "opaque-folder",
      kind: "directory",
      name: "docs",
      available: true,
      navigationId: "opaque-nav",
    };
    const file = { id: "opaque-file", kind: "file", name: "Guide.md", available: true };
    doubles.client.managedOptions.mockResolvedValue({
      ...options.codex,
      provider: sessionProviderCapabilities("codex"),
    });
    doubles.client.newSessionResources
      .mockResolvedValueOnce({ workspaceId: "north", revision: 0, resources: [folder] })
      .mockResolvedValueOnce({ workspaceId: "north", revision: 0, resources: [file] });
    doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
    const props = renderComposer();
    const user = userEvent.setup();

    await screen.findByRole("button", { name: /gpt-6.1-sol/ });
    await user.click(addContext());
    expect(doubles.client.newSessionResources).not.toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: planLabel(), pressed: false })).toBeVisible();
    await user.keyboard("{Escape}");
    await user.type(message(), "/");
    expect(screen.getByRole("listbox").parentElement).toHaveClass("top-full");
    expect(screen.getByRole("option", { name: /\/plan/ })).toBeVisible();
    await user.keyboard("{Enter}");
    expect(message()).toHaveValue("");

    await user.click(addContext());
    expect(await screen.findByRole("button", { name: planLabel(), pressed: true })).toBeVisible();
    await user.click(await screen.findByRole("button", { name: goalCopy.title }));
    await user.type(screen.getByRole("textbox", { name: goalCopy.objective }), "Improve docs");
    fireEvent.change(screen.getByRole("spinbutton", { name: goalCopy.budget }), {
      target: { value: "4000" },
    });
    await user.click(screen.getByRole("button", { name: goalCopy.saveDraft }));
    const startGoal = screen.getByRole("button", { name: "Start goal" });
    expect(startGoal).toBeDisabled();
    expect(startGoal).not.toHaveAttribute("title");
    expect(screen.queryByText(goalCopy.planNeedsMessage)).not.toBeInTheDocument();
    await user.click(addContext());
    await user.click(await screen.findByRole("button", { name: addCopy.filesAndFolders }));
    await user.click(await screen.findByRole("checkbox", { name: /docs/ }));
    await user.click(screen.getByRole("button", { name: "Open folder: docs" }));
    await user.click(await screen.findByRole("checkbox", { name: /Guide.md/ }));
    await user.click(screen.getByRole("button", { name: "Done" }));
    const resourceNeedsMessage = composerLayoutCopy["en-US"].resourceNeedsMessage;
    expect(startGoal).toBeDisabled();
    expect(startGoal).not.toHaveAttribute("title");
    expect(screen.queryByText(resourceNeedsMessage)).not.toBeInTheDocument();
    expect(doubles.client.newSessionResources.mock.calls.map((call) => call.slice(0, 3))).toEqual([
      ["north", "codex", undefined],
      ["north", "codex", "opaque-nav"],
    ]);
    expect(doubles.client.managedAction).not.toHaveBeenCalled();

    await write("Review this project before updating the docs");
    expect(send()).toHaveAttribute("title", "Send");
    await user.click(send());
    await waitFor(() => expect(props.onCreated).toHaveBeenCalledWith("created"));
    expect(doubles.client.managedAction).toHaveBeenCalledExactlyOnceWith("create", {
      bootId: "boot",
      requestId: expect.any(String),
      workspaceId: "north",
      mode: "plan",
      policyId: "workspace-write-on-request",
    });
    expect(takeNewSessionDraft("created")).toEqual({
      text: "Review this project before updating the docs",
      files: [],
      resources: [folder, file],
      goal: { objective: "Improve docs", tokenBudget: 4000 },
      send: true,
      sendBefore: expect.any(Number),
    });
  });

  it("opens and removes a saved goal from the composer toolbar without creating a session", async () => {
    doubles.client.managedOptions.mockResolvedValue({
      ...options.codex,
      provider: sessionProviderCapabilities("codex"),
    });
    renderComposer();
    await write("Keep this first message");
    const user = userEvent.setup();
    await user.click(addContext());
    await user.click(await screen.findByRole("button", { name: goalCopy.title }));
    await user.type(screen.getByRole("textbox", { name: goalCopy.objective }), "Fix docs");
    await user.click(screen.getByRole("button", { name: goalCopy.saveDraft }));

    const goalChip = screen.getByRole("button", { name: goalCopy.title });
    expect(goalChip).toHaveAttribute("title", "Fix docs");
    await user.click(goalChip);
    expect(screen.getByRole("textbox", { name: goalCopy.objective })).toHaveValue("Fix docs");
    await user.click(screen.getByRole("button", { name: goalCopy.close }));
    await user.click(screen.getByRole("button", { name: goalCopy.clearDraft }));
    expect(screen.queryByRole("button", { name: goalCopy.title })).not.toBeInTheDocument();
    expect(message()).toHaveValue("Keep this first message");
    expect(doubles.client.managedAction).not.toHaveBeenCalled();
  });

  it("uses the host's create capabilities in preference to its local provider defaults", async () => {
    const provider = sessionProviderCapabilities("codex")!;
    doubles.client.managedOptions.mockResolvedValue({
      ...options.codex,
      provider: {
        ...provider,
        create: { ...provider.create, mode: "with-first-message", attachments: false },
      },
    } satisfies ManagedOptions);
    doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
    const props = renderComposer({ initial: { agent: "codex" } });

    await write("Review the routes");
    expect(addContext()).toBeDisabled();
    const file = new File(["draft"], "draft.txt", { type: "text/plain" });
    expect(fireEvent.paste(message(), { clipboardData: { files: [file] } })).toBe(false);
    expect(message().closest("form")).toHaveAttribute("data-attachment-rejected");
    expect(screen.queryByText(file.name)).not.toBeInTheDocument();
    expect(doubles.client.newSessionResources).not.toHaveBeenCalled();
    fireEvent.click(send());
    await waitFor(() => expect(props.onCreated).toHaveBeenCalledWith("created"));
    expect(doubles.client.managedAction).toHaveBeenCalledExactlyOnceWith("create", {
      bootId: "boot",
      requestId: expect.any(String),
      workspaceId: "north",
      policyId: "workspace-write-on-request",
      prompt: "Review the routes",
    });
    expect(takeNewSessionDraft("created")).toBeUndefined();
  });

  it("names the model when only the effort changes, as Codex needs", async () => {
    doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
    renderComposer();
    await openModelPicker();
    await chooseHighestEffort();
    await write("Tidy the logs");
    fireEvent.click(send());
    await waitFor(() => expect(doubles.client.managedAction).toHaveBeenCalledOnce());
    expect(doubles.client.managedAction.mock.calls[0]![1]).toMatchObject({
      workspaceId: "north",
      model: "gpt-6.1-sol",
      effort: "high",
    });
  });

  it("starts Codex with its offered Fast tier", async () => {
    doubles.client.managedOptions.mockResolvedValue({
      ...options.codex,
      provider: sessionProviderCapabilities("codex"),
      models: options.codex.models?.map((model) => ({ ...model, serviceTierIds: ["priority"] })),
      serviceTiers: [{ id: "priority", name: "Fast" }],
    } satisfies ManagedOptions);
    doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
    renderComposer();

    const picker = await openModelPicker();
    const fast = within(picker).getByRole("button", { name: modelCopy.fast });
    expect(fast).toBeEnabled();
    expect(fast.querySelector("svg")).toHaveAttribute("fill", "none");
    fireEvent.click(fast);
    await waitFor(() => expect(fast).toHaveAttribute("aria-pressed", "true"));
    expect(fast.querySelector("svg")).toHaveAttribute("fill", "currentColor");
    await userEvent.setup().keyboard("{Escape}");
    expect(screen.getByRole("button", { name: /gpt-6\.1-sol.*Fast/ })).toHaveTextContent(
      /^gpt-6\.1-sol Medium$/,
    );

    await write("Review the routes");
    fireEvent.click(send());
    await waitFor(() => expect(doubles.client.managedAction).toHaveBeenCalledOnce());
    expect(doubles.client.managedAction.mock.calls[0]![1]).toMatchObject({
      workspaceId: "north",
      model: "gpt-6.1-sol",
      serviceTierId: "priority",
    });
  });

  it("keeps the continued draft separate and only creates after unsupported additions are removed", async () => {
    const access = await doubles.client.access();
    doubles.client.access.mockResolvedValue({
      ...access,
      historySearch: true,
      historySearchScope: "local",
    });
    doubles.client.managedAction.mockImplementation(async (_operation, body) => ({
      accepted: true,
      controlOutcome: "accepted",
      requestId: body.requestId,
      sessionId: "continued",
    }));
    desktopNewSessionDraft.update(() => ({
      text: "Independent new session",
      target: { workspaceId: "atlas", agent: "codex" },
    }));
    const file = new File(["image data"], "fixture.png", { type: "image/png" });
    const continuedDraft = await openContinuedDraft({
      text: "Continue in my project",
      files: [file],
      references: [
        {
          reference: {
            sessionId: "source",
            recordId: "record",
            chunkId: "chunk",
            sourceRevision: "revision",
            start: 0,
            end: 12,
            contentHash: "hash",
          },
          title: "Original record",
          agent: "antigravity",
          kind: "assistant",
          toolName: null,
          content: "Prior output",
        },
      ],
    });
    renderComposer({ continuedDraft });
    expect(message()).toHaveValue("Continue in my project");
    expect(screen.getByText("northstar-api")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Agent:/ })).not.toBeInTheDocument();
    expect(screen.getByText("The first message supports text only")).toBeVisible();
    expect(continuedDraft.read().draft.files[0]).toBe(file);
    expect(send()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Remove fixture.png" }));
    expect(send()).toBeDisabled();
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove reference: Original record" }),
    );
    await waitFor(() => expect(send()).toBeEnabled());
    expect(doubles.client.managedAction).not.toHaveBeenCalled();
    fireEvent.click(send());
    await waitFor(() =>
      expect(doubles.client.managedAction).toHaveBeenCalledExactlyOnceWith(
        "create",
        expect.objectContaining({
          agent: "antigravity",
          workspaceId: "north",
          prompt: "Continue in my project",
        }),
      ),
    );
    expect(desktopNewSessionDraft.read().draft.text).toBe("Independent new session");
  });

  it.each(["accepted", "not-dispatched"])(
    "keeps a continued create bound to its original request through an unrelated %s reply",
    async (outcome) => {
      const continuedDraft = await openContinuedDraft({
        text: "Recovered unsent draft",
        files: [],
        references: [],
      });
      const { onCreated } = renderComposer({ continuedDraft });
      const { client } = doubles;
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
      });
      await act(async () => doubles.controlChanged?.());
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
        client.receipt.mockResolvedValue({ ...confirmedRefusal, ...conflict });
        await act(async () => doubles.controlChanged?.());
        expect(send()).toBeDisabled();
        expect(message()).toHaveValue("Recovered unsent draft");
        expect(onCreated).not.toHaveBeenCalled();
        fireEvent.click(send());
        expect(client.managedAction).toHaveBeenCalledTimes(1);
      }

      client.receipt.mockResolvedValue(confirmedRefusal);
      await act(async () => doubles.controlChanged?.());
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

  it.each([
    ["session-busy", "Antigravity is busy"],
    ["control-outcome-unconfirmed", "Outcome unconfirmed"],
  ])(
    "keeps the continuation draft and explains a %s without an internal detail",
    async (reason, explanation) => {
      const continuedDraft = await openContinuedDraft({
        text: "Keep this draft",
        files: [],
        references: [],
      });
      const { onCreated } = renderComposer({ continuedDraft });
      const { client } = doubles;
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

  it.each(["direct", "receipt"])("keeps a busy first turn as a draft via %s", async (via) => {
    doubles.client.managedAction.mockRejectedValue(
      via === "direct"
        ? new ApiError(409, "session-busy", "not-dispatched")
        : new ApiError(504, "request_timeout"),
    );
    const props = renderComposer({ initial: { agent: "antigravity" } });
    await write("Third turn");
    fireEvent.click(send());
    if (via === "receipt") {
      await screen.findByText("Outcome unconfirmed");
      const requestId = doubles.client.managedAction.mock.calls[0]![1].requestId as string;
      doubles.client.receipt.mockResolvedValue({
        found: true,
        operation: "create",
        requestId,
        status: "not-dispatched",
        ack: { reason: "session-busy" },
      });
      await act(async () => doubles.controlChanged?.());
    }
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Antigravity is busy");
    expect(alert).toHaveTextContent("Check the session list");
    expect(alert).not.toHaveTextContent("The session was not created");
    expect(message()).toHaveValue("Third turn");
    expect(props.onCreated).not.toHaveBeenCalled();
    expect(doubles.client.managedAction).toHaveBeenCalledOnce();
    expect(send()).toBeEnabled();
  });

  it("keeps the draft and says why when nothing was created", async () => {
    doubles.client.managedAction.mockRejectedValue(
      new ApiError(403, "workspace_not_authorized", "not-dispatched"),
    );
    const props = renderComposer();
    await write("Add rate limiting");
    fireEvent.click(send());

    expect(await screen.findByRole("alert")).toHaveTextContent("The session was not created:");
    expect(message()).toHaveValue("Add rate limiting");
    expect(props.onCreated).not.toHaveBeenCalled();
    expect(send()).toBeEnabled();
    expect(sessionStorage.length).toBe(0);
  });

  it("never sends again while a create's outcome is unknown, and opens what it made", async () => {
    doubles.client.managedAction.mockRejectedValue(new ApiError(504, "request_timeout"));
    const props = renderComposer();
    await write("Add rate limiting");
    fireEvent.click(send());

    expect(await screen.findByText("Outcome unconfirmed")).toBeVisible();
    expect(send()).toBeDisabled();
    await waitFor(() => expect(doubles.client.receipt).toHaveBeenCalled());
    const requestId = doubles.client.managedAction.mock.calls[0]![1].requestId as string;
    doubles.client.receipt.mockResolvedValue({
      found: true,
      requestId,
      operation: "create",
      status: "accepted",
      sessionId: "made",
    });
    await act(async () => doubles.controlChanged?.());

    await waitFor(() => expect(props.onCreated).toHaveBeenCalledWith("made"));
    expect(doubles.client.managedAction).toHaveBeenCalledOnce();
    expect(takeNewSessionDraft("made")).toMatchObject({ text: "Add rate limiting", send: true });
  });

  it("reads the saved create on foregrounding without repeating the mutation", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    doubles.client.managedAction.mockRejectedValue(new ApiError(504, "request_timeout"));
    const firstReceipt = new Promise<void>((resolve) => {
      doubles.client.receipt.mockImplementationOnce(async () => {
        resolve();
        return { found: false };
      });
    });
    const { onCreated } = renderComposer();
    await write("Keep the message for the new session");
    fireEvent.click(send());
    await screen.findByText("Outcome unconfirmed");
    expect(send()).toBeDisabled();
    await firstReceipt;
    expect(doubles.client.receipt).toHaveBeenCalledOnce();

    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(doubles.client.receipt).toHaveBeenCalledOnce();
    const requestId = doubles.client.managedAction.mock.calls[0]![1].requestId;
    doubles.client.receipt.mockResolvedValue({
      found: true,
      requestId,
      operation: "create",
      status: "accepted",
      workspaceId: "north",
      sessionId: "created-after-focus",
    });
    visibility.mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(onCreated).toHaveBeenCalledExactlyOnceWith("created-after-focus");
    expect(doubles.client.receipt.mock.calls.map(([id]) => id)).toEqual([requestId, requestId]);
    expect(doubles.client.managedAction).toHaveBeenCalledOnce();
    expect(takeNewSessionDraft("created-after-focus")).toMatchObject({
      text: "Keep the message for the new session",
      send: true,
    });
  });

  it("allows creating in another workspace and ignores an earlier target's late receipt", async () => {
    doubles.client.managedAction.mockRejectedValueOnce(new ApiError(504, "request_timeout"));
    let finishReceipt!: (result: unknown) => void;
    doubles.client.receipt.mockReturnValueOnce(
      new Promise((resolve) => {
        finishReceipt = resolve;
      }),
    );
    const { onCreated } = renderComposer();
    await write("Work in northstar");
    fireEvent.click(send());
    await screen.findByText("Outcome unconfirmed");
    await waitFor(() => expect(doubles.client.receipt).toHaveBeenCalledOnce());
    const requestId = doubles.client.managedAction.mock.calls[0]![1].requestId;
    expect(send()).toBeDisabled();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Workspace: northstar-api" }));
    await user.click(await screen.findByRole("button", { name: "atlas-studio" }));
    await write("Work in atlas");
    await act(async () =>
      finishReceipt({
        found: true,
        requestId,
        operation: "create",
        status: "accepted",
        workspaceId: "north",
        sessionId: "northstar-session",
      }),
    );
    expect(onCreated).not.toHaveBeenCalled();
    expect(takeNewSessionDraft("northstar-session")).toBeUndefined();
    expect(message()).toHaveValue("Work in atlas");
    expect(send()).toBeEnabled();

    doubles.client.managedAction.mockResolvedValueOnce({
      accepted: true,
      sessionId: "atlas-session",
    });
    fireEvent.click(send());
    await waitFor(() => expect(onCreated).toHaveBeenCalledExactlyOnceWith("atlas-session"));
    expect(doubles.client.managedAction).toHaveBeenCalledTimes(2);
    expect(doubles.client.managedAction.mock.calls[1]![1]).toMatchObject({ workspaceId: "atlas" });
  });

  it.each([undefined, "default"])(
    "starts from the session's workspace and sends Claude permission %s only when chosen",
    async (permissionMode) => {
      localStorage.setItem(
        "agentkib.newSession.target",
        JSON.stringify({ workspaceId: "atlas", agent: "codex" }),
      );
      doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
      renderComposer({ initial: { workspaceId: "north", agent: "claude-code" } });
      expect(screen.getByRole("button", { name: "Workspace: northstar-api" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Agent: Claude Code" })).toBeVisible();
      const user = userEvent.setup();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Tool permissions" })).not.toHaveAttribute(
          "aria-disabled",
          "true",
        ),
      );
      await user.click(screen.getByRole("button", { name: "Tool permissions" }));
      const menu = within(await screen.findByRole("menu", { name: "Tool permissions" }));
      const manual = menu.getByRole("menuitem", { name: /^Manual approval/ });
      const acceptEdits = menu.getByRole("menuitem", { name: /^Accept edits/ });
      expect(menu.getAllByRole("menuitem")).toEqual([manual, acceptEdits]);
      expect(manual).not.toHaveAttribute("aria-current");
      expect(acceptEdits).not.toHaveAttribute("aria-current");
      if (permissionMode) {
        await user.click(manual);
        expect(
          screen.getByRole("button", { name: "Tool permissions: Manual approval" }),
        ).toBeVisible();
      } else {
        await user.keyboard("{Escape}");
      }
      expect(screen.queryByRole("button", { name: anyPickerName })).not.toBeInTheDocument();
      await write("Map the routes");
      fireEvent.click(send());

      await waitFor(() => expect(doubles.client.managedAction).toHaveBeenCalledOnce());
      expect(doubles.client.managedAction.mock.calls[0]![1]).toEqual({
        agent: "claude-code",
        bootId: "boot",
        requestId: expect.any(String),
        workspaceId: "north",
        ...(permissionMode ? { permissionMode } : {}),
      });
    },
  );

  it.each([
    ["Plan", "plan"],
    ["Execute", "acceptEdits"],
  ])(
    "starts Claude in %s with the matching native permission field",
    async (mode, permissionMode) => {
      doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
      renderComposer({ initial: { workspaceId: "north", agent: "claude-code" } });
      const user = userEvent.setup();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Tool permissions" })).not.toHaveAttribute(
          "aria-disabled",
          "true",
        ),
      );
      await user.click(screen.getByRole("button", { name: "Tool permissions" }));
      const permissions = await screen.findByRole("menu", { name: "Tool permissions" });
      expect(within(permissions).queryByText(/Plan/)).not.toBeInTheDocument();
      await user.click(within(permissions).getByText("Accept edits"));

      await user.click(addContext());
      const addMenu = await screen.findByRole("dialog", { name: "Add context" });
      expect(within(addMenu).getByRole("button", { name: addCopy.attachment })).toBeVisible();
      await user.click(within(addMenu).getByText(planLabel()));
      await user.click(screen.getByRole("button", { name: "Tool permissions: Accept edits" }));
      expect(await screen.findByRole("menuitem", { name: /^Accept edits/ })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      await user.keyboard("{Escape}");
      if (mode === "Execute") {
        await user.click(addContext());
        const addMenu = await screen.findByRole("dialog", { name: "Add context" });
        const plan = within(addMenu).getByRole("button", { name: planLabel() });
        expect(plan).toHaveAttribute("aria-pressed", "true");
        await user.click(plan);
      }

      await write("Map the routes");
      fireEvent.click(send());
      await waitFor(() => expect(doubles.client.managedAction).toHaveBeenCalledOnce());
      expect(doubles.client.managedAction.mock.calls[0]![1]).toMatchObject({
        agent: "claude-code",
        permissionMode,
      });
    },
  );

  it("requires an explicit mode change if the next workspace cannot start in Plan", async () => {
    doubles.client.managedOptions.mockImplementation(async (_agent, _signal, workspaceId) =>
      workspaceId === "north"
        ? options["claude-code"]
        : { ...options["claude-code"], permissionModes: [{ id: "default", name: "default" }] },
    );
    renderComposer({ initial: { workspaceId: "north", agent: "claude-code" } });
    const user = userEvent.setup();
    await screen.findByRole("button", { name: "Tool permissions" });
    await user.click(addContext());
    const addMenu = await screen.findByRole("dialog", { name: "Add context" });
    await user.click(within(addMenu).getByRole("button", { name: planLabel() }));
    await write("Map the routes");

    await user.click(screen.getByRole("button", { name: "Workspace: northstar-api" }));
    await user.click(await screen.findByRole("button", { name: "atlas-studio" }));
    await screen.findByRole("button", { name: "Tool permissions" });
    expect(send()).toBeDisabled();
    expect(doubles.client.managedAction).not.toHaveBeenCalled();
    await user.click(addContext());
    const menu = await screen.findByRole("dialog", { name: "Add context" });
    await user.click(within(menu).getByRole("button", { name: planLabel() }));
    expect(send()).toBeEnabled();
  });

  it("uses Claude's native catalogue and submits an explicit model and effort before opening the session", async () => {
    doubles.client.managedOptions.mockResolvedValue({
      ...claudeCatalog,
      provider: sessionProviderCapabilities("claude-code"),
    });
    doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
    const props = renderComposer({ initial: { agent: "claude-code" } });
    const models = await openModels("Sonnet");
    expect(within(models).getByRole("button", { name: "Sonnet" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(within(models).getByRole("button", { name: "Opus" }));
    await chooseHighestEffort();
    await write("Review the routes");
    const file = new File(["spec"], "spec.md", { type: "text/markdown" });
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
    fireEvent.click(send());

    await waitFor(() => expect(props.onCreated).toHaveBeenCalledWith("created"));
    expect(doubles.client.managedOptions).toHaveBeenCalledWith(
      "claude-code",
      expect.any(AbortSignal),
      "north",
    );
    expect(doubles.client.managedAction).toHaveBeenCalledExactlyOnceWith("create", {
      agent: "claude-code",
      bootId: "boot",
      requestId: expect.any(String),
      workspaceId: "north",
      model: "opus",
      effort: "high",
      verifyStartupModel: true,
    });
    expect(takeNewSessionDraft("created")).toEqual({
      text: "Review the routes",
      files: [file],
      send: true,
      sendBefore: expect.any(Number),
    });
  });

  it.each(["times out", "is cancelled", "succeeds late"] as const)(
    "preserves Claude's first message when the new session catalog wait %s",
    async (end) => {
      const sessionId = `claude-missing-from-catalog-${end}`;
      const retryId = "claude-retry";
      const session = {
        id: sessionId,
        agent: "claude-code",
        workspace_id: "north",
        archived: false,
        sidechain: false,
        availability: "readable",
      } satisfies ConversationSessionSummary;
      doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId });
      const open = vi.fn();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      function Composer({ sessions }: { sessions: ConversationSessionSummary[] }) {
        const onCreated = useOpenWhenListed(sessions, open);
        return (
          <QueryClientProvider client={client}>
            <NewSessionComposer
              initial={{ agent: "claude-code" }}
              workspaces={workspaces}
              onCreated={onCreated}
              onAddWorkspace={vi.fn()}
              onOpenSettings={vi.fn()}
            />
          </QueryClientProvider>
        );
      }
      const view = render(<Composer sessions={[]} />);
      await write("Review the routes");
      const file = new File(["spec"], "spec.md", { type: "text/markdown" });
      fireEvent.change(document.querySelector('input[type="file"]')!, {
        target: { files: [file] },
      });
      vi.useFakeTimers();
      try {
        await act(async () => fireEvent.click(send()));
        expect(doubles.client.managedAction).toHaveBeenCalledExactlyOnceWith(
          "create",
          expect.not.objectContaining({ prompt: expect.any(String) }),
        );
        expect(send()).toBeDisabled();
        if (end === "is cancelled") {
          await act(async () => view.unmount());
          expect(takeNewSessionDraft(sessionId)).toEqual({
            text: "Review the routes",
            files: [file],
            send: false,
          });
          await act(async () => vi.advanceTimersByTimeAsync(50_000));
          expect(open).not.toHaveBeenCalled();
          return;
        }
        await act(async () => vi.advanceTimersByTimeAsync(49_999));
        expect(send()).toBeDisabled();
        expect(screen.queryByText(copy.notListed)).not.toBeInTheDocument();
        if (end === "succeeds late") {
          view.rerender(<Composer sessions={[session]} />);
          expect(open).toHaveBeenCalledExactlyOnceWith(session);
          expect(takeNewSessionDraft(sessionId)).toEqual({
            text: "Review the routes",
            files: [file],
            send: true,
            sendBefore: expect.any(Number),
          });
          expect(takeNewSessionDraft(sessionId)).toBeUndefined();
          return;
        }
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(send()).toBeEnabled();
        expect(message()).toHaveValue("Review the routes");
        expect(screen.getByText("spec.md")).toBeVisible();
        expect(screen.getByText(copy.notListed)).toBeVisible();

        const retry = { ...session, id: retryId };
        view.rerender(<Composer sessions={[session, retry]} />);
        expect(open).not.toHaveBeenCalled();
        expect(takeNewSessionDraft(sessionId)).toBeUndefined();

        doubles.client.managedAction.mockResolvedValueOnce({ accepted: true, sessionId: retryId });
        await act(async () => fireEvent.click(send()));
        expect(open).toHaveBeenCalledExactlyOnceWith(retry);
        expect(takeNewSessionDraft(retryId)).toEqual({
          text: "Review the routes",
          files: [file],
          send: true,
          sendBefore: expect.any(Number),
        });
        expect(takeNewSessionDraft(retryId)).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("opens Claude's model list when its default is unknown and resets both model and effort", async () => {
    doubles.client.managedOptions.mockResolvedValue({ ...claudeCatalog, defaults: undefined });
    doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
    renderComposer({ initial: { agent: "claude-code" } });
    const models = await openDefaultModelList();
    expect(within(models).getByRole("button", { name: "Default", pressed: true })).toBeVisible();
    expect(within(models).getByRole("button", { name: "Default (recommended)" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    fireEvent.click(within(models).getByRole("button", { name: "Opus" }));
    await chooseHighestEffort();

    const picker = await openModelPicker();
    expect(within(picker).queryByRole("button", { name: modelCopy.useDefaultEffort })).toBeNull();
    fireEvent.click(within(picker).getByRole("button", { name: modelCopy.reset }));
    await screen.findByRole("dialog", { name: modelCopy.modelSettings });
    await userEvent.setup().keyboard("{Escape}");
    expect(
      await screen.findByRole("button", {
        name: `${modelCopy.chooseModel}: ${modelCopy.defaultModel}`,
      }),
    ).toBeVisible();
    await write("Use the default model and effort");
    fireEvent.click(send());

    await waitFor(() => expect(doubles.client.managedAction).toHaveBeenCalledOnce());
    expect(doubles.client.managedAction.mock.calls[0]![1]).toEqual({
      agent: "claude-code",
      bootId: "boot",
      requestId: expect.any(String),
      workspaceId: "north",
    });
  });

  it("groups DSH models by provider and submits the preset together with model and effort", async () => {
    let resolveCatalog!: (value: ManagedOptions) => void;
    doubles.client.managedOptions.mockReturnValue(
      new Promise<ManagedOptions>((resolve) => {
        resolveCatalog = resolve;
      }),
    );
    doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
    renderComposer({ initial: { agent: "deepseek-harness" } });
    expect(optionSlot(copy.preset)).toHaveAttribute("aria-disabled", "true");
    expect(optionSlot(copy.model)).toHaveAttribute("aria-disabled", "true");
    expect(optionSlot(copy.permission)).toHaveAttribute("aria-disabled", "true");
    await act(async () => resolveCatalog(dshCatalog));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /General/ }));
    await user.click(await screen.findByRole("menuitem", { name: /PTC/ }));
    const models = await openModels("Flash");
    expect(within(models).getByText("Official")).toBeVisible();
    expect(within(models).getByText("Local")).toBeVisible();
    fireEvent.click(within(models).getByRole("button", { name: "Pro" }));
    expect(await screen.findByRole("slider", { name: modelCopy.chooseEffort })).toHaveAttribute(
      "aria-valuetext",
      "Default · Low",
    );
    await chooseHighestEffort();
    await write("Profile the parser");
    fireEvent.click(send());

    await waitFor(() => expect(doubles.client.managedAction).toHaveBeenCalledOnce());
    expect(doubles.client.managedOptions).toHaveBeenCalledWith(
      "deepseek-harness",
      expect.any(AbortSignal),
      "north",
    );
    expect(doubles.client.managedAction.mock.calls[0]![1]).toMatchObject({
      agent: "deepseek-harness",
      agentPreset: "ptc",
      model: "local/pro",
      effort: "high",
    });
    expect(doubles.client.managedAction.mock.calls[0]![1]).not.toHaveProperty("prompt");
    expect(takeNewSessionDraft("created")?.text).toBe("Profile the parser");
  });

  it("shows registered presets, keeps the host order and explains a disabled preset in its title", async () => {
    doubles.client.managedOptions.mockResolvedValue({
      available: true,
      workspaces: [],
      agentPresets: [
        { id: "standard", name: null, description: null, isDefault: true, broken: null },
        {
          id: "broken",
          name: "Broken preset",
          description: null,
          isDefault: false,
          broken: "preset-load-failed",
        },
      ],
    });
    renderComposer({ initial: { agent: "deepseek-harness" } });
    const user = userEvent.setup();
    const preset = await screen.findByRole("button", { name: /Standard mode/ });
    await user.click(preset);
    const items = await screen.findAllByRole("menuitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAccessibleName(/Standard mode/);
    expect(items[1]).toHaveAccessibleName("Broken preset");
    expect(items[1]).toHaveAttribute("aria-disabled", "true");
    expect(items[1]).not.toHaveAttribute("title");
    await user.click(items[1]!);
    expect(preset).toHaveTextContent("Standard mode");
  });

  it("disables DSH's startup preset UI when the host declares it unavailable", async () => {
    const provider = sessionProviderCapabilities("deepseek-harness")!;
    doubles.client.managedOptions.mockResolvedValue({
      ...dshCatalog,
      provider: { ...provider, create: { ...provider.create, agentPresets: false } },
    });
    doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
    renderComposer({ initial: { agent: "deepseek-harness" } });
    await write("Start with the default preset");
    expect(screen.queryByRole("button", { name: /Preset/ })).not.toBeInTheDocument();
    fireEvent.click(send());
    await waitFor(() => expect(doubles.client.managedAction).toHaveBeenCalledOnce());
    expect(doubles.client.managedAction.mock.calls[0]![1]).not.toHaveProperty("agentPreset");
  });

  it.each(["direct", "receipt"])(
    "keeps the first message when DSH model selection fails via %s",
    async (via) => {
      const reason = "dsh-create-model-not-applied";
      doubles.client.managedOptions.mockResolvedValue(dshCatalog);
      doubles.client.managedAction.mockRejectedValue(
        via === "direct"
          ? new ApiError(409, reason, "not-dispatched")
          : new ApiError(504, "request_timeout"),
      );
      const props = renderComposer({ initial: { agent: "deepseek-harness" } });
      const models = await openModels("Flash");
      fireEvent.click(within(models).getByRole("button", { name: "Pro" }));
      await chooseHighestEffort();
      await write("Keep this draft");
      fireEvent.click(send());

      if (via === "receipt") {
        await waitFor(() => expect(doubles.client.receipt).toHaveBeenCalled());
        const requestId = doubles.client.managedAction.mock.calls[0]![1].requestId as string;
        doubles.client.receipt.mockResolvedValue({
          found: true,
          operation: "create",
          requestId,
          sessionId: "blank",
          status: "not-dispatched",
          ack: { reason },
        });
        await act(async () => doubles.controlChanged?.());
      }

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Could not confirm the model for the new session. Your first message is still a draft.",
      );
      expect(screen.getByRole("alert")).not.toHaveTextContent("The session was not created:");
      expect(message()).toHaveValue("Keep this draft");
      expect(props.onCreated).not.toHaveBeenCalled();
      expect(doubles.client.managedAction).toHaveBeenCalledOnce();
    },
  );

  it.each(["direct", "receipt", "mismatched-response", "mismatched-receipt"])(
    "keeps the selected native DSH policy and draft when startup permissions fail via %s",
    async (via) => {
      const reason = "dsh-create-permission-not-applied";
      doubles.client.managedOptions.mockResolvedValue({
        ...dshCatalog,
        policies: [{ id: "team-policy", name: "Team policy" }],
      });
      if (via === "mismatched-response")
        doubles.client.managedAction.mockResolvedValue({
          accepted: true,
          sessionId: "blank",
          policyId: "other-policy",
        });
      else
        doubles.client.managedAction.mockRejectedValue(
          via === "direct"
            ? new ApiError(409, reason, "not-dispatched")
            : new ApiError(504, "request_timeout"),
        );
      const props = renderComposer({ initial: { agent: "deepseek-harness" } });
      const user = userEvent.setup();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Permissions" })).not.toHaveAttribute(
          "aria-disabled",
          "true",
        ),
      );
      await user.click(screen.getByRole("button", { name: "Permissions" }));
      await user.click(await screen.findByRole("menuitem", { name: "Team policy" }));
      await write("Keep this permission and draft");
      fireEvent.click(send());
      await waitFor(() =>
        expect(doubles.client.managedAction).toHaveBeenCalledExactlyOnceWith(
          "create",
          expect.objectContaining({ policyId: "team-policy", agent: "deepseek-harness" }),
        ),
      );

      if (via === "receipt" || via === "mismatched-receipt") {
        await waitFor(() => expect(doubles.client.receipt).toHaveBeenCalled());
        const requestId = doubles.client.managedAction.mock.calls[0]![1].requestId as string;
        doubles.client.receipt.mockResolvedValue({
          found: true,
          operation: "create",
          requestId,
          sessionId: "blank",
          status: via === "receipt" ? "not-dispatched" : "accepted",
          ack: via === "receipt" ? { reason } : { policyId: "other-policy" },
        });
        await act(async () => doubles.controlChanged?.());
      }

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Could not confirm the permissions for the new session. Your first message is still a draft.",
      );
      expect(message()).toHaveValue("Keep this permission and draft");
      expect(screen.getByRole("button", { name: "Permissions: Team policy" })).toBeVisible();
      expect(props.onCreated).not.toHaveBeenCalled();
    },
  );

  it("clears a workspace's Claude model selection when moving to a different workspace", async () => {
    doubles.client.managedOptions.mockImplementation(
      async (agent: ManagedAgent, _signal, workspaceId) =>
        workspaceId === "north" ? claudeCatalog : options[agent],
    );
    doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
    renderComposer({ initial: { agent: "claude-code" } });
    const models = await openModels("Sonnet");
    fireEvent.click(within(models).getByRole("button", { name: "Opus" }));
    await chooseHighestEffort();

    fireEvent.click(screen.getByRole("button", { name: "Workspace: northstar-api" }));
    fireEvent.click(await screen.findByRole("button", { name: "atlas-studio" }));
    await write("Review the routes");
    expect(screen.queryByRole("button", { name: anyPickerName })).not.toBeInTheDocument();
    fireEvent.click(send());
    await waitFor(() => expect(doubles.client.managedAction).toHaveBeenCalledOnce());
    expect(doubles.client.managedAction.mock.calls[0]![1]).toEqual({
      agent: "claude-code",
      bootId: "boot",
      requestId: expect.any(String),
      workspaceId: "atlas",
    });
  });

  it("sends a DeepSeek Harness preset only when it is not DSH's default", async () => {
    doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
    renderComposer({ initial: { agent: "deepseek-harness" } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /General/ }));
    await user.click(await screen.findByRole("menuitem", { name: /PTC/ }));
    await write("Profile the parser");
    fireEvent.click(send());

    await waitFor(() => expect(doubles.client.managedAction).toHaveBeenCalledOnce());
    expect(doubles.client.managedAction.mock.calls[0]![1]).toMatchObject({
      agent: "deepseek-harness",
      agentPreset: "ptc",
    });
  });

  it("submits a supported Devin effort and Fast variant and shows its model capacity", async () => {
    const catalog: ManagedOptions = {
      ...options.devin,
      models: [
        {
          id: "opus",
          name: "Opus",
          efforts: ["low", "medium", "high"],
          serviceTierIds: ["fast"],
          variants: [
            { id: "opus-low", effort: "low", maxContextTokens: 200_000 },
            { id: "opus-medium", effort: "medium", maxContextTokens: 400_000 },
            { id: "opus-high", effort: "high", maxContextTokens: 600_000 },
            {
              id: "opus-medium-fast",
              effort: "medium",
              serviceTierId: "fast",
              maxContextTokens: 800_000,
            },
            {
              id: "opus-high-fast",
              effort: "high",
              serviceTierId: "fast",
              maxContextTokens: 1_000_000,
            },
          ],
        },
      ],
      serviceTiers: [{ id: "fast", name: "Fast" }],
    };
    doubles.client.managedOptions.mockResolvedValue(catalog);
    doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
    renderComposer({ initial: { agent: "devin" } });

    const models = await openDefaultModelList();
    fireEvent.click(within(models).getByRole("button", { name: "Opus" }));
    const slider = await screen.findByRole("slider", { name: modelCopy.chooseEffort });
    expect(screen.getByRole("button", { name: modelCopy.fast })).toBeDisabled();
    fireEvent.keyDown(slider, { key: "Home" });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: modelCopy.fast })).toBeDisabled(),
    );
    fireEvent.keyDown(slider, { key: "End" });
    const fast = screen.getByRole("button", { name: modelCopy.fast });
    await waitFor(() => expect(fast).toBeEnabled());
    fireEvent.click(fast);
    await waitFor(() => expect(fast).toHaveAttribute("aria-pressed", "true"));
    await userEvent.setup().keyboard("{Escape}");
    expect(screen.getByRole("button", { name: /Opus.*Fast/ })).toHaveTextContent(/^Opus High$/);

    await write("Review the routes");
    fireEvent.click(send());
    await waitFor(() => expect(doubles.client.managedAction).toHaveBeenCalledOnce());
    expect(doubles.client.managedAction.mock.calls[0]![1]).toMatchObject({
      agent: "devin",
      model: "opus",
      effort: "high",
      serviceTierId: "fast",
      prompt: "Review the routes",
    });
  });

  it("can start a Devin session using a standalone context window variant", async () => {
    const standard = { id: "opus", maxContextTokens: 200_000 };
    const long = { id: "opus-1m", maxContextTokens: 1_000_000 };
    doubles.client.managedOptions.mockResolvedValue({
      ...options.devin,
      models: [
        { id: "opus", name: "Opus", variants: [standard, long] },
        { ...long, name: "Opus 1M", variants: [long] },
      ],
    } satisfies ManagedOptions);
    doubles.client.managedAction.mockResolvedValue({ accepted: true, sessionId: "created" });
    renderComposer({ initial: { agent: "devin" } });
    const models = await openDefaultModelList();
    fireEvent.click(within(models).getByRole("button", { name: "Opus" }));
    fireEvent.click(await screen.findByRole("button", { name: "Opus 1M" }));
    await userEvent.setup().keyboard("{Escape}");
    await write("Review the routes");
    fireEvent.click(send());
    await waitFor(() => expect(doubles.client.managedAction).toHaveBeenCalledOnce());
    expect(doubles.client.managedAction.mock.calls[0]![1]).toMatchObject({
      agent: "devin",
      model: "opus-1m",
      prompt: "Review the routes",
    });
  });

  it("offers Devin CLI's own login in a terminal when Devin is not logged in", async () => {
    doubles.client.managedAction.mockRejectedValue(
      new ApiError(409, "devin-login-required", "not-dispatched"),
    );
    doubles.client.devinTerminal.mockResolvedValue({ terminal: "Terminal.app" });
    renderComposer({ initial: { agent: "devin" } });
    await write("Fix the build");
    fireEvent.click(send());
    fireEvent.click(
      await screen.findByRole("button", { name: "Log in to Devin CLI in a terminal" }),
    );
    expect(await screen.findByText(/Opened in Terminal\.app/)).toBeVisible();
    // The same client that read this device's access asks; a fresh one would refuse to send.
    expect(doubles.client.devinTerminal).toHaveBeenCalledWith({
      action: "login",
      workspaceId: expect.any(String),
    });
  });

  it("explains an Agent that cannot start sessions and points to settings", async () => {
    doubles.client.managedOptions.mockResolvedValue({
      available: false,
      reason: "codex-cli-version-too-old",
      workspaces: [],
    });
    const props = renderComposer();
    fireEvent.change(message(), { target: { value: "Add rate limiting" } });
    expect(await screen.findByText("Unavailable")).toBeVisible();
    expect(screen.queryByText(/Choose another Agent/)).not.toBeInTheDocument();
    expect(send()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(props.onOpenSettings).toHaveBeenCalledOnce();
  });

  it("offers a labelled add action when there is no workspace", async () => {
    const props = renderComposer({ workspaces: [] });
    const user = userEvent.setup();
    const add = screen.getByRole("button", { name: copy.addWorkspaceButton });
    expect(add).toHaveTextContent(copy.addWorkspaceButton);
    await user.tab();
    expect(add).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(props.onAddWorkspace).toHaveBeenCalledOnce();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("keeps workspace names and a labelled add action in the workspace picker", async () => {
    const props = renderComposer();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Workspace: northstar-api" }));
    const picker = await screen.findByRole("dialog");
    expect(within(picker).getByRole("button", { name: "northstar-api" })).toHaveTextContent(
      "northstar-api",
    );
    const add = within(picker).getByRole("button", { name: copy.addWorkspace });
    expect(add).toHaveTextContent(copy.addWorkspace);
    await user.click(add);
    expect(props.onAddWorkspace).toHaveBeenCalledOnce();
  });

  it("disables inline login for an active lease even without a visible running session", async () => {
    const statusDeferred = deferred<{
      state: "unsupported";
      loginAvailable: false;
      authRoot: { present: true; source: "default-gemini-dir"; leaseState: "active" };
    }>();
    const agentAccount = vi.fn().mockReturnValue(statusDeferred.promise);
    vi.stubGlobal("agentkibDesktop", { home: { agentAccount } });
    try {
      const opts = deferred<ManagedOptions>();
      doubles.client.managedOptions.mockReturnValueOnce(opts.promise);
      renderComposer({ initial: { agent: "antigravity" } });
      await act(async () => {
        opts.resolve({
          available: false,
          reason: "antigravity-login-required",
          workspaces: [],
        });
        await opts.promise;
      });
      await act(async () => {
        statusDeferred.resolve({
          state: "unsupported",
          loginAvailable: false,
          authRoot: { present: true, source: "default-gemini-dir", leaseState: "active" },
        });
        await statusDeferred.promise;
      });
      const button = screen.getByTitle(/Shared slot lease is active/);
      expect(button).toHaveAccessibleName("Sign in · Antigravity");
      expect(button).toBeDisabled();
      expect(agentAccount).not.toHaveBeenCalledWith(expect.objectContaining({ action: "login" }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rechecks unavailable creation options across premature and completed returns from login without sending the draft", async () => {
    const user = userEvent.setup();
    const agentAccount = vi.fn(async ({ action }) =>
      action === "status"
        ? { state: "unsupported", loginAvailable: true }
        : { started: "terminal" },
    );
    vi.stubGlobal("agentkibDesktop", { home: { agentAccount } });
    try {
      const opt1 = deferred<ManagedOptions>();
      const opt2 = deferred<ManagedOptions>();
      const opt3 = deferred<ManagedOptions>();
      doubles.client.managedOptions
        .mockReturnValueOnce(opt1.promise)
        .mockReturnValueOnce(opt2.promise)
        .mockReturnValueOnce(opt3.promise);

      renderComposer({ initial: { agent: "antigravity" } });
      await act(async () => {
        opt1.resolve({
          available: false,
          reason: "antigravity-login-required",
          workspaces: [],
        });
        await opt1.promise;
        await Promise.resolve();
      });

      await user.click(screen.getByRole("button", { name: "Sign in · Antigravity" }));
      await user.click(screen.getByRole("button", { name: "Open terminal to sign in" }));
      expect(doubles.client.managedOptions).toHaveBeenCalledTimes(1);

      let nowMs = 10_000;
      const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
      try {
        // F2: 1st premature foreground return still reports antigravity-login-required; keep tracking.
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          document.dispatchEvent(new Event("visibilitychange"));
          opt2.resolve({
            available: false,
            reason: "antigravity-login-required",
            workspaces: [],
          });
          await opt2.promise;
        });
        expect(doubles.client.managedOptions).toHaveBeenCalledTimes(2);
        fireEvent.change(message(), { target: { value: "Keep this draft" } });
        expect(send()).toBeDisabled();
        expect(doubles.client.managedAction).not.toHaveBeenCalled();

        // F2: 2nd foreground return after login completes recovers options without auto-creating.
        nowMs += 10_000;
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          document.dispatchEvent(new Event("visibilitychange"));
          opt3.resolve(options.antigravity);
          await opt3.promise;
        });
        expect(doubles.client.managedOptions).toHaveBeenCalledTimes(3);
        expect(doubles.client.managedOptions.mock.calls[2]?.[0]).toBe("antigravity");
        expect(message()).toHaveValue("Keep this draft");
        expect(send()).toBeEnabled();
        expect(doubles.client.managedAction).not.toHaveBeenCalled();

        // Once recovered, another foreground return does not trigger a 4th read.
        nowMs += 10_000;
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          document.dispatchEvent(new Event("visibilitychange"));
          await Promise.resolve();
        });
        expect(doubles.client.managedOptions).toHaveBeenCalledTimes(3);
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("F2: keeps rechecking Antigravity options when 1st return sees session-open-elsewhere while login terminal is still open, recovers after terminal exits, then stops rechecking", async () => {
    const user = userEvent.setup();
    const statusDone: Promise<unknown>[] = [];
    const launchDeferred = deferred<{ started: "terminal" }>();
    const agentAccount = vi.fn(({ action }) => {
      if (action === "login") return launchDeferred.promise;
      const p = Promise.resolve({ state: "unsupported", loginAvailable: true });
      statusDone.push(p);
      return p;
    });
    vi.stubGlobal("agentkibDesktop", { home: { agentAccount } });
    try {
      const opt1 = deferred<ManagedOptions>();
      const opt2 = deferred<ManagedOptions>();
      const opt3 = deferred<ManagedOptions>();
      doubles.client.managedOptions
        .mockReturnValueOnce(opt1.promise)
        .mockReturnValueOnce(opt2.promise)
        .mockReturnValueOnce(opt3.promise);

      renderComposer({ initial: { agent: "antigravity" } });
      await act(async () => {
        opt1.resolve({
          available: false,
          reason: "antigravity-login-required",
          workspaces: [],
        });
        await opt1.promise;
        await Promise.all(statusDone);
      });

      await user.click(screen.getByRole("button", { name: "Sign in · Antigravity" }));
      await user.click(screen.getByRole("button", { name: "Open terminal to sign in" }));
      await act(async () => {
        launchDeferred.resolve({ started: "terminal" });
        await launchDeferred.promise;
      });
      expect(doubles.client.managedOptions).toHaveBeenCalledTimes(1);

      let nowMs = 10_000;
      const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
      try {
        // 1st return while `agy` terminal is still open -> host reports session-open-elsewhere.
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          document.dispatchEvent(new Event("visibilitychange"));
          opt2.resolve({
            available: false,
            reason: "session-open-elsewhere",
            workspaces: [],
          });
          await opt2.promise;
        });
        expect(doubles.client.managedOptions).toHaveBeenCalledTimes(2);
        fireEvent.change(message(), { target: { value: "Keep draft while agy open" } });
        expect(send()).toBeDisabled();
        expect(doubles.client.managedAction).not.toHaveBeenCalled();

        // 2nd return after user exits `agy` terminal -> MUST re-read options and enable Send!
        nowMs += 10_000;
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          document.dispatchEvent(new Event("visibilitychange"));
          opt3.resolve(options.antigravity);
          await opt3.promise;
        });
        expect(doubles.client.managedOptions).toHaveBeenCalledTimes(3);
        expect(message()).toHaveValue("Keep draft while agy open");
        expect(send()).toBeEnabled();
        expect(doubles.client.managedAction).not.toHaveBeenCalled();

        // 3rd return after recovery -> stops rechecking (stays at 3 reads).
        nowMs += 10_000;
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
          document.dispatchEvent(new Event("visibilitychange"));
          await Promise.resolve();
        });
        expect(doubles.client.managedOptions).toHaveBeenCalledTimes(3);
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refreshes cached options on reopening when closed before the login launch settled", async () => {
    const user = userEvent.setup();
    const launched = deferred<{ started: "terminal" }>();
    const statusDone: Promise<unknown>[] = [];
    const agentAccount = vi.fn(({ action }) => {
      if (action === "login") return launched.promise;
      const p = Promise.resolve({ state: "unsupported", loginAvailable: true });
      statusDone.push(p);
      return p;
    });
    vi.stubGlobal("agentkibDesktop", { home: { agentAccount } });
    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const opt1 = deferred<ManagedOptions>();
      doubles.client.managedOptions.mockReturnValueOnce(opt1.promise);
      renderComposer({ initial: { agent: "antigravity" } }, client);
      await act(async () => {
        opt1.resolve({
          available: false,
          reason: "antigravity-login-required",
          workspaces: [],
        });
        await opt1.promise;
        await Promise.all(statusDone);
      });
      await user.click(screen.getByRole("button", { name: "Sign in · Antigravity" }));
      await user.click(screen.getByRole("button", { name: "Open terminal to sign in" }));
      expect(agentAccount).toHaveBeenCalledWith({ agent: "antigravity", action: "login" });
      cleanup();
      await act(async () => {
        launched.resolve({ started: "terminal" });
        await launched.promise;
      });
      renderComposer({ initial: { agent: "antigravity" } }, client);
      expect(doubles.client.managedOptions).toHaveBeenCalledTimes(2);
      expect(doubles.client.managedAction).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("offers inline confirmed desktop sign-in for reachable creation login refusals, omits it for unmapped preflight/install refusals, and hard-blocks while running", async () => {
    const user = userEvent.setup();
    let launchDeferred = deferred<{ started: "terminal" }>();
    const statusDone: Promise<unknown>[] = [];
    const agentAccount = vi.fn(({ action }) => {
      if (action === "login") return launchDeferred.promise;
      const p = Promise.resolve({ state: "signed-out", loginAvailable: true });
      statusDone.push(p);
      return p;
    });
    vi.stubGlobal("agentkibDesktop", { home: { agentAccount } });
    try {
      // S2: Real reachable creation refusal projected across session-actions -> continuation-reason.
      const devinOpts = deferred<ManagedOptions>();
      const createFailed = deferred<never>();
      doubles.client.managedOptions.mockReturnValueOnce(devinOpts.promise);
      doubles.client.managedAction.mockReturnValueOnce(createFailed.promise);
      renderComposer({ initial: { agent: "devin" }, sessions: [] });
      await act(async () => {
        devinOpts.resolve(options.devin);
        await devinOpts.promise;
      });
      fireEvent.change(message(), { target: { value: "Check login recovery" } });
      expect(send()).toBeEnabled();
      fireEvent.click(send());
      await act(async () => {
        createFailed.reject(new ApiError(409, "devin-login-required", "not-dispatched"));
        await createFailed.promise.catch(() => undefined);
      });
      await act(async () => {
        await Promise.all(statusDone);
      });

      const signIn = screen.getByRole("button", { name: "Sign in · Devin" });
      expect(signIn).toBeEnabled();
      await user.click(signIn);
      const dialog = screen.getByRole("alertdialog");
      expect(dialog.querySelectorAll("input, textarea, [contenteditable]")).toHaveLength(0);
      await user.click(within(dialog).getByRole("button", { name: "Open terminal to sign in" }));
      await act(async () => {
        launchDeferred.resolve({ started: "terminal" });
        await launchDeferred.promise;
      });
      expect(agentAccount).toHaveBeenCalledWith({ agent: "devin", action: "login" });

      // S2: Unmapped preflight rejection (control_preflight_rejected) and real Claude options
      // unverified-installation refusal must NOT expose an inline sign-in button.
      cleanup();
      agentAccount.mockClear();
      statusDone.length = 0;
      const codexOpts = deferred<ManagedOptions>();
      const unmappedReject = deferred<never>();
      doubles.client.managedOptions.mockReturnValueOnce(codexOpts.promise);
      doubles.client.managedAction.mockReturnValueOnce(unmappedReject.promise);
      renderComposer({ initial: { agent: "codex" }, sessions: [] });
      await act(async () => {
        codexOpts.resolve(options.codex);
        await codexOpts.promise;
      });
      fireEvent.change(message(), { target: { value: "Check unmapped preflight refusal" } });
      expect(send()).toBeEnabled();
      fireEvent.click(send());
      await act(async () => {
        unmappedReject.reject(new ApiError(409, "control_preflight_rejected", "not-dispatched"));
        await unmappedReject.promise.catch(() => undefined);
      });
      expect(screen.queryByRole("button", { name: "Sign in · Codex" })).toBeNull();

      cleanup();
      agentAccount.mockClear();
      statusDone.length = 0;
      const claudeOpts = deferred<ManagedOptions>();
      doubles.client.managedOptions.mockReturnValueOnce(claudeOpts.promise);
      renderComposer({ initial: { agent: "claude-code" }, sessions: [] });
      await act(async () => {
        claudeOpts.resolve({
          available: false,
          reason: "unverified-installation",
          workspaces: [],
        });
        await claudeOpts.promise;
      });
      expect(screen.queryByRole("button", { name: "Sign in · Claude Code" })).toBeNull();

      // Reachable Antigravity options login refusal offers Open Settings and hard-blocks while running.
      cleanup();
      agentAccount.mockClear();
      statusDone.length = 0;
      launchDeferred = deferred<{ started: "terminal" }>();
      const agyOpts1 = deferred<ManagedOptions>();
      doubles.client.managedOptions.mockReturnValueOnce(agyOpts1.promise);
      const agyProps = renderComposer({ initial: { agent: "antigravity" }, sessions: [] });
      await act(async () => {
        agyOpts1.resolve({
          available: false,
          reason: "antigravity-login-required",
          workspaces: [],
        });
        await agyOpts1.promise;
      });
      await act(async () => {
        await Promise.all(statusDone);
      });
      const agySignIn = screen.getByRole("button", { name: "Sign in · Antigravity" });
      expect(agySignIn).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
      expect(agyProps.onOpenSettings).toHaveBeenCalledExactlyOnceWith("tools-accounts");

      cleanup();
      agentAccount.mockClear();
      statusDone.length = 0;
      const agyOpts2 = deferred<ManagedOptions>();
      doubles.client.managedOptions.mockReturnValueOnce(agyOpts2.promise);
      renderComposer({
        initial: { agent: "antigravity" },
        sessions: [
          {
            id: "agy-active",
            agent: "antigravity",
            workspace_id: "north",
            title: "Active AGY",
            availability: "readable",
            created_at: "2026-12-13T00:00:00Z",
            updated_at: "2026-12-13T00:00:00Z",
            continuation: { status: "running" },
          } as ConversationSessionSummary,
        ],
      });
      await act(async () => {
        agyOpts2.resolve({
          available: false,
          reason: "antigravity-login-required",
          workspaces: [],
        });
        await agyOpts2.promise;
      });

      const blocked = screen.getByRole("button", { name: "Sign in · Antigravity" });
      expect(blocked).toBeDisabled();
      expect(blocked).toHaveAttribute("data-account-guard", "running");
      expect(agentAccount).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
