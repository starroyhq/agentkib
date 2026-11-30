import { promises as fs } from "node:fs";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Skills } from "../../../packages/backend/src/skills";

const temporaryHomes: string[] = [];

async function skill(home: string, relative: string, name: string) {
  const directory = path.join(home, relative);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "SKILL.md"), `---\nname: ${name}\n---\n`);
  return directory;
}

async function inventory(home: string, environment: NodeJS.ProcessEnv = {}) {
  const backend = new Skills(
    { ...environment, HOME: home, USERPROFILE: home },
    path.join(home, "data"),
  );
  return (await backend.request("skills.inventory", {})) as {
    warnings: string[];
    observations: Array<{
      name: string;
      path: string;
      agents: string[];
    }>;
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryHomes.splice(0).map((home) => rm(home, { recursive: true, force: true })),
  );
});

describe("Skill inventory", () => {
  it("keeps the default Claude compatibility directory visible when CLAUDE_CONFIG_DIR is overridden", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agentkib-skill-manager-"));
    temporaryHomes.push(home);
    const defaultPath = await skill(home, ".claude/skills/default-review", "default-review");
    const overridePath = await skill(home, ".claude-custom/skills/custom-review", "custom-review");

    const result = await inventory(home, { CLAUDE_CONFIG_DIR: path.join(home, ".claude-custom") });

    const defaultObservation = result.observations.find((item) => item.path === defaultPath);
    const overrideObservation = result.observations.find((item) => item.path === overridePath);
    expect(defaultObservation?.agents).toContain("opencode");
    expect(defaultObservation?.agents).not.toContain("claude-code");
    expect(overrideObservation?.agents).toContain("claude-code");
    expect(overrideObservation?.agents).not.toContain("opencode");
  });

  it.each([
    ["a home-relative value, which Claude Code does not expand", "~/.claude-custom"],
    ["a value with a parent segment", "/tmp/claude/../other"],
    ["a relative value", "relative/claude-dir"],
  ])(
    "falls back to the default Claude directory and blocks writes for %s",
    async (_name, value) => {
      const home = await mkdtemp(path.join(os.tmpdir(), "agentkib-skill-manager-"));
      temporaryHomes.push(home);
      const backend = new Skills(
        { CLAUDE_CONFIG_DIR: value, HOME: home, USERPROFILE: home },
        path.join(home, "data"),
      );
      const targets = (await backend.request("skills.targets", {})) as Array<{
        agent: string;
        scope: string;
        root: string;
        writable: boolean;
        reason: string | null;
      }>;
      const personal = targets.find(
        (item) => item.agent === "claude-code" && item.scope === "personal",
      );
      expect(personal).toMatchObject({
        root: path.join(home, ".claude", "skills"),
        writable: false,
        reason: "Native Skill home environment override is invalid",
      });
    },
  );

  it("treats a blank CLAUDE_CONFIG_DIR as unset", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agentkib-skill-manager-"));
    temporaryHomes.push(home);
    const backend = new Skills(
      { CLAUDE_CONFIG_DIR: "   ", HOME: home, USERPROFILE: home },
      path.join(home, "data"),
    );
    const targets = (await backend.request("skills.targets", {})) as Array<{
      agent: string;
      scope: string;
      root: string;
      writable: boolean;
    }>;
    const personal = targets.find(
      (item) => item.agent === "claude-code" && item.scope === "personal",
    );
    expect(personal).toMatchObject({ root: path.join(home, ".claude", "skills"), writable: true });
  });

  it.each(["OPENCODE_DISABLE_CLAUDE_CODE_SKILLS", "OPENCODE_DISABLE_CLAUDE_CODE"])(
    "does not report ancestor Claude Skills as OpenCode-visible when %s is enabled",
    async (setting) => {
      const home = await mkdtemp(path.join(os.tmpdir(), "agentkib-skill-manager-"));
      temporaryHomes.push(home);
      const gitRoot = path.join(home, "repository");
      const workspace = path.join(gitRoot, "packages", "app");
      const claudePath = await skill(home, "repository/.claude/skills/team-review", "team-review");
      await mkdir(path.join(gitRoot, ".git"), { recursive: true });
      await mkdir(workspace, { recursive: true });

      const backend = new Skills(
        { [setting]: "true", HOME: home, USERPROFILE: home },
        path.join(home, "data"),
        () => [{ id: "workspace-1", path: workspace }],
      );
      const result = (await backend.request("skills.inventory", {})) as {
        observations: Array<{ path: string; agents: string[] }>;
      };
      const observation = result.observations.find((item) => item.path === claudePath);

      expect(observation?.agents ?? []).not.toContain("opencode");
    },
  );

  it("finds nested packages under OpenCode compatibility roots with their real entry paths", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agentkib-skill-manager-"));
    temporaryHomes.push(home);
    const gitRoot = path.join(home, "repository");
    const workspace = path.join(gitRoot, "packages", "app");
    const nestedPath = await skill(
      home,
      "repository/.agents/skills/team/nested-review",
      "nested-review",
    );
    await mkdir(path.join(gitRoot, ".git"), { recursive: true });
    await mkdir(workspace, { recursive: true });

    const backend = new Skills({ HOME: home, USERPROFILE: home }, path.join(home, "data"), () => [
      { id: "workspace-1", path: workspace },
    ]);
    const result = (await backend.request("skills.inventory", {})) as {
      observations: Array<{ name: string; path: string; agents: string[] }>;
    };

    const observation = result.observations.find((item) => item.path === nestedPath);
    expect(observation).toMatchObject({
      name: "nested-review",
      path: nestedPath,
      agents: ["opencode"],
    });
  });

  it("finds a nested Skill package inside another Skill package", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "agentkib-skill-manager-"));
    temporaryHomes.push(home);
    const gitRoot = path.join(home, "repository");
    const workspace = path.join(gitRoot, "packages", "app");
    const parentPath = await skill(home, "repository/.agents/skills/team", "team");
    const nestedPath = await skill(
      home,
      "repository/.agents/skills/team/nested-review",
      "nested-review",
    );
    await mkdir(path.join(gitRoot, ".git"), { recursive: true });
    await mkdir(workspace, { recursive: true });

    const backend = new Skills({ HOME: home, USERPROFILE: home }, path.join(home, "data"), () => [
      { id: "workspace-1", path: workspace },
    ]);
    const result = (await backend.request("skills.inventory", {})) as {
      observations: Array<{ name: string; path: string; agents: string[] }>;
    };

    expect(result.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "team", path: parentPath, agents: ["opencode"] }),
        expect.objectContaining({
          name: "nested-review",
          path: nestedPath,
          agents: ["opencode"],
        }),
      ]),
    );
  });
});

