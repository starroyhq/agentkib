// @vitest-environment node
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  chmodSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { Server, request } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeBridge,
  type BridgeLead,
  type ClaudeTerminalResumeClaim,
} from "../../../packages/backend/src/agents/claude/claude-bridge";
import {
  appendReturnedTerminalReports,
  MAX_QUEUED_REPORTS,
  type StoreReturnedTerminalReports,
} from "../../../packages/backend/src/agents/claude/claude-bridge-reports";
import { LeadReportNotDispatched } from "../../../packages/backend/src/message-lead-reports";
import { readControlReceipt } from "../../../packages/backend/src/control-receipt";
import { controlDeliveryTrace } from "../../../packages/backend/src/control-delivery-trace";
import { startLocalRuntimeDiagnostics } from "../../../packages/backend/src/local-runtime-activity";
import {
  localRuntimeTracePaths,
  parseLocalRuntimeTraceRow,
} from "../../../packages/backend/src/local-runtime-trace";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import {
  CLAUDE_BRIDGE_COMPATIBILITY,
  CLAUDE_BRIDGE_HOST_RESOURCES_FEATURE,
  CLAUDE_BRIDGE_LEAD_TOOLS_REGISTRATION_FEATURE,
  CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE,
  CLAUDE_BRIDGE_LONG_MESSAGES_FEATURE,
  CLAUDE_BRIDGE_PATHS,
  CLAUDE_BRIDGE_RELOAD_PLUGINS_FEATURE,
  CLAUDE_BRIDGE_STEER_STARTED_FEATURE,
  CLAUDE_BRIDGE_WORKER_NOTICE_FEATURE,
  CLAUDE_BRIDGE_USER_TODO_FEATURE,
  CLAUDE_BRIDGE_WORKER_SETTINGS_FEATURE,
  CLAUDE_BRIDGE_WORKER_REVIEW_FEATURE,
} from "@agentkib/runtime-protocol";
import { createConversationState, reduceSessionStreamEvent } from "@agentkib/conversation-state";
import { register as registerPlugin } from "../../../packages/claude-bridge-plugin/hooks/register.js";
import type { ClaudeTranscriptObservation } from "../../../packages/backend/src/agents/claude/claude-context-usage";
import type { ClaudeObservedPermissionMode } from "../../../packages/backend/src/agents/claude/claude-managed-runner";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { ClaudeManagedReadOwner } from "../../../packages/backend/src/agents/claude/claude-managed-read";
import type { Commands } from "../../../packages/backend/src/commands";
import type { SessionReaders } from "../../../packages/backend/src/session-readers";
import type { BackendStore } from "../../../packages/backend/src/store";
import { observeReadHistory } from "../../../packages/backend/src/read-state-history";
import {
  conversationReadKey,
  ReadStateLedger,
} from "../../../packages/backend/src/read-state-ledger";
import {
  claudeAdoptedRecord,
  parseClaudeRecord,
  verifyClaudeRecordDirectory,
  writeClaudeRecord,
  type ClaudeRecord,
} from "../../../packages/backend/src/agents/claude/claude-managed-record";
import {
  claudeAdoptedRecord as adoptWithV0372,
  bridgeRegistryV0372Schema,
  parseClaudeRecord as parseWithV0372,
} from "./fixtures/claude-v0372-records";
import { createClaudeBridgeFixture } from "./fixtures/claude-bridge";
import { checkBridgeCallerWait } from "./fixtures/bridge-caller-wait";
import { projectAgentFixture, projectAgentListFixture } from "./fixtures/project-agent";
import { OrchestrationService } from "../../../packages/backend/src/orchestration-service";
import { LeadRegistry } from "../../../packages/backend/src/orchestration-registry";
import { claudeWorkerControlInput } from "../../../packages/backend/src/agents/claude/claude-host-control-input";
import { workerObserver } from "../../../packages/backend/src/orchestration-worker-observer";
import {
  bindWorkerReportMessage,
  projectWorkerReports,
  rememberWorkerReport,
} from "../../../packages/backend/src/worker-report-ledger";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const fixture = createClaudeBridgeFixture(cleanups);

