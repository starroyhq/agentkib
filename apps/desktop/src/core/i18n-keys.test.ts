import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync, type ESTree } from "vite";
import { expect, it } from "vitest";
import enUS from "../locales/en-US.json";
import jaJP from "../locales/ja-JP.json";
import zhCN from "../locales/zh-CN.json";
import zhHant from "../locales/zh-Hant.json";

function collectStaticKeys(node: unknown, keys: Set<string>) {
  if (!node || typeof node !== "object") return;
  const syntax = node as ESTree.Node;
  if (
    syntax.type === "CallExpression" &&
    syntax.callee.type === "Identifier" &&
    syntax.callee.name === "tr"
  ) {
    const key = syntax.arguments[0];
    if (key?.type === "Literal" && typeof key.value === "string") keys.add(key.value);
    if (key?.type === "TemplateLiteral" && key.expressions.length === 0) {
      const value = key.quasis[0]?.value.cooked;
      if (typeof value === "string") keys.add(value);
    }
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) collectStaticKeys(child, keys);
    } else {
      collectStaticKeys(value, keys);
    }
  }
}

it("provides every static desktop renderer translation key in all four locales", () => {
  const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
  const locales = { "en-US": enUS, "ja-JP": jaJP, "zh-CN": zhCN, "zh-Hant": zhHant };
  const missing: string[] = [];

  for (const entry of readdirSync(sourceRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || /\.(test|spec|d)\./.test(entry.name))
      continue;
    const file = join(entry.parentPath, entry.name);
    const sourcePath = relative(sourceRoot, file);
    if (/(^|[/\\])(test|tests|fixtures|__mocks__)([/\\]|$)/.test(sourcePath)) continue;
    const { program, errors } = parseSync(sourcePath, readFileSync(file, "utf8"));
    if (errors.length) throw new Error(`Could not parse ${sourcePath}: ${errors[0].message}`);

    const keys = new Set<string>();
    collectStaticKeys(program, keys);
    for (const key of keys) {
      for (const [locale, dictionary] of Object.entries(locales)) {
        const pluralized =
          Object.hasOwn(dictionary, `${key}_one`) && Object.hasOwn(dictionary, `${key}_other`);
        if (!Object.hasOwn(dictionary, key) && !pluralized) {
          missing.push(`${locale}: ${key} (${sourcePath})`);
        }
      }
    }
  }

  expect(missing.sort()).toEqual([]);
});
