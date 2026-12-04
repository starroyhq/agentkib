import { randomUUID } from "node:crypto";
import {
  CLAUDE_BRIDGE_RELOAD_PLUGINS_FEATURE,
  type ClaudeBridgeCommandsResponse,
  type ClaudeBridgeIdentity,
  type ClaudeBridgePluginReloadStatus,
  type ClaudeBridgeSnapshot,
} from "@agentkib/runtime-protocol";
import { versionAtLeast } from "../../native-version";
import type { ClaudeBridgePluginUpdateStatus } from "./claude-bridge-plugin-update";

type Target = { target: { workspace: string }; revoked: boolean; inflight: unknown };
type Connection = {
  leaseId: string;
  identity: ClaudeBridgeIdentity;
  snapshot: ClaudeBridgeSnapshot | null;
  gap: boolean;
  pending: unknown;
};
type Offer = NonNullable<ClaudeBridgeCommandsResponse["reloadPlugins"]>;
type Attempt = {
  leaseId: string;
  instanceId: string;
  activeVersion: string;
  installedVersion: string;
  expiresAt: number;
  offer: Offer | null;
};

const feature = CLAUDE_BRIDGE_RELOAD_PLUGINS_FEATURE;

function selectedInstallation(
  status: ClaudeBridgePluginUpdateStatus | undefined,
  workspace: string,
) {
  if (!status || status.status === "updating") return undefined;
  for (const scope of ["local", "project", "user"] as const) {
    const matches = status.installations.filter(
      (row) => row.scope === scope && (row.scope === "user" || row.projectPath === workspace),
    );
    if (matches.length) return matches.length === 1 ? matches[0].version : undefined;
  }
}

function idle(row: Target, connection: Connection) {
  const view = connection.snapshot;
  return (
    !row.revoked &&
    !row.inflight &&
    !connection.gap &&
    !connection.pending &&
    view?.status === "idle" &&
    view.capabilities.send &&
    !view.currentTurnId &&
    !view.waiting &&
    !view.compacting &&
    !view.modelPickerOpen &&
    view.outbox.length === 0
  );
}

export class ClaudeBridgePluginReloads {
  readonly #attempts = new WeakMap<Target, Attempt>();

  view(
    row: Target,
    connection: Connection | undefined,
    install: ClaudeBridgePluginUpdateStatus | undefined,
    toolsReady: () => boolean,
  ): ClaudeBridgePluginReloadStatus | undefined {
    if (row.revoked) return undefined;
    const attempt = this.#attempts.get(row);
    const activeVersion = connection?.identity.pluginVersion;
    if (attempt) {
      if (
        connection?.snapshot &&
        activeVersion &&
        connection.identity.instanceId !== attempt.instanceId &&
        versionAtLeast(activeVersion, attempt.installedVersion) &&
        toolsReady()
      ) {
        this.#attempts.delete(row);
      } else {
        const expired = performance.now() >= attempt.expiresAt;
        return {
          activeVersion: activeVersion ?? attempt.activeVersion,
          installedVersion: attempt.installedVersion,
          state: expired ? "unconfirmed" : "reloading",
          ...(expired && connection?.snapshot && { action: "copy-command" }),
          enabled: expired && !!connection?.snapshot,
        };
      }
    }
    const installedVersion = selectedInstallation(install, row.target.workspace);
    if (
      !connection?.snapshot ||
      !activeVersion ||
      !installedVersion ||
      !versionAtLeast(installedVersion, activeVersion) ||
      versionAtLeast(activeVersion, installedVersion)
    )
      return;
    // Compatibility: An older lease can only copy the native command.
    const native = connection.identity.clientFeatures?.includes(feature) === true;
    return {
      activeVersion,
      installedVersion,
      state: "pending",
      action: native ? "reload" : "copy-command",
      enabled: !native || idle(row, connection),
    };
  }

  begin(row: Target, connection: Connection, status: ClaudeBridgePluginReloadStatus | undefined) {
    if (status?.action !== "reload" || !status.enabled || !connection.snapshot)
      throw new Error("claude-bridge-plugin-reload-unavailable");
    const attempt: Attempt = {
      leaseId: connection.leaseId,
      instanceId: connection.identity.instanceId,
      activeVersion: status.activeVersion,
      installedVersion: status.installedVersion,
      expiresAt: performance.now() + 15_000,
      offer: { commandId: randomUUID(), expectedRevision: connection.snapshot.revision },
    };
    this.#attempts.set(row, attempt);
    return { ...status, state: "reloading", action: undefined, enabled: false } as const;
  }

  offer(
    row: Target,
    connection: Connection,
    allowed: () => boolean,
    installation: () => ClaudeBridgePluginUpdateStatus | undefined,
  ) {
    const attempt = this.#attempts.get(row);
    if (
      !attempt?.offer ||
      attempt.leaseId !== connection.leaseId ||
      performance.now() >= attempt.expiresAt
    )
      return;
    const { offer } = attempt;
    // One lease gets one offer. A reconnect may prove success but never receives the command.
    attempt.offer = null;
    if (
      !idle(row, connection) ||
      offer.expectedRevision !== connection.snapshot?.revision ||
      !allowed() ||
      selectedInstallation(installation(), row.target.workspace) !== attempt.installedVersion
    ) {
      this.#attempts.delete(row);
      return;
    }
    return offer;
  }
}