describe.skipIf(process.platform === "win32")("native Claude borrowed-host broker", () => {
  it.each([true, false])(
    "keeps a terminal affiliation revoked after an expired heartbeat (already observed=%s)",
    async (observed) => {
      const f = await fixture();
      const now = vi.spyOn(Date, "now");
      const current = () => f.bridge.captureWorkspaceAffiliation(f.target.sessionId)?.fact;
      const first = current();
      expect(first).toMatchObject({ workspaceId: "workspace", workspace: f.target.workspace });
      await f.events({ type: "snapshot", snapshot: { ...f.snapshot, revision: 1 } });
      expect(current()).toEqual(first);

      await f.reconnect();
      const replaced = current();
      expect(replaced).toMatchObject({ workspaceId: "workspace" });
      expect(replaced?.epoch).not.toBe(first?.epoch);

      // The broker timer hasn't run between the expiry and the authenticated heartbeat.
      now.mockReturnValue(Date.now() + 36_000);
      if (observed) expect(current()).toBeUndefined();
      expect((await f.post("/v1/events", { events: [] })).status).toBe(200);
      expect(current()).toBeUndefined();
      await f.reconnect();
      const renewed = current();
      expect(renewed).toMatchObject({ workspaceId: "workspace" });
      expect(renewed?.epoch).not.toBe(replaced?.epoch);

      expect(
        (await f.events({ type: "invalidated", reason: "terminal lease ended", revision: 2 }))
          .status,
      ).toBe(200);
      expect(current()).toBeUndefined();
      expect(f.bridge.readWorkspaceAffiliation(f.target.sessionId)).toBe("workspace");
      await f.manage("bridge-disconnect");
      const revoked = current();
      expect(revoked).toMatchObject({ workspaceId: null });
      expect(f.bridge.readWorkspaceAffiliation(f.target.sessionId)).toBeNull();
      expect(revoked?.epoch).not.toBe(renewed?.epoch);
    },
  );

  it.each(["disconnected", "replaced", "stable"] as const)(
    "checks the Claude lease at Worker list delivery when %s",
    async (mode) => {
      const lead = await projectAgentListFixture("indexed-session", "claude-code");
      cleanups.push(lead.close);
      const f = await fixture(1000, {
        tools: (id) => lead.service.leadToolSpecs(id),
        call: (id, name, input, hostResources, callerWait) =>
          lead.service.call(id, name, input, { hostResources, callerWait }),
        userSpoke() {},
      });
      expect(
        await f.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true }),
      ).toMatchObject({ status: 200 });
      const body = { name: "worker_list", input: {}, leadHostResources: true };
      const retained = {
        ...body,
        bindingId: f.connection.bindingId,
        leaseId: f.connection.leaseId,
        nativeId: f.target.nativeId,
        cwd: f.target.workspace,
        instanceId: f.hello.instanceId,
      };
      const token = f.connection.token;
      const read = () => f.http("/v1/lead-call", retained, token);
      const pending = read();
      try {
        expect(await Promise.race([lead.entered.then(() => "sampled"), pending])).toBe("sampled");
        if (mode === "stable") {
          lead.release();
          const result = await pending;
          expect(result.status).toBe(200);
          expect(JSON.parse(result.body.text)).toMatchObject({
            workers: [{ session: lead.worker }],
            host: { cpuCores: 8 },
          });
          return;
        }
        if (mode === "disconnected") {
          await expect(f.manage("bridge-disconnect")).resolves.toMatchObject({
            disconnected: true,
          });
        } else {
          await f.reconnect();
          expect(f.connection.leaseId).not.toBe(retained.leaseId);
        }
        const error = mode === "disconnected" ? "bridge-binding-revoked" : "stale-bridge-lease";
        expect(await read()).toEqual({ status: 410, body: { error } });
        lead.release();
        expect(await pending).toEqual({ status: 410, body: { error } });
      } finally {
        lead.release();
      }
    },
  );

  it("offers one idle reload on the original lease and confirms on a newer registered instance", async () => {
    const lead = projectAgentFixture("indexed-session", "workspace");
    cleanups.push(lead.close);
    const f = await fixture(
      1000,
      {
        tools: (id) => lead.service.leadToolSpecs(id),
        call: (id, name, input) => lead.service.call(id, name, input),
      },
      undefined,
      undefined,
      "0.5.23",
    );
    let installed = "0.5.25";
    Object.assign(f.options, {
      pluginUpdate: {
        close() {},
        status: () => ({
          status: "updated",
          installations: [{ scope: "user", version: installed }],
        }),
      },
    });
    const read = () => f.manage("bridge-status");
    const reload = () => f.manage("bridge-plugin-reload");
    expect(f.connection.features).not.toContain(CLAUDE_BRIDGE_RELOAD_PLUGINS_FEATURE);
    await expect(read()).resolves.toMatchObject({
      pluginReload: { state: "pending", action: "copy-command" },
    });
    await expect(reload()).rejects.toThrow("claude-bridge-plugin-reload-unavailable");

    Object.assign(f.hello, {
      instanceId: randomUUID(),
      pluginVersion: "0.5.24",
      clientFeatures: [CLAUDE_BRIDGE_RELOAD_PLUGINS_FEATURE],
    });
    Object.assign(f.snapshot, f.hello);
    expect((await f.reconnect()).body.features).toContain(CLAUDE_BRIDGE_RELOAD_PLUGINS_FEATURE);
    await f.events({
      type: "snapshot",
      snapshot: { ...f.snapshot, status: "running", currentTurnId: randomUUID() },
    });
    await expect(read()).resolves.toMatchObject({
      pluginReload: { action: "reload", enabled: false },
    });
    await expect(reload()).rejects.toThrow("claude-bridge-plugin-reload-unavailable");
    await f.events({ type: "snapshot", snapshot: { ...f.snapshot, revision: 1 } });
    await expect(reload()).resolves.toMatchObject({ state: "reloading" });
    installed = "0.5.24";
    expect((await f.poll()).body).not.toHaveProperty("reloadPlugins");
    expect(await read()).not.toHaveProperty("pluginReload");
    installed = "0.5.25";
    await expect(reload()).resolves.toMatchObject({ state: "reloading" });
    await expect(reload()).rejects.toThrow("claude-bridge-plugin-reload-unavailable");
    expect((await f.poll()).body).toMatchObject({
      commands: [],
      reloadPlugins: {
        commandId: expect.any(String),
        expectedRevision: 1,
      },
    });
    expect((await f.poll()).body).not.toHaveProperty("reloadPlugins");
    await f.reconnect();
    await f.events({ type: "snapshot", snapshot: f.snapshot });
    await expect(read()).resolves.toMatchObject({ pluginReload: { state: "reloading" } });
    expect((await f.poll()).body).not.toHaveProperty("reloadPlugins");

    Object.assign(f.hello, { instanceId: randomUUID(), pluginVersion: "0.5.25" });
    await f.reconnect();
    await f.events({ type: "snapshot", snapshot: { ...f.snapshot, ...f.hello } });
    const register = (id: string | null) =>
      f.post("/v1/commands", {
        afterCommandId: null,
        waitMs: 0,
        leadTools: true,
        leadToolsRegistration: id,
      });
    const offered = (await register(null)).body.lead;
    expect(offered.toolsRegistrationId).toBeTypeOf("string");
    await expect(read()).resolves.toMatchObject({ pluginReload: { state: "reloading" } });
    await register(offered.toolsRegistrationId);
    expect(await read()).not.toHaveProperty("pluginReload");
  });

  it("offers only the copy command after a terminal plugin reload times out", async () => {
    const f = await fixture(1000, undefined, undefined, undefined, "0.5.24");
    Object.assign(f.options, {
      pluginUpdate: {
        close() {},
        status: () => ({
          status: "updated",
          installations: [{ scope: "user", version: "0.5.25" }],
        }),
      },
    });
    Object.assign(f.hello, { clientFeatures: [CLAUDE_BRIDGE_RELOAD_PLUGINS_FEATURE] });
    expect((await f.reconnect()).body.features).toContain(CLAUDE_BRIDGE_RELOAD_PLUGINS_FEATURE);
    await f.events({ type: "snapshot", snapshot: { ...f.snapshot, ...f.hello } });
    let now = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => now);
    await expect(f.manage("bridge-plugin-reload")).resolves.toMatchObject({
      state: "reloading",
      enabled: false,
    });
    expect((await f.poll()).body.reloadPlugins).toMatchObject({ commandId: expect.any(String) });

    now += 14_999;
    await expect(f.manage("bridge-status")).resolves.toMatchObject({
      pluginReload: { state: "reloading", enabled: false },
    });
    now += 1;
    await expect(f.manage("bridge-status")).resolves.toMatchObject({
      pluginReload: { state: "unconfirmed", action: "copy-command", enabled: true },
    });
    await expect(f.manage("bridge-plugin-reload")).rejects.toThrow(
      "claude-bridge-plugin-reload-unavailable",
    );
    expect((await f.poll()).body).not.toHaveProperty("reloadPlugins");
  });

  it.each([false, true])(
    "reconciles a terminal input from scoped native evidence (UUID capability: %s)",
    async (withNativeId) => {
      const f = await fixture();
      if (withNativeId) Object.assign(f.hello, { clientFeatures: ["input-message-ids"] });
      expect((await f.reconnect()).body.features.includes("input-message-ids")).toBe(withNativeId);
      expect((await f.events({ type: "snapshot", snapshot: f.snapshot })).status).toBe(200);
      const input = f.control();
      const transcript = path.join(f.root, "native-session.jsonl");
      const line = (id: string, text: string) =>
        JSON.stringify({
          type: "user",
          entrypoint: "cli",
          sessionId: f.target.nativeId,
          uuid: id,
          message: { role: "user", content: [{ type: "text", text }] },
        }) + "\n";
      writeFileSync(transcript, line(randomUUID(), "synthetic message"));
      Object.assign(f.options, { validate: () => transcript });
      const received = f.bridge.request(input);
      const command = (await f.poll()).body.commands[0];
      const messageId = randomUUID();
      const result = await f.post("/v1/results", {
        commandId: command.commandId,
        revision: f.snapshot.revision,
        status: "unknown",
        ...(withNativeId ? { inputRequestId: input.requestId, messageId } : {}),
      });
      expect(result.status).toBe(200);
      expect(await received).toMatchObject({ controlOutcome: "unknown" });
      const read = (deviceId = input.deviceId) =>
        f.bridge.reconcileReceipt(
          readControlReceipt(f.options.dataDir, { requestId: input.requestId, deviceId }),
          deviceId,
        );
      expect(await read()).toMatchObject({ status: "unknown", completionObserved: false });
      appendFileSync(
        transcript,
        line(messageId, withNativeId ? "Native rewritten input" : "synthetic message"),
      );
      expect(await read("another-device")).toEqual({ found: false, requestId: input.requestId });
      expect(await read()).toMatchObject({
        status: "accepted",
        completionObserved: false,
        ack: { accepted: true, completed: false, requestId: input.requestId },
      });
      expect((await f.poll()).body.commands).toEqual([]);
    },
  );

  it("only negotiates lease refusal details for a verified terminal acquisition", async () => {
    const f = await fixture();
    const acquireTerminal = vi.fn(async (_target, _claim: ClaudeTerminalResumeClaim) => {
      throw new Error("held:lease-pending");
    });
    Object.assign(f.options, { acquireTerminal });
    const reconnect = {
      ...f.hello,
      bindingId: f.connection.bindingId,
      instanceId: randomUUID(),
      clientFeatures: [CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE],
    };
    const post = (fields: object = {}, token = f.connection.token) =>
      f.http("/v1/reconnect", { ...reconnect, ...fields }, token);
    expect((await post({}, "0".repeat(64))).body).toEqual({
      error: "bridge-authorization-required",
    });
    expect((await post({ nativeId: randomUUID() })).body).toEqual({
      error: "bridge-identity-mismatch",
    });
    expect(acquireTerminal).not.toHaveBeenCalled();

    expect((await post()).body).toEqual({
      error: "bridge-lease-expired",
      reason: "held:lease-pending",
    });
    expect((await post({ clientFeatures: undefined })).body).toEqual({
      error: "bridge-lease-expired",
      reason: "session-already-managed",
    });
    expect(acquireTerminal).toHaveBeenCalledTimes(2);
    expect(acquireTerminal.mock.calls[0]?.[1]).toMatchObject({
      source: "reconnect",
      instanceId: reconnect.instanceId,
      bindingId: reconnect.bindingId,
    });
    expect(f.bridge.terminalHandoverSource(f.target.sessionId)).toMatchObject({
      lastInstanceId: f.hello.instanceId,
      lastLeaseId: f.connection.leaseId,
    });
  });

  it("drains returned report batches across polls and deduplicates the original IDs after reconnect", async () => {
    const report = { id: randomUUID(), mergedIds: [randomUUID()], text: "One combined report." };
    const overflow = Array.from({ length: MAX_QUEUED_REPORTS }, (_, index) => ({
      id: randomUUID(),
      text: `Worker report ${index + 1}`,
    }));
    const incoming = [report, ...overflow];
    let pending = incoming;
    const f = await fixture(1000, {
      tools: () => [{ name: "worker_list", description: "List Workers", inputSchema: {} }],
      call: async () => ({ text: "" }),
      userSpoke: () => {},
      drainReturnedReports: (_sessionId, save: StoreReturnedTerminalReports) => {
        const { moved, remaining } = save(pending);
        pending = pending.filter((entry) => !moved.has(entry));
        return remaining;
      },
    });
    Object.assign(f.options, {
      acquireTerminal: async (
        _target: unknown,
        claim: ClaudeTerminalResumeClaim,
        accept: (returned: boolean) => void,
      ) => {
        claim.assertAuthorized();
        accept(false);
      },
    });
    await f.reconnect();
    const poll = async (reportAckIds: string[]) => {
      const result = await f.post("/v1/commands", {
        afterCommandId: null,
        waitMs: 0,
        leadTools: true,
        reportAckIds,
      });
      expect(result.status).toBe(200);
      return result.body.lead.reports.map(({ id }: { id: string }) => id);
    };
    const seen = await poll([]);
    expect(pending).toEqual(overflow.slice(-1));
    expect(f.bridge.terminalHandoverSource(f.target.sessionId)?.reports[0]).toMatchObject(report);
    let offered = seen.slice();
    for (let i = 0; i < Math.ceil(incoming.length / 4); i++) {
      if (i === 1) await f.reconnect();
      offered = await poll(offered);
      seen.push(...offered);
    }
    expect(pending).toEqual([]);
    expect(seen).toEqual(incoming.map(({ id }) => id));
    expect(f.bridge.queueReport(f.target.sessionId, "duplicate", report.id)).toBe(false);
    expect(f.bridge.queueReport(f.target.sessionId, "duplicate alias", report.mergedIds[0])).toBe(
      true,
    );
  });

  it.each(["resolve", "admit"] as const)(
    "keeps the pairing panel's identity feedback when managed state changes during %s",
    async (stage) => {
      const f = await fixture();
      const challenge = (await f.manage("bridge-challenge")) as { challenge: string };
      const ticket = JSON.parse(Buffer.from(challenge.challenge, "base64url").toString());
      const priorTarget = f.options.target;
      if (stage === "resolve")
        Object.assign(f.options, {
          target: (id: string, nativeId?: string, cwd?: string) => {
            if (nativeId) throw new Error("session-already-managed");
            return priorTarget(id, nativeId, cwd);
          },
        });
      else
        Object.assign(f.options, {
          acquireTerminal: async () => {
            throw new Error("held:lease-pending");
          },
        });
      const response = await f.http("/v1/pair", {
        ...f.hello,
        ticket: ticket.ticket,
        clientFeatures: [CLAUDE_BRIDGE_LEASE_REFUSALS_FEATURE],
      });
      expect(response).toMatchObject({
        status: 409,
        body: {
          error: "bridge-identity-mismatch",
          reason: stage === "resolve" ? "session-already-managed" : "held:lease-pending",
        },
      });
      Object.assign(f.options, { target: priorTarget });
      expect(await f.manage("bridge-status")).toMatchObject({
        connectionError: "bridge-identity-mismatch",
      });
    },
  );

  it("rejects a terminal acquisition revoked before the host commits the handback", async () => {
    const f = await fixture();
    let markEntered!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const accepted = vi.fn();
    Object.assign(f.options, {
      acquireTerminal: async (
        _target: unknown,
        claim: ClaudeTerminalResumeClaim,
        accept: () => void,
      ) => {
        markEntered();
        await waiting;
        claim.assertAuthorized();
        accepted();
        accept();
      },
    });
    const request = f.http(
      "/v1/reconnect",
      {
        ...f.hello,
        bindingId: f.connection.bindingId,
        instanceId: randomUUID(),
      },
      f.connection.token,
    );
    await entered;
    try {
      expect(await f.manage("bridge-disconnect")).toMatchObject({ disconnected: true });
    } finally {
      resume();
    }
    expect((await request).body).toEqual({ error: "bridge-lease-expired" });
    expect(accepted).not.toHaveBeenCalled();
  });

  it("keeps the binding when an authorized automatic pairing disconnects before handback", async () => {
    const f = await fixture();
    const discoveryFile = path.join(f.root, "bridge-discovery.json");
    Object.assign(f.options, { discoveryFile, autoTarget: async () => f.target });

    // Observe the actual server response closing. ClientRequest.close alone does not
    // say whether the broker has seen the disconnect while the handback is waiting.
    const responseClosed = Promise.withResolvers<boolean>();
    const listen = Server.prototype.listen;
    vi.spyOn(Server.prototype, "listen").mockImplementation(function (
      this: Server,
      ...args: unknown[]
    ) {
      this.prependListener("request", (incoming, response) => {
        if (incoming.url === CLAUDE_BRIDGE_PATHS.autoPair)
          response.once("close", () => responseClosed.resolve(response.destroyed));
      });
      return Reflect.apply(listen, this, args);
    } as typeof listen);
    await f.restart();
    await f.events({ type: "snapshot", snapshot: f.snapshot });
    const original = f.connection;
    const credential = readFileSync(original.credentialPath, "utf8");
    const { socketPath, autoKey } = JSON.parse(readFileSync(discoveryFile, "utf8")) as {
      socketPath: string;
      autoKey: string;
    };

    const entered = Promise.withResolvers<void>();
    const allowCommit = Promise.withResolvers<void>();
    const refusal = Promise.withResolvers<string | undefined>();
    let handbackCommitted = false;
    Object.assign(f.options, {
      acquireTerminal: async (
        _target: unknown,
        claim: ClaudeTerminalResumeClaim,
        accept: (returned: boolean) => void,
      ) => {
        claim.assertAuthorized();
        if (claim.source !== "auto-pair") {
          accept(true);
          return;
        }
        entered.resolve();
        await allowCommit.promise;
        try {
          // The verified foreground terminal can own the session without a plugin lease.
          claim.assertAuthorized();
          handbackCommitted = true;
          accept(true);
          refusal.resolve(undefined);
        } catch (error) {
          refusal.resolve(error instanceof Error ? error.message : String(error));
          throw error;
        }
      },
    });

    const prematureReply = Promise.withResolvers<never>();
    const abandoned = request(
      {
        socketPath,
        path: CLAUDE_BRIDGE_PATHS.autoPair,
        method: "POST",
        headers: { Host: "localhost", "Content-Type": "application/json", Connection: "close" },
      },
      (response) => {
        response.resume();
        prematureReply.reject(new Error("automatic pairing replied before its commit gate"));
      },
    );
    abandoned.once("error", prematureReply.reject);
    abandoned.end(JSON.stringify({ ...f.hello, autoKey, instanceId: randomUUID() }));
    try {
      await Promise.race([entered.promise, prematureReply.promise]);
      abandoned.destroy();
      expect(await responseClosed.promise).toBe(true);
    } finally {
      abandoned.destroy();
      allowCommit.resolve();
    }
    const reason = await refusal.promise;
    const source = f.bridge.terminalHandoverSource(f.target.sessionId);
    expect({
      reason,
      handbackCommitted,
      bindingRetained: source?.bindingId === original.bindingId,
      leaseRetained: source?.lastLeaseId === original.leaseId,
      credentialRetained:
        existsSync(original.credentialPath) &&
        readFileSync(original.credentialPath, "utf8") === credential,
    }).toEqual({
      reason: "bridge-claim-disconnected",
      handbackCommitted: true,
      bindingRetained: true,
      leaseRetained: true,
      credentialRetained: true,
    });

    const terminal = { ...f.hello, instanceId: randomUUID(), bindingId: original.bindingId };
    const reconnected = await f.http(CLAUDE_BRIDGE_PATHS.reconnect, terminal, original.token);
    expect(reconnected.status).toBe(200);
    expect(reconnected.body.bindingId === original.bindingId).toBe(true);
    expect(reconnected.body.leaseId === original.leaseId).toBe(false);
    const snapshot = await f.http(
      CLAUDE_BRIDGE_PATHS.events,
      {
        bindingId: original.bindingId,
        leaseId: reconnected.body.leaseId,
        nativeId: terminal.nativeId,
        cwd: terminal.cwd,
        instanceId: terminal.instanceId,
        events: [
          {
            seq: 1,
            event: {
              type: "snapshot",
              snapshot: { ...f.snapshot, instanceId: terminal.instanceId },
            },
          },
        ],
      },
      original.token,
    );
    expect(snapshot.status).toBe(200);
    expect(await f.manage("bridge-status")).toMatchObject({ hasBinding: true, connected: true });
  });

  it("preserves a whole returned batch and respects the native report size", () => {
    const report = { id: randomUUID(), mergedIds: [randomUUID()], text: "One combined report." };
    const overlapping = { ...report, id: randomUUID() };
    const long = { id: randomUUID(), text: "字".repeat(17_000) };
    expect(appendReturnedTerminalReports([], [report, overlapping, long], false)).toEqual({
      queue: [report],
      moved: new Set([report]),
      remaining: false,
    });
    expect(appendReturnedTerminalReports([report], [overlapping, long], true)).toEqual({
      queue: [report, long],
      moved: new Set([long]),
      remaining: false,
    });
  });

  it("offers terminal exit once only for a matching capable lease and leaves exit proof to the host", async () => {
    const f = await fixture();
    const id = f.target.sessionId;
    expect(f.bridge.remoteTerminalExitSource(id)).toBeUndefined();
    const turnId = randomUUID();
    const snapshot = {
      ...f.snapshot,
      currentTurnId: turnId,
      status: "waiting",
      waiting: "question",
      revision: 1,
      capabilities: { ...f.snapshot.capabilities, handover: true },
    };
    expect((await f.events({ type: "snapshot", snapshot })).status).toBe(200);
    const source = f.bridge.remoteTerminalExitSource(id)!;
    expect(source).toMatchObject({ turnId, revision: f.live().revision });
    const commandId = randomUUID();
    const dispatch = vi.fn();
    const exiting = f.bridge.requestTerminalExit(
      source,
      randomUUID(),
      "browser",
      commandId,
      dispatch,
    );
    expect((await f.poll()).body.commands).toEqual([
      { kind: "handover-exit", turnId, commandId, expectedRevision: 1 },
    ]);
    expect((await f.poll()).body.commands).toEqual([]);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(
      (await f.post("/v1/results", { commandId, status: "exit-initiated", revision: 1 })).status,
    ).toBe(200);
    expect(await exiting).toMatchObject({ controlOutcome: "accepted" });
    expect(f.bridge.blocksManagedResume(id)).toBe(true);
    await f.reconnect();
    expect(() => f.bridge.confirmRemoteTerminalExit(source)).toThrow("native-identity-changed");
  });

  it("preserves the verified exit model and parks reports during the handover gap", async () => {
    const f = await fixture();
    const id = f.target.sessionId;
    await f.events({
      type: "snapshot",
      snapshot: { ...f.snapshot, revision: 1, model: "live-model" },
    });
    expect(f.bridge.terminalHandoverSource(id)?.model).toBe("live-model");
    await f.events(
      {
        type: "snapshot",
        snapshot: {
          ...f.snapshot,
          revision: 2,
          status: "disconnected",
          model: "changed-before-exit",
          terminalModelAtExit: true,
          capabilities: { ...f.snapshot.capabilities, read: false },
        },
      },
      { type: "invalidated", revision: 2, reason: "native-session-ended" },
    );
    expect(f.bridge.leadCapable(id)).toBe(false);
    expect(f.bridge.canQueueLeadReport(id)).toBe(true);
    f.bridge.queueReport(id, "The assigned Worker completed during the transfer.");
    const source = f.bridge.terminalHandoverSource(id)!;
    expect(source).toMatchObject({
      model: "changed-before-exit",
      reason: null,
      reports: [{ text: "The assigned Worker completed during the transfer." }],
    });
    f.bridge.finishTerminalHandover(source);
    expect(f.bridge.queuedReports(id)).toBe(0);
    await f.bridge.close();
    const restarted = new ClaudeBridge(f.options);
    cleanups.push(() => restarted.close());
    expect(restarted.terminalHandoverSource(id)?.model).toBe("changed-before-exit");
  });

  it("projects the current native approval as observation only and clears it with the turn", async () => {
    const f = await fixture();
    const turnId = randomUUID();
    const waiting = {
      ...f.snapshot,
      revision: 2,
      currentTurnId: turnId,
      status: "waiting",
      waiting: "permission",
    };
    expect(f.connection.features).toContain("terminal-approval-observation");
    await f.events({ type: "snapshot", snapshot: waiting });
    expect(f.live()).toMatchObject({ status: "awaiting-approval", approvals: [] });
    const pending = {
      turnId,
      toolUseId: "native-tool-1",
      toolName: "Bash",
      input: { command: "pwd", description: "Show the working directory", password: "synthetic" },
    };
    await f.events({
      type: "snapshot",
      snapshot: {
        ...waiting,
        revision: 3,
        pendingApprovalDetails: { ...pending, turnId: randomUUID() },
      },
    });
    expect(f.live().approvals).toEqual([]);
    await f.events({
      type: "snapshot",
      snapshot: { ...waiting, revision: 4, pendingApprovalDetails: pending },
    });
    expect(f.live()).toMatchObject({
      status: "awaiting-approval",
      approvals: [
        {
          requestId: pending.toolUseId,
          turnId,
          supported: false,
          method: "claude/can_use_tool",
          input: { command: "pwd", password: "[REDACTED]" },
          availableDecisions: ["allow", "deny"],
        },
      ],
    });
    await f.events({ type: "turn-complete", turnId, revision: 5, text: "", aborted: true });
    expect(f.live()).toMatchObject({ status: "idle", approvals: [] });
  });

  it("advances the task title only with an exact native start for the current turn", async () => {
    const f = await fixture();
    const taskStarted = vi.fn();
    f.bridge.observeWorkers({
      isWorker: () => true,
      turnEnded: () => {},
      waiting: () => {},
      controlled: () => {},
      taskStarted,
    });
    const turnId = randomUUID();
    await f.events({ type: "turn-start", turnId, revision: 1 });
    const input = f.control("steer", { text: "A different task" });
    const sending = f.bridge.request(input);
    const [command] = (await f.poll()).body.commands;
    expect(command.kind).toBe("steer");
    await f.post("/v1/results", {
      commandId: command.commandId,
      status: "accepted",
      revision: 1,
      turnId,
    });
    expect(await sending).toMatchObject({ accepted: true });
    expect(taskStarted).not.toHaveBeenCalled();

    const start = { type: "steer-started", turnId, taskRequestId: input.requestId, revision: 1 };
    expect((await f.events({ ...start, turnId: randomUUID() })).status).toBe(200);
    expect(taskStarted).not.toHaveBeenCalled();
    expect((await f.events(start)).status).toBe(200);
    expect(taskStarted).toHaveBeenCalledExactlyOnceWith(
      f.target.sessionId,
      input.requestId,
      turnId,
    );
  });

  it.each(["same turn", "completed", "next turn", "same id after completion", "after handoff"])(
    "binds a queued Claude terminal steer to its selected turn (%s)",
    async (when) => {
      const f = await fixture();
      const turnId = randomUUID();
      await f.events({ type: "turn-start", turnId, revision: 1 });
      const input = f.control("steer", { text: "Check the fixture workspace" });
      const sending = f.bridge.request(input);
      const complete = () =>
        f.events({ type: "turn-complete", turnId, revision: 2, text: "", aborted: false });

      const allowed = when === "same turn" || when === "after handoff";
      if (!allowed) await complete();
      if (when === "next turn")
        await f.events({ type: "turn-start", turnId: randomUUID(), revision: 3 });
      if (when === "same id after completion")
        await f.events({
          type: "snapshot",
          snapshot: { ...f.snapshot, revision: 3, status: "running", currentTurnId: turnId },
        });

      const commands = (await f.poll()).body.commands;
      expect(commands).toHaveLength(allowed ? 1 : 0);
      if (allowed) {
        expect(commands[0]).toMatchObject({
          kind: "steer",
          requestId: input.requestId,
          turnId,
          text: input.text,
        });
        if (when === "after handoff") await complete();
        await f.post("/v1/results", {
          commandId: commands[0].commandId,
          status: "accepted",
          revision: 2,
          turnId,
        });
      }
      expect((await f.poll()).body.commands).toEqual([]);
      await expect(sending).resolves.toMatchObject({
        requestId: input.requestId,
        accepted: allowed,
        controlOutcome: allowed ? "accepted" : "not-dispatched",
      });
    },
  );

  it("correlates an older queue without a request ID only from a native start and exact outbox item", async () => {
    const f = await fixture(1000, undefined, undefined, undefined, "0.5.18");
    const taskStarted = vi.fn();
    f.bridge.observeWorkers({
      isWorker: () => true,
      turnEnded: () => {},
      waiting: () => {},
      controlled: () => {},
      taskStarted,
    });
    const input = f.control("queue-add", { text: "A queued task", turnId: undefined });
    const sending = f.bridge.request(input);
    const [command] = (await f.poll()).body.commands;
    expect(command.kind).toBe("queue");
    await f.post("/v1/results", { commandId: command.commandId, status: "accepted", revision: 0 });
    expect(await sending).toMatchObject({ accepted: true });
    const item = {
      id: command.commandId,
      kind: "queue",
      text: input.text,
      status: "dispatching",
      createdAt: 1,
    };
    const turnId = randomUUID();
    const snapshot = { ...f.snapshot, status: "running", currentTurnId: turnId };
    await f.events({ type: "snapshot", snapshot: { ...f.snapshot, outbox: [item] } });
    expect(taskStarted).not.toHaveBeenCalled();
    await f.events({ type: "turn-start", turnId, origin: "agentkib", revision: 1 });
    await f.events({
      type: "snapshot",
      snapshot: { ...snapshot, revision: 1, outbox: [{ ...item, id: randomUUID() }] },
    });
    expect(taskStarted).not.toHaveBeenCalled();
    await f.events({ type: "snapshot", snapshot: { ...snapshot, revision: 1, outbox: [item] } });
    expect(taskStarted).toHaveBeenCalledExactlyOnceWith(
      f.target.sessionId,
      input.requestId,
      turnId,
    );
  });

  it("runs a terminal Worker through the native send, queue, steer and stop gates", async () => {
    const f = await fixture(5_000);
    const leadId = "fixture-project-agent";
    const workerId = f.target.sessionId;
    const report = vi.fn((_id: string, _device: string, _text: string) => false);
    const orchestration = new OrchestrationService(
      f.options.dataDir,
      f.options.bootId,
      {
        control: (params) => f.bridge.request(params),
        live: async () => f.live(),
        events: async () => [{ kind: "agent-message", content: "Recorded terminal reply" }],
        session: (id) =>
          id === workerId || id === leadId
            ? { agent: "claude-code", workspaceId: f.target.workspaceId, title: "Fixture" }
            : null,
        managed: async (id) => id === workerId && f.live().executionLocation === "terminal",
        workspaces: () => [{ id: f.target.workspaceId, name: "Fixture" }],
      },
      (id) => id === leadId,
      report,
    );
    cleanups.push(() => orchestration.close());
    f.bridge.observeWorkers({
      isWorker: (id) => !!orchestration.registry.leadOfLane(id),
      turnEnded: (...args) => void orchestration.laneTurnEnded(...args),
      waiting: (...args) => void orchestration.laneWaiting(...args),
      controlled: (...args) => orchestration.laneControlled(...args),
    });
    await orchestration.assignWorkers({
      sessionId: leadId,
      deviceId: "browser-a",
      workspaceId: f.target.workspaceId,
      workers: [workerId],
    });
    const call = async (name: string, input: Record<string, unknown> = {}) =>
      JSON.parse((await orchestration.call(leadId, name, { worker: "worker-1", ...input })).text);
    async function command(expectedKind: string) {
      let offered: Record<string, unknown> | undefined;
      await expect
        .poll(async () => {
          offered ??= (await f.poll()).body.commands[0];
          return offered?.kind;
        })
        .toBe(expectedKind);
      return offered!;
    }
    const sent = call("worker_send", { text: "Synthetic assignment" });
    const send = await command("send");
    const turnId = randomUUID();
    await f.events({ type: "turn-start", turnId, revision: 1, origin: "agentkib" });
    await f.post("/v1/results", {
      commandId: send.commandId,
      status: "accepted",
      revision: 1,
      turnId,
    });
    expect(await sent).toMatchObject({ accepted: true, operation: "send" });
    for (const mode of ["queue", "steer"]) {
      const sent = call("worker_send", { text: `Synthetic ${mode}`, mode });
      const offered = await command(mode);
      await f.post("/v1/results", {
        commandId: offered.commandId,
        status: "accepted",
        revision: 1,
        turnId,
      });
      expect(await sent).toMatchObject({
        accepted: true,
        operation: mode === "queue" ? "queue-add" : "steer",
      });
    }
    const endedAt = Date.now();
    const laneId = orchestration.status(leadId)!.lanes[0]!.id;
    await f.events({
      type: "turn-complete",
      turnId,
      revision: 2,
      text: "Synthetic terminal reply",
      aborted: false,
      occurredAt: endedAt,
      startedAt: endedAt - 1_500,
    });
    expect(report).toHaveBeenCalledWith(
      leadId,
      "browser-a",
      expect.stringContaining("Synthetic terminal reply"),
      expect.any(Function),
      expect.stringMatching(/^[0-9a-f-]{36}$/),
      { count: 1, since: endedAt, sourceLaneIds: [laneId] },
    );
    expect(await call("worker_read")).toMatchObject({
      status: "idle",
      replies: [{ turn: null, text: "Recorded terminal reply" }],
    });
    const nativeTurn = randomUUID();
    await f.events({ type: "turn-start", turnId: nativeTurn, revision: 3, origin: "terminal" });
    const waiting = {
      ...f.snapshot,
      revision: 4,
      currentTurnId: nativeTurn,
      status: "waiting",
      waiting: "permission",
    };
    await f.events({ type: "snapshot", snapshot: waiting });
    expect(report).toHaveBeenCalledWith(
      leadId,
      "browser-a",
      expect.stringContaining("sent it a message directly"),
      expect.any(Function),
      expect.stringMatching(/^[0-9a-f-]{36}$/),
      { count: 1, since: expect.any(Number), sourceLaneIds: [laneId] },
    );
    await expect
      .poll(() =>
        report.mock.calls.some(([, , text]) => text.includes("waiting for the user's approval")),
      )
      .toBe(true);
    expect(await call("worker_read")).toMatchObject({
      status: "awaiting-approval",
      waitingForUser: [],
    });
    const stopped = call("worker_stop");
    const stop = await command("stop");
    expect(stop.turnId).toBe(nativeTurn);
    await f.post("/v1/results", {
      commandId: stop.commandId,
      status: "accepted",
      revision: 4,
      turnId: nativeTurn,
    });
    await f.events({
      type: "turn-complete",
      turnId: nativeTurn,
      revision: 5,
      text: "",
      aborted: true,
    });
    expect(await stopped).toMatchObject({ accepted: true });
    expect(report).toHaveBeenCalledWith(
      leadId,
      "browser-a",
      expect.stringContaining("turn ended: cancelled"),
      expect.any(Function),
      expect.stringMatching(/^[0-9a-f-]{36}$/),
      { count: 1, since: expect.any(Number), sourceLaneIds: [laneId] },
    );
  });

  it("requires negotiated attachment support and an unchanged workspace and lease", async () => {
    const f = await fixture();
    const capabilities = (controls = true) => f.bridge.capabilities(f.target.sessionId, controls);
    const input = {
      type: "claude-terminal-attachments",
      cwd: f.target.workspace,
      text: "Read [notes.txt](/workspace/notes.txt)",
    };
    expect(f.connection.features).toContain("terminal-attachments");
    expect(capabilities()).toMatchObject({
      features: { attachments: { available: false }, send: { available: true } },
    });
    await expect(
      f.bridge.request(f.control("send", { text: undefined, input: [input] })),
    ).rejects.toThrow("claude-follower-attachments-unavailable");
    const enabled = {
      ...f.snapshot,
      capabilities: { ...f.snapshot.capabilities, attachments: true },
    };
    expect((await f.events({ type: "snapshot", snapshot: enabled })).status).toBe(200);
    expect(capabilities()).toMatchObject({ features: { attachments: { available: true } } });
    expect(capabilities(false)).toMatchObject({ features: { attachments: { available: false } } });
    await expect(
      f.bridge.request(
        f.control("send", {
          text: undefined,
          input: [{ ...input, cwd: path.join(f.target.workspace, "different") }],
        }),
      ),
    ).rejects.toThrow("claude-follower-attachments-unavailable");
    await expect(f.bridge.request(f.control("send", { input: [input] }))).rejects.toThrow(
      "invalid-text-input",
    );
    await expect(
      f.bridge.request(f.control("send", { text: undefined, input: [input, input] })),
    ).rejects.toThrow("invalid-text-input");

    const stale = f.control("send", { text: undefined, input: [input] });
    await f.reconnect();
    expect(f.connection.features).toContain("terminal-attachments");
    expect(capabilities()).toMatchObject({ features: { attachments: { available: false } } });
    expect((await f.events({ type: "snapshot", snapshot: enabled })).status).toBe(200);
    await expect(f.bridge.request(stale)).rejects.toThrow("stale-Claude-revision");
    expect((await f.poll()).body.commands).toEqual([]);
  });

  it.each([
    ["send", "send"],
    ["steer", "steer"],
    ["queue-add", "queue"],
  ])("dispatches linked %s input as ordinary %s text, exactly once", async (operation, kind) => {
    const f = await fixture();
    const turnId = randomUUID();
    const steer = operation === "steer";
    const snapshot = {
      ...f.snapshot,
      currentTurnId: steer ? turnId : null,
      status: steer ? "running" : "idle",
      capabilities: { ...f.snapshot.capabilities, attachments: true, send: !steer },
    };
    expect((await f.events({ type: "snapshot", snapshot })).status).toBe(200);
    const text = "[notes.txt](/workspace/notes.txt)";
    const request = f.control(operation, {
      text: undefined,
      input: [{ type: "claude-terminal-attachments", cwd: f.target.workspace, text }],
    });
    const sent = f.bridge.request(request);
    const [command] = (await f.poll()).body.commands;
    expect(command).toEqual({
      commandId: expect.any(String),
      requestId: request.requestId,
      kind,
      expectedRevision: snapshot.revision,
      text,
      ...(steer ? { turnId } : {}),
    });
    if (operation === "send")
      await f.events({ type: "turn-start", turnId, revision: 1, origin: "agentkib" });
    await f.post("/v1/results", {
      commandId: command.commandId,
      status: "accepted",
      revision: operation === "send" ? 1 : 0,
      ...(operation === "queue-add" ? {} : { turnId }),
    });
    const receipt = await sent;
    expect(receipt).toMatchObject({ controlOutcome: "accepted" });
    expect(await f.bridge.request(request)).toEqual(receipt);
    expect((await f.poll()).body.commands).toEqual([]);
  });

  it("projects read-only terminal subagents with stable per-lease IDs and clears stale observations", async () => {
    const f = await fixture();
    expect(f.connection.features).toContain("terminal-subagents");
    expect(f.live()).not.toHaveProperty("activities");

    const subagent = { id: randomUUID(), title: "Check regression tests", status: "running" };
    const observation = { ...f.snapshot, terminalSubagents: [subagent] };
    expect((await f.events({ type: "snapshot", snapshot: observation })).status).toBe(200);
    const activity = {
      id: expect.stringMatching(/^[a-f0-9]{64}$/),
      title: subagent.title,
      kind: "subagent",
      status: "running",
    };
    expect(f.live().activities).toEqual([activity]);
    const activities = f.live().activities;
    expect(JSON.stringify(activities)).not.toContain(subagent.id);
    expect(f.publish).toHaveBeenLastCalledWith(
      f.target.sessionId,
      "state",
      expect.objectContaining({ activities }),
      expect.objectContaining({ activities }),
    );

    f.invalidate();
    expect(f.live().activities).toEqual([]);
    f.restore();
    expect((await f.events({ type: "gap", revision: 1 })).status).toBe(200);
    expect(f.live().activities).toEqual([]);
    expect(f.publish).toHaveBeenCalledWith(
      f.target.sessionId,
      "state",
      expect.objectContaining({ activities: [] }),
      expect.objectContaining({ activities: [] }),
    );
    expect(
      (await f.events({ type: "snapshot", snapshot: { ...observation, revision: 1 } })).status,
    ).toBe(200);
    expect(f.live().activities).toEqual(activities);

    expect(
      (await f.events({ type: "snapshot", snapshot: { ...f.snapshot, revision: 2 } })).status,
    ).toBe(200);
    expect(f.live().activities).toEqual([]);
    await f.reconnect();
    expect(f.connection.features).toContain("terminal-subagents");
    expect(f.live()).not.toHaveProperty("activities");
    expect((await f.events({ type: "snapshot", snapshot: observation })).status).toBe(200);
    expect(f.live().activities).toEqual([activity]);
    expect(f.live().activities).not.toEqual(activities);
  });

  it.each([
    ["a native ID", [{ id: "native-agent-id", title: "Review", status: "running" }]],
    ["an oversized title", [{ id: randomUUID(), title: "a".repeat(121), status: "running" }]],
    ["an unsupported status", [{ id: randomUUID(), title: "Review", status: "aborted" }]],
    [
      "too many rows",
      Array.from({ length: 17 }, () => ({ id: randomUUID(), title: "Review", status: "running" })),
    ],
  ])("rejects terminal subagent snapshots with %s", async (_case, terminalSubagents) => {
    const f = await fixture();
    const snapshot = { ...f.snapshot, terminalSubagents };
    expect((await f.events({ type: "snapshot", snapshot })).status).toBe(409);
    expect(f.live()).not.toHaveProperty("activities");
  });

  it("removes unsafe titles and ignores unrecognized fields in terminal subagent reports", async () => {
    const f = await fixture();
    const terminalSubagents = [
      {
        id: randomUUID(),
        title: "Review /tmp/private/project.txt",
        status: "running",
        childId: "unverified-child-id",
        toolUseId: "native-tool-id",
      },
    ];
    expect(
      (await f.events({ type: "snapshot", snapshot: { ...f.snapshot, terminalSubagents } })).status,
    ).toBe(200);
    expect(f.live().activities).toEqual([
      {
        id: expect.stringMatching(/^[a-f0-9]{64}$/),
        title: "",
        kind: "subagent",
        status: "running",
      },
    ]);
  });

  it("exposes terminal activity only to supervision and clears it when the observed turn changes", async () => {
    const f = await fixture();
    expect(f.connection.features).toContain("terminal-worker-activity");
    const id = f.target.sessionId;
    const turnId = randomUUID();
    const running = { ...f.snapshot, revision: 1, currentTurnId: turnId, status: "running" };
    const observe = () => f.bridge.workerObservation(id);
    expect((await f.events({ type: "snapshot", snapshot: running })).status).toBe(200);
    expect(observe()).not.toHaveProperty("commands");

    const commands = [{ id: randomUUID(), startedAt: Date.now() }];
    const snapshot = { ...running, terminalWorkerActivity: { commands, revision: 1 } };
    expect((await f.events({ type: "snapshot", snapshot })).status).toBe(200);
    expect(observe()).toMatchObject({ commands, workerProgress: "1" });
    expect(f.live()).not.toHaveProperty("commands");
    expect(f.live()).not.toHaveProperty("workerProgress");

    expect((await f.events({ type: "gap", revision: 2 })).status).toBe(200);
    expect(observe()).not.toHaveProperty("commands");
    expect(
      (await f.events({ type: "snapshot", snapshot: { ...snapshot, revision: 2 } })).status,
    ).toBe(200);
    expect(observe()).toMatchObject({ commands });

    const next = randomUUID();
    expect((await f.events({ type: "turn-start", turnId: next, revision: 3 })).status).toBe(200);
    expect(observe()).toMatchObject({ turnId: next });
    expect(observe()).not.toHaveProperty("commands");
  });

  it("reads a verified permission marker independently of native usage and never makes auto writable", async () => {
    const observed = vi.fn(() => ({ usage: { available: false } }));
    const permission = vi.fn((): ClaudeObservedPermissionMode | null => "auto");
    const f = await fixture(1000, undefined, observed, permission);
    await f.events({
      type: "snapshot",
      snapshot: {
        ...f.snapshot,
        model: "native-model",
        usage: { tokens: 20, window: 100, percent: 20, observedAt: 1 },
      },
    });
    observed.mockClear();
    expect(f.live()).toMatchObject({
      permission: { mode: "auto" },
      usage: { state: "ready", usedTokens: 20 },
    });
    expect(
      await f.bridge.request({ operation: "settings-state", sessionId: f.target.sessionId }),
    ).toMatchObject({
      current: { permissionMode: "auto" },
      permissionModes: [],
      writable: { permissionMode: { available: false } },
    });
    expect(observed).not.toHaveBeenCalled();
    expect(permission).toHaveBeenCalledWith(f.target);
    permission.mockImplementation(() => {
      throw new Error("source changed");
    });
    expect(f.live()).toMatchObject({
      permission: { mode: null },
      usage: { state: "ready", usedTokens: 20 },
    });
    f.invalidate();
    permission.mockClear();
    expect(f.live()).toMatchObject({ permission: { mode: null } });
    expect(permission).not.toHaveBeenCalled();
  });

  it("reads the terminal model and workspace browser without granting native settings or references", async () => {
    const observed = vi.fn(() => ({
      model: "historical-model",
      permissionMode: "auto" as const,
      usage: {
        available: true,
        state: "stale" as const,
        historical: true as const,
        usedTokens: 12,
      },
    }));
    const f = await fixture(1000, undefined, observed);
    await f.events({
      type: "snapshot",
      snapshot: { ...f.snapshot, model: "native-current-model" },
    });
    const state = await f.bridge.request({
      operation: "settings-state",
      sessionId: f.target.sessionId,
    });
    expect(state).toMatchObject({
      available: true,
      executionMode: "claude-follower",
      current: { model: "native-current-model", effort: null, permissionMode: "auto" },
      selected: { model: "native-current-model" },
      historicalSettings: { model: "historical-model" },
      defaults: {},
    });
    expect(
      Object.values((state as { writable: object }).writable).every(
        (field) => field.available === false,
      ),
    ).toBe(true);
    expect(f.bridge.capabilities(f.target.sessionId, false)).toMatchObject({
      features: {
        resources: { available: true },
        "settings-state": { available: true },
        context: { available: false, reason: "follower-resource-input-unsupported" },
        settings: { available: false, reason: "claude-follower-settings-unavailable" },
        attachments: { available: false, reason: "claude-follower-attachments-unavailable" },
        "goal-set": { available: false, reason: "native-operation-not-integrated" },
      },
    });
    expect(
      await f.bridge.request({ operation: "resources", sessionId: f.target.sessionId }),
    ).toMatchObject({ available: true, contextReferences: { supportedTypes: [] } });
    await expect(
      f.bridge.request({ operation: "settings", sessionId: f.target.sessionId, model: "other" }),
    ).rejects.toThrow("operation-unavailable");
    expect((await f.poll()).body.commands).toEqual([]);
    expect(f.live()).toMatchObject({ permission: { mode: "auto" } });
    expect(observed).toHaveBeenCalledWith(f.target);
    f.invalidate();
    observed.mockClear();
    await expect(
      f.bridge.request({ operation: "settings-state", sessionId: f.target.sessionId }),
    ).rejects.toThrow("session-unavailable");
    await expect(
      f.bridge.request({ operation: "resources", sessionId: f.target.sessionId }),
    ).rejects.toThrow("session-unavailable");
    expect(f.live().usage).toMatchObject({ available: false });
    expect(f.live()).toMatchObject({ permission: { mode: null } });
    expect(f.bridge.capabilities(f.target.sessionId, true)).toMatchObject({
      features: {
        settings: { available: false, reason: "claude-bridge-session-unavailable" },
        context: { available: false, reason: "claude-bridge-session-unavailable" },
        attachments: { available: false, reason: "claude-bridge-session-unavailable" },
      },
    });
    expect(observed).not.toHaveBeenCalled();
  });

  it("names a terminal Claude model without changing the exact model ID in settings", async () => {
    const f = await fixture();
    const model = "claude-fable-5-2[1m]";
    await f.events({ type: "snapshot", snapshot: { ...f.snapshot, model } });
    expect(
      await f.bridge.request({ operation: "settings-state", sessionId: f.target.sessionId }),
    ).toMatchObject({
      current: { model },
      selected: { model },
      models: [{ id: model, name: "Fable 5.2", efforts: [] }],
    });
  });

  it("preserves native partial usage, keeps saved usage separate and clears it during compaction", async () => {
    const observed = vi.fn(() => ({
      model: "model",
      usage: {
        available: true,
        state: "stale" as const,
        historical: true as const,
        usedTokens: 99,
        contextWindow: 1000,
      },
    }));
    const f = await fixture(1000, undefined, observed);
    expect(f.live().usage).toMatchObject({ historical: true, usedTokens: 99, contextWindow: 1000 });
    await f.events({
      type: "snapshot",
      snapshot: {
        ...f.snapshot,
        model: "model",
        usage: { tokens: 24, window: null, percent: null, observedAt: 1 },
      },
    });
    observed.mockClear();
    expect(f.live().usage).toEqual({
      available: true,
      state: "stale",
      usedTokens: 24,
      reason: "model-context-window-unavailable",
      revision: f.live().revision,
      updatedAt: "1970-01-01T00:00:00.001Z",
    });
    expect(observed).not.toHaveBeenCalled();
    await f.events({
      type: "snapshot",
      snapshot: {
        ...f.snapshot,
        model: "new-model",
        usage: { tokens: null, window: 1000000, percent: null, observedAt: 2 },
      },
    });
    expect(f.live().usage).toMatchObject({
      available: true,
      state: "pending",
      contextWindow: 1000000,
    });
    expect(f.live().usage).not.toHaveProperty("usedTokens");
    expect(f.live().usage).not.toHaveProperty("percent");
    expect(
      await f.bridge.request({ operation: "settings-state", sessionId: f.target.sessionId }),
    ).toMatchObject({ current: { maxContextTokens: 1000000 } });
    await f.events({
      type: "snapshot",
      snapshot: { ...f.snapshot, model: "model", compacting: true },
    });
    observed.mockClear();
    expect(f.live()).toMatchObject({
      activity: "compacting",
      usage: { available: true, state: "pending", reason: "session-compacting" },
    });
    expect(
      await f.bridge.request({ operation: "settings-state", sessionId: f.target.sessionId }),
    ).not.toHaveProperty("historicalUsage", expect.anything());
    expect(observed).not.toHaveBeenCalled();
    await f.manage("bridge-disconnect");
    expect(f.live().usage).toMatchObject({ available: false });
    expect(f.bridge.capabilities(f.target.sessionId, true)).toMatchObject({
      features: { resources: { available: false }, "settings-state": { available: false } },
    });
  });

  it("orders saved reports against the native compaction start even when snapshots arrive late", async () => {
    const started = 1700000000000;
    const saved: ClaudeTranscriptObservation = {
      model: "model",
      usage: {
        available: true,
        historical: true,
        state: "stale",
        usedTokens: 99,
        updatedAt: new Date(started - 10).toISOString(),
      },
    };
    const f = await fixture(1000, undefined, () => saved);
    const settings = () =>
      f.bridge.request({ operation: "settings-state", sessionId: f.target.sessionId });
    const snapshot = { ...f.snapshot, model: "model", compactStartedAt: started };
    await f.events({ type: "snapshot", snapshot: { ...snapshot, compacting: true } });
    expect(f.live().usage).toMatchObject({
      state: "pending",
      updatedAt: new Date(started).toISOString(),
    });
    await f.events({ type: "snapshot", snapshot });
    expect(f.live().usage).not.toHaveProperty("usedTokens");
    expect(await settings()).not.toHaveProperty("historicalUsage");
    saved.usage = {
      ...saved.usage,
      usedTokens: 13,
      updatedAt: new Date(started + 2).toISOString(),
      reason: "claude-post-compaction-usage",
    };
    expect(f.live().usage).toEqual(saved.usage);
    expect(await settings()).toMatchObject({ historicalUsage: saved.usage });
    // Even if the whole next compaction passed between polls, its watermark travels with the snapshot.
    await f.events({ type: "snapshot", snapshot: { ...snapshot, compactStartedAt: started + 15 } });
    expect(f.live().usage).not.toHaveProperty("usedTokens");
    expect(await settings()).not.toHaveProperty("historicalUsage");
  });

  it("pairs saved occupancy with the connected model's window for live and settings reads", async () => {
    const saved: ClaudeTranscriptObservation = {
      model: "model",
      usage: {
        available: true,
        state: "stale",
        historical: true,
        usedTokens: 24606,
        reason: "claude-post-compaction-usage",
        updatedAt: new Date(1000).toISOString(),
      },
    };
    const f = await fixture(1000, undefined, () => saved);
    const settings = () =>
      f.bridge.request({ operation: "settings-state", sessionId: f.target.sessionId });
    const reportWindow = (model: string | null, window: number) =>
      f.events({
        type: "snapshot",
        snapshot: {
          ...f.snapshot,
          model,
          usage: { tokens: null, window, percent: null, observedAt: 1010 },
        },
      });
    await reportWindow("model", 1000000);
    const expected = { ...saved.usage, contextWindow: 1000000 };
    expect(f.live().usage).toEqual(expected);
    expect(await settings()).toMatchObject({ historicalUsage: expected });
    await reportWindow(null, 1000000);
    const relative = { ...expected, reason: "claude-post-compaction-current-window" };
    expect(f.live().usage).toEqual(relative);
    expect(await settings()).toMatchObject({ historicalUsage: relative });
    saved.usage.updatedAt = new Date(1011).toISOString();
    expect(f.live().usage).toEqual(saved.usage);
    saved.usage.updatedAt = new Date(1000).toISOString();
    saved.usage.reason = "model-context-window-unavailable";
    expect(f.live().usage).toEqual(saved.usage);
    await reportWindow("model", 1000000);
    expect(f.live().usage).toMatchObject({ usedTokens: 24606, contextWindow: 1000000 });
    expect(f.live().usage).not.toHaveProperty("reason");
    await reportWindow("model", 10000);
    expect(f.live().usage).toEqual(saved.usage);
    await reportWindow("another-model", 1000000);
    expect(f.live().usage).not.toHaveProperty("usedTokens");
    expect(await settings()).not.toHaveProperty("historicalUsage");
  });

  it.each([null, 25_000])(
    "retains a verified terminal window through terminal exit and restart when native tokens are %s",
    async (tokens) => {
      const saved: ClaudeTranscriptObservation = {
        model: "claude-opus-5-5",
        usage: {
          available: true,
          historical: true,
          state: "stale",
          usedTokens: 24_606,
          reason: "claude-post-compaction-usage",
          updatedAt: new Date(1_000).toISOString(),
        },
      };
      const f = await fixture(1_000, undefined, () => saved);
      const report = {
        ...f.snapshot,
        usage: { tokens, window: 1_000_000, percent: null, observedAt: 1_010 },
      };
      expect((await f.events({ type: "snapshot", snapshot: report })).status).toBe(200);
      const persisted = path.join(f.bridge.root, "context-usage-v1.json");
      expect(statSync(persisted).mode & 0o777).toBe(0o600);
      const retained = {
        ...saved.usage,
        contextWindow: 1_000_000,
        reason: "claude-post-compaction-current-window",
      };
      expect(
        (
          await f.events(
            {
              type: "snapshot",
              snapshot: {
                ...report,
                revision: 1,
                status: "disconnected",
                usage: null,
                capabilities: {
                  read: false,
                  send: false,
                  steer: false,
                  queue: false,
                  stop: false,
                  approve: false,
                  answer: false,
                },
              },
            },
            { type: "invalidated", reason: "native-session-ended", revision: 1 },
          )
        ).status,
      ).toBe(200);
      expect(await f.manage("bridge-status")).toMatchObject({ connected: false, hasBinding: true });
      expect(f.live().usage).toEqual(retained);
      await f.restart(false);
      expect(f.live().usage).toEqual(retained);
      expect(f.bridge.retainedUsage(f.target.sessionId, f.target, saved)).toEqual(retained);
      expect(
        f.bridge.retainedUsage(
          f.target.sessionId,
          { ...f.target, workspaceId: "other-workspace" },
          saved,
        ),
      ).toBeUndefined();
      expect(
        f.bridge.retainedUsage(f.target.sessionId, f.target, {
          ...saved,
          usage: { ...saved.usage, updatedAt: new Date(1_011).toISOString() },
        }),
      ).toBeUndefined();
      f.invalidate();
      expect(f.bridge.retainedUsage(f.target.sessionId, f.target, saved)).toBeUndefined();
      f.restore();
      await f.manage("bridge-disconnect");
      expect(f.bridge.retainedUsage(f.target.sessionId, f.target, saved)).toBeUndefined();
      expect(f.live().usage).not.toHaveProperty("contextWindow");
    },
  );

  it.each([{ compacting: true, compactStartedAt: 1_015 }, { model: "different-model" }])(
    "does not revive a window invalidated by a native change: %j",
    async (changed) => {
      const saved: ClaudeTranscriptObservation = {
        model: "model",
        usage: {
          available: true,
          historical: true,
          state: "stale",
          usedTokens: 24_606,
          updatedAt: new Date(1_000).toISOString(),
        },
      };
      const f = await fixture(1_000, undefined, () => saved);
      const verified = {
        ...f.snapshot,
        model: "model",
        usage: { tokens: null, window: 1_000_000, percent: null, observedAt: 1_010 },
      };
      await f.events({ type: "snapshot", snapshot: verified });
      expect(f.live().usage).toMatchObject({ contextWindow: 1_000_000 });
      await f.events({
        type: "snapshot",
        snapshot: { ...f.snapshot, model: "model", ...changed },
      });
      await f.restart(false);
      expect(f.bridge.retainedUsage(f.target.sessionId, f.target, saved)).toBeUndefined();
      expect(f.live().usage).not.toHaveProperty("contextWindow");
    },
  );

  it("recovers actual production-hook overflow through the real broker without losing turn identity", async () => {
    const f = await fixture();
    await f.manage("bridge-disconnect");
    const prepared = (await f.manage("bridge-challenge")) as { challenge: string };
    type Hook = (api: any, event: any, next: (event: any) => any) => any;
    const hooks = new Map<string, Array<{ match: Record<string, unknown>; hook: Hook }>>();
    const timers: Array<() => Promise<void>> = [];
    const statuses: number[] = [];
    registerPlugin((name: string, matcher: Hook | Record<string, unknown>, handler?: Hook) => {
      const hook = typeof matcher === "function" ? matcher : handler!;
      hooks.set(name, [
        ...(hooks.get(name) ?? []),
        { match: typeof matcher === "function" ? {} : matcher, hook },
      ]);
      return { catch() {} };
    });
    const store = new Map<string, unknown>();
    const api = {
      plugin: { root: "/synthetic/plugin" },
      fs: { read: async () => JSON.stringify({ version: "0.4.0" }) },
      session: {
        id: async () => f.target.nativeId,
        cwd: async () => f.target.workspace,
        root: async () => f.target.workspace,
        version: async () => ({ version: "2.1.301" }),
        messages: async () => [],
        usage: async () => null,
      },
      command: { register: async () => undefined },
      store: {
        get: async (key: string) => store.get(key),
        set: async (key: string, value: unknown) => {
          store.set(key, value);
        },
      },
      clock: {
        every: (_ms: number, callback: () => Promise<void>) => timers.push(callback),
        sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      },
      http: {
        fetch: async (url: string, init: any) => {
          const response = await f.http(
            new URL(url).pathname,
            JSON.parse(init.body),
            init.headers.Authorization?.replace(/^Bearer /, ""),
          );
          statuses.push(response.status);
          return {
            ok: response.status === 200,
            status: response.status,
            text: JSON.stringify(response.body),
          };
        },
      },
    };
    const run = (name: string, event: any, bottom: (value: any) => any = (value) => value): any => {
      const rows = (hooks.get(name) ?? []).filter(({ match }) =>
        Object.entries(match).every(([key, value]) => event[key] === value),
      );
      const visit = (index: number, value: any): any =>
        index === rows.length
          ? bottom(value)
          : rows[index].hook(api, value, (next) => visit(index + 1, next));
      return visit(0, event);
    };
    await run("session.start", {
      cwd: f.target.workspace,
      isInteractive: true,
      surface: "terminal",
    });
    await run("ui.render", { component: "AbovePrompt", props: { isWorking: false } });
    await run("command.run", { command: "agentkib-connect", args: prepared.challenge });
    const turnId = randomUUID();
    await run("turn.start", { turnId, text: "original terminal input" });
    await timers[0]!();
    expect(f.live()).toMatchObject({ turnId, stopEnabled: true, sendEnabled: false });
    const stream = run("turn.step", { turnId, index: 0 }, async function* () {
      for (let index = 0; index < 300; index++) yield { kind: "text", text: `chunk-${index} ` };
      return { answer: "done" };
    });
    for await (const _chunk of stream) {
      /* Consume native chunks without ticking the network. */
    }
    f.publish.mockClear();
    for (let index = 0; index < 12; index++) await timers[0]!();
    expect(statuses.every((status) => status === 200)).toBe(true);
    expect(
      f.publish.mock.calls.some(
        ([, , , live]) => live.reason === "claude-bridge-event-gap" && live.stopEnabled === false,
      ),
    ).toBe(true);
    expect(f.live()).toMatchObject({ turnId, status: "running", stopEnabled: true });
    expect(String(f.live().streamText)).toContain("chunk-299");
    await run("turn.complete", { turnId, answer: "done", isAborted: false });
    await timers[0]!();
    expect(f.live()).toMatchObject({ turnId: null, status: "idle", stopEnabled: false });
  });
  it("reclaims revoked resolved bindings instead of exhausting a lifetime connection limit", async () => {
    const f = await fixture();
    for (let i = 0; i < 65; i++) {
      await f.manage("bridge-disconnect");
      f.target.sessionId = `indexed-session-${i}`;
      f.target.nativeId = randomUUID();
      const challenge = (await f.manage("bridge-challenge")) as { challenge: string };
      const ticket = JSON.parse(Buffer.from(challenge.challenge, "base64url").toString());
      const pair = await f.http("/v1/pair", {
        ...f.hello,
        nativeId: f.target.nativeId,
        ticket: ticket.ticket,
      });
      expect(pair.status).toBe(200);
    }
    const registry = JSON.parse(
      readFileSync(path.join(f.root, "data/claude-bridge/bindings-v1.json"), "utf8"),
    );
    expect(registry.bindings).toHaveLength(1);
  });

  it("restores private permissions before loading an existing credential registry", async () => {
    const f = await fixture();
    const root = path.join(f.root, "data/claude-bridge");
    const file = path.join(root, "bindings-v1.json");
    chmodSync(root, 0o755);
    chmodSync(file, 0o644);
    await f.restart();
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("binds the selected native identity and stores credentials only in private files", async () => {
    const f = await fixture();
    expect(f.live()).toMatchObject({
      executionMode: "claude-follower",
      executionLocation: "terminal",
      ownershipReason: null,
      status: "idle",
      sendEnabled: true,
    });
    expect(statSync(f.ticket.socketPath).mode & 0o777).toBe(0o600);
    expect(statSync(f.connection.credentialPath).mode & 0o777).toBe(0o600);
    const status = await f.manage("bridge-status");
    expect(JSON.stringify(status)).not.toContain(f.connection.token);
    expect(status).toMatchObject({ supported: true, connected: true, hasBinding: true });
    expect(JSON.stringify(status)).not.toContain(f.connection.bindingId);
    expect(JSON.stringify(status)).not.toContain(f.connection.credentialPath);
    expect((status as { installInstructions: string }).installInstructions).toBe("");
  });
  it("retains a verified binding after terminal exit and broker restart before the first snapshot", async () => {
    const f = await fixture();
    await f.events({ type: "invalidated", reason: "synthetic-terminal-exit", revision: 1 });
    expect(await f.manage("bridge-status")).toMatchObject({ connected: false, hasBinding: true });
    expect(f.live()).toMatchObject({ sendEnabled: false, stopEnabled: false });
    await f.restart(false);
    expect(await f.manage("bridge-status")).toMatchObject({ connected: false, hasBinding: true });
    await expect.poll(() => existsSync(f.ticket.socketPath)).toBe(true);
    await f.reconnect();
    expect(await f.manage("bridge-status")).toMatchObject({ connected: false, hasBinding: true });
    await f.events({ type: "snapshot", snapshot: f.snapshot });
    expect(await f.manage("bridge-status")).toMatchObject({ connected: true, hasBinding: true });
  });
  it.each(["manual", "terminal"] as const)(
    "keeps terminal bindings and %s returns readable by v0.37.2 during a downgrade",
    async (terminalReturn) => {
      const f = await fixture();
      const registry = JSON.parse(
        readFileSync(path.join(f.bridge.root, "bindings-v1.json"), "utf8"),
      );
      const archived = bridgeRegistryV0372Schema.parse(registry);
      expect(archived.bindings).toMatchObject([
        { bindingId: f.connection.bindingId, target: f.target, revoked: false },
      ]);
      expect(
        bridgeRegistryV0372Schema.safeParse({
          ...archived,
          bindings: [
            {
              ...archived.bindings[0],
              lastConnectionLease: {
                leaseId: f.connection.leaseId,
                instanceId: f.hello.instanceId,
              },
            },
          ],
        }).success,
      ).toBe(false);

      const target = { ...f.target, fingerprint: null };
      const source = {
        registeredWorkspace: () => f.target.registeredWorkspace,
        home: () => f.root,
        nativeTitle: () => "Isolated downgrade fixture",
      };
      const extension = { nested: [false, { state: "kept" }] };
      const returned: ClaudeRecord & { futureMetadata: typeof extension } = {
        ...claudeAdoptedRecord(f.target.sessionId, null, target, 1, source),
        terminalHandover: true,
        released: true,
        terminalReturn,
        nativeTitle: "Previous owner's title",
        futureMetadata: extension,
      };
      const directory = path.join(f.options.dataDir, "claude-managed");
      verifyClaudeRecordDirectory(directory, true);
      const file = path.join(directory, `${f.target.sessionId}.json`);
      writeClaudeRecord(file, returned);
      const disk = JSON.parse(readFileSync(file, "utf8"));
      expect(disk.terminalReturn).toBe(terminalReturn);
      const read = parseClaudeRecord(disk, f.target.sessionId);
      const adopted = claudeAdoptedRecord(f.target.sessionId, read, target, 2, source);
      writeClaudeRecord(file, adopted);
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        released: false,
        futureMetadata: extension,
      });
      expect(adopted).not.toHaveProperty("terminalReturn");
      expect(adopted).not.toHaveProperty("nativeTitle");

      const oldRead = parseWithV0372(disk, f.target.sessionId);
      expect(oldRead).toMatchObject({ released: true, terminalHandover: true });
      const oldAdopted = adoptWithV0372(f.target.sessionId, oldRead, target, 2, source);
      expect(oldAdopted).not.toHaveProperty("futureMetadata");
      expect(oldAdopted).not.toHaveProperty("terminalReturn");
      expect(parseClaudeRecord(oldAdopted, f.target.sessionId)).toMatchObject({
        released: false,
        nativeId: f.target.nativeId,
      });
    },
  );
  it("keeps an expired lease recoverable without granting control", async () => {
    const f = await fixture();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 35_001);
    expect(await f.manage("bridge-status")).toMatchObject({ connected: false, hasBinding: true });
    expect(f.live()).toMatchObject({ sendEnabled: false, stopEnabled: false });
    expect(f.bridge.blocksManagedResume(f.target.sessionId)).toBe(false);
  });
  it("persists revocation of an offline binding and rejects its saved credential", async () => {
    const f = await fixture();
    await f.events({ type: "invalidated", reason: "synthetic-terminal-exit", revision: 1 });
    await f.manage("bridge-disconnect");
    expect(await f.manage("bridge-status")).toMatchObject({ connected: false, hasBinding: false });
    expect(existsSync(f.connection.credentialPath)).toBe(false);
    expect(
      await f.http(
        "/v1/reconnect",
        { ...f.hello, bindingId: f.connection.bindingId },
        f.connection.token,
      ),
    ).toMatchObject({ status: 410, body: { error: "bridge-binding-revoked" } });
    await f.restart(false);
    expect(await f.manage("bridge-status")).toMatchObject({ connected: false, hasBinding: false });
  });
  it("does not infer a binding from pending, rejected or expired connection codes", async () => {
    const f = await fixture();
    f.target.sessionId = "unbound-session";
    f.target.nativeId = randomUUID();
    expect(await f.manage("bridge-status")).toMatchObject({ connected: false, hasBinding: false });
    const challenge = (await f.manage("bridge-challenge")) as {
      challenge: string;
      expiresAt: string;
    };
    expect(await f.manage("bridge-status")).toMatchObject({ connected: false, hasBinding: false });
    const ticket = JSON.parse(Buffer.from(challenge.challenge, "base64url").toString());
    expect(
      await f.http("/v1/pair", {
        ticket: ticket.ticket,
        connectionError: "unsupported-native-identity",
      }),
    ).toMatchObject({ status: 409 });
    expect(await f.manage("bridge-status")).toMatchObject({ connected: false, hasBinding: false });
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(challenge.expiresAt) + 1);
    expect(await f.manage("bridge-status")).toMatchObject({ connected: false, hasBinding: false });
  });
  it.each(["sessionId", "nativeId", "workspaceId", "workspace", "registeredWorkspace"] as const)(
    "does not report a binding when the current %s no longer matches its identity",
    async (field) => {
      const f = await fixture();
      vi.spyOn(f.options, "target").mockResolvedValue({
        ...f.target,
        [field]: `${f.target[field]}-changed`,
      });
      expect(await f.manage("bridge-status")).toMatchObject({
        connected: false,
        hasBinding: false,
      });
    },
  );
  it("requires validation of the original binding as well as the current target", async () => {
    const f = await fixture();
    const validate = vi.spyOn(f.options, "validate").mockImplementation((...args: unknown[]) => {
      if (args[2]) throw new Error("binding-source-unavailable");
    });
    expect(await f.manage("bridge-status")).toMatchObject({ connected: false, hasBinding: false });
    expect(validate).toHaveBeenCalledWith(f.target, false, f.connection.bindingId);
  });
  it("preserves current-target permission failures instead of reporting a usable binding", async () => {
    const f = await fixture();
    vi.spyOn(f.options, "validate").mockImplementation(() => {
      throw new Error("session-index-disabled");
    });
    await expect(f.manage("bridge-status")).rejects.toThrow("session-index-disabled");
  });
  it("reports no verified binding when the session or registry cannot be validated", async () => {
    const f = await fixture();
    f.invalidate();
    expect(await f.manage("bridge-status")).toMatchObject({
      connected: false,
      hasBinding: false,
      reason: "claude-bridge-session-unavailable",
    });
    await f.bridge.close();
    const registry = path.join(f.root, "data/claude-bridge/bindings-v1.json");
    writeFileSync(registry, "{invalid synthetic registry");
    await f.restart(false);
    expect(await f.manage("bridge-status")).toMatchObject({
      connected: false,
      hasBinding: false,
      reason: "claude-bridge-registry-invalid",
    });
    expect(readFileSync(registry, "utf8")).toBe("{invalid synthetic registry");
  });
  it.each(["linux", "win32"] as const)(
    "does not report a recoverable binding on %s",
    async (platform) => {
      const f = await fixture();
      await f.bridge.close();
      const unsupported = new ClaudeBridge({ ...f.options, platform });
      cleanups.push(() => unsupported.close());
      expect(
        await unsupported.management({
          operation: "bridge-status",
          sessionId: f.target.sessionId,
          deviceId: "agentkib-local-owner",
        }),
      ).toMatchObject({
        supported: false,
        connected: false,
        hasBinding: false,
        reason: "platform-unsupported",
      });
    },
  );
  it("reports unverified native send without disabling the separately verified current-turn cancel", async () => {
    const f = await fixture();
    await f.events({
      type: "snapshot",
      snapshot: { ...f.snapshot, capabilities: { ...f.snapshot.capabilities, send: false } },
    });
    expect(f.live()).toMatchObject({
      sendEnabled: false,
      status: "idle",
      reason: "claude-follower-send-unverified",
    });
    const capabilities = f.bridge.capabilities(f.target.sessionId, true) as any;
    expect(capabilities.features.send).toEqual({
      available: false,
      reason: "claude-follower-send-unverified",
    });
    await expect(f.bridge.request(f.control())).rejects.toThrow();
    await f.events({
      type: "snapshot",
      snapshot: {
        ...f.snapshot,
        revision: 1,
        status: "running",
        currentTurnId: randomUUID(),
        capabilities: { ...f.snapshot.capabilities, send: false },
      },
    });
    expect(f.live()).toMatchObject({ sendEnabled: false, stopEnabled: true, status: "running" });
  });
  it.each(["2.1.301", "2.1.307", "2.2.0", "3.0.0"])(
    "checks capabilities and retains actual CLI %s across pairing and reconnect",
    async (cliVersion) => {
      const f = await fixture();
      await f.manage("bridge-disconnect");
      const prepared = (await f.manage("bridge-challenge")) as { challenge: string };
      const ticket = JSON.parse(Buffer.from(prepared.challenge, "base64url").toString());
      const hello = { ...f.hello, cliVersion };
      const paired = await f.http("/v1/pair", { ...hello, ticket: ticket.ticket });
      expect(paired.status).toBe(200);
      const credential = JSON.parse(readFileSync(paired.body.credentialPath, "utf8"));
      expect(credential.cliVersion).toBe(cliVersion);
      const compatibility = {
        cliVersion,
        status: CLAUDE_BRIDGE_COMPATIBILITY.verifiedCliVersions.includes(cliVersion)
          ? "verified"
          : "unverified",
      };
      expect(await f.manage("bridge-status")).toMatchObject({ bridgeCompatibility: compatibility });
      const reconnect = await f.http(
        "/v1/reconnect",
        { ...hello, bindingId: paired.body.bindingId },
        paired.body.token,
      );
      expect(reconnect.status).toBe(200);
      expect(reconnect.body.leaseId).not.toBe(paired.body.leaseId);
      expect(f.live()).toMatchObject({
        cliVersion: `${cliVersion} (Claude Code)`,
        bridgeCompatibility: compatibility,
      });
    },
  );
  it.each([
    "session-identity",
    "session-messages",
    "session-usage",
    "credential-store",
    "credential-read",
  ])("refuses missing %s on pairing and authenticated reconnect", async (missing) => {
    const f = await fixture();
    const fields = {
      nativeCapabilities: {
        version: 1,
        available: f.hello.nativeCapabilities.available.filter((name) => name !== missing),
      },
    };
    const prepared = (await f.manage("bridge-challenge")) as { challenge: string };
    const ticket = JSON.parse(Buffer.from(prepared.challenge, "base64url").toString());
    expect(
      await f.http("/v1/pair", { ...f.hello, ...fields, ticket: ticket.ticket }),
    ).toMatchObject({
      status: 409,
      body: {
        error: "bridge-capabilities-missing",
        missingCapabilities: [missing],
        cliVersion: "2.1.301",
      },
    });
    expect(await f.manage("bridge-status")).toMatchObject({
      connectionError: "bridge-capabilities-missing",
      connectionCliVersion: "2.1.301",
      connectionMissingCapabilities: [missing],
    });
    expect(
      await f.http(
        "/v1/reconnect",
        { ...f.hello, ...fields, bindingId: f.connection.bindingId },
        f.connection.token,
      ),
    ).toMatchObject({ status: 409, body: { error: "bridge-capabilities-missing" } });
    // A failed compatibility attempt cannot consume a still-current code or replace a live lease.
    expect(f.live().connectionGeneration).toBe(f.connection.leaseId);
    expect((await f.http("/v1/pair", { ...f.hello, ticket: ticket.ticket })).status).toBe(200);
  });
  it.each([
    [{ cliVersion: "2.1.300" }, "bridge-cli-too-old"],
    [{ cliVersion: "2.1.307-preview" }, "bridge-cli-unsupported"],
    [{ pluginVersion: "0.1.0" }, "bridge-plugin-update-required"],
    [{ protocol: 2 }, "bridge-plugin-update-required"],
    [{ nativeCapabilities: undefined }, "bridge-capabilities-missing"],
  ])(
    "rejects incompatible native metadata without weakening the current binding",
    async (fields, reason) => {
      const f = await fixture();
      const prepared = (await f.manage("bridge-challenge")) as { challenge: string };
      const ticket = JSON.parse(Buffer.from(prepared.challenge, "base64url").toString());
      expect(
        await f.http("/v1/pair", { ...f.hello, ...fields, ticket: ticket.ticket }),
      ).toMatchObject({ status: 409, body: { error: reason } });
      expect(f.live().connectionGeneration).toBe(f.connection.leaseId);
      expect((await f.http("/v1/pair", { ...f.hello, ticket: ticket.ticket })).status).toBe(200);
    },
  );
  it("consumes the challenge and refuses mismatched session, cwd and version", async () => {
    const f = await fixture();
    expect((await f.http("/v1/pair", { ...f.hello, ticket: f.ticket.ticket })).status).toBe(409);
    for (const fields of [{ nativeId: randomUUID() }, { cwd: f.root }, { cliVersion: "2.1.300" }]) {
      const challenge = (await f.manage("bridge-challenge")) as { challenge: string };
      const ticket = JSON.parse(Buffer.from(challenge.challenge, "base64url").toString());
      expect(
        (await f.http("/v1/pair", { ...f.hello, ...fields, ticket: ticket.ticket })).status,
      ).toBe(409);
    }
  });
  it.each(["0.4.0", "0.5.21"])(
    "reconnects a supported plugin %s with the v1 contract",
    async (pluginVersion) => {
      const f = await fixture(1000, undefined, undefined, undefined, pluginVersion);
      const { bindingId } = f.connection;
      const reconnect = await f.reconnect();
      expect(reconnect).toMatchObject({ status: 200, body: { protocol: 1, bindingId } });
      const credential = JSON.parse(readFileSync(reconnect.body.credentialPath, "utf8"));
      expect(credential.pluginVersion).toBe("0.4.0");
      expect((await f.events({ type: "snapshot", snapshot: f.snapshot })).status).toBe(200);
      expect(f.live().connectionGeneration).toBe(reconnect.body.leaseId);
    },
  );
  it("takes a plugin of another release and drops the fields it does not know", async () => {
    const f = await fixture();
    await f.manage("bridge-disconnect");
    const prepared = (await f.manage("bridge-challenge")) as { challenge: string };
    const ticket = JSON.parse(Buffer.from(prepared.challenge, "base64url").toString());
    const hello = {
      ...f.hello,
      pluginVersion: "0.9.0",
      futureField: { kept: false },
      nativeCapabilities: { ...f.hello.nativeCapabilities, futureField: true },
    };
    const paired = await f.http("/v1/pair", { ...hello, ticket: ticket.ticket });
    expect(paired.status).toBe(200);
    // Plugin 0.4.0 reconnects only with a credential naming its own version.
    const credential = JSON.parse(readFileSync(paired.body.credentialPath, "utf8"));
    expect(credential.pluginVersion).toBe(CLAUDE_BRIDGE_COMPATIBILITY.minimumPluginVersion);
    const reconnect = await f.http(
      "/v1/reconnect",
      { ...hello, bindingId: paired.body.bindingId },
      paired.body.token,
    );
    expect(reconnect.status).toBe(200);
    const lease = {
      bindingId: paired.body.bindingId,
      leaseId: reconnect.body.leaseId,
      nativeId: f.target.nativeId,
      cwd: f.hello.cwd,
      instanceId: f.hello.instanceId,
    };
    const snapshot = {
      ...f.snapshot,
      pluginVersion: "0.9.0",
      revision: 1,
      status: "running",
      currentTurnId: randomUUID(),
      futureField: "dropped",
      capabilities: { ...f.snapshot.capabilities, send: false, futureCapability: true },
    };
    expect(
      (
        await f.http(
          "/v1/events",
          { ...lease, futureField: 1, events: [{ seq: 1, event: { type: "snapshot", snapshot } }] },
          paired.body.token,
        )
      ).status,
    ).toBe(200);
    expect(f.live()).toMatchObject({ status: "running", sendEnabled: false, stopEnabled: true });
  });
  it.each([
    { cliVersion: "2.1.307" },
    { pluginVersion: "0.1.0" },
    // A lease keeps the plugin release it was negotiated with.
    { pluginVersion: "0.9.0" },
    { nativeCapabilities: { version: 1, available: ["session-identity"] } },
  ])("rejects snapshot metadata that was not negotiated by the current lease", async (fields) => {
    const f = await fixture();
    expect(
      (await f.events({ type: "snapshot", snapshot: { ...f.snapshot, ...fields, revision: 1 } }))
        .status,
    ).toBe(409);
    expect(f.live().cliVersion).toBe("2.1.301 (Claude Code)");
    expect(f.live().connectionGeneration).toBe(f.connection.leaseId);
    expect(f.live().revision).toBeGreaterThanOrEqual(0);
  });
  it("explicitly clears public compatibility when a source is invalid or disconnected", async () => {
    const f = await fixture();
    expect(f.live().bridgeCompatibility).toEqual({ cliVersion: "2.1.301", status: "verified" });
    await f.manage("bridge-disconnect");
    expect(f.live().bridgeCompatibility).toBeNull();
    expect(await f.manage("bridge-status")).toHaveProperty("bridgeCompatibility", null);
    f.invalidate();
    expect(f.live().bridgeCompatibility).toBeNull();
    const active = await fixture();
    active.invalidate();
    expect(active.live().bridgeCompatibility).toBeNull();
  });
  it.each([
    ["bridge-cli-too-old", "2.1.300"],
    ["bridge-cli-unsupported", undefined],
    ["bridge-capabilities-missing", "2.1.307"],
    ["bridge-plugin-update-required", "2.1.307"],
  ])(
    "reports authenticated offline reconnect failure %s without granting a lease",
    async (reason, cliVersion) => {
      const f = await fixture();
      expect(f.live()).toHaveProperty("bridgeConnectionFailure", null);
      await f.events({ type: "invalidated", reason: "synthetic-offline", revision: 1 });
      const report = { ...f.reconnectFailure, connectionError: reason, cliVersion };
      expect(await f.http("/v1/reconnect", report, f.connection.token)).toEqual({
        status: 200,
        body: { reported: true },
      });
      const failure = { reason, cliVersion, missingCapabilities: ["session-messages"] };
      expect(f.live()).toMatchObject({
        reason,
        bridgeConnectionFailure: failure,
        status: "unsupported",
        sendEnabled: false,
        stopEnabled: false,
      });
      expect(await f.manage("bridge-status")).toMatchObject({
        connected: false,
        connectionError: reason,
        connectionCliVersion: cliVersion,
        connectionMissingCapabilities: ["session-messages"],
      });
      expect((await f.post("/v1/events", { events: [] })).status).toBe(409);
    },
  );
  it.each([
    [{}, undefined, 401],
    [{}, "0".repeat(64), 401],
    [{ bindingId: randomUUID() }, "correct", 401],
    [{ nativeId: randomUUID() }, "correct", 409],
    [{ cwd: "/synthetic/other-workspace" }, "correct", 409],
  ] as const)(
    "rejects unauthenticated or mismatched reconnect failure %j",
    async (fields, token, status) => {
      const f = await fixture();
      await f.events({ type: "invalidated", reason: "synthetic-offline", revision: 1 });
      expect(
        await f.http(
          "/v1/reconnect",
          { ...f.reconnectFailure, ...fields },
          token === "correct" ? f.connection.token : token,
        ),
      ).toMatchObject({ status });
      expect(f.live()).toHaveProperty("bridgeConnectionFailure", null);
      expect(await f.manage("bridge-status")).not.toHaveProperty(
        "connectionError",
        expect.any(String),
      );
    },
  );
  it.each(["revoked", "invalid-source"] as const)(
    "rejects reconnect failure for %s bindings",
    async (state) => {
      const f = await fixture();
      await f.events({ type: "invalidated", reason: "synthetic-offline", revision: 1 });
      if (state === "revoked") await f.manage("bridge-disconnect");
      else f.invalidate();
      expect(await f.http("/v1/reconnect", f.reconnectFailure, f.connection.token)).toMatchObject({
        status: state === "revoked" ? 410 : 409,
      });
      expect(f.live()).toHaveProperty("bridgeConnectionFailure", null);
      if (state === "invalid-source")
        expect(f.live().reason).toBe("claude-bridge-session-unavailable");
    },
  );
  it.each([
    { pluginVersion: "0.1.0" },
    { pluginVersion: "0.9.0" },
    // Authorization travels in the header; a field this Runtime does not know is dropped.
    { token: "untrusted-extra-field" },
  ])("takes a reconnect failure from a plugin of another release %j", async (fields) => {
    const f = await fixture();
    await f.events({ type: "invalidated", reason: "synthetic-offline", revision: 1 });
    expect(
      await f.http("/v1/reconnect", { ...f.reconnectFailure, ...fields }, f.connection.token),
    ).toEqual({ status: 200, body: { reported: true } });
    expect(f.live()).toMatchObject({
      bridgeConnectionFailure: { reason: "bridge-capabilities-missing" },
    });
  });
  it.each([
    { protocol: 2 },
    { pluginVersion: "latest" },
    { instanceId: "not-a-uuid" },
    { cliVersion: "2.1.307-beta" },
    { missingCapabilities: ["private-unknown-capability"] },
    { connectionError: "native-identity-changed" },
  ])("rejects malformed reconnect failure reports %j", async (fields) => {
    const f = await fixture();
    await f.events({ type: "invalidated", reason: "synthetic-offline", revision: 1 });
    expect(
      await f.http("/v1/reconnect", { ...f.reconnectFailure, ...fields }, f.connection.token),
    ).toMatchObject({ status: 409 });
    expect(f.live()).toHaveProperty("bridgeConnectionFailure", null);
  });
  it("ignores late reconnect failures while a current lease or manual connection code owns the session", async () => {
    const f = await fixture();
    expect(await f.http("/v1/reconnect", f.reconnectFailure, f.connection.token)).toEqual({
      status: 200,
      body: { reported: false },
    });
    expect(f.live().connectionGeneration).toBe(f.connection.leaseId);
    expect(f.live()).toHaveProperty("bridgeConnectionFailure", null);
    expect((await f.post("/v1/events", { events: [] })).status).toBe(200);
    await f.events({ type: "invalidated", reason: "synthetic-offline", revision: 1 });
    const prepared = (await f.manage("bridge-challenge")) as { challenge: string };
    expect(await f.http("/v1/reconnect", f.reconnectFailure, f.connection.token)).toEqual({
      status: 200,
      body: { reported: false },
    });
    expect(await f.manage("bridge-status")).not.toHaveProperty(
      "connectionError",
      expect.any(String),
    );
    const ticket = JSON.parse(Buffer.from(prepared.challenge, "base64url").toString());
    expect((await f.http("/v1/pair", { ...f.hello, ticket: ticket.ticket })).status).toBe(200);
    expect(await f.http("/v1/reconnect", f.reconnectFailure, f.connection.token)).toMatchObject({
      status: 401,
    });
    expect(f.live()).toHaveProperty("bridgeConnectionFailure", null);
  });
  it.each(["pair", "reconnect"] as const)(
    "clears authenticated failure feedback after successful %s",
    async (operation) => {
      const f = await fixture();
      await f.events({ type: "invalidated", reason: "synthetic-offline", revision: 1 });
      expect((await f.http("/v1/reconnect", f.reconnectFailure, f.connection.token)).body).toEqual({
        reported: true,
      });
      if (operation === "reconnect") await f.reconnect();
      else {
        const prepared = (await f.manage("bridge-challenge")) as { challenge: string };
        const ticket = JSON.parse(Buffer.from(prepared.challenge, "base64url").toString());
        expect((await f.http("/v1/pair", { ...f.hello, ticket: ticket.ticket })).status).toBe(200);
      }
      expect(f.live()).toHaveProperty("bridgeConnectionFailure", null);
      expect(await f.manage("bridge-status")).not.toHaveProperty(
        "connectionError",
        expect.any(String),
      );
    },
  );
  it("keeps repeated authenticated reconnect failure reports idempotent", async () => {
    const f = await fixture();
    await f.events({ type: "invalidated", reason: "synthetic-offline", revision: 1 });
    const report = () => f.http("/v1/reconnect", f.reconnectFailure, f.connection.token);
    expect((await report()).body).toEqual({ reported: true });
    const revision = f.live().revision;
    const publications = f.publish.mock.calls.length;
    expect((await report()).body).toEqual({ reported: true });
    expect(f.live().revision).toBe(revision);
    expect(f.publish).toHaveBeenCalledTimes(publications);
  });
  it("keeps binding feedback when an unrelated challenge cleans up an expired code", async () => {
    const f = await fixture();
    await f.events({ type: "invalidated", reason: "synthetic-offline", revision: 1 });
    const prepared = (await f.manage("bridge-challenge")) as { expiresAt: string };
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(prepared.expiresAt) + 300_001);
    expect((await f.http("/v1/reconnect", f.reconnectFailure, f.connection.token)).body).toEqual({
      reported: true,
    });
    vi.spyOn(f.options, "target").mockResolvedValue({ ...f.target, sessionId: "other-session" });
    await f.bridge.management({
      operation: "bridge-challenge",
      sessionId: "other-session",
      deviceId: "agentkib-local-owner",
    });
    expect(f.live()).toMatchObject({
      bridgeConnectionFailure: { reason: "bridge-capabilities-missing" },
    });
  });
  it("keeps an old receipt separate from reconnect feedback and hides feedback for invalid sources", async () => {
    const f = await fixture();
    const input = f.control();
    const pending = f.bridge.request(input);
    expect((await f.poll()).body.commands).toHaveLength(1);
    await f.events({ type: "invalidated", reason: "synthetic-offline", revision: 1 });
    expect(await pending).toMatchObject({ controlOutcome: "unknown" });
    expect((await f.http("/v1/reconnect", f.reconnectFailure, f.connection.token)).body).toEqual({
      reported: true,
    });
    expect(f.live()).toMatchObject({
      reason: "bridge-capabilities-missing",
      status: "unsupported",
      sendEnabled: false,
      stopEnabled: false,
    });
    expect(await f.bridge.request(input)).toMatchObject({ controlOutcome: "unknown" });
    expect(await f.poll()).toMatchObject({ status: 409, body: { error: "bridge-lease-expired" } });
    f.invalidate();
    expect(f.live()).toMatchObject({
      reason: "claude-bridge-session-unavailable",
      bridgeConnectionFailure: null,
      sendEnabled: false,
      stopEnabled: false,
    });
  });
  it("reports expired connection codes to the desktop and clears the failure for a new code", async () => {
    const f = await fixture();
    await f.manage("bridge-disconnect");
    const prepared = (await f.manage("bridge-challenge")) as {
      challenge: string;
      expiresAt: string;
    };
    const ticket = JSON.parse(Buffer.from(prepared.challenge, "base64url").toString());
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(prepared.expiresAt) + 1);
    expect(await f.http("/v1/pair", { ...f.hello, ticket: ticket.ticket })).toMatchObject({
      status: 409,
      body: { error: "expired-bridge-challenge" },
    });
    expect(await f.manage("bridge-status")).toMatchObject({
      connectionError: "expired-bridge-challenge",
      connected: false,
    });
    await f.manage("bridge-challenge");
    expect(await f.manage("bridge-status")).not.toHaveProperty(
      "connectionError",
      expect.any(String),
    );
  });
  it.each(["replaced", "revoked", "paired"] as const)(
    "ignores a pending pair failure after its connection code was %s",
    async (transition) => {
      const f = await fixture();
      await f.manage("bridge-disconnect");
      const prepared = (await f.manage("bridge-challenge")) as { challenge: string };
      const ticket = JSON.parse(Buffer.from(prepared.challenge, "base64url").toString());
      const target = f.options.target;
      let entered!: () => void;
      let resume!: () => void;
      const paused = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let held = false;
      vi.spyOn(f.options, "target").mockImplementation(async (id, nativeId) => {
        if (nativeId && !held) {
          held = true;
          entered();
          await paused;
        }
        return target(id, nativeId);
      });
      const previousPair = f.http("/v1/pair", { ...f.hello, ticket: ticket.ticket });
      await started;
      try {
        if (transition === "revoked") await f.manage("bridge-disconnect");
        else {
          const next = (await f.manage("bridge-challenge")) as { challenge: string };
          if (transition === "paired") {
            const current = JSON.parse(Buffer.from(next.challenge, "base64url").toString());
            expect((await f.http("/v1/pair", { ...f.hello, ticket: current.ticket })).status).toBe(
              200,
            );
          }
        }
      } finally {
        resume();
      }
      expect(await previousPair).toMatchObject({
        status: 409,
        body: { error: "invalid-bridge-challenge" },
      });
      expect(await f.manage("bridge-status")).not.toHaveProperty(
        "connectionError",
        expect.any(String),
      );
    },
  );
  it.each([
    [{ cliVersion: "2.1.300" }, "bridge-cli-too-old"],
    [{ cwd: "/another/workspace" }, "bridge-identity-mismatch"],
  ])(
    "explains failed identity validation without granting a connection",
    async (fields, reason) => {
      const f = await fixture();
      await f.manage("bridge-disconnect");
      const prepared = (await f.manage("bridge-challenge")) as { challenge: string };
      const ticket = JSON.parse(Buffer.from(prepared.challenge, "base64url").toString());
      expect(
        await f.http("/v1/pair", { ...f.hello, ...fields, ticket: ticket.ticket }),
      ).toMatchObject({ status: 409, body: { error: reason } });
      expect(await f.manage("bridge-status")).toMatchObject({
        connected: false,
        connectionError: reason,
      });
      expect((await f.http("/v1/pair", { ...f.hello, ticket: ticket.ticket })).status).toBe(200);
      expect(await f.manage("bridge-status")).not.toHaveProperty(
        "connectionError",
        expect.any(String),
      );
    },
  );
  it("accepts only bounded native failure reports possessing a current connection code", async () => {
    const f = await fixture();
    await f.manage("bridge-disconnect");
    const prepared = (await f.manage("bridge-challenge")) as { challenge: string };
    const ticket = JSON.parse(Buffer.from(prepared.challenge, "base64url").toString());
    expect(
      await f.http("/v1/pair", {
        ticket: "a".repeat(64),
        connectionError: "bridge-version-mismatch",
      }),
    ).toMatchObject({ status: 409 });
    expect(await f.manage("bridge-status")).not.toHaveProperty(
      "connectionError",
      expect.any(String),
    );
    expect(
      await f.http("/v1/pair", {
        ticket: ticket.ticket,
        connectionError: "bridge-version-mismatch",
      }),
    ).toMatchObject({ status: 409 });
    expect(await f.manage("bridge-status")).toMatchObject({
      connected: false,
      connectionError: "bridge-plugin-update-required",
    });
    await f.manage("bridge-disconnect");
    expect(await f.manage("bridge-status")).not.toHaveProperty(
      "connectionError",
      expect.any(String),
    );
  });
  it("disconnect also revokes unused reconnect challenges and old credentials", async () => {
    const f = await fixture();
    const challenge = (await f.manage("bridge-challenge")) as { challenge: string };
    const ticket = JSON.parse(Buffer.from(challenge.challenge, "base64url").toString());
    await f.manage("bridge-disconnect");
    expect((await f.http("/v1/pair", { ...f.hello, ticket: ticket.ticket })).status).toBe(409);
    expect(
      (
        await f.http(
          "/v1/reconnect",
          { ...f.hello, bindingId: f.connection.bindingId },
          f.connection.token,
        )
      ).status,
    ).toBe(410);
    expect(existsSync(f.connection.credentialPath)).toBe(false);
  });
  it("rejects wrong token, lease and per-request identity", async () => {
    const f = await fixture();
    for (const fields of [
      { leaseId: randomUUID() },
      { cwd: f.root },
      { nativeId: randomUUID() },
      { instanceId: randomUUID() },
    ])
      expect((await f.post("/v1/events", { ...fields, events: [] })).status).toBe(410);
    expect(
      (
        await f.http(
          "/v1/reconnect",
          { ...f.hello, bindingId: f.connection.bindingId },
          "0".repeat(64),
        )
      ).status,
    ).toBe(401);
  });
  it.each(["revision-conflict", "other-rejection", "not-polled"] as const)(
    "traces a bridge refusal without logging the command (%s)",
    async (reason) => {
      const offeredToTerminal = reason !== "not-polled";
      const f = await fixture(offeredToTerminal ? 1_000 : 100);
      const diagnostics = startLocalRuntimeDiagnostics(f.options.dataDir);
      const input = f.control("send", { text: "private bridge trace fixture" });
      try {
        const result = f.bridge.request(input);
        if (offeredToTerminal) {
          const [command] = (await f.poll()).body.commands;
          expect(command.requestId).toBe(input.requestId);
          await f.post("/v1/results", {
            commandId: command.commandId,
            status: "rejected",
            ...(reason === "revision-conflict" && { reason }),
            revision: 1,
          });
        }
        expect(await result).toMatchObject({ controlOutcome: "not-dispatched" });
        expect((await f.poll()).body.commands).toEqual([]);
      } finally {
        await diagnostics.close();
      }
      const trace = readFileSync(localRuntimeTracePaths(f.options.dataDir)[0]!, "utf8");
      expect(trace).not.toContain(input.requestId);
      expect(trace).not.toContain(input.text);
      const offers = trace
        .trim()
        .split("\n")
        .map((line) => parseLocalRuntimeTraceRow(JSON.parse(line)))
        .filter((event) => event?.kind === "control-delivery");
      const offered = controlDeliveryTrace(input.requestId, {
        stage: "bridge",
        operation: "send",
        state: "offered",
      });
      expect(offers).toEqual([
        ...(offeredToTerminal ? [{ v: 1, at: expect.any(Number), ...offered }] : []),
        {
          v: 1,
          at: expect.any(Number),
          ...offered,
          state: "not-dispatched",
          ...(reason === "revision-conflict" && { revisionChanged: true }),
        },
      ]);
    },
  );
  it("dispatches at most once and returns an identical persistent receipt", async () => {
    const f = await fixture();
    const input = f.control();
    const result = f.bridge.request(input);
    const command = (await f.poll()).body.commands[0];
    expect(command).toMatchObject({ kind: "send", requestId: input.requestId, text: input.text });
    expect((await f.poll()).body.commands).toEqual([]);
    const turnId = randomUUID();
    await f.events({ type: "turn-start", turnId, revision: 1 });
    await f.post("/v1/results", {
      commandId: command.commandId,
      status: "accepted",
      revision: 1,
      turnId,
    });
    const accepted = await result;
    expect(accepted).toMatchObject({ accepted: true, completed: false });
    expect(await f.bridge.request(input)).toEqual(accepted);
    expect((await f.poll()).body.commands).toEqual([]);
    await expect(f.bridge.request({ ...input, text: "different" })).rejects.toThrow(
      "request-id-reused",
    );
    await f.events({ type: "turn-complete", turnId, revision: 2, text: "reply", aborted: false });
    const invalidation = f.publish.mock.calls.find(([, type]) => type === "invalidate")!;
    const base = {
      protocolVersion: 2 as const,
      sessionId: f.target.sessionId,
      subscriptionId: "subscription",
      runtimeBootId: f.options.bootId,
      epoch: "epoch",
      cursor: "cursor",
    };
    const baseline = reduceSessionStreamEvent(createConversationState(f.target.sessionId), {
      ...base,
      seq: 0,
      type: "snapshot",
      payload: { live: f.live(), items: [] },
    });
    const state = reduceSessionStreamEvent(baseline, {
      ...base,
      seq: 1,
      type: "invalidate",
      payload: invalidation[2],
    });
    expect(state.invalidatedDomains).toEqual(["history", "catalog", "receipts"]);
    expect(
      f.bridge.receipt(
        readControlReceipt(f.options.dataDir, {
          requestId: input.requestId,
          deviceId: input.deviceId,
        }),
      ),
    ).toMatchObject({ status: "accepted", completionObserved: true });
    expect(f.live().sendEnabled).toBe(true);
  });
  it("handles completion before the send acknowledgement", async () => {
    const f = await fixture();
    const result = f.bridge.request(f.control());
    const command = (await f.poll()).body.commands[0],
      turnId = randomUUID();
    await f.events(
      { type: "turn-start", turnId, revision: 1 },
      { type: "turn-complete", turnId, revision: 2, text: "reply", aborted: false },
    );
    await f.post("/v1/results", {
      commandId: command.commandId,
      status: "accepted",
      revision: 2,
      turnId,
    });
    expect(await result).toMatchObject({ accepted: true, completed: true });
    expect(f.live().sendEnabled).toBe(true);
  });
  it("opens a supported idle terminal's chooser without a turn or an unverified model change", async () => {
    const f = await fixture();
    const settings = () =>
      f.bridge.request({ operation: "settings-state", sessionId: f.target.sessionId });
    expect(f.live().modelPickerEnabled).toBe(false);
    await expect(f.bridge.request(f.control("open-model-picker"))).rejects.toThrow(
      "operation-unavailable",
    );
    const snapshot = {
      ...f.snapshot,
      model: "claude-sonnet",
      capabilities: { ...f.snapshot.capabilities, modelPicker: true },
    };
    await f.events({ type: "snapshot", snapshot });
    const input = f.control("open-model-picker");
    expect(f.live().modelPickerEnabled).toBe(true);
    await expect(f.bridge.request({ ...input, text: "claude-haiku" })).rejects.toThrow(
      "invalid-managed-control",
    );
    const opened = f.bridge.request(input);
    const [command] = (await f.poll()).body.commands;
    expect(command).toEqual({
      commandId: expect.any(String),
      kind: "open-model-picker",
      expectedRevision: snapshot.revision,
    });
    await f.post("/v1/results", {
      commandId: command.commandId,
      status: "accepted",
      revision: snapshot.revision,
    });
    const receipt = await opened;
    expect(receipt).toMatchObject({ controlOutcome: "accepted", completed: false });
    expect(await f.bridge.request(input)).toEqual(receipt);
    expect((await f.poll()).body.commands).toEqual([]);
    expect(await settings()).toMatchObject({ current: { model: "claude-sonnet" } });
    await f.events({ type: "snapshot", snapshot: { ...snapshot, model: "claude-haiku" } });
    expect(await settings()).toMatchObject({ current: { model: "claude-haiku" } });
    await f.events({
      type: "snapshot",
      snapshot: { ...snapshot, status: "waiting", waiting: "permission" },
    });
    expect(f.live().modelPickerEnabled).toBe(false);
    await expect(f.bridge.request(f.control("open-model-picker"))).rejects.toThrow(
      "operation-unavailable",
    );
    expect((await f.poll()).body.commands).toEqual([]);
  });
  it("keeps a lost chooser receipt independent and accepts its late acknowledgement during a send", async () => {
    const f = await fixture(200);
    const snapshot = {
      ...f.snapshot,
      capabilities: { ...f.snapshot.capabilities, modelPicker: true },
    };
    await f.events({ type: "snapshot", snapshot });
    const input = f.control("open-model-picker");
    const first = f.bridge.request(input);
    const [picker] = (await f.poll()).body.commands;
    expect(await first).toMatchObject({ controlOutcome: "unknown" });
    expect(f.live()).toMatchObject({
      status: "idle",
      sendEnabled: true,
      modelPickerEnabled: true,
    });
    expect(await f.bridge.request(input)).toMatchObject({ controlOutcome: "unknown" });
    expect((await f.poll()).body.commands).toEqual([]);
    const send = f.bridge.request(f.control());
    const [message] = (await f.poll()).body.commands;
    await f.post("/v1/results", { commandId: picker.commandId, status: "accepted", revision: 0 });
    expect(await f.bridge.request(input)).toMatchObject({ accepted: true, completed: false });
    expect(f.live().modelPickerEnabled).toBe(false);
    await f.post("/v1/results", { commandId: message.commandId, status: "rejected", revision: 0 });
    expect(await send).toMatchObject({ controlOutcome: "not-dispatched" });
    expect(f.live().modelPickerEnabled).toBe(true);
    await f.events({
      type: "snapshot",
      snapshot: { ...snapshot, revision: 2, modelPickerOpen: true },
    });
    expect(f.live().modelPickerEnabled).toBe(false);
    await expect(f.bridge.request(f.control("open-model-picker"))).rejects.toThrow(
      "operation-unavailable",
    );
    expect((await f.poll()).body.commands).toEqual([]);
  });
  it("rejects a concurrent second send without queueing", async () => {
    const f = await fixture();
    const first = f.bridge.request(f.control());
    await expect(f.bridge.request(f.control())).rejects.toThrow("session-busy");
    await f.manage("bridge-disconnect");
    expect(await first).toMatchObject({ controlOutcome: "not-dispatched" });
  });
  it("fences a stopped Lead's bridge command before handing it to the plugin", async () => {
    const f = await fixture();
    const leadId = randomUUID();
    const laneId = randomUUID();
    const registry = new LeadRegistry(f.options.dataDir, f.options.bootId);
    registry.create({
      sessionId: leadId,
      deviceId: "browser-a",
      createdAt: new Date().toISOString(),
      paused: false,
      reason: null,
      scope: { workspaceIds: [f.target.workspaceId], policies: [], maxLanes: 2, maxAutoTurns: 5 },
    });
    registry.registerWorkers(
      leadId,
      () => [
        {
          id: laneId,
          name: "worker-1",
          sessionId: f.target.sessionId,
          agent: "claude-code",
          workspaceId: f.target.workspaceId,
          policyId: null,
          title: null,
          createdAt: new Date().toISOString(),
          reportedTurns: [],
          lastReport: null,
        },
      ],
      null,
    );
    const pause = (paused: boolean) =>
      registry.update(leadId, (lead) => {
        lead.paused = paused;
        lead.reason = paused ? "user-paused" : null;
      });
    const input = f.control();
    registry.rememberWorkerTask(leadId, laneId, input.requestId);
    const delegated = claudeWorkerControlInput(input);
    const pending = f.bridge.request(delegated);
    await expect(f.bridge.request(f.control())).rejects.toThrow("session-busy");
    pause(true);
    expect((await f.poll()).body.commands).toEqual([]);
    const refused = { controlOutcome: "not-dispatched", reason: "delegation-paused" };
    expect(await pending).toMatchObject(refused);
    expect(await f.bridge.request(delegated)).toMatchObject(refused);

    const personal = f.bridge.request(f.control());
    const [command] = (await f.poll()).body.commands;
    await f.post("/v1/results", { commandId: command.commandId, status: "rejected", revision: 0 });
    expect(await personal).toMatchObject({ controlOutcome: "not-dispatched" });

    pause(false);
    const next = f.control();
    registry.rememberWorkerTask(leadId, laneId, next.requestId);
    const offered = f.bridge.request(claudeWorkerControlInput(next));
    const [sent] = (await f.poll()).body.commands;
    pause(true);
    const turnId = randomUUID();
    await f.events({ type: "turn-start", turnId, revision: 1 });
    expect(
      (
        await f.post("/v1/results", {
          commandId: sent.commandId,
          status: "accepted",
          revision: 1,
          turnId,
        })
      ).status,
    ).toBe(200);
    expect(await offered).toMatchObject({ controlOutcome: "accepted" });
  });
  it("keeps the original receipt unknown across restart and admits independent input when idle", async () => {
    const f = await fixture();
    const input = f.control();
    const first = f.bridge.request(input);
    expect((await f.poll()).body.commands).toHaveLength(1);
    await f.restart();
    expect(await first).toMatchObject({ controlOutcome: "unknown" });
    expect(await f.manage("bridge-status")).toMatchObject({ connected: false, hasBinding: true });
    await expect(f.manage("bridge-challenge")).rejects.toThrow("control-outcome-unconfirmed");
    await f.events({ type: "snapshot", snapshot: f.snapshot });
    expect(f.live()).toMatchObject({ status: "idle", sendEnabled: true });
    expect(await f.bridge.request(input)).toMatchObject({ controlOutcome: "unknown" });
    expect((await f.poll()).body.commands).toEqual([]);
    const next = f.control("send", { text: "independent input after restart" });
    const second = f.bridge.request(next);
    const [command] = (await f.poll()).body.commands;
    expect(command).toMatchObject({ kind: "send", requestId: next.requestId, text: next.text });
    await f.post("/v1/results", { commandId: command.commandId, status: "rejected", revision: 1 });
    expect(await second).toMatchObject({ controlOutcome: "not-dispatched" });
    expect(await f.bridge.request(input)).toMatchObject({ controlOutcome: "unknown" });
    expect((await f.poll()).body.commands).toEqual([]);
  });
  it("preserves accepted delivery without claiming completion across restart", async () => {
    const f = await fixture();
    const input = f.control();
    const first = f.bridge.request(input);
    const command = (await f.poll()).body.commands[0],
      turnId = randomUUID();
    await f.events({ type: "turn-start", turnId, revision: 1 });
    await f.post("/v1/results", {
      commandId: command.commandId,
      status: "accepted",
      revision: 1,
      turnId,
    });
    const accepted = await first;
    expect(accepted).toMatchObject({ controlOutcome: "accepted", completed: false });
    await f.restart();
    await f.events({ type: "snapshot", snapshot: f.snapshot });
    expect(f.live()).toMatchObject({ status: "idle", sendEnabled: true });
    expect(await f.bridge.request(input)).toEqual(accepted);
    expect((await f.poll()).body.commands).toEqual([]);
  });
  it("times out before dispatch without claiming that a native action ran", async () => {
    const f = await fixture(30);
    const input = f.control();
    expect(await f.bridge.request(input)).toMatchObject({ controlOutcome: "not-dispatched" });
    expect(f.live().sendEnabled).toBe(true);
    expect((await f.poll()).body.commands).toEqual([]);
  });
  it.each([false, true])(
    "recovers a matching late acknowledgement without replay (restart: %s)",
    async (restart) => {
      const f = await fixture(30);
      const input = f.control();
      const first = f.bridge.request(input);
      const command = (await f.poll()).body.commands[0];
      expect(await first).toMatchObject({ controlOutcome: "unknown" });
      const turnId = randomUUID();
      await f.events(
        { type: "turn-start", turnId, revision: 1 },
        { type: "turn-complete", turnId, revision: 2, text: "reply", aborted: false },
      );
      if (restart) {
        await f.restart();
        await f.events({ type: "snapshot", snapshot: { ...f.snapshot, revision: 2 } });
        expect(await f.bridge.request(input)).toMatchObject({ controlOutcome: "unknown" });
        expect((await f.poll()).body.commands).toEqual([]);
      }
      await f.post("/v1/results", {
        commandId: command.commandId,
        status: "accepted",
        revision: 2,
        turnId,
      });
      expect(await f.bridge.request(input)).toMatchObject({ accepted: true, completed: true });
      expect(f.live().sendEnabled).toBe(true);
    },
  );
  it("forwards the native completion time to the Worker observer", async () => {
    const f = await fixture();
    const turnId = randomUUID();
    const endedAt = Date.now() - 1_000;
    const startedAt = endedAt - 4_000;
    const turnEnded = vi.fn();
    f.bridge.observeWorkers({
      ...workerObserver(() => undefined),
      isWorker: () => true,
      turnEnded,
    });
    const response = await f.events(
      { type: "turn-start", turnId, revision: 1 },
      {
        type: "turn-complete",
        turnId,
        revision: 2,
        text: "Done.",
        aborted: false,
        startedAt,
        occurredAt: endedAt,
      },
    );
    expect(response.status).toBe(200);
    expect(turnEnded).toHaveBeenCalledExactlyOnceWith(
      f.target.sessionId,
      turnId,
      "completed",
      4_000,
      undefined,
      "Done.",
      endedAt,
    );
  });

  it.each([
    "positioned-live-result",
    "different-native-prompt",
    "history-first",
    "lead-stopped",
  ] as const)(
    "delivers a time-paired Claude Worker result once across restart (%s)",
    async (variant) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      cleanups.push(async () => {
        vi.useRealTimers();
      });
      const now = Date.now();
      const startedAt = now + 1_000;
      const endedAt = now + 5_000;
      const f = await fixture(1000, undefined, undefined, undefined, "0.5.21");
      const { sessionId: worker, nativeId, workspaceId, workspace } = f.target;
      const lead = "report-identity-project-agent";
      const home = path.join(f.root, ".claude");
      const transcript = path.join(workspace, "native-session.jsonl");
      const bridgeTurn = randomUUID();
      const prompt = variant === "positioned-live-result" ? bridgeTurn : randomUUID();
      const replyId = randomUUID();
      const markerId = randomUUID();
      const historyTurn = `claude-history:${markerId}`;
      const reply = "One native Worker result";
      const key = conversationReadKey("claude-code", home, nativeId);
      const ledger = new ReadStateLedger(f.options.dataDir);
      Object.assign(f.options, {
        completed: (
          _target: unknown,
          turnId: string,
          aborted: boolean,
          timing: {
            occurredAt: number;
            startedAt: number;
          },
        ) => {
          ledger.record(
            key,
            {
              id: `turn:${turnId}`,
              turnId,
              itemId: null,
              outcome: aborted ? "cancelled" : "ended",
              completedAt: new Date(timing.occurredAt).toISOString(),
            },
            false,
            new Date(timing.startedAt).toISOString(),
          );
        },
      });

      const delivered = vi.fn<OrchestrationService["sendReport"]>().mockReturnValue(false);
      const open = (boot: string) => {
        const reader = new ClaudeManagedReadOwner(
          {} as BackendStore,
          {
            verifiedClaudeReadSource: () => ({ nativeId, transcript }),
          } as unknown as SessionReaders,
          {} as Commands,
          f.options.dataDir,
          { HOME: f.root },
          boot,
        );
        cleanups.push(() => reader.shutdown());
        const service = new OrchestrationService(
          f.options.dataDir,
          boot,
          {
            control: (input) => f.bridge.request(input),
            live: async () => f.live(),
            events: async () => [{ id: replyId, kind: "agent-message", content: reply }],
            session: (id) =>
              id === worker || id === lead
                ? { agent: "claude-code", workspaceId, title: null }
                : null,
            managed: async () => true,
            workspaces: () => [{ id: workspaceId, name: "Fixture" }],
            endedTurns: (id) => reader.endedTurns(id),
          },
          (id) => id === lead,
          delivered,
        );
        cleanups.push(() => service.close());
        return service;
      };
      const before = open(f.options.bootId);
      const owner = { sessionId: lead, deviceId: "browser-a", workspaceId };
      before.designate(owner);
      await before.assignWorkers({ ...owner, workers: [worker] });
      if (variant === "lead-stopped") before.laneControlled(lead, "stop", true);
      let reported: Promise<void> | undefined;
      const observe = (service: OrchestrationService) =>
        f.bridge.observeWorkers({
          ...workerObserver(() => service),
          turnEnded: (...args) => {
            reported = service.laneTurnEnded(...args);
          },
        });

      const rows = [
        {
          type: "user",
          uuid: prompt,
          timestamp: new Date(startedAt).toISOString(),
          message: { role: "user", content: "Inspect this change" },
        },
        {
          type: "assistant",
          uuid: replyId,
          parentUuid: prompt,
          timestamp: new Date(endedAt - 2).toISOString(),
          message: {
            role: "assistant",
            content: [{ type: "text", text: reply }],
            stop_reason: "end_turn",
          },
        },
        {
          type: "system",
          subtype: "turn_duration",
          uuid: markerId,
          parentUuid: replyId,
          timestamp: new Date(endedAt + 1).toISOString(),
          durationMs: endedAt - startedAt,
        },
      ];
      writeFileSync(
        transcript,
        rows
          .map((row) =>
            JSON.stringify({ ...row, sessionId: nativeId, cwd: workspace, entrypoint: "cli" }),
          )
          .join("\n") + "\n",
      );
      const complete = async () => {
        expect(
          (
            await f.events(
              { type: "turn-start", turnId: bridgeTurn, revision: 1, occurredAt: startedAt },
              {
                type: "turn-complete",
                turnId: bridgeTurn,
                revision: 2,
                text: reply,
                aborted: false,
                startedAt,
                occurredAt: endedAt,
              },
            )
          ).status,
        ).toBe(200);
        expect(reported).toBeDefined();
        await reported;
      };
      if (variant !== "history-first") {
        vi.setSystemTime(endedAt);
        observe(before);
        await complete();
        expect(delivered).toHaveBeenCalledTimes(variant === "lead-stopped" ? 0 : 1);
      }

      expect(observeReadHistory(ledger, key, "claude-code", transcript).complete).toBe(true);
      await before.close();
      await f.restart(true, randomUUID());
      expect(
        (
          await f.events({
            type: "snapshot",
            snapshot: {
              ...f.snapshot,
              revision: variant === "history-first" ? 0 : 2,
            },
          })
        ).status,
      ).toBe(200);
      const after = open(f.options.bootId);
      vi.setSystemTime(endedAt + 20_000);
      await after.catchUp();
      if (variant === "history-first") {
        expect(delivered).toHaveBeenCalledOnce();
        observe(after);
        await complete();
        expect(delivered).toHaveBeenCalledOnce();
        await after.catchUp(endedAt + 40_000);
      }
      if (variant === "lead-stopped") {
        expect(delivered).not.toHaveBeenCalled();
        after.resume(lead, owner.deviceId);
        await expect.poll(() => delivered.mock.calls.length).toBe(1);
        await after.catchUp(endedAt + 40_000);
      }
      expect(delivered).toHaveBeenCalledOnce();
      expect(delivered.mock.calls[0]?.[2]).toContain(reply);
      const persisted = new LeadRegistry(f.options.dataDir, f.options.bootId);
      const savedLead = persisted.get(lead)!;
      const lane = savedLead.lanes[0]!;
      const firstReported = variant === "history-first" ? historyTurn : bridgeTurn;
      expect(persisted.reportedKeys(savedLead, lane, [bridgeTurn, historyTurn])).toEqual(
        new Set([firstReported]),
      );
      expect(
        persisted.workerHistoryTurnIds(lead, lane, [
          { turnId: firstReported, outcome: "completed", startedAt: null, endedAt: null },
        ]),
      ).toEqual(new Set(variant === "history-first" ? [firstReported, prompt] : [firstReported]));
    },
  );

  it("binds a late send to the original task and report without replacing the newer title", async () => {
    const f = await fixture(30);
    const worker = f.target.sessionId;
    const workspaceId = f.target.workspaceId;
    const lead = "late-task-project-agent";
    const deliveredId = randomUUID();
    const deliveries: Array<{ id: string; text: string }> = [];
    const service = new OrchestrationService(
      f.options.dataDir,
      f.options.bootId,
      {
        control: (request) => f.bridge.request(request),
        live: async () => f.live(),
        events: async () => [],
        session: (id) =>
          id === worker || id === lead
            ? { agent: "claude-code", workspaceId, title: "Fixture" }
            : null,
        managed: async () => true,
        workspaces: () => [{ id: workspaceId, name: "Fixture" }],
      },
      (id) => id === lead,
      (_session, _device, text, _canSend, id) => {
        deliveries.push({ id: id!, text });
        bindWorkerReportMessage(
          f.options.dataDir,
          lead,
          { type: "request", id: deliveredId },
          [id!],
          text,
        );
        return false;
      },
    );
    cleanups.push(() => service.close());
    service.designate({ sessionId: lead, deviceId: "browser-a", workspaceId });
    await service.assignWorkers({
      sessionId: lead,
      deviceId: "browser-a",
      workspaceId,
      workers: [worker],
    });
    const laneId = service.status(lead)!.lanes[0]!.id;
    let reportReady: Promise<void> | undefined;
    const observer = {
      ...workerObserver(() => service),
      turnEnded: (...args: Parameters<OrchestrationService["laneTurnEnded"]>) => {
        reportReady = service.laneTurnEnded(...args);
      },
    };
    f.bridge.observeWorkers(observer);
    const original = f.control();
    service.registry.rememberWorkerTask(lead, laneId, original.requestId, "Task A");
    const first = f.bridge.request(original);
    const [command] = (await f.poll()).body.commands;
    expect(await first).toMatchObject({ controlOutcome: "unknown" });
    const turnId = randomUUID();
    const newerRequestId = randomUUID();
    const newerTurnId = randomUUID();
    service.registry.rememberWorkerTask(lead, laneId, newerRequestId, "Task B");
    expect(
      (
        await f.events(
          { type: "turn-start", turnId, revision: 1 },
          { type: "turn-complete", turnId, revision: 2, text: "done", aborted: false },
          { type: "turn-start", turnId: newerTurnId, revision: 3, taskRequestId: newerRequestId },
        )
      ).status,
    ).toBe(200);
    expect(reportReady).toBeDefined();
    await reportReady;
    expect(deliveries).toHaveLength(1);
    const report = {
      kind: "user-message",
      content: deliveries[0]!.text,
      worker_report_request_id: deliveredId,
    };
    const project = () => projectWorkerReports(f.options.dataDir, lead, report);
    expect(project()).toMatchObject({ worker_reports: { parts: [{ workerTurnId: turnId }] } });
    expect(project()).not.toMatchObject({
      worker_reports: { parts: [{ taskRequestIds: expect.any(Array) }] },
    });
    expect(service.status(lead)?.lanes[0]?.title).toBe("Task B");

    await f.restart();
    f.bridge.observeWorkers(observer);
    expect(
      (
        await f.events({
          type: "snapshot",
          snapshot: { ...f.snapshot, status: "running", currentTurnId: newerTurnId, revision: 3 },
        })
      ).status,
    ).toBe(200);
    const receipt = {
      commandId: command.commandId,
      status: "accepted",
      revision: 3,
      turnId,
    };
    expect((await f.post("/v1/results", receipt)).status).toBe(200);
    expect(await f.bridge.request(original)).toMatchObject({ accepted: true, completed: true });
    expect((await f.post("/v1/results", receipt)).status).toBe(200);
    expect((await f.poll()).body.commands).toEqual([]);
    const reopened = new LeadRegistry(f.options.dataDir, f.options.bootId);
    expect(reopened.get(lead)?.lanes[0]?.title).toBe("Task B");
    expect(reopened.workerTurnTaskSources(lead, laneId, turnId)).toEqual([
      { requestId: original.requestId, source: "worker-send" },
    ]);
    expect(reopened.workerTurnTaskSources(lead, laneId, newerTurnId)).toEqual([
      { requestId: newerRequestId, source: "worker-send" },
    ]);
    expect(project()).toMatchObject({
      content: report.content,
      worker_reports: {
        reportId: deliveries[0]!.id,
        parts: [{ workerTurnId: turnId, taskRequestIds: [original.requestId] }],
      },
    });
    expect(deliveries).toHaveLength(1);
  });
  it("requires the exact current turn to cancel and does not kill a host process", async () => {
    const f = await fixture();
    const turnId = randomUUID();
    await f.events({ type: "turn-start", turnId, revision: 1 });
    await expect(f.bridge.request(f.control("stop", { turnId: randomUUID() }))).rejects.toThrow(
      "stale-turn",
    );
    const result = f.bridge.request(f.control("stop"));
    const command = (await f.poll()).body.commands[0];
    expect(command).toMatchObject({ kind: "stop", turnId });
    await f.post("/v1/results", {
      commandId: command.commandId,
      status: "accepted",
      revision: 1,
      turnId,
    });
    expect(await result).toMatchObject({ accepted: true });
    await f.events({ type: "turn-complete", turnId, revision: 2, text: "", aborted: true });
    expect(f.live().status).toBe("idle");
  });
  it("persists an accepted stop completion without replacing its acknowledgement or dispatching again", async () => {
    const f = await fixture(),
      turnId = randomUUID();
    await f.events({ type: "turn-start", turnId, revision: 1 });
    const input = f.control("stop"),
      result = f.bridge.request(input);
    const command = (await f.poll()).body.commands[0];
    await f.post("/v1/results", {
      commandId: command.commandId,
      status: "accepted",
      revision: 1,
      turnId,
    });
    const accepted = await result;
    expect(accepted).toMatchObject({ accepted: true, completed: false });
    const receipt = () =>
      f.bridge.receipt(
        readControlReceipt(f.options.dataDir, {
          requestId: input.requestId,
          deviceId: input.deviceId,
        }),
      );
    const identity = () => {
      const database = openManagedLedger(f.options.dataDir)!;
      try {
        return database
          .prepare(
            "SELECT session_id,fingerprint,evidence,device_id,claim_version FROM managed_commands WHERE request_id=?",
          )
          .get(input.requestId);
      } finally {
        database.close();
      }
    };
    const originalIdentity = identity();
    expect(receipt()).toMatchObject({ status: "accepted", completionObserved: false });
    await f.events({ type: "turn-complete", turnId, revision: 2, text: "", aborted: true });
    expect(receipt()).toMatchObject({ status: "accepted", completionObserved: true });
    const completed = { ...accepted, completed: true, completionObserved: true };
    expect(await f.bridge.request(input)).toEqual(completed);
    await f.events({ type: "turn-complete", turnId, revision: 2, text: "", aborted: true });
    expect(await f.bridge.request(input)).toEqual(completed);
    expect(identity()).toEqual(originalIdentity);
    expect((await f.poll()).body.commands).toEqual([]);
    await f.restart();
    await f.events({ type: "snapshot", snapshot: { ...f.snapshot, revision: 2 } });
    expect(receipt()).toMatchObject({ status: "accepted", completionObserved: true });
    expect(await f.bridge.request(input)).toEqual(completed);
    expect((await f.poll()).body.commands).toEqual([]);
  });
  it("retains an aborted completion arriving before the stop acknowledgement", async () => {
    const f = await fixture(),
      turnId = randomUUID();
    await f.events({ type: "turn-start", turnId, revision: 1 });
    const input = f.control("stop"),
      result = f.bridge.request(input);
    const command = (await f.poll()).body.commands[0];
    await f.events({ type: "turn-complete", turnId, revision: 2, text: "", aborted: true });
    await f.post("/v1/results", {
      commandId: command.commandId,
      status: "accepted",
      revision: 2,
      turnId,
    });
    expect(await result).toMatchObject({ accepted: true, completed: true });
    expect(
      f.bridge.receipt(
        readControlReceipt(f.options.dataDir, {
          requestId: input.requestId,
          deviceId: input.deviceId,
        }),
      ),
    ).toMatchObject({ status: "accepted", completionObserved: true });
    expect((await f.poll()).body.commands).toEqual([]);
  });
  it.each(["before", "after"])(
    "does not treat a normal completion %s a stop acknowledgement as cancellation evidence",
    async (order) => {
      const f = await fixture(),
        turnId = randomUUID();
      await f.events({ type: "turn-start", turnId, revision: 1 });
      const input = f.control("stop"),
        result = f.bridge.request(input);
      const command = (await f.poll()).body.commands[0];
      const complete = () =>
        f.events({ type: "turn-complete", turnId, revision: 2, text: "done", aborted: false });
      if (order === "before") await complete();
      await f.post("/v1/results", {
        commandId: command.commandId,
        status: "accepted",
        revision: 2,
        turnId,
      });
      expect(await result).toMatchObject({ accepted: true, completed: false });
      if (order === "after") await complete();
      expect(
        f.bridge.receipt(
          readControlReceipt(f.options.dataDir, {
            requestId: input.requestId,
            deviceId: input.deviceId,
          }),
        ),
      ).toMatchObject({ status: "accepted", completionObserved: false });
      expect((await f.poll()).body.commands).toEqual([]);
    },
  );
  it("only completes a stop for the matching native identity and turn, including after restart", async () => {
    const f = await fixture(),
      turnId = randomUUID();
    await f.events({ type: "turn-start", turnId, revision: 1 });
    const input = f.control("stop"),
      result = f.bridge.request(input);
    const command = (await f.poll()).body.commands[0];
    expect(
      (
        await f.post("/v1/results", {
          commandId: command.commandId,
          status: "accepted",
          revision: 1,
          turnId: randomUUID(),
        })
      ).status,
    ).toBe(409);
    await f.post("/v1/results", {
      commandId: command.commandId,
      status: "accepted",
      revision: 1,
      turnId,
    });
    await result;
    const receipt = () =>
      f.bridge.receipt(
        readControlReceipt(f.options.dataDir, {
          requestId: input.requestId,
          deviceId: input.deviceId,
        }),
      );
    await f.events({
      type: "turn-complete",
      turnId: randomUUID(),
      revision: 2,
      text: "",
      aborted: true,
    });
    expect(
      (
        await f.post("/v1/events", {
          nativeId: randomUUID(),
          events: [
            {
              seq: 3,
              event: { type: "turn-complete", turnId, revision: 2, text: "", aborted: true },
            },
          ],
        })
      ).status,
    ).toBe(410);
    expect(receipt()).toMatchObject({ status: "accepted", completionObserved: false });
    await f.restart();
    await f.events({ type: "turn-complete", turnId, revision: 2, text: "", aborted: true });
    expect(receipt()).toMatchObject({ status: "accepted", completionObserved: true });
    expect((await f.poll()).body.commands).toEqual([]);
  });
  it("does not use a new binding's aborted turn to complete an earlier binding's stop", async () => {
    const f = await fixture(),
      turnId = randomUUID();
    await f.events({ type: "turn-start", turnId, revision: 1 });
    const input = f.control("stop"),
      result = f.bridge.request(input);
    const command = (await f.poll()).body.commands[0];
    await f.post("/v1/results", {
      commandId: command.commandId,
      status: "accepted",
      revision: 1,
      turnId,
    });
    await result;
    await f.manage("bridge-disconnect");
    const challenge = (await f.manage("bridge-challenge")) as { challenge: string };
    const ticket = JSON.parse(Buffer.from(challenge.challenge, "base64url").toString());
    const paired = await f.http("/v1/pair", { ...f.hello, ticket: ticket.ticket });
    expect(paired.status).toBe(200);
    expect(paired.body.bindingId).not.toBe(f.connection.bindingId);
    expect(
      (
        await f.http(
          "/v1/events",
          {
            nativeId: f.target.nativeId,
            cwd: f.target.workspace,
            instanceId: f.hello.instanceId,
            bindingId: paired.body.bindingId,
            leaseId: paired.body.leaseId,
            events: [
              {
                seq: 1,
                event: { type: "turn-complete", turnId, revision: 2, text: "", aborted: true },
              },
            ],
          },
          paired.body.token,
        )
      ).status,
    ).toBe(200);
    expect(
      f.bridge.receipt(
        readControlReceipt(f.options.dataDir, {
          requestId: input.requestId,
          deviceId: input.deviceId,
        }),
      ),
    ).toMatchObject({ status: "accepted", completionObserved: false });
  });
  it("preserves terminal permission and question ownership", async () => {
    const f = await fixture();
    for (const waiting of ["permission", "question"] as const) {
      await f.events({
        type: "snapshot",
        snapshot: { ...f.snapshot, revision: 1, status: "waiting", waiting },
      });
      expect(f.live().sendEnabled).toBe(false);
      const caps = f.bridge.capabilities(f.target.sessionId, true) as Record<string, any>;
      expect(caps.features.approve.available).toBe(false);
      expect(caps.features.answer.available).toBe(false);
      await expect(
        f.bridge.request({
          ...f.control(),
          operation: waiting === "permission" ? "approve" : "answer",
        }),
      ).rejects.toThrow("operation-unavailable");
    }
  });
  it("does not accept attachment blocks or enable controls for a read-only caller", async () => {
    const f = await fixture();
    await expect(
      f.bridge.request(f.control("send", { text: undefined, input: [{ type: "image" }] })),
    ).rejects.toThrow("invalid-text");
    expect(f.bridge.live(f.target.sessionId, false).sendEnabled).toBe(false);
    await expect(
      f.bridge.request(f.control("send", { experimentalEnabled: false })),
    ).rejects.toThrow("control-unavailable");
  });
  it("hides cached text after source invalidation and rejects queued control", async () => {
    const f = await fixture();
    await f.events({ type: "snapshot", snapshot: { ...f.snapshot, streamText: "private marker" } });
    const first = f.bridge.request(f.control());
    f.invalidate();
    expect(f.live()).toMatchObject({
      sendEnabled: false,
      streamText: "",
      reason: "claude-bridge-session-unavailable",
    });
    expect(await f.poll()).toMatchObject({
      status: 409,
      body: { error: "bridge-lease-expired" },
    });
    await f.bridge.close();
    expect(await first).toMatchObject({ controlOutcome: "not-dispatched" });
  });
  it("reconnects the same binding when a temporarily unavailable source passes validation again", async () => {
    const f = await fixture();
    const { bindingId, leaseId } = f.connection;
    f.invalidate();
    expect(await f.poll()).toMatchObject({ status: 409, body: { error: "bridge-lease-expired" } });
    expect(await f.post("/v1/reconnect", f.hello)).toMatchObject({
      status: 409,
      body: { error: "bridge-lease-expired" },
    });
    expect(f.live()).toMatchObject({ sendEnabled: false });
    f.restore();
    expect(await f.reconnect()).toMatchObject({ status: 200, body: { bindingId } });
    expect(f.connection.leaseId).not.toBe(leaseId);
    await f.events({ type: "snapshot", snapshot: f.snapshot });
    expect(f.live()).toMatchObject({ status: "idle", sendEnabled: true });
  });
  it("marks an event gap until a verified replacement snapshot and ignores duplicates", async () => {
    const f = await fixture();
    expect(
      (
        await f.post("/v1/events", {
          events: [{ seq: 5, event: { type: "turn-start", turnId: randomUUID(), revision: 1 } }],
        })
      ).status,
    ).toBe(409);
    expect(f.live()).toMatchObject({ sendEnabled: false, reason: "claude-bridge-event-gap" });
    expect(
      (
        await f.post("/v1/events", {
          events: [{ seq: 6, event: { type: "snapshot", snapshot: f.snapshot } }],
        })
      ).status,
    ).toBe(200);
    const revision = f.live().revision;
    await f.post("/v1/events", {
      events: [{ seq: 6, event: { type: "snapshot", snapshot: f.snapshot } }],
    });
    expect(f.live().revision).toBe(revision);
    expect(f.live().sendEnabled).toBe(true);
  });
  it("fences queued controls on an explicit overflow gap until a replacement snapshot", async () => {
    const f = await fixture(),
      turnId = randomUUID();
    await f.events({ type: "turn-start", turnId, revision: 1 });
    const pending = f.bridge.request(f.control("stop"));
    const gap = await f.post("/v1/events", {
      events: [{ seq: 50, event: { type: "gap", revision: 1 } }],
    });
    expect(gap).toMatchObject({ status: 200, body: { ackSeq: 50 } });
    expect(await pending).toMatchObject({ controlOutcome: "not-dispatched" });
    expect(f.live()).toMatchObject({
      sendEnabled: false,
      stopEnabled: false,
      reason: "claude-bridge-event-gap",
    });
    expect((await f.poll()).body.commands).toEqual([]);
    expect(f.publish).toHaveBeenCalledWith(
      f.target.sessionId,
      "invalidate",
      { domains: ["history"] },
      expect.any(Object),
    );
    await f.post("/v1/events", {
      events: [
        {
          seq: 51,
          event: {
            type: "snapshot",
            snapshot: { ...f.snapshot, currentTurnId: turnId, status: "running", revision: 1 },
          },
        },
      ],
    });
    expect(f.live()).toMatchObject({ stopEnabled: true, status: "running" });
  });
  it("does not infer idle or confirmed approval waiting from incomplete native activity", async () => {
    const f = await fixture();
    await f.events({
      type: "snapshot",
      snapshot: {
        ...f.snapshot,
        status: "running",
        capabilities: { ...f.snapshot.capabilities, send: false, stop: false },
      },
    });
    expect(f.live()).toMatchObject({
      status: "running",
      turnId: null,
      stopEnabled: false,
      reason: "claude-follower-turn-unconfirmed",
    });
    await f.events({
      type: "snapshot",
      snapshot: {
        ...f.snapshot,
        status: "running",
        currentTurnId: randomUUID(),
        waiting: "unknown",
      },
    });
    expect(f.live()).toMatchObject({
      status: "running",
      reason: "claude-terminal-permission-unconfirmed",
    });
  });
  it("shows the model chooser as idle and only displays tool events from a confirmed turn", async () => {
    const f = await fixture();
    const historicalTool = { id: "old", name: "Read", input: "", status: "completed" };
    const currentTool = { ...historicalTool, id: "toolu_current", status: "running" };
    f.publish.mockClear();
    await f.events({
      type: "snapshot",
      snapshot: {
        ...f.snapshot,
        status: "running",
        modelPickerOpen: true,
        toolItems: [historicalTool],
      },
    });
    expect(f.live()).toMatchObject({
      status: "idle",
      reason: "claude-model-picker-open",
      turnId: null,
      terminalSend: false,
      sendEnabled: false,
      queueEnabled: false,
      modelPickerEnabled: false,
    });
    expect(f.publish.mock.calls.some(([, type]) => type === "item-upsert")).toBe(false);

    const turnId = randomUUID();
    await f.events(
      { type: "turn-start", turnId, revision: 1 },
      { type: "tool-start", turnId, tool: currentTool, revision: 1 },
      { type: "tool-complete", turnId: randomUUID(), tool: historicalTool, revision: 1 },
    );
    expect(f.live()).toMatchObject({ status: "running", turnId });
    expect(
      f.publish.mock.calls
        .filter(([, type]) => type === "item-upsert")
        .map(([, , item]) => item.id),
    ).toEqual(["claude-follower-tool:toolu_current"]);

    await f.events({
      type: "snapshot",
      snapshot: { ...f.snapshot, revision: 2, modelPickerOpen: false },
    });
    expect(f.live()).toMatchObject({ status: "idle", terminalSend: true, sendEnabled: true });
    expect(f.publish).toHaveBeenCalledWith(
      f.target.sessionId,
      "snapshot",
      expect.objectContaining({
        replaceItemIds: ["claude-follower-tool:toolu_current"],
      }),
      expect.anything(),
    );
  });
  it("projects a current terminal question as read-only and refreshes history after its answer", async () => {
    const f = await fixture();
    const turnId = randomUUID();
    const question = {
      id: "toolu_question",
      name: "AskUserQuestion",
      status: "running" as const,
      input: JSON.stringify({
        questions: [
          {
            header: "Release",
            question: "Which target?",
            options: [
              { label: "Desktop", description: "Desktop first", preview: "platform=desktop" },
            ],
            multiSelect: false,
          },
        ],
      }),
    };
    const waiting = {
      ...f.snapshot,
      currentTurnId: turnId,
      waiting: "question" as const,
      status: "waiting" as const,
      revision: 1,
      pendingQuestionSummary: "Which target?",
      toolItems: [question],
    };
    await f.events({ type: "snapshot", snapshot: waiting });
    f.publish.mockClear();
    await f.events({ type: "tool-start", turnId, revision: 1, tool: question });
    const request = {
      requestId: "toolu_question",
      turnId,
      supported: false,
      questions: [
        {
          id: "1",
          header: "Release",
          question: "Which target?",
          options: [
            { label: "Desktop", description: "Desktop first", preview: "platform=desktop" },
          ],
          multiSelect: false,
          allowCustom: false,
        },
      ],
    };
    expect(f.live()).toMatchObject({ status: "waiting-input", questions: [request] });
    expect(f.publish).toHaveBeenCalledWith(
      f.target.sessionId,
      "state",
      expect.objectContaining({ questions: [expect.objectContaining(request)] }),
      expect.anything(),
    );
    expect(f.publish.mock.calls.some(([, type]) => type === "item-upsert")).toBe(false);

    await f.events({
      type: "tool-complete",
      turnId,
      revision: 1,
      tool: { ...question, status: "completed" },
    });
    expect(f.live().questions).toEqual([]);
    expect(f.publish).toHaveBeenCalledWith(
      f.target.sessionId,
      "invalidate",
      { domains: ["history"] },
      expect.anything(),
    );
    await f.events({ type: "snapshot", snapshot: { ...f.snapshot, revision: 2 } });
    expect(f.live().questions).toEqual([]);
  });

  it("does not turn an older snapshot tool into the current pending question", async () => {
    const f = await fixture();
    const turnId = randomUUID();
    await f.events({
      type: "snapshot",
      snapshot: {
        ...f.snapshot,
        revision: 1,
        status: "waiting",
        waiting: "question",
        currentTurnId: turnId,
        pendingQuestionSummary: "Current question?",
        toolItems: [
          {
            id: "old-question",
            name: "AskUserQuestion",
            status: "running",
            input: JSON.stringify({
              questions: [
                { question: "Current question?", options: [{ label: "Earlier option" }] },
              ],
            }),
          },
        ],
      },
    });
    expect(f.live().questions).toEqual([
      {
        requestId: turnId,
        turnId,
        supported: false,
        questions: [
          {
            id: "1",
            question: "Current question?",
            options: [],
            multiSelect: false,
            allowCustom: false,
          },
        ],
      },
    ]);
  });

  it("projects connected terminal Bash and MCP previews without bridge metadata", async () => {
    const f = await fixture();
    const turnId = randomUUID();
    const bash = {
      id: "toolu_bash",
      name: "Bash",
      input: JSON.stringify({ tool: "Bash", command: "git status --short" }),
      status: "running" as const,
    };
    const mcp = {
      id: "toolu_mcp",
      name: "mcp__agentkib-bridge__worker_send",
      input: JSON.stringify({
        worker: "test-worker",
        apiKey: "test-private-value",
        requestMeta: { private: "not-a-tool-argument" },
      }),
      status: "running" as const,
    };
    f.publish.mockClear();
    await f.events(
      { type: "turn-start", turnId, revision: 1 },
      { type: "tool-start", turnId, tool: bash, revision: 1 },
      {
        type: "tool-complete",
        turnId,
        tool: {
          ...bash,
          output: JSON.stringify({ result: { stdout: " M README.md\n", stderr: "" } }),
          status: "completed",
        },
        revision: 1,
      },
      { type: "tool-start", turnId, tool: mcp, revision: 1 },
      {
        type: "tool-complete",
        turnId,
        tool: { ...mcp, output: JSON.stringify({ result: "Accepted." }), status: "completed" },
        revision: 1,
      },
      {
        type: "tool-complete",
        turnId,
        tool: {
          ...mcp,
          output:
            '{"result":{"apiKey":"clipped-secret-fragment\n[AgentKib preview truncated; read the original history for full content]',
          status: "completed",
        },
        revision: 1,
      },
    );
    const items = f.publish.mock.calls.filter(([, type]) => type === "item-upsert");
    expect(items.map(([, , item]) => item)).toMatchObject([
      {
        id: "claude-follower-tool:toolu_bash",
        ephemeral: true,
        tool: { content: [{ type: "terminal", command: "git status --short" }] },
      },
      {
        id: "claude-follower-tool:toolu_bash",
        ephemeral: true,
        tool_status: "completed",
        tool: {
          content: [{ type: "terminal", command: "git status --short", output: " M README.md\n" }],
        },
      },
      { id: "claude-follower-tool:toolu_mcp", ephemeral: true, tool_status: "running" },
      {
        id: "claude-follower-tool:toolu_mcp",
        ephemeral: true,
        tool_status: "completed",
        tool: {
          mcp: { server: "agentkib-bridge", tool: "worker_send" },
          content: [
            { type: "text", label: "input", text: expect.stringContaining("test-worker") },
            { type: "text", label: "output", text: "Accepted." },
          ],
        },
      },
      {
        id: "claude-follower-tool:toolu_mcp",
        ephemeral: true,
        tool: {
          truncated: true,
          content: [{ type: "text", label: "input" }],
        },
      },
    ]);
    expect(items.at(-1)?.[2].tool?.content).toHaveLength(1);
    expect(JSON.stringify(items)).not.toMatch(
      /test-private-value|not-a-tool-argument|requestMeta|clipped-secret-fragment/,
    );
  });
  it("expires old leases and clears text when a plugin reloads", async () => {
    const f = await fixture();
    const old = f.connection.leaseId;
    await f.events({ type: "snapshot", snapshot: { ...f.snapshot, streamText: "old" } });
    await f.reconnect();
    expect(f.live().connectionGeneration).not.toBe(old);
    expect(f.live().streamText).toBe("");
    expect((await f.post("/v1/events", { leaseId: old, events: [] })).status).toBe(410);
    await f.events({ type: "snapshot", snapshot: f.snapshot });
    expect(f.live().sendEnabled).toBe(true);
  });
  it("does not block lightweight requests while a native command or long poll waits", async () => {
    const f = await fixture();
    const poll = f
      .post("/v1/commands", { afterCommandId: null, waitMs: 20_000 })
      .catch(() => ({ status: 0, body: {} }));
    const start = performance.now();
    expect(await f.manage("bridge-status")).toMatchObject({ connected: true });
    expect(performance.now() - start).toBeLessThan(1000);
    await f.bridge.close();
    await poll;
  });
  it.each(["bridge-status", "bridge-challenge", "bridge-disconnect"])(
    "checks the local owner before %s",
    async (operation) => {
      const f = await fixture();
      await expect(
        f.bridge.management({
          operation,
          sessionId: f.target.sessionId,
          deviceId: "browser-a",
        }),
      ).rejects.toThrow();
      expect(readFileSync(f.connection.credentialPath, "utf8")).toContain(f.connection.token);
    },
  );
  it("retains matching completion evidence received before the first reconnect snapshot", async () => {
    const f = await fixture();
    const input = f.control();
    const first = f.bridge.request(input);
    const command = (await f.poll()).body.commands[0],
      turnId = randomUUID();
    await f.events({ type: "turn-start", turnId, revision: 1 });
    await f.post("/v1/results", {
      commandId: command.commandId,
      status: "accepted",
      revision: 1,
      turnId,
    });
    await first;
    await f.reconnect();
    f.publish.mockClear();
    await f.events(
      { type: "turn-complete", turnId, revision: 2, text: "complete", aborted: false },
      { type: "snapshot", snapshot: { ...f.snapshot, revision: 2 } },
    );
    expect(f.publish).toHaveBeenCalledWith(
      f.target.sessionId,
      "invalidate",
      { domains: ["history", "catalog", "receipts"] },
      expect.any(Object),
    );
    expect(f.live()).toMatchObject({ status: "idle", sendEnabled: true });
    expect(
      f.bridge.receipt(
        readControlReceipt(f.options.dataDir, {
          requestId: input.requestId,
          deviceId: input.deviceId,
        }),
      ),
    ).toMatchObject({ completionObserved: true });
  });
  it("keeps a lost stop receipt independent of idle state and settles only its matching reply", async () => {
    const f = await fixture(30),
      turnId = randomUUID();
    await f.events({ type: "turn-start", turnId, revision: 1 });
    const input = f.control("stop"),
      first = f.bridge.request(input);
    const command = (await f.poll()).body.commands[0];
    expect(await first).toMatchObject({ controlOutcome: "unknown" });
    await f.events({
      type: "turn-complete",
      turnId,
      revision: 2,
      text: "normal completion",
      aborted: false,
    });
    expect(f.live()).toMatchObject({ status: "idle", sendEnabled: true });
    expect(await f.bridge.request(input)).toMatchObject({ controlOutcome: "unknown" });
    expect((await f.poll()).body.commands).toEqual([]);
    await expect(f.manage("bridge-challenge")).rejects.toThrow("control-outcome-unconfirmed");
    await f.reconnect();
    await f.events({ type: "snapshot", snapshot: { ...f.snapshot, revision: 2 } });
    await f.post("/v1/results", {
      commandId: command.commandId,
      status: "rejected",
      revision: 2,
      reason: "turn-conflict",
    });
    expect(f.live().sendEnabled).toBe(true);
    expect(await f.bridge.request(input)).toMatchObject({ controlOutcome: "not-dispatched" });
    expect((await f.poll()).body.commands).toEqual([]);
  });
  it("revocation fences a command before the plugin can receive it", async () => {
    const f = await fixture();
    const first = f.bridge.request(f.control());
    f.bridge.invalidate("browser-a");
    expect(await first).toMatchObject({ controlOutcome: "not-dispatched" });
    expect((await f.poll()).body.commands).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")(
  "a terminal Project Agent (feature lead-tools)",
  () => {
    function terminalLead(workerSettings = false) {
      const calls: Array<{ sessionId: string; name: string; input: unknown }> = [];
      const spoke: string[] = [];
      const selfTurns: string[] = [];
      let leading = false;
      let turnsLeft = Number.POSITIVE_INFINITY;
      let paused: string | null = null;
      const lead: BridgeLead = {
        tools: () => {
          if (!leading) return null;
          const names = workerSettings ? ["worker_list", "worker_settings"] : ["worker_list"];
          return names.map((name) => ({
            name,
            description: name,
            inputSchema: { type: "object" },
          }));
        },
        call: async (sessionId, name, input) => {
          calls.push({ sessionId, name, input });
          return { text: '{"workers":[]}' };
        },
        userSpoke: (sessionId) => spoke.push(sessionId),
        selfTurn: (sessionId) => {
          selfTurns.push(sessionId);
          if (turnsLeft > 0) {
            turnsLeft--;
            return null;
          }
          paused = "auto-turn-limit";
          return { stopAs: "desktop-local" };
        },
        paused: () => paused,
      };
      return {
        lead,
        calls,
        spoke,
        selfTurns,
        setLeading(value: boolean) {
          leading = value;
        },
        allowTurns(count: number) {
          turnsLeft = count;
        },
      };
    }
    const leadPoll = (f: Awaited<ReturnType<typeof fixture>>, extra: object = {}) =>
      f.post("/v1/commands", { afterCommandId: null, waitMs: 0, leadTools: true, ...extra });

    it.each(["disconnect", "after-reply"] as const)(
      "tracks the Claude lead caller's lifetime on %s",
      async (interruption) => {
        const route = CLAUDE_BRIDGE_PATHS.leadCall;
        await checkBridgeCallerWait(route, interruption, async (call) => {
          const f = await fixture(1000, {
            tools: () => [{ name: "worker_send", inputSchema: {}, description: "Send a task" }],
            call: async (_sessionId, _name, _input, _hostResources, callerWait) => call(callerWait),
            userSpoke: () => {},
          });
          expect((await leadPoll(f)).status).toBe(200);
          return async (signal) => {
            const response = await f.post(
              route,
              { name: "worker_send", input: { worker: "worker-1", text: "Fixture" } },
              signal,
            );
            expect(response.status).toBe(200);
            return { text: response.body.text, isError: response.body.isError };
          };
        });
      },
    );

    function observePollTimer(waitMs: number) {
      const entered = Promise.withResolvers<void>();
      const setTimer = globalThis.setTimeout;
      const timer = vi
        .spyOn(globalThis, "setTimeout")
        .mockImplementation((callback, delay, ...args) => {
          if (delay === waitMs) entered.resolve();
          return setTimer(callback, delay, ...args);
        });
      return { entered: entered.promise, restore: () => timer.mockRestore() };
    }

    it("serves tools and acknowledges reports on a protected reconnect without taking the writer lease", async () => {
      const l = terminalLead();
      l.setLeading(true);
      let allowed = true;
      let writerLocked = false;
      const attached = vi.fn();
      const f = await fixture(
        1000,
        {
          ...l.lead,
          canAttachBound: () => allowed,
          endpointAttached: attached,
        },
        undefined,
        undefined,
        "0.5.23",
      );
      const id = f.target.sessionId;
      const reportId = randomUUID();
      const messageId = randomUUID();
      const old = f.connection;
      const verify = vi.fn(async (assertCurrent: () => void, upgrade: boolean) => {
        assertCurrent();
        return upgrade && !writerLocked;
      });
      writerLocked = true;
      Object.assign(f.options, {
        validate: (_target: unknown, _control: boolean, _binding: string, acquiring: boolean) => {
          if (writerLocked && !acquiring) throw new Error("held:writer-unconfirmed");
        },
        acquireTerminal: async (
          _target: unknown,
          claim: ClaudeTerminalResumeClaim,
          accept: (returned?: boolean, proof?: typeof verify) => void,
        ) => {
          expect(claim).toMatchObject({ source: "reconnect", bindingId: old.bindingId });
          expect(claim.allowLeadOnly?.()).toBe(true);
          accept(undefined, verify);
        },
      });
      await f.reconnect();
      expect(attached).toHaveBeenLastCalledWith(id);
      await f.events({ type: "snapshot", snapshot: f.snapshot });
      expect(f.bridge.holdsLeadEndpoint(id)).toBe(true);
      expect(f.bridge.claimsExecution(id)).toBe(false);
      expect(f.live().sendEnabled).toBe(false);
      expect(f.bridge.canQueueLeadReport(id)).toBe(true);
      const oldResult = await f.post("/v1/results", {
        commandId: randomUUID(),
        revision: f.snapshot.revision,
        status: "rejected",
      });
      expect(oldResult).toMatchObject({ status: 200, body: { ok: true } });
      const first = await leadPoll(f, { waitMs: 20_000, reportAckIds: [] });
      expect(first.body.lead.tools).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "worker_list" })]),
      );
      f.bridge.queueReport(id, "The Worker completed.", reportId);
      const delivered = await leadPoll(f, { reportAckIds: [] });
      expect(delivered.body).toMatchObject({
        commands: [],
        lead: {
          tools: expect.arrayContaining([expect.objectContaining({ name: "worker_list" })]),
          reports: [{ id: reportId, text: "The Worker completed." }],
        },
      });
      expect(f.bridge.leadCapable(id)).toBe(true);
      const call = { name: "worker_list", input: {} };
      expect((await f.post("/v1/lead-call", call)).status).toBe(200);
      expect((await f.post("/v1/lead-call", { ...call, leaseId: old.leaseId })).status).toBe(410);
      expect(l.calls).toHaveLength(1);
      const ack = await leadPoll(f, {
        reportAckIds: [reportId],
        reportAckMessages: [{ reportId, messageId }],
      });
      expect(ack.body.lead.reports).toEqual([]);
      expect(f.bridge.reportReceipt(id, reportId)).toBeDefined();

      writerLocked = false;
      expect((await leadPoll(f, { reportAckIds: [] })).status).toBe(200);
      expect(f.bridge.claimsExecution(id)).toBe(true);
      expect(f.live().sendEnabled).toBe(true);
      expect(f.connection.leaseId).not.toBe(old.leaseId);
      expect(attached).toHaveBeenCalledTimes(2);

      writerLocked = true;
      await f.reconnect();
      allowed = false;
      expect((await f.post("/v1/lead-call", call)).status).toBe(409);
      expect(f.bridge.holdsLeadEndpoint(id)).toBe(false);
      expect(l.calls).toHaveLength(1);
    });

    it("offers a waiting host report on the same connection after tools-only promotion", async () => {
      const lead = terminalLead();
      lead.setLeading(true);
      let host: ClaudeHostStateStore;
      let released = false;
      const f = await fixture(
        1000,
        {
          ...lead.lead,
          canAttachBound: () => true,
          ownedReportIds: (id) => host.ownedTerminalReportIds(id),
          drainReturnedReports: (id, save) =>
            released ? host.drainReturnedTerminalReports(id, save) : false,
        },
        undefined,
        undefined,
        "0.5.23",
      );
      host = new ClaudeHostStateStore(f.options.dataDir, f.options.bootId);
      const verify = async (assertCurrent: () => void, upgrade: boolean) => {
        assertCurrent();
        return upgrade && released;
      };
      Object.assign(f.options, {
        acquireTerminal: async (
          _target: unknown,
          _claim: ClaudeTerminalResumeClaim,
          accept: (returned?: boolean, proof?: typeof verify) => void,
        ) => accept(undefined, verify),
      });
      const id = f.target.sessionId;
      const reportId = randomUUID();
      const report = "Queued behind the dispatched report";
      host.addReport(id, "desktop-local", report, reportId);

      await f.reconnect();
      expect((await leadPoll(f, { reportAckIds: [] })).body.lead.reports).toEqual([]);
      expect(f.bridge.claimsExecution(id)).toBe(false);
      expect(host.peek(id)?.work).toMatchObject([{ status: "pending" }]);

      released = true;
      const promoted = await leadPoll(f, { reportAckIds: [] });
      expect(f.bridge.claimsExecution(id)).toBe(true);
      expect(promoted.body.lead.reports).toEqual([{ id: reportId, text: report }]);
      expect(host.peek(id)?.work).toEqual([]);
      const ack = await leadPoll(f, {
        reportAckIds: [reportId],
        reportAckMessages: [{ reportId, messageId: randomUUID() }],
      });
      expect(ack.body.lead.reports).toEqual([]);
    });

    it("returns a waiting host report under the same ID if the tools-only lease disconnects", async () => {
      const lead = terminalLead();
      lead.setLeading(true);
      let host: ClaudeHostStateStore;
      const f = await fixture(
        1000,
        {
          ...lead.lead,
          canAttachBound: () => true,
          ownedReportIds: (id) => host.ownedTerminalReportIds(id),
          drainReturnedReports: (id, save, toolsOnly) =>
            !!toolsOnly && host.drainReturnedTerminalReports(id, save),
          restoreManagedReports: ({ sessionId }, reports) =>
            host.restoreTerminalReports(sessionId, "desktop-local", reports),
        },
        undefined,
        undefined,
        "0.5.23",
      );
      host = new ClaudeHostStateStore(f.options.dataDir, f.options.bootId);
      Object.assign(f.options, {
        acquireTerminal: async (
          _target: unknown,
          _claim: ClaudeTerminalResumeClaim,
          accept: (returned?: boolean, verify?: () => Promise<boolean>) => void,
        ) => accept(undefined, async () => false),
      });
      const id = f.target.sessionId;
      const device = "desktop-local";
      host.addReport(id, device, "Original dispatch awaiting confirmation", randomUUID());
      const work = host.peek(id)!.work[0]!;
      host.claim(id, work.id, device);
      host.dispatched(id, work.id);
      const dispatched = host.peek(id)!.work[0]!;
      const waiting = { id: randomUUID(), text: "Waiting host report" };
      host.addReport(id, device, waiting.text, waiting.id);

      await f.reconnect();
      const poll = await leadPoll(f, { reportAckIds: [], leadReportsPaused: true });
      expect(poll.body.lead.reports).toEqual([]);
      expect(f.bridge.claimsExecution(id)).toBe(false);
      expect(f.bridge.queuedReports(id)).toBe(1);
      expect(host.peek(id)?.work).toEqual([dispatched]);

      expect(
        (await f.events({ type: "invalidated", reason: "terminal-exit", revision: 1 })).status,
      ).toBe(200);
      expect(f.bridge.queuedReports(id)).toBe(0);
      expect(host.peek(id)?.work).toEqual([
        dispatched,
        expect.objectContaining({
          status: "pending",
          workerReportIds: [waiting.id],
          input: waiting.text,
        }),
      ]);
    });

    it.each(["disconnect", "restart"])(
      "returns only unoffered tools-only reports after terminal %s",
      async (scenario) => {
        const l = terminalLead();
        l.setLeading(true);
        let host: ClaudeHostStateStore;
        let canRestore = true;
        const f = await fixture(
          1000,
          {
            ...l.lead,
            canAttachBound: () => true,
            ownedReportIds: (id) => host.ownedTerminalReportIds(id),
            drainReturnedReports: (id, save) => host.drainReturnedTerminalReports(id, save),
            restoreManagedReports: ({ sessionId }, reports) => {
              if (!canRestore) return false;
              host.restoreTerminalReports(sessionId, "desktop-local", reports);
              return true;
            },
          },
          undefined,
          undefined,
          "0.5.23",
        );
        host = new ClaudeHostStateStore(f.options.dataDir, f.options.bootId);
        Object.assign(f.options, {
          acquireTerminal: async (
            _target: unknown,
            _claim: ClaudeTerminalResumeClaim,
            accept: (returned?: boolean, verify?: () => Promise<boolean>) => void,
          ) => accept(undefined, async () => false),
        });
        const id = f.target.sessionId;
        const offered = randomUUID();
        host.addReport(id, "desktop-local", "Already offered", offered);
        await f.reconnect();
        expect((await leadPoll(f, { reportAckIds: [] })).body.lead.reports).toEqual([
          { id: offered, text: "Already offered" },
        ]);
        const waiting = randomUUID();
        const merged = randomUUID();
        f.bridge.queueReport(id, "Never offered", waiting);
        f.bridge.queueReport(id, "Also never offered", merged);
        expect(host.peek(id)?.work).toEqual([]);
        if (scenario === "disconnect") {
          expect(
            (await f.events({ type: "invalidated", reason: "terminal-exit", revision: 1 })).status,
          ).toBe(200);
        } else {
          // Fail the old process's cleanup to reproduce the on-disk state after a crash.
          canRestore = false;
          await f.bridge.close();
          canRestore = true;
          await f.restart(false, randomUUID());
        }
        await expect
          .poll(() => host.peek(id)?.work)
          .toMatchObject([
            {
              status: "pending",
              workerReportIds: [waiting, merged],
              input: "Never offered\n\nAlso never offered",
            },
          ]);
        expect(f.bridge.terminalHandoverSource(id)?.reports).toMatchObject([
          { id: offered, offered: true, nativeReceipt: true },
        ]);
        expect(f.bridge.queuedReports(id)).toBe(1);
        expect(f.bridge.reportReceipt(id, offered)).toBeUndefined();
        await f.reconnect();
        const reconnected = await leadPoll(f, { reportAckIds: [offered] });
        expect(reconnected.body.lead.reports).toEqual([
          { id: waiting, text: "Never offered\n\nAlso never offered" },
        ]);
        expect(f.bridge.reportReceipt(id, offered)).toBe(false);
        expect(host.ownedTerminalReportIds(id)).not.toContain(offered);
        const settled = await leadPoll(f, { reportAckIds: [waiting] });
        expect(settled.body.lead.reports).toEqual([]);
        expect(f.bridge.reportReceipt(id, merged)).toBe(true);
        expect(f.bridge.queuedReports(id)).toBe(0);
        expect(host.peek(id)?.work).toEqual([]);
      },
    );

    it.each([
      "delivered",
      "marker-trailing-newline",
      "marker-text-differs",
      "marker-split",
      "marker-quoted",
      "not-written",
      "adoption-not-written",
      "compacted",
      "unreadable",
    ])(
      "settles an offered tools-only report after verified terminal exit (%s)",
      async (scenario) => {
        const reportUnconfirmed = vi.fn();
        const l = terminalLead();
        l.setLeading(true);
        let host: ClaudeHostStateStore;
        const f = await fixture(
          1000,
          {
            ...l.lead,
            reportUnconfirmed,
            canAttachBound: () => true,
            ownedReportIds: (id) => host.ownedTerminalReportIds(id),
            restoreManagedReports: ({ sessionId }, reports) =>
              host.restoreTerminalReports(sessionId, "desktop-local", reports),
          },
          undefined,
          undefined,
          "0.5.23",
        );
        host = new ClaudeHostStateStore(f.options.dataDir, f.options.bootId);
        const transcript = path.join(f.root, "terminal.jsonl");
        Object.assign(f.options, {
          validate: () => transcript,
          acquireTerminal: async (
            _target: unknown,
            _claim: ClaudeTerminalResumeClaim,
            accept: (returned?: boolean, verify?: () => Promise<boolean>) => void,
          ) => accept(undefined, async () => false),
        });
        await f.reconnect();
        const sessionId = f.target.sessionId;
        const reportId = randomUUID();
        const messageId = randomUUID();
        const text = "Worker result";
        const meta = {
          kind: "turn-ended" as const,
          agent: "codex",
          workerSessionId: "test-worker",
          workerName: "Worker",
          occurredAt: "2026-11-26T12:00:00.000Z",
          requiresUser: false,
        };
        rememberWorkerReport(f.options.dataDir, sessionId, {
          reportId,
          text,
          parts: [{ text, meta }],
        });
        f.bridge.queueReport(sessionId, text, reportId);
        expect((await leadPoll(f, { reportAckIds: [] })).body.lead.reports).toEqual([
          { id: reportId, text },
        ]);
        const neighboringReport = scenario === "marker-trailing-newline" ? randomUUID() : null;
        if (neighboringReport) {
          f.bridge.queueReport(sessionId, "Another report", neighboringReport);
          expect((await leadPoll(f, { reportAckIds: [] })).body.lead.reports).toContainEqual({
            id: neighboringReport,
            text: "Another report",
          });
        }
        const marker = `[AgentKib report ID: ${reportId}]`;
        const delivered = scenario === "delivered";
        const unconfirmed =
          scenario.startsWith("marker-") || scenario === "compacted" || scenario === "unreadable";
        const nativeText: string | Array<{ type: string; text: string }> =
          (
            {
              delivered: `${text}\n\n${marker}`,
              "marker-trailing-newline": `${text}\n\n${marker}\n`,
              "marker-text-differs": `${text} (reformatted)\r\n\r\n${marker}\r\n`,
              "marker-quoted": `I saw "${marker}" earlier.`,
              "marker-split": [text, marker, "Trailing text"].map((text) => ({
                type: "text",
                text,
              })),
            } as Record<string, string | Array<{ type: string; text: string }>>
          )[scenario] ?? "Unrelated native input";
        const nativeRow = (content: typeof nativeText) =>
          JSON.stringify({
            type: "user",
            entrypoint: "cli",
            sessionId: f.target.nativeId,
            uuid: messageId,
            message: { role: "user", content },
          });
        if (scenario !== "unreadable") {
          const rows = [nativeRow(nativeText)];
          if (scenario === "compacted")
            rows.push(
              JSON.stringify({
                type: "system",
                subtype: "compact_boundary",
                sessionId: f.target.nativeId,
              }),
            );
          writeFileSync(transcript, rows.join("\n") + "\n");
        }

        const verifyNoOwner = vi.fn(async () => {});
        await f.bridge.reconcileManagedReports(sessionId, verifyNoOwner);
        expect(verifyNoOwner).not.toHaveBeenCalled();
        expect(host.ownedTerminalReportIds(sessionId).has(reportId)).toBe(false);

        expect(
          (await f.events({ type: "invalidated", reason: "terminal-exit", revision: 1 })).status,
        ).toBe(200);
        const forAdoption = scenario === "adoption-not-written";
        await f.bridge.reconcileManagedReports(sessionId, verifyNoOwner, forAdoption);
        await f.bridge.reconcileManagedReports(sessionId, verifyNoOwner, forAdoption);
        if (forAdoption) {
          const source = f.bridge.terminalHandoverSource(sessionId)!;
          expect(source.reports).toEqual([{ id: reportId, text }]);
          expect(host.ownedTerminalReportIds(sessionId).has(reportId)).toBe(false);
          host.importTerminalHandover(sessionId, {}, source.reports, "desktop-local");
          f.bridge.finishTerminalHandover(source);
          expect(f.bridge.queuedReports(sessionId)).toBe(0);
        }
        expect(verifyNoOwner).toHaveBeenCalledTimes(
          scenario === "unreadable" ? 0 : unconfirmed ? 2 : 1,
        );
        expect(f.bridge.reportReceipt(sessionId, reportId)).toBe(delivered ? false : undefined);
        if (unconfirmed)
          expect(reportUnconfirmed).toHaveBeenCalledWith(
            sessionId,
            neighboringReport ? [reportId, neighboringReport] : [reportId],
          );
        else expect(reportUnconfirmed).not.toHaveBeenCalled();
        if (neighboringReport) {
          expect(host.ownedTerminalReportIds(sessionId).has(neighboringReport)).toBe(false);
          expect(f.bridge.queuedReports(sessionId)).toBe(2);
        }
        if (delivered)
          expect(
            projectWorkerReports(f.options.dataDir, sessionId, {
              kind: "user-message",
              id: messageId,
              content: nativeText,
            }),
          ).toMatchObject({ worker_reports: { reportId, parts: [meta] } });
        expect(
          host
            .peek(sessionId)
            ?.work.filter(({ workerReportIds }) => workerReportIds?.includes(reportId)) ?? [],
        ).toHaveLength(scenario === "not-written" || forAdoption ? 1 : 0);
        expect(f.bridge.terminalHandoverSource(sessionId)?.reason).toBe(
          unconfirmed ? "claude-terminal-report-unconfirmed" : null,
        );
      },
    );

    it("counts tools-only automatic turns and pauses reports without sending a stop", async () => {
      const l = terminalLead();
      l.setLeading(true);
      l.allowTurns(1);
      const f = await fixture(1000, { ...l.lead, canAttachBound: () => true });
      Object.assign(f.options, {
        acquireTerminal: async (
          _target: unknown,
          _claim: ClaudeTerminalResumeClaim,
          accept: (returned?: boolean, verify?: () => Promise<boolean>) => void,
        ) => accept(undefined, async () => false),
      });
      await f.reconnect();
      await leadPoll(f, { reportAckIds: [] });
      await f.events(
        { type: "turn-start", turnId: randomUUID(), revision: 1, origin: "terminal" },
        { type: "turn-start", turnId: randomUUID(), revision: 2 },
        { type: "turn-start", turnId: randomUUID(), revision: 3 },
      );
      f.bridge.queueReport(f.target.sessionId, "Still waiting");
      expect(l.spoke).toEqual([f.target.sessionId]);
      expect(l.selfTurns).toEqual([f.target.sessionId, f.target.sessionId]);
      expect((await leadPoll(f, { reportAckIds: [] })).body).toMatchObject({
        commands: [],
        lead: { paused: "auto-turn-limit", reports: [] },
      });
      expect(f.bridge.queuedReports(f.target.sessionId)).toBe(1);
    });

    it("holds one terminal poll across ten paused seconds and wakes it on resume", async () => {
      const l = terminalLead();
      let paused: string | null = "user-paused";
      l.setLeading(true);
      const f = await fixture(1000, { ...l.lead, paused: () => paused });
      const id = f.target.sessionId;
      expect(f.bridge.queueReport(id, "Waiting report")).toBe(false);
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const timer = observePollTimer(20_000);
      try {
        let finished = false;
        const poll = leadPoll(f, { waitMs: 20_000, reportAckIds: [] }).then((result) => {
          finished = true;
          return result;
        });
        expect(
          await Promise.race([timer.entered.then(() => "waiting"), poll.then(() => "returned")]),
        ).toBe("waiting");
        await vi.advanceTimersByTimeAsync(10_000);
        expect(finished).toBe(false);
        paused = null;
        f.bridge.leadChanged(id);
        expect((await poll).body.lead.reports).toEqual([
          { id: expect.any(String), text: "Waiting report" },
        ]);
      } finally {
        timer.restore();
        vi.useRealTimers();
      }
    });

    it.each(["user-paused", "usage-limit"])(
      "offers retained terminal reports after %s clears",
      async (reason) => {
        const l = terminalLead();
        let paused: string | null = reason;
        const f = await fixture(1000, { ...l.lead, paused: () => paused });
        l.setLeading(true);
        const id = randomUUID();
        expect(f.bridge.queueReport(f.target.sessionId, "waiting", id)).toBe(false);
        expect((await leadPoll(f, { reportAckIds: [] })).body.lead.reports).toEqual([]);
        await f.reconnect();
        expect((await leadPoll(f, { reportAckIds: [] })).body.lead.reports).toEqual([]);
        paused = null;
        expect((await leadPoll(f, { reportAckIds: [] })).body.lead.reports).toEqual([
          { id, text: "waiting" },
        ]);
        expect((await leadPoll(f, { reportAckIds: [id] })).body.lead.reports).toEqual([]);
      },
    );

    it("keeps a held report off an expired lease but offers it through a new lease", async () => {
      const start = Date.now();
      const now = vi.spyOn(Date, "now").mockReturnValue(start);
      const l = terminalLead();
      let paused: string | null = null;
      const f = await fixture(1000, { ...l.lead, paused: () => paused });
      l.setLeading(true);
      const alreadyOffered = randomUUID();
      expect(f.bridge.queueReport(f.target.sessionId, "old report", alreadyOffered)).toBe(false);
      expect((await leadPoll(f, { reportAckIds: [] })).body.lead.reports).toEqual([
        { id: alreadyOffered, text: "old report" },
      ]);
      paused = "user-paused";
      const id = randomUUID();
      expect(f.bridge.queueReport(f.target.sessionId, "waiting", id)).toBe(false);
      expect((await leadPoll(f, { reportAckIds: [] })).body.lead.reports).toEqual([]);
      now.mockReturnValue(start + 35_001);
      expect(await f.manage("bridge-status")).toMatchObject({ connected: false, hasBinding: true });
      now.mockReturnValue(start + 34_990);

      // The authenticated lease may still send its observations, but must never
      // get this report as new work, even if another source lifted the pause.
      expect((await f.post("/v1/events", { events: [] })).status).toBe(200);
      paused = null;
      const expired = await leadPoll(f, { reportAckIds: [alreadyOffered] });
      expect(expired.body.lead?.reports ?? []).toEqual([]);
      expect(expired).toMatchObject({ status: 409, body: { error: "bridge-lease-expired" } });
      expect(f.bridge.reportReceipt(f.target.sessionId, alreadyOffered)).toBe(false);
      expect(f.bridge.queuedReports(f.target.sessionId)).toBe(1);
      await f.reconnect();
      expect((await leadPoll(f, { reportAckIds: [] })).body.lead.reports).toEqual([
        { id, text: "waiting" },
      ]);
      expect((await leadPoll(f, { reportAckIds: [id] })).body.lead.reports).toEqual([]);
    });

    it("checks lease expiry at the end of a waiting terminal report poll", async () => {
      const start = Date.now();
      const now = vi.spyOn(Date, "now").mockReturnValue(start);
      const l = terminalLead();
      let paused: string | null = "user-paused";
      const f = await fixture(1000, { ...l.lead, paused: () => paused });
      l.setLeading(true);
      f.bridge.queueReport(f.target.sessionId, "waiting", randomUUID());
      const timer = observePollTimer(20_000);
      try {
        const poll = leadPoll(f, { waitMs: 20_000, reportAckIds: [] });
        expect(
          await Promise.race([timer.entered.then(() => "waiting"), poll.then(() => "returned")]),
        ).toBe("waiting");
        now.mockReturnValue(start + 35_001);
        expect(await f.manage("bridge-status")).toMatchObject({
          connected: false,
          hasBinding: true,
        });
        now.mockReturnValue(start + 34_990);
        paused = null;
        f.bridge.leadChanged(f.target.sessionId);
        const result = await poll;
        expect(result.body.lead?.reports ?? []).toEqual([]);
        expect(result).toMatchObject({ status: 409, body: { error: "bridge-lease-expired" } });
        expect(f.bridge.queuedReports(f.target.sessionId)).toBe(1);
      } finally {
        timer.restore();
      }
    });

    it("negotiates worker_notice with plugin 0.5.23 and refuses unoffered tools", async () => {
      const lead = projectAgentFixture("indexed-session", "workspace");
      cleanups.push(lead.close);
      const f = await fixture(
        1000,
        {
          tools: (id) => lead.service.leadToolSpecs(id, { workerNotice: true }),
          call: (id, name, input) => lead.service.call(id, name, input),
        },
        undefined,
        undefined,
        "0.5.23",
      );
      const offered = (await leadPoll(f)).body;
      expect(offered.lead.tools.map(({ name }: { name: string }) => name)).toEqual([
        "worker_list",
        "worker_send",
        "worker_read",
        "worker_stop",
        "worker_restart",
      ]);
      for (const name of ["worker_open", "worker_close"]) {
        const call = await f.post("/v1/lead-call", { name, input: {} });
        expect(call.status).toBe(200);
        expect(JSON.parse(call.body.text)).toEqual({
          accepted: false,
          controlOutcome: "not-dispatched",
          reason: "tool-not-offered",
        });
      }
      expect(
        (await f.post("/v1/lead-call", { name: "worker_review", input: {} })).body,
      ).toMatchObject({ error: "bridge-request-rejected" });
      expect(f.connection.features).toContain(CLAUDE_BRIDGE_WORKER_NOTICE_FEATURE);
      const notice = (await leadPoll(f, { leadWorkerNotice: true, leadToolsRegistration: null }))
        .body.lead;
      expect(notice.tools.map(({ name }: { name: string }) => name)).toContain("worker_notice");
      await leadPoll(f, {
        leadWorkerNotice: true,
        leadToolsRegistration: notice.toolsRegistrationId,
      });
      expect(f.bridge.leadToolsReady(f.target.sessionId)).toBe(true);
      const call = await f.post("/v1/lead-call", { name: "worker_notice", input: { text: null } });
      expect(JSON.parse(call.body.text)).toEqual({ accepted: true, notice: null });
    });

    it("offers a briefing and regular report batches as separate native inputs", async () => {
      const lead = terminalLead();
      const f = await fixture(1000, lead.lead);
      const sessionId = f.target.sessionId;
      lead.setLeading(true);
      expect(f.bridge.queueReport(sessionId, "Earlier")).toBe(false);
      expect(
        f.bridge.queueReport(sessionId, "Briefing", undefined, undefined, { independent: true }),
      ).toBe(false);
      expect(f.bridge.queueReport(sessionId, "Later")).toBe(false);
      expect(f.bridge.queueReport(sessionId, "Alias")).toBe(true);
      const binding = f.bridge.reportTransferBinding(sessionId)!;
      const [first, briefing, last] = binding.queued();
      expect(binding.check(last!.id, true, { ...last!, text: "Changed" })).toBe("unknown");
      expect(briefing?.independent).toBe(true);
      expect((await leadPoll(f)).body.lead.reports).toEqual([
        { id: first!.id, text: "Earlier" },
        { id: briefing!.id, text: "Briefing", independent: true },
        { id: last!.id, text: "Later\n\nAlias" },
      ]);
      expect(binding.check(last!.id, true, last!)).toBe("unknown");
    });

    it("offers user todos only to a terminal that claims the capability on this lease", async () => {
      const lead = projectAgentFixture("indexed-session", "workspace", "claude-code");
      cleanups.push(lead.close);
      const f = await fixture(
        1000,
        {
          tools: (id) => lead.service.leadToolSpecs(id),
          call: (id, name, input) => lead.service.call(id, name, input),
        },
        undefined,
        undefined,
        "0.5.25",
      );
      const tool = { name: "worker_usertodo", input: { action: "list" } };
      const poll = async (leadUserTodo?: true) =>
        (await leadPoll(f, leadUserTodo ? { leadUserTodo } : {})).body.lead.tools.map(
          ({ name }: { name: string }) => name,
        );
      expect(await poll()).not.toContain(tool.name);
      expect((await f.post("/v1/lead-call", tool)).status).toBe(409);
      expect(await poll(true)).toContain(tool.name);
      expect(JSON.parse((await f.post("/v1/lead-call", tool)).body.text)).toEqual({
        accepted: true,
        count: 0,
        entries: [],
      });
      await f.reconnect();
      expect((await f.post("/v1/lead-call", tool)).status).toBe(409);
    });

    it("names the feature and gives a lead its tools, its reports and its calls", async () => {
      const l = terminalLead();
      const f = await fixture(1000, l.lead);
      expect(f.connection.features).toEqual([
        "lead-tools",
        CLAUDE_BRIDGE_LEAD_TOOLS_REGISTRATION_FEATURE,
        "lead-report-acks",
        "lead-report-message-ids",
        "open-model-picker",
        "terminal-subagents",
        "terminal-worker-activity",
        "terminal-approval-observation",
        "terminal-attachments",
        CLAUDE_BRIDGE_LONG_MESSAGES_FEATURE,
        "terminal-handover",
        "terminal-transcript-history",
        CLAUDE_BRIDGE_STEER_STARTED_FEATURE,
        "lead-rate-limit-pause",
        CLAUDE_BRIDGE_WORKER_SETTINGS_FEATURE,
        CLAUDE_BRIDGE_WORKER_REVIEW_FEATURE,
        CLAUDE_BRIDGE_WORKER_NOTICE_FEATURE,
        CLAUDE_BRIDGE_USER_TODO_FEATURE,
        CLAUDE_BRIDGE_HOST_RESOURCES_FEATURE,
      ]);
      expect(f.bridge.leadCapable(f.target.sessionId)).toBe(false);
      expect((await leadPoll(f)).body).toEqual({ commands: [], lead: null });
      expect(f.bridge.leadCapable(f.target.sessionId)).toBe(true);
      l.setLeading(true);
      expect(f.bridge.queueReport(f.target.sessionId, "report one")).toBe(false);
      // A report that comes before the terminal took the last one joins it.
      expect(f.bridge.queueReport(f.target.sessionId, "report two")).toBe(true);
      expect(f.bridge.queuedReports(f.target.sessionId)).toBe(1);
      const offered = (await leadPoll(f)).body;
      expect(offered.lead.tools.map((tool: { name: string }) => tool.name)).toEqual([
        "worker_list",
      ]);
      expect(offered.lead.reports).toEqual([
        { id: expect.any(String), text: "report one\n\nreport two" },
      ]);
      // Once taken, it is gone.
      expect(
        (await leadPoll(f, { takenReports: [offered.lead.reports[0].id] })).body.lead.reports,
      ).toEqual([]);
      expect(f.bridge.queuedReports(f.target.sessionId)).toBe(0);
      // A poll waiting for commands wakes for a new report.
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const timer = observePollTimer(10_000);
      try {
        const waiting = leadPoll(f, { waitMs: 10_000 });
        expect(
          await Promise.race([timer.entered.then(() => "waiting"), waiting.then(() => "returned")]),
        ).toBe("waiting");
        f.bridge.queueReport(f.target.sessionId, "report three");
        expect((await waiting).body.lead.reports).toMatchObject([{ text: "report three" }]);
      } finally {
        timer.restore();
        vi.useRealTimers();
      }
      const call = await f.post("/v1/lead-call", { name: "worker_list", input: { limit: 1 } });
      expect(call).toMatchObject({ status: 200, body: { text: '{"workers":[]}', isError: false } });
      expect(l.calls).toEqual([
        { sessionId: f.target.sessionId, name: "worker_list", input: { limit: 1 } },
      ]);
      // A turn typed in the terminal restarts its count; one AgentKib sent does not.
      await f.events(
        { type: "turn-start", turnId: randomUUID(), revision: 1, origin: "agentkib" },
        { type: "turn-start", turnId: randomUUID(), revision: 2, origin: "terminal" },
      );
      expect(l.spoke).toEqual([f.target.sessionId]);
    });

    it("returns host resources only when the terminal worker list requests them", async () => {
      const lead = projectAgentFixture("indexed-session", "workspace");
      cleanups.push(lead.close);
      const f = await fixture(1000, {
        tools: (id) => lead.service.leadToolSpecs(id),
        call: (id, name, input, hostResources = false) =>
          lead.service.call(id, name, input, { hostResources }),
      });
      lead.service.lanes.hostResources = async () => ({
        load1m: 2.5,
        cpuCores: 8,
        memoryPressure: "unknown",
        backendStalls: { count: 0, longestMs: 0 },
        runningSessions: [...f.bridge.runningSessionIds()].length,
        level: "normal",
      });
      expect(f.connection.features).toContain(CLAUDE_BRIDGE_HOST_RESOURCES_FEATURE);
      await leadPoll(f);
      expect(
        (
          await f.events({
            type: "turn-start",
            turnId: randomUUID(),
            revision: 1,
            origin: "terminal",
          })
        ).status,
      ).toBe(200);

      const request = { name: "worker_list", input: {} };
      const unextended = await f.post("/v1/lead-call", request);
      expect(unextended.status).toBe(200);
      expect(JSON.parse(unextended.body.text)).toEqual({ paused: false, workers: [] });
      const extended = await f.post("/v1/lead-call", { ...request, leadHostResources: true });
      expect(extended.status).toBe(200);
      expect(JSON.parse(extended.body.text)).toEqual({
        paused: false,
        workers: [],
        host: {
          load1m: 2.5,
          cpuCores: 8,
          memoryPressure: "unknown",
          backendStalls: { count: 0, longestMs: 0 },
          runningSessions: 1,
          level: "normal",
        },
      });
    });

    it("offers worker settings only after the plugin opts in on its current lease", async () => {
      const lead = terminalLead(true);
      lead.setLeading(true);
      const old = await fixture(1000, lead.lead, undefined, undefined, "0.5.9");
      const current = await fixture(
        1000,
        lead.lead,
        undefined,
        undefined,
        CLAUDE_BRIDGE_COMPATIBILITY.pluginVersion,
      );
      const names = (body: { lead: { tools: Array<{ name: string }> } }) =>
        body.lead.tools.map(({ name }) => name);
      const settings = {
        name: "worker_settings",
        input: { worker: "api", modelId: "fixture-model" },
      };
      expect(old.connection.features).toContain(CLAUDE_BRIDGE_WORKER_SETTINGS_FEATURE);
      expect(names((await leadPoll(old)).body)).toEqual(["worker_list"]);
      expect((await old.post("/v1/lead-call", { name: "worker_list", input: {} })).status).toBe(
        200,
      );
      expect((await old.post("/v1/lead-call", settings)).status).toBe(409);
      expect(names((await leadPoll(current, { leadWorkerSettings: true })).body)).toEqual([
        "worker_list",
        "worker_settings",
      ]);
      expect((await current.post("/v1/lead-call", settings)).status).toBe(200);
      await current.reconnect();
      expect(names((await leadPoll(current)).body)).toEqual(["worker_list"]);
      expect((await current.post("/v1/lead-call", settings)).status).toBe(409);
      expect(lead.calls.map(({ name }) => name)).toEqual(["worker_list", "worker_settings"]);
    });

    it("offers review and notice independently and drops the new approvals on reconnect", async () => {
      const lead = terminalLead();
      lead.setLeading(true);
      const f = await fixture(1000, {
        ...lead.lead,
        tools: () =>
          ["worker_list", "worker_review", "worker_notice"].map((name) => ({
            name,
            description: name,
            inputSchema: {},
          })),
      });
      const names = async (flags = {}) =>
        (await leadPoll(f, flags)).body.lead.tools.map(({ name }: { name: string }) => name);
      const call = (name: string) => f.post("/v1/lead-call", { name, input: {} });
      expect(await names()).toEqual(["worker_list"]);
      expect((await call("worker_review")).status).toBe(409);
      expect((await call("worker_notice")).status).toBe(409);
      expect(await names({ leadWorkerReview: true })).toEqual(["worker_list", "worker_review"]);
      expect((await call("worker_review")).status).toBe(200);
      expect((await call("worker_notice")).status).toBe(409);
      expect(await names({ leadWorkerReview: true, leadWorkerNotice: true })).toEqual([
        "worker_list",
        "worker_review",
        "worker_notice",
      ]);
      expect((await call("worker_notice")).status).toBe(200);
      await f.reconnect();
      expect(await names()).toEqual(["worker_list"]);
      expect((await call("worker_review")).status).toBe(409);
      expect(lead.calls.map(({ name }) => name)).toEqual(["worker_review", "worker_notice"]);
    });

    it("confirms tools only for the current lease, role and complete offer", async () => {
      const lead = terminalLead(true);
      const f = await fixture(1000, lead.lead, undefined, undefined, "0.5.14");
      const id = f.target.sessionId;
      const ready = () => f.bridge.leadToolsReady(id);
      const poll = async (ack: string | null, settings = true) =>
        (
          await leadPoll(f, {
            leadToolsRegistration: ack,
            ...(settings && { leadWorkerSettings: true }),
          })
        ).body;

      expect(ready()).toBeNull();
      expect(await poll(null)).toEqual({ commands: [], lead: null });
      expect(f.bridge.leadCapable(id)).toBe(true);
      expect(ready()).toBeNull();
      lead.setLeading(true);
      f.bridge.leadChanged(id);
      expect(ready()).toBeNull();
      const first = (await poll(null)).lead.toolsRegistrationId;
      expect(first).toEqual(expect.any(String));
      expect(ready()).toBeNull();
      await poll(first);
      expect(ready()).toBe(true);

      const changed = (await poll(first, false)).lead.toolsRegistrationId;
      expect(changed).not.toBe(first);
      expect(ready()).toBeNull();
      await poll(changed, false);
      expect(ready()).toBe(true);

      lead.setLeading(false);
      f.bridge.leadChanged(id);
      expect(ready()).toBeNull();
      lead.setLeading(true);
      f.bridge.leadChanged(id);
      const reassigned = (await poll(changed, false)).lead.toolsRegistrationId;
      expect(reassigned).not.toBe(changed);
      expect(ready()).toBeNull();
      await poll(reassigned, false);
      expect(ready()).toBe(true);

      await f.reconnect();
      await f.events({ type: "snapshot", snapshot: f.snapshot });
      expect(ready()).toBeNull();
      const reconnect = (await poll(reassigned, false)).lead.toolsRegistrationId;
      expect(reconnect).not.toBe(reassigned);
      expect(ready()).toBeNull();
      await poll(reconnect, false);
      expect(ready()).toBe(true);
    });

    it("reports tools unready when the terminal explicitly cannot register them", async () => {
      const lead = terminalLead();
      lead.setLeading(true);
      const f = await fixture(1000, lead.lead, undefined, undefined, "0.5.14");
      const id = f.target.sessionId;
      const offer = await leadPoll(f, { leadToolsRegistration: null });
      const first = offer.body.lead.toolsRegistrationId;
      const refused = await leadPoll(f, { leadTools: false, leadToolsRegistration: null });
      expect(refused.body).toEqual({ commands: [] });
      expect(f.bridge.leadCapable(id)).toBe(false);
      expect(f.bridge.leadToolsReady(id)).toBe(false);

      const renewed = await leadPoll(f, { leadToolsRegistration: first });
      const replacement = renewed.body.lead.toolsRegistrationId;
      expect(replacement).toEqual(expect.any(String));
      expect(replacement).not.toBe(first);
      expect(f.bridge.leadToolsReady(id)).toBeNull();
      await leadPoll(f, { leadToolsRegistration: replacement });
      expect(f.bridge.leadToolsReady(id)).toBe(true);
    });

    it("keeps older terminal leads eligible without inferring registration", async () => {
      const lead = terminalLead();
      lead.setLeading(true);
      const f = await fixture(1000, lead.lead, undefined, undefined, "0.5.13");
      const offered = (await leadPoll(f)).body.lead;
      expect(offered.tools).toMatchObject([{ name: "worker_list" }]);
      expect(offered).not.toHaveProperty("toolsRegistrationId");
      expect(f.bridge.leadCapable(f.target.sessionId)).toBe(true);
      expect(f.bridge.leadToolsReady(f.target.sessionId)).toBeNull();
      expect((await f.post("/v1/lead-call", { name: "worker_list", input: {} })).status).toBe(200);
    });

    it("keeps a later report separate from a report already offered to the terminal", async () => {
      const l = terminalLead();
      const f = await fixture(1000, l.lead);
      l.setLeading(true);
      f.bridge.queueReport(f.target.sessionId, "report A");
      const first = (await leadPoll(f)).body.lead.reports;
      expect(first).toEqual([{ id: expect.any(String), text: "report A" }]);

      f.bridge.queueReport(f.target.sessionId, "report B");
      const next = (await leadPoll(f, { takenReports: [first[0].id] })).body.lead.reports;
      expect(next).toEqual([{ id: expect.any(String), text: "report B" }]);
      expect(next[0].id).not.toBe(first[0].id);
    });

    it("holds and merges reports across a Runtime restart, then offers each ID until acknowledged", async () => {
      const l = terminalLead();
      const changed = vi.fn();
      const f = await fixture(
        1000,
        { ...l.lead, reportPauseChanged: changed },
        undefined,
        undefined,
        "0.5.4",
      );
      const id = f.target.sessionId;
      l.setLeading(true);
      expect(f.connection.protocol).toBe(1);
      expect(f.connection.features).toContain("lead-rate-limit-pause");
      expect((await leadPoll(f, { leadReportsPaused: true })).body.lead.reports).toEqual([]);
      expect(f.bridge.leadReportsPaused(id)).toBe(true);
      expect(changed.mock.calls).toEqual([[id, true]]);
      expect(f.bridge.queueReport(id, "first report")).toBe(false);
      expect((await leadPoll(f)).body.lead.reports).toEqual([]);
      expect(f.bridge.queueReport(id, "second report")).toBe(true);

      await f.restart();
      expect(f.bridge.queuedReports(id)).toBe(1);
      expect((await leadPoll(f, { leadReportsPaused: true })).body.lead.reports).toEqual([]);
      const released = (await leadPoll(f, { leadReportsPaused: false })).body.lead.reports;
      expect(released).toEqual([{ id: expect.any(String), text: "first report\n\nsecond report" }]);
      expect(changed.mock.calls).toEqual([
        [id, true],
        [id, true],
        [id, false],
      ]);
      expect(f.bridge.leadReportsPaused(id)).toBe(false);
      expect((await leadPoll(f, { takenReports: [released[0].id] })).body.lead.reports).toEqual([]);
      await f.restart();
      expect((await leadPoll(f, { leadReportsPaused: false })).body.lead.reports).toEqual([]);
    });

    it("retains a native report until native receipt and deduplicates its ID across restarts", async () => {
      const l = terminalLead();
      const f = await fixture(1000, l.lead);
      l.setLeading(true);
      const sessionId = f.target.sessionId;
      const first = randomUUID();
      const merged = randomUUID();
      expect(f.bridge.queueReport(sessionId, "first", first)).toBe(false);
      expect(f.bridge.queueReport(sessionId, "second", merged)).toBe(true);
      const expected = [{ id: first, text: "first\n\nsecond" }];
      expect((await leadPoll(f, { reportAckIds: [] })).body.lead.reports).toEqual(expected);

      await f.restart();
      expect(f.bridge.queueReport(sessionId, "first", first)).toBe(false);
      expect(f.bridge.queueReport(sessionId, "second", merged)).toBe(true);
      // A legacy client can neither take nor see a native-only offered report.
      expect((await leadPoll(f, { takenReports: [first] })).body.lead.reports).toEqual([]);
      expect(f.bridge.queuedReports(sessionId)).toBe(1);
      expect((await leadPoll(f, { reportAckIds: [] })).body.lead.reports).toEqual(expected);
      expect((await leadPoll(f, { reportAckIds: [first] })).body.lead.reports).toEqual([]);

      await f.restart();
      expect(f.bridge.queueReport(sessionId, "first", first)).toBe(false);
      expect(f.bridge.queueReport(sessionId, "second", merged)).toBe(true);
      expect((await leadPoll(f, { reportAckIds: [first] })).body.lead.reports).toEqual([]);
      expect(f.bridge.queuedReports(sessionId)).toBe(0);
    });

    it("accepts a legacy intake acknowledgment carried into a native-receipt poll", async () => {
      const l = terminalLead();
      const f = await fixture(1000, l.lead);
      l.setLeading(true);
      const reportId = randomUUID();
      f.bridge.queueReport(f.target.sessionId, "already offered", reportId);
      expect((await leadPoll(f)).body.lead.reports).toMatchObject([{ id: reportId }]);
      expect(
        (await leadPoll(f, { reportAckIds: [], takenReports: [reportId] })).body.lead.reports,
      ).toEqual([]);
      expect(f.bridge.queuedReports(f.target.sessionId)).toBe(0);
    });

    it.each([false, true])(
      "binds only the exact native report row (first-frame capability: %s)",
      async (early) => {
        const l = terminalLead();
        const f = await fixture(1000, l.lead);
        l.setLeading(true);
        if (early) {
          Object.assign(f.hello, { clientFeatures: ["lead-report-first-frame"] });
          expect((await f.reconnect()).body.features).toContain("lead-report-first-frame");
          await f.events({ type: "snapshot", snapshot: f.snapshot });
        } else expect(f.connection.features).not.toContain("lead-report-first-frame");
        const sessionId = f.target.sessionId;
        const reportId = randomUUID();
        const messageId = randomUUID();
        const text = "A synthetic worker reply";
        const meta = {
          kind: "turn-ended" as const,
          agent: "codex",
          workerSessionId: "synthetic-worker",
          workerName: "Worker",
          occurredAt: "2026-11-26T12:00:00.000Z",
          requiresUser: false,
        };
        rememberWorkerReport(f.options.dataDir, sessionId, {
          reportId,
          text,
          parts: [{ text, meta }],
        });
        f.bridge.queueReport(sessionId, text, reportId);
        const event = {
          kind: "user-message",
          id: messageId,
          content: `${text}\n\n[AgentKib report ID: ${reportId}]`,
        };
        const project = (message = event) =>
          projectWorkerReports(f.options.dataDir, sessionId, message);
        const reportAckMessages = [{ reportId, messageId }];
        if (early) {
          const bind = (evidence = reportAckMessages[0]!) => f.post("/v1/report-message", evidence);
          expect((await bind()).body).toEqual({ bound: false });
          await leadPoll(f, { reportAckIds: [] });
          expect((await bind({ reportId: randomUUID(), messageId })).body).toEqual({
            bound: false,
          });
          expect(
            (await f.post("/v1/report-message", { ...reportAckMessages[0], leaseId: randomUUID() }))
              .status,
          ).toBe(410);
          expect(project()).not.toHaveProperty("worker_reports");
          expect((await bind()).body).toEqual({ bound: true });
          expect((await bind()).body).toEqual({ bound: true });
          expect(project()).toMatchObject({ worker_reports: { reportId, parts: [meta] } });
          expect(project({ ...event, id: randomUUID() })).not.toHaveProperty("worker_reports");
          expect(f.bridge.queuedReports(sessionId)).toBe(1);
        }
        if (!early) {
          await leadPoll(f, { reportAckIds: [reportId], reportAckMessages });
          expect(project()).not.toHaveProperty("worker_reports");
          expect(f.bridge.queuedReports(sessionId)).toBe(1);
          await leadPoll(f, { reportAckIds: [], reportAckMessages });
          expect(project()).not.toHaveProperty("worker_reports");
        }

        f.publish.mockClear();
        await leadPoll(f, { reportAckIds: [reportId], reportAckMessages });
        expect(f.bridge.queuedReports(sessionId)).toBe(0);
        expect(project()).toMatchObject({ worker_reports: { reportId, parts: [meta] } });
        expect(project({ ...event, id: randomUUID() })).not.toHaveProperty("worker_reports");
        expect(f.publish).toHaveBeenCalledWith(
          sessionId,
          "invalidate",
          { domains: ["history"] },
          expect.any(Object),
        );
      },
    );

    it("does not retire a report before it was offered for native receipt", async () => {
      const l = terminalLead();
      const f = await fixture(1000, l.lead);
      l.setLeading(true);
      const reportId = randomUUID();
      f.bridge.queueReport(f.target.sessionId, "waiting", reportId);
      expect((await leadPoll(f, { reportAckIds: [reportId] })).body.lead.reports).toEqual([
        { id: reportId, text: "waiting" },
      ]);
      expect(f.bridge.queuedReports(f.target.sessionId)).toBe(1);
    });

    it("backs off outstanding native receipt offers without hiding later reports", async () => {
      const l = terminalLead();
      const f = await fixture(1000, l.lead);
      l.setLeading(true);
      const ids = Array.from({ length: 5 }, () => randomUUID());
      for (const id of ids) f.bridge.queueReport(f.target.sessionId, "x".repeat(12_000), id);
      const pollIds = async () =>
        (await leadPoll(f, { reportAckIds: [] })).body.lead.reports.map(
          ({ id }: { id: string }) => id,
        );
      expect(await pollIds()).toEqual(ids.slice(0, 4));
      expect(await pollIds()).toEqual(ids.slice(4));
      expect(await pollIds()).toEqual([]);
      expect(f.bridge.queuedReports(f.target.sessionId)).toBe(5);
    });

    it("does not merge reports beyond the terminal's native submission budget", async () => {
      const l = terminalLead();
      const f = await fixture(1000, l.lead);
      l.setLeading(true);
      const reportId = randomUUID(),
        nextId = randomUUID();
      const text = "汉".repeat(4_000);
      expect(f.bridge.queueReport(f.target.sessionId, text, reportId)).toBe(false);
      expect(f.bridge.queueReport(f.target.sessionId, text, nextId)).toBe(false);
      expect(() => f.bridge.queueReport(f.target.sessionId, text + text, randomUUID())).toThrow(
        "report-too-long",
      );
      const offered = (await leadPoll(f)).body.lead.reports;
      expect(offered.map(({ id }: { id: string }) => id)).toEqual([reportId, nextId]);
    });

    it("can retry the same report after a definite outbox write failure", async () => {
      const l = terminalLead();
      const f = await fixture(1000, l.lead);
      l.setLeading(true);
      const outbox = path.join(f.bridge.root, "lead-reports");
      writeFileSync(outbox, "synthetic obstruction");
      const reportId = randomUUID();
      const send = () => f.bridge.queueReport(f.target.sessionId, "waiting", reportId);
      expect(send).toThrow(LeadReportNotDispatched);
      expect(send).toThrow("report-storage-unavailable");
      rmSync(outbox);
      expect(send()).toBe(false);
      expect(send()).toBe(false);
      expect((await leadPoll(f, { reportAckIds: [] })).body.lead.reports).toEqual([
        { id: reportId, text: "waiting" },
      ]);
    });

    it("counts the turns its CLI begins by itself, and stops one past the limit", async () => {
      const l = terminalLead();
      const f = await fixture(1000, l.lead);
      // Until the plugin says it takes the tools, a turn without text is not counted.
      await f.events({ type: "turn-start", turnId: randomUUID(), revision: 1 });
      expect(l.selfTurns).toEqual([]);
      l.setLeading(true);
      l.allowTurns(1);
      expect((await leadPoll(f)).body.lead).toMatchObject({ paused: null });
      await f.events({ type: "turn-start", turnId: randomUUID(), revision: 2 });
      expect(l.selfTurns).toEqual([f.target.sessionId]);
      expect((await leadPoll(f)).body.commands).toEqual([]);
      const past = randomUUID();
      await f.events({ type: "turn-start", turnId: past, revision: 3 });
      expect(l.selfTurns).toHaveLength(2);
      // Stopped as Stop in AgentKib would, and the terminal hears why.
      const reply = (await leadPoll(f)).body;
      expect(reply.commands).toEqual([expect.objectContaining({ kind: "stop", turnId: past })]);
      expect(reply.lead.paused).toBe("auto-turn-limit");
      // A turn the person typed is theirs, not one more.
      await f.events({ type: "turn-start", turnId: randomUUID(), revision: 4, origin: "terminal" });
      expect(l.selfTurns).toHaveLength(2);
      expect(l.spoke).toEqual([f.target.sessionId]);
    });

    it("takes a message the person sends from AgentKib as theirs, as one typed in the terminal", async () => {
      const l = terminalLead();
      const f = await fixture(1000, l.lead);
      l.setLeading(true);
      await leadPoll(f);
      const sent = f.bridge.request(f.control());
      await new Promise((resolve) => setImmediate(resolve));
      expect(l.spoke).toEqual([f.target.sessionId]);
      f.bridge.invalidate("browser-a");
      expect(await sent).toMatchObject({ controlOutcome: "not-dispatched" });
    });

    it("leaves verified managed states unchanged even with an old terminal binding", async () => {
      const f = await fixture();
      const terminal = f.live();
      expect(terminal).toMatchObject({
        executionLocation: "terminal",
        connectionGeneration: f.connection.leaseId,
      });
      for (const status of ["starting", "running", "outcome-unknown"]) {
        const managed = { ...terminal, executionLocation: "agentkib", status };
        expect(await f.bridge.displayLive(f.target.sessionId, managed)).toBe(managed);
      }
    });

    it("offers nothing of it without a lead hook, nor to a plugin that did not ask", async () => {
      const plain = await fixture();
      expect(plain.connection.features).toEqual([
        "open-model-picker",
        "terminal-subagents",
        "terminal-worker-activity",
        "terminal-approval-observation",
        "terminal-attachments",
        CLAUDE_BRIDGE_LONG_MESSAGES_FEATURE,
        "terminal-handover",
        "terminal-transcript-history",
        CLAUDE_BRIDGE_STEER_STARTED_FEATURE,
      ]);
      expect((await leadPoll(plain)).body).toEqual({ commands: [] });
      expect(plain.bridge.leadCapable(plain.target.sessionId)).toBe(false);
      const l = terminalLead();
      l.setLeading(true);
      const quiet = await fixture(1000, l.lead);
      expect((await quiet.poll()).body).toEqual({ commands: [] });
      expect(quiet.bridge.leadCapable(quiet.target.sessionId)).toBe(false);
      expect(
        (await quiet.post("/v1/lead-call", { name: "worker_list", input: {} })).status,
      ).not.toBe(200);
      expect(l.calls).toEqual([]);
    });
  },
);
