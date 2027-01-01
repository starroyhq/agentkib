export type CodexModelAction =
  | "selection"
  | "next-turn"
  | "current-turn"
  | "reattach"
  | "fixed-queue-item"
  | "correct-combination";

export type CodexCatalogEvidence =
  | "unverified"
  | "offered"
  | "unsupported"
  | "omitted"
  | "conflict";

export type CodexModelAdmission = Readonly<{
  action: CodexModelAction;
  identity: "invalid" | "connected" | "transferable";
  matchesDelivery: boolean;
  catalog: CodexCatalogEvidence;
  selection: boolean;
  binding: boolean;
  execution: boolean;
  denial: "none" | "model" | "combination";
}>;

export function decideCodexModelAdmission(input: CodexModelAdmission) {
  const { action, identity, matchesDelivery, catalog, selection, binding, execution, denial } =
    input;
  if (!matchesDelivery) return "stale-delivery";
  if (identity === "invalid") return "unverified-identity";
  if (denial !== "none") return "denied";
  const hasSource =
    action === "current-turn"
      ? binding
      : action === "correct-combination"
        ? selection || binding
        : action === "selection" ||
          action === "fixed-queue-item" ||
          selection ||
          binding ||
          execution;
  if (!hasSource) return "unverified-source";
  if (catalog === "unverified" || catalog === "conflict") return "unverified-catalog";
  if (catalog === "unsupported") return "unsupported-combination";
  if (catalog === "omitted") {
    return execution && action !== "selection" && action !== "correct-combination"
      ? "verified-continuation"
      : "unoffered";
  }
  return "offered";
}
