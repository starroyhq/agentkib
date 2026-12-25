import { describe, expect, it } from "vitest";
import type { ConversationEvent } from "@agentkib/web-client";

import {
  createHistoryPagination,
  isValidMessage,
  mergeLatestPage,
  mergePersistedHistory,
  mergeOrderedPersistedHistory,
  mergePersistedHistoryWithLive,
  mergeNativeCoverage,
  normalizeHistoryPage,
  rememberLiveObservations,
  conversationAddresses,
  type NativeCoverage,
  recordLatestHistoryPage,
} from "@agentkib/conversation-state";

it("protects a proved HTTP row while allowing a matching confirmed update", () => {
  const current = {
    id: "native-reply",
    kind: "agent-message" as const,
    turn_id: "turn",
    content: "Verified current history",
    attachment_count: 0,
    truncated: false,
    block_identity: {
      scope: "A".repeat(22),
      message: "B".repeat(22),
      index: 0,
      kind: "text" as const,
    },
  };
  const historyPagination = createHistoryPagination();
  recordLatestHistoryPage(historyPagination, { events: [current], warnings: [] });
  const unproved = { ...current, block_identity: undefined, content: "Earlier stream overlay" };
  const coverage = { authoritativeTurnIds: ["turn"], removedTurnIds: [], historyPagination };
  expect(mergeNativeCoverage([current], { ...coverage, items: [unproved] })).toEqual([current]);
  const update = { ...current, content: "Confirmed amendment in the same generation" };
  expect(mergeNativeCoverage([current], { ...coverage, items: [update] })).toEqual([update]);
});

it.each([
  { outcome: "completed", duration_ms: 9531 },
  { outcome: "completed", duration_ms: 2312 },
  { outcome: "aborted", duration_ms: 9531 },
  { outcome: "failed", duration_ms: 9531 },
] as const)(
  "supersedes a retained standalone Codex result with the same-source body result (%j)",
  (turn_meta) => {
    const scope = "A".repeat(22);
    const historyPagination = createHistoryPagination();
    const marker: ConversationEvent = {
      id: "codex-turn-end:turn",
      kind: "agent-message",
      turn_id: "turn",
      attachment_count: 0,
      truncated: false,
      turn_meta: { outcome: "completed", duration_ms: 2312 },
    };
    const other: ConversationEvent = { ...marker, id: "codex-turn-end:other", turn_id: "other" };
    recordLatestHistoryPage(historyPagination, {
      events: [marker, other],
      warnings: [],
      block_source_scope: scope,
    });
    const coverage: NativeCoverage = {
      items: [],
      snapshotBlockSourceScope: scope,
      authoritativeTurnIds: [],
      removedTurnIds: [],
      preserveItemsOutsideCoverage: true,
      historyPagination,
    };
    const visible = mergeNativeCoverage([marker, other], coverage);
    expect(visible).toEqual([marker, other]);

    const result: ConversationEvent = {
      ...marker,
      id: "native-reply",
      content: "Confirmed native result",
      turn_meta,
    };
    expect(
      mergeNativeCoverage(visible, { ...coverage, items: [{ ...result, ephemeral: true }] }),
    ).toContainEqual(marker);
    expect(
      mergeNativeCoverage(visible, {
        ...coverage,
        items: [result],
        snapshotBlockSourceScope: "C".repeat(22),
      }),
    ).toContainEqual(marker);
    expect(mergeNativeCoverage(visible, { ...coverage, items: [result] })).toEqual([other, result]);
  },
);

