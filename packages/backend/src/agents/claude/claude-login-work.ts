const loginContinuationPrefix = "claude-login-continue:";

export function claudeLoginContinuationId(turnId: string): string {
  return `${loginContinuationPrefix}${turnId}`;
}

export function isClaudeLoginContinuation(id: string): boolean {
  // Compatibility: Older Claude queues treat login continues as ordinary continues.
  return id.startsWith(loginContinuationPrefix);
}
