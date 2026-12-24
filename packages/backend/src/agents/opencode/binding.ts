import { createHash } from "node:crypto";
import { posix as path } from "node:path";
import {
  OPEN_CODE_BINDING_RULES,
  observeOpenCodeArtifact,
  type OpenCodeArtifact,
} from "./artifacts";
import { OpenCodeBindingError, type OpenCodeBindingReason } from "./binding-errors";
import { observeOpenCodeConfiguration, type OpenCodeConfigurationReader } from "./configuration";
import {
  inspectOpenCodePath,
  observeOpenCodeDatabase,
  openCodePathKey,
  readOpenCodeFile,
  type OpenCodePathIdentity,
} from "./physical";
import {
  openCodeEffectiveRoots,
  openCodeLaunchEnvironment,
  selectOpenCodeDatabase,
  type OpenCodeEnvironment,
} from "./selection";

type DatabaseGrant =
  | Readonly<{
      kind: "database";
      path: string;
      parent: OpenCodePathIdentity;
    }>
  | Readonly<{
      kind: "data-root";
      root: OpenCodePathIdentity;
      parent: OpenCodePathIdentity;
    }>;

type BindingAction = "import" | "verify" | "launch";

export interface OpenCodeBindingInputs {
  readonly artifact: OpenCodeArtifact;
  readonly environment: OpenCodeEnvironment;
  readonly cwd: string;
  readonly databasePathOptions?: readonly string[];
  readonly workspace: {
    readonly registeredId: string;
    readonly archiveWorkspaceId: string;
    readonly project: string;
    readonly roots: readonly string[];
  };
  readonly intent: {
    readonly sourceSessionId: string;
    readonly target: "opencode";
    readonly action: BindingAction;
    readonly includePreCompactionHistory: boolean;
  };
  readonly authorization: {
    readonly registeredId: string;
    readonly active: boolean;
    readonly scopeEpoch: string;
    readonly scopeDigest: string;
    readonly target: DatabaseGrant;
    readonly actions: readonly BindingAction[];
  };
  readonly configurationFacts: Pick<
    OpenCodeConfigurationReader,
    "noActiveOrganization" | "username"
  >;
}

type ArtifactObserver = typeof observeOpenCodeArtifact;
type ReadCurrentBindingInputs = () => OpenCodeBindingInputs;

interface BindingObservation {
  readonly artifact: string | null;
  readonly selector: string | null;
  readonly physical: string | null;
  readonly configuration: string | null;
}

const evidenceRules = [
  ["artifact", "unverified-artifact"],
  ["selector", "environment-changed"],
  ["physical", "physical-target-unverified"],
] as const;

type P0Evidence = Pick<BindingObservation, "artifact" | "selector" | "physical">;

function assertP0Evidence(expected: P0Evidence, current: P0Evidence): void {
  for (const [field, reason] of evidenceRules) {
    if (!current[field] || current[field] !== expected[field]) {
      throw new OpenCodeBindingError(reason);
    }
  }
}

export function assertOpenCodeBindingObservation(
  expected: BindingObservation,
  current: BindingObservation,
): void {
  assertP0Evidence(expected, current);
  if (!current.configuration || current.configuration !== expected.configuration) {
    throw new OpenCodeBindingError("configuration-unverified");
  }
}

