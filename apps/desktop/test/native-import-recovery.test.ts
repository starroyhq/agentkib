import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Commands } from "../../../packages/backend/src/commands";
import * as resolution from "../../../packages/backend/src/command-resolution";
import { BackendStore } from "../../../packages/backend/src/store";
import { canonicalize } from "../../../packages/backend/src/paths";
import { fingerprintSessionDocument } from "../../../packages/backend/src/session-handoff";
import type { DocumentOptions, SessionDocument } from "../../../packages/backend/src/session-model";
import type { NativeSession } from "../../../packages/backend/src/session-store";
import { HandoffWork } from "../../../packages/backend/src/handoff-work";
import {
  executeHandoffRead,
  type HandoffReadKind,
  type HandoffReadInput,
  type HandoffReadOutput,
} from "../../../packages/backend/src/handoff-read-tasks";
import { TaskContext, type TaskWorkspace } from "../../../packages/backend/src/task-executor";
import {
  inspectNativeImportTarget,
  planNativeImport,
  continueNativeImport,
  reconcileNativeImport,
  nativeImportLaunchInfo,
  NativeImportOutcomeUnknownError,
  type NativeImportPlan,
} from "../../../packages/backend/src/session-native-import-owner";

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const action of cleanup.splice(0).reverse()) action();
});
async function fixture(includePreCompactionHistory = false) {
  const root = canonicalize(mkdtempSync(path.join(os.tmpdir(), "native-recovery-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project"),
    data = path.join(root, "data"),
    home = path.join(root, "home");
  mkdirSync(project);
  mkdirSync(home);
  const env = { HOME: home, USERPROFILE: home, PATH: path.join(root, "bin") };
  const store = new BackendStore(path.join(data, "agentkib.db"));
  cleanup.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,manifest_workspace_id,status,last_discovered_at) VALUES(?,?,?,?,?,?)",
    "registered",
    project,
    "Fixture",
    "legacy",
    "healthy",
    "2026-10-07T00:00:00Z",
  );
  const nativeSource: NativeSession = {
    native_ref: "source",
    agent: "claude-code",
    title: null,
    created_at: null,
    updated_at: null,
    message_count: 2,
    git_branch: null,
    archived: false,
    sidechain: false,
    availability: "readable",
    origin: "interactive",
  };
  store.sessions.sync("registered", "claude-code", [nativeSource]);
  const document: SessionDocument = {
    schema_version: 1,
    source: { agent: "claude-code", workspace_id: "legacy" },
    turns: [
      { id: "u", role: "user", blocks: [{ type: "text", text: "Unique source marker 83eac8" }] },
      {
        id: "a",
        role: "assistant",
        blocks: [{ type: "text", text: "Decision: preserve append-only history." }],
      },
    ],
    losses: [],
    redaction_count: 0,
  };
  // A compacted source reads differently with and without the earlier history.
  const withHistory: SessionDocument = {
    ...document,
    turns: [
      {
        id: "old",
        role: "user",
        blocks: [{ type: "text", text: "Earlier history marker 5b1c9e" }],
      },
      ...document.turns,
    ],
  };
  const reviewed = includePreCompactionHistory ? withHistory : document;
  const requested: Array<DocumentOptions | undefined> = [];
  let beforeSourceRead: (() => void) | undefined;
  const sessions = {
    document: async (_id: string, options?: DocumentOptions) => {
      requested.push(options);
      beforeSourceRead?.();
      return structuredClone(options?.includePreCompactionHistory ? withHistory : document);
    },
  };
  const executable = path.join(root, "opencode");
  writeFileSync(executable, "fixture", { mode: 0o755 });
  vi.spyOn(resolution, "resolveCommand").mockReturnValue(executable);
  const commands = new Commands();
  cleanup.push(() => commands.close());
  let attempts = 0,
    lost = false;
  let beforeCommand: ((args: string[]) => void) | undefined;
  const exported = path.join(root, "export.json");
  vi.spyOn(commands, "run").mockImplementation(async (_program, args) => {
    beforeCommand?.(args);
    let text = "";
    if (args[0] === "--version") text = "1.18.32";
    else if (args[0] === "debug") text = JSON.stringify({ model: "fixture/model" });
    else if (args[0] === "import") {
      attempts++;
      writeFileSync(exported, readFileSync(args[1]!));
      if (lost) throw new Error("reply lost after native commit");
    } else if (args[0] === "export") text = readFileSync(exported, "utf8");
    else throw new Error("Unexpected command: " + args.join(" "));
    return { bytes: Buffer.from(text), success: true, truncated: false, error: "", exitCode: 0 };
  });
  const snapshot = await inspectNativeImportTarget("opencode", reviewed, project, commands, env);
  const plan = await planNativeImport(
    data,
    project,
    "legacy",
    store.sessions.id("claude-code", "source"),
    fingerprintSessionDocument(reviewed),
    "opencode",
    reviewed,
    snapshot,
    includePreCompactionHistory,
  );
  const envelope = {
    changeSet: plan.change_set,
    launchRequest: plan.launch_request,
    approveHome: true,
  };
  const receipt = path.join(path.dirname(plan.change_set.changes[0]!.target), "receipt.json");
  const proceed = () =>
    continueNativeImport(envelope, sessions, store.sessions, store, data, env, commands);
  const recover = () => reconcileNativeImport(data, plan.launch_request, commands, env, store);
  return {
    store,
    commands,
    document,
    exported,
    plan,
    receipt,
    requested,
    proceed,
    recover,
    reindexSource: () => store.sessions.sync("replacement", "claude-code", [nativeSource]),
    onSourceRead: (action: () => void) => {
      beforeSourceRead = action;
    },
    onCommand: (action?: (args: string[]) => void) => {
      beforeCommand = action;
    },
    replaceOwner: () => {
      const otherProject = path.join(root, "other-project");
      mkdirSync(otherProject);
      store.sql.run(
        "UPDATE workspaces SET canonical_path=?, manifest_workspace_id=? WHERE id=?",
        otherProject,
        "other-legacy",
        "registered",
      );
      store.sql.run(
        "INSERT INTO workspaces(id,canonical_path,name,manifest_workspace_id,status,last_discovered_at) VALUES(?,?,?,?,?,?)",
        "replacement",
        project,
        "Replacement",
        "legacy",
        "healthy",
        "2026-10-07T00:00:00Z",
      );
    },
    attempts: () => attempts,
    loseReply: () => {
      lost = true;
    },
    launch: () => nativeImportLaunchInfo(data, plan.launch_request, commands, env, () => {}),
  };
}

