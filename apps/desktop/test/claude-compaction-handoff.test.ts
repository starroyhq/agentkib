import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as commandResolution from "../../../packages/backend/src/command-resolution";
import { Commands } from "../../../packages/backend/src/commands";
import { canonicalize } from "../../../packages/backend/src/paths";
import { prepareSessionHandoff } from "../../../packages/backend/src/session-continuation";
import { readClaudeDocument } from "../../../packages/backend/src/session-document-providers";
import { planSessionHandoff } from "../../../packages/backend/src/session-handoff-plan";
import { sanitizeHandoffExport } from "../../../packages/backend/src/session-handoff";
import type { DocumentOptions } from "../../../packages/backend/src/session-model";
import { BackendStore } from "../../../packages/backend/src/store";
import type { CursorBridge } from "../../../packages/backend/src/cursor-bridge";
import {
  assistant,
  duplicateUuidSession,
  futureLogicalParentSession,
  heavilyRetainedSession,
  jsonlLines,
  retainedRewriteSession,
  retainedToolRewriteSession,
  specificationSession,
  twiceRetainedRewriteSession,
  user,
} from "./fixtures/claude-compaction-session";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

type Loss = { code: string; count: number };
const cursorBinding = "00000000-0000-4000-8000-0000000000bb";
type Draft = {
  mode: string;
  target_fingerprint?: string;
  filename: string;
  format: "markdown" | "json";
  content: string;
  source_fingerprint: string;
  redaction_count: number;
  include_pre_compaction_history: boolean;
  losses: Loss[];
  native_capability: { supported: boolean; reason?: string };
};

/**
 * A registered workspace plus a hand-built compacted Claude transcript. `sessions.document` reads
 * that transcript with the real provider and records the options it was asked to apply.
 */
