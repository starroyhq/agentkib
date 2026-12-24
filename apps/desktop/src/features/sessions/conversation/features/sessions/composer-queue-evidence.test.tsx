// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "@/features/sessions/conversation/desktop-reader-test-utils";
import {
  SendWhileRunningProvider,
  SessionComposer,
  type SessionComposerProps,
} from "@agentkib/session-ui";
import {
  WebClient,
  type Live,
  type SessionQueue,
  type UploadedAttachment,
} from "@agentkib/web-client";
import { sessionCopy } from "../../session-copy";

type Session = SessionComposerProps["session"];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function mount({
  agent,
  executionMode,
  queueKinds,
  schedule,
}: {
  agent: "codex" | "devin" | "antigravity";
  executionMode: NonNullable<Live["executionMode"]>;
  queueKinds?: { image: boolean; files: boolean };
  schedule?: Live["schedule"];
}) {
  const readStarted = deferred<void>();
  const queue = deferred<SessionQueue>();
  const upload = deferred<UploadedAttachment>();
  const accepted = deferred<{ accepted: true; completed: true }>();
  const client = new WebClient();
  vi.spyOn(client, "sessionQueue").mockImplementation(() => {
    readStarted.resolve();
    return queue.promise;
  });
  const uploadAttachment = vi.spyOn(client, "uploadAttachment").mockReturnValue(upload.promise);
  const control = vi.fn();
  const runSessionAction = vi.fn(() => accepted.promise);
  const session: Omit<Session, "message" | "setMessage"> = {
    selected: "session",
    current: {
      id: "session",
      title: "First read",
      workspace_id: "workspace",
      agent,
      availability: "readable",
      archived: false,
      sidechain: false,
    },
    access: {
      status: "approved",
      protocolVersion: 2,
      csrfToken: "test",
      bootId: "host",
      experimentalEnabled: true,
      device: {
        id: "local",
        name: "Desktop",
        accessMode: "full",
        send: true,
        approve: true,
        attachments: true,
        advancedControl: true,
      },
    },
    live: {
      sessionId: "session",
      revision: 1,
      executionMode,
      executionLocation: "agentkib",
      status: "running",
      turnId: "current-turn",
      sendEnabled: false,
      stopEnabled: true,
      approvals: [],
      schedule,
    },
    capabilities: {
      sessionId: "session",
      executionMode,
      status: "running",
      features: {
        attachments: { available: true },
        "queue-list": { available: true },
        "queue-add": {
          available: true,
          ...(queueKinds && { attachmentKinds: queueKinds }),
        },
        "queue-resume": { available: true },
      },
    },
    online: true,
    controlReady: true,
    busy: false,
    canSend: false,
    canStop: true,
    sendAdmissionPhase: "denied",
    locale: "en-US",
    t: { ...sessionCopy["en-US"], notDispatched: "Not sent" },
    usageEpoch: "test",
    control,
    client,
    runSessionAction,
  };
  const preference = deferred<{ preference: "queue" }>();
  const source = {
    sendWhileRunningPreference: () => preference.promise,
    onSendWhileRunningChanged: () => () => {},
  };
  function Composer() {
    const [message, setMessage] = useState("");
    return (
      <SendWhileRunningProvider source={source}>
        <SessionComposer
          session={{ ...session, message, setMessage }}
          display={{ label: "", reason: "", tone: "muted" }}
          Controls={({ action }) => <>{action}</>}
          TurnNotice={() => null}
        />
      </SendWhileRunningProvider>
    );
  }
  const view = render(<Composer />);
  const input = screen.getByRole("textbox");
  const form = input.closest("form")!;
  return {
    input,
    form,
    status: () => view.container.querySelector('[data-slot="composer-send-state"]'),
    primary: () => form.querySelector<HTMLButtonElement>('[data-slot="composer-primary-action"]')!,
    ready: () =>
      act(async () => {
        preference.resolve({ preference: "queue" });
        await Promise.all([preference.promise, readStarted.promise]);
      }),
    queue,
    accepted,
    upload,
    uploadAttachment,
    control,
    runSessionAction,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const providers = [
  { agent: "codex", executionMode: "codex-managed" },
  { agent: "devin", executionMode: "devin-print" },
  { agent: "antigravity", executionMode: "acp-managed" },
] as const;

it.each(providers)("F1c: $agent first queue read cannot promise execution", async (provider) => {
  const fixture = mount(provider);
  await fixture.ready();
  fireEvent.change(fixture.input, { target: { value: "Add a follow-up" } });
  expect(fixture.form).toHaveAttribute("data-send-substate", "queue-unverified");
  expect(fixture.primary()).toHaveAccessibleName("Add to queue (status unconfirmed)");
  expect(fixture.primary()).toBeEnabled();
  expect(fixture.runSessionAction).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(fixture.primary());
    fixture.accepted.resolve({ accepted: true, completed: true });
    await fixture.accepted.promise;
  });
  expect(fixture.runSessionAction).toHaveBeenCalledTimes(1);
  expect(fixture.runSessionAction.mock.calls[0]?.slice(0, 2)).toEqual([
    "queue-add",
    { text: "Add a follow-up" },
  ]);
  expect(fixture.control).not.toHaveBeenCalled();
  expect(fixture.input).toHaveValue("");
  await act(async () => {
    fixture.queue.resolve({
      sessionId: "session",
      paused: true,
      requiresResume: true,
      data: [{ id: "older", status: "pending", text: "Older item" }],
    });
    await fixture.queue.promise;
  });
  expect(fixture.form).toHaveAttribute("data-send-substate", "queue-paused");
});

