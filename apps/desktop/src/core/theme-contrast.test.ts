// @vitest-environment node
import { readFileSync } from "node:fs";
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

const desktopBlocks = [
  ...parseTopLevelBlocks(desktopTokensCss),
  ...parseTopLevelBlocks(desktopCss),
];
const webBlocks = parseTopLevelBlocks(webCss);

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
        if (palette["--destructive-soft-hover"]) {
          check("--destructive-text", over(get("--destructive-soft-hover"), background));
        } else {
          check(
            "--destructive-text",
            over(mix(get("--destructive"), [0, 0, 0, 0], 0.2), background),
          );
        }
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

    it("keeps selected text readable", () => {
      const background = get(
        palette["--primary-selected-bg"] ? "--primary-selected-bg" : "--accent",
      );
      expect(
        contrast(
          get(palette["--primary-selected-bg"] ? "--primary-text" : "--accent-foreground"),
          background,
        ),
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
