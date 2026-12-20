/** @vitest-environment jsdom */
/**
 * The short form in the views that show a due date or an expiry, with the
 * viewer west of UTC: a due date the viewer entered as Oct 25 is stored as
 * their local midnight and has to read back as Oct 25 in both task lists, and
 * a team invitation shows the same "Oct 25" it would show east of UTC.
 *
 * Tests/unit/BoardA11y.test.tsx pins the board card and the task sidebar east
 * of UTC (Europe/Berlin); this file covers the west side and the two views
 * that file does not render. tests/unit/time.test.ts pins the formats themselves.
 * CI runs in UTC, where a stored local midnight is the same day in any format,
 * so the time zone and the clock (the year decides whether the short form
 * carries one) are pinned here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

process.env.TZ = "America/New_York";
const NOW = new Date("2026-06-15T09:00:00"); // local (America/New_York)
/** A due date entered here as Oct 25: local midnight, what the forms store. */
const DUE = new Date("2026-10-25T00:00:00").toISOString();

import TaskListView from "../../src/components/dashboard/TaskListView";
import TeamInvitesSection from "../../src/components/settings/TeamInvitesSection";
import { TASK_PAGE_COLUMNS, type EnrichedTask } from "../../src/app/tasks/_components/columns";
import type { Task, TeamInvite } from "../../src/lib/api";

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
