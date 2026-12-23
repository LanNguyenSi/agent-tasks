/** @vitest-environment jsdom */
/**
 * task.result on the task detail renders through components/Markdown.tsx,
 * like the description and the template fields: remark-gfm reaches the DOM
 * (a table, a task list, strikethrough), the shared sanitize schema keeps the
 * task-list checkboxes disabled and raw HTML unrendered, and the clamp /
 * Show more chrome stays on the outer result element it measures. The last
 * block pins the two parts of the heading outline that only this file reaches:
 * the hidden footnote label (it keeps its id and its class) and the CSS
 * contract of the mark that carries the author's level.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

const dir = dirname(fileURLToPath(import.meta.url));

vi.mock("../../src/lib/api", () => ({
  updateTask: vi.fn(),
  deleteTask: vi.fn(),
  claimTask: vi.fn(),
  releaseTask: vi.fn(),
  startTask: vi.fn(),
  createComment: vi.fn(),
  deleteComment: vi.fn(),
  addDependency: vi.fn(),
  removeDependency: vi.fn(),
  reviewTask: vi.fn(),
  transitionTask: vi.fn(),
}));

import TaskDetail from "../../src/components/TaskDetail";
import type { Task } from "../../src/lib/api";

afterEach(cleanup);

function makeTask(over: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    projectId: "proj-1",
    title: "First task",
    description: "First description",
    status: "done",
    priority: "MEDIUM",
    templateData: null,
    claimedByUserId: null,
    claimedByAgentId: null,
    claimedAt: null,
    dueAt: null,
    branchName: null,
    prUrl: null,
    prNumber: null,
    result: null,
    externalRef: null,
    labels: [],
    createdAt: "2026-05-01T00:00:00.000Z",
    updatedAt: "2026-05-01T00:00:00.000Z",
    attachments: [],
    artifacts: [],
    comments: [],
    blockedBy: [],
    blocks: [],
    ...over,
  } as Task;
}

const baseProps = {
  tasks: [],
  user: null,
  templateFields: null,
  confidenceThreshold: 60,
  enforcementMode: null,
  onUpdate: () => {},
  onDelete: () => {},
  onClose: () => {},
  onError: () => {},
};

const GFM_RESULT = [
  "Done. See the numbers below.",
  "",
  "| Area | Before | After |",
  "| --- | ---: | ---: |",
  "| p50 | 142 ms | 88 ms |",
  "",
  "- [x] Index applied",
  "- [ ] Replica follow-up",
  "",
  "~~The old index~~ is gone.",
  "",
  "<b>raw html stays text</b>",
].join("\n");

function resultSection(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>(".td-result-section");
  expect(el).not.toBeNull();
  return el as HTMLElement;
}

describe("TaskDetail: result renders through the Markdown wrapper", () => {
  it("renders the GFM table, task list and strikethrough inside the result section", () => {
    const { container } = render(
      <TaskDetail task={makeTask({ result: GFM_RESULT })} {...baseProps} />,
    );
    const section = resultSection(container);

    const table = section.querySelector("table");
    expect(table).not.toBeNull();
    expect(table?.querySelector("th")?.textContent).toBe("Area");
    expect(table?.querySelectorAll("tbody td")[1]?.textContent).toBe("142 ms");

    const boxes = section.querySelectorAll('input[type="checkbox"]');
    expect(boxes).toHaveLength(2);
    for (const box of boxes) expect(box).toBeDisabled();
    expect(boxes[0]).toBeChecked();
    expect(boxes[1]).not.toBeChecked();

    expect(section.querySelector("del")?.textContent).toBe("The old index");
  });

  it("adds the prose wrapper once, inside the outer result element that keeps its classes", () => {
    const { container } = render(
      <TaskDetail task={makeTask({ result: GFM_RESULT })} {...baseProps} />,
    );
    const section = resultSection(container);
    expect(section.classList.contains("td-result-section")).toBe(true);
    // The prose wrapper comes from the Markdown component, not from a class on
    // the outer element, so prose rules apply at one level only.
    expect(section.classList.contains("prose-markdown")).toBe(false);
    const prose = section.querySelectorAll(".prose-markdown");
    expect(prose).toHaveLength(1);
    expect(prose[0].parentElement).toBe(section);
    expect(section.querySelector("b")).toBeNull();
    expect(section.textContent).toContain("raw html stays text");
  });

  describe("task-list checkbox names (shared wrapper)", () => {
    const LIST = [
      "- [x] Index **applied**",
      "- [ ] Replica follow-up",
      "  - [x] nested child",
      "- [ ] ![](https://example.test/a.png)",
      "- [ ] two",
      "  lines",
    ].join("\n");

    function labels(root: HTMLElement): Array<[string | null, boolean]> {
      return Array.from(root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).map(
        (b) => [b.getAttribute("aria-label"), b.checked],
      );
    }

    it("names each result checkbox from its own item text and keeps the checked state", () => {
      const { container } = render(
        <TaskDetail task={makeTask({ result: LIST })} {...baseProps} />,
      );
      expect(labels(resultSection(container))).toEqual([
        ["Index applied", true],
        ["Replica follow-up", false],
        ["nested child", true],
        ["Task item", false],
        ["two lines", false],
      ]);
      expect(screen.getByRole("checkbox", { name: "Index applied" })).toBeChecked();
      expect(screen.getByRole("checkbox", { name: "Replica follow-up" })).not.toBeChecked();
    });

    it("names description checkboxes the same way and leaves other inputs and list items alone", () => {
      const { container } = render(
        <TaskDetail
          task={makeTask({ description: "- [x] Ship it\n- [ ] Verify it\n\n- plain item", status: "open" })}
          {...baseProps}
        />,
      );
      const boxes = container.querySelectorAll<HTMLInputElement>(".prose-markdown input[type=checkbox]");
      expect(Array.from(boxes).map((b) => b.getAttribute("aria-label"))).toEqual(["Ship it", "Verify it"]);
      for (const li of container.querySelectorAll(".prose-markdown li:not(.task-list-item)")) {
        expect(li.querySelector("input")).toBeNull();
      }
    });
  });

  describe("clamp and Show more", () => {
    const scrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    beforeEach(() => {
      // jsdom has no layout: report an overflowing result box so the
      // Show more toggle renders.
      Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
        configurable: true,
        get: () => 500,
      });
    });
    afterEach(() => {
      if (scrollHeight) Object.defineProperty(HTMLElement.prototype, "scrollHeight", scrollHeight);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollHeight;
    });

    it("keeps the clamp and mask classes on the outer element until Show more is clicked", async () => {
      const { container } = render(
        <TaskDetail task={makeTask({ result: GFM_RESULT })} {...baseProps} />,
      );
      const section = resultSection(container);
      expect(section.classList.contains("td-result--clamped")).toBe(true);
      expect(section.classList.contains("td-result--masked")).toBe(true);

      await userEvent.click(screen.getByRole("button", { name: "Show more" }));
      expect(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument();
      expect(section.classList.contains("td-result--clamped")).toBe(false);
      expect(section.classList.contains("td-result--masked")).toBe(false);
      expect(section.querySelector("table")).not.toBeNull();
    });
  });
});

/**
 * The heading outline of author Markdown (see components/Markdown.tsx): the
 * level-2 heading remark-gfm adds for the footnotes is hidden by a class and
 * carries the id the footnote references point to. It is not a heading the
 * author wrote, so it takes the level of the highest one; the class and the id
 * have to survive the re-ranking, and the look of every author heading has to
 * come from the mark that keeps the level its author wrote (globals.css), not
 * from the element the outline made of it.
 */
