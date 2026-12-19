/** @vitest-environment jsdom */
/**
 * /tasks page -- keyboard focus when a row action drops its row
 * (row-action focus recovery, src/app/tasks/page.tsx + the row menu in
 * _components/columns.tsx).
 *
 * The row menu returns focus to its trigger when an item runs. When the
 * refreshed list drops the actioned row (Promote while the Backlog chip
 * filters, Move to backlog under the Open chip, Discard through the confirm
 * dialog), that trigger unmounts, so the page hands focus over instead of
 * letting it fall to the document body:
 *   - row gone, rows left      -> the next row's trigger (the one occupying
 *                                 the removed row's slot), or the previous
 *                                 row's trigger when it was the last row;
 *   - row gone, table now empty -> the results region (.tasks-table-region);
 *   - row still in the refreshed list -> focus stays on its own trigger;
 *   - focus moved elsewhere before the refresh lands -> stays where it is.
 * The hand-off runs from an effect after the commit that removed the row,
 * never from a timer scheduled next to setLoaded: a real browser fires such
 * a timer before React commits, while the actioned trigger is still mounted
 * and focused, and the "focus on the body" guard would then give up forever
 * (the "browser ordering" test pins exactly that window). A pending recovery
 * is consumed only by the action's own refresh (the fetch running under the
 * retryToken it bumped; a filter change must not consume it) and is dropped
 * when the action fails.
 * Actions on different rows can overlap: each row keeps its own busy state and
 * its own pending recovery, whichever order they settle in and whether their
 * refreshes are one or two. The slot is measured against the list shown
 * before the refresh, so a row that left earlier does not shift it.
 * The fake API drops the row from every list response after its PATCH, which
 * is what a filtered refresh does in the app.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, act } from "@testing-library/react";
import { waitForCall } from "./helpers/waitForCall";
import userEvent from "@testing-library/user-event";
import type { Task, User, Team, TeamTasksProject } from "../../src/lib/api";

vi.mock("next/navigation", async () => {
  const m = await import("../setup/fakeNavigation");
  return {
    usePathname: m.usePathname,
    useRouter: m.useRouter,
    useSearchParams: m.useSearchParams,
  };
});

vi.mock("../../src/lib/api", () => ({
  getCurrentUser: vi.fn(),
  getTeams: vi.fn(),
  getTeamTasks: vi.fn(),
  updateTask: vi.fn(),
}));

// The create flow is only a retryToken bump away (onTaskCreated); capture
// its props so a test can start a refresh the way a create would, without
// mounting the flow.
const createFlow = vi.hoisted(() => ({ onTaskCreated: null as null | (() => void) }));
vi.mock("../../src/components/tasks/NewTaskFlow", () => ({
  default: (props: { onTaskCreated?: () => void }) => {
    createFlow.onTaskCreated = props.onTaskCreated ?? null;
    return null;
  },
}));

import TasksPageRaw from "../../src/app/tasks/page";
import { DEMOTE_LABEL } from "../../src/lib/backlogDemote";
import { withTeamList } from "./helpers/withTeamList";
const TasksPage = withTeamList(TasksPageRaw);
import { nav } from "../setup/fakeNavigation";
import { getCurrentUser, getTeams, getTeamTasks, updateTask } from "../../src/lib/api";

const mockGetCurrentUser = vi.mocked(getCurrentUser);
const mockGetTeams = vi.mocked(getTeams);
const mockGetTeamTasks = vi.mocked(getTeamTasks);
const mockUpdateTask = vi.mocked(updateTask);

const USER: User = {
  id: "u-1",
  login: "lan",
  name: "Lan",
  avatarUrl: null,
  email: null,
  githubConnected: false,
  allowAgentPrCreate: false,
  allowAgentPrMerge: false,
  allowAgentPrComment: false,
};
const TEAM: Team = { id: "team-1", name: "Pandora", slug: "pandora", role: "ADMIN", createdAt: "2026-01-01T00:00:00Z" };
const PROJECT: TeamTasksProject = { id: "proj-1", name: "Agent Tasks", slug: "agent-tasks", accessSource: "team" };

function makeTask(over: Partial<Task> & { id: string; title: string }): Task {
  return {
    projectId: "proj-1",
    status: "backlog",
    description: null,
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
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
    attachments: [],
    ...over,
  };
}

function listResponse(tasks: Task[]) {
  return {
    tasks,
    projects: [PROJECT],
    counts: { open: 0, review: 0, done: 0, priority: 0, mine: 0, total: tasks.length },
    filteredTotal: tasks.length,
  };
}

function trigger(title: string): HTMLElement {
  return screen.getByRole("button", { name: `Actions for ${title}` });
}

/** Open a row's "..." menu and run one item (the panel renders in a portal).
 *  The first trigger lookup also waits for the initial list to render. */
