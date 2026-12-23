import {
  managedLedgerPath,
  observeReadDeliveryDatabase,
  requireReadDeliveryDirectory,
  type ReadDeliverySource,
} from "@agentkib/backend/read-delivery-ipc";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function registeredReadDeliverySource(
  root: string,
  workspace: string,
  scope: { sessionId: string; workspaceId: string },
): Promise<ReadDeliverySource> {
  const home = join(root, "fixture-codex-home");
  const cwd = join(workspace, "fixture-cwd");
  const index = join(root, "fixture-read-index");
  await Promise.all([
    mkdir(home, { recursive: true }),
    mkdir(cwd, { recursive: true }),
    writeFile(index, ""),
  ]);

  return {
    ...scope,
    kind: "registered",
    storage: [
      observeReadDeliveryDatabase("session-index", index),
      observeReadDeliveryDatabase("managed-ledger", managedLedgerPath(root)),
    ],
    directories: [
      requireReadDeliveryDirectory("home", home),
      requireReadDeliveryDirectory("registered-home", home),
      requireReadDeliveryDirectory("workspace", workspace),
      requireReadDeliveryDirectory("registered-workspace", workspace),
      requireReadDeliveryDirectory("execution-directory", cwd),
    ],
  };
}
