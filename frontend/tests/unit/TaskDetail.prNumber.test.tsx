/** @vitest-environment jsdom */
/**
 * Which PR number the edit form sends with the PR URL. The form has no number
 * field: it derives the number from a changed github.com link and otherwise
 * leaves it out, so a link on another host can be saved. No other TaskDetail
 * test covers the PR fields of a save.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../src/lib/api", () => ({
  updateTask: vi.fn(),
}));

import TaskDetail from "../../src/components/TaskDetail";
import { updateTask } from "../../src/lib/api";
import type { Task } from "../../src/lib/api";
import { waitForCall } from "./helpers/waitForCall";

const updateTaskMock = vi.mocked(updateTask);

afterEach(() => {
  cleanup();
  updateTaskMock.mockReset();
});

const STORED = "https://github.com/acme/thing/pull/7";

const task = {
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
  prUrl: STORED,
  prNumber: 7,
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

describe("TaskDetail PR number", () => {
  // `sent` is the prNumber in the payload; "none" when the key is left out.
  it.each<[string, string, number | null | "none"]>([
    ["a new github.com link", "https://github.com/acme/thing/pull/8", 8],
    ["a new link on www with a sub page", "https://www.github.com/acme/thing/pull/8/files", 8],
    ["a link on another host", "https://ghe.example.com/acme/thing/pull/8", "none"],
    ["a github.com link that names no pull request", "https://github.com/acme/thing/issues/8", "none"],
    ["the stored link", STORED, "none"],
    ["no link", "", null],
  ])("with %s", async (_name, typed, sent) => {
    updateTaskMock.mockResolvedValue(task);
    render(<TaskDetail task={task} {...baseProps} initialEditing />);

    fireEvent.change(screen.getByPlaceholderText("https://github.com/owner/repo/pull/123"), { target: { value: typed } });
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    const calls = await waitForCall(updateTaskMock);
    const payload = calls[0]![1] as Record<string, unknown>;
    expect(payload.prUrl).toBe(typed || null);
    expect("prNumber" in payload ? payload.prNumber : "none").toBe(sent);
  });
});
