import type { AgentKind } from "@/core/types";

export type HeatmapMetric = "tokens" | "sessions";
export type InsightsSection = "overview" | "tokens" | "milestones" | "sources";
export type InsightsAgentFilter = "all" | AgentKind;

export type InsightsRange =
  | "today"
  | "quota-week"
  | "7d"
  | "30d"
  | "90d"
  | "year"
  | "52w"
  | "all"
  | "custom";
