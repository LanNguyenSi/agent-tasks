/** @vitest-environment jsdom */
/**
 * /tasks page -- keyboard focus when a list drops the row that owns it
 * (row focus ownership, src/app/tasks/page.tsx + the row menu in
 * _components/columns.tsx).
 *
 * The owner is the row whose actions trigger last held focus, read from
 * document.activeElement: a row trigger makes its row the owner, any other
 * element outside a menu or dialog ends the ownership, the body, a menu or a
 * dialog leave it unchanged (so a pointer press that moves no focus changes
 * nothing, and a press on the empty page does not end it, as on base). It is
 * read on focusin, after every commit and after the hook's own focus call; a
 * team change ends it. After a commit in which the owner row is no longer rendered,
 * focus rests on the body and no dialog is open, focus goes to the place the
 * owner had: the trigger now holding its place (rows that left above it in the
 * meantime counted), or the results region when no trigger is left. Row
 * actions (Promote, Move to backlog, Discard) are one way a row drops; the
 * 30 s poll and a filter change are the same case.
 * The hand-over runs from an effect after the commit that removed the row,
 * never from a timer scheduled next to setLoaded: a real browser fires such
 * a timer before React commits, while the trigger is still mounted and
 * focused (the "browser ordering" test pins that window).
 * Actions on different rows can overlap: each row keeps its own busy state.
 * The fake API drops a row from every list response once its PATCH was
 * applied, which is what a filtered refresh does in the app.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, act, fireEvent } from "@testing-library/react";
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


// Row X has no row actions (in progress) and sits above the actioned rows,
// like the in-progress rows of a mixed list: it must not shift any place.
const X = makeTask({ id: "t-x", title: "Row X", status: "in_progress" });
const LETTERS = ["A", "B", "C", "D", "E"];
const FIVE = LETTERS.map((l) => makeTask({ id: `t-${l.toLowerCase()}`, title: `Row ${l}` }));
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

/** A poll after which the server no longer lists the given rows. */
async function pollDropping(server: Server, letters: string[]) {
  for (const l of letters) server.apply(idOf(l));
  await poll(server);
}

const search = () => document.querySelector(".db-search-input") as HTMLElement;
const region = () => document.querySelector(".tasks-table-region") as HTMLElement;
function focusTrigger(title: string) {
  act(() => trigger(title).focus());
  expect(trigger(title)).toHaveFocus();
}
/** True when focus rests on one of the row triggers. */
function onSomeTrigger(): boolean {
  return document.activeElement?.classList.contains("tasks-row-actions-btn") ?? false;
}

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

async function openDiscard(row: string) {
  await runRowAction(row, "Discard");
  await screen.findByRole("button", { name: "Discard task" });
}
async function confirmDiscard() {
  await userEvent.click(screen.getByRole("button", { name: "Discard task" }));
}

