import { DatabaseSync } from "node:sqlite";
import { queueEvidenceSnapshot } from "../../../packages/backend/src/sessions/queue-evidence-snapshot";
import { describe, expect, it } from "vitest";
import {
  adjudicateAttempt,
  adjudicateEvidence,
  observeAttempt,
  queueDeliveryTransition,
  type EvidenceAxis,
  type EvidenceVector,
} from "../../../packages/backend/src/sessions/evidence-adjudication";
import { transitionAuthority } from "../../../packages/backend/src/sessions/transition-authority";

const ranks: EvidenceAxis[] = ["P", "F", "M", "X"];

describe("evidence adjudication", () => {
  it("routes every protected effect through the closed transition vocabulary", () => {
    const facts = { R: "P", W: "P", C: "P", H: "P", B: "P", G: "P" } as const;
    expect(
      transitionAuthority({ kind: "facts", facts, action: "admit", proposal: "ordinary" }),
    ).toEqual({
      effect: "allow-admit",
      verdict: "allow",
    });
    expect(
      transitionAuthority({
        kind: "facts",
        facts,
        action: "renumber",
        proposal: "replace",
        proposalValid: true,
      }),
    ).toEqual({ effect: "reserve-successor", verdict: "replace" });
    expect(
      transitionAuthority({
        kind: "facts",
        facts: { ...facts, H: "M" },
        action: "recover",
        proposal: "ordinary",
      }),
    ).toEqual({ effect: "hold", verdict: "retain" });
  });

  it.each([
    ["not-started", "accepted", false, "preserve"],
    ["preflight-closed", "replace", false, "retire-attempt"],
    ["dispatched", "accepted", false, "settle-delivery"],
    ["dispatched", "replace", true, "wait-for-resume"],
  ] as const)("keeps delivery effects explicit for %s/%s", (stage, verdict, revoked, effect) => {
    expect(transitionAuthority({ kind: "delivery", stage, verdict, revoked })).toMatchObject({
      effect,
      transition: effect,
    });
  });

  it.each([
    ["claimed", "unknown", true, "activation-hold"],
    ["dispatched", "none", false, "activation-hold"],
    ["claimed", "settled", true, "settle-delivery"],
    ["claimed", "successor", true, "reserve-successor"],
    ["claimed", "none", false, "activation-hold"],
  ] as const)(
    "uses the same activation decision for online and restart observations (%s/%s)",
    (status, durable, requireConfirmation, effect) => {
      expect(
        transitionAuthority({
          kind: "activation",
          lifecycle: "active",
          status,
          durable,
          requireConfirmation,
        }),
      ).toEqual({ effect });
    },
  );

  it.each(["active", "archived", "discarded"] as const)(
    "keeps queue lifecycle %s at every object-effect admission",
    (lifecycle) => {
      const active = lifecycle === "active";
      expect(
        transitionAuthority({ kind: "queue-lifecycle", action: "advance", lifecycle }).effect,
      ).toBe(active ? "allow" : "reject");
      expect(
        transitionAuthority({
          kind: "queue-lifecycle",
          action: "discard",
          lifecycle,
          ownerMatches: true,
        }).effect,
      ).toBe(lifecycle === "archived" ? "allow-withdraw" : "reject");
      expect(
        transitionAuthority({
          kind: "queue-lifecycle",
          action: "discard",
          lifecycle,
          ownerMatches: false,
        }).effect,
      ).toBe("reject");
      expect(
        transitionAuthority({
          kind: "activation",
          lifecycle,
          status: "claimed",
          durable: "settled",
          requireConfirmation: false,
        }).effect,
      ).toBe(active ? "settle-delivery" : "preserve");
      const input = { lifecycle, subject: "item", inTransaction: true };
      const prepare = transitionAuthority({
        ...input,
        kind: "queue-prepare",
        requested: "item",
        current: "item",
        bootId: "boot",
        expectedBootId: "boot",
      });
      const handoff = transitionAuthority({ ...input, kind: "queue-handoff", H: "P", G: "P" });
      const changes = (["edit", "withdraw", "retain", "recover"] as const).map((action) =>
        transitionAuthority({
          ...input,
          kind: "queue-change",
          action,
          reportCustody: "verified",
          owned: true,
          writes: ["queue:item"],
        }),
      );
      for (const decision of [prepare, handoff, ...changes])
        expect(Object.hasOwn(decision, "permit")).toBe(active);
      for (const verdict of ["accepted", "replace"] as const) {
        const result = transitionAuthority({
          kind: "checked-delivery",
          lifecycle,
          stage: "dispatched",
          verdict,
          revoked: false,
          subject: "item",
        });
        expect(result.transition).toBe(
          active ? (verdict === "accepted" ? "settle-delivery" : "retire-attempt") : "preserve",
        );
        expect(Object.hasOwn(result, "permit")).toBe(active);
      }
    },
  );

  it("denies withdrawal at the permit and resulting-effect boundaries until report custody returns", () => {
    for (const reportCustody of ["verified", "unverified"] as const) {
      const lifecycle = "active";
      const allowed = reportCustody === "verified";
      expect(
        transitionAuthority({
          kind: "queue-lifecycle",
          lifecycle,
          action: "withdraw",
          reportCustody,
        }).effect,
      ).toBe(allowed ? "allow" : "reject");
      const decision = transitionAuthority({
        kind: "queue-change",
        lifecycle,
        action: "withdraw",
        reportCustody,
        subject: "original",
        inTransaction: true,
        owned: true,
        writes: ["queue:item:withdraw"],
      });
      expect(decision.effect).toBe(allowed ? "allow-queue-change" : "reject");
      expect(Object.hasOwn(decision, "permit")).toBe(allowed);
    }
    for (const lifecycle of ["active", "archived", "discarded"] as const)
      for (const owned of [true, false]) {
        const decision = transitionAuthority({
          kind: "queue-change",
          lifecycle,
          action: "discard",
          reportCustody: "verified",
          subject: "archive",
          inTransaction: true,
          owned,
          writes: ["queue:item:discard", "command:archive-receipt"],
        });
        expect(Object.hasOwn(decision, "permit")).toBe(lifecycle === "archived" && owned);
      }
  });

  it("partitions all 16384 vectors and proposal choices exactly once", () => {
    const totals = { retain: 0, reject: 0, replace: 0, allow: 0 };
    for (let word = 0; word < 4096; word++) {
      const axis = (position: number) => ranks[(word >>> (position * 2)) & 3]!;
      const vector = { R: axis(0), W: axis(1), C: axis(2), H: axis(3), B: axis(4), G: axis(5) };
      const values = Object.values(vector);
      const conflictOrMissing = values.includes("X") || values.includes("M");
      const allProven = values.every((value) => value === "P");
      // Evaluate each predicate independently before comparing with the implementation.
      for (const proposalValid of [false, true]) {
        for (const replace of [false, true]) {
          const predicates = {
            retain: conflictOrMissing,
            reject: !conflictOrMissing && (!allProven || !proposalValid),
            replace: allProven && proposalValid && replace,
            allow: allProven && proposalValid && !replace,
          };
          const expected = Object.entries(predicates).filter(([, matches]) => matches);
          const actual = adjudicateEvidence(
            vector,
            replace ? "replace" : "ordinary",
            proposalValid,
          );
          if (expected.length !== 1 || expected[0]![0] !== actual)
            throw new Error(JSON.stringify({ vector, proposalValid, replace, expected, actual }));
          totals[actual]++;
        }
      }
    }
    expect(totals).toEqual({ retain: 16128, reject: 254, replace: 1, allow: 1 });
  });

  const scope = {
    operation: "send",
    workspaceId: "workspace",
    executionMode: "antigravity-acp-managed",
  };
  const subjects: Pick<EvidenceVector, "W" | "H" | "B" | "G"> = { W: "P", H: "P", B: "P", G: "P" };
  const accepted = { accepted: true };
  const refusal = { accepted: false, controlOutcome: "not-dispatched" };
  const old = observeAttempt(accepted, undefined, scope);
  const unwritten = observeAttempt(refusal, undefined, scope);

  it.each([
    ["positive receipt", accepted, { turnId: "native" }, "accepted"],
    ["positive unwritten proof", refusal, { agyFirstPromptWritten: false }, "replace"],
    ["acceptance with explicit refusal", accepted, { controlOutcome: "not-dispatched" }, "retain"],
    ["acceptance with unknown", accepted, { controlOutcome: "unknown" }, "retain"],
    ["acceptance with local admission", accepted, { queuedSubmission: {} }, "retain"],
    ["refusal with completion observed", refusal, { completionObserved: true }, "retain"],
    ["refusal with native turn", refusal, { turnId: "native" }, "retain"],
    ["missing receipt", undefined, { agyFirstPromptWritten: false }, "retain"],
  ] as const)("%s", (_name, result, evidence, expected) => {
    const received = observeAttempt(result, evidence, scope);
    expect(adjudicateAttempt([received], subjects)).toBe(expected);
  });

  it("rejects an incompatible mode in durable evidence despite the same accepted result", () => {
    const bad = observeAttempt(accepted, { executionMode: "devin-print" }, scope);
    const omitted = observeAttempt(accepted, {}, scope);
    expect(adjudicateAttempt([bad, old], subjects)).toBe("retain");
    expect(adjudicateAttempt([omitted, old], subjects)).toBe("accepted");
    const alias = observeAttempt(refusal, { ...refusal, executionMode: "acp-managed" }, scope);
    expect(adjudicateAttempt([alias], subjects)).toBe("replace");
  });

  it("conserves the original on incomplete transitions and requires resume after revocation", () => {
    const stages = ["not-started", "preflight-closed", "dispatched", "uncertain"] as const;
    const events = ["accepted", "replace", "retain", "reject"] as const;
    for (const stage of stages) {
      for (const event of events) {
        for (const revoked of [false, true]) {
          const safelyUnwritten =
            event === "replace" && (stage === "preflight-closed" || stage === "dispatched");
          let expected = "preserve";
          if (safelyUnwritten) expected = revoked ? "wait-for-resume" : "retire-attempt";
          else if (stage === "dispatched" && event === "accepted") expected = "settle-delivery";
          expect(queueDeliveryTransition(stage, event, revoked)).toBe(expected);
        }
      }
    }
  });

  it("joins immediate and durable result in either order and after duplication", () => {
    for (const reports of [
      [old, unwritten],
      [unwritten, old],
      [old, unwritten, old],
    ]) {
      expect(adjudicateAttempt(reports, subjects)).toBe("retain");
    }
    expect(adjudicateAttempt([old, old], subjects)).toBe("accepted");
    expect(adjudicateAttempt([unwritten, unwritten], subjects)).toBe("replace");
    expect(adjudicateAttempt([unwritten], subjects, false)).toBe("reject");
  });

  it.each(["W", "H", "B", "G"] as const)(
    "blocks both terminal transitions when %s loses proof",
    (axis) => {
      for (const proof of ["M", "X", "F"] as const) {
        const verdict = proof === "F" ? "reject" : "retain";
        expect(adjudicateAttempt([old], { ...subjects, [axis]: proof })).toBe(verdict);
        expect(adjudicateAttempt([unwritten], { ...subjects, [axis]: proof })).toBe(verdict);
      }
    },
  );
});

