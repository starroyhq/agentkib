// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";

type Color = [number, number, number, number];
type Palette = Record<string, string>;

const desktopCss = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const desktopTokensCss = readFileSync(new URL("../theme-tokens.css", import.meta.url), "utf8");
const webCss = readFileSync(new URL("../../../web/src/style.css", import.meta.url), "utf8");
const conversationCss = readFileSync(
  new URL("../features/sessions/conversation/conversation.css", import.meta.url),
  "utf8",
);

function declarations(body: string): Palette {
  return Object.fromEntries(
    [...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((match) => [match[1], match[2].trim()]),
  );
}

function blocks(css: string) {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selector: match[1].trim(),
    values: declarations(match[2]),
  }));
}

/** Plain declarations of the rule whose selector list contains `selector`. */
function rule(css: string, selector: string): Record<string, string> {
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1]
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split(",")
      .map((item) => item.trim().replace(/\s+/g, " "));
    if (selectors.includes(selector))
      return Object.fromEntries(
        [...match[2].matchAll(/([\w-]+):\s*([^;]+);/g)].map((item) => [item[1], item[2].trim()]),
      );
  }
  throw new Error(`Missing rule ${selector}`);
}

const desktopBlocks = blocks(desktopCss);
const desktopTokenDefaults = blocks(desktopTokensCss).find(
  (block) => block.selector === ":root",
)!.values;
const root = desktopBlocks.find((block) => block.selector === ":root")!.values;
const desktopPalettes = ["vtron", "minimal-neutral", "claude", "sakura", "ocean-breeze"].flatMap(
  (accent) =>
    ["light", "dark"].map((mode) => {
      const modeColors = desktopBlocks.find(
        (block) => block.values["--green"] && block.selector.includes(`data-theme="${mode}"`),
      )!.values;
      const base = desktopBlocks.find(
        (block) =>
          block.values["--background"] &&
          !block.selector.includes("data-accent-theme") &&
          block.selector.includes(`data-theme="${mode}"`),
      )!.values;
      const own = desktopBlocks.find((block) =>
        block.selector.endsWith(`[data-theme="${mode}"][data-accent-theme="${accent}"]`),
      )?.values;
      return {
        name: `desktop/${accent}/${mode}`,
        palette: {
          ...desktopTokenDefaults,
          ...root,
          ...modeColors,
          ...base,
          ...own,
        },
      };
    }),
);

