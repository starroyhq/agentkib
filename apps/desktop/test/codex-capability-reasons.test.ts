import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { saveManagedRecord } from "../../../packages/backend/src/managed-ledger";
import { fixture, nativeId } from "./fixtures/codex-auto-continue";

it("projects only confirmed directory reasons into cold Codex capabilities", async () => {
  const f = fixture();
  saveManagedRecord(f.root, {
    id: f.summary.id,
    workspace_id: f.summary.workspace_id,
    workspace: f.workspace,
    home: f.home,
    native_id: nativeId,
    title: f.summary.title,
    created_at: new Date().toISOString(),
    policy_id: "workspace-write-on-request",
    adopted: true,
    released: false,
    archived: false,
    snapshot: { revision: 0 },
  });
  const read = () =>
    f.web.managedQuery({
      operation: "capabilities",
      sessionId: f.summary.id,
      experimentalEnabled: true,
    });
  const locate = vi.spyOn(f.readers, "verifiedCodexControlDirectory");
  for (const message of [
    "Synthetic directory probe failure",
    REMOTE_ERROR_CODES.codexSessionDirectoryMissing,
  ]) {
    locate.mockImplementation(() => {
      throw new Error(message);
    });
    const result = await read();
    const reason = REMOTE_ERROR_CODES.sessionUnavailable;
    expect(result).toMatchObject({
      reason,
      features: {
        inspect: { available: true },
        send: { available: false, reason },
        attachments: { available: false, reason },
      },
    });
    expect(JSON.stringify(result)).not.toContain(message);
  }
  locate.mockReturnValue(undefined);
  expect(await read()).toMatchObject({
    reason: REMOTE_ERROR_CODES.codexSessionDirectoryUnverified,
    features: {
      send: { available: false, reason: REMOTE_ERROR_CODES.codexSessionDirectoryUnverified },
    },
  });
  locate.mockReturnValue({ id: nativeId, cwd: f.workspace });
  expect(await read()).toMatchObject({
    reason: null,
    features: { send: { available: true }, attachments: { available: true } },
  });
  expect(f.start).not.toHaveBeenCalled();
});

it("uses the generic capability reason when a real directory lookup fails unexpectedly", async () => {
  const f = fixture();
  const cwd = join(f.workspace, "execution");
  symlinkSync(cwd, cwd, "junction");
  saveManagedRecord(f.root, {
    id: f.summary.id,
    workspace_id: f.summary.workspace_id,
    workspace: f.workspace,
    home: f.home,
    native_id: nativeId,
    title: f.summary.title,
    created_at: new Date().toISOString(),
    policy_id: "workspace-write-on-request",
    adopted: true,
    released: false,
    archived: false,
    snapshot: { revision: 0 },
  });
  const locate = vi.spyOn(f.readers, "verifiedCodexControlDirectory");
  locate.mockReturnValue({ id: nativeId, cwd });
  const request = { sessionId: f.summary.id };
  const read = () =>
    f.web.managedQuery({ ...request, operation: "capabilities", experimentalEnabled: true });
  const result = await read();
  const reason = REMOTE_ERROR_CODES.sessionUnavailable;
  expect(result).toMatchObject({
    reason,
    features: {
      send: { available: false, reason },
      attachments: { available: false, reason },
      "queue-list": { available: false, reason },
    },
  });
  const encoded = JSON.stringify(result);
  expect(encoded).not.toContain("codex-session-directory-unavailable");
  expect(encoded).not.toContain("ELOOP");
  expect(encoded).not.toContain(cwd);
  expect(f.start).not.toHaveBeenCalled();

  unlinkSync(cwd);
  locate.mockReturnValue({ id: nativeId, cwd: f.workspace });
  expect(await read()).toMatchObject({ reason: null, features: { send: { available: true } } });
});
