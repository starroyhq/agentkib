// @vitest-environment node
import { appendFileSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { readManagedRecord, saveManagedRecord } from "../../../packages/backend/src/managed-ledger";
import { codexRolloutVersion } from "../../../packages/backend/src/agents/codex/workspace-resume";
import { fixture, nativeId } from "./fixtures/codex-auto-continue";
import { withDestination } from "./fixtures/codex-read-delivery-destination";

function adoptedHistory(compressed = false) {
  const f = fixture(true);
  const file = compressed ? f.compressedTranscript : f.compressedTranscript.slice(0, -4);
  if (!compressed) rmSync(f.compressedTranscript);
  const restricted =
    JSON.stringify({
      type: "turn_context",
      payload: {
        cwd: f.workspace,
        approval_policy: "on-request",
        approvals_reviewer: "user",
        sandbox_policy: { type: "read-only" },
      },
    }) + "\n";
  const update = (text: string) => {
    writeFileSync(file, compressed ? zstdCompressSync(text) : text);
  };
  update(f.history);
  const record = {
    id: f.summary.id,
    workspace_id: f.summary.workspace_id,
    workspace: f.workspace,
    cwd: f.workspace,
    home: f.home,
    native_id: nativeId,
    title: f.summary.title,
    created_at: new Date().toISOString(),
    adopted: true,
    released: false,
    archived: false,
  };
  saveManagedRecord(f.root, record);
  return { f, file, restricted, update, record };
}

const refused = { status: 409, body: { error: "session-unavailable" } };
const permitted = (available: boolean) => ({
  status: 200,
  body: { features: { send: { available } } },
});

describe.each(["paired HTTP", "paired WebSocket", "desktop direct"] as const)(
  "protected Codex history policy via %s",
  (transport) => {
    it.each(
      (["managed", "codex"] as const).flatMap((route) =>
        (["read", "prepare", "handoff"] as const).map((stage) => ({ route, stage })),
      ),
    )("checks the effective on-disk policy at $stage on $route", async ({ route, stage }) => {
      const { f, file, restricted, update } = adoptedHistory();
      const path = "/" + route + "/capabilities?sessionId=" + f.summary.id;
      const reply =
        JSON.stringify({
          type: "event_msg",
          payload: { type: "agent_message", message: "Another reply" },
        }) + "\n";
      let mutate: (() => void) | undefined;
      await withDestination(
        f,
        transport,
        (when) => {
          if (when !== stage) return;
          const write = mutate;
          mutate = undefined;
          write?.();
        },
        async (read) => {
          const starts = f.start.mock.calls.length;
          expect(await read(path)).toMatchObject(permitted(true));
          mutate = () => appendFileSync(file, reply);
          expect(await read(path)).toMatchObject(permitted(true));
          expect(mutate).toBeUndefined();

          mutate = () => appendFileSync(file, restricted);
          expect(await read(path)).toEqual(refused);
          expect(mutate).toBeUndefined();
          expect(await read(path)).toMatchObject({
            status: 200,
            body: {
              features: {
                send: { available: false, reason: "native-policy-sandbox-type-mismatch" },
              },
            },
          });

          mutate = () => update(f.history + reply);
          expect(await read(path)).toEqual(refused);
          expect(mutate).toBeUndefined();
          expect(await read(path)).toMatchObject(permitted(true));
          expect(f.start).toHaveBeenCalledTimes(starts);
        },
      );
    });

    it.each(["read", "prepare"] as const)(
      "retires a policy observed to change and then restore at %s",
      async (stage) => {
        const { f, restricted, update } = adoptedHistory(true);
        const path = "/managed/capabilities?sessionId=" + f.summary.id;
        let mutate = false;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || !mutate) return;
            mutate = false;
            return (async () => {
              update(f.history + restricted);
              expect(await f.live()).toMatchObject({
                sendEnabled: false,
                sendDisabledReason: "native-policy-sandbox-type-mismatch",
              });
              update(f.history);
              expect(await f.live()).toMatchObject({ sendEnabled: true });
            })();
          },
          async (read) => {
            expect(await read(path)).toMatchObject(permitted(true));
            mutate = true;
            expect(await read(path)).toEqual(refused);
            expect(mutate).toBe(false);
            expect(await read(path)).toMatchObject(permitted(true));
          },
        );
      },
    );
  },
);