function localReadWork(onRead?: (kind: HandoffReadKind) => void) {
  return new (class extends HandoffWork {
    override async read<K extends HandoffReadKind>(
      kind: K,
      input: HandoffReadInput<K>,
      _task: TaskContext,
    ): Promise<HandoffReadOutput<K>> {
      const result = await executeHandoffRead(kind, input, this.commands);
      onRead?.(kind);
      return result;
    }
  })();
}

describe("native import durable reconciliation", () => {
  it("binds the owner before the first read even when the source is reindexed to its replacement", async () => {
    const f = await fixture();
    const work = localReadWork((kind) => {
      if (kind === "native-change") {
        f.replaceOwner();
        f.reindexSource();
      }
    });
    const task = new TaskContext({ id: "first-read", deadlineAt: Date.now() + 10_000 });
    try {
      await expect(work.run(task, f.proceed)).rejects.toThrow(/workspace identity changed/);
      expect(f.attempts()).toBe(0);
      expect(() => readFileSync(f.plan.change_set.changes[0]!.target)).toThrow();
      expect(() => readFileSync(f.receipt)).toThrow();
    } finally {
      task.dispose();
      await work.close();
    }
  });
  it("does not dispatch after the attempt marker commits under a replaced owner", async () => {
    const f = await fixture();
    const attempted = path.join(path.dirname(f.receipt), "attempted.json");
    const work = localReadWork();
    const task = new (class extends TaskContext {
      replaced = false;
      override async commit<T>(operation: () => Promise<T> | T, scope?: TaskWorkspace) {
        const result = await super.commit(operation, scope);
        if (!this.replaced && existsSync(attempted)) {
          this.replaced = true;
          f.replaceOwner();
        }
        return result;
      }
    })({ id: "attempt-commit", deadlineAt: Date.now() + 10_000 });
    try {
      await expect(work.run(task, f.proceed)).rejects.toBeInstanceOf(
        NativeImportOutcomeUnknownError,
      );
      expect(f.attempts()).toBe(0);
      expect(readFileSync(attempted, "utf8")).toBe(f.plan.launch_request.plan_hash);
      expect(() => readFileSync(f.exported)).toThrow();
      expect(() => readFileSync(f.receipt)).toThrow();
    } finally {
      task.dispose();
      await work.close();
    }
  });
  it.each(["source read", "version probe", "configuration probe"])(
    "rejects a replaced registered owner during %s before importing",
    async (stage) => {
      const f = await fixture();
      if (stage === "source read") f.onSourceRead(f.replaceOwner);
      else
        f.onCommand((args) => {
          if (args[0] === (stage === "version probe" ? "--version" : "debug")) f.replaceOwner();
        });
      await expect(f.proceed()).rejects.toThrow(/workspace identity changed/);
      expect(f.attempts()).toBe(0);
      expect(() => readFileSync(f.receipt)).toThrow();
      expect(() =>
        readFileSync(f.plan.change_set.changes[0]!.target.replace("plan.json", "attempted.json")),
      ).toThrow();
      if (stage === "source read")
        expect(() => readFileSync(f.plan.change_set.changes[0]!.target)).toThrow();
    },
  );
  it("keeps an imported target unresolved when its registered owner changes during readback", async () => {
    const f = await fixture();
    f.onCommand((args) => {
      if (args[0] === "export") f.replaceOwner();
    });
    await expect(f.proceed()).rejects.toBeInstanceOf(NativeImportOutcomeUnknownError);
    expect(f.attempts()).toBe(1);
    expect(readFileSync(f.exported, "utf8")).toContain("Unique source marker 83eac8");
    expect(() => readFileSync(f.receipt)).toThrow();
  });
  it.each(["version probe", "verified readback", "pending readback"])(
    "rejects owner replacement during recovery %s without importing again",
    async (stage) => {
      const f = await fixture();
      await f.proceed();
      let previousReceipt: Buffer | undefined;
      if (stage === "pending readback") unlinkSync(f.receipt);
      else previousReceipt = readFileSync(f.receipt);
      f.onCommand((args) => {
        if (args[0] === (stage === "version probe" ? "--version" : "export")) f.replaceOwner();
      });
      await expect(f.recover()).rejects.toThrow(/workspace identity changed/);
      expect(f.attempts()).toBe(1);
      if (previousReceipt) expect(readFileSync(f.receipt)).toEqual(previousReceipt);
      else expect(() => readFileSync(f.receipt)).toThrow();
    },
  );
  it("reconciles a lost reply and lost receipt without repeating the import", async () => {
    const f = await fixture();
    f.loseReply();
    await expect(f.proceed()).rejects.toBeInstanceOf(NativeImportOutcomeUnknownError);
    expect(f.attempts()).toBe(1);
    await f.recover();
    const first = JSON.parse(readFileSync(f.receipt, "utf8"));
    expect(first.verified).toBe(true);
    unlinkSync(f.receipt);
    await f.recover();
    await f.recover();
    expect(JSON.parse(readFileSync(f.receipt, "utf8")).target_session_id).toBe(
      first.target_session_id,
    );
    expect(f.attempts()).toBe(1);
    expect(await f.launch()).toMatchObject({ targetSessionId: first.target_session_id });
  });
  it("refuses changed imported text and preserves the unresolved attempt", async () => {
    const f = await fixture();
    f.loseReply();
    await expect(f.proceed()).rejects.toBeInstanceOf(NativeImportOutcomeUnknownError);
    const record = JSON.parse(readFileSync(f.exported, "utf8"));
    record.messages[1].parts[0].text = "externally modified";
    writeFileSync(f.exported, JSON.stringify(record));
    await expect(f.recover()).rejects.toThrow("text differs");
    expect(f.attempts()).toBe(1);
    expect(readFileSync(f.exported, "utf8")).toContain("externally modified");
    expect(() => readFileSync(f.receipt)).toThrow();
  });
  it("rejects ownership collisions before looking up a pending target", async () => {
    const f = await fixture();
    f.loseReply();
    await expect(f.proceed()).rejects.toBeInstanceOf(NativeImportOutcomeUnknownError);
    const clone = path.join(path.dirname(f.exported), "clone");
    mkdirSync(clone);
    f.store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,manifest_workspace_id,status,last_discovered_at) VALUES(?,?,?,?,?,?)",
      "clone",
      clone,
      "Clone",
      "legacy",
      "healthy",
      "2026-10-07T00:00:00Z",
    );
    await expect(f.recover()).rejects.toThrow();
    expect(f.attempts()).toBe(1);
    expect(() => readFileSync(f.receipt)).toThrow();
  });
  it.each([false, true])(
    "re-reads the source with the pre-compaction history choice frozen in the plan (%s)",
    async (include) => {
      const f = await fixture(include);
      // The reviewed plan records the choice only when it was made, so default plans stay unchanged.
      const stored = JSON.parse(f.plan.change_set.changes[0]!.after);
      expect(Object.hasOwn(stored, "include_pre_compaction_history")).toBe(include);
      expect(JSON.stringify(stored.document).includes("Earlier history marker 5b1c9e")).toBe(
        include,
      );
      await f.proceed();
      expect(f.requested).toEqual([include ? { includePreCompactionHistory: true } : undefined]);
      expect(f.attempts()).toBe(1);
    },
  );
});