const webBlocks = blocks(webCss);
const webBase = webBlocks.find((block) => block.selector === ":root")!.values;
const webDark = webBlocks.find((block) => block.selector === ".dark")!.values;
const webPalettes = ["neutral", "violet", "green"].flatMap((accent) =>
  ["light", "dark"].map((mode) => ({
    name: `web/${accent}/${mode}`,
    palette: {
      ...webBase,
      ...(mode === "dark" ? webDark : {}),
      ...webBlocks.find(
        (block) =>
          block.selector === `${mode === "dark" ? ":root.dark" : ":root"}[data-accent="${accent}"]`,
      )?.values,
    },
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
    for (const [, utility, name] of source.matchAll(namedColorUtilities)) {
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

describe("inline queue control bay", () => {
  const css = readFileSync(
    new URL(
      "../../../../packages/session-ui/src/conversation/sessions/inline-send-queue.css",
      import.meta.url,
    ),
    "utf8",
  );
  const [regular, enhanced] = css.split("@media (prefers-contrast: more) {");
  const regularRules = blocks(regular);
  const enhancedRules = blocks(enhanced);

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

for (const { name, palette } of [...desktopPalettes, ...webPalettes]) {
  describe(name, () => {
    const get = (token: string) => color(palette[token], palette);
    const surfaces = ["--background", "--card", "--muted", "--sidebar"];
    if (palette["--popover"]) surfaces.push("--popover");

    for (const surface of surfaces) {
      it(`keeps readable text on ${surface}, including tinted and hovered surfaces`, () => {
        const background = get(surface);
        const check = (foreground: string, base: Color) => {
          expect(
            contrast(get(foreground), base),
            `${foreground} on ${surface}`,
          ).toBeGreaterThanOrEqual(4.5);
        };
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
      });
    }

    it("keeps selected text readable", () => {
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
  // The wall uses bg-muted/20 over its card; unlocked cards replace bg-card
  // with a translucent green surface. Focus adds a ring without changing it.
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
  // The desktop shell's ::after paints --background beneath main (above its
  // --sidebar surface); narrow windows use the root background directly.
  const summary = over(mix(get("--muted"), [0, 0, 0, 0], 0.55), get("--background"));
  const hover = over(mix(get("--primary"), [0, 0, 0, 0], 0.1), summary);
  expect(contrast(get("--muted-foreground"), summary)).toBeGreaterThanOrEqual(4.5);
  expect(contrast(get("--home-metric-hover-foreground"), hover)).toBeGreaterThanOrEqual(4.5);
});

it.each(desktopPalettes)(
  "$name retains compliant home metric hover labels",
  ({ name, palette }) => {
    const get = (token: string) => color(palette[token], palette);
    if (
      ![
        "desktop/minimal-neutral/light",
        "desktop/sakura/light",
        "desktop/sakura/dark",
        "desktop/ocean-breeze/light",
      ].includes(name)
    ) {
      expect(get("--home-metric-hover-foreground")).toEqual(get("--muted-foreground"));
    }
  },
);

it.each(desktopPalettes)("$name retains already compliant component roles", ({ name, palette }) => {
  const get = (token: string) => color(palette[token], palette);
  if (
    ![
      "desktop/minimal-neutral/dark",
      "desktop/sakura/light",
      "desktop/sakura/dark",
      "desktop/ocean-breeze/dark",
    ].includes(name)
  ) {
    expect(get("--muted-accent-foreground")).toEqual(get("--muted-foreground"));
  }
  if (!["desktop/claude/light", "desktop/sakura/light"].includes(name)) {
    expect(get("--achievement-status-hover-foreground")).toEqual(get("--green"));
  }
  if (!["desktop/sakura/light", "desktop/ocean-breeze/light"].includes(name)) {
    expect(get("--quota-active-foreground")).toEqual(mix(get("--foreground"), [0, 0, 0, 0], 0.7));
  }
});

it.each(["vtron", "minimal-neutral"])(
  "preserves the compliant original 60%% inactive tab foreground in light %s",
  (accent) => {
    const palette = desktopPalettes.find(
      (entry) => entry.name === `desktop/${accent}/light`,
    )!.palette;
    const original = mix(color("var(--foreground)", palette), [0, 0, 0, 0], 0.6);
    const retained = color(palette["--tab-inactive-foreground"], palette);
    expect(retained).toEqual(original);
    expect(contrast(retained, color(palette["--card"], palette))).toBeGreaterThanOrEqual(4.5);
  },
);

it("uses the approved VTRON text tones without changing the primary button background", () => {
  const palette = desktopPalettes.find((entry) => entry.name === "desktop/vtron/light")!.palette;
  expect(palette["--primary"]).toBe("#2e67ff");
  expect(palette["--primary-text"]).toBe("#285ae0");
  expect(palette["--muted-foreground"]).toBe("#626a7e");
  expect(palette["--destructive"]).toBe("#bd3a48");
  expect(palette["--destructive-icon"]).toBe("#ff6c35");
  expect(contrast(color("#285ae0", palette), color("#ebf0ff", palette))).toBeCloseTo(5.081, 2);
  expect(contrast(color("white", palette), color("#2e67ff", palette))).toBeCloseTo(4.667, 2);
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
    // Plain code blocks and inline code need a contrasting fill on the user bubble.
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
    if (accent !== "vtron") {
      expect(competingSelectors).toContain(
        `:root[data-theme="${mode}"][data-accent-theme="${accent}"]`,
      );
    }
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