describe("TaskDetail: author headings and the footnote label", () => {
  const FOOTNOTE_RESULT = "# Outcome\n\nSee the note.[^n]\n\n[^n]: the note body";

  function footnoteLabel(root: HTMLElement): Element | null {
    return root.querySelector(".footnotes .sr-only");
  }

  it("re-ranks the footnote label beside the highest author heading and keeps it the target of its references", () => {
    const { container } = render(
      <TaskDetail task={makeTask({ result: FOOTNOTE_RESULT })} {...baseProps} />,
    );
    const section = resultSection(container);

    const outcome = section.querySelector('[data-author-level="1"]');
    expect(outcome?.tagName).toBe("H4");
    expect(outcome?.textContent).toBe("Outcome");

    const label = footnoteLabel(section);
    expect(label).not.toBeNull();
    // Dialog section level 3: the label sits where the highest author heading
    // does, and stays hidden by the class it came with.
    expect(label?.tagName).toBe("H4");
    expect(label).toHaveAttribute("data-author-level", "2");
    expect(label?.getAttribute("id")).toBeTruthy();

    // The reference names the hidden label, which is how a screen reader reads
    // the footnote's context: the id the reference names must be the id the
    // label kept after the re-ranking.
    const reference = section.querySelector("sup a");
    expect(reference?.getAttribute("aria-describedby")).toBe(label?.getAttribute("id"));
  });

  it("styles prose headings by the author-level mark and not by the element name", () => {
    const css = readFileSync(join(dir, "../../src/app/globals.css"), "utf8");
    const headingRules = css
      .slice(
        css.indexOf('.prose-markdown :where([data-author-level="1"],'),
        css.indexOf(".prose-markdown p {"),
      )
      .replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = [...headingRules.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
      selector: m[1].trim(),
      body: m[2],
    }));
    // The shared level 1 to 4 rule plus one font-size rule per author level.
    expect(rules.length).toBeGreaterThanOrEqual(7);
    // The element name is the outline level now, so a rule keyed on it would
    // restyle a heading whenever the section the text stands in changes: every
    // rule in the block has to name the mark.
    for (const rule of rules) {
      expect(rule.selector).toContain("data-author-level");
      expect(rule.selector).not.toMatch(/(^|[\s,>+~])h[1-6]\b/);
      // The mark sits inside `:where()` so the block stays weaker than the
      // first-child and last-child margin zeroing above it, which is what the
      // element rules it replaced were weaker than. A heading that opens a
      // prose block keeps no top margin either way; measured in the browser,
      // pinned here.
      expect(rule.selector).toMatch(/\.prose-markdown\s+:where\(/);
    }
    const blockStart = css.indexOf('.prose-markdown :where([data-author-level="1"],');
    for (const edge of ["*:first-child", "*:last-child"]) {
      const zeroing = css.indexOf(`.prose-markdown > ${edge}`);
      expect(zeroing).toBeGreaterThan(-1);
      expect(zeroing).toBeLessThan(blockStart);
    }
    // What each author level ends up declaring, merged over every rule of the
    // stylesheet that names it. Levels 5 and 6 set neither weight nor margin:
    // a margin there would be a change in the look.
    const shared = { color: "var(--text)", "font-weight": "600", margin: "0.75em 0 0.35em" };
    const expected: Record<number, Record<string, string>> = {
      1: { ...shared, "font-size": "var(--text-md)" },
      2: { ...shared, "font-size": "var(--text-base)" },
      3: { ...shared, "font-size": "var(--text-sm)" },
      4: { ...shared, "font-size": "1em" },
      5: { "font-size": "0.83em" },
      6: { "font-size": "0.67em" },
    };
    const allRules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    const declared: Record<number, Record<string, string>> = {};
    for (let level = 1; level <= 6; level += 1) {
      declared[level] = Object.fromEntries(
        allRules
          .filter((m) => m[1].includes(`[data-author-level="${level}"]`))
          .flatMap((m) => m[2].split(";"))
          .filter((declaration) => declaration.includes(":"))
          .map((declaration) => declaration.split(":").map((part) => part.trim())),
      );
    }
    expect(declared).toEqual(expected);
  });
});