it("withholds a policy from the old selected rollout even while that file remains usable", async () => {
  const { f, restricted } = adoptedHistory();
  const path = "/managed/capabilities?sessionId=" + f.summary.id;
  const next = join(f.home, "sessions", "rollout-next-" + nativeId + ".jsonl");
  writeFileSync(next, f.history + restricted);
  let move = false;
  await withDestination(
    f,
    "paired HTTP",
    (stage) => {
      if (stage !== "handoff" || !move) return;
      move = false;
      const database = new DatabaseSync(join(f.home, "state_5.sqlite"));
      try {
        database.prepare("UPDATE threads SET rollout_path=? WHERE id=?").run(next, nativeId);
      } finally {
        database.close();
      }
    },
    async (read) => {
      expect(await read(path)).toMatchObject(permitted(true));
      move = true;
      expect(await read(path)).toEqual(refused);
      expect(move).toBe(false);
      expect(await read(path)).toMatchObject(permitted(false));
    },
  );
});

it("rejects a retired native writable-root alias without requiring a transcript edit", async () => {
  const { f, file } = adoptedHistory();
  const path = "/managed/capabilities?sessionId=" + f.summary.id;
  const alias = join(f.root, "selected-root");
  const other = join(f.root, "other-root");
  const type = process.platform === "win32" ? "junction" : "dir";
  mkdirSync(other);
  symlinkSync(f.workspace, alias, type);
  appendFileSync(
    file,
    JSON.stringify({
      type: "turn_context",
      payload: {
        cwd: f.workspace,
        approval_policy: "on-request",
        approvals_reviewer: "user",
        sandbox_policy: {
          type: "workspace-write",
          writable_roots: [alias],
          network_access: false,
          exclude_tmpdir_env_var: true,
          exclude_slash_tmp: true,
        },
      },
    }) + "\n",
  );
  let move = false;
  await withDestination(
    f,
    "paired HTTP",
    (stage) => {
      if (stage !== "handoff" || !move) return;
      move = false;
      rmSync(alias);
      symlinkSync(other, alias, type);
    },
    async (read) => {
      expect(await read(path)).toMatchObject(permitted(true));
      move = true;
      expect(await read(path)).toEqual(refused);
      expect(move).toBe(false);
      expect(await read(path)).toMatchObject({
        status: 200,
        body: {
          features: {
            send: { available: false, reason: "native-policy-sandbox-writable-roots-mismatch" },
          },
        },
      });
      rmSync(alias);
      symlinkSync(f.workspace, alias, type);
      expect(await read(path)).toMatchObject(permitted(true));
    },
  );
});

it("does not keep an unavailable policy after the missing rollout becomes readable", async () => {
  const { f, file } = adoptedHistory();
  const path = "/managed/capabilities?sessionId=" + f.summary.id;
  const moved = file + ".parked";
  renameSync(file, moved);
  let restore = false;
  await withDestination(
    f,
    "paired HTTP",
    (stage) => {
      if (stage !== "handoff" || !restore) return;
      restore = false;
      renameSync(moved, file);
    },
    async (read) => {
      expect(await read(path)).toMatchObject(permitted(false));
      restore = true;
      expect(await read(path)).toEqual(refused);
      expect(restore).toBe(false);
      expect(await read(path)).toMatchObject(permitted(true));
    },
  );
});

it("retires an exactly confirmed policy when its rollout version changes", async () => {
  const { f, file, restricted, record } = adoptedHistory();
  const path = "/managed/capabilities?sessionId=" + f.summary.id;
  appendFileSync(file, restricted);
  saveManagedRecord(f.root, {
    ...record,
    snapshot: {
      confirmedTurnPolicy: {
        policyId: "workspace-write-on-request",
        version: codexRolloutVersion(record, file),
      },
    },
  });
  expect(readManagedRecord(f.root, f.summary.id)?.snapshot).toMatchObject({
    confirmedTurnPolicy: { policyId: "workspace-write-on-request" },
  });
  let append = false;
  await withDestination(
    f,
    "desktop direct",
    (stage) => {
      if (stage !== "handoff" || !append) return;
      append = false;
      appendFileSync(
        file,
        JSON.stringify({
          type: "event_msg",
          payload: { type: "agent_message", message: "Later reply after confirmation" },
        }) + "\n",
      );
    },
    async (read) => {
      expect(await read(path)).toMatchObject(permitted(true));
      append = true;
      expect(await read(path)).toEqual(refused);
      expect(append).toBe(false);
      expect(await read(path)).toMatchObject(permitted(false));
    },
  );
});