it("preserves verified attachment references across a sparse update and a history reread", () => {
  const attachments = [
    {
      name: "synthetic.png",
      kind: "image" as const,
      mimeType: "image/png",
      size: 12,
      available: true,
      imageId: "verified-attachment",
    },
  ];
  const update: ConversationEvent = {
    id: "native-input",
    kind: "user-message",
    turn_id: "turn",
    content: "Same input",
    attachment_count: 1,
    truncated: false,
    block_identity: {
      scope: "A".repeat(22),
      message: "B".repeat(22),
      index: 0,
      kind: "text",
    },
  };
  const coverage: NativeCoverage = {
    authoritativeTurnIds: [],
    removedTurnIds: [],
    items: [],
    preserveItemsOutsideCoverage: true,
  };
  const loaded = { ...update, id: "event-offset", attachments };
  const history = (row: ConversationEvent) =>
    normalizeHistoryPage(coverage, { events: [row], warnings: [] }).events;
  const showLive = (items: ConversationEvent[]) => {
    const previous = coverage.items;
    coverage.items = conversationAddresses(coverage).rows(items);
    rememberLiveObservations(coverage, previous, coverage.items, undefined, false);
  };

  history(loaded);
  showLive([update]);
  expect(mergeNativeCoverage(history(update), coverage)).toEqual([loaded]);

  const cleared = { ...update, attachment_count: 0, attachments: [] };
  showLive([cleared]);
  expect(mergeNativeCoverage([loaded], coverage)).toEqual([loaded]);
  expect(mergeNativeCoverage(history(cleared), coverage)).toEqual([{ ...loaded, attachments: [] }]);

  const other = {
    ...update,
    id: "another",
    block_identity: { ...update.block_identity!, message: "C".repeat(22) },
  };
  showLive([other]);
  expect(mergeNativeCoverage([loaded], coverage)).toEqual([{ ...loaded, attachments: [] }, other]);
});

it.each([
  ["an agreeing longer body", "Original and its continuation", "Original and its continuation"],
  ["an unrelated complete body", "Different complete body", "Original"],
  ["a shorter complete body", "Ori", "Original"],
])("adjudicates %s from original observations", (_case, content, expected) => {
  const coverage: NativeCoverage = {
    authoritativeTurnIds: [],
    removedTurnIds: [],
    items: [],
  };
  const original: ConversationEvent = {
    id: "offset",
    kind: "agent-message",
    content: "Original",
    turn_id: "turn",
    block_identity: { scope: "A".repeat(22), message: "B".repeat(22), index: 0, kind: "text" },
    attachment_count: 0,
    truncated: false,
  };
  const page = normalizeHistoryPage(coverage, { events: [original], warnings: [] });
  const live = { ...original, id: "native", content };
  coverage.items = conversationAddresses(coverage).rows([live]);
  rememberLiveObservations(coverage, [], coverage.items, undefined, false);
  const rendered = mergeNativeCoverage(page.events, coverage);
  expect(rendered).toEqual([{ ...original, content: expected }]);

  const captured = { ...rendered[0], content: "Fabricated display row" };
  expect(mergeNativeCoverage([captured], coverage)).toEqual(rendered);
});

describe("live report ordering during history reads", () => {
  const row = (id: string, timestamp: string): ConversationEvent => ({
    id,
    kind: "user-message",
    content: id,
    timestamp,
    attachment_count: 0,
    truncated: false,
  });

  it("keeps an older history page before a newer live report with no shared ID", () => {
    const older = {
      ...row("report-1186-r2", "2026-12-25T12:00:00.000Z"),
      worker_reports: { reportId: "r2", parts: [] },
    };
    const d2 = {
      ...row("report-d2", "2026-12-25T12:10:00.000Z"),
      worker_reports: { reportId: "d2", parts: [] },
    };
    expect(mergePersistedHistoryWithLive([], [older], [d2], "older").map(({ id }) => id)).toEqual([
      older.id,
      d2.id,
    ]);
  });

  it("keeps the explicit latest window before a live overlay", () => {
    const live = {
      ...row("live-report", "2026-12-25T11:50:00.000Z"),
      worker_reports: { reportId: "live", parts: [] },
    };
    const history = row("latest-history", "2026-12-25T12:00:00.000Z");
    expect(
      mergePersistedHistoryWithLive([], [history], [live], "latest").map(({ id }) => id),
    ).toEqual([history.id, live.id]);
  });

  it("does not let a live row without a timestamp reorder the persisted page", () => {
    const history = row("history", "2026-12-25T12:00:00.000Z");
    const live = {
      ...row("untimestamped-live", ""),
      worker_reports: { reportId: "untimestamped", parts: [] },
    };
    delete live.timestamp;
    expect(
      mergePersistedHistoryWithLive([], [history], [live], "latest").map(({ id }) => id),
    ).toEqual([history.id, live.id]);
  });

  it("uses the explicit older window even when report timestamps tie", () => {
    const history = row("older-history", "2026-12-25T12:00:00.000Z");
    const live = {
      ...row("same-time-live", "2026-12-25T12:00:00.000Z"),
      worker_reports: { reportId: "same-time", parts: [] },
    };
    expect(
      mergePersistedHistoryWithLive([], [history], [live], "older").map(({ id }) => id),
    ).toEqual([history.id, live.id]);
  });
});

