// @vitest-environment node
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  lstatSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { BackendStore } from "../../packages/backend/src/store";
import { readControlReceipt } from "../../packages/backend/src/control-receipt";
import { readSharedSlotLease } from "../../packages/backend/src/sessions/shared-slot-leases";

let composedRuntimeProviders: any;
let d4ObservationBuffer: any;
let transportFrameObservations: Array<{ method: string; state: string }> = [];
let transportPreserveKill: (() => void) | undefined;
let transportPreserveArmed = false;
let transportPreserveRequestId: string | undefined;

const AUTH_SOURCE =
  "/tmp/ak-agy-authlogin.rECbwC/home/.gemini/antigravity-cli/antigravity-oauth-token-unified";
const deviceId = "agy-smoke-driver";
const workspaceId = "agy-smoke-workspace";
const sourceIdentity = (file: string) => {
  const stat = statSync(file, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function eventually<T>(
  read: () => T | Promise<T>,
  ok: (value: T) => boolean,
  timeout = 30_000,
): Promise<T> {
  const until = Date.now() + timeout;
  let value = await read();
  while (!ok(value) && Date.now() < until) {
    await sleep(250);
    value = await read();
  }
  return value;
}

function fileStat(file: string) {
  if (!existsSync(file)) return { exists: false };
  const stat = statSync(file);
  return { exists: true, mode: stat.mode & 0o777, size: stat.size };
}

function observedAgyProcessIdentity(executable: string): string | undefined {
  const result = spawnSync("/bin/ps", ["-axww", "-o", "pid=", "-o", "ppid=", "-o", "comm="], {
    encoding: "utf8",
  });
  if (result.status !== 0 || !result.stdout) return;
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (!match || match[3] !== executable) continue;
    return `${match[1]}:${match[2]}:${match[3]}`;
  }
}

function scanPhysicalFiles(root: string): string[] {
  const result: string[] = [];
  const visit = (directory: string) => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (/\.(db|db-wal|pb)$/.test(entry.name)) result.push(full);
    }
  };
  visit(root);
  return result.sort();
}

function redactedHash(value: unknown): string {
  return createHash("sha256").update(String(value)).digest("hex");
}

function sqliteEvidenceSnapshot(
  dataDir: string,
  evidenceDir: string,
  label: string,
  requestId: string,
) {
  const file = path.join(dataDir, "codex-managed", "executions.sqlite");
  const snapshot: Record<string, unknown> = {
    label,
    file: file.replace(dataDir, "<dataDir>"),
    file_stat: fileStat(file),
    schema: [],
    managed_command: null,
  };
  if (!existsSync(file)) {
    writeFileSync(
      path.join(evidenceDir, `preserve-${label}-sqlite.json`),
      JSON.stringify(snapshot, null, 2),
    );
    return snapshot;
  }
  const database = new DatabaseSync(file);
  try {
    snapshot.schema = database
      .prepare(
        "SELECT name, type, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((row: any) => ({ name: row.name, type: row.type, sql: row.sql }));
    const row = database
      .prepare(
        "SELECT request_id,session_id,device_id,fingerprint,phase,result,evidence,claim_version FROM managed_commands WHERE request_id=?",
      )
      .get(requestId) as any;
    if (row) {
      snapshot.managed_command = {
        request_id_hash: redactedHash(row.request_id),
        session_id_hash: redactedHash(row.session_id),
        device_id_hash: redactedHash(row.device_id),
        fingerprint_hash: redactedHash(row.fingerprint),
        phase: row.phase,
        result_hash: redactedHash(row.result),
        evidence_hash: redactedHash(row.evidence),
        claim_version: row.claim_version,
      };
    }
  } finally {
    database.close();
  }
  writeFileSync(
    path.join(evidenceDir, `preserve-${label}-sqlite.json`),
    JSON.stringify(snapshot, null, 2),
  );
  return snapshot;
}

function originBindingSnapshot(dataDir: string, sessionId: string) {
  const file = path.join(dataDir, "codex-managed", "executions.sqlite");
  if (!existsSync(file)) return null;
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const row = database
      .prepare(
        `SELECT session_id,create_request_id,native_id,device_id,workspace_id,runtime_boot_id,
          cli_database_identity,request_fingerprint,claim_id,origin_state
         FROM managed_session_origins WHERE session_id=?`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return Object.fromEntries(
      Object.entries(row).map(([key, value]) =>
        key.endsWith("_id") || key.endsWith("_identity") || key === "request_fingerprint"
          ? [key, redactedHash(value)]
          : [key, value],
      ),
    );
  } finally {
    database.close();
  }
}

function runMutation(
  root: string,
  name: string,
  file: string,
  needle: string,
  replacement: string,
  testName: string,
  evidenceDir: string,
) {
  const source = readFileSync(file, "utf8");
  if (!source.includes(needle))
    return { name, result: "not-run", exit_code: null, reason: "production callsite not found" };
  writeFileSync(file, source.replace(needle, replacement));
  try {
    const desktopModules = path.join(root, "apps/desktop/node_modules");
    const vitest = path.join(
      lstatSync(desktopModules).isSymbolicLink() ? realpathSync(desktopModules) : desktopModules,
      ".bin/vitest",
    );
    const log = spawnSync(
      vitest,
      ["run", "test/antigravity-shared-worker-host.test.ts", "-t", testName, "--reporter", "dot"],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 120_000,
        env: {
          ...process.env,
          PNPM_TASK_STATE_DIR: path.join(root, ".task-state"),
          npm_config_state_dir: path.join(root, ".task-state"),
        },
      },
    );
    writeFileSync(path.join(evidenceDir, `${name}.stdout.txt`), log.stdout ?? "");
    writeFileSync(path.join(evidenceDir, `${name}.stderr.txt`), log.stderr ?? "");
    writeFileSync(
      path.join(evidenceDir, `${name}.exit.json`),
      JSON.stringify(
        { exit_code: log.status, signal: log.signal, error: log.error?.message },
        null,
        2,
      ),
    );
    return {
      name,
      result: log.status === 0 ? "green" : "red",
      exit_code: log.status,
      stdout_file: path.join(evidenceDir, `${name}.stdout.txt`),
      stderr_file: path.join(evidenceDir, `${name}.stderr.txt`),
    };
  } finally {
    writeFileSync(file, source);
  }
}

