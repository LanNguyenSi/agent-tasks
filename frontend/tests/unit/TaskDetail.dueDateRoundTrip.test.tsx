/** @vitest-environment jsdom */
/**
 * The due date round trip of the edit form (the part of the one-date-format
 * change that touches stored data): opening a task whose due date was entered
 * as Oct 25 shows that day in the date field and in the sidebar, and saving a
 * different field sends the stored due date back unchanged.
 *
 * Before, the field cut the UTC string of the stored instant, so east of UTC
 * it showed the day before and every save moved the stored due date one day
 * earlier. CI runs in UTC, where neither shows up, so each case here sets its
 * own time zone on both sides of UTC. Tests/unit/BoardA11y.test.tsx pins the
 * board card, tests/unit/time.test.ts pins the formats themselves.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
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
import { updateTask } from "../../src/lib/api";
import type { Task } from "../../src/lib/api";
import { waitForCall } from "./helpers/waitForCall";

const updateTaskMock = vi.mocked(updateTask);

const ORIGINAL_TZ = process.env.TZ;

afterEach(() => {
  cleanup();
  updateTaskMock.mockReset();
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

function makeTask(dueAt: string): Task {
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
    dueAt,
    branchName: null,
    prUrl: null,
    prNumber: null,
    result: null,
    externalRef: null,
    labels: [],
    createdAt: "2019-05-01T12:00:00.000Z",
    updatedAt: "2026-05-01T00:00:00.000Z",
    attachments: [],
    artifacts: [],
    comments: [],
    blockedBy: [],
    blocks: [],
  } as Task;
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

// Far enough ahead that it is never the current year, so the short form always
// carries the year and no case needs a pinned clock.
const DAY = "2035-10-25";

describe("TaskDetail due date round trip", () => {
  it.each([
    ["Europe/Berlin (east of UTC)", "Europe/Berlin"],
    ["America/New_York (west of UTC)", "America/New_York"],
    ["UTC (the CI zone)", "UTC"],
  ])("keeps the day and the stored instant in %s", async (_label, tz) => {
    process.env.TZ = tz;
    // The instant the form stores for a date typed as Oct 25 here: local
    // midnight, which is a different instant in every zone.
    const stored = new Date(`${DAY}T00:00:00`).toISOString();
    updateTaskMock.mockResolvedValue(makeTask(stored));

    render(<TaskDetail task={makeTask(stored)} {...baseProps} initialEditing />);

    expect(screen.getByLabelText("Due Date")).toHaveValue(DAY);
    expect(document.querySelector(".td-due-val")).toHaveTextContent("Oct 25, 2035");
    // The sidebar's created date goes through the same short form.
    expect(screen.getByText("May 1, 2019")).toBeInTheDocument();

    await userEvent.type(screen.getByDisplayValue("Fix the thing"), " too");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(updateTaskMock).toHaveBeenCalledTimes(1);
    const calls = await waitForCall(updateTaskMock);
    expect(calls[0]![1]?.dueAt).toBe(stored);
  });
});