type OpenCodeExport = {
  messages: Array<{
    info: Record<string, unknown> & {
      role: "user" | "assistant";
      model?: Record<string, unknown>;
    };
    parts: Record<string, unknown>[];
  }>;
};

const modelFaults = (["user", "assistant"] as const).flatMap((role) =>
  (["providerID", "modelID"] as const).flatMap((field) =>
    (["missing", "different", "wrong type"] as const).map((fault) => ({ role, field, fault })),
  ),
);
const modelMismatch = "Imported OpenCode model differs from preview";

function openCodeModel(info: OpenCodeExport["messages"][number]["info"]) {
  const model = info.role === "user" ? info.model : info;
  if (!model) throw new Error("Fixture is missing the user model");
  return model;
}

function withWrongModel(payload: string, { role, field, fault }: (typeof modelFaults)[number]) {
  const value = JSON.parse(payload) as OpenCodeExport;
  const message = value.messages.find(({ info }) => info.role === role);
  if (!message) throw new Error("Fixture is missing the requested role");
  const { info } = message;
  const model = openCodeModel(info);
  const original = model[field];
  expect(typeof original).toBe("string");
  if (fault === "missing") {
    delete model[field];
    if (role === "user") info[field] = original;
    else info.model = { [field]: original };
  } else {
    model[field] = fault === "different" ? "other" : 32;
  }
  return JSON.stringify(value);
}

