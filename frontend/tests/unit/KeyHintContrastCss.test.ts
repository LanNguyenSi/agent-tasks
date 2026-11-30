/**
 * The shortcut chip inside a primary button (`.btn-primary .key-hint`) must
 * clear WCAG 1.4.3 AA (4.5:1) at rest (over --primary) and on hover (over
 * --primary-hover), in both themes. jsdom cannot composite translucent fills,
 * so the test parses globals.css and composites the colour-mix chip itself,
 * the same way DangerContrastCss does.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

const dir = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(dir, "../../src/app/globals.css"), "utf8");

const rootBlock = /(?:^|\n):root\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
const lightBlock =
  [...css.matchAll(/(?:^|\n)html\[data-theme="light"\]\s*\{([^}]*)\}/g)]
    .map((m) => m[1]!)
    .find((b) => b.includes("--bg:")) ?? "";

const chipBody = /(?:^|\n)\.btn-primary \.key-hint\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";

function defineIn(block: string, name: string): string | undefined {
  return new RegExp(`--${name}:\\s*([^;]+);`).exec(block)?.[1]?.trim();
}

function resolveHex(block: string, name: string, depth = 0): string {
  expect(depth, `--${name} must not form a var() cycle`).toBeLessThan(6);
  const value = defineIn(block, name) ?? defineIn(rootBlock, name);
  expect(value, `--${name} must be defined`).toBeDefined();
  const ref = /^var\(--([a-z0-9-]+)\)$/.exec(value!);
  if (ref) return resolveHex(block, ref[1]!, depth + 1);
  expect(value!, `--${name} must resolve to a 6-digit hex`).toMatch(/^#[0-9a-fA-F]{6}$/);
  return value!;
}

const channels = (hex: string) =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];

function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((v8) => {
    const v = v8 / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** `fg` at `percent`% over `base`, as painted (fg is a 6-digit hex). */
function over(fg: string, percent: number, base: string): string {
  const a = percent / 100;
  const f = channels(fg);
  const b = channels(base);
  return `#${f
    .map((v, i) => Math.round(a * v + (1 - a) * b[i]!).toString(16).padStart(2, "0"))
    .join("")}`;
}

const THEMES = { dark: rootBlock, light: lightBlock } as const;

describe(".btn-primary .key-hint", () => {
  it("is a #000 translucent chip with solid white text", () => {
    expect(chipBody, "globals.css must define `.btn-primary .key-hint`").not.toBe("");
    const bg = /background:\s*color-mix\(in srgb,\s*#000\s+(\d+)%,\s*transparent\)/.exec(chipBody);
    expect(bg, "chip background must be a #000 mix over transparent").not.toBeNull();
    expect(/(?:^|;)\s*color:\s*([^;]+);/.exec(chipBody)?.[1]?.trim()).toBe("#fff");
  });

  for (const [theme, block] of Object.entries(THEMES)) {
    for (const token of ["primary", "primary-hover", "primary-fill-hover"] as const) {
      it(`clears 4.5:1 for white text on the chip over --${token} in ${theme}`, () => {
        const percent = Number(
          /background:\s*color-mix\(in srgb,\s*#000\s+(\d+)%/.exec(chipBody)?.[1],
        );
        const painted = over("#000000", percent, resolveHex(block, token));
        expect(
          contrast("#ffffff", painted),
          `white on the ${percent}% chip over --${token} (${theme})`,
        ).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});
