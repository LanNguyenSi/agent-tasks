/** @vitest-environment jsdom */
/**
 * /tasks page -- keyboard focus when a list drops the row that holds it
 * (focus hand-over, src/app/tasks/page.tsx + the row menu in
 * _components/columns.tsx).
 *
 * One rule, no knowledge of actions: when an accepted list arrives, the page
 * looks at which row holds the focus at that moment (its "..." trigger, an
 * item of its own open menu, or an open discard dialog for it). If the new
 * list has no actionable row for it any more (gone, or a status without the
 * actions), the trigger unmounts and focus falls to the body, so the page
 * hands it to the row's place once the list has committed:
 *   - the trigger that follows the rows that stood above the row and are
 *     still rendered, the last trigger when none follows, the results region
 *     (.tasks-table-region) when no trigger is left;
 *   - a row that stays in the list keeps focus on its own trigger;
 *   - focus anywhere else (the body, another row, the search field, a menu of
 *     the account, a dialog of another row) is never moved;
 *   - nothing moves while a discard dialog is open (it is carried out when
 *     the dialog closes), and not into another team's list.
 * Each accepted list carries a number; the pending hand-over is carried out
 * only once the loaded list is the one that dropped the row or a later one.
 * The hand-over runs from an effect after the commit that removed the row,
 * never from a timer scheduled next to setLoaded: a real browser fires such
 * a timer before React commits, while the trigger is still mounted and
 * focused (the "browser ordering" test pins exactly that window).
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

const idOf = (letter: string) => `t-${letter.toLowerCase()}`;

/** A server whose list drops a row once its PATCH is answered. */
function fakeServer(initial: Task[]) {
  const inFlight = new Map<string, { done: (drop?: boolean) => void; fail: (message: string) => void }>();
  // `rows` is what the next list answers with; `gone` ids are left out of it.
  const server = { inFlight, lists: 0, rows: initial, gone: new Set<string>() };
  mockGetTeamTasks.mockImplementation(async () => {
    server.lists += 1;
    return listResponse(server.rows.filter((r) => !server.gone.has(r.id)));
  });
  mockUpdateTask.mockImplementation(
    (id: string) =>
      new Promise<Task>((resolve, reject) => {
        inFlight.set(id, {
          done: (drop = true) => {
            if (drop) server.gone.add(id);
            resolve({ ...server.rows.find((r) => r.id === id)!, status: "open" });
          },
          fail: (message) => reject(new Error(message)),
        });
      }),
  );
  return server;
}
type Server = ReturnType<typeof fakeServer>;

