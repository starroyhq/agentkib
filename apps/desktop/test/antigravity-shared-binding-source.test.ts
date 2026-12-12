// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { AntigravityLocalStore } from "../../../packages/backend/src/agents/antigravity/antigravity-local-store";
import { antigravitySharedSlotPath } from "../../../packages/backend/src/agents/antigravity/shared-slot-path";

const nativeId = "5dd4f6cd-ec0c-44c4-a6de-ec2fe5188d13";

it("verifies a shared binding against the exact slot and native workspace before first dispatch", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "ak-agy-shared-target-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  const otherWorkspace = path.join(root, "other");
  const slot = antigravitySharedSlotPath(root, "shared-a");
  const sibling = antigravitySharedSlotPath(root, "shared-b");
  for (const dir of [workspace, otherWorkspace, path.join(slot, "conversations"), sibling])
    mkdirSync(dir, { recursive: true });
  const trajectory = new DatabaseSync(path.join(slot, "conversations", `${nativeId}.db`));
  trajectory.close();
  const db = new DatabaseSync(path.join(slot, "conversation_summaries.db"));
  try {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, title TEXT,
      last_modified_time TEXT, raw_summary BLOB
    )`);
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, '', NULL, NULL)").run(
      nativeId,
      JSON.stringify([pathToFileURL(workspace).href]),
    );
  } finally {
    db.close();
  }
  const scoped = new AntigravityLocalStore({ HOME: root }, undefined, { sharedSlot: slot });
  const outside = new AntigravityLocalStore({ HOME: root }, undefined, { sharedSlot: sibling });
  expect(scoped.proveSharedWorkspace(nativeId, workspace)).toMatchObject({
    cliDatabaseIdentity: expect.any(String),
    appIde: null,
  });
  expect(() => scoped.proveSharedWorkspace(nativeId, otherWorkspace)).toThrow(
    "session-unavailable",
  );
  expect(() => outside.proveSharedWorkspace(nativeId, workspace)).toThrow("session-unavailable");
  expect(new AntigravityLocalStore({ HOME: root }).trajectoryVersion(nativeId).cli).toBeNull();
});