describe("ordered persisted history", () => {
  const row = (id: string): ConversationEvent => ({
    id,
    kind: "agent-message",
    content: id,
    attachment_count: 0,
    truncated: false,
  });
  const ids = (items: ConversationEvent[]) => items.map((item) => item.id);

  it("inserts ACP results between already displayed tools and before the final answer", () => {
    const tools = Array.from({ length: 25 }, (_, index): ConversationEvent => ({
      ...row(`call-${index}`),
      kind: "tool-summary",
      tool_name: "read",
      tool_status: "completed",
    }));
    const final = row("final-answer");
    // ACP live delivery has toolCallId, while its bounded history page also
    // contains separate toolCallId-result records and may start at a result.
    const latest = [
      ...tools.flatMap((tool) => [tool, { ...tool, id: `${tool.id}-result` }]),
      final,
    ].slice(1);
    const previous = [row("older-page"), ...tools, final];
    expect(mergeOrderedPersistedHistory(previous, latest, "latest")).toEqual([
      previous[0],
      tools[0],
      ...latest,
    ]);
    expect(previous).toEqual([row("older-page"), ...tools, final]);
  });

  it("inserts before, between and after anchors while preserving uncovered rows and the tail", () => {
    const previous = ["old", "a", "uncovered", "b", "newer-tail"].map(row);
    const page = ["before-a", "a", "between", "b", "after-b"].map(row);
    expect(ids(mergeOrderedPersistedHistory(previous, page, "latest"))).toEqual([
      "old",
      "before-a",
      "a",
      "uncovered",
      "between",
      "b",
      "after-b",
      "newer-tail",
    ]);
  });

  it("keeps a stream-only tool before the next prompt as its live echo gains a turn id", () => {
    const cover = (items: ConversationEvent[]) => ({
      items,
      authoritativeTurnIds: [],
      removedTurnIds: [],
      preserveItemsOutsideCoverage: true,
    });
    const previous = [
      { ...row("B"), kind: "user-message" as const, turn_id: "B" },
      { ...row("a-B"), turn_id: "B" },
    ];
    const background = { ...row("s1"), kind: "tool-summary" as const, turn_id: "B" };
    const echo = { ...row("C"), kind: "user-message" as const };
    const native = { ...echo, turn_id: "C" };
    const tool = { ...row("m-C"), kind: "tool-summary" as const, turn_id: "C" };

    let visible = mergeNativeCoverage([...previous, background], cover([...previous, echo]));
    visible = mergeNativeCoverage(visible, cover([...previous, native]));
    visible = mergeNativeCoverage(visible, cover([...previous, native, tool]));

    expect(ids(visible)).toEqual(["B", "a-B", "s1", "C", "m-C"]);
  });

  it.each(["native opener", "live echo"] as const)(
    "keeps a stream-only tool behind its completed turn across three new turns (%s)",
    (opener) => {
      const input = (turn_id: string): ConversationEvent => ({
        ...row(turn_id),
        kind: "user-message",
        turn_id,
      });
      const reply = (turn_id: string): ConversationEvent => ({
        ...row(`reply-${turn_id}`),
        turn_id,
        message_phase: "final_answer",
      });
      const native = [input("B"), reply("B")];
      let visible = [...native];
      for (const [previous, next] of [
        ["B", "C"],
        ["C", "D"],
        ["D", "E"],
      ] as const) {
        const tool: ConversationEvent = {
          ...row(`background-${previous}`),
          kind: "tool-summary",
          turn_id: previous,
        };
        const preview = { ...row(`preview-${next}`), turn_id: next, ephemeral: true };
        visible.push(tool, preview);
        const nextInput = input(next);
        const liveInput =
          opener === "live echo" ? { ...row(next), kind: "user-message" as const } : nextInput;
        visible = mergeNativeCoverage(visible, {
          items: [...native, liveInput],
          authoritativeTurnIds: [],
          removedTurnIds: [],
          preserveItemsOutsideCoverage: true,
        });
        const opening = visible.findIndex(({ id }) => id === next);
        expect(ids(visible.slice(opening - 2, opening + 2))).toEqual([
          `reply-${previous}`,
          tool.id,
          next,
          preview.id,
        ]);
        visible = visible.filter(({ id }) => id !== preview.id);
        native.push(nextInput, reply(next));
        if (opener === "live echo") {
          visible = mergeNativeCoverage(visible, {
            items: native,
            authoritativeTurnIds: [],
            removedTurnIds: [],
            preserveItemsOutsideCoverage: true,
          });
        } else {
          visible.push(reply(next));
        }
      }
    },
  );

  it("keeps each uncovered tool in its turn when the native page adds two turns", () => {
    const previous = [
      { ...row("b-reply"), turn_id: "B" },
      { ...row("b-tool"), kind: "tool-summary" as const, turn_id: "B" },
      { ...row("c-tool"), kind: "tool-summary" as const, turn_id: "C" },
    ];
    const page = [
      previous[0],
      { ...row("c-input"), kind: "user-message" as const, turn_id: "C" },
      { ...row("c-reply"), turn_id: "C" },
      { ...row("d-input"), kind: "user-message" as const, turn_id: "D" },
    ];
    expect(ids(mergeOrderedPersistedHistory(previous, page, "latest", true))).toEqual([
      "b-reply",
      "b-tool",
      "c-input",
      "c-reply",
      "c-tool",
      "d-input",
    ]);
  });

  it.each([
    { openingVisible: true, turnId: "C" },
    { openingVisible: false, turnId: "C" },
    { openingVisible: true, turnId: undefined },
    { openingVisible: false, turnId: undefined },
  ])(
    "updates an older stream-only tool in place (opening visible: $openingVisible, turn ID: $turnId)",
    ({ openingVisible, turnId }) => {
      const reply = { ...row("b-reply"), turn_id: "B" };
      const tool = {
        ...row("b-tool"),
        kind: "tool-summary" as const,
        turn_id: "B",
        tool_status: "running",
      };
      const input = { ...row("c-input"), kind: "user-message" as const, turn_id: turnId };
      const later = { ...tool, tool_status: "completed" };
      const previous = openingVisible ? [reply, tool, input] : [reply, tool];
      const coverage = {
        items: [reply, input, later],
        authoritativeTurnIds: [],
        removedTurnIds: [],
        preserveItemsOutsideCoverage: true,
      };
      const historyPagination = createHistoryPagination();
      recordLatestHistoryPage(historyPagination, { events: [reply, input], warnings: [] });
      expect(mergeNativeCoverage(previous, { ...coverage, historyPagination })).toEqual([
        reply,
        later,
        input,
      ]);

      expect(mergeNativeCoverage(previous, coverage)).toEqual(coverage.items);
      recordLatestHistoryPage(historyPagination, { events: coverage.items, warnings: [] });
      expect(mergeNativeCoverage(previous, { ...coverage, historyPagination })).toEqual(
        coverage.items,
      );
    },
  );

  it.each(["latest", "older"] as const)(
    "uses the explicit %s direction when there are no shared identities",
    (direction) => {
      const previous = [row("loaded-a"), row("loaded-b")];
      const page = [row("page-a"), row("page-b")];
      expect(mergeOrderedPersistedHistory(previous, page, direction)).toEqual(
        direction === "latest" ? [...previous, ...page] : [...page, ...previous],
      );
      expect(mergeOrderedPersistedHistory(previous, [], direction)).toEqual(previous);
      expect(mergeOrderedPersistedHistory([], page, direction)).toEqual(page);
    },
  );

  it("uses incoming contents once per ID and preserves the incoming anchor order", () => {
    const updated = { ...row("a"), content: "updated" };
    const previous = [row("old"), row("a"), row("b"), row("a"), row("tail")];
    const page = [row("b"), row("result-b"), row("a"), updated];
    expect(mergeOrderedPersistedHistory(previous, page, "older")).toEqual([
      previous[0],
      page[0],
      page[1],
      updated,
      previous[4],
    ]);
  });

  it("fills consecutive history-only gaps immediately before their newer loaded range", () => {
    const previous = ["old-page", "latest-a", "latest-b", "native-tail"].map(row);
    const newerGap = ["gap-3", "gap-4"].map(row);
    const olderGap = ["gap-1", "gap-2"].map(row);
    const partial = mergeOrderedPersistedHistory(previous, newerGap, "older", false, [
      "latest-a",
      "latest-b",
    ]);
    const merged = mergeOrderedPersistedHistory(partial, olderGap, "older", false, [
      "gap-3",
      "gap-4",
    ]);
    expect(ids(merged)).toEqual([
      "old-page",
      "gap-1",
      "gap-2",
      "gap-3",
      "gap-4",
      "latest-a",
      "latest-b",
      "native-tail",
    ]);
  });

  it.each([false, true])(
    "places a nonempty continuation after its older window when the latest page was empty (newer gap: %s)",
    (newerGap) => {
      const previous = ["old-a", "old-b", ...(newerGap ? ["newer-a", "newer-b"] : [])].map(row);
      const middle = ["middle-a", "middle-b"].map(row);
      expect(
        ids(mergeOrderedPersistedHistory(previous, middle, "older", false, [], ["old-a", "old-b"])),
      ).toEqual([
        "old-a",
        "old-b",
        "middle-a",
        "middle-b",
        ...(newerGap ? ["newer-a", "newer-b"] : []),
      ]);
    },
  );

  it("prefers a visible before boundary over an after boundary", () => {
    const previous = ["old", "newer", "tail"].map(row);
    expect(
      ids(
        mergeOrderedPersistedHistory(
          previous,
          [row("middle")],
          "older",
          false,
          ["newer"],
          ["tail"],
        ),
      ),
    ).toEqual(["old", "middle", "newer", "tail"]);
  });

  it("skips retired insertion boundaries and falls back to direction when none survive", () => {
    const retired = { ...row("retired"), turn_id: "turn", ephemeral: true };
    const final = {
      ...row("persisted-final"),
      turn_id: "turn",
      message_phase: "final_answer" as const,
    };
    const old = row("old");
    const tail = row("tail");
    expect(
      mergeOrderedPersistedHistory([old, retired, tail], [final], "older", false, [
        "retired",
        "tail",
      ]),
    ).toEqual([old, final, tail]);
    expect(
      mergeOrderedPersistedHistory([old, retired, tail], [final], "older", false, ["retired"]),
    ).toEqual([final, old, tail]);
    expect(
      mergeOrderedPersistedHistory([old, retired, tail], [final], "latest", false, ["retired"]),
    ).toEqual([old, tail, final]);
    expect(
      mergeOrderedPersistedHistory(
        [old, retired, tail],
        [final],
        "older",
        false,
        [],
        ["old", "retired"],
      ),
    ).toEqual([old, final, tail]);
    expect(
      mergeOrderedPersistedHistory([old, retired, tail], [final], "older", false, [], ["retired"]),
    ).toEqual([final, old, tail]);
  });

  it("prefers actual shared anchors over a fallback insertion boundary", () => {
    const previous = [row("old"), row("shared"), row("tail")];
    const page = [row("before-shared"), row("shared")];
    expect(mergeOrderedPersistedHistory(previous, page, "older", false, ["old"])).toEqual([
      previous[0],
      ...page,
      previous[2],
    ]);
  });

  it("retires completed-turn overlays while preserving unrelated history", () => {
    const overlay = { ...row("native-reply"), turn_id: "turn", ephemeral: true };
    const final = {
      ...row("persisted-final"),
      turn_id: "turn",
      message_phase: "final_answer" as const,
    };
    const old = row("old");
    expect(mergeOrderedPersistedHistory([old, overlay], [final], "latest")).toEqual([old, final]);
    expect(mergeOrderedPersistedHistory([old, overlay], [final], "latest", true)).toEqual([
      old,
      overlay,
      final,
    ]);
    const user = { ...row("persisted-user"), kind: "user-message" as const, turn_id: "turn" };
    expect(mergeOrderedPersistedHistory([old, overlay], [user, final], "latest", true)).toEqual([
      old,
      user,
      final,
    ]);
  });

  it("uses the position of a retired same-ID preview without moving it after newer history", () => {
    const preview = { ...row("reply"), content: "prefix", ephemeral: true, truncated: true };
    const full = { ...row("reply"), content: "prefix and persisted tail" };
    const previous = [row("old"), preview, row("newer")];
    expect(mergeOrderedPersistedHistory(previous, [full], "latest", true)).toEqual([
      previous[0],
      full,
      previous[2],
    ]);
  });
});

