// @vitest-environment node
import { ChildProcess, execFile } from "node:child_process";
import spawn from "cross-spawn";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Commands } from "../../../packages/backend/src/commands";
import { requestProviderAccount } from "../../../packages/backend/src/sessions/providers";
import { prepareAntigravityAccountLogin } from "../../../packages/backend/src/agents/antigravity/account-login";
import { acquireAntigravityAuthOwnershipLease } from "../../../packages/backend/src/agents/antigravity/shared-process-ownership";
import { antigravityLoginGate } from "../../../packages/backend/src/sessions/native-login-handoff";
import {
  activateSharedSlotLease,
  beginSharedSlotLease,
  readSharedSlotLease,
  retireSharedSlotLease,
} from "../../../packages/backend/src/sessions/shared-slot-leases";
import { localRuntimeAccountReply } from "../../../packages/backend/src/local-runtime-service";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));
vi.mock("cross-spawn", () => ({
  default: vi.fn(() => {
    throw new Error("unexpected terminal");
  }),
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let root: string;
beforeEach(() => {
  vi.mocked(execFile).mockImplementation(() => {
    throw new Error("unexpected verifier");
  });
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  root = mkdtempSync(path.join(tmpdir(), "agentkib-agy-login-"));
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.mocked(execFile).mockReset();
  vi.restoreAllMocks();
  vi.mocked(spawn).mockReset();
  rmSync(root, { recursive: true, force: true });
});

function fixture(name = "agy") {
  const file = path.join(root, name);
  writeFileSync(file, "synthetic executable", { mode: 0o700 });
  return { file, environment: { HOME: root, AGENTKIB_ANTIGRAVITY_ACP_BIN: file } };
}

function verifySignature(change?: () => void, error: Error | null = null) {
  vi.mocked(execFile).mockImplementationOnce((...args) => {
    const done = args.at(-1) as (error: Error | null) => void;
    queueMicrotask(() => {
      change?.();
      done(error);
    });
    return new ChildProcess();
  });
}

describe("Antigravity interactive account login", () => {
  it("prepares the installed CLI and the same signature check for the terminal", async () => {
    const { file } = fixture();
    verifySignature();
    const result = await prepareAntigravityAccountLogin({ HOME: root, PATH: root }, () => 1);
    expect(result.executable).toBe(realpathSync.native(file));
    expect(result.check).toEqual({
      executable: "/usr/bin/codesign",
      arguments: [
        "--verify",
        "--strict",
        expect.stringMatching(/^--arch=(arm64|x86_64)$/),
        expect.stringContaining('certificate leaf[subject.OU] = "EQHXZ8M8AV"'),
        result.executable,
      ],
    });
    expect(execFile).toHaveBeenCalledExactlyOnceWith(
      result.check.executable,
      result.check.arguments,
      expect.objectContaining({ timeout: 2_000 }),
      expect.any(Function),
    );
  });

  it("rejects a signature failure without forwarding the verifier's output", async () => {
    const { environment } = fixture();
    verifySignature(undefined, new Error("private verifier output"));
    await expect(prepareAntigravityAccountLogin(environment, () => 1)).rejects.toThrow(
      /^antigravity-cli-unavailable$/,
    );
  });

  it.each(["signature", "terminal", "available"] as const)(
    "advertises login according to the %s preflight result",
    async (preflight) => {
      const { environment } = fixture();
      const commands = new Commands();
      const terminal = vi.spyOn(commands, "run").mockResolvedValue({
        bytes: Buffer.alloc(0),
        error: "",
        success: preflight !== "terminal",
        truncated: false,
        exitCode: preflight === "terminal" ? 1 : 0,
      });
      verifySignature(undefined, preflight === "signature" ? new Error("unsigned") : null);
      await expect(
        requestProviderAccount(
          { agent: "antigravity", action: "status" },
          {
            commands,
            environment,
            policy: { dataDir: root, isEnabled: () => true, launchRevision: () => 1 },
            runtime: {},
            launchClaude: vi.fn(),
          },
        ),
      ).resolves.toEqual({
        state: "unsupported",
        loginAvailable: preflight === "available",
        authRoot: { present: false, source: "default-gemini-dir", leaseState: "none" },
      });
      expect(existsSync(path.join(root, ".gemini"))).toBe(false);
      expect(existsSync(path.join(root, "codex-managed"))).toBe(false);
      expect(terminal).toHaveBeenCalledExactlyOnceWith(
        "/usr/bin/open",
        ["-Ra", "Terminal.app"],
        expect.any(Object),
      );
      expect(execFile).toHaveBeenCalledTimes(preflight === "terminal" ? 0 : 1);
    },
  );

  it("does not run the verifier when the provider is disabled", async () => {
    const { environment } = fixture();
    await expect(prepareAntigravityAccountLogin(environment, () => undefined)).rejects.toThrow(
      "session-unavailable",
    );
    expect(execFile).not.toHaveBeenCalled();
  });

  it("reports the login terminal unavailable while a non-retirable ACP client is active", async () => {
    const { environment } = fixture();
    const login = antigravityLoginGate(environment);
    const closed = Promise.withResolvers<void>();
    login.gate.track({ closed: closed.promise });
    const commands = new Commands();
    const terminal = vi.spyOn(commands, "run");
    try {
      await expect(
        requestProviderAccount(
          { agent: "antigravity", action: "status" },
          {
            commands,
            environment,
            policy: { dataDir: root, isEnabled: () => true, launchRevision: () => 1 },
            runtime: {},
            launchClaude: vi.fn(),
          },
        ),
      ).resolves.toEqual({
        state: "unsupported",
        loginAvailable: false,
        authRoot: { present: false, source: "default-gemini-dir", leaseState: "none" },
        blocking: { reason: "active-lease" },
      });
      expect(terminal).not.toHaveBeenCalled();
      expect(execFile).not.toHaveBeenCalled();
    } finally {
      closed.resolve();
    }
  });

  it("rejects when the policy generation changes during verification", async () => {
    const { environment } = fixture();
    let revision = 1;
    verifySignature(() => revision++);
    await expect(prepareAntigravityAccountLogin(environment, () => revision)).rejects.toThrow(
      "session-unavailable",
    );
  });

  it("rejects when the executable changes during verification", async () => {
    const { file, environment } = fixture();
    verifySignature(() => {
      renameSync(file, path.join(root, "old-agy"));
      writeFileSync(file, "replacement executable", { mode: 0o700 });
    });
    await expect(prepareAntigravityAccountLogin(environment, () => 1)).rejects.toThrow(
      "session-unavailable",
    );
  });

  it("does not use a standalone ACP server as a login command", async () => {
    const { environment } = fixture("agy_acp_server.par");
    await expect(prepareAntigravityAccountLogin(environment, () => 1)).rejects.toThrow(
      "antigravity-cli-unavailable",
    );
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each(["linux", "win32"] as const)("rejects login on %s before verifying", async (target) => {
    const { environment } = fixture();
    Object.defineProperty(process, "platform", { ...platform, value: target });
    await expect(prepareAntigravityAccountLogin(environment, () => 1)).rejects.toThrow(
      "platform-unsupported",
    );
    expect(execFile).not.toHaveBeenCalled();
  });
});

function accountFixture() {
  const { environment } = fixture();
  const commands = new Commands();
  const terminal = vi.spyOn(commands, "run").mockResolvedValue({
    bytes: Buffer.alloc(0),
    error: "",
    success: true,
    truncated: false,
    exitCode: 0,
  });
  const policy = { dataDir: root, isEnabled: () => true, launchRevision: () => 1 };
  const authBase = path.join(realpathSync.native(root), ".gemini");
  mkdirSync(authBase);
  function reserve(dataDir = root) {
    const result = beginSharedSlotLease(dataDir, {
      authBase,
      slotId: "private-slot",
      bindingHostId: "private-owner",
      hostInstanceId: "private-host",
    });
    if (result.status !== "reserved") throw new Error("not reserved");
    return result.lease;
  }
  const request = (action: "status" | "login") =>
    localRuntimeAccountReply(
      { id: 42, params: { agent: "antigravity", action } },
      {
        requestAgentAccount: (input) =>
          requestProviderAccount(input, {
            environment,
            commands,
            policy,
            runtime: {},
            launchClaude: vi.fn(),
          }),
      },
    );
  return { request, reserve, terminal, authBase, environment, policy };
}

it.each([
  ["intent", "intent-unsettled"],
  ["active", "active-lease"],
] as const)(
  "blocks an untracked %s slot in both status and launch without retiring it",
  async (state, reason) => {
    const { request, reserve, terminal, authBase } = accountFixture();
    const handle = reserve();
    if (state === "active")
      expect(
        activateSharedSlotLease(root, handle, {
          pid: 40000,
          pgid: 40000,
          startTime: "private-start",
        }),
      ).toBe(true);
    const before = readSharedSlotLease(root, authBase);
    await expect(request("status")).resolves.toEqual({
      jsonrpc: "2.0",
      id: 42,
      result: {
        state: "unsupported",
        loginAvailable: false,
        blocking: { reason },
        authRoot: { present: true, source: "default-gemini-dir", leaseState: state },
      },
    });
    await expect(request("login")).resolves.toEqual({
      jsonrpc: "2.0",
      id: 42,
      error: { code: -32001, message: reason },
    });
    expect(readSharedSlotLease(root, authBase)).toEqual(before);
    expect(terminal).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
    expect(retireSharedSlotLease(root, { ...handle, state })).toBe(true);
    verifySignature();
    await expect(request("status")).resolves.toEqual({
      jsonrpc: "2.0",
      id: 42,
      result: {
        state: "unsupported",
        loginAvailable: true,
        authRoot: { present: true, source: "default-gemini-dir", leaseState: "retired" },
      },
    });
  },
);

it("fails closed without leaking the root when the pending lease loses its directory", async () => {
  const { authBase, request, reserve, terminal } = accountFixture();
  reserve();
  rmSync(authBase, { recursive: true });
  await expect(request("status")).resolves.toEqual({
    jsonrpc: "2.0",
    id: 42,
    result: { state: "unsupported", loginAvailable: false },
  });
  await expect(request("login")).resolves.toEqual({
    jsonrpc: "2.0",
    id: 42,
    error: { code: -32001, message: "account_unavailable" },
  });
  expect(terminal).not.toHaveBeenCalled();
});

it("reports a concurrent login separately from slot occupancy", async () => {
  const { request, environment, terminal } = accountFixture();
  const login = antigravityLoginGate(environment);
  await expect(
    login.gate.launch({ busy: () => false, reserve: () => () => {} }, async () => {
      await expect(request("status")).resolves.toMatchObject({
        result: { loginAvailable: false, blocking: { reason: "login-in-progress" } },
      });
      await expect(request("login")).resolves.toMatchObject({
        error: { message: "login-in-progress" },
      });
      expect(terminal).not.toHaveBeenCalled();
      throw new Error("end fixture");
    }),
  ).rejects.toThrow("end fixture");
});

it.each(["status", "login"] as const)(
  "rechecks the ledger after signature verification for %s",
  async (action) => {
    const { request, environment, reserve } = accountFixture();
    const { gate } = antigravityLoginGate(environment);
    // Avoid platform-specific lock acquisition while exercising the production preflight.
    vi.spyOn(gate, "launch").mockImplementation(async (_lease, launch) => {
      await launch("pending");
    });
    verifySignature(reserve);
    const response = await request(action);
    expect(execFile).toHaveBeenCalledOnce();
    expect(response).toMatchObject(
      action === "status"
        ? {
            result: {
              loginAvailable: false,
              blocking: { reason: "intent-unsettled" },
              authRoot: { leaseState: "intent" },
            },
          }
        : { error: { code: -32001, message: "intent-unsettled" } },
    );
    expect(spawn).not.toHaveBeenCalled();
  },
);

describe.skipIf(process.platform !== "darwin")("Antigravity login ownership and handoff", () => {
  it.each([
    "foreign intent",
    "foreign active",
    "foreign owner with a local retired lease",
    "missing ledger",
    "pending takeover",
    "nonempty marker",
  ] as const)("never infers idle from a %s and leaves ownership unchanged", async (condition) => {
    const { request, reserve, terminal, authBase, policy } = accountFixture();
    const original = realpathSync.native(root);
    acquireAntigravityAuthOwnershipLease(authBase, original).unlock();
    const directory = path.join(authBase, ".agentkib");
    if (condition === "pending takeover" || condition === "nonempty marker") {
      expect(retireSharedSlotLease(root, { ...reserve(), state: "intent" })).toBe(true);
      if (condition === "pending takeover") {
        mkdirSync(path.join(directory, "ledger-takeover-pending-fixture"), { mode: 0o700 });
      } else {
        const marker = readdirSync(directory).find((entry) => entry.startsWith("ledger-"))!;
        writeFileSync(path.join(directory, marker, "unexpected"), "fixture");
      }
    } else if (condition !== "missing ledger") {
      const lease = reserve();
      if (condition === "foreign active")
        expect(
          activateSharedSlotLease(root, lease, { pid: 40000, pgid: 40000, startTime: "fixture" }),
        ).toBe(true);
      policy.dataDir = path.join(original, "another-host");
      mkdirSync(policy.dataDir);
      if (condition === "foreign owner with a local retired lease")
        expect(
          retireSharedSlotLease(policy.dataDir, { ...reserve(policy.dataDir), state: "intent" }),
        ).toBe(true);
    }
    const localBefore = readdirSync(policy.dataDir);
    const before = readdirSync(directory);
    const lease = readSharedSlotLease(root, authBase);
    verifySignature();
    await expect(request("status")).resolves.toMatchObject({
      result: { state: "unsupported", loginAvailable: false },
    });
    await expect(request("login")).resolves.toMatchObject({
      error: { message: "account_unavailable" },
    });
    expect(terminal).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(readdirSync(directory)).toEqual(before);
    expect(readSharedSlotLease(root, authBase)).toEqual(lease);
    expect(readdirSync(policy.dataDir)).toEqual(localBefore);
  });

  it.each(["status", "login"] as const)(
    "rechecks the owner after signing for %s",
    async (action) => {
      const { request, authBase, environment } = accountFixture();
      const other = realpathSync.native(mkdtempSync(path.join(root, "other-")));
      verifySignature(() => acquireAntigravityAuthOwnershipLease(authBase, other).unlock());
      const reply = await request(action);
      expect(execFile).toHaveBeenCalledOnce();
      expect(reply).toMatchObject(
        action === "status"
          ? { result: { loginAvailable: false } }
          : { error: { message: "account_unavailable" } },
      );
      expect(spawn).not.toHaveBeenCalled();
      expect(antigravityLoginGate(environment).busy()).toBe(false);
    },
  );

  it("does not label an untrusted lock directory as a running login", async () => {
    const { request } = accountFixture();
    const parent = path.join(root, ".agentkib");
    mkdirSync(parent);
    chmodSync(parent, 0o770);
    await expect(request("status")).resolves.toMatchObject({ result: { loginAvailable: false } });
    await expect(request("login")).resolves.toMatchObject({
      error: { message: "account_unavailable" },
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(["first", "idle", "retired", "failed"] as const)(
    "passes the real launcher to the terminal exactly once for %s handoff",
    async (condition) => {
      const { request, environment, authBase, reserve } = accountFixture();
      if (condition === "first") rmSync(authBase, { recursive: true });
      if (condition === "retired") {
        acquireAntigravityAuthOwnershipLease(authBase, realpathSync.native(root)).unlock();
        expect(retireSharedSlotLease(root, { ...reserve(), state: "intent" })).toBe(true);
      }
      const { gate, file, busy } = antigravityLoginGate(environment);
      const launch = gate.launch.bind(gate);
      let pending = "";
      vi.spyOn(gate, "launch").mockImplementation((lease, start) =>
        launch(lease, async (reservation) => {
          pending = reservation;
          onTestFinished(() => rmSync(path.dirname(reservation), { recursive: true, force: true }));
          return start(reservation);
        }),
      );
      let script = "";
      vi.mocked(spawn).mockImplementationOnce((_command, args) => {
        const child = new ChildProcess();
        const filename = args!.at(-1)!;
        onTestFinished(() => rmSync(path.dirname(filename), { recursive: true, force: true }));
        script = readFileSync(filename, "utf8");
        queueMicrotask(() => child.emit("exit", condition === "failed" ? 1 : 0));
        return child;
      });
      verifySignature();
      const result = await request("login");
      expect(spawn).toHaveBeenCalledExactlyOnceWith(
        "/usr/bin/open",
        ["-a", "Terminal.app", expect.any(String)],
        expect.any(Object),
      );
      expect(script).toContain(file);
      expect(script).toContain(pending);
      expect(script).toContain("/usr/bin/codesign");
      expect(result).toMatchObject(
        condition === "failed"
          ? { error: { message: "account_unavailable" } }
          : { result: { started: "terminal" } },
      );
      expect(existsSync(pending)).toBe(condition !== "failed");
      expect(busy()).toBe(false);
      expect(existsSync(authBase)).toBe(condition !== "first");
    },
  );
});
