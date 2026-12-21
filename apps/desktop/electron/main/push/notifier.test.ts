// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSessions } from "@agentkib/backend/claude-sessions";
import type { NotificationActivitySnapshot } from "@agentkib/runtime-protocol";
import type { HomeSession } from "@agentkib/session-catalog";
import type { PushSendInput, PushSendResult } from "../web/relay/manager";
import { projectNotificationActivity } from "./activity";
import { openPushEnvelope } from "./envelope-fixture";
import {
  PushNotifier,
  type PushAlertContext,
  type PushNotifierOptions,
  type PushTarget,
} from "./notifier";

const DEVICE = "0123456789abcdef0123456789abcdef";
const MINUTE = 60_000;
const START = 1_762_900_000_000;
const seconds = (ms: number) => Math.floor(ms / 1000);
const phone = generateKeyPairSync("x25519");
const target: PushTarget = {
  session: "c".repeat(36),
  publicKey: phone.publicKey.export({ format: "jwk" }).x!,
  ref: "phone-ref-1",
  alerts: true,
  liveActivity: true,
  updatedAt: 1,
};

type State = "idle" | "running" | "approval" | "question" | "completed" | "failed";
function session(id: string, state?: State, title = `Task ${id}`): HomeSession {
  const base = {
    id,
    agent: "codex",
    title,
    availability: "readable",
    workspace_id: "w",
    updated_at: "2026-11-11T10:00:00.000Z",
  };
  if (state === "running" || state === "idle") return { ...base, continuation: { status: state } };
  if (state === "approval") return { ...base, continuation: { status: "awaiting-approval" } };
  if (state === "question") return { ...base, continuation: { status: "waiting-input" } };
  if (state === "completed" || state === "failed")
    return {
      ...base,
      readState: {
        status: "unread",
        firstUnread: { type: "agentMessage" },
        latestResult: { outcome: state },
      },
    };
  return base;
}

