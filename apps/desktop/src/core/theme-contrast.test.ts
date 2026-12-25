// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { parseSync, Visitor, type ESTree } from "vite";
import { describe, expect, it } from "vitest";

type Color = [number, number, number, number];
type Palette = Record<string, string>;

const desktopCss = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const desktopTokensCss = readFileSync(new URL("../theme-tokens.css", import.meta.url), "utf8");
const webCss = readFileSync(new URL("../../../web/src/style.css", import.meta.url), "utf8");
// Paired Web imports the shared session-ui stylesheet through the package entry point. Keep the
// palette scanner on that same source instead of copying motion tokens into every Web theme.
const sharedMotionTokensCss = readFileSync(
  new URL("../../../../packages/session-ui/src/motion-tokens.css", import.meta.url),
  "utf8",
);
const conversationCss = readFileSync(
  new URL("../features/sessions/conversation/conversation.css", import.meta.url),
  "utf8",
);

const DESKTOP_ACCENTS = [
  "minimal-neutral",
  "vtron",
  "claude",
  "violet",
  "ocean-breeze",
  "sakura",
] as const;
const WEB_ACCENTS = ["neutral", "blue", "terracotta", "violet", "teal", "sakura"] as const;

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function declarations(body: string): Palette {
  return Object.fromEntries(
    [...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((match) => [match[1], match[2].trim()]),
  );
}

interface CssBlock {
  selector: string;
  values: Palette;
  media?: string;
}

function parseTopLevelBlocks(css: string, media?: string): CssBlock[] {
  const source = stripComments(css);
  const result: CssBlock[] = [];
  let i = 0;
  while (i < source.length) {
    while (i < source.length && /\s/.test(source[i]!)) i++;
    if (i >= source.length) break;
    const headerStart = i;
    while (i < source.length && source[i] !== "{" && source[i] !== ";") i++;
    if (i >= source.length) break;
    if (source[i] === ";") {
      i++;
      continue;
    }
    const header = source.slice(headerStart, i).trim().replace(/\s+/g, " ");
    let depth = 1;
    const bodyStart = ++i;
    while (i < source.length && depth > 0) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}") depth--;
      i++;
    }
    const body = source.slice(bodyStart, i - 1);
    if (header.startsWith("@media")) {
      const condition = header.slice("@media".length).trim();
      result.push(...parseTopLevelBlocks(body, condition));
    } else if (!header.startsWith("@")) {
      result.push({ selector: header, values: declarations(body), media });
    }
  }
  return result;
}

function selectorList(selector: string): string[] {
  return selector
    .split(",")
    .map((item) => item.trim().replace(/\s+/g, " "))
    .filter(Boolean);
}

/** Plain declarations of the rule whose selector list contains `selector`. */
function rule(css: string, selector: string): Record<string, string> {
  for (const match of stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (selectorList(match[1]).includes(selector)) {
      return Object.fromEntries(
        [...match[2].matchAll(/([\w-]+):\s*([^;]+);/g)].map((item) => [item[1], item[2].trim()]),
      );
    }
  }
  throw new Error(`Missing rule ${selector}`);
}

function blocks(css: string) {
  return [...stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selector: match[1].trim(),
    values: declarations(match[2]),
  }));
}

const desktopBlocks = [
  ...parseTopLevelBlocks(desktopTokensCss),
  ...parseTopLevelBlocks(desktopCss),
];
const webBlocks = [...parseTopLevelBlocks(webCss), ...parseTopLevelBlocks(sharedMotionTokensCss)];

function collectMatching(
  allBlocks: CssBlock[],
  predicate: (block: CssBlock) => boolean,
  media?: string,
): Palette {
  const merged: Palette = {};
  for (const block of allBlocks) {
    if ((block.media ?? undefined) !== media) continue;
    if (predicate(block)) Object.assign(merged, block.values);
  }
  return merged;
}

function resolveDesktopPalette(
  accent: (typeof DESKTOP_ACCENTS)[number],
  mode: "light" | "dark",
  media?: string,
): Palette {
  const baseRoot = collectMatching(desktopBlocks, (b) =>
    selectorList(b.selector).includes(":root"),
  );
  const baseMode = collectMatching(desktopBlocks, (b) =>
    selectorList(b.selector).some(
      (sel) => !sel.includes("data-accent-theme") && sel.includes(`data-theme="${mode}"`),
    ),
  );
  const baseAccent = collectMatching(desktopBlocks, (b) =>
    selectorList(b.selector).some(
      (sel) =>
        sel === `:root[data-theme="${mode}"][data-accent-theme="${accent}"]` ||
        sel === `:root[data-accent-theme="${accent}"]`,
    ),
  );
  if (!media) return { ...baseRoot, ...baseMode, ...baseAccent };
  const mediaRoot = collectMatching(
    desktopBlocks,
    (b) => selectorList(b.selector).includes(":root"),
    media,
  );
  const mediaMode = collectMatching(
    desktopBlocks,
    (b) =>
      selectorList(b.selector).some(
        (sel) => !sel.includes("data-accent-theme") && sel.includes(`data-theme="${mode}"`),
      ),
    media,
  );
  const mediaAccent = collectMatching(
    desktopBlocks,
    (b) =>
      selectorList(b.selector).some(
        (sel) =>
          sel === `:root[data-theme="${mode}"][data-accent-theme="${accent}"]` ||
          sel === `:root[data-accent-theme="${accent}"]`,
      ),
    media,
  );
  return { ...baseRoot, ...baseMode, ...baseAccent, ...mediaRoot, ...mediaMode, ...mediaAccent };
}

function resolveWebPalette(
  accent: (typeof WEB_ACCENTS)[number],
  mode: "light" | "dark",
  media?: string,
): Palette {
  const baseRoot = collectMatching(webBlocks, (b) => selectorList(b.selector).includes(":root"));
  const baseDark =
    mode === "dark"
      ? collectMatching(webBlocks, (b) =>
          selectorList(b.selector).some((sel) => sel === ".dark" || sel === ":root.dark"),
        )
      : {};
  const baseAccent = collectMatching(webBlocks, (b) =>
    selectorList(b.selector).some((sel) =>
      mode === "dark"
        ? sel === `:root.dark[data-accent="${accent}"]`
        : sel === `:root[data-accent="${accent}"]`,
    ),
  );
  if (!media) return { ...baseRoot, ...baseDark, ...baseAccent };
  const mediaRoot = collectMatching(
    webBlocks,
    (b) => selectorList(b.selector).includes(":root"),
    media,
  );
  const mediaDark =
    mode === "dark"
      ? collectMatching(
          webBlocks,
          (b) => selectorList(b.selector).some((sel) => sel === ".dark" || sel === ":root.dark"),
          media,
        )
      : {};
  const mediaAccent = collectMatching(
    webBlocks,
    (b) =>
      selectorList(b.selector).some((sel) =>
        mode === "dark"
          ? sel === `:root.dark[data-accent="${accent}"]`
          : sel === `:root[data-accent="${accent}"]`,
      ),
    media,
  );
  return { ...baseRoot, ...baseDark, ...baseAccent, ...mediaRoot, ...mediaDark, ...mediaAccent };
}

type NamedPalette = {
  name: string;
  accent: string;
  mode: "light" | "dark";
  palette: Palette;
};

const desktopPalettes: NamedPalette[] = DESKTOP_ACCENTS.flatMap((accent) =>
  (["light", "dark"] as const).map((mode) => ({
    name: `desktop/${accent}/${mode}`,
    accent,
    mode,
    palette: resolveDesktopPalette(accent, mode),
  })),
);

const webPalettes: NamedPalette[] = WEB_ACCENTS.flatMap((accent) =>
  (["light", "dark"] as const).map((mode) => ({
    name: `web/${accent}/${mode}`,
    accent,
    mode,
    palette: resolveWebPalette(accent, mode),
  })),
);

function rendererSources(relativeRoot: string) {
  const root = fileURLToPath(new URL(relativeRoot, import.meta.url));
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() && /\.(css|tsx?)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name),
    )
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return { path, source: readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "") };
    });
}

const utilityPrefixes =
  "bg|text|border(?:-[trblsexy]|-bs|-be)?|ring(?:-offset)?|outline|fill|stroke|decoration|shadow|accent|caret|divide|from|via|to|placeholder";
