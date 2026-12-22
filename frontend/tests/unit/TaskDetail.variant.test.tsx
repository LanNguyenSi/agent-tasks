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
