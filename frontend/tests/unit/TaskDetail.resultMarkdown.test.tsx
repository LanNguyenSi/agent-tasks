/** @vitest-environment jsdom */
/**
 * task.result on the task detail renders through components/Markdown.tsx,
 * like the description and the template fields: remark-gfm reaches the DOM
 * (a table, a task list, strikethrough), the shared sanitize schema keeps the
 * task-list checkboxes disabled and raw HTML unrendered, and the clamp /
 * Show more chrome stays on the outer result element it measures.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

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
