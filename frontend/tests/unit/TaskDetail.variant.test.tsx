/** @vitest-environment jsdom */
/**
 * TaskDetail variant behaviour. The same component renders inside the
 * board modal (variant="modal", default) and on the full /tasks/[id]
 * page (variant="page"). Pin the differences: the modal exposes a
 * maximize link to the page; the page renders no dialog and no maximize.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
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
    title: "Fix the thing",
    description: "Some description",
    status: "open",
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
  };
}

const baseProps = {
  tasks: [] as Task[],
  user: null,
  templateFields: null,
  confidenceThreshold: 60,
  enforcementMode: null,
  isProjectWrite: true,
  onUpdate: () => {},
  onDelete: () => {},
  onClose: () => {},
  onError: () => {},
};

describe("TaskDetail — variant", () => {
  it("modal variant renders a dialog with a maximize link to /tasks/[id]", () => {
    render(<TaskDetail task={makeTask({ id: "task-9" })} {...baseProps} />);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    const maximize = screen.getByRole("link", { name: "Open as full page" });
    expect(maximize).toHaveAttribute("href", "/tasks/task-9?from=board");
  });

  it("hides the maximize link while editing so unsaved edits aren't dropped", async () => {
    render(<TaskDetail task={makeTask({ id: "task-9" })} {...baseProps} />);
    expect(screen.getByRole("link", { name: "Open as full page" })).toBeInTheDocument();
    // 'e' enters edit mode (no input focused yet).
    await userEvent.keyboard("e");
    expect(await screen.findByText(/Save/i)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open as full page" })).toBeNull();
  });

  it("page variant renders the detail with no dialog and no maximize link", () => {
    render(<TaskDetail variant="page" task={makeTask({ id: "task-9" })} {...baseProps} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("link", { name: "Open as full page" })).toBeNull();
    // The shared detail body still renders (the task title is shown).
    expect(screen.getByText("Fix the thing")).toBeInTheDocument();
  });

  it("page variant passes backHref through as the first breadcrumb crumb", () => {
    render(
      <TaskDetail
        variant="page"
        task={makeTask({ id: "task-9" })}
        {...baseProps}
        teamId="team-1"
        backHref="/tasks?scope=open"
      />,
    );
    const nav = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(within(nav).getAllByRole("link")[0]).toHaveAttribute("href", "/tasks?scope=open");
    expect(within(nav).getAllByRole("link")[0]).toHaveTextContent("Tasks");
  });

  it("the modal maximize link carries from=board, never a list URL, even when a back URL is passed", () => {
    render(
      <TaskDetail task={makeTask({ id: "task-9" })} {...baseProps} backHref="/tasks?scope=open" />,
    );
    expect(screen.getByRole("link", { name: "Open as full page" })).toHaveAttribute(
      "href",
      "/tasks/task-9?from=board",
    );
  });

  // The admin controls must render in the MODAL variant (the operator's
  // primary surface), gated by isProjectAdmin. These assert the COMPONENT
  // contract for the modal variant; the board page's threading of the admin
  // role into the modal is covered in DashboardNewTaskEntryPoints.test.tsx
  // (the override control appears for admin roles only), so a silent revert
  // of that wiring is not caught here.
  it("modal variant offers the admin status-override control from the More actions menu when isProjectAdmin", async () => {
    render(
      <TaskDetail task={makeTask({ id: "task-9" })} {...baseProps} isProjectAdmin />,
    );
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("button", { name: "Change status…" }));
    expect(
      screen.getByRole("combobox", { name: "Change task status (admin override)" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set status" })).toBeInTheDocument();
  });

  it("modal variant shows the override disabled with a reason for a non-admin", async () => {
    render(<TaskDetail task={makeTask({ id: "task-9" })} {...baseProps} isProjectAdmin={false} />);
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    const btn = await screen.findByRole("button", { name: /Change status \(admins only\)/ });
    expect(btn).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Set status" })).toBeNull();
  });

  it("modal variant shows the admin claim-release control on a claim held by someone else", () => {
    // The other half of the isProjectAdmin-gated capability (TaskMetaSidebar).
    render(
      <TaskDetail
        task={makeTask({
          id: "task-9",
          claimedByUserId: "u-other",
          claimedByUser: { id: "u-other", login: "other", name: "Other Person", avatarUrl: null },
        })}
        {...baseProps}
        isProjectAdmin
      />,
    );
    expect(screen.getByRole("button", { name: "Release (admin)" })).toBeEnabled();
  });
});

// Heading outline of the task detail surface: the four section titles must
// sit one level below the task title in the heading list, in both surfaces.
// Regression: at one point the dialog rendered the title and all four
// sections as level 2, so a screen reader's heading list showed the sections
// beside the title instead of below it (axe reports no violation for that,
// so the levels are pinned here by role and level).
const SECTION_TITLES = ["Description", "Agent Template", "Agent Output", "Comments"] as const;

describe.each([
  { context: "dialog", variant: "modal" as const, titleLevel: 2, sectionLevel: 3 },
  { context: "page", variant: "page" as const, titleLevel: 1, sectionLevel: 2 },
])("TaskDetail heading outline ($context)", ({ variant, titleLevel, sectionLevel }) => {
  it("renders the task title at level $titleLevel and every section title at level $sectionLevel", () => {
    // templateFields and result are what make the Agent Template and Agent
    // Output sections render at all; all four sections must be in the tree.
    render(
      <TaskDetail
        variant={variant}
        task={makeTask({ id: "task-9", result: "Done: the tests are green." })}
        {...baseProps}
        templateFields={{ goal: true, acceptanceCriteria: true }}
      />,
    );
    const dialog = variant === "modal" ? screen.getByRole("dialog") : null;
    const scope = dialog ? within(dialog) : screen;
    expect(scope.getByRole("heading", { name: "Fix the thing", level: titleLevel })).toBeInTheDocument();
    for (const name of SECTION_TITLES) {
      expect(scope.getByRole("heading", { name, level: sectionLevel })).toBeInTheDocument();
      expect(scope.queryByRole("heading", { name, level: titleLevel })).toBeNull();
    }
  });
});

// Author headings in a markdown text (the only Markdown the four places hold)
// rank below the title of the section they stand in: the highest-ranking
// heading of one text becomes the section level plus one, every other heading
// keeps its distance to it, and everything past 6 becomes 6. A text whose
// first heading is not its highest is part of the table because the rank of a
// heading cannot be decided before the whole text was read.
//
// `data-author-level` is the mark the level the author wrote survives in: the
// CSS in globals.css styles `.prose-markdown` headings by that mark, so the
// look follows the level the author wrote and not the level in the outline.
//
// One table over both surfaces and over each of the four places that render
// author Markdown: the description, a template field, the result and a comment.
type AuthorHeading = { name: string; dialog: number; page: number; author: number };

const AUTHOR_HEADING_ROWS: Array<{
  place: string;
  field: "description" | "goal" | "result" | "comment";
  section: string;
  text: string;
  headings: AuthorHeading[];
}> = [
  {
    place: "description, two headings",
    field: "description",
    section: "Description",
    text: "## Context\n\nBody\n\n### Detail",
    headings: [
      { name: "Context", dialog: 4, page: 3, author: 2 },
      { name: "Detail", dialog: 5, page: 4, author: 3 },
    ],
  },
  {
    place: "description, levels 1 to 6 (the cap at 6)",
    field: "description",
    section: "Description",
    text: ["# L1", "## L2", "### L3", "#### L4", "##### L5", "###### L6"].join("\n\n"),
    headings: [
      { name: "L1", dialog: 4, page: 3, author: 1 },
      { name: "L2", dialog: 5, page: 4, author: 2 },
      { name: "L3", dialog: 6, page: 5, author: 3 },
      { name: "L4", dialog: 6, page: 6, author: 4 },
      { name: "L5", dialog: 6, page: 6, author: 5 },
      { name: "L6", dialog: 6, page: 6, author: 6 },
    ],
  },
  {
    place: "description, the first heading is not the highest",
    field: "description",
    section: "Description",
    text: "### Detail\n\n# Context\n\n## Middle",
    headings: [
      { name: "Detail", dialog: 6, page: 5, author: 3 },
      { name: "Context", dialog: 4, page: 3, author: 1 },
      { name: "Middle", dialog: 5, page: 4, author: 2 },
    ],
  },
  {
    place: "description, headings in a quote, a list and the underlined form",
    field: "description",
    section: "Description",
    text: "# Top\n\n> # Quoted\n\n- # Listed\n\nUnderlined\n==========",
    headings: [
      { name: "Top", dialog: 4, page: 3, author: 1 },
      { name: "Quoted", dialog: 4, page: 3, author: 1 },
      { name: "Listed", dialog: 4, page: 3, author: 1 },
      { name: "Underlined", dialog: 4, page: 3, author: 1 },
    ],
  },
  {
    place: "description, a footnote text and its hidden label",
    field: "description",
    section: "Description",
    // The level-2 heading remark-gfm adds for the footnotes is not one the
    // author wrote: it does not count as the highest heading, so `Note` lands
    // on section level + 1, and the label sits there too.
    text: "See the note.[^n]\n\n### Note\n\n[^n]: the note body",
    headings: [
      { name: "Footnotes", dialog: 4, page: 3, author: 2 },
      { name: "Note", dialog: 4, page: 3, author: 3 },
    ],
  },
  {
    place: "description, only a level 3 heading",
    field: "description",
    section: "Description",
    text: "### Note",
    headings: [{ name: "Note", dialog: 4, page: 3, author: 3 }],
  },
  {
    place: "description, a footnote and no author heading",
    field: "description",
    section: "Description",
    text: "See the note.[^n]\n\n[^n]: the note body",
    headings: [{ name: "Footnotes", dialog: 4, page: 3, author: 2 }],
  },
  {
    place: "template field Goal",
    field: "goal",
    section: "Agent Template",
    text: "## Context\n\n### Detail",
    headings: [
      { name: "Context", dialog: 4, page: 3, author: 2 },
      { name: "Detail", dialog: 5, page: 4, author: 3 },
    ],
  },
  {
    place: "result",
    field: "result",
    section: "Agent Output",
    text: "# Outcome\n\n## Notes",
    headings: [
      { name: "Outcome", dialog: 4, page: 3, author: 1 },
      { name: "Notes", dialog: 5, page: 4, author: 2 },
    ],
  },
  {
    place: "comment",
    field: "comment",
    section: "Comments",
    text: "# Verdict\n\n### Deep",
    headings: [
      { name: "Verdict", dialog: 4, page: 3, author: 1 },
      { name: "Deep", dialog: 6, page: 5, author: 3 },
    ],
  },
];

function taskWithAuthorMarkdown(field: string, text: string): Task {
  if (field === "goal") {
    return makeTask({ id: "task-9", templateData: { goal: text } as Task["templateData"] });
  }
  if (field === "result") return makeTask({ id: "task-9", result: text });
  if (field === "comment") {
    return makeTask({
      id: "task-9",
      comments: [
        {
          id: "c-1",
          taskId: "task-9",
          content: text,
          createdAt: "2026-05-01T00:00:00.000Z",
          authorUser: { id: "u-1", login: "u", name: "U", avatarUrl: null },
          authorAgent: null,
        },
      ],
    });
  }
  return makeTask({ id: "task-9", description: text });
}

describe.each([
  { context: "dialog", variant: "modal" as const, sectionLevel: 3 },
  { context: "page", variant: "page" as const, sectionLevel: 2 },
])("TaskDetail author headings ($context)", ({ variant, sectionLevel }) => {
  it.each(AUTHOR_HEADING_ROWS)("$place", ({ field, section, text, headings }) => {
    const { container } = render(
      <TaskDetail
        variant={variant}
        task={taskWithAuthorMarkdown(field, text)}
        {...baseProps}
        templateFields={{ goal: true }}
      />,
    );
    for (const heading of headings) {
      const level = variant === "modal" ? heading.dialog : heading.page;
      const el = screen.getByRole("heading", { name: heading.name, level });
      expect(el).toHaveAttribute("data-author-level", String(heading.author));
      // The heading stands in the section named by the row, whose title is one
      // level above it, so the outline a screen reader reads is top-down.
      // (`section.td-section`, not the bare `section` a footnote text brings in.)
      const closestSection = el.closest("section.td-section");
      expect(closestSection).not.toBeNull();
      expect(
        within(closestSection as HTMLElement).getByRole("heading", { name: section, level: sectionLevel }),
      ).toBeInTheDocument();
    }
    // Every marked heading was accounted for: no heading of the text stayed at
    // the level the author wrote.
    expect(container.querySelectorAll("[data-author-level]").length).toBe(headings.length);
  });
});