/** Let the given actions finish; wait for the refresh they start. */
async function finish(server: Server, letters: string[], drop = true) {
  const before = server.lists;
  await act(async () => {
    for (const l of letters) server.inFlight.get(idOf(l))!.done(drop);
  });
  await waitFor(() => expect(server.lists).toBeGreaterThan(before));
  await settle();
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

    // A priority chip is toggled while the PATCH is in flight; its list
    // still has Row A, so focus stays on its trigger, and the later list that
    // drops it hands focus on.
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

  // A failed action never drops its row. With focus off the page afterwards,
  // a later refresh that drops the row (here started by the create flow's
  // onTaskCreated) must not hand focus to the row that took its slot: focus
  // on the body is nobody's to move.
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
    // Focus moves off the page, then a refresh drops Row A.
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

// Actions on different rows can overlap: each row keeps its own busy state, and
// the discard dialog follows the row it was opened for.
describe("/tasks overlapping row actions: busy state and discard dialog", () => {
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
  const rows = (n: number, status: Task["status"] = "backlog") =>
    ["A", "B", "C", "D", "E"].slice(0, n).map((l) => makeTask({ id: idOf(l), title: `Row ${l}`, status }));

  it.each(KINDS.map((k) => [k.name, k] as const))(
    "%s: a row stays disabled until its own action settles, also when the other row's finishes first",
    async (_name, kind) => {
      nav.reset(kind.url);
      const server = fakeServer(rows(3, kind.status));
      render(<TasksPage />);
      async function menuItem(row: string): Promise<HTMLElement> {
        await userEvent.click(trigger(row));
        return screen.findByRole("menuitem", { name: kind.item });
      }
      await startKind(kind, "Row C");
      await startKind(kind, "Row B");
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

  async function openDiscard(row: string) {
    await runRowAction(row, "Discard");
    await screen.findByRole("button", { name: "Discard task" });
  }
  const confirmDiscard = () => userEvent.click(screen.getByRole("button", { name: "Discard task" }));

  it("the discard dialog stays busy until its own row's action settles, also when another row's finishes first, and Escape does not close it", async () => {
    const server = fakeServer(rows(3));
    render(<TasksPage />);
    await runRowAction("Row C", "Promote");
    await openDiscard("Row B");
    await confirmDiscard();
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
    const server = fakeServer(rows(4));
    render(<TasksPage />);
    await openDiscard("Row B");
    await confirmDiscard();
    // The dialog behind is reachable by keyboard: another row's Discard replaces its target.
    await userEvent.click(trigger("Row D"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Discard" }));
    expect(await screen.findByText(/Task "Row D" will be marked abandoned/)).toBeInTheDocument();

    if (fails) await act(async () => server.inFlight.get("t-b")!.fail("Backend says no"));
    else await finish(server, ["B"]);

    expect(screen.getByText(/Task "Row D" will be marked abandoned/)).toBeInTheDocument();
  });
});

// One rule: when an accepted list drops the row that holds the focus, focus
// goes to the row's place; in every other case a list moves no focus.
describe("/tasks focus hand-over: a list drops the row that holds focus", () => {
  const FIVE = ["A", "B", "C", "D", "E"].map((l) => makeTask({ id: idOf(l), title: `Row ${l}` }));
  const poll = async () => {
    await act(async () => createFlow.onTaskCreated?.());
    await settle();
  };
  const focusTrigger = async (row: string) => {
    await screen.findByRole("button", { name: `Actions for ${row}` });
    act(() => trigger(row).focus());
  };
  /** Where focus is: a trigger or menu item by its label, else a name. */
  function where(): string {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return "body";
    if (el.classList.contains("tasks-table-region")) return "region";
    if (el.classList.contains("db-search-input")) return "search";
    return el.getAttribute("aria-label") ?? el.textContent ?? el.tagName;
  }
  const at = (row: string) => `Actions for ${row}`;
  const without = (...letters: string[]) => FIVE.filter((r) => !letters.some((l) => idOf(l) === r.id));

  afterEach(() => {
    document.querySelectorAll("[data-test-foreign-menu]").forEach((n) => n.remove());
  });

  type Case = [name: string, run: (s: Server) => Promise<void>];
  const CASES: Case[] = [
    [
      "A and D in flight, answered one after the other, focus on D: stays on D after A's refresh, on E after D's",
      async (s) => {
        await runRowAction("Row A", "Promote");
        await runRowAction("Row D", "Promote");
        await finish(s, ["A"]);
        expect(where()).toBe(at("Row D"));
        await finish(s, ["D"]);
        expect(where()).toBe(at("Row E"));
      },
    ],
    [
      "A and D in flight, A's refresh already lacks D, focus on D: E, also after D's own answer",
      async (s) => {
        await runRowAction("Row A", "Promote");
        await runRowAction("Row D", "Promote");
        s.gone.add("t-d");
        await finish(s, ["A"]);
        expect(where()).toBe(at("Row E"));
        await finish(s, ["D"]);
        expect(where()).toBe(at("Row E"));
      },
    ],
    [
      "a poll drops the row before its action's answer: the row's place at that poll, unchanged after the answer",
      async (s) => {
        await runRowAction("Row B", "Promote");
        s.gone.add("t-b");
        await poll();
        expect(where()).toBe(at("Row C"));
        await finish(s, ["B"]);
        expect(where()).toBe(at("Row C"));
      },
    ],
    [
      "a second action on the same row before the first one's refresh lands: the row's place",
      async (s) => {
        await runRowAction("Row B", "Promote");
        let resolveList!: (value: never) => void;
        mockGetTeamTasks.mockImplementationOnce(() => new Promise<never>((r) => (resolveList = r)));
        await act(async () => s.inFlight.get("t-b")!.done());
        await runRowAction("Row B", "Promote");
        await act(async () => resolveList(listResponse(without("B")) as never));
        await settle();
        expect(where()).toBe(at("Row C"));
        await act(async () => s.inFlight.get("t-b")!.done());
        await settle();
        expect(where()).toBe(at("Row C"));
      },
    ],
    [
      "a poll drops a row no action ran on, focus on its trigger: the row's place",
      async (s) => {
        await focusTrigger("Row B");
        s.gone.add("t-b");
        await poll();
        expect(where()).toBe(at("Row C"));
      },
    ],
    [
      "the row's own menu is open with focus on an item, a list drops the row: the row's place",
      async (s) => {
        await userEvent.click(await screen.findByRole("button", { name: at("Row B") }));
        await waitFor(() => expect(screen.getByRole("menuitem", { name: "Promote" })).toHaveFocus());
        s.gone.add("t-b");
        await poll();
        expect(where()).toBe(at("Row C"));
      },
    ],
    [
      "the row stays but its status no longer takes the actions (no trigger): the row's place",
      async (s) => {
        await focusTrigger("Row B");
        s.rows = FIVE.map((r) => (r.id === "t-b" ? { ...r, status: "in_progress" as const } : r));
        await poll();
        expect(screen.queryByRole("button", { name: at("Row B") })).toBeNull();
        expect(where()).toBe(at("Row C"));
      },
    ],
    [
      "rows inserted above and the row dropped: the trigger after the rows that stood above it, not its old index",
      async (s) => {
        await focusTrigger("Row D");
        const extra = ["N", "M"].map((l) => makeTask({ id: idOf(l), title: `Row ${l}` }));
        s.rows = [...extra, ...without("D")];
        await poll();
        expect(where()).toBe(at("Row E"));
      },
    ],
    [
      "rows above it have no trigger (in progress, review), the row drops and a new row appears on top: the trigger after the row's place, not the new one",
      async (s) => {
        const p1 = makeTask({ id: "t-p1", title: "Row P1", status: "in_progress" });
        const p2 = makeTask({ id: "t-p2", title: "Row P2", status: "review" });
        s.rows = [p1, p2, ...FIVE.slice(1)];
        await poll();
        await focusTrigger("Row B");
        s.rows = [makeTask({ id: idOf("N"), title: "Row N" }), p1, p2, ...FIVE.slice(2)];
        await poll();
        expect(where()).toBe(at("Row C"));
      },
    ],
    [
      "the row above loses its trigger in the list that drops the focused row and a new row appears on top: the trigger after the row's place",
      async (s) => {
        await focusTrigger("Row B");
        const a = { ...FIVE[0]!, status: "in_progress" as const };
        s.rows = [makeTask({ id: idOf("N"), title: "Row N" }), a, ...FIVE.slice(2)];
        await poll();
        expect(where()).toBe(at("Row C"));
      },
    ],
    [
      "a list dropped the focused row and focus went to its place; focus then leaves the page and another list arrives: stays on the body",
      async (s) => {
        await focusTrigger("Row B");
        s.gone.add("t-b");
        await poll();
        expect(where()).toBe(at("Row C"));
        act(() => (document.activeElement as HTMLElement).blur());
        s.gone.add("t-d");
        await poll();
        expect(where()).toBe("body");
      },
    ],
    [
      "rows above it leave with it: the next row of those still rendered",
      async (s) => {
        await focusTrigger("Row C");
        s.gone.add("t-a").add("t-c");
        await poll();
        expect(where()).toBe(at("Row D"));
      },
    ],
    [
      "focus on the empty page (a press next to the table), an action's refresh or a poll drops the row: stays on the body",
      async (s) => {
        await runRowAction("Row B", "Promote");
        act(() => (document.activeElement as HTMLElement).blur());
        await finish(s, ["B"]);
        expect(where()).toBe("body");
        await poll();
        await userEvent.keyboard(" ");
        await userEvent.keyboard(" ");
        expect(where()).toBe("body");
        expect(mockUpdateTask).toHaveBeenCalledTimes(1);
      },
    ],
    [
      "focus in a menu that is not the row's own (the account menu), the row drops: stays in that menu",
      async (s) => {
        await runRowAction("Row B", "Promote");
        const menu = document.createElement("div");
        menu.setAttribute("role", "menu");
        menu.setAttribute("data-test-foreign-menu", "");
        menu.innerHTML = '<button role="menuitem" aria-label="Settings">Settings</button>';
        document.body.append(menu);
        act(() => (menu.firstElementChild as HTMLElement).focus());
        await finish(s, ["B"]);
        expect(where()).toBe("Settings");
      },
    ],
    [
      "focus moved to the search field, the row drops: stays there; leaving the field later and another list move nothing",
      async (s) => {
        await runRowAction("Row B", "Promote");
        const search = document.querySelector(".db-search-input") as HTMLElement;
        act(() => search.focus());
        await finish(s, ["B"]);
        expect(where()).toBe("search");
        act(() => search.blur());
        await poll();
        s.gone.add("t-d");
        await poll();
        expect(where()).toBe("body");
      },
    ],
    [
      "focus leaves the row between the answer and the commit of the list that drops it: stays where the user put it",
      async () => {
        await focusTrigger("Row B");
        let resolveList!: (value: never) => void;
        mockGetTeamTasks.mockImplementationOnce(() => new Promise<never>((r) => (resolveList = r)));
        await act(async () => createFlow.onTaskCreated?.());
        const search = document.querySelector(".db-search-input") as HTMLElement;
        await act(async () => {
          resolveList(listResponse(without("B")) as never);
          // The fetch continuation has run here; the commit is delivered when the act ends.
          for (let i = 0; i < 4; i++) await Promise.resolve();
          expect(trigger("Row B")).toBeInTheDocument();
          search.focus();
        });
        await settle();
        expect(where()).toBe("search");
      },
    ],
    [
      "focus on another row's trigger, a list drops a different row: stays on that trigger",
      async (s) => {
        await focusTrigger("Row D");
        s.gone.add("t-b");
        await poll();
        expect(where()).toBe(at("Row D"));
      },
    ],
    [
      "a busy row's menu opened by keyboard: the trigger keeps focus and is not disabled, the items are, a second press closes it, and the row's place follows the drop",
      async (s) => {
        await runRowAction("Row B", "Promote");
        await focusTrigger("Row B");
        await userEvent.keyboard("{Enter}");
        const item = await screen.findByRole("menuitem", { name: "Promote" });
        await settle();
        expect(item).toBeDisabled();
        expect(trigger("Row B")).toBeEnabled();
        expect(where()).toBe(at("Row B"));
        await userEvent.keyboard("{Enter}");
        expect(screen.queryByRole("menuitem")).toBeNull();
        expect(where()).toBe(at("Row B"));
        await userEvent.keyboard("{Enter}");
        await screen.findByRole("menuitem", { name: "Promote" });
        s.gone.add("t-b");
        await poll();
        expect(where()).toBe(at("Row C"));
      },
    ],
  ];
  it.each(CASES)("%s", async (_name, run) => {
    const server = fakeServer(FIVE);
    render(<TasksPage />);
    await run(server);
  });

  it("moves focus without scrolling the page", async () => {
    const server = fakeServer(FIVE);
    render(<TasksPage />);
    await focusTrigger("Row B");
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    try {
      server.gone.add("t-b");
      await poll();
      expect(where()).toBe(at("Row C"));
      expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    } finally {
      focus.mockRestore();
    }
  });

  // The discard dialog counts as the row holding focus; nothing moves while it
  // is open, and the hand-over is carried out when it closes, however it closes.
  const CLOSES: Array<[string, (s: Server) => Promise<void>]> = [
    ["Keep task", async () => void (await userEvent.click(screen.getByRole("button", { name: "Keep task" })))],
    ["Escape", async () => void (await userEvent.keyboard("{Escape}"))],
    ["a press on the backdrop", async () => void (await userEvent.click(document.querySelector(".modal-overlay")!))],
    [
      "a confirm that succeeds",
      async (s) => {
        await userEvent.click(screen.getByRole("button", { name: "Discard task" }));
        await finish(s, ["B"]);
      },
    ],
    [
      "a confirm that fails",
      async (s) => {
        await userEvent.click(screen.getByRole("button", { name: "Discard task" }));
        await act(async () => s.inFlight.get("t-b")!.fail("Backend says no"));
        await settle();
      },
    ],
  ];
  async function openDialogFor(row: string) {
    await runRowAction(row, "Discard");
    await screen.findByRole("dialog");
  }
  it.each(CLOSES)(
    "discard dialog of B open, a list drops B and later a row above it: nothing moves while it is open, the row's place after %s",
    async (_name, close) => {
      const server = fakeServer(FIVE);
      render(<TasksPage />);
      await openDialogFor("Row B");
      server.gone.add("t-b");
      await poll();
      server.gone.add("t-a");
      await poll();
      expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement);
      await close(server);
      await settle();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(where()).toBe(at("Row C"));
    },
  );

  it("a busy discard dialog whose row a list drops keeps focus out of the list until it closes", async () => {
    const server = fakeServer(FIVE);
    render(<TasksPage />);
    await openDialogFor("Row B");
    await userEvent.click(screen.getByRole("button", { name: "Discard task" }));
    await screen.findByRole("button", { name: /Please wait/ });
    server.gone.add("t-b");
    await poll();
    expect(where()).not.toMatch(/^Actions for/);
    await finish(server, ["B"]);
    expect(where()).toBe(at("Row C"));
  });

  it("a later list that has the row again before the dialog closes: focus goes to the row's own trigger", async () => {
    const server = fakeServer(FIVE);
    render(<TasksPage />);
    await openDialogFor("Row B");
    server.gone.add("t-b");
    await poll();
    expect(screen.queryByRole("button", { name: at("Row B") })).toBeNull();
    // It comes back in another place, so only its own trigger can be the target.
    server.gone.delete("t-b");
    server.rows = [FIVE[1]!, ...without("B")];
    await poll();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Keep task" }));
    await settle();
    expect(where()).toBe(at("Row B"));
  });

  // The PATCH answer that closes the dialog commits first; that commit's effects
  // run in a later task. A list accepted in between still finds the dialog's
  // row open, and the earlier effects must not consume its hand-over before
  // that list has committed. The list is resolved from a MutationObserver, the
  // microtask that follows the commit's DOM change; the page runs outside act
  // so React schedules commit and effects as it does in a browser.
  it("a list accepted between the commit that closes the dialog and that commit's effects: the row's place", async () => {
    const server = fakeServer(FIVE);
    render(<TasksPage />);
    await openDialogFor("Row B");
    await userEvent.click(screen.getByRole("button", { name: "Discard task" }));
    await screen.findByRole("button", { name: /Please wait/ });
    let resolveList!: (value: never) => void;
    mockGetTeamTasks.mockImplementationOnce(() => new Promise<never>((r) => (resolveList = r)));
    await act(async () => createFlow.onTaskCreated?.());

    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const wasActEnvironment = env.IS_REACT_ACT_ENVIRONMENT;
    env.IS_REACT_ACT_ENVIRONMENT = false;
    const observer = new MutationObserver(() => {
      if (document.querySelector('[role="dialog"]')) return;
      observer.disconnect();
      resolveList(listResponse(without("B")) as never);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      server.inFlight.get("t-b")!.done();
      await waitFor(() => expect(screen.queryByRole("button", { name: at("Row B") })).toBeNull());
      await settle();
      expect(where()).toBe(at("Row C"));
    } finally {
      observer.disconnect();
      env.IS_REACT_ACT_ENVIRONMENT = wasActEnvironment;
    }
  });

  it("one list drops both the row that holds focus and the row of the open dialog: the focused row's place wins", async () => {
    const server = fakeServer(FIVE);
    render(<TasksPage />);
    await openDialogFor("Row B");
    await userEvent.click(screen.getByRole("button", { name: "Discard task" }));
    await screen.findByRole("button", { name: /Please wait/ });
    // The busy dialog does not trap the keyboard: focus can sit on another row's trigger.
    act(() => trigger("Row D").focus());
    server.gone.add("t-b").add("t-d");
    await poll();
    await finish(server, ["B"]);
    expect(where()).toBe(at("Row E"));
  });

  it("the dialog's row stays listed without a trigger and moves to the top, and a second list arrives: the place from the first list holds", async () => {
    const server = fakeServer(FIVE);
    render(<TasksPage />);
    await openDialogFor("Row B");
    server.rows = [{ ...FIVE[1]!, status: "in_progress" as const }, ...without("B")];
    await poll();
    await poll();
    await userEvent.click(screen.getByRole("button", { name: "Keep task" }));
    await settle();
    expect(where()).toBe(at("Row C"));
  });

  it("a list that drops another row while the dialog of B is open moves no focus, before or after it closes", async () => {
    const server = fakeServer(FIVE);
    render(<TasksPage />);
    await openDialogFor("Row B");
    server.gone.add("t-d");
    await poll();
    await userEvent.click(screen.getByRole("button", { name: "Keep task" }));
    await settle();
    expect(where()).toBe(at("Row B"));
  });

  // A pending hand-over belongs to the team whose list dropped the row.
  const TEAM2: Team = { ...TEAM, id: "team-2", name: "Other", slug: "other" };
  const OTHER = ["X", "Y", "Z"].map((l) => makeTask({ id: `o-${l.toLowerCase()}`, title: `Row ${l}` }));
  async function switchToOtherTeam(server: Server) {
    mockGetTeams.mockResolvedValue([TEAM, TEAM2]);
    mockGetTeamTasks.mockImplementation(async (id: string) =>
      listResponse(id === "team-2" ? OTHER : server.rows.filter((r) => !server.gone.has(r.id))),
    );
    nav.reset("/tasks?status=backlog&teamId=team-1");
    render(<TasksPage />);
    return server;
  }
  it.each([
    [
      "the dialog of B is open when the team changes",
      async () => {
        await openDialogFor("Row B");
      },
      async (s: Server) => {
        s.gone.add("t-b");
        await poll();
      },
      false,
    ],
    [
      "the dialog of B is open when B is dropped and the team changes to the other one and back",
      async () => {
        await openDialogFor("Row B");
      },
      async (s: Server) => {
        s.gone.add("t-b");
        await poll();
      },
      true,
    ],
    [
      "an action on B is in flight when the team changes",
      async () => {
        await runRowAction("Row B", "Promote");
      },
      async () => {},
      false,
    ],
  ])("%s: no focus moves into the new team's list", async (_name, before, drop, back) => {
    const server = await switchToOtherTeam(fakeServer(FIVE));
    await before();
    await drop(server);
    await act(async () => {
      nav.replace("/tasks?status=backlog&teamId=team-2");
    });
    await screen.findByRole("button", { name: at("Row Y") });
    if (server.inFlight.has("t-b")) {
      await act(async () => server.inFlight.get("t-b")!.done());
    }
    await settle();
    expect(where()).toBe("body");
    if (back) {
      // The pending hand-over was given up with the team change, so coming
      // back to the first team moves nothing either.
      await act(async () => {
        nav.replace("/tasks?status=backlog&teamId=team-1");
      });
      await screen.findByRole("button", { name: at("Row A") });
      await settle();
      expect(where()).toBe("body");
    }
  });
});

function defaultRows(status: Task["status"] = "backlog"): Task[] {
  return [
    makeTask({ id: "t-a", title: "Row A", status }),
    makeTask({ id: "t-b", title: "Row B", status }),
  ];
}