const ATTACH_ROOT_WITNESS_TEST = "agy harness temporary attach root witness";
const ATTACH_ROOT_WITNESS_SOURCE = `
it("${ATTACH_ROOT_WITNESS_TEST}", async () => {
  const f = fixture();
  const created = await f.create();
  await f.finishTurn(created.sessionId);
  expect(f.confirmExit()).toBe(true);
  const live = await f.live(created.sessionId);
  const requestId = randomUUID();
  await expect(
    f.web.managedControl({
      operation: "send",
      sessionId: created.sessionId,
      requestId,
      deviceId,
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      experimentalEnabled: true,
      text: "temporary attach witness",
    }),
  ).resolves.toMatchObject({ accepted: true });
  expect(f.web.antigravityD4SessionObservation.rootEvents).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ operation: "attach", sessionId: created.sessionId }),
    ]),
  );
});
`;

function runAttachRootMutation(root: string, providerFile: string, evidenceDir: string) {
  const testFile = path.join(root, "apps/desktop/test/antigravity-shared-worker-host.test.ts");
  const original = readFileSync(testFile, "utf8");
  writeFileSync(
    testFile,
    `${original}${ATTACH_ROOT_WITNESS_SOURCE.replace("${ATTACH_ROOT_WITNESS_TEST}", ATTACH_ROOT_WITNESS_TEST)}`,
  );
  try {
    return runMutation(
      root,
      "remove-attach-root-observer",
      providerFile,
      'if (operation === "attach") observeAttach(this.host, sessionId, target, version);',
      "",
      ATTACH_ROOT_WITNESS_TEST,
      evidenceDir,
    );
  } finally {
    writeFileSync(testFile, original);
  }
}

