import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync, Visitor } from "vite";
import { describe, expect, it } from "vitest";

const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function businessSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (path === join(sourceRoot, "components", "ui")) return [];
      return businessSources(path);
    }
    if (!entry.name.endsWith(".tsx") || entry.name.endsWith(".test.tsx")) return [];
    return [path];
  });
}

function hasManualInteractionRole(path: string, source: string): boolean {
  let found = false;
  new Visitor({
    JSXAttribute(attribute) {
      if (attribute.name.type !== "JSXIdentifier" || attribute.name.name !== "role") return;
      const value =
        attribute.value?.type === "JSXExpressionContainer"
          ? attribute.value.expression
          : attribute.value;
      if (value?.type === "Literal" && typeof value.value === "string") {
        found ||= /^(dialog|tab|tablist)$/.test(value.value);
      }
    },
  }).visit(parseSync(path, source).program);
  return found;
}

describe("interaction component source constraints", () => {
  it("keeps native and hand-written interaction primitives out of business pages", () => {
    const forbidden = [
      /<(?:button|input|textarea|select|details)\b/,
      /\bwindow\.(?:alert|confirm|prompt)\s*\(/,
      /\btype=["']checkbox["']/,
    ];
    const violations = businessSources(sourceRoot).flatMap((path) => {
      const source = readFileSync(path, "utf8");
      const matches = forbidden
        .filter((pattern) => pattern.test(source))
        .map((pattern) => `${path.replace(`${sourceRoot}/`, "")}: ${pattern}`);
      if (hasManualInteractionRole(path, source)) {
        matches.push(`${path.replace(`${sourceRoot}/`, "")}: handwritten interactive JSX role`);
      }
      return matches;
    });

    expect(violations).toEqual([]);
  });

  it("rejects handwritten JSX roles while allowing selectors for existing components", () => {
    const path = "role-fixture.tsx";
    const selector = `document.querySelector('[role="dialog"], [role="tab"], [role="tablist"]');`;
    expect(hasManualInteractionRole(path, selector)).toBe(false);
    for (const role of ["dialog", "tab", "tablist"]) {
      expect(hasManualInteractionRole(path, `const node = <div role="${role}" />;`)).toBe(true);
      expect(hasManualInteractionRole(path, `const node = <div role={"${role}"} />;`)).toBe(true);
    }
  });

  it("keeps Base UI tabs and full-surface buttons on their design-system state", () => {
    const sources = businessSources(sourceRoot).map((path) => ({
      path,
      source: readFileSync(path, "utf8"),
    }));
    const manualTabState = sources.flatMap(({ path, source }) =>
      source
        .split("\n")
        .filter((line) => /<TabsTrigger\b/.test(line) && /\bactive\s*=/.test(line))
        .map(() => path.replace(`${sourceRoot}/`, "")),
    );
    const surfaceClasses = [
      "workspace-row",
      "catalog-row",
      "agent-master-list",
      "conversation-list",
      "file-list",
    ];
    const incorrectlySizedSurfaces = sources.flatMap(({ path, source }) =>
      source
        .split("\n")
        .filter(
          (line) =>
            /<Button\b/.test(line) && surfaceClasses.some((className) => line.includes(className)),
        )
        .filter((line) => !line.includes('variant="bare"') || !line.includes('size="content"'))
        .map(() => path.replace(`${sourceRoot}/`, "")),
    );

    expect(manualTabState).toEqual([]);
    expect(incorrectlySizedSurfaces).toEqual([]);
  });
});
