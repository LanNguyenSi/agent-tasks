/**
 * Tripwire for the common ways to put a date on screen outside `lib/time.ts`:
 * formatting with the browser's locale, `Intl.DateTimeFormat`, and cutting the
 * date out of an ISO string (which names the day before east of UTC). It only
 * looks for these shapes in the source; it is not a proof that no other shape
 * exists. The rendered text of each site is pinned by the component tests
 * (DueDateAcrossTimeZones, BoardA11y, TaskDetail.dueDateRoundTrip and the
 * suites of the components themselves).
 *
 * A new file because the rule spans every page, component and lib module, and
 * no existing test walks the source. Same style as the other source-reading
 * guards here (BoardA11yCss.test.ts, AppHeaderMobileCss.test.ts).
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
  [/\.toLocale(|Date|Time)String\s*\(/, "formats with the browser's locale"],
  [/Intl\.DateTimeFormat/, "formats with Intl outside the single source"],
  [/\.(slice|substring)\(\s*0\s*,\s*10\s*\)|\.substr\(/, "cuts the UTC string, which shows the day before east of UTC"],
  [/\.split\(\s*["'`]T["'`]\s*\)/, "cuts the UTC string, which shows the day before east of UTC"],
  [/\.toDateString\s*\(/, "formats with the browser's locale"],
];

/**
 * Lines that match a banned shape and are fine, each with the reason. A
 * non-date use of a banned shape (an array slice, a number formatted with
 * toLocaleString) is listed here rather than loosening the patterns. Empty
 * today: no file outside lib/time.ts has such a line.
 */
const ALLOWED: Array<{ file: string; line: string; reason: string }> = [];

const lib = sources(join(srcDir, "lib")).filter((f) => f !== "lib/time.ts");
const scanned = [...sources(join(srcDir, "app")), ...sources(join(srcDir, "components")), ...lib];

describe("date display comes from lib/time.ts only", () => {
  it("scans every page and component", () => {
    // Guards the guard: the walk has to find the files it claims to cover.
    expect(scanned).toContain("components/dashboard/BoardView.tsx");
    expect(scanned).toContain("components/task-detail/TaskMetaSidebar.tsx");
    expect(scanned).toContain("components/settings/TeamInvitesSection.tsx");
    expect(scanned).toContain("app/projects/[id]/members/page.tsx");
    expect(scanned).toContain("app/invite/[token]/page.tsx");
    expect(scanned).toContain("lib/taskDisplay.ts");
    expect(scanned).not.toContain("lib/time.ts");
    expect(scanned.length).toBeGreaterThan(80);
  });

  it.each([
    ["x.toLocaleDateString()", true],
    ["x.toLocaleTimeString('en-US')", true],
    ["x.toLocaleString()", true],
    ["Intl.DateTimeFormat('en-US').format(d)", true],
    ["new Intl.DateTimeFormat(l, o)", true],
    ["iso.split('T')[0]", true],
    ['iso.split("T")[0]', true],
    ["iso.slice(0, 10)", true],
    ["iso.substring(0, 10)", true],
    ["iso.substr(0, 10)", true],
    ["d.toDateString()", true],
    ["new Intl.NumberFormat('en-US')", false],
    ["tasks.slice(1, 10)", false],
    ["text.split(',')", false],
    ["formatShortDate(x)", false],
  ])("the banned shapes: %s -> %s", (line, banned) => {
    expect(BANNED.some(([pattern]) => pattern.test(line))).toBe(banned);
  });

  it.each(scanned)("keeps date formatting out of %s", (file) => {
    const text = readFileSync(join(srcDir, file), "utf8");
    for (const [pattern, why] of BANNED) {
      const hit = text
        .split("\n")
        .findIndex(
          (line) =>
            pattern.test(line) &&
            !ALLOWED.some((a) => a.file === file && line.includes(a.line)),
        );
      expect(hit, `${file}:${hit + 1} ${why}`).toBe(-1);
    }
  });
});
