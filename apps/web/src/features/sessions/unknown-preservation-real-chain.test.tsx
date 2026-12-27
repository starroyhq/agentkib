// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useEffect, useLayoutEffect, type ComponentProps } from "react";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationClientBridge } from "@agentkib/web-client";
import { WebClient } from "@agentkib/web-client";
import {
  SessionComposer as SharedSessionComposer,
  SessionReader as SharedSessionReader,
} from "@agentkib/session-ui";
import { render } from "@/features/conversation/web-reader-test-utils";
import {
  useSessionController,
  type SessionController,
} from "@/features/conversation/web-session-controller";

afterEach(() => cleanup());

describe("unknown preservation real backend projection chain", () => {
  it("renders the bridged worker_send record through a real session controller and reader", async () => {
    const bridge: ConversationClientBridge = {
      async request<Result>(path: string) {
        const operation = path.split("?")[0];
        const result =
          operation === "access"
            ? {
                status: "approved",
                protocolVersion: 2,
                csrfToken: "chain",
                bootId: "boot",
                experimentalEnabled: true,
                device: { id: "browser", send: true },
              }
            : operation === "catalog"
              ? {
                  indexEnabled: true,
                  sessions: [
                    {
                      id: "lead",
                      agent: "antigravity",
                      workspace_id: "workspace",
                      availability: "readable",
                      archived: false,
                      sidechain: false,
                    },
                  ],
                }
              : operation === "events"
                ? {
                    events: [
                      {
                        id: "worker-dispatch",
                        kind: "tool-summary",
                        content: "",
                        attachment_count: 0,
                        truncated: false,
                        worker_dispatch: {
                          dispatchId: "chain-request",
                          requestId: "chain-request",
                          direction: "sent",
                          source: "worker-send",
                          operation: "send",
                          peer: { label: "Worker" },
                          status: "unknown",
                          preservationState: "unknown-unproven",
                          unknownSince: 1700000000000,
                          evidenceVersion: "ledger-v3",
                          preservationReason: "control-outcome-unconfirmed",
                          capabilityReason: "session-read-only",
                          preservationSource: "managed-ledger",
                          observationWindow: "runtime-boot-7",
                          draftProjection: { text: "Persisted backend draft", items: [] },
                          explicitNewIntentAvailable: true,
                        },
                      },
                    ],
                    warnings: [],
                  }
                : operation === "live"
                  ? {
                      sessionId: "lead",
                      status: "idle",
                      revision: 1,
                      sendEnabled: true,
                      approvals: [],
                      questions: [],
                    }
                  : {};
        return result as Result;
      },
      stream: () => () => {},
      uploadAttachment: vi.fn(),
    };
    const client = new WebClient(undefined, { type: "same-origin" }, bridge);
    const controllerRef = { current: undefined as SessionController | undefined };

    function Harness() {
      const controller = useSessionController({ client, embedded: true, initialLocale: "en-US" });
      useLayoutEffect(() => {
        controllerRef.current = controller;
      });
      useEffect(() => {
        if (!controller.selected && controller.sessions.some((session) => session.id === "lead")) {
          void controller.choose("lead");
        }
      }, [controller]);
      const Composer = (props: ComponentProps<typeof SharedSessionComposer>) => (
        <SharedSessionComposer
          {...props}
          session={controller as never}
          panels={null}
          display={{ label: "", reason: "", tone: "muted" }}
          Controls={() => null}
          TurnNotice={() => null}
        />
      );
      return (
        <SharedSessionReader
          session={controller as never}
          agent="Antigravity"
          addContextLabel="Add context"
          explainReason={(reason) => reason}
          composerBanner={false}
          queue={{}}
          Transcript={() => null}
          Operations={() => null}
          Composer={Composer as never}
          ContextUsage={() => null}
        />
      );
    }

    render(<Harness />);
    await waitFor(() => expect(controllerRef.current?.sessions).toHaveLength(1));
    await waitFor(() => expect(controllerRef.current?.selected).toBe("lead"));
    await waitFor(() => expect(screen.getByText("Persisted backend draft")).toBeVisible());
    expect(screen.getByLabelText("Source fact")).toHaveTextContent("managed-ledger");
    expect(screen.getByLabelText("Observation window")).toHaveTextContent("runtime-boot-7");
    expect(screen.getByLabelText("Preservation reason")).toBeVisible();
    expect(screen.getByLabelText("Capability state")).toBeVisible();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Send outcome unconfirmed");
  });
});
