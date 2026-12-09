import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { SESSION_MESSAGE_LIMITS, sessionMessageFits } from "@agentkib/runtime-protocol";
import type { z } from "zod";
import { within } from "../../files";
import { canonicalize, pathIdentity } from "../../paths";
import type { managedControlSchema } from "../../sessions/control-admission";
import type { CodexAppServerSession } from "./codex-app-server";
import type { ManagedRecord } from "./managed-records";

export async function managedCodexInput(
  request: Pick<z.infer<typeof managedControlSchema>, "input" | "text" | "resourceRefs">,
  record: Pick<ManagedRecord, "workspace">,
  resolveCwd: () => string,
  session: Pick<CodexAppServerSession, "request">,
): Promise<Record<string, unknown>[]> {
  const rows = request.input
    ? [...request.input]
    : request.text !== undefined
      ? [{ type: "text", text: request.text }]
      : [];
  if (request.input && request.text !== undefined) throw new Error("ambiguous-input");
  if (rows.length === 0 || rows.length > 11) throw new Error("invalid-input-count");
  for (const reference of request.resourceRefs ?? []) {
    if (reference.kind === "skill" && reference.id) rows.push({ type: "skill", id: reference.id });
    else if (
      (reference.kind === "file" || reference.kind === "directory") &&
      reference.relativePath
    )
      rows.push({
        type: "computerPath",
        kind: reference.kind,
        workspaceRelativePath: reference.relativePath,
      });
    else throw new Error("invalid-resource-reference");
  }
  if (rows.length > 43) throw new Error("invalid-input-count");

  let textBytes = 0;
  const result: Record<string, unknown>[] = [];
  const workspace = canonicalize(record.workspace);
  const cwd = resolveCwd();
  for (const value of rows) {
    if (!isObject(value)) throw new Error("unsupported-input-type");
    if (value.type === "text") {
      if (
        typeof value.text !== "string" ||
        !value.text.trim() ||
        !sessionMessageFits(value.text, SESSION_MESSAGE_LIMITS.bytes)
      )
        throw new Error("invalid-text-input");
      textBytes += Buffer.byteLength(value.text);
      result.push({ type: "text", text: value.text });
    } else if (value.type === "localImage") {
      if (
        typeof value.path !== "string" ||
        !path.isAbsolute(value.path) ||
        value.path.split(path.sep).includes("..")
      )
        throw new Error("invalid-image-path");
      const imagePath = canonicalize(value.path);
      const image = statSync(imagePath);
      if (!image.isFile()) throw new Error("attachment-unavailable");
      if (image.size > 25 * 1024 * 1024) throw new Error("attachment-too-large");
      result.push({ type: "localImage", path: imagePath });
    } else if (value.type === "computerPath") {
      if (typeof value.workspaceRelativePath !== "string") throw new Error("invalid-resource-path");
      const relative = value.workspaceRelativePath;
      if (
        !relative ||
        Buffer.byteLength(relative, "utf8") > 4096 ||
        path.isAbsolute(relative) ||
        relative.includes("\0") ||
        relative.split(/[\\/]/).some((part) => part === "..")
      )
        throw new Error("invalid-resource-path");
      const resource = canonicalize(path.join(workspace, relative));
      if (!within(resource, workspace)) throw new Error("resource-outside-workspace");
      const info = statSync(resource);
      if (
        (value.kind === "file" && !info.isFile()) ||
        (value.kind === "directory" && !info.isDirectory()) ||
        !["file", "directory"].includes(String(value.kind))
      )
        throw new Error("resource-kind-mismatch");
      const name = path.basename(resource);
      if (!name) throw new Error("invalid-resource-name");
      result.push({ type: "mention", name, path: resource });
    } else if (value.type === "skill") {
      if (typeof value.id !== "string") throw new Error("invalid-skill-id");
      const listed = await session.request("skills/list", {
        cwds: [cwd],
        forceReload: false,
      });
      const data = isObject(listed) && Array.isArray(listed.data) ? listed.data : [];
      let match: { name: string; path: string } | undefined;
      for (const entry of data) {
        if (!isObject(entry) || typeof entry.cwd !== "string") continue;
        if (pathIdentity(canonicalize(entry.cwd)) !== pathIdentity(cwd)) continue;
        if (!Array.isArray(entry.skills)) continue;
        for (const skill of entry.skills) {
          if (!isObject(skill) || typeof skill.path !== "string") continue;
          const skillPath = canonicalize(skill.path);
          const id = createHash("sha256").update(Buffer.from(skillPath, "utf8")).digest("hex");
          if (id === value.id && skill.enabled === true && typeof skill.name === "string")
            match = { name: skill.name, path: skillPath };
        }
      }
      if (!match) throw new Error("skill-unavailable");
      result.push({ type: "skill", ...match });
    } else throw new Error("unsupported-input-type");
  }
  if (textBytes > SESSION_MESSAGE_LIMITS.bytes) throw new Error("input-too-large");
  return result;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
