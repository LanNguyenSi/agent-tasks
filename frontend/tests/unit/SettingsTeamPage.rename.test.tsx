/** @vitest-environment jsdom */
/**
 * Team name card on /settings/team (rename a team after creation).
 *
 * Full-page render under the shell's team list, `src/lib/api` mocked
 * wholesale (same shape as SettingsPage.tokenRename.test.tsx). Covers:
 *   - the edit control exists for a team ADMIN and not for anyone else
 *     (non-admins see the name only);
 *   - a save sends the trimmed name, shows it, and reloads the shared team
 *     list (the page's token section and the header read that list);
 *   - a server error shows its message, keeps the old name and does not
 *     reload the list;
 *   - validation: empty, whitespace-only and unchanged names cannot be saved,
 *     even by submitting the form directly;
 *   - a rename that finishes after a team switch still reloads the list.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, cleanup, fireEvent, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { User, Team } from "../../src/lib/api";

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
  getTeamMembers: vi.fn(async () => []),
  getTeamInvites: vi.fn(async () => []),
  getTeams: vi.fn(),
  getAgentTokens: vi.fn(),
  createAgentToken: vi.fn(),
  revokeAgentToken: vi.fn(),
  renameAgentToken: vi.fn(),
  renameTeam: vi.fn(),
  removeTeamMember: vi.fn(),
  getAvailableScopes: vi.fn(),
}));

import TeamSettingsPageRaw from "../../src/app/settings/team/page";
import { withTeamList } from "./helpers/withTeamList";
const TeamSettingsPage = withTeamList(TeamSettingsPageRaw);
import { nav, router } from "../setup/fakeNavigation";
import {
  getCurrentUser,
  getTeams,
  getAgentTokens,
  getTeamMembers,
  renameTeam,
  removeTeamMember,
  getAvailableScopes,
} from "../../src/lib/api";

Element.prototype.scrollIntoView = vi.fn();
class IntersectionObserverStub {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
  takeRecords = vi.fn(() => []);
}
(global as unknown as { IntersectionObserver: unknown }).IntersectionObserver =
  IntersectionObserverStub;

const mockGetTeams = vi.mocked(getTeams);
const mockRenameTeam = vi.mocked(renameTeam);

function makeTeam(role: string, over: Partial<Team> = {}): Team {
  return {
    id: "team-1",
    name: "Pandora",
    slug: "pandora",
    role,
    createdAt: "2026-01-01T00:00:00Z",
    ...over,
  };
}

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The API Tokens section's "API tokens for <strong>Team</strong>" name. */
function tokenSectionTeam(): string {
  return document.querySelector("#api-tokens strong")?.textContent ?? "";
}

async function renderPage(role: string, teams: Team[] = [makeTeam(role)]) {
  mockGetTeams.mockResolvedValue(teams);
  render(<TeamSettingsPage />);
  await screen.findByRole("heading", { name: "Team name" });
  await waitFor(() => expect(screen.queryByText("Loading tokens…")).not.toBeInTheDocument());
}

function nameInput() {
  return screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
}
function saveButton() {
  // While saving the button's name gains a screen-reader "Loading".
  return screen.getByRole("button", { name: /^Save name/ });
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  nav.reset("/settings/team");
  vi.mocked(getCurrentUser).mockResolvedValue({ id: "u-1", login: "lan" } as User);
  vi.mocked(getAgentTokens).mockResolvedValue([]);
  vi.mocked(getAvailableScopes).mockResolvedValue([]);
});

afterEach(() => cleanup());