it.each([
  [true, "queue-paused", "Add to paused queue"],
  [false, "queue-auto", "Queue for automatic execution"],
] as const)(
  "F1c: first read pending with independent schedule paused=%s",
  async (paused, substate, label) => {
    const fixture = mount({
      ...providers[0],
      schedule: { paused, reason: paused ? "user-paused" : null, revision: 1 },
    });
    await fixture.ready();
    const text = "Schedule is current";
    fireEvent.change(fixture.input, { target: { value: text } });
    expect(fixture.form).toHaveAttribute("data-send-substate", substate);
    expect(fixture.primary()).toHaveAccessibleName(label);
    expect(fixture.primary()).toBeEnabled();
    expect(fixture.runSessionAction).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(fixture.primary());
      fixture.accepted.resolve({ accepted: true, completed: true });
      await fixture.accepted.promise;
    });
    expect(fixture.runSessionAction).toHaveBeenCalledExactlyOnceWith("queue-add", { text });
    expect(fixture.control).not.toHaveBeenCalled();
    expect(fixture.input).toHaveValue("");
  },
);

const serialCases = providers.slice(1).flatMap((provider) =>
  [
    { name: "no type granted", mime: "image/png", eligible: false },
    {
      name: "confirmed raster image",
      queueKinds: { image: true, files: false },
      mime: "image/png",
      eligible: true,
    },
    {
      name: "host MIME differs from the local declaration",
      queueKinds: { image: true, files: false },
      mime: "text/plain",
      eligible: false,
    },
    {
      name: "all file types granted",
      queueKinds: { image: false, files: true },
      mime: "text/plain",
      eligible: true,
    },
  ].map((attachment) => ({ ...provider, ...attachment })),
);

it.each(serialCases)("F7: $agent waits to confirm queueable upload type ($name)", async (input) => {
  const fixture = mount(input);
  await fixture.ready();
  await act(async () => {
    fixture.queue.resolve({ sessionId: "session", paused: false, data: [] });
    await fixture.queue.promise;
  });
  fireEvent.change(fixture.input, { target: { value: "Include the diagram" } });
  const file = new File(["fixture-image"], "diagram.png", { type: "image/png" });
  fireEvent.change(screen.getByLabelText(sessionCopy["en-US"].attachment, { selector: "input" }), {
    target: { files: [file] },
  });
  expect(fixture.uploadAttachment).toHaveBeenCalledOnce();
  expect(fixture.form).toHaveAttribute("data-send-substate", "uploading");
  expect(fixture.status()).toHaveTextContent("Uploading attachments…");
  expect(fixture.status()).not.toHaveTextContent("Ready to queue");
  fireEvent.keyDown(fixture.input, { key: "Enter" });
  expect(fixture.runSessionAction).not.toHaveBeenCalled();

  await act(async () => {
    fixture.upload.resolve({
      id: "diagram",
      name: file.name,
      mime: input.mime,
      size: file.size,
      version: "1",
    });
    await fixture.upload.promise;
  });
  if (!input.eligible) {
    expect(fixture.form).toHaveAttribute("data-send-substate", "queue-draft-unsupported");
    fireEvent.keyDown(fixture.input, { key: "Enter" });
    expect(fixture.runSessionAction).not.toHaveBeenCalled();
    expect(fixture.input).toHaveValue("Include the diagram");
    expect(screen.getByRole("listitem", { name: "diagram.png" })).toBeVisible();
    return;
  }
  expect(fixture.form).toHaveAttribute("data-send-substate", "queue-auto");
  await act(async () => {
    fireEvent.keyDown(fixture.input, { key: "Enter" });
    fixture.accepted.resolve({ accepted: true, completed: true });
    await fixture.accepted.promise;
  });
  expect(fixture.runSessionAction).toHaveBeenCalledTimes(1);
  expect(fixture.runSessionAction.mock.calls[0]?.slice(0, 2)).toEqual([
    "queue-add",
    { text: "Include the diagram", attachmentIds: ["diagram"] },
  ]);
  expect(fixture.input).toHaveValue("");
});
