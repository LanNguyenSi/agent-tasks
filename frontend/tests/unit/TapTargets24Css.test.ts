/**
 * Tap targets of at least 24px (WCAG 2.5.8) on the three small controls that
 * measured under it, and the search pill's input filling the pill height.
 * Text assertions on src/app/globals.css: jsdom cannot compute a height.
 *
 *  - `.collapsible-section-toggle` (kicker + chevron, ~14px), `.wf-arrow-btn`
 *    (~21px) and `.wf-skip-arrow` (~21-23px) each carry `min-height: 24px` in
 *    their base rule, so the target is 24px at every width;
 *  - the size lives in the base rule only, never in the `@media (max-width:
 *    760px)` touch block (that list is for 40px primary controls);
 *  - the search pill keeps its 28px height and the input stretches to it, so a
 *    tap on the row above or below the text is a tap on the input.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

const dir = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(dir, "../../src/app/globals.css"), "utf8");

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Declaration block of every top-level rule whose selector is exactly `selector`. */
function rule(selector: string): string {
  const re = new RegExp(`(?:^|\\n)${esc(selector)}\\s*\\{([^}]*)\\}`, "g");
  const blocks = [...css.matchAll(re)].map((m) => m[1]!);
  expect(blocks.length, `rule ${selector} must exist`).toBeGreaterThan(0);
  return blocks.join("\n");
}

/** The declaration block of `selector` inside a media body. */
function inMedia(body: string, selector: string): string | null {
  const m = new RegExp(`${esc(selector)}\\s*\\{([^}]*)\\}`).exec(body);
  return m ? m[1]! : null;
}

/** Joined bodies of every media block that opens with `query`. */
function media(query: string): string {
  const header = `@media ${query} {`;
  const parts: string[] = [];
  for (let start = css.indexOf(header); start >= 0; start = css.indexOf(header, start + 1)) {
    let depth = 0;
    for (let i = css.indexOf("{", start); i < css.length; i++) {
      if (css[i] === "{") depth++;
      if (css[i] === "}" && --depth === 0) {
        parts.push(css.slice(start, i + 1));
        break;
      }
    }
  }
  expect(parts.length, `@media ${query} must exist`).toBeGreaterThan(0);
  return parts.join("\n");
}

/** The px value of a rule's min-height, or null when it carries none. */
function minHeightPx(body: string): number | null {
  const m = /(?:^|[\s;])min-height:\s*(\d+)px/.exec(body);
  return m ? Number(m[1]) : null;
}

const TARGET = [".collapsible-section-toggle", ".wf-arrow-btn", ".wf-skip-arrow"];

describe("24px targets on the small controls (WCAG 2.5.8)", () => {
  it.each(TARGET)("%s carries a min-height of at least 24px in its base rule", (selector) => {
    const px = minHeightPx(rule(selector));
    expect(px, `${selector} has no min-height in px`).not.toBeNull();
    expect(px!).toBeGreaterThanOrEqual(24);
  });

  it.each(TARGET)("%s centers its content, so the extra height does not shift it", (selector) => {
    expect(rule(selector)).toMatch(/display:\s*(flex|inline-flex)/);
    expect(rule(selector)).toMatch(/align-items:\s*center/);
  });

  it.each(TARGET)("%s keeps its 24px target out of the 760px touch block", (selector) => {
    expect(inMedia(media("(max-width: 760px)"), selector), `${selector} added to the 760px block`).toBeNull();
  });
});

describe("search pill fills its 28px height", () => {
  it("keeps the pill at 28px (desktop density unchanged)", () => {
    expect(rule(".db-search")).toMatch(/(^|[\s;])height:\s*28px/);
    expect(rule(".db-search")).toMatch(/display:\s*flex/);
  });

  it("stretches the input across the pill so any tap inside it hits the input", () => {
    const input = rule(".db-search-input");
    expect(input).toMatch(/align-self:\s*stretch|height:\s*100%/);
    // The pill centers its children, so the fill must override that.
    expect(rule(".db-search")).toMatch(/align-items:\s*center/);
  });
});