async function runRowAction(title: string, item: string): Promise<void> {
  await userEvent.click(await screen.findByRole("button", { name: `Actions for ${title}` }));
  await userEvent.click(await screen.findByRole("menuitem", { name: item }));
}

/** Let any queued fetch commit and its effect run. */
async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 50));
}

beforeEach(() => {
  vi.clearAllMocks();
  nav.reset("/tasks?status=backlog");
  createFlow.onTaskCreated = null;
  mockGetCurrentUser.mockResolvedValue(USER);
  mockGetTeams.mockResolvedValue([TEAM]);
});

afterEach(cleanup);

describe("/tasks row action dropping its row: focus recovery", () => {
  it("focuses the next row's trigger when the actioned row leaves the list", async () => {
    const a = makeTask({ id: "t-a", title: "Row A" });
    const b = makeTask({ id: "t-b", title: "Row B" });
    const c = makeTask({ id: "t-c", title: "Row C" });
    mockGetTeamTasks
      .mockResolvedValueOnce(listResponse([a, b, c]))
      .mockResolvedValue(listResponse([b, c]));
    mockUpdateTask.mockResolvedValue({ ...a, status: "open" });

    render(<TasksPage />);
    await runRowAction("Row A", "Promote");

    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
    // Still there after the recovery window: the next row, not a later one.
    await settle();
    expect(trigger("Row B")).toHaveFocus();
    expect(trigger("Row C")).not.toHaveFocus();
  });

  it("focuses the previous row's trigger when the last row leaves the list", async () => {
    const a = makeTask({ id: "t-a", title: "Row A" });
    const b = makeTask({ id: "t-b", title: "Row B" });
    const c = makeTask({ id: "t-c", title: "Row C" });
    mockGetTeamTasks
      .mockResolvedValueOnce(listResponse([a, b, c]))
      .mockResolvedValue(listResponse([a, b]));
    mockUpdateTask.mockResolvedValue({ ...c, status: "open" });

    render(<TasksPage />);
    await runRowAction("Row C", "Promote");

    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
    await settle();
    expect(trigger("Row B")).toHaveFocus();
  });

  it("focuses the results region when the actioned row was the only row", async () => {
    const a = makeTask({ id: "t-a", title: "Row A" });
    mockGetTeamTasks
      .mockResolvedValueOnce(listResponse([a]))
      .mockResolvedValue(listResponse([]));
    mockUpdateTask.mockResolvedValue({ ...a, status: "open" });

    render(<TasksPage />);
    await runRowAction("Row A", "Promote");

    await waitFor(() => expect(document.querySelector(".tasks-table-region")).toHaveFocus());
  });

  it("keeps focus on its own trigger when the row stays in the refreshed list", async () => {
    const a = makeTask({ id: "t-a", title: "Row A" });
    const b = makeTask({ id: "t-b", title: "Row B" });
    mockGetTeamTasks.mockResolvedValue(listResponse([a, b]));
    mockUpdateTask.mockResolvedValue({ ...a, status: "open" });

    render(<TasksPage />);
    await screen.findByRole("button", { name: "Actions for Row A" });
    // The initial load focuses nothing: recovery only ever acts after an action.
    expect(document.activeElement).toBe(document.body);

    await runRowAction("Row A", "Promote");

    // The action completed and the list refreshed (the row is still there,
    // now open), and focus never left the row's own trigger.
    await waitFor(() => expect(mockUpdateTask).toHaveBeenCalledWith("t-a", { status: "open" }));
    expect((await waitForCall(mockGetTeamTasks, { times: 2 })).length).toBeGreaterThanOrEqual(2);
    await settle();
    expect(trigger("Row A")).toHaveFocus();
  });

  it("runs the recovery from the post-commit effect, not from a fetch-scheduled timer (browser ordering)", async () => {
    const a = makeTask({ id: "t-a", title: "Row A" });
    const b = makeTask({ id: "t-b", title: "Row B" });
    let resolveList!: (value: never) => void;
    mockGetTeamTasks
      .mockResolvedValueOnce(listResponse([a, b]))
      .mockImplementationOnce(() => new Promise<never>((r) => (resolveList = r)));
    mockUpdateTask.mockResolvedValue({ ...a, status: "open" });

    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    await waitFor(() => expect(mockGetTeamTasks).toHaveBeenCalledTimes(2));
    expect(trigger("Row A")).toHaveFocus();

    // A real browser fires a setTimeout(0) scheduled next to setLoaded
    // before React commits the new list. Recreate that window: capture
    // every timer the refresh callback starts instead of scheduling it,
    // resolve the refreshed list, let the fetch callback run without
    // letting the commit be delivered, and fire the timers there. The
    // actioned trigger is still mounted and focused in that window, so a
    // timer-based recovery gives up on its "focus on the body" guard and
    // leaves focus on the body once the commit lands.
    const timers: Array<() => void> = [];
    const spy = vi.spyOn(window, "setTimeout").mockImplementation(((fn: () => void) => {
      timers.push(fn);
      return 0;
    }) as unknown as typeof window.setTimeout);
    try {
      await act(async () => {
        resolveList(listResponse([b]) as never);
        // The fetch continuation (setLoaded + anything it schedules) runs on
        // these microtask turns; the commit goes through the task queue,
        // which this synchronous stretch does not yield to.
        await Promise.resolve();
        await Promise.resolve();
        expect(trigger("Row A")).toBeInTheDocument();
        expect(document.activeElement).toBe(trigger("Row A"));
        for (const fn of timers) fn();
      });
    } finally {
      spy.mockRestore();
    }

    // The commit ran at the end of the act: the row is gone, and the effect
    // moved focus to the next row's trigger.
    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
  });

  it("leaves focus where the user moved it before the refreshed list lands", async () => {
    const a = makeTask({ id: "t-a", title: "Row A" });
    const b = makeTask({ id: "t-b", title: "Row B" });
    let resolveList!: (value: never) => void;
    mockGetTeamTasks
      .mockResolvedValueOnce(listResponse([a, b]))
      .mockImplementationOnce(() => new Promise<never>((r) => (resolveList = r)));
    mockUpdateTask.mockResolvedValue({ ...a, status: "open" });

    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    await waitFor(() => expect(mockGetTeamTasks).toHaveBeenCalledTimes(2));

    // The user tabs to the search field while the refresh is in flight.
    const search = document.querySelector(".db-search-input") as HTMLElement;
    search.focus();
    await act(async () => {
      resolveList(listResponse([b]) as never);
      await Promise.resolve();
    });
    await settle();

    expect(search).toHaveFocus();
    expect(trigger("Row B")).not.toHaveFocus();

    // The recovery ended with that list: focus the user later drops onto the
    // body is not pulled to a row by the next commit either.
    act(() => search.blur());
    act(() => createFlow.onTaskCreated?.());
    await waitFor(() => expect(mockGetTeamTasks).toHaveBeenCalledTimes(3));
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("recovers focus after Move to backlog drops the row (Open view)", async () => {
    nav.reset("/tasks?status=open");
    const a = makeTask({ id: "t-a", title: "Row A", status: "open" });
    const b = makeTask({ id: "t-b", title: "Row B", status: "open" });
    mockGetTeamTasks
      .mockResolvedValueOnce(listResponse([a, b]))
      .mockResolvedValue(listResponse([a]));
    mockUpdateTask.mockResolvedValue({ ...b, status: "backlog" });

    render(<TasksPage />);
    await runRowAction("Row B", DEMOTE_LABEL);

    await waitFor(() => expect(mockUpdateTask).toHaveBeenCalledWith("t-b", { status: "backlog" }));
    // The demoted row was the last one: focus goes to the previous trigger.
    await waitFor(() => expect(trigger("Row A")).toHaveFocus());
  });

  it("recovers focus after Discard through the confirm dialog drops the row", async () => {
    const a = makeTask({ id: "t-a", title: "Row A" });
    const b = makeTask({ id: "t-b", title: "Row B" });
    mockGetTeamTasks
      .mockResolvedValueOnce(listResponse([a, b]))
      .mockResolvedValue(listResponse([b]));
    mockUpdateTask.mockResolvedValue({ ...a, status: "abandoned" });

    render(<TasksPage />);
    await runRowAction("Row A", "Discard");
    await userEvent.click(await screen.findByRole("button", { name: "Discard task" }));

    await waitFor(() => expect(mockUpdateTask).toHaveBeenCalledWith("t-a", { status: "abandoned" }));
    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
  });

  it("a filter-change fetch that completes first does not consume the recovery", async () => {
    const a = makeTask({ id: "t-a", title: "Row A" });
    const b = makeTask({ id: "t-b", title: "Row B" });
    let resolvePatch!: (value: never) => void;
    mockGetTeamTasks
      .mockResolvedValueOnce(listResponse([a, b])) // initial load
      .mockResolvedValueOnce(listResponse([a, b])) // the filter-change fetch: Row A still there
      .mockResolvedValue(listResponse([b]));       // the action's own refresh: Row A gone
    mockUpdateTask.mockImplementation(() => new Promise<never>((r) => (resolvePatch = r)));

    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    await waitFor(() => expect(mockUpdateTask).toHaveBeenCalled());

    // A priority chip is toggled while the PATCH is in flight; its fetch
    // completes first but ran under the retryToken the action has not
    // bumped, so it is not the action's refresh and must leave the pending
    // recovery alone.
    await act(async () => {
      nav.replace("/tasks?status=backlog&priority=HIGH");
    });
    await waitFor(() => expect(mockGetTeamTasks).toHaveBeenCalledTimes(2));
    expect(trigger("Row A")).toHaveFocus();

    await act(async () => {
      resolvePatch({ ...a, status: "open" } as never);
    });
    await waitFor(() => expect(mockGetTeamTasks).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
  });

  it("a list fetched before the action succeeded, accepted right after it, does not consume the recovery", async () => {
    const a = makeTask({ id: "t-a", title: "Row A" });
    const b = makeTask({ id: "t-b", title: "Row B" });
    let resolvePatch!: (value: never) => void;
    let resolveStale!: (value: never) => void;
    mockGetTeamTasks
      .mockResolvedValueOnce(listResponse([a, b])) // initial load
      .mockImplementationOnce(() => new Promise<never>((r) => (resolveStale = r))) // filter-change fetch
      .mockResolvedValue(listResponse([b]));       // the action's own refresh: Row A gone
    mockUpdateTask.mockImplementation(() => new Promise<never>((r) => (resolvePatch = r)));

    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    await act(async () => {
      nav.replace("/tasks?status=backlog&priority=HIGH");
    });
    await waitFor(() => expect(mockGetTeamTasks).toHaveBeenCalledTimes(2));

    // The action succeeds and the older list lands in the same turn, before
    // the refresh the success started has run: that list still shows Row A
    // (it predates the PATCH) and must not count as the action's refresh.
    await act(async () => {
      resolvePatch({ ...a, status: "open" } as never);
      resolveStale(listResponse([a, b]) as never);
    });
    await waitFor(() => expect(mockGetTeamTasks).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
  });

  // A failed action never drops its row, so it must leave no pending
  // recovery behind: a later refresh running under the token the failed
  // action bumped (here the create flow's onTaskCreated bump) must not hand
  // focus to the row that took the failed action's slot.
  async function failedActionLeavesNoRecovery(
    url: string,
    rows: () => Task[],
    action: () => Promise<void>,
  ): Promise<void> {
    nav.reset(url);
    mockGetTeamTasks
      .mockResolvedValueOnce(listResponse(rows()))
      .mockResolvedValue(listResponse(rows().slice(1)));
    mockUpdateTask.mockRejectedValue(new Error("Backend says no"));
    render(<TasksPage />);
    await screen.findByRole("button", { name: "Actions for Row A" });

    await action();

    expect(await screen.findByText("Action failed")).toBeInTheDocument();
    // Focus moves off the page, then a token-matching refresh drops Row A.
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    act(() => createFlow.onTaskCreated?.());
    await waitFor(() => expect(mockGetTeamTasks).toHaveBeenCalledTimes(2));
    await settle();
    expect(screen.queryByRole("button", { name: "Actions for Row A" })).toBeNull();
    expect(document.activeElement).toBe(document.body);
  }

  it("a failed Promote leaves no pending recovery behind", async () => {
    await failedActionLeavesNoRecovery("/tasks?status=backlog", defaultRows, () =>
      runRowAction("Row A", "Promote"),
    );
  });

  it("a failed Move to backlog leaves no pending recovery behind", async () => {
    await failedActionLeavesNoRecovery(
      "/tasks?status=open",
      () => defaultRows("open"),
      () => runRowAction("Row A", DEMOTE_LABEL),
    );
  });

  it("a failed Discard leaves no pending recovery behind", async () => {
    await failedActionLeavesNoRecovery("/tasks?status=backlog", defaultRows, async () => {
      await runRowAction("Row A", "Discard");
      await userEvent.click(await screen.findByRole("button", { name: "Discard task" }));
    });
  });
});

describe("/tasks overlapping row actions", () => {
  // Row X has no row actions (in progress) and sits above the actioned rows,
  // like the in-progress rows of a mixed list: it must not shift any slot.
  const X = makeTask({ id: "t-x", title: "Row X", status: "in_progress" });
  const FIVE = ["A", "B", "C", "D", "E"].map((l) => makeTask({ id: `t-${l.toLowerCase()}`, title: `Row ${l}` }));
  const ROWS = [X, ...FIVE];
  const idOf = (letter: string) => `t-${letter.toLowerCase()}`;

  /**
   * A server whose list drops a row once its PATCH is applied. A PATCH can be
   * applied before its answer arrives (apply), or both at once (done).
   */
  function fakeServer(initial: Task[]) {
    const gone = new Set<string>();
    const inFlight = new Map<string, { done: (drop?: boolean) => void; fail: (message: string) => void }>();
    const server = {
      rows: initial,
      inFlight,
      lists: 0,
      apply: (id: string) => void gone.add(id),
      unapply: (id: string) => void gone.delete(id),
      release: null as null | (() => void),
      holdNext: false,
    };
    mockGetTeamTasks.mockImplementation(async () => {
      server.lists += 1;
      if (server.holdNext) {
        server.holdNext = false;
        await new Promise<void>((resolve) => (server.release = resolve));
      }
      return listResponse(server.rows.filter((r) => !gone.has(r.id)));
    });
    mockUpdateTask.mockImplementation(
      (id: string) =>
        new Promise<Task>((resolve, reject) => {
          inFlight.set(id, {
            done: (drop = true) => {
              if (drop) gone.add(id);
              resolve({ ...server.rows.find((r) => r.id === id)!, status: "open" });
            },
            fail: (message) => reject(new Error(message)),
          });
        }),
    );
    return server;
  }
  type Server = ReturnType<typeof fakeServer>;

  /** Let the given actions finish together; wait for the refresh they start. */
  async function finish(server: Server, letters: string[], drop = true) {
    const before = server.lists;
    await act(async () => {
      for (const l of letters) server.inFlight.get(idOf(l))!.done(drop);
    });
    await waitFor(() => expect(server.lists).toBeGreaterThan(before));
    await settle();
  }

  /** A refresh that no row action started (the 30 s poll, a create). */
  async function poll(server: Server) {
    const before = server.lists;
    act(() => createFlow.onTaskCreated?.());
    await waitFor(() => expect(server.lists).toBeGreaterThan(before));
    await settle();
  }

  it.each<[string, string[], string[][], string, string?]>([
    ["one refresh for both", ["B", "C"], [["B", "C"]], "Row D"],
    ["two refreshes, first actioned first", ["B", "C"], [["B"], ["C"]], "Row D"],
    ["two refreshes, focused row first", ["B", "C"], [["C"], ["B"]], "Row D"],
    ["two refreshes, focused row last", ["C", "B"], [["C"], ["B"]], "Row D"],
    ["two refreshes, focused row first, the other row's slot is shifted", ["C", "B"], [["B"], ["C"]], "Row D"],
    // The user tabbed back to the first actioned row's trigger: its slot wins.
    ["one refresh, the user refocused the first row", ["B", "D"], [["B", "D"]], "Row C", "B"],
    // Focus rests on the body when the list lands: the row actioned last wins.
    ["one refresh, focus on the body", ["B", "D"], [["B", "D"]], "Row E", "body"],
  ])(
    "two actions in flight, %s: focus ends on the trigger that took the focused row's slot",
    async (_label, actioned, steps, expected, refocus) => {
      const server = fakeServer(ROWS);
      render(<TasksPage />);
      for (const l of actioned) await runRowAction(`Row ${l}`, "Promote");
      expect(trigger(`Row ${actioned[actioned.length - 1]}`)).toHaveFocus();
      if (refocus === "body") {
        act(() => (document.activeElement as HTMLElement).blur());
        expect(document.activeElement).toBe(document.body);
      } else if (refocus) {
        act(() => trigger(`Row ${refocus}`).focus());
        expect(trigger(`Row ${refocus}`)).toHaveFocus();
      }

      for (const group of steps) await finish(server, group);

      await waitFor(() => expect(trigger(expected)).toHaveFocus());
      await settle();
      expect(trigger(expected)).toHaveFocus();
    },
  );

  it("focuses the results region when both actioned rows were the only rows", async () => {
    const server = fakeServer(FIVE.slice(0, 2));
    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    await runRowAction("Row B", "Promote");

    await finish(server, ["A", "B"]);

    await waitFor(() => expect(document.querySelector(".tasks-table-region")).toHaveFocus());
  });

  // A list accepted while an action is still in flight (the server has applied
  // its PATCH, the answer is not there yet) already drops the row: the slot is
  // fixed then, and focus moves as soon as it would rest on the body.
  it.each<[string, string[], string[], string[] | null, string]>([
    ["a poll drops the only actioned row", ["A"], ["A"], null, "Row B"],
    ["the refresh of one action drops both actioned rows, focus was on the second", ["A", "D"], ["D"], ["A"], "Row E"],
  ])("a list accepted before the answer: %s", async (_label, actioned, applied, refresher, expected) => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    for (const l of actioned) await runRowAction(`Row ${l}`, "Promote");
    for (const l of applied) server.apply(idOf(l));

    if (refresher) await finish(server, refresher);
    else await poll(server);

    await waitFor(() => expect(trigger(expected)).toHaveFocus());
    // The answers that are still outstanding change nothing.
    await finish(server, actioned.filter((l) => !(refresher ?? []).includes(l)));
    expect(trigger(expected)).toHaveFocus();
  });

  it("a second action on a row whose first answer is in, its refresh not yet, keeps one recovery", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    server.holdNext = true;
    const before = server.lists;
    await act(async () => server.inFlight.get("t-a")!.done());
    await waitFor(() => expect(server.lists).toBeGreaterThan(before));
    // The row is enabled again and takes a second action while its refresh is out.
    await runRowAction("Row A", "Promote");

    await act(async () => server.release!());

    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
    await finish(server, ["A"]);
    expect(trigger("Row B")).toHaveFocus();
  });

  it("the recovery ends when the row is still there after its own refresh: a later poll that drops it moves nothing", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    await finish(server, ["A"], false);
    expect(trigger("Row A")).toHaveFocus();
    (document.activeElement as HTMLElement | null)?.blur();

    server.apply("t-a");
    await poll(server);

    expect(screen.queryByRole("button", { name: "Actions for Row A" })).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it("the slot is measured against the list accepted before: a row that appeared in an earlier refresh counts", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    await runRowAction("Row D", "Promote");
    // A's refresh also brings a new row above D.
    server.rows = [X, makeTask({ id: "t-n", title: "Row N" }), ...FIVE];
    await finish(server, ["A"]);
    expect(trigger("Row D")).toHaveFocus();

    await finish(server, ["D"]);

    // Row N, B and C stayed above D: its slot is the fourth trigger.
    await waitFor(() => expect(trigger("Row E")).toHaveFocus());
  });

  it("on a second refresh the row whose trigger holds focus wins over the one actioned last", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    await runRowAction("Row D", "Promote");
    act(() => trigger("Row A").focus());

    // First list: D dropped, its answer outstanding, focus rests on A.
    server.apply("t-d");
    await poll(server);
    expect(trigger("Row A")).toHaveFocus();
    // Second list: A dropped too. A held focus, so A's slot (the first row) wins, not D's.
    server.apply("t-a");
    await poll(server);

    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
  });

  it("a refresh that shows the row while a second action is in flight does not end the recovery", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    server.holdNext = true;
    const before = server.lists;
    await act(async () => server.inFlight.get("t-a")!.done(false));
    await waitFor(() => expect(server.lists).toBeGreaterThan(before));
    await runRowAction("Row A", "Promote");
    // The first action's refresh shows the row again; the second is still out.
    await act(async () => server.release!());
    await settle();
    expect(trigger("Row A")).toHaveFocus();

    await finish(server, ["A"]);

    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
  });

  it("a second action that fails leaves the recovery of the first one's refresh in place", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    server.holdNext = true;
    const before = server.lists;
    await act(async () => server.inFlight.get("t-a")!.done());
    await waitFor(() => expect(server.lists).toBeGreaterThan(before));
    await runRowAction("Row A", "Promote");
    await act(async () => server.inFlight.get("t-a")!.fail("Backend says no"));
    expect(await screen.findByText("Action failed")).toBeInTheDocument();

    await act(async () => server.release!());

    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
  });

  it("the recovery ends with the hand-over: the same row dropping anew moves no focus", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    await runRowAction("Row D", "Promote");
    act(() => trigger("Row A").focus());
    server.apply("t-a");
    await poll(server);
    // Focus went to A's slot (Row B); A's recovery is over, D's is still owed.
    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
    // A is listed again and focused, then drops anew while focus rests on it.
    server.unapply("t-a");
    await poll(server);
    act(() => trigger("Row A").focus());
    server.apply("t-a");
    await poll(server);

    expect(screen.queryByRole("button", { name: "Actions for Row A" })).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it("a row that comes back in a list and drops anew gets a slot measured against the list before the second drop", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    // The user moves to the search field: no hand-over while the action runs.
    const search = document.querySelector(".db-search-input") as HTMLElement;
    act(() => search.focus());
    server.apply("t-a");
    await poll(server);
    expect(screen.queryByRole("button", { name: "Actions for Row A" })).toBeNull();
    // A is listed again, below a new row.
    server.unapply("t-a");
    server.rows = [X, makeTask({ id: "t-n", title: "Row N" }), ...FIVE];
    await poll(server);
    expect(trigger("Row A")).toBeInTheDocument();
    act(() => search.blur());

    server.apply("t-a");
    await poll(server);

    // Row N stayed above A: the second trigger takes the focus.
    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
  });

  it("a team switch ends the recovery: the action of the team left pulls no focus in the new team", async () => {
    const team2: Team = { id: "team-2", name: "Other", slug: "other", role: "ADMIN", createdAt: "2026-01-01T00:00:00Z" };
    mockGetTeams.mockResolvedValue([TEAM, team2]);
    nav.reset("/tasks?teamId=team-1&status=backlog");
    const teamOne = [makeTask({ id: "t-a", title: "Row A" }), makeTask({ id: "t-b", title: "Row B" })];
    const teamTwo = [makeTask({ id: "t-y", title: "Row Y" }), makeTask({ id: "t-z", title: "Row Z" })];
    let patched = false;
    mockGetTeamTasks.mockImplementation(async (teamId: string) =>
      listResponse(teamId === "team-1" ? teamOne.filter((t) => !patched || t.id !== "t-a") : teamTwo),
    );
    let answer!: (value: never) => void;
    mockUpdateTask.mockImplementation(() => new Promise<never>((r) => (answer = r)));

    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    await act(async () => {
      nav.replace("/tasks?teamId=team-2&status=backlog");
    });
    await screen.findByRole("button", { name: "Actions for Row Y" });
    expect(document.activeElement).toBe(document.body);

    patched = true;
    await act(async () => answer({ ...teamOne[0], status: "open" } as never));
    await settle();

    expect(document.activeElement).toBe(document.body);
  });

  type Kind = { name: string; url: string; status: Task["status"]; item: string; discard: boolean };
  const KINDS: Kind[] = [
    { name: "Promote", url: "/tasks?status=backlog", status: "backlog", item: "Promote", discard: false },
    { name: "Move to backlog", url: "/tasks?status=open", status: "open", item: DEMOTE_LABEL, discard: false },
    { name: "Discard", url: "/tasks?status=backlog", status: "backlog", item: "Discard", discard: true },
  ];

  async function startKind(kind: Kind, row: string) {
    await runRowAction(row, kind.item);
    if (kind.discard) await userEvent.click(await screen.findByRole("button", { name: "Discard task" }));
  }

  it.each(KINDS)(
    "$name: the recovery ends when the row is still there after the action's own refresh",
    async (kind) => {
      nav.reset(kind.url);
      const server = fakeServer(["A", "B", "C"].map((l) => makeTask({ id: idOf(l), title: `Row ${l}`, status: kind.status })));
      render(<TasksPage />);
      await startKind(kind, "Row A");
      await finish(server, ["A"], false);
      (document.activeElement as HTMLElement | null)?.blur();

      server.apply("t-a");
      await poll(server);

      expect(screen.queryByRole("button", { name: "Actions for Row A" })).toBeNull();
      expect(document.activeElement).toBe(document.body);
    },
  );

  it.each(KINDS)(
    "$name: a row stays disabled until its own action settles, also when the other row's finishes first",
    async (kind) => {
      nav.reset(kind.url);
      const server = fakeServer(["A", "B", "C"].map((l) => makeTask({ id: idOf(l), title: `Row ${l}`, status: kind.status })));
      render(<TasksPage />);
      const start = (row: string) => startKind(kind, row);
      async function menuItem(row: string): Promise<HTMLElement> {
        await userEvent.click(trigger(row));
        return screen.findByRole("menuitem", { name: kind.item });
      }
      await start("Row C");
      await start("Row B");
      expect(await menuItem("Row B")).toBeDisabled();
      await userEvent.keyboard("{Escape}");
      expect(await menuItem("Row C")).toBeDisabled();
      await userEvent.keyboard("{Escape}");

      // B finishes first and leaves the list; C is still in flight.
      await finish(server, ["B"]);
      expect(await menuItem("Row C")).toBeDisabled();
      await userEvent.keyboard("{Escape}");

      // C finishes without leaving the list: its own action freed it.
      const before = server.lists;
      await act(async () => server.inFlight.get("t-c")!.done(false));
      await waitFor(() => expect(server.lists).toBeGreaterThan(before));
      expect(await menuItem("Row C")).toBeEnabled();
    },
  );

  describe("the discard dialog", () => {
    async function discardPending(server: Server, row: string) {
      await runRowAction(row, "Discard");
      await userEvent.click(await screen.findByRole("button", { name: "Discard task" }));
      await waitFor(() => expect(server.inFlight.has(idOf(row.slice(-1)))).toBe(true));
    }

    it("stays busy until its own row's action settles, also when another row's finishes first, and Escape does not close it", async () => {
      const server = fakeServer(FIVE.slice(0, 3));
      render(<TasksPage />);
      await runRowAction("Row C", "Promote");
      await discardPending(server, "Row B");
      expect(await screen.findByRole("button", { name: /Please wait/ })).toBeDisabled();
      await userEvent.keyboard("{Escape}");
      expect(screen.getByRole("button", { name: /Please wait/ })).toBeDisabled();

      await finish(server, ["C"]);
      expect(screen.getByRole("button", { name: /Please wait/ })).toBeDisabled();

      await finish(server, ["B"]);
      expect(screen.queryByRole("button", { name: /Please wait/ })).toBeNull();
    });

    it.each([
      ["succeeds", false],
      ["fails", true],
    ])("a discard that %s late does not close the dialog opened for another row since", async (_label, fails) => {
      const server = fakeServer(FIVE.slice(0, 4));
      render(<TasksPage />);
      await discardPending(server, "Row B");
      // The dialog behind is reachable by keyboard: another row's Discard replaces its target.
      await userEvent.click(trigger("Row D"));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Discard" }));
      expect(await screen.findByText(/Task "Row D" will be marked abandoned/)).toBeInTheDocument();

      if (fails) await act(async () => server.inFlight.get("t-b")!.fail("Backend says no"));
      else await finish(server, ["B"]);

      expect(screen.getByText(/Task "Row D" will be marked abandoned/)).toBeInTheDocument();
    });

    it("a discard that fails after a list dropped its row still hands focus over once the dialog closed", async () => {
      const server = fakeServer(ROWS);
      render(<TasksPage />);
      await discardPending(server, "Row B");
      server.apply("t-b");
      await poll(server);

      await act(async () => server.inFlight.get("t-b")!.fail("Backend says no"));
      expect(await screen.findByText("Action failed")).toBeInTheDocument();

      await waitFor(() => expect(trigger("Row C")).toHaveFocus());
    });

    it("keeps the slot while the dialog holds focus and hands over once the discard settled", async () => {
      const server = fakeServer(ROWS);
      render(<TasksPage />);
      await discardPending(server, "Row B");
      // A poll drops B while its confirm dialog is still open and busy.
      server.apply("t-b");
      await poll(server);
      expect(screen.queryByRole("button", { name: "Actions for Row B" })).toBeNull();

      await finish(server, ["B"]);

      // The dialog gave focus back to a trigger that is gone: B's slot (the
      // second actionable row, now Row C) takes it.
      await waitFor(() => expect(trigger("Row C")).toHaveFocus());
    });
  });

  it("a failed action leaves the other row's pending recovery in place and adds none of its own", async () => {
    const server = fakeServer(FIVE.slice(0, 4));
    render(<TasksPage />);
    await runRowAction("Row B", "Promote");
    await runRowAction("Row C", "Promote");

    await act(async () => server.inFlight.get("t-b")!.fail("Backend says no"));
    expect(await screen.findByText("Action failed")).toBeInTheDocument();

    // C, the other action, still drops its row and still gets its recovery.
    await finish(server, ["C"]);
    await waitFor(() => expect(trigger("Row D")).toHaveFocus());

    // B is still listed and left no recovery: a later refresh that drops it
    // while focus is off the page hands focus to nothing.
    (document.activeElement as HTMLElement | null)?.blur();
    server.apply("t-b");
    await poll(server);
    expect(screen.queryByRole("button", { name: "Actions for Row B" })).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });
});

function defaultRows(status: Task["status"] = "backlog"): Task[] {
  return [
    makeTask({ id: "t-a", title: "Row A", status }),
    makeTask({ id: "t-b", title: "Row B", status }),
  ];
}
