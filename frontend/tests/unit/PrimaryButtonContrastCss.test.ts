/**
 * White label text on a primary button must clear WCAG 1.4.3 AA (4.5:1) at
 * rest (over --primary) and on hover (over --primary-fill-hover), in both
 * themes. --primary-hover is a lighter step meant for link hover and falls
 * below 4.5:1 with white, so the button hover rules read the dedicated fill
 * token. jsdom cannot compute colours; the test parses globals.css.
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

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const ruleBody = (selector: string) =>
  new RegExp(`(?:^|\\n)${selector.replace(/[.:()]/g, "\\$&")}[^{]*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";

describe("primary button label contrast", () => {
  for (const [theme, block] of Object.entries({ dark: rootBlock, light: lightBlock })) {
    for (const token of ["primary", "primary-fill-hover"] as const) {
      it(`white on --${token} is at least 4.5:1 in ${theme}`, () => {
        expect(block, `${theme} block must be found`).not.toBe("");
        expect(contrast("#ffffff", resolveHex(block, token))).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});

describe("primary button hover fill", () => {
  it(".btn-primary:hover reads --primary-fill-hover for fill and border", () => {
    const body = ruleBody(".btn-primary:hover:not(:disabled)");
    expect(body).not.toBe("");
    expect(/background:\s*var\(--primary-fill-hover\)/.test(body)).toBe(true);
    expect(body).toContain("var(--primary-fill-hover) 45%");
    expect(body).not.toContain("--primary-hover");
  });

  it(".landing-cta-primary:hover reads --primary-fill-hover", () => {
    const body = ruleBody(".landing-cta-primary:hover");
    expect(body).not.toBe("");
    expect(/background:\s*var\(--primary-fill-hover\)/.test(body)).toBe(true);
    expect(body).not.toContain("--primary-hover");
  });
});