describe("/tasks row focus ownership: where focus goes when the owner row drops", () => {
  it.each<[string, Task[], string, string | "region"]>([
    ["the trigger now holding its place", FIVE.slice(0, 3), "Row A", "Row B"],
    ["the previous row's trigger when it was the last row", FIVE.slice(0, 3), "Row C", "Row B"],
    ["the results region when it was the only row", FIVE.slice(0, 1), "Row A", "region"],
  ])("a Promote that drops its row: focus goes to %s", async (_label, rows, row, expected) => {
    const server = fakeServer(rows);
    render(<TasksPage />);
    await runRowAction(row, "Promote");

    await finish(server, [idOf(row.slice(-1)).slice(2).toUpperCase()]);

    await waitFor(() =>
      expect(expected === "region" ? region() : trigger(expected)).toHaveFocus(),
    );
    await settle();
    expect(expected === "region" ? region() : trigger(expected)).toHaveFocus();
  });

  it.each(KINDS)("$name that drops its row hands focus to the next row", async (kind) => {
    nav.reset(kind.url);
    const server = fakeServer(["A", "B", "C"].map((l) => makeTask({ id: idOf(l), title: `Row ${l}`, status: kind.status })));
    render(<TasksPage />);
    await startKind(kind, "Row A");

    await finish(server, ["A"]);

    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
  });

  it("works from the keyboard alone: Tab to the trigger, open the menu, Promote", async () => {
    const server = fakeServer(FIVE.slice(0, 3));
    render(<TasksPage />);
    await screen.findByRole("button", { name: "Actions for Row A" });
    await userEvent.tab();
    while (document.activeElement !== trigger("Row A")) await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    await screen.findByRole("menuitem", { name: "Promote" });
    await userEvent.keyboard("{Enter}");

    await finish(server, ["A"]);

    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
  });

  it.each([
    ["a row's trigger", FIVE.slice(0, 3), "Row A"],
    ["the results region", FIVE.slice(0, 1), "Row A"],
  ])("the hand-over to %s never scrolls the page (a poll can start it)", async (_label, rows, row) => {
    const server = fakeServer(rows);
    render(<TasksPage />);
    await screen.findByRole("button", { name: `Actions for ${row}` });
    focusTrigger(row);
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    try {
      await pollDropping(server, [row.slice(-1)]);
      await waitFor(() => expect(document.activeElement).not.toBe(document.body));
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    } finally {
      focus.mockRestore();
    }
  });

  it("keeps focus on its own trigger when the row stays in the refreshed list", async () => {
    const server = fakeServer(FIVE.slice(0, 2));
    render(<TasksPage />);
    await screen.findByRole("button", { name: "Actions for Row A" });
    // The initial load focuses nothing.
    expect(document.activeElement).toBe(document.body);
    await runRowAction("Row A", "Promote");

    await finish(server, ["A"], false);

    expect(trigger("Row A")).toHaveFocus();
  });

  it("a list that drops the row whose trigger holds focus recovers it with no action involved (the poll)", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await screen.findByRole("button", { name: "Actions for Row C" });
    focusTrigger("Row C");

    await pollDropping(server, ["C"]);

    // Rows A and B stayed above: the trigger now at the third place.
    await waitFor(() => expect(trigger("Row D")).toHaveFocus());
  });

  it("a list that drops the row is the first commit since its trigger got focus: the place is still right", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await screen.findByRole("button", { name: "Actions for Row C" });
    // A refresh is already out (its loading commit is done); the row takes the
    // focus; the list that drops it is the next commit.
    server.holdNext = true;
    const before = server.lists;
    act(() => createFlow.onTaskCreated?.());
    await waitFor(() => expect(server.lists).toBeGreaterThan(before));
    await settle();
    focusTrigger("Row C");
    server.apply("t-c");

    await act(async () => server.release!());

    await waitFor(() => expect(trigger("Row D")).toHaveFocus());
  });

  it("a press that moves no focus (a finger scroll) keeps the ownership: the drop still goes to the place", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await screen.findByRole("button", { name: "Actions for Row C" });
    focusTrigger("Row C");
    fireEvent.pointerDown(document.body);
    fireEvent.touchStart(document.body);
    expect(trigger("Row C")).toHaveFocus();

    await pollDropping(server, ["C"]);

    await waitFor(() => expect(trigger("Row D")).toHaveFocus());
  });

  it("a press on the empty page with the owner in the first row and a list that still has it: nothing moves", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await screen.findByRole("button", { name: "Actions for Row A" });
    focusTrigger("Row A");
    await userEvent.click(document.body);
    expect(document.activeElement).toBe(document.body);

    await poll(server);

    expect(document.activeElement).toBe(document.body);
  });

  it("focus placed without a focusin event on an element that is no trigger ends the ownership: the drop moves nothing", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await screen.findByRole("button", { name: "Actions for Row C" });
    focusTrigger("Row C");
    // An unfocused window fires no focusin; the commit reads the active element.
    const hide = (e: Event) => e.stopPropagation();
    window.addEventListener("focusin", hide, true);
    try {
      act(() => search().focus());
      await pollDropping(server, ["C"]);
    } finally {
      window.removeEventListener("focusin", hide, true);
    }

    expect(screen.queryByRole("button", { name: "Actions for Row C" })).toBeNull();
    expect(search()).toHaveFocus();
  });

  it("without focusin events the hand-over's own focus call makes the receiving row the owner", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await screen.findByRole("button", { name: "Actions for Row C" });
    const hide = (e: Event) => e.stopPropagation();
    window.addEventListener("focusin", hide, true);
    try {
      focusTrigger("Row C");
      await pollDropping(server, ["C"]);
      await waitFor(() => expect(trigger("Row D")).toHaveFocus());
      // A row appears above the new owner, then the new owner drops.
      server.rows = [X, makeTask({ id: "t-n", title: "Row N" }), ...FIVE];
      await poll(server);
      await pollDropping(server, ["D"]);

      // Rows N, A and B stay above it: the fourth trigger takes its place.
      await waitFor(() => expect(trigger("Row E")).toHaveFocus());
    } finally {
      window.removeEventListener("focusin", hide, true);
    }
  });

  it("a row that appears above the owner while focus rests on the body is counted in its place", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await screen.findByRole("button", { name: "Actions for Row D" });
    focusTrigger("Row D");
    act(() => (document.activeElement as HTMLElement).blur());
    server.rows = [X, makeTask({ id: "t-n", title: "Row N" }), ...FIVE];
    await poll(server);
    expect(screen.getByRole("button", { name: "Actions for Row N" })).toBeInTheDocument();

    await pollDropping(server, ["D"]);

    // N, A, B and C stay above it: the fifth trigger takes its place.
    await waitFor(() => expect(trigger("Row E")).toHaveFocus());
  });

  it("the open menu belongs to the row: a list that drops the row while the menu holds focus recovers", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Row B" }));
    const item = await screen.findByRole("menuitem", { name: "Promote" });
    act(() => item.focus());
    expect(item).toHaveFocus();

    await pollDropping(server, ["B"]);

    await waitFor(() => expect(trigger("Row C")).toHaveFocus());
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
    // owner's trigger is still mounted and focused in that window, so a
    // timer-based hand-over would give up on its "focus on the body" guard
    // and leave focus on the body once the commit lands.
    const timers: Array<() => void> = [];
    const spy = vi.spyOn(window, "setTimeout").mockImplementation(((fn: () => void) => {
      timers.push(fn);
      return 0;
    }) as unknown as typeof window.setTimeout);
    try {
      await act(async () => {
        resolveList(listResponse([b]) as never);
        await Promise.resolve();
        await Promise.resolve();
        expect(trigger("Row A")).toBeInTheDocument();
        expect(document.activeElement).toBe(trigger("Row A"));
        for (const fn of timers) fn();
      });
    } finally {
      spy.mockRestore();
    }

    await waitFor(() => expect(trigger("Row B")).toHaveFocus());
  });
});