describe("native import model evidence", () => {
  it.each(modelFaults)(
    "keeps the first import and its pending recovery unresolved for $role $field ($fault)",
    async (fault) => {
      const f = await fixture();
      f.onCommand((args) => {
        if (args[0] !== "export") return;
        writeFileSync(f.exported, withWrongModel(readFileSync(f.exported, "utf8"), fault));
      });
      await expect(f.proceed()).rejects.toMatchObject({
        name: NativeImportOutcomeUnknownError.name,
        message: expect.stringContaining(modelMismatch),
      });
      f.onCommand();
      const attempted = path.join(path.dirname(f.receipt), "attempted.json");
      expect(readFileSync(attempted, "utf8")).toBe(f.plan.launch_request.plan_hash);
      expect(existsSync(f.receipt)).toBe(false);
      await expect(f.recover()).rejects.toThrow(modelMismatch);
      expect(existsSync(f.receipt)).toBe(false);
      expect(f.attempts()).toBe(1);
    },
  );

  it.each(
    modelFaults.flatMap((fault) =>
      (["recover", "launch"] as const).map((action) => ({ ...fault, action })),
    ),
  )("refuses to $action a receipt for $role $field ($fault)", async ({ action, ...fault }) => {
    const f = await fixture();
    await expect(f.proceed()).resolves.toMatchObject({ status: "verified" });
    const original = readFileSync(f.receipt);
    writeFileSync(f.exported, withWrongModel(readFileSync(f.exported, "utf8"), fault));

    await expect(f[action]()).rejects.toThrow(modelMismatch);
    expect(readFileSync(f.receipt)).toEqual(original);
    expect(f.attempts()).toBe(1);
  });

  it.each(modelFaults)(
    "rejects $role $field ($fault) through both read-task modes",
    async (fault) => {
      const f = await fixture();
      const plan = JSON.parse(f.plan.change_set.changes[0]!.after) as NativeImportPlan;
      const exported = Buffer.from(withWrongModel(plan.payload, fault));

      for (const exact of [true, false])
        await expect(
          executeHandoffRead("opencode-verify", [plan, exported, exact], f.commands),
        ).rejects.toThrow(modelMismatch);
    },
  );

  it.each(
    (["providerID", "modelID"] as const).flatMap((field) =>
      [undefined, "", "  ", 32].map((value) => ({ field, value })),
    ),
  )(
    "rejects an incomplete plan even if each export agrees with $field=$value",
    async ({ field, value }) => {
      const f = await fixture();
      const stored = JSON.parse(f.plan.change_set.changes[0]!.after) as NativeImportPlan;
      const key = field === "providerID" ? "provider_id" : "model_id";
      const plan = { ...stored, model: { ...stored.model, [key]: value } };
      const exported = JSON.parse(stored.payload) as OpenCodeExport;
      for (const { info } of exported.messages) openCodeModel(info)[field] = value;
      const bytes = Buffer.from(JSON.stringify(exported));

      for (const exact of [true, false])
        await expect(
          executeHandoffRead(
            "opencode-verify",
            [plan as NativeImportPlan, bytes, exact],
            f.commands,
          ),
        ).rejects.toThrow(modelMismatch);
    },
  );

  it("verifies the original model while permitting a later turn to use another model", async () => {
    const f = await fixture();
    const { targetSessionId } = await f.proceed();
    const value = JSON.parse(readFileSync(f.exported, "utf8")) as OpenCodeExport;
    const last = structuredClone(value.messages[0]!);
    last.info.id = "msg_later_turn";
    last.info.time = { created: 2 };
    last.info.model = { providerID: "later-provider", modelID: "later-model" };
    last.parts = last.parts.map((part, index) => ({
      ...part,
      id: "prt_later_turn_" + index,
      messageID: last.info.id,
    }));
    value.messages.push(last);
    writeFileSync(f.exported, JSON.stringify(value));

    await expect(f.recover()).resolves.toEqual({ verified: true, targetSessionId });
    await expect(f.launch()).resolves.toMatchObject({ targetSessionId });
    expect(f.attempts()).toBe(1);
  });
});