function fixture(
  target: "codex" | "claude-code" | "cursor" | "opencode" | "open-claw" | "hermes" = "codex",
) {
  const root = canonicalize(mkdtempSync(path.join(os.tmpdir(), "claude-compaction-handoff-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project"),
    home = path.join(root, "home"),
    data = path.join(root, "data"),
    claudeHome = path.join(root, "claude-config");
  mkdirSync(project);
  mkdirSync(home);
  mkdirSync(path.join(claudeHome, "projects"), { recursive: true });
  const environment: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: claudeHome,
    CODEX_HOME: path.join(root, "codex-home"),
    PATH: path.join(root, "no-agent-bin"),
  };
  const store = new BackendStore(path.join(data, "store.db"));
  cleanups.push(() => store.close());
  store.sql.run(
    "INSERT INTO workspaces(id, canonical_path, name, manifest_workspace_id, status, last_discovered_at) VALUES(?,?,?,?,?,?)",
    "workspace",
    project,
    "workspace",
    "workspace",
    "healthy",
    "2026-10-13T00:00:00Z",
  );
  const nativeRef = path.join(root, "synthetic-source.jsonl");
  store.sessions.sync("workspace", "claude-code", [
    {
      native_ref: nativeRef,
      agent: "claude-code",
      title: "Synthetic source",
      created_at: null,
      updated_at: null,
      message_count: 7,
      git_branch: null,
      archived: false,
      sidechain: false,
      availability: "readable",
      origin: "interactive",
    },
  ]);
  const sessionId = store.sessions.id("claude-code", nativeRef);
  const transcript = path.join(root, "transcript.jsonl");
  writeFileSync(transcript, jsonlLines(specificationSession()));
  const requested: Array<DocumentOptions | undefined> = [];
  const sessions = {
    async document(_id: string, options?: DocumentOptions) {
      requested.push(options);
      return readClaudeDocument(
        {
          workspace_id: "workspace",
          agent: "claude-code",
          title: "Synthetic source",
          created_at: null,
          updated_at: null,
          git_branch: null,
        },
        transcript,
        false,
        options,
      );
    },
  };
  const commands = new Commands();
  cleanups.push(() => commands.close());
  // Without a resolvable CLI the continuation falls back to a context file; with one, the CLI is a stub.
  const resolve = vi.spyOn(commandResolution, "resolveCommand").mockReturnValue(null);
  if (target === "claude-code") {
    resolve.mockImplementation((name) => path.join(root, "bin", name));
    vi.spyOn(commands, "run").mockImplementation(async (_program, args) => {
      if (args.length !== 1 || args[0] !== "--version")
        throw new Error("Real Agent execution forbidden");
      return {
        bytes: Buffer.from("2.1.296 (Claude Code)\n"),
        error: "",
        success: true,
        truncated: false,
        exitCode: 0,
      };
    });
  }
  const hub = { running: false, port: 4010 };
  // A Cursor IDE target needs a connected window; only its context and (no) profiles are read here.
  const bridge = {
    context: () => ({ binding_id: cursorBinding, profile: "synthetic" }),
    profiles: () => [],
  } as unknown as CursorBridge;
  const prepare = async (extra: Record<string, unknown> = {}) =>
    (
      (await prepareSessionHandoff(
        {
          request: {
            session_id: sessionId,
            target_agent: target,
            format: "markdown",
            history_budget_tokens: 64000,
            ...extra,
          },
          mcpHubStatus: hub,
        },
        sessions,
        store.sessions,
        store,
        commands,
        environment,
        target === "cursor" ? bridge : undefined,
      )) as { draft: Draft }
    ).draft;
  const plan = (draft: Draft, extra: Record<string, unknown> = {}) =>
    planSessionHandoff(
      {
        workspaceId: "workspace",
        sessionId,
        targetAgent: target,
        format: "markdown",
        mode: draft.mode,
        filename: draft.filename,
        editedContent: draft.content,
        sourceFingerprint: draft.source_fingerprint,
        acceptLosses: true,
        historyBudgetTokens: 64000,
        archiveId: null,
        mcpHubStatus: hub,
        ...extra,
      },
      sessions,
      store.sessions,
      store,
      data,
      environment,
      commands,
      target === "cursor" ? bridge : undefined,
    );
  return { project, claudeHome, transcript, requested, prepare, plan, commands };
}

function dispatchTranscript(
  raw: string,
  {
    questionText,
    rich = false,
    task = "Take the sample task",
    operation = "worker_send",
    toolName = `mcp__agentkib_workers__${operation}`,
  }: { questionText: string; rich?: boolean; task?: string; operation?: string; toolName?: string },
) {
  const question = user("question", null, questionText);
  const dispatch = assistant("dispatch", question.uuid, "");
  const result = user("result", dispatch.uuid, "");
  return jsonlLines([
    question,
    {
      ...dispatch,
      message: {
        ...dispatch.message,
        content: [
          {
            type: "tool_use",
            id: "worker-call",
            name: toolName,
            input: { worker: "synthetic", text: task },
          },
        ],
      },
    },
    {
      ...result,
      message: {
        ...result.message,
        content: [
          {
            type: "tool_result",
            tool_use_id: "worker-call",
            content: rich ? [{ type: "text", text: raw }] : raw,
            is_error: !rich,
          },
        ],
      },
    },
  ]);
}

describe("Project Agent dispatch handoff", () => {
  it.each([
    ["not-dispatched", "control-outcome-unconfirmed"],
    ["not-dispatched", "session-unavailable"],
    ["not-dispatched", "control_preflight_rejected"],
    ["unknown", "control-outcome-unconfirmed"],
  ])("projects %s (%s) for preview, copy and file export", async (controlOutcome, reason) => {
    const f = fixture();
    const raw = JSON.stringify({
      accepted: false,
      controlOutcome,
      reason,
      requestId: "00000000-0000-4000-8000-00000000affe",
    });
    const transcript = dispatchTranscript(raw, {
      questionText: `I typed ${reason} myself.`,
      rich: controlOutcome === "unknown",
    });
    writeFileSync(f.transcript, transcript);
    for (const format of ["markdown", "json"] as const) {
      const draft = await f.prepare({ format });
      const clipboard = sanitizeHandoffExport(draft.content, format);
      const plan = await f.plan(draft, { format });
      const file = plan.change_set.changes.find(({ target }) => target.endsWith(draft.filename));
      expect(draft.mode).toBe("handoff-file");
      expect(file?.after).toBe(clipboard);
      for (const visible of [draft.content, clipboard]) {
        expect(visible).toContain(`I typed ${reason} myself.`);
        expect(visible.split(reason)).toHaveLength(2);
        expect(visible).not.toContain("00000000-0000-4000-8000-00000000affe");
        expect(visible).toMatch(
          controlOutcome === "unknown" ? /outcome unconfirmed/i : /not sent/i,
        );
      }
    }
    expect(readFileSync(f.transcript, "utf8")).toBe(transcript);
  });

  it.each(["worker_list", "worker_read"])(
    "projects only structured %s status reasons in public handoff copy and file export",
    async (operation) => {
      const f = fixture();
      const worker = {
        worker: "Sample",
        agent: "antigravity",
        status: "unavailable",
        reason: "control-outcome-unconfirmed",
        offline: { durationMs: 0, reason: "session-unavailable" },
        title: "Authored: control-outcome-unconfirmed",
      };
      const output =
        operation === "worker_list"
          ? { paused: false, workers: [{ ...worker, session: "sample-worker" }] }
          : {
              ...worker,
              waitingForUser: [],
              replies: [{ turn: null, text: "Authored: session-unavailable" }],
            };
      const transcript = dispatchTranscript(JSON.stringify(output), {
        questionText: "An ordinary input",
        rich: true,
        operation,
      });
      writeFileSync(f.transcript, transcript);

      for (const format of ["markdown", "json"] as const) {
        const draft = await f.prepare({ format });
        const clipboard = sanitizeHandoffExport(draft.content, format);
        const plan = await f.plan(draft, { format });
        expect(
          plan.change_set.changes.find(({ target }) => target.endsWith(draft.filename))?.after,
        ).toBe(clipboard);
        for (const visible of [draft.content, clipboard]) {
          expect(visible).toContain(worker.title);
          expect(visible).not.toContain("Internal dispatch details omitted.");
          expect(visible).toMatch(/Outcome unconfirmed|State unverified/);
          expect(visible.split("control-outcome-unconfirmed")).toHaveLength(2);
          expect(visible.split("session-unavailable")).toHaveLength(
            operation === "worker_read" ? 2 : 1,
          );
          expect(visible).not.toMatch(/Not sent|Action did not complete/);
        }
      }
      expect(readFileSync(f.transcript, "utf8")).toBe(transcript);
    },
  );

  it.each([false, true])(
    "preserves ordinary archive chunks and discloses only actual receipt projection (%s)",
    async (containsReceipt) => {
      const f = fixture();
      const note = 'Fixture note about "reason":"control-outcome-unconfirmed" and accepted false.';
      const envelope = (id: string, part: number, parts: number, content: string) => ({
        chunk_id: `chunk-${id}`,
        block_id: `block-${id}`,
        turn_id: "fixture-turn",
        role: "tool",
        timestamp: null,
        block_type: "tool-result",
        part,
        parts,
        content,
      });
      const hits = [envelope("000001", 2, 2, note)];
      if (containsReceipt) {
        hits.push({
          ...envelope(
            "000003",
            1,
            1,
            JSON.stringify({
              call_id: "fixture-dispatch",
              name: "mcp__agentkib_workers__worker_send",
            }),
          ),
          block_type: "tool-call",
        });
        hits.push(
          envelope(
            "000002",
            1,
            1,
            JSON.stringify({
              call_id: "fixture-dispatch",
              is_error: true,
              output: JSON.stringify({
                accepted: false,
                controlOutcome: "not-dispatched",
                operation: "send",
                requestId: "20000000-0000-4000-8000-000000000000",
                reason: "control-outcome-unconfirmed",
              }),
            }),
          ),
        );
      }
      writeFileSync(
        f.transcript,
        dispatchTranscript(
          JSON.stringify({
            archive_id: "10000000-0000-4000-8000-000000000000",
            chunk_count: hits.length,
            hits,
          }),
          {
            questionText: "An ordinary input",
            rich: true,
            toolName: "mcp__agentkib__session_search",
          },
        ),
      );
      for (const format of ["markdown", "json"] as const) {
        const draft = await f.prepare({ format });
        const copy = sanitizeHandoffExport(draft.content, format);
        const plan = await f.plan(draft, { format });
        const file = plan.change_set.changes.find(({ target }) => target.endsWith(draft.filename));
        expect(file?.after).toBe(copy);
        expect(draft.losses).toEqual([]);
        expect(draft.redaction_count).toBe(0);
        expect(copy).toContain("Fixture note about");
        expect(copy.split("control-outcome-unconfirmed")).toHaveLength(2);
        expect(copy.includes("Continuation paused")).toBe(containsReceipt);
        expect(copy).not.toContain("20000000-0000-4000-8000-000000000000");
      }
    },
  );

  it("projects a refusal when the matching call is too large for the active window", async () => {
    const f = fixture();
    const transcript = dispatchTranscript(
      JSON.stringify({
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "control-outcome-unconfirmed",
      }),
      { questionText: "Review the visible draft", task: "x".repeat(49_000) },
    );
    writeFileSync(f.transcript, transcript);
    const draft = await f.prepare();
    expect(draft.window_strategy).toBe("windowed");
    expect(draft.content).toContain("archived an oversized block");
    expect(draft.content).toContain("Internal dispatch details omitted.");
    expect(draft.content).not.toContain("control-outcome-unconfirmed");
    expect(readFileSync(f.transcript, "utf8")).toBe(transcript);
  });
});

describe("compacted Claude session handoff", () => {
  it("prepares the context summary plus later messages and requires acknowledging what is left out", async () => {
    const f = fixture();
    const draft = await f.prepare();
    expect(draft.include_pre_compaction_history).toBe(false);
    expect(draft.losses).toEqual([{ code: "compacted-history", count: 3 }]);
    expect(draft.content).toContain("### Context summary");
    expect(draft.content).toContain("not a message written by the user");
    expect(draft.content).toContain("delta-answer");
    expect(draft.content).not.toContain("alpha-question");
    expect(draft.content).not.toContain("### Compaction boundary");
    expect(f.requested).toEqual([undefined]);

    await expect(f.plan(draft, { acceptLosses: false })).rejects.toThrow(
      "Continuation losses must be acknowledged",
    );
    const planned = await f.plan(draft);
    const written = planned.change_set.changes.find((change) => change.target.endsWith(".md"))!;
    expect(written.after).toContain("### Context summary");
    expect(written.after).not.toContain("alpha-question");
    expect(f.requested).toEqual([undefined, undefined, undefined]);
  });

  it("includes the earlier history with boundary markers only when asked", async () => {
    const f = fixture();
    const draft = await f.prepare({ include_pre_compaction_history: true });
    expect(draft.include_pre_compaction_history).toBe(true);
    expect(draft.losses).toEqual([]);
    for (const text of [
      "alpha-question",
      "charlie-question",
      "### Compaction boundary",
      "### Context summary",
      "echo-question",
    ])
      expect(draft.content).toContain(text);
    expect(draft.content.indexOf("charlie-question")).toBeLessThan(
      draft.content.indexOf("### Compaction boundary"),
    );

    const planned = await f.plan(draft, { includePreCompactionHistory: true });
    expect(
      planned.change_set.changes.find((change) => change.target.endsWith(".md"))!.after,
    ).toContain("alpha-question");
    expect(f.requested).toEqual([
      { includePreCompactionHistory: true },
      { includePreCompactionHistory: true },
    ]);
  });

  it("prepares and plans each selected rewrite occurrence only once", async () => {
    const f = fixture("claude-code");
    writeFileSync(f.transcript, jsonlLines(duplicateUuidSession()));
    const draft = await f.prepare({ include_pre_compaction_history: true });
    expect(draft.losses).toEqual([]);
    expect(draft.content.match(/one-a/g)).toHaveLength(1);
    expect(draft.content).not.toContain("REWRITTEN-COPY-MUST-NOT-BE-IMPORTED");
    const planned = await f.plan(draft, { includePreCompactionHistory: true, acceptLosses: false });
    const native = planned.change_set.changes[0]!.after;
    expect(native.match(/one-a/g)).toHaveLength(1);
    expect(native).not.toContain("REWRITTEN-COPY-MUST-NOT-BE-IMPORTED");
    expect((await f.prepare()).losses).toEqual([{ code: "compacted-history", count: 6 }]);
  });

  it.each([retainedRewriteSession, twiceRetainedRewriteSession, futureLogicalParentSession])(
    "allows complete native import after resolving boundary-relative versions (%#)",
    async (records) => {
      const f = fixture("claude-code");
      writeFileSync(f.transcript, jsonlLines(records()));
      const draft = await f.prepare({ include_pre_compaction_history: true });
      expect(draft.losses).toEqual([]);
      expect(draft.mode).toBe("native-session");
      expect(draft.native_capability.supported).toBe(true);
      const planned = await f.plan(draft, {
        includePreCompactionHistory: true,
        acceptLosses: false,
      });
      const native = planned.change_set.changes[0]!.after;
      expect(native.match(/alpha-question/g)).toHaveLength(1);
      expect(native.match(/bravo-answer/g)).toHaveLength(1);
      expect(native).not.toContain("UNRELATED");
      expect(planned.launch_request.mode).toBe("native-session");
      const latest = await f.prepare();
      expect(latest.content).not.toContain("alpha-question");
      expect(latest.losses.map((loss) => loss.code)).toEqual(["compacted-history"]);
      await expect(f.plan(latest, { acceptLosses: false })).rejects.toThrow(
        "Continuation losses must be acknowledged",
      );
    },
  );

  it("plans retained tool calls and results without duplication or orphan losses", async () => {
    const f = fixture("claude-code");
    writeFileSync(f.transcript, jsonlLines(retainedToolRewriteSession()));
    const draft = await f.prepare({ include_pre_compaction_history: true });
    expect(draft.losses).toEqual([]);
    const planned = await f.plan(draft, { includePreCompactionHistory: true, acceptLosses: false });
    const native = planned.change_set.changes[0]!.after;
    expect(native.match(/"type":"tool_use"/g)).toHaveLength(1);
    expect(native.match(/"type":"tool_result"/g)).toHaveLength(1);
    expect(native).toContain("Read the original file");
  });

  it.each([null, "future"])(
    "rejects native import when both boundary candidates lack earlier versions (%s)",
    async (head) => {
      const f = fixture("claude-code");
      writeFileSync(f.transcript, jsonlLines(futureLogicalParentSession(head)));
      const draft = await f.prepare({ include_pre_compaction_history: true });
      expect(draft.losses).toEqual([{ code: "compaction-link-unavailable", count: 1 }]);
      expect(draft.native_capability).toMatchObject({
        supported: false,
        reason: "compaction-link-unavailable",
      });
      expect(draft.mode).toBe("handoff-file");
      expect(draft.content).not.toContain("UNRELATED");
      await expect(
        f.plan(draft, { includePreCompactionHistory: true, acceptLosses: false }),
      ).rejects.toThrow("Continuation losses must be acknowledged");
      await expect(
        f.plan(draft, { includePreCompactionHistory: true, mode: "native-session" }),
      ).rejects.toThrow("Native import requires complete pre-compaction history");
      expect(f.commands.run).not.toHaveBeenCalled();
    },
  );

  it("rejects complete native import after exhausting the historical traversal budget", async () => {
    const f = fixture("claude-code");
    writeFileSync(f.transcript, jsonlLines(heavilyRetainedSession()));
    const draft = await f.prepare({ include_pre_compaction_history: true });
    expect(draft.losses).toContainEqual({ code: "compaction-link-unavailable", count: 1 });
    expect(draft.native_capability).toMatchObject({
      supported: false,
      reason: "compaction-link-unavailable",
    });
    expect(draft.mode).toBe("handoff-file");
    await expect(
      f.plan(draft, { includePreCompactionHistory: true, acceptLosses: false }),
    ).rejects.toThrow("Continuation losses must be acknowledged");
    await expect(
      f.plan(draft, { includePreCompactionHistory: true, mode: "native-session" }),
    ).rejects.toThrow("Native import requires complete pre-compaction history");
    expect(f.commands.run).not.toHaveBeenCalled();
  });

  it.each(["claude-code", "cursor", "opencode", "open-claw", "hermes"] as const)(
    "requires loss confirmation for a broken earlier chain and rejects native %s even when accepted",
    async (target) => {
      const f = fixture(target);
      const records = specificationSession();
      records[0] = { ...records[0]!, parentUuid: "missing-parent" };
      const bytes = jsonlLines(records);
      writeFileSync(f.transcript, bytes);
      const draft = await f.prepare({
        include_pre_compaction_history: true,
        ...(target === "cursor" ? { target_surface: "cursor-ide", binding_id: cursorBinding } : {}),
      });
      expect(draft.losses).toEqual([{ code: "compaction-link-unavailable", count: 1 }]);
      expect(draft.native_capability).toMatchObject({
        supported: false,
        reason: "compaction-link-unavailable",
      });
      expect(draft.mode).toBe("handoff-file");
      await expect(
        f.plan(draft, { includePreCompactionHistory: true, acceptLosses: false }),
      ).rejects.toThrow("Continuation losses must be acknowledged");
      await expect(
        f.plan(draft, { includePreCompactionHistory: true, mode: "native-session" }),
      ).rejects.toThrow("Native import requires complete pre-compaction history");
      expect(readFileSync(f.transcript, "utf8")).toBe(bytes);
      expect(existsSync(path.join(f.project, ".agentkib"))).toBe(false);
      if (target === "claude-code") expect(f.commands.run).not.toHaveBeenCalled();
    },
  );

  it("rejects a complete preview if an earlier parent disappears before planning", async () => {
    const f = fixture("claude-code");
    const draft = await f.prepare({ include_pre_compaction_history: true });
    expect(draft.mode).toBe("native-session");
    writeFileSync(f.transcript, jsonlLines(specificationSession().slice(1)));
    const before = readFileSync(f.transcript, "utf8");
    const probes = vi.mocked(f.commands.run).mock.calls.length;
    await expect(
      f.plan(draft, { includePreCompactionHistory: true, acceptLosses: false }),
    ).rejects.toThrow("Conversation changed after the continuation preview was prepared");
    expect(vi.mocked(f.commands.run).mock.calls).toHaveLength(probes);
    expect(readFileSync(f.transcript, "utf8")).toBe(before);
    expect(existsSync(path.join(f.project, ".agentkib"))).toBe(false);
  });

  it("preserves explicit context-file handoff and the acknowledged latest-summary mode", async () => {
    const f = fixture("claude-code");
    const records = specificationSession();
    records[0] = { ...records[0]!, parentUuid: "missing-parent" };
    writeFileSync(f.transcript, jsonlLines(records));
    const full = await f.prepare({ include_pre_compaction_history: true });
    const file = await f.plan(full, { includePreCompactionHistory: true, mode: "handoff-file" });
    expect(file.launch_request.mode).toBe("handoff-file");
    expect(
      file.change_set.changes.find((change) => change.target.endsWith(".md"))!.after,
    ).toContain("alpha-question");
    const latest = await f.prepare();
    expect(latest.mode).toBe("native-session");
    expect(latest.losses).toEqual([
      { code: "compacted-history", count: 3 },
      { code: "compaction-link-unavailable", count: 1 },
    ]);
    await expect(f.plan(latest, { acceptLosses: false })).rejects.toThrow(
      "Continuation losses must be acknowledged",
    );
    const native = await f.plan(latest);
    expect(native.launch_request.mode).toBe("native-session");
    expect(native.change_set.changes[0]!.after).toContain("SUMMARY-BODY");
    expect(native.change_set.changes[0]!.after).not.toContain("alpha-question");
  });

  it("rejects a plan whose history choice differs from the reviewed preview", async () => {
    const f = fixture();
    const defaults = await f.prepare();
    await expect(f.plan(defaults, { includePreCompactionHistory: true })).rejects.toThrow(
      "Conversation changed after the continuation preview was prepared",
    );
    const included = await f.prepare({ include_pre_compaction_history: true });
    await expect(f.plan(included)).rejects.toThrow(
      "Conversation changed after the continuation preview was prepared",
    );
    await expect(f.plan(included, { includePreCompactionHistory: false })).rejects.toThrow(
      "Conversation changed after the continuation preview was prepared",
    );
  });

  it("rejects a non-boolean history option before reading anything", async () => {
    const f = fixture();
    await expect(f.prepare({ include_pre_compaction_history: "yes" })).rejects.toThrow();
    const draft = await f.prepare();
    const reads = f.requested.length;
    await expect(f.plan(draft, { includePreCompactionHistory: "yes" })).rejects.toThrow();
    expect(f.requested).toHaveLength(reads);
  });

  it.each([false, true])(
    "records the history choice in a Cursor IDE plan only when it was made (%s)",
    async (include) => {
      const f = fixture("cursor");
      const surface = { target_surface: "cursor-ide", binding_id: cursorBinding };
      const draft = await f.prepare({
        ...surface,
        ...(include ? { include_pre_compaction_history: true } : {}),
      });
      expect(draft.mode).toBe("native-session");
      const planned = await f.plan(draft, {
        targetSurface: "cursor-ide",
        bindingId: cursorBinding,
        targetFingerprint: draft.target_fingerprint,
        ...(include ? { includePreCompactionHistory: true } : {}),
      });
      const stored = JSON.parse(planned.change_set.changes[0]!.after);
      expect(Object.hasOwn(stored, "include_pre_compaction_history")).toBe(include);
      expect(JSON.stringify(stored.document).includes("alpha-question")).toBe(include);
      expect(f.requested.at(-1)).toEqual(
        include ? { includePreCompactionHistory: true } : undefined,
      );
    },
  );

  it("writes the annotated summary into a native Claude session as a user record", async () => {
    const f = fixture("claude-code");
    const draft = await f.prepare();
    expect(draft.mode).toBe("native-session");
    const planned = await f.plan(draft);
    const written = planned.change_set.changes[0]!;
    const records = written.after
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, any>);
    const summary = records.find((record) =>
      JSON.stringify(record.message?.content).includes("SUMMARY-BODY"),
    )!;
    expect(summary.type).toBe("user");
    expect(summary.message.content[0].text).toMatch(
      /^\[AgentKib: context summary generated by Claude Code/,
    );
    expect(JSON.stringify(records)).not.toContain("alpha-question");
  });
});
