import { act, cleanup, renderHook } from "@testing-library/react";
import { WebClient, type Access, type SessionResource } from "@agentkib/web-client";
import { afterEach, describe, expect, it } from "vitest";
import {
  resourceSelection,
  useSessionResourceDraft,
} from "../../../../../packages/session-ui/src/conversation/sessions/session-resource-draft";

const access: Access = {
  status: "approved",
  csrfToken: "test",
  bootId: "boot",
  device: {
    id: "device",
    name: "Desktop",
    accessMode: "full",
    advancedControl: true,
    send: true,
    approve: true,
  },
  experimentalEnabled: true,
};
const client = new WebClient();
const initial = { client, access, sessionId: "session", workspaceId: "workspace" };
const resource: SessionResource = {
  id: "resource",
  kind: "file",
  name: "index.md",
  available: true,
};

afterEach(cleanup);

describe("workspace resource draft authority", () => {
  it.each([
    ["workspace", { workspaceId: "another-workspace" }],
    ["session", { sessionId: "another-session" }],
    ["host boot", { access: { ...access, bootId: "new-boot" } }],
    ["paired device", { access: { ...access, device: { ...access.device!, id: "other" } } }],
    ["end of access", { access: { ...access, status: "ended" as const } }],
    ["downgrade", { access: { ...access, device: { ...access.device!, accessMode: undefined } } }],
    [
      "advanced grant",
      { access: { ...access, device: { ...access.device!, advancedControl: false } } },
    ],
    ["transport", { client: new WebClient() }],
  ] as const)("clears selected resources after a change of %s", (_reason, nextScope) => {
    const { result, rerender } = renderHook(
      ({ client, access, sessionId, workspaceId }) =>
        useSessionResourceDraft(client, access, sessionId, workspaceId),
      { initialProps: initial },
    );
    const staleSelect = result.current.setResources;
    act(() => staleSelect([resource]));
    const mark = result.current.resources[0]![resourceSelection];

    rerender({ ...initial, ...nextScope });
    expect(result.current.resources).toEqual([]);
    rerender(initial);
    act(() => staleSelect([resource]));
    expect(result.current.resources).toEqual([]);

    act(() => result.current.setResources([resource]));
    act(() => result.current.settleResources([mark]));
    expect(result.current.resources.map((item) => item.id)).toEqual([resource.id]);
  });

  it("keeps the selected instance across a directory metadata update", () => {
    const { result } = renderHook(() =>
      useSessionResourceDraft(client, access, initial.sessionId, initial.workspaceId),
    );
    act(() => result.current.setResources([resource]));
    const mark = result.current.resources[0]![resourceSelection];
    act(() => result.current.setResources([{ ...resource, name: "renamed.md" }]));
    expect(result.current.resources[0]).toMatchObject({ id: "resource", name: "renamed.md" });
    act(() => result.current.settleResources([mark]));
    expect(result.current.resources).toEqual([]);
  });
});
