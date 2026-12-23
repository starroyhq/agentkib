// @vitest-environment node
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { readManagedRecord, saveManagedRecord } from "../../../packages/backend/src/managed-ledger";
import {
  CodexWorkspaceResumeTickets,
  codexRolloutVersion,
} from "../../../packages/backend/src/agents/codex/workspace-resume";
import { fixture, nativeId } from "./fixtures/codex-auto-continue";
import { withDestination } from "./fixtures/codex-read-delivery-destination";

const refused = { status: 409, body: { error: "session-unavailable" } };
const permitted = { status: 200, body: { features: { send: { available: true } } } };
const policyId = "workspace-write-on-request";
const grid = (["managed", "codex"] as const).flatMap((route) =>
  (["read", "prepare"] as const).map((stage) => ({ route, stage })),
);

function adoptedHistory() {
  const f = fixture(true);
  const record = {
    id: f.summary.id,
    workspace_id: f.summary.workspace_id,
    workspace: f.workspace,
    cwd: f.workspace,
    home: f.home,
    native_id: nativeId,
    title: f.summary.title,
    created_at: "2026-12-23T00:00:00Z",
    adopted: true,
    released: false,
    archived: false,
  };
  saveManagedRecord(f.root, record);
  const appendPolicy = (fields: Record<string, unknown>) => {
    const entry = { type: "turn_context", payload: { cwd: f.workspace, ...fields } };
    writeFileSync(
      f.compressedTranscript,
      zstdCompressSync(f.history + JSON.stringify(entry) + "\n"),
    );
  };
  const latest = () => {
    const current = readManagedRecord(f.root, record.id);
    expect(current).toBeDefined();
    return current!;
  };
  return { f, record, appendPolicy, latest };
}

describe.each(["paired HTTP", "paired WebSocket", "desktop direct"] as const)(
  "Codex policy selection via %s",
  (transport) => {
    it.each(grid)(
      "invalidates a changed effective ledger policy at $stage on $route",
      async ({ route, stage }) => {
        const { f, appendPolicy, latest } = adoptedHistory();
        const path = "/" + route + "/capabilities?sessionId=" + f.summary.id;
        const choose = async () => {
          const state = await f.live();
          const outcome = await f.web.managedControl({
            operation: "settings",
            sessionId: f.summary.id,
            requestId: randomUUID(),
            deviceId: "fixture",
            runtimeBootId: state.runtimeBootId,
            expectedRevision: state.revision,
            experimentalEnabled: true,
            policyId,
          });
          expect(outcome).toMatchObject({ accepted: true, appliesTo: "next-turn" });
        };
        const disabled = {
          status: 200,
          body: {
            features: { send: { available: false, reason: "native-policy-unconfirmed" } },
          },
        };
        const localSelection = (policyReselected: boolean) => {
          const row = latest();
          saveManagedRecord(f.root, { ...row, snapshot: { ...row.snapshot, policyReselected } });
        };
        await choose();
        expect(latest().snapshot).toMatchObject({ settingsStaged: true });
        expect(latest().snapshot).not.toHaveProperty("policyReselected");
        appendPolicy({ approval_policy: "on-request" });

        let onObservation: (() => Promise<void> | void) | undefined;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || !onObservation) return;
            const change = onObservation;
            onObservation = undefined;
            return change();
          },
          async (read) => {
            expect(await read(path)).toMatchObject(disabled);
            const run = async (change: () => Promise<void> | void) => {
              onObservation = change;
              const response = await read(path);
              expect(onObservation).toBeUndefined();
              return response;
            };
            expect(await run(choose)).toEqual(refused);
            const row = latest();
            expect(row).toMatchObject({
              policy_id: policyId,
              policy_override: true,
              snapshot: { revision: 2, settingsStaged: true, policyReselected: true },
            });
            expect(await read(path)).toMatchObject(permitted);

            expect(await run(() => localSelection(false))).toEqual(refused);
            expect(await read(path)).toMatchObject(disabled);

            expect(
              await run(() => {
                localSelection(true);
                localSelection(false);
              }),
            ).toEqual(refused);
            expect(await read(path)).toMatchObject(disabled);

            expect(
              await run(() => {
                const current = latest();
                saveManagedRecord(f.root, {
                  ...current,
                  snapshot: { ...current.snapshot, revision: 3 },
                });
              }),
            ).toMatchObject(disabled);
            expect(f.methods).not.toContain("turn/start");
            expect(f.start).not.toHaveBeenCalled();
          },
        );
      },
    );

    it.each(grid)(
      "orders completed policy attachments at $stage on $route",
      async ({ route, stage }) => {
        const { f, record, appendPolicy } = adoptedHistory();
        appendPolicy({
          approval_policy: "on-request",
          approvals_reviewer: "user",
          sandbox_policy: { type: "read-only" },
        });
        const path = "/" + route + "/capabilities?sessionId=" + f.summary.id;
        const original = CodexWorkspaceResumeTickets.prototype.hasAttachment;
        let tickets: CodexWorkspaceResumeTickets | undefined;
        vi.spyOn(CodexWorkspaceResumeTickets.prototype, "hasAttachment").mockImplementation(
          function (this: CodexWorkspaceResumeTickets, id: string) {
            if (id === f.summary.id) tickets = this;
            return original.call(this, id);
          },
        );
        const version = codexRolloutVersion(record, f.compressedTranscript);
        expect(version).toBeDefined();
        const disabled = {
          status: 200,
          body: {
            features: {
              send: { available: false, reason: "native-policy-sandbox-type-mismatch" },
            },
          },
        };
        let onObservation: (() => Promise<void> | void) | undefined;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || !onObservation) return;
            const change = onObservation;
            onObservation = undefined;
            return change();
          },
          async (read) => {
            expect(await read(path)).toMatchObject(disabled);
            expect(tickets).toBeInstanceOf(CodexWorkspaceResumeTickets);
            const authority = tickets!;
            const attach = () => authority.attached(record.id, version);
            const release = () => authority.released(record.id);
            const run = async (change: () => Promise<void> | void) => {
              onObservation = change;
              const response = await read(path);
              expect(onObservation).toBeUndefined();
              return response;
            };

            expect(await run(attach)).toEqual(refused);
            expect(await read(path)).toMatchObject(permitted);
            expect(await run(attach)).toMatchObject(permitted);
            expect(await run(release)).toEqual(refused);
            expect(await read(path)).toMatchObject(disabled);
            expect(await run(release)).toMatchObject(disabled);
            expect(f.start).not.toHaveBeenCalled();
          },
        );
      },
    );
  },
);

