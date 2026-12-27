/** @vitest-environment jsdom */
/**
 * The short form in the views that show a due date or an expiry, with the
 * viewer west of UTC: a due date the viewer entered as Oct 25 is stored as
 * their local midnight and has to read back as Oct 25 in both task lists, and
 * a team invitation shows the same "Oct 25" it would show east of UTC.
 *
 * tests/unit/BoardA11y.test.tsx pins the board card east of UTC (Europe/Berlin)
 * and tests/unit/TaskDetail.dueDateRoundTrip.test.tsx the task sidebar; this
 * file covers the west side and the two views those files do not render. tests/unit/time.test.ts pins the formats themselves.
 * CI runs in UTC, where a stored local midnight is the same day in any format,
 * so the time zone and the clock (the year decides whether the short form
 * carries one) are pinned here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

process.env.TZ = "America/New_York";
const NOW = new Date("2026-06-15T09:00:00"); // local (America/New_York)
/** A due date entered here as Oct 25: local midnight, what the forms store. */
const DUE = new Date("2026-10-25T00:00:00").toISOString();

vi.mock("next/navigation", () => ({ useParams: () => ({ id: "p-1" }) }));
vi.mock("../../src/lib/api", async () => {
  const actual = await vi.importActual<typeof import("../../src/lib/api")>("../../src/lib/api");
  return {
    ...actual,
    getAvailableScopes: vi.fn().mockResolvedValue([]),
    getCurrentUser: vi.fn(),
    getProject: vi.fn(),
    listProjectMembers: vi.fn(),
    listProjectInvites: vi.fn(),
  };
});

import TaskListView from "../../src/components/dashboard/TaskListView";
import TeamInvitesSection from "../../src/components/settings/TeamInvitesSection";
import { TASK_PAGE_COLUMNS, type EnrichedTask } from "../../src/app/tasks/_components/columns";
import ApiTokensSection from "../../src/components/settings/ApiTokensSection";
import TaskArtifactsSection from "../../src/components/TaskArtifactsSection";
import ProjectMembersPage from "../../src/app/projects/[id]/members/page";
import {
  getCurrentUser,
  getProject,
  listProjectInvites,
  listProjectMembers,
  type Project,
  type ProjectInvite,
  type ProjectMember,
  type Task,
  type TaskArtifactMeta,
  type TeamInvite,
  type User,
} from "../../src/lib/api";

function task(over: Partial<Task> & { id: string; title: string }): EnrichedTask {
  return {
    projectId: "p-1",
    description: null,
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
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    attachments: [],
    projectName: "Demo project",
    ...over,
  } as EnrichedTask;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW.getTime(), shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("the /tasks list (west of UTC)", () => {
  it("shows the entered day in the Due column", () => {
    const col = TASK_PAGE_COLUMNS.find((c) => c.key === "due");
    if (!col?.render) throw new Error("due column has no render function");
    render(<>{col.render(task({ id: "t-1", title: "Ship it", dueAt: DUE }))}</>);
    expect(screen.getByText("Oct 25")).toBeInTheDocument();
  });
});

describe("the board's task list (west of UTC)", () => {
  it("shows the entered day in the Due column", () => {
    render(
      <TaskListView
        tasks={[task({ id: "t-1", title: "Ship it", dueAt: DUE })]}
        onSelectTask={() => {}}
        page={1}
        pageSize={20}
        onPageChange={() => {}}
      />,
    );
    expect(screen.getByText("Oct 25")).toBeInTheDocument();
  });
});

describe("the team invitation list (west of UTC)", () => {
  it("names the open-until day in the same short form", () => {
    const invite = {
      id: "inv-1",
      team: { id: "team-1", name: "Acme", slug: "acme" },
      role: "MEMBER",
      invitedBy: { id: "u-1", login: "lan", name: "Lan Nguyen" },
      expiresAt: DUE,
    } as unknown as TeamInvite;
    render(<TeamInvitesSection invites={[invite]} onResolved={() => {}} />);
    expect(screen.getByText(/Open until Oct 25/)).toBeInTheDocument();
  });
});

describe("the other views that show a date (west of UTC)", () => {
  it("shows the expiry of an API token in the short form", () => {
    render(
      <ApiTokensSection
        teams={[{ id: "team-1", name: "Acme", slug: "acme", role: "ADMIN", createdAt: DUE }]}
        selectedTeamId="team-1"
        initialTokens={[
          { id: "tok-1", name: "ci", scopes: [], expiresAt: DUE, lastUsedAt: null, createdAt: DUE },
        ]}
        reveals={{
          reveals: [],
          show: () => {},
          dismiss: () => {},
          unmask: () => {},
          startMask: () => {},
        }}
        onCreateFailed={() => {}}
        onCreatedAway={() => {}}
      />,
    );
    expect(screen.getByText(/expires Oct 25$/)).toBeInTheDocument();
  });

  it("shows the created time of an artifact in the absolute form", async () => {
    const artifact = {
      id: "ar-1",
      taskId: "t-1",
      type: "build_log",
      name: "plan",
      description: null,
      url: null,
      mimeType: null,
      sizeBytes: 0,
      createdByUserId: "u-1",
      createdByAgentId: null,
      createdAt: DUE,
      createdByUser: { id: "u-1", login: "lan", name: "Lan", avatarUrl: null },
    } as unknown as TaskArtifactMeta;
    render(
      <TaskArtifactsSection taskId="t-1" initial={[artifact]} user={null} canWrite onError={() => {}} />,
    );
    await userEvent.click(screen.getByRole("button", { name: /Artifacts/ }));
    expect(await screen.findByText(/October 25, 2026 at 12:00\sAM/)).toBeInTheDocument();
  });

  it("shows the joined day of a project member and the expiry of a project invite", async () => {
    const member = {
      id: "m-1",
      userId: "u-2",
      role: "PROJECT_CONTRIBUTOR",
      joinedAt: DUE,
      user: { id: "u-2", login: "ada", name: "Ada", avatarUrl: null },
    } as ProjectMember;
    const invite = {
      id: "inv-1",
      projectId: "p-1",
      role: "PROJECT_CONTRIBUTOR",
      createdById: "u-1",
      expiresAt: DUE,
      consumedAt: null,
      consumedById: null,
      createdAt: DUE,
      status: "pending",
    } as ProjectInvite;
    vi.mocked(getCurrentUser).mockResolvedValue({ id: "u-1", login: "lan" } as User);
    vi.mocked(getProject).mockResolvedValue({ id: "p-1", name: "Demo" } as Project);
    vi.mocked(listProjectMembers).mockResolvedValue([member]);
    vi.mocked(listProjectInvites).mockResolvedValue([invite]);
    const { container } = render(<ProjectMembersPage />);
    await screen.findByText(/Joined Oct 25$/);
    expect(
      within(container.querySelector(".mem-invite-meta") as HTMLElement).getByText(
        /Expires October 25, 2026 at 12:00\sAM/,
      ),
    ).toBeInTheDocument();
  });
});