describe("/tasks row focus ownership: what ends it", () => {
  // The owner's action is in flight; something ends the ownership; then a list
  // drops the row. Nothing may be pulled back to a row.
  it.each<[string, (server: Server) => Promise<void>, () => boolean]>([
    ["focus on the search field", async () => void act(() => search().focus()), () => document.activeElement === search()],
    [
      "focus on the search field, then left for the empty page",
      async () => {
        act(() => search().focus());
        act(() => search().blur());
      },
      () => document.activeElement === document.body,
    ],
    [
      "focus on another row's trigger",
      async () => void focusTrigger("Row D"),
      () => document.activeElement === trigger("Row D"),
    ],
  ])("%s before the drop: the drop moves no focus", async (_label, endOwnership, stillThere) => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await runRowAction("Row B", "Promote");
    await endOwnership(server);

    await pollDropping(server, ["B"]);

    expect(screen.queryByRole("button", { name: "Actions for Row B" })).toBeNull();
    expect(stillThere()).toBe(true);
  });

  it("a press on the empty page does not end the ownership (accepted gap, as on base): the drop goes to the place", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await runRowAction("Row B", "Promote");
    await userEvent.click(document.body);
    expect(document.activeElement).toBe(document.body);

    await pollDropping(server, ["B"]);

    await waitFor(() => expect(trigger("Row C")).toHaveFocus());
  });

  it("focus falling to the body without a move of the user (a disabled trigger, a removed node) keeps the owner", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await runRowAction("Row B", "Promote");
    act(() => (document.activeElement as HTMLElement).blur());
    expect(document.activeElement).toBe(document.body);

    await pollDropping(server, ["B"]);

    await waitFor(() => expect(trigger("Row C")).toHaveFocus());
  });

  it("the hand-over ends the ownership of the dropped row and the trigger it focused owns the focus from then on", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await screen.findByRole("button", { name: "Actions for Row B" });
    focusTrigger("Row B");
    await pollDropping(server, ["B"]);
    await waitFor(() => expect(trigger("Row C")).toHaveFocus());

    // The row that took the focus is now the owner: it drops in turn.
    await pollDropping(server, ["C"]);

    await waitFor(() => expect(trigger("Row D")).toHaveFocus());
  });

  it("a team switch ends it: the action of the team left pulls no focus in the new team", async () => {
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
});

