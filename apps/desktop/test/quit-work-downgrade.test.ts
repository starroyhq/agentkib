// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { QuitWork } from "../../../packages/backend/src/sessions/quit-work";
import {
  codexQuitActionV1,
  legacyManualQuitWork,
  quitWorkJournalV1,
} from "./fixtures/codex-quit-work-v1";

const dirs: string[] = [];
afterEach(() => {
  for (const directory of dirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(hasSource = true, manualOnly = false) {
  const directory = mkdtempSync(join(tmpdir(), "agentkib-quit-downgrade-"));
  dirs.push(directory);
  const session = { sessionId: "codex-session", title: "Original", agent: "codex" };
  const evidence = {
    turnId: "interrupted-turn",
    nativeId: randomUUID(),
    workspaceId: "workspace",
    createdAt: "2026-12-31T00:00:00.000Z",
    settings: "a".repeat(64),
    history: "verified",
  };
  const sourceWitness = { version: 1, digest: "b".repeat(64) } as const;
  const interrupt = vi.fn(async (_candidate, _turnId, retainSource: boolean) => ({
    ...evidence,
    ...(retainSource && hasSource && { sourceWitness }),
    ...(manualOnly && { manualOnly: true as const }),
  }));
  const dispatch = vi.fn<ConstructorParameters<typeof QuitWork>[1]["dispatch"]>();
  const receipt = vi.fn<ConstructorParameters<typeof QuitWork>[1]["receipt"]>();
  const dependencies: ConstructorParameters<typeof QuitWork>[1] = {
    sessions: async () => [session],
    resumeByDefault: () => true,
    candidate: async (_session, note) => {
      if (manualOnly) note("quit-work-queue-unconfirmed");
      return { turnId: evidence.turnId, ...(manualOnly && { manualOnly: true as const }) };
    },
    assignment: () => undefined,
    interrupt,
    check: async ({ evidence }) => (evidence.manualOnly === true ? "open-session" : true),
    dispatch,
    receipt,
    report: vi.fn(),
  };
  const file = join(directory, "quit-work.json");
  return { directory, session, evidence, sourceWitness, dependencies, file };
}

it("verifies the converted legacy manual checkpoint on the first boot without blocking its batch", async () => {
  const { directory, file, dependencies } = fixture();
  const legacy = legacyManualQuitWork;
  const healthy = {
    ...legacy,
    id: randomUUID(),
    sessionId: "healthy-legacy-session",
    title: "Healthy interruption",
    evidence: { ...legacy.evidence, nativeId: randomUUID() },
  };
  writeFileSync(file, JSON.stringify({ version: 1, entries: [legacy, healthy] }));

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const check = vi.fn<typeof dependencies.check>(async (entry, note) => {
    if (entry.id === healthy.id) return true;
    if (!entry.evidence.manualOnly) {
      entered.resolve();
      await release.promise;
      note(codes.modelUnverified);
    }
    return "open-session";
  });
  const dispatch = vi.fn<typeof dependencies.dispatch>(async () => "continued");
  const upgraded = new QuitWork(directory, { ...dependencies, check, dispatch });
  upgraded.start();
  await entered.promise;
  const first = Promise.all([upgraded.list(), upgraded.resume(legacy.id), upgraded.list()]);
  release.resolve();

  const [list, refusal, concurrentList] = await first;
  expect(list).toEqual([
    {
      id: legacy.id,
      sessionId: legacy.sessionId,
      title: legacy.title,
      agent: legacy.agent,
      status: "interrupted",
      openSession: true,
      resumable: false,
      reason: codes.modelUnverified,
    },
    expect.objectContaining({ id: healthy.id, status: "interrupted", resumable: true }),
  ]);
  expect(concurrentList).toEqual(list);
  expect(refusal).toEqual({ outcome: "manual-required", reason: codes.modelUnverified });
  expect(check.mock.calls.map(([entry]) => [entry.id, entry.evidence.manualOnly])).toEqual([
    [legacy.id, undefined],
    [legacy.id, true],
    [healthy.id, undefined],
  ]);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    version: 1,
    entries: [
      {
        ...legacy,
        reason: codes.modelUnverified,
        evidence: { ...legacy.evidence, manualOnly: true },
      },
      healthy,
    ],
  });
  expect(dispatch).not.toHaveBeenCalled();
  expect(dependencies.receipt).not.toHaveBeenCalled();

  await expect(upgraded.resume(healthy.id)).resolves.toEqual({ outcome: "continued" });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: healthy.id }),
    expect.any(String),
    expect.any(Function),
  );
});

