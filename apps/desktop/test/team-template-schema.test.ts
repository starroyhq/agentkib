// @vitest-environment node

import { readFileSync } from "node:fs";
import {
  REMOTE_ERROR_CODES as codes,
  REMOTE_PROJECT_AGENT_TEAM_TEMPLATE_CONTRACT as contract,
  type ProjectAgentTeamCoverInput,
  type ProjectAgentTeamPositionAssignment,
  type ProjectAgentTeamSaveInput,
  type ProjectAgentTeamTemplate,
} from "@agentkib/runtime-protocol";
import { describe, expect, it } from "vitest";
import {
  isTeamTemplateOperation,
  readTeamInput,
  teamCoverSchema,
  teamPositionSchema,
  teamSaveSchema,
  teamTemplateSchema,
} from "../../../packages/backend/src/orchestration/team-template/schema";

const fixture = JSON.parse(
  readFileSync(
    new URL(
      "../../../packages/runtime-protocol/test/fixtures/project-agent-team-template.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as {
  assignExisting: { teamPosition: ProjectAgentTeamPositionAssignment };
  assignNewSession: { teamPosition: ProjectAgentTeamPositionAssignment };
  saveCustom: ProjectAgentTeamSaveInput & { template: ProjectAgentTeamTemplate };
  saveTier: ProjectAgentTeamSaveInput;
  setCover: ProjectAgentTeamCoverInput;
};

function payload<T extends { operation: string; sessionId: string }>(value: T) {
  const { operation: _operation, sessionId: _sessionId, ...rest } = value;
  return rest;
}

describe("project agent team template validation", () => {
  it("accepts the released #777 save, cover and both single-position assignment shapes", () => {
    expect(readTeamInput(teamSaveSchema, payload(fixture.saveCustom))).toEqual(
      payload(fixture.saveCustom),
    );
    expect(readTeamInput(teamSaveSchema, payload(fixture.saveTier))).toEqual(
      payload(fixture.saveTier),
    );
    expect(readTeamInput(teamCoverSchema, payload(fixture.setCover))).toEqual(
      payload(fixture.setCover),
    );
    for (const { teamPosition } of [fixture.assignExisting, fixture.assignNewSession]) {
      expect(readTeamInput(teamPositionSchema, teamPosition)).toEqual(teamPosition);
    }
  });

  it.each([
    ["duplicate roles", (t: ProjectAgentTeamTemplate) => t.roles.push(t.roles[0]!)],
    ["duplicate judgments", (t) => t.roles[0]!.judgments.push(t.roles[0]!.judgments[0]!)],
    ["duplicate positions", (t) => (t.positions[1]!.positionId = t.positions[0]!.positionId)],
    ["duplicate rule IDs", (t) => t.rules.push(t.rules[0]!)],
    ["missing position role", (t) => (t.positions[0]!.roleId = "missing")],
    ["missing rule role", (t) => t.rules[0]!.stages.unshift({ roles: ["missing"] })],
    ["duplicate stage roles", (t) => t.rules[0]!.stages.unshift({ roles: ["backend", "backend"] })],
    [
      "mixed user approval and roles",
      (t) => t.rules[0]!.stages.unshift({ roles: ["backend"], userApproval: true }),
    ],
    ["tier gap", (t) => t.tiers.splice(1, 1)],
    ["changed tier prefix", (t) => t.tiers[1]!.positions.reverse()],
    ["duplicate tier position", (t) => (t.tiers[0]!.positions[1] = t.tiers[0]!.positions[0]!)],
    ["unknown tier position", (t) => (t.tiers[0]!.positions[1] = "missing")],
    ["unreachable final position", (t) => t.tiers.pop()],
  ] as [string, (template: ProjectAgentTeamTemplate) => unknown][])(
    "rejects a custom definition with %s",
    (_name, mutate) => {
      const template = structuredClone(fixture.saveCustom.template);
      mutate(template);
      expect(() => readTeamInput(teamTemplateSchema, template)).toThrow(codes.invalidLeadRequest);
    },
  );

  it("counts UTF-8 bytes instead of UTF-16 length across a multi-byte definition", () => {
    const template = structuredClone(fixture.saveCustom.template);
    for (const position of template.positions) position.openingMessage = "工".repeat(300);
    for (const role of template.roles) role.description = "核".repeat(280);

    const raw = JSON.stringify(template);
    expect(raw.length).toBeLessThan(contract.limits.maxTemplateBytes);
    expect(Buffer.byteLength(raw, "utf8")).toBeGreaterThan(contract.limits.maxTemplateBytes);
    expect(() => readTeamInput(teamTemplateSchema, template)).toThrow(codes.invalidLeadRequest);
  });

  it("enforces the incoming byte limit even if trimming would shrink the stored definition", () => {
    const template = structuredClone(fixture.saveCustom.template);
    const padding = contract.limits.maxTemplateBytes - Buffer.byteLength(JSON.stringify(template));
    template.label += " ".repeat(padding);
    expect(readTeamInput(teamTemplateSchema, template)).toEqual(fixture.saveCustom.template);

    template.label += " ";
    expect(() => readTeamInput(teamTemplateSchema, template)).toThrow(codes.invalidLeadRequest);
  });

  it("rejects a conflicting save ID, a missing custom tier and a caller-authored built-in", () => {
    const valid = payload(fixture.saveCustom);
    expect(() =>
      readTeamInput(teamSaveSchema, { ...valid, templateId: "another-template" }),
    ).toThrow(codes.invalidLeadRequest);
    const template = structuredClone(valid.template);
    template.tiers.pop();
    template.positions.pop();
    expect(() => readTeamInput(teamSaveSchema, { ...valid, template, tier: 8 })).toThrow(
      codes.invalidLeadRequest,
    );
    expect(() => readTeamInput(teamTemplateSchema, { ...valid.template, builtin: true })).toThrow(
      codes.invalidLeadRequest,
    );
  });

  it("rejects duplicate confirmation positions or sessions and free-mode detach requests", () => {
    const valid = payload(fixture.saveTier);
    const first = { positionId: "pos-dev-fe", sessionId: "worker-ui" };
    for (const second of [
      { ...first, sessionId: "another-session" },
      { ...first, positionId: "pos-arch" },
    ]) {
      expect(() =>
        readTeamInput(teamSaveSchema, { ...valid, confirmedRemovals: [first, second] }),
      ).toThrow(codes.invalidLeadRequest);
    }
    const { tier: _tier, ...free } = valid;
    expect(() => readTeamInput(teamSaveSchema, { ...free, templateId: null })).toThrow(
      codes.invalidLeadRequest,
    );
    expect(
      readTeamInput(teamSaveSchema, { ...free, templateId: null, confirmedRemovals: [] }),
    ).toMatchObject({ templateId: null, confirmedRemovals: [] });
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "2"])(
    "rejects malformed workspace or team revision %s across the three write shapes",
    (revision) => {
      for (const field of ["expectedRevision", "expectedTeamRevision"]) {
        expect(() =>
          readTeamInput(teamSaveSchema, { ...payload(fixture.saveTier), [field]: revision }),
        ).toThrow(codes.invalidLeadRequest);
        expect(() =>
          readTeamInput(teamCoverSchema, { ...payload(fixture.setCover), [field]: revision }),
        ).toThrow(codes.invalidLeadRequest);
        expect(() =>
          readTeamInput(teamPositionSchema, {
            ...fixture.assignExisting.teamPosition,
            [field]: revision,
          }),
        ).toThrow(codes.invalidLeadRequest);
      }
    },
  );

  it("recognizes only the three released host team operations", () => {
    expect(isTeamTemplateOperation(contract.readOperation)).toBe(true);
    expect(isTeamTemplateOperation(contract.saveOperation)).toBe(true);
    expect(isTeamTemplateOperation(contract.coverOperation)).toBe(true);
    expect(isTeamTemplateOperation(contract.saveWireOperation)).toBe(false);
    expect(isTeamTemplateOperation("lead-assign-workers")).toBe(false);
  });
});