describe("AGY shallow acceptance production driver", () => {
  it("runs the six-stage production driver and emits provenance, not verdicts", async () => {
    const root = realpathSync(mkdtempSync(path.join("/tmp", "ak-agy-smoke-driver-")));
    const evidenceDir = process.env.AGY_SMOKE_EVIDENCE_DIR ?? path.join(root, "evidence");
    mkdirSync(evidenceDir, { recursive: true });
    const suppliedHome = process.env.AGY_SMOKE_HOME;
    const facilityToken = process.env.AGY_SMOKE_AUTH_TOKEN;
    const home = facilityToken
      ? path.join(root, "home")
      : suppliedHome
        ? realpathSync(suppliedHome)
        : path.join(root, "home");
    const dataDir = path.join(root, "data");
    const workspace = path.join(root, "workspace");
    const authBase = path.join(home, ".gemini");
    const hostPath = process.env.PATH ?? "/usr/bin:/bin";
    mkdirSync(path.join(authBase, "antigravity-cli"), { recursive: true });
    if (facilityToken && existsSync(facilityToken)) {
      copyFileSync(
        facilityToken,
        path.join(authBase, "antigravity-cli", "antigravity-oauth-token-unified"),
      );
    }
    mkdirSync(workspace, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      path.join(dataDir, "preferences.json"),
      JSON.stringify({
        mcp_network: { port: 47654, lan_enabled: false, lan_risk_accepted: false },
      }),
    );
    if (!suppliedHome) {
      copyFileSync(
        AUTH_SOURCE,
        path.join(authBase, "antigravity-cli", "antigravity-oauth-token-unified"),
      );
    }
    const environment = {
      HOME: home,
      USERPROFILE: home,
      PATH: `/Users/${process.env.USER ?? "kouzen"}/.local/bin:${hostPath}`,
      AGENTKIB_APP_FLAVOR: "ai.agentkib.dev",
      AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      AGY_SMOKE_HOME_SOURCE: suppliedHome ? "facility" : "generated",
      ...(process.env.AGY_SMOKE_SHARED_OWNER === "1"
        ? {}
        : { AGENTKIB_ANTIGRAVITY_SUPPORT: "shallow" }),
    };
    Object.assign(process.env, environment);
    const seedStore = new BackendStore(path.join(dataDir, "agentkib.db"));
    seedStore.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
      workspaceId,
      workspace,
      "AGY smoke",
      "healthy",
      new Date().toISOString(),
    );
    seedStore.close();
    const physicalBefore = scanPhysicalFiles(home);
    composedRuntimeProviders = undefined;
    d4ObservationBuffer = undefined;
    transportFrameObservations = [];
    transportPreserveKill = undefined;
    transportPreserveArmed = false;
    transportPreserveRequestId = undefined;
    vi.doMock("../../packages/backend/src/d4/session-host-observer", async () => {
      const actual = await vi.importActual<any>(
        "../../packages/backend/src/d4/session-host-observer",
      );
      return {
        ...actual,
        createD4SessionObservationBuffer: () => {
          d4ObservationBuffer = actual.createD4SessionObservationBuffer();
          return d4ObservationBuffer;
        },
      };
    });
    vi.doMock("../../packages/backend/src/agents/antigravity/admission-trace", async () => {
      const actual = await vi.importActual<any>(
        "../../packages/backend/src/agents/antigravity/admission-trace",
      );
      return {
        ...actual,
        traceAntigravityFrame: (method: unknown) => {
          const trace = actual.traceAntigravityFrame(method);
          if (!trace) return trace;
          return (state: string) => {
            transportFrameObservations.push({ method: String(method), state });
            if (
              transportPreserveArmed &&
              method === "session/prompt" &&
              state === "possibly-written"
            )
              transportPreserveKill?.();
            return trace(state);
          };
        },
      };
    });
    vi.doMock("../../packages/backend/src/sessions/runtime-providers", async () => {
      const actual = await vi.importActual<any>(
        "../../packages/backend/src/sessions/runtime-providers",
      );
      return {
        ...actual,
        assembleRuntimeProviders: (...args: any[]) => {
          composedRuntimeProviders = actual.assembleRuntimeProviders(...args);
          return composedRuntimeProviders;
        },
      };
    });
    const { TypeScriptBackend } = await import("../../packages/backend/src/index");
    const backend = new TypeScriptBackend(environment);
    const rpc = async (request: Record<string, unknown>) => {
      const response = await backend.handleAsync({
        jsonrpc: "2.0",
        id: randomUUID(),
        ...request,
      });
      if (response.error) throw new Error(JSON.stringify(response.error));
      return response.result as Record<string, unknown>;
    };
    await rpc({ method: "backend.initialize", params: { dataDir } });
    const request = async (operation: string, fields: Record<string, unknown>) =>
      rpc({
        method: "session.request",
        params: {
          host: {
            request: { operation, ...fields },
          },
        },
      });
    const web = () => composedRuntimeProviders as any;
    const rows: Record<string, unknown>[] = [];
    const strictShallow = environment.AGENTKIB_ANTIGRAVITY_SUPPORT === "shallow";
    const sharedOwner = process.env.AGY_SMOKE_SHARED_OWNER === "1";
    try {
      const ps = spawnSync("/bin/ps", ["-axww", "-o", "pid=", "-o", "ppid=", "-o", "comm="], {
        encoding: "utf8",
      });
      writeFileSync(path.join(evidenceDir, "writer-process-table.txt"), ps.stdout ?? "");
      const executable = "/Users/kouzen/.local/bin/agy";
      const signatureLog = path.join(evidenceDir, "codesign-verify.txt");
      const signature = spawnSync(
        "/usr/bin/codesign",
        [
          "--verify",
          "--strict",
          "--arch=arm64",
          '-R=anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"',
          executable,
        ],
        { encoding: "utf8" },
      );
      writeFileSync(signatureLog, `${signature.stdout ?? ""}\n${signature.stderr ?? ""}`);
      const createRequestId = randomUUID();
      const created = (await request("provider-create", {
        agent: "antigravity",
        requestId: createRequestId,
        deviceId,
        workspaceId,
        prompt: "AGY smoke create, answer briefly",
      })) as Record<string, unknown>;
      writeFileSync(path.join(evidenceDir, "create-result.json"), JSON.stringify(created, null, 2));
      const sessionId = typeof created.sessionId === "string" ? created.sessionId : "";
      const lease = readSharedSlotLease(dataDir, authBase);
      const observedProcessIdentity = observedAgyProcessIdentity(executable);
      if (!sessionId) {
        rows.push({
          stage: "launch",
          executable_path: "/Users/kouzen/.local/bin/agy",
          signature_ok: false,
          process_identity: observedProcessIdentity ?? "",
          process_identity_source: observedProcessIdentity ? "ps-after-create" : "unavailable",
          handshake_ok: false,
          runtimeBootId: created.runtimeBootId,
          production_entrypoint: true,
          support_tier: strictShallow ? "shallow" : undefined,
          owner_path: sharedOwner ? "shared" : "private",
          production_callsite:
            "WebReadRequests.sessionProviderCreate -> AntigravitySessionProvider.create",
          returned: created,
          physical_files_before: physicalBefore,
          physical_files_after: scanPhysicalFiles(home),
          isolated_root: root,
        });
        rows.push({
          stage: "create",
          request_id: createRequestId,
          production_entrypoint: true,
          production_callsite: "WebReadRequests.sessionProviderCreate",
          returned: created,
          status: "blocked",
        });
        for (const stage of ["continue", "reject", "preserve", "prove"])
          rows.push({
            stage,
            status: "blocked",
            reason: "create did not return a native session identity",
            production_entrypoint: true,
            production_callsite: "not reached",
          });
        const output = path.join(evidenceDir, "production-driver-independent.jsonl");
        writeFileSync(output, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
        writeFileSync(
          path.join(evidenceDir, "driver-run.json"),
          JSON.stringify(
            {
              strict_shallow: strictShallow,
              output,
              stages: rows.map((row) => row.stage),
              status: "blocked-before-continue",
              reason: created.reason,
              owner_path: sharedOwner ? "shared" : "private",
            },
            null,
            2,
          ),
        );
        return;
      }
      const persistedStore = new BackendStore(path.join(dataDir, "agentkib.db"));
      const nativeId =
        typeof created.nativeId === "string"
          ? created.nativeId
          : persistedStore.sessions.nativeRefHint(sessionId);
      persistedStore.close();
      const slotLease = readSharedSlotLease(dataDir, authBase);
      const slotDir = slotLease?.slotId
        ? path.join(dataDir, "antigravity", "shared-slots", slotLease.slotId)
        : "";
      const tokenStat = slotDir
        ? fileStat(path.join(slotDir, "antigravity-oauth-token-unified"))
        : { exists: false };
      const observation = d4ObservationBuffer as
        | { events: unknown[]; rootEvents: unknown[]; writeEvents: unknown[] }
        | undefined;
      if (!observation) {
        const output = path.join(evidenceDir, "production-driver-independent.jsonl");
        rows.push({
          stage: "launch",
          executable_path: executable,
          signature_ok: signature.status === 0,
          process_identity: lease?.process
            ? `${lease.process.pid}:${lease.process.pgid}:${lease.process.startTime}`
            : "unavailable",
          handshake_ok: false,
          runtimeBootId: String(created.runtimeBootId ?? "unknown"),
          status: "blocked",
          reason: "D4 observation sink unavailable on production WebReadRequests",
          production_entrypoint: true,
          production_callsite: "TypeScriptBackend.#withWebRead -> assembleRuntimeProviders",
          composition_captured: Boolean(web()),
          composed_keys: web() ? Object.keys(web()) : [],
          composed_own_names: web() ? Object.getOwnPropertyNames(web()) : [],
          composed_proto_names: web()
            ? Object.getOwnPropertyNames(Object.getPrototypeOf(web()))
            : [],
        });
        for (const stage of ["create", "continue", "reject", "preserve", "prove"])
          rows.push({
            stage,
            status: "blocked",
            reason: "D4 observation sink unavailable",
            production_entrypoint: true,
            production_callsite: "not reached",
          });
        writeFileSync(output, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
        writeFileSync(
          path.join(evidenceDir, "driver-run.json"),
          JSON.stringify(
            {
              strict_shallow: strictShallow,
              owner_path: sharedOwner ? "shared" : "private",
              output,
              status: "blocked-observation-sink",
            },
            null,
            2,
          ),
        );
        return;
      }
      const sessionEvents = observation.events;
      const rootEvents = observation.rootEvents;
      const writeEvents = observation.writeEvents;
      const launchLive = sessionId
        ? ((await request("live", { sessionId, experimentalEnabled: true })) as Record<
            string,
            unknown
          >)
        : {};
      rows.push({
        stage: "launch",
        executable_path: executable,
        signature_ok: signature.status === 0,
        signature_exit_code: signature.status,
        signature_log: signatureLog,
        process_identity: lease?.process
          ? `${lease.process.pid}:${lease.process.pgid}:${lease.process.startTime}`
          : (observedProcessIdentity ?? ""),
        process_identity_source: lease?.process ? "shared-slot-lease" : "ps-after-create",
        handshake_ok: sessionEvents.some((event) => event.kind === "new"),
        runtimeBootId: launchLive.runtimeBootId,
        production_entrypoint: true,
        production_callsite:
          "WebReadRequests.sessionProviderCreate -> AntigravitySessionProvider.create -> AntigravityManagedRunner.connect",
        auth_supply: {
          source_stat: fileStat(
            path.join(authBase, "antigravity-cli", "antigravity-oauth-token-unified"),
          ),
          slot_stat: tokenStat,
        },
      });
      const createFrames = writeEvents.filter(
        (event) => event.phase === "native-frame" && event.method === "session/prompt",
      ).length;
      const createRoot = rootEvents.find(
        (event) => event.operation === "create" && event.requestId === createRequestId,
      );
      const originBinding = originBindingSnapshot(dataDir, sessionId);
      rows.push({
        stage: "create",
        native_session_id: nativeId,
        request_id: createRequestId,
        workspace,
        native_prompt_count: createFrames,
        root_witness: createRoot,
        origin_binding: originBinding,
        origin_binding_matches_create:
          originBinding?.session_id === redactedHash(sessionId) &&
          originBinding?.create_request_id === redactedHash(createRequestId) &&
          originBinding?.native_id === redactedHash(nativeId),
        production_callsite: "AntigravitySessionProvider.create -> AntigravityManagedRunner.send",
      });
      if (!sessionId || !nativeId) throw new Error("create did not return a session identity");

      const idle = await eventually(
        () => request("live", { sessionId, experimentalEnabled: true }),
        (value) => value.status === "idle",
      );
      const capability = (await request("capabilities", {
        sessionId,
        experimentalEnabled: true,
      })) as Record<string, unknown>;
      const continueRequestId = randomUUID();
      const writeStart = writeEvents.length;
      const rootStart = rootEvents.length;
      const originBeforeContinue = originBindingSnapshot(dataDir, sessionId);
      const continued = (await request("send", {
        sessionId,
        requestId: continueRequestId,
        deviceId,
        runtimeBootId: idle.runtimeBootId,
        expectedRevision: idle.revision,
        experimentalEnabled: true,
        text: "AGY smoke continue, answer briefly",
      })) as Record<string, unknown>;
      const receipt = readControlReceipt(dataDir, { requestId: continueRequestId, deviceId });
      const afterContinue = await eventually(
        () => request("live", { sessionId, experimentalEnabled: true }),
        (value) => value.status === "idle" || value.status === "outcome-unknown",
      );
      const continuedReceipt = readControlReceipt(dataDir, {
        requestId: continueRequestId,
        deviceId,
      });
      rows.push({
        stage: "continue",
        native_session_id: nativeId,
        runtimeBootId: idle.runtimeBootId,
        workspace,
        supportTier: capability.supportTier,
        accepted: continued.accepted === true,
        completed:
          continuedReceipt.completionObserved === true || continuedReceipt.ack?.completed === true,
        returned: continued,
        receipt: continuedReceipt,
        live_after: afterContinue,
        request_ids: [continueRequestId],
        native_frame_count: writeEvents
          .slice(writeStart)
          .filter((event) => event.phase === "native-frame" && event.method === "session/prompt")
          .length,
        root_events: rootEvents.slice(rootStart),
        origin_binding: originBeforeContinue,
        origin_binding_matches_create:
          originBeforeContinue?.session_id === redactedHash(sessionId) &&
          originBeforeContinue?.native_id === redactedHash(nativeId),
        production_callsite:
          "WebReadRequests.managedControl -> AntigravitySessionProvider.control -> AntigravityManagedRunner.send",
      });

      const trajectory =
        slotDir && nativeId ? path.join(slotDir, "conversations", `${nativeId}.db`) : "";
      const beforePhysical = trajectory ? sourceIdentity(trajectory) : undefined;
      let replacedPhysical: string | undefined;
      if (trajectory) {
        renameSync(trajectory, `${trajectory}.replaced`);
        copyFileSync(`${trajectory}.replaced`, trajectory);
        replacedPhysical = sourceIdentity(trajectory);
      }
      const rejectLive = (await request("live", {
        sessionId,
        experimentalEnabled: true,
      })) as Record<string, unknown>;
      const rejectStart = writeEvents.length;
      const rejected = (await request("send", {
        sessionId,
        requestId: randomUUID(),
        deviceId,
        runtimeBootId: rejectLive.runtimeBootId,
        expectedRevision: rejectLive.revision,
        experimentalEnabled: true,
        text: "must reject replaced physical source",
      })) as Record<string, unknown>;
      if (trajectory) {
        rmSync(trajectory);
        renameSync(`${trajectory}.replaced`, trajectory);
      }
      rows.push({
        stage: "reject",
        mismatch_dimension: "physicalLibraryIdentity",
        reason: rejected.reason,
        request_id: rejected.requestId,
        native_frame_count: writeEvents
          .slice(rejectStart)
          .filter((event) => event.phase === "native-frame").length,
        state: rejected.accepted === false ? "fenced" : "open",
        production_callsite:
          "WebReadRequests.managedControl -> AntigravitySessionProvider.#prepareControl -> dispatch-store physical identity check",
        expected_physical: beforePhysical,
        observed_physical: replacedPhysical,
        returned: rejected,
      });

      const preserveRequestId = randomUUID();
      const preserveWriteStart = writeEvents.length;
      const preserveTransportStart = transportFrameObservations.length;
      transportPreserveRequestId = preserveRequestId;
      const preserveLive = (await request("live", {
        sessionId,
        experimentalEnabled: true,
      })) as Record<string, unknown>;
      const preserveAttempt = request("send", {
        sessionId,
        requestId: preserveRequestId,
        deviceId,
        runtimeBootId: preserveLive.runtimeBootId,
        expectedRevision: preserveLive.revision,
        experimentalEnabled: true,
        text: "AGY smoke preserve unknown",
      });
      transportPreserveArmed = true;
      let preserveLease = readSharedSlotLease(dataDir, authBase);
      let preKillSnapshot: unknown;
      transportPreserveKill = () => {
        const database = new DatabaseSync(path.join(dataDir, "codex-managed", "executions.sqlite"));
        let currentPhase: unknown;
        try {
          currentPhase = database
            .prepare("SELECT phase FROM managed_commands WHERE request_id=?")
            .get(preserveRequestId)?.phase;
        } finally {
          database.close();
        }
        if (currentPhase !== "dispatched") return;
        preKillSnapshot ??= sqliteEvidenceSnapshot(
          dataDir,
          evidenceDir,
          "before-kill",
          preserveRequestId,
        );
        if (preserveLease?.process) {
          try {
            process.kill(-preserveLease.process.pgid, "SIGTERM");
          } catch {
            // The production owner may have already confirmed group exit.
          }
        }
      };
      let phase: unknown;
      for (let attempt = 0; attempt < 40; attempt++) {
        const database = new DatabaseSync(path.join(dataDir, "codex-managed", "executions.sqlite"));
        try {
          phase = database
            .prepare("SELECT phase FROM managed_commands WHERE request_id=?")
            .get(preserveRequestId)?.phase;
        } finally {
          database.close();
        }
        if (phase === "dispatched") {
          break;
        }
        if (phase === "resolved") break;
        await sleep(250);
      }
      preserveLease = readSharedSlotLease(dataDir, authBase);
      if (preserveLease?.process) transportPreserveKill?.();
      transportPreserveKill = undefined;
      transportPreserveArmed = false;
      transportPreserveRequestId = undefined;
      const preserveReturned = (await preserveAttempt) as Record<string, unknown>;
      const preserveReceipt = readControlReceipt(dataDir, {
        requestId: preserveRequestId,
        deviceId,
      });
      const postKillSnapshot = sqliteEvidenceSnapshot(
        dataDir,
        evidenceDir,
        "after-kill",
        preserveRequestId,
      );
      const preserveTransportFrames = transportFrameObservations.filter(
        (event, index) => index >= preserveTransportStart && event.method === "session/prompt",
      );
      const preserveD4Frames = writeEvents
        .slice(preserveWriteStart)
        .filter(
          (event) => event.phase === "native-frame" && event.method === "session/prompt",
        ).length;
      const writeAfterKillStart = writeEvents.length;
      let writeAfterKill: Record<string, unknown> | undefined;
      try {
        const afterKillLive = (await request("live", {
          sessionId,
          experimentalEnabled: true,
        })) as Record<string, unknown>;
        writeAfterKill = (await request("send", {
          sessionId,
          requestId: randomUUID(),
          deviceId,
          runtimeBootId: afterKillLive.runtimeBootId,
          expectedRevision: afterKillLive.revision,
          experimentalEnabled: true,
          text: "must remain write-locked after owner death",
        })) as Record<string, unknown>;
      } catch (error) {
        writeAfterKill = {
          accepted: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      let projectionRead = false;
      let projectionError: string | undefined;
      let projectionRetryRead = false;
      let projectionRetryError: string | undefined;
      let projectionAttempts = 0;
      let projectionWaitMs = 0;
      for (let attempt = 0; attempt < 11; attempt++) {
        projectionAttempts++;
        try {
          await request("events", { sessionId, cursor: null, limit: 100, retainCursor: false });
          projectionRead = true;
          projectionRetryRead = attempt > 0;
          break;
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          if (!projectionError) projectionError = detail;
          projectionRetryError = detail;
          const retryable =
            detail.includes("session-busy") || detail.includes("history-read-failed");
          if (!retryable || attempt === 10) break;
          await sleep(1_000);
          projectionWaitMs += 1_000;
        }
      }
      rows.push({
        stage: "preserve",
        outcome: preserveReceipt.status ?? preserveReturned.controlOutcome ?? "unknown",
        request_id: preserveRequestId,
        ledger_phase: phase,
        receipt: preserveReceipt,
        returned: preserveReturned,
        projection_read: projectionRead,
        projection_error: projectionError,
        projection_retry_read: projectionRetryRead,
        projection_retry_error: projectionRetryError,
        projection_attempts: projectionAttempts,
        projection_wait_ms: projectionWaitMs,
        draft_present: preKillSnapshot !== undefined,
        pre_kill_sqlite_snapshot: preKillSnapshot,
        post_kill_sqlite_snapshot: postKillSnapshot,
        transport_native_frame_count: preserveTransportFrames.filter(
          (event) => event.method === "session/prompt" && event.state === "possibly-written",
        ).length,
        d4_native_frame_count: preserveD4Frames,
        frame_counts_match:
          preserveD4Frames ===
          preserveTransportFrames.filter(
            (event) => event.method === "session/prompt" && event.state === "possibly-written",
          ).length,
        write_after_kill: writeAfterKill,
        write_after_kill_native_frame_count: writeEvents
          .slice(writeAfterKillStart)
          .filter((event) => event.phase === "native-frame" && event.method === "session/prompt")
          .length,
        transport_frame_observations: preserveTransportFrames,
        diagnostic_present: Boolean(preserveReceipt.found),
        auto_retry: false,
        cleared: false,
        production_callsite:
          "WebReadRequests.managedControl -> managed ledger -> D4 receipt observer -> history projection",
      });

      const repoRoot = realpathSync(process.env.AGY_REPO_ROOT ?? process.cwd());
      const providerFile = path.join(
        repoRoot,
        "packages/backend/src/agents/antigravity/session-provider.ts",
      );
      const writerFile = path.join(
        repoRoot,
        "packages/backend/src/agents/antigravity/d4-root-writer.ts",
      );
      const mutations = [
        runMutation(
          repoRoot,
          "remove-create-root-observer",
          providerFile,
          "observeCreateRoot(this.host, this.host.runtimeBootId, request, record!);",
          "",
          "observes final write roots",
          evidenceDir,
        ),
        runMutation(
          repoRoot,
          "mutate-physical-identity",
          writerFile,
          'record.idleCliVersion.cliDatabaseIdentity ?? "",',
          '"mutated-physical-library",',
          "observes final write roots",
          evidenceDir,
        ),
        runAttachRootMutation(repoRoot, providerFile, evidenceDir),
        runMutation(
          repoRoot,
          "remove-origin-persistence",
          path.join(repoRoot, "packages/backend/src/agents/antigravity/create-first-write.ts"),
          "if (database.isTransaction && outcome.accepted === true && record) {",
          "if (false && outcome.accepted === true && record) {",
          "persists the real session origin from the production create settlement",
          evidenceDir,
        ),
        runMutation(
          repoRoot,
          "remove-origin-read",
          path.join(
            repoRoot,
            "packages/backend/src/agents/antigravity/continuation-eligibility.ts",
          ),
          "if (origin) {",
          "if (false && origin) {",
          "production continuation when the durable origin native identity changes",
          evidenceDir,
        ),
        runMutation(
          repoRoot,
          "bypass-origin-native-identity",
          path.join(
            repoRoot,
            "packages/backend/src/agents/antigravity/continuation-eligibility.ts",
          ),
          "origin.nativeId !== record.nativeId",
          "false",
          "refuses production continuation when the durable origin native identity changes",
          evidenceDir,
        ),
      ];
      rows.push({
        stage: "prove",
        mutation_cases: mutations,
        all_mutations_red:
          mutations.length === 6 && mutations.every((mutation) => mutation.result === "red"),
        production_callsite: "temporary production-callsite mutation runner",
      });

      const output = path.join(evidenceDir, "production-driver-independent.jsonl");
      writeFileSync(output, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
      writeFileSync(
        path.join(evidenceDir, "driver-run.json"),
        JSON.stringify(
          {
            main: "runtime-worktree",
            strict_shallow: environment.AGENTKIB_ANTIGRAVITY_SUPPORT === "shallow",
            owner_path: sharedOwner ? "shared" : "private",
            output,
            stages: rows.map((row) => row.stage),
          },
          null,
          2,
        ),
      );
      console.log(
        JSON.stringify({
          output,
          stages: rows.map((row) => row.stage),
          strict_shallow: environment.AGENTKIB_ANTIGRAVITY_SUPPORT === "shallow",
        }),
      );
    } finally {
      await backend.close();
      if (process.env.AGY_SMOKE_KEEP_ROOT !== "1") {
        try {
          rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        } catch (error) {
          writeFileSync(
            path.join(evidenceDir, "cleanup-error.json"),
            JSON.stringify({ message: error instanceof Error ? error.message : String(error) }),
          );
        }
      } else writeFileSync(path.join(evidenceDir, "kept-root.txt"), root);
    }
  }, 300_000);
});