function digest(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function contains(directory: string, target: string): boolean {
  const relative = path.relative(directory, target);
  return relative !== ".." && !relative.startsWith("../") && !path.isAbsolute(relative);
}

function directoryIdentity(directory: string, reason: OpenCodeBindingReason): OpenCodePathIdentity {
  const identity = inspectOpenCodePath(directory, reason)?.identity;
  if (identity?.kind !== "directory") throw new OpenCodeBindingError(reason);
  return identity;
}

function assertTargetGrant(target: string, grant: DatabaseGrant): void {
  const reason = "physical-target-unverified";
  if (grant.parent.kind !== "directory" || path.dirname(target) !== grant.parent.path) {
    throw new OpenCodeBindingError(reason);
  }
  if (grant.kind === "database") {
    if (target !== grant.path) throw new OpenCodeBindingError(reason);
    return;
  }
  if (!contains(grant.root.path, grant.parent.path)) throw new OpenCodeBindingError(reason);
  const root = directoryIdentity(grant.root.path, reason);
  if (openCodePathKey(root) !== openCodePathKey(grant.root)) throw new OpenCodeBindingError(reason);
}

function sideEffectDirectories(
  roots: ReturnType<typeof openCodeEffectiveRoots>,
  environment: OpenCodeEnvironment,
): readonly (readonly [string, string | null])[] {
  const reason = "environment-changed";
  const home = directoryIdentity(roots.home, reason);
  const temp = directoryIdentity(environment.TMPDIR ?? "", reason);
  const directories = [roots.data, roots.config, roots.state, roots.cache].map((directory) => {
    const identity = inspectOpenCodePath(directory, reason)?.identity ?? null;
    if (identity && identity.kind !== "directory") throw new OpenCodeBindingError(reason);
    return [directory, identity ? openCodePathKey(identity) : null] as const;
  });
  return [...directories, [home.path, openCodePathKey(home)], [temp.path, openCodePathKey(temp)]];
}

function captureP0(input: OpenCodeBindingInputs, observeArtifact: ArtifactObserver) {
  const artifact = observeArtifact(input.artifact);
  const environment = openCodeLaunchEnvironment(input.environment);
  const { workspace, intent, authorization } = input;
  if (
    !workspace.registeredId ||
    !workspace.archiveWorkspaceId ||
    authorization.active !== true ||
    authorization.registeredId !== workspace.registeredId ||
    !authorization.scopeEpoch ||
    !/^[a-f0-9]{64}$/.test(authorization.scopeDigest) ||
    !intent.sourceSessionId ||
    intent.target !== "opencode" ||
    !["import", "verify", "launch"].includes(intent.action) ||
    !authorization.actions.includes(intent.action) ||
    typeof intent.includePreCompactionHistory !== "boolean"
  ) {
    throw new OpenCodeBindingError("preview-required");
  }

  const selector = selectOpenCodeDatabase(environment, input.cwd, input.databasePathOptions);
  const grant = authorization.target;
  assertTargetGrant(selector.path, grant);
  const database = observeOpenCodeDatabase(selector.path);
  if (openCodePathKey(database.parent) !== openCodePathKey(grant.parent)) {
    throw new OpenCodeBindingError("physical-target-unverified");
  }

  const project = directoryIdentity(workspace.project, "preview-required");
  const cwd = directoryIdentity(input.cwd, "preview-required");
  if (!contains(project.path, cwd.path)) throw new OpenCodeBindingError("preview-required");
  const workspaceRoots = [...new Set(workspace.roots)]
    .sort()
    .map((root) => openCodePathKey(directoryIdentity(root, "preview-required")));
  const roots = openCodeEffectiveRoots(environment, cwd.path);
  const directories = sideEffectDirectories(roots, environment);

  return {
    cwd: cwd.path,
    project: project.path,
    roots,
    artifact,
    database,
    selector,
    environment,
    configurationFacts: Object.freeze({ ...input.configurationFacts }),
    scope: digest([
      workspace.registeredId,
      workspace.archiveWorkspaceId,
      openCodePathKey(project),
      workspaceRoots,
      authorization.scopeEpoch,
      authorization.scopeDigest,
      grant.kind,
      grant.kind === "database" ? grant.path : openCodePathKey(grant.root),
      [...new Set(authorization.actions)].sort(),
      intent.sourceSessionId,
      intent.target,
      intent.action,
      intent.includePreCompactionHistory,
    ]),
    evidence: Object.freeze({
      artifact: digest([
        openCodePathKey(artifact.identity),
        artifact.record.source,
        artifact.record.distribution,
        artifact.record.releaseDigest,
        artifact.record.executableDigest,
        artifact.record.version,
      ]),
      selector: digest([
        selector.path,
        selector.branch,
        selector.database,
        selector.dataRoot,
        selector.cwd === null ? null : openCodePathKey(cwd),
        directories,
      ]),
      physical: digest([
        openCodePathKey(database.parent),
        database.file ? openCodePathKey(database.file) : null,
      ]),
    }),
  };
}

type P0 = ReturnType<typeof captureP0>;

function captureP1(p0: P0) {
  const reason = "configuration-unverified";
  const protectedPaths = [
    p0.selector.path,
    ...["-wal", "-shm", "-journal"].map((suffix) => p0.selector.path + suffix),
  ];
  return observeOpenCodeConfiguration(
    {
      environment: p0.environment,
      cwd: p0.cwd,
      project: p0.project,
      configRoot: p0.roots.config,
      dataRoot: p0.roots.data,
    },
    {
      ...p0.configurationFacts,
      // A physically absent database cannot contain an active organization.
      noActiveOrganization: p0.database.file === null || p0.configurationFacts.noActiveOrganization,
      observe(file) {
        const observed = inspectOpenCodePath(file, reason)?.identity;
        return observed ? { kind: observed.kind, identity: openCodePathKey(observed) } : null;
      },
      read(file, limit) {
        if (protectedPaths.includes(file)) throw new OpenCodeBindingError(reason);
        const observed = inspectOpenCodePath(file, reason, (fd, stat) =>
          readOpenCodeFile(fd, stat.size, limit),
        );
        return observed
          ? { identity: openCodePathKey(observed.identity), bytes: observed.value! }
          : null;
      },
    },
  );
}

export type OpenCodeBinding = Readonly<{
  rules: typeof OPEN_CODE_BINDING_RULES;
  fingerprint: string;
  scope: string;
  evidence: Readonly<BindingObservation>;
  artifact: P0["artifact"];
  database: P0["database"];
  selector: P0["selector"];
  cwd: string;
  environment: Readonly<Record<string, string>>;
  model: ReturnType<typeof captureP1>["model"];
  configurationSources: ReturnType<typeof captureP1>["sources"];
}>;

function readBindingInputs(readCurrent: ReadCurrentBindingInputs): OpenCodeBindingInputs {
  try {
    return readCurrent();
  } catch {
    throw new OpenCodeBindingError("preview-required");
  }
}

function collectBinding(
  readCurrent: ReadCurrentBindingInputs,
  observeArtifact: ArtifactObserver,
  original?: OpenCodeBinding,
): OpenCodeBinding {
  const initial = captureP0(readBindingInputs(readCurrent), observeArtifact);
  if (original) {
    if (original.rules !== OPEN_CODE_BINDING_RULES || original.scope !== initial.scope) {
      throw new OpenCodeBindingError("preview-required");
    }
    assertP0Evidence(original.evidence, initial.evidence);
  }
  const configuration = captureP1(initial);
  const current = captureP0(readBindingInputs(readCurrent), observeArtifact);
  if (initial.scope !== current.scope) throw new OpenCodeBindingError("preview-required");
  assertP0Evidence(initial.evidence, current.evidence);
  const currentConfiguration = captureP1(current);
  const evidence = Object.freeze({
    ...current.evidence,
    configuration: currentConfiguration.fingerprint,
  });
  assertOpenCodeBindingObservation(
    { ...initial.evidence, configuration: configuration.fingerprint },
    evidence,
  );
  if (original) assertOpenCodeBindingObservation(original.evidence, evidence);
  const { artifact, database, selector, cwd, environment, scope } = current;
  return Object.freeze({
    rules: OPEN_CODE_BINDING_RULES,
    fingerprint: digest([
      OPEN_CODE_BINDING_RULES,
      scope,
      evidence.artifact,
      evidence.selector,
      evidence.physical,
      evidence.configuration,
    ]),
    scope,
    evidence,
    artifact,
    database,
    selector,
    cwd,
    environment,
    model: currentConfiguration.model,
    configurationSources: currentConfiguration.sources,
  });
}

/** Capture read-only facts for an intent. The caller supplies current registration evidence. */
export function captureOpenCodeBinding(
  readCurrent: ReadCurrentBindingInputs,
  observeArtifact: ArtifactObserver = observeOpenCodeArtifact,
): OpenCodeBinding {
  return collectBinding(readCurrent, observeArtifact);
}

export function recheckOpenCodeBinding(
  original: OpenCodeBinding,
  readCurrent: ReadCurrentBindingInputs,
  observeArtifact: ArtifactObserver = observeOpenCodeArtifact,
): OpenCodeBinding {
  return collectBinding(readCurrent, observeArtifact, original);
}