describe("session model", () => {
  it("retires only explicit overlays for a turn with a persisted final answer", () => {
    const item = {
      id: "overlay",
      kind: "agent-message" as const,
      turn_id: "completed",
      content: "same words",
      ephemeral: true,
      attachment_count: 0,
      truncated: false,
    };
    const active = { ...item, id: "active", turn_id: "running" };
    const historical = { ...item, id: "past", turn_id: "past", ephemeral: false };
    const final = {
      ...item,
      id: "native-final",
      message_phase: "final_answer" as const,
      ephemeral: false,
    };
    expect(mergePersistedHistory([item, active, historical], [])).toEqual([
      item,
      active,
      historical,
    ]);
    expect(
      mergePersistedHistory([item, active, historical], [final]).map((event) => event.id),
    ).toEqual(["active", "past", "native-final"]);
  });
  it("validates both text and UTF-8 byte limits", () => {
    expect(isValidMessage("hello")).toBe(true);
    expect(isValidMessage("", true)).toBe(true);
    expect(isValidMessage(" ", true)).toBe(true);
    expect(isValidMessage("文".repeat(6000), true)).toBe(false);
    expect(isValidMessage("a".repeat(16001), true)).toBe(false);
    expect(isValidMessage(" ")).toBe(false);
    expect(isValidMessage("文".repeat(6000))).toBe(false);
  });

  it("replaces a whole native turn only when history includes both its start and final answer", () => {
    const base = { turn_id: "turn", ephemeral: true, attachment_count: 0, truncated: false };
    const user = { ...base, id: "native-user", kind: "user-message" as const, content: "prompt" };
    const tool = { ...base, id: "native-tool", kind: "tool-summary" as const };
    const reply = { ...base, id: "native-reply", kind: "agent-message" as const, content: "done" };
    const persistedFinal = { ...reply, ephemeral: false, message_phase: "final_answer" as const };
    expect(mergePersistedHistory([user, tool, reply], [persistedFinal], true)).toEqual([
      user,
      tool,
      persistedFinal,
    ]);
    const fullHistory = [
      { ...user, id: "indexed-user", ephemeral: false },
      { ...persistedFinal, id: "indexed-final" },
    ];
    expect(mergePersistedHistory([user, tool, reply], fullHistory, true)).toEqual(fullHistory);
  });

  it("does not overwrite a newer live item with an unfinished persisted fragment", () => {
    const live = {
      id: "native-reply",
      kind: "agent-message" as const,
      turn_id: "turn",
      content: "new text",
      ephemeral: true,
      attachment_count: 0,
      truncated: false,
    };
    expect(
      mergeNativeCoverage([{ ...live, content: "new", ephemeral: false }], {
        items: [live],
        authoritativeTurnIds: [],
        removedTurnIds: [],
        preserveItemsOutsideCoverage: true,
      }),
    ).toEqual([live]);
  });

  it.each(["a", "文", "😀"])(
    "restores persisted text beyond the native preview budget (%s)",
    (character) => {
      const prefix = character.repeat(
        Math.floor((128 * 1024) / new TextEncoder().encode(character).length),
      );
      const live = {
        id: "native-reply",
        kind: "agent-message" as const,
        turn_id: "turn",
        content: prefix,
        ephemeral: true,
        attachment_count: 0,
        truncated: true,
      };
      // A history page need not contain the start/final markers of this turn.
      const persisted = {
        ...live,
        content: prefix + "full tail",
        ephemeral: false,
        truncated: false,
      };
      const coverage = {
        items: [live],
        authoritativeTurnIds: [],
        removedTurnIds: [],
        preserveItemsOutsideCoverage: true,
      };
      expect(mergeNativeCoverage([persisted], coverage)).toEqual([persisted]);
      // Replayed snapshots must not shorten the text after it has been restored.
      expect(mergeNativeCoverage(mergeNativeCoverage([persisted], coverage), coverage)).toEqual([
        persisted,
      ]);
      const longerPreview = { ...persisted, truncated: true };
      expect(mergeNativeCoverage([longerPreview], coverage)).toEqual([longerPreview]);
    },
  );

  it.each(["prefix", "different full contents"])(
    "keeps a truncated native update over stale persisted text (%s)",
    (content) => {
      const live = {
        id: "native-reply",
        kind: "agent-message" as const,
        turn_id: "turn",
        content: "prefix and new contents",
        ephemeral: true,
        attachment_count: 0,
        truncated: true,
      };
      expect(
        mergeNativeCoverage([{ ...live, content, ephemeral: false, truncated: false }], {
          items: [live],
          authoritativeTurnIds: [],
          removedTurnIds: [],
          preserveItemsOutsideCoverage: true,
        }),
      ).toEqual([live]);
    },
  );

  it("merges refreshed events without losing paged history", () => {
    const merged = mergeLatestPage(
      {
        events: [
          {
            id: "old",
            kind: "agent-message",
            content: "old",
            attachment_count: 0,
            truncated: false,
          },
          {
            id: "current",
            kind: "agent-message",
            content: "current",
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: ["older warning", "dsh-history-timeout"],
        next_cursor: "cursor",
      },
      {
        events: [
          {
            id: "current",
            kind: "agent-message",
            content: "updated",
            attachment_count: 0,
            truncated: false,
          },
          {
            id: "new",
            kind: "agent-message",
            content: "new",
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: ["latest warning"],
      },
    );

    expect(merged.events.map((event) => event.id)).toEqual(["old", "current", "new"]);
    expect(merged.events[1].content).toBe("updated");
    expect(merged.warnings).toEqual(["older warning", "latest warning"]);
    expect(merged.next_cursor).toBe("cursor");
  });
});