function requiringSupervision(
  session: HomeSession,
  role: "lead" | "worker" = "worker",
): HomeSession {
  const orchestration = { role, requiresUser: true };
  return { ...session, orchestration };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness(
  terminalSummary?: PushNotifierOptions["terminalSummary"],
  options: Partial<PushNotifierOptions> = {},
) {
  let clock = START;
  const context = {
    present: false,
    targets: [target] as PushTarget[],
    deviceId: DEVICE as string | undefined,
    answers: [] as PushSendResult[],
    sent: [] as PushSendInput[],
  };
  const send = vi.fn(async (input: PushSendInput) => {
    context.sent.push(input);
    return context.answers.shift() ?? { delivered: true as const };
  });
  const notifier = new PushNotifier({
    targets: () => context.targets,
    deviceId: () => context.deviceId,
    send,
    terminalSummary,
    activitySnapshot: async (_target, sessions, observedStart) =>
      projectNotificationActivity(
        sessions,
        { workspaceIds: ["w"], versionScope: "fixture", observedStart },
        clock,
      ),
    computerName: async () => "Studio",
    present: () => context.present,
    now: () => clock,
    // Tests drive every check through update and refresh.
    tickMs: 24 * 60 * MINUTE,
    ...options,
  });
  return {
    ...context,
    context,
    notifier,
    send,
    now: () => clock,
    advance(ms: number) {
      clock += ms;
    },
    /** Sends made since the last call. */
    take() {
      return context.sent.splice(0);
    },
  };
}

function alertOf(input: PushSendInput) {
  if (input.kind !== "alert") throw new Error("not an alert");
  return openPushEnvelope(input.envelope, phone.privateKey, target.publicKey, DEVICE);
}

const approval: PushAlertContext = {
  interaction: {
    version: 1,
    kind: "approval",
    binding: {
      sessionId: "a",
      runtimeBootId: "runtime-boot",
      turnId: "turn-a",
      requestId: 8,
      revision: 3,
    },
    summary: "Runs the requested check",
    risk: { level: "high", reason: "unknown-operation" },
    decisions: [
      { id: "choice:allow", kind: "allow", scope: "once", available: true, lockScreen: true },
    ],
  },
  action: {
    requestId: "receipt-a",
    bootId: "host-boot",
    expiresAt: START + 10 * MINUTE,
    choices: { "choice:allow": "token-a" },
  },
};

describe("push alerts", () => {
  it.each(["device", "targets"])(
    "delivers a held alert once after recovering the relay %s",
    async (missing) => {
      let recovering = true;
      const test = harness(undefined, { recoveringTargets: () => (recovering ? [target] : []) });
      test.context.deviceId = missing === "device" ? undefined : DEVICE;
      test.context.targets = missing === "targets" ? [] : [target];
      test.notifier.update([session("a", "running")]);
      test.notifier.update([session("a", "approval")]);
      await settle();
      expect(test.take()).toEqual([]);

      recovering = false;
      test.context.deviceId = DEVICE;
      test.context.targets = [target, { ...target, session: "d".repeat(36) }];
      test.notifier.refresh();
      test.notifier.refresh();
      await settle();
      expect(test.take().map((input) => input.session)).toEqual([target.session]);
      test.notifier.update([session("a", "approval")]);
      await settle();
      expect(test.take()).toEqual([]);
    },
  );

  it("does not forward a held alert to a replaced subscription", async () => {
    let recovering = true;
    const test = harness(undefined, { recoveringTargets: () => (recovering ? [target] : []) });
    test.context.targets = [];
    test.notifier.update([session("a", "running")]);
    test.notifier.update([session("a", "approval")]);

    recovering = false;
    test.context.targets = [{ ...target, updatedAt: target.updatedAt + 1 }];
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);
  });

  it("reauthorizes only unsent recipients when the relay recovers during an authorization read", async () => {
    const second = { ...target, session: "d".repeat(36) };
    let finish: (value: PushAlertContext | undefined) => void = () => {};
    const reading = new Promise<PushAlertContext | undefined>((resolve) => (finish = resolve));
    let recovering = false;
    const authorize = vi.fn<NonNullable<PushNotifierOptions["alertContext"]>>(async () => ({}));
    authorize.mockImplementationOnce(async () => ({})).mockImplementationOnce(() => reading);
    const test = harness(undefined, {
      recoveringTargets: () => (recovering ? [target, second] : []),
      alertContext: authorize,
    });
    test.context.targets = [target, second];
    test.notifier.update([session("a", "running")]);
    test.notifier.update([session("a", "approval")]);
    await settle();
    expect(test.take().map((input) => input.session)).toEqual([target.session]);

    recovering = true;
    test.context.deviceId = undefined;
    test.context.targets = [];
    test.notifier.refresh();
    recovering = false;
    test.context.deviceId = DEVICE;
    test.context.targets = [target, second];
    test.notifier.refresh();
    finish(undefined);
    await settle();
    test.notifier.refresh();
    await settle();
    expect(authorize).toHaveBeenCalledTimes(3);
    expect(test.take().map((input) => input.session)).toEqual([second.session]);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);
  });

  it("seals the R25 interaction and direct decision only for an opted-in phone", async () => {
    const context = vi.fn(async () => approval);
    const test = harness(undefined, { alertContext: context });
    test.context.targets = [
      { ...target, approvalActions: 1, liveActivity: false },
      { ...target, session: "d".repeat(36), ref: "legacy-phone", liveActivity: false },
    ];
    test.notifier.update([session("a", "running")]);
    test.notifier.update([session("a", "approval")]);
    await settle();
    const sent = test.take();
    expect(sent).toHaveLength(2);
    expect(alertOf(sent[0]!)).toMatchObject({
      kind: "approval",
      interaction: approval.interaction,
      action: approval.action,
    });
    expect(alertOf(sent[1]!)).toEqual({
      v: 1,
      kind: "approval",
      ref: "legacy-phone",
      sessionId: "a",
      agent: "codex",
      title: "Codex",
      computer: "Studio",
      at: START,
    });
    expect(JSON.stringify(sent)).not.toContain("token-a");
  });

  it("rechecks changed delivery policy, then sends held work without repeating a sent notification", async () => {
    let delivery: "send" | "hold" | "drop" = "send";
    let finish: (value: PushAlertContext) => void = () => {};
    const secondRead = new Promise<PushAlertContext>((resolve) => (finish = resolve));
    const second = { ...target, session: "d".repeat(36), ref: "another-phone" };
    const context = vi.fn(async (recipient: PushTarget) =>
      recipient.session === second.session ? secondRead : approval,
    );
    const test = harness(undefined, { alertContext: context, delivery: () => delivery });
    test.context.targets = [target, second];
    test.context.present = true;
    test.notifier.update([session("a", "running")]);
    test.notifier.update([session("a", "approval")]);
    await settle();
    expect(test.take().map(({ session }) => session)).toEqual([target.session]);
    delivery = "hold";
    finish(approval);
    await settle();
    expect(test.take()).toEqual([]);
    delivery = "send";
    test.notifier.refresh();
    await settle();
    expect(test.take().map(({ session }) => session)).toEqual([second.session]);
    test.notifier.update([session("a", "running")]);
    delivery = "drop";
    test.notifier.update([session("a", "question")]);
    delivery = "send";
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);
  });

  it("suppresses the entire notification if access fails or the subscription changes during its read", async () => {
    let finish: (value: PushAlertContext | undefined) => void = () => {};
    const pending = new Promise<PushAlertContext | undefined>((resolve) => (finish = resolve));
    const removed = { ...target, session: "d".repeat(36), ref: "removed-device" };
    const test = harness(undefined, {
      alertContext: async (recipient) =>
        recipient.session === removed.session ? pending : undefined,
    });
    test.context.targets = [target, removed];
    test.notifier.update([session("a", "running")]);
    test.notifier.update([session("a", "approval")]);
    await settle();
    test.context.targets = [target];
    test.notifier.refresh();
    finish(approval);
    await settle();
    expect(test.take()).toEqual([]);
  });

  it("uses a bounded legacy alert if optional interaction data exceeds the APNs envelope budget", async () => {
    const test = harness(undefined, {
      alertContext: async () => ({
        ...approval,
        interaction: { ...approval.interaction!, summary: "🧪".repeat(2_000) },
      }),
    });
    test.context.targets = [{ ...target, approvalActions: 1 }];
    test.notifier.update([session("a", "running")]);
    test.notifier.update([session("a", "approval")]);
    await settle();
    const sent = test.take();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "alert" });
    expect(sent[0]?.kind === "alert" && sent[0].envelope.length).toBeLessThanOrEqual(3_000);
    expect(alertOf(sent[0]!)).toMatchObject({ kind: "approval", title: "Codex" });
    expect(alertOf(sent[0]!)).not.toHaveProperty("action");
  });

  it("falls back to the terminal summary for authorized legacy alerts and skips revoked subscriptions", async () => {
    const denied = { ...target, session: "d".repeat(36), ref: "denied-phone" };
    const revoked = { ...target, session: "e".repeat(36), ref: "revoked-phone" };
    let finish: (summary: string) => void = () => {};
    const pending = new Promise<string>((resolve) => (finish = resolve));
    const summary = vi.fn<NonNullable<PushNotifierOptions["terminalSummary"]>>(async (recipient) =>
      recipient === revoked ? pending : "Which output?",
    );
    const test = harness(summary, {
      alertContext: async (recipient) => (recipient === denied ? undefined : {}),
    });
    test.context.targets = [target, denied, revoked];
    const terminal = (state: "running" | "question") => {
      const base = session("terminal", state);
      return {
        ...base,
        agent: "claude-code",
        continuation: { ...base.continuation!, executionLocation: "terminal" },
      };
    };
    test.notifier.update([terminal("running")]);
    test.notifier.update([terminal("question")]);
    await settle();
    expect(summary.mock.calls).toEqual([
      [target, "terminal", "question"],
      [revoked, "terminal", "question"],
    ]);
    const encrypted = test.take();
    expect(encrypted.map(({ session }) => session)).toEqual([target.session]);
    expect(encrypted.map(alertOf)).toEqual([
      expect.objectContaining({ kind: "question", readOnly: true, summary: "Which output?" }),
    ]);
    test.context.targets = [target, denied];
    test.notifier.refresh();
    finish("Must not be sent");
    await settle();
    expect(test.take()).toEqual([]);
  });

  it("distinguishes a missing terminal preview from access lost during the fallback read", async () => {
    let allowed = true;
    let finish: (summary: undefined) => void = () => {};
    const pending = new Promise<undefined>((resolve) => (finish = resolve));
    const test = harness(async () => pending, {
      alertContext: async () => (allowed ? {} : undefined),
    });
    const terminal = {
      ...session("terminal", "question"),
      agent: "claude-code",
      continuation: { status: "waiting-input", executionLocation: "terminal" },
    };
    test.notifier.update([session("terminal", "running")]);
    test.notifier.update([terminal]);
    await settle();
    allowed = false;
    finish(undefined);
    await settle();
    expect(test.take()).toEqual([]);
  });

  it("encrypts terminal wait summaries, opens the original session and deduplicates snapshots", async () => {
    const lookup = vi.fn<NonNullable<PushNotifierOptions["terminalSummary"]>>(
      async (_target, _id, kind) => (kind === "question" ? "Which output?" : "Edit the test file"),
    );
    const test = harness(lookup);
    const terminal = (state: "running" | "approval" | "question"): HomeSession => {
      const base = session("terminal-session", state);
      return {
        ...base,
        agent: "claude-code",
        continuation: { ...base.continuation!, executionLocation: "terminal" },
      };
    };
    test.notifier.update([terminal("running")]);
    test.notifier.update([terminal("approval")]);
    test.notifier.update([terminal("approval")]);
    await settle();
    expect(lookup).not.toHaveBeenCalled();
    test.advance(8_000);
    test.notifier.refresh();
    await settle();
    expect(test.take().map(alertOf)).toEqual([
      expect.objectContaining({
        kind: "approval",
        sessionId: "terminal-session",
        summary: "Edit the test file",
        readOnly: true,
      }),
    ]);
    expect(lookup).toHaveBeenCalledExactlyOnceWith(target, "terminal-session", "approval");
    test.notifier.update([terminal("question")]);
    await settle();
    expect(test.take().map(alertOf)).toEqual([
      expect.objectContaining({ kind: "question", summary: "Which output?", readOnly: true }),
    ]);
  });

  it.each([
    { status: "outcome-unknown" },
    { status: "awaiting-approval", reason: "interaction-not-actionable" },
  ])(
    "retains completion notifications without sending an action alert for %j",
    async (continuation) => {
      const test = harness();
      test.notifier.update([session("unconfirmed", "running")]);
      test.notifier.update([
        {
          ...session("unconfirmed"),
          continuation,
        },
      ]);
      await settle();
      expect(test.take()).toEqual([]);

      test.notifier.update([session("unconfirmed", "completed")]);
      await settle();
      expect(test.take().map(alertOf)).toEqual([
        expect.objectContaining({ kind: "completed", sessionId: "unconfirmed" }),
      ]);
    },
  );

  it("uses the existing verification alert for new supervision incidents", async () => {
    const test = harness();
    const worker = session("worker", "failed");
    const lead = session("lead");
    const supervised = [requiringSupervision(worker), requiringSupervision(lead, "lead")];
    test.notifier.update([session("worker", "running"), lead]);
    test.notifier.update(supervised);
    await settle();
    expect(test.take().map((input) => alertOf(input))).toEqual([
      expect.objectContaining({ v: 1, kind: "verify", sessionId: "worker" }),
      expect.objectContaining({ v: 1, kind: "verify", sessionId: "lead" }),
    ]);

    test.notifier.update(supervised);
    await settle();
    expect(test.take()).toEqual([]);
    test.notifier.update([worker, lead]);
    test.notifier.update([requiringSupervision(worker), lead]);
    await settle();
    expect(test.take().map((input) => alertOf(input))).toEqual([
      expect.objectContaining({ kind: "verify", sessionId: "worker" }),
    ]);
  });

  it("keeps approval alerts and cancels a resolved supervision incident before sending", async () => {
    const test = harness();
    test.context.present = true;
    test.notifier.update([session("worker"), session("approval")]);
    test.notifier.update([
      requiringSupervision(session("worker")),
      requiringSupervision(session("approval", "approval")),
      requiringSupervision({ ...session("hidden"), origin: "auxiliary" }),
      requiringSupervision({ ...session("remote"), remote: true }),
    ]);
    await settle();
    expect(test.take()).toEqual([]);

    test.notifier.update([
      session("worker"),
      requiringSupervision(session("approval", "approval")),
      requiringSupervision({ ...session("hidden"), origin: "auxiliary" }),
      requiringSupervision({ ...session("remote"), remote: true }),
    ]);
    test.context.present = false;
    test.notifier.refresh();
    await settle();
    expect(test.take().map((input) => alertOf(input))).toEqual([
      expect.objectContaining({ kind: "approval", sessionId: "approval" }),
    ]);
  });

  it("keeps a Claude first-prompt title out of the encrypted phone alert", async () => {
    const root = mkdtempSync(join(tmpdir(), "ak-push-title-"));
    const home = join(root, "claude");
    const workspace = join(root, "project");
    const project = join(home, "projects", "project");
    const id = randomUUID();
    const prompt = "Synthetic private first user message";
    let delivered!: (input: PushSendInput) => void;
    const dispatch = new Promise<PushSendInput>((resolve) => {
      delivered = resolve;
    });
    const test = harness(undefined, {
      send: async (input) => {
        delivered(input);
        return { delivered: true };
      },
    });
    try {
      mkdirSync(workspace);
      mkdirSync(project, { recursive: true });
      writeFileSync(
        join(project, id + ".jsonl"),
        JSON.stringify({
          type: "user",
          sessionId: id,
          cwd: workspace,
          isSidechain: false,
          message: { role: "user", content: prompt },
        }) + "\n",
      );
      const [source] = new ClaudeSessions({ CLAUDE_CONFIG_DIR: home }).list(workspace).sessions;
      expect(source?.session.title).toBe(prompt);
      const row = {
        ...session(id, "approval", source?.session.title ?? undefined),
        agent: "claude-code",
        workspaceName: "Example project",
      };
      test.notifier.update([{ ...row, continuation: { status: "running" } }]);
      test.notifier.update([row]);
      const alert = alertOf(await dispatch);
      expect(alert).toMatchObject({ kind: "approval", title: "Claude Code · Example project" });
      expect(JSON.stringify(alert)).not.toContain(prompt);
    } finally {
      await test.notifier.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("alerts when a session starts waiting or a turn seen working ends", async () => {
    const test = harness();
    test.notifier.update([session("a", "running"), session("b"), session("c", "completed")]);
    await settle();
    // What was already so when the notifier started alerts nothing.
    expect(test.take()).toEqual([]);

    test.notifier.update([session("a", "approval"), session("b"), session("c", "completed")]);
    await settle();
    const [waiting] = test.take();
    expect(waiting).toMatchObject({ session: target.session, kind: "alert" });
    expect(waiting.collapseId).toMatch(/^s[0-9a-f]{32}$/);
    expect(alertOf(waiting)).toEqual({
      v: 1,
      ref: "phone-ref-1",
      kind: "approval",
      sessionId: "a",
      agent: "codex",
      title: "Codex",
      computer: "Studio",
      at: test.now(),
    });

    test.notifier.update([session("a", "running"), session("b"), session("c", "completed")]);
    test.notifier.update([session("a", "completed"), session("b"), session("c", "completed")]);
    await settle();
    const [ended] = test.take();
    expect(alertOf(ended)).toMatchObject({ kind: "completed", sessionId: "a" });
    // A later alert for the session replaces the earlier one on the phone.
    expect(ended.collapseId).toBe(waiting.collapseId);

    // A result that appears without the turn being seen, as when marking a session unread.
    test.notifier.update([session("a", "completed"), session("b", "failed")]);
    await settle();
    expect(test.take()).toEqual([]);
  });

  it("waits while someone uses the computer and drops what moved on", async () => {
    const test = harness();
    test.context.present = true;
    test.notifier.update([
      session("a", "running"),
      session("b", "running"),
      session("c", "running"),
    ]);
    test.notifier.update([
      session("a", "question"),
      session("b", "failed"),
      session("c", "running"),
    ]);
    await settle();
    expect(test.take()).toEqual([]);
    // Someone answered the question at the computer.
    test.notifier.update([
      session("a", "running"),
      session("b", "failed"),
      session("c", "running"),
    ]);
    test.context.present = false;
    test.notifier.refresh();
    await settle();
    const sent = test.take();
    expect(sent.map((input) => alertOf(input))).toEqual([
      expect.objectContaining({ kind: "failed", sessionId: "b" }),
    ]);

    // An unseen result is not worth an alert after the person sat at the computer for long.
    test.context.present = true;
    test.notifier.update([
      session("a", "running"),
      session("b", "failed"),
      session("c", "completed"),
    ]);
    test.advance(16 * MINUTE);
    test.context.present = false;
    test.notifier.refresh();
    await settle();
    expect(test.take().filter((input) => input.kind === "alert")).toEqual([]);
  });

  describe("a Project Agent and its Workers", () => {
    const lead = (state?: State, role: Record<string, unknown> = {}, backgroundTasks = 0) => {
      const base = session("lead", state, "Release");
      return {
        ...base,
        agent: "claude-code",
        ...(backgroundTasks
          ? { continuation: { status: base.continuation?.status ?? "idle", backgroundTasks } }
          : {}),
        orchestration: {
          role: "lead",
          workers: 2,
          paused: false,
          reason: null,
          reports: 0,
          ...role,
        },
      };
    };
    const worker = (id: string, state?: State) => ({
      ...session(id, state),
      orchestration: { role: "worker", leadId: "lead", name: id },
    });
    // Live Activity updates aside.
    const alerts = (test: ReturnType<typeof harness>) =>
      test
        .take()
        .filter((input) => input.kind === "alert")
        .map((input) => {
          const { kind, sessionId } = alertOf(input) as { kind: string; sessionId: string };
          return `${kind}:${sessionId}`;
        });

    it.each([false, true])(
      "applies the Worker result switch (%s) to managed Codex, managed Claude and terminal Claude",
      async (workerResults) => {
        const test = harness(undefined, { workerResults: () => workerResults });
        test.context.targets = [{ ...target, liveActivity: false }];
        const providers = [
          { id: "codex", agent: "codex", executionLocation: "agentkib" },
          { id: "claude-managed", agent: "claude-code", executionLocation: "agentkib" },
          { id: "claude-terminal", agent: "claude-code", executionLocation: "terminal" },
        ];
        const workers = (state: State) =>
          providers.map(({ id, agent, executionLocation }) => {
            const row = worker(id, state);
            return {
              ...row,
              agent,
              continuation: {
                ...row.continuation,
                status: row.continuation?.status ?? "idle",
                executionLocation,
              },
            };
          });
        test.notifier.update([lead(), ...workers("idle")]);
        for (const outcome of ["completed", "failed"] as const) {
          test.notifier.update([lead(), ...workers("running")]);
          test.notifier.update([lead(), ...workers(outcome)]);
          await settle();
          expect(test.sent.map(({ session }) => session)).toEqual(
            workerResults ? providers.map(() => target.session) : [],
          );
          expect(alerts(test)).toEqual(
            workerResults ? providers.map(({ id }) => `${outcome}:${id}`) : [],
          );
        }
      },
    );

    it("drops a held result when a replacement catalog row restores its Worker role", async () => {
      const test = harness();
      test.context.present = true;
      test.notifier.update([lead(), worker("worker", "running")]);
      test.notifier.update([lead(), session("worker", "completed")]);
      test.notifier.update([lead(), worker("worker", "completed")]);
      test.context.present = false;
      test.notifier.refresh();
      await settle();
      expect(alerts(test)).toEqual([]);
    });

    it("checks current Worker membership without trusting a missing catalog role", async () => {
      const workerStatus = vi.fn(async () => ({ worker: true, delegated: false }));
      const test = harness(undefined, { workerStatus });
      const row = { ...session("owner", "completed"), indexedSessionIds: ["native"] };
      test.notifier.update([lead(), session("owner", "running")]);
      test.notifier.update([lead(), row]);
      await settle();
      expect(workerStatus).toHaveBeenCalledExactlyOnceWith(["owner", "native"], "completed");
      expect(alerts(test)).toEqual([]);
    });

    it("checks assignment after the recipient's asynchronous authorization", async () => {
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => (markEntered = resolve));
      let authorize!: (context: PushAlertContext) => void;
      const authorization = new Promise<PushAlertContext>((resolve) => (authorize = resolve));
      const workerStatus = vi.fn(async () => ({ worker: false, delegated: false }));
      const test = harness(undefined, {
        workerStatus,
        alertContext: async () => {
          markEntered();
          return authorization;
        },
      });
      test.notifier.update([session("owner", "running")]);
      test.notifier.update([session("owner", "completed")]);
      await entered;
      workerStatus.mockResolvedValue({ worker: true, delegated: false });
      authorize({});
      await settle();
      expect(workerStatus).toHaveBeenCalledExactlyOnceWith(["owner"], "completed");
      expect(alerts(test)).toEqual([]);
    });

    it("rechecks the recipient's workspace after waiting on the Worker status", async () => {
      const excluded = { ...target, approvalActions: 1 as const, liveActivity: false };
      const stillAllowed = { ...excluded, session: "d".repeat(36) };
      let accessRemoved = false;
      let started!: () => void;
      let finish!: (status: { worker: boolean; delegated: boolean }) => void;
      let delivered!: () => void;
      const workerStarted = new Promise<void>((resolve) => (started = resolve));
      const workerStatus = new Promise<{ worker: boolean; delegated: boolean }>(
        (resolve) => (finish = resolve),
      );
      const authorizedDelivery = new Promise<void>((resolve) => (delivered = resolve));
      const sent: PushSendInput[] = [];
      const authorize = vi.fn(async (recipient: PushTarget) =>
        recipient.session === excluded.session && accessRemoved ? undefined : approval,
      );
      const test = harness(undefined, {
        alertContext: authorize,
        workerStatus: () => {
          started();
          return workerStatus;
        },
        async send(input) {
          sent.push(input);
          if (input.session === stillAllowed.session) delivered();
          return { delivered: true };
        },
      });
      test.context.targets = [excluded, stillAllowed];
      test.notifier.update([session("a", "running")]);
      test.notifier.update([session("a", "approval")]);
      await workerStarted;
      expect(authorize.mock.calls.map(([recipient]) => recipient.session)).toEqual([
        excluded.session,
        stillAllowed.session,
      ]);

      // The subscription stays active while this recipient loses the workspace.
      accessRemoved = true;
      finish({ worker: false, delegated: false });
      await authorizedDelivery;
      expect(sent.map(({ session }) => session)).toEqual([stillAllowed.session]);
      expect(alertOf(sent[0]!)).toMatchObject({ kind: "approval", action: approval.action });
    });

    it("waits for a trusted role read before delivering a session result", async () => {
      const workerStatus = vi.fn(async () => ({ worker: false, delegated: false }));
      workerStatus.mockRejectedValueOnce(new Error("backend unavailable"));
      const test = harness(undefined, { workerStatus });
      test.notifier.update([session("ordinary", "running")]);
      test.notifier.update([session("ordinary", "completed")]);
      await settle();
      expect(alerts(test)).toEqual([]);
      test.notifier.refresh();
      await settle();
      expect(alerts(test)).toEqual(["completed:ordinary"]);
    });

    it.each(["approval", "question"] as const)(
      "keeps a Worker %s off the phone when delegation resumes during the second authorization",
      async (kind) => {
        let startAuthorization!: () => void;
        let finishAuthorization!: (context: PushAlertContext) => void;
        const started = new Promise<void>((resolve) => (startAuthorization = resolve));
        const authorization = new Promise<PushAlertContext>((resolve) => {
          finishAuthorization = resolve;
        });
        const workerStatus = vi.fn(async () => ({ worker: true, delegated: false }));
        const alertContext = vi
          .fn(async () => ({}))
          .mockResolvedValueOnce({})
          .mockImplementationOnce(() => {
            startAuthorization();
            return authorization;
          });
        const test = harness(undefined, { alertContext, workerStatus });
        const pausedLead = lead(undefined, { paused: true });
        test.notifier.update([pausedLead, worker("worker", "running")]);
        test.notifier.update([pausedLead, worker("worker", kind)]);
        await started;
        expect(workerStatus).toHaveBeenCalledWith(["worker"], kind);

        // The original interaction still waits. The backend knows the lead can now
        // handle it before the corresponding catalog change reaches the notifier.
        workerStatus.mockResolvedValue({ worker: true, delegated: true });
        finishAuthorization({});
        await settle();
        expect(alerts(test)).toEqual([]);

        workerStatus.mockResolvedValue({ worker: true, delegated: false });
        test.advance(15_000);
        test.notifier.update([pausedLead, worker("worker", kind)]);
        await settle();
        test.notifier.refresh();
        await settle();
        expect(alerts(test)).toEqual([`${kind}:worker`]);
      },
    );

    it("drops a Worker approval if recipient access changes during the final delegation read", async () => {
      let startRead!: () => void;
      let finishRead!: (status: { worker: boolean; delegated: boolean }) => void;
      const started = new Promise<void>((resolve) => (startRead = resolve));
      const response = new Promise<{ worker: boolean; delegated: boolean }>((resolve) => {
        finishRead = resolve;
      });
      const direct = { worker: true, delegated: false };
      const workerStatus = vi
        .fn(async () => direct)
        .mockResolvedValueOnce(direct)
        .mockImplementationOnce(() => {
          startRead();
          return response;
        });
      let workspaceAllowed = true;
      const test = harness(undefined, {
        workerStatus,
        alertContext: async () =>
          workspaceAllowed ? { ...approval, isCurrent: () => workspaceAllowed } : undefined,
      });
      test.notifier.update([lead(), worker("worker", "running")]);
      test.notifier.update([lead(), worker("worker", "approval")]);
      await started;
      workspaceAllowed = false;
      finishRead(direct);
      await settle();
      test.notifier.refresh();
      await settle();
      expect(alerts(test)).toEqual([]);
    });

    it("alerts for human Worker waits but suppresses waits delegated to the lead", async () => {
      const workerStatus = vi.fn(async (ids: string[]) => ({
        worker: true,
        delegated: ids[0] === "delegated",
      }));
      const test = harness(undefined, { workerStatus });
      test.notifier.update([lead(), worker("delegated"), worker("human")]);
      for (const kind of ["approval", "question"] as const) {
        test.notifier.update([lead(), worker("delegated", kind), worker("human", kind)]);
        await settle();
        expect(alerts(test)).toEqual([`${kind}:human`]);
      }
    });

    it.each(["approval", "question"] as const)(
      "alerts when a delegated %s becomes the person's responsibility in the same state",
      async (kind) => {
        const workerStatus = vi.fn(async () => ({ worker: true, delegated: true }));
        const test = harness(undefined, { workerStatus });
        test.notifier.update([lead(), worker("worker")]);
        test.notifier.update([lead(), worker("worker", kind)]);
        await settle();
        expect(alerts(test)).toEqual([]);

        test.advance(61 * MINUTE);
        test.notifier.refresh();
        await settle();
        expect(workerStatus).toHaveBeenCalledTimes(1);

        workerStatus.mockResolvedValue({ worker: true, delegated: false });
        test.notifier.update([lead(undefined, { paused: true }), worker("worker", kind)]);
        await settle();
        expect(alerts(test)).toEqual([`${kind}:worker`]);
        test.notifier.refresh();
        await settle();
        expect(alerts(test)).toEqual([]);
      },
    );

    it("keeps the lead's result quiet while its report count is unknown", async () => {
      const test = harness();
      test.notifier.update([lead("running"), worker("worker", "completed")]);
      test.notifier.update([
        lead("completed", { reportsUnavailable: true }),
        worker("worker", "completed"),
      ]);
      await settle();
      expect(alerts(test)).toEqual([]);
      test.notifier.update([lead("completed"), worker("worker", "completed")]);
      await settle();
      expect(alerts(test)).toEqual(["completed:lead"]);
    });

    it("alerts once the Project Agent and all it set going stop; never for a Worker's turn", async () => {
      const test = harness();
      test.notifier.update([lead("running"), worker("w1"), worker("w2")]);
      // Its turn ends with both Workers running.
      test.notifier.update([lead("completed"), worker("w1", "running"), worker("w2", "running")]);
      // A Worker ends; its report is on its way, then starts a turn of the Project Agent.
      test.notifier.update([
        lead("completed", { reports: 1 }),
        worker("w1", "completed"),
        worker("w2", "running"),
      ]);
      test.notifier.update([lead("running"), worker("w1", "completed"), worker("w2", "running")]);
      test.notifier.update([lead("completed"), worker("w1", "completed"), worker("w2", "running")]);
      await settle();
      expect(alerts(test)).toEqual([]);
      // A Worker waiting for the person alerts as any session does.
      test.notifier.update([
        lead("completed"),
        worker("w1", "completed"),
        worker("w2", "approval"),
      ]);
      await settle();
      expect(alerts(test)).toEqual(["approval:w2"]);
      // The Project Agent waits as long as that takes.
      test.advance(30 * MINUTE);
      test.notifier.update([lead("completed"), worker("w1", "completed"), worker("w2", "running")]);
      test.notifier.update([
        lead("completed", { reports: 1 }),
        worker("w1", "completed"),
        worker("w2", "completed"),
      ]);
      test.notifier.update([lead("running"), worker("w1", "completed"), worker("w2", "completed")]);
      // Its own background task still runs after this turn.
      test.notifier.update([
        lead("completed", {}, 1),
        worker("w1", "completed"),
        worker("w2", "completed"),
      ]);
      await settle();
      expect(alerts(test)).toEqual([]);
      test.advance(20 * MINUTE);
      test.notifier.update([
        lead("completed"),
        worker("w1", "completed"),
        worker("w2", "completed"),
      ]);
      await settle();
      expect(alerts(test)).toEqual(["completed:lead"]);
    });

    it("alerts when delegation pauses for the person, not when they paused it", async () => {
      const test = harness();
      test.notifier.update([lead("running"), worker("w1", "running")]);
      test.notifier.update([
        lead(undefined, { paused: true, reason: "user-paused" }),
        worker("w1", "running"),
      ]);
      await settle();
      expect(alerts(test)).toEqual([]);
      test.notifier.update([
        lead(undefined, { paused: true, reason: "auto-turn-limit" }),
        worker("w1", "running"),
      ]);
      await settle();
      expect(alerts(test)).toEqual(["delegation:lead"]);
    });
  });

  it("sends nothing without a relay device or to a phone that wants no alerts", async () => {
    const test = harness();
    test.context.deviceId = undefined;
    test.notifier.update([session("a", "running")]);
    test.notifier.update([session("a", "approval")]);
    await settle();
    expect(test.take()).toEqual([]);
    test.context.deviceId = DEVICE;
    test.context.targets = [{ ...target, alerts: false, liveActivity: false }];
    test.notifier.update([session("a", "running")]);
    test.notifier.update([session("a", "question")]);
    await settle();
    expect(test.take()).toEqual([]);
  });

  it("stops alerting a phone the relay no longer reaches, and tries again later", async () => {
    const test = harness();
    test.context.targets = [{ ...target, liveActivity: false }];
    test.notifier.update([session("a", "running"), session("b", "running")]);
    test.context.answers.push({ delivered: false, error: "push_target_gone" });
    test.notifier.update([session("a", "approval"), session("b", "running")]);
    await settle();
    expect(test.take()).toHaveLength(1);
    test.notifier.update([session("a", "approval"), session("b", "question")]);
    await settle();
    expect(test.take()).toEqual([]);
    test.advance(61 * MINUTE);
    test.notifier.update([session("a", "running"), session("b", "question")]);
    test.notifier.update([session("a", "approval"), session("b", "question")]);
    await settle();
    expect(test.take()).toHaveLength(1);
  });
});

