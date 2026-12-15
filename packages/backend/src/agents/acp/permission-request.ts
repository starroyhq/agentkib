export interface AcpPermission {
  sessionId: string;
  toolCall: Record<string, unknown>;
  options: { optionId: string; name: string; kind: string }[];
}
type NativePermissionRequest = {
  params: Record<string, unknown>;
  options: readonly Record<string, unknown>[];
};
// Raw frames stay in memory and cannot spread into session snapshots.
const nativePermissions = new WeakMap<AcpPermission, NativePermissionRequest>();
export function nativeAcpPermission(request: AcpPermission) {
  return nativePermissions.get(request);
}

export function bindAcpPermission(request: AcpPermission, native: NativePermissionRequest): void {
  nativePermissions.set(request, native);
}

export function unambiguousAcpPermissionOption(request: AcpPermission, kind: string) {
  const original = nativeAcpPermission(request);
  if (original?.options.filter((option) => option.kind === kind).length !== 1) return undefined;
  return request.options.find((option) => option.kind === kind);
}

/** A location line is a bounded display integer. Native RPC IDs remain untouched. */
export function acpPermissionLine(value: unknown): number | undefined {
  const line = typeof value === "bigint" ? Number(value) : value;
  return typeof line === "number" && Number.isInteger(line) && line >= 0 && line <= 0xffff_ffff
    ? line
    : undefined;
}
