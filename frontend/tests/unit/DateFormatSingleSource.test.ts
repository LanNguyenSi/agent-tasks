/**
 * AC guard: the UI has one date format source.
 *
 * `lib/time.ts` is the only module that turns a timestamp into display text,
 * so a page or component cannot reintroduce the bug this change removed: a
 * date shown in the browser's language, or cut out of the UTC string (which
 * names the day before for a viewer east of UTC). A new file is justified
 * because the rule spans every page and component, and no existing test walks
 * the source. Same style as the other source-reading guards here
 * (BoardA11yCss.test.ts, AppHeaderMobileCss.test.ts).
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname, relative, sep } from "node:path";

const srcDir = join(dirname(fileURLToPath(import.meta.url)), "../../src");

/** Every non-test .ts/.tsx under `dir`, as paths relative to `src/`. */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...sources(full));
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      out.push(relative(srcDir, full).split(sep).join("/"));
    }
  }
  return out;
}

/** What must never appear outside lib/time.ts, with the reason to show on failure. */
const BANNED: Array<[RegExp, string]> = [
  [/\.toLocale(String|DateString|TimeString)\s*\(/, "formats with the browser's locale"],
  [/new Intl\./, "formats with Intl outside the single source"],
  [/\.slice\(0, ?10\)/, "cuts the UTC string, which shows the day before east of UTC"],
];

const scanned = [...sources(join(srcDir, "app")), ...sources(join(srcDir, "components"))];

describe("date display comes from lib/time.ts only", () => {
  it("scans every page and component", () => {
    // Guards the guard: the walk has to find the files it claims to cover.
    expect(scanned).toContain("components/dashboard/BoardView.tsx");
    expect(scanned).toContain("components/task-detail/TaskMetaSidebar.tsx");
    expect(scanned).toContain("components/settings/TeamInvitesSection.tsx");
    expect(scanned).toContain("app/projects/[id]/members/page.tsx");
    expect(scanned).toContain("app/invite/[token]/page.tsx");
    expect(scanned.length).toBeGreaterThan(80);
  });

  it.each(scanned)("keeps date formatting out of %s", (file) => {
    const text = readFileSync(join(srcDir, file), "utf8");
    for (const [pattern, why] of BANNED) {
      const hit = text.split("\n").findIndex((line) => pattern.test(line));
      expect(hit, `${file}:${hit + 1} ${why}`).toBe(-1);
    }
  });
});
