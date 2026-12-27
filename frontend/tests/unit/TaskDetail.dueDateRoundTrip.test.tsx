/** @vitest-environment jsdom */
/**
 * The due date round trip of the edit form (the part of the one-date-format
 * change that touches stored data): opening a task whose due date was entered
 * as Oct 25 shows that day in the date field and in the sidebar, and saving a
 * different field leaves the stored due date out of the payload (it is sent
 * only when the day in the field changed or was cleared).
 *
 * Before, the field cut the UTC string of the stored instant and every save
 * sent it back, so east of UTC it showed the day before and every save moved
 * the stored due date one day earlier. CI runs in UTC, where neither shows up,
 * so each case here sets its own time zone on both sides of UTC.
 * tests/unit/BoardA11y.test.tsx pins the board card, tests/unit/time.test.ts
 * pins the formats themselves.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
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
  isProjectWrite: true,
  onUpdate: () => {},
  onDelete: () => {},
  onClose: () => {},
  onError: () => {},
};

// Far enough ahead that it is never the current year, so the short form always
// carries the year and no case needs a pinned clock.
const DAY = "2035-10-25";

async function saveAfterTitleEdit(task: Task, beforeSave?: () => void) {
  updateTaskMock.mockResolvedValue(task);
  render(<TaskDetail task={task} {...baseProps} initialEditing />);
  beforeSave?.();
  await userEvent.type(screen.getByDisplayValue("Fix the thing"), " too");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  const calls = await waitForCall(updateTaskMock);
  expect(updateTaskMock).toHaveBeenCalledTimes(1);
  return calls[0]![1] as Record<string, unknown>;
}

describe("TaskDetail due date round trip", () => {
  it.each([
    ["Europe/Berlin (east of UTC)", "Europe/Berlin"],
    ["America/New_York (west of UTC)", "America/New_York"],
    ["UTC (the CI zone)", "UTC"],
  ])("shows the day and leaves the stored instant alone in %s", async (_label, tz) => {
    process.env.TZ = tz;
    const stored = new Date(`${DAY}T00:00:00`).toISOString();

    const payload = await saveAfterTitleEdit(makeTask(stored), () => {
      expect(screen.getByLabelText("Due Date")).toHaveValue(DAY);
      expect(document.querySelector(".td-due-val")).toHaveTextContent("Oct 25, 2035");
      // The sidebar's created date goes through the same short form.
      expect(screen.getByText("May 1, 2019")).toBeInTheDocument();
    });
    expect("dueAt" in payload).toBe(false);
  });

  it.each([
    // Entered in Berlin as Oct 25: a New York viewer reads Oct 24 and must
    // not rewrite it to New York midnight.
    ["entered in Berlin, saved in New York", "America/New_York", "2035-10-24T22:00:00.000Z"],
    ["entered in New York, saved in Berlin", "Europe/Berlin", "2035-10-25T04:00:00.000Z"],
    ["set through the API at UTC midnight", "Europe/Berlin", "2035-10-25T00:00:00.000Z"],
    ["with a time of day", "America/New_York", "2035-10-25T15:30:00.000Z"],
  ])("does not send dueAt for an unchanged field: %s", async (_label, tz, stored) => {
    process.env.TZ = tz;

    const payload = await saveAfterTitleEdit(makeTask(stored));

    expect("dueAt" in payload).toBe(false);
  });

  it.each([
    ["Europe/Berlin", "2035-10-24T22:00:00.000Z", "2035-10-25T22:00:00.000Z"],
    ["America/New_York", "2035-10-25T04:00:00.000Z", "2035-10-26T04:00:00.000Z"],
  ])("sends local midnight of a changed day in %s", async (tz, stored, expected) => {
    process.env.TZ = tz;
    updateTaskMock.mockResolvedValue(makeTask(stored));
    render(<TaskDetail task={makeTask(stored)} {...baseProps} initialEditing />);

    fireEvent.change(screen.getByLabelText("Due Date"), { target: { value: "2035-10-26" } });
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    const calls = await waitForCall(updateTaskMock);
    expect(calls[0]![1]?.dueAt).toBe(expected);
  });

  it.each([
    ["untouched", null, false],
    ["with another day typed in", "2035-10-26", true],
    ["cleared", "", true],
  ])("asks before closing the edit form east of UTC: due date %s", async (_label, typed, prompts) => {
    process.env.TZ = "Europe/Berlin";
    const stored = new Date(`${DAY}T00:00:00`).toISOString();
    render(<TaskDetail task={makeTask(stored)} {...baseProps} initialEditing />);

    if (typed !== null) fireEvent.change(screen.getByLabelText("Due Date"), { target: { value: typed } });
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByText("Discard changes?") !== null).toBe(prompts);
  });

  it("sends null when the field is cleared", async () => {
    process.env.TZ = "Europe/Berlin";
    const stored = new Date(`${DAY}T00:00:00`).toISOString();
    updateTaskMock.mockResolvedValue(makeTask(stored));
    render(<TaskDetail task={makeTask(stored)} {...baseProps} initialEditing />);

    fireEvent.change(screen.getByLabelText("Due Date"), { target: { value: "" } });
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    const calls = await waitForCall(updateTaskMock);
    expect(calls[0]![1]).toHaveProperty("dueAt", null);
  });
});
