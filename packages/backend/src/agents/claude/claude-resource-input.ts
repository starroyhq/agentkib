import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import path from "node:path";
import type { ClaudeCommandEntry } from "@agentkib/runtime-protocol";
import { canonicalize } from "../../paths";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function claudeResourceInput(
  workspace: string,
  content: unknown,
  references: unknown,
  commands: () => readonly ClaudeCommandEntry[],
): unknown {
  if (references === undefined || (Array.isArray(references) && references.length === 0))
    return content;
  if (!Array.isArray(references) || references.length > 32)
    throw new Error("invalid-resource-references");
  const pieces: string[] = [];
  for (const reference of references) {
    if (
      !isObject(reference) ||
      typeof reference.kind !== "string" ||
      !["file", "directory", "skill"].includes(reference.kind)
    )
      throw new Error("unsupported-resource-reference");
    if (reference.kind === "skill") {
      const skill = claudeProjectSkills(workspace, commands()).find(
        (item) => item.id === reference.id,
      );
      if (!skill) throw new Error("resource-skill-unavailable");
      pieces.push(`Use the project skill /${skill.id} for this request.`);
      continue;
    }
    const relative = reference.relativePath ?? reference.id;
    if (
      typeof relative !== "string" ||
      !relative ||
      path.isAbsolute(relative) ||
      relative.includes("\\") ||
      relative.includes("\0") ||
      relative.split("/").includes("..")
    )
      throw new Error("invalid-resource-path");
    const target = path.join(workspace, relative);
    let current = workspace;
    for (const part of relative.split("/")) {
      current = path.join(current, part);
      if (lstatSync(current).isSymbolicLink()) throw new Error("resource-outside-workspace");
    }
    const resolved = canonicalize(target);
    const inside = path.relative(workspace, resolved);
    if (
      inside === ".." ||
      inside.startsWith(`..${path.sep}`) ||
      path.isAbsolute(inside) ||
      lstatSync(target).isSymbolicLink()
    )
      throw new Error("resource-outside-workspace");
    const info = lstatSync(resolved);
    if (reference.kind === "file") {
      if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024)
        throw new Error("resource-file-unavailable");
      const fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW);
      let text: string;
      try {
        const before = fstatSync(fd);
        if (
          !before.isFile() ||
          before.nlink !== 1 ||
          before.size > 64 * 1024 ||
          before.dev !== info.dev ||
          before.ino !== info.ino
        )
          throw new Error("resource-file-changed");
        const bytes = Buffer.alloc(before.size + 1);
        const size = readSync(fd, bytes, 0, bytes.length, 0);
        const after = fstatSync(fd);
        if (
          size !== before.size ||
          after.nlink !== 1 ||
          after.mtimeMs !== before.mtimeMs ||
          after.size !== before.size ||
          canonicalize(target) !== resolved
        )
          throw new Error("resource-file-changed");
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
      } finally {
        closeSync(fd);
      }
      if (text.includes("\0")) throw new Error("resource-file-unavailable");
      pieces.push(`Referenced file ${relative}:\n${text}`);
    } else {
      if (!info.isDirectory()) throw new Error("resource-directory-unavailable");
      pieces.push(
        `Referenced directory ${relative}:\n${readdirSync(resolved).slice(0, 100).join("\n")}`,
      );
    }
  }
  const context = pieces.join("\n\n");
  if (typeof content === "string") return `${content}\n\n${context}`;
  if (Array.isArray(content)) return [...content, { type: "text", text: context }];
  return context;
}

export function claudeProjectSkills(
  workspace: string,
  commands: readonly ClaudeCommandEntry[] = [],
): Array<{
  id: string;
  name: string;
  description?: string;
  available: true;
}> {
  return commands.flatMap((command) => {
    if (!/^[A-Za-z0-9_-]+$/.test(command.name)) return [];
    const file = path.join(workspace, ".claude", "skills", command.name, "SKILL.md");
    try {
      const resolved = canonicalize(file);
      const relative = path.relative(workspace, resolved);
      if (
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative) ||
        lstatSync(file).isSymbolicLink() ||
        !lstatSync(resolved).isFile()
      )
        return [];
      return [
        {
          id: command.name,
          name: command.name,
          description: command.description,
          available: true as const,
        },
      ];
    } catch {
      return [];
    }
  });
}
