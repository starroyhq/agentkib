import type { Live } from "@agentkib/web-client";
import { contextUsageCopyForSurface } from "../context-usage-copy";
import { claudeConnectionReason } from "../agents/claude-code/connection-copy";
import { interactionCopy } from "./interactions/interaction-copy";

type UnavailableReasonCopy = {
  openOriginalClient: string;
  unverifiedInstallation: string;
  antigravityCliUnavailable: string;
  antigravityAppSession: string;
  unsupportedControl: string;
  unavailable: string;
};

/** Only known reason codes get specific advice. Runtime errors can contain private details. */
export function unavailableReasonText(reason: string, words: UnavailableReasonCopy): string {
  switch (reason) {
    case "open-in-original-client":
      return words.openOriginalClient;
    case "unverified-installation":
      return words.unverifiedInstallation;
    // Antigravity is controlled through its CLI's `agy acp`, which the Antigravity App lacks.
    case "antigravity-cli-unavailable":
      return words.antigravityCliUnavailable;
    // Antigravity App and IDE conversations are browsed from their own stores.
    case "session-read-only":
      return words.antigravityAppSession;
    case "platform-unsupported":
    case "provider-unsupported":
      return words.unsupportedControl;
    default:
      return words.unavailable;
  }
}

export function sessionLiveText(
  live: Live | undefined,
  dshLabel: string | undefined,
  t: UnavailableReasonCopy & Readonly<Record<string, string>>,
  locale: Parameters<typeof claudeConnectionReason>[0],
  surface: Parameters<typeof claudeConnectionReason>[2],
) {
  const desktop = surface === "desktop";
  const terminalReasonText =
    live?.executionMode === "claude-follower"
      ? claudeConnectionReason(locale, live.reason, surface)
      : undefined;
  return dshLabel
    ? dshLabel
    : live?.reason === "control-outcome-unconfirmed"
      ? t.controlUnconfirmed
      : (terminalReasonText ??
        (live?.activity === "compacting"
          ? contextUsageCopyForSurface(locale, surface).compacting
          : live?.status === "idle" && (desktop || live.reason !== "handoff-required")
            ? t.idle
            : live?.questions?.length
              ? interactionCopy[locale].title
              : live?.status === "running"
                ? t.running
                : live?.status === "awaiting-approval" || live?.status === "waiting-approval"
                  ? t.approval
                  : live?.reason
                    ? unavailableReasonText(live.reason, t)
                    : t.unknown));
}
