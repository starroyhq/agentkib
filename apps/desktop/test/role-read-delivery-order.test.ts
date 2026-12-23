// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectAgentLeadTransferInput } from "@agentkib/runtime-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import {
  defaultLeadScope,
  LeadRegistry,
  type Lane,
} from "../../../packages/backend/src/orchestration-registry";
import { beginRoleReadObservation } from "../../../packages/backend/src/orchestration/role-read-observation";
import {
  consumeReadDelivery,
  openReadDeliveryAuthority,
} from "../../../packages/backend/src/sessions/read-delivery-coordination";
import { installReadDeliveryWriteAuthority } from "../../../packages/backend/src/sessions/read-delivery-write";

const source = "lead-source";
const target = "lead-target";
const worker = "worker-one";
const hidden = "future-worker";
const createdAt = "2026-12-04T12:00:00.000Z";
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "agentkib-role-read-order-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const registry = new LeadRegistry(root, "fixture-boot");
  registry.create({
    sessionId: source,
    deviceId: "desktop-local",
    createdAt,
    scope: defaultLeadScope(["workspace"]),
    paused: true,
    reason: "user-paused",
  });
  const authority = openReadDeliveryAuthority(root);
  cleanups.push(() => authority.close(), installReadDeliveryWriteAuthority(root, authority));
  const lane: Lane = {
    id: "lane-one",
    name: "fixture-worker",
    sessionId: worker,
    agent: "claude-code",
    workspaceId: "workspace",
    policyId: null,
    title: "Fixture",
    createdAt,
    reportedTurns: [],
    lastReport: null,
  };
  const observe = (...ids: string[]) => {
    const observation = beginRoleReadObservation(root);
    cleanups.push(observation.close);
    if (ids.length) observation.dependOn(ids);
    return observation;
  };
  const issue = (...ids: string[]) => {
    const observation = observe(...ids);
    return authority.register("role", observation.current, observation.close);
  };
  const consume = (ticket: ReturnType<typeof issue>, deliver: () => void) =>
    consumeReadDelivery(root, authority.instance, ticket, "role", deliver);
  const assign = () => registry.registerWorkers(source, () => [lane], null);
  const seedHiddenRole = () => {
    const database = openManagedLedger(root)!;
    try {
      database
        .prepare("UPDATE orchestration_leads SET record=json_insert(record, '$.lanes[#]', json(?))")
        .run(JSON.stringify({ ...lane, sessionId: hidden, id: "future-lane", agent: "future" }));
    } finally {
      database.close();
    }
  };
  return { registry, observe, issue, consume, assign, seedHiddenRole };
}

it("retires affected and late-bound role observations on ordinary role writes even after ABA", () => {
  const { registry, observe, issue, consume, assign } = fixture();
  const pending = observe();
  const unrelatedPending = observe();
  const formerlyIndependent = issue("canonical-worker", worker);
  const beforeAssignment = issue(worker);
  const unaffected = issue("unrelated");
  const deliver = vi.fn();
  consume(issue(worker), () => {
    expect(assign).toThrow();
    expect(registry.observeLead(source)?.lanes).toEqual([]);
  });
  assign();
  expect(() => consume(beforeAssignment, deliver)).toThrow();
  const beforeRelease = issue(worker);
  registry.remove(source);
  pending.dependOn(["canonical-worker", worker]);
  unrelatedPending.dependOn(["unrelated"]);
  expect(pending.current()).toBe(false);
  expect(unrelatedPending.current()).toBe(true);
  expect(() => consume(beforeRelease, deliver)).toThrow();
  expect(() => consume(formerlyIndependent, deliver)).toThrow();
  expect(deliver).not.toHaveBeenCalled();
  consume(unaffected, deliver);
  expect(deliver).toHaveBeenCalledOnce();
});

it("retains role tickets for report-only writes and retires hidden workers only on release", () => {
  const { registry, issue, consume, assign, seedHiddenRole } = fixture();
  assign();
  seedHiddenRole();
  const reportOnly = issue(source, worker, hidden);
  registry.update(source, (lead) => {
    lead.paused = false;
    lead.reason = null;
    lead.lanes[0].reportedTurns.push("fixture-turn");
  });
  const deliver = vi.fn();
  consume(reportOnly, deliver);
  expect(deliver).toHaveBeenCalledOnce();
  const beforeHiddenRelease = issue(hidden);
  registry.remove(source);
  expect(() => consume(beforeHiddenRelease, deliver)).toThrow();
  expect(deliver).toHaveBeenCalledOnce();
});

it("commits lead transfer behind the delivery gate and invalidates both sides and hidden members", () => {
  const { registry, issue, consume, assign, seedHiddenRole } = fixture();
  assign();
  seedHiddenRole();
  const request: ProjectAgentLeadTransferInput = {
    operation: "lead-transfer",
    requestId: randomUUID(),
    sessionId: source,
    targetSessionId: target,
    expectedLeadCreatedAt: createdAt,
    expectedRevision: registry.observeLead(source)!.revision,
  };
  const transfer = () =>
    registry.transfer(request, {
      deviceId: "desktop-local",
      sourceWorkspaceId: "workspace",
      targetWorkspaceId: "workspace",
      assertCurrent() {},
    });
  const oldTickets = [source, target, worker, hidden].map((id) => issue(id));
  const unrelated = issue("unrelated");
  consume(issue(target), () => {
    expect(transfer).toThrow();
    expect(registry.observeLead(target)).toBeNull();
    expect(registry.observeLead(source)).not.toBeNull();
  });
  const result = transfer();
  const deliver = vi.fn();
  for (const ticket of oldTickets) expect(() => consume(ticket, deliver)).toThrow();
  expect(deliver).not.toHaveBeenCalled();
  const current = issue(target, worker, hidden);
  expect(transfer()).toEqual(result);
  consume(current, deliver);
  consume(unrelated, deliver);
  expect(deliver).toHaveBeenCalledTimes(2);
});
