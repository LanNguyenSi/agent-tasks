/** @vitest-environment jsdom */
/**
 * What the task view shows per write access and per spec content. A new file
 * because both need one harness with a fully populated task, which none of the
 * single-behaviour TaskDetail files has.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../src/lib/api", () => ({
  updateTask: vi.fn(),
  deleteTask: vi.fn(),
  releaseTask: vi.fn(),
  startTask: vi.fn(),
  createComment: vi.fn(),
  deleteComment: vi.fn(),
  addDependency: vi.fn(),
  removeDependency: vi.fn(),
  reviewTask: vi.fn(),
  transitionTask: vi.fn(),
  rawAttachmentUrl: () => "/raw",
}));

import TaskDetail, { type TaskDetailProps } from "../../src/components/TaskDetail";
import { updateTask } from "../../src/lib/api";
import type { Task, User } from "../../src/lib/api";

afterEach(cleanup);

const me: User = { id: "u-1", login: "me", name: "Me", avatarUrl: null } as User;
const other = { id: "u-2", login: "other", name: "Other", avatarUrl: null };

function makeTask(over: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    projectId: "proj-1",
    title: "A task",
    description: "Body",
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
    ...over,
  } as Task;
}

function makeProps(task: Task, over: Partial<TaskDetailProps> = {}): TaskDetailProps {
  return {
    task,
    tasks: [task],
    user: me,
    templateFields: null,
    confidenceThreshold: 60,
    enforcementMode: null,
    onUpdate: vi.fn(),
    onDelete: vi.fn(),
    onClose: vi.fn(),
    onError: vi.fn(),
    ...over,
  };
}

const ownClaim = { claimedByUserId: me.id, claimedByUser: me } as Partial<Task>;
const otherClaim = { claimedByUserId: other.id, claimedByUser: other } as Partial<Task>;

const ownComment = {
  id: "c-1",
  taskId: "task-1",
  content: "My own note",
  createdAt: "2026-05-01T00:00:00.000Z",
  authorUser: me,
  authorAgent: null,
} as unknown as NonNullable<Task["comments"]>[number];

const ownArtifact = {
  id: "a-1",
  taskId: "task-1",
  type: "other",
  name: "report.txt",
  description: null,
  url: null,
  mimeType: null,
  sizeBytes: 0,
  createdByUserId: me.id,
  createdByAgentId: null,
  createdByUser: me,
  createdAt: "2026-05-01T00:00:00.000Z",
} as unknown as NonNullable<Task["artifacts"]>[number];

const suggestionProps: Partial<TaskDetailProps> = {
  aiHelpersEnabled: true,
  improvementPanel: {
    score: 10,
    threshold: 60,
    blocking: false,
    findings: [],
    triggeredRiskModifiers: [],
  } as unknown as TaskDetailProps["improvementPanel"],
};

const button = (name: string | RegExp) => () => screen.queryByRole("button", { name });

// [control, task, how to find it, extra props, how to reveal it first]
const WRITE_CONTROLS: Array<
  [string, Partial<Task>, () => HTMLElement | null, Partial<TaskDetailProps>?, RegExp?]
> = [
  ["Start", { status: "open" }, button("Start")],
  ["Move to backlog", { status: "open" }, button("Move to backlog")],
  ["Promote", { status: "backlog" }, button("Promote")],
  ["Discard", { status: "backlog" }, button("Discard")],
  ["Move to Review", { status: "in_progress", ...ownClaim }, button("Move to Review")],
  ["Mark done", { status: "in_progress", ...ownClaim }, button("Mark done")],
  ["Edit", {}, button("Edit")],
  ["overflow menu (holds Delete task)", {}, button("More actions")],
  ["Jump to review", { status: "review", ...otherClaim }, button("Jump to review")],
  ["Approve", { status: "review", ...otherClaim }, button("Approve")],
  ["Request Changes", { status: "review", ...otherClaim }, button("Request Changes")],
  ["Mark Done in the review panel", { status: "review", ...ownClaim }, button("Mark Done")],
  ["comment box with no comment yet", {}, () => screen.queryByRole("textbox", { name: "Write a comment" })],
  ["comment box under comments", { comments: [ownComment] }, () => screen.queryByRole("textbox", { name: "Write a comment" })],
  ["comment delete", { comments: [ownComment] }, button("Delete")],
  ["artifact delete", { artifacts: [ownArtifact] }, button("Delete report.txt"), {}, /^Artifacts/],
  ["Suggest improvement", {}, button("Suggest improvement"), suggestionProps],
  ["admin release of another claim", { status: "in_progress", ...otherClaim }, button("Release (admin)")],
  [
    "admin release of the review claim",
    { status: "review", ...otherClaim, reviewClaimedByUserId: "u-3" },
    button("Release"),
  ],
];

describe("TaskDetail write controls", () => {
  it.each(WRITE_CONTROLS)(
    "%s: absent without write access, present with it",
    async (_label, taskOver, find, over = {}, reveal) => {
      for (const isProjectWrite of [false, true]) {
        render(<TaskDetail {...makeProps(makeTask(taskOver), { ...over, isProjectWrite })} />);
        if (reveal) await userEvent.click(screen.getByRole("button", { name: reveal }));
        if (isProjectWrite) expect(find()).toBeInTheDocument();
        else expect(find()).not.toBeInTheDocument();
        cleanup();
      }
    },
  );

  it("keeps releasing an own claim without write access", () => {
    render(<TaskDetail {...makeProps(makeTask({ status: "in_progress", ...ownClaim }))} />);
    expect(screen.getByRole("button", { name: "Release" })).toBeEnabled();
  });

  it("keeps comments and artifacts readable without write access", async () => {
    render(<TaskDetail {...makeProps(makeTask({ comments: [ownComment], artifacts: [ownArtifact] }))} />);
    expect(screen.getByText("My own note")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^Artifacts/ }));
    expect(screen.getByText("report.txt")).toBeInTheDocument();
  });

  it("drops the comment section without write access when there is nothing to read", () => {
    render(<TaskDetail {...makeProps(makeTask())} />);
    expect(screen.queryByRole("heading", { name: "Comments" })).not.toBeInTheDocument();
  });

  it("never opens the editor without write access", () => {
    render(<TaskDetail {...makeProps(makeTask(), { initialEditing: true })} />);
    fireEvent.keyDown(document.body, { key: "e" });
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Title" })).not.toBeInTheDocument();
  });
});

const ALL_LABELS = ["Goal", "Risk", "Agent Prompt"];

// [case, template fields, stored data, section shown, labels in view, labels in editor,
//  field to clear before saving and the spec data the save then sends]
const SPEC_CASES: Array<
  [
    string,
    TaskDetailProps["templateFields"],
    Task["templateData"],
    boolean,
    string[],
    string[],
    { label: string; saved: Task["templateData"] }?,
  ]
> = [
  ["no template, nothing filled", null, null, false, [], []],
  ["no template, only blank values", null, { goal: "" }, false, [], []],
  ["no template, filled fields", null, { risk: "r", agentPrompt: "p" }, true, ["Risk", "Agent Prompt"], ["Risk", "Agent Prompt"]],
  ["no template, only a task type", null, { taskType: "bugfix" }, true, [], []],
  ["template, nothing filled", { goal: true }, null, true, [], ["Goal"]],
  ["template plus a field it does not enable", { goal: true }, { risk: "r" }, true, ["Risk"], ["Goal", "Risk"]],
  [
    "clearing a filled field the template does not enable",
    { goal: true },
    { risk: "r", scope: "s" },
    true,
    ["Risk"],
    ["Goal", "Risk"],
    { label: "Risk", saved: { scope: "s" } },
  ],
];

describe("TaskDetail spec section", () => {
  it.each(SPEC_CASES)("%s", async (_case, templateFields, templateData, shown, viewLabels, editLabels, clear) => {
    const { container } = render(
      <TaskDetail {...makeProps(makeTask({ templateData }), { templateFields, isProjectWrite: true })} />,
    );
    const heading = () => screen.queryByRole("heading", { name: "Agent Template" });
    expect(Boolean(heading())).toBe(shown);
    for (const label of ALL_LABELS) {
      expect(Boolean(screen.queryByText(label))).toBe(viewLabels.includes(label));
    }
    // The confidence badge stays tied to a project template.
    expect(Boolean(container.querySelector(".td-conf-badge-row"))).toBe(templateFields !== null);

    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(Boolean(heading())).toBe(shown);
    for (const label of ALL_LABELS) {
      expect(Boolean(screen.queryByRole("textbox", { name: label }))).toBe(editLabels.includes(label));
    }

    if (clear) {
      await userEvent.clear(screen.getByRole("textbox", { name: clear.label }));
      expect(screen.getByRole("textbox", { name: clear.label })).toHaveValue("");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(vi.mocked(updateTask)).toHaveBeenCalledWith(
        "task-1",
        expect.objectContaining({ templateData: clear.saved }),
      );
    }
  });
});
