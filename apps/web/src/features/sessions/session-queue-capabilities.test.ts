import { sessionProviderDeclaration } from "@agentkib/web-client";
import { expect, it } from "vitest";
import { providerQueueActions } from "../../../../../packages/runtime-protocol/test/fixtures/queue-pause-on-person-stop.json";

it.each(["codex", "deepseek-harness"] as const)(
  "registers recovery from an explicit user stop without a separate pause action for %s",
  (agent) => {
    const actions = sessionProviderDeclaration(agent)?.queue?.actions;
    expect(actions).toContain("resume");
    expect(actions).not.toContain("pause");
    expect(actions).toEqual(providerQueueActions[agent]);
  },
);