describe("Skill inventory scan boundaries", () => {
  async function setup() {
    const home = await mkdtemp(path.join(os.tmpdir(), "agentkib-skill-inventory-"));
    temporaryHomes.push(home);
    const root = path.join(home, ".agents", "skills");
    await mkdir(root, { recursive: true });
    const backend = new Skills({ HOME: home, USERPROFILE: home }, path.join(home, "data"));
    return { home, root, backend };
  }

  it("keeps regular and linked Skills when links point to files, missing targets or loops", async () => {
    const { home, root, backend } = await setup();
    const first = await skill(home, ".agents/skills/a-template", "a-template");
    const nested = await skill(home, ".agents/skills/a-template/team/nested", "nested");
    const last = await skill(home, ".agents/skills/z-normal", "z-normal");
    const linked = await skill(home, "source/linked", "linked");
    const link = path.join(root, "b-link");
    const directoryLink = process.platform === "win32" ? "junction" : "dir";
    await symlink(linked, link, directoryLink);
    await symlink(path.join(home, "missing"), path.join(root, "c-missing"), directoryLink);
    await symlink(root, path.join(root, "d-loop"), directoryLink);
    const bin = path.join(first, "template", "node_modules", ".bin");
    await mkdir(bin, { recursive: true });
    const executable = path.join(home, "source", "autoprefixer.js");
    await writeFile(executable, "");
    if (process.platform !== "win32") {
      await symlink(executable, path.join(bin, "autoprefixer"), "file");
      await symlink(executable, path.join(root, "e-file-link"), "file");
      await symlink("f-cyclic", path.join(root, "f-cyclic"), "dir");
    }
    await skill(home, ".agents/skills/a-template/template/node_modules/private-skill", "ignored");

    const result = await inventory(home);
    expect(result.observations.map((item) => item.path)).toEqual(
      [first, nested, link, last].sort((a, b) => a.localeCompare(b)),
    );
    expect(result.observations.find((item) => item.path === link)).toMatchObject({
      kind: "symlink",
      status: "observed",
      resolved_path: await fs.realpath(linked),
    });
    expect(result.warnings.filter((warning) => warning.includes("c-missing"))).toHaveLength(1);
    if (process.platform !== "win32")
      expect(result.warnings.filter((warning) => warning.includes("f-cyclic"))).toHaveLength(1);
    await expect(backend.request("skills.listDeployments", {})).resolves.toEqual([]);
  });

  it("skips dependency and metadata directories before applying the entry limit", async () => {
    const { home, root } = await setup();
    const regular = await skill(home, ".agents/skills/z-regular", "regular");
    for (const name of [".git", "node_modules", "dist"]) {
      const ignored = path.join(root, "a-template", name);
      await mkdir(ignored, { recursive: true });
      await skill(ignored, "ignored", "ignored");
      for (let index = 0; index < 1_025; index++)
        await writeFile(path.join(ignored, String(index)), "");
    }

    const result = await inventory(home);
    expect(result.observations.map((item) => item.path)).toEqual([regular]);
    expect(result.warnings).toEqual([]);
  });

  it("keeps direct Skills with build directory names without scanning generated descendants", async () => {
    const { home } = await setup();
    const workspace = path.join(home, "workspace");
    const backend = new Skills({ HOME: home, USERPROFILE: home }, path.join(home, "data"), () => [
      { id: "workspace-1", path: workspace },
    ]);
    const expected = new Set<string>();
    for (const root of [".agents/skills", "workspace/.agents/skills"]) {
      for (const name of ["build", "dist", "target"]) {
        expected.add(await skill(home, `${root}/${name}`, name));
        await skill(home, `${root}/${name}/nested-skill`, "nested-skill");
        await skill(home, `${root}/team/${name}`, name);
      }
      await skill(home, `${root}/node_modules`, "dependency");
    }
    await mkdir(path.join(home, ".claude/skills/dist/SKILL.md"), { recursive: true });

    const result = (await backend.request("skills.inventory", {})) as {
      warnings: string[];
      observations: Array<{ path: string }>;
    };
    expect(new Set(result.observations.map((item) => item.path))).toEqual(expected);
    expect(result.warnings).toEqual([]);
  });

  it("keeps readable siblings and warns once for a denied subdirectory or entrypoint", async () => {
    const { home, root } = await setup();
    const readable = await skill(home, ".agents/skills/z-readable", "readable");
    const blocked = path.join(root, "a-inaccessible");
    const entryFolder = path.join(root, "b-denied");
    const changedFolder = path.join(root, "c-became-file");
    await mkdir(changedFolder);
    await mkdir(entryFolder);
    const entrypoint = path.join(await fs.realpath(entryFolder), "SKILL.md");
    const changedEntrypoint = path.join(await fs.realpath(changedFolder), "SKILL.md");
    await mkdir(blocked);
    const realRead = fs.readdir;
    const realStat = fs.lstat;
    const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const read = vi.spyOn(fs, "readdir").mockImplementation((...args) => {
      if (args[0] === blocked) return Promise.reject(denied);
      return realRead(...args);
    });
    const stat = vi.spyOn(fs, "lstat").mockImplementation((...args) => {
      if (args[0] === entrypoint) return Promise.reject(denied);
      if (args[0] === changedEntrypoint)
        return Promise.reject(Object.assign(new Error("not a directory"), { code: "ENOTDIR" }));
      return realStat(...args);
    });
    try {
      const result = await inventory(home);
      expect(result.observations.map((item) => item.path)).toEqual([readable]);
      expect(result.warnings).toHaveLength(2);
      expect(result.warnings).toEqual(
        expect.arrayContaining([
          expect.stringContaining(blocked),
          expect.stringContaining(entryFolder),
        ]),
      );
    } finally {
      read.mockRestore();
      stat.mockRestore();
    }
  });

  it("keeps an empty inventory when optional Skill roots do not exist", async () => {
    const { root, backend } = await setup();
    await rm(root, { recursive: true });
    await expect(backend.request("skills.inventory", {})).resolves.toEqual({
      observations: [],
      warnings: [],
    });
    await expect(backend.request("skills.listDeployments", {})).resolves.toEqual([]);
  });

  it("fails both reads when no configured Skill directory can be read", async () => {
    const { root, backend } = await setup();
    const realRead = fs.readdir;
    const read = vi.spyOn(fs, "readdir").mockImplementation((...args) => {
      if (args[0] === root)
        return Promise.reject(Object.assign(new Error("permission denied"), { code: "EACCES" }));
      return realRead(...args);
    });
    try {
      for (const method of ["skills.inventory", "skills.listDeployments"])
        await expect(backend.request(method, {})).rejects.toThrow(
          "Skill inventory could not be read",
        );
    } finally {
      read.mockRestore();
    }
  });
});
