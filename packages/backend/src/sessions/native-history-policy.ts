import { statSync } from "node:fs";
import path from "node:path";
import { canonicalize, pathIdentity } from "../paths";
import { observeNativeHistoryPath } from "./native-history-paths";

export type CodexNativePolicy =
  | {
      policyId:
        | "workspace-write-on-request"
        | "workspace-write-auto-review"
        | "full-access-on-request";
      nativeWorkspaceProfile?: true;
    }
  | { policyId: null; reason: string; workspaceResumeCandidate?: true };

export const unconfirmedCodexNativePolicy = {
  policyId: null,
  reason: "native-policy-unconfirmed",
} as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** WorkspaceWrite includes cwd, even if it reports no additional roots. */
export function managedWritableRootsMatch(
  cwd: unknown,
  responseCwd: unknown,
  extraRoots: unknown,
): boolean {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd) || !Array.isArray(extraRoots)) return false;
  try {
    observeNativeHistoryPath(cwd);
    const expected = pathIdentity(canonicalize(cwd));
    for (const root of [responseCwd, ...extraRoots]) {
      if (typeof root === "string") observeNativeHistoryPath(root);
      if (
        typeof root !== "string" ||
        !path.isAbsolute(root) ||
        !statSync(root).isDirectory() ||
        pathIdentity(canonicalize(root)) !== expected
      )
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

const workspaceFields = new Set([
  "type",
  "writable_roots",
  "network_access",
  "exclude_tmpdir_env_var",
  "exclude_slash_tmp",
  "read_only_access",
]);

/** Map only known native permission combinations. Raw paths stay in the reader. */
export function readCodexNativeTurnPolicy(
  payload: Record<string, unknown>,
  indexedCwd: string,
): CodexNativePolicy | undefined {
  if (
    !Object.hasOwn(payload, "approval_policy") &&
    !Object.hasOwn(payload, "approvals_reviewer") &&
    !Object.hasOwn(payload, "sandbox_policy")
  )
    return;

  const sandbox = record(payload.sandbox_policy);
  const approval = payload.approval_policy;
  const reviewer = payload.approvals_reviewer;
  if (approval === undefined || typeof sandbox?.type !== "string")
    return unconfirmedCodexNativePolicy;

  const cwd = payload.cwd ?? indexedCwd;
  if (payload.cwd !== undefined && !managedWritableRootsMatch(indexedCwd, payload.cwd, []))
    return { policyId: null, reason: "native-policy-cwd-mismatch" };

  if (sandbox.type === "danger-full-access") {
    if (approval !== "never")
      return { policyId: null, reason: "native-policy-approval-policy-mismatch" };
    if (reviewer !== undefined && reviewer !== "user")
      return { policyId: null, reason: "native-policy-approvals-reviewer-mismatch" };
    if (Object.keys(sandbox).length !== 1)
      return { policyId: null, reason: "native-policy-sandbox-type-mismatch" };
    return { policyId: "full-access-on-request" };
  }

  if (
    sandbox.type !== "workspace-write" ||
    Object.keys(sandbox).some((key) => !workspaceFields.has(key))
  )
    return { policyId: null, reason: "native-policy-sandbox-type-mismatch" };
  if (approval !== "on-request")
    return { policyId: null, reason: "native-policy-approval-policy-mismatch" };
  if (reviewer !== "user" && reviewer !== "auto_review" && reviewer !== "agent")
    return { policyId: null, reason: "native-policy-approvals-reviewer-mismatch" };
  const { network_access: networkAccess = false, writable_roots: writableRoots = [] } = sandbox;
  if (networkAccess !== false)
    return { policyId: null, reason: "native-policy-sandbox-network-mismatch" };
  if (!managedWritableRootsMatch(indexedCwd, cwd, writableRoots))
    return { policyId: null, reason: "native-policy-sandbox-writable-roots-mismatch" };
  const readAccess = record(sandbox.read_only_access);
  const standardRead =
    sandbox.read_only_access === undefined ||
    (readAccess?.type === "full-access" && Object.keys(readAccess).length === 1);
  // Compatibility: Keep the original refusal for older clients.
  // The confirmation depends on independent native evidence.
  const tempReason =
    sandbox.exclude_tmpdir_env_var !== true
      ? "native-policy-sandbox-tmpdir-mismatch"
      : sandbox.exclude_slash_tmp !== true
        ? "native-policy-sandbox-slash-tmp-mismatch"
        : undefined;
  if (tempReason)
    return {
      policyId: null,
      reason: tempReason,
      ...(standardRead &&
        reviewer === "user" &&
        payload.cwd === cwd &&
        sandbox.network_access === false &&
        typeof sandbox.exclude_tmpdir_env_var === "boolean" &&
        typeof sandbox.exclude_slash_tmp === "boolean" &&
        standardWorkspaceProfile(payload, indexedCwd, sandbox) && {
          workspaceResumeCandidate: true,
        }),
    };
  if (!standardRead)
    return { policyId: null, reason: "native-policy-sandbox-read-access-mismatch" };
  return {
    policyId: reviewer === "user" ? "workspace-write-on-request" : "workspace-write-auto-review",
    ...(reviewer === "user" &&
      payload.cwd === cwd &&
      sandbox.network_access === false &&
      standardWorkspaceProfile(payload, indexedCwd, sandbox) && { nativeWorkspaceProfile: true }),
  };
}

/** Require both effective native projections as well as the sandbox flags for M383. */
function standardWorkspaceProfile(
  payload: Record<string, unknown>,
  cwd: string,
  sandbox: Record<string, unknown>,
): boolean {
  const profile = record(payload.permission_profile);
  const fileSystem = record(profile?.file_system);
  const recorded = record(payload.file_system_sandbox_policy);
  if (
    profile?.type !== "managed" ||
    profile.network !== "restricted" ||
    Object.keys(profile).length !== 3 ||
    fileSystem?.type !== "restricted" ||
    recorded?.kind !== "restricted" ||
    Object.keys(fileSystem).length !== 2 ||
    Object.keys(recorded).length !== 2
  )
    return false;

  const entries = new Set([
    "read:root",
    "write:workspace",
    ...[".git", ".agents", ".codex", ".aws"].map((name) => `read:${name}`),
    ...(sandbox.exclude_tmpdir_env_var === false ? ["write:tmpdir"] : []),
    ...(sandbox.exclude_slash_tmp === false ? ["write:slash_tmp"] : []),
  ]);
  return [fileSystem.entries, recorded.entries].every((value) => {
    if (!Array.isArray(value) || value.length < entries.size || value.length > 32) return false;
    const seen = new Set<string>();
    return (
      value.every((entry: unknown) => {
        const key = workspaceProfileRule(entry, cwd);
        if (!key || !entries.has(key)) return false;
        seen.add(key);
        return true;
      }) && seen.size === entries.size
    );
  });
}

function workspaceProfileRule(entry: unknown, cwd: string): string | undefined {
  const rule = record(entry);
  const location = record(rule?.path);
  if (!rule || typeof rule.access !== "string" || !location || Object.keys(location).length !== 2)
    return;
  if (location.type === "special") {
    const special = record(location.value);
    if (
      Object.keys(rule).length === 2 &&
      special &&
      Object.keys(special).length === 1 &&
      typeof special.kind === "string"
    )
      return `${rule.access}:${special.kind}`;
    return;
  }
  if (location.type !== "path" || typeof location.path !== "string") return;
  if (Object.keys(rule).length === 2 && managedWritableRootsMatch(cwd, location.path, []))
    return `${rule.access}:workspace`;
  const name = path.basename(location.path);
  const expected = path.join(cwd, name);
  if (Object.keys(rule).length === 3 && rule.missing_path_behavior === "skip") {
    observeNativeHistoryPath(location.path);
    observeNativeHistoryPath(expected);
    if (pathIdentity(location.path) === pathIdentity(expected)) return `${rule.access}:${name}`;
  }
}

/** A settings event can supersede the permission evidence from a completed turn. */
export function verifyWorkspaceResumeSettings(
  value: unknown,
  cwd: string,
): CodexNativePolicy | undefined {
  const settings = record(value);
  if (
    !settings ||
    settings.approval_policy !== "on-request" ||
    settings.approvals_reviewer !== "user" ||
    !runtimeWorkspaceMatches(cwd, settings.cwd, settings.runtime_workspace_roots)
  )
    return;
  const fileSystem = record(record(settings.permission_profile)?.file_system);
  const evidence = {
    ...settings,
    file_system_sandbox_policy: { kind: fileSystem?.type, entries: fileSystem?.entries },
  };
  for (const [tmp, slash] of [
    [true, true],
    [false, false],
    [true, false],
    [false, true],
  ]) {
    if (
      standardWorkspaceProfile(evidence, cwd, {
        exclude_tmpdir_env_var: tmp,
        exclude_slash_tmp: slash,
      })
    )
      return tmp && slash
        ? { policyId: "workspace-write-on-request" }
        : {
            policyId: null,
            reason: tmp
              ? "native-policy-sandbox-slash-tmp-mismatch"
              : "native-policy-sandbox-tmpdir-mismatch",
            workspaceResumeCandidate: true,
          };
  }
}

export function runtimeWorkspaceMatches(
  cwd: string,
  returnedCwd: unknown,
  roots: unknown,
): boolean {
  return (
    Array.isArray(roots) && roots.length === 1 && managedWritableRootsMatch(cwd, returnedCwd, roots)
  );
}

export function isVerifiedWorkspaceProfile(policy: CodexNativePolicy | undefined): boolean {
  return policy?.policyId === null
    ? policy.workspaceResumeCandidate === true
    : policy?.nativeWorkspaceProfile === true;
}