it("publishes attachments only after the earlier handoff releases its guard", async () => {
  const { f, record, appendPolicy } = adoptedHistory();
  appendPolicy({
    approval_policy: "on-request",
    approvals_reviewer: "user",
    sandbox_policy: { type: "read-only" },
  });
  const original = CodexWorkspaceResumeTickets.prototype.hasAttachment;
  let tickets: CodexWorkspaceResumeTickets | undefined;
  vi.spyOn(CodexWorkspaceResumeTickets.prototype, "hasAttachment").mockImplementation(function (
    this: CodexWorkspaceResumeTickets,
    id: string,
  ) {
    if (id === f.summary.id) tickets = this;
    return original.call(this, id);
  });
  let armed = false;
  let settled: Promise<void> | void;
  await withDestination(
    f,
    "paired HTTP",
    (when) => {
      if (when !== "handoff" || !armed) return;
      armed = false;
      expect(tickets).toBeDefined();
      settled = tickets!.attached(record.id, codexRolloutVersion(record, f.compressedTranscript));
      expect(settled).toBeInstanceOf(Promise);
      expect(tickets!.hasAttachment(record.id)).toBe(false);
    },
    async (read) => {
      const path = "/managed/capabilities?sessionId=" + record.id;
      const disabled = {
        status: 200,
        body: { features: { send: { available: false } } },
      };
      expect(await read(path)).toMatchObject(disabled);
      armed = true;
      expect(await read(path)).toMatchObject(disabled);
      expect(armed).toBe(false);
      await settled;
      expect(await read(path)).toMatchObject(permitted);
    },
  );
});

it("keeps confirmed native policy eligible when an unused local choice changes", async () => {
  const { f, record, appendPolicy } = adoptedHistory();
  appendPolicy({
    approval_policy: "on-request",
    approvals_reviewer: "user",
    sandbox_policy: {
      type: "workspace-write",
      writable_roots: [f.workspace],
      network_access: false,
      exclude_tmpdir_env_var: true,
      exclude_slash_tmp: true,
    },
  });
  const staged = {
    ...record,
    policy_id: policyId,
    policy_override: true,
    snapshot: { settingsStaged: true, policyReselected: false },
  };
  saveManagedRecord(f.root, staged);

  let change = false;
  await withDestination(
    f,
    "paired HTTP",
    (when) => {
      if (when !== "prepare" || !change) return;
      change = false;
      saveManagedRecord(f.root, {
        ...staged,
        snapshot: { ...staged.snapshot, policyReselected: true },
      });
    },
    async (read) => {
      const path = "/managed/capabilities?sessionId=" + record.id;
      expect(await read(path)).toMatchObject(permitted);
      change = true;
      expect(await read(path)).toMatchObject(permitted);
      expect(change).toBe(false);
      expect(await read(path)).toMatchObject(permitted);
      expect(f.start).not.toHaveBeenCalled();
    },
  );
});
