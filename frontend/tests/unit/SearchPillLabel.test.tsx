/** @vitest-environment jsdom */
/**
 * The board and /tasks search pill is a <label class="db-search"> wrapping the
 * input, so a tap anywhere in the pill (the icon, the key hint, the empty row
 * above or below the text) focuses the input through native label activation,
 * with no click handler.
 *
 * Pins per page: the wrapper is a label with the class, it holds the input,
 * `input.labels` is exactly that one label, the accessible name is still
 * exactly "Search tasks" (the aria-label wins over the label's "/" text), and
 * focusing by clicking the pill's non-input edge works.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Project, Team, Task, User } from "../../src/lib/api";

const routerMocks = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => routerMocks,
  useParams: () => ({ id: "p-1" }),
  usePathname: () => "/tasks",
  useSearchParams: () => new URLSearchParams(""),
}));

vi.mock("../../src/lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/api")>("../../src/lib/api");
  return {
    ...actual,
    getCurrentUser: vi.fn(),
    getTeams: vi.fn(),
    getProjects: vi.fn(),
    getProject: vi.fn(),
    getTasks: vi.fn(),
    getTask: vi.fn(),
    getTeamTasks: vi.fn(),
    getEffectiveWorkflow: vi.fn(),
    getWorkflows: vi.fn(),
  };
});

vi.mock("../../src/components/tasks/NewTaskFlow", () => ({ default: () => null }));

import ProjectBoardPage from "../../src/app/projects/[id]/board/page";
import TasksPageRaw from "../../src/app/tasks/page";
import { ToastProvider } from "../../src/components/ui/Toast";
import { withTeamList } from "./helpers/withTeamList";
const TasksPage = withTeamList(TasksPageRaw);
import {
  getCurrentUser,
  getTeams,
  getProjects,
  getProject,
  getTasks,
  getTeamTasks,
  getEffectiveWorkflow,
  getWorkflows,
} from "../../src/lib/api";

const USER = { id: "u-1", login: "lan", name: "Lan" } as User;
const TEAM = { id: "t1", name: "Pandora", slug: "pandora", role: "ADMIN", createdAt: "x" } as Team;
const PROJECT = {
  id: "p-1",
  teamId: "t1",
  name: "Project One",
  slug: "project-one",
  governanceMode: "AUTONOMOUS",
  accessRole: "ADMIN",
} as unknown as Project;

const TASK = {
  id: "a-1",
  title: "Alpha retry",
  status: "open",
  projectId: "p-1",
  description: null,
  priority: "MEDIUM",
  templateData: null,
  claimedByUserId: null,
  claimedByAgentId: null,
  dueAt: null,
  branchName: null,
  prUrl: null,
  prNumber: null,
  result: null,
  labels: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
} as unknown as Task;

function mockApi() {
  vi.mocked(getCurrentUser).mockResolvedValue(USER);
  vi.mocked(getTeams).mockResolvedValue([TEAM]);
  vi.mocked(getProjects).mockResolvedValue([]);
  vi.mocked(getProject).mockResolvedValue(PROJECT);
  vi.mocked(getTasks).mockResolvedValue([TASK]);
  vi.mocked(getTeamTasks).mockResolvedValue({
    tasks: [TASK],
    projects: [{ id: "p-1", name: "Project One", slug: "project-one", accessSource: "team" }],
    counts: { open: 1, review: 0, done: 0, priority: 0, mine: 0, total: 1 },
    filteredTotal: 1,
  } as never);
  vi.mocked(getEffectiveWorkflow).mockResolvedValue({
    id: "wf-1",
    name: "Default",
    isDefault: true,
    states: [
      { name: "backlog", terminal: false, initial: true, review: false },
      { name: "open", terminal: false, initial: false, review: false },
      { name: "review", terminal: false, initial: false, review: true },
      { name: "done", terminal: true, initial: false, review: false },
    ],
    transitions: [],
  } as never);
  vi.mocked(getWorkflows).mockResolvedValue([] as never);
}

/** The pill and its input, with the four pins every page must satisfy. */
function expectSearchPill(): HTMLElement {
  const input = screen.getByRole("searchbox", { name: "Search tasks" }) as HTMLInputElement;
  const pill = input.closest("label.db-search");
  expect(pill, "the wrapper is a <label class=\"db-search\">").not.toBeNull();
  expect(input.labels?.length).toBe(1);
  expect(input.labels?.[0]).toBe(pill);
  // No second labelled control inside the pill, and no htmlFor hijack.
  expect(pill!.querySelectorAll("input, select, textarea, button")).toHaveLength(1);
  expect(pill).not.toHaveAttribute("for");
  expect(input.getAttribute("aria-label")).toBe("Search tasks");
  return pill as HTMLElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApi();
  window.localStorage.clear();
});
afterEach(cleanup);

describe("board search pill is a label", () => {
  it("wraps the input in the pill and keeps the accessible name", async () => {
    window.history.replaceState({}, "", "/projects/p-1/board");
    render(
      <ToastProvider>
        <ProjectBoardPage />
      </ToastProvider>,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: /new task/i })).toBeEnabled());
    expectSearchPill();
  });

  it("focuses the input when the pill is clicked on its key-hint edge", async () => {
    window.history.replaceState({}, "", "/projects/p-1/board");
    render(
      <ToastProvider>
        <ProjectBoardPage />
      </ToastProvider>,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: /new task/i })).toBeEnabled());
    const pill = expectSearchPill();
    const input = screen.getByRole("searchbox", { name: "Search tasks" });
    expect(input).not.toHaveFocus();
    await userEvent.click(within(pill).getByText("/"));
    expect(input).toHaveFocus();
  });
});

describe("/tasks search pill is a label", () => {
  it("wraps the input in the pill and keeps the accessible name", async () => {
    window.history.replaceState({}, "", "/tasks");
    render(<TasksPage />);
    await waitFor(() => expect(screen.getByRole("searchbox", { name: "Search tasks" })).toBeInTheDocument());
    expectSearchPill();
  });

  it("focuses the input when the pill is clicked on its key-hint edge", async () => {
    window.history.replaceState({}, "", "/tasks");
    render(<TasksPage />);
    await waitFor(() => expect(screen.getByRole("searchbox", { name: "Search tasks" })).toBeInTheDocument());
    const pill = expectSearchPill();
    const input = screen.getByRole("searchbox", { name: "Search tasks" });
    expect(input).not.toHaveFocus();
    await userEvent.click(within(pill).getByText("/"));
    expect(input).toHaveFocus();
  });
});
