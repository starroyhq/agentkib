import { describe, expect, it } from "vitest";
import { OpenCodeBindingError } from "../../../packages/backend/src/agents/opencode/binding-errors";
import {
  observeOpenCodeConfiguration,
  type OpenCodeConfigurationInput,
  type OpenCodeConfigurationReader,
} from "../../../packages/backend/src/agents/opencode/configuration";

const CONFIG = "/fixture/config/opencode";
const CWD = "/fixture/project";
const PROJECT_CONFIG = `${CWD}/opencode.json`;
const GLOBAL_CONFIG = `${CONFIG}/opencode.json`;
const environment = {
  HOME: "/fixture/home",
  OPENCODE_TEST_HOME: "/fixture/home",
  XDG_CONFIG_HOME: "/fixture/config",
  XDG_DATA_HOME: "/fixture/data",
  OPENCODE_DISABLE_AUTOUPDATE: "true",
  OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
  OPENCODE_DISABLE_MODELS_FETCH: "true",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

interface FixtureEntry {
  kind: "file" | "directory";
  identity: string;
  bytes?: Uint8Array;
}

function fixture() {
  const entries = new Map<string, FixtureEntry>();
  const reads: string[] = [];
  const file = (name: string, text: string, identity = name) => {
    entries.set(name, { kind: "file", identity, bytes: Buffer.from(text) });
  };
  const directory = (name: string) => {
    entries.set(name, { kind: "directory", identity: name });
  };

  for (const name of [CWD, `${CWD}/.git`, `${CWD}/.git/objects`, `${CWD}/.git/refs`, CONFIG]) {
    directory(name);
  }
  file(`${CWD}/.git/HEAD`, "ref: refs/heads/main\n");
  file(
    `${CWD}/.git/config`,
    "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n",
  );
  // The default O1b fixture combines one explicit model with a project-local instruction.
  file(GLOBAL_CONFIG, JSON.stringify({ autoupdate: false, model: "fixture/model-b", plugin: [] }));
  file(PROJECT_CONFIG, JSON.stringify({ autoupdate: false, instructions: ["P.md"] }));
  file(`${CWD}/P.md`, "P synthetic instruction\n");

  const input: OpenCodeConfigurationInput = {
    environment,
    cwd: CWD,
    project: CWD,
    configRoot: "/fixture/config",
    dataRoot: "/fixture/data",
  };
  const reader: OpenCodeConfigurationReader = {
    noActiveOrganization: true,
    observe(name) {
      return entries.get(name) ?? null;
    },
    read(name) {
      reads.push(name);
      const entry = entries.get(name);
      return entry?.bytes ? { identity: entry.identity, bytes: entry.bytes } : null;
    },
  };
  return { entries, reads, input, reader, file, directory };
}

function expectUnverified(action: () => unknown) {
  expect(action).toThrow(new OpenCodeBindingError("configuration-unverified"));
}

describe("OpenCode 1.18.32 static configuration evidence", () => {
  it("derives the O1b effective model from the same bytes covered by its immutable evidence", () => {
    const { input, reader, reads } = fixture();
    const observed = observeOpenCodeConfiguration(input, reader);

    expect(observed.model).toEqual({ providerId: "fixture", modelId: "model-b" });
    expect(observed.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(observed.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: GLOBAL_CONFIG,
          role: "config",
          kind: "file",
          digest: expect.any(String),
        }),
        expect.objectContaining({
          path: PROJECT_CONFIG,
          role: "config",
          kind: "file",
          digest: expect.any(String),
        }),
        expect.objectContaining({
          path: `${CWD}/P.md`,
          role: "instruction",
          kind: "file",
          digest: expect.any(String),
        }),
        { path: `${CWD}/opencode.jsonc`, role: "config", kind: "missing" },
        { path: `${CONFIG}/plugins`, role: "unsupported", kind: "missing" },
      ]),
    );
    expect(Object.isFrozen(observed)).toBe(true);
    expect(Object.isFrozen(observed.model)).toBe(true);
    expect(Object.isFrozen(observed.sources)).toBe(true);
    expect(observed.sources.every(Object.isFrozen)).toBe(true);
    expect(reads).toEqual([
      `${CWD}/.git/HEAD`,
      `${CWD}/.git/config`,
      GLOBAL_CONFIG,
      PROJECT_CONFIG,
      `${CWD}/P.md`,
      `${CWD}/.git/HEAD`,
      `${CWD}/.git/config`,
      GLOBAL_CONFIG,
      PROJECT_CONFIG,
      `${CWD}/P.md`,
    ]);
    expect(JSON.stringify(observed)).not.toContain("P synthetic instruction");
  });

  it("samples the fixed home instruction file independently of a custom Claude directory", () => {
    const { input, reader, file, reads } = fixture();
    const homeInstruction = `${environment.HOME}/.claude/CLAUDE.md`;
    const customDirectory = "/fixture/custom-claude";
    const customInstruction = `${customDirectory}/CLAUDE.md`;
    const customized = {
      ...input,
      environment: { ...input.environment, CLAUDE_CONFIG_DIR: customDirectory },
    };

    const original = observeOpenCodeConfiguration(input, reader);
    file(customInstruction, "Custom Claude instructions");
    const customOnly = observeOpenCodeConfiguration(customized, reader);
    expect(customOnly.fingerprint).toBe(original.fingerprint);
    expect(customOnly.sources).toContainEqual({
      path: homeInstruction,
      role: "instruction",
      kind: "missing",
    });

    file(homeInstruction, "Fixed OpenCode instructions");
    const withHomeInstruction = observeOpenCodeConfiguration(customized, reader);
    expect(withHomeInstruction.fingerprint).not.toBe(original.fingerprint);
    expect(withHomeInstruction.sources).toContainEqual(
      expect.objectContaining({
        path: homeInstruction,
        role: "instruction",
        kind: "file",
      }),
    );
    expect(observeOpenCodeConfiguration(input, reader).fingerprint).toBe(
      withHomeInstruction.fingerprint,
    );
    expect(reads).toContain(homeInstruction);
    expect(reads).not.toContain(customInstruction);
  });

  it("observes explicit paths, project ancestry, HOME and project discovery in pinned merge order", () => {
    const { input, reader, file, directory } = fixture();
    const subdirectory = `${CWD}/child`;
    const explicit = "/fixture/explicit.json";
    const explicitDir = "/fixture/explicit";
    const discovered = [
      `${subdirectory}/.opencode`,
      `${CWD}/.opencode`,
      "/fixture/home/.opencode",
      explicitDir,
    ];
    directory(subdirectory);
    file(explicit, "{}");
    for (const root of discovered) {
      directory(root);
      file(`${root}/opencode.json`, "{}");
    }
    file(`${subdirectory}/opencode.json`, "{}");
    const result = observeOpenCodeConfiguration(
      {
        ...input,
        cwd: subdirectory,
        environment: {
          ...environment,
          OPENCODE_CONFIG: explicit,
          OPENCODE_CONFIG_DIR: explicitDir,
        },
      },
      reader,
    );
    expect(
      result.sources
        .filter((item) => item.role === "config" && item.kind === "file")
        .map((item) => item.path),
    ).toEqual([
      GLOBAL_CONFIG,
      explicit,
      PROJECT_CONFIG,
      `${subdirectory}/opencode.json`,
      ...discovered.map((root) => `${root}/opencode.json`),
    ]);
    expect(
      result.sources.some(
        ({ path, kind }) => path === `${explicitDir}/AGENTS.md` && kind === "missing",
      ),
    ).toBe(true);
    expect(result.sources.some(({ path }) => path === "/fixture/opencode.json")).toBe(false);
  });

  it("resolves the HOME config and data fallback and does not treat ignored XDG config as global", () => {
    const { input, reader, file } = fixture();
    const home = "/fixture/home";
    file(`${home}/.config/opencode/config.json`, '{"model":"fixture/home","autoupdate":false}');
    const result = observeOpenCodeConfiguration(
      {
        ...input,
        configRoot: `${home}/.config`,
        dataRoot: `${home}/.local/share`,
        environment: { ...environment, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined },
      },
      reader,
    );

    expect(result.model.modelId).toBe("home");
    expect(result.sources.some(({ path }) => path === GLOBAL_CONFIG)).toBe(false);
    expect(
      result.sources.some(
        ({ path, kind }) =>
          path === `${home}/.local/share/opencode/auth.json` && kind === "missing",
      ),
    ).toBe(true);
  });

  it("invalidates the fingerprint for added configuration, replaced bytes or changed identity", () => {
    const { input, reader, file, entries } = fixture();
    const initial = observeOpenCodeConfiguration(input, reader).fingerprint;
    file(`${CONFIG}/opencode.jsonc`, "{}");
    const added = observeOpenCodeConfiguration(input, reader).fingerprint;
    file(`${CWD}/P.md`, "Q synthetic instruction\n");
    const edited = observeOpenCodeConfiguration(input, reader).fingerprint;
    const entry = entries.get(GLOBAL_CONFIG)!;
    entries.set(GLOBAL_CONFIG, { ...entry, identity: "new inode" });
    const replaced = observeOpenCodeConfiguration(input, reader).fingerprint;
    expect(new Set([initial, added, edited, replaced]).size).toBe(4);
  });

  it.each(["opencode.json", "AGENTS.md"])(
    "keeps the binding when cwd only adds missing candidates, then detects a new child %s",
    (candidate) => {
      const { input, reader, directory, file } = fixture();
      const child = `${CWD}/child`;
      const childInput = { ...input, cwd: child };
      directory(child);
      const original = observeOpenCodeConfiguration(input, reader);
      const equivalent = observeOpenCodeConfiguration(childInput, reader);
      expect(equivalent.fingerprint).toBe(original.fingerprint);
      expect(equivalent.sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: `${child}/${candidate}`, kind: "missing" }),
          expect.objectContaining({ path: `${child}/.git`, kind: "missing" }),
        ]),
      );

      file(`${child}/${candidate}`, candidate.endsWith(".json") ? "{}" : "synthetic instruction");
      expect(observeOpenCodeConfiguration(childInput, reader).fingerprint).not.toBe(
        original.fingerprint,
      );
    },
  );

  it.each([
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_AUTH_CONTENT",
    "OPENCODE_DISABLE_PROJECT_CONFIG",
    "OPENCODE_PERMISSION",
    "OPENCODE_TEST_MANAGED_CONFIG_DIR",
  ])("rejects the unverified %s environment input before reading any file", (key) => {
    const { input, reader, reads } = fixture();
    expectUnverified(() =>
      observeOpenCodeConfiguration(
        { ...input, environment: { ...environment, [key]: "synthetic value" } },
        reader,
      ),
    );
    expect(reads).toEqual([]);
  });

  it.each([
    ["dynamic environment expansion", '{"model":"fixture/{env:MODEL}"}'],
    ["dynamic file expansion", '{"model":"fixture/{file:other}"}'],
    ["malformed JSON", "{"],
    ["plain JSONC", '{"model":"fixture/model-b",}'],
    [
      "compiled schema alias",
      '{"model":"fixture/model-b","$schema":"https://example.invalid/config.json"}',
    ],
    ["duplicate decoded key", '{"model":"fixture/other","mo\\u0064el":"fixture/model-b"}'],
    ["active plugin", '{"model":"fixture/model-b","plugin":["synthetic-plugin"]}'],
    ["active update", '{"model":"fixture/model-b","autoupdate":true}'],
    ["unrecognized field", '{"model":"fixture/model-b","mcp":{}}'],
    [
      "remote instruction",
      '{"model":"fixture/model-b","instructions":["https://example.invalid/P.md"]}',
    ],
    ["instruction glob", '{"model":"fixture/model-b","instructions":["*.md"]}'],
    ["instruction outside the project", '{"model":"fixture/model-b","instructions":["../P.md"]}'],
    ["missing instruction", '{"model":"fixture/model-b","instructions":["Q.md"]}'],
    ["missing model", "{}"],
    ["ambiguous model", '{"model":"model-b"}'],
  ])("rejects %s", (_label, contents) => {
    const { input, reader, file } = fixture();
    file(GLOBAL_CONFIG, contents);
    expectUnverified(() => observeOpenCodeConfiguration(input, reader));
  });

  it.each([
    "/fixture/data/opencode/auth.json",
    "/Library/Application Support/opencode",
    "/fixture/config/opencode/plugin",
    "/fixture/home/.opencode/agents",
    "/fixture/project/.opencode/commands",
  ])("rejects the unverified source %s without reading it", (name) => {
    const { input, reader, file, reads } = fixture();
    file(name, "synthetic source");
    expectUnverified(() => observeOpenCodeConfiguration(input, reader));
    expect(reads).not.toContain(name);
  });

  it("checks both exact managed preferences candidates when their parent exists", () => {
    const { input, reader, file, directory, entries, reads } = fixture();
    const parent = "/Library/Managed Preferences";
    const user = `${parent}/fixture`;
    directory(parent);
    directory(user);
    expectUnverified(() => observeOpenCodeConfiguration(input, reader));
    const withUser = { ...reader, username: "fixture" };
    expect(observeOpenCodeConfiguration(input, withUser).model.modelId).toBe("model-b");
    for (const root of [user, parent]) {
      const candidate = `${root}/ai.opencode.managed.plist`;
      file(candidate, "synthetic managed preference");
      expectUnverified(() => observeOpenCodeConfiguration(input, withUser));
      expect(reads).not.toContain(candidate);
      entries.delete(candidate);
    }
  });

  it("requires trusted absence of a database-backed active organization before accessing local configuration", () => {
    const { input, reader, reads } = fixture();

    expectUnverified(() =>
      observeOpenCodeConfiguration(input, { ...reader, noActiveOrganization: undefined }),
    );
    expectUnverified(() =>
      observeOpenCodeConfiguration(input, { ...reader, noActiveOrganization: false }),
    );
    expect(reads).toEqual([]);
  });

  it("does not accept a higher-priority conflicting model as verified", () => {
    const { input, reader, file } = fixture();
    file(PROJECT_CONFIG, '{"model":"fixture/model-a"}');
    expectUnverified(() => observeOpenCodeConfiguration(input, reader));
  });

  it("requires an unambiguous Git worktree discovery boundary", () => {
    const { input, reader, file, directory, entries } = fixture();
    const child = `${CWD}/child`;
    directory(child);
    file(`${child}/.git`, "gitdir: /fixture/elsewhere");
    expectUnverified(() => observeOpenCodeConfiguration({ ...input, cwd: child }, reader));
    entries.delete(`${child}/.git`);
    file(
      `${CWD}/.git/config`,
      "[core]\nrepositoryformatversion = 0\nbare = false\nworktree = /elsewhere\n",
    );
    expectUnverified(() => observeOpenCodeConfiguration(input, reader));
  });

  it("rejects an identity mismatch, newly present candidate or in-place rewrite during collection", () => {
    const { input, reader, file, reads } = fixture();
    expectUnverified(() =>
      observeOpenCodeConfiguration(input, {
        ...reader,
        read(name, limit) {
          const entry = reader.read(name, limit);
          return name === GLOBAL_CONFIG && entry ? { ...entry, identity: "substitute" } : entry;
        },
      }),
    );
    expectUnverified(() =>
      observeOpenCodeConfiguration(input, {
        ...reader,
        observe(name) {
          if (name === `${CWD}/P.md`) file(`${CONFIG}/opencode.jsonc`, "{}");
          return reader.observe(name);
        },
      }),
    );
    expectUnverified(() =>
      observeOpenCodeConfiguration(input, {
        ...reader,
        observe(name) {
          if (name === `${CWD}/P.md`) file(GLOBAL_CONFIG, '{"model":"fixture/model-c"}');
          return reader.observe(name);
        },
      }),
    );
    expect(reads).toContain(GLOBAL_CONFIG);
  });
});
