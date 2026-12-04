import { REMOTE_WORKER_ROLE_CONTRACT, type WorkerRoleInput } from "@agentkib/web-client";
import { normalizeProjectAgentLocale, type ProjectAgentLocale } from "./project-agent-reasons";

export interface WorkerRolePreset {
  id: "architect" | "frontend" | "backend" | "qa" | "release" | "reviewer" | "product" | "designer";
  label: string;
  description: string;
}

export const WORKER_ROLE_LIMITS = {
  labelMin: REMOTE_WORKER_ROLE_CONTRACT.input.properties.label.minLength,
  labelMax: REMOTE_WORKER_ROLE_CONTRACT.input.properties.label.maxLength,
  descriptionMin: REMOTE_WORKER_ROLE_CONTRACT.input.properties.description.minLength,
  descriptionMax: REMOTE_WORKER_ROLE_CONTRACT.input.properties.description.maxLength,
} as const;

const presetsByLocale: Record<ProjectAgentLocale, readonly WorkerRolePreset[]> = {
  "zh-CN": [
    {
      id: "architect",
      label: "软件架构师",
      description:
        "负责整体架构和跨模块的设计决策，评审其他 Worker 的方案和 PR；不直接修改产品代码。",
    },
    {
      id: "frontend",
      label: "前端工程师",
      description: "负责界面和交互的实现；不修改后台接口和协议。",
    },
    {
      id: "backend",
      label: "后端工程师",
      description: "负责后台服务、协议和测试；不修改界面。",
    },
    {
      id: "qa",
      label: "测试工程师",
      description:
        "按用户可见的行为验收每项改动，维护验收用例；发现的问题转交对应的负责人，不自行修复。",
    },
    {
      id: "release",
      label: "发布工程师",
      description: "负责版本准备、打标签、跟进构建和核对安装包；不合并功能改动。",
    },
    {
      id: "reviewer",
      label: "代码审查工程师",
      description:
        "审查每个 PR，结论分必修、待确认和观察，写明位置和复现；只读，不改代码、不合并。",
    },
    {
      id: "product",
      label: "产品经理",
      description: "定需求、用户场景和验收标准，核实竞品说法；不写代码、不画稿、不排期。",
    },
    {
      id: "designer",
      label: "UI/UX 设计师",
      description: "出界面稿和交互规范，定界面用词；不写产品代码。",
    },
  ],
  "zh-Hant": [
    {
      id: "architect",
      label: "軟體架構師",
      description:
        "負責整體架構和跨模組的設計決策，評審其他 Worker 的方案和 PR；不直接修改產品程式碼。",
    },
    {
      id: "frontend",
      label: "前端工程師",
      description: "負責介面和互動的實作；不修改後台介面和協定。",
    },
    {
      id: "backend",
      label: "後端工程師",
      description: "負責後台服務、協定和測試；不修改介面。",
    },
    {
      id: "qa",
      label: "測試工程師",
      description:
        "按使用者可見的行為驗收每項改動，維護驗收案例；發現的問題轉交對應的負責人，不自行修復。",
    },
    {
      id: "release",
      label: "發布工程師",
      description: "負責版本準備、打標籤、跟進建置和核對安裝包；不合併功能改動。",
    },
    {
      id: "reviewer",
      label: "程式碼審查工程師",
      description:
        "審查每個 PR，結論分為必修、待確認和觀察，寫明位置和重現步驟；唯讀，不改程式碼、不合併。",
    },
    {
      id: "product",
      label: "產品經理",
      description: "訂定需求、使用者情境和驗收標準，核實競品說法；不寫程式碼、不畫稿、不排程。",
    },
    {
      id: "designer",
      label: "UI/UX 設計師",
      description: "製作介面稿和互動規範，訂定介面用詞；不寫產品程式碼。",
    },
  ],
  "en-US": [
    {
      id: "architect",
      label: "Software Architect",
      description:
        "Owns overall architecture and cross-module design decisions, and reviews other Workers' proposals and PRs; does not modify product code directly.",
    },
    {
      id: "frontend",
      label: "Frontend Engineer",
      description:
        "Implements user interfaces and interactions; does not modify backend APIs or protocols.",
    },
    {
      id: "backend",
      label: "Backend Engineer",
      description: "Owns backend services, protocols, and tests; does not modify the UI.",
    },
    {
      id: "qa",
      label: "QA Engineer",
      description:
        "Verifies every change against user-visible behavior and maintains acceptance cases; routes found issues to the owning engineer without fixing them directly.",
    },
    {
      id: "release",
      label: "Release Engineer",
      description:
        "Handles release preparation, tagging, build tracking, and installer verification; does not merge feature changes.",
    },
    {
      id: "reviewer",
      label: "Code Reviewer",
      description:
        "Reviews every PR and groups findings into required fixes, items to confirm, and observations, with locations and reproduction steps. Reviews are read-only. Does not edit code or merge PRs.",
    },
    {
      id: "product",
      label: "Product Manager",
      description:
        "Defines requirements, user scenarios, and acceptance criteria, and verifies claims about competing products. Does not write code, create mockups, or schedule work.",
    },
    {
      id: "designer",
      label: "UI/UX Designer",
      description:
        "Creates UI mockups and interaction specifications and defines UI wording. Does not write product code.",
    },
  ],
  "ja-JP": [
    {
      id: "architect",
      label: "ソフトウェアアーキテクト",
      description:
        "全体アーキテクチャとモジュール横断の設計判断を担い、他のワーカーの提案や PR をレビューします。製品コードの直接修正は行いません。",
    },
    {
      id: "frontend",
      label: "フロントエンドエンジニア",
      description:
        "ユーザーインターフェースとインタラクションの実装を担当します。バックエンド API やプロトコルは変更しません。",
    },
    {
      id: "backend",
      label: "バックエンドエンジニア",
      description: "バックエンドサービス、プロトコル、テストを担当します。UI は変更しません。",
    },
    {
      id: "qa",
      label: "QA エンジニア",
      description:
        "ユーザーから見える挙動に基づいて各変更を検証し、受け入れテストケースを維持します。見つかった不具合は担当者に引き継ぎ、自ら修正は行いません。",
    },
    {
      id: "release",
      label: "リリースエンジニア",
      description:
        "リリース準備、タグ付け、ビルドの追跡、インストーラーの確認を担当します。機能変更のマージは行いません。",
    },
    {
      id: "reviewer",
      label: "コードレビュアー",
      description:
        "すべての PR をレビューし、指摘を必須修正、要確認、所見に分けて、該当箇所と再現手順を示します。読み取り専用で、コードの変更やマージは行いません。",
    },
    {
      id: "product",
      label: "プロダクトマネージャー",
      description:
        "要件、ユーザーシナリオ、受け入れ基準を定め、競合製品に関する記述を検証します。コーディング、デザイン案の作成、スケジュール策定は行いません。",
    },
    {
      id: "designer",
      label: "UI/UX デザイナー",
      description:
        "画面デザインとインタラクション仕様を作成し、UI の文言を決めます。製品コードの実装は行いません。",
    },
  ],
};

export function workerRolePresets(locale: string): readonly WorkerRolePreset[] {
  return presetsByLocale[normalizeProjectAgentLocale(locale)];
}

export function sanitizeSingleLineRoleLabel(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}

export function validateWorkerRoleDraft(
  label: string,
  description: string,
): { valid: true; input: WorkerRoleInput } | { valid: false } {
  const cleanLabel = sanitizeSingleLineRoleLabel(label).trim();
  const cleanDescription = description.trim();
  if (
    cleanLabel.length < WORKER_ROLE_LIMITS.labelMin ||
    cleanLabel.length > WORKER_ROLE_LIMITS.labelMax ||
    cleanDescription.length < WORKER_ROLE_LIMITS.descriptionMin ||
    cleanDescription.length > WORKER_ROLE_LIMITS.descriptionMax
  ) {
    return { valid: false };
  }
  return { valid: true, input: { label: cleanLabel, description: cleanDescription } };
}