it("shares one pending owner recheck between concurrent reads of the same checkpoint version", async () => {
  const { directory, file, dependencies } = fixture();
  const checkpoint = {
    ...legacyManualQuitWork,
    reason: codes.modelUnverified,
    evidence: { ...legacyManualQuitWork.evidence, manualOnly: true },
  };
  writeFileSync(file, JSON.stringify({ version: 1, entries: [checkpoint] }));
  const entered = Promise.withResolvers<void>();
  const recheck = Promise.withResolvers<void>();
  const check = vi
    .fn<typeof dependencies.check>(async () => "open-session")
    .mockImplementationOnce(async (_entry, note) => {
      note(codes.codexOwnerCheckUnavailable);
      return false;
    })
    .mockImplementationOnce(async (_entry, note) => {
      entered.resolve();
      await recheck.promise;
      note(codes.codexOwnerCheckUnavailable);
      return false;
    });
  const upgraded = new QuitWork(directory, { ...dependencies, check });
  upgraded.start();
  await expect(upgraded.resume(checkpoint.id)).resolves.toEqual({
    outcome: "manual-required",
    reason: codes.codexOwnerCheckUnavailable,
  });

  const pending = Promise.all([upgraded.list(), upgraded.list()]);
  await Promise.race([
    entered.promise,
    pending.then(() => {
      throw new Error("the two lists returned without rechecking the unavailable owner");
    }),
  ]);
  recheck.resolve();
  const [first, second] = await pending;
  expect(check).toHaveBeenCalledTimes(2);
  expect(first).toEqual(second);
  expect(first).toMatchObject([
    {
      id: checkpoint.id,
      openSession: true,
      resumable: false,
      reason: codes.codexOwnerCheckUnavailable,
    },
  ]);
  await expect(upgraded.list()).resolves.toMatchObject([
    { id: checkpoint.id, openSession: true, resumable: false, reason: codes.modelUnverified },
  ]);
  expect(check).toHaveBeenCalledTimes(3);
  expect(dependencies.dispatch).not.toHaveBeenCalled();
});

it("keeps an auto-enabled witnessed checkpoint open-only after V1 downgrade rewrites it", async () => {
  const { directory, session, evidence, sourceWitness, dependencies, file } = fixture();
  const writer = new QuitWork(directory, dependencies);
  const decision = await writer.prepareUpgrade();
  expect(decision).toMatchObject({ resume: true });
  await writer.saveOnShutdown(decision, true);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  const id = saved.entries[0]?.id;
  expect(id).toEqual(expect.any(String));
  expect(dependencies.interrupt).toHaveBeenCalledWith(
    expect.objectContaining({ id, sessionId: session.sessionId }),
    evidence.turnId,
    true,
    true,
  );
  expect(saved).toEqual({
    version: 1,
    entries: [
      {
        ...session,
        id,
        turnId: evidence.turnId,
        phase: "manual",
        evidence: { ...evidence, manualOnly: true },
        reported: false,
        upgrade: true,
        reason: "model-unverified",
        sourceWitness,
      },
    ],
  });

  const old = quitWorkJournalV1.parse(JSON.parse(readFileSync(file, "utf8")));
  expect(old.entries).toEqual([
    {
      ...session,
      id,
      turnId: evidence.turnId,
      phase: "manual",
      evidence: { ...evidence, manualOnly: true },
      reported: false,
      upgrade: true,
    },
  ]);
  expect(codexQuitActionV1(old.entries[0]!)).toBe("open-session");
  writeFileSync(file, JSON.stringify(old));

  const upgraded = new QuitWork(directory, dependencies);
  upgraded.start();
  await expect(upgraded.list()).resolves.toEqual([
    { ...session, id, status: "interrupted", resumable: false, openSession: true },
  ]);
  await expect(upgraded.resume(id)).resolves.toMatchObject({ outcome: "manual-required" });
  expect(dependencies.dispatch).not.toHaveBeenCalled();
  expect(dependencies.receipt).not.toHaveBeenCalled();
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(old);
});

it.each([
  {
    description: "original account source is unavailable",
    hasSource: false,
    manualOnly: false,
    resume: true,
    reason: "model-unverified",
  },
  {
    description: "the original queue is unconfirmed",
    hasSource: true,
    manualOnly: true,
    resume: true,
    reason: "quit-work-queue-unconfirmed",
  },
  {
    description: "the original choice was manual",
    hasSource: true,
    manualOnly: false,
    resume: false,
    reason: undefined,
  },
])(
  "keeps the V1 reader open-only when $description",
  async ({ hasSource, manualOnly, resume, reason }) => {
    const { directory, session, evidence, dependencies, file } = fixture(hasSource, manualOnly);
    const writer = new QuitWork(directory, dependencies);
    const { ticket, work } = await writer.prepare();
    const id = work[0]!.id;
    await writer.saveOnShutdown({ ticket, resume });
    expect(dependencies.interrupt).toHaveBeenCalledWith(
      expect.objectContaining({ id, sessionId: session.sessionId }),
      evidence.turnId,
      resume && !manualOnly,
      false,
    );
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.entries[0]).toMatchObject({
      id,
      phase: "manual",
      evidence: { ...evidence, manualOnly: true },
    });
    expect(saved.entries[0].reason).toBe(reason);
    expect(saved.entries[0]).not.toHaveProperty("sourceWitness");
    expect(codexQuitActionV1(quitWorkJournalV1.parse(saved).entries[0]!)).toBe("open-session");
  },
);
