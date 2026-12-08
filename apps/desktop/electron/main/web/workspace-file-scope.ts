import { fileURLToPath } from "node:url";
import { fileReferencePath } from "@agentkib/conversation-state";
import { createServer, type Server, type ServerResponse } from "node:http";
import {
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  type ScopeRegistry,
} from "@agentkib/runtime-protocol";
import { ArtifactError, type ArtifactScope, type ArtifactService } from "./artifacts";
import { HttpError } from "./http-error";
import { LivePreviewError, LivePreviewService } from "./live-preview";
import { fileReferenceTargets } from "./markdown-links";
import type { HostScopeReplica } from "./scope-replica";

export async function readScopeRegistry(replica: HostScopeReplica, verified = false) {
  try {
    return await (verified ? replica.verifiedCurrent() : replica.current());
  } catch {
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.runtimeUnavailable);
  }
}

export interface WorkspaceFileLease {
  readonly workspaces: ReadonlyArray<Readonly<ScopeRegistry["workspaces"][number]>>;
  readonly confirm: () => Promise<void>;
}

/** Use these roots for the entire read and confirm the same snapshot at egress. */
export async function workspaceFileLease(
  replica?: HostScopeReplica,
  verified = false,
): Promise<WorkspaceFileLease | undefined> {
  if (!replica) return;
  const snapshot = await readScopeRegistry(replica, verified);
  return {
    workspaces: snapshot.workspaces,
    async confirm() {
      const unchanged = await replica.confirm(snapshot).catch(() => {
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.runtimeUnavailable);
      });
      if (!unchanged) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
    },
  };
}

export function workspaceFileScope(
  deviceId: string,
  workspaceId: string,
  roots: readonly { id: string }[],
): ArtifactScope {
  if (!roots.some((root) => root.id === workspaceId))
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  return { deviceId, workspaceId };
}

export async function startFilePreviewServer(
  artifactService: () => ArtifactService | undefined,
  live: LivePreviewService | undefined,
  json: (res: ServerResponse, status: number, body: unknown) => void,
  existing?: Server,
) {
  if (existing) return { server: existing, previewOrigin: filePreviewOrigin(existing) };
  const server = createServer((req, res) => {
    const handled =
      live && LivePreviewService.owns(req.url)
        ? live.handle(req, res)
        : artifactService()?.handle(req, res);
    if (!handled) {
      json(res, 503, { error: REMOTE_ERROR_CODES.previewFailed });
      return;
    }
    void handled.catch((error: unknown) => {
      const known =
        error instanceof ArtifactError || error instanceof LivePreviewError ? error : undefined;
      if (!res.headersSent)
        json(res, known?.status ?? 500, {
          error: known?.message ?? REMOTE_ERROR_CODES.previewFailed,
        });
      else res.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 120_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return { server, previewOrigin: filePreviewOrigin(server) };
}

function filePreviewOrigin(server: Server): string {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("preview_start_failed");
  return `http://127.0.0.1:${address.port}`;
}

/** AgentKib's own listeners must stay outside the live preview proxy. */
export function reservedPreviewPorts(port: number, ...servers: (Server | undefined)[]) {
  const ports = [port];
  for (const server of servers) {
    const address = server?.address();
    if (address && typeof address !== "string") ports.push(address.port);
  }
  return ports;
}

export async function resolveArtifactReference(
  artifacts: ArtifactService,
  scope: ArtifactScope,
  value: string,
  directory?: string,
  lease?: WorkspaceFileLease,
) {
  // A missing or inaccessible reference deliberately returns the same answer.
  const reference = fileReferencePath(value, fileURLToPath);
  const [artifact] = reference
    ? await artifacts.resolveReferences(scope, [reference], directory, lease)
    : [];
  return { artifact: artifact ?? null };
}

export async function resolveArtifactPage(
  artifacts: ArtifactService,
  scope: ArtifactScope,
  page: { events: { content?: string }[]; next_cursor?: string },
  directory?: string,
  lease?: WorkspaceFileLease,
) {
  const refs = [
    ...new Set(page.events.flatMap((event) => fileReferenceTargets(event.content ?? ""))),
  ].slice(0, 100);
  const found = await artifacts.resolveReferences(scope, refs, directory, lease);
  return {
    artifacts: found.filter(
      (item, index) => found.findIndex((other) => other.id === item.id) === index,
    ),
    next_cursor: page.next_cursor,
  };
}
