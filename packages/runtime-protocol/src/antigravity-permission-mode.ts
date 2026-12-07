export function isAntigravityPermissionMode(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() === value &&
    value.length > 0 &&
    value.length <= 128 &&
    !/\p{C}/u.test(value)
  );
}

/** Unfamiliar modes and modes inheriting an App preference cannot prove that they ask. */
export function antigravityPermissionRequiresFullAccess(id: string | undefined): boolean {
  return id !== "request-review" && id !== "plan";
}