describe("team name card: who can edit", () => {
  it("gives a team ADMIN an input holding the current name and a Save button", async () => {
    await renderPage("ADMIN");
    expect(nameInput().value).toBe("Pandora");
    expect(saveButton()).toBeDisabled();
  });

  it.each(["HUMAN_MEMBER", "REVIEWER"])("shows the name only to a %s", async (role) => {
    await renderPage(role);
    expect(screen.queryByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save name" })).not.toBeInTheDocument();
    const section = document.querySelector("#team-name");
    expect(section?.textContent).toContain("Pandora");
    expect(section?.textContent).toContain("Only team admins can rename the team.");
  });

  it("lists the section in the side-nav", async () => {
    await renderPage("ADMIN");
    expect(screen.getByRole("link", { name: "Team name" })).toHaveAttribute("href", "#team-name");
  });

  it("shows the Members section for the current team and links it in the side-nav", async () => {
    vi.mocked(getTeamMembers).mockResolvedValue([
      {
        id: "m-1",
        userId: "u-1",
        role: "ADMIN",
        createdAt: "2026-01-01T00:00:00Z",
        user: { id: "u-1", login: "lan", name: null, avatarUrl: null },
      },
    ]);
    await renderPage("ADMIN");

    expect(screen.getByRole("link", { name: "Members" })).toHaveAttribute("href", "#members");
    expect(await screen.findByRole("list", { name: "Team members" })).toHaveTextContent("lan (you)");
    expect(getTeamMembers).toHaveBeenCalledWith("team-1");
  });

  it("reads the API tokens again after a member was removed, so revoked tokens leave the list", async () => {
    const user = userEvent.setup();
    const entry = (id: string, login: string, role: "ADMIN" | "HUMAN_MEMBER") => ({
      id: `m-${id}`,
      userId: id,
      role,
      createdAt: "2026-01-01T00:00:00Z",
      user: { id, login, name: null, avatarUrl: null },
      agentTokenCount: 1,
    });
    vi.mocked(getTeamMembers).mockResolvedValue([entry("u-1", "lan", "ADMIN"), entry("u-2", "ada", "HUMAN_MEMBER")]);
    vi.mocked(removeTeamMember).mockResolvedValue({ projectMembershipsRemoved: 0, claimsReleased: 0, agentTokensRevoked: 1, agentClaimsReleased: 0, claimsPending: [] });
    await renderPage("ADMIN");
    await screen.findByRole("list", { name: "Team members" });
    expect(getAgentTokens).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Remove ada from the team" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove from team" }));

    await waitFor(() => expect(getAgentTokens).toHaveBeenCalledTimes(2));
    expect(getAgentTokens).toHaveBeenLastCalledWith("team-1");
  });

  it("reloads the shell's team list and moves to /projects after the signed-in person left the team", async () => {
    const user = userEvent.setup();
    const entry = (id: string, login: string, role: "ADMIN" | "HUMAN_MEMBER") => ({
      id: `m-${id}`,
      userId: id,
      role,
      createdAt: "2026-01-01T00:00:00Z",
      user: { id, login, name: null, avatarUrl: null },
    });
    vi.mocked(getTeamMembers).mockResolvedValue([entry("u-1", "lan", "HUMAN_MEMBER"), entry("u-2", "ada", "ADMIN")]);
    vi.mocked(removeTeamMember).mockResolvedValue({ projectMembershipsRemoved: 0, claimsReleased: 0, agentTokensRevoked: 0, agentClaimsReleased: 0, claimsPending: [] });
    // Another team remains, so a fallback write would have a team to write.
    const other = makeTeam("ADMIN", { id: "team-2", name: "Other", slug: "other" });
    await renderPage("HUMAN_MEMBER", [makeTeam("HUMAN_MEMBER"), other]);
    await screen.findByRole("list", { name: "Team members" });
    router.replace.mockClear(); // the first team's own ?teamId write is not the leave
    expect(mockGetTeams).toHaveBeenCalledTimes(1);

    mockGetTeams.mockResolvedValue([other]);
    await user.click(screen.getByRole("button", { name: "Leave team" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Leave team" }));

    await waitFor(() => expect(nav.url).toBe("/projects"));
    expect(removeTeamMember).toHaveBeenCalledWith("team-1", "u-1");
    expect(mockGetTeams).toHaveBeenCalledTimes(2);
    // The reload drops the left team, but no fallback write to the remaining one precedes the move.
    await waitFor(() => expect(router.replace.mock.calls.map((c) => c[0])).toEqual(["/projects"]));
  });

  it("keeps the left team on screen while the list reload is pending and asks for no other team", async () => {
    const user = userEvent.setup();
    vi.mocked(getTeamMembers).mockResolvedValue([
      {
        id: "m-u-1",
        userId: "u-1",
        role: "HUMAN_MEMBER",
        createdAt: "2026-01-01T00:00:00Z",
        user: { id: "u-1", login: "lan", name: null, avatarUrl: null },
      },
    ]);
    vi.mocked(removeTeamMember).mockResolvedValue({ projectMembershipsRemoved: 0, claimsReleased: 0, agentTokensRevoked: 0, agentClaimsReleased: 0, claimsPending: [] });
    const other = makeTeam("ADMIN", { id: "team-2", name: "Other", slug: "other" });
    await renderPage("HUMAN_MEMBER", [makeTeam("HUMAN_MEMBER"), other]);
    await screen.findByRole("list", { name: "Team members" });
    vi.mocked(getAgentTokens).mockClear();
    vi.mocked(getTeamMembers).mockClear();
    router.replace.mockClear();

    const reload = deferred<Team[]>();
    mockGetTeams.mockReturnValue(reload.promise);
    await user.click(screen.getByRole("button", { name: "Leave team" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Leave team" }));
    await waitFor(() => expect(mockGetTeams.mock.calls.length).toBeGreaterThan(1));
    expect(removeTeamMember).toHaveBeenCalledWith("team-1", "u-1");

    // The reload is still in flight: the page shows no other team and asks
    // for none of its data, and has not moved yet.
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.querySelector("#team-name")?.textContent).toContain("Pandora");
    expect(screen.queryByText("Other")).not.toBeInTheDocument();
    expect(getAgentTokens).not.toHaveBeenCalledWith("team-2");
    expect(getTeamMembers).not.toHaveBeenCalledWith("team-2");
    expect(router.replace).not.toHaveBeenCalled();
    // Leave stays off until the move, so a second click cannot start a second removal.
    const leave = screen.getByRole("button", { name: "Leave team" });
    expect(leave).toBeDisabled();
    await user.click(leave);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(removeTeamMember).toHaveBeenCalledTimes(1);

    await act(async () => reload.resolve([other]));
    await waitFor(() => expect(nav.url).toBe("/projects"));
    expect(getAgentTokens).not.toHaveBeenCalledWith("team-2");
  });
});

describe("leaving a team with claims still pending", () => {
  it("reloads the shell's list at once, shows the result for the left team and moves on only at Continue", async () => {
    const user = userEvent.setup();
    const other = makeTeam("ADMIN", { id: "team-2", name: "Other", slug: "other" });
    const entry = (id: string, login: string, role: "ADMIN" | "HUMAN_MEMBER") => ({
      id: `m-${id}`,
      userId: id,
      role,
      createdAt: "2026-01-01T00:00:00Z",
      user: { id, login, name: null, avatarUrl: null },
    });
    vi.mocked(getTeamMembers).mockResolvedValue([entry("u-1", "lan", "HUMAN_MEMBER"), entry("u-2", "ada", "ADMIN")]);
    vi.mocked(removeTeamMember).mockResolvedValue({
      projectMembershipsRemoved: 0,
      claimsReleased: 0,
      agentTokensRevoked: 0,
      agentClaimsReleased: 0,
      claimsPending: [{ taskId: "t-1", title: "Task", reason: "merge_in_progress", retryAfterSeconds: 30 }],
    });
    await renderPage("HUMAN_MEMBER", [makeTeam("HUMAN_MEMBER"), other]);
    await screen.findByRole("list", { name: "Team members" });
    expect(mockGetTeams).toHaveBeenCalledTimes(1);
    vi.mocked(getAgentTokens).mockClear();
    vi.mocked(getTeamMembers).mockClear();
    router.replace.mockClear(); // the first team's own ?teamId write is not the leave

    mockGetTeams.mockResolvedValue([other]);
    await user.click(screen.getByRole("button", { name: "Leave team" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Leave team" }));

    expect(await screen.findByText("1 task claim not released yet")).toBeInTheDocument();
    // The list is reloaded before Continue, the result stays on screen for the
    // team that was left, and nothing is asked of that team any more.
    await waitFor(() => expect(mockGetTeams.mock.calls.length).toBeGreaterThan(1));
    expect(screen.getByRole("heading", { name: "You left Pandora" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Team name" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "API Tokens" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Enterprise SSO" })).not.toBeInTheDocument();
    expect(getAgentTokens).not.toHaveBeenCalled();
    expect(getTeamMembers).not.toHaveBeenCalled();
    expect(nav.url).not.toMatch(/^\/projects/);
    // The reload drops the left team, but the page writes no other team into
    // the URL while the result stands.
    expect(router.replace).not.toHaveBeenCalled();
    expect(nav.url).toBe("/settings/team?teamId=team-1");

    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(nav.url).toMatch(/^\/projects/);
    expect(nav.url).not.toContain("team-1");
    // The one move is the one to /projects: no fallback write to
    // /settings/team ever follows or precedes it.
    await waitFor(() => expect(router.replace.mock.calls.map((c) => c[0])).toEqual(["/projects"]));
  });

  it("disables Continue while the reload behind it is in flight, so a double click reloads once", async () => {
    const user = userEvent.setup();
    const other = makeTeam("ADMIN", { id: "team-2", name: "Other", slug: "other" });
    vi.mocked(getTeamMembers).mockResolvedValue([
      {
        id: "m-u-1",
        userId: "u-1",
        role: "HUMAN_MEMBER",
        createdAt: "2026-01-01T00:00:00Z",
        user: { id: "u-1", login: "lan", name: null, avatarUrl: null },
      },
    ]);
    vi.mocked(removeTeamMember).mockResolvedValue({
      projectMembershipsRemoved: 0,
      claimsReleased: 0,
      agentTokensRevoked: 0,
      agentClaimsReleased: 0,
      claimsPending: [{ taskId: "t-1", title: "Task", reason: "merge_in_progress", retryAfterSeconds: 30 }],
    });
    await renderPage("HUMAN_MEMBER", [makeTeam("HUMAN_MEMBER"), other]);
    await screen.findByRole("list", { name: "Team members" });
    mockGetTeams.mockResolvedValue([other]);
    await user.click(screen.getByRole("button", { name: "Leave team" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Leave team" }));
    await screen.findByText("1 task claim not released yet");
    await waitFor(() => expect(mockGetTeams.mock.calls.length).toBeGreaterThan(1));
    await act(async () => {
      await Promise.resolve();
    });
    mockGetTeams.mockClear();
    router.replace.mockClear();

    const reload = deferred<Team[]>();
    mockGetTeams.mockReturnValue(reload.promise);
    const proceed = screen.getByRole("button", { name: "Continue" });
    await user.click(proceed);
    expect(proceed).toBeDisabled();
    await user.click(proceed);
    expect(mockGetTeams).toHaveBeenCalledTimes(1);

    await act(async () => reload.resolve([other]));
    await waitFor(() => expect(nav.url).toMatch(/^\/projects/));
    await waitFor(() => expect(router.replace.mock.calls.map((c) => c[0])).toEqual(["/projects"]));
  });

  it("turns Retry off once Continue is moving on, so no further team list request starts", async () => {
    const user = userEvent.setup();
    const other = makeTeam("ADMIN", { id: "team-2", name: "Other", slug: "other" });
    vi.mocked(getTeamMembers).mockResolvedValue([
      {
        id: "m-u-1",
        userId: "u-1",
        role: "HUMAN_MEMBER",
        createdAt: "2026-01-01T00:00:00Z",
        user: { id: "u-1", login: "lan", name: null, avatarUrl: null },
      },
    ]);
    vi.mocked(removeTeamMember).mockResolvedValue({
      projectMembershipsRemoved: 0,
      claimsReleased: 0,
      agentTokensRevoked: 0,
      agentClaimsReleased: 0,
      claimsPending: [{ taskId: "t-1", title: "Task", reason: "merge_in_progress", retryAfterSeconds: 30 }],
    });
    await renderPage("HUMAN_MEMBER", [makeTeam("HUMAN_MEMBER"), other]);
    await screen.findByRole("list", { name: "Team members" });

    mockGetTeams.mockRejectedValue(new Error("offline"));
    await user.click(screen.getByRole("button", { name: "Leave team" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Leave team" }));
    await screen.findByText("Could not reload your teams");
    // Before Continue the Retry works.
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();

    const reload = deferred<Team[]>();
    mockGetTeams.mockClear();
    mockGetTeams.mockReturnValue(reload.promise);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(retry).toBeDisabled();
    await user.click(retry);
    expect(mockGetTeams).toHaveBeenCalledTimes(1);

    await act(async () => reload.resolve([other]));
    await waitFor(() => expect(router.replace).toHaveBeenCalled());
  });

  it("keeps the result when the reload failed, offers a Retry that clears the notice, and Continue still moves on", async () => {
    const user = userEvent.setup();
    const other = makeTeam("ADMIN", { id: "team-2", name: "Other", slug: "other" });
    vi.mocked(getTeamMembers).mockResolvedValue([
      {
        id: "m-u-1",
        userId: "u-1",
        role: "HUMAN_MEMBER",
        createdAt: "2026-01-01T00:00:00Z",
        user: { id: "u-1", login: "lan", name: null, avatarUrl: null },
      },
    ]);
    vi.mocked(removeTeamMember).mockResolvedValue({
      projectMembershipsRemoved: 0,
      claimsReleased: 0,
      agentTokensRevoked: 0,
      agentClaimsReleased: 0,
      claimsPending: [{ taskId: "t-1", title: "Task", reason: "merge_in_progress", retryAfterSeconds: 30 }],
    });
    await renderPage("HUMAN_MEMBER", [makeTeam("HUMAN_MEMBER"), other]);
    await screen.findByRole("list", { name: "Team members" });
    router.replace.mockClear();

    // The reload after the leave fails: the old list, still with the left
    // team, stays.
    mockGetTeams.mockRejectedValue(new Error("offline"));
    await user.click(screen.getByRole("button", { name: "Leave team" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Leave team" }));

    expect(await screen.findByText("Could not reload your teams")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "You left Pandora" })).toBeInTheDocument();
    expect(screen.getByText("1 task claim not released yet")).toBeInTheDocument();
    expect(router.replace).not.toHaveBeenCalled();

    // Retry reloads the list; success removes the notice, the result stays.
    const retry = deferred<Team[]>();
    mockGetTeams.mockReturnValue(retry.promise);
    await user.click(screen.getByRole("button", { name: "Retry" }));
    // While the retry is in flight the button says so and cannot be pressed again.
    const retrying = await screen.findByRole("button", { name: "Retrying…" });
    expect(retrying).toBeDisabled();
    expect(screen.getByText("Could not reload your teams")).toBeInTheDocument();
    await act(async () => retry.resolve([other]));
    await waitFor(() => expect(screen.queryByText("Could not reload your teams")).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { name: "You left Pandora" })).toBeInTheDocument();
    expect(router.replace).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(nav.url).toBe("/projects");
    await waitFor(() => expect(router.replace.mock.calls.map((c) => c[0])).toEqual(["/projects"]));
  });

  // `pending: false` leaves without claims left to release: the page moves on
  // by itself (no result card, no Continue).
  it.each([
    { name: "another team is still on the stale list", teams: [makeTeam("HUMAN_MEMBER"), makeTeam("ADMIN", { id: "team-2", name: "Other", slug: "other" })], url: "/projects?teamId=team-2" },
    { name: "no other team is on the stale list", teams: [makeTeam("HUMAN_MEMBER")], url: "/projects" },
    { name: "no other team and no claims pending", pending: false, teams: [makeTeam("HUMAN_MEMBER")], url: "/projects" },
    // The left team is not the first one, so a pick by position would name it.
    { name: "the left team is not first on the stale list", start: "/settings/team?teamId=team-1", teams: [makeTeam("ADMIN", { id: "team-2", name: "Other", slug: "other" }), makeTeam("HUMAN_MEMBER")], url: "/projects?teamId=team-2" },
  ])("moves on at Continue when the reload keeps failing and never names the left team: $name", async ({ start, teams, url, pending = true }: { start?: string; teams: Team[]; url: string; pending?: boolean }) => {
    if (start) nav.reset(start);
    const user = userEvent.setup();
    vi.mocked(getTeamMembers).mockResolvedValue([
      {
        id: "m-u-1",
        userId: "u-1",
        role: "HUMAN_MEMBER",
        createdAt: "2026-01-01T00:00:00Z",
        user: { id: "u-1", login: "lan", name: null, avatarUrl: null },
      },
    ]);
    vi.mocked(removeTeamMember).mockResolvedValue({
      projectMembershipsRemoved: 0,
      claimsReleased: 0,
      agentTokensRevoked: 0,
      agentClaimsReleased: 0,
      claimsPending: pending
        ? [{ taskId: "t-1", title: "Task", reason: "merge_in_progress", retryAfterSeconds: 30 }]
        : [],
    });
    await renderPage("HUMAN_MEMBER", teams);
    await screen.findByRole("list", { name: "Team members" });
    router.replace.mockClear();
    // The left team is the remembered one: /projects would resolve it again.
    window.localStorage.setItem("agent-tasks:lastTeamId", "team-1");

    mockGetTeams.mockRejectedValue(new Error("offline"));
    await user.click(screen.getByRole("button", { name: "Leave team" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Leave team" }));
    if (pending) {
      await screen.findByText("Could not reload your teams");
      // Forgotten at the leave itself, before Continue.
      expect(window.localStorage.getItem("agent-tasks:lastTeamId")).toBeNull();
      await user.click(screen.getByRole("button", { name: "Continue" }));
    }
    await waitFor(() => expect(nav.url).toBe(url));
    expect(nav.url).not.toContain("team-1");
    expect(window.localStorage.getItem("agent-tasks:lastTeamId")).not.toBe("team-1");
    await waitFor(() => expect(router.replace.mock.calls.map((c) => c[0])).toEqual([url]));
  });
});

describe("team name card: saving", () => {
  it("sends the trimmed name, shows it and reloads the shared team list", async () => {
    const user = userEvent.setup();
    await renderPage("ADMIN");
    expect(mockGetTeams).toHaveBeenCalledTimes(1);
    expect(tokenSectionTeam()).toBe("Pandora");

    mockRenameTeam.mockResolvedValue(makeTeam("ADMIN", { name: "Pandora Labs" }));
    // The reloaded list carries the new name.
    mockGetTeams.mockResolvedValue([makeTeam("ADMIN", { name: "Pandora Labs" })]);

    await user.clear(nameInput());
    await user.type(nameInput(), "  Pandora Labs  ");
    expect(saveButton()).toBeEnabled();
    await user.click(saveButton());

    await waitFor(() => expect(mockRenameTeam).toHaveBeenCalledWith("team-1", "Pandora Labs"));
    expect(await screen.findByText("Team name saved.")).toBeInTheDocument();
    expect(nameInput().value).toBe("Pandora Labs");
    // The shared list was reloaded once more, and the page reads it.
    await waitFor(() => expect(mockGetTeams).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(tokenSectionTeam()).toBe("Pandora Labs"));
    // Nothing to save any more.
    expect(saveButton()).toBeDisabled();
  });

  it("clears the saved notice as soon as the name is edited again", async () => {
    const user = userEvent.setup();
    await renderPage("ADMIN");
    mockRenameTeam.mockResolvedValue(makeTeam("ADMIN", { name: "Pandora Labs" }));
    await user.clear(nameInput());
    await user.type(nameInput(), "Pandora Labs");
    await user.click(saveButton());
    await screen.findByText("Team name saved.");

    await user.type(nameInput(), "!");
    expect(screen.queryByText("Team name saved.")).not.toBeInTheDocument();
  });

  it("shows the server's message on failure, keeps the old name and does not reload the list", async () => {
    const user = userEvent.setup();
    await renderPage("ADMIN");
    mockRenameTeam.mockRejectedValue(new Error("Only team admins can rename the team"));

    await user.clear(nameInput());
    await user.type(nameInput(), "Pandora Labs");
    await user.click(saveButton());

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Failed to rename team");
    expect(alert).toHaveTextContent("Only team admins can rename the team");
    // The page still shows the old name; what was typed stays editable.
    expect(tokenSectionTeam()).toBe("Pandora");
    expect(nameInput().value).toBe("Pandora Labs");
    expect(screen.queryByText("Team name saved.")).not.toBeInTheDocument();
    expect(mockGetTeams).toHaveBeenCalledTimes(1);
    // Save is available again for a retry.
    expect(saveButton()).toBeEnabled();
  });

  it("falls back to a generic message for a rejection that is not an Error", async () => {
    const user = userEvent.setup();
    await renderPage("ADMIN");
    mockRenameTeam.mockRejectedValue("boom");
    await user.clear(nameInput());
    await user.type(nameInput(), "Pandora Labs");
    await user.click(saveButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to rename the team.");
  });

  it("a retry after a failure clears the old error", async () => {
    const user = userEvent.setup();
    await renderPage("ADMIN");
    mockRenameTeam.mockRejectedValueOnce(new Error("Server exploded"));
    await user.clear(nameInput());
    await user.type(nameInput(), "Pandora Labs");
    await user.click(saveButton());
    await screen.findByRole("alert");

    mockRenameTeam.mockResolvedValue(makeTeam("ADMIN", { name: "Pandora Labs" }));
    await user.click(saveButton());
    await screen.findByText("Team name saved.");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("disables Save while the request is in flight and ignores a second submit", async () => {
    const user = userEvent.setup();
    await renderPage("ADMIN");
    const pending = deferred<Team>();
    mockRenameTeam.mockReturnValue(pending.promise);
    await user.clear(nameInput());
    await user.type(nameInput(), "Pandora Labs");
    await user.click(saveButton());

    await waitFor(() => expect(saveButton()).toBeDisabled());
    fireEvent.submit(nameInput().closest("form")!);
    expect(mockRenameTeam).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve(makeTeam("ADMIN", { name: "Pandora Labs" }));
    });
    await screen.findByText("Team name saved.");
  });
});

describe("team name card: validation", () => {
  it.each([
    ["empty", ""],
    ["whitespace-only", "    "],
    ["zero-width-space-only", "\u200b"],
    ["NBSP-only", "\u00a0\u00a0"],
    ["format-characters-and-whitespace-only", " \u200b \ufeff "],
    ["Hangul-filler-only", "\u3164"],
    ["Hangul-choseong-filler-only", "\u115f"],
    ["Hangul-jungseong-filler-only", "\u1160"],
    ["halfwidth-Hangul-filler-only", "\uffa0"],
    ["braille-blank-only", "\u2800"],
    ["combining-marks-only", "\u0301\u0302"],
    ["variation-selector-only", "\ufe0f"],
    ["combining-grapheme-joiner-only", "\u034f"],
  ])("cannot save an %s name, not even by submitting the form", async (_label, text) => {
    const user = userEvent.setup();
    await renderPage("ADMIN");
    await user.clear(nameInput());
    if (text) await user.type(nameInput(), text);
    expect(saveButton()).toBeDisabled();
    fireEvent.submit(nameInput().closest("form")!);
    expect(mockRenameTeam).not.toHaveBeenCalled();
  });

  it("cannot save a name that is unchanged after trimming", async () => {
    const user = userEvent.setup();
    await renderPage("ADMIN");
    await user.type(nameInput(), "   ");
    expect(nameInput().value).toBe("Pandora   ");
    expect(saveButton()).toBeDisabled();
    fireEvent.submit(nameInput().closest("form")!);
    expect(mockRenameTeam).not.toHaveBeenCalled();
  });

  it("sets no maxlength: it counts UTF-16 units and would refuse emoji names the server accepts", async () => {
    await renderPage("ADMIN");
    expect(nameInput()).not.toHaveAttribute("maxlength");
  });

  it("can save a base letter with a combining mark (not blank)", async () => {
    const user = userEvent.setup();
    await renderPage("ADMIN");
    await user.clear(nameInput());
    await user.type(nameInput(), "Cafe\u0301");
    expect(saveButton()).toBeEnabled();
  });
});

describe("team name card: team switch during a save", () => {
  it("still reloads the shared list when the rename finishes after the team changed", async () => {
    const user = userEvent.setup();
    await renderPage("ADMIN", [
      makeTeam("ADMIN"),
      makeTeam("ADMIN", { id: "team-2", name: "Beta", slug: "beta" }),
    ]);
    expect(mockGetTeams).toHaveBeenCalledTimes(1);
    const pending = deferred<Team>();
    mockRenameTeam.mockReturnValue(pending.promise);
    await user.clear(nameInput());
    await user.type(nameInput(), "Pandora Labs");
    await user.click(saveButton());
    await waitFor(() => expect(mockRenameTeam).toHaveBeenCalled());

    // The user switches to Beta while the request is out.
    act(() => nav.push("/settings/team?teamId=team-2"));
    await waitFor(() => expect(nameInput().value).toBe("Beta"));

    await act(async () => {
      pending.resolve(makeTeam("ADMIN", { name: "Pandora Labs" }));
    });
    await waitFor(() => expect(mockGetTeams).toHaveBeenCalledTimes(2));
    // The card now on screen is Beta's and was not touched by the result.
    expect(nameInput().value).toBe("Beta");
    expect(screen.queryByText("Team name saved.")).not.toBeInTheDocument();
  });
});
