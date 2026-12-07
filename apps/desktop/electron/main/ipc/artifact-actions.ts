import { rmSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir } from "node:fs/promises";
import { join, parse, posix, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { app, shell, type BrowserWindow } from "electron";
import { fileReferencePath } from "@agentkib/conversation-state";
import type { IpcRegistrar } from "./registrar";
import { fileRoots, sessionDirectory } from "../web/server-lifecycle";
import type { WebAccessService } from "../web/service";
import { workspaceFileScope } from "../web/workspace-file-scope";

function field(value: unknown, limit = 4096): string {
  if (typeof value !== "string" || !value || value.length > limit || /[\x00-\x1f\x7f]/.test(value))
    throw new TypeError("invalid_artifact_action");
  return value;
}

export function localRevealTarget(reference: string, cwd: string | undefined, windows: boolean) {
  const { isAbsolute, resolve } = windows ? win32 : posix;
  const path = fileReferencePath(reference, (url) => fileURLToPath(url, { windows }));
  if (!path || (windows && (/^[\\/]{2}/.test(path) || /^[\\/]{2}/.test(cwd ?? ""))))
    throw new Error("artifact_not_found");
  if (!isAbsolute(path) && !cwd) throw new Error("artifact_not_found");
  const target = resolve(cwd ?? "", path);
  if (windows && (!/^[A-Za-z]:[\\/]/.test(target) || target.slice(2).includes(":")))
    throw new Error("artifact_not_found");
  return target;
}

async function verifyRevealTarget(target: string) {
  if (process.platform === "win32") {
    const disk = parse(target).root;
    let current = disk;
    // Don't follow junctions to network locations while verifying a local path.
    const parts = target.slice(disk.length).split(sep);
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("artifact_not_found");
    }
  }
  const info = await lstat(target);
  if (!info.isFile() && !info.isDirectory()) throw new Error("artifact_not_found");
}

function tryRemoveOpenCopy(directory: string): boolean {
  try {
    rmSync(directory, { recursive: true, force: true });
    return true;
  } catch {
    // A default viewer can keep the copy locked after we hand it over.
    // Leave that directory for the next cleanup without keeping the others or blocking opens.
    return false;
  }
}

export function registerArtifactActions(
  handle: IpcRegistrar["handle"],
  currentWindow: () => BrowserWindow | undefined,
  host: WebAccessService,
) {
  const root = join(app.getPath("userData"), "artifact-open");
  const copies = new Set<string>();
  let storage: Promise<void> | undefined;
  let active = false;
  let lastOpen = -Infinity;
  const prepareStorage = async () => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("artifact_open_unavailable");
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory() && /^open-[a-z0-9]{6}$/i.test(entry.name))
        tryRemoveOpenCopy(join(root, entry.name));
    }
  };
  const startStorage = () => {
    storage ??= prepareStorage().catch((error) => {
      storage = undefined;
      throw error;
    });
    return storage;
  };
  void startStorage().catch(() => undefined);
  app.on("will-quit", () => {
    for (const directory of copies) tryRemoveOpenCopy(directory);
  });
  handle("agentkib:shell:artifact-action", async (event, request) => {
    const window = currentWindow();
    if (!window || event.senderFrame !== window.webContents.mainFrame)
      throw new Error("artifact_open_unavailable");
    if (!request || typeof request !== "object" || Array.isArray(request))
      throw new TypeError("invalid_artifact_action");
    const {
      action,
      sessionId: input,
      reference,
      artifactId,
      revision,
      ...unknown
    } = request as Record<string, unknown>;
    if (Object.keys(unknown).length) throw new TypeError("invalid_artifact_action");
    const sessionId = field(input);
    const scopedArtifact = async () => {
      const session = await host.catalogSession(sessionId);
      const artifacts = host.desktopArtifacts;
      if (!session || !artifacts) throw new Error("artifact_not_found");
      const lease = await host.workspaceFileLease(true);
      const roots = await fileRoots(host, host.localDevice, lease);
      const scope = workspaceFileScope(host.localDevice.id, session.workspace_id, roots);
      return { artifacts, scope, lease };
    };
    if (action === "reveal" && reference === undefined && revision === undefined) {
      const { artifacts, scope, lease } = await scopedArtifact();
      const path = await artifacts.pathForDesktopReveal(scope, field(artifactId, 64), lease);
      const target = localRevealTarget(path, undefined, process.platform === "win32");
      await verifyRevealTarget(target);
      shell.showItemInFolder(target);
      return;
    }
    if (action === "reveal" && artifactId === undefined && revision === undefined) {
      if (!(await host.catalogSession(sessionId))) throw new Error("artifact_not_found");
      const cwd = await sessionDirectory(host, sessionId);
      const target = localRevealTarget(field(reference), cwd, process.platform === "win32");
      await verifyRevealTarget(target);
      shell.showItemInFolder(target);
      return;
    }
    if (action !== "open" || reference !== undefined)
      throw new TypeError("invalid_artifact_action");
    const id = field(artifactId, 64);
    const expected = field(revision, 64);
    if (active || performance.now() - lastOpen < 1000) throw new Error("artifact_open_busy");
    active = true;
    lastOpen = performance.now();
    let directory: string | undefined;
    try {
      const { artifacts, scope, lease } = await scopedArtifact();
      await startStorage();
      directory = await mkdtemp(join(root, "open-"));
      copies.add(directory);
      const copy = await artifacts.copyForDesktopOpen(scope, id, expected, directory, lease);
      if (await shell.openPath(copy)) throw new Error("artifact_open_unavailable");
    } catch (error) {
      if (directory && tryRemoveOpenCopy(directory)) copies.delete(directory);
      throw error;
    } finally {
      active = false;
    }
  });
}