describe("push Live Activity", () => {
  it("keeps the same Live Activity if the relay pauses while its start is in flight", async () => {
    let recovering = false;
    let finish: () => void = () => {};
    const started = new Promise<PushSendResult>((resolve) => {
      finish = () => resolve({ delivered: true });
    });
    const send = vi.fn(async (): Promise<PushSendResult> => ({ delivered: true }));
    send.mockImplementationOnce(() => started);
    const test = harness(undefined, {
      send,
      recoveringTargets: () => (recovering ? [target] : []),
      activityDelayMs: 0,
    });
    test.notifier.update([session("a", "running")]);
    await settle();
    expect(send).toHaveBeenCalledOnce();

    recovering = true;
    test.context.targets = [];
    test.context.deviceId = undefined;
    test.notifier.refresh();
    finish();
    await settle();
    expect(send).toHaveBeenCalledOnce();

    recovering = false;
    test.context.targets = [target];
    test.context.deviceId = DEVICE;
    test.notifier.refresh();
    await settle();
    expect(send).toHaveBeenCalledOnce();
  });

  function activities(sent: PushSendInput[]) {
    return sent.filter((input) => input.kind === "activity");
  }

  it("waits for a readable assignment snapshot before starting an activity", async () => {
    const test = harness();
    const row = session("uncategorized", "running");
    test.notifier.update([row]);
    test.notifier.update(undefined);
    test.advance(61_000);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);

    test.notifier.update([{ ...row, orchestration: { role: "worker", leadId: "lead" } }]);
    await settle();
    expect(test.take()).toEqual([]);
  });

  it("sends legacy counts only for authorized sessions and never seals details", async () => {
    let workspaceIds = ["w"];
    const test = harness(undefined, {
      activityDelayMs: 0,
      activityEndDelayMs: 0,
      activitySnapshot: async (_target, sessions) =>
        projectNotificationActivity(sessions, { workspaceIds, versionScope: "fixture" }),
    });
    test.context.targets = [{ ...target, alerts: false }];
    const hidden = { ...session("private", "running"), workspace_id: "other" };
    test.notifier.update([hidden]);
    await settle();
    expect(test.take()).toEqual([]);

    test.notifier.update([hidden, session("visible", "running")]);
    await settle();
    const startedAt = seconds(test.now());
    expect(activities(test.take())).toEqual([
      expect.objectContaining({
        event: "start",
        contentState: { running: 1, waiting: 0, startedAt },
      }),
    ]);
    test.advance(31_000);
    test.notifier.update([hidden, session("visible", "approval")]);
    await settle();
    expect(activities(test.take())).toEqual([
      expect.objectContaining({
        event: "update",
        contentState: { running: 0, waiting: 1, need: "approval", startedAt },
      }),
    ]);

    workspaceIds = [];
    test.notifier.refresh();
    await settle();
    expect(activities(test.take())).toEqual([
      expect.objectContaining({
        event: "end",
        contentState: { running: 0, waiting: 0, startedAt, endedAt: seconds(test.now()) },
      }),
    ]);
  });

  it("seals scoped ActivityKit details and uses a stable version to suppress unchanged updates", async () => {
    let scope: "allowed" | "busy" | "revoked" = "allowed";
    let snapshot: NotificationActivitySnapshot = {
      version: "scoped-one",
      observedAt: START,
      running: 1,
      waiting: 1,
      priority: {
        sessionId: "authorized-private-session",
        title: "Visible only inside encryption",
        agent: "codex",
        category: "approval",
        count: 1,
      },
    };
    const test = harness(undefined, {
      activitySnapshot: async () => {
        if (scope === "busy") throw new Error("operation_busy");
        return scope === "allowed" ? { snapshot, work: new Map() } : undefined;
      },
    });
    test.context.targets = [{ ...target, activityDetails: 1, alerts: false }];
    test.notifier.update([session("a", "running"), session("global-only", "running")]);
    await settle();
    test.advance(61_000);
    test.notifier.refresh();
    await settle();
    const [start] = activities(test.take());
    expect(start).toMatchObject({
      event: "start",
      contentState: { running: 1, waiting: 1, need: "approval", version: snapshot.version },
    });
    expect(start?.contentState).not.toHaveProperty("title");
    expect(JSON.stringify(start)).not.toContain("authorized-private-session");
    expect(JSON.stringify(start)).not.toContain("Visible only inside encryption");
    const bytes = start?.kind === "activity" ? start.contentState.activityEnvelope : undefined;
    expect(typeof bytes).toBe("string");
    const envelope = openPushEnvelope(String(bytes), phone.privateKey, target.publicKey, DEVICE);
    expect(envelope).toEqual({ v: 1, activity: snapshot });
    expect(envelope).toHaveProperty("activity.priority.title", "Visible only inside encryption");

    snapshot = { ...snapshot, observedAt: START + MINUTE };
    test.advance(31_000);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([expect.objectContaining({ event: "update" })]);
    // The first update confirms registration even with unchanged content.
    test.advance(31_000);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);
    scope = "busy";
    snapshot = { ...snapshot, version: "scoped-two", running: 2 };
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);
    scope = "allowed";
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([
      expect.objectContaining({
        event: "update",
        contentState: expect.objectContaining({ running: 2, version: "scoped-two" }),
      }),
    ]);
    scope = "revoked";
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([
      expect.objectContaining({
        event: "end",
        dismissalDate: seconds(test.now()),
        contentState: {
          running: 0,
          waiting: 0,
          startedAt: seconds(START),
          endedAt: seconds(test.now()),
        },
      }),
    ]);
  });

  it("encrypts waiting details only for a phone that declares v2 and sends a light end", async () => {
    const test = harness(undefined, {
      alertContext: async () => ({ summary: "git status" }),
      activityDelayMs: 0,
    });
    test.context.targets = [
      { ...target, activityDetails: 1, activityEnvelopeVersion: 2, alerts: false },
    ];
    test.notifier.update([
      {
        ...session("approval", "approval"),
        title: "Private report",
        notificationTitle: "Private report",
      },
      session("question", "question"),
    ]);
    await settle();
    const [start] = activities(test.take());
    expect(start).toMatchObject({ event: "start", contentState: { need: "approval", waiting: 2 } });
    expect(start?.contentState).not.toHaveProperty("version");
    expect(JSON.stringify(start)).not.toMatch(/Private report|git status|Studio/);
    const bytes = start?.contentState.activityEnvelope;
    expect(
      openPushEnvelope(String(bytes), phone.privateKey, target.publicKey, DEVICE),
    ).toMatchObject({
      v: 2,
      c: "Studio",
      p: { id: "approval", k: "approval", t: "Private report", m: "git status" },
    });
    expect(() =>
      openPushEnvelope(String(bytes), phone.privateKey, target.publicKey, "wrong-computer"),
    ).toThrow();
    await test.notifier.stop();
    const [end] = activities(test.take());
    expect(end).toMatchObject({ event: "end", contentState: { waiting: 0, running: 0 } });
    expect(
      openPushEnvelope(
        String(end?.contentState.activityEnvelope),
        phone.privateKey,
        target.publicKey,
        DEVICE,
      ),
    ).toEqual({ v: 2, c: "Studio" });
  });

  it("sends the counting tier when the phone's key cannot seal details", async () => {
    const test = harness(undefined, { activityDelayMs: 0 });
    test.context.targets = [
      {
        ...target,
        publicKey: "malformed",
        activityDetails: 1,
        activityEnvelopeVersion: 2,
        alerts: false,
      },
    ];
    test.notifier.update([session("q1", "question"), session("q2", "question")]);
    await settle();
    const [start] = activities(test.take());
    expect(start?.contentState).toEqual({
      need: "question",
      waiting: 2,
      running: 0,
      startedAt: seconds(START),
    });
  });

  it("does not hold an activity for an unfinished terminal summary", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const summary = vi.fn(() => new Promise<string>(() => {}));
      const test = harness(summary, { alertContext: async () => ({}), activityDelayMs: 0 });
      test.context.targets = [
        { ...target, activityDetails: 1, activityEnvelopeVersion: 2, alerts: false },
      ];
      test.notifier.update([
        {
          ...session("terminal", "approval"),
          agent: "claude-code",
          continuation: { status: "awaiting-approval", executionLocation: "terminal" },
        },
      ]);
      await settle();
      expect(summary).toHaveBeenCalledWith(test.context.targets[0], "terminal", "approval", true);
      expect(activities(test.take())).toEqual([]);
      await vi.advanceTimersByTimeAsync(250);
      const [start] = activities(test.take());
      expect(start?.event).toBe("start");
      const envelope = openPushEnvelope(
        String(start?.contentState.activityEnvelope),
        phone.privateKey,
        target.publicKey,
        DEVICE,
      );
      expect(envelope).toMatchObject({ v: 2, p: { k: "approval" } });
      expect(envelope).not.toHaveProperty("p.m");
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops an enriched snapshot if the device or workspace grant changed during the lookup", async () => {
    let bound = true;
    const test = harness(undefined, {
      activitySnapshot: async () => ({
        snapshot: {
          version: "scoped",
          observedAt: START,
          waiting: 1,
          running: 0,
          priority: {
            agent: "codex",
            sessionId: "a",
            category: "approval",
            count: 1,
            title: "private report",
          },
        },
        isCurrent: () => bound,
        work: new Map(),
      }),
      alertContext: async () => {
        bound = false;
        return { summary: "private command" };
      },
      activityDelayMs: 0,
    });
    test.context.targets = [
      { ...target, activityDetails: 1, activityEnvelopeVersion: 2, alerts: false },
    ];
    test.notifier.update([session("a", "approval")]);
    await settle();
    expect(test.take()).toEqual([]);
  });

  it("starts a Live Activity when only a Project Agent's Worker is running", async () => {
    const lead = { ...session("lead", "idle"), orchestration: { role: "lead" as const } };
    const worker = {
      ...session("worker", "running"),
      orchestration: { role: "worker" as const, leadId: "lead", name: "api" },
    } as HomeSession;
    const test = harness();
    test.notifier.update([lead, worker]);
    test.advance(61_000);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([
      expect.objectContaining({
        event: "start",
        contentState: expect.objectContaining({ running: 1, waiting: 0 }),
      }),
    ]);

    // A Worker whose Project Agent is not listed is not work for anyone.
    const orphan = harness();
    orphan.notifier.update([worker]);
    orphan.advance(61_000);
    orphan.notifier.refresh();
    await settle();
    expect(orphan.take()).toEqual([]);
  });

  it("defers an alerting ActivityKit start in quiet hours and ends on policy disable", async () => {
    let quiet = true;
    let enabled = true;
    const test = harness(undefined, {
      activityStartAllowed: () => !quiet,
      enabled: () => enabled,
    });
    test.notifier.update([session("a", "running")]);
    test.advance(61_000);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);
    quiet = false;
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([expect.objectContaining({ event: "start" })]);
    quiet = true;
    test.advance(31_000);
    test.notifier.update([session("a", "running"), session("b", "running")]);
    await settle();
    expect(test.take()).toEqual([expect.objectContaining({ event: "update" })]);
    enabled = false;
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([
      expect.objectContaining({ event: "end", dismissalDate: seconds(test.now()) }),
    ]);
  });

  it("starts without sharing the session title, follows work, and ends after it stops", async () => {
    const test = harness();
    const startedAt = seconds(START);
    test.notifier.update([session("a", "running")]);
    await settle();
    expect(test.take()).toEqual([]);
    test.advance(61_000);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([
      {
        session: target.session,
        kind: "activity",
        event: "start",
        contentState: { running: 1, waiting: 0, startedAt },
        priority: 10,
        staleDate: seconds(test.now() + 20 * MINUTE),
      },
    ]);

    // Report the new count no sooner than 30 seconds after the last send.
    test.advance(10_000);
    test.notifier.update([session("a", "running"), session("b", "running")]);
    await settle();
    expect(test.take()).toEqual([]);
    test.advance(20_000);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([
      expect.objectContaining({
        event: "update",
        contentState: { running: 2, waiting: 0, startedAt },
        priority: 5,
      }),
    ]);

    // Someone waiting goes out at once on the phone.
    test.advance(31_000);
    test.notifier.update([session("a", "running"), session("b", "approval")]);
    await settle();
    expect(activities(test.take())).toEqual([
      expect.objectContaining({
        event: "update",
        contentState: { running: 1, waiting: 1, need: "approval", startedAt },
        priority: 10,
      }),
    ]);

    // An unchanged activity is refreshed so it does not turn stale.
    test.advance(15 * MINUTE);
    test.notifier.update([session("a", "running"), session("b", "approval")]);
    await settle();
    expect(test.take()).toEqual([expect.objectContaining({ event: "update", priority: 5 })]);

    // The gap between turns keeps it; a lasting stop ends it and shows the outcome a while.
    test.notifier.update([session("a"), session("b")]);
    test.advance(20_000);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);
    test.advance(11_000);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([
      {
        session: target.session,
        kind: "activity",
        event: "end",
        contentState: { running: 0, waiting: 0, startedAt, endedAt: seconds(test.now()) },
        priority: 10,
        dismissalDate: seconds(test.now() + 5 * MINUTE),
      },
    ]);
    test.advance(MINUTE);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);
  });

  async function endedActivity(answer: PushSendResult) {
    const test = harness();
    test.notifier.update([session("a", "running")]);
    test.advance(61_000);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([expect.objectContaining({ event: "start" })]);
    test.notifier.update([session("a")]);
    test.advance(31_000);
    test.context.answers.push(answer);
    test.notifier.refresh();
    await settle();
    const [end] = test.take();
    expect(end).toMatchObject({ event: "end" });
    return { test, end };
  }

  it("sends an end the relay could not take exactly once more after it recovers", async () => {
    const { test, end } = await endedActivity({ delivered: false, error: "relay_unreachable" });
    test.advance(30_000);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);
    test.advance(30_000);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([end]);
    test.advance(MINUTE);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);
  });

  it("ends the previous activity before starting one for new work", async () => {
    const { test, end } = await endedActivity({ delivered: false, error: "http_503" });
    test.notifier.update([session("b", "running")]);
    await settle();
    test.advance(61_000);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([end]);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([expect.objectContaining({ event: "start" })]);
  });

  it.each(["activity_unknown", "push_target_gone"])(
    "does not retry an end once the token is gone (%s)",
    async (error) => {
      const { test } = await endedActivity({ delivered: false, error });
      test.notifier.update([session("b", "running")]);
      await settle();
      test.advance(61_000);
      test.notifier.refresh();
      await settle();
      expect(test.take()).toEqual([expect.objectContaining({ event: "start" })]);
    },
  );

  it("drops a pending end once iOS removed the activity by itself", async () => {
    const { test } = await endedActivity({ delivered: false, error: "relay_unreachable" });
    test.context.answers.push(
      ...Array(8 * 60).fill({ delivered: false, error: "relay_unreachable" }),
    );
    for (let elapsed = 0; elapsed < 8 * 60; elapsed++) {
      test.advance(MINUTE);
      test.notifier.refresh();
      await settle();
    }
    test.context.answers.length = 0;
    const retries = test.take();
    expect(retries.length).toBeGreaterThan(400);
    expect(retries.every((input) => input.kind === "activity" && input.event === "end")).toBe(true);
    test.advance(MINUTE);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);
  });

  it("leaves short work alone", async () => {
    const test = harness();
    test.notifier.update([session("a", "running")]);
    test.advance(40_000);
    test.notifier.update([session("a")]);
    test.advance(MINUTE);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);
  });

  it("traces relay results and the reasons a start is skipped without logging its input", async () => {
    const trace = vi.fn<NonNullable<PushNotifierOptions["trace"]>>();
    let quiet = true;
    const test = harness(undefined, { trace, activityStartAllowed: () => !quiet });
    test.notifier.update([session("private-session")]);
    test.notifier.update([session("private-session", "running")]);
    await settle();
    test.advance(61_000);
    test.notifier.refresh();
    await settle();
    quiet = false;
    test.context.answers.push({ delivered: false, error: "push_target_unavailable" });
    test.notifier.refresh();
    await settle();
    test.notifier.refresh();
    await settle();
    const retryAt = test.now() + MINUTE;
    const events = trace.mock.calls.map(([event]) => event);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: "start",
          outcome: "skipped",
          reason: "no_active_sessions",
        }),
        expect.objectContaining({ operation: "start", outcome: "skipped", reason: "quiet_hours" }),
        expect.objectContaining({
          operation: "start",
          outcome: "refused",
          reason: "push_target_unavailable",
          retryAt,
        }),
        expect.objectContaining({
          operation: "start",
          outcome: "skipped",
          reason: "activity_cooldown",
          retryAt,
        }),
      ]),
    );
    expect(JSON.stringify(events)).not.toContain("private-session");
    expect(activities(test.take())).toHaveLength(1);
  });

  it("gives the phone time to report the token, then treats the activity as removed", async () => {
    const test = harness();
    test.notifier.update([session("a", "running")]);
    test.advance(61_000);
    test.notifier.refresh();
    await settle();
    expect(activities(test.take())).toHaveLength(1);
    // The phone has not reported the update token yet: tried again later.
    test.context.answers.push({ delivered: false, error: "activity_unknown" });
    test.advance(31_000);
    test.notifier.update([session("a", "running"), session("b", "running")]);
    await settle();
    expect(activities(test.take())).toHaveLength(1);
    test.context.answers.push({ delivered: false, error: "activity_unknown" });
    test.advance(3 * MINUTE);
    test.notifier.update([
      session("a", "running"),
      session("b", "running"),
      session("c", "running"),
    ]);
    await settle();
    expect(activities(test.take())).toHaveLength(1);
    // Removed: nothing more this time, not even a new start.
    test.advance(MINUTE);
    test.notifier.update([session("a", "running")]);
    test.advance(MINUTE);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);
    // Once work stopped, the next work starts one again.
    test.notifier.update([session("a", "idle")]);
    test.advance(31_000);
    test.notifier.refresh();
    await settle();
    test.notifier.update([session("a", "running")]);
    test.advance(61_000);
    test.notifier.refresh();
    await settle();
    expect(activities(test.take())).toEqual([expect.objectContaining({ event: "start" })]);
  });

  it.each([false, true])(
    "starts again for new work within scope after a lost update token (confirmed=%s)",
    async (confirmed) => {
      const trace = vi.fn<NonNullable<PushNotifierOptions["trace"]>>();
      const test = harness(undefined, { trace });
      const lead = { ...session("lead", "running"), agent: "claude-code" };
      test.context.targets = [{ ...target, alerts: false }];
      const waiting = session("waiting", "question");
      const outsideIdle = { ...session("outside", "idle"), workspace_id: "private" };
      const outside = { ...session("outside", "running"), workspace_id: "private" };
      const idle = session("next", "idle");
      const ready = session("next", "running");
      test.notifier.update([lead, waiting, idle, outsideIdle]);
      await settle();
      test.advance(61_000);
      test.notifier.refresh();
      await settle();
      expect(activities(test.take()).map((input) => input.event)).toEqual(["start"]);

      test.advance(31_000);
      if (!confirmed) test.context.answers.push({ delivered: false, error: "activity_unknown" });
      test.notifier.update([lead, session("waiting", "approval"), idle]);
      await settle();
      expect(activities(test.take()).map((input) => input.event)).toEqual(["update"]);
      test.advance(3 * MINUTE);
      test.context.answers.push({ delivered: false, error: "activity_unknown" });
      test.notifier.update([lead, waiting, idle, session("other-wait", "approval")]);
      await settle();
      expect(activities(test.take()).map((input) => input.event)).toEqual(["update"]);

      test.advance(61_000);
      test.notifier.update([lead, waiting, idle, outside]);
      await settle();
      expect(activities(test.take())).toEqual([]);
      expect(trace).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: "start",
          outcome: "skipped",
          reason: confirmed ? "activity_token_lost" : "activity_token_unconfirmed",
        }),
      );
      // Waiting → running is still the same work the user might have dismissed.
      test.notifier.update([lead, session("waiting", "running"), idle, outside]);
      await settle();
      test.advance(61_000);
      test.notifier.refresh();
      await settle();
      expect(activities(test.take())).toEqual([]);

      // The last confirmed idle observation survives a missing row as well.
      test.notifier.update([lead, waiting, outside]);
      await settle();
      test.notifier.update([lead, waiting, ready, outside]);
      await settle();
      expect(activities(test.take())).toEqual([]);
      test.advance(61_000);
      test.notifier.refresh();
      await settle();
      expect(activities(test.take())).toEqual([
        expect.objectContaining({
          event: "start",
          contentState: expect.objectContaining({ running: 2, waiting: 1 }),
        }),
      ]);
    },
  );

  it.each([false, true])(
    "keeps the dismissed turn quiet if its row goes missing (another session waiting=%s)",
    async (anotherWaiting) => {
      vi.useFakeTimers();
      try {
        const test = harness();
        test.context.targets = [{ ...target, alerts: false }];
        const running = session("same-turn", "running");
        const other = anotherWaiting ? [session("waiting", "question")] : [];
        const rows = [running, ...other];
        const step = async (ms: number, snapshot = rows) => {
          test.advance(ms);
          test.notifier.update(snapshot);
          await vi.advanceTimersByTimeAsync(0);
          return activities(test.take()).map(({ event }) => event);
        };

        expect(await step(0)).toEqual([]);
        expect(await step(61_000)).toEqual(["start"]);
        expect(await step(31_000)).toEqual(["update"]);
        test.context.answers.push({ delivered: false, error: "push_target_gone" });
        expect(await step(15 * MINUTE)).toEqual(["update"]);
        expect(await step(1, other)).toEqual([]);
        expect(await step(31_000, other)).toEqual([]);
        expect(await step(1)).toEqual([]);
        expect(await step(61_000)).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["before-refusal", "while-update-in-flight", "already-confirmed"] as const)(
    "uses the work boundary of the last accepted ActivityKit payload (%s)",
    async (timing) => {
      vi.useFakeTimers();
      try {
        const test = harness();
        test.context.targets = [{ ...target, alerts: false }];
        const old = session("old-turn", "running");
        const waiting = session("waiting", "question");
        const newIdle = session("next", "idle");
        const newRunning = session("next", "running");
        const step = async (ms: number, rows: HomeSession[]) => {
          test.advance(ms);
          test.notifier.update(rows);
          await vi.advanceTimersByTimeAsync(0);
          return activities(test.take()).map(({ event }) => event);
        };

        expect(await step(0, [old, waiting, newIdle])).toEqual([]);
        expect(await step(61_000, [old, waiting, newIdle])).toEqual(["start"]);
        expect(await step(31_000, [old, waiting, newIdle])).toEqual(["update"]);

        const refusal = { delivered: false, error: "push_target_gone" } as const;
        if (timing === "while-update-in-flight") {
          let finish!: (result: PushSendResult) => void;
          const reply = new Promise<PushSendResult>((resolve) => {
            finish = resolve;
          });
          test.send.mockImplementationOnce((input) => {
            test.context.sent.push(input);
            return reply;
          });
          expect(await step(31_000, [old, session("waiting", "approval"), newIdle])).toEqual([
            "update",
          ]);
          expect(await step(1, [old, waiting, newRunning])).toEqual([]);
          finish(refusal);
          await vi.advanceTimersByTimeAsync(0);
        } else {
          expect(await step(1, [old, waiting, newRunning])).toEqual([]);
          if (timing === "before-refusal") test.context.answers.push(refusal);
          expect(await step(31_000, [old, waiting, newRunning])).toEqual(["update"]);
          if (timing === "already-confirmed") {
            test.context.answers.push(refusal);
            expect(await step(31_000, [old, session("waiting", "approval"), newRunning])).toEqual([
              "update",
            ]);
          }
        }

        expect(await step(61_000, [old, waiting, newRunning])).toEqual(
          timing === "already-confirmed" ? [] : ["start"],
        );
        expect(await step(1, [old, waiting, newRunning])).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("does not rearm a dismissed activity when the new work ends before it can start", async () => {
    vi.useFakeTimers();
    try {
      const test = harness();
      test.context.targets = [{ ...target, alerts: false }];
      const old = session("old-turn", "running");
      const idle = session("short-turn", "idle");
      const running = session("short-turn", "running");
      const step = async (ms: number, next = idle) => {
        test.advance(ms);
        test.notifier.update([old, next]);
        await vi.advanceTimersByTimeAsync(0);
        return activities(test.take()).map(({ event }) => event);
      };

      expect(await step(0)).toEqual([]);
      expect(await step(61_000)).toEqual(["start"]);
      expect(await step(31_000)).toEqual(["update"]);
      test.context.answers.push({ delivered: false, error: "push_target_gone" });
      expect(await step(15 * MINUTE)).toEqual(["update"]);
      test.notifier.refresh(test.context.targets[0]);
      await vi.advanceTimersByTimeAsync(0);
      expect(test.take()).toEqual([]);

      expect(await step(1, running)).toEqual([]);
      expect(await step(30_000)).toEqual([]);
      expect(await step(61_000)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off an unavailable phone by 1, 5, 15 and at most 60 minutes", async () => {
    const test = harness();
    const running = session("a", "running");
    async function advance(ms: number) {
      test.advance(ms);
      test.notifier.update([running]);
      await settle();
      return activities(test.take());
    }
    expect(await advance(0)).toEqual([]);
    const waits = [1, 5, 15, 60, 60];
    test.context.answers.push(
      ...waits.map(() => ({ delivered: false, error: "push_target_unavailable" }) as const),
    );
    expect(await advance(61_000)).toEqual([expect.objectContaining({ event: "start" })]);
    for (const minutes of waits) {
      expect(await advance(minutes * MINUTE - 1)).toEqual([]);
      expect(await advance(1)).toEqual([expect.objectContaining({ event: "start" })]);
    }
  });

  it("clears both kinds of cooldown for only the phone that subscribes again", async () => {
    const test = harness();
    const other = { ...target, session: "b".repeat(36) };
    test.context.targets = [target, other];
    const running = session("a", "running");
    test.notifier.update([running]);
    test.advance(61_000);
    const unavailable = { delivered: false, error: "push_target_unavailable" } as const;
    test.context.answers.push(unavailable, unavailable);
    test.notifier.refresh();
    await settle();
    expect(activities(test.take())).toHaveLength(2);
    test.context.answers.push(unavailable, unavailable);
    test.notifier.update([running, session("first", "approval")]);
    await settle();
    expect(test.take().filter(({ kind }) => kind === "alert")).toHaveLength(2);

    test.notifier.refresh(target);
    await settle();
    expect(activities(test.take()).map(({ session }) => session)).toEqual([target.session]);
    test.notifier.update([running, session("second", "approval")]);
    await settle();
    expect(test.take().map(({ kind, session }) => [kind, session])).toEqual([
      ["alert", target.session],
    ]);
  });

  it("does not reinstate a cleared cooldown from a late refusal", async () => {
    let refuse!: (result: PushSendResult) => void;
    const send = vi
      .fn<PushNotifierOptions["send"]>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            refuse = resolve;
          }),
      )
      .mockResolvedValue({ delivered: true });
    const test = harness(undefined, { send, activityDelayMs: 0 });
    test.notifier.update([session("a", "running")]);
    await settle();
    expect(send).toHaveBeenCalledTimes(1);

    test.notifier.refresh(target);
    refuse({ delivered: false, error: "push_target_unavailable" });
    await settle();
    test.notifier.refresh();
    await settle();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("sends nothing from stale snapshots, and ends at once for a phone that stopped asking", async () => {
    const test = harness();
    test.notifier.update([session("a", "running")]);
    test.advance(61_000);
    test.notifier.refresh();
    await settle();
    test.take();
    // The catalog could not be read for a while: no refresh the phone could take as current.
    test.notifier.update(undefined);
    test.advance(16 * MINUTE);
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([]);
    test.context.targets = [];
    test.notifier.refresh();
    await settle();
    expect(test.take()).toEqual([
      expect.objectContaining({ event: "end", dismissalDate: seconds(test.now()) }),
    ]);
  });

  it("replaces an activity before iOS ends it after eight hours", async () => {
    const test = harness();
    test.notifier.update([session("a", "running")]);
    test.advance(61_000);
    test.notifier.refresh();
    await settle();
    test.take();
    for (let elapsed = 0; elapsed < 8 * 60; elapsed += 10) {
      test.advance(10 * MINUTE);
      test.notifier.update([session("a", "running")]);
      await settle();
    }
    const events = activities(test.take()).map((input) => input.kind === "activity" && input.event);
    expect(events).toContain("end");
    expect(events.slice(events.indexOf("end"))).toEqual(["end", "start"]);
  });

  it("ends the Live Activities on quit", async () => {
    const test = harness();
    test.notifier.update([session("a", "running")]);
    test.advance(61_000);
    test.notifier.refresh();
    await settle();
    test.take();
    await test.notifier.stop();
    expect(test.take()).toEqual([
      expect.objectContaining({ event: "end", dismissalDate: seconds(test.now()) }),
    ]);
    test.notifier.update([session("a", "approval")]);
    await settle();
    expect(test.take()).toEqual([]);
  });
});

it("holds an overdue Lead report while present, then sends one redacted alert per fault", async () => {
  const h = harness();
  h.context.present = true;
  const lead = { ...session("lead", "idle", "Release Lead"), notificationTitle: "Release Lead" };
  const since = h.now() + MINUTE;
  const blocked = (count: number): HomeSession => ({
    ...lead,
    orchestration: { role: "lead", reportWait: { since, count } },
  });
  h.notifier.update([blocked(2)]);
  h.advance(11 * MINUTE - 1);
  h.notifier.refresh();
  expect(h.sent).toEqual([]);
  h.advance(1);
  h.notifier.refresh();
  expect(h.sent).toEqual([]);
  h.notifier.update([lead]);
  h.context.present = false;
  h.notifier.refresh();
  await settle();
  expect(h.sent).toEqual([]);
  h.notifier.update([blocked(2)]);
  await settle();
  expect(h.take().map(alertOf)).toEqual([
    expect.objectContaining({
      kind: "lead-unreachable",
      title: "Release Lead",
      summary: "2 reports pending",
    }),
  ]);
  h.notifier.update([blocked(3)]);
  h.notifier.refresh();
  await settle();
  expect(h.take()).toEqual([]);
  await h.notifier.stop();
});

it("keeps the mobile alert kind while identifying an occupied Lead", async () => {
  const h = harness();
  const reportWait = { since: h.now(), count: 2, openElsewhere: true as const };
  h.notifier.update([{ ...session("lead", "idle"), orchestration: { role: "lead", reportWait } }]);
  h.advance(10 * MINUTE - 1);
  h.notifier.refresh();
  await settle();
  expect(h.take()).toEqual([]);
  h.advance(1);
  h.notifier.refresh();
  await settle();
  expect(h.take().map(alertOf)).toEqual([
    expect.objectContaining({
      kind: "lead-unreachable",
      summary: "Lead open elsewhere · 2 reports pending",
    }),
  ]);
  await h.notifier.stop();
});

it("waits the full ten minutes while away and defers delivery while the Lead is being viewed", async () => {
  let viewing = false;
  const h = harness(undefined, { isViewing: (id) => id === "lead" && viewing });
  const since = h.now();
  h.notifier.update([
    {
      ...session("lead", "idle"),
      orchestration: { role: "lead", reportWait: { since, count: 2 } },
    },
  ]);
  h.advance(10 * MINUTE - 1);
  h.notifier.refresh();
  await settle();
  expect(h.take()).toEqual([]);
  h.advance(1);
  viewing = true;
  h.notifier.refresh();
  await settle();
  expect(h.take()).toEqual([]);
  viewing = false;
  h.notifier.refresh();
  await settle();
  expect(h.take().map(alertOf)).toEqual([
    expect.objectContaining({ kind: "lead-unreachable", summary: "2 reports pending" }),
  ]);
  await h.notifier.stop();
});