describe("/tasks overlapping row actions", () => {
  // The user's focus follows the last trigger they used (the menu hands it
  // back to the trigger), or the one they moved to by hand.
  it.each<[string, string[], string[][], string, string?]>([
    ["one refresh drops both rows", ["B", "C"], [["B", "C"]], "Row D"],
    ["the owner's refresh comes first", ["B", "C"], [["C"], ["B"]], "Row D"],
    ["the owner's refresh comes last", ["C", "B"], [["C"], ["B"]], "Row D"],
    ["the user went back to the first row's trigger", ["B", "D"], [["B", "D"]], "Row C", "B"],
    ["focus fell to the body after the last action", ["B", "D"], [["B", "D"]], "Row E", "body"],
  ])(
    "two actions in flight, %s: focus ends on the owner's place",
    async (_label, actioned, steps, expected, refocus) => {
      const server = fakeServer(ROWS);
      render(<TasksPage />);
      for (const l of actioned) await runRowAction(`Row ${l}`, "Promote");
      if (refocus === "body") act(() => (document.activeElement as HTMLElement).blur());
      else if (refocus) focusTrigger(`Row ${refocus}`);

      for (const group of steps) await finish(server, group);

      await waitFor(() => expect(trigger(expected)).toHaveFocus());
      await settle();
      expect(trigger(expected)).toHaveFocus();
    },
  );

  // A list accepted while an action is still in flight (the server applied its
  // PATCH, the answer is not there yet) already drops the row.
  it.each<[string, string[], string[], string[] | null, string]>([
    ["a poll drops the only actioned row", ["A"], ["A"], null, "Row B"],
    ["the refresh of one action drops both rows, focus on the second", ["A", "D"], ["D"], ["A"], "Row E"],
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

  it("a second action on a row whose first answer is in, its refresh not yet: focus ends on the next row", async () => {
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

  it("rows that left above the owner later are counted: a row that appeared above it counts too", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await runRowAction("Row A", "Promote");
    await runRowAction("Row D", "Promote");
    // A's refresh also brings a new row above D.
    server.rows = [X, makeTask({ id: "t-n", title: "Row N" }), ...FIVE];
    await finish(server, ["A"]);
    expect(trigger("Row D")).toHaveFocus();

    await finish(server, ["D"]);

    // Row N, B and C stayed above D: its place is the fourth trigger.
    await waitFor(() => expect(trigger("Row E")).toHaveFocus());
  });

  type Case = [string, Kind];
  it.each(KINDS.map<Case>((k) => [k.name, k]))(
    "%s: a row stays disabled until its own action settles, also when the other row's finishes first",
    async (_name, kind) => {
      nav.reset(kind.url);
      const server = fakeServer(["A", "B", "C"].map((l) => makeTask({ id: idOf(l), title: `Row ${l}`, status: kind.status })));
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
});

describe("/tasks discard dialog and row focus", () => {
  it("stays busy until its own row's action settles, also when another row's finishes first, and Escape does not close it", async () => {
    const server = fakeServer(FIVE.slice(0, 3));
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
    const server = fakeServer(FIVE.slice(0, 4));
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

  // While the dialog is open nothing is handed over; lists that land meanwhile
  // only change what the owner's place is made of. Confirming (or failing) then
  // closes the dialog and the hand-over happens once.
  it.each<[string, string, string[][], boolean, string]>([
    ["one list drops the row", "C", [["C"]], false, "Row D"],
    ["the same, the discard fails", "C", [["C"]], true, "Row D"],
    ["a second list lands while the place is kept", "B", [["B"], []], false, "Row C"],
    ["another row above leaves after the owner did", "D", [["D"], ["A"]], false, "Row E"],
    ["another row above leaves before the owner does", "D", [["A"], ["D"]], false, "Row E"],
  ])("lists land while the dialog is open: %s", async (_label, owner, lists, fails, expected) => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await openDiscard(`Row ${owner}`);
    for (const drop of lists) {
      await pollDropping(server, drop);
      // The dialog holds the focus: nothing was handed to a row behind it.
      expect(onSomeTrigger()).toBe(false);
    }
    await confirmDiscard();

    if (fails) await act(async () => server.inFlight.get(idOf(owner))!.fail("Backend says no"));
    else await finish(server, [owner]);

    await waitFor(() => expect(trigger(expected)).toHaveFocus());
  });

  it("the dialog's backdrop cancels after a list dropped its row: focus goes to the place", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await openDiscard("Row B");
    await pollDropping(server, ["B"]);
    expect(onSomeTrigger()).toBe(false);

    await userEvent.click(document.querySelector(".modal-overlay") as HTMLElement);

    await waitFor(() => expect(trigger("Row C")).toHaveFocus());
  });

  it("another row's refresh moves no focus behind the open dialog while it is busy and focus is on the body", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await openDiscard("Row B");
    // Chrome: the confirm button turns disabled and focus falls to the body.
    // jsdom keeps focus on a disabled button, so the card gives it up first.
    act(() => (document.activeElement as HTMLElement).blur());
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(screen.getByRole("button", { name: "Discard task" }));
    await waitFor(() => expect(server.inFlight.has("t-b")).toBe(true));
    expect(document.activeElement).toBe(document.body);

    await pollDropping(server, ["B", "D"]);
    expect(onSomeTrigger()).toBe(false);

    await act(async () => server.inFlight.get("t-b")!.done());
    await settle();
    // The dialog closed: B's place (above it only A) takes the focus.
    await waitFor(() => expect(trigger("Row C")).toHaveFocus());
  });

  it("a row that is rendered again before the hand-over simply stays: no focus moves to another row", async () => {
    const server = fakeServer(ROWS);
    render(<TasksPage />);
    await openDiscard("Row B");
    await pollDropping(server, ["B"]);
    server.unapply("t-b");
    await poll(server);
    expect(trigger("Row B")).toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    await settle();

    expect(onSomeTrigger()).toBe(false);
  });
});
