import type { ClaudeHostState } from "../agents/claude/claude-host-state-record";

export const freshClaudeHostState = (bootId: string): ClaudeHostState => ({
  version: 1,
  bootId,
  revision: 0,
  title: null,
  settings: {},
  paused: false,
  reason: null,
  goal: null,
  work: [],
  settledRequests: [],
});
