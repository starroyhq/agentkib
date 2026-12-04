import type {
  ProjectAgentTeamPosition,
  ProjectAgentTeamRole,
  ProjectAgentTeamSuggestion,
  ProjectAgentTeamTemplate,
} from "@agentkib/runtime-protocol";

export const SOFTWARE_DEVELOPMENT = "software-development";

const role = (
  roleId: string,
  label: string,
  description: string,
  judgmentId: string,
  judgmentLabel: string,
): ProjectAgentTeamRole => ({
  roleId,
  label,
  description,
  judgments: [{ id: judgmentId, label: judgmentLabel }],
});

const roles = [
  role(
    "backend",
    "Backend engineer",
    "Implement and verify backend services, protocols and tests.",
    "backend-code",
    "Backend implementation",
  ),
  role(
    "reviewer",
    "Code reviewer",
    "Review changes and report findings with evidence.",
    "code-review",
    "Code review",
  ),
  role(
    "architect",
    "Software architect",
    "Own architecture, storage and interface decisions. Review implementation boundaries.",
    "architecture",
    "Technical structure and contracts",
  ),
  role(
    "frontend",
    "Frontend engineer",
    "Implement the interface and interaction design.",
    "frontend-code",
    "Frontend implementation",
  ),
  role(
    "qa",
    "Test engineer",
    "Independently verify behavior and report reproducible failures.",
    "acceptance",
    "Independent acceptance",
  ),
  role(
    "designer",
    "UI/UX designer",
    "Define interface design, interactions and terminology.",
    "design",
    "Interface and interaction",
  ),
  role(
    "product",
    "Product manager",
    "Specify scope, user scenarios and acceptance criteria for the user's decision.",
    "product",
    "Product direction and scope",
  ),
  role(
    "release",
    "Release engineer",
    "Prepare release materials and verify builds before authorized release.",
    "release",
    "Build and release verification",
  ),
];

const codex = (effort: string): ProjectAgentTeamSuggestion => ({ agent: "codex", effort });
const claude = (model: string): ProjectAgentTeamSuggestion => ({ agent: "claude-code", model });
const positions: ProjectAgentTeamPosition[] = [
  { positionId: "pos-dev-1", roleId: "backend", suggestion: codex("high") },
  { positionId: "pos-review", roleId: "reviewer", suggestion: claude("sonnet") },
  { positionId: "pos-arch", roleId: "architect", suggestion: claude("opus") },
  { positionId: "pos-dev-fe", roleId: "frontend", suggestion: codex("medium") },
  { positionId: "pos-qa", roleId: "qa", suggestion: codex("high") },
  { positionId: "pos-design", roleId: "designer", suggestion: claude("opus") },
  { positionId: "pos-pm", roleId: "product", suggestion: claude("opus") },
  { positionId: "pos-release", roleId: "release", suggestion: codex("medium") },
];

export const TEAM_USER_RESERVED = [
  "change-user-rules",
  "final-product-direction",
  "irreversible-action",
  "external-publication",
  "spending",
  "high-risk-permission",
];

const stage = (...roles: string[]) => ({ roles });
const user = { roles: [], userApproval: true as const };

export const SOFTWARE_DEVELOPMENT_TEMPLATE: ProjectAgentTeamTemplate = {
  templateId: SOFTWARE_DEVELOPMENT,
  label: "Software development",
  builtin: true,
  leadSuggestion: claude("opus"),
  roles,
  positions,
  tiers: Array.from({ length: 7 }, (_, index) => {
    const workers = index + 2;
    return { workers, positions: positions.slice(0, workers).map(({ positionId }) => positionId) };
  }),
  rules: [
    { ruleId: "product-direction", label: "Product direction", stages: [stage("product"), user] },
    {
      ruleId: "interface",
      label: "Interface change",
      stages: [stage("designer"), stage("frontend"), stage("reviewer")],
    },
    {
      ruleId: "cross-layer",
      label: "Cross-layer feature",
      stages: [
        stage("product"),
        stage("designer", "architect"),
        user,
        stage("frontend", "backend"),
        stage("reviewer"),
        stage("qa"),
      ],
    },
    {
      ruleId: "restructure",
      label: "Structural refactor",
      stages: [stage("architect"), stage("frontend", "backend"), stage("reviewer")],
    },
    {
      ruleId: "bug-fix",
      label: "Bug fix",
      stages: [stage("frontend", "backend"), stage("reviewer"), stage("qa")],
    },
    {
      ruleId: "release",
      label: "Release preparation",
      stages: [stage("reviewer"), stage("qa"), stage("release")],
    },
  ],
};