const namedColorUtilities = new RegExp(
  String.raw`(?:^|[\s"'\x60:\[\]!])((?:${utilityPrefixes})-([a-z][a-z0-9]*(?:-[a-z0-9]+)*))(?=[\s"'\x60/!},);.\]]|$)`,
  "g",
);
const arbitraryColorUtilities = new RegExp(
  String.raw`\b(?:${utilityPrefixes})-\[([^\s\]]+)\]`,
  "g",
);
const shorthandColorUtilities = new RegExp(
  String.raw`\b(?:${utilityPrefixes})-\((?:color:)?(--[\w-]+)\)`,
  "g",
);
const variable = /var\(\s*(--[\w-]+)/g;
const resolve = createRequire(import.meta.url).resolve;
const tailwindDefaults = readFileSync(resolve("tailwindcss/theme.css"), "utf8");
const builtinColors = declarations(tailwindDefaults);

function colorTheme(css: string) {
  return Object.assign(
    {},
    ...blocks(css)
      .filter(({ selector }) => /(?:^|\n)\s*@theme\b/.test(selector))
      .map(({ values }) => values),
  ) as Palette;
}

type ColorSurface = {
  name: string;
  theme: Palette;
  palettes: { name: string; palette: Palette }[];
};

function withoutResizeObserverBoxOptions(path: string, source: string) {
  if (!/\.tsx?$/.test(path) || !source.includes("ResizeObserver") || !source.includes("border-box"))
    return source;
  const { program, errors } = parseSync(path, source);
  if (errors.length) return source;

  type Binding = {
    init: ESTree.Expression;
    scope: Scope;
  };
  type Scope = {
    parent?: Scope;
    bindings: Map<string, Binding | null>;
    varScope: boolean;
  };
  let scope: Scope = { bindings: new Map(), varScope: true };
  const calls: { call: ESTree.CallExpression; scope: Scope }[] = [];
  const firstCases = new WeakSet<ESTree.SwitchCase>();
  const enter = (varScope = false) => {
    scope = { parent: scope, bindings: new Map(), varScope };
  };
  const block = () => enter();
  const leave = () => {
    scope = scope.parent!;
  };
  function bind(node: ESTree.Node, target: Scope, binding: Binding | null = null) {
    switch (node.type) {
      case "Identifier":
        target.bindings.set(node.name, binding);
        break;
      case "ObjectPattern":
        for (const prop of node.properties)
          bind(prop.type === "RestElement" ? prop.argument : prop.value, target);
        break;
      case "ArrayPattern":
        for (const element of node.elements) if (element) bind(element, target);
        break;
      case "AssignmentPattern":
        bind(node.left, target);
        break;
      case "RestElement":
        bind(node.argument, target);
        break;
      case "TSParameterProperty":
        bind(node.parameter, target);
    }
  }
  const parameters = ({ params }: ESTree.Function | ESTree.ArrowFunctionExpression) => {
    enter(true);
    for (const param of params) bind(param, scope);
  };

  new Visitor({
    BlockStatement: block,
    "BlockStatement:exit": leave,
    StaticBlock: () => enter(true),
    "StaticBlock:exit": leave,
    SwitchStatement({ cases: [first] }) {
      if (first) firstCases.add(first);
    },
    SwitchCase(node) {
      // The discriminant is visited in the outer scope before entering the shared case scope.
      if (firstCases.has(node)) block();
    },
    "SwitchStatement:exit"({ cases }) {
      if (cases.length) leave();
    },
    ForStatement: block,
    "ForStatement:exit": leave,
    ForInStatement: block,
    "ForInStatement:exit": leave,
    ForOfStatement: block,
    "ForOfStatement:exit": leave,
    FunctionDeclaration(node) {
      if (node.id) bind(node.id, scope);
      parameters(node);
    },
    "FunctionDeclaration:exit": leave,
    FunctionExpression(node) {
      parameters(node);
      if (node.id) bind(node.id, scope);
    },
    "FunctionExpression:exit": leave,
    ArrowFunctionExpression: parameters,
    "ArrowFunctionExpression:exit": leave,
    ClassDeclaration({ id }) {
      if (id) bind(id, scope);
    },
    ClassExpression({ id }) {
      enter();
      if (id) bind(id, scope);
    },
    "ClassExpression:exit": leave,
    TSEnumDeclaration: ({ id }) => bind(id, scope),
    TSModuleDeclaration: ({ id }) => bind(id, scope),
    TSModuleBlock: () => enter(true),
    "TSModuleBlock:exit": leave,
    TSImportEqualsDeclaration: ({ id }) => bind(id, scope),
    CatchClause({ param }) {
      enter();
      if (param) bind(param, scope);
    },
    "CatchClause:exit": leave,
    ImportSpecifier: ({ local }) => bind(local, scope),
    ImportDefaultSpecifier: ({ local }) => bind(local, scope),
    ImportNamespaceSpecifier: ({ local }) => bind(local, scope),
    VariableDeclaration({ kind, declarations }) {
      let target = scope;
      if (kind === "var") while (!target.varScope) target = target.parent!;
      for (const { id, init } of declarations) {
        bind(id, target, kind === "const" && init ? { init, scope } : null);
      }
    },
    CallExpression: (call) => calls.push({ call, scope }),
  }).visit(program);

  // Scan after collecting declarations so shadowing applies even before a local initializer.
  function bindingOf(name: string, at: Scope): Binding | null | undefined {
    for (let current: Scope | undefined = at; current; current = current.parent) {
      const binding = current.bindings.get(name);
      if (binding !== undefined) return binding;
    }
  }
  function runtimeExpression(value: ESTree.Expression): ESTree.Expression {
    switch (value.type) {
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSNonNullExpression":
      case "TSSatisfiesExpression":
      case "TSTypeAssertion":
      case "TSInstantiationExpression":
        return runtimeExpression(value.expression);
      default:
        return value;
    }
  }
  function isEmptyBranch(expression: ESTree.Expression, at: Scope) {
    const value = runtimeExpression(expression);
    return (
      (value.type === "Literal" && value.value === null) ||
      (value.type === "Identifier" &&
        value.name === "undefined" &&
        bindingOf("undefined", at) === undefined)
    );
  }
  function isNativeObserver(expression: ESTree.Expression, at: Scope): boolean {
    const value = runtimeExpression(expression);
    if (value.type === "ConditionalExpression") {
      const { consequent, alternate } = value;
      if (isEmptyBranch(consequent, at)) return isNativeObserver(alternate, at);
      return isEmptyBranch(alternate, at) && isNativeObserver(consequent, at);
    }
    if (value.type !== "NewExpression") return false;
    const constructor = runtimeExpression(value.callee);
    return (
      constructor.type === "Identifier" &&
      constructor.name === "ResizeObserver" &&
      bindingOf("ResizeObserver", at) === undefined
    );
  }
  function isObserverReceiver(receiver: ESTree.Expression, at: Scope) {
    const value = runtimeExpression(receiver);
    if (value.type !== "Identifier") return isNativeObserver(value, at);
    const binding = bindingOf(value.name, at);
    return !!binding && isNativeObserver(binding.init, binding.scope);
  }

  const ignored: ESTree.Span[] = [];
  for (const {
    call: {
      callee,
      arguments: [, argument],
    },
    scope,
  } of calls) {
    if (
      callee.type !== "MemberExpression" ||
      callee.computed ||
      callee.object.type === "Super" ||
      callee.property.type !== "Identifier" ||
      callee.property.name !== "observe" ||
      !argument ||
      argument.type === "SpreadElement" ||
      !isObserverReceiver(callee.object, scope)
    )
      continue;
    const options = runtimeExpression(argument);
    if (options.type !== "ObjectExpression") continue;
    for (const option of options.properties) {
      if (
        option.type !== "Property" ||
        option.computed ||
        !(
          (option.key.type === "Identifier" && option.key.name === "box") ||
          (option.key.type === "Literal" && option.key.value === "box")
        )
      )
        continue;
      const value = runtimeExpression(option.value);
      if (
        (value.type === "Literal" && value.value === "border-box") ||
        (value.type === "TemplateLiteral" &&
          value.expressions.length === 0 &&
          value.quasis[0]?.value.cooked === "border-box")
      )
        ignored.push(value);
    }
  }

  for (const { start, end } of ignored.sort((a, b) => b.start - a.start)) {
    source = source.slice(0, start) + source.slice(end);
  }
  return source;
}

async function missingSharedColors(
  sources: { path: string; source: string }[],
  surfaces: ColorSurface[],
) {
  const localTokens = new Set<string>();
  const named = new Map<string, { token: string; path: string }>();
  const variables = new Map<string, string>();
  const paletteTokens = new Set(
    surfaces.flatMap(({ palettes }) => palettes.flatMap(({ palette }) => Object.keys(palette))),
  );

  for (const { path, source } of sources) {
    for (const [, token] of source.matchAll(/(--[\w-]+)["']?\s*:/g)) localTokens.add(token);
    const utilitySource = withoutResizeObserverBoxOptions(path, source);
    for (const [, utility, name] of utilitySource.matchAll(namedColorUtilities)) {
      // These literals are a live event type and the empty-state copy, respectively.
      if (
        (utility === "text-delta" && path.endsWith("use-session-live.ts")) ||
        (utility === "to-dos" && path.endsWith("user-todo-copy.ts"))
      )
        continue;
      named.set(utility, { token: `--color-${name}`, path });
    }
    for (const [, token] of source.matchAll(variable)) {
      if (token.startsWith("--color-") || paletteTokens.has(token)) variables.set(token, path);
    }
    for (const [, token] of source.matchAll(shorthandColorUtilities)) variables.set(token, path);
    const colorValues = [
      ...source.matchAll(arbitraryColorUtilities),
      ...source.matchAll(
        /(?:^|[;{}\n])\s*(?:color|background(?:-color)?|border-color|outline-color|fill|stroke|box-shadow)\s*:\s*((?:var|color-mix)\([^;{}]+)/g,
      ),
    ];
    for (const [, value] of colorValues) {
      // A font size can also be written as text-[var(...)]. The color forms below
      // are the ones used by the shared components.
      if (!/^(?:color:)?(?:var|color-mix)\(/.test(value)) continue;
      for (const [, token] of value.matchAll(variable)) {
        // The desktop agent-filter element supplies this value only on its own edge.
        if (token === "--agent-filter-fade-surface" && path.endsWith("material-accessibility.css"))
          continue;
        variables.set(token, path);
      }
    }
  }

  // Let Tailwind exempt built-in utilities such as text-sm and border-dashed.
  // Candidates here are bare utility names, so their generated selectors need no escaping.
  const defaults = await compile(`${tailwindDefaults}\n@tailwind utilities;`);
  const defaultsCss = defaults.build([...named.keys()]);
  const builtinUtilities = new Set(
    [...defaultsCss.matchAll(/(?:^|\n)\s*(?::where\()?\.([a-z][a-z0-9-]*)\b/g)].map(
      (match) => match[1],
    ),
  );
  const issues = new Set<string>();
  for (const { name, theme, palettes } of surfaces) {
    const checkPalette = (token: string, path: string) => {
      for (const { name, palette } of palettes) {
        if (!Object.hasOwn(palette, token))
          issues.add(`${name} is missing ${token} used in ${path}`);
      }
    };
    const check = (token: string, path: string) => {
      if (token.startsWith("--color-")) {
        const mapping = theme[token];
        if (mapping) {
          for (const [, backing] of mapping.matchAll(variable)) checkPalette(backing, path);
        } else if (!Object.hasOwn(builtinColors, token)) {
          issues.add(`${name} @theme is missing ${token} used in ${path}`);
        }
      } else if (paletteTokens.has(token) || !localTokens.has(token)) {
        checkPalette(token, path);
      }
    };

    for (const [utility, { token, path }] of named) {
      if (!builtinUtilities.has(utility) || Object.hasOwn(theme, token)) check(token, path);
    }
    for (const [token, path] of variables) check(token, path);
  }
  return [...issues];
}

it("defines shared component color tokens in every desktop and Web palette", async () => {
  const sources = [
    ...rendererSources("../../../../packages/session-ui/src/"),
    ...rendererSources("../../../../packages/ui/src/"),
  ];
  expect(
    await missingSharedColors(sources, [
      {
        name: "desktop",
        theme: colorTheme(`${desktopTokensCss}\n${desktopCss}`),
        palettes: desktopPalettes,
      },
      { name: "web", theme: colorTheme(webCss), palettes: webPalettes },
    ]),
  ).toEqual([]);
});

it("requires a separate Tailwind color mapping on each surface", async () => {
  const css = "@theme inline { --color-destructive-text: var(--destructive-text); }";
  const palette = { "--destructive-text": "#aa0000" };
  const sources = [
    {
      path: "button.tsx",
      source:
        'className="hover:!text-destructive-text/80 border-dashed divide-y text-sm bg-zinc-900 bg-transparent"',
    },
  ];
  const desktop = {
    name: "desktop",
    theme: colorTheme(css),
    palettes: [{ name: "desktop/light", palette }],
  };
  const web = { name: "web", theme: colorTheme(css), palettes: [{ name: "web/light", palette }] };
  expect(await missingSharedColors(sources, [desktop, web])).toEqual([]);
  expect(await missingSharedColors(sources, [desktop, { ...web, theme: colorTheme("") }])).toEqual([
    "web @theme is missing --color-destructive-text used in button.tsx",
  ]);
  expect(
    await missingSharedColors(
      [{ path: "panel.tsx", source: 'className="md:border-l-popover/80"' }],
      [desktop, web],
    ),
  ).toEqual([
    "desktop @theme is missing --color-popover used in panel.tsx",
    "web @theme is missing --color-popover used in panel.tsx",
  ]);
});

const resizeObservation = `
  const resize = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncLayout) : null;
  resize?.observe(content, { box: "border-box" });
`;

it.each([
  resizeObservation,
  'const resize: ResizeObserver = new ResizeObserver(syncLayout); resize.observe(content, { box: "border-box" });',
  [
    "function mount() {",
    resizeObservation,
    "}",
    "function measure() {",
    resizeObservation,
    "}",
  ].join("\n"),
  'new ResizeObserver(syncLayout).observe(content, { "box": "border-box" });',
  "const other = new ResizeObserver(syncLayout); other.observe(content, { box: `border-box` });",
  'const start = () => resize.observe(content, { box: "border-box" }); const resize = new ResizeObserver(syncLayout); start();',
  resizeObservation + "function other(ResizeObserver: typeof LocalClass) {}",
])("ignores the box option of a ResizeObserver in %s", async (source) => {
  const surfaces = ["desktop", "web"].map((name) => ({ name, theme: {}, palettes: [] }));
  expect(await missingSharedColors([{ path: "reader.tsx", source }], surfaces)).toEqual([]);
});

it.each([
  '<div className="border-box" />',
  'const styles = { box: "border-box" }; <div className={styles.box} />;',
  'const observer = makeClassObserver(); observer.observe(content, { box: "border-box" });',
  'function render(resize: ClassObserver) { resize.observe(content, { box: "border-box" }); }',
  'const target = active ? new ResizeObserver(fn) : makeObserver(); target.observe(content, { box: "border-box" });',
  'const target = active ? makeObserver() as ResizeObserver : new ResizeObserver(fn); target.observe(content, { box: "border-box" });',
  'function render(undefined: ClassObserver) { const target = active ? undefined : new ResizeObserver(fn); target.observe(content, { box: "border-box" }); }',
  '((active ? new ResizeObserver(fn) : (makeObserver() as ResizeObserver)) satisfies ResizeObserver)?.observe(content, { box: "border-box" });',
  'function render(undefined: ClassObserver) { ((active ? undefined : new ResizeObserver(fn)) satisfies ResizeObserver | undefined)?.observe(content, { box: "border-box" }); }',
  `function render() {
    class ResizeObserver {
      observe(_: Element, styles: { box: string }) {
        return <div className={styles.box} />;
      }
    }
    new ResizeObserver().observe(content, { "box": "border-box" });
  }`,
  `function render() {
    class ResizeObserver {
      observe(_: Element, styles: { box: string }) {
        return <div className={styles.box} />;
      }
    }
    const observer = new ResizeObserver();
    observer.observe(content, { "box": "border-box" });
  }`,
  'function render({ ResizeObserver }: Bindings) { const local = new ResizeObserver(); local.observe(content, { box: "border-box" }); }',
  'function render() { if (bound) { var resize = makeClassObserver(); } resize.observe(content, { box: "border-box" }); }',
])("reports a real border color candidate beside observer options: %s", async (style) => {
  const surfaces = ["desktop", "web"].map((name) => ({ name, theme: {}, palettes: [] }));
  expect(
    await missingSharedColors(
      [{ path: "reader.tsx", source: resizeObservation + style }],
      surfaces,
    ),
  ).toEqual([
    "desktop @theme is missing --color-box used in reader.tsx",
    "web @theme is missing --color-box used in reader.tsx",
  ]);
});

it.each([
  [
    "native constructor in the second branch, as in windowed-session-rows",
    'const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule); resize?.observe(scroll, { box: "border-box" });',
  ],
  [
    "null in the first branch",
    'const resize = unavailable ? null : new ResizeObserver(schedule); resize?.observe(scroll, { box: "border-box" });',
  ],
  [
    "satisfies around a parenthesized conditional initializer",
    'const resize = (typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule)) satisfies ResizeObserver | undefined; resize?.observe(scroll, { box: "border-box" });',
  ],
  [
    "satisfies around a directly observed conditional receiver",
    '((unavailable ? (null) : new ResizeObserver(schedule)) satisfies ResizeObserver | null)?.observe(scroll, { box: "border-box" });',
  ],
  [
    "satisfies around the options",
    'new ResizeObserver(schedule).observe(scroll, { box: "border-box" } satisfies ResizeObserverOptions);',
  ],
  [
    "as const around the box value",
    'new ResizeObserver(schedule).observe(scroll, { box: "border-box" as const });',
  ],
] as const)("ignores native observer options with %s", async (_label, source) => {
  const surfaces = ["desktop", "web"].map((name) => ({ name, theme: {}, palettes: [] }));
  expect(await missingSharedColors([{ path: "reader.tsx", source }], surfaces)).toEqual([]);
});

it("resolves an observer in a switch discriminant outside the shared case scope", async () => {
  const surfaces = ["desktop", "web"].map((name) => ({ name, theme: {}, palettes: [] }));
  const source = (outerBox: string) => `
    const ro = {
      observe(_target: Element, styles: { box: string }) {
        return <div className={styles.box} />;
      },
    };
    export function render(content: Element) {
      const items = [];
      switch (items.push(ro.observe(content, { "box": "${outerBox}" }))) {
        case 1:
          const ro = new ResizeObserver(() => {});
          ro.observe(content, { box: "border-box" });
          break;
      }
      return items;
    }
  `;
  expect
    .soft(
      await missingSharedColors([{ path: "reader.tsx", source: source("border-box") }], surfaces),
    )
    .toEqual([
      "desktop @theme is missing --color-box used in reader.tsx",
      "web @theme is missing --color-box used in reader.tsx",
    ]);
  expect(
    await missingSharedColors([{ path: "reader.tsx", source: source("regular") }], surfaces),
  ).toEqual([]);
});

it("reports a quoted class option passed to a module-local ResizeObserver", async () => {
  const source = `export {};
    class ResizeObserver {
      observe(_: Element, styles: { box: string }) {
        return <div className={styles.box} />;
      }
    }
    const observer = new ResizeObserver();
    observer.observe(document.body, { "box": "border-box" });
  `;
  const surfaces = ["desktop", "web"].map((name) => ({ name, theme: {}, palettes: [] }));
  expect(await missingSharedColors([{ path: "reader.tsx", source }], surfaces)).toEqual([
    "desktop @theme is missing --color-box used in reader.tsx",
    "web @theme is missing --color-box used in reader.tsx",
  ]);
});

it("checks parentheses shorthand and direct references to Tailwind color variables", async () => {
  const sources = [
    {
      path: "panel.tsx",
      source:
        'className="dark:bg-(--sidebar-accent)/80 text-(color:--custom-color) bg-[var(--color-sidebar-accent)] w-(--anchor-width)"',
    },
  ];
  const desktop = {
    name: "desktop",
    theme: { "--color-sidebar-accent": "var(--sidebar-accent)" },
    palettes: [{ name: "desktop/light", palette: { "--sidebar-accent": "#101010" } }],
  };
  expect(
    await missingSharedColors(sources, [
      desktop,
      { name: "web", theme: {}, palettes: [{ name: "web/light", palette: {} }] },
    ]),
  ).toEqual([
    "desktop/light is missing --custom-color used in panel.tsx",
    "web @theme is missing --color-sidebar-accent used in panel.tsx",
    "web/light is missing --sidebar-accent used in panel.tsx",
    "web/light is missing --custom-color used in panel.tsx",
  ]);
});

function mix(first: Color, second: Color, amount: number): Color {
  const alpha = first[3] * amount + second[3] * (1 - amount);
  return [
    ...[0, 1, 2].map((channel) =>
      alpha
        ? (first[channel] * first[3] * amount + second[channel] * second[3] * (1 - amount)) / alpha
        : 0,
    ),
    alpha,
  ] as Color;
}

function color(value: string, palette: Palette): Color {
  if (value === "transparent") return [0, 0, 0, 0];
  if (value === "white") return [1, 1, 1, 1];
  if (value === "black") return [0, 0, 0, 1];
  const variable = /^var\((--[\w-]+)\)$/.exec(value);
  if (variable) {
    if (!palette[variable[1]]) throw new Error(`Missing ${variable[1]}`);
    return color(palette[variable[1]], palette);
  }
  if (/^#[a-f\d]{6}$/i.test(value)) {
    return [1, 3, 5]
      .map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16) / 255)
      .concat(1) as Color;
  }
  const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(value);
  if (rgba) {
    return [
      Number(rgba[1]) / 255,
      Number(rgba[2]) / 255,
      Number(rgba[3]) / 255,
      rgba[4] === undefined ? 1 : Number(rgba[4]),
    ] as Color;
  }
  const blend = /^color-mix\(in srgb, (.+) (\d+)%, (.+)\)$/.exec(value);
  if (blend) return mix(color(blend[1], palette), color(blend[3], palette), Number(blend[2]) / 100);
  const oklch = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(value);
  if (!oklch) throw new Error(`Unsupported CSS color ${value}`);
  const [, lightness, chroma, hue] = oklch.map(Number);
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    ...[
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ].map((channel) =>
      Math.max(
        0,
        Math.min(1, channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055),
      ),
    ),
    1,
  ] as Color;
}

function over(foreground: Color, background: Color): Color {
  return [
    ...[0, 1, 2].map(
      (channel) => foreground[channel] * foreground[3] + background[channel] * (1 - foreground[3]),
    ),
    1,
  ] as Color;
}

function luminance(value: Color) {
  return [0.2126, 0.7152, 0.0722].reduce((result, weight, index) => {
    const channel = value[index];
    return (
      result + weight * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
    );
  }, 0);
}

function contrast(foreground: Color, background: Color) {
  const [low, high] = [luminance(over(foreground, background)), luminance(background)].sort(
    (a, b) => a - b,
  );
  return (high + 0.05) / (low + 0.05);
}

describe("D22 Tier 2 three-layer theme decoupling", () => {
  const LAYER1_NEUTRAL_TOKENS = [
    "--background",
    "--card",
    "--sidebar",
    "--muted",
    "--foreground",
    "--muted-foreground",
    "--border",
  ] as const;

  const LAYER2_SEMANTIC_TOKENS = [
    "--status-running",
    "--status-running-soft",
    "--status-running-text",
    "--status-waiting",
    "--status-waiting-soft",
    "--status-waiting-text",
    "--status-failed",
    "--status-failed-soft",
    "--status-failed-text",
    "--status-completed",
    "--status-completed-soft",
    "--status-completed-text",
    "--destructive",
    "--destructive-foreground",
    "--destructive-text",
    "--destructive-icon",
  ] as const;

  const ALLOWED_ACCENT_OVERRIDE_KEYS = new Set([
    "--primary",
    "--primary-foreground",
    "--primary-text",
    "--primary-hover",
    "--primary-hover-strong",
    "--primary-selected-bg",
    "--accent",
    "--accent-foreground",
    "--ring",
    "--sidebar-primary",
    "--sidebar-primary-foreground",
    "--sidebar-accent",
    "--sidebar-accent-foreground",
    "--sidebar-ring",
    "--activity-icon",
    "--composer-action-color",
  ]);

  it.each(["light", "dark"] as const)(
    "locks neutral surfaces and 4-state semantic colors across Desktop and Web in %s mode",
    (mode) => {
      const desktopMode = desktopPalettes.filter((entry) => entry.mode === mode);
      const webMode = webPalettes.filter((entry) => entry.mode === mode);
      const desktopRef = desktopMode[0]!.palette;
      const webRef = webMode[0]!.palette;

      expect(desktopRef["--background"]).toBe(mode === "light" ? "#f7f8fa" : "#111215");
      expect(desktopRef["--card"]).toBe(mode === "light" ? "#ffffff" : "#191b20");
      expect(desktopRef["--sidebar"]).toBe(mode === "light" ? "#f2f4f7" : "#15171b");
      expect(desktopRef["--secondary"]).toBe(mode === "light" ? "#f1f2f5" : "#22252c");
      expect(webRef["--background"]).toBe(desktopRef["--background"]);
      expect(webRef["--card"]).toBe(desktopRef["--card"]);
      expect(webRef["--sidebar"]).toBe(desktopRef["--sidebar"]);

      for (const token of [...LAYER1_NEUTRAL_TOKENS, ...LAYER2_SEMANTIC_TOKENS]) {
        expect(desktopRef[token], `desktop ${token}`).toBeDefined();
        expect(webRef[token], `web ${token}`).toBeDefined();
        const refDesktopColor = color(desktopRef[token], desktopRef);
        const refWebColor = color(webRef[token], webRef);
        expect(refWebColor, `web matches desktop ${token}`).toEqual(refDesktopColor);

        for (const entry of desktopMode) {
          expect(color(entry.palette[token], entry.palette), `${entry.name} ${token}`).toEqual(
            refDesktopColor,
          );
        }
        for (const entry of webMode) {
          expect(color(entry.palette[token], entry.palette), `${entry.name} ${token}`).toEqual(
            refWebColor,
          );
        }
      }
    },
  );

  it("keeps --status-running decoupled from neutral --primary on Desktop and Web", () => {
    for (const mode of ["light", "dark"] as const) {
      const desktopNeutral = resolveDesktopPalette("minimal-neutral", mode);
      const webNeutral = resolveWebPalette("neutral", mode);
      expect(color(desktopNeutral["--status-running"], desktopNeutral)).not.toEqual(
        color(desktopNeutral["--primary"], desktopNeutral),
      );
      expect(color(webNeutral["--status-running"], webNeutral)).not.toEqual(
        color(webNeutral["--primary"], webNeutral),
      );
      expect(desktopNeutral["--blue"]).toBe("var(--status-running)");
    }
  });

  it("limits accent theme CSS blocks strictly to derived accent variables (no background/destructive overrides)", () => {
    for (const block of desktopBlocks) {
      if (block.media) continue;
      if (!block.selector.includes("data-accent-theme")) continue;
      for (const key of Object.keys(block.values)) {
        expect(
          ALLOWED_ACCENT_OVERRIDE_KEYS.has(key),
          `Desktop accent block "${block.selector}" must not override ${key}`,
        ).toBe(true);
      }
    }
    for (const block of webBlocks) {
      if (block.media) continue;
      if (!block.selector.includes("data-accent=")) continue;
      for (const key of Object.keys(block.values)) {
        expect(
          ALLOWED_ACCENT_OVERRIDE_KEYS.has(key),
          `Web accent block "${block.selector}" must not override ${key}`,
        ).toBe(true);
      }
    }
  });

  it("keeps Desktop default (without data-accent-theme) anchored on Graphite Neutral", () => {
    for (const mode of ["light", "dark"] as const) {
      const neutral = resolveDesktopPalette("minimal-neutral", mode);
      const defaultMode = collectMatching(desktopBlocks, (b) =>
        selectorList(b.selector).some(
          (sel) => !sel.includes("data-accent-theme") && sel.includes(`data-theme="${mode}"`),
        ),
      );
      const baseRoot = collectMatching(desktopBlocks, (b) =>
        selectorList(b.selector).includes(":root"),
      );
      const defaults = { ...baseRoot, ...defaultMode };
      expect(color(defaults["--primary"], defaults)).toEqual(color(neutral["--primary"], neutral));
      expect(color(defaults["--accent"], defaults)).toEqual(color(neutral["--accent"], neutral));
    }
  });
});

describe("inline queue control bay", () => {
  const css = readFileSync(
    new URL(
      "../../../../packages/session-ui/src/conversation/sessions/inline-send-queue.css",
      import.meta.url,
    ),
    "utf8",
  );
  const [regular, enhanced] = css.split("@media (prefers-contrast: more) {");
  const regularRules = parseTopLevelBlocks(regular);
  const enhancedRules = parseTopLevelBlocks(enhanced);

  it.each([
    ["light", ".inline-send-queue", "#9ca3af", "#64748b"],
    ["dark", ':where(.dark, [data-theme="dark"]) .inline-send-queue', "#64748b", "#7c8a9e"],
  ])("distinguishes disabled controls in enhanced %s contrast", (_, selector, normal, high) => {
    const normalColors = regularRules.find((entry) => entry.selector === selector)!.values;
    const highColors = enhancedRules.find((entry) => entry.selector === selector)!.values;
    expect(normalColors["--queue-disabled"]).toBe(normal);
    expect(highColors["--queue-disabled"]).toBe(high);
    expect(rule(regular, ".inline-queue-control > button:disabled").color).toBe(
      "var(--queue-disabled)",
    );
    const disabled = color(highColors["--queue-disabled"], {});
    const enabled = color(highColors["--queue-action"], {});
    expect(contrast(disabled, enabled)).toBeGreaterThanOrEqual(3);
  });
});

describe("composer primary action resume and guard contrast (P31 / U313)", () => {
  const css = readFileSync(
    new URL("../../../../packages/session-ui/src/session-composer-input.css", import.meta.url),
    "utf8",
  );
  function parsePlainBlocks(
    source: string,
    media?: string,
  ): Array<{ selector: string; values: Record<string, string>; media?: string }> {
    const clean = stripComments(source);
    const result: Array<{ selector: string; values: Record<string, string>; media?: string }> = [];
    let i = 0;
    while (i < clean.length) {
      while (i < clean.length && /\s/.test(clean[i]!)) i++;
      if (i >= clean.length) break;
      const headerStart = i;
      while (i < clean.length && clean[i] !== "{" && clean[i] !== ";") i++;
      if (i >= clean.length) break;
      if (clean[i] === ";") {
        i++;
        continue;
      }
      const header = clean
        .slice(headerStart, i)
        .trim()
        .replace(/\s+/g, " ")
        .replace(/\(\s+/g, "(")
        .replace(/\s+\)/g, ")");
      let depth = 1;
      const bodyStart = ++i;
      while (i < clean.length && depth > 0) {
        if (clean[i] === "{") depth++;
        else if (clean[i] === "}") depth--;
        i++;
      }
      const body = clean.slice(bodyStart, i - 1);
      if (header.startsWith("@media")) {
        result.push(...parsePlainBlocks(body, header.slice("@media".length).trim()));
      } else if (!header.startsWith("@")) {
        const values = Object.fromEntries(
          [...body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]),
        );
        result.push({ selector: header, values, media });
      }
    }
    return result;
  }
  const allBlocks = parsePlainBlocks(css);
  const findRule = (selector: string, media?: string) => {
    const matches = allBlocks.filter(
      (entry) => entry.selector === selector && entry.media === media,
    );
    const last = matches.at(-1);
    if (!last) throw new Error(`Missing rule ${selector} (media=${media ?? "none"})`);
    return last.values;
  };

  it("defines solid light/dark amber ready, cooling, high-contrast AAA, and disabled tokens meeting Spec §5 contrast", () => {
    const lightReady = findRule('[data-slot="composer-primary-action"][data-kind="resume"]');
    const darkReady = findRule(
      ':where(.dark, [data-theme="dark"]) [data-slot="composer-primary-action"][data-kind="resume"]',
    );
    expect(
      contrast(color(lightReady.color, {}), color(lightReady["--action-background"], {})),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(color(darkReady.color, {}), color(darkReady["--action-background"], {})),
    ).toBeGreaterThanOrEqual(7);

    const lightCooling = findRule(
      '[data-slot="composer-primary-action"][data-kind="resume"][data-guard="cooling"]',
    );
    const darkCooling = findRule(
      ':where(.dark, [data-theme="dark"]) [data-slot="composer-primary-action"][data-kind="resume"][data-guard="cooling"]',
    );
    expect(lightCooling.opacity).toBe("1");
    expect(darkCooling.opacity).toBe("1");
    expect(lightCooling.cursor).toBe("default");
    expect(darkCooling.cursor).toBe("default");
    expect(
      contrast(color(lightCooling.color, {}), color(lightCooling["--action-background"], {})),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(color(darkCooling.color, {}), color(darkCooling["--action-background"], {})),
    ).toBeGreaterThanOrEqual(4.5);

    const hcMedia = "(prefers-contrast: more)";
    const hcLightReady = findRule(
      '[data-slot="composer-primary-action"][data-kind="resume"]',
      hcMedia,
    );
    const hcDarkReady = findRule(
      ':where(.dark, [data-theme="dark"]) [data-slot="composer-primary-action"][data-kind="resume"]',
      hcMedia,
    );
    expect(
      contrast(color(hcLightReady.color, {}), color(hcLightReady["--action-background"], {})),
    ).toBeGreaterThanOrEqual(7);
    expect(
      contrast(color(hcDarkReady.color, {}), color(hcDarkReady["--action-background"], {})),
    ).toBeGreaterThanOrEqual(7);

    const hcLightCooling = findRule(
      '[data-slot="composer-primary-action"][data-kind="resume"][data-guard="cooling"]',
      hcMedia,
    );
    const hcDarkCooling = findRule(
      ':where(.dark, [data-theme="dark"]) [data-slot="composer-primary-action"][data-kind="resume"][data-guard="cooling"]',
      hcMedia,
    );
    expect(
      contrast(color(hcLightCooling.color, {}), color(hcLightCooling["--action-background"], {})),
    ).toBeGreaterThanOrEqual(7);
    expect(
      contrast(color(hcDarkCooling.color, {}), color(hcDarkCooling["--action-background"], {})),
    ).toBeGreaterThanOrEqual(7);

    const disabledLight = findRule(
      '[data-slot="composer-primary-action"]:disabled:not([data-guard="cooling"]):not([aria-busy="true"])',
    );
    const disabledDark = findRule(
      ':where(.dark, [data-theme="dark"]) [data-slot="composer-primary-action"]:disabled:not([data-guard="cooling"]):not([aria-busy="true"])',
    );
    expect(disabledLight.opacity).toBe("1");
    expect(disabledDark.opacity).toBe("1");

    expect(
      findRule('[data-slot="composer-resume-guard-ring"]', "(prefers-reduced-motion: reduce)")
        .display,
    ).toBe("none");
  });

  it("defines four-state queue-add and steer action tokens meeting light/dark AA and high-contrast AAA contrast", () => {
    for (const mode of ["queue-add", "steer"] as const) {
      const light = findRule(
        `[data-slot="composer-primary-action"][data-send-mode="${mode}"]:enabled`,
      );
      const dark = findRule(
        `:where(.dark, [data-theme="dark"]) [data-slot="composer-primary-action"][data-send-mode="${mode}"]:enabled`,
      );
      expect(
        contrast(color(light.color, {}), color(light["--action-background"], {})),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrast(color(dark.color, {}), color(dark["--action-background"], {})),
      ).toBeGreaterThanOrEqual(7);

      const hcMedia = "(prefers-contrast: more)";
      const hcLight = findRule(
        `[data-slot="composer-primary-action"][data-send-mode="${mode}"]:enabled`,
        hcMedia,
      );
      const hcDark = findRule(
        `:where(.dark, [data-theme="dark"]) [data-slot="composer-primary-action"][data-send-mode="${mode}"]:enabled`,
        hcMedia,
      );
      expect(
        contrast(color(hcLight.color, {}), color(hcLight["--action-background"], {})),
      ).toBeGreaterThanOrEqual(7);
      expect(
        contrast(color(hcDark.color, {}), color(hcDark["--action-background"], {})),
      ).toBeGreaterThanOrEqual(7);
    }

    expect(
      findRule('[data-slot="composer-send-state"]', "(prefers-reduced-motion: reduce)").transition,
    ).toBe("none");
    expect(
      findRule(
        '[data-slot="composer-send-state-dot"][data-pulse]',
        "(prefers-reduced-motion: reduce)",
      ).animation,
    ).toBe("none");
  });
});

const codeBlockCss = readFileSync(
  new URL("../../../../packages/session-ui/src/code-block.css", import.meta.url),
  "utf8",
);
const lightCode = rule(codeBlockCss, ".session-code-block");
const darkCode = {
  ...lightCode,
  ...parseTopLevelBlocks(codeBlockCss).find(
    ({ selector }) => selector === ':where(.dark, [data-theme="dark"]) .session-code-block',
  )?.values,
};

function selectionPalettes<A extends string>(
  accents: readonly A[],
  resolve: (accent: A, mode: "light" | "dark", media?: string) => Palette,
) {
  return accents.flatMap((accent) =>
    (["light", "dark"] as const).map((mode) => ({
      name: `${accent}/${mode}`,
      mode,
      variants: [resolve(accent, mode), resolve(accent, mode, "(prefers-contrast: more)")],
    })),
  );
}

describe.each([
  {
    surface: "desktop",
    css: desktopTokensCss,
    palettes: selectionPalettes(DESKTOP_ACCENTS, resolveDesktopPalette),
  },
  { surface: "web", css: webCss, palettes: selectionPalettes(WEB_ACCENTS, resolveWebPalette) },
])("$surface native text selection", ({ css, palettes }) => {
  const selection = rule(css, "::selection");
  it("retains the originating text color", () => {
    expect(selection.color).toBe("inherit");
  });

  it.each(palettes)("$name retains AA contrast for selected text", ({ mode, variants }) => {
    for (const colors of variants) {
      const fill = color(selection["background-color"], colors);
      const background = over(fill, color(colors["--background"], colors));
      for (const token of [
        "--foreground",
        "--muted-foreground",
        "--accent-foreground",
        "--destructive-text",
        "--status-running-text",
        "--status-waiting-text",
        "--status-failed-text",
        "--status-completed-text",
      ]) {
        expect(contrast(color(colors[token], colors), background), token).toBeGreaterThanOrEqual(
          4.5,
        );
      }
      for (const [token, value] of Object.entries(mode === "dark" ? darkCode : lightCode)) {
        if (token.startsWith("--syntax-"))
          expect(contrast(color(value, colors), background), token).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

for (const { name, palette } of [...desktopPalettes, ...webPalettes]) {
  describe(name, () => {
    const get = (token: string) => color(palette[token], palette);
    const surfaces = ["--background", "--card", "--muted", "--sidebar"];
    if (palette["--secondary"]) surfaces.push("--secondary");
    if (palette["--popover"]) surfaces.push("--popover");

    for (const surface of surfaces) {
      it(`keeps readable text (>= 4.5:1) and controls (>= 3:1) on ${surface}`, () => {
        const background = get(surface);
        const check = (foreground: string, base: Color, min = 4.5) => {
          expect(
            contrast(get(foreground), base),
            `${foreground} on ${surface}`,
          ).toBeGreaterThanOrEqual(min);
        };
        check("--foreground", background);
        check("--primary-text", background);
        check("--primary-text", over(mix(get("--primary"), [0, 0, 0, 0], 0.1), background));
        check("--muted-foreground", background);
        check("--tab-inactive-foreground", background);
        check("--destructive-text", background);
        check("--destructive-text", over(mix(get("--destructive"), [0, 0, 0, 0], 0.1), background));
        check("--destructive-text", over(get("--destructive-soft-hover"), background));
        check("--primary-foreground", get("--primary"));
        check("--primary-foreground", over(get("--primary-hover"), background));
        check("--primary-foreground", over(get("--primary-hover-strong"), background));
        check("--destructive-foreground", get("--destructive"));
        check("--destructive-foreground", over(get("--destructive-hover"), background));
        if (palette["--destructive-badge-bg"]) {
          check("--destructive-badge-foreground", over(get("--destructive-badge-bg"), background));
        }
        if (palette["--destructive-control-bg"]) {
          check(
            "--destructive-control-foreground",
            over(get("--destructive-control-bg"), background),
          );
          check(
            "--destructive-control-foreground",
            over(get("--destructive-control-hover"), background),
          );
        }
        // U273: interactive control & focus ring contrast >= 3.0:1
        check("--primary", background, 3);
        check("--ring", background, 3);
      });
    }

    it("keeps locked 4-state status tokens compliant (>= 3:1 icon, >= 4.5:1 soft badge text)", () => {
      for (const surface of ["--background", "--card"] as const) {
        const base = get(surface);
        for (const [iconToken, softToken, textToken] of [
          ["--status-running", "--status-running-soft", "--status-running-text"],
          ["--status-waiting", "--status-waiting-soft", "--status-waiting-text"],
          ["--status-failed", "--status-failed-soft", "--status-failed-text"],
          ["--status-completed", "--status-completed-soft", "--status-completed-text"],
        ] as const) {
          expect(
            contrast(get(iconToken), base),
            `${iconToken} on ${surface}`,
          ).toBeGreaterThanOrEqual(3);
          expect(
            contrast(get(textToken), over(get(softToken), base)),
            `${textToken} on ${softToken} over ${surface}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    });

    it("keeps selected controls readable", () => {
      const desktopSelection = name.startsWith("desktop/");
      const background = get(desktopSelection ? "--primary-selected-bg" : "--accent");
      expect(
        contrast(get(desktopSelection ? "--primary-text" : "--accent-foreground"), background),
      ).toBeGreaterThanOrEqual(4.5);
      expect(contrast(get("--accent-foreground"), get("--accent"))).toBeGreaterThanOrEqual(4.5);
      if (palette["--sidebar-accent"]) {
        expect(
          contrast(get("--sidebar-accent-foreground"), get("--sidebar-accent")),
        ).toBeGreaterThanOrEqual(4.5);
      }
    });
  });
}

describe("U273 reduced-transparency and increased-contrast solid surfaces", () => {
  const MEDIA_MODES = [
    "(prefers-reduced-transparency: reduce)",
    "(prefers-contrast: more)",
  ] as const;

  const SOLID_SURFACE_TOKENS = [
    "--background",
    "--card",
    "--sidebar",
    "--muted",
    "--accent",
    "--status-running-soft",
    "--status-waiting-soft",
    "--status-failed-soft",
    "--status-completed-soft",
  ] as const;

  for (const media of MEDIA_MODES) {
    describe(media, () => {
      for (const accent of DESKTOP_ACCENTS) {
        for (const mode of ["light", "dark"] as const) {
          it(`desktop/${accent}/${mode} uses solid surfaces and preserves U273 contrast`, () => {
            const palette = resolveDesktopPalette(accent, mode, media);
            const get = (token: string) => color(palette[token], palette);
            for (const token of [
              ...SOLID_SURFACE_TOKENS,
              "--destructive-soft",
              "--destructive-soft-hover",
              "--accent-soft",
            ]) {
              expect(get(token)[3], `${token} must be solid opaque`).toBe(1);
            }
            expect(contrast(get("--foreground"), get("--background"))).toBeGreaterThanOrEqual(4.5);
            expect(contrast(get("--muted-foreground"), get("--muted"))).toBeGreaterThanOrEqual(4.5);
            expect(
              contrast(get("--destructive-text"), get("--destructive-soft-hover")),
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrast(get("--status-running-text"), get("--status-running-soft")),
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrast(get("--status-waiting-text"), get("--status-waiting-soft")),
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrast(get("--status-failed-text"), get("--status-failed-soft")),
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrast(get("--status-completed-text"), get("--status-completed-soft")),
            ).toBeGreaterThanOrEqual(4.5);
            expect(contrast(get("--border"), get("--card"))).toBeGreaterThanOrEqual(3);
            expect(contrast(get("--primary"), get("--card"))).toBeGreaterThanOrEqual(3);
          });
        }
      }

      for (const accent of WEB_ACCENTS) {
        for (const mode of ["light", "dark"] as const) {
          it(`web/${accent}/${mode} uses solid surfaces and preserves U273 contrast`, () => {
            const palette = resolveWebPalette(accent, mode, media);
            const get = (token: string) => color(palette[token], palette);
            for (const token of SOLID_SURFACE_TOKENS) {
              expect(get(token)[3], `${token} must be solid opaque`).toBe(1);
            }
            expect(contrast(get("--foreground"), get("--background"))).toBeGreaterThanOrEqual(4.5);
            expect(contrast(get("--muted-foreground"), get("--muted"))).toBeGreaterThanOrEqual(4.5);
            expect(
              contrast(get("--status-running-text"), get("--status-running-soft")),
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrast(get("--status-waiting-text"), get("--status-waiting-soft")),
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrast(get("--status-failed-text"), get("--status-failed-soft")),
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrast(get("--status-completed-text"), get("--status-completed-soft")),
            ).toBeGreaterThanOrEqual(4.5);
            expect(contrast(get("--border"), get("--card"))).toBeGreaterThanOrEqual(3);
            expect(contrast(get("--primary"), get("--card"))).toBeGreaterThanOrEqual(3);
          });
        }
      }
    });
  }
});

const disabledActionCss = readFileSync(
  new URL("../../../../packages/session-ui/src/disabled-action.css", import.meta.url),
  "utf8",
);
const disabledAction = rule(disabledActionCss, "[data-session-disabled-action]");
const disabledSurface = rule(
  disabledActionCss,
  '[data-session-disabled-action]:not([aria-checked="true"]):not([aria-pressed="true"])',
);
const disabledMark = rule(disabledActionCss, "[data-session-disabled-action]::before");

describe.each([...desktopPalettes, ...webPalettes])("$name", ({ name, palette }) => {
  const get = (token: string) => color(palette[token], palette);

  it("separates disabled actions from enabled surfaces without fading the text", () => {
    const text = color(disabledAction.color, palette);
    const fill = color(disabledSurface["background-color"], palette);
    const mark = /^2px dashed (.+)$/.exec(disabledMark["border-inline-start"]);
    expect(mark).not.toBeNull();
    const ink = color(mark![1], palette);

    expect(disabledAction.opacity).toBe("1");
    expect(fill[3]).toBe(1);
    expect(ink[3]).toBe(1);
    expect(contrast(text, fill)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(ink, fill)).toBeGreaterThanOrEqual(3);
    const selected = over(
      mix(get("--primary"), [0, 0, 0, 0], name.endsWith("/dark") ? 0.12 : 0.055),
      get("--background"),
    );
    expect(contrast(text, selected)).toBeGreaterThanOrEqual(4.5);

    for (const surface of ["--background", "--sidebar", "--popover"]) {
      const enabledFill = get(palette[surface] ? surface : "--background");
      expect(contrast(ink, enabledFill), surface).toBeGreaterThanOrEqual(3);
    }
  });

  it("keeps plain attachment type labels readable on available and unavailable cards", () => {
    const muted = get("--muted");
    const available = over(mix(muted, [0, 0, 0, 0], 0.35), get("--background"));
    expect(contrast(get("--muted-foreground"), muted)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(get("--muted-foreground"), available)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("circular disabled icon buttons", () => {
  const [regularCss, enhancedCss = ""] = disabledActionCss.split(
    "@media (prefers-contrast: more) {",
  );
  const darkSelector = ".dark [data-session-disabled-icon]";

  it("uses a solid muted fill and faded icon without opacity or dashed marks", () => {
    const light = rule(regularCss, "[data-session-disabled-icon]");
    const dark = rule(regularCss, darkSelector);
    const enhancedLight = rule(enhancedCss, "[data-session-disabled-icon]");
    const enhancedDark = rule(enhancedCss, darkSelector);

    expect(light["background-color"]).toBe("var(--muted)");
    expect(light.opacity).toBe("1");
    expect(light.color).toBe("#9ca3af");
    expect(dark.color).toBe("#64748b");
    expect(enhancedLight.color).toBe("#64748b");
    expect(enhancedDark.color).toBe("#7c8a9e");
    expect(enhancedLight.outline).toMatch(/^1px solid /);
    expect(disabledActionCss).not.toMatch(/\[data-session-disabled-icon\][^{]*::before/);
    for (const values of [light, dark, enhancedLight, enhancedDark]) {
      expect(Object.values(values).join(" ")).not.toContain("dashed");
    }
  });

  it.each(webPalettes)(
    "$name stays within the disabled icon contrast bands",
    ({ name, palette }) => {
      const isDark = name.endsWith("/dark");
      const fill = color(
        rule(regularCss, "[data-session-disabled-icon]")["background-color"],
        palette,
      );
      const normalIcon = color(
        rule(regularCss, isDark ? darkSelector : "[data-session-disabled-icon]").color,
        palette,
      );
      const highContrastIcon = color(
        rule(enhancedCss, isDark ? darkSelector : "[data-session-disabled-icon]").color,
        palette,
      );

      expect(fill[3]).toBe(1);
      expect(normalIcon[3]).toBe(1);
      expect(highContrastIcon[3]).toBe(1);

      const normalRatio = contrast(normalIcon, fill);
      expect(normalRatio).toBeGreaterThanOrEqual(2.2);
      expect(normalRatio).toBeLessThanOrEqual(3.5);

      const highContrastRatio = contrast(highContrastIcon, fill);
      expect(highContrastRatio).toBeGreaterThanOrEqual(4.2);
      expect(highContrastRatio).toBeLessThanOrEqual(4.8);
    },
  );
});

describe.each(desktopPalettes)("$name achievement cards", ({ palette }) => {
  const get = (token: string) => color(palette[token], palette);
  const wall = over(mix(get("--muted"), [0, 0, 0, 0], 0.2), get("--card"));
  const unlocked = over(mix(get("--green"), [0, 0, 0, 0], 0.07), wall);
  const hoverForeground = get("--muted-accent-foreground");

  it("keeps metadata readable on locked and unlocked cards, including focus and hover", () => {
    for (const [state, foreground, background] of [
      ["locked/rest-or-focus", get("--muted-foreground"), get("--card")],
      ["unlocked/rest-or-focus", get("--muted-foreground"), unlocked],
      ["locked-or-unlocked/hover", hoverForeground, get("--accent")],
    ] as const) {
      expect(contrast(foreground, background), state).toBeGreaterThanOrEqual(4.5);
      expect(contrast(get("--foreground"), background), `${state} title`).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });

  it("keeps unlocked status text readable on its actual tinted and hovered surfaces", () => {
    expect(contrast(get("--green"), unlocked)).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(get("--achievement-status-hover-foreground"), get("--accent")),
    ).toBeGreaterThanOrEqual(4.5);
  });
});

it.each(desktopPalettes)("$name keeps active quota metadata readable", ({ palette }) => {
  const actual = color(palette["--quota-active-foreground"], palette);
  expect(contrast(actual, color(palette["--background"], palette))).toBeGreaterThanOrEqual(4.5);
});

it.each(desktopPalettes)("$name keeps home metric labels readable on hover", ({ palette }) => {
  const get = (token: string) => color(palette[token], palette);
  const summary = over(mix(get("--muted"), [0, 0, 0, 0], 0.55), get("--background"));
  const hover = over(mix(get("--primary"), [0, 0, 0, 0], 0.1), summary);
  expect(contrast(get("--muted-foreground"), summary)).toBeGreaterThanOrEqual(4.5);
  expect(contrast(get("--home-metric-hover-foreground"), hover)).toBeGreaterThanOrEqual(4.5);
});

// User messages put Markdown on --primary in --primary-foreground. The Markdown fills and colours
// for code, quotes and links suit page surfaces, so each user-message scope overrides them.
describe.each([
  {
    name: "Web transcript",
    css: webCss,
    palettes: webPalettes,
    scope: '[data-message-role="user"] .aui-markdown',
    plainCodeBlock: "pre:not(.session-code-block-content)",
  },
  {
    name: "desktop transcript",
    css: conversationCss,
    palettes: desktopPalettes,
    scope: '.agentkib-conversation [data-message-role="user"] .aui-markdown',
    plainCodeBlock: "pre:not(.session-code-block-content)",
  },
  {
    name: "desktop session list",
    css: desktopCss,
    palettes: desktopPalettes,
    scope: ".markdown-on-primary",
    plainCodeBlock: "pre",
  },
])("$name user messages", ({ css, palettes, scope, plainCodeBlock }) => {
  it.each(palettes)("$name keeps code, quotes and links readable", ({ palette }) => {
    const get = (token: string) => color(palette[token], palette);
    const bubble = over(get("--primary"), get("--background"));
    const resolve = (value: string) =>
      value === "inherit" ? get("--primary-foreground") : color(value, palette);
    for (const [element, property] of [
      [":not(pre) > code", "background-color"],
      [plainCodeBlock, "background-color"],
      ["blockquote", "color"],
      ["a", "color"],
    ]) {
      const values = rule(css, `${scope} ${element}`);
      expect(values[property], `${element} ${property}`).toBeDefined();
      const fill = values["background-color"]
        ? over(resolve(values["background-color"]), bubble)
        : bubble;
      expect(
        contrast(resolve(values.color ?? "inherit"), fill),
        `${scope} ${element}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});

function mediaBlocksContaining(css: string, token: string): string {
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < css.length) {
    const at = css.indexOf("@media", cursor);
    if (at === -1) break;
    const open = css.indexOf("{", at);
    if (open === -1) break;
    const prelude = css.slice(at, open);
    let depth = 0;
    let close = -1;
    for (let i = open; i < css.length; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}") {
        depth--;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close === -1) break;
    if (prelude.includes(token)) chunks.push(css.slice(open + 1, close));
    cursor = close + 1;
  }
  return chunks.join("\n");
}

function rulesMap(css: string) {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: match[1]
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split(",")
      .map((item) => item.trim().replace(/\s+/g, " "))
      .filter(Boolean),
    values: Object.fromEntries(
      [...match[2].matchAll(/([\w-]+):\s*([^;]+);/g)].map((item) => [item[1], item[2].trim()]),
    ),
  }));
}

function resolveSolidActionMenuColors(
  css: string,
  basePalette: Palette,
  menuSelectors: readonly string[],
  disabledSelectors: readonly string[],
): {
  enabledColor?: string;
  disabledColor: string;
  disabledOpacity?: string;
  palette: Palette;
} {
  const contrastCss = mediaBlocksContaining(css, "(prefers-contrast: more)");
  const entries = rulesMap(contrastCss);
  const palette: Palette = { ...basePalette };
  let enabledColor: string | undefined;
  let disabledColor: string | undefined;
  let disabledOpacity: string | undefined;

  for (const selector of menuSelectors) {
    for (const entry of entries) {
      if (!entry.selectors.includes(selector)) continue;
      for (const [key, value] of Object.entries(entry.values)) {
        if (key.startsWith("--")) palette[key] = value;
        if (key === "color") enabledColor = value;
      }
    }
  }
  for (const selector of disabledSelectors) {
    for (const entry of entries) {
      if (!entry.selectors.includes(selector)) continue;
      for (const [key, value] of Object.entries(entry.values)) {
        if (key.startsWith("--")) palette[key] = value;
        if (key === "color") disabledColor = value;
        if (key === "opacity") disabledOpacity = value;
      }
    }
  }
  if (!disabledColor) {
    throw new Error(
      `Missing high-contrast disabled menu color for ${disabledSelectors.join(" | ")}`,
    );
  }
  return { enabledColor, disabledColor, disabledOpacity, palette };
}

describe("solid action menu disabled items in high contrast", () => {
  const itemStates = [
    '[role="menuitem"][aria-disabled="true"]',
    '[role="menuitem"][data-disabled]',
  ] as const;

  it.each(desktopPalettes)(
    "$name strengthens enabled menu ink, keeps disabled ink in 4.2-4.8:1 against the actual menu surface, and separates both by >= 3:1",
    ({ name, palette }) => {
      const [, accent, mode] = name.split("/");
      const surface = color(palette["--popover"], palette);
      const menuSelectors = [
        "[data-solid-action-menu]",
        ...(mode === "dark"
          ? [
              ':root[data-theme="dark"] [data-solid-action-menu]',
              `:root[data-theme="dark"][data-accent-theme="${accent}"] [data-solid-action-menu]`,
            ]
          : [
              ':root[data-theme="light"] [data-solid-action-menu]',
              `:root[data-theme="light"][data-accent-theme="${accent}"] [data-solid-action-menu]`,
            ]),
      ];

      for (const itemState of itemStates) {
        const disabledSelectors = [
          `[data-solid-action-menu] ${itemState}`,
          ...(mode === "dark"
            ? [
                `:root[data-theme="dark"] [data-solid-action-menu] ${itemState}`,
                `:root[data-theme="dark"][data-accent-theme="${accent}"] [data-solid-action-menu] ${itemState}`,
              ]
            : [
                `:root[data-theme="light"] [data-solid-action-menu] ${itemState}`,
                `:root[data-theme="light"][data-accent-theme="${accent}"] [data-solid-action-menu] ${itemState}`,
              ]),
        ];
        const resolved = resolveSolidActionMenuColors(
          conversationCss,
          palette,
          menuSelectors,
          disabledSelectors,
        );
        expect(resolved.enabledColor, `${name} explicit high-contrast enabled ink`).toBeDefined();
        const enabled = color(resolved.enabledColor!, resolved.palette);
        expect(enabled[3], `${name} solid enabled ink`).toBe(1);
        expect(contrast(enabled, surface), `${name} enabled on popover`).toBeGreaterThanOrEqual(7);

        expect(resolved.disabledOpacity, `${name} ${itemState} opacity`).toBe("1");
        const ink = color(resolved.disabledColor, resolved.palette);
        expect(ink[3], `${name} ${itemState} solid ink`).toBe(1);

        const vsMenu = contrast(ink, surface);
        expect(vsMenu, `${name} ${itemState} vs menu`).toBeGreaterThanOrEqual(4.2);
        expect(vsMenu, `${name} ${itemState} vs menu`).toBeLessThanOrEqual(4.8);

        const vsEnabled = contrast(ink, enabled);
        expect(vsEnabled, `${name} ${itemState} vs enabled`).toBeGreaterThanOrEqual(3);
      }
    },
  );

  it.each(webPalettes)(
    "$name strengthens enabled menu ink, keeps disabled ink in 4.2-4.8:1 against the actual menu surface, and separates both by >= 3:1",
    ({ name, palette }) => {
      const mode = name.endsWith("/dark") ? "dark" : "light";
      const surface = color(palette["--popover"], palette);
      const menuSelectors = [
        "[data-solid-action-menu]",
        ...(mode === "dark" ? [".dark [data-solid-action-menu]"] : []),
      ];

      for (const itemState of itemStates) {
        const disabledSelectors = [
          `[data-solid-action-menu] ${itemState}`,
          ...(mode === "dark" ? [`.dark [data-solid-action-menu] ${itemState}`] : []),
        ];
        const resolved = resolveSolidActionMenuColors(
          webCss,
          palette,
          menuSelectors,
          disabledSelectors,
        );
        expect(resolved.enabledColor, `${name} explicit high-contrast enabled ink`).toBeDefined();
        const enabled = color(resolved.enabledColor!, resolved.palette);
        expect(enabled[3], `${name} solid enabled ink`).toBe(1);
        expect(contrast(enabled, surface), `${name} enabled on popover`).toBeGreaterThanOrEqual(7);

        expect(resolved.disabledOpacity, `${name} ${itemState} opacity`).toBe("1");
        const ink = color(resolved.disabledColor, resolved.palette);
        expect(ink[3], `${name} ${itemState} solid ink`).toBe(1);

        const vsMenu = contrast(ink, surface);
        expect(vsMenu, `${name} ${itemState} vs menu`).toBeGreaterThanOrEqual(4.2);
        expect(vsMenu, `${name} ${itemState} vs menu`).toBeLessThanOrEqual(4.8);

        const vsEnabled = contrast(ink, enabled);
        expect(vsEnabled, `${name} ${itemState} vs enabled`).toBeGreaterThanOrEqual(3);
      }
    },
  );

  it("keeps forced-colors GrayText and opacity 1 without being shadowed by dark-mode contrast rules", () => {
    for (const [label, css] of [
      ["desktop", conversationCss],
      ["web", webCss],
    ] as const) {
      const forcedCss = mediaBlocksContaining(css, "(forced-colors: active)");
      const forcedEntries = rulesMap(forcedCss);
      for (const itemState of itemStates) {
        const target = `[data-solid-action-menu] ${itemState}`;
        const matching = forcedEntries.filter((entry) => entry.selectors.includes(target));
        expect(matching.at(-1)?.values, `${label} ${target}`).toEqual({
          opacity: "1",
          color: "GrayText",
        });
        // No higher-specificity dark-mode rule may shadow forced-colors GrayText.
        expect(
          forcedEntries.some((entry) =>
            entry.selectors.some((sel) => sel.includes(itemState) && sel !== target),
          ),
          `${label} ${target} shadowed in forced-colors`,
        ).toBe(false);
      }
    }
  });
});

const materialAccessibilityCss = readFileSync(
  new URL("../../../../packages/ui/src/material-accessibility.css", import.meta.url),
  "utf8",
);
const contrastMediaCss = materialAccessibilityCss.split(
  "@media (prefers-contrast: more), (forced-colors: active) {",
)[1];
const contrastColors = blocks(contrastMediaCss).find(
  ({ values }) => values["--border"] && values["--muted-foreground"],
)!;

// Theme rules use a single :root compound with optional attributes and an html type.
function rootSpecificity(selector: string) {
  const rootAndAttributes = selector.match(/:root|\[[^\]]+\]/g)?.length ?? 0;
  return 10 * rootAndAttributes + Number(selector.startsWith("html"));
}

it.each(desktopPalettes)(
  "$name strengthens edges and secondary text in high contrast",
  ({ name, palette }) => {
    const [, accent, mode] = name.split("/");
    const overridden = [
      "--border",
      "--border-subtle",
      "--input",
      "--sidebar-border",
      "--muted-foreground",
    ];
    const competingSelectors = desktopBlocks
      .filter(({ values }) => overridden.some((token) => values[token]))
      .flatMap(({ selector }) => selector.replace(/\/\*[\s\S]*?\*\//g, "").split(","))
      .map((selector) => selector.trim())
      .filter((selector) => {
        if (selector === ":root") return true;
        const match = /^:root\[data-theme="([^"]+)"\](?:\[data-accent-theme="([^"]+)"\])?$/.exec(
          selector,
        );
        return match?.[1] === mode && (!match[2] || match[2] === accent);
      });
    expect(competingSelectors).toContain(`:root[data-theme="${mode}"]`);
    const selector = contrastColors.selector.replace(/\/\*[\s\S]*?\*\//g, "").trim();
    expect(selector).toContain(':not([data-surface="menubar"])');
    for (const competitor of competingSelectors) {
      expect(rootSpecificity(selector), competitor).toBeGreaterThan(rootSpecificity(competitor));
    }

    const highContrast = { ...palette, ...contrastColors.values };
    const get = (token: string) => color(highContrast[token], highContrast);
    const background = get("--background");
    for (const token of overridden.slice(0, -1)) {
      expect(contrast(get(token), background), token).toBeGreaterThanOrEqual(3);
    }
    expect(get("--muted-foreground")).toEqual(get("--foreground"));
    expect(contrast(get("--muted-foreground"), background)).toBeGreaterThanOrEqual(7);
  },
);

it("draws composer and index separators with borders in forced colors", () => {
  const sharedMedia = materialAccessibilityCss.split("@media")[1];
  expect(sharedMedia).toContain("(forced-colors: active)");
  expect(rule(sharedMedia, "& .reader-composer")["border-top"]).toBe("1px solid var(--border)");
  const rail = rule(sharedMedia, "& .session-index-list");
  expect(rail["border-block"]).toBe("solid var(--border)");
  expect(rail["border-block-width"]).toContain("var(--session-index-top, 0px)");
  expect(rail["border-block-width"]).toContain("var(--session-index-bottom, 0px)");
});

describe("P16 compaction visibility contrast and reduced motion", () => {
  const compactionCss = readFileSync(
    new URL("../../../../packages/session-ui/src/compaction-visibility.css", import.meta.url),
    "utf8",
  );

  function splitTopLevelSelectors(raw: string): string[] {
    const out: string[] = [];
    let depth = 0;
    let start = 0;
    const cleaned = raw.replace(/\/\*[\s\S]*?\*\//g, "");
    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (ch === "(" || ch === "[") depth++;
      else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        const part = cleaned.slice(start, i).trim().replace(/\s+/g, " ");
        if (part) out.push(part);
        start = i + 1;
      }
    }
    const tail = cleaned.slice(start).trim().replace(/\s+/g, " ");
    if (tail) out.push(tail);
    return out;
  }

  function parseRuleEntries(css: string) {
    return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
      selectors: splitTopLevelSelectors(match[1]!),
      values: Object.fromEntries(
        [...match[2]!.matchAll(/([\w-]+):\s*([^;]+);/g)].map((item) => [item[1]!, item[2]!.trim()]),
      ),
    }));
  }

  const baseRules = parseRuleEntries(compactionCss.split("@media")[0] ?? "");
  const contrastRules = parseRuleEntries(
    mediaBlocksContaining(compactionCss, "(prefers-contrast: more)"),
  );
  const reducedMotionCss = mediaBlocksContaining(compactionCss, "(prefers-reduced-motion: reduce)");

  function lastRuleValues(entries: ReturnType<typeof parseRuleEntries>, selector: string) {
    const match = entries.filter((entry) => entry.selectors.includes(selector)).at(-1);
    if (!match) throw new Error(`Missing compaction CSS rule for ${selector}`);
    return match.values;
  }

  function resolvePair(
    entries: ReturnType<typeof rulesMap>,
    lightSelector: string,
    darkSelector: string,
    mode: "light" | "dark",
    palette: Palette,
    surfaceBase?: Color,
  ) {
    const values = lastRuleValues(entries, mode === "dark" ? darkSelector : lightSelector);
    const bg = values["background-color"]
      ? color(values["background-color"], palette)
      : surfaceBase!;
    const fg = color(values.color, palette);
    return { bg, fg };
  }

  it.each([...desktopPalettes, ...webPalettes])(
    "$name keeps P16 compaction banners, latest boundary pills, and out-of-window labels AA/AAA legible",
    ({ name, mode, palette }) => {
      const pageBg = color(palette["--background"], palette);

      const live = resolvePair(
        baseRules,
        '[data-slot="compaction-live-banner"]',
        ':where(.dark, [data-theme="dark"]) [data-slot="compaction-live-banner"]',
        mode,
        palette,
      );
      expect(contrast(live.fg, live.bg), `${name} live banner`).toBeGreaterThanOrEqual(4.5);

      const awaiting = resolvePair(
        baseRules,
        '[data-slot="compaction-awaiting-usage-hint"]',
        ':where(.dark, [data-theme="dark"]) [data-slot="compaction-awaiting-usage-hint"]',
        mode,
        palette,
      );
      expect(
        contrast(awaiting.fg, awaiting.bg),
        `${name} awaiting usage hint`,
      ).toBeGreaterThanOrEqual(4.5);

      const completed = resolvePair(
        baseRules,
        '[data-slot="compaction-completed-hint"]',
        ':where(.dark, [data-theme="dark"]) [data-slot="compaction-completed-hint"]',
        mode,
        palette,
      );
      expect(contrast(completed.fg, completed.bg), `${name} completed hint`).toBeGreaterThanOrEqual(
        4.5,
      );

      const pill = resolvePair(
        baseRules,
        '[data-compaction-latest="true"] [data-compaction-pill="true"]',
        ':where(.dark, [data-theme="dark"]) [data-compaction-latest="true"] [data-compaction-pill="true"]',
        mode,
        palette,
      );
      expect(contrast(pill.fg, pill.bg), `${name} latest boundary pill`).toBeGreaterThanOrEqual(
        4.5,
      );

      const detail = resolvePair(
        baseRules,
        '[data-compaction-latest="true"] [data-compaction-detail="true"]',
        ':where(.dark, [data-theme="dark"]) [data-compaction-latest="true"] [data-compaction-detail="true"]',
        mode,
        palette,
      );
      expect(
        contrast(detail.fg, detail.bg),
        `${name} latest boundary detail`,
      ).toBeGreaterThanOrEqual(4.5);

      const beforeLatestBanner = resolvePair(
        baseRules,
        '[data-compaction-before-latest-banner="true"]',
        ':where(.dark, [data-theme="dark"]) [data-compaction-before-latest-banner="true"]',
        mode,
        palette,
        pageBg,
      );
      expect(
        contrast(beforeLatestBanner.fg, beforeLatestBanner.bg),
        `${name} before-latest marker banner`,
      ).toBeGreaterThanOrEqual(4.5);

      // High-contrast mode requires WCAG AAA (>= 7:1) on all P16 surfaces.
      const hcLive = resolvePair(
        contrastRules,
        '[data-slot="compaction-live-banner"]',
        ':where(.dark, [data-theme="dark"]) [data-slot="compaction-live-banner"]',
        mode,
        palette,
      );
      expect(contrast(hcLive.fg, hcLive.bg), `${name} HC live banner`).toBeGreaterThanOrEqual(7);

      const hcAwaiting = resolvePair(
        contrastRules,
        '[data-slot="compaction-awaiting-usage-hint"]',
        ':where(.dark, [data-theme="dark"]) [data-slot="compaction-awaiting-usage-hint"]',
        mode,
        palette,
      );
      expect(
        contrast(hcAwaiting.fg, hcAwaiting.bg),
        `${name} HC awaiting usage hint`,
      ).toBeGreaterThanOrEqual(7);

      const hcCompleted = resolvePair(
        contrastRules,
        '[data-slot="compaction-completed-hint"]',
        ':where(.dark, [data-theme="dark"]) [data-slot="compaction-completed-hint"]',
        mode,
        palette,
      );
      expect(
        contrast(hcCompleted.fg, hcCompleted.bg),
        `${name} HC completed hint`,
      ).toBeGreaterThanOrEqual(7);

      const hcPill = resolvePair(
        contrastRules,
        '[data-compaction-latest="true"] [data-compaction-pill="true"]',
        ':where(.dark, [data-theme="dark"]) [data-compaction-latest="true"] [data-compaction-pill="true"]',
        mode,
        palette,
      );
      expect(contrast(hcPill.fg, hcPill.bg), `${name} HC latest pill`).toBeGreaterThanOrEqual(7);

      const hcBeforeLatestBanner = resolvePair(
        contrastRules,
        '[data-compaction-before-latest-banner="true"]',
        ':where(.dark, [data-theme="dark"]) [data-compaction-before-latest-banner="true"]',
        mode,
        palette,
        pageBg,
      );
      expect(
        contrast(hcBeforeLatestBanner.fg, hcBeforeLatestBanner.bg),
        `${name} HC before-latest marker banner`,
      ).toBeGreaterThanOrEqual(7);
    },
  );

  it("stops the compacting context ring spin animation under prefers-reduced-motion", () => {
    const reducedRules = rulesMap(reducedMotionCss);
    const arc = lastRuleValues(
      reducedRules,
      '[data-slot="context-usage-ring"][data-compacting="true"] [data-slot="context-usage-compacting-arc"]',
    );
    expect(arc.animation).toBe("none");
  });
});

describe("reference preview card contrast and accessibility", () => {
  const referencePreviewCss = readFileSync(
    new URL("../../../../packages/session-ui/src/reference-preview.css", import.meta.url),
    "utf8",
  );
  const topBlocks = parseTopLevelBlocks(referencePreviewCss);

  function referenceTokens(mode: "light" | "dark", media?: string): Palette {
    const base = topBlocks.find(
      (entry) => !entry.media && entry.selector === ".session-ref-card",
    )?.values;
    const dark = topBlocks.find(
      (entry) =>
        !entry.media && entry.selector === ':where(.dark, [data-theme="dark"]) .session-ref-card',
    )?.values;
    const mediaLight = media
      ? topBlocks.find((entry) => entry.media === media && entry.selector === ".session-ref-card")
          ?.values
      : undefined;
    const mediaDark = media
      ? topBlocks.find(
          (entry) =>
            entry.media === media &&
            entry.selector === ':where(.dark, [data-theme="dark"]) .session-ref-card',
        )?.values
      : undefined;
    return {
      ...base,
      ...(mode === "dark" ? dark : undefined),
      ...(mediaLight ?? undefined),
      ...(mode === "dark" ? mediaDark : undefined),
    };
  }

  it.each([
    { label: "light", mode: "light" as const, media: undefined, textMin: 4.5, highContrast: false },
    { label: "dark", mode: "dark" as const, media: undefined, textMin: 4.5, highContrast: false },
    {
      label: "high-contrast light",
      mode: "light" as const,
      media: "(prefers-contrast: more)",
      textMin: 7,
      highContrast: true,
    },
    {
      label: "high-contrast dark",
      mode: "dark" as const,
      media: "(prefers-contrast: more)",
      textMin: 7,
      highContrast: true,
    },
  ])(
    "$label keeps reference card text, metadata, actions, badges, and rails readable",
    ({ label, mode, media, textMin, highContrast }) => {
      const tokens = referenceTokens(mode, media);
      const get = (name: string) => color(tokens[name]!, tokens);

      // Primary ink across all card surfaces (AAA >= 7:1 in all modes).
      for (const surface of [
        "--ref-surface",
        "--ref-surface-on-user",
        "--ref-header-bg",
        "--ref-nested-surface",
        "--ref-hover-bg",
      ]) {
        expect(
          contrast(get("--ref-fg"), get(surface)),
          `${label} fg on ${surface}`,
        ).toBeGreaterThanOrEqual(7);
      }

      // Secondary metadata ink across all card surfaces.
      for (const surface of [
        "--ref-surface",
        "--ref-surface-on-user",
        "--ref-header-bg",
        "--ref-hover-bg",
      ]) {
        expect(
          contrast(get("--ref-meta-fg"), get(surface)),
          `${label} meta on ${surface}`,
        ).toBeGreaterThanOrEqual(textMin);
      }

      // Interactive jump / expand action text.
      for (const surface of [
        "--ref-surface",
        "--ref-surface-on-user",
        "--ref-header-bg",
        "--ref-action-hover-bg",
      ]) {
        expect(
          contrast(get("--ref-action-fg"), get(surface)),
          `${label} action on ${surface}`,
        ).toBeGreaterThanOrEqual(textMin);
      }

      // Cross-session badge and record-kind pills.
      expect(
        contrast(get("--ref-cross-badge-fg"), get("--ref-cross-badge-bg")),
        `${label} cross-session badge`,
      ).toBeGreaterThanOrEqual(textMin);
      expect(
        contrast(get("--ref-kind-pill-fg"), get("--ref-kind-pill-bg")),
        `${label} kind pill`,
      ).toBeGreaterThanOrEqual(textMin);

      // Left accent rails meet >= 3:1 non-text UI contrast against card surface.
      for (const rail of ["--ref-rail-quote", "--ref-rail-plain", "--ref-rail-cross"]) {
        expect(
          contrast(get(rail), get("--ref-surface")),
          `${label} ${rail} vs surface`,
        ).toBeGreaterThanOrEqual(3);
      }

      if (highContrast) {
        expect(
          contrast(get("--ref-border"), get("--ref-surface")),
          `${label} border contrast`,
        ).toBeGreaterThanOrEqual(3);
      }
    },
  );

  it("honors forced-colors and prefers-reduced-motion in reference-preview.css", () => {
    const forcedCss = mediaBlocksContaining(referencePreviewCss, "(forced-colors: active)");
    expect(forcedCss).toContain("CanvasText");
    expect(forcedCss).toContain("Canvas");
    expect(forcedCss).toContain("LinkText");

    const reducedCss = mediaBlocksContaining(
      referencePreviewCss,
      "(prefers-reduced-motion: reduce)",
    );
    expect(reducedCss).toContain(".session-ref-action");
    expect(reducedCss).toContain(".session-ref-fold");
    expect(reducedCss).toContain(".session-ref-hover-preview");
    expect(reducedCss).toContain('[data-reference-jump-highlight="true"]');
    expect(reducedCss).toContain("animation: none");
    expect(reducedCss).toContain("transition: none");
  });
});

describe("archived queue & unverified caution solid palette contrast and accessibility", () => {
  const queueCss = readFileSync(
    new URL(
      "../../../../packages/session-ui/src/conversation/sessions/inline-send-queue.css",
      import.meta.url,
    ),
    "utf8",
  );
  const topBlocks = parseTopLevelBlocks(queueCss);

  function archiveTokens(mode: "light" | "dark", media?: string): Palette {
    const matchesLight = (sel: string) => sel === ".inline-send-queue, .archive-queue-surface";
    const matchesDark = (sel: string) =>
      sel ===
      ':where(.dark, [data-theme="dark"]) .inline-send-queue, :where(.dark, [data-theme="dark"]) .archive-queue-surface';
    const base = collectMatching(topBlocks, (entry) => matchesLight(entry.selector));
    const dark = collectMatching(topBlocks, (entry) => matchesDark(entry.selector));
    const mediaLight = media
      ? collectMatching(topBlocks, (entry) => matchesLight(entry.selector), media)
      : {};
    const mediaDark = media
      ? collectMatching(topBlocks, (entry) => matchesDark(entry.selector), media)
      : {};
    return {
      ...base,
      ...(mode === "dark" ? dark : undefined),
      ...mediaLight,
      ...(mode === "dark" ? mediaDark : undefined),
    };
  }

  it.each([
    { label: "light", mode: "light" as const, media: undefined, minRatio: 4.5 },
    { label: "dark", mode: "dark" as const, media: undefined, minRatio: 4.5 },
    {
      label: "high-contrast light",
      mode: "light" as const,
      media: "(prefers-contrast: more)",
      minRatio: 7,
    },
    {
      label: "high-contrast dark",
      mode: "dark" as const,
      media: "(prefers-contrast: more)",
      minRatio: 7,
    },
  ])(
    "$label keeps archived drafts, unverified caution rows, and confirm controls at AA/AAA contrast",
    ({ label, mode, media, minRatio }) => {
      const tokens = archiveTokens(mode, media);
      const get = (name: string) => color(tokens[name]!, tokens);

      // Archived body text on default and hover solid surfaces.
      expect(
        contrast(get("--archive-fg"), get("--archive-bg")),
        `${label} archive fg on bg`,
      ).toBeGreaterThanOrEqual(minRatio);
      expect(
        contrast(get("--archive-fg"), get("--archive-row-hover")),
        `${label} archive fg on hover`,
      ).toBeGreaterThanOrEqual(minRatio);

      // Archived muted secondary text on default and hover solid surfaces.
      expect(
        contrast(get("--archive-muted"), get("--archive-bg")),
        `${label} archive muted on bg`,
      ).toBeGreaterThanOrEqual(minRatio);
      expect(
        contrast(get("--archive-muted"), get("--archive-row-hover")),
        `${label} archive muted on hover`,
      ).toBeGreaterThanOrEqual(minRatio);

      // Archived neutral pill badge.
      expect(
        contrast(get("--archive-badge-fg"), get("--archive-badge-bg")),
        `${label} archive badge`,
      ).toBeGreaterThanOrEqual(minRatio);

      // Unverified caution note and pill badge.
      expect(
        contrast(get("--unverified-note"), get("--unverified-bg")),
        `${label} unverified note`,
      ).toBeGreaterThanOrEqual(minRatio);
      expect(
        contrast(get("--unverified-badge-fg"), get("--unverified-badge-bg")),
        `${label} unverified badge`,
      ).toBeGreaterThanOrEqual(minRatio);

      // Inline discard confirm panel and solid confirm action button.
      expect(
        contrast(get("--archive-confirm-fg"), get("--archive-confirm-bg")),
        `${label} confirm panel`,
      ).toBeGreaterThanOrEqual(minRatio);
      expect(
        contrast(get("--archive-confirm-action-fg"), get("--archive-confirm-action-bg")),
        `${label} confirm action button`,
      ).toBeGreaterThanOrEqual(minRatio);

      // Solid disabled buttons (U273: opacity: 1).
      expect(
        contrast(get("--archive-disabled-fg"), get("--archive-disabled-bg")),
        `${label} disabled button`,
      ).toBeGreaterThanOrEqual(minRatio);
    },
  );

  it("matches exact measured sRGB ratios from spec §7.1 for key high-contrast and light surfaces", () => {
    const light = archiveTokens("light");
    const hcLight = archiveTokens("light", "(prefers-contrast: more)");
    const hcDark = archiveTokens("dark", "(prefers-contrast: more)");

    expect(
      contrast(color(light["--archive-fg"]!, light), color(light["--archive-bg"]!, light)),
    ).toBeCloseTo(9.49, 1);
    expect(
      contrast(color(light["--archive-fg"]!, light), color(light["--archive-row-hover"]!, light)),
    ).toBeCloseTo(8.9, 1);
    expect(
      contrast(
        color(hcLight["--archive-confirm-action-fg"]!, hcLight),
        color(hcLight["--archive-confirm-action-bg"]!, hcLight),
      ),
    ).toBeCloseTo(8.31, 1);
    expect(
      contrast(
        color(hcDark["--archive-confirm-action-fg"]!, hcDark),
        color(hcDark["--archive-confirm-action-bg"]!, hcDark),
      ),
    ).toBeCloseTo(7.12, 1);
  });

  it("enforces U273 solid disabled opacity, responsive height caps, forced-colors, and reduced-motion", () => {
    expect(queueCss).toContain("max-height: min(32vh, 260px)");
    expect(queueCss).toContain("max-height: 180px");
    expect(queueCss).toMatch(/\.archive-discard-trigger:disabled\s*\{[^}]*opacity:\s*1/s);
    expect(queueCss).toMatch(/\.inline-queue-unverified-remove:disabled\s*\{[^}]*opacity:\s*1/s);

    const forcedCss = mediaBlocksContaining(queueCss, "(forced-colors: active)");
    expect(forcedCss).toContain("Canvas");
    expect(forcedCss).toContain("CanvasText");
    expect(forcedCss).toContain("ButtonBorder");
    expect(forcedCss).toContain("dashed");
    expect(forcedCss).toContain("4px solid");

    const reducedCss = mediaBlocksContaining(queueCss, "(prefers-reduced-motion: reduce)");
    expect(reducedCss).toContain(".archive-discard-spinner");
    expect(reducedCss).toContain("animation: none");
    expect(reducedCss).toContain("transition: none");
  });
});