it("keeps competing owners connected through different retired attempts after all items leave", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE managed_commands (
      request_id TEXT PRIMARY KEY, session_id TEXT, device_id TEXT, fingerprint TEXT,
      claim_version INTEGER, phase TEXT, result TEXT, evidence TEXT
    )`);
    const write = db.prepare(
      "INSERT INTO managed_commands VALUES (?, ?, 'device', 'hash', 1, 'resolved', ?, ?)",
    );
    const origin = (requestId: string, item: string, attempt: string, session = "session") =>
      write.run(
        requestId,
        session,
        JSON.stringify({ accepted: true, queuedSubmission: { id: item, requestId: attempt } }),
        JSON.stringify({ operation: "queue-add", workspaceId: "workspace" }),
      );
    origin("first", "item-a", "attempt-a");
    origin("second", "item-b", "attempt-a");
    // A successful edit references the same stable item after the first attempt was retired.
    write.run(
      "edit",
      "session",
      JSON.stringify({
        accepted: true,
        queuedSubmission: {
          id: "item-b",
          requestId: "attempt-b",
        },
      }),
      JSON.stringify({ operation: "queue-update", workspaceId: "workspace" }),
    );
    origin("third", "item-c", "attempt-b");
    origin("unaffected", "item-d", "attempt-d");
    origin("unrelated scope", "item-x", "attempt-x", "other");
    const scope = { sessionId: "session", workspaceId: "workspace" };
    const snapshot = queueEvidenceSnapshot(db, [], scope);
    for (const id of ["first", "second", "third", "edit", "item-b", "attempt-b"])
      expect(snapshot.ownership([id])).toBe("X");
    expect(snapshot.ownership(["unaffected"])).toBe("P");
    expect(snapshot.ownership(["attempt-x"])).toBe("P");
  } finally {
    db.close();
  }
});

it("checks competing live holds in other scopes even without a second admission receipt", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE managed_commands (
      request_id TEXT PRIMARY KEY, session_id TEXT, device_id TEXT, fingerprint TEXT,
      claim_version INTEGER, phase TEXT, result TEXT, evidence TEXT
    );
    CREATE TABLE claude_host_states (session_id TEXT PRIMARY KEY, record TEXT);`);
    const save = db.prepare("INSERT INTO claude_host_states VALUES (?,?)");
    const key = "serial-session-queue:session:first";
    const item = {
      kind: "queue",
      id: "stable-item",
      originRequestId: "origin",
      requestId: "attempt",
    };
    const scope = { key, sessionId: "session", workspaceId: "workspace" };
    const ownership = () => queueEvidenceSnapshot(db, [item], scope).ownership([item.requestId]);
    save.run(key, JSON.stringify({ work: [item] }));
    save.run(
      "serial-session-queue:session:unrelated",
      JSON.stringify({
        work: [
          { ...item, id: "other", originRequestId: "other-origin", requestId: "other-attempt" },
        ],
      }),
    );
    expect(ownership()).toBe("P");
    save.run(
      "serial-session-queue:peer:only-origin",
      JSON.stringify({
        work: [{ ...item, id: "peer-item", originRequestId: "peer-origin", requestId: "attempt" }],
      }),
    );
    expect(ownership()).toBe("X");
    db.prepare(
      "DELETE FROM claude_host_states WHERE session_id LIKE 'serial-session-queue:peer:%'",
    ).run();
    expect(ownership()).toBe("P");
    save.run("serial-session-queue:session:new-binding", JSON.stringify({ work: [item] }));
    expect(ownership()).toBe("X");
  } finally {
    db.close();
  }
});
